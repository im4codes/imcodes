import { createHash, randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { buildCloudDocStorageKey, type CloudDocStorage } from '../storage/cloud-doc-storage.js';
import type { Env } from '../env.js';
import {
  acquireCloudDocWriteLeaseInTx,
  commitCloudDocContentWithLeaseInTx,
  commitCloudDocLiveOpFallbackPhase1WithLeaseInTx,
  deletePreMutationFallbackLiveOpInTx,
  deleteResolvedClosedEditorSessions,
  expireFallbackInProgressOpInTx,
  expirePendingCloudDocLiveOpCas,
  finalizeCloudDocLiveOpSaveProofInTx,
  findCloudDocLiveOpByIdempotencyKey,
  findMatchingClosedSessionProofForOp,
  getCloudDocByIdForUpdate,
  getCloudDocLiveOpByOpIdForUpdate,
  isStorageKeyPinnedByPendingLiveProof,
  clearAbandonedCloudDocWopiLocksInTx,
  listActiveCloudDocLiveOpsForDoc,
  listActiveWopiLocksForDoc,
  listClosedEditorSessionsWithStorageKeys,
  listExpiredCloudDocLiveOpsBatch,
  listOpenOutcomeUnknownOpsBatch,
  markCloudDocLiveOpsRoomClosedInTx,
  markDispatchedCloudDocLiveOpTimedOutCas,
  reconcileCloudDocLiveOpOnRoomCloseInTx,
  recordCloudDocLiveOpClientAckInTx,
  recordCloudDocLiveOpPutFileVersionInTx,
  recordCloudDocLiveOpSaveProofPendingAckInTx,
  recoverCommittedFallbackPhase1InTx,
  resolveCloudDocAccess,
  revokeExpiredFallbackWriteLeaseInTx,
  rowToCloudDocItem,
  type CloudDocRow,
  type DbCloudDocLiveOpRow,
} from '../db/cloud-docs.js';
import {
  CLOUD_DOC_ERROR_CODES,
  type CloudDocOpsRequest,
  type CloudDocOpsResponse,
  type CloudDocOoxmlFormat,
  type CloudDocShareRole,
} from '../../../shared/cloud-docs.js';
import { OFFICE_ENGINE_DEFAULTS, resolveOfficeEngine, type OfficeEngine } from '../../../shared/office-engine.js';
import { verifyXlsxCellValueFromBytes } from './cloud-doc-content.js';
import { signJwt, verifyJwt } from '../security/crypto.js';
import logger from '../util/logger.js';

export const CLOUD_DOC_EDITOR_SESSION_TOKEN_PURPOSE = 'cloud_doc_editor_session';

export interface CloudDocEditorSessionTokenClaims {
  purpose: typeof CLOUD_DOC_EDITOR_SESSION_TOKEN_PURPOSE;
  docId: string;
  userId: string;
  sessionKey: string;
  sessionId: string;
  roomId: string;
}

export function signCloudDocEditorSessionToken(
  params: {
    docId: string;
    userId: string;
    sessionKey: string;
    sessionId: string;
    roomId: string;
    expiresInSecs?: number;
  },
  signingKey: string,
): string {
  return signJwt(
    {
      purpose: CLOUD_DOC_EDITOR_SESSION_TOKEN_PURPOSE,
      docId: params.docId,
      userId: params.userId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      roomId: params.roomId,
    },
    signingKey,
    params.expiresInSecs ?? 4 * 3600,
  );
}

export function verifyCloudDocEditorSessionToken(
  token: string | null | undefined,
  signingKey: string | null | undefined,
): CloudDocEditorSessionTokenClaims | null {
  if (!token || !signingKey) return null;
  const payload = verifyJwt(token, signingKey);
  if (!payload || payload.purpose !== CLOUD_DOC_EDITOR_SESSION_TOKEN_PURPOSE) return null;
  const docId = typeof payload.docId === 'string' && payload.docId.length > 0 ? payload.docId : null;
  const userId = typeof payload.userId === 'string' && payload.userId.length > 0 ? payload.userId : null;
  const sessionKey = typeof payload.sessionKey === 'string' && payload.sessionKey.length > 0 ? payload.sessionKey : null;
  const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.length > 0 ? payload.sessionId : null;
  const roomId = typeof payload.roomId === 'string' && payload.roomId.length > 0 ? payload.roomId : null;
  if (!docId || !userId || !sessionKey || !sessionId || !roomId) return null;
  return {
    purpose: CLOUD_DOC_EDITOR_SESSION_TOKEN_PURPOSE,
    docId,
    userId,
    sessionKey,
    sessionId,
    roomId,
  };
}

export interface LiveOpPendingTargetMeta {
  sheetName: string;
  cellRef: string;
  expectedValue: string | number;
  engine: 'onlyoffice' | 'collabora';
  opsApplied?: number;
  role?: CloudDocShareRole | 'owner';
}

export interface LiveOpStoredMetaEnvelope {
  pendingTarget?: LiveOpPendingTargetMeta;
  pendingSaveResultJson?: string;
}

export class FallbackTx2RollbackError extends Error {
  constructor(public readonly reason: 'not_found' | 'conflict') {
    super(`Fallback TX 2 rolled back: ${reason}`);
    this.name = 'FallbackTx2RollbackError';
  }
}

export interface CollaboraCapabilitiesProbe {
  productName?: string;
  productVersion?: string;
  productVersionHash?: string;
  hasWopiAccessCheck?: boolean;
  imcodesCalcL2?: {
    targetConfirm?: boolean;
    extendedData?: boolean;
    atomicCellWrite?: boolean;
    saveRespCorrelation?: boolean;
  };
}

export interface CollaboraCalcL2PreflightResult {
  supported: boolean;
  reason?: string;
  productVersion?: string;
}

const COLLABORA_PREFLIGHT_CACHE_TTL_MS = 60_000;
const collaboraPreflightCache = new Map<string, { expiresAt: number; result: CollaboraCalcL2PreflightResult }>();

export function resetCollaboraCalcL2PreflightCacheForTests(): void {
  collaboraPreflightCache.clear();
}

export interface CloudDocLiveOpsTestFaultHooks {
  onBeforeSaveProofSql?: (tx: Database, opId: string, engine: 'onlyoffice' | 'collabora') => Promise<void>;
  onBeforeRoomCloseSql?: (tx: Database, docId: string, engine: 'onlyoffice' | 'collabora') => Promise<void>;
  onBeforeFallbackTx2Commit?: (opId: string) => Promise<void>;
  onBeforeFallbackTx1Lock?: (docId: string) => Promise<void>;
  onBeforePinQuery?: (db: Database, docId: string, storageKey: string) => Promise<void>;
}

let testFaultHooks: CloudDocLiveOpsTestFaultHooks | null = null;

export function setCloudDocLiveOpsTestFaultHooksForTests(hooks: CloudDocLiveOpsTestFaultHooks | null): void {
  testFaultHooks = hooks;
}

export function isCollaboraCalcL2Enabled(
  env: Pick<Env, 'COLLABORA_CALC_L2_VERIFIED' | 'COLLABORA_CALC_L2_VERIFIED_VERSION'>,
): boolean {
  return (
    env.COLLABORA_CALC_L2_VERIFIED?.trim().toLowerCase() === 'true'
    && Boolean(env.COLLABORA_CALC_L2_VERIFIED_VERSION?.trim())
  );
}

/**
 * Runtime Collabora Calc L2 preflight gate:
 * requires BOTH `COLLABORA_CALC_L2_VERIFIED=true` + attested `COLLABORA_CALC_L2_VERIFIED_VERSION`
 * AND live `/hosting/capabilities` confirming matching engine version plus both
 * pre-mutation target confirmation and `X-COOL-WOPI-ExtendedData` support.
 */
export async function resolveCollaboraCalcL2Preflight(
  env: Pick<
    Env,
    'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED' | 'COLLABORA_INTERNAL_URL' | 'COLLABORA_CALC_L2_VERIFIED' | 'COLLABORA_CALC_L2_VERIFIED_VERSION'
  >,
  now = Date.now(),
): Promise<CollaboraCalcL2PreflightResult> {
  if (resolveOfficeEngine(env) !== 'collabora') {
    return { supported: false, reason: 'engine_not_collabora' };
  }
  if (env.COLLABORA_CALC_L2_VERIFIED?.trim().toLowerCase() !== 'true') {
    return { supported: false, reason: 'preflight_flag_disabled' };
  }
  const attestedVersion = env.COLLABORA_CALC_L2_VERIFIED_VERSION?.trim() || '';
  if (!attestedVersion) {
    return { supported: false, reason: 'missing_attested_version' };
  }
  const internalUrl = (env.COLLABORA_INTERNAL_URL?.trim() || OFFICE_ENGINE_DEFAULTS.COLLABORA_INTERNAL_URL).replace(/\/+$/, '');
  const cacheKey = `${internalUrl}|${attestedVersion}`;
  const cached = collaboraPreflightCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.result;
  }

  let result: CollaboraCalcL2PreflightResult;
  try {
    const res = await fetch(`${internalUrl}/hosting/capabilities`, {
      method: 'GET',
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) {
      result = { supported: false, reason: `capabilities_http_${res.status}` };
    } else {
      const caps = (await res.json().catch(() => null)) as CollaboraCapabilitiesProbe | null;
      const liveVer = caps?.productVersion?.trim() || '';
      const liveHash = caps?.productVersionHash?.trim() || '';
      const versionMatch = Boolean(liveVer && (liveVer === attestedVersion || liveHash === attestedVersion));
      const hasBothCapabilities = Boolean(
        caps?.imcodesCalcL2?.targetConfirm === true
        && caps?.imcodesCalcL2?.extendedData === true
        && caps?.imcodesCalcL2?.atomicCellWrite === true
        && caps?.imcodesCalcL2?.saveRespCorrelation === true,
      );
      if (!caps?.productName?.trim() || !versionMatch) {
        result = { supported: false, reason: 'capabilities_version_mismatch', productVersion: liveVer || undefined };
      } else if (!hasBothCapabilities) {
        result = { supported: false, reason: 'missing_calc_l2_capabilities', productVersion: liveVer };
      } else {
        result = { supported: true, productVersion: liveVer };
      }
    }
  } catch {
    result = { supported: false, reason: 'capabilities_unreachable' };
  }

  collaboraPreflightCache.set(cacheKey, { expiresAt: now + COLLABORA_PREFLIGHT_CACHE_TTL_MS, result });
  return result;
}

export function parseWopiExtendedDataOpId(header: string | undefined | null): string | null {
  if (typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { imcodesOpId?: unknown } | null;
      if (parsed && typeof parsed.imcodesOpId === 'string' && parsed.imcodesOpId.trim()) {
        return parsed.imcodesOpId.trim();
      }
    } catch {
      // Fall through to key=value pair parsing
    }
  }
  const match = /(?:^|[;,\s&])imcodesOpId=([A-Za-z0-9_.:-]{4,128})(?:$|[;,\s&])/i.exec(trimmed);
  return match?.[1] ?? null;
}

