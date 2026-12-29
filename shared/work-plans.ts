import type { DeliverableRecord } from './deliverables.js';
import type {
  WorkReportAccessRole,
  WorkReportGroupInfo,
  WorkReportOutcome,
  WorkReportRecord,
  WorkReportViewScope,
} from './work-reports.js';
import { WORK_REPORT_MCP_TOOLS, hasUnsafeJsonbCodeUnit } from './work-reports.js';

export const WORK_PLANS_SUBPATH = '/work-plans' as const;
export const WORK_PLANS_API_PATH = '/api/work-plans' as const;
export const WORK_PLAN_SUBJECT_KIND = 'work_plan' as const;

export const WORK_PLAN_MCP_TOOLS = {
  SUBMIT: 'submit_work_plan',
  UPDATE: 'update_work_plan',
  LIST: 'list_work_plans',
  DELETE: 'delete_work_plan',
} as const;

export type WorkPlanMcpToolName =
  (typeof WORK_PLAN_MCP_TOOLS)[keyof typeof WORK_PLAN_MCP_TOOLS];

export const WORK_PLAN_MCP_TOOL_NAME_LIST: readonly WorkPlanMcpToolName[] = [
  WORK_PLAN_MCP_TOOLS.SUBMIT,
  WORK_PLAN_MCP_TOOLS.UPDATE,
  WORK_PLAN_MCP_TOOLS.LIST,
  WORK_PLAN_MCP_TOOLS.DELETE,
];

export const WORK_PLAN_STATUSES = {
  DRAFT: 'draft',
  PROPOSED: 'proposed',
  ACTIVE: 'active',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
} as const;

export type WorkPlanStatus =
  (typeof WORK_PLAN_STATUSES)[keyof typeof WORK_PLAN_STATUSES];

export const WORK_PLAN_STATUS_LIST: readonly WorkPlanStatus[] = [
  WORK_PLAN_STATUSES.DRAFT,
  WORK_PLAN_STATUSES.PROPOSED,
  WORK_PLAN_STATUSES.ACTIVE,
  WORK_PLAN_STATUSES.PAUSED,
  WORK_PLAN_STATUSES.COMPLETED,
  WORK_PLAN_STATUSES.CANCELLED,
];

export const WORK_PLAN_STEP_STATUSES = {
  PENDING: 'pending',
  IN_PROGRESS: 'in_progress',
  DONE: 'done',
  BLOCKED: 'blocked',
  SKIPPED: 'skipped',
} as const;

export type WorkPlanStepStatus =
  (typeof WORK_PLAN_STEP_STATUSES)[keyof typeof WORK_PLAN_STEP_STATUSES];

export const WORK_PLAN_STEP_STATUS_LIST: readonly WorkPlanStepStatus[] = [
  WORK_PLAN_STEP_STATUSES.PENDING,
  WORK_PLAN_STEP_STATUSES.IN_PROGRESS,
  WORK_PLAN_STEP_STATUSES.DONE,
  WORK_PLAN_STEP_STATUSES.BLOCKED,
  WORK_PLAN_STEP_STATUSES.SKIPPED,
];

export const WORK_PLAN_CADENCES = {
  ONE_SHOT: 'one_shot',
  RECURRING: 'recurring',
} as const;

export type WorkPlanCadence =
  (typeof WORK_PLAN_CADENCES)[keyof typeof WORK_PLAN_CADENCES];

export const WORK_PLAN_CADENCE_LIST: readonly WorkPlanCadence[] = [
  WORK_PLAN_CADENCES.ONE_SHOT,
  WORK_PLAN_CADENCES.RECURRING,
];

export const WORK_PLAN_ERRORS = {
  INVALID_PAYLOAD: 'invalid_payload',
  NOT_FOUND: 'not_found',
  FORBIDDEN: 'forbidden',
  DELIVERABLE_NOT_FOUND: 'deliverable_not_found',
  DELIVERABLE_FORBIDDEN: 'deliverable_forbidden',
} as const;

export type WorkPlanErrorCode =
  (typeof WORK_PLAN_ERRORS)[keyof typeof WORK_PLAN_ERRORS];

