/**
 * End-to-end hook endpoint authority against a REAL listener.
 *
 * Covers what the unit suite cannot: that the server actually answers
 * `/hook-identity` with its own process identity, that a client resolves the
 * live endpoint by VERIFYING that identity, and that losing the listener
 * self-heals (rebind + republish) without restarting the daemon.
 *
 * Every test injects `authorityHome` (a temp dir). Nothing here may read or
 * write the machine-global `~/.imcodes/hook-port`; an outer regression asserts
 * that byte-for-byte.
 */
import http from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// vi.mock factories are hoisted above module scope, so the doubles they close
// over must be created with vi.hoisted.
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

import {
  closeHookServer,
  startHookServer,
  HookStartupPublishError,
  DEFAULT_HOOK_PORT,
} from '../../src/daemon/hook-server.js';
import {
  fetchHookIdentity,
  probeHookPort,
  publishHookAuthority,
  readHookAuthorityState,
  resolveHookAuthority,
  hookPortFilePath,
  hookAuthoritySidecarPath,
  HOOK_BIND_RETRY_SPAN,
} from '../../src/daemon/hook-port.js';
import logger from '../../src/util/logger.js';
import { currentDaemonProcessIdentity } from '../../src/daemon/instance-lock.js';
import {
  HOOK_AUTHORITY_ERROR,
  HOOK_IDENTITY_HOOK_PATH,
  isLegacyCompatibleHookPortFile,
} from '../../shared/hook-authority.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import {
  bindProcessSharedMachineActivity,
  bindProcessSharedMachineCommand,
  clearAllDaemonTurnAuthoritiesOnDisconnect,
  clearProcessSharedMachineAuthoritiesForTests,
  markTreeSessionIdle,
  readActiveTreeAuthorityForSession,
} from '../../src/daemon/shared-machine-authority-context.js';
import { setActiveServerLink } from '../../src/daemon/active-server-link.js';
import {
  createSessionSharedMachineAuthorityLoader,
  createSessionSharedMachineAuthorityRefresher,
} from '../../src/daemon/shared-machine-authority.js';

const homes: string[] = [];
const servers: http.Server[] = [];

/** Bind an isolated test listener. Port zero delegates allocation atomically to
 *  the OS, so concurrent workers cannot race over the daemon's production bind
 *  window. `startHookServer` derives the published port from server.address(). */
const bindEphemeral = vi.fn((target: http.Server): Promise<void> => {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    target.once('error', onError);
    target.listen(0, '127.0.0.1', () => {
      target.removeListener('error', onError);
      resolve();
    });
  });
});

/** The genuine owner-fenced publication, so a seam can fail N times and then
 *  hand over to the real production path rather than faking success. */
async function realPublish(port: number, _context: string, home?: string) {
  const result = await publishHookAuthority(port, {
    ...(home === undefined ? {} : { home, allowGlobalWriteInTests: true }),
  });
  return { published: result.published, ...(result.reason ? { reason: result.reason } : {}) };
}

/** Log MESSAGES a pino-style mock received (the message is the 2nd argument).
 *  Asserting on the message is what makes "did it claim success?" checkable. */
function loggedMessages(fn: unknown): string[] {
  const calls = (fn as { mock: { calls: unknown[][] } }).mock.calls;
  return calls
    .map((call) => call[1])
    .filter((message): message is string => typeof message === 'string');
}

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'imcodes-hook-endpoint-'));
  homes.push(home);
  return home;
}

async function start(home: string, extra: Parameters<typeof startHookServer>[1] = {}) {
  const result = await startHookServer(vi.fn(), {
    authorityHome: home,
    bindListener: bindEphemeral,
    ...extra,
  });
  servers.push(result.server);
  return result;
}

function rawPost(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { agent: false, hostname: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Length': '2' } },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on('error', reject);
    request.end('{}');
  });
}

