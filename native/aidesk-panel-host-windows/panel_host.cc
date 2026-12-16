// aidesk-local-ui.exe -- the local management panel as aiDesk's own Windows application window.
//
// The panel is a web page served by the node on the loopback. Shown in a browser's app mode it carries the browser's taskbar icon;
// shown here, in a WebView2 control inside a window of this executable (icon resource, AppUserModelID), the taskbar, Alt-Tab and the
// title bar are aiDesk's. One window per desktop session (a named mutex; a second start raises the first). The web view may only
// ever show the panel's own origin: every other navigation is cancelled, new windows are never created, there is no script bridge
// to the host and no developer tools.
//
// Built with the fixed WebView2 SDK headers and the static loader (native/aidesk-panel-host-windows/webview2.lock.json); nothing is
// downloaded when it runs. Without the WebView2 runtime it exits with kExitRuntimeMissing and the node uses the browser window.

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <objbase.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <winnls.h>

#include <algorithm>
#include <atomic>
#include <cwchar>
#include <cwctype>
#include <functional>
#include <string>

#include "WebView2.h"
#include "panel_host_ids.h"
#include "panel_host_lifecycle.h"
#include "../remote-desktop-common/aidesk_product_name.h"
#include "../remote-desktop-common/platform_interfaces.h"

namespace ids = imcodes::aidesk_panel_host;
namespace common = imcodes::remote_desktop::common;

namespace {

constexpr UINT kActivateMessage = WM_APP + ids::kActivateMessageOffset;
constexpr UINT kQuitMessage = WM_APP + ids::kQuitMessageOffset;
constexpr UINT kTrayCallbackMessage = WM_APP + ids::kTrayCallbackMessageOffset;
constexpr UINT kTrayIconId = 1;
constexpr UINT kMenuOpenPanel = 1001;
constexpr UINT kMenuExit = 1002;
constexpr UINT_PTR kRetryTimer = 1;

std::wstring Widen(const char* text) {
  const int length = MultiByteToWideChar(CP_UTF8, 0, text, -1, nullptr, 0);
  if (length <= 1) return std::wstring();
  std::wstring out(static_cast<size_t>(length - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text, -1, out.data(), length);
  return out;
}

// The panel's origin plus the root path, e.g. "http://127.0.0.1:43751/": a URI is the panel's own when it starts with it (the slash
// ends the authority, so "http://127.0.0.1:43751@evil/" and "http://127.0.0.1:437510/" do not match).
const std::wstring& PanelPrefix() {
  static const std::wstring prefix = Widen(common::kLocalManagementUrl);
  return prefix;
}

bool IsPanelUri(const wchar_t* uri) {
  if (uri == nullptr) return false;
  const std::wstring& prefix = PanelPrefix();
  return prefix.size() > 0 && prefix.back() == L'/' && std::wstring(uri).compare(0, prefix.size(), prefix) == 0;
}

// Minimal COM event handler: a reference-counted object that forwards Invoke to a lambda.
template <typename Interface, typename... Args>
class Handler final : public Interface {
 public:
  explicit Handler(std::function<HRESULT(Args...)> fn) : fn_(std::move(fn)) {}
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** object) override {
    if (object == nullptr) return E_POINTER;
    if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, __uuidof(Interface))) {
      *object = static_cast<Interface*>(this);
      AddRef();
      return S_OK;
    }
    *object = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++references_; }
  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG remaining = --references_;
    if (remaining == 0) delete this;
    return remaining;
  }
  HRESULT STDMETHODCALLTYPE Invoke(Args... args) override { return fn_(args...); }

 private:
  ~Handler() = default;
  std::function<HRESULT(Args...)> fn_;
  std::atomic<ULONG> references_{1};
};

// MakeHandler<Interface, Args...>(callable): the Interface and its Invoke argument types are given, the callable is deduced.
template <typename Interface, typename... Args, typename Callable>
Interface* MakeHandler(Callable fn) {
  return new Handler<Interface, Args...>(std::function<HRESULT(Args...)>(std::move(fn)));
}

// A one-line-per-event log next to the web view's profile (%LOCALAPPDATA%\IM.codes\local-panel\host.log), because the node starts this
// process in the user's session and cannot see why a window did not appear. Only event names and HRESULTs: no URLs, no page content.
// Kept small: when it grows past kMaxLogBytes it starts over.
constexpr DWORD kMaxLogBytes = 64 * 1024;
std::wstring g_log_path;
// When the process started running (GetTickCount64): every log line says how many milliseconds after that it happened, so the log is
// also the start-up timeline (window shown, runtime ready, page loaded) of a slow open. Time is the only thing it adds.
ULONGLONG g_started_tick = 0;