export const WORK_PLAN_LIMITS = {
  MAX_ID_CHARS: 128,
  MAX_TITLE_CHARS: 200,
  MAX_GOAL_CHARS: 4000,
  MAX_USER_NOTE_CHARS: 2000,
  MAX_DEDUP_KEY_CHARS: 255,
  MAX_QUERY_CHARS: 200,
  MAX_SERVER_NAME_CHARS: 255,
  MAX_SESSION_NAME_CHARS: 255,
  MAX_SESSION_LABEL_CHARS: 255,
  MAX_PROJECT_NAME_CHARS: 200,
  MAX_PROJECT_DIR_CHARS: 1024,
  MAX_SUBJECT_KIND_CHARS: 64,
  MAX_SUBJECT_ID_CHARS: 128,
  MAX_GROUP_ID_CHARS: 128,
  MAX_TAGS: 20,
  MAX_TAG_CHARS: 40,
  MAX_DELIVERABLE_IDS: 20,
  MAX_STEPS: 50,
  MAX_STEP_ID_CHARS: 64,
  MAX_STEP_TITLE_CHARS: 200,
  MAX_STEP_DETAIL_CHARS: 1000,
  MAX_INSTRUCTION_CHARS: 2000,
  MAX_FEEDBACK_REPORTS: 30,
  DEFAULT_PAGE_SIZE: 20,
  MAX_PAGE_SIZE: 100,
} as const;

export interface WorkPlanStepInput {
  id?: string;
  title: string;
  detail?: string;
  status?: WorkPlanStepStatus;
  note?: string;
}

export interface WorkPlanStep {
  id: string;
  title: string;
  detail?: string;
  status: WorkPlanStepStatus;
  note?: string;
}

export interface WorkPlanStepPatch {
  stepId: string;
  title?: string;
  detail?: string;
  status?: WorkPlanStepStatus;
  note?: string;
}

export interface WorkPlanStepCounts {
  total: number;
  pending: number;
  inProgress: number;
  done: number;
  blocked: number;
  skipped: number;
}

export interface WorkPlanFeedbackSummary {
  reportCount: number;
  latestReportId: string | null;
  latestReportTitle: string | null;
  latestReportOutcome: WorkReportOutcome | null;
  latestReportedAt: number | null;
  blockedReportCount: number;
}

