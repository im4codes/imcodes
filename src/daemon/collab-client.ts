import {
  COLLAB_API_PATH,
  COLLAB_ERRORS,
  COLLAB_LIMITS,
  collabUtf8ByteLength,
  isValidCollabHistoryKind,
  type CollabDeliverPayload,
  type CollabFailedAttachment,
  type CollabHistorySummaryItem,
  type CollabHistoryToolEvent,
  type CollabPendingCursor,
  type CollabRelayedAttachment,
  type CollabRoutingHint,
  type CollabSelfServerSummary,
  type CollabSendOutcome,
  type CollabTargetServer,
  type CollabTaskDetail,
  type CollabTaskSummary,
} from '../../shared/cross-server-collab.js';
import type { SessionHistoryKind, SessionTextMessage } from '../../shared/session-history.js';
import {
  SESSION_CONTROL_COLLAB_PATHS,
  SESSION_CREATE_RPC_TIMEOUT_MS,
  SESSION_RENAME_CLIENT_TIMEOUT_MS,
  type CollabSessionCreateHttpRequest,
  type CollabSessionRenameHttpRequest,
  type SessionCreateResult,
  type SessionRenameResult,
} from '../../shared/session-mcp-control.js';
import { SHARED_MACHINE_AUTHORITY_FIELD } from '../../shared/shared-machine-authority.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import { loadDaemonCredential, type DaemonCredential } from './machine-mcp-deps.js';
import {
  DaemonSharedMachineAuthorityError,
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

const DEFAULT_COLLAB_HTTP_TIMEOUT_MS = 15_000;

export class CollabClientError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly candidates?: Array<{ name: string; serverId?: string; serverName?: string; projectName?: string; projectDir?: string }>;
  readonly routingHint?: CollabRoutingHint;

  constructor(
    code: string,
    message: string,
    extra?: {
      httpStatus?: number;
      candidates?: Array<{ name: string; serverId?: string; serverName?: string; projectName?: string; projectDir?: string }>;
      routingHint?: CollabRoutingHint;
    },
  ) {
    super(message);
    this.name = 'CollabClientError';
    this.code = code;
    this.httpStatus = extra?.httpStatus;
    this.candidates = extra?.candidates;
    this.routingHint = extra?.routingHint;
  }
}

export interface CollabClientDeps {
  loadCredential?: () => Promise<DaemonCredential | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  /** @deprecated No longer blocks participant turns; preserved only for test compatibility. */
  hasParticipantSharedMachineAuthority?: () => Promise<boolean>;
}

export interface CollabListTargetsParams {
  project?: string;
  callerProject?: string | null;
  callerProjectRoot?: string | null;
  sameProjectOnly?: boolean;
  includeOffline?: boolean;
  server?: string;
  sharedMachineAuthority?: string | null;
}

export interface CollabListTargetsResponse {
  sameProjectOnly: boolean;
  filterProject: string | null;
  selfServer?: CollabSelfServerSummary | null;
  servers: CollabTargetServer[];
}

export interface CollabListTasksParams {
  project?: string;
  callerProject?: string | null;
  callerProjectRoot?: string | null;
  sameProjectOnly?: boolean;
  includeSelf?: boolean;
  server?: string;
  taskStatus?: 'open' | 'all';
  limit?: number;
  sharedMachineAuthority?: string | null;
}

export interface CollabListTasksResponse {
  sameProjectOnly: boolean;
  filterProject: string | null;
  tasks: CollabTaskSummary[];
}

export interface CollabGetTaskParams {
  taskId: string;
  server?: string;
  targetServerId?: string;
  /** Internal sticky pod-routing hint only; never disambiguates ambiguous target names. */
  stickyServerId?: string;
  sharedMachineAuthority?: string | null;
}

export interface CollabGetTaskResponse {
  task: CollabTaskDetail;
}

export interface CollabSendParams {
  targetServer: string;
  targetServerId?: string;
  /** Internal sticky pod-routing hint only; never disambiguates ambiguous target names. */
  stickyServerId?: string;
  message: string;
  targetSession?: string;
  project?: string;
  fromSession?: string | null;
  fromProject?: string | null;
  fromProjectRoot?: string | null;
  correlationId?: string;
  replyToMessageId?: string;
  idempotencyKey?: string;
  files?: string[];
  relayedAttachments?: CollabRelayedAttachment[];
  sharedMachineAuthority?: string | null;
}

