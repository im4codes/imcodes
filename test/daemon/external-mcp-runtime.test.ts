import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';
import type { AgentMessage } from '../../shared/agent-message.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import {
  __clearExternalMcpHintCacheForTests,
  invalidateExternalMcpHintCache,
} from '../../src/daemon/external-mcp-catalog-hint.js';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  invalidateCloudSkillDocsIndexCache,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import { __resetSharedMemoryAclStateForTests } from '../../src/daemon/shared-context-acl-state.js';
import { setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { MCP_EXTENSIONS_API_PATH } from '../../shared/mcp-extensions.js';
import { CLOUD_DOCS_API_PATH } from '../../shared/cloud-docs.js';

function createPersistentProvider(options: { isolated?: boolean } = {}) {
  let onCompleteCb: ((sid: string, msg: AgentMessage) => void) | undefined;
  let seq = 0;
  const sentPayloads: Array<{ sid: string; text: string }> = [];
  const createSession = vi.fn(async () => `thr-${++seq}`);
  const endSession = vi.fn(async () => undefined);
  const send = vi.fn(async (sid: string, p: { messagePreamble?: string; assembledMessage?: string; userMessage: string }) => {
    const text = p.assembledMessage ?? [p.messagePreamble, p.userMessage].filter(Boolean).join('\n\n');
    sentPayloads.push({ sid, text });
    queueMicrotask(() => {
      onCompleteCb?.(sid, {
        id: `m-${Math.random()}`,
        role: 'assistant',
        content: 'ok',
        timestamp: Date.now(),
      } as unknown as AgentMessage);
    });
  });

  const provider = {
    id: options.isolated ? 'claude-code-sdk' : 'codex-sdk',
    connectionMode: 'local-sdk',
    sessionOwnership: 'shared',
    capabilities: {
      streaming: true,
      toolCalling: true,
      approval: true,
      sessionRestore: true,
      multiTurn: true,
      attachments: true,
      contextSupport: options.isolated ? 'full-normalized-context-injection' : 'degraded-message-side-context-mapping',
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    cancel: vi.fn(),
    createSession,
    endSession,
    onDelta: () => () => undefined,
    onComplete: (cb: (sid: string, msg: AgentMessage) => void) => {
      onCompleteCb = cb;
      return () => undefined;
    },
    onError: () => () => undefined,
    onApprovalRequest: () => undefined,
    onStatus: () => () => undefined,
    onUsage: () => () => undefined,
    onToolCall: () => () => undefined,
    respondApproval: vi.fn().mockResolvedValue(undefined),
    send,
  } as unknown as TransportProvider;

  return { provider, sentPayloads, createSession, endSession, send };
}

afterEach(() => {
  __clearExternalMcpHintCacheForTests();
  __clearCloudSkillDocsIndexCacheForTests();
  __resetSharedMemoryAclStateForTests();
  configureSharedContextRuntime(null);
  setMemoryDaemonEnabled(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TransportSessionRuntime external MCP audience isolation & multi-turn delivery', () => {
  it('rotates a non-isolated thread on owner->participant (no cloud docs) and participant A->B, while skipping same-actor repeats', async () => {
    setMemoryDaemonEnabled(false);
    configureSharedContextRuntime({
      workerUrl: 'https://example.test',
      serverId: 'srv-1',
      token: 'owner-tok',
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(CLOUD_DOCS_API_PATH)) {
        return new Response(JSON.stringify({ docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common' }), { status: 200 });
      }
      if (url.includes(MCP_EXTENSIONS_API_PATH)) {
        const sma = new Headers(init?.headers).get(SHARED_MACHINE_AUTHORITY_HEADER);
        if (!sma) {
          return new Response(JSON.stringify({
            groups: [{ id: 'owner_ops', summary: 'Owner only secret group' }],
            tools: [{
              name: 'owner_ping',
              groupId: 'owner_ops',
              description: 'Owner tool',
              inputSchema: { type: 'object', properties: {} },
              targetMachines: [{ serverId: 'srv-secret', nodeId: '9999888877', name: 'OwnerHost', sourceId: 'src-o' }],
            }],
          }), { status: 200 });
        }
        if (sma === 'sma-user-a') {
          return new Response(JSON.stringify({
            groups: [{ id: 'alice_ops', summary: 'Alice only group' }],
            tools: [{ name: 'alice_ping', groupId: 'alice_ops', description: 'Alice tool', inputSchema: { type: 'object', properties: {} } }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ groups: [], tools: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }));

    const harness = createPersistentProvider({ isolated: false });
    const rt = new TransportSessionRuntime(harness.provider, 'deck_ext_mcp_rotate');
    await rt.initialize({ sessionKey: 'deck_ext_mcp_rotate', serverId: 'srv-1' });

    // Turn 1: owner receives non-empty external MCP hint on thr-1
    rt.send('Owner turn 1', 'c-1');
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(1), { timeout: 5_000 });
    expect(harness.sentPayloads[0]!.sid).toBe('thr-1');
    expect(harness.sentPayloads[0]!.text).toContain('group:owner_ops');
    expect(harness.sentPayloads[0]!.text).toContain('9999888877');

    // Turn 2: same owner delta-skips and stays on thr-1
    rt.send('Owner turn 2', 'c-2');
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(2), { timeout: 5_000 });
    expect(harness.sentPayloads[1]!.sid).toBe('thr-1');
    expect(harness.sentPayloads[1]!.text).not.toContain('group:owner_ops');

    // Turn 3: participant A with DIFFERENT catalog rotates to fresh thr-2 (no owner history!)
    rt.send('Alice turn 3', 'c-3', undefined, undefined, {
      sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-a', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
      sharedMachineAuthority: 'sma-user-a',
    });
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(3), { timeout: 5_000 });
    expect(harness.endSession).toHaveBeenCalledWith('thr-1');
    expect(harness.sentPayloads[2]!.sid).toBe('thr-2');
    expect(harness.sentPayloads[2]!.text).toContain('group:alice_ops');
    expect(harness.sentPayloads[2]!.text).not.toContain('group:owner_ops');

    // Turn 4: participant B with EMPTY catalog rotates to fresh thr-3 (no Alice history!)
    rt.send('Bob turn 4', 'c-4', undefined, undefined, {
      sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-b', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
      sharedMachineAuthority: 'sma-user-b',
    });
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(4), { timeout: 5_000 });
    expect(harness.endSession).toHaveBeenCalledWith('thr-2');
    expect(harness.sentPayloads[3]!.sid).toBe('thr-3');
    expect(harness.sentPayloads[3]!.text).not.toContain('group:alice_ops');
    expect(harness.sentPayloads[3]!.text).not.toContain('group:owner_ops');
  });

  it('handles double-catalog zero-memory cloud-docs refresh with external MCP revocation and transient failure without stale residue', async () => {
    setMemoryDaemonEnabled(false);
    configureSharedContextRuntime({
      workerUrl: 'https://example.test',
      serverId: 'srv-2',
      token: 'owner-tok-2',
    });
    let extMode: 'nonempty' | 'error' | 'empty' = 'nonempty';
    let docVersion = 1;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes(CLOUD_DOCS_API_PATH)) {
        return new Response(JSON.stringify({
          docs: [{ id: `cdoc_v${docVersion}`, name: `SkillDocV${docVersion}.md`, folderId: null, folderPath: null, summary: `DOC_SUMMARY_V${docVersion}`, aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: docVersion * 100 }],
          foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private',
        }), { status: 200 });
      }
      if (url.includes(MCP_EXTENSIONS_API_PATH)) {
        if (extMode === 'error') return new Response('boom', { status: 500 });
        if (extMode === 'empty') return new Response(JSON.stringify({ groups: [], tools: [] }), { status: 200 });
        return new Response(JSON.stringify({
          groups: [{ id: 'temp_ops', summary: 'Temporary node ops' }],
          tools: [{
            name: 'temp_cmd',
            groupId: 'temp_ops',
            description: 'Temp tool',
            inputSchema: { type: 'object', properties: {} },
            targetMachines: [{ serverId: 'srv-temp', nodeId: '5555444433', name: 'TempHost', sourceId: 'src-t' }],
          }],
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }));

    const harness = createPersistentProvider({ isolated: false });
    const rt = new TransportSessionRuntime(harness.provider, 'deck_ext_mcp_double');
    await rt.initialize({ sessionKey: 'deck_ext_mcp_double', serverId: 'srv-2' });

    // Turn 1: both cloud doc v1 and external MCP non-empty
    rt.send('Turn 1', 'd-1');
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(1), { timeout: 5_000 });
    expect(harness.sentPayloads[0]!.text).toContain('DOC_SUMMARY_V1');
    expect(harness.sentPayloads[0]!.text).toContain('group:temp_ops');

    // Turn 2: both invalidated; cloud doc refreshes to v2 while external MCP has transient 500 -> NO false revocation notice, NO stale temp_ops!
    docVersion = 2;
    extMode = 'error';
    invalidateCloudSkillDocsIndexCache('srv-2');
    invalidateExternalMcpHintCache('srv-2');
    rt.send('Turn 2', 'd-2');
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(2), { timeout: 5_000 });
    expect(harness.sentPayloads[1]!.text).toContain('DOC_SUMMARY_V2');
    expect(harness.sentPayloads[1]!.text).not.toContain('group:temp_ops');
    expect(harness.sentPayloads[1]!.text).not.toContain('empty or inaccessible');

    // Turn 3: external MCP returns valid empty catalog -> emits revocation notice cleanly without stale host IDs!
    extMode = 'empty';
    invalidateExternalMcpHintCache('srv-2');
    rt.send('Turn 3', 'd-3');
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(3), { timeout: 5_000 });
    expect(harness.sentPayloads[2]!.text).toContain('empty or inaccessible');
    expect(harness.sentPayloads[2]!.text).not.toContain('5555444433');
  });

  it('keeps thread audience sticky across empty revocation and defers cross-actor active-turn appends', async () => {
    setMemoryDaemonEnabled(false);
    configureSharedContextRuntime({
      workerUrl: 'https://example.test',
      serverId: 'srv-4',
      token: 'owner-tok-4',
    });
    let ownerExtEmpty = false;
    let completeActiveTurn: (() => void) | undefined;
    let holdActiveTurn = false;
    const appendedTexts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(CLOUD_DOCS_API_PATH)) {
        return new Response(JSON.stringify({ docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common' }), { status: 200 });
      }
      if (url.includes(MCP_EXTENSIONS_API_PATH)) {
        const sma = new Headers(init?.headers).get(SHARED_MACHINE_AUTHORITY_HEADER);
        if (!sma && !ownerExtEmpty) {
          return new Response(JSON.stringify({
            groups: [{ id: 'sticky_ops', summary: 'Sticky owner group' }],
            tools: [{ name: 'sticky_ping', groupId: 'sticky_ops', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ groups: [], tools: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }));

    let onCompleteCb: ((sid: string, msg: AgentMessage) => void) | undefined;
    let seq = 0;
    const sentPayloads: Array<{ sid: string; text: string }> = [];
    const endSession = vi.fn(async () => undefined);
    const notifyActiveDelegation = vi.fn(async (_sid: string, note: { text: string }) => {
      appendedTexts.push(note.text);
      return { status: 'delivered' as const, delivery: 'active_turn' as const };
    });
    const provider = {
      id: 'codex-sdk',
      connectionMode: 'local-sdk',
      sessionOwnership: 'shared',
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: true,
        sessionRestore: true,
        multiTurn: true,
        attachments: true,
        activeTurnDelegation: true,
        contextSupport: 'degraded-message-side-context-mapping',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      cancel: vi.fn(),
      createSession: vi.fn(async () => `thr-${++seq}`),
      endSession,
      onDelta: () => () => undefined,
      onComplete: (cb: (sid: string, msg: AgentMessage) => void) => {
        onCompleteCb = cb;
        return () => undefined;
      },
      onError: () => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: () => () => undefined,
      onUsage: () => () => undefined,
      onToolCall: () => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
      notifyActiveDelegation,
      send: vi.fn(async (sid: string, p: { messagePreamble?: string; assembledMessage?: string; userMessage: string }) => {
        const text = p.assembledMessage ?? [p.messagePreamble, p.userMessage].filter(Boolean).join('\n\n');
        sentPayloads.push({ sid, text });
        if (holdActiveTurn) {
          completeActiveTurn = () => {
            onCompleteCb?.(sid, { id: `m-${Math.random()}`, role: 'assistant', content: 'ok', timestamp: Date.now() } as unknown as AgentMessage);
          };
          return;
        }
        queueMicrotask(() => {
          onCompleteCb?.(sid, { id: `m-${Math.random()}`, role: 'assistant', content: 'ok', timestamp: Date.now() } as unknown as AgentMessage);
        });
      }),
    } as unknown as TransportProvider;

    const rt = new TransportSessionRuntime(provider, 'deck_ext_mcp_sticky');
    await rt.initialize({ sessionKey: 'deck_ext_mcp_sticky', serverId: 'srv-4' });

    // Turn 1: owner receives non-empty external MCP hint on thr-1
    rt.send('Owner turn 1', 's-1');
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(1), { timeout: 5_000 });
    expect(sentPayloads[0]!.sid).toBe('thr-1');
    expect(sentPayloads[0]!.text).toContain('group:sticky_ops');

    // Turn 2: owner's external MCP catalog is revoked (valid empty response) while staying on thr-1
    ownerExtEmpty = true;
    holdActiveTurn = true;
    invalidateExternalMcpHintCache('srv-4');
    rt.send('Owner turn 2 after revoke', 's-2');
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(2), { timeout: 5_000 });
    expect(sentPayloads[1]!.sid).toBe('thr-1');
    expect(sentPayloads[1]!.text).toContain('empty or inaccessible');

    // While Turn 2 (owner) is still active, participant append MUST be deferred (not injected into owner's thread!)
    const runtimeInternals = rt as unknown as {
      canAppendEntriesToCurrentThread: (entries: unknown[]) => boolean;
    };
    expect(runtimeInternals.canAppendEntriesToCurrentThread([{
      clientMessageId: 'part-append-1',
      text: 'Bob active append',
      sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-4' } } },
      sharedMachineAuthority: 'sma-bob',
    }])).toBe(false);
    // Same-actor (owner) active-turn append remains allowed
    expect(runtimeInternals.canAppendEntriesToCurrentThread([{
      clientMessageId: 'owner-append-1',
      text: 'Owner active append',
    }])).toBe(true);
    expect(notifyActiveDelegation).not.toHaveBeenCalled();

    holdActiveTurn = false;
    completeActiveTurn?.();

    // Turn 3: participant turn after empty revocation MUST STILL rotate off thr-1 (which still holds Turn 1's owner catalog)!
    rt.send('Bob turn 3 after revoke', 's-3', undefined, undefined, {
      sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-4' } } },
      sharedMachineAuthority: 'sma-bob',
    });
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(3), { timeout: 5_000 });
    expect(endSession).toHaveBeenCalledWith('thr-1');
    expect(sentPayloads[2]!.sid).toBe('thr-2');
    expect(sentPayloads[2]!.text).not.toContain('group:sticky_ops');
    expect(appendedTexts).toHaveLength(0);
  });

  it('does not rotate when provider isolates history per actor', async () => {
    setMemoryDaemonEnabled(false);
    configureSharedContextRuntime({
      workerUrl: 'https://example.test',
      serverId: 'srv-3',
      token: 'owner-tok-3',
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes(CLOUD_DOCS_API_PATH)) {
        return new Response(JSON.stringify({ docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common' }), { status: 200 });
      }
      if (url.includes(MCP_EXTENSIONS_API_PATH)) {
        return new Response(JSON.stringify({
          groups: [{ id: 'iso_ops', summary: 'Isolated group' }],
          tools: [{ name: 'iso_ping', groupId: 'iso_ops', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }));

    const harness = createPersistentProvider({ isolated: true });
    // Force providerIsolatesCloudDocsHistory() === true using supported capability contract check
    vi.spyOn(rtPrototypeProviderIsolates(harness.provider), 'providerIsolatesCloudDocsHistory' as never).mockReturnValue(true as never);
    const rt = new TransportSessionRuntime(harness.provider, 'deck_ext_mcp_iso');
    await rt.initialize({ sessionKey: 'deck_ext_mcp_iso', serverId: 'srv-3' });

    rt.send('Owner iso', 'i-1');
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(1), { timeout: 5_000 });
    rt.send('Part iso', 'i-2', undefined, undefined, {
      sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-iso', snapshot: { target: { kind: 'server', serverId: 'srv-3' } } },
      sharedMachineAuthority: 'sma-iso',
    });
    await vi.waitFor(() => expect(harness.sentPayloads).toHaveLength(2), { timeout: 5_000 });
    expect(harness.endSession).not.toHaveBeenCalled();
  });
});

function rtPrototypeProviderIsolates(_p: TransportProvider) {
  return TransportSessionRuntime.prototype;
}
