/**
 * @vitest-environment node
 */
import { EventEmitter } from 'node:events';
import { createServer, type Server as HttpServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { setupWebSocketUpgrade } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import { signJwt } from '../src/security/crypto.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { ADMIN_OR_OWNER_REQUIRED_REASON } from '../../shared/tab-sharing.js';
import { activeUserAnswer } from './helpers/user-status.js';

vi.mock('../src/routes/push.js', () => ({ dispatchPush: vi.fn() }));

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  closeCode?: number;
  closeReason?: string;
  readyState = WebSocket.OPEN;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void): void {
    this.sent.push(data);
    callback?.();
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  get sentJson(): Array<Record<string, unknown>> {
    return this.sent
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => JSON.parse(entry) as Record<string, unknown>);
  }
}

const flushAsync = () => new Promise<void>((resolve) => {
  setImmediate(resolve);
});

function makeBridgeDb(opts: {
  serverId: string;
  ownerId: string;
  tokenHash: string;
  teamRoles?: Record<string, 'admin' | 'member'>;
}): Database {
  const teamRoles = opts.teamRoles ?? {};
  return {
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as T;
      const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalized.includes('from sessions where server_id = $1 and name = $2')) {
        return { name: String(params[1]) } as T;
      }
      if (normalized.includes('from sub_sessions where server_id = $1 and id = $2')) {
        return { id: String(params[1]) } as T;
      }
      if (normalized.includes('from servers where id = $1 and revoked_at is null')) {
        return {
          node_role: 'full',
          user_id: opts.ownerId,
          owner_status: 'active',
          actor_status: 'active',
        } as T;
      }
      if (normalized.includes('from servers where id = $1')) {
        return {
          id: opts.serverId,
          token_hash: opts.tokenHash,
          user_id: opts.ownerId,
          owner_status: 'active',
          node_role: 'full',
          revoked_at: null,
        } as T;
      }
      if (normalized.includes('from machine_groups') && normalized.includes('join team_members')) {
        const uid = String(params[1]);
        const role = teamRoles[uid];
        return role ? ({ role } as T) : null;
      }
      if (normalized.includes('select sessions_valid_after, password_must_change, status from users')) {
        return { sessions_valid_after: 0, password_must_change: false, status: 'active' } as T;
      }
      if (normalized.includes('select runtime_type')) {
        return { runtime_type: 'process' } as T;
      }
      return null;
    },
    query: async () => [],
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({
      query: async () => [],
      queryOne: async () => null,
      execute: async () => ({ changes: 1 }),
    }),
    close: () => {},
  } as unknown as Database;
}

