/**
 * Idempotent daemon-side department provisioning orchestrator for `org_units_manage`
 * (`action="provision_department"`).
 *
 * Stages:
 *   1. `unit_created`: reuse existing `unitId` OR deterministically create/reuse via `idempotencyKey`.
 *   2. `session_started`: allocate collision-free project slug + default workspace dir, detect an
 *      available logged-in `agentType` if omitted, and launch the department main session (skipped
 *      if the unit already has a live head session on this server or `spawnMainSession === false`).
 *   3. `head_bound`: persist `headServerId`/`headSessionKey` and upsert unit `session` binding.
 *   4. `council_applied` (optional): apply `councilTemplateId` on the department head session.
 *
 * Concurrency: serialized per `unitId` (and per `idempotencyKey` before `unitId` is known) so
 * simultaneous CEO MCP calls and UI on-demand launches never double-spawn the same department.
 */

import { createHash } from 'node:crypto';
import { isSubSessionRecord } from '../../shared/agent-types.js';
import {
  ADVISORY_COUNCIL_AUTO_TEMPLATE,
  resolveDefaultOrgUnitCouncilTemplateId,
} from '../../shared/advisory-council.js';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_ERRORS,
  allocateOrgUnitProjectSlug,
  normalizeOrgUnitName,
  orgUnitIdempotencyKeyError,
  type OrgUnitKind,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { buildDefaultProjectDir, sanitizeProjectName } from '../../shared/sanitize-project-name.js';
import { expandTilde } from '../util/expand-tilde.js';
import { SESSION_CREATE_ERROR, type SessionCreateResult } from '../../shared/session-mcp-control.js';
import { sessionIdentitySessionKey } from '../../shared/session-identity.js';
import { getSession, listSessions, type SessionRecord } from '../store/session-store.js';
import { invokeOrgUnitsManage, type OrgUnitsClientOptions } from './org-units-mcp.js';

export type ProvisionDepartmentStage =
  | 'unit_created'
  | 'session_started'
  | 'head_bound'
  | 'council_applied'
  | 'ready';

function resolveRequestedCouncilTemplateId(
  rawTemplateId: string | undefined,
  unit: Pick<OrgUnitRecord, 'kind' | 'name' | 'identityContent'>,
): string | null {
  const trimmed = typeof rawTemplateId === 'string' ? rawTemplateId.trim() : '';
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === ADVISORY_COUNCIL_AUTO_TEMPLATE) {
    return resolveDefaultOrgUnitCouncilTemplateId({
      kind: unit.kind,
      name: unit.name,
      identityContent: unit.identityContent,
    });
  }
  return trimmed;
}

export interface ProvisionDepartmentInput {
  unitId?: string;
  idempotencyKey?: string;
  parentId?: string | null;
  kind?: OrgUnitKind;
  name?: string;
  icon?: string | null;
  sortOrder?: number;
  identityContent?: string;
  headServerId?: string | null;
  headSessionKey?: string | null;
  spawnMainSession?: boolean;
  project?: string;
  dir?: string;
  agentType?: string;
  model?: string;
  effort?: string;
  label?: string | null;
  councilTemplateId?: string;
}

export type ProvisionDepartmentResult =
  | {
      ok: true;
      stage: ProvisionDepartmentStage;
      unitId: string;
      idempotencyKey?: string;
      reusedUnit?: boolean;
      reusedSession?: boolean;
      sessionName?: string;
      project?: string;
      dir?: string;
      agentType?: string;
      bound?: boolean;
      councilApplied?: boolean;
      recommendedCapabilities?: readonly unknown[];
      unit?: OrgUnitRecord;
    }
  | {
      ok: false;
      error: string;
      message: string;
      failedStage: ProvisionDepartmentStage;
      unitId?: string;
      idempotencyKey?: string;
      sessionName?: string;
      bound?: boolean;
    };

export interface ProvisionDepartmentDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  listSessions?: () => SessionRecord[];
  orgUnitsClientOptions?: OrgUnitsClientOptions;
  invokeOrgUnits?: (rawArgs: unknown, options?: OrgUnitsClientOptions) => Promise<Record<string, unknown>>;
  resolveServerId?: () => Promise<string>;
  detectDefaultAgentType?: (caller: SessionRecord) => Promise<string | null>;
  createMainSession?: (input: {
    callerName: string;
    project: string;
    dir: string;
    agentType: string;
    model?: string;
    effort?: string;
    label?: string | null;
  }) => Promise<SessionCreateResult>;
  applyCouncilTemplate?: (
    targetSessionName: string,
    templateId: string,
  ) => Promise<{ ok: boolean; message?: string }>;
  /** Optional integration seam for department capability recommendations (e.g. OPC capability packs). */
  recommendCapabilities?: (unit: OrgUnitRecord) => readonly unknown[];
}

