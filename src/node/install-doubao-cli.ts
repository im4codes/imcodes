import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { createGunzip, gunzipSync } from 'node:zlib';
import { AGENT_INSTALL_STAGE } from '../../shared/agent-install-progress.js';
import { DOUBAO_CLI_BINARY_NAME } from '../../shared/doubao-cli.js';
import { getDoubaoNativeAppRoot } from '../agent/providers/doubao-cli.js';
import {
  buildAbortSignal,
  clearMacosQuarantineBestEffort,
  createProxyAwareFetch,
  defaultCheckFileExecutable,
  downloadResponseToFileWithIntegrity,
  getPathModule,
  isWithinRealRoot,
  parseBooleanEnv,
  readEnvCaseInsensitive,
  readResponseBufferWithProgress,
  validateTarEntryPath,
  type CliInstallProgressEvent,
  type InstallCliResult,
  type NpmDistMetadata,
} from './cli-install-helpers.js';
import { isAgentCliOptedOut, type InstallSingleCliOptions } from './install-default-agent-clis.js';

const execFileAsync = promisify(execFile);

export const DOUBAO_NPM_LATEST_URL = 'https://registry.npmjs.org/@bytedance/doubao-cli/latest';
const DEFAULT_METADATA_TIMEOUT_MS = 15_000;
const DEFAULT_ARCHIVE_TIMEOUT_MS = 180_000;
const MAX_NPM_TARBALL_BYTES = 10 * 1024 * 1024;
const MAX_NPM_TAR_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DOUBAO_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_DOUBAO_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const MAX_TAR_METADATA_ENTRY_BYTES = 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;

export type DoubaoPlatformKey = 'darwin-arm64' | 'linux-x64' | 'win32-x64';

export interface DoubaoArtifactPlatformSpec {
  url: string;
  sha256: string;
  root: string;
}

export interface DoubaoArtifactsManifest {
  version: string;
  platforms: Partial<Record<DoubaoPlatformKey, DoubaoArtifactPlatformSpec>>;
}

export interface InstallDoubaoCliOptions extends InstallSingleCliOptions {
  metadataUrl?: string;
  archiveTimeoutMs?: number;
  extractArchive?: (opts: {
    archivePath: string;
    destDir: string;
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  }) => Promise<void>;
}

/** Resolve Doubao CLI native artifact platform key (`darwin-arm64` / `linux-x64` / `win32-x64`). */
export function resolveDoubaoPlatform(opts: {
  platform?: NodeJS.Platform;
  arch?: string;
} = {}): DoubaoPlatformKey | null {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'win32' && arch === 'x64') return 'win32-x64';
  return null;
}

