import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskPairStore } from '../../src/daemon/task-pairs/store.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const cleanupDirs: string[] = [];
const spawnChildren: Array<ReturnType<typeof spawn>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function runCliSubprocess(
  args: string[],
  envOverrides: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const env = { ...process.env };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', resolve('src/index.ts'), ...args],
      { env, timeout: 60_000 },
      (error, stdout, stderr) => {
        done({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
    child.stdin?.end();
  });
}

function createSampleGitRepoWithWorktree(baseDir: string, worktreesRoot: string, opts?: {
  projectName?: string;
  sessionName?: string;
  taskId?: string;
  withSymlink?: boolean;
}) {
  const projectName = opts?.projectName ?? 'myproj';
  const sessionName = opts?.sessionName ?? 'deck_sub_exec1';
  const taskId = opts?.taskId ?? 'tsk_mig1';
  const mainRepo = join(baseDir, projectName);
  mkdirSync(mainRepo, { recursive: true });
  runGit(mainRepo, ['init']);
  runGit(mainRepo, ['config', 'user.email', 'test@example.com']);
  runGit(mainRepo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(mainRepo, 'README.md'), '# sample\n', 'utf8');
  runGit(mainRepo, ['add', 'README.md']);
  runGit(mainRepo, ['commit', '-m', 'init']);
  const baseSha = runGit(mainRepo, ['rev-parse', 'HEAD']);

  const assignmentId = `pair_${taskId}`;
  const asgDir = join(worktreesRoot, projectName, sessionName, assignmentId);
  const repoPath = join(asgDir, 'repo');
  mkdirSync(asgDir, { recursive: true });
  runGit(mainRepo, ['worktree', 'add', '-b', `pair-${taskId}`, repoPath, baseSha]);

  // Add local commit + uncommitted dirty file + optional relative symlink inside worktree.
  writeFileSync(join(repoPath, 'committed.txt'), 'committed change\n', 'utf8');
  runGit(repoPath, ['add', 'committed.txt']);
  runGit(repoPath, ['commit', '-m', 'pair commit']);
  const headSha = runGit(repoPath, ['rev-parse', 'HEAD']);
  writeFileSync(join(repoPath, 'uncommitted.txt'), 'dirty working file\n', 'utf8');
  if (opts?.withSymlink && process.platform !== 'win32') {
    symlinkSync('committed.txt', join(repoPath, 'link.txt'));
  }

  const metadataPath = join(asgDir, 'metadata.json');
  writeFileSync(
    metadataPath,
    JSON.stringify({
      taskId,
      assignmentId,
      sessionName,
      baseRevision: baseSha,
      repoPath,
      createdAt: new Date().toISOString(),
    }),
    'utf8',
  );

  return { mainRepo, asgDir, repoPath, metadataPath, baseSha, headSha, taskId, projectName, sessionName, assignmentId };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  for (const child of spawnChildren.splice(0)) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('daemon.worktreesRoot config & resolution', () => {
  it('applies IMCODES_WORKTREES_ROOT > config.yaml daemon.worktreesRoot > imcodesStateDir/worktrees and isolates by IMCODES_HOME', async () => {
    const home = makeTempDir('imcodes-wt-cfg-');
    const stateA = join(home, 'state-a');
    const stateB = join(home, 'state-b');
    const customA = join(home, 'disk-a', 'worktrees');
    const envDir = join(home, 'env-wt');

    mkdirSync(stateA, { recursive: true });
    mkdirSync(stateB, { recursive: true });
    mkdirSync(customA, { recursive: true });

    writeFileSync(
      join(stateA, 'config.yaml'),
      '# keep header\ndaemon:\n  autoUpgrade: true\n  worktreesRoot: ' + customA + '\n',
      { encoding: 'utf8', mode: 0o640 },
    );

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateA);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { resolveSupervisionWorktreesRoot } = await import('../../src/daemon/supervision-worktree-inspector.js');
    const { defaultWorktreesRoot } = await import('../../src/daemon/supervision-worktree-gc.js');
    const { getWorktreesRootStatus, setDaemonWorktreesRoot } = await import('../../src/config.js');

    // Configured in stateA overrides default
    expect(resolveSupervisionWorktreesRoot()).toBe(customA);
    expect(defaultWorktreesRoot()).toBe(customA);

    // Scoped stateB with no config.yaml never leaks host or stateA config
    const envB: NodeJS.ProcessEnv = { ...process.env, IMCODES_HOME: stateB };
    expect(resolveSupervisionWorktreesRoot(envB)).toBe(join(stateB, 'worktrees'));
    expect(defaultWorktreesRoot(envB)).toBe(join(stateB, 'worktrees'));

    // Env override beats config.yaml
    const envWithOverride: NodeJS.ProcessEnv = { ...process.env, IMCODES_WORKTREES_ROOT: envDir };
    expect(resolveSupervisionWorktreesRoot(envWithOverride)).toBe(envDir);
    expect(defaultWorktreesRoot(envWithOverride)).toBe(envDir);
    expect(getWorktreesRootStatus(envWithOverride).overriddenByEnv).toBe(true);
    expect(getWorktreesRootStatus(envWithOverride).source).toBe('env');

    // Live pickup when config.yaml updates without daemon restart, preserving comments & permissions
    const nextCustom = join(home, 'disk-b', 'wt');
    const status = setDaemonWorktreesRoot(nextCustom);
    expect(status.configured).toBe(nextCustom);
    expect(status.effectiveRoot).toBe(nextCustom);
    expect(existsSync(nextCustom)).toBe(true);
    expect(resolveSupervisionWorktreesRoot()).toBe(nextCustom);
    expect(defaultWorktreesRoot()).toBe(nextCustom);

    const yamlText = readFileSync(join(stateA, 'config.yaml'), 'utf8');
    expect(yamlText).toContain('# keep header');
    expect(yamlText).toContain('autoUpgrade: true');
    if (process.platform !== 'win32') {
      expect(lstatSync(join(stateA, 'config.yaml')).mode & 0o777).toBe(0o640);
    }

    // Reset restores default
    const resetStatus = setDaemonWorktreesRoot(null);
    expect(resetStatus.configured).toBeNull();
    expect(resetStatus.effectiveRoot).toBe(join(stateA, 'worktrees'));
    expect(resolveSupervisionWorktreesRoot()).toBe(join(stateA, 'worktrees'));
  });

  it('rejects symlinks, non-directories, and relative paths for daemon.worktreesRoot', async () => {
    const home = makeTempDir('imcodes-wt-invalid-');
    const stateDir = join(home, 'state');
    const realTarget = join(home, 'real-dir');
    const linkTarget = join(home, 'link-dir');
    const fileTarget = join(home, 'plain-file');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(fileTarget, 'not a dir', 'utf8');
    if (process.platform !== 'win32') {
      symlinkSync(realTarget, linkTarget);
    }

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { setDaemonWorktreesRoot, getWorktreesRootConfigStatusSync } = await import('../../src/config.js');
    expect(() => setDaemonWorktreesRoot('relative/worktrees')).toThrow(/absolute/i);
    expect(() => setDaemonWorktreesRoot(fileTarget)).toThrow(/not a directory/i);
    if (process.platform !== 'win32') {
      expect(() => setDaemonWorktreesRoot(linkTarget)).toThrow(/symlink/i);
    }

    // Malformed / invalid YAML sync reader safely falls back to null (default) instead of crashing
    writeFileSync(join(stateDir, 'config.yaml'), 'daemon:\n  worktreesRoot: relative/garbage\n', 'utf8');
    expect(getWorktreesRootConfigStatusSync()).toBeNull();
    if (process.platform !== 'win32') {
      writeFileSync(join(stateDir, 'config.yaml'), `daemon:\n  worktreesRoot: ${linkTarget}\n`, 'utf8');
      expect(getWorktreesRootConfigStatusSync()).toBeNull();
    }
  });

  it('supports `imcodes config worktrees` CLI set, status, --json, and --reset', async () => {
    const home = makeTempDir('imcodes-wt-cli-cfg-');
    const stateDir = join(home, 'state');
    const customDir = join(home, 'external-wt');
    const env = {
      HOME: home,
      USERPROFILE: home,
      IMCODES_HOME: stateDir,
      IMCODES_WORKTREES_ROOT: undefined,
    };

    const setRes = await runCliSubprocess(['config', 'worktrees', customDir, '--json'], env);
    expect(setRes.code).toBe(0);
    const setJson = JSON.parse(setRes.stdout);
    expect(setJson.configured).toBe(customDir);
    expect(setJson.effectiveRoot).toBe(customDir);
    expect(setJson.source).toBe('config');
    expect(existsSync(customDir)).toBe(true);

    const statusRes = await runCliSubprocess(['config', 'worktrees'], env);
    expect(statusRes.code).toBe(0);
    expect(statusRes.stdout).toContain(customDir);

    const resetRes = await runCliSubprocess(['config', 'worktrees', '--reset', '--json'], env);
    expect(resetRes.code).toBe(0);
    const resetJson = JSON.parse(resetRes.stdout);
    expect(resetJson.configured).toBeNull();
    expect(resetJson.effectiveRoot).toBe(join(stateDir, 'worktrees'));
  });
});

describe('migrateDaemonWorktrees & CLI `imcodes worktrees migrate`', () => {
  it('migrates git worktrees, uncommitted edits, metadata.json, task-pairs.sqlite, and config.yaml (dry-run untouched, then apply)', async () => {
    const home = makeTempDir('imcodes-wt-mig-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'external-disk', 'worktrees');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { withSymlink: true });

    // Seed task-pairs.sqlite with matching workspace.path and material.worktree plus an unrelated dir pair
    const store = new TaskPairStore(join(stateDir, 'task-pairs.sqlite'));
    const emptyLiveness = { silenceExecutor: 0, silenceAuditor: 0, progressExecutorAt: 0, progressAuditorAt: 0, lastTickAt: 0, notified: [] };
    store.savePair(
      join(home, sample.projectName),
      {
        taskId: sample.taskId,
        brain: 'deck_brain',
        executor: sample.sessionName,
        auditor: 'none',
        title: 'Migrate worktree pair',
        status: 'working',
        flags: [],
        flagSides: {},
        round: 1,
        blocking: ['P0'],
        previousAuditors: [],
        workspace: {
          kind: 'worktree',
          path: sample.repoPath,
          base: sample.baseSha,
          branch: `pair-${sample.taskId}`,
          status: 'active',
        },
        material: {
          worktree: sample.repoPath,
          head: sample.headSha,
          base: sample.baseSha,
          at: Date.now(),
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { liveness: emptyLiveness },
    );
    store.savePair(
      join(home, sample.projectName),
      {
        taskId: 'tsk_dir_only',
        brain: 'deck_brain',
        executor: sample.sessionName,
        auditor: 'none',
        title: 'Task dir pair untouched',
        status: 'working',
        flags: [],
        flagSides: {},
        round: 1,
        blocking: ['P0'],
        previousAuditors: [],
        workspace: {
          kind: 'dir',
          path: join(stateDir, 'works', sample.projectName, 'tsk_dir_only'),
          status: 'active',
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { liveness: emptyLiveness },
    );
    store.close();

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const { resolveSupervisionWorktreesRoot } = await import('../../src/daemon/supervision-worktree-inspector.js');

    // 1. Dry-run performs zero mutations
    const dry = await migrateDaemonWorktrees({ targetRoot, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.discovered).toBe(1);
    expect(dry.migrated).toHaveLength(0);
    expect(dry.dbUpdatedPairs).toBe(0);
    expect(dry.configUpdated).toBe(false);
    expect(existsSync(targetRoot)).toBe(false);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);

    // 2. Real migration relocates worktree, metadata, DB paths, and config.yaml
    const res = await migrateDaemonWorktrees({ targetRoot });
    expect(res.ok).toBe(true);
    expect(res.blocked).toBe(false);
    expect(res.discovered).toBe(1);
    expect(res.migrated).toHaveLength(1);
    expect(res.failed).toHaveLength(0);
    expect(res.dbUpdatedPairs).toBe(1);
    expect(res.configUpdated).toBe(true);

    const movedRepo = res.migrated[0]!.dstRepo;
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(existsSync(movedRepo)).toBe(true);
    expect(readFileSync(join(movedRepo, 'uncommitted.txt'), 'utf8')).toBe('dirty working file\n');
    expect(runGit(movedRepo, ['rev-parse', 'HEAD'])).toBe(sample.headSha);
    if (process.platform !== 'win32') {
      expect(readlinkSync(join(movedRepo, 'link.txt'))).toBe('committed.txt');
    }

    // Verify git worktree list in main repo resolves cleanly to new location
    const worktreeList = runGit(sample.mainRepo, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).toContain(realpathSync(movedRepo));
    expect(worktreeList).not.toContain(sample.repoPath);

    // Verify metadata.json updated
    const movedMeta = JSON.parse(readFileSync(join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'metadata.json'), 'utf8'));
    expect(movedMeta.repoPath).toBe(movedRepo);

    // Verify task-pairs.sqlite updated matching pair only
    const verifyStore = new TaskPairStore(join(stateDir, 'task-pairs.sqlite'));
    const migratedPair = verifyStore.getPair(join(home, sample.projectName), sample.taskId)!;
    const untouchedPair = verifyStore.getPair(join(home, sample.projectName), 'tsk_dir_only')!;
    expect(migratedPair.state.workspace?.path).toBe(movedRepo);
    expect(migratedPair.state.material?.worktree).toBe(movedRepo);
    expect(untouchedPair.state.workspace?.path).toBe(join(stateDir, 'works', sample.projectName, 'tsk_dir_only'));
    verifyStore.close();

    // Verify live resolver picked up new worktreesRoot immediately
    expect(resolveSupervisionWorktreesRoot()).toBe(targetRoot);
  });

  it('supports cross-device fallback (copy + symlink preserve + git worktree repair) when direct move fails', async () => {
    const home = makeTempDir('imcodes-wt-exdev-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'volume-two', 'worktrees');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { withSymlink: true, taskId: 'tsk_exdev' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    const res = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      { forceCrossDeviceFallback: true },
    );
    expect(res.ok).toBe(true);
    expect(res.configUpdated).toBe(false);
    expect(res.migrated).toHaveLength(1);
    expect(res.migrated[0]!.method).toBe('copy_repair');

    const movedRepo = res.migrated[0]!.dstRepo;
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(readFileSync(join(movedRepo, 'uncommitted.txt'), 'utf8')).toBe('dirty working file\n');
    expect(runGit(movedRepo, ['rev-parse', 'HEAD'])).toBe(sample.headSha);
    if (process.platform !== 'win32') {
      expect(readlinkSync(join(movedRepo, 'link.txt'))).toBe('committed.txt');
    }
    const worktreeList = runGit(sample.mainRepo, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).toContain(realpathSync(movedRepo));
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);
  });

  it('refuses symlink, same path, nested paths, live daemon, active process inside repo, and GC lock before mutating', async () => {
    const home = makeTempDir('imcodes-wt-guards-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const realOther = join(home, 'real-other');
    const linkOther = join(home, 'link-other');
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(realOther, { recursive: true });
    if (process.platform !== 'win32') {
      symlinkSync(realOther, linkOther);
    }

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_guard' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // Same path
    await expect(migrateDaemonWorktrees({ targetRoot: sourceRoot })).rejects.toThrow(/same/i);
    // Target inside source
    await expect(migrateDaemonWorktrees({ targetRoot: join(sourceRoot, 'nested') })).rejects.toThrow(/inside source/i);
    // Source inside target
    await expect(migrateDaemonWorktrees({ targetRoot: stateDir })).rejects.toThrow(/inside target/i);
    // Symlink target
    if (process.platform !== 'win32') {
      await expect(migrateDaemonWorktrees({ targetRoot: linkOther })).rejects.toThrow(/symbolic link/i);
    }

    const validTarget = join(home, 'target-clean');

    // Real process holding cwd inside worktree blocks migration cleanly (POSIX)
    if (process.platform !== 'win32') {
      const sleeper = spawn('sleep', ['30'], { cwd: sample.repoPath, stdio: 'ignore' });
      spawnChildren.push(sleeper);
      // Give kernel a brief moment to settle cwd
      await new Promise((r) => setTimeout(r, 150));

      const procBlocked = await migrateDaemonWorktrees({ targetRoot: validTarget });
      expect(procBlocked.ok).toBe(false);
      expect(procBlocked.blocked).toBe(true);
      expect(procBlocked.blockers.some((b) => b.kind === 'process_inside' && b.pid === sleeper.pid)).toBe(true);
      expect(existsSync(validTarget)).toBe(false);
      expect(existsSync(sample.repoPath)).toBe(true);
      sleeper.kill('SIGKILL');
    }

    // Live daemon blocker refuses apply, dry-run reports it without failing
    const daemonBlocked = await migrateDaemonWorktrees(
      { targetRoot: validTarget },
      { isDaemonRunning: () => ({ running: true, pid: 42424 }) },
    );
    expect(daemonBlocked.ok).toBe(false);
    expect(daemonBlocked.blocked).toBe(true);
    expect(daemonBlocked.blockers.some((b) => b.kind === 'daemon_running' && b.pid === 42424)).toBe(true);
    expect(existsSync(validTarget)).toBe(false);

    const dryBlocked = await migrateDaemonWorktrees(
      { targetRoot: validTarget, dryRun: true },
      { isDaemonRunning: () => ({ running: true, pid: 42424 }) },
    );
    expect(dryBlocked.ok).toBe(true);
    expect(dryBlocked.blocked).toBe(true);
    expect(dryBlocked.discovered).toBe(1);
  });

  it('executes `imcodes worktrees migrate` CLI with --dry-run, --no-config, and --json flags', async () => {
    const home = makeTempDir('imcodes-wt-cli-mig-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'cli-target');
    mkdirSync(sourceRoot, { recursive: true });

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_climig' });
    const env = {
      HOME: home,
      USERPROFILE: home,
      IMCODES_HOME: stateDir,
      IMCODES_WORKTREES_ROOT: undefined,
    };

    const dryCli = await runCliSubprocess(['worktrees', 'migrate', targetRoot, '--dry-run', '--json'], env);
    expect(dryCli.code).toBe(0);
    const dryJson = JSON.parse(dryCli.stdout);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.discovered).toBe(1);
    expect(existsSync(targetRoot)).toBe(false);

    const runRes = await runCliSubprocess(['worktrees', 'migrate', targetRoot, '--no-config', '--json'], env);
    expect(runRes.code).toBe(0);
    const runJson = JSON.parse(runRes.stdout);
    expect(runJson.ok).toBe(true);
    expect(runJson.configUpdated).toBe(false);
    expect(runJson.migrated).toHaveLength(1);
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(existsSync(runJson.migrated[0].dstRepo)).toBe(true);
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);

    // Ensure chmod 0o600 isn't broken by missing config
    chmodSync(stateDir, 0o755);
  });

  it('recovers DB paths and source cleanup cleanly on retry after SQLite failure, and rolls back on metadata failure', async () => {
    const home = makeTempDir('imcodes-wt-retry-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-retry');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_retry' });
    const dbPath = join(stateDir, 'task-pairs.sqlite');
    const store = new TaskPairStore(dbPath);
    const emptyLiveness = { silenceExecutor: 0, silenceAuditor: 0, progressExecutorAt: 0, progressAuditorAt: 0, lastTickAt: 0, notified: [] };
    store.savePair(
      join(home, sample.projectName),
      {
        taskId: sample.taskId,
        brain: 'deck_brain',
        executor: sample.sessionName,
        auditor: 'none',
        title: 'Retry recovery pair',
        status: 'working',
        flags: [],
        flagSides: {},
        round: 1,
        blocking: ['P0'],
        previousAuditors: [],
        workspace: { kind: 'worktree', path: sample.repoPath, base: sample.baseSha, branch: `pair-${sample.taskId}`, status: 'active' },
        material: { worktree: sample.repoPath, head: sample.headSha, base: sample.baseSha, at: Date.now() },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { liveness: emptyLiveness },
    );
    store.close();

    // Inject SQLite UPDATE failure trigger
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`CREATE TRIGGER fail_update BEFORE UPDATE ON task_pairs BEGIN SELECT RAISE(ABORT, 'injected_sqlite_write_failure'); END;`);
    rawDb.close();

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    await expect(migrateDaemonWorktrees({ targetRoot })).rejects.toThrow(/injected_sqlite_write_failure/);

    // Config must NOT be updated; journal + source metadata must remain for recovery
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);
    expect(existsSync(sample.metadataPath)).toBe(true);

    // Mismatched target during pending journal refuses cleanly
    await expect(migrateDaemonWorktrees({ targetRoot: join(home, 'other-target') })).rejects.toThrow(/journal/i);

    // Drop trigger and retry with same target: must repair DB, remove source metadata/journal, and update config
    const fixDb = new DatabaseSync(dbPath);
    fixDb.exec('DROP TRIGGER fail_update;');
    fixDb.close();

    const retry = await migrateDaemonWorktrees({ targetRoot });
    expect(retry.ok).toBe(true);
    expect(retry.dbUpdatedPairs).toBe(1);
    expect(retry.configUpdated).toBe(true);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(false);
    expect(existsSync(sample.metadataPath)).toBe(false);

    const checkStore = new TaskPairStore(dbPath);
    const updatedPair = checkStore.getPair(join(home, sample.projectName), sample.taskId)!;
    const movedRepo = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo');
    expect(updatedPair.state.workspace?.path).toBe(movedRepo);
    expect(updatedPair.state.material?.worktree).toBe(movedRepo);
    checkStore.close();

    // Corrupt source metadata.json must fail repo migration, roll back repo/git registration, and never update config
    const home2 = makeTempDir('imcodes-wt-badmeta-');
    const stateDir2 = join(home2, 'state');
    const srcRoot2 = join(stateDir2, 'worktrees');
    const dstRoot2 = join(home2, 'dst2');
    mkdirSync(srcRoot2, { recursive: true });
    vi.stubEnv('HOME', home2);
    vi.stubEnv('IMCODES_HOME', stateDir2);
    const sample2 = createSampleGitRepoWithWorktree(home2, srcRoot2, { taskId: 'tsk_badmeta' });
    writeFileSync(sample2.metadataPath, '{not-valid-json', 'utf8');

    const badMetaRes = await migrateDaemonWorktrees({ targetRoot: dstRoot2 });
    expect(badMetaRes.ok).toBe(false);
    expect(badMetaRes.failed).toHaveLength(1);
    expect(badMetaRes.configUpdated).toBe(false);
    expect(existsSync(sample2.repoPath)).toBe(true);
    expect(existsSync(join(dstRoot2, sample2.projectName, sample2.sessionName, sample2.assignmentId, 'repo'))).toBe(false);
    expect(runGit(sample2.mainRepo, ['worktree', 'list', '--porcelain'])).toContain(realpathSync(sample2.repoPath));
  });

  it('allows valid ..archive names inside root while rejecting intermediate target symlinks and existing metadata.json', async () => {
    if (process.platform === 'win32') return;
    const home = makeTempDir('imcodes-wt-path-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    // 1. Valid `..archive` directory inside sourceRoot must be discovered and migrated
    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { projectName: '..archive', taskId: 'tsk_dots' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // 2. Intermediate symlink under targetRoot (`target/..archive -> external`) must fail with zero writes
    const externalDir = join(home, 'external-secret');
    mkdirSync(externalDir, { recursive: true });
    const targetWithLink = join(home, 'target-with-mid-link');
    mkdirSync(targetWithLink, { recursive: true });
    symlinkSync(externalDir, join(targetWithLink, '..archive'));

    await expect(migrateDaemonWorktrees({ targetRoot: targetWithLink })).rejects.toThrow(/symbolic link/i);
    expect(existsSync(join(externalDir, sample.sessionName))).toBe(false);
    expect(existsSync(sample.repoPath)).toBe(true);

    // 3. Existing metadata.json at target blocks migration cleanly without overwriting
    const targetExistingMeta = join(home, 'target-existing-meta');
    const collidingMetaPath = join(targetExistingMeta, '..archive', sample.sessionName, sample.assignmentId, 'metadata.json');
    mkdirSync(join(collidingMetaPath, '..'), { recursive: true });
    writeFileSync(collidingMetaPath, '{"sentinel":true}', 'utf8');

    const metaBlocked = await migrateDaemonWorktrees({ targetRoot: targetExistingMeta });
    expect(metaBlocked.ok).toBe(false);
    expect(metaBlocked.blocked).toBe(true);
    expect(metaBlocked.blockers.some((b) => b.kind === 'destination_exists' && b.path === collidingMetaPath)).toBe(true);
    expect(readFileSync(collidingMetaPath, 'utf8')).toBe('{"sentinel":true}');

    // 4. Clean target migrates `..archive` successfully
    const cleanTarget = join(home, 'target-dots-ok');
    const okRes = await migrateDaemonWorktrees({ targetRoot: cleanTarget });
    expect(okRes.ok).toBe(true);
    expect(okRes.migrated).toHaveLength(1);
    expect(existsSync(join(cleanTarget, '..archive', sample.sessionName, sample.assignmentId, 'repo'))).toBe(true);
  });

  it('refuses locked git worktrees without fallback copy and rolls back git backlink on copy_repair verification failure', async () => {
    const home = makeTempDir('imcodes-wt-gitrollback-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-rollback');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_lock' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // 1. Locked worktree must be refused (even when cross-device fallback is forced) and remain untouched
    runGit(sample.mainRepo, ['worktree', 'lock', sample.repoPath]);
    const lockedRes = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      { forceCrossDeviceFallback: true },
    );
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.failed).toHaveLength(1);
    expect(lockedRes.failed[0]!.error).toMatch(/locked/i);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(join(targetRoot, sample.projectName))).toBe(false);

    // Unlock and inject post-repair verification failure: git backlink MUST roll back cleanly to srcRepo
    runGit(sample.mainRepo, ['worktree', 'unlock', sample.repoPath]);
    const repairRollbackRes = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      {
        forceCrossDeviceFallback: true,
        verifyMovedWorktree: async () => {
          throw new Error('injected_post_repair_failure');
        },
      },
    );
    expect(repairRollbackRes.ok).toBe(false);
    expect(repairRollbackRes.failed).toHaveLength(1);
    expect(repairRollbackRes.failed[0]!.error).toContain('injected_post_repair_failure');
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo'))).toBe(false);
    expect(readFileSync(join(sample.repoPath, 'uncommitted.txt'), 'utf8')).toBe('dirty working file\n');
    const wtListAfterRollback = runGit(sample.mainRepo, ['worktree', 'list', '--porcelain']);
    expect(wtListAfterRollback).toContain(realpathSync(sample.repoPath));
    expect(wtListAfterRollback).not.toContain('target-rollback');
  });

  it('fails closed on unprovable process probes, pending GC journals, and concurrent migration/GC locks', async () => {
    const home = makeTempDir('imcodes-wt-locks-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-locks');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_lockchk' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // 1. Unprovable process probe blocks apply and reports in dry-run
    const probeFailApply = await migrateDaemonWorktrees(
      { targetRoot },
      { probeProcessesInside: async () => ({ ok: false, reason: 'lsof_failed:ENOENT' }) },
    );
    expect(probeFailApply.ok).toBe(false);
    expect(probeFailApply.blocked).toBe(true);
    expect(probeFailApply.blockers.some((b) => b.kind === 'process_probe_unavailable')).toBe(true);
    expect(existsSync(targetRoot)).toBe(false);

    const probeFailDry = await migrateDaemonWorktrees(
      { targetRoot, dryRun: true },
      { probeProcessesInside: async () => ({ ok: false, reason: 'lsof_failed:ENOENT' }) },
    );
    expect(probeFailDry.ok).toBe(true);
    expect(probeFailDry.blocked).toBe(true);
    expect(probeFailDry.blockers.some((b) => b.kind === 'process_probe_unavailable')).toBe(true);

    // 2. Pending GC journal blocks migration before mutating
    const gcJournal = join(sourceRoot, '.supervision-worktree-gc-journal.json');
    writeFileSync(gcJournal, '{"state":"planned"}', 'utf8');
    const gcJournalBlocked = await migrateDaemonWorktrees({ targetRoot });
    expect(gcJournalBlocked.ok).toBe(false);
    expect(gcJournalBlocked.blocked).toBe(true);
    expect(gcJournalBlocked.blockers.some((b) => b.kind === 'gc_journal_pending')).toBe(true);
    rmSync(gcJournal);

    // 3. Concurrent active migration lock blocks before mutating
    const migLock = join(stateDir, 'worktrees-migration.lock');
    writeFileSync(migLock, JSON.stringify({ runId: 'other', pid: process.pid, startedAt: Date.now() }), 'utf8');
    const lockBlocked = await migrateDaemonWorktrees({ targetRoot });
    expect(lockBlocked.ok).toBe(false);
    expect(lockBlocked.blocked).toBe(true);
    expect(lockBlocked.blockers.some((b) => b.kind === 'migration_lock')).toBe(true);
    expect(existsSync(sample.repoPath)).toBe(true);
    rmSync(migLock);
  });
});
