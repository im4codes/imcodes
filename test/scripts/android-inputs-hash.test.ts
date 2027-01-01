import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileSharedFileTextMatcher } from './shared-boundary-matcher.js';
// @ts-expect-error ESM script module
import {
  ANDROID_EXCLUDED_SHARED_FILES,
  ANDROID_INPUT_DIRS,
  ANDROID_INPUT_FILES,
  collectAndroidInputFiles,
  compareAndroidInputsHash,
  computeAndroidInputsHash,
  REPO_ROOT,
} from '../../scripts/android-inputs-hash.mjs';

const tempDirs: string[] = [];

function createFixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'imcodes-android-hash-'));
  tempDirs.push(root);
  const files: Record<string, string> = {
    'web/src/app.tsx': 'export const app = 1;\n',
    'web/public/icon.png': 'png\n',
    'web/scripts/build.mjs': 'export {};\n',
    'web/plugins/speech.ts': 'export {};\n',
    'web/patches/cap.patch': 'diff\n',
    'web/android/app/build.gradle': 'versionCode 1\nversionName "1.0.0"\n',
    'web/android/build.gradle': '// root\n',
    'web/index.html': '<html></html>\n',
    'web/package.json': '{"name":"imcodes-web"}\n',
    'web/package-lock.json': '{"lockfileVersion":3}\n',
    'web/tsconfig.json': '{}\n',
    'web/capacitor.config.ts': 'export default {};\n',
    'web/vite.config.ts': 'export default {};\n',
    'shared/locale-default-servers.ts': 'export const locales = [];\n',
    'package.json': '{"name":"imcodes"}\n',
    'package-lock.json': '{"lockfileVersion":3}\n',
    '.github/workflows/ci.yml': 'name: CI\nenv:\n  NODE_VERSION_PRIMARY: "24"\n',
    'scripts/ci-npm-ci.sh': '#!/bin/bash\nnpm ci\n',
    'scripts/ci-retry.sh': '#!/bin/bash\n',
    // Must be excluded from Android build hash:
    'web/test/app-shell.test.tsx': 'test();\n',
    'web/src/components/ChatView.test.tsx': 'test();\n',
    'web/e2e/smoke.spec.ts': 'spec();\n',
    'web/docs/notes.md': '# notes\n',
    'web/android/app/build/outputs/apk/app.apk': 'apk-output\n',
    'web/android/.gradle/cache.bin': 'gradle-cache\n',
    'web/android/app/src/main/assets/public/index.html': 'generated-cap-sync\n',
    'web/android/app/google-services.json': '{"secret":true}\n',
    'web/android/app/release.keystore': 'keystore-bytes\n',
    'src/daemon/service.ts': 'export const daemon = 1;\n',
    'server/src/index.ts': 'export const srv = 1;\n',
    'crates/imcodes-edge/src/main.rs': 'fn main() {}\n',
    'apps/pc-app/src/main.ts': 'export const pc = 1;\n',
    'test/node/unit.test.ts': 'test();\n',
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

describe('android-inputs-hash', () => {
  it('hashes only APK build inputs and excludes tests, server, daemon, docs, and generated Android build outputs', () => {
    const root = createFixtureRepo();
    const collected = collectAndroidInputFiles(root);
    expect(collected).toEqual([
      '.github/workflows/ci.yml',
      'package-lock.json',
      'package.json',
      'scripts/ci-npm-ci.sh',
      'scripts/ci-retry.sh',
      'shared/locale-default-servers.ts',
      'web/android/app/build.gradle',
      'web/android/build.gradle',
      'web/capacitor.config.ts',
      'web/index.html',
      'web/package-lock.json',
      'web/package.json',
      'web/patches/cap.patch',
      'web/plugins/speech.ts',
      'web/public/icon.png',
      'web/scripts/build.mjs',
      'web/src/app.tsx',
      'web/tsconfig.json',
      'web/vite.config.ts',
    ]);

    const baseline = computeAndroidInputsHash({ repoRoot: root });
    expect(baseline).toMatch(/^[0-9a-f]{64}$/);
    expect(computeAndroidInputsHash({ repoRoot: root, extraSeed: '' })).toBe(baseline);

    // Excluded files do not change the hash
    writeFileSync(join(root, 'web/test/app-shell.test.tsx'), 'test("v2");\n', 'utf8');
    writeFileSync(join(root, 'web/src/components/ChatView.test.tsx'), 'test("v2");\n', 'utf8');
    writeFileSync(join(root, 'web/e2e/smoke.spec.ts'), 'spec("v2");\n', 'utf8');
    writeFileSync(join(root, 'web/docs/notes.md'), '# changed\n', 'utf8');
    writeFileSync(join(root, 'web/android/app/build/outputs/apk/app.apk'), 'mutated\n', 'utf8');
    writeFileSync(join(root, 'web/android/.gradle/cache.bin'), 'mutated\n', 'utf8');
    writeFileSync(join(root, 'web/android/app/src/main/assets/public/index.html'), 'mutated\n', 'utf8');
    writeFileSync(join(root, 'web/android/app/google-services.json'), '{"secret":"other"}\n', 'utf8');
    writeFileSync(join(root, 'web/android/app/release.keystore'), 'other-keystore\n', 'utf8');
    writeFileSync(join(root, 'src/daemon/service.ts'), 'export const daemon = 2;\n', 'utf8');
    writeFileSync(join(root, 'server/src/index.ts'), 'export const srv = 2;\n', 'utf8');
    writeFileSync(join(root, 'crates/imcodes-edge/src/main.rs'), 'fn main() { /* v2 */ }\n', 'utf8');
    writeFileSync(join(root, 'apps/pc-app/src/main.ts'), 'export const pc = 2;\n', 'utf8');
    writeFileSync(join(root, 'README.md'), '# Changed README\n', 'utf8');
    expect(computeAndroidInputsHash({ repoRoot: root })).toBe(baseline);

    // Extra seed (IMCODES_LOCALE_DEFAULT_SERVERS) changes the hash cleanly
    const withSeed = computeAndroidInputsHash({ repoRoot: root, extraSeed: 'zh-CN=https://a.example' });
    expect(withSeed).not.toBe(baseline);

    // Modifying, deleting, or renaming APK inputs changes hash
    writeFileSync(join(root, 'web/src/app.tsx'), 'export const app = 2;\n', 'utf8');
    const afterWebSrc = computeAndroidInputsHash({ repoRoot: root });
    expect(afterWebSrc).not.toBe(baseline);

    writeFileSync(join(root, 'web/android/app/build.gradle'), 'versionCode 2\nversionName "1.0.0"\n', 'utf8');
    const afterGradle = computeAndroidInputsHash({ repoRoot: root });
    expect(afterGradle).not.toBe(afterWebSrc);

    rmSync(join(root, 'web/patches/cap.patch'));
    const afterDelete = computeAndroidInputsHash({ repoRoot: root });
    expect(afterDelete).not.toBe(afterGradle);

    // Modifying CI build recipes or dependency/retry scripts changes Android hash
    writeFileSync(join(root, '.github/workflows/ci.yml'), 'name: CI\nenv:\n  NODE_VERSION_PRIMARY: "25"\n', 'utf8');
    const afterCi = computeAndroidInputsHash({ repoRoot: root });
    expect(afterCi).not.toBe(afterDelete);

    writeFileSync(join(root, 'scripts/ci-npm-ci.sh'), '#!/bin/bash\nnpm ci --offline\n', 'utf8');
    const afterNpmCi = computeAndroidInputsHash({ repoRoot: root });
    expect(afterNpmCi).not.toBe(afterCi);

    writeFileSync(join(root, 'scripts/ci-retry.sh'), '#!/bin/bash\nexit 0\n', 'utf8');
    expect(computeAndroidInputsHash({ repoRoot: root })).not.toBe(afterNpmCi);
  });

  it('compares local hash against remote android/latest.json and fails open when inputHash is absent or unreachable', async () => {
    const root = createFixtureRepo();
    const localHash = computeAndroidInputsHash({ repoRoot: root });

    const match = await compareAndroidInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/master/android/latest.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          tag: 'android-v1.0.0-abc1234',
          version: '1.0.0',
          inputHash: localHash.toUpperCase(),
        }),
      })) as unknown as typeof fetch,
    });
    expect(match).toEqual({
      changed: false,
      localHash,
      remoteHash: localHash,
      remoteTag: 'android-v1.0.0-abc1234',
      remoteVersion: '1.0.0',
    });

    // Legacy latest.json without inputHash fails open
    const legacyNoHash = await compareAndroidInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/master/android/latest.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({ schemaVersion: 1, tag: 'android-v1.0.0-old', version: '1.0.0' }),
      })) as unknown as typeof fetch,
    });
    expect(legacyNoHash).toEqual({
      changed: true,
      localHash,
      remoteHash: null,
      remoteTag: null,
      remoteVersion: null,
    });

    const mismatch = await compareAndroidInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/master/android/latest.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({ inputHash: 'e'.repeat(64), tag: 'old', version: '0.9.0' }),
      })) as unknown as typeof fetch,
    });
    expect(mismatch.changed).toBe(true);
    expect(mismatch.remoteHash).toBe('e'.repeat(64));

    const notFound = await compareAndroidInputsHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/master/android/latest.json',
      fetchFn: vi.fn(async () => ({ ok: false, status: 404 })) as unknown as typeof fetch,
    });
    expect(notFound.changed).toBe(true);
    expect(notFound.remoteHash).toBeNull();
  });

  it('runs cleanly as CLI against real repository root', () => {
    const scriptPath = resolve(REPO_ROOT, 'scripts/android-inputs-hash.mjs');
    const stdoutHash = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' }).trim();
    expect(stdoutHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stdoutHash).toBe(computeAndroidInputsHash({ repoRoot: REPO_ROOT }));

    const seededHash = execFileSync(
      process.execPath,
      [scriptPath, '--extra-seed', 'cn=https://cn.example'],
      { encoding: 'utf8' },
    ).trim();
    expect(seededHash).toMatch(/^[0-9a-f]{64}$/);
    expect(seededHash).not.toBe(stdoutHash);
  });

  it('excludes verified non-mobile shared modules while keeping web/mobile modules hashed and unreferenced by excluded set', () => {
    const jsLikeRe = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;
    const textLikeRe = /\.(?:json|sh|ps1|yml|yaml|toml|gradle|xml|html|md|txt|kt|java|swift|m|mm|h)$/i;
    const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', '.build', '.gradle', '.idea', 'coverage', 'test', 'tests', '__tests__']);

    const walkFiles = (relDir: string, out: string[] = []): string[] => {
      const absDir = join(REPO_ROOT, relDir);
      if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return out;
      for (const entry of readdirSync(absDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) walkFiles(`${relDir}/${entry.name}`, out);
        } else if (entry.isFile() && !/\.(?:test|spec)\.[^/]+$/i.test(entry.name)) {
          out.push(`${relDir}/${entry.name}`);
        }
      }
      return out;
    };

    const allSharedFiles = walkFiles('shared');
    const sharedSet = new Set(allSharedFiles);
    const collectAstSpecs = (relFile: string): string[] => {
      const code = readFileSync(join(REPO_ROOT, relFile), 'utf8');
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

    const excludedSet = ANDROID_EXCLUDED_SHARED_FILES as Set<string>;
    expect(excludedSet.size).toBeGreaterThanOrEqual(100);
    expect(excludedSet.has('shared/live-activity.ts')).toBe(false);
    expect(excludedSet.has('shared/workspace-aggregate.ts')).toBe(false);
    expect(excludedSet.has('shared/client-downloads.ts')).toBe(false);
    expect(excludedSet.has('shared/onlyoffice-service.ts')).toBe(false);

    const collected = new Set(collectAndroidInputFiles(REPO_ROOT));
    expect(collected.has('shared/live-activity.ts')).toBe(true);
    expect(collected.has('shared/workspace-aggregate.ts')).toBe(true);
    expect(collected.has('shared/client-downloads.ts')).toBe(true);
    expect(collected.has('shared/locale-default-servers.ts')).toBe(true);
    expect(collected.has('shared/onlyoffice-service.ts')).toBe(true);

    for (const rel of excludedSet) {
      expect(rel.startsWith('shared/')).toBe(true);
      expect(rel.endsWith('.ts')).toBe(true);
      expect(sharedSet.has(rel)).toBe(true);
      expect(collected.has(rel)).toBe(false);
    }

    const coveredRoots = [
      ...(ANDROID_INPUT_DIRS as readonly string[]).filter((d) => d !== 'shared').flatMap((d) => walkFiles(d)),
      ...walkFiles('packages'),
      ...(ANDROID_INPUT_FILES as readonly string[]).filter((f) => existsSync(join(REPO_ROOT, f)) && statSync(join(REPO_ROOT, f)).isFile()),
    ];

    const reachableShared = new Set<string>();
    const textMatchers = allSharedFiles.map((candidate) => ({
      candidate,
      matches: compileSharedFileTextMatcher(candidate),
    }));
    for (const rootFile of coveredRoots) {
      if (jsLikeRe.test(rootFile)) {
        for (const spec of collectAstSpecs(rootFile)) {
          for (const target of resolveSharedSpec(rootFile, spec)) {
            reachableShared.add(target);
            expect(excludedSet.has(target), `${rootFile} directly references excluded ${target}`).toBe(false);
          }
        }
      } else if (textLikeRe.test(rootFile)) {
        const text = readFileSync(join(REPO_ROOT, rootFile), 'utf8');
        for (const { candidate, matches } of textMatchers) {
          if (matches(text)) {
            reachableShared.add(candidate);
            expect(excludedSet.has(candidate), `${rootFile} text-references excluded ${candidate}`).toBe(false);
          }
        }
      }
    }

    // Full transitive closure within shared/ (both value and type imports/exports)
    const queue = [...reachableShared];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (!jsLikeRe.test(current)) continue;
      for (const spec of collectAstSpecs(current)) {
        for (const target of resolveSharedSpec(current, spec)) {
          expect(excludedSet.has(target), `${current} transitively imports excluded ${target}`).toBe(false);
          if (!reachableShared.has(target)) {
            reachableShared.add(target);
            queue.push(target);
          }
        }
      }
    }
  });

  it('keeps hash unchanged when excluded server/daemon shared modules change while hashing web/mobile shared modules', () => {
    const root = createFixtureRepo();
    const extraFiles: Record<string, string> = {
      'shared/live-activity.ts': 'export const live = 1;\n',
      'shared/onlyoffice-service.ts': 'export const onlyoffice = 1;\n',
      'shared/daemon-r2-package.ts': 'export const r2 = 1;\n',
      'shared/controlled-node-install.ts': 'export const cni = 1;\n',
    };
    for (const [rel, content] of Object.entries(extraFiles)) {
      writeFileSync(join(root, rel), content, 'utf8');
    }

    const collected = collectAndroidInputFiles(root);
    expect(collected).toContain('shared/live-activity.ts');
    expect(collected).toContain('shared/onlyoffice-service.ts');
    expect(collected).toContain('shared/locale-default-servers.ts');
    expect(collected).not.toContain('shared/daemon-r2-package.ts');
    expect(collected).not.toContain('shared/controlled-node-install.ts');

    const baseline = computeAndroidInputsHash({ repoRoot: root });
    writeFileSync(join(root, 'shared/daemon-r2-package.ts'), 'export const r2 = 2;\n', 'utf8');
    writeFileSync(join(root, 'shared/controlled-node-install.ts'), 'export const cni = 2;\n', 'utf8');
    expect(computeAndroidInputsHash({ repoRoot: root })).toBe(baseline);

    writeFileSync(join(root, 'shared/live-activity.ts'), 'export const live = 2;\n', 'utf8');
    const afterLive = computeAndroidInputsHash({ repoRoot: root });
    expect(afterLive).not.toBe(baseline);

    writeFileSync(join(root, 'shared/onlyoffice-service.ts'), 'export const onlyoffice = 2;\n', 'utf8');
    expect(computeAndroidInputsHash({ repoRoot: root })).not.toBe(afterLive);
  });
});
