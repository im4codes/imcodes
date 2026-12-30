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
  it('auto-fills start/end anchors from timeline tail on create, and only endEventId on update', async () => {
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
            startEventId: input.startEventId ?? 'ev-u1',
            startEventTs: input.startEventTs ?? 100,
            endEventId: input.endEventId ?? 'ev-a1',
            endEventTs: input.endEventTs ?? 120,
            turnCount: input.topicId ? 2 : 1,
            pinned: false,
            archived: false,
            createdAt: 100,
            updatedAt: 120,
          },
        };
      }),
    });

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

    await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({
      topicId: 'rtop_1',
      summary: '补齐单测并通过',
      status: 'done',
    });
    expect(calls[1]?.startEventId).toBeUndefined();
    expect(calls[1]?.startEventTs).toBeUndefined();
    expect(calls[1]?.endEventId).toBe('ev-a1');
    expect(calls[1]?.endEventTs).toBe(120);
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
