import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { evaluateUserAccess, loadUserAccess } from '../security/user-status.js';
import type { CloudDocStorage } from '../storage/cloud-doc-storage.js';
import { parseCloudDocVersion, resolveCloudDocAccess, type CloudDocRow } from '../db/cloud-docs.js';
import { PayloadTooLargeError, readStreamBytesBounded } from '../util/bounded-stream.js';
import { FS_GENERIC_ERROR_CODES } from '../../../shared/fs-error-codes.js';
import { FS_READ_ERROR_CODES } from '../../../shared/fs-read-error-codes.js';
import { CLOUD_DOC_ERROR_CODES, CLOUD_DOCS_MAX_UPLOAD_BYTES } from '../../../shared/cloud-docs.js';
import { resolveOfficeEngine } from '../../../shared/office-engine.js';
import {
  resolveCollaboraWopiSecret,
  verifyWopiToken,
  wopiLockManager,
  type WopiLockManager,
  type WopiTokenClaims,
} from '../services/collabora-wopi.js';
import {
  DAEMON_CONDITIONAL_WRITE_UNSUPPORTED,
  WopiServerCommitError,
  commitServerFileFromWopi,
  daemonSupportsConditionalWrite,
  formatServerWopiVersion,
  getOnlyOfficeDocumentMeta,
  openServerFileStreamFromDaemon,
  statFileFromDaemon,
  verifyLiveClaimsAccess,
  type OnlyOfficeDocTokenClaims,
} from './onlyoffice.js';
import { commitUpdatedCloudDocBytes, lockCloudDocCommit } from './cloud-docs.js';

type RouteContext = Context<{ Bindings: Env; Variables: { userId: string; role: string } }>;

export interface WopiRoutesOptions {
  /**
   * True ONLY when mounted on the private internal WOPI listener (never on public `buildApp`).
   * Allows `GetFile` for sessions with `allowDownload=false` so Collabora can still render preview-only docs.
   */
  trustedWopiIngress?: boolean;
}

interface LiveWopiAccessResult {
  claims: WopiTokenClaims;
  canWrite: boolean;
  allowDownload: boolean;
  allowedRoot: string | null;
  cloudDoc?: CloudDocRow;
}

function extractWopiAccessToken(c: RouteContext): string | null | 'conflict' {
  const queryToken = c.req.query('access_token')?.trim() || null;
  const authHeader = c.req.header('Authorization')?.trim();
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() || null : null;
  if (queryToken && bearerToken && queryToken !== bearerToken) {
    return 'conflict';
  }
  return queryToken || bearerToken;
}

function toSyntheticServerClaims(claims: WopiTokenClaims): OnlyOfficeDocTokenClaims {
  const effectiveIssuedAt = claims.authIssuedAt ?? claims.iat;
  return {
    type: 'onlyoffice-doc',
    serverId: claims.serverId!,
    path: claims.filePath!,
    actorId: claims.actorId,
    actorName: claims.actorName,
    role: claims.canWrite ? 'editor' : 'viewer',
    allowDownload: claims.allowDownload,
    shareId: claims.shareId ?? null,
    userId: claims.userId ?? null,
    ...(typeof claims.sva === 'number' ? { sva: claims.sva } : {}),
    externalShareToken: claims.externalShareToken ?? null,
    deviceToken: claims.deviceToken ?? null,
    sessionName: claims.sessionName ?? null,
    allowedRoot: claims.allowedRoot ?? null,
    iat: effectiveIssuedAt,
    exp: claims.exp,
  };
}

function verifyWopiRequestToken(c: RouteContext): WopiTokenClaims | Response {
  if (resolveOfficeEngine(c.env) !== 'collabora') {
    return c.json({ error: 'collabora_disabled' }, 503);
  }

  const rawToken = extractWopiAccessToken(c);
  if (rawToken === 'conflict' || !rawToken) {
    return c.json({ error: 'invalid_wopi_token' }, 401);
  }

  const claims = verifyWopiToken(rawToken, resolveCollaboraWopiSecret(c.env));
  if (!claims) {
    return c.json({ error: 'invalid_wopi_token' }, 401);
  }

  const fileIdParam = c.req.param('fileId') ?? '';
  if (!fileIdParam || claims.fileId !== fileIdParam) {
    return c.json({ error: 'file_id_mismatch' }, 403);
  }

  if (claims.sourceKind === 'server_file') {
    const queryServerId = c.req.query('serverId')?.trim();
    if (queryServerId && queryServerId !== claims.serverId) {
      return c.json({ error: 'server_id_mismatch' }, 403);
    }
  }

  return claims;
}

