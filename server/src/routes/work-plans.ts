import { Hono } from 'hono';
import {
  WORK_PLANS_SUBPATH,
  WORK_PLAN_ERRORS,
  WORK_PLAN_LIMITS,
  isWorkPlanCadence,
  isWorkPlanStatus,
  normalizeWorkPlanStepInputs,
  normalizeWorkPlanStepPatch,
  type MarkWorkPlanExecutedInput,
  type SubmitWorkPlanInput,
  type UpdateWorkPlanInput,
  type WorkPlanListFilter,
} from '../../../shared/work-plans.js';
import {
  hasUnsafeJsonbCodeUnit,
  isWorkReportViewScope,
  normalizeDeliverableIds,
  normalizeWorkReportTags,
} from '../../../shared/work-reports.js';
import {
  createOrUpsertWorkPlan,
  deleteWorkPlan,
  getWorkPlanAccessResult,
  listWorkPlans,
  markWorkPlanExecuted,
  updateWorkPlan,
} from '../db/work-plans.js';
import { resolveEnterpriseWorkReportExtraAccess } from '../enterprise-host.js';
import type { Env } from '../env.js';
import { requireAuth, resolveServerRole } from '../security/authorization.js';
import {
  daemonScopeFailure,
  resolveDaemonCallerAuthority,
  type DaemonCallerAuthority,
} from '../security/daemon-scope.js';
import { authorizeTimelineSession } from './timeline-session-access.js';

function readOptionalBoundedString(
  raw: unknown,
  maxLen: number,
  allowNull = false,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return allowNull ? { ok: true, value: null } : { ok: false };
  if (typeof raw !== 'string' || hasUnsafeJsonbCodeUnit(raw)) return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) return { ok: false };
  return { ok: true, value: trimmed || (allowNull ? null : '') };
}

function readOptionalBooleanQuery(raw: string | undefined): { ok: true; value: boolean | undefined } | { ok: false } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined };
  const norm = raw.trim().toLowerCase();
  if (norm === 'true' || norm === '1') return { ok: true, value: true };
  if (norm === 'false' || norm === '0') return { ok: true, value: false };
  return { ok: false };
}

function readId(raw: string | undefined): string | null {
  const id = raw?.trim() ?? '';
  return id && id.length <= WORK_PLAN_LIMITS.MAX_ID_CHARS ? id : null;
}

function getParticipantRestrictions(authority: Extract<DaemonCallerAuthority, { ok: true }>): {
  restrictServerId?: string;
  restrictSessionName?: string;
} {
  if (authority.kind !== 'participant_daemon') return {};
  const isSessionScoped = authority.claims.shareTarget.kind !== 'server';
  return {
    restrictServerId: authority.sourceServerId,
    restrictSessionName: isSessionScoped ? authority.claims.sessionName : undefined,
  };
}

async function authorizeReferencedServers(
  db: Env['DB'],
  authority: Extract<DaemonCallerAuthority, { ok: true }>,
  serverIds: Iterable<string | null | undefined>,
): Promise<boolean> {
  const unique = new Set<string>();
  for (const sid of serverIds) {
    const trimmed = sid?.trim();
    if (trimmed) unique.add(trimmed);
  }
  for (const serverId of unique) {
    if (authority.kind === 'participant_daemon') {
      if (serverId !== authority.sourceServerId) return false;
      continue;
    }
    const role = await resolveServerRole(db, serverId, authority.actorUserId);
    if (role === 'none') return false;
  }
  return true;
}

async function authorizeLinkedSession(
  db: Env['DB'],
  authority: Extract<DaemonCallerAuthority, { ok: true }>,
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): Promise<boolean> {
  const sid = serverId?.trim();
  const sess = sessionName?.trim();
  if (!sid || !sess) return true;
  if (authority.kind === 'participant_daemon') {
    if (sid !== authority.sourceServerId) return false;
    if (authority.claims.shareTarget.kind !== 'server' && sess !== authority.claims.sessionName) {
      return false;
    }
  }
  const access = await authorizeTimelineSession(db, {
    serverId: sid,
    userId: authority.actorUserId,
    sessionName: sess,
  });
  return access.ok;
}

