#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { basename, join, posix as pathPosix, resolve } from 'node:path';
import edgeTargets from '../shared/controlled-node-edge-targets.json' with { type: 'json' };
import { isModuleEntry } from './module-entry.mjs';

export const DEFAULT_SSH_PORT = 22;
export const DEFAULT_PORTS = Object.freeze([22, 80, 443, 8080]);
export const MAX_PORTS = 16;
export const DEFAULT_CONCURRENCY = 32;
export const MAX_CONCURRENCY = 128;
export const DEFAULT_TIMEOUT_MS = 1_000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 10_000;
export const MIN_CIDR_PREFIX = 22;
export const AUTO_LAN_MAX_PREFIX = 24;
export const MAX_SCAN_TARGETS = 1_024;
export const MAX_HTTP_BODY_BYTES = 64 * 1024;
export const MAX_SSH_BANNER_BYTES = 256;

export const ENROLLMENT_BLOB_MAGIC = Buffer.from('IMCODESENROLLv1', 'ascii');
export const ENROLLMENT_BLOB_VERSION = 1;
export const ENROLLMENT_BLOB_MAX_BODY_BYTES = 32 * 1024;
export const ENROLLMENT_FOOTER_LEN = 4 + ENROLLMENT_BLOB_MAGIC.length + 1;

export const AIKVM_CONFIG_FILENAME = 'aikvm.json';
export const CREDENTIAL_FILENAME = 'credential.json';
export const PUBLIC_IDENTITY_FILENAME = 'public-identity.json';
export const LEGACY_ENROLL_FILENAME = 'enroll.json';
export const DEFAULT_BIN_DEST = '/usr/local/bin/imcodes-edge';
export const DEFAULT_STATE_DIR = '/var/lib/imcodes-node';
export const DEFAULT_UNIT_NAME = 'edge-ctl.service';
export const DEFAULT_SYSTEMD_DIR = '/etc/systemd/system';
export const DEFAULT_KVMD_DISCOVERY_PORTS = Object.freeze([
  { protocol: 'http:', port: '80' },
  { protocol: 'http:', port: '8080' },
  { protocol: 'https:', port: '443' },
]);

export const ALLOWED_STRICT_HOST_KEY_MODES = Object.freeze(['yes', 'accept-new', 'no']);
export const ALLOWED_KVM_DRIVERS = Object.freeze([
  'auto',
  'kvmd',
  'onekvm',
  'pikvm',
  'blikvm',
  'jetkvm',
  'nanokvm',
  'v4l2_hid',
  'custom',
]);

export const EDGE_LINUX_TARGETS = Object.freeze([
  edgeTargets.LINUX_ARMV7,
  edgeTargets.LINUX_ARM64,
  edgeTargets.LINUX_X64,
]);

const REMOTE_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
const UNIT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}\.service$/;
const SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const FORBIDDEN_STATE_DIRS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/usr/local',
  '/var',
  '/var/lib',
  '/var/tmp',
]);

const ALLOWED_PRIVATE_BLOCKS = Object.freeze([
  { name: 'rfc1918_10', start: ipv4ToInt('10.0.0.0'), end: ipv4ToInt('10.255.255.255') },
  { name: 'rfc1918_172_16', start: ipv4ToInt('172.16.0.0'), end: ipv4ToInt('172.31.255.255') },
  { name: 'rfc1918_192_168', start: ipv4ToInt('192.168.0.0'), end: ipv4ToInt('192.168.255.255') },
  { name: 'link_local', start: ipv4ToInt('169.254.0.0'), end: ipv4ToInt('169.254.255.255') },
  { name: 'loopback', start: ipv4ToInt('127.0.0.0'), end: ipv4ToInt('127.255.255.255') },
]);

const AUTO_LAN_BLOCKS = Object.freeze([
  ALLOWED_PRIVATE_BLOCKS[0],
  ALLOWED_PRIVATE_BLOCKS[1],
  ALLOWED_PRIVATE_BLOCKS[2],
  ALLOWED_PRIVATE_BLOCKS[3],
]);

export function isValidIpv4(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

export function ipv4ToInt(ip) {
  if (!isValidIpv4(ip)) {
    throw new Error(`invalid_ipv4:${String(ip)}`);
  }
  const [a, b, c, d] = ip.trim().split('.').map(Number);
  return (((a << 24) >>> 0) + (b << 16) + (c << 8) + d) >>> 0;
}

export function intToIpv4(num) {
  const u = num >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

export function isIntInRanges(value, ranges) {
  const u = value >>> 0;
  return ranges.some((r) => u >= r.start && u <= r.end);
}

export function isAllowedScanRange(start, end) {
  const s = start >>> 0;
  const e = end >>> 0;
  if (s > e) return false;
  return ALLOWED_PRIVATE_BLOCKS.some((block) => s >= block.start && e <= block.end);
}

export function isAllowedScanIp(ip) {
  if (!isValidIpv4(ip)) return false;
  return isIntInRanges(ipv4ToInt(ip), ALLOWED_PRIVATE_BLOCKS);
}

export function prefixToMask(prefix) {
  if (prefix === 0) return 0;
  return (0xffffffff << (32 - prefix)) >>> 0;
}

export function parseCidr(raw, options = {}) {
  if (typeof raw !== 'string') {
    throw new Error('invalid_cidr:expected_string');
  }
  const trimmed = raw.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash !== trimmed.lastIndexOf('/')) {
    throw new Error(`invalid_cidr:${trimmed}`);
  }
  const ipPart = trimmed.slice(0, slash);
  const prefixPart = trimmed.slice(slash + 1);
  if (!isValidIpv4(ipPart) || !/^(?:0|[1-9]\d?)$/.test(prefixPart)) {
    throw new Error(`invalid_cidr:${trimmed}`);
  }
  const prefix = Number(prefixPart);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`invalid_cidr_prefix:${trimmed}`);
  }
  const minPrefix = options.minPrefix ?? MIN_CIDR_PREFIX;
  if (prefix < minPrefix) {
    throw new Error(`cidr_too_large:${trimmed}:min_prefix_/${minPrefix}`);
  }
  const mask = prefixToMask(prefix);
  const network = (ipv4ToInt(ipPart) & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  const count = broadcast - network + 1;
  if (!options.allowPublic && !isAllowedScanRange(network, broadcast)) {
    throw new Error(`public_cidr_forbidden:${trimmed}`);
  }
  if (count > MAX_SCAN_TARGETS) {
    throw new Error(`cidr_too_large:${trimmed}:count_${count}`);
  }
  const ips = [];
  if (prefix === 32) {
    ips.push(intToIpv4(network));
  } else if (prefix === 31) {
    ips.push(intToIpv4(network), intToIpv4(broadcast));
  } else {
    for (let addr = network + 1; addr < broadcast; addr += 1) {
      ips.push(intToIpv4(addr));
    }
  }
  return {
    cidr: `${intToIpv4(network)}/${prefix}`,
    network: intToIpv4(network),
    broadcast: intToIpv4(broadcast),
    prefix,
    totalAddresses: count,
    ips,
  };
}

export function deriveAutoLanCidrs(interfaces = os.networkInterfaces()) {
  const seen = new Set();
  const cidrs = [];
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4 || !isValidIpv4(entry.address)) continue;
      const addrInt = ipv4ToInt(entry.address);
      if (!isIntInRanges(addrInt, AUTO_LAN_BLOCKS)) continue;
      let prefix = AUTO_LAN_MAX_PREFIX;
      if (typeof entry.cidr === 'string' && entry.cidr.includes('/')) {
        const parsedPrefix = Number(entry.cidr.slice(entry.cidr.lastIndexOf('/') + 1));
        if (Number.isInteger(parsedPrefix) && parsedPrefix >= 0 && parsedPrefix <= 32) {
          prefix = Math.max(parsedPrefix, AUTO_LAN_MAX_PREFIX);
        }
      }
      const mask = prefixToMask(prefix);
      const network = (addrInt & mask) >>> 0;
      const normalized = `${intToIpv4(network)}/${prefix}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        cidrs.push(normalized);
      }
    }
  }
  return cidrs;
}

export function expandTargets({ autoLan = false, cidrs = [], ips = [], interfaces } = {}) {
  const ordered = [];
  const seen = new Set();
  const effectiveCidrs = [...cidrs];
  if (autoLan) {
    effectiveCidrs.push(...deriveAutoLanCidrs(interfaces));
  }

  for (const rawCidr of effectiveCidrs) {
    const parsed = parseCidr(rawCidr);
    for (const ip of parsed.ips) {
      if (!seen.has(ip)) {
        seen.add(ip);
        ordered.push(ip);
        if (ordered.length > MAX_SCAN_TARGETS) {
          throw new Error(`too_many_targets:max_${MAX_SCAN_TARGETS}`);
        }
      }
    }
  }

  const explicitIps = [];
  const explicitSet = new Set();
  for (const rawIp of ips) {
    if (!isValidIpv4(rawIp)) {
      throw new Error(`invalid_ip:${String(rawIp)}`);
    }
    const normalized = rawIp.trim();
    if (normalized === '0.0.0.0' || normalized === '255.255.255.255') {
      throw new Error(`forbidden_ip:${normalized}`);
    }
    if (!explicitSet.has(normalized)) {
      explicitSet.add(normalized);
      explicitIps.push(normalized);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ordered.push(normalized);
      if (ordered.length > MAX_SCAN_TARGETS) {
        throw new Error(`too_many_targets:max_${MAX_SCAN_TARGETS}`);
      }
    }
  }

  return {
    cidrs: effectiveCidrs,
    ips: ordered,
    explicitIps,
  };
}

export function validatePorts(rawPorts) {
  const list = Array.isArray(rawPorts) ? rawPorts : DEFAULT_PORTS;
  if (list.length === 0 || list.length > MAX_PORTS) {
    throw new Error(`invalid_ports:count_${list.length}`);
  }
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(`invalid_port:${String(raw)}`);
    }
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

export function validateRemotePath(rawPath, label = 'path') {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 256) {
    throw new Error(`invalid_${label}`);
  }
  if (!REMOTE_PATH_RE.test(rawPath) || rawPath.includes('..') || rawPath.includes('//')) {
    throw new Error(`invalid_${label}`);
  }
  const normalized = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  if (label === 'state_dir' && (FORBIDDEN_STATE_DIRS.has(normalized) || normalized.split('/').filter(Boolean).length < 2)) {
    throw new Error('invalid_state_dir');
  }
  if (label === 'bin_dest' && (normalized === '/' || pathPosix.basename(normalized) === '' || FORBIDDEN_STATE_DIRS.has(normalized))) {
    throw new Error('invalid_bin_dest');
  }
  return normalized;
}

export function validateUnitName(rawUnit) {
  if (typeof rawUnit !== 'string' || !UNIT_NAME_RE.test(rawUnit)) {
    throw new Error(`invalid_unit_name:${String(rawUnit)}`);
  }
  return rawUnit;
}

export function validateSshUser(rawUser) {
  if (typeof rawUser !== 'string' || !SSH_USER_RE.test(rawUser)) {
    throw new Error(`invalid_ssh_user:${String(rawUser)}`);
  }
  return rawUser;
}

export function validateEnvVarName(rawName, label = 'env_var') {
  if (typeof rawName !== 'string' || !ENV_VAR_RE.test(rawName)) {
    throw new Error(`invalid_${label}:${String(rawName)}`);
  }
  return rawName;
}

export function validateStrictHostKeyChecking(rawMode) {
  const mode = typeof rawMode === 'string' ? rawMode.trim() : 'yes';
  if (!ALLOWED_STRICT_HOST_KEY_MODES.includes(mode)) {
    throw new Error(`invalid_strict_host_key_checking:${mode}`);
  }
  return mode;
}

export function isLoopbackHostname(rawHost) {
  const host = String(rawHost ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  if (isValidIpv4(host)) {
    return (ipv4ToInt(host) >>> 24) === 127;
  }
  return false;
}

export function normalizeServerOrigin(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new Error('invalid_server_url');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('invalid_server_url');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
    throw new Error(`disallowed_server_scheme:${parsed.protocol.replace(':', '')}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('credentials_in_url_forbidden');
  }
  return parsed.origin;
}

