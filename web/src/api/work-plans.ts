import {
  WORK_PLANS_API_PATH,
  WORK_PLAN_LIMITS,
  WORK_PLAN_STATUSES,
  type MarkWorkPlanExecutedInput,
  type SubmitWorkPlanInput,
  type UpdateWorkPlanInput,
  type WorkPlanDetailResponse,
  type WorkPlanListFilter,
  type WorkPlanListResponse,
  type WorkPlanRecord,
} from '@shared/work-plans.js';
import { SESSION_SEND_DELIVERY_MODES } from '@shared/session-send-delivery.js';
import { apiFetch, sendSessionViaHttp } from '../api.js';

export interface WorkPlanSessionOption {
  serverId: string;
  serverName?: string | null;
  sessionName: string;
  sessionLabel?: string | null;
  projectName?: string | null;
  projectDir?: string | null;
  online?: boolean | null;
}

export interface MarkWorkPlanExecutedResult {
  plan: WorkPlanRecord;
  executionPrompt: string;
}

export interface ExecuteWorkPlanInSessionOptions {
  stepId?: string;
  instruction?: string;
  serverId?: string | null;
  sessionName?: string | null;
}

export type ExecuteWorkPlanInSessionResult =
  | {
      ok: true;
      plan: WorkPlanRecord;
      executionPrompt: string;
      targetServerId: string;
      targetSessionName: string;
    }
  | {
      ok: false;
      stage: 'missing_target' | 'send_failed';
      plan?: WorkPlanRecord;
      executionPrompt?: string;
      targetServerId?: string;
      targetSessionName?: string;
      error: string;
    };

function appendWorkPlanFilterParams(query: URLSearchParams, filter?: WorkPlanListFilter): void {
  if (!filter) return;
  if (filter.scope) query.set('scope', filter.scope);
  if (filter.groupId) query.set('groupId', filter.groupId);
  if (filter.ownerUserId) query.set('ownerUserId', filter.ownerUserId);
  const trimmedQ = filter.q?.trim();
  if (trimmedQ) query.set('q', trimmedQ);
  if (filter.status) query.set('status', filter.status);
  if (filter.cadence) query.set('cadence', filter.cadence);
  if (filter.starredOnly) query.set('starredOnly', 'true');
  if (filter.serverId) query.set('serverId', filter.serverId);
  if (filter.projectName) query.set('projectName', filter.projectName);
  if (filter.starredFirst !== undefined) query.set('starredFirst', String(filter.starredFirst));
  if (typeof filter.page === 'number' && filter.page > 0) {
    query.set('page', String(Math.trunc(filter.page)));
  }
  if (typeof filter.pageSize === 'number' && filter.pageSize > 0) {
    query.set('pageSize', String(Math.trunc(filter.pageSize)));
  }
}

export async function listWorkPlans(filter: WorkPlanListFilter = {}): Promise<WorkPlanListResponse> {
  const query = new URLSearchParams();
  appendWorkPlanFilterParams(query, filter);
  const qs = query.toString();
  return apiFetch<WorkPlanListResponse>(qs ? `${WORK_PLANS_API_PATH}?${qs}` : WORK_PLANS_API_PATH);
}

const WORK_PLAN_SCAN_MAX_ATTEMPTS = 3;

export class WorkPlanScanDriftError extends Error {
  constructor() {
    super('work_plan_scan_drift');
    this.name = 'WorkPlanScanDriftError';
  }
}

async function fetchPagesForQuery(
  baseFilter: Omit<WorkPlanListFilter, 'page' | 'pageSize'>,
  options: { needed?: number; fromTs?: number },
): Promise<{
  items: WorkPlanRecord[];
  total: number;
  counts: WorkPlanListResponse['counts'];
  groups: WorkPlanListResponse['groups'];
}> {
  const { needed, fromTs } = options;
  const hasFromTs = typeof fromTs === 'number' && Number.isFinite(fromTs);
  const fixedPageSize = WORK_PLAN_LIMITS.MAX_PAGE_SIZE;

  for (let attempt = 1; attempt <= WORK_PLAN_SCAN_MAX_ATTEMPTS; attempt += 1) {
    const collected: WorkPlanRecord[] = [];
    const seenIds = new Set<string>();
    let prevUpdatedAt: number | null = null;
    let expectedTotal: number | null = null;
    let firstRes: WorkPlanListResponse | null = null;
    let page = 1;
    let drifted = false;

    while (hasFromTs || collected.length < (needed ?? fixedPageSize)) {
      const res = await listWorkPlans({
        ...baseFilter,
        ...(hasFromTs ? { starredFirst: false } : {}),
        page,
        pageSize: fixedPageSize,
      });
      if (!firstRes) {
        firstRes = res;
        expectedTotal = res.total;
      } else if (res.total !== expectedTotal) {
        drifted = true;
        break;
      }

      const fetchedCountBefore = (page - 1) * fixedPageSize;
      if (res.items.length < fixedPageSize && fetchedCountBefore + res.items.length < expectedTotal!) {
        drifted = true;
        break;
      }

      for (const item of res.items) {
        if (seenIds.has(item.id)) {
          drifted = true;
          break;
        }
        if (hasFromTs && prevUpdatedAt !== null && item.updatedAt > prevUpdatedAt) {
          drifted = true;
          break;
        }
        seenIds.add(item.id);
        prevUpdatedAt = item.updatedAt;
        if (!hasFromTs || item.updatedAt >= fromTs) {
          collected.push(item);
        }
      }
      if (drifted) break;

      if (hasFromTs) {
        // With `starredFirst: false`, the server orders strictly by `updated_at DESC, id DESC`.
        // Stop once the page tail drops strictly below `fromTs` or there are no more pages.
        const lastItem = res.items[res.items.length - 1];
        if (res.items.length < fixedPageSize || !lastItem || lastItem.updatedAt < fromTs) break;
        if (page * fixedPageSize >= expectedTotal!) break;
      } else if (res.items.length < fixedPageSize || collected.length >= expectedTotal!) {
        break;
      }
      page += 1;
    }

    if (!drifted) {
      return {
        items: collected,
        total: hasFromTs ? collected.length : expectedTotal!,
        counts: firstRes!.counts,
        groups: firstRes!.groups,
      };
    }
  }

  throw new WorkPlanScanDriftError();
}

