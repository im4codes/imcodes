#!/usr/bin/env node
// Build-time only: checksum-pinned Qwen3-ASR-0.6B weights (ONNX for Android R2 staging, MLX safetensors for iOS Metal GPU).
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ANDROID_SPEECH_MODEL_FILES,
  ANDROID_SPEECH_MODEL_MANIFEST_FILENAME,
  ANDROID_SPEECH_MODEL_REVISION,
  ANDROID_SPEECH_NOTICE_ASSETS,
  buildAndroidSpeechModelManifest,
  getAndroidSpeechModelHfBaseUrl,
} from '../../shared/android-speech-model.ts';

const HF_DEFAULT_ORIGIN = 'https://huggingface.co';
const HF_MIRROR_ORIGIN = 'https://hf-mirror.com';
const hfOrigin = (process.env.HF_ENDPOINT || HF_DEFAULT_ORIGIN).replace(/\/+$/, '');
export const MODEL_REVISION = ANDROID_SPEECH_MODEL_REVISION;
export const IOS_MODEL_REVISION = 'bc441bd1e4295c1f42d9879f056049a925b6e013';
const modelBase = getAndroidSpeechModelHfBaseUrl(hfOrigin, MODEL_REVISION);
const iosModelBase = `${hfOrigin}/aufklarer/Qwen3-ASR-0.6B-MLX-4bit/resolve/${IOS_MODEL_REVISION}`;

export const ANDROID_SPEECH_ASSETS = ANDROID_SPEECH_MODEL_FILES.map((file) => [
  `models/${file.path}`,
  file.bundledInApk ? null : `${modelBase}/${file.path}`,
  file.sha256,
  file.size,
]);

