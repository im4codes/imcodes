import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import {
  WORK_REPORT_CATEGORY_LIST,
  WORK_REPORT_LIMITS,
  WORK_REPORT_MCP_TOOLS,
  WORK_REPORT_MCP_TOOL_NAME_LIST,
  WORK_REPORT_METRIC_TONE_LIST,
  WORK_REPORT_OUTCOME_LIST,
  WORK_REPORT_REVIEW_STATUS_LIST,
  WORK_REPORT_SOURCE_KINDS,
  WORK_REPORT_SOURCE_KIND_LIST,
  hasUnsafeJsonbCodeUnit,
  normalizeDeliverableIds,
  normalizeWorkReportStructuredBody,
  normalizeWorkReportTags,
  type WorkReportCategory,
  type WorkReportMcpToolName,
  type WorkReportMetricTone,
  type WorkReportOutcome,
  type WorkReportReviewStatus,
  type WorkReportSourceKind,
  type WorkReportStructuredBody,
} from '../../shared/work-reports.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import {
  workReportMcpDelete,
  workReportMcpList,
  workReportMcpSubmit,
  type WorkReportMcpClientOptions,
} from './work-report-mcp-client.js';

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

export interface WorkReportMcpToolDeps {
  workReportClientOptions?: WorkReportMcpClientOptions;
  submitWorkReport?: typeof workReportMcpSubmit;
  listWorkReports?: typeof workReportMcpList;
  deleteWorkReport?: typeof workReportMcpDelete;
}

const descriptions: Readonly<Record<WorkReportMcpToolName, string>> = {
  [WORK_REPORT_MCP_TOOLS.SUBMIT]:
    'Submit a human-facing report (milestones, completed plans, real incidents, offline owner decisions; resolve via same dedupKey with category="task_result", outcome="success"). Reuse stable dedupKey (no random run IDs); skip queue census/heartbeats. Skip routine Q&A, internal task-pair/Brain states, and live ask_question prompts.',
  [WORK_REPORT_MCP_TOOLS.LIST]:
    'Search/filter work reports by text, category, outcome, review status, server, project, or time range.',
  [WORK_REPORT_MCP_TOOLS.DELETE]:
    'Delete a work report by id.',
};

const metricSchema = z.strictObject({
  label: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_METRIC_LABEL_CHARS),
  value: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_METRIC_VALUE_CHARS),
  tone: z.enum(WORK_REPORT_METRIC_TONE_LIST as [WorkReportMetricTone, ...WorkReportMetricTone[]]).optional(),
});

