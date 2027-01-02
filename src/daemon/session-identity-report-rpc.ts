import { randomUUID } from 'node:crypto';
import http from 'node:http';
import {
  HOOK_SESSION_CREDENTIAL_ENV,
  hookCredentialHeaders,
} from '../../shared/hook-session-credential.js';
import {
  normalizeSessionIdentityContent,
  sessionIdentityContentError,
  truncateSessionIdentityForSync,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import {
  SESSION_IDENTITY_GUARD_ERROR,
  SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS,
  SESSION_IDENTITY_SET_MODES,
  applySessionIdentityAddRules,
  checkSessionIdentityGuard,
  isGuardedIdentityScope,
  isSessionIdentityOnlyManagedBlock,
  validateSessionIdentityClearReview,
  type SessionIdentityGuardErrorCode,
  type SessionIdentityInternalManagedBlock,
  type SessionIdentitySetMode,
} from '../../shared/session-identity-guard.js';
import {
  SESSION_IDENTITY_HOOK_TOKEN_HEADER,
  SESSION_IDENTITY_REPORT_ACK_TIMEOUT_MS,
  SESSION_IDENTITY_REPORT_HOOK_PATH,
  SESSION_IDENTITY_REPORT_HOOK_TIMEOUT_MS,
  SESSION_IDENTITY_WS,
  type SessionIdentityReportAck,
} from '../../shared/session-identity-ws.js';
import { isRealImcodesPath, isUnderTestRunner } from '../util/test-home-guard.js';
import { imcodesHomeDir, readLocalDaemonServerToken, resolveHookAuthority } from './hook-port.js';

/**
 * Typed error raised when an identity mutation is blocked by the
 * anti-replacement guard, clear restriction, missing base hash, or offline
 * authoritative cloud sync requirement.
 */
export class SessionIdentityGuardError extends Error {
  readonly code: SessionIdentityGuardErrorCode | string;
  readonly profile?: SessionIdentityProfile | null;
  readonly currentContentHash?: string | null;
  readonly missingUnitPreviews?: string[];

  constructor(
    code: SessionIdentityGuardErrorCode | string,
    message: string,
    details?: {
      profile?: SessionIdentityProfile | null;
      currentContentHash?: string | null;
      missingUnitPreviews?: string[];
    },
  ) {
    super(message);
    this.name = 'SessionIdentityGuardError';
    this.code = code;
    if (details?.profile !== undefined) this.profile = details.profile;
    if (details?.currentContentHash !== undefined) this.currentContentHash = details.currentContentHash;
    if (details?.missingUnitPreviews !== undefined) this.missingUnitPreviews = details.missingUnitPreviews;
  }
}

export type SessionIdentityReportSender = (
  report: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<SessionIdentityReportAck | null | void> | SessionIdentityReportAck | null | void;

let reportSender: SessionIdentityReportSender | null = null;

export function setSessionIdentityReportSender(sender: SessionIdentityReportSender | null): void {
  reportSender = sender;
}

export function getSessionIdentityReportSender(): SessionIdentityReportSender | null {
  return reportSender;
}

async function forwardSessionIdentityReportViaHook(
  payload: Record<string, unknown>,
  timeoutMs = SESSION_IDENTITY_REPORT_ACK_TIMEOUT_MS,
): Promise<SessionIdentityReportAck | null> {
  if (isUnderTestRunner() && isRealImcodesPath(imcodesHomeDir())) return null;
  try {
    const resolution = await resolveHookAuthority();
    // Fail closed on legacy hook-port records with no verified owner identity so
    // server.json credentials and identity content are never sent to an unverified listener.
    if (!resolution.ok || !resolution.owner) return null;
    const hookToken = readLocalDaemonServerToken();
    const sessionName = process.env.IMCODES_SESSION?.trim() || process.env.IMCODES_DAEMON_SESSION_NAME?.trim();
    const sessionCred = process.env[HOOK_SESSION_CREDENTIAL_ENV]?.trim();
    if (!hookToken && !(sessionName && sessionCred)) return null;

    const body = JSON.stringify(payload);
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...(hookToken ? { [SESSION_IDENTITY_HOOK_TOKEN_HEADER]: hookToken } : {}),
      ...(sessionName && (sessionCred || !hookToken)
        ? { 'x-imcodes-session': sessionName, ...hookCredentialHeaders(process.env) }
        : {}),
    };

    const httpTimeoutMs = Math.max(
      1_200,
      Math.min(SESSION_IDENTITY_REPORT_HOOK_TIMEOUT_MS, timeoutMs + 1_000),
    );
    return await new Promise<SessionIdentityReportAck | null>((resolve) => {
      let settled = false;
      const done = (result: SessionIdentityReportAck | null) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const req = http.request({
        agent: false,
        hostname: '127.0.0.1',
        port: resolution.port,
        path: SESSION_IDENTITY_REPORT_HOOK_PATH,
        method: 'POST',
        headers,
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
              if (parsed && parsed.ack && typeof parsed.ack === 'object') {
                done(parsed.ack as SessionIdentityReportAck);
                return;
              }
            } catch {
              // Fall through to null.
            }
          }
          done(null);
        });
        res.on('error', () => done(null));
      });
      req.setTimeout(httpTimeoutMs, () => {
        req.destroy();
        done(null);
      });
      req.on('error', () => done(null));
      req.write(body);
      req.end();
    });
  } catch {
    return null;
  }
}

