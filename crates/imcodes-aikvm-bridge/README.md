# imcodes-aikvm-bridge

User-space Windows bridge for IM.codes AIKVM over a USB CDC-ACM serial link (`/dev/ttyGS0` on the Linux KVM host paired with a Windows `COMx` port via the built-in `usbser.sys` driver — no custom driver installation required).

Capabilities advertised in `ping`:
- `ui_tree` — UI Automation tree inspection (`get_ui_tree`)
- `type_text` — IME-bypassing Unicode text input (`type_text` via Win32 `SendInput(KEYEVENTF_UNICODE)`, mapping `\r\n`/`\r`/`\n` to `VK_RETURN` and `\t` to `VK_TAB` while preserving UTF-16 surrogate pairs)

## 1. Enable `acm.usb0` in Linux ConfigFS Composite Gadget

Add an ACM serial function alongside your existing HID/MSD functions inside the gadget directory (example paths shown for a generic ConfigFS gadget):

```sh
GADGET=/sys/kernel/config/usb_gadget/<gadget>
mkdir -p "$GADGET/functions/acm.usb0"
ln -s "$GADGET/functions/acm.usb0" "$GADGET/configs/c.1/"
# Rebind UDC after changing functions
UDC=$(cat "$GADGET/UDC")
echo "" > "$GADGET/UDC"
echo "$UDC" > "$GADGET/UDC"
```

After rebinding, the Linux host exposes `/dev/ttyGS0` (or override with `IMCODES_KVM_UI_SERIAL_DEV`). Windows automatically binds `usbser.sys` and exposes a `USB Serial Device (COMx)` matching the gadget VID/PID (`1d6b:0104` by default).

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
- If a failure occurs *after* at least one input event has already been dispatched (or on post-write timeout/disconnect), the error is reported as `direct_input_partial_delivery` / `timeout` and `imcodes-edge` fails closed without replaying via physical USB HID.
