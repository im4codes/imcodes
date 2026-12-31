import { lstat, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { EXTERNAL_MCP_SOURCE_ID_PATTERN } from '../../shared/external-mcp.js';
import {
  EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES,
  EXTERNAL_MCP_MAX_REGISTRATION_BYTES,
  EXTERNAL_MCP_MAX_SCAN_ENTRIES,
  redactExternalMcpRegistration,
  resolveExternalMcpDescriptorPath,
  resolveExternalMcpDir,
  resolveExternalMcpEndpoint,
  resolveExternalMcpRegistrationPath,
  resolveExternalMcpRegistrationsDir,
  serializeExternalMcpRegistration,
  validateExternalMcpDescriptor,
  validateExternalMcpRegistration,
  type ExternalMcpDescriptor,
  type ExternalMcpRedactedRegistration,
  type ExternalMcpRegistration,
} from '../../shared/external-mcp-local.js';
import {
  ensureSecureExternalMcpDir,
  getCurrentUnixUid,
  isPidAliveOnHost,
  readBoundedRegularFileNoFollow,
  unlinkIfNotSymlink,
  verifySecureExternalMcpDir,
  writeAtomicSecureFile,
} from './fs-security.js';

export interface ExternalMcpRegistryOptions {
  dir?: string;
}

export interface DiscoveredLocalProviderStatus {
  sourceId: string;
  descriptorPath: string;
  endpoint: string;
  descriptor: ExternalMcpDescriptor;
  pidAlive: boolean;
  endpointPresent: boolean;
}

function resolveTargetDir(options?: ExternalMcpRegistryOptions): string {
  const dir = options?.dir !== undefined ? resolveExternalMcpDir({ dirOverride: options.dir }) : resolveExternalMcpDir();
  if (!dir) {
    throw new Error('external_mcp_discovery_disabled');
  }
  return dir;
}

/** Validate and atomically persist a declarative External MCP registration under `<dir>/registrations/<sourceId>.json`. */
export async function registerExternalMcp(
  input: ExternalMcpRegistration,
  options: ExternalMcpRegistryOptions = {},
): Promise<{ registration: ExternalMcpRedactedRegistration; path: string; endpoint: string }> {
  const validated = validateExternalMcpRegistration(input);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const serialized = serializeExternalMcpRegistration(validated.value);
  if (Buffer.byteLength(serialized, 'utf8') > EXTERNAL_MCP_MAX_REGISTRATION_BYTES) {
    throw new Error('registration_too_large');
  }
  const baseDir = await ensureSecureExternalMcpDir(resolveTargetDir(options));
  const regDir = await ensureSecureExternalMcpDir(resolveExternalMcpRegistrationsDir(baseDir));
  const regPath = resolveExternalMcpRegistrationPath(baseDir, validated.value.sourceId);
  const endpoint = resolveExternalMcpEndpoint(baseDir, validated.value.sourceId);
  if (!regPath || !endpoint) {
    throw new Error('registration_invalid_source_id');
  }
  await ensureSecureExternalMcpDir(regDir);
  await writeAtomicSecureFile(regPath, serialized);
  return {
    registration: redactExternalMcpRegistration(validated.value),
    path: regPath,
    endpoint,
  };
}

/** Remove a declarative External MCP registration by `sourceId` (rejects path traversal & symlinks). */
export async function unregisterExternalMcp(
  sourceId: string,
  options: ExternalMcpRegistryOptions = {},
): Promise<{ removed: boolean; path: string }> {
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) {
    throw new Error('registration_invalid_source_id');
  }
  const baseDir = resolveTargetDir(options);
  const baseDirCheck = await verifySecureExternalMcpDir(baseDir);
  if (!baseDirCheck.ok) {
    if (baseDirCheck.error === 'external_mcp_dir_symlink' || baseDirCheck.error === 'external_mcp_dir_wrong_owner' || baseDirCheck.error === 'external_mcp_dir_not_directory') {
      throw new Error(baseDirCheck.error);
    }
    return { removed: false, path: resolveExternalMcpRegistrationPath(baseDir, sourceId) ?? '' };
  }
  const regPath = resolveExternalMcpRegistrationPath(baseDirCheck.dir, sourceId);
  if (!regPath) {
    throw new Error('registration_invalid_source_id');
  }
  const regDirCheck = await verifySecureExternalMcpDir(resolveExternalMcpRegistrationsDir(baseDirCheck.dir));
  if (!regDirCheck.ok) {
    if (regDirCheck.error === 'external_mcp_dir_symlink' || regDirCheck.error === 'external_mcp_dir_wrong_owner' || regDirCheck.error === 'external_mcp_dir_not_directory') {
      throw new Error(regDirCheck.error);
    }
    return { removed: false, path: regPath };
  }
  const removed = await unlinkIfNotSymlink(regPath, 'file');
  return { removed, path: regPath };
}

