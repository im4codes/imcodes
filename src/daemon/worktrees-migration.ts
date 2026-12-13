import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp, link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { expandUserStatePath, setDaemonWorktreesRoot } from '../config.js';
import { execFileOffMain, execFileOffMainCallback } from '../util/exec-helper.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import { isReapedProcessState, linuxProcStatLiveness } from './daemon-lock-identity.mjs';
import {
  acquireInstanceLock,
  DaemonInstanceLockError,
  daemonProcessAppearsRunning,
  type InstanceLockHandle,
  readInstanceLockMetadata,
  releaseInstanceLock,
  updateInstanceLockDiagnostics,
  windowsDaemonLockPipeName,
} from './instance-lock.js';
import { acquireWorktreeRunLock, releaseWorktreeRunLock } from './supervision-worktree-gc.js';
import { resolveSupervisionWorktreesRoot } from './supervision-worktree-inspector.js';
import { resolveTaskPairsDbPath } from './task-pairs/store.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const PROCESS_PROBE_TIMEOUT_MS = 20_000;
const PROC_TEARDOWN_SETTLE_DELAY_MS = 15;
const GIT_TIMEOUT_MS = 30_000;
const MAX_DISCOVERY_DEPTH = 5;
const MIGRATION_JOURNAL_FILENAME = 'worktrees-migration-journal.json';
const MIGRATION_LOCK_FILENAME = 'worktrees-migration.lock';
const GC_LOCK_FILENAME = '.supervision-worktree-gc.lock';
const GC_JOURNAL_FILENAME = '.supervision-worktree-gc-journal.json';

export interface ActiveProcessMatch {
  pid: number;
  cwd: string;
  target: string;
}

export type ProcessProbeResult =
  | { ok: true; matches: ActiveProcessMatch[] }
  | { ok: false; reason: string };

export interface DiscoveredWorktreeRepo {
  srcRepo: string;
  dstRepo: string;
  srcMetadataPath?: string;
  dstMetadataPath?: string;
}

export type WorktreeMigrationBlockerKind =
  | 'gc_lock'
  | 'gc_journal_pending'
  | 'migration_lock'
  | 'daemon_running'
  | 'process_inside'
  | 'process_probe_unavailable'
  | 'destination_exists';

export interface WorktreeMigrationBlocker {
  kind: WorktreeMigrationBlockerKind;
  path: string;
  pid?: number;
  message: string;
}

export interface MigratedWorktreeRecord {
  srcRepo: string;
  dstRepo: string;
  method: 'git_worktree_move' | 'copy_repair' | 'rename' | 'copy' | 'recovered';
  metadataUpdated: boolean;
}

export interface FailedWorktreeRecord {
  srcRepo: string;
  dstRepo: string;
  error: string;
}

export interface WorktreesMigrationResult {
  ok: boolean;
  dryRun: boolean;
  blocked: boolean;
  sourceRoot: string;
  targetRoot: string;
  discovered: number;
  migrated: MigratedWorktreeRecord[];
  failed: FailedWorktreeRecord[];
  blockers: WorktreeMigrationBlocker[];
  dbUpdatedPairs: number;
  configUpdated: boolean;
}