function assertSafeHttpsUrl(rawUrl: unknown, label: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`missing_${label}_url`);
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'https:') {
    throw new Error(`unsafe_${label}_protocol:${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`unsafe_${label}_userinfo`);
  }
  if (!parsed.hostname) {
    throw new Error(`invalid_${label}_host`);
  }
  return parsed.toString();
}

async function fetchSafeHttpsWithRedirects(
  fetchFn: typeof fetch,
  initialUrl: string,
  label: string,
  opts: { signal?: AbortSignal; headers?: Record<string, string> },
): Promise<Response> {
  let currentUrl = assertSafeHttpsUrl(initialUrl, label);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const res = await fetchFn(currentUrl, {
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      redirect: 'manual',
    });
    if ((res as { type?: string }).type === 'opaqueredirect') {
      throw new Error('unexpected_opaque_redirect');
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      await res.body?.cancel?.().catch(() => {});
      if (!location) {
        throw new Error(`redirect_missing_location:${res.status}`);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error('too_many_redirects');
      }
      currentUrl = assertSafeHttpsUrl(new URL(location, currentUrl).toString(), label);
      continue;
    }
    return res;
  }
  throw new Error('too_many_redirects');
}

function readTarStr(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function readTarNum(buf: Buffer, start: number, len: number): number {
  const slice = buf.subarray(start, start + len);
  if ((slice[0]! & 0x80) !== 0) {
    let val = 0n;
    for (let i = 1; i < slice.length; i += 1) {
      val = (val << 8n) + BigInt(slice[i]!);
    }
    const n = Number(val);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid_tar_size');
    return n;
  }
  const raw = readTarStr(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error('invalid_tar_octal_size');
  const n = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid_tar_size');
  return n;
}

function parsePaxHeaderRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = buf.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(' ', pos);
    if (sp === -1) break;
    const len = Number.parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const end = pos + len;
    const rec = text.slice(sp + 1, end).replace(/\n$/, '');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos = end;
  }
  return out;
}

/** Pure Node extraction of `package/artifacts.json` from the npm metadata tarball without invoking `npm`. */
export function extractArtifactsJsonFromNpmTarGz(tarGzBuf: Buffer): DoubaoArtifactsManifest {
  const tarBuf = gunzipSync(tarGzBuf, { maxOutputLength: MAX_NPM_TAR_UNCOMPRESSED_BYTES });
  let offset = 0;
  let nextPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};
  let nextGnuLongName: string | null = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawName = readTarStr(header, 0, 100);
    const rawPrefix = readTarStr(header, 345, 155);
    const typeByte = header[156]!;
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    let size = readTarNum(header, 124, 12);
    const paxSizeRaw = nextPax.size ?? globalPax.size;
    if (paxSizeRaw !== undefined) {
      const paxSize = Number.parseInt(paxSizeRaw, 10);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) throw new Error('invalid_pax_size');
      size = paxSize;
    }
    const padLen = (512 - (size % 512)) % 512;
    if (offset + size > tarBuf.length) throw new Error('truncated_tar_entry');

    const data = tarBuf.subarray(offset, offset + size);
    offset += size + padLen;

    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
      if (size > MAX_TAR_METADATA_ENTRY_BYTES) throw new Error(`tar_metadata_entry_too_large:${size}`);
      if (typeflag === 'x') nextPax = { ...nextPax, ...parsePaxHeaderRecords(data) };
      else if (typeflag === 'g') globalPax = { ...globalPax, ...parsePaxHeaderRecords(data) };
      else nextGnuLongName = data.toString('utf8').replace(/\0.*$/, '');
      continue;
    }

    const headerCombined = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const effectiveName = nextPax.path ?? nextGnuLongName ?? globalPax.path ?? headerCombined;
    nextPax = {};
    nextGnuLongName = null;

    if (typeflag !== '0' && typeflag !== '5') {
      throw new Error(`unsafe_tar_entry_type:${typeflag}:${effectiveName}`);
    }
    const normalized = validateTarEntryPath(effectiveName, typeflag);
    if (typeflag === '0' && normalized === 'package/artifacts.json') {
      return JSON.parse(data.toString('utf8')) as DoubaoArtifactsManifest;
    }
  }

  throw new Error('missing_artifacts_json_in_tarball');
}

function validateArtifactsManifest(
  raw: unknown,
  platformKey: DoubaoPlatformKey,
  expectedVersion?: string,
): DoubaoArtifactPlatformSpec & { version: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_artifacts_manifest');
  }
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (!version) throw new Error('invalid_artifacts_version');
  if (expectedVersion && version !== expectedVersion) {
    throw new Error(`artifacts_version_mismatch:${version}:${expectedVersion}`);
  }
  const platforms = obj.platforms;
  if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) {
    throw new Error('invalid_artifacts_platforms');
  }
  const spec = (platforms as Record<string, unknown>)[platformKey];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`missing_artifacts_platform:${platformKey}`);
  }
  const entry = spec as Record<string, unknown>;
  const url = assertSafeHttpsUrl(entry.url, 'cdn_artifact');
  const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('invalid_artifacts_sha256');
  }
  const root = typeof entry.root === 'string' ? entry.root.trim() : '';
  if (!root || root === '.' || root === '..' || !/^[A-Za-z0-9._-]+$/.test(root)) {
    throw new Error(`unsafe_artifacts_root:${String(entry.root ?? '')}`);
  }
  return { version, url, sha256, root };
}

/** Stream-inspect every `.tar.gz` header before running system `tar` so symlinks, hardlinks, and path escapes never touch disk. */
export async function validateTarGzArchiveSafety(
  tgzPath: string,
  maxUncompressedBytes: number = MAX_DOUBAO_UNCOMPRESSED_BYTES,
): Promise<void> {
  const src = createReadStream(tgzPath);
  const z = createGunzip();
  src.on('error', (err) => z.destroy(err));
  src.pipe(z);

  let chunks: Buffer[] = [];
  let avail = 0;
  let ended = false;
  let totalUncompressed = 0;
  const iter = (z as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator]();

  const pull = async (): Promise<boolean> => {
    if (ended) return false;
    const step = await iter.next();
    if (step.done) {
      ended = true;
      return false;
    }
    const buf = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
    if (buf.length > 0) {
      totalUncompressed += buf.length;
      if (totalUncompressed > maxUncompressedBytes) {
        throw new Error(`tar_uncompressed_limit_exceeded:${totalUncompressed}`);
      }
      chunks.push(buf);
      avail += buf.length;
    }
    return true;
  };
  const ensureAtLeast = async (n: number): Promise<boolean> => {
    while (avail < n) {
      if (!(await pull())) return false;
    }
    return true;
  };
  const readExact = async (n: number): Promise<Buffer> => {
    if (!(await ensureAtLeast(n))) throw new Error('truncated_tar_entry');
    if (chunks[0]!.length >= n) {
      const head = chunks[0]!;
      const out = head.subarray(0, n);
      if (head.length === n) chunks.shift();
      else chunks[0] = head.subarray(n);
      avail -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const head = chunks[0]!;
      const take = Math.min(head.length, n - off);
      head.copy(out, off, 0, take);
      off += take;
      avail -= take;
      if (take === head.length) chunks.shift();
      else chunks[0] = head.subarray(take);
    }
    return out;
  };
  const skipExact = async (n: number): Promise<void> => {
    let rem = n;
    while (rem > 0) {
      if (avail === 0 && !(await pull())) throw new Error('truncated_tar_entry');
      const head = chunks[0]!;
      const take = Math.min(head.length, rem);
      avail -= take;
      rem -= take;
      if (take === head.length) chunks.shift();
      else chunks[0] = head.subarray(take);
    }
  };

  let nextPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};
  let nextGnuLongName: string | null = null;
  try {
    while (await ensureAtLeast(512)) {
      const header = await readExact(512);
      if (header.every((b) => b === 0)) break;

      const rawName = readTarStr(header, 0, 100);
      const rawPrefix = readTarStr(header, 345, 155);
      const typeByte = header[156]!;
      const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
      let size = readTarNum(header, 124, 12);
      const paxSizeRaw = nextPax.size ?? globalPax.size;
      if (paxSizeRaw !== undefined) {
        const paxSize = Number.parseInt(paxSizeRaw, 10);
        if (!Number.isSafeInteger(paxSize) || paxSize < 0) throw new Error('invalid_pax_size');
        size = paxSize;
      }
      const padLen = (512 - (size % 512)) % 512;

      if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
        if (size > MAX_TAR_METADATA_ENTRY_BYTES) throw new Error(`tar_metadata_entry_too_large:${size}`);
        const dataBuf = await readExact(size);
        if (padLen > 0) await skipExact(padLen);
        if (typeflag === 'x') nextPax = { ...nextPax, ...parsePaxHeaderRecords(dataBuf) };
        else if (typeflag === 'g') globalPax = { ...globalPax, ...parsePaxHeaderRecords(dataBuf) };
        else nextGnuLongName = dataBuf.toString('utf8').replace(/\0.*$/, '');
        continue;
      }

      const headerCombined = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
      const effectiveRawName = nextPax.path ?? nextGnuLongName ?? globalPax.path ?? headerCombined;
      const effectiveLinkName = nextPax.linkpath ?? readTarStr(header, 157, 100);
      nextPax = {};
      nextGnuLongName = null;

      if (typeflag !== '0' && typeflag !== '5') {
        throw new Error(`unsafe_tar_entry_type:${typeflag}:${effectiveRawName || effectiveLinkName}`);
      }
      validateTarEntryPath(effectiveRawName, typeflag);
      if (size + padLen > 0) {
        await skipExact(size + padLen);
      }
    }
  } finally {
    chunks = [];
    src.destroy();
    z.destroy();
  }
}

async function defaultExtractTarGzArchive(opts: {
  archivePath: string;
  destDir: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<void> {
  const tarCmd = opts.platform === 'win32'
    ? path.win32.join(readEnvCaseInsensitive(opts.env, 'SystemRoot')?.trim() || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
  await execFileAsync(tarCmd, ['-xzf', opts.archivePath, '-C', opts.destDir], {
    timeout: opts.timeoutMs,
    windowsHide: true,
  });
}

function assertRegularFileWithinRoot(
  rootDir: string,
  canonicalRoot: string,
  relPath: string,
  platform: NodeJS.Platform,
): string {
  const validatedRel = validateTarEntryPath(relPath, '0');
  if (!validatedRel) throw new Error(`invalid_manifest_path:${relPath}`);
  const pathMod = getPathModule(platform, rootDir);
  const fullPath = pathMod.join(rootDir, ...validatedRel.split('/'));
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(fullPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(`missing_manifest_file:${validatedRel}`);
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`invalid_manifest_file:${validatedRel}`);
  }
  const realParent = realpathSync(pathMod.dirname(fullPath));
  if (!isWithinRealRoot(realParent, canonicalRoot, platform)) {
    throw new Error(`unsafe_manifest_escape:${validatedRel}`);
  }
  return fullPath;
}

function validateExtractedPayload(
  payloadDir: string,
  platform: NodeJS.Platform,
): { entrypointPath: string } {
  const payloadStat = lstatSync(payloadDir);
  if (payloadStat.isSymbolicLink() || !payloadStat.isDirectory()) {
    throw new Error('unsafe_doubao_payload_root');
  }
  const canonicalPayloadDir = realpathSync(payloadDir);
  const manifestPath = assertRegularFileWithinRoot(payloadDir, canonicalPayloadDir, 'manifest.json', platform);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

  if (manifest.schema_version !== 1) {
    throw new Error(`unsupported_manifest_schema:${String(manifest.schema_version)}`);
  }
  const entrypoint = typeof manifest.entrypoint === 'string' ? manifest.entrypoint.trim() : '';
  const expectedEntrypoint = platform === 'win32' ? `${DOUBAO_CLI_BINARY_NAME}.exe` : DOUBAO_CLI_BINARY_NAME;
  if (!entrypoint || entrypoint !== expectedEntrypoint) {
    throw new Error(`invalid_manifest_entrypoint:${entrypoint}`);
  }
  const entrypointPath = assertRegularFileWithinRoot(payloadDir, canonicalPayloadDir, entrypoint, platform);
  if (lstatSync(entrypointPath).size <= 0) {
    throw new Error('empty_doubao_entrypoint');
  }

  assertRegularFileWithinRoot(payloadDir, canonicalPayloadDir, 'resources/js_app/cli-manifest.json', platform);

  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('invalid_manifest_files');
  }
  for (const item of manifest.files) {
    const fileRel = typeof item === 'string'
      ? item
      : item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string'
        ? (item as { path: string }).path
        : '';
    if (!fileRel.trim()) throw new Error('invalid_manifest_file_entry');
    const resolvedFile = assertRegularFileWithinRoot(payloadDir, canonicalPayloadDir, fileRel, platform);
    const expectedSha = item && typeof item === 'object' && typeof (item as { sha256?: unknown }).sha256 === 'string'
      ? (item as { sha256: string }).sha256.trim().toLowerCase()
      : undefined;
    if (expectedSha) {
      if (!/^[a-f0-9]{64}$/.test(expectedSha)) throw new Error(`invalid_manifest_file_sha256:${fileRel}`);
      const actualBuf = createHash('sha256').update(readFileSync(resolvedFile)).digest();
      const expectedBuf = Buffer.from(expectedSha, 'hex');
      if (!timingSafeEqual(actualBuf, expectedBuf)) {
        throw new Error(`manifest_file_checksum_mismatch:${fileRel}`);
      }
    }
  }

  if (platform !== 'win32') {
    chmodSync(entrypointPath, 0o755);
  }
  clearMacosQuarantineBestEffort(entrypointPath, platform);
  return { entrypointPath };
}

/** Pure Node npm-free native installer for ByteDance Doubao CLI (`<appRoot>/current/doubao[.exe]`). */
export async function installDoubaoCli(opts: InstallDoubaoCliOptions = {}): Promise<InstallCliResult> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const homeDir = opts.homeDir ?? homedir();
  const pathMod = getPathModule(platform, homeDir);
  const fetchFn = opts.fetchImpl ?? fetch;
  const metadataTimeoutMs = opts.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  const archiveTimeoutMs = opts.archiveTimeoutMs ?? DEFAULT_ARCHIVE_TIMEOUT_MS;
  const isolatedTest = Boolean(opts.isolatedTest || parseBooleanEnv(env.IMCODES_OPENCODE_ISOLATED_TEST));
  const checkExec = opts.checkFileExecutable ?? ((filePath: string) => defaultCheckFileExecutable(filePath, platform));

  if (isAgentCliOptedOut('IMCODES_SKIP_DOUBAO', { skip: opts.skip, env })) {
    opts.logger?.info?.('skipping Doubao CLI install (IMCODES_SKIP_DOUBAO / --skip)');
    return { status: 'skipped' };
  }

  const platformKey = resolveDoubaoPlatform({ platform, arch });
  if (!platformKey) {
    opts.logger?.info?.(`Doubao CLI native binary unavailable for ${platform}/${arch}; skipping`);
    return { status: 'unsupported', reason: `unsupported_platform:${platform}/${arch}` };
  }

  const appRoot = getDoubaoNativeAppRoot({ platform, env, homeDir });
  const currentDir = pathMod.join(appRoot, 'current');
  const exeName = platform === 'win32' ? `${DOUBAO_CLI_BINARY_NAME}.exe` : DOUBAO_CLI_BINARY_NAME;
  const destBinPath = pathMod.join(currentDir, exeName);
  const currentCliManifest = pathMod.join(currentDir, 'resources', 'js_app', 'cli-manifest.json');
  if ((await checkExec(destBinPath)) && existsSync(currentCliManifest)) {
    opts.logger?.info?.(`found existing Doubao CLI at ${destBinPath} — keeping existing install`);
    return { status: 'existing', path: destBinPath };
  }

  const emit = (event: CliInstallProgressEvent) => opts.onProgress?.(event);
  const proxy = await createProxyAwareFetch(fetchFn, env, { isolatedTest });
  const metadataUrl = opts.metadataUrl ?? DOUBAO_NPM_LATEST_URL;
  const suffix = randomUUID().slice(0, 8);
  const workDir = pathMod.join(appRoot, `.tmp-install-${suffix}`);
  const archiveTmpPath = pathMod.join(workDir, 'doubao-native.tar.gz');
  const extractDir = pathMod.join(workDir, 'extract');

  try {
    emit({ stage: AGENT_INSTALL_STAGE.RESOLVING });
    const metaRes = await fetchSafeHttpsWithRedirects(proxy.fetchFn, metadataUrl, 'metadata', {
      headers: { accept: 'application/json' },
      signal: buildAbortSignal(metadataTimeoutMs),
    });
    if (!metaRes.ok) {
      return { status: 'failed', reason: `Doubao metadata request failed (HTTP ${metaRes.status})` };
    }
    const meta = (await metaRes.json()) as { version?: unknown; dist?: NpmDistMetadata };
    const metaVersion = typeof meta?.version === 'string' ? meta.version.trim() : undefined;
    const pkgTarballUrl = assertSafeHttpsUrl(meta?.dist?.tarball, 'npm_tarball');

    const pkgTarRes = await fetchSafeHttpsWithRedirects(proxy.fetchFn, pkgTarballUrl, 'npm_tarball', {
      signal: buildAbortSignal(metadataTimeoutMs),
    });
    if (!pkgTarRes.ok) {
      return { status: 'failed', reason: `Doubao package manifest download failed (HTTP ${pkgTarRes.status})` };
    }
    const pkgTarGz = await readResponseBufferWithProgress(pkgTarRes, { maxBytes: MAX_NPM_TARBALL_BYTES });
    const artifacts = extractArtifactsJsonFromNpmTarGz(pkgTarGz);
    const artifactSpec = validateArtifactsManifest(artifacts, platformKey, metaVersion);

    mkdirSync(extractDir, { recursive: true });
    const cdnRes = await fetchSafeHttpsWithRedirects(proxy.fetchFn, artifactSpec.url, 'cdn_artifact', {
      signal: buildAbortSignal(archiveTimeoutMs),
    });
    if (!cdnRes.ok) {
      return { status: 'failed', reason: `Doubao CDN archive download failed (HTTP ${cdnRes.status})` };
    }

    emit({ stage: AGENT_INSTALL_STAGE.DOWNLOADING, percent: 0 });
    await downloadResponseToFileWithIntegrity(cdnRes, archiveTmpPath, {
      maxBytes: MAX_DOUBAO_ARCHIVE_BYTES,
      expectedSha256Hex: artifactSpec.sha256,
      onProgress: (p) => emit({
        stage: AGENT_INSTALL_STAGE.DOWNLOADING,
        ...(p.percent !== undefined ? { percent: p.percent } : {}),
      }),
    });

    emit({ stage: AGENT_INSTALL_STAGE.EXTRACTING });
    await validateTarGzArchiveSafety(archiveTmpPath);
    const extractArchive = opts.extractArchive ?? defaultExtractTarGzArchive;
    await extractArchive({
      archivePath: archiveTmpPath,
      destDir: extractDir,
      platform,
      env,
      timeoutMs: archiveTimeoutMs,
    });

    const payloadDir = pathMod.join(extractDir, artifactSpec.root);
    if (!existsSync(payloadDir)) {
      return { status: 'failed', reason: `Missing extracted root directory: ${artifactSpec.root}` };
    }

    emit({ stage: AGENT_INSTALL_STAGE.VERIFYING });
    validateExtractedPayload(payloadDir, platform);

    const backupDir = pathMod.join(appRoot, `.backup-current-${suffix}`);
    let movedPrevious = false;
    if (existsSync(currentDir)) {
      renameSync(currentDir, backupDir);
      movedPrevious = true;
    }
    try {
      renameSync(payloadDir, currentDir);
    } catch (swapErr) {
      if (movedPrevious && existsSync(backupDir) && !existsSync(currentDir)) {
        try {
          renameSync(backupDir, currentDir);
        } catch { /* best-effort rollback */ }
      }
      throw swapErr;
    }
    if (movedPrevious && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }

    return {
      status: 'installed',
      path: destBinPath,
      version: artifactSpec.version,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    opts.logger?.warn?.(`doubao install failed: ${reason}`);
    return { status: 'failed', reason };
  } finally {
    await proxy.close().catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  }
}
