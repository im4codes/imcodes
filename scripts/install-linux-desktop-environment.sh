#!/usr/bin/env bash
# One-shot bootstrap for a headless Debian/Ubuntu or RHEL/CentOS box with no
# desktop at all: installs a real, full-featured GUI session (Xvfb virtual
# display, XFCE, Firefox, text editor, and lightweight desktop tools) and wires
# it up as a persistent systemd service, so the box becomes something IM.codes'
# remote-desktop native adapters (X11 direct capture, or the VNC backend --
# see --with-vnc below) can actually connect to and show a working desktop
# on, not just an empty root window.
#
# Idempotent: safe to re-run. Does not touch any existing X server, GitLab/
# Docker services, or non-IM.codes systemd units on the host.
#
# Usage: sudo ./install-linux-desktop-environment.sh [--user NAME]
#          [--display :NN] [--resolution WxHxD] [--with-vnc] [--vnc-port N]
#          [--no-firefox] [--no-chrome] [--no-browser]
set -euo pipefail

TARGET_USER="${SUDO_USER:-$(id -un)}"
ENSURE_USER=0
DISPLAY_NUM=":99"
RESOLUTION="1920x1080x24"
WITH_VNC=0
VNC_PORT="5900"
WITH_FIREFOX=1
WITH_CHROME=1

usage() {
  cat >&2 <<'USAGE'
usage: install-linux-desktop-environment.sh [--user NAME] [--ensure-user]
         [--display :NN] [--resolution WxHxD] [--with-vnc] [--vnc-port N]
         [--no-firefox] [--no-chrome] [--no-browser]

  --user        Unix account the desktop session and its apps run as.
                Defaults to $SUDO_USER (the account that invoked sudo).
  --ensure-user Create --user as a regular unprivileged user if it does not exist.
  --display     X display number the virtual framebuffer listens on.
                Default: :99
  --resolution  Virtual screen size for Xvfb. Default: 1920x1080x24
  --with-vnc    Also install and start x11vnc against this display, so the
                box is reachable over VNC in addition to direct X11 capture.
  --vnc-port    RFB port for x11vnc. Default: 5900
  --no-firefox  Skip installing Firefox (useful on a box that already has it,
                or where you only want the desktop environment itself).
  --no-chrome   Skip installing non-Snap Google Chrome / Chromium.
  --no-browser  Skip installing both Chrome/Chromium and Firefox.
USAGE
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) TARGET_USER="${2:?}"; shift 2 ;;
    --ensure-user) ENSURE_USER=1; shift ;;
    --display) DISPLAY_NUM="${2:?}"; shift 2 ;;
    --resolution) RESOLUTION="${2:?}"; shift 2 ;;
    --with-vnc) WITH_VNC=1; shift ;;
    --vnc-port) VNC_PORT="${2:?}"; shift 2 ;;
    --no-firefox) WITH_FIREFOX=0; shift ;;
    --no-chrome) WITH_CHROME=0; shift ;;
    --no-browser) WITH_FIREFOX=0; WITH_CHROME=0; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

[[ "$EUID" -eq 0 ]] || { echo 'must run as root (sudo)' >&2; exit 1; }
[[ "$DISPLAY_NUM" == :* ]] || { echo '--display must look like :99' >&2; exit 1; }
if [[ "$TARGET_USER" == "root" ]]; then
  TARGET_USER="imcodes-desktop"
  ENSURE_USER=1
fi
if ! id -u "$TARGET_USER" >/dev/null 2>&1; then
  if [[ "$ENSURE_USER" -eq 1 ]]; then
    if command -v useradd >/dev/null 2>&1; then
      useradd -m -s /bin/bash "$TARGET_USER"
    elif command -v adduser >/dev/null 2>&1; then
      adduser --disabled-password --gecos "" --shell /bin/bash "$TARGET_USER"
    else
      echo "cannot create user $TARGET_USER: neither useradd nor adduser available" >&2
      exit 1
    fi
  else
    echo "no such user: $TARGET_USER" >&2
    exit 1
  fi
fi
PKG_MGR=""
if command -v apt-get >/dev/null 2>&1; then
  PKG_MGR="apt"
elif command -v dnf >/dev/null 2>&1; then
  PKG_MGR="dnf"
elif command -v yum >/dev/null 2>&1; then
  PKG_MGR="yum"
else
  echo 'this script is apt-based (Debian/Ubuntu) or dnf/yum-based (CentOS/RHEL)' >&2
  exit 1
fi

TARGET_GROUP="$(id -gn "$TARGET_USER" 2>/dev/null || echo "$TARGET_USER")"
TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
if [[ -z "$TARGET_HOME" || ! -d "$TARGET_HOME" ]]; then
  if [[ "$ENSURE_USER" -eq 1 && -n "$TARGET_HOME" ]]; then
    install -d -m 0755 -o "$TARGET_USER" -g "$TARGET_GROUP" "$TARGET_HOME"
  else
    echo "no home directory for $TARGET_USER" >&2
    exit 1
  fi
fi

apt_run() {
  local attempt=1
  local max_attempts=3
  local rc=0
  while [[ "$attempt" -le "$max_attempts" ]]; do
    if apt-get "$@" -o DPkg::Lock::Timeout=180 -o Acquire::Retries=3; then
      return 0
    else
      rc=$?
    fi
    if [[ "$attempt" -lt "$max_attempts" ]]; then
      dpkg --configure -a 2>/dev/null || true
      sleep 5
    fi
    attempt=$((attempt + 1))
  done
  return "$rc"
}

