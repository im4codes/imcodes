import { createHash } from 'node:crypto';
import { copyFile, link, mkdir, mkdtemp, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import {
  COLLAB_ATTACHMENT_RELAY_LIMITS,
  scanTaggedAttachmentReferences,
  type CollabDeferredAttachment,
  type CollabFailedAttachment,
  type CollabRelayedAttachment,
  type CollabTargetServer,
  type TaggedAttachmentReferenceSpan,
} from '../../shared/cross-server-collab.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import { sanitizeUploadFilename } from '../../shared/upload-filename.js';
import {
  enqueueCollabAsyncAttachmentRelay,
  formatDeferredAttachmentPlaceholder,
  formatRejectedAttachmentPlaceholder,
} from './collab-attachment-async-relay.js';
import {
  applyNonOverlappingReplacements,
  hasPotentialImplicitLocalAttachmentRefs,
  scanImplicitLocalAttachmentReferences,
  type ImplicitAttachmentRefSpan,
  type TextSpanReplacement,
} from './collab-implicit-path-scanner.js';
import { expandFilePreviewPath } from './file-preview-path-policy.js';
import {
  createDirectUploadFilename,
  ensureUploadDirectory,
  finalizeDirectUploadedFile,
  initFileTransfer,
  resolveUploadPathForName,
} from './file-transfer-handler.js';
import { classifyAuthorityDenial, MachineControlPlaneError } from './machine-exec-client.js';
import { resolveReadableRegularFile, sendFileToMachine as clientSendFileToMachine } from './machine-file-client.js';
import { withSharedMachineAuthorityRetry, type RefreshSharedMachineAuthorityFn } from './shared-machine-authority.js';
import type { DaemonCredential } from './machine-mcp-deps.js';

export type TaggedAttachmentReference = TaggedAttachmentReferenceSpan;

export interface RelayAttachmentSendResult {
  remotePath?: string;
  attachmentId: string;
  size: number;
  transport: string;
}

export interface AllowedAttachmentFileInfo {
  path: string;
  size?: number;
}

export type AllowedAttachmentFileCheck = (
  sourcePath: string,
) => Promise<AllowedAttachmentFileInfo | string | null>;

export interface ResolveCollabTargetServerIdOptions {
  explicitServerId?: string | null;
  /** Hint only — when `listTargets` is provided and target is not an explicit ID/UUID, a live lookup verifies uniqueness. */
  cachedServerId?: string | null;
  listTargets?: () => Promise<{ servers: readonly Pick<CollabTargetServer, 'serverId' | 'serverName'>[] }>;
}

export interface RelayMessageAttachmentsInput {
  message: string;
  files?: readonly string[];
  sourceServerId: string;
  /** Canonical target serverId; omit when using `resolveTargetServerId`. */
  targetServerId?: string | null;
  /**
   * Lazy resolver invoked only when at least one validated local file needs forwarding
   * (avoids extra network RPCs when a message only carries non-existent/invalid paths).
   */
  resolveTargetServerId?: () => Promise<string | null>;
  /** Invoked for each unique validated local regular file to transfer it to `targetServerId`. */
  sendFile: (sourcePath: string, targetServerId: string) => Promise<RelayAttachmentSendResult>;
  /**
   * Optional callback to deliver completion or sanitized failure messages for files
   * that exceed the inline size/budget thresholds and are deferred asynchronously.
   */
  deliverAsyncFollowUp?: (message: string, targetServerId: string) => Promise<void>;
  /** Optional shared concurrency gate across multiple target servers for one message. */
  withTransferSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Optional external barrier resolved once all foreground sync phases finish (prevents multi-server starvation). */
  startAsyncAfter?: Promise<void>;
  /**
   * Validates that a candidate path is a readable local regular file within policy boundaries.
   * Defaults to `resolveReadableRegularFile` from `machine-file-client.ts`.
   */
  allowedFileCheck?: AllowedAttachmentFileCheck;
  maxFiles?: number;
  maxConcurrency?: number;
  syncInlineMaxBytes?: number;
  syncInlineTotalMaxBytes?: number;
  asyncMaxFileBytes?: number;
  asyncMaxInflightJobs?: number;
}

export interface RelayMessageAttachmentsResult {
  message: string;
  targetServerId: string | null;
  relayed: CollabRelayedAttachment[];
  failed: CollabFailedAttachment[];
  deferred: CollabDeferredAttachment[];
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNREPRESENTABLE_TAG_CHARS_RE = /[()\r\n]/;

/**
 * Shared FIFO concurrency limiter so a multi-server broadcast shares ONE
 * `COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY` cap instead of multiplying
 * concurrency by the number of target machines.
 */
export function createConcurrencyLimiter(maxConcurrency: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const limit = Math.max(1, Math.trunc(maxConcurrency));
  let active = 0;
  const queue: Array<() => void> = [];
  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => { queue.push(resolve); });
    }
    active += 1;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

function sanitizeFailureReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim();
  return cleaned.slice(0, 200) || 'transfer_failed';
}

export function isLikelyLocalAttachmentPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true;
  if (isAbsolute(trimmed)) return true;
  return WINDOWS_DRIVE_PATH_RE.test(trimmed);
}

export function extractTaggedAttachmentReferences(message: string): TaggedAttachmentReference[] {
  return scanTaggedAttachmentReferences(message).refs;
}

export function hasPotentialLocalAttachmentRefs(message: string, files?: readonly string[]): boolean {
  if (Array.isArray(files) && files.some((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
    return true;
  }
  if (!message || (!message.includes('/') && !message.includes('\\'))) {
    return false;
  }
  const scanned = scanTaggedAttachmentReferences(message);
  if (
    scanned.refs.some((ref) => isLikelyLocalAttachmentPath(ref.rawPath))
    || scanned.unclosed.some((ref) => isLikelyLocalAttachmentPath(ref.rawPath))
  ) {
    return true;
  }
  const excludedRanges: Array<[number, number]> = [
    ...scanned.refs.map((ref): [number, number] => [ref.start, ref.end]),
    ...scanned.unclosed.map((ref): [number, number] => [ref.start, ref.end]),
  ];
  return hasPotentialImplicitLocalAttachmentRefs(message, excludedRanges);
}

/**
 * Format host/same-server message text by validating explicit `files[]`, deduplicating
 * against already-tagged `#N:(path)` references in `message` (reusing the same
 * scanner and `explicitPaths` disambiguation as cross-machine relays), and prepending
 * sequential `#K:(<canonicalPath>)` tags for unreferenced files. Performs zero transfers.
 */
export async function buildLocalMessageWithFiles(
  message: string,
  files: readonly string[] | undefined,
  allowedFileCheck?: AllowedAttachmentFileCheck,
  maxFiles = COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE,
  options?: {
    sessionName?: string;
    createLocalAlias?: (canonicalPath: string, sessionName?: string) => Promise<string>;
  },
): Promise<{ message: string; failed: CollabFailedAttachment[] }> {
  const rawFiles = Array.isArray(files)
    ? files.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim())
    : [];
  if (rawFiles.length === 0) {
    return { message, failed: [] };
  }
  const checkFile = allowedFileCheck ?? defaultAllowedFileCheck;
  const scanned = scanTaggedAttachmentReferences(message, { explicitPaths: rawFiles });
  let maxSeq = 0;
  for (const ref of scanned.refs) {
    if (ref.sequence > maxSeq) maxSeq = ref.sequence;
  }
  for (const ref of scanned.unclosed) {
    if (ref.sequence > maxSeq) maxSeq = ref.sequence;
  }

  const seenCanonical = new Set<string>();
  const registerCanonical = async (rawPath: string): Promise<{ path: string | null; reason: string | null }> => {
    const expanded = expandFilePreviewPath(rawPath.trim());
    try {
      const checked = await checkFile(expanded);
      if (typeof checked === 'string' && checked.trim()) return { path: checked.trim(), reason: null };
      if (checked && typeof checked === 'object' && typeof checked.path === 'string' && checked.path.trim()) {
        return { path: checked.path.trim(), reason: null };
      }
      return { path: null, reason: 'file_not_allowed' };
    } catch (err) {
      return { path: null, reason: sanitizeFailureReason(err) };
    }
  };

  for (const ref of scanned.refs) {
    if (!isLikelyLocalAttachmentPath(ref.rawPath)) continue;
    const checked = await registerCanonical(ref.rawPath);
    if (checked.path) seenCanonical.add(checked.path);
  }

  const failed: CollabFailedAttachment[] = [];
  const prependedTags: string[] = [];
  let acceptedCount = seenCanonical.size;
  for (const rawFile of rawFiles) {
    const checked = await registerCanonical(rawFile);
    if (!checked.path) {
      failed.push({ sourcePath: rawFile, reason: checked.reason ?? 'file_unavailable' });
      continue;
    }
    if (seenCanonical.has(checked.path)) continue;
    if (acceptedCount >= maxFiles) {
      failed.push({ sourcePath: rawFile, reason: 'max_files_exceeded' });
      continue;
    }
    let tagPath = checked.path;
    if (UNREPRESENTABLE_TAG_CHARS_RE.test(tagPath)) {
      const createAlias = options?.createLocalAlias ?? defaultCreateManagedLocalAlias;
      try {
        const aliasPath = (await createAlias(checked.path, options?.sessionName)).trim();
        if (!aliasPath || UNREPRESENTABLE_TAG_CHARS_RE.test(aliasPath)) {
          failed.push({ sourcePath: rawFile, reason: 'local_path_unrepresentable' });
          continue;
        }
        tagPath = aliasPath;
      } catch (err) {
        failed.push({ sourcePath: rawFile, reason: sanitizeFailureReason(err) });
        continue;
      }
    }
    seenCanonical.add(checked.path);
    acceptedCount += 1;
    maxSeq += 1;
    prependedTags.push(`#${maxSeq}:(${tagPath})`);
  }

  if (prependedTags.length === 0) {
    return { message, failed };
  }
  return {
    message: message ? `${prependedTags.join('\n')}\n\n${message}` : prependedTags.join('\n'),
    failed,
  };
}

export async function resolveCollabTargetServerId(
  targetServer: string,
  options: ResolveCollabTargetServerIdOptions = {},
): Promise<string | null> {
  const explicit = options.explicitServerId?.trim();
  if (explicit) return explicit;
  const rawTarget = targetServer.trim();
  if (!rawTarget) return null;
  if (UUID_RE.test(rawTarget)) return rawTarget;
  // When a live directory lookup is available, always verify name-to-serverId
  // uniqueness live instead of trusting a potentially stale cached mapping.
  if (options.listTargets) {
    try {
      const listing = await options.listTargets();
      const servers = Array.isArray(listing?.servers) ? listing.servers : [];
      const exactIdMatches = servers.filter((s) => s.serverId?.trim() === rawTarget);
      if (exactIdMatches.length === 1) return exactIdMatches[0]!.serverId.trim();
      if (exactIdMatches.length > 1) return null;
      const lowered = rawTarget.toLowerCase();
      const exactNameMatches = servers.filter((s) => s.serverName?.trim().toLowerCase() === lowered);
      if (exactNameMatches.length === 1) return exactNameMatches[0]!.serverId.trim();
      return null;
    } catch {
      return null;
    }
  }
  const cached = options.cachedServerId?.trim();
  return cached || null;
}

function buildParenSafeBasename(filePath: string): string {
  const original = basename(filePath);
  const ext = extname(original);
  const stem = ext ? original.slice(0, -ext.length) : original;
  const safeStem = stem
    .replace(/\s*[()\r\n]+\s*/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '') || 'file';
  const safeExt = ext.replace(/[()\r\n]+/g, '');
  const candidate = sanitizeUploadFilename(`${safeStem}${safeExt}`);
  return UNREPRESENTABLE_TAG_CHARS_RE.test(candidate)
    ? candidate.replace(/[()\r\n]+/g, '_')
    : candidate;
}

/**
 * Create a paren/newline-safe local alias inside the managed upload directory
 * (hardlink preferred, copy fallback across filesystems) and register it via
 * `finalizeDirectUploadedFile` so host/same-server consumers can read it under
 * the normal upload TTL lifecycle without deleting it on return.
 */
async function defaultCreateManagedLocalAlias(
  canonicalPath: string,
  sessionName?: string,
): Promise<string> {
  await initFileTransfer();
  const root = await ensureUploadDirectory();
  const safeName = buildParenSafeBasename(canonicalPath);
  const storageId = createDirectUploadFilename(safeName);
  const dest = resolveUploadPathForName(storageId, safeName, root);
  if (UNREPRESENTABLE_TAG_CHARS_RE.test(dest)) {
    throw new Error('local_path_unrepresentable');
  }
  await mkdir(dirname(dest), { recursive: true });
  let created = false;
  try {
    try {
      await link(canonicalPath, dest);
    } catch {
      await copyFile(canonicalPath, dest);
    }
    created = true;
    const st = await stat(dest);
    const clientUploadId = createHash('sha256')
      .update(JSON.stringify(['qc_local_alias', canonicalPath, storageId, st.size, st.mtimeMs]))
      .digest('base64url');
    const attachment = await finalizeDirectUploadedFile({
      clientUploadId,
      filename: storageId,
      originalName: safeName,
      resolved: dest,
      size: st.size,
      ...(sessionName ? { sessionName } : {}),
    });
    const finalPath = attachment.daemonPath?.trim() || dest;
    if (UNREPRESENTABLE_TAG_CHARS_RE.test(finalPath)) {
      throw new Error('local_path_unrepresentable');
    }
    return finalPath;
  } catch (err) {
    if (created) {
      await unlink(dest).catch(() => {});
    }
    throw err;
  }
}

/**
 * Legacy `#N:(path)` parsers split on the first `)`. When a local filename
 * contains parentheses or newlines, transfer it via a temporary hardlink
 * (copy fallback across filesystems) with a paren-safe basename so the target
 * `remotePath` stays representable on older daemons and web clients.
 */
async function withParenSafeTransferPath<T>(
  canonicalPath: string,
  useAlias: boolean,
  run: (transferPath: string) => Promise<T>,
): Promise<T> {
  if (!useAlias || !UNREPRESENTABLE_TAG_CHARS_RE.test(basename(canonicalPath))) {
    return run(canonicalPath);
  }
  const aliasDir = await mkdtemp(join(tmpdir(), 'imcodes-relay-'));
  const aliasPath = join(aliasDir, buildParenSafeBasename(canonicalPath));
  try {
    try {
      await link(canonicalPath, aliasPath);
    } catch {
      await copyFile(canonicalPath, aliasPath);
    }
    return await run(aliasPath);
  } finally {
    await rm(aliasDir, { recursive: true, force: true }).catch(() => {});
  }
}

interface CandidateEntry {
  displayPath: string;
  expandedPath: string;
  canonicalPath: string;
  size: number;
  fromTaggedBody: boolean;
  fromExplicitFiles: boolean;
  fromImplicitBody: boolean;
  refIndices: number[];
  implicitIndices: number[];
}

function defaultAllowedFileCheck(expandedPath: string): Promise<{ path: string; size: number }> {
  return resolveReadableRegularFile(expandedPath);
}

function formatMarkdownLinkDestination(remotePath: string): string {
  return /[\s()<>]/.test(remotePath) ? `<${remotePath}>` : remotePath;
}

/**
 * Extract explicit `#N:(/abs/path)` body references, explicit `files[]`, and
 * implicit local references (Markdown links/images, inline backtick rooted paths,
 * bare rooted paths outside fenced code blocks and URLs). Deduplicates by canonical
 * path, transfers each unique file once (inline sync for files within size budgets;
 * bounded non-blocking async relay for larger files when `deliverAsyncFollowUp` is
 * provided), and rewrites all body occurrences in-place.
 *
 * Non-existent, unreadable, directory, or policy-rejected implicit paths are silently
 * ignored (never reported in `failed[]` and left verbatim in text).
 */
export async function relayMessageAttachmentsToServer(
  input: RelayMessageAttachmentsInput,
): Promise<RelayMessageAttachmentsResult> {
  const sourceServerId = input.sourceServerId.trim();
  const initialTargetServerId = input.targetServerId?.trim() || null;
  if (sourceServerId && initialTargetServerId && sourceServerId === initialTargetServerId) {
    return {
      message: input.message,
      targetServerId: initialTargetServerId,
      relayed: [],
      failed: [],
      deferred: [],
    };
  }

  const rawFiles = Array.isArray(input.files)
    ? input.files.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim())
    : [];

  const scanned = scanTaggedAttachmentReferences(input.message, { explicitPaths: rawFiles });
  const allRefs = scanned.refs;
  let maxSeq = 0;
  for (const ref of allRefs) {
    if (ref.sequence > maxSeq) maxSeq = ref.sequence;
  }
  for (const ref of scanned.unclosed) {
    if (ref.sequence > maxSeq) maxSeq = ref.sequence;
  }

  const localRefs = allRefs
    .map((ref, idx) => ({ ref, idx }))
    .filter(({ ref }) => isLikelyLocalAttachmentPath(ref.rawPath));
  const localUnclosed = scanned.unclosed.filter((ref) => isLikelyLocalAttachmentPath(ref.rawPath));

  const excludedRanges: Array<[number, number]> = [
    ...allRefs.map((ref): [number, number] => [ref.start, ref.end]),
    ...scanned.unclosed.map((ref): [number, number] => [ref.start, ref.end]),
  ];
  const implicitRefs: ImplicitAttachmentRefSpan[] = scanImplicitLocalAttachmentReferences(
    input.message,
    excludedRanges,
  );

  if (localRefs.length === 0 && localUnclosed.length === 0 && rawFiles.length === 0 && implicitRefs.length === 0) {
    return {
      message: input.message,
      targetServerId: initialTargetServerId,
      relayed: [],
      failed: [],
      deferred: [],
    };
  }

  const checkFile = input.allowedFileCheck ?? defaultAllowedFileCheck;
  const maxFiles = Math.max(0, input.maxFiles ?? COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE);
  const maxConcurrency = Math.max(1, input.maxConcurrency ?? COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY);
  const syncInlineMaxBytes = input.syncInlineMaxBytes ?? COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES;
  const syncInlineTotalMaxBytes = input.syncInlineTotalMaxBytes ?? COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_TOTAL_MAX_BYTES;
  const asyncMaxFileBytes = input.asyncMaxFileBytes ?? COLLAB_ATTACHMENT_RELAY_LIMITS.ASYNC_MAX_FILE_BYTES;
  const asyncMaxInflightJobs = input.asyncMaxInflightJobs ?? COLLAB_ATTACHMENT_RELAY_LIMITS.ASYNC_MAX_INFLIGHT_JOBS;

  const candidates: CandidateEntry[] = [];
  const candidateIndexByKey = new Map<string, number>();
  const refToCandidateIndex = new Map<number, number>();
  const implicitToCandidateIndex = new Map<number, number>();
  const preFailedByKey = new Map<string, CollabFailedAttachment>();

  for (const badRef of localUnclosed) {
    const trimmed = badRef.rawPath.trim();
    const key = `${badRef.reason ?? 'unclosed'}:${trimmed}`;
    if (!preFailedByKey.has(key)) {
      preFailedByKey.set(key, {
        sourcePath: trimmed,
        reason: badRef.reason === 'ambiguous'
          ? 'ambiguous_attachment_reference'
          : 'unbalanced_attachment_reference',
      });
    }
  }

  const validateAndRegister = async (
    rawPath: string,
    origin: { kind: 'tagged'; refIdx: number } | { kind: 'explicit' } | { kind: 'implicit'; implicitIdx: number },
  ): Promise<void> => {
    const trimmed = rawPath.trim();
    const expandedPath = expandFilePreviewPath(trimmed);
    const normalizedFallbackKey = `raw:${resolve(expandedPath)}`;

    let canonicalPath: string | null = null;
    let fileSize = 0;
    let checkError: string | null = null;
    try {
      const checked = await checkFile(expandedPath);
      if (typeof checked === 'string' && checked.trim()) {
        canonicalPath = checked.trim();
      } else if (checked && typeof checked === 'object' && typeof checked.path === 'string' && checked.path.trim()) {
        canonicalPath = checked.path.trim();
        if (typeof checked.size === 'number' && Number.isFinite(checked.size) && checked.size >= 0) {
          fileSize = checked.size;
        }
      } else {
        checkError = 'file_not_allowed';
      }
    } catch (err) {
      checkError = sanitizeFailureReason(err);
    }

    if (!canonicalPath) {
      // Implicit paths (Markdown/backtick/bare) that are missing, unreadable,
      // directories, or policy-rejected are silently skipped (may be remote paths).
      if (origin.kind !== 'implicit' && !preFailedByKey.has(normalizedFallbackKey)) {
        preFailedByKey.set(normalizedFallbackKey, {
          sourcePath: trimmed,
          reason: checkError ?? 'file_unavailable',
        });
      }
      return;
    }

    const key = `real:${canonicalPath}`;
    const existingIdx = candidateIndexByKey.get(key);
    if (existingIdx !== undefined) {
      const existing = candidates[existingIdx]!;
      if (origin.kind === 'tagged') {
        existing.fromTaggedBody = true;
        existing.refIndices.push(origin.refIdx);
        refToCandidateIndex.set(origin.refIdx, existingIdx);
      } else if (origin.kind === 'explicit') {
        existing.fromExplicitFiles = true;
      } else {
        existing.fromImplicitBody = true;
        existing.implicitIndices.push(origin.implicitIdx);
        implicitToCandidateIndex.set(origin.implicitIdx, existingIdx);
      }
      return;
    }

    const nextIdx = candidates.length;
    candidateIndexByKey.set(key, nextIdx);
    candidates.push({
      displayPath: trimmed,
      expandedPath,
      canonicalPath,
      size: fileSize,
      fromTaggedBody: origin.kind === 'tagged',
      fromExplicitFiles: origin.kind === 'explicit',
      fromImplicitBody: origin.kind === 'implicit',
      refIndices: origin.kind === 'tagged' ? [origin.refIdx] : [],
      implicitIndices: origin.kind === 'implicit' ? [origin.implicitIdx] : [],
    });
    if (origin.kind === 'tagged') {
      refToCandidateIndex.set(origin.refIdx, nextIdx);
    } else if (origin.kind === 'implicit') {
      implicitToCandidateIndex.set(origin.implicitIdx, nextIdx);
    }
  };

  for (const { ref, idx } of localRefs) {
    await validateAndRegister(ref.rawPath, { kind: 'tagged', refIdx: idx });
  }
  for (const filePath of rawFiles) {
    await validateAndRegister(filePath, { kind: 'explicit' });
  }
  for (let i = 0; i < implicitRefs.length; i += 1) {
    await validateAndRegister(implicitRefs[i]!.normalizedPath, { kind: 'implicit', implicitIdx: i });
  }

  const failed: CollabFailedAttachment[] = [...preFailedByKey.values()];

  if (candidates.length === 0) {
    return {
      message: input.message,
      targetServerId: initialTargetServerId,
      relayed: [],
      failed,
      deferred: [],
    };
  }

  const resolvedTargetServerId = initialTargetServerId
    ?? (input.resolveTargetServerId ? await input.resolveTargetServerId() : null);

  if (!resolvedTargetServerId) {
    for (const candidate of candidates) {
      if (candidate.fromTaggedBody || candidate.fromExplicitFiles) {
        failed.push({
          sourcePath: candidate.displayPath,
          reason: 'target_server_unresolved',
        });
      }
    }
    return {
      message: input.message,
      targetServerId: null,
      relayed: [],
      failed,
      deferred: [],
    };
  }

  if (sourceServerId && resolvedTargetServerId === sourceServerId) {
    return {
      message: input.message,
      targetServerId: resolvedTargetServerId,
      relayed: [],
      failed: [],
      deferred: [],
    };
  }

  const acceptedCandidates = candidates.slice(0, maxFiles);
  const overflow = candidates.slice(maxFiles);
  for (const skipped of overflow) {
    if (skipped.fromTaggedBody || skipped.fromExplicitFiles) {
      failed.push({
        sourcePath: skipped.displayPath,
        reason: 'max_files_exceeded',
      });
    }
  }

  // Only create a real filesystem alias when using the default real-file checker
  // (custom unit-test checkers may pass synthetic non-existent paths).
  const useFilesystemAlias = input.allowedFileCheck === undefined;
  const syncEntries: Array<{ candidateIdx: number; candidate: CandidateEntry }> = [];
  const deferredEntries: Array<{
    candidateIdx: number;
    candidate: CandidateEntry;
    reason: 'size_limit' | 'total_size_limit';
  }> = [];

  let cumulativeSyncBytes = 0;
  const placeholderByCandidateIndex = new Map<number, string>();
  const prependedLines: string[] = [];
  for (let i = 0; i < acceptedCandidates.length; i += 1) {
    const candidate = acceptedCandidates[i]!;
    if (input.deliverAsyncFollowUp) {
      if (candidate.size > asyncMaxFileBytes) {
        const displayName = basename(candidate.canonicalPath) || basename(candidate.displayPath);
        failed.push({ sourcePath: candidate.displayPath, reason: FS_READ_ERROR_CODES.FILE_TOO_LARGE });
        const placeholder = formatRejectedAttachmentPlaceholder(displayName, candidate.size, FS_READ_ERROR_CODES.FILE_TOO_LARGE);
        placeholderByCandidateIndex.set(i, placeholder);
        if (candidate.fromExplicitFiles && !candidate.fromTaggedBody && !candidate.fromImplicitBody) {
          prependedLines.push(placeholder);
        }
        continue;
      }
      if (candidate.size > syncInlineMaxBytes) {
        deferredEntries.push({ candidateIdx: i, candidate, reason: 'size_limit' });
        continue;
      }
      if (cumulativeSyncBytes + candidate.size > syncInlineTotalMaxBytes) {
        deferredEntries.push({ candidateIdx: i, candidate, reason: 'total_size_limit' });
        continue;
      }
    }
    cumulativeSyncBytes += candidate.size;
    syncEntries.push({ candidateIdx: i, candidate });
  }

  const deferred: CollabDeferredAttachment[] = [];
  let releaseSyncBatch!: () => void;
  const syncBatchDone = new Promise<void>((resolve) => {
    releaseSyncBatch = resolve;
  });
  const asyncStartBarrier = input.startAsyncAfter
    ? Promise.all([syncBatchDone, input.startAsyncAfter]).then(() => undefined)
    : syncBatchDone;

  if (input.deliverAsyncFollowUp && deferredEntries.length > 0) {
    const deliverFollowUpFn = input.deliverAsyncFollowUp;
    for (const entry of deferredEntries) {
      const { candidateIdx, candidate, reason } = entry;
      const displayName = basename(candidate.canonicalPath) || basename(candidate.displayPath);
      const enqueueRes = enqueueCollabAsyncAttachmentRelay({
        sourcePath: candidate.displayPath,
        canonicalPath: candidate.canonicalPath,
        targetServerId: resolvedTargetServerId,
        size: candidate.size,
        displayName,
        maxInflightJobs: asyncMaxInflightJobs,
        startAfter: asyncStartBarrier,
        runTransfer: () => {
          const invokeWithAlias = () => withParenSafeTransferPath(
            candidate.canonicalPath,
            useFilesystemAlias,
            (transferPath) => input.sendFile(transferPath, resolvedTargetServerId),
          );
          return input.withTransferSlot ? input.withTransferSlot(invokeWithAlias) : invokeWithAlias();
        },
        deliverFollowUp: (msg) => deliverFollowUpFn(msg, resolvedTargetServerId),
      });
      if (!enqueueRes.accepted) {
        failed.push({ sourcePath: candidate.displayPath, reason: enqueueRes.reason });
        const placeholder = formatRejectedAttachmentPlaceholder(displayName, candidate.size, 'async_queue_full');
        placeholderByCandidateIndex.set(candidateIdx, placeholder);
        if (candidate.fromExplicitFiles && !candidate.fromTaggedBody && !candidate.fromImplicitBody) {
          prependedLines.push(placeholder);
        }
        continue;
      }
      const placeholder = formatDeferredAttachmentPlaceholder(displayName, candidate.size);
      placeholderByCandidateIndex.set(candidateIdx, placeholder);
      deferred.push({
        sourcePath: candidate.displayPath,
        size: candidate.size,
        mode: 'async',
        displayName,
        reason,
      });
      if (candidate.fromExplicitFiles && !candidate.fromTaggedBody && !candidate.fromImplicitBody) {
        prependedLines.push(placeholder);
      }
    }
  }

  const sendOutcomes = new Array<{ relayed?: CollabRelayedAttachment; failed?: CollabFailedAttachment }>(syncEntries.length);
  try {
    if (syncEntries.length > 0) {
      let nextIndex = 0;
      const workerCount = Math.min(maxConcurrency, syncEntries.length);
      const workers = Array.from({ length: workerCount }, async () => {
        for (;;) {
          const idx = nextIndex++;
          if (idx >= syncEntries.length) return;
          const { candidate } = syncEntries[idx]!;
          try {
            const invokeWithAlias = () => withParenSafeTransferPath(
              candidate.canonicalPath,
              useFilesystemAlias,
              (transferPath) => input.sendFile(transferPath, resolvedTargetServerId),
            );
            const res = await (input.withTransferSlot ? input.withTransferSlot(invokeWithAlias) : invokeWithAlias());
            const remotePath = res?.remotePath?.trim();
            if (!remotePath) {
              sendOutcomes[idx] = {
                failed: {
                  sourcePath: candidate.displayPath,
                  reason: 'missing_remote_path',
                },
              };
              continue;
            }
            if (UNREPRESENTABLE_TAG_CHARS_RE.test(remotePath)) {
              sendOutcomes[idx] = {
                failed: {
                  sourcePath: candidate.displayPath,
                  reason: 'remote_path_unrepresentable',
                },
              };
              continue;
            }
            sendOutcomes[idx] = {
              relayed: {
                sourcePath: candidate.displayPath,
                remotePath,
                attachmentId: res.attachmentId,
                transport: res.transport,
                size: res.size,
              },
            };
          } catch (err) {
            sendOutcomes[idx] = {
              failed: {
                sourcePath: candidate.displayPath,
                reason: sanitizeFailureReason(err),
              },
            };
          }
        }
      });
      await Promise.all(workers);
    }
  } finally {
    // Release deferred async jobs only after foreground sync transfers finish
    // so large async files can never starve small inline files.
    releaseSyncBatch();
  }

  const relayed: CollabRelayedAttachment[] = [];
  const remotePathByCandidateIndex = new Map<number, string>();

  for (let i = 0; i < sendOutcomes.length; i += 1) {
    const outcome = sendOutcomes[i];
    const { candidateIdx, candidate } = syncEntries[i]!;
    if (outcome?.relayed) {
      relayed.push(outcome.relayed);
      remotePathByCandidateIndex.set(candidateIdx, outcome.relayed.remotePath);
      if (candidate.fromExplicitFiles && !candidate.fromTaggedBody) {
        maxSeq += 1;
        prependedLines.push(`#${maxSeq}:(${outcome.relayed.remotePath})`);
      }
    } else if (outcome?.failed) {
      failed.push(outcome.failed);
    }
  }

  const replacements: TextSpanReplacement[] = [];
  if (remotePathByCandidateIndex.size > 0 || placeholderByCandidateIndex.size > 0) {
    for (let i = 0; i < allRefs.length; i += 1) {
      const candidateIdx = refToCandidateIndex.get(i);
      if (candidateIdx === undefined) continue;
      const ref = allRefs[i]!;
      const placeholder = placeholderByCandidateIndex.get(candidateIdx);
      if (placeholder) {
        replacements.push({ start: ref.start, end: ref.end, value: placeholder });
        continue;
      }
      const remotePath = remotePathByCandidateIndex.get(candidateIdx);
      if (remotePath) {
        replacements.push({ start: ref.start, end: ref.end, value: `#${ref.sequence}:(${remotePath})` });
      }
    }

    for (let i = 0; i < implicitRefs.length; i += 1) {
      const candidateIdx = implicitToCandidateIndex.get(i);
      if (candidateIdx === undefined) continue;
      const ref = implicitRefs[i]!;
      const placeholder = placeholderByCandidateIndex.get(candidateIdx);
      if (placeholder) {
        replacements.push({ start: ref.start, end: ref.end, value: placeholder });
        continue;
      }
      const remotePath = remotePathByCandidateIndex.get(candidateIdx);
      if (!remotePath) continue;
      if (ref.kind === 'markdown') {
        const destValue = ref.rawPath.includes(' ') || ref.rawPath.includes('\t') || /[\s()<>]/.test(remotePath)
          ? `<${remotePath}>`
          : formatMarkdownLinkDestination(remotePath);
        replacements.push({ start: ref.pathStart, end: ref.pathEnd, value: destValue });
      } else {
        replacements.push({ start: ref.pathStart, end: ref.pathEnd, value: remotePath });
      }
    }
  }

  let rewrittenMessage = applyNonOverlappingReplacements(input.message, replacements);
  if (prependedLines.length > 0) {
    rewrittenMessage = `${prependedLines.join('\n')}\n\n${rewrittenMessage}`;
  }

  return {
    message: rewrittenMessage,
    targetServerId: resolvedTargetServerId,
    relayed,
    failed,
    deferred,
  };
}

