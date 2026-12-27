import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_MARKER_PREFIX,
  QUICK_COLLAB_MCP_TOOLS,
  QUICK_COLLAB_TIMELINE_EVENTS,
  buildQuickCollabComposerReference,
  buildQuickCollabDefaultName,
  buildQuickCollabInboundText,
  buildQuickCollabOriginMirrorBanner,
  buildReferencedQuickCollabAgentsPreamble,
  extractQuickCollabReferences,
  parseLeadingQuickCollabMentions,
  parseQuickCollabMirrorPayload,
  sanitizeQuickCollabAlias,
  sanitizeResolvedQuickCollabAgents,
  splitTextByQuickCollabReferences,
  type QuickCollabDeliverPayload,
} from '../../shared/quick-collab-agents.js';
import { isEligibleCollabTargetSession } from '../../shared/cross-server-collab.js';
import { MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import {
  QuickCollabClientError,
  __resetQuickCollabDaemonStateForTests,
  deliverQuickCollabPayload,
  drainPendingQuickCollabMessages,
  getPendingQuickCollabMirrorCount,
  handleQuickCollabMirrorReplyFrame,
  handleQuickCollabOutboundFrame,
  handleQuickCollabTimelineEvent,
} from '../../src/daemon/quick-collab.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeSession(name: string, overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    name,
    projectName: 'cd',
    role: name.startsWith('deck_sub_') ? 'w1' : 'brain',
    agentType: 'claude-code',
    state: 'idle',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as SessionRecord;
}