export const IOS_SPEECH_ASSETS = [
  ['ios-models/config.json', `${iosModelBase}/config.json`, '923618cf5ca452fda0253a6be5c1a17f94a2e4851d3b98beb45848565587bd72', 7187],
  ['ios-models/merges.txt', `${iosModelBase}/merges.txt`, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5', 1671853],
  ['ios-models/model.safetensors', `${iosModelBase}/model.safetensors`, '70c7e67e588062adce4f10796e47ad42ead51c6671eda61a0987eae38ca95ddf', 708236945],
  ['ios-models/model.safetensors.index.json', `${iosModelBase}/model.safetensors.index.json`, 'e3bb80ef0fd42a5be07b04e90c97d60460bbde8af3531e0bfe9100a61404d81a', 71814],
  ['ios-models/tokenizer_config.json', `${iosModelBase}/tokenizer_config.json`, '4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c', 12487],
  ['ios-models/vocab.json', `${iosModelBase}/vocab.json`, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910', 2776833],
  ['ios-models/hotwords.txt', null, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 0],
];

export const SPEECH_ASSETS = [...ANDROID_SPEECH_ASSETS, ...IOS_SPEECH_ASSETS];

export const ANDROID_APK_MAX_ASSET_BYTES = 1024 * 1024;
const OBSOLETE_ANDROID_ASSET_NAMES = [
  'encoder.int8.onnx',
  'decoder.onnx',
  'decoder.int8.onnx',
  'joiner.int8.onnx',
  'punct.int8.onnx',
  'tokens.txt',
  'bpe.vocab',
];
const FORBIDDEN_APK_WEIGHT_SUFFIXES = ['.onnx', '.weights', '.safetensors', '.part'];

export async function matchesAsset(file, hash, size) {
  try {
    if ((await stat(file)).size !== size) return false;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest('hex') === hash;
  } catch { return false; }
}

export async function prepareSpeechAssets(root, download = fetch, assets = SPEECH_ASSETS) {
  for (const [relative, url, hash, size] of assets) {
    const file = new URL(relative, root);
    if (await matchesAsset(file, hash, size)) continue;
    if (!url) throw new Error(`Bundled speech asset missing/corrupt: ${relative}`);
    await mkdir(new URL('.', file), { recursive: true });
    // Per-process staging allows parallel CI platforms; only verified bytes publish.
    const pending = new URL(`${relative}.${process.pid}.part`, root);
    for (let attempt = 0; ; attempt++) {
      const requestUrl = !process.env.HF_ENDPOINT && attempt > 0 && url.startsWith(`${HF_DEFAULT_ORIGIN}/`)
        ? `${HF_MIRROR_ORIGIN}${url.slice(HF_DEFAULT_ORIGIN.length)}`
        : url;
      try {
        const response = await download(requestUrl, { signal: AbortSignal.timeout(600_000) });
        if (!response.ok || !response.body) throw new Error(`Speech asset HTTP ${response.status}: ${relative}`);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(pending, { flags: 'w' }));
        if (!await matchesAsset(pending, hash, size)) throw new Error(`Speech asset checksum/size mismatch: ${relative}`);
        await rename(pending, file);
        break;
      } catch (error) {
        await rm(pending, { force: true });
        if (attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
  }
  // Retire only known obsolete assets, and only after the replacement verifies.
  if (assets.some(([relative]) => relative === 'models/conv_frontend.onnx')) {
    for (const name of OBSOLETE_ANDROID_ASSET_NAMES) {
      await rm(new URL(`models/${name}`, root), { force: true });
    }
  }
}

/**
 * Populate APK-bundled Android assets (`android/src/main/assets/`) strictly with small
 * notices/licenses, hotwords.txt, and the generated `speech-model-manifest.json`.
 * Never places model weight files inside APK assets and removes any stale weight artifacts.
 */
export async function prepareAndroidManifestAssets(pluginRoot) {
  const rootPath = pluginRoot instanceof URL ? fileURLToPath(pluginRoot) : String(pluginRoot);
  const modelsDir = join(rootPath, 'models');
  const apkAssetsDir = join(rootPath, 'android', 'src', 'main', 'assets');
  await mkdir(apkAssetsDir, { recursive: true });

  const allowedNames = new Set([
    ...ANDROID_SPEECH_NOTICE_ASSETS,
    ANDROID_SPEECH_MODEL_MANIFEST_FILENAME,
  ]);

  // Remove any stale or unintended files/directories (e.g. stray weights) from APK assets dir.
  for (const entry of await readdir(apkAssetsDir, { withFileTypes: true })) {
    if (!allowedNames.has(entry.name) || entry.isDirectory()) {
      await rm(join(apkAssetsDir, entry.name), { recursive: true, force: true });
    }
  }

  for (const assetName of ANDROID_SPEECH_NOTICE_ASSETS) {
    const src = join(modelsDir, assetName);
    const dest = join(apkAssetsDir, assetName);
    await copyFile(src, dest);
  }

  const hotwordsSpec = ANDROID_SPEECH_MODEL_FILES.find((f) => f.path === 'hotwords.txt');
  if (!hotwordsSpec || !(await matchesAsset(join(apkAssetsDir, 'hotwords.txt'), hotwordsSpec.sha256, hotwordsSpec.size))) {
    throw new Error('Bundled speech asset missing/corrupt: hotwords.txt');
  }

  const manifest = buildAndroidSpeechModelManifest({
    r2BaseUrl:
      process.env.ANDROID_SPEECH_R2_BASE_URL
      || process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL
      || process.env.R2_BASE_URL
      || undefined,
    r2Prefix:
      process.env.ANDROID_SPEECH_R2_PREFIX
      || process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX
      || process.env.R2_PREFIX
      || undefined,
  });
  const manifestPath = join(apkAssetsDir, ANDROID_SPEECH_MODEL_MANIFEST_FILENAME);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // Verify APK assets stay strictly below 1 MiB and contain zero weight binaries.
  let totalBytes = 0;
  for (const entry of await readdir(apkAssetsDir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      throw new Error(`Unexpected directory in Android APK speech assets: ${entry.name}`);
    }
    const lower = entry.name.toLowerCase();
    if (FORBIDDEN_APK_WEIGHT_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
      throw new Error(`Weight file forbidden in Android APK assets: ${entry.name}`);
    }
    totalBytes += (await stat(join(apkAssetsDir, entry.name))).size;
  }
  if (totalBytes >= ANDROID_APK_MAX_ASSET_BYTES) {
    throw new Error(`Android APK speech assets too large: ${totalBytes} bytes`);
  }

  return { apkAssetsDir, manifestPath, totalBytes, manifest };
}

export function selectSpeechAssets(argv = []) {
  const args = new Set(argv);
  if (args.has('--ios') && !args.has('--android')) return IOS_SPEECH_ASSETS;
  if (args.has('--android') && !args.has('--ios')) return ANDROID_SPEECH_ASSETS;
  return SPEECH_ASSETS;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fileURLToPath(pathToFileURL(process.argv[1]))) {
  const argv = process.argv.slice(2);
  const pluginRootUrl = new URL('../plugins/streaming-speech/', import.meta.url);
  if (argv.includes('--android-manifest') && !argv.includes('--android') && !argv.includes('--ios')) {
    await prepareAndroidManifestAssets(pluginRootUrl);
  } else {
    if (argv.includes('--android-manifest')) {
      await prepareAndroidManifestAssets(pluginRootUrl);
    }
    await prepareSpeechAssets(
      pluginRootUrl,
      fetch,
      selectSpeechAssets(argv),
    );
  }
}
