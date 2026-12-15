// Canonical controlled-node installer artifacts shared by web (and server tests).
//
// The product ships one downloadable artifact per OS. macOS is a Universal 2
// binary while the enrolled machine still reports its real runtime architecture.

import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_GLIBC217,
  CONTROLLED_NODE_ABI_MODERN,
  CONTROLLED_NODE_ABI_PROFILES,
  isControlledNodeAbiTarget,
  normalizeControlledNodeAbiProfile,
  type ControlledNodeAbiProfile,
} from './controlled-node-abi.js';
import { AUTH_IDENTITY_ERRORS } from './auth-identity.js';
import type { DesktopReleaseTarget } from './desktop-release-manifest.js';

export const CONTROLLED_NODE_OS_WIN = 'win' as const;
export const CONTROLLED_NODE_OS_MAC = 'mac' as const;
export const CONTROLLED_NODE_OS_LINUX = 'linux' as const;

export const CONTROLLED_NODE_ARCH_X64 = 'x64' as const;
export const CONTROLLED_NODE_ARCH_ARM64 = 'arm64' as const;
export const CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL = 'universal' as const;

export type ControlledNodeOs =
  | typeof CONTROLLED_NODE_OS_WIN
  | typeof CONTROLLED_NODE_OS_MAC
  | typeof CONTROLLED_NODE_OS_LINUX;

export type ControlledNodeArch =
  | typeof CONTROLLED_NODE_ARCH_X64
  | typeof CONTROLLED_NODE_ARCH_ARM64;

export type ControlledNodeArtifactArch =
  | ControlledNodeArch
  | typeof CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL;

export interface ControlledNodeArtifactPair {
  os: ControlledNodeOs;
  arch: ControlledNodeArtifactArch;
  abiProfile?: ControlledNodeAbiProfile;
}

/** Fixed triple for Win x64 / macOS Universal 2 / Linux x64. */
export const CONTROLLED_NODE_CANONICAL_ARTIFACTS: readonly ControlledNodeArtifactPair[] = [
  { os: CONTROLLED_NODE_OS_WIN, arch: CONTROLLED_NODE_ARCH_X64 },
  { os: CONTROLLED_NODE_OS_MAC, arch: CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL },
  { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_X64 },
] as const;

/** Published variants, with old peers seeing only the canonical modern triple. */
export const CONTROLLED_NODE_ARTIFACT_VARIANTS: readonly ControlledNodeArtifactPair[] = [
  ...CONTROLLED_NODE_CANONICAL_ARTIFACTS,
  { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_X64, abiProfile: CONTROLLED_NODE_ABI_GLIBC217 },
  { os: CONTROLLED_NODE_OS_WIN, arch: CONTROLLED_NODE_ARCH_X64, abiProfile: CONTROLLED_NODE_ABI_EDGE },
  { os: CONTROLLED_NODE_OS_MAC, arch: CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL, abiProfile: CONTROLLED_NODE_ABI_EDGE },
  { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_X64, abiProfile: CONTROLLED_NODE_ABI_EDGE },
  { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_ARM64, abiProfile: CONTROLLED_NODE_ABI_EDGE },
];

export const CONTROLLED_NODE_MODERN_FILENAMES = {
  [`${CONTROLLED_NODE_OS_WIN}:${CONTROLLED_NODE_ARCH_X64}`]: 'imcodes-node.exe',
  [`${CONTROLLED_NODE_OS_MAC}:${CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL}`]: 'imcodes-node-macos',
  [`${CONTROLLED_NODE_OS_LINUX}:${CONTROLLED_NODE_ARCH_X64}`]: 'imcodes-node-linux',
} as const;

export const CONTROLLED_NODE_EDGE_FILENAMES = {
  [`${CONTROLLED_NODE_OS_WIN}:${CONTROLLED_NODE_ARCH_X64}`]: 'imcodes-edge.exe',
  [`${CONTROLLED_NODE_OS_MAC}:${CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL}`]: 'imcodes-edge-macos',
  [`${CONTROLLED_NODE_OS_LINUX}:${CONTROLLED_NODE_ARCH_X64}`]: 'imcodes-edge-linux',
  [`${CONTROLLED_NODE_OS_LINUX}:${CONTROLLED_NODE_ARCH_ARM64}`]: 'imcodes-edge-linux-arm64',
} as const;

