/**
 * A hung CI job holds the run's concurrency group until GitHub's 6 h limit, and
 * with it every newer push run on the branch (run 37664607739: the Web Chat
 * Timeline Perf Guard sat in `playwright install --with-deps` for hours while
 * the next run on dev never started a job and the Docker image could not be
 * built). Every job therefore ends itself, every step that waits on the
 * network is bounded, and none of that may be dropped by a later edit.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const run = promisify(execFile);
const WORKFLOW_DIR = '.github/workflows';
/** GitHub's own ceiling for a job; a limit at or above it bounds nothing. */
const GITHUB_MAX_JOB_MINUTES = 360;
/** The slack a job needs on top of a deliberate wait before it may be cut off. */
const WAIT_SLACK_MINUTES = 10;

type Step = { id?: string; if?: string; name?: string; uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, unknown>; 'timeout-minutes'?: unknown };
type Job = { 'timeout-minutes'?: unknown; env?: Record<string, unknown>; steps?: Step[]; needs?: string | string[] };
type Workflow = { jobs: Record<string, Job> };

function loadWorkflows(): Array<{ file: string; workflow: Workflow }> {
  return readdirSync(WORKFLOW_DIR)
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => ({ file, workflow: parse(readFileSync(join(WORKFLOW_DIR, file), 'utf8')) as Workflow }));
}

