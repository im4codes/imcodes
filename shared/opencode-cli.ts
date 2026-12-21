import { createHash, timingSafeEqual } from 'node:crypto';
import process from 'node:process';
import { gunzipSync } from 'node:zlib';
// Imported via JSON attribute (not ./installer-contract.js) so Node 24 .mjs scripts
// (build-daemon-runtime, build-pc-app, daemon-runtime-artifacts) can load this .ts
// module directly without ERR_MODULE_NOT_FOUND while keeping a single source of truth.
import installerEndpoints from './installer-endpoints.json' with { type: 'json' };

export const OPENCODE_OFFICIAL_REGISTRY = 'https://registry.npmjs.org';
export const OPENCODE_MIRROR_REGISTRY = installerEndpoints.mirrorNpmRegistry.replace(/\/+$/, '');

export const OPENCODE_MAX_TAR_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const OPENCODE_MAX_TARBALL_BYTES = 200 * 1024 * 1024;

export interface OpenCodeDistMetadata {
  tarball?: string;
  integrity?: string;
  shasum?: string;
}

export function getOpenCodeBinaryName(platform: NodeJS.Platform = process.platform): 'opencode.exe' | 'opencode' {
  return platform === 'win32' ? 'opencode.exe' : 'opencode';
}

export function getOpenCodeBundleRelativePath(
  platform: NodeJS.Platform = process.platform,
): 'bin/opencode.exe' | 'bin/opencode' {
  return platform === 'win32' ? 'bin/opencode.exe' : 'bin/opencode';
}

export function defaultIsLinuxMusl(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'linux' || process.platform !== 'linux') return false;
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
  return report?.header !== undefined && report.header.glibcVersionRuntime === undefined;
}

export function resolveOpenCodePlatformPackage(opts: {
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
} = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'opencode-darwin-arm64';
    if (arch === 'x64') return 'opencode-darwin-x64';
    return null;
  }
  if (platform === 'linux') {
    const musl = opts.isMusl ?? defaultIsLinuxMusl(platform);
    if (arch === 'x64') return musl ? 'opencode-linux-x64-musl' : 'opencode-linux-x64';
    if (arch === 'arm64') return musl ? 'opencode-linux-arm64-musl' : 'opencode-linux-arm64';
    return null;
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'opencode-windows-x64';
    if (arch === 'arm64') return 'opencode-windows-arm64';
    return null;
  }
  return null;
}

export function verifyBufferIntegrity(buffer: Buffer, dist: OpenCodeDistMetadata): void {
  const integrity = typeof dist.integrity === 'string' ? dist.integrity.trim() : '';
  if (integrity) {
    const tokens = integrity.split(/\s+/).filter(Boolean);
    let supportedChecked = false;
    for (const token of tokens) {
      const dashIdx = token.indexOf('-');
      if (dashIdx <= 0) continue;
      const alg = token.slice(0, dashIdx).toLowerCase();
      const expectedB64 = token.slice(dashIdx + 1);
      if (alg !== 'sha512' && alg !== 'sha384' && alg !== 'sha256') continue;
      const actualBuf = createHash(alg).update(buffer).digest();
      let expectedBuf: Buffer;
      try {
        expectedBuf = Buffer.from(expectedB64, 'base64');
      } catch {
        throw new Error(`invalid_integrity_encoding:${alg}`);
      }
      if (expectedBuf.length !== actualBuf.length) {
        throw new Error(`integrity_mismatch:${alg}`);
      }
      supportedChecked = true;
      if (timingSafeEqual(actualBuf, expectedBuf)) {
        return;
      }
    }
    if (supportedChecked) {
      throw new Error('integrity_mismatch:digest');
    }
    throw new Error('unsupported_integrity_format');
  }

  const shasum = typeof dist.shasum === 'string' ? dist.shasum.trim().toLowerCase() : '';
  if (/^[a-f0-9]{40}$/.test(shasum)) {
    const actual = createHash('sha1').update(buffer).digest();
    const expected = Buffer.from(shasum, 'hex');
    if (!timingSafeEqual(actual, expected)) {
      throw new Error('integrity_mismatch:sha1');
    }
    return;
  }

  throw new Error('missing_integrity_metadata');
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nulIdx = slice.indexOf(0);
  const end = nulIdx === -1 ? slice.length : nulIdx;
  return slice.subarray(0, end).toString('utf8');
}