export function computeOpsRequestDigest(
  format: CloudDocOoxmlFormat,
  docId: string,
  envelope: Pick<CloudDocOpsRequest, 'expectedVersion' | 'mediation' | 'ops'>,
): string {
  const payload = JSON.stringify({
    docId,
    format,
    expectedVersion: envelope.expectedVersion ?? null,
    mediation: envelope.mediation ?? 'safe',
    ops: envelope.ops,
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function encodePendingTargetResultJson(
  target: LiveOpPendingTargetMeta,
  pendingSaveResultJson?: string,
): string {
  const payload: LiveOpStoredMetaEnvelope = {
    pendingTarget: target,
    ...(pendingSaveResultJson ? { pendingSaveResultJson } : {}),
  };
  return JSON.stringify(payload);
}

export function parseLiveOpMetaFromResultJson(
  raw: string | null | undefined,
): LiveOpStoredMetaEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LiveOpStoredMetaEnvelope | null;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Ignore malformed payload
  }
  return null;
}

export function parsePendingTargetFromResultJson(
  raw: string | null | undefined,
): LiveOpPendingTargetMeta | null {
  const parsed = parseLiveOpMetaFromResultJson(raw);
  const target = parsed?.pendingTarget;
  if (
    target
    && typeof target.sheetName === 'string'
    && typeof target.cellRef === 'string'
    && (typeof target.expectedValue === 'string' || typeof target.expectedValue === 'number')
    && (target.engine === 'onlyoffice' || target.engine === 'collabora')
  ) {
    return target;
  }
  return null;
}

async function runTx<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  if (typeof db.transaction === 'function') {
    return db.transaction(fn);
  }
  return fn(db);
}

export function buildAppliedLiveOpsResponseJson(params: {
  doc: CloudDocRow;
  role: CloudDocShareRole | 'owner';
  engine: 'onlyoffice' | 'collabora';
  opId: string;
}): string {
  const body: CloudDocOpsResponse = {
    ok: true,
    doc: rowToCloudDocItem(params.doc),
    role: params.role,
    engine: params.engine,
    syncMode: 'phase2_live',
    opId: params.opId,
    persisted: true,
  };
  return JSON.stringify(body);
}

