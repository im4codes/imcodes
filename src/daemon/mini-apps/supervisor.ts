/**
 * Child process supervisor for local Mini-Apps.
 * - Spawns with `process.execPath` and `windowsHide: true` (no black console window on Windows).
 * - Strips daemon secrets/tokens/keys from child environment via strict allowlist + secret regex.
 * - Pipes stdout/stderr through `MiniAppLogRotator` (avoids Windows file-lock rotation bugs).
 * - Polls loopback health, applies exponential backoff auto-restart, caps crash loops, and
 *   resets failure counters after continuous healthy uptime.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  MINI_APPS_LIMITS,
  MINI_APPS_LOOPBACK_HOST,
  MiniAppError,
  buildMiniAppLoopbackUrl,
  isSecretMiniAppEnvKey,
  sanitizeMiniAppStaticEnv,
  type MiniAppPortChangeEvent,
  type MiniAppRuntimeStatus,
  type MiniAppState,
} from '../../../shared/mini-apps.js';
import { killProcessTree } from '../../util/kill-process-tree.js';
import logger from '../../util/logger.js';
import { probeMiniAppHealth } from './health-probe.js';
import { MiniAppLogRotator, readMiniAppLogTail } from './log-rotator.js';
import type { MiniAppPortAllocator } from './port-allocator.js';
import type { MiniAppStore } from './store.js';

const SAFE_INHERITED_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'NODE_ENV',
  'NUMBER_OF_PROCESSORS',
  'OS',
]);

export interface BuildMiniAppChildEnvOptions {
  appId: string;
  appDir: string;
  dataDir: string;
  port: number;
  host?: string;
  staticEnv?: Record<string, string>;
  inheritedEnv?: NodeJS.ProcessEnv;
}

export function buildMiniAppChildEnv(options: BuildMiniAppChildEnvOptions): NodeJS.ProcessEnv {
  const inherited = options.inheritedEnv ?? process.env;
  const out: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (!SAFE_INHERITED_ENV_KEYS.has(key.toUpperCase())) continue;
    if (isSecretMiniAppEnvKey(key)) continue;
    out[key] = value;
  }

  if (options.staticEnv) {
    const { env: safeStatic } = sanitizeMiniAppStaticEnv(options.staticEnv);
    for (const [key, value] of Object.entries(safeStatic)) {
      out[key] = value;
    }
  }

  // Authoritative runtime bindings always take precedence over inherited or manifest env.
  out.HOST = options.host ?? MINI_APPS_LOOPBACK_HOST;
  out.PORT = String(options.port);
  out.IMCODES_APP_ID = options.appId;
  out.IMCODES_APP_DIR = options.appDir;
  out.IMCODES_APP_DATA_DIR = options.dataDir;
  return out;
}

interface ManagedMiniApp {
  id: string;
  state: MiniAppState;
  pid: number | null;
  port: number | null;
  startedAt: number | null;
  lastHealthyAt: number | null;
  lastExitCode: number | null;
  lastExitSignal: string | null;
  lastError: string | null;
  restartTimestamps: number[];
  consecutiveFailures: number;
  nextRetryAt: number | null;
  crashLogTail: string[];
  appDirReal: string | null;
  child: ChildProcess | null;
  logRotator: MiniAppLogRotator | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  healthyResetTimer: ReturnType<typeof setTimeout> | null;
  intentionalStop: boolean;
}

export interface MiniAppSupervisorCallbacks {
  onAppHealthy?: (status: MiniAppRuntimeStatus) => void;
  onAppStopped?: (status: MiniAppRuntimeStatus) => void;
  onAppPortChanged?: (event: MiniAppPortChangeEvent) => void;
}

export interface MiniAppSupervisorOptions {
  store: MiniAppStore;
  portAllocator: MiniAppPortAllocator;
  host?: string;
  startupTimeoutMs?: number;
  healthPollIntervalMs?: number;
  healthProbeTimeoutMs?: number;
  stopGraceMs?: number;
  restartBackoffStepsMs?: readonly number[];
  maxRestartsInWindow?: number;
  restartWindowMs?: number;
  healthyResetMs?: number;
  logMaxFileBytes?: number;
  logMaxFiles?: number;
  callbacks?: MiniAppSupervisorCallbacks;
}

function defaultManaged(appId: string): ManagedMiniApp {
  return {
    id: appId,
    state: 'stopped',
    pid: null,
    port: null,
    startedAt: null,
    lastHealthyAt: null,
    lastExitCode: null,
    lastExitSignal: null,
    lastError: null,
    restartTimestamps: [],
    consecutiveFailures: 0,
    nextRetryAt: null,
    crashLogTail: [],
    appDirReal: null,
    child: null,
    logRotator: null,
    retryTimer: null,
    healthyResetTimer: null,
    intentionalStop: false,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export class MiniAppSupervisor {
  private readonly store: MiniAppStore;
  private readonly portAllocator: MiniAppPortAllocator;
  private readonly host: string;
  private readonly startupTimeoutMs: number;
  private readonly healthPollIntervalMs: number;
  private readonly healthProbeTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly restartBackoffStepsMs: readonly number[];
  private readonly maxRestartsInWindow: number;
  private readonly restartWindowMs: number;
  private readonly healthyResetMs: number;
  private readonly logMaxFileBytes: number;
  private readonly logMaxFiles: number;
  private readonly callbacks: MiniAppSupervisorCallbacks;

  private readonly apps = new Map<string, ManagedMiniApp>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private shuttingDown = false;

  constructor(options: MiniAppSupervisorOptions) {
    this.store = options.store;
    this.portAllocator = options.portAllocator;
    this.host = options.host ?? MINI_APPS_LOOPBACK_HOST;
    this.startupTimeoutMs = options.startupTimeoutMs ?? MINI_APPS_LIMITS.STARTUP_TIMEOUT_MS;
    this.healthPollIntervalMs = options.healthPollIntervalMs ?? MINI_APPS_LIMITS.HEALTH_POLL_INTERVAL_MS;
    this.healthProbeTimeoutMs = options.healthProbeTimeoutMs ?? MINI_APPS_LIMITS.HEALTH_PROBE_TIMEOUT_MS;
    this.stopGraceMs = options.stopGraceMs ?? MINI_APPS_LIMITS.STOP_GRACE_MS;
    this.restartBackoffStepsMs = options.restartBackoffStepsMs ?? MINI_APPS_LIMITS.RESTART_BACKOFF_STEPS_MS;
    this.maxRestartsInWindow = options.maxRestartsInWindow ?? MINI_APPS_LIMITS.MAX_RESTARTS_IN_WINDOW;
    this.restartWindowMs = options.restartWindowMs ?? MINI_APPS_LIMITS.RESTART_WINDOW_MS;
    this.healthyResetMs = options.healthyResetMs ?? MINI_APPS_LIMITS.HEALTHY_RESET_MS;
    this.logMaxFileBytes = options.logMaxFileBytes ?? MINI_APPS_LIMITS.LOG_MAX_FILE_BYTES;
    this.logMaxFiles = options.logMaxFiles ?? MINI_APPS_LIMITS.LOG_MAX_FILES;
    this.callbacks = options.callbacks ?? {};
  }

  private getOrCreate(appId: string): ManagedMiniApp {
    let managed = this.apps.get(appId);
    if (!managed) {
      managed = defaultManaged(appId);
      this.apps.set(appId, managed);
    }
    return managed;
  }

  private serialize<T>(appId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(appId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.queues.set(appId, tail);
    void tail.finally(() => {
      if (this.queues.get(appId) === tail) this.queues.delete(appId);
    });
    return run;
  }

  private pruneWindow(managed: ManagedMiniApp, now: number): void {
    const cutoff = now - this.restartWindowMs;
    managed.restartTimestamps = managed.restartTimestamps.filter((ts) => ts >= cutoff);
  }

  private clearTimers(managed: ManagedMiniApp): void {
    if (managed.retryTimer) {
      clearTimeout(managed.retryTimer);
      managed.retryTimer = null;
    }
    if (managed.healthyResetTimer) {
      clearTimeout(managed.healthyResetTimer);
      managed.healthyResetTimer = null;
    }
  }

  private activePortsExcluding(appId: string): Set<number> {
    const out = new Set<number>();
    for (const [id, managed] of this.apps.entries()) {
      if (id === appId) continue;
      if (managed.child && managed.port !== null) {
        out.add(managed.port);
      }
    }
    return out;
  }

  private toStatus(managed: ManagedMiniApp): MiniAppRuntimeStatus {
    this.pruneWindow(managed, Date.now());
    const active = managed.state === 'starting' || managed.state === 'healthy';
    return {
      id: managed.id,
      state: managed.state,
      pid: managed.pid,
      port: managed.port,
      url: managed.port !== null && active ? buildMiniAppLoopbackUrl(managed.port) : null,
      startedAt: managed.startedAt,
      lastHealthyAt: managed.lastHealthyAt,
      lastExitCode: managed.lastExitCode,
      lastExitSignal: managed.lastExitSignal,
      lastError: managed.lastError,
      restartCountInWindow: managed.restartTimestamps.length,
      nextRetryAt: managed.nextRetryAt,
      crashLogTail: [...managed.crashLogTail],
    };
  }

  getAppStatus(appId: string): MiniAppRuntimeStatus {
    const managed = this.apps.get(appId);
    return managed ? this.toStatus(managed) : this.toStatus(defaultManaged(appId));
  }

  getRuntimeSnapshot(): Record<string, MiniAppRuntimeStatus> {
    const snapshot: Record<string, MiniAppRuntimeStatus> = {};
    for (const [id, managed] of this.apps.entries()) {
      snapshot[id] = this.toStatus(managed);
    }
    return snapshot;
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    const exitWait = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(fallbackTimer);
            child.off('exit', done);
            child.off('close', done);
            resolve();
          };
          const fallbackTimer = setTimeout(done, this.stopGraceMs + 1_500);
          fallbackTimer.unref?.();
          child.once('exit', done);
          child.once('close', done);
        });
    await killProcessTree(child, { gracefulMs: this.stopGraceMs });
    await exitWait;
  }

  private handleUnexpectedExit(
    managed: ManagedMiniApp,
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    reason?: string,
  ): void {
    if (managed.child !== child) return;
    managed.child = null;
    managed.pid = null;
    managed.lastExitCode = code;
    managed.lastExitSignal = signal;
    managed.lastError = reason ?? `Exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
    try { managed.logRotator?.close(); } catch { /* ignore */ }
    managed.logRotator = null;
    if (managed.healthyResetTimer) {
      clearTimeout(managed.healthyResetTimer);
      managed.healthyResetTimer = null;
    }

    if (managed.intentionalStop || this.shuttingDown) {
      managed.state = 'stopped';
      managed.nextRetryAt = null;
      this.callbacks.onAppStopped?.(this.toStatus(managed));
      return;
    }

    const now = Date.now();
    this.pruneWindow(managed, now);
    managed.restartTimestamps.push(now);
    managed.consecutiveFailures += 1;

    if (managed.restartTimestamps.length >= this.maxRestartsInWindow) {
      this.clearTimers(managed);
      managed.state = 'crash_loop_backoff';
      managed.nextRetryAt = null;
      if (managed.appDirReal) {
        try {
          managed.crashLogTail = readMiniAppLogTail(managed.appDirReal, MINI_APPS_LIMITS.CRASH_LOG_TAIL_LINES, {
            maxFiles: this.logMaxFiles,
          });
        } catch {
          managed.crashLogTail = [];
        }
      }
      logger.warn(
        { appId: managed.id, restartCount: managed.restartTimestamps.length, lastError: managed.lastError },
        'Mini-app entered crash_loop_backoff',
      );
      this.callbacks.onAppStopped?.(this.toStatus(managed));
      return;
    }

    const delayMs = this.restartBackoffStepsMs[
      Math.min(Math.max(0, managed.consecutiveFailures - 1), this.restartBackoffStepsMs.length - 1)
    ]!;
    managed.state = 'unhealthy';
    managed.nextRetryAt = now + delayMs;
    this.callbacks.onAppStopped?.(this.toStatus(managed));

    if (managed.retryTimer) clearTimeout(managed.retryTimer);
    managed.retryTimer = setTimeout(() => {
      managed.retryTimer = null;
      if (managed.intentionalStop || this.shuttingDown) return;
      void this.startApp(managed.id, { isAutoRestart: true }).catch((err) => {
        logger.debug({ appId: managed.id, err: err instanceof Error ? err.message : err }, 'Mini-app auto-restart failed');
      });
    }, delayMs);
    managed.retryTimer.unref?.();
  }

  async startApp(appId: string, opts?: { isAutoRestart?: boolean }): Promise<MiniAppRuntimeStatus> {
    return this.serialize(appId, async () => {
      if (this.shuttingDown) {
        throw new MiniAppError('internal_error', 'Mini-apps runtime is shutting down');
      }
      const managed = this.getOrCreate(appId);
      if (managed.child && managed.state === 'healthy') {
        return this.toStatus(managed);
      }

      if (!opts?.isAutoRestart) {
        this.clearTimers(managed);
        managed.nextRetryAt = null;
        if (managed.state === 'crash_loop_backoff') {
          managed.restartTimestamps = [];
          managed.consecutiveFailures = 0;
          managed.crashLogTail = [];
        }
      } else if (managed.intentionalStop || managed.state === 'crash_loop_backoff') {
        return this.toStatus(managed);
      }

      managed.intentionalStop = false;

      if (managed.child) {
        const prevChild = managed.child;
        managed.child = null;
        await this.terminateChild(prevChild);
        try { managed.logRotator?.close(); } catch { /* ignore */ }
        managed.logRotator = null;
      }

      const manifest = await this.store.getApp(appId);
      const appDirReal = this.store.resolveSafeAppDir(appId, { mustExist: true });
      const entryAbsPath = this.store.resolveAppEntryPath(manifest);
      const dataDir = this.store.resolveAppDataDir(appId, { create: true });
      this.store.resolveAppLogsDir(appId, { create: true });

      const allocation = await this.portAllocator.allocatePort(appId, {
        preferredPort: manifest.port,
        excludedPorts: this.activePortsExcluding(appId),
        persist: true,
      });
      if (allocation.changed && allocation.previousPort !== undefined) {
        this.callbacks.onAppPortChanged?.({
          appId,
          previousPort: allocation.previousPort,
          port: allocation.port,
          timestamp: Date.now(),
        });
      }

      const logRotator = new MiniAppLogRotator({
        appDirReal,
        maxFileBytes: this.logMaxFileBytes,
        maxFiles: this.logMaxFiles,
      });

      const childEnv = buildMiniAppChildEnv({
        appId,
        appDir: appDirReal,
        dataDir,
        port: allocation.port,
        host: this.host,
        staticEnv: manifest.env,
      });

      managed.appDirReal = appDirReal;
      managed.port = allocation.port;
      managed.state = 'starting';
      managed.startedAt = Date.now();
      managed.lastError = null;
      managed.logRotator = logRotator;

      const child = spawn(process.execPath, [entryAbsPath], {
        cwd: appDirReal,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: false,
      });
      managed.child = child;
      managed.pid = child.pid ?? null;

      let exited = false;
      const onChunk = (chunk: Buffer) => {
        try { managed.logRotator?.append(chunk); } catch { /* never crash supervisor on log error */ }
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);

      let resolveExit: (() => void) | null = null;
      const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });

      child.once('error', (err) => {
        if (exited) return;
        exited = true;
        resolveExit?.();
        this.handleUnexpectedExit(managed, child, null, null, err.message);
      });

      child.once('exit', (code, signal) => {
        if (exited) return;
        exited = true;
        resolveExit?.();
        this.handleUnexpectedExit(managed, child, code, signal);
      });

      const deadline = Date.now() + this.startupTimeoutMs;
      let healthy = false;
      let lastProbeError = '';
      while (!exited && managed.child === child && Date.now() < deadline) {
        const probe = await probeMiniAppHealth(allocation.port, manifest.healthPath, {
          host: this.host,
          timeoutMs: this.healthProbeTimeoutMs,
        });
        if (probe.ok) {
          healthy = true;
          break;
        }
        lastProbeError = probe.error ?? 'health check returned non-2xx';
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          await Promise.race([sleep(Math.min(this.healthPollIntervalMs, remaining)), exitPromise]);
        }
      }

      if (healthy && managed.child === child && !exited) {
        managed.state = 'healthy';
        managed.lastHealthyAt = Date.now();
        managed.nextRetryAt = null;
        if (managed.healthyResetTimer) clearTimeout(managed.healthyResetTimer);
        managed.healthyResetTimer = setTimeout(() => {
          managed.healthyResetTimer = null;
          if (managed.child === child && managed.state === 'healthy') {
            managed.consecutiveFailures = 0;
            managed.restartTimestamps = [];
            managed.crashLogTail = [];
          }
        }, this.healthyResetMs);
        managed.healthyResetTimer.unref?.();

        const status = this.toStatus(managed);
        this.callbacks.onAppHealthy?.(status);
        return status;
      }

      if (exited || managed.child !== child) {
        throw new MiniAppError(
          'process_exited',
          managed.lastError ?? `Mini-app ${appId} exited before becoming healthy`,
        );
      }

      // Timed out while still running: stop cleanly so no orphan lingers.
      managed.intentionalStop = true;
      managed.child = null;
      await this.terminateChild(child);
      managed.pid = null;
      managed.state = 'unhealthy';
      managed.lastError = `Startup health probe timed out after ${this.startupTimeoutMs}ms: ${lastProbeError}`;
      try { managed.logRotator?.close(); } catch { /* ignore */ }
      managed.logRotator = null;
      this.callbacks.onAppStopped?.(this.toStatus(managed));
      throw new MiniAppError('startup_timeout', managed.lastError);
    });
  }

  async stopApp(appId: string): Promise<MiniAppRuntimeStatus> {
    return this.serialize(appId, async () => {
      const managed = this.getOrCreate(appId);
      managed.intentionalStop = true;
      this.clearTimers(managed);
      managed.nextRetryAt = null;
      const child = managed.child;
      managed.child = null;
      if (child) {
        await this.terminateChild(child);
      }
      try { managed.logRotator?.close(); } catch { /* ignore */ }
      managed.logRotator = null;
      managed.pid = null;
      managed.state = 'stopped';
      const status = this.toStatus(managed);
      this.callbacks.onAppStopped?.(status);
      return status;
    });
  }

  async restartApp(appId: string): Promise<MiniAppRuntimeStatus> {
    await this.stopApp(appId);
    return await this.startApp(appId);
  }

  async startAutoStartApps(): Promise<void> {
    this.shuttingDown = false;
    const manifests = await this.store.listApps();
    for (const manifest of manifests) {
      if (!manifest.autoStart || this.shuttingDown) continue;
      try {
        await this.startApp(manifest.id);
      } catch (err) {
        logger.warn(
          { appId: manifest.id, err: err instanceof Error ? err.message : String(err) },
          'Auto-start mini-app failed',
        );
      }
    }
  }

  async stopAllApps(): Promise<void> {
    this.shuttingDown = true;
    const ids = [...this.apps.keys()];
    await Promise.all(ids.map((id) => this.stopApp(id).catch(() => undefined)));
  }

  resetForRestart(): void {
    this.shuttingDown = false;
  }

  forgetApp(appId: string): void {
    const managed = this.apps.get(appId);
    if (!managed) return;
    this.clearTimers(managed);
    try { managed.logRotator?.close(); } catch { /* ignore */ }
    this.apps.delete(appId);
  }
}
