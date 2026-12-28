/**
 * Target-daemon inbound attachment materialization for Quick-Collab deliveries.
 *
 * When a Web/App user attaches files and sends `@all`/`@member` across servers,
 * the browser uploads ONCE to the host server and sends only lightweight JSON
 * `originAttachments` metadata. Each remote target daemon pulls those files
 * directly from `originServerId` using `fetchFileFromMachine({ allowHttpRelay: false })`
 * (Tier 1 direct P2P -> Tier 2 Cloudflare R2 presigned relay if enabled; NEVER
 * Server HTTP byte relay), commits them under local `~/.imcodes/uploads/<id>/<safeName>`
 * via `finalizeDirectUploadedFile`, and rewrites `#N:(<originPath>)` tags in the
 * inbound body before dispatching to the target AI session.
 */
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import {
  COLLAB_ATTACHMENT_RELAY_LIMITS,
  scanTaggedAttachmentReferences,
} from '../../shared/cross-server-collab.js';
import type { QuickCollabOriginAttachment } from '../../shared/quick-collab-agents.js';
import { sanitizeUploadFilename } from '../../shared/upload-filename.js';
import logger from '../util/logger.js';
import { createConcurrencyLimiter } from './collab-attachment-relay.js';
import {
  createDirectUploadFilename,
  ensureUploadDirectory,
  finalizeDirectUploadedFile,
  initFileTransfer,
  resolveUploadPathForName,
} from './file-transfer-handler.js';
import { classifyAuthorityDenial, MachineControlPlaneError } from './machine-exec-client.js';
import { fetchFileFromMachine as defaultFetchFileFromMachine } from './machine-file-client.js';
import type { DaemonCredential } from './machine-mcp-deps.js';
import { withSharedMachineAuthorityRetry, type RefreshSharedMachineAuthorityFn } from './shared-machine-authority.js';

const UNREPRESENTABLE_TAG_CHARS_RE = /[()\r\n]/;

function buildSafeInboundFilename(rawName: string | undefined, rawPath: string): string {
  const candidate = (rawName && rawName.trim()) ? basename(rawName.trim()) : basename(rawPath);
  const ext = extname(candidate);
  const stem = ext ? candidate.slice(0, -ext.length) : candidate;
  const safeStem = stem
    .replace(/\s*[()\r\n]+\s*/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '') || 'file';
  const safeExt = ext.replace(/[()\r\n]+/g, '');
  const sanitized = sanitizeUploadFilename(`${safeStem}${safeExt}`);
  return UNREPRESENTABLE_TAG_CHARS_RE.test(sanitized)
    ? sanitized.replace(/[()\r\n]+/g, '_')
    : (sanitized || 'file');
}

function isLikelyOriginPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true;
  if (isAbsolute(trimmed)) return true;
  return /^[A-Za-z]:[\\/]/.test(trimmed);
}

export interface MaterializedInboundAttachmentResult {
  body: string;
  pulled: Array<{
    sourcePath: string;
    localPath: string;
    attachmentId: string;
    transport: string;
    size: number;
  }>;
  failed: Array<{
    sourcePath: string;
    reason: string;
  }>;
}

export interface MaterializeQuickCollabInboundAttachmentsInput {
  body: string;
  messageId: string;
  originServerId: string;
  selfServerId: string;
  targetSessionName: string;
  originAttachments?: readonly QuickCollabOriginAttachment[];
  loadCredential: () => Promise<DaemonCredential | null>;
  fetchFileFromMachine?: typeof defaultFetchFileFromMachine;
  finalizeUploadedFile?: typeof finalizeDirectUploadedFile;
  prepareDestination?: (safeName: string, storageId: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  withTransferSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  maxFiles?: number;
  maxConcurrency?: number;
}

function sanitizeFailureReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) || 'fetch_failed';
}

