/**
 * Thin wrapper & one-time migration bridge storing project-scoped preferences
 * exclusively inside each project's `project` session identity profile
 * (`SESSION_IDENTITY_SCOPES.PROJECT`).
 *
 * Design guarantees (final direction):
 * - No dual-write to legacy SQLite preference rows (`context_observations`):
 *   `save_preference`, `@pref:`, and Web `PREF_*` CRUD read/write the current
 *   project's `IMCODES_PROJECT_PREFERENCES_START/END` block directly.
 * - Strictly PROJECT-scoped: never writes to `SESSION_IDENTITY_SCOPES.USER`.
 *   Global cross-project rules belong in `session_identity_set(identityScope="user", content=...)`
 *   via direct deduplicated, conflict-resolved overwrite preserving core semantics (no append; do not over-compress).
 * - Confirmed shared hosts downgrade canonical repo writes to `localOverride`
 *   (`local:<serverId>:<projectKey>`) so they never overwrite the owner's
 *   synced project identity.
 * - One-time idempotent migration (`legacy_preferences_migrated_v1` in
 *   `session_identity_meta`) replays legacy `active` SQLite preference rows in
 *   `updatedAt ASC` order into their owning project's identity block (resolved
 *   via `projectId` -> `sourceSessionName`/`sourceProjectName` -> fallback
 *   `sourceProjectName`), archives migrated rows, skips/logs ownerless orphans
 *   without polluting any project, and only marks complete when all projects
 *   succeed (safe to retry on partial failure).
 */
