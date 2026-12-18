import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ANDROID_SPEECH_MODEL_FILES,
  ANDROID_SPEECH_MODEL_MANIFEST_FILENAME,
  ANDROID_SPEECH_MODEL_REVISION,
  getAndroidSpeechModelR2PathPrefix,
} from '../../shared/android-speech-model.js';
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
    // Write small dummy file and override stat/sha in unit tests via size mismatch check or matching stub
    writeFileSync(abs, `fixture:${spec.path}`, 'utf8');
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

  it('uploads all 9 manifest files once, verifies post-upload metadata, and skips idempotently when already present', async () => {
    // Stage a real-size local dir where statSync returns exact manifest sizes only for the non-empty check:
    // create sparse files of exact manifest size + mock sha256FileFn cleanly.
    const modelsDir = mkdtempSync(join(tmpdir(), 'imcodes-android-r2-sparse-'));
    tempDirs.push(modelsDir);
    for (const spec of ANDROID_SPEECH_MODEL_FILES) {
      const abs = join(modelsDir, spec.path);
      mkdirSync(dirname(abs), { recursive: true });
      const fd = (await import('node:fs')).openSync(abs, 'w');
      try {
        if (spec.size > 0) {
          (await import('node:fs')).ftruncateSync(fd, spec.size);
        }
      } finally {
        (await import('node:fs')).closeSync(fd);
      }
    }

    const remoteObjects = new Map<string, { size: number; sha256: string }>();
    const awsCalls: string[][] = [];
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
            Metadata: { sha256: existing.sha256 },
          }),
          stderr: '',
        };
      }
      if (op === 's3:cp') {
        const s3Uri = args[3]!;
        const key = s3Uri.replace(/^s3:\/\/[^/]+\//, '');
        const spec = ANDROID_SPEECH_MODEL_FILES.find((f) => key.endsWith(`/${f.path}`));
        expect(spec).toBeDefined();
        expect(args).toContain(ANDROID_SPEECH_R2_CACHE_CONTROL);
        expect(args).toContain(`sha256=${spec!.sha256},revision=${ANDROID_SPEECH_MODEL_REVISION}`);
        remoteObjects.set(key, { size: spec!.size, sha256: spec!.sha256 });
        return { stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected aws call: ${args.join(' ')}`);
    });

    const sha256FileFn = vi.fn(async (localPath: string) => {
      const match = ANDROID_SPEECH_MODEL_FILES.find((f) => localPath.endsWith(f.path));
      return match!.sha256;
    });

    const first = await publishAndroidSpeechModelToR2({
      modelsDir,
      accountId: 'acc123',
      bucket: 'imcodes-dl',
      accessKeyId: 'ak123',
      secretAccessKey: 'sk123',
      r2Prefix: '/releases/',
      retryDelaySeconds: 0,
      runAws,
      sha256FileFn,
    });
    expect(first.revision).toBe(ANDROID_SPEECH_MODEL_REVISION);
    expect(first.keyPrefix).toBe(`releases/${getAndroidSpeechModelR2PathPrefix(ANDROID_SPEECH_MODEL_REVISION)}/`);
    expect(first.uploaded).toHaveLength(9);
    expect(first.skipped).toHaveLength(0);
    expect(first.verifiedCount).toBe(9);

    // Second run: all 9 objects already exist with matching size + sha256 -> zero s3 cp calls!
    const cpCountBefore = awsCalls.filter((a) => a[0] === 's3' && a[1] === 'cp').length;
    const second = await publishAndroidSpeechModelToR2({
      modelsDir,
      accountId: 'acc123',
      bucket: 'imcodes-dl',
      accessKeyId: 'ak123',
      secretAccessKey: 'sk123',
      r2Prefix: '/releases/',
      retryDelaySeconds: 0,
      runAws,
      sha256FileFn,
    });
    const cpCountAfter = awsCalls.filter((a) => a[0] === 's3' && a[1] === 'cp').length;
    expect(cpCountAfter).toBe(cpCountBefore);
    expect(second.uploaded).toHaveLength(0);
    expect(second.skipped).toHaveLength(9);
    expect(second.verifiedCount).toBe(9);
  });

  it('keeps manual-only workflow_dispatch trigger and excludes speech weights in CI android-release gate', () => {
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

    const ciRaw = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8');
    expect(ciRaw).toContain('Verify built Android APKs exclude speech weights');
    expect(ciRaw).toContain(`assets/${ANDROID_SPEECH_MODEL_MANIFEST_FILENAME}`);
    expect(ciRaw).toContain(".endswith('.weights')");
  });
});
