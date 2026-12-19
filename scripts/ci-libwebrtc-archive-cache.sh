#!/usr/bin/env bash
# Shared local-cache + retry helper for immutable libwebrtc SDK archives.
#
# Subcommands:
#   fetch <lock-json> <download-dir> <tag> <repository> <asset>
#     1. Validates expected sha256 from <lock-json> and rejects path-unsafe asset names.
#     2. Reuses <download-dir>/<asset> if already present with matching sha256.
#     3. Else checks $IMCODES_LIBWEBRTC_ARCHIVE_CACHE/<asset>; copies atomically only on exact sha256 match.
#     4. Else downloads via `gh release download` with bounded retries (default 3 attempts; backoff 5s, 15s).
#
#   store <lock-json> <archive-path> <asset>
#     Atomically persists a verified archive into $IMCODES_LIBWEBRTC_ARCHIVE_CACHE/<asset>
#     using a unique temp file + `mv -f`. Skips silently when the env var is unset/empty,
#     and warns without failing when the cache directory is missing/unwritable/read-only.
set -euo pipefail

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    node -e "const fs=require('node:fs'),c=require('node:crypto');const h=c.createHash('sha256');const s=fs.createReadStream(process.argv[1]);s.on('data',d=>h.update(d));s.on('end',()=>console.log(h.digest('hex')));s.on('error',e=>{console.error(e);process.exit(1);});" "$file"
  fi
}

read_expected_sha() {
  local lock="$1"
  local sha
  sha="$(node -p "const d=require(require('node:path').resolve(process.argv[1]));String(d.sha256||'').trim().toLowerCase()" "$lock")"
  if [[ ! "$sha" =~ ^[0-9a-f]{64}$ ]]; then
    echo "::error::missing or invalid sha256 in $lock" >&2
    return 1
  fi
  printf '%s\n' "$sha"
}