ULONGLONG ElapsedMs() { return GetTickCount64() - g_started_tick; }

// `at_ms` is the elapsed time of an event that happened before the log file's location was known (0 = now).
void Log(const char* event, HRESULT result = S_OK, ULONGLONG at_ms = 0) {
  if (g_log_path.empty()) return;
  HANDLE file = CreateFileW(g_log_path.c_str(), FILE_APPEND_DATA | GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return;
  if (GetFileSize(file, nullptr) > kMaxLogBytes) {
    CloseHandle(file);
    file = CreateFileW(g_log_path.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
  }
  SYSTEMTIME now;
  GetSystemTime(&now);
  char line[192];
  const ULONGLONG elapsed = at_ms != 0 ? at_ms : ElapsedMs();
  const int length = wsprintfA(line, "%04u-%02u-%02uT%02u:%02u:%02uZ pid=%lu +%lums %s hr=0x%08lx\r\n", now.wYear, now.wMonth, now.wDay, now.wHour,
                               now.wMinute, now.wSecond, GetCurrentProcessId(), static_cast<unsigned long>(elapsed), event,
                               static_cast<unsigned long>(result));
  DWORD written = 0;
  if (length > 0) WriteFile(file, line, static_cast<DWORD>(length), &written, nullptr);
  CloseHandle(file);
}

// The panel page follows the system's light/dark choice (prefers-color-scheme). Until it has painted, the window shows the same
// background and the product name instead of a white rectangle, so the window is recognisably "starting" the moment it appears.
struct SkeletonColors {
  COLORREF background;
  COLORREF text;
};

SkeletonColors SkeletonColorsForSystemTheme() {
  DWORD uses_light = 1;
  DWORD size = sizeof(uses_light);
  if (RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme",
                   RRF_RT_REG_DWORD, nullptr, &uses_light, &size) != ERROR_SUCCESS) {
    uses_light = 1;
  }
  return uses_light != 0 ? SkeletonColors{RGB(0xf4, 0xf6, 0xfa), RGB(0x56, 0x63, 0x77)} : SkeletonColors{RGB(0x0e, 0x14, 0x1d), RGB(0x9a, 0xa9, 0xbf)};
}

SkeletonColors g_skeleton = {RGB(0xf4, 0xf6, 0xfa), RGB(0x56, 0x63, 0x77)};

struct HostState {
  HINSTANCE instance = nullptr;
  HWND window = nullptr;
  ICoreWebView2Controller* controller = nullptr;
  ICoreWebView2* view = nullptr;
  HICON tray_icon = nullptr;
  UINT taskbar_created_message = 0;
  ids::WebViewLifecycleState lifecycle;
};
HostState g_host;

struct TrayStrings {
  const wchar_t* tooltip;
  const wchar_t* open_panel;
  const wchar_t* exit_tray;
};

enum class UiLocale { kEn, kZhCn, kZhTw, kEs, kRu, kJa, kKo };

std::wstring LowerAscii(std::wstring value) {
  for (wchar_t& ch : value) {
    if (ch == L'_') ch = L'-';
    else ch = static_cast<wchar_t>(std::towlower(ch));
  }
  return value;
}

bool StartsWithTag(const std::wstring& tag, const wchar_t* prefix) {
  const size_t len = std::wcslen(prefix);
  if (tag.size() < len || tag.compare(0, len, prefix) != 0) return false;
  return tag.size() == len || tag[len] == L'-';
}

UiLocale ResolveTrayLocale() {
  ULONG lang_count = 0;
  ULONG buf_len = 0;
  if (GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &lang_count, nullptr, &buf_len) && buf_len > 1) {
    std::wstring buffer(buf_len, L'\0');
    if (GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &lang_count, buffer.data(), &buf_len)) {
      const std::wstring primary = LowerAscii(std::wstring(buffer.c_str()));
      if (!primary.empty()) {
        if (StartsWithTag(primary, L"zh")) {
          if (primary.find(L"-hant") != std::wstring::npos || primary.find(L"-tw") != std::wstring::npos ||
              primary.find(L"-hk") != std::wstring::npos || primary.find(L"-mo") != std::wstring::npos) {
            return UiLocale::kZhTw;
          }
          return UiLocale::kZhCn;
        }
        if (StartsWithTag(primary, L"es")) return UiLocale::kEs;
        if (StartsWithTag(primary, L"ru")) return UiLocale::kRu;
        if (StartsWithTag(primary, L"ja")) return UiLocale::kJa;
        if (StartsWithTag(primary, L"ko")) return UiLocale::kKo;
        if (StartsWithTag(primary, L"en")) return UiLocale::kEn;
      }
    }
  }
  const LANGID lang_id = GetUserDefaultUILanguage();
  switch (PRIMARYLANGID(lang_id)) {
    case LANG_CHINESE: {
      const WORD sub = SUBLANGID(lang_id);
      if (sub == SUBLANG_CHINESE_TRADITIONAL || sub == SUBLANG_CHINESE_HONGKONG || sub == SUBLANG_CHINESE_MACAU) {
        return UiLocale::kZhTw;
      }
      return UiLocale::kZhCn;
    }
    case LANG_SPANISH:
      return UiLocale::kEs;
    case LANG_RUSSIAN:
      return UiLocale::kRu;
    case LANG_JAPANESE:
      return UiLocale::kJa;
    case LANG_KOREAN:
      return UiLocale::kKo;
    default:
      return UiLocale::kEn;
  }
}

