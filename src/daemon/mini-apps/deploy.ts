/**
 * Pure-Node `.tar.gz` extractor, atomic staging/rollback deployer, and remote
 * uploader for cross-machine Mini-Apps deployment ("always-on hosting mode").
 *
 * Security invariants:
 * - Enforces strict compressed size, uncompressed total byte count (zlib
 *   `maxOutputLength` + tar parser accounting), single-file size, and entry
 *   count caps before allocating or writing files.
 * - Accepts ONLY regular files (`'0'` / `'\0'`) and directories (`'5'`); rejects
 *   symlinks, hardlinks, FIFOs, device nodes, PAX/GNU extensions, absolute paths,
 *   Windows drive prefixes, `..` traversal, control characters, and `logs/`.
 * - Unpacks into an isolated staging directory under `apps/.staging/`, stops any
 *   running prior version cleanly before swapping, preserves `data/` by default on
 *   upgrade, strips source-server `bookmarkId`, and rolls back to the prior
 *   healthy version automatically if startup or health check fails.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { daemonServerAuthHeaders } from '../../../shared/daemon-server-auth.js';
import { daemonApiUrl } from '../../../shared/daemon-token-routes.js';
import {
  MINI_APP_ERROR_CODE,
  MINI_APPS_API_PATH,
  MINI_APPS_DEPLOY_SUBPATH,
  MINI_APPS_FILES,
  MINI_APPS_LIMITS,
  MINI_APPS_MANIFEST_VERSION,
  MiniAppError,
  isValidMiniAppId,
  normalizeMiniAppManifest,
  sanitizeMiniAppDownloadFilename,
  validateMiniAppRelativeEntryPath,
  type MiniAppDeployResult,
  type MiniAppManifest,
  type MiniAppRegistryEntry,
} from '../../../shared/mini-apps.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from '../shared-machine-authority.js';
import { exportMiniAppBackup } from './backup.js';
import type { MiniAppBookmarkEndpoint, MiniAppBookmarkSync } from './bookmark-sync.js';
import type { MiniAppPortAllocator } from './port-allocator.js';
import { assertNoSymlinkEscape, type MiniAppStore } from './store.js';
import type { MiniAppSupervisor } from './supervisor.js';

export interface ParsedTarEntry {
  relPath: string;
  isDirectory: boolean;
  mode: number;
  data: Buffer;
}

export interface ExtractArchiveLimits {
  maxArchiveBytes?: number;
  maxUncompressedBytes?: number;
  maxFiles?: number;
  maxSingleFileBytes?: number;
}

function readCString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  const end = nul >= 0 ? nul : slice.length;
  return slice.subarray(0, end).toString('utf8');
}

function parseOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readCString(buf, offset, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new MiniAppError('invalid_archive', `Invalid octal field in tar header: "${raw}"`);
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MiniAppError('invalid_archive', 'Tar header numeric field overflow');
  }
  return value;
}

function verifyTarChecksum(header: Buffer): boolean {
  const expected = parseOctal(header, 148, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += (i >= 148 && i < 156) ? 0x20 : header[i]!;
  }
  return expected === unsignedSum;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

export function parseUstarTarGz(
  archiveBuffer: Buffer,
  limits: ExtractArchiveLimits = {},
): ParsedTarEntry[] {
  const maxArchiveBytes = limits.maxArchiveBytes ?? MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES;
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? MINI_APPS_LIMITS.DEPLOY_MAX_UNCOMPRESSED_BYTES;
  const maxFiles = limits.maxFiles ?? MINI_APPS_LIMITS.DEPLOY_MAX_FILES;
  const maxSingleFileBytes = limits.maxSingleFileBytes ?? MINI_APPS_LIMITS.DEPLOY_MAX_SINGLE_FILE_BYTES;

  if (!Buffer.isBuffer(archiveBuffer) || archiveBuffer.length === 0) {
    throw new MiniAppError('invalid_archive', 'Deploy archive is empty');
  }
  if (archiveBuffer.length > maxArchiveBytes) {
    throw new MiniAppError(
      'deploy_too_large',
      `Deploy archive exceeds maximum compressed size (${maxArchiveBytes} bytes)`,
    );
  }
  if (archiveBuffer.length < 2 || archiveBuffer[0] !== 0x1f || archiveBuffer[1] !== 0x8b) {
    throw new MiniAppError('invalid_archive', 'Deploy archive is not a valid gzip stream');
  }

  let tarBuf: Buffer;
  try {
    // Pass maxOutputLength + 1 block headroom so tar-bombs fail immediately inside zlib.
    tarBuf = gunzipSync(archiveBuffer, {
      maxOutputLength: maxUncompressedBytes + 512 * (maxFiles + 4),
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new MiniAppError(
        'deploy_too_large',
        `Decompressed archive exceeds maximum allowed size (${maxUncompressedBytes} bytes)`,
        { cause: err },
      );
    }
    throw new MiniAppError(
      'invalid_archive',
      `Failed to decompress deploy archive: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  if (tarBuf.length % 512 !== 0) {
    throw new MiniAppError('invalid_archive', 'Truncated or unaligned tar stream');
  }

  const entries: ParsedTarEntry[] = [];
  const seenPaths = new Set<string>();
  let totalUncompressed = 0;
  let entryCount = 0;
  let offset = 0;

  while (offset + 512 <= tarBuf.length) {
    if (isZeroBlock(tarBuf, offset)) {
      break;
    }
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    if (!verifyTarChecksum(header)) {
      throw new MiniAppError('invalid_archive', 'Tar header checksum mismatch');
    }

    const typeByte = header[156]!;
    const typeChar = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    if (typeChar !== '0' && typeChar !== '5') {
      throw new MiniAppError(
        'invalid_archive',
        `Unsupported or unsafe tar entry type "${typeChar}" (symlinks, hardlinks, devices, and extensions are rejected)`,
      );
    }

    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    const joined = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const isDirectory = typeChar === '5';
    const trimmed = isDirectory ? joined.replace(/\/+$/, '') : joined;
    if (!trimmed) {
      throw new MiniAppError('invalid_archive', 'Tar archive contains an empty entry path');
    }

    const pathCheck = validateMiniAppRelativeEntryPath(trimmed);
    if (!pathCheck.ok) {
      throw new MiniAppError('invalid_path', `Unsafe archive path "${trimmed}": ${pathCheck.error}`);
    }
    const relPath = pathCheck.value;
    if (relPath === MINI_APPS_FILES.LOGS_DIR || relPath.startsWith(`${MINI_APPS_FILES.LOGS_DIR}/`)) {
      throw new MiniAppError('invalid_archive', `Deploy archive must not contain ${MINI_APPS_FILES.LOGS_DIR}/ entries`);
    }
    if (seenPaths.has(relPath)) {
      throw new MiniAppError('invalid_archive', `Duplicate entry in deploy archive: ${relPath}`);
    }
    seenPaths.add(relPath);

    const mode = parseOctal(header, 100, 8) & 0o777;
    const size = parseOctal(header, 124, 12);

    if (isDirectory && size !== 0) {
      throw new MiniAppError('invalid_archive', `Directory entry must have zero size: ${relPath}`);
    }
    if (size > maxSingleFileBytes) {
      throw new MiniAppError(
        'deploy_too_large',
        `Archive file "${relPath}" exceeds maximum single-file size (${maxSingleFileBytes} bytes)`,
      );
    }

    entryCount += 1;
    if (entryCount > maxFiles) {
      throw new MiniAppError(
        'deploy_too_large',
        `Deploy archive exceeds maximum entry count (${maxFiles})`,
      );
    }
    if (!isDirectory) {
      totalUncompressed += size;
      if (totalUncompressed > maxUncompressedBytes) {
        throw new MiniAppError(
          'deploy_too_large',
          `Deploy archive exceeds maximum uncompressed size (${maxUncompressedBytes} bytes)`,
        );
      }
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + paddedSize > tarBuf.length) {
      throw new MiniAppError('invalid_archive', `Truncated file payload in deploy archive: ${relPath}`);
    }
    const data = size > 0 ? Buffer.from(tarBuf.subarray(offset, offset + size)) : Buffer.alloc(0);
    offset += paddedSize;

    entries.push({
      relPath,
      isDirectory,
      mode: mode || (isDirectory ? 0o755 : 0o644),
      data,
    });
  }

  return entries;
}

function copyDirectoryWithoutSymlinks(srcReal: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  const items = readdirSync(srcReal, { withFileTypes: true });
  for (const item of items) {
    const srcPath = join(srcReal, item.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) continue;
    const destPath = join(destDir, item.name);
    if (st.isDirectory()) {
      copyDirectoryWithoutSymlinks(realpathSync(srcPath), destPath);
    } else if (st.isFile()) {
      cpSync(srcPath, destPath);
    }
  }
}

export interface PackedMiniAppBundle {
  appId: string;
  filename: string;
  sizeBytes: number;
  fileCount: number;
  sqliteSnapshots: string[];
  archiveBuffer: Buffer;
  dataBase64: string;
}

export async function packMiniAppForDeploy(
  store: MiniAppStore,
  appId: string,
  limits: { maxArchiveBytes?: number } = {},
): Promise<PackedMiniAppBundle> {
  if (!isValidMiniAppId(appId)) {
    throw new MiniAppError('invalid_app_id', `Invalid mini-app id: ${String(appId)}`);
  }
  const maxBytes = limits.maxArchiveBytes ?? MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES;
  const tempDir = mkdtempSync(join(tmpdir(), 'imcodes-miniapp-deploy-'));
  try {
    if (process.platform !== 'win32') {
      try { chmodSync(tempDir, 0o700); } catch { /* best effort */ }
    }
    const outputPath = join(tempDir, sanitizeMiniAppDownloadFilename(appId));
    const backup = await exportMiniAppBackup({ store, appId, outputPath });
    if (backup.sizeBytes > maxBytes) {
      throw new MiniAppError(
        'deploy_too_large',
        `Mini-app bundle exceeds deploy limit (${backup.sizeBytes} > ${maxBytes} bytes)`,
      );
    }
    const archiveBuffer = readFileSync(backup.archivePath);
    return {
      appId,
      filename: sanitizeMiniAppDownloadFilename(appId, backup.createdAt),
      sizeBytes: archiveBuffer.byteLength,
      fileCount: backup.fileCount,
      sqliteSnapshots: backup.sqliteSnapshots,
      archiveBuffer,
      dataBase64: archiveBuffer.toString('base64'),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export interface DeployFromArchiveDeps {
  store: MiniAppStore;
  portAllocator: MiniAppPortAllocator;
  supervisor: MiniAppSupervisor;
  bookmarkSync: MiniAppBookmarkSync | null;
}

export interface DeployFromArchiveParams {
  archiveBuffer: Buffer;
  expectedAppId?: string;
  preserveData?: boolean;
  autoStart?: boolean;
  pinned?: boolean;
  startImmediately?: boolean;
  limits?: ExtractArchiveLimits;
}

const deployQueues = new Map<string, Promise<unknown>>();

function serializeDeploy<T>(appId: string, fn: () => Promise<T>): Promise<T> {
  const prev = deployQueues.get(appId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(() => undefined, () => undefined).finally(() => {
    if (deployQueues.get(appId) === tracked) {
      deployQueues.delete(appId);
    }
  });
  deployQueues.set(appId, tracked);
  return next;
}

function ensureStagingRoot(store: MiniAppStore): string {
  const rootReal = store.ensureAppsRootReal();
  const stagingRoot = assertNoSymlinkEscape(rootReal, join(rootReal, '.staging'));
  mkdirSync(stagingRoot, { recursive: true });
  if (process.platform !== 'win32') {
    try { chmodSync(stagingRoot, 0o700); } catch { /* best effort */ }
  }
  return realpathSync(stagingRoot);
}

export async function deployMiniAppFromArchive(
  deps: DeployFromArchiveDeps,
  params: DeployFromArchiveParams,
): Promise<MiniAppDeployResult> {
  const { store, portAllocator, supervisor, bookmarkSync } = deps;
  const preserveData = params.preserveData !== false;
  const startImmediately = params.startImmediately !== false;

  if (params.expectedAppId !== undefined && !isValidMiniAppId(params.expectedAppId)) {
    throw new MiniAppError('invalid_app_id', `Invalid target appId: ${String(params.expectedAppId)}`);
  }

  // Parse and validate archive completely before touching any app directory or stopping any process.
  const entries = parseUstarTarGz(params.archiveBuffer, params.limits);
  const manifestEntry = entries.find((e) => !e.isDirectory && e.relPath === MINI_APPS_FILES.MANIFEST);
  if (!manifestEntry) {
    throw new MiniAppError('invalid_archive', `Deploy archive is missing ${MINI_APPS_FILES.MANIFEST}`);
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch (err) {
    throw new MiniAppError('invalid_manifest', 'Archive app.json is not valid JSON', { cause: err });
  }
  const normalizedCheck = normalizeMiniAppManifest(rawManifest);
  if (!normalizedCheck.ok) {
    throw new MiniAppError(normalizedCheck.code, normalizedCheck.error);
  }
  const incomingManifest = normalizedCheck.value;
  const appId = incomingManifest.id;

  if (params.expectedAppId && appId !== params.expectedAppId) {
    throw new MiniAppError(
      'invalid_manifest',
      `Archive app id "${appId}" does not match requested appId "${params.expectedAppId}"`,
    );
  }

  const entryExists = entries.some((e) => !e.isDirectory && e.relPath === incomingManifest.entry);
  if (!entryExists) {
    throw new MiniAppError(
      'invalid_archive',
      `Archive is missing entry file "${incomingManifest.entry}"`,
    );
  }

  return serializeDeploy(appId, async () => {
    const rootReal = store.ensureAppsRootReal();
    const stagingRoot = ensureStagingRoot(store);
    const runTag = `${appId}-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const stagingDir = join(stagingRoot, `pkg-${runTag}`);
    const rollbackDir = join(stagingRoot, `prev-${runTag}`);
    const brokenDir = join(stagingRoot, `broken-${runTag}`);
    const targetDir = assertNoSymlinkEscape(rootReal, join(rootReal, appId));

    mkdirSync(stagingDir, { recursive: true });
    let stopEntered = false;
    let rollbackCreated = false;
    let swapped = false;
    let registryMutated = false;
    let committed = false;
    let restored = false;
    let rollbackAttempted = false;
    let previousRegistryEntry: MiniAppRegistryEntry | null = null;
    let previousManifest: MiniAppManifest | null = null;
    let wasRunningBefore = false;
    let upgraded = false;
    let finalManifest!: MiniAppManifest;

    const rollbackPrevious = async (opts: { restartIfPreviouslyRunning: boolean }): Promise<{ ok: boolean; error?: string }> => {
      rollbackAttempted = true;
      const problems: string[] = [];
      const needsDirOrRegistryRollback = swapped || rollbackCreated || registryMutated;
      if (needsDirOrRegistryRollback) {
        try {
          await supervisor.stopAndRunLocked(appId, async () => {
            if (swapped && existsSync(targetDir)) {
              try {
                renameSync(targetDir, brokenDir);
                swapped = false;
              } catch (mvErr) {
                problems.push(`failed to isolate broken dir: ${mvErr instanceof Error ? mvErr.message : String(mvErr)}`);
                return;
              }
            }
            if (rollbackCreated && existsSync(rollbackDir) && !existsSync(targetDir)) {
              try {
                renameSync(rollbackDir, targetDir);
                rollbackCreated = false;
                restored = true;
              } catch (rvErr) {
                problems.push(`failed to restore previous dir: ${rvErr instanceof Error ? rvErr.message : String(rvErr)}`);
                return;
              }
            } else if (!rollbackCreated) {
              restored = true;
            }
            if (registryMutated) {
              try {
                await store.restoreRegistryEntry(appId, previousRegistryEntry);
                registryMutated = false;
              } catch (regErr) {
                problems.push(`failed to restore registry entry: ${regErr instanceof Error ? regErr.message : String(regErr)}`);
                restored = false;
              }
            }
            supervisor.forgetApp(appId);
          });
        } catch (lockErr) {
          problems.push(`failed during rollback lock: ${lockErr instanceof Error ? lockErr.message : String(lockErr)}`);
        }
      } else {
        // Disk directory and registry were never modified (e.g. initial rename threw EBUSY).
        restored = true;
      }
      if (problems.length > 0) {
        return { ok: false, error: problems.join('; ') };
      }
      if (opts.restartIfPreviouslyRunning && upgraded && wasRunningBefore && restored) {
        await supervisor.startApp(appId).catch((restartErr) => {
          problems.push(`failed to restart previous version: ${restartErr instanceof Error ? restartErr.message : String(restartErr)}`);
        });
      }
      return problems.length > 0 ? { ok: false, error: problems.join('; ') } : { ok: true };
    };

    try {
      const stagingReal = realpathSync(stagingDir);
      for (const entry of entries) {
        const dest = assertNoSymlinkEscape(stagingReal, join(stagingReal, entry.relPath));
        if (entry.isDirectory) {
          mkdirSync(dest, { recursive: true });
        } else {
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, entry.data);
          if (process.platform !== 'win32') {
            try { chmodSync(dest, entry.mode & 0o777); } catch { /* best effort */ }
          }
        }
      }
      mkdirSync(assertNoSymlinkEscape(stagingReal, join(stagingReal, MINI_APPS_FILES.DATA_DIR)), { recursive: true });
      mkdirSync(assertNoSymlinkEscape(stagingReal, join(stagingReal, MINI_APPS_FILES.LOGS_DIR)), { recursive: true });

      // Capture live running state BEFORE stopAndRunLocked stops the existing app.
      if (existsSync(targetDir)) {
        upgraded = true;
        wasRunningBefore = supervisor.isLiveChild(appId)
          || supervisor.getAppStatus(appId).state === 'healthy';
      }

      stopEntered = true;
      await supervisor.stopAndRunLocked(appId, async () => {
        const existingDirExists = existsSync(targetDir);
        upgraded = existingDirExists;
        if (existingDirExists) {
          const st = lstatSync(targetDir);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new MiniAppError('symlink_escape', `Target mini-app path is not a regular directory: ${appId}`);
          }
          try {
            previousManifest = await store.getApp(appId);
          } catch {
            previousManifest = null;
          }
          const reg = await store.readRegistry();
          previousRegistryEntry = reg.apps[appId] ?? null;
        }

        const commitInstallWithPort = async (assignedPort: number): Promise<void> => {
          const now = Date.now();
          // Target deploy always enables bookmark sync by default and defaults pinned to true
          // (source enabled=false or pinned=false must never suppress target bookmark creation).
          const targetBookmark = {
            ...(incomingManifest.bookmark?.path ? { path: incomingManifest.bookmark.path } : {}),
            enabled: true,
            pinned: params.pinned ?? true,
          };
          const manifestNormalized = normalizeMiniAppManifest({
            ...incomingManifest,
            manifestVersion: MINI_APPS_MANIFEST_VERSION,
            port: assignedPort,
            autoStart: params.autoStart !== undefined ? params.autoStart : incomingManifest.autoStart,
            bookmark: targetBookmark,
            bookmarkId: previousManifest?.bookmarkId,
            createdAt: previousManifest?.createdAt ?? incomingManifest.createdAt,
            updatedAt: now,
          }, now);
          if (!manifestNormalized.ok) {
            throw new MiniAppError(manifestNormalized.code, manifestNormalized.error);
          }
          finalManifest = manifestNormalized.value;
          // Never inherit source bookmarkId when deploying fresh onto a new target server.
          if (!previousManifest?.bookmarkId && finalManifest.bookmarkId) {
            delete finalManifest.bookmarkId;
          }

          if (existingDirExists) {
            renameSync(targetDir, rollbackDir);
            rollbackCreated = true;

            // Preserve target's existing data/ on upgrade unless explicitly replaced.
            if (preserveData) {
              const prevDataDir = join(rollbackDir, MINI_APPS_FILES.DATA_DIR);
              if (existsSync(prevDataDir) && !lstatSync(prevDataDir).isSymbolicLink()) {
                const stagedDataDir = assertNoSymlinkEscape(stagingReal, join(stagingReal, MINI_APPS_FILES.DATA_DIR));
                rmSync(stagedDataDir, { recursive: true, force: true });
                copyDirectoryWithoutSymlinks(realpathSync(prevDataDir), stagedDataDir);
              }
            }
          }

          writeFileSync(
            assertNoSymlinkEscape(stagingReal, join(stagingReal, MINI_APPS_FILES.MANIFEST)),
            `${JSON.stringify(finalManifest, null, 2)}\n`,
          );

          renameSync(stagingDir, targetDir);
          swapped = true;
          await store.registerDeployedManifest(finalManifest);
          registryMutated = true;
        };

        if (previousManifest?.port) {
          await portAllocator.runLocked(async () => {
            await commitInstallWithPort(previousManifest!.port!);
          });
        } else {
          const activePorts = new Set<number>();
          for (const status of Object.values(supervisor.getRuntimeSnapshot())) {
            if (status.port !== null && status.state !== 'stopped') {
              activePorts.add(status.port);
            }
          }
          // Hold the port allocation lock across port selection, directory swap, and registry write
          // so concurrent deploys of distinct appIds can never reserve the same port.
          await portAllocator.allocateAndCommit(
            appId,
            {
              preferredPort: incomingManifest.port,
              excludedPorts: activePorts,
              persist: false,
            },
            async (alloc) => {
              await commitInstallWithPort(alloc.port);
            },
          );
        }
      });

      let runtime = supervisor.getAppStatus(appId);
      if (startImmediately) {
        try {
          runtime = await supervisor.startApp(appId);
        } catch (startErr) {
          const rb = await rollbackPrevious({ restartIfPreviouslyRunning: true });
          const detail = startErr instanceof Error ? startErr.message : String(startErr);
          if (!rb.ok) {
            const recoveryNote = rollbackCreated && existsSync(rollbackDir)
              ? ` Recovery copy preserved at ${rollbackDir}.`
              : '';
            throw new MiniAppError(
              'deploy_failed',
              `Deployed mini-app "${appId}" failed health check (${detail}) and rollback failed (${rb.error}).${recoveryNote}`,
              { cause: startErr },
            );
          }
          throw new MiniAppError(
            'deploy_failed',
            `Deployed mini-app "${appId}" failed health check and was rolled back: ${detail}`,
            { cause: startErr },
          );
        }
        // Re-read final manifest in case startup bumped the port on conflict.
        try {
          finalManifest = await store.getApp(appId);
        } catch { /* keep last known manifest */ }
      }

      committed = true;

      let bookmarkId: string | null = finalManifest.bookmarkId ?? null;
      let bookmarkSynced = false;
      let bookmarkSyncError: string | undefined;
      if (bookmarkSync && runtime.state === 'healthy' && runtime.port !== null) {
        try {
          const syncRes = await bookmarkSync.syncApp(appId);
          bookmarkSynced = Boolean(syncRes.synced);
          if (syncRes.bookmarkId) bookmarkId = syncRes.bookmarkId;
          if (!syncRes.synced) {
            bookmarkSyncError = syncRes.error ?? (syncRes.queued ? 'queued' : 'bookmark_sync_skipped');
          }
        } catch (syncErr) {
          bookmarkSynced = false;
          bookmarkSyncError = syncErr instanceof Error ? syncErr.message : String(syncErr);
        }
      }

      return {
        appId,
        manifest: finalManifest,
        runtime,
        upgraded,
        preservedData: upgraded && preserveData,
        fileCount: entries.filter((e) => !e.isDirectory).length,
        ...(bookmarkId ? { bookmarkId } : {}),
        bookmarkSynced,
        ...(bookmarkSyncError ? { bookmarkSyncError } : {}),
        deployedAt: Date.now(),
      };
    } catch (err) {
      if (!committed && !rollbackAttempted && (stopEntered || swapped || rollbackCreated || registryMutated)) {
        const rb = await rollbackPrevious({ restartIfPreviouslyRunning: true });
        if (!rb.ok) {
          const recoveryNote = rollbackCreated && existsSync(rollbackDir)
            ? ` Recovery copy preserved at ${rollbackDir}.`
            : '';
          const origDetail = err instanceof Error ? err.message : String(err);
          throw new MiniAppError(
            'deploy_failed',
            `Failed to deploy mini-app "${appId}" (${origDetail}) and rollback failed (${rb.error}).${recoveryNote}`,
            { cause: err },
          );
        }
      }
      if (err instanceof MiniAppError) throw err;
      throw new MiniAppError(
        'deploy_failed',
        `Failed to deploy mini-app "${appId}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    } finally {
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
      if (existsSync(brokenDir)) rmSync(brokenDir, { recursive: true, force: true });
      // Never delete the only recoverable backup copy if rollback did not complete.
      if (existsSync(rollbackDir) && (committed || restored || !rollbackCreated)) {
        rmSync(rollbackDir, { recursive: true, force: true });
      }
    }
  });
}

export interface DeployToRemoteParams {
  appId: string;
  targetServerId: string;
  preserveData?: boolean;
  autoStart?: boolean;
  pinned?: boolean;
  startImmediately?: boolean;
}

export interface DeployToRemoteDeps {
  store: MiniAppStore;
  getEndpoint?: () => Promise<MiniAppBookmarkEndpoint | null> | MiniAppBookmarkEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

async function loadDefaultEndpoint(): Promise<MiniAppBookmarkEndpoint | null> {
  try {
    const { loadCredentials } = await import('../../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

export async function deployMiniAppToRemote(
  deps: DeployToRemoteDeps,
  params: DeployToRemoteParams,
): Promise<MiniAppDeployResult> {
  const targetServerId = params.targetServerId.trim();
  if (!targetServerId) {
    throw new MiniAppError(MINI_APP_ERROR_CODE.INVALID_REQUEST, 'targetServerId is required');
  }
  const endpoint = await (deps.getEndpoint ?? loadDefaultEndpoint)();
  if (!endpoint) {
    throw new MiniAppError(MINI_APP_ERROR_CODE.FORBIDDEN, 'Daemon is not bound to a server account');
  }

  const packed = await packMiniAppForDeploy(deps.store, params.appId);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const baseUrl = endpoint.workerUrl.replace(/\/+$/, '');
  const path = `${MINI_APPS_API_PATH}${MINI_APPS_DEPLOY_SUBPATH}?serverId=${encodeURIComponent(targetServerId)}`;
  const url = daemonApiUrl(baseUrl, 'POST', path);
  const bodyJson = JSON.stringify({
    appId: packed.appId,
    archiveBase64: packed.dataBase64,
    ...(params.preserveData !== undefined ? { preserveData: params.preserveData } : {}),
    ...(params.autoStart !== undefined ? { autoStart: params.autoStart } : {}),
    ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
    ...(params.startImmediately !== undefined ? { startImmediately: params.startImmediately } : {}),
  });

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    deps.timeoutMs ?? MINI_APPS_LIMITS.DEPLOY_RPC_TIMEOUT_MS,
  );
  timer.unref?.();

  try {
    type AttemptOutcome =
      | { ok: true; data: MiniAppDeployResult }
      | { ok: false; error: MiniAppError };
    const outcome = await withSharedMachineAuthorityRetry<AttemptOutcome>(
      {
        loadSharedMachineAuthority: deps.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: deps.refreshSharedMachineAuthority,
      },
      async (authority) => {
        const headers = daemonServerAuthHeaders(
          { serverId: endpoint.serverId, token: endpoint.token, sharedMachineAuthority: authority },
          { 'Content-Type': 'application/json' },
        );
        const res = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: bodyJson,
          signal: controller.signal,
        });
        let payload: Record<string, unknown> | null = null;
        try {
          payload = await res.json() as Record<string, unknown>;
        } catch {
          payload = null;
        }
        if (isSharedMachineAuthorityInvalidationResponse(res, payload)) {
          const message = typeof payload?.message === 'string'
            ? payload.message
            : `Remote deploy authority rejected (HTTP ${res.status})`;
          return {
            result: { ok: false, error: new MiniAppError(MINI_APP_ERROR_CODE.FORBIDDEN, message) },
            authorityInvalidated: true,
          };
        }
        if (!res.ok || !payload || payload.ok !== true) {
          const rawCode = typeof payload?.error === 'string' ? payload.error : '';
          const message = typeof payload?.message === 'string'
            ? payload.message
            : `Remote deploy failed (HTTP ${res.status})`;
          if (rawCode === MINI_APP_ERROR_CODE.CONTROLLED_NODE_DENIED) throw new MiniAppError(MINI_APP_ERROR_CODE.CONTROLLED_NODE_DENIED, message);
          if (rawCode === MINI_APP_ERROR_CODE.DAEMON_OFFLINE || res.status === 503) throw new MiniAppError(MINI_APP_ERROR_CODE.DAEMON_OFFLINE, message);
          if (rawCode === MINI_APP_ERROR_CODE.DEPLOY_TOO_LARGE || res.status === 413) throw new MiniAppError(MINI_APP_ERROR_CODE.DEPLOY_TOO_LARGE, message);
          if (rawCode === MINI_APP_ERROR_CODE.FORBIDDEN || res.status === 403 || res.status === 401) throw new MiniAppError(MINI_APP_ERROR_CODE.FORBIDDEN, message);
          if (rawCode === MINI_APP_ERROR_CODE.TIMEOUT || res.status === 504) throw new MiniAppError(MINI_APP_ERROR_CODE.TIMEOUT, message);
          if (rawCode === MINI_APP_ERROR_CODE.INVALID_ARCHIVE) throw new MiniAppError(MINI_APP_ERROR_CODE.INVALID_ARCHIVE, message);
          throw new MiniAppError(MINI_APP_ERROR_CODE.DEPLOY_FAILED, message);
        }
        const data = payload.data as Partial<MiniAppDeployResult> | null | undefined;
        if (
          !data
          || typeof data !== 'object'
          || typeof data.appId !== 'string'
          || !data.appId
          || !data.manifest
          || typeof data.manifest !== 'object'
          || !data.runtime
          || typeof data.runtime !== 'object'
        ) {
          throw new MiniAppError(MINI_APP_ERROR_CODE.DEPLOY_FAILED, 'Remote deploy returned an invalid or empty result payload');
        }
        return {
          result: { ok: true, data: data as MiniAppDeployResult },
          authorityInvalidated: false,
        };
      },
    );
    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.data;
  } catch (err) {
    if (err instanceof MiniAppError) throw err;
    throw new MiniAppError(
      'deploy_failed',
      `Failed to upload mini-app "${params.appId}" to server ${targetServerId}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
  }
}
