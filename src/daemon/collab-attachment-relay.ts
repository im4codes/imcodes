import { createHash } from 'node:crypto';
import { copyFile, link, mkdir, mkdtemp, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import {
  COLLAB_ATTACHMENT_RELAY_LIMITS,
  scanTaggedAttachmentReferences,
  type CollabFailedAttachment,
  type CollabRelayedAttachment,
  type CollabTargetServer,
  type TaggedAttachmentReferenceSpan,
} from '../../shared/cross-server-collab.js';
import { sanitizeUploadFilename } from '../../shared/upload-filename.js';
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
  /** Optional shared concurrency gate across multiple target servers for one message. */
  withTransferSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Validates that a candidate path is a readable local regular file within policy boundaries.
   * Defaults to `resolveReadableRegularFile` from `machine-file-client.ts`.
   */
  allowedFileCheck?: (sourcePath: string) => Promise<{ path: string } | string | null>;
  maxFiles?: number;
  maxConcurrency?: number;
}

export interface RelayMessageAttachmentsResult {
  message: string;
  targetServerId: string | null;
  relayed: CollabRelayedAttachment[];
  failed: CollabFailedAttachment[];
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
  const scanned = scanTaggedAttachmentReferences(message);
  return scanned.refs.some((ref) => isLikelyLocalAttachmentPath(ref.rawPath))
    || scanned.unclosed.some((ref) => isLikelyLocalAttachmentPath(ref.rawPath));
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
  allowedFileCheck?: (sourcePath: string) => Promise<{ path: string } | string | null>,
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
  canonicalPath: string | null;
  fromBody: boolean;
  refIndices: number[];
}

function defaultAllowedFileCheck(expandedPath: string): Promise<{ path: string }> {
  return resolveReadableRegularFile(expandedPath);
}

/**
 * Extract `#N:(/abs/path)` body references (balanced parentheses) and merge explicit `files[]`,
 * deduplicate by canonical path, validate regular-file safety, transfer unique files to
 * `targetServerId` with bounded concurrency, rewrite body references to target `remotePath`,
 * and prepend sequential `#K:(<remotePath>)` tags for explicit `files[]` not already referenced.
 */
function formatMarkdownLinkDestination(remotePath: string): string {
  return /[\s()<>]/.test(remotePath) ? `<${remotePath}>` : remotePath;
}

/**
 * Rewrite inline Markdown link targets (`[label](src)` or `[label](<src>)`) ONLY
 * for paths that were already authorized and successfully relayed to the receiver,
 * so auto-mirrored replies never keep clickable links pointing at the sender's disk.
 */
