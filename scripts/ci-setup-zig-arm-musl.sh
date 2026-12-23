#!/usr/bin/env bash
set -euo pipefail

# Sets up a pure musl ARMv7 C cross-compiler using Zig so bundled C dependencies
# (such as libjpeg-turbo via turbojpeg-sys) compile against musl headers with
# ARMv7-A + NEON (Cortex-A5 compatible, no IDIV) instead of glibc headers or ARMv6.

ZIG_VERSION="${ZIG_VERSION:-0.13.0}"
ZIG_SHA256="${ZIG_SHA256:-d45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea}"
WORK_ROOT="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zig-arm-musl"
ZIG_CACHE_DIR="${ZIG_CACHE_DIR:-${WORK_ROOT}}"
WRAPPER_DIR="${WORK_ROOT}/bin"
mkdir -p "${WRAPPER_DIR}"

ZIG_CONNECT_TIMEOUT="${ZIG_CONNECT_TIMEOUT:-15}"
ZIG_MAX_TIME="${ZIG_MAX_TIME:-90}"
ZIG_SPEED_LIMIT="${ZIG_SPEED_LIMIT:-65536}"
ZIG_SPEED_TIME="${ZIG_SPEED_TIME:-15}"
ZIG_LOCK_TIMEOUT="${ZIG_LOCK_TIMEOUT:-120}"
ZIG_COMMUNITY_MIRRORS_URL="${ZIG_COMMUNITY_MIRRORS_URL-https://ziglang.org/download/community-mirrors.txt}"

TMP_ARCHIVE=""
STAGE_DIR=""
cleanup_tmp() {
  if [ -n "${TMP_ARCHIVE}" ]; then
    rm -f "${TMP_ARCHIVE}"
  fi
  if [ -n "${STAGE_DIR}" ]; then
    rm -rf "${STAGE_DIR}"
  fi
}
trap cleanup_tmp EXIT

is_valid_zig_dir() {
  local dir="$1"
  [ -x "${dir}/zig" ] && [ "$("${dir}/zig" version 2>/dev/null || true)" = "${ZIG_VERSION}" ]
}