function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { agent: false, hostname: '127.0.0.1', port, path, method: 'GET' },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on('error', reject);
    request.end();
  });
}

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop();
    if (server?.listening) await closeHookServer(server).catch(() => {});
  }
  while (homes.length) {
    const home = homes.pop();
    if (home) rmSync(home, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe('hook endpoint authority against a real listener', () => {
  it('uses an OS-assigned test port when the production default is occupied', async () => {
    const blocker = http.createServer((_req, response) => response.end('occupied'));
    let ownsBlocker = false;
    try {
      ownsBlocker = await new Promise<boolean>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException): void => {
          blocker.removeListener('listening', onListening);
          if (error.code === 'EADDRINUSE') resolve(false);
          else reject(error);
        };
        const onListening = (): void => {
          blocker.removeListener('error', onError);
          resolve(true);
        };
        blocker.once('error', onError);
        blocker.once('listening', onListening);
        blocker.listen(DEFAULT_HOOK_PORT, '127.0.0.1');
      });

      const home = tempHome();
      bindEphemeral.mockClear();
      const { server, port } = await start(home);
      const address = server.address();

      expect(bindEphemeral).toHaveBeenCalledOnce();
      expect(bindEphemeral).toHaveBeenCalledWith(server, DEFAULT_HOOK_PORT);
      expect(address).toMatchObject({ address: '127.0.0.1', port });
      expect(port).not.toBe(DEFAULT_HOOK_PORT);
      await expect(fetchHookIdentity(port)).resolves.toMatchObject({ port });
    } finally {
      if (ownsBlocker) {
        await new Promise<void>((resolve, reject) => {
          blocker.close((error) => (error ? reject(error) : resolve()));
        });
      }
    }
  });

  it('keeps concurrent OS-assigned listeners and identities isolated', async () => {
    const firstHome = tempHome();
    const secondHome = tempHome();
    const [first, second] = await Promise.all([start(firstHome), start(secondHome)]);

    expect(first.port).not.toBe(second.port);
    await expect(fetchHookIdentity(first.port)).resolves.toMatchObject({ port: first.port });
    await expect(fetchHookIdentity(second.port)).resolves.toMatchObject({ port: second.port });
    await expect(resolveHookAuthority({ home: firstHome }))
      .resolves.toMatchObject({ ok: true, port: first.port });
    await expect(resolveHookAuthority({ home: secondHome }))
      .resolves.toMatchObject({ ok: true, port: second.port });
  });

  it('releases an OS-assigned test port after close', async () => {
    const home = tempHome();
    const { server, port } = await start(home);
    await closeHookServer(server);

    const replacement = http.createServer();
    await new Promise<void>((resolve, reject) => {
      replacement.once('error', reject);
      replacement.listen(port, '127.0.0.1', () => {
        replacement.removeListener('error', reject);
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      replacement.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it('publishes a legacy-compatible port file plus an identity sidecar', async () => {
    const home = tempHome();
    const { port } = await start(home);

    // Digits only: this is what every already-installed reader parses.
    const bytes = readFileSync(hookPortFilePath(home), 'utf8');
    expect(bytes).toBe(`${port}\n`);
    expect(isLegacyCompatibleHookPortFile(bytes)).toBe(true);

    const state = readHookAuthorityState(home);
    expect(state.kind).toBe('record');
    if (state.kind !== 'record') return;
    expect(state.record.port).toBe(port);
    expect(state.record.pid).toBe(currentDaemonProcessIdentity().pid);
  });

  it('answers /hook-identity with its own process identity', async () => {
    const home = tempHome();
    const { port } = await start(home);

    const identity = await fetchHookIdentity(port);
    expect(identity).toMatchObject({
      version: 1,
      port,
      pid: currentDaemonProcessIdentity().pid,
    });

    // The route is POST-only, like every other hook route.
    expect(await get(port, HOOK_IDENTITY_HOOK_PATH)).toBe(404);
    const direct = await rawPost(port, HOOK_IDENTITY_HOOK_PATH);
    expect(direct.status).toBe(200);
    expect(JSON.parse(direct.body)).toMatchObject({ port });
  });

  it('resolves the live endpoint by verifying the owner, with no port scan', async () => {
    const home = tempHome();
    const { port } = await start(home);

    const probeListener = vi.fn(async () => true);
    const resolution = await resolveHookAuthority({ home, probeListener });
    expect(resolution).toMatchObject({ ok: true, port });
    // Identity verification, not connect-only trust.
    expect(probeListener).not.toHaveBeenCalled();
  });

  it('reports stale_hook_authority once the owning listener is gone', async () => {
    const home = tempHome();
    const { server } = await start(home);
    await closeHookServer(server);

    // Record still names this live process, so liveness alone cannot condemn it;
    // the identity route not answering on that exact port is what does.
    const resolution = await resolveHookAuthority({ home });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect([
      HOOK_AUTHORITY_ERROR.staleHookAuthority,
      HOOK_AUTHORITY_ERROR.hookUnavailable,
    ]).toContain(resolution.reason);
    // Never a memory-worker error.
    expect(resolution.reason).not.toBe('daemon_memory_worker_unavailable');
  });

  it('a second server cannot publish over the first while it is still live', async () => {
    const home = tempHome();
    const first = await start(home);
    const published = readHookAuthorityState(home);
    expect(published.kind).toBe('record');

    // Same process, so the fence permits a republish - but the RECORD must end
    // up describing a port that is actually served, never a half-updated pair.
    const second = await start(home);
    expect(second.port).not.toBe(first.port);
    const after = readHookAuthorityState(home);
    expect(after.kind).toBe('record');
    if (after.kind !== 'record') return;
    expect([first.port, second.port]).toContain(after.record.port);
    expect(readFileSync(hookPortFilePath(home), 'utf8')).toBe(`${after.record.port}\n`);
  });

  it('does NOT rebind when the holder closes the server itself (opt-out default)', async () => {
    const home = tempHome();
    const { server, port } = await start(home);
    await closeHookServer(server);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(server.listening).toBe(false);
    // Nothing re-took the port, and the record was not rewritten behind us.
    const state = readHookAuthorityState(home);
    if (state.kind === 'record') expect(state.record.port).toBe(port);
  });

  it('rebinds and republishes after a REAL, unmarked listener loss', async () => {
    const home = tempHome();
    // The rebind is GATED so the "endpoint is down" window is observable.
    // Without the gate, healing can complete before the assertions run - which
    // is good behaviour but would make the down-state assertion racy, and a
    // racy assertion is how the previous version of this test became vacuous.
    let releaseRebind = (): void => {};
    const rebindGate = new Promise<void>((resolve) => { releaseRebind = resolve; });
    let initialBindDone = false;
    const bindListener = async (target: http.Server, _candidate: number): Promise<void> => {
      if (initialBindDone) await rebindGate;
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        target.once('error', onError);
        target.listen(0, '127.0.0.1', () => {
          target.removeListener('error', onError);
          resolve();
        });
      });
      initialBindDone = true;
    };

    const { server, port } = await start(home, { rebindOnListenerLoss: true, bindListener });
    const before = readHookAuthorityState(home);
    expect(before.kind).toBe('record');
    if (before.kind !== 'record') return;
    expect(await fetchHookIdentity(port)).toMatchObject({ port });

    // A RAW close is a genuine listener loss that was never requested through
    // `closeHookServer`, so it is exactly what the daemon must heal from. The
    // previous version of this test emitted a synthetic 'close' while the server
    // was still listening; the handler then hit ERR_SERVER_ALREADY_LISTEN and the
    // rebind never happened, but the assertions could not tell.
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    expect(server.listening).toBe(false);

    // The old endpoint MUST be gone before recovery, otherwise "still reachable"
    // would satisfy the test without any rebind.
    expect(await probeHookPort(port, 200)).toBe(false);
    expect(await fetchHookIdentity(port, 200)).toBeNull();
    // The record still points at the dead port at this instant.
    expect(readHookAuthorityState(home)).toEqual(before);

    // Let the daemon heal in place.
    releaseRebind();
    let healedPort: number | null = null;
    for (let attempt = 0; attempt < 80 && healedPort === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const state = readHookAuthorityState(home);
      if (state.kind !== 'record') continue;
      const identity = await fetchHookIdentity(state.record.port, 200);
      if (identity && identity.port === state.record.port) healedPort = state.record.port;
    }

    expect(healedPort, 'hook server never rebound after the listener was lost').not.toBeNull();
    expect(server.listening).toBe(true);

    // A NEW authority publication, not the stale one we captured earlier.
    const after = readHookAuthorityState(home);
    expect(after.kind).toBe('record');
    if (after.kind !== 'record') return;
    expect(after.record.publishedAt).toBeGreaterThan(before.record.publishedAt);
    expect(after.record.port).toBe(healedPort);
    // Owner-verifiable end to end, and still digits-only for old readers.
    await expect(resolveHookAuthority({ home })).resolves.toMatchObject({ ok: true, port: healedPort });
    expect(readFileSync(hookPortFilePath(home), 'utf8')).toBe(`${healedPort}\n`);
    expect(isLegacyCompatibleHookPortFile(readFileSync(hookPortFilePath(home), 'utf8'))).toBe(true);

    // A rebind that logged an error is a FAILED rebind, even if something else
    // happened to make the probes pass.
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('recovers when the loss arrives as an error while the socket is STILL listening', async () => {
    // This is the case the previous test accidentally created and then hid: an
    // `'error'` event does not release the handle, so the recovery path calls
    // `listen()` on a live server and Node throws ERR_SERVER_ALREADY_LISTEN -
    // which is not EADDRINUSE, so the bind loop rethrows and the whole rebind
    // aborts. The handle must be released first.
    const home = tempHome();
    const { server, port } = await start(home, { rebindOnListenerLoss: true });
    const before = readHookAuthorityState(home);
    expect(before.kind).toBe('record');
    if (before.kind !== 'record') return;
    expect(server.listening).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 5));
    server.emit('error', new Error('simulated listener error'));

    let healedPort: number | null = null;
    for (let attempt = 0; attempt < 80 && healedPort === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const state = readHookAuthorityState(home);
      if (state.kind !== 'record') continue;
      if (state.record.publishedAt <= before.record.publishedAt) continue;
      const identity = await fetchHookIdentity(state.record.port, 200);
      if (identity && identity.port === state.record.port) healedPort = state.record.port;
    }

    expect(healedPort, 'a still-listening error must still rebind').not.toBeNull();
    expect(server.listening).toBe(true);
    await expect(resolveHookAuthority({ home })).resolves.toMatchObject({ ok: true, port: healedPort });
    // ERR_SERVER_ALREADY_LISTEN would have surfaced here.
    expect(logger.error).not.toHaveBeenCalled();
    expect(port).toBeGreaterThan(0);
  });

  it('retries the whole bind window when every candidate is temporarily occupied', async () => {
    const home = tempHome();
    // Deterministic EADDRINUSE: a real port race cannot be reproduced reliably,
    // so the listen seam is injected. The first window (HOOK_BIND_RETRY_SPAN
    // candidates) is fully occupied; the next window succeeds.
    // Counts only POST-loss attempts. The initial bind uses the real listen so
    // it can walk past a port that something else on the machine owns (the
    // default 51913 is routinely held by a live daemon); counting those real
    // EADDRINUSE walks previously made the test depend on 51913 being free.
    let startupDone = false;
    let calls = 0;
    const realBind = async (target: http.Server, _port: number): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        target.once('error', onError);
        target.listen(0, '127.0.0.1', () => {
          target.removeListener('error', onError);
          resolve();
        });
      });
    };
    const bindListener = async (target: http.Server, _port: number): Promise<void> => {
      if (!startupDone) {
        await realBind(target, _port);
        return;
      }
      calls += 1;
      // After the loss: fail one full window, then allow a bind.
      if (calls <= HOOK_BIND_RETRY_SPAN) {
        const error = new Error('listen EADDRINUSE') as NodeJS.ErrnoException;
        error.code = 'EADDRINUSE';
        throw error;
      }
      await realBind(target, _port);
    };

    const { server, port } = await start(home, {
      rebindOnListenerLoss: true,
      bindListener,
      rebindRetry: { maxAttempts: 4, baseDelayMs: 10, capDelayMs: 40 },
    });
    startupDone = true;
    expect(calls).toBe(0);

    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    expect(await probeHookPort(port, 200)).toBe(false);

    let healedPort: number | null = null;
    for (let attempt = 0; attempt < 80 && healedPort === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const state = readHookAuthorityState(home);
      if (state.kind !== 'record') continue;
      const identity = await fetchHookIdentity(state.record.port, 200);
      if (identity && identity.port === state.record.port) healedPort = state.record.port;
    }

    expect(healedPort, 'a retried rebind must eventually succeed').not.toBeNull();
    // It exhausted a whole window and came back on a later attempt.
    expect(calls).toBeGreaterThan(HOOK_BIND_RETRY_SPAN);
    expect(logger.warn).toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('gives up with an explicit error after the bounded retries are exhausted', async () => {
    const home = tempHome();
    let firstBindDone = false;
    const bindListener = async (target: http.Server, _port: number): Promise<void> => {
      if (firstBindDone) {
        const error = new Error('listen EADDRINUSE') as NodeJS.ErrnoException;
        error.code = 'EADDRINUSE';
        throw error;
      }
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        target.once('error', onError);
        target.listen(0, '127.0.0.1', () => {
          target.removeListener('error', onError);
          resolve();
        });
      });
      firstBindDone = true;
    };

    const { server, port } = await start(home, {
      rebindOnListenerLoss: true,
      bindListener,
      rebindRetry: { maxAttempts: 3, baseDelayMs: 5, capDelayMs: 20 },
    });
    const before = readHookAuthorityState(home);

    await new Promise<void>((resolve) => { server.close(() => resolve()); });

    // Bounded: it must stop and say so, not spin forever.
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if ((logger.error as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0) break;
    }
    expect(logger.error).toHaveBeenCalled();
    expect(server.listening, 'exhausted bind retries must leave no listener').toBe(false);
    expect(await probeHookPort(port, 200)).toBe(false);
    // A failed rebind MUST NOT rewrite the record to a port it never bound.
    expect(readHookAuthorityState(home)).toEqual(before);
    // The only real endpoint this test owned is also gone. Do not scan the
    // daemon's production port window: a legitimate daemon may be serving
    // there, and observing it is not evidence that this test leaked a socket.
    expect(await fetchHookIdentity(port, 100)).toBeNull();
  });

  it('does NOT report recovery until the authority is actually published', async () => {
    // PRODUCTION ORDER. Recovery has two steps - bind, then publish - and
    // clients route by the published record. The publish result used to be
    // swallowed, so a rebind logged "rebound and republished authority" and
    // stopped retrying even when the record was never written, leaving every
    // client pointed at the dead endpoint.
    const home = tempHome();
    const { server, port } = await start(home, {
      rebindOnListenerLoss: true,
      rebindRetry: { maxAttempts: 8, baseDelayMs: 20, capDelayMs: 60 },
    });
    const before = readHookAuthorityState(home);
    expect(before.kind).toBe('record');
    if (before.kind !== 'record') return;

    // Make publication fail for real while binding still succeeds.
    chmodSync(home, 0o500);
    let restored = false;
    try {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });

      // RED window: the listener comes back, but the record cannot be written.
      let sawRetry = false;
      for (let attempt = 0; attempt < 60 && !sawRetry; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        sawRetry = loggedMessages(logger.warn).some((m) => m.includes('rebind attempt failed, retrying'));
      }
      expect(sawRetry, 'a publish failure must drive the bounded retry').toBe(true);
      // The invariant: no success claim, and the record is untouched.
      expect(loggedMessages(logger.info)).not.toContain('Hook server: rebound and republished authority');
      expect(readHookAuthorityState(home)).toEqual(before);
      expect(logger.error).not.toHaveBeenCalled();

      // GREEN: let publication succeed; the still-active retry must converge.
      chmodSync(home, 0o700);
      restored = true;

      let healedPort: number | null = null;
      for (let attempt = 0; attempt < 80 && healedPort === null; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        const state = readHookAuthorityState(home);
        if (state.kind !== 'record') continue;
        if (state.record.publishedAt <= before.record.publishedAt) continue;
        healedPort = state.record.port;
      }

      expect(healedPort, 'the retry must converge once publication can succeed').not.toBeNull();
      expect(loggedMessages(logger.info)).toContain('Hook server: rebound and republished authority');
      await expect(resolveHookAuthority({ home })).resolves.toMatchObject({ ok: true, port: healedPort });
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      if (!restored) chmodSync(home, 0o700);
    }
  });

  it('fails closed after bounded retries when the authority can never be published', async () => {
    const home = tempHome();
    const { server } = await start(home, {
      rebindOnListenerLoss: true,
      rebindRetry: { maxAttempts: 3, baseDelayMs: 5, capDelayMs: 20 },
    });
    const before = readHookAuthorityState(home);
    expect(before.kind).toBe('record');

    chmodSync(home, 0o500);
    try {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });

      for (let attempt = 0; attempt < 80; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if ((logger.error as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0) break;
      }

      // Bounded, loud, and honest: no success claim, record untouched.
      expect(logger.error).toHaveBeenCalled();
      expect(loggedMessages(logger.error)).toContain('Hook server: rebind failed; hook endpoint is down');
      expect(loggedMessages(logger.info)).not.toContain('Hook server: rebound and republished authority');
      expect(readHookAuthorityState(home)).toEqual(before);

      // THE MISSING ASSERTION. Without this the test accepted a live listener
      // bound to a port no client can discover: the record still names the old
      // endpoint, so every client is routed at a dead port while a healthy
      // socket serves an unadvertised one. Nothing may survive a failed
      // bind+publish.
      expect(server.listening, 'a failed rebind must not leave a listener bound').toBe(false);
      const stateAfter = readHookAuthorityState(home);
      const advertised = stateAfter.kind === 'record' ? stateAfter.record.port : null;
      expect(advertised).not.toBeNull();
      // The advertised endpoint is not reachable either, so there is no split:
      // clients get a determinate failure rather than a wrong answer.
      expect(await probeHookPort(advertised as number, 200)).toBe(false);
    } finally {
      chmodSync(home, 0o700);
    }
  });

  it('converges at STARTUP after transient publish failures, with no close/error event', async () => {
    // The startup half of the same defect. `publishAuthority(...,'start')`'s
    // result was discarded and the rebind handler only fires on a later
    // error/close, so ONE startup write failure left a live listener paired with
    // a stale/missing record forever. Nothing here closes or errors the server:
    // convergence must happen inside the start transaction itself.
    const home = tempHome();
    const FAIL_TIMES = 2;
    let attempts = 0;

    const { port } = await start(home, {
      rebindRetry: { maxAttempts: 6, baseDelayMs: 5, capDelayMs: 20 },
      publishRecord: async (target, context, authorityHome) => {
        attempts += 1;
        if (attempts <= FAIL_TIMES) {
          return { published: false, reason: 'publish_write_failed' };
        }
        return realPublish(target, context, authorityHome);
      },
    });

    // start() resolved, so the endpoint MUST be discoverable right now - no
    // listener-loss event was ever needed.
    expect(attempts).toBe(FAIL_TIMES + 1);
    expect(loggedMessages(logger.warn))
      .toContain('Hook server: startup authority publish failed, retrying');
    const state = readHookAuthorityState(home);
    expect(state.kind).toBe('record');
    if (state.kind !== 'record') return;
    expect(state.record.port).toBe(port);
    await expect(resolveHookAuthority({ home })).resolves.toMatchObject({ ok: true, port });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('fails start and leaves NO listener when startup publication never succeeds', async () => {
    const home = tempHome();
    let attempts = 0;
    let started: { server: http.Server; port: number } | null = null;
    let failure: unknown = null;
    try {
      started = await startHookServer(vi.fn(), {
        authorityHome: home,
        bindListener: bindEphemeral,
        rebindRetry: { maxAttempts: 3, baseDelayMs: 5, capDelayMs: 20 },
        publishRecord: async () => {
          attempts += 1;
          return { published: false, reason: 'publish_write_failed' };
        },
      });
      servers.push(started.server);
    } catch (err) {
      failure = err;
    }

    // Never return a live but undiscoverable endpoint.
    expect(started, 'startHookServer must not resolve when authority cannot be published').toBeNull();
    expect(failure).toBeInstanceOf(HookStartupPublishError);
    const typed = failure as HookStartupPublishError;
    expect(typed.attempts).toBe(3);
    expect(attempts).toBe(3);
    expect(typed.port).toBeGreaterThan(0);

    // No residual listener, and nothing published.
    expect(await probeHookPort(typed.port, 200)).toBe(false);
    expect(readHookAuthorityState(home).kind).not.toBe('record');
    expect(loggedMessages(logger.error))
      .toContain('Hook server: startup authority publish exhausted; closing listener and failing start');
  });

  it('rolls back the listener on EVERY failed bind+publish attempt', async () => {
    const home = tempHome();
    // Publication always fails, so every attempt binds and must then release.
    // Observing `listening` at each attempt boundary proves the rollback is per
    // attempt, not an accident of the next attempt's cleanup.
    const listeningAtAttempt: boolean[] = [];
    let attempts = 0;

    const { server } = await start(home, {
      rebindOnListenerLoss: true,
      rebindRetry: { maxAttempts: 3, baseDelayMs: 5, capDelayMs: 20 },
      publishRecord: async (target, context) => {
        if (context === 'start') return realPublish(target, context, home);
        attempts += 1;
        // Sampled INSIDE the attempt, while its listener is still bound.
        listeningAtAttempt.push(server.listening);
        return { published: false, reason: 'publish_write_failed' };
      },
    });

    await new Promise<void>((resolve) => { server.close(() => resolve()); });

    for (let i = 0; i < 80; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if ((logger.error as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0) break;
    }

    expect(attempts).toBe(3);
    // Each attempt really did bind before publishing...
    expect(listeningAtAttempt).toEqual([true, true, true]);
    // ...and nothing is left serving once the retries are exhausted.
    expect(server.listening).toBe(false);
    expect(logger.error).toHaveBeenCalled();
  });

  it('never touches the machine-global authority pair', async () => {
    const home = tempHome();
    await start(home);
    expect(existsSync(join(home, 'hook-port'))).toBe(true);
    // Sanity: the injected home is genuinely not the real one.
    expect(hookPortFilePath(home)).not.toBe(hookPortFilePath());
    expect(hookAuthoritySidecarPath(home)).not.toBe(hookAuthoritySidecarPath());
  });

  it('survives >1s event-loop stalls via increased default timeout and recovers from transient /hook-identity timeouts over real HTTP', async () => {
    const home = tempHome();
    const owner = currentDaemonProcessIdentity();
    let requestCount = 0;
    const slowServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== HOOK_IDENTITY_HOOK_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      requestCount += 1;
      const attempt = requestCount;
      const delayMs = attempt <= 2 ? 250 : 10;
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        const addr = slowServer.address();
        const port = addr && typeof addr !== 'string' ? addr.port : 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: 1, port, pid: owner.pid, startToken: owner.startToken }));
      }, delayMs);
    });
    servers.push(slowServer);
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const addr = slowServer.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
    const published = await publishHookAuthority(addr.port, {
      home,
      owner,
      allowGlobalWriteInTests: true,
    });
    expect(published.published).toBe(true);

    // 1. Short per-probe timeout fails twice cleanly at 100ms, recovers on 3rd attempt via built-in retry
    const recovered = await resolveHookAuthority({
      home,
      identityTimeoutMs: 100,
      retryDelaysMs: [10, 10],
    });
    expect(recovered).toMatchObject({ ok: true, port: addr.port });
    expect(requestCount).toBe(3);

    // 2. A >1s stall (1.2s) succeeds on the FIRST attempt using the new 3000ms default timeout!
    requestCount = 0;
    const slowOnceServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== HOOK_IDENTITY_HOOK_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      requestCount += 1;
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: 1, port: addr2.port, pid: owner.pid, startToken: owner.startToken }));
      }, 1_200);
    });
    servers.push(slowOnceServer);
    const slowHome = tempHome();
    await new Promise<void>((resolve) => slowOnceServer.listen(0, '127.0.0.1', resolve));
    const addr2 = slowOnceServer.address();
    if (!addr2 || typeof addr2 === 'string') throw new Error('expected TCP port');
    await publishHookAuthority(addr2.port, { home: slowHome, owner, allowGlobalWriteInTests: true });
    const firstTryOk = await resolveHookAuthority({ home: slowHome });
    expect(firstTryOk).toMatchObject({ ok: true, port: addr2.port });
    expect(requestCount).toBe(1);
  });

  it('refreshes stale owner authority over /shared-machine-authority/refresh while refusing participant turns', async () => {
    clearProcessSharedMachineAuthoritiesForTests();
    const home = tempHome();
    const ownerSession = 'deck_hook_refresh_owner_brain';
    const partSession = 'deck_hook_refresh_part_brain';
    getSessionMock.mockImplementation((name: string) => {
      if (name === ownerSession) {
        return {
          name: ownerSession,
          state: 'idle',
          sessionInstanceId: 'inst-own',
          runtimeEpoch: 'ep-own',
          projectName: 'hook-refresh',
        };
      }
      if (name === partSession) {
        return {
          name: partSession,
          state: 'running',
          sessionInstanceId: 'inst-part',
          runtimeEpoch: 'ep-part',
          projectName: 'hook-refresh',
        };
      }
      return null;
    });
    const wsRefreshCalls: Array<{ sessionName: string; rootSessionName?: string; staleTokenHash?: string }> = [];
    setActiveServerLink({
      send: vi.fn(),
      requestOwnerTurnAuthorityRefresh: vi.fn(async (input) => {
        wsRefreshCalls.push(input);
        return {
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
          requestId: 'req-hook-1',
          ok: true,
          authority: 'trg_refreshed_from_ws',
        };
      }),
    });

    try {
      const started = await start(home);
      const ownerRecord = { sessionInstanceId: 'inst-own', runtimeEpoch: 'ep-own', state: 'idle' };
      bindProcessSharedMachineCommand(ownerSession, ownerRecord, {
        data: 'check\r',
        ownerMachineAuthority: 'trg_stale_hook_owner',
      }, 1_000);

      const loadOwner = createSessionSharedMachineAuthorityLoader({
        callerSessionName: ownerSession,
        resourceOwner: { sessionName: ownerSession, sessionInstanceId: 'inst-own', runtimeEpoch: 'ep-own' },
        resolveHookAuthority: async () => ({ ok: true, port: started.port, owner: null }),
      });
      const refreshOwner = createSessionSharedMachineAuthorityRefresher({
        callerSessionName: ownerSession,
        resourceOwner: { sessionName: ownerSession, sessionInstanceId: 'inst-own', runtimeEpoch: 'ep-own' },
        resolveHookAuthority: async () => ({ ok: true, port: started.port, owner: null }),
      });

      await expect(loadOwner()).resolves.toBe('trg_stale_hook_owner');
      await expect(refreshOwner('trg_stale_hook_owner')).resolves.toEqual({
        retry: true,
        authority: 'trg_refreshed_from_ws',
      });
      expect(wsRefreshCalls).toHaveLength(1);
      expect(wsRefreshCalls[0]?.sessionName).toBe(ownerSession);
      await expect(loadOwner()).resolves.toBe('trg_refreshed_from_ws');

      // Participant turn MUST fail closed on /shared-machine-authority/refresh
      const partRecord = { sessionInstanceId: 'inst-part', runtimeEpoch: 'ep-part', state: 'running' };
      bindProcessSharedMachineCommand(partSession, partRecord, {
        sharedActor: { actorUserId: 'p-1', effectiveActorRole: 'participant' },
        sharedMachineAuthority: 'trg_part_hook',
      }, 2_000);
      const refreshPart = createSessionSharedMachineAuthorityRefresher({
        callerSessionName: partSession,
        resourceOwner: { sessionName: partSession, sessionInstanceId: 'inst-part', runtimeEpoch: 'ep-part' },
        resolveHookAuthority: async () => ({ ok: true, port: started.port, owner: null }),
      });
      await expect(refreshPart('trg_part_hook')).resolves.toEqual({
        retry: false,
        reason: 'participant_turn_forbidden',
      });
      expect(wsRefreshCalls).toHaveLength(1);

      // Stale runtimeEpoch against live /shared-machine-authority/refresh fails closed with HTTP 409
      const refreshStaleEpoch = createSessionSharedMachineAuthorityRefresher({
        callerSessionName: ownerSession,
        resourceOwner: { sessionName: ownerSession, sessionInstanceId: 'inst-own', runtimeEpoch: 'ep-old-epoch' },
        resolveHookAuthority: async () => ({ ok: true, port: started.port, owner: null }),
      });
      await expect(refreshStaleEpoch('trg_stale_hook_owner')).resolves.toEqual({
        retry: false,
        reason: 'refresh_hook_failed',
      });

      // Local external-CLI / scheduled wakeup turn on verified CLI-control host recovers cleanly while mixed human turn stays blocked
      const wakeupSession = `deck_wakeup_${Date.now()}`;
      const wakeupRecord = {
        name: wakeupSession,
        state: 'running',
        sessionInstanceId: 'inst-wake',
        runtimeEpoch: 'ep-wake',
        projectName: 'hook-refresh',
      };
      getSessionMock.mockImplementation((name: string) => (name === wakeupSession ? wakeupRecord : null));
      listSessionsMock.mockReturnValue([wakeupRecord]);
      bindProcessSharedMachineActivity(
        wakeupSession,
        { sessionInstanceId: 'inst-wake', runtimeEpoch: 'ep-wake' },
        { kind: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
        { now: Date.now(), sessionRunning: true },
      );
      const { closeHookServer } = await import('../../src/daemon/hook-server.js');
      const { resetDaemonCliControlState, setDaemonCliControlEnabled } = await import('../../src/daemon/cli-control-state.js');
      const { rmSync, mkdtempSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { tmpdir } = await import('node:os');
      const cliHome = mkdtempSync(join(tmpdir(), 'imcodes-hook-cli-'));
      setDaemonCliControlEnabled(true, { sharedHost: false });
      const cliServer = await import('../../src/daemon/hook-server.js').then((m) =>
        m.startHookServer(vi.fn(), {
          authorityHome: cliHome,
          verifyCliControl: async () => ({ enabled: true, sharedHost: false }),
        }),
      );
      try {
        const loadWakeup = createSessionSharedMachineAuthorityLoader({
          callerSessionName: wakeupSession,
          resourceOwner: { sessionName: wakeupSession, sessionInstanceId: 'inst-wake', runtimeEpoch: 'ep-wake' },
          resolveHookAuthority: async () => ({ ok: true, port: cliServer.port, owner: null }),
        });
        await expect(loadWakeup()).resolves.toBeNull();
      } finally {
        resetDaemonCliControlState();
        await closeHookServer(cliServer.server);
        rmSync(cliHome, { recursive: true, force: true });
      }

      // Live /shared-machine-authority HTTP loader fails closed (403) while owner refresh is pending OR denied,
      // and recovers to null (absent_owner) ONLY after explicit server confirmation
      const pendingOwnerSession = {
        name: ownerSession,
        state: 'running',
        sessionInstanceId: 'inst-own',
        runtimeEpoch: 'ep-own',
        projectName: 'hook-refresh',
      };
      getSessionMock.mockImplementation((name: string) => (name === ownerSession ? pendingOwnerSession : null));
      listSessionsMock.mockReturnValue([pendingOwnerSession]);
      clearProcessSharedMachineAuthoritiesForTests();
      bindProcessSharedMachineCommand(ownerSession, pendingOwnerSession, {
        data: 'run\r',
        ownerMachineAuthority: 'trg_hook_pending_denied',
      }, Date.now());
      let wsControlMode: 'deny_shared' | 'confirm_absent' = 'deny_shared';
      let releaseHookPendingWs!: () => void;
      setActiveServerLink({
        isConnected: () => true,
        getConnectionGeneration: () => 4,
        requestOwnerTurnAuthorityRefresh: async () => {
          if (wsControlMode === 'deny_shared') {
            await new Promise<void>((resolve) => { releaseHookPendingWs = resolve; });
            return { ok: false, reason: 'shared_tree_turn_unverified' };
          }
          return { ok: true, mode: 'absent_owner' };
        },
      });
      const loadOwnerHook = createSessionSharedMachineAuthorityLoader({
        callerSessionName: ownerSession,
        resourceOwner: { sessionName: ownerSession, sessionInstanceId: 'inst-own', runtimeEpoch: 'ep-own' },
        resolveHookAuthority: async () => ({ ok: true, port: started.port, owner: null }),
      });
      const pendingHookRefresh = refreshOwner('trg_hook_pending_denied');
      while (!releaseHookPendingWs) await new Promise((r) => setTimeout(r, 5));
      await expect(loadOwnerHook()).rejects.toMatchObject({ statusCode: 403 });
      releaseHookPendingWs();
      await expect(pendingHookRefresh).resolves.toEqual({ retry: false, reason: 'shared_tree_turn_unverified' });
      await expect(loadOwnerHook()).rejects.toMatchObject({ statusCode: 403 });

      wsControlMode = 'confirm_absent';
      // Explicit refusal (`shared_tree_turn_unverified`) does NOT auto-unblock on normal loadOwnerHook()
      await expect(loadOwnerHook()).rejects.toMatchObject({ statusCode: 403 });
      // Even across disconnect, explicit refusal remains locked on normal loadOwnerHook()
      clearAllDaemonTurnAuthoritiesOnDisconnect();
      await expect(loadOwnerHook()).rejects.toMatchObject({ statusCode: 403 });

      // Explicit new refresh re-probing unshared server succeeds when permitted
      await expect(refreshOwner('trg_hook_pending_denied')).resolves.toEqual({ retry: true, authority: null });
      await expect(loadOwnerHook()).resolves.toBeNull();

      // Transient outage across disconnect/reconnect automatically recovers on the next normal loadOwnerHook() call
      clearProcessSharedMachineAuthoritiesForTests();
      bindProcessSharedMachineCommand(ownerSession, pendingOwnerSession, {
        data: 'run\r',
        ownerMachineAuthority: 'trg_hook_transient_dc',
      }, Date.now());
      let linkConnected = false;
      let linkGen = 10;
      setActiveServerLink({
        isConnected: () => linkConnected,
        getConnectionGeneration: () => linkGen,
        requestOwnerTurnAuthorityRefresh: async () => (
          linkConnected
            ? { ok: true, mode: 'absent_owner' }
            : { ok: false, reason: 'ws_unavailable' }
        ),
      });
      await expect(refreshOwner('trg_hook_transient_dc')).resolves.toEqual({ retry: false, reason: 'ws_disconnected' });
      // Real disconnect cleanup preserves pending/denied lock with zero raw trg_ tokens in RAM
      clearAllDaemonTurnAuthoritiesOnDisconnect();
      expect(JSON.stringify(readActiveTreeAuthorityForSession(ownerSession))).not.toContain('trg_');
      // Still disconnected -> subsequent normal loadOwnerHook() call stays 403
      await expect(loadOwnerHook()).rejects.toMatchObject({ statusCode: 403 });

      // Control plane reconnects -> next normal loadOwnerHook() call automatically revalidates Option 1 and recovers!
      linkGen = 11;
      linkConnected = true;
      await expect(loadOwnerHook()).resolves.toBeNull();

      // Same surviving session transitions to idle (`markTreeSessionIdle`) before disconnect -> lock still persists
      // and next scheduled/normal wakeup after reconnect automatically revalidates & recovers!
      clearProcessSharedMachineAuthoritiesForTests();
      linkConnected = false;
      linkGen = 12;
      bindProcessSharedMachineCommand(ownerSession, pendingOwnerSession, {
        data: 'run\r',
        ownerMachineAuthority: 'trg_hook_idle_dc',
      }, Date.now());
      await expect(refreshOwner('trg_hook_idle_dc')).resolves.toEqual({ retry: false, reason: 'ws_disconnected' });
      pendingOwnerSession.state = 'idle';
      markTreeSessionIdle(ownerSession);
      clearAllDaemonTurnAuthoritiesOnDisconnect();
      expect(readActiveTreeAuthorityForSession(ownerSession)).toMatchObject({
        kind: 'owner',
        ownerRefreshState: 'denied',
        ownerRefreshReason: 'ws_disconnected',
      });
      await expect(loadOwnerHook()).rejects.toMatchObject({ statusCode: 403 });
      linkGen = 13;
      linkConnected = true;
      await expect(loadOwnerHook()).resolves.toBeNull();
    } finally {
      setActiveServerLink(null);
      clearProcessSharedMachineAuthoritiesForTests();
      getSessionMock.mockReset();
    }
  });
});