/** Resolve the exact packaged executable filename for a canonical artifact target, or null if unsupported. */
export function controlledNodeArtifactFilename(
  os: string,
  arch: string,
  abiProfile?: unknown,
): string | null {
  const profile = normalizeControlledNodeAbiProfile(abiProfile);
  if (!profile) return null;
  if (profile === CONTROLLED_NODE_ABI_GLIBC217) {
    return os === CONTROLLED_NODE_OS_LINUX && arch === CONTROLLED_NODE_ARCH_X64
      ? CONTROLLED_NODE_ABI_PROFILES.GLIBC217.fileName
      : null;
  }
  const key = `${os}:${arch}`;
  if (profile === CONTROLLED_NODE_ABI_EDGE) {
    return (CONTROLLED_NODE_EDGE_FILENAMES as Record<string, string | undefined>)[key] ?? null;
  }
  return (CONTROLLED_NODE_MODERN_FILENAMES as Record<string, string | undefined>)[key] ?? null;
}

/**
 * Derive the user-visible download filename for a selected edition.
 * Only Linux x64 Remote Desktop Edition adds a `-desktop` suffix (`imcodes-edge-linux`
 * -> `imcodes-edge-linux-desktop`); headless, Windows, macOS, and arm64 stay unchanged.
 */
export function controlledNodeArtifactFilenameForEdition(
  filename: string,
  withRemoteDesktop = false,
): string {
  if (!withRemoteDesktop) return filename;
  if (filename.toLowerCase().endsWith('.exe')) {
    const base = filename.slice(0, -4);
    return base.endsWith('-desktop') ? filename : `${base}-desktop.exe`;
  }
  return filename.endsWith('-desktop') ? filename : `${filename}-desktop`;
}

export const CONTROLLED_NODE_OS_ORDER: readonly ControlledNodeOs[] = [
  CONTROLLED_NODE_OS_WIN,
  CONTROLLED_NODE_OS_MAC,
  CONTROLLED_NODE_OS_LINUX,
] as const;

export const CONTROLLED_NODE_ARCH_ORDER: readonly ControlledNodeArtifactArch[] = [
  CONTROLLED_NODE_ARCH_X64,
  CONTROLLED_NODE_ARCH_ARM64,
  CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL,
] as const;

/** All known OS values for wire/manifest guards. */
export const CONTROLLED_NODE_OS_VALUES: readonly ControlledNodeOs[] = CONTROLLED_NODE_OS_ORDER;

/** Runtime architectures reported by an enrolled machine. */
export const CONTROLLED_NODE_ARCH_VALUES: readonly ControlledNodeArch[] = [
  CONTROLLED_NODE_ARCH_X64,
  CONTROLLED_NODE_ARCH_ARM64,
] as const;

/** Architectures exposed by downloadable artifacts. */
export const CONTROLLED_NODE_ARTIFACT_ARCH_VALUES: readonly ControlledNodeArtifactArch[] = CONTROLLED_NODE_ARCH_ORDER;

const CONTROLLED_NODE_OS_SET = new Set<string>(CONTROLLED_NODE_OS_VALUES);
const CONTROLLED_NODE_ARCH_SET = new Set<string>(CONTROLLED_NODE_ARCH_VALUES);
const CONTROLLED_NODE_ARTIFACT_ARCH_SET = new Set<string>(CONTROLLED_NODE_ARTIFACT_ARCH_VALUES);

/** Availability manifest sha256: non-empty 64-char lowercase/uppercase hex. */
export const CONTROLLED_NODE_ARTIFACT_SHA256_PATTERN = /^[0-9a-f]{64}$/i;

export function isControlledNodeOs(value: string): value is ControlledNodeOs {
  return CONTROLLED_NODE_OS_SET.has(value);
}

