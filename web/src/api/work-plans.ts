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

async function fetchStatusUpTo(
  baseFilter: Omit<WorkPlanListFilter, 'status' | 'page' | 'pageSize'>,
  status: typeof WORK_PLAN_STATUSES.DRAFT | typeof WORK_PLAN_STATUSES.PAUSED,
  needed: number,
): Promise<{
  items: WorkPlanRecord[];
  total: number;
  counts: WorkPlanListResponse['counts'];
  groups: WorkPlanListResponse['groups'];
}> {
  const collected: WorkPlanRecord[] = [];
  const fixedPageSize = WORK_PLAN_LIMITS.MAX_PAGE_SIZE;
  let page = 1;
  let total = 0;
  let firstRes: WorkPlanListResponse | null = null;
  while (collected.length < needed) {
    const res = await listWorkPlans({
      ...baseFilter,
      status,
      page,
      pageSize: fixedPageSize,
    });
    if (!firstRes) firstRes = res;
    total = res.total;
    collected.push(...res.items);
    if (res.items.length < fixedPageSize || collected.length >= res.total) break;
    page += 1;
  }
  return {
    items: collected,
    total,
    counts: firstRes!.counts,
    groups: firstRes!.groups,
  };
}

/**
 * Matches the combined `draft + paused` KPI card exactly while keeping
 * server-side OFFSET pagination non-overlapping via fixed `MAX_PAGE_SIZE`.
 */
export async function listDraftAndPausedWorkPlans(
  filter: Omit<WorkPlanListFilter, 'status' | 'page' | 'pageSize'>,
  page: number,
  pageSize: number,
): Promise<WorkPlanListResponse> {
  const safePage = Math.max(1, Math.trunc(page));
  const safePageSize = Math.min(WORK_PLAN_LIMITS.MAX_PAGE_SIZE, Math.max(1, Math.trunc(pageSize)));
  const needed = safePage * safePageSize;

  const [draftRes, pausedRes] = await Promise.all([
    fetchStatusUpTo(filter, WORK_PLAN_STATUSES.DRAFT, needed),
    fetchStatusUpTo(filter, WORK_PLAN_STATUSES.PAUSED, needed),
  ]);

  const byId = new Map<string, WorkPlanRecord>();
  for (const item of [...draftRes.items, ...pausedRes.items]) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const merged = [...byId.values()].sort((a, b) => (
    b.updatedAt !== a.updatedAt ? b.updatedAt - a.updatedAt : b.id.localeCompare(a.id)
  ));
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

export async function submitWorkPlan(
  input: SubmitWorkPlanInput,
): Promise<{ plan: WorkPlanRecord; created: boolean; updated: boolean }> {
  const routingServerId = input.serverId?.trim();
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
