import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateRaw as deflateRawCallback } from 'node:zlib';

const deflateRawAsync = promisify(deflateRawCallback);
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import type { Env } from '../env.js';
import { randomHex, sha256Hex, signJwt, verifyJwt } from '../security/crypto.js';
import { authFailureResponse, resolveAuthOutcome } from '../security/authorization.js';
import { evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import {
  getDocumentShareById,
  isPathWithinSharedFolder,
  normalizeDocumentSharePath,
  resolveClientDeviceCredential,
  resolveEffectiveDocumentAccess,
  getOnlyOfficeRoomRecord,
  upsertOnlyOfficeRoomRecord,
  deleteOnlyOfficeRoomRecord,
  getOnlyOfficeCommitJournalRecord,
  clearOnlyOfficeCommitJournalRecord,
  claimOnlyOfficeCommitOwner,
  commitOnlyOfficeRoom,
  releaseOnlyOfficeCommitClaim,
  type DocumentShareRole,
  type EffectiveDocumentAccess,
  type OnlyOfficeCommitJournalRow,
} from '../db/document-sharing.js';
import { shareTargetFromSessionName } from '../db/tab-sharing.js';
import { resolveHttpShareAccess, resolveHttpShareAccessForCoveredSession } from './share-http-auth.js';
import type { Database } from '../db/client.js';
import { WsBridge } from '../ws/bridge.js';
import { FS_READ_ERROR_CODES } from '../../../shared/fs-read-error-codes.js';
import { FS_GENERIC_ERROR_CODES } from '../../../shared/fs-error-codes.js';
import { CLOUD_DOCS_MAX_UPLOAD_BYTES, isInternalUploadTempFilePath, isMarkdownFilePath } from '../../../shared/cloud-docs.js';
import { attachmentContentDisposition } from '../../../shared/attachment-delivery.js';
import { buildOnlyOfficeEditorPresentation, parseOnlyOfficeMobileParam } from '../../../shared/onlyoffice-service.js';
import { upsertRecentDocument } from '../db/cloud-docs.js';
import { PayloadTooLargeError, readResponseBytesBounded } from '../util/bounded-stream.js';

export const onlyofficeRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

export const DOC_DEVICE_COOKIE = 'imcodes_doc_device';

export interface OnlyOfficeDocumentMeta {
  ext: string;
  fileType: string;
  documentType: 'word' | 'cell' | 'slide' | 'pdf';
  mimeType: string;
  isEditable: boolean;
  isBinary: boolean;
}

const EXTENSION_META: Record<string, Omit<OnlyOfficeDocumentMeta, 'ext'>> = {
  '.docx': {
    fileType: 'docx',
    documentType: 'word',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    isEditable: true,
    isBinary: true,
  },
  '.doc': {
    fileType: 'doc',
    documentType: 'word',
    mimeType: 'application/msword',
    isEditable: true,
    isBinary: true,
  },
  '.odt': {
    fileType: 'odt',
    documentType: 'word',
    mimeType: 'application/vnd.oasis.opendocument.text',
    isEditable: true,
    isBinary: true,
  },
  '.rtf': {
    fileType: 'rtf',
    documentType: 'word',
    mimeType: 'application/rtf',
    isEditable: true,
    isBinary: false,
  },
  '.txt': {
    fileType: 'txt',
    documentType: 'word',
    mimeType: 'text/plain; charset=utf-8',
    isEditable: true,
    isBinary: false,
  },
  '.md': {
    fileType: 'md',
    documentType: 'word',
    mimeType: 'text/markdown; charset=utf-8',
    isEditable: true,
    isBinary: false,
  },
  '.xlsx': {
    fileType: 'xlsx',
    documentType: 'cell',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    isEditable: true,
    isBinary: true,
  },
  '.xls': {
    fileType: 'xls',
    documentType: 'cell',
    mimeType: 'application/vnd.ms-excel',
    isEditable: true,
    isBinary: true,
  },
  '.ods': {
    fileType: 'ods',
    documentType: 'cell',
    mimeType: 'application/vnd.oasis.opendocument.spreadsheet',
    isEditable: true,
    isBinary: true,
  },
  '.csv': {
    fileType: 'csv',
    documentType: 'cell',
    mimeType: 'text/csv; charset=utf-8',
    isEditable: true,
    isBinary: false,
  },
  '.pptx': {
    fileType: 'pptx',
    documentType: 'slide',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    isEditable: true,
    isBinary: true,
  },
  '.ppt': {
    fileType: 'ppt',
    documentType: 'slide',
    mimeType: 'application/vnd.ms-powerpoint',
    isEditable: true,
    isBinary: true,
  },
  '.odp': {
    fileType: 'odp',
    documentType: 'slide',
    mimeType: 'application/vnd.oasis.opendocument.presentation',
    isEditable: true,
    isBinary: true,
  },
  '.pdf': {
    fileType: 'pdf',
    documentType: 'pdf',
    mimeType: 'application/pdf',
    isEditable: false,
    isBinary: true,
  },
};

export function getOnlyOfficeDocumentMeta(filePath: string): OnlyOfficeDocumentMeta | null {
  const ext = path.posix.extname(filePath).toLowerCase();
  const entry = EXTENSION_META[ext];
  if (!entry) return null;
  return { ext, ...entry };
}

export function resolveOnlyOfficeJwtSecret(env: Pick<Env, 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY'>): string {
  const explicit = env.ONLYOFFICE_JWT_SECRET?.trim();
  if (explicit) return explicit;
  return createHmac('sha256', env.JWT_SIGNING_KEY).update('imcodes-onlyoffice-jwt-secret').digest('hex');
}

export interface VerifyOnlyOfficeFileJwtBinding {
  expectedDocToken: string;
  routeKind: 'server_file' | 'cloud_doc_file';
  expectedServerId?: string;
}

export function verifyOnlyOfficeRequestBearerJwt(
  authHeader: string | undefined,
  env: Pick<Env, 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY' | 'SERVER_URL' | 'ONLYOFFICE_PUBLIC_URL' | 'ONLYOFFICE_INTERNAL_URL'>,
  binding: VerifyOnlyOfficeFileJwtBinding,
): boolean {
  if (!authHeader?.startsWith('Bearer ')) return false;
  const ooSecret = resolveOnlyOfficeJwtSecret(env);
  const verified = verifyJwt(authHeader.slice(7), ooSecret);
  if (!verified) return false;
  const hasPayloadWrapper =
    verified.payload !== undefined &&
    typeof verified.payload === 'object' &&
    verified.payload !== null &&
    !Array.isArray(verified.payload);
  const nested = hasPayloadWrapper
    ? (verified.payload as Record<string, unknown>)
    : verified;
  for (const obj of hasPayloadWrapper ? [verified, nested] : [verified]) {
    if (
      obj.tokenKind === 'editor_config' ||
      obj.editorConfig !== undefined ||
      obj.document !== undefined
    ) {
      return false;
    }
  }
  const topOpRaw = verified.operation;
  const nestedOpRaw = hasPayloadWrapper ? nested.operation : undefined;
  if (topOpRaw !== undefined && (typeof topOpRaw !== 'string' || !topOpRaw.trim())) {
    return false;
  }
  if (nestedOpRaw !== undefined && (typeof nestedOpRaw !== 'string' || !nestedOpRaw.trim())) {
    return false;
  }
  const topOp = typeof topOpRaw === 'string' ? topOpRaw.trim().toLowerCase() : undefined;
  const nestedOp = typeof nestedOpRaw === 'string' ? nestedOpRaw.trim().toLowerCase() : undefined;
  if (topOp !== undefined && nestedOp !== undefined && topOp !== nestedOp) {
    return false;
  }
  const effectiveOp = topOp ?? nestedOp;
  if (effectiveOp !== undefined && effectiveOp !== 'download') {
    return false;
  }
  if (typeof nested.url !== 'string' || !nested.url.trim()) {
    return false;
  }

  let signedUrl: URL;
  try {
    signedUrl = new URL(nested.url.trim());
  } catch {
    return false;
  }
  if ((signedUrl.protocol !== 'http:' && signedUrl.protocol !== 'https:') || signedUrl.username || signedUrl.password) {
    return false;
  }
  const decodedPath = (() => {
    try {
      return decodeURIComponent(signedUrl.pathname);
    } catch {
      return signedUrl.pathname;
    }
  })();
  if (decodedPath.split('/').some((seg) => seg === '..')) {
    return false;
  }

  const candidateBases = [
    (env.SERVER_URL || 'http://localhost:19138').replace(/\/+$/, ''),
    env.ONLYOFFICE_PUBLIC_URL?.trim().replace(/\/+$/, ''),
    env.ONLYOFFICE_INTERNAL_URL?.trim().replace(/\/+$/, ''),
  ].filter((v): v is string => Boolean(v));

  let matchedRelPath: string | null = null;
  for (const rawBase of candidateBases) {
    try {
      const base = new URL(rawBase);
      if (isUrlUnderTrustedBase(signedUrl, base)) {
        const basePath = base.pathname.replace(/\/$/, '');
        matchedRelPath = signedUrl.pathname.slice(basePath.length);
        break;
      }
    } catch {
      // Ignore malformed optional URL config entries
    }
  }
  if (!matchedRelPath) return false;

  const expectedPaths =
    binding.routeKind === 'cloud_doc_file'
      ? [
          `/api/cloud-docs/onlyoffice/file/${binding.expectedDocToken}`,
          `/cloud-docs/onlyoffice/file/${binding.expectedDocToken}`,
        ]
      : [
          `/api/onlyoffice/file/${binding.expectedDocToken}`,
          `/onlyoffice/file/${binding.expectedDocToken}`,
          ...(binding.expectedServerId
            ? [
                `/api/server/${binding.expectedServerId}/onlyoffice/file/${binding.expectedDocToken}`,
                `/server/${binding.expectedServerId}/onlyoffice/file/${binding.expectedDocToken}`,
              ]
            : []),
        ];
  if (!expectedPaths.includes(matchedRelPath)) {
    return false;
  }

  if (binding.routeKind === 'server_file' && binding.expectedServerId) {
    const urlServerId = signedUrl.searchParams.get('serverId');
    if (urlServerId && urlServerId !== binding.expectedServerId) {
      return false;
    }
  }

  return true;
}

interface DocumentVersionState {
  currentConfirmedHash?: string;
  committedHash?: string;
  lastForceSavedHash?: string | null;
  sessionEpoch: number;
  commitSeq: number;
  activeKey: string;
  active?: boolean;
  updatedAt: number;
}

function getAuthoritativeHash(state: DocumentVersionState): string {
  return state.currentConfirmedHash || state.lastForceSavedHash || state.committedHash || '';
}

async function loadPersistentRoomFromDb(
  db: Database | undefined,
  serverId: string,
  normalizedPath: string,
): Promise<DocumentVersionState | null> {
  if (!db) return null;
  const row = await getOnlyOfficeRoomRecord(db, serverId, normalizedPath);
  if (!row) return null;
  return {
    currentConfirmedHash: row.current_confirmed_hash,
    committedHash: row.committed_hash,
    lastForceSavedHash: row.last_force_saved_hash,
    sessionEpoch: row.session_epoch,
    commitSeq: row.commit_seq,
    activeKey: row.active_key,
    active: row.active,
    updatedAt: row.updated_at,
  };
}

async function savePersistentRoomToDb(
  db: Database | undefined,
  serverId: string,
  normalizedPath: string,
  state: DocumentVersionState | null,
): Promise<void> {
  if (!db) return;
  if (state === null) {
    await deleteOnlyOfficeRoomRecord(db, serverId, normalizedPath);
  } else {
    await upsertOnlyOfficeRoomRecord(db, {
      server_id: serverId,
      normalized_path: normalizedPath,
      current_confirmed_hash: state.currentConfirmedHash ?? state.lastForceSavedHash ?? state.committedHash ?? '',
      committed_hash: state.committedHash ?? state.currentConfirmedHash ?? '',
      last_force_saved_hash: state.lastForceSavedHash ?? null,
      active_key: state.activeKey,
      session_epoch: state.sessionEpoch,
      commit_seq: state.commitSeq,
      active: state.active !== false,
      updated_at: state.updatedAt,
    });
  }
}

const docCommitMutex = new Map<string, Promise<void>>();
async function lockDocumentCommit<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = docCommitMutex.get(key) ?? Promise.resolve();
  let resolveNext!: () => void;
  const next = new Promise<void>((r) => { resolveNext = r; });
  docCommitMutex.set(key, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    resolveNext();
    if (docCommitMutex.get(key) === next) {
      docCommitMutex.delete(key);
    }
  }
}