export function isControlledNodeArch(value: string): value is ControlledNodeArch {
  return CONTROLLED_NODE_ARCH_SET.has(value);
}

export function isControlledNodeArtifactArch(value: string): value is ControlledNodeArtifactArch {
  return CONTROLLED_NODE_ARTIFACT_ARCH_SET.has(value);
}

export function isControlledNodeArtifactSha256(value: string): boolean {
  return CONTROLLED_NODE_ARTIFACT_SHA256_PATTERN.test(value);
}

/** Server mint / download error codes surfaced to the Web panel. */
export const CONTROLLED_NODE_MINT_ERRORS = {
  EXECUTABLE_NOT_BUILT: 'executable_not_built',
  CANONICAL_SERVER_URL_REQUIRED: 'canonical_server_url_required',
  INVALID_OR_EXPIRED_TICKET: 'invalid_or_expired_ticket',
  AUTH_IDENTITY_CHANGED: AUTH_IDENTITY_ERRORS.CHANGED,
  AUTH_IDENTITY_EXPECTATION_REQUIRED: AUTH_IDENTITY_ERRORS.EXPECTATION_REQUIRED,
} as const;



/** Controlled node runtime self-upgrade artifact endpoint (node-token authenticated). */
export const CONTROLLED_NODE_ARTIFACT_UPGRADE_PATH = '/api/enroll/v2/node-artifact' as const;

/** HTTP content coding used for on-the-fly controlled-node artifact downloads. */
export const CONTROLLED_NODE_ARTIFACT_COMPRESSION_ENCODING = 'gzip' as const;

export const CONTROLLED_NODE_ARTIFACT_ASSETS = {
  NODE: 'node',
  NODE_MACOS_APP: 'node-macos-app',
  COMPUTER_USE_HELPER: 'computer-use-helper',
  REMOTE_DESKTOP_WORKER: 'remote-desktop-worker',
  REMOTE_DESKTOP_WORKER_MANIFEST: 'remote-desktop-worker-manifest',
  REMOTE_DESKTOP_VIRTUAL_DISPLAY: 'remote-desktop-virtual-display',
  REMOTE_DESKTOP_MACOS_COMPONENT_SET: 'remote-desktop-macos-component-set',
  /**
   * The Windows panel window host (aidesk-local-ui.exe), its manifest and its third-party notices: an independent sidecar, refreshed by
   * the node itself (never part of the transactional self-upgrade set). A missing file answers 404 and means "not published": the node skips.
   */
  AIDESK_LOCAL_UI: 'aidesk-local-ui',
  AIDESK_LOCAL_UI_MANIFEST: 'aidesk-local-ui-manifest',
  AIDESK_LOCAL_UI_NOTICES: 'aidesk-local-ui-notices',
  DAEMON_RUNTIME: 'daemon-runtime',
  DAEMON_RUNTIME_MANIFEST: 'daemon-runtime-manifest',
  DESKTOP_RELEASE_MANIFEST: 'desktop-release-manifest',
} as const;

export type DaemonRuntimeArtifactAsset =
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST;

export function isDaemonRuntimeArtifactAsset(asset: string): asset is DaemonRuntimeArtifactAsset {
  return asset === CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME
    || asset === CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST;
}

export function isDesktopReleaseManifestAsset(
  asset: string,
): asset is typeof CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST {
  return asset === CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST;
}

export function isMacosNodeAppArtifactAsset(
  asset: string,
): asset is typeof CONTROLLED_NODE_ARTIFACT_ASSETS.NODE_MACOS_APP {
  return asset === CONTROLLED_NODE_ARTIFACT_ASSETS.NODE_MACOS_APP;
}

