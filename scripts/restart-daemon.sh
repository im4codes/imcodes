#!/usr/bin/env bash
# Rebuild, relink, and restart the local imcodes daemon service (dev only).
# Usage: ./scripts/restart-daemon.sh
#
# This upgrades the locally linked CLI/daemon from the current checkout:
#   1. install/update deps
#   2. build the repo
#   3. refresh the global npm link
#   4. restart the daemon service without rebuilding again (detached, so the
#      restart survives the parent shell / calling daemon exiting)

set -euo pipefail
cd "$(dirname "$0")/.."
PROJECT_ROOT="$(pwd)"

if [[ -f package-lock.json ]]; then
  LOCK_HASH_FILE="node_modules/.restart-daemon-lock.sha256"
  if command -v sha256sum >/dev/null 2>&1; then
    LOCK_HASH="$(sha256sum package-lock.json)"
    LOCK_HASH="${LOCK_HASH%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    LOCK_HASH="$(shasum -a 256 package-lock.json)"
    LOCK_HASH="${LOCK_HASH%% *}"
  else
    LOCK_HASH="$(node -e "const c=require('node:crypto'),f=require('node:fs');process.stdout.write(c.createHash('sha256').update(f.readFileSync('package-lock.json')).digest('hex'))")"
  fi
  if [[ -d node_modules && -f "$LOCK_HASH_FILE" ]] && [[ "$(cat "$LOCK_HASH_FILE" 2>/dev/null || true)" == "$LOCK_HASH" ]]; then
    echo "Dependencies unchanged (package-lock.json matches); skipping npm ci."
  else
    if [[ -L node_modules ]]; then
      rm -f node_modules
      mkdir -p node_modules
    fi
    npm ci
    mkdir -p node_modules
    printf '%s\n' "$LOCK_HASH" >"$LOCK_HASH_FILE"
  fi
else
  npm install
fi
npm run build
npm link --force

PROJECT_ROOT="$PROJECT_ROOT" node --input-type=module <<'NODE'
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const projectRoot = process.env.PROJECT_ROOT;
const localManifestPath = join(projectRoot, 'dist/.build-manifest.json');
if (!existsSync(localManifestPath)) {
  throw new Error(`missing local build manifest: ${localManifestPath}`);
}
const imcodesBin = execFileSync('bash', ['-lc', 'command -v imcodes'], { encoding: 'utf8' }).trim();
if (!imcodesBin) throw new Error('imcodes is not on PATH after npm link');
const resolverUrl = pathToFileURL(join(projectRoot, 'scripts/resolve-linked-imcodes-root.mjs')).href;
const { resolveLinkedImcodesPackageRoot } = await import(resolverUrl);
const linkedRoot = resolveLinkedImcodesPackageRoot(imcodesBin);

const linkedManifestPath = join(linkedRoot, 'dist/.build-manifest.json');
if (!existsSync(linkedManifestPath)) {
  throw new Error(`linked package missing build manifest: ${linkedManifestPath}`);
}
const localManifest = JSON.parse(readFileSync(localManifestPath, 'utf8'));
const linkedManifest = JSON.parse(readFileSync(linkedManifestPath, 'utf8'));
const mismatches = [];
if (localManifest.buildId !== linkedManifest.buildId) {
  mismatches.push(`buildId ${localManifest.buildId} != ${linkedManifest.buildId}`);
}
for (const [rel, hash] of Object.entries(localManifest.critical ?? {})) {
  if (linkedManifest.critical?.[rel] !== hash) {
    mismatches.push(`${rel} hash mismatch`);
  }
}
if (mismatches.length > 0) {
  throw new Error(`linked imcodes build does not match checkout (${linkedRoot}):\n${mismatches.join('\n')}`);
}
console.log(`Build manifest verified (${localManifest.buildId}) against ${linkedRoot}`);
NODE