line_is_active_mozilla() {
  local line="$1"
  local trimmed="${line#"${line%%[![:space:]]*}"}"
  [[ -z "$trimmed" || "$trimmed" == \#* ]] && return 1
  local active="${trimmed%%#*}"
  [[ "$active" == *"packages.mozilla.org"* ]]
}

# Filter a single APT .list or Deb822 .sources file by record/stanza.
# mode="exclude_mozilla" keeps non-Mozilla records; mode="only_mozilla" keeps
# only Mozilla records. Returns 0 if at least one active record was written.
filter_apt_source_file() {
  local src_file="$1"
  local dst_file="$2"
  local mode="$3"
  local wrote_active=0

  if [[ "$src_file" == *.sources ]]; then
    local line="" stanza="" stanza_has_mozilla=0 stanza_has_active=0 first_stanza=1
    : > "$dst_file"
    deb822_is_uris_field() {
      local line="$1"
      [[ "$line" != [[:space:]]* && "$line" == *:* ]] || return 1
      local field_name="${line%%:*}"
      field_name="${field_name%"${field_name##*[![:space:]]}"}"
      [[ "${field_name,,}" == "uris" ]]
    }

    flush_stanza() {
      [[ "$stanza_has_active" -eq 1 ]] || return 0
      local out_stanza="" sline=""
      local in_uris=0 saw_uris=0 stanza_has_mozilla=0
      local uri_tokens_all=""
      local -a stanza_lines=()

      while IFS= read -r sline; do
        [[ -n "${sline//[[:space:]]/}" ]] || continue
        stanza_lines+=("$sline")
        local strimmed="${sline#"${sline%%[![:space:]]*}"}"
        [[ "$strimmed" == \#* ]] && continue
        if [[ "$sline" != [[:space:]]* ]]; then
          if deb822_is_uris_field "$sline"; then
            saw_uris=1
            in_uris=1
            local first_val="${sline#*:}"
            uri_tokens_all+=" ${first_val%%#*}"
          else
            in_uris=0
            if line_is_active_mozilla "$sline"; then
              stanza_has_mozilla=1
            fi
          fi
        elif [[ "$in_uris" -eq 1 ]]; then
          uri_tokens_all+=" ${sline%%#*}"
        elif line_is_active_mozilla "$sline"; then
          stanza_has_mozilla=1
        fi
      done <<< "${stanza%$'\n'}"

      if [[ "$saw_uris" -eq 1 ]]; then
        local -a kept_uris=()
        local tok=""
        for tok in $uri_tokens_all; do
          if [[ "$tok" == *"packages.mozilla.org"* ]]; then
            stanza_has_mozilla=1
            [[ "$mode" == "only_mozilla" ]] && kept_uris+=("$tok")
          else
            [[ "$mode" == "exclude_mozilla" ]] && kept_uris+=("$tok")
          fi
        done
        if [[ ${#kept_uris[@]} -eq 0 ]]; then
          return 0
        fi
        in_uris=0
        local emitted_uris=0
        for sline in "${stanza_lines[@]}"; do
          local strimmed="${sline#"${sline%%[![:space:]]*}"}"
          if [[ "$sline" != [[:space:]]* && "$strimmed" != \#* ]]; then
            if deb822_is_uris_field "$sline"; then
              in_uris=1
              if [[ "$emitted_uris" -eq 0 ]]; then
                out_stanza+="URIs: ${kept_uris[*]}"$'\n'
                emitted_uris=1
              fi
              continue
            else
              in_uris=0
            fi
          elif [[ "$in_uris" -eq 1 ]]; then
            continue
          fi
          out_stanza+="$sline"$'\n'
        done
      else
        if [[ ( "$mode" == "exclude_mozilla" && "$stanza_has_mozilla" -eq 1 ) \
           || ( "$mode" == "only_mozilla" && "$stanza_has_mozilla" -eq 0 ) ]]; then
          return 0
        fi
        out_stanza="$stanza"
      fi

      if [[ "$first_stanza" -eq 0 ]]; then
        printf '\n' >> "$dst_file"
      fi
      printf '%s' "$out_stanza" >> "$dst_file"
      first_stanza=0
      wrote_active=1
    }
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ -z "${line//[[:space:]]/}" ]]; then
        flush_stanza
        stanza=""
        stanza_has_mozilla=0
        stanza_has_active=0
        continue
      fi
      stanza+="$line"$'\n'
      local trimmed="${line#"${line%%[![:space:]]*}"}"
      if [[ -n "$trimmed" && "$trimmed" != \#* ]]; then
        stanza_has_active=1
        if line_is_active_mozilla "$line"; then
          stanza_has_mozilla=1
        fi
      fi
    done < "$src_file"
    flush_stanza
  else
    local line=""
    : > "$dst_file"
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      local trimmed="${line#"${line%%[![:space:]]*}"}"
      if [[ -z "$trimmed" || "$trimmed" == \#* ]]; then
        [[ "$mode" == "exclude_mozilla" ]] && printf '%s\n' "$line" >> "$dst_file"
        continue
      fi
      if line_is_active_mozilla "$line"; then
        if [[ "$mode" == "only_mozilla" ]]; then
          printf '%s\n' "$line" >> "$dst_file"
          wrote_active=1
        fi
      else
        if [[ "$mode" == "exclude_mozilla" ]]; then
          printf '%s\n' "$line" >> "$dst_file"
          wrote_active=1
        fi
      fi
    done < "$src_file"
  fi

  if [[ "$wrote_active" -eq 1 ]]; then
    return 0
  fi
  rm -f "$dst_file"
  return 1
}

# Build a filtered temporary APT view (main sources.list + sources.list.d parts)
# for either "exclude_mozilla" or "only_mozilla". Returns 0 if any Mozilla record
# was encountered in the host sources, 1 otherwise.
build_filtered_apt_sources() {
  local mode="$1"
  local out_main="$2"
  local out_parts="$3"
  local saw_mozilla=0
  local f=""

  mkdir -p "$out_parts"
  : > "$out_main"

  if [[ -f /etc/apt/sources.list ]]; then
    local probe_tmp="$out_parts/.main-probe.list"
    if filter_apt_source_file /etc/apt/sources.list "$probe_tmp" "only_mozilla"; then
      saw_mozilla=1
      rm -f "$probe_tmp"
    fi
    if [[ "$mode" == "only_mozilla" ]]; then
      filter_apt_source_file /etc/apt/sources.list "$out_main" "only_mozilla" || : > "$out_main"
    else
      filter_apt_source_file /etc/apt/sources.list "$out_main" "exclude_mozilla" || : > "$out_main"
    fi
  fi

  for f in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    [[ -f "$f" ]] || continue
    local base="${f##*/}"
    local probe_part="$out_parts/.probe-$base"
    if filter_apt_source_file "$f" "$probe_part" "only_mozilla"; then
      saw_mozilla=1
      rm -f "$probe_part"
    fi
    filter_apt_source_file "$f" "$out_parts/$base" "$mode" || true
  done

  [[ "$saw_mozilla" -eq 1 ]]
}

# Isolate base Debian/Ubuntu source updates from any third-party Mozilla APT
# records so a transiently unreachable packages.mozilla.org never aborts
# required desktop package installation while keeping strict Error-Mode=any
# on every distribution repository record (even inside mixed .list/.sources files).
apt_update_base() {
  local tmp_apt=""
  tmp_apt="$(mktemp -d)"
  chmod 0711 "$tmp_apt"
  local tmp_parts="$tmp_apt/sources.list.d"
  local tmp_main="$tmp_apt/sources.list"
  mkdir -p "$tmp_parts"
  chmod 0755 "$tmp_parts"

  local rc=0
  if ! build_filtered_apt_sources "exclude_mozilla" "$tmp_main" "$tmp_parts"; then
    rm -rf "$tmp_apt"
    apt_run update -qq -o APT::Update::Error-Mode=any
    return $?
  fi

  chmod 0644 "$tmp_main"
  local pf=""
  for pf in "$tmp_parts"/*; do
    [[ -f "$pf" ]] && chmod 0644 "$pf"
  done
  apt_run update -qq -o APT::Update::Error-Mode=any -o APT::List-Cleanup=0 \
    -o Dir::Etc::sourcelist="$tmp_main" -o Dir::Etc::sourceparts="$tmp_parts" || rc=$?
  rm -rf "$tmp_apt"
  return "$rc"
}

echo "== installing desktop packages for $TARGET_USER on display $DISPLAY_NUM using $PKG_MGR =="

if [[ "$PKG_MGR" == "apt" ]]; then
  export DEBIAN_FRONTEND=noninteractive
  apt_update_base

  BASE_PACKAGES=(
    xvfb
    x11-utils
    x11-xserver-utils
    xauth
    dbus-x11
    at-spi2-core
    libx11-6
    libxext6
    libxtst6
    libxfixes3
    libxrandr2
    # A real, full desktop environment, not a bare window manager + dock --
    # xfce4 pulls in xfwm4, the panel, the desktop manager, and xfce4-terminal;
    # xfce4-goodies is deliberately skipped (adds a large app set this
    # remote-desktop test target does not need).
    xfce4
  )
  [[ "$WITH_VNC" -eq 1 ]] && BASE_PACKAGES+=(x11vnc)
  apt_run install -y -qq "${BASE_PACKAGES[@]}"

  OPTIONAL_PACKAGES=(
    mousepad
    ristretto
    xarchiver
    xfce4-taskmanager
    xfce4-screenshooter
    unzip
    zip
    curl
    wget
    ca-certificates
    xfce4-whiskermenu-plugin
    fonts-noto-core
    fonts-noto-color-emoji
    librsvg2-common
  )
  if ! apt-get install -y -qq "${OPTIONAL_PACKAGES[@]}" -o DPkg::Lock::Timeout=180; then
    for opt_pkg in "${OPTIONAL_PACKAGES[@]}"; do
      apt-get install -y -qq "$opt_pkg" -o DPkg::Lock::Timeout=180 || true
    done
  fi
  # AT-SPI2 / D-Bus compatibility packages vary slightly across Debian/Ubuntu releases
  # (e.g. libatk-bridge2.0-0 vs t64 rename on Ubuntu 24.04+). Install best-effort so
  # missing transitional aliases never block desktop provisioning.
  ACCESSIBILITY_PACKAGES=(
    dbus
    dbus-daemon
    libatk-adaptor
    libatk-bridge2.0-0
    libatk-bridge2.0-0t64
    gir1.2-atspi-2.0
    xdotool
  )
  if ! apt-get install -y -qq "${ACCESSIBILITY_PACKAGES[@]}" -o DPkg::Lock::Timeout=180; then
    for a11y_pkg in "${ACCESSIBILITY_PACKAGES[@]}"; do
      apt-get install -y -qq "$a11y_pkg" -o DPkg::Lock::Timeout=180 || true
    done
  fi
  # PipeWire-based desktops (Ubuntu 24.04/26.04, Debian 13) conflict with pulseaudio;
  # our Linux worker already uses SilentAudioDeviceModule, so only install pulseaudio
  # best-effort when pipewire-pulse is absent.
  if ! dpkg -s pipewire-pulse >/dev/null 2>&1; then
    apt-get install -y -qq pulseaudio -o DPkg::Lock::Timeout=180 || true
  fi
elif [[ "$PKG_MGR" == "dnf" || "$PKG_MGR" == "yum" ]]; then
  # On CentOS/RHEL/Fedora, ensure EPEL repository is present for XFCE packages
  if ! rpm -q epel-release >/dev/null 2>&1; then
    "$PKG_MGR" install -y -q epel-release || true
  fi
  BASE_PACKAGES=(
    xorg-x11-server-Xvfb
    xorg-x11-xauth
    xorg-x11-utils
    dbus-x11
    at-spi2-core
    xfce4-session
    xfwm4
    xfce4-panel
    xfdesktop
    xfce4-terminal
    thunar
  )
  [[ "$WITH_VNC" -eq 1 ]] && BASE_PACKAGES+=(x11vnc)
  "$PKG_MGR" install -y -q "${BASE_PACKAGES[@]}"
  OPTIONAL_PACKAGES=(
    mousepad
    ristretto
    xarchiver
    xfce4-taskmanager
    xfce4-screenshooter
    unzip
    zip
    curl
    wget
    librsvg2
  )
  if ! "$PKG_MGR" install -y -q "${OPTIONAL_PACKAGES[@]}"; then
    for opt_pkg in "${OPTIONAL_PACKAGES[@]}"; do
      "$PKG_MGR" install -y -q "$opt_pkg" || true
    done
  fi
  ACCESSIBILITY_PACKAGES=(
    at-spi2-atk
    xdotool
    dbus-daemon
    dbus
  )
  if ! "$PKG_MGR" install -y -q "${ACCESSIBILITY_PACKAGES[@]}"; then
    for a11y_pkg in "${ACCESSIBILITY_PACKAGES[@]}"; do
      "$PKG_MGR" install -y -q "$a11y_pkg" || true
    done
  fi
  "$PKG_MGR" install -y -q pulseaudio || true
fi

# snd-dummy: a real (if fake) ALSA card, independent of pulseaudio -- some
# ADM backends probe ALSA devices directly rather than going through
# pulseaudio's own client library, so both are wired up rather than assuming
# one covers the other. Best-effort: a kernel without the module built in,
# or a container without CAP_SYS_MODULE, just leaves the box relying on
# pulseaudio alone, which the isolated deb install above still provides.
if ! grep -q Dummy /proc/asound/cards 2>/dev/null; then
  modprobe snd-dummy 2>/dev/null || true
  echo snd-dummy > /etc/modules-load.d/imcodes-snd-dummy.conf
fi

command_is_snap_wrapper() {
  local cmd="$1"
  local bin_path=""
  bin_path="$(command -v "$cmd" 2>/dev/null || true)"
  [[ -n "$bin_path" ]] || return 1
  if [[ "$bin_path" == /snap/* || "$bin_path" == /var/lib/snapd/snap/* ]]; then
    return 0
  fi
  if command -v readlink >/dev/null 2>&1; then
    local real_path=""
    real_path="$(readlink -f "$bin_path" 2>/dev/null || true)"
    if [[ "$real_path" == /snap/* || "$real_path" == /var/lib/snapd/snap/* || "$real_path" == "/usr/bin/snap" ]]; then
      return 0
    fi
  fi
  if [[ -f "$bin_path" && -r "$bin_path" ]]; then
    local magic=""
    IFS= read -r -n 2 magic < "$bin_path" 2>/dev/null || magic=""
    if [[ "$magic" == "#!" ]]; then
      local line="" n=0
      while [[ "$n" -lt 30 ]] && IFS= read -r line; do
        n=$((n + 1))
        case "$line" in
          */snap/bin/*|*"snap run"*|*/usr/bin/snap*|*"snap install"*|*"chromium snap"*|*"firefox snap"*) return 0 ;;
        esac
      done < "$bin_path"
    fi
  fi
  if [[ "$PKG_MGR" == "apt" ]] && command -v dpkg-query >/dev/null 2>&1; then
    local pkg_ver=""
    pkg_ver="$(dpkg-query -W -f='${Version}\n' "$cmd" 2>/dev/null || true)"
    case "$pkg_ver" in
      *snap*|*SNAP*) return 0 ;;
    esac
  fi
  return 1
}

has_non_snap_command() {
  local cmd="$1"
  command -v "$cmd" >/dev/null 2>&1 && ! command_is_snap_wrapper "$cmd"
}

has_non_snap_chrome() {
  has_non_snap_command google-chrome \
    || has_non_snap_command google-chrome-stable \
    || has_non_snap_command chromium-browser \
    || has_non_snap_command chromium
}

detect_host_arch() {
  local a=""
  if [[ "$PKG_MGR" == "apt" ]] && command -v dpkg >/dev/null 2>&1; then
    a="$(dpkg --print-architecture 2>/dev/null || true)"
  fi
  if [[ -z "$a" ]] && command -v uname >/dev/null 2>&1; then
    a="$(uname -m 2>/dev/null || true)"
  fi
  printf '%s\n' "$a"
}

download_file_bounded() {
  local url="$1"
  local dest="$2"
  local attempt=1
  local max_attempts=2
  while [[ "$attempt" -le "$max_attempts" ]]; do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsSL --connect-timeout 15 --max-time 180 "$url" -o "$dest"; then
        return 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -q --timeout=30 --tries=2 -O "$dest" "$url"; then
        return 0
      fi
    else
      return 1
    fi
    attempt=$((attempt + 1))
    [[ "$attempt" -le "$max_attempts" ]] && sleep 2
  done
  return 1
}

apt_pkg_is_non_snap_chromium() {
  local pkg="$1"
  command -v apt-cache >/dev/null 2>&1 || return 1
  local info=""
  info="$(apt-cache show "$pkg" 2>/dev/null || true)"
  [[ -n "$info" ]] || return 1
  local line=""
  while IFS= read -r line; do
    case "$line" in
      Version:*[Ss][Nn][Aa][Pp]*) return 1 ;;
      Pre-Depends:*snapd*|Depends:*snapd*) return 1 ;;
      *[Tt][Rr][Aa][Nn][Ss][Ii][Tt][Ii][Oo][Nn][Aa][Ll]*) return 1 ;;
    esac
  done <<< "$info"
  return 0
}

install_chrome_apt() {
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    apt-get install -y -qq curl ca-certificates -o DPkg::Lock::Timeout=180 || true
  fi
  local arch=""
  arch="$(detect_host_arch)"
  if [[ "$arch" == "amd64" || "$arch" == "x86_64" ]]; then
    local tmp_chrome=""
    tmp_chrome="$(mktemp -d)"
    chmod 0711 "$tmp_chrome"
    local deb_path="$tmp_chrome/google-chrome-stable_current_amd64.deb"
    if download_file_bounded "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" "$deb_path"; then
      chmod 0644 "$deb_path"
      if apt_run install -y -qq "$deb_path"; then
        rm -rf "$tmp_chrome"
        return 0
      fi
    fi
    rm -rf "$tmp_chrome"
    echo "WARN: Google Chrome .deb download/install failed; checking non-Snap Chromium fallback" >&2
  fi

  local pkg="" saw_snap_pkg=0
  for pkg in chromium chromium-browser; do
    if apt_pkg_is_non_snap_chromium "$pkg"; then
      if apt_run install -y -qq "$pkg"; then
        if has_non_snap_command "$pkg"; then
          return 0
        fi
      fi
    elif command -v apt-cache >/dev/null 2>&1 && [[ -n "$(apt-cache show "$pkg" 2>/dev/null || true)" ]]; then
      saw_snap_pkg=1
    fi
  done

  if [[ "$saw_snap_pkg" -eq 1 ]]; then
    echo "WARN: refusing Ubuntu Snap-transitional Chromium package; continuing desktop setup without Chrome/Chromium" >&2
  else
    echo "WARN: non-Snap Chrome/Chromium unavailable; continuing desktop setup without Chrome/Chromium" >&2
  fi
  return 0
}

install_chrome_rpm() {
  if "$PKG_MGR" install -y -q chromium; then
    if has_non_snap_command chromium || has_non_snap_command chromium-browser; then
      return 0
    fi
  fi
  local arch=""
  arch="$(detect_host_arch)"
  if [[ "$arch" == "x86_64" || "$arch" == "amd64" ]]; then
    local tmp_chrome=""
    tmp_chrome="$(mktemp -d)"
    chmod 0711 "$tmp_chrome"
    local rpm_path="$tmp_chrome/google-chrome-stable_current_x86_64.rpm"
    if download_file_bounded "https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm" "$rpm_path"; then
      chmod 0644 "$rpm_path"
      if "$PKG_MGR" install -y -q "$rpm_path"; then
        rm -rf "$tmp_chrome"
        return 0
      fi
    fi
    rm -rf "$tmp_chrome"
  fi
  echo "WARN: non-Snap Chromium/Chrome RPM unavailable; continuing desktop setup without Chrome/Chromium" >&2
  return 0
}

if [[ "$WITH_CHROME" -eq 1 ]] && ! has_non_snap_chrome; then
  if [[ "$PKG_MGR" == "apt" ]]; then
    install_chrome_apt
  elif [[ "$PKG_MGR" == "dnf" || "$PKG_MGR" == "yum" ]]; then
    install_chrome_rpm
  fi
elif [[ "$WITH_CHROME" -eq 1 ]]; then
  echo "chrome/chromium already installed, skipping browser install"
fi

# --- Firefox: a REAL .deb, not Ubuntu's transitional snap wrapper ----------
# `apt install firefox` on Ubuntu 22.04+ pulls in a package that just
# installs the snap on first run -- slow to start, and an extra confinement
# layer with no benefit on a purpose-built headless box. Mozilla's own APT
# repo ships a real .deb; a pin makes it win over the Ubuntu transitional
# package of the same name without removing anything the box already has.
# Probe/install Mozilla in an isolated temporary APT config first, promote
# only newly created files after success (never overwriting or deleting
# pre-existing admin configs), and fall back best-effort to firefox-esr.
install_firefox_apt() {
  local key_file="/etc/apt/keyrings/packages.mozilla.org.asc"
  local list_file="/etc/apt/sources.list.d/mozilla.list"
  local pin_file="/etc/apt/preferences.d/mozilla"
  local mozilla_ok=1
  local has_existing_mozilla=0
  local f=""

  if ! command -v curl >/dev/null 2>&1; then
    apt-get install -y -qq curl ca-certificates -o DPkg::Lock::Timeout=180 || true
  fi

  local tmp_apt=""
  tmp_apt="$(mktemp -d)"
  # _apt drops root privileges during GPG key reads; keep the temp root only
  # traversable by others (0711) and readable configs/keys 0644 (root-writable only).
  chmod 0711 "$tmp_apt"
  local tmp_sources="$tmp_apt/sources.list.d"
  local tmp_main="$tmp_apt/sources.list"
  local tmp_combined_sources="$tmp_apt/combined.list.d"
  local tmp_prefs="$tmp_apt/preferences.d"
  local tmp_key="$tmp_apt/packages.mozilla.org.asc"
  mkdir -p "$tmp_sources" "$tmp_combined_sources" "$tmp_prefs"
  chmod 0755 "$tmp_sources" "$tmp_combined_sources" "$tmp_prefs"

  for f in /etc/apt/preferences.d/*; do
    [[ -f "$f" ]] || continue
    cp -f "$f" "$tmp_prefs/${f##*/}"
  done
  if [[ ! -e "$pin_file" ]]; then
    cat > "$tmp_prefs/mozilla" <<'PIN'
Package: firefox*
Pin: origin packages.mozilla.org
Pin-Priority: 1001
PIN
  fi

  if build_filtered_apt_sources "only_mozilla" "$tmp_main" "$tmp_sources"; then
    has_existing_mozilla=1
  else
    local effective_key="$key_file"
    if [[ ! -f "$key_file" ]]; then
      if ! command -v curl >/dev/null 2>&1 || ! curl -fsSL --connect-timeout 15 --max-time 60 \
        https://packages.mozilla.org/apt/repo-signing-key.gpg \
        -o "$tmp_key"; then
        mozilla_ok=0
      else
        chmod 0644 "$tmp_key"
        effective_key="$tmp_key"
      fi
    fi
    if [[ "$mozilla_ok" -eq 1 ]]; then
      printf 'deb [signed-by=%s] https://packages.mozilla.org/apt mozilla main\n' "$effective_key" \
        > "$tmp_sources/mozilla.list"
      chmod 0644 "$tmp_sources/mozilla.list"
    fi
  fi

  if [[ "$mozilla_ok" -eq 1 ]]; then
    chmod 0644 "$tmp_main"
    for f in "$tmp_sources"/*; do
      [[ -f "$f" ]] && chmod 0644 "$f"
    done
    for f in /etc/apt/sources.list.d/*; do
      [[ -f "$f" ]] || continue
      cp -f "$f" "$tmp_combined_sources/${f##*/}"
    done
    if [[ "$has_existing_mozilla" -eq 0 && -f "$tmp_sources/mozilla.list" ]]; then
      cp -f "$tmp_sources/mozilla.list" "$tmp_combined_sources/mozilla.list"
    fi

    if ! apt_run update -qq -o APT::Update::Error-Mode=any -o APT::List-Cleanup=0 \
      -o Dir::Etc::sourcelist="$tmp_main" -o Dir::Etc::sourceparts="$tmp_sources"; then
      mozilla_ok=0
    elif ! apt_run install -y -qq firefox \
      -o Dir::Etc::sourceparts="$tmp_combined_sources" \
      -o Dir::Etc::preferencesparts="$tmp_prefs"; then
      mozilla_ok=0
    fi
  fi

  if [[ "$mozilla_ok" -eq 1 ]]; then
    if [[ "$has_existing_mozilla" -eq 0 && ! -e "$list_file" ]]; then
      if [[ ! -e "$key_file" && -f "$tmp_key" ]]; then
        install -d -m 0755 /etc/apt/keyrings
        cp -f "$tmp_key" "$key_file"
        chmod 0644 "$key_file"
      fi
      printf 'deb [signed-by=%s] https://packages.mozilla.org/apt mozilla main\n' "$key_file" \
        > "$list_file"
      chmod 0644 "$list_file"
    fi
    if [[ ! -e "$pin_file" ]]; then
      cp -f "$tmp_prefs/mozilla" "$pin_file"
      chmod 0644 "$pin_file"
    fi
    rm -rf "$tmp_apt"
    return 0
  fi

  rm -rf "$tmp_apt"
  echo "WARN: Mozilla APT Firefox install failed; attempting firefox-esr fallback" >&2
  apt-get install -y -qq firefox-esr -o DPkg::Lock::Timeout=180 || \
    echo "WARN: firefox-esr fallback unavailable; continuing desktop setup without Firefox" >&2
}

if [[ "$WITH_FIREFOX" -eq 1 ]] && ! has_non_snap_command firefox && ! has_non_snap_command firefox-esr; then
  if [[ "$PKG_MGR" == "apt" ]]; then
    install_firefox_apt
  elif [[ "$PKG_MGR" == "dnf" || "$PKG_MGR" == "yum" ]]; then
    "$PKG_MGR" install -y -q firefox || true
  fi
elif [[ "$WITH_FIREFOX" -eq 1 ]]; then
  echo "firefox already installed, skipping Mozilla repo setup"
fi

# Wire XFCE default WebBrowser helper inside the target user's privilege
# boundary (via runuser/su) so root never opens or chowns paths inside
# $TARGET_HOME, and register a user-level .desktop helper when only an
# unregistered binary (e.g. google-chrome, chromium, firefox-esr) exists.
run_as_target_user() {
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$TARGET_USER" -g "$TARGET_GROUP" -- "$@"
  elif command -v su >/dev/null 2>&1; then
    local cmd_str=""
    printf -v cmd_str '%q ' "$@"
    su -s /bin/bash "$TARGET_USER" -c "$cmd_str"
  else
    echo "WARN: neither runuser nor su available; skipping user XFCE helper setup" >&2
    return 1
  fi
}

if has_non_snap_chrome || command -v firefox >/dev/null 2>&1 || command -v firefox-esr >/dev/null 2>&1; then
  run_as_target_user env HOME="$TARGET_HOME" PATH="$PATH" \
    XDG_DATA_HOME="${XDG_DATA_HOME:-$TARGET_HOME/.local/share}" \
    XDG_DATA_DIRS="${XDG_DATA_DIRS:-/usr/local/share:/usr/share}" \
    bash -s -- "$TARGET_HOME" <<'XFCE_HELPER_SETUP' || true
set -euo pipefail
normalize_posix_path() {
  local p="$1"
  while [[ "$p" == *"//"* ]]; do
    p="${p//\/\///}"
  done
  while [[ "$p" == */ && "$p" != "/" ]]; do
    p="${p%/}"
  done
  printf '%s\n' "$p"
}
TARGET_HOME="$(normalize_posix_path "$1")"
XDG_DATA_HOME="$(normalize_posix_path "${XDG_DATA_HOME:-$TARGET_HOME/.local/share}")"
XDG_DATA_DIRS="${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"

bin_is_snap_wrapper() {
  local cmd="$1"
  local bin_path=""
  bin_path="$(command -v "$cmd" 2>/dev/null || true)"
  [[ -n "$bin_path" ]] || return 1
  if [[ "$bin_path" == /snap/* || "$bin_path" == /var/lib/snapd/snap/* ]]; then
    return 0
  fi
  if command -v readlink >/dev/null 2>&1; then
    local real_path=""
    real_path="$(readlink -f "$bin_path" 2>/dev/null || true)"
    if [[ "$real_path" == /snap/* || "$real_path" == /var/lib/snapd/snap/* || "$real_path" == "/usr/bin/snap" ]]; then
      return 0
    fi
  fi
  if [[ -f "$bin_path" && -r "$bin_path" ]]; then
    local magic=""
    IFS= read -r -n 2 magic < "$bin_path" 2>/dev/null || magic=""
    if [[ "$magic" == "#!" ]]; then
      local line="" n=0
      while [[ "$n" -lt 30 ]] && IFS= read -r line; do
        n=$((n + 1))
        case "$line" in
          */snap/bin/*|*"snap run"*|*/usr/bin/snap*|*"snap install"*|*"chromium snap"*|*"firefox snap"*) return 0 ;;
        esac
      done < "$bin_path"
    fi
  fi
  if command -v dpkg-query >/dev/null 2>&1; then
    local pkg_ver=""
    pkg_ver="$(dpkg-query -W -f='${Version}\n' "$cmd" 2>/dev/null || true)"
    case "$pkg_ver" in
      *snap*|*SNAP*) return 0 ;;
    esac
  fi
  return 1
}

has_non_snap_bin() {
  local cmd="$1"
  command -v "$cmd" >/dev/null 2>&1 && ! bin_is_snap_wrapper "$cmd"
}

safe_ensure_dir_under() {
  local root="$1"
  shift
  local cur="$root" comp=""
  [[ -d "$cur" ]] || return 1
  for comp in "$@"; do
    cur="$cur/$comp"
    if [[ -L "$cur" ]]; then
      echo "WARN: refusing to traverse symlink $cur" >&2
      return 1
    elif [[ -e "$cur" ]]; then
      if [[ ! -d "$cur" ]]; then
        echo "WARN: unexpected non-directory at $cur" >&2
        return 1
      fi
    else
      mkdir -m 0700 "$cur" || return 1
    fi
  done
  return 0
}

safe_write_regular_file() {
  local target_file="$1"
  local content="$2"
  local parent_dir="${target_file%/*}"
  if [[ -L "$target_file" ]]; then
    echo "WARN: refusing to modify symlink $target_file" >&2
    return 1
  fi
  if [[ -e "$target_file" && ! -f "$target_file" ]]; then
    echo "WARN: refusing to overwrite non-regular file $target_file" >&2
    return 1
  fi
  local tmp_file=""
  tmp_file="$(mktemp "$parent_dir/.imcodes-tmp.XXXXXX")" || return 1
  if ! printf '%s' "$content" > "$tmp_file" || ! chmod 0644 "$tmp_file" || ! mv -f "$tmp_file" "$target_file"; then
    rm -f "$tmp_file"
    return 1
  fi
  return 0
}

find_helper_desktop() {
  local id="$1"
  local candidate="$XDG_DATA_HOME/xfce4/helpers/$id.desktop"
  if [[ -e "$candidate" ]]; then
    printf '%s\n' "$candidate"
    return 0
  fi
  local dir=""
  local -a data_dirs=()
  IFS=':' read -r -a data_dirs <<< "$XDG_DATA_DIRS"
  for dir in "${data_dirs[@]+"${data_dirs[@]}"}"; do
    [[ -n "$dir" ]] || continue
    dir="$(normalize_posix_path "$dir")"
    candidate="$dir/xfce4/helpers/$id.desktop"
    if [[ -e "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

helper_first_bin() {
  local desktop_file="$1"
  [[ -f "$desktop_file" ]] || return 1
  local line="" is_helper=0 is_web=0 binaries=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    case "$line" in
      Type=X-XFCE-Helper) is_helper=1 ;;
      X-XFCE-Category=WebBrowser) is_web=1 ;;
      X-XFCE-Binaries=*) binaries="${line#X-XFCE-Binaries=}" ;;
    esac
  done < "$desktop_file"
  [[ "$is_helper" -eq 1 && "$is_web" -eq 1 && -n "$binaries" ]] || return 1
  local old_ifs="$IFS" bin=""
  IFS=';'
  for bin in $binaries; do
    if [[ -n "$bin" ]] && command -v "$bin" >/dev/null 2>&1; then
      IFS="$old_ifs"
      printf '%s\n' "$bin"
      return 0
    fi
  done
  IFS="$old_ifs"
  return 1
}

helper_valid_for_web() {
  local desktop_file="$1"
  local allow_snap="${2:-0}"
  local first_bin=""
  first_bin="$(helper_first_bin "$desktop_file")" || return 1
  if [[ "$allow_snap" -eq 1 ]] || ! bin_is_snap_wrapper "$first_bin"; then
    return 0
  fi
  return 1
}

HELPERS_DIR="$TARGET_HOME/.config/xfce4"
HELPERS_FILE="$HELPERS_DIR/helpers.rc"
if [[ -L "$HELPERS_FILE" ]]; then
  echo "WARN: refusing to touch symlinked $HELPERS_FILE" >&2
  exit 0
fi
if [[ -e "$HELPERS_FILE" && ! -f "$HELPERS_FILE" ]]; then
  echo "WARN: unexpected non-regular file at $HELPERS_FILE" >&2
  exit 0
fi

EXISTING_WEBBROWSER=""
if [[ -f "$HELPERS_FILE" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*WebBrowser[[:space:]]*=(.*)$ ]]; then
      EXISTING_WEBBROWSER="${BASH_REMATCH[1]}"
      EXISTING_WEBBROWSER="${EXISTING_WEBBROWSER#"${EXISTING_WEBBROWSER%%[![:space:]]*}"}"
      EXISTING_WEBBROWSER="${EXISTING_WEBBROWSER%"${EXISTING_WEBBROWSER##*[![:space:]]}"}"
    fi
  done < "$HELPERS_FILE"
fi

ALLOW_SNAP_FALLBACK=1
if [[ -n "$EXISTING_WEBBROWSER" ]]; then
  EXISTING_HELPER=""
  EXISTING_BIN=""
  if EXISTING_HELPER="$(find_helper_desktop "$EXISTING_WEBBROWSER" 2>/dev/null || true)" && [[ -n "$EXISTING_HELPER" ]]; then
    EXISTING_BIN="$(helper_first_bin "$EXISTING_HELPER" 2>/dev/null || true)"
  elif command -v "$EXISTING_WEBBROWSER" >/dev/null 2>&1; then
    EXISTING_BIN="$EXISTING_WEBBROWSER"
  fi
  # Keep healthy, non-Snap, or custom/unrecognized WebBrowser preferences untouched.
  if [[ -z "$EXISTING_BIN" ]] || ! bin_is_snap_wrapper "$EXISTING_BIN"; then
    exit 0
  fi
  # Existing preference resolves to a Snap wrapper; replace only if a non-Snap alternative is available.
  ALLOW_SNAP_FALLBACK=0
fi

filter_non_snap_binaries() {
  local out="" candidate=""
  for candidate in "$@"; do
    if has_non_snap_bin "$candidate"; then
      out+="${candidate};"
    fi
  done
  printf '%s\n' "$out"
}

USER_HELPERS_DIR=""
USER_HELPERS_SAFE=0
declare -a USER_HELPER_PARTS=()
if [[ -n "$TARGET_HOME" && -n "$XDG_DATA_HOME" ]]; then
  if [[ "$XDG_DATA_HOME" == "$TARGET_HOME" ]]; then
    USER_HELPER_PARTS=(xfce4 helpers)
    USER_HELPERS_DIR="$TARGET_HOME/xfce4/helpers"
    USER_HELPERS_SAFE=1
  elif [[ "$XDG_DATA_HOME" == "$TARGET_HOME/"* ]]; then
    rel_data="${XDG_DATA_HOME#"$TARGET_HOME/"}"
    parts_ok=1
    if [[ -n "$rel_data" ]]; then
      IFS='/' read -r -a raw_parts <<< "$rel_data"
      for seg in "${raw_parts[@]+"${raw_parts[@]}"}"; do
        [[ -n "$seg" ]] || continue
        if [[ "$seg" == "." || "$seg" == ".." ]]; then
          parts_ok=0
          break
        fi
        USER_HELPER_PARTS+=("$seg")
      done
    fi
    if [[ "$parts_ok" -eq 1 ]]; then
      USER_HELPER_PARTS+=(xfce4 helpers)
      USER_HELPERS_DIR="$XDG_DATA_HOME/xfce4/helpers"
      USER_HELPERS_SAFE=1
    fi
  fi
fi

ensure_user_helper_desktop() {
  local id="$1"
  local icon="$2"
  local name="$3"
  local binaries="$4"
  local allow_snap="${5:-0}"
  [[ -n "$binaries" && "$USER_HELPERS_SAFE" -eq 1 && -n "$USER_HELPERS_DIR" ]] || return 1
  safe_ensure_dir_under "$TARGET_HOME" "${USER_HELPER_PARTS[@]}" || return 1
  local content=""
  content=$'[Desktop Entry]\nVersion=1.0\nEncoding=UTF-8\nType=X-XFCE-Helper\nIcon='"${icon}"$'\nName='"${name}"$'\nStartupNotify=true\nX-XFCE-Category=WebBrowser\nX-XFCE-Binaries='"${binaries}"$'\nX-XFCE-Commands=%B;\nX-XFCE-CommandsWithParameter=%B "%s";\n'
  if safe_write_regular_file "$USER_HELPERS_DIR/$id.desktop" "$content"; then
    local resolved_helper=""
    resolved_helper="$(find_helper_desktop "$id" 2>/dev/null || true)"
    if [[ "$resolved_helper" == "$USER_HELPERS_DIR/$id.desktop" ]] && helper_valid_for_web "$resolved_helper" "$allow_snap"; then
      return 0
    fi
  fi
  return 1
}

SELECTED_ID=""
if FOUND_HELPER="$(find_helper_desktop google-chrome)" && helper_valid_for_web "$FOUND_HELPER"; then
  SELECTED_ID="google-chrome"
elif CHROME_BINS="$(filter_non_snap_binaries google-chrome-stable google-chrome)" && [[ -n "$CHROME_BINS" ]]; then
  if ensure_user_helper_desktop "google-chrome" "google-chrome" "Google Chrome" "$CHROME_BINS"; then
    SELECTED_ID="google-chrome"
  fi
elif FOUND_HELPER="$(find_helper_desktop chromium)" && helper_valid_for_web "$FOUND_HELPER"; then
  SELECTED_ID="chromium"
elif CHROMIUM_BINS="$(filter_non_snap_binaries chromium chromium-browser)" && [[ -n "$CHROMIUM_BINS" ]]; then
  if ensure_user_helper_desktop "chromium" "chromium" "Chromium" "$CHROMIUM_BINS"; then
    SELECTED_ID="chromium"
  fi
elif FOUND_HELPER="$(find_helper_desktop firefox)" && helper_valid_for_web "$FOUND_HELPER"; then
  SELECTED_ID="firefox"
elif FIREFOX_BINS="$(filter_non_snap_binaries firefox)" && [[ -n "$FIREFOX_BINS" ]]; then
  if ensure_user_helper_desktop "firefox" "firefox" "Mozilla Firefox" "$FIREFOX_BINS"; then
    SELECTED_ID="firefox"
  fi
elif FOUND_HELPER="$(find_helper_desktop firefox-esr)" && helper_valid_for_web "$FOUND_HELPER"; then
  SELECTED_ID="firefox-esr"
elif FIREFOX_ESR_BINS="$(filter_non_snap_binaries firefox-esr)" && [[ -n "$FIREFOX_ESR_BINS" ]]; then
  if ensure_user_helper_desktop "firefox-esr" "firefox-esr" "Mozilla Firefox ESR" "$FIREFOX_ESR_BINS"; then
    SELECTED_ID="firefox-esr"
  fi
elif [[ "$ALLOW_SNAP_FALLBACK" -eq 1 ]] && FOUND_HELPER="$(find_helper_desktop firefox)" && helper_valid_for_web "$FOUND_HELPER" 1; then
  SELECTED_ID="firefox"
fi

[[ -n "$SELECTED_ID" ]] || exit 0
safe_ensure_dir_under "$TARGET_HOME" .config xfce4 || exit 0

NEW_HELPERS=""
if [[ -f "$HELPERS_FILE" && -s "$HELPERS_FILE" ]]; then
  if [[ -n "$EXISTING_WEBBROWSER" ]]; then
    replaced_wb=0
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^[[:space:]]*WebBrowser[[:space:]]*= ]]; then
        if [[ "$replaced_wb" -eq 0 ]]; then
          NEW_HELPERS+="WebBrowser=${SELECTED_ID}"$'\n'
          replaced_wb=1
        fi
      else
        NEW_HELPERS+="${line}"$'\n'
      fi
    done < "$HELPERS_FILE"
  else
    EXISTING_HELPERS="$(< "$HELPERS_FILE")"
    if [[ -n "$EXISTING_HELPERS" ]]; then
      NEW_HELPERS="${EXISTING_HELPERS}"$'\n'"WebBrowser=${SELECTED_ID}"$'\n'
    else
      NEW_HELPERS="WebBrowser=${SELECTED_ID}"$'\n'
    fi
  fi
else
  NEW_HELPERS="WebBrowser=${SELECTED_ID}"$'\n'
fi
safe_write_regular_file "$HELPERS_FILE" "$NEW_HELPERS" || true
XFCE_HELPER_SETUP
fi

# --- IM.codes branded wallpaper for unconfigured / auto-provisioned desktops ---
IMCODES_WALLPAPER_DIR="/usr/local/share/imcodes"
IMCODES_WALLPAPER_SVG="${IMCODES_WALLPAPER_DIR}/imcodes-wallpaper.svg"
IMCODES_WALLPAPER_PNG="${IMCODES_WALLPAPER_DIR}/imcodes-wallpaper.png"
install -d -m 0755 "$IMCODES_WALLPAPER_DIR"
cat > "$IMCODES_WALLPAPER_SVG" <<'WALLPAPER'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  <defs>
    <radialGradient id="bg-glow" cx="50%" cy="46%" r="62%" fx="50%" fy="46%">
      <stop offset="0%" stop-color="#111d33"/>
      <stop offset="48%" stop-color="#0b1220"/>
      <stop offset="100%" stop-color="#070b12"/>
    </radialGradient>
    <radialGradient id="grid-fade" cx="50%" cy="46%" r="44%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.75"/>
      <stop offset="65%" stop-color="#ffffff" stop-opacity="0.25"/>
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
    <mask id="grid-mask">
      <rect width="1920" height="1080" fill="url(#grid-fade)"/>
    </mask>
    <linearGradient id="im-beam" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#34d399"/>
      <stop offset="52%" stop-color="#22d3ee"/>
      <stop offset="100%" stop-color="#38bdf8"/>
    </linearGradient>
    <linearGradient id="im-card" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#162235" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="#0b1322" stop-opacity="0.96"/>
    </linearGradient>
    <pattern id="center-grid" width="60" height="60" patternUnits="userSpaceOnUse">
      <path d="M 60 0 L 0 0 0 60" fill="none" stroke="#94a3b8" stroke-width="1" stroke-opacity="0.14"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#070b12"/>
  <rect width="1920" height="1080" fill="url(#bg-glow)"/>
  <rect width="1920" height="1080" fill="url(#center-grid)" mask="url(#grid-mask)"/>
  <g opacity="0.36">
    <rect x="898" y="382" width="124" height="124" rx="28" fill="url(#im-card)" stroke="url(#im-beam)" stroke-opacity="0.55" stroke-width="1.5"/>
    <rect x="922" y="395" width="76" height="2.5" rx="1.25" fill="url(#im-beam)" opacity="0.85"/>
    <path d="M 914 416 L 914 402 L 928 402" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.72"/>
    <path d="M 992 402 L 1006 402 L 1006 416" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.72"/>
    <path d="M 914 472 L 914 486 L 928 486" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.72"/>
    <path d="M 992 486 L 1006 486 L 1006 472" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.72"/>
    <text x="960" y="452" text-anchor="middle" fill="#e2e8f0" font-family="DejaVu Sans, Noto Sans, Liberation Sans, sans-serif" font-size="38" font-weight="700" letter-spacing="2">IM</text>
    <text x="960" y="476" text-anchor="middle" fill="url(#im-beam)" font-family="DejaVu Sans, Noto Sans, Liberation Sans, sans-serif" font-size="17" font-weight="600" letter-spacing="1">.codes</text>
    <text x="960" y="548" text-anchor="middle" fill="#cbd5e1" font-family="DejaVu Sans, Noto Sans, Liberation Sans, sans-serif" font-size="16" font-weight="600" letter-spacing="4.5">POWERED BY IM.codes</text>
  </g>
</svg>
WALLPAPER
chmod 0644 "$IMCODES_WALLPAPER_SVG"

IMCODES_WALLPAPER_PATH="$IMCODES_WALLPAPER_SVG"
rm -f "$IMCODES_WALLPAPER_PNG"
if command -v rsvg-convert >/dev/null 2>&1; then
  rsvg-convert -w 1920 -h 1080 "$IMCODES_WALLPAPER_SVG" -o "$IMCODES_WALLPAPER_PNG" 2>/dev/null || rm -f "$IMCODES_WALLPAPER_PNG"
elif command -v python3 >/dev/null 2>&1; then
  python3 -c '
import sys
try:
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
    pb = GdkPixbuf.Pixbuf.new_from_file_at_scale(sys.argv[1], 1920, 1080, False)
    pb.savev(sys.argv[2], "png", [], [])
except Exception:
    sys.exit(1)
' "$IMCODES_WALLPAPER_SVG" "$IMCODES_WALLPAPER_PNG" 2>/dev/null || rm -f "$IMCODES_WALLPAPER_PNG"
elif command -v magick >/dev/null 2>&1; then
  magick -background none "$IMCODES_WALLPAPER_SVG" -resize 1920x1080 "$IMCODES_WALLPAPER_PNG" 2>/dev/null || rm -f "$IMCODES_WALLPAPER_PNG"
elif command -v convert >/dev/null 2>&1; then
  convert -background none "$IMCODES_WALLPAPER_SVG" -resize 1920x1080 "$IMCODES_WALLPAPER_PNG" 2>/dev/null || rm -f "$IMCODES_WALLPAPER_PNG"
fi
if [[ -s "$IMCODES_WALLPAPER_PNG" ]]; then
  chmod 0644 "$IMCODES_WALLPAPER_PNG"
  IMCODES_WALLPAPER_PATH="$IMCODES_WALLPAPER_PNG"
fi

run_as_target_user env HOME="$TARGET_HOME" \
  bash -s -- "$TARGET_HOME" "$IMCODES_WALLPAPER_PATH" <<'XFCE_WALLPAPER_SETUP' || true
set -euo pipefail
normalize_posix_path() {
  local p="$1"
  while [[ "$p" == *"//"* ]]; do
    p="${p//\/\///}"
  done
  while [[ "$p" == */ && "$p" != "/" ]]; do
    p="${p%/}"
  done
  printf '%s\n' "$p"
}
safe_ensure_dir_under() {
  local root="$1"
  shift
  local cur="$root" comp=""
  [[ -d "$cur" ]] || return 1
  for comp in "$@"; do
    cur="$cur/$comp"
    if [[ -L "$cur" ]]; then
      echo "WARN: refusing to traverse symlink $cur" >&2
      return 1
    elif [[ -e "$cur" ]]; then
      if [[ ! -d "$cur" ]]; then
        echo "WARN: unexpected non-directory at $cur" >&2
        return 1
      fi
    else
      mkdir -m 0700 "$cur" || return 1
    fi
  done
  return 0
}
safe_write_regular_file() {
  local target_file="$1"
  local content="$2"
  local parent_dir="${target_file%/*}"
  if [[ -L "$target_file" ]]; then
    echo "WARN: refusing to modify symlink $target_file" >&2
    return 1
  fi
  if [[ -e "$target_file" && ! -f "$target_file" ]]; then
    echo "WARN: refusing to overwrite non-regular file $target_file" >&2
    return 1
  fi
  local tmp_file=""
  tmp_file="$(mktemp "$parent_dir/.imcodes-tmp.XXXXXX")" || return 1
  if ! printf '%s' "$content" > "$tmp_file" || ! chmod 0644 "$tmp_file" || ! mv -f "$tmp_file" "$target_file"; then
    rm -f "$tmp_file"
    return 1
  fi
  return 0
}
xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  printf '%s' "$s"
}

TARGET_HOME="$(normalize_posix_path "$1")"
WALLPAPER_PATH="$2"
[[ -n "$TARGET_HOME" && -d "$TARGET_HOME" && -n "$WALLPAPER_PATH" ]] || exit 0

DESKTOP_XML="$TARGET_HOME/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml"
MANAGED_MARKER="$TARGET_HOME/.config/imcodes/managed-wallpaper"
# Never overwrite an existing user wallpaper configuration.
if [[ -e "$DESKTOP_XML" || -L "$DESKTOP_XML" ]]; then
  exit 0
fi

safe_ensure_dir_under "$TARGET_HOME" .config xfce4 xfconf xfce-perchannel-xml || exit 0
if [[ -e "$DESKTOP_XML" || -L "$DESKTOP_XML" ]]; then
  exit 0
fi
safe_ensure_dir_under "$TARGET_HOME" .config imcodes || exit 0
if [[ -L "$MANAGED_MARKER" ]]; then
  exit 0
fi

ESCAPED_WALLPAPER="$(xml_escape "$WALLPAPER_PATH")"
DESKTOP_XML_CONTENT="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<channel name=\"xfce4-desktop\" version=\"1.0\">
  <property name=\"backdrop\" type=\"empty\">
    <property name=\"screen0\" type=\"empty\">
      <property name=\"monitorscreen\" type=\"empty\">
        <property name=\"workspace0\" type=\"empty\">
          <property name=\"color-style\" type=\"int\" value=\"0\"/>
          <property name=\"image-style\" type=\"int\" value=\"5\"/>
          <property name=\"last-image\" type=\"string\" value=\"${ESCAPED_WALLPAPER}\"/>
          <property name=\"rgba1\" type=\"array\">
            <value type=\"double\" value=\"0.027451\"/>
            <value type=\"double\" value=\"0.043137\"/>
            <value type=\"double\" value=\"0.070588\"/>
            <value type=\"double\" value=\"1.000000\"/>
          </property>
        </property>
      </property>
      <property name=\"monitor0\" type=\"empty\">
        <property name=\"workspace0\" type=\"empty\">
          <property name=\"color-style\" type=\"int\" value=\"0\"/>
          <property name=\"image-style\" type=\"int\" value=\"5\"/>
          <property name=\"last-image\" type=\"string\" value=\"${ESCAPED_WALLPAPER}\"/>
          <property name=\"rgba1\" type=\"array\">
            <value type=\"double\" value=\"0.027451\"/>
            <value type=\"double\" value=\"0.043137\"/>
            <value type=\"double\" value=\"0.070588\"/>
            <value type=\"double\" value=\"1.000000\"/>
          </property>
        </property>
      </property>
      <property name=\"monitorVNC-0\" type=\"empty\">
        <property name=\"workspace0\" type=\"empty\">
          <property name=\"color-style\" type=\"int\" value=\"0\"/>
          <property name=\"image-style\" type=\"int\" value=\"5\"/>
          <property name=\"last-image\" type=\"string\" value=\"${ESCAPED_WALLPAPER}\"/>
          <property name=\"rgba1\" type=\"array\">
            <value type=\"double\" value=\"0.027451\"/>
            <value type=\"double\" value=\"0.043137\"/>
            <value type=\"double\" value=\"0.070588\"/>
            <value type=\"double\" value=\"1.000000\"/>
          </property>
        </property>
      </property>
    </property>
  </property>
</channel>
"
if safe_write_regular_file "$DESKTOP_XML" "$DESKTOP_XML_CONTENT"; then
  safe_write_regular_file "$MANAGED_MARKER" "wallpaper=${WALLPAPER_PATH}"$'\n' || true
fi
XFCE_WALLPAPER_SETUP

# --- persistent virtual display + session ----------------------------------
RUNTIME_DIR_NAME="imcodes-desktop"
DISPLAY_NUM_BARE="${DISPLAY_NUM#:}"

install -d -m 0755 /usr/local/lib/imcodes
cat > /usr/local/lib/imcodes/imcodes-desktop-session.sh <<SESSION
#!/usr/bin/env bash
# imcodes-linux-desktop-a11y-version: 1
# Launched by imcodes-desktop-session.service, as \$TARGET_USER, once Xvfb on
# \$DISPLAY_NUM is already up (After=imcodes-desktop-xvfb.service). Starts a
# dbus session bus (Firefox, XFCE, and AT-SPI2 all expect one; prefers binding
# unix:path=\${XDG_RUNTIME_DIR}/bus so imcodes-edge / open-computer-use discovers
# the session bus and org.a11y.Bus automatically), enables AT-SPI2 accessibility
# variables/switches (note: standalone Chromium/Chrome launches may additionally
# pass --force-renderer-accessibility if started before org.a11y.Bus appears),
# starts a per-session pulseaudio, and runs the full XFCE session.
set -euo pipefail
export DISPLAY="$DISPLAY_NUM"
export HOME="$TARGET_HOME"
export XDG_SESSION_TYPE="x11"

# Ensure snap binaries are in PATH if missing
if [[ ":\${PATH:-}:" != *":/snap/bin:"* ]]; then
  export PATH="\${PATH:+\${PATH}:}/snap/bin"
fi

# Ensure snap and flatpak applications appear in XFCE menus and XDG discovery
export XDG_DATA_DIRS="\${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
if [[ ":\$XDG_DATA_DIRS:" != *":/var/lib/snapd/desktop:"* ]]; then
  export XDG_DATA_DIRS="\${XDG_DATA_DIRS}:/var/lib/snapd/desktop"
fi
if [[ ":\$XDG_DATA_DIRS:" != *":/var/lib/flatpak/exports/share:"* ]]; then
  export XDG_DATA_DIRS="\${XDG_DATA_DIRS}:/var/lib/flatpak/exports/share"
fi

# Enable AT-SPI2 accessibility across GTK, Qt, GNOME, Electron, and Chromium apps.
export ACCESSIBILITY_ENABLED=1
export GNOME_ACCESSIBILITY=1
export QT_ACCESSIBILITY=1
export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1
export NO_AT_BRIDGE=0
case ":\${GTK_MODULES:-}:" in
  *:gail:*) ;;
  *) export GTK_MODULES="\${GTK_MODULES:+\${GTK_MODULES}:}gail" ;;
esac
case ":\${GTK_MODULES:-}:" in
  *:atk-bridge:*) ;;
  *) export GTK_MODULES="\${GTK_MODULES:+\${GTK_MODULES}:}atk-bridge" ;;