// Track per-document collaborative state backed by the recoverable daemon file digest
// so concurrent opens of the same document version share the exact same key, while
// completed saves, external edits, or process restarts never reuse a stale version room.
const documentRevisionMap = new Map<string, number>();
const documentVersionStateMap = new Map<string, DocumentVersionState>();
const pendingCommitHashMap = new Map<string, string>();

function getDocumentCommitSeq(mapKey: string): number {
  const state = documentVersionStateMap.get(mapKey);
  return state?.commitSeq ?? 0;
}

function computeDocumentKeyFromDigest(
  serverId: string,
  normalizedPath: string,
  contentHash: string,
  extraRev = 0,
): string {
  const revSuffix = extraRev > 0 ? `:r${extraRev}` : '';
  return sha256Hex(`onlyoffice-collab:${serverId}:${normalizedPath}:${contentHash}${revSuffix}`).slice(0, 32);
}

export function getOnlyOfficeDocumentKey(
  serverId: string,
  normalizedPath: string,
  contentHash?: string,
): string {
  const mapKey = `${serverId}:${normalizedPath}`;
  const state = documentVersionStateMap.get(mapKey);
  if (state) {
    if (contentHash && contentHash !== state.committedHash && contentHash !== state.lastForceSavedHash) {
      return computeDocumentKeyFromDigest(serverId, normalizedPath, contentHash, state.sessionEpoch);
    }
    return state.activeKey;
  }
  const hash = contentHash ?? 'initial';
  return computeDocumentKeyFromDigest(serverId, normalizedPath, hash, 0);
}

export function bumpOnlyOfficeDocumentRevision(
  serverId: string,
  normalizedPath: string,
  newContentHash?: string,
): number {
  const mapKey = `${serverId}:${normalizedPath}`;
  const state = documentVersionStateMap.get(mapKey);
  const sessionEpoch = (state?.sessionEpoch ?? 0) + 1;
  const commitSeq = (state?.commitSeq ?? 0) + 1;
  const resolvedHash = newContentHash ?? state?.committedHash ?? 'initial';
  const activeKey = computeDocumentKeyFromDigest(serverId, normalizedPath, resolvedHash, sessionEpoch);
  const newState: DocumentVersionState = {
    currentConfirmedHash: resolvedHash,
    committedHash: resolvedHash,
    lastForceSavedHash: null,
    sessionEpoch,
    commitSeq,
    activeKey,
    active: true,
    updatedAt: Date.now(),
  };
  documentVersionStateMap.set(mapKey, newState);
  return sessionEpoch;
}

export function resetOnlyOfficeDocumentKeyCacheForTests(): void {
  documentRevisionMap.clear();
  documentVersionStateMap.clear();
  pendingCommitHashMap.clear();
}