validate_asset_name() {
  local asset="$1"
  if [ -z "$asset" ] || [[ "$asset" == */* ]] || [[ "$asset" == *\\* ]] || [ "$asset" = "." ] || [ "$asset" = ".." ]; then
    echo "::error::unsafe libwebrtc asset name: $asset" >&2
    return 1
  fi
}

atomic_copy_verified() {
  local src="$1"
  local dest_dir="$2"
  local asset="$3"
  local expected_sha="$4"
  local dest="$dest_dir/$asset"
  local tmp=""
  cleanup_tmp() {
    if [ -n "$tmp" ] && [ -e "$tmp" ]; then
      rm -f "$tmp" || true
    fi
  }
  tmp="$(mktemp "$dest_dir/.${asset}.tmp.XXXXXX" 2>/dev/null || printf '%s/.%s.tmp.%s.%s' "$dest_dir" "$asset" "$$" "${RANDOM:-0}")"
  if ! cp "$src" "$tmp"; then
    cleanup_tmp
    return 1
  fi
  local copied_sha
  if ! copied_sha="$(sha256_file "$tmp")"; then
    cleanup_tmp
    return 1
  fi
  if [ "$copied_sha" != "$expected_sha" ]; then
    cleanup_tmp
    return 1
  fi
  if ! mv -f "$tmp" "$dest"; then
    cleanup_tmp
    return 1
  fi
  return 0
}

cmd_fetch() {
  if [ "$#" -ne 5 ]; then
    echo "usage: $0 fetch <lock-json> <download-dir> <tag> <repository> <asset>" >&2
    exit 2
  fi
  local lock="$1"
  local download_dir="$2"
  local tag="$3"
  local repository="$4"
  local asset="$5"

  validate_asset_name "$asset"
  local expected_sha
  expected_sha="$(read_expected_sha "$lock")"
  mkdir -p "$download_dir"
  local target="$download_dir/$asset"

  # 1. Existing file in download_dir (e.g. from actions/cache@v4).
  if [ -f "$target" ]; then
    local existing_sha
    existing_sha="$(sha256_file "$target" || true)"
    if [ "$existing_sha" = "$expected_sha" ]; then
      echo "libwebrtc-cache: reusing verified $target"
      return 0
    fi
    echo "::warning::existing archive $target sha256 mismatch (got ${existing_sha:-unreadable}, expected $expected_sha); discarding" >&2
    rm -f "$target"
  fi

  # 2. Optional host-local archive cache (IMCODES_LIBWEBRTC_ARCHIVE_CACHE).
  local cache_dir="${IMCODES_LIBWEBRTC_ARCHIVE_CACHE:-}"
  if [ -n "$cache_dir" ]; then
    local cached="$cache_dir/$asset"
    if [ -f "$cached" ]; then
      local cached_sha
      cached_sha="$(sha256_file "$cached" || true)"
      if [ "$cached_sha" = "$expected_sha" ]; then
        if atomic_copy_verified "$cached" "$download_dir" "$asset" "$expected_sha"; then
          echo "libwebrtc-cache: hit $cached (sha256 verified)"
          return 0
        fi
        echo "::warning::failed to copy verified archive from $cached; falling back to download" >&2
      else
        echo "::warning::local cache $cached sha256 mismatch (got ${cached_sha:-unreadable}, expected $expected_sha); falling back to download" >&2
      fi
    else
      echo "libwebrtc-cache: miss ($cached not found); falling back to download"
    fi
  fi

  # 3. Remote release download with bounded retries.
  local max_attempts="${IMCODES_LIBWEBRTC_DOWNLOAD_RETRIES:-3}"
  if [[ ! "$max_attempts" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::invalid IMCODES_LIBWEBRTC_DOWNLOAD_RETRIES: $max_attempts" >&2
    return 1
  fi
  local backoffs=(5 15)
  local attempt=1
  while true; do
    echo "libwebrtc-cache: downloading $asset from $repository@$tag (attempt ${attempt}/${max_attempts})"
    local rc=0
    gh release download "$tag" --repo "$repository" --pattern "$asset" \
      --dir "$download_dir" --clobber || rc=$?
    if [ "$rc" -eq 0 ]; then
      return 0
    fi
    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "::error::gh release download failed for $asset after ${max_attempts} attempts (last exit ${rc})" >&2
      return "$rc"
    fi
    local delay="${backoffs[$((attempt - 1))]:-15}"
    if [ "${IMCODES_LIBWEBRTC_RETRY_SLEEP_OVERRIDE+x}" = "x" ]; then
      delay="$IMCODES_LIBWEBRTC_RETRY_SLEEP_OVERRIDE"
    fi
    echo "::warning::gh release download failed for $asset (exit ${rc}); retrying in ${delay}s" >&2
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

cmd_store() {
  if [ "$#" -ne 3 ]; then
    echo "usage: $0 store <lock-json> <archive-path> <asset>" >&2
    exit 2
  fi
  local lock="$1"
  local archive_path="$2"
  local asset="$3"
  local cache_dir="${IMCODES_LIBWEBRTC_ARCHIVE_CACHE:-}"
  if [ -z "$cache_dir" ]; then
    return 0
  fi
  validate_asset_name "$asset" || return 0
  if [ ! -f "$archive_path" ]; then
    echo "::warning::libwebrtc-cache: source archive $archive_path not found; skipping store" >&2
    return 0
  fi
  local expected_sha
  expected_sha="$(read_expected_sha "$lock")" || return 0
  local actual_sha
  actual_sha="$(sha256_file "$archive_path" || true)"
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "::warning::libwebrtc-cache: refusing to store $archive_path with sha256 mismatch (got ${actual_sha:-unreadable}, expected $expected_sha)" >&2
    return 0
  fi
  if ! mkdir -p "$cache_dir" 2>/dev/null; then
    echo "::warning::libwebrtc-cache: cache dir $cache_dir is not creatable/writable; skipping store" >&2
    return 0
  fi
  local dest="$cache_dir/$asset"
  if [ -f "$dest" ]; then
    local dest_sha
    dest_sha="$(sha256_file "$dest" || true)"
    if [ "$dest_sha" = "$expected_sha" ]; then
      echo "libwebrtc-cache: $dest already up to date"
      return 0
    fi
  fi
  if atomic_copy_verified "$archive_path" "$cache_dir" "$asset" "$expected_sha" 2>/dev/null; then
    echo "libwebrtc-cache: stored verified archive at $dest"
  else
    echo "::warning::libwebrtc-cache: failed to write $dest (read-only or unwritable); skipping store" >&2
  fi
  return 0
}

subcmd="${1:-}"
shift || true
case "$subcmd" in
  fetch) cmd_fetch "$@" ;;
  store) cmd_store "$@" ;;
  *)
    echo "usage: $0 <fetch|store> ..." >&2
    exit 2
    ;;
esac
