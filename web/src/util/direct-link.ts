import { buildAliasMarker, validateAliasName, type AliasEntry } from '@shared/alias-types.js';
import { isControlledNodeId } from '@shared/controlled-node-identity.js';
import { buildMachineComposerReference } from '@shared/machine-reference.js';
import { getApiBaseUrl } from '../api.js';
import { DEFAULT_SERVER_URL, isNative } from '../native.js';

export type DirectOpenAction =
  | { kind: 'remote-desktop'; target: string }
  | { kind: 'cite'; machine?: string; alias?: string };

/**
 * Resolve the canonical public web base origin used for shareable direct links.
 * Uses the active browser origin when running on an HTTP(S) host, falling back
 * to `https://app.im.codes` for Capacitor/native runtimes or tests.
 */
export function resolveDirectLinkOrigin(explicitOrigin?: string): string {
  const candidate = explicitOrigin?.trim();
  if (candidate && /^https?:\/\//i.test(candidate)) {
    return candidate.replace(/\/+$/, '');
  }
  if (isNative()) {
    const apiBase = getApiBaseUrl()?.trim();
    if (apiBase && /^https?:\/\//i.test(apiBase)) {
      return apiBase.replace(/\/+$/, '');
    }
    return DEFAULT_SERVER_URL;
  }
  if (typeof window !== 'undefined' && /^https?:$/i.test(window.location.protocol)) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return DEFAULT_SERVER_URL;
}

/**
 * Build a shareable direct-open link for a Controlled Node:
 * - `'remote-desktop'`: `https://app.im.codes/open?action=remote-desktop&target=<nodeId>`
 * - `'cite'`: `https://app.im.codes/open?action=cite&machine=<nodeId>`
 */
export function buildControlledNodeDirectLink(
  nodeId: string,
  mode: 'remote-desktop' | 'cite' = 'remote-desktop',
  origin?: string,
): string {
  const cleanId = nodeId.trim();
  if (!isControlledNodeId(cleanId)) {
    throw new Error(`Invalid controlled node id: ${nodeId}`);
  }
  const url = new URL('/open', `${resolveDirectLinkOrigin(origin)}/`);
  if (mode === 'cite') {
    url.searchParams.set('action', 'cite');
    url.searchParams.set('machine', cleanId);
  } else {
    url.searchParams.set('action', 'remote-desktop');
    url.searchParams.set('target', cleanId);
  }
  return url.toString();
}

/**
 * Build a shareable direct-open citation link for an Alias:
 * `https://app.im.codes/open?action=cite&alias=<name>`.
 * Strictly encodes the alias name only — NEVER the secret value.
 */
export function buildAliasDirectLink(aliasName: string, origin?: string): string {
  const cleanName = aliasName.normalize('NFC').trim();
  if (validateAliasName(cleanName) !== null) {
    throw new Error(`Invalid alias name: ${aliasName}`);
  }
  const url = new URL('/open', `${resolveDirectLinkOrigin(origin)}/`);
  url.searchParams.set('action', 'cite');
  url.searchParams.set('alias', cleanName);
  return url.toString();
}

/**
 * Parse a direct-open action from a full URL (`https://app.im.codes/open?...`,
 * `imcodes://open?...`, or root query URL) into a validated `DirectOpenAction`.
 */
export function parseDirectOpenAction(rawUrl: string): DirectOpenAction | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, DEFAULT_SERVER_URL);
  } catch {
    return null;
  }

  const isCustomOpen = parsed.protocol === 'imcodes:' && (parsed.host === 'open' || parsed.pathname === '/open');
  const isHttpOpen = (parsed.protocol === 'https:' || parsed.protocol === 'http:')
    && (parsed.pathname === '/open' || parsed.pathname === '/');
  if (!isCustomOpen && !isHttpOpen) {
    return null;
  }

  const action = parsed.searchParams.get('action')?.trim().toLowerCase();
  if (action === 'remote-desktop') {
    const target = parsed.searchParams.get('target')?.trim() ?? '';
    return isControlledNodeId(target) ? { kind: 'remote-desktop', target } : null;
  }

  if (action === 'cite') {
    const machineRaw = parsed.searchParams.get('machine')?.trim() ?? '';
    const aliasRaw = parsed.searchParams.get('alias')?.normalize('NFC').trim() ?? '';
    const machine = isControlledNodeId(machineRaw) ? machineRaw : undefined;
    const alias = validateAliasName(aliasRaw) === null ? aliasRaw : undefined;
    if (!machine && !alias) return null;
    return {
      kind: 'cite',
      ...(machine ? { machine } : {}),
      ...(alias ? { alias } : {}),
    };
  }

  return null;
}

/**
 * Build composer prefill text for a `cite` direct-open action without ever
 * expanding alias secret values.
 */
export function formatDirectOpenCiteText(
  action: Extract<DirectOpenAction, { kind: 'cite' }>,
  machines: readonly { nodeId?: string; displayName?: string }[] = [],
  aliases: readonly Pick<AliasEntry, 'name'>[] = [],
): string {
  const tokens: string[] = [];
  if (action.machine) {
    const matchedMachine = machines.find((m) => m.nodeId === action.machine);
    tokens.push(buildMachineComposerReference(action.machine, matchedMachine?.displayName));
  }
  if (action.alias) {
    const matchedAlias = aliases.find((a) => a.name.normalize('NFC') === action.alias);
    tokens.push(buildAliasMarker(matchedAlias?.name ?? action.alias));
  }
  return tokens.join(' ');
}