export async function resolveOnlyOfficeDocumentKey(
  serverId: string,
  normalizedPath: string,
  options?: { allowedRoot?: string; db?: Database },
): Promise<string> {
  const mapKey = `${serverId}:${normalizedPath}`;
  try {
    const { bytes } = await readFileFromDaemon(serverId, normalizedPath, options);
    const currentHash = createHash('sha256').update(bytes).digest('hex');
    let existing: DocumentVersionState | undefined = undefined;
    if (options?.db) {
      existing = (await loadPersistentRoomFromDb(options.db, serverId, normalizedPath)) ?? undefined;
      if (existing) {
        documentVersionStateMap.set(mapKey, existing);
      } else {
        documentVersionStateMap.delete(mapKey);
      }
    } else {
      existing = documentVersionStateMap.get(mapKey);
    }

    const pendingMemoryHash = pendingCommitHashMap.get(mapKey);
    let journalEntry: OnlyOfficeCommitJournalRow | null = null;
    if (options?.db) {
      journalEntry = await getOnlyOfficeCommitJournalRecord(options.db, serverId, normalizedPath);
    }
    const now = Date.now();
    const leaseMs = 30000;
    const isJournalLive = Boolean(
      journalEntry &&
      (journalEntry.owner_token ||
        (journalEntry.phase?.startsWith('intent:')
          ? journalEntry.phase.slice(7)
          : journalEntry.phase?.startsWith('terminal:')
            ? journalEntry.phase.slice(9)
            : '')) &&
      (now - Number(journalEntry.updated_at) <= leaseMs)
    );

    if (existing) {
      // 1. In-flight write by an active unexpired owner:
      // The file on disk was renamed/written by a live writer awaiting ACK/commit.
      // Readers MUST NOT mutate the room in DB and MUST NOT delete or unlock the live claim!
      if (
        isJournalLive &&
        journalEntry &&
        journalEntry.room_key === existing.activeKey &&
        journalEntry.target_hash === currentHash
      ) {
        return existing.activeKey;
      }

      // 2. Crash recovery: writer died/expired (>30s) after disk write, before commit
      const isExpiredCrashRecovery = Boolean(
        journalEntry &&
        !isJournalLive &&
        journalEntry.target_hash === currentHash
      );
      const isPendingMemoryRecovery = Boolean(pendingMemoryHash && currentHash === pendingMemoryHash);

      if (isExpiredCrashRecovery || isPendingMemoryRecovery) {
        const isTerminal = Boolean(
          journalEntry?.phase?.startsWith('terminal:') ||
          journalEntry?.phase?.includes(':terminal')
        );
        const journalEpoch = Number(journalEntry?.session_epoch ?? existing.sessionEpoch);
        const journalSeq = Number(journalEntry?.expected_seq ?? existing.commitSeq);
        const intendedEpoch = isTerminal ? journalEpoch + 1 : journalEpoch;
        const intendedSeq = journalSeq + 1;
        const intendedKey = isTerminal
          ? computeDocumentKeyFromDigest(serverId, normalizedPath, currentHash, intendedEpoch)
          : (journalEntry?.room_key ?? existing.activeKey);

        const isPostState =
          existing.sessionEpoch > intendedEpoch ||
          (existing.sessionEpoch === intendedEpoch && existing.commitSeq >= intendedSeq);

        if (isPostState) {
          // Room is already at or ahead of intended post-state: idempotently consume journal
          pendingCommitHashMap.delete(mapKey);
          if (options?.db) {
            await releaseOnlyOfficeCommitClaim(options.db, serverId, normalizedPath, journalEntry?.owner_token);
          }
          // Only return existing.activeKey if current disk bytes actually match authoritative room state
          if (getAuthoritativeHash(existing) === currentHash) {
            if (existing.active === false) {
              existing.active = true;
              existing.updatedAt = Date.now();
              documentVersionStateMap.set(mapKey, existing);
              if (options?.db) {
                await savePersistentRoomToDb(options.db, serverId, normalizedPath, existing);
              }
            }
            return existing.activeKey;
          }
          // Otherwise disk has changed relative to authoritative room: fall through to Step 3
        }

        const isPreState =
          existing.sessionEpoch === journalEpoch &&
          existing.commitSeq === journalSeq &&
          (!journalEntry?.room_key || existing.activeKey === journalEntry.room_key);

        if (isPreState || !options?.db) {
          // Room is at expected pre-state: apply intended post-state exactly once
          const recoveredState: DocumentVersionState = {
            currentConfirmedHash: currentHash,
            committedHash: currentHash,
            lastForceSavedHash: isTerminal ? null : currentHash,
            sessionEpoch: intendedEpoch,
            commitSeq: intendedSeq,
            activeKey: intendedKey,
            active: !isTerminal,
            updatedAt: Date.now(),
          };

          const executeRecovery = async (db: Database) => {
            await savePersistentRoomToDb(db, serverId, normalizedPath, recoveredState);
            await releaseOnlyOfficeCommitClaim(db, serverId, normalizedPath, journalEntry?.owner_token);
          };

          if (options?.db) {
            if (typeof (options.db as any).transaction === 'function') {
              await (options.db as any).transaction(executeRecovery);
            } else {
              await executeRecovery(options.db);
            }
          }

          documentVersionStateMap.set(mapKey, recoveredState);
          pendingCommitHashMap.delete(mapKey);
          return intendedKey;
        }

        // Room is at an unrelated version: do not overwrite with stale intent
        if (options?.db) {
          await releaseOnlyOfficeCommitClaim(options.db, serverId, normalizedPath, journalEntry?.owner_token);
        }
      }

      const authoritativeHash = getAuthoritativeHash(existing);
      if (currentHash === authoritativeHash) {
        if (!isJournalLive && journalEntry && options?.db) {
          await releaseOnlyOfficeCommitClaim(options.db, serverId, normalizedPath);
        }
        if (existing.active === false) {
          existing.active = true;
          existing.updatedAt = Date.now();
          documentVersionStateMap.set(mapKey, existing);
          if (options?.db) {
            await savePersistentRoomToDb(options.db, serverId, normalizedPath, existing);
          }
        }
        return existing.activeKey;
      }

      // 3. File content changed externally on the daemon -> advance to new version key
      const nextEpoch = existing.sessionEpoch + 1;
      const nextSeq = existing.commitSeq + 1;
      const activeKey = computeDocumentKeyFromDigest(serverId, normalizedPath, currentHash, nextEpoch);
      const newState: DocumentVersionState = {
        currentConfirmedHash: currentHash,
        committedHash: currentHash,
        lastForceSavedHash: null,
        sessionEpoch: nextEpoch,
        commitSeq: nextSeq,
        activeKey,
        active: true,
        updatedAt: Date.now(),
      };
      documentVersionStateMap.set(mapKey, newState);
      if (options?.db) {
        await savePersistentRoomToDb(options.db, serverId, normalizedPath, newState);
        await releaseOnlyOfficeCommitClaim(options.db, serverId, normalizedPath);
      }
      return activeKey;
    }

    if (!existing && journalEntry && !isJournalLive && journalEntry.target_hash === currentHash) {
      const isTerminal = Boolean(
        journalEntry.phase?.startsWith('terminal:') ||
        journalEntry.phase?.includes(':terminal')
      );
      const baseEpoch = Number(journalEntry.session_epoch) || 0;
      const nextEpoch = isTerminal ? baseEpoch + 1 : baseEpoch;
      const nextSeq = (Number(journalEntry.expected_seq) || 0) + 1;
      const nextKey = computeDocumentKeyFromDigest(serverId, normalizedPath, currentHash, nextEpoch);
      const recoveredState: DocumentVersionState = {
        currentConfirmedHash: currentHash,
        committedHash: currentHash,
        lastForceSavedHash: isTerminal ? null : currentHash,
        sessionEpoch: nextEpoch,
        commitSeq: nextSeq,
        activeKey: isTerminal ? nextKey : journalEntry.room_key,
        active: !isTerminal,
        updatedAt: Date.now(),
      };

      const executeRecovery = async (db: Database) => {
        await savePersistentRoomToDb(db, serverId, normalizedPath, recoveredState);
        await releaseOnlyOfficeCommitClaim(db, serverId, normalizedPath, journalEntry?.owner_token);
      };

      if (options?.db) {
        if (typeof (options.db as any).transaction === 'function') {
          await (options.db as any).transaction(executeRecovery);
        } else {
          await executeRecovery(options.db);
        }
      }
      documentVersionStateMap.set(mapKey, recoveredState);
      pendingCommitHashMap.delete(mapKey);
      return recoveredState.activeKey;
    }

    const activeKey = computeDocumentKeyFromDigest(serverId, normalizedPath, currentHash, 0);
    const newState: DocumentVersionState = {
      currentConfirmedHash: currentHash,
      committedHash: currentHash,
      lastForceSavedHash: null,
      sessionEpoch: 0,
      commitSeq: 0,
      activeKey,
      active: true,
      updatedAt: Date.now(),
    };
    documentVersionStateMap.set(mapKey, newState);
    if (options?.db) {
      await savePersistentRoomToDb(options.db, serverId, normalizedPath, newState);
    }
    return activeKey;
  } catch (err) {
    if (options?.db) {
      throw err;
    }
    return getOnlyOfficeDocumentKey(serverId, normalizedPath);
  }
}

export interface OnlyOfficeDocTokenClaims {
  type: 'onlyoffice-doc';
  serverId: string;
  path: string;
  actorId: string;
  actorName: string;
  role: DocumentShareRole;
  allowDownload: boolean;
  shareId: string | null;
  userId?: string | null;
  sva?: number;
  externalShareToken?: string | null;
  deviceToken?: string | null;
  sessionName?: string | null;
  allowedRoot?: string | null;
  documentKey?: string | null;
  iat?: number;
  exp?: number;
}

export function signOnlyOfficeDocToken(
  claims: Omit<OnlyOfficeDocTokenClaims, 'type' | 'iat' | 'exp'>,
  signingKey: string,
  ttlSeconds = 4 * 3600,
): string {
  return signJwt(
    {
      ...claims,
      type: 'onlyoffice-doc',
    },
    signingKey,
    ttlSeconds,
  );
}

export function verifyOnlyOfficeDocToken(
  token: string,
  signingKey: string,
): OnlyOfficeDocTokenClaims | null {
  const payload = verifyJwt(token, signingKey);
  if (!payload || payload.type !== 'onlyoffice-doc') return null;
  if (
    typeof payload.serverId !== 'string' ||
    typeof payload.path !== 'string' ||
    typeof payload.actorId !== 'string' ||
    typeof payload.actorName !== 'string' ||
    (payload.role !== 'viewer' && payload.role !== 'editor')
  ) {
    return null;
  }
  const norm = normalizeDocumentSharePath(payload.path);
  if (!norm) return null;
  return {
    type: 'onlyoffice-doc',
    serverId: payload.serverId,
    path: norm,
    actorId: payload.actorId,
    actorName: payload.actorName,
    role: payload.role,
    allowDownload: Boolean(payload.allowDownload),
    shareId: typeof payload.shareId === 'string' ? payload.shareId : null,
    userId: typeof payload.userId === 'string' ? payload.userId : null,
    sva: typeof payload.sva === 'number' ? payload.sva : undefined,
    externalShareToken: typeof payload.externalShareToken === 'string' ? payload.externalShareToken : null,
    deviceToken: typeof payload.deviceToken === 'string' ? payload.deviceToken : null,
    sessionName: typeof payload.sessionName === 'string' ? payload.sessionName : null,
    allowedRoot: typeof payload.allowedRoot === 'string' ? payload.allowedRoot : null,
    documentKey: typeof payload.documentKey === 'string' ? payload.documentKey : null,
    iat: typeof payload.iat === 'number' ? payload.iat : undefined,
    exp: typeof payload.exp === 'number' ? payload.exp : undefined,
  };
}

