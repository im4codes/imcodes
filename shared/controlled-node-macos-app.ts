import macosNodeAppConfig from './controlled-node-macos-app.json' with { type: 'json' };

export const CONTROLLED_NODE_MACOS_APP_NAME = macosNodeAppConfig.macosAppName;
export const CONTROLLED_NODE_MACOS_BUNDLE_ID = macosNodeAppConfig.bundleIdentifier;
export const CONTROLLED_NODE_MACOS_BUNDLE_NAME = macosNodeAppConfig.bundleName;
export const CONTROLLED_NODE_MACOS_DISPLAY_NAME = macosNodeAppConfig.displayName;
export const CONTROLLED_NODE_MACOS_EXECUTABLE_NAME = macosNodeAppConfig.executableName;
export const CONTROLLED_NODE_MACOS_LEGACY_BARE_EXECUTABLES = macosNodeAppConfig.legacyBareExecutableNames;
export const CONTROLLED_NODE_MACOS_SUPPORT_DIR = macosNodeAppConfig.supportDir;
export const CONTROLLED_NODE_MACOS_APP_PATH =
  `${CONTROLLED_NODE_MACOS_SUPPORT_DIR}/${CONTROLLED_NODE_MACOS_APP_NAME}` as const;
export const CONTROLLED_NODE_MACOS_APP_EXECUTABLE_PATH =
  `${CONTROLLED_NODE_MACOS_APP_PATH}/Contents/MacOS/${CONTROLLED_NODE_MACOS_EXECUTABLE_NAME}` as const;
export const CONTROLLED_NODE_MACOS_APP_ARCHIVE_FILENAME = macosNodeAppConfig.appArchiveFilename;
export const CONTROLLED_NODE_MACOS_APP_MANIFEST_FILENAME = macosNodeAppConfig.appManifestFilename;
export const CONTROLLED_NODE_MACOS_MINIMUM_SYSTEM_VERSION = macosNodeAppConfig.minimumSystemVersion;

/** Resolve the executable path inside `<supportDir>/IM.codes Node.app`. */
export function macosControlledNodeAppExecutablePath(
  supportDir = CONTROLLED_NODE_MACOS_SUPPORT_DIR,
): string {
  const base = supportDir.replace(/\/+$/, '');
  return `${base}/${CONTROLLED_NODE_MACOS_APP_NAME}/Contents/MacOS/${CONTROLLED_NODE_MACOS_EXECUTABLE_NAME}`;
}

function escapeXml(value: string): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Render the canonical Info.plist for `IM.codes Node.app`. */
export function renderMacosControlledNodeAppInfoPlist(
  version: string,
  minimumSystemVersion = CONTROLLED_NODE_MACOS_MINIMUM_SYSTEM_VERSION,
): string {
  const cleanVersion = String(version ?? '').trim();
  if (!/^[0-9][0-9A-Za-z.\-+]*$/u.test(cleanVersion)) {
    throw new Error('IM.codes Node.app Info.plist requires a valid version string');
  }
  const cleanMinOs = String(minimumSystemVersion ?? '').trim();
  if (!/^\d+(?:\.\d+)*$/u.test(cleanMinOs)) {
    throw new Error('IM.codes Node.app Info.plist requires a numeric minimum system version');
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${escapeXml(CONTROLLED_NODE_MACOS_BUNDLE_ID)}</string>
  <key>CFBundleName</key>
  <string>${escapeXml(CONTROLLED_NODE_MACOS_BUNDLE_NAME)}</string>
  <key>CFBundleDisplayName</key>
  <string>${escapeXml(CONTROLLED_NODE_MACOS_DISPLAY_NAME)}</string>
  <key>CFBundleExecutable</key>
  <string>${escapeXml(CONTROLLED_NODE_MACOS_EXECUTABLE_NAME)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(cleanVersion)}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(cleanVersion)}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${escapeXml(cleanMinOs)}</string>
</dict>
</plist>
`;
}
