$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$src = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class ImcodesWinFastInput {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetLastActivePopup(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT Point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, [In] INPUT[] pInputs, int cbSize);
  const uint GA_ROOT = 2;
  const uint INPUT_MOUSE = 0;
  const uint INPUT_KEYBOARD = 1;
  const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800;
  const uint MOUSEEVENTF_HWHEEL = 0x01000;
  const int WHEEL_DELTA = 120;
  const ushort VK_TAB = 0x09;
  const ushort VK_RETURN = 0x0D;
  public struct KeySpec {
    public ushort Vk;
    public bool Extended;
  }
  public static bool TryResolveVk(string rawKey, out KeySpec spec) {
    spec = new KeySpec { Vk = 0, Extended = false };
    if (string.IsNullOrEmpty(rawKey)) return false;
    string t = rawKey.Trim();
    if (t.Length == 0) return false;
    if (t.Length == 1) {
      char c = t[0];
      if (c >= 'a' && c <= 'z') { spec.Vk = (ushort)(c - 'a' + 0x41); return true; }
      if (c >= 'A' && c <= 'Z') { spec.Vk = (ushort)(c - 'A' + 0x41); return true; }
      if (c >= '0' && c <= '9') { spec.Vk = (ushort)(c - '0' + 0x30); return true; }
      switch (c) {
        case ' ': spec.Vk = 0x20; return true;
        case '-': spec.Vk = 0xBD; return true;
        case '=': spec.Vk = 0xBB; return true;
        case '[': spec.Vk = 0xDB; return true;
        case ']': spec.Vk = 0xDD; return true;
        case '\\': spec.Vk = 0xDC; return true;
        case ';': spec.Vk = 0xBA; return true;
        case '\'': spec.Vk = 0xDE; return true;
        case ',': spec.Vk = 0xBC; return true;
        case '.': spec.Vk = 0xBE; return true;
        case '/': spec.Vk = 0xBF; return true;
        case '`': spec.Vk = 0xC0; return true;
        default: return false;
      }
    }
    string k = t.ToLowerInvariant();
    switch (k) {
      case "enter": case "return": spec.Vk = 0x0D; return true;
      case "esc": case "escape": spec.Vk = 0x1B; return true;
      case "tab": spec.Vk = 0x09; return true;
      case "space": case "spacebar": spec.Vk = 0x20; return true;
      case "backspace": case "back": spec.Vk = 0x08; return true;
      case "del": case "delete": spec.Vk = 0x2E; spec.Extended = true; return true;
      case "ins": case "insert": spec.Vk = 0x2D; spec.Extended = true; return true;
      case "home": spec.Vk = 0x24; spec.Extended = true; return true;
      case "end": spec.Vk = 0x23; spec.Extended = true; return true;
      case "pageup": case "page_up": case "pgup": case "prior": spec.Vk = 0x21; spec.Extended = true; return true;
      case "pagedown": case "page_down": case "pgdn": case "next": spec.Vk = 0x22; spec.Extended = true; return true;
      case "left": case "arrowleft": spec.Vk = 0x25; spec.Extended = true; return true;
      case "up": case "arrowup": spec.Vk = 0x26; spec.Extended = true; return true;
      case "right": case "arrowright": spec.Vk = 0x27; spec.Extended = true; return true;
      case "down": case "arrowdown": spec.Vk = 0x28; spec.Extended = true; return true;
      case "capslock": case "caps_lock": spec.Vk = 0x14; return true;
      case "numlock": case "num_lock": spec.Vk = 0x90; spec.Extended = true; return true;
      case "scrolllock": case "scroll_lock": spec.Vk = 0x91; return true;
      case "printscreen": case "print": case "sysrq": spec.Vk = 0x2C; spec.Extended = true; return true;
      case "pause": spec.Vk = 0x13; return true;
      case "apps": case "menu": spec.Vk = 0x5D; spec.Extended = true; return true;
      case "ctrl": case "control": case "lctrl": case "control_l": case "controlleft": spec.Vk = 0xA2; return true;
      case "rctrl": case "control_r": case "controlright": spec.Vk = 0xA3; spec.Extended = true; return true;
      case "shift": case "lshift": case "shift_l": case "shiftleft": spec.Vk = 0xA0; return true;
      case "rshift": case "shift_r": case "shiftright": spec.Vk = 0xA1; spec.Extended = true; return true;
      case "alt": case "lalt": case "alt_l": case "altleft": case "option": spec.Vk = 0xA4; return true;
      case "ralt": case "alt_r": case "altright": spec.Vk = 0xA5; spec.Extended = true; return true;
      case "win": case "lwin": case "super": case "super_l": case "meta": case "metaleft": case "cmd": case "command": spec.Vk = 0x5B; spec.Extended = true; return true;
      case "rwin": case "super_r": case "metaright": spec.Vk = 0x5C; spec.Extended = true; return true;
      case "minus": spec.Vk = 0xBD; return true;
      case "equal": case "equals": case "plus": spec.Vk = 0xBB; return true;
      case "comma": spec.Vk = 0xBC; return true;
      case "period": spec.Vk = 0xBE; return true;
      case "slash": spec.Vk = 0xBF; return true;
      case "backslash": spec.Vk = 0xDC; return true;
      case "semicolon": spec.Vk = 0xBA; return true;
      case "apostrophe": case "quote": spec.Vk = 0xDE; return true;
      case "bracketleft": spec.Vk = 0xDB; return true;
      case "bracketright": spec.Vk = 0xDD; return true;
      case "grave": spec.Vk = 0xC0; return true;
      default: break;
    }
    if (k.Length >= 2 && k[0] == 'f') {
      int fnum = 0;
      if (int.TryParse(k.Substring(1), out fnum) && fnum >= 1 && fnum <= 24) {
        spec.Vk = (ushort)(0x6F + fnum);
        return true;
      }
    }
    return false;
  }
  public class FastResult {
    public bool ok;
    public string code;
    public bool partial;
    public bool timedOut;
    public bool releasePending;
  }
  public class ForegroundResult {
    public bool ok;
    public string code;
    public string appB64;
    public string titleB64;
    public long windowId;
    public uint pid;
  }
  static uint _lastFgPid = 0;
  static string _lastFgAppB64 = "";
  public static ForegroundResult QueryForeground() {
    IntPtr hwnd = GetForegroundWindow();
    if (hwnd == IntPtr.Zero) {
      return new ForegroundResult { ok = true, code = "", appB64 = "", titleB64 = "", windowId = 0, pid = 0 };
    }
    uint pid = 0;
    GetWindowThreadProcessId(hwnd, out pid);
    string appB64 = "";
    if (pid != 0) {
      if (pid == _lastFgPid && !string.IsNullOrEmpty(_lastFgAppB64)) {
        appB64 = _lastFgAppB64;
      } else {
        try {
          Process proc = Process.GetProcessById((int)pid);
          if (proc != null && !string.IsNullOrEmpty(proc.ProcessName)) {
            appB64 = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(proc.ProcessName));
            _lastFgPid = pid;
            _lastFgAppB64 = appB64;
          }
        } catch {}
      }
    }
    string title = "";
    int len = GetWindowTextLengthW(hwnd);
    if (len > 0) {
      var sb = new System.Text.StringBuilder(len + 2);
      int got = GetWindowTextW(hwnd, sb, sb.Capacity);
      if (got > 0) title = sb.ToString(0, got);
    }
    return new ForegroundResult {
      ok = true,
      code = "",
      appB64 = appB64,
      titleB64 = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(title ?? "")),
      windowId = hwnd.ToInt64(),
      pid = pid
    };
  }
  static readonly object _stdoutLock = new object();
  static readonly object _cmdLock = new object();
  static readonly Queue<string> _cmdQueue = new Queue<string>();
  static readonly AutoResetEvent _cmdSignal = new AutoResetEvent(false);
  static readonly object _heldLock = new object();
  static readonly List<KeySpec> _activeHeldKeys = new List<KeySpec>();
  static readonly List<INPUT> _activeHeldRawKeyUps = new List<INPUT>();
  static readonly List<uint> _activeHeldMouseUpFlags = new List<uint>();
  public static Func<uint, INPUT[], int, uint> SendInputHook = null;
  static uint DispatchRawInput(uint count, INPUT[] arr, int cb) {
    var hook = SendInputHook;
    if (hook != null) return hook(count, arr, cb);
    return SendInput(count, arr, cb);
  }
  static bool RecordUnpairedKeyboardUp(INPUT[] arr, int sent) {
    if (sent <= 0 || sent >= arr.Length || (sent % 2) != 1) return false;
    INPUT prev = arr[sent - 1];
    INPUT next = arr[sent];
    if (prev.type == INPUT_KEYBOARD && next.type == INPUT_KEYBOARD &&
        (prev.u.ki.dwFlags & KEYEVENTF_KEYUP) == 0 &&
        (next.u.ki.dwFlags & KEYEVENTF_KEYUP) != 0) {
      _activeHeldRawKeyUps.Add(next);
      return true;
    }
    return false;
  }
  static volatile bool _readerStarted = false;
  static volatile bool _stdinEof = false;
  static readonly HashSet<long> _cancelledIds = new HashSet<long>();
  static long _currentCommandId = -1;
  static volatile bool _currentCommandCancelled = false;
  public static void WriteLineLocked(string line) {
    lock (_stdoutLock) {
      Console.Out.WriteLine(line);
      Console.Out.Flush();
    }
  }
  public static bool BeginCommand(long cmdId) {
    lock (_cmdLock) {
      if (_cancelledIds.Remove(cmdId)) {
        _currentCommandId = -1;
        _currentCommandCancelled = true;
        return false;
      }
      _currentCommandId = cmdId;
      _currentCommandCancelled = false;
      return true;
    }
  }
  public static void EndCommand(long cmdId) {
    lock (_cmdLock) {
      if (_currentCommandId == cmdId) {
        _currentCommandId = -1;
        _currentCommandCancelled = false;
      }
    }
  }
  public static bool ReleaseAllActive() {
    bool allOk = true;
    int cb = Marshal.SizeOf(typeof(INPUT));
    lock (_heldLock) {
      for (int i = _activeHeldMouseUpFlags.Count - 1; i >= 0; i--) {
        if (SendSingleMouseButton(_activeHeldMouseUpFlags[i])) {
          _activeHeldMouseUpFlags.RemoveAt(i);
        } else {
          allOk = false;
        }
      }
      for (int i = _activeHeldRawKeyUps.Count - 1; i >= 0; i--) {
        INPUT[] one = new INPUT[1];
        one[0] = _activeHeldRawKeyUps[i];
        if (DispatchRawInput(1, one, cb) == 1) {
          _activeHeldRawKeyUps.RemoveAt(i);
        } else {
          allOk = false;
        }
      }
      for (int i = _activeHeldKeys.Count - 1; i >= 0; i--) {
        if (SendSingleKeyEvent(_activeHeldKeys[i], true)) {
          _activeHeldKeys.RemoveAt(i);
        } else {
          allOk = false;
        }
      }
    }
    return allOk;
  }
  static long ParseNamedLongField(string line, string fieldName) {
    int idx = line.IndexOf("\"" + fieldName + "\"", StringComparison.Ordinal);
    if (idx < 0) return -1;
    int colon = line.IndexOf(':', idx + fieldName.Length + 2);
    if (colon < 0) return -1;
    int p = colon + 1;
    while (p < line.Length && (line[p] == ' ' || line[p] == '\t')) p++;
    if (p >= line.Length || line[p] < '0' || line[p] > '9') return -1;
    long val = 0;
    while (p < line.Length && line[p] >= '0' && line[p] <= '9') {
      val = val * 10 + (line[p] - '0');
      p++;
    }
    return val;
  }
  static long ParseFastActionId(string line, string actionName) {
    if (string.IsNullOrEmpty(line) || line.Length > 256) return -1;
    if (line.IndexOf('{', 1) >= 0) return -1;
    if (line.IndexOf("\"action\":\"" + actionName + "\"", StringComparison.Ordinal) < 0 &&
        line.IndexOf("\"action\": \"" + actionName + "\"", StringComparison.Ordinal) < 0) {
      return -1;
    }
    return ParseNamedLongField(line, "id");
  }
  static long ParseFastQueryForegroundId(string line) {
    return ParseFastActionId(line, "queryForeground");
  }
  static string NormalizeAppId(string raw) {
    if (string.IsNullOrWhiteSpace(raw)) return "";
    string s = raw.Trim().ToLowerInvariant();
    if (s.EndsWith(".exe")) s = s.Substring(0, s.Length - 4);
    else if (s.EndsWith(".app")) s = s.Substring(0, s.Length - 4);
    return s.Trim();
  }
  static bool IsBlockedAppId(string raw, string[] blockedApps) {
    if (blockedApps == null || blockedApps.Length == 0 || string.IsNullOrWhiteSpace(raw)) return false;
    string norm = NormalizeAppId(raw);
    if (norm.Length == 0) return false;
    for (int i = 0; i < blockedApps.Length; i++) {
      string b = NormalizeAppId(blockedApps[i]);
      if (b.Length > 0 && norm == b) return true;
    }
    return false;
  }
  public static string GetProcessNameForHwnd(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    uint pid = 0;
    GetWindowThreadProcessId(hwnd, out pid);
    if (pid == 0) return "";
    try {
      Process proc = Process.GetProcessById((int)pid);
      return proc != null ? (proc.ProcessName ?? "") : "";
    } catch {
      return "";
    }
  }
  public static string MatchBlockedTarget(IntPtr hwnd, string targetApp, string resolvedName, string[] blockedApps) {
    if (blockedApps == null || blockedApps.Length == 0) return null;
    if (IsBlockedAppId(targetApp, blockedApps)) return targetApp.Trim();
    if (IsBlockedAppId(resolvedName, blockedApps)) return resolvedName.Trim();
    string procName = GetProcessNameForHwnd(hwnd);
    if (IsBlockedAppId(procName, blockedApps)) return procName.Trim();
    return null;
  }
  static void CommandReaderLoop() {
    try {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        long cancelId = ParseFastActionId(line, "cancelRelease");
        if (cancelId >= 0) {
          long targetId = ParseNamedLongField(line, "targetId");
          lock (_cmdLock) {
            if (targetId >= 0) {
              if (_cancelledIds.Count >= 64) _cancelledIds.Clear();
              _cancelledIds.Add(targetId);
              if (_currentCommandId == targetId) {
                _currentCommandCancelled = true;
              }
            } else {
              _currentCommandCancelled = true;
            }
          }
          bool relOk = ReleaseAllActive();
          WriteLineLocked("{\"id\":" + cancelId + ",\"ok\":" + (relOk ? "true" : "false") + ",\"released\":true,\"partial\":true}");
          continue;
        }
        long fastId = ParseFastQueryForegroundId(line);
        if (fastId >= 0) {
          ForegroundResult fg = QueryForeground();
          var sb = new System.Text.StringBuilder(256);
          sb.Append("{\"id\":").Append(fastId)
            .Append(",\"ok\":").Append(fg.ok ? "true" : "false")
            .Append(",\"code\":\"\",\"appB64\":\"").Append(fg.appB64 ?? "")
            .Append("\",\"titleB64\":\"").Append(fg.titleB64 ?? "")
            .Append("\",\"windowId\":").Append(fg.windowId)
            .Append(",\"pid\":").Append(fg.pid).Append('}');
          WriteLineLocked(sb.ToString());
          continue;
        }
        lock (_cmdLock) {
          _cmdQueue.Enqueue(line);
        }
        _cmdSignal.Set();
      }
    } finally {
      _stdinEof = true;
      lock (_cmdLock) { _currentCommandCancelled = true; }
      ReleaseAllActive();
      _cmdSignal.Set();
    }
  }
  public static void StartCommandReader() {
    if (_readerStarted) return;
    _readerStarted = true;
    var t = new Thread(CommandReaderLoop);
    t.IsBackground = true;
    t.Start();
  }
  public static string NextNonForegroundCommandLine() {
    StartCommandReader();
    while (true) {
      lock (_cmdLock) {
        if (_cmdQueue.Count > 0) return _cmdQueue.Dequeue();
        if (_stdinEof) return null;
      }
      _cmdSignal.WaitOne(100);
    }
  }
  static FastResult MakeErr(string code, bool partial, bool timedOut) {
    return new FastResult { ok = false, code = code ?? "", partial = partial, timedOut = timedOut };
  }
  static FastResult CheckBudget(Stopwatch sw, int timeoutMs, bool dispatchedAny) {
    if (_currentCommandCancelled) {
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : "windows_not_dispatched:authority_revoked", dispatchedAny, false);
    }
    if (timeoutMs > 0 && sw.ElapsedMilliseconds >= timeoutMs) {
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : "windows_not_dispatched:deadline_exceeded", dispatchedAny, true);
    }
    return null;
  }
  static FastResult Flush(List<INPUT> list, Stopwatch sw, int timeoutMs, ref bool dispatchedAny) {
    if (list.Count == 0) return null;
    INPUT[] arr = list.ToArray();
    uint sent = 0;
    int err = 0;
    bool pendingRecorded = false;
    lock (_heldLock) {
      FastResult b = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (b != null) return b;
      sent = DispatchRawInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
      if (sent > 0) dispatchedAny = true;
      if (sent != arr.Length) {
        err = Marshal.GetLastWin32Error();
        pendingRecorded = RecordUnpairedKeyboardUp(arr, (int)sent);
      }
    }
    if (sent != arr.Length) {
      if (pendingRecorded) {
        return new FastResult { ok = false, code = "direct_input_partial_delivery", partial = true, timedOut = false, releasePending = true };
      }
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : ("windows_not_dispatched:sendinput_" + err), dispatchedAny, false);
    }
    list.Clear();
    return null;
  }
  static FastResult AddVk(List<INPUT> list, ushort vk, Stopwatch sw, int timeoutMs, ref bool dispatchedAny) {
    list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = 0 } } });
    list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = KEYEVENTF_KEYUP } } });
    if (list.Count >= 128) return Flush(list, sw, timeoutMs, ref dispatchedAny);
    return null;
  }
  static FastResult AddUnicode(List<INPUT> list, ushort unit, bool allowFlush, Stopwatch sw, int timeoutMs, ref bool dispatchedAny) {
    list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = unit, dwFlags = KEYEVENTF_UNICODE } } });
    list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = unit, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } });
    if (allowFlush && list.Count >= 128) return Flush(list, sw, timeoutMs, ref dispatchedAny);
    return null;
  }
  static bool SendSingleKeyEvent(KeySpec ks, bool keyUp) {
    uint flags = (ks.Extended ? KEYEVENTF_EXTENDEDKEY : 0) | (keyUp ? KEYEVENTF_KEYUP : 0);
    INPUT[] arr = new INPUT[1];
    arr[0] = new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = ks.Vk, wScan = 0, dwFlags = flags } } };
    return DispatchRawInput(1, arr, Marshal.SizeOf(typeof(INPUT))) == 1;
  }
  static bool SendSingleMouseButton(uint flag) {
    INPUT[] arr = new INPUT[1];
    arr[0] = new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = flag } } };
    return DispatchRawInput(1, arr, Marshal.SizeOf(typeof(INPUT))) == 1;
  }
  static void MouseFlagsForButton(string button, out uint downFlag, out uint upFlag) {
    downFlag = MOUSEEVENTF_LEFTDOWN;
    upFlag = MOUSEEVENTF_LEFTUP;
    if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
    else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }
  }
  static FastResult FocusAndVerifyWindowPoint(IntPtr targetHwnd, double coordX, double coordY, bool isScreenCoords, bool checkOcclusion, Stopwatch sw, int timeoutMs, out int screenX, out int screenY) {
    screenX = (int)Math.Round(coordX);
    screenY = (int)Math.Round(coordY);
    if (targetHwnd == IntPtr.Zero) {
      return null;
    }
    if (!IsWindowVisible(targetHwnd) || IsIconic(targetHwnd)) {
      return MakeErr("windows_not_dispatched:window_not_visible", false, false);
    }
    RECT r;
    if (!GetWindowRect(targetHwnd, out r)) {
      return MakeErr("windows_not_dispatched:get_window_rect_failed", false, false);
    }
    int width = r.Right - r.Left;
    int height = r.Bottom - r.Top;
    if (isScreenCoords) {
      if (width <= 0 || height <= 0 || screenX < r.Left || screenY < r.Top || screenX > r.Right || screenY > r.Bottom) {
        return MakeErr("windows_not_dispatched:coords_out_of_window", false, false);
      }
    } else {
      if (width <= 0 || height <= 0 || coordX < 0 || coordY < 0 || coordX > width || coordY > height) {
        return MakeErr("windows_not_dispatched:coords_out_of_window", false, false);
      }
      screenX = r.Left + (int)Math.Round(coordX);
      screenY = r.Top + (int)Math.Round(coordY);
    }
    if (checkOcclusion) {
      if (!SetForegroundWindow(targetHwnd)) {
        IntPtr fg = GetForegroundWindow();
        IntPtr fgRoot = fg != IntPtr.Zero ? GetAncestor(fg, GA_ROOT) : IntPtr.Zero;
        if (fg != targetHwnd && fgRoot != targetHwnd) {
          return MakeErr("windows_not_dispatched:set_foreground_failed", false, false);
        }
      }
      Thread.Sleep(15);
      FastResult b1 = CheckBudget(sw, timeoutMs, false);
      if (b1 != null) return b1;
      if (!VerifyHitTarget(targetHwnd, screenX, screenY)) {
        return MakeErr("windows_not_dispatched:window_occluded", false, false);
      }
    }
    return null;
  }
  public static FastResult PressKeys(IntPtr targetHwnd, string[] keys, int holdMs, int timeoutMs) {
    if (keys == null || keys.Length == 0) return MakeErr("windows_not_dispatched:invalid_keys", false, false);
    var specs = new List<KeySpec>(keys.Length);
    for (int i = 0; i < keys.Length; i++) {
      KeySpec ks;
      if (!TryResolveVk(keys[i], out ks)) {
        return MakeErr("windows_not_dispatched:unsupported_key", false, false);
      }
      specs.Add(ks);
    }
    Stopwatch sw = Stopwatch.StartNew();
    FastResult b0 = CheckBudget(sw, timeoutMs, false);
    if (b0 != null) return b0;
    if (targetHwnd != IntPtr.Zero) {
      if (!SetForegroundWindow(targetHwnd)) {
        IntPtr fg = GetForegroundWindow();
        IntPtr fgRoot = fg != IntPtr.Zero ? GetAncestor(fg, GA_ROOT) : IntPtr.Zero;
        if (fg != targetHwnd && fgRoot != targetHwnd) {
          return MakeErr("windows_not_dispatched:set_foreground_failed", false, false);
        }
      }
      Thread.Sleep(10);
      FastResult b1 = CheckBudget(sw, timeoutMs, false);
      if (b1 != null) return b1;
    }
    bool dispatchedAny = false;
    bool releaseFailed = false;
    FastResult earlyErr = null;
    var pressed = new List<KeySpec>(specs.Count);
    try {
      for (int i = 0; i < specs.Count; i++) {
        FastResult bi = CheckBudget(sw, timeoutMs, dispatchedAny);
        if (bi != null) { earlyErr = bi; break; }
        bool sentOk = false;
        lock (_heldLock) {
          bi = CheckBudget(sw, timeoutMs, dispatchedAny);
          if (bi != null) { earlyErr = bi; }
          else if (SendSingleKeyEvent(specs[i], false)) {
            _activeHeldKeys.Add(specs[i]);
            sentOk = true;
          }
        }
        if (earlyErr != null) break;
        if (!sentOk) {
          int err = Marshal.GetLastWin32Error();
          earlyErr = MakeErr(dispatchedAny ? "direct_input_partial_delivery" : ("windows_not_dispatched:key_sendinput_" + err), dispatchedAny, false);
          break;
        }
        dispatchedAny = true;
        pressed.Add(specs[i]);
      }
      if (earlyErr == null && holdMs > 0) {
        int clamped = Math.Min(Math.Max(holdMs, 10), 10000);
        long endMs = sw.ElapsedMilliseconds + clamped;
        while (sw.ElapsedMilliseconds < endMs) {
          FastResult bh = CheckBudget(sw, timeoutMs, dispatchedAny);
          if (bh != null) { earlyErr = bh; break; }
          int rem = (int)Math.Min(25, Math.Max(1, endMs - sw.ElapsedMilliseconds));
          Thread.Sleep(rem);
        }
      }
    } finally {
      for (int i = pressed.Count - 1; i >= 0; i--) {
        lock (_heldLock) {
          int idx = _activeHeldKeys.LastIndexOf(pressed[i]);
          if (idx >= 0) {
            if (SendSingleKeyEvent(pressed[i], true)) {
              _activeHeldKeys.RemoveAt(idx);
            } else {
              releaseFailed = true;
            }
          }
        }
      }
    }
    if (releaseFailed) {
      return new FastResult { ok = false, code = "direct_input_partial_delivery", partial = true, timedOut = (earlyErr != null && earlyErr.timedOut), releasePending = true };
    }
    if (earlyErr != null) return earlyErr;
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static FastResult SetKeyState(IntPtr targetHwnd, string[] keys, bool keyDown, int timeoutMs) {
    if (keys == null || keys.Length == 0) return MakeErr("windows_not_dispatched:invalid_keys", false, false);
    var specs = new List<KeySpec>(keys.Length);
    for (int i = 0; i < keys.Length; i++) {
      KeySpec ks;
      if (!TryResolveVk(keys[i], out ks)) {
        return MakeErr("windows_not_dispatched:unsupported_key", false, false);
      }
      specs.Add(ks);
    }
    Stopwatch sw = Stopwatch.StartNew();
    FastResult b0 = CheckBudget(sw, timeoutMs, false);
    if (b0 != null) return b0;
    if (keyDown && targetHwnd != IntPtr.Zero) {
      if (!SetForegroundWindow(targetHwnd)) {
        IntPtr fg = GetForegroundWindow();
        IntPtr fgRoot = fg != IntPtr.Zero ? GetAncestor(fg, GA_ROOT) : IntPtr.Zero;
        if (fg != targetHwnd && fgRoot != targetHwnd) {
          return MakeErr("windows_not_dispatched:set_foreground_failed", false, false);
        }
      }
      Thread.Sleep(10);
      FastResult b1 = CheckBudget(sw, timeoutMs, false);
      if (b1 != null) return b1;
    }
    bool dispatchedAny = false;
    bool releaseFailed = false;
    FastResult earlyErr = null;
    var pressed = new List<KeySpec>(specs.Count);
    try {
      int start = keyDown ? 0 : specs.Count - 1;
      int end = keyDown ? specs.Count : -1;
      int step = keyDown ? 1 : -1;
      for (int i = start; i != end; i += step) {
        FastResult bi = CheckBudget(sw, timeoutMs, dispatchedAny);
        if (bi != null) { earlyErr = bi; break; }
        bool sentOk = false;
        lock (_heldLock) {
          bi = CheckBudget(sw, timeoutMs, dispatchedAny);
          if (bi != null) { earlyErr = bi; }
          else if (SendSingleKeyEvent(specs[i], !keyDown)) {
            sentOk = true;
            if (keyDown) {
              _activeHeldKeys.Add(specs[i]);
            } else {
              int idx = _activeHeldKeys.LastIndexOf(specs[i]);
              if (idx >= 0) _activeHeldKeys.RemoveAt(idx);
            }
          }
        }
        if (earlyErr != null) break;
        if (!sentOk) {
          int err = Marshal.GetLastWin32Error();
          earlyErr = MakeErr(dispatchedAny ? "direct_input_partial_delivery" : ("windows_not_dispatched:key_sendinput_" + err), dispatchedAny, false);
          break;
        }
        dispatchedAny = true;
        if (keyDown) {
          pressed.Add(specs[i]);
        }
      }
      if (earlyErr == null) pressed.Clear();
    } finally {
      if (!keyDown && earlyErr != null) {
        lock (_heldLock) {
          for (int i = 0; i < specs.Count; i++) {
            if (_activeHeldKeys.Contains(specs[i])) {
              releaseFailed = true;
              break;
            }
          }
        }
      }
      for (int i = pressed.Count - 1; i >= 0; i--) {
        lock (_heldLock) {
          int idx = _activeHeldKeys.LastIndexOf(pressed[i]);
          if (idx >= 0) {
            if (SendSingleKeyEvent(pressed[i], true)) {
              _activeHeldKeys.RemoveAt(idx);
            } else {
              releaseFailed = true;
            }
          }
        }
      }
    }
    if (releaseFailed) {
      return new FastResult { ok = false, code = "direct_input_partial_delivery", partial = true, timedOut = (earlyErr != null && earlyErr.timedOut), releasePending = true };
    }
    if (earlyErr != null) return earlyErr;
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static FastResult MoveCoordinate(IntPtr targetHwnd, double coordX, double coordY, bool isScreenCoords, bool smooth, int timeoutMs) {
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    FastResult b0 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b0 != null) return b0;
    int screenX;
    int screenY;
    FastResult fv = FocusAndVerifyWindowPoint(targetHwnd, coordX, coordY, isScreenCoords, false, sw, timeoutMs, out screenX, out screenY);
    if (fv != null) return fv;
    if (smooth) {
      POINT cur;
      if (GetCursorPos(out cur)) {
        int steps = 10;
        int availMs = timeoutMs > 0 ? Math.Max(0, timeoutMs - (int)sw.ElapsedMilliseconds - 20) : 120;
        int totalGlideMs = Math.Min(120, availMs);
        int stepDelay = Math.Max(1, totalGlideMs / steps);
        if (totalGlideMs >= steps) {
          for (int s = 1; s < steps; s++) {
            int gx = cur.X + (int)Math.Round((screenX - cur.X) * ((double)s / steps));
            int gy = cur.Y + (int)Math.Round((screenY - cur.Y) * ((double)s / steps));
            lock (_heldLock) {
              FastResult bg = CheckBudget(sw, timeoutMs, dispatchedAny);
              if (bg != null) return bg;
              if (SetCursorPos(gx, gy)) dispatchedAny = true;
            }
            Thread.Sleep(stepDelay);
          }
        }
      }
    }
    bool finalMoveOk = false;
    lock (_heldLock) {
      FastResult bEnd = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (bEnd != null) return bEnd;
      finalMoveOk = SetCursorPos(screenX, screenY);
      if (finalMoveOk) dispatchedAny = true;
    }
    if (!finalMoveOk) {
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : "windows_not_dispatched:set_cursor_pos_failed", dispatchedAny, false);
    }
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static FastResult MouseButtonAction(IntPtr targetHwnd, bool hasPoint, double coordX, double coordY, bool isScreenCoords, string button, bool isDown, int timeoutMs) {
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    FastResult b0 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b0 != null) return b0;
    if (hasPoint) {
      int screenX;
      int screenY;
      FastResult fv = FocusAndVerifyWindowPoint(targetHwnd, coordX, coordY, isScreenCoords, isDown, sw, timeoutMs, out screenX, out screenY);
      if (fv != null) return fv;
      bool movedOk = false;
      lock (_heldLock) {
        FastResult bMove = CheckBudget(sw, timeoutMs, dispatchedAny);
        if (bMove != null) return bMove;
        movedOk = SetCursorPos(screenX, screenY);
        if (movedOk) dispatchedAny = true;
      }
      if (!movedOk) {
        return MakeErr("windows_not_dispatched:set_cursor_pos_failed", false, false);
      }
      if (isDown && targetHwnd != IntPtr.Zero && !VerifyHitTarget(targetHwnd, screenX, screenY)) {
        return MakeErr("direct_input_partial_delivery", true, false);
      }
    } else if (isDown && targetHwnd != IntPtr.Zero) {
      POINT cur;
      if (!GetCursorPos(out cur) || !VerifyHitTarget(targetHwnd, cur.X, cur.Y)) {
        return MakeErr("windows_not_dispatched:window_occluded", false, false);
      }
    }
    uint downFlag;
    uint upFlag;
    MouseFlagsForButton(button, out downFlag, out upFlag);
    bool sentOk = false;
    bool heldStillPending = false;
    lock (_heldLock) {
      FastResult bSend = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (bSend != null) {
        if (!isDown && _activeHeldMouseUpFlags.Contains(upFlag)) {
          return new FastResult { ok = false, code = "direct_input_partial_delivery", partial = true, timedOut = bSend.timedOut, releasePending = true };
        }
        return bSend;
      }
      if (SendSingleMouseButton(isDown ? downFlag : upFlag)) {
        sentOk = true;
        if (isDown) {
          _activeHeldMouseUpFlags.Add(upFlag);
        } else {
          int idx = _activeHeldMouseUpFlags.LastIndexOf(upFlag);
          if (idx >= 0) _activeHeldMouseUpFlags.RemoveAt(idx);
        }
      } else if (!isDown && _activeHeldMouseUpFlags.Contains(upFlag)) {
        heldStillPending = true;
      }
    }
    if (!sentOk) {
      if (heldStillPending) {
        return new FastResult { ok = false, code = "direct_input_partial_delivery", partial = true, timedOut = false, releasePending = true };
      }
      int err = Marshal.GetLastWin32Error();
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : ("windows_not_dispatched:mouse_sendinput_" + err), dispatchedAny, false);
    }
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static FastResult ScrollCoordinate(IntPtr targetHwnd, bool hasPoint, double coordX, double coordY, bool isScreenCoords, int deltaX, int deltaY, int timeoutMs) {
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    FastResult b0 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b0 != null) return b0;
    if (hasPoint) {
      int screenX;
      int screenY;
      FastResult fv = FocusAndVerifyWindowPoint(targetHwnd, coordX, coordY, isScreenCoords, true, sw, timeoutMs, out screenX, out screenY);
      if (fv != null) return fv;
      bool movedOk = false;
      lock (_heldLock) {
        FastResult bMove = CheckBudget(sw, timeoutMs, dispatchedAny);
        if (bMove != null) return bMove;
        movedOk = SetCursorPos(screenX, screenY);
        if (movedOk) dispatchedAny = true;
      }
      if (!movedOk) {
        return MakeErr("windows_not_dispatched:set_cursor_pos_failed", false, false);
      }
      if (targetHwnd != IntPtr.Zero && !VerifyHitTarget(targetHwnd, screenX, screenY)) {
        return MakeErr("direct_input_partial_delivery", true, false);
      }
    } else if (targetHwnd != IntPtr.Zero) {
      POINT cur;
      if (!GetCursorPos(out cur) || !VerifyHitTarget(targetHwnd, cur.X, cur.Y)) {
        return MakeErr("windows_not_dispatched:window_occluded", false, false);
      }
    }
    var list = new List<INPUT>(2);
    if (deltaY != 0) {
      int rawY = Math.Max(-100, Math.Min(100, deltaY)) * WHEEL_DELTA;
      list.Add(new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { mouseData = unchecked((uint)rawY), dwFlags = MOUSEEVENTF_WHEEL } } });
    }
    if (deltaX != 0) {
      int rawX = Math.Max(-100, Math.Min(100, deltaX)) * WHEEL_DELTA;
      list.Add(new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { mouseData = unchecked((uint)rawX), dwFlags = MOUSEEVENTF_HWHEEL } } });
    }
    if (list.Count == 0) return new FastResult { ok = true, code = "", partial = false, timedOut = false };
    FastResult f = Flush(list, sw, timeoutMs, ref dispatchedAny);
    if (f != null) return f;
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static FastResult DragCoordinate(IntPtr targetHwnd, double fromX, double fromY, double toX, double toY, bool isScreenCoords, string button, int durationMs, int timeoutMs) {
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    FastResult b0 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b0 != null) return b0;
    int sx;
    int sy;
    FastResult fvStart = FocusAndVerifyWindowPoint(targetHwnd, fromX, fromY, isScreenCoords, true, sw, timeoutMs, out sx, out sy);
    if (fvStart != null) return fvStart;
    int ex;
    int ey;
    if (targetHwnd != IntPtr.Zero) {
      RECT r;
      if (!GetWindowRect(targetHwnd, out r)) {
        return MakeErr("windows_not_dispatched:get_window_rect_failed", false, false);
      }
      int width = r.Right - r.Left;
      int height = r.Bottom - r.Top;
      if (isScreenCoords) {
        ex = (int)Math.Round(toX);
        ey = (int)Math.Round(toY);
      } else {
        if (width <= 0 || height <= 0 || toX < 0 || toY < 0 || toX > width || toY > height) {
          return MakeErr("windows_not_dispatched:coords_out_of_window", false, false);
        }
        ex = r.Left + (int)Math.Round(toX);
        ey = r.Top + (int)Math.Round(toY);
      }
    } else {
      ex = (int)Math.Round(toX);
      ey = (int)Math.Round(toY);
    }
    bool startMoveOk = false;
    lock (_heldLock) {
      FastResult bStart = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (bStart != null) return bStart;
      startMoveOk = SetCursorPos(sx, sy);
      if (startMoveOk) dispatchedAny = true;
    }
    if (!startMoveOk) {
      return MakeErr("windows_not_dispatched:set_cursor_pos_failed", false, false);
    }
    if (targetHwnd != IntPtr.Zero && !VerifyHitTarget(targetHwnd, sx, sy)) {
      return MakeErr("direct_input_partial_delivery", true, false);
    }
    uint downFlag;
    uint upFlag;
    MouseFlagsForButton(button, out downFlag, out upFlag);
    bool buttonDown = false;
    bool releaseFailed = false;
    FastResult earlyErr = null;
    try {
      lock (_heldLock) {
        FastResult bDown = CheckBudget(sw, timeoutMs, dispatchedAny);
        if (bDown != null) { earlyErr = bDown; }
        else if (!SendSingleMouseButton(downFlag)) {
          earlyErr = MakeErr("direct_input_partial_delivery", true, false);
        } else {
          buttonDown = true;
          _activeHeldMouseUpFlags.Add(upFlag);
        }
      }
      if (earlyErr == null && durationMs > 0) {
        int availMs = timeoutMs > 0 ? Math.Max(0, timeoutMs - (int)sw.ElapsedMilliseconds - 20) : durationMs;
        int effDur = Math.Min(durationMs, availMs);
        int steps = Math.Max(2, Math.Min(24, effDur / 16));
        int stepDelay = effDur > 0 ? Math.Max(1, effDur / steps) : 0;
        for (int s = 1; s < steps; s++) {
          int gx = sx + (int)Math.Round((ex - sx) * ((double)s / steps));
          int gy = sy + (int)Math.Round((ey - sy) * ((double)s / steps));
          lock (_heldLock) {
            FastResult bs = CheckBudget(sw, timeoutMs, true);
            if (bs != null) { earlyErr = bs; }
            else { SetCursorPos(gx, gy); }
          }
          if (earlyErr != null) break;
          if (stepDelay > 0) Thread.Sleep(stepDelay);
        }
      }
      if (earlyErr == null) {
        lock (_heldLock) {
          FastResult bend = CheckBudget(sw, timeoutMs, true);
          if (bend != null) { earlyErr = bend; }
          else { SetCursorPos(ex, ey); }
        }
      }
      if (earlyErr == null) Thread.Sleep(5);
    } finally {
      if (buttonDown) {
        lock (_heldLock) {
          int idx = _activeHeldMouseUpFlags.LastIndexOf(upFlag);
          if (idx >= 0) {
            if (SendSingleMouseButton(upFlag)) {
              _activeHeldMouseUpFlags.RemoveAt(idx);
            } else {
              releaseFailed = true;
            }
          }
        }
      }
    }
    if (releaseFailed) {
      return new FastResult { ok = false, code = "direct_input_partial_delivery", partial = true, timedOut = (earlyErr != null && earlyErr.timedOut), releasePending = true };
    }
    if (earlyErr != null) return earlyErr;
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static FastResult TypeText(string text, int timeoutMs) {
    if (string.IsNullOrEmpty(text)) return new FastResult { ok = true, code = "", partial = false, timedOut = false };
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    var events = new List<INPUT>(128);
    for (int i = 0; i < text.Length; i++) {
      FastResult b = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (b != null) return b;
      char ch = text[i];
      FastResult stepErr = null;
      if (ch == '\r') {
        stepErr = AddVk(events, VK_RETURN, sw, timeoutMs, ref dispatchedAny);
        if (stepErr == null) stepErr = Flush(events, sw, timeoutMs, ref dispatchedAny);
        if (i + 1 < text.Length && text[i + 1] == '\n') i++;
      } else if (ch == '\n') {
        stepErr = AddVk(events, VK_RETURN, sw, timeoutMs, ref dispatchedAny);
        if (stepErr == null) stepErr = Flush(events, sw, timeoutMs, ref dispatchedAny);
      } else if (ch == '\t') {
        stepErr = AddVk(events, VK_TAB, sw, timeoutMs, ref dispatchedAny);
        if (stepErr == null) stepErr = Flush(events, sw, timeoutMs, ref dispatchedAny);
      } else {
        bool isHigh = char.IsHighSurrogate(ch) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]);
        stepErr = AddUnicode(events, (ushort)ch, !isHigh, sw, timeoutMs, ref dispatchedAny);
      }
      if (stepErr != null) return stepErr;
    }
    FastResult tail = Flush(events, sw, timeoutMs, ref dispatchedAny);
    if (tail != null) return tail;
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static bool VerifyHitTarget(IntPtr targetHwnd, int screenX, int screenY) {
    if (!IsWindowVisible(targetHwnd) || IsIconic(targetHwnd)) return false;
    IntPtr hit = WindowFromPoint(new POINT { X = screenX, Y = screenY });
    if (hit == IntPtr.Zero) return false;
    IntPtr root = GetAncestor(hit, GA_ROOT);
    return hit == targetHwnd || root == targetHwnd;
  }
  public static FastResult ClickCoordinate(IntPtr targetHwnd, double relX, double relY, string button, int clickCount, bool smooth, int timeoutMs) {
    return ClickWindowCoordinate(targetHwnd, relX, relY, false, button, clickCount, smooth, timeoutMs);
  }
  public static FastResult ClickWindowCoordinate(IntPtr targetHwnd, double coordX, double coordY, bool isScreenCoords, string button, int clickCount, bool smooth, int timeoutMs) {
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    FastResult b0 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b0 != null) return b0;
    if (!IsWindowVisible(targetHwnd) || IsIconic(targetHwnd)) {
      return MakeErr("windows_not_dispatched:window_not_visible", false, false);
    }
    RECT r;
    if (!GetWindowRect(targetHwnd, out r)) {
      return MakeErr("windows_not_dispatched:get_window_rect_failed", false, false);
    }
    int width = r.Right - r.Left;
    int height = r.Bottom - r.Top;
    int screenX;
    int screenY;
    if (isScreenCoords) {
      screenX = (int)Math.Round(coordX);
      screenY = (int)Math.Round(coordY);
      if (width <= 0 || height <= 0 || screenX < r.Left || screenY < r.Top || screenX > r.Right || screenY > r.Bottom) {
        return MakeErr("windows_not_dispatched:coords_out_of_window", false, false);
      }
    } else {
      if (width <= 0 || height <= 0 || coordX < 0 || coordY < 0 || coordX > width || coordY > height) {
        return MakeErr("windows_not_dispatched:coords_out_of_window", false, false);
      }
      screenX = r.Left + (int)Math.Round(coordX);
      screenY = r.Top + (int)Math.Round(coordY);
    }
    if (!SetForegroundWindow(targetHwnd)) {
      IntPtr fg = GetForegroundWindow();
      IntPtr fgRoot = fg != IntPtr.Zero ? GetAncestor(fg, GA_ROOT) : IntPtr.Zero;
      if (fg != targetHwnd && fgRoot != targetHwnd) {
        return MakeErr("windows_not_dispatched:set_foreground_failed", false, false);
      }
    }
    Thread.Sleep(15);
    FastResult b1 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b1 != null) return b1;
    if (!VerifyHitTarget(targetHwnd, screenX, screenY)) {
      return MakeErr("windows_not_dispatched:window_occluded", false, false);
    }
    if (smooth) {
      POINT cur;
      if (GetCursorPos(out cur)) {
        int steps = 12;
        int availMs = timeoutMs > 0 ? Math.Max(0, timeoutMs - (int)sw.ElapsedMilliseconds - 30) : 160;
        int totalGlideMs = Math.Min(160, availMs);
        int stepDelay = steps > 0 ? Math.Max(1, totalGlideMs / steps) : 0;
        if (totalGlideMs >= steps) {
          for (int s = 1; s < steps; s++) {
            int gx = cur.X + (int)Math.Round((screenX - cur.X) * ((double)s / steps));
            int gy = cur.Y + (int)Math.Round((screenY - cur.Y) * ((double)s / steps));
            lock (_heldLock) {
              FastResult bg = CheckBudget(sw, timeoutMs, dispatchedAny);
              if (bg != null) return bg;
              if (SetCursorPos(gx, gy)) dispatchedAny = true;
            }
            Thread.Sleep(stepDelay);
          }
        }
      }
    }
    bool clickMoveOk = false;
    lock (_heldLock) {
      FastResult b2 = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (b2 != null) return b2;
      clickMoveOk = SetCursorPos(screenX, screenY);
      if (clickMoveOk) dispatchedAny = true;
    }
    if (!clickMoveOk) {
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : "windows_not_dispatched:set_cursor_pos_failed", dispatchedAny, false);
    }
    if (!VerifyHitTarget(targetHwnd, screenX, screenY)) {
      return MakeErr("direct_input_partial_delivery", true, false);
    }
    uint downFlag = MOUSEEVENTF_LEFTDOWN;
    uint upFlag = MOUSEEVENTF_LEFTUP;
    if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
    else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }
    int count = Math.Min(Math.Max(clickCount, 1), 3);
    for (int i = 0; i < count; i++) {
      FastResult pr = DispatchMouseClickPair(downFlag, upFlag, sw, timeoutMs, ref dispatchedAny);
      if (pr != null) return pr;
    }
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static FastResult DispatchMouseClickPair(uint downFlag, uint upFlag, Stopwatch sw, int timeoutMs, ref bool dispatchedAny) {
    int cb = Marshal.SizeOf(typeof(INPUT));
    INPUT[] pair = new INPUT[2];
    pair[0] = new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = downFlag } } };
    pair[1] = new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = upFlag } } };
    uint sent = 0;
    int err = 0;
    bool unpairedDown = false;
    lock (_heldLock) {
      FastResult bi = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (bi != null) return bi;
      sent = DispatchRawInput(2, pair, cb);
      if (sent > 0) dispatchedAny = true;
      if (sent == 1) {
        _activeHeldMouseUpFlags.Add(upFlag);
        unpairedDown = true;
      } else if (sent != 2) {
        err = Marshal.GetLastWin32Error();
      }
    }
    if (sent != 2) {
      if (unpairedDown) {
        return new FastResult { ok = false, code = "direct_input_partial_delivery", partial = true, timedOut = false, releasePending = true };
      }
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : ("windows_not_dispatched:mouse_sendinput_" + err), dispatchedAny, false);
    }
    return null;
  }
}
'@
Add-Type -TypeDefinition $src
try { [void][ImcodesWinFastInput]::SetProcessDpiAwareness(2) } catch {}
$script:uiaReady = $false
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $uiaSrc = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Automation;
public static class ImcodesWinUia {
  [StructLayout(LayoutKind.Sequential)] struct WinPoint { public int X; public int Y; }
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(WinPoint pt);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  static string NormalizeAppId(string raw) {
    if (string.IsNullOrWhiteSpace(raw)) return "";
    string s = raw.Trim().ToLowerInvariant();
    if (s.EndsWith(".exe")) s = s.Substring(0, s.Length - 4);
    else if (s.EndsWith(".app")) s = s.Substring(0, s.Length - 4);
    return s.Trim();
  }
  static bool IsBlockedAppId(string raw, string[] blockedApps) {
    if (blockedApps == null || blockedApps.Length == 0 || string.IsNullOrWhiteSpace(raw)) return false;
    string norm = NormalizeAppId(raw);
    if (norm.Length == 0) return false;
    for (int i = 0; i < blockedApps.Length; i++) {
      string b = NormalizeAppId(blockedApps[i]);
      if (b.Length > 0 && norm == b) return true;
    }
    return false;
  }
  static string GetProcessNameForHwnd(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    uint pid = 0;
    GetWindowThreadProcessId(hwnd, out pid);
    if (pid == 0) return "";
    try {
      Process proc = Process.GetProcessById((int)pid);
      return proc != null ? (proc.ProcessName ?? "") : "";
    } catch {
      return "";
    }
  }
  public static string MatchBlockedTarget(IntPtr hwnd, string targetApp, string resolvedName, string[] blockedApps) {
    if (blockedApps == null || blockedApps.Length == 0) return null;
    if (IsBlockedAppId(targetApp, blockedApps)) return targetApp.Trim();
    if (IsBlockedAppId(resolvedName, blockedApps)) return resolvedName.Trim();
    string procName = GetProcessNameForHwnd(hwnd);
    if (IsBlockedAppId(procName, blockedApps)) return procName.Trim();
    return null;
  }
  static bool HasPositiveVisibleBounds(AutomationElement el) {
    try {
      if (el.Current.IsOffscreen) return false;
      Rect rc = el.Current.BoundingRectangle;
      return !rc.IsEmpty && !double.IsInfinity(rc.Width) && !double.IsInfinity(rc.Height) && rc.Width > 0 && rc.Height > 0;
    } catch {
      return false;
    }
  }
  public static bool ClassifyModalPopup(bool hasWindowPattern, bool isModalProp, bool ownerEnabled, string className, string role) {
    if (hasWindowPattern) {
      return isModalProp;
    }
    if (!ownerEnabled && (className == "#32770" || role == "dialog")) {
      return true;
    }
    return false;
  }
  static bool IsModalDialogElement(AutomationElement el, string role, bool ownerEnabled) {
    if (!HasPositiveVisibleBounds(el)) return false;
    bool hasWp = false;
    bool isModal = false;
    try {
      object wpObj = null;
      if (el.TryGetCurrentPattern(WindowPattern.Pattern, out wpObj)) {
        WindowPattern wp = wpObj as WindowPattern;
        if (wp != null) {
          hasWp = true;
          isModal = wp.Current.IsModal;
        }
      }
    } catch {}
    string cls = "";
    try { cls = el.Current.ClassName ?? ""; } catch {}
    return ClassifyModalPopup(hasWp, isModal, ownerEnabled, cls, role);
  }
  static bool IsModalDialogElement(AutomationElement el, string role) {
    return IsModalDialogElement(el, role, true);
  }
  static IntPtr ResolveActivePopupHwnd(IntPtr hwnd, string[] blockedApps, out string blockedPopupApp) {
    blockedPopupApp = null;
    if (hwnd == IntPtr.Zero) return IntPtr.Zero;
    IntPtr popup = GetLastActivePopup(hwnd);
    if (popup != IntPtr.Zero && popup != hwnd && IsWindowVisible(popup) && !IsIconic(popup)) {
      string popupBlocked = MatchBlockedTarget(popup, null, null, blockedApps);
      if (!string.IsNullOrEmpty(popupBlocked)) {
        blockedPopupApp = popupBlocked;
        return IntPtr.Zero;
      }
      bool ownerEnabled = IsWindowEnabled(hwnd);
      try {
        AutomationElement popupEl = AutomationElement.FromHandle(popup);
        if (popupEl != null) {
          string popupRole = ShortRole(popupEl.Current.ControlType);
          if (IsModalDialogElement(popupEl, popupRole, ownerEnabled)) {
            return popup;
          }
        }
      } catch {}
    }
    return hwnd;
  }
  static bool ShouldSkipHiddenMenuChildren(AutomationElement el, string role) {
    if (role != "menu" && role != "menuitem" && role != "menubar") return false;
    bool hasExpandedState = false;
    try {
      object epObj = null;
      if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out epObj)) {
        ExpandCollapsePattern ep = epObj as ExpandCollapsePattern;
        if (ep != null) {
          ExpandCollapseState st = ep.Current.ExpandCollapseState;
          if (st == ExpandCollapseState.Collapsed) return true;
          if (st == ExpandCollapseState.Expanded || st == ExpandCollapseState.PartiallyExpanded) {
            hasExpandedState = true;
          }
        }
      }
    } catch {}
    if (!HasPositiveVisibleBounds(el)) return true;
    if (hasExpandedState) return false;
    return false;
  }
  static bool VerifyHitTarget(IntPtr targetHwnd, int screenX, int screenY) {
    if (targetHwnd == IntPtr.Zero || !IsWindowVisible(targetHwnd) || IsIconic(targetHwnd)) return false;
    IntPtr hit = WindowFromPoint(new WinPoint { X = screenX, Y = screenY });
    if (hit == IntPtr.Zero) return false;
    IntPtr root = GetAncestor(hit, 2);
    return hit == targetHwnd || root == targetHwnd;
  }
  class NodeItem {
    public AutomationElement El;
    public int Depth;
  }
  class SnapshotEntry {
    public long Generation;
    public int Pid;
    public long ProcStartTicks;
    public IntPtr Hwnd;
    public List<AutomationElement> Elements;
  }
  public class TreeResult {
    public bool ok;
    public string code;
    public bool timedOut;
    public string appB64;
    public string titleB64;
    public int pid;
    public long generation;
    public int count;
    public bool truncated;
    public string textB64;
  }
  public class ActionResult {
    public bool ok;
    public string code;
    public double x;
    public double y;
    public long hwnd;
  }
  static long _nextGen = 0;
  static readonly List<SnapshotEntry> _snapshots = new List<SnapshotEntry>();
  static long GetProcStartTicks(int pid) {
    if (pid <= 0) return 0;
    try { return Process.GetProcessById(pid).StartTime.ToFileTimeUtc(); } catch { return 0; }
  }
  static string Sanitize(string raw, int maxLen) {
    if (string.IsNullOrEmpty(raw)) return "";
    string single = raw.Replace("\r", " ").Replace("\n", " ").Trim();
    if (single.Length == 0) return "";
    if (single.Length > maxLen) return single.Substring(0, maxLen) + "...";
    return single;
  }
  static string ShortRole(ControlType ct) {
    if (ct == null || string.IsNullOrEmpty(ct.ProgrammaticName)) return "element";
    string name = ct.ProgrammaticName;
    int dot = name.LastIndexOf('.');
    return dot >= 0 ? name.Substring(dot + 1).ToLowerInvariant() : name.ToLowerInvariant();
  }
  public static TreeResult ReadTree(IntPtr hwnd, string appName, int maxNodes, int maxDepth, int timeoutMs, string[] blockedApps) {
    string preBlocked = MatchBlockedTarget(hwnd, appName, null, blockedApps);
    if (!string.IsNullOrEmpty(preBlocked)) return new TreeResult { ok = false, code = "ui_tree_app_blocked:" + preBlocked };
    if (hwnd == IntPtr.Zero) return new TreeResult { ok = false, code = "window_not_found" };
    string blockedPopupApp = null;
    hwnd = ResolveActivePopupHwnd(hwnd, blockedApps, out blockedPopupApp);
    if (!string.IsNullOrEmpty(blockedPopupApp)) return new TreeResult { ok = false, code = "ui_tree_app_blocked:" + blockedPopupApp };
    string postPopupBlocked = MatchBlockedTarget(hwnd, appName, null, blockedApps);
    if (!string.IsNullOrEmpty(postPopupBlocked)) return new TreeResult { ok = false, code = "ui_tree_app_blocked:" + postPopupBlocked };
    Stopwatch sw = Stopwatch.StartNew();
    AutomationElement root = null;
    try { root = AutomationElement.FromHandle(hwnd); } catch { root = null; }
    if (root == null) return new TreeResult { ok = false, code = "uia_root_unavailable" };
    int pid = 0;
    try { pid = root.Current.ProcessId; } catch { pid = 0; }
    string winTitle = "";
    try { winTitle = Sanitize(root.Current.Name, 160); } catch { winTitle = ""; }
    var walker = TreeWalker.ControlViewWalker;
    var modalQueue = new Queue<NodeItem>();
    var normalQueue = new Queue<NodeItem>();
    var deferredMenuQueue = new Queue<NodeItem>();
    normalQueue.Enqueue(new NodeItem { El = root, Depth = 0 });
    var captured = new List<AutomationElement>();
    var lines = new List<string>();
    int omitted = 0;
    int totalBytes = 0;
    int limitBytes = 256 * 1024 - 256;
    bool timedOut = false;
    while (modalQueue.Count > 0 || normalQueue.Count > 0 || deferredMenuQueue.Count > 0) {
      int queuedCount = modalQueue.Count + normalQueue.Count + deferredMenuQueue.Count;
      if (timeoutMs > 0 && sw.ElapsedMilliseconds >= timeoutMs) {
        timedOut = true;
        omitted += queuedCount;
        break;
      }
      if (captured.Count >= maxNodes) {
        omitted += queuedCount;
        break;
      }
      NodeItem item = modalQueue.Count > 0 ? modalQueue.Dequeue() : (normalQueue.Count > 0 ? normalQueue.Dequeue() : deferredMenuQueue.Dequeue());
      AutomationElement el = item.El;
      string role = "element";
      string title = "";
      string autoId = "";
      bool disabled = false;
      string frameStr = "";
      string valStr = "";
      try {
        role = ShortRole(el.Current.ControlType);
        title = Sanitize(el.Current.Name, 100);
        autoId = Sanitize(el.Current.AutomationId, 64);
        disabled = !el.Current.IsEnabled;
        Rect rc = el.Current.BoundingRectangle;
        if (!rc.IsEmpty && !double.IsInfinity(rc.Width) && !double.IsInfinity(rc.Height)) {
          frameStr = string.Format(" ({0:0},{1:0} {2:0}x{3:0})", rc.Left, rc.Top, rc.Width, rc.Height);
        }
      } catch {
        continue;
      }
      try {
        object vpObj = null;
        if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vpObj)) {
          ValuePattern vp = vpObj as ValuePattern;
          if (vp != null) valStr = Sanitize(vp.Current.Value, 80);
        }
      } catch {}
      var sb = new StringBuilder();
      sb.Append("[").Append(captured.Count).Append("] ").Append(role);
      if (title.Length > 0) sb.Append(" \"").Append(title).Append("\"");
      if (valStr.Length > 0) sb.Append(" val=\"").Append(valStr).Append("\"");
      if (autoId.Length > 0) sb.Append(" id=\"").Append(autoId).Append("\"");
      if (disabled) sb.Append(" disabled");
      if (frameStr.Length > 0) sb.Append(frameStr);
      string line = sb.ToString();
      int lb = Encoding.UTF8.GetByteCount(line) + 1;
      if (totalBytes + lb > limitBytes) {
        omitted += 1 + modalQueue.Count + normalQueue.Count + deferredMenuQueue.Count;
        break;
      }
      totalBytes += lb;
      captured.Add(el);
      lines.Add(line);
      if (ShouldSkipHiddenMenuChildren(el, role)) {
        continue;
      }
      bool parentIsModal = item.Depth > 0 && IsModalDialogElement(el, role);
      try {
        AutomationElement child = walker.GetFirstChild(el);
        int childCount = 0;
        while (child != null) {
          if (item.Depth >= maxDepth) {
            omitted++;
          } else {
            string childRole = "element";
            try { childRole = ShortRole(child.Current.ControlType); } catch {}
            var node = new NodeItem { El = child, Depth = item.Depth + 1 };
            if (parentIsModal || IsModalDialogElement(child, childRole)) {
              modalQueue.Enqueue(node);
            } else if (childRole == "menubar" || childRole == "menu") {
              deferredMenuQueue.Enqueue(node);
            } else {
              normalQueue.Enqueue(node);
            }
          }
          childCount++;
          if (childCount >= maxNodes * 2) break;
          child = walker.GetNextSibling(child);
        }
      } catch {}
    }
    if (timedOut) {
      return new TreeResult { ok = false, code = "deadline_exceeded", timedOut = true };
    }
    if (captured.Count == 0) {
      return new TreeResult { ok = false, code = "uia_root_unreadable" };
    }
    _nextGen++;
    if (_snapshots.Count >= 8) _snapshots.RemoveAt(0);
    _snapshots.Add(new SnapshotEntry { Generation = _nextGen, Pid = pid, ProcStartTicks = GetProcStartTicks(pid), Hwnd = hwnd, Elements = captured });
    var outLines = new List<string>();
    outLines.Add(string.Format("App: {0} (pid {1})", string.IsNullOrEmpty(appName) ? "Unknown" : appName, pid));
    if (winTitle.Length > 0) outLines.Add("Window: \"" + winTitle + "\"");
    outLines.AddRange(lines);
    if (omitted > 0) outLines.Add("truncated: " + omitted + " nodes omitted");
    string joined = string.Join("\n", outLines.ToArray());
    return new TreeResult {
      ok = true,
      code = "",
      timedOut = false,
      appB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(appName ?? "")),
      titleB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(winTitle ?? "")),
      pid = pid,
      generation = _nextGen,
      count = captured.Count,
      truncated = omitted > 0,
      textB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(joined))
    };
  }
  public static ActionResult ElementAction(string action, long generation, int pid, int index, string value) {
    SnapshotEntry snap = null;
    for (int i = _snapshots.Count - 1; i >= 0; i--) {
      if (_snapshots[i].Generation == generation) { snap = _snapshots[i]; break; }
    }
    if (snap == null) return new ActionResult { ok = false, code = "element_index_stale:missing_snapshot" };
    if (snap.Pid != pid || (snap.ProcStartTicks != 0 && GetProcStartTicks(snap.Pid) != snap.ProcStartTicks) || snap.Hwnd == IntPtr.Zero || !IsWindow(snap.Hwnd)) {
      return new ActionResult { ok = false, code = "element_index_stale:process_changed" };
    }
    if (index < 0 || index >= snap.Elements.Count) return new ActionResult { ok = false, code = "element_index_out_of_range" };
    AutomationElement el = snap.Elements[index];
    try {
      int curPid = el.Current.ProcessId;
      if (curPid <= 0) return new ActionResult { ok = false, code = "element_index_stale:element_invalid" };
    } catch {
      return new ActionResult { ok = false, code = "element_index_stale:element_invalid" };
    }
    if (action == "set_value") {
      try {
        object vpObj = null;
        if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out vpObj)) return new ActionResult { ok = false, code = "uia_value_not_settable" };
        ValuePattern vp = vpObj as ValuePattern;
        if (vp == null || vp.Current.IsReadOnly) return new ActionResult { ok = false, code = "uia_value_not_settable" };
        vp.SetValue(value ?? "");
        return new ActionResult { ok = true, code = "" };
      } catch (Exception ex) {
        return new ActionResult { ok = false, code = "uia_set_value_failed:" + ex.Message };
      }
    }
    if (action == "click") {
      try {
        object ipObj = null;
        if (el.TryGetCurrentPattern(InvokePattern.Pattern, out ipObj) && ipObj is InvokePattern) {
          ((InvokePattern)ipObj).Invoke();
          return new ActionResult { ok = true, code = "" };
        }
      } catch {}
    }
    try {
      if (el.Current.IsOffscreen) return new ActionResult { ok = false, code = "uia_element_offscreen" };
      Rect rc = el.Current.BoundingRectangle;
      if (rc.IsEmpty || rc.Width <= 0 || rc.Height <= 0) return new ActionResult { ok = false, code = "uia_frame_unavailable" };
      double cx = rc.Left + rc.Width * 0.5;
      double cy = rc.Top + rc.Height * 0.5;
      if (action != "element_frame" && (snap.Hwnd == IntPtr.Zero || !VerifyHitTarget(snap.Hwnd, (int)Math.Round(cx), (int)Math.Round(cy)))) {
        return new ActionResult { ok = false, code = "element_occluded" };
      }
      return new ActionResult { ok = true, code = "use_frame", x = cx, y = cy, hwnd = snap.Hwnd.ToInt64() };
    } catch {
      return new ActionResult { ok = false, code = "uia_frame_unavailable" };
    }
  }
}
'@
  Add-Type -TypeDefinition $uiaSrc -ReferencedAssemblies @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase')
  $script:uiaReady = $true
} catch {
  $script:uiaReady = $false
}
[ImcodesWinFastInput]::WriteLineLocked('{"ready":true}')
$resolveTargetProcess = {
  param($appName)
  if ([string]::IsNullOrWhiteSpace($appName)) { return $null }
  $trimmedApp = $appName.Trim()
  $fileName = [System.IO.Path]::GetFileName($trimmedApp)
  $wins = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 })
  $candidates = @($wins | Where-Object { $_.ProcessName -ieq $trimmedApp -or $_.ProcessName -ieq $fileName })
  if ($candidates.Count -eq 0 -and $fileName.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
    $procName = [System.IO.Path]::GetFileNameWithoutExtension($fileName)
    if (-not [string]::IsNullOrWhiteSpace($procName)) {
      $candidates = @($wins | Where-Object { $_.ProcessName -ieq $procName })
    }
  }
  if ($candidates.Count -eq 0) {
    $candidates = @($wins | Where-Object { $_.MainWindowTitle -like "*$trimmedApp*" })
  }
  if ($candidates.Count -eq 0) { return $null }
  if ($candidates.Count -gt 1) {
    $fg = [ImcodesWinFastInput]::GetForegroundWindow()
    if ($fg -ne [IntPtr]::Zero) {
      $fgRoot = [ImcodesWinFastInput]::GetAncestor($fg, 2)
      $fgMatch = $candidates | Where-Object { $_.MainWindowHandle -eq $fg -or ($fgRoot -ne [IntPtr]::Zero -and $_.MainWindowHandle -eq $fgRoot) } | Select-Object -First 1
      if ($null -ne $fgMatch) { return $fgMatch }
    }
  }
  return $candidates[0]
}
while (($line = [ImcodesWinFastInput]::NextNonForegroundCommandLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $payload = $null
  $id = -1
  try {
    $payload = $line | ConvertFrom-Json
    $id = [int]$payload.id
    if (-not [ImcodesWinFastInput]::BeginCommand([long]$id)) {
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_not_dispatched:authority_revoked'; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
      continue
    }
    $reqTimeoutMs = if ($null -ne $payload.timeoutMs) { [int]$payload.timeoutMs } else { 0 }
    if ([string]$payload.action -eq 'queryForeground') {
      $fg = [ImcodesWinFastInput]::QueryForeground()
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$fg.ok; code = [string]$fg.code; appB64 = [string]$fg.appB64; titleB64 = [string]$fg.titleB64; windowId = [long]$fg.windowId; pid = [uint32]$fg.pid } | ConvertTo-Json -Compress))
      continue
    }
    if ([string]$payload.action -eq 'foregroundApp') {
      $blockedList = New-Object 'System.Collections.Generic.List[string]'
      if ($null -ne $payload.blockedApps) {
        foreach ($ba in $payload.blockedApps) {
          if ($null -ne $ba) {
            $bs = [string]$ba
            if (-not [string]::IsNullOrWhiteSpace($bs)) { [void]$blockedList.Add($bs) }
          }
        }
      }
      [string[]]$blockedApps = $blockedList.ToArray()
      $targetApp = if ($null -ne $payload.app) { [string]$payload.app } else { '' }
      $explicitRequested = -not [string]::IsNullOrWhiteSpace($targetApp)
      $explicitResolved = $false
      $hwnd = [IntPtr]::Zero
      $resolvedName = $targetApp
      $fg = $null
      if ($explicitRequested) {
        $p = & $resolveTargetProcess $targetApp
        if ($null -ne $p) {
          $hwnd = $p.MainWindowHandle
          $resolvedName = $p.ProcessName
          $explicitResolved = ($hwnd -ne [IntPtr]::Zero -and -not [string]::IsNullOrWhiteSpace($resolvedName))
        }
        $explicitBlocked = [ImcodesWinFastInput]::MatchBlockedTarget($hwnd, $targetApp, $resolvedName, $blockedApps)
        if (-not [string]::IsNullOrEmpty($explicitBlocked)) {
          [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $true; blocked = $true; verified = $true; code = ('ui_tree_app_blocked:' + $explicitBlocked); appB64 = ''; titleB64 = ''; windowId = [long]$hwnd; pid = [uint32]0 } | ConvertTo-Json -Compress))
          continue
        }
        if (-not $explicitResolved) {
          # Explicit app could not be resolved: still inspect foreground to block fallback reads
          # against a blocked app, but NEVER rewrite an unrelated allowed foreground into canonical_app.
          $fg = [ImcodesWinFastInput]::QueryForeground()
          $fgHwnd = [IntPtr][long]$fg.windowId
          $fgName = if ($fgHwnd -ne [IntPtr]::Zero -and -not [string]::IsNullOrEmpty([string]$fg.appB64)) { [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$fg.appB64)) } else { '' }
          $fgBlocked = [ImcodesWinFastInput]::MatchBlockedTarget($fgHwnd, '', $fgName, $blockedApps)
          if (-not [string]::IsNullOrEmpty($fgBlocked)) {
            [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $true; blocked = $true; verified = $true; code = ('ui_tree_app_blocked:' + $fgBlocked); appB64 = ''; titleB64 = ''; windowId = [long]$fgHwnd; pid = [uint32]$fg.pid } | ConvertTo-Json -Compress))
            continue
          }
          [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $true; blocked = $false; verified = $false; code = 'window_not_found'; appB64 = ''; titleB64 = ''; windowId = [long]0; pid = [uint32]0 } | ConvertTo-Json -Compress))
          continue
        }
      } else {
        $fg = [ImcodesWinFastInput]::QueryForeground()
        $hwnd = [IntPtr][long]$fg.windowId
        if ($hwnd -ne [IntPtr]::Zero -and -not [string]::IsNullOrEmpty([string]$fg.appB64)) {
          $resolvedName = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$fg.appB64))
        }
      }
      $procName = [ImcodesWinFastInput]::GetProcessNameForHwnd($hwnd)
      $blockedMatch = [ImcodesWinFastInput]::MatchBlockedTarget($hwnd, $targetApp, $resolvedName, $blockedApps)
      $isBlocked = -not [string]::IsNullOrEmpty($blockedMatch)
      $verified = ($hwnd -ne [IntPtr]::Zero -and -not [string]::IsNullOrWhiteSpace($procName))
      $resolvedOut = if (-not [string]::IsNullOrWhiteSpace($procName)) { $procName } else { $resolvedName }
      $appB64Out = if (-not [string]::IsNullOrEmpty($resolvedOut)) { [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($resolvedOut)) } else { '' }
      $titleB64Out = if ($null -ne $fg) { [string]$fg.titleB64 } else { '' }
      $pidOut = if ($null -ne $fg) { [uint32]$fg.pid } else { [uint32]0 }
      $codeOut = if ($isBlocked) { 'ui_tree_app_blocked:' + $blockedMatch } elseif (-not $verified) { 'target_identity_unavailable' } else { '' }
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $true; blocked = $isBlocked; verified = $verified; code = $codeOut; appB64 = $appB64Out; titleB64 = $titleB64Out; windowId = [long]$hwnd; pid = $pidOut } | ConvertTo-Json -Compress))
      continue
    }
    if ([string]$payload.action -eq 'uiaTree') {
      if (-not $script:uiaReady) {
        [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_uia_unavailable' } | ConvertTo-Json -Compress))
        continue
      }
      $blockedList = New-Object 'System.Collections.Generic.List[string]'
      if ($null -ne $payload.blockedApps) {
        foreach ($ba in $payload.blockedApps) {
          if ($null -ne $ba) {
            $bs = [string]$ba
            if (-not [string]::IsNullOrWhiteSpace($bs)) { [void]$blockedList.Add($bs) }
          }
        }
      }
      [string[]]$blockedApps = $blockedList.ToArray()
      $targetApp = if ($null -ne $payload.app) { [string]$payload.app } else { '' }
      $hwnd = [IntPtr]::Zero
      $resolvedName = $targetApp
      if ([string]::IsNullOrWhiteSpace($targetApp)) {
        $hwnd = [ImcodesWinFastInput]::GetForegroundWindow()
        if ($hwnd -ne [IntPtr]::Zero) {
          $fg = [ImcodesWinFastInput]::QueryForeground()
          $resolvedName = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$fg.appB64))
        }
      } else {
        $p = & $resolveTargetProcess $targetApp
        if ($null -ne $p) { $hwnd = $p.MainWindowHandle; $resolvedName = $p.ProcessName }
      }
      $blockedMatch = [ImcodesWinUia]::MatchBlockedTarget($hwnd, $targetApp, $resolvedName, $blockedApps)
      if (-not [string]::IsNullOrEmpty($blockedMatch)) {
        [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $false; code = ('ui_tree_app_blocked:' + $blockedMatch); timedOut = $false; appB64 = ''; titleB64 = ''; pid = 0; generation = 0; count = 0; truncated = $false; textB64 = '' } | ConvertTo-Json -Compress))
        continue
      }
      $mn = if ($null -ne $payload.maxNodes) { [int]$payload.maxNodes } else { 200 }
      $md = if ($null -ne $payload.maxDepth) { [int]$payload.maxDepth } else { 20 }
      $tr = [ImcodesWinUia]::ReadTree($hwnd, $resolvedName, $mn, $md, $reqTimeoutMs, $blockedApps)
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$tr.ok; code = [string]$tr.code; timedOut = [bool]$tr.timedOut; appB64 = [string]$tr.appB64; titleB64 = [string]$tr.titleB64; pid = [int]$tr.pid; generation = [long]$tr.generation; count = [int]$tr.count; truncated = [bool]$tr.truncated; textB64 = [string]$tr.textB64 } | ConvertTo-Json -Compress))
      continue
    }
    if ([string]$payload.action -eq 'uiaElementAction') {
      if (-not $script:uiaReady) {
        [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_uia_unavailable' } | ConvertTo-Json -Compress))
        continue
      }
      $valStr = if ($null -ne $payload.valueB64 -and -not [string]::IsNullOrEmpty([string]$payload.valueB64)) {
        [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$payload.valueB64))
      } else { '' }
      $ar = [ImcodesWinUia]::ElementAction([string]$payload.elementAction, [long]$payload.generation, [int]$payload.pid, [int]$payload.elementIndex, $valStr)
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$ar.ok; code = [string]$ar.code; x = [double]$ar.x; y = [double]$ar.y; hwnd = [long]$ar.hwnd } | ConvertTo-Json -Compress))
      continue
    }
    if ([string]$payload.action -eq 'clickScreen') {
      $hwndPtr = [IntPtr][long]$payload.hwnd
      $smooth = [bool]($payload.smooth -eq $true)
      $res = [ImcodesWinFastInput]::ClickWindowCoordinate($hwndPtr, [double]$payload.x, [double]$payload.y, $true, [string]$payload.button, [int]$payload.clickCount, $smooth, $reqTimeoutMs)
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$res.ok; code = [string]$res.code; partial = [bool]$res.partial; timedOut = [bool]$res.timedOut; releasePending = [bool]$res.releasePending } | ConvertTo-Json -Compress))
      continue
    }
    if ([string]$payload.action -eq 'typeText') {
      $bytes = [Convert]::FromBase64String([string]$payload.textB64)
      $decoded = [System.Text.Encoding]::UTF8.GetString($bytes)
      $res = [ImcodesWinFastInput]::TypeText($decoded, $reqTimeoutMs)
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$res.ok; code = [string]$res.code; partial = [bool]$res.partial; timedOut = [bool]$res.timedOut; releasePending = [bool]$res.releasePending } | ConvertTo-Json -Compress))
      continue
    }
    $resolveTargetHwnd = {
      param($appName)
      $match = & $resolveTargetProcess $appName
      if ($null -eq $match) { return [IntPtr]::Zero }
      return $match.MainWindowHandle
    }
    $act = [string]$payload.action
    if ($act -eq 'pressKey' -or $act -eq 'holdKey') {
      $targetHwnd = [IntPtr]::Zero
      if ($null -ne $payload.app -and -not [string]::IsNullOrWhiteSpace([string]$payload.app)) {
        $targetHwnd = & $resolveTargetHwnd ([string]$payload.app)
        if ($targetHwnd -eq [IntPtr]::Zero) {
          [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_not_dispatched:window_not_found'; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
          continue
        }
      }
      $keyArr = @()
      foreach ($kv in @($payload.keys)) { $keyArr += [string]$kv }
      if ($act -eq 'holdKey' -and $null -ne $payload.keyState -and -not [string]::IsNullOrWhiteSpace([string]$payload.keyState)) {
        $isDown = ([string]$payload.keyState -eq 'down')
        $res = [ImcodesWinFastInput]::SetKeyState($targetHwnd, $keyArr, $isDown, $reqTimeoutMs)
      } else {
        $holdMs = if ($null -ne $payload.holdMs) { [int]$payload.holdMs } else { 0 }
        $res = [ImcodesWinFastInput]::PressKeys($targetHwnd, $keyArr, $holdMs, $reqTimeoutMs)
      }
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$res.ok; code = [string]$res.code; partial = [bool]$res.partial; timedOut = [bool]$res.timedOut; releasePending = [bool]$res.releasePending } | ConvertTo-Json -Compress))
      continue
    }
    if ($act -eq 'move' -or $act -eq 'mouseDown' -or $act -eq 'mouseUp' -or $act -eq 'scroll' -or $act -eq 'drag') {
      $targetHwnd = [IntPtr]::Zero
      if ($null -ne $payload.app -and -not [string]::IsNullOrWhiteSpace([string]$payload.app)) {
        $targetHwnd = & $resolveTargetHwnd ([string]$payload.app)
        if ($targetHwnd -eq [IntPtr]::Zero) {
          [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_not_dispatched:window_not_found'; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
          continue
        }
      }
      $isScreen = [bool]($payload.screenCoords -eq $true)
      $hasPoint = [bool]($payload.hasPoint -eq $true)
      $px = if ($null -ne $payload.x) { [double]$payload.x } else { 0.0 }
      $py = if ($null -ne $payload.y) { [double]$payload.y } else { 0.0 }
      if ($act -eq 'move') {
        $smooth = [bool]($payload.smooth -eq $true)
        $res = [ImcodesWinFastInput]::MoveCoordinate($targetHwnd, $px, $py, $isScreen, $smooth, $reqTimeoutMs)
      } elseif ($act -eq 'mouseDown' -or $act -eq 'mouseUp') {
        $res = [ImcodesWinFastInput]::MouseButtonAction($targetHwnd, $hasPoint, $px, $py, $isScreen, [string]$payload.button, ($act -eq 'mouseDown'), $reqTimeoutMs)
      } elseif ($act -eq 'scroll') {
        $dx = if ($null -ne $payload.deltaX) { [int]$payload.deltaX } else { 0 }
        $dy = if ($null -ne $payload.deltaY) { [int]$payload.deltaY } else { 0 }
        $res = [ImcodesWinFastInput]::ScrollCoordinate($targetHwnd, $hasPoint, $px, $py, $isScreen, $dx, $dy, $reqTimeoutMs)
      } else {
        $durMs = if ($null -ne $payload.durationMs) { [int]$payload.durationMs } else { 0 }
        $res = [ImcodesWinFastInput]::DragCoordinate($targetHwnd, [double]$payload.fromX, [double]$payload.fromY, [double]$payload.toX, [double]$payload.toY, $isScreen, [string]$payload.button, $durMs, $reqTimeoutMs)
      }
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$res.ok; code = [string]$res.code; partial = [bool]$res.partial; timedOut = [bool]$res.timedOut; releasePending = [bool]$res.releasePending } | ConvertTo-Json -Compress))
      continue
    }
    $app = [string]$payload.app
    $hwndTarget = & $resolveTargetHwnd $app
    if ($hwndTarget -eq [IntPtr]::Zero) {
      [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_not_dispatched:window_not_found'; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
      continue
    }
    $smooth = [bool]($payload.smooth -eq $true)
    $res = [ImcodesWinFastInput]::ClickCoordinate($hwndTarget, [double]$payload.x, [double]$payload.y, [string]$payload.button, [int]$payload.clickCount, $smooth, $reqTimeoutMs)
    [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $id; ok = [bool]$res.ok; code = [string]$res.code; partial = [bool]$res.partial; timedOut = [bool]$res.timedOut; releasePending = [bool]$res.releasePending } | ConvertTo-Json -Compress))
  } catch {
    $ex = $_.Exception
    while ($null -ne $ex.InnerException) { $ex = $ex.InnerException }
    $msg = [string]$ex.Message
    $isPartial = ($msg -eq 'direct_input_partial_delivery') -or ($msg -like '*direct_input_partial_delivery*')
    $isTimedOut = ($msg -like '*deadline_exceeded*')
    $code = if ($isPartial) { 'direct_input_partial_delivery' } elseif ($isTimedOut) { 'windows_not_dispatched:deadline_exceeded' } elseif (-not [string]::IsNullOrWhiteSpace($msg)) { $msg } else { 'windows_fast_input_exception' }
    $outId = if ($null -ne $payload -and $null -ne $payload.id) { [int]$payload.id } else { -1 }
    [ImcodesWinFastInput]::WriteLineLocked(([pscustomobject]@{ id = $outId; ok = $false; code = $code; partial = $isPartial; timedOut = $isTimedOut } | ConvertTo-Json -Compress))
  } finally {
    if ($id -ge 0) { [ImcodesWinFastInput]::EndCommand([long]$id) }
  }
}