/**
 * Mirrors `validate_kvm_endpoint_url` in `crates/imcodes-edge/src/kvm/driver.rs`.
 */
export function validateKvmEndpointUrl(rawUrl, { allowNonLoopback = false, allowedHosts = [] } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('invalid_kvm_url');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('invalid_kvm_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('invalid_kvm_url_scheme');
  }
  if (parsed.username || parsed.password) {
    throw new Error('invalid_kvm_url');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    throw new Error('invalid_kvm_url');
  }
  const normalizedAllow = Array.isArray(allowedHosts)
    ? allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    : [];
  const allowlisted = normalizedAllow.includes(host);
  if (!isLoopbackHostname(host) && !allowNonLoopback && !allowlisted) {
    throw new Error('kvm_url_ssrf_blocked');
  }
  return parsed.toString().replace(/\/$/, '');
}

export function inspectEmbeddedEnrollmentTrailer(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    return { state: 'none' };
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < ENROLLMENT_FOOTER_LEN) {
    return { state: 'none' };
  }
  const footerStart = buf.length - ENROLLMENT_FOOTER_LEN;
  const magic = buf.subarray(footerStart + 4, buf.length - 1);
  if (!magic.equals(ENROLLMENT_BLOB_MAGIC)) {
    return { state: 'none' };
  }
  const version = buf[buf.length - 1];
  if (version !== ENROLLMENT_BLOB_VERSION) {
    return { state: 'invalid', error: 'unsupported_trailer_version' };
  }
  const bodyLen = buf.readUInt32LE(footerStart);
  if (bodyLen === 0 || bodyLen > ENROLLMENT_BLOB_MAX_BODY_BYTES || bodyLen > footerStart) {
    return { state: 'invalid', error: 'invalid_trailer_body_length' };
  }
  let parsed;
  try {
    const rawJson = buf.subarray(bodyStartFor(footerStart, bodyLen), footerStart).toString('utf8');
    parsed = JSON.parse(rawJson);
  } catch {
    return { state: 'invalid', error: 'invalid_trailer_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { state: 'invalid', error: 'invalid_trailer_payload' };
  }
  try {
    normalizeServerOrigin(parsed.serverUrl);
  } catch {
    return { state: 'invalid', error: 'invalid_trailer_payload' };
  }
  if (typeof parsed.enrollToken !== 'string' || !parsed.enrollToken.trim() || parsed.enrollToken.length > 4096) {
    return { state: 'invalid', error: 'invalid_trailer_payload' };
  }
  return { state: 'valid' };
}

function bodyStartFor(footerStart, bodyLen) {
  return footerStart - bodyLen;
}

export function hasEmbeddedEnrollmentTrailer(bytes) {
  return inspectEmbeddedEnrollmentTrailer(bytes).state === 'valid';
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function redactSecrets(input, secrets = []) {
  let out = String(input ?? '');
  for (const raw of secrets) {
    if (typeof raw === 'string' && raw.length > 0) {
      out = out.split(raw).join('[REDACTED]');
    }
  }
  out = out.replace(
    /((?:enroll[_-]?token|password|passwd|secret|token|authorization)\s*["']?\s*[:=]\s*["']?)([^"'\s,&}]+)/gi,
    '$1[REDACTED]',
  );
  return out;
}

export function redactValue(value, secrets = []) {
  if (typeof value === 'string') {
    return redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, secrets);
    }
    return out;
  }
  return value;
}

export function mapRemoteArchToTarget(unameMachine) {
  const arch = String(unameMachine ?? '').trim().toLowerCase();
  if (arch === 'armv7l' || arch === 'armv7' || arch === 'armhf' || arch === 'arm') {
    return edgeTargets.LINUX_ARMV7;
  }
  if (arch === 'aarch64' || arch === 'arm64') {
    return edgeTargets.LINUX_ARM64;
  }
  if (arch === 'x86_64' || arch === 'amd64' || arch === 'x64') {
    return edgeTargets.LINUX_X64;
  }
  return null;
}

function isStandardDiscoveryEndpoint(parsedUrl) {
  const effPort = parsedUrl.port || (parsedUrl.protocol === 'https:' ? '443' : '80');
  return DEFAULT_KVMD_DISCOVERY_PORTS.some(
    (entry) => entry.protocol === parsedUrl.protocol && entry.port === effPort,
  );
}

/**
 * Generates an `aikvm.json` matching `KvmFileConfig` in `crates/imcodes-edge/src/kvm/driver.rs`
 * AND accepted by `validate_kvm_endpoint_url` on the target device itself.
 */
export function buildAikvmConfig(scanResult, options = {}) {
  const requested = typeof options.driver === 'string' ? options.driver.trim().toLowerCase() : '';
  const detected = scanResult?.detectedBackend && ALLOWED_KVM_DRIVERS.includes(scanResult.detectedBackend)
    ? scanResult.detectedBackend
    : 'auto';
  const driver = requested || detected;
  if (!ALLOWED_KVM_DRIVERS.includes(driver)) {
    throw new Error(`invalid_kvm_driver:${driver}`);
  }
  const allowInsecureTls = Boolean(options.allowInsecureTls);
  const allowNonLoopback = Boolean(options.allowNonLoopback);
  const allowedHosts = Array.isArray(options.allowedHosts)
    ? options.allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    : [];

  const cfg = {
    driver,
    autoDiscover: driver === 'auto',
    allowInsecureTls,
    allowNonLoopback,
    allowedHosts,
  };

  if (options.kvmUrl) {
    cfg.url = validateKvmEndpointUrl(options.kvmUrl, { allowNonLoopback, allowedHosts });
    cfg.autoDiscover = false;
    return cfg;
  }

  if (scanResult?.httpUrl && driver !== 'auto' && driver !== 'v4l2_hid') {
    let parsed;
    try {
      parsed = new URL(scanResult.httpUrl);
    } catch {
      throw new Error('invalid_kvm_url');
    }
    if (isLoopbackHostname(parsed.hostname)) {
      cfg.url = validateKvmEndpointUrl(scanResult.httpUrl, { allowNonLoopback, allowedHosts });
      cfg.autoDiscover = false;
    } else if (isStandardDiscoveryEndpoint(parsed)) {
      // imcodes-edge runs locally on the KVM box; omit LAN IP so Rust probes loopback DEFAULT_DISCOVERY_ENDPOINTS.
      cfg.autoDiscover = true;
    } else {
      const effPort = parsed.port ? `:${parsed.port}` : '';
      const loopbackUrl = `${parsed.protocol}//127.0.0.1${effPort}`;
      cfg.url = validateKvmEndpointUrl(loopbackUrl, { allowNonLoopback, allowedHosts });
      cfg.autoDiscover = false;
    }
  }

  return cfg;
}

/**
 * Exact match with `render_linux_systemd_unit` in `crates/imcodes-edge/src/service.rs`.
 */
