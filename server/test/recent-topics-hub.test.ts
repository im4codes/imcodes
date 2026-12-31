import { describe, expect, it, vi, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { RECENT_TOPICS_UPDATED_WS_TYPE } from '../../shared/recent-topics.js';
import { GlobalTaskHub } from '../src/services/global-task-hub.js';
import { WsBridge } from '../src/ws/bridge.js';

describe('GlobalTaskHub recent_topics_updated broadcast', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('broadcasts recent_topics.updated ONLY to the acting user browsers and global-task sockets', async () => {
    const broadcastSpy = vi.spyOn(WsBridge, 'broadcastToUserBrowsers').mockImplementation(() => {});
    const hub = new GlobalTaskHub();
    const user1Sent: string[] = [];
    const user2Sent: string[] = [];
    const makeSocket = (bucket: string[]) => ({
      readyState: WebSocket.OPEN,
      send: (raw: string) => bucket.push(raw),
    });

    (hub as unknown as { clients: Map<unknown, unknown> }).clients = new Map([
      ['s1', { userId: 'user-1', ws: makeSocket(user1Sent) }],
      ['s2', { userId: 'user-2', ws: makeSocket(user2Sent) }],
    ]);

    await hub.notifyRecentTopicsUpdated(null, 'user-1', {
      action: 'upsert',
      topicId: 'rtop_123',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      ts: 1700000000000,
    });

    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(broadcastSpy).toHaveBeenCalledWith('user-1', {
      type: RECENT_TOPICS_UPDATED_WS_TYPE,
      action: 'upsert',
      topicId: 'rtop_123',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      ts: 1700000000000,
    });
    expect(user1Sent).toHaveLength(1);
    expect(JSON.parse(user1Sent[0]!)).toEqual({
      type: RECENT_TOPICS_UPDATED_WS_TYPE,
      action: 'upsert',
      topicId: 'rtop_123',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      ts: 1700000000000,
    });
    expect(user2Sent).toHaveLength(0);
  });
});
