import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const SCRIPT_PATH = resolve('.github/actions/setup-rust-toolchain/setup-rust-toolchain.sh');
const ACTION_PATH = resolve('.github/actions/setup-rust-toolchain/action.yml');
const DEFAULT_HOST_TRIPLE = 'x86_64-unknown-linux-gnu';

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

/** Build an isolated POSIX tool bin dir without any host rustup/rustc/cargo/curl leaking into PATH. */
function buildIsolatedPosixBin(root: string): string {
  const isoDir = join(root, 'posix-bin');
  mkdirSync(isoDir, { recursive: true });
  const tools = ['awk', 'bash', 'cat', 'chmod', 'dirname', 'grep', 'ln', 'mkdir', 'readlink', 'rm', 'sed', 'sh', 'sleep', 'sort', 'timeout', 'tr', 'true', 'uname'];
  const pathDirs = (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).filter(Boolean);
  for (const tool of tools) {
    for (const dir of pathDirs) {
      const candidate = join(dir, tool);
      if (existsSync(candidate)) {
        symlinkSync(candidate, join(isoDir, tool));
        break;
      }
    }
  }
  return isoDir;
}

function populateTargetStdlib(rustupHome: string, toolchainDir: string, triple: string, options?: { omitStd?: boolean }): void {
  const libDir = join(rustupHome, 'toolchains', toolchainDir, 'lib', 'rustlib', triple, 'lib');
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(libDir, 'libcore-000.rlib'), 'mock-core');
  if (!options?.omitStd) {
    writeFileSync(join(libDir, 'libstd-000.rlib'), 'mock-std');
  }
}

function createMockBinaries(opts: {
  root: string;
  initialToolchain?: string;
  initialTargets?: string[];
  hostTriple?: string;
  brokenToolchain?: boolean;
  missingStdlibTarget?: string;
  failInstallCount?: number;
  installedAfterSuccess?: string;
  targetsAfterSuccess?: string[];
  reinstallOmitsStdTarget?: string;
}): {
  binDir: string;
  posixDir: string;
  rustupHome: string;
  cargoHome: string;
  stateDir: string;
  logFile: string;
} {
  const binDir = join(opts.root, 'mock-bin');
  const posixDir = buildIsolatedPosixBin(opts.root);
  const rustupHome = join(opts.root, 'rustup');
  const cargoHome = join(opts.root, 'cargo');
  const stateDir = join(opts.root, 'state');
  const logFile = join(stateDir, 'calls.log');
  const hostTriple = opts.hostTriple ?? DEFAULT_HOST_TRIPLE;

  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(rustupHome, 'toolchains'), { recursive: true });
  mkdirSync(join(cargoHome, 'bin'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(logFile, '');

  if (opts.initialToolchain) {
    mkdirSync(join(rustupHome, 'toolchains', opts.initialToolchain), { recursive: true });
    writeFileSync(join(stateDir, 'toolchain'), opts.initialToolchain);
    populateTargetStdlib(rustupHome, opts.initialToolchain, hostTriple);
    for (const target of opts.initialTargets ?? []) {
      populateTargetStdlib(rustupHome, opts.initialToolchain, target, {
        omitStd: opts.missingStdlibTarget === target,
      });
    }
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
HOST_TRIPLE=${JSON.stringify(hostTriple)}
OMIT_STD_TARGET=${JSON.stringify(opts.reinstallOmitsStdTarget ?? '')}
echo "rustup $*" >> "$LOG_FILE"

cmd="\${1:-}"
shift || true

case "$cmd" in
  --version)
    echo "rustup 1.28.2"
    ;;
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
        mkdir -p "$RUSTUP_HOME_DIR/toolchains/$installed_tc/lib/rustlib/$HOST_TRIPLE/lib"
        echo "mock-core" > "$RUSTUP_HOME_DIR/toolchains/$installed_tc/lib/rustlib/$HOST_TRIPLE/lib/libcore-000.rlib"
        echo "mock-std" > "$RUSTUP_HOME_DIR/toolchains/$installed_tc/lib/rustlib/$HOST_TRIPLE/lib/libstd-000.rlib"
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
        while IFS= read -r tgt; do
          [ -z "$tgt" ] && continue
          mkdir -p "$RUSTUP_HOME_DIR/toolchains/$installed_tc/lib/rustlib/$tgt/lib"
          echo "mock-core" > "$RUSTUP_HOME_DIR/toolchains/$installed_tc/lib/rustlib/$tgt/lib/libcore-000.rlib"
          if [ "$tgt" != "$OMIT_STD_TARGET" ]; then
            echo "mock-std" > "$RUSTUP_HOME_DIR/toolchains/$installed_tc/lib/rustlib/$tgt/lib/libstd-000.rlib"
          fi
        done < "$STATE_DIR/targets"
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
RUSTUP_HOME_DIR=${JSON.stringify(rustupHome)}
LOG_FILE=${JSON.stringify(logFile)}
HOST_TRIPLE=${JSON.stringify(hostTriple)}
echo "rustc $*" >> "$LOG_FILE"
if [ -f "$STATE_DIR/broken" ]; then
  exit 1
fi
if [ ! -f "$STATE_DIR/toolchain" ]; then
  exit 1
fi
tc_override=""
print_kind=""
target_triple=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    +*) tc_override="\${1#+}" ;;
    --print) shift; print_kind="\${1:-}" ;;
    --target) shift; target_triple="\${1:-}" ;;
  esac
  shift || true
