/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../src/api.js';
import { configure, onAuthExpired } from '../src/api.js';
import { USER_PREF_CHANGED_WS_TYPE } from '@shared/non-developer-mode.js';
import { MACHINE_TERMINAL_MSG } from '@shared/machine-terminal.js';
import { WsClient, type ServerMessage } from '../src/ws-client.js';
import type { PcAppRelaysBridge } from '../src/multi-relay.js';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  url: string;
  private listeners: Record<string, Array<(ev: unknown) => void>> = {};

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }

  send = vi.fn();

  close(code?: number, reason?: string) {
    this.readyState = MockWebSocket.CLOSED;
    for (const fn of this.listeners.close ?? []) fn({ code, reason });
  }
}

const flushAsync = () => new Promise<void>((r) => setTimeout(r, 0));

describe('WsClient externalRelayOrigin', () => {
  let openedUrls: string[] = [];

  beforeEach(() => {
    openedUrls = [];
    configure('https://relay-primary.example');
    vi.stubGlobal('WebSocket', class extends MockWebSocket {
      constructor(url: string) {
        super(url);
        openedUrls.push(url);
      }
    });
  });

  afterEach(() => {
    delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    configure('');
    onAuthExpired(() => {});
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('requests ws-ticket from external relay and opens direct wss:// socket to that relay', async () => {
    const relayFetch = vi.fn(async (input: { origin: string; path: string; method?: string; body?: string }) => {
      expect(input.origin).toBe('https://relay-b.example');
      expect(input.path).toBe('/api/auth/ws-ticket');
      expect(input.method).toBe('POST');
      expect(JSON.parse(input.body ?? '{}')).toEqual({ serverId: 'srv-ext-1' });
      return {
        ok: true as const,
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({ ticket: 'ext-ws-ticket-42' }),
      };
    });
    const bridge: PcAppRelaysBridge = {
      listSaved: async () => ({ ok: true, relays: [] }),
      addRelay: async ({ url }) => ({ ok: true, origin: url, addedAt: 1 }),
      authorizeFromSession: async ({ origin }) => ({ ok: true, origin }),
      loginWithPassword: async ({ origin }) => ({ ok: true, origin }),
      saveApiKey: async ({ origin }) => ({ ok: true, origin }),
      removeCredential: async () => ({ ok: true }),
      fetch: relayFetch,
    };
    (globalThis as { __IMCODES_PC_APP__?: { relays: PcAppRelaysBridge } }).__IMCODES_PC_APP__ = { relays: bridge };

    const primaryFetchSpy = vi.fn();
    vi.stubGlobal('fetch', primaryFetchSpy);

    const client = new WsClient('https://relay-primary.example', 'srv-ext-1', {
      externalRelayOrigin: 'https://relay-b.example/ignored-path',
    });
    expect(client.getExternalRelayOrigin()).toBe('https://relay-b.example');

    client.connect();
    await flushAsync();

    expect(relayFetch).toHaveBeenCalledTimes(1);
    expect(primaryFetchSpy).not.toHaveBeenCalled();
    expect(openedUrls).toEqual(['wss://relay-b.example/api/server/srv-ext-1/ws?ticket=ext-ws-ticket-42']);
    client.disconnect();
  });

  it('never logs out the primary relay session when an external relay ws-ticket returns 401', async () => {
    const expiredSpy = vi.fn();
    onAuthExpired(expiredSpy);
    const bridge: PcAppRelaysBridge = {
      listSaved: async () => ({ ok: true, relays: [] }),
      addRelay: async ({ url }) => ({ ok: true, origin: url, addedAt: 1 }),
      authorizeFromSession: async ({ origin }) => ({ ok: true, origin }),
      loginWithPassword: async ({ origin }) => ({ ok: true, origin }),
      saveApiKey: async ({ origin }) => ({ ok: true, origin }),
      removeCredential: async () => ({ ok: true }),
      fetch: async () => ({
        ok: true as const,
        status: 401,
        statusText: 'Unauthorized',
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({ error: 'invalid_token' }),
      }),
    };
    (globalThis as { __IMCODES_PC_APP__?: { relays: PcAppRelaysBridge } }).__IMCODES_PC_APP__ = { relays: bridge };

    const events: ServerMessage[] = [];
    const client = new WsClient('https://relay-primary.example', 'srv-ext-2', {
      externalRelayOrigin: 'https://relay-b.example',
    });
    client.onMessage((msg) => events.push(msg));
    client.connect();
    await flushAsync();

    expect(expiredSpy).not.toHaveBeenCalled();
    expect(openedUrls).toHaveLength(0);
    expect(events).toContainEqual({
      type: 'session.event',
      event: 'connect_error',
      session: '',
      state: 'error',
      reason: 'ws_auth_401',
    });
    client.disconnect();
  });

  it('fails closed without touching primary relay fetch or WebSocket when explicit externalRelayOrigin is invalid', async () => {
    const primaryFetchSpy = vi.fn();
    vi.stubGlobal('fetch', primaryFetchSpy);

    for (const badOrigin of ['http://insecure.example', 'not-a-url', 'ftp://relay.example']) {
      const events: ServerMessage[] = [];
      const client = new WsClient('https://relay-primary.example', 'srv-ext-bad', {
        externalRelayOrigin: badOrigin,
      });
      expect(client.getExternalRelayOrigin()).toBeNull();
      client.onMessage((msg) => events.push(msg));
      client.connect();
      await flushAsync();

      expect(primaryFetchSpy).not.toHaveBeenCalled();
      expect(openedUrls).toHaveLength(0);
      expect(events).toContainEqual({
        type: 'session.event',
        event: 'connect_error',
        session: '',
        state: 'error',
        reason: 'ws_ticket_failed',
      });
      client.disconnect();
    }
  });

  it('P1-14: ignores USER_PREF_CHANGED_WS_TYPE on external-relay and share sockets', () => {
    const prefSpy = vi.spyOn(api, 'applyRemoteUserPrefChanged').mockImplementation(() => {});
    const extClient = new WsClient('https://relay-primary.example', 'srv-ext-pref', {
      externalRelayOrigin: 'https://relay-b.example',
    });
    const shareClient = new WsClient('https://relay-primary.example', 'srv-share-pref', {
      shareTarget: { sessionName: 'deck_shared' } as never,
    });
    const primaryClient = new WsClient('https://relay-primary.example', 'srv-primary-pref');

    const msg = { type: USER_PREF_CHANGED_WS_TYPE, key: 'theme', value: 'light', revision: 9 } as ServerMessage;
    (extClient as unknown as { dispatch: (m: ServerMessage) => void }).dispatch(msg);
    (shareClient as unknown as { dispatch: (m: ServerMessage) => void }).dispatch(msg);
    expect(prefSpy).not.toHaveBeenCalled();

    (primaryClient as unknown as { dispatch: (m: ServerMessage) => void }).dispatch(msg);
    expect(prefSpy).toHaveBeenCalledTimes(1);
    extClient.disconnect();
    shareClient.disconnect();
    primaryClient.disconnect();
  });

  it('P1-14: getAccountUserId never falls back to primary server mapping on external-relay or share sockets', () => {
    const primaryAccountSpy = vi.spyOn(api, 'getServerAccountUserId').mockReturnValue('primary-acct-99');

    const extClient = new WsClient('https://relay-primary.example', 'srv-ext-acct', {
      externalRelayOrigin: 'https://relay-b.example',
    });
    const shareClient = new WsClient('https://relay-primary.example', 'srv-share-acct', {
      shareTarget: { sessionName: 'deck_shared' } as never,
    });
    const primaryClient = new WsClient('https://relay-primary.example', 'srv-primary-acct');

    expect(extClient.getAccountUserId()).toBeNull();
    expect(shareClient.getAccountUserId()).toBeNull();
    expect(primaryAccountSpy).not.toHaveBeenCalled();

    expect(primaryClient.getAccountUserId()).toBe('primary-acct-99');
    expect(primaryAccountSpy).toHaveBeenCalledWith('srv-primary-acct');
    extClient.disconnect();
    shareClient.disconnect();
    primaryClient.disconnect();
  });

  it('P1-14: cloneSessionGroup uses relayApiFetch with accountUserId on external relay and fails closed on invalid origin', async () => {
    const relayFetch = vi.fn(async () => ({
      ok: true as const,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      bodyText: '{}',
    }));
    const bridge: PcAppRelaysBridge = {
      listSaved: async () => ({ ok: true, relays: [] }),
      addRelay: async ({ url }) => ({ ok: true, origin: url, addedAt: 1 }),
      authorizeFromSession: async ({ origin }) => ({ ok: true, origin }),
      loginWithPassword: async ({ origin }) => ({ ok: true, origin }),
      saveApiKey: async ({ origin }) => ({ ok: true, origin }),
      removeCredential: async () => ({ ok: true }),
      fetch: relayFetch,
    };
    (globalThis as { __IMCODES_PC_APP__?: { relays: PcAppRelaysBridge } }).__IMCODES_PC_APP__ = { relays: bridge };
    const primaryFetchSpy = vi.fn();
    vi.stubGlobal('fetch', primaryFetchSpy);

    const extClient = new WsClient('https://relay-primary.example', 'srv-ext-clone', {
      externalRelayOrigin: 'https://relay-b.example',
      accountUserId: 'ext-user-7',
    });
    await extClient.cloneSessionGroup({
      serverId: 'srv-ext-clone',
      sourceMainSessionName: 'deck_app_brain',
      idempotencyKey: 'idem-1',
    });
    expect(primaryFetchSpy).not.toHaveBeenCalled();
    expect(relayFetch).toHaveBeenCalledTimes(1);
    expect(relayFetch.mock.calls[0]?.[0]).toMatchObject({
      origin: 'https://relay-b.example',
      path: '/api/server/srv-ext-clone/sessions/deck_app_brain/group-clone',
      method: 'POST',
    });

    const badClient = new WsClient('https://relay-primary.example', 'srv-ext-clone', {
      externalRelayOrigin: 'http://insecure.example',
    });
    await expect(badClient.cloneSessionGroup({
      serverId: 'srv-ext-clone',
      sourceMainSessionName: 'deck_app_brain',
      idempotencyKey: 'idem-2',
    })).rejects.toThrow('invalid_external_relay_origin');
    expect(primaryFetchSpy).not.toHaveBeenCalled();
    extClient.disconnect();
    badClient.disconnect();
  });

  it('MT-P1-2: clears lastSentMachineResize on OPENED so corrective resize with initial dims is sent', () => {
    const client = new WsClient('https://relay-primary.example', 'srv-mt');
    const mockWs = new MockWebSocket('wss://relay-primary.example/api/server/srv-mt/ws');
    mockWs.readyState = MockWebSocket.OPEN;
    (client as unknown as { ws: MockWebSocket; _connected: boolean }).ws = mockWs;
    (client as unknown as { ws: MockWebSocket; _connected: boolean })._connected = true;

    expect(client.openMachineTerminal({
      terminalId: 'term-1',
      cols: 120,
      rows: 40,
      requestId: 'req-1',
    })).toBe(true);
    mockWs.send.mockClear();

    // Without OPENED, duplicate dims are suppressed unless force=true.
    client.sendMachineTerminalResize('term-1', 120, 40);
    expect(mockWs.send).not.toHaveBeenCalled();

    client.sendMachineTerminalResize('term-1', 120, 40, true);
    expect(mockWs.send).toHaveBeenCalledTimes(1);
    mockWs.send.mockClear();

    // Simulate OPENED with mismatched remote dimensions via requestId lookup.
    (client as unknown as { dispatch: (m: ServerMessage) => void }).dispatch({
      type: MACHINE_TERMINAL_MSG.OPENED,
      requestId: 'req-1',
      cols: 80,
      rows: 24,
    } as ServerMessage);

    client.sendMachineTerminalResize('term-1', 120, 40);
    expect(mockWs.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(mockWs.send.mock.calls[0]?.[0]))).toMatchObject({
      type: MACHINE_TERMINAL_MSG.RESIZE,
      terminalId: 'term-1',
      cols: 120,
      rows: 40,
    });
    client.disconnect();
  });
});
