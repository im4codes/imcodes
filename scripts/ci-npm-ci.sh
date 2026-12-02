#!/usr/bin/env bash
set -euo pipefail

WORKDIR="${1:-.}"
MAX_ATTEMPTS="${CI_NPM_CI_MAX_ATTEMPTS:-3}"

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

attempt=1
while true; do
  echo "npm ci attempt ${attempt}/${MAX_ATTEMPTS} in ${WORKDIR}"
  # --legacy-peer-deps avoids npm 10 (Node 22 CI) rejecting optional
  # peerDependencies missing from npm 11-generated lockfiles (e.g.
  # @opencode/sdk -> @anthropic-ai/claude-agent-sdk@0.3.301 vs ^0.3.330).
  if npm ci \
    --legacy-peer-deps \
    --fetch-retries=5 \
    --fetch-retry-factor=2 \
    --fetch-retry-mintimeout=2000 \
    --fetch-retry-maxtimeout=30000; then
    break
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

if [ -f package.json ] && grep -q '"node-datachannel"' package.json && [ ! -f node_modules/node-datachannel/package.json ]; then
  echo "WARNING: optional dependency node-datachannel is missing after npm ci; attempting best-effort repair..." >&2
  repair_root="$(pwd -W 2>/dev/null || printf '%s' "$PWD")"
  repair_attempt=1
  while [ "$repair_attempt" -le 2 ]; do
    if node src/util/node-datachannel-repair.mjs "$repair_root" && [ -f node_modules/node-datachannel/package.json ]; then
      echo "node-datachannel repair succeeded on attempt ${repair_attempt}"
      break
    fi
    repair_attempt=$(( repair_attempt + 1 ))
  done
fi