const TrayStrings& GetTrayStrings() {
  static const TrayStrings kEn = {
      L"aiDesk.to by IM.codes \u2014 Remote Desktop",
      L"Open Remote Desktop Panel",
      L"Exit",
  };
  static const TrayStrings kZhCn = {
      L"aiDesk.to by IM.codes \u2014 \u8fdc\u7a0b\u684c\u9762",       // aiDesk.to by IM.codes — 远程桌面
      L"\u6253\u5f00\u8fdc\u7a0b\u684c\u9762\u9762\u677f",           // 打开远程桌面面板
      L"\u9000\u51fa",                                               // 退出
  };
  static const TrayStrings kZhTw = {
      L"aiDesk.to by IM.codes \u2014 \u9060\u7aef\u684c\u9762",       // aiDesk.to by IM.codes — 遠端桌面
      L"\u958b\u555f\u9060\u7aef\u684c\u9762\u9762\u677f",           // 開啟遠端桌面面板
      L"\u7d50\u675f",                                               // 結束
  };
  static const TrayStrings kEs = {
      L"aiDesk.to by IM.codes \u2014 Escritorio remoto",
      L"Abrir panel de escritorio remoto",
      L"Salir",
  };
  static const TrayStrings kRu = {
      L"aiDesk.to by IM.codes \u2014 \u0423\u0434\u0430\u043b\u0451\u043d\u043d\u044b\u0439 \u0440\u0430\u0431\u043e\u0447\u0438\u0439 \u0441\u0442\u043e\u043b",
      L"\u041e\u0442\u043a\u0440\u044b\u0442\u044c \u043f\u0430\u043d\u0435\u043b\u044c \u0443\u0434\u0430\u043b\u0451\u043d\u043d\u043e\u0433\u043e \u0440\u0430\u0431\u043e\u0447\u0435\u0433\u043e \u0441\u0442\u043e\u043b\u0430",
      L"\u0412\u044b\u0445\u043e\u0434",
  };
  static const TrayStrings kJa = {
      L"aiDesk.to by IM.codes \u2014 \u30ea\u30e2\u30fc\u30c8\u30c7\u30b9\u30af\u30c8\u30c3\u30d7",
      L"\u30ea\u30e2\u30fc\u30c8\u30c7\u30b9\u30af\u30c8\u30c3\u30d7\u30d1\u30cd\u30eb\u3092\u958b\u304f",
      L"\u7d42\u4e86",
  };
  static const TrayStrings kKo = {
      L"aiDesk.to by IM.codes \u2014 \uc6d0\uaca9 \ub370\uc2a4\ud06c\ud1b1",
      L"\uc6d0\uaca9 \ub370\uc2a4\ud06c\ud1b1 \ud328\ub110 \uc5f4\uae30",
      L"\uc885\ub8cc",
  };
  switch (ResolveTrayLocale()) {
    case UiLocale::kZhCn:
      return kZhCn;
    case UiLocale::kZhTw:
      return kZhTw;
    case UiLocale::kEs:
      return kEs;
    case UiLocale::kRu:
      return kRu;
    case UiLocale::kJa:
      return kJa;
    case UiLocale::kKo:
      return kKo;
    case UiLocale::kEn:
    default:
      return kEn;
  }
}