describe('WsBridge team member vs admin vs owner authorization', () => {
  let serverId: string;
  let ownerId: string;
  let daemonToken: string;

  beforeEach(async () => {
    serverId = `test-team-ws-${Math.random().toString(36).slice(2)}`;
    ownerId = 'owner-user';
    daemonToken = 'daemon-secret-token';
  });

  afterEach(() => {
    WsBridge.getAll().clear();
    vi.clearAllMocks();
  });

  async function setupAuthenticatedBridge(teamRoles: Record<string, 'admin' | 'member'> = {
    'admin-user': 'admin',
    'member-user': 'member',
  }) {
    const { sha256Hex } = await import('../src/security/crypto.js');
    const db = makeBridgeDb({
      serverId,
      ownerId,
      tokenHash: sha256Hex(daemonToken),
      teamRoles,
    });
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: daemonToken }));
    await flushAsync();
    daemon.sent.length = 0;
    return { bridge, daemon, db };
  }

  it('rejects privileged session/subsession control frames for team member without daemon forwarding or incognito side effects, while preserving admin and owner', async () => {
    const { bridge, daemon, db } = await setupAuthenticatedBridge();
    const ownerWs = new MockWs();
    const adminWs = new MockWs();
    const memberWs = new MockWs();
    const defaultRoleGroupWs = new MockWs();

    bridge.handleBrowserConnection(ownerWs as never, ownerId, db);
    bridge.handleBrowserConnection(adminWs as never, 'admin-user', db, false, false, 0, true, undefined, 'admin');
    bridge.handleBrowserConnection(memberWs as never, 'member-user', db, false, false, 0, true, undefined, 'member');
    // Backward-compatible call without standardGroupRole must fail closed as member
    bridge.handleBrowserConnection(defaultRoleGroupWs as never, 'legacy-group-user', db, false, false, 0, true);
    await flushAsync();

    const privilegedFrames: Array<Record<string, unknown>> = [
      { type: 'session.start', project: 'proj', dir: '/tmp/proj', requestId: 'req-start' },
      { type: 'session.stop', project: 'proj', requestId: 'req-stop' },
      { type: 'session.restart', sessionName: 'deck_proj_brain', requestId: 'req-restart' },
      { type: 'session.rename', sessionName: 'deck_proj_brain', projectName: 'renamed', requestId: 'req-rename' },
      { type: 'session.relabel', sessionName: 'deck_proj_brain', label: 'New Label', requestId: 'req-relabel' },
      {
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_proj_brain',
        transportConfig: { supervision: { mode: 'off' } },
        requestId: 'req-tc',
      },
      {
        type: DAEMON_COMMAND_TYPES.SESSION_EXECUTION_CLONES,
        sessionName: 'deck_proj_brain',
        text: 'clone worker',
        requestId: 'req-exec-clones',
      },
      {
        type: 'subsession.start',
        id: 'incog123',
        sessionType: 'claude-code-sdk',
        parentSession: 'deck_proj_brain',
        incognito: true,
        requestId: 'req-sub-start',
      },
      { type: 'subsession.stop', sessionName: 'deck_sub_incog123', requestId: 'req-sub-stop' },
      { type: 'subsession.restart', sessionName: 'deck_sub_1', requestId: 'req-sub-restart' },
      { type: 'subsession.rebuild_all', supportsCreatedBatch: true, requestId: 'req-sub-rebuild' },
      { type: 'subsession.set_model', sessionName: 'deck_sub_1', model: 'gpt-5', requestId: 'req-sub-model' },
      { type: 'subsession.rename', sessionName: 'deck_sub_1', label: 'Renamed Sub', requestId: 'req-sub-rename' },
      { type: 'subsession.update', sessionName: 'deck_sub_1', label: 'Updated Sub', requestId: 'req-sub-update' },
      { type: 'subsession.delete', sessionName: 'deck_sub_1', requestId: 'req-sub-delete' },
      { type: 'subsession.remove', sessionName: 'deck_sub_1', requestId: 'req-sub-remove' },
      {
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_sub_1',
        transportConfig: { custom: true },
        requestId: 'req-sub-tc',
      },
    ];

    // 1. Member and conservative-default group sockets are denied on every privileged frame
    for (const socket of [memberWs, defaultRoleGroupWs]) {
      socket.sent.length = 0;
      for (const frame of privilegedFrames) {
        socket.emit('message', JSON.stringify(frame));
      }
    }
    await flushAsync();

    expect(daemon.sentJson).toEqual([]);
    const internalBridge = bridge as unknown as {
      incognitoSessions: Set<string>;
      pendingIncognitoSubSessionStarts: Map<string, unknown>;
      activeSubSessions: Map<string, unknown>;
      incognitoSubSessionMetadata: Map<string, unknown>;
      batchCreatedBrowsers: Set<WebSocket>;
    };
    expect(internalBridge.incognitoSessions.size).toBe(0);
    expect(internalBridge.pendingIncognitoSubSessionStarts.size).toBe(0);
    expect(internalBridge.activeSubSessions.size).toBe(0);
    expect(internalBridge.incognitoSubSessionMetadata.size).toBe(0);
    expect(internalBridge.batchCreatedBrowsers.has(memberWs as never)).toBe(false);
    expect(internalBridge.batchCreatedBrowsers.has(defaultRoleGroupWs as never)).toBe(false);

    for (const socket of [memberWs, defaultRoleGroupWs]) {
      for (const frame of privilegedFrames) {
        expect(socket.sentJson).toContainEqual(expect.objectContaining({
          type: 'error',
          code: ADMIN_OR_OWNER_REQUIRED_REASON,
          reason: ADMIN_OR_OWNER_REQUIRED_REASON,
          originalType: frame.type,
          requestId: frame.requestId,
        }));
      }
    }

    // 2. When a privileged frame carries commandId, member gets command.ack error
    memberWs.sent.length = 0;
    memberWs.emit('message', JSON.stringify({
      type: 'session.restart',
      sessionName: 'deck_proj_brain',
      commandId: 'cmd-priv-1',
    }));
    memberWs.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SESSION_EXECUTION_CLONES,
      sessionName: 'deck_proj_brain',
      text: 'clone worker',
      commandId: 'cmd-priv-clones-1',
    }));
    await flushAsync();
    expect(daemon.sentJson).toEqual([]);
    expect(memberWs.sentJson).toContainEqual({
      type: 'command.ack',
      commandId: 'cmd-priv-1',
      session: 'deck_proj_brain',
      sessionName: 'deck_proj_brain',
      status: 'error',
      error: ADMIN_OR_OWNER_REQUIRED_REASON,
    });
    expect(memberWs.sentJson).toContainEqual({
      type: 'command.ack',
      commandId: 'cmd-priv-clones-1',
      session: 'deck_proj_brain',
      sessionName: 'deck_proj_brain',
      status: 'error',
      error: ADMIN_OR_OWNER_REQUIRED_REASON,
    });

    // 3. Admin and owner retain full privileged WS control
    for (const socket of [adminWs, ownerWs]) {
      daemon.sent.length = 0;
      for (const frame of privilegedFrames) {
        socket.emit('message', JSON.stringify(frame));
      }
      await flushAsync();
      for (const frame of privilegedFrames) {
        expect(daemon.sentJson.some((sent) => sent.type === frame.type)).toBe(true);
      }
    }
  });

  it('preserves team member permissions for session.send, session.cancel, terminal input/resize, and read-only subscriptions', async () => {
    const { bridge, daemon, db } = await setupAuthenticatedBridge();
    const memberWs = new MockWs();
    bridge.handleBrowserConnection(memberWs as never, 'member-user', db, false, false, 0, true, undefined, 'member');
    await flushAsync();
    memberWs.sent.length = 0;

    memberWs.emit('message', JSON.stringify({ type: 'ping', id: 42 }));
    memberWs.emit('message', JSON.stringify({ type: 'terminal.subscribe', session: 'deck_proj_brain', raw: true }));
    memberWs.emit('message', JSON.stringify({ type: 'chat.subscribe', sessionId: 'deck_proj_brain' }));
    memberWs.emit('message', JSON.stringify({ type: 'timeline.subscribe', sessionName: 'deck_proj_brain', mode: 'full' }));
    memberWs.emit('message', JSON.stringify({ type: 'subsession.read_response', sessionName: 'deck_sub_1' }));
    memberWs.emit('message', JSON.stringify({ type: 'session.input', sessionName: 'deck_proj_brain', data: 'ls\n' }));
    memberWs.emit('message', JSON.stringify({ type: 'session.resize', sessionName: 'deck_proj_brain', cols: 120, rows: 40 }));
    memberWs.emit('message', JSON.stringify({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'hello from member',
      commandId: 'cmd-send-1',
    }));
    memberWs.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SESSION_CANCEL,
      sessionName: 'deck_proj_brain',
      commandId: 'cmd-cancel-1',
    }));

    await flushAsync();
    // Wait a tick for async subscription DB checks and owner command queue
    await new Promise((r) => setTimeout(r, 30));

    expect(memberWs.sentJson).toContainEqual({ type: 'pong', id: 42 });
    expect(memberWs.sentJson.some((m) => m.type === 'error')).toBe(false);
    expect(daemon.sentJson.some((m) => m.type === 'subsession.read_response')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'session.input' && m.data === 'ls\n')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'session.resize' && m.cols === 120)).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === 'session.send' && m.commandId === 'cmd-send-1' && m.userId === 'member-user')).toBe(true);
    expect(daemon.sentJson.some((m) => m.type === DAEMON_COMMAND_TYPES.SESSION_CANCEL && m.commandId === 'cmd-cancel-1')).toBe(true);
  });

  it('cleans up standardGroupBrowserRoles on disconnect and enforces live role updates on revalidateStandardBrowserSockets', async () => {
    const teamRoles: Record<string, 'admin' | 'member'> = { 'dynamic-user': 'admin' };
    const { bridge, daemon, db } = await setupAuthenticatedBridge(teamRoles);
    const dynamicWs = new MockWs();

    bridge.handleBrowserConnection(dynamicWs as never, 'dynamic-user', db, false, false, 0, true, undefined, 'admin');
    await flushAsync();

    const internalBridge = bridge as unknown as {
      standardGroupBrowserSockets: Set<WebSocket>;
      standardGroupBrowserRoles: Map<WebSocket, 'admin' | 'member'>;
    };
    expect(internalBridge.standardGroupBrowserSockets.has(dynamicWs as never)).toBe(true);
    expect(internalBridge.standardGroupBrowserRoles.get(dynamicWs as never)).toBe('admin');

    // Demote live from admin -> member
    teamRoles['dynamic-user'] = 'member';
    await bridge.revalidateStandardBrowserSockets('dynamic-user', db);
    expect(internalBridge.standardGroupBrowserRoles.get(dynamicWs as never)).toBe('member');

    dynamicWs.sent.length = 0;
    daemon.sent.length = 0;
    dynamicWs.emit('message', JSON.stringify({ type: 'session.start', project: 'proj' }));
    await flushAsync();
    expect(daemon.sentJson).toEqual([]);
    expect(dynamicWs.sentJson).toContainEqual(expect.objectContaining({
      type: 'error',
      code: ADMIN_OR_OWNER_REQUIRED_REASON,
      originalType: 'session.start',
    }));

    // Disconnect clears both set and map
    dynamicWs.close();
    await flushAsync();
    expect(internalBridge.standardGroupBrowserSockets.has(dynamicWs as never)).toBe(false);
    expect(internalBridge.standardGroupBrowserRoles.has(dynamicWs as never)).toBe(false);
  });

  it('prevents stale out-of-order concurrent revalidateStandardBrowserSockets from reverting member demotion back to admin', async () => {
    const { bridge, daemon, db } = await setupAuthenticatedBridge({ 'race-user': 'admin' });
    const raceWs = new MockWs();
    bridge.handleBrowserConnection(raceWs as never, 'race-user', db, false, false, 0, true, undefined, 'admin');
    await flushAsync();

    const internalBridge = bridge as unknown as {
      standardGroupBrowserSockets: Set<WebSocket>;
      standardGroupBrowserRoles: Map<WebSocket, 'admin' | 'member'>;
      standardGroupLatestRevalidationEpochByUser: Map<string, number>;
    };
    expect(internalBridge.standardGroupBrowserRoles.get(raceWs as never)).toBe('admin');

    let resolveFirstRole!: (role: 'admin' | 'member' | null) => void;
    let rejectFirstRole!: (err: Error) => void;
    let resolveSecondRole!: (role: 'admin' | 'member' | null) => void;
    let rejectSecondRole!: (err: Error) => void;
    let roleCallIndex = 0;

    const controlledDb = {
      ...db,
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
        const normalized = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (normalized.includes('from machine_groups') && normalized.includes('join team_members')) {
          roleCallIndex += 1;
          const idx = roleCallIndex;
          const role = await new Promise<'admin' | 'member' | null>((resolve, reject) => {
            if (idx === 1) {
              resolveFirstRole = resolve;
              rejectFirstRole = reject;
            } else {
              resolveSecondRole = resolve;
              rejectSecondRole = reject;
            }
          });
          return role ? ({ role } as T) : null;
        }
        return db.queryOne<T>(sql, params);
      },
    } as unknown as Database;

    // Launch revalidation #1 (reads stale admin) and #2 (reads fresh member) concurrently
    const reval1 = bridge.revalidateStandardBrowserSockets('race-user', controlledDb);
    await flushAsync();
    const reval2 = bridge.revalidateStandardBrowserSockets('race-user', controlledDb);
    await flushAsync();

    // Newer revalidation #2 resolves FIRST with 'member'
    resolveSecondRole('member');
    await reval2;
    expect(internalBridge.standardGroupBrowserRoles.get(raceWs as never)).toBe('member');

    // Older revalidation #1 resolves SECOND with stale 'admin' — must NOT overwrite 'member'
    resolveFirstRole('admin');
    await reval1;
    expect(internalBridge.standardGroupBrowserRoles.get(raceWs as never)).toBe('member');

    // Privileged control frames remain blocked while ordinary collaboration still works
    raceWs.sent.length = 0;
    daemon.sent.length = 0;
    raceWs.emit('message', JSON.stringify({ type: 'session.start', project: 'proj' }));
    raceWs.emit('message', JSON.stringify({
      type: DAEMON_COMMAND_TYPES.SESSION_EXECUTION_CLONES,
      sessionName: 'deck_proj_brain',
      text: 'clone',
      commandId: 'race-clone-1',
    }));
    raceWs.emit('message', JSON.stringify({ type: 'ping', id: 7 }));
    raceWs.emit('message', JSON.stringify({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'allowed collab send',
      commandId: 'race-send-1',
    }));
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));

    expect(daemon.sentJson.some((m) => m.type === 'session.start')).toBe(false);
    expect(daemon.sentJson.some((m) => m.type === DAEMON_COMMAND_TYPES.SESSION_EXECUTION_CLONES)).toBe(false);
    expect(daemon.sentJson.some((m) => m.type === 'session.send' && m.commandId === 'race-send-1')).toBe(true);
    expect(raceWs.sentJson).toContainEqual({ type: 'pong', id: 7 });
    expect(raceWs.sentJson).toContainEqual(expect.objectContaining({
      type: 'error',
      code: ADMIN_OR_OWNER_REQUIRED_REASON,
      originalType: 'session.start',
    }));
    expect(raceWs.sentJson).toContainEqual({
      type: 'command.ack',
      commandId: 'race-clone-1',
      session: 'deck_proj_brain',
      sessionName: 'deck_proj_brain',
      status: 'error',
      error: ADMIN_OR_OWNER_REQUIRED_REASON,
    });

    // Also verify stale null (revoked) resolution cannot close socket when newer revalidation already started
    roleCallIndex = 0;
    const revokingStale = bridge.revalidateStandardBrowserSockets('race-user', controlledDb);
    await flushAsync();
    const newerValid = bridge.revalidateStandardBrowserSockets('race-user', controlledDb);
    await flushAsync();

    resolveFirstRole(null);
    await revokingStale;
    expect(raceWs.closed).toBe(false);

    resolveSecondRole('member');
    await newerValid;
    expect(raceWs.closed).toBe(false);
    expect(internalBridge.standardGroupBrowserRoles.get(raceWs as never)).toBe('member');

    // Verify stale query rejection AFTER newer revalidation succeeds neither closes socket nor fails latest state
    roleCallIndex = 0;
    const staleThrowing = bridge.revalidateStandardBrowserSockets('race-user', controlledDb);
    await flushAsync();
    const newerSuccess = bridge.revalidateStandardBrowserSockets('race-user', controlledDb);
    await flushAsync();

    resolveSecondRole('member');
    await newerSuccess;
    expect(raceWs.closed).toBe(false);
    expect(internalBridge.standardGroupBrowserRoles.get(raceWs as never)).toBe('member');

    rejectFirstRole(new Error('stale_db_timeout'));
    await expect(staleThrowing).resolves.toBeUndefined();
    expect(raceWs.closed).toBe(false);
    expect(internalBridge.standardGroupBrowserRoles.get(raceWs as never)).toBe('member');

    // Ordinary collaboration continues to work after stale rejection is ignored
    daemon.sent.length = 0;
    raceWs.emit('message', JSON.stringify({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'still alive after stale error',
      commandId: 'race-send-2',
    }));
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.sentJson.some((m) => m.type === 'session.send' && m.commandId === 'race-send-2')).toBe(true);

    // Latest query failure still fails closed and closes candidate sockets
    roleCallIndex = 0;
    const latestFailing = bridge.revalidateStandardBrowserSockets('race-user', controlledDb);
    await flushAsync();
    rejectFirstRole(new Error('latest_db_failure'));
    await expect(latestFailing).rejects.toThrow('latest_db_failure');
    expect(raceWs.closed).toBe(true);
    expect(raceWs.closeCode).toBe(1008);
    expect(raceWs.closeReason).toBe('machine_group_revalidation_failed');
    expect(internalBridge.standardGroupLatestRevalidationEpochByUser.has('race-user')).toBe(false);
  });

  it('passes team role through setupWebSocketUpgrade so admin retains WS session.start while member is blocked', async () => {
    const { sha256Hex } = await import('../src/security/crypto.js');
    const signingKey = 'ws-team-upgrade-test-key';
    const db = makeBridgeDb({
      serverId,
      ownerId,
      tokenHash: sha256Hex(daemonToken),
      teamRoles: {
        'admin-user': 'admin',
        'member-user': 'member',
      },
    });
    const env = {
      DB: db,
      JWT_SIGNING_KEY: signingKey,
      SERVER_URL: 'http://localhost:3000',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      NODE_ENV: 'development',
    } as unknown as Env;
    const httpServer: HttpServer = createServer();
    setupWebSocketUpgrade(httpServer, env);

    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    bridge.handleDaemonConnection(daemon as never, db, {} as never);
    daemon.emit('message', JSON.stringify({ type: 'auth', serverId, token: daemonToken }));
    await flushAsync();
    daemon.sent.length = 0;

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const address = httpServer.address();
    if (!address || typeof address === 'string') throw new Error('expected port');
    const port = address.port;

    const openClient = (uid: string) => new Promise<WebSocket>((resolve, reject) => {
      const ticket = signJwt({
        type: 'ws-ticket',
        sub: uid,
        sid: serverId,
        jti: `jti-${uid}-${Math.random().toString(36).slice(2)}`,
      }, signingKey, 60);
      const client = new WebSocket(
        `ws://127.0.0.1:${port}/api/server/${serverId}/ws?role=browser&ticket=${encodeURIComponent(ticket)}`,
        { origin: 'http://localhost:3000' },
      );
      client.once('open', () => resolve(client));
      client.once('error', reject);
    });

    const memberClient = await openClient('member-user');
    const adminClient = await openClient('admin-user');
    try {
      const memberMessages: Array<Record<string, unknown>> = [];
      memberClient.on('message', (buf) => {
        memberMessages.push(JSON.parse(buf.toString()) as Record<string, unknown>);
      });

      memberClient.send(JSON.stringify({ type: 'session.start', project: 'proj' }));
      memberClient.send(JSON.stringify({ type: 'session.send', sessionName: 'deck_proj_brain', text: 'hi', commandId: 'm-send' }));
      await new Promise((r) => setTimeout(r, 80));

      expect(daemon.sentJson.some((m) => m.type === 'session.start')).toBe(false);
      expect(daemon.sentJson.some((m) => m.type === 'session.send' && m.commandId === 'm-send')).toBe(true);
      expect(memberMessages).toContainEqual(expect.objectContaining({
        type: 'error',
        code: ADMIN_OR_OWNER_REQUIRED_REASON,
        originalType: 'session.start',
      }));

      adminClient.send(JSON.stringify({ type: 'session.start', project: 'proj' }));
      await new Promise((r) => setTimeout(r, 80));
      expect(daemon.sentJson.some((m) => m.type === 'session.start')).toBe(true);
    } finally {
      memberClient.close();
      adminClient.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
