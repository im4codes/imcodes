// Assemble the signed aiDesk.to application bundle.
//
// Why a bundle at all: macOS grants Screen Recording and Accessibility to a
// *responsible application*, and a helper started by a root daemon is
// otherwise attributed to whatever launched it. Putting every helper inside
// one signed app whose main executable execs into them makes that responsible
// application this app -- so the person authorises once, not once per helper,
// and the grant survives daemon upgrades because the daemon is not in here.
//
// The daemon is deliberately absent. It replaces its own executable on every
// self-upgrade, and rewriting a file inside a signed bundle breaks the seal:
// the app would fail verification and the permissions granted to it could go
// with it. Upgrades of this bundle replace the whole directory instead.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AIDESK_ICONSET_ENTRIES } from './aidesk-icon.mjs';
import {
  assertUniversalBinaryCompat,
  compareMacosVersions,
  loadUpstreamLock,
} from './build-macos-legacy-open-computer-use.mjs';
import { readMacosRemoteDesktopCodeIdentity } from './macos-remote-desktop-build.mjs';
import { appendCodesignKeychainArgs, runCodesignWithTimestampRetry } from './macos-release-signing.mjs';
import product from '../shared/aidesk-product.json' with { type: 'json' };
import fsDelegate from '../shared/macos-fs-delegate.json' with { type: 'json' };
import agentBuild from '../native/macos-remote-desktop/aidesk-agent-build.json' with { type: 'json' };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Must match `MACOS_AIDESK_APP_NAME` / `MACOS_AIDESK_BUNDLE_ID` in src/node/macos-computer-use.ts. */
export const AIDESK_APP_NAME = product.macosAppName;
export const AIDESK_BUNDLE_ID = product.macosBundleId;
export const AIDESK_MAIN_EXECUTABLE = 'aidesk-agent';
export const AIDESK_COMPUTER_USE_EXECUTABLE = 'OpenComputerUse';
export const AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE = 'OpenComputerUseLegacy';
export const AIDESK_LOCAL_UI_EXECUTABLE = product.localUiExecutableName;

/**
 * Where the bundle's helpers live.
 *
 * `Contents/Helpers`, not `Contents/MacOS`, because that is the path
 * `ExecAiDeskProductHelper` builds and no other. Putting them beside the main
 * executable produces a bundle that signs, notarizes and installs perfectly
 * and then answers every dispatch with `aidesk_product_helper_exec_failed`.
 */
export const AIDESK_HELPERS_DIR = 'Helpers';

/**
 * Where the licence of the bundled third-party helper is kept.
 *
 * Open Computer Use is MIT, which permits everything done here -- copying,
 * modifying, redistributing, re-signing under our own certificate -- on one
 * condition: its copyright and permission notice travel with every copy. The
 * upstream .app carries no licence file of its own, so shipping only the
 * executable would drop the notice entirely. This puts it back, inside the
 * bundle that contains the binary rather than in a document somewhere else.
 */
export const AIDESK_THIRD_PARTY_LICENSE = 'LICENSE-open-computer-use.txt';

/** Architectures the shipped app must run on, as one Universal 2 binary. */
export const AIDESK_ARCHITECTURES = Object.freeze(['arm64', 'x86_64']);

function sh(file, args, options = {}) {
  return execFileSync(file, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...options });
}

/**
 * The Info.plist for the bundle.
 *
 * This bundle also runs background commands and helper launchers. Start as an
 * agent so LaunchServices never briefly adds a Dock icon for each one. The
 * user-facing role explicitly switches to Regular in aidesk_agent_main.mm,
 * preserving its Dock entry. `LSMinimumSystemVersion`
 * matches the remote-desktop components' declared floor so one bundle cannot
 * claim support the helpers inside it lack.
 */