esac

DBUS_DAEMON_PID=""
AT_SPI_PID=""
XFCE_PID=""
OWNED_BUS_SOCKET=""
OWNED_BUS_SOCKET_ID=""
OWNED_PRIVATE_SOCKET=""
OWNED_PRIVATE_SOCKET_ID=""
CLEANUP_DONE=0

imcodes_stat_uid() {
  if [[ "\${OSTYPE:-}" == darwin* ]]; then
    stat -f '%u' "\$1" 2>/dev/null || true
    return
  fi
  stat -c '%u' "\$1" 2>/dev/null || true
}

imcodes_stat_mode() {
  if [[ "\${OSTYPE:-}" == darwin* ]]; then
    stat -f '%Lp' "\$1" 2>/dev/null || true
    return
  fi
  stat -c '%a' "\$1" 2>/dev/null || true
}

imcodes_stat_dev_ino_uid() {
  if [[ "\${OSTYPE:-}" == darwin* ]]; then
    stat -f '%d:%i:%u' "\$1" 2>/dev/null || true
    return
  fi
  stat -c '%d:%i:%u' "\$1" 2>/dev/null || true
}

validate_safe_runtime_dir() {
  local dir="\${1:-}"
  [[ -n "\$dir" && -d "\$dir" && ! -L "\$dir" ]] || return 1
  local cur_uid="" dir_uid="" dir_mode=""
  cur_uid="\$(id -u 2>/dev/null || true)"
  dir_uid="\$(imcodes_stat_uid "\$dir")"
  [[ -n "\$cur_uid" && "\$dir_uid" == "\$cur_uid" ]] || return 1
  chmod 0700 "\$dir" 2>/dev/null || true
  dir_mode="\$(imcodes_stat_mode "\$dir")"
  [[ "\$dir_mode" =~ ^0*700\$ ]] || return 1
  return 0
}

