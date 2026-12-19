import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  extractArchiveToDir,
  parseDaemonRuntimeTarget,
} from './daemon-runtime-artifacts.mjs';
import {
  NODE_EXE_MANIFEST_SUFFIX,
  normalizeNodeExeBuildVersion,
  sha256File,
} from './node-exe-artifacts.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');

let cachedCompatModule;
export async function loadDesktopCompatibilityModule() {
  if (cachedCompatModule) return cachedCompatModule;
  const distPath = join(REPO_ROOT, 'dist', 'shared', 'desktop-installer-compatibility.js');
  if (existsSync(distPath)) {
    cachedCompatModule = await import(pathToFileURL(distPath).href);
    return cachedCompatModule;
  }
  // When running under tsx/vitest, importing .ts directly succeeds.
  try {
    cachedCompatModule = await import('../shared/desktop-installer-compatibility.js');
    return cachedCompatModule;
  } catch (err) {
    throw new Error(
      `Desktop compatibility module not built at ${distPath}. Run "npm run build" first (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

let cachedStateDirName;
export async function loadImcodesStateDirName() {
  if (cachedStateDirName) return cachedStateDirName;
  const distPath = join(REPO_ROOT, 'dist', 'src', 'util', 'imcodes-state-dir.js');
  if (existsSync(distPath)) {
    const mod = await import(pathToFileURL(distPath).href);
    cachedStateDirName = mod.IMCODES_STATE_DIR_NAME;
    return cachedStateDirName;
  }
  const mod = await import('../src/util/imcodes-state-dir.js');
  cachedStateDirName = mod.IMCODES_STATE_DIR_NAME;
  return cachedStateDirName;
}

let cachedPublisherModule;
export async function loadWindowsArtifactPublisherModule() {
  if (cachedPublisherModule) return cachedPublisherModule;
  const distPath = join(REPO_ROOT, 'dist', 'shared', 'windows-artifact-publisher.js');
  if (existsSync(distPath)) {
    cachedPublisherModule = await import(pathToFileURL(distPath).href);
    return cachedPublisherModule;
  }
  try {
    cachedPublisherModule = await import('../shared/windows-artifact-publisher.js');
    return cachedPublisherModule;
  } catch (err) {
    throw new Error(
      `Windows artifact publisher module not built at ${distPath}. Run "npm run build" first (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

export function resolveDesktopInstallerVersion(explicitVersion) {
  if (explicitVersion && String(explicitVersion).trim()) {
    return normalizeNodeExeBuildVersion(String(explicitVersion).trim());
  }
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  return normalizeNodeExeBuildVersion(String(pkg.version ?? '0.1.2'));
}

export function toDebianVersion(version) {
  // Debian versions must start with a digit and allow [A-Za-z0-9.+~-]
  const cleaned = String(version).replace(/[^A-Za-z0-9.+~-]/gu, '-');
  return /^[0-9]/u.test(cleaned) ? cleaned : `0.0.0-${cleaned}`;
}

export async function writeDesktopInstallerManifest(artifactPath, details) {
  const absArtifact = resolve(artifactPath);
  const sha256 = await sha256File(absArtifact);
  const { authenticodeSignerSha256, authenticodeSignerIdentity, ...restDetails } = details ?? {};
  const normalizedSignerSha256 =
    authenticodeSignerSha256 === undefined
      ? undefined
      : String(authenticodeSignerSha256).trim().toLowerCase();
  if (normalizedSignerSha256 !== undefined && !/^[a-f0-9]{64}$/.test(normalizedSignerSha256)) {
    throw new Error(`Invalid installer authenticodeSignerSha256: ${authenticodeSignerSha256}`);
  }
  if (authenticodeSignerIdentity !== undefined) {
    const publisherMod = await loadWindowsArtifactPublisherModule();
    if (authenticodeSignerIdentity !== publisherMod.AZURE_ARTIFACT_SIGNING_PUBLISHER_ID) {
      throw new Error(`Invalid installer authenticodeSignerIdentity: ${authenticodeSignerIdentity}`);
    }
  }
  if (restDetails.platform === 'win32' && restDetails.format === 'exe' && restDetails.signed === true && !normalizedSignerSha256) {
    throw new Error('Signed Windows installer manifest requires verified authenticodeSignerSha256');
  }
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ...restDetails,
    artifact: {
      filename: absArtifact.split(/[/\\]/u).pop(),
      size: readFileSync(absArtifact).length,
      sha256,
      ...(normalizedSignerSha256 ? { authenticodeSignerSha256: normalizedSignerSha256 } : {}),
      ...(authenticodeSignerIdentity ? { authenticodeSignerIdentity } : {}),
    },
  };
  const manifestPath = `${absArtifact}.manifest.json`;
  const tmpPath = `${manifestPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, manifestPath);
  return { manifestPath, manifest };
}

const VALID_STAGED_NODE_ABIS = new Set(['modern', 'linux-glibc217', 'edge']);

export function resolveStagedNodeAbiProfile({ nodeExePath, explicitAbi } = {}) {
  if (explicitAbi !== undefined && String(explicitAbi).trim() !== '') {
    const trimmed = String(explicitAbi).trim();
    if (!VALID_STAGED_NODE_ABIS.has(trimmed)) {
      throw new Error(`Invalid --node-abi profile: ${trimmed}`);
    }
    return trimmed;
  }
  if (!nodeExePath) return 'modern';
  const absExe = resolve(nodeExePath);
  const manifestPath = `${absExe}${NODE_EXE_MANIFEST_SUFFIX}`;
  if (existsSync(manifestPath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      throw new Error(
        `Failed to parse controlled-node manifest ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const rawProfile = parsed?.artifact?.abiProfile;
    if (rawProfile === undefined) return 'modern';
    if (typeof rawProfile === 'string' && VALID_STAGED_NODE_ABIS.has(rawProfile)) {
      return rawProfile;
    }
    throw new Error(`Unsupported abiProfile in ${manifestPath}: ${String(rawProfile)}`);
  }
  const fileName = basename(absExe);
  if (fileName === 'imcodes-node-linux-glibc217') return 'linux-glibc217';
  if (
    fileName === 'imcodes-edge'
    || fileName.startsWith('imcodes-edge-')
    || fileName.startsWith('imcodes-edge.')
  ) {
    return 'edge';
  }
  return 'modern';
}

export function writeControlledNodeStagingMetadata({
  stagingDir,
  hasDefault,
  defaultAbi,
  hasEdge,
  hasEdgeApp = false,
}) {
  mkdirSync(stagingDir, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    hasDefault: Boolean(hasDefault),
    defaultAbi: hasDefault ? defaultAbi : null,
    hasEdge: Boolean(hasEdge),
    hasEdgeApp: Boolean(hasEdgeApp),
  };
  writeFileSync(join(stagingDir, 'staged-node.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (hasDefault && defaultAbi) {
    writeFileSync(join(stagingDir, 'imcodes-node.abi'), `${defaultAbi}\n`, 'utf8');
  }
  return manifest;
}

/**
 * Copy or unpack a Phase 1 `daemon-runtime` directory/archive into `destReleaseDir`.
 * Refuses symlinks inside staged release trees to match Phase 1 bundle invariants.
 */
export function stageDaemonRuntimePayload({
  runtimeDir,
  runtimeArchive,
  target,
  destReleaseDir,
}) {
  const targetInfo = parseDaemonRuntimeTarget(target);
  const outDir = resolve(destReleaseDir);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  if (runtimeDir) {
    const absRuntime = resolve(runtimeDir);
    const currentSubdir = join(absRuntime, 'current');
    const sourceDir = existsSync(join(currentSubdir, targetInfo.nodeRelativePath))
      ? currentSubdir
      : absRuntime;
    if (!existsSync(join(sourceDir, targetInfo.nodeRelativePath))) {
      throw new Error(`daemon-runtime missing ${targetInfo.nodeRelativePath} in ${sourceDir}`);
    }
    cpSync(sourceDir, outDir, { recursive: true, dereference: false });
  } else if (runtimeArchive) {
    const absArchive = resolve(runtimeArchive);
    extractArchiveToDir(absArchive, targetInfo.archiveFormat, outDir);
    if (!existsSync(join(outDir, targetInfo.nodeRelativePath))) {
      throw new Error(
        `daemon-runtime archive missing ${targetInfo.nodeRelativePath} in ${outDir} (extracted from ${absArchive})`,
      );
    }
  } else {
    throw new Error('Either --runtime-dir or --runtime-archive is required');
  }

  if (targetInfo.os !== 'win32') {
    const nodeBin = join(outDir, targetInfo.nodeRelativePath);
    if (existsSync(nodeBin)) chmodSync(nodeBin, 0o755);
  }
  return outDir;
}

export function renderLinuxControlledNodeSystemdUnit(stateRoot = '/var/lib/imcodes-node') {
  return `[Unit]
Description=IM.codes controlled node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${stateRoot}/imcodes-node
NotifyAccess=all
WatchdogSec=180
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

export function renderLinuxUserDaemonSystemdTemplate(
  runtimeRoot = '/opt/imcodes/daemon-runtime',
) {
  const nodeBin = `${runtimeRoot}/current/bin/node`;
  const entry = `${runtimeRoot}/current/package/dist/src/index.js`;
  return `[Unit]
Description=IM.codes Coding Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${entry} start --foreground
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

export function renderLinuxAideskDesktopFile(execPath = '/var/lib/imcodes-node/imcodes-node') {
  return `[Desktop Entry]
Type=Application
Version=1.0
Name=aiDesk.to by IM.codes
Comment=aiDesk.to by IM.codes
Exec="${execPath}" --open-local-panel
Icon=aidesk
Terminal=false
Categories=Network;RemoteAccess;
StartupNotify=true
StartupWMClass=aidesk-local-ui
X-IMCodes-Managed=true
`;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderMacosControlledNodeLaunchDaemonPlist(
  label = 'cc.imcodes.node',
  executablePath = '/Library/Application Support/imcodes-node/imcodes-node',
  args = [],
) {
  const argLines = [executablePath, ...args].map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argLines}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>/var/log/imcodes-node.err.log</string>
  <key>StandardOutPath</key>
  <string>/var/log/imcodes-node.out.log</string>
</dict>
</plist>
`;
}

export function renderMacosControlledNodeWatchdogLaunchDaemonPlist(
  label = 'cc.imcodes.node.watchdog',
  executablePath = '/Library/Application Support/imcodes-node/imcodes-node',
) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(executablePath)}</string>
    <string>--health-watchdog</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardErrorPath</key>
  <string>/var/log/imcodes-node-watchdog.err.log</string>
  <key>StandardOutPath</key>
  <string>/var/log/imcodes-node-watchdog.out.log</string>
</dict>
</plist>
`;
}

/**
 * Shared POSIX Phase A probe / install / rollback shell script used identically by:
 * - Linux `.deb` preinst/postinst
 * - Linux offline self-extracting `.sh`
 * - macOS `.pkg` preinstall/postinstall
 *
 * When full `package/dist/src/node/desktop-installer-probe.js` is bundled inside the
 * staged release, it calls our TypeScript probe+planner directly for exact parity; otherwise
 * it applies the exact same 5-scenario POSIX decision rules natively.
 */
export function renderPosixPhaseARunnerScript({
  platform,
  version,
  cliWrapperContent,
  minVersion = '',
}) {
  const isDarwin = platform === 'darwin';
  const defaultStateRoot = isDarwin
    ? '/Library/Application Support/imcodes-node'
    : '/var/lib/imcodes-node';
  const defaultRuntimeRoot = isDarwin
    ? '/Library/Application Support/imcodes/daemon-runtime'
    : '/opt/imcodes/daemon-runtime';
  const defaultCliPath = '/usr/local/bin/imcodes';
  const defaultDesktopPath = isDarwin
    ? '/Applications/aiDesk.to by IM.codes.app'
    : '/usr/share/applications/aidesk.desktop';

  const wrapperB64 = Buffer.from(cliWrapperContent, 'utf8').toString('base64');

  return `#!/bin/sh
set -eu

PHASE="postinstall"
ISOLATED_ROOT="\${IMCODES_ISOLATED_ROOT:-}"
TARGET_HOME="\${IMCODES_INSTALLER_HOME:-}"
MIN_VERSION="\${IMCODES_MIN_RUNTIME_VERSION:-${minVersion}}"
FORCE_TAKEOVER=0
CONFIRM_FDA_SWITCH=0
APPLY_SERVICES=1
APPLY_SERVICES_EXPLICIT=0
ALLOW_SYSTEM_ROOT=0
DRY_RUN=0
ROLLBACK_DIR=""
SNAPSHOT_DIR=""
STAGE_ARCHIVE=""
PROBE_RUNTIME_DIR=""
STAGED_NODE_DIR=""
STAGED_DEFAULT_NODE=""
NODE_ALREADY_UNPACKED=1
INSTALLER_VERSION=${JSON.stringify(version)}
PLATFORM=${JSON.stringify(platform)}
WRAPPER_B64=${JSON.stringify(wrapperB64)}
REAL_CALLER_HOME="\${HOME:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --phase) PHASE="$2"; shift 2 ;;
    --isolated-root) ISOLATED_ROOT="$2"; shift 2 ;;
    --home) TARGET_HOME="$2"; shift 2 ;;
    --min-version) MIN_VERSION="$2"; shift 2 ;;
    --snapshot-dir) SNAPSHOT_DIR="$2"; shift 2 ;;
    --rollback)
      PHASE="rollback"
      case "\${2:-}" in
        ""|-*) ROLLBACK_DIR=""; shift ;;
        *) ROLLBACK_DIR="$2"; shift 2 ;;
      esac
      ;;
    --stage-archive) STAGE_ARCHIVE="$2"; shift 2 ;;
    --probe-runtime-dir) PROBE_RUNTIME_DIR="$2"; shift 2 ;;
    --staged-node-dir) STAGED_NODE_DIR="$2"; shift 2 ;;
    --staged-default-node) STAGED_DEFAULT_NODE="$2"; shift 2 ;;
    --node-preserve-in-place) NODE_ALREADY_UNPACKED=0; shift ;;
    --force-takeover) FORCE_TAKEOVER=1; shift ;;
    --confirm-fda-switch) CONFIRM_FDA_SWITCH=1; shift ;;
    --no-service-control) APPLY_SERVICES=0; shift ;;
    --apply-services) APPLY_SERVICES=1; APPLY_SERVICES_EXPLICIT=1; shift ;;
    --allow-system-root) ALLOW_SYSTEM_ROOT=1; shift ;;
    --check|--dry-run) DRY_RUN=1; APPLY_SERVICES=0; shift ;;
    --version) printf '%s\\n' "$INSTALLER_VERSION"; exit 0 ;;
    *) shift ;;
  esac
done

escape_xml_text() {
  printf '%s' "$1" | sed -e 's/&/\\&amp;/g' -e 's/</\\&lt;/g' -e 's/>/\\&gt;/g' -e 's/"/\\&quot;/g' -e "s/'/\\&apos;/g"
}

normalize_lexical_posix() {
  raw="$1"
  case "$raw" in
    /*) abs=1 ;;
    *) raw="$(pwd -P)/$raw"; abs=1 ;;
  esac
  old_ifs="$IFS"
  IFS="/"
  set -- $raw
  IFS="$old_ifs"
  out=""
  for seg in "$@"; do
    case "$seg" in
      ""|".") continue ;;
      "..")
        case "$out" in
          "") ;;
          */*) out="\${out%/*}" ;;
          *) out="" ;;
        esac
        ;;
      *) out="$out/$seg" ;;
    esac
  done
  [ -n "$out" ] && printf '%s\\n' "$out" || printf '/\\n'
}

canonicalize_posix_path() {
  orig_p="$1"
  [ -n "$orig_p" ] || { echo "Refusing empty path during canonicalization" >&2; return 2; }
  case "$orig_p" in
    /*) queue="$orig_p" ;;
    *) queue="$(pwd -P)/$orig_p" ;;
  esac
  hops=0
  built=""
  while [ -n "$queue" ]; do
    case "$queue" in
      /*)
        queue="\${queue#/}"
        continue
        ;;
      */*)
        seg="\${queue%%/*}"
        queue="\${queue#*/}"
        ;;
      *)
        seg="$queue"
        queue=""
        ;;
    esac
    case "$seg" in
      ""|".") continue ;;
    esac
    if [ -n "$built" ] && [ -d "$built" ] && [ ! -x "$built" ]; then
      echo "Refusing unsearchable directory during canonicalization: $built" >&2
      return 2
    fi
    if [ "$seg" = ".." ]; then
      case "$built" in
        "") ;;
        */*) built="\${built%/*}" ;;
        *) built="" ;;
      esac
      continue
    fi
    cand="$built/$seg"
    if [ -L "$cand" ]; then
      hops=$((hops + 1))
      if [ "$hops" -gt 32 ]; then
        echo "Refusing symlink loop resolving path: $orig_p" >&2
        return 2
      fi
      lt="$(readlink "$cand" 2>/dev/null || true)"
      [ -n "$lt" ] || { echo "Refusing unresolvable symlink target: $cand" >&2; return 2; }
      case "$lt" in
        /*) built="" ;;
      esac
      if [ -n "$queue" ]; then
        queue="$lt/$queue"
      else
        queue="$lt"
      fi
      continue
    fi
    built="$cand"
  done
  [ -n "$built" ] && printf '%s\\n' "$built" || printf '/\\n'
}

is_same_or_child_path() {
  cand="$1"
  parent="$2"
  [ -n "$parent" ] || return 1
  [ "$cand" = "$parent" ] && return 0
  case "$parent" in
    /) case "$cand" in /*) return 0 ;; *) return 1 ;; esac ;;
    *) case "$cand" in "$parent"/*) return 0 ;; *) return 1 ;; esac ;;
  esac
}

resolve_real_user_home() {
  if [ "$PLATFORM" = "darwin" ] && [ "$(id -u)" -eq 0 ]; then
    cu="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
    if [ -n "$cu" ] && [ "$cu" != "root" ] && [ "$cu" != "loginwindow" ]; then
      dscl_home="$(dscl . -read "/Users/$cu" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
      if [ -n "$dscl_home" ] && [ -d "$dscl_home" ]; then
        printf '%s\\n' "$dscl_home"
        return 0
      fi
    fi
  elif [ "$(id -u)" -eq 0 ]; then
    for cand_u in "\${SUDO_USER:-}" "\${DOAS_USER:-}"; do
      if [ -n "$cand_u" ] && [ "$cand_u" != "root" ]; then
        cand_home="$(getent passwd "$cand_u" 2>/dev/null | cut -d: -f6 || true)"
        if [ -n "$cand_home" ] && [ -d "$cand_home" ]; then
          printf '%s\\n' "$cand_home"
          return 0
        fi
      fi
    done
    if [ -n "\${PKEXEC_UID:-}" ] && [ "\${PKEXEC_UID}" != "0" ]; then
      pk_home="$(getent passwd "$PKEXEC_UID" 2>/dev/null | cut -d: -f6 || true)"
      if [ -n "$pk_home" ] && [ -d "$pk_home" ]; then
        printf '%s\\n' "$pk_home"
        return 0
      fi
    fi
  fi
  printf '%s\\n' "\${REAL_CALLER_HOME:-/tmp}"
}

REAL_HOME_BASE="$(resolve_real_user_home)"

if [ -n "$ISOLATED_ROOT" ]; then
  if [ "$ALLOW_SYSTEM_ROOT" -eq 1 ]; then
    echo "Refusing --allow-system-root when --isolated-root is active" >&2
    exit 2
  fi
  if [ "$APPLY_SERVICES_EXPLICIT" -eq 0 ]; then
    APPLY_SERVICES=0
  fi
  if [ -z "$TARGET_HOME" ]; then
    TARGET_HOME="$ISOLATED_ROOT/home"
  fi
  EFF_HOME="$TARGET_HOME"
elif [ -n "$TARGET_HOME" ]; then
  EFF_HOME="$TARGET_HOME"
else
  EFF_HOME="$REAL_HOME_BASE"
fi

canonicalize_entry_posix_path() {
  raw="$1"
  [ -n "$raw" ] || { echo "Refusing empty path during canonicalization" >&2; return 2; }
  while [ "$raw" != "/" ]; do
    case "$raw" in
      */) raw="\${raw%/}" ;;
      *) break ;;
    esac
  done
  [ -n "$raw" ] || raw="/"
  if [ "$raw" = "/" ]; then
    printf '/\\n'
    return 0
  fi
  base="$(basename -- "$raw")"
  if [ "$base" = "." ] || [ "$base" = ".." ]; then
    canonicalize_posix_path "$1"
    return $?
  fi
  raw_dir="$(dirname -- "$raw")"
  parent_canon="$(canonicalize_posix_path "$raw_dir")" || return $?
  if [ "$parent_canon" = "/" ]; then
    printf '/%s\\n' "$base"
  else
    printf '%s/%s\\n' "$parent_canon" "$base"
  fi
}

assert_safe_isolated_target() {
  raw_target="$1"
  mode="\${2:-container}"
  if [ "$mode" = "entry" ]; then
    canon_target="$(canonicalize_entry_posix_path "$raw_target")" || exit 2
  else
    canon_target="$(canonicalize_posix_path "$raw_target")" || exit 2
  fi
  for bad in \
    "/var/lib/imcodes-node" \
    "/opt/imcodes" \
    "/Library/Application Support/imcodes-node" \
    "/Library/Application Support/imcodes" \
    "/etc/systemd/system" \
    "/Library/LaunchDaemons" \
    "/Applications/aiDesk.to by IM.codes.app" \
    "/usr/local/bin/imcodes"
  do
    if is_same_or_child_path "$canon_target" "$bad"; then
      echo "Refusing unsafe isolated target inside system directory: $raw_target ($canon_target)" >&2
      exit 2
    fi
  done
  if [ -n "$REAL_HOME_BASE" ]; then
    canon_real_home="$(canonicalize_posix_path "$REAL_HOME_BASE")" || exit 2
    if [ "$canon_target" = "$canon_real_home" ]; then
      echo "Refusing unsafe isolated target equal to real home: $raw_target" >&2
      exit 2
    fi
    for bad_sub in ".imcodes" ".config/systemd" ".local/share/applications" "Library/LaunchAgents"; do
      if is_same_or_child_path "$canon_target" "$canon_real_home/$bad_sub"; then
        echo "Refusing unsafe isolated target inside real home subdir: $raw_target ($canon_target)" >&2
        exit 2
      fi
    done
  fi
  if [ -n "$ISOLATED_ROOT" ]; then
    canon_iso="$(canonicalize_posix_path "$ISOLATED_ROOT")" || exit 2
    canon_eff="$(canonicalize_posix_path "\${EFF_HOME:-$ISOLATED_ROOT/home}")" || exit 2
    if ! is_same_or_child_path "$canon_target" "$canon_iso" && ! is_same_or_child_path "$canon_target" "$canon_eff"; then
      echo "Refusing isolated target escaping isolated root ($canon_iso) and isolated home ($canon_eff): $raw_target ($canon_target)" >&2
      exit 2
    fi
  fi
}

assert_within_base() {
  raw_target="$1"
  raw_base="$2"
  mode="\${3:-container}"
  if [ "$mode" = "entry" ]; then
    canon_target="$(canonicalize_entry_posix_path "$raw_target")" || exit 2
  else
    canon_target="$(canonicalize_posix_path "$raw_target")" || exit 2
  fi
  canon_base="$(canonicalize_posix_path "$raw_base")" || exit 2
  if ! is_same_or_child_path "$canon_target" "$canon_base"; then
    echo "Refusing target escaping expected base ($canon_base): $raw_target ($canon_target)" >&2
    exit 2
  fi
}

if [ -n "$ISOLATED_ROOT" ]; then
  assert_safe_isolated_target "$ISOLATED_ROOT"
  assert_safe_isolated_target "$EFF_HOME"
  NODE_ROOT="$ISOLATED_ROOT/controlled-node"
  RUNTIME_ROOT="$ISOLATED_ROOT/daemon-runtime"
  CLI_PATH="$ISOLATED_ROOT/bin/imcodes"
  if [ "$PLATFORM" = "darwin" ]; then
    NODE_SERVICE_PATH="$NODE_ROOT/cc.imcodes.node.plist"
    NODE_WATCHDOG_SERVICE_PATH="$NODE_ROOT/cc.imcodes.node.watchdog.plist"
    DESKTOP_PATH="$ISOLATED_ROOT/Applications/aiDesk.to by IM.codes.app"
  else
    NODE_SERVICE_PATH="$NODE_ROOT/imcodes-node.service"
    NODE_WATCHDOG_SERVICE_PATH=""
    DESKTOP_PATH="$EFF_HOME/.local/share/applications/aidesk.desktop"
  fi
  if [ -z "$SNAPSHOT_DIR" ]; then
    SNAPSHOT_DIR="$ISOLATED_ROOT/rollback-snapshot"
  fi
else
  NODE_ROOT=${JSON.stringify(defaultStateRoot)}
  RUNTIME_ROOT=${JSON.stringify(defaultRuntimeRoot)}
  CLI_PATH=${JSON.stringify(defaultCliPath)}
  DESKTOP_PATH=${JSON.stringify(defaultDesktopPath)}
  if [ "$PLATFORM" = "darwin" ]; then
    NODE_SERVICE_PATH="/Library/LaunchDaemons/cc.imcodes.node.plist"
    NODE_WATCHDOG_SERVICE_PATH="/Library/LaunchDaemons/cc.imcodes.node.watchdog.plist"
  else
    NODE_SERVICE_PATH="/etc/systemd/system/imcodes-node.service"
    NODE_WATCHDOG_SERVICE_PATH=""
  fi
  if [ -z "$SNAPSHOT_DIR" ]; then
    SNAPSHOT_DIR="$NODE_ROOT/installer-rollback-$INSTALLER_VERSION"
  fi
fi

if [ -z "$STAGED_NODE_DIR" ]; then
  if [ -n "$ISOLATED_ROOT" ]; then
    if [ -d "$ISOLATED_ROOT/controlled-node-staging" ]; then
      STAGED_NODE_DIR="$ISOLATED_ROOT/controlled-node-staging"
    fi
  elif [ "$PLATFORM" = "darwin" ]; then
    STAGED_NODE_DIR="/Library/Application Support/imcodes/controlled-node-staging"
  else
    STAGED_NODE_DIR="/usr/share/imcodes/controlled-node-staging"
  fi
fi

USER_STATE_DIR="$EFF_HOME/.imcodes"
if [ "$PLATFORM" = "darwin" ]; then
  AUTOSTART_PATH="$EFF_HOME/Library/LaunchAgents/imcodes.daemon.plist"
  USER_WANTS_LINK=""
else
  AUTOSTART_PATH="$EFF_HOME/.config/systemd/user/imcodes.service"
  USER_WANTS_LINK="$EFF_HOME/.config/systemd/user/default.target.wants/imcodes.service"
fi
RELEASE_DIR="$RUNTIME_ROOT/releases/$INSTALLER_VERSION"
CURRENT_LINK="$RUNTIME_ROOT/current"

if [ -n "$ISOLATED_ROOT" ]; then
  for check_p in "$NODE_ROOT" "$RUNTIME_ROOT" "$SNAPSHOT_DIR" "$RELEASE_DIR"; do
    [ -n "$check_p" ] && assert_safe_isolated_target "$check_p" container && assert_within_base "$check_p" "$ISOLATED_ROOT" container
  done
  for check_e in "$CLI_PATH" "$NODE_SERVICE_PATH" "$NODE_WATCHDOG_SERVICE_PATH" "$CURRENT_LINK"; do
    [ -n "$check_e" ] && assert_safe_isolated_target "$check_e" entry && assert_within_base "$check_e" "$ISOLATED_ROOT" entry
  done
  assert_safe_isolated_target "$USER_STATE_DIR" container && assert_within_base "$USER_STATE_DIR" "$EFF_HOME" container
  assert_safe_isolated_target "$AUTOSTART_PATH" entry && assert_within_base "$AUTOSTART_PATH" "$EFF_HOME" entry
  [ -n "$USER_WANTS_LINK" ] && assert_safe_isolated_target "$USER_WANTS_LINK" entry && assert_within_base "$USER_WANTS_LINK" "$EFF_HOME" entry
  if [ "$PLATFORM" = "darwin" ]; then
    assert_safe_isolated_target "$DESKTOP_PATH" entry && assert_within_base "$DESKTOP_PATH" "$ISOLATED_ROOT" entry
  else
    assert_safe_isolated_target "$DESKTOP_PATH" entry && assert_within_base "$DESKTOP_PATH" "$EFF_HOME" entry
  fi
  [ -n "$ROLLBACK_DIR" ] && assert_safe_isolated_target "$ROLLBACK_DIR" container && assert_within_base "$ROLLBACK_DIR" "$ISOLATED_ROOT" container
fi

can_control_posix_services() {
  if [ "$PLATFORM" = "linux" ]; then
    [ -z "$ISOLATED_ROOT" ] || [ -n "\${IMCODES_SYSTEMCTL_BIN:-}" ]
    return $?
  elif [ "$PLATFORM" = "darwin" ]; then
    [ -z "$ISOLATED_ROOT" ] || [ -n "\${IMCODES_LAUNCHCTL_BIN:-}" ]
    return $?
  fi
  return 1
}

run_systemctl_sys() {
  sys_bin="\${IMCODES_SYSTEMCTL_BIN:-}"
  if [ -n "$ISOLATED_ROOT" ] && [ -z "$sys_bin" ]; then
    return 1
  fi
  [ -n "$sys_bin" ] || sys_bin="systemctl"
  command -v "$sys_bin" >/dev/null 2>&1 || return 1
  "$sys_bin" "$@"
}

resolve_target_unix_user() {
  cur_uid="$(id -u 2>/dev/null || echo 0)"
  if [ "$cur_uid" -eq 0 ]; then
    for cand_u in "\${SUDO_USER:-}" "\${DOAS_USER:-}"; do
      if [ -n "$cand_u" ] && [ "$cand_u" != "root" ]; then
        printf '%s\\n' "$cand_u"
        return 0
      fi
    done
    if [ -n "\${PKEXEC_UID:-}" ] && [ "\${PKEXEC_UID}" != "0" ]; then
      pk_user="$(getent passwd "$PKEXEC_UID" 2>/dev/null | cut -d: -f1 || true)"
      if [ -n "$pk_user" ] && [ "$pk_user" != "root" ]; then
        printf '%s\\n' "$pk_user"
        return 0
      fi
    fi
  fi
  if [ -d "$EFF_HOME" ]; then
    owner="$(stat -c '%U' "$EFF_HOME" 2>/dev/null || stat -f '%Su' "$EFF_HOME" 2>/dev/null || true)"
    if [ -n "$owner" ] && [ "$owner" != "root" ] && [ "$owner" != "UNKNOWN" ] && [ "$owner" != "_unknown" ]; then
      printf '%s\\n' "$owner"
      return 0
    fi
  fi
  if [ "$cur_uid" -ne 0 ]; then
    cur_u="$(id -un 2>/dev/null || true)"
    if [ -n "$cur_u" ] && [ "$cur_u" != "root" ]; then
      printf '%s\\n' "$cur_u"
      return 0
    fi
  fi
  if [ "$PLATFORM" = "darwin" ]; then
    cu="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
    if [ -n "$cu" ] && [ "$cu" != "root" ] && [ "$cu" != "loginwindow" ]; then
      printf '%s\\n' "$cu"
      return 0
    fi
  fi
  id -un 2>/dev/null || printf '%s\\n' "\${USER:-root}"
}

resolve_macos_console_gui_uid() {
  [ "$PLATFORM" = "darwin" ] || return 1
  cu="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
  case "$cu" in
    ""|"root"|"loginwindow"|"_mbsetupuser")
      return 1
      ;;
  esac
  c_uid="$(id -u "$cu" 2>/dev/null || true)"
  [ -n "$c_uid" ] && [ "$c_uid" != "0" ] || return 1
  printf '%s\\n' "$c_uid"
}

resolve_target_owner_spec() {
  t_user="$(resolve_target_unix_user)"
  [ -n "$t_user" ] && [ "$t_user" != "root" ] || return 1
  t_gid="$(id -g "$t_user" 2>/dev/null || true)"
  if [ -n "$t_gid" ]; then
    printf '%s:%s\\n' "$t_user" "$t_gid"
  else
    printf '%s\\n' "$t_user"
  fi
}

is_root_owned_path() {
  [ -e "$1" ] || [ -L "$1" ] || return 1
  p_uid="$(stat -c '%u' "$1" 2>/dev/null || stat -f '%u' "$1" 2>/dev/null || echo 1)"
  [ "$p_uid" = "0" ]
}

chown_target_entry() {
  target_e="$1"
  [ "$(id -u)" -eq 0 ] || return 0
  [ -e "$target_e" ] || [ -L "$target_e" ] || return 0
  is_same_or_child_path "$target_e" "$EFF_HOME" || return 0
  [ "$target_e" != "$EFF_HOME" ] || return 0
  owner_spec="$(resolve_target_owner_spec 2>/dev/null || true)"
  [ -n "$owner_spec" ] || return 0
  chown -h "$owner_spec" "$target_e" 2>/dev/null || true
}

mkdir_for_target_user() {
  req_dir="$1"
  [ -n "$req_dir" ] || return 0
  mkdir -p "$req_dir"
  if [ "$(id -u)" -ne 0 ] || [ "$EFF_HOME" = "/root" ] || ! is_same_or_child_path "$req_dir" "$EFF_HOME"; then
    return 0
  fi
  cur_dir="$req_dir"
  while [ -n "$cur_dir" ] && [ "$cur_dir" != "$EFF_HOME" ] && is_same_or_child_path "$cur_dir" "$EFF_HOME"; do
    if is_root_owned_path "$cur_dir"; then
      chown_target_entry "$cur_dir"
    fi
    next_dir="$(dirname -- "$cur_dir")"
    [ "$next_dir" != "$cur_dir" ] || break
    cur_dir="$next_dir"
  done
}

ensure_user_tree_ownership() {
  [ "$(id -u)" -eq 0 ] || return 0
  owner_spec="$(resolve_target_owner_spec 2>/dev/null || true)"
  [ -n "$owner_spec" ] || return 0
  [ "$EFF_HOME" != "/root" ] || return 0
  for base_dir in "$EFF_HOME/.config" "$EFF_HOME/.config/systemd" "$EFF_HOME/.local" "$EFF_HOME/.local/share"; do
    if is_root_owned_path "$base_dir"; then
      chown -h "$owner_spec" "$base_dir" 2>/dev/null || true
    fi
  done
  for owned_tree in "$USER_STATE_DIR" "$EFF_HOME/.config/systemd/user"; do
    [ -d "$owned_tree" ] || continue
    if is_root_owned_path "$owned_tree"; then
      chown -h "$owner_spec" "$owned_tree" 2>/dev/null || true
    fi
    find "$owned_tree" \\( -user 0 -o -group 0 \\) -exec chown -h "$owner_spec" {} + 2>/dev/null || true
  done
}

run_systemctl_user() {
  sys_bin="\${IMCODES_SYSTEMCTL_BIN:-}"
  if [ -n "$ISOLATED_ROOT" ] && [ -z "$sys_bin" ]; then
    return 1
  fi
  [ -n "$sys_bin" ] || sys_bin="systemctl"
  command -v "$sys_bin" >/dev/null 2>&1 || return 1
  t_user="$(resolve_target_unix_user)"
  t_uid="$(id -u "$t_user" 2>/dev/null || id -u)"
  xrd="/run/user/$t_uid"
  if [ "$(id -u)" -eq 0 ] && [ "$t_user" != "root" ]; then
    bus_addr=""
    if [ -S "$xrd/bus" ]; then
      bus_addr="unix:path=$xrd/bus"
    fi
    if command -v runuser >/dev/null 2>&1; then
      if [ -n "$bus_addr" ]; then
        runuser -u "$t_user" -- env HOME="$EFF_HOME" XDG_RUNTIME_DIR="$xrd" DBUS_SESSION_BUS_ADDRESS="$bus_addr" "$sys_bin" --user "$@"
      else
        runuser -u "$t_user" -- sh -c 'unset DBUS_SESSION_BUS_ADDRESS; h="$1"; x="$2"; b="$3"; shift 3; HOME="$h" XDG_RUNTIME_DIR="$x" exec "$b" --user "$@"' sh "$EFF_HOME" "$xrd" "$sys_bin" "$@"
      fi
      return $?
    elif command -v su >/dev/null 2>&1; then
      export IMCODES_SU_HOME="$EFF_HOME" IMCODES_SU_XRD="$xrd" IMCODES_SU_BIN="$sys_bin" IMCODES_SU_BUS="$bus_addr"
      su -s /bin/sh "$t_user" -c 'if [ -n "$IMCODES_SU_BUS" ]; then DBUS_SESSION_BUS_ADDRESS="$IMCODES_SU_BUS"; export DBUS_SESSION_BUS_ADDRESS; else unset DBUS_SESSION_BUS_ADDRESS; fi; HOME="$IMCODES_SU_HOME" XDG_RUNTIME_DIR="$IMCODES_SU_XRD" "$IMCODES_SU_BIN" --user "$@"' sh "$@"
      return $?
    fi
  fi
  HOME="$EFF_HOME" "$sys_bin" --user "$@"
}

run_launchctl() {
  lctl_bin="\${IMCODES_LAUNCHCTL_BIN:-}"
  if [ -n "$ISOLATED_ROOT" ] && [ -z "$lctl_bin" ]; then
    return 1
  fi
  [ -n "$lctl_bin" ] || lctl_bin="launchctl"
  command -v "$lctl_bin" >/dev/null 2>&1 || return 1
  "$lctl_bin" "$@"
}

hash_file_sha256() {
  f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$f" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$f" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$f" | awk '{print $NF}'
  else
    cksum "$f" | awk '{print $1 ":" $2}'
  fi
}

run_as_target_unix_user() {
  if [ "$(id -u)" -ne 0 ]; then
    HOME="$EFF_HOME" "$@"
    return $?
  fi
  t_user="$(resolve_target_unix_user 2>/dev/null || true)"
  if [ "$EFF_HOME" = "/root" ]; then
    if [ -z "$t_user" ] || [ "$t_user" = "root" ]; then
      HOME="$EFF_HOME" "$@"
      return $?
    fi
  fi
  if [ -z "$t_user" ] || [ "$t_user" = "root" ]; then
    echo "WARNING: unable to resolve non-root target user for $EFF_HOME; skipping OpenCode CLI install" >&2
    return 2
  fi
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$t_user" -- env HOME="$EFF_HOME" PATH="$PATH" "$@"
    return $?
  elif command -v su >/dev/null 2>&1; then
    export IMCODES_SU_HOME="$EFF_HOME"
    if [ "$PLATFORM" = "darwin" ]; then
      su "$t_user" -c 'HOME="$IMCODES_SU_HOME" exec "$0" "$@"' "$@"
    else
      su -s /bin/sh "$t_user" -c 'HOME="$IMCODES_SU_HOME" exec "$0" "$@"' "$@"
    fi
    return $?
  fi
  echo "WARNING: neither runuser nor su is available to drop root privileges; skipping OpenCode CLI install" >&2
  return 2
}

check_cli_paths_safe_posix() {
  cli_label="$1"
  shift
  for chk_p in "$@"; do
    if [ -L "$chk_p" ]; then
      if [ "$cli_label" = "OpenCode" ]; then
        echo "WARNING: refusing symlinked OpenCode target path ($chk_p) in $EFF_HOME; skipping OpenCode CLI install (non-blocking)" >&2
      else
        echo "WARNING: refusing symlinked agent CLI target path ($cli_label: $chk_p) in $EFF_HOME; skipping $cli_label install (non-blocking)" >&2
      fi
      return 1
    fi
  done
  if [ -n "$ISOLATED_ROOT" ]; then
    for chk_p in "$@"; do
      if ! ( assert_safe_isolated_target "$chk_p" entry ) >/dev/null 2>&1; then
        echo "WARNING: unsafe $cli_label target path ($chk_p) in isolated mode; skipping $cli_label install (non-blocking)" >&2
        return 1
      fi
    done
  fi
  return 0
}

is_env_truthy_posix() {
  case "\${1:-}" in
    1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

install_default_agent_clis_best_effort() {
  if is_env_truthy_posix "\${IMCODES_SKIP_AGENT_CLIS:-}"; then
    return 0
  fi
  codex_flag=""
  claude_flag=""
  agy_flag=""
  unsafe_any=0
  if is_env_truthy_posix "\${IMCODES_SKIP_CODEX:-}"; then
    codex_flag="--skip-codex"
  elif ! check_cli_paths_safe_posix codex "$EFF_HOME/.codex" "$EFF_HOME/.codex/bin" "$EFF_HOME/.codex/bin/codex"; then
    codex_flag="--skip-codex"
    unsafe_any=1
  elif [ -n "$ISOLATED_ROOT" ] && [ -z "\${IMCODES_DEFAULT_CLIS_INSTALL_HOOK:-}" ] && [ -z "\${IMCODES_NPM_REGISTRY:-}" ] && [ -z "\${IMCODES_CODEX_REGISTRY:-}" ]; then
    codex_flag="--skip-codex"
  fi
  if is_env_truthy_posix "\${IMCODES_SKIP_CLAUDE:-}"; then
    claude_flag="--skip-claude"
  elif ! check_cli_paths_safe_posix claude "$EFF_HOME/.local" "$EFF_HOME/.local/bin" "$EFF_HOME/.local/bin/claude"; then
    claude_flag="--skip-claude"
    unsafe_any=1
  elif [ -n "$ISOLATED_ROOT" ] && [ -z "\${IMCODES_DEFAULT_CLIS_INSTALL_HOOK:-}" ] && [ -z "\${IMCODES_NPM_REGISTRY:-}" ] && [ -z "\${IMCODES_CLAUDE_REGISTRY:-}" ]; then
    claude_flag="--skip-claude"
  fi
  if is_env_truthy_posix "\${IMCODES_SKIP_AGY:-}"; then
    agy_flag="--skip-agy"
  elif ! check_cli_paths_safe_posix agy "$EFF_HOME/.local" "$EFF_HOME/.local/bin" "$EFF_HOME/.local/bin/agy"; then
    agy_flag="--skip-agy"
    unsafe_any=1
  elif [ -n "$ISOLATED_ROOT" ] && [ -z "\${IMCODES_DEFAULT_CLIS_INSTALL_HOOK:-}" ] && [ -z "\${IMCODES_AGY_MANIFEST_BASE_URL:-}" ]; then
    agy_flag="--skip-agy"
  fi

  if [ -n "\${IMCODES_DEFAULT_CLIS_INSTALL_HOOK:-}" ]; then
    if [ "$unsafe_any" -eq 1 ]; then
      return 0
    fi
    if ! run_as_target_unix_user "$IMCODES_DEFAULT_CLIS_INSTALL_HOOK" --home "$EFF_HOME" --skip-opencode $codex_flag $claude_flag $agy_flag; then
      echo "WARNING: default agent CLI install hook failed (non-blocking)" >&2
    fi
  elif [ -n "$codex_flag" ] && [ -n "$claude_flag" ] && [ -n "$agy_flag" ]; then
    return 0
  elif [ -x "$CURRENT_LINK/bin/node" ] && [ -f "$CURRENT_LINK/package/dist/src/node/install-default-agent-clis.js" ]; then
    set -- "$CURRENT_LINK/bin/node" "$CURRENT_LINK/package/dist/src/node/install-default-agent-clis.js" --home "$EFF_HOME" --skip-opencode
    [ -n "$codex_flag" ] && set -- "$@" "$codex_flag"
    [ -n "$claude_flag" ] && set -- "$@" "$claude_flag"
    [ -n "$agy_flag" ] && set -- "$@" "$agy_flag"
    if [ -n "$ISOLATED_ROOT" ]; then
      if [ -n "\${IMCODES_NPM_REGISTRY:-}" ]; then
        set -- "$@" --registry "\${IMCODES_NPM_REGISTRY}"
      fi
      if [ -n "\${IMCODES_AGY_MANIFEST_BASE_URL:-}" ]; then
        set -- "$@" --agy-manifest-base-url "\${IMCODES_AGY_MANIFEST_BASE_URL}"
      fi
      set -- "$@" --no-fallback --isolated-test
    fi
    if ! run_as_target_unix_user "$@"; then
      echo "WARNING: default agent CLI install failed (non-blocking)" >&2
    fi
  fi
  return 0
}

install_opencode_cli_best_effort() {
  if is_env_truthy_posix "\${IMCODES_SKIP_AGENT_CLIS:-}"; then
    return 0
  fi

  oc_flag=""
  if is_env_truthy_posix "\${IMCODES_SKIP_OPENCODE:-}" || ! check_cli_paths_safe_posix OpenCode "$EFF_HOME/.opencode" "$EFF_HOME/.opencode/bin" "$EFF_HOME/.opencode/bin/opencode"; then
    oc_flag="--skip-opencode"
  elif [ -n "$ISOLATED_ROOT" ] && [ -z "\${IMCODES_OPENCODE_INSTALL_HOOK:-}" ] && [ -z "\${IMCODES_OPENCODE_REGISTRY:-}" ] && [ -z "\${IMCODES_NPM_REGISTRY:-}" ]; then
    oc_flag="--skip-opencode"
  fi

  # Concurrent unified path: when no explicit hook is configured and the unified JS installer exists,
  # execute all 4 CLI installers in parallel inside one Node process with per-CLI safety/skip flags.
  if [ -z "\${IMCODES_OPENCODE_INSTALL_HOOK:-}" ] && [ -z "\${IMCODES_DEFAULT_CLIS_INSTALL_HOOK:-}" ] \
    && [ -x "$CURRENT_LINK/bin/node" ] && [ -f "$CURRENT_LINK/package/dist/src/node/install-default-agent-clis.js" ]; then
    codex_flag=""
    claude_flag=""
    agy_flag=""
    if is_env_truthy_posix "\${IMCODES_SKIP_CODEX:-}" || ! check_cli_paths_safe_posix codex "$EFF_HOME/.codex" "$EFF_HOME/.codex/bin" "$EFF_HOME/.codex/bin/codex"; then
      codex_flag="--skip-codex"
    elif [ -n "$ISOLATED_ROOT" ] && [ -z "\${IMCODES_NPM_REGISTRY:-}" ] && [ -z "\${IMCODES_CODEX_REGISTRY:-}" ]; then
      codex_flag="--skip-codex"
    fi
    if is_env_truthy_posix "\${IMCODES_SKIP_CLAUDE:-}" || ! check_cli_paths_safe_posix claude "$EFF_HOME/.local" "$EFF_HOME/.local/bin" "$EFF_HOME/.local/bin/claude"; then
      claude_flag="--skip-claude"
    elif [ -n "$ISOLATED_ROOT" ] && [ -z "\${IMCODES_NPM_REGISTRY:-}" ] && [ -z "\${IMCODES_CLAUDE_REGISTRY:-}" ]; then
      claude_flag="--skip-claude"
    fi
    if is_env_truthy_posix "\${IMCODES_SKIP_AGY:-}" || ! check_cli_paths_safe_posix agy "$EFF_HOME/.local" "$EFF_HOME/.local/bin" "$EFF_HOME/.local/bin/agy"; then
      agy_flag="--skip-agy"
    elif [ -n "$ISOLATED_ROOT" ] && [ -z "\${IMCODES_AGY_MANIFEST_BASE_URL:-}" ]; then
      agy_flag="--skip-agy"
    fi
    if [ -n "$oc_flag" ] && [ -n "$codex_flag" ] && [ -n "$claude_flag" ] && [ -n "$agy_flag" ]; then
      return 0
    fi
    set -- "$CURRENT_LINK/bin/node" "$CURRENT_LINK/package/dist/src/node/install-default-agent-clis.js" --home "$EFF_HOME"
    [ -n "$oc_flag" ] && set -- "$@" "$oc_flag"
    [ -n "$codex_flag" ] && set -- "$@" "$codex_flag"
    [ -n "$claude_flag" ] && set -- "$@" "$claude_flag"
    [ -n "$agy_flag" ] && set -- "$@" "$agy_flag"
    if [ -n "$ISOLATED_ROOT" ]; then
      if [ -n "\${IMCODES_NPM_REGISTRY:-}" ]; then
        set -- "$@" --registry "\${IMCODES_NPM_REGISTRY}"
      fi
      if [ -n "\${IMCODES_AGY_MANIFEST_BASE_URL:-}" ]; then
        set -- "$@" --agy-manifest-base-url "\${IMCODES_AGY_MANIFEST_BASE_URL}"
      fi
      set -- "$@" --no-fallback --isolated-test
    fi
    if ! run_as_target_unix_user "$@"; then
      echo "WARNING: default agent CLI install failed (non-blocking)" >&2
    fi
    return 0
  fi

  # Fallback / explicit hook path: run OpenCode concurrently with default agent CLIs so a slow
  # OpenCode install or hook never blocks Codex/Claude/Agy, then wait before finishing.
  oc_bg_pid=""
  if [ -z "$oc_flag" ]; then
    if [ -n "\${IMCODES_OPENCODE_INSTALL_HOOK:-}" ]; then
      (
        if ! run_as_target_unix_user "$IMCODES_OPENCODE_INSTALL_HOOK" --home "$EFF_HOME"; then
          echo "WARNING: OpenCode CLI install hook failed (non-blocking)" >&2
        fi
      ) &
      oc_bg_pid="$!"
    elif [ -x "$CURRENT_LINK/bin/node" ] && [ -f "$CURRENT_LINK/package/dist/src/node/install-opencode-cli.js" ]; then
      (
        set -- "$CURRENT_LINK/bin/node" "$CURRENT_LINK/package/dist/src/node/install-opencode-cli.js" --home "$EFF_HOME" --strict
        if [ -n "$ISOLATED_ROOT" ]; then
          set -- "$@" --registry "\${IMCODES_OPENCODE_REGISTRY:-\${IMCODES_NPM_REGISTRY:-}}" --no-fallback --isolated-test
        fi
        if ! run_as_target_unix_user "$@"; then
          echo "WARNING: OpenCode CLI install failed (non-blocking)" >&2
        fi
      ) &
      oc_bg_pid="$!"
    fi
  fi
  install_default_agent_clis_best_effort
  if [ -n "$oc_bg_pid" ]; then
    wait "$oc_bg_pid" 2>/dev/null || true
  fi
  return 0
}

refresh_node_staged_receipt() {
  j_path="$NODE_ROOT/install-journal.json"
  n_exe="$NODE_ROOT/imcodes-node"
  node_bin="$CURRENT_LINK/bin/node"
  [ -f "$j_path" ] && [ -f "$n_exe" ] && [ -x "$node_bin" ] || return 0
  IMCODES_JOURNAL_PATH="$j_path" IMCODES_NODE_EXE_PATH="$n_exe" "$node_bin" -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const jPath = process.env.IMCODES_JOURNAL_PATH;
    const nPath = process.env.IMCODES_NODE_EXE_PATH;
    if (!jPath || !nPath) process.exit(0);
    let journal;
    try { journal = JSON.parse(fs.readFileSync(jPath, "utf8")); } catch { process.exit(0); }
    if (!journal || typeof journal !== "object" || !journal.stagedReceipt || typeof journal.stagedReceipt !== "object") process.exit(0);
    const trackedPath = journal.stagedReceipt.path || journal.stagedExePath;
    if (trackedPath && trackedPath !== nPath) process.exit(0);
    const bytes = fs.readFileSync(nPath);
    const st = fs.statSync(nPath);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const curId = journal.stagedReceipt.stagedIdentity || {};
    if (
      journal.stagedReceipt.sha256 === sha256
      && journal.stagedReceipt.size === st.size
      && journal.stagedReceipt.path === nPath
      && curId.dev === st.dev
      && curId.ino === st.ino
      && curId.mtimeMs === st.mtimeMs
      && curId.ctimeMs === st.ctimeMs
    ) process.exit(0);
    const identity = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, dev: st.dev, ino: st.ino };
    journal.stagedExePath = nPath;
    journal.stagedReceipt = { path: nPath, size: st.size, sha256, sourceIdentity: identity, stagedIdentity: identity };
    journal.updatedAt = Math.max(Date.now(), Number(journal.updatedAt || 0));
    const tmp = jPath + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(journal) + "\\n", { mode: 0o600 });
    fs.renameSync(tmp, jPath);
  ' >/dev/null 2>&1 || true
}

is_git_checkout_path() {
  target="$1"
  [ -n "$target" ] || return 1
  real="$(canonicalize_posix_path "$target")" || return 1
  if [ -d "$real" ]; then
    dir="$real"
  else
    dir="$(dirname -- "$real" 2>/dev/null || printf '%s' "$real")"
  fi
  i=0
  while [ "$i" -lt 12 ]; do
    base="$(basename -- "$dir")"
    if [ "$base" = "node_modules" ]; then
      return 1
    fi
    if [ -e "$dir/.git" ]; then
      case "$dir" in
        /opt/homebrew|/usr/local/Homebrew|/home/linuxbrew/.linuxbrew) ;;
        *)
          if [ ! -e "$dir/Library/Homebrew" ] && [ ! -e "$dir/Cellar" ]; then
            return 0
          fi
          ;;
      esac
    fi
    parent="$(dirname -- "$dir")"
    [ "$parent" = "$dir" ] && break
    dir="$parent"
    i=$((i + 1))
  done
  return 1
}

compare_semver() {
  v1="\${1#v}"
  v2="\${2#v}"
  v1="\${v1%%-*}"
  v2="\${v2%%-*}"
  a1="$(printf '%s' "$v1" | cut -d. -f1)"; a2="$(printf '%s' "$v1" | cut -d. -f2)"; a3="$(printf '%s' "$v1" | cut -d. -f3)"
  b1="$(printf '%s' "$v2" | cut -d. -f1)"; b2="$(printf '%s' "$v2" | cut -d. -f2)"; b3="$(printf '%s' "$v2" | cut -d. -f3)"
  a1="\${a1:-0}"; a2="\${a2:-0}"; a3="\${a3:-0}"
  b1="\${b1:-0}"; b2="\${b2:-0}"; b3="\${b3:-0}"
  case "$a1$a2$a3$b1$b2$b3" in *[!0-9]*) return 0 ;; esac
  if [ "$a1" -lt "$b1" ]; then echo -1; return 0; fi
  if [ "$a1" -gt "$b1" ]; then echo 1; return 0; fi
  if [ "$a2" -lt "$b2" ]; then echo -1; return 0; fi
  if [ "$a2" -gt "$b2" ]; then echo 1; return 0; fi
  if [ "$a3" -lt "$b3" ]; then echo -1; return 0; fi
  if [ "$a3" -gt "$b3" ]; then echo 1; return 0; fi
  echo 0
}

find_pkg_version_near() {
  canon_pkg_target="$(canonicalize_posix_path "$1")" || return 1
  d="$(dirname -- "$canon_pkg_target")"
  i=0
  while [ "$i" -lt 6 ]; do
    if [ -f "$d/package.json" ] && grep -q '"name"[[:space:]]*:[[:space:]]*"imcodes"' "$d/package.json" 2>/dev/null; then
      sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$d/package.json" | head -n 1
      return 0
    fi
    parent="$(dirname -- "$d")"
    [ "$parent" = "$d" ] && break
    d="$parent"
    i=$((i + 1))
  done
  return 1
}

read_snap_env_val() {
  env_file="$1"
  env_key="$2"
  [ -f "$env_file" ] || return 0
  grep "^$env_key=" "$env_file" 2>/dev/null | head -n 1 | cut -d= -f2- || true
}

probe_launchd_service_state() {
  lbl="$1"
  L_LOADED=0
  L_ACTIVE=0
  [ -n "$lbl" ] || return 0
  if can_control_posix_services; then
    p_rc=0
    p_out="$(run_launchctl print "$lbl" 2>/dev/null)" || p_rc=$?
    if [ "$p_rc" -eq 0 ]; then
      L_LOADED=1
      if printf '%s\\n' "$p_out" | grep -Eq 'state[[:space:]]*=[[:space:]]*running|pid[[:space:]]*=[[:space:]]*[1-9]'; then
        L_ACTIVE=1
      fi
    fi
  fi
}

capture_services_posix_vars() {
  SNAP_SERVICES_CAPTURED=1
  SNAP_SERVICES_APPLIED="\${SNAP_SERVICES_APPLIED:-0}"
  SNAP_NODE_FILE_EXISTS=0; SNAP_NODE_ENABLED=0; SNAP_NODE_ACTIVE=0
  SNAP_USER_FILE_EXISTS=0; SNAP_USER_ENABLED=0; SNAP_USER_ACTIVE=0
  SNAP_MAC_UID=""
  SNAP_MAC_NODE_FILE_EXISTS=0; SNAP_MAC_NODE_LOADED=0; SNAP_MAC_NODE_ACTIVE=0
  SNAP_MAC_WD_FILE_EXISTS=0; SNAP_MAC_WD_LOADED=0; SNAP_MAC_WD_ACTIVE=0
  SNAP_MAC_DAEMON_FILE_EXISTS=0; SNAP_MAC_DAEMON_LOADED=0; SNAP_MAC_DAEMON_ACTIVE=0
  if [ "$PLATFORM" = "linux" ]; then
    [ -e "$NODE_SERVICE_PATH" ] && SNAP_NODE_FILE_EXISTS=1
    [ -e "$AUTOSTART_PATH" ] && SNAP_USER_FILE_EXISTS=1
    if can_control_posix_services; then
      run_systemctl_sys is-enabled imcodes-node.service >/dev/null 2>&1 && SNAP_NODE_ENABLED=1 || true
      run_systemctl_sys is-active imcodes-node.service >/dev/null 2>&1 && SNAP_NODE_ACTIVE=1 || true
      run_systemctl_user is-enabled imcodes.service >/dev/null 2>&1 && SNAP_USER_ENABLED=1 || true
      run_systemctl_user is-active imcodes.service >/dev/null 2>&1 && SNAP_USER_ACTIVE=1 || true
    fi
  elif [ "$PLATFORM" = "darwin" ]; then
    t_user="$(resolve_target_unix_user)"
    SNAP_MAC_UID="$(id -u "$t_user" 2>/dev/null || id -u)"
    [ -e "$NODE_SERVICE_PATH" ] && SNAP_MAC_NODE_FILE_EXISTS=1
    [ -n "$NODE_WATCHDOG_SERVICE_PATH" ] && [ -e "$NODE_WATCHDOG_SERVICE_PATH" ] && SNAP_MAC_WD_FILE_EXISTS=1
    [ -e "$AUTOSTART_PATH" ] && SNAP_MAC_DAEMON_FILE_EXISTS=1
    probe_launchd_service_state "system/cc.imcodes.node"
    SNAP_MAC_NODE_LOADED="$L_LOADED"; SNAP_MAC_NODE_ACTIVE="$L_ACTIVE"
    probe_launchd_service_state "system/cc.imcodes.node.watchdog"
    SNAP_MAC_WD_LOADED="$L_LOADED"; SNAP_MAC_WD_ACTIVE="$L_ACTIVE"
    if [ -n "$SNAP_MAC_UID" ] && [ "$SNAP_MAC_UID" != "0" ]; then
      probe_launchd_service_state "gui/$SNAP_MAC_UID/imcodes.daemon"
      SNAP_MAC_DAEMON_LOADED="$L_LOADED"; SNAP_MAC_DAEMON_ACTIVE="$L_ACTIVE"
    fi
  fi
}

snapshot_services_posix() {
  svc_manifest="$SNAPSHOT_DIR/services.env"
  [ -f "$svc_manifest" ] && return 0
  if [ "\${SNAP_SERVICES_CAPTURED:-0}" -ne 1 ]; then
    capture_services_posix_vars
  fi
  if [ -n "$ISOLATED_ROOT" ]; then
    assert_safe_isolated_target "$SNAPSHOT_DIR"
  fi
  mkdir -p "$SNAPSHOT_DIR"
  svc_tmp="$svc_manifest.tmp.$$"
  : > "$svc_tmp"
  printf 'SERVICES_APPLIED=%s\\n' "\${SNAP_SERVICES_APPLIED:-0}" >> "$svc_tmp"
  if [ "$PLATFORM" = "linux" ]; then
    printf 'NODE_SVC_FILE_EXISTS=%s\\nNODE_SVC_ENABLED=%s\\nNODE_SVC_ACTIVE=%s\\n' "$SNAP_NODE_FILE_EXISTS" "$SNAP_NODE_ENABLED" "$SNAP_NODE_ACTIVE" >> "$svc_tmp"
    printf 'USER_SVC_FILE_EXISTS=%s\\nUSER_SVC_ENABLED=%s\\nUSER_SVC_ACTIVE=%s\\nUSER_SVC_STOPPED_BY_INSTALLER=%s\\n' "$SNAP_USER_FILE_EXISTS" "$SNAP_USER_ENABLED" "$SNAP_USER_ACTIVE" "\${STOPPED_ACTIVE_DAEMON:-0}" >> "$svc_tmp"
  elif [ "$PLATFORM" = "darwin" ]; then
    printf 'MAC_UID=%s\\n' "$SNAP_MAC_UID" >> "$svc_tmp"
    printf 'MAC_NODE_FILE_EXISTS=%s\\nMAC_NODE_LOADED=%s\\nMAC_NODE_ACTIVE=%s\\n' "$SNAP_MAC_NODE_FILE_EXISTS" "$SNAP_MAC_NODE_LOADED" "$SNAP_MAC_NODE_ACTIVE" >> "$svc_tmp"
    printf 'MAC_WD_FILE_EXISTS=%s\\nMAC_WD_LOADED=%s\\nMAC_WD_ACTIVE=%s\\n' "$SNAP_MAC_WD_FILE_EXISTS" "$SNAP_MAC_WD_LOADED" "$SNAP_MAC_WD_ACTIVE" >> "$svc_tmp"
    printf 'MAC_DAEMON_FILE_EXISTS=%s\\nMAC_DAEMON_LOADED=%s\\nMAC_DAEMON_ACTIVE=%s\\nUSER_SVC_STOPPED_BY_INSTALLER=%s\\n' "$SNAP_MAC_DAEMON_FILE_EXISTS" "$SNAP_MAC_DAEMON_LOADED" "$SNAP_MAC_DAEMON_ACTIVE" "\${STOPPED_ACTIVE_DAEMON:-0}" >> "$svc_tmp"
  fi
  mv -f "$svc_tmp" "$svc_manifest"
}

mark_services_applied_posix() {
  SNAP_SERVICES_APPLIED=1
  svc_manifest="$SNAPSHOT_DIR/services.env"
  [ -f "$svc_manifest" ] || snapshot_services_posix
  svc_tmp="$svc_manifest.tmp.$$"
  grep -v '^SERVICES_APPLIED=' "$svc_manifest" > "$svc_tmp" 2>/dev/null || true
  printf 'SERVICES_APPLIED=1\\n' >> "$svc_tmp"
  mv -f "$svc_tmp" "$svc_manifest"
}

mark_user_svc_stopped_posix() {
  svc_manifest="$SNAPSHOT_DIR/services.env"
  [ -f "$svc_manifest" ] || return 0
  svc_tmp="$svc_manifest.tmp.$$"
  grep -v '^USER_SVC_STOPPED_BY_INSTALLER=' "$svc_manifest" > "$svc_tmp" 2>/dev/null || true
  printf 'USER_SVC_STOPPED_BY_INSTALLER=1\\n' >> "$svc_tmp"
  mv -f "$svc_tmp" "$svc_manifest"
}

snapshot_paths() {
  snapshot_services_posix
  mkdir -p "$SNAPSHOT_DIR/files"
  MANIFEST="$SNAPSHOT_DIR/snapshot.env"
  PRESERVED_MANIFEST="$SNAPSHOT_DIR/preserved.sha256"
  : > "$MANIFEST"
  : > "$PRESERVED_MANIFEST"
  for idx_target in \
    "CLI:$CLI_PATH" \
    "AUTOSTART:$AUTOSTART_PATH" \
    "CURRENT:$CURRENT_LINK" \
    "RELEASE:$RELEASE_DIR" \
    "NODE_BIN:$NODE_ROOT/imcodes-node" \
    "NODE_APP:$NODE_ROOT/IM.codes Node.app" \
    "NODE_RD:$NODE_ROOT/remote-desktop-worker" \
    "NODE_CU:$NODE_ROOT/computer-use-helper" \
    "NODE_SVC:$NODE_SERVICE_PATH" \
    "NODE_WD_SVC:$NODE_WATCHDOG_SERVICE_PATH" \
    "DESKTOP:$DESKTOP_PATH" \
    "USER_WANTS:$USER_WANTS_LINK"
  do
    key="\${idx_target%%:*}"
    p="\${idx_target#*:}"
    [ -n "$p" ] || continue
    if [ -L "$p" ]; then
      sym="$(readlink "$p" 2>/dev/null || true)"
      printf '%s_KIND=symlink\n%s_PATH=%s\n%s_SYM=%s\n' "$key" "$key" "$p" "$key" "$sym" >> "$MANIFEST"
    elif [ -d "$p" ]; then
      rm -rf "$SNAPSHOT_DIR/files/$key"
      cp -Rp "$p" "$SNAPSHOT_DIR/files/$key"
      printf '%s_KIND=dir\n%s_PATH=%s\n' "$key" "$key" "$p" >> "$MANIFEST"
    elif [ -f "$p" ]; then
      cp -p "$p" "$SNAPSHOT_DIR/files/$key"
      printf '%s_KIND=file\n%s_PATH=%s\n' "$key" "$key" "$p" >> "$MANIFEST"
    else
      printf '%s_KIND=absent\n%s_PATH=%s\n' "$key" "$key" "$p" >> "$MANIFEST"
    fi
  done
  for pfile in "$NODE_ROOT/credential.json" "$USER_STATE_DIR/server.json"; do
    if [ -f "$pfile" ]; then
      printf '%s|%s\n' "$(hash_file_sha256 "$pfile")" "$pfile" >> "$PRESERVED_MANIFEST"
    fi
  done
}

restore_snapshot_posix() {
  snap="$1"
  [ -d "$snap" ] || { echo "Snapshot not found: $snap" >&2; exit 1; }
  if [ -n "$ISOLATED_ROOT" ]; then
    assert_safe_isolated_target "$snap"
  fi
  if [ -f "$snap/snapshot.json" ] && [ -x "$RELEASE_DIR/bin/node" ] && [ -f "$RELEASE_DIR/package/dist/src/node/desktop-installer-probe.js" ]; then
    if [ -z "$ISOLATED_ROOT" ]; then
      "$RELEASE_DIR/bin/node" "$RELEASE_DIR/package/dist/src/node/desktop-installer-probe.js" rollback --snapshot "$snap/snapshot.json" --allow-system-root --real-home "$REAL_HOME_BASE"
    else
      "$RELEASE_DIR/bin/node" "$RELEASE_DIR/package/dist/src/node/desktop-installer-probe.js" rollback --snapshot "$snap/snapshot.json" --isolated-root "$ISOLATED_ROOT" --real-home "$REAL_HOME_BASE"
    fi
    return 0
  fi
  MANIFEST="$snap/snapshot.env"
  [ -f "$MANIFEST" ] || { echo "Snapshot manifest missing in $snap" >&2; exit 1; }
  SVC_MANIFEST="$snap/services.env"
  svc_applied="$(read_snap_env_val "$SVC_MANIFEST" "SERVICES_APPLIED")"
  should_rollback_services=0
  if can_control_posix_services && { [ "$APPLY_SERVICES" -eq 1 ] || [ "$svc_applied" = "1" ]; }; then
    should_rollback_services=1
  fi

  # Step 1: Stop/unload services touched by this installer BEFORE deleting/restoring unit files or plists
  if [ "$should_rollback_services" -eq 1 ]; then
    if [ "$PLATFORM" = "linux" ]; then
      if [ "$(id -u)" -eq 0 ] || [ -n "\${IMCODES_SYSTEMCTL_BIN:-}" ]; then
        run_systemctl_sys stop imcodes-node.service >/dev/null 2>&1 || true
        run_systemctl_sys disable imcodes-node.service >/dev/null 2>&1 || true
      fi
      run_systemctl_user stop imcodes.service >/dev/null 2>&1 || true
      run_systemctl_user disable imcodes.service >/dev/null 2>&1 || true
    elif [ "$PLATFORM" = "darwin" ]; then
      if [ "$(id -u)" -eq 0 ] || [ -n "\${IMCODES_LAUNCHCTL_BIN:-}" ]; then
        run_launchctl bootout system/cc.imcodes.node >/dev/null 2>&1 || true
        run_launchctl bootout system/cc.imcodes.node.watchdog >/dev/null 2>&1 || true
        t_uid="$(read_snap_env_val "$SVC_MANIFEST" "MAC_UID")"
        if [ -z "$t_uid" ]; then
          t_user="$(resolve_target_unix_user)"
          t_uid="$(id -u "$t_user" 2>/dev/null || id -u)"
        fi
        if [ -n "$t_uid" ] && [ "$t_uid" != "0" ]; then
          run_launchctl bootout "gui/$t_uid/imcodes.daemon" >/dev/null 2>&1 || true
        fi
      fi
    fi
  fi

  # Step 2: Restore file/symlink/directory/absent snapshot entries
  for key in CLI AUTOSTART CURRENT RELEASE NODE_BIN NODE_APP NODE_RD NODE_CU NODE_SVC NODE_WD_SVC DESKTOP USER_WANTS; do
    kind="$(grep "^$key""_KIND=" "$MANIFEST" | cut -d= -f2- || true)"
    p="$(grep "^$key""_PATH=" "$MANIFEST" | cut -d= -f2- || true)"
    sym="$(grep "^$key""_SYM=" "$MANIFEST" | cut -d= -f2- || true)"
    [ -n "$p" ] || continue
    if [ -n "$ISOLATED_ROOT" ]; then
      if [ "$key" = "RELEASE" ]; then
        assert_safe_isolated_target "$p" container
      else
        assert_safe_isolated_target "$p" entry
      fi
    fi
    case "$kind" in
      absent)
        rm -rf "$p"
        ;;
      symlink)
        mkdir_for_target_user "$(dirname -- "$p")"
        rm -rf "$p"
        ln -s "$sym" "$p"
        chown_target_entry "$p"
        ;;
      dir)
        mkdir_for_target_user "$(dirname -- "$p")"
        rm -rf "$p"
        cp -Rp "$snap/files/$key" "$p"
        chown_target_entry "$p"
        ;;
      file)
        mkdir_for_target_user "$(dirname -- "$p")"
        tmp_r="$p.rollback.tmp.$$"
        cp -p "$snap/files/$key" "$tmp_r"
        mv -f "$tmp_r" "$p"
        chown_target_entry "$p"
        ;;
    esac
  done
  ensure_user_tree_ownership
  if [ -f "$snap/preserved.sha256" ]; then
    while IFS='|' read -r expected_hash preserved_file; do
      [ -n "$preserved_file" ] || continue
      if [ ! -f "$preserved_file" ]; then
        echo "preserved_state_missing_during_rollback: $preserved_file" >&2
        exit 1
      fi
      actual_hash="$(hash_file_sha256 "$preserved_file")"
      if [ "$actual_hash" != "$expected_hash" ]; then
        echo "preserved_state_checksum_mismatch: $preserved_file" >&2
        exit 1
      fi
    done < "$snap/preserved.sha256"
  fi

  # Step 3: Reconcile daemon/node registration, enablement, and running state to captured pre-install snapshot
  refresh_node_staged_receipt
  if [ "$should_rollback_services" -eq 1 ]; then
    if [ "$PLATFORM" = "linux" ]; then
      n_exists="$(read_snap_env_val "$SVC_MANIFEST" "NODE_SVC_FILE_EXISTS")"
      n_en="$(read_snap_env_val "$SVC_MANIFEST" "NODE_SVC_ENABLED")"
      n_act="$(read_snap_env_val "$SVC_MANIFEST" "NODE_SVC_ACTIVE")"
      u_exists="$(read_snap_env_val "$SVC_MANIFEST" "USER_SVC_FILE_EXISTS")"
      u_en="$(read_snap_env_val "$SVC_MANIFEST" "USER_SVC_ENABLED")"
      u_act="$(read_snap_env_val "$SVC_MANIFEST" "USER_SVC_ACTIVE")"
      if [ "$(id -u)" -eq 0 ] || [ -n "\${IMCODES_SYSTEMCTL_BIN:-}" ]; then
        run_systemctl_sys daemon-reload >/dev/null 2>&1 || true
        if [ "$n_exists" = "1" ] && [ -f "$NODE_SERVICE_PATH" ]; then
          if [ "$n_en" = "1" ]; then
            run_systemctl_sys enable imcodes-node.service >/dev/null 2>&1 || true
          else
            run_systemctl_sys disable imcodes-node.service >/dev/null 2>&1 || true
          fi
          if [ "$n_act" = "1" ]; then
            run_systemctl_sys restart imcodes-node.service >/dev/null 2>&1 || run_systemctl_sys start imcodes-node.service >/dev/null 2>&1 || true
          else
            run_systemctl_sys stop imcodes-node.service >/dev/null 2>&1 || true
          fi
        else
          run_systemctl_sys reset-failed imcodes-node.service >/dev/null 2>&1 || true
        fi
      fi
      run_systemctl_user daemon-reload >/dev/null 2>&1 || true
      if [ "$u_exists" = "1" ] && [ -f "$AUTOSTART_PATH" ]; then
        if [ "$u_en" = "1" ]; then
          run_systemctl_user enable imcodes.service >/dev/null 2>&1 || true
        else
          run_systemctl_user disable imcodes.service >/dev/null 2>&1 || true
        fi
        if [ "$u_act" = "1" ]; then
          run_systemctl_user restart imcodes.service >/dev/null 2>&1 || run_systemctl_user start imcodes.service >/dev/null 2>&1 || true
        else
          run_systemctl_user stop imcodes.service >/dev/null 2>&1 || true
        fi
      else
        run_systemctl_user reset-failed imcodes.service >/dev/null 2>&1 || true
      fi
    elif [ "$PLATFORM" = "darwin" ]; then
      if [ "$(id -u)" -eq 0 ] || [ -n "\${IMCODES_LAUNCHCTL_BIN:-}" ]; then
        mn_load="$(read_snap_env_val "$SVC_MANIFEST" "MAC_NODE_LOADED")"
        mn_act="$(read_snap_env_val "$SVC_MANIFEST" "MAC_NODE_ACTIVE")"
        mw_load="$(read_snap_env_val "$SVC_MANIFEST" "MAC_WD_LOADED")"
        mw_act="$(read_snap_env_val "$SVC_MANIFEST" "MAC_WD_ACTIVE")"
        md_load="$(read_snap_env_val "$SVC_MANIFEST" "MAC_DAEMON_LOADED")"
        md_act="$(read_snap_env_val "$SVC_MANIFEST" "MAC_DAEMON_ACTIVE")"
        t_uid="$(read_snap_env_val "$SVC_MANIFEST" "MAC_UID")"
        if [ -z "$t_uid" ]; then
          t_user="$(resolve_target_unix_user)"
          t_uid="$(id -u "$t_user" 2>/dev/null || id -u)"
        fi
        if [ "$mn_load" = "1" ] && [ -f "$NODE_SERVICE_PATH" ]; then
          run_launchctl bootstrap system "$NODE_SERVICE_PATH" >/dev/null 2>&1 || true
          [ "$mn_act" = "1" ] && run_launchctl kickstart -k system/cc.imcodes.node >/dev/null 2>&1 || true
        fi
        if [ "$mw_load" = "1" ] && [ -n "$NODE_WATCHDOG_SERVICE_PATH" ] && [ -f "$NODE_WATCHDOG_SERVICE_PATH" ]; then
          run_launchctl bootstrap system "$NODE_WATCHDOG_SERVICE_PATH" >/dev/null 2>&1 || true
          [ "$mw_act" = "1" ] && run_launchctl kickstart -k system/cc.imcodes.node.watchdog >/dev/null 2>&1 || true
        fi
        if [ "$md_load" = "1" ] && [ -n "$t_uid" ] && [ "$t_uid" != "0" ] && [ -f "$AUTOSTART_PATH" ]; then
          run_launchctl bootstrap "gui/$t_uid" "$AUTOSTART_PATH" >/dev/null 2>&1 || true
          [ "$md_act" = "1" ] && run_launchctl kickstart -k "gui/$t_uid/imcodes.daemon" >/dev/null 2>&1 || true
        fi
      fi
    fi
  fi
}

autostart_points_to_bundled_runtime() {
  [ "$PLATFORM" = "linux" ] || return 1
  [ -f "$AUTOSTART_PATH" ] || return 1
  exec_line="$(grep -m1 '^ExecStart=' "$AUTOSTART_PATH" 2>/dev/null | cut -d= -f2- || true)"
  case "$exec_line" in
    *"$RUNTIME_ROOT/"*|*"/opt/imcodes/daemon-runtime/"*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$PHASE" = "rollback" ]; then
  TARGET_ROLLBACK_DIR="\${ROLLBACK_DIR:-$SNAPSHOT_DIR}"
  restore_snapshot_posix "$TARGET_ROLLBACK_DIR"
  echo "ROLLBACK_OK snapshot=$TARGET_ROLLBACK_DIR"
  exit 0
fi

if [ "$PHASE" = "prerm-remove" ]; then
  if [ "$PLATFORM" = "linux" ] && autostart_points_to_bundled_runtime; then
    if can_control_posix_services; then
      run_systemctl_user stop imcodes.service >/dev/null 2>&1 || true
      run_systemctl_user disable imcodes.service >/dev/null 2>&1 || true
    fi
    rm -f "$USER_WANTS_LINK" "$AUTOSTART_PATH"
    if can_control_posix_services; then
      run_systemctl_user daemon-reload >/dev/null 2>&1 || true
      run_systemctl_user reset-failed imcodes.service >/dev/null 2>&1 || true
    fi
  fi
  exit 0
fi

# Phase A read-only probe (prefer compiled TS engine when present in staged release)
SCENARIO=""
PRESERVE_CLI=0
PRESERVE_AUTOSTART=0
PRESERVE_FDA=0
CLEAN_EXPIRED_TMP=0
CHECK_LOCK=0
STOP_DAEMON=0
SWITCH_BUNDLED=0

PROBE_DIR="$RELEASE_DIR"
if [ -n "$PROBE_RUNTIME_DIR" ] && [ -x "$PROBE_RUNTIME_DIR/bin/node" ]; then
  PROBE_DIR="$PROBE_RUNTIME_DIR"
fi

PROBE_NODE_SERVICE_ARG="$NODE_SERVICE_PATH"
if [ "$PHASE" = "postinst" ] || [ "$PHASE" = "postinstall" ]; then
  if [ -f "$SNAPSHOT_DIR/snapshot.env" ] && grep -q '^NODE_SVC_KIND=absent$' "$SNAPSHOT_DIR/snapshot.env" 2>/dev/null && grep -q '^NODE_BIN_KIND=absent$' "$SNAPSHOT_DIR/snapshot.env" 2>/dev/null; then
    PROBE_NODE_SERVICE_ARG="/nonexistent-pre-unpack-node-service"
  fi
fi

if [ -x "$PROBE_DIR/bin/node" ] && [ -f "$PROBE_DIR/package/dist/src/node/desktop-installer-probe.js" ]; then
  PROBE_JSON="$("$PROBE_DIR/bin/node" "$PROBE_DIR/package/dist/src/node/desktop-installer-probe.js" plan \
    --platform "$PLATFORM" \
    --home "$EFF_HOME" \
    --user-state-dir "$USER_STATE_DIR" \
    --node-root "$NODE_ROOT" \
    --node-service "$PROBE_NODE_SERVICE_ARG" \
    --runtime-root "$RUNTIME_ROOT" \
    --cli-path "$CLI_PATH" \
    --desktop-entry "$DESKTOP_PATH" \
    --autostart-path "$AUTOSTART_PATH" \
    $( [ -n "$ISOLATED_ROOT" ] && printf '%s %s' '--isolated-root' "$ISOLATED_ROOT" ) \
    $( [ -n "$MIN_VERSION" ] && printf '%s %s' '--min-version' "$MIN_VERSION" ) \
    $( [ "$FORCE_TAKEOVER" -eq 1 ] && printf '%s' '--force-takeover' ) \
    $( [ "$CONFIRM_FDA_SWITCH" -eq 1 ] && printf '%s' '--confirm-fda-switch' ))"
  SCENARIO="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.scenario)")"
  PRESERVE_CLI="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.preserveDevCliLink?1:0)")"
  PRESERVE_AUTOSTART="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.preserveUserDaemonAutostart?1:0)")"
  PRESERVE_FDA="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.preserveLaunchAgentExecutable?1:0)")"
  CLEAN_EXPIRED_TMP="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.cleanExpiredTempArtifacts?1:0)")"
  CHECK_LOCK="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.checkSingleInstanceLock?1:0)")"
  STOP_DAEMON="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.stopUserDaemonTask?1:0)")"
  SWITCH_BUNDLED="$(printf '%s' "$PROBE_JSON" | "$PROBE_DIR/bin/node" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.plan.switchToBundledRuntime?1:0)")"
else
  # Pure POSIX fallback when minimal/smoke runtime lacks full dist/ desktop-installer-probe.js
  autostart_dev=0
  autostart_broken=0
  autostart_bundled=0
  installed_ver=""
  if [ -f "$AUTOSTART_PATH" ]; then
    if [ "$PLATFORM" = "darwin" ]; then
      extract_plist_arg() {
        awk -v idx="$1" 'BEGIN{txt=""} {txt=txt " " $0} END{
          if (match(txt, /<key>ProgramArguments<\\/key>[[:space:]]*<array>.*<\\/array>/)) {
            seg=substr(txt, RSTART, RLENGTH)
            sub(/^<key>ProgramArguments<\\/key>[[:space:]]*<array>/, "", seg)
            sub(/<\\/array>$/, "", seg)
            c=0
            while (match(seg, /<string>[^<]*<\\/string>/)) {
              c++
              val=substr(seg, RSTART+8, RLENGTH-17)
              if (c==idx) { print val; exit }
              seg=substr(seg, RSTART+RLENGTH)
            }
          }
        }' "$AUTOSTART_PATH" 2>/dev/null || true
      }
      arg0="$(extract_plist_arg 1)"
      arg1="$(extract_plist_arg 2)"
      case "$arg0" in
        "/Library/Application Support/imcodes/daemon-runtime"*|"$RUNTIME_ROOT"*)
          autostart_bundled=1
          ;;
      esac
      if [ -n "$arg0" ] && { is_git_checkout_path "$arg0" || is_git_checkout_path "$arg1"; }; then
        autostart_dev=1
      elif [ -n "$arg0" ] && [ ! -e "$arg0" ]; then
        autostart_broken=1
      fi
    else
      exec_line="$(grep -m1 '^ExecStart=' "$AUTOSTART_PATH" 2>/dev/null | cut -d= -f2- || true)"
      set -- $exec_line
      e0="\${1:-}"; e1="\${2:-}"
      case "$e0" in
        "/opt/imcodes/daemon-runtime"*|"$RUNTIME_ROOT"*)
          autostart_bundled=1
          ;;
      esac
      if { [ -n "$e0" ] && is_git_checkout_path "$e0"; } || { [ -n "$e1" ] && is_git_checkout_path "$e1"; }; then
        autostart_dev=1
      elif [ -n "$e0" ] && [ ! -e "$e0" ]; then
        autostart_broken=1
      elif [ -n "$e1" ] && [ ! -e "$e1" ]; then
        autostart_broken=1
      elif [ -n "$e1" ]; then
        installed_ver="$(find_pkg_version_near "$e1" || true)"
      fi
    fi
  fi
  if [ -z "$installed_ver" ] && [ -e "$CLI_PATH" ] && ! grep -q 'IMCODES_DAEMON_RUNTIME_DIR' "$CLI_PATH" 2>/dev/null; then
    installed_ver="$(find_pkg_version_near "$CLI_PATH" || true)"
  fi
  if [ -n "$MIN_VERSION" ] && [ -n "$installed_ver" ] && [ "$autostart_dev" -eq 0 ]; then
    if [ "$(compare_semver "$installed_ver" "$MIN_VERSION")" = "-1" ]; then
      autostart_broken=1
    fi
  fi

  if [ "$FORCE_TAKEOVER" -eq 0 ] && { { [ -e "$CLI_PATH" ] || [ -L "$CLI_PATH" ]; } && is_git_checkout_path "$CLI_PATH" || [ "$autostart_dev" -eq 1 ]; }; then
    SCENARIO="dev_symlink_exempt"
    PRESERVE_CLI=1
    PRESERVE_AUTOSTART=1
  elif [ "$PLATFORM" = "darwin" ] && [ "$CONFIRM_FDA_SWITCH" -eq 0 ] && [ -f "$AUTOSTART_PATH" ] && \
       grep -q "<key>ProgramArguments</key>" "$AUTOSTART_PATH" && \
       ! grep -q "/Library/Application Support/imcodes/daemon-runtime" "$AUTOSTART_PATH" && \
       ! grep -q "$RUNTIME_ROOT" "$AUTOSTART_PATH"; then
    SCENARIO="macos_launchagent_fda_preserve"
    PRESERVE_AUTOSTART=1
    PRESERVE_FDA=1
  elif [ "$autostart_broken" -eq 1 ] || { [ -f "$USER_STATE_DIR/last-upgrade-error.json" ] && grep -q -- "-2147020576" "$USER_STATE_DIR/last-upgrade-error.json"; } || [ "$FORCE_TAKEOVER" -eq 1 ]; then
    SCENARIO="legacy_broken_takeover"
    CLEAN_EXPIRED_TMP=1
    CHECK_LOCK=1
    STOP_DAEMON=1
    SWITCH_BUNDLED=1
  elif [ -f "$NODE_ROOT/credential.json" ] || [ -f "$USER_STATE_DIR/server.json" ] || [ -f "$AUTOSTART_PATH" ]; then
    SCENARIO="partial_preserve"
    CHECK_LOCK=1
    if [ -f "$AUTOSTART_PATH" ]; then
      if [ "$autostart_bundled" -eq 1 ] || [ "$CONFIRM_FDA_SWITCH" -eq 1 ]; then
        PRESERVE_AUTOSTART=0
        STOP_DAEMON=1
        SWITCH_BUNDLED=1
      else
        PRESERVE_AUTOSTART=1
      fi
    fi
  else
    SCENARIO="clean"
    CHECK_LOCK=1
    SWITCH_BUNDLED=1
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "PHASE_A_PLAN scenario=$SCENARIO preserve_cli=$PRESERVE_CLI preserve_autostart=$PRESERVE_AUTOSTART preserve_fda=$PRESERVE_FDA check_lock=$CHECK_LOCK stop_daemon=$STOP_DAEMON"
  exit 0
fi

read_lock_field() {
  lock_file="$1"
  field_name="$2"
  [ -f "$lock_file" ] || return 1
  awk -v k="$field_name" '
    BEGIN { q = sprintf("%c", 34); txt = "" }
    { gsub(/\\015/, ""); txt = txt " " $0 }
    END {
      if (k == "pid") {
        if (match(txt, q "pid" q "[[:space:]]*:[[:space:]]*[0-9]+")) {
          seg = substr(txt, RSTART, RLENGTH)
          sub(/^.*:[[:space:]]*/, "", seg)
          print seg
        }
      } else {
        pat = q k q "[[:space:]]*:[[:space:]]*" q "[^" q "]*" q
        if (match(txt, pat)) {
          seg = substr(txt, RSTART, RLENGTH)
          sub("^" q k q "[[:space:]]*:[[:space:]]*" q, "", seg)
          sub(q "$", "", seg)
          print seg
        }
      }
    }
  ' "$lock_file"
}

read_lock_pid() {
  read_lock_field "$USER_STATE_DIR/daemon.lock.json" "pid"
}

read_lock_start_token() {
  read_lock_field "$USER_STATE_DIR/daemon.lock.json" "startToken"
}

expected_platform_token_scheme() {
  if [ "$PLATFORM" = "linux" ]; then
    printf 'linux'
  elif [ "$PLATFORM" = "darwin" ]; then
    printf 'ps'
  else
    printf 'unknown'
  fi
}

probe_lock_process_liveness() {
  pid="$1"
  PROBE_STATUS="probe_failed"
  PROBE_TOKEN=""
  case "$pid" in
    ''|*[!0-9]*)
      PROBE_STATUS="dead"
      return 0
      ;;
  esac
  if [ "$pid" -le 0 ] 2>/dev/null; then
    PROBE_STATUS="dead"
    return 0
  fi

  if [ "$PLATFORM" = "linux" ]; then
    proc_dir="\${IMCODES_PROC_DIR:-/proc}"
    if [ ! -d "$proc_dir" ]; then
      PROBE_STATUS="probe_failed"
      return 0
    fi
    stat_file="$proc_dir/$pid/stat"
    if [ -f "$stat_file" ]; then
      stat_line="$(cat "$stat_file" 2>/dev/null || true)"
      if [ -z "$stat_line" ]; then
        PROBE_STATUS="probe_failed"
        return 0
      fi
      parsed="$(printf '%s\\n' "$stat_line" | awk '{
        idx = 0
        n = length($0)
        for (i = n; i >= 1; i--) {
          if (substr($0, i, 1) == ")") { idx = i; break }
        }
        if (idx == 0) exit 1
        rest = substr($0, idx + 1)
        sub(/^[[:space:]]+/, "", rest)
        cnt = split(rest, f, /[[:space:]]+/)
        if (cnt < 20) exit 1
        print f[1] "|" f[20]
      }' 2>/dev/null || true)"
      if [ -z "$parsed" ]; then
        PROBE_STATUS="probe_failed"
        return 0
      fi
      p_state="\${parsed%%|*}"
      p_ticks="\${parsed#*|}"
      case "$p_state" in
        Z*|X*|x*)
          PROBE_STATUS="dead"
          return 0
          ;;
      esac
      case "$p_ticks" in
        ''|*[!0-9]*)
          PROBE_STATUS="probe_failed"
          return 0
          ;;
      esac
      PROBE_STATUS="alive"
      PROBE_TOKEN="linux:$p_ticks"
      return 0
    fi
    if [ -d "$proc_dir/$pid" ] || kill -0 "$pid" 2>/dev/null; then
      PROBE_STATUS="probe_failed"
      return 0
    fi
    PROBE_STATUS="dead"
    return 0
  elif [ "$PLATFORM" = "darwin" ]; then
    ps_bin="\${IMCODES_PS_BIN:-ps}"
    if ! command -v "$ps_bin" >/dev/null 2>&1; then
      PROBE_STATUS="probe_failed"
      return 0
    fi
    ps_rc=0
    ps_out="$("$ps_bin" -o state= -o lstart= -p "$pid" 2>/dev/null)" || ps_rc=$?
    if [ "$ps_rc" -ne 0 ]; then
      if kill -0 "$pid" 2>/dev/null || ! "$ps_bin" -p "$$" -o pid= >/dev/null 2>&1; then
        PROBE_STATUS="probe_failed"
      else
        PROBE_STATUS="dead"
      fi
      return 0
    fi
    parsed="$(printf '%s\\n' "$ps_out" | awk '{
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (line == "") exit 1
      if (!match(line, /^[^[:space:]]+/)) exit 1
      st = substr(line, RSTART, RLENGTH)
      ls = substr(line, RSTART + RLENGTH)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", ls)
      gsub(/[[:space:]]+/, " ", ls)
      if (ls == "") exit 1
      print st "|" ls
    }' 2>/dev/null || true)"
    if [ -z "$parsed" ]; then
      PROBE_STATUS="probe_failed"
      return 0
    fi
    p_state="\${parsed%%|*}"
    p_lstart="\${parsed#*|}"
    case "$p_state" in
      Z*|X*|x*)
        PROBE_STATUS="dead"
        return 0
        ;;
    esac
    PROBE_STATUS="alive"
    PROBE_TOKEN="ps:$p_lstart"
    return 0
  fi
  PROBE_STATUS="probe_failed"
  return 0
}

# Returns LOCK_OWNERSHIP = dead | stale | owned | unknown
evaluate_lock_ownership() {
  pid="$1"
  lock_token="$2"
  probe_lock_process_liveness "$pid"
  if [ "$PROBE_STATUS" = "dead" ]; then
    LOCK_OWNERSHIP="dead"
    return 0
  fi
  if [ "$PROBE_STATUS" != "alive" ]; then
    LOCK_OWNERSHIP="unknown"
    return 0
  fi
  case "$lock_token" in
    *:*)
      tok_scheme="\${lock_token%%:*}"
      tok_val="\${lock_token#*:}"
      ;;
    *)
      LOCK_OWNERSHIP="unknown"
      return 0
      ;;
  esac
  if [ -z "$tok_val" ]; then
    LOCK_OWNERSHIP="unknown"
    return 0
  fi
  case "$tok_scheme" in
    linux|ps|windows) ;;
    *)
      LOCK_OWNERSHIP="unknown"
      return 0
      ;;
  esac
  exp_scheme="$(expected_platform_token_scheme)"
  if [ "$tok_scheme" != "$exp_scheme" ]; then
    LOCK_OWNERSHIP="unknown"
    return 0
  fi
  if [ "$lock_token" = "$PROBE_TOKEN" ]; then
    LOCK_OWNERSHIP="owned"
    return 0
  fi
  LOCK_OWNERSHIP="stale"
  return 0
}

STOPPED_ACTIVE_DAEMON=0
should_stop_active_daemon_for_upgrade() {
  if [ "$STOP_DAEMON" -eq 1 ] || [ "$PRESERVE_AUTOSTART" -eq 0 ] || [ "$SWITCH_BUNDLED" -eq 1 ]; then
    return 0
  fi
  if [ "$SCENARIO" != "dev_symlink_exempt" ] && [ "$SCENARIO" != "macos_launchagent_fda_preserve" ] && autostart_points_to_bundled_runtime; then
    return 0
  fi
  return 1
}

verify_and_stop_active_lock() {
  if [ "$CHECK_LOCK" -ne 1 ] && [ "$STOP_DAEMON" -ne 1 ] && ! should_stop_active_daemon_for_upgrade; then
    return 0
  fi
  lock_file="$USER_STATE_DIR/daemon.lock.json"
  [ -f "$lock_file" ] || return 0
  lock_pid="$(read_lock_pid || true)"
  [ -n "$lock_pid" ] || return 0
  lock_token="$(read_lock_start_token || true)"
  evaluate_lock_ownership "$lock_pid" "$lock_token"
  if [ "$LOCK_OWNERSHIP" = "dead" ]; then
    return 0
  fi
  if [ "$LOCK_OWNERSHIP" = "stale" ]; then
    echo "INFO: ignoring stale daemon lock pid=$lock_pid (startToken mismatch with live process $PROBE_TOKEN)" >&2
    return 0
  fi
  if [ "$LOCK_OWNERSHIP" = "unknown" ]; then
    if should_stop_active_daemon_for_upgrade; then
      echo "ERROR: cannot verify ownership of live daemon lock pid=$lock_pid (status=$PROBE_STATUS); aborting without mutation" >&2
      exit 3
    fi
    return 0
  fi
  # LOCK_OWNERSHIP = owned: live verified imcodes daemon process.
  if should_stop_active_daemon_for_upgrade; then
    if [ -n "\${IMCODES_STOP_DAEMON_HOOK:-}" ]; then
      evaluate_lock_ownership "$lock_pid" "$lock_token"
      if [ "$LOCK_OWNERSHIP" = "dead" ] || [ "$LOCK_OWNERSHIP" = "stale" ]; then
        return 0
      fi
      if [ "$LOCK_OWNERSHIP" != "owned" ]; then
        echo "ERROR: lock ownership verification failed before stop hook for pid=$lock_pid; aborting without mutation" >&2
        exit 3
      fi
      "$IMCODES_STOP_DAEMON_HOOK" "$lock_pid" "$AUTOSTART_PATH" || true
    else
      if [ "$APPLY_SERVICES" -eq 1 ]; then
        if [ "$PLATFORM" = "linux" ]; then
          SNAP_SERVICES_APPLIED=1
          run_systemctl_user stop imcodes.service >/dev/null 2>&1 || true
        elif [ "$PLATFORM" = "darwin" ]; then
          t_user="$(resolve_target_unix_user)"
          t_uid="$(id -u "$t_user" 2>/dev/null || id -u)"
          if [ -n "$t_uid" ] && [ "$t_uid" != "0" ]; then
            SNAP_SERVICES_APPLIED=1
            run_launchctl bootout "gui/$t_uid/imcodes.daemon" >/dev/null 2>&1 || true
          fi
        fi
      fi
      evaluate_lock_ownership "$lock_pid" "$lock_token"
      if [ "$LOCK_OWNERSHIP" = "dead" ] || [ "$LOCK_OWNERSHIP" = "stale" ]; then
        STOPPED_ACTIVE_DAEMON=1
        mark_user_svc_stopped_posix
        return 0
      fi
      if [ "$LOCK_OWNERSHIP" != "owned" ]; then
        echo "ERROR: lock ownership verification failed before signal for pid=$lock_pid; aborting without mutation" >&2
        exit 3
      fi
      kill -TERM "$lock_pid" 2>/dev/null || true
    fi
    wait_i=0
    while [ "$wait_i" -lt 25 ]; do
      evaluate_lock_ownership "$lock_pid" "$lock_token"
      if [ "$LOCK_OWNERSHIP" = "dead" ] || [ "$LOCK_OWNERSHIP" = "stale" ]; then
        STOPPED_ACTIVE_DAEMON=1
        mark_user_svc_stopped_posix
        return 0
      fi
      if [ "$LOCK_OWNERSHIP" = "unknown" ]; then
        echo "ERROR: lock ownership became unverifiable while waiting for pid=$lock_pid; aborting without mutation" >&2
        exit 3
      fi
      sleep 0.2 2>/dev/null || sleep 1
      wait_i=$((wait_i + 1))
    done
    evaluate_lock_ownership "$lock_pid" "$lock_token"
    if [ "$LOCK_OWNERSHIP" = "dead" ] || [ "$LOCK_OWNERSHIP" = "stale" ]; then
      STOPPED_ACTIVE_DAEMON=1
      mark_user_svc_stopped_posix
      return 0
    fi
    echo "ERROR: active imcodes daemon lock pid=$lock_pid did not exit after stop; aborting without mutation" >&2
    exit 3
  fi
}

if [ "$PHASE" = "preinst" ] || [ "$PHASE" = "preinstall" ]; then
  capture_services_posix_vars
  verify_and_stop_active_lock
  if [ "$PLATFORM" = "linux" ] && [ "$APPLY_SERVICES" -eq 1 ] && can_control_posix_services; then
    if [ "\${SNAP_NODE_ACTIVE:-0}" = "1" ] && { [ "$(id -u)" -eq 0 ] || [ -n "\${IMCODES_SYSTEMCTL_BIN:-}" ]; }; then
      SNAP_SERVICES_APPLIED=1
      run_systemctl_sys stop imcodes-node.service >/dev/null 2>&1 || true
    fi
    if [ "\${SNAP_USER_ACTIVE:-0}" = "1" ] && [ "$STOPPED_ACTIVE_DAEMON" -eq 0 ] && should_stop_active_daemon_for_upgrade && autostart_points_to_bundled_runtime; then
      SNAP_SERVICES_APPLIED=1
      run_systemctl_user stop imcodes.service >/dev/null 2>&1 || true
      STOPPED_ACTIVE_DAEMON=1
    fi
  fi
  if [ -d "$SNAPSHOT_DIR" ]; then
    if [ -n "$ISOLATED_ROOT" ]; then
      assert_safe_isolated_target "$SNAPSHOT_DIR"
    fi
    rm -rf "$SNAPSHOT_DIR"
  fi
  snapshot_paths
  exit 0
fi

# Postinstall / full isolated install: capture pre-stop service state & verify/stop live daemon lock BEFORE snapshot or payload writes
capture_services_posix_vars
verify_and_stop_active_lock
if [ ! -f "$SNAPSHOT_DIR/snapshot.env" ]; then
  snapshot_paths
fi
if [ "$STOPPED_ACTIVE_DAEMON" -eq 1 ]; then
  mark_user_svc_stopped_posix
fi

if [ -n "$STAGE_ARCHIVE" ] && [ -f "$STAGE_ARCHIVE" ]; then
  stage_tmp="$RUNTIME_ROOT/.staging-$$"
  rm -rf "$stage_tmp"
  mkdir -p "$stage_tmp" "$RUNTIME_ROOT/releases"
  tar -xzf "$STAGE_ARCHIVE" -C "$stage_tmp"
  rm -rf "$RELEASE_DIR"
  mv "$stage_tmp" "$RELEASE_DIR"
fi

read_credential_abi_profile() {
  cred_file="$1"
  [ -f "$cred_file" ] || { printf 'absent\\n'; return 0; }
  for node_helper in "$RELEASE_DIR/bin/node" "$CURRENT_LINK/bin/node" "$(command -v node 2>/dev/null || true)"; do
    [ -n "$node_helper" ] && [ -x "$node_helper" ] || continue
    parsed_abi="$(IMCODES_CRED_FILE="$cred_file" "$node_helper" -e '
      const fs = require("node:fs");
      try {
        const raw = JSON.parse(fs.readFileSync(process.env.IMCODES_CRED_FILE, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          process.stdout.write("abi:unknown");
        } else if (!Object.prototype.hasOwnProperty.call(raw, "abiProfile") || raw.abiProfile === undefined) {
          process.stdout.write("abi:modern");
        } else if (raw.abiProfile === "modern" || raw.abiProfile === "linux-glibc217" || raw.abiProfile === "edge") {
          process.stdout.write("abi:" + raw.abiProfile);
        } else {
          process.stdout.write("abi:unknown");
        }
      } catch {
        process.stdout.write("abi:unknown");
      }
    ' 2>/dev/null || true)"
    case "$parsed_abi" in
      abi:modern|abi:linux-glibc217|abi:edge|abi:unknown)
        printf '%s\\n' "\${parsed_abi#abi:}"
        return 0
        ;;
    esac
  done
  if command -v python3 >/dev/null 2>&1; then
    parsed_abi="$(IMCODES_CRED_FILE="$cred_file" python3 -c '
import json, os, sys
try:
  with open(os.environ["IMCODES_CRED_FILE"], "r", encoding="utf-8") as f:
    raw = json.load(f)
  if not isinstance(raw, dict):
    sys.stdout.write("abi:unknown")
  elif "abiProfile" not in raw:
    sys.stdout.write("abi:modern")
  elif raw["abiProfile"] in ("modern", "linux-glibc217", "edge"):
    sys.stdout.write("abi:" + raw["abiProfile"])
  else:
    sys.stdout.write("abi:unknown")
except Exception:
  sys.stdout.write("abi:unknown")
' 2>/dev/null || true)"
    case "$parsed_abi" in
      abi:modern|abi:linux-glibc217|abi:edge|abi:unknown)
        printf '%s\\n' "\${parsed_abi#abi:}"
        return 0
        ;;
    esac
  fi
  # No reliable JSON parser available -> fail closed to unknown so existing binary is preserved
  printf 'unknown\\n'
}

read_staged_node_manifest_posix() {
  staging_dir="$1"
  manifest_file="$staging_dir/staged-node.json"
  if [ -n "$staging_dir" ] && [ -f "$manifest_file" ]; then
    for node_helper in "$RELEASE_DIR/bin/node" "$CURRENT_LINK/bin/node" "$(command -v node 2>/dev/null || true)"; do
      [ -n "$node_helper" ] && [ -x "$node_helper" ] || continue
      parsed_m="$(IMCODES_STAGE_MANIFEST="$manifest_file" "$node_helper" -e '
        const fs = require("node:fs");
        try {
          const raw = JSON.parse(fs.readFileSync(process.env.IMCODES_STAGE_MANIFEST, "utf8"));
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            process.stdout.write("manifest:0|unknown|0");
          } else {
            const hd = raw.hasDefault === true ? "1" : "0";
            const he = raw.hasEdge === true ? "1" : "0";
            const da = (raw.defaultAbi === "modern" || raw.defaultAbi === "linux-glibc217" || raw.defaultAbi === "edge") ? raw.defaultAbi : "unknown";
            process.stdout.write("manifest:" + hd + "|" + da + "|" + he);
          }
        } catch {
          process.stdout.write("manifest:0|unknown|0");
        }
      ' 2>/dev/null || true)"
      case "$parsed_m" in
        manifest:*)
          printf '%s\\n' "\${parsed_m#manifest:}"
          return 0
          ;;
      esac
    done
    if command -v python3 >/dev/null 2>&1; then
      parsed_m="$(IMCODES_STAGE_MANIFEST="$manifest_file" python3 -c '
import json, os, sys
try:
  with open(os.environ["IMCODES_STAGE_MANIFEST"], "r", encoding="utf-8") as f:
    raw = json.load(f)
  if not isinstance(raw, dict):
    sys.stdout.write("manifest:0|unknown|0")
  else:
    hd = "1" if raw.get("hasDefault") is True else "0"
    he = "1" if raw.get("hasEdge") is True else "0"
    da = raw.get("defaultAbi") if raw.get("defaultAbi") in ("modern", "linux-glibc217", "edge") else "unknown"
    sys.stdout.write(f"manifest:{hd}|{da}|{he}")
except Exception:
  sys.stdout.write("manifest:0|unknown|0")
' 2>/dev/null || true)"
      case "$parsed_m" in
        manifest:*)
          printf '%s\\n' "\${parsed_m#manifest:}"
          return 0
          ;;
      esac
    fi
    # No reliable JSON parser available -> read default ABI metadata / staged binary path (never authorize edge without verified manifest)
    fallback_has_default="0"
    if { [ -n "$STAGED_DEFAULT_NODE" ] && [ -f "$STAGED_DEFAULT_NODE" ]; } || { [ -n "$staging_dir" ] && [ -f "$staging_dir/imcodes-node" ]; }; then
      fallback_has_default="1"
    fi
    fallback_abi="unknown"
    if [ -n "$staging_dir" ] && [ -f "$staging_dir/imcodes-node.abi" ]; then
      raw_abi="$(tr -d ' \\t\\r\\n' < "$staging_dir/imcodes-node.abi" 2>/dev/null || true)"
      case "$raw_abi" in
        modern|linux-glibc217|edge) fallback_abi="$raw_abi" ;;
      esac
    fi
    printf '%s|%s|0\\n' "$fallback_has_default" "$fallback_abi"
    return 0
  fi
  # No staged-node.json present: default ABI from imcodes-node.abi if present (else modern), never authorize unmanifested edge binary
  fallback_abi="modern"
  if [ -n "$staging_dir" ] && [ -f "$staging_dir/imcodes-node.abi" ]; then
    raw_abi="$(tr -d ' \\t\\r\\n' < "$staging_dir/imcodes-node.abi" 2>/dev/null || true)"
    case "$raw_abi" in
      modern|linux-glibc217|edge) fallback_abi="$raw_abi" ;;
      *) fallback_abi="unknown" ;;
    esac
  fi
  printf '1|%s|0\\n' "$fallback_abi"
}

install_staged_node_bin() {
  src_bin="$1"
  dst_bin="$NODE_ROOT/imcodes-node"
  [ -f "$src_bin" ] || return 1
  if [ -n "$ISOLATED_ROOT" ]; then
    assert_safe_isolated_target "$dst_bin" entry
  fi
  mkdir -p "$NODE_ROOT"
  tmp_bin="$dst_bin.stage.tmp.$$"
  cp -p "$src_bin" "$tmp_bin"
  chmod 755 "$tmp_bin"
  mv -f "$tmp_bin" "$dst_bin"
}

migrate_macos_launchd_plist_exec() {
  plist_p="$1"
  new_exec="$2"
  [ -n "$plist_p" ] && [ -f "$plist_p" ] && [ -n "$new_exec" ] || return 0
  if [ -n "$ISOLATED_ROOT" ]; then
    assert_safe_isolated_target "$plist_p" entry
  fi
  if [ -x /usr/libexec/PlistBuddy ]; then
    tmp_p="$plist_p.migrate.tmp.$$"
    cp -p "$plist_p" "$tmp_p" || return 1
    if /usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 $new_exec" "$tmp_p" >/dev/null 2>&1 \
      || { /usr/libexec/PlistBuddy -c "Add :ProgramArguments array" "$tmp_p" >/dev/null 2>&1 \
        && /usr/libexec/PlistBuddy -c "Add :ProgramArguments:0 string $new_exec" "$tmp_p" >/dev/null 2>&1; }; then
      chmod 644 "$tmp_p" 2>/dev/null || true
      mv -f "$tmp_p" "$plist_p" && return 0
    fi
    rm -f "$tmp_p" 2>/dev/null || true
  fi
  if command -v python3 >/dev/null 2>&1; then
    IMCODES_PLIST_FILE="$plist_p" IMCODES_PLIST_NEW_EXEC="$new_exec" python3 - <<'PY' >/dev/null 2>&1 || return 1
import os, plistlib
p = os.environ["IMCODES_PLIST_FILE"]
new_exec = os.environ["IMCODES_PLIST_NEW_EXEC"]
with open(p, "rb") as f:
  data = plistlib.load(f)
args = data.get("ProgramArguments")
if isinstance(args, list) and len(args) > 0:
  args[0] = new_exec
else:
  data["ProgramArguments"] = [new_exec]
tmp = f"{p}.migrate.tmp.{os.getpid()}"
with open(tmp, "wb") as f:
  plistlib.dump(data, f, fmt=plistlib.FMT_XML, sort_keys=False)
os.chmod(tmp, 0o644)
os.replace(tmp, p)
PY
    return 0
  fi
  return 0
}

install_staged_macos_node_app() {
  src_app="$1"
  dst_app="$NODE_ROOT/IM.codes Node.app"
  dst_exe="$dst_app/Contents/MacOS/imcodes-node-macos"
  [ -d "$src_app" ] && [ -f "$src_app/Contents/MacOS/imcodes-node-macos" ] || return 1
  if [ -n "$ISOLATED_ROOT" ]; then
    assert_safe_isolated_target "$dst_app" container
  fi
  mkdir -p "$NODE_ROOT"
  tmp_app="$dst_app.stage.tmp.$$"
  rm -rf "$tmp_app"
  if [ -x /usr/bin/ditto ]; then
    /usr/bin/ditto "$src_app" "$tmp_app" || { rm -rf "$tmp_app"; return 1; }
  else
    cp -Rp "$src_app" "$tmp_app" || { rm -rf "$tmp_app"; return 1; }
  fi
  chmod 755 "$tmp_app/Contents/MacOS/imcodes-node-macos" 2>/dev/null || true
  rm -rf "$dst_app"
  mv -f "$tmp_app" "$dst_app" || { rm -rf "$tmp_app"; return 1; }
  migrate_macos_launchd_plist_exec "$NODE_SERVICE_PATH" "$dst_exe"
  migrate_macos_launchd_plist_exec "$NODE_WATCHDOG_SERVICE_PATH" "$dst_exe"
  return 0
}

restore_node_bin_from_snapshot() {
  snap_manifest="$SNAPSHOT_DIR/snapshot.env"
  dst_bin="$NODE_ROOT/imcodes-node"
  [ -f "$snap_manifest" ] || return 0
  if [ -n "$ISOLATED_ROOT" ]; then
    assert_safe_isolated_target "$dst_bin" entry
  fi
  nb_kind="$(grep '^NODE_BIN_KIND=' "$snap_manifest" | cut -d= -f2- || true)"
  case "$nb_kind" in
    file)
      if [ -f "$SNAPSHOT_DIR/files/NODE_BIN" ]; then
        mkdir -p "$NODE_ROOT"
        tmp_nb="$dst_bin.restore.tmp.$$"
        cp -p "$SNAPSHOT_DIR/files/NODE_BIN" "$tmp_nb"
        mv -f "$tmp_nb" "$dst_bin"
      fi
      ;;
    symlink)
      nb_sym="$(grep '^NODE_BIN_SYM=' "$snap_manifest" | cut -d= -f2- || true)"
      if [ -n "$nb_sym" ]; then
        mkdir -p "$NODE_ROOT"
        rm -rf "$dst_bin"
        ln -s "$nb_sym" "$dst_bin"
      fi
      ;;
    absent)
      rm -rf "$dst_bin"
      ;;
  esac
}

reconcile_controlled_node_binary_posix() {
  required_abi="$(read_credential_abi_profile "$NODE_ROOT/credential.json")"
  stage_meta="$(read_staged_node_manifest_posix "$STAGED_NODE_DIR")"
  stage_has_default="\${stage_meta%%|*}"
  stage_rest="\${stage_meta#*|}"
  staged_default_abi="\${stage_rest%%|*}"
  stage_has_edge="\${stage_rest#*|}"

  default_src=""
  if [ "$stage_has_default" = "1" ]; then
    if [ -n "$STAGED_DEFAULT_NODE" ] && [ -f "$STAGED_DEFAULT_NODE" ]; then
      default_src="$STAGED_DEFAULT_NODE"
    elif [ -n "$STAGED_NODE_DIR" ] && [ -f "$STAGED_NODE_DIR/imcodes-node" ]; then
      default_src="$STAGED_NODE_DIR/imcodes-node"
    fi
  fi

  edge_src=""
  if [ "$stage_has_edge" = "1" ] && [ -n "$STAGED_NODE_DIR" ] && [ -f "$STAGED_NODE_DIR/imcodes-node-edge" ]; then
    edge_src="$STAGED_NODE_DIR/imcodes-node-edge"
  fi

  if [ "$required_abi" = "absent" ] || { [ "$staged_default_abi" != "unknown" ] && [ "$required_abi" = "$staged_default_abi" ]; }; then
    if [ "$PLATFORM" = "darwin" ] && [ "$staged_default_abi" = "edge" ] && [ -n "$STAGED_NODE_DIR" ] && [ -d "$STAGED_NODE_DIR/IM.codes Node.app" ]; then
      install_staged_macos_node_app "$STAGED_NODE_DIR/IM.codes Node.app"
      return 0
    fi
    if [ -n "$default_src" ]; then
      install_staged_node_bin "$default_src"
    fi
    return 0
  fi

  if [ "$required_abi" = "edge" ]; then
    if [ "$PLATFORM" = "darwin" ] && [ -n "$STAGED_NODE_DIR" ] && [ -d "$STAGED_NODE_DIR/IM.codes Node.app" ]; then
      install_staged_macos_node_app "$STAGED_NODE_DIR/IM.codes Node.app"
      echo "INFO: installed edge IM.codes Node.app matching credential.json abiProfile=edge" >&2
      return 0
    fi
    if [ -n "$edge_src" ]; then
      install_staged_node_bin "$edge_src"
      echo "INFO: installed edge controlled-node binary matching credential.json abiProfile=edge" >&2
      return 0
    fi
  fi

  echo "INFO: preserving existing imcodes-node (credential.json abiProfile=$required_abi; stagedDefaultAbi=$staged_default_abi)" >&2
  if [ "$NODE_ALREADY_UNPACKED" -eq 1 ]; then
    restore_node_bin_from_snapshot
  fi
}

# Never overwrite existing credential.json, server.json, or *.sqlite
mkdir -p "$RUNTIME_ROOT/releases" "$NODE_ROOT"
reconcile_controlled_node_binary_posix
mkdir_for_target_user "$USER_STATE_DIR"
if [ -d "$RELEASE_DIR" ]; then
  rm -rf "$CURRENT_LINK"
  ln -s "$RELEASE_DIR" "$CURRENT_LINK"
fi

install_opencode_cli_best_effort

if [ "$CLEAN_EXPIRED_TMP" -eq 1 ]; then
  for scan_dir in "$USER_STATE_DIR" "$NODE_ROOT" "$RUNTIME_ROOT"; do
    [ -d "$scan_dir" ] || continue
    find "$scan_dir" -maxdepth 1 -type f \\( -name '*.tmp' -o -name '*.tmp.*' -o -name '.staging-*' -o -name '.partial-*' \\) \
      ! -name 'daemon.lock.json' ! -name 'server.json' ! -name 'credential.json' ! -name '*.sqlite*' \
      -mtime +1 -delete 2>/dev/null || true
  done
fi

if [ "$PRESERVE_CLI" -eq 0 ]; then
  mkdir -p "$(dirname -- "$CLI_PATH")"
  cli_tmp="$CLI_PATH.tmp.$$"
  if ! printf '%s' "$WRAPPER_B64" | base64 -d > "$cli_tmp" 2>/dev/null; then
    if ! printf '%s' "$WRAPPER_B64" | base64 -D > "$cli_tmp" 2>/dev/null; then
      printf '%s' "$WRAPPER_B64" | base64 --decode > "$cli_tmp"
    fi
  fi
  chmod 755 "$cli_tmp"
  # Atomic rename replaces symlink directory entry cleanly without touching symlink target bytes
  mv -f "$cli_tmp" "$CLI_PATH"
fi

if [ "$PRESERVE_AUTOSTART" -eq 0 ]; then
  mkdir_for_target_user "$(dirname -- "$AUTOSTART_PATH")"
  auto_tmp="$AUTOSTART_PATH.tmp.$$"
  if [ "$PLATFORM" = "darwin" ]; then
    xml_current_link="$(escape_xml_text "$CURRENT_LINK")"
    xml_eff_home="$(escape_xml_text "$EFF_HOME")"
    xml_user_state_dir="$(escape_xml_text "$USER_STATE_DIR")"
    cat > "$auto_tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>imcodes.daemon</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$xml_eff_home</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$xml_eff_home/.opencode/bin</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>$xml_current_link/bin/node</string>
    <string>$xml_current_link/package/dist/src/index.js</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$xml_eff_home</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$xml_user_state_dir/daemon.log</string>
  <key>StandardErrorPath</key>
  <string>$xml_user_state_dir/daemon.log</string>
</dict>
</plist>
EOF
  else
    cat > "$auto_tmp" <<EOF
[Unit]
Description=IM.codes Coding Daemon
After=network-online.target

[Service]
Type=simple
ExecStart=$CURRENT_LINK/bin/node $CURRENT_LINK/package/dist/src/index.js start --foreground
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
    mkdir_for_target_user "$(dirname -- "$USER_WANTS_LINK")"
    ln -sfn "$AUTOSTART_PATH" "$USER_WANTS_LINK"
    chown_target_entry "$USER_WANTS_LINK"
  fi
  mv -f "$auto_tmp" "$AUTOSTART_PATH"
  chown_target_entry "$AUTOSTART_PATH"
fi

if [ "$PLATFORM" = "linux" ]; then
  if [ -x "$NODE_ROOT/imcodes-node" ] && [ ! -e "$NODE_SERVICE_PATH" ]; then
    mkdir -p "$(dirname -- "$NODE_SERVICE_PATH")"
    svc_tmp="$NODE_SERVICE_PATH.tmp.$$"
    cat > "$svc_tmp" <<EOF
[Unit]
Description=IM.codes controlled node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$NODE_ROOT/imcodes-node
NotifyAccess=all
WatchdogSec=180
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
    mv -f "$svc_tmp" "$NODE_SERVICE_PATH"
  fi
  if [ ! -e "$DESKTOP_PATH" ]; then
    mkdir_for_target_user "$(dirname -- "$DESKTOP_PATH")"
    desk_tmp="$DESKTOP_PATH.tmp.$$"
    cat > "$desk_tmp" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=aiDesk.to by IM.codes
Comment=aiDesk.to by IM.codes
Exec="$NODE_ROOT/imcodes-node" --open-local-panel
Icon=aidesk
Terminal=false
Categories=Network;RemoteAccess;
StartupNotify=true
StartupWMClass=aidesk-local-ui
X-IMCodes-Managed=true
EOF
    mv -f "$desk_tmp" "$DESKTOP_PATH"
    chown_target_entry "$DESKTOP_PATH"
  fi
  ensure_user_tree_ownership
elif [ "$PLATFORM" = "darwin" ] && { [ -x "$NODE_ROOT/IM.codes Node.app/Contents/MacOS/imcodes-node-macos" ] || [ -x "$NODE_ROOT/imcodes-node" ]; }; then
  if [ -x "$NODE_ROOT/IM.codes Node.app/Contents/MacOS/imcodes-node-macos" ]; then
    mac_node_exec="$NODE_ROOT/IM.codes Node.app/Contents/MacOS/imcodes-node-macos"
  else
    mac_node_exec="$NODE_ROOT/imcodes-node"
  fi
  xml_mac_node_exec="$(escape_xml_text "$mac_node_exec")"
  if [ ! -e "$NODE_SERVICE_PATH" ]; then
    mkdir -p "$(dirname -- "$NODE_SERVICE_PATH")"
    cat > "$NODE_SERVICE_PATH.tmp.$$" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>cc.imcodes.node</string>
  <key>ProgramArguments</key><array><string>$xml_mac_node_exec</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/var/log/imcodes-node.err.log</string>
  <key>StandardOutPath</key><string>/var/log/imcodes-node.out.log</string>
</dict>
</plist>
EOF
    mv -f "$NODE_SERVICE_PATH.tmp.$$" "$NODE_SERVICE_PATH"
  elif [ -x "$NODE_ROOT/IM.codes Node.app/Contents/MacOS/imcodes-node-macos" ]; then
    migrate_macos_launchd_plist_exec "$NODE_SERVICE_PATH" "$mac_node_exec"
  fi
  if [ -n "$NODE_WATCHDOG_SERVICE_PATH" ] && [ ! -e "$NODE_WATCHDOG_SERVICE_PATH" ]; then
    mkdir -p "$(dirname -- "$NODE_WATCHDOG_SERVICE_PATH")"
    cat > "$NODE_WATCHDOG_SERVICE_PATH.tmp.$$" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>cc.imcodes.node.watchdog</string>
  <key>ProgramArguments</key><array><string>$xml_mac_node_exec</string><string>--health-watchdog</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardErrorPath</key><string>/var/log/imcodes-node-watchdog.err.log</string>
  <key>StandardOutPath</key><string>/var/log/imcodes-node-watchdog.out.log</string>
</dict>
</plist>
EOF
    mv -f "$NODE_WATCHDOG_SERVICE_PATH.tmp.$$" "$NODE_WATCHDOG_SERVICE_PATH"
  elif [ -n "$NODE_WATCHDOG_SERVICE_PATH" ] && [ -x "$NODE_ROOT/IM.codes Node.app/Contents/MacOS/imcodes-node-macos" ]; then
    migrate_macos_launchd_plist_exec "$NODE_WATCHDOG_SERVICE_PATH" "$mac_node_exec"
  fi
fi

refresh_node_staged_receipt
if [ "$APPLY_SERVICES" -eq 1 ]; then
  mark_services_applied_posix
  if [ "$PLATFORM" = "linux" ]; then
    if [ "$(id -u)" -eq 0 ] || [ -n "\${IMCODES_SYSTEMCTL_BIN:-}" ]; then
      if [ -f "$NODE_SERVICE_PATH" ]; then
        run_systemctl_sys daemon-reload >/dev/null 2>&1 || true
        run_systemctl_sys enable imcodes-node.service >/dev/null 2>&1 || true
        run_systemctl_sys restart imcodes-node.service >/dev/null 2>&1 || run_systemctl_sys start imcodes-node.service >/dev/null 2>&1 || true
      fi
    fi
    user_was_active="$(read_snap_env_val "$SNAPSHOT_DIR/services.env" "USER_SVC_ACTIVE")"
    user_stopped_pre="$(read_snap_env_val "$SNAPSHOT_DIR/services.env" "USER_SVC_STOPPED_BY_INSTALLER")"
    should_restart_user=0
    if [ "$PRESERVE_AUTOSTART" -eq 0 ] || [ "$STOPPED_ACTIVE_DAEMON" -eq 1 ] || [ "$user_stopped_pre" = "1" ]; then
      should_restart_user=1
    elif [ "$user_was_active" = "1" ] && autostart_points_to_bundled_runtime; then
      should_restart_user=1
    fi
    if [ -f "$AUTOSTART_PATH" ] && [ "$should_restart_user" -eq 1 ]; then
      ensure_user_tree_ownership
      if [ -z "$ISOLATED_ROOT" ] && [ "$(id -u)" -eq 0 ]; then
        t_user="$(resolve_target_unix_user)"
        if [ -n "$t_user" ] && [ "$t_user" != "root" ] && command -v loginctl >/dev/null 2>&1; then
          loginctl enable-linger "$t_user" >/dev/null 2>&1 || true
          t_uid="$(id -u "$t_user" 2>/dev/null || true)"
          if [ -n "$t_uid" ]; then
            linger_wait=0
            while [ "$linger_wait" -lt 10 ] && [ ! -S "/run/user/$t_uid/systemd/private" ]; do
              sleep 0.2 2>/dev/null || sleep 1
              linger_wait=$((linger_wait + 1))
            done
          fi
        fi
        if ! command -v tmux >/dev/null 2>&1 && ! command -v wezterm >/dev/null 2>&1 && [ -z "\${IMCODES_MUX:-}" ]; then
          echo "WARNING: tmux not found in PATH; install tmux (e.g. sudo apt-get install -y tmux) so imcodes.service can start." >&2
        fi
      fi
      run_systemctl_user daemon-reload >/dev/null 2>&1 || true
      run_systemctl_user enable imcodes.service >/dev/null 2>&1 || true
      run_systemctl_user restart imcodes.service >/dev/null 2>&1 || run_systemctl_user start imcodes.service >/dev/null 2>&1 || true
      run_systemctl_user is-active imcodes.service >/dev/null 2>&1 || true
    fi
  elif [ "$PLATFORM" = "darwin" ]; then
    if [ "$(id -u)" -eq 0 ] || [ -n "\${IMCODES_LAUNCHCTL_BIN:-}" ]; then
      if [ -f "$NODE_SERVICE_PATH" ]; then
        run_launchctl bootout system/cc.imcodes.node >/dev/null 2>&1 || true
        run_launchctl bootstrap system "$NODE_SERVICE_PATH" >/dev/null 2>&1 || true
        run_launchctl kickstart -k system/cc.imcodes.node >/dev/null 2>&1 || true
      fi
      if [ -n "$NODE_WATCHDOG_SERVICE_PATH" ] && [ -f "$NODE_WATCHDOG_SERVICE_PATH" ]; then
        run_launchctl bootout system/cc.imcodes.node.watchdog >/dev/null 2>&1 || true
        run_launchctl bootstrap system "$NODE_WATCHDOG_SERVICE_PATH" >/dev/null 2>&1 || true
        run_launchctl kickstart -k system/cc.imcodes.node.watchdog >/dev/null 2>&1 || true
      fi
      if [ -f "$AUTOSTART_PATH" ] && { [ "$PRESERVE_AUTOSTART" -eq 0 ] || [ "$STOPPED_ACTIVE_DAEMON" -eq 1 ]; }; then
        t_user="$(resolve_target_unix_user)"
        t_uid="$(id -u "$t_user" 2>/dev/null || id -u)"
        if [ -n "$t_uid" ] && [ "$t_uid" != "0" ]; then
          [ "$(id -u)" -eq 0 ] && chown "$t_user" "$AUTOSTART_PATH" >/dev/null 2>&1 || true
          run_launchctl bootout "gui/$t_uid/imcodes.daemon" >/dev/null 2>&1 || true
          run_launchctl bootstrap "gui/$t_uid" "$AUTOSTART_PATH" >/dev/null 2>&1 || true
          run_launchctl kickstart -k "gui/$t_uid/imcodes.daemon" >/dev/null 2>&1 || true
        fi
      fi
      if [ -z "$ISOLATED_ROOT" ] && [ "$DRY_RUN" -eq 0 ]; then
        aidesk_app="/Applications/aiDesk.to by IM.codes.app"
        if [ -d "$aidesk_app" ] && aidesk_uid="$(resolve_macos_console_gui_uid)"; then
          run_launchctl asuser "$aidesk_uid" /usr/bin/open -a "$aidesk_app" >/dev/null 2>&1 || true
        fi
      fi
    fi
  fi
fi

echo "INSTALL_OK scenario=$SCENARIO preserve_cli=$PRESERVE_CLI preserve_autostart=$PRESERVE_AUTOSTART preserve_fda=$PRESERVE_FDA check_lock=$CHECK_LOCK stop_daemon=$STOP_DAEMON snapshot=$SNAPSHOT_DIR"
`;
}
