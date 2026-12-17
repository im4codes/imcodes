import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);
// @ts-expect-error ESM script module
import {
  collectPcAppShellFiles,
  comparePcAppShellHash,
  computeBundledArtifactsHash,
  computePcAppShellHash,
  parsePcAppShellHashArgs,
  PC_APP_BUNDLED_ARTIFACT_KEYS,
  REPO_ROOT,
} from '../../scripts/pc-app-shell-hash.mjs';

const tempDirs: string[] = [];

function createFixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'imcodes-shell-hash-'));
  tempDirs.push(root);
  const files: Record<string, string> = {
    'apps/pc-app/src/main.ts': 'export const main = 1;\n',
    'apps/pc-app/native/imcodes-speech.swift': '// swift\n',
    'apps/pc-app/build/entitlements.mac.plist': '<plist/>\n',
    'apps/pc-app/scripts/after-sign.mjs': 'export default async function() {}\n',
    'apps/pc-app/package.json': '{"name":"imcodes-pc-app","version":"0.1.0"}\n',
    'apps/pc-app/package-lock.json': '{"lockfileVersion":3}\n',
    'apps/pc-app/electron-builder.config.mjs': 'export default {};\n',
    'scripts/build-pc-app.mjs': 'export function runBuildPcApp() {}\n',
    'scripts/build-macos-bundled-tmux.mjs': 'export function buildMacosBundledTmux() {}\n',
    // Non-shell files that MUST NOT affect shellSha256:
    'apps/pc-app/test/main.test.ts': 'test()\n',
    'apps/pc-app/native/qwen3-asr/.build/cache.o': 'build-cache\n',
    'web/src/App.tsx': 'export const App = () => null;\n',
    'server/src/index.ts': 'export const srv = 1;\n',
    'src/cli.ts': 'export const cli = 1;\n',
    'README.md': '# IM.codes\n',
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

describe('pc-app-shell-hash', () => {
  it('hashes only runtime PC App shell inputs and excludes tests, web, server, daemon, docs, and .build', () => {
    const root = createFixtureRepo();
    const collected = collectPcAppShellFiles(root);
    expect(collected).toEqual([
      'apps/pc-app/build/entitlements.mac.plist',
      'apps/pc-app/electron-builder.config.mjs',
      'apps/pc-app/native/imcodes-speech.swift',
      'apps/pc-app/package-lock.json',
      'apps/pc-app/package.json',
      'apps/pc-app/scripts/after-sign.mjs',
      'apps/pc-app/src/main.ts',
      'scripts/build-macos-bundled-tmux.mjs',
      'scripts/build-pc-app.mjs',
    ]);

    const baseline = computePcAppShellHash({ repoRoot: root });
    expect(baseline).toMatch(/^[0-9a-f]{64}$/);
    expect(computePcAppShellHash({ repoRoot: root })).toBe(baseline);

    // Non-shell mutations leave hash identical
    writeFileSync(join(root, 'apps/pc-app/test/main.test.ts'), 'test("updated")\n', 'utf8');
    writeFileSync(join(root, 'web/src/App.tsx'), 'export const App = () => "changed";\n', 'utf8');
    writeFileSync(join(root, 'server/src/index.ts'), 'export const srv = 2;\n', 'utf8');
    writeFileSync(join(root, 'src/cli.ts'), 'export const cli = 2;\n', 'utf8');
    writeFileSync(join(root, 'README.md'), '# Changed README\n', 'utf8');
    writeFileSync(join(root, 'apps/pc-app/native/qwen3-asr/.build/cache.o'), 'mutated-cache\n', 'utf8');
    expect(computePcAppShellHash({ repoRoot: root })).toBe(baseline);

    // Any runtime shell mutation changes shellSha256
    writeFileSync(join(root, 'apps/pc-app/src/main.ts'), 'export const main = 2;\n', 'utf8');
    const afterShellChange = computePcAppShellHash({ repoRoot: root });
    expect(afterShellChange).not.toBe(baseline);

    writeFileSync(join(root, 'scripts/build-pc-app.mjs'), 'export function runBuildPcApp() { return 1; }\n', 'utf8');
    expect(computePcAppShellHash({ repoRoot: root })).not.toBe(afterShellChange);
  });

  it('compares local hash against remote shell-meta.json and fails open when unreachable or malformed', async () => {
    const root = createFixtureRepo();
    const localHash = computePcAppShellHash({ repoRoot: root });

    const match = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/pc-app/shell-meta.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({ version: '0.1.5', shellSha256: localHash.toUpperCase() }),
      })) as unknown as typeof fetch,
    });
    expect(match).toEqual({ changed: false, localHash, remoteHash: localHash });

    const diff = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/pc-app/shell-meta.json',
      fetchFn: vi.fn(async () => ({
        ok: true,
        json: async () => ({ version: '0.1.4', shellSha256: 'a'.repeat(64) }),
      })) as unknown as typeof fetch,
    });
    expect(diff).toEqual({ changed: true, localHash, remoteHash: 'a'.repeat(64) });

    const notFound = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/pc-app/shell-meta.json',
      fetchFn: vi.fn(async () => ({ ok: false, status: 404 })) as unknown as typeof fetch,
    });
    expect(notFound).toEqual({ changed: true, localHash, remoteHash: null });

    const networkErr = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/pc-app/shell-meta.json',
      fetchFn: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(networkErr).toEqual({ changed: true, localHash, remoteHash: null });
  });

  it('runs cleanly as CLI against real repository root', () => {
    const collectedRepo = collectPcAppShellFiles(REPO_ROOT);
    expect(collectedRepo).toContain('.github/workflows/build-pc-app.yml');
    expect(collectedRepo).toContain('shared/locale-default-servers.ts');
    expect(collectedRepo).toContain('shared/daemon-r2-package.ts');
    expect(collectedRepo).toContain('shared/controlled-node-macos-app.json');
    expect(collectedRepo).toContain('shared/controlled-node-edge-targets.json');
    expect(collectedRepo).toContain('scripts/macos-release-signing.mjs');
    expect(collectedRepo).toContain('scripts/pc-app-shell-hash.mjs');

    const scriptPath = resolve(REPO_ROOT, 'scripts/pc-app-shell-hash.mjs');
    const stdoutHash = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' }).trim();
    expect(stdoutHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stdoutHash).toBe(computePcAppShellHash({ repoRoot: REPO_ROOT }));
  });

  it('tracks bundled R2 edge and daemon-runtime artifact hashes alongside shellSha256 and fails open when missing', async () => {
    const root = createFixtureRepo();
    const localHash = computePcAppShellHash({ repoRoot: root });
    expect(PC_APP_BUNDLED_ARTIFACT_KEYS).toEqual([
      'daemon-runtime:mac:arm64',
      'daemon-runtime:mac:x64',
      'daemon-runtime:win:x64',
      'node-macos-app:mac:universal:edge',
      'node:win:x64:edge',
    ]);

    const makeManifest = (overrides: Record<string, string> = {}) => ({
      schemaVersion: 1,
      artifacts: {
        'node:win:x64:edge': { sha256: overrides['node:win:x64:edge'] ?? '1'.repeat(64) },
        'node-macos-app:mac:universal:edge': { sha256: overrides['node-macos-app:mac:universal:edge'] ?? '2'.repeat(64) },
        'daemon-runtime:win:x64': { sha256: overrides['daemon-runtime:win:x64'] ?? '3'.repeat(64) },
        'daemon-runtime:mac:arm64': { sha256: overrides['daemon-runtime:mac:arm64'] ?? '4'.repeat(64) },
        'daemon-runtime:mac:x64': { sha256: overrides['daemon-runtime:mac:x64'] ?? '5'.repeat(64) },
        'node:linux:x64:edge': { sha256: '9'.repeat(64) },
      },
    });
    const manifestA = makeManifest();
    const bundledHashA = computeBundledArtifactsHash(manifestA);
    expect(bundledHashA).toMatch(/^[0-9a-f]{64}$/);

    // Unrelated artifact outside PC App bundle does NOT alter bundledArtifactsHash
    const manifestUnrelated = makeManifest();
    manifestUnrelated.artifacts['node:linux:x64:edge'].sha256 = 'f'.repeat(64);
    expect(computeBundledArtifactsHash(manifestUnrelated)).toBe(bundledHashA);

    const makeFetch = (shellMeta: Record<string, unknown> | null, manifest: unknown, manifestStatus = 200) =>
      vi.fn(async (url: string) => {
        if (url.endsWith('/shell-meta.json')) {
          return shellMeta
            ? { ok: true, json: async () => shellMeta }
            : { ok: false, status: 404 };
        }
        return manifestStatus === 200
          ? { ok: true, json: async () => manifest }
          : { ok: false, status: manifestStatus };
      }) as unknown as typeof fetch;

    // 1. Both shell and bundled artifacts match -> skip rebuild (changed: false)
    const cleanSkip = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      releaseManifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      fetchFn: makeFetch({ shellSha256: localHash, bundledArtifactsSha256: bundledHashA }, manifestA),
    });
    expect(cleanSkip).toEqual({
      changed: false,
      localHash,
      remoteHash: localHash,
      bundledArtifactsHash: bundledHashA,
      remoteBundledArtifactsHash: bundledHashA,
    });

    // 2. Shell unchanged, daemon-runtime updated in R2 -> rebuild (changed: true)
    const manifestUpdatedRuntime = makeManifest({ 'daemon-runtime:mac:arm64': 'a'.repeat(64) });
    const updatedRuntimeHash = computeBundledArtifactsHash(manifestUpdatedRuntime);
    expect(updatedRuntimeHash).not.toBe(bundledHashA);
    const runtimeChanged = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      releaseManifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      fetchFn: makeFetch({ shellSha256: localHash, bundledArtifactsSha256: bundledHashA }, manifestUpdatedRuntime),
    });
    expect(runtimeChanged).toEqual({
      changed: true,
      localHash,
      remoteHash: localHash,
      bundledArtifactsHash: updatedRuntimeHash,
      remoteBundledArtifactsHash: bundledHashA,
    });

    // 3. Shell unchanged, Windows edge binary updated in R2 -> rebuild (changed: true)
    const manifestUpdatedEdge = makeManifest({ 'node:win:x64:edge': 'b'.repeat(64) });
    const edgeChanged = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      releaseManifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      fetchFn: makeFetch({ shellSha256: localHash, bundledArtifactsSha256: bundledHashA }, manifestUpdatedEdge),
    });
    expect(edgeChanged.changed).toBe(true);

    // 4. Legacy shell-meta.json without bundledArtifactsSha256 -> fail open (changed: true)
    const legacyShellMeta = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      releaseManifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      fetchFn: makeFetch({ shellSha256: localHash }, manifestA),
    });
    expect(legacyShellMeta).toEqual({
      changed: true,
      localHash,
      remoteHash: localHash,
      bundledArtifactsHash: bundledHashA,
      remoteBundledArtifactsHash: null,
    });

    // 5. Remote release manifest unreachable or missing a required key -> fail open (changed: true)
    const manifest404 = await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      releaseManifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      fetchFn: makeFetch({ shellSha256: localHash, bundledArtifactsSha256: bundledHashA }, null, 404),
    });
    expect(manifest404).toEqual({
      changed: true,
      localHash,
      remoteHash: localHash,
      bundledArtifactsHash: null,
      remoteBundledArtifactsHash: bundledHashA,
    });

    const incompleteManifest = makeManifest();
    delete incompleteManifest.artifacts['daemon-runtime:win:x64' as keyof typeof incompleteManifest.artifacts];
    expect(computeBundledArtifactsHash(incompleteManifest)).toBeNull();

    // 6. --write-manifest writes exact snapshot ONLY when manifest is valid, and leaves absent on fail-open
    const snapDir = mkdtempSync(join(tmpdir(), 'imcodes-manifest-snap-'));
    tempDirs.push(snapDir);
    const validSnapPath = join(snapDir, 'nested', 'snapshot.json');
    const failedSnapPath = join(snapDir, 'nested', 'failed.json');
    await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      releaseManifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      writeManifestPath: validSnapPath,
      fetchFn: makeFetch({ shellSha256: localHash }, manifestA),
    });
    expect(JSON.parse(readFileSync(validSnapPath, 'utf8'))).toEqual(manifestA);

    await comparePcAppShellHash({
      repoRoot: root,
      compareUrl: 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      releaseManifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      writeManifestPath: failedSnapPath,
      fetchFn: makeFetch({ shellSha256: localHash }, incompleteManifest),
    });
    expect(existsSync(failedSnapPath)).toBe(false);

    // 7. CLI --release-manifest-url flag parsing and end-to-end execution
    const parsedArgs = parsePcAppShellHashArgs([
      '--repo-root', root,
      '--compare-url', 'https://dl.im.codes/dev/pc-app/shell-meta.json',
      '--release-manifest-url', 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      '--write-manifest', validSnapPath,
    ]);
    expect(parsedArgs.releaseManifestUrl).toBe('https://dl.im.codes/dev/release-artifacts-manifest.json');
    expect(parsedArgs.writeManifest).toBe(resolve(validSnapPath));

    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/shell-meta.json') {
        res.end(JSON.stringify({ shellSha256: localHash, bundledArtifactsSha256: bundledHashA }));
        return;
      }
      if (req.url === '/release-artifacts-manifest.json') {
        res.end(JSON.stringify(manifestA));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;
      const scriptPath = resolve(REPO_ROOT, 'scripts/pc-app-shell-hash.mjs');
      const { stdout } = await execFileAsync(
        process.execPath,
        [scriptPath, '--repo-root', root, '--compare-url', `${base}/shell-meta.json`, '--release-manifest-url', `${base}/release-artifacts-manifest.json`],
        { encoding: 'utf8' },
      );
      const cliOut = JSON.parse(stdout);
      expect(cliOut).toEqual({
        changed: false,
        localHash,
        remoteHash: localHash,
        bundledArtifactsHash: bundledHashA,
        remoteBundledArtifactsHash: bundledHashA,
      });
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
