import type { SessionRecord } from '../store/session-store.js';
import { isKnownTestSessionLike } from '../../shared/test-session-guard.js';
import type { WorkerSessionSnapshot } from '../../shared/worker-session-snapshot.js';
import { resolveVersionedTransportConfig } from '../../shared/supervision-config.js';

export interface WorkerSessionPersistBody {
  projectName: string;
  projectRole: string;
  agentType: string;
  agentVersion: string | null;
  projectDir: string;
  state: string;
  label: string | null;
  runtimeType: string | null;
  providerId: string | null;
  providerSessionId: string | null;
  description: string | null;
  requestedModel: string | null;
  activeModel: string | null;
  effort: SessionRecord['effort'] | null;
  transportConfig: Record<string, unknown> | null;
  serviceTier: string | null;
}

export function buildWorkerSessionPersistBody(record: SessionRecord): WorkerSessionPersistBody {
  return {
    projectName: record.projectName,
    projectRole: record.role,
    agentType: record.agentType,
    agentVersion: record.agentVersion ?? null,
    projectDir: record.projectDir,
    state: record.state,
    label: record.label ?? null,
    runtimeType: record.runtimeType ?? null,
    providerId: record.providerId ?? null,
    providerSessionId: record.providerSessionId ?? null,
    description: record.description ?? null,
    requestedModel: record.requestedModel ?? null,
    activeModel: record.activeModel ?? record.modelDisplay ?? null,
    effort: record.effort ?? null,
    transportConfig: record.transportConfig ?? null,
    serviceTier: record.serviceTier ?? null,
  };
}

export function shouldPersistMainSessionToWorkerOnStartup(record: SessionRecord): boolean {
  if (record.state === 'stopped') return false;
  // Sub-sessions are synced through `subsession.sync` / `/sub-sessions`.
  // Pushing them to `/sessions/:name` returns 400 and used to serially slow
  // daemon startup before the local runtime became fully ready.
  if (record.name.startsWith('deck_sub_')) return false;
  return !isKnownTestSessionLike({
    name: record.name,
    projectName: record.projectName,
    projectDir: record.projectDir,
    parentSession: record.parentSession,
  });
}

export function mergeWorkerSessionSnapshot(
  existing: SessionRecord | undefined,
  snapshot: WorkerSessionSnapshot,
): SessionRecord {
  const serverConfig = snapshot.transport_config ?? undefined;
  const resolvedTransport = resolveVersionedTransportConfig({
    existingConfig: existing?.transportConfig,
    existingVersion: existing?.transportConfigVersion,
    hasIncomingConfig: snapshot.transport_config !== undefined,
    incomingConfig: serverConfig,
    incomingVersion: snapshot.updated_at,
    layerExistingOnUnversionedInit: true,
  });
  return {
    ...(existing ?? {}),
    name: snapshot.name,
    projectName: snapshot.project_name,
    role: snapshot.role as 'brain' | `w${number}`,
    agentType: snapshot.agent_type,
    projectDir: snapshot.project_dir,
    state: existing?.state ?? snapshot.state,
    label: 'label' in snapshot && snapshot.label !== undefined
      ? (snapshot.label ?? undefined)
      : existing?.label,
    requestedModel: snapshot.requested_model ?? existing?.requestedModel,
    activeModel: snapshot.active_model ?? existing?.activeModel,
    modelDisplay: snapshot.active_model ?? existing?.modelDisplay,
    effort: snapshot.effort ?? existing?.effort,
    transportConfig: resolvedTransport.transportConfig,
    ...(resolvedTransport.transportConfigVersion !== undefined
      ? { transportConfigVersion: resolvedTransport.transportConfigVersion }
      : {}),
    restarts: existing?.restarts ?? 0,
    restartTimestamps: existing?.restartTimestamps ?? [],
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  };
}