done
if [ "$print_kind" = "target-libdir" ]; then
  active_tc="$tc_override"
  if [ -z "$active_tc" ]; then
    active_tc="$(cat "$STATE_DIR/toolchain")"
  fi
  triple="\${target_triple:-$HOST_TRIPLE}"
  echo "$RUSTUP_HOME_DIR/toolchains/$active_tc/lib/rustlib/$triple/lib"
  exit 0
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

  return { binDir, posixDir, rustupHome, cargoHome, stateDir, logFile };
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
      ['build-pc-app.yml:build-macos', ['aarch64-apple-darwin,x86_64-apple-darwin']],
      ['build-pc-app.yml:build-windows', ['x86_64-pc-windows-msvc']],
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
            expect(nextStep?.with?.['cache-bin'], `Expected cache-bin: false on ${key}`).toBe(false);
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
      PATH: `${mock.binDir}:${mock.posixDir}`,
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

  it('skips rustup toolchain install on cache hit with intact target stdlibs and exports Cargo CI env', () => {
    const root = makeTempDir('imcodes-rust-hit-');
    const mock = createMockBinaries({
      root,
      hostTriple: 'x86_64-apple-darwin',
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
      PATH: `${mock.binDir}:${mock.posixDir}`,
    };

    const installRes = runActionScript('install-or-verify', env);
    expect(installRes.status, installRes.stderr).toBe(0);

    const exportRes = runActionScript('export-env', env);
    expect(exportRes.status, exportRes.stderr).toBe(0);

    const calls = readFileSync(mock.logFile, 'utf8');
    expect(calls).not.toContain('rustup toolchain install');
    expect(calls).toContain('rustup default 1.100.1-x86_64-apple-darwin');
    expect(calls).toContain('--print target-libdir --target aarch64-apple-darwin');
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
      hostTriple: 'x86_64-apple-darwin',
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
      PATH: `${mock.binDir}:${mock.posixDir}`,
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
      PATH: `${mock.binDir}:${mock.posixDir}`,
    });

    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(mock.rustupHome, 'toolchains', '1.100.1-x86_64-unknown-linux-gnu', 'corrupt.marker'))).toBe(false);
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('1');
  });

  it('does not treat a cache hit with intact manifest yet missing target stdlib rlibs as ready and heals via reinstall', () => {
    const root = makeTempDir('imcodes-rust-missing-stdlib-');
    const mock = createMockBinaries({
      root,
      hostTriple: 'x86_64-apple-darwin',
      initialToolchain: '1.100.1-x86_64-apple-darwin',
      initialTargets: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
      missingStdlibTarget: 'aarch64-apple-darwin',
      installedAfterSuccess: '1.100.1-x86_64-apple-darwin',
      targetsAfterSuccess: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
    });

    const res = runActionScript('install-or-verify', {
      HOME: root,
      RUSTUP_HOME: mock.rustupHome,
      CARGO_HOME: mock.cargoHome,
      META_RUSTUP_HOME_HOST: mock.rustupHome,
      META_CARGO_HOME_HOST: mock.cargoHome,
      CACHE_HIT: 'true',
      INPUT_TOOLCHAIN: '1.100.1',
      INPUT_TARGETS: 'aarch64-apple-darwin x86_64-apple-darwin',
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      PATH: `${mock.binDir}:${mock.posixDir}`,
    });

    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('1');
    expect(existsSync(join(mock.rustupHome, 'toolchains', '1.100.1-x86_64-apple-darwin', 'lib', 'rustlib', 'aarch64-apple-darwin', 'lib', 'libstd-000.rlib'))).toBe(true);
    expect(readFileSync(join(mock.stateDir, 'default_toolchain'), 'utf8').trim()).toBe('1.100.1-x86_64-apple-darwin');
  });

  it('fails closed when installed target stdlib stays missing after reinstall attempts', () => {
    const root = makeTempDir('imcodes-rust-persist-corrupt-');
    const mock = createMockBinaries({
      root,
      hostTriple: 'x86_64-apple-darwin',
      initialToolchain: '1.100.1-x86_64-apple-darwin',
      initialTargets: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
      missingStdlibTarget: 'aarch64-apple-darwin',
      installedAfterSuccess: '1.100.1-x86_64-apple-darwin',
      targetsAfterSuccess: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
      reinstallOmitsStdTarget: 'aarch64-apple-darwin',
    });

    const res = runActionScript('install-or-verify', {
      HOME: root,
      RUSTUP_HOME: mock.rustupHome,
      CARGO_HOME: mock.cargoHome,
      META_RUSTUP_HOME_HOST: mock.rustupHome,
      META_CARGO_HOME_HOST: mock.cargoHome,
      CACHE_HIT: 'true',
      INPUT_TOOLCHAIN: '1.100.1',
      INPUT_TARGETS: 'aarch64-apple-darwin x86_64-apple-darwin',
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '5',
      PATH: `${mock.binDir}:${mock.posixDir}`,
    });

    expect(res.status).not.toBe(0);
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('5');
    expect(existsSync(join(mock.stateDir, 'default_toolchain'))).toBe(false);
  });

  it('fails closed and emits no GITHUB_OUTPUT when rustup is missing and curl times out 5 times', () => {
    const root = makeTempDir('imcodes-rust-bootstrap-timeout-');
    const posixDir = buildIsolatedPosixBin(root);
    const curlDir = join(root, 'curl-bin');
    const rustupHome = join(root, 'rustup');
    const cargoHome = join(root, 'cargo');
    const githubOutput = join(root, 'github-output.txt');
    const curlAttemptsFile = join(root, 'curl-attempts.txt');

    mkdirSync(curlDir, { recursive: true });
    writeFileSync(curlAttemptsFile, '0');
    writeFileSync(
      join(curlDir, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
n="$(cat ${JSON.stringify(curlAttemptsFile)})"
echo $(( n + 1 )) > ${JSON.stringify(curlAttemptsFile)}
echo "curl: (28) Operation timed out" >&2
exit 28
`,
    );
    chmodSync(join(curlDir, 'curl'), 0o755);

    const res = runActionScript('meta', {
      HOME: root,
      RUSTUP_HOME: rustupHome,
      CARGO_HOME: cargoHome,
      GITHUB_OUTPUT: githubOutput,
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '5',
      PATH: `${curlDir}:${posixDir}`,
    });

    expect(res.status).toBe(28);
    expect(readFileSync(curlAttemptsFile, 'utf8').trim()).toBe('5');
    expect(existsSync(githubOutput)).toBe(false);
  });

  it('fails closed and writes no cache outputs if rustup bootstrap installer exits 0 without creating rustup', () => {
    const root = makeTempDir('imcodes-rust-bootstrap-noop-');
    const posixDir = buildIsolatedPosixBin(root);
    const curlDir = join(root, 'curl-bin');
    const rustupHome = join(root, 'rustup');
    const cargoHome = join(root, 'cargo');
    const githubOutput = join(root, 'github-output.txt');
    const curlAttemptsFile = join(root, 'curl-attempts.txt');

    mkdirSync(curlDir, { recursive: true });
    writeFileSync(curlAttemptsFile, '0');
    writeFileSync(
      join(curlDir, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
n="$(cat ${JSON.stringify(curlAttemptsFile)})"
echo $(( n + 1 )) > ${JSON.stringify(curlAttemptsFile)}
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then shift; out="$1"; fi
  shift || true
done
cat <<'EOF' > "$out"
#!/usr/bin/env sh
exit 0
EOF
chmod +x "$out"
`,
    );
    chmodSync(join(curlDir, 'curl'), 0o755);

    const res = runActionScript('meta', {
      HOME: root,
      RUSTUP_HOME: rustupHome,
      CARGO_HOME: cargoHome,
      GITHUB_OUTPUT: githubOutput,
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '5',
      PATH: `${curlDir}:${posixDir}`,
    });

    expect(res.status).not.toBe(0);
    expect(readFileSync(curlAttemptsFile, 'utf8').trim()).toBe('5');
    expect(existsSync(githubOutput)).toBe(false);
  });

  it('retries rustup bootstrap failures and succeeds when rustup becomes available on attempt 3', () => {
    const root = makeTempDir('imcodes-rust-bootstrap-recover-');
    const posixDir = buildIsolatedPosixBin(root);
    const curlDir = join(root, 'curl-bin');
    const rustupHome = join(root, 'rustup');
    const cargoHome = join(root, 'cargo');
    const githubOutput = join(root, 'github-output.txt');
    const curlAttemptsFile = join(root, 'curl-attempts.txt');

    mkdirSync(curlDir, { recursive: true });
    writeFileSync(curlAttemptsFile, '0');
    writeFileSync(
      join(curlDir, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
n="$(cat ${JSON.stringify(curlAttemptsFile)})"
n=$(( n + 1 ))
echo "$n" > ${JSON.stringify(curlAttemptsFile)}
if [ "$n" -le 2 ]; then
  echo "curl: (28) Operation timed out" >&2
  exit 28
fi
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then shift; out="$1"; fi
  shift || true
done
cat <<'EOF' > "$out"
#!/usr/bin/env sh
set -eu
mkdir -p "$CARGO_HOME/bin"
cat <<'INNER' > "$CARGO_HOME/bin/rustup"
#!/usr/bin/env sh
echo "rustup 1.28.2"
INNER
chmod +x "$CARGO_HOME/bin/rustup"
EOF
chmod +x "$out"
`,
    );
    chmodSync(join(curlDir, 'curl'), 0o755);

    const res = runActionScript('meta', {
      HOME: root,
      RUSTUP_HOME: rustupHome,
      CARGO_HOME: cargoHome,
      GITHUB_OUTPUT: githubOutput,
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '5',
      PATH: `${curlDir}:${posixDir}`,
    });

    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(curlAttemptsFile, 'utf8').trim()).toBe('3');
    expect(readFileSync(githubOutput, 'utf8')).toContain(`toolchain_cache_path=${rustupHome}/toolchains/1.100.1-*\n`);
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
      PATH: `${mock.binDir}:${mock.posixDir}`,
    });

    expect(res.status).not.toBe(0);
    expect(readFileSync(join(mock.stateDir, 'attempts'), 'utf8').trim()).toBe('5');
    expect(existsSync(join(mock.stateDir, 'default_toolchain'))).toBe(false);
  });

  it('re-bootstraps rustup when CARGO_HOME/bin contains dangling cargo/rustc proxies despite another rustup later on PATH', () => {
    const root = makeTempDir('imcodes-rust-dangling-proxy-');
    const posixDir = buildIsolatedPosixBin(root);
    const systemBin = join(root, 'system-bin');
    const curlDir = join(root, 'curl-bin');
    const rustupHome = join(root, 'rustup');
    const cargoHome = join(root, 'cargo');
    const githubOutput = join(root, 'github-output.txt');
    const curlAttemptsFile = join(root, 'curl-attempts.txt');

    mkdirSync(systemBin, { recursive: true });
    mkdirSync(curlDir, { recursive: true });
    mkdirSync(join(cargoHome, 'bin'), { recursive: true });
    writeFileSync(curlAttemptsFile, '0');

    // Simulate Swatinem/rust-cache cleanBin deleting cargo/bin/rustup while leaving dangling symlinks,
    // plus an unrelated dangling symlink pointing into ~/.rustup/toolchains that must NEVER be deleted.
    symlinkSync(join(cargoHome, 'bin', 'rustup'), join(cargoHome, 'bin', 'cargo'));
    symlinkSync(join(cargoHome, 'bin', 'rustup'), join(cargoHome, 'bin', 'rustc'));
    const unrelatedLink = join(cargoHome, 'bin', 'cargo-special');
    const unrelatedTarget = join(rustupHome, 'toolchains', 'nightly', 'bin', 'cargo-special');
    symlinkSync(unrelatedTarget, unrelatedLink);
    const customWrapperLink = join(cargoHome, 'bin', 'rustfmt');
    const customWrapperTarget = join(root, 'custom-wrapper-rustup');
    symlinkSync(customWrapperTarget, customWrapperLink);

    // Secondary rustup later on PATH (e.g. /usr/local/bin/rustup).
    writeFileSync(join(systemBin, 'rustup'), '#!/usr/bin/env sh\necho "rustup 1.28.2"\n');
    chmodSync(join(systemBin, 'rustup'), 0o755);

    writeFileSync(
      join(curlDir, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
n="$(cat ${JSON.stringify(curlAttemptsFile)})"
echo $(( n + 1 )) > ${JSON.stringify(curlAttemptsFile)}
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then shift; out="$1"; fi
  shift || true
done
cat <<'EOF' > "$out"
#!/usr/bin/env sh
set -eu
mkdir -p "$CARGO_HOME/bin"
cat <<'INNER' > "$CARGO_HOME/bin/rustup"
#!/usr/bin/env sh
echo "rustup 1.28.2"
INNER
chmod +x "$CARGO_HOME/bin/rustup"
ln -sf "$CARGO_HOME/bin/rustup" "$CARGO_HOME/bin/cargo"
ln -sf "$CARGO_HOME/bin/rustup" "$CARGO_HOME/bin/rustc"
EOF
chmod +x "$out"
`,
    );
    chmodSync(join(curlDir, 'curl'), 0o755);

    const res = runActionScript('meta', {
      HOME: root,
      RUSTUP_HOME: rustupHome,
      CARGO_HOME: cargoHome,
      GITHUB_OUTPUT: githubOutput,
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '3',
      PATH: `${curlDir}:${systemBin}:${posixDir}`,
    });

    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(curlAttemptsFile, 'utf8').trim()).toBe('1');
    expect(existsSync(join(cargoHome, 'bin', 'rustup'))).toBe(true);
    expect(existsSync(join(cargoHome, 'bin', 'cargo'))).toBe(true);
    expect(execFileSync('readlink', [unrelatedLink], { encoding: 'utf8' }).trim()).toBe(unrelatedTarget);
    expect(execFileSync('readlink', [customWrapperLink], { encoding: 'utf8' }).trim()).toBe(customWrapperTarget);
    expect(readFileSync(githubOutput, 'utf8')).toContain(`toolchain_cache_path=${rustupHome}/toolchains/1.100.1-*\n`);
  });

  it('preserves unrelated dangling symlinks in CARGO_HOME/bin when curl bootstrap fails', () => {
    const root = makeTempDir('imcodes-rust-preserve-links-fail-');
    const posixDir = buildIsolatedPosixBin(root);
    const curlDir = join(root, 'curl-bin');
    const rustupHome = join(root, 'rustup');
    const cargoHome = join(root, 'cargo');
    const curlAttemptsFile = join(root, 'curl-attempts.txt');

    mkdirSync(curlDir, { recursive: true });
    mkdirSync(join(cargoHome, 'bin'), { recursive: true });
    writeFileSync(curlAttemptsFile, '0');

    const cargoProxy = join(cargoHome, 'bin', 'cargo');
    symlinkSync('rustup', cargoProxy);
    const unrelatedLink = join(cargoHome, 'bin', 'cargo-special');
    const unrelatedTarget = join(rustupHome, 'toolchains', 'nightly', 'bin', 'cargo-special');
    symlinkSync(unrelatedTarget, unrelatedLink);

    writeFileSync(
      join(curlDir, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
n="$(cat ${JSON.stringify(curlAttemptsFile)})"
echo $(( n + 1 )) > ${JSON.stringify(curlAttemptsFile)}
exit 22
`,
    );
    chmodSync(join(curlDir, 'curl'), 0o755);

    const res = runActionScript('meta', {
      HOME: root,
      RUSTUP_HOME: rustupHome,
      CARGO_HOME: cargoHome,
      IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
      IMCODES_RUSTUP_MAX_ATTEMPTS: '2',
      PATH: `${curlDir}:${posixDir}`,
    });

    expect(res.status).toBe(22);
    expect(readFileSync(curlAttemptsFile, 'utf8').trim()).toBe('2');
    expect(execFileSync('readlink', [cargoProxy], { encoding: 'utf8' }).trim()).toBe('rustup');
    expect(execFileSync('readlink', [unrelatedLink], { encoding: 'utf8' }).trim()).toBe(unrelatedTarget);
  });

  it('rejects Rosetta x86_64-only rustup on Darwin arm64, bootstraps native arm64, and accepts native/universal binaries', () => {
    const setupDarwinArm64Mocks = (
      root: string,
      opts: {
        existingArchDesc: string;
        installedArchDesc: string;
      },
    ) => {
      const posixDir = buildIsolatedPosixBin(root);
      const darwinDir = join(root, 'darwin-bin');
      const systemBin = join(root, 'system-bin');
      const curlDir = join(root, 'curl-bin');
      const rustupHome = join(root, 'rustup');
      const cargoHome = join(root, 'cargo');
      const githubOutput = join(root, 'github-output.txt');
      const curlAttemptsFile = join(root, 'curl-attempts.txt');
      const archLog = join(root, 'arch.log');
      const fileLog = join(root, 'file.log');

      mkdirSync(darwinDir, { recursive: true });
      mkdirSync(systemBin, { recursive: true });
      mkdirSync(curlDir, { recursive: true });
      mkdirSync(join(rustupHome, 'toolchains'), { recursive: true });
      mkdirSync(join(cargoHome, 'bin'), { recursive: true });
      writeFileSync(curlAttemptsFile, '0');
      writeFileSync(archLog, '');
      writeFileSync(fileLog, '');

      // Mock uname returning Darwin / arm64.
      writeFileSync(
        join(darwinDir, 'uname'),
        `#!/usr/bin/env bash
case "\${1:-}" in
  -s) echo "Darwin" ;;
  -m) echo "arm64" ;;
  *) echo "Darwin" ;;
esac
`,
      );
      chmodSync(join(darwinDir, 'uname'), 0o755);

      // Mock arch -arm64 recording invocation and execing remaining args.
      writeFileSync(
        join(darwinDir, 'arch'),
        `#!/usr/bin/env bash
echo "arch $*" >> ${JSON.stringify(archLog)}
if [ "\${1:-}" = "-arm64" ]; then
  shift
  exec "$@"
fi
exit 1
`,
      );
      chmodSync(join(darwinDir, 'arch'), 0o755);

      // Mock file honoring -b (brief) and -L (dereference), matching macOS/GNU file.
      writeFileSync(
        join(darwinDir, 'file'),
        `#!/usr/bin/env bash
echo "file $*" >> ${JSON.stringify(fileLog)}
brief=0
deref=0
target=""
for arg in "$@"; do
  case "$arg" in
    -b) brief=1 ;;
    -L) deref=1 ;;
    -bL|-Lb) brief=1; deref=1 ;;
    *) target="$arg" ;;
  esac
