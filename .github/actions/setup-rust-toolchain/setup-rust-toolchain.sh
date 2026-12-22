#!/usr/bin/env bash
# Shared setup/cache/retry helper for .github/actions/setup-rust-toolchain.
# Designed to run in Bash 3.2+ across Linux, macOS, and Windows Git Bash.
set -euo pipefail

unset RUSTUP_TOOLCHAIN || true

is_windows_shell() {
  case "$(uname -s 2>/dev/null || true)" in
    MINGW*|MSYS*|CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac
}

is_macos_arm64_host() {
  [ "$(uname -s 2>/dev/null || true)" = "Darwin" ] || return 1
  local machine_arch
  machine_arch="$(uname -m 2>/dev/null || true)"
  if [ "$machine_arch" = "arm64" ]; then
    return 0
  fi
  if command -v sysctl >/dev/null 2>&1; then
    [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = "1" ] && return 0
  fi
  return 1
}

has_broken_cargo_bin_proxy() {
  local proxy
  for proxy in "${CARGO_BIN_POSIX}/cargo" "${CARGO_BIN_POSIX}/rustc"; do
    if [ -L "$proxy" ] || [ -e "$proxy" ]; then
      if [ ! -x "${CARGO_BIN_POSIX}/rustup" ]; then
        return 0
      fi
    fi
  done
  return 1
}

is_native_rustup_binary() {
  local rustup_bin="$1"
  if ! is_macos_arm64_host; then
    return 0
  fi
  if ! command -v file >/dev/null 2>&1; then
    return 0
  fi
  local file_out
  file_out="$(file -b -L "$rustup_bin" 2>/dev/null || true)"
  # Defensively strip a leading "<path>: " prefix in case a `file` implementation ignores -b.
  file_out="${file_out#"$rustup_bin": }"
  case "$file_out" in
    *x86_64*)
      case "$file_out" in
        *arm64*) return 0 ;;
        *) return 1 ;;
      esac
      ;;
  esac
  return 0
}

is_usable_rustup() {
  local rustup_bin
  rustup_bin="$(command -v rustup 2>/dev/null || true)"
  if [ -z "$rustup_bin" ]; then
    return 1
  fi
  if has_broken_cargo_bin_proxy; then
    return 1
  fi
  if ! is_native_rustup_binary "$rustup_bin"; then
    return 1
  fi
  "$rustup_bin" --version >/dev/null 2>&1 || return 1
  return 0
}

clean_broken_rustup_proxies() {
  [ -d "$CARGO_BIN_POSIX" ] || return 0
  command -v readlink >/dev/null 2>&1 || return 0
  local entry name target
  for entry in "${CARGO_BIN_POSIX}"/*; do
    [ -L "$entry" ] && [ ! -e "$entry" ] || continue
    name="${entry##*/}"
    case "$name" in
      cargo|rustc|rustdoc|rustfmt|clippy-driver|cargo-clippy|cargo-fmt|cargo-miri|rls|rust-analyzer|rust-gdb|rust-gdbgui|rust-lldb)
        target="$(readlink "$entry" 2>/dev/null || true)"
        if [ "$target" = "rustup" ] || [ "$target" = "./rustup" ] || [ "$target" = "${CARGO_BIN_POSIX}/rustup" ]; then
          rm -f "$entry" || true
        fi
        ;;
    esac
  done
}

to_posix_path() {
  local p="${1:-}"
  if [ -z "$p" ]; then
    printf ''
    return 0
  fi
  if is_windows_shell && command -v cygpath >/dev/null 2>&1; then
    cygpath -u "$p"
  else
    printf '%s' "$p"
  fi
}

to_host_path() {
  local p="${1:-}"
  if [ -z "$p" ]; then
    printf ''
    return 0
  fi
  if is_windows_shell && command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$p"
  else
    printf '%s' "$p"
  fi
}

to_cache_path() {
  local p="${1:-}"
  if [ -z "$p" ]; then
    printf ''
    return 0
  fi
  if is_windows_shell && command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$p"
  else
    printf '%s' "$p"
  fi
}

is_dir_writable_or_creatable() {
  local dir="$1"
  if [ -d "$dir" ]; then
    [ -w "$dir" ] && return 0 || return 1
  fi
  local parent
  parent="$(dirname "$dir")"
  while [ "$parent" != "/" ] && [ "$parent" != "." ] && [ ! -d "$parent" ]; do
    parent="$(dirname "$parent")"
  done
  [ -d "$parent" ] && [ -w "$parent" ]
}

