/**
 * Unified Mini-Apps Runtime Manager & singleton lifecycle hooks for the daemon.
 */
import {
  MINI_APPS_LIMITS,
  MINI_APPS_MANIFEST_VERSION,
  MiniAppError,
  isValidMiniAppPort,
  normalizeMiniAppManifest,
  validateMiniAppRelativeEntryPath,
  type MiniAppBackupResult,
  type MiniAppManifest,
  type MiniAppPortChangeEvent,
  type MiniAppRecord,
  type MiniAppRuntimeStatus,
} from '../../../shared/mini-apps.js';
import { exportMiniAppBackup } from './backup.js';
import { fetchMiniAppSchema, probeMiniAppHealth } from './health-probe.js';
import { readMiniAppLogTail } from './log-rotator.js';
import { assertLoopbackHost, MiniAppPortAllocator, type MiniAppPortProbe } from './port-allocator.js';
import { MiniAppStore, type UpdateMiniAppPatch } from './store.js';
import {
  MiniAppSupervisor,
  type MiniAppSupervisorCallbacks,
  type MiniAppSupervisorOptions,
} from './supervisor.js';
import { buildStarterTemplateFiles } from './template.js';

export interface CreateMiniAppParams {
  id: string;
  name: string;
  version?: string;
  description?: string;
  entry?: string;
  port?: number;
  healthPath?: string;
  schemaPath?: string;
  autoStart?: boolean;
  env?: Record<string, string>;
  files?: Record<string, string | Buffer>;
  startImmediately?: boolean;
}

export interface MiniAppsRuntimeManagerOptions
  extends Omit<MiniAppSupervisorOptions, 'store' | 'portAllocator'> {
  minPort?: number;
  maxPort?: number;
  probePort?: MiniAppPortProbe;
  onPortChanged?: (event: MiniAppPortChangeEvent) => void;
}

export class MiniAppsRuntimeManager {
  readonly store: MiniAppStore;
  readonly portAllocator: MiniAppPortAllocator;
  readonly supervisor: MiniAppSupervisor;

  constructor(options: MiniAppsRuntimeManagerOptions = {}) {
    const safeHost = assertLoopbackHost(options.host);
    this.store = new MiniAppStore();
    const emitPortChanged = (event: MiniAppPortChangeEvent) => {
      options.onPortChanged?.(event);
      options.callbacks?.onAppPortChanged?.(event);
    };
    const callbacks: MiniAppSupervisorCallbacks = {
      ...options.callbacks,
      onAppPortChanged: emitPortChanged,
    };
    this.portAllocator = new MiniAppPortAllocator({
      store: this.store,
      minPort: options.minPort,
      maxPort: options.maxPort,
      host: safeHost,
      probePort: options.probePort,
      onPortChanged: emitPortChanged,
    });
    this.supervisor = new MiniAppSupervisor({
      ...options,
      host: safeHost,
      store: this.store,
      portAllocator: this.portAllocator,
      callbacks,
    });
  }

  async listApps(): Promise<MiniAppRecord[]> {
    const manifests = await this.store.listApps();
    return manifests.map((manifest) => ({
      manifest,
      runtime: this.supervisor.getAppStatus(manifest.id),
    }));
  }

  async getApp(appId: string): Promise<MiniAppRecord> {
    const manifest = await this.store.getApp(appId);
    return {
      manifest,
      runtime: this.supervisor.getAppStatus(appId),
    };
  }

