#!/usr/bin/env bash
set -euo pipefail

# Sets up a pure musl ARMv7 C cross-compiler using Zig so bundled C dependencies
# (such as libjpeg-turbo via turbojpeg-sys) compile against musl headers with
# ARMv7-A + NEON (Cortex-A5 compatible, no IDIV) instead of glibc headers or ARMv6.

ZIG_VERSION="${ZIG_VERSION:-0.13.0}"
ZIG_SHA256="${ZIG_SHA256:-d45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea}"
WORK_ROOT="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zig-arm-musl"
WRAPPER_DIR="${WORK_ROOT}/bin"
mkdir -p "${WRAPPER_DIR}"

ZIG_BIN="$(command -v zig || true)"
if [ -z "${ZIG_BIN}" ] || [ "$("${ZIG_BIN}" version 2>/dev/null || true)" != "${ZIG_VERSION}" ]; then
  ZIG_DIR="${WORK_ROOT}/zig-linux-x86_64-${ZIG_VERSION}"
  if [ ! -x "${ZIG_DIR}/zig" ]; then
    ARCHIVE="${WORK_ROOT}/zig-linux-x86_64-${ZIG_VERSION}.tar.xz"
    URL="https://ziglang.org/download/${ZIG_VERSION}/zig-linux-x86_64-${ZIG_VERSION}.tar.xz"
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 --max-time 180 "${URL}" -o "${ARCHIVE}"
    echo "${ZIG_SHA256}  ${ARCHIVE}" | sha256sum -c -
    tar -xJf "${ARCHIVE}" -C "${WORK_ROOT}"
    rm -f "${ARCHIVE}"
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