export async function dispatchSessionIdentityReport(
  payload: Record<string, unknown>,
  timeoutMs?: number,
): Promise<SessionIdentityReportAck | null> {
  if (reportSender) {
    try {
      const result = await reportSender(payload, timeoutMs);
      if (result && typeof result === 'object' && 'status' in result) {
        return result;
      }
      return null;
    } catch {
      return null;
    }
  }
  return forwardSessionIdentityReportViaHook(payload, timeoutMs);
}

/**
 * Reconcile a `REPORT_ACK` against local SQLite state. On conflict/blocked,
 * heals the local copy with the authoritative server profile before throwing.
 */
export async function settleSessionIdentityReportAck(params: {
  ack: SessionIdentityReportAck | null;
  isUser: boolean;
  scope: 'user' | 'project';
  baseHash: string | null;
  applyAuthoritative: (profile: SessionIdentityProfile, isConfirmedSave?: boolean) => Promise<SessionIdentityProfile>;
  removeAuthoritative: (revision?: number, updatedAt?: number) => Promise<void>;
  localFallback?: SessionIdentityProfile | null;
  localPreviousHistoryId?: number;
}): Promise<SessionIdentityProfile & { cloudSynced: boolean; previousHistoryId?: number }> {
  const { ack, isUser, scope } = params;
  if (!ack) {
    if (isUser) {
      throw new SessionIdentityGuardError(
        SESSION_IDENTITY_GUARD_ERROR.CLOUD_SYNC_UNAVAILABLE,
        'Cloud sync is unavailable for user identity. Local profile was not modified; retry when connected.',
        { currentContentHash: params.baseHash },
      );
    }
    if (!params.localFallback) {
      throw new SessionIdentityGuardError(
        SESSION_IDENTITY_GUARD_ERROR.CLOUD_SYNC_UNAVAILABLE,
        `Cloud sync is unavailable for ${scope} identity.`,
        { currentContentHash: params.baseHash },
      );
    }
    return {
      ...params.localFallback,
      cloudSynced: false,
      ...(params.localPreviousHistoryId ? { previousHistoryId: params.localPreviousHistoryId } : {}),
    };
  }

  if (ack.ok && (ack.status === 'saved' || ack.status === 'unchanged')) {
    if (ack.profile) {
      const applied = await params.applyAuthoritative(ack.profile, ack.status === 'saved');
      const historyId = ack.previousHistoryId ?? params.localPreviousHistoryId;
      return {
        ...applied,
        cloudSynced: true,
        ...(historyId ? { previousHistoryId: historyId } : {}),
      };
    }
    return {
      ...params.localFallback!,
      cloudSynced: true,
      ...(params.localPreviousHistoryId ? { previousHistoryId: params.localPreviousHistoryId } : {}),
    };
  }

  if (ack.profile) {
    await params.applyAuthoritative(ack.profile, false);
  } else if (
    ack.status === 'conflict'
    && (ack.profile === null || ack.deleted === true)
    && typeof ack.revision === 'number'
    && Number.isFinite(ack.revision)
    && ack.revision > 0
  ) {
    await params.removeAuthoritative(ack.revision, ack.updatedAt);
  }

  const code = ack.code ?? (
    ack.status === 'conflict'
      ? SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT
      : SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED
  );
  throw new SessionIdentityGuardError(
    code,
    ack.error ?? `Identity write ${ack.status} on server (${scope}). Refresh with session_identity_get and retry.`,
    {
      profile: ack.profile ?? null,
      currentContentHash: ack.profile?.contentHash ?? null,
      missingUnitPreviews: ack.missingUnitPreviews,
    },
  );
}

