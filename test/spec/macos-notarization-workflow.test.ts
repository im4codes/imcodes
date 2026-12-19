import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { readSource } from '../helpers/read-source.js';

const { execFileSync } = vi.hoisted(() => ({ execFileSync: vi.fn() }));
vi.mock('node:child_process', () => ({ execFileSync }));
import { MACOS_RELEASE_SIGNING_TOOLS, notarizeAndStaple } from '../../scripts/macos-release-signing.mjs';

describe('release workflows use the validated notarization result once', () => {
  it.each(['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml'])(
    '%s keeps app and disk-image checks inside the bounded retry gate', (file) => {
      const workflow = parse(readSource(file));
      const steps = Object.values(workflow.jobs as Record<string, { steps?: Array<{ name?: string; run?: string }> }>)
        .flatMap((job) => job.steps ?? [])
        .filter((step) => typeof step.run === 'string'
          && /^\s*node scripts\/macos-release-signing\.mjs notarize "\$(APP|DMG)"$/m.test(step.run));
      expect(steps.length).toBeGreaterThanOrEqual(1);
      for (const step of steps) {
        expect(step.run).toMatch(/^\s*set -euo pipefail$/m);
        // That command returns only after acceptance, staple AND validation.
        // A second, un-retried validate crosses CloudKit again and can fail an
        // already validated release with NSURLErrorDomain -1005 / exit 68.
        expect(step.run).not.toMatch(/^\s*xcrun stapler validate\b/m);
        expect(step.run).not.toMatch(/\|\|\s*true|continue-on-error/);
      }
      const combinedRun = steps.map((step) => step.run ?? '').join('\n');
      expect(combinedRun).toMatch(/^\s*node scripts\/macos-release-signing\.mjs notarize "\$APP"$/m);
      expect(combinedRun).toMatch(/^\s*node scripts\/macos-release-signing\.mjs notarize "\$DMG"$/m);
      const appIdx = combinedRun.indexOf('notarize "$APP"');
      const dmgBuildIdx = combinedRun.indexOf('build-aidesk-app.mjs dmg');
      const dmgNotarizeIdx = combinedRun.indexOf('notarize "$DMG"');
      expect(appIdx).toBeGreaterThanOrEqual(0);
      expect(dmgBuildIdx).toBeGreaterThan(appIdx);
      expect(dmgNotarizeIdx).toBeGreaterThan(dmgBuildIdx);
    },
  );

  it.each([
    '.github/workflows/ci.yml',
    '.github/workflows/build-edge-node.yml',
    '.github/workflows/build-node-exe.yml',
    '.github/workflows/build-pc-app.yml',
  ])('%s exports IMCODES_MACOS_KEYCHAIN_PATH from every signing import step and avoids hardcoded paths', (file) => {
    const raw = readSource(file);
    const importMatches = raw.match(/IDENTITY="\$\(node scripts\/macos-release-signing\.mjs import\)"/gu) ?? [];
    const exportMatches = raw.match(/echo "IMCODES_MACOS_KEYCHAIN_PATH=\$\(printf '%s' "\$IDENTITY" \| node -e 'process\.stdin\.on\("data",\(d\)=>process\.stdout\.write\(JSON\.parse\(d\)\.keychainPath\)\)'\)" >> "\$GITHUB_ENV"/gu) ?? [];
    expect(importMatches.length).toBeGreaterThanOrEqual(1);
    expect(exportMatches.length).toBe(importMatches.length);
    expect(raw).not.toContain('"$RUNNER_TEMP/imcodes-macos-release-signing.keychain-db"');
  });

  it('ci.yml overlaps standalone imcodes-node-macos notarization through DMG and joins both on failure', async () => {
    const { spawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const workflow = parse(readSource('.github/workflows/ci.yml'));
    const steps = Object.values(workflow.jobs as Record<string, { steps?: Array<{ name?: string; run?: string }> }>)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => typeof step.run === 'string'
        && /^\s*node scripts\/macos-release-signing\.mjs notarize "\$(APP|DMG)"$/m.test(step.run));
    expect(steps).toHaveLength(1);
    const stepRun = steps[0].run!;

    const runScenario = (mode: 'overlap' | 'app_fail' | 'dmg_fail' | 'node_fail') => {
      const root = mkdtempSync(join(tmpdir(), `imcodes-ci-notary-shell-${mode}-`));
      try {
        const binDir = join(root, 'bin');
        mkdirSync(binDir, { recursive: true });
        const traceFile = join(root, 'trace.log');
        const dmgStartedFlag = join(root, 'dmg-started');
        const nodeJoinedFlag = join(root, 'node-joined');
        const stubNode = join(binDir, 'node');
        writeFileSync(
          stubNode,
          `#!/usr/bin/env bash
set -euo pipefail
cmd="$*"
if [[ "$cmd" == *"build-aidesk-app.mjs dmg"* ]]; then
  echo "dmg-build" >> "${traceFile}"
  echo "dist-node-exe/aiDesk.dmg"
  exit 0
fi
if [[ "$cmd" == *"dist-node-exe/imcodes-node-macos"* ]]; then
  echo "node-start" >> "${traceFile}"
  if [[ "${mode}" == "overlap" ]]; then
    for _ in $(seq 1 100); do
      [[ -f "${dmgStartedFlag}" ]] && break
      sleep 0.01
    done
    [[ -f "${dmgStartedFlag}" ]] || { echo "node finished before dmg started" >&2; exit 9; }
  else
    sleep 0.12
  fi
  echo "joined" > "${nodeJoinedFlag}"
  echo "node-end" >> "${traceFile}"
  [[ "${mode}" == "node_fail" ]] && exit 3
  exit 0
fi
if [[ "$cmd" == *"aiDesk.to by IM.codes.app"* ]]; then
  echo "app-notarize" >> "${traceFile}"
  [[ "${mode}" == "app_fail" ]] && exit 1
  exit 0
fi
if [[ "$cmd" == *"aiDesk.dmg"* ]]; then
  : > "${dmgStartedFlag}"
  echo "dmg-notarize" >> "${traceFile}"
  [[ "${mode}" == "dmg_fail" ]] && exit 2
  exit 0
fi
exit 99
`,
          'utf8',
        );
        chmodSync(stubNode, 0o755);
        const result = spawnSync('bash', ['-c', stepRun], {
          cwd: root,
          env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
          encoding: 'utf8',
        });
        return {
          status: result.status,
          trace: readSource(traceFile).trim().split('\n'),
          nodeJoined: mkdtempSync !== undefined && (() => {
            try { readFileSync(nodeJoinedFlag); return true; } catch { return false; }
          })(),
        };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    const overlap = runScenario('overlap');
    expect(overlap.status).toBe(0);
    expect(overlap.nodeJoined).toBe(true);
    expect(overlap.trace.indexOf('app-notarize')).toBeLessThan(overlap.trace.indexOf('dmg-build'));
    expect(overlap.trace.indexOf('dmg-build')).toBeLessThan(overlap.trace.indexOf('dmg-notarize'));
    expect(overlap.trace.indexOf('dmg-notarize')).toBeLessThan(overlap.trace.indexOf('node-end'));

    const appFail = runScenario('app_fail');
    expect(appFail.status).toBe(1);
    expect(appFail.nodeJoined).toBe(true);
    expect(appFail.trace).not.toContain('dmg-build');
    expect(appFail.trace).not.toContain('dmg-notarize');

    const dmgFail = runScenario('dmg_fail');
    expect(dmgFail.status).toBe(2);
    expect(dmgFail.nodeJoined).toBe(true);

    const nodeFail = runScenario('node_fail');
    expect(nodeFail.status).toBe(3);
    expect(nodeFail.nodeJoined).toBe(true);
    expect(nodeFail.trace).toContain('dmg-notarize');
  });
});

describe('notarization gate under CloudKit validation failures', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'imcodes-test-notarization-'));
    execFileSync.mockReset();
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function artifact(kind: 'app' | 'dmg') {
    const artifactPath = join(dir, `aiDesk.to by IM.codes.${kind}`);
    if (kind === 'app') {
      mkdirSync(join(artifactPath, 'Contents'), { recursive: true });
      writeFileSync(join(artifactPath, 'Contents', 'Info.plist'), 'test app');
    } else writeFileSync(artifactPath, 'test disk image');
    return { artifactPath, apiKeyPath: join(dir, 'test-notary.p8'), apiKeyId: 'test-id', apiIssuer: 'test-issuer' };
  }

  function injectValidationFailure(failures: number, accepted = true) {
    const failure = Object.assign(new Error('stapler validate exited 68'), {
      status: 68, stderr: 'NSURLErrorDomain Code=-1005 "The network connection was lost."',
    });
    let validations = 0;
    execFileSync.mockImplementation((tool: string, args: string[]) => {
      if (tool === MACOS_RELEASE_SIGNING_TOOLS.xcrun && args[0] === 'notarytool') {
        return JSON.stringify({ id: 'test-submission', status: accepted ? 'Accepted' : 'Invalid' });
      }
      if (tool === MACOS_RELEASE_SIGNING_TOOLS.xcrun && args[1] === 'validate' && validations++ < failures) throw failure;
      return '';
    });
    return failure;
  }

  function injectStapleFailure(failures: number, transient = true) {
    const failure = Object.assign(new Error('stapler staple failed'), {
      status: transient ? 65 : 1,
      stderr: transient
        ? 'The staple and validate action failed! Error 65\nNSURLErrorDomain Code=-1005'
        : 'The disk image is corrupt and cannot be stapled',
    });
    let staples = 0;
    execFileSync.mockImplementation((tool: string, args: string[]) => {
      if (tool === MACOS_RELEASE_SIGNING_TOOLS.xcrun && args[0] === 'notarytool') {
        return JSON.stringify({ id: 'test-submission', status: 'Accepted' });
      }
      if (tool === MACOS_RELEASE_SIGNING_TOOLS.xcrun && args[1] === 'staple' && staples++ < failures) {
        throw failure;
      }
      return '';
    });
    return failure;
  }

  const commands = (subcommand: string) => execFileSync.mock.calls.filter(
    ([tool, args]) => tool === MACOS_RELEASE_SIGNING_TOOLS.xcrun && args[1] === subcommand,
  );

  it.each(['app', 'dmg'] as const)('validates a normal %s exactly once', (kind) => {
    injectValidationFailure(0);
    expect(notarizeAndStaple(artifact(kind))).toMatchObject({ status: 'accepted', stapled: true, stapleValidated: true });
    expect(commands('submit')).toHaveLength(1);
    expect(commands('validate')).toHaveLength(1);
    expect(execFileSync.mock.calls.filter(([tool]) => tool === 'sleep')).toHaveLength(0);
  });

  it.each(['app', 'dmg'] as const)('retries the exact CI CloudKit failure before accepting %s', (kind) => {
    injectValidationFailure(1);
    expect(notarizeAndStaple(artifact(kind))).toMatchObject({ status: 'accepted', stapled: true, stapleValidated: true });
    expect(commands('submit')).toHaveLength(1); // Never notarize the artifact twice for a validation failure.
    expect(commands('staple')).toHaveLength(2);
    expect(commands('validate')).toHaveLength(2);
    expect(execFileSync).toHaveBeenCalledWith('sleep', ['5']);
  });

  it.each(['app', 'dmg'] as const)('fails closed after the bounded validation attempts for %s', (kind) => {
    const failure = injectValidationFailure(Infinity);
    expect(() => notarizeAndStaple(artifact(kind))).toThrow(failure);
    expect(commands('submit')).toHaveLength(1);
    expect(commands('validate')).toHaveLength(8);
    expect(execFileSync.mock.calls.filter(([tool]) => tool === 'sleep').map(([, args]) => args))
      .toEqual([['5'], ['10'], ['20'], ['30'], ['45'], ['60'], ['60']]);
  });

  it.each(['app', 'dmg'] as const)('retries transient staple propagation before accepting %s', (kind) => {
    injectStapleFailure(2);
    expect(notarizeAndStaple(artifact(kind))).toMatchObject({ status: 'accepted', stapled: true, stapleValidated: true });
    expect(commands('staple')).toHaveLength(3);
    expect(commands('validate')).toHaveLength(1);
    expect(execFileSync.mock.calls.filter(([tool]) => tool === 'sleep').map(([, args]) => args))
      .toEqual([['5'], ['10']]);
  });

  it.each(['app', 'dmg'] as const)('fails closed after transient staple retry exhaustion for %s', (kind) => {
    const failure = injectStapleFailure(Infinity);
    expect(() => notarizeAndStaple({ ...artifact(kind), stapleAttempts: 3 })).toThrow(failure);
    expect(commands('staple')).toHaveLength(3);
    expect(commands('validate')).toHaveLength(0);
    expect(execFileSync.mock.calls.filter(([tool]) => tool === 'sleep').map(([, args]) => args))
      .toEqual([['5'], ['10']]);
  });

  it.each(['app', 'dmg'] as const)('does not retry a permanent staple failure for %s', (kind) => {
    const failure = injectStapleFailure(1, false);
    expect(() => notarizeAndStaple(artifact(kind))).toThrow(failure);
    expect(commands('staple')).toHaveLength(1);
    expect(commands('validate')).toHaveLength(0);
    expect(execFileSync.mock.calls.filter(([tool]) => tool === 'sleep')).toHaveLength(0);
  });

  it.each(['app', 'dmg'] as const)('does not accept or staple an Apple-rejected %s', (kind) => {
    injectValidationFailure(0, false);
    expect(() => notarizeAndStaple(artifact(kind))).toThrow(/not accepted.*Invalid/);
    expect(commands('submit')).toHaveLength(1);
    expect(commands('staple')).toHaveLength(0);
    expect(commands('validate')).toHaveLength(0);
  });
});
