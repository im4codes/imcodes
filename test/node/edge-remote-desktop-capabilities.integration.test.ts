import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS,
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
  parseAdvertisedControlledNodeCapabilities,
} from '../../shared/controlled-node-capabilities.js';
import { CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY } from '../../shared/controlled-node-service.js';
import {
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
} from '../../shared/machine-direct-file-transfer-capabilities.js';
import { REMOTE_DESKTOP_RELAY_CAP_CAPABILITY } from '../../shared/remote-desktop-access.js';
import { REMOTE_DESKTOP_INSTALLABLE_CAPABILITY } from '../../shared/remote-desktop-install.js';
import { resolveRemoteDesktopSessionProfile } from '../../shared/remote-desktop-platform.js';
import {
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
} from '../../shared/transport/file-transfer.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function parseRustConstStrings(source: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /pub\s+const\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*"([^"]+)"\s*;/gs;
  for (const match of source.matchAll(re)) {
    out.set(match[1]!, match[2]!);
  }
  // Also match multi-line declarations like `pub const X: &str =\n "val";`
  const multiRe = /pub\s+const\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*\n\s*"([^"]+)"\s*;/g;
  for (const match of source.matchAll(multiRe)) {
    out.set(match[1]!, match[2]!);
  }
  return out;
}

function parseRustCapabilityFn(source: string, fnName: string, consts: Map<string, string>): string[] {
  const fnRe = new RegExp(`pub\\s+fn\\s+${fnName}\\s*\\(\\)\\s*->\\s*Vec<String>\\s*\\{\\s*vec!\\[([\\s\\S]*?)\\]\\s*\\}`);
  const match = fnRe.exec(source);
  if (!match) throw new Error(`Could not locate Rust function ${fnName}`);
  const body = match[1]!;
  const items: string[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    const tokenMatch = /^([A-Z0-9_]+)\.to_string\(\)/.exec(trimmed);
    if (!tokenMatch) continue;
    const sym = tokenMatch[1]!;
    const val = consts.get(sym);
    if (!val) throw new Error(`Missing Rust const ${sym} for ${fnName}`);
    items.push(val);
  }
  return items;
}

const EDGE_BASE_CAPS = [
  CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY,
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
] as const;

describe('imcodes-edge Rust <-> TypeScript remote desktop capability parity', () => {
  const modRs = readFileSync(join(REPO_ROOT, 'crates/imcodes-edge/src/remote_desktop/mod.rs'), 'utf8');
  const artifactRs = readFileSync(join(REPO_ROOT, 'crates/imcodes-edge/src/remote_desktop/artifact.rs'), 'utf8');
  const wsClientRs = readFileSync(join(REPO_ROOT, 'crates/imcodes-edge/src/ws_client.rs'), 'utf8');
  const consts = parseRustConstStrings(modRs);

  it('validates Linux, macOS, and Windows verified capabilities through shared ingress and profile resolvers', () => {
    const maxMatch = /pub\s+const\s+MAX_AUTH_CAPABILITIES\s*:\s*usize\s*=\s*(\d+)\s*;/.exec(wsClientRs);
    expect(Number(maxMatch?.[1])).toBe(CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS);
    for (const targetOs of ['windows', 'macos', 'linux']) {
      expect(wsClientRs).toContain(`target_os = "${targetOs}"`);
    }

    const linuxCaps = parseRustCapabilityFn(artifactRs, 'linux_verified_capabilities', consts);
    const macosCaps = parseRustCapabilityFn(artifactRs, 'macos_verified_capabilities', consts);
    const winCaps = parseRustCapabilityFn(artifactRs, 'windows_verified_capabilities', consts);

    // Linux (with cross-platform base caps emitted by ws_client.rs)
    const fullLinux = [...EDGE_BASE_CAPS, ...linuxCaps];
    expect(fullLinux.length).toBeLessThanOrEqual(CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS);
    const parsedLinux = parseAdvertisedControlledNodeCapabilities(fullLinux);
    expect(parsedLinux.ok).toBe(true);
    if (!parsedLinux.ok) throw new Error('linux parse failed');
    expect(parsedLinux.value).toEqual([...new Set(fullLinux)]);
    expect(parsedLinux.value).toContain(REMOTE_DESKTOP_RELAY_CAP_CAPABILITY);
    expect(resolveRemoteDesktopSessionProfile(parsedLinux.value)).toMatchObject({
      kind: 'common_v3',
      platform: 'linux',
      capture: 'linux_x11',
      encoder: 'h264',
      input: true,
      explicitClipboard: true,
      localDisclosure: true,
    });

    // macOS (with cross-platform base caps emitted by ws_client.rs)
    const fullMacos = [...EDGE_BASE_CAPS, ...macosCaps];
    expect(fullMacos.length).toBeLessThanOrEqual(CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS);
    const parsedMacos = parseAdvertisedControlledNodeCapabilities(fullMacos);
    expect(parsedMacos.ok).toBe(true);
    if (!parsedMacos.ok) throw new Error('macos parse failed');
    expect(parsedMacos.value).toEqual([...new Set(fullMacos)]);
    expect(parsedMacos.value).toContain(REMOTE_DESKTOP_RELAY_CAP_CAPABILITY);
    expect(resolveRemoteDesktopSessionProfile(parsedMacos.value)).toMatchObject({
      kind: 'common_v3',
      platform: 'macos',
      capture: 'macos_screencapturekit',
      encoder: 'h264',
      input: true,
      explicitClipboard: true,
      localDisclosure: true,
      capturePrivacy: true,
      lockScreen: true,
    });

    // Windows (with cross-platform base caps emitted by ws_client.rs)
    const fullWin = [...EDGE_BASE_CAPS, ...winCaps];
    expect(fullWin.length).toBeLessThanOrEqual(CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS);
    const parsedWin = parseAdvertisedControlledNodeCapabilities(fullWin);
    expect(parsedWin.ok).toBe(true);
    if (!parsedWin.ok) throw new Error('windows parse failed');
    expect(parsedWin.value).toEqual([...new Set(fullWin)]);
    expect(parsedWin.value).toContain(REMOTE_DESKTOP_RELAY_CAP_CAPABILITY);
    expect(resolveRemoteDesktopSessionProfile(parsedWin.value)).toMatchObject({
      kind: 'legacy_windows_v2',
      platform: 'windows',
      capture: 'windows_dxgi',
      encoder: 'h264',
      input: true,
      localDisclosure: true,
      capturePrivacy: true,
      lockScreen: true,
    });

    // Missing Linux worker advertises installable token cleanly
    expect(consts.get('REMOTE_DESKTOP_INSTALLABLE_CAPABILITY')).toBe(REMOTE_DESKTOP_INSTALLABLE_CAPABILITY);
  });
});
