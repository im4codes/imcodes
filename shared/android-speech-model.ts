/**
 * Canonical single source of truth for the Android on-device Qwen3-ASR 0.6B INT4 ONNX speech model.
 * Consumed by build-time manifest generation (`web/scripts/prepare-streaming-speech.mjs`),
 * R2 publishing (`scripts/publish-android-speech-model-r2.mjs`), and contract tests.
 */

export const ANDROID_SPEECH_MODEL_REVISION = '9012f07ac1ce43c7e9fbd3afd8cad90fe147f88e' as const;
export const ANDROID_SPEECH_MODEL_HF_REPO = 'goodpixelltd/qwen3-asr-0.6b-int4-sherpa-onnx' as const;
export const ANDROID_SPEECH_MODEL_CACHE_DIR = `qwen3-asr-${ANDROID_SPEECH_MODEL_REVISION}` as const;
export const ANDROID_SPEECH_MODEL_CACHE_COMPLETE_MARKER = '.cache-complete' as const;
export const ANDROID_SPEECH_MODEL_VERIFIED_MARKER = `.verified-${ANDROID_SPEECH_MODEL_REVISION}` as const;
export const ANDROID_SPEECH_MODEL_MANIFEST_FILENAME = 'speech-model-manifest.json' as const;
export const DEFAULT_ANDROID_SPEECH_MODEL_R2_BASE_URL = 'https://dl.im.codes' as const;
export const ANDROID_SPEECH_MODEL_R2_PREFIX = 'speech-models/android/qwen3-asr-0.6b-int4' as const;
export const DEFAULT_ANDROID_SPEECH_MODEL_HF_ORIGIN = 'https://huggingface.co' as const;
export const DEFAULT_ANDROID_SPEECH_MODEL_HF_MIRROR_ORIGIN = 'https://hf-mirror.com' as const;

export interface AndroidSpeechModelFileSpec {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly bundledInApk: boolean;
}

export const ANDROID_SPEECH_MODEL_FILES: readonly AndroidSpeechModelFileSpec[] = Object.freeze([
  Object.freeze({
    path: 'conv_frontend.onnx',
    sha256: 'd22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e',
    size: 44148281,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'encoder.int4.onnx',
    sha256: '774e997d23a2f06c3f544666625c93a3b824fdd83d04c6acd88ee25f4e3b6e2e',
    size: 5622024,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'encoder.int4.weights',
    sha256: 'dc66975d9be10fbd31f89c76d33dd0bf4a8059ef14da4abf545bbf9895a5293d',
    size: 110308864,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'decoder.int4.onnx',
    sha256: 'c588d2a89460315f51ca8c65dbe85a0619891500fc853e5b673e3c914c25b2d3',
    size: 891837,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'decoder.int4.weights',
    sha256: '126c8e16074cc87250dacbf07602315e3bc5239c93ea414773b6e3a6fd4bf466',
    size: 469962752,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'tokenizer/vocab.json',
    sha256: 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910',
    size: 2776833,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'tokenizer/merges.txt',
    sha256: '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5',
    size: 1671853,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'tokenizer/tokenizer_config.json',
    sha256: '4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c',
    size: 12487,
    bundledInApk: false,
  }),
  Object.freeze({
    path: 'hotwords.txt',
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    size: 0,
    bundledInApk: true,
  }),
]);

export const ANDROID_SPEECH_MODEL_TOTAL_BYTES: number = ANDROID_SPEECH_MODEL_FILES.reduce(
  (sum, file) => sum + file.size,
  0,
);

export const ANDROID_SPEECH_NOTICE_ASSETS = [
  'NOTICE.txt',
  'LICENSE.onnxruntime.txt',
  'LICENSE.sherpa.txt',
  'hotwords.txt',
] as const;

export interface AndroidSpeechModelBundledManifest {
  readonly schemaVersion: 1;
  readonly revision: string;
  readonly cacheDir: string;
  readonly hfRepo: string;
  readonly totalBytes: number;
  readonly r2BaseUrl: string;
  readonly r2PathPrefix: string;
  readonly hfBaseUrl: string;
  readonly hfMirrorBaseUrl: string;
  readonly files: readonly AndroidSpeechModelFileSpec[];
}

function normalizeTrimmedSlashes(value: string): string {
  return value.trim().replace(/^\/+|\/+$/gu, '');
}

function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/+$/gu, '');
}

export function getAndroidSpeechModelR2PathPrefix(
  revision: string = ANDROID_SPEECH_MODEL_REVISION,
  r2Prefix?: string,
): string {
  const cleanExtra = r2Prefix ? normalizeTrimmedSlashes(r2Prefix) : '';
  const base = `${ANDROID_SPEECH_MODEL_R2_PREFIX}/${revision}`;
  return cleanExtra ? `${cleanExtra}/${base}` : base;
}

export function getAndroidSpeechModelR2BaseUrl(
  baseUrl: string = DEFAULT_ANDROID_SPEECH_MODEL_R2_BASE_URL,
  revision: string = ANDROID_SPEECH_MODEL_REVISION,
  r2Prefix?: string,
): string {
  const origin = normalizeOrigin(baseUrl);
  const pathPrefix = getAndroidSpeechModelR2PathPrefix(revision, r2Prefix);
  return `${origin}/${pathPrefix}`;
}

export function getAndroidSpeechModelHfBaseUrl(
  origin: string = DEFAULT_ANDROID_SPEECH_MODEL_HF_ORIGIN,
  revision: string = ANDROID_SPEECH_MODEL_REVISION,
): string {
  return `${normalizeOrigin(origin)}/${ANDROID_SPEECH_MODEL_HF_REPO}/resolve/${revision}`;
}

export function buildAndroidSpeechModelManifest(options?: {
  r2BaseUrl?: string;
  r2Prefix?: string;
  hfOrigin?: string;
  hfMirrorOrigin?: string;
}): AndroidSpeechModelBundledManifest {
  const r2Origin = normalizeOrigin(options?.r2BaseUrl ?? DEFAULT_ANDROID_SPEECH_MODEL_R2_BASE_URL);
  const r2PathPrefix = getAndroidSpeechModelR2PathPrefix(ANDROID_SPEECH_MODEL_REVISION, options?.r2Prefix);
  const hfOrigin = normalizeOrigin(options?.hfOrigin ?? DEFAULT_ANDROID_SPEECH_MODEL_HF_ORIGIN);
  const hfMirrorOrigin = normalizeOrigin(options?.hfMirrorOrigin ?? DEFAULT_ANDROID_SPEECH_MODEL_HF_MIRROR_ORIGIN);

  return {
    schemaVersion: 1,
    revision: ANDROID_SPEECH_MODEL_REVISION,
    cacheDir: ANDROID_SPEECH_MODEL_CACHE_DIR,
    hfRepo: ANDROID_SPEECH_MODEL_HF_REPO,
    totalBytes: ANDROID_SPEECH_MODEL_TOTAL_BYTES,
    r2BaseUrl: `${r2Origin}/${r2PathPrefix}`,
    r2PathPrefix,
    hfBaseUrl: getAndroidSpeechModelHfBaseUrl(hfOrigin),
    hfMirrorBaseUrl: getAndroidSpeechModelHfBaseUrl(hfMirrorOrigin),
    files: ANDROID_SPEECH_MODEL_FILES.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      size: file.size,
      bundledInApk: file.bundledInApk,
    })),
  };
}