describe('Quick-Collab @Agent shared protocol', () => {
  it('builds dynamic default names and sanitizes aliases cleanly', () => {
    expect(buildQuickCollabDefaultName({
      serverName: 'mini-2',
      sessionLabel: 'cd main',
      targetKind: 'main',
    })).toBe('mini-2:cd-main');

    expect(buildQuickCollabDefaultName({
      serverName: 'srv:1',
      sessionLabel: 'app@prod',
      subLabel: 'worker 1',
      targetKind: 'sub',
    })).toBe('srv-1:app-prod:worker-1');

    expect(sanitizeQuickCollabAlias('  @Backend Reviewer  ')).toBe('Backend-Reviewer');
    expect(sanitizeQuickCollabAlias('bad\u202e\u0000name')).toBe('bad-name');
    expect(sanitizeQuickCollabAlias('   ')).toBeNull();
    expect(sanitizeQuickCollabAlias('a'.repeat(100))?.length).toBe(64);
  });

  it('round-trips canonical clickable @(<serverId>/<sessionKey>)-(<alias>) capsule markers safely', () => {
    const marker = buildQuickCollabComposerReference('srv-1', 'deck_sub_abcd1234', 'Ops (QA) @(fake)');
    expect(marker.startsWith(QUICK_COLLAB_MARKER_PREFIX)).toBe(true);
    const text = `Check with ${marker} and also @(srv-2/deck_app_brain)-(AppBrain) please.`;
    const segs = splitTextByQuickCollabReferences(text);
    const refs = segs.filter((s) => s.type === 'quick_collab_ref');
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ serverId: 'srv-1', sessionKey: 'deck_sub_abcd1234' });
    expect(refs[1]).toMatchObject({ serverId: 'srv-2', sessionKey: 'deck_app_brain', alias: 'AppBrain' });

    const extracted = extractQuickCollabReferences(`${text} ${marker}`);
    expect(extracted).toHaveLength(2);
    // Unclosed/invalid markers never match or hang
    expect(extractQuickCollabReferences('@(bad) @(a/b/c) @(missing-close')).toEqual([]);
  });

  it('parses leading canonical markers AND plain typed @alias tokens, ignoring mid-sentence mentions', () => {
    const members = [
      {
        serverId: 'srv-1',
        sessionKey: 'deck_sub_w1',
        kind: 'sub' as const,
        effectiveAlias: 'reviewer',
        defaultName: 'mini:cd:reviewer',
      },
      {
        serverId: 'srv-2',
        sessionKey: 'deck_ops_brain',
        kind: 'main' as const,
        effectiveAlias: 'ops-brain',
        defaultName: 'srv2:ops',
      },
    ];

    const plain = parseLeadingQuickCollabMentions('@reviewer @ops-brain please check logs', members);
    expect(plain.targets.map((t) => t.sessionKey)).toEqual(['deck_sub_w1', 'deck_ops_brain']);
    expect(plain.body).toBe('please check logs');

    // Canonical marker works even after alias rename!
    const canonical = parseLeadingQuickCollabMentions(
      '@(srv-1/deck_sub_w1)-(OldName) @srv2:ops run tests',
      members,
    );
    expect(canonical.targets.map((t) => t.sessionKey)).toEqual(['deck_sub_w1', 'deck_ops_brain']);
    expect(canonical.body).toBe('run tests');

    // Mid-sentence mentions MUST NOT trigger group-send parsing
    const mid = parseLeadingQuickCollabMentions('Please ask @reviewer about the diff', members);
    expect(mid.targets).toEqual([]);
    expect(mid.body).toBe('Please ask @reviewer about the diff');
  });

  it('builds synchronous <imcodes-referenced-agents> preamble for both canonical markers and plain @alias hints', () => {
    const hints = sanitizeResolvedQuickCollabAgents([
      { alias: 'local-sub', serverId: 'srv-1', sessionKey: 'deck_sub_w1', kind: 'sub', online: true },
      { alias: 'remote-ops', serverId: 'srv-2', sessionKey: 'deck_ops_brain', kind: 'main', online: false },
      JSON.parse('{"alias":"evil","serverId":"srv-3","sessionKey":"deck_x","kind":"main","__proto__":{}}'),
    ]);
    expect(hints).toHaveLength(2);

    const preamble = buildReferencedQuickCollabAgentsPreamble(
      'Ask @local-sub, @remote-ops, and @(srv-3/deck_extra_brain)-(Extra) to coordinate.',
      hints,
      'srv-1',
    );
    expect(preamble).toContain('<imcodes-referenced-agents>');
    expect(preamble).toContain('send_im_message(target="deck_sub_w1"');
    expect(preamble).toContain('collab_send(targetServerId="srv-2", targetSession="deck_ops_brain"');
    // Canonical marker works even without out-of-band hints
    expect(preamble).toContain('collab_send(targetServerId="srv-3", targetSession="deck_extra_brain"');

    // Legacy collab eligibility remains strict against deck_sub_*
    expect(isEligibleCollabTargetSession({ name: 'deck_sub_w1' })).toBe(false);
    expect(isEligibleCollabTargetSession({ name: 'deck_cd_brain', role: 'brain' })).toBe(true);
  });

  it('formats inbound text, origin mirror banner, and validates mirror payloads (1-hop only)', () => {
    const payload: QuickCollabDeliverPayload = {
      messageId: 'qcm_1',
      correlationId: 'qcc_1',
      originServerId: 'srv-1',
      originServerName: 'mini',
      originSessionKey: 'deck_cd_brain',
      originAlias: 'mini:cd',
      targetServerId: 'srv-2',
      targetSessionKey: 'deck_sub_abc',
      targetKind: 'sub',
      targetAlias: 'qa',
      body: 'verify build',
      hopCount: 1,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    };
    const inbound = buildQuickCollabInboundText(payload);
    expect(inbound).toContain('hop=1/1');
    expect(inbound).toContain('verify build');

    expect(buildQuickCollabOriginMirrorBanner({
      fromServerName: 'srv2',
      fromAlias: 'qa',
      fromSessionKey: 'deck_sub_abc',
      fromKind: 'sub',
    })).toBe('srv2 · @qa (sub)');

    expect(parseQuickCollabMirrorPayload({
      messageId: 'qcm_1',
      correlationId: 'qcc_1',
      originServerId: 'srv-1',
      originSessionKey: 'deck_cd_brain',
      fromServerId: 'srv-2',
      fromServerName: 'srv2',
      fromSessionKey: 'deck_sub_abc',
      fromKind: 'sub',
      fromAlias: 'qa',
      replyText: 'all green',
      hopCount: 2, // rejected!
      createdAt: Date.now(),
    })).toBeNull();
  });
});