export interface CollabPendingPage {
  messages: CollabDeliverPayload[];
  hasMore: boolean;
  nextCursor: CollabPendingCursor | null;
}

export interface CollabSendResponse {
  status: CollabSendOutcome;
  messageId: string;
  correlationId: string;
  toServerId: string;
  toSession: string;
  deduplicated?: boolean;
  relayedFiles?: CollabRelayedAttachment[];
  failedFiles?: CollabFailedAttachment[];
}

export interface CollabGetSessionHistoryParams {
  targetServer?: string;
  targetServerId?: string;
  /** Internal sticky pod-routing hint only; never disambiguates ambiguous target names. */
  stickyServerId?: string;
  targetSession?: string;
  project?: string;
  callerProject?: string | null;
  callerProjectRoot?: string | null;
  kind?: SessionHistoryKind;
  limit?: number;
  sharedMachineAuthority?: string | null;
}

export interface CollabGetSessionHistoryResponse {
  targetServerId: string;
  targetServerName: string;
  sessionName: string;
  kind: SessionHistoryKind;
  requested: number;
  count: number;
  truncated?: boolean;
  messages?: SessionTextMessage[];
  items?: CollabHistorySummaryItem[];
  events?: CollabHistoryToolEvent[];
}

function normalizedBaseUrl(serverUrl: string): string {
  return serverUrl.replace(/\/+$/u, '');
}

async function requireCredential(deps: CollabClientDeps): Promise<DaemonCredential> {
  const load = deps.loadCredential ?? loadDaemonCredential;
  const creds = await load();
  if (!creds) {
    throw new CollabClientError(
      COLLAB_ERRORS.INVALID_REQUEST,
      'Daemon is not bound to a server (~/.imcodes/server.json missing)',
    );
  }
  return creds;
}

function normalizeHeadersRecord(rawHeaders: HeadersInit | undefined): Record<string, string> {
  if (!rawHeaders) return {};
  if (rawHeaders instanceof Headers) {
    const out: Record<string, string> = {};
    rawHeaders.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    const out: Record<string, string> = {};
    for (const [k, v] of rawHeaders) {
      out[k] = v;
    }
    return out;
  }
  return { ...rawHeaders };
}

function buildCollabHttpError(res: Response, parsed: Record<string, unknown> | null): CollabClientError {
  const code = typeof parsed?.error === 'string' && parsed.error
    ? parsed.error
    : COLLAB_ERRORS.INVALID_REQUEST;
  const message = typeof parsed?.message === 'string' && parsed.message
    ? parsed.message
    : `Collab request failed with HTTP ${res.status}`;
  const candidates = Array.isArray(parsed?.candidates)
    ? parsed.candidates.filter((c): c is { name: string; serverId?: string; serverName?: string; projectName?: string; projectDir?: string } =>
        Boolean(c && typeof c === 'object' && typeof (c as { name?: unknown }).name === 'string'),
      )
    : undefined;
  const rawHint = parsed?.routingHint;
  const routingHint: CollabRoutingHint | undefined = rawHint && typeof rawHint === 'object' && !Array.isArray(rawHint)
    && typeof (rawHint as { serverId?: unknown }).serverId === 'string'
    && (rawHint as { serverId: string }).serverId.trim()
    ? {
        serverId: (rawHint as { serverId: string }).serverId.trim(),
        ...(typeof (rawHint as { serverName?: unknown }).serverName === 'string'
          ? { serverName: (rawHint as { serverName: string }).serverName }
          : {}),
      }
    : undefined;
  return new CollabClientError(code, message, { httpStatus: res.status, candidates, routingHint });
}