function sortWorkPlansDesc(list: WorkPlanRecord[]): WorkPlanRecord[] {
  return list.sort((a, b) => (
    b.updatedAt !== a.updatedAt ? b.updatedAt - a.updatedAt : b.id.localeCompare(a.id)
  ));
}

/**
 * Lists work plans filtered by `updatedAt >= fromTs` across all pages so
 * total count and pagination remain exact without requiring server changes.
 */
export async function listWorkPlansInDateRange(
  filter: Omit<WorkPlanListFilter, 'page' | 'pageSize'>,
  fromTs: number,
  page: number,
  pageSize: number,
): Promise<WorkPlanListResponse> {
  const safePage = Math.max(1, Math.trunc(page));
  const safePageSize = Math.min(WORK_PLAN_LIMITS.MAX_PAGE_SIZE, Math.max(1, Math.trunc(pageSize)));
  const res = await fetchPagesForQuery(filter, { fromTs });
  const sorted = sortWorkPlansDesc([...res.items]);
  const start = (safePage - 1) * safePageSize;
  return {
    items: sorted.slice(start, start + safePageSize),
    total: sorted.length,
    page: safePage,
    pageSize: safePageSize,
    counts: res.counts,
    groups: res.groups,
  };
}

/**
 * Matches the combined `draft + paused` KPI card exactly while keeping
 * server-side OFFSET pagination non-overlapping via fixed `MAX_PAGE_SIZE`.
 * When `fromTs` is specified, collects all matching rows with `updatedAt >= fromTs`
 * across both statuses so filtered totals and pagination stay exact.
 */
export async function listDraftAndPausedWorkPlans(
  filter: Omit<WorkPlanListFilter, 'status' | 'page' | 'pageSize'>,
  page: number,
  pageSize: number,
  fromTs?: number,
): Promise<WorkPlanListResponse> {
  const safePage = Math.max(1, Math.trunc(page));
  const safePageSize = Math.min(WORK_PLAN_LIMITS.MAX_PAGE_SIZE, Math.max(1, Math.trunc(pageSize)));
  const needed = safePage * safePageSize;
  const hasFromTs = typeof fromTs === 'number' && Number.isFinite(fromTs);

  // When filtering by date range, scan all statuses in ONE sequence of pages
  // and apply the draft/paused predicate client-side so a plan transitioning
  // between `paused` and `draft` mid-scan cannot disappear across two snapshots.
  if (hasFromTs) {
    const res = await fetchPagesForQuery(filter, { fromTs });
    const filtered = sortWorkPlansDesc(
      res.items.filter(
        (item) => item.status === WORK_PLAN_STATUSES.DRAFT || item.status === WORK_PLAN_STATUSES.PAUSED,
      ),
    );
    const start = (safePage - 1) * safePageSize;
    return {
      items: filtered.slice(start, start + safePageSize),
      total: filtered.length,
      page: safePage,
      pageSize: safePageSize,
      counts: res.counts,
      groups: res.groups,
    };
  }

  const [draftRes, pausedRes] = await Promise.all([
    fetchPagesForQuery({ ...filter, status: WORK_PLAN_STATUSES.DRAFT }, { needed }),
    fetchPagesForQuery({ ...filter, status: WORK_PLAN_STATUSES.PAUSED }, { needed }),
  ]);

  const byId = new Map<string, WorkPlanRecord>();
  for (const item of [...draftRes.items, ...pausedRes.items]) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const merged = sortWorkPlansDesc([...byId.values()]);
  const start = (safePage - 1) * safePageSize;
  return {
    items: merged.slice(start, start + safePageSize),
    total: draftRes.total + pausedRes.total,
    page: safePage,
    pageSize: safePageSize,
    counts: draftRes.counts,
    groups: draftRes.groups,
  };
}

