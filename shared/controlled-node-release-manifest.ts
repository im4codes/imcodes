import abiProfiles from './controlled-node-abi-profiles.json' with { type: 'json' };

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

export const CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME = 'release-artifacts-manifest.json';
export const CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION = 1;

export function controlledNodeReleaseArtifactEntryKey(input: {
  asset: string;
  os?: string;
  arch?: string;
  abiProfile?: string;
}): string {
  if (input.asset === CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST) {
    return input.os && input.arch ? `${input.asset}:${input.os}:${input.arch}` : input.asset;
  }
  const os = input.os ?? 'any';
  const arch = input.arch ?? 'any';
  const profile = input.abiProfile;
  return profile === undefined || profile === abiProfiles.MODERN.id
    ? `${input.asset}:${os}:${arch}`
    : `${input.asset}:${os}:${arch}:${profile}`;
}
