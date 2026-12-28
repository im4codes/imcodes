import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import {
  WORK_PLAN_CADENCE_LIST,
  WORK_PLAN_LIMITS,
  WORK_PLAN_MCP_TOOLS,
  WORK_PLAN_MCP_TOOL_NAME_LIST,
  WORK_PLAN_STATUS_LIST,
  WORK_PLAN_STEP_STATUS_LIST,
  normalizeWorkPlanStepInputs,
  normalizeWorkPlanStepPatch,
  type UpdateWorkPlanInput,
  type WorkPlanCadence,
  type WorkPlanMcpToolName,
  type WorkPlanStatus,
  type WorkPlanStepInput,
  type WorkPlanStepPatch,
  type WorkPlanStepStatus,
} from '../../shared/work-plans.js';
import {
  hasUnsafeJsonbCodeUnit,
  normalizeDeliverableIds,
  normalizeWorkReportTags,
} from '../../shared/work-reports.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import {
  workPlanMcpDelete,
  workPlanMcpList,
  workPlanMcpSubmit,
  workPlanMcpUpdate,
  type WorkPlanMcpClientOptions,
} from './work-plan-mcp-client.js';

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

export interface WorkPlanMcpToolDeps {
  workPlanClientOptions?: WorkPlanMcpClientOptions;
  submitWorkPlan?: typeof workPlanMcpSubmit;
  updateWorkPlan?: typeof workPlanMcpUpdate;
  listWorkPlans?: typeof workPlanMcpList;
  deleteWorkPlan?: typeof workPlanMcpDelete;
}

const descriptions: Readonly<Record<WorkPlanMcpToolName, string>> = {
  [WORK_PLAN_MCP_TOOLS.SUBMIT]:
    'Create or idempotently upsert a structured Work Plan (goal, cadence, steps, tags, deliverables). Auto-binds caller server/session/project.',
  [WORK_PLAN_MCP_TOOLS.UPDATE]:
    'Update a Work Plan or patch a single step (status/note/title) to track execution progress.',
  [WORK_PLAN_MCP_TOOLS.LIST]:
    'Search and filter Work Plans with feedback report counts from linked Work Reports.',
  [WORK_PLAN_MCP_TOOLS.DELETE]:
    'Delete a Work Plan by id (linked reports and deliverables remain intact).',
};

const stepSchema = z.strictObject({
  id: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_STEP_ID_CHARS).optional(),
  title: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_STEP_TITLE_CHARS),
  detail: z.string().max(WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS).optional(),
  status: z.enum(WORK_PLAN_STEP_STATUS_LIST as [WorkPlanStepStatus, ...WorkPlanStepStatus[]]).optional(),
  note: z.string().max(WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS).optional(),
});

const stepPatchSchema = z.strictObject({
  stepId: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_STEP_ID_CHARS),
  title: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_STEP_TITLE_CHARS).optional(),
  detail: z.string().max(WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS).optional(),
  status: z.enum(WORK_PLAN_STEP_STATUS_LIST as [WorkPlanStepStatus, ...WorkPlanStepStatus[]]).optional(),
  note: z.string().max(WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS).optional(),
});