interface PendingProvisionSession {
  project: string;
  dir: string;
  expectedSessionName: string;
  preExistingNames: ReadonlySet<string>;
  observedSessionName?: string;
}

const provisionLocks = new Map<string, Promise<void>>();
// Tracks planned/launched sessions BEFORE invoking createMainSession so thrown errors,
// timeouts, or Stage 3 failures recover ONLY a newly landed session owned by this unit.
const pendingSessionsByUnit = new Map<string, PendingProvisionSession>();
// Tracks active reservations (`sessionName -> unitId` and `project -> unitId`) synchronously
// so concurrent provisions for distinct units never share the same target session/project name.
const reservedSessionsByUnit = new Map<string, string>();
const reservedProjectsByUnit = new Map<string, string>();

async function withProvisionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = provisionLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  provisionLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (provisionLocks.get(key) === chained) {
      provisionLocks.delete(key);
    }
  }
}

export function __resetOrgUnitProvisionLocksForTests(): void {
  provisionLocks.clear();
  pendingSessionsByUnit.clear();
  reservedSessionsByUnit.clear();
  reservedProjectsByUnit.clear();
}

function clearPendingAndReservation(unitId: string): void {
  const pending = pendingSessionsByUnit.get(unitId);
  if (pending) {
    if (reservedSessionsByUnit.get(pending.expectedSessionName) === unitId) {
      reservedSessionsByUnit.delete(pending.expectedSessionName);
    }
    if (pending.observedSessionName && reservedSessionsByUnit.get(pending.observedSessionName) === unitId) {
      reservedSessionsByUnit.delete(pending.observedSessionName);
    }
    if (reservedProjectsByUnit.get(pending.project) === unitId) {
      reservedProjectsByUnit.delete(pending.project);
    }
    pendingSessionsByUnit.delete(unitId);
  }
}

function deriveDefaultProvisionIdempotencyKey(
  callerName: string,
  input: Pick<ProvisionDepartmentInput, 'parentId' | 'kind' | 'name'>,
): string {
  const cleanParent = input.parentId?.trim() ?? '';
  const cleanKind = input.kind ?? '';
  const cleanName = normalizeOrgUnitName(input.name ?? '');
  const hash = createHash('sha256')
    .update(`${callerName}\0${cleanParent}\0${cleanKind}\0${cleanName}`)
    .digest('hex')
    .slice(0, 24);
  return `dept_auto_${hash}`;
}

async function defaultResolveServerId(options?: OrgUnitsClientOptions): Promise<string> {
  if (options?.endpoint?.serverId) return options.endpoint.serverId;
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    return creds?.serverId ?? '';
  } catch {
    return '';
  }
}

async function defaultDetectAgentType(caller: SessionRecord): Promise<string | null> {
  try {
    const { probeExecutionPoolSdks } = await import('./sdk-execution-pool-probe.js');
    const probe = await probeExecutionPoolSdks({ callerSessionName: caller.name });
    const loggedIn = probe.sdks.find((s) => s.loggedIn);
    // Probe succeeded: an explicit empty / zero-logged-in result must fail with no_available_agent.
    return loggedIn?.provider ?? null;
  } catch {
    // Fall back to caller's active agent type only when the probe itself throws / is unavailable.
    return caller.agentType?.trim() || null;
  }
}

async function defaultCreateMainSession(input: {
  callerName: string;
  project: string;
  dir: string;
  agentType: string;
  model?: string;
  effort?: string;
  label?: string | null;
}): Promise<SessionCreateResult> {
  const { createMainSessionFromMcp } = await import('./command-handler.js');
  return createMainSessionFromMcp(input);
}

async function defaultApplyCouncilTemplate(
  targetSessionName: string,
  templateId: string,
): Promise<{ ok: boolean; message?: string }> {
  const { executeAdvisoryCouncilManage } = await import('./advisory-council-provision.js');
  const res = await executeAdvisoryCouncilManage(targetSessionName, {
    action: 'apply_template',
    templateId,
  });
  return res.ok ? { ok: true } : { ok: false, message: res.message };
}

