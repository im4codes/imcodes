import { closeSync, ftruncateSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ANDROID_SPEECH_MODEL_FILES,
  ANDROID_SPEECH_MODEL_MANIFEST_FILENAME,
  ANDROID_SPEECH_MODEL_REVISION,
  ANDROID_SPEECH_NOTICE_ASSETS,
  buildAndroidSpeechModelManifest,
  getAndroidSpeechModelR2PathPrefix,
} from '../../shared/android-speech-model.js';
// @ts-expect-error plain ESM build script
import { prepareAndroidManifestAssets } from '../../web/scripts/prepare-streaming-speech.mjs';
// @ts-expect-error plain ESM publish script
import {
  ANDROID_SPEECH_R2_CACHE_CONTROL,
  publishAndroidSpeechModelToR2,
} from '../../scripts/publish-android-speech-model-r2.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function stageFixtureModelsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-android-r2-publish-'));
  tempDirs.push(dir);
  for (const spec of ANDROID_SPEECH_MODEL_FILES) {
    const abs = join(dir, spec.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `fixture:${spec.path}`, 'utf8');
  }
  return dir;
}

function stageExactSizeModelsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-android-r2-sparse-'));
  tempDirs.push(dir);
  for (const spec of ANDROID_SPEECH_MODEL_FILES) {
    const abs = join(dir, spec.path);
    mkdirSync(dirname(abs), { recursive: true });
    const fd = openSync(abs, 'w');
    try {
      if (spec.size > 0) {
        ftruncateSync(fd, spec.size);
      }
    } finally {
      closeSync(fd);
    }
  }
  return dir;
}

