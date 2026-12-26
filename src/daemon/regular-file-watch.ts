import { stat, watch, type FileChangeInfo } from 'fs/promises';

export interface RegularFileIdentity {
  path: string;
  dev: number;
  ino: number;
}

export interface RegularFileStat {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface RegularFileWatchBinding {
  abort?: AbortController;
  identity?: RegularFileIdentity;
  generation?: number;
}

export function sameRegularFileIdentity(
  a: RegularFileIdentity | undefined,
  b: RegularFileIdentity | undefined,
): boolean {
  return Boolean(a && b && a.path === b.path && a.dev === b.dev && a.ino === b.ino);
}

export function isEnoentError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT');
}

export function stopRegularFileWatch(binding: RegularFileWatchBinding): void {
  const prevAbort = binding.abort;
  binding.abort = undefined;
  binding.identity = undefined;
  binding.generation = (binding.generation ?? 0) + 1;
  prevAbort?.abort();
}

export async function statRegularFile(filePath: string): Promise<RegularFileStat | null> {
  try {
    const s = await stat(filePath);
    if (!s.isFile()) return null;
    return {
      dev: Number(s.dev),
      ino: Number(s.ino),
      size: Number(s.size),
      mtimeMs: s.mtimeMs,
    };
  } catch {
    return null;
  }
}

/**
 * Compare candidate against current for rotation/rollover:
 * - Rejects missing or non-regular candidates (e.g. directories).
 * - Allows candidate when current is null, non-regular, or truly ENOENT.
 * - Fails closed on non-ENOENT IO errors reading current.
 */
export async function isCandidateNewerRegularFile(
  candidate: string,
  current: string | null,
): Promise<boolean> {
  const cs = await statRegularFile(candidate);
  if (!cs) return false;
  if (!current) return true;
  try {
    const curS = await stat(current);
    if (!curS.isFile()) return true;
    return cs.mtimeMs > curS.mtimeMs;
  } catch (err) {
    return isEnoentError(err);
  }
}

/**
 * Bind a Darwin kqueue regular-file watcher without ever passing a directory
 * (or non-regular file) to `fs.watch()`. Tracks `{ path, dev, ino }` so
 * same-path replacement revokes the old handle and rebinds cleanly.
 */
export async function bindDarwinRegularFileWatch(opts: {
  binding: RegularFileWatchBinding;
  filePath: string;
  isStopped: () => boolean;
  isActivePath: (filePath: string) => boolean;
  onChange: () => Promise<void>;
  onError?: (err: unknown) => void;
  knownStat?: { dev: number; ino: number } | null;
}): Promise<boolean> {
  const entryGen = opts.binding.generation ?? 0;
  const identityInfo = opts.knownStat !== undefined
    ? opts.knownStat
    : await statRegularFile(opts.filePath);

  if (
    opts.isStopped()
    || !opts.isActivePath(opts.filePath)
    || (opts.binding.generation ?? 0) !== entryGen
  ) {
    return false;
  }

  if (!identityInfo) {
    stopRegularFileWatch(opts.binding);
    return false;
  }

  const nextIdentity: RegularFileIdentity = {
    path: opts.filePath,
    dev: Number(identityInfo.dev),
    ino: Number(identityInfo.ino),
  };

  if (
    opts.binding.abort
    && !opts.binding.abort.signal.aborted
    && sameRegularFileIdentity(opts.binding.identity, nextIdentity)
  ) {
    return true;
  }

  stopRegularFileWatch(opts.binding);
  const fileAbort = new AbortController();
  const gen = (opts.binding.generation ?? 0) + 1;
  opts.binding.abort = fileAbort;
  opts.binding.identity = nextIdentity;
  opts.binding.generation = gen;

  void (async () => {
    try {
      const watcher = watch(opts.filePath, { persistent: false, signal: fileAbort.signal });
      for await (const _event of watcher as AsyncIterable<FileChangeInfo<string>>) {
        if (
          opts.isStopped()
          || fileAbort.signal.aborted
          || opts.binding.generation !== gen
          || !opts.isActivePath(opts.filePath)
        ) {
          break;
        }
        await opts.onChange();
      }
    } catch (err) {
      if (!opts.isStopped() && !fileAbort.signal.aborted && opts.binding.generation === gen) {
        opts.onError?.(err);
      }
    } finally {
      if (opts.binding.generation === gen && opts.binding.abort === fileAbort) {
        opts.binding.abort = undefined;
        opts.binding.identity = undefined;
      }
    }
  })();

  return true;
}