// ── Daemon FS & File Transfer RPC Bridge Helpers ──────────────────────────────

type FsRouteKind = 'ls' | 'read' | 'write' | 'rename' | 'delete' | 'mkdir';

export async function sendDaemonFsCommand<T extends Record<string, unknown> = Record<string, unknown>>(
  serverId: string,
  kind: FsRouteKind,
  msg: Record<string, unknown> & { type: string; requestId: string },
  timeoutMs = 15_000,
): Promise<T> {
  const bridge = WsBridge.get(serverId) as unknown as {
    isDaemonConnected?: () => boolean;
    daemonWs?: {
      readyState?: number;
      on?: (event: string, cb: (raw: Buffer | string) => void) => void;
      off?: (event: string, cb: (raw: Buffer | string) => void) => void;
      removeListener?: (event: string, cb: (raw: Buffer | string) => void) => void;
    } | null;
    registerPendingFsRoute?: (
      k: string,
      ws: unknown,
      m: Record<string, unknown>,
    ) => boolean;
    sendToDaemon: (raw: string) => void;
    sendFileTransferRequest?: <R>(id: string, m: Record<string, unknown>, t?: number) => Promise<R>;
  };

  if (typeof bridge.isDaemonConnected === 'function' && !bridge.isDaemonConnected()) {
    throw new Error('daemon_offline');
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const daemonWs = bridge.daemonWs;

    const cleanup = () => {
      if (daemonWs && onMessage) {
        if (typeof daemonWs.off === 'function') daemonWs.off('message', onMessage);
        else if (typeof daemonWs.removeListener === 'function') daemonWs.removeListener('message', onMessage);
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('daemon_timeout'));
    }, timeoutMs);
    timer.unref?.();

    const settleOk = (payload: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(payload);
    };

    const onMessage = (raw: Buffer | string) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.requestId === msg.requestId &&
          typeof parsed.type === 'string' &&
          parsed.type !== msg.type
        ) {
          settleOk(parsed as T);
        }
      } catch {
        // Ignore non-JSON frames
      }
    };

    if (daemonWs && typeof daemonWs.on === 'function') {
      daemonWs.on('message', onMessage);
    }

    if (kind !== 'mkdir' && typeof bridge.registerPendingFsRoute === 'function') {
      const virtualSocket = {
        readyState: 1,
        send(data: string, _opts?: unknown, cb?: () => void) {
          cb?.();
          try {
            settleOk(JSON.parse(String(data)) as T);
          } catch (err) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              cleanup();
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          }
        },
      };
      const pendingKind = msg.type.startsWith('fs.') ? msg.type : `fs.${kind}`;
      bridge.registerPendingFsRoute(pendingKind, virtualSocket, msg);
    }

    try {
      bridge.sendToDaemon(JSON.stringify(msg));
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

export async function readFileFromDaemon(
  serverId: string,
  filePath: string,
  options?: { allowedRoot?: string },
): Promise<{ bytes: Buffer; mtime?: number }> {
  const norm = normalizeDocumentSharePath(filePath);
  if (!norm) throw new Error('invalid_path');

  const requestId = `oo-read-${randomHex(10)}`;
  const res = await sendDaemonFsCommand<{
    type: string;
    requestId: string;
    status?: 'ok' | 'error';
    content?: string;
    encoding?: 'utf8' | 'base64';
    downloadId?: string;
    mtime?: number;
    error?: string;
  }>(serverId, 'read', {
    type: 'fs.read',
    requestId,
    path: norm,
    ...(options?.allowedRoot ? { allowedRoot: options.allowedRoot } : {}),
  });

  if (res.status === 'error') {
    throw new Error(res.error || 'daemon_file_read_failed');
  }

  if (typeof res.content === 'string') {
    const bytes = res.encoding === 'base64'
      ? Buffer.from(res.content, 'base64')
      : Buffer.from(res.content, 'utf8');
    return { bytes, mtime: res.mtime };
  }

  if (typeof res.downloadId === 'string' && res.downloadId) {
    const bridge = WsBridge.get(serverId);
    const dlReqId = `oo-dl-${randomHex(10)}`;
    const dlRes = (await bridge.sendFileTransferRequest(
      dlReqId,
      {
        type: 'file.download',
        downloadId: dlReqId,
        attachmentId: res.downloadId,
      },
      30_000,
    )) as {
      type?: string;
      status?: string;
      error?: string;
      downloadId?: string;
      content?: string;
      mime?: string;
      size?: number;
    };
    if (
      !dlRes ||
      dlRes.type === 'file.download_error' ||
      dlRes.status === 'error' ||
      typeof dlRes.error === 'string' ||
      typeof dlRes.content !== 'string'
    ) {
      throw new Error(dlRes?.error || 'daemon_file_download_failed');
    }
    return {
      bytes: Buffer.from(dlRes.content, 'base64'),
      mtime: res.mtime,
    };
  }

  throw new Error(res.error || 'daemon_file_read_failed');
}

function assertFileUploadSuccess(
  upRes: unknown,
  options?: { createOnly?: boolean },
): void {
  const rec = (upRes && typeof upRes === 'object' ? upRes : null) as {
    type?: string;
    status?: string;
    error?: string;
  } | null;
  if (!rec) {
    throw new Error('file_upload_empty_response');
  }
  if (rec.type === 'file.upload_error' || rec.status === 'error' || typeof rec.error === 'string') {
    const rawErr = String(rec.error || 'file_upload_failed');
    if (options?.createOnly && rawErr.includes('destination_exists')) {
      throw new Error('EEXIST');
    }
    throw new Error(rawErr);
  }
}

export async function writeFileToDaemon(
  serverId: string,
  filePath: string,
  bytes: Buffer,
  options?: { createOnly?: boolean; isBinary?: boolean; mimeType?: string; allowedRoot?: string },
): Promise<{ mtime?: number }> {
  const norm = normalizeDocumentSharePath(filePath);
  if (!norm) throw new Error('invalid_path');

  const allowedRoot = options?.allowedRoot;
  if (allowedRoot && !isPathWithinSharedFolder(norm, allowedRoot)) {
    throw new Error(FS_READ_ERROR_CODES.FORBIDDEN_PATH);
  }

  const meta = getOnlyOfficeDocumentMeta(norm);
  const isBinary = options?.isBinary ?? meta?.isBinary ?? false;
  const createOnly = Boolean(options?.createOnly);

  if (!isBinary) {
    const requestId = `oo-write-${randomHex(10)}`;
    const res = await sendDaemonFsCommand<{
      type: string;
      requestId: string;
      status?: 'ok' | 'error';
      mtime?: number;
      error?: string;
    }>(serverId, 'write', {
      type: 'fs.write',
      requestId,
      path: norm,
      content: bytes.toString('utf8'),
      encoding: 'utf8',
      ...(createOnly ? { createOnly: true } : {}),
      ...(allowedRoot ? { allowedRoot } : {}),
    });
    if (res.status === 'error') {
      throw new Error(res.error || 'daemon_write_failed');
    }
    return { mtime: res.mtime };
  }

  // Binary file (.docx, .xlsx, .pptx, .pdf):
  // Never fall back to UTF-8 fs.write on error.
  // For createOnly: upload directly with wx semantics and inspect the daemon response.
  // For overwrite (!createOnly): write the complete binary payload to a same-directory temporary staging file first
  // without touching the original file, verify upload success, and then atomically commit via fs.rename(overwrite: true).
  const parentDir = path.posix.dirname(norm);
  const baseName = path.posix.basename(norm);
  const bridge = WsBridge.get(serverId);
  const mime = options?.mimeType || meta?.mimeType || 'application/octet-stream';

  if (createOnly) {
    const uploadId = `oo-up-${randomHex(10)}`;
    const upRes = await bridge.sendFileTransferRequest(
      uploadId,
      {
        type: 'file.upload',
        uploadId,
        filename: `${uploadId}-${baseName}`,
        originalName: baseName,
        sanitizedName: baseName,
        mime,
        size: bytes.length,
        content: bytes.toString('base64'),
        destinationDirectory: parentDir,
        ...(allowedRoot ? { allowedRoot } : {}),
      },
      15_000,
    );
    assertFileUploadSuccess(upRes, { createOnly: true });
    return {};
  }

  const stageName = `.oo-stage-${randomHex(8)}-${baseName}`;
  const stagePath = path.posix.join(parentDir, stageName);
  const uploadId = `oo-up-${randomHex(10)}`;

  const upRes = await bridge.sendFileTransferRequest(
    uploadId,
    {
      type: 'file.upload',
      uploadId,
      filename: `${uploadId}-${stageName}`,
      originalName: stageName,
      sanitizedName: stageName,
      mime,
      size: bytes.length,
      content: bytes.toString('base64'),
      destinationDirectory: parentDir,
      ...(allowedRoot ? { allowedRoot } : {}),
    },
    15_000,
  );
  assertFileUploadSuccess(upRes, { createOnly: false });

  try {
    const renRes = await sendDaemonFsCommand<{ status?: 'ok' | 'error'; error?: string }>(
      serverId,
      'rename',
      {
        type: 'fs.rename',
        requestId: `oo-commit-${randomHex(8)}`,
        path: stagePath,
        newPath: norm,
        overwrite: true,
        ...(allowedRoot ? { allowedRoot } : {}),
      },
      10_000,
    );
    if (renRes.status !== 'ok') {
      throw new Error(renRes.error || 'atomic_rename_failed');
    }
    return {};
  } catch (commitErr) {
    await sendDaemonFsCommand(
      serverId,
      'delete',
      {
        type: 'fs.delete',
        requestId: `oo-cleanup-${randomHex(8)}`,
        path: stagePath,
        ...(allowedRoot ? { allowedRoot } : {}),
      },
      5_000,
    ).catch(() => {});
    throw commitErr;
  }
}

// ── Minimal Valid OOXML (.docx / .xlsx / .pptx) & .md Generator ───────────────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export async function buildZipArchive(files: Array<{ name: string; content: string | Buffer }>): Promise<Buffer> {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const rawBuf = typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : file.content;
    const compressed = await deflateRawAsync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4);         // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0, 6);          // General purpose bit flag
    localHeader.writeUInt16LE(8, 8);          // Compression method: deflate (8)
    localHeader.writeUInt16LE(0, 10);         // File last modification time
    localHeader.writeUInt16LE(0x21, 12);      // File last modification date
    localHeader.writeUInt32LE(crc, 14);       // CRC-32
    localHeader.writeUInt32LE(compressed.length, 18); // Compressed size
    localHeader.writeUInt32LE(rawBuf.length, 22);     // Uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26);    // File name length
    localHeader.writeUInt16LE(0, 28);                 // Extra field length

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory file header signature
    centralHeader.writeUInt16LE(20, 4);         // Version made by
    centralHeader.writeUInt16LE(20, 6);         // Version needed to extract
    centralHeader.writeUInt16LE(0, 8);          // General purpose bit flag
    centralHeader.writeUInt16LE(8, 10);         // Compression method: deflate
    centralHeader.writeUInt16LE(0, 12);         // Last mod time
    centralHeader.writeUInt16LE(0x21, 14);      // Last mod date
    centralHeader.writeUInt32LE(crc, 16);       // CRC-32
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE(0, 38); // External file attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4);          // Number of this disk
  eocd.writeUInt16LE(0, 6);          // Disk where central directory starts
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export async function buildBlankDocumentBytes(ext: string): Promise<Buffer> {
  const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;

  if (normalizedExt === '.md') {
    return Buffer.from('# Untitled Document\n\n', 'utf8');
  }

  if (normalizedExt === '.docx') {
    return buildZipArchive([
      {
        name: '[Content_Types].xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
          '</Types>',
      },
      {
        name: '_rels/.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'word/document.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          '<w:body><w:p><w:r><w:t></w:t></w:r></w:p><w:sectPr/></w:body>' +
          '</w:document>',
      },
    ]);
  }

  if (normalizedExt === '.xlsx') {
    return buildZipArchive([
      {
        name: '[Content_Types].xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '</Types>',
      },
      {
        name: '_rels/.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'xl/workbook.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>' +
          '</workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          '<sheetData/>' +
          '</worksheet>',
      },
    ]);
  }

  if (normalizedExt === '.pptx') {
    return buildZipArchive([
      {
        name: '[Content_Types].xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
          '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
          '</Types>',
      },
      {
        name: '_rels/.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'ppt/presentation.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
          '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
          '<p:sldSz cx="9144000" cy="6858000"/>' +
          '<p:notesSz cx="6858000" cy="9144000"/>' +
          '</p:presentation>',
      },
      {
        name: 'ppt/_rels/presentation.xml.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'ppt/slides/slide1.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
          '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
          '</p:sld>',
      },
    ]);
  }

  throw new Error(`unsupported_blank_document_extension:${normalizedExt}`);
}

