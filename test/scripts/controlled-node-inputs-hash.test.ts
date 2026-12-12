import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error ESM script module
import {
  collectControlledNodeInputFiles,
  compareControlledNodeInputsHash,
  computeControlledNodeInputsHash,
  REPO_ROOT,
} from '../../scripts/controlled-node-inputs-hash.mjs';

const tempDirs: string[] = [];

function createFixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'imcodes-ctrl-hash-'));
  tempDirs.push(root);
  const files: Record<string, string> = {
    'src/index.ts': 'export const idx = 1;\n',
    'src/config.ts': 'export const cfg = 1;\n',
    'src/daemon/service.ts': 'export const svc = 1;\n',
    'src/node/client.ts': 'export const node = 1;\n',
    'src/agent/session-manager.ts': 'export const sm = 1;\n',
    'src/util/daemon.ts': 'export const util = 1;\n',
    'src/context/store.ts': 'export const ctx = 1;\n',
    'src/store/db.ts': 'export const db = 1;\n',
    'shared/controlled-node-abi.ts': 'export const abi = 1;\n',
    'native/macos-node/imcodes-node.entitlements': '<plist/>\n',
    'crates/imcodes-edge/src/main.rs': 'fn main() {}\n',
    'Cargo.toml': '[workspace]\n',
    'Cargo.lock': '# lock\n',
    'package.json': '{"name":"imcodes","version":"0.1.2"}\n',
    'package-lock.json': '{"lockfileVersion":3}\n',
    '.cargo/config.toml': '[target.x86_64-pc-windows-msvc]\nrustflags = []\n',
    '.github/workflows/ci.yml': 'name: CI\nenv:\n  NODE_VERSION_PRIMARY: "24"\n',
    '.github/actions/build-aidesk-ui/action.yml': 'name: build-aidesk-ui\n',
    'config/default.yaml': 'daemon:\n  pollInterval: 1000\n',
    'bin/imcodes-launch.sh': '#!/bin/sh\n',
    'scripts/build-node-exe.mjs': 'export {};\n',
    'scripts/ci-apt-hardening.sh': '#!/bin/bash\n',
    'scripts/ci-npm-ci.sh': '#!/bin/bash\nnpm ci\n',
    'scripts/ci-retry.sh': '#!/bin/bash\n',
    'scripts/controlled-node-image-bundle.mjs': 'export {};\n',
    // Must be excluded from controlled-node hash:
    'src/daemon/service.test.ts': 'test();\n',
    'shared/controlled-node-abi.spec.ts': 'spec();\n',
    'crates/imcodes-edge/target/release/imcodes-edge': 'binary-cache\n',
    'native/macos-node/.build/out.o': 'obj\n',
    'web/src/App.tsx': 'export const App = () => null;\n',
    'web/test/app.test.tsx': 'test();\n',
    'server/src/index.ts': 'export const srv = 1;\n',
    'apps/pc-app/src/main.ts': 'export const pc = 1;\n',
    'landing/index.html': '<html></html>\n',
    'docs/guide.md': '# doc\n',
    'test/node/foo.test.ts': 'test();\n',
    'README.md': '# README\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('controlled-node-inputs-hash', () => {
  it('hashes only controlled-node/edge/native inputs and ignores web, server, pc-app, landing, docs, tests, and target caches', () => {
    const root = createFixtureRepo();
    const collected = collectControlledNodeInputFiles(root);
    expect(collected).toEqual([
      '.cargo/config.toml',
      '.github/actions/build-aidesk-ui/action.yml',
      '.github/workflows/ci.yml',
      'Cargo.lock',
      'Cargo.toml',
      'bin/imcodes-launch.sh',
      'config/default.yaml',
      'crates/imcodes-edge/src/main.rs',
      'native/macos-node/imcodes-node.entitlements',
      'package-lock.json',
      'package.json',
      'scripts/build-node-exe.mjs',
      'scripts/ci-apt-hardening.sh',
      'scripts/ci-npm-ci.sh',
      'scripts/ci-retry.sh',
      'scripts/controlled-node-image-bundle.mjs',
      'shared/controlled-node-abi.ts',
      'src/agent/session-manager.ts',
      'src/config.ts',
      'src/context/store.ts',
      'src/daemon/service.ts',
      'src/index.ts',
      'src/node/client.ts',
      'src/store/db.ts',
      'src/util/daemon.ts',
    ]);

    const baseline = computeControlledNodeInputsHash({ repoRoot: root });
    expect(baseline).toMatch(/^[0-9a-f]{64}$/);
    expect(computeControlledNodeInputsHash({ repoRoot: root })).toBe(baseline);

    // Excluded files leave hash unchanged
    writeFileSync(join(root, 'web/src/App.tsx'), 'export const App = () => "ui";\n', 'utf8');
    writeFileSync(join(root, 'server/src/index.ts'), 'export const srv = 2;\n', 'utf8');
    writeFileSync(join(root, 'apps/pc-app/src/main.ts'), 'export const pc = 2;\n', 'utf8');
    writeFileSync(join(root, 'landing/index.html'), '<html>v2</html>\n', 'utf8');
    writeFileSync(join(root, 'docs/guide.md'), '# updated\n', 'utf8');
    writeFileSync(join(root, 'test/node/foo.test.ts'), 'test("changed");\n', 'utf8');
    writeFileSync(join(root, 'src/daemon/service.test.ts'), 'test("changed");\n', 'utf8');
    writeFileSync(join(root, 'shared/controlled-node-abi.spec.ts'), 'spec("changed");\n', 'utf8');
    writeFileSync(join(root, 'crates/imcodes-edge/target/release/imcodes-edge'), 'mutated\n', 'utf8');
    writeFileSync(join(root, 'native/macos-node/.build/out.o'), 'mutated\n', 'utf8');
    writeFileSync(join(root, 'README.md'), '# Updated README\n', 'utf8');
    expect(computeControlledNodeInputsHash({ repoRoot: root })).toBe(baseline);

    // Modifying or deleting tracked runtime inputs changes hash
    writeFileSync(join(root, 'crates/imcodes-edge/src/main.rs'), 'fn main() { println!("hi"); }\n', 'utf8');
    const afterRust = computeControlledNodeInputsHash({ repoRoot: root });
    expect(afterRust).not.toBe(baseline);

    writeFileSync(join(root, 'src/daemon/service.ts'), 'export const svc = 2;\n', 'utf8');
    const afterDaemon = computeControlledNodeInputsHash({ repoRoot: root });
    expect(afterDaemon).not.toBe(afterRust);

    rmSync(join(root, 'src/util/daemon.ts'));
    const afterDelete = computeControlledNodeInputsHash({ repoRoot: root });
    expect(afterDelete).not.toBe(afterDaemon);

    // Modifying CI build recipes, Cargo config, dependency install scripts, or runtime config/bin changes hash
    writeFileSync(join(root, '.github/workflows/ci.yml'), 'name: CI\nenv:\n  NODE_VERSION_PRIMARY: "25"\n', 'utf8');
    const afterCi = computeControlledNodeInputsHash({ repoRoot: root });
    expect(afterCi).not.toBe(afterDelete);

    writeFileSync(join(root, 'scripts/ci-npm-ci.sh'), '#!/bin/bash\nnpm ci --offline\n', 'utf8');
    const afterNpmCi = computeControlledNodeInputsHash({ repoRoot: root });
    expect(afterNpmCi).not.toBe(afterCi);

    writeFileSync(join(root, '.cargo/config.toml'), '[target.x86_64-pc-windows-msvc]\nrustflags = ["-C", "opt-level=3"]\n', 'utf8');
    const afterCargo = computeControlledNodeInputsHash({ repoRoot: root });
    expect(afterCargo).not.toBe(afterNpmCi);

    writeFileSync(join(root, 'config/default.yaml'), 'daemon:\n  pollInterval: 2000\n', 'utf8');
    expect(computeControlledNodeInputsHash({ repoRoot: root })).not.toBe(afterCargo);
  });

  it('compares local hash against remote controlled-node-meta.json and fails open on missing/invalid/malformed metadata', async () => {
    const root = createFixtureRepo();
    const localHash = computeControlledNodeInputsHash({ repoRoot: root });
    const commit = 'b'.repeat(40);
    const bundleSha = 'c'.repeat(64);

    const match = await compareControlledNodeInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/meta/controlled-node-meta.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          inputHash: localHash.toUpperCase(),
          version: '2026.12.9001-dev.12',
          sourceCommit: commit.toUpperCase(),
          bundleFilename: 'controlled-node-image-bundle.tar.gz',
          bundleSha256: bundleSha.toUpperCase(),
          bundleSizeBytes: 123456,
        }),
      })) as unknown as typeof fetch,
    });
    expect(match).toEqual({
      changed: false,
      localHash,
      remoteHash: localHash,
      remoteVersion: '2026.12.9001-dev.12',
      remoteSourceCommit: commit,
      remoteBundleFilename: 'controlled-node-image-bundle.tar.gz',
      remoteBundleSha256: bundleSha,
      remoteBundleSizeBytes: 123456,
      remoteBundleUrl: 'https://dl.im.codes/dev/meta/controlled-node-image-bundle.tar.gz',
    });

    const mismatch = await compareControlledNodeInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/meta/controlled-node-meta.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          inputHash: 'd'.repeat(64),
          version: '2026.12.9001-dev.12',
          sourceCommit: commit,
          bundleFilename: 'controlled-node-image-bundle.tar.gz',
          bundleSha256: bundleSha,
          bundleSizeBytes: 123456,
        }),
      })) as unknown as typeof fetch,
    });
    expect(mismatch.changed).toBe(true);
    expect(mismatch.remoteHash).toBe('d'.repeat(64));

    // Malformed bundleFilename (path traversal) or wrong schemaVersion fails open
    const unsafeFilename = await compareControlledNodeInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/meta/controlled-node-meta.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          inputHash: localHash,
          version: '2026.12.9001-dev.12',
          sourceCommit: commit,
          bundleFilename: '../evil.tar.gz',
          bundleSha256: bundleSha,
          bundleSizeBytes: 123456,
        }),
      })) as unknown as typeof fetch,
    });
    expect(unsafeFilename.changed).toBe(true);
    expect(unsafeFilename.remoteBundleUrl).toBeNull();

    const wrongSchema = await compareControlledNodeInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/meta/controlled-node-meta.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          schemaVersion: 99,
          inputHash: localHash,
          version: '2026.12.9001-dev.12',
          sourceCommit: commit,
          bundleFilename: 'controlled-node-image-bundle.tar.gz',
          bundleSha256: bundleSha,
          bundleSizeBytes: 123456,
        }),
      })) as unknown as typeof fetch,
    });
    expect(wrongSchema.changed).toBe(true);

    const notFound = await compareControlledNodeInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/meta/controlled-node-meta.json',
      fetchFn: vi.fn(async () => ({ ok: false, status: 404 })) as unknown as typeof fetch,
    });
    expect(notFound.changed).toBe(true);
    expect(notFound.remoteHash).toBeNull();

    const networkErr = await compareControlledNodeInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/meta/controlled-node-meta.json',
      fetchFn: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(networkErr.changed).toBe(true);
    expect(networkErr.remoteHash).toBeNull();
  });

  it('runs cleanly as CLI against real repository root', () => {
    const scriptPath = resolve(REPO_ROOT, 'scripts/controlled-node-inputs-hash.mjs');
    const stdoutHash = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' }).trim();
    expect(stdoutHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stdoutHash).toBe(computeControlledNodeInputsHash({ repoRoot: REPO_ROOT }));

    const compareStdout = execFileSync(
      process.execPath,
      [scriptPath, '--compare-url', ''],
      { encoding: 'utf8' },
    ).trim();
    const parsed = JSON.parse(compareStdout);
    expect(parsed.changed).toBe(true);
    expect(parsed.localHash).toBe(stdoutHash);
  });
});