export function renderLinuxSystemdUnit(binPath, credentialPath, stateDir) {
  const bin = validateRemotePath(binPath, 'bin_dest');
  const cred = validateRemotePath(credentialPath, 'credential_path');
  const state = validateRemotePath(stateDir, 'state_dir');
  return [
    '[Unit]',
    'Description=IM.codes Agent',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${bin} --headless --credential ${cred} --state-dir ${state}`,
    'Restart=always',
    'RestartSec=5',
    'WatchdogSec=180',
    'NotifyAccess=all',
    'KillMode=process',
    'MemoryAccounting=yes',
    'MemoryMax=2G',
    'TasksMax=2048',
    'OOMPolicy=continue',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

export function extractHtmlTitle(html) {
  if (typeof html !== 'string' || !html) return null;
  const match = html.match(/<title[^>]*>([\s\S]{0,512}?)<\/title>/i);
  if (!match) return null;
  const cleaned = match[1]
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || null;
}

function detectBrandFromText(text) {
  const lower = String(text ?? '').toLowerCase();
  if (lower.includes('one-kvm') || lower.includes('onekvm')) return 'onekvm';
  if (lower.includes('blikvm') || lower.includes('bli-kvm')) return 'blikvm';
  if (lower.includes('pikvm') || lower.includes('pi-kvm')) return 'pikvm';
  if (lower.includes('nanokvm') || lower.includes('nano-kvm')) return 'nanokvm';
  if (lower.includes('jetkvm') || lower.includes('jet-kvm')) return 'jetkvm';
  if (lower.includes('kvmd')) return 'kvmd';
  return null;
}

export function classifyKvmApiInfoPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.ok === true && payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)) {
    const res = payload.result;
    const hasKvmdKey = ['system', 'hw', 'extras', 'meta', 'kvmd'].some((k) => Object.prototype.hasOwnProperty.call(res, k));
    if (hasKvmdKey) {
      const hintText = JSON.stringify({
        kvmd: res.kvmd,
        meta: res.meta,
        system: res.system?.kvmd,
        hw: res.hw?.platform,
      });
      const brand = detectBrandFromText(hintText) ?? 'kvmd';
      return {
        detectedBackend: brand,
        confidence: 'high',
        fingerprint: `kvmd_api_info:${brand}`,
      };
    }
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'ok') && !Object.prototype.hasOwnProperty.call(payload, 'result')) {
    const hasVersion = typeof payload.version === 'string' && payload.version.trim().length > 0;
    const hasMetadata =
      (payload.capabilities && typeof payload.capabilities === 'object' && !Array.isArray(payload.capabilities))
      || (payload.platform && typeof payload.platform === 'object' && !Array.isArray(payload.platform));
    if (hasVersion && hasMetadata) {
      return {
        detectedBackend: 'onekvm',
        confidence: 'high',
        fingerprint: 'onekvm_v2_api_info',
      };
    }
  }
  return null;
}

export function classifyNanoKvmPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : null;
  if (
    payload.code === 0
    && data
    && ['mdns', 'ip', 'image', 'application', 'deviceKey'].some((k) => Object.prototype.hasOwnProperty.call(data, k))
  ) {
    return {
      detectedBackend: 'nanokvm',
      confidence: 'high',
      fingerprint: 'nanokvm_api_vm_info',
    };
  }
  return null;
}

export function classifyKvmStatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.ok === true && payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)) {
    const res = payload.result;
    if (['streamer', 'hid', 'msd', 'atx'].some((k) => Object.prototype.hasOwnProperty.call(res, k))) {
      const brand = detectBrandFromText(JSON.stringify(res)) ?? 'kvmd';
      return {
        detectedBackend: brand,
        confidence: 'high',
        fingerprint: `kvmd_state:${brand}`,
      };
    }
  }
  return null;
}

export function classifyHtmlFingerprint(html) {
  const title = extractHtmlTitle(html);
  const brand = detectBrandFromText(title ?? '') ?? detectBrandFromText(html);
  if (!brand) {
    return { title, match: null };
  }
  return {
    title,
    match: {
      detectedBackend: brand,
      confidence: title && detectBrandFromText(title) ? 'medium' : 'low',
      fingerprint: `html_signature:${brand}`,
    },
  };
}

export function defaultProbeTcpBanner(ip, port, timeoutMs) {
  return new Promise((resolveProbe) => {
    let settled = false;
    let banner = '';
    let bannerTimer = null;
    const deadlineTimer = setTimeout(() => done({ open: false, banner: null, error: 'timeout' }), timeoutMs);
    const socket = net.createConnection({ host: ip, port });
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (bannerTimer) clearTimeout(bannerTimer);
      socket.destroy();
      resolveProbe(result);
    };
    socket.on('connect', () => {
      bannerTimer = setTimeout(
        () => done({ open: true, banner: banner.trim() || null, error: null }),
        Math.min(timeoutMs, 350),
      );
    });
    socket.on('data', (chunk) => {
      if (banner.length < MAX_SSH_BANNER_BYTES) {
        banner += chunk.toString('utf8').replace(/[\u0000-\u001f\u007f]+/g, ' ');
      }
      if (banner.includes('SSH-') || banner.length >= MAX_SSH_BANNER_BYTES) {
        done({ open: true, banner: banner.slice(0, MAX_SSH_BANNER_BYTES).trim() || null, error: null });
      }
    });
    socket.on('end', () => done({ open: Boolean(banner), banner: banner.trim() || null, error: banner ? null : 'closed' }));
    socket.on('close', () => done({ open: Boolean(banner), banner: banner.trim() || null, error: banner ? null : 'closed' }));
    socket.on('error', (err) => done({ open: false, banner: null, error: err?.code || 'connect_error' }));
  });
}

export function defaultHttpGet(urlStr, timeoutMs) {
  return new Promise((resolveReq) => {
    let settled = false;
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolveReq({ ok: false, status: null, contentType: '', body: '', error: 'invalid_url', truncated: false });
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    let req = null;
    const done = (result, shouldDestroy = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (shouldDestroy && req) {
        req.destroy();
      }
      resolveReq(result);
    };
    // Hard wall-clock deadline covers slow-drip streams and aborted responses.
    const deadlineTimer = setTimeout(
      () => done({ ok: false, status: null, contentType: '', body: '', error: 'timeout', truncated: false }, true),
      timeoutMs,
    );
    req = lib.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          Accept: 'application/json,text/html;q=0.9,*/*;q=0.1',
          'User-Agent': 'imcodes-aikvm-lan-provision/1.0',
        },
        // Credential-free read-only fingerprint probe only; never sends tokens/cookies and never mutates global TLS settings.
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let ended = false;
        const status = res.statusCode ?? null;
        const contentType = String(res.headers['content-type'] ?? '');
        res.on('data', (chunk) => {
          if (settled) return;
          const remaining = MAX_HTTP_BODY_BYTES - total;
          if (remaining > 0) {
            const slice = chunk.subarray(0, remaining);
            chunks.push(slice);
            total += slice.length;
          }
          if (total >= MAX_HTTP_BODY_BYTES) {
            done(
              {
                ok: true,
                status,
                contentType,
                body: Buffer.concat(chunks).toString('utf8'),
                error: null,
                truncated: true,
              },
              true,
            );
          }
        });
        res.on('end', () => {
          ended = true;
          done({
            ok: true,
            status,
            contentType,
            body: Buffer.concat(chunks).toString('utf8'),
            error: null,
            truncated: false,
          });
        });
        res.on('aborted', () => {
          done({ ok: false, status, contentType, body: '', error: 'response_aborted', truncated: false }, true);
        });
        res.on('error', (err) => {
          done({ ok: false, status, contentType, body: '', error: err?.code || 'response_error', truncated: false }, true);
        });
        res.on('close', () => {
          if (!ended) {
            done({ ok: false, status, contentType, body: '', error: 'response_closed', truncated: false }, true);
          }
        });
      },
    );
    req.on('error', (err) => {
      done({ ok: false, status: null, contentType: '', body: '', error: err?.code || 'http_error', truncated: false }, true);
    });
    req.on('close', () => {
      done({ ok: false, status: null, contentType: '', body: '', error: 'request_closed', truncated: false });
    });
    req.end();
  });
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function probeSingleHost(ip, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sshPort = options.sshPort ?? DEFAULT_SSH_PORT;
  const ports = options.ports ?? DEFAULT_PORTS;
  const httpPorts = ports.filter((p) => p !== sshPort);
  const probeTcp = options.probeTcpBanner ?? defaultProbeTcpBanner;
  const httpGet = options.httpGet ?? defaultHttpGet;

  const result = {
    ip,
    detectedBackend: 'unknown',
    confidence: 'none',
    sshOpen: false,
    sshBanner: null,
    httpUrl: null,
    httpStatus: null,
    httpTitle: null,
    fingerprint: null,
    error: null,
  };

  if (ports.includes(sshPort)) {
    const ssh = await probeTcp(ip, sshPort, timeoutMs);
    result.sshOpen = Boolean(ssh.open);
    result.sshBanner = ssh.banner ?? null;
  }

  let bestMatch = null;
  for (const port of httpPorts) {
    const scheme = port === 443 || port === 8443 ? 'https' : 'http';
    const baseUrl = `${scheme}://${ip}:${port}`;

    const apiInfo = await httpGet(`${baseUrl}/api/info`, timeoutMs);
    if (apiInfo.ok && !apiInfo.truncated) {
      result.httpUrl ??= baseUrl;
      result.httpStatus ??= apiInfo.status;
      const match = classifyKvmApiInfoPayload(tryParseJson(apiInfo.body));
      if (match) {
        bestMatch = { ...match, httpUrl: baseUrl, httpStatus: apiInfo.status };
        break;
      }
    }

    const nano = await httpGet(`${baseUrl}/api/vm/info`, timeoutMs);
    if (nano.ok && !nano.truncated) {
      result.httpUrl ??= baseUrl;
      result.httpStatus ??= nano.status;
      const match = classifyNanoKvmPayload(tryParseJson(nano.body));
      if (match) {
        bestMatch = { ...match, httpUrl: baseUrl, httpStatus: nano.status };
        break;
      }
    }

    const state = await httpGet(`${baseUrl}/state`, timeoutMs);
    if (state.ok && !state.truncated) {
      result.httpUrl ??= baseUrl;
      result.httpStatus ??= state.status;
      const match = classifyKvmStatePayload(tryParseJson(state.body));
      if (match) {
        bestMatch = { ...match, httpUrl: baseUrl, httpStatus: state.status };
        break;
      }
    }

    const root = await httpGet(`${baseUrl}/`, timeoutMs);
    if (root.ok) {
      result.httpUrl ??= baseUrl;
      result.httpStatus ??= root.status;
      const htmlInfo = classifyHtmlFingerprint(root.body);
      if (htmlInfo.title && !result.httpTitle) {
        result.httpTitle = htmlInfo.title;
      }
      if (htmlInfo.match && !bestMatch) {
        bestMatch = {
          ...htmlInfo.match,
          httpUrl: baseUrl,
          httpStatus: root.status,
          httpTitle: htmlInfo.title,
        };
      }
    }
  }

  if (bestMatch) {
    result.detectedBackend = bestMatch.detectedBackend;
    result.confidence = bestMatch.confidence;
    result.fingerprint = bestMatch.fingerprint;
    result.httpUrl = bestMatch.httpUrl;
    result.httpStatus = bestMatch.httpStatus;
    if (bestMatch.httpTitle) result.httpTitle = bestMatch.httpTitle;
  }

  if (!result.sshOpen && !result.httpUrl) {
    result.error = 'unreachable';
  }
  return result;
}

export async function scanHosts(ips, options = {}) {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error(`invalid_concurrency:${concurrency}`);
  }
  const results = new Array(ips.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= ips.length) return;
      try {
        results[idx] = await probeSingleHost(ips[idx], options);
      } catch (err) {
        results[idx] = {
          ip: ips[idx],
          detectedBackend: 'unknown',
          confidence: 'none',
          sshOpen: false,
          sshBanner: null,
          httpUrl: null,
          httpStatus: null,
          httpTitle: null,
          fingerprint: null,
          error: err instanceof Error ? err.message : 'probe_error',
        };
      }
    }
  }

  const workerCount = Math.min(concurrency, ips.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export function resolveEdgeBinaryForTarget(target, { edgeBin, edgeBinDir } = {}) {
  if (!target) return null;
  if (edgeBin) {
    const abs = resolve(edgeBin);
    return existsSync(abs) && statSync(abs).isFile() ? abs : null;
  }
  if (edgeBinDir) {
    const base = resolve(edgeBinDir);
    const triple = target.rustTriples?.[0];
    const candidates = [
      join(base, target.fileName),
      join(base, `imcodes-edge-${target.platformKey}`),
      ...(triple
        ? [
            join(base, triple, target.binName),
            join(base, `imcodes-edge-${triple}`),
          ]
        : []),
    ];
    for (const cand of candidates) {
      if (existsSync(cand) && statSync(cand).isFile()) {
        return cand;
      }
    }
  }
  return null;
}

export function computeFileSha256(filePath) {
  const bytes = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes,
  };
}

