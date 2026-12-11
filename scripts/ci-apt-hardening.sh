#!/usr/bin/env bash
# Bound apt network and lock waits before the first apt-based command of a job.
# Playwright install-deps also drives apt-get.
set -euo pipefail

APT_CONF_DIR="${CI_APT_CONF_DIR:-/etc/apt/apt.conf.d}"
CONF="${APT_CONF_DIR}/99ci-network-timeouts"
CONTENT='Acquire::http::Timeout "30";
Acquire::https::Timeout "30";
Acquire::Retries "3";
DPkg::Lock::Timeout "300";'

wait_for_apt_locks() {
  # Leave room for three 300s install attempts in the 20-minute browser-deps step.
  local wait_seconds="${CI_APT_LOCK_WAIT_SECONDS:-180}"
  local deadline remaining status logged=0
  if ! [[ "$wait_seconds" =~ ^[0-9]+$ ]]; then
    echo "ci-apt-hardening: CI_APT_LOCK_WAIT_SECONDS must be a non-negative integer" >&2
    return 2
  fi
  deadline=$(( SECONDS + 10#$wait_seconds ))

  while true; do
    remaining=$(( deadline - SECONDS ))
    status=0
    if [ -n "${CI_APT_LOCK_CHECK_CMD:-}" ]; then
      "$CI_APT_LOCK_CHECK_CMD" || status=$?
    elif [ "$remaining" -gt 0 ]; then
      timeout --kill-after=1s "${remaining}s" sudo -n fuser -s \
        /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock \
        /var/lib/apt/lists/lock /var/cache/apt/archives/lock || status=$?
    else
      break
    fi

    case "$status" in
      1) return 0 ;;
      0) ;;
      124|137) break ;;
      *) echo "ci-apt-hardening: apt lock probe failed (exit $status); continuing with apt's own lock timeout" >&2
         return 0 ;;
    esac
    if [ "$logged" -eq 0 ]; then
      echo "ci-apt-hardening: waiting up to ${wait_seconds}s for apt/dpkg locks to clear"
      logged=1
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      break
    fi
    sleep 1
  done

  echo "ci-apt-hardening: apt lock wait reached ${wait_seconds}s; continuing with apt's own lock timeout" >&2
}

disable_microsoft_apt_sources() {
  local sources_dir="$1"
  local rm_bin="" src line matched
  [ -d "$sources_dir" ] || return 0

  if command -v rm >/dev/null 2>&1; then
    rm_bin="rm"
  elif [ -x /bin/rm ]; then
    rm_bin="/bin/rm"
  elif [ -x /usr/bin/rm ]; then
    rm_bin="/usr/bin/rm"
  else
    echo "ci-apt-hardening: rm unavailable; skipping apt source cleanup" >&2
    return 0
  fi

  for src in "${sources_dir}"/*.list "${sources_dir}"/*.sources; do
    [ -f "$src" ] || continue
    matched=0
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line#"${line%%[![:space:]]*}"}"
      case "$line" in
        ""|\#*) continue ;;
        *packages.microsoft.com*)
          matched=1
          break
          ;;
      esac
    done < "$src"

    if [ "$matched" -eq 1 ]; then
      if [ -w "$sources_dir" ]; then
        "$rm_bin" -f -- "$src"
      elif command -v sudo >/dev/null 2>&1; then
        sudo -n "$rm_bin" -f -- "$src"
      else
        echo "ci-apt-hardening: cannot remove ${src} without write permission or sudo" >&2
        continue
      fi
      echo "ci-apt-hardening: removed Microsoft apt source ${src}"
    fi
  done
}

if [ -n "${CI_APT_CONF_DIR:-}" ]; then
  printf '%s\n' "$CONTENT" > "$CONF"
  if [ -n "${CI_APT_SOURCES_DIR:-}" ]; then
    disable_microsoft_apt_sources "$CI_APT_SOURCES_DIR"
  fi
  # The test checker uses fuser's exit convention: 0 busy, 1 clear.
  if [ -n "${CI_APT_LOCK_CHECK_CMD:-}" ]; then
    wait_for_apt_locks
  fi
else
  if [ -n "${CI_APT_LOCK_CHECK_CMD:-}" ]; then
    echo "ci-apt-hardening: CI_APT_LOCK_CHECK_CMD requires CI_APT_CONF_DIR" >&2
    exit 2
  fi
  printf '%s\n' "$CONTENT" | sudo -n tee "$CONF" >/dev/null
  disable_microsoft_apt_sources "${CI_APT_SOURCES_DIR:-/etc/apt/sources.list.d}"

  if command -v timeout >/dev/null 2>&1; then
    # Let running apt/dpkg work finish. Stopping the timers prevents new daily jobs.
    if command -v systemctl >/dev/null 2>&1; then
      timeout --kill-after=1s 10s sudo -n systemctl stop apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
    fi
    if command -v fuser >/dev/null 2>&1; then
      wait_for_apt_locks
    else
      echo "ci-apt-hardening: fuser unavailable; apt will wait for package locks"
    fi
  else
    echo "ci-apt-hardening: timeout unavailable; apt will wait for package locks"
  fi
fi
echo "apt network timeouts written to ${CONF}"
