import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import * as path from 'node:path';
import { normalizeDiscoveryDirPath } from '../../shared/external-mcp-local.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';

export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

export async function getFileIdentity(
  filePath: string,
  expectedType: 'file' | 'socket',
): Promise<FileIdentity | null> {
  try {
    const st = await lstat(filePath, { bigint: true });
    if (st.isSymbolicLink()) return null;
    if (expectedType === 'file' && !st.isFile()) return null;
    if (expectedType === 'socket' && !st.isSocket()) return null;
    const uid = getCurrentUnixUid();
    if (uid !== null && Number(st.uid) !== uid) return null;
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/** Remove a file or Unix socket only if it is still a non-symlink matching the exact `(dev, ino)` owned by us. */
export async function unlinkIfMatchesIdentity(
  filePath: string,
  expectedType: 'file' | 'socket',
  expectedIdentity: FileIdentity | null,
): Promise<boolean> {
  if (!expectedIdentity) return false;
  try {
    const st = await lstat(filePath, { bigint: true });
    if (st.isSymbolicLink()) return false;
    if (expectedType === 'file' && !st.isFile()) return false;
    if (expectedType === 'socket' && !st.isSocket()) return false;
    const uid = getCurrentUnixUid();
    if (uid !== null && Number(st.uid) !== uid) return false;
    if (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino) return false;
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe whether a local IPC endpoint (Unix domain socket or Windows Named Pipe) currently
 * has a live listener accepting connections.
 */
export function probeLocalIpcEndpointLive(endpoint: string, timeoutMs = 400): Promise<'live' | 'dead' | 'unknown'> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection(endpoint);
    const timer = setTimeout(() => finish('unknown'), Math.max(50, timeoutMs));
    timer.unref?.();

    const finish = (state: 'live' | 'dead' | 'unknown') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(state);
    };

    socket.once('connect', () => finish('live'));
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT' || err.code === 'ENOTSOCK') {
        finish('dead');
        return;
      }
      finish('unknown');
    });
  });
}

export function getCurrentUnixUid(): number | null {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    return null;
  }
  return process.getuid();
}

/**
 * Ensure `dir` exists as a real directory (never a symlink) owned by the current UID (on Unix),
 * with mode `0o700` on Unix. Rejects symlink targets fail-closed.
 */
export async function ensureSecureExternalMcpDir(rawDir: string): Promise<string> {
  const dir = normalizeDiscoveryDirPath(rawDir);
  if (!dir) {
    throw new Error('external_mcp_dir_invalid');
  }
  // Check existing ancestors so a symlinked directory path fails closed even before mkdir.
  try {
    const existing = await lstat(dir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error('external_mcp_dir_insecure');
    }
    const uid = getCurrentUnixUid();
    if (uid !== null && existing.uid !== uid) {
      throw new Error('external_mcp_dir_wrong_owner');
    }
    if (process.platform !== 'win32') {
      try {
        await chmod(dir, 0o700);
      } catch {
        // Best-effort tightening; ownership already verified.
      }
    }
    return dir;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  await mkdir(dir, { recursive: true, mode: 0o700 });
  const created = await lstat(dir);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error('external_mcp_dir_insecure');
  }
  const uid = getCurrentUnixUid();
  if (uid !== null && created.uid !== uid) {
    throw new Error('external_mcp_dir_wrong_owner');
  }
  if (process.platform !== 'win32') {
    try {
      await chmod(dir, 0o700);
    } catch {
      // Best-effort tightening.
    }
  }
  return dir;
}

/** Read-only check that `dir` exists, is not a symlink, is a directory, and matches the current Unix UID. */
export async function verifySecureExternalMcpDir(rawDir: string): Promise<{ ok: true; dir: string; uid: number | null } | { ok: false; error: string }> {
  const dir = normalizeDiscoveryDirPath(rawDir);
  if (!dir) return { ok: false, error: 'external_mcp_dir_invalid' };
  try {
    const st = await lstat(dir);
    if (st.isSymbolicLink()) return { ok: false, error: 'external_mcp_dir_symlink' };
    if (!st.isDirectory()) return { ok: false, error: 'external_mcp_dir_not_directory' };
    const uid = getCurrentUnixUid();
    if (uid !== null && st.uid !== uid) return { ok: false, error: 'external_mcp_dir_wrong_owner' };
    return { ok: true, dir, uid };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { ok: false, error: code === 'ENOENT' ? 'external_mcp_dir_missing' : 'external_mcp_dir_inaccessible' };
  }
}

/**
 * Safely read a bounded regular file without following symlinks or blocking on FIFOs.
 * On Unix, enforces UID equality when `expectedUid !== null`.
 */
export async function readBoundedRegularFileNoFollow(
  filePath: string,
  maxBytes: number,
  expectedUid: number | null = getCurrentUnixUid(),
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string }> {
  let fh: FileHandle | null = null;
  try {
    const pre = await lstat(filePath);
    if (pre.isSymbolicLink()) return { ok: false, error: 'file_symlink_rejected' };
    if (!pre.isFile()) return { ok: false, error: 'file_not_regular' };
    if (expectedUid !== null && pre.uid !== expectedUid) return { ok: false, error: 'file_wrong_owner' };
    if (pre.size > maxBytes) return { ok: false, error: FS_READ_ERROR_CODES.FILE_TOO_LARGE };

    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fh = await open(filePath, flags);
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, error: 'file_not_regular' };
    if (expectedUid !== null && st.uid !== expectedUid) return { ok: false, error: 'file_wrong_owner' };
    if (st.size > maxBytes) return { ok: false, error: FS_READ_ERROR_CODES.FILE_TOO_LARGE };
    if (st.size === 0) return { ok: true, bytes: Buffer.alloc(0) };

    const buf = Buffer.allocUnsafe(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: false, error: FS_READ_ERROR_CODES.FILE_TOO_LARGE };
    }
    return { ok: true, bytes: buf.subarray(0, total) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') return { ok: false, error: 'file_symlink_rejected' };
    if (code === 'ENOENT') return { ok: false, error: 'file_missing' };
    return { ok: false, error: 'file_read_failed' };
  } finally {
    if (fh) {
      try { await fh.close(); } catch { /* ignore */ }
    }
  }
}

