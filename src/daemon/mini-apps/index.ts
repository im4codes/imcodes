/**
 * Unified Mini-Apps Runtime Manager & singleton lifecycle hooks for the daemon.
 */
import {
  MINI_APPS_LIMITS,
  type MiniAppBackupResult,
  type MiniAppManifest,
  type MiniAppPortChangeEvent,
  type MiniAppRecord,
  type MiniAppRuntimeStatus,
} from '../../../shared/mini-apps.js';
import { exportMiniAppBackup } from './backup.js';
import { fetchMiniAppSchema, probeMiniAppHealth } from './health-probe.js';
import { readMiniAppLogTail } from './log-rotator.js';
import { MiniAppPortAllocator, type MiniAppPortProbe } from './port-allocator.js';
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
    this.store = new MiniAppStore();
    const callbacks: MiniAppSupervisorCallbacks = {
      ...options.callbacks,
      onAppPortChanged: (event) => {
        options.onPortChanged?.(event);
        options.callbacks?.onAppPortChanged?.(event);
      },
    };
    this.portAllocator = new MiniAppPortAllocator({
      store: this.store,
      minPort: options.minPort,
      maxPort: options.maxPort,
      host: options.host,
      probePort: options.probePort,
    });
    this.supervisor = new MiniAppSupervisor({
      ...options,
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
    const activePorts = new Set<number>();
    for (const status of Object.values(this.supervisor.getRuntimeSnapshot())) {
      if (status.port !== null && status.state !== 'stopped') {
        activePorts.add(status.port);
      }
    }
    const allocation = await this.portAllocator.allocatePort(params.id, {
      preferredPort: params.port,
      excludedPorts: activePorts,
      persist: false,
    });
    const files = params.files ?? buildStarterTemplateFiles({
      appId: params.id,
      name: params.name,
      description: params.description,
    });
    const manifest = await this.store.createApp({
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
    });
    const runtime = params.startImmediately
      ? await this.supervisor.startApp(manifest.id)
      : this.supervisor.getAppStatus(manifest.id);
    return { manifest, runtime };
  }

  async updateApp(appId: string, patch: UpdateMiniAppPatch): Promise<MiniAppManifest> {
    return await this.store.updateApp(appId, patch);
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
    await this.supervisor.stopApp(appId);
    await this.store.removeAppDir(appId);
    this.supervisor.forgetApp(appId);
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
