/**
 * Module-scoped tracker for pending MiniCPM-o deployments so deploy receipts
 * and single auto-bind deduplication survive modal close/reopen while the
 * request is still in flight.
 */
import { deployLiveControlSetup } from '../../api/live-control.js';
import type {
  LiveControlSetupMirror,
  LiveControlSetupQuant,
} from '@shared/live-control-setup-script.js';

export const PENDING_DEPLOY_STORAGE_KEY = 'imcodes.liveControl.pendingDeploy';

export interface PendingDeployRecord {
  serverId: string;
  displayName: string;
  port: number;
  installDir: string;
  deployKey: string;
}

const autoBoundKeys = new Set<string>();
const pendingListeners = new Set<(rec: PendingDeployRecord | null) => void>();
let inFlightDeploy: { serverId: string; port: number; installDir: string } | null = null;

export function subscribePendingDeploy(listener: (rec: PendingDeployRecord | null) => void): () => void {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}

function notifyPendingListeners(rec: PendingDeployRecord | null): void {
  for (const listener of pendingListeners) {
    try {
      listener(rec);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function readPendingDeploy(): PendingDeployRecord | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PENDING_DEPLOY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingDeployRecord>;
    if (
      typeof parsed.serverId === 'string' && parsed.serverId
      && typeof parsed.port === 'number' && Number.isInteger(parsed.port)
      && typeof parsed.installDir === 'string' && parsed.installDir
      && typeof parsed.deployKey === 'string' && parsed.deployKey
    ) {
      return {
        serverId: parsed.serverId,
        displayName: typeof parsed.displayName === 'string' ? parsed.displayName : parsed.serverId,
        port: parsed.port,
        installDir: parsed.installDir,
        deployKey: parsed.deployKey,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writePendingDeploy(rec: PendingDeployRecord | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!rec) window.localStorage.removeItem(PENDING_DEPLOY_STORAGE_KEY);
    else window.localStorage.setItem(PENDING_DEPLOY_STORAGE_KEY, JSON.stringify(rec));
  } catch {
    // Ignore restricted storage.
  }
  notifyPendingListeners(rec);
}

export function hasAutoBoundDeployKey(deployKey: string): boolean {
  return autoBoundKeys.has(deployKey);
}

export function markAutoBoundDeployKey(deployKey: string): void {
  autoBoundKeys.add(deployKey);
}

export function unmarkAutoBoundDeployKey(deployKey: string): void {
  autoBoundKeys.delete(deployKey);
}

export function getInFlightDeploy() {
  return inFlightDeploy;
}

export async function launchTrackedMiniCpmDeploy(params: {
  serverId: string;
  displayName: string;
  port: number;
  installDir: string;
  mirror: LiveControlSetupMirror;
  quant: LiveControlSetupQuant;
}): Promise<
  | { ok: true; record: PendingDeployRecord }
  | { ok: false; error: string; lockBusy?: boolean; alreadyRunning?: boolean }
> {
  inFlightDeploy = {
    serverId: params.serverId,
    port: params.port,
    installDir: params.installDir,
  };
  try {
    const res = await deployLiveControlSetup(params.serverId, {
      mirror: params.mirror,
      quant: params.quant,
      installDir: params.installDir,
      port: params.port,
    });
    const deploy = res.deploy;
    if (!deploy.ok || !deploy.started || deploy.lockBusy) {
      return {
        ok: false,
        error: deploy.error || (deploy.lockBusy ? 'lock_busy' : 'deploy_not_started'),
        ...(deploy.lockBusy ? { lockBusy: true } : {}),
        ...(deploy.alreadyRunning ? { alreadyRunning: true } : {}),
      };
    }
    const rec: PendingDeployRecord = {
      serverId: params.serverId,
      displayName: params.displayName,
      port: params.port,
      installDir: params.installDir,
      deployKey: `${params.serverId}:${params.port}:${deploy.pid ?? Date.now()}`,
    };
    writePendingDeploy(rec);
    return { ok: true, record: rec };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'deploy_failed' };
  } finally {
    inFlightDeploy = null;
  }
}

export function resetLiveControlSetupTrackerForTest(): void {
  autoBoundKeys.clear();
  inFlightDeploy = null;
  writePendingDeploy(null);
}
