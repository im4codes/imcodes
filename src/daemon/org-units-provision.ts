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

import { randomUUID } from 'node:crypto';
import { isSubSessionRecord } from '../../shared/agent-types.js';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_ERRORS,
  allocateOrgUnitProjectSlug,
  orgUnitIdempotencyKeyError,
  type OrgUnitKind,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { buildDefaultProjectDir } from '../../shared/sanitize-project-name.js';
import { sessionIdentitySessionKey } from '../../shared/session-identity.js';
import { getSession, listSessions, type SessionRecord } from '../store/session-store.js';
import { invokeOrgUnitsManage, type OrgUnitsClientOptions } from './org-units-mcp.js';
import type { SessionCreateResult } from '../../shared/session-mcp-control.js';

export type ProvisionDepartmentStage =
  | 'unit_created'
  | 'session_started'
  | 'head_bound'
  | 'council_applied'
  | 'ready';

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
}

const provisionLocks = new Map<string, Promise<void>>();
// Tracks sessions launched by Stage 2 before Stage 3 (head patch + binding) completes
// so immediate retries resume strictly at Stage 3 instead of spawning a duplicate session.
const pendingSessionsByUnit = new Map<string, string>();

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
    if (loggedIn?.provider) return loggedIn.provider;
  } catch {
    // Fall back to caller's active agent type below when probe is unavailable.
  }
  return caller.agentType?.trim() || null;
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

function collectExistingProjectSlugs(sessions: readonly SessionRecord[]): Set<string> {
  const slugs = new Set<string>();
  for (const s of sessions) {
    if (s.projectName?.trim()) slugs.add(s.projectName.trim().toLowerCase());
  }
  return slugs;
}

function findUnitInSnapshot(
  snapshot: OrgUnitTreeSnapshot | undefined,
  unitId: string,
): OrgUnitRecord | undefined {
  return snapshot?.units?.find((u) => u.id === unitId);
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
    : (input.idempotencyKey?.trim() || `dept_${randomUUID()}`);
  const lockKey = requestedUnitId ? `unit:${requestedUnitId}` : `idem:${idempotencyKey}`;

  return withProvisionLock(lockKey, async () => {
    const invoke = deps.invokeOrgUnits ?? invokeOrgUnitsManage;
    const clientOpts = deps.orgUnitsClientOptions;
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

    // Stage 1: fetch existing unit OR create/reuse deterministically via idempotencyKey.
    let unit: OrgUnitRecord | undefined;
    let knownBindings: OrgUnitTreeSnapshot['bindings'] | undefined;
    let reusedUnit = false;
    if (requestedUnitId) {
      const listRes = await invoke({ action: 'list' }, clientOpts);
      if (listRes.status !== 'ok') {
        return {
          ok: false,
          error: String(listRes.errorCode ?? listRes.reason ?? ORG_UNIT_ERRORS.INVALID_REQUEST),
          message: String(listRes.message ?? 'Failed to load org units'),
          failedStage: 'unit_created',
          unitId: requestedUnitId,
        };
      }
      const snap = listRes as unknown as OrgUnitTreeSnapshot;
      unit = findUnitInSnapshot(snap, requestedUnitId);
      knownBindings = Array.isArray(snap.bindings) ? snap.bindings : undefined;
      if (!unit) {
        return {
          ok: false,
          error: ORG_UNIT_ERRORS.NOT_FOUND,
          message: `Org unit not found: ${requestedUnitId}`,
          failedStage: 'unit_created',
          unitId: requestedUnitId,
        };
      }
      reusedUnit = true;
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
      unit = createRes.unit as OrgUnitRecord;
      reusedUnit = createRes.idempotentReused === true;
    }

    // Re-acquire per-unit lock if we entered via `idem:` so concurrent unitId wake calls serialize too.
    const runStagesAfterUnit = async (targetUnit: OrgUnitRecord): Promise<ProvisionDepartmentResult> => {
      // Refresh live head check if unit already points to a live main session on this server.
      const existingHeadName = targetUnit.headServerId === serverId && targetUnit.headSessionKey
        ? targetUnit.headSessionKey.trim()
        : '';
      const existingLiveHead = existingHeadName ? lookup(existingHeadName) : undefined;
      if (existingLiveHead && existingLiveHead.state !== 'stopped') {
        const expectedBindingKey = sessionIdentitySessionKey(serverId, existingLiveHead.name);
        const alreadyBound = knownBindings?.some(
          (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION
            && b.targetKey === expectedBindingKey
            && b.unitId === targetUnit.id,
        ) ?? false;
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
        let councilApplied = false;
        if (input.councilTemplateId?.trim()) {
          const councilFn = deps.applyCouncilTemplate ?? defaultApplyCouncilTemplate;
          const councilRes = await councilFn(existingLiveHead.name, input.councilTemplateId.trim());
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
      // Reuse a session previously started for this exact unit if Stage 3 failed earlier.
      const pendingName = pendingSessionsByUnit.get(targetUnit.id);
      const pendingLive = pendingName ? lookup(pendingName) : undefined;
      let sessionName: string;
      let reusedSession = false;
      let project: string | undefined;
      let dir: string | undefined;
      let agentType: string | undefined;
      if (pendingLive && pendingLive.state !== 'stopped' && !isSubSessionRecord(pendingLive)) {
        sessionName = pendingLive.name;
        reusedSession = true;
        project = pendingLive.projectName;
        dir = pendingLive.projectDir;
        agentType = pendingLive.agentType;
      } else {
        if (pendingName) pendingSessionsByUnit.delete(targetUnit.id);
        const listAll = deps.listSessions ?? (() => listSessions());
        const existingSlugs = collectExistingProjectSlugs(listAll());
        project = input.project?.trim()
          ? input.project.trim()
          : allocateOrgUnitProjectSlug(targetUnit.name, existingSlugs);
        dir = input.dir?.trim() ? input.dir.trim() : buildDefaultProjectDir(project);
        agentType = input.agentType?.trim()
          || await (deps.detectDefaultAgentType ?? defaultDetectAgentType)(caller)
          || undefined;
        if (!agentType) {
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
        const sessionRes = await createSessionFn({
          callerName: caller.name,
          project,
          dir,
          agentType,
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          label: input.label !== undefined ? input.label : targetUnit.name,
        });
        if (!sessionRes.ok || !sessionRes.sessionName) {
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
        pendingSessionsByUnit.set(targetUnit.id, sessionName);
      }

      // Stage 3: set unit head + upsert session binding.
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
      pendingSessionsByUnit.delete(targetUnit.id);

      // Stage 4 (optional): apply Advisory Council template on the department head.
      let councilApplied = false;
      if (input.councilTemplateId?.trim()) {
        const councilFn = deps.applyCouncilTemplate ?? defaultApplyCouncilTemplate;
        const councilRes = await councilFn(sessionName, input.councilTemplateId.trim());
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
        unit: updatedUnit,
      };
    };

    if (!requestedUnitId) {
      return withProvisionLock(`unit:${unit.id}`, () => runStagesAfterUnit(unit!));
    }
    return runStagesAfterUnit(unit);
  });
}
