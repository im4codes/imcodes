#!/usr/bin/env bash
set -euo pipefail

WORKDIR="${1:-.}"
MAX_ATTEMPTS="${CI_NPM_CI_MAX_ATTEMPTS:-3}"
FORCE_INSTALL="${CI_NPM_CI_FORCE:-0}"
SCRIPT_DIR_NATIVE="$(cd "$(dirname "$0")" && (pwd -W 2>/dev/null || pwd))"
SCRIPT_PATH_FOR_NODE="${SCRIPT_DIR_NATIVE}/$(basename "$0")"
STAMP_FILE="node_modules/.imcodes-ci-npm-stamp"

cd "$WORKDIR"

# imcodes uses CPU embeddings. onnxruntime-node's default postinstall may try to
# download large CUDA provider archives from GitHub; transient 502s there can
# fail otherwise unrelated CI jobs before tests even start. Keep CI installs
# CPU-only unless a caller explicitly opts into a different setting.
export npm_config_onnxruntime_node_install_cuda="${npm_config_onnxruntime_node_install_cuda:-skip}"

# @qoder-ai/qoder-agent-sdk's postinstall downloads an external qodercli
# archive and extracts an unsigned binary that Windows CI runners quarantine.
# CI unit/build jobs never invoke the bundled qodercli binary, so skip the
# external download by default while still honoring caller overrides.
export QODER_SKIP_DOWNLOAD="${QODER_SKIP_DOWNLOAD:-1}"

needs_node_datachannel_repair() {
  [ -f package.json ] && grep -q '"node-datachannel"' package.json && [ ! -f node_modules/node-datachannel/package.json ]
}

run_node_datachannel_repair() {
  local context="$1"
  echo "WARNING: optional dependency node-datachannel is missing ${context}; attempting best-effort repair..." >&2
  local repair_root
  repair_root="$(pwd -W 2>/dev/null || printf '%s' "$PWD")"
  local repair_attempt=1
  while [ "$repair_attempt" -le 2 ]; do
    if node src/util/node-datachannel-repair.mjs "$repair_root" && [ -f node_modules/node-datachannel/package.json ]; then
      echo "node-datachannel repair succeeded on attempt ${repair_attempt}"
      break
    fi
    repair_attempt=$(( repair_attempt + 1 ))
  done
}

compute_stamp() {
  if [ ! -f package-lock.json ]; then
    return 1
  fi
  local npm_ver npm_rc_paths uname_sm
  npm_ver="$(npm -v 2>/dev/null | tr -d '\r\n' || true)"
  if [ -z "$npm_ver" ]; then
    return 1
  fi
  npm_rc_paths="$(npm config get userconfig globalconfig 2>/dev/null | tr -d '\r' || true)"
  if [ -z "$npm_rc_paths" ]; then
    return 1
  fi
  uname_sm="$(uname -sm 2>/dev/null | tr -d '\r\n' || printf '%s %s' "${OS:-unknown}" "${PROCESSOR_ARCHITECTURE:-unknown}")"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const [scriptPath, npmVer, npmRcPathsRaw, unameSm, cudaCfg, qoderSkip] = process.argv.slice(1);
    const parsedRcPaths = {};
    for (const rawLine of npmRcPathsRaw.split(/\r?\n/)) {
      const eqIdx = rawLine.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = rawLine.slice(0, eqIdx).trim();
      const val = rawLine.slice(eqIdx + 1);
      if ((key === "userconfig" || key === "globalconfig") && val && val !== "undefined" && val !== "null") {
        parsedRcPaths[key] = val;
      }
    }
    if (!parsedRcPaths.userconfig || !parsedRcPaths.globalconfig) {
      process.exit(1);
    }

    const UNSAFE_TRUTHY_KEYS = new Set([
      "npm_config_global",
      "npm_config_dry_run",
      "npm_config_package_lock_only",
    ]);
    const RC_ENV_KEYS = new Set([
      "npm_config_userconfig",
      "npm_config_globalconfig",
    ]);
    const INSTALL_ENV_KEYS = new Set([
      "node_env",
      "qoder_skip_download",
      "npm_config_onnxruntime_node_install_cuda",
      "npm_config_omit",
      "npm_config_include",
      "npm_config_only",
      "npm_config_production",
      "npm_config_dev",
      "npm_config_optional",
      "npm_config_ignore_scripts",
      "npm_config_legacy_peer_deps",
      "npm_config_strict_peer_deps",
      "npm_config_os",
      "npm_config_cpu",
      "npm_config_libc",
      "npm_config_engine_strict",
      "npm_config_bin_links",
      "npm_config_save_optional",
      "npm_config_workspaces",
      "npm_config_workspace",
      "npm_config_include_workspace_root",
    ]);

    const installEnvEntries = [];
    const rcEnvEntries = [];
    for (const [rawKey, rawVal] of Object.entries(process.env)) {
      const lower = rawKey.toLowerCase();
      const val = rawVal ?? "";
      if (lower === "npm_config_location" && val.trim().toLowerCase() === "global") {
        process.exit(1);
      }
      if (UNSAFE_TRUTHY_KEYS.has(lower)) {
        const norm = val.trim().toLowerCase();
        if (norm !== "" && norm !== "false" && norm !== "0") {
          process.exit(1);
        }
      }
      if (RC_ENV_KEYS.has(lower) && val !== "") {
        rcEnvEntries.push([lower, rawKey, val]);
      }
      if (INSTALL_ENV_KEYS.has(lower)) {
        installEnvEntries.push([lower, rawKey, val]);
      }
    }
    const sortEntries = (a, b) => (
      a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    );
    installEnvEntries.sort(sortEntries);
    rcEnvEntries.sort(sortEntries);

    const hash = crypto.createHash("sha256");
    const addField = (label, value) => {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
      hash.update(label);
      hash.update("\0");
      hash.update(String(buf.length));
      hash.update("\0");
      hash.update(buf);
      hash.update("\0");
    };
    const addRegularFile = (label, filePath) => {
      let stat;
      try {
        stat = fs.lstatSync(filePath);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          addField(label, "<missing>");
          return;
        }
        throw err;
      }
      if (!stat.isFile()) {
        throw new Error(`Unsupported non-regular file: ${filePath}`);
      }
      addField(label, "file");
      addField(`${label}:data`, fs.readFileSync(filePath));
    };
    const addDirectoryTree = (label, dirPath) => {
      let stat;
      try {
        stat = fs.lstatSync(dirPath);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          addField(label, "<missing>");
          return;
        }
        throw err;
      }
      if (!stat.isDirectory()) {
        throw new Error(`Unsupported non-directory path: ${dirPath}`);
      }
      addField(label, "dir");
      const walk = (absDir, relPrefix) => {
        const names = fs.readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const name of names) {
          const absChild = path.join(absDir, name);
          const relChild = relPrefix ? `${relPrefix}/${name}` : name;
          const childStat = fs.lstatSync(absChild);
          if (childStat.isDirectory()) {
            addField(`${label}:d:${relChild}`, "dir");
            walk(absChild, relChild);
          } else if (childStat.isFile()) {
            addField(`${label}:f:${relChild}`, fs.readFileSync(absChild));
          } else {
            throw new Error(`Unsupported non-regular entry in ${label}: ${relChild}`);
          }
        }
      };
      walk(dirPath, "");
    };

    addField("v", "3");
    addField("lock", fs.readFileSync("package-lock.json"));
    addRegularFile("pkg", "package.json");
    addRegularFile("npmrc", ".npmrc");
    addRegularFile("effective:userconfig", parsedRcPaths.userconfig);
    addRegularFile("effective:globalconfig", parsedRcPaths.globalconfig);
    for (const [lower, , val] of rcEnvEntries) {
      addRegularFile(`rc:${lower}`, val);
    }
    addDirectoryTree("patches", "patches");
    addField("node", process.version);
    addField("npm", npmVer);
    addField("uname", unameSm);
    addField("cuda", cudaCfg);
    addField("qoder", qoderSkip);
    for (const [, rawKey, val] of installEnvEntries) {
      addField(`env:${rawKey}`, val);
    }
    addRegularFile("script", scriptPath);
    process.stdout.write(hash.digest("hex"));
  ' "$SCRIPT_PATH_FOR_NODE" "$npm_ver" "$npm_rc_paths" "$uname_sm" "$npm_config_onnxruntime_node_install_cuda" "$QODER_SKIP_DOWNLOAD"
}