describe('publish-android-speech-model-r2', () => {
  it('fails cleanly when R2 credentials or local staged files are missing', async () => {
    const modelsDir = stageFixtureModelsDir();
    await expect(
      publishAndroidSpeechModelToR2({
        modelsDir,
        env: {},
      }),
    ).rejects.toThrow('missing_r2_credentials');

    const emptyDir = mkdtempSync(join(tmpdir(), 'imcodes-android-r2-empty-'));
    tempDirs.push(emptyDir);
    await expect(
      publishAndroidSpeechModelToR2({
        modelsDir: emptyDir,
        accountId: 'acc',
        bucket: 'bkt',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      }),
    ).rejects.toThrow('missing_local_speech_asset:');
  });

  it('rejects local files whose byte size does not match shared/android-speech-model.ts', async () => {
    const modelsDir = stageFixtureModelsDir();
    await expect(
      publishAndroidSpeechModelToR2({
        modelsDir,
        accountId: 'acc',
        bucket: 'bkt',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      }),
    ).rejects.toThrow('local_size_mismatch:');
  });

  it('verifies actual remote bytes (never trusting Metadata.sha256 alone), uploads/skips idempotently, and verifies public URLs with unified prefix', async () => {
    const modelsDir = stageExactSizeModelsDir();
    const prefix = 'releases/prod';
    const expectedKeyPrefix = `${getAndroidSpeechModelR2PathPrefix(ANDROID_SPEECH_MODEL_REVISION, prefix)}/`;
    const remoteObjects = new Map<string, { size: number; metaSha: string; actualSha: string }>();
    const awsCalls: string[][] = [];

    // Seed one pre-existing remote object with matching length AND spoofed Metadata.sha256,
    // but WRONG actual byte SHA-256! It must NOT be skipped and must be re-uploaded.
    const corruptTarget = ANDROID_SPEECH_MODEL_FILES[0]!;
    remoteObjects.set(`${expectedKeyPrefix}${corruptTarget.path}`, {
      size: corruptTarget.size,
      metaSha: corruptTarget.sha256,
      actualSha: 'f'.repeat(64),
    });

    const runAws = vi.fn(async (args: string[]) => {
      awsCalls.push(args);
      const op = `${args[0]}:${args[1]}`;
      if (op === 's3api:head-object') {
        const keyIdx = args.indexOf('--key');
        const key = args[keyIdx + 1]!;
        const existing = remoteObjects.get(key);
        if (!existing) {
          throw new Error('404 Not Found');
        }
        return {
          stdout: JSON.stringify({
            ContentLength: existing.size,
            Metadata: { sha256: existing.metaSha },
          }),
          stderr: '',
        };
      }
      if (op === 's3:cp') {
        const s3Uri = args[3]!;
        const key = s3Uri.replace(/^s3:\/\/[^/]+\//, '');
        const spec = ANDROID_SPEECH_MODEL_FILES.find((f) => key === `${expectedKeyPrefix}${f.path}`);
        expect(spec).toBeDefined();
        expect(args).toContain(ANDROID_SPEECH_R2_CACHE_CONTROL);
        expect(args).toContain(`sha256=${spec!.sha256},revision=${ANDROID_SPEECH_MODEL_REVISION}`);
        remoteObjects.set(key, { size: spec!.size, metaSha: spec!.sha256, actualSha: spec!.sha256 });
        return { stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected aws call: ${args.join(' ')}`);
    });

    const sha256FileFn = vi.fn(async (localPath: string) => {
      const match = ANDROID_SPEECH_MODEL_FILES.find((f) => localPath.endsWith(f.path));
      return match!.sha256;
    });

    const verifyRemoteContentFn = vi.fn(async ({ key }: { key: string }) => {
      const obj = remoteObjects.get(key);
      if (!obj) throw new Error('missing');
      return { size: obj.size, sha256: obj.actualSha };
    });

    const fetchFn = vi.fn(async (url: string) => {
      const rel = url.replace(`https://dl.im.codes/${expectedKeyPrefix}`, '');
      const spec = ANDROID_SPEECH_MODEL_FILES.find((f) => f.path === rel);
      expect(spec).toBeDefined();
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(0));
            controller.close();
          },
        }),
      } as unknown as Response;
    });

    // First run without verifyPublicUrl (verified via verifyRemoteContentFn): re-uploads all 9 including corruptTarget!
    const first = await publishAndroidSpeechModelToR2({
      modelsDir,
      accountId: 'acc123',
      bucket: 'imcodes-dl',
      accessKeyId: 'ak123',
      secretAccessKey: 'sk123',
      r2Prefix: `/${prefix}/`,
      retryDelaySeconds: 0,
      runAws,
      sha256FileFn,
      verifyRemoteContentFn,
    });
    expect(first.keyPrefix).toBe(expectedKeyPrefix);
    expect(first.uploaded).toHaveLength(9);
    expect(first.uploaded).toContain(corruptTarget.path);
    expect(first.skipped).toHaveLength(0);
    expect(first.verifiedCount).toBe(9);

    // Build Android APK manifest with CONTROLLED_NODE_ARTIFACT_R2_BASE_URL + CONTROLLED_NODE_ARTIFACT_R2_PREFIX
    // and verify custom-origin URL alignment between publish verification and both APK manifests!
    const customOrigin = 'https://cdn-custom.example.com';
    const customPublished = await publishAndroidSpeechModelToR2({
      modelsDir,
      env: {
        R2_ACCOUNT_ID: 'acc123',
        R2_BUCKET: 'imcodes-dl',
        R2_ACCESS_KEY_ID: 'ak123',
        R2_SECRET_ACCESS_KEY: 'sk123',
        R2_PREFIX: `/${prefix}/`,
        R2_BASE_URL: customOrigin,
      },
      retryDelaySeconds: 0,
      runAws,
      sha256FileFn,
      verifyRemoteContentFn,
    });
    const stagePlugin = mkdtempSync(join(tmpdir(), 'imcodes-android-prefix-'));
    tempDirs.push(stagePlugin);
    mkdirSync(join(stagePlugin, 'models'), { recursive: true });
    for (const notice of ANDROID_SPEECH_NOTICE_ASSETS) {
      writeFileSync(join(stagePlugin, 'models', notice), notice === 'hotwords.txt' ? '' : `notice:${notice}\n`);
    }
    const prevBaseUrl = process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL;
    const prevPrefix = process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX;
    process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = customOrigin;
    process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX = prefix;
    try {
      const prepared = await prepareAndroidManifestAssets(stagePlugin);
      expect(prepared.manifest.r2BaseUrl).toBe(customPublished.publicBaseUrl);
      expect(prepared.manifest.r2PathPrefix).toBe(expectedKeyPrefix.replace(/\/$/u, ''));
      expect(prepared.manifest.r2BaseUrl).toBe(
        `${customOrigin}/${prefix}/speech-models/android/qwen3-asr-0.6b-int4/${ANDROID_SPEECH_MODEL_REVISION}`,
      );
    } finally {
      if (prevBaseUrl === undefined) delete process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL;
      else process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = prevBaseUrl;
      if (prevPrefix === undefined) delete process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX;
      else process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX = prevPrefix;
    }

    // Second run: all 9 objects pass both Metadata AND actual remote byte SHA-256 -> skipped cleanly!
    const cpCountBefore = awsCalls.filter((a) => a[0] === 's3' && a[1] === 'cp').length;
    const second = await publishAndroidSpeechModelToR2({
      modelsDir,
      accountId: 'acc123',
      bucket: 'imcodes-dl',
      accessKeyId: 'ak123',
      secretAccessKey: 'sk123',
      r2Prefix: prefix,
      retryDelaySeconds: 0,
      runAws,
      sha256FileFn,
      verifyRemoteContentFn,
    });
    const cpCountAfter = awsCalls.filter((a) => a[0] === 's3' && a[1] === 'cp').length;
    expect(cpCountAfter).toBe(cpCountBefore);
    expect(second.uploaded).toHaveLength(0);
    expect(second.skipped).toHaveLength(9);

    // Post-upload corruption even with valid Metadata.sha256 MUST fail verification!
    remoteObjects.get(`${expectedKeyPrefix}${corruptTarget.path}`)!.actualSha = '0'.repeat(64);
    await expect(
      publishAndroidSpeechModelToR2({
        modelsDir,
        accountId: 'acc123',
        bucket: 'imcodes-dl',
        accessKeyId: 'ak123',
        secretAccessKey: 'sk123',
        r2Prefix: prefix,
        force: true,
        retryDelaySeconds: 0,
        runAws: async (args) => {
          if (args[0] === 's3' && args[1] === 'cp') {
            // Simulate upload returning without fixing remote bytes
            return { stdout: '', stderr: '' };
          }
          return runAws(args);
        },
        sha256FileFn,
        verifyRemoteContentFn,
      }),
    ).rejects.toThrow('r2_content_sha256_mismatch:');
    void fetchFn;
  });

  it('verifies public URL SHA-256 + bytes when verifyPublicUrl is enabled and fails on mismatch', async () => {
    const modelsDir = stageExactSizeModelsDir();
    const manifest = buildAndroidSpeechModelManifest({ r2Prefix: 'edge-prefix' });
    const runAws = vi.fn(async (args: string[]) => {
      if (args[0] === 's3api' && args[1] === 'head-object') {
        const key = args[args.indexOf('--key') + 1]!;
        const spec = ANDROID_SPEECH_MODEL_FILES.find((f) => key.endsWith(`/${f.path}`))!;
        return { stdout: JSON.stringify({ ContentLength: spec.size, Metadata: { sha256: spec.sha256 } }), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    const sha256FileFn = vi.fn(async (localPath: string) => {
      return ANDROID_SPEECH_MODEL_FILES.find((f) => localPath.endsWith(f.path))!.sha256;
    });
    const verifyRemoteContentFn = vi.fn(async ({ spec }: { spec: { size: number; sha256: string } }) => ({
      size: spec.size,
      sha256: spec.sha256,
    }));
    const fetchFn = vi.fn(async (url: string) => {
      expect(url.startsWith(`${manifest.r2BaseUrl}/`)).toBe(true);
      return { ok: false, status: 404, body: null } as unknown as Response;
    });

    await expect(
      publishAndroidSpeechModelToR2({
        modelsDir,
        accountId: 'acc',
        bucket: 'bkt',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        r2Prefix: 'edge-prefix',
        verifyPublicUrl: true,
        retryDelaySeconds: 0,
        runAws,
        sha256FileFn,
        verifyRemoteContentFn,
        fetchFn,
      }),
    ).rejects.toThrow('r2_public_url_http_error:');
  });

  it('keeps manual-only workflow_dispatch trigger, maps CONTROLLED_NODE_ARTIFACT_R2_PREFIX in CI, and excludes speech weights in APK gate', () => {
    const publishWfRaw = readFileSync(resolve('.github/workflows/publish-android-speech-model.yml'), 'utf8');
    const publishWf = parseYaml(publishWfRaw) as {
      on?: Record<string, unknown>;
      jobs?: Record<string, { steps?: Array<{ run?: string; env?: Record<string, string> }> }>;
    };
    expect(Object.keys(publishWf.on ?? {})).toEqual(['workflow_dispatch']);
    expect(publishWfRaw).not.toMatch(/secret\s*[:=]\s*["'][A-Za-z0-9]{16,}/i);
    const stepsText = (publishWf.jobs?.['publish-r2']?.steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(stepsText).toContain('prepare-streaming-speech.mjs --android');
    expect(stepsText).toContain('publish-android-speech-model-r2.mjs');

    const publishSteps = publishWf.jobs?.['publish-r2']?.steps ?? [];
    const publishRunStep = publishSteps.find((s) => (s.run ?? '').includes('publish-android-speech-model-r2.mjs'));
    expect(publishRunStep?.env?.R2_BASE_URL).toBe("${{ vars.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL || 'https://dl.im.codes' }}");
    expect(publishRunStep?.env?.R2_PREFIX).toBe('${{ vars.CONTROLLED_NODE_ARTIFACT_R2_PREFIX }}');

    const ciRaw = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8');
    const ciParsed = parseYaml(ciRaw) as {
      jobs: Record<string, { steps: Array<{ name?: string; env?: Record<string, string>; run?: string }> }>;
    };
    const androidSteps = ciParsed.jobs['android-release']!.steps;
    const withFcmStep = androidSteps.find((s) => s.name?.includes('withFcmRelease'));
    const withoutFcmStep = androidSteps.find((s) => s.name?.includes('withoutFcmRelease'));
    expect(withFcmStep?.env?.ANDROID_SPEECH_R2_BASE_URL).toBe("${{ vars.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL || 'https://dl.im.codes' }}");
    expect(withoutFcmStep?.env?.ANDROID_SPEECH_R2_BASE_URL).toBe("${{ vars.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL || 'https://dl.im.codes' }}");
    expect(withFcmStep?.env?.ANDROID_SPEECH_R2_PREFIX).toBe('${{ vars.CONTROLLED_NODE_ARTIFACT_R2_PREFIX }}');
    expect(withoutFcmStep?.env?.ANDROID_SPEECH_R2_PREFIX).toBe('${{ vars.CONTROLLED_NODE_ARTIFACT_R2_PREFIX }}');

    expect(ciRaw).toContain('Verify built Android APKs exclude speech weights');
    expect(ciRaw).toContain(`assets/${ANDROID_SPEECH_MODEL_MANIFEST_FILENAME}`);
    expect(ciRaw).toContain(".endswith('.weights')");
  });
});