export function buildSshArgs(hostIp, options, remoteCommand) {
  const sshPort = options.sshPort ?? DEFAULT_SSH_PORT;
  const user = validateSshUser(options.sshUser);
  const strictMode = validateStrictHostKeyChecking(options.strictHostKeyChecking);
  const args = [
    '-p', String(sshPort),
    '-o', 'BatchMode=' + (options.sshPassword ? 'no' : 'yes'),
    '-o', `ConnectTimeout=${Math.max(1, Math.ceil((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000))}`,
    '-o', `StrictHostKeyChecking=${strictMode}`,
  ];
  if (options.knownHosts) {
    args.push('-o', `UserKnownHostsFile=${options.knownHosts}`);
  }
  if (options.sshKey) {
    args.push('-i', options.sshKey);
  }
  args.push(`${user}@${hostIp}`, remoteCommand);
  return args;
}

export async function defaultSshExec({ hostIp, remoteCommand, stdin, options }) {
  const sshArgs = buildSshArgs(hostIp, options, remoteCommand);
  const useSshPass = Boolean(options.sshPassword);
  const cmd = useSshPass ? 'sshpass' : 'ssh';
  const args = useSshPass ? ['-e', 'ssh', ...sshArgs] : sshArgs;
  const env = useSshPass ? { ...process.env, SSHPASS: options.sshPassword } : process.env;
  const timeoutMs = Math.max(10_000, (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) * 10);

  return new Promise((resolveExec) => {
    const child = execFile(
      cmd,
      args,
      {
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolveExec({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        resolveExec({
          code: typeof err?.code === 'number' ? err.code : 1,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' && stderr.length > 0 ? stderr : String(err?.message ?? 'ssh_failed'),
        });
      },
    );
    if (child.stdin) {
      // Prevent EPIPE when remote closes early before consuming all stdin.
      child.stdin.on('error', () => {});
      if (stdin !== undefined) {
        child.stdin.end(stdin);
      }
    }
  });
}

export function buildEnrollmentPayload({ serverUrl, enrollToken, enrollFile, ownerName, withRemoteDesktop }) {
  if (enrollFile) {
    let raw;
    try {
      raw = readFileSync(enrollFile, 'utf8');
    } catch {
      throw new Error('enroll_file_read_failed');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.trim());
    } catch {
      throw new Error('enroll_file_invalid_json');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('enroll_file_invalid_shape');
    }
    const normalizedUrl = normalizeServerOrigin(parsed.serverUrl);
    if (typeof parsed.enrollToken !== 'string' || !parsed.enrollToken.trim() || parsed.enrollToken.length > 4096) {
      throw new Error('invalid_enroll_token');
    }
    return {
      serverUrl: normalizedUrl,
      enrollToken: parsed.enrollToken.trim(),
      abiProfile: parsed.abiProfile ?? 'edge',
      ...(parsed.ownerName ? { ownerName: String(parsed.ownerName) } : {}),
      ...(typeof parsed.withRemoteDesktop === 'boolean' ? { withRemoteDesktop: parsed.withRemoteDesktop } : {}),
    };
  }
  if (!serverUrl && !enrollToken) return null;
  if (!serverUrl || !enrollToken) {
    throw new Error('enroll_requires_both_server_url_and_token');
  }
  const normalizedUrl = normalizeServerOrigin(serverUrl);
  const trimmedToken = enrollToken.trim();
  if (!trimmedToken || trimmedToken.length > 4096) {
    throw new Error('invalid_enroll_token');
  }
  return {
    serverUrl: normalizedUrl,
    enrollToken: trimmedToken,
    abiProfile: 'edge',
    ...(ownerName ? { ownerName: String(ownerName) } : {}),
    ...(typeof withRemoteDesktop === 'boolean' ? { withRemoteDesktop: withRemoteDesktop } : {}),
  };
}

function parseKeyValues(stdout) {
  const kv = new Map();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = line.indexOf('=');
    if (eq > 0) {
      kv.set(line.slice(0, eq), line.slice(eq + 1));
    }
  }
  return kv;
}

function parseInstallJsonResponse(stdout) {
  const lines = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = tryParseJson(lines[i]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  }
  return tryParseJson(String(stdout ?? '').trim());
}

function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function buildProbeCommand({ binDest, unitPath, defaultUnitPath, credentialPath, identityPath, aikvmConfigPath, legacyEnrollPath, stateDir, unitName }) {
  return [
    'printf "ARCH=%s\\n" "$(uname -m)"',
    `printf "BIN=%s\\n" "$(test -e ${shellQuote(binDest)} && echo 1 || echo 0)"`,
    `printf "UNIT=%s\\n" "$(test -e ${shellQuote(unitPath)} && echo 1 || echo 0)"`,
    `printf "DEFAULT_UNIT=%s\\n" "$(test -e ${shellQuote(defaultUnitPath)} && echo 1 || echo 0)"`,
    `printf "CRED=%s\\n" "$(test -e ${shellQuote(credentialPath)} && echo 1 || echo 0)"`,
    `printf "IDENTITY=%s\\n" "$(test -e ${shellQuote(identityPath)} && echo 1 || echo 0)"`,
    `printf "AIKVM=%s\\n" "$(test -e ${shellQuote(aikvmConfigPath)} && echo 1 || echo 0)"`,
    `printf "LEGACY_ENROLL=%s\\n" "$(test -e ${shellQuote(legacyEnrollPath)} && echo 1 || echo 0)"`,
    `printf "STATE_EXISTS=%s\\n" "$(test -e ${shellQuote(stateDir)} && echo 1 || echo 0)"`,
    `printf "ENABLED=%s\\n" "$(command -v systemctl >/dev/null 2>&1 && systemctl is-enabled ${shellQuote(unitName)} 2>/dev/null || echo unknown)"`,
    `printf "ACTIVE=%s\\n" "$(command -v systemctl >/dev/null 2>&1 && systemctl is-active ${shellQuote(unitName)} 2>/dev/null || echo unknown)"`,
    `if command -v systemctl >/dev/null 2>&1; then systemctl show -p MainPID -p ExecMainStartTimestampMonotonic ${shellQuote(unitName)} 2>/dev/null || true; fi`,
  ].join('; ');
}

function buildCredentialStateCommand(credentialPath) {
  const qCred = shellQuote(credentialPath);
  return [
    `if test ! -s ${qCred}; then echo CRED_STATE=missing;`,
    `elif command -v python3 >/dev/null 2>&1; then python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); ok=bool(str(d.get("serverId","")).strip() and str(d.get("token","")).strip()); cs=d.get("claimState"); print("CRED_STATE=" + ("invalid" if not ok else ("unclaimed" if cs=="unclaimed" else "claimed")))' ${qCred} 2>/dev/null || echo CRED_STATE=invalid;`,
    `elif grep -q '"serverId"[[:space:]]*:[[:space:]]*"[^"]' ${qCred} && grep -q '"token"[[:space:]]*:[[:space:]]*"[^"]' ${qCred}; then if grep -q '"claimState"[[:space:]]*:[[:space:]]*"unclaimed"' ${qCred}; then echo CRED_STATE=unclaimed; else echo CRED_STATE=claimed; fi;`,
    `else echo CRED_STATE=invalid; fi`,
  ].join(' ');
}

const REQUIRED_PROBE_KEYS = Object.freeze([
  'ARCH',
  'BIN',
  'UNIT',
  'CRED',
  'IDENTITY',
  'AIKVM',
  'LEGACY_ENROLL',
  'STATE_EXISTS',
  'ENABLED',
  'ACTIVE',
]);

function parseProbeSnapshot(stdout, { requireComplete = false } = {}) {
  const kv = parseKeyValues(stdout);
  if (requireComplete) {
    const missing = REQUIRED_PROBE_KEYS.filter((k) => !kv.has(k));
    if (missing.length > 0) {
      return { ok: false, missing };
    }
  }
  const activeState = kv.get('ACTIVE') ?? 'unknown';
  const enabledState = kv.get('ENABLED') ?? 'unknown';
  return {
    ok: true,
    unameMachine: kv.get('ARCH') ?? '',
    hadBin: kv.get('BIN') === '1',
    hadUnit: kv.get('UNIT') === '1',
    hadDefaultUnit: kv.get('DEFAULT_UNIT') === '1',
    hadCred: kv.get('CRED') === '1',
    hadIdentity: kv.get('IDENTITY') === '1',
    hadAikvm: kv.get('AIKVM') === '1',
    hadLegacyEnroll: kv.get('LEGACY_ENROLL') === '1',
    stateExisted: kv.get('STATE_EXISTS') === '1',
    enabledState,
    hadEnabled: enabledState === 'enabled' || enabledState === 'enabled-runtime',
    activeState,
    hadActive: activeState === 'active' || activeState === 'activating' || activeState === 'reloading',
    prevMainPid: kv.get('MainPID') ?? '',
    prevStartTs: kv.get('ExecMainStartTimestampMonotonic') ?? '',
  };
}

function hasAnyExistingArtifact(snap) {
  return (
    snap.hadBin
    || snap.hadUnit
    || snap.hadCred
    || snap.hadIdentity
    || snap.hadAikvm
    || snap.hadLegacyEnroll
    || snap.hadActive
    || snap.hadEnabled
  );
}