STAMP_HASH=""
if [ -f package-lock.json ]; then
  STAMP_HASH="$(compute_stamp || true)"
fi

if [ "$FORCE_INSTALL" != "1" ] && [ -n "$STAMP_HASH" ] && [ -f node_modules/.package-lock.json ] && [ -f "$STAMP_FILE" ]; then
  existing_stamp="$(tr -d '\r\n' < "$STAMP_FILE" 2>/dev/null || true)"
  if [ -n "$existing_stamp" ] && [ "$existing_stamp" = "$STAMP_HASH" ]; then
    echo "Skipping npm ci in ${WORKDIR}: unchanged node_modules matches stamp (${STAMP_HASH})"
    if needs_node_datachannel_repair; then
      run_node_datachannel_repair "with matching ci stamp"
    fi
    exit 0
  fi
fi

# Never leave a stale stamp behind if a fresh install fails partway through.
rm -f "$STAMP_FILE"

attempt=1
while true; do
  echo "npm ci attempt ${attempt}/${MAX_ATTEMPTS} in ${WORKDIR}"
  if [ "$attempt" -eq 1 ]; then
    if npm ci \
      --prefer-offline \
      --no-audit \
      --no-fund \
      --fetch-retries=5 \
      --fetch-retry-factor=2 \
      --fetch-retry-mintimeout=2000 \
      --fetch-retry-maxtimeout=30000; then
      break
    fi
  else
    # Drop --prefer-offline on retries so a stale or corrupt cache entry can self-heal.
    if npm ci \
      --no-audit \
      --no-fund \
      --fetch-retries=5 \
      --fetch-retry-factor=2 \
      --fetch-retry-mintimeout=2000 \
      --fetch-retry-maxtimeout=30000; then
      break
    fi
  fi

  if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    echo "npm ci failed after ${MAX_ATTEMPTS} attempts in ${WORKDIR}" >&2
    exit 1
  fi

  sleep_for=$(( attempt * 5 ))
  echo "npm ci failed in ${WORKDIR}; retrying in ${sleep_for}s..." >&2
  sleep "$sleep_for"
  attempt=$(( attempt + 1 ))
done

if needs_node_datachannel_repair; then
  run_node_datachannel_repair "after npm ci"
fi

if [ -n "$STAMP_HASH" ] && [ -f package-lock.json ] && [ -d node_modules ] && [ -f node_modules/.package-lock.json ]; then
  stamp_tmp="node_modules/.imcodes-ci-npm-stamp.tmp.$$"
  if printf '%s\n' "$STAMP_HASH" > "$stamp_tmp" && mv -f "$stamp_tmp" "$STAMP_FILE"; then
    :
  else
    rm -f "$stamp_tmp"
  fi
fi