function readTarSize(buf: Buffer, start: number, length: number): number {
  const slice = buf.subarray(start, start + length);
  if ((slice[0] & 0x80) !== 0) {
    // GNU/base-256 positive integer
    let val = 0n;
    for (let i = 1; i < slice.length; i += 1) {
      val = (val << 8n) + BigInt(slice[i]);
    }
    const num = Number(val);
    if (!Number.isSafeInteger(num) || num < 0) throw new Error('invalid_tar_size');
    return num;
  }
  const raw = readTarString(buf, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error('invalid_tar_octal_size');
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('invalid_tar_size');
  return parsed;
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = buf.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const spaceIdx = text.indexOf(' ', pos);
    if (spaceIdx === -1) break;
    const len = Number.parseInt(text.slice(pos, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const recordEnd = pos + len;
    const record = text.slice(spaceIdx + 1, recordEnd).replace(/\n$/, '');
    const eqIdx = record.indexOf('=');
    if (eqIdx > 0) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    pos = recordEnd;
  }
  return out;
}

function validateTarEntryPath(rawPath: string, typeflag: string): string | null {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error(`unsafe_tar_entry_path:${rawPath}`);
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[a-zA-Z]:/.test(rawPath)) {
    throw new Error(`unsafe_tar_entry_path:${rawPath}`);
  }
  let cleaned = rawPath.replace(/\\/g, '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  const rawSegments = cleaned.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (rawSegments.some((seg) => seg === '..')) {
    throw new Error(`unsafe_tar_entry_path:${rawPath}`);
  }
  if (rawSegments.length === 0) {
    if (typeflag === '5') return null;
    throw new Error(`unsafe_tar_entry_path:${rawPath}`);
  }
  return rawSegments.join('/');
}

function normalizeTarEntryPath(rawPath: string): string | null {
  try {
    return validateTarEntryPath(rawPath, '0');
  } catch {
    return null;
  }
}

export function extractBinaryFromTarGz(tgzBuffer: Buffer, targetEntryPaths: string[]): Buffer {
  let tar: Buffer;
  try {
    tar = gunzipSync(tgzBuffer, { maxOutputLength: OPENCODE_MAX_TAR_UNCOMPRESSED_BYTES });
  } catch (err) {
    throw new Error(`tarball_gunzip_failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const wanted = new Set(targetEntryPaths.map((p) => normalizeTarEntryPath(p)).filter((v): v is string => Boolean(v)));
  if (wanted.size === 0) throw new Error('invalid_target_entry_paths');

  let offset = 0;
  let nextPax: Record<string, string> = {};
  let nextGnuLongName: string | null = null;
  let globalPax: Record<string, string> = {};
  let matchedBinary: Buffer | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;

    if (header.every((b) => b === 0)) {
      break;
    }

    const rawName = readTarString(header, 0, 100);
    const rawPrefix = readTarString(header, 345, 155);
    const typeByte = header[156];
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    let size = readTarSize(header, 124, 12);

    const paxSizeRaw = nextPax.size ?? globalPax.size;
    if (paxSizeRaw !== undefined) {
      const paxSize = Number.parseInt(paxSizeRaw, 10);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) throw new Error('invalid_pax_size');
      size = paxSize;
    }

    if (offset + size > tar.length) {
      throw new Error('truncated_tar_entry');
    }

    const dataStart = offset;
    const dataEnd = offset + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    if (typeflag === 'x') {
      nextPax = { ...nextPax, ...parsePaxRecords(tar.subarray(dataStart, dataEnd)) };
      continue;
    }
    if (typeflag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(tar.subarray(dataStart, dataEnd)) };
      continue;
    }
    if (typeflag === 'L') {
      nextGnuLongName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0.*$/, '');
      continue;
    }

    const headerCombinedName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const effectiveRawName = nextPax.path ?? nextGnuLongName ?? globalPax.path ?? headerCombinedName;
    const effectiveLinkName = nextPax.linkpath ?? readTarString(header, 157, 100);
    nextPax = {};
    nextGnuLongName = null;

    if (typeflag !== '0' && typeflag !== '5') {
      throw new Error(`unsafe_tar_entry_type:${typeflag}:${effectiveRawName || effectiveLinkName}`);
    }

    const normalized = validateTarEntryPath(effectiveRawName, typeflag);

    if (typeflag === '0' && normalized && wanted.has(normalized)) {
      if (size === 0) throw new Error('empty_binary_in_tarball');
      if (!matchedBinary) {
        matchedBinary = Buffer.from(tar.subarray(dataStart, dataEnd));
      }
    }
  }

  if (!matchedBinary) {
    throw new Error('binary_not_found_in_tarball');
  }
  return matchedBinary;
}
