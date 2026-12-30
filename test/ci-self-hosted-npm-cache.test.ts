import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = resolve(__dirname, '..');
const WORKFLOWS_DIR = join(REPO_ROOT, '.github', 'workflows');
const EXPECTED_CACHE_EXPR = "${{ runner.environment != 'self-hosted' && 'npm' || '' }}";
const BROKEN_TERNARY_EXPR = "${{ runner.environment == 'self-hosted' && '' || 'npm' }}";

interface WorkflowStep {
  name?: string;
  uses?: string;
  if?: string;
  shell?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  'runs-on'?: unknown;
  strategy?: { matrix?: unknown };
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  jobs?: Record<string, WorkflowJob>;
}

type GhaValue = string | number | boolean | null;

function isGhaTruthy(value: GhaValue): boolean {
  if (value === null || value === false) return false;
  if (value === '') return false;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  return true;
}

type RunnerContext = {
  environment: 'self-hosted' | 'github-hosted';
  os?: 'macOS' | 'Linux' | 'Windows';
};

/**
 * Evaluate a GitHub Actions boolean/ternary expression subset using actual
 * GitHub Actions short-circuit semantics (where '' is falsy, unlike a real
 * ternary operator). Supports: string literals, runner.environment, runner.os,
 * ==, !=, parentheses, &&, ||.
 */
function evalRunnerEnvExpression(
  raw: string,
  runnerContext: 'self-hosted' | 'github-hosted' | RunnerContext,
): GhaValue {
  const ctx: RunnerContext = typeof runnerContext === 'string'
    ? { environment: runnerContext, os: 'macOS' }
    : runnerContext;
  const trimmed = raw.trim();
  const inner = trimmed.startsWith('${{') && trimmed.endsWith('}}')
    ? trimmed.slice(3, -2).trim()
    : trimmed;

  const tokens: string[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'") {
      let str = "'";
      i++;
      while (i < inner.length) {
        const c = inner[i]!;
        str += c;
        i++;
        if (c === "'") {
          if (inner[i] === "'") {
            str += inner[i]!;
            i++;
          } else {
            break;
          }
        }
      }
      tokens.push(str);
      continue;
    }
    if (inner.startsWith('&&', i) || inner.startsWith('||', i) || inner.startsWith('==', i) || inner.startsWith('!=', i)) {
      tokens.push(inner.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push(ch);
      i++;
      continue;
    }
    let ident = '';
    while (i < inner.length && /[A-Za-z0-9_.-]/.test(inner[i]!)) {
      ident += inner[i]!;
      i++;
    }
    if (!ident) {
      throw new Error(`Unsupported token at "${inner.slice(i)}" in expression: ${raw}`);
    }
    tokens.push(ident);
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parsePrimary = (): GhaValue => {
    const tok = consume();
    if (tok === undefined) throw new Error(`Unexpected end of expression: ${raw}`);
    if (tok === '(') {
      const value = parseOr();
      if (consume() !== ')') throw new Error(`Expected ')' in expression: ${raw}`);
      return value;
    }
    if (tok.startsWith("'") && tok.endsWith("'")) {
      return tok.slice(1, -1).replace(/''/g, "'");
    }
    if (tok === 'runner.environment') return ctx.environment;
    if (tok === 'runner.os') return ctx.os ?? 'macOS';
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (tok === 'null') return null;
    throw new Error(`Unsupported identifier "${tok}" in expression: ${raw}`);
  };

  const parseEquality = (): GhaValue => {
    let left = parsePrimary();
    while (peek() === '==' || peek() === '!=') {
      const op = consume();
      const right = parsePrimary();
      left = op === '==' ? left === right : left !== right;
    }
    return left;
  };

  const parseAnd = (): GhaValue => {
    let left = parseEquality();
    while (peek() === '&&') {
      consume();
      const right = parseEquality();
      left = isGhaTruthy(left) ? right : left;
    }
    return left;
  };

  const parseOr = (): GhaValue => {
    let left = parseAnd();
    while (peek() === '||') {
      consume();
      const right = parseAnd();
      left = isGhaTruthy(left) ? left : right;
    }
    return left;
  };

  const result = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`Unexpected trailing token "${tokens[pos]}" in expression: ${raw}`);
  }
  return result;
}

function isSelfHostedCapableJob(rawWorkflowText: string, job: WorkflowJob): boolean {
  const runsOnText = JSON.stringify(job['runs-on'] ?? '');
  const matrixText = JSON.stringify(job.strategy?.matrix ?? '');
  if (/self-hosted/i.test(runsOnText) || /self-hosted/i.test(matrixText)) {
    return true;
  }
  // Follow dynamic matrix outputs such as fromJSON(needs.release_version.outputs.controlled_node_matrix)
  // back to their producer assignment inside the same workflow file.
  const outputRef = matrixText.match(/needs\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)/);
  if (outputRef) {
    const outputName = outputRef[2]!;
    const upperVar = outputName.toUpperCase();
    const assignmentRegex = new RegExp(`${upperVar}='([^']*)'`);
    const match = rawWorkflowText.match(assignmentRegex);
    if (match && /self-hosted/i.test(match[1]!)) {
      return true;
    }
  }
  return false;
}