async function parseCollabJsonRecord(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const raw = await res.json();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function setCollabQueryServerId(subpathWithQuery: string, serverId: string): string {
  const qIndex = subpathWithQuery.indexOf('?');
  const pathOnly = qIndex >= 0 ? subpathWithQuery.slice(0, qIndex) : subpathWithQuery;
  const params = new URLSearchParams(qIndex >= 0 ? subpathWithQuery.slice(qIndex + 1) : '');
  params.set('serverId', serverId);
  return `${pathOnly}?${params.toString()}`;
}

async function doCollabFetch<T>(
  deps: CollabClientDeps,
  creds: DaemonCredential,
  subpathWithQuery: string,
  init: RequestInit,
  options?: { sharedMachineAuthority?: string | null; omitTurnAuthority?: boolean },
): Promise<T> {
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_COLLAB_HTTP_TIMEOUT_MS;
  const extraHeaders = normalizeHeadersRecord(init.headers);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    if (options?.omitTurnAuthority) {
      const headers = await resolveDaemonServerAuthHeaders(
        { serverId: creds.serverId, token: creds.token, sharedMachineAuthority: null },
        { extraHeaders },
      );
      const res = await fetchFn(`${normalizedBaseUrl(creds.serverUrl)}${COLLAB_API_PATH}${subpathWithQuery}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      const parsed = await parseCollabJsonRecord(res);
      if (!res.ok) throw buildCollabHttpError(res, parsed);
      if (!parsed) {
        throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'Malformed response from collab server', {
          httpStatus: res.status,
        });
      }
      return parsed as unknown as T;
    }

    type AttemptOutcome =
      | { ok: true; data: T }
      | { ok: false; err: CollabClientError };

    const outcome = await withSharedMachineAuthorityRetry<AttemptOutcome>(
      {
        loadSharedMachineAuthority: deps.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: deps.refreshSharedMachineAuthority,
        ...(options?.sharedMachineAuthority !== undefined ? { initialAuthority: options.sharedMachineAuthority } : {}),
      },
      async (authority) => {
        const routedSubpath = authority
          ? setCollabQueryServerId(subpathWithQuery, creds.serverId)
          : subpathWithQuery;
        const headers = await resolveDaemonServerAuthHeaders(
          { serverId: creds.serverId, token: creds.token, sharedMachineAuthority: authority },
          { extraHeaders },
        );
        const res = await fetchFn(`${normalizedBaseUrl(creds.serverUrl)}${COLLAB_API_PATH}${routedSubpath}`, {
          ...init,
          headers,
          signal: controller.signal,
        });
        const parsed = await parseCollabJsonRecord(res);
        if (!res.ok) {
          return {
            result: { ok: false, err: buildCollabHttpError(res, parsed) },
            authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, parsed),
          };
        }
        if (!parsed) {
          return {
            result: {
              ok: false,
              err: new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'Malformed response from collab server', {
                httpStatus: res.status,
              }),
            },
            authorityInvalidated: false,
          };
        }
        return {
          result: { ok: true, data: parsed as unknown as T },
          authorityInvalidated: false,
        };
      },
    );
    if (!outcome.ok) throw outcome.err;
    return outcome.data;
  } catch (err) {
    if (err instanceof CollabClientError) throw err;
    if (err instanceof DaemonSharedMachineAuthorityError) {
      throw new CollabClientError(COLLAB_ERRORS.PARTICIPANT_FORBIDDEN, err.message, { httpStatus: 403 });
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new CollabClientError('control_plane_unavailable', `Collab transport failed: ${message}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function collabListTargets(
  params: CollabListTargetsParams = {},
  deps: CollabClientDeps = {},
): Promise<CollabListTargetsResponse> {
  const creds = await requireCredential(deps);
  const query = new URLSearchParams({ serverId: creds.serverId });
  if (params.project?.trim()) query.set('project', params.project.trim());
  if (params.callerProject?.trim()) query.set('callerProject', params.callerProject.trim());
  if (params.callerProjectRoot?.trim()) query.set('callerProjectRoot', params.callerProjectRoot.trim());
  if (params.sameProjectOnly !== undefined) query.set('sameProjectOnly', String(params.sameProjectOnly));
  if (params.includeOffline !== undefined) query.set('includeOffline', String(params.includeOffline));
  if (params.server?.trim()) query.set('server', params.server.trim());
  const suffix = query.toString() ? `/targets?${query.toString()}` : '/targets';
  const raw = await doCollabFetch<{
    sameProjectOnly?: boolean;
    filterProject?: string | null;
    selfServer?: CollabSelfServerSummary | null;
    servers?: CollabTargetServer[];
  }>(
    deps,
    creds,
    suffix,
    { method: 'GET' },
    params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : undefined,
  );
  const selfServer = raw.selfServer && typeof raw.selfServer === 'object' && typeof raw.selfServer.serverId === 'string'
    ? raw.selfServer
    : undefined;
  return {
    sameProjectOnly: Boolean(raw.sameProjectOnly),
    filterProject: typeof raw.filterProject === 'string' ? raw.filterProject : null,
    ...(selfServer !== undefined ? { selfServer } : {}),
    servers: Array.isArray(raw.servers) ? raw.servers : [],
  };
}

export async function collabListTasks(
  params: CollabListTasksParams = {},
  deps: CollabClientDeps = {},
): Promise<CollabListTasksResponse> {
  const creds = await requireCredential(deps);
  const query = new URLSearchParams({ serverId: creds.serverId });
  if (params.project?.trim()) query.set('project', params.project.trim());
  if (params.callerProject?.trim()) query.set('callerProject', params.callerProject.trim());
  if (params.callerProjectRoot?.trim()) query.set('callerProjectRoot', params.callerProjectRoot.trim());
  if (params.sameProjectOnly !== undefined) query.set('sameProjectOnly', String(params.sameProjectOnly));
  if (params.includeSelf !== undefined) query.set('includeSelf', String(params.includeSelf));
  if (params.server?.trim()) query.set('server', params.server.trim());
  if (params.taskStatus) query.set('status', params.taskStatus);
  if (typeof params.limit === 'number' && Number.isInteger(params.limit)) {
    query.set('limit', String(params.limit));
  }
  const suffix = query.toString() ? `/tasks?${query.toString()}` : '/tasks';
  const raw = await doCollabFetch<{
    sameProjectOnly?: boolean;
    filterProject?: string | null;
    tasks?: CollabTaskSummary[];
  }>(
    deps,
    creds,
    suffix,
    { method: 'GET' },
    params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : undefined,
  );
  return {
    sameProjectOnly: Boolean(raw.sameProjectOnly),
    filterProject: typeof raw.filterProject === 'string' ? raw.filterProject : null,
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
  };
}

export async function collabGetTask(
  params: CollabGetTaskParams,
  deps: CollabClientDeps = {},
): Promise<CollabGetTaskResponse> {
  const taskId = params.taskId.trim();
  if (!taskId || taskId.length > COLLAB_LIMITS.MAX_ID_CHARS) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'taskId is required');
  }
  const serverRef = params.server?.trim() ?? '';
  const explicitTargetId = params.targetServerId?.trim() ?? '';
  if (serverRef.length > COLLAB_LIMITS.MAX_SERVER_CHARS || explicitTargetId.length > COLLAB_LIMITS.MAX_SERVER_CHARS) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'server identifier exceeds maximum length');
  }

  const creds = await requireCredential(deps);
  let stickyServerId = explicitTargetId || (params.stickyServerId?.trim() ?? '');
  if (!stickyServerId && serverRef && serverRef === creds.serverId) {
    stickyServerId = creds.serverId;
  }

  if (!explicitTargetId && !stickyServerId && serverRef) {
    try {
      const targetLookup = await collabListTargets(
        {
          sameProjectOnly: false,
          includeOffline: true,
          server: serverRef,
          ...(params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : {}),
        },
        deps,
      );
      const exactIdMatch = targetLookup.servers.filter((s) => s.serverId === serverRef);
      const matched = exactIdMatch.length > 0
        ? exactIdMatch
        : targetLookup.servers.filter((s) => s.serverName.trim().toLowerCase() === serverRef.toLowerCase());
      if (matched.length === 1) {
        stickyServerId = matched[0]!.serverId;
      } else if (matched.length > 1) {
        throw new CollabClientError(
          COLLAB_ERRORS.TARGET_AMBIGUOUS,
          `Multiple servers named "${serverRef}"; specify exact serverId`,
          {
            httpStatus: 409,
            candidates: matched.map((s) => ({
              name: `${s.serverName} (${s.serverId})`,
              serverId: s.serverId,
              serverName: s.serverName,
            })),
          },
        );
      }
    } catch (err) {
      if (err instanceof CollabClientError && (
        err.code === COLLAB_ERRORS.TARGET_AMBIGUOUS
        || err.code === COLLAB_ERRORS.SOURCE_SHARED_BLOCKED
        || err.code === COLLAB_ERRORS.CONTROLLED_BLOCKED
        || err.code === COLLAB_ERRORS.PARTICIPANT_FORBIDDEN
      )) {
        throw err;
      }
      // Fall through to authoritative /task server resolution (handles self server & taskId lookup).
    }
  }

  const fetchTaskOnce = async (currentStickyId: string): Promise<{ task?: CollabTaskDetail; routingHint?: CollabRoutingHint }> => {
    const query = new URLSearchParams({ taskId });
    if (currentStickyId) query.set('serverId', currentStickyId);
    if (explicitTargetId) query.set('targetServerId', explicitTargetId);
    if (serverRef) query.set('server', serverRef);
    return doCollabFetch<{ task?: CollabTaskDetail; routingHint?: CollabRoutingHint }>(
      deps,
      creds,
      `/task?${query.toString()}`,
      { method: 'GET' },
      params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : undefined,
    );
  };

  let raw: { task?: CollabTaskDetail; routingHint?: CollabRoutingHint };
  try {
    raw = await fetchTaskOnce(stickyServerId);
    const hintId = raw.routingHint?.serverId?.trim();
    if (hintId && hintId !== stickyServerId) {
      raw = await fetchTaskOnce(hintId);
    }
  } catch (err) {
    if (err instanceof CollabClientError && err.routingHint?.serverId && err.routingHint.serverId !== stickyServerId) {
      raw = await fetchTaskOnce(err.routingHint.serverId);
    } else {
      throw err;
    }
  }

  if (!raw.task || typeof raw.task !== 'object') {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'Malformed response from collab task endpoint');
  }
  return { task: raw.task };
}