async function verifyLiveWopiAccess(
  db: Database,
  claims: WopiTokenClaims,
  options?: { requireWrite?: boolean },
): Promise<LiveWopiAccessResult | Response> {
  if (options?.requireWrite && !claims.canWrite) {
    return new Response(JSON.stringify({ error: 'read_only' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (claims.sourceKind === 'cloud_doc') {
    if (!claims.cloudDocId || !claims.userId) {
      return new Response(JSON.stringify({ error: 'invalid_wopi_token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const userAccess = await loadUserAccess(db, claims.userId);
    const decision = evaluateUserAccess(userAccess);
    if (!decision.ok) {
      return new Response(JSON.stringify({ error: 'forbidden', reason: 'user_inactive' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (userAccess?.passwordMustChange) {
      return new Response(JSON.stringify({ error: 'forbidden', reason: 'password_change_required' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const effectiveIssuedAt = claims.authIssuedAt ?? claims.iat;
    if (
      userAccess
      && userAccess.sessionsValidAfter > 0
      && (typeof claims.sva === 'number'
        ? userAccess.sessionsValidAfter > claims.sva
        : typeof effectiveIssuedAt === 'number'
          ? effectiveIssuedAt * 1000 < userAccess.sessionsValidAfter
          : true)
    ) {
      return new Response(JSON.stringify({ error: 'forbidden', reason: 'session_revoked' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const access = await resolveCloudDocAccess(db, claims.cloudDocId, claims.userId);
    if (!access.allowed) {
      return new Response(JSON.stringify({ error: 'forbidden', reason: access.reason }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const meta = getOnlyOfficeDocumentMeta(access.doc.name);
    const liveCanWrite = claims.canWrite && access.role === 'editor' && (meta?.isEditable ?? false);
    if (options?.requireWrite && !liveCanWrite) {
      return new Response(JSON.stringify({ error: 'read_only' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return {
      claims,
      canWrite: liveCanWrite,
      allowDownload: claims.allowDownload && access.allowDownload,
      allowedRoot: null,
      cloudDoc: access.doc,
    };
  }

  const synthClaims = toSyntheticServerClaims(claims);
  const live = await verifyLiveClaimsAccess(db, synthClaims);
  if (!live.allowed || !live.role) {
    return new Response(JSON.stringify({ error: 'forbidden', reason: 'access_revoked' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const meta = getOnlyOfficeDocumentMeta(claims.filePath!);
  const supportsConditionalWrite = daemonSupportsConditionalWrite(claims.serverId!);
  const liveCanWrite = claims.canWrite && live.role === 'editor' && (meta?.isEditable ?? false) && supportsConditionalWrite;
  if (options?.requireWrite && !liveCanWrite) {
    return new Response(JSON.stringify({
      error: !supportsConditionalWrite ? DAEMON_CONDITIONAL_WRITE_UNSUPPORTED : 'read_only',
    }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return {
    claims,
    canWrite: liveCanWrite,
    allowDownload: claims.allowDownload && live.allowDownload,
    allowedRoot: live.allowedRoot ?? null,
  };
}

function createBoundedNodeWebStream(nodeStream: Readable, maxBytes: number): ReadableStream<Uint8Array> {
  const iterator = nodeStream[Symbol.asyncIterator]();
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          controller.close();
          return;
        }
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          const err = new PayloadTooLargeError();
          nodeStream.destroy(err);
          controller.error(err);
          return;
        }
        controller.enqueue(new Uint8Array(chunk));
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      nodeStream.destroy(reason instanceof Error ? reason : undefined);
    },
  });
}

function resolvePostMessageOrigin(env: Pick<Env, 'SERVER_URL'>): string {
  const raw = env.SERVER_URL?.trim() || 'http://localhost:19138';
  try {
    return new URL(raw).origin;
  } catch {
    return 'http://localhost:19138';
  }
}

export function createWopiRoutes(
  storage: CloudDocStorage,
  lockManager: WopiLockManager = wopiLockManager,
  options: WopiRoutesOptions = {},
) {
  const trustedWopiIngress = options.trustedWopiIngress === true;
  const routes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

  // ── WOPI CheckFileInfo ────────────────────────────────────────────────────
  routes.get('/files/:fileId', async (c): Promise<Response> => {
    const claims = verifyWopiRequestToken(c);
    if (claims instanceof Response) return claims;
    const authCtx = await verifyLiveWopiAccess(c.env.DB, claims);
    if (authCtx instanceof Response) return authCtx;

    const { canWrite, allowDownload, allowedRoot, cloudDoc } = authCtx;
    const postMessageOrigin = resolvePostMessageOrigin(c.env);

    if (claims.sourceKind === 'cloud_doc') {
      const doc = cloudDoc!;
      let sizeBytes: number;
      if (typeof storage.stat === 'function') {
        const st = await storage.stat(doc.storage_key);
        if (!st) {
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }
        sizeBytes = st.sizeBytes;
      } else {
        if (!(await storage.exists(doc.storage_key))) {
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }
        sizeBytes = Number(doc.size_bytes);
        if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }
      }
      if (sizeBytes > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
      }

      const updatedMs = Number(doc.updated_at) || Date.now();
      return c.json({
        BaseFileName: doc.name,
        Size: sizeBytes,
        OwnerId: doc.user_id,
        UserId: claims.actorId,
        UserFriendlyName: claims.actorName,
        Version: String(doc.doc_version),
        LastModifiedTime: new Date(updatedMs).toISOString(),
        UserCanWrite: canWrite,
        UserCanNotWriteRelative: true,
        ReadOnly: !canWrite,
        DisablePrint: !allowDownload,
        DisableExport: !allowDownload,
        DisableCopy: !allowDownload,
        HideExportOption: !allowDownload,
        HidePrintOption: !allowDownload,
        SupportsUpdate: canWrite,
        SupportsLocks: canWrite,
        SupportsGetLock: true,
        SupportsExtendedLockLength: canWrite,
        SupportsDeleteFile: false,
        PostMessageOrigin: postMessageOrigin,
      });
    }

    // server_file CheckFileInfo (bounded stat without reading bytes)
    try {
      const { size, mtime } = await statFileFromDaemon(claims.serverId!, claims.filePath!, {
        allowedRoot: allowedRoot ?? undefined,
        maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES,
      });
      const version = formatServerWopiVersion(size, mtime);
      return c.json({
        BaseFileName: path.posix.basename(claims.filePath!),
        Size: size,
        OwnerId: claims.serverId!,
        UserId: claims.actorId,
        UserFriendlyName: claims.actorName,
        Version: version,
        ...(mtime ? { LastModifiedTime: new Date(mtime).toISOString() } : {}),
        UserCanWrite: canWrite,
        UserCanNotWriteRelative: true,
        ReadOnly: !canWrite,
        DisablePrint: !allowDownload,
        DisableExport: !allowDownload,
        DisableCopy: !allowDownload,
        HideExportOption: !allowDownload,
        HidePrintOption: !allowDownload,
        SupportsUpdate: canWrite,
        SupportsLocks: canWrite,
        SupportsGetLock: true,
        SupportsExtendedLockLength: canWrite,
        SupportsDeleteFile: false,
        PostMessageOrigin: postMessageOrigin,
      });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === FS_READ_ERROR_CODES.FORBIDDEN_PATH) {
        return c.json({ error: msg }, 403);
      }
      if (msg === 'ENOENT' || msg === 'enoent') {
        return c.json({ error: 'not_found' }, 404);
      }
      return c.json({ error: msg || 'daemon_file_read_failed' }, 502);
    }
  });

  // ── WOPI GetFile ──────────────────────────────────────────────────────────
  routes.get('/files/:fileId/contents', async (c): Promise<Response> => {
    const claims = verifyWopiRequestToken(c);
    if (claims instanceof Response) return claims;
    const authCtx = await verifyLiveWopiAccess(c.env.DB, claims);
    if (authCtx instanceof Response) return authCtx;

    const { allowDownload, allowedRoot, cloudDoc } = authCtx;

    // Public ingress NEVER serves raw file bytes when allowDownload=false;
    // only the private internal WOPI listener (`trustedWopiIngress: true`) serves Collabora backend reads.
    if (!allowDownload && !trustedWopiIngress) {
      return c.json({ error: CLOUD_DOC_ERROR_CODES.DOWNLOAD_FORBIDDEN }, 403);
    }

    if (claims.sourceKind === 'cloud_doc') {
      const doc = cloudDoc!;
      if (typeof storage.stat === 'function') {
        const st = await storage.stat(doc.storage_key);
        if (!st) {
          return c.json({ error: 'cloud_doc_file_missing' }, 404);
        }
        if (st.sizeBytes > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
          return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
        }
        if (typeof storage.readStream === 'function') {
          try {
            const stream = await storage.readStream(doc.storage_key, CLOUD_DOCS_MAX_UPLOAD_BYTES);
            return new Response(stream, {
              status: 200,
              headers: {
                'Content-Type': doc.mime_type || 'application/octet-stream',
                'Content-Length': String(st.sizeBytes),
                'X-WOPI-ItemVersion': String(doc.doc_version),
                'Cache-Control': 'no-store',
              },
            });
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
            }
            return c.json({ error: 'cloud_doc_file_missing' }, 404);
          }
        }
      }

      if (Number(doc.size_bytes) > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
      }

      let bytes: Buffer;
      try {
        bytes = await storage.read(doc.storage_key);
      } catch {
        return c.json({ error: 'cloud_doc_file_missing' }, 404);
      }
      if (bytes.length > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'Content-Type': doc.mime_type || 'application/octet-stream',
          'Content-Length': String(bytes.length),
          'X-WOPI-ItemVersion': String(doc.doc_version),
          'Cache-Control': 'no-store',
        },
      });
    }

    // server_file GetFile via bounded streaming relay (avoids 16 MiB daemon WS inline cap)
    try {
      const opened = await openServerFileStreamFromDaemon(claims.serverId!, claims.filePath!, {
        allowedRoot: allowedRoot ?? undefined,
        maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES,
        requestUrl: c.req.url,
        serverUrl: c.env.SERVER_URL,
      });
      const meta = getOnlyOfficeDocumentMeta(claims.filePath!);
      if (opened.kind === 'buffer') {
        const version = formatServerWopiVersion(opened.bytes.length, opened.mtime);
        return new Response(new Uint8Array(opened.bytes), {
          status: 200,
          headers: {
            'Content-Type': meta?.mimeType || 'application/octet-stream',
            'Content-Length': String(opened.bytes.length),
            'X-WOPI-ItemVersion': version,
            'Cache-Control': 'no-store',
          },
        });
      }
      const size = opened.size ?? (
        await statFileFromDaemon(claims.serverId!, claims.filePath!, {
          allowedRoot: allowedRoot ?? undefined,
          maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES,
        })
      ).size;
      const version = formatServerWopiVersion(size, opened.mtime);
      const boundedBody = createBoundedNodeWebStream(opened.stream, CLOUD_DOCS_MAX_UPLOAD_BYTES);
      return new Response(boundedBody, {
        status: 200,
        headers: {
          'Content-Type': meta?.mimeType || 'application/octet-stream',
          'Content-Length': String(size),
          'X-WOPI-ItemVersion': version,
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === FS_READ_ERROR_CODES.FORBIDDEN_PATH) {
        return c.json({ error: msg }, 403);
      }
      if (msg === 'ENOENT' || msg === 'enoent' || msg === 'not_found') {
        return c.json({ error: 'not_found' }, 404);
      }
      return c.json({ error: msg || 'daemon_file_read_failed' }, 502);
    }
  });

  // ── WOPI PutFile ──────────────────────────────────────────────────────────
  routes.post('/files/:fileId/contents', async (c): Promise<Response> => {
    const rawOverride = c.req.header('X-WOPI-Override')?.trim().toUpperCase();
    if (rawOverride !== 'PUT') {
      return c.json({ error: 'unsupported_wopi_override' }, 400);
    }

    const claims = verifyWopiRequestToken(c);
    if (claims instanceof Response) return claims;
    if (!claims.canWrite) {
      return c.json({ error: 'read_only' }, 403);
    }
    if (claims.sourceKind === 'server_file' && !daemonSupportsConditionalWrite(claims.serverId!)) {
      return c.json({ error: DAEMON_CONDITIONAL_WRITE_UNSUPPORTED }, 403);
    }

    const declaredLengthRaw = c.req.header('Content-Length');
    if (declaredLengthRaw) {
      const declaredLength = Number(declaredLengthRaw);
      if (Number.isFinite(declaredLength) && declaredLength > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
      }
    }

    const requestLock = c.req.header('X-WOPI-Lock');

    let nextBytes: Buffer;
    try {
      if (c.req.raw.body) {
        nextBytes = await readStreamBytesBounded(c.req.raw.body, CLOUD_DOCS_MAX_UPLOAD_BYTES);
      } else {
        const ab = await c.req.arrayBuffer();
        nextBytes = Buffer.from(ab);
        if (nextBytes.length > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
          throw new PayloadTooLargeError();
        }
      }
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE, maxBytes: CLOUD_DOCS_MAX_UPLOAD_BYTES }, 413);
      }
      return c.json({ error: 'invalid_request_body' }, 400);
    }

    if (claims.sourceKind === 'cloud_doc') {
      return await lockCloudDocCommit(claims.cloudDocId!, async () => {
        return await lockManager.withLockCriticalSection(claims.fileId, async () => {
          const initialCheck = await verifyLiveWopiAccess(c.env.DB, claims, { requireWrite: true });
          if (initialCheck instanceof Response) return initialCheck;

          const current = initialCheck.cloudDoc!;
          let existingSize: number | null = null;
          if (typeof storage.stat === 'function') {
            const existingStat = await storage.stat(current.storage_key);
            if (!existingStat) {
              return c.json({ error: 'cloud_doc_file_missing' }, 404);
            }
            existingSize = existingStat.sizeBytes;
          } else {
            if (!(await storage.exists(current.storage_key))) {
              return c.json({ error: 'cloud_doc_file_missing' }, 404);
            }
            const rawSize = Number(current.size_bytes);
            existingSize = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : null;
          }

          // Final live authorization check inside commit+lock critical section after stat completes
          const finalCheck = await verifyLiveWopiAccess(c.env.DB, claims, { requireWrite: true });
          if (finalCheck instanceof Response) return finalCheck;

          const lockCheck = lockManager.checkPutLock(claims.fileId, requestLock, existingSize);
          if (!lockCheck.ok) {
            return new Response(JSON.stringify({ error: 'wopi_lock_mismatch' }), {
              status: 409,
              headers: {
                'Content-Type': 'application/json',
                'X-WOPI-Lock': lockCheck.currentLock,
              },
            });
          }

          const finalCurrent = finalCheck.cloudDoc!;
          const currentVersion = parseCloudDocVersion(finalCurrent.doc_version);
          if (currentVersion === null) {
            return c.json({ error: 'cloud_doc_invalid_version' }, 500);
          }

          const committed = await commitUpdatedCloudDocBytes(c, storage, {
            current: finalCurrent,
            currentVersion,
            nextBytes,
          });
          if (committed instanceof Response) return committed;

          return new Response(
            JSON.stringify({
              LastModifiedTime: new Date().toISOString(),
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'X-WOPI-ItemVersion': String(committed.doc.doc_version),
              },
            },
          );
        });
      });
    }

    // server_file PutFile (consistent lock order: commit lock -> stat -> WOPI critical section -> final live auth -> lock check -> write)
    try {
      const meta = getOnlyOfficeDocumentMeta(claims.filePath!);
      const committed = await commitServerFileFromWopi(c.env.DB, toSyntheticServerClaims(claims), {
        bytes: nextBytes,
        mimeType: meta?.mimeType,
        runWithWopiLockCheck: async (existingSize, verifyLiveAccess, writeFn) => {
          return await lockManager.withLockCriticalSection(claims.fileId, async () => {
            const verifiedAllowedRoot = await verifyLiveAccess();
            const lockCheck = lockManager.checkPutLock(claims.fileId, requestLock, existingSize);
            if (!lockCheck.ok) {
              throw new WopiServerCommitError(409, 'wopi_lock_mismatch', lockCheck.currentLock);
            }
            return await writeFn(verifiedAllowedRoot);
          });
        },
      });
      return new Response(
        JSON.stringify({
          LastModifiedTime: new Date().toISOString(),
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-WOPI-ItemVersion': committed.version,
          },
        },
      );
    } catch (err) {
      if (err instanceof WopiServerCommitError) {
        if (err.status === 409) {
          return new Response(JSON.stringify({ error: err.code }), {
            status: 409,
            headers: {
              'Content-Type': 'application/json',
              'X-WOPI-Lock': err.currentLock ?? '',
            },
          });
        }
        return c.json({ error: err.code }, err.status);
      }
      const msg = err instanceof Error ? err.message : String(err);
      const errStatus = msg === FS_READ_ERROR_CODES.FORBIDDEN_PATH ? 403 : 502;
      return c.json({ error: msg || 'daemon_write_failed' }, errStatus);
    }
  });

  // ── WOPI Lock / GetLock / RefreshLock / Unlock ────────────────────────────
  routes.post('/files/:fileId', async (c): Promise<Response> => {
    const override = (c.req.header('X-WOPI-Override') ?? '').trim().toUpperCase();
    const requireWrite = override !== 'GET_LOCK';
    const claims = verifyWopiRequestToken(c);
    if (claims instanceof Response) return claims;
    if (requireWrite && !claims.canWrite) {
      return c.json({ error: 'read_only' }, 403);
    }

    const lockId = c.req.header('X-WOPI-Lock') ?? '';
    const oldLockId = c.req.header('X-WOPI-OldLock');

    return await lockManager.withLockCriticalSection(claims.fileId, async () => {
      // Final live authorization INSIDE the per-file queue right before mutating/reading locks
      const authCtx = await verifyLiveWopiAccess(c.env.DB, claims, { requireWrite });
      if (authCtx instanceof Response) return authCtx;

      switch (override) {
        case 'GET_LOCK': {
          const current = lockManager.getLock(claims.fileId) ?? '';
          return new Response(null, {
            status: 200,
            headers: { 'X-WOPI-Lock': current },
          });
        }
        case 'LOCK': {
          const result = lockManager.lock(claims.fileId, lockId, oldLockId);
          if (!result.ok) {
            return new Response(null, {
              status: result.status,
              headers: { 'X-WOPI-Lock': result.currentLock },
            });
          }
          return new Response(null, { status: 200 });
        }
        case 'UNLOCK_AND_RELOCK': {
          if (!oldLockId) {
            return c.json({ error: 'missing_old_lock' }, 400);
          }
          const result = lockManager.lock(claims.fileId, lockId, oldLockId);
          if (!result.ok) {
            return new Response(null, {
              status: result.status,
              headers: { 'X-WOPI-Lock': result.currentLock },
            });
          }
          return new Response(null, { status: 200 });
        }
        case 'REFRESH_LOCK': {
          const result = lockManager.refreshLock(claims.fileId, lockId);
          if (!result.ok) {
            return new Response(null, {
              status: result.status,
              headers: { 'X-WOPI-Lock': result.currentLock },
            });
          }
          return new Response(null, { status: 200 });
        }
        case 'UNLOCK': {
          const result = lockManager.unlock(claims.fileId, lockId);
          if (!result.ok) {
            return new Response(null, {
              status: result.status,
              headers: { 'X-WOPI-Lock': result.currentLock },
            });
          }
          return new Response(null, { status: 200 });
        }
        default:
          return c.json({ error: 'unsupported_wopi_override' }, 400);
      }
    });
  });

  return routes;
}