resolve_base_home_posix() {
  if is_windows_shell && [ -n "${USERPROFILE:-}" ]; then
    to_posix_path "$USERPROFILE"
    return 0
  fi
  printf '%s' "${HOME}"
}

resolve_homes() {
  local base_home_posix
  base_home_posix="$(resolve_base_home_posix)"

  local candidate_rustup=""
  if [ -n "${META_RUSTUP_HOME_HOST:-}" ]; then
    candidate_rustup="$(to_posix_path "$META_RUSTUP_HOME_HOST")"
  elif [ -n "${RUSTUP_HOME:-}" ]; then
    candidate_rustup="$(to_posix_path "$RUSTUP_HOME")"
  fi
  if [ -n "$candidate_rustup" ] && is_dir_writable_or_creatable "$candidate_rustup"; then
    RUSTUP_HOME_POSIX="$candidate_rustup"
  else
    RUSTUP_HOME_POSIX="${base_home_posix}/.rustup"
  fi

  local candidate_cargo=""
  if [ -n "${META_CARGO_HOME_HOST:-}" ]; then
    candidate_cargo="$(to_posix_path "$META_CARGO_HOME_HOST")"
  elif [ -n "${CARGO_HOME:-}" ]; then
    candidate_cargo="$(to_posix_path "$CARGO_HOME")"
  fi
  if [ -n "$candidate_cargo" ] && is_dir_writable_or_creatable "$candidate_cargo"; then
    CARGO_HOME_POSIX="$candidate_cargo"
  else
    CARGO_HOME_POSIX="${base_home_posix}/.cargo"
  fi

  RUSTUP_HOME_HOST="$(to_host_path "$RUSTUP_HOME_POSIX")"
  CARGO_HOME_HOST="$(to_host_path "$CARGO_HOME_POSIX")"
  RUSTUP_HOME_CACHE="$(to_cache_path "$RUSTUP_HOME_POSIX")"
  CARGO_BIN_POSIX="${CARGO_HOME_POSIX}/bin"
  CARGO_BIN_HOST="$(to_host_path "$CARGO_BIN_POSIX")"

  export RUSTUP_HOME="$RUSTUP_HOME_HOST"
  export CARGO_HOME="$CARGO_HOME_HOST"
  export PATH="${CARGO_BIN_POSIX}:${HOME}/.cargo/bin:${PATH}"
}

normalize_toolchain() {
  local tc="${1:-}"
  tc="$(printf '%s' "$tc" | tr -d '\r\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  if [ -z "$tc" ]; then
    tc="1.100.1"
  fi
  printf '%s' "$tc"
}

normalize_targets_lines() {
  local raw="${1:-}"
  if [ -z "${raw//[[:space:],]/}" ]; then
    return 0
  fi
  printf '%s\n' "$raw" | tr ',[:space:]' '\n' | sed '/^$/d' | LC_ALL=C sort -u
}