function isValidSelfHostedCacheInput(cacheValue: unknown): boolean {
  if (cacheValue === undefined || cacheValue === null || cacheValue === '') return true;
  if (typeof cacheValue !== 'string') return false;
  if (!cacheValue.includes('runner.environment')) return false;
  try {
    return (
      evalRunnerEnvExpression(cacheValue, 'self-hosted') === ''
      && evalRunnerEnvExpression(cacheValue, 'github-hosted') === 'npm'
    );
  } catch {
    return false;
  }
}

function isValidSelfHostedSkipIf(ifValue: unknown, os: 'macOS' | 'Linux' | 'Windows' = 'macOS'): boolean {
  if (typeof ifValue !== 'string') return false;
  try {
    return (
      isGhaTruthy(evalRunnerEnvExpression(ifValue, { environment: 'self-hosted', os })) === false
      && isGhaTruthy(evalRunnerEnvExpression(ifValue, { environment: 'github-hosted', os })) === true
    );
  } catch {
    return false;
  }
}

describe('self-hosted macOS CI cloud cache guards', () => {
  it('models GitHub Actions short-circuit semantics and rejects the falsy empty-string ternary trap', () => {
    expect(evalRunnerEnvExpression(EXPECTED_CACHE_EXPR, 'self-hosted')).toBe('');
    expect(evalRunnerEnvExpression(EXPECTED_CACHE_EXPR, 'github-hosted')).toBe('npm');
    expect(isValidSelfHostedCacheInput(EXPECTED_CACHE_EXPR)).toBe(true);

    // Counterexample: '' is falsy in GitHub Actions, so `== 'self-hosted' && '' || 'npm'`
    // evaluates to 'npm' on BOTH runner environments and MUST fail the guard.
    expect(evalRunnerEnvExpression(BROKEN_TERNARY_EXPR, 'self-hosted')).toBe('npm');
    expect(evalRunnerEnvExpression(BROKEN_TERNARY_EXPR, 'github-hosted')).toBe('npm');
    expect(isValidSelfHostedCacheInput(BROKEN_TERNARY_EXPR)).toBe(false);
    expect(isValidSelfHostedCacheInput('npm')).toBe(false);
    expect(isValidSelfHostedCacheInput(undefined)).toBe(true);
    expect(isValidSelfHostedCacheInput('')).toBe(true);
  });

  it('prevents every self-hosted-capable job across all workflows from enabling unconditional setup-node npm cloud cache', () => {
    const files = readdirSync(WORKFLOWS_DIR)
      .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
      .sort();
    expect(files.length).toBeGreaterThan(0);

    const detectedSelfHostedSetupNodeJobs: string[] = [];
    const violations: string[] = [];

    for (const file of files) {
      const raw = readFileSync(join(WORKFLOWS_DIR, file), 'utf8');
      const doc = parseYaml(raw) as WorkflowDoc;
      for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
        if (!isSelfHostedCapableJob(raw, job)) continue;
        for (const step of job.steps ?? []) {
          if (typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@')) {
            const label = `${file}:${jobId}`;
            detectedSelfHostedSetupNodeJobs.push(label);
            if (!isValidSelfHostedCacheInput(step.with?.cache)) {
              violations.push(`${label} has unsafe setup-node cache: ${JSON.stringify(step.with?.cache)}`);
            }
          }
          if (typeof step.uses === 'string' && step.uses.startsWith('actions/cache@')) {
            const paths = String(step.with?.path ?? '')
              .split('\n')
              .map((p) => p.trim())
              .filter(Boolean);
            const isElectronOnlyHostCache =
              paths.length > 0
              && paths.every((p) => p.startsWith('~/Library/Caches/electron'));
            const isNpmHostCache =
              paths.length > 0
              && paths.some((p) => p === '~/.npm' || p.includes('.ci-cache/npm'));
            if ((isElectronOnlyHostCache || isNpmHostCache) && !isValidSelfHostedSkipIf(step.if)) {
              violations.push(`${file}:${jobId}:${step.name ?? step.uses} lacks self-hosted skip guard (if=${JSON.stringify(step.if)})`);
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
    for (const required of [
      'ci.yml:macos-unit-tests',
      'ci.yml:macos-remote-desktop-tests',
      'ci.yml:macos-remote-desktop-components',
      'ci.yml:controlled-node-executables',
      'ci.yml:controlled-node-edge-executables',
      'build-pc-app.yml:build-macos',
      'build-edge-node.yml:test-edge',
      'build-edge-node.yml:build-edge',
      'build-node-exe.yml:build',
      'install-smoke.yml:install-smoke',
    ]) {
      expect(detectedSelfHostedSetupNodeJobs).toContain(required);
    }
  });

  it('keeps GitHub-hosted cloud npm caches and build-macos SwiftPM .build cache intact', () => {
    const ci = parseYaml(readFileSync(join(WORKFLOWS_DIR, 'ci.yml'), 'utf8')) as WorkflowDoc;
    for (const hostedJob of ['lint', 'typecheck', 'windows-unit-tests', 'web-tests-unit', 'server-tests']) {
      const setupNode = ci.jobs?.[hostedJob]?.steps?.find((s) => s.uses?.startsWith('actions/setup-node@'));
      expect(setupNode?.with?.cache, `ci.yml:${hostedJob}`).toBe('npm');
    }

    const pcApp = parseYaml(readFileSync(join(WORKFLOWS_DIR, 'build-pc-app.yml'), 'utf8')) as WorkflowDoc;
    const macSteps = pcApp.jobs?.['build-macos']?.steps ?? [];
    const macElectronCache = macSteps.find(
      (s) => s.uses?.startsWith('actions/cache@') && String(s.with?.path ?? '').includes('~/Library/Caches/electron-builder'),
    );
    expect(macElectronCache?.if).toBe("runner.environment != 'self-hosted'");
    expect(isValidSelfHostedSkipIf(macElectronCache?.if)).toBe(true);

    const macSwiftCache = macSteps.find(
      (s) =>
        s.uses?.startsWith('actions/cache@')
        && String(s.with?.path ?? '').includes('~/Library/Caches/org.swift.swiftpm')
        && String(s.with?.path ?? '').includes('apps/pc-app/native/qwen3-asr/.build'),
    );
    expect(macSwiftCache).toBeTruthy();
    expect(macSwiftCache?.if).toBeUndefined();

    const winSetupNode = pcApp.jobs?.['build-windows']?.steps?.find((s) => s.uses?.startsWith('actions/setup-node@'));
    expect(winSetupNode?.with?.cache).toBe('npm');

    const mobileSpeech = parseYaml(readFileSync(join(WORKFLOWS_DIR, 'mobile-speech.yml'), 'utf8')) as WorkflowDoc;
    const iosSetupNode = mobileSpeech.jobs?.['ios-simulator']?.steps?.find((s) => s.uses?.startsWith('actions/setup-node@'));
    expect(iosSetupNode?.with?.cache).toBe('npm');
  });

  it('skips large Node SEA, ocu-legacy, and macOS libwebrtc cloud caches on self-hosted runners while keeping hosted caches and safe local paths', () => {
    const ci = parseYaml(readFileSync(join(WORKFLOWS_DIR, 'ci.yml'), 'utf8')) as WorkflowDoc;
    const cneSteps = ci.jobs?.['controlled-node-executables']?.steps ?? [];

    const nodeSeaCache = cneSteps.find((s) => s.name === 'Restore Node SEA runtime cache');
    expect(nodeSeaCache?.uses).toBe('actions/cache@v4');
    expect(nodeSeaCache?.if).toBe("runner.environment != 'self-hosted'");
    expect(isValidSelfHostedSkipIf(nodeSeaCache?.if, 'macOS')).toBe(true);
    expect(isValidSelfHostedSkipIf(nodeSeaCache?.if, 'Linux')).toBe(true);
    expect(isValidSelfHostedSkipIf(nodeSeaCache?.if, 'Windows')).toBe(true);
    expect(nodeSeaCache?.with?.path).toBe('${{ runner.temp }}/imcodes-node-exe-cache');

    const nodeSeaConfig = cneSteps.find((s) => s.name === 'Configure Node SEA runtime cache directory');
    expect(nodeSeaConfig?.run).toContain('$HOME/.ci-cache/imcodes-node-exe-cache/$SAFE_RUNNER');
    expect(nodeSeaConfig?.run).toContain('${{ runner.temp }}/imcodes-node-exe-cache');
    expect(nodeSeaConfig?.run).toContain('LC_ALL=C tr -c');

    const ocuCache = cneSteps.find((s) => s.name === 'Restore macOS 12+ legacy OpenComputerUse helper cache');
    expect(ocuCache?.uses).toBe('actions/cache@v4');
    expect(ocuCache?.if).toBe("runner.os == 'macOS' && runner.environment != 'self-hosted'");
    expect(isGhaTruthy(evalRunnerEnvExpression(ocuCache!.if!, { environment: 'self-hosted', os: 'macOS' }))).toBe(false);
    expect(isGhaTruthy(evalRunnerEnvExpression(ocuCache!.if!, { environment: 'github-hosted', os: 'macOS' }))).toBe(true);
    expect(isGhaTruthy(evalRunnerEnvExpression(ocuCache!.if!, { environment: 'github-hosted', os: 'Linux' }))).toBe(false);
    expect(isGhaTruthy(evalRunnerEnvExpression(ocuCache!.if!, { environment: 'github-hosted', os: 'Windows' }))).toBe(false);
    expect(ocuCache?.with?.path).toBe('${{ runner.temp }}/ocu-legacy');

    const ocuBuild = cneSteps.find((s) => s.name === 'Build macOS 12+ legacy OpenComputerUse helper');
    expect(ocuBuild?.run).toContain("$HOME/.ci-cache/ocu-legacy/${{ runner.os }}-${{ runner.arch }}-$OCU_HASH");
    expect(ocuBuild?.run).toContain('mktemp "$LEGACY_DIR/.OpenComputerUseLegacy.tmp.XXXXXX"');
    expect(ocuBuild?.run).toContain('mv -f "$TMP_BIN" "$LEGACY_BIN"');
    expect(ocuBuild?.run).toContain('if [ -n "$OCU_HASH" ]');
    expect(ocuBuild?.run).toContain('$RUNNER_TEMP/ocu-legacy/OpenComputerUseLegacy');

    const libwebrtcMacCache = cneSteps.find((s) => s.name === 'Restore the locked macOS libwebrtc SDK archives');
    expect(libwebrtcMacCache?.uses).toBe('actions/cache@v4');
    expect(libwebrtcMacCache?.if).toBe("runner.os == 'macOS' && runner.environment != 'self-hosted'");
    expect(isGhaTruthy(evalRunnerEnvExpression(libwebrtcMacCache!.if!, { environment: 'self-hosted', os: 'macOS' }))).toBe(false);
    expect(isGhaTruthy(evalRunnerEnvExpression(libwebrtcMacCache!.if!, { environment: 'github-hosted', os: 'macOS' }))).toBe(true);
    expect(isGhaTruthy(evalRunnerEnvExpression(libwebrtcMacCache!.if!, { environment: 'github-hosted', os: 'Linux' }))).toBe(false);
    expect(isGhaTruthy(evalRunnerEnvExpression(libwebrtcMacCache!.if!, { environment: 'github-hosted', os: 'Windows' }))).toBe(false);
    expect(libwebrtcMacCache?.with?.path).toBe('${{ runner.temp }}/libwebrtc-sdk-archives');

    // Hosted-only compat job stays completely unchanged.
    const compatSteps = ci.jobs?.['controlled-node-compat-executable']?.steps ?? [];
    const compatCache = compatSteps.find((s) => s.name === 'Restore Node SEA runtime cache');
    expect(compatCache?.if).toBeUndefined();
    expect(compatCache?.with?.path).toBe('${{ runner.temp }}/imcodes-node-exe-cache');
    const compatConfig = compatSteps.find((s) => s.name === 'Configure Node SEA runtime cache directory');
    expect(compatConfig?.run).toBe('echo "NODE_EXE_CACHE=${{ runner.temp }}/imcodes-node-exe-cache" >> "$GITHUB_ENV"');
  });

  it('installs root and pc-app dependencies via ci-npm-ci.sh with bash in build-pc-app.yml', () => {
    const pcApp = parseYaml(readFileSync(join(WORKFLOWS_DIR, 'build-pc-app.yml'), 'utf8')) as WorkflowDoc;

    for (const jobId of ['build-macos', 'build-windows'] as const) {
      const steps = pcApp.jobs?.[jobId]?.steps ?? [];
      const installStep = steps.find((s) => s.name === 'Install root and pc-app dependencies');
      expect(installStep, `build-pc-app.yml:${jobId} missing install step`).toBeTruthy();
      expect(installStep?.shell, `build-pc-app.yml:${jobId} shell`).toBe('bash');
      expect(installStep?.run).toContain('set -euo pipefail');
      expect(installStep?.run).toContain('./scripts/ci-npm-ci.sh .');
      expect(installStep?.run).toContain('./scripts/ci-npm-ci.sh apps/pc-app');
    }

    for (const [jobId, job] of Object.entries(pcApp.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        const runText = step.run ?? '';
        expect(runText, `build-pc-app.yml:${jobId}:${step.name ?? ''} raw npm ci`).not.toMatch(/\bnpm\s+ci\b/);
        expect(runText, `build-pc-app.yml:${jobId}:${step.name ?? ''} raw npm --prefix ci`).not.toMatch(/\bnpm\s+--prefix\s+\S+\s+ci\b/);
      }
    }
  });
});
