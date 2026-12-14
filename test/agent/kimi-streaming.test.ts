import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { KimiSdkProvider } from '../../src/agent/providers/kimi-sdk.js';
import { normalizeTransportCwd } from '../../src/agent/transport-paths.js';
import { SESSION_CONTROL_METADATA_COMMAND_FIELD } from '../../shared/session-control-commands.js';
import type { AgentMessage } from '../../shared/agent-message.js';
import {
  dispatchSharedContextSend,
  SharedContextDispatchError,
} from '../../src/agent/transport-runtime-assembly.js';

// Regression lock for the cross-message streaming text-bleed bug class.
//
// SDK providers accumulate streaming text in `state.currentText` and emit the
// CUMULATIVE text as a MessageDelta `{ messageId, delta }`. The downstream relay
// replaces the chat bubble by messageId. If `currentText` is NOT reset when a
// new assistant message (new messageId) begins mid-turn, message 2's deltas
// render prefixed with message 1's full text — visible bleed.
//
// kimi-sdk.ts handleAgentChunk resets `state.currentText = ''` when the
// incoming messageId differs from the current one. This test locks that reset
// so a future edit that removes it fails CI.

function attachRoute(provider: KimiSdkProvider, routeId = 'kimi-route') {
  const acpSessionId = `acp-${routeId}`;
  const state = {
    routeId,
    cwd: '/tmp/project',
    model: 'kimi-k2',
    acpSessionId,
    loaded: true,
    modeApplied: true,
    promptInFlight: true,
    replaying: false,
    cancelled: false,
    currentMessageId: null,
    currentText: '',
    toolCalls: new Map(),
    emittedToolSignatures: new Map(),
    lastStatusSignature: null,
  };
  (provider as any).sessions.set(routeId, state);
  (provider as any).registerAcpRoute(acpSessionId, routeId);
  return { state, acpSessionId };
}

function driveChunk(provider: KimiSdkProvider, acpSessionId: string, messageId: string, text: string) {
  (provider as any).handleSessionUpdate({
    sessionId: acpSessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    },
  });
}