// ── Route Handlers ────────────────────────────────────────────────────────────

type RouteContext = Context<{ Bindings: Env; Variables: { userId: string; role: string } }>;

function extractDeviceToken(c: RouteContext): string | null {
  return (
    c.req.query('deviceToken')?.trim() ||
    c.req.header('x-doc-device-token')?.trim() ||
    getCookie(c, DOC_DEVICE_COOKIE)?.trim() ||
    null
  );
}

function extractShareToken(c: RouteContext): string | null {
  return (
    c.req.query('shareToken')?.trim() ||
    c.req.header('x-doc-share-token')?.trim() ||
    null
  );
}

export async function resolveLiveOnlyOfficeAccess(
  db: Database,
  params: {
    serverId: string;
    userId?: string | null;
    userScope?: string | null;
    externalShareToken?: string | null;
    deviceToken?: string | null;
    sessionName?: string | null;
    filePath: string;
    userSva?: number | null;
    userIssuedAt?: number | null;
  },
): Promise<EffectiveDocumentAccess> {
  const access = await resolveEffectiveDocumentAccess(db, {
    serverId: params.serverId,
    userId: params.userId ?? null,
    externalShareToken: params.externalShareToken ?? null,
    deviceToken: params.deviceToken ?? null,
    filePath: params.filePath,
    userSva: params.userSva ?? null,
    userIssuedAt: params.userIssuedAt ?? null,
  });

  if (access.allowed) {
    return access;
  }

  // Compatibility with existing server / main-session / sub-session tab shares for internal users
  if (
    access.reason === 'no_active_share' &&
    params.userId &&
    params.userScope !== 'doc_collaborator' &&
    !params.externalShareToken
  ) {
    const serverAccess = await resolveHttpShareAccess(db, {
      serverId: params.serverId,
      userId: params.userId,
      target: { kind: 'server', serverId: params.serverId },
    });
    if (serverAccess.actor.kind === 'share') {
      return {
        allowed: true,
        role: serverAccess.actor.effectiveActorRole === 'participant' ? 'editor' : 'viewer',
        allowDownload: true,
        canManageShare: false,
        isOwner: false,
        shareId: null,
        targetPath: null,
      };
    }

    const sessionName = params.sessionName?.trim() || '';
    if (sessionName) {
      const target = shareTargetFromSessionName(params.serverId, sessionName);
      if (target) {
        const covered = await resolveHttpShareAccessForCoveredSession(db, {
          serverId: params.serverId,
          userId: params.userId,
          target,
        });
        if (covered.actor.kind === 'share') {
          return {
            allowed: true,
            role: covered.actor.effectiveActorRole === 'participant' ? 'editor' : 'viewer',
            allowDownload: true,
            canManageShare: false,
            isOwner: false,
            shareId: null,
            targetPath: null,
          };
        }
      }
    }
  }

  return access;
}

function isUrlUnderTrustedBase(candidate: URL, base: URL): boolean {
  if (candidate.origin !== base.origin) return false;
  const basePath = base.pathname.replace(/\/$/, '');
  if (!basePath || basePath === '') {
    return candidate.pathname.startsWith('/');
  }
  return candidate.pathname === basePath || candidate.pathname.startsWith(`${basePath}/`);
}

export function resolveTrustedOnlyOfficeDownloadUrl(
  rawUrl: string,
  env: Pick<Env, 'SERVER_URL' | 'ONLYOFFICE_PUBLIC_URL' | 'ONLYOFFICE_INTERNAL_URL'>,
): { internalFetchUrl: string; fallbackPublicUrl: string | null } | null {
  let candidate: URL;
  try {
    candidate = new URL(rawUrl);
  } catch {
    return null;
  }
  if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') {
    return null;
  }
  if (candidate.username || candidate.password) {
    return null;
  }
  const decodedPath = (() => {
    try {
      return decodeURIComponent(candidate.pathname);
    } catch {
      return candidate.pathname;
    }
  })();
  if (decodedPath.split('/').some((seg) => seg === '..')) {
    return null;
  }

  const serverBase = (env.SERVER_URL || 'http://localhost:19138').replace(/\/$/, '');
  const publicRaw = (env.ONLYOFFICE_PUBLIC_URL || `${serverBase}/onlyoffice`).replace(/\/$/, '');
  const internalRaw = (env.ONLYOFFICE_INTERNAL_URL || 'http://onlyoffice:80').replace(/\/$/, '');

  let publicBase: URL;
  let internalBase: URL;
  try {
    publicBase = new URL(publicRaw);
    internalBase = new URL(internalRaw);
  } catch {
    return null;
  }

  if (isUrlUnderTrustedBase(candidate, publicBase)) {
    const publicBasePath = publicBase.pathname.replace(/\/$/, '');
    const relativeSuffix = candidate.pathname.slice(publicBasePath.length) + candidate.search;
    const rewritten = `${internalRaw}${relativeSuffix}`;
    return {
      internalFetchUrl: rewritten,
      fallbackPublicUrl: candidate.toString(),
    };
  }

  if (isUrlUnderTrustedBase(candidate, internalBase)) {
    return {
      internalFetchUrl: candidate.toString(),
      fallbackPublicUrl: null,
    };
  }

  return null;
}