/** Internal loader returning unredacted validated registrations strictly for supervisor/serve runtime use. */
export async function loadRawExternalMcpRegistrations(
  options: ExternalMcpRegistryOptions = {},
): Promise<ExternalMcpRegistration[]> {
  let baseDir: string;
  try {
    baseDir = resolveTargetDir(options);
  } catch {
    return [];
  }
  const baseCheck = await verifySecureExternalMcpDir(baseDir);
  if (!baseCheck.ok) return [];
  const regDirCheck = await verifySecureExternalMcpDir(resolveExternalMcpRegistrationsDir(baseCheck.dir));
  if (!regDirCheck.ok) return [];

  let entries: string[];
  try {
    entries = await readdir(regDirCheck.dir);
  } catch {
    return [];
  }

  const results: ExternalMcpRegistration[] = [];
  const sorted = [...entries].sort().slice(0, EXTERNAL_MCP_MAX_SCAN_ENTRIES);
  for (const name of sorted) {
    if (!name.endsWith('.json')) continue;
    const expectedSourceId = name.slice(0, -'.json'.length);
    if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(expectedSourceId)) continue;
    const fullPath = path.join(regDirCheck.dir, name);
    const read = await readBoundedRegularFileNoFollow(fullPath, EXTERNAL_MCP_MAX_REGISTRATION_BYTES, regDirCheck.uid);
    if (!read.ok) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.bytes.toString('utf8'));
    } catch {
      continue;
    }
    const validated = validateExternalMcpRegistration(parsed);
    if (!validated.ok) continue;
    if (validated.value.sourceId !== expectedSourceId) continue;
    results.push(validated.value);
  }
  return results;
}

/** List declarative registrations with all env values and HTTP header values redacted. */
export async function listExternalMcpRegistrations(
  options: ExternalMcpRegistryOptions = {},
): Promise<ExternalMcpRedactedRegistration[]> {
  const raw = await loadRawExternalMcpRegistrations(options);
  return raw.map(redactExternalMcpRegistration);
}

/** Inspect live local External MCP v1 IPC providers advertised via `<dir>/*.json`. */
export async function inspectLocalExternalMcpProviders(
  options: ExternalMcpRegistryOptions = {},
): Promise<DiscoveredLocalProviderStatus[]> {
  let baseDir: string;
  try {
    baseDir = resolveTargetDir(options);
  } catch {
    return [];
  }
  const baseCheck = await verifySecureExternalMcpDir(baseDir);
  if (!baseCheck.ok) return [];

  let entries: string[];
  try {
    entries = await readdir(baseCheck.dir);
  } catch {
    return [];
  }

  const uid = getCurrentUnixUid();
  const providers: DiscoveredLocalProviderStatus[] = [];
  const sorted = [...entries].sort().slice(0, EXTERNAL_MCP_MAX_SCAN_ENTRIES);
  for (const name of sorted) {
    if (!name.endsWith('.json')) continue;
    const expectedSourceId = name.slice(0, -'.json'.length);
    if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(expectedSourceId)) continue;
    const descriptorPath = resolveExternalMcpDescriptorPath(baseCheck.dir, expectedSourceId);
    const endpoint = resolveExternalMcpEndpoint(baseCheck.dir, expectedSourceId);
    if (!descriptorPath || !endpoint) continue;

    const read = await readBoundedRegularFileNoFollow(descriptorPath, EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES, uid);
    if (!read.ok) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.bytes.toString('utf8'));
    } catch {
      continue;
    }
    const validated = validateExternalMcpDescriptor(parsed);
    if (!validated.ok || validated.value.sourceId !== expectedSourceId) continue;

    let endpointPresent = process.platform === 'win32';
    if (process.platform !== 'win32') {
      try {
        const st = await lstat(endpoint);
        endpointPresent = !st.isSymbolicLink() && st.isSocket() && (uid === null || st.uid === uid);
      } catch {
        endpointPresent = false;
      }
    }

    providers.push({
      sourceId: validated.value.sourceId,
      descriptorPath,
      endpoint,
      descriptor: validated.value,
      pidAlive: isPidAliveOnHost(validated.value.pid),
      endpointPresent,
    });
  }
  return providers;
}
