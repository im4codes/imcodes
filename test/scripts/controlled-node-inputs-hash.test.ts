import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileSharedFileTextMatcher } from './shared-boundary-matcher.js';
// @ts-expect-error ESM script module
import {
  collectControlledNodeInputFiles,
  compareControlledNodeInputsHash,
  computeControlledNodeInputsHash,
  CONTROLLED_NODE_EXCLUDED_SHARED_FILES,
  CONTROLLED_NODE_INPUT_DIRS,
  CONTROLLED_NODE_INPUT_FILES,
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

  it('excludes verified web/server-only shared modules and guards against direct or transitive imports (value and type)', () => {
    const jsLikeRe = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;
    const textLikeRe = /\.(?:json|rs|c|cc|cpp|h|hpp|m|mm|swift|cs|sh|ps1|yml|yaml|toml|gradle|xml|html|md|txt)$/i;
    const skipDirs = new Set(['node_modules', '.git', 'dist', 'target', '.build', '.gradle', 'coverage', 'test', 'tests', '__tests__']);

    const walkFiles = (repoRoot: string, relDir: string, out: string[] = []): string[] => {
      const absDir = join(repoRoot, relDir);
      if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return out;
      for (const entry of readdirSync(absDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) walkFiles(repoRoot, `${relDir}/${entry.name}`, out);
        } else if (entry.isFile() && !/\.(?:test|spec)\.[^/]+$/i.test(entry.name)) {
          out.push(`${relDir}/${entry.name}`);
        }
      }
      return out;
    };

    const collectAstSpecs = (repoRoot: string, relFile: string): string[] => {
      const code = readFileSync(join(repoRoot, relFile), 'utf8');
      const sf = ts.createSourceFile(relFile, code, ts.ScriptTarget.Latest, true);
      const specs: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specs.push(node.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          specs.push(node.moduleSpecifier.text);
        } else if (ts.isCallExpression(node)) {
          if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
            specs.push(node.arguments[0].text);
          } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
            specs.push(node.arguments[0].text);
          } else {
            const strArgs = node.arguments.filter(ts.isStringLiteral).map((arg) => arg.text);
            const sharedIdx = strArgs.indexOf('shared');
            if (sharedIdx >= 0 && sharedIdx + 1 < strArgs.length) {
              specs.push(`shared/${strArgs.slice(sharedIdx + 1).join('/')}`);
            }
          }
        } else if (ts.isStringLiteralLike(node) && (node.text.includes('shared/') || node.text.startsWith('@shared/'))) {
          specs.push(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return specs;
    };

    const findBoundaryViolations = (
      repoRoot: string,
      coveredRootFiles: string[],
      retainedSharedFiles: string[],
      allSharedFiles: string[],
      excludedSet: Set<string>,
    ): string[] => {
      const sharedSet = new Set(allSharedFiles);
      const resolveSharedSpec = (fromFile: string, spec: string): string[] => {
        const candidates: string[] = [];
        if (spec.startsWith('@shared/')) {
          const sub = spec.slice('@shared/'.length).replace(/\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/, '');
          candidates.push(`shared/${sub}.ts`, `shared/${sub}.tsx`, `shared/${sub}.json`, `shared/${sub}`);
        } else if (spec.includes('shared/')) {
          const tail = spec.slice(spec.indexOf('shared/') + 'shared/'.length);
          const sub = tail.replace(/\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/, '');
          candidates.push(`shared/${tail}`, `shared/${sub}.ts`, `shared/${sub}.tsx`, `shared/${sub}.json`);
        } else if (fromFile.startsWith('shared/') && (spec.startsWith('./') || spec.startsWith('../'))) {
          const norm = posix.normalize(posix.join(posix.dirname(fromFile), spec));
          const sub = norm.replace(/\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/, '');
          candidates.push(norm, `${sub}.ts`, `${sub}.tsx`, `${sub}.json`);
        }
        return candidates.filter((candidate) => sharedSet.has(candidate));
      };

      const violations: string[] = [];
      const reachable = new Set<string>(retainedSharedFiles);
      const textMatchers = allSharedFiles.map((candidate) => ({
        candidate,
        matches: compileSharedFileTextMatcher(candidate),
      }));
      for (const rootFile of coveredRootFiles) {
        if (jsLikeRe.test(rootFile)) {
          for (const spec of collectAstSpecs(repoRoot, rootFile)) {
            for (const target of resolveSharedSpec(rootFile, spec)) {
              if (excludedSet.has(target)) violations.push(`${rootFile} -> ${target}`);
              reachable.add(target);
            }
          }
        } else if (textLikeRe.test(rootFile)) {
          const text = readFileSync(join(repoRoot, rootFile), 'utf8');
          for (const { candidate, matches } of textMatchers) {
            if (matches(text)) {
              if (excludedSet.has(candidate)) violations.push(`${rootFile} -> ${candidate}`);
              reachable.add(candidate);
            }
          }
        }
      }

      const queue = [...reachable];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (!jsLikeRe.test(current)) continue;
        for (const spec of collectAstSpecs(repoRoot, current)) {
          for (const target of resolveSharedSpec(current, spec)) {
            if (excludedSet.has(target)) violations.push(`${current} -> ${target}`);
            if (!reachable.has(target)) {
              reachable.add(target);
              queue.push(target);
            }
          }
        }
      }
      return violations;
    };

    const allSharedFiles = walkFiles(REPO_ROOT, 'shared');
    const sharedSet = new Set(allSharedFiles);
    const excludedSet = CONTROLLED_NODE_EXCLUDED_SHARED_FILES as Set<string>;
    expect(excludedSet.size).toBeGreaterThanOrEqual(35);
    expect(excludedSet.has('shared/live-activity.ts')).toBe(true);
    expect(excludedSet.has('shared/workspace-aggregate.ts')).toBe(true);

    const collectedFiles = collectControlledNodeInputFiles(REPO_ROOT);
    const collected = new Set(collectedFiles);
    expect(collected.has('shared/aidesk-local-ui-i18n.h')).toBe(true);
    expect(collected.has('shared/controlled-node-abi-profiles.json')).toBe(true);
    expect(collected.has('shared/controlled-node-capabilities.ts')).toBe(true);
    expect(collected.has('shared/machine-terminal.ts')).toBe(true);
    expect(collected.has('shared/aidesk-favicon-generated.ts')).toBe(true);
    expect(collected.has('shared/enterprise-contract.ts')).toBe(true);

    for (const rel of excludedSet) {
      expect(rel.startsWith('shared/')).toBe(true);
      expect(rel.endsWith('.ts')).toBe(true);
      expect(sharedSet.has(rel)).toBe(true);
      expect(collected.has(rel)).toBe(false);
    }

    const coveredRoots = [
      ...(CONTROLLED_NODE_INPUT_DIRS as readonly string[]).filter((d) => d !== 'shared').flatMap((d) => walkFiles(REPO_ROOT, d)),
      ...(CONTROLLED_NODE_INPUT_FILES as readonly string[]).filter((f) => existsSync(join(REPO_ROOT, f)) && statSync(join(REPO_ROOT, f)).isFile()),
      ...walkFiles(REPO_ROOT, 'apps/pc-app/src'),
      ...walkFiles(REPO_ROOT, 'apps/pc-app/scripts'),
    ];
    const retainedShared = collectedFiles.filter((file) => file.startsWith('shared/'));

    expect(findBoundaryViolations(REPO_ROOT, coveredRoots, retainedShared, allSharedFiles, excludedSet)).toEqual([]);

    // Counterexample: type-only imports (`import type`) across the exclusion boundary must also fail the guard
    const tempRoot = createFixtureRepo();
    writeFileSync(join(tempRoot, 'shared/excluded-target.ts'), 'export interface ExcludedType { ok: boolean }\n', 'utf8');
    writeFileSync(
      join(tempRoot, 'shared/controlled-node-abi.ts'),
      'import type { ExcludedType } from "./excluded-target.js";\nexport const abi: ExcludedType = { ok: true };\n',
      'utf8',
    );
    const fakeViolations = findBoundaryViolations(
      tempRoot,
      ['src/index.ts'],
      ['shared/controlled-node-abi.ts'],
      ['shared/controlled-node-abi.ts', 'shared/excluded-target.ts'],
      new Set(['shared/excluded-target.ts']),
    );
    expect(fakeViolations).toContain('shared/controlled-node-abi.ts -> shared/excluded-target.ts');

    // Counterexample: text files referencing a prefix-sharing sibling must not false-match an excluded module,
    // while an actual text reference to the excluded module (with or without extension) must still fail.
    writeFileSync(join(tempRoot, 'shared/excluded-target-p2p-protocol.json'), '{"ok":true}\n', 'utf8');
    writeFileSync(
      join(tempRoot, 'crates/imcodes-edge/build.rs'),
      '// Auto-generated from shared/excluded-target-p2p-protocol.json by build.rs.\nfn main() {}\n',
      'utf8',
    );
    const siblingOnlyViolations = findBoundaryViolations(
      tempRoot,
      ['crates/imcodes-edge/build.rs'],
      ['shared/excluded-target-p2p-protocol.json'],
      ['shared/excluded-target.ts', 'shared/excluded-target-p2p-protocol.json'],
      new Set(['shared/excluded-target.ts']),
    );
    expect(siblingOnlyViolations).toEqual([]);

    writeFileSync(
      join(tempRoot, 'crates/imcodes-edge/build.rs'),
      '// Reads shared/excluded-target.js directly.\nfn main() {}\n',
      'utf8',
    );
    const directTextViolations = findBoundaryViolations(
      tempRoot,
      ['crates/imcodes-edge/build.rs'],
      ['shared/excluded-target-p2p-protocol.json'],
      ['shared/excluded-target.ts', 'shared/excluded-target-p2p-protocol.json'],
      new Set(['shared/excluded-target.ts']),
    );
    expect(directTextViolations).toContain('crates/imcodes-edge/build.rs -> shared/excluded-target.ts');

    // Counterexample: extensionless specifier, Windows path separator, nested shared subdir, and non-matching `.tsx`/suffixes
    const tsMatcher = compileSharedFileTextMatcher('shared/live-control.ts');
    expect(tsMatcher('// Auto-generated from shared/live-control-p2p-protocol.json by build.rs.')).toBe(false);
    expect(tsMatcher('import "shared/live-control-p2p.js"')).toBe(false);
    expect(tsMatcher('import "shared/live-control.tsx"')).toBe(false);
    expect(tsMatcher('import "shared/live-control.json"')).toBe(false);
    expect(tsMatcher('import "shared/live-control"')).toBe(true);
    expect(tsMatcher('import "../shared/live-control.js"')).toBe(true);
    expect(tsMatcher('Get-Content shared\\live-control.ts')).toBe(true);
    expect(tsMatcher('See shared/live-control.ts.')).toBe(true);

    const nestedMatcher = compileSharedFileTextMatcher('shared/logging/redact.ts');
    expect(nestedMatcher('use shared/logging/redact-extra.ts')).toBe(false);
    expect(nestedMatcher('use shared/logging/redact.js')).toBe(true);
    expect(nestedMatcher('use shared\\logging\\redact')).toBe(true);
  });

  it('keeps hash unchanged when excluded shared modules change while hashing native headers and used shared files', () => {
    const root = createFixtureRepo();
    const extraFiles: Record<string, string> = {
      'shared/aidesk-local-ui-i18n.h': '#define UI_STR "v1"\n',
      'shared/live-activity.ts': 'export const la = 1;\n',
      'shared/workspace-aggregate.ts': 'export const wa = 1;\n',
    };
    for (const [rel, content] of Object.entries(extraFiles)) {
      writeFileSync(join(root, rel), content, 'utf8');
    }

    const collected = collectControlledNodeInputFiles(root);
    expect(collected).toContain('shared/aidesk-local-ui-i18n.h');
    expect(collected).toContain('shared/controlled-node-abi.ts');
    expect(collected).not.toContain('shared/live-activity.ts');
    expect(collected).not.toContain('shared/workspace-aggregate.ts');

    const baseline = computeControlledNodeInputsHash({ repoRoot: root });
    writeFileSync(join(root, 'shared/live-activity.ts'), 'export const la = 2;\n', 'utf8');
    writeFileSync(join(root, 'shared/workspace-aggregate.ts'), 'export const wa = 2;\n', 'utf8');
    expect(computeControlledNodeInputsHash({ repoRoot: root })).toBe(baseline);

    writeFileSync(join(root, 'shared/aidesk-local-ui-i18n.h'), '#define UI_STR "v2"\n', 'utf8');
    expect(computeControlledNodeInputsHash({ repoRoot: root })).not.toBe(baseline);
  });
});