/** Write a file atomically with mode `0o600` (on Unix) while refusing to overwrite a symlink target. */
export async function writeAtomicSecureFile(filePath: string, content: string): Promise<void> {
  try {
    const existing = await lstat(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('external_mcp_target_insecure');
    }
    const uid = getCurrentUnixUid();
    if (uid !== null && existing.uid !== uid) {
      throw new Error('external_mcp_target_wrong_owner');
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw err;
  }

  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.tmp.${process.pid}.${randomBytes(8).toString('hex')}`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fh: FileHandle | null = null;
  try {
    fh = await open(tmpPath, flags, 0o600);
    await fh.writeFile(content, 'utf8');
    await fh.close();
    fh = null;
    if (process.platform !== 'win32') {
      try { await chmod(tmpPath, 0o600); } catch { /* best-effort */ }
    }
    await rename(tmpPath, filePath);
  } catch (err) {
    if (fh) {
      try { await fh.close(); } catch { /* ignore */ }
    }
    try { await unlink(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/** Safely remove a regular file or Unix domain socket, refusing symlinks or directories. */
export async function unlinkIfNotSymlink(filePath: string, allowedTypes: 'file' | 'socket' | 'file-or-socket'): Promise<boolean> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) return false;
    if (allowedTypes === 'file' && !st.isFile()) return false;
    if (allowedTypes === 'socket' && !st.isSocket()) return false;
    if (allowedTypes === 'file-or-socket' && !st.isFile() && !st.isSocket()) return false;
    const uid = getCurrentUnixUid();
    if (uid !== null && st.uid !== uid) return false;
    await unlink(filePath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return false;
    return false;
  }
}

/** Returns true when `pid` is alive on the current host. */
export function isPidAliveOnHost(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists under another privilege context (still alive).
    return code === 'EPERM';
  }
}

const CROSS_PROCESS_LOCK_STALE_MS = 15_000;
const CROSS_PROCESS_LOCK_TIMEOUT_MS = 5_000;

/**
 * Serialize endpoint bind/recovery/cleanup across BOTH in-process callers and separate
 * OS processes (e.g. CLI `serve` vs FULL daemon host) using an exclusive lock file.
 * Reclaims lock files only when they are non-symlink regular files owned by the current UID
 * and either their recorded PID is dead or the lock has expired.
 */
export async function withCrossProcessEndpointLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  timeoutMs = CROSS_PROCESS_LOCK_TIMEOUT_MS,
): Promise<T> {
  const uid = getCurrentUnixUid();
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const deadline = Date.now() + Math.max(200, timeoutMs);
  let lockIdentity: FileIdentity | null = null;

  while (true) {
    let fh: FileHandle | null = null;
    try {
      fh = await open(lockPath, flags, 0o600);
      await fh.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
      await fh.close();
      fh = null;
      lockIdentity = await getFileIdentity(lockPath, 'file');
      break;
    } catch (err) {
      if (fh) {
        try { await fh.close(); } catch { /* ignore */ }
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') {
        throw new Error('external_mcp_lock_symlink_rejected');
      }
      if (code !== 'EEXIST') {
        throw err;
      }
      // Inspect existing lock file for stale/dead-PID recovery without following symlinks.
      const stBefore = await getFileIdentity(lockPath, 'file');
      if (stBefore) {
        let shouldReclaim = false;
        const read = await readBoundedRegularFileNoFollow(lockPath, 512, uid);
        if (read.ok) {
          try {
            const parsed = JSON.parse(read.bytes.toString('utf8')) as { pid?: unknown; ts?: unknown };
            const ownerPid = typeof parsed.pid === 'number' ? parsed.pid : -1;
            const createdAt = typeof parsed.ts === 'number' ? parsed.ts : 0;
            if (
              (ownerPid > 0 && ownerPid !== process.pid && !isPidAliveOnHost(ownerPid))
              || (createdAt > 0 && Date.now() - createdAt > CROSS_PROCESS_LOCK_STALE_MS)
            ) {
              shouldReclaim = true;
            }
          } catch {
            // Unparseable lock file — check age via mtime below.
          }
        }
        if (!shouldReclaim) {
          try {
            const st = await lstat(lockPath);
            if (!st.isSymbolicLink() && st.isFile() && (uid === null || st.uid === uid)) {
              if (Date.now() - st.mtimeMs > CROSS_PROCESS_LOCK_STALE_MS) {
                shouldReclaim = true;
              }
            }
          } catch { /* ignore */ }
        }
        if (shouldReclaim) {
          await unlinkIfMatchesIdentity(lockPath, 'file', stBefore);
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error('external_mcp_endpoint_lock_timeout');
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  try {
    return await fn();
  } finally {
    await unlinkIfMatchesIdentity(lockPath, 'file', lockIdentity);
  }
}