export interface WorkPlanRecord {
  id: string;
  userId: string;
  ownerUserId: string;
  ownerDisplayName?: string | null;
  accessRole: WorkReportAccessRole;
  groupId?: string | null;
  groupName?: string | null;
  serverId: string | null;
  serverName: string | null;
  sessionName: string | null;
  sessionLabel: string | null;
  projectName: string | null;
  projectDir: string | null;
  title: string;
  goal: string;
  cadence: WorkPlanCadence;
  status: WorkPlanStatus;
  steps: WorkPlanStep[];
  stepCounts: WorkPlanStepCounts;
  deliverableIds: string[];
  linkedDeliverables: DeliverableRecord[];
  tags: string[];
  subjectKind: string | null;
  subjectId: string | null;
  dedupKey: string | null;
  starred: boolean;
  starredAt: number | null;
  userNote: string;
  feedbackSummary: WorkPlanFeedbackSummary;
  executedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorkPlanDetailResponse {
  plan: WorkPlanRecord;
  feedbackReports: WorkReportRecord[];
}

export interface WorkPlanProjectCount {
  projectName: string;
  count: number;
}

export interface WorkPlanCounts {
  total: number;
  draft: number;
  proposed: number;
  active: number;
  paused: number;
  completed: number;
  cancelled: number;
  starred: number;
  byProject: WorkPlanProjectCount[];
}

export interface WorkPlanListResponse {
  items: WorkPlanRecord[];
  total: number;
  page: number;
  pageSize: number;
  counts: WorkPlanCounts;
  groups: WorkReportGroupInfo[];
}

export interface WorkPlanListFilter {
  scope?: WorkReportViewScope;
  groupId?: string;
  ownerUserId?: string;
  q?: string;
  status?: WorkPlanStatus;
  cadence?: WorkPlanCadence;
  starredOnly?: boolean;
  serverId?: string;
  projectName?: string;
  page?: number;
  pageSize?: number;
  starredFirst?: boolean;
}

export interface SubmitWorkPlanInput {
  planId?: string;
  dedupKey?: string;
  serverId?: string | null;
  serverName?: string | null;
  sessionName?: string | null;
  sessionLabel?: string | null;
  projectName?: string | null;
  projectDir?: string | null;
  title?: string;
  goal?: string;
  cadence?: WorkPlanCadence;
  status?: WorkPlanStatus;
  steps?: WorkPlanStepInput[];
  deliverableIds?: string[];
  tags?: string[];
  subjectKind?: string | null;
  subjectId?: string | null;
  starred?: boolean;
  userNote?: string;
}

export interface UpdateWorkPlanInput {
  title?: string;
  goal?: string;
  cadence?: WorkPlanCadence;
  status?: WorkPlanStatus;
  steps?: WorkPlanStepInput[];
  stepPatch?: WorkPlanStepPatch;
  deliverableIds?: string[];
  tags?: string[];
  subjectKind?: string | null;
  subjectId?: string | null;
  starred?: boolean;
  userNote?: string;
}

export interface MarkWorkPlanExecutedInput {
  stepId?: string;
  instruction?: string;
}

export function isWorkPlanStatus(value: unknown): value is WorkPlanStatus {
  return typeof value === 'string' && (WORK_PLAN_STATUS_LIST as readonly string[]).includes(value);
}

export function isWorkPlanStepStatus(value: unknown): value is WorkPlanStepStatus {
  return typeof value === 'string' && (WORK_PLAN_STEP_STATUS_LIST as readonly string[]).includes(value);
}

export function isWorkPlanCadence(value: unknown): value is WorkPlanCadence {
  return typeof value === 'string' && (WORK_PLAN_CADENCE_LIST as readonly string[]).includes(value);
}

export function emptyWorkPlanFeedbackSummary(): WorkPlanFeedbackSummary {
  return {
    reportCount: 0,
    latestReportId: null,
    latestReportTitle: null,
    latestReportOutcome: null,
    latestReportedAt: null,
    blockedReportCount: 0,
  };
}

export function computeWorkPlanStepCounts(steps: readonly WorkPlanStep[]): WorkPlanStepCounts {
  const counts: WorkPlanStepCounts = {
    total: steps.length,
    pending: 0,
    inProgress: 0,
    done: 0,
    blocked: 0,
    skipped: 0,
  };
  for (const step of steps) {
    switch (step.status) {
      case WORK_PLAN_STEP_STATUSES.PENDING:
        counts.pending += 1;
        break;
      case WORK_PLAN_STEP_STATUSES.IN_PROGRESS:
        counts.inProgress += 1;
        break;
      case WORK_PLAN_STEP_STATUSES.DONE:
        counts.done += 1;
        break;
      case WORK_PLAN_STEP_STATUSES.BLOCKED:
        counts.blocked += 1;
        break;
      case WORK_PLAN_STEP_STATUSES.SKIPPED:
        counts.skipped += 1;
        break;
      default:
        counts.pending += 1;
    }
  }
  return counts;
}

export function normalizeWorkPlanStepInputs(raw: unknown): WorkPlanStepInput[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > WORK_PLAN_LIMITS.MAX_STEPS) return null;
  const seen = new Set<string>();
  const out: WorkPlanStepInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.title !== 'string' || hasUnsafeJsonbCodeUnit(rec.title)) return null;
    const title = rec.title.trim();
    if (!title || title.length > WORK_PLAN_LIMITS.MAX_STEP_TITLE_CHARS) return null;

    let explicitId: string | undefined;
    if (rec.id !== undefined && rec.id !== null) {
      if (typeof rec.id !== 'string' || hasUnsafeJsonbCodeUnit(rec.id)) return null;
      const trimmedId = rec.id.trim();
      if (!trimmedId || trimmedId.length > WORK_PLAN_LIMITS.MAX_STEP_ID_CHARS) return null;
      explicitId = trimmedId;
    }
    const effectiveId = explicitId ?? `step-${i + 1}`;
    if (seen.has(effectiveId)) return null;
    seen.add(effectiveId);

    let status: WorkPlanStepStatus | undefined;
    if (rec.status !== undefined) {
      if (!isWorkPlanStepStatus(rec.status)) return null;
      status = rec.status;
    }

    let detail: string | undefined;
    if (rec.detail !== undefined) {
      if (rec.detail === null) {
        detail = '';
      } else {
        if (typeof rec.detail !== 'string' || hasUnsafeJsonbCodeUnit(rec.detail)) return null;
        const trimmed = rec.detail.trim();
        if (trimmed.length > WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS) return null;
        detail = trimmed;
      }
    }

    let note: string | undefined;
    if (rec.note !== undefined) {
      if (rec.note === null) {
        note = '';
      } else {
        if (typeof rec.note !== 'string' || hasUnsafeJsonbCodeUnit(rec.note)) return null;
        const trimmed = rec.note.trim();
        if (trimmed.length > WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS) return null;
        note = trimmed;
      }
    }

    out.push({
      id: effectiveId,
      title,
      ...(status !== undefined ? { status } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }
  return out;
}

export function normalizeWorkPlanSteps(raw: unknown): WorkPlanStep[] | null {
  const inputs = normalizeWorkPlanStepInputs(raw);
  if (!inputs) return null;
  return inputs.map((step, i) => {
    const id = step.id ?? `step-${i + 1}`;
    const detail = step.detail?.trim() || undefined;
    const note = step.note?.trim() || undefined;
    return {
      id,
      title: step.title,
      status: step.status ?? WORK_PLAN_STEP_STATUSES.PENDING,
      ...(detail !== undefined ? { detail } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  });
}

/**
 * Merge incoming step inputs against existing stored steps by stable `id`.
 * Omitted optional fields (`status`, `detail`, `note`) preserve existing progress;
 * explicit values overwrite (empty `detail`/`note` clears); new step IDs default to `pending`.
 */
export function mergeWorkPlanSteps(
  existingSteps: readonly WorkPlanStep[],
  incomingSteps: readonly WorkPlanStepInput[],
): WorkPlanStep[] {
  const existingById = new Map<string, WorkPlanStep>();
  for (const step of existingSteps) {
    existingById.set(step.id, step);
  }
  return incomingSteps.map((inc, i) => {
    const id = inc.id ?? `step-${i + 1}`;
    const prev = existingById.get(id);
    const status = inc.status !== undefined
      ? inc.status
      : (prev?.status ?? WORK_PLAN_STEP_STATUSES.PENDING);
    const detail = (inc.detail !== undefined ? inc.detail.trim() : prev?.detail) || undefined;
    const note = (inc.note !== undefined ? inc.note.trim() : prev?.note) || undefined;
    return {
      id,
      title: inc.title,
      status,
      ...(detail !== undefined ? { detail } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  });
}

export function normalizeWorkPlanStepPatch(raw: unknown): WorkPlanStepPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.stepId !== 'string' || hasUnsafeJsonbCodeUnit(rec.stepId)) return null;
  const stepId = rec.stepId.trim();
  if (!stepId || stepId.length > WORK_PLAN_LIMITS.MAX_STEP_ID_CHARS) return null;

  const patch: WorkPlanStepPatch = { stepId };
  if (rec.title !== undefined) {
    if (typeof rec.title !== 'string' || hasUnsafeJsonbCodeUnit(rec.title)) return null;
    const title = rec.title.trim();
    if (!title || title.length > WORK_PLAN_LIMITS.MAX_STEP_TITLE_CHARS) return null;
    patch.title = title;
  }
  if (rec.detail !== undefined) {
    if (typeof rec.detail !== 'string' || hasUnsafeJsonbCodeUnit(rec.detail)) return null;
    if (rec.detail.trim().length > WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS) return null;
    patch.detail = rec.detail.trim();
  }
  if (rec.note !== undefined) {
    if (typeof rec.note !== 'string' || hasUnsafeJsonbCodeUnit(rec.note)) return null;
    if (rec.note.trim().length > WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS) return null;
    patch.note = rec.note.trim();
  }
  if (rec.status !== undefined) {
    if (!isWorkPlanStepStatus(rec.status)) return null;
    patch.status = rec.status;
  }
  return patch;
}

/**
 * Build a concise structured execution prompt when dispatching a Work Plan
 * (or a single step) to an agent session so progress and results loop back cleanly.
 */
export function buildWorkPlanExecutionPrompt(
  plan: Pick<WorkPlanRecord, 'id' | 'title' | 'goal' | 'cadence' | 'steps' | 'projectName'>,
  options: MarkWorkPlanExecutedInput = {},
): string {
  const lines: string[] = [
    `Execute Work Plan: ${plan.title} (id=${plan.id}, cadence=${plan.cadence})`,
  ];
  if (plan.projectName) {
    lines.push(`Project: ${plan.projectName}`);
  }
  if (plan.goal.trim()) {
    lines.push(`Goal: ${plan.goal.trim()}`);
  }

  const targetStep = options.stepId
    ? plan.steps.find((s) => s.id === options.stepId)
    : undefined;

  if (targetStep) {
    lines.push('', `Focus Step [${targetStep.id}] (${targetStep.status}): ${targetStep.title}`);
    if (targetStep.detail) lines.push(`  Detail: ${targetStep.detail}`);
  } else if (plan.steps.length > 0) {
    lines.push('', 'Steps:');
    for (const step of plan.steps) {
      lines.push(`- [${step.status}] ${step.id}: ${step.title}${step.detail ? ` — ${step.detail}` : ''}`);
    }
  }

  if (options.instruction?.trim()) {
    lines.push('', `Extra Instruction: ${options.instruction.trim()}`);
  }

  lines.push(
    '',
    'Feedback Loop (required):',
    `1. Update step progress via ${WORK_PLAN_MCP_TOOLS.UPDATE}(planId="${plan.id}", stepPatch={stepId, status, note}).`,
    `2. Report execution results back via ${WORK_REPORT_MCP_TOOLS.SUBMIT}(subjectKind="${WORK_PLAN_SUBJECT_KIND}", subjectId="${plan.id}", title=..., summary=..., outcome=...).`,
  );
  return lines.join('\n');
}