export async function collabSendMessage(
  params: CollabSendParams,
  deps: CollabClientDeps = {},
): Promise<CollabSendResponse> {
  const targetServer = params.targetServer.trim();
  if (!targetServer) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'targetServer is required');
  }
  if (!params.message.trim()) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'message must be non-empty');
  }
  if (collabUtf8ByteLength(params.message) > COLLAB_LIMITS.MAX_BODY_BYTES) {
    throw new CollabClientError(
      COLLAB_ERRORS.BODY_TOO_LARGE,
      `message exceeds ${COLLAB_LIMITS.MAX_BODY_BYTES} byte limit`,
    );
  }
  const creds = await requireCredential(deps);
  const stickyServer = (params.targetServerId?.trim() || params.stickyServerId?.trim() || targetServer);
  const query = new URLSearchParams({ serverId: stickyServer });
  const raw = await doCollabFetch<{
    status: CollabSendOutcome;
    messageId: string;
    correlationId: string;
    toServerId: string;
    toSession: string;
    deduplicated?: boolean;
  }>(
    deps,
    creds,
    `/messages?${query.toString()}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetServer,
        ...(params.targetServerId?.trim() ? { targetServerId: params.targetServerId.trim() } : {}),
        message: params.message,
        ...(params.targetSession?.trim() ? { targetSession: params.targetSession.trim() } : {}),
        ...(params.project?.trim() ? { project: params.project.trim() } : {}),
        ...(params.fromSession?.trim() ? { fromSession: params.fromSession.trim() } : {}),
        ...(params.fromProject?.trim() ? { fromProject: params.fromProject.trim() } : {}),
        ...(params.fromProjectRoot?.trim() ? { fromProjectRoot: params.fromProjectRoot.trim() } : {}),
        ...(params.correlationId?.trim() ? { correlationId: params.correlationId.trim() } : {}),
        ...(params.replyToMessageId?.trim() ? { replyToMessageId: params.replyToMessageId.trim() } : {}),
        ...(params.idempotencyKey?.trim() ? { idempotencyKey: params.idempotencyKey.trim() } : {}),
      }),
    },
    params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : undefined,
  );
  return {
    status: raw.status,
    messageId: raw.messageId,
    correlationId: raw.correlationId,
    toServerId: raw.toServerId,
    toSession: raw.toSession,
    ...(raw.deduplicated ? { deduplicated: true } : {}),
    ...(params.relayedAttachments && params.relayedAttachments.length > 0 ? { relayedFiles: params.relayedAttachments } : {}),
  };
}

export async function collabFetchPendingMessages(
  limitOrOptions: number | { limit?: number; cursor?: CollabPendingCursor | null } = COLLAB_LIMITS.DEFAULT_PENDING_LIMIT,
  deps: CollabClientDeps = {},
): Promise<CollabPendingPage> {
  const creds = await requireCredential(deps);
  const opts = typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions;
  const limit = opts.limit ?? COLLAB_LIMITS.DEFAULT_PENDING_LIMIT;
  const query = new URLSearchParams({
    serverId: creds.serverId,
    limit: String(limit),
  });
  if (opts.cursor) {
    query.set('cursorCreatedAt', String(opts.cursor.createdAt));
    query.set('cursorId', opts.cursor.id);
  }
  const raw = await doCollabFetch<{
    messages?: CollabDeliverPayload[];
    hasMore?: boolean;
    nextCursor?: CollabPendingCursor | null;
  }>(
    deps,
    creds,
    `/messages/pending?${query.toString()}`,
    { method: 'GET' },
    { omitTurnAuthority: true },
  );
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  const nextCursor = raw.nextCursor && typeof raw.nextCursor.createdAt === 'number' && typeof raw.nextCursor.id === 'string'
    ? raw.nextCursor
    : null;
  return {
    messages,
    hasMore: Boolean(raw.hasMore && nextCursor),
    nextCursor,
  };
}

export async function collabAckMessageHttp(
  messageId: string,
  deps: CollabClientDeps = {},
): Promise<void> {
  const trimmed = messageId.trim();
  if (!trimmed) return;
  const creds = await requireCredential(deps);
  const query = new URLSearchParams({ serverId: creds.serverId });
  await doCollabFetch(
    deps,
    creds,
    `/messages/${encodeURIComponent(trimmed)}/ack?${query.toString()}`,
    { method: 'POST' },
    { omitTurnAuthority: true },
  );
}

export interface CollabRedeemResult {
  messageId: string;
  requiresParticipantTurn: boolean;
  sharedActor?: SharedActorEnvelope;
  [SHARED_MACHINE_AUTHORITY_FIELD]?: string;
}

export async function collabRedeemInboundMessage(
  messageId: string,
  deps: CollabClientDeps = {},
): Promise<CollabRedeemResult> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'messageId is required');
  }
  const creds = await requireCredential(deps);
  const query = new URLSearchParams({ serverId: creds.serverId });
  return doCollabFetch<CollabRedeemResult>(
    deps,
    creds,
    `/messages/${encodeURIComponent(trimmed)}/redeem?${query.toString()}`,
    { method: 'POST' },
    { omitTurnAuthority: true },
  );
}

export async function collabGetSessionHistory(
  params: CollabGetSessionHistoryParams,
  deps: CollabClientDeps = {},
): Promise<CollabGetSessionHistoryResponse> {
  const targetServer = params.targetServer?.trim() ?? '';
  const explicitTargetId = params.targetServerId?.trim() ?? '';
  if (!targetServer && !explicitTargetId) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'targetServer or targetServerId is required');
  }
  const kind = params.kind ?? 'text';
  if (!isValidCollabHistoryKind(kind)) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'kind must be text, summary, or tool');
  }
  const limit = params.limit ?? COLLAB_LIMITS.DEFAULT_HISTORY_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > COLLAB_LIMITS.MAX_HISTORY_LIMIT) {
    throw new CollabClientError(
      COLLAB_ERRORS.INVALID_REQUEST,
      `limit must be an integer in [1, ${COLLAB_LIMITS.MAX_HISTORY_LIMIT}]`,
    );
  }

  const creds = await requireCredential(deps);
  let stickyServerId = explicitTargetId || (params.stickyServerId?.trim() ?? '');
  if (!explicitTargetId && !stickyServerId) {
    try {
      const targetLookup = await collabListTargets(
        {
          sameProjectOnly: false,
          includeOffline: true,
          server: targetServer,
          ...(params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : {}),
        },
        deps,
      );
      const exactIdMatch = targetLookup.servers.filter((s) => s.serverId === targetServer);
      const matched = exactIdMatch.length > 0
        ? exactIdMatch
        : targetLookup.servers.filter((s) => s.serverName.trim().toLowerCase() === targetServer.toLowerCase());
      if (matched.length === 1) {
        stickyServerId = matched[0]!.serverId;
      } else if (matched.length > 1) {
        throw new CollabClientError(
          COLLAB_ERRORS.TARGET_AMBIGUOUS,
          `Multiple servers named "${targetServer}"; specify exact serverId`,
          { httpStatus: 409 },
        );
      }
    } catch (err) {
      if (err instanceof CollabClientError && (
        err.code === COLLAB_ERRORS.TARGET_AMBIGUOUS
        || err.code === COLLAB_ERRORS.SOURCE_SHARED_BLOCKED
        || err.code === COLLAB_ERRORS.CONTROLLED_BLOCKED
        || err.code === COLLAB_ERRORS.PARTICIPANT_FORBIDDEN
      )) {
        throw err;
      }
      // Fall through to authoritative /session-history check for shared/controlled/unknown targets.
    }
  }

  const query = new URLSearchParams({
    serverId: stickyServerId || targetServer,
    kind,
    limit: String(limit),
  });
  if (targetServer) query.set('targetServer', targetServer);
  if (explicitTargetId) query.set('targetServerId', explicitTargetId);
  if (params.targetSession?.trim()) query.set('targetSession', params.targetSession.trim());
  if (params.project?.trim()) query.set('project', params.project.trim());
  if (params.callerProject?.trim()) query.set('callerProject', params.callerProject.trim());
  if (params.callerProjectRoot?.trim()) query.set('callerProjectRoot', params.callerProjectRoot.trim());

  const raw = await doCollabFetch<{
    targetServerId?: string;
    targetServerName?: string;
    sessionName?: string;
    kind?: SessionHistoryKind;
    requested?: number;
    count?: number;
    truncated?: boolean;
    messages?: SessionTextMessage[];
    items?: CollabHistorySummaryItem[];
    events?: CollabHistoryToolEvent[];
  }>(
    deps,
    creds,
    `/session-history?${query.toString()}`,
    { method: 'GET' },
    params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : undefined,
  );

  const resolvedKind = isValidCollabHistoryKind(raw.kind) ? raw.kind : kind;
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  const items = Array.isArray(raw.items) ? raw.items : [];
  const events = Array.isArray(raw.events) ? raw.events : [];
  const count = typeof raw.count === 'number'
    ? raw.count
    : resolvedKind === 'summary'
      ? items.length
      : resolvedKind === 'tool'
        ? events.length
        : messages.length;
  return {
    targetServerId: typeof raw.targetServerId === 'string' && raw.targetServerId ? raw.targetServerId : (stickyServerId || targetServer),
    targetServerName: typeof raw.targetServerName === 'string' && raw.targetServerName ? raw.targetServerName : (targetServer || stickyServerId),
    sessionName: typeof raw.sessionName === 'string' ? raw.sessionName : (params.targetSession?.trim() || ''),
    kind: resolvedKind,
    requested: typeof raw.requested === 'number' ? raw.requested : limit,
    count,
    ...(raw.truncated ? { truncated: true } : {}),
    ...(resolvedKind === 'text' ? { messages } : {}),
    ...(resolvedKind === 'summary' ? { items } : {}),
    ...(resolvedKind === 'tool' ? { events } : {}),
  };
}

async function resolveStickyTargetServerId(
  targetServer: string,
  explicitTargetId: string,
  sharedMachineAuthority: string | undefined,
  deps: CollabClientDeps,
): Promise<string> {
  if (explicitTargetId) return explicitTargetId;
  if (!targetServer) return '';
  try {
    const targetLookup = await collabListTargets(
      {
        sameProjectOnly: false,
        includeOffline: true,
        server: targetServer,
        ...(sharedMachineAuthority !== undefined ? { sharedMachineAuthority } : {}),
      },
      deps,
    );
    const exactIdMatch = targetLookup.servers.filter((s) => s.serverId === targetServer);
    const matched = exactIdMatch.length > 0
      ? exactIdMatch
      : targetLookup.servers.filter((s) => s.serverName.trim().toLowerCase() === targetServer.toLowerCase());
    if (matched.length === 1) {
      return matched[0]!.serverId;
    }
    if (matched.length > 1) {
      throw new CollabClientError(
        COLLAB_ERRORS.TARGET_AMBIGUOUS,
        `Multiple servers named "${targetServer}"; specify exact serverId`,
        { httpStatus: 409 },
      );
    }
  } catch (err) {
    if (err instanceof CollabClientError && (
      err.code === COLLAB_ERRORS.TARGET_AMBIGUOUS
      || err.code === COLLAB_ERRORS.SOURCE_SHARED_BLOCKED
      || err.code === COLLAB_ERRORS.CONTROLLED_BLOCKED
      || err.code === COLLAB_ERRORS.PARTICIPANT_FORBIDDEN
    )) {
      throw err;
    }
    // Fall through to authoritative server-side check.
  }
  return '';
}

export async function collabRenameSession(
  params: CollabSessionRenameHttpRequest,
  deps: CollabClientDeps = {},
): Promise<SessionRenameResult> {
  const targetServer = params.targetServer?.trim() ?? '';
  const explicitTargetId = params.targetServerId?.trim() ?? '';
  if (!targetServer && !explicitTargetId) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'targetServer or targetServerId is required');
  }
  const creds = await requireCredential(deps);
  const stickyServerId = await resolveStickyTargetServerId(
    targetServer,
    explicitTargetId,
    params.sharedMachineAuthority,
    deps,
  );
  const effectiveDeps: CollabClientDeps = {
    ...deps,
    timeoutMs: Math.max(deps.timeoutMs ?? 0, SESSION_RENAME_CLIENT_TIMEOUT_MS),
  };
  const subpath = setCollabQueryServerId(
    SESSION_CONTROL_COLLAB_PATHS.RENAME,
    stickyServerId || creds.serverId,
  );
  const raw = await doCollabFetch<Record<string, unknown>>(
    effectiveDeps,
    creds,
    subpath,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetSession: params.targetSession,
        label: params.label,
        ...(targetServer ? { targetServer } : {}),
        ...(explicitTargetId ? { targetServerId: explicitTargetId } : {}),
        ...(params.callerProject ? { callerProject: params.callerProject } : {}),
        ...(params.callerProjectRoot ? { callerProjectRoot: params.callerProjectRoot } : {}),
        ...(params.callerSessionName ? { callerSessionName: params.callerSessionName } : {}),
      }),
    },
    params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : undefined,
  );
  if (raw.ok === false) {
    return {
      ok: false,
      error: typeof raw.error === 'string' ? raw.error : COLLAB_ERRORS.INVALID_REQUEST,
      message: typeof raw.message === 'string' ? raw.message : 'Remote session rename failed',
    };
  }
  return {
    ok: true,
    sessionName: typeof raw.sessionName === 'string' ? raw.sessionName : params.targetSession,
    sessionKind: raw.sessionKind === 'sub' ? 'sub' : 'main',
    label: typeof raw.label === 'string' ? raw.label : null,
    ...(typeof raw.targetServerId === 'string' ? { serverId: raw.targetServerId } : {}),
    ...(typeof raw.targetServerName === 'string' ? { serverName: raw.targetServerName } : {}),
  };
}

export async function collabCreateSession(
  params: CollabSessionCreateHttpRequest,
  deps: CollabClientDeps = {},
): Promise<SessionCreateResult> {
  const targetServer = params.targetServer?.trim() ?? '';
  const explicitTargetId = params.targetServerId?.trim() ?? '';
  if (!targetServer && !explicitTargetId) {
    throw new CollabClientError(COLLAB_ERRORS.INVALID_REQUEST, 'targetServer or targetServerId is required');
  }
  const creds = await requireCredential(deps);
  const stickyServerId = await resolveStickyTargetServerId(
    targetServer,
    explicitTargetId,
    params.sharedMachineAuthority,
    deps,
  );
  const effectiveDeps: CollabClientDeps = {
    ...deps,
    timeoutMs: Math.max(deps.timeoutMs ?? 0, SESSION_CREATE_RPC_TIMEOUT_MS + 10_000),
  };
  const subpath = setCollabQueryServerId(
    SESSION_CONTROL_COLLAB_PATHS.CREATE,
    stickyServerId || creds.serverId,
  );
  const raw = await doCollabFetch<Record<string, unknown>>(
    effectiveDeps,
    creds,
    subpath,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: params.project,
        ...(params.dir !== undefined ? { dir: params.dir } : {}),
        ...(params.agentType ? { agentType: params.agentType } : {}),
        ...('label' in params && params.label !== undefined ? { label: params.label } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
        ...(targetServer ? { targetServer } : {}),
        ...(explicitTargetId ? { targetServerId: explicitTargetId } : {}),
        ...(params.callerProject ? { callerProject: params.callerProject } : {}),
        ...(params.callerProjectRoot ? { callerProjectRoot: params.callerProjectRoot } : {}),
        ...(params.callerSessionName ? { callerSessionName: params.callerSessionName } : {}),
      }),
    },
    params.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: params.sharedMachineAuthority } : undefined,
  );
  if (raw.ok === false) {
    return {
      ok: false,
      error: typeof raw.error === 'string' ? raw.error : COLLAB_ERRORS.INVALID_REQUEST,
      message: typeof raw.message === 'string' ? raw.message : 'Remote session create failed',
    };
  }
  return {
    ok: true,
    sessionName: typeof raw.sessionName === 'string' ? raw.sessionName : '',
    projectName: typeof raw.projectName === 'string' ? raw.projectName : params.project,
    projectDir: typeof raw.projectDir === 'string' ? raw.projectDir : (params.dir ?? ''),
    agentType: typeof raw.agentType === 'string' ? raw.agentType : (params.agentType ?? 'claude-code'),
    label: typeof raw.label === 'string' ? raw.label : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    effort: typeof raw.effort === 'string' ? raw.effort : null,
    ...(typeof raw.targetServerId === 'string' ? { serverId: raw.targetServerId } : {}),
    ...(typeof raw.targetServerName === 'string' ? { serverName: raw.targetServerName } : {}),
  };
}