import { computeMemoryFingerprint } from '../../shared/memory-fingerprint.js';
import {
  MEMORY_FEATURE_FLAGS,
  MEMORY_FEATURE_FLAGS_BY_NAME,
  memoryFeatureFlagEnvKey,
  resolveEffectiveMemoryFeatureFlags,
  type MemoryFeatureFlagValues,
} from '../../shared/feature-flags.js';
import { MEMORY_MCP_CAPS } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import {
  PREFERENCE_INGEST_OBSERVATION_CLASS,
  PREFERENCE_INGEST_OBSERVATION_STATE,
  PREFERENCE_INGEST_ORIGIN,
  PREFERENCE_INGEST_SCOPE,
} from '../../shared/preference-ingest.js';
import {
  extractProjectPreferencesBlock,
  isSyntheticIdentityPreferenceId,
  mergePreferenceIntoList,
  normalizePreferenceItemText,
  normalizePreferenceTextForCompare,
  removePreferenceFromList,
  syntheticIdentityPreferenceId,
  upsertProjectPreferencesBlock,
  type PreferenceMergeAction,
} from '../../shared/preference-identity-sync.js';
import {
  SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS,
  type SessionIdentityInternalManagedBlock,
} from '../../shared/session-identity-guard.js';
import {
  SESSION_IDENTITY_SCOPES,
  isCanonicalProjectIdentityKey,
  sessionIdentityLocalProjectOverrideKey,
  sessionIdentityProjectKey,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import {
  getMemoryFeatureConfigStoreDiagnostics,
  getPersistedMemoryFeatureFlagValues,
  getRuntimeMemoryFeatureFlagValues,
} from '../store/memory-feature-config-store.js';
import type { ContextObservationInput } from '../../shared/memory-observation.js';
import type { ContextNamespaceRow, ContextObservationRow } from '../store/context-store.js';
import { listSessions, type SessionRecord } from '../store/session-store.js';
import { loadCredentials } from '../bind/bind-flow.js';
import { isDaemonHostConfirmedShared } from './cli-control-state.js';
import { getSessionIdentityMeta, setSessionIdentityMeta } from './session-identity-local-store.js';
import {
  clearSessionIdentityProfile,
  getSessionIdentityProfile,
  setSessionIdentityProfile,
  type IdentityDeleteResult,
  type IdentityGetResult,
  type IdentityWriteResult,
  type SessionIdentityClientOptions,
} from './session-identity-mcp-client.js';
import logger from '../util/logger.js';

const MAX_CAS_ATTEMPTS = 3;
export const LEGACY_PREFERENCES_MIGRATED_META_KEY = 'legacy_preferences_migrated_v1';

export interface PreferenceIdentitySyncMeta {
  synced: boolean;
  action: PreferenceMergeAction | 'skipped_budget' | 'skipped_no_project' | 'error';
  deduplicated: boolean;
  coveredByProjectIdentity: boolean;
  totalPreferences: number;
  localOverride: boolean;
  droppedCount?: number;
  replacedText?: string;
  revision?: number;
  reason?: string;
}

export type AppendPreferenceResult =
  | {
    status: 'ok';
    scope: typeof SESSION_IDENTITY_SCOPES.PROJECT;
    projectKey: string;
    id: string;
    fingerprint: string;
    state: typeof PREFERENCE_INGEST_OBSERVATION_STATE;
    action: PreferenceMergeAction | 'skipped_budget';
    deduplicated: boolean;
    coveredByProjectIdentity: boolean;
    totalPreferences: number;
    localOverride: boolean;
    droppedCount?: number;
    replacedText?: string;
    revision?: number;
  }
  | {
    status: 'error';
    reason: MCPErrorReason;
    message: string;
  };

export interface PreferenceIdentityBridgeDeps {
  identityOptions?: SessionIdentityClientOptions;
  identityGet?: (scope: SessionIdentityScope, scopeKey: string, options?: SessionIdentityClientOptions) => Promise<IdentityGetResult>;
  identitySet?: (
    input: {
      scope: SessionIdentityScope;
      scopeKey: string;
      content: string;
      expectedRevision?: number | null;
      expectedContentHash?: string | null;
      sourceFile?: string;
      internalManagedBlock?: SessionIdentityInternalManagedBlock;
    },
    options?: SessionIdentityClientOptions,
  ) => Promise<IdentityWriteResult>;
  identityClear?: (
    scope: SessionIdentityScope,
    scopeKey: string,
    expectedRevision?: number | null,
    options?: SessionIdentityClientOptions,
    expectedContentHash?: string | null,
    extra?: { internalManagedBlock?: SessionIdentityInternalManagedBlock },
  ) => Promise<IdentityDeleteResult>;
  refreshProjectIdentities?: (projectKey: string) => Promise<unknown>;
  listObservations?: () => Promise<ContextObservationRow[]>;
  listNamespaces?: () => Promise<ContextNamespaceRow[]>;
  listSessions?: () => SessionRecord[];
  archiveObservation?: (obs: ContextObservationRow, now: number) => Promise<boolean>;
  getMeta?: (key: string) => Promise<string | null>;
  setMeta?: (key: string, value: string) => Promise<void>;
  isFeatureEnabled?: () => boolean;
  resolveBoundServerId?: () => Promise<string | undefined>;
}

export interface SyncedPreferenceRecord {
  id: string;
  userId: string;
  ownerUserId: string;
  createdByUserId: string;
  updatedByUserId: string;
  projectId: string;
  text: string;
  fingerprint: string;
  origin: string;
  state: string;
  createdAt: number;
  updatedAt: number;
  source: 'project_identity';
}

export interface LegacyPreferenceMigrationResult {
  status: 'already_migrated' | 'disabled' | 'deferred' | 'migrated' | 'partial_failure' | 'error';
  migratedProjects: number;
  migratedRows: number;
  archivedRows: number;
  orphanRows: number;
  failedProjects: string[];
  reason?: string;
}

function defaultIsPreferencesFeatureEnabled(): boolean {
  const envDefaults: MemoryFeatureFlagValues = {};
  for (const flag of MEMORY_FEATURE_FLAGS) {
    const raw = process.env[memoryFeatureFlagEnvKey(flag)];
    if (raw != null) envDefaults[flag] = raw === 'true' || raw === '1';
  }
  return resolveEffectiveMemoryFeatureFlags({
    runtimeConfigOverride: getRuntimeMemoryFeatureFlagValues(),
    persistedConfig: getPersistedMemoryFeatureFlagValues(),
    environmentStartupDefault: envDefaults,
    readFailed: Boolean(getMemoryFeatureConfigStoreDiagnostics().lastLoadIssue),
  })[MEMORY_FEATURE_FLAGS_BY_NAME.preferences];
}

async function defaultResolveBoundServerId(): Promise<string | undefined> {
  try {
    const id = (await loadCredentials())?.serverId?.trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

const MALFORMED_BLOCK_REASON = 'malformed project preferences marker block; refusing to overwrite manual identity content';
const BUDGET_EXCEEDED_REASON = 'preference exceeds project identity budget';

function isItemRetained(keptItems: readonly string[], candidate: string): boolean {
  const targetNorm = normalizePreferenceTextForCompare(candidate);
  if (!targetNorm) return false;
  return keptItems.some((item) => normalizePreferenceTextForCompare(item) === targetNorm);
}

const writeChains = new Map<string, Promise<void>>();
let migrationInFlight: Promise<LegacyPreferenceMigrationResult> | null = null;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function runSerializedForProject<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeChains.get(lockKey) ?? Promise.resolve();
  let release: () => void = () => {};
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(fn).finally(() => {
    release();
    if (writeChains.get(lockKey) === next) {
      writeChains.delete(lockKey);
    }
  });
  writeChains.set(lockKey, next);
  return chained;
}

export function resolveEffectiveProjectPreferenceScopeKey(input: {
  projectKey: string;
  serverId?: string;
  isSharedHost?: boolean;
}): { scopeKey: string; localOverride: boolean } {
  const baseKey = (input.projectKey ?? '').trim();
  if (!baseKey) return { scopeKey: '', localOverride: false };
  if (input.isSharedHost && isCanonicalProjectIdentityKey(baseKey)) {
    const serverId = (input.serverId ?? '').trim();
    if (!serverId) return { scopeKey: '', localOverride: true };
    const overrideKey = sessionIdentityLocalProjectOverrideKey(serverId, baseKey);
    if (overrideKey) return { scopeKey: overrideKey, localOverride: true };
    return { scopeKey: '', localOverride: true };
  }
  return { scopeKey: baseKey, localOverride: false };
}

async function resolveScopeKeyWithBoundServer(
  projectKey: string,
  input: { serverId?: string; isSharedHost?: boolean },
  deps: PreferenceIdentityBridgeDeps,
): Promise<{ scopeKey: string; localOverride: boolean }> {
  const isSharedHost = input.isSharedHost ?? isDaemonHostConfirmedShared();
  const explicitServerId = input.serverId?.trim();
  const resolvedServerId = explicitServerId || (
    isSharedHost && isCanonicalProjectIdentityKey(projectKey)
      ? (await (deps.resolveBoundServerId ?? defaultResolveBoundServerId)())?.trim()
      : undefined
  );
  return resolveEffectiveProjectPreferenceScopeKey({
    projectKey,
    serverId: resolvedServerId,
    isSharedHost,
  });
}

function defaultListObservations(): Promise<ContextObservationRow[]> {
  return getContextStoreClient().run<ContextObservationRow[]>(
    'listContextObservations',
    [{
      scope: PREFERENCE_INGEST_SCOPE,
      class: PREFERENCE_INGEST_OBSERVATION_CLASS,
      state: PREFERENCE_INGEST_OBSERVATION_STATE,
    }],
  );
}

function defaultListNamespaces(): Promise<ContextNamespaceRow[]> {
  return getContextStoreClient().run<ContextNamespaceRow[]>('listContextNamespaces', []);
}

async function defaultArchiveObservation(obs: ContextObservationRow, now: number): Promise<boolean> {
  const archivedInput: ContextObservationInput = {
    id: obs.id,
    namespaceId: obs.namespaceId,
    scope: obs.scope,
    class: obs.class,
    origin: obs.origin,
    fingerprint: obs.fingerprint,
    content: obs.content,
    textHash: obs.textHash,
    sourceEventIds: obs.sourceEventIds,
    projectionId: obs.projectionId ?? undefined,
    state: 'archived',
    confidence: obs.confidence ?? undefined,
    now,
  };
  await getContextStoreClient().run<ContextObservationRow>('writeContextObservation', [archivedInput]);
  return true;
}

function observationText(obs: ContextObservationRow): string {
  return typeof obs.content?.text === 'string' ? obs.content.text.trim() : '';
}

function defaultRefreshProjectIdentities(): Promise<unknown> {
  return import('./session-identity-sync.js')
    .then(({ syncSessionIdentities }) => syncSessionIdentities())
    .catch(() => {});
}

function resolveSessionProjectKey(session: SessionRecord): string {
  return sessionIdentityProjectKey({
    contextNamespace: session.contextNamespace,
    project: session.projectName,
  });
}

/**
 * Resolve the owning `projectKey` for a legacy SQLite preference row:
 *   1. Explicit `content.projectId` / `namespace.projectId`
 *   2. Exact `content.sourceSessionName` match in live/stored sessions -> `sessionIdentityProjectKey`
 *   3. `content.sourceProjectName` match in live/stored sessions -> prefer canonical repo key
 *   4. Non-empty `content.sourceProjectName` fallback
 * Returns `undefined` for ownerless orphan rows so they never leak into unrelated projects.
 */
export function resolveLegacyPreferenceProjectKey(
  obs: ContextObservationRow,
  namespacesById: ReadonlyMap<string, ContextNamespaceRow>,
  sessions: readonly SessionRecord[],
): string | undefined {
  const contentPid = typeof obs.content?.projectId === 'string' ? obs.content.projectId.trim() : '';
  if (contentPid) return contentPid;

  const nsPid = namespacesById.get(obs.namespaceId)?.projectId?.trim();
  if (nsPid) return nsPid;

  const sourceSessionName = typeof obs.content?.sourceSessionName === 'string'
    ? obs.content.sourceSessionName.trim()
    : '';
  const sourceProjectName = typeof obs.content?.sourceProjectName === 'string'
    ? obs.content.sourceProjectName.trim()
    : '';

  if (sourceSessionName) {
    const matched = sessions.find((s) => s.name === sourceSessionName);
    if (matched) {
      const key = resolveSessionProjectKey(matched);
      if (key) return key;
    }
  }

  if (sourceProjectName) {
    const matchingSessions = sessions.filter((s) => s.projectName === sourceProjectName);
    const canonical = matchingSessions
      .map(resolveSessionProjectKey)
      .find((k) => Boolean(k) && isCanonicalProjectIdentityKey(k));
    if (canonical) return canonical;
    const firstKey = matchingSessions.map(resolveSessionProjectKey).find(Boolean);
    if (firstKey) return firstKey;
    return sourceProjectName;
  }

  return undefined;
}

async function mutateProjectPreferencesBlockCas(
  scopeKey: string,
  localOverride: boolean,
  projectKey: string,
  deps: PreferenceIdentityBridgeDeps,
  transform: (profile: SessionIdentityProfile | null, currentContent: string) => {
    nextContent: string;
    changed: boolean;
    meta: PreferenceIdentitySyncMeta;
  },
): Promise<PreferenceIdentitySyncMeta> {
  const identityGet = deps.identityGet ?? getSessionIdentityProfile;
  const identitySet = deps.identitySet ?? setSessionIdentityProfile;
  const options = deps.identityOptions ?? {};

  for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
    const readRes = await identityGet(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey, options);
    if (readRes.status !== 'ok') {
      return {
        synced: false,
        action: 'error',
        deduplicated: false,
        coveredByProjectIdentity: false,
        totalPreferences: 0,
        localOverride,
        reason: readRes.message || readRes.reason,
      };
    }

    const profile = readRes.profile;
    const currentContent = profile?.content ?? '';
    const decision = transform(profile, currentContent);

    if (!decision.changed) {
      return {
        ...decision.meta,
        localOverride,
        ...(profile ? { revision: profile.revision } : {}),
      };
    }

    if (!decision.nextContent.trim()) {
      const identityClear = deps.identityClear ?? clearSessionIdentityProfile;
      const clearRes = await identityClear(
        SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey,
        profile?.revision ?? null,
        options,
        profile?.contentHash ?? null,
        { internalManagedBlock: SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES },
      );
      if (clearRes.status === 'ok') {
        const refresh = deps.refreshProjectIdentities ?? defaultRefreshProjectIdentities;
        await Promise.resolve(refresh(projectKey)).catch(() => {});
        return {
          ...decision.meta,
          synced: true,
          localOverride,
        };
      }
      if (clearRes.reason === MCP_ERROR_REASONS.REVISION_CONFLICT && attempt < MAX_CAS_ATTEMPTS) {
        continue;
      }
      return {
        ...decision.meta,
        synced: false,
        action: 'error',
        localOverride,
        reason: clearRes.message || clearRes.reason,
      };
    }

    const writeRes = await identitySet({
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey,
      content: decision.nextContent,
      expectedRevision: profile?.revision ?? null,
      expectedContentHash: profile?.contentHash ?? null,
      internalManagedBlock: SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES,
    }, options);

    if (writeRes.status === 'ok') {
      const refresh = deps.refreshProjectIdentities ?? defaultRefreshProjectIdentities;
      await Promise.resolve(refresh(projectKey)).catch(() => {});
      return {
        ...decision.meta,
        synced: true,
        localOverride,
        revision: writeRes.profile.revision,
      };
    }

    if (writeRes.reason === MCP_ERROR_REASONS.REVISION_CONFLICT && attempt < MAX_CAS_ATTEMPTS) {
      continue;
    }

    return {
      ...decision.meta,
      synced: false,
      action: 'error',
      localOverride,
      reason: writeRes.message || writeRes.reason,
    };
  }

  return {
    synced: false,
    action: 'error',
    deduplicated: false,
    coveredByProjectIdentity: false,
    totalPreferences: 0,
    localOverride,
    reason: MCP_ERROR_REASONS.REVISION_CONFLICT,
  };
}

/**
 * Thin wrapper: validate, deduplicate/merge, and append a project-scoped
 * preference directly into the current project's `project` session identity
 * marker block (`localOverride` on confirmed shared hosts).
 * Never writes to `SESSION_IDENTITY_SCOPES.USER` or legacy SQLite preference rows.
 */
export async function appendPreferenceToProjectIdentity(input: {
  projectKey: string;
  text: string;
  serverId?: string;
  isSharedHost?: boolean;
  deps?: PreferenceIdentityBridgeDeps;
}): Promise<AppendPreferenceResult> {
  const deps = input.deps ?? {};
  const cleaned = normalizePreferenceItemText(input.text);
  if (!cleaned) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'text is required',
    };
  }
  if (utf8Bytes(cleaned) > MEMORY_MCP_CAPS.PREFERENCE_MAX_BYTES) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.WRITE_QUOTA_EXCEEDED,
      message: 'preference exceeds MCP write caps',
    };
  }

  const projectKey = (input.projectKey ?? '').trim();
  const { scopeKey, localOverride } = await resolveScopeKeyWithBoundServer(projectKey, input, deps);

  if (!scopeKey) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: localOverride
        ? 'shared host bound serverId unavailable; refusing to write fallback local override key'
        : 'project scope is required to save a project preference; for global cross-project rules use session_identity_set(identityScope="user", content=...) with deduplicated, conflict-resolved overwrite preserving core semantics (no append; do not over-compress)',
    };
  }

  return runSerializedForProject(scopeKey, async () => {
    const meta = await mutateProjectPreferencesBlockCas(
      scopeKey,
      localOverride,
      projectKey,
      deps,
      (_profile, currentContent) => {
        const parsed = extractProjectPreferencesBlock(currentContent);
        if (parsed.malformed) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'error',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: 0,
              localOverride,
              reason: MALFORMED_BLOCK_REASON,
            },
          };
        }
        const merged = mergePreferenceIntoList(parsed.items, cleaned, {
          manualContent: parsed.manualContent,
        });
        const upserted = upsertProjectPreferencesBlock(currentContent, merged.items);
        if (upserted.malformed) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'error',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: 0,
              localOverride,
              reason: MALFORMED_BLOCK_REASON,
            },
          };
        }
        const retained = merged.action === 'covered_by_identity' || isItemRetained(upserted.keptItems, cleaned);
        if (upserted.skippedBudget || !retained) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'skipped_budget',
              deduplicated: merged.deduplicated,
              coveredByProjectIdentity: merged.action === 'covered_by_identity',
              totalPreferences: upserted.keptItems.length,
              localOverride,
              droppedCount: upserted.droppedCount,
              reason: BUDGET_EXCEEDED_REASON,
              ...(merged.replacedText ? { replacedText: merged.replacedText } : {}),
            },
          };
        }
        return {
          nextContent: upserted.content,
          changed: upserted.changed,
          meta: {
            synced: true,
            action: merged.action,
            deduplicated: merged.deduplicated,
            coveredByProjectIdentity: merged.action === 'covered_by_identity',
            totalPreferences: upserted.keptItems.length,
            localOverride,
            ...(upserted.droppedCount > 0 ? { droppedCount: upserted.droppedCount } : {}),
            ...(merged.replacedText ? { replacedText: merged.replacedText } : {}),
          },
        };
      },
    );

    if (meta.action === 'skipped_budget') {
      return {
        status: 'error',
        reason: MCP_ERROR_REASONS.WRITE_QUOTA_EXCEEDED,
        message: meta.reason || BUDGET_EXCEEDED_REASON,
      };
    }
    if (meta.action === 'error' || meta.action === 'skipped_no_project') {
      return {
        status: 'error',
        reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
        message: meta.reason || 'failed to save preference into project identity',
      };
    }

    const fingerprint = computeMemoryFingerprint({
      kind: 'preference',
      content: cleaned,
      scopeKey: `${PREFERENCE_INGEST_SCOPE}:${projectKey}`,
    });

    return {
      status: 'ok',
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      projectKey,
      id: syntheticIdentityPreferenceId(projectKey, cleaned),
      fingerprint,
      state: PREFERENCE_INGEST_OBSERVATION_STATE,
      action: meta.action,
      deduplicated: meta.deduplicated,
      coveredByProjectIdentity: meta.coveredByProjectIdentity,
      totalPreferences: meta.totalPreferences,
      localOverride: meta.localOverride,
      ...(meta.droppedCount ? { droppedCount: meta.droppedCount } : {}),
      ...(meta.replacedText ? { replacedText: meta.replacedText } : {}),
      ...(meta.revision !== undefined ? { revision: meta.revision } : {}),
    };
  });
}