export function controlledNodeDaemonRuntimeTarget(
  os: string,
  arch: string,
): DesktopReleaseTarget | null {
  const normOs = os === 'darwin' ? CONTROLLED_NODE_OS_MAC : os === 'win32' ? CONTROLLED_NODE_OS_WIN : os;
  if (normOs === CONTROLLED_NODE_OS_WIN && arch === CONTROLLED_NODE_ARCH_X64) return 'win32-x64';
  if (normOs === CONTROLLED_NODE_OS_MAC && arch === CONTROLLED_NODE_ARCH_ARM64) return 'darwin-arm64';
  if (normOs === CONTROLLED_NODE_OS_MAC && arch === CONTROLLED_NODE_ARCH_X64) return 'darwin-x64';
  if (normOs === CONTROLLED_NODE_OS_LINUX && arch === CONTROLLED_NODE_ARCH_X64) return 'linux-x64';
  if (normOs === CONTROLLED_NODE_OS_LINUX && arch === CONTROLLED_NODE_ARCH_ARM64) return 'linux-arm64';
  return null;
}

export type AideskLocalUiArtifactAsset =
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.AIDESK_LOCAL_UI
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.AIDESK_LOCAL_UI_MANIFEST
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.AIDESK_LOCAL_UI_NOTICES;

export function isAideskLocalUiArtifactAsset(asset: string): asset is AideskLocalUiArtifactAsset {
  return asset === CONTROLLED_NODE_ARTIFACT_ASSETS.AIDESK_LOCAL_UI
    || asset === CONTROLLED_NODE_ARTIFACT_ASSETS.AIDESK_LOCAL_UI_MANIFEST
    || asset === CONTROLLED_NODE_ARTIFACT_ASSETS.AIDESK_LOCAL_UI_NOTICES;
}

/**
 * Whether `asset` is part of the remote-desktop worker bundle.
 *
 * This is the one artifact family a normal (FULL) daemon may download as well:
 * a Windows daemon serves remote control with the exact same native worker a
 * controlled node uses, so it fetches it through the same artifact route. Every
 * other asset — above all the controlled-node runtime itself — stays
 * CONTROLLED-only.
 */
export type RemoteDesktopArtifactAsset =
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_VIRTUAL_DISPLAY
  | typeof CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET;

export function isRemoteDesktopArtifactAsset(asset: string): asset is RemoteDesktopArtifactAsset {
  return asset === CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER
    || asset === CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST
    || asset === CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_VIRTUAL_DISPLAY
    || asset === CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET;
}

export const CONTROLLED_NODE_COMPUTER_USE_HELPER_FILENAMES = {
  [CONTROLLED_NODE_OS_WIN]: 'open-computer-use.exe',
  [CONTROLLED_NODE_OS_MAC]: 'open-computer-use.app.zip',
  [CONTROLLED_NODE_OS_LINUX]: 'open-computer-use',
} as const satisfies Record<ControlledNodeOs, string>;

export function controlledNodeComputerUseHelperFilename(os: ControlledNodeOs): string {
  return CONTROLLED_NODE_COMPUTER_USE_HELPER_FILENAMES[os];
}

export const CONTROLLED_NODE_ARTIFACT_HEADERS = {
  SHA256: 'x-imcodes-node-artifact-sha256',
  SIZE_BYTES: 'x-imcodes-node-artifact-size-bytes',
  FILENAME: 'x-imcodes-node-artifact-filename',
  VERSION: 'x-imcodes-node-artifact-version',
  ABI_PROFILE: 'x-imcodes-node-artifact-abi-profile',
  RUNTIME_ARCH: 'x-imcodes-node-runtime-arch',
  AUTHENTICODE_SIGNER_SHA256: 'x-imcodes-node-artifact-authenticode-signer-sha256',
  AUTHENTICODE_SIGNER_IDENTITY: 'x-imcodes-node-artifact-authenticode-signer-identity',
  REMOTE_DESKTOP_PROTOCOL_VERSION: 'x-imcodes-remote-desktop-protocol-version',
  RELEASE_MANIFEST_SHA256: 'x-imcodes-node-release-manifest-sha256',
  EXTERNAL_REDIRECT: 'x-imcodes-external-artifact-redirect',
} as const;

/**
 * Resolve a controlled node's concrete runtime architecture (`'x64'` | `'arm64'`),
 * preferring a valid caller-declared header over the enrolled DB row while
 * safely ignoring unrecognized values such as `'universal'`.
 */