export interface RelayCollabSendAttachmentsOptions {
  targetServer: string;
  targetServerId?: string | null;
  cachedServerId?: string | null;
  message: string;
  files?: readonly string[];
  loadCredential: () => Promise<DaemonCredential | null>;
  listTargets?: () => Promise<{ servers: readonly Pick<CollabTargetServer, 'serverId' | 'serverName'>[] }>;
  sendFileToMachine?: typeof clientSendFileToMachine;
  fetchImpl?: typeof fetch;
  initialSharedMachineAuthority?: string | null;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  allowedFileCheck?: AllowedAttachmentFileCheck;
  withTransferSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Optional external barrier resolved once all foreground sync phases finish. */
  startAsyncAfter?: Promise<void>;
  /** Optional callback to deliver follow-up messages for deferred large files. */
  deliverAsyncFollowUp?: (message: string, targetServerId: string) => Promise<void>;
  /** Defaults to `false`: cross-machine message attachment relays must never use Server HTTP byte relay. */
  allowHttpRelay?: boolean;
  syncInlineMaxBytes?: number;
  syncInlineTotalMaxBytes?: number;
  asyncMaxFileBytes?: number;
  asyncMaxInflightJobs?: number;
}

/**
 * Convenience wrapper for `collab_send`, `quick_collab_send`, and `sendMirrorReplyAsync`:
 * resolves credentials, lazily verifies `targetServerId` live when files exist,
 * forwards files via `sendFileToMachine` with `sharedMachineAuthority` retry parity
 * and opt-in `403 target_forbidden` -> Tier 2 R2 version-skew fallback,
 * and returns the rewritten message, bound `targetServerId`, and relayed/failed/deferred summaries.
 */
