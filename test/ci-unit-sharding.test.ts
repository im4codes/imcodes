import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { copyFileSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import rootVitestConfig from '../vitest.config.js';
import macosVitestConfig, {
  MACOS_CORE_CROSS_PLATFORM_LINUX_COVERED_EXCLUDE,
  MACOS_CORE_NON_MACOS_EXCLUDE,
  MACOS_CORE_PLATFORM_AGNOSTIC_EXCLUDE,
  MACOS_REMOTE_DESKTOP_C_SPEC_FILES,
} from '../vitest.macos.config.js';
// @ts-expect-error ESM script module
import { computeAndroidInputsHash } from '../scripts/android-inputs-hash.mjs';

const execFile = promisify(execFileCb);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type JobConcurrency = {
  group?: string;
  'cancel-in-progress'?: boolean;
};
type Job = {
  name?: string;
  if?: string;
  'runs-on'?: string | string[];
  needs?: string | string[];
  concurrency?: JobConcurrency;
  'timeout-minutes'?: number;
  'continue-on-error'?: boolean;
  strategy?: {
    'fail-fast'?: boolean;
    'max-parallel'?: number;
    matrix: {
      node?: string[] | string;
      shard: number[];
      include?: Array<{ target?: string; os?: string; runner?: string | string[]; rust_target?: string }>;
    };
  };
  steps: Array<{
    id?: string;
    name?: string;
    if?: string;
    run?: string;
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
    'timeout-minutes'?: number;
    'continue-on-error'?: boolean;
  }>;
};
const ci = () => parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
  concurrency: { group: string; 'cancel-in-progress': string };
  jobs: Record<string, Job>;
};