bool EnsureWebViewStarted();
void HandleWebViewInitFailure(bool synchronous);
void ShowAndRaisePanel();

void AddTrayIcon() {
  if (g_host.window == nullptr) return;
  if (g_host.tray_icon == nullptr && g_host.instance != nullptr) {
    g_host.tray_icon = static_cast<HICON>(LoadImageW(
        g_host.instance, MAKEINTRESOURCEW(1), IMAGE_ICON,
        GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), 0));
    if (g_host.tray_icon == nullptr) {
      g_host.tray_icon = LoadIconW(g_host.instance, MAKEINTRESOURCEW(1));
    }
  }
  NOTIFYICONDATAW nid = {};
  nid.cbSize = sizeof(nid);
  nid.hWnd = g_host.window;
  nid.uID = kTrayIconId;
  nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  nid.uCallbackMessage = kTrayCallbackMessage;
  nid.hIcon = g_host.tray_icon;
  const TrayStrings& strings = GetTrayStrings();
  const size_t max_tip = (sizeof(nid.szTip) / sizeof(nid.szTip[0])) - 1;
  const size_t tip_len = (std::min)(std::wcslen(strings.tooltip), max_tip);
  std::wmemcpy(nid.szTip, strings.tooltip, tip_len);
  nid.szTip[tip_len] = L'\0';
  if (Shell_NotifyIconW(NIM_ADD, &nid)) {
    g_host.lifecycle.tray_added = true;
    Log("tray_icon_added");
  } else {
    Log("tray_icon_add_failed");
  }
}

void RemoveTrayIcon() {
  if (g_host.lifecycle.tray_added && g_host.window != nullptr) {
    NOTIFYICONDATAW nid = {};
    nid.cbSize = sizeof(nid);
    nid.hWnd = g_host.window;
    nid.uID = kTrayIconId;
    Shell_NotifyIconW(NIM_DELETE, &nid);
    g_host.lifecycle.tray_added = false;
  }
  if (g_host.tray_icon != nullptr) {
    DestroyIcon(g_host.tray_icon);
    g_host.tray_icon = nullptr;
  }
}

void ShowTrayContextMenu(HWND window) {
  HMENU menu = CreatePopupMenu();
  if (menu == nullptr) return;
  const TrayStrings& strings = GetTrayStrings();
  AppendMenuW(menu, MF_STRING, kMenuOpenPanel, strings.open_panel);
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, kMenuExit, strings.exit_tray);
  SetMenuDefaultItem(menu, kMenuOpenPanel, FALSE);

  POINT cursor = {};
  GetCursorPos(&cursor);
  SetForegroundWindow(window);
  const UINT cmd = static_cast<UINT>(TrackPopupMenu(
      menu, TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY,
      cursor.x, cursor.y, 0, window, nullptr));
  PostMessageW(window, WM_NULL, 0, 0);
  DestroyMenu(menu);

  if (cmd == kMenuOpenPanel) {
    ShowAndRaisePanel();
  } else if (cmd == kMenuExit) {
    g_host.lifecycle.force_close = true;
    DestroyWindow(window);
  }
}

UINT DpiOf(HWND window) {
  using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
  static const auto get_dpi = reinterpret_cast<GetDpiForWindowFn>(
      reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"user32.dll"), "GetDpiForWindow")));
  const UINT dpi = get_dpi != nullptr && window != nullptr ? get_dpi(window) : 0;
  return dpi != 0 ? dpi : 96;
}

// A client size in device-independent pixels -> the outer window size at this DPI (frame and title bar included).
SIZE OuterSize(HWND window, int client_width, int client_height, DWORD style, DWORD ex_style) {
  const UINT dpi = DpiOf(window);
  RECT rect = {0, 0, MulDiv(client_width, dpi, 96), MulDiv(client_height, dpi, 96)};
  using AdjustFn = BOOL(WINAPI*)(LPRECT, DWORD, BOOL, DWORD, UINT);
  static const auto adjust_for_dpi = reinterpret_cast<AdjustFn>(
      reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"user32.dll"), "AdjustWindowRectExForDpi")));
  if (adjust_for_dpi != nullptr) adjust_for_dpi(&rect, style, FALSE, ex_style, dpi);
  else AdjustWindowRectEx(&rect, style, FALSE, ex_style);
  return SIZE{rect.right - rect.left, rect.bottom - rect.top};
}