sleep_for_retry() {
  local attempt="$1"
  local raw_delays="${IMCODES_RUSTUP_RETRY_DELAYS:-5 10 20 30}"
  local delays=()
  local item
  for item in $raw_delays; do
    delays+=("$item")
  done
  if [ "${#delays[@]}" -eq 0 ]; then
    sleep 5
    return 0
  fi
  local idx=$(( attempt - 1 ))
  if [ "$idx" -ge "${#delays[@]}" ]; then
    idx=$(( ${#delays[@]} - 1 ))
  fi
  local delay="${delays[$idx]}"
  if [ "$delay" != "0" ] && [ -n "$delay" ]; then
    sleep "$delay"
  fi
}

run_with_optional_timeout() {
  local limit="${IMCODES_RUSTUP_ATTEMPT_TIMEOUT_SECONDS:-300}"
  case "$limit" in
    ''|*[!0-9]*) limit=300 ;;
  esac
  if [ "$limit" -gt 0 ] && command -v timeout >/dev/null 2>&1; then
    timeout --kill-after=15 "$limit" "$@"
  else
    "$@"
  fi
}

install_rustup_with_retry() {
  if is_usable_rustup; then
    return 0
  fi
  mkdir -p "$RUSTUP_HOME_POSIX" "$CARGO_HOME_POSIX" "$CARGO_BIN_POSIX"

  local max_attempts="${IMCODES_RUSTUP_MAX_ATTEMPTS:-5}"
  case "$max_attempts" in ''|*[!0-9]*|0) max_attempts=5 ;; esac

  local tmp_dir="${RUSTUP_HOME_POSIX}/tmp"
  local attempt=1
  local status=0
  while true; do
    rm -rf "$tmp_dir"
    mkdir -p "$tmp_dir"
    echo "usable rustup not found on PATH; bootstrapping rustup (attempt ${attempt}/${max_attempts})" >&2
    status=0
    if is_windows_shell; then
      local init_exe
      init_exe="$(to_posix_path "${RUNNER_TEMP:-$tmp_dir}")/rustup-init-$$-${attempt}.exe"
      if run_with_optional_timeout curl --proto '=https' --tlsv1.2 -fsSL -o "$init_exe" https://win.rustup.rs/x86_64; then
        if [ -s "$init_exe" ]; then
          RUSTUP_INIT_SKIP_PATH_CHECK=yes run_with_optional_timeout "$init_exe" -y --no-modify-path --profile minimal --default-toolchain none || status=$?
        else
          status=1
        fi
      else
        status=$?
      fi
      rm -f "$init_exe" || true
    else
      local init_sh="${tmp_dir}/rustup-init-$$-${attempt}.sh"
      if run_with_optional_timeout curl --proto '=https' --tlsv1.2 -fsSL -o "$init_sh" https://sh.rustup.rs; then
        if [ -s "$init_sh" ]; then
          clean_broken_rustup_proxies
          if is_macos_arm64_host && command -v arch >/dev/null 2>&1 && arch -arm64 true >/dev/null 2>&1; then
            RUSTUP_INIT_SKIP_PATH_CHECK=yes run_with_optional_timeout arch -arm64 sh "$init_sh" -y --no-modify-path --profile minimal --default-toolchain none || status=$?
          else
            RUSTUP_INIT_SKIP_PATH_CHECK=yes run_with_optional_timeout sh "$init_sh" -y --no-modify-path --profile minimal --default-toolchain none || status=$?
          fi
        else
          status=1
        fi
      else
        status=$?
      fi
      rm -f "$init_sh" || true
    fi
    hash -r 2>/dev/null || true
    if [ "$status" -eq 0 ] && is_usable_rustup; then
      rm -rf "$tmp_dir"
      return 0
    fi
    if [ "$status" -eq 0 ]; then
      echo "rustup installer exited 0 without producing a usable native rustup binary." >&2
      status=1
    fi
    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "Failed to install rustup after ${max_attempts} attempts (exit ${status})." >&2
      rm -rf "$tmp_dir"
      return "$status"
    fi
    sleep_for_retry "$attempt"
    attempt=$(( attempt + 1 ))
  done
}

resolve_installed_toolchain() {
  local tc="$1"
  local list_out
  list_out="$(rustup toolchain list 2>/dev/null || true)"
  if [ -z "$list_out" ]; then
    return 0
  fi
  printf '%s\n' "$list_out" | awk -v tc="$tc" '
    {
      gsub(/^[ \t]+/, "", $0)
      sub(/[ \t].*$/, "", $0)
      if ($0 == tc) {
        exact = $0
        exit
      }
      if (!pref && index($0, tc "-") == 1) {
        pref = $0
      }
    }
    END {
      if (exact != "") print exact
      else if (pref != "") print pref
    }
  '
}

has_matching_file() {
  local dir="$1"
  local pattern="$2"
  local f
  for f in "$dir"/$pattern; do
    [ -f "$f" ] && return 0
  done
  return 1
}

check_target_stdlib_present() {
  local resolved="$1"
  local triple="${2:-}"
  local libdir_raw=""
  if [ -n "$triple" ]; then
    libdir_raw="$(rustc "+${resolved}" --print target-libdir --target "$triple" 2>/dev/null | tr -d '\r' || true)"
  else
    libdir_raw="$(rustc "+${resolved}" --print target-libdir 2>/dev/null | tr -d '\r' || true)"
  fi
  local libdir_posix
  libdir_posix="$(to_posix_path "$libdir_raw")"
  [ -n "$libdir_posix" ] && [ -d "$libdir_posix" ] || return 1
  has_matching_file "$libdir_posix" "libcore-*.rlib" || return 1
  has_matching_file "$libdir_posix" "libstd-*.rlib" || return 1
  return 0
}

check_toolchain_ready() {
  local tc="$1"
  shift
  local targets=("$@")
  local resolved
  resolved="$(resolve_installed_toolchain "$tc")"
  if [ -z "$resolved" ]; then
    return 1
  fi
  if ! rustc "+${resolved}" --version >/dev/null 2>&1; then
    return 2
  fi
  if ! cargo "+${resolved}" --version >/dev/null 2>&1; then
    return 2
  fi
  if ! check_target_stdlib_present "$resolved" ""; then
    return 2
  fi
  if [ "${#targets[@]}" -gt 0 ]; then
    local installed_targets
    if ! installed_targets="$(rustup target list --toolchain "$resolved" --installed 2>/dev/null)"; then
      return 2
    fi
    local target
    # Detect corrupted targets first (listed as installed in manifest but stdlib rlibs missing on disk).
    for target in "${targets[@]}"; do
      if printf '%s\n' "$installed_targets" | grep -Fxq "$target"; then
        if ! check_target_stdlib_present "$resolved" "$target"; then
          return 2
        fi
      fi
    done
    # Then check for any cleanly absent target that can be added without purging the toolchain.
    for target in "${targets[@]}"; do
      if ! printf '%s\n' "$installed_targets" | grep -Fxq "$target"; then
        return 3
      fi
    done
  fi
  printf '%s' "$resolved"
  return 0
}

clean_corrupt_toolchain_dirs() {
  local tc="$1"
  if [ -z "$tc" ]; then
    return 0
  fi
  rm -rf "${RUSTUP_HOME_POSIX}/toolchains/${tc}" "${RUSTUP_HOME_POSIX}/toolchains/${tc}-"* 2>/dev/null || true
}

cmd_meta() {
  resolve_homes
  install_rustup_with_retry

  local tc
  tc="$(normalize_toolchain "${INPUT_TOOLCHAIN:-}")"

  local target_lines
  target_lines="$(normalize_targets_lines "${INPUT_TARGETS:-}")"

  local targets_space=""
  local targets_key=""
  local line
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    if [ -z "$targets_space" ]; then
      targets_space="$line"
      targets_key="$line"
    else
      targets_space="${targets_space} ${line}"
      targets_key="${targets_key}-${line}"
    fi
  done <<< "$target_lines"

  if [ -z "$targets_key" ]; then
    targets_key="host"
  fi

  local toolchain_cache_path="${RUSTUP_HOME_CACHE}/toolchains/${tc}-*"
  mkdir -p "${RUSTUP_HOME_POSIX}/toolchains"

  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    {
      printf 'toolchain=%s\n' "$tc"
      printf 'targets=%s\n' "$targets_space"
      printf 'targets_key=%s\n' "$targets_key"
      printf 'rustup_home_host=%s\n' "$RUSTUP_HOME_HOST"
      printf 'cargo_home_host=%s\n' "$CARGO_HOME_HOST"
      printf 'toolchain_cache_path=%s\n' "$toolchain_cache_path"
    } >> "$GITHUB_OUTPUT"
  fi
}

cmd_install_or_verify() {
  resolve_homes
  if ! is_usable_rustup; then
    install_rustup_with_retry
  fi

  local tc
  tc="$(normalize_toolchain "${INPUT_TOOLCHAIN:-}")"

  local targets=()
  local target_lines
  target_lines="$(normalize_targets_lines "${INPUT_TARGETS:-}")"
  local line
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    targets+=("$line")
  done <<< "$target_lines"

  local resolved=""
  local ready_rc=0
  if [ "${#targets[@]}" -gt 0 ]; then
    resolved="$(check_toolchain_ready "$tc" "${targets[@]}")" || ready_rc=$?
  else
    resolved="$(check_toolchain_ready "$tc")" || ready_rc=$?
  fi

  if [ "$ready_rc" -eq 0 ] && [ -n "$resolved" ]; then
    echo "Using cached/local Rust toolchain ${resolved} (cache-hit=${CACHE_HIT:-unknown}); skipping rustup toolchain install."
    rustup default "$resolved"
    return 0
  fi

  if [ "$ready_rc" -eq 2 ]; then
    echo "Cached/local Rust toolchain ${tc} appears incomplete or corrupted; cleaning before reinstall." >&2
    clean_corrupt_toolchain_dirs "$tc"
  fi

  local install_cmd=(rustup toolchain install "$tc" --profile minimal --no-self-update --force-non-host)
  if [ "${#targets[@]}" -gt 0 ]; then
    local t
    for t in "${targets[@]}"; do
      install_cmd+=(--target "$t")
    done
  fi

  local max_attempts="${IMCODES_RUSTUP_MAX_ATTEMPTS:-5}"
  case "$max_attempts" in ''|*[!0-9]*|0) max_attempts=5 ;; esac

  local attempt=1
  local status=0
  while true; do
    rm -rf "${RUSTUP_HOME_POSIX}/tmp"
    echo "Installing Rust toolchain ${tc} (attempt ${attempt}/${max_attempts}): ${install_cmd[*]}"
    status=0
    run_with_optional_timeout "${install_cmd[@]}" || status=$?
    if [ "$status" -eq 0 ]; then
      ready_rc=0
      if [ "${#targets[@]}" -gt 0 ]; then
        resolved="$(check_toolchain_ready "$tc" "${targets[@]}")" || ready_rc=$?
      else
        resolved="$(check_toolchain_ready "$tc")" || ready_rc=$?
      fi
      if [ "$ready_rc" -eq 0 ] && [ -n "$resolved" ]; then
        rustup default "$resolved"
        return 0
      fi
      status=1
      echo "Rust toolchain ${tc} failed post-install verification (ready_rc=${ready_rc})." >&2
      if [ "$ready_rc" -eq 2 ]; then
        clean_corrupt_toolchain_dirs "$tc"
      fi
    else
      echo "rustup toolchain install failed on attempt ${attempt} (exit ${status})." >&2
    fi

    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "Giving up installing Rust toolchain ${tc} after ${max_attempts} attempts." >&2
      rm -rf "${RUSTUP_HOME_POSIX}/tmp"
      [ "$status" -ne 0 ] && return "$status" || return 1
    fi
    sleep_for_retry "$attempt"
    attempt=$(( attempt + 1 ))
  done
}