export function buildAideskInfoPlist(input) {
  const { version, minimumSystemVersion } = input;
  if (!/^[0-9][0-9A-Za-z.\-+]*$/u.test(String(version ?? ''))) {
    throw new Error('aiDesk Info.plist requires a version string');
  }
  if (!/^\d+(\.\d+)*$/u.test(String(minimumSystemVersion ?? ''))) {
    throw new Error('aiDesk Info.plist requires a numeric minimum system version');
  }
  const entries = [
    ['CFBundleIdentifier', AIDESK_BUNDLE_ID],
    ['CFBundleName', 'aiDesk.to'],
    ['CFBundleDisplayName', product.displayName],
    ['CFBundleExecutable', AIDESK_MAIN_EXECUTABLE],
    ['CFBundleIconFile', AIDESK_ICON_FILE],
    ['CFBundlePackageType', 'APPL'],
    ['LSUIElement', true],
    ['CFBundleShortVersionString', String(version)],
    ['CFBundleVersion', String(version)],
    ['LSMinimumSystemVersion', String(minimumSystemVersion)],
    // What the node may ask this app to do for it (see shared/macos-fs-delegate.ts): a node that finds neither key keeps reading with
    // its own identity, so an app without them is simply an older app.
    [fsDelegate.infoPlistVersionKey, fsDelegate.protocolVersion, 'integer'],
    [fsDelegate.infoPlistOpsKey, fsDelegate.appOps.join(' ')],
    // The node reads this before it asks the app to show the panel: an older app (no marker) is not asked, so it can never be
    // told to open a panel through a node that would open it again.
    [product.panelHostPlistKey, true],
    // The panel is on the loopback over plain http; allow exactly that, without loosening transport security for anything else.
    ['NSAppTransportSecurity', { NSAllowsLocalNetworking: true }],
  ];
  // Strings by default; an explicit type ('integer') for typed scalars, true for booleans, an object for a nested dictionary.
  const plistValue = (value, type = 'string') => value === true
    ? '<true/>'
    : typeof value === 'object'
      ? `<dict>${Object.entries(value).map(([k, v]) => `<key>${k}</key>${plistValue(v)}`).join('')}</dict>`
      : `<${type}>${value}</${type}>`;
  const body = entries
    .map(([key, value, type]) => `  <key>${key}</key>\n  ${plistValue(value, type)}`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
</dict>
</plist>
`;
}

/**
 * The order helpers and the bundle must be signed in.
 *
 * Inside out, always. A signature covers everything nested beneath it, so
 * signing the bundle before a helper inside it leaves a seal describing a file
 * that has since changed -- `codesign --verify --deep` then rejects the app,
 * and the failure appears at notarization or on a user's machine rather than
 * here.
 */
export function aideskSigningOrder(bundlePath) {
  return Object.freeze([
    join(bundlePath, 'Contents', AIDESK_HELPERS_DIR, AIDESK_COMPUTER_USE_EXECUTABLE),
    ...(existsSync(join(bundlePath, 'Contents', AIDESK_HELPERS_DIR, AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE))
      ? [join(bundlePath, 'Contents', AIDESK_HELPERS_DIR, AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE)] : []),
    ...(existsSync(join(bundlePath, 'Contents', AIDESK_HELPERS_DIR, AIDESK_LOCAL_UI_EXECUTABLE))
      ? [join(bundlePath, 'Contents', AIDESK_HELPERS_DIR, AIDESK_LOCAL_UI_EXECUTABLE)] : []),
    join(bundlePath, 'Contents', 'MacOS', AIDESK_MAIN_EXECUTABLE),
    bundlePath,
  ]);
}

/**
 * Copy the bundled helper's licence in beside it.
 *
 * Read from the pinned package rather than transcribed here, so the notice is
 * always the one that belongs to the exact version being shipped.
 */
/**
 * The canonical IM.codes brand mark, shipped in Resources for the on-screen
 * remote-desktop indicator. The same source PNG generates the Windows
 * indicator's bitmaps, so both platforms show one mark.
 */
export const AIDESK_BRAND_LOGO = 'imcodes-brand-logo.png';

export function copyAideskBrandLogo(bundlePath) {
  const source = join(root, 'web', 'public', AIDESK_BRAND_LOGO);
  if (!existsSync(source)) {
    throw new Error(`brand logo not found at ${source}`);
  }
  const out = join(bundlePath, 'Contents', 'Resources', AIDESK_BRAND_LOGO);
  mkdirSync(dirname(out), { recursive: true });
  cpSync(source, out);
  return out;
}

/** The file name (no extension) of the application icon in Contents/Resources, and the Info.plist's CFBundleIconFile value. */
export const AIDESK_ICON_FILE = 'AppIcon';
export { AIDESK_ICONSET_ENTRIES };

/**
 * The application icon (.icns) from the official IM.codes logo: scripts/aidesk-icon.mjs renders the iconset (one source for every
 * platform's icons), the system's iconutil packs it. Without it the bundle has no icon at all: the Dock, Cmd-Tab and Finder show the
 * generic application icon, and the panel window would look like nobody's.
 */
export function buildAideskIcns(outPath) {
  const work = mkdtempSync(join(tmpdir(), 'imcodes-aidesk-icon-'));
  try {
    const iconset = join(work, `${AIDESK_ICON_FILE}.iconset`);
    execFileSync(process.execPath, [join(root, 'scripts', 'aidesk-icon.mjs'), 'iconset', iconset], { stdio: ['ignore', 'inherit', 'inherit'] });
    mkdirSync(dirname(outPath), { recursive: true });
    sh('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', outPath]);
    return outPath;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function copyComputerUseLicense(outPath) {
  const source = join(root, 'node_modules', 'open-computer-use', 'LICENSE');
  if (!existsSync(source)) {
    throw new Error(
      `open-computer-use LICENSE not found at ${source}; its MIT notice must ship with the binary`,
    );
  }
  mkdirSync(dirname(outPath), { recursive: true });
  cpSync(source, outPath);
}

/**
 * The macOS release the bundle -- its Info.plist and its dispatcher -- must
 * run on: the lowest floor among its bundled helpers (macOS 12.0 when carrying
 * the legacy OpenComputerUse helper, even while RD components keep 12.3).
 */
export async function resolveAideskMinimumSystemVersion(requested) {
  if (requested !== undefined) {
    if (!/^\d+(\.\d+)*$/u.test(String(requested ?? ''))) {
      throw new Error('aiDesk requires a numeric minimum system version');
    }
    return String(requested);
  }
  const rdFloor = (await readMacosRemoteDesktopCodeIdentity()).minimumMacosVersion;
  const legacyFloor = loadUpstreamLock().minMacosVersion;
  const version = compareMacosVersions(legacyFloor, rdFloor) < 0 ? legacyFloor : rdFloor;
  if (!/^\d+(\.\d+)*$/u.test(String(version ?? ''))) {
    throw new Error('aiDesk requires a numeric minimum system version');
  }
  return String(version);
}

/**
 * The minimum OS a Mach-O slice announces, read back from its load commands:
 * a flag on the command line is not evidence the binary carries it.
 */
export function machoMinimumSystemVersion(path) {
  const match = /^\s*minos\s+(\S+)\s*$/mu.exec(sh('/usr/bin/otool', ['-l', path]));
  return match ? match[1] : null;
}

/** The agent's translation units and frameworks: written once, in aidesk-agent-build.json, so no second compile command can miss one. */
export const AIDESK_AGENT_SOURCES = Object.freeze([...agentBuild.sources]);
export const AIDESK_AGENT_FRAMEWORKS = Object.freeze([...agentBuild.frameworks]);
export const AIDESK_AGENT_WEAK_FRAMEWORKS = Object.freeze([...(agentBuild.weakFrameworks ?? [])]);

/**
 * The `clang++` arguments that build the agent. The release build and the tests that compile the agent themselves both use this, so a
 * source added to the agent (a new .mm/.cc in aidesk-agent-build.json) is in every build at once.
 */
export function aideskAgentCompileArgs({ arch, minimumSystemVersion, outPath, optimization = '-O2', extraFlags = [] }) {
  const source = join(root, 'native', 'macos-remote-desktop');
  return [
    '-std=c++20',
    '-fobjc-arc',
    optimization,
    '-arch', arch,
    // Without it clang targets the build machine's SDK: the agent announced
    // macOS 15 while Info.plist said 12.3, so LaunchServices refused to start
    // it on every older Mac (kLSIncompatibleSystemVersionErr) and remote
    // desktop could never become ready there.
    `-mmacosx-version-min=${minimumSystemVersion}`,
    ...extraFlags,
    `-I${source}`,
    ...AIDESK_AGENT_SOURCES.map((file) => join(source, file)),
    // Signature checks on helpers launched from the node's component store need Security.
    ...AIDESK_AGENT_FRAMEWORKS.flatMap((framework) => ['-framework', framework]),
    // Weak-link optional newer frameworks (e.g. ScreenCaptureKit) so macOS 12.0–12.2 launches cleanly.
    ...AIDESK_AGENT_WEAK_FRAMEWORKS.flatMap((framework) => ['-weak_framework', framework]),
    '-o', outPath,
  ];
}

/** Compile the agent for one architecture. */
function compileAgentSlice(arch, outPath, minimumSystemVersion) {
  sh('clang++', aideskAgentCompileArgs({
    arch,
    minimumSystemVersion,
    outPath,
    // Anything newer than the floor has to sit behind an availability check.
    extraFlags: ['-Werror=unguarded-availability-new'],
  }));
  const announced = machoMinimumSystemVersion(outPath);
  if (announced !== minimumSystemVersion) {
    throw new Error(
      `aidesk-agent ${arch} announces minos ${announced}, expected ${minimumSystemVersion}`,
    );
  }
}

/** Build the Universal 2 `aidesk-agent`. */
export function buildAideskAgent(outPath, minimumSystemVersion) {
  if (!/^\d+(\.\d+)*$/u.test(String(minimumSystemVersion ?? ''))) {
    throw new Error('aidesk-agent requires a numeric minimum system version');
  }
  const work = mkdtempSync(join(tmpdir(), 'imcodes-aidesk-agent-'));
  try {
    const slices = AIDESK_ARCHITECTURES.map((arch) => {
      const slicePath = join(work, `aidesk-agent-${arch}`);
      compileAgentSlice(arch, slicePath, minimumSystemVersion);
      return slicePath;
    });
    mkdirSync(dirname(outPath), { recursive: true });
    sh('lipo', ['-create', ...slices, '-output', outPath]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Take the Open Computer Use executable out of the upstream app.
 *
 * Only the executable is carried over. Bringing the whole upstream bundle
 * would nest a second application -- with its own identifier and its own
 * permission grants -- inside ours, which is the thing this design exists to
 * stop.
 */
export function extractComputerUseExecutable(archivePath, outPath) {
  if (!existsSync(archivePath)) throw new Error(`computer-use archive not found: ${archivePath}`);
  const work = mkdtempSync(join(tmpdir(), 'imcodes-aidesk-ocu-'));
  try {
    sh('/usr/bin/ditto', ['-x', '-k', archivePath, work]);
    const roots = readdirSync(work).filter((entry) => entry.endsWith('.app'));
    if (roots.length !== 1) {
      throw new Error(`expected exactly one .app in ${archivePath}, found ${roots.length}`);
    }
    const executable = join(work, roots[0], 'Contents', 'MacOS', AIDESK_COMPUTER_USE_EXECUTABLE);
    if (!existsSync(executable)) {
      throw new Error(`${roots[0]} has no Contents/MacOS/${AIDESK_COMPUTER_USE_EXECUTABLE}`);
    }
    mkdirSync(dirname(outPath), { recursive: true });
    cpSync(executable, outPath);
    sh('/bin/chmod', ['755', outPath]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Sign every nested executable and then the bundle.
 *
 * Ad-hoc when no release identity is present, so a developer can build and run
 * the app locally; Developer ID under the hardened runtime in CI, which is
 * what notarization requires.
 */
export function signAideskApp(bundlePath, options = {}) {
  const identity = options.identity ?? process.env.IMCODES_MACOS_SIGNING_IDENTITY?.trim() ?? '';
  const entitlements = join(root, 'native', 'macos-node', 'imcodes-node.entitlements');
  for (const target of aideskSigningOrder(bundlePath)) {
    const args = ['--force'];
    if (identity) {
      if (!/^[A-F0-9]{40}$/iu.test(identity)) {
        throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
      }
      args.push('--timestamp', '--options', 'runtime', '--entitlements', entitlements, '--sign', identity);
      runCodesignWithTimestampRetry(
        '/usr/bin/codesign',
        appendCodesignKeychainArgs([...args, target], process.env.IMCODES_MACOS_KEYCHAIN_PATH),
      );
    } else {
      args.push('--sign', '-');
      sh('/usr/bin/codesign', [...args, target]);
    }
  }
  // `--deep` because the point of the order above is that the nested
  // signatures still describe what is there; verifying only the outer seal
  // would not notice if they did not.
  sh('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundlePath]);
}

/**
 * The disk image the download button hands out.
 *
 * A .dmg rather than a .pkg: both can carry a notarization ticket, but a
 * package runs an installer wizard and a disk image is the drag-to-Applications
 * gesture every Mac user already knows. And rather than the bare executable,
 * because Apple documents that a standalone binary cannot be stapled -- this
 * can, so a first launch needs no network.
 *
 * The symlink is what makes the window a drag target instead of a puzzle.
 */
/**
 * Publish the bundle as the helper sidecar the daemon already downloads.
 *
 * This is what turns the bundle from a build artifact into the thing that
 * actually holds the permissions. The daemon fetches this archive, extracts it
 * into its runtime root, and launches `Contents/MacOS/aidesk-agent` from it --
 * so from then on macOS attributes Screen Recording and Accessibility to
 * `to.aidesk.app` rather than to the upstream Open Computer Use bundle signed
 * by someone else entirely.
 *
 * Written over the same path the upstream archive used, because every consumer
 * -- the artifact catalogue, the upgrade download, the runtime's archive
 * validator -- already accepts either bundle by name.
 */
export function publishAideskHelperSidecar(input) {
  const { appPath, sidecarPath } = input;
  if (!existsSync(appPath)) throw new Error(`app bundle not found: ${appPath}`);
  mkdirSync(dirname(sidecarPath), { recursive: true });
  rmSync(sidecarPath, { force: true });
  // `--keepParent` so the archive root is the bundle itself, which is what the
  // runtime's entry validator requires.
  sh('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, sidecarPath]);
  return sidecarPath;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function buildAideskDmg(input, { runCommand = sh, sleep = sleepSync } = {}) {
  const { appPath, outPath, volumeName = product.displayName } = input;
  if (!existsSync(appPath)) throw new Error(`app bundle not found: ${appPath}`);
  const staging = mkdtempSync(join(tmpdir(), 'imcodes-aidesk-dmg-'));
  try {
    cpSync(appPath, join(staging, AIDESK_APP_NAME), { recursive: true, verbatimSymlinks: true });
    runCommand('/bin/ln', ['-s', '/Applications', join(staging, 'Applications')]);
    rmSync(outPath, { force: true });
    mkdirSync(dirname(outPath), { recursive: true });
    // UDZO is a UDIF image, which is the format `stapler` accepts; a raw or
    // sparse image would notarize and then refuse the ticket.
    const args = [
      'create',
      '-volname', volumeName,
      '-srcfolder', staging,
      '-ov',
      '-format', 'UDZO',
      outPath,
    ];
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        // Capture stderr so hdiutil's failure reason is available to the retry check.
        runCommand('/usr/bin/hdiutil', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        break;
      } catch (error) {
        const diagnostics = [error?.message, error?.stderr, error?.stdout].join('\n');
        if (attempt === maxAttempts || !/(?:^| - )Resource busy[ \t]*$/imu.test(diagnostics)) {
          throw error;
        }
        rmSync(outPath, { force: true });
        sleep(2000 * attempt);
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return outPath;
}

/**
 * Sign the disk image itself.
 *
 * Signing the image as well as the app it carries means a tampered download is
 * rejected before anything is mounted, rather than at the moment the app is
 * launched.
 */
export function signAideskDmg(dmgPath, options = {}) {
  const identity = options.identity ?? process.env.IMCODES_MACOS_SIGNING_IDENTITY?.trim() ?? '';
  if (!identity) {
    sh('/usr/bin/codesign', ['--force', '--sign', '-', dmgPath]);
    return;
  }
  if (!/^[A-F0-9]{40}$/iu.test(identity)) {
    throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
  }
  runCodesignWithTimestampRetry(
    '/usr/bin/codesign',
    appendCodesignKeychainArgs(['--force', '--timestamp', '--sign', identity, dmgPath], process.env.IMCODES_MACOS_KEYCHAIN_PATH),
  );
  sh('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', dmgPath]);
}

export async function buildAideskApp(input) {
  const { outDir, computerUseArchive, version } = input;
  const minimumSystemVersion = await resolveAideskMinimumSystemVersion(input.minimumSystemVersion);
  const bundlePath = join(outDir, AIDESK_APP_NAME);
  rmSync(bundlePath, { recursive: true, force: true });
  const macos = join(bundlePath, 'Contents', 'MacOS');
  const helpers = join(bundlePath, 'Contents', AIDESK_HELPERS_DIR);
  mkdirSync(macos, { recursive: true });
  mkdirSync(helpers, { recursive: true });
  writeFileSync(
    join(bundlePath, 'Contents', 'Info.plist'),
    buildAideskInfoPlist({ version, minimumSystemVersion }),
  );
  buildAideskAgent(join(macos, AIDESK_MAIN_EXECUTABLE), minimumSystemVersion);
  // Into Helpers, which is where the dispatcher looks.
  extractComputerUseExecutable(computerUseArchive, join(helpers, AIDESK_COMPUTER_USE_EXECUTABLE));
  const stagedLegacyBinary = join(
    root,
    'dist-node-exe',
    'computer-use-helper',
    'darwin-universal',
    AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE,
  );
  const legacyBinary = input.legacyComputerUseBinary
    ?? process.env.IMCODES_MACOS_LEGACY_OCU_BINARY?.trim()
    ?? (existsSync(stagedLegacyBinary) ? stagedLegacyBinary : '');
  const requireLegacy = process.env.IMCODES_REQUIRE_MACOS_LEGACY_OCU === '1'
    || process.env.IMCODES_REQUIRE_MACOS_LEGACY_OCU === 'true';
  if (legacyBinary) {
    assertUniversalBinaryCompat({ binaryPath: legacyBinary, maxMinos: '12.0' });
    const legacyOut = join(helpers, AIDESK_COMPUTER_USE_LEGACY_EXECUTABLE);
    cpSync(legacyBinary, legacyOut);
    sh('/bin/chmod', ['755', legacyOut]);
  } else if (requireLegacy) {
    throw new Error('IMCODES_MACOS_LEGACY_OCU_BINARY is required when IMCODES_REQUIRE_MACOS_LEGACY_OCU=1');
  }
  const localUiExecutable = input.localUiExecutable
    ?? process.env.AIDESK_LOCAL_UI_EXECUTABLE?.trim();
  if (localUiExecutable) {
    if (!existsSync(localUiExecutable)) throw new Error(`aiDesk local UI not found: ${localUiExecutable}`);
    cpSync(localUiExecutable, join(helpers, AIDESK_LOCAL_UI_EXECUTABLE));
  }
  copyComputerUseLicense(join(bundlePath, 'Contents', 'Resources', AIDESK_THIRD_PARTY_LICENSE));
  copyAideskBrandLogo(bundlePath);
  buildAideskIcns(join(bundlePath, 'Contents', 'Resources', `${AIDESK_ICON_FILE}.icns`));
  signAideskApp(bundlePath);
  return bundlePath;
}

if (process.argv[1] && process.argv[1].endsWith('build-aidesk-app.mjs')) {
  const known = new Set(['dmg', 'sidecar']);
  const mode = known.has(process.argv[2]) ? process.argv[2] : 'app';
  const args = process.argv.slice(mode === 'app' ? 2 : 3);
  const outDir = args[0] ?? join(root, 'dist-node-exe');
  const version = process.env.IMCODES_BUILD_VERSION ?? '0.0.0';
  if (mode === 'sidecar') {
    // Run after the app is stapled, so the archived copy carries its ticket.
    const written = publishAideskHelperSidecar({
      appPath: join(outDir, AIDESK_APP_NAME),
      sidecarPath: join(outDir, 'computer-use-helper', 'darwin-universal', 'open-computer-use.app.zip'),
    });
    process.stdout.write(`${written}\n`);
  } else if (mode === 'dmg') {
    // Built from the app as it stands, which by this point carries its own
    // stapled ticket -- so the app keeps verifying offline after being dragged
    // out of the image.
    const appPath = join(outDir, AIDESK_APP_NAME);
    const dmgPath = join(outDir, `aiDesk.to-${version}.dmg`);
    buildAideskDmg({ appPath, outPath: dmgPath });
    signAideskDmg(dmgPath);
    process.stdout.write(`${dmgPath}\n`);
  } else {
    const archive = args[1]
      ?? join(root, 'dist-node-exe', 'computer-use-helper', 'darwin-universal', 'open-computer-use.app.zip');
    const built = await buildAideskApp({ outDir, computerUseArchive: archive, version });
    process.stdout.write(`${built}\n`);
  }
}