/** Validate and compute the next identity content for a local write with guard enforcement. */
export function resolveGuardedLocalIdentityContent(params: {
  scope: SessionIdentityScope;
  source: 'web' | 'mcp';
  rawContent: string;
  strippedContent: string;
  prevProfile: SessionIdentityProfile | null;
  addRules?: string[];
  mode?: SessionIdentitySetMode;
  changeSummary?: string;
  changeReason?: string;
  keptSummary?: string;
  removedSummary?: string;
  requireReflection?: boolean;
  requireBaseHashIfNonEmpty?: boolean;
  expectedContentHash?: string | null;
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
}): { content: string; formattedChangeSummary?: string } {
  if (Array.isArray(params.addRules) && params.addRules.length > 0) {
    const added = applySessionIdentityAddRules(params.prevProfile?.content, params.addRules, params.scope);
    if (!added.ok) {
      throw new SessionIdentityGuardError(added.code, added.message, {
        profile: params.prevProfile,
        currentContentHash: params.prevProfile?.contentHash ?? null,
      });
    }
    return { content: added.content };
  }
  const content = normalizeSessionIdentityContent(params.strippedContent);
  const error = sessionIdentityContentError(content, params.scope);
  if (error) throw new Error(error);
  if (
    params.source === 'mcp'
    && isGuardedIdentityScope(params.scope)
    && params.prevProfile
    && params.prevProfile.content
  ) {
    if (params.requireBaseHashIfNonEmpty && !params.expectedContentHash) {
      throw new SessionIdentityGuardError(
        SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
        `Full overwrite of non-empty ${params.scope} identity requires expectedContentHash matching ${params.prevProfile.contentHash}. Use addRules to add rules losslessly, or call session_identity_get first and pass expectedContentHash.`,
        { profile: params.prevProfile, currentContentHash: params.prevProfile.contentHash },
      );
    }
    const guard = checkSessionIdentityGuard(params.prevProfile.content, content, params.scope, {
      source: 'mcp',
      mode: params.mode ?? SESSION_IDENTITY_SET_MODES.MERGE,
      changeSummary: params.changeSummary,
      changeReason: params.changeReason,
      keptSummary: params.keptSummary,
      removedSummary: params.removedSummary,
      requireReflection: params.requireReflection,
      currentContentHash: params.prevProfile.contentHash,
      internalManagedBlock: params.internalManagedBlock,
    });
    if (!guard.ok) {
      throw new SessionIdentityGuardError(guard.code, guard.message, {
        profile: params.prevProfile,
        currentContentHash: params.prevProfile.contentHash,
        missingUnitPreviews: guard.missingUnitPreviews,
      });
    }
    return { content, formattedChangeSummary: guard.formattedChangeSummary };
  }
  return { content };
}

/** Build the outbound WS report envelope for `USER_REPORT` or canonical `PROJECT_REPORT`. */
export function buildCloudIdentityReportPayload(params: {
  isUser: boolean;
  scope: SessionIdentityScope;
  scopeKey: string;
  content: string;
  baseHash: string | null;
  baseRevision?: number | null;
  source: 'web' | 'mcp';
  sourceFile?: string;
  addRules?: string[];
  mode?: SessionIdentitySetMode;
  changeSummary?: string;
  changeReason?: string;
  keptSummary?: string;
  removedSummary?: string;
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
}): Record<string, unknown> {
  const hasAddRules = Array.isArray(params.addRules) && params.addRules.length > 0;
  return {
    type: params.isUser ? SESSION_IDENTITY_WS.USER_REPORT : SESSION_IDENTITY_WS.PROJECT_REPORT,
    requestId: createIdentityReportRequestId(),
    ...(params.isUser ? {} : { scopeKey: params.scopeKey }),
    ...(hasAddRules
      ? {
          addRules: params.addRules,
          ...(params.baseRevision !== undefined ? { baseRevision: params.baseRevision } : {}),
        }
      : {
          content: truncateSessionIdentityForSync(params.content, params.scope).content,
          baseContentHash: params.baseHash,
          ...(params.baseRevision !== undefined ? { baseRevision: params.baseRevision } : {}),
        }),
    source: params.source,
    ...(params.sourceFile ? { sourceFile: params.sourceFile } : {}),
    ...(params.mode ? { mode: params.mode } : {}),
    ...(params.changeSummary ? { changeSummary: params.changeSummary } : {}),
    ...(params.changeReason ? { changeReason: params.changeReason } : {}),
    ...(params.keptSummary ? { keptSummary: params.keptSummary } : {}),
    ...(params.removedSummary ? { removedSummary: params.removedSummary } : {}),
    ...(params.internalManagedBlock ? { internalManagedBlock: params.internalManagedBlock } : {}),
  };
}