export function buildFallbackPhase1OpsResponseJson(params: {
  doc: CloudDocRow;
  role: CloudDocShareRole | 'owner';
  opsApplied: number;
  bytesWritten: number;
  validation?: { ok: true; warnings: string[] };
}): string {
  const body: CloudDocOpsResponse = {
    ok: true,
    doc: rowToCloudDocItem(params.doc),
    role: params.role,
    engine: 'officecli',
    syncMode: 'phase1_batch',
    opsApplied: params.opsApplied,
    bytesWritten: params.bytesWritten,
    validation: params.validation ?? { ok: true, warnings: [] },
  };
  return JSON.stringify(body);
}

export function buildExpiredOpResultJson(status: 'expired_unexecuted' | 'expired_unknown', opId: string): string {
  return JSON.stringify({ ok: false, status, opId });
}

export function buildRejectedOpResultJson(opId: string, reason: string, httpStatus: 403 | 422 = 422): string {
  return JSON.stringify({
    ok: false,
    status: 'rejected',
    error: httpStatus === 403 ? CLOUD_DOC_ERROR_CODES.ACCESS_DENIED : CLOUD_DOC_ERROR_CODES.REJECTED_BEFORE_APPLY,
    opId,
    reason,
    httpStatus,
  });
}

async function resolveActorRoleInTx(
  tx: Database,
  docId: string,
  actorUserId: string,
  fallbackRole?: CloudDocShareRole | 'owner',
): Promise<CloudDocShareRole | 'owner'> {
  const access = await resolveCloudDocAccess(tx, docId, actorUserId).catch(() => null);
  if (access?.allowed) {
    return access.isOwner ? 'owner' : access.role;
  }
  return fallbackRole ?? 'editor';
}

/**
 * Reconcile any active Phase 2 live ops when a correlated save arrives (`userdata === opId`
 * on ONLYOFFICE `status=6|2`, or `X-COOL-WOPI-ExtendedData: imcodesOpId=<opId>` on WOPI `PutFile`).
 * Collabora requires BOTH `PutFile` save proof AND client `Action_Save_Resp` ACK before finalizing.
 */
export async function reconcileLiveOpsOnSaveProofInTx(
  tx: Database,
  params: {
    doc: CloudDocRow;
    sessionKey: string;
    roomId: string;
    correlatedOpId?: string | null;
    bytes: Buffer;
    engine: 'onlyoffice' | 'collabora';
    now?: number;
  },
): Promise<DbCloudDocLiveOpRow[]> {
  const correlatedOpId = params.correlatedOpId?.trim() || '';
  if (!correlatedOpId || !params.roomId) {
    // Never attribute uncorrelated human saves or unbound rooms to open L2 operations.
    return [];
  }
  const now = params.now ?? Date.now();
  const locked = await getCloudDocLiveOpByOpIdForUpdate(tx, correlatedOpId);
  if (!locked) return [];
  if (locked.doc_id !== params.doc.id) return [];
  if (locked.editor_session_key !== params.sessionKey) return [];
  if (locked.editor_room_id !== params.roomId) return [];
  if (locked.status !== 'dispatched' && locked.status !== 'outcome_unknown') return [];

  if (testFaultHooks?.onBeforeSaveProofSql) {
    await testFaultHooks.onBeforeSaveProofSql(tx, locked.op_id, params.engine);
  }

  const target = parsePendingTargetFromResultJson(locked.result_json);
  if (!target || target.engine !== params.engine) return [];
  const cellOk = await verifyXlsxCellValueFromBytes(
    params.bytes,
    target.sheetName,
    target.cellRef,
    target.expectedValue,
  );
  if (!cellOk) return [];

  const role = await resolveActorRoleInTx(tx, params.doc.id, locked.actor_user_id, target.role);
  const appliedJson = buildAppliedLiveOpsResponseJson({
    doc: params.doc,
    role,
    engine: params.engine,
    opId: locked.op_id,
  });

  if (params.engine === 'collabora' && locked.client_ack_at == null) {
    // Save arrived BEFORE Action_Save_Resp client ACK: persist save proof cleanly and await client ACK (or PutFile+UNLOCK).
    await recordCloudDocLiveOpSaveProofPendingAckInTx(tx, {
      opId: locked.op_id,
      docId: params.doc.id,
      editorSessionKey: params.sessionKey,
      resultJson: encodePendingTargetResultJson(target, appliedJson),
      now,
    });
    return [];
  }

  const updated = await finalizeCloudDocLiveOpSaveProofInTx(tx, {
    opId: locked.op_id,
    docId: params.doc.id,
    editorSessionKey: params.sessionKey,
    resultJson: appliedJson,
    now,
  });
  return updated ? [updated] : [];
}

/**
 * Savepoint-isolated wrapper for ALL optional L2 DB writes executed inside a human save TX
 * (`status=2|6` or WOPI `PutFile`), including room-close markers, Collabora PutFile version
 * markers, and correlated save-proof reconciliation. If SAVEPOINT creation itself fails,
 * optional L2 work is skipped so the human document commit can never abort.
 */
export async function reconcileLiveOpsOnSaveProofSafeInTx(
  tx: Database,
  params: {
    doc: CloudDocRow;
    sessionKey: string;
    roomId: string;
    correlatedOpId?: string | null;
    bytes: Buffer;
    engine: 'onlyoffice' | 'collabora';
    isFinalSave?: boolean;
    now?: number;
  },
): Promise<{ transitioned: DbCloudDocLiveOpRow[]; savepointOk: boolean }> {
  const now = params.now ?? Date.now();
  try {
    await tx.execute('SAVEPOINT sp_l2_reconcile');
  } catch (err) {
    logger.warn({ err, docId: params.doc.id, engine: params.engine }, 'Could not establish SAVEPOINT for optional L2 save reconciliation; skipping cleanly');
    return { transitioned: [], savepointOk: false };
  }

  try {
    const committedVersion = Number(params.doc.doc_version) || null;
    if (params.engine === 'collabora' && committedVersion != null) {
      await recordCloudDocLiveOpPutFileVersionInTx(tx, {
        docId: params.doc.id,
        sessionKey: params.sessionKey,
        roomId: params.roomId,
        committedVersion,
        now,
      });
    }
    if (params.isFinalSave) {
      if (testFaultHooks?.onBeforeRoomCloseSql) {
        await testFaultHooks.onBeforeRoomCloseSql(tx, params.doc.id, params.engine);
      }
      await markCloudDocLiveOpsRoomClosedInTx(tx, {
        docId: params.doc.id,
        sessionKey: params.sessionKey,
        roomId: params.roomId,
        finalCommittedVersion: committedVersion,
        finalStorageKey: params.doc.storage_key,
        now,
      });
    }
    const res = params.correlatedOpId?.trim()
      ? await reconcileLiveOpsOnSaveProofInTx(tx, params)
      : [];
    await tx.execute('RELEASE SAVEPOINT sp_l2_reconcile').catch(() => {});
    return { transitioned: res, savepointOk: true };
  } catch (err) {
    await tx.execute('ROLLBACK TO SAVEPOINT sp_l2_reconcile').catch(() => {});
    logger.warn(
      { err, docId: params.doc.id, engine: params.engine },
      'L2 save/close reconciliation rolled back cleanly inside savepoint; human save preserved',
    );
    return { transitioned: [], savepointOk: false };
  }
}