void ResizeView() {
  if (g_host.controller == nullptr || g_host.window == nullptr) return;
  RECT bounds;
  GetClientRect(g_host.window, &bounds);
  g_host.controller->put_Bounds(bounds);
}

void Navigate() {
  if (g_host.view != nullptr) g_host.view->Navigate(PanelPrefix().c_str());
}

// Bring the window to the front. Windows lets only the foreground process do that; the Alt key tap is the established way for a
// process that was started in the background to qualify, and the taskbar flash is the honest fallback when it still may not.
void Raise(HWND window) {
  if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
  else ShowWindow(window, SW_SHOW);
  keybd_event(VK_MENU, 0, 0, 0);
  keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0);
  if (!SetForegroundWindow(window)) {
    FLASHWINFO flash = {sizeof(flash), window, FLASHW_ALL | FLASHW_TIMERNOFG, 3, 0};
    FlashWindowEx(&flash);
  }
}

void ConfigureView(ICoreWebView2* view) {
  ICoreWebView2Settings* settings = nullptr;
  if (SUCCEEDED(view->get_Settings(&settings)) && settings != nullptr) {
    settings->put_AreDevToolsEnabled(FALSE);
    settings->put_IsStatusBarEnabled(FALSE);
    settings->put_IsZoomControlEnabled(FALSE);
    settings->put_IsWebMessageEnabled(FALSE);        // no script bridge from the page to this process
    settings->put_AreHostObjectsAllowed(FALSE);      // and no host objects
    settings->put_AreDefaultScriptDialogsEnabled(FALSE);
    settings->Release();
  }
  EventRegistrationToken token;
  // Only the panel's own origin may be shown.
  view->add_NavigationStarting(
      MakeHandler<ICoreWebView2NavigationStartingEventHandler, ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs*>(
          [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
            LPWSTR uri = nullptr;
            const bool allowed = SUCCEEDED(args->get_Uri(&uri)) && IsPanelUri(uri);
            if (uri != nullptr) CoTaskMemFree(uri);
            if (!allowed) { args->put_Cancel(TRUE); Log("navigation_refused"); }
            return S_OK;
          }),
      &token);
  // window.open / target=_blank never opens a window.
  view->add_NewWindowRequested(
      MakeHandler<ICoreWebView2NewWindowRequestedEventHandler, ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs*>(
          [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
            args->put_Handled(TRUE);
            return S_OK;
          }),
      &token);
  // The node is not answering yet (a restart): try again every couple of seconds while the window is open.
  view->add_NavigationCompleted(
      MakeHandler<ICoreWebView2NavigationCompletedEventHandler, ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*>(
          [](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
            BOOL success = TRUE;
            args->get_IsSuccess(&success);
            Log(success ? "navigation_completed" : "navigation_failed");
            if (!success && g_host.window != nullptr) SetTimer(g_host.window, kRetryTimer, ids::kRetryMilliseconds, nullptr);
            return S_OK;
          }),
      &token);
  view->add_ProcessFailed(
      MakeHandler<ICoreWebView2ProcessFailedEventHandler, ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs*>(
          [](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs*) -> HRESULT {
            if (g_host.window != nullptr) SetTimer(g_host.window, kRetryTimer, ids::kRetryMilliseconds, nullptr);
            return S_OK;
          }),
      &token);
}

