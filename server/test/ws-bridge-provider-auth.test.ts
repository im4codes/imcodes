/**
 * @vitest-environment node
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WsBridge } from '../src/ws/bridge.js';
import {
  PROVIDER_AUTH_MSG,
  PROVIDER_AUTH_STATUS,
} from '../../shared/provider-auth.js';

vi.mock('../src/security/crypto.js', () => ({ sha256Hex: (_s: string) => 'valid-hash' }));
vi.mock('../src/routes/push.js', () => ({ dispatchPush: vi.fn() }));

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void): void {
    this.sent.push(data);
    callback?.();
  }
  close(): void { this.closed = true; this.readyState = 3; this.emit('close'); }
  get sentJson(): Array<Record<string, unknown>> {
    return this.sent.filter((s): s is string => typeof s === 'string').map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

function makeOwnerDb(nodeRole: 'full' | 'controlled' = 'full') {
  return {
    queryOne: async () => ({
      token_hash: 'valid-hash',
      user_id: 'owner-1',
      owner_status: 'active',
      node_role: nodeRole,
      revoked_at: null,
    }),
    query: async () => [],
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
    close: () => {},
  } as unknown as import('../src/db/client.js').Database;
}

const flushAsync = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe('WsBridge: provider.auth owner-only relay', () => {
  let serverId: string;

  beforeEach(() => { serverId = `test-pauth-${Math.random().toString(36).slice(2)}`; });
  afterEach(() => { WsBridge.getAll().clear(); vi.clearAllMocks(); });

  it('forwards owner START/SUBMIT_CODE/CANCEL, rejects non-owners and invalid payloads, and restricts STATE to owner browsers', async () => {
    const bridge = WsBridge.get(serverId);
    const db = makeOwnerDb('full');
    const daemon = new MockWs();
    const ownerBrowser = new MockWs();
    const otherGroupBrowser = new MockWs();
    const controlledBrowser = new MockWs();
    const shareViewer = new MockWs();

    bridge.handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok' }));
    await flushAsync();

    bridge.handleBrowserConnection(ownerBrowser as never, 'owner-1', db);
    bridge.handleBrowserConnection(otherGroupBrowser as never, 'other-user', db, false, false, 0, true);
    bridge.handleBrowserConnection(controlledBrowser as never, 'owner-1', db, false, true);
    bridge.handleShareBrowserConnection(shareViewer as never, 'viewer-1', db, {
      ticketId: 'ticket-1',
      target: { kind: 'server', serverId },
      snapshot: {
        shareId: 'share-1',
        token: 'share-tok',
        effectiveRole: 'participant',
        serverParticipantAuthority: null,
        expiresAt: Date.now() + 60_000,
        revokedAt: null,
      } as never,
    });
    await flushAsync();

    // 1. Share viewer, non-owner group socket, and controlled-target socket must not trigger auth flows
    shareViewer.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.START, agentId: 'codebuddy-cn' }));
    otherGroupBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.START, agentId: 'codebuddy-cn' }));
    otherGroupBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.SUBMIT_CODE, flowId: 'flow_1', input: 'abc' }));
    otherGroupBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.CANCEL, flowId: 'flow_1' }));
    controlledBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.START, agentId: 'codebuddy-cn' }));
    await flushAsync();

    expect(daemon.sentJson.filter((m) => m.type === PROVIDER_AUTH_MSG.START)).toHaveLength(0);
    expect(daemon.sentJson.filter((m) => m.type === PROVIDER_AUTH_MSG.SUBMIT_CODE)).toHaveLength(0);
    expect(daemon.sentJson.filter((m) => m.type === PROVIDER_AUTH_MSG.CANCEL)).toHaveLength(0);
    expect(otherGroupBrowser.sentJson).toContainEqual({
      type: 'error',
      code: 'unauthorized',
      originalType: PROVIDER_AUTH_MSG.START,
    });

    // 2. Owner malformed / injection payloads (including invalid flowId with valid agentId) are rejected cleanly
    ownerBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.START, agentId: 'codex-sdk' }));
    ownerBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.SUBMIT_CODE, flowId: 'flow_1', input: 'code\nwhoami' }));
    ownerBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.CANCEL }));
    ownerBrowser.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: 'bad flow id!',
      agentId: 'trae-cli',
    }));
    await flushAsync();
    expect(daemon.sentJson.filter((m) => m.type?.toString().startsWith('provider.auth.'))).toHaveLength(0);
    expect(ownerBrowser.sentJson).toContainEqual({
      type: 'error',
      code: 'invalid_provider_auth_message',
      originalType: PROVIDER_AUTH_MSG.SUBMIT_CODE,
    });
    expect(ownerBrowser.sentJson).toContainEqual({
      type: 'error',
      code: 'invalid_provider_auth_message',
      originalType: PROVIDER_AUTH_MSG.CANCEL,
    });

    // 3. Valid owner START / SUBMIT_CODE / CANCEL strip extra fields and forward to daemon
    ownerBrowser.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.START,
      agentId: 'trae-cli',
      sessionName: 'deck_app_brain',
      trigger: 'manual',
      extraNoise: 123,
    }));
    ownerBrowser.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.SUBMIT_CODE,
      flowId: 'flow_trae_1',
      input: 'https://console.enterprise.trae.cn/callback?code=xyz',
    }));
    ownerBrowser.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: 'flow_trae_1',
      agentId: 'trae-cli',
    }));
    await flushAsync();

    expect(daemon.sentJson).toContainEqual({
      type: PROVIDER_AUTH_MSG.START,
      agentId: 'trae-cli',
      sessionName: 'deck_app_brain',
      trigger: 'manual',
    });
    expect(daemon.sentJson).toContainEqual({
      type: PROVIDER_AUTH_MSG.SUBMIT_CODE,
      flowId: 'flow_trae_1',
      input: 'https://console.enterprise.trae.cn/callback?code=xyz',
    });
    expect(daemon.sentJson).toContainEqual({
      type: PROVIDER_AUTH_MSG.CANCEL,
      flowId: 'flow_trae_1',
      agentId: 'trae-cli',
    });

    // 4. Daemon STATE reaches ONLY owner browsers, never shareViewer / group / controlled, and drops unsafe URLs
    const awaitingState = {
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'flow_trae_1',
      agentId: 'trae-cli',
      status: PROVIDER_AUTH_STATUS.AWAITING_USER,
      authUrl: 'https://console.enterprise.trae.cn/authorization?state=1',
      needsCodeInput: true,
      updatedAt: 1_700_000_000_000,
    };
    daemon.emit('message', JSON.stringify(awaitingState));
    daemon.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'flow_bad_url',
      agentId: 'codebuddy-cn',
      status: PROVIDER_AUTH_STATUS.AWAITING_USER,
      authUrl: 'javascript:alert(1)',
      updatedAt: 1_700_000_000_001,
    }));
    await flushAsync();

    expect(ownerBrowser.sentJson).toContainEqual(awaitingState);
    expect(otherGroupBrowser.sentJson.some((m) => m.type === PROVIDER_AUTH_MSG.STATE)).toBe(false);
    expect(shareViewer.sentJson.some((m) => m.type === PROVIDER_AUTH_MSG.STATE)).toBe(false);
    expect(controlledBrowser.sentJson.some((m) => m.type === PROVIDER_AUTH_MSG.STATE)).toBe(false);
    // Unsafe URL stripped to undefined by validator
    const sanitizedFlow = ownerBrowser.sentJson.find((m) => m.flowId === 'flow_bad_url');
    expect(sanitizedFlow).toBeDefined();
    expect(sanitizedFlow?.authUrl).toBeUndefined();

    // 5. Reconnecting owner browser receives non-terminal active flow replay; terminal clears cache
    const secondOwnerBrowser = new MockWs();
    bridge.handleBrowserConnection(secondOwnerBrowser as never, 'owner-1', db);
    await flushAsync();
    expect(secondOwnerBrowser.sentJson).toContainEqual(awaitingState);

    const terminalState = {
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'flow_trae_1',
      agentId: 'trae-cli',
      status: PROVIDER_AUTH_STATUS.SUCCEEDED,
      updatedAt: 1_700_000_000_500,
    };
    daemon.emit('message', JSON.stringify(terminalState));
    await flushAsync();

    const thirdOwnerBrowser = new MockWs();
    bridge.handleBrowserConnection(thirdOwnerBrowser as never, 'owner-1', db);
    await flushAsync();
    expect(thirdOwnerBrowser.sentJson.some((m) => m.flowId === 'flow_trae_1')).toBe(false);
  });

  it('returns offline failure state for START when daemon is disconnected and rejects controlled-node daemons', async () => {
    const bridge = WsBridge.get(serverId);
    const db = makeOwnerDb('controlled');
    const daemon = new MockWs();
    const ownerBrowser = new MockWs();

    bridge.handleBrowserConnection(ownerBrowser as never, 'owner-1', db);
    ownerBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.START, agentId: 'doubao-cli' }));
    await flushAsync();

    expect(ownerBrowser.sentJson.some((m) => (
      m.type === PROVIDER_AUTH_MSG.STATE
      && m.agentId === 'doubao-cli'
      && m.status === PROVIDER_AUTH_STATUS.FAILED
      && m.error === 'Daemon offline'
    ))).toBe(true);

    // Controlled node daemon refuses provider.auth commands from owner browser too
    bridge.handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok' }));
    await flushAsync();

    ownerBrowser.emit('message', JSON.stringify({ type: PROVIDER_AUTH_MSG.START, agentId: 'codebuddy-cn' }));
    await flushAsync();
    expect(daemon.sentJson.filter((m) => m.type === PROVIDER_AUTH_MSG.START)).toHaveLength(0);
    expect(ownerBrowser.sentJson).toContainEqual({
      type: 'error',
      code: 'unauthorized',
      originalType: PROVIDER_AUTH_MSG.START,
    });
  });

  it('forwards validated TRAE accountType/needsAccountType and strips invalid or non-TRAE values', async () => {
    const bridge = WsBridge.get(serverId);
    const db = makeOwnerDb('full');
    const daemon = new MockWs();
    const ownerBrowser = new MockWs();

    bridge.handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: 'tok' }));
    await flushAsync();
    bridge.handleBrowserConnection(ownerBrowser as never, 'owner-1', db);
    await flushAsync();

    ownerBrowser.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.START,
      agentId: 'trae-cli',
      accountType: 'personal',
    }));
    ownerBrowser.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.START,
      agentId: 'trae-cli',
      accountType: 'personal; calc',
    }));
    ownerBrowser.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.START,
      agentId: 'codebuddy-cn',
      accountType: 'enterprise',
    }));
    await flushAsync();

    const startMsgs = daemon.sentJson.filter((m) => m.type === PROVIDER_AUTH_MSG.START);
    expect(startMsgs).toEqual([
      { type: PROVIDER_AUTH_MSG.START, agentId: 'trae-cli', accountType: 'personal' },
      { type: PROVIDER_AUTH_MSG.START, agentId: 'trae-cli' },
      { type: PROVIDER_AUTH_MSG.START, agentId: 'codebuddy-cn' },
    ]);

    daemon.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'flow_trae_pick',
      agentId: 'trae-cli',
      status: PROVIDER_AUTH_STATUS.AWAITING_USER,
      needsAccountType: true,
      updatedAt: 1_700_000_000_100,
    }));
    daemon.emit('message', JSON.stringify({
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'flow_cb_strip',
      agentId: 'codebuddy-cn',
      status: PROVIDER_AUTH_STATUS.AWAITING_USER,
      needsAccountType: true,
      accountType: 'personal',
      updatedAt: 1_700_000_000_200,
    }));
    await flushAsync();

    expect(ownerBrowser.sentJson.find((m) => m.flowId === 'flow_trae_pick')).toMatchObject({
      agentId: 'trae-cli',
      needsAccountType: true,
    });
    const cbState = ownerBrowser.sentJson.find((m) => m.flowId === 'flow_cb_strip');
    expect(cbState).toBeTruthy();
    expect(cbState).not.toHaveProperty('needsAccountType');
    expect(cbState).not.toHaveProperty('accountType');
  });
});