export async function markCloudDocLiveOpsRoomClosedSafeInTx(
  tx: Database,
  params: {
    docId: string;
    sessionKey: string;
    roomId: string;
    engine: 'onlyoffice' | 'collabora';
    finalCommittedVersion?: number | null;
    finalStorageKey?: string | null;
    requirePutFileProof?: boolean;
    now?: number;
  },
): Promise<boolean> {
  const now = params.now ?? Date.now();
  try {
    await tx.execute('SAVEPOINT sp_l2_close');
  } catch {
    return false;
  }
  try {
    if (testFaultHooks?.onBeforeRoomCloseSql) {
      await testFaultHooks.onBeforeRoomCloseSql(tx, params.docId, params.engine);
    }
    await markCloudDocLiveOpsRoomClosedInTx(tx, {
      docId: params.docId,
      sessionKey: params.sessionKey,
      roomId: params.roomId,
      finalCommittedVersion: params.finalCommittedVersion,
      finalStorageKey: params.finalStorageKey,
      requirePutFileProof: params.requirePutFileProof,
      now,
    });
    await tx.execute('RELEASE SAVEPOINT sp_l2_close').catch(() => {});
    return true;
  } catch (err) {
    await tx.execute('ROLLBACK TO SAVEPOINT sp_l2_close').catch(() => {});
    logger.warn({ err, docId: params.docId, engine: params.engine }, 'L2 room-close mark rolled back inside savepoint');
    return false;
  }
}

/**
 * Record browser `CLOUD_DOC_LIVE_ACK { applied: true }` (`client_ack_at`).
 * For Collabora, if `server_save_confirmed_at` was already recorded by `PutFile`,
 * finalizes immediately (`applied_live` / `reconciled_applied`).
 */
export async function recordLiveClientAckAndMaybeFinalize(params: {
  db: Database;
  opId: string;
  docId: string;
  editorGeneration: number;
  editorSessionKey: string;
  editorRoomId?: string | null;
  now?: number;
}): Promise<{ row: DbCloudDocLiveOpRow | null; finalized: boolean }> {
  const now = params.now ?? Date.now();
  return runTx(params.db, async (tx) => {
    const updated = await recordCloudDocLiveOpClientAckInTx(tx, {
      opId: params.opId,
      docId: params.docId,
      editorGeneration: params.editorGeneration,
      editorSessionKey: params.editorSessionKey,
      editorRoomId: params.editorRoomId ?? null,
      now,
    });
    if (!updated) {
      return { row: null, finalized: false };
    }
    if (updated.server_save_confirmed_at != null) {
      const meta = parseLiveOpMetaFromResultJson(updated.result_json);
      let finalResultJson = meta?.pendingSaveResultJson;
      if (!finalResultJson && meta?.pendingTarget) {
        const doc = await getCloudDocByIdForUpdate(tx, params.docId);
        if (doc) {
          const role = await resolveActorRoleInTx(tx, params.docId, updated.actor_user_id, meta.pendingTarget.role);
          finalResultJson = buildAppliedLiveOpsResponseJson({
            doc,
            role,
            engine: meta.pendingTarget.engine,
            opId: updated.op_id,
          });
        }
      }
      if (finalResultJson) {
        const finalizedRow = await finalizeCloudDocLiveOpSaveProofInTx(tx, {
          opId: updated.op_id,
          docId: params.docId,
          editorSessionKey: params.editorSessionKey,
          resultJson: finalResultJson,
          now,
        });
        if (finalizedRow) {
          return { row: finalizedRow, finalized: true };
        }
      }
    }
    return { row: updated, finalized: false };
  });
}

export async function deletePreviousStorageKeyIfNotPinned(
  db: Database,
  storage: CloudDocStorage,
  docId: string,
  previousStorageKey: string,
  newStorageKey?: string,
): Promise<void> {
  if (!previousStorageKey || (newStorageKey && previousStorageKey === newStorageKey)) return;
  if (testFaultHooks?.onBeforePinQuery) {
    await testFaultHooks.onBeforePinQuery(db, docId, previousStorageKey);
  }
  const pinned = await isStorageKeyPinnedByPendingLiveProof(db, docId, previousStorageKey);
  if (pinned) return;
  await storage.delete(previousStorageKey).catch(() => {});
}

/**
 * Reconcile any active Phase 2 live ops bound to `sessionKey` after confirmed room termination
 * (`status=2|4` on ONLYOFFICE or `PutFile + UNLOCK` on WOPI): binds each op strictly to its
 * own closed room instance (`op.final_storage_key` or earliest closed session with `closed_seq > op.created_seq`),
 * verifies stored bytes at that snapshot, keeps `outcome_unknown` on transient storage read errors,
 * and cleans up resolved closed session rows & unpinned orphaned blobs only after termination settles.
 */