done
if [ "$deref" -ne 1 ]; then
  if [ "$brief" -eq 1 ]; then
    echo "symbolic link"
  else
    echo "$target: symbolic link"
  fi
  exit 0
fi
if [ "$target" = "${join(cargoHome, 'bin', 'rustup')}" ]; then
  desc="${opts.installedArchDesc}"
else
  desc="${opts.existingArchDesc}"
fi
if [ "$brief" -eq 1 ]; then
  echo "$desc"
else
  echo "$target: $desc"
fi
`,
      );
      chmodSync(join(darwinDir, 'file'), 0o755);

      // Symlinked Homebrew-style rustup on PATH.
      const cellarBin = join(root, 'cellar-rustup');
      writeFileSync(cellarBin, '#!/usr/bin/env sh\necho "rustup 1.28.2"\n');
      chmodSync(cellarBin, 0o755);
      symlinkSync(cellarBin, join(systemBin, 'rustup'));

      writeFileSync(
        join(curlDir, 'curl'),
        `#!/usr/bin/env bash
set -euo pipefail
n="$(cat ${JSON.stringify(curlAttemptsFile)})"
echo $(( n + 1 )) > ${JSON.stringify(curlAttemptsFile)}
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then shift; out="$1"; fi
  shift || true
done
cat <<'EOF' > "$out"
#!/usr/bin/env sh
set -eu
mkdir -p "$CARGO_HOME/bin"
cat <<'INNER' > "$CARGO_HOME/bin/rustup"
#!/usr/bin/env sh
echo "rustup 1.28.2"
INNER
chmod +x "$CARGO_HOME/bin/rustup"
EOF
chmod +x "$out"
`,
      );
      chmodSync(join(curlDir, 'curl'), 0o755);

      return {
        env: {
          HOME: root,
          RUSTUP_HOME: rustupHome,
          CARGO_HOME: cargoHome,
          GITHUB_OUTPUT: githubOutput,
          IMCODES_RUSTUP_RETRY_DELAYS: '0 0 0 0',
          IMCODES_RUSTUP_MAX_ATTEMPTS: '3',
          PATH: `${darwinDir}:${curlDir}:${systemBin}:${posixDir}`,
        },
        cargoHome,
        githubOutput,
        curlAttemptsFile,
        archLog,
        fileLog,
      };
    };

    // Case 1: x86_64-only system rustup -> rejected, bootstrapped with arch -arm64, accepted once native arm64.
    const okRoot = makeTempDir('imcodes-rust-rosetta-heal-');
    const ok = setupDarwinArm64Mocks(okRoot, {
      existingArchDesc: 'Mach-O 64-bit executable x86_64',
      installedArchDesc: 'Mach-O 64-bit executable arm64',
    });
    const okRes = runActionScript('meta', ok.env);
    expect(okRes.status, okRes.stderr).toBe(0);
    expect(readFileSync(ok.curlAttemptsFile, 'utf8').trim()).toBe('1');
    expect(readFileSync(ok.fileLog, 'utf8')).toContain('file -b -L');
    expect(readFileSync(ok.archLog, 'utf8')).toContain('arch -arm64 sh ');
    expect(existsSync(join(ok.cargoHome, 'bin', 'rustup'))).toBe(true);

    // Case 2: bootstrap still produces x86_64-only binary even under a path containing "arm64" -> fails closed.
    const badRoot = makeTempDir('imcodes-rust-runner-arm64-rosetta-fail-');
    const bad = setupDarwinArm64Mocks(badRoot, {
      existingArchDesc: 'Mach-O 64-bit executable x86_64',
      installedArchDesc: 'Mach-O 64-bit executable x86_64',
    });
    const badRes = runActionScript('meta', bad.env);
    expect(badRes.status).not.toBe(0);
    expect(readFileSync(bad.curlAttemptsFile, 'utf8').trim()).toBe('3');
    expect(existsSync(bad.githubOutput)).toBe(false);

    // Case 2b: even if a custom `file` implementation ignores -b and prints "<path>: <desc>" with "arm64" in path,
    // stripping the path prefix must still reject x86_64-only rustup.
    const verboseRoot = makeTempDir('imcodes-rust-runner-arm64-verbose-file-');
    const verbose = setupDarwinArm64Mocks(verboseRoot, {
      existingArchDesc: 'Mach-O 64-bit executable x86_64',
      installedArchDesc: 'Mach-O 64-bit executable x86_64',
    });
    writeFileSync(
      join(verboseRoot, 'darwin-bin', 'file'),
      `#!/usr/bin/env bash
