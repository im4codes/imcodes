import {
  closeSupersededOnlyOfficeRooms, parseExternalCloudDocFlush, prepareCloudDocCollaborativeWrite,
} from '../services/cloud-doc-collaborative-write.js';
import {
  KNOWLEDGE_MOUNT_ORG_UNITS_HEADER,
  KNOWLEDGE_MOUNT_PROJECT_KEY_HEADER,
} from '../../../shared/knowledge-mounts.js';
import { lockCloudDocCommit } from '../services/cloud-doc-commit.js';
import { scheduleCloudDocVectorIndex } from '../cloud-docs/vector-index.js';
import {
  confirmCloudDocRoomClosedInTx,
  markCloudDocEditorLeftInTx, releaseCloudDocEditorSession, runWithCloudDocTx,
} from '../services/cloud-doc-editor-sessions.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { isCloudDocAiWritesEnabled, type Env } from '../env.js';
import { authFailureResponse, resolveAuthOutcome } from '../security/authorization.js';
import { resolveRequestServerOrigin } from '../security/server-url.js';
import { alignedSessionIssuedAt, evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import { USER_STATUS, userStatusDenialCode } from '../../../shared/user-status.js';
import { randomHex, sha256Hex, signJwt, verifyJwt } from '../security/crypto.js';
import { resolveUserByIdentifier } from '../db/user-lookup.js';
import { getFullServersByUserId } from '../db/queries.js';
import { WsBridge } from '../ws/bridge.js';
import { clampIntLimit } from '../util/clamp-int-limit.js';
import {
  DaemonPodRebalancer,
  daemonPodRebalancer,
  setDefaultCloudDocAutoSummaryHandler,
  type CloudDocAutoSummaryPodNotification,
  type RebalanceBridgeTarget,
} from '../ws/daemon-pod-rebalance.js';
import { resolveMachineOperationalUserWithReason } from '../share/shared-machine-authority.js';
import { isSharedOrContributedServer } from '../security/daemon-scope.js';
import { isHostCliControlEnabled } from '../share/host-cli-control.js';
import { listSharedSessionAudienceUserIds } from '../security/server-share-boundary.js';
import type { Database } from '../db/client.js';
import {
  getOnlyOfficeDocumentMeta,
  resolveLiveOnlyOfficeAccess,
  resolveOnlyOfficeJwtSecret,
  resolveTrustedOnlyOfficeDownloadUrl,
  verifyOnlyOfficeRequestBearerJwt,
} from './onlyoffice.js';
import { type GlobalTaskHub, globalTaskHub } from '../services/global-task-hub.js';
import {
  beginFallbackInProgressTx1,
  buildRejectedOpResultJson,
  commitFallbackPhase1WithSharedTx2,
  computeOpsRequestDigest,
  deletePreviousStorageKeyIfNotPinned,
  encodePendingTargetResultJson,
  markCloudDocLiveOpsRoomClosedSafeInTx,
  reconcileLiveOpsOnRoomClosed,
  reconcileLiveOpsOnSaveProofSafeInTx,
  reconcileStaleCloudDocLiveOps,
  resolveAmbiguousFallbackTx2,
  resolveCollaboraCalcL2Preflight,
  rollbackPreMutationFallbackTx1,
  signCloudDocEditorSessionToken,
  verifyCloudDocEditorSessionToken,
} from '../services/cloud-doc-live-ops.js';
import {
  OfficeCliError,
  runOfficeCliInspect,
  runOfficeCliOps,
  serializeBoundedErrorJsonResponse,
  serializeInspectHttpJsonResponse,
} from '../services/officecli.js';
import {
  buildCloudDocOpsEnvelopeSchema,
  buildInspectRequestSchema,
} from '../services/cloud-doc-ops-schema.js';
import { buildOnlyOfficeEditorPresentation, parseOnlyOfficeMobileParam, resolveOnlyOfficeEffectiveMode } from '../../../shared/onlyoffice-service.js';
import { isAnyOfficeEngineEnabled, resolveOfficeEngine } from '../../../shared/office-engine.js';
import {
  COLLABORA_MOBILE_UI_DEFAULTS,
  buildCollaboraEditorUrl,
  buildWopiCloudDocFileId,
  convertViaCollabora,
  getCollaboraDiscoveryActionUrl,
  issueWopiAccessCredential,
  resolveCollaboraUrls,
  resolveRequestWopiPostMessageOrigin,
} from '../services/collabora-wopi.js';
import {
  CloudDocContentError,
  applyCloudDocContentEdit,
  buildCloudDocBytesFromContent,
  extractCloudDocContent,
} from '../services/cloud-doc-content.js';
import {
  OnlyOfficeServiceError,
  convertViaOnlyOfficeConverter,
  createDbDocBuilderScriptStore,
  executeOnlyOfficeDocBuilder,
  verifyDocBuilderScriptToken,
} from '../services/onlyoffice-docbuilder.js';
import {
  PayloadTooLargeError,
  readResponseBytesBounded,
  readStreamBytesBounded,
} from '../util/bounded-stream.js';
import {
  type CloudDocStorage,
  buildCloudDocStorageKey,
} from '../storage/cloud-doc-storage.js';
import {
  type CloudDocRow,
  type DbCloudDocLiveOpRow,
  acquireCloudDocWriteLeaseInTx,
  applyCloudDocAutoAiSummaryIfUnchanged,
  claimCloudDocAutoSummaryDispatch,
  failCloudDocAutoSummaryDispatchClaim,
  closeCloudDocEditorSessionsByRoomIdInTx,
  commitCloudDocContent,
  commitCloudDocContentWithLeaseInTx,
  createCloudDocFolder,
  deleteCloudDocFolderTreeInTx,
  deleteCloudDocRecordInTx,
  deleteLegacyNullRoomSessionsByKeyInTx,
  deleteRecentDocument,
  findCloudDocLiveOpByIdempotencyKey,
  findCloudDocLiveOpByOpId,
  formatCloudDocOwnerName,
  getCloudDocById,
  getCloudDocByIdForUpdate,
  getCloudDocEditorSessionById,
  getCloudDocFolderById,
  getCloudDocFolderByIdForUpdate,
  getCloudDocShareById,
  insertCloudDoc,
  insertPendingCloudDocLiveOp,
  isCloudDocSummaryClaimActive,
  isCloudDocSummaryUpToDate,
  isCloudDocWopiDbLocksReady,
  isDefinitelyUncommittedDbError,
  releaseCloudDocAutoSummaryDispatchClaim,
  isDescendantFolder,
  listActiveCloudDocEditorSessions,
  listUnconfirmedCloudDocEditorSessionsByKey,
  hasActiveCloudDocEditSockets,
  clearAbandonedCloudDocWopiLocksInTx,
  listActiveCloudDocLiveOpsForDoc,
  listActiveCloudDocLiveSockets,
  listActiveWopiLocksForDoc,
  listCloudDocFolders,
  listCloudDocIdsForShareTarget,
  listCloudDocSkillIndexRecipientUserIds,
  collectCommonCloudSkillDocsCandidates,
  collectMatchedCloudSkillDocsForUser,
  listCloudDocSharesForTarget,
  listCloudDocSummaryBatchPlan,
  listCloudDocs,
  packMatchedSkillCandidates,
  listRecentDocumentsRaw,
  listSharedCloudItemsForUser,
  listUserTeamsForCloudDocs,
  markDispatchedCloudDocLiveOpOutcomeUnknownCas,
  parseCloudDocVersion,
  queryCloudDocStorageKey,
  refreshCloudDocEditorSessionsByRoomId,
  refreshCloudDocAutoSummaryDispatchClaim,
  refreshLegacyNullRoomSessionsByKey,
  rejectCloudDocLiveOpCas,
  releaseCloudDocWriteLease,
  resolveCloudDocAccess,
  resolveCloudDocsBatchAccess,
  resolveCloudDocFolderAccess,
  revokeCloudDocShare,
  rowToCloudDocItem,
  rowToRecentDocumentBase,
  startCloudDocAutoSummaryExecution,
  touchCloudDocOpened,
  updateCloudDocFolder,
  updateCloudDocMetadata,
  upsertCloudDocEditorSession,
  upsertCloudDocShareWithChange,
  upsertRecentDocument,
  verifyAndActivateCloudDocEditorSession,
} from '../db/cloud-docs.js';
import {
  CLOUD_DOCS_MAX_UPLOAD_BYTES,
  CLOUD_DOCS_AUTO_SUMMARY_FAIL_SUBPATH,
  CLOUD_DOCS_AUTO_SUMMARY_HEARTBEAT_PATH,
  CLOUD_DOCS_AUTO_SUMMARY_START_SUBPATH,
  CLOUD_DOCS_AUTO_SUMMARY_SUBPATH,
  CLOUD_DOCS_FOLDER_GENERATE_SUMMARIES_SUBPATH,
  CLOUD_DOCS_GENERATE_SUMMARY_SUBPATH,
  CLOUD_DOCS_HISTORY_ISOLATED_HEADER,
  CLOUD_DOCS_IDENTITY_AUTH_SUBPATH,
  CLOUD_DOCS_ONLYOFFICE_FILE_PATH,
  CLOUD_DOCS_RECENT_DEFAULT_LIMIT,
  CLOUD_DOCS_RECENT_MAX_LIMIT,
  CLOUD_DOCS_SESSION_NAME_HEADER,
  CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS,
  CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS,
  CLOUD_DOC_AUTO_SUMMARY_EXCERPT_MAX_BYTES,
  CLOUD_DOC_AUTO_SUMMARY_EXCERPT_MAX_CHARS,
  CLOUD_DOC_AUTO_SUMMARY_QUEUE_TICKET_TTL_SECONDS,
  CLOUD_DOC_AUTO_SUMMARY_PROTOCOL_HEADER,
  CLOUD_DOC_AUTO_SUMMARY_TOKEN_TTL_SECONDS,
  CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX,
  CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
  CLOUD_DOC_AUTO_SUMMARY_WS,
  CLOUD_DOC_CONTENT_MAX_CHARS,
  CLOUD_DOC_CONVERT_MAX_TIMEOUT_MS,
  CLOUD_DOC_DOCBUILDER_MAX_ARGUMENT_BYTES,
  CLOUD_DOC_DOCBUILDER_MAX_SCRIPT_BYTES,
  CLOUD_DOC_DOCBUILDER_MAX_TIMEOUT_MS,
  CLOUD_DOC_EDIT_MODES,
  CLOUD_DOC_ERROR_CODES,
  CLOUD_DOC_EDITOR_ADMISSION_TTL_MS,
  CLOUD_DOC_EDITOR_ACTIVE_TTL_MS,
  CLOUD_DOC_LIVE_OP_DISPATCH_TIMEOUT_MS,
  CLOUD_DOC_LIVE_OP_FALLBACK_LEASE_MS,
  CLOUD_DOC_IDENTITY_AUTH_MAX_DOC_IDS,
  CLOUD_DOC_IDENTITY_AUTH_MAX_TARGETS,
  CLOUD_DOC_LIVE_OP_HTTP_WAIT_MS,
  CLOUD_DOC_OPS_MAX_PAYLOAD_BYTES,
  CLOUD_DOC_SUMMARY_BATCH_CONCURRENCY,
  CLOUD_DOC_SUMMARY_BATCH_MAX_DOCS,
  ONLYOFFICE_LIVE_PLUGIN_BASE_PATH,
  ONLYOFFICE_LIVE_PLUGIN_GUID,
  buildCloudDocAutoSummaryPrompts,
  type CloudDocAiIndexMode,
  type CloudDocDocStateResponse,
  type CloudDocEditMode,
  type CloudDocFolderGenerateSummariesResponse,
  type CloudDocGenerateSummaryResponse,
  type CloudDocOpsResponse,
  type CloudDocShareRecord,
  type CloudDocTeamOption,
  type RecentDocumentAccessReason,
  type RecentDocumentItem,
  extractCloudDocAiSummary,
  extractEligiblePhase2SingleCellOp,
  getCloudDocExt,
  getCloudDocMeta,
  getCloudDocOoxmlFormat,
  isCloudDocAiIndexMode,
  isConvertTargetType,
  isCreateCloudDocType,
  isDocBuilderOutputType,
  isInternalUploadTempFilePath,
  isMarkdownFilePath,
  normalizeCloudDocFolderName,
  normalizeCloudDocName,
  normalizeRecentFilePath,
  sanitizeCloudDocAiSummary,
  sanitizeCloudDocAutoAiSummary,
  truncateUtf8ByBytes,
} from '../../../shared/cloud-docs.js';
import { FS_GENERIC_ERROR_CODES } from '../../../shared/fs-error-codes.js';
import { attachmentContentDisposition } from '../../../shared/attachment-delivery.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import { SERVER_ID_HEADER } from '../../../shared/http-header-names.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  assertEnterpriseSchemaGuardInTx,
  getLoadedEnterpriseServerPlugin,
  isEnterpriseSchemaGuardHttpError,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';

type RouteContext = Context<{ Bindings: Env; Variables: { userId: string; role: string } }>;

class CloudDocShareRouteAbortError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 503,
    public readonly code: string,
  ) {
    super(code);
    this.name = 'CloudDocShareRouteAbortError';
  }
}

/**
 * Unified candidate-team eligibility resolver shared by both `GET /cloud-docs/teams`
 * and `POST /cloud-docs/shares` (`shareMode === 'team'`).
 *
 * Boundary: ensures list and write endpoints evaluate the exact same candidate team set
 * without calling mutating hooks on read. Write-time 403/409 policy enforcement stays
 * independently owned by `plugin.authorizeCloudDocShareInTx` inside the mutation tx.
 */
async function listShareableTeams(db: Database, userId: string): Promise<CloudDocTeamOption[]> {
  const directTeams = await listUserTeamsForCloudDocs(db, userId);
  const plugin = getLoadedEnterpriseServerPlugin();
  if (!plugin?.resolveCloudDocShareableTeams) {
    return directTeams;
  }
  const pluginTeams = await plugin.resolveCloudDocShareableTeams(db, userId);
  if (!pluginTeams) {
    return directTeams;
  }
  const merged = new Map<string, CloudDocTeamOption>();
  for (const team of directTeams) {
    merged.set(team.id, team);
  }
  for (const team of pluginTeams) {
    const id = typeof team?.id === 'string' ? team.id.trim() : '';
    if (!id || merged.has(id)) continue;
    merged.set(id, {
      id,
      name: typeof team.name === 'string' && team.name.trim() ? team.name : id,
      role: typeof team.role === 'string' && team.role.trim() ? team.role : 'member',
    });
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function toShareTxErrorResponse(c: RouteContext, err: unknown): Response | null {
  const guardErr = isEnterpriseSchemaGuardHttpError(err);
  if (guardErr) {
    return c.json({ error: guardErr.code }, guardErr.status);
  }
  if (err instanceof CloudDocShareRouteAbortError) {
    return c.json({ error: err.code }, err.status);
  }
  return null;
}

export interface CloudDocOnlyOfficeTokenClaims {
  type: 'onlyoffice-cloud-doc';
  cloudDocId: string;
  userId: string;
  actorName: string;
  docVersion: number;
  documentKey: string;
  sessionId?: string;
  docBuilderWriteLease?: string;
  iat?: number;
  exp?: number;
}

export function computeCloudDocDocumentKey(cloudDocId: string, docVersion: number): string {
  return sha256Hex(`cloud-doc:${cloudDocId}:v${docVersion}`).slice(0, 32);
}

export function signCloudDocOnlyOfficeToken(
  claims: Omit<CloudDocOnlyOfficeTokenClaims, 'type' | 'iat' | 'exp'>,
  signingKey: string,
  ttlSeconds = 4 * 3600,
): string {
  return signJwt(
    {
      ...claims,
      type: 'onlyoffice-cloud-doc',
    },
    signingKey,
    ttlSeconds,
  );
}

export function verifyCloudDocOnlyOfficeToken(
  token: string,
  signingKey: string,
): CloudDocOnlyOfficeTokenClaims | null {
  const payload = verifyJwt(token, signingKey);
  if (!payload || payload.type !== 'onlyoffice-cloud-doc') return null;
  if (
    typeof payload.cloudDocId !== 'string' ||
    typeof payload.userId !== 'string' ||
    typeof payload.actorName !== 'string' ||
    typeof payload.docVersion !== 'number' ||
    typeof payload.documentKey !== 'string'
  ) {
    return null;
  }
  return {
    type: 'onlyoffice-cloud-doc',
    cloudDocId: payload.cloudDocId,
    userId: payload.userId,
    actorName: payload.actorName,
    docVersion: payload.docVersion,
    documentKey: payload.documentKey,
    ...(typeof payload.sessionId === 'string' && payload.sessionId ? { sessionId: payload.sessionId } : {}),
    ...(typeof payload.docBuilderWriteLease === 'string' ? { docBuilderWriteLease: payload.docBuilderWriteLease } : {}),
    iat: typeof payload.iat === 'number' ? payload.iat : undefined,
    exp: typeof payload.exp === 'number' ? payload.exp : undefined,
  };
}

export const CLOUD_DOC_DOWNLOAD_TICKET_TTL_SECONDS = 120;

export interface CloudDocDownloadTicketClaims {
  type: 'cloud-doc-download-ticket';
  cloudDocId: string;
  userId: string;
  inline: boolean;
  sva?: number;
  jti: string;
  iat?: number;
  exp?: number;
}

export function signCloudDocDownloadTicket(
  claims: Omit<CloudDocDownloadTicketClaims, 'type' | 'jti' | 'exp'>,
  signingKey: string,
  ttlSeconds = CLOUD_DOC_DOWNLOAD_TICKET_TTL_SECONDS,
): string {
  return signJwt(
    {
      ...claims,
      type: 'cloud-doc-download-ticket',
      jti: randomUUID(),
    },
    signingKey,
    ttlSeconds,
  );
}

export function verifyCloudDocDownloadTicket(
  token: string,
  signingKey: string,
): CloudDocDownloadTicketClaims | null {
  const payload = verifyJwt(token, signingKey);
  if (!payload || payload.type !== 'cloud-doc-download-ticket') return null;
  if (
    typeof payload.cloudDocId !== 'string' ||
    typeof payload.userId !== 'string' ||
    typeof payload.inline !== 'boolean' ||
    typeof payload.jti !== 'string'
  ) {
    return null;
  }
  return {
    type: 'cloud-doc-download-ticket',
    cloudDocId: payload.cloudDocId,
    userId: payload.userId,
    inline: payload.inline,
    ...(typeof payload.sva === 'number' ? { sva: payload.sva } : {}),
    jti: payload.jti,
    iat: typeof payload.iat === 'number' ? payload.iat : undefined,
    exp: typeof payload.exp === 'number' ? payload.exp : undefined,
  };
}

export { lockCloudDocCommit };

function onlyOfficeErrorResponse(c: RouteContext, err: OnlyOfficeServiceError): Response {
  return c.json(
    {
      error: err.code,
      message: err.message,
      ...(err.onlyofficeErrorCode !== undefined ? { onlyofficeErrorCode: err.onlyofficeErrorCode } : {}),
    },
    err.statusCode,
  );
}

function validatePersistedOutputExt(
  c: RouteContext,
  actualOutputName: string,
  expectedExt: string,
): Response | null {
  if (getCloudDocExt(actualOutputName) !== expectedExt) {
    return c.json(
      {
        error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_OUTPUT_MISMATCH,
        message: `ONLYOFFICE DocBuilder produced "${actualOutputName}" instead of expected extension "${expectedExt}"`,
      },
      422,
    );
  }
  return null;
}

function validateTimeoutMs(
  raw: unknown,
  maxMs: number,
): { ok: true; value?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 50 || raw > maxMs) {
    return { ok: false, error: CLOUD_DOC_ERROR_CODES.INVALID_TIMEOUT };
  }
  return { ok: true, value: raw };
}

function validateDocBuilderScriptAndArgument(
  c: RouteContext,
  rawScript: unknown,
  rawArgument: unknown,
  rawTimeoutMs: unknown,
): { script: string; argument?: Record<string, unknown>; timeoutMs?: number } | Response {
  if (typeof rawScript !== 'string' || !rawScript.trim()) {
    return c.json({ error: CLOUD_DOC_ERROR_CODES.INVALID_SCRIPT }, 400);
  }
  if (Buffer.byteLength(rawScript, 'utf8') > CLOUD_DOC_DOCBUILDER_MAX_SCRIPT_BYTES) {
    return c.json(
      { error: CLOUD_DOC_ERROR_CODES.SCRIPT_TOO_LARGE, maxBytes: CLOUD_DOC_DOCBUILDER_MAX_SCRIPT_BYTES },
      413,
    );
  }
  let argument: Record<string, unknown> | undefined;
  if (rawArgument !== undefined) {
    if (typeof rawArgument !== 'object' || rawArgument === null || Array.isArray(rawArgument)) {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.INVALID_ARGUMENT }, 400);
    }
    const serialized = JSON.stringify(rawArgument);
    if (Buffer.byteLength(serialized, 'utf8') > CLOUD_DOC_DOCBUILDER_MAX_ARGUMENT_BYTES) {
      return c.json(
        { error: CLOUD_DOC_ERROR_CODES.INVALID_ARGUMENT, maxBytes: CLOUD_DOC_DOCBUILDER_MAX_ARGUMENT_BYTES },
        413,
      );
    }
    const clonedArgument = { ...(rawArgument as Record<string, unknown>) };
    delete clonedArgument.inputUrl;
    delete clonedArgument._imcodesInputUrl;
    argument = clonedArgument;
  }
  const timeout = validateTimeoutMs(rawTimeoutMs, CLOUD_DOC_DOCBUILDER_MAX_TIMEOUT_MS);
  if (!timeout.ok) {
    return c.json({ error: timeout.error }, 400);
  }
  return { script: rawScript, argument, timeoutMs: timeout.value };
}

async function resolveTargetFolderOwner(
  c: RouteContext,
  rawFolderId: unknown,
  actorUserId: string,
): Promise<{ folderId: string | null; docOwnerUserId: string } | Response> {
  if (rawFolderId !== undefined && rawFolderId !== null && typeof rawFolderId !== 'string') {
    return c.json({ error: 'invalid_folder_id' }, 400);
  }
  const folderId = typeof rawFolderId === 'string' && rawFolderId.trim() ? rawFolderId.trim() : null;
  let docOwnerUserId = actorUserId;
  if (folderId) {
    const folderAccess = await resolveCloudDocFolderAccess(c.env.DB, folderId, actorUserId);
    if (!folderAccess.allowed) return c.json({ error: 'folder_not_found' }, 404);
    if (folderAccess.role !== 'editor') return c.json({ error: 'forbidden' }, 403);
    docOwnerUserId = folderAccess.folder.user_id;
  }
  return { folderId, docOwnerUserId };
}

async function resolveExistingDocMoveFolder(
  c: RouteContext,
  rawFolderId: unknown,
  actorUserId: string,
  docOwnerUserId: string,
  isOwner: boolean,
  options?: { allowCrossOwner?: boolean },
): Promise<{ folderId: string | null; targetOwnerUserId: string } | Response> {
  const nextFolderId = typeof rawFolderId === 'string' && rawFolderId.trim() ? rawFolderId.trim() : null;
  if (!nextFolderId && !isOwner) {
    return c.json({ error: 'forbidden' }, 403);
  }
  if (nextFolderId) {
    const folderAccess = await resolveCloudDocFolderAccess(c.env.DB, nextFolderId, actorUserId);
    if (!folderAccess.allowed) return c.json({ error: 'folder_not_found' }, 404);
    if (folderAccess.role !== 'editor') {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (folderAccess.folder.user_id !== docOwnerUserId && !(options?.allowCrossOwner && isOwner)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    return { folderId: nextFolderId, targetOwnerUserId: folderAccess.folder.user_id };
  }
  return { folderId: null, targetOwnerUserId: docOwnerUserId };
}

async function parseBoundedMultipartForm(c: RouteContext): Promise<FormData | Response> {
  const maxMultipartBytes = CLOUD_DOCS_MAX_UPLOAD_BYTES + 1024 * 1024;
  const rawLength = Number(c.req.header('Content-Length') ?? '0');
  if (Number.isFinite(rawLength) && rawLength > maxMultipartBytes) {
    return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
  }

  try {
    const rawBodyStream = c.req.raw.body;
    if (rawBodyStream) {
      const rawBytes = await readStreamBytesBounded(rawBodyStream, maxMultipartBytes);
      const boundedHeaders = new Headers(c.req.raw.headers);
      boundedHeaders.delete('content-length');
      return await new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers: boundedHeaders,
        body: new Uint8Array(rawBytes),
      }).formData();
    }
    return await c.req.formData();
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
    }
    return c.json({ error: 'invalid_multipart' }, 400);
  }
}

export interface CloudDocSummaryRuntimeDeps {
  storage: CloudDocStorage;
  jwtSigningKey?: string;
}

const cloudDocSummaryRuntimeByDb = new WeakMap<object, CloudDocSummaryRuntimeDeps>();
let latestCloudDocSummaryRuntime: CloudDocSummaryRuntimeDeps | null = null;

export function registerCloudDocSummaryRuntimeDeps(
  db: Database | null | undefined,
  deps: CloudDocSummaryRuntimeDeps,
): void {
  latestCloudDocSummaryRuntime = deps;
  if (db && typeof db === 'object') {
    cloudDocSummaryRuntimeByDb.set(db, deps);
  }
}

export async function deriveAutoAiSummaryFromBytes(ext: string, bytes: Buffer): Promise<string> {
  if (!bytes || bytes.length === 0) return '';
  try {
    const extracted = await extractCloudDocContent(ext, bytes, CLOUD_DOC_AUTO_SUMMARY_EXCERPT_MAX_CHARS);
    return extractCloudDocAiSummary(extracted.content, ext);
  } catch {
    return '';
  }
}

async function extractBoundedSummaryExcerpt(ext: string, bytes: Buffer): Promise<string> {
  if (!bytes || bytes.length === 0) return '';
  const extracted = await extractCloudDocContent(
    ext,
    bytes,
    CLOUD_DOC_AUTO_SUMMARY_EXCERPT_MAX_CHARS,
  ).catch(() => null);
  const trimmed = extracted?.content?.trim() ?? '';
  if (!trimmed) return '';
  return truncateUtf8ByBytes(trimmed, CLOUD_DOC_AUTO_SUMMARY_EXCERPT_MAX_BYTES);
}

export function signCloudDocAutoSummaryToken(
  params: {
    docId: string;
    userId: string;
    serverId: string;
    contentSha256: string;
    claimToken?: string;
    overrideManual?: boolean;
    ttlSeconds?: number;
    tokenUse?: 'dispatch' | 'exec';
  },
  jwtSigningKey: string,
): string {
  const ttlSeconds = Math.max(
    CLOUD_DOC_AUTO_SUMMARY_TOKEN_TTL_SECONDS,
    Math.ceil(params.ttlSeconds ?? CLOUD_DOC_AUTO_SUMMARY_TOKEN_TTL_SECONDS),
  );
  return signJwt(
    {
      scope: 'cloud_doc_auto_summary',
      docId: params.docId,
      sub: params.userId,
      serverId: params.serverId,
      contentSha256: params.contentSha256,
      ...(params.claimToken ? { claimToken: params.claimToken } : {}),
      ...(params.overrideManual ? { overrideManual: true } : {}),
      ...(params.tokenUse ? { tokenUse: params.tokenUse } : {}),
    },
    jwtSigningKey,
    ttlSeconds,
  );
}

const MAX_CLOUD_DOC_AUTO_SUMMARY_FAILOVER_ATTEMPTS = 3;

function makeCloudDocSummaryClaimGeneration(rootPrefix?: string): string {
  if (rootPrefix) {
    return `${rootPrefix}${randomUUID().slice(0, 8)}`;
  }
  return `${CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX}${randomUUID()}:0`;
}

function extractCloudDocSummaryClaimPrefix(claimToken: string | undefined): string | undefined {
  if (!claimToken || !claimToken.startsWith(CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX)) return undefined;
  const lastColon = claimToken.lastIndexOf(':');
  if (lastColon < CLOUD_DOC_AUTO_SUMMARY_V2_CLAIM_PREFIX.length) return undefined;
  return claimToken.slice(0, lastColon + 1);
}

export async function deliverCloudDocAutoSummaryLocally(
  db: Database,
  storage: CloudDocStorage,
  jwtSigningKey: string | undefined,
  notification: Pick<
    CloudDocAutoSummaryPodNotification,
    'docId' | 'userId' | 'contentSha256' | 'targetServerIds' | 'attempt' | 'allowManualOverride' | 'requireSummaryAck' | 'claimToken' | 'requestId' | 'queueTimeoutMs'
  >,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined = (id) => WsBridge.find(id),
  options?: {
    now?: () => number;
    leaseMs?: number;
    wsSendTimeoutMs?: number;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCloudDocAutoSummaryDispatch'> & Partial<Pick<DaemonPodRebalancer, 'publishCloudDocAutoSummaryAck'>>;
  },
): Promise<string | null> {
  const requireSummaryAck = Boolean(notification.requireSummaryAck);
  const onlineEntries = notification.targetServerIds.map((serverId) => ({
    serverId,
    bridge: findBridge(serverId),
  }));
  const onlineFullIds = onlineEntries
    .filter((entry) => Boolean(entry.bridge?.isFullDaemonConnected?.()))
    .map((entry) => entry.serverId);
  if (onlineFullIds.length === 0) return null;

  const capableIds = requireSummaryAck
    ? onlineEntries
        .filter((entry) => Boolean(entry.bridge?.isFullDaemonConnected?.() && entry.bridge?.supportsCloudDocSummaryAck?.() === true))
        .map((entry) => entry.serverId)
    : onlineFullIds;

  const rebalancer = options?.rebalancer ?? daemonPodRebalancer;
  const sendPodAck = async (
    ack: { status: 'accepted' | 'rejected' | 'uncertain'; reason?: 'queue_full' | 'unavailable'; serverId?: string },
  ): Promise<void> => {
    if (!notification.requestId || typeof rebalancer.publishCloudDocAutoSummaryAck !== 'function') return;
    await rebalancer.publishCloudDocAutoSummaryAck(db, {
      requestId: notification.requestId,
      status: ack.status,
      ...(ack.reason ? { reason: ack.reason } : {}),
      ...(ack.serverId ? { serverId: ack.serverId } : {}),
    }).catch(() => false);
  };

  if (requireSummaryAck && capableIds.length === 0) {
    // Wait: if this pod holds ALL remaining targets and none support ACK, reject promptly without mutating DB claims.
    const onlineSet = new Set(onlineFullIds);
    const hasUntestedTargets = notification.targetServerIds.some((id) => !onlineSet.has(id));
    if (!hasUntestedTargets) {
      await sendPodAck({ status: 'rejected', reason: 'unavailable' });
    }
    return null;
  }

  const allowManualOverride = Boolean(notification.allowManualOverride);
  const getNow = options?.now ?? Date.now;
  const leaseMs = options?.leaseMs ?? CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS;
  const expectedClaimToken = typeof notification.claimToken === 'string' && notification.claimToken.trim()
    ? notification.claimToken.trim()
    : undefined;
  const claimPrefix = extractCloudDocSummaryClaimPrefix(expectedClaimToken);
  const claimToken = makeCloudDocSummaryClaimGeneration(claimPrefix);
  const doc = await claimCloudDocAutoSummaryDispatch(db, {
    docId: notification.docId,
    userId: notification.userId,
    contentSha256: notification.contentSha256,
    claimToken,
    ...(expectedClaimToken ? { expectedClaimToken } : {}),
    leaseMs,
    now: getNow(),
    allowManualOverride,
    ignoreClearedError: false,
  });
  if (!doc) {
    if (notification.requestId && !expectedClaimToken) {
      await sendPodAck({ status: 'rejected', reason: 'unavailable' });
    }
    return null;
  }

  const releaseLocalClaim = async (): Promise<boolean> =>
    releaseCloudDocAutoSummaryDispatchClaim(db, {
      docId: notification.docId,
      contentSha256: notification.contentSha256,
      claimToken,
    }).catch(() => false);

  const preserveClaimGeneration = Boolean(
    expectedClaimToken || allowManualOverride || requireSummaryAck || notification.requestId,
  );

  // Release claim before failing over ONLY for uncorrellated legacy background dispatches (requiring release=true);
  // correlated v2/on-demand handoffs keep their claim generation intact so manual clears cannot be bypassed mid-flight.
  const failoverOrRelease = async (
    excludeServerIds?: ReadonlySet<string>,
    rejectReason: 'queue_full' | 'unavailable' = 'unavailable',
  ): Promise<void> => {
    const attempt = notification.attempt ?? 0;
    const remainingTargetServerIds = excludeServerIds && excludeServerIds.size > 0
      ? notification.targetServerIds.filter((id) => !excludeServerIds.has(id))
      : notification.targetServerIds;
    const canFailover = attempt < MAX_CLOUD_DOC_AUTO_SUMMARY_FAILOVER_ATTEMPTS
      && remainingTargetServerIds.length > 0
      && rebalancer.isPgListening();

    if (preserveClaimGeneration) {
      if (canFailover) {
        const published = await rebalancer.publishCloudDocAutoSummaryDispatch(db, {
          docId: notification.docId,
          userId: notification.userId,
          contentSha256: notification.contentSha256,
          targetServerIds: remainingTargetServerIds,
          attempt: attempt + 1,
          ...(allowManualOverride ? { allowManualOverride: true } : {}),
          ...(requireSummaryAck ? { requireSummaryAck: true } : {}),
          claimToken,
          ...(notification.requestId ? { requestId: notification.requestId } : {}),
          ...(notification.queueTimeoutMs ? { queueTimeoutMs: notification.queueTimeoutMs } : {}),
        });
        if (published) return;
      }
      await releaseLocalClaim();
      await sendPodAck({ status: 'rejected', reason: rejectReason });
      return;
    }

    const released = await releaseLocalClaim();
    if (released && canFailover) {
      const published = await rebalancer.publishCloudDocAutoSummaryDispatch(db, {
        docId: notification.docId,
        userId: notification.userId,
        contentSha256: notification.contentSha256,
        targetServerIds: remainingTargetServerIds,
        attempt: attempt + 1,
        ...(notification.queueTimeoutMs ? { queueTimeoutMs: notification.queueTimeoutMs } : {}),
      });
      if (published) return;
    }
    await sendPodAck({ status: 'rejected', reason: rejectReason });
  };

  let bytes: Buffer;
  try {
    bytes = await storage.read(doc.storage_key);
  } catch {
    await failoverOrRelease();
    return null;
  }
  const excerpt = await extractBoundedSummaryExcerpt(doc.ext, bytes);
  if (!excerpt) {
    await failoverOrRelease();
    return null;
  }

  // Fencing check after slow storage.read/extract: verify this holder still owns an unexpired lease before WS write.
  const fenceValid = await refreshCloudDocAutoSummaryDispatchClaim(db, {
    docId: notification.docId,
    userId: notification.userId,
    contentSha256: notification.contentSha256,
    claimToken,
    leaseMs,
    now: getNow(),
    allowManualOverride,
  });
  if (!fenceValid) {
    await sendPodAck({ status: 'rejected', reason: 'unavailable' });
    return null;
  }

  const failedLocalServerIds = new Set<string>(
    requireSummaryAck
      ? onlineFullIds.filter((id) => !capableIds.includes(id))
      : [],
  );
  const outcomeState: { status: 'sent' | 'not_sent' | 'uncertain' | 'queue_full'; serverId?: string } = { status: 'not_sent' };
  const tokenTtlSeconds = Math.max(
    CLOUD_DOC_AUTO_SUMMARY_QUEUE_TICKET_TTL_SECONDS,
    Math.ceil(leaseMs / 1000),
  );
  const deliveredServerId = await WsBridge.sendToOneOnlineUserDaemon(
    capableIds,
    CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST,
    (serverId) => {
      const supportsV2 = Boolean(requireSummaryAck || findBridge(serverId)?.supportsCloudDocSummaryAck?.() === true);
      return {
        docId: doc.id,
        name: doc.name,
        contentSha256: notification.contentSha256,
        excerpt,
        ...(supportsV2
          ? {
              protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
              claimGeneration: claimToken,
            }
          : {}),
        ...(typeof notification.queueTimeoutMs === 'number' && notification.queueTimeoutMs > 0
          ? { queueTimeoutMs: notification.queueTimeoutMs }
          : {}),
        ...(jwtSigningKey
          ? {
              summaryToken: signCloudDocAutoSummaryToken(
                {
                  docId: doc.id,
                  userId: doc.user_id,
                  serverId,
                  contentSha256: notification.contentSha256,
                  claimToken,
                  ...(allowManualOverride ? { overrideManual: true } : {}),
                  ttlSeconds: tokenTtlSeconds,
                  ...(supportsV2 ? { tokenUse: 'dispatch' as const } : {}),
                },
                jwtSigningKey,
              ),
            }
          : {}),
      };
    },
    {
      findBridge,
      requireSummaryAck,
      timeoutMs: options?.wsSendTimeoutMs,
      onAttemptFailed: (sid) => { failedLocalServerIds.add(sid); },
      onOutcome: (res) => { outcomeState.status = res.status; outcomeState.serverId = res.serverId; },
    },
  );
  if (deliveredServerId) {
    await sendPodAck({ status: 'accepted', serverId: deliveredServerId });
    return deliveredServerId;
  }
  if (outcomeState.status === 'uncertain') {
    await sendPodAck({ status: 'uncertain', serverId: outcomeState.serverId });
    return null;
  }
  await failoverOrRelease(failedLocalServerIds, outcomeState.status === 'queue_full' ? 'queue_full' : 'unavailable');
  return null;
}