export async function reconcileLiveOpsOnRoomClosed(
  db: Database,
  storage: CloudDocStorage,
  params: {
    docId: string;
    sessionKey: string;
    roomId: string;
    bytesOverride?: Buffer;
    bytesOverrideStorageKey?: string;
    engine?: 'onlyoffice' | 'collabora';
    now?: number;
  },
): Promise<DbCloudDocLiveOpRow[]> {
  if (!params.roomId) return [];
  const now = params.now ?? Date.now();
  const activeOps = await listActiveCloudDocLiveOpsForDoc(db, params.docId);
  const matching = activeOps.filter(
    (op) =>
      op.editor_session_key === params.sessionKey
      && op.editor_room_id === params.roomId
      && (op.status === 'dispatched' || op.status === 'outcome_unknown'),
  );
  const closedSessionsBefore = (await listClosedEditorSessionsWithStorageKeys(db, params.docId, params.sessionKey).catch(() => []))
    .filter((s) => s.room_id === params.roomId);
  if (matching.length === 0) {
    if (closedSessionsBefore.length > 0 && !activeOps.some((op) => op.editor_room_id === params.roomId)) {
      await deleteResolvedClosedEditorSessions(db, params.docId, params.roomId).catch(() => {});
      await pruneUnpinnedClosedKeys(db, storage, params.docId, closedSessionsBefore.map((s) => s.final_storage_key));
    }
    return [];
  }

  const transitioned: DbCloudDocLiveOpRow[] = [];
  const candidatePruneKeys = new Set<string>();
  const cachedBytesByKey = new Map<string, Buffer>();

  for (const candidate of matching) {
    const sessionProof = await findMatchingClosedSessionProofForOp(db, candidate).catch(() => null);
    const proofClosedAt = sessionProof?.closed_at != null ? Number(sessionProof.closed_at) : null;
    const proofVersion = sessionProof?.final_committed_version ?? null;
    const opClosedAt = candidate.room_closed_at != null ? Number(candidate.room_closed_at) : null;
    if (opClosedAt == null && proofClosedAt == null) {
      continue;
    }

    const immutableProofKey = candidate.final_storage_key ?? sessionProof?.final_storage_key ?? null;
    const usingImmutableProofKey = Boolean(params.bytesOverride || immutableProofKey);
    if (immutableProofKey) {
      candidatePruneKeys.add(immutableProofKey);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let preReadDoc: CloudDocRow | null = null;
      let preReadBytes: Buffer | null = null;

      if (immutableProofKey) {
        if (cachedBytesByKey.has(immutableProofKey)) {
          preReadBytes = cachedBytesByKey.get(immutableProofKey)!;
        } else if (
          params.bytesOverride
          && params.bytesOverrideStorageKey
          && immutableProofKey === params.bytesOverrideStorageKey
        ) {
          preReadBytes = params.bytesOverride;
          cachedBytesByKey.set(immutableProofKey, preReadBytes);
        } else {
          try {
            preReadBytes = await storage.read(immutableProofKey);
            cachedBytesByKey.set(immutableProofKey, preReadBytes);
          } catch (err) {
            logger.warn(
              { err, docId: params.docId, sessionKey: params.sessionKey, opId: candidate.op_id, storageKey: immutableProofKey },
              'Transient failure reading immutable room-close storage key; keeping outcome_unknown for retry',
            );
            break;
          }
        }
      } else if (params.bytesOverride) {
        preReadBytes = params.bytesOverride;
      } else {
        preReadDoc = await db.queryOne<CloudDocRow>(
          `SELECT * FROM cloud_docs WHERE id = $1`,
          [params.docId],
        );
        if (!preReadDoc) break;
        try {
          preReadBytes = await storage.read(preReadDoc.storage_key);
        } catch (err) {
          logger.warn(
            { err, docId: params.docId, sessionKey: params.sessionKey, opId: candidate.op_id, storageKey: preReadDoc.storage_key },
            'Transient failure reading closed document storage key; keeping outcome_unknown for retry',
          );
          break;
        }
      }

      let retryStorageChanged = false;
      const updated = await runTx(db, async (tx) => {
        const lockedDoc = await getCloudDocByIdForUpdate(tx, params.docId);
        if (!lockedDoc) return null;
        if (!usingImmutableProofKey && preReadDoc && lockedDoc.storage_key !== preReadDoc.storage_key) {
          retryStorageChanged = true;
          return null;
        }

        const lockedOp = await getCloudDocLiveOpByOpIdForUpdate(tx, candidate.op_id);
        const lockedOpClosedAt = lockedOp?.room_closed_at != null ? Number(lockedOp.room_closed_at) : null;
        if (
          !lockedOp
          || (lockedOpClosedAt == null && proofClosedAt == null)
          || lockedOp.editor_session_key !== params.sessionKey
          || lockedOp.editor_room_id !== params.roomId
          || (lockedOp.status !== 'dispatched' && lockedOp.status !== 'outcome_unknown')
        ) {
          return null;
        }
        if (
          !usingImmutableProofKey
          && lockedOp.final_committed_version != null
          && Number(lockedDoc.doc_version) !== Number(lockedOp.final_committed_version)
        ) {
          return null;
        }

        const target = parsePendingTargetFromResultJson(lockedOp.result_json);
        let matches = false;
        if (target && preReadBytes) {
          matches = await verifyXlsxCellValueFromBytes(
            preReadBytes,
            target.sheetName,
            target.cellRef,
            target.expectedValue,
          );
        }
        const role = await resolveActorRoleInTx(tx, params.docId, lockedOp.actor_user_id, target?.role);
        const engine = params.engine ?? target?.engine ?? sessionProof?.engine ?? 'onlyoffice';
        const nextStatus = matches ? 'reconciled_applied' : 'expired_unknown';
        const resultJson = matches
          ? buildAppliedLiveOpsResponseJson({
              doc: lockedDoc,
              role,
              engine,
              opId: lockedOp.op_id,
            })
          : buildExpiredOpResultJson('expired_unknown', lockedOp.op_id);

        return reconcileCloudDocLiveOpOnRoomCloseInTx(tx, {
          opId: lockedOp.op_id,
          docId: params.docId,
          editorSessionKey: params.sessionKey,
          nextStatus,
          resultJson,
          roomClosedAt: lockedOpClosedAt ?? proofClosedAt,
          finalCommittedVersion: lockedOp.final_committed_version ?? proofVersion,
          finalStorageKey: immutableProofKey,
          now,
        });
      });

      if (retryStorageChanged) continue;
      if (updated) transitioned.push(updated);
      break;
    }
  }

  if (transitioned.length > 0) {
    await deleteResolvedClosedEditorSessions(db, params.docId, params.roomId).catch(() => {});
    await pruneUnpinnedClosedKeys(db, storage, params.docId, [
      ...candidatePruneKeys,
      ...closedSessionsBefore.map((s) => s.final_storage_key),
    ]);
  }

  return transitioned;
}

async function pruneUnpinnedClosedKeys(
  db: Database,
  storage: CloudDocStorage,
  docId: string,
  keys: Array<string | null | undefined>,
): Promise<void> {
  const unique = new Set(keys.filter((k): k is string => Boolean(k)));
  if (unique.size === 0) return;
  const liveDoc = await db.queryOne<{ storage_key: string }>(
    `SELECT storage_key FROM cloud_docs WHERE id = $1`,
    [docId],
  ).catch(() => null);
  for (const key of unique) {
    if (!liveDoc || liveDoc.storage_key === key) continue;
    const stillPinned = await isStorageKeyPinnedByPendingLiveProof(db, docId, key).catch(() => true);
    if (!stillPinned) {
      await storage.delete(key).catch(() => {});
    }
  }
}

/**
 * Dual-token atomic commit (`TX 2`) for `fallback_in_progress`:
 * locks `cloud_docs FOR UPDATE` -> `cloud_doc_live_ops FOR UPDATE`, requiring BOTH `cloud_docs` CAS
 * and `cloud_doc_live_ops` CAS (`fallback_lease_token` + `fallback_lease_expires_at >= now`) to match;
 * otherwise throws `FallbackTx2RollbackError` to force full rollback (zero split commit!).
 */
