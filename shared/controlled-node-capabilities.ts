import {
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
} from './transport/file-transfer.js';
import {
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
} from './machine-direct-file-transfer-capabilities.js';
import { REMOTE_DESKTOP_CAPABILITY } from './remote-desktop.js';
import {
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY,
  REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY,
} from './remote-desktop-install.js';
import {
  REMOTE_DESKTOP_ADAPTER_CAPABILITIES,
  REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY,
  REMOTE_DESKTOP_RELAY_CAP_CAPABILITY,
} from './remote-desktop-access.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
  REMOTE_DESKTOP_SESSION_PROFILE_CAPABILITIES,
  REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
} from './remote-desktop-platform.js';
import { CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY } from './controlled-node-service.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from './controlled-node-auto-unlock.js';
import { CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY } from './controlled-node-worker-refresh.js';
import { REMOTE_DESKTOP_LOCAL_MANAGEMENT } from './remote-desktop-local-management.js';
import { MACHINE_TERMINAL_CAPABILITY, MACHINE_TERMINAL_REATTACH_CAPABILITY } from './machine-terminal.js';
import { KVM_CAPABILITIES, KVM_CAPABILITY } from './kvm.js';
import { CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY } from './computer-use.js';
import { LIVE_CONTROL_P2P_CAPABILITY } from './live-control-p2p.js';

export {
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  KVM_CAPABILITIES,
  KVM_CAPABILITY,
  LIVE_CONTROL_P2P_CAPABILITY,
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
};

export const CONTROLLED_NODE_CAPABILITIES = [
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_LINUX_SUDO_REQUIRED_CAPABILITY,
  REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY,
  REMOTE_DESKTOP_CONFIGURING_CAPABILITY,
  // Advertised per OS adapter, never inferred from the platform: a host
  // without local consent cannot serve attended links, and one without the
  // signed shell / capture privacy pair stays manageable from another device
  // but must not expose controlled-computer management.
  ...REMOTE_DESKTOP_ADAPTER_CAPABILITIES,
  // `unsupported` is an ingress-generated sentinel, never an advertised
  // daemon feature. Keep it recognized below without consuming one of the
  // protocol's 32 bounded advertisement slots.
  ...REMOTE_DESKTOP_SESSION_PROFILE_CAPABILITIES.filter(
    (capability) => capability !== REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
  ),
  REMOTE_DESKTOP_DEFAULT_SHIELDED_ROUTE_CAPABILITY,
  REMOTE_DESKTOP_RELAY_CAP_CAPABILITY,
  CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY,
  CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY,
  CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY,
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  LIVE_CONTROL_P2P_CAPABILITY,
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
  ...KVM_CAPABILITIES,
] as const;

export type ControlledNodeCapability = typeof CONTROLLED_NODE_CAPABILITIES[number]
  | typeof REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY
  // This is emitted only while local access is paused, so it is not part of
  // the always-advertised capability envelope. It remains a known token for
  // ingress validation without spending one of the 32 bounded slots.
  | typeof REMOTE_DESKTOP_LOCAL_MANAGEMENT.PAUSED_CAPABILITY;
// Remote-desktop adapters advertise consent, signed shell, capture privacy,
// input, lock-screen, branding and local disclosure independently. Keep the
// envelope bounded while leaving room for that explicit feature matrix and
// future non-Windows adapters; 16 would reject the already-specified set.
//
// This is the bound a RECEIVER enforces. It was 32 and is 40 now that the
// known registry (which lists every platform's mutually exclusive entries)
// outgrew 32. A node never advertises the whole registry: a server that still
// enforces 32 only sees what one machine advertises, and
// `test/shared/file-transfer-directory-query.test.ts` pins that no platform's
// advertisement exceeds 32.
export const CONTROLLED_NODE_CAPABILITY_MAX_ITEMS = 48;
/**
 * What ONE node may advertise while any server that predates the 40 bound is
 * still deployed: those servers answer a longer list by closing the connection
 * (`invalid_capabilities`, close code 4002), which locks the node out entirely.
 * The registry above lists every platform's entries, so it is longer than any
 * single node's advertisement; `test/shared/controlled-node-capability-bound.test.ts`
 * fails the moment some platform's share of it passes this number.
 */
export const CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS = 32;
export const CONTROLLED_NODE_CAPABILITY_MAX_LENGTH = 128;
const CONTROLLED_NODE_CAPABILITY_ADVERTISEMENT_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export function isControlledNodeCapability(value: unknown): value is ControlledNodeCapability {
  return typeof value === 'string'
    && ((CONTROLLED_NODE_CAPABILITIES as readonly string[]).includes(value)
      || value === REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY
      || value === REMOTE_DESKTOP_LOCAL_MANAGEMENT.PAUSED_CAPABILITY);
}

export type ControlledNodeCapabilitiesValidation =
  | { ok: true; value: ControlledNodeCapability[] }
  | { ok: false };

/** Exact known versions only; absence remains valid for pre-capability nodes. */
export function validateControlledNodeCapabilities(value: unknown): ControlledNodeCapabilitiesValidation {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > CONTROLLED_NODE_CAPABILITY_MAX_ITEMS) return { ok: false };
  if (!value.every(isControlledNodeCapability)) return { ok: false };
  return { ok: true, value: [...new Set(value)] };
}