/**
 * One-time idempotent migration from legacy SQLite `preference` observations
 * into each owning project's `project` session identity marker block.
 * Marks `legacy_preferences_migrated_v1 = '1'` in `session_identity_meta` only
 * after every project group succeeds (partial failure leaves failed projects'
 * rows active for safe retry on next boot/trigger).
 */
export async function migrateLegacyPreferencesToProjectIdentitiesOnce(input: {
  serverId?: string;
  isSharedHost?: boolean;
  deps?: PreferenceIdentityBridgeDeps;
  now?: number;
} = {}): Promise<LegacyPreferenceMigrationResult> {
  const deps = input.deps ?? {};
  const isFeatureEnabled = deps.isFeatureEnabled ?? defaultIsPreferencesFeatureEnabled;
  if (!isFeatureEnabled()) {
    return {
      status: 'disabled',
      migratedProjects: 0,
      migratedRows: 0,
      archivedRows: 0,
      orphanRows: 0,
      failedProjects: [],
    };
  }
  const getMeta = deps.getMeta ?? getSessionIdentityMeta;
  const setMeta = deps.setMeta ?? setSessionIdentityMeta;
  const listObs = deps.listObservations ?? defaultListObservations;
  const listNs = deps.listNamespaces ?? defaultListNamespaces;
  const getSessions = deps.listSessions ?? listSessions;
  const archiveObs = deps.archiveObservation ?? defaultArchiveObservation;
  const resolveServerId = deps.resolveBoundServerId ?? defaultResolveBoundServerId;
  const now = input.now ?? Date.now();

  try {
    const done = await getMeta(LEGACY_PREFERENCES_MIGRATED_META_KEY);
    if (done === '1') {
      return {
        status: 'already_migrated',
        migratedProjects: 0,
        migratedRows: 0,
        archivedRows: 0,
        orphanRows: 0,
        failedProjects: [],
      };
    }

    const isSharedHost = input.isSharedHost ?? isDaemonHostConfirmedShared();
    const resolvedServerId = input.serverId?.trim() || (await resolveServerId())?.trim() || undefined;
    if (isSharedHost && !resolvedServerId) {
      return {
        status: 'deferred',
        migratedProjects: 0,
        migratedRows: 0,
        archivedRows: 0,
        orphanRows: 0,
        failedProjects: [],
        reason: 'shared host bound serverId unavailable; deferring legacy preference migration',
      };
    }

    const [rows, namespaces] = await Promise.all([
      listObs(),
      listNs(),
    ]);

    const activeRows = rows
      .filter((row) => row.state === PREFERENCE_INGEST_OBSERVATION_STATE && Boolean(observationText(row)))
      .sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0) || a.id.localeCompare(b.id));

    if (activeRows.length === 0) {
      await setMeta(LEGACY_PREFERENCES_MIGRATED_META_KEY, '1');
      return {
        status: 'migrated',
        migratedProjects: 0,
        migratedRows: 0,
        archivedRows: 0,
        orphanRows: 0,
        failedProjects: [],
      };
    }

    const nsMap = new Map(namespaces.map((ns) => [ns.id, ns]));
    const sessions = getSessions();

    const byProject = new Map<string, ContextObservationRow[]>();
    let orphanRows = 0;

    for (const obs of activeRows) {
      const projectKey = resolveLegacyPreferenceProjectKey(obs, nsMap, sessions);
      if (!projectKey) {
        orphanRows += 1;
        logger.warn({ observationId: obs.id }, 'skipping ownerless legacy preference row during project identity migration');
        continue;
      }
      const list = byProject.get(projectKey) ?? [];
      list.push(obs);
      byProject.set(projectKey, list);
    }

    let migratedProjects = 0;
    let migratedRows = 0;
    let archivedRows = 0;
    const failedProjects: string[] = [];

    for (const [projectKey, group] of byProject.entries()) {
      const { scopeKey, localOverride } = resolveEffectiveProjectPreferenceScopeKey({
        projectKey,
        serverId: resolvedServerId,
        isSharedHost,
      });
      if (!scopeKey) {
        failedProjects.push(projectKey);
        continue;
      }

      const outcome = await runSerializedForProject(scopeKey, async () => {
        const meta = await mutateProjectPreferencesBlockCas(
          scopeKey,
          localOverride,
          projectKey,
          deps,
          (_profile, currentContent) => {
            const parsed = extractProjectPreferencesBlock(currentContent);
            if (parsed.malformed) {
              return {
                nextContent: currentContent,
                changed: false,
                meta: {
                  synced: false,
                  action: 'error',
                  deduplicated: false,
                  coveredByProjectIdentity: false,
                  totalPreferences: 0,
                  localOverride,
                  reason: MALFORMED_BLOCK_REASON,
                },
              };
            }
            // Replay legacy rows (oldest -> newest) as LOW-PRIORITY seed, then merge
            // existing live project-identity items LAST so newer live preferences always win.
            let items: string[] = [];
            for (const obs of group) {
              const cleaned = normalizePreferenceItemText(observationText(obs));
              if (!cleaned) continue;
              items = mergePreferenceIntoList(items, cleaned, {
                manualContent: parsed.manualContent,
              }).items;
            }
            let liveChangedSeed = false;
            for (const liveItem of parsed.items) {
              const merged = mergePreferenceIntoList(items, liveItem, {
                manualContent: parsed.manualContent,
              });
              items = merged.items;
              if (merged.action !== 'unchanged') liveChangedSeed = true;
            }
            const upserted = upsertProjectPreferencesBlock(currentContent, items);
            if (upserted.malformed) {
              return {
                nextContent: currentContent,
                changed: false,
                meta: {
                  synced: false,
                  action: 'error',
                  deduplicated: false,
                  coveredByProjectIdentity: false,
                  totalPreferences: 0,
                  localOverride,
                  reason: MALFORMED_BLOCK_REASON,
                },
              };
            }
            if (upserted.skippedBudget) {
              return {
                nextContent: currentContent,
                changed: false,
                meta: {
                  synced: false,
                  action: 'skipped_budget',
                  deduplicated: false,
                  coveredByProjectIdentity: false,
                  totalPreferences: upserted.keptItems.length,
                  localOverride,
                  droppedCount: upserted.droppedCount,
                  reason: BUDGET_EXCEEDED_REASON,
                },
              };
            }
            return {
              nextContent: upserted.content,
              changed: upserted.changed,
              meta: {
                synced: true,
                action: upserted.changed ? (liveChangedSeed ? 'merged' : 'added') : 'unchanged',
                deduplicated: !upserted.changed,
                coveredByProjectIdentity: false,
                totalPreferences: upserted.keptItems.length,
                localOverride,
                ...(upserted.droppedCount > 0 ? { droppedCount: upserted.droppedCount } : {}),
              },
            };
          },
        );

        if (meta.action === 'error' || meta.action === 'skipped_budget') {
          return { ok: false, archived: 0 };
        }

        // Archive oldest-first and STOP IMMEDIATELY on first failure so a failed
        // older row can never survive alone after a newer row is archived.
        let archived = 0;
        let archiveOk = true;
        for (const obs of group) {
          try {
            await archiveObs(obs, now);
            archived += 1;
          } catch (err) {
            archiveOk = false;
            logger.warn({ err, observationId: obs.id, projectKey }, 'failed to archive migrated legacy preference row; stopping group archive to preserve newer rows');
            break;
          }
        }
        return { ok: archiveOk, archived };
      });

      if (!outcome.ok) {
        failedProjects.push(projectKey);
        continue;
      }
      migratedProjects += 1;
      migratedRows += group.length;
      archivedRows += outcome.archived;
    }

    if (failedProjects.length === 0) {
      await setMeta(LEGACY_PREFERENCES_MIGRATED_META_KEY, '1');
      logger.info({ migratedProjects, migratedRows, archivedRows, orphanRows }, 'completed one-time legacy preference migration to project identities');
      return {
        status: 'migrated',
        migratedProjects,
        migratedRows,
        archivedRows,
        orphanRows,
        failedProjects: [],
      };
    }

    logger.warn({ failedProjects, migratedProjects, migratedRows, archivedRows, orphanRows }, 'legacy preference migration partially failed; will retry');
    return {
      status: 'partial_failure',
      migratedProjects,
      migratedRows,
      archivedRows,
      orphanRows,
      failedProjects,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn({ err }, 'legacy preference migration failed; will retry');
    return {
      status: 'error',
      migratedProjects: 0,
      migratedRows: 0,
      archivedRows: 0,
      orphanRows: 0,
      failedProjects: [],
      reason,
    };
  }
}