REQUESTED_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/$RUNTIME_DIR_NAME}"
if validate_safe_runtime_dir "\$REQUESTED_RUNTIME_DIR"; then
  export XDG_RUNTIME_DIR="\$REQUESTED_RUNTIME_DIR"
elif validate_safe_runtime_dir "/run/$RUNTIME_DIR_NAME"; then
  export XDG_RUNTIME_DIR="/run/$RUNTIME_DIR_NAME"
else
  unset XDG_RUNTIME_DIR
fi

cleanup_owned_bus_socket() {
  if [[ -n "\$OWNED_BUS_SOCKET" && -n "\$OWNED_BUS_SOCKET_ID" ]]; then
    if [[ -S "\$OWNED_BUS_SOCKET" && ! -L "\$OWNED_BUS_SOCKET" ]]; then
      local cur_id=""
      cur_id="\$(imcodes_stat_dev_ino_uid "\$OWNED_BUS_SOCKET")"
      if [[ "\$cur_id" == "\$OWNED_BUS_SOCKET_ID" ]]; then
        rm -f "\$OWNED_BUS_SOCKET" 2>/dev/null || true
      fi
    fi
  fi
  if [[ -n "\$OWNED_PRIVATE_SOCKET" ]]; then
    if [[ -S "\$OWNED_PRIVATE_SOCKET" && ! -L "\$OWNED_PRIVATE_SOCKET" ]]; then
      local priv_id="" cur_uid=""
      if [[ -n "\$OWNED_PRIVATE_SOCKET_ID" ]]; then
        priv_id="\$(imcodes_stat_dev_ino_uid "\$OWNED_PRIVATE_SOCKET")"
        if [[ "\$priv_id" == "\$OWNED_PRIVATE_SOCKET_ID" ]]; then
          rm -f "\$OWNED_PRIVATE_SOCKET" 2>/dev/null || true
        fi
      else
        cur_uid="\$(id -u 2>/dev/null || true)"
        priv_id="\$(imcodes_stat_uid "\$OWNED_PRIVATE_SOCKET")"
        if [[ -n "\$cur_uid" && "\$priv_id" == "\$cur_uid" ]]; then
          rm -f "\$OWNED_PRIVATE_SOCKET" 2>/dev/null || true
        fi
      fi
    fi
  fi
  OWNED_BUS_SOCKET=""
  OWNED_BUS_SOCKET_ID=""
  OWNED_PRIVATE_SOCKET=""
  OWNED_PRIVATE_SOCKET_ID=""
}