/** Resolve public browser-facing ONLYOFFICE URLs without exposing internal service addresses. */
export function resolveOnlyOfficePublicUrls(
  env: Pick<Env, 'SERVER_URL' | 'ONLYOFFICE_PUBLIC_URL'>,
): { serverBaseUrl: string; publicUrl: string; scriptUrl: string } {
  const serverBaseUrl = (env.SERVER_URL || 'http://localhost:19138').replace(/\/$/, '');
  const publicUrl = (env.ONLYOFFICE_PUBLIC_URL || `${serverBaseUrl}/onlyoffice`).replace(/\/$/, '');
  const scriptUrl = `${publicUrl}/web-apps/apps/api/documents/api.js`;
  return { serverBaseUrl, publicUrl, scriptUrl };
}

// GET /api/onlyoffice/status — lightweight prewarm status for authenticated users
onlyofficeRoutes.get('/onlyoffice/status', async (c): Promise<Response> => {
  const outcome = await resolveAuthOutcome(c);
  if (!outcome.auth) {
    return authFailureResponse(c, outcome);
  }
  if (c.env.ONLYOFFICE_ENABLED !== 'true') {
    return c.json({ enabled: false });
  }
  const { publicUrl, scriptUrl } = resolveOnlyOfficePublicUrls(c.env);
  return c.json({ enabled: true, publicUrl, scriptUrl });
});

// GET /api/server/:id/onlyoffice/config?path=<encodedPath>&mode=<view|edit>&shareToken=<optionalToken>&sessionName=<optionalSession>
onlyofficeRoutes.get('/server/:id/onlyoffice/config', async (c): Promise<Response> => {
  const serverId = c.req.param('id') ?? '';
  const rawPath = c.req.query('path') ?? '';
  const normPath = normalizeDocumentSharePath(rawPath);
  if (!normPath) {
    return c.json({ error: 'invalid_path' }, 400);
  }

  const meta = getOnlyOfficeDocumentMeta(normPath);
  if (!meta) {
    return c.json({ error: 'unsupported_document_type' }, 400);
  }

  const outcome = await resolveAuthOutcome(c);
  if (outcome.denied) {
    return authFailureResponse(c, outcome);
  }
  const auth = outcome.auth;
  const shareToken = extractShareToken(c);
  const rawSuppliedDeviceToken = extractDeviceToken(c);
  const clientCred = resolveClientDeviceCredential(rawSuppliedDeviceToken, auth?.userId ?? null);
  const deviceToken = clientCred.rejected ? rawSuppliedDeviceToken : (clientCred.deviceToken || null);
  const sessionName = c.req.query('sessionName')?.trim() || null;

  const access = await resolveLiveOnlyOfficeAccess(c.env.DB, {
    serverId,
    userId: auth?.userId ?? null,
    userScope: auth?.scope ?? null,
    externalShareToken: shareToken,
    deviceToken,
    sessionName,
    filePath: normPath,
    userSva: auth?.sva ?? null,
    userIssuedAt: auth?.issuedAt ?? null,
  });

  if (!access.allowed || !access.role) {
    const status =
      access.reason === 'unauthenticated'
        ? 401
        : access.reason === 'server_not_found' || access.reason === 'share_not_found'
          ? 404
          : access.reason === 'invalid_path'
            ? 400
            : 403;
    return c.json({ error: 'forbidden', reason: access.reason ?? 'access_denied' }, status);
  }

  if (clientCred.migratedLegacyUserCookie && auth?.userId) {
    const cookieVal = getCookie(c, DOC_DEVICE_COOKIE)?.trim();
    if (cookieVal && /^user:/i.test(cookieVal) && cookieVal.slice(5) === auth.userId) {
      deleteCookie(c, DOC_DEVICE_COOKIE, { path: '/' });
    }
  }

  const requestedMode = c.req.query('mode');
  const effectiveMode: 'view' | 'edit' =
    access.role === 'editor' && meta.isEditable && requestedMode !== 'view'
      ? 'edit'
      : 'view';

  // Resolve actor display name for collaborative cursor & header
  let actorId = auth?.userId ?? (access.shareId ? `ext:${access.shareId}` : 'ext:guest');
  let actorName = access.participantLabel?.trim() || '';

  let actorSva: number | undefined;
  if (auth?.userId) {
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
    const verifiedSva = typeof auth.sva === 'number' ? auth.sva : 0;
    if (
      liveSva > 0
      && (
        (typeof auth.sva === 'number' ? liveSva > auth.sva : true)
        || (typeof auth.issuedAt === 'number' && auth.issuedAt * 1000 < liveSva)
      )
    ) {
      return c.json({ error: 'forbidden', reason: 'session_revoked' }, 403);
    }
    if (!actorName) {
      actorName = userRow?.display_name || userRow?.username || auth.userId;
    }
    actorSva = verifiedSva;
  }
  if (!actorName) {
    actorName = 'External Collaborator';
  }

  let documentKey: string;
  try {
    documentKey = await resolveOnlyOfficeDocumentKey(serverId, normPath, {
      allowedRoot: access.targetPath ?? undefined,
      db: c.env.DB,
    });
  } catch {
    return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
  }

  const docToken = signOnlyOfficeDocToken(
    {
      serverId,
      path: normPath,
      actorId,
      actorName,
      role: access.role,
      allowDownload: access.allowDownload,
      shareId: access.shareId ?? null,
      userId: auth?.userId ?? null,
      ...(typeof actorSva === 'number' ? { sva: actorSva } : {}),
      externalShareToken: shareToken,
      deviceToken,
      sessionName,
      allowedRoot: access.targetPath ?? null,
      documentKey,
    },
    c.env.JWT_SIGNING_KEY,
    4 * 3600,
  );

  const { serverBaseUrl, publicUrl, scriptUrl } = resolveOnlyOfficePublicUrls(c.env);

  // Include explicit ?serverId= on both file and callback URLs to satisfy pod-sticky routing
  const fileUrl = `${serverBaseUrl}/api/onlyoffice/file/${docToken}?serverId=${encodeURIComponent(serverId)}`;

  if (c.env.ONLYOFFICE_ENABLED !== 'true') {
    return c.json({
      enabled: false,
      fallbackReason: 'onlyoffice_disabled',
      role: access.role,
      allowDownload: access.allowDownload,
      canManageShare: access.canManageShare,
      isOwner: access.isOwner,
      mode: effectiveMode,
      docToken,
      fileUrl,
    });
  }

  // Record authenticated regular user non-Markdown document opens in recent_documents
  // automatically (best-effort), excluding internal daemon upload/pasted-text temp paths.
  // Markdown (.md) files are only recorded after the frontend ONLYOFFICE component actually
  // initializes DocsAPI.DocEditor cleanly, preventing fallback local previews from entering Recent.
  if (
    auth?.userId
    && auth.scope !== 'doc_collaborator'
    && !shareToken
    && !isInternalUploadTempFilePath(normPath)
    && !isMarkdownFilePath(normPath, meta.mimeType)
  ) {
    try {
      const serverRow = await c.env.DB.queryOne<{ name: string | null }>(
        'SELECT name FROM servers WHERE id = $1',
        [serverId],
      );
      await upsertRecentDocument(c.env.DB, {
        userId: auth.userId,
        sourceKind: 'server_file',
        serverId,
        serverName: serverRow?.name ?? null,
        sessionName,
        filePath: normPath,
        title: path.posix.basename(normPath),
        mimeType: meta.mimeType,
        openMode: effectiveMode,
        openedWithOnlyOffice: true,
      });
    } catch {
      // Best-effort history recording must never block document preview/editing
    }
  }

  const callbackUrl = `${serverBaseUrl}/api/onlyoffice/callback/${docToken}?serverId=${encodeURIComponent(serverId)}`;

  const canEditDocument = effectiveMode === 'edit' && access.role === 'editor';
  const isMobile = parseOnlyOfficeMobileParam(c.req.query('mobile'));
  const presentation = buildOnlyOfficeEditorPresentation({
    mode: effectiveMode,
    mobile: isMobile,
  });
  const editorConfigPayload = {
    ...(presentation.type ? { type: presentation.type } : {}),
    documentType: meta.documentType,
    document: {
      fileType: meta.fileType,
      key: documentKey,
      title: path.posix.basename(normPath),
      url: fileUrl,
      permissions: {
        edit: canEditDocument,
        download: access.allowDownload,
        print: access.allowDownload,
        copy: access.allowDownload,
        review: canEditDocument,
        comment: canEditDocument,
      },
    },
    editorConfig: {
      mode: effectiveMode,
      callbackUrl,
      lang: c.req.query('lang') || 'en',
      user: {
        id: actorId,
        name: actorName,
      },
      customization: presentation.customization,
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
    role: access.role,
    allowDownload: access.allowDownload,
    canManageShare: access.canManageShare,
    isOwner: access.isOwner,
    mode: effectiveMode,
    publicUrl,
    scriptUrl,
    docToken,
    fileUrl,
    token: ooJwt,
    config: {
      ...editorConfigPayload,
      token: ooJwt,
    },
  });
});

/**
 * Best-effort eviction of active ONLYOFFICE coauthoring editors via Document Server CommandService `drop`.
 */