export async function commitFallbackPhase1WithSharedTx2(params: {
  db: Database;
  doc: CloudDocRow;
  opId: string;
  leaseToken: string;
  leaseEpoch: number;
  expectedVersion: number;
  currentSaveSeq: number;
  newStorageKey: string;
  sizeBytes: number;
  contentSha256: string;
  autoAiSummary?: string;
  role: CloudDocShareRole | 'owner';
  opsApplied: number;
  validation?: { ok: true; warnings: string[] };
  now?: number;
}): Promise<{ doc: CloudDocRow; op: DbCloudDocLiveOpRow }> {
  const now = params.now ?? Date.now();
  return runTx(params.db, async (tx) => {
    const lockedDoc = await getCloudDocByIdForUpdate(tx, params.doc.id);
    if (!lockedDoc) {
      throw new FallbackTx2RollbackError('not_found');
    }
    const lockedOp = await getCloudDocLiveOpByOpIdForUpdate(tx, params.opId);
    if (!lockedOp) {
      throw new FallbackTx2RollbackError('not_found');
    }

    if (testFaultHooks?.onBeforeFallbackTx2Commit) {
      await testFaultHooks.onBeforeFallbackTx2Commit(params.opId);
    }

    const docCommit = await commitCloudDocContentWithLeaseInTx(tx, {
      docId: params.doc.id,
      userId: params.doc.user_id,
      expectedVersion: params.expectedVersion,
      bumpVersion: true,
      bumpSaveSeq: false,
      currentSaveSeq: params.currentSaveSeq,
      leaseToken: params.leaseToken,
      leaseEpoch: params.leaseEpoch,
      now,
      newStorageKey: params.newStorageKey,
      sizeBytes: params.sizeBytes,
      contentSha256: params.contentSha256,
      ...(params.autoAiSummary !== undefined ? { autoAiSummary: params.autoAiSummary } : {}),
    });
    if (docCommit.status !== 'committed') {
      throw new FallbackTx2RollbackError('conflict');
    }

    const resultJson = buildFallbackPhase1OpsResponseJson({
      doc: docCommit.doc,
      role: params.role,
      opsApplied: params.opsApplied,
      bytesWritten: params.sizeBytes,
      validation: params.validation,
    });
    const opCommit = await commitCloudDocLiveOpFallbackPhase1WithLeaseInTx(tx, {
      opId: params.opId,
      leaseToken: params.leaseToken,
      resultJson,
      now,
    });
    if (!opCommit) {
      throw new FallbackTx2RollbackError('conflict');
    }

    return { doc: docCommit.doc, op: opCommit };
  });
}

/**
 * Begin `fallback_in_progress` `TX 1`: acquires `cloud_docs` write lease matching `fallback_lease_token`,
 * writes `staged_storage_key`, `fallback_lease_token`, `fallback_lease_expires_at` BEFORE calling OfficeCLI / TX 2.
 */
export async function beginFallbackInProgressTx1(params: {
  db: Database;
  docId: string;
  actorUserId: string;
  officeEngine?: OfficeEngine;
  expectedVersion?: number;
  idempotencyKey: string;
  requestDigest: string;
  opId: string;
  stagedStorageKey?: string;
  leaseExpiresAt: number;
  opsApplied: number;
  role?: CloudDocShareRole | 'owner';
  now?: number;
}): Promise<
  | { ok: false; reason: 'not_found' | 'access_denied' | 'version_conflict' | 'write_in_progress' | 'editor_session_active' | 'live_op_in_flight' | 'invalid_version'; currentVersion?: number }
  | { ok: false; reason: 'idempotency_hit'; existing: DbCloudDocLiveOpRow }
  | { ok: false; reason: 'idempotency_conflict' }
  | { ok: true; current: CloudDocRow; currentVersion: number; currentSaveSeq: number; stagedStorageKey: string; leaseToken: string; nextLeaseEpoch: number; role: CloudDocShareRole | 'owner'; op: DbCloudDocLiveOpRow }
> {
  if (testFaultHooks?.onBeforeFallbackTx1Lock) {
    await testFaultHooks.onBeforeFallbackTx1Lock(params.docId);
  }
  const now = params.now ?? Date.now();
  return runTx(params.db, async (tx) => {
    const lockedDoc = await getCloudDocByIdForUpdate(tx, params.docId);
    if (!lockedDoc) return { ok: false as const, reason: 'not_found' as const };
    const existingByKey = await findCloudDocLiveOpByIdempotencyKey(tx, params.docId, params.actorUserId, params.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.request_digest !== params.requestDigest) {
        return { ok: false as const, reason: 'idempotency_conflict' as const };
      }
      return { ok: false as const, reason: 'idempotency_hit' as const, existing: existingByKey };
    }
    const liveAccess = await resolveCloudDocAccess(tx, params.docId, params.actorUserId);
    if (!liveAccess.allowed) {
      return { ok: false as const, reason: 'not_found' as const };
    }
    if (liveAccess.role !== 'editor') {
      return { ok: false as const, reason: 'access_denied' as const };
    }
    const currentVersion = Number(lockedDoc.doc_version);
    if (!Number.isFinite(currentVersion) || currentVersion < 1) {
      return { ok: false as const, reason: 'invalid_version' as const };
    }
    if (params.expectedVersion !== undefined && params.expectedVersion !== currentVersion) {
      return { ok: false as const, reason: 'version_conflict' as const, currentVersion };
    }
    if (Number(lockedDoc.write_lease_expires_at ?? 0) > now) {
      return { ok: false as const, reason: 'write_in_progress' as const };
    }
    const existingActive = await listActiveCloudDocLiveOpsForDoc(tx, params.docId);
    if (existingActive.some((r) => r.op_id !== params.opId)) {
      return { ok: false as const, reason: 'live_op_in_flight' as const };
    }
    const activeLocks = await listActiveWopiLocksForDoc(tx, params.docId, now);
    if (activeLocks.length > 0 && (params.officeEngine !== 'collabora'
      || !(await clearAbandonedCloudDocWopiLocksInTx(tx, params.docId, activeLocks, now)))) {
      return { ok: false as const, reason: 'editor_session_active' as const };
    }

    const effectiveRole: CloudDocShareRole | 'owner' = liveAccess.isOwner ? 'owner' : 'editor';
    const nextVersion = currentVersion + 1;
    const stagedStorageKey = params.stagedStorageKey ?? buildCloudDocStorageKey(lockedDoc.user_id, lockedDoc.id, nextVersion);
    const currentSaveSeq = Number(lockedDoc.save_seq ?? 0) || 0;
    const leaseToken = randomUUID();
    const nextLeaseEpoch = (Number(lockedDoc.write_lease_epoch ?? 0) || 0) + 1;
    await acquireCloudDocWriteLeaseInTx(tx, {
      docId: lockedDoc.id,
      leaseToken,
      nextLeaseEpoch,
      leaseExpiresAt: params.leaseExpiresAt,
    });

    const existingOp = await getCloudDocLiveOpByOpIdForUpdate(tx, params.opId);
    let opRow: DbCloudDocLiveOpRow | null = null;
    if (existingOp) {
      opRow = await tx.queryOne<DbCloudDocLiveOpRow>(
        `UPDATE cloud_doc_live_ops
         SET status = 'fallback_in_progress',
             fallback_lease_token = $2,
             fallback_lease_expires_at = $3,
             staged_storage_key = $4,
             updated_at = $5
         WHERE op_id = $1
         RETURNING *`,
        [params.opId, leaseToken, params.leaseExpiresAt, stagedStorageKey, now],
      );
    } else {
      opRow = await tx.queryOne<DbCloudDocLiveOpRow>(
        `INSERT INTO cloud_doc_live_ops (
           doc_id, actor_user_id, idempotency_key, expected_version, request_digest,
           op_id, status, dispatch_deadline_at,
           fallback_lease_token, fallback_lease_expires_at, staged_storage_key, result_json,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, 'fallback_in_progress', $7,
           $8, $9, $10, $11,
           $12, $12
         )
         RETURNING *`,
        [
          params.docId,
          params.actorUserId,
          params.idempotencyKey,
          currentVersion,
          params.requestDigest,
          params.opId,
          now,
          leaseToken,
          params.leaseExpiresAt,
          stagedStorageKey,
          JSON.stringify({ opsApplied: params.opsApplied, role: effectiveRole }),
          now,
        ],
      );
    }
    if (!opRow) {
      throw new Error('Failed to enter fallback_in_progress');
    }
    return {
      ok: true as const,
      current: lockedDoc,
      currentVersion,
      currentSaveSeq,
      stagedStorageKey,
      leaseToken,
      nextLeaseEpoch,
      role: effectiveRole,
      op: opRow,
    };
  });
}