function parseListQueryParams(
  query: (key: string) => string | undefined,
): { ok: true; filter: WorkPlanListFilter } | { ok: false; detail: string } {
  const q = query('q')?.trim() ?? '';
  if (q.length > WORK_PLAN_LIMITS.MAX_QUERY_CHARS) return { ok: false, detail: 'invalid q' };
  const rawScope = query('scope')?.trim() || undefined;
  if (rawScope && !isWorkReportViewScope(rawScope)) return { ok: false, detail: 'invalid scope' };
  const scope = rawScope && isWorkReportViewScope(rawScope) ? rawScope : undefined;
  const groupId = query('groupId')?.trim() || undefined;
  if (groupId && groupId.length > WORK_PLAN_LIMITS.MAX_GROUP_ID_CHARS) return { ok: false, detail: 'invalid groupId' };
  const ownerUserId = query('ownerUserId')?.trim() || undefined;
  if (ownerUserId && ownerUserId.length > WORK_PLAN_LIMITS.MAX_ID_CHARS) return { ok: false, detail: 'invalid ownerUserId' };
  const rawStatus = query('status')?.trim() || undefined;
  if (rawStatus && !isWorkPlanStatus(rawStatus)) return { ok: false, detail: 'invalid status' };
  const status = rawStatus && isWorkPlanStatus(rawStatus) ? rawStatus : undefined;
  const rawCadence = query('cadence')?.trim() || undefined;
  if (rawCadence && !isWorkPlanCadence(rawCadence)) return { ok: false, detail: 'invalid cadence' };
  const cadence = rawCadence && isWorkPlanCadence(rawCadence) ? rawCadence : undefined;
  const serverId = query('serverId')?.trim() || undefined;
  if (serverId && serverId.length > WORK_PLAN_LIMITS.MAX_ID_CHARS) return { ok: false, detail: 'invalid serverId' };
  const projectName = query('projectName')?.trim() || undefined;
  if (projectName && projectName.length > WORK_PLAN_LIMITS.MAX_PROJECT_NAME_CHARS) {
    return { ok: false, detail: 'invalid projectName' };
  }
  const starredOnly = readOptionalBooleanQuery(query('starredOnly'));
  if (!starredOnly.ok) return { ok: false, detail: 'invalid starredOnly' };
  const starredFirst = readOptionalBooleanQuery(query('starredFirst'));
  if (!starredFirst.ok) return { ok: false, detail: 'invalid starredFirst' };

  const rawPage = query('page')?.trim();
  const page = rawPage ? Number(rawPage) : 1;
  const rawPageSize = query('pageSize')?.trim();
  const pageSize = rawPageSize ? Number(rawPageSize) : WORK_PLAN_LIMITS.DEFAULT_PAGE_SIZE;
  if (
    !Number.isSafeInteger(page) || page < 1
    || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > WORK_PLAN_LIMITS.MAX_PAGE_SIZE
  ) {
    return { ok: false, detail: 'invalid pagination' };
  }

  return {
    ok: true,
    filter: {
      ...(scope ? { scope } : {}),
      ...(groupId ? { groupId } : {}),
      ...(ownerUserId ? { ownerUserId } : {}),
      ...(q ? { q } : {}),
      ...(status ? { status } : {}),
      ...(cadence ? { cadence } : {}),
      ...(serverId ? { serverId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(starredOnly.value ? { starredOnly: true } : {}),
      ...(starredFirst.value !== undefined ? { starredFirst: starredFirst.value } : {}),
      page,
      pageSize,
    },
  };
}

export const workPlansRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

workPlansRoutes.get(WORK_PLANS_SUBPATH, requireAuth(), async (c) => {
  const parsed = parseListQueryParams((k) => c.req.query(k));
  if (!parsed.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: parsed.detail }, 400);

  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: parsed.filter.serverId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  if (parsed.filter.serverId && !await authorizeReferencedServers(c.env.DB, authority, [parsed.filter.serverId])) {
    return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  }
  const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
  const extraAccess = authority.kind === 'participant_daemon'
    ? []
    : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);

  const result = await listWorkPlans(c.env.DB, {
    ...parsed.filter,
    userId: authority.actorUserId,
    restrictServerId,
    restrictSessionName,
    extraAccess,
  });
  return c.json(result);
});

