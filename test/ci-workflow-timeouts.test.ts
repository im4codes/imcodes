/**
 * A hung CI job holds the run's concurrency group until GitHub's 6 h limit, and
 * with it every newer push run on the branch (run 37664607739: the Web Chat
 * Timeline Perf Guard sat in `playwright install --with-deps` for hours while
 * the next run on dev never started a job and the Docker image could not be
 * built). Every job therefore ends itself, every step that waits on the
 * network is bounded, and none of that may be dropped by a later edit.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('steps that wait on the network are bounded', () => {
  const ci = () => parse(readFileSync(join(WORKFLOW_DIR, 'ci.yml'), 'utf8')) as Workflow;

  it('the browser install is bounded by apt timeouts, a per-attempt limit, retries and a step limit', () => {
    const steps = ci().jobs['web-chat-perf']!.steps ?? [];
    const cacheStep = steps.find((candidate) => candidate.uses === 'actions/cache@v4' && /ms-playwright/.test(String(candidate.with?.path ?? '')));
    const depsStep = steps.find((candidate) => /playwright install-deps/.test(candidate.run ?? ''));
    const browserStep = steps.find((candidate) => /playwright install chromium/.test(candidate.run ?? ''));
    expect(cacheStep, 'the perf job caches ~/.cache/ms-playwright').toBeDefined();
    expect(String(cacheStep!.with?.key ?? '')).toContain('playwright-chromium-');
    expect(depsStep, 'the perf job installs Chromium system libraries').toBeDefined();
    expect(depsStep!.run).toContain('./scripts/ci-apt-hardening.sh');
    expect(depsStep!.run).toMatch(/ci-retry\.sh 3 300 npx playwright install-deps chromium/);
    expect(typeof depsStep!['timeout-minutes']).toBe('number');
    // 3 attempts x 300 s plus kill-after/waits between them must fit inside the step limit.
    expect(depsStep!['timeout-minutes'] as number).toBeGreaterThanOrEqual(Math.ceil((3 * (300 + 15) + 15) / 60));

    expect(browserStep, 'the perf job installs Chromium on cache miss').toBeDefined();
    expect(browserStep!.if).toContain("steps.playwright_cache.outputs.cache-hit != 'true'");
    expect(browserStep!.run).toMatch(/ci-retry\.sh 3 300 npx playwright install chromium/);
    expect(typeof browserStep!['timeout-minutes']).toBe('number');
    expect(browserStep!['timeout-minutes'] as number).toBeGreaterThanOrEqual(Math.ceil((3 * (300 + 15) + 15) / 60));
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
      'controlled-node-compat-executable', 'controlled-node-executables', 'e2e-tests', 'lint', 'macos-unit-tests', 'release_version', 'secret-scan',
      'server-db-tests', 'server-tests', 'typecheck', 'unit-tests', 'web-chat-perf', 'web-tests-components',
      'web-tests-unit', 'windows-conpty-tests', 'windows-unit-tests',
    ]);
  });
});

async function hasGnuTimeout(): Promise<boolean> {
  try { await run('timeout', ['--version']); return true; } catch { return false; }
}
const RUN_SCRIPTS = process.platform !== 'win32' && await hasGnuTimeout();

describe.skipIf(!RUN_SCRIPTS)('ci-retry.sh and ci-apt-hardening.sh', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'ci-retry-')); dirs.push(dir); return dir; };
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
    const installBrowser = steps.findIndex((step) => /playwright install chromium/.test(step.run ?? ''));
    const tests = steps.map((step, index) => /pipe-pane-stream|npm run test:e2e/.test(step.run ?? '') ? index : -1).filter((index) => index >= 0);
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(cache).toBeGreaterThan(setup);
    expect(installDeps).toBeGreaterThan(setup);
    expect(installBrowser).toBeGreaterThan(cache);
    expect(tests).toHaveLength(2);
    expect(tests.every((index) => index > installDeps && index > installBrowser)).toBe(true);
    for (const step of steps) expect(step.env?.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
    expect(job.env?.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
    expect(steps[installDeps]!['timeout-minutes']).toBe(20);
    expect(steps[installDeps]!.run).toContain('./scripts/ci-apt-hardening.sh');
    expect(steps[installDeps]!.run).toContain('ci-retry.sh 3 300 npx playwright install-deps chromium');
    expect(steps[installBrowser]!['timeout-minutes']).toBe(20);
    expect(steps[installBrowser]!.run).toContain('ci-retry.sh 3 300 npx playwright install chromium');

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

  it('writes the apt network timeouts to the configured directory', async () => {
    const dir = scratch();
    await run('bash', ['scripts/ci-apt-hardening.sh'], { env: { ...process.env, CI_APT_CONF_DIR: dir } });
    const conf = join(dir, '99ci-network-timeouts');
    expect(existsSync(conf)).toBe(true);
    const text = readFileSync(conf, 'utf8');
    expect(text).toContain('Acquire::http::Timeout "30";');
    expect(text).toContain('Acquire::Retries "3";');
    writeFileSync(conf, '');
  });
});
