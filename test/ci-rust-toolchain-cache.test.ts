import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const SCRIPT_PATH = resolve('.github/actions/setup-rust-toolchain/setup-rust-toolchain.sh');
const ACTION_PATH = resolve('.github/actions/setup-rust-toolchain/action.yml');

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  run?: string;
};

type WorkflowDoc = {
  jobs: Record<string, { steps?: WorkflowStep[] }>;
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockBinaries(opts: {
  root: string;
  initialToolchain?: string;
  initialTargets?: string[];
  brokenToolchain?: boolean;
  failInstallCount?: number;
  installedAfterSuccess?: string;
  targetsAfterSuccess?: string[];
}): {
  binDir: string;
  rustupHome: string;
  cargoHome: string;
  stateDir: string;
  logFile: string;
} {
  const binDir = join(opts.root, 'mock-bin');
  const rustupHome = join(opts.root, 'rustup');
  const cargoHome = join(opts.root, 'cargo');
  const stateDir = join(opts.root, 'state');
  const logFile = join(stateDir, 'calls.log');

  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(rustupHome, 'toolchains'), { recursive: true });
  mkdirSync(join(cargoHome, 'bin'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(logFile, '');

  if (opts.initialToolchain) {
    mkdirSync(join(rustupHome, 'toolchains', opts.initialToolchain), { recursive: true });
    writeFileSync(join(stateDir, 'toolchain'), opts.initialToolchain);
  }
  if (opts.initialTargets && opts.initialTargets.length > 0) {
    writeFileSync(join(stateDir, 'targets'), `${opts.initialTargets.join('\n')}\n`);
  }
  if (opts.brokenToolchain) {
    writeFileSync(join(stateDir, 'broken'), '1');
    if (opts.initialToolchain) {
      writeFileSync(join(rustupHome, 'toolchains', opts.initialToolchain, 'corrupt.marker'), 'partial');
    }
  }
  writeFileSync(join(stateDir, 'fail_remaining'), String(opts.failInstallCount ?? 0));
  writeFileSync(join(stateDir, 'attempts'), '0');

  const rustupScript = `#!/usr/bin/env bash
set -euo pipefail
STATE_DIR=${JSON.stringify(stateDir)}
RUSTUP_HOME_DIR=${JSON.stringify(rustupHome)}
LOG_FILE=${JSON.stringify(logFile)}
echo "rustup $*" >> "$LOG_FILE"

cmd="\${1:-}"
shift || true

case "$cmd" in
  toolchain)
    sub="\${1:-}"
    shift || true
    case "$sub" in
      list)
        if [ -f "$STATE_DIR/toolchain" ]; then
          cat "$STATE_DIR/toolchain"
          echo ""
        fi
        ;;
      install)
        attempts="$(cat "$STATE_DIR/attempts")"
        attempts=$(( attempts + 1 ))
        echo "$attempts" > "$STATE_DIR/attempts"

        if [ -f "$RUSTUP_HOME_DIR/tmp/stale.part" ]; then
          echo "ERROR: stale tmp directory was not cleaned before retry" >&2
          exit 99
        fi

        fail_rem="$(cat "$STATE_DIR/fail_remaining")"
        if [ "$fail_rem" -gt 0 ]; then
          echo $(( fail_rem - 1 )) > "$STATE_DIR/fail_remaining"
          mkdir -p "$RUSTUP_HOME_DIR/tmp"
          echo "partial" > "$RUSTUP_HOME_DIR/tmp/stale.part"
          echo "error: could not download file from 'https://static.rust-lang.org/dist/channel-rust-stable.toml.sha256' ... connection error: timed out" >&2
          exit 1
        fi

        rm -f "$STATE_DIR/broken"
        installed_tc=${JSON.stringify(opts.installedAfterSuccess ?? '1.100.1-x86_64-unknown-linux-gnu')}
        mkdir -p "$RUSTUP_HOME_DIR/toolchains/$installed_tc"
        echo "$installed_tc" > "$STATE_DIR/toolchain"
        if [ -n ${JSON.stringify(opts.targetsAfterSuccess?.join(',') ?? '')} ]; then
          printf '%s\n' ${JSON.stringify(opts.targetsAfterSuccess?.join(',') ?? '')} | tr ',' '\n' > "$STATE_DIR/targets"
        else
          : > "$STATE_DIR/targets"
          prev=""
          for arg in "$@"; do
            if [ "$prev" = "--target" ]; then
              echo "$arg" >> "$STATE_DIR/targets"
            fi
            prev="$arg"
          done
        fi
        ;;
    esac
    ;;
  target)
    sub="\${1:-}"
    shift || true
    if [ "$sub" = "list" ] && [ -f "$STATE_DIR/targets" ]; then
      cat "$STATE_DIR/targets"
    fi
    ;;
  default)
    echo "\${1:-}" > "$STATE_DIR/default_toolchain"
    ;;
esac
`;

  const rustcScript = `#!/usr/bin/env bash
set -euo pipefail
STATE_DIR=${JSON.stringify(stateDir)}
LOG_FILE=${JSON.stringify(logFile)}
echo "rustc $*" >> "$LOG_FILE"
if [ -f "$STATE_DIR/broken" ]; then
  exit 1
fi
if [ ! -f "$STATE_DIR/toolchain" ]; then
  exit 1
fi
echo "rustc 1.100.1 (20ddd0171 2026-11-25)"
`;

  const cargoScript = `#!/usr/bin/env bash
set -euo pipefail
STATE_DIR=${JSON.stringify(stateDir)}
LOG_FILE=${JSON.stringify(logFile)}
echo "cargo $*" >> "$LOG_FILE"
if [ -f "$STATE_DIR/broken" ]; then
  exit 1
fi
if [ ! -f "$STATE_DIR/toolchain" ]; then
  exit 1
fi
echo "cargo 1.100.1"
`;

  for (const [name, content] of [
    ['rustup', rustupScript],
    ['rustc', rustcScript],
    ['cargo', cargoScript],
  ] as const) {
    const filePath = join(binDir, name);
    writeFileSync(filePath, content, { encoding: 'utf8' });
    chmodSync(filePath, 0o755);
  }

  return { binDir, rustupHome, cargoHome, stateDir, logFile };
}

function runActionScript(
  subcommand: 'meta' | 'install-or-verify' | 'export-env',
  env: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('bash', [SCRIPT_PATH, subcommand], {
    encoding: 'utf8',
    env: {
      PATH: env.PATH ?? process.env.PATH ?? '',
      HOME: env.HOME ?? process.env.HOME ?? tmpdir(),
      ...env,
    },
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

describe('CI Rust toolchain caching and network retry action', () => {
  it('defines valid composite action YAML with pinned 1.100.1, exact actions/cache@v4 key, and no root rust-toolchain.toml', () => {
    expect(existsSync('rust-toolchain.toml')).toBe(false);
    expect(existsSync('.rust-toolchain.toml')).toBe(false);

    execFileSync('bash', ['-n', SCRIPT_PATH], { encoding: 'utf8' });

    const action = parseYaml(readFileSync(ACTION_PATH, 'utf8')) as {
      inputs?: Record<string, { default?: string }>;
      runs?: { using?: string; steps?: WorkflowStep[] };
    };
    expect(action.inputs?.toolchain?.default).toBe('1.100.1');
    expect(action.runs?.using).toBe('composite');

    const steps = action.runs?.steps ?? [];
    const cacheStep = steps.find((step) => step.uses === 'actions/cache@v4');
    expect(cacheStep).toBeDefined();
    expect(cacheStep?.with?.path).toBe('${{ steps.meta.outputs.toolchain_cache_path }}');
    expect(String(cacheStep?.with?.key ?? '')).toMatch(/^rustup-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-/);
  });

  it('replaces all direct dtolnay/rust-toolchain calls across workflows with ./.github/actions/setup-rust-toolchain followed by Swatinem/rust-cache@v2', () => {
    const workflowFiles = readdirSync('.github/workflows').filter((file) => /\.ya?ml$/.test(file));
    const expectedLocations = new Map<string, string[]>([
      ['build-edge-node.yml:test-edge', ['${{ matrix.rust_targets }}']],
      ['build-edge-node.yml:build-edge', ['${{ matrix.rust_target }}']],
      ['ci.yml:edge-node-tests', ['x86_64-unknown-linux-musl']],
      ['ci.yml:controlled-node-edge-executables', ['${{ matrix.rust_target }}']],
    ]);
    const foundLocations: string[] = [];

    for (const file of workflowFiles) {
      const raw = readFileSync(join('.github/workflows', file), 'utf8');
      expect(raw).not.toContain('dtolnay/rust-toolchain');
      const parsed = parseYaml(raw) as WorkflowDoc;
      for (const [jobId, job] of Object.entries(parsed.jobs ?? {})) {
        const steps = job.steps ?? [];
        steps.forEach((step, idx) => {
          if (step.uses === './.github/actions/setup-rust-toolchain') {
            const key = `${file}:${jobId}`;
            foundLocations.push(key);
            const nextStep = steps[idx + 1];
            expect(nextStep?.uses).toBe('Swatinem/rust-cache@v2');
            const expectedTargets = expectedLocations.get(key);
            expect(expectedTargets).toBeDefined();
            expect(step.with?.targets).toBe(expectedTargets![0]);
          }
        });
      }
    }

    expect(foundLocations.sort()).toEqual([...expectedLocations.keys()].sort());
  });

  it('normalizes target order deterministically and handles empty targets cleanly', () => {
    const root = makeTempDir('imcodes-rust-meta-');
    const mock = createMockBinaries({ root });
    const out1 = join(root, 'out1.txt');
    const out2 = join(root, 'out2.txt');
    const outEmpty = join(root, 'out-empty.txt');

    const baseEnv = {
      HOME: root,
      RUSTUP_HOME: mock.rustupHome,
      CARGO_HOME: mock.cargoHome,
      PATH: `${mock.binDir}:${process.env.PATH ?? ''}`,
    };

    expect(
      runActionScript('meta', {
        ...baseEnv,
        INPUT_TOOLCHAIN: '',
        INPUT_TARGETS: 'x86_64-apple-darwin, aarch64-apple-darwin',
        GITHUB_OUTPUT: out1,
      }).status,
    ).toBe(0);
    expect(
      runActionScript('meta', {
        ...baseEnv,
        INPUT_TOOLCHAIN: '1.100.1',
        INPUT_TARGETS: 'aarch64-apple-darwin,x86_64-apple-darwin',
        GITHUB_OUTPUT: out2,
      }).status,
    ).toBe(0);
    expect(
      runActionScript('meta', {
        ...baseEnv,
        INPUT_TOOLCHAIN: '1.100.1',
        INPUT_TARGETS: '',
        GITHUB_OUTPUT: outEmpty,
      }).status,
    ).toBe(0);

    const parsed1 = readFileSync(out1, 'utf8');
    const parsed2 = readFileSync(out2, 'utf8');
    expect(parsed1).toBe(parsed2);
    expect(parsed1).toContain('toolchain=1.100.1\n');
    expect(parsed1).toContain('targets=aarch64-apple-darwin x86_64-apple-darwin\n');
    expect(parsed1).toContain('targets_key=aarch64-apple-darwin-x86_64-apple-darwin\n');
    expect(parsed1).toContain(`toolchain_cache_path=${mock.rustupHome}/toolchains/1.100.1-*\n`);

    const parsedEmpty = readFileSync(outEmpty, 'utf8');
    expect(parsedEmpty).toContain('targets=\n');
    expect(parsedEmpty).toContain('targets_key=host\n');
  });

  it('skips rustup toolchain install on cache hit with matching targets and exports Cargo CI env', () => {
    const root = makeTempDir('imcodes-rust-hit-');
    const mock = createMockBinaries({
      root,
      initialToolchain: '1.100.1-x86_64-apple-darwin',
      initialTargets: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
    });
    const githubEnv = join(root, 'github-env.txt');
    const githubPath = join(root, 'github-path.txt');

    const env = {
      HOME: root,
      RUSTUP_HOME: mock.rustupHome,
      CARGO_HOME: mock.cargoHome,
      META_RUSTUP_HOME_HOST: mock.rustupHome,
      META_CARGO_HOME_HOST: mock.cargoHome,
      CACHE_HIT: 'true',
      INPUT_TOOLCHAIN: '1.100.1',
      INPUT_TARGETS: 'aarch64-apple-darwin x86_64-apple-darwin',
      GITHUB_ENV: githubEnv,
      GITHUB_PATH: githubPath,
      PATH: `${mock.binDir}:${process.env.PATH ?? ''}`,
    };

    const installRes = runActionScript('install-or-verify', env);
    expect(installRes.status, installRes.stderr).toBe(0);

    const exportRes = runActionScript('export-env', env);
    expect(exportRes.status, exportRes.stderr).toBe(0);

    const calls = readFileSync(mock.logFile, 'utf8');
    expect(calls).not.toContain('rustup toolchain install');
    expect(calls).toContain('rustup default 1.100.1-x86_64-apple-darwin');
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('0');

    const exportedEnv = readFileSync(githubEnv, 'utf8');
    expect(exportedEnv).toContain('CARGO_INCREMENTAL=0\n');
    expect(exportedEnv).toContain('CARGO_TERM_COLOR=always\n');
    expect(exportedEnv).toContain('CARGO_REGISTRIES_CRATES_IO_PROTOCOL=sparse\n');
    expect(exportedEnv).toContain('CARGO_HTTP_MULTIPLEXING=false\n');
    expect(exportedEnv).toContain(`CARGO_HOME=${mock.cargoHome}\n`);
    expect(exportedEnv).toContain(`RUSTUP_HOME=${mock.rustupHome}\n`);
    expect(readFileSync(githubPath, 'utf8')).toContain(`${mock.cargoHome}/bin\n`);
  });

  it('installs missing targets and retries transient network timeouts while cleaning tmp before each retry', () => {
    const root = makeTempDir('imcodes-rust-retry-');
    const mock = createMockBinaries({
      root,
      initialToolchain: '1.100.1-x86_64-apple-darwin',
      initialTargets: ['x86_64-apple-darwin'], // missing aarch64-apple-darwin
      failInstallCount: 2,
      installedAfterSuccess: '1.100.1-x86_64-apple-darwin',
      targetsAfterSuccess: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
    });

    const res = runActionScript('install-or-verify', {
      HOME: root,
      RUSTUP_HOME: mock.rustupHome,
      CARGO_HOME: mock.cargoHome,
      META_RUSTUP_HOME_HOST: mock.rustupHome,
      META_CARGO_HOME_HOST: mock.cargoHome,
      CACHE_HIT: 'false',
      INPUT_TOOLCHAIN: '1.100.1',
      INPUT_TARGETS: 'aarch64-apple-darwin x86_64-apple-darwin',
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '5',
      PATH: `${mock.binDir}:${process.env.PATH ?? ''}`,
    });

    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('3');
    expect(existsSync(join(mock.rustupHome, 'tmp'))).toBe(false);
    expect(readFileSync(join(mock.stateDir, 'default_toolchain'), 'utf8').trim()).toBe('1.100.1-x86_64-apple-darwin');
  });

  it('heals corrupted cached toolchain directories instead of treating them as cache hits', () => {
    const root = makeTempDir('imcodes-rust-heal-');
    const mock = createMockBinaries({
      root,
      initialToolchain: '1.100.1-x86_64-unknown-linux-gnu',
      initialTargets: ['x86_64-unknown-linux-musl'],
      brokenToolchain: true,
      failInstallCount: 0,
      installedAfterSuccess: '1.100.1-x86_64-unknown-linux-gnu',
      targetsAfterSuccess: ['x86_64-unknown-linux-musl'],
    });

    const res = runActionScript('install-or-verify', {
      HOME: root,
      RUSTUP_HOME: mock.rustupHome,
      CARGO_HOME: mock.cargoHome,
      META_RUSTUP_HOME_HOST: mock.rustupHome,
      META_CARGO_HOME_HOST: mock.cargoHome,
      CACHE_HIT: 'true',
      INPUT_TOOLCHAIN: '1.100.1',
      INPUT_TARGETS: 'x86_64-unknown-linux-musl',
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      PATH: `${mock.binDir}:${process.env.PATH ?? ''}`,
    });

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(mock.rustupHome, 'toolchains', '1.100.1-x86_64-unknown-linux-gnu', 'corrupt.marker'))).toBe(false);
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('1');
  });

  it('fails closed after exhausting maximum retry attempts', () => {
    const root = makeTempDir('imcodes-rust-fail-');
    const mock = createMockBinaries({
      root,
      failInstallCount: 10,
    });

    const res = runActionScript('install-or-verify', {
      HOME: root,
      RUSTUP_HOME: mock.rustupHome,
      CARGO_HOME: mock.cargoHome,
      META_RUSTUP_HOME_HOST: mock.rustupHome,
      META_CARGO_HOME_HOST: mock.cargoHome,
      CACHE_HIT: 'false',
      INPUT_TOOLCHAIN: '1.100.1',
      INPUT_TARGETS: 'x86_64-unknown-linux-musl',
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '5',
      PATH: `${mock.binDir}:${process.env.PATH ?? ''}`,
    });

    expect(res.status).not.toBe(0);
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('5');
    expect(existsSync(join(mock.stateDir, 'default_toolchain'))).toBe(false);
  });
});
