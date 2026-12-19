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
  local npm_ver uname_sm
  npm_ver="$(npm -v 2>/dev/null | tr -d '\r\n' || true)"
  if [ -z "$npm_ver" ]; then
    return 1
  fi
  uname_sm="$(uname -sm 2>/dev/null | tr -d '\r\n' || printf '%s %s' "${OS:-unknown}" "${PROCESSOR_ARCHITECTURE:-unknown}")"
  node -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const [scriptPath, npmVer, unameSm, cudaCfg, qoderSkip] = process.argv.slice(1);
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
    addField("v", "1");
    addField("lock", fs.readFileSync("package-lock.json"));
    addField("pkg", fs.existsSync("package.json") ? fs.readFileSync("package.json") : "<missing>");
    addField("node", process.version);
    addField("npm", npmVer);
    addField("uname", unameSm);
    addField("cuda", cudaCfg);
    addField("qoder", qoderSkip);
    addField("script", fs.readFileSync(scriptPath));
    process.stdout.write(hash.digest("hex"));
  ' "$SCRIPT_PATH_FOR_NODE" "$npm_ver" "$uname_sm" "$npm_config_onnxruntime_node_install_cuda" "$QODER_SKIP_DOWNLOAD"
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