describe('bounded parallel daemon CI, with unchanged release safety', () => {
  it.each([['unit-tests', 4], ['macos-unit-tests', 2]] as const)(
    '%s executes every contiguous shard once, without masking failures', (id, count) => {
      const job = ci().jobs[id]!;
      expect(job.name).toContain(`shard \${{ matrix.shard }}/${count}`);
      expect(job.strategy?.matrix.shard).toEqual(Array.from({ length: count }, (_, i) => i + 1));
      expect(job.strategy?.['fail-fast']).toBe(false);
      expect(job.strategy?.['max-parallel']).toBe(id === 'unit-tests' ? 8 : 2);
      const script = id === 'macos-unit-tests' ? 'test:unit:macos:core' : 'test:unit';
      expect(job.steps.filter((step) => step.run?.includes('npm run test:unit')).map((step) => step.run))
        .toEqual([`npm run ${script} -- --shard=\${{ matrix.shard }}/${count}`]);
      expect(job['continue-on-error']).not.toBe(true);
      expect(job.steps.find((step) => step.run?.includes('npm run test:unit'))?.['continue-on-error']).not.toBe(true);
    },
  );

const SELF_HOSTED_MAC_RUNNER = ['self-hosted', 'macOS', 'ARM64'] as const;
const SELF_HOSTED_M3_MAC_RUNNER = ['self-hosted', 'macOS', 'ARM64', 'm3'] as const;
const FORK_PR_FALLBACK_RUNS_ON_EXPR =
  "${{ (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository) && 'macos-15' || fromJSON('[\"self-hosted\",\"macOS\",\"ARM64\"]') }}";
const FORK_PR_FALLBACK_M3_RUNS_ON_EXPR =
  "${{ (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository) && 'macos-15' || fromJSON('[\"self-hosted\",\"macOS\",\"ARM64\",\"m3\"]') }}";
const MATRIX_FORK_PR_FALLBACK_RUNS_ON_EXPR =
  "${{ (matrix.os == 'macos-self-hosted' && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository) && 'macos-15' || matrix.runner }}";

function evalPrSafeMacRunsOn(
  rawRunsOn: string | string[] | undefined,
  ctx: {
    eventName: 'push' | 'workflow_dispatch' | 'pull_request';
    repository: string;
    headRepoFullName?: string | null;
    matrixOs?: string;
    matrixRunner?: string | string[];
  },
): string | string[] | undefined {
  if (typeof rawRunsOn !== 'string') return rawRunsOn;
  const isForkPr = ctx.eventName === 'pull_request' && (ctx.headRepoFullName ?? '') !== ctx.repository;
  if (rawRunsOn === FORK_PR_FALLBACK_RUNS_ON_EXPR) {
    return isForkPr ? 'macos-15' : [...SELF_HOSTED_MAC_RUNNER];
  }
  if (rawRunsOn === FORK_PR_FALLBACK_M3_RUNS_ON_EXPR) {
    return isForkPr ? 'macos-15' : [...SELF_HOSTED_M3_MAC_RUNNER];
  }
  if (rawRunsOn === MATRIX_FORK_PR_FALLBACK_RUNS_ON_EXPR) {
    return ctx.matrixOs === 'macos-self-hosted' && isForkPr ? 'macos-15' : ctx.matrixRunner;
  }
  return rawRunsOn;
}

  it('decomposes macos-remote-desktop-tests cleanly and proves disjoint exhaustive coverage of daemon', () => {
    const rdTests = ci().jobs['macos-remote-desktop-tests']!;
    expect(rdTests['runs-on']).toBe(FORK_PR_FALLBACK_RUNS_ON_EXPR);
    expect(evalPrSafeMacRunsOn(rdTests['runs-on'], {
      eventName: 'push', repository: 'im4codes/imcodes',
    })).toEqual([...SELF_HOSTED_MAC_RUNNER]);
    expect(evalPrSafeMacRunsOn(rdTests['runs-on'], {
      eventName: 'pull_request', repository: 'im4codes/imcodes', headRepoFullName: 'fork-user/imcodes',
    })).toBe('macos-15');
    expect(rdTests['timeout-minutes']).toBe(45);
    expect(rdTests['continue-on-error']).not.toBe(true);
    expect(rdTests.steps.some((step) => (step.run ?? '').includes('tmux') || step.name === 'Install tmux')).toBe(false);
    expect(rdTests.steps.filter((step) => step.run?.includes('npm run test:unit')).map((step) => step.run))
      .toEqual(['npm run test:unit:macos:remote-desktop']);

    const daemonProj = rootVitestConfig.test!.projects![0] as { test: { include: string[]; exclude: string[] } };
    const macProjects = macosVitestConfig.test!.projects! as Array<{
      test: { name: string; include: string[]; exclude: string[] };
    }>;
    const coreProj = macProjects.find((p) => p.test.name === 'daemon-macos-core')!;
    const rdProj = macProjects.find((p) => p.test.name === 'daemon-macos-remote-desktop')!;
    expect(coreProj).toBeDefined();
    expect(rdProj).toBeDefined();

    const collect = (proj: { include: string[]; exclude: string[] }) =>
      globSync(proj.include, { cwd: REPO_ROOT, exclude: proj.exclude })
        .map((f) => f.replaceAll('\\', '/'))
        .sort();
    const daemonFiles = collect(daemonProj.test);
    const coreFiles = collect(coreProj.test);
    const rdFiles = collect(rdProj.test);

    expect(rdFiles.length).toBeGreaterThanOrEqual(47);
    for (const cSpecFile of MACOS_REMOTE_DESKTOP_C_SPEC_FILES) {
      expect(rdFiles).toContain(cSpecFile);
      expect(coreFiles).not.toContain(cSpecFile);
    }
    const coreSet = new Set(coreFiles);
    const overlap = rdFiles.filter((f) => coreSet.has(f));
    expect(overlap).toEqual([]);

    // Non-macOS and cross-platform exclusions must always be explicit files (never wildcard globs).
    expect(MACOS_CORE_NON_MACOS_EXCLUDE.some((p) => p.includes('*'))).toBe(false);
    expect(MACOS_CORE_CROSS_PLATFORM_LINUX_COVERED_EXCLUDE.some((p) => p.includes('*'))).toBe(false);

    const daemonSet = new Set(daemonFiles);
    const rdSet = new Set(rdFiles);
    const explicitExcludedNonGlob = [
      ...MACOS_REMOTE_DESKTOP_C_SPEC_FILES,
      ...MACOS_CORE_NON_MACOS_EXCLUDE,
      ...MACOS_CORE_PLATFORM_AGNOSTIC_EXCLUDE.filter((p) => !p.includes('*')),
      ...MACOS_CORE_CROSS_PLATFORM_LINUX_COVERED_EXCLUDE,
    ];
    for (const file of explicitExcludedNonGlob) {
      expect(daemonSet.has(file), `${file} must exist in daemonFiles so Linux unit-tests covers it`).toBe(true);
    }
    const nonMacExcludedFiles = [...MACOS_CORE_NON_MACOS_EXCLUDE].sort();
    const agnosticExcludedFiles = globSync([...MACOS_CORE_PLATFORM_AGNOSTIC_EXCLUDE], { cwd: REPO_ROOT })
      .map((f) => f.replaceAll('\\', '/'))
      .filter((f) => daemonSet.has(f));
    const crossPlatformExcludedFiles = [...MACOS_CORE_CROSS_PLATFORM_LINUX_COVERED_EXCLUDE].sort();

    expect(nonMacExcludedFiles.length).toBeGreaterThanOrEqual(18);
    expect(agnosticExcludedFiles.length).toBeGreaterThanOrEqual(420);
    expect(crossPlatformExcludedFiles.length).toBeGreaterThanOrEqual(45);
    const nonMacSet = new Set(nonMacExcludedFiles);
    const agnosticSet = new Set(agnosticExcludedFiles);
    expect(agnosticExcludedFiles.filter((f) => nonMacSet.has(f))).toEqual([]);
    expect(crossPlatformExcludedFiles.filter((f) => nonMacSet.has(f) || agnosticSet.has(f))).toEqual([]);

    const excludedFiles = [...new Set([...nonMacExcludedFiles, ...agnosticExcludedFiles, ...crossPlatformExcludedFiles])].sort();
    expect(excludedFiles.length).toBeGreaterThanOrEqual(489);
    expect(excludedFiles.filter((f) => coreSet.has(f) || rdSet.has(f))).toEqual([]);
    expect([...coreFiles, ...rdFiles, ...excludedFiles].sort()).toEqual(daemonFiles);

    // Safety guard: never exclude real macOS / Darwin / POSIX / SQLite / symlink / git /
    // chmod / iOS / codesign / StdioClientTransport / fs.watch / Unix-socket / OS / process /
    // worker-thread / network server tests.
    for (const file of excludedFiles) {
      expect(file).not.toMatch(/(macos|darwin|posix|\bios\b|aidesk|tmux|sqlite|worktree|launchd|codesign|\bgit\b)/i);
    }
    const sqliteStoreEntrypointGuard = /(?:from\s+|import\s*\()['"][^'"]*(?:session-store(?:-db)?|context-store(?:-worker-client)?|transport-queue-store|transport-resend-queue|supervision-state-store|supervision-store-migrations|supervision-console-binding|supervisor-defaults-cache|task-pairs\/store|shared-context-acl-state|skill-resolver|managed-skill-path|memory-short-ref|jsonl-watcher|codex-watcher|model-tier-knowledge|agy-persisted-system-prompt|agy-native-history|delegation-reply-store|callback-task-store|session-identity-local-store|timeline-projection(?:-worker)?|timeline-history-(?:worker|pool)|worktrees-migration|collab-inbound|sqlite-secure-scrub|memory-mcp-server(?:\.[cm]?[jt]s)?['"])|node:sqlite|DatabaseSync|\b(?:getSupervisionTaskRegistry|enqueueResend|getTransportQueueStore|resetTransportQueueStoreForTests|reloadSupervisorDefaults)\b|createIsolatedSharedContextDb|createSharedContextDb/;
    const agnosticBodyGuard = /(?:from\s+|import\s*\()['"](?:node:)?(?:os|child_process|net|dgram|tls|http|https|sqlite|worker_threads)['"]|process\.platform|process\.arch|WebSocketServer|\bmkdtemp|\btmpdir|\bhomedir|StdioClientTransport|fs\.watch\b|\bwatch\s*\(|lstatSync|chmodSync|\bchmod\b|symlink|realpath|net\.createServer|http\.createServer|\bspawnSync\b|\bexecSync\b|\bspawn\s*\(|\bexecFile\b/;
    const darwinPosixNativeGuard = /(?:^|[^A-Za-z0-9_])(?:darwin|launchd|launchctl|osascript|codesign|notarytool|xcrun|xcodebuild|plutil|swiftc|clang\+\+|g\+\+|security\s+find|keychain|caffeinate|screencapture|CoreGraphics|AppKit|tmux|EILSEQ|E2BIG|apfs|sqlite|DatabaseSync|worktree)(?=$|[^A-Za-z0-9_])|process\.platform|process\.arch/i;
    const indirectOsWatcherGuard = /(?:from\s+|import\s*\()['"][^'"]*(?:history-retention-watcher|agy-transcript-bridge|transport-session-runtime|session-manager|session-identity-backups|bind-controlled-node|config\.js|computer-use-ipc|imcodes-cli-wrapper|aidesk-local-ipc-server|enrollment|desktop-installer-probe|self-upgrade|remote-desktop-access-state|agent-skills-native|supervision-integration-bundle|memory-guard|installer|task-pairs\/non-git|local-daemon-control|port-forward-crypto|setup-flow|agent\/signal|agy-incognito-isolation|process-start|daemon-status|managed-skill-store|remote-desktop-worker-host|staged-package-install|child-process-worker|direct-file-transfer-worker|machine-exec-worker|exec-runner|claude-usage-quota|instance-lock|agent\/providers\/(?:codex-sdk|kimi-v2|hermes-acp|opencode-sdk|opencode-cli|opencode-v1-compat|agy-acp|agy-sdk))|\b(?:initializeDirectFileTransfer|handleDirectFileTransferCommand|shutdownDirectFileTransfers|runRemoteExec)\b|fs\.watch\b|fs\.promises\.watch\b|\bwatch\s*\(|watchFile|StdioClientTransport|lstatSync|chmodSync|\bchmod\b|chownSync|\bchown\b|symlink|realpath|runNative|worker_threads|\bmode\s*&|\b0o[0-7]{3,4}\b/;
    const hasUnmockedChildProcOrNet = (body: string) => {
      const noTypeImports = body
        .replace(/import\s+type\s+[^;]+;/g, '')
        .replace(/typeof\s+import\(['"]node:child_process['"]\)/g, '');
      const hasNet = /(?:from\s+|import\s*\()['"](?:node:)?(?:net|dgram|tls|http|https)['"]|(?:net|http|https|dgram|tls)\.createServer|WebSocketServer/.test(noTypeImports);
      if (hasNet) return true;
      const hasChildProc = /\b(?:spawnSync|execFileSync|execSync|fork)\s*\(|(?:from\s+|import\s*\()['"](?:node:)?child_process['"]/.test(noTypeImports)
        || /vi\.mock\(['"](?:node:)?child_process['"][\s\S]*?importOriginal/.test(noTypeImports);
      if (!hasChildProc) return false;
      return !(/vi\.mock\(['"](?:node:)?child_process['"]/.test(noTypeImports) && !/importOriginal/.test(noTypeImports));
    };

    // Counterexample guards: positive catches for SQLite entrypoints, Darwin/ternary/native-compiler, watcher, chmod, and negative pure mock/static cases.
    expect("const { DatabaseSync } = require('node:sqlite');").toMatch(sqliteStoreEntrypointGuard);
    expect("getSupervisionTaskRegistry();").toMatch(sqliteStoreEntrypointGuard);
    expect("enqueueResend('s1', payload);").toMatch(sqliteStoreEntrypointGuard);
    expect("import { getTransportQueueStore } from '../../src/daemon/transport-queue-store.js';").toMatch(sqliteStoreEntrypointGuard);
    expect("import { startWatchingSpecificFile } from '../../src/daemon/codex-watcher.js';").toMatch(sqliteStoreEntrypointGuard);
    expect("import { reloadSupervisorDefaults } from '../../src/daemon/supervisor-defaults-cache.js';").toMatch(sqliteStoreEntrypointGuard);
    expect("vi.mock('../../src/store/session-store.js', () => ({ getSession: vi.fn() }));").not.toMatch(sqliteStoreEntrypointGuard);

    expect("execFileSync('/usr/bin/codesign', ['--verify', bundlePath]);").toMatch(darwinPosixNativeGuard);
    expect("execFileSync('clang++', ['main.cc']);").toMatch(darwinPosixNativeGuard);
    expect("await runNativeOrThrow('xcrun', ['--sdk', 'macosx', 'swiftc']);").toMatch(darwinPosixNativeGuard);
    expect("const dir = join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'x');").toMatch(darwinPosixNativeGuard);
    expect("if (process.platform === 'darwin') { launchctl('kickstart'); }").toMatch(darwinPosixNativeGuard);
    expect("await fs.promises.watch(dir);").toMatch(indirectOsWatcherGuard);
    expect("chmodSync(configPath, 0o600);").toMatch(indirectOsWatcherGuard);
    expect("import { spawnChildProcessWorker } from '../../src/util/child-process-worker.js';").toMatch(indirectOsWatcherGuard);
    expect("import { MachineExecWorker } from '../../src/node/machine-exec-worker.js';").toMatch(indirectOsWatcherGuard);
    expect("import { runRemoteExec } from '../../src/node/exec-runner.js';").toMatch(indirectOsWatcherGuard);
    expect("import { getClaudeUsageQuota } from './claude-usage-quota.js';").toMatch(indirectOsWatcherGuard);
    expect("await initializeDirectFileTransfer();").toMatch(indirectOsWatcherGuard);
    const pureMockExample = "const spec = readFileSync('shared/example.ts', 'utf8'); vi.mock('node:child_process', () => ({ spawn: vi.fn() }));";
    expect(pureMockExample).not.toMatch(sqliteStoreEntrypointGuard);
    expect(pureMockExample).not.toMatch(darwinPosixNativeGuard);
    expect(pureMockExample).not.toMatch(indirectOsWatcherGuard);
    expect(hasUnmockedChildProcOrNet(pureMockExample)).toBe(false);

    // Apply shared SQLite entrypoint guard across ALL excluded lists.
    for (const file of excludedFiles) {
      const body = readFileSync(join(REPO_ROOT, file), 'utf8');
      expect(body, `${file} must not touch real SQLite/store entrypoints`).not.toMatch(sqliteStoreEntrypointGuard);
    }
    for (const file of agnosticExcludedFiles) {
      const body = readFileSync(join(REPO_ROOT, file), 'utf8');
      expect(body).not.toMatch(agnosticBodyGuard);
    }
    // Apply shared Darwin/POSIX/watcher/chmod/unmocked-exec guards across ALL newly added exclusions.
    const newlyAddedNonMac = ['test/node/windows-artifact-trust.test.ts'];
    const newlyAddedAgnostic = [
      'test/agent/detect.test.ts',
      'test/agent/env-isolation.test.ts',
      'test/agent/grok-sdk-provider.test.ts',
      'test/agent/restored-session-agent-lease.test.ts',
      'test/android-fcm-build-contract.test.ts',
      'test/cli/index.test.ts',
      'test/context/embedding-real.test.ts',
      'test/context/embedding-worker-real.test.ts',
      'test/context/tokenizer.test.ts',
      'test/daemon/command-handler-bad-input.test.ts',
      'test/daemon/file-change-normalizer.test.ts',
      'test/daemon/file-preview-read-coordinator.test.ts',
      'test/daemon/file-preview-read-shutdown.test.ts',
      'test/daemon/jsonl-parse-pool.test.ts',
      'test/daemon/lifecycle-context-store-startup-order.test.ts',
      'test/daemon/oc-streaming-integration.test.ts',
      'test/daemon/p2p-behavioral.test.ts',
      'test/daemon/remote-desktop-consent-ipc.test.ts',
      'test/daemon/remote-desktop-consent-provider.test.ts',
      'test/daemon/remote-desktop-privacy-barrier.test.ts',
      'test/daemon/session-bootstrap.test.ts',
      'test/daemon/systemd-unit-template.test.ts',
      'test/daemon/upgrade-readiness.test.ts',
      'test/integration/resume.test.ts',
      'test/native/mobile-app-display-name.test.ts',
      'test/node/edge-local-panel-template.test.ts',
      'test/node/legacy-upgrade-rescue.test.ts',
      'test/node/local-panel-page-bundle.test.ts',
      'test/node/remote-desktop-display-enumeration.test.ts',
      'test/node/remote-desktop-shell-launch.test.ts',
      'test/node/remote-desktop-worker-bootstrap-order.test.ts',
      'test/node/remote-desktop-worker-test-endpoint.test.ts',
      'test/node/resolve-libwebrtc-sdk-release.test.ts',
      'test/node/upgrade-health-script.test.ts',
      'test/node/user-session-launcher.test.ts',
      'test/qualification/remote-desktop-wall-qualification.test.ts',
      'test/repo/github-provider-multi-account.test.ts',
      'test/scripts/docker-auto-upgrade-gate.test.ts',
      'test/security/remote-desktop-lifecycle-mutation-gates.test.ts',
      'test/security/remote-desktop-secret-gate.test.ts',
      'test/shared-client-downloads.test.ts',
      'test/shared/fs-read-error-codes.test.ts',
      'test/shared/remote-desktop-platform-adapters.test.ts',
      'test/shared/remote-desktop-platform.test.ts',
      'test/shared/remote-desktop.test.ts',
      'test/shared/supervision-integration-finalization.test.ts',
      'test/shared/timeline-protocol-magic-string.test.ts',
      'test/spec/design-defaults-coverage.test.ts',
      'test/spec/edge-remote-desktop-contract-parity.test.ts',
      'test/spec/native-session-core-visibility.test.ts',
      'test/spec/post11-traceability-coverage.test.ts',
      'test/spec/remote-desktop-account-shell-policy.test.ts',
      'test/spec/remote-desktop-app-icons.test.ts',
      'test/spec/remote-desktop-clipboard-watchdog.test.ts',
      'test/spec/remote-desktop-local-management-launchers.test.ts',
      'test/spec/remote-desktop-mutation-guards.test.ts',
      'test/util/redact-secrets.test.ts',
      'test/util/sharp-repair-script.test.ts',
      'test/util/systemd-cgroup-validation.test.ts',
      'test/util/systemd-killmode-contract.test.ts',
      'test/util/systemd-linger-contract.test.ts',
      'test/util/systemd-linger.test.ts',
      'test/util/systemd-recovery-install.test.ts',
    ];
    expect(nonMacExcludedFiles).toEqual(expect.arrayContaining(newlyAddedNonMac));
    expect(agnosticExcludedFiles).toEqual(expect.arrayContaining(newlyAddedAgnostic));
    for (const file of [...newlyAddedNonMac, ...newlyAddedAgnostic, ...crossPlatformExcludedFiles]) {
      const body = readFileSync(join(REPO_ROOT, file), 'utf8');
      expect(body, `${file} must not match Darwin/POSIX/native guard`).not.toMatch(darwinPosixNativeGuard);
      expect(body, `${file} must not match indirect OS/watcher/chmod guard`).not.toMatch(indirectOsWatcherGuard);
      expect(hasUnmockedChildProcOrNet(body), `${file} must not invoke real child_process or net/http`).toBe(false);
    }
    for (const file of crossPlatformExcludedFiles) {
      expect(file).not.toMatch(/(?:windows|linux|win)-|-windows(?:-|\.)|\/linux-remote-desktop\//i);
    }
    for (const file of nonMacExcludedFiles) {
      expect(file).toMatch(/(?:^|\/)(?:windows|linux)-|\/linux-remote-desktop\//i);
      const body = readFileSync(join(REPO_ROOT, file), 'utf8');
      expect(body).not.toMatch(/node:sqlite|DatabaseSync|StdioClientTransport|chmodSync|\bchmod\b|symlink|realpath|net\.createServer|\bcreateServer\b|\bbash\b/);
      if (/\b(?:spawnSync|execFileSync|execSync)\b/.test(body)) {
        expect(body).toMatch(/vi\.mock\(['"](?:node:)?child_process['"]|skipIf\s*\(\s*!pwsh|process\.platform\s*!==\s*['"]linux['"]/);
      }
    }
    for (const mustKeep of [
      'test/setup/office-setup.test.ts',
      'test/daemon/jsonl-watcher.test.ts',
      'test/daemon/jsonl-watcher.worker.test.ts',
      'test/daemon/codex-watcher-retrack.test.ts',
      'test/daemon/memory-mcp-server.test.ts',
      'test/daemon/mcp-extensions-proxy.test.ts',
      'test/daemon/legacy-supervision-off.test.ts',
      'test/daemon/transport-history.test.ts',
      'test/daemon/transport-drain-awaited.test.ts',
      'test/daemon/transport-message-queue-integration.test.ts',
      'test/daemon/session-resource-process-start-batch.test.ts',
      'test/daemon/task-pairs/pair-create-runs-in-daemon.test.ts',
      'test/agent/cursor-acp-provider.test.ts',
      'test/agent/codex-sdk-capacity-retry.test.ts',
      'test/agent/agy-acp-provider.test.ts',
      'test/agent/agy-sdk-provider.test.ts',
      'test/agent/agy-manager-start.test.ts',
      'test/agent/opencode-cli-transport.test.ts',
      'test/agent/opencode-sdk-provider.test.ts',
      'test/agent/qwen-provider.test.ts',
      'test/agent/pi-provider.test.ts',
      'test/config.test.ts',
      'test/context/memory-short-ref.test.ts',
      'test/context/backend-fetch-timeout.test.ts',
      'test/daemon/context-store-panel-performance.test.ts',
      'test/daemon/hook-port.test.ts',
      'test/daemon/hook-authority-endpoint.test.ts',
      'test/daemon/memory-mcp-bootstrap.test.ts',
      'test/spec/linux-remote-desktop-capability.test.ts',
      'test/node/linux-desktop-environment.test.ts',
      'test/node/linux-desktop-session.test.ts',
      'test/node/linux-remote-desktop-worker-host.test.ts',
      'test/node/linux-x11-display.test.ts',
      'test/node/upgrade-result.test.ts',
      'test/util/child-process-worker.test.ts',
      'test/util/windows-launch-artifacts.cmd-parse.test.ts',
      'test/util/windows-launch-preflight.test.ts',
      'test/util/windows-stale-watchdog-cleanup.test.ts',
      'test/util/windows-upgrade-runner-staging.test.ts',
      'test/util/windows-upgrade-runner-swap.test.ts',
      'test/util/windows-upgrade-runner.e2e.test.ts',
      'test/util/windows-upgrade-runner.test.ts',
      'test/util/windows-upgrade-script.test.ts',
      'test/util/windows-watchdog-self-heal.test.ts',
      'test/capability/capability-service.test.ts',
      'test/capability/managed-skill-package.test.ts',
      'test/capability/managed-skill-provider-lifecycle.test.ts',
      'test/capability/skill-transfer-archive.test.ts',
      'test/daemon/task-pairs/git-init.test.ts',
      'test/store/session-store-sqlite.test.ts',
      'test/daemon/systemd-oom-repair.test.ts',
      'test/daemon/brain-delegation-evidence.test.ts',
      'test/daemon/execution-pool-concurrent-patches.test.ts',
      'test/daemon/peer-audit-result.test.ts',
      'test/daemon/supervision-coordinator-authority.test.ts',
      'test/daemon/supervision-watchdog-scope.test.ts',
      'test/daemon/supervisor-defaults-cache.test.ts',
      'test/daemon/transport-resend-delivery.test.ts',
      'test/daemon/transport-resend-queue-emit.test.ts',
      'test/daemon/transport-restore-backoff-session-manager.test.ts',
      'test/util/posix-atomic-upgrade.test.ts',
      'test/util/posix-upgrade-launch-chain.test.ts',
      'test/node/macos-user-session.test.ts',
      'test/shared/macos-daemon-launch.test.ts',
      'test/shared/macos-full-disk-access.test.ts',
      'test/native/ios-auth-session.test.ts',
      'test/native/ios-scene-lifecycle.test.ts',
      'test/native/ios-background-tts.test.ts',
      'test/native/aidesk-ui-support.test.ts',
      'test/native/mobile-streaming-speech-assets.test.ts',
      'test/scripts/desktop-installers.test.ts',
      'test/scripts/pc-app-packaging.test.ts',
      'test/spec/aidesk-app-bundle.test.ts',
      'test/spec/aidesk-persistent-indicator.test.ts',
      'test/node/machine-exec-worker.test.ts',
      'src/agent/claude-usage-quota.test.ts',
      'test/daemon/direct-file-transfer-stall-proof.test.ts',
    ]) {
      expect(coreSet.has(mustKeep), `${mustKeep} must remain in daemon-macos-core`).toBe(true);
    }
  });

  it('configures coverage-shard across 1..4 shards with 30-minute timeout and aggregates all 4 shard artifacts in coverage', () => {
    const jobs = ci().jobs;
    const covShard = jobs['coverage-shard']!;
    expect(covShard.if).toBe("github.ref != 'refs/heads/dev' || github.event_name == 'workflow_dispatch'");
    expect(covShard['timeout-minutes']).toBe(30);
    expect(covShard.strategy?.matrix.shard).toEqual([1, 2, 3, 4]);
    expect(covShard.strategy?.['fail-fast']).toBe(false);
    expect(covShard.steps.filter((step) => step.run?.includes('npm run test:coverage:ci')).map((step) => step.run))
      .toEqual(['npm run test:coverage:ci -- --shard=${{ matrix.shard }}/4 --coverage.reportsDirectory=coverage/shard-${{ matrix.shard }} --reporter=blob --reporter=default']);
    const covReport = jobs.coverage!;
    expect(covReport.if).toBe("github.ref != 'refs/heads/dev' || github.event_name == 'workflow_dispatch'");
    expect(covReport.needs).toEqual(['coverage-shard']);
    const downloadedArtifacts = covReport.steps
      .filter((step) => step.uses === 'actions/download-artifact@v4')
      .map((step) => step.with?.name);
    expect(downloadedArtifacts).toEqual([
      'coverage-shard-1',
      'coverage-shard-2',
      'coverage-shard-3',
      'coverage-shard-4',
    ]);
  });

  it('retains both Node versions and existing per-runner worker limits, fast-pathing dev pushes cleanly via matrix expression', () => {
    const unitJob = ci().jobs['unit-tests']!;
    // Job-level `if:` cannot reference `matrix.*` in GitHub Actions (fails workflow expression validation).
    expect(unitJob.if).toBeUndefined();
    const expectedExpr =
      "${{ fromJSON((github.ref == 'refs/heads/dev' && github.event_name != 'workflow_dispatch') && '[\"24\"]' || '[\"22\", \"24\"]') }}";
    expect(unitJob.strategy?.matrix.node).toBe(expectedExpr);

    const match = /^\$\{\{\s*fromJSON\(\((.+)\)\s*&&\s*'([^']+)'\s*\|\|\s*'([^']+)'\)\s*\}\}$/.exec(
      String(unitJob.strategy?.matrix.node ?? ''),
    );
    expect(match).not.toBeNull();
    const [, conditionExpr, devJson, fullJson] = match!;
    expect(JSON.parse(devJson!)).toEqual(['24']);
    expect(JSON.parse(fullJson!)).toEqual(['22', '24']);

    const evalMatrixNode = (github: { ref: string; event_name: string }): string[] => {
      const cond = conditionExpr!
        .replace(/github\.ref\s*==\s*'([^']+)'/g, (_, v: string) => String(github.ref === v))
        .replace(/github\.event_name\s*!=\s*'([^']+)'/g, (_, v: string) => String(github.event_name !== v));
      const isDevFastPath = cond === 'true && true';
      const selectedJson = (isDevFastPath && devJson!) || fullJson!;
      return JSON.parse(selectedJson) as string[];
    };

    expect(evalMatrixNode({ ref: 'refs/heads/dev', event_name: 'push' })).toEqual(['24']);
    expect(evalMatrixNode({ ref: 'refs/heads/dev', event_name: 'workflow_dispatch' })).toEqual(['22', '24']);
    expect(evalMatrixNode({ ref: 'refs/heads/master', event_name: 'push' })).toEqual(['22', '24']);
    expect(evalMatrixNode({ ref: 'refs/pull/42/merge', event_name: 'pull_request' })).toEqual(['22', '24']);

    const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
    expect(scripts['test:unit']).toContain('--maxWorkers=3 --project daemon');
    expect(scripts['test:unit:macos']).toBe('node scripts/run-vitest-macos.mjs --minWorkers=1 --maxWorkers=2 --project daemon');
    expect(scripts['test:unit:macos:core']).toBe('node scripts/run-vitest-macos.mjs --config vitest.macos.config.ts --minWorkers=1 --maxWorkers=2 --project daemon-macos-core');
    expect(scripts['test:unit:macos:remote-desktop']).toBe('node scripts/run-vitest-macos.mjs --config vitest.macos.config.ts --minWorkers=1 --maxWorkers=2 --project daemon-macos-remote-desktop');
  });

  it('rejects invalid job-level if contexts and invalid/cyclic needs across all GitHub workflow files', () => {
    const workflowDir = '.github/workflows';
    const files = readdirSync(workflowDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const parsed = parse(readFileSync(join(workflowDir, file), 'utf8')) as {
        jobs?: Record<string, Job>;
      };
      const jobs = parsed.jobs ?? {};
      const jobIds = new Set(Object.keys(jobs));

      for (const [jobId, job] of Object.entries(jobs)) {
        if (job.if) {
          expect(
            job.if,
            `${file} jobs.${jobId}.if must not reference matrix/steps/job/env contexts`,
          ).not.toMatch(/\b(matrix|steps|job|env)\./);
        }
        const needs = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
        for (const dep of needs) {
          expect(jobIds.has(dep), `${file} jobs.${jobId}.needs references unknown job "${dep}"`).toBe(true);
        }
      }

      // Verify needs DAG has no cycles.
      const state = new Map<string, 'visiting' | 'visited'>();
      const visit = (id: string) => {
        if (state.get(id) === 'visited') return;
        expect(state.get(id), `${file} job "${id}" has a cyclic needs dependency`).not.toBe('visiting');
        state.set(id, 'visiting');
        const rawNeeds = jobs[id]?.needs;
        const deps = Array.isArray(rawNeeds) ? rawNeeds : rawNeeds ? [rawNeeds] : [];
        for (const dep of deps) visit(dep);
        state.set(id, 'visited');
      };
      for (const id of jobIds) visit(id);
    }
  });

  it('starts self-contained E2E without waiting for unit tests, runs publish in parallel with docker, and gates releases on test suites', () => {
    const jobs = ci().jobs;
    expect(jobs['e2e-tests']!.needs ?? []).not.toContain('unit-tests');
    const commands = jobs['e2e-tests']!.steps.map((step) => step.run ?? '').join('\n');
    expect(commands).toContain('./scripts/ci-npm-ci.sh .');
    expect(commands).toContain('./scripts/ci-npm-ci.sh web');
    expect(commands).toContain('npm run test:e2e');
    for (const id of ['docker', 'android-release', 'publish']) {
      expect(jobs[id]!.needs).toEqual(expect.arrayContaining(['unit-tests', 'e2e-tests', 'release_version']));
    }
    expect(jobs.docker!.needs).toEqual(expect.arrayContaining(['macos-unit-tests', 'macos-remote-desktop-tests']));
    expect(jobs.publish!.needs).toEqual(expect.arrayContaining(['macos-unit-tests', 'macos-remote-desktop-tests']));
    expect(String(jobs.docker!.if ?? '')).toContain("needs.macos-unit-tests.result == 'success'");
    expect(String(jobs.docker!.if ?? '')).toContain("needs.macos-remote-desktop-tests.result == 'success'");
    expect(jobs.publish!.needs).not.toContain('docker');
    expect(jobs['android-release']!.if).toContain("needs.release_version.outputs.android_changed == 'true'");
    expect(jobs['android-release']!.if).toContain("github.ref == 'refs/heads/master'");
    expect(jobs['android-release']!.if).toContain("github.event_name == 'workflow_dispatch'");
  });

  it('builds docker once into local daemon, uses scoped GHA cache on dev plus release cache on main/master, and pushes verified tags with fail-closed digest output', () => {
    const jobs = ci().jobs;
    const dockerSteps = jobs.docker!.steps;
    const buildActions = dockerSteps.filter((s) => s.uses === 'docker/build-push-action@v6');
    expect(buildActions).toHaveLength(1);
    expect(buildActions[0]!.with?.load).toBe(true);
    expect(buildActions[0]!.with?.push).toBe(false);
    const cacheFromRaw = String(buildActions[0]!.with?.['cache-from'] ?? '');
    const cacheToRaw = String(buildActions[0]!.with?.['cache-to'] ?? '');
    expect(cacheFromRaw).toContain("github.ref == 'refs/heads/dev'");
    expect(cacheFromRaw).toContain('type=gha,scope=docker-dev');
    expect(cacheFromRaw).toContain('type=gha');
    expect(cacheToRaw).toContain("github.ref == 'refs/heads/master'");
    expect(cacheToRaw).toContain("github.ref == 'refs/heads/main'");
    expect(cacheToRaw).toContain("github.ref == 'refs/heads/dev'");
    expect(cacheToRaw).toContain('type=gha,mode=max,scope=docker-dev');

    const evalExpr = (expr: string, ref: string) => {
      const jsExpr = expr
        .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
        .replace(/github\.ref/g, JSON.stringify(ref));
      return new Function(`return (${jsExpr});`)() as string;
    };
    const resolveCacheFrom = (ref: string) =>
      cacheFromRaw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => (line.startsWith('${{') ? evalExpr(line, ref) : line))
        .filter(Boolean);

    expect(resolveCacheFrom('refs/heads/dev')).toEqual(['type=gha,scope=docker-dev', 'type=gha']);
    expect(resolveCacheFrom('refs/heads/master')).toEqual(['type=gha']);
    expect(resolveCacheFrom('refs/heads/main')).toEqual(['type=gha']);
    expect(evalExpr(cacheToRaw, 'refs/heads/dev')).toBe('type=gha,mode=max,scope=docker-dev');
    expect(evalExpr(cacheToRaw, 'refs/heads/master')).toBe('type=gha,mode=max');
    expect(evalExpr(cacheToRaw, 'refs/heads/main')).toBe('type=gha,mode=max');
    expect(evalExpr(cacheToRaw, 'refs/pull/42/merge')).toBe('');

    const smokeIdx = dockerSteps.findIndex((s) => s.name === 'Container startup smoke test');
    const pushStepIdx = dockerSteps.findIndex((s) => s.name === 'Push verified image');
    expect(smokeIdx).toBeGreaterThan(-1);
    expect(pushStepIdx).toBeGreaterThan(smokeIdx);
    const pushStep = dockerSteps[pushStepIdx]!;
    expect(pushStep.run).toContain('docker tag imcodes-smoke:test "$tag"');
    expect(pushStep.run).toContain('docker push "$tag"');
    expect(pushStep.run).toContain('^sha256:[0-9a-f]{64}$');
    expect(pushStep.run).toContain('echo "digest=${digest}" >> "$GITHUB_OUTPUT"');
  });

  it('cancels superseded in-progress runs on PRs, dev pushes, and repro/** pushes without cancelling main, master, tags, or manual runs', () => {
    expect(ci().concurrency.group).toBe('ci-${{ github.ref }}');
    const expr = ci().concurrency['cancel-in-progress'];
    expect(expr).toContain("github.event_name == 'pull_request'");
    expect(expr).toContain("github.ref == 'refs/heads/dev'");
    expect(expr).toContain("startsWith(github.ref, 'refs/heads/repro/')");

    const evalCancelInProgress = (github: { event_name: string; ref: string }) => {
      const inner = expr.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
      const jsExpr = inner
        .replace(/github\.event_name/g, JSON.stringify(github.event_name))
        .replace(/github\.ref/g, JSON.stringify(github.ref))
        .replace(/startsWith\(([^,]+),\s*'([^']+)'\)/g, '($1).startsWith("$2")');
      return Boolean(new Function(`return (${jsExpr});`)());
    };

    expect(evalCancelInProgress({ event_name: 'pull_request', ref: 'refs/pull/42/merge' })).toBe(true);
    expect(evalCancelInProgress({ event_name: 'push', ref: 'refs/heads/dev' })).toBe(true);
    expect(evalCancelInProgress({ event_name: 'push', ref: 'refs/heads/repro/macos-ci' })).toBe(true);
    expect(evalCancelInProgress({ event_name: 'push', ref: 'refs/heads/main' })).toBe(false);
    expect(evalCancelInProgress({ event_name: 'push', ref: 'refs/heads/master' })).toBe(false);
    expect(evalCancelInProgress({ event_name: 'push', ref: 'refs/tags/v0.1.2' })).toBe(false);
    expect(evalCancelInProgress({ event_name: 'workflow_dispatch', ref: 'refs/heads/dev' })).toBe(false);
    expect(evalCancelInProgress({ event_name: 'workflow_dispatch', ref: 'refs/heads/master' })).toBe(false);
  });

  it('caps simultaneous macOS jobs on dev pushes below GitHub 5-runner limit while keeping PR/repro RD builds and Windows dev exclusion', () => {
    const selfHostedMacRunner = [...SELF_HOSTED_MAC_RUNNER];
    const selfHostedM3MacRunner = [...SELF_HOSTED_M3_MAC_RUNNER];
    const isArm64MacRunner = (label?: string | string[]) => {
      const resolved = evalPrSafeMacRunsOn(label, { eventName: 'push', repository: 'im4codes/imcodes' });
      if (Array.isArray(resolved)) {
        return resolved.includes('self-hosted') && resolved.includes('macOS') && resolved.includes('ARM64');
      }
      if (!resolved) return false;
      if (resolved.includes('self-hosted') && resolved.includes('macOS') && resolved.includes('ARM64')) return true;
      return resolved.startsWith('macos-') && !resolved.endsWith('-intel');
    };
    const assertForkPrMacFallback = (
      rawRunsOn: string | string[] | undefined,
      matrixCtx?: { matrixOs: string; matrixRunner: string | string[] },
      expectedRunner: string[] = selfHostedMacRunner,
    ) => {
      expect(evalPrSafeMacRunsOn(rawRunsOn, {
        eventName: 'push', repository: 'im4codes/imcodes', ...matrixCtx,
      })).toEqual(expectedRunner);
      expect(evalPrSafeMacRunsOn(rawRunsOn, {
        eventName: 'workflow_dispatch', repository: 'im4codes/imcodes', ...matrixCtx,
      })).toEqual(expectedRunner);
      expect(evalPrSafeMacRunsOn(rawRunsOn, {
        eventName: 'pull_request', repository: 'im4codes/imcodes', headRepoFullName: 'im4codes/imcodes', ...matrixCtx,
      })).toEqual(expectedRunner);
      expect(evalPrSafeMacRunsOn(rawRunsOn, {
        eventName: 'pull_request', repository: 'im4codes/imcodes', headRepoFullName: 'external/imcodes', ...matrixCtx,
      })).toBe('macos-15');
      expect(evalPrSafeMacRunsOn(rawRunsOn, {
        eventName: 'pull_request', repository: 'im4codes/imcodes', headRepoFullName: null, ...matrixCtx,
      })).toBe('macos-15');
    };
    const workflow = ci();
    const jobs = workflow.jobs;
    const rd = jobs['macos-remote-desktop-components']!;
    expect(rd.if).toBe("github.ref != 'refs/heads/master' && github.ref != 'refs/heads/main' && github.ref != 'refs/heads/dev'");
    expect(rd['runs-on']).toBe(FORK_PR_FALLBACK_M3_RUNS_ON_EXPR);
    assertForkPrMacFallback(rd['runs-on'], undefined, selfHostedM3MacRunner);
    expect(rd['timeout-minutes']).toBe(60);
    const rdRestoreLlvm = rd.steps.find((s) => s.name === 'Restore the pinned Chromium LLVM Intel host toolchain');
    const rdInstallLlvm = rd.steps.find((s) => s.name === 'Install the pinned Chromium LLVM Intel host toolchain');
    expect(rdRestoreLlvm?.if).toBe("runner.arch == 'X64'");
    expect(rdInstallLlvm?.if).toBe("runner.arch == 'X64'");
    const rdBuildRun = rd.steps.find((s) => s.name === 'Install and build from the pinned libwebrtc SDKs (x64 & arm64)')?.run ?? '';
    expect(rdBuildRun).toContain('for arch in x64 arm64; do');
    expect(rdBuildRun).toContain('if [ "${{ runner.arch }}" = "X64" ]; then');
    expect(rdBuildRun).toContain('host_toolchain_args=(--host-toolchain-root "$RUNNER_TEMP/chromium-llvm-host")');
    expect(rdBuildRun).toContain('${host_toolchain_args[@]+"${host_toolchain_args[@]}"}');
    const rdProbeRun = rd.steps.find((s) => s.name === 'Run each host component and verify Mach-O slices')?.run ?? '';
    expect(rdProbeRun).toContain('for arch in x64 arm64; do');
    expect(rdProbeRun).toContain('file "$bin"');
    expect(rdProbeRun).toContain('lipo -info "$bin"');
    expect(rdProbeRun).toContain('otool -l "$bin"');
    expect(rdProbeRun).toContain('host_arch="arm64"');
    expect(rdProbeRun).toContain('cd "$RUNNER_TEMP/remote-desktop-components-$host_arch"');
    expect(rdProbeRun).toContain('--imcodes-ci-probe');

    const isRdEnabledForRef = (ref: string) =>
      ref !== 'refs/heads/master' && ref !== 'refs/heads/main' && ref !== 'refs/heads/dev';
    expect(isRdEnabledForRef('refs/heads/master')).toBe(false);
    expect(isRdEnabledForRef('refs/heads/main')).toBe(false);
    expect(isRdEnabledForRef('refs/heads/dev')).toBe(false);
    expect(isRdEnabledForRef('refs/pull/42/merge')).toBe(true);
    expect(isRdEnabledForRef('refs/heads/repro/macos-ci')).toBe(true);

    const macUnit = jobs['macos-unit-tests']!;
    assertForkPrMacFallback(macUnit['runs-on']);
    expect(macUnit.strategy?.matrix.shard).toEqual([1, 2]);
    expect(macUnit.strategy?.['max-parallel']).toBe(2);
    expect(macUnit['timeout-minutes']).toBe(45);
    const macRdTests = jobs['macos-remote-desktop-tests']!;
    assertForkPrMacFallback(macRdTests['runs-on']);
    expect(macRdTests['timeout-minutes']).toBe(45);
    // Counterexample: unconditional self-hosted array on a pull_request-reachable macOS job fails fork-PR isolation.
    expect(evalPrSafeMacRunsOn(['self-hosted', 'macOS', 'ARM64'], {
      eventName: 'pull_request', repository: 'im4codes/imcodes', headRepoFullName: 'external/imcodes',
    })).not.toBe('macos-15');
    expect(jobs.docker!.needs).toEqual(expect.arrayContaining(['macos-unit-tests', 'macos-remote-desktop-tests']));
    const tmuxCacheIdx = macUnit.steps.findIndex((s) => s.name === 'Cache bundled macOS tmux');
    const tmuxInstallIdx = macUnit.steps.findIndex((s) => s.name === 'Install tmux');
    expect(tmuxCacheIdx).toBeGreaterThan(-1);
    expect(tmuxInstallIdx).toBeGreaterThan(tmuxCacheIdx);
    const tmuxCacheStep = macUnit.steps[tmuxCacheIdx]!;
    expect(tmuxCacheStep.id).toBe('tmux_cache');
    expect(tmuxCacheStep.uses).toBe('actions/cache@v4');
    expect(tmuxCacheStep.with?.path).toBe('${{ runner.temp }}/imcodes-tmux');
    expect(tmuxCacheStep.with?.key).toBe(
      "macos-bundled-tmux-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('scripts/build-macos-bundled-tmux.mjs') }}-v1",
    );
    const tmuxInstallStep = macUnit.steps[tmuxInstallIdx]!;
    expect(tmuxInstallStep['timeout-minutes']).toBeLessThanOrEqual(15);
    expect(tmuxInstallStep.env?.HOMEBREW_CACHE).toBeUndefined();
    const tmuxInstallRun = tmuxInstallStep.run ?? '';
    expect(tmuxInstallRun).not.toMatch(/\bbrew\b|HOMEBREW_/);
    expect(tmuxInstallRun).toContain('command -v tmux >/dev/null 2>&1');
    expect(tmuxInstallRun).toContain('node scripts/build-macos-bundled-tmux.mjs');
    expect(tmuxInstallRun).toContain('--out-dir "${{ runner.temp }}/imcodes-tmux"');
    expect(tmuxInstallRun).toContain('--src-cache "${{ runner.temp }}/imcodes-tmux-src"');
    expect(tmuxInstallRun).toContain('echo "${{ runner.temp }}/imcodes-tmux/bin" >> "$GITHUB_PATH"');
    expect(tmuxInstallRun).toContain('"${{ runner.temp }}/imcodes-tmux/bin/tmux" -V');

    // Sibling mobile-speech workflow triggers on speech paths for both push and pull_request.
    const mobileSpeech = parse(readFileSync('.github/workflows/mobile-speech.yml', 'utf8')) as {
      on?: { push?: { branches?: string[]; paths?: string[] }; pull_request?: { paths?: string[] } };
      jobs: Record<string, Job>;
    };
    const mobileMacJobs = Object.values(mobileSpeech.jobs).filter((job) => isArm64MacRunner(job['runs-on']));
    expect(mobileMacJobs).toHaveLength(1);
    const mobileMacJob = mobileMacJobs[0]!;
    expect(mobileMacJob['runs-on']).toBe('macos-26');
    const selectXcodeIdx = mobileMacJob.steps.findIndex((s) => (s.name ?? '').includes('Select Xcode 26'));
    const recordToolchainIdx = mobileMacJob.steps.findIndex((s) => s.name === 'Record Capacitor 8 toolchain');
    const metalIdx = mobileMacJob.steps.findIndex((s) => (s.run ?? '').includes('MetalToolchain'));
    const capSyncIdx = mobileMacJob.steps.findIndex((s) => (s.run ?? '').includes('npx cap sync ios'));
    const xcodeBuildIdx = mobileMacJob.steps.findIndex((s) => (s.run ?? '').includes('-scheme App'));
    const simTestIdx = mobileMacJob.steps.findIndex((s) => (s.run ?? '').includes('StreamingSpeechPluginTests'));
    expect(selectXcodeIdx).toBeGreaterThan(-1);
    expect(recordToolchainIdx).toBeGreaterThan(selectXcodeIdx);
    expect(metalIdx).toBeGreaterThan(recordToolchainIdx);
    expect(capSyncIdx).toBeGreaterThan(metalIdx);
    expect(xcodeBuildIdx).toBeGreaterThan(capSyncIdx);
    expect(simTestIdx).toBeGreaterThan(xcodeBuildIdx);
    const hasPerJobXcode26Selection = (job: Job) => {
      const selectStep = job.steps.find((s) => (s.run ?? '').includes('DEVELOPER_DIR='));
      if (!selectStep) return false;
      const script = selectStep.run ?? '';
      return !/\bxcode-select\b/.test(script)
        && script.includes('GITHUB_ENV')
        && script.includes('iphonesimulator')
        && /\^Xcode \(2\[6-9\]\|\[3-9\]\[0-9\]\)\\\./.test(script);
    };
    expect(hasPerJobXcode26Selection(mobileMacJob)).toBe(true);
    // Counterexample: falling back to macos-15 without per-job Xcode 26 DEVELOPER_DIR selection (or mutating global xcode-select) fails guard.
    expect(hasPerJobXcode26Selection({
      ...mobileMacJob,
      steps: mobileMacJob.steps.filter((s) => !(s.name ?? '').includes('Select Xcode 26')),
    })).toBe(false);
    expect(hasPerJobXcode26Selection({
      ...mobileMacJob,
      steps: [{ name: 'Bad', run: 'sudo xcode-select -s /Applications/Xcode_26.3.app/Contents/Developer # DEVELOPER_DIR= GITHUB_ENV iphonesimulator ^Xcode (2[6-9]|[3-9][0-9])\\.' }],
    })).toBe(false);
    const speechTriggerPaths = ['web/plugins/streaming-speech/**', 'web/ios/**'];
    expect(mobileSpeech.on?.push?.paths).toEqual(expect.arrayContaining(speechTriggerPaths));
    expect(mobileSpeech.on?.pull_request?.paths).toEqual(expect.arrayContaining(speechTriggerPaths));

    // Sibling edge workflow also triggers on edge paths across push, pull_request, workflow_dispatch, and tags.
    const buildEdgeNode = parse(readFileSync('.github/workflows/build-edge-node.yml', 'utf8')) as {
      on?: { push?: { branches?: string[]; paths?: string[] }; pull_request?: { paths?: string[] } };
      concurrency?: { group?: string; 'cancel-in-progress'?: unknown };
      jobs: Record<string, {
        if?: string;
        'runs-on'?: string | string[];
        needs?: string | string[];
        concurrency?: JobConcurrency;
        strategy?: { matrix?: { include?: Array<{ os?: string; runner?: string | string[]; target?: string; rust_targets?: string; rust_target?: string }> } };
      }>;
    };
    const edgeGroupExpr = buildEdgeNode.concurrency?.group ?? '';
    // Keep branch push and PR deduplicated by event+ref/PR#, while giving tags and workflow_dispatch
    // unique run_id groups so GitHub's pending-run replacement never silently drops manual/tag runs.
    expect(edgeGroupExpr).toBe(
      "build-edge-node-${{ github.event_name }}-${{ (startsWith(github.ref, 'refs/tags/') || github.event_name == 'workflow_dispatch') && github.run_id || (github.event.pull_request.number || github.ref) }}",
    );
    const buildEdgeCancelExpr = String(buildEdgeNode.concurrency?.['cancel-in-progress'] ?? '');
    expect(buildEdgeCancelExpr).toBe(
      "${{ !startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch' }}",
    );
    const resolveEdgeConcurrency = (ev: string, ref: string, prNumber: number | undefined, runId: number) => ({
      group: `build-edge-node-${ev}-${
        (ref.startsWith('refs/tags/') || ev === 'workflow_dispatch') ? runId : (prNumber || ref)
      }`,
      cancelInProgress: !ref.startsWith('refs/tags/') && ev !== 'workflow_dispatch',
    });
    expect(resolveEdgeConcurrency('workflow_dispatch', 'refs/heads/dev', undefined, 101))
      .not.toEqual(resolveEdgeConcurrency('workflow_dispatch', 'refs/heads/dev', undefined, 102));
    expect(resolveEdgeConcurrency('workflow_dispatch', 'refs/heads/dev', undefined, 101).cancelInProgress).toBe(false);
    expect(resolveEdgeConcurrency('push', 'refs/tags/edge-node-v0.1.2', undefined, 201))
      .not.toEqual(resolveEdgeConcurrency('push', 'refs/tags/edge-node-v0.1.2', undefined, 202));
    expect(resolveEdgeConcurrency('push', 'refs/tags/edge-node-v0.1.2', undefined, 201).cancelInProgress).toBe(false);
    expect(resolveEdgeConcurrency('push', 'refs/heads/dev', undefined, 301))
      .toEqual({ group: 'build-edge-node-push-refs/heads/dev', cancelInProgress: true });
    expect(resolveEdgeConcurrency('pull_request', 'refs/pull/42/merge', 42, 401))
      .toEqual({ group: 'build-edge-node-pull_request-42', cancelInProgress: true });

    const edgeTestMatrix = buildEdgeNode.jobs['test-edge']!.strategy!.matrix!.include!;
    const edgeTestMac = edgeTestMatrix.find((entry) => entry.rust_targets?.includes('apple-darwin'));
    expect(typeof edgeTestMac?.os).toBe('string');
    expect(edgeTestMac?.os).toBe('macos-self-hosted');
    expect(edgeTestMac?.runner).toEqual(selfHostedM3MacRunner);
    expect(edgeTestMatrix.some((entry) => entry.os === 'macos-latest' || entry.os === 'macos-15')).toBe(false);
    assertForkPrMacFallback(buildEdgeNode.jobs['test-edge']!['runs-on'], {
      matrixOs: edgeTestMac!.os!,
      matrixRunner: edgeTestMac!.runner!,
    }, selfHostedM3MacRunner);
    expect(evalPrSafeMacRunsOn(buildEdgeNode.jobs['test-edge']!['runs-on'], {
      eventName: 'pull_request', repository: 'im4codes/imcodes', headRepoFullName: 'external/imcodes',
      matrixOs: 'ubuntu-latest', matrixRunner: 'ubuntu-latest',
    })).toBe('ubuntu-latest');

    const edgeBuildJob = buildEdgeNode.jobs['build-edge']!;
    expect(edgeBuildJob.needs).toEqual(['test-edge']);
    expect(edgeBuildJob.if).toBe("github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/tags/edge-node-v')");
    const edgeBuildMatrix = edgeBuildJob.strategy!.matrix!.include!;
    const edgeBuildMac = edgeBuildMatrix.find((entry) => entry.target === 'macos');
    expect(edgeBuildMac?.runner).toEqual(selfHostedM3MacRunner);
    expect(edgeBuildMac?.rust_target).toBe('aarch64-apple-darwin,x86_64-apple-darwin');
    expect(edgeBuildMatrix.some((entry) => entry.runner === 'macos-latest' || entry.runner === 'macos-15')).toBe(false);

    const edgeExecutablesJob = jobs['controlled-node-edge-executables']!;
    expect(edgeExecutablesJob.needs).toEqual(['release_version', 'macos-unit-tests', 'macos-remote-desktop-tests']);
    const edgeExecInclude = edgeExecutablesJob.strategy!.matrix.include!;
    const edgeExecMac = edgeExecInclude.find((entry) => entry.target === 'macos');
    expect(edgeExecMac?.runner).toEqual(selfHostedM3MacRunner);
    expect(edgeExecMac?.rust_target).toBe('aarch64-apple-darwin,x86_64-apple-darwin');
    expect(edgeExecInclude.some((entry) => entry.runner === 'macos-latest' || entry.runner === 'macos-15')).toBe(false);

    // Total simultaneous repo-wide macOS jobs (Intel + arm64) must stay <= GitHub's 5-runner cap
    // across BOTH Wave 1 (macOS unit + remote-desktop specs + independent workflows) AND Wave 2
    // (post-unit macOS jobs + worst-case overlap from edge/speech), even when one push or PR
    // changes BOTH edge and speech:
    const asNeeds = (needs?: string | string[]) => (Array.isArray(needs) ? needs : needs ? [needs] : []);
    const waitsForMacUnit = (job: { needs?: string | string[] }) => {
      const deps = asNeeds(job.needs);
      return deps.includes('macos-unit-tests') && deps.includes('macos-remote-desktop-tests');
    };
    const cneJob = jobs['controlled-node-executables']!;
    expect(waitsForMacUnit(cneJob)).toBe(true);
    expect(waitsForMacUnit(rd)).toBe(true);
    expect(waitsForMacUnit(edgeExecutablesJob)).toBe(true);

    const hasParallelWave1Start = (wfJobs: Record<string, { needs?: string | string[] }>) => {
      const unitNeeds = asNeeds(wfJobs['macos-unit-tests']?.needs);
      const rdNeeds = asNeeds(wfJobs['macos-remote-desktop-tests']?.needs);
      const allowedWave1Deps = (deps: string[]) => deps.every((dep) => dep === 'release_version');
      return allowedWave1Deps(unitNeeds) && allowedWave1Deps(rdNeeds);
    };
    expect(hasParallelWave1Start(jobs)).toBe(true);
    expect(asNeeds(macUnit.needs)).toEqual(['release_version']);
    expect(asNeeds(macRdTests.needs)).toEqual(['release_version']);
    // Counterexample: serializing macos-unit-tests behind macos-remote-desktop-tests still yields an acyclic graph,
    // so only an explicit Wave-1 needs check catches the lost simultaneous 3-VM start.
    expect(hasParallelWave1Start({
      ...jobs,
      'macos-unit-tests': { ...macUnit, needs: ['macos-remote-desktop-tests'] },
    })).toBe(false);

    const macUnitMaxParallel = macUnit.strategy?.['max-parallel'] ?? macUnit.strategy!.matrix.shard.length;
    const ciWave1MacCount = hasParallelWave1Start(jobs) ? macUnitMaxParallel + 1 : 1; // 2 concurrent core shards (max-parallel: 2) + 1 remote-desktop spec job = 3 Wave 1 self-hosted ARM64 runners
    expect(ciWave1MacCount).toBe(3);

    const installSmoke = parse(readFileSync('.github/workflows/install-smoke.yml', 'utf8')) as {
      on?: { push?: { branches?: string[]; paths?: string[] }; pull_request?: { paths?: string[] } };
      jobs: Record<string, {
        concurrency?: JobConcurrency;
        strategy?: { matrix?: { os?: string[]; include?: Array<{ os: string; runner: string | string[] }> } };
        steps?: Array<{ if?: string; run?: string }>;
      }>;
    };
    const smokeInclude = installSmoke.jobs['install-smoke']!.strategy?.matrix?.include ?? [];
    const smokeMac = smokeInclude.find((entry) => isArm64MacRunner(entry.runner));
    expect(typeof smokeMac?.os).toBe('string');
    expect(smokeMac?.os).toBe('macos-self-hosted');
    expect(smokeMac?.runner).toEqual(selfHostedMacRunner);
    expect(smokeInclude.some((entry) => ['macos-latest', 'macos-15', 'macos-15-intel'].includes(String(entry.os)))).toBe(false);
    expect(installSmoke.jobs['install-smoke']!.steps?.some((s) => s.if === "runner.os == 'macOS'")).toBe(true);
    const smokeVerifyStep = installSmoke.jobs['install-smoke']!.steps?.find((s) => (s.run ?? '').includes('npm pack'));
    const smokeVerifyRun = smokeVerifyStep?.run ?? '';
    expect(smokeVerifyRun).toContain('RUNNER_TEMP');
    expect(smokeVerifyRun).toContain('npm install -g --prefix "$smoke_prefix"');
    expect(smokeVerifyRun).toContain('trap cleanup EXIT');
    expect(smokeVerifyRun).toContain('ver="$("$cli_bin" --version)"');
    const usesBareGlobalNpmInstall = (run: string) =>
      /\bnpm\s+(?:install|i)\s+-g\b(?![^\n]*--prefix\b)/u.test(run)
      || (/\bnpm\s+(?:install|i)\s+-g\b/u.test(run) && /\$\(imcodes\s+--version\)/.test(run));
    expect(usesBareGlobalNpmInstall(smokeVerifyRun)).toBe(false);
    // Counterexample: mutating install-smoke back to global prefix + PATH `imcodes --version` must fail guard.
    expect(usesBareGlobalNpmInstall('npm install -g "./$tarball"\nver="$(imcodes --version)"')).toBe(true);

    const buildPcApp = parse(readFileSync('.github/workflows/build-pc-app.yml', 'utf8')) as {
      on?: {
        workflow_run?: { workflows?: string[]; types?: string[]; branches?: string[] };
        push?: { branches?: string[]; tags?: string[]; paths?: string[] };
        pull_request?: { paths?: string[] };
      };
      jobs: Record<string, Job>;
    };
    const pcAppMacJob = buildPcApp.jobs['build-macos']!;
    expect(String(pcAppMacJob['runs-on'])).toContain('fromJSON(\'["self-hosted","macOS","ARM64","m3"]\')');
    expect(String(pcAppMacJob['runs-on'])).toContain('fromJSON(\'["self-hosted","macOS","ARM64","mini"]\')');
    expect(String(pcAppMacJob['runs-on'])).toContain('macos-26');
    expect(buildPcApp.on?.push?.branches).toBeUndefined();
    expect(buildPcApp.on?.push?.tags).toEqual(['pc-app-v*']);
    expect(buildPcApp.on?.workflow_run).toEqual({
      workflows: ['CI'],
      types: ['completed'],
      branches: ['master', 'dev'],
    });

    // Zero macos-15-intel jobs remain across .github/workflows/; macos-15 may ONLY appear inside the
    // fork-PR fallback runs-on expression on pull_request-capable workflows; macos-26 only in build-pc-app manual fallback and mobile-speech ios-simulator.
    for (const wfPath of globSync('.github/workflows/*.{yml,yaml}', { cwd: REPO_ROOT })) {
      const raw = readFileSync(join(REPO_ROOT, wfPath), 'utf8');
      expect(raw, `${wfPath} must not reference macos-15-intel`).not.toContain('macos-15-intel');
      const strippedFallback = raw
        .replaceAll(FORK_PR_FALLBACK_RUNS_ON_EXPR, '__FORK_PR_FALLBACK__')
        .replaceAll(FORK_PR_FALLBACK_M3_RUNS_ON_EXPR, '__FORK_PR_FALLBACK_M3__')
        .replaceAll(MATRIX_FORK_PR_FALLBACK_RUNS_ON_EXPR, '__MATRIX_FORK_PR_FALLBACK__');
      expect(strippedFallback, `${wfPath} must only reference macos-15 in fork-PR fallback`).not.toContain('macos-15');
      if (wfPath !== '.github/workflows/build-pc-app.yml' && wfPath !== '.github/workflows/mobile-speech.yml') {
        expect(raw, `${wfPath} must not reference macos-26`).not.toContain('macos-26');
      }
    }

    // Controlled-node executable matrix stays enabled across dev, main, and master, and macOS leg is pinned to m3.
    const releaseVersionScript = jobs.release_version!.steps.map((s) => s.run ?? '').join('\n');
    expect(releaseVersionScript).toMatch(
      /CONTROLLED_NODE_MATRIX='\[\{"key":"linux"[^'\n]*\{"key":"macos","runner":\["self-hosted","macOS","ARM64","m3"\][^'\n]*\{"key":"windows"[^'\n]*\]'/u,
    );
    expect(releaseVersionScript).not.toContain('"runner":"macos-15-intel"');
    expect(releaseVersionScript).not.toContain('"runner":"macos-15"');
    expect(releaseVersionScript).not.toContain('"runner":"macos-26"');

    // Evaluate cross-workflow job-level concurrency groups on side macOS jobs:
    // On dev/master push ONLY, test-edge (macos-15) & install-smoke (macos-15) share Lane A,
    // mobile-speech (macos-26) runs on Lane B, and build-pc-app build-macos (macos-26) runs serially
    // AFTER CI completes via workflow_run (never competing on push), all with cancel-in-progress: false.
    const evalJobConcurrencyGroup = (
      concurrency: JobConcurrency | undefined,
      ctx: { eventName: string; ref: string; sha: string; runId: string; matrixOs?: string; headBranch?: string; headSha?: string },
    ): string | null => {
      if (!concurrency?.group || concurrency['cancel-in-progress'] !== false) return null;
      const exprMatch = concurrency.group.trim().match(/^\$\{\{\s*(.+?)\s*\}\}$/u);
      if (!exprMatch) return concurrency.group;
      const parts = exprMatch[1]!.trim().match(/^(.+?)\s*&&\s*format\(([^)]+)\)\s*\|\|\s*format\(([^)]+)\)$/u);
      if (!parts) {
        throw new Error(`Unsupported concurrency expression format: ${concurrency.group}`);
      }
      const [, condRaw, whenTrueRaw, whenFalseRaw] = parts;
      const vars: Record<string, string> = {
        'github.event_name': ctx.eventName,
        'github.ref': ctx.ref,
        'github.sha': ctx.sha,
        'github.run_id': ctx.runId,
        'matrix.os': ctx.matrixOs ?? '',
        'github.event.workflow_run.head_branch': ctx.headBranch ?? '',
        'github.event.workflow_run.head_sha': ctx.headSha ?? '',
      };
      const stripOuterParens = (input: string): string => {
        let s = input.trim();
        while (s.startsWith('(') && s.endsWith(')')) {
          let depth = 0;
          let wrapsAll = true;
          for (let i = 0; i < s.length; i++) {
            if (s[i] === '(') depth++;
            else if (s[i] === ')') depth--;
            if (depth === 0 && i < s.length - 1) {
              wrapsAll = false;
              break;
            }
          }
          if (!wrapsAll || depth !== 0) break;
          s = s.slice(1, -1).trim();
        }
        return s;
      };
      const evalCond = (raw: string): boolean => {
        const s = stripOuterParens(raw);
        let depth = 0;
        for (let i = 0; i < s.length - 1; i++) {
          if (s[i] === '(') depth++;
          else if (s[i] === ')') depth--;
          else if (depth === 0 && s.slice(i, i + 2) === '||') {
            return evalCond(s.slice(0, i)) || evalCond(s.slice(i + 2));
          }
        }
        depth = 0;
        for (let i = 0; i < s.length - 1; i++) {
          if (s[i] === '(') depth++;
          else if (s[i] === ')') depth--;
          else if (depth === 0 && s.slice(i, i + 2) === '&&') {
            return evalCond(s.slice(0, i)) && evalCond(s.slice(i + 2));
          }
        }
        const eqMatch = s.match(/^([a-z0-9_.]+)\s*==\s*'([^']*)'$/u);
        if (eqMatch) return vars[eqMatch[1]!] === eqMatch[2]!;
        throw new Error(`Unsupported condition clause: ${s}`);
      };
      const evalFormat = (raw: string): string => {
        const args = raw.split(',').map((a) => a.trim());
        const template = args[0]!.replace(/^'|'$/gu, '');
        return template.replace(/\{(\d+)\}/gu, (_, idx: string) => vars[args[Number(idx) + 1]!] ?? '');
      };
      return evalCond(condRaw!) ? evalFormat(whenTrueRaw!) : evalFormat(whenFalseRaw!);
    };

    const edgeTestJob = buildEdgeNode.jobs['test-edge']!;
    const installSmokeJob = installSmoke.jobs['install-smoke']!;
    const mobileSpeechJob = mobileMacJobs[0]!;

    for (const [label, job] of [
      ['build-edge-node.test-edge', edgeTestJob],
      ['install-smoke.install-smoke', installSmokeJob],
      ['mobile-speech.ios-simulator', mobileSpeechJob],
      ['build-pc-app.build-macos', pcAppMacJob],
    ] as const) {
      expect(job.concurrency?.['cancel-in-progress'], `${label} cancel-in-progress`).toBe(false);
    }

    for (const ref of ['refs/heads/dev', 'refs/heads/master']) {
      const sha1 = '11111111';
      const sha2 = '22222222';
      const edgeGroup = evalJobConcurrencyGroup(edgeTestJob.concurrency, {
        eventName: 'push', ref, sha: sha1, runId: 'r1', matrixOs: 'macos-self-hosted',
      });
      const smokeGroup = evalJobConcurrencyGroup(installSmokeJob.concurrency, {
        eventName: 'push', ref, sha: sha1, runId: 'r2', matrixOs: 'macos-self-hosted',
      });
      const speechGroup = evalJobConcurrencyGroup(mobileSpeechJob.concurrency, {
        eventName: 'push', ref, sha: sha1, runId: 'r3',
      });
      expect(edgeGroup).toBe(`macos-lane-edge-smoke-${ref}-${sha1}`);
      expect(smokeGroup).toBe(edgeGroup);
      expect(speechGroup).toBe(`macos-lane-app-speech-${ref}-${sha1}`);
      expect(edgeGroup).not.toBe(speechGroup);

      // build-pc-app serializes macOS builds per head_branch on workflow_run after CI completes
      const headBranch = ref.replace('refs/heads/', '');
      const pcAppWorkflowRunGroup = evalJobConcurrencyGroup(pcAppMacJob.concurrency, {
        eventName: 'workflow_run', ref, sha: sha1, runId: 'r4', headBranch, headSha: sha1,
      });
      expect(pcAppWorkflowRunGroup).toBe(`build-pc-app-macos-${headBranch}`);

      // Different commits isolate cleanly, and non-macOS matrix legs stay independent.
      expect(evalJobConcurrencyGroup(edgeTestJob.concurrency, {
        eventName: 'push', ref, sha: sha2, runId: 'r5', matrixOs: 'macos-self-hosted',
      })).not.toBe(edgeGroup);
      expect(evalJobConcurrencyGroup(edgeTestJob.concurrency, {
        eventName: 'push', ref, sha: sha1, runId: 'r1', matrixOs: 'ubuntu-latest',
      })).not.toBe(edgeGroup);
      expect(evalJobConcurrencyGroup(installSmokeJob.concurrency, {
        eventName: 'push', ref, sha: sha1, runId: 'r2', matrixOs: 'windows-latest',
      })).not.toBe(smokeGroup);
    }

    // PR, main push, tags, and workflow_dispatch keep distinct per-run groups.
    expect(evalJobConcurrencyGroup(edgeTestJob.concurrency, {
      eventName: 'pull_request', ref: 'refs/pull/42/merge', sha: '11111111', runId: 'r10', matrixOs: 'macos-self-hosted',
    })).toBe('build-edge-node-test-r10-macos-self-hosted');
    expect(evalJobConcurrencyGroup(mobileSpeechJob.concurrency, {
      eventName: 'pull_request', ref: 'refs/pull/42/merge', sha: '11111111', runId: 'r11',
    })).toBe('mobile-speech-job-r11');
    expect(evalJobConcurrencyGroup(pcAppMacJob.concurrency, {
      eventName: 'push', ref: 'refs/tags/pc-app-v1.0.0', sha: '11111111', runId: 'r12',
    })).toBe('build-pc-app-macos-r12');
    expect(evalJobConcurrencyGroup(installSmokeJob.concurrency, {
      eventName: 'workflow_dispatch', ref: 'refs/heads/dev', sha: '11111111', runId: 'r13', matrixOs: 'macos-self-hosted',
    })).toBe('install-smoke-job-r13-macos-self-hosted');

    const cneMatrixMatch = releaseVersionScript.match(/CONTROLLED_NODE_MATRIX='([^']+)'/u);
    const cneMatrixParsed = JSON.parse(cneMatrixMatch?.[1] ?? '[]') as Array<{ key: string; runner: string | string[]; artifact: string }>;
    const cneMacRunner = cneMatrixParsed.find((e) => e.key === 'macos')?.runner;
    expect(cneMacRunner).toEqual(selfHostedM3MacRunner);

    type OverlapDrop = Partial<Record<'edgeTest' | 'installSmoke' | 'mobileSpeech' | 'buildPcApp', boolean>>;
    const countWorstCaseConcurrentMacosRunners = (
      wave: 'wave1' | 'wave2',
      trigger: { eventName: 'push'; branch: 'dev' | 'master' | 'main' } | { eventName: 'pull_request' },
      dropConcurrency: OverlapDrop = {},
    ) => {
      const ref = trigger.eventName === 'push' ? `refs/heads/${trigger.branch}` : 'refs/pull/42/merge';
      const matchesTrigger = (wfOn?: { push?: { branches?: string[] }; pull_request?: unknown }) => (
        trigger.eventName === 'push'
          ? Boolean(wfOn?.push?.branches?.includes(trigger.branch))
          : Boolean(wfOn?.pull_request)
      );

      let ciCount = 0;
      if (wave === 'wave1') {
        ciCount = (isArm64MacRunner(macUnit['runs-on']) ? macUnitMaxParallel : 0) + (isArm64MacRunner(macRdTests['runs-on']) ? 1 : 0);
      } else if (trigger.eventName === 'push') {
        ciCount =
          (waitsForMacUnit(cneJob) && isArm64MacRunner(cneMacRunner) ? 1 : 0) +
          (waitsForMacUnit(edgeExecutablesJob) && isArm64MacRunner(edgeExecMac?.runner) ? 1 : 0);
      } else {
        ciCount = isRdEnabledForRef(ref) && waitsForMacUnit(rd) && isArm64MacRunner(rd['runs-on']) ? 1 : 0;
      }

      const sideJobs: Array<{ key: keyof OverlapDrop; active: boolean; concurrency?: JobConcurrency; matrixOs?: string }> = [
        {
          key: 'edgeTest',
          active: matchesTrigger(buildEdgeNode.on) && isArm64MacRunner(edgeTestMac?.runner),
          concurrency: dropConcurrency.edgeTest ? undefined : edgeTestJob.concurrency,
          matrixOs: edgeTestMac?.os,
        },
        {
          key: 'installSmoke',
          active: matchesTrigger(installSmoke.on) && Boolean(smokeMac),
          concurrency: dropConcurrency.installSmoke ? undefined : installSmokeJob.concurrency,
          matrixOs: smokeMac?.os,
        },
        {
          key: 'mobileSpeech',
          active: matchesTrigger(mobileSpeech.on) && isArm64MacRunner(mobileSpeechJob['runs-on']),
          concurrency: dropConcurrency.mobileSpeech ? undefined : mobileSpeechJob.concurrency,
        },
        {
          key: 'buildPcApp',
          active: matchesTrigger(buildPcApp.on) && isArm64MacRunner(pcAppMacJob['runs-on']),
          concurrency: dropConcurrency.buildPcApp ? undefined : pcAppMacJob.concurrency,
        },
      ];

      const activeGroups = new Set<string>();
      let ungroupedCount = 0;
      for (const [idx, job] of sideJobs.entries()) {
        if (!job.active) continue;
        const group = evalJobConcurrencyGroup(job.concurrency, {
          eventName: trigger.eventName,
          ref,
          sha: 'deadbeef',
          runId: `run-${idx}`,
          matrixOs: job.matrixOs,
        });
        if (group) activeGroups.add(group);
        else ungroupedCount += 1;
      }
      return ciCount + activeGroups.size + ungroupedCount;
    };

    // Wave-isolated peak simultaneous macOS runners across push/PR workflows (ci + edge + install-smoke + mobile-speech; build-pc-app runs serially after CI via workflow_run):
    expect(countWorstCaseConcurrentMacosRunners('wave1', { eventName: 'push', branch: 'dev' })).toBe(5);
    expect(countWorstCaseConcurrentMacosRunners('wave2', { eventName: 'push', branch: 'dev' })).toBe(4);
    expect(countWorstCaseConcurrentMacosRunners('wave1', { eventName: 'push', branch: 'master' })).toBe(5);
    expect(countWorstCaseConcurrentMacosRunners('wave2', { eventName: 'push', branch: 'master' })).toBe(4);
    expect(countWorstCaseConcurrentMacosRunners('wave1', { eventName: 'push', branch: 'main' })).toBe(4);
    expect(countWorstCaseConcurrentMacosRunners('wave2', { eventName: 'push', branch: 'main' })).toBe(3);
    expect(countWorstCaseConcurrentMacosRunners('wave1', { eventName: 'pull_request' })).toBe(5);
    expect(countWorstCaseConcurrentMacosRunners('wave2', { eventName: 'pull_request' })).toBe(3);

    // Counterexamples: removing cross-workflow mutual exclusion from any single Lane A dev/master job exceeds the 5-runner cap.
    expect(countWorstCaseConcurrentMacosRunners('wave1', { eventName: 'push', branch: 'dev' }, { installSmoke: true })).toBe(6);
    expect(countWorstCaseConcurrentMacosRunners('wave1', { eventName: 'push', branch: 'dev' }, { edgeTest: true })).toBe(6);
    expect(buildPcApp.jobs['check-shell']?.if).toContain("github.event.workflow_run.conclusion == 'success'");

    const cneRestoreLlvm = cneJob.steps.find((s) => s.name === 'Restore the pinned Chromium LLVM Intel host toolchain');
    const cneInstallLlvm = cneJob.steps.find((s) => s.name === 'Install the pinned Chromium LLVM Intel host toolchain');
    expect(cneRestoreLlvm?.if).toBe("runner.os == 'macOS' && runner.arch == 'X64'");
    expect(cneInstallLlvm?.if).toBe("runner.os == 'macOS' && runner.arch == 'X64'");

    const buildNodeExe = parse(readFileSync('.github/workflows/build-node-exe.yml', 'utf8')) as {
      jobs: {
        build: {
          strategy: { matrix: { include: Array<{ os: string; runner: string | string[]; artifact: string }> } };
          steps: Array<{ name?: string; if?: string }>;
        };
      };
    };
    const macBuildEntry = buildNodeExe.jobs.build.strategy.matrix.include.find((entry) => entry.artifact === 'imcodes-node-macos');
    expect(typeof macBuildEntry?.os).toBe('string');
    expect(macBuildEntry?.os).toBe('macos-self-hosted');
    expect(macBuildEntry?.runner).toEqual(selfHostedM3MacRunner);
    const bneRestoreLlvm = buildNodeExe.jobs.build.steps.find((s) => s.name === 'Restore the pinned Chromium LLVM Intel host toolchain');
    const bneInstallLlvm = buildNodeExe.jobs.build.steps.find((s) => s.name === 'Install the pinned Chromium LLVM Intel host toolchain');
    expect(bneRestoreLlvm?.if).toBe("runner.os == 'macOS' && runner.arch == 'X64'");
    expect(bneInstallLlvm?.if).toBe("runner.os == 'macOS' && runner.arch == 'X64'");
  });

  it('parallelizes macOS dual-arch daemon-runtime and .pkg notarization safely with shared build once and sequential sign-pkg', () => {
    const jobs = ci().jobs;
    const cneSteps = jobs['controlled-node-executables']!.steps;
    const posixRuntimeRun = cneSteps.find((s) => s.name === 'Build, verify and smoke-test POSIX daemon-runtime bundle')?.run ?? '';
    expect(posixRuntimeRun).toContain('npm run build');
    expect(posixRuntimeRun).toContain('--skip-build');
    expect(posixRuntimeRun.indexOf('npm run build')).toBeLessThan(posixRuntimeRun.indexOf('--skip-build'));
    expect(posixRuntimeRun).toContain('pids+=("$!")');
    expect(posixRuntimeRun).toContain('wait "$pid"');

    const macPkgRun = cneSteps.find((s) => (s.name ?? '').includes('macOS .pkg installer'))?.run ?? '';
    expect(macPkgRun).toContain('build_pids+=("$!")');
    expect(macPkgRun).toContain('smoke_pids+=("$!")');
    expect(macPkgRun).toContain('notary_pids+=("$!")');
    expect(macPkgRun.indexOf('sign-pkg "$PKG"')).toBeLessThan(macPkgRun.indexOf('notarize "$PKG"'));
  });

  it('computes dev-only path gating flags fail-open in release_version, gates downstream jobs safely, and parallelizes R2/GH release with consolidated Docker smoke', async () => {
    const workflow = ci();
    const jobs = workflow.jobs;
    const versionStep = jobs.release_version!.steps.find((s) => (s as { id?: string }).id === 'version');
    expect(versionStep?.run).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'imcodes-ci-path-gate-'));
    let remoteCtrlHash = '';
    const server = createServer((req, res) => {
      if (req.url === '/ctrl/meta.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          schemaVersion: 1,
          inputHash: remoteCtrlHash,
          version: '2026.12.1-dev.1',
          sourceCommit: 'b'.repeat(40),
          bundleFilename: 'controlled-node-image-bundle.tar.gz',
          bundleSha256: 'c'.repeat(64),
          bundleSizeBytes: 12345,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
    const addr = server.address();
    const baseUrl = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';

    try {
      const repo = join(dir, 'repo');
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'shared'), { recursive: true });
      mkdirSync(join(repo, 'web', 'src'), { recursive: true });
      mkdirSync(join(repo, 'web', 'test'), { recursive: true });
      mkdirSync(join(repo, 'server', 'src'), { recursive: true });
      mkdirSync(join(repo, 'apps', 'pc-app', 'src'), { recursive: true });
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
      copyFileSync(join(REPO_ROOT, 'scripts', 'controlled-node-inputs-hash.mjs'), join(repo, 'scripts', 'controlled-node-inputs-hash.mjs'));
      copyFileSync(join(REPO_ROOT, 'scripts', 'android-inputs-hash.mjs'), join(repo, 'scripts', 'android-inputs-hash.mjs'));

      const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
      writeFileSync(join(repo, 'shared', 's.ts'), 'export const s = 1;\n');
      writeFileSync(join(repo, 'web', 'src', 'app.tsx'), 'export const w = 1;\n');
      writeFileSync(join(repo, 'web', 'test', 'app.test.ts'), 'export const wt = 1;\n');
      writeFileSync(join(repo, 'server', 'src', 'index.ts'), 'export const sv = 1;\n');
      writeFileSync(join(repo, 'apps', 'pc-app', 'src', 'main.ts'), 'export const pc = 1;\n');
      writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
      git(['add', '.']);
      git(['commit', '-m', 'base']);
      const baseSha = git(['rev-parse', 'HEAD']);
      const { computeControlledNodeInputsHash } = await import('../scripts/controlled-node-inputs-hash.mjs');
      remoteCtrlHash = computeControlledNodeInputsHash({ repoRoot: repo });

      const evalOutputs = async (params: { ref: string; eventName: string; before: string; sha: string }) => {
        const out = join(dir, `out-${Math.random().toString(36).slice(2)}.txt`);
        writeFileSync(out, '');
        await execFile('bash', ['--noprofile', '--norc', '-c', versionStep!.run!], {
          cwd: repo,
          env: {
            ...process.env,
            GITHUB_ACTIONS: '',
            GITHUB_REF: params.ref,
            GITHUB_EVENT_NAME: params.eventName,
            GITHUB_EVENT_BEFORE: params.before,
            GITHUB_SHA: params.sha,
            GITHUB_RUN_NUMBER: '42',
            GITHUB_OUTPUT: out,
            CONTROLLED_NODE_COMPARE_URL_OVERRIDE: `${baseUrl}/ctrl/meta.json`,
            ANDROID_COMPARE_URL_OVERRIDE: `${baseUrl}/missing-android.json`,
          },
        });
        const outputs: Record<string, string> = {};
        for (const line of readFileSync(out, 'utf8').trim().split('\n')) {
          const eq = line.indexOf('=');
          if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
        }
        return outputs;
      };

      const ALL_RUN_KEYS = [
        'run_macos_tests',
        'run_windows_tests',
        'run_windows_ui_tests',
        'run_edge_tests',
        'run_web_tests',
        'run_web_perf',
        'run_server_tests',
        'run_e2e_tests',
        'run_preview_smoke',
        'run_embedding_tests',
        'run_docker',
        'run_npm_publish',
      ] as const;

      // 1. web/src/-only dev push skips OS/Edge/Server/Preview/Embedding/npm publish while running Web/Perf/E2E/Docker.
      writeFileSync(join(repo, 'web', 'src', 'app.tsx'), 'export const w = 2;\n');
      git(['add', '.']);
      git(['commit', '-m', 'web src change']);
      const webSrcSha = git(['rev-parse', 'HEAD']);
      const webSrcRes = await evalOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: baseSha, sha: webSrcSha });
      expect(webSrcRes.run_web_tests).toBe('true');
      expect(webSrcRes.run_web_perf).toBe('true');
      expect(webSrcRes.run_e2e_tests).toBe('true');
      expect(webSrcRes.run_docker).toBe('true');
      expect(webSrcRes.run_macos_tests).toBe('false');
      expect(webSrcRes.run_windows_tests).toBe('false');
      expect(webSrcRes.run_windows_ui_tests).toBe('false');
      expect(webSrcRes.run_edge_tests).toBe('false');
      expect(webSrcRes.run_server_tests).toBe('false');
      expect(webSrcRes.run_preview_smoke).toBe('false');
      expect(webSrcRes.run_embedding_tests).toBe('false');
      expect(webSrcRes.run_npm_publish).toBe('false');

      // 2. apps/pc-app/-only dev push skips all optional heavy suites and Docker/npm publish.
      writeFileSync(join(repo, 'apps', 'pc-app', 'src', 'main.ts'), 'export const pc = 2;\n');
      git(['add', '.']);
      git(['commit', '-m', 'pc-app only']);
      const pcAppSha = git(['rev-parse', 'HEAD']);
      const pcAppRes = await evalOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: webSrcSha, sha: pcAppSha });
      for (const k of ALL_RUN_KEYS) {
        expect(pcAppRes[k], `pc-app-only should set ${k}=false`).toBe('false');
      }

      // 3. server/-only dev push runs Server + E2E + Docker while skipping OS/Edge/Web/Perf/npm publish.
      writeFileSync(join(repo, 'server', 'src', 'index.ts'), 'export const sv = 2;\n');
      git(['add', '.']);
      git(['commit', '-m', 'server only']);
      const serverSha = git(['rev-parse', 'HEAD']);
      const serverRes = await evalOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: pcAppSha, sha: serverSha });
      expect(serverRes.run_server_tests).toBe('true');
      expect(serverRes.run_e2e_tests).toBe('true');
      expect(serverRes.run_docker).toBe('true');
      expect(serverRes.run_macos_tests).toBe('false');
      expect(serverRes.run_windows_tests).toBe('false');
      expect(serverRes.run_windows_ui_tests).toBe('false');
      expect(serverRes.run_edge_tests).toBe('false');
      expect(serverRes.run_web_tests).toBe('false');
      expect(serverRes.run_web_perf).toBe('false');
      expect(serverRes.run_preview_smoke).toBe('false');
      expect(serverRes.run_embedding_tests).toBe('false');
      expect(serverRes.run_npm_publish).toBe('false');

      // 4. Fail-open on unreachable before SHA, zero before SHA, master push, workflow_dispatch, and pull_request.
      for (const scenario of [
        { ref: 'refs/heads/dev', eventName: 'push', before: 'd'.repeat(40), sha: serverSha },
        { ref: 'refs/heads/dev', eventName: 'push', before: '0'.repeat(40), sha: serverSha },
        { ref: 'refs/heads/master', eventName: 'push', before: pcAppSha, sha: serverSha },
        { ref: 'refs/heads/main', eventName: 'push', before: pcAppSha, sha: serverSha },
        { ref: 'refs/heads/dev', eventName: 'workflow_dispatch', before: pcAppSha, sha: serverSha },
        { ref: 'refs/pull/42/merge', eventName: 'pull_request', before: pcAppSha, sha: serverSha },
      ]) {
        const res = await evalOutputs(scenario);
        for (const k of ALL_RUN_KEYS) {
          expect(res[k], `${scenario.eventName}@${scenario.ref} (${scenario.before.slice(0, 6)}) must fail-open ${k}=true`).toBe('true');
        }
      }

      // 5. shared/ change and ci.yml change conservatively enable all affected suites.
      writeFileSync(join(repo, 'shared', 's.ts'), 'export const s = 2;\n');
      git(['add', '.']);
      git(['commit', '-m', 'shared change']);
      const sharedSha = git(['rev-parse', 'HEAD']);
      const sharedRes = await evalOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: serverSha, sha: sharedSha });
      for (const k of ['run_macos_tests', 'run_windows_tests', 'run_windows_ui_tests', 'run_edge_tests', 'run_web_tests', 'run_web_perf', 'run_server_tests', 'run_e2e_tests', 'run_preview_smoke', 'run_docker', 'run_npm_publish'] as const) {
        expect(sharedRes[k], `shared change should enable ${k}`).toBe('true');
      }

      writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), 'name: CI updated\n');
      git(['add', '.']);
      git(['commit', '-m', 'ci.yml change']);
      const ciSha = git(['rev-parse', 'HEAD']);
      const ciRes = await evalOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: sharedSha, sha: ciSha });
      for (const k of ALL_RUN_KEYS) {
        expect(ciRes[k], `ci.yml change must enable ${k}`).toBe('true');
      }

      // 6. Non-ASCII path inside web/src/ must not get C-quoted away by git diff --name-only.
      writeFileSync(join(repo, 'web', 'src', '中文组件.tsx'), 'export const zh = 1;\n');
      git(['add', '.']);
      git(['commit', '-m', 'non-ascii web path']);
      const nonAsciiSha = git(['rev-parse', 'HEAD']);
      const nonAsciiRes = await evalOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: ciSha, sha: nonAsciiSha });
      expect(nonAsciiRes.run_web_tests).toBe('true');
      expect(nonAsciiRes.run_web_perf).toBe('true');
      expect(nonAsciiRes.run_e2e_tests).toBe('true');
      expect(nonAsciiRes.run_docker).toBe('true');
      expect(nonAsciiRes.run_server_tests).toBe('false');
      expect(nonAsciiRes.run_macos_tests).toBe('false');

      // 7. Cross-prefix git mv rename from server/src/ to apps/pc-app/src/ must still trigger server + E2E + docker via --no-renames -z.
      writeFileSync(join(repo, 'server', 'src', 'legacy.ts'), 'export const legacy = 1;\n');
      git(['add', '.']);
      git(['commit', '-m', 'add server file before rename']);
      const preRenameSha = git(['rev-parse', 'HEAD']);
      git(['mv', 'server/src/legacy.ts', 'apps/pc-app/src/legacy.ts']);
      git(['commit', '-m', 'cross-prefix rename server to pc-app']);
      const postRenameSha = git(['rev-parse', 'HEAD']);
      const renameRes = await evalOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: preRenameSha, sha: postRenameSha });
      expect(renameRes.run_server_tests).toBe('true');
      expect(renameRes.run_e2e_tests).toBe('true');
      expect(renameRes.run_docker).toBe('true');
      expect(renameRes.run_macos_tests).toBe('false');
      expect(renameRes.run_web_tests).toBe('false');
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      rmSync(dir, { recursive: true, force: true });
    }

    // 6. Verify skipped-safe fail-closed job if: conditions, parallel publish job, caches, and Docker consolidations.
    const evalSkippedGate = (runFlag: 'true' | 'false', depResult: 'success' | 'skipped' | 'failure' | 'cancelled') =>
      depResult === 'success' || (runFlag === 'false' && depResult === 'skipped');
    expect(evalSkippedGate('false', 'skipped')).toBe(true);
    expect(evalSkippedGate('true', 'skipped')).toBe(false);
    expect(evalSkippedGate('false', 'failure')).toBe(false);
    expect(evalSkippedGate('false', 'cancelled')).toBe(false);

    for (const gatedJob of ['controlled-node-executables', 'controlled-node-edge-executables', 'publish-controlled-node-artifacts', 'docker', 'publish'] as const) {
      const expr = jobs[gatedJob]!.if ?? '';
      expect(expr).toContain('!cancelled()');
      expect(expr).toContain("(needs.macos-unit-tests.result == 'success' || (needs.release_version.outputs.run_macos_tests == 'false' && needs.macos-unit-tests.result == 'skipped'))");
      expect(expr).toContain("(needs.macos-remote-desktop-tests.result == 'success' || (needs.release_version.outputs.run_macos_tests == 'false' && needs.macos-remote-desktop-tests.result == 'skipped'))");
      expect(expr).not.toContain('always()');
    }

    const androidIf = jobs['android-release']!.if ?? '';
    expect(androidIf).toContain('!cancelled()');
    expect(androidIf).toContain("(needs.web-tests-unit.result == 'success' || (needs.release_version.outputs.run_web_tests == 'false' && needs.web-tests-unit.result == 'skipped'))");
    expect(androidIf).toContain("(needs.server-tests.result == 'success' || (needs.release_version.outputs.run_server_tests == 'false' && needs.server-tests.result == 'skipped'))");

    const pubArt = jobs['publish-controlled-node-artifacts']!;
    expect(pubArt.needs).not.toContain('docker');
    expect([...(Array.isArray(pubArt.needs) ? pubArt.needs : [])].sort()).toEqual([
      'controlled-node-compat-executable',
      'controlled-node-edge-executables',
      'controlled-node-executables',
      'e2e-tests',
      'edge-node-tests',
      'lint',
      'macos-remote-desktop-tests',
      'macos-unit-tests',
      'release_version',
      'secret-scan',
      'server-db-tests',
      'server-tests',
      'typecheck',
      'unit-tests',
      'web-chat-perf',
      'web-tests-components',
      'web-tests-unit',
      'windows-conpty-tests',
      'windows-unit-tests',
    ]);

    // Evaluate publish-controlled-node-artifacts.if across production and dev gate failure/cancel/skip combinations.
    const pubArtIf = pubArt.if ?? '';
    const evalPublishArtifactsIf = (ctx: {
      cancelled: boolean;
      ref: string;
      ctrlChanged: 'true' | 'false';
      runFlags?: Partial<Record<'macos' | 'windows' | 'web' | 'perf' | 'server' | 'e2e' | 'edge', 'true' | 'false'>>;
      results?: Record<string, 'success' | 'failure' | 'skipped' | 'cancelled'>;
    }) => {
      if (ctx.cancelled) return false;
      if (!['refs/heads/master', 'refs/heads/main', 'refs/heads/dev'].includes(ctx.ref)) return false;
      if (ctx.ctrlChanged !== 'true') return false;
      const r = (job: string) => ctx.results?.[job] ?? 'success';
      for (const req of [
        'lint',
        'typecheck',
        'secret-scan',
        'unit-tests',
        'release_version',
        'controlled-node-executables',
        'controlled-node-compat-executable',
        'controlled-node-edge-executables',
      ]) {
        if (r(req) !== 'success') return false;
      }
      const gated: Array<[string, 'macos' | 'windows' | 'web' | 'perf' | 'server' | 'e2e' | 'edge']> = [
        ['macos-unit-tests', 'macos'],
        ['macos-remote-desktop-tests', 'macos'],
        ['windows-unit-tests', 'windows'],
        ['windows-conpty-tests', 'windows'],
        ['web-tests-unit', 'web'],
        ['web-tests-components', 'web'],
        ['web-chat-perf', 'perf'],
        ['server-tests', 'server'],
        ['server-db-tests', 'server'],
        ['e2e-tests', 'e2e'],
        ['edge-node-tests', 'edge'],
      ];
      for (const [job, flagKey] of gated) {
        const flagVal = ctx.runFlags?.[flagKey] ?? 'true';
        const res = r(job);
        if (!(res === 'success' || (flagVal === 'false' && res === 'skipped'))) return false;
      }
      return true;
    };
    for (const req of ['lint', 'typecheck', 'secret-scan', 'unit-tests', 'release_version', 'controlled-node-executables', 'controlled-node-compat-executable', 'controlled-node-edge-executables']) {
      expect(pubArtIf).toContain(`needs.${req}.result == 'success'`);
    }
    expect(evalPublishArtifactsIf({ cancelled: false, ref: 'refs/heads/master', ctrlChanged: 'true' })).toBe(true);
    expect(evalPublishArtifactsIf({ cancelled: true, ref: 'refs/heads/master', ctrlChanged: 'true' })).toBe(false);
    expect(evalPublishArtifactsIf({ cancelled: false, ref: 'refs/heads/master', ctrlChanged: 'true', results: { 'windows-unit-tests': 'failure' } })).toBe(false);
    expect(evalPublishArtifactsIf({ cancelled: false, ref: 'refs/heads/master', ctrlChanged: 'true', results: { 'server-db-tests': 'cancelled' } })).toBe(false);
    expect(evalPublishArtifactsIf({ cancelled: false, ref: 'refs/heads/dev', ctrlChanged: 'true', runFlags: { web: 'false', server: 'false' }, results: { 'web-tests-unit': 'skipped', 'server-tests': 'skipped' } })).toBe(true);
    expect(evalPublishArtifactsIf({ cancelled: false, ref: 'refs/heads/dev', ctrlChanged: 'true', runFlags: { server: 'false' }, results: { 'server-tests': 'failure' } })).toBe(false);

    const cneSteps = jobs['controlled-node-executables']!.steps;
    const compatSteps = jobs['controlled-node-compat-executable']!.steps;
    expect(cneSteps.some((s) => s.uses === 'actions/cache@v4' && String(s.with?.path ?? '').includes('imcodes-node-exe-cache'))).toBe(true);
    expect(cneSteps.some((s) => (s.run ?? '').includes('NODE_EXE_CACHE='))).toBe(true);
    expect(compatSteps.some((s) => s.uses === 'actions/cache@v4' && String(s.with?.path ?? '').includes('imcodes-node-exe-cache'))).toBe(true);
    expect(compatSteps.some((s) => (s.run ?? '').includes('NODE_EXE_CACHE='))).toBe(true);
    expect(cneSteps.some((s) => s.uses === 'actions/cache@v4' && String(s.with?.path ?? '').includes('ocu-legacy'))).toBe(true);

    const dockerSmokeRun = jobs.docker!.steps.find((s) => s.name === 'Container startup smoke test')?.run ?? '';
    const dockerRunCount = (dockerSmokeRun.match(/docker run --rm\b/gu) ?? []).length;
    expect(dockerRunCount).toBeGreaterThanOrEqual(1);
    expect(dockerRunCount).toBeLessThanOrEqual(2);

    const dockerPushRun = jobs.docker!.steps.find((s) => s.name === 'Push verified image')?.run ?? '';
    expect(dockerPushRun).toContain('docker buildx imagetools create -t "$tag" "${IMAGE}@${digest}"');
    expect(dockerPushRun).toContain('docker push "$tag"');
  });

  it('computes release_version.outputs.android_changed fail-open while skipping android-release on unrelated dev pushes', async () => {
    const versionStep = ci().jobs.release_version!.steps.find((s) => (s as { id?: string }).id === 'version');
    expect(versionStep?.run).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'imcodes-ci-android-gate-'));
    let remoteAndroidHash = '';
    const server = createServer((req, res) => {
      if (req.url === '/android/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-v1.0.0',
          version: '1.0.0',
          inputHash: remoteAndroidHash,
        }));
        return;
      }
      if (req.url === '/android/invalid.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ schemaVersion: 1, tag: 'android-v1.0.0' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
    const addr = server.address();
    const baseUrl = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';

    // Bind and immediately close an ephemeral socket to obtain a fast-failing unreachable URL.
    const deadServer = createServer();
    await new Promise<void>((resolvePromise) => deadServer.listen(0, '127.0.0.1', () => resolvePromise()));
    const deadAddr = deadServer.address();
    const deadPort = typeof deadAddr === 'object' && deadAddr ? deadAddr.port : 1;
    await new Promise<void>((resolvePromise) => deadServer.close(() => resolvePromise()));
    const unreachableUrl = `http://127.0.0.1:${deadPort}/android/latest.json`;

    try {
      const repo = join(dir, 'repo');
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'web', 'android'), { recursive: true });
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      copyFileSync(join(REPO_ROOT, 'scripts', 'controlled-node-inputs-hash.mjs'), join(repo, 'scripts', 'controlled-node-inputs-hash.mjs'));
      copyFileSync(join(REPO_ROOT, 'scripts', 'android-inputs-hash.mjs'), join(repo, 'scripts', 'android-inputs-hash.mjs'));

      const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
      writeFileSync(join(repo, 'web', 'android', 'marker.txt'), 'base\n');
      git(['add', '.']);
      git(['commit', '-m', 'base']);
      const baseSha = git(['rev-parse', 'HEAD']);
      const baseAndroidHash = computeAndroidInputsHash({ repoRoot: repo });

      // Commit 2: change only src/ (does not affect Android inputs hash)
      writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
      git(['add', '.']);
      git(['commit', '-m', 'daemon only']);
      const daemonSha = git(['rev-parse', 'HEAD']);
      const daemonAndroidHash = computeAndroidInputsHash({ repoRoot: repo });
      expect(daemonAndroidHash).toBe(baseAndroidHash);

      const evalVersionOutputs = async (params: {
        ref: string;
        eventName: string;
        before: string;
        sha: string;
        androidCompareUrl?: string;
      }) => {
        const out = join(dir, `out-${Math.random().toString(36).slice(2)}.txt`);
        writeFileSync(out, '');
        await execFile('bash', ['--noprofile', '--norc', '-c', versionStep!.run!], {
          cwd: repo,
          env: {
            ...process.env,
            GITHUB_ACTIONS: '',
            GITHUB_REF: params.ref,
            GITHUB_EVENT_NAME: params.eventName,
            GITHUB_EVENT_BEFORE: params.before,
            GITHUB_SHA: params.sha,
            GITHUB_RUN_NUMBER: '10',
            GITHUB_OUTPUT: out,
            CONTROLLED_NODE_COMPARE_URL_OVERRIDE: '',
            ANDROID_COMPARE_URL_OVERRIDE: params.androidCompareUrl ?? '',
          },
        });
        const outputs: Record<string, string> = {};
        for (const line of readFileSync(out, 'utf8').trim().split('\n')) {
          const eq = line.indexOf('=');
          if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
        }
        return outputs;
      };

      remoteAndroidHash = baseAndroidHash;
      // Unchanged Android hash on dev (including after src/-only change) skips Android release
      const devDaemon = await evalVersionOutputs({
        ref: 'refs/heads/dev',
        eventName: 'push',
        before: baseSha,
        sha: daemonSha,
        androidCompareUrl: `${baseUrl}/android/latest.json`,
      });
      expect(devDaemon.android_changed).toBe('false');
      expect(devDaemon.android_input_hash).toBe(daemonAndroidHash);

      // Matching hash on master also skips Android release
      const masterUnchanged = await evalVersionOutputs({
        ref: 'refs/heads/master',
        eventName: 'push',
        before: baseSha,
        sha: daemonSha,
        androidCompareUrl: `${baseUrl}/android/latest.json`,
      });
      expect(masterUnchanged.android_changed).toBe('false');

      // Fail-open when compare metadata is empty, 404, invalid, or unreachable
      expect((await evalVersionOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: baseSha, sha: daemonSha })).android_changed).toBe('true');
      expect((await evalVersionOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: baseSha, sha: daemonSha, androidCompareUrl: `${baseUrl}/missing.json` })).android_changed).toBe('true');
      expect((await evalVersionOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: baseSha, sha: daemonSha, androidCompareUrl: `${baseUrl}/android/invalid.json` })).android_changed).toBe('true');
      expect((await evalVersionOutputs({ ref: 'refs/heads/dev', eventName: 'push', before: baseSha, sha: daemonSha, androidCompareUrl: unreachableUrl })).android_changed).toBe('true');

      // Force true on workflow_dispatch and non-dev/master refs even when hashes match
      expect((await evalVersionOutputs({
        ref: 'refs/heads/dev',
        eventName: 'workflow_dispatch',
        before: baseSha,
        sha: daemonSha,
        androidCompareUrl: `${baseUrl}/android/latest.json`,
      })).android_changed).toBe('true');
      expect((await evalVersionOutputs({
        ref: 'refs/heads/feature/android-gate',
        eventName: 'push',
        before: baseSha,
        sha: daemonSha,
        androidCompareUrl: `${baseUrl}/android/latest.json`,
      })).android_changed).toBe('true');

      // Commit 3: change web/android/ -> local hash changes and flips android_changed to true
      writeFileSync(join(repo, 'web', 'android', 'marker.txt'), 'change\n');
      git(['add', '.']);
      git(['commit', '-m', 'android change']);
      const androidSha = git(['rev-parse', 'HEAD']);
      const androidShaHash = computeAndroidInputsHash({ repoRoot: repo });
      expect(androidShaHash).not.toBe(baseAndroidHash);

      const devAndroid = await evalVersionOutputs({
        ref: 'refs/heads/dev',
        eventName: 'push',
        before: daemonSha,
        sha: androidSha,
        androidCompareUrl: `${baseUrl}/android/latest.json`,
      });
      expect(devAndroid.android_changed).toBe('true');
      expect(devAndroid.android_input_hash).toBe(androidShaHash);
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('resolves Install tmux from PATH, bundled cache hit, or bundled build fallback cleanly', async () => {
    const tmuxStep = ci().jobs['macos-unit-tests']!.steps.find((s) => s.name === 'Install tmux')!;
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-bundled-tmux-step-'));
    try {
      const repoDir = join(dir, 'repo');
      const scriptsDir = join(repoDir, 'scripts');
      const runnerTemp = join(dir, 'runner-temp');
      const emptyBin = join(dir, 'empty-bin');
      const pathTmuxBin = join(dir, 'path-tmux-bin');
      const githubPath = join(dir, 'github-path');
      const buildInvoked = join(dir, 'build-invoked');
      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      mkdirSync(emptyBin, { recursive: true });
      mkdirSync(pathTmuxBin, { recursive: true });

      const script = tmuxStep.run!.replaceAll('${{ runner.temp }}', runnerTemp);
      writeFileSync(join(scriptsDir, 'build-macos-bundled-tmux.mjs'), [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const args = process.argv.slice(2);',
        'const outIdx = args.indexOf("--out-dir");',
        'const outDir = args[outIdx + 1];',
        `writeFileSync(${JSON.stringify(buildInvoked)}, JSON.stringify(args));`,
        'mkdirSync(join(outDir, "bin"), { recursive: true });',
        'writeFileSync(join(outDir, "bin", "tmux"), "#!/bin/bash\\necho \\"tmux 3.5a (built)\\"\\n", { mode: 0o755 });',
      ].join('\n'));

      const nodeDir = dirname(process.execPath);

      // 1. Cache miss: builds via scripts/build-macos-bundled-tmux.mjs and adds bin to GITHUB_PATH.
      writeFileSync(githubPath, '');
      const missRes = await execFile('/bin/bash', ['-e', '-c', script], {
        cwd: repoDir,
        env: { PATH: `${emptyBin}:${nodeDir}`, GITHUB_PATH: githubPath },
      });
      expect(missRes.stdout).toContain('tmux 3.5a (built)');
      expect(JSON.parse(readFileSync(buildInvoked, 'utf8'))).toEqual([
        '--out-dir',
        join(runnerTemp, 'imcodes-tmux'),
        '--src-cache',
        join(runnerTemp, 'imcodes-tmux-src'),
      ]);
      expect(readFileSync(githubPath, 'utf8').trim()).toBe(join(runnerTemp, 'imcodes-tmux', 'bin'));

      // 2. Cache hit: executable cached bin/tmux skips build script and still exports GITHUB_PATH.
      rmSync(buildInvoked, { force: true });
      writeFileSync(join(runnerTemp, 'imcodes-tmux', 'bin', 'tmux'), '#!/bin/bash\necho "tmux 3.5a (cached)"\n', { mode: 0o755 });
      writeFileSync(githubPath, '');
      const hitRes = await execFile('/bin/bash', ['-e', '-c', script], {
        cwd: repoDir,
        env: { PATH: `${emptyBin}:${nodeDir}`, GITHUB_PATH: githubPath },
      });
      expect(hitRes.stdout).toContain('tmux 3.5a (cached)');
      expect(() => readFileSync(buildInvoked, 'utf8')).toThrow();
      expect(readFileSync(githubPath, 'utf8').trim()).toBe(join(runnerTemp, 'imcodes-tmux', 'bin'));

      // 3. System tmux already on PATH: exits immediately without building or mutating GITHUB_PATH.
      writeFileSync(join(pathTmuxBin, 'tmux'), '#!/bin/bash\necho "tmux 3.5a (system)"\n', { mode: 0o755 });
      writeFileSync(githubPath, '');
      const sysRes = await execFile('/bin/bash', ['-e', '-c', script], {
        cwd: repoDir,
        env: { PATH: `${pathTmuxBin}:${nodeDir}`, GITHUB_PATH: githubPath },
      });
      expect(sysRes.stdout).toContain('tmux 3.5a (system)');
      expect(readFileSync(githubPath, 'utf8')).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