function collectExistingProjectSlugs(sessions: readonly SessionRecord[], excludeUnitId?: string): Set<string> {
  const slugs = new Set<string>();
  for (const s of sessions) {
    if (s.projectName?.trim()) slugs.add(s.projectName.trim().toLowerCase());
  }
  for (const [proj, ownerUnitId] of reservedProjectsByUnit.entries()) {
    if (ownerUnitId !== excludeUnitId) slugs.add(proj.toLowerCase());
  }
  return slugs;
}

function isProjectOccupied(
  project: string,
  expectedSessionName: string,
  unitId: string,
  lookup: (name: string) => SessionRecord | null | undefined,
  listAll: () => SessionRecord[],
): boolean {
  const reservedSessionOwner = reservedSessionsByUnit.get(expectedSessionName);
  if (reservedSessionOwner && reservedSessionOwner !== unitId) return true;
  const reservedProjectOwner = reservedProjectsByUnit.get(project.toLowerCase());
  if (reservedProjectOwner && reservedProjectOwner !== unitId) return true;
  const byName = lookup(expectedSessionName);
  if (byName && byName.state !== 'stopped') return true;
  return listAll().some(
    (s) => !isSubSessionRecord(s)
      && s.state !== 'stopped'
      && s.projectName?.trim().toLowerCase() === project.toLowerCase(),
  );
}

// Explicit pre-launch rejections from `startMainSessionOnDaemon` that guarantee
// this attempt did NOT create a session and must NEVER recover any existing one.
const NON_RECOVERABLE_SESSION_START_ERRORS = new Set<string>([
  SESSION_CREATE_ERROR.DUPLICATE_ACTIVE_SESSION,
  SESSION_CREATE_ERROR.INVALID_REQUEST,
  SESSION_CREATE_ERROR.SCOPE_FORBIDDEN,
  SESSION_CREATE_ERROR.TEST_SESSION_BLOCKED,
  SESSION_CREATE_ERROR.UNSUPPORTED_AGENT_TYPE,
]);

function normalizeComparableDir(dir: string): string {
  return expandTilde(dir.trim());
}

function findNewlyLandedMainSession(
  unitId: string,
  pending: PendingProvisionSession,
  lookup: (name: string) => SessionRecord | null | undefined,
  listAll: () => SessionRecord[],
): SessionRecord | undefined {
  const normalizedPendingDir = normalizeComparableDir(pending.dir);
  const isOwnedOrNew = (s: SessionRecord): boolean => {
    if (isSubSessionRecord(s) || s.state === 'stopped') return false;
    const reservedOwner = reservedSessionsByUnit.get(s.name);
    if (reservedOwner && reservedOwner !== unitId) return false;
    if (pending.observedSessionName && s.name === pending.observedSessionName) {
      return !pending.preExistingNames.has(s.name);
    }
    if (pending.preExistingNames.has(s.name)) return false;
    return s.projectName === pending.project && normalizeComparableDir(s.projectDir) === normalizedPendingDir;
  };
  for (const candidateName of [pending.observedSessionName, pending.expectedSessionName]) {
    if (!candidateName) continue;
    const hit = lookup(candidateName);
    if (hit && isOwnedOrNew(hit)) return hit;
  }
  return listAll().find((s) => isOwnedOrNew(s));
}