const schemas: Record<WorkReportMcpToolName, z.ZodTypeAny> = {
  [WORK_REPORT_MCP_TOOLS.SUBMIT]: z.strictObject({
    title: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_TITLE_CHARS).optional(),
    summary: z.string().max(WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS).optional(),
    category: z.enum(WORK_REPORT_CATEGORY_LIST as [WorkReportCategory, ...WorkReportCategory[]]).optional(),
    outcome: z.enum(WORK_REPORT_OUTCOME_LIST as [WorkReportOutcome, ...WorkReportOutcome[]]).optional(),
    metrics: z.array(metricSchema).max(WORK_REPORT_LIMITS.MAX_METRICS).optional(),
    highlights: z.array(z.string().max(WORK_REPORT_LIMITS.MAX_BULLET_CHARS)).max(WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION).optional(),
    risksOrDecisions: z.array(z.string().max(WORK_REPORT_LIMITS.MAX_BULLET_CHARS)).max(WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION).optional(),
    nextSteps: z.array(z.string().max(WORK_REPORT_LIMITS.MAX_BULLET_CHARS)).max(WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION).optional(),
    detailsMarkdown: z.string().max(WORK_REPORT_LIMITS.MAX_DETAIL_MARKDOWN_CHARS).optional(),
    deliverableIds: z.array(z.string().max(WORK_REPORT_LIMITS.MAX_ID_CHARS)).max(WORK_REPORT_LIMITS.MAX_DELIVERABLE_IDS).optional(),
    tags: z.array(z.string().max(WORK_REPORT_LIMITS.MAX_TAG_CHARS)).max(WORK_REPORT_LIMITS.MAX_TAGS).optional(),
    dedupKey: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS).optional(),
    reportId: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_ID_CHARS).optional(),
    sourceKind: z.enum(WORK_REPORT_SOURCE_KIND_LIST as [WorkReportSourceKind, ...WorkReportSourceKind[]]).optional(),
    sourceRef: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_SOURCE_REF_CHARS).optional(),
    subjectKind: z.string().max(WORK_REPORT_LIMITS.MAX_SUBJECT_KIND_CHARS).optional(),
    subjectId: z.string().max(WORK_REPORT_LIMITS.MAX_SUBJECT_ID_CHARS).optional(),
    reportedAt: z.number().int().safe().nonnegative().optional(),
    projectName: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_PROJECT_NAME_CHARS).optional(),
    sessionLabel: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_SESSION_LABEL_CHARS).optional(),
  }),
  [WORK_REPORT_MCP_TOOLS.LIST]: z.strictObject({
    q: z.string().max(WORK_REPORT_LIMITS.MAX_QUERY_CHARS).optional(),
    category: z.enum(WORK_REPORT_CATEGORY_LIST as [WorkReportCategory, ...WorkReportCategory[]]).optional(),
    outcome: z.enum(WORK_REPORT_OUTCOME_LIST as [WorkReportOutcome, ...WorkReportOutcome[]]).optional(),
    reviewStatus: z.enum(WORK_REPORT_REVIEW_STATUS_LIST as [WorkReportReviewStatus, ...WorkReportReviewStatus[]]).optional(),
    starredOnly: z.boolean().optional(),
    needsDecisionOnly: z.boolean().optional(),
    failedOrAttentionOnly: z.boolean().optional(),
    serverId: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_ID_CHARS).optional(),
    projectName: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_PROJECT_NAME_CHARS).optional(),
    fromTs: z.number().int().safe().nonnegative().optional(),
    toTs: z.number().int().safe().nonnegative().optional(),
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(1).max(WORK_REPORT_LIMITS.MAX_PAGE_SIZE).optional(),
  }),
  [WORK_REPORT_MCP_TOOLS.DELETE]: z.strictObject({
    id: z.string().min(1).max(WORK_REPORT_LIMITS.MAX_ID_CHARS),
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
  if (!issue) return 'invalid work report input';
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

export function createWorkReportMcpToolHandlers(
  caller: McpRuntimeCaller,
  deps: WorkReportMcpToolDeps = {},
): Record<WorkReportMcpToolName, ToolHandler> {
  const options = deps.workReportClientOptions ?? {};
  const submitFn = deps.submitWorkReport ?? workReportMcpSubmit;
  const listFn = deps.listWorkReports ?? workReportMcpList;
  const deleteFn = deps.deleteWorkReport ?? workReportMcpDelete;

  const handlers: Record<WorkReportMcpToolName, ToolHandler> = {
    [WORK_REPORT_MCP_TOOLS.SUBMIT]: async (input) => {
      const parsed = schemas[WORK_REPORT_MCP_TOOLS.SUBMIT].safeParse(input ?? {});
      if (!parsed.success) return validation(firstValidationError(parsed.error));
      const args = parsed.data as {
        title?: string;
        summary?: string;
        category?: WorkReportCategory;
        outcome?: WorkReportOutcome;
        metrics?: WorkReportStructuredBody['metrics'];
        highlights?: string[];
        risksOrDecisions?: string[];
        nextSteps?: string[];
        detailsMarkdown?: string;
        deliverableIds?: string[];
        tags?: string[];
        dedupKey?: string;
        reportId?: string;
        sourceKind?: WorkReportSourceKind;
        sourceRef?: string;
        subjectKind?: string;
        subjectId?: string;
        reportedAt?: number;
        projectName?: string;
        sessionLabel?: string;
      };

      for (const [k, v] of [
        ['title', args.title],
        ['summary', args.summary],
        ['dedupKey', args.dedupKey],
        ['reportId', args.reportId],
        ['sourceRef', args.sourceRef],
        ['subjectKind', args.subjectKind],
        ['subjectId', args.subjectId],
        ['projectName', args.projectName],
        ['sessionLabel', args.sessionLabel],
        ['detailsMarkdown', args.detailsMarkdown],
      ] as const) {
        if (hasUnsafeString(v)) return validation(`${k} contains invalid characters`);
      }

      const reportId = textArg(args.reportId);
      const dedupKey = textArg(args.dedupKey);
      const hasExistingTarget = Boolean(reportId || dedupKey);
      const title = textArg(args.title);
      if (args.title !== undefined && !title) return validation('title must be non-empty');
      if (!title && !hasExistingTarget) {
        return validation('title is required when creating a work report');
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

      const hasStructuredFields = args.metrics !== undefined
        || args.highlights !== undefined
        || args.risksOrDecisions !== undefined
        || args.nextSteps !== undefined
        || args.detailsMarkdown !== undefined;
      let structuredBody: WorkReportStructuredBody | undefined;
      if (hasStructuredFields) {
        const normalized = normalizeWorkReportStructuredBody({
          ...(args.metrics !== undefined ? { metrics: args.metrics } : {}),
          ...(args.highlights !== undefined ? { highlights: args.highlights } : {}),
          ...(args.risksOrDecisions !== undefined ? { risksOrDecisions: args.risksOrDecisions } : {}),
          ...(args.nextSteps !== undefined ? { nextSteps: args.nextSteps } : {}),
          ...(args.detailsMarkdown !== undefined ? { detailsMarkdown: args.detailsMarkdown } : {}),
        });
        if (!normalized) return validation('structured body fields are invalid');
        structuredBody = normalized;
      }

      const explicitProjectName = textArg(args.projectName);
      const sessionLabel = textArg(args.sessionLabel);
      const sourceRef = textArg(args.sourceRef);
      const includeOrigin = !reportId;

      return await submitFn({
        ...(reportId ? { reportId } : {}),
        ...(dedupKey ? { dedupKey } : {}),
        ...(title ? { title } : {}),
        ...(args.summary !== undefined ? { summary: args.summary.trim() } : {}),
        ...(args.category !== undefined ? { category: args.category } : {}),
        ...(args.outcome !== undefined ? { outcome: args.outcome } : {}),
        ...(structuredBody !== undefined ? { structuredBody } : {}),
        ...(deliverableIds !== undefined ? { deliverableIds } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(args.sourceKind !== undefined ? { sourceKind: args.sourceKind } : (includeOrigin ? { sourceKind: WORK_REPORT_SOURCE_KINDS.MCP } : {})),
        ...(sourceRef !== undefined ? { sourceRef } : {}),
        ...(args.subjectKind !== undefined ? { subjectKind: textArg(args.subjectKind) ?? null } : {}),
        ...(args.subjectId !== undefined ? { subjectId: textArg(args.subjectId) ?? null } : {}),
        ...(args.reportedAt !== undefined ? { reportedAt: args.reportedAt } : {}),
        ...(sessionLabel !== undefined ? { sessionLabel } : {}),
        ...(includeOrigin ? {
          serverId: caller.serverId ?? null,
          sessionName: caller.sessionName ?? null,
          projectName: explicitProjectName ?? caller.projectName ?? null,
          projectDir: caller.projectRoot ?? null,
        } : (explicitProjectName !== undefined ? { projectName: explicitProjectName } : {})),
      }, options) as unknown as ToolResult;
    },

    [WORK_REPORT_MCP_TOOLS.LIST]: async (input) => {
      const parsed = schemas[WORK_REPORT_MCP_TOOLS.LIST].safeParse(input ?? {});
      if (!parsed.success) return validation(firstValidationError(parsed.error));
      const args = parsed.data as {
        q?: string;
        category?: WorkReportCategory;
        outcome?: WorkReportOutcome;
        reviewStatus?: WorkReportReviewStatus;
        starredOnly?: boolean;
        needsDecisionOnly?: boolean;
        failedOrAttentionOnly?: boolean;
        serverId?: string;
        projectName?: string;
        fromTs?: number;
        toTs?: number;
        page?: number;
        pageSize?: number;
      };
      const q = textArg(args.q);
      const serverId = textArg(args.serverId);
      const projectName = textArg(args.projectName);
      for (const [k, v] of [['q', args.q], ['serverId', args.serverId], ['projectName', args.projectName]] as const) {
        if (hasUnsafeString(v)) return validation(`${k} contains invalid characters`);
      }
      if (caller.isParticipantTurn && caller.serverId && serverId && serverId !== caller.serverId) {
        return forbidden('participant caller cannot query another server');
      }
      if (args.fromTs !== undefined && args.toTs !== undefined && args.fromTs > args.toTs) {
        return validation('fromTs must be less than or equal to toTs');
      }
      return await listFn({
        ...(q ? { q } : {}),
        ...(args.category ? { category: args.category } : {}),
        ...(args.outcome ? { outcome: args.outcome } : {}),
        ...(args.reviewStatus ? { reviewStatus: args.reviewStatus } : {}),
        ...(args.starredOnly !== undefined ? { starredOnly: args.starredOnly } : {}),
        ...(args.needsDecisionOnly !== undefined ? { needsDecisionOnly: args.needsDecisionOnly } : {}),
        ...(args.failedOrAttentionOnly !== undefined ? { failedOrAttentionOnly: args.failedOrAttentionOnly } : {}),
        ...(serverId ? { serverId } : {}),
        ...(projectName ? { projectName } : {}),
        ...(args.fromTs !== undefined ? { fromTs: args.fromTs } : {}),
        ...(args.toTs !== undefined ? { toTs: args.toTs } : {}),
        ...(args.page !== undefined ? { page: args.page } : {}),
        ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
      }, options) as unknown as ToolResult;
    },

    [WORK_REPORT_MCP_TOOLS.DELETE]: async (input) => {
      const parsed = schemas[WORK_REPORT_MCP_TOOLS.DELETE].safeParse(input ?? {});
      if (!parsed.success) return validation(firstValidationError(parsed.error));
      const rawId = (parsed.data as { id: string }).id;
      if (hasUnsafeString(rawId)) return validation('id contains invalid characters');
      const id = textArg(rawId);
      if (!id) return validation('id is required');
      return await deleteFn(id, options) as unknown as ToolResult;
    },
  };

  const wrapped = {} as Record<WorkReportMcpToolName, ToolHandler>;
  for (const name of WORK_REPORT_MCP_TOOL_NAME_LIST) {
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

export function registerWorkReportMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: WorkReportMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = createWorkReportMcpToolHandlers(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  for (const name of WORK_REPORT_MCP_TOOL_NAME_LIST) {
    registered.set(name, server.registerTool(name, {
      description: descriptions[name],
      inputSchema: schemas[name],
    }, async (args: unknown) => toolResult(await handlers[name](args))));
  }
  return registered;
}
