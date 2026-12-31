import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  enqueueReconnectOutboxEntry,
  flushReconnectOutboxForScope,
  makeReconnectSendScopeKey,
  resetReconnectOutboxForTests,
  resolveMatchedReconnectWs,
  resolveScopedAccountUserId,
} from '../src/util/reconnect-send-outbox.js';

function makeWsMock(opts: {
  serverId: string;
  relayOrigin?: string | null;
  accountUserId?: string | null;
  connected?: boolean;
}) {
  return {
    connected: opts.connected ?? true,
    targetsServer: vi.fn((id: string) => id === opts.serverId),
    getExternalRelayOrigin: vi.fn(() => opts.relayOrigin ?? null),
    getExplicitAccountUserId: vi.fn(() => opts.accountUserId ?? null),
    getAccountUserId: vi.fn(() => opts.accountUserId ?? null),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    onMessage: vi.fn(() => () => {}),
  };
}

describe('reconnect outbox cross-server ws/account isolation', () => {
  afterEach(() => {
    resetReconnectOutboxForTests();
  });

  it('never reads getExplicitAccountUserId or getExternalRelayOrigin from a mismatched-server ws', () => {
    const wrongWs = makeWsMock({ serverId: 'srv-b', accountUserId: 'acct-b' });

    expect(resolveMatchedReconnectWs(wrongWs, 'srv-a', null)).toBeNull();
    expect(resolveScopedAccountUserId(wrongWs, 'srv-a', null)).toBeUndefined();
    expect(resolveScopedAccountUserId(wrongWs, 'srv-a', 'https://relay-a.example')).toBeNull();

    const scopeKey = makeReconnectSendScopeKey({ serverId: 'srv-a', sessionName: 'sess-1' }, wrongWs);
    expect(scopeKey).toBe(JSON.stringify(['', '', 'srv-a', 'sess-1']));
    expect(wrongWs.getExplicitAccountUserId).not.toHaveBeenCalled();
    expect(wrongWs.getAccountUserId).not.toHaveBeenCalled();
  });

  it('returns null accountUserId for external relay targets even when ws matches serverId', () => {
    const extWs = makeWsMock({
      serverId: 'srv-a',
      relayOrigin: 'https://relay-ext.example',
      accountUserId: 'should-never-leak',
    });

    expect(resolveMatchedReconnectWs(extWs, 'srv-a', 'https://relay-ext.example')).toBe(extWs);
    expect(resolveScopedAccountUserId(extWs, 'srv-a', 'https://relay-ext.example')).toBeNull();
    expect(resolveScopedAccountUserId(extWs, 'srv-a', undefined)).toBeNull();
    expect(extWs.getExplicitAccountUserId).not.toHaveBeenCalled();
  });

  it('resolves explicit accountUserId when ws matches a primary server target', () => {
    const matchingWs = makeWsMock({ serverId: 'srv-a', accountUserId: 'acct-a' });
    expect(resolveMatchedReconnectWs(matchingWs, 'srv-a', null)).toBe(matchingWs);
    expect(resolveScopedAccountUserId(matchingWs, 'srv-a', null)).toBe('acct-a');
    expect(matchingWs.getExplicitAccountUserId).toHaveBeenCalled();
  });

  it('replays transient outbox entries with serverId=undefined when the bound ws reconnects', async () => {
    const ws = makeWsMock({ serverId: 'srv-local', accountUserId: 'acct-local', connected: false });
    const scope = { serverId: undefined, sessionName: 'deck_local_voice' };
    enqueueReconnectOutboxEntry({
      scope,
      commandId: 'cmd-local-1',
      text: 'retry after reconnect',
      ws,
      initialNextRetryAtMs: Date.now(),
    });

    // While disconnected and without serverId, nothing is sent and entry stays pending.
    expect(await flushReconnectOutboxForScope(scope, { ws })).toBe(0);
    expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalled();

    // Once ws reconnects, entry replays cleanly via WS.
    ws.connected = true;
    expect(await flushReconnectOutboxForScope(scope, { ws, force: true })).toBe(1);
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_local_voice',
      text: 'retry after reconnect',
      commandId: 'cmd-local-1',
    }));
  });
});