target="\${@: -1}"
echo "$target: Mach-O 64-bit executable x86_64"
`,
    );
    chmodSync(join(verboseRoot, 'darwin-bin', 'file'), 0o755);
    const verboseRes = runActionScript('meta', verbose.env);
    expect(verboseRes.status).not.toBe(0);
    expect(readFileSync(verbose.curlAttemptsFile, 'utf8').trim()).toBe('3');
    expect(existsSync(verbose.githubOutput)).toBe(false);

    // Case 3: universal binary (x86_64 + arm64) -> accepted without re-bootstrapping.
    const uniRoot = makeTempDir('imcodes-rust-universal-');
    const uni = setupDarwinArm64Mocks(uniRoot, {
      existingArchDesc:
        'Mach-O universal binary with 2 architectures: [x86_64:Mach-O 64-bit executable x86_64] [arm64:Mach-O 64-bit executable arm64]',
      installedArchDesc: 'Mach-O 64-bit executable arm64',
    });
    const uniRes = runActionScript('meta', uni.env);
    expect(uniRes.status, uniRes.stderr).toBe(0);
    expect(readFileSync(uni.curlAttemptsFile, 'utf8').trim()).toBe('0');

    // Case 4: native arm64 binary -> accepted without re-bootstrapping.
    const armRoot = makeTempDir('imcodes-rust-arm64-');
    const arm = setupDarwinArm64Mocks(armRoot, {
      existingArchDesc: 'Mach-O 64-bit executable arm64',
      installedArchDesc: 'Mach-O 64-bit executable arm64',
    });
    const armRes = runActionScript('meta', arm.env);
    expect(armRes.status, armRes.stderr).toBe(0);
    expect(readFileSync(arm.curlAttemptsFile, 'utf8').trim()).toBe('0');

    // Case 5: install-or-verify also rejects x86_64-only rustup and bootstraps native arm64.
    const verifyRoot = makeTempDir('imcodes-rust-verify-rosetta-');
    const verify = setupDarwinArm64Mocks(verifyRoot, {
      existingArchDesc: 'Mach-O 64-bit executable x86_64',
      installedArchDesc: 'Mach-O 64-bit executable arm64',
    });
    const verifyRes = runActionScript('install-or-verify', {
      ...verify.env,
      INPUT_TOOLCHAIN: '1.100.1',
      INPUT_TARGETS: 'aarch64-apple-darwin',
    });
    // Bootstrap succeeds with native arm64 rustup (subsequent toolchain install fails cleanly because mock rustup only implements --version).
    expect(verifyRes.status).not.toBe(0);
    expect(readFileSync(verify.curlAttemptsFile, 'utf8').trim()).toBe('1');
    expect(readFileSync(verify.archLog, 'utf8')).toContain('arch -arm64 sh ');
    expect(existsSync(join(verify.cargoHome, 'bin', 'rustup'))).toBe(true);
  });
});