cmd_export_env() {
  resolve_homes

  local tc
  tc="$(normalize_toolchain "${INPUT_TOOLCHAIN:-}")"

  local targets=()
  local target_lines
  target_lines="$(normalize_targets_lines "${INPUT_TARGETS:-}")"
  local line
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    targets+=("$line")
  done <<< "$target_lines"

  if [ -n "${GITHUB_ENV:-}" ]; then
    {
      printf 'CARGO_INCREMENTAL=0\n'
      printf 'CARGO_TERM_COLOR=always\n'
      printf 'CARGO_REGISTRIES_CRATES_IO_PROTOCOL=sparse\n'
      printf 'CARGO_HTTP_MULTIPLEXING=false\n'
      printf 'CARGO_HOME=%s\n' "$CARGO_HOME_HOST"
      printf 'RUSTUP_HOME=%s\n' "$RUSTUP_HOME_HOST"
    } >> "$GITHUB_ENV"
  fi

  if [ -n "${GITHUB_PATH:-}" ]; then
    printf '%s\n' "$CARGO_BIN_HOST" >> "$GITHUB_PATH"
  fi

  rustc --version --verbose
  cargo --version
  local installed_targets
  installed_targets="$(rustup target list --installed)"
  printf '%s\n' "$installed_targets"

  local ready_rc=0
  if [ "${#targets[@]}" -gt 0 ]; then
    check_toolchain_ready "$tc" "${targets[@]}" >/dev/null || ready_rc=$?
  else
    check_toolchain_ready "$tc" >/dev/null || ready_rc=$?
  fi
  if [ "$ready_rc" -ne 0 ]; then
    echo "Active Rust toolchain ${tc} failed verification (ready_rc=${ready_rc})." >&2
    exit 1
  fi
}

main() {
  local subcommand="${1:-}"
  case "$subcommand" in
    meta) cmd_meta ;;
    install-or-verify) cmd_install_or_verify ;;
    export-env) cmd_export_env ;;
    *)
      echo "Usage: setup-rust-toolchain.sh <meta|install-or-verify|export-env>" >&2
      exit 2
      ;;
  esac
}

main "$@"
