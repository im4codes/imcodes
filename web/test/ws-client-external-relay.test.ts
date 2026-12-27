/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configure, onAuthExpired } from '../src/api.js';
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
});