setDefaultCloudDocAutoSummaryHandler(async (db, notification, findBridge, context) => {
  const runtime = cloudDocSummaryRuntimeByDb.get(db as object) ?? latestCloudDocSummaryRuntime;
  if (!runtime?.storage) return;
  await deliverCloudDocAutoSummaryLocally(
    db,
    runtime.storage,
    runtime.jwtSigningKey,
    notification,
    findBridge,
    context ? { rebalancer: context.rebalancer, now: context.now } : undefined,
  );
});

async function tryServerCompressionSummary(params: {
  db: Database;
  userId: string;
  name: string;
  excerpt: string;
}): Promise<string> {
  const plugin = getLoadedEnterpriseServerPlugin();
  if (!plugin?.runServerTextCompletion) return '';
  const { systemPrompt, userPrompt } = buildCloudDocAutoSummaryPrompts(
    params.name,
    params.excerpt,
    CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS,
  );
  const completion = await plugin.runServerTextCompletion(params.db, {
    userId: params.userId,
    serverId: null,
    purpose: 'cloud_doc_summary',
    systemPrompt,
    userPrompt,
    maxTokens: 120,
  }).catch(() => null);
  return completion?.text
    ? sanitizeCloudDocAutoAiSummary(completion.text, CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS)
    : '';
}

async function dispatchCloudDocAutoSummaryToDaemon(params: {
  db: Database;
  userId: string;
  docId: string;
  name: string;
  contentSha256: string;
  excerpt: string;
  jwtSigningKey?: string;
  rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCloudDocAutoSummaryDispatch'> & Partial<Pick<DaemonPodRebalancer, 'publishAndAwaitCloudDocAutoSummaryDispatch'>>;
  findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
  allowManualOverride?: boolean;
  requireSummaryAck?: boolean;
  existingClaimToken?: string;
  leaseMs?: number;
  now?: () => number;
  awaitRemoteAck?: boolean;
  remoteAckTimeoutMs?: number;
  queueTimeoutMs?: number;
}): Promise<'queued' | 'queue_full' | 'unavailable'> {
  const leaseMs = params.leaseMs ?? CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS;
  const getNow = params.now ?? Date.now;
  const requireSummaryAck = Boolean(params.requireSummaryAck);
  const releaseClaim = async (claimToken: string, includePrefix = false): Promise<boolean> =>
    releaseCloudDocAutoSummaryDispatchClaim(params.db, {
      docId: params.docId,
      contentSha256: params.contentSha256,
      claimToken,
      ...(includePrefix ? { claimGenerationPrefix: extractCloudDocSummaryClaimPrefix(claimToken) } : {}),
    }).catch(() => false);

  const ensureClaim = async (): Promise<{ claimToken: string; owned: boolean } | null> => {
    if (params.existingClaimToken) {
      const valid = await refreshCloudDocAutoSummaryDispatchClaim(params.db, {
        docId: params.docId,
        userId: params.userId,
        contentSha256: params.contentSha256,
        claimToken: params.existingClaimToken,
        leaseMs,
        now: getNow(),
        allowManualOverride: params.allowManualOverride,
      });
      return valid ? { claimToken: params.existingClaimToken, owned: true } : null;
    }
    const claimToken = makeCloudDocSummaryClaimGeneration();
    const claimed = await claimCloudDocAutoSummaryDispatch(params.db, {
      docId: params.docId,
      userId: params.userId,
      contentSha256: params.contentSha256,
      claimToken,
      leaseMs,
      now: getNow(),
      allowManualOverride: params.allowManualOverride,
      ignoreClearedError: false,
    });
    return claimed ? { claimToken, owned: true } : null;
  };

  const ownerServers = await getFullServersByUserId(params.db, params.userId);
  if (ownerServers.length === 0) {
    if (params.existingClaimToken) {
      await releaseClaim(params.existingClaimToken);
    }
    return 'unavailable';
  }
  const orderedServerIds = [...ownerServers]
    .sort((a, b) => Number(b.status === 'online') - Number(a.status === 'online'))
    .map((srv) => srv.id);

  const lookupBridge = params.findBridge ?? (typeof WsBridge.find === 'function' ? (id: string) => WsBridge.find(id) : null);
  const ineligibleLocalServerIds = new Set<string>();
  if (lookupBridge && requireSummaryAck) {
    for (const serverId of orderedServerIds) {
      const br = lookupBridge(serverId);
      if (br?.isFullDaemonConnected?.() && br.supportsCloudDocSummaryAck?.() !== true) {
        ineligibleLocalServerIds.add(serverId);
      }
    }
  }
  const hasLocalCapableCandidate = lookupBridge
    ? orderedServerIds.some((serverId) => {
        const br = lookupBridge(serverId);
        return Boolean(br?.isFullDaemonConnected?.() && (!requireSummaryAck || br.supportsCloudDocSummaryAck?.() === true));
      })
    : false;
  const rebalancer = params.rebalancer ?? daemonPodRebalancer;
  const tokenTtlSeconds = Math.max(
    CLOUD_DOC_AUTO_SUMMARY_QUEUE_TICKET_TTL_SECONDS,
    Math.ceil(leaseMs / 1000),
  );

  const buildPayload = (serverId: string, claimToken: string) => {
    const br = lookupBridge?.(serverId);
    const supportsV2 = Boolean(
      requireSummaryAck
      || params.allowManualOverride
      || br?.supportsCloudDocSummaryAck?.() === true,
    );
    return {
      docId: params.docId,
      name: params.name,
      contentSha256: params.contentSha256,
      excerpt: params.excerpt,
      ...(supportsV2
        ? {
            protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
            claimGeneration: claimToken,
          }
        : {}),
      ...(typeof params.queueTimeoutMs === 'number' && params.queueTimeoutMs > 0
        ? { queueTimeoutMs: params.queueTimeoutMs }
        : {}),
      ...(params.jwtSigningKey
        ? {
            summaryToken: signCloudDocAutoSummaryToken(
              {
                docId: params.docId,
                userId: params.userId,
                serverId,
                contentSha256: params.contentSha256,
                claimToken,
                ...(params.allowManualOverride ? { overrideManual: true } : {}),
                ttlSeconds: tokenTtlSeconds,
                ...(supportsV2 ? { tokenUse: 'dispatch' as const } : {}),
              },
              params.jwtSigningKey,
            ),
          }
        : {}),
    };
  };

  let targetServerIdsForNotify = orderedServerIds.filter((id) => !ineligibleLocalServerIds.has(id));
  let heldClaimToken: string | undefined = params.existingClaimToken;
  const outcomeState: { status: 'sent' | 'not_sent' | 'uncertain' | 'queue_full' } = { status: 'not_sent' };

  if (hasLocalCapableCandidate) {
    const activeClaim = await ensureClaim();
    if (!activeClaim) return 'unavailable';
    heldClaimToken = activeClaim.claimToken;
    const failedLocalServerIds = new Set<string>(ineligibleLocalServerIds);
    const deliveredServerId = await WsBridge.sendToOneOnlineUserDaemon(
      orderedServerIds,
      CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST,
      (sid) => buildPayload(sid, activeClaim.claimToken),
      {
        ...(params.findBridge ? { findBridge: params.findBridge } : {}),
        ...(requireSummaryAck ? { requireSummaryAck: true } : {}),
        onAttemptFailed: (sid) => { failedLocalServerIds.add(sid); },
        onOutcome: (res) => { outcomeState.status = res.status; },
      },
    );
    if (deliveredServerId || outcomeState.status === 'uncertain') return 'queued';
    const remaining = orderedServerIds.filter((id) => !failedLocalServerIds.has(id));
    if (remaining.length === 0 || !rebalancer.isPgListening()) {
      await releaseClaim(activeClaim.claimToken);
      return outcomeState.status === 'queue_full' ? 'queue_full' : 'unavailable';
    }
    targetServerIdsForNotify = remaining;
  } else if (!rebalancer.isPgListening()) {
    if (ineligibleLocalServerIds.size === orderedServerIds.length) {
      if (heldClaimToken) await releaseClaim(heldClaimToken);
      return 'unavailable';
    }
    const activeClaim = await ensureClaim();
    if (!activeClaim) return 'unavailable';
    const deliveredServerId = await WsBridge.sendToOneOnlineUserDaemon(
      orderedServerIds,
      CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST,
      (sid) => buildPayload(sid, activeClaim.claimToken),
      {
        ...(params.findBridge ? { findBridge: params.findBridge } : {}),
        ...(requireSummaryAck ? { requireSummaryAck: true } : {}),
        onOutcome: (res) => { outcomeState.status = res.status; },
      },
    );
    if (deliveredServerId || outcomeState.status === 'uncertain') return 'queued';
    await releaseClaim(activeClaim.claimToken);
    return outcomeState.status === 'queue_full' ? 'queue_full' : 'unavailable';
  }

  if (rebalancer.isPgListening()) {
    const hasOnlineCandidate = ownerServers.some((srv) => srv.status === 'online' && targetServerIdsForNotify.includes(srv.id));
    if (!hasOnlineCandidate) {
      if (heldClaimToken) await releaseClaim(heldClaimToken);
      return outcomeState.status === 'queue_full' ? 'queue_full' : 'unavailable';
    }
    if (params.awaitRemoteAck && typeof rebalancer.publishAndAwaitCloudDocAutoSummaryDispatch === 'function') {
      const activeClaim = await ensureClaim();
      if (!activeClaim) return 'unavailable';
      heldClaimToken = activeClaim.claimToken;
      // Preserve claimToken across pods (NEVER release-and-reclaim or propagate ignoreClearedError).
      const { published, ack } = await rebalancer.publishAndAwaitCloudDocAutoSummaryDispatch(
        params.db,
        {
          docId: params.docId,
          userId: params.userId,
          contentSha256: params.contentSha256,
          targetServerIds: targetServerIdsForNotify,
          claimToken: heldClaimToken,
          ...(params.allowManualOverride ? { allowManualOverride: true } : {}),
          ...(requireSummaryAck ? { requireSummaryAck: true } : {}),
          ...(params.queueTimeoutMs ? { queueTimeoutMs: params.queueTimeoutMs } : {}),
        },
        params.remoteAckTimeoutMs ?? 1_500,
      );
      // Preserve claim intact across uncertain cross-pod delivery (published=true, ack timed out) until terminal reject or lease timeout.
      if (published && (ack?.status === 'accepted' || ack?.status === 'uncertain' || ack === null)) {
        return 'queued';
      }
      await releaseClaim(heldClaimToken, true);
      if (!published) return 'unavailable';
      if (ack?.status === 'rejected') {
        return ack.reason === 'queue_full' ? 'queue_full' : 'unavailable';
      }
      return 'unavailable';
    }
    // Uncorrelated background auto-summary: release local pre-claim (aborting if claim was already revoked/cleared) so legacy pods can compete cleanly.
    if (heldClaimToken) {
      const released = await releaseClaim(heldClaimToken);
      heldClaimToken = undefined;
      if (!released) return 'unavailable';
    }
    const published = await rebalancer.publishCloudDocAutoSummaryDispatch(params.db, {
      docId: params.docId,
      userId: params.userId,
      contentSha256: params.contentSha256,
      targetServerIds: targetServerIdsForNotify,
      ...(params.allowManualOverride ? { allowManualOverride: true } : {}),
      ...(requireSummaryAck ? { requireSummaryAck: true } : {}),
      ...(params.queueTimeoutMs ? { queueTimeoutMs: params.queueTimeoutMs } : {}),
    });
    return published ? 'queued' : 'unavailable';
  }

  if (heldClaimToken) {
    await releaseClaim(heldClaimToken);
  }
  return outcomeState.status === 'queue_full' ? 'queue_full' : 'unavailable';
}

function startClaimRefreshTimer(
  db: Database,
  params: {
    docId: string;
    userId: string;
    contentSha256: string;
    claimToken: string;
    leaseMs: number;
    allowManualOverride: boolean;
  },
): () => void {
  const intervalMs = Math.max(1_000, Math.floor(params.leaseMs / 3));
  const timer = setInterval(() => {
    void refreshCloudDocAutoSummaryDispatchClaim(db, {
      docId: params.docId,
      userId: params.userId,
      contentSha256: params.contentSha256,
      claimToken: params.claimToken,
      leaseMs: params.leaseMs,
      allowManualOverride: params.allowManualOverride,
    }).catch(() => {});
  }, intervalMs);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  return () => clearInterval(timer);
}

export function scheduleCloudDocAutoSummary(params: {
  db: Database;
  userId: string;
  docId: string;
  name: string;
  ext: string;
  contentSha256: string;
  bytes: Buffer;
  aiSummarySource?: string;
  aiSummary?: string | null;
  aiSummaryContentSha256?: string | null;
  jwtSigningKey?: string;
  rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCloudDocAutoSummaryDispatch'>;
  findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
  leaseMs?: number;
  now?: () => number;
}): void {
  if ((params.aiSummarySource ?? 'auto') !== 'auto') return;
  if (!params.bytes || params.bytes.length === 0) return;
  if (
    params.aiSummary !== undefined
    && params.aiSummaryContentSha256 !== undefined
    && isCloudDocSummaryUpToDate({
      ai_summary: params.aiSummary,
      ai_summary_content_sha256: params.aiSummaryContentSha256,
      content_sha256: params.contentSha256,
    })
  ) {
    return;
  }
  const leaseMs = params.leaseMs ?? CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS;
  const getNow = params.now ?? Date.now;
  void (async () => {
    const claimToken = makeCloudDocSummaryClaimGeneration();
    let claimOwned = false;
    let stopHeartbeat: (() => void) | null = null;
    try {
      const claimed = await claimCloudDocAutoSummaryDispatch(params.db, {
        docId: params.docId,
        userId: params.userId,
        contentSha256: params.contentSha256,
        claimToken,
        leaseMs,
        now: getNow(),
        allowManualOverride: false,
      });
      if (!claimed) return;
      claimOwned = true;

      const excerpt = await extractBoundedSummaryExcerpt(params.ext, params.bytes);
      if (!excerpt) {
        claimOwned = false;
        await releaseCloudDocAutoSummaryDispatchClaim(params.db, {
          docId: params.docId,
          contentSha256: params.contentSha256,
          claimToken,
        }).catch(() => {});
        return;
      }

      const fenceValid = await refreshCloudDocAutoSummaryDispatchClaim(params.db, {
        docId: params.docId,
        userId: params.userId,
        contentSha256: params.contentSha256,
        claimToken,
        leaseMs,
        now: getNow(),
        allowManualOverride: false,
      });
      if (!fenceValid) {
        claimOwned = false;
        return;
      }

      stopHeartbeat = startClaimRefreshTimer(params.db, {
        docId: params.docId,
        userId: params.userId,
        contentSha256: params.contentSha256,
        claimToken,
        leaseMs,
        allowManualOverride: false,
      });
      const summary = await tryServerCompressionSummary({
        db: params.db,
        userId: params.userId,
        name: params.name,
        excerpt,
      });
      stopHeartbeat();
      stopHeartbeat = null;
      if (summary) {
        claimOwned = false;
        await applyCloudDocAutoAiSummaryIfUnchanged(params.db, {
          docId: params.docId,
          userId: params.userId,
          expectedContentSha256: params.contentSha256,
          aiSummary: summary,
          allowManualOverride: false,
          claimToken,
        });
        return;
      }

      claimOwned = false;
      await dispatchCloudDocAutoSummaryToDaemon({
        db: params.db,
        userId: params.userId,
        docId: params.docId,
        name: params.name,
        contentSha256: params.contentSha256,
        excerpt,
        jwtSigningKey: params.jwtSigningKey,
        rebalancer: params.rebalancer,
        findBridge: params.findBridge,
        allowManualOverride: false,
        existingClaimToken: claimToken,
        leaseMs,
        now: getNow,
      });
    } catch {
      if (claimOwned) {
        await releaseCloudDocAutoSummaryDispatchClaim(params.db, {
          docId: params.docId,
          contentSha256: params.contentSha256,
          claimToken,
        }).catch(() => {});
      }
      // Async refinement must never throw or disturb document write responses.
    } finally {
      stopHeartbeat?.();
    }
  })();
}

type OnDemandSummaryOutcome =
  | { outcome: 'skipped_unchanged'; doc: ReturnType<typeof rowToCloudDocItem> }
  | { outcome: 'skipped_empty' }
  | { outcome: 'completed'; doc: ReturnType<typeof rowToCloudDocItem> }
  | { outcome: 'queued' }
  | { outcome: 'queue_full' }
  | { outcome: 'unavailable' }
  | { outcome: 'failed' };

async function generateCloudDocSummaryOnDemand(params: {
  db: Database;
  storage: CloudDocStorage;
  doc: CloudDocRow;
  jwtSigningKey?: string;
  leaseMs?: number;
  now?: () => number;
  rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCloudDocAutoSummaryDispatch'> & Partial<Pick<DaemonPodRebalancer, 'publishAndAwaitCloudDocAutoSummaryDispatch'>>;
  findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
  remoteAckTimeoutMs?: number;
  queueTimeoutMs?: number;
}): Promise<OnDemandSummaryOutcome> {
  const leaseMs = params.leaseMs ?? CLOUD_DOC_AUTO_SUMMARY_CLAIM_LEASE_MS;
  const getNow = params.now ?? Date.now;
  let targetDoc = params.doc;
  let claimed: CloudDocRow | null = null;
  let claimToken = '';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (isCloudDocSummaryUpToDate(targetDoc)) {
      return { outcome: 'skipped_unchanged', doc: rowToCloudDocItem(targetDoc) };
    }
    claimToken = makeCloudDocSummaryClaimGeneration();
    claimed = await claimCloudDocAutoSummaryDispatch(params.db, {
      docId: targetDoc.id,
      userId: targetDoc.user_id,
      contentSha256: targetDoc.content_sha256,
      claimToken,
      leaseMs,
      now: getNow(),
      allowManualOverride: true,
      ignoreClearedError: true,
    });
    if (claimed) break;

    const latest = await getCloudDocById(params.db, targetDoc.id, targetDoc.user_id);
    if (!latest) return { outcome: 'failed' };
    if (isCloudDocSummaryUpToDate(latest)) {
      return { outcome: 'skipped_unchanged', doc: rowToCloudDocItem(latest) };
    }
    if (latest.content_sha256 !== targetDoc.content_sha256 && attempt === 0) {
      targetDoc = latest;
      continue;
    }
    const nowMs = getNow();
    const hasActiveClaim = isCloudDocSummaryClaimActive(latest, nowMs, leaseMs);
    return hasActiveClaim ? { outcome: 'queued' } : { outcome: 'failed' };
  }

  if (!claimed) {
    return { outcome: 'failed' };
  }

  let claimOwned = true;
  let stopHeartbeat: (() => void) | null = null;
  const releaseIfOwned = async (): Promise<void> => {
    if (!claimOwned) return;
    claimOwned = false;
    await releaseCloudDocAutoSummaryDispatchClaim(params.db, {
      docId: claimed!.id,
      contentSha256: claimed!.content_sha256,
      claimToken,
    }).catch(() => {});
  };

  try {
    let bytes: Buffer;
    try {
      bytes = await params.storage.read(claimed.storage_key);
    } catch {
      await releaseIfOwned();
      return { outcome: 'failed' };
    }
    if (!bytes || bytes.length === 0) {
      await releaseIfOwned();
      return { outcome: 'skipped_empty' };
    }

    const excerpt = await extractBoundedSummaryExcerpt(claimed.ext, bytes);
    if (!excerpt) {
      await releaseIfOwned();
      return { outcome: 'skipped_empty' };
    }

    const fenceValid = await refreshCloudDocAutoSummaryDispatchClaim(params.db, {
      docId: claimed.id,
      userId: claimed.user_id,
      contentSha256: claimed.content_sha256,
      claimToken,
      leaseMs,
      now: getNow(),
      allowManualOverride: true,
    });
    if (!fenceValid) {
      claimOwned = false;
      const latest = await getCloudDocById(params.db, claimed.id, claimed.user_id);
      if (latest && isCloudDocSummaryUpToDate(latest)) {
        return { outcome: 'skipped_unchanged', doc: rowToCloudDocItem(latest) };
      }
      return { outcome: 'failed' };
    }

    stopHeartbeat = startClaimRefreshTimer(params.db, {
      docId: claimed.id,
      userId: claimed.user_id,
      contentSha256: claimed.content_sha256,
      claimToken,
      leaseMs,
      allowManualOverride: true,
    });
    const summary = await tryServerCompressionSummary({
      db: params.db,
      userId: claimed.user_id,
      name: claimed.name,
      excerpt,
    });
    stopHeartbeat();
    stopHeartbeat = null;
    if (summary) {
      const updatedRow = await applyCloudDocAutoAiSummaryIfUnchanged(params.db, {
        docId: claimed.id,
        userId: claimed.user_id,
        expectedContentSha256: claimed.content_sha256,
        aiSummary: summary,
        allowManualOverride: true,
        claimToken,
      });
      if (updatedRow) {
        claimOwned = false;
        return { outcome: 'completed', doc: rowToCloudDocItem(updatedRow) };
      }
      await releaseIfOwned();
      const latest = await getCloudDocById(params.db, claimed.id, claimed.user_id);
      if (latest && isCloudDocSummaryUpToDate(latest)) {
        return { outcome: 'skipped_unchanged', doc: rowToCloudDocItem(latest) };
      }
      return { outcome: 'failed' };
    }

    claimOwned = false;
    const dispatched = await dispatchCloudDocAutoSummaryToDaemon({
      db: params.db,
      userId: claimed.user_id,
      docId: claimed.id,
      name: claimed.name,
      contentSha256: claimed.content_sha256,
      excerpt,
      jwtSigningKey: params.jwtSigningKey,
      allowManualOverride: true,
      requireSummaryAck: true,
      existingClaimToken: claimToken,
      leaseMs,
      now: getNow,
      rebalancer: params.rebalancer,
      findBridge: params.findBridge,
      awaitRemoteAck: true,
      remoteAckTimeoutMs: params.remoteAckTimeoutMs,
      queueTimeoutMs: params.queueTimeoutMs,
    });
    if (dispatched === 'queued') {
      return { outcome: 'queued' };
    }
    if (dispatched === 'queue_full') {
      return { outcome: 'queue_full' };
    }
    const latest = await getCloudDocById(params.db, claimed.id, claimed.user_id);
    if (latest && isCloudDocSummaryUpToDate(latest)) {
      return { outcome: 'skipped_unchanged', doc: rowToCloudDocItem(latest) };
    }
    return { outcome: 'unavailable' };
  } catch {
    await releaseIfOwned();
    return { outcome: 'failed' };
  } finally {
    stopHeartbeat?.();
  }
}

async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]!);
      }
    }),
  );
  return results;
}

async function invalidateSkillDocsForMutation(
  db: Database,
  hub: GlobalTaskHub,
  params: {
    ownerUserId: string;
    actorUserId?: string | null;
    docIds?: readonly string[];
    folderIds?: readonly string[];
    extraUserIds?: readonly string[];
    extraTeamIds?: readonly string[];
  },
): Promise<void> {
  try {
    const recipients = await listCloudDocSkillIndexRecipientUserIds(db, params);
    if (recipients.length > 0 && typeof hub.notifyCloudSkillDocsInvalidated === 'function') {
      await hub.notifyCloudSkillDocsInvalidated(db, recipients);
    }
  } catch {
    // Best-effort WS cache invalidation; never fail a committed Cloud Docs HTTP route.
  }
}