export async function evictOnlyOfficeDocumentSessions(
  env: Pick<Env, 'ONLYOFFICE_ENABLED' | 'ONLYOFFICE_JWT_SECRET' | 'JWT_SIGNING_KEY' | 'ONLYOFFICE_INTERNAL_URL'>,
  documentKey: string,
  userIds: readonly string[],
): Promise<boolean> {
  if (env.ONLYOFFICE_ENABLED !== 'true' || !documentKey.trim() || userIds.length === 0) {
    return false;
  }
  try {
    const internalBase = (env.ONLYOFFICE_INTERNAL_URL || 'http://onlyoffice:80').replace(/\/$/, '');
    const ooSecret = resolveOnlyOfficeJwtSecret(env);
    const body = {
      c: 'drop',
      key: documentKey.trim(),
      users: [...new Set(userIds)],
    };
    const token = signJwt(body, ooSecret, 300);
    const res = await fetch(`${internalBase}/coauthoring/CommandService.ashx`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ...body, token }),
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function verifyLiveClaimsAccess(
  db: Database,
  claims: OnlyOfficeDocTokenClaims,
): Promise<{ allowed: boolean; role: DocumentShareRole | null; allowDownload: boolean; allowedRoot: string | null }> {
  if (claims.userId) {
    const userAccess = await loadUserAccess(db, claims.userId);
    const decision = evaluateUserAccess(userAccess);
    if (!decision.ok) {
      return { allowed: false, role: null, allowDownload: false, allowedRoot: null };
    }
    if (
      userAccess &&
      userAccess.sessionsValidAfter > 0 &&
      (typeof claims.sva === 'number'
        ? userAccess.sessionsValidAfter > claims.sva
        : typeof claims.iat === 'number'
          ? claims.iat * 1000 < userAccess.sessionsValidAfter
          : true)
    ) {
      return { allowed: false, role: null, allowDownload: false, allowedRoot: null };
    }
    if (userAccess?.passwordMustChange) {
      return { allowed: false, role: null, allowDownload: false, allowedRoot: null };
    }
  }

  if (claims.userId || claims.externalShareToken || claims.sessionName) {
    const live = await resolveLiveOnlyOfficeAccess(db, {
      serverId: claims.serverId,
      userId: claims.userId ?? null,
      externalShareToken: claims.externalShareToken ?? null,
      deviceToken: claims.deviceToken ?? null,
      sessionName: claims.sessionName ?? null,
      filePath: claims.path,
      userSva: claims.sva ?? null,
      userIssuedAt: claims.iat ?? null,
    });
    if (!live.allowed || !live.role) {
      return { allowed: false, role: null, allowDownload: false, allowedRoot: null };
    }
    return {
      allowed: true,
      role: live.role,
      allowDownload: live.allowDownload,
      allowedRoot: live.targetPath ?? claims.allowedRoot ?? null,
    };
  }

  if (claims.shareId) {
    const share = await getDocumentShareById(db, claims.shareId, claims.serverId);
    if (!share || share.revokedAt !== null || (share.expiresAt !== null && share.expiresAt <= Date.now())) {
      return { allowed: false, role: null, allowDownload: false, allowedRoot: null };
    }
    if (share.shareMode === 'magic_invite' && share.redeemedByUserId) {
      const redeemedAccess = await loadUserAccess(db, share.redeemedByUserId);
      const decision = evaluateUserAccess(redeemedAccess);
      if (!decision.ok) {
        return { allowed: false, role: null, allowDownload: false, allowedRoot: null };
      }
      if (
        redeemedAccess &&
        redeemedAccess.sessionsValidAfter > 0 &&
        (typeof claims.sva === 'number'
          ? redeemedAccess.sessionsValidAfter > claims.sva
          : typeof claims.iat === 'number'
            ? claims.iat * 1000 < redeemedAccess.sessionsValidAfter
            : true)
      ) {
        return { allowed: false, role: null, allowDownload: false, allowedRoot: null };
      }
    }
    return {
      allowed: true,
      role: share.role,
      allowDownload: share.allowDownload,
      allowedRoot: share.targetPath ?? claims.allowedRoot ?? null,
    };
  }

  return {
    allowed: true,
    role: claims.role,
    allowDownload: claims.allowDownload,
    allowedRoot: claims.allowedRoot ?? null,
  };
}

async function handleOnlyOfficeFileDownload(c: RouteContext): Promise<Response> {
  const token = c.req.param('token') ?? '';
  const claims = verifyOnlyOfficeDocToken(token, c.env.JWT_SIGNING_KEY);
  if (!claims) {
    return c.json({ error: 'invalid_doc_token' }, 401);
  }

  const explicitServerId = c.req.param('id') || c.req.query('serverId');
  if (explicitServerId && explicitServerId !== claims.serverId) {
    return c.json({ error: 'server_id_mismatch' }, 403);
  }

  const liveAccess = await verifyLiveClaimsAccess(c.env.DB, claims);
  if (!liveAccess.allowed) {
    return c.json({ error: 'share_revoked_or_expired' }, 403);
  }

  // Verify ONLYOFFICE JWT when present, and require it when ONLYOFFICE_JWT_SECRET is configured and allowDownload is false
  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    if (!verifyOnlyOfficeRequestBearerJwt(authHeader, c.env, {
      expectedDocToken: token,
      routeKind: 'server_file',
      expectedServerId: claims.serverId,
    })) {
      return c.json({ error: 'invalid_onlyoffice_jwt' }, 401);
    }
  } else if (c.env.ONLYOFFICE_JWT_SECRET?.trim() && (!claims.allowDownload || !liveAccess.allowDownload)) {
    return c.json({ error: 'onlyoffice_jwt_required' }, 401);
  }

  const meta = getOnlyOfficeDocumentMeta(claims.path);
  try {
    const { bytes } = await readFileFromDaemon(claims.serverId, claims.path, {
      allowedRoot: liveAccess.allowedRoot ?? undefined,
    });
    const filename = path.posix.basename(claims.path);
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': meta?.mimeType || 'application/octet-stream',
        'Content-Length': String(bytes.length),
        'Content-Disposition': attachmentContentDisposition('inline', filename),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status =
      msg === 'daemon_offline'
        ? 503
        : msg === 'ENOENT' || msg === 'enoent'
          ? 404
          : msg === FS_READ_ERROR_CODES.FORBIDDEN_PATH
            ? 403
            : 502;
    return c.json({ error: msg }, status);
  }
}

onlyofficeRoutes.get('/onlyoffice/file/:token', handleOnlyOfficeFileDownload);
onlyofficeRoutes.get('/server/:id/onlyoffice/file/:token', handleOnlyOfficeFileDownload);