# Serialize cache validation, invalid/dangling/file removal, and atomic rename under an
# OS kernel flock(2) on the ZIG_CACHE_DIR directory fd. No lock file or directory is ever
# created inside ZIG_CACHE_DIR, and the kernel releases the lock immediately on any exit
# including SIGTERM/SIGKILL.
run_with_cache_lock() {
  local mode="$1"
  local cache_dir="$2"
  local target_dir="$3"
  local staged_dir="${4:-}"
  python3 - "$mode" "$cache_dir" "$target_dir" "$staged_dir" "$ZIG_VERSION" "$ZIG_LOCK_TIMEOUT" <<'PY'
import errno
import fcntl
import os
import shutil
import subprocess
import sys
import time

mode, cache_dir, target_dir, staged_dir, zig_version, timeout_raw = sys.argv[1:7]
timeout_s = max(0.0, float(timeout_raw))

def is_valid(path: str) -> bool:
    zig_bin = os.path.join(path, "zig")
    if not (os.path.isfile(zig_bin) and os.access(zig_bin, os.X_OK)):
        return False
    try:
        proc = subprocess.run([zig_bin, "version"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0 and proc.stdout.strip() == zig_version

def remove_entry(path: str) -> None:
    if os.path.islink(path):
        # Remove only the symlink entry without following it.
        os.unlink(path)
    elif os.path.lexists(path):
        if os.path.isdir(path):
            shutil.rmtree(path)
        else:
            os.unlink(path)

dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
lock_fd = os.open(cache_dir, dir_flags)
try:
    deadline = time.monotonic() + timeout_s
    while True:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError as exc:
            if exc.errno not in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                raise
            if time.monotonic() >= deadline:
                sys.stderr.write(f"Error: timed out waiting for Zig cache lock on {cache_dir}\n")
                sys.exit(1)
            time.sleep(0.05)

    if is_valid(target_dir):
        print("reused")
        sys.exit(0)

    if os.path.islink(target_dir) or os.path.lexists(target_dir):
        sys.stderr.write(f"Removing invalid or mismatched Zig cache entry {target_dir}\n")
        remove_entry(target_dir)

    if mode == "publish":
        os.rename(staged_dir, target_dir)
        print("installed")
    elif mode == "cleanup-or-reuse":
        print("cleaned")
    else:
        sys.stderr.write(f"Error: unknown cache lock mode: {mode}\n")
        sys.exit(2)
finally:
    os.close(lock_fd)
PY
}

ZIG_BIN="$(command -v zig || true)"
if [ -z "${ZIG_BIN}" ] || [ "$("${ZIG_BIN}" version 2>/dev/null || true)" != "${ZIG_VERSION}" ]; then
  mkdir -p "${ZIG_CACHE_DIR}"
  TARBALL_NAME="zig-linux-x86_64-${ZIG_VERSION}.tar.xz"
  ZIG_DIR="${ZIG_CACHE_DIR}/zig-linux-x86_64-${ZIG_VERSION}"

  if is_valid_zig_dir "${ZIG_DIR}"; then
    echo "Reusing cached Zig ${ZIG_VERSION} from ${ZIG_DIR}"
  else
    declare -a MIRROR_URLS=()

    add_mirror() {
      local raw="${1:-}"
      raw="${raw//$'\r'/}"
      raw="${raw#"${raw%%[![:space:]]*}"}"
      raw="${raw%"${raw##*[![:space:]]}"}"
      [ -z "${raw}" ] && return 0
      case "${raw}" in
        \#*) return 0 ;;
        https://*) ;;
        *) return 0 ;;
      esac
      while [[ "${raw}" == */ ]]; do
        raw="${raw%/}"
      done
      case "${raw}" in
        https://?*) ;;
        *) return 0 ;;
      esac
      local full_url="${raw}/${TARBALL_NAME}"
      local existing_url=""
      for existing_url in ${MIRROR_URLS[@]+"${MIRROR_URLS[@]}"}; do
        if [ "${existing_url}" = "${full_url}" ]; then
          return 0
        fi
      done
      MIRROR_URLS+=("${full_url}")
    }

    verify_sha256() {
      local expected_sha="$1"
      local archive_path="$2"
      if command -v sha256sum >/dev/null 2>&1; then
        echo "${expected_sha}  ${archive_path}" | sha256sum -c -
      elif command -v shasum >/dev/null 2>&1; then
        echo "${expected_sha}  ${archive_path}" | shasum -a 256 -c -
      else
        echo "Error: neither sha256sum nor shasum is available to verify ${archive_path}" >&2
        return 1
      fi
    }

    if [ -n "${ZIG_MIRROR_URLS:-}" ]; then
      while IFS= read -r mirror_line || [ -n "${mirror_line}" ]; do
        mirror_line="${mirror_line//$'\r'/}"
        mirror_trimmed="${mirror_line#"${mirror_line%%[![:space:]]*}"}"
        case "${mirror_trimmed}" in
          ""|\#*) continue ;;
        esac
        for mirror_token in ${mirror_trimmed}; do
          add_mirror "${mirror_token}"
        done
      done <<< "${ZIG_MIRROR_URLS}"
    fi

    DEFAULT_ZIG_MIRRORS=(
      "https://pkg.hexops.org/zig"
      "https://ziglang.freetls.fastly.net"
      "https://zig.linus.dev/zig"
      "https://zig.squirl.dev"
      "https://pkg.earth/zig"
    )
    for mirror_base in ${DEFAULT_ZIG_MIRRORS[@]+"${DEFAULT_ZIG_MIRRORS[@]}"}; do
      add_mirror "${mirror_base}"
    done

    if [ -n "${ZIG_COMMUNITY_MIRRORS_URL}" ]; then
      case "${ZIG_COMMUNITY_MIRRORS_URL}" in
        https://*)
          COMMUNITY_LIST="$(curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 5 --max-time 10 "${ZIG_COMMUNITY_MIRRORS_URL}" 2>/dev/null || true)"
          if [ -n "${COMMUNITY_LIST}" ]; then
            while IFS= read -r mirror_line || [ -n "${mirror_line}" ]; do
              add_mirror "${mirror_line}"
            done <<< "${COMMUNITY_LIST}"
          fi
          ;;
        *)
          echo "Ignoring non-HTTPS ZIG_COMMUNITY_MIRRORS_URL: ${ZIG_COMMUNITY_MIRRORS_URL}" >&2
          ;;
      esac
    fi

    add_mirror "https://ziglang.org/download/${ZIG_VERSION}"

    DOWNLOAD_SUCCEEDED=0
    declare -a FAILURE_REASONS=()

    for url in ${MIRROR_URLS[@]+"${MIRROR_URLS[@]}"}; do
      TMP_ARCHIVE="$(mktemp "${WORK_ROOT}/zig-download.tar.xz.XXXXXX")"
      echo "Downloading Zig ${ZIG_VERSION} from ${url}"
      if ! curl -fsSL --proto '=https' --proto-redir '=https' \
        --connect-timeout "${ZIG_CONNECT_TIMEOUT}" \
        --max-time "${ZIG_MAX_TIME}" \
        --speed-limit "${ZIG_SPEED_LIMIT}" \
        --speed-time "${ZIG_SPEED_TIME}" \
        "${url}" -o "${TMP_ARCHIVE}"; then
        echo "Warning: download failed from ${url}, trying next mirror" >&2
        FAILURE_REASONS+=("${url}: download failed")
        rm -f "${TMP_ARCHIVE}"
        TMP_ARCHIVE=""
        continue
      fi

      if ! verify_sha256 "${ZIG_SHA256}" "${TMP_ARCHIVE}"; then
        echo "Warning: SHA-256 verification failed for ${url}, discarding and trying next mirror" >&2
        FAILURE_REASONS+=("${url}: sha256 mismatch")
        rm -f "${TMP_ARCHIVE}"
        TMP_ARCHIVE=""
        continue
      fi

      STAGE_DIR="$(mktemp -d "${ZIG_CACHE_DIR}/.zig-stage.XXXXXX")"
      if ! tar -xJf "${TMP_ARCHIVE}" -C "${STAGE_DIR}"; then
        echo "Warning: extraction failed for ${url}, trying next mirror" >&2
        FAILURE_REASONS+=("${url}: extraction failed")
        rm -rf "${STAGE_DIR}"
        STAGE_DIR=""
        rm -f "${TMP_ARCHIVE}"
        TMP_ARCHIVE=""
        continue
      fi

      STAGED_ZIG_DIR="${STAGE_DIR}/zig-linux-x86_64-${ZIG_VERSION}"
      if ! is_valid_zig_dir "${STAGED_ZIG_DIR}"; then
        echo "Warning: extracted Zig binary missing or version mismatch from ${url}, trying next mirror" >&2
        FAILURE_REASONS+=("${url}: invalid extracted toolchain")
        rm -rf "${STAGE_DIR}"
        STAGE_DIR=""
        rm -f "${TMP_ARCHIVE}"
        TMP_ARCHIVE=""
        continue
      fi

      PUBLISH_OUT="$(run_with_cache_lock publish "${ZIG_CACHE_DIR}" "${ZIG_DIR}" "${STAGED_ZIG_DIR}")"
      if [ "${PUBLISH_OUT}" = "reused" ]; then
        echo "Reusing concurrently installed Zig ${ZIG_VERSION} from ${ZIG_DIR}"
      else
        echo "Installed Zig ${ZIG_VERSION} from ${url} into ${ZIG_DIR}"
      fi
      rm -rf "${STAGE_DIR}"
      STAGE_DIR=""
      rm -f "${TMP_ARCHIVE}"
      TMP_ARCHIVE=""
      DOWNLOAD_SUCCEEDED=1
      break
    done

    if [ "${DOWNLOAD_SUCCEEDED}" -ne 1 ]; then
      CLEANUP_OUT="$(run_with_cache_lock cleanup-or-reuse "${ZIG_CACHE_DIR}" "${ZIG_DIR}" || true)"
      if [ "${CLEANUP_OUT}" = "reused" ]; then
        DOWNLOAD_SUCCEEDED=1
        echo "Reusing concurrently installed Zig ${ZIG_VERSION} from ${ZIG_DIR}"
      fi
    fi

    if [ "${DOWNLOAD_SUCCEEDED}" -ne 1 ]; then
      echo "Error: failed to download and verify Zig ${ZIG_VERSION} from all ${#MIRROR_URLS[@]} mirrors:" >&2
      for reason in ${FAILURE_REASONS[@]+"${FAILURE_REASONS[@]}"}; do
        echo "  - ${reason}" >&2
      done
      exit 1
    fi
  fi
  ZIG_BIN="${ZIG_DIR}/zig"