describe('Quick-Collab daemon runtime & MCP tools', () => {
  beforeEach(() => {
    __resetQuickCollabDaemonStateForTests();
  });

  it('delivers to deck_sub_* sub-session, deduplicates, mirrors ONE final reply on idle, and clears pending state', async () => {
    const dispatched: Array<{ target: string; text: string }> = [];
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const subSession = makeSession('deck_sub_qa1');
    const deps = {
      getSession: (name: string) => (name === 'deck_sub_qa1' ? subSession : null),
      dispatchMessage: async (target: SessionRecord, text: string) => {
        dispatched.push({ target: target.name, text });
      },
      loadCredential: async () => ({ serverUrl: 'https://im.test', serverId: 'srv-2', token: 'tok-2' }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        fetchCalls.push({
          url: String(url),
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      now: () => 10_000,
    };

    const payload: QuickCollabDeliverPayload = {
      messageId: 'qcm_sub_1',
      correlationId: 'qcc_sub_1',
      originServerId: 'srv-1',
      originServerName: 'mini',
      originSessionKey: 'deck_cd_brain',
      originAlias: 'mini:cd',
      targetServerId: 'srv-2',
      targetSessionKey: 'deck_sub_qa1',
      targetKind: 'sub',
      targetAlias: 'qa1',
      body: 'run smoke test',
      hopCount: 1,
      expiresAt: 100_000,
      createdAt: 10_000,
    };

    expect(await deliverQuickCollabPayload(payload, deps)).toBe('delivered');
    expect(await deliverQuickCollabPayload(payload, deps)).toBe('deduplicated');
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.target).toBe('deck_sub_qa1');
    expect(getPendingQuickCollabMirrorCount('deck_sub_qa1')).toBe(1);

    // Streaming/automation events are ignored; final assistant.text is captured and mirrored once on idle
    handleQuickCollabTimelineEvent({
      sessionId: 'deck_sub_qa1',
      type: 'assistant.text',
      payload: { text: 'partial...', streaming: true },
    } as any, deps);
    handleQuickCollabTimelineEvent({
      sessionId: 'deck_sub_qa1',
      type: 'assistant.text',
      payload: { text: 'Smoke test passed: 10/10 green.', streaming: false },
    } as any, deps);
    handleQuickCollabTimelineEvent({
      sessionId: 'deck_sub_qa1',
      type: 'session.state',
      payload: { state: 'idle' },
    } as any, deps);

    await new Promise((r) => setTimeout(r, 10));
    expect(getPendingQuickCollabMirrorCount('deck_sub_qa1')).toBe(0);
    const mirrorCall = fetchCalls.find((c) => c.url.endsWith('/api/quick-collab/mirror-reply'));
    expect(mirrorCall?.body).toMatchObject({
      messageId: 'qcm_sub_1',
      correlationId: 'qcc_sub_1',
      originServerId: 'srv-1',
      originSessionKey: 'deck_cd_brain',
      fromServerId: 'srv-2',
      fromSessionKey: 'deck_sub_qa1',
      replyText: 'Smoke test passed: 10/10 green.',
      hopCount: 1,
    });

    // Follow-up unrelated turn MUST NOT leak back to origin
    const countBefore = fetchCalls.length;
    handleQuickCollabTimelineEvent({
      sessionId: 'deck_sub_qa1',
      type: 'assistant.text',
      payload: { text: 'unrelated answer', streaming: false },
    } as any, deps);
    handleQuickCollabTimelineEvent({
      sessionId: 'deck_sub_qa1',
      type: 'session.state',
      payload: { state: 'idle' },
    } as any, deps);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchCalls.length).toBe(countBefore);
  });

  it('emits outbound and mirrored replies strictly as display-only timeline events (never waking origin AI)', () => {
    const emitted: Array<{ sessionId: string; type: string; payload: Record<string, unknown> }> = [];
    const deps = {
      emitTimeline: (sessionId: string, type: string, payload: Record<string, unknown>) => {
        emitted.push({ sessionId, type, payload });
      },
      dispatchMessage: vi.fn(),
    };

    expect(handleQuickCollabOutboundFrame({
      type: 'quick_collab.outbound',
      payload: {
        correlationId: 'qcc_1',
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        displayText: '@(srv-2/deck_sub_qa1)-(qa1) check',
        body: 'check',
        targets: [{ messageId: 'qcm_1', serverId: 'srv-2', sessionKey: 'deck_sub_qa1', kind: 'sub', alias: 'qa1', status: 'delivered' }],
        createdAt: 1000,
      },
    }, deps)).toBe(true);

    expect(handleQuickCollabMirrorReplyFrame({
      type: 'quick_collab.mirror_reply',
      payload: {
        messageId: 'qcm_1',
        correlationId: 'qcc_1',
        originServerId: 'srv-1',
        originSessionKey: 'deck_cd_brain',
        fromServerId: 'srv-2',
        fromServerName: 'srv2',
        fromSessionKey: 'deck_sub_qa1',
        fromKind: 'sub',
        fromAlias: 'qa1',
        replyText: 'looks good',
        hopCount: 1,
        createdAt: 2000,
      },
    }, deps)).toBe(true);

    expect(deps.dispatchMessage).not.toHaveBeenCalled();
    expect(emitted.map((e) => e.type)).toEqual([
      QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND,
      QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
    ]);
    expect(emitted[0]!.payload.displayOnly).toBe(true);
    expect(emitted[1]!.payload.displayOnly).toBe(true);
    expect(emitted[1]!.payload.memoryExcluded).toBe(true);
  });

  it('drains offline-queued quick-collab messages on reconnect', async () => {
    const dispatched: string[] = [];
    const count = await drainPendingQuickCollabMessages({
      getSession: (name) => (name === 'deck_cd_w2' ? makeSession('deck_cd_w2') : null),
      dispatchMessage: async (target) => { dispatched.push(target.name); },
      loadCredential: async () => ({ serverUrl: 'https://im.test', serverId: 'srv-1', token: 'tok-1' }),
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/pending')) {
          return new Response(JSON.stringify({
            messages: [{
              messageId: 'qcm_off_1',
              correlationId: 'qcc_off_1',
              originServerId: 'srv-2',
              originServerName: 'remote',
              originSessionKey: 'deck_ops_brain',
              originAlias: 'remote:ops',
              targetServerId: 'srv-1',
              targetSessionKey: 'deck_cd_w2',
              targetKind: 'main',
              targetAlias: 'w2',
              body: 'catch up',
              hopCount: 1,
              expiresAt: Date.now() + 60_000,
              createdAt: Date.now(),
            }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    expect(count).toBe(1);
    expect(dispatched).toEqual(['deck_cd_w2']);
  });

  it('exposes quick_collab_list/add/remove in the collab discovery group and enforces error mapping', async () => {
    const collabGroup = MCP_TOOL_GROUPS.find((g) => g.id === 'collab');
    expect(collabGroup?.tools).toEqual(expect.arrayContaining([
      QUICK_COLLAB_MCP_TOOLS.LIST,
      QUICK_COLLAB_MCP_TOOLS.ADD,
      QUICK_COLLAB_MCP_TOOLS.REMOVE,
    ]));

    const listSpy = vi.fn(async () => ({
      agents: [{ id: 'qca_1', effectiveAlias: 'qa1' }] as any[],
      candidates: { currentSubs: [], sameServer: [], remoteServers: [] },
    }));
    const addSpy = vi.fn(async (params: any) => {
      if (params.targetSessionKey === 'deck_other_user') {
        throw new QuickCollabClientError(QUICK_COLLAB_ERRORS.FORBIDDEN, 'Denied', 403);
      }
      return { agent: { id: 'qca_2', targetSessionKey: params.targetSessionKey } as any, count: 2 };
    });
    const removeSpy = vi.fn(async () => ({ ok: true as const, id: 'qca_2', removedAlias: 'qa2', count: 1 }));

    const handlers = createMemoryMcpToolHandlers(
      { userId: 'u1', sessionName: 'deck_cd_brain' },
      {
        quickCollabDeps: {
          list: listSpy,
          add: addSpy,
          remove: removeSpy,
        },
      },
    );

    const listRes = await handlers.quick_collab_list({ includeCandidates: true });
    expect(listRes).toMatchObject({ status: 'ok', agents: [{ id: 'qca_1' }] });
    expect(listSpy).toHaveBeenCalledWith(
      { hostSessionKey: 'deck_cd_brain', includeCandidates: true },
      expect.anything(),
    );

    const addOk = await handlers.quick_collab_add({
      targetSession: 'deck_sub_qa2',
      targetServerId: 'srv-2',
      customAlias: 'qa2',
    });
    expect(addOk).toMatchObject({ status: 'ok', count: 2 });
    expect(addSpy).toHaveBeenCalledWith(
      { hostSessionKey: 'deck_cd_brain', targetSessionKey: 'deck_sub_qa2', targetServerId: 'srv-2', customAlias: 'qa2' },
      expect.anything(),
    );

    const addDenied = await handlers.quick_collab_add({ targetSessionKey: 'deck_other_user' });
    expect(addDenied).toMatchObject({ status: 'error', reason: 'scope_forbidden' });

    const rmRes = await handlers.quick_collab_remove({ alias: 'qa2' });
    expect(rmRes).toMatchObject({ status: 'ok', id: 'qca_2', removedAlias: 'qa2', count: 1 });
    expect(removeSpy).toHaveBeenCalledWith(
      { hostSessionKey: 'deck_cd_brain', alias: 'qa2' },
      expect.anything(),
    );
  });
});