const schemas: Record<WorkPlanMcpToolName, z.ZodTypeAny> = {
  [WORK_PLAN_MCP_TOOLS.SUBMIT]: z.strictObject({
    title: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_TITLE_CHARS).optional(),
    goal: z.string().max(WORK_PLAN_LIMITS.MAX_GOAL_CHARS).optional(),
    cadence: z.enum(WORK_PLAN_CADENCE_LIST as [WorkPlanCadence, ...WorkPlanCadence[]]).optional(),
    status: z.enum(WORK_PLAN_STATUS_LIST as [WorkPlanStatus, ...WorkPlanStatus[]]).optional(),
    steps: z.array(stepSchema).max(WORK_PLAN_LIMITS.MAX_STEPS).optional(),
    deliverableIds: z.array(z.string().max(WORK_PLAN_LIMITS.MAX_ID_CHARS)).max(WORK_PLAN_LIMITS.MAX_DELIVERABLE_IDS).optional(),
    tags: z.array(z.string().max(WORK_PLAN_LIMITS.MAX_TAG_CHARS)).max(WORK_PLAN_LIMITS.MAX_TAGS).optional(),
    subjectKind: z.string().max(WORK_PLAN_LIMITS.MAX_SUBJECT_KIND_CHARS).optional(),
    subjectId: z.string().max(WORK_PLAN_LIMITS.MAX_SUBJECT_ID_CHARS).optional(),
    dedupKey: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_DEDUP_KEY_CHARS).optional(),
    planId: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_ID_CHARS).optional(),
    projectName: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_PROJECT_NAME_CHARS).optional(),
    sessionLabel: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_SESSION_LABEL_CHARS).optional(),
  }),
  [WORK_PLAN_MCP_TOOLS.UPDATE]: z.strictObject({
    planId: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_ID_CHARS),
    title: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_TITLE_CHARS).optional(),
    goal: z.string().max(WORK_PLAN_LIMITS.MAX_GOAL_CHARS).optional(),
    cadence: z.enum(WORK_PLAN_CADENCE_LIST as [WorkPlanCadence, ...WorkPlanCadence[]]).optional(),
    status: z.enum(WORK_PLAN_STATUS_LIST as [WorkPlanStatus, ...WorkPlanStatus[]]).optional(),
    steps: z.array(stepSchema).max(WORK_PLAN_LIMITS.MAX_STEPS).optional(),
    stepPatch: stepPatchSchema.optional(),
    deliverableIds: z.array(z.string().max(WORK_PLAN_LIMITS.MAX_ID_CHARS)).max(WORK_PLAN_LIMITS.MAX_DELIVERABLE_IDS).optional(),
    tags: z.array(z.string().max(WORK_PLAN_LIMITS.MAX_TAG_CHARS)).max(WORK_PLAN_LIMITS.MAX_TAGS).optional(),
    userNote: z.string().max(WORK_PLAN_LIMITS.MAX_USER_NOTE_CHARS).optional(),
    starred: z.boolean().optional(),
  }),
  [WORK_PLAN_MCP_TOOLS.LIST]: z.strictObject({
    q: z.string().max(WORK_PLAN_LIMITS.MAX_QUERY_CHARS).optional(),
    status: z.enum(WORK_PLAN_STATUS_LIST as [WorkPlanStatus, ...WorkPlanStatus[]]).optional(),
    cadence: z.enum(WORK_PLAN_CADENCE_LIST as [WorkPlanCadence, ...WorkPlanCadence[]]).optional(),
    starredOnly: z.boolean().optional(),
    serverId: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_ID_CHARS).optional(),
    projectName: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_PROJECT_NAME_CHARS).optional(),
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(1).max(WORK_PLAN_LIMITS.MAX_PAGE_SIZE).optional(),
  }),
  [WORK_PLAN_MCP_TOOLS.DELETE]: z.strictObject({
    id: z.string().min(1).max(WORK_PLAN_LIMITS.MAX_ID_CHARS),
  }),
};

function validation(message: string): ToolResult {
  return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message };
}

function forbidden(message: string): ToolResult {
  return { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN, message };
}

