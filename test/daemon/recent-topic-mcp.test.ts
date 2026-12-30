import { describe, expect, it, vi } from 'vitest';
import { RECENT_TOPICS_API_PATH, RECENT_TOPIC_MCP_TOOLS } from '../../shared/recent-topics.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import { createRecentTopicMcpToolHandlers } from '../../src/daemon/recent-topic-mcp-tools.js';
import { recentTopicMcpDelete, recentTopicMcpList, recentTopicMcpRecord } from '../../src/daemon/recent-topic-mcp-client.js';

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

    // 3) Explicit startEventId NOT in timeline tail: must NOT borrow ev-u1 timestamp 100.
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicKey: 'key-explicit-unknown',
      title: '显式未知起点',
      startEventId: 'different-start',
    });
    expect(calls[2]?.startEventId).toBe('different-start');
    expect(calls[2]?.startEventTs).toBeUndefined();
    expect(calls[2]?.defaultStartEventId).toBeUndefined();

    // 4) Explicit startEventId matching ev-a1 in tail: pairs ev-a1's exact timestamp 120.
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicKey: 'key-explicit-known',
      title: '显式已知起点',
      startEventId: 'ev-a1',
    });
    expect(calls[3]?.startEventId).toBe('ev-a1');
    expect(calls[3]?.startEventTs).toBe(120);

    // 5) topicId update: passes only defaultEnd candidate (no startEventId / defaultStartEventId).
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicId: 'rtop_1',
      summary: '补齐单测并通过',
      status: 'done',
    });
    expect(calls[4]?.startEventId).toBeUndefined();
    expect(calls[4]?.startEventTs).toBeUndefined();
    expect(calls[4]?.defaultStartEventId).toBeUndefined();
    expect(calls[4]?.endEventId).toBeUndefined();
    expect(calls[4]?.defaultEndEventId).toBe('ev-a1');
    expect(calls[4]?.defaultEndEventTs).toBe(120);

    // 6) Explicit endEventTs-only must NOT emit defaultEndEventId/defaultEndEventTs.
    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicId: 'rtop_1',
      endEventTs: 999,
    });
    expect(calls[5]?.endEventId).toBeUndefined();
    expect(calls[5]?.endEventTs).toBe(999);
    expect(calls[5]?.defaultEndEventId).toBeUndefined();
    expect(calls[5]?.defaultEndEventTs).toBeUndefined();
  });

  it('does not synthesize Date.now() defaultEndEventTs on update when timeline tail is empty', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const handlers = createRecentTopicMcpToolHandlers(makeCaller(), {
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