export function resolveControlledNodeRuntimeArch(
  headerArch?: unknown,
  dbArch?: unknown,
): ControlledNodeArch | null {
  for (const candidate of [headerArch, dbArch]) {
    if (typeof candidate !== 'string') continue;
    const normalized = candidate.trim().toLowerCase();
    if (isControlledNodeArch(normalized)) return normalized;
  }
  return null;
}

export const CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN = '1';
export const CONTROLLED_NODE_EXTERNAL_MAX_REDIRECTS = 5;
export const CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME = 'release-artifacts-manifest.json';
export const CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION = 1;

export interface ControlledNodeReleaseArtifactEntry {
  asset: string;
  assetFilename: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  version?: string;
  os?: string;
  arch?: string;
  abiProfile?: ControlledNodeAbiProfile;
  authenticodeSignerSha256?: string;
  authenticodeSignerIdentity?: string;
}

export interface ControlledNodeReleaseArtifactsManifest {
  schemaVersion: typeof CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION;
  version?: string;
  generatedAt: string;
  artifacts: Record<string, ControlledNodeReleaseArtifactEntry>;
}

export function controlledNodeReleaseArtifactEntryKey(input: {
  asset: string;
  os?: string;
  arch?: string;
  abiProfile?: ControlledNodeAbiProfile;
}): string {
  if (input.asset === CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST) {
    return input.os && input.arch ? `${input.asset}:${input.os}:${input.arch}` : input.asset;
  }
  const os = input.os ?? 'any';
  const arch = input.arch ?? 'any';
  const profile = input.abiProfile;
  return profile === undefined || profile === CONTROLLED_NODE_ABI_MODERN
    ? `${input.asset}:${os}:${arch}`
    : `${input.asset}:${os}:${arch}:${profile}`;
}

export function controlledNodeArtifactKey(
  os: ControlledNodeOs, arch: ControlledNodeArtifactArch, abiProfile?: ControlledNodeAbiProfile,
): string {
  return abiProfile === undefined || abiProfile === CONTROLLED_NODE_ABI_MODERN
    ? `${os}:${arch}` : `${os}:${arch}:${abiProfile}`;
}

export function isCanonicalControlledNodePair(os: string, arch: string, abiProfile?: unknown): boolean {
  if (!isControlledNodeAbiTarget(os, arch, abiProfile)) return false;
  return controlledNodeArtifactFilename(os, arch, abiProfile) !== null;
}

/** Normalize a current artifact target or a legacy macOS runtime target. */
export function normalizeControlledNodeArtifactPair(os: string, arch: string, abiProfile?: unknown): ControlledNodeArtifactPair | null {
  const profile = normalizeControlledNodeAbiProfile(abiProfile);
  if (!profile || !isControlledNodeAbiTarget(os, arch, profile)) return null;
  if (profile === CONTROLLED_NODE_ABI_GLIBC217) {
    return { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_X64, abiProfile: profile };
  }
  if (profile === CONTROLLED_NODE_ABI_EDGE) {
    if (os === CONTROLLED_NODE_OS_MAC
      && (arch === CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL || arch === CONTROLLED_NODE_ARCH_X64 || arch === CONTROLLED_NODE_ARCH_ARM64)) {
      return { os: CONTROLLED_NODE_OS_MAC, arch: CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL, abiProfile: profile };
    }
    if (os === CONTROLLED_NODE_OS_WIN && arch === CONTROLLED_NODE_ARCH_X64) {
      return { os: CONTROLLED_NODE_OS_WIN, arch: CONTROLLED_NODE_ARCH_X64, abiProfile: profile };
    }
    if (os === CONTROLLED_NODE_OS_LINUX && (arch === CONTROLLED_NODE_ARCH_X64 || arch === CONTROLLED_NODE_ARCH_ARM64)) {
      return { os: CONTROLLED_NODE_OS_LINUX, arch, abiProfile: profile };
    }
    return null;
  }
  const canonical = CONTROLLED_NODE_CANONICAL_ARTIFACTS.find((pair) => pair.os === os && pair.arch === arch);
  if (canonical) return canonical;
  if (os === CONTROLLED_NODE_OS_MAC
    && (arch === CONTROLLED_NODE_ARCH_X64 || arch === CONTROLLED_NODE_ARCH_ARM64)) {
    return { os: CONTROLLED_NODE_OS_MAC, arch: CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL };
  }
  return null;
}