export async function rollbackPreMutationFallbackTx1(
  db: Database,
  docId: string,
  opId: string,
  leaseToken: string,
): Promise<void> {
  await runTx(db, async (tx) => {
    await getCloudDocByIdForUpdate(tx, docId);
    await deletePreMutationFallbackLiveOpInTx(tx, opId, leaseToken);
    await revokeExpiredFallbackWriteLeaseInTx(tx, docId, leaseToken);
  });
}

/**
 * Stale `fallback_in_progress` recovery (§E.2 #3):
 * Acquires the SAME `cloud_docs FOR UPDATE` -> `cloud_doc_live_ops FOR UPDATE` lock order as `TX 2`.
 * 1. If `cloud_docs.storage_key === op.staged_storage_key` -> `TX 2` already committed; recovers `'fallback_phase1'`.
 * 2. Else revokes write lease + transitions `'expired_unexecuted'` inside the TX -> COMMITS -> and ONLY AFTER COMMIT unlinks unused `staged_storage_key`.
 */
export async function recoverStaleFallbackInProgress(
  db: Database,
  storage: CloudDocStorage,
  opId: string,
  now = Date.now(),
): Promise<{ status: 'recovered_phase1' | 'expired_unexecuted' | 'noop'; op: DbCloudDocLiveOpRow | null }> {
  const preRow = await db.queryOne<DbCloudDocLiveOpRow>(
    `SELECT * FROM cloud_doc_live_ops WHERE op_id = $1`,
    [opId],
  );
  if (!preRow) return { status: 'noop', op: null };

  let stagedToUnlinkAfterCommit: string | null = null;
  const txOutcome = await runTx(db, async (tx) => {
    const lockedDoc = await getCloudDocByIdForUpdate(tx, preRow.doc_id);
    const lockedOp = await getCloudDocLiveOpByOpIdForUpdate(tx, opId);
    if (!lockedOp || lockedOp.status !== 'fallback_in_progress') {
      return { status: 'noop' as const, op: lockedOp };
    }
    const leaseExp = Number(lockedOp.fallback_lease_expires_at ?? 0);
    if (leaseExp >= now) {
      return { status: 'noop' as const, op: lockedOp };
    }
    const leaseToken = lockedOp.fallback_lease_token ?? '';
    if (lockedDoc && lockedOp.staged_storage_key && lockedDoc.storage_key === lockedOp.staged_storage_key) {
      const role = await resolveActorRoleInTx(tx, preRow.doc_id, lockedOp.actor_user_id);
      const recoveredJson = buildFallbackPhase1OpsResponseJson({
        doc: lockedDoc,
        role,
        opsApplied: 1,
        bytesWritten: Number(lockedDoc.size_bytes ?? 0) || 0,
      });
      if (leaseToken && lockedDoc.write_lease_token === leaseToken) {
        await revokeExpiredFallbackWriteLeaseInTx(tx, lockedDoc.id, leaseToken);
      }
      const recovered = await recoverCommittedFallbackPhase1InTx(tx, {
        opId,
        leaseToken,
        resultJson: recoveredJson,
        now,
      });
      return { status: 'recovered_phase1' as const, op: recovered };
    }

    if (lockedDoc && leaseToken) {
      await revokeExpiredFallbackWriteLeaseInTx(tx, lockedDoc.id, leaseToken);
    }
    const expiredJson = buildExpiredOpResultJson('expired_unexecuted', opId);
    const expired = await expireFallbackInProgressOpInTx(tx, {
      opId,
      leaseToken,
      resultJson: expiredJson,
      now,
    });
    if (expired && lockedOp.staged_storage_key && lockedOp.staged_storage_key !== lockedDoc?.storage_key) {
      stagedToUnlinkAfterCommit = lockedOp.staged_storage_key;
    }
    return { status: expired ? ('expired_unexecuted' as const) : ('noop' as const), op: expired ?? lockedOp };
  });

  if (stagedToUnlinkAfterCommit) {
    await storage.delete(stagedToUnlinkAfterCommit).catch(() => {});
  }
  return txOutcome;
}