export async function materializeQuickCollabInboundAttachments(
  input: MaterializeQuickCollabInboundAttachmentsInput,
): Promise<MaterializedInboundAttachmentResult> {
  const rawOriginAttachments = Array.isArray(input.originAttachments) ? input.originAttachments : [];
  if (
    rawOriginAttachments.length === 0
    || !input.originServerId
    || !input.selfServerId
    || input.originServerId === input.selfServerId
  ) {
    return { body: input.body, pulled: [], failed: [] };
  }

  const creds = await input.loadCredential().catch(() => null);
  if (!creds?.serverUrl || !creds?.serverId || !creds?.token) {
    return {
      body: input.body,
      pulled: [],
      failed: rawOriginAttachments.map((a) => ({ sourcePath: a.path, reason: 'daemon_credential_unavailable' })),
    };
  }

  const maxFiles = Math.max(0, input.maxFiles ?? COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE);
  const maxConcurrency = Math.max(1, input.maxConcurrency ?? COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY);
  const limiter = input.withTransferSlot ?? createConcurrencyLimiter(maxConcurrency);
  const fetchFileFn = input.fetchFileFromMachine ?? defaultFetchFileFromMachine;
  const finalizeFn = input.finalizeUploadedFile ?? finalizeDirectUploadedFile;

  // Deduplicate by origin path while keeping sequence references intact.
  const uniqueByPath = new Map<string, QuickCollabOriginAttachment>();
  for (const att of rawOriginAttachments) {
    if (!att || typeof att.path !== 'string') continue;
    const trimmedPath = att.path.trim();
    if (!isLikelyOriginPath(trimmedPath)) continue;
    if (!uniqueByPath.has(trimmedPath)) {
      uniqueByPath.set(trimmedPath, {
        seq: att.seq,
        path: trimmedPath,
        ...(att.name ? { name: att.name } : {}),
        ...(att.attachmentId ? { attachmentId: att.attachmentId } : {}),
      });
    }
  }

  const entries = [...uniqueByPath.values()];
  const toPull = entries.slice(0, maxFiles);
  const failed: MaterializedInboundAttachmentResult['failed'] = entries.slice(maxFiles).map((att) => ({
    sourcePath: att.path,
    reason: 'max_files_exceeded',
  }));
  const pulled: MaterializedInboundAttachmentResult['pulled'] = [];
  const localPathByOriginPath = new Map<string, string>();

  const defaultPrepareDestination = async (safeName: string, storageId: string): Promise<string> => {
    await initFileTransfer();
    const root = await ensureUploadDirectory();
    const dest = resolveUploadPathForName(storageId, safeName, root);
    const { mkdir } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await mkdir(dirname(dest), { recursive: true });
    return dest;
  };
  const prepareDest = input.prepareDestination ?? defaultPrepareDestination;

  await Promise.all(toPull.map(async (att) => {
    const safeName = buildSafeInboundFilename(att.name, att.path);
    const storageId = createDirectUploadFilename(safeName);
    let destinationPath = '';
    try {
      destinationPath = await prepareDest(safeName, storageId);
      const clientUploadId = createHash('sha256')
        .update(JSON.stringify(['qc_inbound', input.messageId, input.originServerId, att.path, storageId]))
        .digest('base64url');
      const fetchResult = await limiter(async () => {
        type Attempt = { ok: true; value: Awaited<ReturnType<typeof defaultFetchFileFromMachine>> } | { ok: false; err: unknown };
        const outcome = await withSharedMachineAuthorityRetry<Attempt>(
          {
            loadSharedMachineAuthority: input.loadSharedMachineAuthority,
            refreshSharedMachineAuthority: input.refreshSharedMachineAuthority,
          },
          async (authority) => {
            try {
              const value = await fetchFileFn({
                serverUrl: creds.serverUrl,
                sourceServerId: creds.serverId,
                sourceToken: creds.token,
                targetServerId: input.originServerId,
                sourcePath: att.path,
                destinationPath,
                overwrite: false,
                allowHttpRelay: false,
                ...(att.attachmentId ? { sourceAttachmentId: att.attachmentId } : {}),
                ...(authority ? { sharedMachineAuthority: authority } : {}),
                ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
              });
              return { result: { ok: true, value }, authorityInvalidated: false };
            } catch (err) {
              const invalidated = err instanceof MachineControlPlaneError
                && err.kind === 'http_status'
                && err.details?.status === 403
                && classifyAuthorityDenial(err) === 'confirmed_turn_invalidation';
              return { result: { ok: false, err }, authorityInvalidated: invalidated };
            }
          },
        );
        if (!outcome.ok) throw outcome.err;
        return outcome.value;
      });
      const finalized = await finalizeFn({
        clientUploadId,
        filename: storageId,
        originalName: safeName,
        resolved: destinationPath,
        size: fetchResult.size,
        sessionName: input.targetSessionName,
      });
      const localPath = finalized.daemonPath;
      localPathByOriginPath.set(att.path, localPath);
      pulled.push({
        sourcePath: att.path,
        localPath,
        attachmentId: finalized.id,
        transport: fetchResult.transport,
        size: fetchResult.size,
      });
    } catch (err) {
      if (destinationPath) {
        await unlink(destinationPath).catch(() => {});
      }
      const reason = sanitizeFailureReason(err);
      failed.push({ sourcePath: att.path, reason });
      logger.warn(
        { messageId: input.messageId, originServerId: input.originServerId, sourcePath: att.path, reason },
        'Quick-collab inbound attachment pull failed (no HTTP relay fallback); continuing with text',
      );
    }
  }));

  if (localPathByOriginPath.size === 0) {
    return { body: input.body, pulled, failed };
  }

  // Rewrite matching `#N:(<originPath>)` tags inside the inbound body to the landed local paths.
  // Supply known origin paths as `explicitPaths` so legal filenames containing unbalanced
  // parentheses + spaces (e.g. `shot) 1.png`) match unambiguously instead of duplicating `#N:`.
  const scanned = scanTaggedAttachmentReferences(input.body, {
    explicitPaths: toPull.map((att) => att.path),
  });
  const replacedOriginPaths = new Set<string>();
  let rewritten = input.body;
  if (scanned.refs.length > 0) {
    let rebuilt = '';
    let cursor = 0;
    for (const ref of scanned.refs) {
      rebuilt += input.body.slice(cursor, ref.start);
      const localPath = localPathByOriginPath.get(ref.rawPath.trim());
      if (localPath && !UNREPRESENTABLE_TAG_CHARS_RE.test(localPath)) {
        rebuilt += `#${ref.sequence}:(${localPath})`;
        replacedOriginPaths.add(ref.rawPath.trim());
      } else {
        rebuilt += ref.fullMatch;
      }
      cursor = ref.end;
    }
    rebuilt += input.body.slice(cursor);
    rewritten = rebuilt;
  }

  // If an origin attachment wasn't explicitly referenced in `body`, prepend its landed tag.
  const missingTags: string[] = [];
  for (const att of toPull) {
    const localPath = localPathByOriginPath.get(att.path);
    if (!localPath || replacedOriginPaths.has(att.path) || UNREPRESENTABLE_TAG_CHARS_RE.test(localPath)) continue;
    missingTags.push(`#${att.seq}:(${localPath})`);
  }
  if (missingTags.length > 0) {
    rewritten = rewritten ? `${missingTags.join('\n')}\n\n${rewritten}` : missingTags.join('\n');
  }

  return { body: rewritten, pulled, failed };
}
