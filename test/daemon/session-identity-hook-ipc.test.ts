import http from 'node:http';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSessionMock, upsertSessionMock, listSessionsMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  upsertSessionMock: vi.fn(),
  listSessionsMock: vi.fn(() => []),
}));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
  upsertSession: upsertSessionMock,
  listSessions: listSessionsMock,
}));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn(), on: vi.fn() },
}));
vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { closeHookServer, startHookServer } from '../../src/daemon/hook-server.js';
import {
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
  resetIdentityStoreCacheForTests,
  setSessionIdentityReportSender,
} from '../../src/daemon/session-identity-local-store.js';
import {
  SESSION_IDENTITY_HOOK_TOKEN_HEADER,
  SESSION_IDENTITY_REPORT_HOOK_PATH,
  SESSION_IDENTITY_REPORT_MAX_BODY_BYTES,
  SESSION_IDENTITY_WS,
} from '../../shared/session-identity-ws.js';
import { hookPortFilePath } from '../../src/daemon/hook-port.js';
import {
  SESSION_IDENTITY_MAX_CHARS,
  SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS,
  sessionIdentityLocalProjectOverrideKey,
} from '../../shared/session-identity.js';

const homes: string[] = [];
const servers: http.Server[] = [];

const bindEphemeral = (target: http.Server): Promise<void> =>
  new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    target.once('error', onError);
    target.listen(0, '127.0.0.1', () => {
      target.removeListener('error', onError);
      resolve();
    });
  });

function makeIsolatedHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-identity-hook-ipc-'));
  homes.push(dir);
  return dir;
}

