#!/usr/bin/env node
/**
 * Idempotently stage and publish the 9 Android Qwen3-ASR 0.6B INT4 model files
 * defined in `shared/android-speech-model.ts` to Cloudflare R2 under their pinned
 * revision path, verifying exact SHA-256 + byte size both before and after upload.
 *
 * Credentials are read strictly from environment variables (never hardcoded):
 *   R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, [R2_PREFIX]
 */

import { execFile as execFileCb } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ANDROID_SPEECH_MODEL_FILES,
  ANDROID_SPEECH_MODEL_REVISION,
  getAndroidSpeechModelR2PathPrefix,
} from '../shared/android-speech-model.ts';

const execFile = promisify(execFileCb);

export const ANDROID_SPEECH_R2_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const MAX_UPLOAD_ATTEMPTS = 3;
const RETRY_DELAY_SECONDS = 5;

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function defaultSha256File(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectPromise);
    stream.on('end', () => resolvePromise(hash.digest('hex').toLowerCase()));
  });
}

function normalizeTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isAwsNotFoundError(err) {
  const text = `${err instanceof Error ? err.message : String(err)} ${err?.stderr ?? ''}`;
  return /\b404\b|Not Found|NoSuchKey/i.test(text);
}

export async function publishAndroidSpeechModelToR2(options = {}) {
  const env = options.env ?? process.env;
  const modelsDir = resolve(
    options.modelsDir ?? env.ANDROID_SPEECH_MODELS_DIR ?? 'web/plugins/streaming-speech/models',
  );
  const accountId = normalizeTrimmed(options.accountId ?? env.R2_ACCOUNT_ID);
  const bucket = normalizeTrimmed(options.bucket ?? env.R2_BUCKET);
  const accessKeyId = normalizeTrimmed(options.accessKeyId ?? env.R2_ACCESS_KEY_ID);
  const secretAccessKey = normalizeTrimmed(options.secretAccessKey ?? env.R2_SECRET_ACCESS_KEY);
  const r2Prefix = normalizeTrimmed(options.r2Prefix ?? env.R2_PREFIX);
  const force = Boolean(options.force);
  const retryDelaySeconds = Number.isFinite(options.retryDelaySeconds)
    ? Math.max(0, options.retryDelaySeconds)
    : RETRY_DELAY_SECONDS;
  const sha256FileFn = options.sha256FileFn ?? defaultSha256File;

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('missing_r2_credentials');
  }

  const keyPrefix = `${getAndroidSpeechModelR2PathPrefix(ANDROID_SPEECH_MODEL_REVISION, r2Prefix)}/`;
  const endpointUrl = `https://${accountId}.r2.cloudflarestorage.com`;

  // 1. Pre-upload verification gate: all 9 manifest files must exist locally and match exact size + SHA-256.
  for (const spec of ANDROID_SPEECH_MODEL_FILES) {
    const localPath = join(modelsDir, spec.path);
    if (!existsSync(localPath)) {
      throw new Error(`missing_local_speech_asset:${spec.path}`);
    }
    const actualSize = statSync(localPath).size;
    if (actualSize !== spec.size) {
      throw new Error(`local_size_mismatch:${spec.path}:expected=${spec.size}:actual=${actualSize}`);
    }
    const actualSha = await sha256FileFn(localPath);
    if (actualSha.toLowerCase() !== spec.sha256.toLowerCase()) {
      throw new Error(`local_sha256_mismatch:${spec.path}:expected=${spec.sha256}:actual=${actualSha}`);
    }
  }

  const awsEnv = {
    ...env,
    AWS_ACCESS_KEY_ID: accessKeyId,
    AWS_SECRET_ACCESS_KEY: secretAccessKey,
    AWS_DEFAULT_REGION: 'auto',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
    AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required',
  };

  const runAws = options.runAws
    ?? (async (args) => {
      const result = await execFile('aws', args, {
        env: awsEnv,
        maxBuffer: 10 * 1024 * 1024,
      });
      return {
        stdout: String(result.stdout ?? ''),
        stderr: String(result.stderr ?? ''),
      };
    });

  const runWithRetries = async (args, label) => {
    let lastErr;
    for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
      try {
        return await runAws(args);
      } catch (err) {
        if (isAwsNotFoundError(err)) {
          throw err;
        }
        lastErr = err;
        if (attempt < MAX_UPLOAD_ATTEMPTS && retryDelaySeconds > 0) {
          await sleep(attempt * retryDelaySeconds * 1000);
        }
      }
    }
    const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new Error(`${label}_failed_after_${MAX_UPLOAD_ATTEMPTS}_attempts:${detail}`);
  };

  const headRemoteObject = async (key) => {
    try {
      const { stdout } = await runAws([
        's3api',
        'head-object',
        '--bucket',
        bucket,
        '--key',
        key,
        '--endpoint-url',
        endpointUrl,
        '--output',
        'json',
      ]);
      return stdout.trim() ? JSON.parse(stdout) : null;
    } catch (err) {
      if (isAwsNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  };

  const uploaded = [];
  const skipped = [];

  // 2. Idempotent upload loop: skip when R2 already has matching ContentLength + sha256 metadata.
  for (const spec of ANDROID_SPEECH_MODEL_FILES) {
    const key = `${keyPrefix}${spec.path}`;
    if (!force) {
      const existing = await headRemoteObject(key);
      const existingSize = Number(existing?.ContentLength);
      const existingSha = normalizeTrimmed(existing?.Metadata?.sha256).toLowerCase();
      if (
        existing
        && Number.isSafeInteger(existingSize)
        && existingSize === spec.size
        && existingSha === spec.sha256.toLowerCase()
      ) {
        skipped.push(spec.path);
        continue;
      }
    }

    const localPath = join(modelsDir, spec.path);
    const s3Uri = `s3://${bucket}/${key}`;
    await runWithRetries(
      [
        's3',
        'cp',
        localPath,
        s3Uri,
        '--cache-control',
        ANDROID_SPEECH_R2_CACHE_CONTROL,
        '--metadata',
        `sha256=${spec.sha256},revision=${ANDROID_SPEECH_MODEL_REVISION}`,
        '--endpoint-url',
        endpointUrl,
        '--no-progress',
      ],
      `upload:${spec.path}`,
    );
    uploaded.push(spec.path);
  }

  // 3. Post-publish verification gate: verify every file's ContentLength & sha256 metadata in R2.
  for (const spec of ANDROID_SPEECH_MODEL_FILES) {
    const key = `${keyPrefix}${spec.path}`;
    const { stdout } = await runWithRetries(
      [
        's3api',
        'head-object',
        '--bucket',
        bucket,
        '--key',
        key,
        '--endpoint-url',
        endpointUrl,
        '--output',
        'json',
      ],
      `verify:${spec.path}`,
    );
    const head = stdout.trim() ? JSON.parse(stdout) : {};
    const actualSize = Number(head.ContentLength);
    const actualSha = normalizeTrimmed(head?.Metadata?.sha256).toLowerCase();
    if (!Number.isSafeInteger(actualSize) || actualSize !== spec.size) {
      throw new Error(`r2_verify_size_mismatch:${spec.path}:expected=${spec.size}:actual=${String(head.ContentLength)}`);
    }
    if (actualSha !== spec.sha256.toLowerCase()) {
      throw new Error(`r2_verify_sha256_mismatch:${spec.path}:expected=${spec.sha256}:actual=${actualSha}`);
    }
  }

  return {
    revision: ANDROID_SPEECH_MODEL_REVISION,
    keyPrefix,
    uploaded,
    skipped,
    verifiedCount: ANDROID_SPEECH_MODEL_FILES.length,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const force = process.argv.includes('--force');
  publishAndroidSpeechModelToR2({ force }).then((res) => {
    process.stdout.write(
      `Android speech model R2 publish complete (${res.keyPrefix}): uploaded=${res.uploaded.length}, skipped=${res.skipped.length}, verified=${res.verifiedCount}\n`,
    );
  }).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