HRESULT OnControllerCreated(HRESULT result, ICoreWebView2Controller* controller) {
  Log("controller_created", result);
  if (FAILED(result) || controller == nullptr) {
    HandleWebViewInitFailure(false);
    return result;
  }
  ICoreWebView2* view = nullptr;
  const HRESULT view_hr = controller->get_CoreWebView2(&view);
  if (FAILED(view_hr) || view == nullptr) {
    if (view != nullptr) view->Release();
    controller->Close();
    HandleWebViewInitFailure(false);
    return FAILED(view_hr) ? view_hr : E_FAIL;
  }
  if (g_host.view != nullptr) { g_host.view->Release(); g_host.view = nullptr; }
  if (g_host.controller != nullptr) { g_host.controller->Close(); g_host.controller->Release(); g_host.controller = nullptr; }
  g_host.controller = controller;
  controller->AddRef();
  g_host.view = view;
  ids::MarkWebViewReady(g_host.lifecycle);
  // The web view paints the same background as the skeleton until the page has painted (no white flash in a dark theme).
  ICoreWebView2Controller2* controller2 = nullptr;
  if (SUCCEEDED(controller->QueryInterface(IID_PPV_ARGS(&controller2))) && controller2 != nullptr) {
    COREWEBVIEW2_COLOR background = {255, GetRValue(g_skeleton.background), GetGValue(g_skeleton.background), GetBValue(g_skeleton.background)};
    controller2->put_DefaultBackgroundColor(background);
    controller2->Release();
  }
  ConfigureView(g_host.view);
  ResizeView();
  Navigate();
  return S_OK;
}

HRESULT OnEnvironmentCreated(HRESULT result, ICoreWebView2Environment* environment) {
  Log("environment_created", result);
  if (FAILED(result) || environment == nullptr) {
    HandleWebViewInitFailure(false);
    return result;
  }
  const HRESULT controller_hr = environment->CreateCoreWebView2Controller(
      g_host.window,
      MakeHandler<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, HRESULT, ICoreWebView2Controller*>(OnControllerCreated));
  if (FAILED(controller_hr)) {
    Log("controller_start_failed", controller_hr);
    HandleWebViewInitFailure(false);
  }
  return controller_hr;
}

LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_SIZE:
      ResizeView();
      if (g_host.controller == nullptr) InvalidateRect(window, nullptr, TRUE);  // the skeleton's text stays centred while the window is resized
      return 0;
    case WM_PAINT: {
      PAINTSTRUCT paint;
      HDC context = BeginPaint(window, &paint);
      if (g_host.controller == nullptr) {
        RECT area;
        GetClientRect(window, &area);
        SetBkMode(context, TRANSPARENT);
        SetTextColor(context, g_skeleton.text);
        SelectObject(context, GetStockObject(DEFAULT_GUI_FONT));
        static const std::wstring label = Widen(common::kAiDeskProductName);
        DrawTextW(context, label.c_str(), -1, &area, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      }
      EndPaint(window, &paint);
      return 0;
    }
    case WM_GETMINMAXINFO: {
      auto* info = reinterpret_cast<MINMAXINFO*>(lparam);
      const SIZE minimum = OuterSize(window, common::kLocalPanelWindowMinWidth, common::kLocalPanelWindowMinHeight,
                                     static_cast<DWORD>(GetWindowLongPtrW(window, GWL_STYLE)),
                                     static_cast<DWORD>(GetWindowLongPtrW(window, GWL_EXSTYLE)));
      info->ptMinTrackSize.x = minimum.cx;
      info->ptMinTrackSize.y = minimum.cy;
      return 0;
    }
    case WM_DPICHANGED: {
      const auto* suggested = reinterpret_cast<const RECT*>(lparam);
      SetWindowPos(window, nullptr, suggested->left, suggested->top, suggested->right - suggested->left,
                   suggested->bottom - suggested->top, SWP_NOZORDER | SWP_NOACTIVATE);
      return 0;
    }
    case WM_TIMER:
      if (wparam == kRetryTimer) {
        KillTimer(window, kRetryTimer);
        Navigate();
      }
      return 0;
    case kActivateMessage:
      ShowAndRaisePanel();
      return 0;
    case kQuitMessage:
      g_host.lifecycle.force_close = true;
      DestroyWindow(window);
      return 0;
    case kTrayCallbackMessage: {
      const UINT tray_event = LOWORD(lparam);
      if (tray_event == WM_LBUTTONUP || tray_event == WM_LBUTTONDBLCLK) {
        ShowAndRaisePanel();
      } else if (tray_event == WM_RBUTTONUP || tray_event == WM_CONTEXTMENU) {
        ShowTrayContextMenu(window);
      }
      return 0;
    }
    case WM_CLOSE:
      if (ids::ShouldHideWindowOnClose(g_host.lifecycle)) {
        ShowWindow(window, SW_HIDE);
        return 0;
      }
      DestroyWindow(window);
      return 0;
    case WM_ENDSESSION:
      if (wparam != FALSE) {
        RemoveTrayIcon();
        g_host.lifecycle.force_close = true;
        DestroyWindow(window);
      }
      return 0;
    case WM_DESTROY:
      Log("window_closed");
      RemoveTrayIcon();
      KillTimer(window, kRetryTimer);
      if (g_host.controller != nullptr) { g_host.controller->Close(); g_host.controller->Release(); g_host.controller = nullptr; }
      if (g_host.view != nullptr) { g_host.view->Release(); g_host.view = nullptr; }
      g_host.window = nullptr;
      if (g_host.lifecycle.exit_code != 0) PostQuitMessage(g_host.lifecycle.exit_code);
      else PostQuitMessage(0);
      return 0;
    default:
      if (g_host.taskbar_created_message != 0 && message == g_host.taskbar_created_message) {
        AddTrayIcon();
        return 0;
      }
      return DefWindowProcW(window, message, wparam, lparam);
  }
}

