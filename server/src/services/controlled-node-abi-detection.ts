import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_GLIBC217,
  CONTROLLED_NODE_ABI_MODERN,
  CONTROLLED_NODE_ABI_PROFILES,
  type ControlledNodeAbiProfile,
} from '../../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_ARCH_ARM64,
  CONTROLLED_NODE_ARCH_ARMV7,
  CONTROLLED_NODE_ARCH_X64,
  type ControlledNodeArtifactArch,
} from '../../../shared/controlled-node-artifacts.js';
import { replaceLiteralPlaceholders } from '../../../shared/template-replace.js';

/** Runs before any executable download. Linux only; macOS/Windows keep their original paths. */
export function linuxControlledNodeAbiDetectionScript(
  forcedProfile?: ControlledNodeAbiProfile,
  expectedArch?: ControlledNodeArtifactArch,
): string {
  if (forcedProfile === CONTROLLED_NODE_ABI_EDGE) {
    const linuxArchGuard = expectedArch === CONTROLLED_NODE_ARCH_X64
      || expectedArch === CONTROLLED_NODE_ARCH_ARM64
      || expectedArch === CONTROLLED_NODE_ARCH_ARMV7
      ? String.raw`
    [ "$imcodes_host_arch" = '${expectedArch}' ] || {
      echo "IM.codes: this command installs the Linux ${expectedArch} build, but this machine is $imcodes_host_arch." >&2
      exit 1
    }`
      : '';
    return String.raw`
  imcodes_abi='${CONTROLLED_NODE_ABI_EDGE}'
  if [ "$imcodes_host_os" = linux ]; then
    case "$(uname -m)" in
      x86_64|amd64) imcodes_host_arch=${CONTROLLED_NODE_ARCH_X64} ;;
      aarch64|arm64) imcodes_host_arch=${CONTROLLED_NODE_ARCH_ARM64} ;;
      armv7*|armv8l|armhf|arm) imcodes_host_arch=${CONTROLLED_NODE_ARCH_ARMV7} ;;
      *) echo "IM.codes: unsupported Linux architecture $(uname -m)." >&2; exit 1 ;;
    esac${linuxArchGuard}
  fi
`;
  }
  const { GLIBC217: compat, MODERN: modern } = CONTROLLED_NODE_ABI_PROFILES;
  return replaceLiteralPlaceholders(String.raw`
  imcodes_abi='__MODERN__'
  if [ "$imcodes_host_os" = linux ]; then
    [ "$(uname -m)" = x86_64 ] || { echo "IM.codes: Linux controlled nodes require x86_64." >&2; exit 1; }
    imcodes_ver_at_least() {
      awk -v got="$1" -v minimum="$2" 'BEGIN {
        if (got !~ /^[0-9]+(\.[0-9]+)+$/) exit 1
        n=split(got,a,"."); m=split(minimum,b,".")
        for(i=1;i<=n || i<=m;i++) { if(a[i]+0>b[i]+0) exit 0; if(a[i]+0<b[i]+0) exit 1 }
        exit 0
      }'
    }
    imcodes_glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '$1=="glibc" {print $2}')
    imcodes_kernel=$(uname -r | cut -d- -f1)
    imcodes_libstdcpp=''
    for imcodes_lib in /lib64/libstdc++.so.6 /usr/lib64/libstdc++.so.6 /usr/lib/x86_64-linux-gnu/libstdc++.so.6; do
      if [ -r "$imcodes_lib" ]; then imcodes_libstdcpp=$imcodes_lib; break; fi
    done
    [ -n "$imcodes_libstdcpp" ] || { echo "IM.codes: libstdc++ could not be inspected." >&2; exit 1; }
    imcodes_glibcxx=$(LC_ALL=C grep -ao 'GLIBCXX_[0-9]*\.[0-9]*\.[0-9]*' "$imcodes_libstdcpp" | sort -Vu | tail -n 1 | cut -d_ -f2)
    imcodes_ver_at_least "$imcodes_glibc" '__MIN_GLIBC__' &&
      imcodes_ver_at_least "$imcodes_kernel" '__MIN_KERNEL__' &&
      imcodes_ver_at_least "$imcodes_glibcxx" '__MIN_GLIBCXX__' || {
      echo "IM.codes: this machine is below the supported Linux x64 ABI minimum." >&2; exit 1;
    }
    if ! imcodes_ver_at_least "$imcodes_glibc" '__MODERN_GLIBC__' ||
       ! imcodes_ver_at_least "$imcodes_kernel" '__MODERN_KERNEL__' ||
       ! imcodes_ver_at_least "$imcodes_glibcxx" '__MODERN_GLIBCXX__'; then
      imcodes_abi='__COMPAT__'
    fi
    __FORCE_COMPAT__
    if [ "$imcodes_abi" = '__COMPAT__' ]; then
      # The legacy SELinux-safe watchdog uses a unit-owned standard-library sender.
      # Ignore Python environment/site hooks and never import from the caller's cwd.
      imcodes_python=''
      for imcodes_candidate in /usr/bin/python3 /usr/bin/python; do
        if [ -x "$imcodes_candidate" ]; then imcodes_python=$imcodes_candidate; break; fi
      done
      [ -n "$imcodes_python" ] && (cd /; "$imcodes_python" -E -S -c 'import socket') || {
        echo "IM.codes: the compatibility profile requires system Python (2.7 or 3) with socket." >&2; exit 1;
      }
      command -v curl >/dev/null 2>&1 || {
        echo "IM.codes: the compatibility profile requires curl for response ABI verification." >&2; exit 1;
      }
    fi
  fi
`, [
    ['__FORCE_COMPAT__', forcedProfile === CONTROLLED_NODE_ABI_GLIBC217 ? `imcodes_abi='${CONTROLLED_NODE_ABI_GLIBC217}'` : ''],
    ['__MODERN__', CONTROLLED_NODE_ABI_MODERN],
    ['__COMPAT__', CONTROLLED_NODE_ABI_GLIBC217],
    ['__MIN_GLIBC__', compat.minimumGlibc],
    ['__MIN_KERNEL__', compat.minimumKernel],
    ['__MIN_GLIBCXX__', compat.minimumGlibcxx],
    ['__MODERN_GLIBC__', modern.minimumGlibc],
    ['__MODERN_KERNEL__', modern.minimumKernel],
    ['__MODERN_GLIBCXX__', modern.minimumGlibcxx],
  ]);
}