async function readOptionalJsonObject(
  req: { text: () => Promise<string> },
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return { ok: false };
  }
  if (!raw.trim()) return { ok: true, body: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

workPlansRoutes.get(`${WORK_PLANS_SUBPATH}/:id`, requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
  const extraAccess = authority.kind === 'participant_daemon'
    ? []
    : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
  const res = await getWorkPlanAccessResult(c.env.DB, {
    id,
    userId: authority.actorUserId,
    restrictServerId,
    restrictSessionName,
    extraAccess,
  });
  if (res.status === 'not_found') return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  if (res.status === 'forbidden') return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  return c.json(res.detail);
});

workPlansRoutes.post(WORK_PLANS_SUBPATH, requireAuth(), async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD }, 400);
  }
  const routingServerId = c.req.query('serverId')?.trim() || undefined;
  const serverIdRes = readOptionalBoundedString(body.serverId, WORK_PLAN_LIMITS.MAX_ID_CHARS, true);
  if (!serverIdRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverId' }, 400);

  const authority = await resolveDaemonCallerAuthority(c, {
    targetServerId: serverIdRes.value ?? routingServerId,
    allowOwnerCrossServer: true,
  });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const planIdRes = readOptionalBoundedString(body.planId, WORK_PLAN_LIMITS.MAX_ID_CHARS);
  if (!planIdRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid planId' }, 400);
  const dedupRes = readOptionalBoundedString(body.dedupKey, WORK_PLAN_LIMITS.MAX_DEDUP_KEY_CHARS);
  if (!dedupRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid dedupKey' }, 400);
  const hasExistingTarget = Boolean(planIdRes.value || dedupRes.value);

  const titleRes = readOptionalBoundedString(body.title, WORK_PLAN_LIMITS.MAX_TITLE_CHARS);
  if (!titleRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
  if (!hasExistingTarget && !titleRes.value) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'title is required' }, 400);
  }

  const goalRes = readOptionalBoundedString(body.goal, WORK_PLAN_LIMITS.MAX_GOAL_CHARS);
  if (!goalRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid goal' }, 400);
  const serverNameRes = readOptionalBoundedString(body.serverName, WORK_PLAN_LIMITS.MAX_SERVER_NAME_CHARS, true);
  if (!serverNameRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverName' }, 400);
  const sessionNameRes = readOptionalBoundedString(body.sessionName, WORK_PLAN_LIMITS.MAX_SESSION_NAME_CHARS, true);
  if (!sessionNameRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid sessionName' }, 400);
  const sessionLabelRes = readOptionalBoundedString(body.sessionLabel, WORK_PLAN_LIMITS.MAX_SESSION_LABEL_CHARS, true);
  if (!sessionLabelRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid sessionLabel' }, 400);
  const projectNameRes = readOptionalBoundedString(body.projectName, WORK_PLAN_LIMITS.MAX_PROJECT_NAME_CHARS, true);
  if (!projectNameRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid projectName' }, 400);
  const projectDirRes = readOptionalBoundedString(body.projectDir, WORK_PLAN_LIMITS.MAX_PROJECT_DIR_CHARS, true);
  if (!projectDirRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid projectDir' }, 400);
  const subjectKindRes = readOptionalBoundedString(body.subjectKind, WORK_PLAN_LIMITS.MAX_SUBJECT_KIND_CHARS, true);
  if (!subjectKindRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectKind' }, 400);
  const subjectIdRes = readOptionalBoundedString(body.subjectId, WORK_PLAN_LIMITS.MAX_SUBJECT_ID_CHARS, true);
  if (!subjectIdRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectId' }, 400);
  const userNoteRes = readOptionalBoundedString(body.userNote, WORK_PLAN_LIMITS.MAX_USER_NOTE_CHARS);
  if (!userNoteRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid userNote' }, 400);

  if (body.cadence !== undefined && !isWorkPlanCadence(body.cadence)) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid cadence' }, 400);
  }
  if (body.status !== undefined && !isWorkPlanStatus(body.status)) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid status' }, 400);
  }
  if (body.starred !== undefined && typeof body.starred !== 'boolean') {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid starred' }, 400);
  }
  const rawSteps = body.steps !== undefined ? normalizeWorkPlanStepInputs(body.steps) : undefined;
  if (body.steps !== undefined && !rawSteps) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid steps' }, 400);
  }
  const steps = rawSteps ?? undefined;
  const rawTags = body.tags !== undefined ? normalizeWorkReportTags(body.tags) : undefined;
  if (body.tags !== undefined && !rawTags) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid tags' }, 400);
  }
  const tags = rawTags ?? undefined;
  const rawDeliverableIds = body.deliverableIds !== undefined ? normalizeDeliverableIds(body.deliverableIds) : undefined;
  if (body.deliverableIds !== undefined && !rawDeliverableIds) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid deliverableIds' }, 400);
  }
  const deliverableIds = rawDeliverableIds ?? undefined;

  const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
  if (restrictServerId && serverIdRes.value && serverIdRes.value !== restrictServerId) {
    return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  }
  if (restrictSessionName && sessionNameRes.value && sessionNameRes.value !== restrictSessionName) {
    return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  }
  if (serverIdRes.value && !await authorizeReferencedServers(c.env.DB, authority, [serverIdRes.value])) {
    return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  }

  const input: SubmitWorkPlanInput = {
    ...(planIdRes.value ? { planId: planIdRes.value } : {}),
    ...(dedupRes.value ? { dedupKey: dedupRes.value } : {}),
    ...(serverIdRes.value !== undefined ? { serverId: serverIdRes.value } : {}),
    ...(serverNameRes.value !== undefined ? { serverName: serverNameRes.value } : {}),
    ...(sessionNameRes.value !== undefined ? { sessionName: sessionNameRes.value } : {}),
    ...(sessionLabelRes.value !== undefined ? { sessionLabel: sessionLabelRes.value } : {}),
    ...(projectNameRes.value !== undefined ? { projectName: projectNameRes.value } : {}),
    ...(projectDirRes.value !== undefined ? { projectDir: projectDirRes.value } : {}),
    ...(titleRes.value !== undefined ? { title: titleRes.value ?? '' } : {}),
    ...(goalRes.value !== undefined ? { goal: goalRes.value ?? '' } : {}),
    ...(body.cadence !== undefined ? { cadence: body.cadence as SubmitWorkPlanInput['cadence'] } : {}),
    ...(body.status !== undefined ? { status: body.status as SubmitWorkPlanInput['status'] } : {}),
    ...(steps !== undefined ? { steps } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(deliverableIds !== undefined ? { deliverableIds } : {}),
    ...(subjectKindRes.value !== undefined ? { subjectKind: subjectKindRes.value } : {}),
    ...(subjectIdRes.value !== undefined ? { subjectId: subjectIdRes.value } : {}),
    ...(body.starred !== undefined ? { starred: body.starred } : {}),
    ...(userNoteRes.value !== undefined ? { userNote: userNoteRes.value ?? '' } : {}),
  };

  const result = await createOrUpsertWorkPlan(c.env.DB, {
    userId: authority.actorUserId,
    input,
    restrictServerId,
    restrictSessionName,
    authorizeEffectiveOrigin: async ({ tx, serverIds, linkedOrigin }) => {
      if (serverIds.length > 0 && !await authorizeReferencedServers(tx, authority, serverIds)) return false;
      if (linkedOrigin && !await authorizeLinkedSession(tx, authority, linkedOrigin.serverId, linkedOrigin.sessionName)) return false;
      return true;
    },
  });
  if (result.status === 'not_found') return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  if (result.status === 'forbidden') return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  if (result.status === 'deliverable_not_found') return c.json({ error: WORK_PLAN_ERRORS.DELIVERABLE_NOT_FOUND }, 404);
  if (result.status === 'deliverable_forbidden') return c.json({ error: WORK_PLAN_ERRORS.DELIVERABLE_FORBIDDEN }, 403);
  if (result.status === 'invalid') return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
  return c.json({ plan: result.plan, created: result.created, updated: result.updated }, result.created ? 201 : 200);
});

workPlansRoutes.patch(`${WORK_PLANS_SUBPATH}/:id`, requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD }, 400);
  }
  const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  if (body.cadence !== undefined && !isWorkPlanCadence(body.cadence)) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid cadence' }, 400);
  }
  if (body.status !== undefined && !isWorkPlanStatus(body.status)) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid status' }, 400);
  }
  if (body.starred !== undefined && typeof body.starred !== 'boolean') {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid starred' }, 400);
  }
  const titleRes = readOptionalBoundedString(body.title, WORK_PLAN_LIMITS.MAX_TITLE_CHARS);
  if (!titleRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
  const goalRes = readOptionalBoundedString(body.goal, WORK_PLAN_LIMITS.MAX_GOAL_CHARS);
  if (!goalRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid goal' }, 400);
  const userNoteRes = readOptionalBoundedString(body.userNote, WORK_PLAN_LIMITS.MAX_USER_NOTE_CHARS);
  if (!userNoteRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid userNote' }, 400);
  const subjectKindRes = readOptionalBoundedString(body.subjectKind, WORK_PLAN_LIMITS.MAX_SUBJECT_KIND_CHARS, true);
  if (!subjectKindRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectKind' }, 400);
  const subjectIdRes = readOptionalBoundedString(body.subjectId, WORK_PLAN_LIMITS.MAX_SUBJECT_ID_CHARS, true);
  if (!subjectIdRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectId' }, 400);

  const rawSteps = body.steps !== undefined ? normalizeWorkPlanStepInputs(body.steps) : undefined;
  if (body.steps !== undefined && !rawSteps) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid steps' }, 400);
  }
  const steps = rawSteps ?? undefined;
  const rawStepPatch = body.stepPatch !== undefined ? normalizeWorkPlanStepPatch(body.stepPatch) : undefined;
  if (body.stepPatch !== undefined && !rawStepPatch) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid stepPatch' }, 400);
  }
  const stepPatch = rawStepPatch ?? undefined;
  const rawTags = body.tags !== undefined ? normalizeWorkReportTags(body.tags) : undefined;
  if (body.tags !== undefined && !rawTags) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid tags' }, 400);
  }
  const tags = rawTags ?? undefined;
  const rawDeliverableIds = body.deliverableIds !== undefined ? normalizeDeliverableIds(body.deliverableIds) : undefined;
  if (body.deliverableIds !== undefined && !rawDeliverableIds) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid deliverableIds' }, 400);
  }
  const deliverableIds = rawDeliverableIds ?? undefined;

  const patch: UpdateWorkPlanInput = {
    ...(titleRes.value !== undefined ? { title: titleRes.value ?? '' } : {}),
    ...(goalRes.value !== undefined ? { goal: goalRes.value ?? '' } : {}),
    ...(body.cadence !== undefined ? { cadence: body.cadence as UpdateWorkPlanInput['cadence'] } : {}),
    ...(body.status !== undefined ? { status: body.status as UpdateWorkPlanInput['status'] } : {}),
    ...(steps !== undefined ? { steps } : {}),
    ...(stepPatch ? { stepPatch } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(deliverableIds !== undefined ? { deliverableIds } : {}),
    ...(subjectKindRes.value !== undefined ? { subjectKind: subjectKindRes.value } : {}),
    ...(subjectIdRes.value !== undefined ? { subjectId: subjectIdRes.value } : {}),
    ...(body.starred !== undefined ? { starred: body.starred } : {}),
    ...(userNoteRes.value !== undefined ? { userNote: userNoteRes.value ?? '' } : {}),
  };

  const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
  const extraAccess = authority.kind === 'participant_daemon'
    ? []
    : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
  const result = await updateWorkPlan(c.env.DB, {
    id,
    userId: authority.actorUserId,
    patch,
    restrictServerId,
    restrictSessionName,
    extraAccess,
  });
  if (result.status === 'not_found') return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  if (result.status === 'forbidden') return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  if (result.status === 'deliverable_not_found') return c.json({ error: WORK_PLAN_ERRORS.DELIVERABLE_NOT_FOUND }, 404);
  if (result.status === 'deliverable_forbidden') return c.json({ error: WORK_PLAN_ERRORS.DELIVERABLE_FORBIDDEN }, 403);
  if (result.status === 'invalid') return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
  return c.json({ plan: result.plan });
});