cleanup_failed_dbus_start() {
  if [[ -n "\$DBUS_DAEMON_PID" ]]; then
    kill "\$DBUS_DAEMON_PID" 2>/dev/null || true
    wait "\$DBUS_DAEMON_PID" 2>/dev/null || true
    DBUS_DAEMON_PID=""
  fi
  cleanup_owned_bus_socket
}

cleanup_session_processes() {
  [[ "\$CLEANUP_DONE" -eq 0 ]] || return 0
  CLEANUP_DONE=1
  trap '' TERM INT
  if [[ -n "\$XFCE_PID" ]]; then
    kill "\$XFCE_PID" 2>/dev/null || true
    wait "\$XFCE_PID" 2>/dev/null || true
    XFCE_PID=""
  fi
  if [[ -n "\$AT_SPI_PID" ]]; then
    kill "\$AT_SPI_PID" 2>/dev/null || true
    wait "\$AT_SPI_PID" 2>/dev/null || true
    AT_SPI_PID=""
  fi
  if [[ -n "\$DBUS_DAEMON_PID" ]]; then
    kill "\$DBUS_DAEMON_PID" 2>/dev/null || true
    wait "\$DBUS_DAEMON_PID" 2>/dev/null || true
    DBUS_DAEMON_PID=""
  fi
  cleanup_owned_bus_socket
}