// The user data folder the web view keeps its profile in: per user, inside aiDesk's own directory, never the browser's.
std::wstring UserDataFolder() {
  PWSTR local = nullptr;
  std::wstring folder;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &local)) && local != nullptr) {
    folder = std::wstring(local) + L"\\IM.codes";
    CreateDirectoryW(folder.c_str(), nullptr);
    folder += L"\\local-panel";
    CreateDirectoryW(folder.c_str(), nullptr);
    g_log_path = folder + L"\\host.log";
    folder += L"\\webview2";
    CreateDirectoryW(folder.c_str(), nullptr);
  }
  if (local != nullptr) CoTaskMemFree(local);
  return folder;
}

// A second start: raise the window that exists (it is raised by its own process, which owns the foreground right it may have).
void ActivateRunningInstance() {
  HWND existing = FindWindowW(ids::kWindowClass, nullptr);
  if (existing == nullptr) return;
  DWORD owner = 0;
  GetWindowThreadProcessId(existing, &owner);
  if (owner != 0) AllowSetForegroundWindow(owner);
  PostMessageW(existing, kActivateMessage, 0, 0);
}

bool HasFlag(const wchar_t* flag) {
  int argc = 0;
  wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (argv == nullptr) return false;
  bool found = false;
  for (int i = 1; i < argc; ++i) {
    if (std::wcscmp(argv[i], flag) == 0) {
      found = true;
      break;
    }
  }
  LocalFree(argv);
  return found;
}

bool HasSelfCheckFlag() {
  return HasFlag(L"--self-check");
}

void RequestRunningInstanceQuit() {
  HWND existing = FindWindowW(ids::kWindowClass, nullptr);
  if (existing == nullptr) return;
  PostMessageW(existing, kQuitMessage, 0, 0);
}

// Headless startup verification for packaged smoke checks: exercises binary/CRT
// load, panel origin configuration, and WebView2 static loader entry point
// without creating a window, single-instance mutex, or LocalAppData files.
int RunSelfCheck() {
  if (!IsPanelUri(PanelPrefix().c_str())) return 2;
  PWSTR runtime_version = nullptr;
  if (SUCCEEDED(GetAvailableCoreWebView2BrowserVersionString(nullptr, &runtime_version)) && runtime_version != nullptr) {
    CoTaskMemFree(runtime_version);
  }
  return 0;
}

bool ShowInitialWindowAndStartWebView() {
  ShowWindow(g_host.window, SW_SHOW);
  UpdateWindow(g_host.window);
  Raise(g_host.window);
  const ULONGLONG shown_ms = ElapsedMs();

  UserDataFolder();
  Log("window_shown", S_OK, shown_ms != 0 ? shown_ms : 1);
  return EnsureWebViewStarted();
}

void HandleWebViewInitFailure(bool synchronous) {
  const ids::FailureReaction reaction =
      ids::HandleWebViewInitFailureState(g_host.lifecycle, g_host.window != nullptr);
  if (reaction == ids::FailureReaction::kDestroyWithErrorExit) {
    if (synchronous) DestroyWindow(g_host.window);
    else PostMessageW(g_host.window, WM_CLOSE, 0, 0);
  } else if (reaction == ids::FailureReaction::kHideToTrayForRetry) {
    if (synchronous) ShowWindow(g_host.window, SW_HIDE);
    else PostMessageW(g_host.window, WM_CLOSE, 0, 0);
  }
}