export function ensureLegacyPreferencesMigratedInBackground(input: {
  serverId?: string;
  isSharedHost?: boolean;
  deps?: PreferenceIdentityBridgeDeps;
} = {}): Promise<LegacyPreferenceMigrationResult> {
  if (migrationInFlight) return migrationInFlight;
  const run = migrateLegacyPreferencesToProjectIdentitiesOnce(input).finally(() => {
    if (migrationInFlight === run) {
      migrationInFlight = null;
    }
  });
  migrationInFlight = run;
  return run;
}

export function resetLegacyPreferenceMigrationStateForTests(): void {
  migrationInFlight = null;
}

export async function listProjectIdentityPreferencesForManagement(input: {
  userId: string;
  projectKey?: string;
  serverId?: string;
  isSharedHost?: boolean;
  deps?: PreferenceIdentityBridgeDeps;
}): Promise<{ records: SyncedPreferenceRecord[]; projectKey?: string; localOverride: boolean }> {
  const deps = input.deps ?? {};
  const projectKey = (input.projectKey ?? '').trim();
  if (!projectKey) {
    return { records: [], localOverride: false };
  }

  const { scopeKey, localOverride } = await resolveScopeKeyWithBoundServer(projectKey, input, deps);
  if (!scopeKey) {
    return { records: [], projectKey, localOverride };
  }
  const identityGet = deps.identityGet ?? getSessionIdentityProfile;
  const readRes = await identityGet(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey, deps.identityOptions ?? {});
  if (readRes.status !== 'ok') {
    throw new Error(readRes.message || readRes.reason);
  }
  const profile = readRes.profile;
  const parsed = extractProjectPreferencesBlock(profile?.content);
  const ts = profile?.updatedAt ?? Date.now();
  const fpScope = `${PREFERENCE_INGEST_SCOPE}:${projectKey}`;

  const records: SyncedPreferenceRecord[] = parsed.items.map((text) => ({
    id: syntheticIdentityPreferenceId(projectKey, text),
    userId: input.userId,
    ownerUserId: input.userId,
    createdByUserId: input.userId,
    updatedByUserId: input.userId,
    projectId: projectKey,
    text,
    fingerprint: computeMemoryFingerprint({ kind: 'preference', content: text, scopeKey: fpScope }),
    origin: PREFERENCE_INGEST_ORIGIN,
    state: PREFERENCE_INGEST_OBSERVATION_STATE,
    createdAt: ts,
    updatedAt: ts,
    source: 'project_identity',
  }));

  return { records, projectKey, localOverride };
}

