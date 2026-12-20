# imcodes-aikvm-bridge

User-space Windows bridge for IM.codes AIKVM over a USB CDC-ACM serial link (`/dev/ttyGS0` on the Linux KVM host paired with a Windows `COMx` port via the built-in `usbser.sys` driver — no custom driver installation required).

Capabilities advertised in `ping`:
- `ui_tree` — UI Automation tree inspection (`get_ui_tree`)
- `type_text` — IME-bypassing Unicode text input (`type_text` via Win32 `SendInput(KEYEVENTF_UNICODE)`, mapping `\r\n`/`\r`/`\n` to `VK_RETURN` and `\t` to `VK_TAB` while preserving UTF-16 surrogate pairs)

## 1. Enable `acm.usb0` in Linux ConfigFS Composite Gadget

Add an ACM serial function alongside your existing HID/MSD functions. Set `GADGET` to your existing composite gadget directory. The script pre-checks required directories, saves and unbinds `UDC` before linking `acm.usb0`, and rolls back on failure (removing only a newly created symlink and restoring `PREV_UDC` so existing HID/MSD stays online):

```sh
set -eu
GADGET="${GADGET:?set GADGET to /sys/kernel/config/usb_gadget/<name>}"
test -f "$GADGET/UDC"
test -d "$GADGET/functions"
test -d "$GADGET/configs/c.1"
PREV_UDC="$(cat "$GADGET/UDC")"
test -n "$PREV_UDC"
LINK="$GADGET/configs/c.1/acm.usb0"
CREATED_LINK=0
UNBOUND=0
rollback() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    if [ "$CREATED_LINK" -eq 1 ]; then
      rm -f "$LINK"
    fi
    if [ "$UNBOUND" -eq 1 ]; then
      printf '%s\n' "$PREV_UDC" > "$GADGET/UDC" || true
    fi
  fi
}
trap rollback EXIT
printf '\n' > "$GADGET/UDC"
UNBOUND=1
mkdir -p "$GADGET/functions/acm.usb0"
if [ ! -e "$LINK" ] && [ ! -L "$LINK" ]; then
  ln -s "$GADGET/functions/acm.usb0" "$LINK"
  CREATED_LINK=1
fi
printf '%s\n' "$PREV_UDC" > "$GADGET/UDC"
UNBOUND=0
trap - EXIT
test -c "${IMCODES_KVM_UI_SERIAL_DEV:-/dev/ttyGS0}" && echo "ACM serial ready"
```

Note: USB gadget controllers with limited TX FIFOs (for example 5-TX-FIFO controllers) may fail to rebind when HID + MSD + ACM exceed available endpoints; if rebinding fails, the rollback trap removes the newly added `acm.usb0` link and restores the previous HID/MSD gadget.

You can override the Linux serial device path with `IMCODES_KVM_UI_SERIAL_DEV`. Windows automatically binds `usbser.sys` and exposes a `USB Serial Device (COMx)` matching the gadget VID/PID (`1d6b:0104` by default).

## 2. Run `imcodes-aikvm-bridge.exe` on Windows

Copy `imcodes-aikvm-bridge.exe` to the target Windows machine (for example via virtual MSD or standard deployment) and run it inside the interactive user session:

```powershell
# Auto-discover COM port by gadget VID/PID (default 1d6b:0104)
.\imcodes-aikvm-bridge.exe

# Or specify an explicit COM port
.\imcodes-aikvm-bridge.exe --port COM5

# Local self-check or clean stop
.\imcodes-aikvm-bridge.exe --ping-local
.\imcodes-aikvm-bridge.exe --stop
```

## 3. UIAccess, UIPI, and Fallback Behavior

- Standard interactive processes (`asInvoker`) can inspect and type into normal same-integrity windows immediately.
- When the foreground window runs at a higher integrity level (for example an elevated prompt/installer) and the bridge lacks UIAccess or elevation, Windows UIPI blocks `SendInput` before posting any event. The bridge returns `input_blocked` (zero events sent), and `imcodes-edge` automatically falls back to physical USB HID.
- When `/dev/ttyGS0` is absent, disconnected, or an older bridge omits `type_text` from `ping.capabilities`, `imcodes-edge` caches the negative result briefly (3s when absent) and routes typing directly through physical USB HID without extra per-call latency.
- If a failure occurs *after* at least one input event has already been dispatched (or on post-write timeout/disconnect), the error is reported as `direct_input_partial_delivery` (preserving timeout info) and `imcodes-edge` fails closed without retrying or replaying via physical USB HID.