export function isControlledNodeRuntimePair(os: string, arch: string, abiProfile?: unknown): boolean {
  const profile = normalizeControlledNodeAbiProfile(abiProfile);
  if (!profile) return false;
  if (profile === CONTROLLED_NODE_ABI_EDGE) {
    return (os === CONTROLLED_NODE_OS_WIN && arch === CONTROLLED_NODE_ARCH_X64)
      || (os === CONTROLLED_NODE_OS_MAC
        && (arch === CONTROLLED_NODE_ARCH_X64 || arch === CONTROLLED_NODE_ARCH_ARM64))
      || (os === CONTROLLED_NODE_OS_LINUX
        && (arch === CONTROLLED_NODE_ARCH_X64 || arch === CONTROLLED_NODE_ARCH_ARM64));
  }
  if (profile === CONTROLLED_NODE_ABI_GLIBC217) {
    return os === CONTROLLED_NODE_OS_LINUX && arch === CONTROLLED_NODE_ARCH_X64;
  }
  return (os === CONTROLLED_NODE_OS_WIN && arch === CONTROLLED_NODE_ARCH_X64)
    || (os === CONTROLLED_NODE_OS_MAC
      && (arch === CONTROLLED_NODE_ARCH_X64 || arch === CONTROLLED_NODE_ARCH_ARM64))
    || (os === CONTROLLED_NODE_OS_LINUX && arch === CONTROLLED_NODE_ARCH_X64);
}

export function isControlledNodeArtifactCompatibleWithRuntime(
  artifactOs: string,
  artifactArch: string,
  runtimeOs: string,
  runtimeArch: string,
  abiProfile?: unknown,
): boolean {
  if (!isControlledNodeRuntimePair(runtimeOs, runtimeArch, abiProfile) || artifactOs !== runtimeOs) return false;
  // Preserve redemption of already-downloaded legacy per-architecture packages.
  if (artifactArch === runtimeArch) return true;
  return artifactOs === CONTROLLED_NODE_OS_MAC
    && artifactArch === CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL
    && isCanonicalControlledNodePair(artifactOs, artifactArch, abiProfile);
}

const ABI_PROFILE_SORT_ORDER = new Map<ControlledNodeAbiProfile, number>([
  [CONTROLLED_NODE_ABI_MODERN, 0],
  [CONTROLLED_NODE_ABI_GLIBC217, 1],
  [CONTROLLED_NODE_ABI_EDGE, 2],
]);

export function compareControlledNodeArtifactPairs(
  a: ControlledNodeArtifactPair,
  b: ControlledNodeArtifactPair,
): number {
  const osCmp = CONTROLLED_NODE_OS_ORDER.indexOf(a.os) - CONTROLLED_NODE_OS_ORDER.indexOf(b.os);
  if (osCmp !== 0) return osCmp;
  const archCmp = CONTROLLED_NODE_ARCH_ORDER.indexOf(a.arch) - CONTROLLED_NODE_ARCH_ORDER.indexOf(b.arch);
  if (archCmp !== 0) return archCmp;
  const aRank = ABI_PROFILE_SORT_ORDER.get(a.abiProfile ?? CONTROLLED_NODE_ABI_MODERN) ?? 0;
  const bRank = ABI_PROFILE_SORT_ORDER.get(b.abiProfile ?? CONTROLLED_NODE_ABI_MODERN) ?? 0;
  return aRank - bRank;
}

/* ────────────────────────────────────────────────────────────────────────── */
/* Download-ticket delivery                                                   */
/* ────────────────────────────────────────────────────────────────────────── */