// GitHub validates job env before assigning a runner. Step env/run may use
// runner, but jobs.<id>.env may not (GitHub's context-availability table).
function jobsUsingRunnerInEnv(workflow: Workflow): string[] {
  return Object.entries(workflow.jobs)
    .filter(([, job]) => Object.values(job.env ?? {}).some((value) =>
      typeof value === 'string' && /\$\{\{[^}]*\brunner\s*(?:\.|\[)/.test(value)))
    .map(([name]) => name);
}

/** Jobs with no usable limit: missing, not a whole number, or not below GitHub's own 6 h ceiling. */
function jobsWithoutTimeout(workflow: Workflow): string[] {
  return Object.entries(workflow.jobs)
    .filter(([, job]) => {
      const limit = job['timeout-minutes'];
      return typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > GITHUB_MAX_JOB_MINUTES;
    })
    .map(([name]) => name);
}

/** A deliberate `--wait-seconds N` inside a job needs a limit that outlasts it. */
function jobsCutOffBeforeTheirWait(workflow: Workflow): string[] {
  return Object.entries(workflow.jobs)
    .filter(([, job]) => {
      const limit = typeof job['timeout-minutes'] === 'number' ? job['timeout-minutes'] : 0;
      return (job.steps ?? []).some((step) => {
        const seconds = /--wait-seconds\s+(\d+)/.exec(step.run ?? '')?.[1];
        return seconds !== undefined && limit < Math.ceil(Number(seconds) / 60) + WAIT_SLACK_MINUTES;
      });
    })
    .map(([name]) => name);
}

describe('every CI job ends itself', () => {
  it.each(loadWorkflows().map(({ file, workflow }) => [file, workflow] as const))(
    '%s: every job has a whole-number timeout-minutes below the 6 h default',
    (_file, workflow) => {
      expect(jobsWithoutTimeout(workflow)).toEqual([]);
    },
  );

  it('flags a job that would hold the concurrency group for the default 6 h (counterexample)', () => {
    const workflow: Workflow = { jobs: { fine: { 'timeout-minutes': 10 }, forgotten: {}, unbounded: { 'timeout-minutes': 360 + 1 }, expression: { 'timeout-minutes': '${{ 5 }}' } } };
    expect(jobsWithoutTimeout(workflow)).toEqual(['forgotten', 'unbounded', 'expression']);
  });

  it.each(loadWorkflows().map(({ file, workflow }) => [file, workflow] as const))(
    '%s: a job that waits on purpose is not cut off before the wait ends',
    (_file, workflow) => {
      expect(jobsCutOffBeforeTheirWait(workflow)).toEqual([]);
    },
  );

  it('flags a limit shorter than the deliberate wait it contains (counterexample)', () => {
    const workflow: Workflow = { jobs: { waits: { 'timeout-minutes': 30, steps: [{ run: 'node scripts/resolve-libwebrtc-sdk-release.mjs --wait-seconds 15000' }] } } };
    expect(jobsCutOffBeforeTheirWait(workflow)).toEqual(['waits']);
  });

  it('keeps macOS Remote Desktop (from SDK) bounded below the 6 h default with safe execution headroom', () => {
    const ci = parse(readFileSync(join(WORKFLOW_DIR, 'ci.yml'), 'utf8')) as Workflow;
    const macosRemoteDesktop = ci.jobs['macos-remote-desktop-components'];
    expect(macosRemoteDesktop).toBeDefined();
    expect(typeof macosRemoteDesktop!['timeout-minutes']).toBe('number');
    expect(macosRemoteDesktop!['timeout-minutes'] as number).toBeGreaterThanOrEqual(60);
    expect(macosRemoteDesktop!['timeout-minutes'] as number).toBeLessThan(GITHUB_MAX_JOB_MINUTES);
  });
});

describe('runner context is only used where a runner exists', () => {
  it.each(loadWorkflows().map(({ file, workflow }) => [file, workflow] as const))(
    '%s: job env does not reference runner context', (_file, workflow) => {
      expect(jobsUsingRunnerInEnv(workflow)).toEqual([]);
    },
  );

  it('rejects job env dot/index access without rejecting legal step env/run', () => {
    const workflow: Workflow = { jobs: {
      badDot: { env: { BROWSERS: '${{ runner.temp }}/browsers' } },
      badIndex: { env: { BROWSERS: "${{ runner['temp'] }}/browsers" } },
      step: { steps: [{ env: { BROWSERS: '${{ runner.temp }}/browsers' }, run: 'echo "$RUNNER_TEMP"' }] },
    } };
    expect(jobsUsingRunnerInEnv(workflow)).toEqual(['badDot', 'badIndex']);
  });
});

const CHROMIUM_SHELL_COLD_BYTES = 123_000_000;
const SLOW_CDN_BYTES_PER_SEC = 101_000;
const MIN_PREP_AND_TEST_HEADROOM_MINUTES = 15;

function retryBudgetMinutes(attempts: number, attemptSeconds: number): number {
  let sleepSeconds = 0;
  for (let i = 1; i < attempts; i += 1) sleepSeconds += i * 5;
  return Math.ceil((attempts * (attemptSeconds + 15) + sleepSeconds) / 60);
}

function playwrightBudgetViolations(jobName: string, job: Job): string[] {
  const issues: string[] = [];
  const steps = job.steps ?? [];
  const depsStep = steps.find((candidate) => /playwright install-deps/.test(candidate.run ?? ''));
  const browserStep = steps.find((candidate) => /playwright install(?!-deps)\b/.test(candidate.run ?? ''));
  if (!depsStep || !browserStep) {
    issues.push(`${jobName}: missing split install-deps / install steps`);
    return issues;
  }
  const depsMatch = /ci-retry\.sh\s+(\d+)\s+(\d+)\s+npx playwright install-deps chromium/.exec(depsStep.run ?? '');
  const browserMatch = /ci-retry\.sh\s+(\d+)\s+(\d+)\s+npx playwright install\s+--only-shell\s+chromium/.exec(browserStep.run ?? '');
  if (!depsMatch) issues.push(`${jobName}: install-deps must use ci-retry.sh`);
  if (!browserMatch) issues.push(`${jobName}: browser install must use ci-retry.sh with --only-shell chromium`);
  const depsStepLimit = typeof depsStep['timeout-minutes'] === 'number' ? depsStep['timeout-minutes'] : 0;
  const browserStepLimit = typeof browserStep['timeout-minutes'] === 'number' ? browserStep['timeout-minutes'] : 0;
  const jobLimit = typeof job['timeout-minutes'] === 'number' ? job['timeout-minutes'] : 0;
  if (depsMatch) {
    const needed = retryBudgetMinutes(Number(depsMatch[1]), Number(depsMatch[2]));
    if (depsStepLimit < needed) issues.push(`${jobName}: deps step timeout (${depsStepLimit}m) < retry budget (${needed}m)`);
  }
  if (browserMatch) {
    const attempts = Number(browserMatch[1]);
    const perAttemptSec = Number(browserMatch[2]);
    const minColdAttemptSec = Math.ceil(CHROMIUM_SHELL_COLD_BYTES / SLOW_CDN_BYTES_PER_SEC);
    if (perAttemptSec < minColdAttemptSec) {
      issues.push(`${jobName}: browser per-attempt timeout (${perAttemptSec}s) < 101kB/s cold-cache floor (${minColdAttemptSec}s)`);
    }
    const needed = retryBudgetMinutes(attempts, perAttemptSec);
    if (browserStepLimit < needed) issues.push(`${jobName}: browser step timeout (${browserStepLimit}m) < retry budget (${needed}m)`);
  }
  const requiredJobMinutes = depsStepLimit + browserStepLimit + MIN_PREP_AND_TEST_HEADROOM_MINUTES;
  if (jobLimit < requiredJobMinutes) {
    issues.push(`${jobName}: job timeout (${jobLimit}m) < deps (${depsStepLimit}m) + browser (${browserStepLimit}m) + headroom (${MIN_PREP_AND_TEST_HEADROOM_MINUTES}m)`);
  }
  if (jobLimit >= GITHUB_MAX_JOB_MINUTES) {
    issues.push(`${jobName}: job timeout (${jobLimit}m) must stay below 6h limit`);
  }
  return issues;
}

describe('steps that wait on the network are bounded', () => {
  const ci = () => parse(readFileSync(join(WORKFLOW_DIR, 'ci.yml'), 'utf8')) as Workflow;

  it('the browser install is bounded by apt timeouts, cold-cache CDN budget, retries, step limits, and outer job headroom', () => {
    const job = ci().jobs['web-chat-perf']!;
    const steps = job.steps ?? [];
    const cacheStep = steps.find((candidate) => candidate.uses === 'actions/cache@v4' && /ms-playwright/.test(String(candidate.with?.path ?? '')));
    const depsStep = steps.find((candidate) => /playwright install-deps/.test(candidate.run ?? ''));
    const browserStep = steps.find((candidate) => /playwright install(?!-deps)\b/.test(candidate.run ?? ''));
    expect(cacheStep, 'the perf job caches ~/.cache/ms-playwright').toBeDefined();
    expect(String(cacheStep!.with?.key ?? '')).toContain('playwright-chromium-shell-');
    expect(depsStep, 'the perf job installs Chromium system libraries').toBeDefined();
    expect(depsStep!.run).toContain('./scripts/ci-apt-hardening.sh');
    expect(browserStep, 'the perf job installs Chromium headless shell on cache miss').toBeDefined();
    expect(browserStep!.if).toContain("steps.playwright_cache.outputs.cache-hit != 'true'");
    expect(playwrightBudgetViolations('web-chat-perf', job)).toEqual([]);
  });

  it('flags cold-cache CDN timeouts and insufficient outer job headroom (counterexample)', () => {
    const tooShortAttemptAndJob: Job = {
      'timeout-minutes': 30,
      steps: [
        { 'timeout-minutes': 20, run: './scripts/ci-apt-hardening.sh\n../scripts/ci-retry.sh 3 300 npx playwright install-deps chromium' },
        { 'timeout-minutes': 20, run: '../scripts/ci-retry.sh 3 300 npx playwright install --only-shell chromium' },
      ],
    };
    const issues = playwrightBudgetViolations('counterexample', tooShortAttemptAndJob);
    expect(issues.some((issue) => issue.includes('cold-cache floor'))).toBe(true);
    expect(issues.some((issue) => issue.includes('job timeout (30m)'))).toBe(true);
  });

  it.each(loadWorkflows().map(({ file, workflow }) => [file, workflow] as const))(
    '%s: no run block calls apt-get before bounding apt\'s network waits',
    (_file, workflow) => {
      const offenders: string[] = [];
      for (const [name, job] of Object.entries(workflow.jobs)) {
        let hardened = false;
        for (const step of job.steps ?? []) {
          const script = step.run ?? '';
          const hardeningAt = script.indexOf('ci-apt-hardening.sh');
          const aptAt = script.search(/\bapt(-get)?\s+(install|update)\b/);
          if (hardeningAt >= 0) hardened = true;
          if (aptAt >= 0 && !hardened) offenders.push(`${name}: ${step.name ?? script.slice(0, 40)}`);
          if (aptAt >= 0 && hardeningAt > aptAt) offenders.push(`${name}: hardening comes after apt in ${step.name ?? ''}`);
        }
      }
      expect(offenders).toEqual([]);
    },
  );

  it('does not loosen the release gate: the Docker image still needs every job, including the perf guard', () => {
    const docker = ci().jobs.docker!;
    const needs = Array.isArray(docker.needs) ? docker.needs : [docker.needs];
    expect([...needs].sort()).toEqual([
      'controlled-node-compat-executable', 'controlled-node-edge-executables', 'controlled-node-executables', 'e2e-tests', 'edge-node-tests', 'lint', 'macos-remote-desktop-tests', 'macos-unit-tests', 'release_version', 'secret-scan',
      'server-db-tests', 'server-tests', 'typecheck', 'unit-tests', 'web-chat-perf', 'web-tests-components',
      'web-tests-unit', 'windows-conpty-tests', 'windows-unit-tests',
    ]);
  });
});

async function hasGnuTimeout(): Promise<boolean> {
  try { await run('timeout', ['--version']); return true; } catch { return false; }
}
const RUN_SCRIPTS = process.platform !== 'win32' && await hasGnuTimeout();

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'ci-shell-')); dirs.push(dir); return dir; };