/**
 * Parses a daemon's forward-compatible capability advertisement. Unknown,
 * well-formed versions are ignored and never become authorization grants;
 * malformed or unbounded advertisements still reject the authentication.
 */
export function parseAdvertisedControlledNodeCapabilities(value: unknown): ControlledNodeCapabilitiesValidation {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > CONTROLLED_NODE_CAPABILITY_MAX_ITEMS) return { ok: false };
  if (!value.every((item) => typeof item === 'string'
    && item.length <= CONTROLLED_NODE_CAPABILITY_MAX_LENGTH
    && CONTROLLED_NODE_CAPABILITY_ADVERTISEMENT_PATTERN.test(item))) {
    return { ok: false };
  }
  const known = value.filter(isControlledNodeCapability);
  // A rollback-era legacy Windows node may retain future adapter tokens that
  // an older daemon ignores. Preserve that established v2 behavior. Once the
  // node explicitly advertises session.v3, however, an unknown remote-desktop
  // token may be a mandatory part of that profile and must remain fail-closed.
  if (known.includes(REMOTE_DESKTOP_SESSION_CAPABILITY)
    && value.some((item) => typeof item === 'string'
      && item.startsWith('remote.desktop.')
      && !isControlledNodeCapability(item))) {
    known.push(REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY);
  }
  return { ok: true, value: [...new Set(known)] };
}

export const MACHINE_CONTROL_MODE = {
  AIKVM: 'aikvm',
  REMOTE_DESKTOP: 'remote_desktop',
  HEADLESS: 'headless',
} as const;
export type MachineControlMode = (typeof MACHINE_CONTROL_MODE)[keyof typeof MACHINE_CONTROL_MODE];
export const MACHINE_CONTROL_MODES = [
  MACHINE_CONTROL_MODE.AIKVM,
  MACHINE_CONTROL_MODE.REMOTE_DESKTOP,
  MACHINE_CONTROL_MODE.HEADLESS,
] as const;

export const MACHINE_KVM_FEATURE = {
  VIDEO_H264: 'video_h264',
  VIDEO_MJPEG: 'video_mjpeg',
  HID: 'hid',
  MSD: 'msd',
  ATX: 'atx',
} as const;
export type MachineKvmFeature = (typeof MACHINE_KVM_FEATURE)[keyof typeof MACHINE_KVM_FEATURE];
export const MACHINE_KVM_FEATURES = [
  MACHINE_KVM_FEATURE.VIDEO_H264,
  MACHINE_KVM_FEATURE.VIDEO_MJPEG,
  MACHINE_KVM_FEATURE.HID,
  MACHINE_KVM_FEATURE.MSD,
  MACHINE_KVM_FEATURE.ATX,
] as const;

export const MACHINE_COMPOSER_MODE_TAG = {
  AIKVM: '[AIKVM]',
  REMOTE_DESKTOP: '[RemoteDesktop]',
} as const;

const KVM_FEATURE_CAPABILITY_ENTRIES: readonly (readonly [string, MachineKvmFeature])[] = [
  [KVM_CAPABILITY.VIDEO_H264, MACHINE_KVM_FEATURE.VIDEO_H264],
  [KVM_CAPABILITY.VIDEO_MJPEG, MACHINE_KVM_FEATURE.VIDEO_MJPEG],
  [KVM_CAPABILITY.HID, MACHINE_KVM_FEATURE.HID],
  [KVM_CAPABILITY.MSD, MACHINE_KVM_FEATURE.MSD],
  [KVM_CAPABILITY.ATX, MACHINE_KVM_FEATURE.ATX],
];

/**
 * Classify how a controlled node is operated from its advertised capabilities.
 * Returns `undefined` when capabilities are absent (older server or unprobed node)
 * so callers never mislabel an unknown host as headless.
 */
export function classifyMachineControlMode(
  capabilities: readonly unknown[] | undefined | null,
): MachineControlMode | undefined {
  if (!Array.isArray(capabilities)) return undefined;
  if (
    capabilities.includes(KVM_CAPABILITY.AIKVM)
    || capabilities.includes(REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM)
  ) {
    return MACHINE_CONTROL_MODE.AIKVM;
  }
  if (
    capabilities.includes(REMOTE_DESKTOP_CAPABILITY)
    || capabilities.includes(REMOTE_DESKTOP_SESSION_CAPABILITY)
  ) {
    return MACHINE_CONTROL_MODE.REMOTE_DESKTOP;
  }
  return MACHINE_CONTROL_MODE.HEADLESS;
}

/**
 * Extract normalized AIKVM hardware features for an AIKVM node.
 * Returns an empty array for non-AIKVM or unknown-capability nodes.
 */
export function extractMachineKvmFeatures(
  capabilities: readonly unknown[] | undefined | null,
): MachineKvmFeature[] {
  if (classifyMachineControlMode(capabilities) !== MACHINE_CONTROL_MODE.AIKVM) return [];
  const caps = capabilities as readonly unknown[];
  const out: MachineKvmFeature[] = [];
  for (const [cap, feature] of KVM_FEATURE_CAPABILITY_ENTRIES) {
    if (caps.includes(cap)) out.push(feature);
  }
  return out;
}