/**
 * How a minted enrolment ticket reaches the machine being enrolled.
 *
 * These are two genuinely different threat/usability trade-offs, not one
 * setting with two numbers:
 *
 * - `browser` — the operator is sitting at the machine and the browser redeems
 *   the ticket within seconds. The exposure window should be as small as the
 *   round trip allows.
 * - `remote_link` — the operator is NOT at the machine. The link has to survive
 *   being copied into a chat, an email or a ticketing system and opened later
 *   on the target box. Without this, installing on a remote machine requires
 *   downloading locally and transferring the binary by some other tool — which
 *   is exactly the tool you cannot install yet.
 *
 * - `install_command` — a one-line shell command the operator pastes into a
 *   terminal on the target machine. Unlike the two above it is meant to be kept
 *   and reused across many machines, so it is long-lived and admits many
 *   downloads. Its exposure is bounded by what the credential can actually do,
 *   which is add a machine to the owner's account, never read from it.
 *
 * The ticket itself is identical in kind; only its lifetime and download budget
 * differ. Browser tickets and install commands retain bounded budgets. A remote
 * link instead admits any number of downloads and remains valid until its owner
 * explicitly revokes that stable owner/OS/arch/host binding.
 */
export const CONTROLLED_NODE_TICKET_DELIVERY = {
  BROWSER: 'browser',
  REMOTE_LINK: 'remote_link',
  INSTALL_COMMAND: 'install_command',
} as const;

export type ControlledNodeTicketDelivery =
  (typeof CONTROLLED_NODE_TICKET_DELIVERY)[keyof typeof CONTROLLED_NODE_TICKET_DELIVERY];

export const CONTROLLED_NODE_TICKET_DELIVERY_VALUES: readonly ControlledNodeTicketDelivery[] = [
  CONTROLLED_NODE_TICKET_DELIVERY.BROWSER,
  CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
  CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
];

/**
 * Ticket lifetime per delivery mode. `null` means the stable remote-link
 * credential ends only at owner revocation; it is not an accidental missing
 * timestamp.
 *
 * The install command is deliberately long-lived: it is meant to be saved and
 * pasted on new machines whenever one is set up, and an expiry would silently
 * turn a documented command into a broken one. A finite value is still used
 * rather than "never", so a ticket that is genuinely forgotten eventually stops
 * working and retention can reclaim the row.
 */
export const CONTROLLED_NODE_TICKET_TTL_MS: Readonly<
  Record<ControlledNodeTicketDelivery, number | null>
> = {
  [CONTROLLED_NODE_TICKET_DELIVERY.BROWSER]: 5 * 60 * 1000,
  [CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK]: null,
  [CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND]: 10 * 365 * 24 * 60 * 60 * 1000,
};

/**
 * How many downloads a ticket admits, per delivery mode.
 *
 * `browser` enrols one machine, with spare attempts so a failed download is
 * recoverable. `remote_link` and `install_command` both use `null`
 * deliberately: they may be carried to any number of machines until explicit
 * revocation/expiry and must never fail because a consume counter crossed an
 * arbitrary threshold.
 *
 * `null` is persisted as SQL NULL. Do not replace it with a very large integer:
 * doing so would only hide a finite limit and eventually make an otherwise-live
 * credential fail for the wrong reason.
 */
export const CONTROLLED_NODE_TICKET_MAX_CONSUMES = {
  [CONTROLLED_NODE_TICKET_DELIVERY.BROWSER]: 3,
  [CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK]: null,
  [CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND]: null,
} as const satisfies Readonly<Record<ControlledNodeTicketDelivery, number | null>>;

/**
 * Alphabet for the install code that appears in the pasted command.
 *
 * Crockford-style: no `I`, `L`, `O` or `U`, so the code survives being read off
 * a phone screen, dictated over a call, or copied out of a screenshot by hand.
 * Uppercase only, for the same reason.
 */
export const CONTROLLED_NODE_INSTALL_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 12 characters over a 32-symbol alphabet: 60 bits, far past guessing. */
export const CONTROLLED_NODE_INSTALL_CODE_LENGTH = 12;