bool EnsureWebViewStarted() {
  if (g_host.window == nullptr) return false;
  if (g_host.lifecycle.webview_started) return true;
  if (!ids::TryBeginWebViewInit(g_host.lifecycle, true)) return false;
  const std::wstring user_data = UserDataFolder();
  Log("starting");
  const HRESULT started = CreateCoreWebView2EnvironmentWithOptions(
      nullptr, user_data.empty() ? nullptr : user_data.c_str(), nullptr,
      MakeHandler<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, HRESULT, ICoreWebView2Environment*>(OnEnvironmentCreated));
  if (FAILED(started)) {
    Log("environment_start_failed", started);
    HandleWebViewInitFailure(true);
    return false;
  }
  return true;
}

void ShowAndRaisePanel() {
  if (g_host.window == nullptr) return;
  if (!EnsureWebViewStarted()) return;
  Raise(g_host.window);
}

}  // namespace

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
  if (HasSelfCheckFlag()) return RunSelfCheck();
  if (HasFlag(ids::kQuitFlag)) {
    RequestRunningInstanceQuit();
    return 0;
  }
  g_started_tick = GetTickCount64();
  SetCurrentProcessExplicitAppUserModelID(ids::kAppUserModelId);

  const bool tray_mode = HasFlag(ids::kTrayFlag);
  HANDLE single_instance = CreateMutexW(nullptr, FALSE, ids::kSingleInstanceMutex);
  if (single_instance != nullptr && GetLastError() == ERROR_ALREADY_EXISTS) {
    if (!tray_mode) {
      ActivateRunningInstance();
    }
    CloseHandle(single_instance);
    return 0;
  }

  // No runtime, no window: exit at once with the code the node reads as "use the browser window".
  PWSTR runtime_version = nullptr;
  if (FAILED(GetAvailableCoreWebView2BrowserVersionString(nullptr, &runtime_version)) || runtime_version == nullptr) {
    UserDataFolder();
    Log("runtime_missing");
    if (single_instance != nullptr) CloseHandle(single_instance);
    return ids::kExitRuntimeMissing;
  }
  CoTaskMemFree(runtime_version);

  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return 1;

  g_host.instance = instance;
  g_host.lifecycle.tray_mode = tray_mode;
  g_host.taskbar_created_message = RegisterWindowMessageW(L"TaskbarCreated");

  WNDCLASSEXW window_class = {};
  window_class.cbSize = sizeof(window_class);
  window_class.lpfnWndProc = WindowProc;
  window_class.hInstance = instance;
  window_class.lpszClassName = ids::kWindowClass;
  window_class.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  window_class.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(1));
  window_class.hIconSm = static_cast<HICON>(LoadImageW(instance, MAKEINTRESOURCEW(1), IMAGE_ICON, GetSystemMetrics(SM_CXSMICON),
                                                       GetSystemMetrics(SM_CYSMICON), 0));
  g_skeleton = SkeletonColorsForSystemTheme();
  window_class.hbrBackground = CreateSolidBrush(g_skeleton.background);
  if (RegisterClassExW(&window_class) == 0) return 1;

  const DWORD style = WS_OVERLAPPEDWINDOW;
  const std::wstring title = Widen(common::kAiDeskProductName);
  const SIZE size = OuterSize(nullptr, common::kLocalPanelWindowWidth, common::kLocalPanelWindowHeight, style, 0);
  g_host.window = CreateWindowExW(0, ids::kWindowClass, title.c_str(), style, CW_USEDEFAULT, CW_USEDEFAULT, size.cx, size.cy, nullptr,
                                  nullptr, instance, nullptr);
  if (g_host.window == nullptr) return 1;
  // The size above was computed at 96 DPI; now the window knows its monitor, give it the same client size at that DPI.
  const SIZE sized = OuterSize(g_host.window, common::kLocalPanelWindowWidth, common::kLocalPanelWindowHeight, style, 0);
  SetWindowPos(g_host.window, nullptr, 0, 0, sized.cx, sized.cy, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);

  UserDataFolder();

  if (tray_mode) {
    AddTrayIcon();
    Log("tray_started");
  } else {
    if (!ShowInitialWindowAndStartWebView()) {
      if (single_instance != nullptr) CloseHandle(single_instance);
      CoUninitialize();
      return 1;
    }
    AddTrayIcon();
  }

  MSG message;
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
  if (single_instance != nullptr) CloseHandle(single_instance);
  CoUninitialize();
  return static_cast<int>(message.wParam);
}