async function handleOnlyOfficeCallback(c: RouteContext): Promise<Response> {
  const token = c.req.param('token') ?? '';
  const claims = verifyOnlyOfficeDocToken(token, c.env.JWT_SIGNING_KEY);
  if (!claims) {
    return c.json({ error: 1, message: 'invalid_doc_token' }, 401);
  }

  const explicitServerId = c.req.param('id') || c.req.query('serverId');
  if (explicitServerId && explicitServerId !== claims.serverId) {
    return c.json({ error: 1, message: 'server_id_mismatch' }, 403);
  }

  if (claims.role !== 'editor') {
    return c.json({ error: 1, message: 'editor_role_required' }, 403);
  }

  const liveAccess = await verifyLiveClaimsAccess(c.env.DB, claims);
  if (!liveAccess.allowed || liveAccess.role !== 'editor') {
    return c.json({ error: 1, message: 'share_revoked_or_downgraded' }, 403);
  }

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: 1, message: 'invalid_json' }, 400);
  }

  // Verify ONLYOFFICE callback JWT (either in body.token or Authorization: Bearer <jwt>)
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

  // Reject any unsigned body field that attempts to override signed JWT callback fields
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

  if (claims.documentKey && signedKey && signedKey !== claims.documentKey) {
    return c.json({ error: 1, message: 'callback_key_mismatch' }, 401);
  }

  const status = nestedPayload.status;

  // Status 2 = ready for saving, Status 6 = force save while editing
  if (status === 2 || status === 6) {
    const downloadUrl = signedUrl;
    if (!downloadUrl) {
      return c.json({ error: 1, message: 'missing_download_url' }, 400);
    }

    const trustedUrl = resolveTrustedOnlyOfficeDownloadUrl(downloadUrl, c.env);
    if (!trustedUrl) {
      return c.json({ error: 1, message: 'untrusted_download_url' }, 400);
    }

    const mapKey = `${claims.serverId}:${claims.path}`;
    let preCheckKey: string;
    try {
      preCheckKey = await resolveOnlyOfficeDocumentKey(claims.serverId, claims.path, {
        allowedRoot: liveAccess.allowedRoot ?? undefined,
        db: c.env.DB,
      });
    } catch {
      return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
    }
    const startCommitSeq = getDocumentCommitSeq(mapKey);
    const startEpoch = documentVersionStateMap.get(mapKey)?.sessionEpoch ?? 0;
    if (claims.documentKey && preCheckKey !== claims.documentKey) {
      return c.json({ error: 1, message: 'stale_document_key' }, 409);
    }
    if (signedKey && preCheckKey !== signedKey) {
      return c.json({ error: 1, message: 'stale_document_key' }, 409);
    }

    const downloadController = new AbortController();
    let docRes: Response;
    try {
      docRes = await fetch(trustedUrl.internalFetchUrl, { redirect: 'error', signal: downloadController.signal });
    } catch (fetchErr) {
      if (trustedUrl.fallbackPublicUrl && trustedUrl.fallbackPublicUrl !== trustedUrl.internalFetchUrl) {
        docRes = await fetch(trustedUrl.fallbackPublicUrl, { redirect: 'error', signal: downloadController.signal });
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
    const meta = getOnlyOfficeDocumentMeta(claims.path);

    return await lockDocumentCommit(mapKey, async () => {
      // Re-check live access and key CAS under commit lock
      const liveCommitAccess = await verifyLiveClaimsAccess(c.env.DB, claims);
      if (!liveCommitAccess.allowed || liveCommitAccess.role !== 'editor') {
        return c.json({ error: 1, message: 'share_revoked_or_downgraded' }, 403);
      }

      // Check external disk modifications during download
      let keyAtCommit: string;
      try {
        keyAtCommit = await resolveOnlyOfficeDocumentKey(claims.serverId, claims.path, {
          allowedRoot: liveCommitAccess.allowedRoot ?? undefined,
          db: c.env.DB,
        });
      } catch {
        return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
      }
      if (claims.documentKey && keyAtCommit !== claims.documentKey) {
        return c.json({ error: 1, message: 'stale_document_key' }, 409);
      }
      if (signedKey && keyAtCommit !== signedKey) {
        return c.json({ error: 1, message: 'stale_document_key' }, 409);
      }

      // Load authoritative PG room state under commit lock
      let state: DocumentVersionState | undefined = undefined;
      if (c.env.DB) {
        try {
          state = (await loadPersistentRoomFromDb(c.env.DB, claims.serverId, claims.path)) ?? undefined;
        } catch {
          return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
        }
        if (state) {
          documentVersionStateMap.set(mapKey, state);
        } else {
          documentVersionStateMap.delete(mapKey);
        }
      } else {
        state = documentVersionStateMap.get(mapKey);
      }

      const currentCommitSeq = state?.commitSeq ?? 0;
      const currentEpoch = state?.sessionEpoch ?? 0;
      const currentKey = state?.activeKey ?? signedKey;

      // Check commit sequence and epoch: if a newer commit succeeded while downloading, this older callback loses write authority
      if (currentCommitSeq !== startCommitSeq) {
        return c.json({ error: 1, message: 'stale_document_commit_sequence' }, 409);
      }
      if (currentEpoch !== startEpoch) {
        return c.json({ error: 1, message: 'stale_document_epoch' }, 409);
      }
      if (currentKey !== preCheckKey || (claims.documentKey && currentKey !== claims.documentKey) || (signedKey && currentKey !== signedKey)) {
        return c.json({ error: 1, message: 'stale_document_key' }, 409);
      }

      const newDigest = createHash('sha256').update(bytes).digest('hex');
      const ownerToken = `claim_${Date.now()}_${randomHex(16)}`;

      // 1. Write-Ahead Intent: MUST successfully acquire atomic commit claim in PG BEFORE any daemon write side-effect
      if (c.env.DB) {
        try {
          const claim = await claimOnlyOfficeCommitOwner(c.env.DB, {
            serverId: claims.serverId,
            normalizedPath: claims.path,
            expectedKey: currentKey,
            expectedEpoch: currentEpoch,
            expectedSeq: currentCommitSeq,
            targetHash: newDigest,
            ownerToken,
            isTerminal: status === 2,
            phase: status === 2 ? `terminal:${ownerToken}` : `intent:${ownerToken}`,
            now: Date.now(),
          });
          if (!claim.ok) {
            return c.json({ error: 1, message: 'stale_document_commit_sequence' }, 409);
          }
        } catch (walErr) {
          // If WAL cannot be recorded, abort immediately without modifying daemon binary
          return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
        }

        // Verify exclusive claim ownership right before touching daemon disk
        try {
          const activeJournal = await getOnlyOfficeCommitJournalRecord(c.env.DB, claims.serverId, claims.path);
          if (
            !activeJournal ||
            activeJournal.room_key !== currentKey ||
            activeJournal.target_hash !== newDigest ||
            (activeJournal.owner_token && activeJournal.owner_token !== ownerToken) ||
            (activeJournal.phase && !activeJournal.phase.includes(ownerToken) && activeJournal.phase !== 'intent')
          ) {
            return c.json({ error: 1, message: 'stale_document_commit_sequence' }, 409);
          }
        } catch {
          return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
        }
      }

      pendingCommitHashMap.set(mapKey, newDigest);

      try {
        await writeFileToDaemon(claims.serverId, claims.path, bytes, {
          createOnly: false,
          isBinary: meta?.isBinary ?? true,
          mimeType: meta?.mimeType,
          allowedRoot: liveCommitAccess.allowedRoot ?? undefined,
        });
      } catch (writeErr) {
        pendingCommitHashMap.delete(mapKey);
        if (c.env.DB) {
          try {
            await releaseOnlyOfficeCommitClaim(c.env.DB, claims.serverId, claims.path, ownerToken);
          } catch { /* best effort */ }
        }
        const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
        const errStatus = msg === FS_READ_ERROR_CODES.FORBIDDEN_PATH ? 403 : 502;
        return c.json({ error: 1, message: msg }, errStatus);
      }

      if (status === 2) {
        const nextEpoch = currentEpoch + 1;
        const nextSeq = currentCommitSeq + 1;
        const nextKey = computeDocumentKeyFromDigest(claims.serverId, claims.path, newDigest, nextEpoch);
        const newState: DocumentVersionState = {
          currentConfirmedHash: newDigest,
          committedHash: newDigest,
          lastForceSavedHash: null,
          sessionEpoch: nextEpoch,
          commitSeq: nextSeq,
          activeKey: nextKey,
          active: false,
          updatedAt: Date.now(),
        };
        if (c.env.DB) {
          try {
            const commitRes = await commitOnlyOfficeRoom(c.env.DB, {
              serverId: claims.serverId,
              normalizedPath: claims.path,
              ownerToken,
              expectedSeq: currentCommitSeq,
              expectedEpoch: currentEpoch,
              newState,
            });
            if (!commitRes.ok) {
              return c.json({ error: 1, message: 'stale_document_commit_sequence' }, 409);
            }
          } catch (persistErr) {
            return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
          }
        }
        documentVersionStateMap.set(mapKey, newState);
        pendingCommitHashMap.delete(mapKey);
      } else if (status === 6) {
        const nextSeq = currentCommitSeq + 1;
        const newState: DocumentVersionState = {
          currentConfirmedHash: newDigest,
          committedHash: newDigest,
          lastForceSavedHash: newDigest,
          sessionEpoch: currentEpoch,
          commitSeq: nextSeq,
          activeKey: currentKey,
          active: true,
          updatedAt: Date.now(),
        };
        if (c.env.DB) {
          try {
            const commitRes = await commitOnlyOfficeRoom(c.env.DB, {
              serverId: claims.serverId,
              normalizedPath: claims.path,
              ownerToken,
              expectedSeq: currentCommitSeq,
              expectedEpoch: currentEpoch,
              newState,
            });
            if (!commitRes.ok) {
              return c.json({ error: 1, message: 'stale_document_commit_sequence' }, 409);
            }
          } catch (persistErr) {
            return c.json({ error: 1, message: 'durable_room_state_failed' }, 500);
          }
        }
        documentVersionStateMap.set(mapKey, newState);
        pendingCommitHashMap.delete(mapKey);
      }

      return c.json({ error: 0 });
    });
  }

  if (status === 4) {
    const mapKey = `${claims.serverId}:${claims.path}`;
    let state: DocumentVersionState | undefined = undefined;
    if (c.env.DB) {
      try {
        state = (await loadPersistentRoomFromDb(c.env.DB, claims.serverId, claims.path)) ?? undefined;
      } catch { /* best effort on status 4 */ }
    } else {
      state = documentVersionStateMap.get(mapKey);
    }
    if (state && state.active !== false) {
      const newState: DocumentVersionState = {
        ...state,
        active: false,
        updatedAt: Date.now(),
      };
      try {
        await savePersistentRoomToDb(c.env.DB, claims.serverId, claims.path, newState);
      } catch { /* best effort on status 4 */ }
      documentVersionStateMap.set(mapKey, newState);
      pendingCommitHashMap.delete(mapKey);
      try {
        await clearOnlyOfficeCommitJournalRecord(c.env.DB, claims.serverId, claims.path);
      } catch { /* best effort */ }
    }
  }

  return c.json({ error: 0 });
}

onlyofficeRoutes.post('/onlyoffice/callback/:token', handleOnlyOfficeCallback);
onlyofficeRoutes.post('/server/:id/onlyoffice/callback/:token', handleOnlyOfficeCallback);