async function persistNewCloudDoc(
  c: RouteContext,
  storage: CloudDocStorage,
  params: {
    userId: string;
    folderId: string | null;
    name: string;
    ext: string;
    mimeType: string;
    bytes: Buffer;
    hub?: GlobalTaskHub;
  },
): Promise<{ row: CloudDocRow; bytesWritten: number } | Response> {
  const docId = `cdoc_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const storageKey = buildCloudDocStorageKey(params.userId, docId, 1);

  let writeResult: { sizeBytes: number; sha256: string };
  try {
    writeResult = await storage.write(storageKey, params.bytes);
  } catch {
    return c.json({ error: 'cloud_doc_storage_error' }, 500);
  }

  const aiSummary = await deriveAutoAiSummaryFromBytes(params.ext, params.bytes);

  try {
    const row = await insertCloudDoc(c.env.DB, {
      id: docId,
      userId: params.userId,
      folderId: params.folderId,
      name: params.name,
      ext: params.ext,
      mimeType: params.mimeType,
      sizeBytes: writeResult.sizeBytes,
      contentSha256: writeResult.sha256,
      storageKey,
      aiSummary,
      aiSummarySource: 'auto',
    });
    scheduleCloudDocAutoSummary({
      db: c.env.DB,
      userId: row.user_id,
      docId: row.id,
      name: row.name,
      ext: row.ext,
      contentSha256: row.content_sha256,
      bytes: params.bytes,
      aiSummarySource: row.ai_summary_source,
      aiSummary: row.ai_summary,
      aiSummaryContentSha256: row.ai_summary_content_sha256,
      jwtSigningKey: c.env.JWT_SIGNING_KEY,
    });
    scheduleCloudDocVectorIndex({
      db: c.env.DB,
      docId: row.id,
      ext: row.ext,
      contentSha256: row.content_sha256,
      bytes: params.bytes,
    });
    await invalidateSkillDocsForMutation(c.env.DB, params.hub ?? globalTaskHub, {
      ownerUserId: row.user_id,
      docIds: [row.id],
      folderIds: row.folder_id ? [row.folder_id] : [],
    });
    return { row, bytesWritten: writeResult.sizeBytes };
  } catch (err) {
    if (isDefinitelyUncommittedDbError(err)) {
      await storage.delete(storageKey).catch(() => {});
    }
    return c.json({ error: 'cloud_doc_db_error' }, 500);
  }
}

type PreparedCloudDocWriteResult<TExtra = unknown> =
  | { ok: false; response: Response }
  | {
      ok: true;
      nextBytes: Buffer;
      name?: string;
      ext?: string;
      mimeType?: string;
      folderId?: string | null;
      hasFolderId?: boolean;
      extra?: TExtra;
    };

async function executeFencedCloudDocWrite<TValidated = undefined, TExtra = unknown>(
  c: RouteContext,
  storage: CloudDocStorage,
  params: {
    docId: string;
    actorUserId: string;
    expectedVersion?: number;
    forbiddenCode?: string;
    enforceAiRolloutGate?: boolean;
    hub?: GlobalTaskHub;
    validateBeforeLease?: (
      tx: Database,
      current: CloudDocRow,
      currentVersion: number,
      isOwner: boolean,
    ) => Promise<{ ok: true; value: TValidated } | { ok: false; response: Response }>;
    prepareNextBytes: (
      current: CloudDocRow,
      currentVersion: number,
      validated: TValidated,
      leaseToken: string,
    ) => Promise<PreparedCloudDocWriteResult<TExtra>>;
  },
): Promise<
  | { ok: false; response: Response }
  | { ok: true; doc: CloudDocRow; role: 'owner' | 'editor'; bytesWritten: number; extra?: TExtra }
> {
  return lockCloudDocCommit(params.docId, async () => {
    type Tx1Outcome =
      | { ok: false; response: Response }
      | {
          ok: true;
          current: CloudDocRow;
          currentVersion: number;
          currentSaveSeq: number;
          isOwner: boolean;
          leaseToken: string;
          nextLeaseEpoch: number;
          validated: TValidated;
        };

    const tx1 = await runWithCloudDocTx<Tx1Outcome>(c.env.DB, async (tx) => {
      const lockedRow = await getCloudDocByIdForUpdate(tx, params.docId);
      if (!lockedRow) {
        return { ok: false, response: c.json({ error: 'not_found' }, 404) };
      }

      const liveAccess = await resolveCloudDocAccess(tx, params.docId, params.actorUserId);
      if (!liveAccess.allowed) {
        return { ok: false, response: c.json({ error: 'not_found' }, 404) };
      }
      if (liveAccess.role !== 'editor') {
        return { ok: false, response: c.json({ error: params.forbiddenCode ?? 'forbidden' }, 403) };
      }

      const current = lockedRow;
      const currentVersion = parseCloudDocVersion(current.doc_version);
      if (currentVersion === null) {
        return { ok: false, response: c.json({ error: 'cloud_doc_invalid_version' }, 500) };
      }
      if (params.expectedVersion !== undefined && params.expectedVersion !== currentVersion) {
        return { ok: false, response: c.json({ error: 'version_conflict', currentVersion }, 409) };
      }

      const now = Date.now();
      const rolloutReady = await isCloudDocWopiDbLocksReady(tx);
      const aiEnvDisabled = params.enforceAiRolloutGate === true && !isCloudDocAiWritesEnabled(c.env);
      if (!rolloutReady || aiEnvDisabled) {
        return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.AI_WRITES_DRAINING }, 503) };
      }

      if (Number(current.write_lease_expires_at ?? 0) > now) {
        return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.WRITE_IN_PROGRESS }, 409) };
      }

      const [activeWopiLocks, activeLiveOps] = await Promise.all([
        listActiveWopiLocksForDoc(tx, params.docId, now),
        listActiveCloudDocLiveOpsForDoc(tx, params.docId),
      ]);
      if (activeLiveOps.length > 0) {
        return {
          ok: false,
          response: c.json(
            {
              error: CLOUD_DOC_ERROR_CODES.LIVE_OP_IN_FLIGHT,
              opId: activeLiveOps[0]!.op_id,
              status: activeLiveOps[0]!.status,
            },
            409,
          ),
        };
      }
      if (activeWopiLocks.length > 0 && (resolveOfficeEngine(c.env) !== 'collabora'
        || !(await clearAbandonedCloudDocWopiLocksInTx(tx, params.docId, activeWopiLocks, now)))) {
        return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE }, 409) };
      }

      let validated = undefined as TValidated;
      if (params.validateBeforeLease) {
        const checked = await params.validateBeforeLease(tx, current, currentVersion, liveAccess.isOwner);
        if (!checked.ok) {
          return { ok: false, response: checked.response };
        }
        validated = checked.value;
      }

      const leaseToken = randomUUID();
      const nextLeaseEpoch = (Number(current.write_lease_epoch ?? 0) || 0) + 1;
      const leaseExpiresAt = now + 45_000;
      await acquireCloudDocWriteLeaseInTx(tx, {
        docId: current.id,
        leaseToken,
        nextLeaseEpoch,
        leaseExpiresAt,
      });

      return {
        ok: true,
        current,
        currentVersion,
        currentSaveSeq: Number(current.save_seq ?? 0) || 0,
        isOwner: liveAccess.isOwner,
        leaseToken,
        nextLeaseEpoch,
        validated,
      };
    });

    if (!tx1.ok) {
      return { ok: false, response: tx1.response };
    }

    const releaseLeaseBestEffort = () =>
      releaseCloudDocWriteLease(c.env.DB, {
        docId: tx1.current.id,
        leaseToken: tx1.leaseToken,
        leaseEpoch: tx1.nextLeaseEpoch,
      }).catch(() => {});

    const documentKey = computeCloudDocDocumentKey(tx1.current.id, tx1.currentVersion);
    const collaboration = await prepareCloudDocCollaborativeWrite(c.env.DB, c.env, tx1.current, documentKey, {
      token: tx1.leaseToken, epoch: tx1.nextLeaseEpoch,
    }).catch(() => ({ ok: false as const }));
    if (!collaboration.ok) {
      await releaseLeaseBestEffort();
      return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE }, 409) };
    }
    const current = collaboration.doc;
    const currentSaveSeq = Number(current.save_seq ?? 0);
    if (params.expectedVersion !== undefined && currentSaveSeq !== tx1.currentSaveSeq) {
      await releaseLeaseBestEffort();
      return { ok: false, response: c.json({ error: 'version_conflict', currentVersion: tx1.currentVersion, saveSeq: currentSaveSeq }, 409) };
    }

    const prepared = await params.prepareNextBytes(current, tx1.currentVersion, tx1.validated, tx1.leaseToken);
    if (!prepared.ok) {
      await releaseLeaseBestEffort();
      return { ok: false, response: prepared.response };
    }

    const nextVersion = tx1.currentVersion + 1;
    const newStorageKey = buildCloudDocStorageKey(tx1.current.user_id, tx1.current.id, nextVersion);
    const autoAiSummary = await deriveAutoAiSummaryFromBytes(
      prepared.ext ?? current.ext,
      prepared.nextBytes,
    );

    let writeResult: { sizeBytes: number; sha256: string };
    try {
      writeResult = await storage.write(newStorageKey, prepared.nextBytes);
    } catch {
      await releaseLeaseBestEffort();
      return { ok: false, response: c.json({ error: 'cloud_doc_storage_error' }, 500) };
    }

    let committedDoc: CloudDocRow | null = null;
    try {
      const commitRes = await runWithCloudDocTx(c.env.DB, async (tx) => {
        await getCloudDocByIdForUpdate(tx, tx1.current.id);
        return commitCloudDocContentWithLeaseInTx(tx, {
          docId: tx1.current.id,
          userId: tx1.current.user_id,
          expectedVersion: tx1.currentVersion,
          bumpVersion: true,
          bumpSaveSeq: false,
          currentSaveSeq: currentSaveSeq,
          leaseToken: tx1.leaseToken,
          leaseEpoch: tx1.nextLeaseEpoch,
          now: Date.now(),
          newStorageKey,
          sizeBytes: writeResult.sizeBytes,
          contentSha256: writeResult.sha256,
          name: prepared.name,
          ext: prepared.ext,
          mimeType: prepared.mimeType,
          folderId: prepared.folderId,
          hasFolderId: prepared.hasFolderId,
          autoAiSummary,
        });
      });

      if (commitRes.status === 'conflict') {
        await storage.delete(newStorageKey).catch(() => {});
        await releaseLeaseBestEffort();
        return {
          ok: false,
          response: c.json({ error: 'version_conflict', currentVersion: tx1.currentVersion }, 409),
        };
      }
      committedDoc = commitRes.doc;
    } catch (err) {
      if (isDefinitelyUncommittedDbError(err)) {
        await storage.delete(newStorageKey).catch(() => {});
        await releaseLeaseBestEffort();
        return { ok: false, response: c.json({ error: 'cloud_doc_db_error' }, 500) };
      }
      const liveKey = await queryCloudDocStorageKey(c.env.DB, tx1.current.id).catch(() => null);
      if (liveKey === newStorageKey) {
        committedDoc = {
          ...current,
          storage_key: newStorageKey,
          size_bytes: writeResult.sizeBytes,
          content_sha256: writeResult.sha256,
          doc_version: nextVersion,
          save_seq: currentSaveSeq,
          ...(prepared.name !== undefined ? { name: prepared.name } : {}),
          ...(prepared.ext !== undefined ? { ext: prepared.ext } : {}),
          ...(prepared.mimeType !== undefined ? { mime_type: prepared.mimeType } : {}),
          ...(prepared.hasFolderId ? { folder_id: prepared.folderId ?? null } : {}),
        };
      } else {
        if (liveKey !== null) {
          await storage.delete(newStorageKey).catch(() => {});
        }
        return { ok: false, response: c.json({ error: 'cloud_doc_db_error' }, 500) };
      }
    }

    if (current.storage_key !== newStorageKey) {
      await deletePreviousStorageKeyIfNotPinned(c.env.DB, storage, tx1.current.id, current.storage_key, newStorageKey).catch(() => {});
    }

    if (resolveOfficeEngine(c.env) === 'onlyoffice') {
      await closeSupersededOnlyOfficeRooms(c.env.DB, c.env, current, documentKey, collaboration.legacyCleanUsers).catch(() => {});
    }
    const finalVersion = parseCloudDocVersion(committedDoc.doc_version) ?? nextVersion;
    const finalSaveSeq = Number(committedDoc.save_seq ?? currentSaveSeq) || 0;
    void (params.hub ?? globalTaskHub).notifyCloudDocUpdated(c.env.DB, {
      docId: committedDoc.id,
      docVersion: finalVersion,
      saveSeq: finalSaveSeq,
      contentSha256: writeResult.sha256,
    }).catch(() => {});
    scheduleCloudDocAutoSummary({
      db: c.env.DB,
      userId: committedDoc.user_id,
      docId: committedDoc.id,
      name: committedDoc.name,
      ext: committedDoc.ext,
      contentSha256: writeResult.sha256,
      bytes: prepared.nextBytes,
      aiSummarySource: committedDoc.ai_summary_source,
      aiSummary: committedDoc.ai_summary,
      aiSummaryContentSha256: committedDoc.ai_summary_content_sha256,
      jwtSigningKey: c.env.JWT_SIGNING_KEY,
    });
    scheduleCloudDocVectorIndex({
      db: c.env.DB,
      docId: committedDoc.id,
      ext: committedDoc.ext,
      contentSha256: writeResult.sha256,
      bytes: prepared.nextBytes,
    });
    await invalidateSkillDocsForMutation(c.env.DB, params.hub ?? globalTaskHub, {
      ownerUserId: committedDoc.user_id,
      actorUserId: params.actorUserId,
      docIds: [committedDoc.id],
      folderIds: [tx1.current.folder_id, committedDoc.folder_id].filter((id): id is string => Boolean(id)),
    });

    return {
      ok: true,
      doc: committedDoc,
      role: tx1.isOwner ? 'owner' : 'editor',
      bytesWritten: writeResult.sizeBytes,
      extra: prepared.extra,
    };
  });
}

export async function commitUpdatedCloudDocBytes(
  c: RouteContext,
  storage: CloudDocStorage,
  params: {
    current: CloudDocRow;
    currentVersion: number;
    nextBytes: Buffer;
    name?: string;
    ext?: string;
    mimeType?: string;
    folderId?: string | null;
    hasFolderId?: boolean;
  },
): Promise<{ doc: CloudDocRow; bytesWritten: number } | Response> {
  const nextVersion = params.currentVersion + 1;
  const newStorageKey = buildCloudDocStorageKey(params.current.user_id, params.current.id, nextVersion);
  const autoAiSummary = await deriveAutoAiSummaryFromBytes(params.ext ?? params.current.ext, params.nextBytes);
  let writeResult: { sizeBytes: number; sha256: string };
  try {
    writeResult = await storage.write(newStorageKey, params.nextBytes);
  } catch {
    return c.json({ error: 'cloud_doc_storage_error' }, 500);
  }

  try {
    const committed = await commitCloudDocContent(c.env.DB, {
      docId: params.current.id,
      userId: params.current.user_id,
      expectedVersion: params.currentVersion,
      bumpVersion: true,
      newStorageKey,
      sizeBytes: writeResult.sizeBytes,
      contentSha256: writeResult.sha256,
      name: params.name,
      ext: params.ext,
      mimeType: params.mimeType,
      folderId: params.folderId,
      hasFolderId: params.hasFolderId,
      autoAiSummary,
    });
    if (committed.status === 'conflict') {
      await storage.delete(newStorageKey).catch(() => {});
      return c.json({ error: 'version_conflict', currentVersion: params.currentVersion }, 409);
    }
    if (params.current.storage_key !== newStorageKey) {
      await deletePreviousStorageKeyIfNotPinned(c.env.DB, storage, params.current.id, params.current.storage_key, newStorageKey).catch(() => {});
    }
    const finalVersion = parseCloudDocVersion(committed.doc.doc_version) ?? nextVersion;
    const finalSaveSeq = Number(committed.doc.save_seq ?? 0) || 0;
    void globalTaskHub.notifyCloudDocUpdated(c.env.DB, {
      docId: committed.doc.id,
      docVersion: finalVersion,
      saveSeq: finalSaveSeq,
      contentSha256: writeResult.sha256,
    }).catch(() => {});
    void invalidateSkillDocsForMutation(c.env.DB, globalTaskHub, {
      ownerUserId: committed.doc.user_id,
      docIds: [committed.doc.id],
      folderIds: [params.current.folder_id, committed.doc.folder_id].filter((id): id is string => Boolean(id)),
    });
    scheduleCloudDocAutoSummary({
      db: c.env.DB,
      userId: committed.doc.user_id,
      docId: committed.doc.id,
      name: committed.doc.name,
      ext: committed.doc.ext,
      contentSha256: writeResult.sha256,
      bytes: params.nextBytes,
      aiSummarySource: committed.doc.ai_summary_source,
      aiSummary: committed.doc.ai_summary,
      aiSummaryContentSha256: committed.doc.ai_summary_content_sha256,
      jwtSigningKey: c.env.JWT_SIGNING_KEY,
    });
    scheduleCloudDocVectorIndex({
      db: c.env.DB,
      docId: committed.doc.id,
      ext: committed.doc.ext,
      contentSha256: writeResult.sha256,
      bytes: params.nextBytes,
    });
    return { doc: committed.doc, bytesWritten: writeResult.sizeBytes };
  } catch (err) {
    if (isDefinitelyUncommittedDbError(err)) {
      await storage.delete(newStorageKey).catch(() => {});
    }
    return c.json({ error: 'cloud_doc_db_error' }, 500);
  }
}

function buildInternalOnlyOfficeDocUrl(
  c: RouteContext,
  doc: CloudDocRow,
  docVersion: number,
  userId: string,
  actorName: string,
  docBuilderWriteLease?: string,
): string {
  const documentKey = computeCloudDocDocumentKey(doc.id, docVersion);
  const fileToken = signCloudDocOnlyOfficeToken(
    {
      cloudDocId: doc.id,
      userId,
      actorName,
      docVersion,
      documentKey,
      ...(docBuilderWriteLease ? { docBuilderWriteLease } : {}),
    },
    c.env.JWT_SIGNING_KEY,
    300,
  );
  const serverBaseUrl = resolveRequestServerOrigin(c, c.env) || 'http://localhost:19138';
  return `${serverBaseUrl}${CLOUD_DOCS_ONLYOFFICE_FILE_PATH}/${fileToken}`;
}

export interface RegularUserAuthContext {
  userId: string;
  daemonOwnerUserId?: string;
  serverId?: string;
  sva?: number;
  issuedAt?: number;
}

type RegularUserAuthResolution =
  | { ok: true; auth: RegularUserAuthContext }
  | { ok: false; response: Response; reason?: string };

async function resolveRegularUserAuthWithReason(c: RouteContext): Promise<RegularUserAuthResolution> {
  const outcome = await resolveAuthOutcome(c);
  if (!outcome.auth) {
    return { ok: false, response: authFailureResponse(c, outcome) };
  }
  if (outcome.auth.scope === 'doc_collaborator') {
    return { ok: false, response: c.json({ error: 'forbidden' }, 403), reason: 'doc_collaborator_forbidden' };
  }
  if (outcome.auth.nodeRole !== undefined || outcome.auth.serverId !== undefined) {
    if (outcome.auth.nodeRole !== NODE_ROLE.FULL || !outcome.auth.serverId) {
      return { ok: false, response: c.json({ error: 'forbidden', reason: 'controlled_node_forbidden' }, 403), reason: 'controlled_node_forbidden' };
    }
    const operationalResolution = await resolveMachineOperationalUserWithReason(c.env.DB, {
      token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: outcome.auth.serverId,
      sourceOwnerUserId: outcome.auth.userId,
      now: Date.now(),
    });
    if (!operationalResolution.ok) {
      if (operationalResolution.invalidReason === 'turn_authority_invalidated') {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      return { ok: false, response: c.json({ error: 'forbidden', reason: 'invalid_shared_machine_authority' }, 403), reason: 'invalid_shared_machine_authority' };
    }
    const operational = operationalResolution.user;
    if (
      operational.authorityKind === 'absent'
      && !await isHostCliControlEnabled(c.env.DB, outcome.auth.serverId, outcome.auth.userId, operational.authorityKind)
      && await isSharedOrContributedServer(c.env.DB, outcome.auth.serverId)
    ) {
      return { ok: false, response: c.json({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' }, 403), reason: 'shared_host_daemon_authority_required' };
    }
    return {
      ok: true,
      auth: {
        userId: operational.delegatedActorUserId ?? operational.userId,
        daemonOwnerUserId: outcome.auth.userId,
        serverId: outcome.auth.serverId,
      },
    };
  }
  return {
    ok: true,
    auth: {
      userId: outcome.auth.userId,
      ...(typeof outcome.auth.sva === 'number' ? { sva: outcome.auth.sva } : {}),
      ...(typeof outcome.auth.issuedAt === 'number' ? { issuedAt: outcome.auth.issuedAt } : {}),
    },
  };
}

export async function resolveRegularUserAuth(c: RouteContext): Promise<RegularUserAuthContext | Response> {
  const res = await resolveRegularUserAuthWithReason(c);
  return res.ok ? res.auth : res.response;
}

async function requireRegularUser(c: RouteContext): Promise<{ userId: string; sva?: number; issuedAt?: number } | Response> {
  const resolved = await resolveRegularUserAuth(c);
  if (resolved instanceof Response) return resolved;
  return {
    userId: resolved.userId,
    ...(resolved.sva !== undefined ? { sva: resolved.sva } : {}),
    ...(resolved.issuedAt !== undefined ? { issuedAt: resolved.issuedAt } : {}),
  };
}

export function createCloudDocsRoutes(storage: CloudDocStorage, hub: GlobalTaskHub = globalTaskHub) {
  const routes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

  // ── Cloud Docs: List folders, documents & shared items ──────────────────────
  routes.get('/cloud-docs', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const folderIdParam = c.req.query('folderId');
    const allFolders = folderIdParam === undefined || folderIdParam === '*';
    const folderId = !allFolders ? (folderIdParam ? folderIdParam.trim() : null) : undefined;
    const search = c.req.query('search') ?? '';

    const [folders, docs, shared] = await Promise.all([
      listCloudDocFolders(c.env.DB, auth.userId),
      listCloudDocs(c.env.DB, auth.userId, {
        folderId,
        allFolders,
        search,
      }),
      listSharedCloudItemsForUser(c.env.DB, auth.userId, {
        folderId,
        allFolders,
        search,
      }),
    ]);

    return c.json({
      folders,
      docs,
      sharedFolders: shared.sharedFolders,
      sharedDocs: shared.sharedDocs,
    });
  });

  // ── Cloud Docs: Bounded AI Skill Index for session startup ──────────────────
  routes.get('/cloud-docs/skill-index', async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;
    const rawOrgUnitsHeader = c.req.header(KNOWLEDGE_MOUNT_ORG_UNITS_HEADER)?.trim() ?? '';
    const projectKeyHeader = c.req.header(KNOWLEDGE_MOUNT_PROJECT_KEY_HEADER)?.trim() || null;
    const orgUnitAncestorIds = rawOrgUnitsHeader
      ? rawOrgUnitsHeader.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const ownerUserId = auth.daemonOwnerUserId ?? auth.userId;

    const isMissingKnowledgeMountsSchemaError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      return /(?:no such table|does not exist).*(?:knowledge_mounts|knowledge_scope_prefs)|(?:knowledge_mounts|knowledge_scope_prefs).*(?:no such table|does not exist)/i.test(msg);
    };

    const filterAndPackCandidates = async (
      rawCandidates: Parameters<typeof packMatchedSkillCandidates>[0],
      sharedAudience?: { ownerUserId: string; actingUserId: string; collaboratorUserIds: string[] },
      sharedMode = false,
      extraMeta?: { visibility?: 'actor_private' | 'shared_common'; audienceDigest?: string },
    ) => {
      try {
        const { filterLegacySkillCandidates } = await import('../cloud-docs/scoped-knowledge-resolver.js');
        const filtered = await filterLegacySkillCandidates(c.env.DB, {
          ownerUserId,
          actorUserId: auth.userId,
          orgUnitAncestorIds,
          projectKey: projectKeyHeader,
          ...(sharedAudience ? { sharedAudience } : {}),
          sharedMode,
          candidates: rawCandidates,
        });
        if (filtered.failClosed) {
          return {
            docs: [],
            foldedFolders: [],
            totalMatched: 0,
            truncated: false,
            visibility: 'shared_common' as const,
            audienceDigest: 'fail_closed',
          };
        }
        const packed = packMatchedSkillCandidates(filtered.candidates);
        return {
          ...packed,
          ...(filtered.optedOut ? { truncated: false } : {}),
          ...(extraMeta?.visibility ? { visibility: extraMeta.visibility } : {}),
          ...(extraMeta?.audienceDigest ? { audienceDigest: extraMeta.audienceDigest } : {}),
        };
      } catch (err) {
        const hasExplicitScope = sharedMode || orgUnitAncestorIds.length > 0 || Boolean(projectKeyHeader);
        if (!hasExplicitScope && isMissingKnowledgeMountsSchemaError(err)) {
          // Legacy isolated DB schemas without knowledge_mounts tables retain pre-mount index.
          const packed = packMatchedSkillCandidates(rawCandidates);
          return {
            ...packed,
            ...(extraMeta?.visibility ? { visibility: extraMeta.visibility } : {}),
            ...(extraMeta?.audienceDigest ? { audienceDigest: extraMeta.audienceDigest } : {}),
          };
        }
        return {
          docs: [],
          foldedFolders: [],
          totalMatched: 0,
          truncated: false,
          visibility: (sharedMode ? 'shared_common' : extraMeta?.visibility) ?? 'shared_common',
          audienceDigest: 'fail_closed',
        };
      }
    };

    if (auth.serverId) {
      const historyIsolated = c.req.header(CLOUD_DOCS_HISTORY_ISOLATED_HEADER) === '1';
      if (!historyIsolated) {
        try {
          const audience = await listSharedSessionAudienceUserIds(
            c.env.DB,
            auth.serverId,
            c.req.header(CLOUD_DOCS_SESSION_NAME_HEADER),
          );
          if (!audience.ownerUserId) {
            return c.json({
              docs: [],
              foldedFolders: [],
              totalMatched: 0,
              truncated: false,
              visibility: 'shared_common',
              audienceDigest: 'fail_closed',
            });
          }
          if (audience.collaboratorUserIds.length > 0) {
            const collectedCommon = await collectCommonCloudSkillDocsCandidates(c.env.DB, {
              ownerUserId: audience.ownerUserId,
              actingUserId: auth.userId,
              collaboratorUserIds: audience.collaboratorUserIds,
            });
            if (collectedCommon.tooLarge) {
              return c.json({
                docs: [],
                foldedFolders: [],
                totalMatched: 0,
                truncated: false,
                visibility: 'shared_common',
              });
            }
            const filteredCommon = await filterAndPackCandidates(
              collectedCommon.candidates,
              {
                ownerUserId: audience.ownerUserId,
                actingUserId: auth.userId,
                collaboratorUserIds: audience.collaboratorUserIds,
              },
              true,
              {
                visibility: collectedCommon.visibility,
                audienceDigest: collectedCommon.audienceDigest,
              },
            );
            return c.json(filteredCommon);
          }
        } catch {
          return c.json({
            docs: [],
            foldedFolders: [],
            totalMatched: 0,
            truncated: false,
            visibility: 'shared_common',
            audienceDigest: 'fail_closed',
          });
        }
      }
      const privateCandidates = await collectMatchedCloudSkillDocsForUser(c.env.DB, auth.userId);
      const filteredPrivate = await filterAndPackCandidates(
        privateCandidates,
        undefined,
        false,
        {
          visibility: 'actor_private',
          audienceDigest: `private:${createHash('sha256').update(`private\0${auth.userId}`, 'utf8').digest('hex').slice(0, 16)}`,
        },
      );
      return c.json(filteredPrivate);
    }
    const candidates = await collectMatchedCloudSkillDocsForUser(c.env.DB, auth.userId);
    const filtered = await filterAndPackCandidates(candidates);
    return c.json(filtered);
  });

  // ── Cloud Docs: Exact per-doc & per-target authorization for session identity ──
  routes.post(`/cloud-docs${CLOUD_DOCS_IDENTITY_AUTH_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;

    let body: {
      docIds?: unknown;
      targets?: unknown;
    };
    try {
      body = (await c.req.json()) as { docIds?: unknown; targets?: unknown };
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const rawDocIds = Array.isArray(body.docIds) ? body.docIds : [];
    const docIds: string[] = [];
    const seenDocIds = new Set<string>();
    for (const rawId of rawDocIds) {
      if (typeof rawId !== 'string') continue;
      const clean = rawId.trim();
      if (!clean || seenDocIds.has(clean)) continue;
      seenDocIds.add(clean);
      docIds.push(clean);
      if (docIds.length > CLOUD_DOC_IDENTITY_AUTH_MAX_DOC_IDS) {
        return c.json({
          error: 'identity_authorization_doc_limit_exceeded',
          maxDocIds: CLOUD_DOC_IDENTITY_AUTH_MAX_DOC_IDS,
        }, 400);
      }
    }

    const rawTargets = Array.isArray(body.targets) ? body.targets : [];
    const targets: Array<{
      sessionName: string;
      sessionInstanceId: string;
      runtimeEpoch: string;
      actorKind: 'owner' | 'participant';
      actorUserId: string | null;
      projectId?: string | null;
      projectName?: string | null;
    }> = [];
    const invalidTargets: Array<{
      sessionName: string;
      sessionInstanceId?: string;
      runtimeEpoch?: string;
      actorKind?: 'owner' | 'participant';
      actorUserId?: string | null;
    }> = [];
    const seenTargets = new Set<string>();
    for (const rawTarget of rawTargets) {
      if (!rawTarget || typeof rawTarget !== 'object') continue;
      const item = rawTarget as Record<string, unknown>;
      const sessionName = typeof item.sessionName === 'string' ? item.sessionName.trim() : '';
      if (!sessionName) continue;
      const sessionInstanceId = typeof item.sessionInstanceId === 'string' ? item.sessionInstanceId.trim() : '';
      const runtimeEpoch = typeof item.runtimeEpoch === 'string' ? item.runtimeEpoch.trim() : '';
      const actorKind = item.actorKind === 'owner' || item.actorKind === 'participant' ? item.actorKind : undefined;
      const actorUserId = typeof item.actorUserId === 'string' && item.actorUserId.trim()
        ? item.actorUserId.trim()
        : null;
      const dedupeKey = `${sessionName}\0${sessionInstanceId}\0${runtimeEpoch}\0${actorKind ?? ''}\0${actorUserId ?? ''}`;
      if (seenTargets.has(dedupeKey)) continue;
      seenTargets.add(dedupeKey);
      if (seenTargets.size > CLOUD_DOC_IDENTITY_AUTH_MAX_TARGETS) {
        return c.json({
          error: 'identity_authorization_target_limit_exceeded',
          maxTargets: CLOUD_DOC_IDENTITY_AUTH_MAX_TARGETS,
        }, 400);
      }
      const isOwnerActorMismatch = actorKind === 'owner' && actorUserId !== null && actorUserId !== auth.userId;
      const isParticipantActorMismatch = actorKind === 'participant' && (!actorUserId || actorUserId !== auth.userId);
      if (!sessionInstanceId || !runtimeEpoch || !actorKind || isOwnerActorMismatch || isParticipantActorMismatch) {
        invalidTargets.push({
          sessionName,
          ...(sessionInstanceId ? { sessionInstanceId } : {}),
          ...(runtimeEpoch ? { runtimeEpoch } : {}),
          ...(actorKind ? { actorKind } : {}),
          ...(actorUserId !== null ? { actorUserId } : {}),
        });
        continue;
      }
      targets.push({
        sessionName,
        sessionInstanceId,
        runtimeEpoch,
        actorKind,
        // Normalize authoritative acting user exclusively from authenticated server context.
        actorUserId: auth.userId,
        ...(typeof item.projectId === 'string' && item.projectId.trim()
          ? { projectId: item.projectId.trim() }
          : {}),
        ...(typeof item.projectName === 'string' && item.projectName.trim()
          ? { projectName: item.projectName.trim() }
          : {}),
      });
    }

    if (targets.length === 0 && invalidTargets.length === 0) {
      return c.json({ error: 'identity_authorization_target_required' }, 400);
    }

    const allowedDocSet = await resolveCloudDocsBatchAccess(c.env.DB, docIds, auth.userId);
    const allowedDocIds = [...allowedDocSet];
    const authServerId = typeof auth.serverId === 'string' ? auth.serverId.trim() : '';

    const denyResultForTarget = (t: {
      sessionName: string;
      sessionInstanceId?: string;
      runtimeEpoch?: string;
      actorKind?: 'owner' | 'participant';
      actorUserId?: string | null;
    }) => ({
      ...(authServerId ? { serverId: authServerId } : {}),
      sessionName: t.sessionName,
      ...(t.sessionInstanceId ? { sessionInstanceId: t.sessionInstanceId } : {}),
      ...(t.runtimeEpoch ? { runtimeEpoch: t.runtimeEpoch } : {}),
      ...(t.actorKind ? { actorKind: t.actorKind } : {}),
      ...(t.actorUserId !== undefined ? { actorUserId: t.actorUserId } : {}),
      authorized: false,
      allowedDocIds: [] as string[],
    });

    const plugin = getLoadedEnterpriseServerPlugin();
    if (typeof plugin?.authorizeSessionIdentityTargets !== 'function' || !authServerId || targets.length === 0) {
      // Fail closed when target authorization hook is absent or no valid bound target exists.
      return c.json({
        allowedDocIds,
        authorizedSessionNames: [],
        targets: [...targets.map(denyResultForTarget), ...invalidTargets.map(denyResultForTarget)],
      });
    }

    try {
      const decision = await plugin.authorizeSessionIdentityTargets(c.env.DB, {
        actorUserId: auth.userId,
        daemonOwnerUserId: auth.daemonOwnerUserId ?? auth.userId,
        serverId: authServerId,
        docIds: allowedDocIds,
        targets,
      });
      if (!decision || !Array.isArray(decision.authorizedTargets)) {
        return c.json({
          allowedDocIds,
          authorizedSessionNames: [],
          targets: [...targets.map(denyResultForTarget), ...invalidTargets.map(denyResultForTarget)],
        });
      }
      const decisionAclEpoch = typeof decision.aclEpoch === 'number' && Number.isFinite(decision.aclEpoch)
        ? decision.aclEpoch
        : undefined;
      const authorizedSessionNames: string[] = [];
      const targetResults = targets.map((t) => {
        const matched = decision.authorizedTargets.find((entry) => (
          entry
          && typeof entry.serverId === 'string'
          && entry.serverId.trim() === authServerId
          && typeof entry.sessionName === 'string'
          && entry.sessionName.trim() === t.sessionName
          && typeof entry.sessionInstanceId === 'string'
          && entry.sessionInstanceId.trim() === t.sessionInstanceId
          && typeof entry.runtimeEpoch === 'string'
          && entry.runtimeEpoch.trim() === t.runtimeEpoch
          && entry.actorKind === t.actorKind
          && typeof entry.actorUserId === 'string'
          && entry.actorUserId.trim() === auth.userId
          && typeof entry.aclEpoch === 'number'
          && Number.isFinite(entry.aclEpoch)
          && (decisionAclEpoch === undefined || entry.aclEpoch === decisionAclEpoch)
          && Array.isArray(entry.allowedDocIds)
        ));
        if (!matched) {
          return denyResultForTarget(t);
        }
        const perTargetAllowed = [...new Set(
          matched.allowedDocIds
            .filter((id): id is string => typeof id === 'string' && allowedDocSet.has(id.trim()))
            .map((id) => id.trim()),
        )];
        authorizedSessionNames.push(matched.sessionName.trim());
        return {
          serverId: matched.serverId.trim(),
          sessionName: matched.sessionName.trim(),
          sessionInstanceId: matched.sessionInstanceId.trim(),
          runtimeEpoch: matched.runtimeEpoch.trim(),
          actorKind: matched.actorKind,
          actorUserId: matched.actorUserId.trim(),
          aclEpoch: matched.aclEpoch,
          authorized: true,
          allowedDocIds: perTargetAllowed,
        };
      });
      return c.json({
        allowedDocIds,
        authorizedSessionNames: [...new Set(authorizedSessionNames)],
        targets: [...targetResults, ...invalidTargets.map(denyResultForTarget)],
        ...(decisionAclEpoch !== undefined ? { aclEpoch: decisionAclEpoch } : {}),
      });
    } catch {
      // Fail closed when enterprise target authorization errors.
      return c.json({
        allowedDocIds: [],
        authorizedSessionNames: [],
        targets: [...targets.map(denyResultForTarget), ...invalidTargets.map(denyResultForTarget)],
      });
    }
  });

  // ── Cloud Docs: Global controlled-node groups (teams) available for sharing ─
  routes.get('/cloud-docs/teams', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const teams = await listShareableTeams(c.env.DB, auth.userId);
    return c.json({ teams });
  });

  // ── Cloud Docs: Share grants CRUD (owner-only) ──────────────────────────────
  routes.get('/cloud-docs/shares/:targetKind/:id', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const targetKind = c.req.param('targetKind');
    const targetId = c.req.param('id');
    if (targetKind !== 'doc' && targetKind !== 'folder') {
      return c.json({ error: 'invalid_target_kind' }, 400);
    }

    if (targetKind === 'doc') {
      const owned = await getCloudDocById(c.env.DB, targetId, auth.userId);
      if (!owned) {
        const anyDoc = await getCloudDocById(c.env.DB, targetId);
        return c.json({ error: anyDoc ? 'forbidden' : 'not_found' }, anyDoc ? 403 : 404);
      }
    } else {
      const owned = await getCloudDocFolderById(c.env.DB, auth.userId, targetId);
      if (!owned) {
        const access = await resolveCloudDocFolderAccess(c.env.DB, targetId, auth.userId);
        return c.json({ error: access.allowed ? 'forbidden' : 'folder_not_found' }, access.allowed ? 403 : 404);
      }
    }

    const shares = await listCloudDocSharesForTarget(c.env.DB, targetKind, targetId);
    return c.json({ shares });
  });

  routes.post('/cloud-docs/shares', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    let body: {
      targetKind?: string;
      targetId?: string;
      shareMode?: string;
      targetTeamId?: string;
      targetUserId?: string;
      targetUsername?: string;
      role?: string;
      allowDownload?: boolean;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const targetKind = body.targetKind;
    const targetId = body.targetId?.trim() || '';
    const shareMode = body.shareMode;
    const role = body.role;
    const allowDownload = body.allowDownload !== false;

    if (targetKind !== 'doc' && targetKind !== 'folder') {
      return c.json({ error: 'invalid_target_kind' }, 400);
    }
    if (!targetId) {
      return c.json({ error: 'invalid_target_id' }, 400);
    }
    if (shareMode !== 'team' && shareMode !== 'user') {
      return c.json({ error: 'invalid_share_mode' }, 400);
    }
    if (role !== 'viewer' && role !== 'editor') {
      return c.json({ error: 'invalid_role' }, 400);
    }

    const plugin = getLoadedEnterpriseServerPlugin();
    try {
      const share = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
        await assertEnterpriseSchemaGuardInTx(tx, plugin);

        if (targetKind === 'doc') {
          const doc = await getCloudDocByIdForUpdate(tx, targetId);
          if (!doc) {
            throw new CloudDocShareRouteAbortError(404, 'not_found');
          }
          if (doc.user_id !== auth.userId) {
            throw new CloudDocShareRouteAbortError(403, 'forbidden');
          }
        } else {
          const folder = await getCloudDocFolderByIdForUpdate(tx, targetId);
          if (!folder || folder.user_id !== auth.userId) {
            const access = await resolveCloudDocFolderAccess(tx, targetId, auth.userId);
            throw new CloudDocShareRouteAbortError(access.allowed ? 403 : 404, access.allowed ? 'forbidden' : 'folder_not_found');
          }
        }

        let resolvedTeamId: string | null = null;
        let resolvedUserId: string | null = null;

        if (shareMode === 'team') {
          const teamId = body.targetTeamId?.trim() || '';
          if (!teamId) throw new CloudDocShareRouteAbortError(400, 'team_id_required');
          const userTeams = await listShareableTeams(tx, auth.userId);
          if (!userTeams.some((t) => t.id === teamId)) {
            throw new CloudDocShareRouteAbortError(403, 'forbidden');
          }
          resolvedTeamId = teamId;
        } else {
          let targetUser: { id: string; status?: string } | null = null;
          if (body.targetUserId?.trim()) {
            targetUser = await tx.queryOne<{ id: string; status: string }>(
              'SELECT id, status FROM users WHERE id = $1',
              [body.targetUserId.trim()],
            );
          } else if (body.targetUsername?.trim()) {
            const found = await resolveUserByIdentifier(tx, body.targetUsername.trim());
            if (found) {
              targetUser = await tx.queryOne<{ id: string; status: string }>(
                'SELECT id, status FROM users WHERE id = $1',
                [found.id],
              );
            } else if (plugin?.resolveLoginUser) {
              const pluginUser = await plugin.resolveLoginUser(tx, body.targetUsername.trim().toLowerCase());
              if (pluginUser) {
                targetUser = { id: pluginUser.id, status: pluginUser.status };
              }
            }
          }
          if (!targetUser) throw new CloudDocShareRouteAbortError(404, 'user_not_found');
          if (targetUser.status && targetUser.status !== 'active') {
            throw new CloudDocShareRouteAbortError(400, 'user_disabled');
          }
          if (targetUser.id === auth.userId) {
            throw new CloudDocShareRouteAbortError(400, 'cannot_share_to_self');
          }
          resolvedUserId = targetUser.id;
        }

        if (plugin?.authorizeCloudDocShareInTx) {
          const decision = await plugin.authorizeCloudDocShareInTx(tx, {
            actorUserId: auth.userId,
            shareMode,
            targetTeamId: resolvedTeamId,
            targetUserId: resolvedUserId,
          });
          if (!decision.allowed) {
            throw new CloudDocShareRouteAbortError(decision.status, decision.error);
          }
        }

        const mutation = await upsertCloudDocShareWithChange(tx, {
          targetKind,
          targetId,
          shareMode,
          targetTeamId: resolvedTeamId,
          targetUserId: resolvedUserId,
          role,
          allowDownload,
          createdBy: auth.userId,
        });
        if (mutation.changeKind !== null && plugin?.onCloudDocShareChangedInTx) {
          await plugin.onCloudDocShareChangedInTx(tx, {
            changeKind: mutation.changeKind,
            actorUserId: auth.userId,
            targetKind,
            targetId,
            shareId: mutation.share.id,
            shareMode,
            targetTeamId: resolvedTeamId,
            targetUserId: resolvedUserId,
            previousRole: mutation.previousRole,
            newRole: role,
            previousAllowDownload: mutation.previousAllowDownload,
            newAllowDownload: allowDownload,
          });
        }
        return mutation.share;
      });
      const affectedDocIds = await listCloudDocIdsForShareTarget(c.env.DB, targetKind, targetId).catch(() => []);
      if (affectedDocIds.length > 0) {
        await hub.notifyCloudDocAccessChanged(c.env.DB, affectedDocIds).catch(() => {});
      }
      await invalidateSkillDocsForMutation(c.env.DB, hub, {
        ownerUserId: auth.userId,
        actorUserId: auth.userId,
        docIds: targetKind === 'doc' ? [targetId] : affectedDocIds,
        folderIds: targetKind === 'folder' ? [targetId] : [],
        extraUserIds: share.targetUserId ? [share.targetUserId] : [],
        extraTeamIds: share.targetTeamId ? [share.targetTeamId] : [],
      });
      return c.json({ share }, 201);
    } catch (err) {
      const handled = toShareTxErrorResponse(c, err);
      if (handled) return handled;
      throw err;
    }
  });

  routes.delete('/cloud-docs/shares/:shareId', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const shareId = c.req.param('shareId');
    const plugin = getLoadedEnterpriseServerPlugin();
    try {
      const revokedTarget = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
        await assertEnterpriseSchemaGuardInTx(tx, plugin);

        const initialShare = await getCloudDocShareById(tx, shareId);
        if (!initialShare) {
          throw new CloudDocShareRouteAbortError(404, 'not_found');
        }
        // Preserve parent-before-share lock ordering to serialize concurrent share mutations on the same doc/folder and with subscribe FOR SHARE locks.
        let targetOwnerId: string | null = null;
        if (initialShare.target_kind === 'doc') {
          const lockedDoc = await getCloudDocByIdForUpdate(tx, initialShare.target_id);
          targetOwnerId = lockedDoc?.user_id ?? null;
        } else {
          const lockedFolder = await getCloudDocFolderByIdForUpdate(tx, initialShare.target_id);
          targetOwnerId = lockedFolder?.user_id ?? null;
        }
        if (!targetOwnerId) {
          throw new CloudDocShareRouteAbortError(404, initialShare.target_kind === 'doc' ? 'not_found' : 'folder_not_found');
        }
        if (targetOwnerId !== auth.userId) {
          throw new CloudDocShareRouteAbortError(403, 'forbidden');
        }

        const existingShare = await getCloudDocShareById(tx, shareId);
        if (!existingShare || existingShare.revoked_at !== null) {
          throw new CloudDocShareRouteAbortError(404, 'not_found');
        }

        const revoked = await revokeCloudDocShare(tx, {
          shareId,
          ownerUserId: auth.userId,
        });
        if (!revoked) {
          throw new CloudDocShareRouteAbortError(404, 'not_found');
        }

        if (plugin?.onCloudDocShareChangedInTx) {
          await plugin.onCloudDocShareChangedInTx(tx, {
            changeKind: 'revoke',
            actorUserId: auth.userId,
            targetKind: existingShare.target_kind,
            targetId: existingShare.target_id,
            shareId: existingShare.id,
            shareMode: existingShare.share_mode,
            targetTeamId: existingShare.target_team_id,
            targetUserId: existingShare.target_user_id,
            previousRole: existingShare.role,
            newRole: null,
            previousAllowDownload: Boolean(existingShare.allow_download),
            newAllowDownload: null,
          });
        }

        return {
          targetKind: existingShare.target_kind,
          targetId: existingShare.target_id,
          targetUserId: existingShare.target_user_id,
          targetTeamId: existingShare.target_team_id,
        };
      });

      const affectedDocIds = await listCloudDocIdsForShareTarget(
        c.env.DB,
        revokedTarget.targetKind,
        revokedTarget.targetId,
      ).catch(() => []);
      if (affectedDocIds.length > 0) {
        await hub.notifyCloudDocAccessChanged(c.env.DB, affectedDocIds).catch(() => {});
      }
      await invalidateSkillDocsForMutation(c.env.DB, hub, {
        ownerUserId: auth.userId,
        actorUserId: auth.userId,
        docIds: revokedTarget.targetKind === 'doc' ? [revokedTarget.targetId] : affectedDocIds,
        folderIds: revokedTarget.targetKind === 'folder' ? [revokedTarget.targetId] : [],
        extraUserIds: revokedTarget.targetUserId ? [revokedTarget.targetUserId] : [],
        extraTeamIds: revokedTarget.targetTeamId ? [revokedTarget.targetTeamId] : [],
      });
      return c.json({ ok: true });
    } catch (err) {
      const handled = toShareTxErrorResponse(c, err);
      if (handled) return handled;
      throw err;
    }
  });

  // ── Cloud Docs: Folder CRUD ─────────────────────────────────────────────────
  routes.post('/cloud-docs/folders', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    let body: { name?: string; parentId?: string | null };
    try {
      body = (await c.req.json()) as { name?: string; parentId?: string | null };
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const name = normalizeCloudDocFolderName(body.name);
    if (!name) {
      return c.json({ error: 'invalid_name' }, 400);
    }

    const parentId = typeof body.parentId === 'string' && body.parentId.trim()
      ? body.parentId.trim()
      : null;
    let folderOwnerUserId = auth.userId;
    if (parentId) {
      const parentAccess = await resolveCloudDocFolderAccess(c.env.DB, parentId, auth.userId);
      if (!parentAccess.allowed) {
        return c.json({ error: 'folder_not_found' }, 404);
      }
      if (parentAccess.role !== 'editor') {
        return c.json({ error: 'forbidden' }, 403);
      }
      folderOwnerUserId = parentAccess.folder.user_id;
    }

    const folder = await createCloudDocFolder(c.env.DB, {
      userId: folderOwnerUserId,
      name,
      parentId,
    });
    return c.json({ folder }, 201);
  });

  routes.patch('/cloud-docs/folders/:id', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const folderId = c.req.param('id');
    const folderAccess = await resolveCloudDocFolderAccess(c.env.DB, folderId, auth.userId);
    if (!folderAccess.allowed) {
      return c.json({ error: 'folder_not_found' }, 404);
    }
    if (folderAccess.role !== 'editor') {
      return c.json({ error: 'forbidden' }, 403);
    }

    let body: { name?: string; parentId?: string | null; aiIndexMode?: unknown };
    try {
      body = (await c.req.json()) as { name?: string; parentId?: string | null; aiIndexMode?: unknown };
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    let nextAiIndexMode: CloudDocAiIndexMode | undefined;
    if (body.aiIndexMode !== undefined) {
      if (!isCloudDocAiIndexMode(body.aiIndexMode)) {
        return c.json({ error: 'invalid_ai_index_mode' }, 400);
      }
      nextAiIndexMode = body.aiIndexMode;
    }

    let nextName: string | undefined;
    if (body.name !== undefined) {
      const normalized = normalizeCloudDocFolderName(body.name);
      if (!normalized) return c.json({ error: 'invalid_name' }, 400);
      nextName = normalized;
    }

    const hasParentId = Object.prototype.hasOwnProperty.call(body, 'parentId');
    let nextParentId: string | null = null;
    if (hasParentId) {
      nextParentId = typeof body.parentId === 'string' && body.parentId.trim()
        ? body.parentId.trim()
        : null;
      if (!nextParentId && !folderAccess.isOwner) {
        return c.json({ error: 'forbidden' }, 403);
      }
      if (nextParentId) {
        const targetAccess = await resolveCloudDocFolderAccess(c.env.DB, nextParentId, auth.userId);
        if (!targetAccess.allowed) return c.json({ error: 'folder_not_found' }, 404);
        if (targetAccess.role !== 'editor' || targetAccess.folder.user_id !== folderAccess.folder.user_id) {
          return c.json({ error: 'forbidden' }, 403);
        }
        if (await isDescendantFolder(c.env.DB, folderAccess.folder.user_id, nextParentId, folderId)) {
          return c.json({ error: 'invalid_move' }, 400);
        }
      }
    }

    const updated = await updateCloudDocFolder(c.env.DB, {
      userId: folderAccess.folder.user_id,
      folderId,
      name: nextName,
      parentId: nextParentId,
      hasParentId,
      ...(nextAiIndexMode !== undefined ? { aiIndexMode: nextAiIndexMode } : {}),
    });
    if (!updated) return c.json({ error: 'folder_not_found' }, 404);
    await invalidateSkillDocsForMutation(c.env.DB, hub, {
      ownerUserId: folderAccess.folder.user_id,
      actorUserId: auth.userId,
      folderIds: [folderId, folderAccess.folder.parent_id, nextParentId].filter((id): id is string => Boolean(id)),
    });
    return c.json({ folder: updated });
  });

  routes.delete('/cloud-docs/folders/:id', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const folderId = c.req.param('id');
    const plugin = getLoadedEnterpriseServerPlugin();
    try {
      const deleted = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
        await assertEnterpriseSchemaGuardInTx(tx, plugin);

        const folderAccess = await resolveCloudDocFolderAccess(tx, folderId, auth.userId);
        if (!folderAccess.allowed) throw new CloudDocShareRouteAbortError(404, 'folder_not_found');
        if (!folderAccess.isOwner) throw new CloudDocShareRouteAbortError(403, 'forbidden');

        const res = await deleteCloudDocFolderTreeInTx(tx, auth.userId, folderId);
        if (!res) throw new CloudDocShareRouteAbortError(404, 'folder_not_found');

        if (plugin?.onCloudDocShareChangedInTx) {
          for (const share of res.activeShares) {
            await plugin.onCloudDocShareChangedInTx(tx, {
              changeKind: 'folder_delete',
              actorUserId: auth.userId,
              targetKind: share.target_kind,
              targetId: share.target_id,
              shareId: share.id,
              shareMode: share.share_mode,
              targetTeamId: share.target_team_id,
              targetUserId: share.target_user_id,
              previousRole: share.role,
              newRole: null,
              previousAllowDownload: Boolean(share.allow_download),
              newAllowDownload: null,
            });
          }
        }
        return {
          ...res,
          ownerUserId: folderAccess.folder.user_id,
          parentId: folderAccess.folder.parent_id,
        };
      });

      // Best-effort blob cleanup strictly after DB delete commits
      await Promise.all(deleted.storageKeys.map((key) => storage.delete(key).catch(() => {})));
      await invalidateSkillDocsForMutation(c.env.DB, hub, {
        ownerUserId: deleted.ownerUserId,
        actorUserId: auth.userId,
        folderIds: deleted.parentId ? [deleted.parentId] : [],
        extraUserIds: deleted.activeShares.map((s) => s.target_user_id).filter((id): id is string => Boolean(id)),
        extraTeamIds: deleted.activeShares.map((s) => s.target_team_id).filter((id): id is string => Boolean(id)),
      });
      return c.json({ ok: true, deletedFolderIds: deleted.deletedFolderIds });
    } catch (err) {
      const handled = toShareTxErrorResponse(c, err);
      if (handled) return handled;
      throw err;
    }
  });

  // ── Cloud Docs: Create blank / initial-content document ─────────────────────
  routes.post('/cloud-docs/blank', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    let body: {
      type?: string;
      name?: string;
      folderId?: string | null;
      content?: unknown;
      engine?: unknown;
      docbuilderScript?: unknown;
      argument?: unknown;
      timeoutMs?: unknown;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    if (!isCreateCloudDocType(body.type)) {
      return c.json({ error: 'unsupported_document_type' }, 400);
    }
    if (body.content !== undefined && typeof body.content !== 'string') {
      return c.json({ error: 'invalid_content' }, 400);
    }

    const useDocBuilder =
      body.engine === 'docbuilder' ||
      (typeof body.docbuilderScript === 'string' && body.docbuilderScript.trim().length > 0);
    let validatedBuilder: { script: string; argument?: Record<string, unknown>; timeoutMs?: number } | null = null;
    if (useDocBuilder) {
      const checked = validateDocBuilderScriptAndArgument(
        c,
        body.docbuilderScript,
        body.argument,
        body.timeoutMs,
      );
      if (checked instanceof Response) return checked;
      validatedBuilder = checked;
    }

    const folderResult = await resolveTargetFolderOwner(c, body.folderId, auth.userId);
    if (folderResult instanceof Response) return folderResult;

    const ext = `.${body.type}`;
    const defaultName = body.name?.trim() || `Untitled.${body.type}`;
    const safeName = normalizeCloudDocName(defaultName, ext);
    if (!safeName) return c.json({ error: 'invalid_name' }, 400);

    const meta = getCloudDocMeta(safeName);
    if (!meta) return c.json({ error: 'unsupported_document_type' }, 400);

    let bytes: Buffer;
    if (validatedBuilder) {
      try {
        const mergedArg =
          body.content !== undefined
            ? { content: body.content, ...(validatedBuilder.argument ?? {}) }
            : validatedBuilder.argument;
        const result = await executeOnlyOfficeDocBuilder({
          env: c.env,
          db: c.env.DB,
          script: validatedBuilder.script,
          argument: mergedArg,
          requiredExt: meta.ext,
          timeoutMs: validatedBuilder.timeoutMs,
        });
        const extMismatch = validatePersistedOutputExt(c, result.outputName, meta.ext);
        if (extMismatch) return extMismatch;
        bytes = result.bytes;
      } catch (err) {
        if (err instanceof OnlyOfficeServiceError) {
          return onlyOfficeErrorResponse(c, err);
        }
        return c.json({ error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_FAILED }, 502);
      }
    } else {
      try {
        bytes = await buildCloudDocBytesFromContent(ext, body.content as string | undefined);
      } catch (err) {
        if (err instanceof CloudDocContentError) {
          return c.json({ error: err.code, message: err.message }, err.statusCode);
        }
        return c.json({ error: 'unsupported_document_type' }, 400);
      }
    }

    const persisted = await persistNewCloudDoc(c, storage, {
      userId: folderResult.docOwnerUserId,
      folderId: folderResult.folderId,
      name: safeName,
      ext: meta.ext,
      mimeType: meta.mimeType,
      bytes,
      hub,
    });
    if (persisted instanceof Response) return persisted;
    return c.json({ doc: rowToCloudDocItem(persisted.row) }, 201);
  });

  // ── Cloud Docs: Create document via ONLYOFFICE Document Builder ─────────────
  routes.post('/cloud-docs/docbuilder', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    let body: {
      script?: unknown;
      type?: unknown;
      name?: unknown;
      folderId?: unknown;
      argument?: unknown;
      outputName?: unknown;
      timeoutMs?: unknown;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const validated = validateDocBuilderScriptAndArgument(
      c,
      body.script,
      body.argument,
      body.timeoutMs,
    );
    if (validated instanceof Response) return validated;

    let requestedType: string | undefined;
    if (body.type !== undefined) {
      if (typeof body.type !== 'string' || !body.type.trim()) {
        return c.json({ error: 'unsupported_document_type' }, 400);
      }
      const normType = body.type.trim().replace(/^\./, '').toLowerCase();
      if (!isDocBuilderOutputType(normType) || !getCloudDocMeta(`.${normType}`)) {
        return c.json({ error: 'unsupported_document_type' }, 400);
      }
      requestedType = normType;
    }

    let outputName: string | undefined;
    if (body.outputName !== undefined) {
      if (typeof body.outputName !== 'string' || !body.outputName.trim() || body.outputName.includes('/') || body.outputName.includes('\\')) {
        return c.json({ error: 'invalid_name' }, 400);
      }
      outputName = body.outputName.trim();
    }

    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.includes('/') || body.name.includes('\\')) {
        return c.json({ error: 'invalid_name' }, 400);
      }
      const preCheck = requestedType
        ? normalizeCloudDocName(body.name, `.${requestedType}`)
        : normalizeCloudDocName(body.name);
      if (!preCheck) {
        return c.json({ error: 'invalid_name' }, 400);
      }
    }

    const requiredExt = requestedType
      ? `.${requestedType}`
      : (typeof body.name === 'string' && body.name.trim() ? getCloudDocMeta(body.name)?.ext : undefined);

    if (outputName && requiredExt && getCloudDocExt(outputName) !== requiredExt) {
      return c.json(
        {
          error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_OUTPUT_MISMATCH,
          message: `outputName "${outputName}" does not match required extension "${requiredExt}"`,
        },
        422,
      );
    }

    const folderResult = await resolveTargetFolderOwner(c, body.folderId, auth.userId);
    if (folderResult instanceof Response) return folderResult;

    let result: Awaited<ReturnType<typeof executeOnlyOfficeDocBuilder>>;
    try {
      result = await executeOnlyOfficeDocBuilder({
        env: c.env,
        db: c.env.DB,
        script: validated.script,
        argument: validated.argument,
        outputName,
        requiredExt,
        timeoutMs: validated.timeoutMs,
      });
    } catch (err) {
      if (err instanceof OnlyOfficeServiceError) {
        return onlyOfficeErrorResponse(c, err);
      }
      return c.json({ error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_FAILED }, 502);
    }

    if (requiredExt) {
      const extMismatch = validatePersistedOutputExt(c, result.outputName, requiredExt);
      if (extMismatch) return extMismatch;
    }

    const meta = getCloudDocMeta(result.outputName);
    if (!meta) {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT }, 422);
    }

    const rawCandidateName =
      (typeof body.name === 'string' && body.name.trim()) ||
      result.outputName ||
      `Untitled${meta.ext}`;
    const safeName = normalizeCloudDocName(rawCandidateName, meta.ext);
    if (!safeName) {
      return c.json({ error: 'invalid_name' }, 400);
    }

    const persisted = await persistNewCloudDoc(c, storage, {
      userId: folderResult.docOwnerUserId,
      folderId: folderResult.folderId,
      name: safeName,
      ext: meta.ext,
      mimeType: meta.mimeType,
      bytes: result.bytes,
      hub,
    });
    if (persisted instanceof Response) return persisted;

    return c.json(
      {
        doc: rowToCloudDocItem(persisted.row),
        bytesWritten: persisted.bytesWritten,
        ...(result.onlyofficeUrls ? { onlyofficeUrls: result.onlyofficeUrls } : {}),
      },
      201,
    );
  });

  // ── Cloud Docs: Upload file (multipart/form-data) ───────────────────────────
  const handleUploadCloudDoc = async (c: RouteContext): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const form = await parseBoundedMultipartForm(c);
    if (form instanceof Response) return form;

    const fileEntry = form.get('file');
    if (!fileEntry || typeof fileEntry === 'string' || typeof (fileEntry as Blob).arrayBuffer !== 'function') {
      return c.json({ error: 'missing_file' }, 400);
    }
    const uploadedFile = fileEntry as File;
    if (uploadedFile.size > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
      return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
    }

    const rawFolderId = form.get('folderId');
    if (rawFolderId !== null && typeof rawFolderId !== 'string') {
      return c.json({ error: 'invalid_folder_id' }, 400);
    }
    const folderResult = await resolveTargetFolderOwner(c, rawFolderId, auth.userId);
    if (folderResult instanceof Response) return folderResult;

    const requestedName = form.get('name');
    const candidateName = typeof requestedName === 'string' && requestedName.trim()
      ? requestedName.trim()
      : (uploadedFile.name || '');

    // Reject path traversal strings before normalizing filename
    if (candidateName.includes('/') || candidateName.includes('\\')) {
      return c.json({ error: 'invalid_name' }, 400);
    }
    const safeName = normalizeCloudDocName(candidateName);
    if (!safeName) {
      const hasAnyName = candidateName.trim().length > 0;
      return c.json({ error: hasAnyName ? 'unsupported_document_type' : 'invalid_name' }, 400);
    }

    const meta = getCloudDocMeta(safeName);
    if (!meta) {
      return c.json({ error: 'unsupported_document_type' }, 400);
    }

    const arrayBuf = await uploadedFile.arrayBuffer();
    const bytes = Buffer.from(arrayBuf);
    if (bytes.length > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
      return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
    }

    const persisted = await persistNewCloudDoc(c, storage, {
      userId: folderResult.docOwnerUserId,
      folderId: folderResult.folderId,
      name: safeName,
      ext: meta.ext,
      mimeType: meta.mimeType,
      bytes,
      hub,
    });
    if (persisted instanceof Response) return persisted;
    return c.json({ doc: rowToCloudDocItem(persisted.row) }, 201);
  };
  routes.post('/cloud-docs/files', handleUploadCloudDoc);
  routes.post('/cloud-docs/upload', handleUploadCloudDoc);

  // ── Cloud Docs: Ephemeral ONLYOFFICE DocBuilder script download ─────────────
  routes.get('/cloud-docs/onlyoffice/script/:token', async (c): Promise<Response> => {
    const token = c.req.param('token') ?? '';
    const claims = verifyDocBuilderScriptToken(token, c.env.JWT_SIGNING_KEY);
    if (!claims) {
      return c.json({ error: 'invalid_script_token' }, 401);
    }

    const authHeader = c.req.header('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const ooSecret = resolveOnlyOfficeJwtSecret(c.env);
      const verified = verifyJwt(authHeader.slice(7), ooSecret);
      if (!verified) {
        return c.json({ error: 'invalid_onlyoffice_jwt' }, 401);
      }
    }

    const scriptStore = createDbDocBuilderScriptStore(c.env.DB);
    const script = await scriptStore.consume(claims.scriptId, {
      peekOnly: c.req.method === 'HEAD',
    });
    if (!script) {
      return c.json({ error: 'script_not_found' }, 404);
    }

    return new Response(script, {
      status: 200,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(script, 'utf8')),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  });

  // ── Cloud Docs: ONLYOFFICE file download (token-authenticated + FOR UPDATE fenced) ─────────────
  routes.get('/cloud-docs/onlyoffice/file/:token', async (c): Promise<Response> => {
    const token = c.req.param('token') ?? '';
    const claims = verifyCloudDocOnlyOfficeToken(token, c.env.JWT_SIGNING_KEY);
    if (!claims) {
      return c.json({ error: 'invalid_doc_token' }, 401);
    }

    const activeEngine = resolveOfficeEngine(c.env);
    const authHeader = c.req.header('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      if (!verifyOnlyOfficeRequestBearerJwt(authHeader, c.env, {
        expectedDocToken: token,
        routeKind: 'cloud_doc_file',
      })) {
        return c.json({ error: 'invalid_onlyoffice_jwt' }, 401);
      }
    }

    const fenced = await runWithCloudDocTx(c.env.DB, async (tx) => {
      const locked = await getCloudDocByIdForUpdate(tx, claims.cloudDocId);
      if (!locked) {
        return { ok: false as const, response: c.json({ error: 'not_found' }, 404) };
      }
      const access = await resolveCloudDocAccess(tx, claims.cloudDocId, claims.userId);
      if (!access.allowed) {
        return {
          ok: false as const,
          response: c.json(
            { error: access.reason === 'not_found' ? 'not_found' : 'access_denied' },
            access.reason === 'not_found' ? 404 : 403,
          ),
        };
      }
      if (!authHeader?.startsWith('Bearer ') && !access.allowDownload) {
        if (activeEngine !== 'onlyoffice') {
          return { ok: false as const, response: c.json({ error: CLOUD_DOC_ERROR_CODES.DOWNLOAD_FORBIDDEN }, 403) };
        }
        if (c.env.ONLYOFFICE_JWT_SECRET?.trim()) {
          return { ok: false as const, response: c.json({ error: 'onlyoffice_jwt_required' }, 401) };
        }
      }

      const row = locked;
      const rowVersion = parseCloudDocVersion(row.doc_version);
      const writeInProgress = Number(row.write_lease_expires_at ?? 0) > Date.now();
      const readsOwnBuilderInput = !claims.sessionId && Boolean(claims.docBuilderWriteLease)
        && claims.docBuilderWriteLease === row.write_lease_token && access.role === 'editor';
      if (rowVersion !== claims.docVersion
        || (claims.docBuilderWriteLease ? !writeInProgress || !readsOwnBuilderInput : writeInProgress)) {
        return {
          ok: false as const,
          response: c.json({ error: CLOUD_DOC_ERROR_CODES.STALE_DOCUMENT_KEY }, 409),
        };
      }

      if (claims.sessionId) {
        const promoted = await verifyAndActivateCloudDocEditorSession(tx, {
          docId: claims.cloudDocId,
          sessionKey: claims.documentKey,
          sessionId: claims.sessionId,
          now: Date.now(),
        });
        if (!promoted) {
          return {
            ok: false as const,
            response: c.json({ error: CLOUD_DOC_ERROR_CODES.STALE_DOCUMENT_KEY }, 409),
          };
        }
      }

      return { ok: true as const, row };
    });

    if (!fenced.ok) return fenced.response;
    const row = fenced.row;

    let bytes: Buffer;
    try {
      bytes = await storage.read(row.storage_key);
    } catch {
      return c.json({ error: 'cloud_doc_file_missing' }, 404);
    }

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': row.mime_type || 'application/octet-stream',
        'Content-Length': String(bytes.length),
        'Content-Disposition': attachmentContentDisposition('inline', row.name),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  });

  // ── Cloud Docs: ONLYOFFICE save callback (strict JWT + CAS atomic save) ─────
  routes.post('/cloud-docs/onlyoffice/callback/:token', async (c): Promise<Response> => {
    const token = c.req.param('token') ?? '';
    const claims = verifyCloudDocOnlyOfficeToken(token, c.env.JWT_SIGNING_KEY);
    if (!claims) {
      return c.json({ error: 1, message: 'invalid_doc_token' }, 401);
    }

    const preAccess = await resolveCloudDocAccess(c.env.DB, claims.cloudDocId, claims.userId);
    if (!preAccess.allowed) {
      return c.json(
        { error: 1, message: preAccess.reason === 'not_found' ? 'not_found' : 'access_denied' },
        preAccess.reason === 'not_found' ? 404 : 403,
      );
    }
    if (preAccess.role !== 'editor') {
      return c.json({ error: 1, message: 'access_denied' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 1, message: 'invalid_json' }, 400);
    }

    const ooSecret = resolveOnlyOfficeJwtSecret(c.env);
    const bearerToken = c.req.header('Authorization')?.startsWith('Bearer ')
      ? c.req.header('Authorization')!.slice(7).trim()
      : null;
    const bodyToken = typeof body.token === 'string' ? body.token.trim() : null;
    const rawOoJwt = bodyToken || bearerToken;

    if (!rawOoJwt) {
      return c.json({ error: 1, message: 'missing_onlyoffice_jwt' }, 401);
    }

    const verifiedJwt = verifyJwt(rawOoJwt, ooSecret);
    if (!verifiedJwt) {
      return c.json({ error: 1, message: 'invalid_onlyoffice_jwt' }, 401);
    }

    const nestedPayload =
      verifiedJwt.payload && typeof verifiedJwt.payload === 'object' && !Array.isArray(verifiedJwt.payload)
        ? (verifiedJwt.payload as Record<string, unknown>)
        : verifiedJwt;

    // Reject browser editor-config tokens reused as callback credentials
    if (
      nestedPayload.tokenKind === 'editor_config' ||
      nestedPayload.editorConfig !== undefined ||
      nestedPayload.document !== undefined ||
      typeof nestedPayload.status !== 'number'
    ) {
      return c.json({ error: 1, message: 'invalid_onlyoffice_callback_jwt' }, 401);
    }

    if (body.status !== undefined && body.status !== nestedPayload.status) {
      return c.json({ error: 1, message: 'callback_payload_mismatch' }, 401);
    }
    const signedUrl = typeof nestedPayload.url === 'string' ? nestedPayload.url.trim() : '';
    if (typeof body.url === 'string' && body.url.trim() && body.url.trim() !== signedUrl) {
      return c.json({ error: 1, message: 'callback_payload_mismatch' }, 401);
    }
    const signedKey = typeof nestedPayload.key === 'string' ? nestedPayload.key.trim() : '';
    if (typeof body.key === 'string' && body.key.trim() && signedKey && body.key.trim() !== signedKey) {
      return c.json({ error: 1, message: 'callback_payload_mismatch' }, 401);
    }
    const signedUserdata = typeof nestedPayload.userdata === 'string' && nestedPayload.userdata.trim()
      ? nestedPayload.userdata.trim()
      : null;
    if (
      typeof body.userdata === 'string'
      && body.userdata.trim()
      && signedUserdata
      && body.userdata.trim() !== signedUserdata
    ) {
      return c.json({ error: 1, message: 'callback_payload_mismatch' }, 401);
    }

    if (signedKey && signedKey !== claims.documentKey) {
      return c.json({ error: 1, message: 'callback_key_mismatch' }, 401);
    }

    const status = nestedPayload.status;
    if (status === 1) {
      const empty = Array.isArray(nestedPayload.users) && nestedPayload.users.length === 0;
      const users = Array.isArray(nestedPayload.users) ? new Set(nestedPayload.users) : null;
      const leaving = new Set<string>();
      if (users && Array.isArray(nestedPayload.actions)) {
        for (const action of nestedPayload.actions) {
          if (action?.type === 0 && typeof action.userid === 'string' && !users.has(action.userid)) {
            leaving.add(action.userid);
          }
        }
      }
      const closedRoom = await runWithCloudDocTx(c.env.DB, async (tx) => {
        const doc = await getCloudDocByIdForUpdate(tx, claims.cloudDocId);
        if (!doc || Number(doc.doc_version) !== claims.docVersion) return;
        const now = Date.now();
        const target = claims.sessionId
          ? await getCloudDocEditorSessionById(tx, claims.cloudDocId, claims.documentKey, claims.sessionId)
          : null;
        if ((claims.sessionId && !target) || target?.closed_seq != null) return;
        if (target?.room_id && leaving.size > 0) {
          const [sessions, sockets] = await Promise.all([
            listActiveCloudDocEditorSessions(tx, claims.cloudDocId, now, claims.documentKey),
            listActiveCloudDocLiveSockets(tx, claims.cloudDocId, now),
          ]);
          for (const session of sessions) {
            if (session.room_id === target.room_id && session.status === 'room_active' && session.user_id
              && leaving.has(session.user_id) && !sockets.some((socket) => socket.editor_session_id === session.session_id)) {
              await markCloudDocEditorLeftInTx(tx, session, now);
            }
          }
        }
        if (empty) {
          if (Number(doc.write_lease_expires_at ?? 0) > now || await hasActiveCloudDocEditSockets(tx, claims.cloudDocId, now)) return;
          const sessions = await listActiveCloudDocEditorSessions(tx, claims.cloudDocId, now, claims.documentKey);
          // A delayed empty notification can describe the room before a new editor joined.
          // Only the users listed as departing above may be retired by this event.
          if (sessions.length > 0) return;
          if (!target?.room_id) {
            await deleteLegacyNullRoomSessionsByKeyInTx(tx, { docId: claims.cloudDocId, sessionKey: claims.documentKey });
            return;
          }
          const room = { docId: claims.cloudDocId, roomId: target.room_id, sessionKey: claims.documentKey, engine: 'onlyoffice' as const };
          if (await confirmCloudDocRoomClosedInTx(tx, doc, room, now)) return room;
          return;
        }
        if (!target?.room_id) {
          await refreshLegacyNullRoomSessionsByKey(tx, {
            docId: claims.cloudDocId, sessionKey: claims.documentKey, expiresAt: now + CLOUD_DOC_EDITOR_ACTIVE_TTL_MS, now,
          });
          return;
        }
        if (target.status !== 'closed' && (!users || !target.user_id || users.has(target.user_id))) {
          await verifyAndActivateCloudDocEditorSession(tx, {
            docId: claims.cloudDocId, sessionKey: claims.documentKey, sessionId: target.session_id, now,
          });
        }
        await refreshCloudDocEditorSessionsByRoomId(tx, {
          docId: claims.cloudDocId, roomId: target.room_id, expiresAt: now + CLOUD_DOC_EDITOR_ACTIVE_TTL_MS, now,
        });
        return undefined;
      });
      if (closedRoom) {
        const ops = await reconcileLiveOpsOnRoomClosed(c.env.DB, storage, closedRoom);
        for (const op of ops) {
          void hub.notifyCloudDocLiveOpEvent(c.env.DB, { opId: op.op_id, docId: op.doc_id, status: op.status }).catch(() => {});
        }
      }
      return c.json({ error: 0 });
    }
    if (status === 4) {
      if (!claims.sessionId) {
        await runWithCloudDocTx(c.env.DB, async (tx) => {
          await getCloudDocByIdForUpdate(tx, claims.cloudDocId);
          await deleteLegacyNullRoomSessionsByKeyInTx(tx, {
            docId: claims.cloudDocId,
            sessionKey: claims.documentKey,
          });
        });
        return c.json({ error: 0 });
      }
      const closedOps = await lockCloudDocCommit(claims.cloudDocId, async () => {
        let targetRoomId: string | null = null;
        let canReconcileRoom = false;
        await runWithCloudDocTx(c.env.DB, async (tx) => {
          const lockedDoc = await getCloudDocByIdForUpdate(tx, claims.cloudDocId);
          const targetSession = await getCloudDocEditorSessionById(
            tx,
            claims.cloudDocId,
            claims.documentKey,
            claims.sessionId!,
          );
          if (!targetSession) {
            return;
          }
          if (!targetSession.room_id) {
            // Legacy pre-125 (room_id IS NULL) session: delete only legacy NULL-room rows so P1 fence unblocks,
            // with zero L2 proof and zero impact on any room_id IS NOT NULL instance sharing documentKey.
            await deleteLegacyNullRoomSessionsByKeyInTx(tx, {
              docId: claims.cloudDocId,
              sessionKey: claims.documentKey,
            });
            return;
          }
          targetRoomId = targetSession.room_id;
          if (targetSession.closed_seq != null) {
            // Replay/late status=4 from already-closed room: idempotent on its own room_id only; never touch newer rooms.
            canReconcileRoom = true;
            return;
          }
          const now = Date.now();
          const finalVersion = lockedDoc ? (parseCloudDocVersion(lockedDoc.doc_version) ?? null) : null;
          const finalStorageKey = lockedDoc?.storage_key ?? null;
          await closeCloudDocEditorSessionsByRoomIdInTx(tx, {
            docId: claims.cloudDocId,
            roomId: targetRoomId,
            sessionKey: claims.documentKey,
            engine: 'onlyoffice',
            closedAt: now,
            finalCommittedVersion: finalVersion,
            finalStorageKey,
          });
          canReconcileRoom = await markCloudDocLiveOpsRoomClosedSafeInTx(tx, {
            docId: claims.cloudDocId,
            sessionKey: claims.documentKey,
            roomId: targetRoomId,
            engine: 'onlyoffice',
            finalCommittedVersion: finalVersion,
            finalStorageKey,
            now,
          });
        });
        if (!canReconcileRoom || !targetRoomId) return [];
        return reconcileLiveOpsOnRoomClosed(c.env.DB, storage, {
          docId: claims.cloudDocId,
          sessionKey: claims.documentKey,
          roomId: targetRoomId,
          engine: 'onlyoffice',
        });
      });
      for (const op of closedOps) {
        void hub.notifyCloudDocLiveOpEvent(c.env.DB, {
          opId: op.op_id,
          docId: op.doc_id,
          status: op.status,
        }).catch(() => {});
      }
      return c.json({ error: 0 });
    }
    if (status !== 2 && status !== 6) {
      return c.json({ error: 0 });
    }

    if (!signedUrl) {
      return c.json({ error: 1, message: 'missing_download_url' }, 400);
    }

    const trustedUrl = resolveTrustedOnlyOfficeDownloadUrl(signedUrl, c.env);
    if (!trustedUrl) {
      return c.json({ error: 1, message: 'untrusted_download_url' }, 400);
    }

    const downloadController = new AbortController();
    let docRes: Response;
    try {
      docRes = await fetch(trustedUrl.internalFetchUrl, {
        redirect: 'error',
        signal: downloadController.signal,
      });
    } catch (fetchErr) {
      if (trustedUrl.fallbackPublicUrl && trustedUrl.fallbackPublicUrl !== trustedUrl.internalFetchUrl) {
        docRes = await fetch(trustedUrl.fallbackPublicUrl, {
          redirect: 'error',
          signal: downloadController.signal,
        });
      } else {
        throw fetchErr;
      }
    }

    if (!docRes.ok) {
      return c.json({ error: 1, message: 'failed_to_download_edited_file' }, 502);
    }

    let bytes: Buffer;
    try {
      bytes = await readResponseBytesBounded(docRes, CLOUD_DOCS_MAX_UPLOAD_BYTES, downloadController);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: 1, message: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE }, 413);
      }
      return c.json({ error: 1, message: 'failed_to_download_edited_file' }, 502);
    }

    const externalFlush = status === 6 ? parseExternalCloudDocFlush(signedUserdata) : null;
    if (externalFlush) {
      const initial = await getCloudDocById(c.env.DB, claims.cloudDocId);
      const matchesLease = (doc: CloudDocRow | null): doc is CloudDocRow => Boolean(doc
        && Number(doc.doc_version) === claims.docVersion && doc.write_lease_token === externalFlush.token
        && Number(doc.write_lease_epoch) === externalFlush.epoch
        && Number(doc.save_seq ?? 0) === externalFlush.saveSeq && Number(doc.write_lease_expires_at) > Date.now());
      if (!matchesLease(initial)) return c.json({ error: 1, message: 'stale_external_forcesave' }, 409);
      const storageKey = buildCloudDocStorageKey(initial.user_id, initial.id, claims.docVersion);
      let written: { sizeBytes: number; sha256: string };
      try {
        written = await storage.write(storageKey, bytes);
      } catch {
        return c.json({ error: 1, message: 'storage_write_failed' }, 500);
      }

      // This authenticated callback completes the waiting writer's flush
      // under that writer's lease, without blocking on its local commit lock.
      const committed = await runWithCloudDocTx(c.env.DB, async (tx) => {
        const doc = await getCloudDocByIdForUpdate(tx, claims.cloudDocId);
        if (!matchesLease(doc)) return null;
        const access = await resolveCloudDocAccess(tx, claims.cloudDocId, claims.userId);
        if (!access.allowed || access.role !== 'editor') return null;
        const result = await commitCloudDocContentWithLeaseInTx(tx, {
          docId: doc.id, userId: doc.user_id, expectedVersion: claims.docVersion,
          bumpVersion: false, bumpSaveSeq: true, currentSaveSeq: externalFlush.saveSeq,
          retainWriteLease: true, leaseToken: externalFlush.token, leaseEpoch: externalFlush.epoch,
          now: Date.now(), newStorageKey: storageKey, sizeBytes: written.sizeBytes, contentSha256: written.sha256,
        });
        return result.status === 'committed' ? result.doc : null;
      }).catch(async () => {
        const live = await getCloudDocById(c.env.DB, claims.cloudDocId).catch(() => null);
        return live?.storage_key === storageKey ? live : null;
      });
      if (!committed) {
        const live = await queryCloudDocStorageKey(c.env.DB, claims.cloudDocId).catch(() => null);
        if (live !== null && live !== storageKey) await storage.delete(storageKey).catch(() => {});
        return c.json({ error: 1, message: 'stale_external_forcesave' }, 409);
      }
      await deletePreviousStorageKeyIfNotPinned(c.env.DB, storage, committed.id, initial.storage_key, storageKey).catch(() => {});
      void hub.notifyCloudDocUpdated(c.env.DB, {
        docId: committed.id, docVersion: claims.docVersion, saveSeq: externalFlush.saveSeq + 1,
        contentSha256: written.sha256, originEditorSessionKey: claims.documentKey,
      }).catch(() => {});
      scheduleCloudDocVectorIndex({
        db: c.env.DB,
        docId: committed.id,
        ext: committed.ext,
        contentSha256: written.sha256,
        bytes,
      });
      return c.json({ error: 0 });
    }

    return lockCloudDocCommit(claims.cloudDocId, async () => {
      type CbTx1 =
        | { ok: false; response: Response }
        | {
            ok: true;
            current: CloudDocRow;
            currentVersion: number;
            currentSaveSeq: number;
            leaseToken: string;
            nextLeaseEpoch: number;
          };

      const tx1: CbTx1 = await runWithCloudDocTx(c.env.DB, async (tx) => {
        const lockedRow = await getCloudDocByIdForUpdate(tx, claims.cloudDocId);
        if (!lockedRow) {
          return { ok: false, response: c.json({ error: 1, message: 'not_found' }, 404) };
        }
        const liveAccess = await resolveCloudDocAccess(tx, claims.cloudDocId, claims.userId);
        if (!liveAccess.allowed) {
          return {
            ok: false,
            response: c.json(
              { error: 1, message: liveAccess.reason === 'not_found' ? 'not_found' : 'access_denied' },
              liveAccess.reason === 'not_found' ? 404 : 403,
            ),
          };
        }
        if (liveAccess.role !== 'editor') {
          return { ok: false, response: c.json({ error: 1, message: 'access_denied' }, 403) };
        }
        const current = lockedRow;
        const currentVersion = parseCloudDocVersion(current.doc_version);
        if (currentVersion === null) {
          return { ok: false, response: c.json({ error: 1, message: 'cloud_doc_invalid_version' }, 500) };
        }
        const currentDocKey = computeCloudDocDocumentKey(current.id, currentVersion);
        if (currentVersion !== claims.docVersion || currentDocKey !== claims.documentKey) {
          return { ok: false, response: c.json({ error: 1, message: 'stale_document_key' }, 409) };
        }
        if (Number(current.write_lease_expires_at ?? 0) > Date.now()) {
          return { ok: false, response: c.json({ error: 1, message: CLOUD_DOC_ERROR_CODES.WRITE_IN_PROGRESS }, 409) };
        }
        const leaseToken = randomUUID();
        const nextLeaseEpoch = (Number(current.write_lease_epoch ?? 0) || 0) + 1;
        await acquireCloudDocWriteLeaseInTx(tx, {
          docId: current.id,
          leaseToken,
          nextLeaseEpoch,
          leaseExpiresAt: Date.now() + 45_000,
        });
        return {
          ok: true,
          current,
          currentVersion,
          currentSaveSeq: Number(current.save_seq ?? 0) || 0,
          leaseToken,
          nextLeaseEpoch,
        };
      });

      if (!tx1.ok) return tx1.response;

      const isFinalSave = status === 2;
      const newStorageKey = buildCloudDocStorageKey(
        tx1.current.user_id,
        tx1.current.id,
        isFinalSave ? tx1.currentVersion + 1 : tx1.currentVersion,
      );
      const nextSha = createHash('sha256').update(bytes).digest('hex');
      const contentChanged = nextSha !== tx1.current.content_sha256;
      const shouldRefreshAutoSummary = isFinalSave || (status === 6 && contentChanged);
      const autoAiSummary = shouldRefreshAutoSummary
        ? await deriveAutoAiSummaryFromBytes(tx1.current.ext, bytes)
        : undefined;

      let writeResult: { sizeBytes: number; sha256: string };
      try {
        writeResult = await storage.write(newStorageKey, bytes);
      } catch {
        await releaseCloudDocWriteLease(c.env.DB, {
          docId: tx1.current.id,
          leaseToken: tx1.leaseToken,
          leaseEpoch: tx1.nextLeaseEpoch,
        }).catch(() => {});
        return c.json({ error: 1, message: 'storage_write_failed' }, 500);
      }

      let committedDoc: CloudDocRow | null = null;
      let saveProofTransitionedOps: DbCloudDocLiveOpRow[] = [];
      let l2SavepointOk = true;
      let boundRoomId: string | null = null;
      try {
        const commitRes = await runWithCloudDocTx(c.env.DB, async (tx) => {
          await getCloudDocByIdForUpdate(tx, tx1.current.id);
          const now = Date.now();
          const committed = await commitCloudDocContentWithLeaseInTx(tx, {
            docId: tx1.current.id,
            userId: tx1.current.user_id,
            expectedVersion: tx1.currentVersion,
            bumpVersion: isFinalSave,
            bumpSaveSeq: status === 6,
            currentSaveSeq: tx1.currentSaveSeq,
            leaseToken: tx1.leaseToken,
            leaseEpoch: tx1.nextLeaseEpoch,
            now,
            newStorageKey,
            sizeBytes: writeResult.sizeBytes,
            contentSha256: writeResult.sha256,
            ...(autoAiSummary !== undefined ? { autoAiSummary } : {}),
          });
          if (committed.status === 'committed') {
            const targetSession = claims.sessionId
              ? await getCloudDocEditorSessionById(tx, committed.doc.id, claims.documentKey, claims.sessionId)
              : null;
            if (!claims.sessionId && isFinalSave) {
              await deleteLegacyNullRoomSessionsByKeyInTx(tx, {
                docId: committed.doc.id,
                sessionKey: claims.documentKey,
              });
            } else if (targetSession && !targetSession.room_id) {
              if (isFinalSave) {
                await deleteLegacyNullRoomSessionsByKeyInTx(tx, {
                  docId: committed.doc.id,
                  sessionKey: claims.documentKey,
                });
              }
            } else if (targetSession && targetSession.room_id && targetSession.closed_seq == null) {
              boundRoomId = targetSession.room_id;
              if (isFinalSave) {
                const committedVersion = parseCloudDocVersion(committed.doc.doc_version) ?? (tx1.currentVersion + 1);
                await closeCloudDocEditorSessionsByRoomIdInTx(tx, {
                  docId: committed.doc.id,
                  roomId: boundRoomId,
                  sessionKey: claims.documentKey,
                  engine: 'onlyoffice',
                  closedAt: now,
                  finalCommittedVersion: committedVersion,
                  finalStorageKey: committed.doc.storage_key,
                });
              }
              const l2Res = await reconcileLiveOpsOnSaveProofSafeInTx(tx, {
                doc: committed.doc,
                sessionKey: claims.documentKey,
                roomId: boundRoomId,
                correlatedOpId: signedUserdata,
                bytes,
                engine: 'onlyoffice',
                isFinalSave,
                now,
              });
              saveProofTransitionedOps = l2Res.transitioned;
              l2SavepointOk = l2Res.savepointOk;
            }
          }
          return committed;
        });

        if (commitRes.status === 'conflict') {
          if (newStorageKey !== tx1.current.storage_key) {
            await storage.delete(newStorageKey).catch(() => {});
          }
          await releaseCloudDocWriteLease(c.env.DB, {
            docId: tx1.current.id,
            leaseToken: tx1.leaseToken,
            leaseEpoch: tx1.nextLeaseEpoch,
          }).catch(() => {});
          return c.json({ error: 1, message: 'stale_document_key' }, 409);
        }
        committedDoc = commitRes.doc;
      } catch (err) {
        if (isDefinitelyUncommittedDbError(err)) {
          if (newStorageKey !== tx1.current.storage_key) {
            await storage.delete(newStorageKey).catch(() => {});
          }
          await releaseCloudDocWriteLease(c.env.DB, {
            docId: tx1.current.id,
            leaseToken: tx1.leaseToken,
            leaseEpoch: tx1.nextLeaseEpoch,
          }).catch(() => {});
          return c.json({ error: 1, message: 'cloud_doc_commit_failed' }, 500);
        }
        const liveKey = await queryCloudDocStorageKey(c.env.DB, tx1.current.id).catch(() => null);
        if (liveKey === newStorageKey) {
          committedDoc = {
            ...tx1.current,
            storage_key: newStorageKey,
            size_bytes: writeResult.sizeBytes,
            content_sha256: writeResult.sha256,
            doc_version: isFinalSave ? tx1.currentVersion + 1 : tx1.currentVersion,
            save_seq: status === 6 ? tx1.currentSaveSeq + 1 : tx1.currentSaveSeq,
          };
        } else {
          if (liveKey !== null && newStorageKey !== tx1.current.storage_key) {
            await storage.delete(newStorageKey).catch(() => {});
          }
          return c.json({ error: 1, message: 'cloud_doc_commit_failed' }, 500);
        }
      }

      if (tx1.current.storage_key !== newStorageKey) {
        await deletePreviousStorageKeyIfNotPinned(c.env.DB, storage, tx1.current.id, tx1.current.storage_key, newStorageKey).catch(() => {});
      }
      if (shouldRefreshAutoSummary) {
        scheduleCloudDocAutoSummary({
          db: c.env.DB,
          userId: committedDoc.user_id,
          docId: committedDoc.id,
          name: committedDoc.name,
          ext: committedDoc.ext,
          contentSha256: writeResult.sha256,
          bytes,
          aiSummarySource: committedDoc.ai_summary_source,
          aiSummary: committedDoc.ai_summary,
          aiSummaryContentSha256: committedDoc.ai_summary_content_sha256,
          jwtSigningKey: c.env.JWT_SIGNING_KEY,
        });
      }
      // Vector indexing runs unconditionally (independent of `aiSummarySource`).
      scheduleCloudDocVectorIndex({
        db: c.env.DB,
        docId: committedDoc.id,
        ext: committedDoc.ext,
        contentSha256: writeResult.sha256,
        bytes,
      });

      let roomClosedOps: DbCloudDocLiveOpRow[] = [];
      if (isFinalSave && l2SavepointOk && boundRoomId) {
        roomClosedOps = await reconcileLiveOpsOnRoomClosed(c.env.DB, storage, {
          docId: tx1.current.id,
          sessionKey: claims.documentKey,
          roomId: boundRoomId,
          bytesOverride: bytes,
          bytesOverrideStorageKey: committedDoc.storage_key,
          engine: 'onlyoffice',
        }).catch(() => []);
      }

      for (const op of [...saveProofTransitionedOps, ...roomClosedOps]) {
        void hub.notifyCloudDocLiveOpEvent(c.env.DB, {
          opId: op.op_id,
          docId: op.doc_id,
          status: op.status,
        }).catch(() => {});
      }

      const finalVersion = parseCloudDocVersion(committedDoc.doc_version) ?? (isFinalSave ? tx1.currentVersion + 1 : tx1.currentVersion);
      const finalSaveSeq = Number(committedDoc.save_seq ?? (status === 6 ? tx1.currentSaveSeq + 1 : tx1.currentSaveSeq)) || 0;
      void hub.notifyCloudDocUpdated(c.env.DB, {
        docId: committedDoc.id,
        docVersion: finalVersion,
        saveSeq: finalSaveSeq,
        contentSha256: writeResult.sha256,
        originEditorSessionKey: claims.documentKey,
      }).catch(() => {});

      return c.json({ error: 0 });
    });
  });

  // ── Cloud Docs: ONLYOFFICE config & recent history auto-record ──────────────
  routes.post('/cloud-docs/:id/editor-session/release', async (c): Promise<Response> => {
    const body = await c.req.json<{ editorSessionToken?: unknown; collaboraSaving?: unknown }>().catch(() => null);
    if (typeof body?.editorSessionToken !== 'string' || body.editorSessionToken.length > 8192) {
      return c.json({ error: 'invalid_editor_session_token' }, 400);
    }
    const claims = verifyCloudDocEditorSessionToken(body.editorSessionToken, c.env.JWT_SIGNING_KEY);
    if (!claims || claims.docId !== c.req.param('id')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const auth = await requireRegularUser(c);
    if ((auth instanceof Response && auth.status !== 401) || (!(auth instanceof Response) && claims.userId !== auth.userId)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const { roomClosed, ops } = await releaseCloudDocEditorSession(c.env.DB, storage, c.env, claims, {
      collaboraSaving: body.collaboraSaving === true,
    });
    for (const op of ops) {
      void hub.notifyCloudDocLiveOpEvent(c.env.DB, { opId: op.op_id, docId: op.doc_id, status: op.status }).catch(() => {});
    }
    return c.json({ ok: true, roomClosed });
  });

  routes.get('/cloud-docs/:id/onlyoffice/config', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    const row = access.doc;

    if (!(await storage.exists(row.storage_key))) {
      return c.json({ error: 'cloud_doc_file_missing' }, 404);
    }

    const meta = getOnlyOfficeDocumentMeta(row.name);
    if (!meta) {
      return c.json({ error: 'unsupported_document_type' }, 400);
    }

    const requestedMode = c.req.query('mode');
    const isMobile = parseOnlyOfficeMobileParam(c.req.query('mobile'));
    const canUserEdit = access.role === 'editor' && meta.isEditable;
    const effectiveMode: 'view' | 'edit' = resolveOnlyOfficeEffectiveMode({
      canEdit: canUserEdit,
      requestedMode,
      isMobile,
    });

    const userRow = await c.env.DB.queryOne<{
      username: string | null;
      display_name: string | null;
      status?: string | null;
      password_must_change?: boolean | null;
      sessions_valid_after?: string | number | null;
    }>(
      'SELECT username, display_name, status, password_must_change, sessions_valid_after FROM users WHERE id = $1',
      [auth.userId],
    );
    if (userRow?.status !== undefined && userRow.status !== 'active') {
      return c.json({ error: 'forbidden', reason: 'user_inactive' }, 403);
    }
    if (userRow?.password_must_change) {
      return c.json({ error: 'password_change_required' }, 403);
    }
    const liveSva = Number(userRow?.sessions_valid_after ?? 0) || 0;
    if (
      liveSva > 0
      && (typeof auth.sva === 'number'
        ? liveSva > auth.sva
        : typeof auth.issuedAt === 'number'
          ? auth.issuedAt * 1000 < liveSva
          : false)
    ) {
      return c.json({ error: 'forbidden', reason: 'session_revoked' }, 403);
    }
    const actorName = userRow?.display_name || userRow?.username || auth.userId;

    const engine = resolveOfficeEngine(c.env);
    let docVersion = parseCloudDocVersion(row.doc_version);
    if (docVersion === null) {
      return c.json({ error: 'cloud_doc_invalid_version' }, 500);
    }
    const requestOrigin = resolveRequestServerOrigin(c, c.env);
    let collaboraDiscovery: Awaited<ReturnType<typeof getCollaboraDiscoveryActionUrl>> | null = null;
    if (engine === 'collabora') {
      collaboraDiscovery = await getCollaboraDiscoveryActionUrl(c.env, meta.fileType, effectiveMode, { requestOrigin });
    }

    const shouldAdmitSession =
      effectiveMode === 'edit'
      && (engine === 'onlyoffice' || (engine === 'collabora' && collaboraDiscovery?.status === 'ok' && collaboraDiscovery.resolvedMode === 'edit'));

    let admittedSessionId: string | undefined;
    let admittedRoomId: string | undefined;
    let admittedSessionKey: string | undefined;
    const fileId = buildWopiCloudDocFileId(row.id);
    if (shouldAdmitSession && (engine === 'onlyoffice' || engine === 'collabora')) {
      const admitResult = await runWithCloudDocTx(c.env.DB, async (tx) => {
        const lockedRow = await getCloudDocByIdForUpdate(tx, row.id);
        if (!lockedRow) return { status: 'not_found' as const };
        const now = Date.now();
        if (Number(lockedRow.write_lease_expires_at ?? 0) > now) {
          return { status: 'write_in_progress' as const };
        }
        const lockedVersion = parseCloudDocVersion(lockedRow.doc_version);
        if (lockedVersion === null) return { status: 'invalid_version' as const };
        const sessionId = randomUUID();
        const sessionKey = engine === 'collabora' ? fileId : computeCloudDocDocumentKey(lockedRow.id, lockedVersion);
        const [existingOpenSessions, activeLocks] = await Promise.all([
          listActiveCloudDocEditorSessions(tx, lockedRow.id, now, sessionKey),
          engine === 'collabora' ? listActiveWopiLocksForDoc(tx, lockedRow.id, now) : Promise.resolve([]),
        ]);
        let roomId = (engine === 'collabora' ? activeLocks.find((l) => l.lock_instance_id)?.lock_instance_id : null)
          ?? existingOpenSessions.find((s) => s.room_id)?.room_id;
        if (!roomId && engine === 'onlyoffice') {
          // Last-editor release probes ONLYOFFICE outside this transaction.
          // A new admission keeps the native room identity until closure is confirmed.
          const unconfirmed = await listUnconfirmedCloudDocEditorSessionsByKey(tx, lockedRow.id, sessionKey);
          roomId = unconfirmed.find((s) => s.engine === 'onlyoffice' && s.room_id
            && s.status !== 'admitted' && s.closed_at == null)?.room_id;
        }
        roomId ??= randomUUID();
        await upsertCloudDocEditorSession(tx, {
          docId: lockedRow.id,
          userId: auth.userId,
          sessionKey,
          sessionId,
          engine,
          status: 'admitted',
          roomId,
          policyV: 1,
          expiresAt: now + CLOUD_DOC_EDITOR_ADMISSION_TTL_MS,
          lastSeenAt: now,
        });
        return { status: 'ok' as const, lockedVersion, sessionId, sessionKey, roomId };
      });
      if (admitResult.status === 'not_found') return c.json({ error: 'not_found' }, 404);
      if (admitResult.status === 'write_in_progress') {
        return c.json({ error: CLOUD_DOC_ERROR_CODES.WRITE_IN_PROGRESS }, 409);
      }
      if (admitResult.status === 'invalid_version') {
        return c.json({ error: 'cloud_doc_invalid_version' }, 500);
      }
      docVersion = admitResult.lockedVersion;
      admittedSessionId = admitResult.sessionId;
      admittedRoomId = admitResult.roomId;
      admittedSessionKey = admitResult.sessionKey;
    }

    const documentKey = computeCloudDocDocumentKey(row.id, docVersion);
    const editorSessionToken =
      admittedSessionId && admittedRoomId && admittedSessionKey
        ? signCloudDocEditorSessionToken(
            {
              docId: row.id,
              userId: auth.userId,
              sessionKey: admittedSessionKey,
              sessionId: admittedSessionId,
              roomId: admittedRoomId,
              expiresInSecs: 4 * 3600,
            },
            c.env.JWT_SIGNING_KEY,
          )
        : undefined;
    const docToken = signCloudDocOnlyOfficeToken(
      {
        cloudDocId: row.id,
        userId: auth.userId,
        actorName,
        docVersion,
        documentKey,
        ...(engine === 'onlyoffice' && admittedSessionId ? { sessionId: admittedSessionId } : {}),
      },
      c.env.JWT_SIGNING_KEY,
      4 * 3600,
    );

    const serverBaseUrl = requestOrigin || 'http://localhost:19138';
    const publicUrl = (c.env.ONLYOFFICE_PUBLIC_URL || `${serverBaseUrl}/onlyoffice`).replace(/\/$/, '');
    const scriptUrl = `${publicUrl}/web-apps/apps/api/documents/api.js`;
    const fileUrl = `${serverBaseUrl}/api/cloud-docs/onlyoffice/file/${docToken}`;
    const callbackUrl = `${serverBaseUrl}/api/cloud-docs/onlyoffice/callback/${docToken}`;

    if (engine === 'none') {
      return c.json({
        enabled: false,
        engine: 'none',
        fallbackReason: 'onlyoffice_disabled',
        role: access.role,
        allowDownload: access.allowDownload,
        canManageShare: access.isOwner,
        isOwner: access.isOwner,
        mode: effectiveMode,
        docToken,
        fileUrl,
      });
    }

    if (engine === 'collabora') {
      const discovery = collaboraDiscovery!;
      if (discovery.status !== 'ok') {
        return c.json({
          enabled: false,
          engine: 'collabora',
          fallbackReason:
            discovery.status === 'unsupported' ? 'collabora_unsupported_format' : 'collabora_unavailable',
          role: access.role,
          allowDownload: access.allowDownload,
          canManageShare: access.isOwner,
          isOwner: access.isOwner,
          mode: effectiveMode,
          docToken,
          ...(access.allowDownload ? { fileUrl } : {}),
        });
      }

      const resolvedMode = discovery.resolvedMode;
      const effectiveCanWrite = resolvedMode === 'edit' && canUserEdit;

      try {
        await touchCloudDocOpened(c.env.DB, row.id);
        if (!isMarkdownFilePath(row.name, row.mime_type)) {
          await upsertRecentDocument(c.env.DB, {
            userId: auth.userId,
            sourceKind: 'cloud_doc',
            cloudDocId: row.id,
            title: row.name,
            mimeType: row.mime_type,
            openMode: resolvedMode,
            openedWithOnlyOffice: true,
          });
        }
      } catch {
        // Do not block opening document if recent history write fails transiently
      }

      const { publicUrl: collaboraPublicUrl, wopiHostUrl } = resolveCollaboraUrls(c.env, requestOrigin);
      const wopiSrc = `${wopiHostUrl}/api/wopi/files/${encodeURIComponent(fileId)}`;
      const postMessageOrigin = resolveRequestWopiPostMessageOrigin(
        c.req.header('origin'),
        c.req.query('clientOrigin'),
        c.env,
      );
      const { accessToken: wopiAccessToken, accessTokenTtl: wopiAccessTokenTtl } = issueWopiAccessCredential(
        {
          sourceKind: 'cloud_doc',
          fileId,
          cloudDocId: row.id,
          baseDocVersion: docVersion,
          ...(admittedSessionId ? { sessionKey: fileId, sessionId: admittedSessionId } : {}),
          userId: auth.userId,
          actorId: auth.userId,
          actorName,
          canWrite: effectiveCanWrite,
          allowDownload: access.allowDownload,
          ...(typeof auth.sva === 'number' ? { sva: auth.sva } : {}),
          ...(typeof auth.issuedAt === 'number' ? { authIssuedAt: auth.issuedAt } : {}),
          ...(postMessageOrigin ? { postMessageOrigin } : {}),
        },
        c.env,
        4 * 3600,
      );
      const collaboraUrl = buildCollaboraEditorUrl(discovery.actionUrl, {
        wopiSrc,
        lang: c.req.query('lang') || 'en',
        mobile: isMobile,
        mode: resolvedMode,
      });

      const collaboraL2Preflight = meta.fileType === 'xlsx' && effectiveCanWrite
        ? await resolveCollaboraCalcL2Preflight(c.env)
        : { supported: false, reason: 'disabled' as const };

      return c.json({
        enabled: true,
        engine: 'collabora',
        role: access.role,
        allowDownload: access.allowDownload,
        canManageShare: access.isOwner,
        isOwner: access.isOwner,
        mode: resolvedMode,
        publicUrl: collaboraPublicUrl,
        docToken,
        ...(access.allowDownload ? { fileUrl } : {}),
        fileType: meta.fileType,
        documentType: meta.documentType,
        wopiSrc,
        wopiAccessToken,
        wopiAccessTokenTtl,
        collaboraUrl,
        ...(isMobile ? { collaboraUiDefaults: COLLABORA_MOBILE_UI_DEFAULTS } : {}),
        editorSessionKey: fileId,
        ...(editorSessionToken ? { editorSessionToken } : {}),
        ...(admittedRoomId ? { editorRoomId: admittedRoomId } : {}),
        l2Supported: collaboraL2Preflight.supported,
      });
    }

    // Automatically record non-Markdown ONLYOFFICE opens into recent_documents & touch last_opened_at (best-effort).
    // Markdown (.md) docs are recorded only after the frontend ONLYOFFICE component confirms DocsAPI initialization.
    try {
      await touchCloudDocOpened(c.env.DB, row.id);
      if (!isMarkdownFilePath(row.name, row.mime_type)) {
        await upsertRecentDocument(c.env.DB, {
          userId: auth.userId,
          sourceKind: 'cloud_doc',
          cloudDocId: row.id,
          title: row.name,
          mimeType: row.mime_type,
          openMode: effectiveMode,
          openedWithOnlyOffice: true,
        });
      }
    } catch {
      // Do not block opening document if recent history write fails transiently
    }

    const canEdit = effectiveMode === 'edit' && canUserEdit;
    const presentation = buildOnlyOfficeEditorPresentation({
      mode: effectiveMode,
      mobile: isMobile,
      fileType: meta.fileType,
      documentType: meta.documentType,
    });
    const editorConfigPayload = {
      ...(presentation.type ? { type: presentation.type } : {}),
      documentType: meta.documentType,
      document: {
        fileType: meta.fileType,
        key: documentKey,
        title: row.name,
        url: fileUrl,
        permissions: {
          edit: canEdit,
          download: access.allowDownload,
          print: access.allowDownload,
          copy: access.allowDownload,
          review: canEdit,
          comment: canEdit,
        },
      },
      editorConfig: {
        mode: effectiveMode,
        callbackUrl,
        lang: c.req.query('lang') || 'en',
        user: {
          id: auth.userId,
          name: actorName,
        },
        customization: presentation.customization,
        ...(canEdit && meta.fileType === 'xlsx'
          ? {
              plugins: {
                autostart: [ONLYOFFICE_LIVE_PLUGIN_GUID],
                pluginsData: [
                  `${serverBaseUrl}${ONLYOFFICE_LIVE_PLUGIN_BASE_PATH}/config.json?docKey=${encodeURIComponent(documentKey)}`,
                ],
              },
            }
          : {}),
      },
    };

    const ooSecret = resolveOnlyOfficeJwtSecret(c.env);
    const ooJwt = signJwt(
      {
        ...editorConfigPayload,
        tokenKind: 'editor_config',
      } as unknown as Record<string, unknown>,
      ooSecret,
      4 * 3600,
    );

    return c.json({
      enabled: true,
      engine: 'onlyoffice',
      role: access.role,
      allowDownload: access.allowDownload,
      canManageShare: access.isOwner,
      isOwner: access.isOwner,
      mode: effectiveMode,
      publicUrl,
      scriptUrl,
      docToken,
      fileUrl,
      token: ooJwt,
      editorSessionKey: documentKey,
      ...(editorSessionToken ? { editorSessionToken } : {}),
      ...(admittedRoomId ? { editorRoomId: admittedRoomId } : {}),
      config: {
        ...editorConfigPayload,
        token: ooJwt,
      },
    });
  });

  const serveCloudDocDownload = async (
    storageKey: string,
    mimeType: string | null,
    fileName: string,
    forceDownload: boolean,
  ): Promise<Response> => {
    let bytes: Buffer;
    try {
      bytes = await storage.read(storageKey);
    } catch {
      return new Response(JSON.stringify({ error: 'cloud_doc_file_missing' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const disposition = forceDownload ? 'attachment' : 'inline';
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': mimeType || 'application/octet-stream',
        'Content-Length': String(bytes.length),
        'Content-Disposition': attachmentContentDisposition(disposition, fileName),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  };

  // ── Cloud Docs: Short-lived single-purpose download ticket (for native/cookie-less clients) ──
  routes.post('/cloud-docs/:id/download-ticket', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const userAccess = await loadUserAccess(c.env.DB, auth.userId);
    const userDecision = evaluateUserAccess(userAccess);
    if (!userDecision.ok || !userAccess) {
      return c.json({ error: userDecision.ok ? 'account_disabled' : userDecision.code }, 403);
    }

    const docId = c.req.param('id');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) return c.json({ error: 'not_found' }, 404);
    if (!access.allowDownload) return c.json({ error: 'download_forbidden' }, 403);
    if (!(await storage.exists(access.doc.storage_key))) {
      return c.json({ error: 'cloud_doc_file_missing' }, 404);
    }

    let inline = c.req.query('inline') === '1';
    try {
      const contentType = c.req.header('Content-Type') ?? '';
      if (contentType.includes('application/json')) {
        const body = (await c.req.json()) as { inline?: unknown };
        if (typeof body?.inline === 'boolean') inline = body.inline;
      }
    } catch {
      // Ignore empty/malformed optional JSON body
    }

    const ticket = signCloudDocDownloadTicket(
      {
        cloudDocId: docId,
        userId: auth.userId,
        inline,
        sva: userAccess.sessionsValidAfter,
        iat: alignedSessionIssuedAt(userAccess.sessionsValidAfter),
      },
      c.env.JWT_SIGNING_KEY,
    );

    return c.json({
      ticket,
      downloadPath: `/api/cloud-docs/download/${encodeURIComponent(ticket)}`,
      expiresInSeconds: CLOUD_DOC_DOWNLOAD_TICKET_TTL_SECONDS,
    });
  });

  // ── Cloud Docs: Ticket-authenticated download (re-checks live access & allowDownload) ──
  routes.get('/cloud-docs/download/:ticket', async (c): Promise<Response> => {
    const ticket = c.req.param('ticket') ?? '';
    const claims = verifyCloudDocDownloadTicket(ticket, c.env.JWT_SIGNING_KEY);
    if (!claims) {
      return c.json({ error: 'invalid_download_ticket' }, 401);
    }

    const userAccess = await loadUserAccess(c.env.DB, claims.userId);
    const hasSvaClaim = typeof claims.sva === 'number' && Number.isFinite(claims.sva);
    const userDecision = hasSvaClaim
      ? evaluateUserAccess(userAccess)
      : evaluateUserAccess(
          userAccess,
          typeof claims.iat === 'number' && Number.isFinite(claims.iat) ? claims.iat : -1,
        );
    if (!userDecision.ok) {
      return c.json({ error: userDecision.code }, 403);
    }
    if (hasSvaClaim && (!userAccess || claims.sva !== userAccess.sessionsValidAfter)) {
      return c.json({ error: userStatusDenialCode(USER_STATUS.DISABLED) }, 403);
    }

    const access = await resolveCloudDocAccess(c.env.DB, claims.cloudDocId, claims.userId);
    if (!access.allowed) {
      return c.json(
        { error: access.reason === 'not_found' ? 'not_found' : 'access_denied' },
        access.reason === 'not_found' ? 404 : 403,
      );
    }
    if (!access.allowDownload) {
      return c.json({ error: 'download_forbidden' }, 403);
    }

    const downloadQuery = c.req.query('download');
    const forceDownload = downloadQuery === '1'
      ? true
      : downloadQuery === '0'
        ? false
        : !claims.inline;

    return serveCloudDocDownload(
      access.doc.storage_key,
      access.doc.mime_type,
      access.doc.name,
      forceDownload,
    );
  });

  // ── Cloud Docs: Authenticated download ──────────────────────────────────────
  routes.get('/cloud-docs/:id/download', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) return c.json({ error: 'not_found' }, 404);
    if (!access.allowDownload) return c.json({ error: 'download_forbidden' }, 403);
    const row = access.doc;

    const forceDownload = c.req.query('download') === '1';
    return serveCloudDocDownload(row.storage_key, row.mime_type, row.name, forceDownload);
  });

  // ── Cloud Docs: Read extracted text / structured content ──────────────────
  routes.get('/cloud-docs/:id/content', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }

    if (!(await storage.exists(access.doc.storage_key))) {
      return c.json({ error: 'cloud_doc_file_missing' }, 404);
    }

    const rawMaxChars = Number(c.req.query('maxChars'));
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0
      ? Math.min(Math.floor(rawMaxChars), CLOUD_DOC_CONTENT_MAX_CHARS)
      : CLOUD_DOC_CONTENT_MAX_CHARS;

    let bytes: Buffer;
    try {
      bytes = await storage.read(access.doc.storage_key);
    } catch {
      return c.json({ error: 'cloud_doc_storage_error' }, 500);
    }

    try {
      const extracted = await extractCloudDocContent(access.doc.ext, bytes, maxChars);
      return c.json({
        doc: rowToCloudDocItem(access.doc),
        role: access.isOwner ? 'owner' : access.role,
        allowDownload: access.allowDownload,
        ...extracted,
      });
    } catch (err) {
      if (err instanceof CloudDocContentError) {
        return c.json({ error: err.code, message: err.message }, err.statusCode);
      }
      return c.json({ error: 'unsupported_document_type' }, 400);
    }
  });

  // ── Cloud Docs: Pure read-only document state for L1 hot-sync ───────────────
  routes.get('/cloud-docs/:id/doc-state', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    const payload: CloudDocDocStateResponse = {
      docVersion: parseCloudDocVersion(access.doc.doc_version) ?? 1,
      saveSeq: Number(access.doc.save_seq ?? 0) || 0,
      contentSha256: access.doc.content_sha256 || '',
    };
    return c.json(payload);
  });

  // ── Cloud Docs: Engine-agnostic OOXML inspection via OfficeCLI ──────────────
  routes.post('/cloud-docs/:id/inspect', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }

    const format = getCloudDocOoxmlFormat(access.doc.ext);
    if (!format) {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.INVALID_OP_SCHEMA, message: 'Invalid JSON body' }, 400);
    }

    const parsed = buildInspectRequestSchema(format).safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: CLOUD_DOC_ERROR_CODES.INVALID_OP_SCHEMA,
          message: parsed.error.issues[0]?.message ?? 'Invalid inspect request',
          issues: parsed.error.issues,
        },
        400,
      );
    }

    try {
      const result = await runOfficeCliInspect({
        format,
        request: parsed.data,
        readInputBytes: async () => {
          if (!(await storage.exists(access.doc.storage_key))) {
            throw new OfficeCliError(CLOUD_DOC_ERROR_CODES.MISSING_FILE, 'Cloud document binary missing', 422);
          }
          return storage.read(access.doc.storage_key);
        },
      });
      const { jsonBody } = serializeInspectHttpJsonResponse(
        {
          ok: true,
          doc: rowToCloudDocItem(access.doc),
          role: access.isOwner ? 'owner' : access.role,
          engine: 'officecli',
          mode: parsed.data.mode,
        },
        result,
      );
      return c.body(jsonBody, 200, { 'Content-Type': 'application/json; charset=utf-8' });
    } catch (err) {
      if (err instanceof OfficeCliError) {
        if (err.code === CLOUD_DOC_ERROR_CODES.MISSING_FILE) {
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }
        return c.body(
          serializeBoundedErrorJsonResponse(err.code, err.message),
          err.statusCode,
          {
            'Content-Type': 'application/json; charset=utf-8',
            ...(err.code === CLOUD_DOC_ERROR_CODES.OFFICECLI_BUSY ? { 'Retry-After': '2' } : {}),
          },
        );
      }
      return c.json({ error: CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED }, 502);
    }
  });

  // ── Cloud Docs: Engine-agnostic structured OOXML operations (Phase 1 & Phase 2 L2) ─
  const mapLiveOpRowToResponse = async (
    c: RouteContext,
    docId: string,
    row: DbCloudDocLiveOpRow,
  ): Promise<Response> => {
    let parsedResult: Record<string, unknown> | null = null;
    if (row.result_json) {
      try {
        parsedResult = JSON.parse(row.result_json) as Record<string, unknown>;
      } catch {
        parsedResult = null;
      }
    }
    if (
      row.status === 'applied_live'
      || row.status === 'reconciled_applied'
      || row.status === 'fallback_phase1'
    ) {
      return c.json(
        parsedResult ?? {
          ok: true,
          opId: row.op_id,
          status: row.status,
          persisted: true,
        },
        200,
      );
    }
    if (row.status === 'rejected') {
      const httpStatus = parsedResult?.httpStatus === 403 ? 403 : 422;
      return c.json(
        {
          error:
            typeof parsedResult?.error === 'string'
              ? parsedResult.error
              : (httpStatus === 403 ? CLOUD_DOC_ERROR_CODES.ACCESS_DENIED : CLOUD_DOC_ERROR_CODES.REJECTED_BEFORE_APPLY),
          opId: row.op_id,
          status: row.status,
          reason: typeof parsedResult?.reason === 'string' ? parsedResult.reason : 'rejected_before_apply',
        },
        httpStatus,
      );
    }
    if (row.status === 'expired_unexecuted' || row.status === 'expired_unknown') {
      return c.json(
        {
          error:
            row.status === 'expired_unexecuted'
              ? CLOUD_DOC_ERROR_CODES.EXPIRED_UNEXECUTED
              : CLOUD_DOC_ERROR_CODES.EXPIRED_UNKNOWN,
          opId: row.op_id,
          status: row.status,
        },
        409,
      );
    }
    const latestDoc = await getCloudDocById(c.env.DB, docId).catch(() => null);
    const currentVersion = (latestDoc ? parseCloudDocVersion(latestDoc.doc_version) : null)
      ?? Number(row.expected_version);
    const body: CloudDocOpsResponse = {
      ok: false,
      status: 'outcome_unknown',
      opId: row.op_id,
      reconcilable: true,
      currentVersion,
    };
    return c.json(body, 202);
  };

  routes.get('/cloud-docs/:id/ops/:opId', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const opId = c.req.param('opId');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (access.role !== 'editor') {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.ACCESS_DENIED }, 403);
    }

    await reconcileStaleCloudDocLiveOps(c.env.DB, storage, docId, c.env).catch(() => {});
    const row = await findCloudDocLiveOpByOpId(c.env.DB, docId, opId);
    if (!row) {
      return c.json({ error: 'not_found' }, 404);
    }

    let parsedResult: Record<string, unknown> | null = null;
    if (row.result_json) {
      try {
        parsedResult = JSON.parse(row.result_json) as Record<string, unknown>;
      } catch {
        parsedResult = null;
      }
    }
    const isSuccess =
      row.status === 'applied_live'
      || row.status === 'reconciled_applied'
      || row.status === 'fallback_phase1';
    const parsedDoc = parsedResult?.doc as { docVersion?: unknown; saveSeq?: unknown } | undefined;
    const appliedVersion = typeof parsedDoc?.docVersion === 'number' ? parsedDoc.docVersion : undefined;
    const appliedSaveSeq = typeof parsedDoc?.saveSeq === 'number' ? parsedDoc.saveSeq : undefined;
    return c.json({
      ok: isSuccess,
      opId: row.op_id,
      docId: row.doc_id,
      status: row.status,
      expectedVersion: Number(row.expected_version),
      ...(appliedVersion !== undefined ? { appliedVersion } : {}),
      ...(appliedSaveSeq !== undefined ? { appliedSaveSeq } : {}),
      ...(parsedResult ? { result: parsedResult } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    });
  });

  routes.post('/cloud-docs/:id/ops', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const declaredLen = Number(c.req.header('Content-Length') ?? '0');
    if (Number.isFinite(declaredLen) && declaredLen > CLOUD_DOC_OPS_MAX_PAYLOAD_BYTES) {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.CONTENT_TOO_LARGE }, 413);
    }

    let rawJsonText: string;
    try {
      rawJsonText = c.req.raw.body
        ? Buffer.from(await readStreamBytesBounded(c.req.raw.body, CLOUD_DOC_OPS_MAX_PAYLOAD_BYTES)).toString('utf8')
        : await c.req.text();
      if (Buffer.byteLength(rawJsonText, 'utf8') > CLOUD_DOC_OPS_MAX_PAYLOAD_BYTES) {
        return c.json({ error: CLOUD_DOC_ERROR_CODES.CONTENT_TOO_LARGE }, 413);
      }
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: CLOUD_DOC_ERROR_CODES.CONTENT_TOO_LARGE }, 413);
      }
      return c.json({ error: CLOUD_DOC_ERROR_CODES.INVALID_OP_SCHEMA }, 400);
    }

    const docId = c.req.param('id');
    const initialAccess = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!initialAccess.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (initialAccess.role !== 'editor') {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.ACCESS_DENIED }, 403);
    }

    const format = getCloudDocOoxmlFormat(initialAccess.doc.ext);
    if (!format) {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(rawJsonText);
    } catch {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.INVALID_OP_SCHEMA, message: 'Invalid JSON body' }, 400);
    }

    const parsed = buildCloudDocOpsEnvelopeSchema(format).safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: CLOUD_DOC_ERROR_CODES.INVALID_OP_SCHEMA,
          message: parsed.error.issues[0]?.message ?? 'Invalid ops request',
          issues: parsed.error.issues,
        },
        400,
      );
    }

    const envelope = parsed.data;
    const rolloutReadyPre = await isCloudDocWopiDbLocksReady(c.env.DB);
    if (!rolloutReadyPre || !isCloudDocAiWritesEnabled(c.env)) {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.AI_WRITES_DRAINING }, 503);
    }

    await reconcileStaleCloudDocLiveOps(c.env.DB, storage, docId, c.env).catch(() => {});

    const requestDigest = computeOpsRequestDigest(format, docId, envelope);
    if (envelope.idempotencyKey) {
      const existingByKey = await findCloudDocLiveOpByIdempotencyKey(c.env.DB, docId, auth.userId, envelope.idempotencyKey);
      if (existingByKey) {
        if (existingByKey.request_digest !== requestDigest) {
          return c.json({ error: CLOUD_DOC_ERROR_CODES.IDEMPOTENCY_CONFLICT }, 409);
        }
        return mapLiveOpRowToResponse(c, docId, existingByKey);
      }
    }

    const activeOpsPre = await listActiveCloudDocLiveOpsForDoc(c.env.DB, docId);
    if (activeOpsPre.length > 0) {
      return c.json(
        {
          error: CLOUD_DOC_ERROR_CODES.LIVE_OP_IN_FLIGHT,
          opId: activeOpsPre[0]!.op_id,
          status: activeOpsPre[0]!.status,
        },
        409,
      );
    }

    const eligibleLiveCell = extractEligiblePhase2SingleCellOp(format, envelope);

    if (eligibleLiveCell) {
      type Phase2Decision =
        | { kind: 'response'; response: Response }
        | { kind: 'fallback_phase1' }
        | {
            kind: 'dispatched';
            op: DbCloudDocLiveOpRow;
            targetPodId: string;
            targetConnId: string;
            editorSessionKey: string;
            editorRoomId: string;
            editorGeneration: number;
            dispatchDeadlineAt: number;
            currentVersion: number;
          };

      const opId = `op_${randomUUID()}`;
      const idempotencyKey = envelope.idempotencyKey ?? `ephem_${randomUUID()}`;
      const collaboraL2Preflight = await resolveCollaboraCalcL2Preflight(c.env);
      const decision: Phase2Decision = await lockCloudDocCommit(docId, async () => {
        return runWithCloudDocTx(c.env.DB, async (tx) => {
          const lockedDoc = await getCloudDocByIdForUpdate(tx, docId);
          if (!lockedDoc) {
            return { kind: 'response', response: c.json({ error: 'not_found' }, 404) };
          }
          const liveAccess = await resolveCloudDocAccess(tx, docId, auth.userId);
          if (!liveAccess.allowed) {
            return { kind: 'response', response: c.json({ error: 'not_found' }, 404) };
          }
          if (liveAccess.role !== 'editor') {
            return { kind: 'response', response: c.json({ error: CLOUD_DOC_ERROR_CODES.ACCESS_DENIED }, 403) };
          }
          const liveFormat = getCloudDocOoxmlFormat(lockedDoc.ext);
          if (!liveFormat) {
            return { kind: 'response', response: c.json({ error: CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT }, 400) };
          }
          const currentVersion = parseCloudDocVersion(lockedDoc.doc_version);
          if (currentVersion === null) {
            return { kind: 'response', response: c.json({ error: 'cloud_doc_invalid_version' }, 500) };
          }
          if (envelope.expectedVersion !== undefined && envelope.expectedVersion !== currentVersion) {
            return {
              kind: 'response',
              response: c.json({ error: 'version_conflict', currentVersion }, 409),
            };
          }

          const now = Date.now();
          if (Number(lockedDoc.write_lease_expires_at ?? 0) > now) {
            return { kind: 'response', response: c.json({ error: CLOUD_DOC_ERROR_CODES.WRITE_IN_PROGRESS }, 409) };
          }

          if (envelope.idempotencyKey) {
            const racedByKey = await findCloudDocLiveOpByIdempotencyKey(tx, docId, auth.userId, envelope.idempotencyKey);
            if (racedByKey) {
              if (racedByKey.request_digest !== requestDigest) {
                return { kind: 'response', response: c.json({ error: CLOUD_DOC_ERROR_CODES.IDEMPOTENCY_CONFLICT }, 409) };
              }
              return { kind: 'response', response: await mapLiveOpRowToResponse(c, docId, racedByKey) };
            }
          }

          const existingActive = await listActiveCloudDocLiveOpsForDoc(tx, docId);
          if (existingActive.length > 0) {
            return {
              kind: 'response',
              response: c.json(
                {
                  error: CLOUD_DOC_ERROR_CODES.LIVE_OP_IN_FLIGHT,
                  opId: existingActive[0]!.op_id,
                  status: existingActive[0]!.status,
                },
                409,
              ),
            };
          }

          const [activeLocks, activeSessions, liveSockets] = await Promise.all([
            listActiveWopiLocksForDoc(tx, docId, now),
            listActiveCloudDocEditorSessions(tx, docId, now),
            listActiveCloudDocLiveSockets(tx, docId, now),
          ]);

          const collaboraL2Enabled = collaboraL2Preflight.supported;
          const resolveRoomIdForSocket = (sock: (typeof liveSockets)[number]): string | null => {
            if (!sock.editor_room_id) return null;
            if (sock.engine === 'collabora') {
              if (!collaboraL2Enabled) return null;
              const lockMatch = activeLocks.find(
                (l) => l.lock_instance_id && l.lock_instance_id === sock.editor_room_id,
              );
              if (lockMatch?.lock_instance_id) return lockMatch.lock_instance_id;
              const sessMatch = activeSessions.find(
                (s) =>
                  s.engine === 'collabora'
                  && s.room_id
                  && s.room_id === sock.editor_room_id,
              );
              return sessMatch?.room_id ?? null;
            }
            if (sock.engine === 'onlyoffice') {
              const sessMatch = activeSessions.find(
                (s) =>
                  s.session_key === sock.editor_session_key
                  && s.room_id
                  && s.room_id === sock.editor_room_id,
              );
              return sessMatch?.room_id ?? null;
            }
            return null;
          };
          const candidateSocket = liveSockets.find((sock) => {
            if (sock.role !== 'editor' || sock.mode !== 'edit') return false;
            if (!sock.editor_session_key || sock.editor_generation == null || Number(sock.editor_generation) <= 0) {
              return false;
            }
            return resolveRoomIdForSocket(sock) !== null;
          });

          if (!candidateSocket) {
            if (activeLocks.length === 0) {
              return { kind: 'fallback_phase1' };
            }
            return {
              kind: 'response',
              response: c.json({ error: CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE }, 409),
            };
          }

          const targetEngine: 'onlyoffice' | 'collabora' =
            candidateSocket.engine === 'collabora' ? 'collabora' : 'onlyoffice';
          const editorGeneration = Number(candidateSocket.editor_generation);
          const editorSessionKey = candidateSocket.editor_session_key!;
          const editorRoomId = resolveRoomIdForSocket(candidateSocket)!;
          const dispatchDeadlineAt = now + CLOUD_DOC_LIVE_OP_DISPATCH_TIMEOUT_MS;

          const insertedRow = await insertPendingCloudDocLiveOp(tx, {
            docId,
            actorUserId: auth.userId,
            idempotencyKey,
            expectedVersion: currentVersion,
            requestDigest,
            opId,
            status: 'pending_dispatch',
            editorSessionKey,
            editorRoomId,
            editorGeneration,
            targetPodId: candidateSocket.pod_id,
            targetConnId: candidateSocket.conn_id,
            dispatchDeadlineAt,
            resultJson: encodePendingTargetResultJson({
              sheetName: eligibleLiveCell.sheetName,
              cellRef: eligibleLiveCell.cellRef,
              expectedValue: eligibleLiveCell.value,
              engine: targetEngine,
              role: liveAccess.isOwner ? 'owner' : 'editor',
            }),
            now,
          });

          return {
            kind: 'dispatched',
            op: insertedRow,
            targetPodId: candidateSocket.pod_id,
            targetConnId: candidateSocket.conn_id,
            editorSessionKey,
            editorRoomId,
            editorGeneration,
            dispatchDeadlineAt,
            currentVersion,
          };
        });
      });

      if (decision.kind === 'response') {
        return decision.response;
      }

      if (decision.kind === 'dispatched') {
        let settled = false;
        let wakeResolve: (() => void) | null = null;
        const unsubscribe = hub.subscribeLiveOpEvent(decision.op.op_id, () => {
          settled = true;
          wakeResolve?.();
        });

        try {
          await hub.dispatchCloudDocLiveOp(c.env.DB, {
            opId: decision.op.op_id,
            docId,
            actorUserId: auth.userId,
            targetPodId: decision.targetPodId,
            targetConnId: decision.targetConnId,
            editorSessionKey: decision.editorSessionKey,
            editorRoomId: decision.editorRoomId,
            editorGeneration: decision.editorGeneration,
            sheetName: eligibleLiveCell.sheetName,
            cellRef: eligibleLiveCell.cellRef,
            value: eligibleLiveCell.value,
            dispatchDeadlineAt: decision.dispatchDeadlineAt,
          });

          const waitUntil = Date.now() + CLOUD_DOC_LIVE_OP_HTTP_WAIT_MS;
          while (true) {
            const latestRow = await findCloudDocLiveOpByOpId(c.env.DB, docId, decision.op.op_id);
            if (
              latestRow
              && latestRow.status !== 'pending_dispatch'
              && latestRow.status !== 'dispatched'
              && latestRow.status !== 'outcome_unknown'
            ) {
              return mapLiveOpRowToResponse(c, docId, latestRow);
            }
            const remainingMs = waitUntil - Date.now();
            if (remainingMs <= 0) break;
            if (c.req.raw.signal?.aborted) {
              return c.body(null, 499 as never);
            }
            if (settled) {
              settled = false;
              continue;
            }
            await new Promise<void>((resolve) => {
              const stepMs = Math.min(remainingMs, 100);
              const timer = setTimeout(() => {
                c.req.raw.signal?.removeEventListener('abort', onAbort);
                wakeResolve = null;
                resolve();
              }, stepMs);
              const onAbort = () => {
                clearTimeout(timer);
                wakeResolve = null;
                resolve();
              };
              if (c.req.raw.signal) {
                c.req.raw.signal.addEventListener('abort', onAbort, { once: true });
              }
              wakeResolve = () => {
                clearTimeout(timer);
                c.req.raw.signal?.removeEventListener('abort', onAbort);
                wakeResolve = null;
                resolve();
              };
            });
            if (c.req.raw.signal?.aborted) {
              return c.body(null, 499 as never);
            }
          }

          const finalCheck = await findCloudDocLiveOpByOpId(c.env.DB, docId, decision.op.op_id);
          if (finalCheck) {
            if (
              finalCheck.status !== 'pending_dispatch'
              && finalCheck.status !== 'dispatched'
              && finalCheck.status !== 'outcome_unknown'
            ) {
              return mapLiveOpRowToResponse(c, docId, finalCheck);
            }
            if (finalCheck.status === 'dispatched') {
              await markDispatchedCloudDocLiveOpOutcomeUnknownCas(c.env.DB, {
                opId: finalCheck.op_id,
                now: Date.now(),
              }).catch(() => null);
            }
          }

          const latestDoc = await getCloudDocById(c.env.DB, docId).catch(() => null);
          const currentVersion = (latestDoc ? parseCloudDocVersion(latestDoc.doc_version) : null)
            ?? decision.currentVersion;
          const unknownBody: CloudDocOpsResponse = {
            ok: false,
            status: 'outcome_unknown',
            opId: decision.op.op_id,
            reconcilable: true,
            currentVersion,
          };
          return c.json(unknownBody, 202);
        } finally {
          unsubscribe();
        }
      }
      // decision.kind === 'fallback_phase1' falls through to Phase 1 execution below
    }

    // Phase 1 execution: use durable fallback TX 1 + shared TX 2 when idempotencyKey is supplied,
    // or fenced single-commit path without idempotencyKey.
    if (envelope.idempotencyKey) {
      return lockCloudDocCommit(docId, async () => {
        const raced = await findCloudDocLiveOpByIdempotencyKey(c.env.DB, docId, auth.userId, envelope.idempotencyKey!);
        if (raced) {
          if (raced.request_digest !== requestDigest) {
            return c.json({ error: CLOUD_DOC_ERROR_CODES.IDEMPOTENCY_CONFLICT }, 409);
          }
          return mapLiveOpRowToResponse(c, docId, raced);
        }

        const opId = `op_${randomUUID()}`;
        const tx1 = await beginFallbackInProgressTx1({
          db: c.env.DB,
          docId,
          officeEngine: resolveOfficeEngine(c.env),
          actorUserId: auth.userId,
          expectedVersion: envelope.expectedVersion,
          idempotencyKey: envelope.idempotencyKey!,
          requestDigest,
          opId,
          leaseExpiresAt: Date.now() + CLOUD_DOC_LIVE_OP_FALLBACK_LEASE_MS,
          opsApplied: envelope.ops.length,
        });
        if (!tx1.ok) {
          if (tx1.reason === 'idempotency_hit') {
            return mapLiveOpRowToResponse(c, docId, tx1.existing);
          }
          if (tx1.reason === 'idempotency_conflict') {
            return c.json({ error: CLOUD_DOC_ERROR_CODES.IDEMPOTENCY_CONFLICT }, 409);
          }
          if (tx1.reason === 'not_found') return c.json({ error: 'not_found' }, 404);
          if (tx1.reason === 'access_denied') return c.json({ error: CLOUD_DOC_ERROR_CODES.ACCESS_DENIED }, 403);
          if (tx1.reason === 'invalid_version') return c.json({ error: 'cloud_doc_invalid_version' }, 500);
          if (tx1.reason === 'version_conflict') {
            return c.json({ error: 'version_conflict', currentVersion: tx1.currentVersion }, 409);
          }
          if (tx1.reason === 'write_in_progress') {
            return c.json({ error: CLOUD_DOC_ERROR_CODES.WRITE_IN_PROGRESS }, 409);
          }
          if (tx1.reason === 'live_op_in_flight') {
            return c.json({ error: CLOUD_DOC_ERROR_CODES.LIVE_OP_IN_FLIGHT }, 409);
          }
          return c.json({ error: CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE }, 409);
        }
        const nextVersion = tx1.currentVersion + 1;
        const stagedStorageKey = tx1.stagedStorageKey;

        const releaseOnFailure = async (errResp: Response) => {
          await rejectCloudDocLiveOpCas(c.env.DB, {
            opId,
            allowedStatuses: ['fallback_in_progress'],
            resultJson: buildRejectedOpResultJson(opId, 'phase1_fallback_failed', 422),
            now: Date.now(),
          }).catch(() => {});
          await releaseCloudDocWriteLease(c.env.DB, {
            docId: tx1.current.id,
            leaseToken: tx1.leaseToken,
            leaseEpoch: tx1.nextLeaseEpoch,
          }).catch(() => {});
          return errResp;
        };

        const documentKey = computeCloudDocDocumentKey(docId, tx1.currentVersion);
        const collaboration = await prepareCloudDocCollaborativeWrite(c.env.DB, c.env, tx1.current, documentKey, {
          token: tx1.leaseToken, epoch: tx1.nextLeaseEpoch,
        }).catch(() => ({ ok: false as const }));
        if (!collaboration.ok) {
          await rollbackPreMutationFallbackTx1(c.env.DB, docId, opId, tx1.leaseToken).catch(() => {});
          return c.json({ error: CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE }, 409);
        }
        const current = collaboration.doc;
        const currentSaveSeq = Number(current.save_seq ?? 0);
        if (envelope.expectedVersion !== undefined && currentSaveSeq !== tx1.currentSaveSeq) {
          await rollbackPreMutationFallbackTx1(c.env.DB, docId, opId, tx1.leaseToken).catch(() => {});
          return c.json({ error: 'version_conflict', currentVersion: tx1.currentVersion, saveSeq: currentSaveSeq }, 409);
        }
        if (!(await storage.exists(current.storage_key))) {
          await rollbackPreMutationFallbackTx1(c.env.DB, docId, opId, tx1.leaseToken).catch(() => {});
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }
        const liveFormat = getCloudDocOoxmlFormat(current.ext);
        if (!liveFormat) {
          await rollbackPreMutationFallbackTx1(c.env.DB, docId, opId, tx1.leaseToken).catch(() => {});
          return c.json({ error: CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT }, 400);
        }

        let batch: Awaited<ReturnType<typeof runOfficeCliOps>>;
        try {
          batch = await runOfficeCliOps({
            format: liveFormat,
            ops: envelope.ops,
            readInputBytes: () => storage.read(current.storage_key),
          });
        } catch (err) {
          if (err instanceof OfficeCliError) {
            return releaseOnFailure(
              c.body(
                serializeBoundedErrorJsonResponse(err.code, err.message),
                err.statusCode,
                {
                  'Content-Type': 'application/json; charset=utf-8',
                  ...(err.code === CLOUD_DOC_ERROR_CODES.OFFICECLI_BUSY ? { 'Retry-After': '2' } : {}),
                },
              ),
            );
          }
          return releaseOnFailure(c.json({ error: CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED }, 502));
        }

        const autoAiSummary = await deriveAutoAiSummaryFromBytes(current.ext, batch.outBytes);
        let writeResult: { sizeBytes: number; sha256: string };
        try {
          writeResult = await storage.write(stagedStorageKey, batch.outBytes);
        } catch {
          return releaseOnFailure(c.json({ error: 'cloud_doc_storage_error' }, 500));
        }

        try {
          const committed = await commitFallbackPhase1WithSharedTx2({
            db: c.env.DB,
            doc: current,
            opId,
            leaseToken: tx1.leaseToken,
            leaseEpoch: tx1.nextLeaseEpoch,
            expectedVersion: tx1.currentVersion,
            currentSaveSeq: currentSaveSeq,
            newStorageKey: stagedStorageKey,
            sizeBytes: writeResult.sizeBytes,
            contentSha256: writeResult.sha256,
            ...(autoAiSummary !== undefined ? { autoAiSummary } : {}),
            role: tx1.role,
            opsApplied: batch.opsApplied,
            validation: batch.validation,
          });
          if (current.storage_key !== stagedStorageKey) {
            await deletePreviousStorageKeyIfNotPinned(c.env.DB, storage, tx1.current.id, current.storage_key, stagedStorageKey).catch(() => {});
          }
          const finalVersion = parseCloudDocVersion(committed.doc.doc_version) ?? nextVersion;
          if (resolveOfficeEngine(c.env) === 'onlyoffice') {
            await closeSupersededOnlyOfficeRooms(c.env.DB, c.env, current, documentKey, collaboration.legacyCleanUsers).catch(() => {});
          }
          const finalSaveSeq = Number(committed.doc.save_seq ?? currentSaveSeq) || 0;
          void hub.notifyCloudDocUpdated(c.env.DB, {
            docId: committed.doc.id,
            docVersion: finalVersion,
            saveSeq: finalSaveSeq,
            contentSha256: writeResult.sha256,
          }).catch(() => {});
          scheduleCloudDocAutoSummary({
            db: c.env.DB,
            userId: committed.doc.user_id,
            docId: committed.doc.id,
            name: committed.doc.name,
            ext: committed.doc.ext,
            contentSha256: writeResult.sha256,
            bytes: batch.outBytes,
            aiSummarySource: committed.doc.ai_summary_source,
            aiSummary: committed.doc.ai_summary,
            aiSummaryContentSha256: committed.doc.ai_summary_content_sha256,
            jwtSigningKey: c.env.JWT_SIGNING_KEY,
          });
          scheduleCloudDocVectorIndex({
            db: c.env.DB,
            docId: committed.doc.id,
            ext: committed.doc.ext,
            contentSha256: writeResult.sha256,
            bytes: batch.outBytes,
          });
          const body: CloudDocOpsResponse = {
            ok: true,
            doc: rowToCloudDocItem(committed.doc),
            role: tx1.role,
            engine: 'officecli',
            syncMode: 'phase1_batch',
            opsApplied: batch.opsApplied,
            bytesWritten: writeResult.sizeBytes,
            validation: batch.validation,
          };
          return c.json(body);
        } catch (err) {
          if (isDefinitelyUncommittedDbError(err)) {
            if (current.storage_key !== stagedStorageKey) {
              await storage.delete(stagedStorageKey).catch(() => {});
            }
            return releaseOnFailure(c.json({ error: 'cloud_doc_db_error' }, 500));
          }
          const recovered = await resolveAmbiguousFallbackTx2({
            db: c.env.DB,
            storage,
            docId,
            opId,
            leaseToken: tx1.leaseToken,
            leaseEpoch: tx1.nextLeaseEpoch,
            previousStorageKey: current.storage_key,
            stagedStorageKey,
            opsApplied: batch.opsApplied,
            validation: batch.validation,
          });
          if (recovered) {
            return c.json(recovered, 200);
          }
          return c.json({ error: 'cloud_doc_db_error' }, 500);
        }
      });
    }

    const outcome = await executeFencedCloudDocWrite<undefined, { opsApplied: number; validation: { ok: true; warnings: string[] } }>(
      c,
      storage,
      {
        docId,
        actorUserId: auth.userId,
        expectedVersion: envelope.expectedVersion,
        forbiddenCode: CLOUD_DOC_ERROR_CODES.ACCESS_DENIED,
        enforceAiRolloutGate: true,
        hub,
        validateBeforeLease: async (_tx, current) => {
          const liveFormat = getCloudDocOoxmlFormat(current.ext);
          if (!liveFormat) {
            return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT }, 400) };
          }
          if (!(await storage.exists(current.storage_key))) {
            return { ok: false, response: c.json({ error: 'cloud_doc_file_missing' }, 404) };
          }
          return { ok: true, value: undefined };
        },
        prepareNextBytes: async (current) => {
          const liveFormat = getCloudDocOoxmlFormat(current.ext);
          if (!liveFormat) {
            return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT }, 400) };
          }
          try {
            const batch = await runOfficeCliOps({
              format: liveFormat,
              ops: envelope.ops,
              readInputBytes: () => storage.read(current.storage_key),
            });
            return {
              ok: true,
              nextBytes: batch.outBytes,
              extra: { opsApplied: batch.opsApplied, validation: batch.validation },
            };
          } catch (err) {
            if (err instanceof OfficeCliError) {
              return {
                ok: false,
                response: c.body(
                  serializeBoundedErrorJsonResponse(err.code, err.message),
                  err.statusCode,
                  {
                    'Content-Type': 'application/json; charset=utf-8',
                    ...(err.code === CLOUD_DOC_ERROR_CODES.OFFICECLI_BUSY ? { 'Retry-After': '2' } : {}),
                  },
                ),
              };
            }
            return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED }, 502) };
          }
        },
      },
    );

    if (!outcome.ok) return outcome.response;

    const responseBody: CloudDocOpsResponse = {
      ok: true,
      doc: rowToCloudDocItem(outcome.doc),
      role: outcome.role,
      engine: 'officecli',
      syncMode: 'phase1_batch',
      opsApplied: outcome.extra?.opsApplied ?? envelope.ops.length,
      bytesWritten: outcome.bytesWritten,
      validation: outcome.extra?.validation ?? { ok: true, warnings: [] },
    };
    return c.json(responseBody);
  });

  // ── Cloud Docs: Edit / Replace / Append document content ────────────────────
  routes.put('/cloud-docs/:id/content', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const initialAccess = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!initialAccess.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (initialAccess.role !== 'editor') {
      return c.json({ error: 'forbidden' }, 403);
    }

    let body: {
      content?: unknown;
      mode?: unknown;
      expectedVersion?: unknown;
      name?: unknown;
      folderId?: unknown;
      engine?: unknown;
      docbuilderScript?: unknown;
      argument?: unknown;
      timeoutMs?: unknown;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const useDocBuilder =
      body.engine === 'docbuilder' ||
      (typeof body.docbuilderScript === 'string' && body.docbuilderScript.trim().length > 0);
    let validatedBuilder: { script: string; argument?: Record<string, unknown>; timeoutMs?: number } | null = null;
    if (useDocBuilder) {
      const checked = validateDocBuilderScriptAndArgument(
        c,
        body.docbuilderScript,
        body.argument,
        body.timeoutMs,
      );
      if (checked instanceof Response) return checked;
      validatedBuilder = checked;
      if (body.content !== undefined && typeof body.content !== 'string') {
        return c.json({ error: 'invalid_content' }, 400);
      }
    } else if (typeof body.content !== 'string') {
      return c.json({ error: 'invalid_content' }, 400);
    }

    const mode: CloudDocEditMode = body.mode === undefined ? 'replace' : (body.mode as CloudDocEditMode);
    if (!(CLOUD_DOC_EDIT_MODES as readonly string[]).includes(mode)) {
      return c.json({ error: 'invalid_mode' }, 400);
    }
    if (body.expectedVersion !== undefined && (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 1)) {
      return c.json({ error: 'invalid_expected_version' }, 400);
    }
    if (body.name !== undefined && typeof body.name !== 'string') {
      return c.json({ error: 'invalid_name' }, 400);
    }
    const hasFolderId = Object.prototype.hasOwnProperty.call(body, 'folderId') && body.folderId !== undefined;
    if (hasFolderId && body.folderId !== null && typeof body.folderId !== 'string') {
      return c.json({ error: 'invalid_folder_id' }, 400);
    }

    const outcome = await executeFencedCloudDocWrite<{
      nextName?: string;
      nextExt?: string;
      nextMime?: string;
      nextFolderId: string | null;
    }>(c, storage, {
      docId,
      actorUserId: auth.userId,
      expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
      validateBeforeLease: async (_tx, current, _currentVersion, isOwner) => {
        let nextName: string | undefined;
        let nextExt: string | undefined;
        let nextMime: string | undefined;
        if (typeof body.name === 'string') {
          const normalized = normalizeCloudDocName(body.name, current.ext);
          if (!normalized) return { ok: false, response: c.json({ error: 'invalid_name' }, 400) };
          const meta = getCloudDocMeta(normalized);
          if (!meta) return { ok: false, response: c.json({ error: 'unsupported_document_type' }, 400) };
          if (meta.ext !== current.ext) {
            return {
              ok: false,
              response: c.json({ error: 'unsupported_content_edit', message: 'Cannot change document extension during content edit' }, 400),
            };
          }
          nextName = normalized;
          nextExt = meta.ext;
          nextMime = meta.mimeType;
        }

        let nextFolderId: string | null = null;
        if (hasFolderId) {
          const moveResult = await resolveExistingDocMoveFolder(
            c,
            body.folderId,
            auth.userId,
            current.user_id,
            isOwner,
          );
          if (moveResult instanceof Response) return { ok: false, response: moveResult };
          nextFolderId = moveResult.folderId;
        }

        if (validatedBuilder) {
          if (!(await storage.exists(current.storage_key))) {
            return { ok: false, response: c.json({ error: 'cloud_doc_file_missing' }, 404) };
          }
        } else if (mode === 'append' && !(await storage.exists(current.storage_key))) {
          return { ok: false, response: c.json({ error: 'cloud_doc_file_missing' }, 404) };
        }

        return { ok: true, value: { nextName, nextExt, nextMime, nextFolderId } };
      },
      prepareNextBytes: async (current, currentVersion, validated, leaseToken) => {
        let nextBytes: Buffer;
        if (validatedBuilder) {
          const inputUrl = buildInternalOnlyOfficeDocUrl(c, current, currentVersion, auth.userId, 'docbuilder', leaseToken);
          const effectiveArgument: Record<string, unknown> = {
            ...(validatedBuilder.argument ?? {}),
            ...(body.content !== undefined ? { content: body.content } : {}),
            mode,
            inputUrl,
            _imcodesInputUrl: inputUrl,
          };
          const targetExt = validated.nextExt ?? current.ext;
          try {
            const result = await executeOnlyOfficeDocBuilder({
              env: c.env,
              db: c.env.DB,
              script: validatedBuilder.script,
              argument: effectiveArgument,
              requiredExt: targetExt,
              timeoutMs: validatedBuilder.timeoutMs,
            });
            const extMismatch = validatePersistedOutputExt(c, result.outputName, targetExt);
            if (extMismatch) return { ok: false, response: extMismatch };
            nextBytes = result.bytes;
          } catch (err) {
            if (err instanceof OnlyOfficeServiceError) {
              return { ok: false, response: onlyOfficeErrorResponse(c, err) };
            }
            return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_FAILED }, 502) };
          }
        } else {
          let existingBytes: Buffer = Buffer.alloc(0);
          if (mode === 'append') {
            try {
              existingBytes = await storage.read(current.storage_key);
            } catch {
              return { ok: false, response: c.json({ error: 'cloud_doc_storage_error' }, 500) };
            }
          }
          try {
            nextBytes = await applyCloudDocContentEdit({
              ext: current.ext,
              existingBytes,
              mode,
              content: body.content as string,
            });
          } catch (err) {
            if (err instanceof CloudDocContentError) {
              return { ok: false, response: c.json({ error: err.code, message: err.message }, err.statusCode) };
            }
            return { ok: false, response: c.json({ error: 'unsupported_document_type' }, 400) };
          }
        }
        return {
          ok: true,
          nextBytes,
          name: validated.nextName,
          ext: validated.nextExt,
          mimeType: validated.nextMime,
          folderId: validated.nextFolderId,
          hasFolderId,
        };
      },
    });

    if (!outcome.ok) return outcome.response;
    return c.json({
      ok: true,
      doc: rowToCloudDocItem(outcome.doc),
      role: outcome.role,
      bytesWritten: outcome.bytesWritten,
    });
  });

  // ── Cloud Docs: Run ONLYOFFICE DocBuilder against existing document ─────────
  routes.post('/cloud-docs/:id/docbuilder', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const initialAccess = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!initialAccess.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (initialAccess.role !== 'editor') {
      return c.json({ error: 'forbidden' }, 403);
    }

    let body: {
      script?: unknown;
      argument?: unknown;
      outputType?: unknown;
      outputName?: unknown;
      save?: unknown;
      expectedVersion?: unknown;
      name?: unknown;
      folderId?: unknown;
      timeoutMs?: unknown;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const validated = validateDocBuilderScriptAndArgument(
      c,
      body.script,
      body.argument,
      body.timeoutMs,
    );
    if (validated instanceof Response) return validated;

    const save = body.save === undefined ? true : body.save;
    if (typeof save !== 'boolean') {
      return c.json({ error: 'invalid_save' }, 400);
    }
    if (body.expectedVersion !== undefined && (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 1)) {
      return c.json({ error: 'invalid_expected_version' }, 400);
    }

    let targetOutputExt: string | undefined;
    if (body.outputType !== undefined) {
      if (typeof body.outputType !== 'string' || !body.outputType.trim()) {
        return c.json({ error: 'unsupported_document_type' }, 400);
      }
      const normType = body.outputType.trim().replace(/^\./, '').toLowerCase();
      if (!isDocBuilderOutputType(normType) || (save && !getCloudDocMeta(`.${normType}`))) {
        return c.json({ error: 'unsupported_document_type' }, 400);
      }
      targetOutputExt = `.${normType}`;
    }

    let outputName: string | undefined;
    if (body.outputName !== undefined) {
      if (typeof body.outputName !== 'string' || !body.outputName.trim() || body.outputName.includes('/') || body.outputName.includes('\\')) {
        return c.json({ error: 'invalid_name' }, 400);
      }
      outputName = body.outputName.trim();
    }

    if (body.name !== undefined && typeof body.name !== 'string') {
      return c.json({ error: 'invalid_name' }, 400);
    }
    const hasFolderId = Object.prototype.hasOwnProperty.call(body, 'folderId') && body.folderId !== undefined;
    if (hasFolderId && body.folderId !== null && typeof body.folderId !== 'string') {
      return c.json({ error: 'invalid_folder_id' }, 400);
    }

    if (!save) {
      return lockCloudDocCommit(docId, async () => {
        const liveAccess = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
        if (!liveAccess.allowed) return c.json({ error: 'not_found' }, 404);
        if (liveAccess.role !== 'editor') return c.json({ error: 'forbidden' }, 403);

        const current = liveAccess.doc;
        const currentVersion = parseCloudDocVersion(current.doc_version);
        if (currentVersion === null) {
          return c.json({ error: 'cloud_doc_invalid_version' }, 500);
        }
        if (typeof body.expectedVersion === 'number' && body.expectedVersion !== currentVersion) {
          return c.json({ error: 'version_conflict', currentVersion }, 409);
        }
        if (!(await storage.exists(current.storage_key))) {
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }

        if (outputName && targetOutputExt && getCloudDocExt(outputName) !== targetOutputExt) {
          return c.json(
            {
              error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_OUTPUT_MISMATCH,
              message: `outputName "${outputName}" does not match required extension "${targetOutputExt}"`,
            },
            422,
          );
        }

        const inputUrl = buildInternalOnlyOfficeDocUrl(c, current, currentVersion, auth.userId, 'docbuilder');
        const effectiveArgument: Record<string, unknown> = {
          ...(validated.argument ?? {}),
          inputUrl,
          _imcodesInputUrl: inputUrl,
        };

        try {
          const result = await executeOnlyOfficeDocBuilder({
            env: c.env,
            db: c.env.DB,
            script: validated.script,
            argument: effectiveArgument,
            outputName,
            requiredExt: targetOutputExt,
            timeoutMs: validated.timeoutMs,
          });
          return c.json({
            doc: rowToCloudDocItem(current),
            bytesBase64: result.bytes.toString('base64'),
            outputName: result.outputName,
            mimeType: result.mimeType,
            bytesWritten: result.bytes.length,
            ...(result.onlyofficeUrls ? { onlyofficeUrls: result.onlyofficeUrls } : {}),
          });
        } catch (err) {
          if (err instanceof OnlyOfficeServiceError) {
            return onlyOfficeErrorResponse(c, err);
          }
          return c.json({ error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_FAILED }, 502);
        }
      });
    }

    const saveOutcome = await executeFencedCloudDocWrite<
      {
        nextName?: string;
        nextExt?: string;
        nextMime?: string;
        nextFolderId: string | null;
      },
      { onlyofficeUrls?: Record<string, string> }
    >(c, storage, {
      docId,
      actorUserId: auth.userId,
      expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
      validateBeforeLease: async (_tx, current, _currentVersion, isOwner) => {
        if (!(await storage.exists(current.storage_key))) {
          return { ok: false, response: c.json({ error: 'cloud_doc_file_missing' }, 404) };
        }
        let nextName: string | undefined;
        let nextExt: string | undefined;
        let nextMime: string | undefined;
        let nextFolderId: string | null = null;
        const effectiveExt = targetOutputExt ?? current.ext;

        if (typeof body.name === 'string') {
          if (body.name.includes('/') || body.name.includes('\\')) {
            return { ok: false, response: c.json({ error: 'invalid_name' }, 400) };
          }
          const normalized = normalizeCloudDocName(body.name, effectiveExt);
          if (!normalized) return { ok: false, response: c.json({ error: 'invalid_name' }, 400) };
          const meta = getCloudDocMeta(normalized);
          if (!meta) return { ok: false, response: c.json({ error: 'unsupported_document_type' }, 400) };
          nextName = normalized;
          nextExt = meta.ext;
          nextMime = meta.mimeType;
        } else if (targetOutputExt && targetOutputExt !== current.ext) {
          const meta = getCloudDocMeta(targetOutputExt);
          if (!meta) return { ok: false, response: c.json({ error: 'unsupported_document_type' }, 400) };
          const stem = current.name.endsWith(current.ext)
            ? current.name.slice(0, -current.ext.length)
            : current.name;
          const renamed = normalizeCloudDocName(`${stem || 'Untitled'}${targetOutputExt}`, targetOutputExt);
          if (!renamed) return { ok: false, response: c.json({ error: 'invalid_name' }, 400) };
          nextName = renamed;
          nextExt = meta.ext;
          nextMime = meta.mimeType;
        }

        if (hasFolderId) {
          const moveResult = await resolveExistingDocMoveFolder(
            c,
            body.folderId,
            auth.userId,
            current.user_id,
            isOwner,
          );
          if (moveResult instanceof Response) return { ok: false, response: moveResult };
          nextFolderId = moveResult.folderId;
        }

        const persistedExt = nextExt ?? current.ext;
        if (outputName && persistedExt && getCloudDocExt(outputName) !== persistedExt) {
          return {
            ok: false,
            response: c.json(
              {
                error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_OUTPUT_MISMATCH,
                message: `outputName "${outputName}" does not match required extension "${persistedExt}"`,
              },
              422,
            ),
          };
        }

        return { ok: true, value: { nextName, nextExt, nextMime, nextFolderId } };
      },
      prepareNextBytes: async (current, currentVersion, txValidated, leaseToken) => {
        const persistedExt = txValidated.nextExt ?? current.ext;
        const inputUrl = buildInternalOnlyOfficeDocUrl(c, current, currentVersion, auth.userId, 'docbuilder', leaseToken);
        const effectiveArgument: Record<string, unknown> = {
          ...(validated.argument ?? {}),
          inputUrl,
          _imcodesInputUrl: inputUrl,
        };

        try {
          const result = await executeOnlyOfficeDocBuilder({
            env: c.env,
            db: c.env.DB,
            script: validated.script,
            argument: effectiveArgument,
            outputName,
            requiredExt: persistedExt,
            timeoutMs: validated.timeoutMs,
          });
          const saveExtMismatch = validatePersistedOutputExt(c, result.outputName, persistedExt);
          if (saveExtMismatch) return { ok: false, response: saveExtMismatch };
          return {
            ok: true,
            nextBytes: result.bytes,
            name: txValidated.nextName,
            ext: txValidated.nextExt,
            mimeType: txValidated.nextMime,
            folderId: txValidated.nextFolderId,
            hasFolderId,
            extra: { onlyofficeUrls: result.onlyofficeUrls },
          };
        } catch (err) {
          if (err instanceof OnlyOfficeServiceError) {
            return { ok: false, response: onlyOfficeErrorResponse(c, err) };
          }
          return { ok: false, response: c.json({ error: CLOUD_DOC_ERROR_CODES.DOCBUILDER_FAILED }, 502) };
        }
      },
    });

    if (!saveOutcome.ok) return saveOutcome.response;
    return c.json({
      doc: rowToCloudDocItem(saveOutcome.doc),
      role: saveOutcome.role,
      bytesWritten: saveOutcome.bytesWritten,
      ...(saveOutcome.extra?.onlyofficeUrls ? { onlyofficeUrls: saveOutcome.extra.onlyofficeUrls } : {}),
    });
  });

  // ── Cloud Docs: Convert document via ONLYOFFICE Converter ─────────────────
  routes.post('/cloud-docs/:id/convert', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!access.allowDownload && access.role !== 'editor') {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.DOWNLOAD_FORBIDDEN }, 403);
    }

    let body: {
      targetType?: unknown;
      saveAsNew?: unknown;
      name?: unknown;
      folderId?: unknown;
      timeoutMs?: unknown;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    if (typeof body.targetType !== 'string' || !body.targetType.trim()) {
      return c.json({ error: 'unsupported_document_type' }, 400);
    }
    const targetType = body.targetType.trim().replace(/^\./, '').toLowerCase();
    if (!isConvertTargetType(targetType)) {
      return c.json({ error: 'unsupported_document_type' }, 400);
    }

    if (body.saveAsNew !== undefined && typeof body.saveAsNew !== 'boolean') {
      return c.json({ error: 'invalid_save_as_new' }, 400);
    }
    const saveAsNew = body.saveAsNew === true;
    if (saveAsNew && !getCloudDocMeta(`.${targetType}`)) {
      return c.json({ error: 'unsupported_document_type' }, 400);
    }

    const timeout = validateTimeoutMs(body.timeoutMs, CLOUD_DOC_CONVERT_MAX_TIMEOUT_MS);
    if (!timeout.ok) {
      return c.json({ error: timeout.error }, 400);
    }

    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.includes('/') || body.name.includes('\\')) {
        return c.json({ error: 'invalid_name' }, 400);
      }
      if (saveAsNew && !normalizeCloudDocName(body.name, `.${targetType}`)) {
        return c.json({ error: 'invalid_name' }, 400);
      }
    }

    let folderTarget: { folderId: string | null; docOwnerUserId: string } | null = null;
    if (saveAsNew) {
      const folderResult = await resolveTargetFolderOwner(c, body.folderId, auth.userId);
      if (folderResult instanceof Response) return folderResult;
      folderTarget = folderResult;
    }

    const current = access.doc;
    if (!(await storage.exists(current.storage_key))) {
      return c.json({ error: 'cloud_doc_file_missing' }, 404);
    }

    const currentVersion = parseCloudDocVersion(current.doc_version);
    if (currentVersion === null) {
      return c.json({ error: 'cloud_doc_invalid_version' }, 500);
    }

    const engine = resolveOfficeEngine(c.env);
    let converted: Awaited<ReturnType<typeof convertViaOnlyOfficeConverter>>;
    try {
      if (engine === 'collabora') {
        if (!saveAsNew && !access.allowDownload) {
          return c.json({ error: CLOUD_DOC_ERROR_CODES.DOWNLOAD_FORBIDDEN }, 403);
        }
        let sourceBytes: Buffer;
        try {
          sourceBytes = await storage.read(current.storage_key);
        } catch {
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }
        converted = await convertViaCollabora({
          env: c.env,
          bytes: sourceBytes,
          sourceFilename: current.name,
          targetType,
          timeoutMs: timeout.value,
        });
      } else if (engine === 'onlyoffice') {
        const fileUrl = buildInternalOnlyOfficeDocUrl(c, current, currentVersion, auth.userId, 'converter');
        const sourceFileType = current.ext.replace(/^\./, '').toLowerCase();
        const convertKey = `${computeCloudDocDocumentKey(current.id, currentVersion)}_${randomHex(4)}`;
        converted = await convertViaOnlyOfficeConverter({
          env: c.env,
          fileUrl,
          filetype: sourceFileType,
          outputtype: targetType,
          title: current.name,
          key: convertKey,
          timeoutMs: timeout.value,
        });
      } else {
        return c.json({ error: CLOUD_DOC_ERROR_CODES.ONLYOFFICE_DISABLED }, 503);
      }
    } catch (err) {
      if (err instanceof OnlyOfficeServiceError) {
        return onlyOfficeErrorResponse(c, err);
      }
      return c.json({ error: CLOUD_DOC_ERROR_CODES.CONVERTER_FAILED }, 502);
    }

    const stem = current.name.endsWith(current.ext)
      ? current.name.slice(0, -current.ext.length)
      : current.name;

    if (saveAsNew && folderTarget) {
      const rawName = (typeof body.name === 'string' && body.name.trim()) || `${stem || 'Untitled'}.${converted.fileType}`;
      const safeName = normalizeCloudDocName(rawName, `.${converted.fileType}`);
      if (!safeName) return c.json({ error: 'invalid_name' }, 400);
      const meta = getCloudDocMeta(safeName);
      if (!meta) return c.json({ error: 'unsupported_document_type' }, 400);

      const persisted = await persistNewCloudDoc(c, storage, {
        userId: folderTarget.docOwnerUserId,
        folderId: folderTarget.folderId,
        name: safeName,
        ext: meta.ext,
        mimeType: meta.mimeType,
        bytes: converted.bytes,
        hub,
      });
      if (persisted instanceof Response) return persisted;
      return c.json({ doc: rowToCloudDocItem(persisted.row), bytesWritten: persisted.bytesWritten }, 201);
    }

    const fileName =
      typeof body.name === 'string' && body.name.trim()
        ? path.posix.basename(body.name.trim())
        : `${stem || 'Untitled'}.${converted.fileType}`;

    return c.json({
      fileName,
      mimeType: converted.mimeType,
      bytesWritten: converted.bytes.length,
      bytesBase64: converted.bytes.toString('base64'),
    });
  });

  // ── Cloud Docs: In-place raw binary file update (multipart/form-data) ───────
  routes.put('/cloud-docs/:id/file', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const initialAccess = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!initialAccess.allowed) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (initialAccess.role !== 'editor') {
      return c.json({ error: 'forbidden' }, 403);
    }

    const form = await parseBoundedMultipartForm(c);
    if (form instanceof Response) return form;

    const fileEntry = form.get('file');
    if (!fileEntry || typeof fileEntry === 'string' || typeof (fileEntry as Blob).arrayBuffer !== 'function') {
      return c.json({ error: 'missing_file' }, 400);
    }
    const uploadedFile = fileEntry as File;
    if (uploadedFile.size > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
      return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
    }

    let expectedVersion: number | undefined;
    const rawExpectedVersion = form.get('expectedVersion');
    if (rawExpectedVersion !== null) {
      if (typeof rawExpectedVersion !== 'string') {
        return c.json({ error: 'invalid_expected_version' }, 400);
      }
      const trimmed = rawExpectedVersion.trim();
      if (trimmed.length > 0) {
        if (!/^\d+$/.test(trimmed)) {
          return c.json({ error: 'invalid_expected_version' }, 400);
        }
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          return c.json({ error: 'invalid_expected_version' }, 400);
        }
        expectedVersion = parsed;
      }
    }

    const rawName = form.get('name');
    if (rawName !== null && typeof rawName !== 'string') {
      return c.json({ error: 'invalid_name' }, 400);
    }
    let nextName: string | undefined;
    let nextExt: string | undefined;
    let nextMime: string | undefined;
    if (typeof rawName === 'string' && rawName.trim()) {
      if (rawName.includes('/') || rawName.includes('\\')) {
        return c.json({ error: 'invalid_name' }, 400);
      }
      const normalized = normalizeCloudDocName(rawName.trim());
      if (!normalized) {
        return c.json({ error: 'unsupported_document_type' }, 400);
      }
      const meta = getCloudDocMeta(normalized);
      if (!meta) {
        return c.json({ error: 'unsupported_document_type' }, 400);
      }
      nextName = normalized;
      nextExt = meta.ext;
      nextMime = meta.mimeType;
    }

    const hasFolderId = form.has('folderId');
    const rawFolderId = hasFolderId ? form.get('folderId') : undefined;
    if (hasFolderId && rawFolderId !== null && typeof rawFolderId !== 'string') {
      return c.json({ error: 'invalid_folder_id' }, 400);
    }

    const arrayBuf = await uploadedFile.arrayBuffer();
    const bytes = Buffer.from(arrayBuf);
    if (bytes.length > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
      return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
    }

    const fileOutcome = await executeFencedCloudDocWrite<{ nextFolderId: string | null }>(
      c,
      storage,
      {
        docId,
        actorUserId: auth.userId,
        expectedVersion,
        validateBeforeLease: async (_tx, current, _currentVersion, isOwner) => {
          let nextFolderId: string | null = null;
          if (hasFolderId) {
            const moveResult = await resolveExistingDocMoveFolder(
              c,
              rawFolderId,
              auth.userId,
              current.user_id,
              isOwner,
            );
            if (moveResult instanceof Response) return { ok: false, response: moveResult };
            nextFolderId = moveResult.folderId;
          }
          return { ok: true, value: { nextFolderId } };
        },
        prepareNextBytes: async (_current, _currentVersion, validated) => ({
          ok: true,
          nextBytes: bytes,
          name: nextName,
          ext: nextExt,
          mimeType: nextMime,
          folderId: validated.nextFolderId,
          hasFolderId,
        }),
      },
    );

    if (!fileOutcome.ok) return fileOutcome.response;
    return c.json({
      ok: true,
      doc: rowToCloudDocItem(fileOutcome.doc),
      role: fileOutcome.role,
      bytesWritten: fileOutcome.bytesWritten,
    });
  });

  // ── Cloud Docs: Rename / Move / AI Index Metadata ───────────────────────────
  routes.patch('/cloud-docs/:id', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');

    let body: { name?: unknown; folderId?: unknown; expectedVersion?: unknown; aiIndexMode?: unknown; aiSummary?: unknown };
    try {
      body = (await c.req.json()) as { name?: unknown; folderId?: unknown; expectedVersion?: unknown; aiIndexMode?: unknown; aiSummary?: unknown };
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    if (body.expectedVersion !== undefined && (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 1)) {
      return c.json({ error: 'invalid_expected_version' }, 400);
    }
    if (body.name !== undefined && typeof body.name !== 'string') {
      return c.json({ error: 'invalid_name' }, 400);
    }
    let nextAiIndexMode: CloudDocAiIndexMode | undefined;
    if (body.aiIndexMode !== undefined) {
      if (!isCloudDocAiIndexMode(body.aiIndexMode)) {
        return c.json({ error: 'invalid_ai_index_mode' }, 400);
      }
      nextAiIndexMode = body.aiIndexMode;
    }
    let nextAiSummary: string | undefined;
    if (body.aiSummary !== undefined) {
      if (typeof body.aiSummary !== 'string') {
        return c.json({ error: 'invalid_ai_summary' }, 400);
      }
      nextAiSummary = sanitizeCloudDocAiSummary(body.aiSummary);
    }
    const hasFolderId = Object.prototype.hasOwnProperty.call(body, 'folderId') && body.folderId !== undefined;
    if (hasFolderId && body.folderId !== null && typeof body.folderId !== 'string') {
      return c.json({ error: 'invalid_folder_id' }, 400);
    }

    return lockCloudDocCommit(docId, async () => {
      const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
      if (!access.allowed) {
        return c.json({ error: 'not_found' }, 404);
      }
      if (access.role !== 'editor') {
        return c.json({ error: 'forbidden' }, 403);
      }
      const existing = access.doc;
      const currentVersion = parseCloudDocVersion(existing.doc_version);
      if (currentVersion === null) {
        return c.json({ error: 'cloud_doc_invalid_version' }, 500);
      }
      if (typeof body.expectedVersion === 'number' && body.expectedVersion !== currentVersion) {
        return c.json({ error: 'version_conflict', currentVersion }, 409);
      }

      let nextName: string | undefined;
      let nextExt: string | undefined;
      let nextMime: string | undefined;
      if (typeof body.name === 'string') {
        const normalized = normalizeCloudDocName(body.name, existing.ext);
        if (!normalized) return c.json({ error: 'invalid_name' }, 400);
        const meta = getCloudDocMeta(normalized);
        if (!meta) return c.json({ error: 'unsupported_document_type' }, 400);
        nextName = normalized;
        nextExt = meta.ext;
        nextMime = meta.mimeType;
      }

      let nextFolderId: string | null = null;
      let targetOwnerUserId = existing.user_id;
      if (hasFolderId) {
        const moveResult = await resolveExistingDocMoveFolder(
          c,
          body.folderId,
          auth.userId,
          existing.user_id,
          access.isOwner,
          { allowCrossOwner: true },
        );
        if (moveResult instanceof Response) return moveResult;
        nextFolderId = moveResult.folderId;
        targetOwnerUserId = moveResult.targetOwnerUserId;
      }

      const isCrossOwnerMove = hasFolderId && nextFolderId !== null && targetOwnerUserId !== existing.user_id;
      let updated: CloudDocRow | null = null;
      if (!isCrossOwnerMove) {
        updated = await updateCloudDocMetadata(c.env.DB, {
          userId: existing.user_id,
          docId,
          expectedVersion: currentVersion,
          name: nextName,
          ext: nextExt,
          mimeType: nextMime,
          folderId: nextFolderId,
          hasFolderId,
          ...(nextAiIndexMode !== undefined ? { aiIndexMode: nextAiIndexMode } : {}),
          ...(nextAiSummary !== undefined ? { aiSummary: nextAiSummary } : {}),
        });
        if (!updated) return c.json({ error: 'version_conflict', currentVersion }, 409);
      } else {
        const plugin = getLoadedEnterpriseServerPlugin();
        try {
          const txResult = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
            await assertEnterpriseSchemaGuardInTx(tx, plugin);

            const lockedDoc = await getCloudDocByIdForUpdate(tx, docId);
            if (!lockedDoc) throw new CloudDocShareRouteAbortError(404, 'not_found');

            const liveAccess = await resolveCloudDocAccess(tx, docId, auth.userId);
            if (!liveAccess.allowed) throw new CloudDocShareRouteAbortError(404, 'not_found');
            if (!liveAccess.isOwner) throw new CloudDocShareRouteAbortError(403, 'forbidden');

            const liveVersion = parseCloudDocVersion(liveAccess.doc.doc_version);
            if (liveVersion === null) {
              return { status: 'invalid_version' as const };
            }
            if (liveVersion !== currentVersion) {
              return { status: 'conflict' as const, currentVersion: liveVersion };
            }

            const liveFolderAccess = await resolveCloudDocFolderAccess(tx, nextFolderId!, auth.userId);
            if (!liveFolderAccess.allowed) throw new CloudDocShareRouteAbortError(404, 'folder_not_found');
            if (liveFolderAccess.role !== 'editor') throw new CloudDocShareRouteAbortError(403, 'forbidden');

            const liveTargetOwnerId = liveFolderAccess.folder.user_id;
            const nextOwnerUserId = liveTargetOwnerId !== liveAccess.doc.user_id ? liveTargetOwnerId : undefined;
            let selfSharesToRevoke: CloudDocShareRecord[] = [];
            if (nextOwnerUserId !== undefined) {
              const targetOwner = await tx.queryOne<{ id: string; status: string }>(
                'SELECT id, status FROM users WHERE id = $1',
                [nextOwnerUserId],
              );
              if (!targetOwner) throw new CloudDocShareRouteAbortError(404, 'folder_not_found');
              if (targetOwner.status && targetOwner.status !== 'active') {
                throw new CloudDocShareRouteAbortError(403, 'forbidden');
              }
              if (plugin?.authorizeCloudDocShareInTx) {
                const decision = await plugin.authorizeCloudDocShareInTx(tx, {
                  actorUserId: auth.userId,
                  shareMode: 'user',
                  targetTeamId: null,
                  targetUserId: nextOwnerUserId,
                });
                if (!decision.allowed) {
                  throw new CloudDocShareRouteAbortError(decision.status, decision.error);
                }
              }

              // Validate all retained direct doc shares against the target owner's eligibility and enterprise policy atomically.
              const activeDirectShares = await listCloudDocSharesForTarget(tx, 'doc', docId);
              let cachedTargetOwnerTeams: CloudDocTeamOption[] | null = null;
              for (const directShare of activeDirectShares) {
                if (directShare.shareMode === 'team') {
                  if (!directShare.targetTeamId) {
                    throw new CloudDocShareRouteAbortError(403, 'forbidden');
                  }
                  if (!cachedTargetOwnerTeams) {
                    cachedTargetOwnerTeams = await listShareableTeams(tx, nextOwnerUserId);
                  }
                  if (!cachedTargetOwnerTeams.some((team) => team.id === directShare.targetTeamId)) {
                    throw new CloudDocShareRouteAbortError(403, 'forbidden');
                  }
                  if (plugin?.authorizeCloudDocShareInTx) {
                    const shareDecision = await plugin.authorizeCloudDocShareInTx(tx, {
                      actorUserId: nextOwnerUserId,
                      shareMode: 'team',
                      targetTeamId: directShare.targetTeamId,
                      targetUserId: null,
                    });
                    if (!shareDecision.allowed) {
                      throw new CloudDocShareRouteAbortError(shareDecision.status, shareDecision.error);
                    }
                  }
                } else {
                  if (!directShare.targetUserId) {
                    throw new CloudDocShareRouteAbortError(403, 'forbidden');
                  }
                  if (directShare.targetUserId === nextOwnerUserId) {
                    selfSharesToRevoke.push(directShare);
                    continue;
                  }
                  const recipient = await tx.queryOne<{ id: string; status: string }>(
                    'SELECT id, status FROM users WHERE id = $1',
                    [directShare.targetUserId],
                  );
                  if (!recipient || (recipient.status && recipient.status !== 'active')) {
                    throw new CloudDocShareRouteAbortError(403, 'forbidden');
                  }
                  if (plugin?.authorizeCloudDocShareInTx) {
                    const shareDecision = await plugin.authorizeCloudDocShareInTx(tx, {
                      actorUserId: nextOwnerUserId,
                      shareMode: 'user',
                      targetTeamId: null,
                      targetUserId: directShare.targetUserId,
                    });
                    if (!shareDecision.allowed) {
                      throw new CloudDocShareRouteAbortError(shareDecision.status, shareDecision.error);
                    }
                  }
                }
              }
            }

            const row = await updateCloudDocMetadata(tx, {
              userId: liveAccess.doc.user_id,
              nextOwnerUserId,
              docId,
              expectedVersion: currentVersion,
              name: nextName,
              ext: nextExt,
              mimeType: nextMime,
              folderId: nextFolderId,
              hasFolderId,
              ...(nextAiIndexMode !== undefined ? { aiIndexMode: nextAiIndexMode } : {}),
              ...(nextAiSummary !== undefined ? { aiSummary: nextAiSummary } : {}),
            });
            if (!row) {
              return { status: 'conflict' as const, currentVersion: liveVersion };
            }
            if (nextOwnerUserId !== undefined && selfSharesToRevoke.length > 0) {
              for (const selfShare of selfSharesToRevoke) {
                const revokedSelf = await revokeCloudDocShare(tx, {
                  shareId: selfShare.id,
                  ownerUserId: nextOwnerUserId,
                });
                if (revokedSelf && plugin?.onCloudDocShareChangedInTx) {
                  await plugin.onCloudDocShareChangedInTx(tx, {
                    changeKind: 'revoke',
                    actorUserId: auth.userId,
                    targetKind: 'doc',
                    targetId: docId,
                    shareId: selfShare.id,
                    shareMode: selfShare.shareMode,
                    targetTeamId: selfShare.targetTeamId,
                    targetUserId: selfShare.targetUserId,
                    previousRole: selfShare.role,
                    newRole: null,
                    previousAllowDownload: Boolean(selfShare.allowDownload),
                    newAllowDownload: null,
                  });
                }
              }
            }
            return { status: 'ok' as const, row };
          });
          if (txResult.status === 'invalid_version') {
            return c.json({ error: 'cloud_doc_invalid_version' }, 500);
          }
          if (txResult.status === 'conflict') {
            return c.json({ error: 'version_conflict', currentVersion: txResult.currentVersion }, 409);
          }
          updated = txResult.row;
        } catch (err) {
          const handled = toShareTxErrorResponse(c, err);
          if (handled) return handled;
          throw err;
        }
      }

      await invalidateSkillDocsForMutation(c.env.DB, hub, {
        ownerUserId: updated.user_id,
        actorUserId: auth.userId,
        docIds: [docId],
        folderIds: [existing.folder_id, nextFolderId].filter((id): id is string => Boolean(id)),
        extraUserIds: existing.user_id !== updated.user_id ? [existing.user_id] : undefined,
      });
      return c.json({ doc: rowToCloudDocItem(updated) });
    });
  });

  // ── Cloud Docs: On-demand AI summary generation (folder & single doc) ───────
  const handleGenerateFolderSummaries = async (
    c: RouteContext,
    folderId: string | null,
    cursor?: string | null,
  ): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    if (folderId !== null) {
      const ownedFolder = await getCloudDocFolderById(c.env.DB, auth.userId, folderId);
      if (!ownedFolder) {
        return c.json({ error: 'folder_not_found' }, 404);
      }
    }

    const plan = await listCloudDocSummaryBatchPlan(c.env.DB, {
      userId: auth.userId,
      folderId,
      cursor,
      limit: CLOUD_DOC_SUMMARY_BATCH_MAX_DOCS,
    });

    const batchDocs = plan.candidates;
    const outcomes = await runWithBoundedConcurrency(
      batchDocs,
      CLOUD_DOC_SUMMARY_BATCH_CONCURRENCY,
      async (doc) => ({
        docId: doc.id,
        result: await generateCloudDocSummaryOnDemand({
          db: c.env.DB,
          storage,
          doc,
          jwtSigningKey: c.env.JWT_SIGNING_KEY,
        }),
      }),
    );

    let skippedUnchanged = plan.skippedUnchanged;
    let completed = 0;
    let queued = 0;
    let skippedEmpty = 0;
    let failed = 0;
    let unavailable = 0;
    const updatedDocs: CloudDocFolderGenerateSummariesResponse['updatedDocs'] = [];
    const queuedDocIds: string[] = [];

    for (const { docId, result: res } of outcomes) {
      if (res.outcome === 'completed') {
        completed += 1;
        updatedDocs.push(res.doc);
      } else if (res.outcome === 'queued') {
        queued += 1;
        queuedDocIds.push(docId);
      } else if (res.outcome === 'skipped_unchanged') {
        skippedUnchanged += 1;
      } else if (res.outcome === 'skipped_empty') {
        skippedEmpty += 1;
      } else if (res.outcome === 'unavailable') {
        unavailable += 1;
      } else {
        failed += 1;
      }
    }

    if (batchDocs.length > 0 && unavailable === batchDocs.length) {
      return c.json({
        error: 'compression_model_unavailable',
        total: plan.total,
        skippedUnchanged,
        skippedEmpty,
        unavailable,
      }, 409);
    }

    const payload: CloudDocFolderGenerateSummariesResponse = {
      total: plan.total,
      completed,
      queued,
      skippedUnchanged,
      skippedEmpty,
      failed,
      unavailable,
      truncated: plan.truncated,
      nextCursor: plan.nextCursor,
      queuedDocIds,
      updatedDocs,
    };
    return c.json(payload);
  };

  routes.post(`/cloud-docs${CLOUD_DOCS_FOLDER_GENERATE_SUMMARIES_SUBPATH}`, async (c): Promise<Response> => {
    let rawBody: { folderId?: unknown; cursor?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        rawBody = JSON.parse(text) as { folderId?: unknown; cursor?: unknown };
      }
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    if (rawBody.folderId !== undefined && rawBody.folderId !== null && typeof rawBody.folderId !== 'string') {
      return c.json({ error: 'invalid_folder_id' }, 400);
    }
    if (rawBody.cursor !== undefined && rawBody.cursor !== null && typeof rawBody.cursor !== 'string') {
      return c.json({ error: 'invalid_cursor' }, 400);
    }
    const folderId = typeof rawBody.folderId === 'string' && rawBody.folderId.trim()
      ? rawBody.folderId.trim()
      : null;
    const cursor = typeof rawBody.cursor === 'string' && rawBody.cursor.trim()
      ? rawBody.cursor.trim()
      : null;
    return handleGenerateFolderSummaries(c, folderId, cursor);
  });

  routes.post(`/cloud-docs/folders/:id${CLOUD_DOCS_FOLDER_GENERATE_SUMMARIES_SUBPATH}`, async (c): Promise<Response> => {
    const rawId = (c.req.param('id') ?? '').trim();
    if (!rawId) {
      return c.json({ error: 'invalid_folder_id' }, 400);
    }
    let rawBody: { cursor?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        rawBody = JSON.parse(text) as { cursor?: unknown };
      }
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    if (rawBody.cursor !== undefined && rawBody.cursor !== null && typeof rawBody.cursor !== 'string') {
      return c.json({ error: 'invalid_cursor' }, 400);
    }
    const cursor = typeof rawBody.cursor === 'string' && rawBody.cursor.trim()
      ? rawBody.cursor.trim()
      : null;
    return handleGenerateFolderSummaries(c, rawId === 'root' ? null : rawId, cursor);
  });

  routes.post(`/cloud-docs/:id${CLOUD_DOCS_GENERATE_SUMMARY_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = (c.req.param('id') ?? '').trim();
    if (!docId) {
      return c.json({ error: 'not_found' }, 404);
    }

    const ownedDoc = await getCloudDocById(c.env.DB, docId, auth.userId);
    if (!ownedDoc) {
      return c.json({ error: 'not_found' }, 404);
    }

    const result = await generateCloudDocSummaryOnDemand({
      db: c.env.DB,
      storage,
      doc: ownedDoc,
      jwtSigningKey: c.env.JWT_SIGNING_KEY,
    });
    if (result.outcome === 'unavailable') {
      return c.json({ error: 'compression_model_unavailable' }, 409);
    }
    if (result.outcome === 'queue_full') {
      return c.json({ error: 'summary_queue_full' }, 429);
    }
    if (result.outcome === 'failed') {
      return c.json({ error: 'summary_generation_failed' }, 500);
    }
    const responseBody: CloudDocGenerateSummaryResponse = {
      status: result.outcome,
      ...(result.outcome === 'completed' || result.outcome === 'skipped_unchanged'
        ? { doc: result.doc }
        : {}),
    };
    return c.json(responseBody);
  });

  // ── Cloud Docs: Async auto-summary execution lease, heartbeat & writeback ──
  const resolveAutoSummaryDaemonDocRequest = async (
    c: RouteContext,
    docId: string,
  ): Promise<
    | { ok: true; userId: string; shaStr: string; body: Record<string, unknown>; verifiedSummaryClaims: Record<string, unknown> | null }
    | { ok: false; response: Response }
  > => {
    const authRes = await resolveRegularUserAuthWithReason(c);
    let userId: string | null = authRes.ok ? authRes.auth.userId : null;
    let body: Record<string, unknown> | null = null;
    let verifiedSummaryClaims: Record<string, unknown> | null = null;

    if (!userId) {
      // Explicit invalid machine authority, controlled nodes, or non-shared auth failures MUST fail closed.
      // ONLY absent turn authority on a shared/contributed FULL host may exercise a scoped background summaryToken
      // bound to (docId, owner userId, selected serverId, contentSha256).
      const hasExplicitAuthorityHeader = Boolean(c.req.header(SHARED_MACHINE_AUTHORITY_HEADER)?.trim());
      if (
        authRes.ok
        || authRes.reason !== 'shared_host_daemon_authority_required'
        || hasExplicitAuthorityHeader
      ) {
        return { ok: false, response: (authRes as Extract<RegularUserAuthResolution, { ok: false }>).response };
      }
      const outcome = await resolveAuthOutcome(c);
      const serverIdHdr = c.req.header(SERVER_ID_HEADER)?.trim();
      if (
        !outcome.auth
        || outcome.auth.nodeRole !== NODE_ROLE.FULL
        || !outcome.auth.serverId
        || serverIdHdr !== outcome.auth.serverId
        || !c.env.JWT_SIGNING_KEY
      ) {
        return { ok: false, response: authRes.response };
      }
      body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
      const tokenStr = typeof body?.summaryToken === 'string' ? body.summaryToken.trim() : '';
      const shaStr = typeof body?.contentSha256 === 'string' ? body.contentSha256.trim() : '';
      if (tokenStr && shaStr) {
        const claims = verifyJwt(tokenStr, c.env.JWT_SIGNING_KEY) as Record<string, unknown> | null;
        if (
          claims
          && claims.scope === 'cloud_doc_auto_summary'
          && claims.docId === docId
          && claims.sub === outcome.auth.userId
          && claims.serverId === outcome.auth.serverId
          && claims.contentSha256 === shaStr
        ) {
          userId = outcome.auth.userId;
          verifiedSummaryClaims = claims;
        }
      }
      if (!userId) {
        return { ok: false, response: authRes.response };
      }
    }

    const access = await resolveCloudDocAccess(c.env.DB, docId, userId);
    if (!access.allowed) {
      return { ok: false, response: c.json({ error: 'not_found' }, 404) };
    }
    if (!access.isOwner) {
      return { ok: false, response: c.json({ error: 'forbidden' }, 403) };
    }

    if (body === null) {
      body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    }
    if (!body || typeof body.contentSha256 !== 'string' || !body.contentSha256.trim()) {
      return { ok: false, response: c.json({ error: 'invalid_body' }, 400) };
    }
    const shaStr = body.contentSha256.trim();
    if (!verifiedSummaryClaims && c.env.JWT_SIGNING_KEY) {
      const tokenStr = typeof body.summaryToken === 'string' ? body.summaryToken.trim() : '';
      if (tokenStr) {
        const claims = verifyJwt(tokenStr, c.env.JWT_SIGNING_KEY) as Record<string, unknown> | null;
        if (
          !claims
          || claims.scope !== 'cloud_doc_auto_summary'
          || claims.docId !== docId
          || claims.sub !== userId
          || claims.contentSha256 !== shaStr
        ) {
          return { ok: false, response: c.json({ error: 'forbidden' }, 403) };
        }
        verifiedSummaryClaims = claims;
      }
    }
    return { ok: true, userId, shaStr, body, verifiedSummaryClaims };
  };

  routes.post(CLOUD_DOCS_AUTO_SUMMARY_HEARTBEAT_PATH, async (c): Promise<Response> => {
    const outcome = await resolveAuthOutcome(c);
    const serverIdHdr = c.req.header(SERVER_ID_HEADER)?.trim();
    if (
      !outcome.auth
      || outcome.auth.nodeRole !== NODE_ROLE.FULL
      || !outcome.auth.serverId
      || serverIdHdr !== outcome.auth.serverId
      || !c.env.JWT_SIGNING_KEY
    ) {
      return authFailureResponse(c, outcome);
    }
    const body = await c.req.json().catch(() => null) as { items?: unknown } | null;
    if (!body || !Array.isArray(body.items) || body.items.length > 200) {
      return c.json({ error: 'invalid_body' }, 400);
    }
    const now = Date.now();
    const results: Array<{ docId: string; contentSha256: string; alive: boolean; key?: string }> = [];
    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      const docId = typeof item.docId === 'string' ? item.docId.trim() : '';
      const shaStr = typeof item.contentSha256 === 'string' ? item.contentSha256.trim() : '';
      const tokenStr = typeof item.summaryToken === 'string' ? item.summaryToken.trim() : '';
      const keyStr = typeof item.key === 'string' && item.key.trim() ? item.key.trim() : undefined;
      if (!docId || !shaStr || !tokenStr) continue;
      const claims = verifyJwt(tokenStr, c.env.JWT_SIGNING_KEY) as Record<string, unknown> | null;
      const claimToken = typeof claims?.claimToken === 'string' ? claims.claimToken.trim() : '';
      if (
        !claims
        || claims.scope !== 'cloud_doc_auto_summary'
        || claims.docId !== docId
        || claims.sub !== outcome.auth.userId
        || claims.serverId !== outcome.auth.serverId
        || claims.contentSha256 !== shaStr
        || !claimToken
      ) {
        results.push({ docId, contentSha256: shaStr, alive: false, ...(keyStr ? { key: keyStr } : {}) });
        continue;
      }
      const alive = await refreshCloudDocAutoSummaryDispatchClaim(c.env.DB, {
        docId,
        userId: outcome.auth.userId,
        contentSha256: shaStr,
        claimToken,
        now,
        allowManualOverride: claims.overrideManual === true,
      });
      results.push({ docId, contentSha256: shaStr, alive, ...(keyStr ? { key: keyStr } : {}) });
    }
    return c.json({ ok: true, results });
  });

  const commitAutoSummaryWriteback = async (
    c: RouteContext,
    docId: string,
    resolved: {
      userId: string;
      shaStr: string;
      body: Record<string, unknown>;
      verifiedSummaryClaims: Record<string, unknown> | null;
    },
    options?: { requireClaimToken?: boolean },
  ): Promise<Response> => {
    const { userId, shaStr, body, verifiedSummaryClaims } = resolved;
    if (typeof body.aiSummary !== 'string' || body.aiSummary.length > 2_000) {
      return c.json({ error: 'invalid_body' }, 400);
    }
    const sanitized = sanitizeCloudDocAutoAiSummary(body.aiSummary, CLOUD_DOC_AI_AUTO_SUMMARY_MAX_CHARS);
    if (!sanitized) {
      return c.json({ error: 'invalid_body' }, 400);
    }

    if (verifiedSummaryClaims?.tokenUse === 'dispatch') {
      const issuedAtSec = Number(verifiedSummaryClaims.iat ?? 0);
      const nowSec = Math.floor(Date.now() / 1000);
      if (Number.isFinite(issuedAtSec) && nowSec - issuedAtSec > CLOUD_DOC_AUTO_SUMMARY_TOKEN_TTL_SECONDS) {
        return c.json({ error: 'summary_token_expired' }, 403);
      }
    }

    const claimToken = typeof verifiedSummaryClaims?.claimToken === 'string' && verifiedSummaryClaims.claimToken.trim()
      ? verifiedSummaryClaims.claimToken.trim()
      : undefined;
    if (options?.requireClaimToken && !claimToken) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const allowManualOverride = verifiedSummaryClaims?.overrideManual === true;
    const hasLegacySignedSummaryToken = Boolean(verifiedSummaryClaims && !claimToken);
    const updatedDoc = await applyCloudDocAutoAiSummaryIfUnchanged(c.env.DB, {
      docId,
      userId,
      expectedContentSha256: shaStr,
      aiSummary: sanitized,
      allowManualOverride,
      ...(claimToken ? { claimToken } : {}),
      ...(hasLegacySignedSummaryToken ? { hasLegacySignedSummaryToken: true } : {}),
    });
    if (updatedDoc) {
      void globalTaskHub.notifyCloudDocUpdated(c.env.DB, {
        docId: updatedDoc.id,
        docVersion: parseCloudDocVersion(updatedDoc.doc_version) ?? 1,
        saveSeq: Number(updatedDoc.save_seq ?? 0) || 0,
        contentSha256: updatedDoc.content_sha256,
      }).catch(() => {});
      await invalidateSkillDocsForMutation(c.env.DB, hub, {
        ownerUserId: updatedDoc.user_id,
        actorUserId: userId,
        docIds: [updatedDoc.id],
        folderIds: updatedDoc.folder_id ? [updatedDoc.folder_id] : [],
      });
    }
    c.header(CLOUD_DOC_AUTO_SUMMARY_PROTOCOL_HEADER, String(CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL));
    return c.json({ ok: true, updated: Boolean(updatedDoc) });
  };

  routes.post(`/cloud-docs/:id${CLOUD_DOCS_AUTO_SUMMARY_START_SUBPATH}`, async (c): Promise<Response> => {
    const docId = c.req.param('id') ?? '';
    const resolved = await resolveAutoSummaryDaemonDocRequest(c, docId);
    if (!resolved.ok) return resolved.response;

    if (resolved.body.aiSummary !== undefined) {
      return commitAutoSummaryWriteback(c, docId, resolved, { requireClaimToken: true });
    }

    const claims = resolved.verifiedSummaryClaims;
    const claimToken = typeof claims?.claimToken === 'string' && claims.claimToken.trim()
      ? claims.claimToken.trim()
      : '';
    if (!claimToken || !c.env.JWT_SIGNING_KEY) {
      return c.json({ ok: true, proceed: false, reason: 'missing_claim_token' });
    }
    const allowManualOverride = claims?.overrideManual === true;
    const activeRow = await startCloudDocAutoSummaryExecution(c.env.DB, {
      docId,
      userId: resolved.userId,
      contentSha256: resolved.shaStr,
      claimToken,
      allowManualOverride,
    });
    if (!activeRow) {
      return c.json({ ok: true, proceed: false, reason: 'stale_or_completed' });
    }
    const serverId = typeof claims?.serverId === 'string' && claims.serverId.trim()
      ? claims.serverId.trim()
      : (c.req.header(SERVER_ID_HEADER)?.trim() ?? '');
    const executionToken = signCloudDocAutoSummaryToken(
      {
        docId,
        userId: resolved.userId,
        serverId,
        contentSha256: resolved.shaStr,
        claimToken,
        ...(allowManualOverride ? { overrideManual: true } : {}),
        ttlSeconds: CLOUD_DOC_AUTO_SUMMARY_TOKEN_TTL_SECONDS,
        tokenUse: 'exec',
      },
      c.env.JWT_SIGNING_KEY,
    );
    return c.json({ ok: true, proceed: true, summaryToken: executionToken });
  });

  routes.post(`/cloud-docs/:id${CLOUD_DOCS_AUTO_SUMMARY_FAIL_SUBPATH}`, async (c): Promise<Response> => {
    const docId = c.req.param('id') ?? '';
    const resolved = await resolveAutoSummaryDaemonDocRequest(c, docId);
    if (!resolved.ok) return resolved.response;

    const claimToken = typeof resolved.verifiedSummaryClaims?.claimToken === 'string'
      && resolved.verifiedSummaryClaims.claimToken.trim()
      ? resolved.verifiedSummaryClaims.claimToken.trim()
      : '';
    if (!claimToken) {
      return c.json({ ok: true, cleared: false });
    }
    const reason = resolved.body.reason === 'timeout' ? 'timeout' : 'failed';
    const cleared = await failCloudDocAutoSummaryDispatchClaim(c.env.DB, {
      docId,
      userId: resolved.userId,
      contentSha256: resolved.shaStr,
      claimToken,
      reason,
    });
    return c.json({ ok: true, cleared });
  });

  routes.post(`/cloud-docs/:id${CLOUD_DOCS_AUTO_SUMMARY_SUBPATH}`, async (c): Promise<Response> => {
    const docId = c.req.param('id') ?? '';
    const resolved = await resolveAutoSummaryDaemonDocRequest(c, docId);
    if (!resolved.ok) return resolved.response;
    return commitAutoSummaryWriteback(c, docId, resolved);
  });

  // ── Cloud Docs: Delete ──────────────────────────────────────────────────────
  routes.delete('/cloud-docs/:id', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id');
    const plugin = getLoadedEnterpriseServerPlugin();
    try {
      const deleted = await withEnterpriseGuardedTransaction(c.env.DB, async (tx) => {
        await assertEnterpriseSchemaGuardInTx(tx, plugin);

        const res = await deleteCloudDocRecordInTx(tx, docId, auth.userId);
        if (!res) {
          const access = await resolveCloudDocAccess(tx, docId, auth.userId);
          throw new CloudDocShareRouteAbortError(access.allowed ? 403 : 404, access.allowed ? 'forbidden' : 'not_found');
        }

        if (plugin?.onCloudDocShareChangedInTx) {
          for (const share of res.activeShares) {
            await plugin.onCloudDocShareChangedInTx(tx, {
              changeKind: 'doc_delete',
              actorUserId: auth.userId,
              targetKind: 'doc',
              targetId: docId,
              shareId: share.id,
              shareMode: share.share_mode,
              targetTeamId: share.target_team_id,
              targetUserId: share.target_user_id,
              previousRole: share.role,
              newRole: null,
              previousAllowDownload: Boolean(share.allow_download),
              newAllowDownload: null,
            });
          }
        }
        return { doc: res.doc, activeShares: res.activeShares };
      });

      await storage.delete(deleted.doc.storage_key).catch(() => {});
      await invalidateSkillDocsForMutation(c.env.DB, hub, {
        ownerUserId: deleted.doc.user_id,
        actorUserId: auth.userId,
        folderIds: deleted.doc.folder_id ? [deleted.doc.folder_id] : [],
        extraUserIds: deleted.activeShares.map((s) => s.target_user_id).filter((id): id is string => Boolean(id)),
        extraTeamIds: deleted.activeShares.map((s) => s.target_team_id).filter((id): id is string => Boolean(id)),
      });
      return c.json({ ok: true });
    } catch (err) {
      const handled = toShareTxErrorResponse(c, err);
      if (handled) return handled;
      throw err;
    }
  });

  // ── Recent Documents: List with real-time per-server & per-doc access ──────
  routes.get('/recent-documents', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const limitParam = clampIntLimit(
      c.req.query('limit'),
      CLOUD_DOCS_RECENT_DEFAULT_LIMIT,
      1,
      CLOUD_DOCS_RECENT_MAX_LIMIT,
    );
    const rows = await listRecentDocumentsRaw(
      c.env.DB,
      auth.userId,
      limitParam,
    );

    const ownerNamePromises = new Map<string, Promise<string | null>>();
    const teamNamePromises = new Map<string, Promise<string | null>>();
    const resolveOwnerDisplayName = (ownerId: string | null | undefined): Promise<string | null> => {
      if (!ownerId) return Promise.resolve(null);
      let cached = ownerNamePromises.get(ownerId);
      if (!cached) {
        cached = c.env.DB.queryOne<{ id: string; status: string; username: string | null; display_name: string | null }>(
          'SELECT id, status, username, display_name FROM users WHERE id = $1',
          [ownerId],
        ).then((user) => (user && user.status === 'active' ? formatCloudDocOwnerName(user) : null));
        ownerNamePromises.set(ownerId, cached);
      }
      return cached;
    };
    const resolveTeamDisplayName = (teamId: string | null | undefined): Promise<string | null> => {
      if (!teamId) return Promise.resolve(null);
      let cached = teamNamePromises.get(teamId);
      if (!cached) {
        cached = c.env.DB.queryOne<{ name: string | null }>(
          'SELECT name FROM teams WHERE id = $1',
          [teamId],
        ).then((team) => team?.name ?? null);
        teamNamePromises.set(teamId, cached);
      }
      return cached;
    };

    const items: RecentDocumentItem[] = await Promise.all(rows.map(async (row) => {
      const base = rowToRecentDocumentBase(row);

      if (row.source_kind === 'cloud_doc') {
        const access = row.cloud_doc_id
          ? await resolveCloudDocAccess(c.env.DB, row.cloud_doc_id, auth.userId)
          : { allowed: false as const, reason: 'not_found' as const };
        if (!access.allowed) {
          return {
            ...base,
            accessible: false,
            serverOnline: true,
            accessReason: (access.reason === 'not_found' ? 'cloud_doc_missing' : 'access_denied') as RecentDocumentAccessReason,
          };
        }
        return {
          ...base,
          title: access.doc.name,
          mimeType: access.doc.mime_type,
          openMode: access.role === 'editor' ? base.openMode : 'view',
          accessible: true,
          serverOnline: true,
          accessReason: null,
          role: access.role,
          allowDownload: access.allowDownload,
          isOwner: access.isOwner,
          ownerName: access.ownerName,
          sharedTeamName: access.sharedTeamName,
        };
      }

      // server_file: verify live permission against DB + server daemon online state
      const serverId = row.server_id ?? '';
      const filePath = row.file_path ?? '';
      if (!serverId || !filePath) {
        return {
          ...base,
          accessible: false,
          serverOnline: false,
          accessReason: 'server_not_found' as RecentDocumentAccessReason,
        };
      }

      const [access, serverRow] = await Promise.all([
        resolveLiveOnlyOfficeAccess(c.env.DB, {
          serverId,
          userId: auth.userId,
          sessionName: row.session_name,
          filePath,
        }),
        c.env.DB.queryOne<{ name: string | null }>('SELECT name FROM servers WHERE id = $1', [serverId]),
      ]);

      const serverOnline = WsBridge.find(serverId)?.isDaemonConnected() ?? false;
      const accessReason: RecentDocumentAccessReason = !access.allowed
        ? (access.reason === 'server_not_found' ? 'server_not_found' : 'access_denied')
        : (!serverOnline ? 'server_offline' : null);

      const [ownerName, sharedTeamName] = access.allowed
        ? await Promise.all([
            resolveOwnerDisplayName(access.ownerUserId),
            resolveTeamDisplayName(access.sharedTeamId),
          ])
        : [undefined, undefined];

      return {
        ...base,
        serverName: serverRow?.name ?? base.serverName,
        accessible: access.allowed,
        serverOnline,
        accessReason,
        ...(access.allowed && access.role ? { role: access.role } : {}),
        ...(access.allowed
          ? {
              isOwner: access.isOwner,
              ownerName: ownerName ?? null,
              sharedTeamName: sharedTeamName ?? null,
            }
          : {}),
      };
    }));

    return c.json({ items });
  });

  // ── Recent Documents: Explicit record (e.g. local preview in FileBrowser) ──
  routes.post('/recent-documents/record', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    let body: {
      sourceKind?: string;
      serverId?: string;
      sessionName?: string | null;
      filePath?: string;
      cloudDocId?: string;
      title?: string;
      mimeType?: string;
      openMode?: 'view' | 'edit';
      openedWithOnlyOffice?: boolean;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const openedWithOnlyOffice = body.openedWithOnlyOffice === true;

    if (body.sourceKind === 'cloud_doc') {
      const cloudDocId = body.cloudDocId?.trim();
      if (!cloudDocId) return c.json({ error: 'invalid_cloud_doc_id' }, 400);
      const access = await resolveCloudDocAccess(c.env.DB, cloudDocId, auth.userId);
      if (!access.allowed) {
        return c.json(
          { error: access.reason === 'not_found' ? 'not_found' : 'forbidden' },
          access.reason === 'not_found' ? 404 : 403,
        );
      }
      const doc = access.doc;
      if (isMarkdownFilePath(doc.name, doc.mime_type)) {
        if (!isAnyOfficeEngineEnabled(c.env)) {
          return c.json({ error: 'onlyoffice_disabled' }, 400);
        }
        if (!openedWithOnlyOffice) {
          return c.json({ error: 'markdown_requires_onlyoffice' }, 400);
        }
      }
      const effectiveMode: 'view' | 'edit' =
        access.role === 'editor' && body.openMode !== 'view' ? 'edit' : 'view';

      await touchCloudDocOpened(c.env.DB, doc.id);
      const row = await upsertRecentDocument(c.env.DB, {
        userId: auth.userId,
        sourceKind: 'cloud_doc',
        cloudDocId: doc.id,
        title: doc.name,
        mimeType: doc.mime_type,
        openMode: effectiveMode,
        openedWithOnlyOffice,
      });
      if (!row) return c.json({ error: 'record_failed' }, 400);
      return c.json({
        item: {
          ...rowToRecentDocumentBase(row),
          accessible: true,
          serverOnline: true,
          accessReason: null,
          role: access.role,
          allowDownload: access.allowDownload,
        } satisfies RecentDocumentItem,
      });
    }

    if (body.sourceKind === 'server_file') {
      const serverId = body.serverId?.trim() || '';
      const normPath = normalizeRecentFilePath(body.filePath);
      if (!serverId || !normPath || isInternalUploadTempFilePath(normPath)) {
        return c.json({ error: 'invalid_path' }, 400);
      }

      const access = await resolveLiveOnlyOfficeAccess(c.env.DB, {
        serverId,
        userId: auth.userId,
        sessionName: body.sessionName?.trim() || null,
        filePath: normPath,
      });
      if (!access.allowed || !access.role) {
        const status = access.reason === 'server_not_found' ? 404 : 403;
        return c.json({ error: 'forbidden', reason: access.reason ?? 'access_denied' }, status);
      }

      const serverRow = await c.env.DB.queryOne<{ name: string | null }>(
        'SELECT name FROM servers WHERE id = $1',
        [serverId],
      );
      const meta = getOnlyOfficeDocumentMeta(normPath);
      const title = body.title?.trim() || path.posix.basename(normPath) || normPath;
      const mimeType = meta?.mimeType || body.mimeType?.trim() || 'application/octet-stream';
      if (isMarkdownFilePath(normPath, mimeType) || isMarkdownFilePath(title, mimeType)) {
        if (!isAnyOfficeEngineEnabled(c.env)) {
          return c.json({ error: 'onlyoffice_disabled' }, 400);
        }
        if (!openedWithOnlyOffice) {
          return c.json({ error: 'markdown_requires_onlyoffice' }, 400);
        }
      }
      const effectiveMode: 'view' | 'edit' =
        access.role === 'editor' && (meta?.isEditable ?? false) && body.openMode !== 'view'
          ? 'edit'
          : 'view';

      const row = await upsertRecentDocument(c.env.DB, {
        userId: auth.userId,
        sourceKind: 'server_file',
        serverId,
        serverName: serverRow?.name ?? null,
        sessionName: body.sessionName?.trim() || null,
        filePath: normPath,
        title,
        mimeType,
        openMode: effectiveMode,
        openedWithOnlyOffice,
      });
      if (!row) return c.json({ error: 'record_failed' }, 400);

      const serverOnline = WsBridge.find(serverId)?.isDaemonConnected() ?? false;
      return c.json({
        item: {
          ...rowToRecentDocumentBase(row),
          accessible: true,
          serverOnline,
          accessReason: serverOnline ? null : 'server_offline',
          role: access.role,
        } satisfies RecentDocumentItem,
      });
    }

    return c.json({ error: 'invalid_source_kind' }, 400);
  });

  // ── Recent Documents: Remove from history ───────────────────────────────────
  routes.delete('/recent-documents/:id', async (c): Promise<Response> => {
    const auth = await requireRegularUser(c);
    if (auth instanceof Response) return auth;

    const id = c.req.param('id');
    const deleted = await deleteRecentDocument(c.env.DB, auth.userId, id);
    if (!deleted) return c.json({ error: 'not_found' }, 404);
    return c.json({ ok: true });
  });

  return routes;
}