fi

cat > "${WRAPPER_DIR}/arm-musl-cc" <<EOF
#!/usr/bin/env python3
import os, sys
filtered = [a for a in sys.argv[1:] if not a.startswith("--target=")]
os.execv("${ZIG_BIN}", ["${ZIG_BIN}", "cc", "-target", "arm-linux-musleabihf"] + filtered)
EOF
chmod +x "${WRAPPER_DIR}/arm-musl-cc"

cat > "${WRAPPER_DIR}/arm-musl-c++" <<EOF
#!/usr/bin/env python3
import os, sys
filtered = [a for a in sys.argv[1:] if not a.startswith("--target=")]
os.execv("${ZIG_BIN}", ["${ZIG_BIN}", "c++", "-target", "arm-linux-musleabihf"] + filtered)
EOF
chmod +x "${WRAPPER_DIR}/arm-musl-c++"

cat > "${WRAPPER_DIR}/arm-musl-ar" <<EOF
#!/bin/sh
exec "${ZIG_BIN}" ar "\$@"
EOF
chmod +x "${WRAPPER_DIR}/arm-musl-ar"

TOOLCHAIN_FILE="${WORK_ROOT}/arm-musl-toolchain.cmake"
cat > "${TOOLCHAIN_FILE}" <<EOF
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR arm)
set(CMAKE_C_COMPILER "${WRAPPER_DIR}/arm-musl-cc")
set(CMAKE_CXX_COMPILER "${WRAPPER_DIR}/arm-musl-c++")
set(CMAKE_ASM_COMPILER "${WRAPPER_DIR}/arm-musl-cc")
set(CMAKE_AR "${WRAPPER_DIR}/arm-musl-ar")
set(CMAKE_SIZEOF_VOID_P 4)
set(CMAKE_C_SIZEOF_DATA_PTR 4)
set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)
EOF

if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "CC_armv7_unknown_linux_musleabihf=${WRAPPER_DIR}/arm-musl-cc"
    echo "CXX_armv7_unknown_linux_musleabihf=${WRAPPER_DIR}/arm-musl-c++"
    echo "AR_armv7_unknown_linux_musleabihf=${WRAPPER_DIR}/arm-musl-ar"
    echo "CFLAGS_armv7_unknown_linux_musleabihf=-mcpu=cortex_a5"
    echo "CXXFLAGS_armv7_unknown_linux_musleabihf=-mcpu=cortex_a5"
    echo "CMAKE_TOOLCHAIN_FILE_armv7_unknown_linux_musleabihf=${TOOLCHAIN_FILE}"
    echo "CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_LINKER=${WRAPPER_DIR}/arm-musl-cc"
    echo "CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_RUSTFLAGS=-C link-self-contained=no"
  } >> "${GITHUB_ENV}"
fi

echo "Configured Zig ${ZIG_VERSION} ARMv7 musl toolchain at ${WRAPPER_DIR}"