workPlansRoutes.post(`${WORK_PLANS_SUBPATH}/:id/mark-executed`, requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  const parsedBody = await readOptionalJsonObject(c.req);
  if (!parsedBody.ok) {
    return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid JSON body' }, 400);
  }
  const body = parsedBody.body;
  const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const stepIdRes = readOptionalBoundedString(body.stepId, WORK_PLAN_LIMITS.MAX_STEP_ID_CHARS);
  if (!stepIdRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid stepId' }, 400);
  const instrRes = readOptionalBoundedString(body.instruction, WORK_PLAN_LIMITS.MAX_INSTRUCTION_CHARS);
  if (!instrRes.ok) return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: 'invalid instruction' }, 400);

  const input: MarkWorkPlanExecutedInput = {
    ...(stepIdRes.value ? { stepId: stepIdRes.value } : {}),
    ...(instrRes.value ? { instruction: instrRes.value } : {}),
  };

  const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
  const extraAccess = authority.kind === 'participant_daemon'
    ? []
    : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
  const res = await markWorkPlanExecuted(c.env.DB, {
    id,
    userId: authority.actorUserId,
    input,
    restrictServerId,
    restrictSessionName,
    extraAccess,
  });
  if (res.status === 'not_found') return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  if (res.status === 'forbidden') return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  if (res.status === 'invalid') return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD, detail: res.message }, 400);
  if (res.status !== 'ok') return c.json({ error: WORK_PLAN_ERRORS.INVALID_PAYLOAD }, 400);
  return c.json({ plan: res.plan, executionPrompt: res.executionPrompt });
});

workPlansRoutes.delete(`${WORK_PLANS_SUBPATH}/:id`, requireAuth(), async (c) => {
  const id = readId(c.req.param('id'));
  if (!id) return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
  if (!authority.ok) return daemonScopeFailure(c, authority);

  const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
  const extraAccess = authority.kind === 'participant_daemon'
    ? []
    : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
  const res = await deleteWorkPlan(c.env.DB, {
    id,
    userId: authority.actorUserId,
    restrictServerId,
    restrictSessionName,
    extraAccess,
  });
  if (res === 'not_found') return c.json({ error: WORK_PLAN_ERRORS.NOT_FOUND }, 404);
  if (res === 'forbidden') return c.json({ error: WORK_PLAN_ERRORS.FORBIDDEN }, 403);
  return c.json({ ok: true, deleted: true });
});