describe.skipIf(!RUN_SCRIPTS)('ci-retry.sh', () => {
  const env = { ...process.env, CI_RETRY_SLEEP_SECONDS: '0' };

  it('kills an attempt that stalls and succeeds on the next one', async () => {
    const dir = scratch();
    const marker = join(dir, 'first-attempt-seen');
    const startedAt = Date.now();
    const result = await run('bash', ['scripts/ci-retry.sh', '3', '1', 'bash', '-c', `if [ ! -e "${marker}" ]; then : > "${marker}"; exec sleep 60; fi; echo recovered`], { env });
    expect(result.stdout).toContain('recovered');
    expect(result.stderr).toContain('attempt 1 timed out after 1s');
    expect(Date.now() - startedAt, 'the stalled attempt was cut at its limit, not waited out').toBeLessThan(20_000);
  });

  it('gives up after the last attempt with that attempt\'s exit code', async () => {
    const failure = await run('bash', ['scripts/ci-retry.sh', '2', '5', 'bash', '-c', 'exit 7'], { env }).catch((error) => error as { code: number; stderr: string });
    expect((failure as { code: number }).code).toBe(7);
    expect((failure as { stderr: string }).stderr).toContain('giving up after 2 attempts');
  });

  it('runs the between-attempts command only before a retry', async () => {
    const dir = scratch();
    const log = join(dir, 'between');
    await run('bash', ['scripts/ci-retry.sh', '2', '5', 'bash', '-c', 'exit 1'], { env: { ...env, CI_RETRY_BETWEEN_ATTEMPTS: `echo settled >> "${log}"` } }).catch(() => undefined);
    expect(readFileSync(log, 'utf8')).toBe('settled\n');
  });

  it('rejects arguments that are not whole numbers', async () => {
    const failure = await run('bash', ['scripts/ci-retry.sh', 'x', '5', 'true'], { env }).catch((error) => error as { code: number });
    expect((failure as { code: number }).code).toBe(2);
  });

  it('exports one runner browser path before install and both E2E steps, independent of child HOME', async () => {
    const workflow = parse(readFileSync(join(WORKFLOW_DIR, 'ci.yml'), 'utf8')) as Workflow;
    const job = workflow.jobs['e2e-tests']!;
    const steps = job.steps ?? [];
    const setup = steps.findIndex((step) => /PLAYWRIGHT_BROWSERS_PATH/.test(step.run ?? '') && /GITHUB_ENV/.test(step.run ?? ''));
    const cache = steps.findIndex((step) => step.uses === 'actions/cache@v4' && /imcodes-playwright/.test(String(step.with?.path ?? '')));
    const installDeps = steps.findIndex((step) => /playwright install-deps/.test(step.run ?? ''));
    const installBrowser = steps.findIndex((step) => /playwright install(?!-deps)\b/.test(step.run ?? ''));
    const tests = steps.map((step, index) => /pipe-pane-stream|npm run test:e2e/.test(step.run ?? '') ? index : -1).filter((index) => index >= 0);
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(cache).toBeGreaterThan(setup);
    expect(installDeps).toBeGreaterThan(setup);
    expect(installBrowser).toBeGreaterThan(cache);
    expect(String(steps[cache]!.with?.key ?? '')).toContain('playwright-chromium-shell-e2e-');
    expect(steps[installBrowser]!.if).toContain("steps.e2e_playwright_cache.outputs.cache-hit != 'true'");
    expect(tests).toHaveLength(2);
    expect(tests.every((index) => index > installDeps && index > installBrowser)).toBe(true);
    for (const step of steps) expect(step.env?.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
    expect(job.env?.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
    expect(steps[installDeps]!.run).toContain('./scripts/ci-apt-hardening.sh');
    expect(playwrightBudgetViolations('e2e-tests', job)).toEqual([]);

    const dir = scratch();
    const runnerTemp = join(dir, 'runner temp');
    const githubEnv = join(dir, 'github-env');
    await run('bash', ['-e', '-c', steps[setup]!.run!], { env: { ...env, RUNNER_TEMP: runnerTemp, GITHUB_ENV: githubEnv } });
    const browserPath = join(runnerTemp, 'imcodes-playwright');
    expect(readFileSync(githubEnv, 'utf8')).toBe(`PLAYWRIGHT_BROWSERS_PATH=${browserPath}\n`);
    // Simulate the runner importing GITHUB_ENV for subsequent steps; native
    // child processes inherit it even when each test uses a different HOME.
    const inherited = { ...env, PLAYWRIGHT_BROWSERS_PATH: browserPath };
    for (const home of ['install-home', 'pipe-pane-home', 'e2e-home']) {
      const result = await run(process.execPath, ['-e',
        'const {execFileSync}=require("node:child_process"); process.stdout.write(execFileSync(process.execPath,["-e","process.stdout.write(process.env.PLAYWRIGHT_BROWSERS_PATH)"],{env:{...process.env,HOME:process.env.HOME+"/child"}}));',
      ], { env: { ...inherited, HOME: join(dir, home) } });
      expect(result.stdout).toBe(browserPath);
    }
  });
});

describe.skipIf(process.platform === 'win32')('ci-apt-hardening.sh', () => {
  const args = ['scripts/ci-apt-hardening.sh'];

  it('writes apt network and dpkg timeouts without probing the host in test mode', async () => {
    const dir = scratch();
    await run('/bin/bash', args, { env: { PATH: dir, CI_APT_CONF_DIR: dir }, timeout: 2_000 });
    expect(readFileSync(join(dir, '99ci-network-timeouts'), 'utf8')).toBe([
      'Acquire::http::Timeout "30";',
      'Acquire::https::Timeout "30";',
      'Acquire::Retries "3";',
      'DPkg::Lock::Timeout "300";',
      '',
    ].join('\n'));
  });

  it('waits and rechecks when a held lock clears', async () => {
    const dir = scratch();
    const check = join(dir, 'check-lock');
    const log = join(dir, 'lock-log');
    writeFileSync(check, [
      '#!/bin/bash',
      'if [ -e "$LOCK_LOG" ]; then echo clear >> "$LOCK_LOG"; exit 1; fi',
      'echo busy >> "$LOCK_LOG"',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(dir, 'sleep'), '#!/bin/bash\necho "sleep $1" >> "$LOCK_LOG"\n', { mode: 0o755 });

    const result = await run('/bin/bash', args, {
      env: { PATH: dir, CI_APT_CONF_DIR: dir, CI_APT_LOCK_CHECK_CMD: check, CI_APT_LOCK_WAIT_SECONDS: '10', LOCK_LOG: log },
      timeout: 2_000,
    });
    expect(readFileSync(log, 'utf8')).toBe('busy\nsleep 1\nclear\n');
    expect(result.stdout).toContain('waiting up to 10s for apt/dpkg locks');
    expect(result.stderr).toBe('');
  });

  it('warns and hands off to apt at the lock wait deadline', async () => {
    const dir = scratch();
    const check = join(dir, 'held-lock');
    writeFileSync(check, '#!/bin/bash\nexit 0\n', { mode: 0o755 });

    const result = await run('/bin/bash', args, {
      env: { PATH: dir, CI_APT_CONF_DIR: dir, CI_APT_LOCK_CHECK_CMD: check, CI_APT_LOCK_WAIT_SECONDS: '0' },
      timeout: 2_000,
    });
    expect(result.stderr).toContain("apt lock wait reached 0s; continuing with apt's own lock timeout");
    expect(result.stdout).toContain('apt network timeouts written');
  });

  it('requires a test config directory before using a test lock probe', async () => {
    const error = await run('/bin/bash', args, {
      env: { PATH: scratch(), CI_APT_LOCK_CHECK_CMD: 'check-lock' },
      timeout: 2_000,
    }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 2, stderr: 'ci-apt-hardening: CI_APT_LOCK_CHECK_CMD requires CI_APT_CONF_DIR\n' });
  });

  it('removes packages.microsoft.com .list and .sources files without touching Ubuntu sources or failing on empty/missing dirs', async () => {
    const confDir = scratch();
    const sourcesDir = scratch();
    const msList = join(sourcesDir, 'microsoft-prod.list');
    const msSources = join(sourcesDir, 'microsoft-prod.sources');
    const ubuntuSources = join(sourcesDir, 'ubuntu.sources');

    writeFileSync(
      msList,
      'deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/26.04/prod resolute main',
    );
    writeFileSync(
      msSources,
      [
        'Types: deb',
        'URIs: https://packages.microsoft.com/ubuntu/26.04/prod',
        'Suites: resolute',
        'Components: main',
        '',
      ].join('\n'),
    );
    writeFileSync(
      ubuntuSources,
      [
        '# Note: unrelated comment mentioning packages.microsoft.com',
        'Types: deb',
        'URIs: http://azure.archive.ubuntu.com/ubuntu/',
        'Suites: resolute resolute-updates',
        'Components: main universe',
        '',
      ].join('\n'),
    );

    const result = await run('/bin/bash', args, {
      env: { PATH: confDir, CI_APT_CONF_DIR: confDir, CI_APT_SOURCES_DIR: sourcesDir },
      timeout: 2_000,
    });
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`removed Microsoft apt source ${msList}`);
    expect(result.stdout).toContain(`removed Microsoft apt source ${msSources}`);
    expect(() => readFileSync(msList)).toThrow();
    expect(() => readFileSync(msSources)).toThrow();
    expect(readFileSync(ubuntuSources, 'utf8')).toContain('http://azure.archive.ubuntu.com/ubuntu/');

    // Empty and non-existent CI_APT_SOURCES_DIR must both succeed cleanly under set -euo pipefail.
    await expect(run('/bin/bash', args, {
      env: { PATH: confDir, CI_APT_CONF_DIR: confDir, CI_APT_SOURCES_DIR: sourcesDir },
      timeout: 2_000,
    })).resolves.toMatchObject({ stderr: '' });
    await expect(run('/bin/bash', args, {
      env: { PATH: confDir, CI_APT_CONF_DIR: confDir, CI_APT_SOURCES_DIR: join(confDir, 'missing-sources.d') },
      timeout: 2_000,
    })).resolves.toMatchObject({ stderr: '' });
  });
});