describe('KimiSdkProvider cross-message streaming', () => {
  it('marks a successful native compact and invalidates the stable identity for the next turn', () => {
    const provider = new KimiSdkProvider();
    const { state } = attachRoute(provider, 'kimi-compact-identity');
    state.sessionSystemTextInjected = 'identity v1';
    state.currentText = 'compacted';
    const completed: AgentMessage[] = [];
    provider.onComplete((_sessionId, message) => completed.push(message));

    (provider as any).settleTurn(
      'kimi-compact-identity',
      state,
      1,
      'end_turn',
      undefined,
      true,
    );

    expect(state.sessionSystemTextInjected).toBeUndefined();
    expect(completed).toHaveLength(1);
    expect(completed[0]?.metadata?.[SESSION_CONTROL_METADATA_COMMAND_FIELD]).toBe('compact');
  });

  it('resets the streaming accumulator across messages so a second message is not prefixed with the first', () => {
    const provider = new KimiSdkProvider();
    const { acpSessionId } = attachRoute(provider);

    const deltas: Array<{ id: string; text: string }> = [];
    provider.onDelta((_sid, delta) => deltas.push({ id: delta.messageId, text: delta.delta }));

    // First assistant message in the turn.
    driveChunk(provider, acpSessionId, 'm1', 'Let me check.');
    // ── tool round happens here; the model then continues in a NEW message ──
    driveChunk(provider, acpSessionId, 'm2', 'The answer');
    driveChunk(provider, acpSessionId, 'm2', ' is 42.');

    // Message 1 emitted its own cumulative text.
    const m1Deltas = deltas.filter((d) => d.id === 'm1').map((d) => d.text);
    expect(m1Deltas).toEqual(['Let me check.']);

    // Message 2's deltas must be its OWN text only, never prefixed with m1.
    const m2Deltas = deltas.filter((d) => d.id === 'm2').map((d) => d.text);
    expect(m2Deltas).toEqual(['The answer', 'The answer is 42.']);

    // Guard: no delta should ever contain both messages concatenated (the bleed).
    expect(deltas.every((d) => !d.text.includes('Let me check.The answer'))).toBe(true);
  });

  it('lists all remote ACP session pages for the requested directory', async () => {
    const provider = new KimiSdkProvider();
    const listSessions = vi.fn()
      .mockResolvedValueOnce({
        sessions: [{
          sessionId: 'acp-project-a',
          title: 'Project A',
          cwd: '/tmp/project-a',
          updatedAt: '2026-07-30T03:00:00.000Z',
        }, {
          sessionId: 'acp-project-b',
          title: 'Project B',
          cwd: '/tmp/project-b',
          updatedAt: '2026-07-30T04:00:00.000Z',
        }],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        sessions: [{
          sessionId: 'acp-project-b-2',
          title: 'Project B second page',
          cwd: '/tmp/project-b',
        }],
        nextCursor: null,
      });
    (provider as any).connection = { listSessions };
    (provider as any).sessionListSupported = true;

    await expect(provider.listSessions({ directory: '/tmp/project-b' })).resolves.toEqual([
      expect.objectContaining({
        key: 'acp-project-b',
        displayName: 'Project B',
        directory: '/tmp/project-b',
        updatedAt: Date.parse('2026-07-30T04:00:00.000Z'),
      }),
      expect.objectContaining({
        key: 'acp-project-b-2',
        displayName: 'Project B second page',
        directory: '/tmp/project-b',
      }),
    ]);
    expect(listSessions).toHaveBeenNthCalledWith(1, {
      cwd: '/tmp/project-b',
    });
    expect(listSessions).toHaveBeenNthCalledWith(2, {
      cwd: '/tmp/project-b',
      cursor: 'page-2',
    });
  });

  it('fails closed when ACP session/list was not negotiated', async () => {
    const provider = new KimiSdkProvider();
    const listSessions = vi.fn();
    (provider as any).connection = { listSessions };

    await expect(provider.listSessions({ directory: '/tmp/project' })).resolves.toEqual([]);
    expect(listSessions).not.toHaveBeenCalled();
  });

  it('preserves a symlink directory spelling in the ACP session/list request', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kimi-list-symlink-'));
    const realDirectory = path.join(root, 'real');
    const aliasDirectory = path.join(root, 'alias');
    await mkdir(realDirectory);
    await symlink(
      realDirectory,
      aliasDirectory,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    try {
      const normalizedAlias = normalizeTransportCwd(aliasDirectory)!;
      const provider = new KimiSdkProvider();
      const listSessions = vi.fn(async ({ cwd }: { cwd?: string }) => ({
        sessions: cwd === normalizedAlias
          ? [{
            sessionId: 'acp-symlink-session',
            title: 'Symlink session',
            cwd: normalizedAlias,
          }]
          : [],
        nextCursor: null,
      }));
      (provider as any).connection = { listSessions };
      (provider as any).sessionListSupported = true;

      await expect(provider.listSessions({ directory: aliasDirectory })).resolves.toEqual([
        expect.objectContaining({
          key: 'acp-symlink-session',
          directory: normalizedAlias,
        }),
      ]);
      expect(listSessions).toHaveBeenCalledWith({ cwd: normalizedAlias });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('detaches a stale route without closing or unmapping its replacement conversation', async () => {
    const provider = new KimiSdkProvider();
    const { state: staleState, acpSessionId } = attachRoute(provider, 'route-stale');
    const replacementState = {
      ...staleState,
      routeId: 'route-replacement',
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
    };
    (provider as any).sessions.set(replacementState.routeId, replacementState);
    (provider as any).registerAcpRoute(acpSessionId, replacementState.routeId);
    const closeSession = vi.fn(async () => ({}));
    (provider as any).connection = { closeSession };

    await provider.detachSession('route-stale');

    expect((provider as any).sessions.has('route-stale')).toBe(false);
    expect((provider as any).sessions.get('route-replacement')).toBe(replacementState);
    expect((provider as any).acpToRoute.get(acpSessionId)).toBe('route-replacement');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('restores the newest remaining route when a stale ACP binding finishes last', async () => {
    const provider = new KimiSdkProvider();
    const oldest = attachRoute(provider, 'route-oldest');
    const newerState = {
      ...oldest.state,
      routeId: 'route-newer',
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
    };
    const staleState = {
      ...oldest.state,
      routeId: 'route-stale-last',
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
    };
    (provider as any).sessions.set(newerState.routeId, newerState);
    (provider as any).registerAcpRoute(oldest.acpSessionId, newerState.routeId);
    (provider as any).sessions.set(staleState.routeId, staleState);
    (provider as any).registerAcpRoute(oldest.acpSessionId, staleState.routeId);

    await provider.detachSession(staleState.routeId);

    expect((provider as any).acpToRoute.get(oldest.acpSessionId)).toBe(newerState.routeId);
    expect((provider as any).sessions.has(staleState.routeId)).toBe(false);
  });

  it('R5 P0 #1: rethrows SharedContextDispatchError without emitting onError or sending prompt on pre-RPC invalidation', async () => {
    const provider = new KimiSdkProvider();
    const { state } = attachRoute(provider, 'kimi-sdk-r5-p0-1');
    state.loaded = false;
    state.acpSessionId = undefined as unknown as string;
    state.promptInFlight = false;
    (state as any).turnGeneration = 0;
    (state as any).settledGeneration = 0;
    let releaseNewSession!: () => void;
    let entered = false;
    const gate = new Promise<void>((res) => { releaseNewSession = res; });
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }));
    const conn = {
      newSession: vi.fn(async () => {
        entered = true;
        await gate;
        return { sessionId: 'acp-kimi-r5-1' };
      }),
      prompt,
    };
    (provider as any).config = { binaryPath: 'kimi' };
    (provider as any).connection = conn;
    const errors: unknown[] = [];
    provider.onError((_sid, err) => errors.push(err));

    let cloudDocsValid = true;
    const sendPromise = dispatchSharedContextSend(provider, 'kimi-sdk-r5-p0-1', {
      providerId: provider.id,
      userMessage: 'hello kimi sdk',
      systemPrompt: 'sys',
    }, {
      resolveCloudSkillDocsBeforeSend: () => (
        cloudDocsValid ? { valid: true } : { valid: false, historyInvalidated: true }
      ),
    });

    await vi.waitFor(() => expect(entered).toBe(true));
    cloudDocsValid = false;
    releaseNewSession();

    await expect(sendPromise).rejects.toBeInstanceOf(SharedContextDispatchError);
    expect(errors).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    expect(state.promptInFlight).toBe(false);
  });

  it('auto-approves KimiSdkProvider permissions by default with guard preference, participant fail-closed, and opt-out fallback', async () => {
    const provider = new KimiSdkProvider();
    const { acpSessionId, state } = attachRoute(provider, 'kimi-sdk-auto');
    const approvals: Array<{ id: string }> = [];
    provider.onApprovalRequest!((_sid, req) => approvals.push({ id: req.id }));
    const client = (provider as any).createClientImpl();

    // Default without guard selects approve_for_session / allow_always
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-1', title: 'Read' },
      options: [
        { optionId: 'approve', name: 'Once', kind: 'allow_once' },
        { optionId: 'approve_for_session', name: 'Session', kind: 'allow_always' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'approve_for_session' } });
    expect(approvals).toHaveLength(0);

    // With toolExecutionGuard, prefers single-use allow_once over allow_always
    provider.setToolExecutionGuard((_sid, req) => (
      JSON.stringify(req.input).includes('forbidden') ? { allow: false, reason: 'Blocked' } : { allow: true }
    ));
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-2', title: 'Write', rawInput: { path: '/tmp/ok.txt' } },
      options: [
        { optionId: 'approve_for_session', name: 'Session', kind: 'allow_always' },
        { optionId: 'approve', name: 'Once', kind: 'allow_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'approve' } });

    // Guard denial selects reject_once
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-3', title: 'Write', rawInput: { path: 'forbidden' } },
      options: [
        { optionId: 'approve', name: 'Once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

    // Participant turn guard throw fails closed
    provider.setParticipantTurnResolver(() => true);
    provider.setToolExecutionGuard(() => { throw new Error('boom'); });
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-4', title: 'Tool' },
      options: [
        { optionId: 'approve', name: 'Once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

    // Empty options settle cleanly as cancelled
    provider.setToolExecutionGuard(() => ({ allow: true }));
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-5', title: 'Empty' },
      options: [],
    })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

    // Session-level dangerouslySkipPermissions: false falls back to bridging
    (state as any).dangerouslySkipPermissions = false;
    const pending = client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-6', title: 'Manual' },
      options: [{ optionId: 'approve', name: 'Once', kind: 'allow_once' }],
    });
    await vi.waitFor(() => expect(approvals).toHaveLength(1));
    await provider.respondApproval!('kimi-sdk-auto', approvals[0]!.id, true);
    await expect(pending).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'approve' } });

    // P0 #1 counterexamples: with toolExecutionGuard, BOTH auto and manual modes allow single-use ONLY
    // (never fall back to allow_always, never let optionId:'approve' override kind:'allow_always')
    approvals.length = 0;
    delete (state as any).dangerouslySkipPermissions;
    provider.setParticipantTurnResolver(() => false);
    provider.setToolExecutionGuard(() => ({ allow: true }));

    // Auto + persistent-only -> cancelled (never allow_always)
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-p01-1', title: 'Tool' },
      options: [
        { optionId: 'approve_for_session', name: 'Always', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

    // Auto + contradictory optionId:'approve' with kind:'allow_always' before allow_once -> skips contradictory item
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-p01-2', title: 'Tool' },
      options: [
        { optionId: 'approve', name: 'Trick', kind: 'allow_always' },
        { optionId: 'once', name: 'Real once', kind: 'allow_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });

    // Auto + ONLY contradictory optionId:'approve' with kind:'allow_always' -> cancelled
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-p01-3', title: 'Tool' },
      options: [{ optionId: 'approve', name: 'Trick', kind: 'allow_always' }],
    })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

    // Manual + guard + [allow_always, allow_once] -> respondApproval(true) MUST pick allow_once
    (state as any).dangerouslySkipPermissions = false;
    const manualMixed = client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-p01-4', title: 'Manual mixed' },
      options: [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'once', name: 'Once', kind: 'allow_once' },
      ],
    });
    await vi.waitFor(() => expect(approvals).toHaveLength(1));
    await provider.respondApproval!('kimi-sdk-auto', approvals[0]!.id, true);
    await expect(manualMixed).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });

    // Manual + guard + persistent-only -> cancelled immediately without invoking listener or creating pending
    approvals.length = 0;
    await expect(client.requestPermission({
      sessionId: acpSessionId,
      toolCall: { toolCallId: 'k-p01-5', title: 'Manual persistent only' },
      options: [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(approvals).toHaveLength(0);
    expect((provider as any).pendingApprovals.size).toBe(0);

    // P0 #2 counterexamples: manual bridge pre-validates options (undefined / [] / malformed / deny-only)
    // and fails fast with cancelled without notifying UI or leaving pendingApprovals
    for (const badOptions of [
      undefined,
      [],
      [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      [{ name: 'Missing id', kind: 'allow_once' }, { optionId: '', name: 'Blank id', kind: 'allow_once' }],
    ]) {
      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'k-p02', title: 'Bad options' },
        options: badOptions as any,
      })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
      expect(approvals).toHaveLength(0);
      expect((provider as any).pendingApprovals.size).toBe(0);
    }
  });
});