/**
 * Enforce MCP clear self-check contract (`expectedContentHash` + `clearReason`
 * + `previousContentReview`) on non-empty `user`, synced `project`, and `session`.
 */
export function assertLocalIdentityDeleteAllowed(params: {
  scope: SessionIdentityScope;
  isCanonicalProject: boolean;
  existing: SessionIdentityProfile | null;
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
  expectedContentHash?: string | null;
  clearReason?: string;
  previousContentReview?: string;
}): string | null {
  if (params.scope === 'pair' || !params.existing || !params.existing.content) return null;
  const allowedBlockOnlyCleanup = (
    params.isCanonicalProject
    && params.internalManagedBlock === SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES
    && isSessionIdentityOnlyManagedBlock(params.existing.content, params.internalManagedBlock)
  );
  if (allowedBlockOnlyCleanup) return null;
  if (!params.expectedContentHash) {
    throw new SessionIdentityGuardError(
      SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
      `Clearing non-empty ${params.scope} identity via MCP requires exact expectedContentHash matching ${params.existing.contentHash} plus substantive clearReason and previousContentReview.`,
      { profile: params.existing, currentContentHash: params.existing.contentHash },
    );
  }
  if (params.expectedContentHash !== params.existing.contentHash) {
    throw new SessionIdentityGuardError(
      SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
      `Identity conflict on ${params.scope} clear: expected ${params.expectedContentHash}, current is ${params.existing.contentHash}. Refresh with session_identity_get and retry.`,
      { profile: params.existing, currentContentHash: params.existing.contentHash },
    );
  }
  const review = validateSessionIdentityClearReview({
    clearReason: params.clearReason,
    previousContentReview: params.previousContentReview,
  });
  if (!review.ok) {
    throw new SessionIdentityGuardError(review.code, review.message, {
      profile: params.existing,
      currentContentHash: params.existing.contentHash,
    });
  }
  return review.formattedSummary;
}

/** Dispatch delete report for `user`/`project`/`local` and reconcile server ACK errors. */
export async function dispatchLocalIdentityDeleteReport(params: {
  scope: SessionIdentityScope;
  scopeKey: string;
  isCanonicalProject: boolean;
  isSharedHost: boolean;
  source: 'web' | 'mcp';
  internalManagedBlock?: SessionIdentityInternalManagedBlock;
  expectedContentHash?: string | null;
  clearReason?: string;
  previousContentReview?: string;
  reportTimeoutMs?: number;
  applyAuthoritative: (profile: SessionIdentityProfile) => Promise<SessionIdentityProfile>;
  removeAuthoritative?: (revision?: number, updatedAt?: number) => Promise<void>;
}): Promise<{ cloudSynced?: boolean; ack: SessionIdentityReportAck | null }> {
  if (params.scope === 'user') {
    if (params.isSharedHost) return { ack: null };
    const ack = await dispatchSessionIdentityReport({
      type: SESSION_IDENTITY_WS.USER_REPORT,
      requestId: createIdentityReportRequestId(),
      deleted: true,
      source: params.source,
      ...(params.expectedContentHash !== undefined ? { baseContentHash: params.expectedContentHash } : {}),
      ...(params.clearReason ? { clearReason: params.clearReason } : {}),
      ...(params.previousContentReview ? { previousContentReview: params.previousContentReview } : {}),
    }, params.reportTimeoutMs);
    if (!ack) {
      throw new SessionIdentityGuardError(
        SESSION_IDENTITY_GUARD_ERROR.CLOUD_SYNC_UNAVAILABLE,
        'Cloud sync is unavailable for user identity clear. Local profile was not modified; retry when connected.',
        { currentContentHash: params.expectedContentHash ?? null },
      );
    }
    if (!ack.ok) {
      if (ack.profile) {
        await params.applyAuthoritative(ack.profile);
      } else if (
        ack.status === 'conflict'
        && (ack.profile === null || ack.deleted === true)
        && typeof ack.revision === 'number'
        && Number.isFinite(ack.revision)
        && ack.revision > 0
      ) {
        await params.removeAuthoritative?.(ack.revision, ack.updatedAt);
      }
      throw new SessionIdentityGuardError(
        ack.code ?? (ack.status === 'conflict' ? SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT : SESSION_IDENTITY_GUARD_ERROR.CLEAR_CONFIRMATION_REQUIRED),
        ack.error ?? `Identity delete ${ack.status} on server (${params.scope}).`,
        { profile: ack.profile ?? null, currentContentHash: ack.profile?.contentHash ?? null },
      );
    }
    return { cloudSynced: true, ack };
  }
  if (params.scope === 'project') {
    if (!params.isCanonicalProject || params.isSharedHost) return { ack: null };
    const ack = await dispatchSessionIdentityReport({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      requestId: createIdentityReportRequestId(),
      scopeKey: params.scopeKey,
      deleted: true,
      source: params.source,
      ...(params.internalManagedBlock ? { internalManagedBlock: params.internalManagedBlock } : {}),
      ...(params.expectedContentHash !== undefined ? { baseContentHash: params.expectedContentHash } : {}),
      ...(params.clearReason ? { clearReason: params.clearReason } : {}),
      ...(params.previousContentReview ? { previousContentReview: params.previousContentReview } : {}),
    }, params.reportTimeoutMs);
    if (!ack) {
      return { cloudSynced: false, ack: null };
    }
    if (!ack.ok) {
      if (ack.profile) {
        await params.applyAuthoritative(ack.profile);
      } else if (
        ack.status === 'conflict'
        && (ack.profile === null || ack.deleted === true)
        && typeof ack.revision === 'number'
        && Number.isFinite(ack.revision)
        && ack.revision > 0
      ) {
        await params.removeAuthoritative?.(ack.revision, ack.updatedAt);
      }
      throw new SessionIdentityGuardError(
        ack.code ?? (ack.status === 'conflict' ? SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT : SESSION_IDENTITY_GUARD_ERROR.CLEAR_CONFIRMATION_REQUIRED),
        ack.error ?? `Identity delete ${ack.status} on server (${params.scope}).`,
        { profile: ack.profile ?? null, currentContentHash: ack.profile?.contentHash ?? null },
      );
    }
    return { cloudSynced: true, ack };
  }
  void dispatchSessionIdentityReport({
    type: SESSION_IDENTITY_WS.LOCAL_REPORT,
    scope: params.scope,
    scopeKey: params.scopeKey,
    deleted: true,
  });
  return { ack: null };
}