export async function updateProjectIdentityPreferenceForManagement(input: {
  id: string;
  text: string;
  projectKey?: string;
  serverId?: string;
  isSharedHost?: boolean;
  deps?: PreferenceIdentityBridgeDeps;
}): Promise<{ status: 'ok'; id: string; identitySync: PreferenceIdentitySyncMeta } | { status: 'not_found' | 'invalid' | 'error'; reason?: string }> {
  const deps = input.deps ?? {};
  const nextText = normalizePreferenceItemText(input.text);
  if (!nextText) return { status: 'invalid', reason: 'text is required' };
  if (utf8Bytes(nextText) > MEMORY_MCP_CAPS.PREFERENCE_MAX_BYTES) {
    return { status: 'invalid', reason: 'preference exceeds MCP write caps' };
  }
  if (!isSyntheticIdentityPreferenceId(input.id)) {
    return { status: 'not_found' };
  }

  const projectKey = (input.projectKey ?? '').trim();
  const { scopeKey, localOverride } = await resolveScopeKeyWithBoundServer(projectKey, input, deps);
  if (!scopeKey) return localOverride ? { status: 'error', reason: 'shared host bound serverId unavailable' } : { status: 'not_found' };

  return runSerializedForProject(scopeKey, async () => {
    let matched = false;
    const meta = await mutateProjectPreferencesBlockCas(
      scopeKey,
      localOverride,
      projectKey,
      deps,
      (_profile, currentContent) => {
        const parsed = extractProjectPreferencesBlock(currentContent);
        if (parsed.malformed) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'error',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: 0,
              localOverride,
              reason: MALFORMED_BLOCK_REASON,
            },
          };
        }
        if (!parsed.hasBlock) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'unchanged',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: 0,
              localOverride,
            },
          };
        }

        const idx = parsed.items.findIndex((item) => syntheticIdentityPreferenceId(projectKey, item) === input.id);
        matched = idx !== -1;
        if (idx === -1) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'unchanged',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: parsed.items.length,
              localOverride,
            },
          };
        }

        const replacedText = parsed.items[idx];
        const remaining = parsed.items.filter((_item, i) => i !== idx);
        const merged = mergePreferenceIntoList(remaining, nextText, {
          manualContent: parsed.manualContent,
        });
        const upserted = upsertProjectPreferencesBlock(currentContent, merged.items);
        if (upserted.malformed) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'error',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: parsed.items.length,
              localOverride,
              reason: MALFORMED_BLOCK_REASON,
            },
          };
        }
        const retained = merged.action === 'covered_by_identity' || isItemRetained(upserted.keptItems, nextText);
        if (upserted.skippedBudget || !retained) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'skipped_budget',
              deduplicated: merged.deduplicated,
              coveredByProjectIdentity: merged.action === 'covered_by_identity',
              totalPreferences: upserted.keptItems.length,
              localOverride,
              droppedCount: upserted.droppedCount,
              reason: BUDGET_EXCEEDED_REASON,
              ...(replacedText ? { replacedText } : {}),
            },
          };
        }
        return {
          nextContent: upserted.content,
          changed: upserted.changed,
          meta: {
            synced: true,
            action: merged.action === 'added' ? 'updated' : merged.action,
            deduplicated: merged.deduplicated,
            coveredByProjectIdentity: merged.action === 'covered_by_identity',
            totalPreferences: upserted.keptItems.length,
            localOverride,
            ...(replacedText ? { replacedText } : {}),
          },
        };
      },
    );

    if (meta.action === 'error' || meta.action === 'skipped_budget') {
      return { status: 'error', reason: meta.reason || BUDGET_EXCEEDED_REASON };
    }
    if (!matched) return { status: 'not_found' };
    return { status: 'ok', id: syntheticIdentityPreferenceId(projectKey, nextText), identitySync: meta };
  });
}