export async function provisionDepartmentOnDaemon(
  callerName: string,
  input: ProvisionDepartmentInput,
  deps: ProvisionDepartmentDeps = {},
): Promise<ProvisionDepartmentResult> {
  const cleanCaller = callerName.trim();
  const lookup = deps.getSession ?? getSession;
  const caller = cleanCaller ? lookup(cleanCaller) : undefined;
  if (!caller || caller.state === 'stopped' || isSubSessionRecord(caller)) {
    return {
      ok: false,
      error: ORG_UNIT_ERRORS.FORBIDDEN,
      message: 'Only active main (Brain) sessions may provision departments',
      failedStage: 'unit_created',
    };
  }

  const spawnMainSession = input.spawnMainSession !== false;
  const hasManualHead = Boolean(
    (typeof input.headSessionKey === 'string' && input.headSessionKey.trim())
    || (typeof input.headServerId === 'string' && input.headServerId.trim()),
  );
  if (spawnMainSession && hasManualHead) {
    return {
      ok: false,
      error: ORG_UNIT_ERRORS.INVALID_REQUEST,
      message: 'Cannot specify manual headServerId/headSessionKey when spawnMainSession is enabled',
      failedStage: 'unit_created',
    };
  }

  const idemErr = orgUnitIdempotencyKeyError(input.idempotencyKey);
  if (idemErr) {
    return {
      ok: false,
      error: idemErr,
      message: 'Invalid idempotencyKey',
      failedStage: 'unit_created',
    };
  }

  const requestedUnitId = input.unitId?.trim() || undefined;
  if (!requestedUnitId && (!input.kind || !input.name?.trim())) {
    return {
      ok: false,
      error: ORG_UNIT_ERRORS.INVALID_REQUEST,
      message: 'Either unitId or (kind and name) is required for provision_department',
      failedStage: 'unit_created',
    };
  }

  const idempotencyKey = requestedUnitId
    ? input.idempotencyKey?.trim()
    : (input.idempotencyKey?.trim() || deriveDefaultProvisionIdempotencyKey(cleanCaller, input));
  const lockKey = requestedUnitId ? `unit:${requestedUnitId}` : `idem:${idempotencyKey}`;

  return withProvisionLock(lockKey, async () => {
    const invoke = deps.invokeOrgUnits ?? invokeOrgUnitsManage;
    const clientOpts = deps.orgUnitsClientOptions;
    const listAll = deps.listSessions ?? (() => listSessions());
    const serverId = await (deps.resolveServerId ?? (() => defaultResolveServerId(clientOpts)))();
    if (!serverId) {
      return {
        ok: false,
        error: ORG_UNIT_ERRORS.INVALID_REQUEST,
        message: 'Bound daemon serverId is required to provision a department',
        failedStage: 'unit_created',
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
    }

    const fetchLatestUnitAndBindings = async (unitId: string): Promise<
      | { ok: true; unit: OrgUnitRecord; bindings: OrgUnitTreeSnapshot['bindings'] }
      | { ok: false; result: ProvisionDepartmentResult }
    > => {
      const listRes = await invoke({ action: 'list' }, clientOpts);
      if (listRes.status !== 'ok') {
        return {
          ok: false,
          result: {
            ok: false,
            error: String(listRes.errorCode ?? listRes.reason ?? ORG_UNIT_ERRORS.INVALID_REQUEST),
            message: String(listRes.message ?? 'Failed to load org units'),
            failedStage: 'unit_created',
            unitId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        };
      }
      const snap = listRes as unknown as OrgUnitTreeSnapshot;
      const found = snap.units?.find((u) => u.id === unitId);
      if (!found) {
        return {
          ok: false,
          result: {
            ok: false,
            error: ORG_UNIT_ERRORS.NOT_FOUND,
            message: `Org unit not found: ${unitId}`,
            failedStage: 'unit_created',
            unitId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        };
      }
      return {
        ok: true,
        unit: found,
        bindings: Array.isArray(snap.bindings) ? snap.bindings : [],
      };
    };

    // Stage 1: fetch existing unit OR create/reuse deterministically via idempotencyKey.
    let unitIdForLock: string;
    let reusedUnit = false;
    let prefetched: { unit: OrgUnitRecord; bindings: OrgUnitTreeSnapshot['bindings'] } | null = null;
    if (requestedUnitId) {
      const loaded = await fetchLatestUnitAndBindings(requestedUnitId);
      if (!loaded.ok) return loaded.result;
      unitIdForLock = loaded.unit.id;
      reusedUnit = true;
      prefetched = { unit: loaded.unit, bindings: loaded.bindings };
    } else {
      const createRes = await invoke({
        action: 'create',
        kind: input.kind,
        name: input.name,
        idempotencyKey,
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.identityContent !== undefined ? { identityContent: input.identityContent } : {}),
      }, clientOpts);
      if (createRes.status !== 'ok' || !createRes.unit) {
        return {
          ok: false,
          error: String(createRes.errorCode ?? createRes.reason ?? ORG_UNIT_ERRORS.INVALID_REQUEST),
          message: String(createRes.message ?? 'Failed to create org unit'),
          failedStage: 'unit_created',
          ...(idempotencyKey ? { idempotencyKey } : {}),
        };
      }
      const createdUnit = createRes.unit as OrgUnitRecord;
      unitIdForLock = createdUnit.id;
      reusedUnit = createRes.idempotentReused === true;
    }

    const runStagesAfterUnit = async (unitId: string, alreadyLockedFetched: typeof prefetched): Promise<ProvisionDepartmentResult> => {
      let currentStage: ProvisionDepartmentStage = 'unit_created';
      let currentSessionName: string | undefined;
      let currentBound = false;
      try {
        // Always inspect the latest unit + bindings AFTER acquiring the per-unit lock so
        // interleaved create-by-key and wake-by-unitId callers never act on stale snapshots.
        let targetUnit: OrgUnitRecord;
        let knownBindings: OrgUnitTreeSnapshot['bindings'];
        if (alreadyLockedFetched) {
          targetUnit = alreadyLockedFetched.unit;
          knownBindings = alreadyLockedFetched.bindings;
        } else {
          const refreshed = await fetchLatestUnitAndBindings(unitId);
          if (!refreshed.ok) return refreshed.result;
          targetUnit = refreshed.unit;
          knownBindings = refreshed.bindings;
        }

        // Refresh live head check if unit already points to a live main session on this server.
        const existingHeadName = targetUnit.headServerId === serverId && targetUnit.headSessionKey
          ? targetUnit.headSessionKey.trim()
          : '';
        const existingLiveHead = existingHeadName ? lookup(existingHeadName) : undefined;
        if (existingLiveHead && existingLiveHead.state !== 'stopped') {
          currentStage = 'head_bound';
          currentSessionName = existingLiveHead.name;
          clearPendingAndReservation(targetUnit.id);
          const expectedBindingKey = sessionIdentitySessionKey(serverId, existingLiveHead.name);
          const alreadyBound = knownBindings.some(
            (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION
              && b.targetKey === expectedBindingKey
              && b.unitId === targetUnit.id,
          );
          if (!alreadyBound) {
            const bindRetryRes = await invoke({
              action: 'bind',
              targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION,
              targetKey: expectedBindingKey,
              unitId: targetUnit.id,
            }, clientOpts);
            if (bindRetryRes.status !== 'ok') {
              return {
                ok: false,
                error: String(bindRetryRes.errorCode ?? bindRetryRes.reason ?? 'session_bind_failed'),
                message: String(bindRetryRes.message ?? 'Failed to bind department head session'),
                failedStage: 'head_bound',
                unitId: targetUnit.id,
                ...(idempotencyKey ? { idempotencyKey } : {}),
                sessionName: existingLiveHead.name,
                bound: false,
              };
            }
          }
          currentBound = true;
          let councilApplied = false;
          const resolvedCouncilTemplateId = resolveRequestedCouncilTemplateId(input.councilTemplateId, targetUnit);
          if (resolvedCouncilTemplateId) {
            currentStage = 'council_applied';
            const councilFn = deps.applyCouncilTemplate ?? defaultApplyCouncilTemplate;
            const councilRes = await councilFn(existingLiveHead.name, resolvedCouncilTemplateId);
            if (!councilRes.ok) {
              return {
                ok: false,
                error: 'council_apply_failed',
                message: councilRes.message ?? 'Failed to apply Advisory Council template',
                failedStage: 'council_applied',
                unitId: targetUnit.id,
                ...(idempotencyKey ? { idempotencyKey } : {}),
                sessionName: existingLiveHead.name,
                bound: true,
              };
            }
            councilApplied = true;
          }
          return {
            ok: true,
            stage: 'ready',
            unitId: targetUnit.id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            reusedUnit,
            reusedSession: true,
            sessionName: existingLiveHead.name,
            bound: true,
            ...(councilApplied ? { councilApplied: true } : {}),
            unit: targetUnit,
          };
        }

        if (!spawnMainSession) {
          return {
            ok: true,
            stage: 'unit_created',
            unitId: targetUnit.id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            reusedUnit,
            unit: targetUnit,
          };
        }

        // Stage 2: allocate collision-free project slug + dir, detect default agentType, launch session.
        // Record planned session BEFORE createMainSession so throws/timeouts recover ONLY a newly landed session.
        currentStage = 'session_started';
        const existingPending = pendingSessionsByUnit.get(targetUnit.id);
        const recoveredPending = existingPending ? findNewlyLandedMainSession(targetUnit.id, existingPending, lookup, listAll) : undefined;
        let sessionName: string;
        let reusedSession = false;
        let project: string | undefined;
        let dir: string | undefined;
        let agentType: string | undefined;
        if (recoveredPending) {
          sessionName = recoveredPending.name;
          reusedSession = true;
          project = recoveredPending.projectName;
          dir = recoveredPending.projectDir;
          agentType = recoveredPending.agentType;
        } else {
          if (existingPending) clearPendingAndReservation(targetUnit.id);
          const allSessionsSnapshot = listAll();
          const hasExplicitProject = Boolean(input.project?.trim());
          if (hasExplicitProject) {
            project = sanitizeProjectName(input.project!.trim());
            const expectedName = `deck_${project}_brain`;
            if (isProjectOccupied(project, expectedName, targetUnit.id, lookup, () => allSessionsSnapshot)) {
              return {
                ok: false,
                error: SESSION_CREATE_ERROR.DUPLICATE_ACTIVE_SESSION,
                message: `Project "${project}" already has an active main session or is reserved by another department`,
                failedStage: 'session_started',
                unitId: targetUnit.id,
                ...(idempotencyKey ? { idempotencyKey } : {}),
              };
            }
          } else {
            const existingSlugs = collectExistingProjectSlugs(allSessionsSnapshot, targetUnit.id);
            project = allocateOrgUnitProjectSlug(targetUnit.name, existingSlugs);
          }
          dir = normalizeComparableDir(input.dir?.trim() ? input.dir.trim() : buildDefaultProjectDir(project));
          const expectedSessionName = `deck_${project}_brain`;
          const preExistingNames = new Set(
            allSessionsSnapshot
              .filter((s) => !isSubSessionRecord(s) && s.state !== 'stopped')
              .map((s) => s.name),
          );
          const pendingRecord: PendingProvisionSession = {
            project,
            dir,
            expectedSessionName,
            preExistingNames,
          };
          // Reserve synchronously BEFORE any await (including agentType probe) so concurrent
          // provisions for distinct units never share the same target session/project name.
          reservedSessionsByUnit.set(expectedSessionName, targetUnit.id);
          reservedProjectsByUnit.set(project.toLowerCase(), targetUnit.id);
          pendingSessionsByUnit.set(targetUnit.id, pendingRecord);

          agentType = input.agentType?.trim()
            || await (deps.detectDefaultAgentType ?? defaultDetectAgentType)(caller)
            || undefined;
          if (!agentType) {
            clearPendingAndReservation(targetUnit.id);
            return {
              ok: false,
              error: 'no_available_agent',
              message: 'No logged-in AI agent is available to launch this department',
              failedStage: 'session_started',
              unitId: targetUnit.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
            };
          }

          const createSessionFn = deps.createMainSession ?? defaultCreateMainSession;
          let sessionRes: SessionCreateResult;
          try {
            sessionRes = await createSessionFn({
              callerName: caller.name,
              project,
              dir,
              agentType,
              ...(input.model ? { model: input.model } : {}),
              ...(input.effort ? { effort: input.effort } : {}),
              label: input.label !== undefined ? input.label : targetUnit.name,
            });
          } catch (createErr) {
            const landed = findNewlyLandedMainSession(targetUnit.id, pendingRecord, lookup, listAll);
            if (landed) {
              pendingRecord.observedSessionName = landed.name;
              reservedSessionsByUnit.set(landed.name, targetUnit.id);
              return {
                ok: false,
                error: 'session_create_failed',
                message: createErr instanceof Error ? createErr.message : String(createErr),
                failedStage: 'head_bound',
                unitId: targetUnit.id,
                ...(idempotencyKey ? { idempotencyKey } : {}),
                sessionName: landed.name,
                bound: false,
              };
            }
            clearPendingAndReservation(targetUnit.id);
            return {
              ok: false,
              error: 'session_create_failed',
              message: createErr instanceof Error ? createErr.message : String(createErr),
              failedStage: 'session_started',
              unitId: targetUnit.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
            };
          }

          if (!sessionRes.ok || !sessionRes.sessionName) {
            const isExplicitPreLaunchRejection = !sessionRes.ok && NON_RECOVERABLE_SESSION_START_ERRORS.has(sessionRes.error);
            if (!isExplicitPreLaunchRejection) {
              // Post-start errors (e.g. session-list refresh throw caught by startMainSessionOnDaemon)
              // may return ok:false internal_error even though the new session already landed.
              const landed = findNewlyLandedMainSession(targetUnit.id, pendingRecord, lookup, listAll);
              if (landed) {
                pendingRecord.observedSessionName = landed.name;
                reservedSessionsByUnit.set(landed.name, targetUnit.id);
                return {
                  ok: false,
                  error: sessionRes.ok ? 'session_create_failed' : sessionRes.error,
                  message: sessionRes.ok ? 'Department session creation returned no sessionName' : sessionRes.message,
                  failedStage: 'head_bound',
                  unitId: targetUnit.id,
                  ...(idempotencyKey ? { idempotencyKey } : {}),
                  sessionName: landed.name,
                  bound: false,
                };
              }
            }
            clearPendingAndReservation(targetUnit.id);
            return {
              ok: false,
              error: sessionRes.ok ? 'session_create_failed' : sessionRes.error,
              message: sessionRes.ok ? 'Department session creation returned no sessionName' : sessionRes.message,
              failedStage: 'session_started',
              unitId: targetUnit.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
            };
          }
          sessionName = sessionRes.sessionName;
          pendingRecord.observedSessionName = sessionName;
          reservedSessionsByUnit.set(sessionName, targetUnit.id);
        }

        // Stage 3: set unit head + upsert session binding.
        currentStage = 'head_bound';
        currentSessionName = sessionName;
        const patchRes = await invoke({
          action: 'update',
          id: targetUnit.id,
          headServerId: serverId,
          headSessionKey: sessionName,
        }, clientOpts);
        if (patchRes.status !== 'ok') {
          return {
            ok: false,
            error: String(patchRes.errorCode ?? patchRes.reason ?? 'head_bind_failed'),
            message: String(patchRes.message ?? 'Failed to set department head'),
            failedStage: 'head_bound',
            unitId: targetUnit.id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            sessionName,
            bound: false,
          };
        }

        const bindRes = await invoke({
          action: 'bind',
          targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION,
          targetKey: sessionIdentitySessionKey(serverId, sessionName),
          unitId: targetUnit.id,
        }, clientOpts);
        if (bindRes.status !== 'ok') {
          return {
            ok: false,
            error: String(bindRes.errorCode ?? bindRes.reason ?? 'session_bind_failed'),
            message: String(bindRes.message ?? 'Failed to bind department head session'),
            failedStage: 'head_bound',
            unitId: targetUnit.id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            sessionName,
            bound: false,
          };
        }
        clearPendingAndReservation(targetUnit.id);
        currentBound = true;

        // Stage 4 (optional): apply Advisory Council template on the department head.
        let councilApplied = false;
        const resolvedCouncilTemplateId = resolveRequestedCouncilTemplateId(input.councilTemplateId, targetUnit);
        if (resolvedCouncilTemplateId) {
          currentStage = 'council_applied';
          const councilFn = deps.applyCouncilTemplate ?? defaultApplyCouncilTemplate;
          const councilRes = await councilFn(sessionName, resolvedCouncilTemplateId);
          if (!councilRes.ok) {
            return {
              ok: false,
              error: 'council_apply_failed',
              message: councilRes.message ?? 'Failed to apply Advisory Council template',
              failedStage: 'council_applied',
              unitId: targetUnit.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
              sessionName,
              bound: true,
            };
          }
          councilApplied = true;
        }

        const updatedUnit = (patchRes.unit as OrgUnitRecord | undefined) ?? {
          ...targetUnit,
          headServerId: serverId,
          headSessionKey: sessionName,
        };
        const recommendedCapabilities = deps.recommendCapabilities
          ? deps.recommendCapabilities(updatedUnit)
          : undefined;
        return {
          ok: true,
          stage: 'ready',
          unitId: targetUnit.id,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          reusedUnit,
          reusedSession,
          sessionName,
          ...(project ? { project } : {}),
          ...(dir ? { dir } : {}),
          ...(agentType ? { agentType } : {}),
          bound: true,
          ...(councilApplied ? { councilApplied: true } : {}),
          ...(recommendedCapabilities && recommendedCapabilities.length > 0
            ? { recommendedCapabilities }
            : {}),
          unit: updatedUnit,
        };
      } catch (err) {
        return {
          ok: false,
          error: 'provision_failed',
          message: err instanceof Error ? err.message : String(err),
          failedStage: currentStage,
          unitId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(currentSessionName ? { sessionName: currentSessionName } : {}),
          bound: currentBound,
        };
      }
    };

    if (!requestedUnitId) {
      return withProvisionLock(`unit:${unitIdForLock}`, () => runStagesAfterUnit(unitIdForLock, null));
    }
    return runStagesAfterUnit(unitIdForLock, prefetched);
  });
}