  async createApp(params: CreateMiniAppParams): Promise<MiniAppRecord> {
    // Validate manifest fields and file paths up front before allocating a port.
    const preflight = normalizeMiniAppManifest({
      manifestVersion: MINI_APPS_MANIFEST_VERSION,
      id: params.id,
      name: params.name,
      version: params.version,
      description: params.description,
      entry: params.entry ?? MINI_APPS_LIMITS.DEFAULT_ENTRY,
      port: params.port,
      healthPath: params.healthPath,
      schemaPath: params.schemaPath,
      autoStart: params.autoStart ?? false,
      env: params.env ?? {},
    });
    if (!preflight.ok) {
      throw new MiniAppError(preflight.code, preflight.error);
    }
    const files = params.files ?? buildStarterTemplateFiles({
      appId: params.id,
      name: params.name,
      description: params.description,
    });
    for (const relPath of Object.keys(files)) {
      const check = validateMiniAppRelativeEntryPath(relPath);
      if (!check.ok) {
        throw new MiniAppError('invalid_path', check.error);
      }
    }

    const activePorts = new Set<number>();
    for (const status of Object.values(this.supervisor.getRuntimeSnapshot())) {
      if (status.port !== null && status.state !== 'stopped') {
        activePorts.add(status.port);
      }
    }

    const { value: manifest } = await this.portAllocator.allocateAndCommit(
      params.id,
      {
        preferredPort: params.port,
        excludedPorts: activePorts,
        persist: false,
      },
      async (allocation) => await this.store.createApp({
        id: params.id,
        name: params.name,
        version: params.version,
        description: params.description,
        entry: params.entry,
        port: allocation.port,
        healthPath: params.healthPath,
        schemaPath: params.schemaPath,
        autoStart: params.autoStart,
        env: params.env,
        files,
      }),
    );

    const runtime = params.startImmediately
      ? await this.supervisor.startApp(manifest.id)
      : this.supervisor.getAppStatus(manifest.id);
    return { manifest, runtime };
  }

  async updateApp(appId: string, patch: UpdateMiniAppPatch): Promise<MiniAppManifest> {
    if (patch.port === undefined) {
      return await this.store.updateApp(appId, patch);
    }
    if (!isValidMiniAppPort(patch.port)) {
      throw new MiniAppError('invalid_manifest', `Port must be within the canonical loopback range`);
    }
    return await this.portAllocator.runLocked(async () => {
      const existing = await this.store.getApp(appId);
      const updated = await this.store.updateApp(appId, patch);
      if (existing.port !== undefined && updated.port !== undefined && existing.port !== updated.port) {
        this.portAllocator.emitPortChanged(appId, existing.port, updated.port);
      }
      return updated;
    });
  }

  async startApp(appId: string): Promise<MiniAppRuntimeStatus> {
    return await this.supervisor.startApp(appId);
  }

  async stopApp(appId: string): Promise<MiniAppRuntimeStatus> {
    return await this.supervisor.stopApp(appId);
  }

  async restartApp(appId: string): Promise<MiniAppRuntimeStatus> {
    return await this.supervisor.restartApp(appId);
  }

  async readLogs(appId: string, maxLines: number = MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES): Promise<string[]> {
    const appDirReal = this.store.resolveSafeAppDir(appId, { mustExist: true });
    return readMiniAppLogTail(appDirReal, maxLines);
  }

  async exportBackup(appId: string, outputPath?: string): Promise<MiniAppBackupResult> {
    return await exportMiniAppBackup({
      store: this.store,
      appId,
      outputPath,
    });
  }

  async uninstallApp(appId: string): Promise<void> {
    await this.supervisor.stopAndRunLocked(appId, async () => {
      await this.store.removeAppDir(appId);
      this.supervisor.forgetApp(appId);
    });
  }

  async startAutoStartApps(): Promise<void> {
    await this.supervisor.startAutoStartApps();
  }

  async stopAllApps(): Promise<void> {
    await this.supervisor.stopAllApps();
  }

  getRuntimeSnapshot(): Record<string, MiniAppRuntimeStatus> {
    return this.supervisor.getRuntimeSnapshot();
  }
}

let singletonManager: MiniAppsRuntimeManager | null = null;

export function getMiniAppsRuntimeManager(): MiniAppsRuntimeManager | null {
  return singletonManager;
}

export function initializeMiniAppsRuntime(
  options?: MiniAppsRuntimeManagerOptions,
): MiniAppsRuntimeManager {
  if (!singletonManager) {
    singletonManager = new MiniAppsRuntimeManager(options);
  } else {
    singletonManager.supervisor.resetForRestart();
  }
  return singletonManager;
}

export async function shutdownMiniAppsRuntime(): Promise<void> {
  if (!singletonManager) return;
  await singletonManager.stopAllApps();
}

export {
  MiniAppStore,
  MiniAppPortAllocator,
  MiniAppSupervisor,
  exportMiniAppBackup,
  buildStarterTemplateFiles,
  readMiniAppLogTail,
  probeMiniAppHealth,
  fetchMiniAppSchema,
};