function firstValidationError(err: z.ZodError): string {
  const issue = err.issues[0];
  if (!issue) return 'invalid work plan input';
  const loc = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${loc}${issue.message}`;
}

function textArg(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function hasUnsafeString(value: string | undefined): boolean {
  return value !== undefined && hasUnsafeJsonbCodeUnit(value);
}

export function createWorkPlanMcpToolHandlers(
  caller: McpRuntimeCaller,
  deps: WorkPlanMcpToolDeps = {},
): Record<WorkPlanMcpToolName, ToolHandler> {
  const options = deps.workPlanClientOptions ?? {};
  const submitFn = deps.submitWorkPlan ?? workPlanMcpSubmit;
  const updateFn = deps.updateWorkPlan ?? workPlanMcpUpdate;
  const listFn = deps.listWorkPlans ?? workPlanMcpList;
  const deleteFn = deps.deleteWorkPlan ?? workPlanMcpDelete;

  const handlers: Record<WorkPlanMcpToolName, ToolHandler> = {
    [WORK_PLAN_MCP_TOOLS.SUBMIT]: async (input) => {
      const parsed = schemas[WORK_PLAN_MCP_TOOLS.SUBMIT].safeParse(input ?? {});
      if (!parsed.success) return validation(firstValidationError(parsed.error));
      const args = parsed.data as {
        title?: string;
        goal?: string;
        cadence?: WorkPlanCadence;
        status?: WorkPlanStatus;
        steps?: WorkPlanStepInput[];
        deliverableIds?: string[];
        tags?: string[];
        subjectKind?: string;
        subjectId?: string;
        dedupKey?: string;
        planId?: string;
        projectName?: string;
        sessionLabel?: string;
      };
      for (const [k, v] of [
        ['title', args.title],
        ['goal', args.goal],
        ['dedupKey', args.dedupKey],
        ['planId', args.planId],
        ['projectName', args.projectName],
        ['sessionLabel', args.sessionLabel],
        ['subjectKind', args.subjectKind],
        ['subjectId', args.subjectId],
      ] as const) {
        if (hasUnsafeString(v)) return validation(`${k} contains invalid characters`);
      }

      const planId = textArg(args.planId);
      const dedupKey = textArg(args.dedupKey);
      const title = textArg(args.title);
      if (args.title !== undefined && !title) return validation('title must be non-empty');
      if (!title && !planId && !dedupKey) {
        return validation('title is required when creating a work plan');
      }

      let steps: WorkPlanStepInput[] | undefined;
      if (args.steps !== undefined) {
        const normalized = normalizeWorkPlanStepInputs(args.steps);
        if (!normalized) return validation('steps are invalid');
        steps = normalized;
      }
      let tags: string[] | undefined;
      if (args.tags !== undefined) {
        const normalized = normalizeWorkReportTags(args.tags);
        if (!normalized) return validation('tags are invalid');
        tags = normalized;
      }
      let deliverableIds: string[] | undefined;
      if (args.deliverableIds !== undefined) {
        const normalized = normalizeDeliverableIds(args.deliverableIds);
        if (!normalized) return validation('deliverableIds are invalid');
        deliverableIds = normalized;
      }

      const includeOrigin = !planId;
      const explicitProjectName = textArg(args.projectName);
      return await submitFn({
        ...(planId ? { planId } : {}),
        ...(dedupKey ? { dedupKey } : {}),
        ...(title ? { title } : {}),
        ...(args.goal !== undefined ? { goal: args.goal.trim() } : {}),
        ...(args.cadence !== undefined ? { cadence: args.cadence } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(deliverableIds !== undefined ? { deliverableIds } : {}),
        ...(args.subjectKind !== undefined ? { subjectKind: textArg(args.subjectKind) ?? null } : {}),
        ...(args.subjectId !== undefined ? { subjectId: textArg(args.subjectId) ?? null } : {}),
        ...(args.sessionLabel !== undefined ? { sessionLabel: textArg(args.sessionLabel) ?? null } : {}),
        ...(includeOrigin ? {
          serverId: caller.serverId ?? null,
          sessionName: caller.sessionName ?? null,
          projectName: explicitProjectName ?? caller.projectName ?? null,
          projectDir: caller.projectRoot ?? null,
        } : (explicitProjectName !== undefined ? { projectName: explicitProjectName } : {})),
      }, options) as unknown as ToolResult;
    },

    [WORK_PLAN_MCP_TOOLS.UPDATE]: async (input) => {
      const parsed = schemas[WORK_PLAN_MCP_TOOLS.UPDATE].safeParse(input ?? {});
      if (!parsed.success) return validation(firstValidationError(parsed.error));
      const args = parsed.data as {
        planId: string;
        title?: string;
        goal?: string;
        cadence?: WorkPlanCadence;
        status?: WorkPlanStatus;
        steps?: WorkPlanStepInput[];
        stepPatch?: WorkPlanStepPatch;
        deliverableIds?: string[];
        tags?: string[];
        userNote?: string;
        starred?: boolean;
      };
      if (hasUnsafeString(args.planId) || hasUnsafeString(args.title) || hasUnsafeString(args.goal) || hasUnsafeString(args.userNote)) {
        return validation('input contains invalid characters');
      }
      const planId = textArg(args.planId);
      if (!planId) return validation('planId is required');

      let steps: WorkPlanStepInput[] | undefined;
      if (args.steps !== undefined) {
        const normalized = normalizeWorkPlanStepInputs(args.steps);
        if (!normalized) return validation('steps are invalid');
        steps = normalized;
      }
      let stepPatch: WorkPlanStepPatch | undefined;
      if (args.stepPatch !== undefined) {
        const normalized = normalizeWorkPlanStepPatch(args.stepPatch);
        if (!normalized) return validation('stepPatch is invalid');
        stepPatch = normalized;
      }
      let tags: string[] | undefined;
      if (args.tags !== undefined) {
        const normalized = normalizeWorkReportTags(args.tags);
        if (!normalized) return validation('tags are invalid');
        tags = normalized;
      }
      let deliverableIds: string[] | undefined;
      if (args.deliverableIds !== undefined) {
        const normalized = normalizeDeliverableIds(args.deliverableIds);
        if (!normalized) return validation('deliverableIds are invalid');
        deliverableIds = normalized;
      }

      const patch: UpdateWorkPlanInput = {
        ...(args.title !== undefined ? { title: args.title.trim() } : {}),
        ...(args.goal !== undefined ? { goal: args.goal.trim() } : {}),
        ...(args.cadence !== undefined ? { cadence: args.cadence } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(stepPatch ? { stepPatch } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(deliverableIds !== undefined ? { deliverableIds } : {}),
        ...(args.userNote !== undefined ? { userNote: args.userNote.trim() } : {}),
        ...(args.starred !== undefined ? { starred: args.starred } : {}),
      };
      return await updateFn(planId, patch, options) as unknown as ToolResult;
    },

    [WORK_PLAN_MCP_TOOLS.LIST]: async (input) => {
      const parsed = schemas[WORK_PLAN_MCP_TOOLS.LIST].safeParse(input ?? {});
      if (!parsed.success) return validation(firstValidationError(parsed.error));
      const args = parsed.data as {
        q?: string;
        status?: WorkPlanStatus;
        cadence?: WorkPlanCadence;
        starredOnly?: boolean;
        serverId?: string;
        projectName?: string;
        page?: number;
        pageSize?: number;
      };
      for (const [k, v] of [['q', args.q], ['serverId', args.serverId], ['projectName', args.projectName]] as const) {
        if (hasUnsafeString(v)) return validation(`${k} contains invalid characters`);
      }
      const serverId = textArg(args.serverId);
      if (caller.isParticipantTurn && caller.serverId && serverId && serverId !== caller.serverId) {
        return forbidden('participant caller cannot query another server');
      }
      return await listFn({
        ...(textArg(args.q) ? { q: textArg(args.q) } : {}),
        ...(args.status ? { status: args.status } : {}),
        ...(args.cadence ? { cadence: args.cadence } : {}),
        ...(args.starredOnly !== undefined ? { starredOnly: args.starredOnly } : {}),
        ...(serverId ? { serverId } : {}),
        ...(textArg(args.projectName) ? { projectName: textArg(args.projectName) } : {}),
        ...(args.page !== undefined ? { page: args.page } : {}),
        ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
      }, options) as unknown as ToolResult;
    },

    [WORK_PLAN_MCP_TOOLS.DELETE]: async (input) => {
      const parsed = schemas[WORK_PLAN_MCP_TOOLS.DELETE].safeParse(input ?? {});
      if (!parsed.success) return validation(firstValidationError(parsed.error));
      const rawId = (parsed.data as { id: string }).id;
      if (hasUnsafeString(rawId)) return validation('id contains invalid characters');
      const id = textArg(rawId);
      if (!id) return validation('id is required');
      return await deleteFn(id, options) as unknown as ToolResult;
    },
  };

  const wrapped = {} as Record<WorkPlanMcpToolName, ToolHandler>;
  for (const name of WORK_PLAN_MCP_TOOL_NAME_LIST) {
    wrapped[name] = async (input) => {
      try {
        return await handlers[name](input);
      } catch (err) {
        return {
          status: 'error',
          reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
          message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
        };
      }
    };
  }
  return wrapped;
}

function toolResult(result: ToolResult): CallToolResult {
  return {
    structuredContent: result,
    content: [{ type: 'text', text: JSON.stringify(result) }],
    isError: result.status === 'error',
  };
}

export function registerWorkPlanMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: WorkPlanMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = createWorkPlanMcpToolHandlers(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  for (const name of WORK_PLAN_MCP_TOOL_NAME_LIST) {
    registered.set(name, server.registerTool(name, {
      description: descriptions[name],
      inputSchema: schemas[name],
    }, async (args: unknown) => toolResult(await handlers[name](args))));
  }
  return registered;
}