const INSTALL_CODE_RE = new RegExp(
  `^[${CONTROLLED_NODE_INSTALL_CODE_ALPHABET}]{${CONTROLLED_NODE_INSTALL_CODE_LENGTH}}$`,
);

/** Exact-shape check. Callers must reject before any database lookup. */
export function isControlledNodeInstallCode(value: unknown): value is string {
  return typeof value === 'string' && INSTALL_CODE_RE.test(value);
}

/**
 * Where an install code's script is served: the pasted one-line command fetches
 * `<server>/i/<code>`, and so does a daemon installing the node on its own
 * computer. Short because it is typed and dictated.
 */
export const CONTROLLED_NODE_INSTALL_COMMAND_PATH = '/i';

/**
 * Normalize a hand-typed code.
 *
 * Accepts lowercase and the visually ambiguous characters the alphabet omits,
 * so someone who typed `l` for `1` or `O` for `0` is not told their code is
 * wrong. Returns null when the result is still not a valid code.
 */
export function normalizeControlledNodeInstallCode(value: string): string | null {
  const folded = value
    .trim()
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/[O]/g, '0')
    .replace(/[U]/g, 'V');
  return isControlledNodeInstallCode(folded) ? folded : null;
}

export function isControlledNodeTicketDelivery(
  value: unknown,
): value is ControlledNodeTicketDelivery {
  return typeof value === 'string'
    && (CONTROLLED_NODE_TICKET_DELIVERY_VALUES as readonly string[]).includes(value);
}

/**
 * Ticket lifetime for a delivery mode, defaulting to the short browser window.
 *
 * Validates rather than indexing blindly. The argument is typed, but this value
 * originates in a request body, so a caller that skipped validation would
 * otherwise index the map with an unknown key and get `undefined` — which would
 * flow into `now + undefined` and produce a NaN expiry. Failing to the short
 * window keeps every unrecognized input on the conservative side.
 */
export function controlledNodeTicketTtlMs(delivery?: ControlledNodeTicketDelivery): number | null {
  return isControlledNodeTicketDelivery(delivery)
    ? CONTROLLED_NODE_TICKET_TTL_MS[delivery]
    : CONTROLLED_NODE_TICKET_TTL_MS[CONTROLLED_NODE_TICKET_DELIVERY.BROWSER];
}

export const CONTROLLED_NODE_ENROLL_AUDIT_ACTION = {
  TICKET_REVOKE: 'enroll.v2.ticket.revoke',
} as const;

/** Mount-relative and full API paths for listing active stable remote-link bindings (metadata only). */
export const CONTROLLED_NODE_REMOTE_LINKS_SUBPATH = '/v2/tickets/remote-links';
export const CONTROLLED_NODE_REMOTE_LINKS_PATH = '/api/enroll/v2/tickets/remote-links';

export const CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS = {
  UNGROUPED: 'ungrouped',
  ACTIVE: 'active',
  DELETED: 'deleted',
  UNAUTHORIZED: 'unauthorized',
} as const;

export const CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_PENDING = 'controlled_node_target_group_rollout_pending';

export type ControlledNodeRemoteLinkTeamStatus =
  (typeof CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS)[keyof typeof CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS];

export interface ControlledNodeRemoteLinkMetadata {
  ticketId: string;
  os: string;
  arch: string;
  abiProfile: string;
  withRemoteDesktop?: boolean;
  hostServerId: string | null;
  targetTeamId: string | null;
  teamName: string | null;
  teamStatus: ControlledNodeRemoteLinkTeamStatus;
  createdAt: number;
}

/**
 * Download budget for a delivery mode, validated for the same reason as the
 * TTL. `null` is the explicit no-count-limit contract for a remote link.
 */
export function controlledNodeTicketMaxConsumes(
  delivery?: ControlledNodeTicketDelivery,
): number | null {
  return isControlledNodeTicketDelivery(delivery)
    ? CONTROLLED_NODE_TICKET_MAX_CONSUMES[delivery]
    : CONTROLLED_NODE_TICKET_MAX_CONSUMES[CONTROLLED_NODE_TICKET_DELIVERY.BROWSER];
}
