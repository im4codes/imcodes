import { describe, expect, it, vi } from 'vitest';
import { RECENT_TOPICS_API_PATH, RECENT_TOPIC_ERRORS, RECENT_TOPIC_MCP_TOOLS } from '../../shared/recent-topics.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import { createRecentTopicMcpToolHandlers } from '../../src/daemon/recent-topic-mcp-tools.js';
import { recentTopicMcpDelete, recentTopicMcpList, recentTopicMcpRecord } from '../../src/daemon/recent-topic-mcp-client.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';

function makeCaller(overrides: Partial<McpRuntimeCaller> = {}): McpRuntimeCaller {
  return {
    userId: 'user-1',
    namespace: { scope: 'user_private', userId: 'user-1' },
    sessionName: 'deck_cd_brain',
    projectName: 'imcodes',
    projectRoot: '/tmp/imcodes',
    serverId: 'srv-1',
    providerId: 'codex-sdk',
    transport: 'in_process',
    ...overrides,
  };
}

function makeEvent(eventId: string, type: TimelineEvent['type'], ts: number, hidden = false): TimelineEvent {
  return {
    eventId,
    sessionId: 'deck_cd_brain',
    ts,
    seq: ts,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type,
    payload: {},
    hidden,
  };
}

describe('recent-topic MCP tools', () => {
  it('auto-fills start/end anchors on create, passes candidate defaultStart for new topicKey, and never borrows another event ts', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const handlers = createRecentTopicMcpToolHandlers(makeCaller(), {
      readTimelineTail: () => [
        makeEvent('ev-u1', 'user.message', 100),
        makeEvent('ev-a1', 'assistant.text', 120),
        makeEvent('ev-hidden', 'assistant.text', 130, true),
        makeEvent('ev-tool', 'tool.result', 140),
      ],
      recordRecentTopic: vi.fn(async (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        return {
          status: 'ok' as const,
          created: !input.topicId,
          topic: {
            id: input.topicId ?? 'rtop_1',
            userId: 'user-1',
            serverId: 'srv-1',
            serverName: 'mini',
            sessionName: 'deck_cd_brain',
            mainSessionName: 'deck_cd_brain',
            mainSessionLabel: 'CD Brain',
            projectName: 'imcodes',
            projectDir: '/tmp/imcodes',
            topicKey: input.topicKey ?? null,
            title: input.title ?? 'Topic',
            summary: input.summary ?? '',
            status: input.status ?? 'active',
            startEventId: input.startEventId ?? input.defaultStartEventId ?? null,
            startEventTs: input.startEventTs ?? input.defaultStartEventTs ?? null,
            endEventId: input.endEventId ?? input.defaultEndEventId ?? null,
            endEventTs: input.endEventTs ?? input.defaultEndEventTs ?? null,
            turnCount: input.topicId ? 2 : 1,
            pinned: false,
            archived: false,
            createdAt: 100,
            updatedAt: 120,
          },
        };
      }),
    });

    // 1) Pure create (no topicId/topicKey): fills explicit start & end anchors.
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      title: '修复侧边栏跳跃',
      summary: '定位滚动回弹并改用外部 store',
    });
    expect(calls[0]).toMatchObject({
      title: '修复侧边栏跳跃',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      startEventId: 'ev-u1',
      startEventTs: 100,
      endEventId: 'ev-a1',
      endEventTs: 120,
    });

    // 2) First-time topicKey write: sends candidate defaultStart/defaultEnd (not explicit override).
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicKey: 'key-new',
      title: '新键话题',
      summary: '首次记录',
    });
    expect(calls[1]?.startEventId).toBeUndefined();
    expect(calls[1]?.startEventTs).toBeUndefined();
    expect(calls[1]?.defaultStartEventId).toBe('ev-u1');
    expect(calls[1]?.defaultStartEventTs).toBe(100);
    expect(calls[1]?.defaultEndEventId).toBe('ev-a1');
    expect(calls[1]?.defaultEndEventTs).toBe(120);

    // 3) Explicit unknown/unverified startEventId must be rejected (even with startEventTs).
    const rUnknown = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicKey: 'key-explicit-unknown',
      title: '显式未知起点',
      startEventId: 'different-start',
    });
    expect(rUnknown.status).toBe('error');
    expect(rUnknown.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
    expect(calls).toHaveLength(2);

    const rUnknownWithTs = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicKey: 'key-explicit-unknown-ts',
      title: '显式未知起点带时间',
      startEventId: 'different-start',
      startEventTs: 999,
    });
    expect(rUnknownWithTs.status).toBe('error');
    expect(rUnknownWithTs.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
    expect(calls).toHaveLength(2);

    // 4) Explicit startEventId pointing to assistant.text (ev-a1) must be rejected.
    const rAssistant = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicKey: 'key-explicit-assistant',
      title: '助手事件不能当起点',
      startEventId: 'ev-a1',
    });
    expect(rAssistant.status).toBe('error');
    expect(rAssistant.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
    expect(calls).toHaveLength(2);

    // 4b) Explicit startEventId pointing to valid human ev-u1 succeeds and pairs ts 100.
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicKey: 'key-explicit-known',
      title: '显式已知人工起点',
      startEventId: 'ev-u1',
    });
    expect(calls[2]?.startEventId).toBe('ev-u1');
    expect(calls[2]?.startEventTs).toBe(100);

    // 5) topicId update: passes only defaultEnd candidate (no startEventId / defaultStartEventId).
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicId: 'rtop_1',
      summary: '补齐单测并通过',
      status: 'done',
    });
    expect(calls[3]?.startEventId).toBeUndefined();
    expect(calls[3]?.startEventTs).toBeUndefined();
    expect(calls[3]?.defaultStartEventId).toBeUndefined();
    expect(calls[3]?.endEventId).toBeUndefined();
    expect(calls[3]?.defaultEndEventId).toBe('ev-a1');
    expect(calls[3]?.defaultEndEventTs).toBe(120);

    // 6) Explicit endEventTs-only must NOT emit defaultEndEventId/defaultEndEventTs.
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicId: 'rtop_1',
      endEventTs: 999,
    });
    expect(calls[4]?.endEventId).toBeUndefined();
    expect(calls[4]?.endEventTs).toBe(999);
    expect(calls[4]?.defaultEndEventId).toBeUndefined();
    expect(calls[4]?.defaultEndEventTs).toBeUndefined();
  });

  it('does not synthesize Date.now() defaultEndEventTs on update when timeline tail is empty', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const handlers = createRecentTopicMcpToolHandlers(makeCaller(), {
      isUserTriggeredTurn: () => true,
      readTimelineTail: () => [],
      recordRecentTopic: vi.fn(async (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        return {
          status: 'ok' as const,
          created: !input.topicId,
          topic: {
            id: input.topicId ?? 'rtop_1',
            userId: 'user-1',
            serverId: 'srv-1',
            serverName: 'mini',
            sessionName: 'deck_cd_brain',
            mainSessionName: 'deck_cd_brain',
            mainSessionLabel: 'CD Brain',
            projectName: 'imcodes',
            projectDir: '/tmp/imcodes',
            topicKey: input.topicKey ?? null,
            title: input.title ?? 'Topic',
            summary: input.summary ?? '',
            status: input.status ?? 'active',
            startEventId: null,
            startEventTs: null,
            endEventId: null,
            endEventTs: null,
            turnCount: 2,
            pinned: false,
            archived: false,
            createdAt: 100,
            updatedAt: 200,
          },
        };
      }),
    });

    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ topicId: 'rtop_1', summary: '空时间线更新' });
    expect(calls[0]?.defaultEndEventId).toBeUndefined();
    expect(calls[0]?.defaultEndEventTs).toBeUndefined();
    expect(calls[0]?.endEventId).toBeUndefined();
    expect(calls[0]?.endEventTs).toBeUndefined();

    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ topicKey: 'key-existing', summary: '空时间线按 key 更新' });
    expect(calls[1]?.defaultStartEventId).toBeUndefined();
    expect(calls[1]?.defaultStartEventTs).toBeUndefined();
    expect(calls[1]?.defaultEndEventId).toBeUndefined();
    expect(calls[1]?.defaultEndEventTs).toBeUndefined();
  });

  it('rejects create without title and scope=session without sessionName', async () => {
    const handlers = createRecentTopicMcpToolHandlers(makeCaller({ sessionName: null }));
    const r1 = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ summary: 'no title' });
    expect(r1.status).toBe('error');
    const r2 = await handlers[RECENT_TOPIC_MCP_TOOLS.LIST]({ scope: 'session' });
    expect(r2.status).toBe('error');
  });

  it('blocks record_topic and delete_topic on non-human turns without calling backend while allowing list_topics', async () => {
    const recordSpy = vi.fn(async () => ({ status: 'ok' as const, created: true, topic: { id: 'rtop_x' } as never }));
    const deleteSpy = vi.fn(async () => ({ status: 'ok' as const, deleted: true, id: 'rtop_x' }));
    const listSpy = vi.fn(async () => ({
      status: 'ok' as const,
      items: [],
      total: 0,
      page: 1,
      pageSize: 30,
      totalPages: 0,
      counts: { total: 0, pinned: 0, active: 0 },
    }));
    const handlers = createRecentTopicMcpToolHandlers(makeCaller({ sessionName: 'deck_sub_pair_auto_123' }), {
      isUserTriggeredTurn: () => false,
      readTimelineTail: () => [makeEvent('ev-old-human', 'user.message', 100)],
      recordRecentTopic: recordSpy,
      deleteRecentTopic: deleteSpy,
      listRecentTopics: listSpy,
    });

    const rec = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ title: 'auto topic' });
    expect(rec.status).toBe('error');
    expect(rec.reason).toBe(MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    expect(rec.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
    expect(recordSpy).not.toHaveBeenCalled();

    const del = await handlers[RECENT_TOPIC_MCP_TOOLS.DELETE]({ id: 'rtop_x' });
    expect(del.status).toBe('error');
    expect(del.reason).toBe(MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    expect(del.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
    expect(deleteSpy).not.toHaveBeenCalled();

    const listed = await handlers[RECENT_TOPIC_MCP_TOOLS.LIST]({ scope: 'all' });
    expect(listed.status).toBe('ok');
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('allows human turn with mid-turn queued automation user.message and anchors strictly to human event', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const handlers = createRecentTopicMcpToolHandlers(makeCaller(), {
      isUserTriggeredTurn: () => true,
      readTimelineTail: () => [
        makeEvent('ev-human', 'user.message', 100),
        {
          ...makeEvent('ev-auto', 'user.message', 150),
          payload: { automation: true, messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM, text: 'heartbeat' },
        },
      ],
      recordRecentTopic: vi.fn(async (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        return { status: 'ok' as const, created: true, topic: { id: 'rtop_mid' } as never };
      }),
    });

    const res = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      title: '人类话题',
      closePreviousActive: true,
      mergeTopicIds: ['rtop_a', 'rtop_b'],
    });
    expect(res.status).toBe('ok');
    expect(calls[0]?.startEventId).toBe('ev-human');
    expect(calls[0]?.startEventTs).toBe(100);
    expect(calls[0]?.endEventId).toBe('ev-human');
    expect(calls[0]?.endEventTs).toBe(100);
    expect(calls[0]?.closePreviousActive).toBe(true);
    expect(calls[0]?.mergeTopicIds).toEqual(['rtop_a', 'rtop_b']);

    // >5 mergeTopicIds rejected locally.
    const tooMany = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      title: 'Too many merges',
      mergeTopicIds: ['1', '2', '3', '4', '5', '6'],
    });
    expect(tooMany.status).toBe('error');
    expect(tooMany.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
  });

  it('fails closed when hook is absent/null and timeline has no human user.message, and uses SQLite readByTypesPreferred', async () => {
    const readPreferredSpy = vi.spyOn(timelineStore, 'readByTypesPreferred').mockResolvedValue([
      makeEvent('ev-auto-only', 'user.message', 100),
    ].map((e) => ({ ...e, payload: { automation: true, messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM } })));
    const readRawSpy = vi.spyOn(timelineStore, 'read');
    const recordSpy = vi.fn(async () => ({ status: 'ok' as const, created: true, topic: { id: 'rtop_no' } as never }));
    try {
      const handlers = createRecentTopicMcpToolHandlers(makeCaller(), {
        isUserTriggeredTurn: () => null,
        recordRecentTopic: recordSpy,
      });
      const res = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ title: 'should block' });
      expect(res.status).toBe('error');
      expect(res.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
      expect(readPreferredSpy).toHaveBeenCalledWith('deck_cd_brain', ['user.message', 'assistant.text'], { limit: 40 });
      expect(readRawSpy).not.toHaveBeenCalled();
      expect(recordSpy).not.toHaveBeenCalled();
    } finally {
      readPreferredSpy.mockRestore();
      readRawSpy.mockRestore();
    }

    const emptyHandlers = createRecentTopicMcpToolHandlers(makeCaller(), {
      readTimelineTail: () => [],
      recordRecentTopic: recordSpy,
    });
    const emptyRes = await emptyHandlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ title: 'empty' });
    expect(emptyRes.status).toBe('error');
    expect(emptyRes.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
    expect(recordSpy).not.toHaveBeenCalled();
  });

  it('rejects non-human explicit startEventId/startEventTs (even with ts) and verifies older human start via SQLite lookup', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const olderHuman = makeEvent('ev-human-old', 'user.message', 10);
    const sysEvent = {
      ...makeEvent('ev-sys', 'user.message', 150),
      payload: { automation: true, messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM, text: 'pair wake' },
    };
    const tail = [
      makeEvent('ev-human-recent', 'user.message', 100),
      makeEvent('ev-assistant', 'assistant.text', 120),
      sysEvent,
    ];
    const readPreferredSpy = vi.spyOn(timelineStore, 'readByTypesPreferred').mockImplementation(
      async (_session, types, opts) => {
        if (types.length === 1 && types[0] === 'user.message' && (opts?.limit ?? 0) >= 500) {
          return [olderHuman, makeEvent('ev-human-recent', 'user.message', 100), sysEvent];
        }
        return tail;
      },
    );
    try {
      const handlers = createRecentTopicMcpToolHandlers(makeCaller(), {
        isUserTriggeredTurn: () => true,
        recordRecentTopic: vi.fn(async (input) => {
          calls.push(input as unknown as Record<string, unknown>);
          return { status: 'ok' as const, created: true, topic: { id: 'rtop_ok' } as never };
        }),
      });

      // System user.message with explicit timestamp MUST be rejected (cannot bypass lookup).
      const rSys = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
        title: 'bad sys start',
        startEventId: 'ev-sys',
        startEventTs: 150,
      });
      expect(rSys.status).toBe('error');
      expect(rSys.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);

      // Assistant event MUST be rejected.
      const rAssist = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
        title: 'bad assistant start',
        startEventId: 'ev-assistant',
        startEventTs: 120,
      });
      expect(rAssist.status).toBe('error');
      expect(rAssist.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);

      // startEventTs-only pointing to system event MUST be rejected.
      const rSysTs = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
        title: 'bad sys ts',
        startEventTs: 150,
      });
      expect(rSysTs.status).toBe('error');
      expect(rSysTs.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);

      // Older human event beyond 40-event tail IS found via bounded SQLite user.message lookup.
      const rOlder = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
        title: 'older human start',
        startEventId: 'ev-human-old',
      });
      expect(rOlder.status).toBe('ok');
      expect(calls[0]?.startEventId).toBe('ev-human-old');
      expect(calls[0]?.startEventTs).toBe(10);
      expect(readPreferredSpy).toHaveBeenCalledWith('deck_cd_brain', ['user.message'], { limit: 500 });
    } finally {
      readPreferredSpy.mockRestore();
    }
  });

  it('uses canonical RECENT_TOPICS_API_PATH and serverId query string in HTTP client', async () => {
    const seen: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method ?? 'GET' });
      const method = init?.method ?? 'GET';
      if (method === 'POST') {
        return new Response(JSON.stringify({ created: true, topic: { id: 'rtop_9' } }), { status: 201 });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 30, totalPages: 0, counts: { total: 0, pinned: 0, active: 0 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ deleted: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const opts = {
      endpoint: { serverId: 'srv-1', workerUrl: 'https://im.example', token: 'tok' },
      fetchImpl,
    };

    const rec = await recentTopicMcpRecord({ title: 'T', summary: 'S' }, opts);
    expect(rec.status).toBe('ok');
    const list = await recentTopicMcpList({ scope: 'all' }, opts);
    expect(list.status).toBe('ok');
    const del = await recentTopicMcpDelete('rtop_9', opts);
    expect(del).toEqual({ status: 'ok', deleted: true, id: 'rtop_9' });

    expect(seen[0]).toEqual({ url: `https://im.example${RECENT_TOPICS_API_PATH}?serverId=srv-1`, method: 'POST' });
    expect(seen[1]).toEqual({ url: `https://im.example${RECENT_TOPICS_API_PATH}?scope=all&serverId=srv-1`, method: 'GET' });
    expect(seen[2]).toEqual({ url: `https://im.example${RECENT_TOPICS_API_PATH}/rtop_9?serverId=srv-1`, method: 'DELETE' });
  });
});