export async function relayCollabSendAttachments(
  options: RelayCollabSendAttachmentsOptions,
): Promise<RelayMessageAttachmentsResult> {
  if (!hasPotentialLocalAttachmentRefs(options.message, options.files)) {
    return {
      message: options.message,
      targetServerId: options.targetServerId?.trim() || null,
      relayed: [],
      failed: [],
      deferred: [],
    };
  }

  let creds: DaemonCredential | null = null;
  try {
    creds = await options.loadCredential();
  } catch {
    creds = null;
  }
  const sendFileFn = options.sendFileToMachine ?? clientSendFileToMachine;

  return relayMessageAttachmentsToServer({
    message: options.message,
    files: options.files,
    sourceServerId: creds?.serverId ?? '',
    targetServerId: options.targetServerId?.trim() || null,
    allowedFileCheck: options.allowedFileCheck,
    withTransferSlot: options.withTransferSlot,
    startAsyncAfter: options.startAsyncAfter,
    deliverAsyncFollowUp: options.deliverAsyncFollowUp,
    syncInlineMaxBytes: options.syncInlineMaxBytes,
    syncInlineTotalMaxBytes: options.syncInlineTotalMaxBytes,
    asyncMaxFileBytes: options.asyncMaxFileBytes,
    asyncMaxInflightJobs: options.asyncMaxInflightJobs,
    resolveTargetServerId: async () => resolveCollabTargetServerId(options.targetServer, {
      explicitServerId: options.targetServerId,
      cachedServerId: options.cachedServerId,
      listTargets: options.listTargets,
    }),
    sendFile: async (sourcePath, targetServerId) => {
      if (!creds) {
        throw new Error('daemon credential unavailable');
      }
      type RelaySendAttempt =
        | { ok: true; value: RelayAttachmentSendResult }
        | { ok: false; err: unknown };
      const attemptOutcome = await withSharedMachineAuthorityRetry<RelaySendAttempt>(
        {
          loadSharedMachineAuthority: options.loadSharedMachineAuthority,
          refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
          ...(options.initialSharedMachineAuthority !== undefined
            ? { initialAuthority: options.initialSharedMachineAuthority }
            : {}),
        },
        async (authority) => {
          try {
            const value = await sendFileFn({
              serverUrl: creds.serverUrl,
              sourceServerId: creds.serverId,
              sourceToken: creds.token,
              targetServerId,
              sourcePath,
              allowHttpRelay: options.allowHttpRelay === true,
              fallbackToR2OnDirectTargetForbidden: true,
              ...(authority ? { sharedMachineAuthority: authority } : {}),
              ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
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
      if (!attemptOutcome.ok) {
        throw attemptOutcome.err;
      }
      return attemptOutcome.value;
    },
  });
}