interface PendingReportAck {
  resolve: (ack: SessionIdentityReportAck | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingReportAcks = new Map<string, PendingReportAck>();

export function createIdentityReportRequestId(): string {
  return `idrep_${randomUUID()}`;
}

export function resolveSessionIdentityReportAck(msg: Record<string, unknown>): boolean {
  const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
  if (!requestId) return false;
  const entry = pendingReportAcks.get(requestId);
  if (!entry) return false;
  pendingReportAcks.delete(requestId);
  clearTimeout(entry.timer);
  entry.resolve(msg as unknown as SessionIdentityReportAck);
  return true;
}

export function cancelAllPendingSessionIdentityReportAcks(): void {
  for (const [requestId, entry] of pendingReportAcks.entries()) {
    clearTimeout(entry.timer);
    entry.resolve(null);
    pendingReportAcks.delete(requestId);
  }
}

/**
 * Send a USER_REPORT / PROJECT_REPORT over WS and await its correlated
 * `REPORT_ACK` up to `timeoutMs` (default 4s). Returns `null` on timeout or
 * disconnect without throwing.
 */
export async function sendSessionIdentityReportWithAck(
  sendFn: (payload: Record<string, unknown>) => boolean | void,
  report: Record<string, unknown>,
  timeoutMs = SESSION_IDENTITY_REPORT_ACK_TIMEOUT_MS,
): Promise<SessionIdentityReportAck | null> {
  const requestId = typeof report.requestId === 'string' && report.requestId.trim()
    ? report.requestId.trim()
    : createIdentityReportRequestId();
  const outgoing = { ...report, requestId };

  return new Promise<SessionIdentityReportAck | null>((resolve) => {
    const timer = setTimeout(() => {
      const entry = pendingReportAcks.get(requestId);
      if (!entry) return;
      pendingReportAcks.delete(requestId);
      resolve(null);
    }, Math.max(100, timeoutMs));
    timer.unref?.();

    pendingReportAcks.set(requestId, { resolve, timer });
    try {
      const sent = sendFn(outgoing);
      if (sent === false) {
        pendingReportAcks.delete(requestId);
        clearTimeout(timer);
        resolve(null);
      }
    } catch {
      pendingReportAcks.delete(requestId);
      clearTimeout(timer);
      resolve(null);
    }
  });
}