export async function getWorkPlan(id: string): Promise<WorkPlanDetailResponse> {
  return apiFetch<WorkPlanDetailResponse>(
    `${WORK_PLANS_API_PATH}/${encodeURIComponent(id)}`,
  );
}

export function encodeWorkPlanTarget(serverId: string, sessionName: string): string {
  return JSON.stringify([serverId, sessionName]);
}

export function decodeWorkPlanTarget(value: string): { serverId: string; sessionName: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const serverId = typeof parsed[0] === 'string' ? parsed[0].trim() : '';
    const sessionName = typeof parsed[1] === 'string' ? parsed[1].trim() : '';
    if (!serverId || !sessionName) return null;
    return { serverId, sessionName };
  } catch {
    return null;
  }
}

export function generateStableStepId(existingIds: Iterable<string> = []): string {
  const taken = new Set<string>(existingIds);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const raw = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `step_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
      : `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const id = raw.slice(0, WORK_PLAN_LIMITS.MAX_STEP_ID_CHARS);
    if (!taken.has(id)) return id;
  }
  return `step_${Date.now().toString(36)}_${Math.floor(Math.random() * 1_000_000)}`.slice(
    0,
    WORK_PLAN_LIMITS.MAX_STEP_ID_CHARS,
  );
}

export async function submitWorkPlan(
  input: SubmitWorkPlanInput,
  routingServerIdOverride?: string | null,
): Promise<{ plan: WorkPlanRecord; created: boolean; updated: boolean }> {
  const routingServerId = (input.serverId ?? routingServerIdOverride ?? '').trim();
  const path = routingServerId
    ? `${WORK_PLANS_API_PATH}?serverId=${encodeURIComponent(routingServerId)}`
    : WORK_PLANS_API_PATH;
  return apiFetch<{ plan: WorkPlanRecord; created: boolean; updated: boolean }>(path, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateWorkPlan(
  id: string,
  patch: UpdateWorkPlanInput,
): Promise<WorkPlanRecord> {
  const response = await apiFetch<{ plan: WorkPlanRecord }>(
    `${WORK_PLANS_API_PATH}/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
  return response.plan;
}

export async function markWorkPlanExecuted(
  id: string,
  input: MarkWorkPlanExecutedInput = {},
): Promise<MarkWorkPlanExecutedResult> {
  return apiFetch<MarkWorkPlanExecutedResult>(
    `${WORK_PLANS_API_PATH}/${encodeURIComponent(id)}/mark-executed`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function deleteWorkPlan(id: string): Promise<boolean> {
  const response = await apiFetch<{ ok?: boolean; deleted?: boolean }>(
    `${WORK_PLANS_API_PATH}/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return Boolean(response.deleted ?? response.ok);
}

export async function sendWorkPlanExecutionPrompt(
  serverId: string,
  sessionName: string,
  executionPrompt: string,
): Promise<void> {
  const trimmedServerId = serverId.trim();
  const trimmedSessionName = sessionName.trim();
  if (!trimmedServerId || !trimmedSessionName) {
    throw new Error('work_plan_missing_target_session');
  }
  await sendSessionViaHttp(trimmedServerId, {
    sessionName: trimmedSessionName,
    text: executionPrompt,
    deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND,
  });
}

/**
 * Transitions the plan (and optional target step) via `mark-executed`, then
 * dispatches the returned canonical execution prompt directly to the target session.
 * Never fires `session/send` when `serverId` or `sessionName` is missing, and
 * reports partial failures cleanly so callers can offer retry without re-marking.
 */
export async function executeWorkPlanInSession(
  plan: WorkPlanRecord,
  options: ExecuteWorkPlanInSessionOptions = {},
): Promise<ExecuteWorkPlanInSessionResult> {
  const targetServerId = (options.serverId ?? plan.serverId ?? '').trim();
  const targetSessionName = (options.sessionName ?? plan.sessionName ?? '').trim();
  if (!targetServerId || !targetSessionName) {
    return {
      ok: false,
      stage: 'missing_target',
      error: 'work_plan_missing_target_session',
    };
  }

  const trimmedInstruction = options.instruction?.trim();
  const executed = await markWorkPlanExecuted(plan.id, {
    ...(options.stepId ? { stepId: options.stepId } : {}),
    ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
  });

  try {
    await sendWorkPlanExecutionPrompt(targetServerId, targetSessionName, executed.executionPrompt);
    return {
      ok: true,
      plan: executed.plan,
      executionPrompt: executed.executionPrompt,
      targetServerId,
      targetSessionName,
    };
  } catch (err) {
    return {
      ok: false,
      stage: 'send_failed',
      plan: executed.plan,
      executionPrompt: executed.executionPrompt,
      targetServerId,
      targetSessionName,
      error: err instanceof Error && err.message ? err.message : 'work_plan_send_failed',
    };
  }
}