export interface WorktreesMigrationOptions {
  targetRoot: string;
  sourceRoot?: string;
  cwd?: string;
  dryRun?: boolean;
  updateConfig?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ProcessProbeDeps {
  lsofCommand?: string;
  lsofTimeoutMs?: number;
  lsofMaxBuffer?: number;
  procRoot?: string;
  currentUid?: number;
  procTransitionDelayMs?: number;
  procFs?: {
    lstat?: typeof lstat;
    readdir?: typeof readdir;
    readlink?: typeof readlink;
    readFile?: typeof readFile;
  };
}

export interface WorktreesMigrationDeps {
  findProcessesInside?: (paths: readonly string[]) => Promise<ActiveProcessMatch[]>;
  probeProcessesInside?: (paths: readonly string[]) => Promise<ProcessProbeResult>;
  processProbeDeps?: ProcessProbeDeps;
  isProcessAlive?: (pid: number) => boolean;
  isDaemonRunning?: (lockPath: string) => { running: boolean; pid?: number };
  forceCrossDeviceFallback?: boolean;
  verifyMovedWorktree?: (dstRepo: string, commonDir?: string) => Promise<void>;
  beforeRepoMove?: (repo: DiscoveredWorktreeRepo) => Promise<void> | void;
  beforeMetadataPublish?: (dstMetadataPath: string) => Promise<void> | void;
  linkMetadata?: (existingPath: string, newPath: string) => Promise<void>;
  onStageTransition?: (stage: 'after_staged_before_mkdir' | 'after_mkdir_placeholder' | 'after_staging_rename', repo: DiscoveredWorktreeRepo) => Promise<void> | void;
  acquireGcLock?: (path: string, runId: string, now: number, pid: number, isAlive: (pid: number) => boolean) => Promise<boolean>;
  releaseGcLock?: (path: string, runId: string) => Promise<void>;
}

interface MigrationJournalRecord {
  status: 'in_progress' | 'moved';
  srcRepo: string;
  dstRepo: string;
  preMoveSrcReal?: string;
  commonDir?: string;
  gitDir?: string;
  isLinkedWorktree: boolean;
  hadGit: boolean;
  stagingBackup?: string;
  stagingDst?: string;
  stagingDstStat?: { dev: number; ino: number };
  placeholderStat?: { dev: number; ino: number };
  publishStage?: 'planned' | 'staged' | 'placeholder' | 'published';
  srcMetadataPath?: string;
  dstMetadataPath?: string;
  metadataUpdated: boolean;
  method: 'git_worktree_move' | 'copy_repair' | 'rename' | 'copy' | 'recovered';
}

interface MigrationJournal {
  version: 1;
  sourceRoot: string;
  targetRoot: string;
  records: MigrationJournalRecord[];
  updatedAt: number;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function defaultIsDaemonRunning(lockPath: string): { running: boolean; pid?: number } {
  const lock = readInstanceLockMetadata(lockPath);
  if (!lock) return { running: false };
  return daemonProcessAppearsRunning(lock.pid)
    ? { running: true, pid: lock.pid }
    : { running: false };
}

function isPathInsideOrEqual(parentPath: string, childPath: string): boolean {
  const rel = relative(parentPath, childPath);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== '..';
}

function buildNormalizedTargets(paths: readonly string[]): Array<{ original: string; matchers: string[] }> {
  const normalizedTargets: Array<{ original: string; matchers: string[] }> = [];
  for (const input of paths) {
    const resolved = resolve(input);
    const matchers = [resolved];
    try {
      const real = realpathSync(resolved);
      if (real !== resolved) matchers.push(real);
    } catch {
      // Target may not exist on disk yet.
    }
    normalizedTargets.push({ original: resolved, matchers });
  }
  return normalizedTargets;
}

function matchTargetPath(
  candidatePath: string,
  targets: readonly { original: string; matchers: string[] }[],
): string | undefined {
  for (const entry of targets) {
    if (entry.matchers.some((m) => isPathInsideOrEqual(m, candidatePath))) {
      return entry.original;
    }
  }
  return undefined;
}

function runLsofFpn(
  args: string[],
  deps: ProcessProbeDeps = {},
): Promise<ProcessProbeResult & { rawOutput?: string }> {
  const command = deps.lsofCommand ?? 'lsof';
  const timeout = deps.lsofTimeoutMs ?? PROCESS_PROBE_TIMEOUT_MS;
  const maxBuffer = deps.lsofMaxBuffer ?? 64 * 1024 * 1024;
  return new Promise((resolvePromise) => {
    execFileOffMainCallback(
      command,
      args,
      { timeout, maxBuffer },
      (error, stdout, stderr) => {
        const text = String(stdout ?? '');
        const errText = String(stderr ?? '').trim();
        if (error) {
          // Any non-zero exit, signal/timeout, or maxBuffer truncation yields an incomplete process table.
          const code = (error as { code?: unknown } | null)?.code;
          const killed = Boolean((error as { killed?: boolean } | null)?.killed);
          const signal = (error as { signal?: string | null } | null)?.signal;
          const detail = killed || signal
            ? `terminated:${signal ?? 'killed'}`
            : (errText || String(code ?? error.message));
          resolvePromise({ ok: false, reason: `lsof_failed:${detail}` });
          return;
        }
        if (!text.trim()) {
          resolvePromise({ ok: false, reason: 'lsof_failed:empty_output' });
          return;
        }
        resolvePromise({ ok: true, matches: [], rawOutput: text });
      },
    );
  });
}

function isProcStatGoneOrZombieText(statText: string): boolean {
  const parsed = linuxProcStatLiveness(statText);
  return parsed.status === 'reclaimable' || isReapedProcessState(statText.split(')').pop()?.trim().charAt(0) ?? '');
}

async function isProcPidGoneOrZombie(
  procRoot: string,
  pidStr: string,
  fsOps: { lstat: typeof lstat; readFile: typeof readFile } = { lstat, readFile },
): Promise<boolean> {
  try {
    await fsOps.lstat(join(procRoot, pidStr));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ESRCH';
  }
  try {
    const statText = await fsOps.readFile(join(procRoot, pidStr, 'stat'), 'utf8');
    return isProcStatGoneOrZombieText(statText);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ESRCH';
  }
}

function parseProcStatusLine(statusText: string, prefix: string): string | undefined {
  for (const line of statusText.split('\n')) {
    if (line.startsWith(prefix)) {
      return line.slice(prefix.length).trim();
    }
  }
  return undefined;
}

function parseProcStatusHasNonZeroCaps(statusText: string): boolean {
  for (const prefix of ['CapPrm:', 'CapEff:']) {
    const hex = parseProcStatusLine(statusText, prefix);
    if (hex && hex.length > 0 && /^[0-9a-fA-F]+$/.test(hex) && /[^0]/.test(hex)) {
      return true;
    }
  }
  return false;
}

function parseProcStatusHasSetgid(statusText: string): boolean {
  const gidLine = parseProcStatusLine(statusText, 'Gid:');
  if (!gidLine) return false;
  const parts = gidLine.split(/\s+/);
  if (parts.length < 3) return false;
  const [rgid, egid, sgid] = parts;
  return Boolean(rgid && ((egid && egid !== rgid) || (sgid && sgid !== rgid)));
}

function parseProcStatPpid(statText: string): number | undefined {
  const rparen = statText.lastIndexOf(')');
  if (rparen === -1) return undefined;
  const rest = statText.slice(rparen + 1).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
}

/**
 * Layer 1: verify `/proc/<pid>` entry type, DAC permission bits, and procfs ownership so
 * genuine DAC denials (`chmod 0o000`, `0o400`, `0o100`) are NEVER mistaken for kernel
 * `ptrace_may_access` denials—even if `status` carries non-zero capabilities.
 */
async function isKernelProcPtraceDenial(
  procRoot: string,
  pidStr: string,
  entryName: 'cwd' | 'fd' | `fd/${string}`,
  pidStat: { uid: number; mode: number },
  currentUid: number | undefined,
  fsOps: { lstat: typeof lstat; readFile: typeof readFile },
): Promise<'ptrace_denied' | 'gone' | 'dac_or_unknown'> {
  if ((pidStat.mode & 0o500) !== 0o500) {
    return 'dac_or_unknown';
  }
  if (currentUid === undefined || currentUid === 0 || pidStat.uid !== currentUid) {
    return 'dac_or_unknown';
  }

  try {
    const entryStat = await fsOps.lstat(join(procRoot, pidStr, entryName));
    // Linux `task_dump_owner` assigns uid=0 on non-dumpable /proc/<pid>/{cwd,fd} inodes
    // while keeping 0o777/0o500/0o300 procfs mode bits.
    if (entryStat.uid !== currentUid && entryStat.uid !== 0) {
      return 'dac_or_unknown';
    }
    if (entryName === 'fd') {
      return entryStat.isDirectory() && (entryStat.mode & 0o500) === 0o500
        ? 'ptrace_denied'
        : 'dac_or_unknown';
    }
    if (entryName.startsWith('fd/')) {
      const fdDirStat = await fsOps.lstat(join(procRoot, pidStr, 'fd'));
      if (
        (fdDirStat.uid !== currentUid && fdDirStat.uid !== 0)
        || !fdDirStat.isDirectory()
        || (fdDirStat.mode & 0o500) !== 0o500
      ) {
        return 'dac_or_unknown';
      }
      // Linux O_PATH fds expose procfs fd/<n> symlinks with mode 0o120000; symlink readlink only fails
      // EACCES inside an r-x fd dir due to kernel ptrace_may_access, never DAC mode on the symlink.
      return entryStat.isSymbolicLink() ? 'ptrace_denied' : 'dac_or_unknown';
    }
    // Never use stat() on cwd symlinks (following cwd fails with EACCES).
    return entryStat.isSymbolicLink() && (entryStat.mode & 0o700) !== 0
      ? 'ptrace_denied'
      : 'dac_or_unknown';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ESRCH') {
      return (await isProcPidGoneOrZombie(procRoot, pidStr, fsOps)) ? 'gone' : 'dac_or_unknown';
    }
    return 'dac_or_unknown';
  }
}

/**
 * Layer 2: exempt ONLY verified Linux OS service / system-agent processes whose `/proc` metadata
 * is kernel-protected (`systemd --user`, `(sd-pam)`, root-parented `sshd`, setgid/service
 * `ssh-agent`, systemd user agents such as `gpg-agent`/`gnome-keyring-daemon`). Ordinary
 * worker processes that drop dumpable stay fail-closed.
 */
async function classifyNonDumpableOrGoneProcess(
  procRoot: string,
  pidStr: string,
  fsOps: { lstat: typeof lstat; readFile: typeof readFile },
): Promise<'exempt' | 'gone' | 'not_exempt'> {
  const readOptional = async (fileName: string): Promise<{ text: string; code?: string }> => {
    try {
      return { text: await fsOps.readFile(join(procRoot, pidStr, fileName), 'utf8') };
    } catch (err) {
      return { text: '', code: (err as NodeJS.ErrnoException)?.code };
    }
  };

  const [commRes, cmdlineRes, cgroupRes, statusRes, statRes] = await Promise.all([
    readOptional('comm'),
    readOptional('cmdline'),
    readOptional('cgroup'),
    readOptional('status'),
    readOptional('stat'),
  ]);

  if (
    statRes.code === 'ENOENT'
    || statRes.code === 'ESRCH'
    || (statRes.text && isProcStatGoneOrZombieText(statRes.text))
  ) {
    return 'gone';
  }

  const comm = commRes.text.trim();
  const argv = cmdlineRes.text.split('\0').map((part) => part.trim()).filter(Boolean);
  const argv0 = argv[0] ?? '';
  const cgroup = cgroupRes.text.trim();
  const statusRaw = statusRes.text;
  const statRaw = statRes.text;

  // 1. systemd --user & (sd-pam) inside user@<uid>.service/init.scope
  const inUserManagerInitScope = /\/user@\d+\.service\/init\.scope$/m.test(cgroup);
  if (
    comm === 'systemd'
    && /^\/(?:usr\/)?lib\/systemd\/systemd$/.test(argv0)
    && argv.includes('--user')
    && (inUserManagerInitScope || parseProcStatusHasNonZeroCaps(statusRaw))
  ) {
    return 'exempt';
  }
  if (comm === '(sd-pam)' && argv0 === '(sd-pam)' && inUserManagerInitScope) {
    return 'exempt';
  }

  // 2. Root-parented OpenSSH user/session workers (sshd, sshd-session, sshd-auth)
  if (
    (comm === 'sshd' || comm === 'sshd-session' || comm === 'sshd-auth')
    && /^(?:sshd(?:-session|-auth)?:.*|\/(?:usr\/)?(?:sbin|lib(?:exec)?\/openssh)\/sshd(?:-session|-auth)?)$/.test(argv0)
  ) {
    const ppid = parseProcStatPpid(statRaw);
    if (ppid) {
      try {
        const ppidStat = await fsOps.lstat(join(procRoot, String(ppid)));
        if (ppidStat.uid === 0) return 'exempt';
      } catch {
        // Parent gone or unreadable: fail closed if child is still live.
      }
    }
  }

  // 3. System / desktop agents (setgid or dedicated systemd service unit)
  if (comm === 'ssh-agent' && /(?:^|\/)ssh-agent$/.test(argv0)) {
    if (parseProcStatusHasSetgid(statusRaw) || /\/(?:ssh-agent|gcr-ssh-agent)\.service$/m.test(cgroup)) {
      return 'exempt';
    }
    if (/(?:^|\/)imcodes-desktop-session\.service$/m.test(cgroup) && parseProcStatPpid(statRaw) === 1) {
      return 'exempt';
    }
  }
  if (
    (comm === 'gpg-agent' || comm === 'keyboxd' || comm === 'dirmngr')
    && new RegExp(`(?:^|/)${comm}$`).test(argv0)
    && /\/user@\d+\.service\/(?:app\.slice\/)?(?:gpg-agent|keyboxd|dirmngr)\.service$/m.test(cgroup)
  ) {
    return 'exempt';
  }
  if (
    (comm === 'gnome-keyring-d' || comm === 'gnome-keyring-daemon')
    && /(?:^|\/)gnome-keyring-daemon$/.test(argv0)
    && (parseProcStatusHasNonZeroCaps(statusRaw) || /\/gnome-keyring[^/]*\.service$/m.test(cgroup))
  ) {
    return 'exempt';
  }
  if (
    comm === 'gcr-ssh-agent'
    && /(?:^|\/)gcr-ssh-agent$/.test(argv0)
    && /\/gcr-ssh-agent\.service$/m.test(cgroup)
  ) {
    return 'exempt';
  }

  return 'not_exempt';
}

async function handleProcEntryAccessError(
  err: unknown,
  procRoot: string,
  pidStr: string,
  entryName: 'cwd' | 'fd' | `fd/${string}`,
  pidStat: { uid: number; mode: number },
  currentUid: number | undefined,
  isRelevantOwner: boolean,
  fsOps: { lstat: typeof lstat; readFile: typeof readFile },
  canRetry: boolean,
): Promise<'skip_entry' | 'skip_pid' | 'retry' | { reason: string }> {
  const code = (err as NodeJS.ErrnoException)?.code;
  const suffix = entryName === 'cwd'
    ? 'proc_cwd'
    : entryName === 'fd'
      ? 'proc_fd'
      : 'proc_fd_entry';
  const pid = Number(pidStr);

  if (code === 'ENOENT' || code === 'ESRCH') {
    if (await isProcPidGoneOrZombie(procRoot, pidStr, fsOps)) return 'skip_pid';
    if (entryName.startsWith('fd/')) return 'skip_entry';
    if (canRetry && isRelevantOwner) return 'retry';
    return isRelevantOwner ? { reason: `${suffix}_unavailable:${pid}:${code}` } : 'skip_entry';
  }
  if (!isRelevantOwner) {
    return 'skip_entry';
  }
  if (code === 'EACCES' || code === 'EPERM') {
    const kind = await isKernelProcPtraceDenial(procRoot, pidStr, entryName, pidStat, currentUid, fsOps);
    if (kind === 'gone') return 'skip_pid';
    if (kind === 'ptrace_denied') {
      const verdict = await classifyNonDumpableOrGoneProcess(procRoot, pidStr, fsOps);
      if (verdict === 'gone') return 'skip_pid';
      if (verdict === 'exempt') return 'skip_entry';
    }
    // Re-check liveness before emitting EACCES/EPERM failure in case the PID exited/became zombie mid-probe.
    if (await isProcPidGoneOrZombie(procRoot, pidStr, fsOps)) return 'skip_pid';
    if (canRetry) return 'retry';
  }
  return { reason: `${suffix}_uninspectable:${pid}:${code ?? 'unknown'}` };
}

/**
 * Reads a `/proc/<pid>` entry (`cwd`, `fd`, or `fd/<n>`) and retries once after a brief settle
 * delay when an `ENOENT`/`ESRCH` or non-exempt `EACCES`/`EPERM` occurs before Linux `do_exit()`
 * transitions `/proc/<pid>/stat` to `Z` or `execve` completes.
 */
async function readProcEntryWithTeardownRetry<T>(
  readFn: () => Promise<T>,
  procRoot: string,
  pidStr: string,
  entryName: 'cwd' | 'fd' | `fd/${string}`,
  pidStat: { uid: number; mode: number },
  currentUid: number | undefined,
  isRelevantOwner: boolean,
  fsOps: { lstat: typeof lstat; readFile: typeof readFile },
  transitionDelayMs: number,
): Promise<{ ok: true; value: T } | { ok: false; action: 'skip_entry' | 'skip_pid' | { reason: string } }> {
  try {
    return { ok: true, value: await readFn() };
  } catch (firstErr) {
    const firstAction = await handleProcEntryAccessError(
      firstErr,
      procRoot,
      pidStr,
      entryName,
      pidStat,
      currentUid,
      isRelevantOwner,
      fsOps,
      true,
    );
    if (firstAction !== 'retry') {
      return { ok: false, action: firstAction };
    }
    if (transitionDelayMs > 0) {
      await new Promise((r) => setTimeout(r, transitionDelayMs));
    }
    if (await isProcPidGoneOrZombie(procRoot, pidStr, fsOps)) {
      return { ok: false, action: 'skip_pid' };
    }
    try {
      return { ok: true, value: await readFn() };
    } catch (retryErr) {
      const retryAction = await handleProcEntryAccessError(
        retryErr,
        procRoot,
        pidStr,
        entryName,
        pidStat,
        currentUid,
        isRelevantOwner,
        fsOps,
        false,
      );
      return {
        ok: false,
        action: retryAction === 'retry'
          ? { reason: `proc_probe_retry_exhausted:${pidStr}` }
          : retryAction,
      };
    }
  }
}

async function probeLinuxProcPaths(
  targets: readonly { original: string; matchers: string[] }[],
  deps: ProcessProbeDeps = {},
): Promise<ProcessProbeResult> {
  const procRoot = deps.procRoot ?? '/proc';
  const currentUid = deps.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  const transitionDelayMs = deps.procTransitionDelayMs ?? PROC_TEARDOWN_SETTLE_DELAY_MS;
  const fsOps = {
    lstat: deps.procFs?.lstat ?? lstat,
    readdir: deps.procFs?.readdir ?? readdir,
    readlink: deps.procFs?.readlink ?? readlink,
    readFile: deps.procFs?.readFile ?? readFile,
  };
  let entries: string[];
  try {
    entries = await fsOps.readdir(procRoot);
  } catch (err) {
    return { ok: false, reason: `proc_unavailable:${err instanceof Error ? err.message : String(err)}` };
  }
  const pidDirs = entries.filter((name) => /^\d+$/.test(name));
  if (pidDirs.length === 0) {
    return { ok: false, reason: 'proc_unavailable:empty' };
  }

  const matches: ActiveProcessMatch[] = [];
  const seen = new Set<string>();
  const recordMatch = (pid: number, candidatePath: string) => {
    const target = matchTargetPath(candidatePath, targets);
    if (!target) return;
    const key = `${pid}\0${target}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ pid, cwd: candidatePath, target });
  };

  for (const pidStr of pidDirs) {
    const pid = Number(pidStr);
    if (pid === process.pid) continue;

    let pidStat;
    try {
      pidStat = await fsOps.lstat(join(procRoot, pidStr));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      return { ok: false, reason: `proc_pid_uninspectable:${pid}:${code ?? 'unknown'}` };
    }

    const isRelevantOwner = currentUid === undefined || currentUid === 0 || pidStat.uid === currentUid;

    const cwdRes = await readProcEntryWithTeardownRetry(
      () => fsOps.readlink(join(procRoot, pidStr, 'cwd')),
      procRoot,
      pidStr,
      'cwd',
      pidStat,
      currentUid,
      isRelevantOwner,
      fsOps,
      transitionDelayMs,
    );
    if (cwdRes.ok) {
      recordMatch(pid, cwdRes.value);
    } else if (typeof cwdRes.action === 'object') {
      return { ok: false, reason: cwdRes.action.reason };
    } else if (cwdRes.action === 'skip_pid') {
      continue;
    }

    const fdRes = await readProcEntryWithTeardownRetry(
      () => fsOps.readdir(join(procRoot, pidStr, 'fd')),
      procRoot,
      pidStr,
      'fd',
      pidStat,
      currentUid,
      isRelevantOwner,
      fsOps,
      transitionDelayMs,
    );
    if (!fdRes.ok) {
      if (typeof fdRes.action === 'object') return { ok: false, reason: fdRes.action.reason };
      continue;
    }

    for (const fd of fdRes.value) {
      const fdTargetRes = await readProcEntryWithTeardownRetry(
        () => fsOps.readlink(join(procRoot, pidStr, 'fd', fd)),
        procRoot,
        pidStr,
        `fd/${fd}`,
        pidStat,
        currentUid,
        isRelevantOwner,
        fsOps,
        transitionDelayMs,
      );
      if (fdTargetRes.ok) {
        if (fdTargetRes.value.startsWith('/')) recordMatch(pid, fdTargetRes.value);
      } else if (typeof fdTargetRes.action === 'object') {
        return { ok: false, reason: fdTargetRes.action.reason };
      } else if (fdTargetRes.action === 'skip_pid') {
        break;
      }
    }
  }
  return { ok: true, matches };
}

function parseLsofFpn(
  rawOutput: string,
  targets: readonly { original: string; matchers: string[] }[],
): ActiveProcessMatch[] {
  const matches: ActiveProcessMatch[] = [];
  const seen = new Set<string>();
  let currentPid: number | undefined;
  for (const line of rawOutput.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1));
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith('n') && currentPid && currentPid !== process.pid) {
      const filePath = line.slice(1);
      if (!filePath.startsWith('/')) continue;
      const target = matchTargetPath(filePath, targets);
      if (target) {
        const key = `${currentPid}\0${target}`;
        if (!seen.has(key)) {
          seen.add(key);
          matches.push({ pid: currentPid, cwd: filePath, target });
        }
      }
    }
  }
  return matches;
}

/**
 * Fail-closed probe for processes holding a cwd or open file inside any target path.
 * Used by migration pre-flight and lock verification.
 */
export async function probeProcessesInsidePaths(
  paths: readonly string[],
  deps: ProcessProbeDeps = {},
): Promise<ProcessProbeResult> {
  if (paths.length === 0) return { ok: true, matches: [] };
  if (process.platform === 'win32' && !deps.procRoot && !deps.lsofCommand) {
    return { ok: false, reason: 'process_probe_unsupported_platform:win32' };
  }

  const targets = buildNormalizedTargets(paths);

  if (deps.procRoot || (process.platform === 'linux' && !deps.lsofCommand)) {
    return probeLinuxProcPaths(targets, deps);
  }

  const lsofRes = await runLsofFpn(['-nP', '-Fpn'], deps);
  if (!lsofRes.ok) return lsofRes;
  return { ok: true, matches: parseLsofFpn(lsofRes.rawOutput ?? '', targets) };
}

/**
 * Find live processes whose current working directory is inside any target path.
 * Shared by workspace rehome checks (`workspace.ts`).
 */
export async function findProcessesInsidePaths(paths: readonly string[]): Promise<ActiveProcessMatch[]> {
  if (paths.length === 0 || process.platform === 'win32') return [];
  const targets = buildNormalizedTargets(paths);
  if (process.platform === 'linux') {
    const pids = await readdir('/proc').catch(() => [] as string[]);
    const matches: ActiveProcessMatch[] = [];
    for (const pidStr of pids) {
      if (!/^\d+$/.test(pidStr)) continue;
      const pid = Number(pidStr);
      if (pid === process.pid) continue;
      const cwd = await readlink(`/proc/${pidStr}/cwd`).catch(() => undefined);
      if (!cwd) continue;
      const target = matchTargetPath(cwd, targets);
      if (target) matches.push({ pid, cwd, target });
    }
    return matches;
  }
  const lsofRes = await runLsofFpn(['-nP', '-a', '-d', 'cwd', '-Fpn']);
  return lsofRes.ok ? parseLsofFpn(lsofRes.rawOutput ?? '', targets) : [];
}

function resolveCanonicalForAncestry(targetPath: string): string {
  let probe = resolve(targetPath);
  const trailing: string[] = [];
  while (true) {
    try {
      const real = realpathSync(probe);
      return trailing.length === 0 ? real : join(real, ...trailing.reverse());
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return resolve(targetPath);
      trailing.push(basename(probe));
      probe = parent;
    }
  }
}

async function assertCanonicalNonSymlinkDir(dirPath: string, label: string, allowMissing: boolean): Promise<void> {
  try {
    const st = await lstat(dirPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing ${label} symbolic link: ${dirPath}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`${label} exists and is not a directory: ${dirPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && allowMissing) return;
    throw err;
  }
}

/**
 * Walk every segment strictly inside `targetRoot` down to `candidatePath` (for both
 * `dstRepo` and `dstMetadataPath`), refusing symlinks, non-directory intermediates,
 * and physical path escapes outside `physicalTargetRoot`.
 */
async function assertTargetPathWithinRoot(
  targetRoot: string,
  physicalTargetRoot: string,
  candidatePath: string,
  isLeafDirectory: boolean,
): Promise<void> {
  const rel = relative(resolve(targetRoot), resolve(candidatePath));
  if (!isPathInsideOrEqual(resolve(targetRoot), resolve(candidatePath)) || rel === '') {
    throw new Error(`Destination path escapes target root: ${candidatePath}`);
  }
  await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', true);
  if (existsSync(targetRoot)) {
    const realRoot = await realpath(targetRoot);
    if (!isPathInsideOrEqual(physicalTargetRoot, realRoot)) {
      throw new Error(`Target worktrees directory resolves outside physical root: ${targetRoot}`);
    }
  }

  const segments = rel.split(/[\\/]/).filter(Boolean);
  let cursor = resolve(targetRoot);
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!);
    const isLast = i === segments.length - 1;
    let st;
    try {
      st = await lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link component inside target directory: ${cursor}`);
    }
    if (!isLast || isLeafDirectory) {
      if (!st.isDirectory()) {
        throw new Error(`Target path component exists and is not a directory: ${cursor}`);
      }
      const realSeg = await realpath(cursor);
      if (!isPathInsideOrEqual(physicalTargetRoot, realSeg)) {
        throw new Error(`Target component resolves outside physical root: ${cursor}`);
      }
    }
  }
}

async function discoverWorktreeRepos(
  sourceRoot: string,
  targetRoot: string,
): Promise<DiscoveredWorktreeRepo[]> {
  if (!existsSync(sourceRoot)) return [];
  const discovered: DiscoveredWorktreeRepo[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (
        entry.name === '.git'
        || entry.name === '.DS_Store'
        || entry.name.startsWith('.supervision-worktree-gc')
        || /\.(?:migrating|staging)-[^\s/]+$/i.test(entry.name)
      ) continue;
      const fullPath = join(dir, entry.name);
      const st = await lstat(fullPath).catch(() => undefined);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;

      const gitMarker = await lstat(join(fullPath, '.git')).catch(() => undefined);
      if (gitMarker) {
        const relRepo = relative(sourceRoot, fullPath);
        const dstRepo = join(targetRoot, relRepo);
        const parentDir = dirname(fullPath);
        let srcMetadataPath: string | undefined;
        let dstMetadataPath: string | undefined;
        if (parentDir !== sourceRoot) {
          const metaCandidate = join(parentDir, 'metadata.json');
          const metaStat = await lstat(metaCandidate).catch(() => undefined);
          if (metaStat?.isFile() && !metaStat.isSymbolicLink()) {
            srcMetadataPath = metaCandidate;
            dstMetadataPath = join(targetRoot, relative(sourceRoot, metaCandidate));
          }
        }
        discovered.push({
          srcRepo: fullPath,
          dstRepo,
          ...(srcMetadataPath ? { srcMetadataPath, dstMetadataPath } : {}),
        });
        continue;
      }

      if (depth < MAX_DISCOVERY_DEPTH) {
        await walk(fullPath, depth + 1);
      }
    }
  }

  await walk(sourceRoot, 1);
  return discovered.sort((a, b) => a.srcRepo.localeCompare(b.srcRepo));
}

async function runGitCommand(args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const res = await execFileOffMain('git', args, { timeout: GIT_TIMEOUT_MS, windowsHide: true });
    return { ok: true, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
  } catch (err) {
    const e = err as { stdout?: string | Uint8Array; stderr?: string | Uint8Array; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
    };
  }
}

async function gitSingleLine(args: string[]): Promise<string | undefined> {
  const res = await runGitCommand(args);
  if (!res.ok) return undefined;
  const line = res.stdout.trim();
  return line || undefined;
}

async function isGitRepoReadable(repoPath: string): Promise<boolean> {
  const res = await runGitCommand(['-C', repoPath, 'rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

async function worktreeListContains(commonDir: string, worktreePath: string): Promise<boolean> {
  const res = await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'list', '--porcelain']);
  if (!res.ok) return false;
  const expectedReal = await realpath(worktreePath).catch(() => resolve(worktreePath));
  const expectedResolved = resolve(worktreePath);
  for (const line of res.stdout.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const raw = line.slice('worktree '.length).trim();
    const listedReal = await realpath(raw).catch(() => resolve(raw));
    if (listedReal === expectedReal || resolve(raw) === expectedResolved) {
      return true;
    }
  }
  return false;
}

function isCrossDeviceGitError(stderr: string): boolean {
  return /invalid cross-device link|cross-device|exdev/i.test(stderr);
}

async function pruneEmptyParents(startDir: string, stopAtRoot: string): Promise<void> {
  let current = resolve(startDir);
  const root = resolve(stopAtRoot);
  while (current !== root && isPathInsideOrEqual(root, current)) {
    try {
      await rmdir(current);
      current = dirname(current);
    } catch {
      break;
    }
  }
}

function writeJournalAtomic(journalPath: string, journal: MigrationJournal): void {
  const tmpPath = `${journalPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(journal, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, journalPath);
}

function persistRemainingJournal(
  journalPath: string,
  sourceRoot: string,
  targetRoot: string,
  records: readonly MigrationJournalRecord[],
): void {
  if (records.length === 0) {
    try { unlinkSync(journalPath); } catch { /* already absent */ }
    return;
  }
  writeJournalAtomic(journalPath, {
    version: 1,
    sourceRoot,
    targetRoot,
    records: [...records],
    updatedAt: Date.now(),
  });
}

function parseMetadataObject(raw: string, pathLabel: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid metadata JSON in ${pathLabel}: expected JSON object`);
  }
  return parsed as Record<string, unknown>;
}

async function verifyDestinationMetadataMatchesSource(
  srcMetadataPath: string,
  dstMetadataPath: string,
  dstRepo: string,
): Promise<{ valid: true } | { valid: false; reason: string }> {
  let dstStat;
  try {
    dstStat = await lstat(dstMetadataPath);
  } catch (err) {
    return { valid: false, reason: `missing:${err instanceof Error ? err.message : String(err)}` };
  }
  if (!dstStat.isFile() || dstStat.isSymbolicLink() || dstStat.size === 0) {
    return { valid: false, reason: `invalid_file:size=${dstStat.size},symlink=${dstStat.isSymbolicLink()}` };
  }

  let srcObj: Record<string, unknown>;
  try {
    srcObj = parseMetadataObject(await readFile(srcMetadataPath, 'utf8'), srcMetadataPath);
  } catch (err) {
    return { valid: false, reason: `unreadable_source:${err instanceof Error ? err.message : String(err)}` };
  }

  let dstObj: Record<string, unknown>;
  try {
    dstObj = parseMetadataObject(await readFile(dstMetadataPath, 'utf8'), dstMetadataPath);
  } catch (err) {
    return { valid: false, reason: `corrupt_destination:${err instanceof Error ? err.message : String(err)}` };
  }

  for (const key of ['taskId', 'assignmentId', 'sessionName'] as const) {
    if (typeof srcObj[key] === 'string' && srcObj[key] !== dstObj[key]) {
      return { valid: false, reason: `mismatched_${key}` };
    }
  }
  if (typeof dstObj.repoPath !== 'string' || !dstObj.repoPath.trim()) {
    return { valid: false, reason: 'missing_repoPath' };
  }
  if (resolveCanonicalForAncestry(dstObj.repoPath) !== resolveCanonicalForAncestry(dstRepo)) {
    return { valid: false, reason: `mismatched_repoPath:${dstObj.repoPath}` };
  }
  return { valid: true };
}

/**
 * Write complete metadata JSON to a unique temp file in the destination parent
 * and publish it atomically without overwriting any pre-existing destination file.
 * Fails closed when the destination volume does not support atomic no-replace hard links.
 */
async function writeMetadataAtomicExclusive(
  parsedMetaJson: string,
  dstMetadataPath: string,
  deps: Pick<WorktreesMigrationDeps, 'beforeMetadataPublish' | 'linkMetadata'> = {},
): Promise<void> {
  if (await lstat(dstMetadataPath).catch(() => undefined)) {
    throw new Error(`Destination metadata already exists: ${dstMetadataPath}`);
  }
  await mkdir(dirname(dstMetadataPath), { recursive: true });
  const tmpPath = `${dstMetadataPath}.migrating-${process.pid}-${randomUUID()}.tmp`;
  await writeFile(tmpPath, parsedMetaJson, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const linkFn = deps.linkMetadata ?? link;
  try {
    await deps.beforeMetadataPublish?.(dstMetadataPath);
    try {
      await linkFn(tmpPath, dstMetadataPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        throw new Error(`Destination metadata already exists: ${dstMetadataPath}`);
      }
      if (code === 'EPERM' || code === 'ENOTSUP') {
        throw new Error(
          `Cannot atomically publish metadata without overwrite support (${code}): ${dstMetadataPath}`,
        );
      }
      throw err;
    }
  } finally {
    await unlink(tmpPath).catch(() => undefined);
  }
}

async function prepareAndWriteMetadataExclusive(
  srcMetadataPath: string,
  dstMetadataPath: string,
  dstRepo: string,
  deps: Pick<WorktreesMigrationDeps, 'beforeMetadataPublish' | 'linkMetadata'> = {},
): Promise<void> {
  const srcObj = parseMetadataObject(await readFile(srcMetadataPath, 'utf8'), srcMetadataPath);
  const updatedJson = JSON.stringify({ ...srcObj, repoPath: dstRepo });
  await writeMetadataAtomicExclusive(updatedJson, dstMetadataPath, deps);
}

async function reconcileDestinationMetadataOnRecovery(
  srcMetadataPath: string | undefined,
  dstMetadataPath: string | undefined,
  dstRepo: string,
  targetRoot: string,
  verifiedPhysicalTarget: string,
  deps: Pick<WorktreesMigrationDeps, 'beforeMetadataPublish' | 'linkMetadata'>,
): Promise<boolean> {
  if (!srcMetadataPath || !dstMetadataPath) return false;
  await assertTargetPathWithinRoot(targetRoot, verifiedPhysicalTarget, dstMetadataPath, false);
  const dstStat = await lstat(dstMetadataPath).catch(() => undefined);
  if (!dstStat) {
    if (!existsSync(srcMetadataPath)) {
      throw new Error(`Missing both source (${srcMetadataPath}) and destination (${dstMetadataPath}) metadata`);
    }
    await prepareAndWriteMetadataExclusive(srcMetadataPath, dstMetadataPath, dstRepo, deps);
    return true;
  }

  if (!existsSync(srcMetadataPath)) {
    if (!dstStat.isFile() || dstStat.isSymbolicLink() || dstStat.size === 0) {
      throw new Error(`Destination metadata is incomplete or invalid: ${dstMetadataPath}`);
    }
    const dstObj = parseMetadataObject(await readFile(dstMetadataPath, 'utf8'), dstMetadataPath);
    if (typeof dstObj.repoPath !== 'string'
      || resolveCanonicalForAncestry(dstObj.repoPath) !== resolveCanonicalForAncestry(dstRepo)) {
      throw new Error(`Destination metadata repoPath does not match ${dstRepo}: ${dstMetadataPath}`);
    }
    return true;
  }

  const verified = await verifyDestinationMetadataMatchesSource(srcMetadataPath, dstMetadataPath, dstRepo);
  if (!verified.valid) {
    throw new Error(
      `Destination metadata conflict at ${dstMetadataPath} (${verified.reason}); preserving source metadata ${srcMetadataPath}`,
    );
  }
  return true;
}

class MigrationRollbackError extends Error {
  constructor(
    message: string,
    public readonly rolledBack: boolean,
    public readonly survivingPath?: string,
  ) {
    super(message);
    this.name = 'MigrationRollbackError';
  }
}

interface RepoMigrationPlan {
  repo: DiscoveredWorktreeRepo;
  preMoveSrcReal?: string;
  commonDir?: string;
  gitDir?: string;
  isLinkedWorktree: boolean;
  commonDirExists: boolean;
  hadGit: boolean;
  plannedStagingBackup: string;
  plannedStagingDst: string;
  parsedMetaForWrite?: string;
}

async function verifyWorktreeRestoredAtSource(opts: {
  srcRepo: string;
  hadGit: boolean;
  isLinkedWorktree: boolean;
  commonDir?: string;
  commonDirExists: boolean;
  gitDir?: string;
}): Promise<boolean> {
  const srcStat = await lstat(opts.srcRepo).catch(() => undefined);
  if (!srcStat || !srcStat.isDirectory() || srcStat.isSymbolicLink()) {
    return false;
  }
  if (opts.hadGit && !(await isGitRepoReadable(opts.srcRepo))) {
    return false;
  }
  if (opts.isLinkedWorktree && opts.commonDir && opts.commonDirExists) {
    if (!(await worktreeListContains(opts.commonDir, opts.srcRepo))) {
      return false;
    }
    if (opts.gitDir) {
      const resolvedGitDir = await gitSingleLine(['-C', opts.srcRepo, 'rev-parse', '--path-format=absolute', '--git-dir']);
      if (!resolvedGitDir || resolve(resolvedGitDir) !== resolve(opts.gitDir)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Shared rollback helper used on both move/verification failure and metadata failure.
 * Never deletes `dstRepo` unless `ownedDstRepo` proves this migration created/moved it
 * AND `srcRepo` + its Git registration are verified intact. Always safe to clean our own
 * `stagingDst` temp copy if `srcRepo` is verified intact.
 */
async function rollbackMovedRepo(opts: {
  srcRepo: string;
  dstRepo: string;
  hadGit: boolean;
  isLinkedWorktree: boolean;
  commonDir?: string;
  commonDirExists: boolean;
  gitDir?: string;
  stagingBackup?: string;
  stagingDst?: string;
  ownedDstRepo: boolean;
  dstMetadataPath?: string;
  createdDstMetadata: boolean;
  cause: unknown;
}): Promise<never> {
  const causeMsg = opts.cause instanceof Error ? opts.cause.message : String(opts.cause);

  if (opts.createdDstMetadata && opts.dstMetadataPath) {
    await unlink(opts.dstMetadataPath).catch(() => undefined);
  }

  if (opts.stagingBackup) {
    if (!existsSync(opts.srcRepo) && existsSync(opts.stagingBackup)) {
      await rename(opts.stagingBackup, opts.srcRepo).catch(() => undefined);
    }
    if (opts.isLinkedWorktree && opts.commonDir && opts.commonDirExists && existsSync(opts.srcRepo)) {
      await runGitCommand([`--git-dir=${opts.commonDir}`, 'worktree', 'repair', '--', opts.srcRepo]);
    }
  } else if (opts.ownedDstRepo && opts.isLinkedWorktree && opts.commonDir && opts.commonDirExists) {
    if (existsSync(opts.dstRepo) && !existsSync(opts.srcRepo)) {
      await runGitCommand([`--git-dir=${opts.commonDir}`, 'worktree', 'move', '--', opts.dstRepo, opts.srcRepo]);
    }
  } else if (opts.ownedDstRepo && !existsSync(opts.srcRepo) && existsSync(opts.dstRepo)) {
    await rename(opts.dstRepo, opts.srcRepo).catch(() => undefined);
  }

  const restored = await verifyWorktreeRestoredAtSource({
    srcRepo: opts.srcRepo,
    hadGit: opts.hadGit,
    isLinkedWorktree: opts.isLinkedWorktree,
    commonDir: opts.commonDir,
    commonDirExists: opts.commonDirExists,
    gitDir: opts.gitDir,
  });

  if (restored) {
    if (opts.stagingDst) {
      await rm(opts.stagingDst, { recursive: true, force: true }).catch(() => undefined);
    }
    if (opts.ownedDstRepo) {
      await rm(opts.dstRepo, { recursive: true, force: true }).catch(() => undefined);
    }
    if (opts.stagingBackup) {
      await rm(opts.stagingBackup, { recursive: true, force: true }).catch(() => undefined);
    }
    throw new MigrationRollbackError(causeMsg, true);
  }

  const survivingPath = opts.ownedDstRepo && existsSync(opts.dstRepo)
    ? opts.dstRepo
    : (opts.stagingBackup && existsSync(opts.stagingBackup)
      ? opts.stagingBackup
      : (opts.stagingDst && existsSync(opts.stagingDst) ? opts.stagingDst : opts.dstRepo));
  throw new MigrationRollbackError(
    `Worktree rollback could not restore ${opts.srcRepo}; surviving copy preserved at ${survivingPath}: ${causeMsg}`,
    false,
    survivingPath,
  );
}

async function prepareRepoMigrationPlan(
  repo: DiscoveredWorktreeRepo,
  targetRoot: string,
  physicalTargetRoot: string,
): Promise<RepoMigrationPlan> {
  const { srcRepo, dstRepo, srcMetadataPath, dstMetadataPath } = repo;

  await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstRepo, true);
  if (dstMetadataPath) {
    await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstMetadataPath, false);
    if (await lstat(dstMetadataPath).catch(() => undefined)) {
      throw new Error(`Destination metadata already exists: ${dstMetadataPath}`);
    }
  }
  if (await lstat(dstRepo).catch(() => undefined)) {
    throw new Error(`Destination worktree already exists: ${dstRepo}`);
  }

  const preMoveSrcReal = await realpath(srcRepo).catch(() => undefined);
  const commonDir = await gitSingleLine(['-C', srcRepo, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const gitDir = await gitSingleLine(['-C', srcRepo, 'rev-parse', '--path-format=absolute', '--git-dir']);
  const isLinkedWorktree = Boolean(commonDir && gitDir && resolve(commonDir) !== resolve(gitDir));
  const commonDirExists = Boolean(commonDir && existsSync(commonDir));
  const hadGit = Boolean(gitDir);

  if (isLinkedWorktree && gitDir && existsSync(join(gitDir, 'locked'))) {
    throw new Error(`Worktree is locked by git: ${srcRepo}`);
  }

  let parsedMetaForWrite: string | undefined;
  if (srcMetadataPath && dstMetadataPath) {
    const srcObj = parseMetadataObject(await readFile(srcMetadataPath, 'utf8'), srcMetadataPath);
    parsedMetaForWrite = JSON.stringify({ ...srcObj, repoPath: dstRepo });
  }

  return {
    repo,
    ...(preMoveSrcReal ? { preMoveSrcReal } : {}),
    ...(commonDir ? { commonDir } : {}),
    ...(gitDir ? { gitDir } : {}),
    isLinkedWorktree,
    commonDirExists,
    hadGit,
    plannedStagingBackup: `${srcRepo}.migrating-${randomUUID()}`,
    plannedStagingDst: `${dstRepo}.staging-${randomUUID()}`,
    ...(parsedMetaForWrite !== undefined ? { parsedMetaForWrite } : {}),
  };
}

async function verifyDestinationWorktreeReady(opts: {
  dstRepo: string;
  targetRoot: string;
  verifiedPhysicalTarget: string;
  hadGit: boolean;
  isLinkedWorktree: boolean;
  commonDir?: string;
}): Promise<void> {
  await assertTargetPathWithinRoot(opts.targetRoot, opts.verifiedPhysicalTarget, opts.dstRepo, true);
  const dstStat = await lstat(opts.dstRepo).catch(() => undefined);
  if (!dstStat || !dstStat.isDirectory() || dstStat.isSymbolicLink()) {
    throw new Error(`Destination worktree is missing or unreachable: ${opts.dstRepo}`);
  }
  if (opts.hadGit && !(await isGitRepoReadable(opts.dstRepo))) {
    throw new Error(`Destination repository is not readable by git: ${opts.dstRepo}`);
  }
  if (opts.isLinkedWorktree && opts.commonDir) {
    if (!existsSync(opts.commonDir)) {
      throw new Error(`Git common directory is unreachable for ${opts.dstRepo}: ${opts.commonDir}`);
    }
    if (!(await worktreeListContains(opts.commonDir, opts.dstRepo))) {
      throw new Error(`Git worktree registration missing for ${opts.dstRepo}`);
    }
  }
}

async function filesMatchByteForByte(fileA: string, fileB: string): Promise<boolean> {
  const fhA = await open(fileA, 'r');
  const fhB = await open(fileB, 'r');
  try {
    const chunkSize = 64 * 1024;
    const bufA = Buffer.allocUnsafe(chunkSize);
    const bufB = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const [resA, resB] = await Promise.all([
        fhA.read(bufA, 0, chunkSize, null),
        fhB.read(bufB, 0, chunkSize, null),
      ]);
      if (resA.bytesRead !== resB.bytesRead) return false;
      if (resA.bytesRead === 0) return true;
      if (bufA.subarray(0, resA.bytesRead).compare(bufB.subarray(0, resB.bytesRead)) !== 0) {
        return false;
      }
    }
  } finally {
    await fhA.close().catch(() => undefined);
    await fhB.close().catch(() => undefined);
  }
}

async function treesMatchByteForByte(dirA: string, dirB: string, checkRoot = true): Promise<boolean> {
  if (checkRoot) {
    const [rootA, rootB] = await Promise.all([lstat(dirA), lstat(dirB)]);
    if (!rootA.isDirectory() || rootA.isSymbolicLink() || !rootB.isDirectory() || rootB.isSymbolicLink()) {
      return false;
    }
    if ((rootA.mode & 0o777) !== (rootB.mode & 0o777)) {
      return false;
    }
  }

  const entriesA = (await readdir(dirA)).sort();
  const entriesB = (await readdir(dirB)).sort();
  if (entriesA.length !== entriesB.length) return false;
  for (let i = 0; i < entriesA.length; i += 1) {
    if (entriesA[i] !== entriesB[i]) return false;
  }

  for (const name of entriesA) {
    const pathA = join(dirA, name);
    const pathB = join(dirB, name);
    const [stA, stB] = await Promise.all([lstat(pathA), lstat(pathB)]);
    if (stA.isSymbolicLink() !== stB.isSymbolicLink()
      || stA.isDirectory() !== stB.isDirectory()
      || stA.isFile() !== stB.isFile()) {
      return false;
    }
    if (stA.isSymbolicLink()) {
      const [linkA, linkB] = await Promise.all([readlink(pathA), readlink(pathB)]);
      if (linkA !== linkB) return false;
      continue;
    }
    if (stA.isDirectory()) {
      if ((stA.mode & 0o777) !== (stB.mode & 0o777)) return false;
      if (!(await treesMatchByteForByte(pathA, pathB, false))) return false;
      continue;
    }
    if (stA.isFile()) {
      if (stA.size !== stB.size) return false;
      if ((stA.mode & 0o777) !== (stB.mode & 0o777)) return false;
      if (!(await filesMatchByteForByte(pathA, pathB))) return false;
    }
  }
  return true;
}

async function matchesRecordedStagingInode(
  candidatePath: string,
  expectedStat?: { dev: number; ino: number },
): Promise<boolean> {
  if (!expectedStat || !Number.isFinite(expectedStat.ino) || expectedStat.ino <= 0) {
    return false;
  }
  const st = await lstat(candidatePath).catch(() => undefined);
  return Boolean(st && st.isDirectory() && !st.isSymbolicLink() && st.dev === expectedStat.dev && st.ino === expectedStat.ino);
}

async function executeRepoMigration(
  plan: RepoMigrationPlan,
  targetRoot: string,
  physicalTargetRoot: string,
  deps: WorktreesMigrationDeps,
  onProgressUpdate?: (patch: Partial<MigrationJournalRecord>) => void,
): Promise<MigrationJournalRecord> {
  const { srcRepo, dstRepo, srcMetadataPath, dstMetadataPath } = plan.repo;
  const {
    commonDir,
    gitDir,
    isLinkedWorktree,
    commonDirExists,
    hadGit,
    plannedStagingBackup,
    plannedStagingDst,
    parsedMetaForWrite,
  } = plan;

  await mkdir(dirname(dstRepo), { recursive: true });
  await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstRepo, true);

  let method: MigrationJournalRecord['method'] | undefined;
  let stagingBackup: string | undefined;
  let stagingDstStat: { dev: number; ino: number } | undefined;
  let placeholderStat: { dev: number; ino: number } | undefined;
  let createdStagingDst = false;
  let ownedDstRepo = false;
  let createdDstMetadata = false;

  const copyToStagingAndPublish = async (): Promise<void> => {
    await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstRepo, true);
    if (await lstat(dstRepo).catch(() => undefined)) {
      throw new Error(`Destination worktree already exists: ${dstRepo}`);
    }
    createdStagingDst = true;
    await cp(srcRepo, plannedStagingDst, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    const stagedStat = await stat(plannedStagingDst);
    stagingDstStat = { dev: stagedStat.dev, ino: stagedStat.ino };
    onProgressUpdate?.({ publishStage: 'staged', stagingDstStat });
    await deps.onStageTransition?.('after_staged_before_mkdir', plan.repo);
    // Exclusive mkdir fails atomically with EEXIST if any file, symlink, or directory occupies dstRepo.
    try {
      await mkdir(dstRepo);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new Error(`Destination worktree already exists: ${dstRepo}`);
      }
      throw err;
    }
    ownedDstRepo = true;
    const phStat = await lstat(dstRepo);
    placeholderStat = { dev: phStat.dev, ino: phStat.ino };
    onProgressUpdate?.({ publishStage: 'placeholder', stagingDstStat, placeholderStat });
    await deps.onStageTransition?.('after_mkdir_placeholder', plan.repo);
    await rename(plannedStagingDst, dstRepo);
    createdStagingDst = false;
    await deps.onStageTransition?.('after_staging_rename', plan.repo);
    onProgressUpdate?.({ publishStage: 'published', stagingDstStat, placeholderStat });
    await rename(srcRepo, plannedStagingBackup);
    stagingBackup = plannedStagingBackup;
  };

  try {
    if (isLinkedWorktree && commonDir && commonDirExists) {
      const srcDev = (await stat(srcRepo)).dev;
      const dstDev = (await stat(dirname(dstRepo))).dev;
      const forceCopyRepair = Boolean(deps.forceCrossDeviceFallback) || srcDev !== dstDev;

      let useCopyRepair = forceCopyRepair;
      if (!forceCopyRepair) {
        if (await lstat(dstRepo).catch(() => undefined)) {
          throw new Error(`Destination worktree already exists: ${dstRepo}`);
        }
        const movedDirect = await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'move', '--', srcRepo, dstRepo]);
        if (movedDirect.ok) {
          ownedDstRepo = true;
          if (!(await isGitRepoReadable(dstRepo)) || !(await worktreeListContains(commonDir, dstRepo))) {
            throw new Error(`Moved worktree verification failed for ${dstRepo}`);
          }
          await deps.verifyMovedWorktree?.(dstRepo, commonDir);
          method = 'git_worktree_move';
        } else if (isCrossDeviceGitError(movedDirect.stderr)) {
          useCopyRepair = true;
        } else {
          throw new Error(movedDirect.stderr.trim() || `git worktree move failed for ${srcRepo}`);
        }
      }

      if (useCopyRepair) {
        await copyToStagingAndPublish();
        const repairRes = await runGitCommand([`--git-dir=${commonDir}`, 'worktree', 'repair', '--', dstRepo]);
        if (!repairRes.ok) {
          throw new Error(repairRes.stderr.trim() || 'git worktree repair failed');
        }
        if (!(await isGitRepoReadable(dstRepo)) || !(await worktreeListContains(commonDir, dstRepo))) {
          throw new Error(`Repaired worktree verification failed for ${dstRepo}`);
        }
        await deps.verifyMovedWorktree?.(dstRepo, commonDir);
        method = 'copy_repair';
      }
    } else {
      const srcDev = (await stat(srcRepo)).dev;
      const dstDev = (await stat(dirname(dstRepo))).dev;
      const useCopy = Boolean(deps.forceCrossDeviceFallback) || srcDev !== dstDev;
      if (!useCopy) {
        if (await lstat(dstRepo).catch(() => undefined)) {
          throw new Error(`Destination worktree already exists: ${dstRepo}`);
        }
        // Exclusive mkdir refuses pre-existing empty directories without overwriting them via rename.
        try {
          await mkdir(dstRepo);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
            throw new Error(`Destination worktree already exists: ${dstRepo}`);
          }
          throw err;
        }
        ownedDstRepo = true;
        try {
          await rename(srcRepo, dstRepo);
          method = 'rename';
        } catch (err) {
          await rmdir(dstRepo).catch(() => undefined);
          ownedDstRepo = false;
          if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
          await copyToStagingAndPublish();
          method = 'copy';
        }
      } else {
        await copyToStagingAndPublish();
        method = 'copy';
      }

      if (hadGit && !(await isGitRepoReadable(dstRepo))) {
        throw new Error(`Moved repository is not readable by git: ${dstRepo}`);
      }
      await deps.verifyMovedWorktree?.(dstRepo, commonDir);
    }

    let metadataUpdated = false;
    if (srcMetadataPath && dstMetadataPath && parsedMetaForWrite !== undefined) {
      await assertTargetPathWithinRoot(targetRoot, physicalTargetRoot, dstMetadataPath, false);
      await writeMetadataAtomicExclusive(parsedMetaForWrite, dstMetadataPath, deps);
      createdDstMetadata = true;
      metadataUpdated = true;
    }

    return {
      status: 'moved',
      srcRepo,
      dstRepo,
      ...(plan.preMoveSrcReal ? { preMoveSrcReal: plan.preMoveSrcReal } : {}),
      ...(commonDir ? { commonDir } : {}),
      ...(gitDir ? { gitDir } : {}),
      isLinkedWorktree,
      hadGit,
      ...(stagingBackup ? { stagingBackup } : {}),
      ...(stagingDstStat ? { stagingDstStat } : {}),
      publishStage: 'published',
      ...(srcMetadataPath ? { srcMetadataPath, dstMetadataPath } : {}),
      metadataUpdated,
      method: method!,
    };
  } catch (err) {
    const stagingDstToClean = createdStagingDst ? plannedStagingDst : undefined;
    const mutatedOwned = ownedDstRepo || Boolean(stagingBackup) || Boolean(stagingDstToClean) || !existsSync(srcRepo);
    if (!mutatedOwned) {
      throw new MigrationRollbackError(err instanceof Error ? err.message : String(err), true);
    }
    return rollbackMovedRepo({
      srcRepo,
      dstRepo,
      hadGit,
      isLinkedWorktree,
      commonDir,
      commonDirExists,
      gitDir,
      stagingBackup,
      stagingDst: stagingDstToClean,
      ownedDstRepo,
      dstMetadataPath,
      createdDstMetadata,
      cause: err,
    });
  }
}

async function recoverPendingJournalEntry(
  rec: MigrationJournalRecord,
  targetRoot: string,
  verifiedPhysicalTarget: string,
  deps: WorktreesMigrationDeps,
): Promise<
  | { outcome: 'moved'; record: MigrationJournalRecord }
  | { outcome: 'requeue'; repo: DiscoveredWorktreeRepo }
  | { outcome: 'failed'; record: MigrationJournalRecord; error: string }
> {
  if (rec.status === 'moved') {
    try {
      await verifyDestinationWorktreeReady({
        dstRepo: rec.dstRepo,
        targetRoot,
        verifiedPhysicalTarget,
        hadGit: rec.hadGit,
        isLinkedWorktree: rec.isLinkedWorktree,
        commonDir: rec.commonDir,
      });
      await deps.verifyMovedWorktree?.(rec.dstRepo, rec.commonDir);
      const metadataUpdated = await reconcileDestinationMetadataOnRecovery(
        rec.srcMetadataPath,
        rec.dstMetadataPath,
        rec.dstRepo,
        targetRoot,
        verifiedPhysicalTarget,
        deps,
      );
      return {
        outcome: 'moved',
        record: {
          ...rec,
          status: 'moved',
          metadataUpdated: metadataUpdated || (!rec.srcMetadataPath && rec.metadataUpdated),
        },
      };
    } catch (err) {
      return {
        outcome: 'failed',
        record: rec,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const srcExists = Boolean(await lstat(rec.srcRepo).catch(() => undefined));
  const dstExists = Boolean(await lstat(rec.dstRepo).catch(() => undefined));
  const backupExists = Boolean(rec.stagingBackup && await lstat(rec.stagingBackup).catch(() => undefined));
  const stagingDstExists = Boolean(rec.stagingDst && await lstat(rec.stagingDst).catch(() => undefined));
  const commonDirExists = Boolean(rec.commonDir && existsSync(rec.commonDir));

  // Shared tail once dstRepo holds our verified staged copy while srcRepo still exists at source.
  const finishPublishedCrossDeviceCopy = async (): Promise<{ outcome: 'moved'; record: MigrationJournalRecord }> => {
    await assertTargetPathWithinRoot(targetRoot, verifiedPhysicalTarget, rec.dstRepo, true);
    if (!rec.stagingBackup) {
      throw new Error(`Missing stagingBackup path in migration journal for ${rec.srcRepo}`);
    }
    await rename(rec.srcRepo, rec.stagingBackup);
    if (rec.isLinkedWorktree && rec.commonDir && commonDirExists) {
      const repairRes = await runGitCommand([`--git-dir=${rec.commonDir}`, 'worktree', 'repair', '--', rec.dstRepo]);
      if (!repairRes.ok) {
        throw new Error(repairRes.stderr.trim() || `git worktree repair failed during recovery for ${rec.dstRepo}`);
      }
    }
    await verifyDestinationWorktreeReady({
      dstRepo: rec.dstRepo,
      targetRoot,
      verifiedPhysicalTarget,
      hadGit: rec.hadGit,
      isLinkedWorktree: rec.isLinkedWorktree,
      commonDir: rec.commonDir,
    });
    await deps.verifyMovedWorktree?.(rec.dstRepo, rec.commonDir);
    const metadataUpdated = await reconcileDestinationMetadataOnRecovery(
      rec.srcMetadataPath,
      rec.dstMetadataPath,
      rec.dstRepo,
      targetRoot,
      verifiedPhysicalTarget,
      deps,
    );
    return {
      outcome: 'moved',
      record: {
        ...rec,
        status: 'moved',
        method: 'recovered',
        publishStage: 'published',
        stagingDst: undefined,
        metadataUpdated,
      },
    };
  };

  // Case 1: repo is present at dstRepo while srcRepo is gone (interrupted after move/rename/cp+rename).
  if (!srcExists && dstExists) {
    try {
      await assertTargetPathWithinRoot(targetRoot, verifiedPhysicalTarget, rec.dstRepo, true);
      if (rec.isLinkedWorktree && rec.commonDir && commonDirExists && !(await worktreeListContains(rec.commonDir, rec.dstRepo))) {
        const repairRes = await runGitCommand([`--git-dir=${rec.commonDir}`, 'worktree', 'repair', '--', rec.dstRepo]);
        if (!repairRes.ok) {
          throw new Error(repairRes.stderr.trim() || `git worktree repair failed during recovery for ${rec.dstRepo}`);
        }
      }
      await verifyDestinationWorktreeReady({
        dstRepo: rec.dstRepo,
        targetRoot,
        verifiedPhysicalTarget,
        hadGit: rec.hadGit,
        isLinkedWorktree: rec.isLinkedWorktree,
        commonDir: rec.commonDir,
      });
      await deps.verifyMovedWorktree?.(rec.dstRepo, rec.commonDir);

      const metadataUpdated = await reconcileDestinationMetadataOnRecovery(
        rec.srcMetadataPath,
        rec.dstMetadataPath,
        rec.dstRepo,
        targetRoot,
        verifiedPhysicalTarget,
        deps,
      );

      if (stagingDstExists && rec.stagingDst) {
        await rm(rec.stagingDst, { recursive: true, force: true }).catch(() => undefined);
      }

      return {
        outcome: 'moved',
        record: {
          ...rec,
          status: 'moved',
          method: 'recovered',
          stagingBackup: backupExists ? rec.stagingBackup : undefined,
          stagingDst: undefined,
          metadataUpdated,
        },
      };
    } catch (err) {
      return {
        outcome: 'failed',
        record: rec,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Case 2: both srcRepo and dstRepo exist.
  // Distinguish owned staged boundaries (placeholder inode + stagingDst + byte-identical source,
  // or already-published staging inode + byte-identical source) from external destination conflicts
  // and post-interrupt source divergence.
  if (srcExists && dstExists && !backupExists) {
    // 2a. Interrupted right after exclusive mkdir(dstRepo) placeholder (must have matching placeholderStat!).
    if (stagingDstExists && rec.stagingDst && rec.publishStage === 'placeholder') {
      const dstEntries = await readdir(rec.dstRepo).catch(() => undefined);
      const placeholderMatches = await matchesRecordedStagingInode(rec.dstRepo, rec.placeholderStat);
      const stagingMatches = await matchesRecordedStagingInode(rec.stagingDst, rec.stagingDstStat);
      if (placeholderMatches && Array.isArray(dstEntries) && dstEntries.length === 0 && stagingMatches) {
        try {
          if (!(await treesMatchByteForByte(rec.srcRepo, rec.stagingDst))) {
            return {
              outcome: 'failed',
              record: rec,
              error: `Content divergence between source ${rec.srcRepo} and staged copy ${rec.stagingDst}; preserving both and journal.`,
            };
          }
          await rename(rec.stagingDst, rec.dstRepo);
          return await finishPublishedCrossDeviceCopy();
        } catch (err) {
          return { outcome: 'failed', record: rec, error: err instanceof Error ? err.message : String(err) };
        }
      }
    }

    // 2b. Interrupted right after rename(stagingDst, dstRepo) before rename(srcRepo, stagingBackup).
    if (!stagingDstExists
      && (rec.publishStage === 'staged' || rec.publishStage === 'placeholder' || rec.publishStage === 'published')) {
      const dstInodeMatches = await matchesRecordedStagingInode(rec.dstRepo, rec.stagingDstStat);
      const publishedPlainFallback = rec.publishStage === 'published' && (!rec.stagingDstStat || rec.stagingDstStat.ino === 0);
      if (dstInodeMatches || publishedPlainFallback) {
        try {
          if (!(await treesMatchByteForByte(rec.srcRepo, rec.dstRepo))) {
            return {
              outcome: 'failed',
              record: rec,
              error: `Content divergence between source ${rec.srcRepo} and published copy ${rec.dstRepo}; preserving both and journal.`,
            };
          }
          return await finishPublishedCrossDeviceCopy();
        } catch (err) {
          return { outcome: 'failed', record: rec, error: err instanceof Error ? err.message : String(err) };
        }
      }
    }

    // 2c. Already moved and repaired in Git, with an obstacle left at srcRepo.
    const dstRegistered = rec.isLinkedWorktree && rec.commonDir && commonDirExists
      ? (await isGitRepoReadable(rec.dstRepo)) && (await worktreeListContains(rec.commonDir, rec.dstRepo))
      : false;
    if (dstRegistered) {
      try {
        await verifyDestinationWorktreeReady({
          dstRepo: rec.dstRepo,
          targetRoot,
          verifiedPhysicalTarget,
          hadGit: rec.hadGit,
          isLinkedWorktree: rec.isLinkedWorktree,
          commonDir: rec.commonDir,
        });
        await deps.verifyMovedWorktree?.(rec.dstRepo, rec.commonDir);
        const metadataUpdated = await reconcileDestinationMetadataOnRecovery(
          rec.srcMetadataPath,
          rec.dstMetadataPath,
          rec.dstRepo,
          targetRoot,
          verifiedPhysicalTarget,
          deps,
        );
        if (stagingDstExists && rec.stagingDst) {
          await rm(rec.stagingDst, { recursive: true, force: true }).catch(() => undefined);
        }
        return {
          outcome: 'moved',
          record: { ...rec, status: 'moved', method: 'recovered', stagingDst: undefined, metadataUpdated },
        };
      } catch (err) {
        return { outcome: 'failed', record: rec, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const srcIntact = await verifyWorktreeRestoredAtSource({
      srcRepo: rec.srcRepo,
      hadGit: rec.hadGit,
      isLinkedWorktree: rec.isLinkedWorktree,
      commonDir: rec.commonDir,
      commonDirExists,
      gitDir: rec.gitDir,
    });
    let nextStagingDst = rec.stagingDst;
    if (srcIntact && stagingDstExists && rec.stagingDst) {
      await rm(rec.stagingDst, { recursive: true, force: true }).catch(() => undefined);
      nextStagingDst = undefined;
    }
    return {
      outcome: 'failed',
      record: { ...rec, ...(nextStagingDst ? { stagingDst: nextStagingDst } : { stagingDst: undefined }) },
      error: `Destination conflict: ${rec.dstRepo} exists without verified migration ownership alongside ${srcIntact ? 'intact ' : ''}source ${rec.srcRepo}; preserving both directories and journal. Inspect ${rec.dstRepo} (if empty/stale from an interrupted placeholder, remove it or choose another target) and re-run imcodes worktrees migrate.`,
    };
  }

  // Case 3: srcRepo gone and dstRepo gone, stagingBackup holds the unique copy.
  if (!srcExists && !dstExists && backupExists && rec.stagingBackup) {
    try {
      await rename(rec.stagingBackup, rec.srcRepo);
      if (rec.isLinkedWorktree && rec.commonDir && commonDirExists) {
        await runGitCommand([`--git-dir=${rec.commonDir}`, 'worktree', 'repair', '--', rec.srcRepo]);
      }
      const restored = await verifyWorktreeRestoredAtSource({
        srcRepo: rec.srcRepo,
        hadGit: rec.hadGit,
        isLinkedWorktree: rec.isLinkedWorktree,
        commonDir: rec.commonDir,
        commonDirExists,
        gitDir: rec.gitDir,
      });
      if (!restored) {
        throw new Error(`Could not restore backup ${rec.stagingBackup} to ${rec.srcRepo}`);
      }
      if (stagingDstExists && rec.stagingDst) {
        await rm(rec.stagingDst, { recursive: true, force: true }).catch(() => undefined);
      }
      return {
        outcome: 'requeue',
        repo: {
          srcRepo: rec.srcRepo,
          dstRepo: rec.dstRepo,
          ...(rec.srcMetadataPath ? { srcMetadataPath: rec.srcMetadataPath, dstMetadataPath: rec.dstMetadataPath } : {}),
        },
      };
    } catch (err) {
      return {
        outcome: 'failed',
        record: rec,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Case 4: srcRepo intact and dstRepo absent (crashed before publishing dstRepo; clean only our stagingDst).
  if (srcExists && !dstExists && !backupExists) {
    if (stagingDstExists && rec.stagingDst) {
      await rm(rec.stagingDst, { recursive: true, force: true }).catch(() => undefined);
    }
    return {
      outcome: 'requeue',
      repo: {
        srcRepo: rec.srcRepo,
        dstRepo: rec.dstRepo,
        ...(rec.srcMetadataPath ? { srcMetadataPath: rec.srcMetadataPath, dstMetadataPath: rec.dstMetadataPath } : {}),
      },
    };
  }

  return {
    outcome: 'failed',
    record: rec,
    error: `Pending migration recovery failed for ${rec.srcRepo} -> ${rec.dstRepo}: missing worktree data`,
  };
}

interface PathRewriteRule {
  src: string;
  dst: string;
}

function rewritePathByRules(input: unknown, rules: readonly PathRewriteRule[]): string | undefined {
  if (typeof input !== 'string' || !input.trim()) return undefined;
  const resolvedInput = resolve(input);
  const canonicalInput = resolveCanonicalForAncestry(resolvedInput);
  for (const rule of rules) {
    if (resolvedInput === rule.src || canonicalInput === rule.src) {
      return rule.dst;
    }
    if (isPathInsideOrEqual(rule.src, resolvedInput)) {
      const rel = relative(rule.src, resolvedInput);
      return rel ? join(rule.dst, rel) : rule.dst;
    }
    if (isPathInsideOrEqual(rule.src, canonicalInput)) {
      const rel = relative(rule.src, canonicalInput);
      return rel ? join(rule.dst, rel) : rule.dst;
    }
  }
  return undefined;
}

function preflightTaskPairsDbWritable(env: NodeJS.ProcessEnv): void {
  const dbPath = resolveTaskPairsDbPath(env);
  assertNotRealImcodesPathInTests(dbPath, 'task-pairs.sqlite');
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE; ROLLBACK;');
  } finally {
    db.close();
  }
}

function updateTaskPairsDbPaths(
  rules: readonly PathRewriteRule[],
  env: NodeJS.ProcessEnv,
): number {
  if (rules.length === 0) return 0;
  const dbPath = resolveTaskPairsDbPath(env);
  assertNotRealImcodesPathInTests(dbPath, 'task-pairs.sqlite');
  if (!existsSync(dbPath)) return 0;

  const db = new DatabaseSync(dbPath);
  let updated = 0;
  try {
    const tableCheck = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_pairs'",
    ).get() as { name?: string } | undefined;
    if (!tableCheck?.name) return 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db.prepare('SELECT project, task_id, state_json FROM task_pairs').all() as Array<{
        project: string;
        task_id: string;
        state_json: string;
      }>;
      const updateStmt = db.prepare('UPDATE task_pairs SET state_json = ? WHERE project = ? AND task_id = ?');

      for (const row of rows) {
        let state: Record<string, unknown>;
        try {
          state = JSON.parse(row.state_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!state || typeof state !== 'object') continue;
        let changed = false;

        const workspace = state.workspace as Record<string, unknown> | undefined;
        if (workspace && typeof workspace === 'object') {
          const nextWorkspacePath = rewritePathByRules(workspace.path, rules);
          if (nextWorkspacePath) {
            workspace.path = nextWorkspacePath;
            changed = true;
          }
          const nextWorkingDir = rewritePathByRules(workspace.workingDir, rules);
          if (nextWorkingDir) {
            workspace.workingDir = nextWorkingDir;
            changed = true;
          }
        }

        const material = state.material as Record<string, unknown> | undefined;
        if (material && typeof material === 'object') {
          const nextMaterialWorktree = rewritePathByRules(material.worktree, rules);
          if (nextMaterialWorktree) {
            material.worktree = nextMaterialWorktree;
            changed = true;
          }
        }

        if (changed) {
          updateStmt.run(JSON.stringify(state), row.project, row.task_id);
          updated += 1;
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
  return updated;
}

function readExistingLockBlocker(
  lockPath: string,
  kind: 'gc_lock' | 'migration_lock',
  isAlive: (pid: number) => boolean,
  label: string,
): WorktreeMigrationBlocker | undefined {
  if (!existsSync(lockPath)) return undefined;
  try {
    const info = lstatSync(lockPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { kind, path: lockPath, message: `${label} lock is not a regular file: ${lockPath}` };
    }
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown };
    const ownerPid = Number(parsed.pid);
    if (Number.isInteger(ownerPid) && ownerPid > 0 && isAlive(ownerPid)) {
      return {
        kind,
        path: lockPath,
        pid: ownerPid,
        message: `${label} lock is held by active process ${ownerPid}`,
      };
    }
  } catch {
    return { kind, path: lockPath, message: `Unreadable ${label} lock file present: ${lockPath}` };
  }
  return undefined;
}

/**
 * Safely relocate daemon git worktrees from `sourceRoot` (default: current
 * `resolveSupervisionWorktreesRoot(env)`) to `targetRoot`, repairing git links,
 * sibling `metadata.json`, `task-pairs.sqlite` paths, and `daemon.worktreesRoot`.
 */
export async function migrateDaemonWorktrees(
  options: WorktreesMigrationOptions,
  deps: WorktreesMigrationDeps = {},
): Promise<WorktreesMigrationResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const dryRun = options.dryRun === true;
  const updateConfig = options.updateConfig !== false;

  const rawTarget = options.targetRoot?.trim();
  if (!rawTarget) {
    throw new Error('Target worktrees directory path must not be empty');
  }
  const expandedTarget = expandUserStatePath(rawTarget, env);
  const targetRoot = resolve(cwd, expandedTarget);
  assertNotRealImcodesPathInTests(targetRoot, 'worktrees-migrate-target');
  await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', true);

  const stateDir = imcodesStateDir(env);
  const journalPath = join(stateDir, MIGRATION_JOURNAL_FILENAME);
  const migrationLockPath = join(stateDir, MIGRATION_LOCK_FILENAME);
  const daemonLockPath = join(stateDir, 'daemon.lock.json');
  const isAlive = deps.isProcessAlive ?? defaultIsProcessAlive;

  const resolveAndValidateRoots = async (): Promise<{
    sourceRoot: string;
    canonicalSource: string;
    canonicalTarget: string;
  }> => {
    const sourceRoot = resolve(options.sourceRoot ?? resolveSupervisionWorktreesRoot(env));
    assertNotRealImcodesPathInTests(sourceRoot, 'worktrees-migrate-source');
    await assertCanonicalNonSymlinkDir(sourceRoot, 'source worktrees root', true);
    await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', true);
    const canonicalSource = resolveCanonicalForAncestry(sourceRoot);
    const canonicalTarget = resolveCanonicalForAncestry(targetRoot);
    if (canonicalSource === canonicalTarget) {
      throw new Error(`Source and target worktrees directories are the same: ${targetRoot}`);
    }
    if (isPathInsideOrEqual(canonicalSource, canonicalTarget)) {
      throw new Error(`Target directory ${targetRoot} cannot be inside source worktrees root ${sourceRoot}`);
    }
    if (isPathInsideOrEqual(canonicalTarget, canonicalSource)) {
      throw new Error(`Source worktrees root ${sourceRoot} cannot be inside target directory ${targetRoot}`);
    }
    return { sourceRoot, canonicalSource, canonicalTarget };
  };

  const readMatchingPendingJournal = async (
    sourceRoot: string,
    canonicalSource: string,
    canonicalTarget: string,
  ): Promise<MigrationJournal | undefined> => {
    if (!existsSync(journalPath)) return undefined;
    const rawJournal = await readFile(journalPath, 'utf8');
    const parsed = JSON.parse(rawJournal) as MigrationJournal;
    if (
      !parsed
      || typeof parsed !== 'object'
      || resolveCanonicalForAncestry(parsed.sourceRoot) !== canonicalSource
      || resolveCanonicalForAncestry(parsed.targetRoot) !== canonicalTarget
    ) {
      throw new Error(
        `Pending worktree migration journal (${journalPath}) targets ${parsed?.sourceRoot ?? 'unknown'} -> ${parsed?.targetRoot ?? 'unknown'}, which does not match ${sourceRoot} -> ${targetRoot}. Finish or inspect that migration first.`,
      );
    }
    return parsed;
  };

  const probeProcesses = async (paths: readonly string[]): Promise<ProcessProbeResult> => {
    if (deps.probeProcessesInside) return deps.probeProcessesInside(paths);
    if (deps.findProcessesInside) {
      return { ok: true, matches: await deps.findProcessesInside(paths) };
    }
    return probeProcessesInsidePaths(paths, deps.processProbeDeps);
  };

  const collectDestinationAndProcessBlockers = async (
    sourceRoot: string,
    gcJournalPath: string,
    newRepos: readonly DiscoveredWorktreeRepo[],
    probePaths: readonly string[],
  ): Promise<WorktreeMigrationBlocker[]> => {
    const found: WorktreeMigrationBlocker[] = [];
    if (existsSync(gcJournalPath)) {
      found.push({
        kind: 'gc_journal_pending',
        path: gcJournalPath,
        message: `Pending worktree GC journal requires recovery before migrating: ${gcJournalPath}`,
      });
    }
    if (probePaths.length > 0) {
      const probeRes = await probeProcesses(probePaths);
      if (!probeRes.ok) {
        found.push({
          kind: 'process_probe_unavailable',
          path: sourceRoot,
          message: `Cannot verify worktrees are idle (${probeRes.reason})`,
        });
      } else {
        for (const proc of probeRes.matches) {
          found.push({
            kind: 'process_inside',
            path: proc.target,
            pid: proc.pid,
            message: `Process ${proc.pid} has working directory or open file inside worktree ${proc.target} (${proc.cwd})`,
          });
        }
      }
    }
    for (const repo of newRepos) {
      if (await lstat(repo.dstRepo).catch(() => undefined)) {
        found.push({
          kind: 'destination_exists',
          path: repo.dstRepo,
          message: `Destination already exists and will not be overwritten: ${repo.dstRepo}`,
        });
      } else if (repo.dstMetadataPath && await lstat(repo.dstMetadataPath).catch(() => undefined)) {
        found.push({
          kind: 'destination_exists',
          path: repo.dstMetadataPath,
          message: `Destination metadata already exists and will not be overwritten: ${repo.dstMetadataPath}`,
        });
      }
    }
    return found;
  };

  if (dryRun) {
    const { sourceRoot, canonicalSource, canonicalTarget } = await resolveAndValidateRoots();
    const pendingJournal = await readMatchingPendingJournal(sourceRoot, canonicalSource, canonicalTarget);
    const journalSrcSet = new Set((pendingJournal?.records ?? []).map((r) => resolve(r.srcRepo)));
    const newRepos = (await discoverWorktreeRepos(sourceRoot, targetRoot))
      .filter((r) => !journalSrcSet.has(resolve(r.srcRepo)));

    for (const repo of newRepos) {
      await assertTargetPathWithinRoot(targetRoot, canonicalTarget, repo.dstRepo, true);
      if (repo.dstMetadataPath) {
        await assertTargetPathWithinRoot(targetRoot, canonicalTarget, repo.dstMetadataPath, false);
      }
    }

    const gcLockPath = join(sourceRoot, GC_LOCK_FILENAME);
    const gcJournalPath = join(sourceRoot, GC_JOURNAL_FILENAME);
    const blockers: WorktreeMigrationBlocker[] = [];
    const gcLockBlocker = readExistingLockBlocker(gcLockPath, 'gc_lock', isAlive, 'Worktree GC');
    if (gcLockBlocker) blockers.push(gcLockBlocker);
    const migLockBlocker = readExistingLockBlocker(migrationLockPath, 'migration_lock', isAlive, 'Worktrees migration');
    if (migLockBlocker) blockers.push(migLockBlocker);

    const daemonCheck = (deps.isDaemonRunning ?? defaultIsDaemonRunning)(daemonLockPath);
    if (daemonCheck.running) {
      blockers.push({
        kind: 'daemon_running',
        path: daemonLockPath,
        ...(daemonCheck.pid ? { pid: daemonCheck.pid } : {}),
        message: `Daemon is currently running${daemonCheck.pid ? ` (pid ${daemonCheck.pid})` : ''}; stop it first (imcodes stop) before migrating worktrees.`,
      });
    }

    const probePaths = new Set<string>(newRepos.map((r) => r.srcRepo));
    for (const rec of pendingJournal?.records ?? []) {
      if (existsSync(rec.srcRepo)) probePaths.add(rec.srcRepo);
      if (existsSync(rec.dstRepo)) probePaths.add(rec.dstRepo);
      if (rec.stagingBackup && existsSync(rec.stagingBackup)) probePaths.add(rec.stagingBackup);
    }
    blockers.push(...await collectDestinationAndProcessBlockers(sourceRoot, gcJournalPath, newRepos, [...probePaths]));

    return {
      ok: true,
      dryRun: true,
      blocked: blockers.length > 0,
      sourceRoot,
      targetRoot,
      discovered: newRepos.length + (pendingJournal?.records.length ?? 0),
      migrated: [],
      failed: [],
      blockers,
      dbUpdatedPairs: 0,
      configUpdated: false,
    };
  }

  // Acquire exclusive locks FIRST (migrationLock -> daemon instanceLock -> source gcLock),
  // then re-read effective sourceRoot, journal, and worktree plan under lock protection.
  const runId = randomUUID();
  const lockNow = Date.now();
  await mkdir(stateDir, { recursive: true });
  const acquiredMigrationLock = await acquireWorktreeRunLock(
    migrationLockPath,
    runId,
    lockNow,
    process.pid,
    isAlive,
  );
  if (!acquiredMigrationLock) {
    const initialSource = resolve(options.sourceRoot ?? resolveSupervisionWorktreesRoot(env));
    return {
      ok: false,
      dryRun: false,
      blocked: true,
      sourceRoot: initialSource,
      targetRoot,
      discovered: 0,
      migrated: [],
      failed: [],
      blockers: [{
        kind: 'migration_lock',
        path: migrationLockPath,
        message: `Another worktrees migration is currently active (${migrationLockPath})`,
      }],
      dbUpdatedPairs: 0,
      configUpdated: false,
    };
  }

  let instanceLockHandle: InstanceLockHandle | undefined;
  let acquiredGcLock = false;
  let gcLockPath = '';

  try {
    const preCheckSource = resolve(options.sourceRoot ?? resolveSupervisionWorktreesRoot(env));
    const daemonCheck = (deps.isDaemonRunning ?? defaultIsDaemonRunning)(daemonLockPath);
    if (daemonCheck.running) {
      return {
        ok: false,
        dryRun: false,
        blocked: true,
        sourceRoot: preCheckSource,
        targetRoot,
        discovered: 0,
        migrated: [],
        failed: [],
        blockers: [{
          kind: 'daemon_running',
          path: daemonLockPath,
          ...(daemonCheck.pid ? { pid: daemonCheck.pid } : {}),
          message: `Daemon is currently running${daemonCheck.pid ? ` (pid ${daemonCheck.pid})` : ''}; stop it first (imcodes stop) before migrating worktrees.`,
        }],
        dbUpdatedPairs: 0,
        configUpdated: false,
      };
    }

    const authoritySocketPath = process.platform === 'win32'
      ? windowsDaemonLockPipeName({ homePath: stateDir, env })
      : join(stateDir, 'daemon.sock');
    try {
      instanceLockHandle = await acquireInstanceLock({
        socketPath: authoritySocketPath,
        metadataPath: daemonLockPath,
        pidPath: join(stateDir, 'daemon.pid'),
        ownerKind: 'worktrees-migration',
        writePidFile: false,
      });
      updateInstanceLockDiagnostics(instanceLockHandle, {
        sessionIds: [],
        residualResources: ['worktrees-migration'],
      });
    } catch (err) {
      if (err instanceof DaemonInstanceLockError) {
        return {
          ok: false,
          dryRun: false,
          blocked: true,
          sourceRoot: preCheckSource,
          targetRoot,
          discovered: 0,
          migrated: [],
          failed: [],
          blockers: [{
            kind: 'daemon_running',
            path: daemonLockPath,
            ...(err.owner?.pid ? { pid: err.owner.pid } : {}),
            message: err.message,
          }],
          dbUpdatedPairs: 0,
          configUpdated: false,
        };
      }
      throw err;
    }

    const { sourceRoot, canonicalSource, canonicalTarget } = await resolveAndValidateRoots();
    gcLockPath = join(sourceRoot, GC_LOCK_FILENAME);
    const gcJournalPath = join(sourceRoot, GC_JOURNAL_FILENAME);

    if (existsSync(sourceRoot)) {
      const acquireGc = deps.acquireGcLock ?? acquireWorktreeRunLock;
      acquiredGcLock = await acquireGc(gcLockPath, runId, lockNow, process.pid, isAlive);
      if (!acquiredGcLock) {
        return {
          ok: false,
          dryRun: false,
          blocked: true,
          sourceRoot,
          targetRoot,
          discovered: 0,
          migrated: [],
          failed: [],
          blockers: [{
            kind: 'gc_lock',
            path: gcLockPath,
            message: `Worktree GC lock is held (${gcLockPath})`,
          }],
          dbUpdatedPairs: 0,
          configUpdated: false,
        };
      }
    }

    // Re-read journal and repo plan AFTER holding migration, daemon instance, and GC locks.
    const pendingJournal = await readMatchingPendingJournal(sourceRoot, canonicalSource, canonicalTarget);
    const journalSrcSet = new Set((pendingJournal?.records ?? []).map((r) => resolve(r.srcRepo)));
    const newRepos = (await discoverWorktreeRepos(sourceRoot, targetRoot))
      .filter((r) => !journalSrcSet.has(resolve(r.srcRepo)));
    const discoveredCount = newRepos.length + (pendingJournal?.records.length ?? 0);

    for (const repo of newRepos) {
      await assertTargetPathWithinRoot(targetRoot, canonicalTarget, repo.dstRepo, true);
      if (repo.dstMetadataPath) {
        await assertTargetPathWithinRoot(targetRoot, canonicalTarget, repo.dstMetadataPath, false);
      }
    }

    const probePaths = new Set<string>(newRepos.map((r) => r.srcRepo));
    for (const rec of pendingJournal?.records ?? []) {
      if (existsSync(rec.srcRepo)) probePaths.add(rec.srcRepo);
      if (existsSync(rec.dstRepo)) probePaths.add(rec.dstRepo);
      if (rec.stagingBackup && existsSync(rec.stagingBackup)) probePaths.add(rec.stagingBackup);
    }

    const postLockBlockers = await collectDestinationAndProcessBlockers(
      sourceRoot,
      gcJournalPath,
      newRepos,
      [...probePaths],
    );
    if (postLockBlockers.length > 0) {
      return {
        ok: false,
        dryRun: false,
        blocked: true,
        sourceRoot,
        targetRoot,
        discovered: discoveredCount,
        migrated: [],
        failed: [],
        blockers: postLockBlockers,
        dbUpdatedPairs: 0,
        configUpdated: false,
      };
    }

    // Fail before mutating disk if SQLite DB cannot accept a write transaction.
    if (discoveredCount > 0) {
      preflightTaskPairsDbWritable(env);
    }

    await mkdir(targetRoot, { recursive: true });
    await assertCanonicalNonSymlinkDir(targetRoot, 'target worktrees directory', false);
    const verifiedPhysicalTarget = await realpath(targetRoot);

    const journalRecords: MigrationJournalRecord[] = [];
    const failedRecoveredRecords = new Set<MigrationJournalRecord>();
    const migrated: MigratedWorktreeRecord[] = [];
    const failed: FailedWorktreeRecord[] = [];
    const reposToMigrate: DiscoveredWorktreeRepo[] = [...newRepos];

    for (const rec of pendingJournal?.records ?? []) {
      const recovered = await recoverPendingJournalEntry(rec, targetRoot, verifiedPhysicalTarget, deps);
      if (recovered.outcome === 'moved') {
        journalRecords.push(recovered.record);
        migrated.push({
          srcRepo: recovered.record.srcRepo,
          dstRepo: recovered.record.dstRepo,
          method: 'recovered',
          metadataUpdated: recovered.record.metadataUpdated,
        });
      } else if (recovered.outcome === 'requeue') {
        reposToMigrate.push(recovered.repo);
      } else {
        journalRecords.push(recovered.record);
        failedRecoveredRecords.add(recovered.record);
        failed.push({
          srcRepo: recovered.record.srcRepo,
          dstRepo: recovered.record.dstRepo,
          error: recovered.error,
        });
      }
    }

    for (const repo of reposToMigrate) {
      let plan: RepoMigrationPlan;
      try {
        plan = await prepareRepoMigrationPlan(repo, targetRoot, verifiedPhysicalTarget);
      } catch (err) {
        failed.push({
          srcRepo: repo.srcRepo,
          dstRepo: repo.dstRepo,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      // Persist migration intent BEFORE modifying disk so any mid-move crash can recover cleanly.
      const inProgressRecord: MigrationJournalRecord = {
        status: 'in_progress',
        srcRepo: repo.srcRepo,
        dstRepo: repo.dstRepo,
        ...(plan.preMoveSrcReal ? { preMoveSrcReal: plan.preMoveSrcReal } : {}),
        ...(plan.commonDir ? { commonDir: plan.commonDir } : {}),
        ...(plan.gitDir ? { gitDir: plan.gitDir } : {}),
        isLinkedWorktree: plan.isLinkedWorktree,
        hadGit: plan.hadGit,
        stagingBackup: plan.plannedStagingBackup,
        stagingDst: plan.plannedStagingDst,
        publishStage: 'planned',
        ...(repo.srcMetadataPath ? { srcMetadataPath: repo.srcMetadataPath, dstMetadataPath: repo.dstMetadataPath } : {}),
        metadataUpdated: false,
        method: plan.isLinkedWorktree ? 'git_worktree_move' : 'rename',
      };
      journalRecords.push(inProgressRecord);
      persistRemainingJournal(journalPath, sourceRoot, targetRoot, journalRecords);

      try {
        await deps.beforeRepoMove?.(repo);
        const movedRecord = await executeRepoMigration(plan, targetRoot, verifiedPhysicalTarget, deps, (patch) => {
          Object.assign(inProgressRecord, patch);
          persistRemainingJournal(journalPath, sourceRoot, targetRoot, journalRecords);
        });
        const idx = journalRecords.indexOf(inProgressRecord);
        if (idx >= 0) journalRecords[idx] = movedRecord;
        persistRemainingJournal(journalPath, sourceRoot, targetRoot, journalRecords);
        migrated.push({
          srcRepo: movedRecord.srcRepo,
          dstRepo: movedRecord.dstRepo,
          method: movedRecord.method,
          metadataUpdated: movedRecord.metadataUpdated,
        });
      } catch (err) {
        if (err instanceof MigrationRollbackError && err.rolledBack) {
          const idx = journalRecords.indexOf(inProgressRecord);
          if (idx >= 0) journalRecords.splice(idx, 1);
          persistRemainingJournal(journalPath, sourceRoot, targetRoot, journalRecords);
        } else {
          persistRemainingJournal(journalPath, sourceRoot, targetRoot, journalRecords);
        }
        failed.push({
          srcRepo: repo.srcRepo,
          dstRepo: repo.dstRepo,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const completedRecords = journalRecords.filter((rec) => rec.status === 'moved' && !failedRecoveredRecords.has(rec));
    const unresolvedRecords = journalRecords.filter((rec) => rec.status !== 'moved' || failedRecoveredRecords.has(rec));

    if (journalRecords.length > 0) {
      persistRemainingJournal(journalPath, sourceRoot, targetRoot, journalRecords);
    }

    const rewriteRules: PathRewriteRule[] = [];
    const verifiedCompleted: MigrationJournalRecord[] = [];
    for (const rec of completedRecords) {
      try {
        await verifyDestinationWorktreeReady({
          dstRepo: rec.dstRepo,
          targetRoot,
          verifiedPhysicalTarget,
          hadGit: rec.hadGit,
          isLinkedWorktree: rec.isLinkedWorktree,
          commonDir: rec.commonDir,
        });
        verifiedCompleted.push(rec);
        rewriteRules.push({ src: resolve(rec.srcRepo), dst: resolve(rec.dstRepo) });
        if (rec.preMoveSrcReal && rec.preMoveSrcReal !== resolve(rec.srcRepo)) {
          rewriteRules.push({ src: rec.preMoveSrcReal, dst: resolve(rec.dstRepo) });
        }
      } catch (err) {
        unresolvedRecords.push(rec);
        failed.push({
          srcRepo: rec.srcRepo,
          dstRepo: rec.dstRepo,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Update SQLite before deleting staged backups or source metadata so failures remain recoverable.
    const dbUpdatedPairs = updateTaskPairsDbPaths(rewriteRules, env);

    for (const rec of verifiedCompleted) {
      if (rec.stagingBackup) {
        await rm(rec.stagingBackup, { recursive: true, force: true });
      }
      if (rec.srcMetadataPath) {
        const metaVerified = rec.dstMetadataPath
          ? await verifyDestinationMetadataMatchesSource(rec.srcMetadataPath, rec.dstMetadataPath, rec.dstRepo)
          : { valid: false as const, reason: 'missing_destination_metadata_path' };
        if (metaVerified.valid) {
          await unlink(rec.srcMetadataPath).catch(() => undefined);
        }
      }
      await pruneEmptyParents(dirname(rec.srcRepo), sourceRoot);
    }

    // Remove journal only when no unresolved in_progress records remain; otherwise keep only unresolved entries.
    persistRemainingJournal(journalPath, sourceRoot, targetRoot, unresolvedRecords);

    let configUpdated = false;
    if (updateConfig && failed.length === 0 && unresolvedRecords.length === 0) {
      setDaemonWorktreesRoot(targetRoot, env);
      configUpdated = true;
    }

    return {
      ok: failed.length === 0,
      dryRun: false,
      blocked: false,
      sourceRoot,
      targetRoot,
      discovered: discoveredCount,
      migrated,
      failed,
      blockers: [],
      dbUpdatedPairs,
      configUpdated,
    };
  } finally {
    if (acquiredGcLock && gcLockPath) {
      const releaseGc = deps.releaseGcLock ?? releaseWorktreeRunLock;
      await releaseGc(gcLockPath, runId);
    }
    if (instanceLockHandle) {
      await releaseInstanceLock(instanceLockHandle);
    }
    await releaseWorktreeRunLock(migrationLockPath, runId);
  }
}
