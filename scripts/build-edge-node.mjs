#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

export const EDGE_TARGETS = {
  'linux-x64': {
    fileName: 'imcodes-edge-linux',
    os: 'linux',
    arch: 'x64',
    rustTriples: ['x86_64-unknown-linux-musl'],
    binName: 'imcodes-edge',
  },
  'linux-arm64': {
    fileName: 'imcodes-edge-linux-arm64',
    os: 'linux',
    arch: 'arm64',
    rustTriples: ['aarch64-unknown-linux-musl'],
    binName: 'imcodes-edge',
  },
  macos: {
    fileName: 'imcodes-edge-macos',
    os: 'mac',
    arch: 'universal',
    rustTriples: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
    binName: 'imcodes-edge',
  },
  'win-x64': {
    fileName: 'imcodes-edge.exe',
    os: 'win',
    arch: 'x64',
    rustTriples: ['x86_64-pc-windows-msvc'],
    gnuFallbackTriple: 'x86_64-pc-windows-gnu',
    binName: 'imcodes-edge.exe',
  },
};

export function detectHostTargetKey() {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'win-x64';
  if (process.arch === 'arm64') return 'linux-arm64';
  return 'linux-x64';
}

function installedRustTargets() {
  try {
    const out = execFileSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' });
    return new Set(
      out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

function runCargoBuild(triple, rustflagsEnv) {
  const args = ['build', '--release', '-p', 'imcodes-edge'];
  if (triple) {
    args.push('--target', triple);
  }
  const env = {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: rustflagsEnv,
  };
  const res = spawnSync('cargo', args, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`cargo build failed for ${triple || 'host'} with exit ${res.status}`);
  }
}

export async function buildEdgeArtifact({
  targetKey = detectHostTargetKey(),
  outDir = join(REPO_ROOT, 'dist-node-exe'),
  version,
  requireUniversal = process.env.IMCODES_REQUIRE_UNIVERSAL === '1',
  tripleOverride,
} = {}) {
  const spec = EDGE_TARGETS[targetKey];
  if (!spec) {
    throw new Error(`Unsupported edge build target: ${targetKey}`);
  }
  const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));
  const buildVersion = version || process.env.IMCODES_BUILD_VERSION || pkg.version;

  const cargoHome = process.env.CARGO_HOME || join(process.env.HOME || '', '.cargo');
  const remapFlags = [
    `--remap-path-prefix=${REPO_ROOT}=/src`,
    ...(cargoHome ? [`--remap-path-prefix=${cargoHome}=/cargo`] : []),
    ...(process.env.CARGO_ENCODED_RUSTFLAGS ? process.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean) : []),
  ];
  const encodedRustflags = remapFlags.join('\x1f');

  await mkdir(outDir, { recursive: true });
  const destPath = join(outDir, spec.fileName);

  if (targetKey === 'macos' && !tripleOverride) {
    const installed = installedRustTargets();
    const bothInstalled = spec.rustTriples.every((t) => installed.has(t));
    if (bothInstalled) {
      const slices = [];
      for (const triple of spec.rustTriples) {
        runCargoBuild(triple, encodedRustflags);
        slices.push(join(REPO_ROOT, 'target', triple, 'release', spec.binName));
      }
      execFileSync('lipo', ['-create', ...slices, '-output', destPath], { stdio: 'inherit' });
    } else if (requireUniversal) {
      throw new Error(
        `Missing universal macOS rustup targets (${spec.rustTriples.join(', ')}); installed: ${[...installed].join(', ')}`,
      );
    } else {
      runCargoBuild(null, encodedRustflags);
      const builtPath = join(REPO_ROOT, 'target', 'release', spec.binName);
      await copyFile(builtPath, destPath);
    }
  } else {
    let chosenTriple = tripleOverride || spec.rustTriples[0];
    const installed = installedRustTargets();
    if (!tripleOverride && !installed.has(chosenTriple)) {
      if (spec.gnuFallbackTriple && installed.has(spec.gnuFallbackTriple)) {
        chosenTriple = spec.gnuFallbackTriple;
      } else if (detectHostTargetKey() === targetKey) {
        chosenTriple = null;
      } else {
        throw new Error(`Rust target ${chosenTriple} is not installed (run rustup target add ${chosenTriple})`);
      }
    }
    runCargoBuild(chosenTriple, encodedRustflags);
    const builtPath = chosenTriple
      ? join(REPO_ROOT, 'target', chosenTriple, 'release', spec.binName)
      : join(REPO_ROOT, 'target', 'release', spec.binName);
    await copyFile(builtPath, destPath);
  }

  const bytes = await readFile(destPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const st = await stat(destPath);
  const manifest = {
    schemaVersion: 1,
    build: {
      version: buildVersion,
    },
    artifact: {
      fileName: spec.fileName,
      os: spec.os,
      arch: spec.arch,
      abiProfile: 'edge',
      size: st.size,
      sha256,
    },
  };
  const manifestPath = `${destPath}.manifest.json`;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { artifactPath: destPath, manifestPath, manifest };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      opts.targetKey = argv[++i];
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      opts.outDir = resolve(argv[++i]);
    } else if (arg === '--version' && i + 1 < argv.length) {
      opts.version = argv[++i];
    } else if (arg === '--rust-triple' && i + 1 < argv.length) {
      opts.tripleOverride = argv[++i];
    } else if (arg === '--require-universal') {
      opts.requireUniversal = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build-edge-node.mjs [--target linux-x64|linux-arm64|macos|win-x64] [--out-dir DIR] [--version VER] [--rust-triple TRIPLE] [--require-universal]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  buildEdgeArtifact(parseCliArgs(process.argv.slice(2)))
    .then(({ artifactPath, manifestPath, manifest }) => {
      console.log(JSON.stringify({ ok: true, artifactPath, manifestPath, size: manifest.artifact.size, sha256: manifest.artifact.sha256 }, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
