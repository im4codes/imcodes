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
  is_managed_imcodes_unit() {
    awk '
      BEGIN { sec=""; desc=""; has_desc=0; svc_type=""; has_type=0; exec=""; has_exec=0; exec_count=0; has_service=0 }
      {
        line = $0
        sub(/\r$/, "", line)
        sub(/^[[:space:]]+/, "", line)
        sub(/[[:space:]]+$/, "", line)
        if (line == "" || substr(line, 1, 1) == "#" || substr(line, 1, 1) == ";") next
        if (line ~ /^\[[^]]+\]$/) {
          sec = substr(line, 2, length(line) - 2)
          if (sec == "Service") has_service = 1
          next
        }
        eq = index(line, "=")
        if (eq <= 1) next
        key = substr(line, 1, eq - 1)
        sub(/[[:space:]]+$/, "", key)
        val = substr(line, eq + 1)
        sub(/^[[:space:]]+/, "", val)
        if (sec == "Unit" && key == "Description") {
          has_desc = 1
          desc = val
        } else if (sec == "Service" && key == "Type") {
          has_type = 1
          svc_type = val
        } else if (sec == "Service" && key == "ExecStart") {
          has_exec = 1
          exec_count++
          exec = val
        }
      }
      END {
        if (!has_service || exec_count != 1 || !has_exec || exec == "") exit 1
        if (has_type && tolower(svc_type) != "simple") exit 1
        trusted_desc = 0
        if (has_desc) {
          d = tolower(desc)
          if (d ~ /^(im[.]codes([[:space:]]+coding)?[[:space:]]+daemon([[:space:]]+[(][^)]+[)])?|imcodes)$/) {
            trusted_desc = 1
          } else {
            exit 1
          }
        }
        if (exec !~ /[[:space:]]start([[:space:]]+--foreground)?$/) exit 1
        rest = exec
        sub(/[[:space:]]+start([[:space:]]+--foreground)?$/, "", rest)
        if (rest ~ /^"[^"]+"$/ || rest !~ /[[:space:]]/) {
          prog = rest
          if (prog ~ /^"[^"]+"$/) prog = substr(prog, 2, length(prog) - 2)
          if (tolower(prog) ~ /(^|\/)(imcodes-launch[.]sh|imcodes)$/) exit 0
          exit 1
        }
        if (rest ~ /^"[^"]+"[[:space:]]+/) {
          endq = index(substr(rest, 2), "\"")
          if (endq <= 0) exit 1
          bin = substr(rest, 2, endq - 1)
          script = substr(rest, endq + 3)
          sub(/^[[:space:]]+/, "", script)
        } else {
          sp = match(rest, /[[:space:]]+/)
          if (sp <= 0) exit 1
          bin = substr(rest, 1, sp - 1)
          script = substr(rest, sp + RLENGTH)
        }
        if (script ~ /^"[^"]+"$/) script = substr(script, 2, length(script) - 2)
        if (script == "" || (script ~ /[[:space:]]/ && rest !~ /"$/)) exit 1
        if (tolower(bin) !~ /(^|\/)node[^\/]*$/) exit 1
        ls = tolower(script)
        if (ls ~ /(^|\/)([.]imcodes|imcodes(-[^\/]+)?)\/.*(index[.]js|imcodes([.]js)?)$/ || ls ~ /(^|\/)imcodes([.]js)?$/) exit 0
        if (trusted_desc && ls ~ /(^|\/)dist\/src\/index[.]js$/) exit 0
        exit 1
      }
    ' "$1"
  }

  if [[ -f "$USER_SERVICE" && ! -L "$USER_SERVICE" ]]; then
    if ! is_managed_imcodes_unit "$USER_SERVICE"; then
      echo "Skipping unmanaged custom systemd unit: $USER_SERVICE"
    else
      LOCAL_EXEC="ExecStart=$PROJECT_ROOT/bin/imcodes-launch.sh start --foreground"
      tmp="$(mktemp)"
      awk -v exec_line="$LOCAL_EXEC" '
        BEGIN { replaced=0; kill_mode=0; oom_policy=0; timeout_stop=0; send_sigkill=0; in_service=0; blank_n=0; eol_cr="" }
        function flush_blanks(    bi) {
          for (bi = 1; bi <= blank_n; bi++) print blank_buf[bi]
          blank_n = 0
        }
        function emit_missing() {
          if (!replaced) { print exec_line eol_cr; replaced=1 }
          if (!kill_mode) { print "KillMode=control-group" eol_cr; kill_mode=1 }
          if (!oom_policy) { print "OOMPolicy=continue" eol_cr; oom_policy=1 }
          if (!timeout_stop) { print "TimeoutStopSec=45s" eol_cr; timeout_stop=1 }
          if (!send_sigkill) { print "SendSIGKILL=yes" eol_cr; send_sigkill=1 }
          flush_blanks()
        }
        {
          raw = $0
          if (eol_cr == "" && raw ~ /\r$/) eol_cr = "\r"
          trimmed = raw
          sub(/\r$/, "", trimmed)
          sub(/^[[:space:]]+/, "", trimmed)
          sub(/[[:space:]]+$/, "", trimmed)
          if (trimmed ~ /^\[[^]]+\]$/) {
            if (in_service) emit_missing()
            in_service = (trimmed == "[Service]") ? 1 : 0
            print raw
            next
          }
          if (!in_service) {
            print raw
            next
          }
          if (trimmed == "") {
            blank_n++
            blank_buf[blank_n] = raw
            next
          }
          flush_blanks()
          if (substr(trimmed, 1, 1) == "#" || substr(trimmed, 1, 1) == ";") {
            print raw
            next
          }
          eq = index(trimmed, "=")
          if (eq > 1) {
            key = substr(trimmed, 1, eq - 1)
            sub(/[[:space:]]+$/, "", key)
            if (key == "ExecStart") { if (!replaced) { print exec_line eol_cr; replaced=1 } next }
            if (key == "KillMode") { if (!kill_mode) { print "KillMode=control-group" eol_cr; kill_mode=1 } next }
            if (key == "OOMPolicy") { if (!oom_policy) { print "OOMPolicy=continue" eol_cr; oom_policy=1 } next }
            if (key == "TimeoutStopSec") { if (!timeout_stop) { print "TimeoutStopSec=45s" eol_cr; timeout_stop=1 } next }
            if (key == "SendSIGKILL") { if (!send_sigkill) { print "SendSIGKILL=yes" eol_cr; send_sigkill=1 } next }
          }
          print raw
        }
        END { if (in_service) emit_missing() }
      ' "$USER_SERVICE" >"$tmp"
      if cmp -s "$USER_SERVICE" "$tmp"; then
        rm -f "$tmp"
      else
        backup="$USER_SERVICE.bak.$(date +%Y%m%d%H%M%S)"
        cp -p -- "$USER_SERVICE" "$backup"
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
fi

# Spawn the restart fully detached:
#   - Linux user systemd owns the restart outside the calling process tree and
#     imcodes.service cgroup. setsid/nohup alone cannot escape cgroup teardown.
#   - setsid (or `nohup` fallback) protects against SIGHUP only, best effort when
#     the user manager is unavailable.
#   - stdout/stderr go to a log so we can inspect failures.
#   - `&` + `disown` releases it from the current shell's job table.
LOG="${TMPDIR:-/tmp}/imcodes-restart-daemon-${EUID:-${UID:-0}}.log"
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