function rewriteRelayedMarkdownLinkTargets(
  text: string,
  replacements: ReadonlyMap<string, string>,
): string {
  if (!text || replacements.size === 0 || !text.includes('](')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const marker = text.indexOf('](', i);
    if (marker < 0) {
      out += text.slice(i);
      break;
    }
    const destStart = marker + 2;
    out += text.slice(i, destStart);
    if (text[destStart] === '<') {
      const closeAngle = text.indexOf('>', destStart + 1);
      if (closeAngle > destStart && text[closeAngle + 1] === ')') {
        const rawDest = text.slice(destStart + 1, closeAngle).trim();
        const remote = replacements.get(rawDest);
        if (remote) {
          out += `<${remote}>)`;
          i = closeAngle + 2;
          continue;
        }
      }
      i = destStart;
      continue;
    }
    let depth = 0;
    let end = -1;
    for (let j = destStart; j < text.length; j += 1) {
      const ch = text[j];
      if (ch === '\n' || ch === '\r') break;
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        if (depth === 0) {
          end = j;
          break;
        }
        depth -= 1;
      }
    }
    if (end > destStart) {
      const rawDest = text.slice(destStart, end).trim();
      const remote = replacements.get(rawDest);
      if (remote) {
        out += `${formatMarkdownLinkDestination(remote)})`;
        i = end + 1;
        continue;
      }
    }
    i = destStart;
  }
  return out;
}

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

  if (localRefs.length === 0 && localUnclosed.length === 0 && rawFiles.length === 0) {
    return {
      message: input.message,
      targetServerId: initialTargetServerId,
      relayed: [],
      failed: [],
    };
  }

  const checkFile = input.allowedFileCheck ?? defaultAllowedFileCheck;
  const maxFiles = Math.max(0, input.maxFiles ?? COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE);
  const maxConcurrency = Math.max(1, input.maxConcurrency ?? COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY);

  const candidates: CandidateEntry[] = [];
  const candidateIndexByKey = new Map<string, number>();
  const refToCandidateIndex = new Map<number, number>();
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

  const validateAndRegister = async (rawPath: string, bodyRefIdx: number | null): Promise<void> => {
    const trimmed = rawPath.trim();
    const expandedPath = expandFilePreviewPath(trimmed);
    const normalizedFallbackKey = `raw:${resolve(expandedPath)}`;

    let canonicalPath: string | null = null;
    let checkError: string | null = null;
    try {
      const checked = await checkFile(expandedPath);
      if (typeof checked === 'string' && checked.trim()) {
        canonicalPath = checked.trim();
      } else if (checked && typeof checked === 'object' && typeof checked.path === 'string' && checked.path.trim()) {
        canonicalPath = checked.path.trim();
      } else {
        checkError = 'file_not_allowed';
      }
    } catch (err) {
      checkError = sanitizeFailureReason(err);
    }

    if (!canonicalPath) {
      if (!preFailedByKey.has(normalizedFallbackKey)) {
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
      if (bodyRefIdx !== null) {
        existing.fromBody = true;
        existing.refIndices.push(bodyRefIdx);
        refToCandidateIndex.set(bodyRefIdx, existingIdx);
      }
      return;
    }

    const nextIdx = candidates.length;
    candidateIndexByKey.set(key, nextIdx);
    candidates.push({
      displayPath: trimmed,
      expandedPath,
      canonicalPath,
      fromBody: bodyRefIdx !== null,
      refIndices: bodyRefIdx !== null ? [bodyRefIdx] : [],
    });
    if (bodyRefIdx !== null) {
      refToCandidateIndex.set(bodyRefIdx, nextIdx);
    }
  };

  for (const { ref, idx } of localRefs) {
    await validateAndRegister(ref.rawPath, idx);
  }
  for (const filePath of rawFiles) {
    await validateAndRegister(filePath, null);
  }

  const failed: CollabFailedAttachment[] = [...preFailedByKey.values()];

  if (candidates.length === 0) {
    return {
      message: input.message,
      targetServerId: initialTargetServerId,
      relayed: [],
      failed,
    };
  }

  const resolvedTargetServerId = initialTargetServerId
    ?? (input.resolveTargetServerId ? await input.resolveTargetServerId() : null);

  if (!resolvedTargetServerId) {
    for (const candidate of candidates) {
      failed.push({
        sourcePath: candidate.displayPath,
        reason: 'target_server_unresolved',
      });
    }
    return {
      message: input.message,
      targetServerId: null,
      relayed: [],
      failed,
    };
  }

  if (sourceServerId && resolvedTargetServerId === sourceServerId) {
    return {
      message: input.message,
      targetServerId: resolvedTargetServerId,
      relayed: [],
      failed: [],
    };
  }

  const toSend = candidates.slice(0, maxFiles);
  const overflow = candidates.slice(maxFiles);
  for (const skipped of overflow) {
    failed.push({
      sourcePath: skipped.displayPath,
      reason: 'max_files_exceeded',
    });
  }

  // Only create a real filesystem alias when using the default real-file checker
  // (custom unit-test checkers may pass synthetic non-existent paths).
  const useFilesystemAlias = input.allowedFileCheck === undefined;
  const sendOutcomes = new Array<{ relayed?: CollabRelayedAttachment; failed?: CollabFailedAttachment }>(toSend.length);
  let nextIndex = 0;
  const workerCount = Math.min(maxConcurrency, toSend.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= toSend.length) return;
      const candidate = toSend[idx]!;
      try {
        const invokeSend = (transferPath: string) => input.sendFile(transferPath, resolvedTargetServerId);
        const res = await withParenSafeTransferPath(
          candidate.canonicalPath!,
          useFilesystemAlias,
          (transferPath) => (input.withTransferSlot ? input.withTransferSlot(() => invokeSend(transferPath)) : invokeSend(transferPath)),
        );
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

  const relayed: CollabRelayedAttachment[] = [];
  const remotePathByCandidateIndex = new Map<number, string>();
  const prependedTags: string[] = [];

  for (let i = 0; i < sendOutcomes.length; i += 1) {
    const outcome = sendOutcomes[i];
    const candidate = toSend[i]!;
    if (outcome?.relayed) {
      relayed.push(outcome.relayed);
      remotePathByCandidateIndex.set(i, outcome.relayed.remotePath);
      if (!candidate.fromBody) {
        maxSeq += 1;
        prependedTags.push(`#${maxSeq}:(${outcome.relayed.remotePath})`);
      }
    } else if (outcome?.failed) {
      failed.push(outcome.failed);
    }
  }

  let rewrittenMessage = input.message;
  if (remotePathByCandidateIndex.size > 0 && allRefs.length > 0) {
    let rebuilt = '';
    let cursor = 0;
    for (let i = 0; i < allRefs.length; i += 1) {
      const ref = allRefs[i]!;
      rebuilt += input.message.slice(cursor, ref.start);
      const candidateIdx = refToCandidateIndex.get(i);
      const remotePath = candidateIdx !== undefined ? remotePathByCandidateIndex.get(candidateIdx) : undefined;
      if (remotePath) {
        rebuilt += `#${ref.sequence}:(${remotePath})`;
      } else {
        rebuilt += ref.fullMatch;
      }
      cursor = ref.end;
    }
    rebuilt += input.message.slice(cursor);
    rewrittenMessage = rebuilt;
  }

  if (remotePathByCandidateIndex.size > 0) {
    const markdownReplacements = new Map<string, string>();
    for (const [candidateIdx, remotePath] of remotePathByCandidateIndex) {
      const candidate = toSend[candidateIdx]!;
      markdownReplacements.set(candidate.displayPath, remotePath);
      markdownReplacements.set(candidate.expandedPath, remotePath);
      if (candidate.canonicalPath) {
        markdownReplacements.set(candidate.canonicalPath, remotePath);
      }
    }
    rewrittenMessage = rewriteRelayedMarkdownLinkTargets(rewrittenMessage, markdownReplacements);
  }

  if (prependedTags.length > 0) {
    rewrittenMessage = `${prependedTags.join('\n')}\n\n${rewrittenMessage}`;
  }

  return {
    message: rewrittenMessage,
    targetServerId: resolvedTargetServerId,
    relayed,
    failed,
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
  allowedFileCheck?: (sourcePath: string) => Promise<{ path: string } | string | null>;
  withTransferSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Defaults to `false`: cross-machine message attachment relays must never use Server HTTP byte relay. */
  allowHttpRelay?: boolean;
}

/**
 * Convenience wrapper for `collab_send` (and future cross-machine callers):
 * resolves credentials, lazily verifies `targetServerId` live when files exist,
 * forwards files via `sendFileToMachine` with `sharedMachineAuthority` retry parity,
 * and returns the rewritten message, bound `targetServerId`, and relayed/failed summaries.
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