export async function resolveAmbiguousFallbackTx2(params: {
  db: Database;
  storage: CloudDocStorage;
  docId: string;
  opId: string;
  leaseToken: string;
  leaseEpoch: number;
  previousStorageKey: string;
  stagedStorageKey: string;
  opsApplied: number;
  validation?: { ok: true; warnings: string[] };
  now?: number;
}): Promise<CloudDocOpsResponse | null> {
  const now = params.now ?? Date.now();
  const committed = await runTx(params.db, async (tx) => {
    const lockedDoc = await getCloudDocByIdForUpdate(tx, params.docId);
    const lockedOp = await getCloudDocLiveOpByOpIdForUpdate(tx, params.opId);
    if (!lockedDoc || !lockedOp) return null;
    if (lockedDoc.storage_key === params.stagedStorageKey) {
      const role = await resolveActorRoleInTx(tx, params.docId, lockedOp.actor_user_id);
      const resultJson = buildFallbackPhase1OpsResponseJson({
        doc: lockedDoc,
        role,
        opsApplied: params.opsApplied,
        bytesWritten: Number(lockedDoc.size_bytes ?? 0) || 0,
        validation: params.validation,
      });
      await revokeExpiredFallbackWriteLeaseInTx(tx, params.docId, params.leaseToken);
      await recoverCommittedFallbackPhase1InTx(tx, {
        opId: params.opId,
        leaseToken: params.leaseToken,
        resultJson,
        now,
      });
      return JSON.parse(resultJson) as CloudDocOpsResponse;
    }
    return null;
  });
  if (committed) {
    if (params.previousStorageKey !== params.stagedStorageKey) {
      await deletePreviousStorageKeyIfNotPinned(params.db, params.storage, params.docId, params.previousStorageKey, params.stagedStorageKey).catch(() => {});
    }
    return committed;
  }
  const liveKey = await params.storage.exists(params.stagedStorageKey).catch(() => false);
  if (liveKey && params.previousStorageKey !== params.stagedStorageKey) {
    await params.storage.delete(params.stagedStorageKey).catch(() => {});
  }
  await revokeExpiredFallbackWriteLeaseInTx(params.db, params.docId, params.leaseToken).catch(() => {});
  await expireFallbackInProgressOpInTx(params.db, {
    opId: params.opId,
    leaseToken: params.leaseToken,
    resultJson: buildExpiredOpResultJson('expired_unexecuted', params.opId),
    now,
  }).catch(() => {});
  return null;
}

async function processExpiredLiveOp(
  db: Database,
  storage: CloudDocStorage,
  op: DbCloudDocLiveOpRow,
  now: number,
  transitioned: DbCloudDocLiveOpRow[],
): Promise<void> {
  if (op.status === 'pending_dispatch') {
    const deadline = Number(op.dispatch_deadline_at ?? 0);
    if (deadline < now) {
      const expired = await expirePendingCloudDocLiveOpCas(db, {
        opId: op.op_id,
        now,
        resultJson: buildExpiredOpResultJson('expired_unexecuted', op.op_id),
      });
      if (expired) {
        transitioned.push(expired);
        return;
      }
    }
  }

  if (op.status === 'dispatched') {
    const ackDeadline = Number(op.dispatched_ack_deadline_at ?? 0);
    if (ackDeadline > 0 && ackDeadline < now) {
      const timedOut = await markDispatchedCloudDocLiveOpTimedOutCas(db, {
        opId: op.op_id,
        now,
      });
      if (timedOut) {
        transitioned.push(timedOut);
      }
    }
  }

  if (op.status === 'fallback_in_progress') {
    const leaseExp = Number(op.fallback_lease_expires_at ?? 0);
    if (leaseExp > 0 && leaseExp < now) {
      const recovered = await recoverStaleFallbackInProgress(db, storage, op.op_id, now);
      if (recovered.op && recovered.status !== 'noop') {
        transitioned.push(recovered.op);
      }
    }
  }
}

async function processOpenUnknownLiveOp(
  db: Database,
  storage: CloudDocStorage,
  op: DbCloudDocLiveOpRow,
  _env: Pick<Env, 'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED' | 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY' | 'ONLYOFFICE_INTERNAL_URL'> | undefined,
  now: number,
  transitioned: DbCloudDocLiveOpRow[],
): Promise<void> {
  if (op.status !== 'outcome_unknown' || !op.editor_session_key || !op.editor_room_id) return;
  const target = parsePendingTargetFromResultJson(op.result_json);
  const closedSessionProof = op.room_closed_at == null
    ? await findMatchingClosedSessionProofForOp(db, op).catch(() => null)
    : null;
  if (op.room_closed_at == null && closedSessionProof?.closed_at == null) {
    // Only an explicit verified room termination event matching this op's room instance
    // (ONLYOFFICE status=2|4 or Collabora PutFile+UNLOCK) may reconcile an
    // outcome_unknown op against stored bytes.
    return;
  }
  const closed = await reconcileLiveOpsOnRoomClosed(db, storage, {
    docId: op.doc_id,
    sessionKey: op.editor_session_key,
    roomId: op.editor_room_id,
    engine: target?.engine ?? closedSessionProof?.engine,
    now,
  });
  transitioned.push(...closed);
}

/**
 * Any-pod durable timeout & crash recovery sweep for `pending_dispatch`, `dispatched`,
 * `fallback_in_progress`, and closed-room `outcome_unknown`.
 * Paginates expired items separately from open `outcome_unknown` items so long-lived open
 * unknown rows can never starve expired pending/dispatched/fallback recovery.
 */
export async function reconcileStaleCloudDocLiveOps(
  db: Database,
  storage: CloudDocStorage,
  docIdOrNull: string | null,
  env?: Pick<Env, 'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED' | 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY' | 'ONLYOFFICE_INTERNAL_URL'>,
  now = Date.now(),
): Promise<DbCloudDocLiveOpRow[]> {
  const transitioned: DbCloudDocLiveOpRow[] = [];

  if (docIdOrNull) {
    const docOps = await listActiveCloudDocLiveOpsForDoc(db, docIdOrNull);
    for (const op of docOps) {
      await processExpiredLiveOp(db, storage, op, now, transitioned);
      await processOpenUnknownLiveOp(db, storage, op, env, now, transitioned);
    }
    return transitioned;
  }

  // Phase A: drain ALL expired pending_dispatch / dispatched / fallback_in_progress rows via keyset cursor
  let expUpdatedAt = 0;
  let expOpId = '';
  for (let page = 0; page < 50; page += 1) {
    const expiredBatch = await listExpiredCloudDocLiveOpsBatch(db, now, expUpdatedAt, expOpId, 100);
    if (expiredBatch.length === 0) break;
    for (const op of expiredBatch) {
      await processExpiredLiveOp(db, storage, op, now, transitioned);
    }
    const last = expiredBatch[expiredBatch.length - 1]!;
    expUpdatedAt = Number(last.updated_at);
    expOpId = last.op_id;
    if (expiredBatch.length < 100) break;
  }

  // Phase B: paginate ALL open outcome_unknown rows separately via keyset cursor
  let unkUpdatedAt = 0;
  let unkOpId = '';
  for (let page = 0; page < 50; page += 1) {
    const unkBatch = await listOpenOutcomeUnknownOpsBatch(db, unkUpdatedAt, unkOpId, 100);
    if (unkBatch.length === 0) break;
    for (const op of unkBatch) {
      await processOpenUnknownLiveOp(db, storage, op, env, now, transitioned);
    }
    const last = unkBatch[unkBatch.length - 1]!;
    unkUpdatedAt = Number(last.updated_at);
    unkOpId = last.op_id;
    if (unkBatch.length < 100) break;
  }

  return transitioned;
}