probe_dbus_socket_state() {
  local sock="\$1"
  command -v dbus-send >/dev/null 2>&1 || return 2
  local probe_out="" rc=0
  if command -v timeout >/dev/null 2>&1; then
    probe_out="\$(LC_ALL=C DBUS_SESSION_BUS_ADDRESS="unix:path=\${sock}" timeout 2 dbus-send \
      --session --dest=org.freedesktop.DBus --type=method_call --print-reply \
      /org/freedesktop/DBus org.freedesktop.DBus.GetId 2>&1)" || rc=\$?
  else
    probe_out="\$(LC_ALL=C DBUS_SESSION_BUS_ADDRESS="unix:path=\${sock}" dbus-send \
      --session --dest=org.freedesktop.DBus --type=method_call --print-reply \
      /org/freedesktop/DBus org.freedesktop.DBus.GetId 2>&1)" || rc=\$?
  fi
  if [[ "\$rc" -eq 0 ]]; then
    return 0
  fi
  if [[ "\$probe_out" == *"Connection refused"* || "\$probe_out" == *"No such file or directory"* ]]; then
    return 1
  fi
  return 2
}

start_fixed_xdg_dbus_daemon() {
  command -v dbus-daemon >/dev/null 2>&1 || return 1
  command -v ln >/dev/null 2>&1 || return 1
  validate_safe_runtime_dir "\${XDG_RUNTIME_DIR:-}" || return 1
  local cur_uid=""
  cur_uid="\$(id -u 2>/dev/null || true)"
  [[ -n "\$cur_uid" ]] || return 1

  local bus_socket="\${XDG_RUNTIME_DIR}/bus"
  # Never delete or follow a symlink, directory, or non-socket regular file at \$XDG_RUNTIME_DIR/bus.
  if [[ -L "\$bus_socket" || -d "\$bus_socket" ]]; then
    return 1
  fi
  if [[ -e "\$bus_socket" && ! -S "\$bus_socket" ]]; then
    return 1
  fi

  if [[ -S "\$bus_socket" ]]; then
    local stale_id="" probe_rc=0
    stale_id="\$(imcodes_stat_dev_ino_uid "\$bus_socket")"
    [[ -n "\$stale_id" && "\${stale_id##*:}" == "\$cur_uid" ]] || return 1
    probe_dbus_socket_state "\$bus_socket" || probe_rc=\$?
    if [[ "\$probe_rc" -eq 0 ]]; then
      # Live bus already belongs to this runtime dir; reuse without claiming ownership.
      export DBUS_SESSION_BUS_ADDRESS="unix:path=\${bus_socket}"
      return 0
    elif [[ "\$probe_rc" -eq 1 ]]; then
      # Confirmed dead socket with no listener (ECONNREFUSED): unlink only if identity is unchanged.
      local cur_id=""
      cur_id="\$(imcodes_stat_dev_ino_uid "\$bus_socket")"
      if [[ -S "\$bus_socket" && ! -L "\$bus_socket" && "\$cur_id" == "\$stale_id" ]]; then
        rm -f "\$bus_socket" 2>/dev/null || return 1
      else
        return 1
      fi
    else
      # Uncertain probe result (timeout / tool failure): preserve existing socket and fall back.
      return 1
    fi
  fi

  # Bind dbus-daemon to an exclusive per-launch private socket in \$XDG_RUNTIME_DIR, then atomically
  # publish it at \$XDG_RUNTIME_DIR/bus via non-overwriting hard link (ln -P -T) after chmod 0600.
  # Thus dbus-daemon only unlinks its private path on exit and never deletes a replacement bus.
  local private_sock="" try_n=0 candidate=""
  for try_n in 0 1 2 3 4; do
    if [[ "\$try_n" -eq 0 ]]; then
      candidate="\${XDG_RUNTIME_DIR}/.b\$\$"
    else
      candidate="\${XDG_RUNTIME_DIR}/.b\$\$.\${try_n}"
    fi
    if [[ ! -e "\$candidate" && ! -L "\$candidate" ]]; then
      private_sock="\$candidate"
      break
    fi
  done
  [[ -n "\$private_sock" && \${#private_sock} -le 107 ]] || return 1

  OWNED_PRIVATE_SOCKET="\$private_sock"
  OWNED_PRIVATE_SOCKET_ID=""
  dbus-daemon --session --nofork --address="unix:path=\${private_sock}" >/dev/null 2>&1 &
  DBUS_DAEMON_PID=\$!

  local _wait_i=0 ready=0
  for _wait_i in \$(seq 1 40); do
    if [[ -S "\$private_sock" && ! -L "\$private_sock" ]]; then
      ready=1
      break
    fi
    if ! kill -0 "\$DBUS_DAEMON_PID" 2>/dev/null; then
      break
    fi
    sleep 0.05
  done
  if [[ "\$ready" -ne 1 ]]; then
    cleanup_failed_dbus_start
    return 1
  fi

  local created_id="" created_mode=""
  created_id="\$(imcodes_stat_dev_ino_uid "\$private_sock")"
  if [[ -z "\$created_id" || "\${created_id##*:}" != "\$cur_uid" ]]; then
    cleanup_failed_dbus_start
    return 1
  fi
  OWNED_PRIVATE_SOCKET_ID="\$created_id"

  chmod 0600 "\$private_sock" 2>/dev/null || true
  created_mode="\$(imcodes_stat_mode "\$private_sock")"
  if [[ ! "\$created_mode" =~ ^0*600\$ ]]; then
    cleanup_failed_dbus_start
    return 1
  fi

  if [[ -e "\$bus_socket" || -L "\$bus_socket" ]]; then
    cleanup_failed_dbus_start
    return 1
  fi
  if [[ "\${OSTYPE:-}" == darwin* ]]; then
    if ! ln "\$private_sock" "\$bus_socket" 2>/dev/null; then
      cleanup_failed_dbus_start
      return 1
    fi
  elif ! ln -P -T "\$private_sock" "\$bus_socket" 2>/dev/null; then
    cleanup_failed_dbus_start
    return 1
  fi

  local published_id=""
  published_id="\$(imcodes_stat_dev_ino_uid "\$bus_socket")"
  if [[ -z "\$published_id" || "\$published_id" != "\$created_id" ]]; then
    cleanup_failed_dbus_start
    return 1
  fi

  OWNED_BUS_SOCKET="\$bus_socket"
  OWNED_BUS_SOCKET_ID="\$published_id"
  export DBUS_SESSION_BUS_ADDRESS="unix:path=\${bus_socket}"
  return 0
}

run_imcodes_session_body() {
  pulseaudio --start --exit-idle-time=-1 2>/dev/null || true

  # Enable GNOME/GTK/XFCE toolkit accessibility and launch AT-SPI2 bus (best-effort).
  if command -v gsettings >/dev/null 2>&1; then
    gsettings set org.gnome.desktop.interface toolkit-accessibility true 2>/dev/null || true
  fi
  if command -v xfconf-query >/dev/null 2>&1; then
    xfconf-query -c xfce4-session -p /general/StartAssistiveTechnologies -n -t bool -s true 2>/dev/null \
      || xfconf-query -c xfce4-session -p /general/StartAssistiveTechnologies -s true 2>/dev/null \
      || true
  fi
  local at_spi_bin="" candidate=""
  for candidate in \
    "\$(command -v at-spi-bus-launcher 2>/dev/null || true)" \
    /usr/libexec/at-spi-bus-launcher \
    /usr/lib/at-spi2-core/at-spi-bus-launcher \
    /usr/lib64/at-spi2-core/at-spi-bus-launcher; do
    if [[ -n "\$candidate" && -x "\$candidate" ]]; then
      at_spi_bin="\$candidate"
      break
    fi
  done
  if [[ -n "\$at_spi_bin" ]]; then
    "\$at_spi_bin" --launch-immediately >/dev/null 2>&1 &
    AT_SPI_PID=\$!
  fi

  IMCODES_WP="/usr/local/share/imcodes/imcodes-wallpaper.svg"
  if [[ -s "/usr/local/share/imcodes/imcodes-wallpaper.png" ]]; then
    IMCODES_WP="/usr/local/share/imcodes/imcodes-wallpaper.png"
  fi
  normalize_posix_path() {
    local p="\$1"
    while [[ "\$p" == *"//"* ]]; do
      p="\${p//\\/\\///}"
    done
    while [[ "\$p" == */ && "\$p" != "/" ]]; do
      p="\${p%/}"
    done
    printf "%s\n" "\$p"
  }
  path_components_safe_under() {
    local root="\$1"
    local target="\$2"
    [[ -n "\$root" && -d "\$root" && ! -L "\$root" ]] || return 1
    if [[ "\$target" == "\$root" ]]; then
      return 0
    fi
    [[ "\$target" == "\$root/"* ]] || return 1
    local rel="\${target#"\$root/"}"
    local cur="\$root" seg=""
    local IFS=/
    for seg in \$rel; do
      [[ -n "\$seg" && "\$seg" != "." && "\$seg" != ".." ]] || return 1
      cur="\$cur/\$seg"
      if [[ -L "\$cur" ]]; then
        return 1
      fi
    done
    return 0
  }
  HOME_NORM="\$(normalize_posix_path "\${HOME:-}")"
  CFG_ROOT="\$(normalize_posix_path "\${XDG_CONFIG_HOME:-\$HOME_NORM/.config}")"
  DESKTOP_XML="\${CFG_ROOT}/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml"
  MANAGED_MARKER="\${HOME_NORM}/.config/imcodes/managed-wallpaper"
  MANAGED_OK=0
  if path_components_safe_under "\$HOME_NORM" "\$CFG_ROOT" \
    && path_components_safe_under "\$HOME_NORM" "\$DESKTOP_XML" \
    && path_components_safe_under "\$HOME_NORM" "\$MANAGED_MARKER" \
    && [[ -f "\$MANAGED_MARKER" && ! -L "\$MANAGED_MARKER" ]] \
    && [[ -f "\$DESKTOP_XML" && ! -L "\$DESKTOP_XML" ]] \
    && grep -qE "^wallpaper=/usr/local/share/imcodes/imcodes-wallpaper\\.(svg|png)\$" "\$MANAGED_MARKER" 2>/dev/null \
    && grep -qE "/usr/local/share/imcodes/imcodes-wallpaper\\.(svg|png)" "\$DESKTOP_XML" 2>/dev/null; then
    MANAGED_OK=1
  fi
  if [[ "\$MANAGED_OK" -eq 1 && -s "\$IMCODES_WP" ]]; then
    (
      set +e
      sleep 2
      LIST_OUTPUT=""
      if command -v xfconf-query >/dev/null 2>&1 && LIST_OUTPUT="\$(xfconf-query -c xfce4-desktop -l 2>/dev/null)"; then
        apply_ws() {
          local ws_base="\$1"
          local last_prop="\${ws_base}/last-image"
          local style_prop="\${ws_base}/image-style"
          local cur=""
          local cur_style=""
          if grep -Fqx "\$style_prop" <<< "\$LIST_OUTPUT"; then
            if ! cur_style="\$(xfconf-query -c xfce4-desktop -p "\$style_prop" 2>/dev/null)"; then
              return 0
            fi
            if [[ "\$cur_style" == "0" ]]; then
              return 0
            fi
          fi
          if grep -Fqx "\$last_prop" <<< "\$LIST_OUTPUT"; then
            if ! cur="\$(xfconf-query -c xfce4-desktop -p "\$last_prop" 2>/dev/null)"; then
              return 0
            fi
            case "\$cur" in
              ""|/usr/share/backgrounds/*|/usr/share/xfce4/backdrops/*|/usr/share/images/desktop-base/*|/usr/share/wallpapers/*|/usr/local/share/imcodes/imcodes-wallpaper.*) ;;
              *) return 0 ;;
            esac
          fi
          xfconf-query -c xfce4-desktop -p "\${ws_base}/color-style" -n -t int -s 0 2>/dev/null || xfconf-query -c xfce4-desktop -p "\${ws_base}/color-style" -s 0 2>/dev/null || true
          xfconf-query -c xfce4-desktop -p "\${ws_base}/image-style" -n -t int -s 5 2>/dev/null || xfconf-query -c xfce4-desktop -p "\${ws_base}/image-style" -s 5 2>/dev/null || true
          xfconf-query -c xfce4-desktop -p "\${ws_base}/rgba1" -n -t double -s 0.027451 -t double -s 0.043137 -t double -s 0.070588 -t double -s 1.000000 2>/dev/null || true
          xfconf-query -c xfce4-desktop -p "\$last_prop" -n -t string -s "\$IMCODES_WP" 2>/dev/null || xfconf-query -c xfce4-desktop -p "\$last_prop" -s "\$IMCODES_WP" 2>/dev/null || true
        }
        while IFS= read -r prop; do
          [[ -n "\$prop" ]] || continue
          apply_ws "\${prop%/last-image}"
        done < <(grep -E "/last-image\$" <<< "\$LIST_OUTPUT" || true)
        if command -v xrandr >/dev/null 2>&1; then
          while IFS= read -r mon; do
            [[ -n "\$mon" ]] || continue
            apply_ws "/backdrop/screen0/monitor\${mon}/workspace0"
          done < <(xrandr --listmonitors 2>/dev/null | awk "NR>1 {print \\\$NF}" || true)
        fi
        for mon in screen default Xvfb VNC-0 0; do
          apply_ws "/backdrop/screen0/monitor\${mon}/workspace0"
        done
        xfdesktop --reload 2>/dev/null || true
      fi
    ) >/dev/null 2>&1 &
  fi
  if [[ -n "\$DBUS_DAEMON_PID" || -n "\$AT_SPI_PID" ]]; then
    startxfce4 &
    XFCE_PID=\$!
    local xfce_rc=0
    wait "\$XFCE_PID" || xfce_rc=\$?
    cleanup_session_processes
    return "\$xfce_rc"
  fi
  exec startxfce4
}

trap cleanup_session_processes EXIT
trap 'cleanup_session_processes; exit 143' TERM
trap 'cleanup_session_processes; exit 130' INT

if [[ "\${1:-}" == "--imcodes-inner" ]]; then
  run_imcodes_session_body
  exit \$?
fi

if start_fixed_xdg_dbus_daemon; then
  run_imcodes_session_body
  exit \$?
fi

trap - EXIT TERM INT
exec dbus-launch --exit-with-session "\$0" --imcodes-inner
SESSION
chmod 0755 /usr/local/lib/imcodes/imcodes-desktop-session.sh
printf '%s\n' "$DISPLAY_NUM" > /usr/local/lib/imcodes/desktop-display
chmod 0644 /usr/local/lib/imcodes/desktop-display

cat > /etc/systemd/system/imcodes-desktop-xvfb.service <<UNIT
[Unit]
Description=IM.codes virtual X display for remote-desktop testing ($DISPLAY_NUM)
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/Xvfb $DISPLAY_NUM -screen 0 $RESOLUTION -nolisten tcp -ac
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/imcodes-desktop-session.service <<UNIT
[Unit]
Description=IM.codes desktop session (XFCE) on $DISPLAY_NUM
After=imcodes-desktop-xvfb.service
Requires=imcodes-desktop-xvfb.service

[Service]
Type=simple
User=$TARGET_USER
Group=$TARGET_GROUP
Environment=XDG_SESSION_TYPE=x11
RuntimeDirectory=$RUNTIME_DIR_NAME
RuntimeDirectoryMode=0700
ExecStart=/usr/local/lib/imcodes/imcodes-desktop-session.sh
Restart=on-failure
RestartSec=2
TimeoutStopSec=10

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable imcodes-desktop-xvfb.service
systemctl restart imcodes-desktop-xvfb.service
# Xvfb needs a moment to actually start accepting connections before the
# session tries to attach to it.
DISPLAY_READY=0
for _ in $(seq 1 20); do
  if DISPLAY="$DISPLAY_NUM" xdpyinfo >/dev/null 2>&1; then
    DISPLAY_READY=1
    break
  fi
  sleep 0.5
done
if [[ "$DISPLAY_READY" -ne 1 ]]; then
  echo "Xvfb did not become ready on display $DISPLAY_NUM" >&2
  exit 1
fi
systemctl enable imcodes-desktop-session.service
systemctl restart imcodes-desktop-session.service
sleep 1
SESSION_READY=0
for _ in $(seq 1 10); do
  if systemctl is-active --quiet imcodes-desktop-session.service; then
    SESSION_READY=1
    break
  fi
  sleep 0.5
done
if [[ "$SESSION_READY" -ne 1 ]]; then
  echo "imcodes-desktop-session.service did not stay active" >&2
  systemctl status imcodes-desktop-session.service --no-pager -l >&2 || true
  exit 1
fi

if [[ "$WITH_VNC" -eq 1 ]]; then
  cat > /etc/systemd/system/imcodes-desktop-vnc.service <<UNIT
[Unit]
Description=IM.codes x11vnc server for $DISPLAY_NUM
After=imcodes-desktop-session.service
Requires=imcodes-desktop-xvfb.service

[Service]
Type=simple
User=$TARGET_USER
Group=$TARGET_GROUP
Environment=DISPLAY=$DISPLAY_NUM
# -nopw: this box is a disposable/isolated remote-desktop test target, not a
# credential boundary -- IM.codes' own session/route-authority layer is what
# actually gates who can drive it. A box exposed on a hostile network needs
# -rfbauth with a real password file instead; this script does not attempt
# to guess which situation the caller is in.
ExecStart=/usr/bin/x11vnc -display $DISPLAY_NUM -rfbport $VNC_PORT -forever -shared -nopw -quiet
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable imcodes-desktop-vnc.service
  systemctl restart imcodes-desktop-vnc.service
fi

echo "== done =="
echo "DISPLAY=$DISPLAY_NUM as user $TARGET_USER (systemctl status imcodes-desktop-session)"
if [[ "$WITH_VNC" -eq 1 ]]; then
  echo "x11vnc listening on 127.0.0.1:$VNC_PORT (no auth -- see the unit's own comment)"
fi