export async function deleteProjectIdentityPreferenceForManagement(input: {
  id: string;
  projectKey?: string;
  serverId?: string;
  isSharedHost?: boolean;
  deps?: PreferenceIdentityBridgeDeps;
}): Promise<{ status: 'ok'; deleted: boolean; identitySync: PreferenceIdentitySyncMeta } | { status: 'not_found' | 'error'; reason?: string }> {
  const deps = input.deps ?? {};
  if (!isSyntheticIdentityPreferenceId(input.id)) {
    return { status: 'not_found' };
  }

  const projectKey = (input.projectKey ?? '').trim();
  const { scopeKey, localOverride } = await resolveScopeKeyWithBoundServer(projectKey, input, deps);
  if (!scopeKey) return localOverride ? { status: 'error', reason: 'shared host bound serverId unavailable' } : { status: 'not_found' };

  return runSerializedForProject(scopeKey, async () => {
    let removedMatched = false;
    const meta = await mutateProjectPreferencesBlockCas(
      scopeKey,
      localOverride,
      projectKey,
      deps,
      (_profile, currentContent) => {
        const parsed = extractProjectPreferencesBlock(currentContent);
        if (parsed.malformed) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'error',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: 0,
              localOverride,
              reason: MALFORMED_BLOCK_REASON,
            },
          };
        }
        if (!parsed.hasBlock) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'unchanged',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: 0,
              localOverride,
            },
          };
        }

        const removed = removePreferenceFromList(
          parsed.items,
          (item) => syntheticIdentityPreferenceId(projectKey, item) === input.id,
        );
        removedMatched = removed.removed;
        if (!removed.removed) {
          return {
            nextContent: currentContent,
            changed: false,
            meta: {
              synced: false,
              action: 'unchanged',
              deduplicated: false,
              coveredByProjectIdentity: false,
              totalPreferences: parsed.items.length,
              localOverride,
            },
          };
        }

        const upserted = upsertProjectPreferencesBlock(currentContent, removed.items);
        return {
          nextContent: upserted.content,
          changed: upserted.changed,
          meta: {
            synced: true,
            action: 'updated',
            deduplicated: false,
            coveredByProjectIdentity: false,
            totalPreferences: upserted.keptItems.length,
            localOverride,
            ...(removed.removedText ? { replacedText: removed.removedText } : {}),
          },
        };
      },
    );

    if (meta.action === 'error') return { status: 'error', reason: meta.reason };
    if (!removedMatched) return { status: 'not_found' };
    return { status: 'ok', deleted: true, identitySync: meta };
  });
}