export async function provisionHost(scanResult, options = {}) {
  const apply = Boolean(options.apply);
  const binDest = validateRemotePath(options.binDest ?? DEFAULT_BIN_DEST, 'bin_dest');
  const binDir = pathPosix.dirname(binDest);
  const stateDir = validateRemotePath(options.stateDir ?? DEFAULT_STATE_DIR, 'state_dir');
  const stateParentDir = pathPosix.dirname(stateDir);
  const unitName = validateUnitName(options.unitName ?? DEFAULT_UNIT_NAME);
  const unitPath = `${DEFAULT_SYSTEMD_DIR}/${unitName}`;
  const defaultUnitPath = `${DEFAULT_SYSTEMD_DIR}/${DEFAULT_UNIT_NAME}`;
  const credentialPath = `${stateDir}/${CREDENTIAL_FILENAME}`;
  const identityPath = `${stateDir}/${PUBLIC_IDENTITY_FILENAME}`;
  const aikvmConfigPath = `${stateDir}/${AIKVM_CONFIG_FILENAME}`;
  const legacyEnrollPath = `${stateDir}/${LEGACY_ENROLL_FILENAME}`;
  const secrets = [options.sshPassword, options.enrollmentPayload?.enrollToken, options.kvmPassword].filter(Boolean);

  const plan = {
    ip: scanResult.ip,
    detectedBackend: scanResult.detectedBackend,
    sshOpen: scanResult.sshOpen,
    binDest,
    stateDir,
    unitPath,
    aikvmConfigPath,
    credentialPath,
    willEnroll: Boolean(options.enrollmentPayload),
  };

  if (!scanResult.sshOpen) {
    return { ...plan, action: 'skipped', status: 'skipped', reason: 'ssh_closed', error: null };
  }

  // Batch-discovered unknown SSH hosts are listed only; explicit --ip targets remain eligible.
  if (scanResult.detectedBackend === 'unknown' && !options.explicitTarget && !options.allowUnknown) {
    return { ...plan, action: 'skipped', status: 'skipped', reason: 'unrecognized_host', error: null };
  }

  let plannedAikvmConfig = null;
  try {
    plannedAikvmConfig = buildAikvmConfig(scanResult, options);
  } catch (err) {
    return {
      ...plan,
      action: 'validate_config',
      status: 'failed',
      reason: err instanceof Error ? err.message : 'invalid_aikvm_config',
      error: null,
    };
  }

  if (!apply) {
    return {
      ...plan,
      action: 'dry_run',
      status: 'planned',
      reason: 'dry_run_only',
      aikvmConfig: plannedAikvmConfig,
      error: null,
    };
  }

  const hasExplicitCredential = Boolean(options.sshKey || options.sshPassword);
  if (!options.sshUser || !hasExplicitCredential) {
    return {
      ...plan,
      action: 'skipped',
      status: 'skipped',
      reason: 'missing_ssh_credentials',
      nextStep: 'Provide --ssh-user <user> together with --ssh-key <path> or --ssh-password-env <VAR> and --apply.',
      error: null,
    };
  }
  validateSshUser(options.sshUser);
  const sshExec = options.sshExec ?? defaultSshExec;

  // 1. Read-only pre-flight probe (fail fast on unreachable/unsupported arch before locking).
  const probeCmd = buildProbeCommand({
    binDest,
    unitPath,
    defaultUnitPath,
    credentialPath,
    identityPath,
    aikvmConfigPath,
    legacyEnrollPath,
    stateDir,
    unitName,
  });

  const preProbeRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: probeCmd, options });
  if (preProbeRes.code !== 0) {
    return {
      ...plan,
      action: 'probe',
      status: 'failed',
      reason: 'ssh_probe_failed',
      error: redactSecrets(preProbeRes.stderr || `exit_${preProbeRes.code}`, secrets),
    };
  }

  const preSnap = parseProbeSnapshot(preProbeRes.stdout, { requireComplete: false });
  const preTarget = mapRemoteArchToTarget(preSnap.unameMachine);
  if (!preTarget) {
    return {
      ...plan,
      arch: preSnap.unameMachine || 'unknown',
      action: 'skipped',
      status: 'skipped',
      reason: `unsupported_arch:${preSnap.unameMachine || 'unknown'}`,
      error: null,
    };
  }
  if (hasAnyExistingArtifact(preSnap) && !options.force) {
    return {
      ...plan,
      arch: preSnap.unameMachine,
      rustTriple: preTarget.rustTriples[0],
      existingServiceActive: preSnap.hadActive,
      action: 'skipped',
      status: 'skipped',
      reason: 'already_provisioned',
      error: null,
    };
  }

  // 2. Match binary by arch, hash locally, and validate any embedded enrollment trailer BEFORE touching remote.
  const localBinPath = resolveEdgeBinaryForTarget(preTarget, {
    edgeBin: options.edgeBin,
    edgeBinDir: options.edgeBinDir,
  });
  if (!localBinPath) {
    return {
      ...plan,
      arch: preSnap.unameMachine,
      rustTriple: preTarget.rustTriples[0],
      action: 'failed',
      status: 'failed',
      reason: `missing_edge_binary:${preTarget.rustTriples[0]}`,
      error: null,
    };
  }
  const { sha256: expectedSha256, bytes: binBytes } = computeFileSha256(localBinPath);
  const trailerInfo = inspectEmbeddedEnrollmentTrailer(binBytes);
  if (trailerInfo.state === 'invalid') {
    return {
      ...plan,
      arch: preSnap.unameMachine,
      rustTriple: preTarget.rustTriples[0],
      action: 'validate_binary',
      status: 'failed',
      reason: trailerInfo.error,
      error: null,
    };
  }
  const embeddedEnrollment = trailerInfo.state === 'valid';
  const willRunInstaller = Boolean(options.enrollmentPayload) || embeddedEnrollment;

  const nonce = randomBytes(6).toString('hex');
  // Sorted multi-resource locks cover binDest, stateDir, and unitPath independently to avoid cross-path races.
  const resourceLocks = Array.from(
    new Set([
      `${binDir}/.imcodes-edge-bin-${shortHash(binDest)}.lock`,
      `${stateParentDir}/.imcodes-edge-state-${shortHash(stateDir)}.lock`,
      `${DEFAULT_SYSTEMD_DIR}/.${unitName}.provision.lock`,
    ]),
  ).sort();

  // Stage in the SAME directory/filesystem as binDest so mv -f is truly atomic.
  const stagedBin = `${binDir}/.imcodes-edge-stage-${nonce}.tmp`;
  const tmpAikvm = `${stateDir}/.aikvm-${nonce}.tmp`;
  const tmpEnroll = `${stateDir}/.enroll-${nonce}.tmp`;
  const tmpServiceDir = `${stateDir}/.svc-stage-${nonce}`;
  const tmpUnit = `${DEFAULT_SYSTEMD_DIR}/.${unitName}-${nonce}.tmp`;
  const backupDir = `${stateDir}/.backup-${nonce}`;

  let snap = null;
  let unameMachine = preSnap.unameMachine;
  let target = preTarget;
  let mutationStarted = false;
  let backupCreated = false;
  let enrollmentState = 'none';
  let enrollmentCommitted = false;
  let enrollmentMayHaveRedeemed = false;
  let unitMayHaveBeenWritten = false;
  let unitEnabledMayHaveChanged = false;
  let serviceStartedMayHaveChanged = false;
  let tempsMayExist = false;
  const cleanupWarnings = [];
  const lockOwnerPaths = [];

  const releaseSingleLock = async ({ lockPath, tmpOwner }) => {
    // Single-step ownership-verified unlink; never touches foreign locks, always removes our unique tmpOwner.
    const releaseCmd = [
      `rm -f ${shellQuote(tmpOwner)}`,
      `if test ! -e ${shellQuote(lockPath)} && test ! -L ${shellQuote(lockPath)}; then exit 0`,
      `elif test -f ${shellQuote(lockPath)} && test ! -L ${shellQuote(lockPath)} && test "$(cat ${shellQuote(lockPath)} 2>/dev/null)" = ${shellQuote(nonce)}; then rm -f ${shellQuote(lockPath)}`,
      `else echo LOCK_NOT_OWNED; exit 2; fi`,
    ].join('; ');
    try {
      const res = await sshExec({
        hostIp: scanResult.ip,
        remoteCommand: releaseCmd,
        options,
      });
      if (res.code !== 0) {
        const detail = String(res.stdout ?? '').includes('LOCK_NOT_OWNED') ? 'not_owned' : `exit_${res.code}`;
        cleanupWarnings.push(`lock_release_failed:${basename(lockPath)}:${detail}`);
      }
    } catch {
      cleanupWarnings.push(`lock_release_exception:${basename(lockPath)}`);
    }
  };

  const releaseLocks = async () => {
    for (let i = lockOwnerPaths.length - 1; i >= 0; i -= 1) {
      await releaseSingleLock(lockOwnerPaths[i]);
    }
    lockOwnerPaths.length = 0;
  };

  const cleanupTemps = async () => {
    if (!tempsMayExist) return;
    try {
      const res = await sshExec({
        hostIp: scanResult.ip,
        remoteCommand: `rm -f ${shellQuote(stagedBin)} ${shellQuote(tmpEnroll)} ${shellQuote(tmpAikvm)} ${shellQuote(tmpUnit)} && rm -rf ${shellQuote(tmpServiceDir)}`,
        options,
      });
      if (res.code !== 0) {
        cleanupWarnings.push('temp_cleanup_failed');
      }
    } catch {
      cleanupWarnings.push('temp_cleanup_exception');
    }
  };

  const rollbackAll = async () => {
    if (!mutationStarted || !snap) return { status: 'not_needed', error: null };
    const rbErrors = [];
    const runStep = async (label, cmd) => {
      try {
        const res = await sshExec({ hostIp: scanResult.ip, remoteCommand: cmd, options });
        if (res.code !== 0) {
          rbErrors.push(`${label}:${redactSecrets(res.stderr || res.stdout || `exit_${res.code}`, secrets)}`);
        }
      } catch (err) {
        rbErrors.push(`${label}:${redactSecrets(err instanceof Error ? err.message : String(err), secrets)}`);
      }
    };

    if (snap.hadBin) {
      await runStep('bin', `test -f ${shellQuote(`${backupDir}/bin`)} && mv -f ${shellQuote(`${backupDir}/bin`)} ${shellQuote(binDest)}`);
    } else {
      await runStep('bin', `rm -f ${shellQuote(binDest)}`);
    }
    if (snap.hadAikvm) {
      await runStep('aikvm', `test -f ${shellQuote(`${backupDir}/aikvm.json`)} && mv -f ${shellQuote(`${backupDir}/aikvm.json`)} ${shellQuote(aikvmConfigPath)}`);
    } else {
      await runStep('aikvm', `rm -f ${shellQuote(aikvmConfigPath)}`);
    }
    if (snap.hadCred) {
      await runStep('cred', `test -f ${shellQuote(`${backupDir}/credential.json`)} && mv -f ${shellQuote(`${backupDir}/credential.json`)} ${shellQuote(credentialPath)}`);
    } else {
      await runStep('cred', `rm -f ${shellQuote(credentialPath)}`);
    }
    if (snap.hadIdentity) {
      await runStep('identity', `test -f ${shellQuote(`${backupDir}/public-identity.json`)} && mv -f ${shellQuote(`${backupDir}/public-identity.json`)} ${shellQuote(identityPath)}`);
    } else {
      await runStep('identity', `rm -f ${shellQuote(identityPath)}`);
    }
    if (snap.hadUnit) {
      await runStep('unit', `test -f ${shellQuote(`${backupDir}/unit`)} && mv -f ${shellQuote(`${backupDir}/unit`)} ${shellQuote(unitPath)}`);
    } else if (unitMayHaveBeenWritten) {
      await runStep('unit', `rm -f ${shellQuote(unitPath)}`);
    }
    if (snap.hadUnit || unitMayHaveBeenWritten) {
      await runStep('daemon_reload', 'systemctl daemon-reload');
    }
    if (snap.hadEnabled) {
      await runStep('enable', `systemctl enable ${shellQuote(unitName)}`);
    } else if (unitEnabledMayHaveChanged) {
      await runStep('disable', `systemctl disable ${shellQuote(unitName)}`);
    }
    if (snap.hadActive) {
      await runStep('restart', `systemctl restart ${shellQuote(unitName)}`);
    } else if (serviceStartedMayHaveChanged) {
      await runStep('stop', `systemctl stop ${shellQuote(unitName)}`);
    }

    // Verify all newly created targets are actually gone (catches lost-receipt writes & partial rollbacks).
    if (rbErrors.length === 0) {
      const verifyAbsent = [];
      if (!snap.hadBin) verifyAbsent.push(`test ! -e ${shellQuote(binDest)}`);
      if (!snap.hadAikvm) verifyAbsent.push(`test ! -e ${shellQuote(aikvmConfigPath)}`);
      if (!snap.hadCred) verifyAbsent.push(`test ! -e ${shellQuote(credentialPath)}`);
      if (!snap.hadIdentity) verifyAbsent.push(`test ! -e ${shellQuote(identityPath)}`);
      if (!snap.hadUnit && unitMayHaveBeenWritten) verifyAbsent.push(`test ! -e ${shellQuote(unitPath)}`);
      if (verifyAbsent.length > 0) {
        await runStep('verify_rollback', verifyAbsent.join(' && '));
      }
    }

    if (rbErrors.length > 0) {
      return {
        status: 'failed',
        backupRetainedAt: backupCreated ? backupDir : null,
        error: rbErrors.join('; '),
      };
    }
    if (backupCreated) {
      await runStep('remove_backup', `rm -rf ${shellQuote(backupDir)}`);
      if (rbErrors.length > 0) {
        return {
          status: 'failed',
          backupRetainedAt: backupDir,
          error: rbErrors.join('; '),
        };
      }
    }
    return { status: 'ok', error: null };
  };

  const withCleanupMeta = (obj) =>
    cleanupWarnings.length > 0 ? { ...obj, cleanupStatus: 'warning', cleanupWarnings: [...cleanupWarnings] } : obj;

  const finalizeFailure = async ({ action, reason, error = null }) => {
    const rb = await rollbackAll();
    await cleanupTemps();
    await releaseLocks();
    const effectiveEnrollmentState =
      enrollmentState === 'none' && enrollmentMayHaveRedeemed
        ? 'may_have_been_redeemed'
        : enrollmentState;
    return withCleanupMeta({
      ...plan,
      arch: unameMachine,
      rustTriple: target?.rustTriples?.[0],
      action,
      status: 'failed',
      reason,
      enrollmentState: effectiveEnrollmentState,
      enrollmentCommitted,
      ...(enrollmentCommitted || enrollmentMayHaveRedeemed
        ? { manualActionRequired: 'enrollment_may_have_been_redeemed_remotely' }
        : {}),
      rollbackStatus: rb.status,
      ...(rb.backupRetainedAt ? { backupRetainedAt: rb.backupRetainedAt } : {}),
      ...(rb.error ? { rollbackError: rb.error } : {}),
      error: error ? redactSecrets(error, secrets) : null,
    });
  };

  let lockedExited = false;
  try {
    // 3. Acquire per-resource locks atomically in deterministic sorted order:
    //    write & verify unique tmpOwner first, then publish fixed lockPath via non-overwriting,
    //    no-target-directory `ln -T` (falling back strictly to POSIX `link` when `ln -T` is unsupported,
    //    since both invoke link(2) directly and never descend into directories or follow symlinks;
    //    fails closed if neither primitive is supported).
    for (const lockPath of resourceLocks) {
      const parent = pathPosix.dirname(lockPath);
      const tmpOwner = `${lockPath}.${nonce}.tmp`;
      lockOwnerPaths.push({ lockPath, tmpOwner });
      const publishLockCmd = [
        `{ ln_err=$(ln -T ${shellQuote(tmpOwner)} ${shellQuote(lockPath)} 2>&1) || {`,
        `ln_rc=$?;`,
        `case "$ln_err" in`,
        `*"invalid option"*|*"unrecognized option"*|*"illegal option"*|*"unknown option"*|*"usage: ln"*|*"Usage: ln"*)`,
        `if command -v link >/dev/null 2>&1; then`,
        `link_err=$(link ${shellQuote(tmpOwner)} ${shellQuote(lockPath)} 2>&1) || {`,
        `link_rc=$?;`,
        `case "$link_err" in`,
        `*"not found"*|*"invalid option"*|*"unrecognized option"*|*"illegal option"*|*"unknown option"*|*"applet not found"*|*"usage: link"*|*"Usage: link"*) printf '%s\\n' "$ln_err" >&2; exit "$ln_rc" ;;`,
        `*) printf '%s\\n' "$link_err" >&2; exit "$link_rc" ;;`,
        `esac;`,
        `};`,
        `else`,
        `printf '%s\\n' "$ln_err" >&2; exit "$ln_rc";`,
        `fi ;;`,
        `*) printf '%s\\n' "$ln_err" >&2; exit "$ln_rc" ;;`,
        `esac;`,
        `}; }`,
      ].join(' ');
      const acquireCmd = [
        `mkdir -p ${shellQuote(parent)}`,
        `umask 077`,
        `printf '%s\\n' ${shellQuote(nonce)} > ${shellQuote(tmpOwner)}`,
        `test "$(cat ${shellQuote(tmpOwner)} 2>/dev/null)" = ${shellQuote(nonce)}`,
        publishLockCmd,
        `test -f ${shellQuote(lockPath)} && test ! -L ${shellQuote(lockPath)} && test "$(cat ${shellQuote(lockPath)} 2>/dev/null)" = ${shellQuote(nonce)}`,
        `rm -f ${shellQuote(tmpOwner)}`,
      ].join(' && ');
      let lockRes;
      try {
        lockRes = await sshExec({
          hostIp: scanResult.ip,
          remoteCommand: acquireCmd,
          options,
        });
      } catch (err) {
        lockedExited = true;
        await releaseLocks();
        return withCleanupMeta({
          ...plan,
          arch: preSnap.unameMachine,
          rustTriple: preTarget.rustTriples[0],
          action: 'lock',
          status: 'failed',
          reason: 'device_locked',
          error: redactSecrets(err instanceof Error ? err.message : String(err), secrets),
        });
      }
      if (lockRes.code !== 0) {
        lockedExited = true;
        await releaseLocks();
        const rawErr = lockRes.stderr || `exit_${lockRes.code}`;
        const formattedErr = /(?:invalid|unrecognized|illegal|unknown)\s+option\b|\busage:\s*ln\b/i.test(rawErr)
          ? `ln_no_target_directory_unsupported:${rawErr}`
          : rawErr;
        return withCleanupMeta({
          ...plan,
          arch: preSnap.unameMachine,
          rustTriple: preTarget.rustTriples[0],
          action: 'lock',
          status: 'failed',
          reason: 'device_locked',
          error: redactSecrets(formattedErr, secrets),
        });
      }
    }

    // 4. Authoritative locked re-probe: ALL overwrite guards & rollback baselines come strictly from inside the lock.
    const lockedProbeRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: probeCmd, options });
    if (lockedProbeRes.code !== 0) {
      lockedExited = true;
      await releaseLocks();
      return withCleanupMeta({
        ...plan,
        arch: unameMachine,
        rustTriple: target.rustTriples[0],
        action: 'probe',
        status: 'failed',
        reason: 'locked_probe_failed',
        error: redactSecrets(lockedProbeRes.stderr || `exit_${lockedProbeRes.code}`, secrets),
      });
    }
    const parsedSnap = parseProbeSnapshot(lockedProbeRes.stdout, { requireComplete: true });
    if (!parsedSnap.ok) {
      lockedExited = true;
      await releaseLocks();
      return withCleanupMeta({
        ...plan,
        arch: unameMachine,
        rustTriple: target.rustTriples[0],
        action: 'probe',
        status: 'failed',
        reason: 'incomplete_probe_state',
        error: null,
      });
    }
    snap = parsedSnap;
    unameMachine = snap.unameMachine;
    const lockedTarget = mapRemoteArchToTarget(unameMachine);
    if (!lockedTarget) {
      lockedExited = true;
      await releaseLocks();
      return withCleanupMeta({
        ...plan,
        arch: unameMachine || 'unknown',
        action: 'skipped',
        status: 'skipped',
        reason: `unsupported_arch:${unameMachine || 'unknown'}`,
        error: null,
      });
    }
    if (lockedTarget.rustTriples[0] !== preTarget.rustTriples[0]) {
      lockedExited = true;
      await releaseLocks();
      return withCleanupMeta({
        ...plan,
        arch: unameMachine,
        rustTriple: lockedTarget.rustTriples[0],
        action: 'probe',
        status: 'failed',
        reason: 'arch_changed_under_lock',
        error: null,
      });
    }
    target = lockedTarget;

    if (hasAnyExistingArtifact(snap) && !options.force) {
      lockedExited = true;
      await releaseLocks();
      return withCleanupMeta({
        ...plan,
        arch: unameMachine,
        rustTriple: target.rustTriples[0],
        existingServiceActive: snap.hadActive,
        action: 'skipped',
        status: 'skipped',
        reason: 'already_provisioned',
        error: null,
      });
    }

    // 5. Upload staged binary into target's filesystem directory via stdin (0700).
    tempsMayExist = true;
    const uploadCmd = `umask 077 && cat > ${shellQuote(stagedBin)} && chmod 0700 ${shellQuote(stagedBin)}`;
    const uploadRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: uploadCmd, stdin: binBytes, options });
    if (uploadRes.code !== 0) {
      lockedExited = true;
      return await finalizeFailure({
        action: 'upload',
        reason: 'upload_failed',
        error: uploadRes.stderr || `exit_${uploadRes.code}`,
      });
    }

    // 6. Verify remote SHA-256 before mutating anything.
    const verifyCmd = `if command -v sha256sum >/dev/null 2>&1; then sha256sum ${shellQuote(stagedBin)} | awk '{print $1}'; else openssl dgst -sha256 ${shellQuote(stagedBin)} | awk '{print $NF}'; fi`;
    const verifyRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: verifyCmd, options });
    const remoteSha256 = String(verifyRes.stdout ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';
    if (verifyRes.code !== 0 || !SHA256_HEX_RE.test(remoteSha256) || remoteSha256 !== expectedSha256) {
      lockedExited = true;
      return await finalizeFailure({ action: 'verify', reason: 'sha256_mismatch' });
    }

    // 7. Prepare stateDir (chmod 0700 ONLY if newly created by us) and full backup snapshot before mutating.
    const prepCmds = [];
    if (!snap.stateExisted) {
      prepCmds.push(`mkdir -p ${shellQuote(stateDir)} && chmod 0700 ${shellQuote(stateDir)}`);
    }
    prepCmds.push(`mkdir -p ${shellQuote(backupDir)} && chmod 0700 ${shellQuote(backupDir)}`);
    if (snap.hadBin) prepCmds.push(`cp -pf ${shellQuote(binDest)} ${shellQuote(`${backupDir}/bin`)}`);
    if (snap.hadAikvm) prepCmds.push(`cp -pf ${shellQuote(aikvmConfigPath)} ${shellQuote(`${backupDir}/aikvm.json`)}`);
    if (snap.hadCred) prepCmds.push(`cp -pf ${shellQuote(credentialPath)} ${shellQuote(`${backupDir}/credential.json`)}`);
    if (snap.hadIdentity) prepCmds.push(`cp -pf ${shellQuote(identityPath)} ${shellQuote(`${backupDir}/public-identity.json`)}`);
    if (snap.hadUnit) prepCmds.push(`cp -pf ${shellQuote(unitPath)} ${shellQuote(`${backupDir}/unit`)}`);
    const prepRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: prepCmds.join(' && '), options });
    if (prepRes.code !== 0) {
      lockedExited = true;
      return await finalizeFailure({
        action: 'backup',
        reason: 'backup_failed',
        error: prepRes.stderr || `exit_${prepRes.code}`,
      });
    }
    backupCreated = true;
    mutationStarted = true;

    // 8. Write aikvm.json (0600, atomic replace within stateDir).
    const aikvmJson = `${JSON.stringify(plannedAikvmConfig, null, 2)}\n`;
    const writeCfgCmd = `umask 077 && cat > ${shellQuote(tmpAikvm)} && chmod 0600 ${shellQuote(tmpAikvm)} && mv -f ${shellQuote(tmpAikvm)} ${shellQuote(aikvmConfigPath)}`;
    const cfgRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: writeCfgCmd, stdin: aikvmJson, options });
    if (cfgRes.code !== 0) {
      lockedExited = true;
      return await finalizeFailure({
        action: 'write_config',
        reason: 'write_aikvm_config_failed',
        error: cfgRes.stderr || `exit_${cfgRes.code}`,
      });
    }

    // 9. Install binary (and redeem enrollment if explicit payload OR fresh embedded trailer).
    //    Matches crates/imcodes-edge/src/cli.rs:1013-1014:
    //    should_redeem = explicit_payload.is_some() || (!cred.exists() && embedded_payload.is_some()).
    const expectedToRedeem = Boolean(options.enrollmentPayload) || (!snap.hadCred && embeddedEnrollment);
    let installJson = null;
    if (willRunInstaller) {
      if (options.enrollmentPayload) {
        const enrollJson = `${JSON.stringify(options.enrollmentPayload)}\n`;
        const writeEnrollCmd = `umask 077 && cat > ${shellQuote(tmpEnroll)} && chmod 0600 ${shellQuote(tmpEnroll)}`;
        const writeEnrollRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: writeEnrollCmd, stdin: enrollJson, options });
        if (writeEnrollRes.code !== 0) {
          lockedExited = true;
          return await finalizeFailure({
            action: 'enroll',
            reason: 'write_enroll_payload_failed',
            error: writeEnrollRes.stderr || `exit_${writeEnrollRes.code}`,
          });
        }
      }

      if (expectedToRedeem) {
        enrollmentMayHaveRedeemed = true;
      }
      const installArgs = [
        `${shellQuote(stagedBin)} install`,
        ...(options.enrollmentPayload ? [`--enroll-file ${shellQuote(tmpEnroll)}`] : []),
        `--state-dir ${shellQuote(stateDir)}`,
        `--credential ${shellQuote(credentialPath)}`,
        `--bin-dest ${shellQuote(binDest)}`,
        `--service-dir ${shellQuote(tmpServiceDir)}`,
        '--no-os-register',
        '--json',
      ];
      const enrollCmd = `mkdir -p ${shellQuote(tmpServiceDir)} && chmod 0700 ${shellQuote(tmpServiceDir)} && ${installArgs.join(' ')}`;
      const enrollRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: enrollCmd, options });
      if (enrollRes.code !== 0) {
        enrollmentState = expectedToRedeem ? 'may_have_been_redeemed' : 'failed';
        lockedExited = true;
        return await finalizeFailure({
          action: 'enroll',
          reason: 'enroll_failed',
          error: enrollRes.stderr || enrollRes.stdout || `exit_${enrollRes.code}`,
        });
      }
      installJson = parseInstallJsonResponse(enrollRes.stdout);
      if (installJson?.ok === true) {
        if (expectedToRedeem) {
          enrollmentState = 'redeemed';
          enrollmentCommitted = true;
        } else {
          enrollmentState = 'reused_existing';
          enrollmentMayHaveRedeemed = false;
        }
      } else {
        enrollmentState = expectedToRedeem ? 'may_have_been_redeemed' : 'unknown';
      }

      // Verify clean binary was installed without embedded enrollment trailer.
      if (embeddedEnrollment) {
        const trailerCheckCmd = `if test "$(tail -c 16 ${shellQuote(binDest)} 2>/dev/null | head -c 15)" = "IMCODESENROLLv1"; then echo TRAILER=1; else echo TRAILER=0; fi`;
        const trailerRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: trailerCheckCmd, options });
        const trailerKv = parseKeyValues(trailerRes.stdout);
        if (trailerRes.code !== 0 || trailerKv.get('TRAILER') !== '0') {
          lockedExited = true;
          return await finalizeFailure({
            action: 'verify_clean_bin',
            reason: 'embedded_enrollment_not_stripped',
          });
        }
      }
    } else {
      enrollmentState = snap.hadCred ? 'reused_existing' : 'none';
      const installBinCmd = `chmod 0755 ${shellQuote(stagedBin)} && mv -f ${shellQuote(stagedBin)} ${shellQuote(binDest)}`;
      const installBinRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: installBinCmd, options });
      if (installBinRes.code !== 0) {
        lockedExited = true;
        return await finalizeFailure({
          action: 'install_bin',
          reason: 'install_binary_failed',
          error: installBinRes.stderr || `exit_${installBinRes.code}`,
        });
      }
    }

    // 10. Install canonical systemd unit (0644, atomic replace within /etc/systemd/system).
    const unitBody = renderLinuxSystemdUnit(binDest, credentialPath, stateDir);
    const writeUnitCmd = `cat > ${shellQuote(tmpUnit)} && chmod 0644 ${shellQuote(tmpUnit)} && mv -f ${shellQuote(tmpUnit)} ${shellQuote(unitPath)}`;
    // Record intent BEFORE sshExec so lost receipt (e.g. exit 255 / disconnect) still removes & reloads unit.
    unitMayHaveBeenWritten = true;
    const unitRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: writeUnitCmd, stdin: unitBody, options });
    if (unitRes.code !== 0) {
      lockedExited = true;
      return await finalizeFailure({
        action: 'write_unit',
        reason: 'write_unit_failed',
        error: unitRes.stderr || `exit_${unitRes.code}`,
      });
    }

    // 11. Reload, enable, restart, and inspect actual service instance + structured secret-free credential state.
    const startCmd = [
      'systemctl daemon-reload',
      `systemctl enable ${shellQuote(unitName)}`,
      `systemctl restart ${shellQuote(unitName)}`,
      `systemctl show -p ActiveState -p MainPID -p ExecMainStartTimestampMonotonic ${shellQuote(unitName)}`,
      buildCredentialStateCommand(credentialPath),
    ].join(' && ');
    unitEnabledMayHaveChanged = !snap.hadEnabled;
    serviceStartedMayHaveChanged = !snap.hadActive;
    const startRes = await sshExec({ hostIp: scanResult.ip, remoteCommand: startCmd, options });
    if (startRes.code !== 0) {
      lockedExited = true;
      return await finalizeFailure({
        action: 'start_service',
        reason: 'service_activate_failed',
        error: startRes.stderr || startRes.stdout || `exit_${startRes.code}`,
      });
    }

    const postKv = parseKeyValues(startRes.stdout);
    const activeState = postKv.get('ActiveState') ?? 'unknown';
    const serviceActive = activeState === 'active';
    const newMainPid = postKv.get('MainPID') ?? '';
    const newStartTs = postKv.get('ExecMainStartTimestampMonotonic') ?? '';
    const pidValid = /^\d+$/.test(newMainPid) && Number(newMainPid) > 0;
    const instanceChanged = !snap.hadActive || newMainPid !== snap.prevMainPid || (Boolean(newStartTs) && newStartTs !== snap.prevStartTs);
    const serviceInstanceVerified = serviceActive && pidValid && instanceChanged;

    // Treat exit-0 with failed/inactive service or unchanged old PID as activation failure and roll back.
    if (!serviceInstanceVerified) {
      lockedExited = true;
      return await finalizeFailure({
        action: 'start_service',
        reason: 'service_activate_failed',
        error: `active_state=${activeState},main_pid=${newMainPid || 'unknown'},instance_changed=${instanceChanged}`,
      });
    }

    const credState = postKv.get('CRED_STATE') ?? 'unverified';
    let bindingStatus = 'unverified';
    let finalStatus = 'pending_verification';
    let finalReason = 'binding_or_instance_unverified';
    if (credState === 'unclaimed') {
      bindingStatus = 'unclaimed';
      finalStatus = 'pending_binding';
      finalReason = 'credential_unclaimed';
    } else if (credState === 'missing' && !willRunInstaller) {
      bindingStatus = 'unbound';
      finalStatus = 'pending_binding';
      finalReason = 'not_bound';
    } else if (credState === 'claimed' && (!willRunInstaller || installJson?.ok === true)) {
      bindingStatus = 'bound';
      finalStatus = 'ok';
      finalReason = null;
    }

    const rmBackupRes = await sshExec({
      hostIp: scanResult.ip,
      remoteCommand: `rm -rf ${shellQuote(backupDir)}`,
      options,
    });
    if (rmBackupRes.code !== 0) {
      cleanupWarnings.push('backup_cleanup_failed');
    }
    lockedExited = true;
    await cleanupTemps();
    await releaseLocks();

    return withCleanupMeta({
      ...plan,
      arch: unameMachine,
      rustTriple: target.rustTriples[0],
      edgeBinary: basename(localBinPath),
      sha256: expectedSha256,
      embeddedEnrollment,
      serviceActive,
      serviceInstanceVerified,
      bindingStatus,
      enrollmentState,
      enrollmentCommitted,
      action: 'provisioned',
      status: finalStatus,
      reason: finalReason,
      error: null,
    });
  } catch (err) {
    if (!lockedExited) {
      lockedExited = true;
      return await finalizeFailure({
        action: 'exception',
        reason: 'provision_exception',
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  } finally {
    if (!lockedExited) {
      await cleanupTemps();
      await releaseLocks();
    }
  }
}

export function parseCliArgs(argv) {
  const opts = {
    autoLan: false,
    cidrs: [],
    ips: [],
    ports: [...DEFAULT_PORTS],
    sshPort: DEFAULT_SSH_PORT,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    json: false,
    apply: false,
    force: false,
    allowUnknown: false,
    help: false,
    sshUser: null,
    sshKey: null,
    sshPasswordEnv: null,
    knownHosts: null,
    strictHostKeyChecking: 'yes',
    edgeBin: null,
    edgeBinDir: null,
    binDest: DEFAULT_BIN_DEST,
    stateDir: DEFAULT_STATE_DIR,
    unitName: DEFAULT_UNIT_NAME,
    driver: null,
    kvmUrl: null,
    allowInsecureTls: false,
    allowNonLoopback: false,
    allowedHosts: [],
    serverUrl: null,
    enrollTokenEnv: null,
    enrollFile: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing_value:${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--auto-lan':
        opts.autoLan = true;
        break;
      case '--cidr':
        opts.cidrs.push(next());
        break;
      case '--ip': {
        for (const piece of next().split(',')) {
          const trimmed = piece.trim();
          if (trimmed) opts.ips.push(trimmed);
        }
        break;
      }
      case '--ports':
        opts.ports = validatePorts(next().split(',').map((s) => s.trim()).filter(Boolean));
        break;
      case '--ssh-port': {
        const p = Number(next());
        if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`invalid_ssh_port:${p}`);
        opts.sshPort = p;
        break;
      }
      case '--concurrency': {
        const c = Number(next());
        if (!Number.isInteger(c) || c < 1 || c > MAX_CONCURRENCY) throw new Error(`invalid_concurrency:${c}`);
        opts.concurrency = c;
        break;
      }
      case '--timeout-ms': {
        const t = Number(next());
        if (!Number.isInteger(t) || t < MIN_TIMEOUT_MS || t > MAX_TIMEOUT_MS) throw new Error(`invalid_timeout_ms:${t}`);
        opts.timeoutMs = t;
        break;
      }
      case '--json':
        opts.json = true;
        break;
      case '--dry-run':
        opts.apply = false;
        break;
      case '--apply':
      case '--confirm':
        opts.apply = true;
        break;
      case '--force':
        opts.force = true;
        break;
      case '--allow-unknown':
        opts.allowUnknown = true;
        break;
      case '--ssh-user':
        opts.sshUser = validateSshUser(next());
        break;
      case '--ssh-key':
        opts.sshKey = next();
        break;
      case '--ssh-password-env':
        opts.sshPasswordEnv = validateEnvVarName(next(), 'ssh_password_env');
        break;
      case '--known-hosts':
        opts.knownHosts = next();
        break;
      case '--strict-host-key-checking':
        opts.strictHostKeyChecking = validateStrictHostKeyChecking(next());
        break;
      case '--edge-bin':
        opts.edgeBin = next();
        break;
      case '--edge-bin-dir':
        opts.edgeBinDir = next();
        break;
      case '--bin-dest':
        opts.binDest = validateRemotePath(next(), 'bin_dest');
        break;
      case '--state-dir':
        opts.stateDir = validateRemotePath(next(), 'state_dir');
        break;
      case '--unit-name':
        opts.unitName = validateUnitName(next());
        break;
      case '--driver': {
        const d = next().trim().toLowerCase();
        if (!ALLOWED_KVM_DRIVERS.includes(d)) throw new Error(`invalid_kvm_driver:${d}`);
        opts.driver = d;
        break;
      }
      case '--kvm-url':
        opts.kvmUrl = next();
        break;
      case '--allow-insecure-tls':
        opts.allowInsecureTls = true;
        break;
      case '--allow-non-loopback':
        opts.allowNonLoopback = true;
        break;
      case '--allowed-host':
        opts.allowedHosts.push(next().trim().toLowerCase());
        break;
      case '--server-url':
        opts.serverUrl = normalizeServerOrigin(next());
        break;
      case '--enroll-token-env':
        opts.enrollTokenEnv = validateEnvVarName(next(), 'enroll_token_env');
        break;
      case '--enroll-file':
        opts.enrollFile = next();
        break;
      default:
        throw new Error(`unknown_option:${arg}`);
    }
  }

  return opts;
}

function usage() {
  return [
    'Usage: node scripts/aikvm-lan-provision.mjs [options]',
    '',
    'Target selection (at least one required):',
    '  --auto-lan                    Scan local private IPv4 interface subnets (capped at /24 each)',
    '  --cidr <cidr>                 Repeatable RFC1918/link-local/loopback CIDR (max /22, 1024 hosts)',
    '  --ip <ip[,ip2]>               Repeatable explicit single IPv4 address(es)',
    '',
    'Scan options:',
    '  --ports <p1,p2,...>           Ports to probe (default: 22,80,443,8080)',
    '  --ssh-port <port>             SSH port (default: 22)',
    '  --concurrency <n>             Max concurrent probes (default: 32, max: 128)',
    '  --timeout-ms <ms>             Per-probe timeout ms (default: 1000, range: 100..10000)',
    '  --json                        Emit JSON summary',
    '',
    'Provisioning options (default is --dry-run; writes only with --apply / --confirm):',
    '  --dry-run                     Scan and print planned actions only (default)',
    '  --apply, --confirm            Execute SSH probe and atomic injection',
    '  --force                       Allow replacing existing imcodes-edge/unit/config/credential',
    '  --ssh-user <user>             SSH username',
    '  --ssh-key <path>              SSH private key file path',
    '  --ssh-password-env <VAR>      Environment variable holding SSH password (via sshpass -e)',
    '  --known-hosts <path>          SSH known_hosts file path',
    '  --strict-host-key-checking    yes | accept-new | no (default: yes)',
    '  --edge-bin <path>             Explicit imcodes-edge binary path',
    '  --edge-bin-dir <dir>          Directory containing per-arch imcodes-edge binaries',
    '  --bin-dest <path>             Remote install path (default: /usr/local/bin/imcodes-edge)',
    '  --state-dir <dir>             Remote state dir (default: /var/lib/imcodes-node)',
    '  --unit-name <unit.service>    Systemd unit name (default: edge-ctl.service)',
    '  --driver <name>               Override aikvm.json driver',
    '  --kvm-url <url>               Explicit KVM endpoint URL (validated against SSRF policy)',
    '  --allowed-host <host>         Repeatable allowed non-loopback host for aikvm.json',
    '  --allow-non-loopback          Allow non-loopback explicit --kvm-url in aikvm.json',
    '  --server-url <https://...>    IM.codes server origin for binding',
    '  --enroll-token-env <VAR>      Environment variable holding enrollment token',
    '  --enroll-file <path>          Local EnrollmentPayload JSON file',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const targets = expandTargets({
    autoLan: opts.autoLan,
    cidrs: opts.cidrs,
    ips: opts.ips,
    interfaces: deps.interfaces,
  });
  if (targets.ips.length === 0) {
    throw new Error('no_targets_selected');
  }
  const explicitSet = new Set(targets.explicitIps);

  const sshPassword = opts.sshPasswordEnv ? (process.env[opts.sshPasswordEnv] ?? '') : undefined;
  if (opts.sshPasswordEnv && !sshPassword) {
    throw new Error(`missing_env:${opts.sshPasswordEnv}`);
  }
  const enrollToken = opts.enrollTokenEnv ? (process.env[opts.enrollTokenEnv] ?? '') : undefined;
  if (opts.enrollTokenEnv && !enrollToken) {
    throw new Error(`missing_env:${opts.enrollTokenEnv}`);
  }
  const enrollmentPayload = buildEnrollmentPayload({
    serverUrl: opts.serverUrl,
    enrollToken,
    enrollFile: opts.enrollFile,
  });

  const scanFn = deps.scanHosts ?? scanHosts;
  const provisionFn = deps.provisionHost ?? provisionHost;
  const secrets = [sshPassword, enrollmentPayload?.enrollToken].filter(Boolean);

  const scanResults = await scanFn(targets.ips, {
    ports: opts.ports,
    sshPort: opts.sshPort,
    concurrency: opts.concurrency,
    timeoutMs: opts.timeoutMs,
    ...(deps.probeTcpBanner ? { probeTcpBanner: deps.probeTcpBanner } : {}),
    ...(deps.httpGet ? { httpGet: deps.httpGet } : {}),
  });

  const provisionOptions = {
    ...opts,
    sshPassword,
    enrollmentPayload,
    ...(deps.sshExec ? { sshExec: deps.sshExec } : {}),
  };
  const provisionResults = [];
  for (const host of scanResults) {
    if (host.sshOpen || host.detectedBackend !== 'unknown') {
      try {
        provisionResults.push(
          await provisionFn(host, {
            ...provisionOptions,
            explicitTarget: explicitSet.has(host.ip),
          }),
        );
      } catch (err) {
        provisionResults.push({
          ip: host.ip,
          detectedBackend: host.detectedBackend,
          sshOpen: host.sshOpen,
          action: 'error',
          status: 'failed',
          reason: 'provision_exception',
          error: redactSecrets(err instanceof Error ? err.message : String(err), secrets),
        });
      }
    }
  }

  const summary = redactValue(
    {
      mode: opts.apply ? 'apply' : 'dry_run',
      cidrs: targets.cidrs,
      scannedCount: scanResults.length,
      hosts: scanResults,
      actions: provisionResults,
    },
    secrets,
  );
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    const lines = [
      `Scanned ${summary.scannedCount} IP(s) in ${summary.mode} mode.`,
    ];
    for (const h of summary.hosts) {
      if (h.error === 'unreachable') continue;
      lines.push(
        `- ${h.ip} backend=${h.detectedBackend} (${h.confidence}) ssh=${h.sshOpen ? 'open' : 'closed'}${h.httpUrl ? ` url=${h.httpUrl}` : ''}${h.httpTitle ? ` title="${h.httpTitle}"` : ''}`,
      );
    }
    for (const a of summary.actions) {
      lines.push(
        `  action[${a.ip}]: ${a.status} (${a.action})${a.bindingStatus ? ` binding=${a.bindingStatus}` : ''}${a.reason ? ` reason=${a.reason}` : ''}${a.error ? ` err=${a.error}` : ''}`,
      );
      if (a.nextStep) {
        lines.push(`    next: ${a.nextStep}`);
      }
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return 0;
}

if (isModuleEntry(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`aikvm-lan-provision: ${redactSecrets(err instanceof Error ? err.message : String(err))}\n`);
      process.exit(1);
    },
  );
}