if [[ "$(uname -s)" == "Linux" ]]; then
  SYSTEMD_RUN_SETENV=(--setenv="PATH=$PATH")
  # Desktop/XFCE/VNC/tmux/SSH shells often set DBUS_SESSION_BUS_ADDRESS to an
  # isolated dbus-launch bus that does not host org.freedesktop.systemd1. Point
  # systemd-analyze, systemd-run, and fallback systemctl at the real user bus.
  DEFAULT_XRD="${IMCODES_SYSTEMD_USER_RUNTIME_DIR:-/run/user/${EUID:-$(id -u 2>/dev/null || true)}}"
  if [[ "$DEFAULT_XRD" != "/" ]]; then
    DEFAULT_XRD="${DEFAULT_XRD%/}"
  fi
  if [[ -n "${XDG_RUNTIME_DIR:-}" && -S "${XDG_RUNTIME_DIR%/}/bus" && "${DBUS_SESSION_BUS_ADDRESS:-}" == "unix:path=${XDG_RUNTIME_DIR%/}/bus" ]]; then
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR%/}"
    SYSTEMD_RUN_SETENV+=(--setenv="XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" --setenv="DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS")
  elif [[ -n "$DEFAULT_XRD" && -S "$DEFAULT_XRD/bus" ]]; then
    export XDG_RUNTIME_DIR="$DEFAULT_XRD"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$DEFAULT_XRD/bus"
    SYSTEMD_RUN_SETENV+=(--setenv="XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" --setenv="DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS")
  elif [[ -n "$DEFAULT_XRD" && -S "$DEFAULT_XRD/systemd/private" ]]; then
    export XDG_RUNTIME_DIR="$DEFAULT_XRD"
    unset DBUS_SESSION_BUS_ADDRESS
    SYSTEMD_RUN_SETENV+=(--setenv="XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR")
  fi

  USER_SERVICE="$HOME/.config/systemd/user/imcodes.service"
  if [[ -f "$USER_SERVICE" && ! -L "$USER_SERVICE" ]]; then
    LOCAL_EXEC="ExecStart=$PROJECT_ROOT/bin/imcodes-launch.sh start --foreground"
    if ! grep -Fxq "$LOCAL_EXEC" "$USER_SERVICE" \
      || ! grep -Fxq "KillMode=control-group" "$USER_SERVICE" \
      || ! grep -Fxq "OOMPolicy=continue" "$USER_SERVICE" \
      || ! grep -Fxq "TimeoutStopSec=45s" "$USER_SERVICE" \
      || ! grep -Fxq "SendSIGKILL=yes" "$USER_SERVICE"; then
      backup="$USER_SERVICE.bak.$(date +%Y%m%d%H%M%S)"
      cp -p -- "$USER_SERVICE" "$backup"
      tmp="$(mktemp)"
      awk -v exec_line="$LOCAL_EXEC" '
        function emit_missing() {
          if (!replaced) { print exec_line; replaced=1 }
          if (!kill_mode) { print "KillMode=control-group"; kill_mode=1 }
          if (!oom_policy) { print "OOMPolicy=continue"; oom_policy=1 }
          if (!timeout_stop) { print "TimeoutStopSec=45s"; timeout_stop=1 }
          if (!send_sigkill) { print "SendSIGKILL=yes"; send_sigkill=1 }
        }
        /^\[Service\]$/ { in_service=1; print; next }
        /^\[/ { if (in_service) emit_missing(); in_service=0; print; next }
        in_service && /^ExecStart=/ { print exec_line; replaced=1; next }
        in_service && /^KillMode=/ { print "KillMode=control-group"; kill_mode=1; next }
        in_service && /^OOMPolicy=/ { if (!oom_policy) { print "OOMPolicy=continue"; oom_policy=1 } next }
        in_service && /^TimeoutStopSec=/ { print "TimeoutStopSec=45s"; timeout_stop=1; next }
        in_service && /^SendSIGKILL=/ { print "SendSIGKILL=yes"; send_sigkill=1; next }
        { print }
        END { if (in_service) emit_missing() }
      ' "$USER_SERVICE" >"$tmp"
      mv "$tmp" "$USER_SERVICE"
      if command -v systemd-analyze >/dev/null 2>&1 && ! systemd-analyze --user verify "$USER_SERVICE" >/dev/null 2>&1; then
        mv "$backup" "$USER_SERVICE"
        echo "Patched systemd unit failed verification; restored $backup" >&2
        exit 1
      fi
      echo "Patched systemd ExecStart, OOMPolicy=continue and bounded cgroup shutdown authority: $PROJECT_ROOT"
    fi
  fi
fi

# Spawn the restart fully detached:
#   - Linux user systemd owns the restart outside the calling process tree and
#     imcodes.service cgroup. setsid/nohup alone cannot escape cgroup teardown.
#   - setsid (or `nohup` fallback) protects against SIGHUP only, best effort when
#     the user manager is unavailable.
#   - stdout/stderr go to a log so we can inspect failures.
#   - `&` + `disown` releases it from the current shell's job table.
LOG="${TMPDIR:-/tmp}/imcodes-restart-daemon.log"
echo "Detaching restart; logs: $LOG"

if [[ "$(uname -s)" == "Linux" ]]; then
  LINUX_RESTART='
    exec >>"$1" 2>&1
    echo "=== Linux daemon restart started at $(date -Is)"
    status=0
    systemctl --user daemon-reload && systemctl --user restart imcodes || status=$?
    echo "=== Linux daemon restart finished at $(date -Is) (status=$status)"
    exit "$status"
  '
  RESTART_UNIT="imcodes-restart-$(date +%s)-$$"
  # Keep dispatch synchronous until the manager accepts the transient service;
  # do not --wait for restart, which may stop the very daemon running this tool.
  if command -v systemd-run >/dev/null 2>&1 && \
    systemd-run --user --unit="$RESTART_UNIT" --collect --quiet \
      --property=Type=exec "${SYSTEMD_RUN_SETENV[@]}" \
      "$BASH" -c "$LINUX_RESTART" imcodes-restart "$LOG" >>"$LOG" 2>&1; then
    echo "Restart dispatched via user systemd unit $RESTART_UNIT. Logs: $LOG"
    exit 0
  fi
  echo "User systemd dispatch unavailable; using best-effort setsid/nohup fallback (cannot escape service cgroup teardown)." | tee -a "$LOG" >&2
  if command -v setsid >/dev/null 2>&1; then
    setsid bash -c "$LINUX_RESTART" imcodes-restart "$LOG" </dev/null >>"$LOG" 2>&1 &
  else
    nohup bash -c "$LINUX_RESTART" imcodes-restart "$LOG" </dev/null >>"$LOG" 2>&1 &
  fi
elif [[ "$(uname -s)" == "Darwin" ]]; then
  # Do not call the nested CLI service-restart path from here. When this
  # helper is launched by the daemon itself, that nested CLI path can report
  # success without launchd actually replacing the old daemon PID. Drive
  # launchd directly, and keep a PID-file kill fallback for stuck processes.
  nohup bash -c '
    set -u
    echo "=== detached macOS restart at $(date)"
    plist="$HOME/Library/LaunchAgents/imcodes.daemon.plist"
    label="gui/$(id -u)/imcodes.daemon"
    pid_file="$HOME/.imcodes/daemon.pid"
    identity_file="$HOME/.imcodes/daemon.lock.json"
    old_pid=""
    if [[ -f "$pid_file" ]]; then
      old_pid="$(tr -dc "0-9" <"$pid_file" 2>/dev/null || true)"
    fi
    if [[ -z "$old_pid" ]]; then
      old_pid="$(launchctl list 2>/dev/null | awk "/[[:space:]]imcodes[.]daemon$/ { print \$1; exit }")"
    fi
    if ! [[ "$old_pid" =~ ^[0-9]+$ ]]; then
      old_pid=""
    fi

    # A numeric PID is not authority: the kernel may already have reused it.
    # Require the exact lock-owner process-start token before sending signals.
    if [[ -n "$old_pid" ]]; then
      recorded_start="$(node -e "try { const m = JSON.parse(require(\"fs\").readFileSync(process.argv[1], \"utf8\")); if (m.pid === Number(process.argv[2]) && typeof m.startToken === \"string\") process.stdout.write(m.startToken); } catch {}" "$identity_file" "$old_pid")"
      current_start="$(ps -o lstart= -p "$old_pid" 2>/dev/null | awk "{\$1=\$1; if (length) print \"ps:\" \$0}")"
      if [[ -z "$recorded_start" || "$recorded_start" != "$current_start" ]]; then
        echo "refusing PID-only restart cleanup for $old_pid: exact PID+start identity unavailable or stale"
        old_pid=""
      fi
    fi

    launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || launchctl unload "$plist" 2>/dev/null || true

    if [[ -n "$old_pid" && "$old_pid" != "$$" ]] && kill -0 "$old_pid" 2>/dev/null; then
      kill -TERM "$old_pid" 2>/dev/null || true
      for _ in 1 2 3 4 5; do
        sleep 1
        if ! kill -0 "$old_pid" 2>/dev/null; then
          break
        fi
      done
      if kill -0 "$old_pid" 2>/dev/null; then
        kill -KILL "$old_pid" 2>/dev/null || true
      fi
    fi

    launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null || launchctl load -w "$plist"
    launchctl kickstart -k "$label" 2>/dev/null || true
    echo "=== detached macOS restart done at $(date)"
  ' </dev/null >>"$LOG" 2>&1 &
elif command -v setsid >/dev/null 2>&1; then
  setsid bash -c 'imcodes service restart --no-build' </dev/null >>"$LOG" 2>&1 &
else
  # macOS lacks setsid by default — `nohup` + new process group is good enough.
  nohup bash -c 'imcodes service restart --no-build' </dev/null >>"$LOG" 2>&1 &
fi
disown || true

echo "Restart dispatched (pid $!). Daemon will come back on its own."