describe('stdio MCP -> daemon hook IPC identity reporting', () => {
  beforeEach(() => {
    resetIdentityStoreCacheForTests();
    setSessionIdentityReportSender(null);
  });

  afterEach(async () => {
    setSessionIdentityReportSender(null);
    resetIdentityStoreCacheForTests();
    vi.unstubAllEnvs();
    while (servers.length > 0) {
      const s = servers.pop()!;
      await closeHookServer(s);
    }
    while (homes.length > 0) {
      await rm(homes.pop()!, { recursive: true, force: true });
    }
  });

  it('forwards USER, canonical PROJECT, PAIR, and SESSION writes/clears over authenticated hook IPC when reportSender is null', async () => {
    const home = makeIsolatedHome();
    vi.stubEnv('IMCODES_HOME', home);
    const serverToken = 'tok-session-identity-ipc-secret';
    writeFileSync(
      join(home, 'server.json'),
      JSON.stringify({ serverId: 'srv-1', token: serverToken, workerUrl: 'https://example.test' }),
      'utf8',
    );
    chmodSync(join(home, 'server.json'), 0o600);

    const makeAck = (payload: Record<string, unknown>) => {
      if (
        (payload.type === SESSION_IDENTITY_WS.USER_REPORT || payload.type === SESSION_IDENTITY_WS.PROJECT_REPORT)
        && typeof payload.content === 'string'
      ) {
        return {
          type: SESSION_IDENTITY_WS.REPORT_ACK,
          requestId: String(payload.requestId ?? ''),
          ok: true,
          status: 'saved' as const,
          profile: {
            scope: (payload.type === SESSION_IDENTITY_WS.USER_REPORT ? 'user' : 'project') as 'user' | 'project',
            scopeKey: payload.type === SESSION_IDENTITY_WS.USER_REPORT ? '' : String(payload.scopeKey ?? ''),
            content: payload.content,
            contentHash: 'h',
            revision: 1,
            updatedAt: Date.now(),
            source: (payload.source === 'web' ? 'web' : 'mcp') as 'web' | 'mcp',
          },
        };
      }
      if (payload.deleted === true && (payload.type === SESSION_IDENTITY_WS.USER_REPORT || payload.type === SESSION_IDENTITY_WS.PROJECT_REPORT)) {
        return {
          type: SESSION_IDENTITY_WS.REPORT_ACK,
          requestId: String(payload.requestId ?? ''),
          ok: true,
          status: 'saved' as const,
          profile: null,
          deleted: true,
          revision: 2,
          updatedAt: Date.now(),
        };
      }
      return undefined;
    };
    const forwarded: Array<Record<string, unknown>> = [];
    const started1 = await startHookServer(vi.fn(), {
      bindListener: bindEphemeral,
      authorityHome: home,
      sessionIdentityReportToken: serverToken,
      forwardSessionIdentityReport: (payload) => {
        forwarded.push(payload);
        return makeAck(payload);
      },
    });
    servers.push(started1.server);

    // 1. User write & web delete (reportSender === null simulates standalone stdio `imcodes memory mcp`)
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'User via MCP', source: 'mcp' });
    await expect(removeLocalSessionIdentityProfile('user', '')).rejects.toMatchObject({ code: 'base_hash_required' });
    await removeLocalSessionIdentityProfile('user', '', { source: 'web' });

    // 2. Canonical project write & web delete
    const canonicalProj = 'github.com/im4codes/imcodes';
    await putLocalSessionIdentityProfile({ scope: 'project', scopeKey: canonicalProj, content: 'Repo rule', source: 'mcp' });
    await expect(removeLocalSessionIdentityProfile('project', canonicalProj)).rejects.toMatchObject({ code: 'base_hash_required' });
    await removeLocalSessionIdentityProfile('project', canonicalProj, { source: 'web' });

    // 3. Pair write & delete
    await putLocalSessionIdentityProfile({ scope: 'pair', scopeKey: 'tsk_abc123', content: 'Pair rule', source: 'mcp' });
    await removeLocalSessionIdentityProfile('pair', 'tsk_abc123');

    // 4. Session write & web delete (MCP delete without hash/review is blocked)
    await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: 'srv-1:deck_proj_brain', content: 'Session rule', source: 'mcp' });
    await expect(removeLocalSessionIdentityProfile('session', 'srv-1:deck_proj_brain')).rejects.toMatchObject({ code: 'base_hash_required' });
    await removeLocalSessionIdentityProfile('session', 'srv-1:deck_proj_brain', { source: 'web' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(forwarded).toHaveLength(8);
    expect(forwarded[0]).toMatchObject({ type: SESSION_IDENTITY_WS.USER_REPORT, content: 'User via MCP', source: 'mcp' });
    expect(forwarded[1]).toMatchObject({ type: SESSION_IDENTITY_WS.USER_REPORT, deleted: true });
    expect(forwarded[2]).toMatchObject({ type: SESSION_IDENTITY_WS.PROJECT_REPORT, scopeKey: canonicalProj, content: 'Repo rule', source: 'mcp' });
    expect(forwarded[3]).toMatchObject({ type: SESSION_IDENTITY_WS.PROJECT_REPORT, scopeKey: canonicalProj, deleted: true });
    expect(forwarded[4]).toMatchObject({ type: SESSION_IDENTITY_WS.LOCAL_REPORT, scope: 'pair', scopeKey: 'tsk_abc123', source: 'mcp' });
    expect(forwarded[5]).toMatchObject({ type: SESSION_IDENTITY_WS.LOCAL_REPORT, scope: 'pair', scopeKey: 'tsk_abc123', deleted: true });
    expect(forwarded[6]).toMatchObject({ type: SESSION_IDENTITY_WS.LOCAL_REPORT, scope: 'session', scopeKey: 'srv-1:deck_proj_brain', source: 'mcp' });
    expect(forwarded[7]).toMatchObject({ type: SESSION_IDENTITY_WS.LOCAL_REPORT, scope: 'session', scopeKey: 'srv-1:deck_proj_brain', deleted: true });

    // Non-canonical projects and local:* overrides MUST NOT emit reports
    forwarded.length = 0;
    const localOverrideKey = sessionIdentityLocalProjectOverrideKey('srv-1', canonicalProj)!;
    await putLocalSessionIdentityProfile({ scope: 'project', scopeKey: localOverrideKey, content: 'Local only', source: 'mcp' });
    await removeLocalSessionIdentityProfile('project', localOverrideKey);
    await putLocalSessionIdentityProfile({ scope: 'project', scopeKey: 'tmp', content: 'Tmp only', source: 'mcp' });
    await removeLocalSessionIdentityProfile('project', 'tmp');
    expect(forwarded).toHaveLength(0);
  });

  it('rejects unauthenticated requests (403) and malformed/disallowed payloads (400) on /session-identity/report', async () => {
    const home = makeIsolatedHome();
    vi.stubEnv('IMCODES_HOME', home);
    const serverToken = 'tok-strict-secret';
    const forwarded: Array<Record<string, unknown>> = [];
    const started2 = await startHookServer(vi.fn(), {
      bindListener: bindEphemeral,
      authorityHome: home,
      sessionIdentityReportToken: serverToken,
      forwardSessionIdentityReport: (payload) => {
        forwarded.push(payload);
      },
    });
    servers.push(started2.server);
    const port = started2.port;

    const post = (body: unknown, token?: string) =>
      fetch(`http://127.0.0.1:${port}${SESSION_IDENTITY_REPORT_HOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { [SESSION_IDENTITY_HOOK_TOKEN_HEADER]: token } : {}),
        },
        body: JSON.stringify(body),
      });

    // Missing/wrong token -> 403
    expect((await post({ type: SESSION_IDENTITY_WS.USER_REPORT, content: 'x' })).status).toBe(403);
    expect((await post({ type: SESSION_IDENTITY_WS.USER_REPORT, content: 'x' }, 'wrong-token')).status).toBe(403);

    // Invalid payloads with valid token -> 400
    expect((await post({ type: 'unknown.type' }, serverToken)).status).toBe(400);
    expect((await post({
      type: SESSION_IDENTITY_WS.LOCAL_REPORT,
      scope: 'project',
      scopeKey: 'tmp',
      contentHash: 'abc',
      contentLength: 3,
    }, serverToken)).status).toBe(400);
    expect((await post({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: 'local:srv-1:github.com/im4codes/imcodes',
      content: 'override must never report',
    }, serverToken)).status).toBe(400);
    expect((await post({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: 'tmp',
      content: 'non-canonical must never report',
    }, serverToken)).status).toBe(400);

    expect(forwarded).toHaveLength(0);
  });

  it('does not double-report when in-process reportSender is registered, and degrades gracefully when daemon is offline', async () => {
    const home = makeIsolatedHome();
    vi.stubEnv('IMCODES_HOME', home);
    const serverToken = 'tok-no-dup';
    writeFileSync(
      join(home, 'server.json'),
      JSON.stringify({ serverId: 'srv-1', token: serverToken, workerUrl: 'https://example.test' }),
      'utf8',
    );
    chmodSync(join(home, 'server.json'), 0o600);

    const hookForwarded: Array<Record<string, unknown>> = [];
    const started3 = await startHookServer(vi.fn(), {
      bindListener: bindEphemeral,
      authorityHome: home,
      sessionIdentityReportToken: serverToken,
      forwardSessionIdentityReport: (payload) => {
        hookForwarded.push(payload);
      },
    });
    servers.push(started3.server);

    const directSent: Array<Record<string, unknown>> = [];
    setSessionIdentityReportSender((payload) => {
      directSent.push(payload);
      if (payload.type === SESSION_IDENTITY_WS.USER_REPORT && typeof payload.content === 'string') {
        return {
          type: SESSION_IDENTITY_WS.REPORT_ACK,
          requestId: String(payload.requestId ?? ''),
          ok: true,
          status: 'saved',
          profile: {
            scope: 'user',
            scopeKey: '',
            content: payload.content,
            contentHash: 'h',
            revision: 1,
            updatedAt: Date.now(),
            source: 'web',
          },
        };
      }
      return undefined;
    });

    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'In-process write', source: 'web' });
    expect(directSent).toHaveLength(1);
    expect(hookForwarded).toHaveLength(0);

    // Close daemon hook server and unset in-process sender -> local write still succeeds without throwing
    setSessionIdentityReportSender(null);
    await closeHookServer(servers.pop()!);
    const saved = await putLocalSessionIdentityProfile({ scope: 'pair', scopeKey: 'tsk_offline', content: 'Offline safe', source: 'mcp' });
    expect(saved.content).toBe('Offline safe');
  });

  it('forwards valid worst-case escaped 100K identity + sourceFile over hook IPC and rejects payloads exceeding bounds', async () => {
    const home = makeIsolatedHome();
    vi.stubEnv('IMCODES_HOME', home);
    const serverToken = 'tok-100k-escape-boundary';
    writeFileSync(
      join(home, 'server.json'),
      JSON.stringify({ serverId: 'srv-1', token: serverToken, workerUrl: 'https://example.test' }),
      'utf8',
    );
    chmodSync(join(home, 'server.json'), 0o600);

    const forwarded: Array<Record<string, unknown>> = [];
    const started = await startHookServer(vi.fn(), {
      bindListener: bindEphemeral,
      authorityHome: home,
      sessionIdentityReportToken: serverToken,
      forwardSessionIdentityReport: (payload) => {
        forwarded.push(payload);
      },
    });
    servers.push(started.server);
    const port = started.port;

    // 100K U+0001 escapes to \u0001 (6 bytes/char => >600KB JSON, previously rejected by 512KB limit)
    const escaped100k = '\u0001'.repeat(SESSION_IDENTITY_MAX_CHARS);
    const maxSourceFile = 'a'.repeat(SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS);
    expect(Buffer.byteLength(JSON.stringify({ content: escaped100k, sourceFile: maxSourceFile }))).toBeGreaterThan(512 * 1024);

    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: 'github.com/im4codes/imcodes',
      content: escaped100k,
      source: 'mcp',
      sourceFile: maxSourceFile,
    });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: 'github.com/im4codes/imcodes',
      sourceFile: maxSourceFile,
    });
    expect((forwarded[0]!.content as string).length).toBe(SESSION_IDENTITY_MAX_CHARS);

    // Raw HTTP body exceeding SESSION_IDENTITY_REPORT_MAX_BODY_BYTES is rejected with 413
    const overBudget = await fetch(`http://127.0.0.1:${port}${SESSION_IDENTITY_REPORT_HOOK_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [SESSION_IDENTITY_HOOK_TOKEN_HEADER]: serverToken,
      },
      body: JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        content: 'x'.repeat(SESSION_IDENTITY_REPORT_MAX_BODY_BYTES + 128),
      }),
    });
    expect(overBudget.status).toBe(413);

    // Valid-sized JSON body whose decoded content exceeds 100K code points is rejected with 400
    const overChars = await fetch(`http://127.0.0.1:${port}${SESSION_IDENTITY_REPORT_HOOK_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [SESSION_IDENTITY_HOOK_TOKEN_HEADER]: serverToken,
      },
      body: JSON.stringify({
        type: SESSION_IDENTITY_WS.USER_REPORT,
        content: 'x'.repeat(SESSION_IDENTITY_MAX_CHARS + 1),
      }),
    });
    expect(overChars.status).toBe(400);
    expect(forwarded).toHaveLength(1);
  });

  it('refuses to send server.json token or identity body to a legacy hook-port with no verified owner', async () => {
    const home = makeIsolatedHome();
    vi.stubEnv('IMCODES_HOME', home);
    writeFileSync(
      join(home, 'server.json'),
      JSON.stringify({ serverId: 'srv-1', token: 'secret-daemon-token', workerUrl: 'https://example.test' }),
      'utf8',
    );
    chmodSync(join(home, 'server.json'), 0o600);

    const receivedRequests: Array<{ url?: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const rogueListener = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        receivedRequests.push({ url: req.url, headers: req.headers, body });
        res.writeHead(200);
        res.end('{}');
      });
    });
    await bindEphemeral(rogueListener);
    servers.push(rogueListener);
    const port = (rogueListener.address() as { port: number }).port;

    // Write legacy numeric hook-port with NO authority sidecar -> resolveHookAuthority returns { ok: true, owner: null }
    writeFileSync(hookPortFilePath(home), `${port}\n`, 'utf8');

    await expect(putLocalSessionIdentityProfile({
      scope: 'user',
      scopeKey: '',
      content: 'Sensitive user identity',
      source: 'mcp',
    })).rejects.toMatchObject({ code: 'cloud_sync_unavailable' });
    expect(receivedRequests).toHaveLength(0);
  });
});
