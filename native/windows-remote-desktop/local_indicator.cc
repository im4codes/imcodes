// Winsock must precede windows.h (local_indicator.h includes it) to avoid the winsock.h redefinitions.
#include <winsock2.h>
#include <ws2tcpip.h>

#include "third_party/imcodes_remote_desktop/local_indicator.h"
#include "third_party/imcodes_remote_desktop/common/data_channel_constants.h"
#include "third_party/imcodes_remote_desktop/common/platform_interfaces.h"
#include "third_party/imcodes_remote_desktop/common/aidesk_product_name.h"
#include "third_party/imcodes_remote_desktop/common/local_indicator_i18n.h"
#include "third_party/imcodes_remote_desktop/common/local_indicator_visuals.h"
#include "third_party/imcodes_remote_desktop/common/local_management_open_window.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <iterator>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include <windowsx.h>
#include <shellapi.h>
#include <dwmapi.h>
#include <wtsapi32.h>

#include "third_party/imcodes_remote_desktop/brand_logo_generated.h"

namespace imcodes::rd {
namespace common = imcodes::remote_desktop::common;
namespace {

constexpr wchar_t kWindowClass[] = L"IMCodesRemoteDesktopIndicator";
constexpr wchar_t kWindowTitle[] = L"IM.codes Remote Desktop";
constexpr wchar_t kRegistryPath[] = L"Software\\IM.codes\\RemoteDesktop";
constexpr wchar_t kCollapsedValue[] = L"IndicatorCollapsed";
constexpr wchar_t kPlacementValue[] = L"IndicatorPlacement";
constexpr UINT kUpdateMessage = WM_APP + 1;
constexpr UINT kStopMessage = WM_APP + 2;
constexpr UINT kDispatchInputMessage = WM_APP + 3;
constexpr UINT kProbeInputMessage = WM_APP + 4;
constexpr UINT kReadClipboardMessage = WM_APP + 5;
constexpr UINT kMovePointerMessage = WM_APP + 6;
constexpr UINT kActivityMessage = WM_APP + 7;
constexpr UINT_PTR kAutoCollapseTimer = 1;
constexpr UINT_PTR kActivityTimer = 2;
// Logical (96-dpi) geometry. Every consumer scales it through Scaled(); the
// window used to be laid out in raw pixels while only the fonts scaled, so at
// 200% the text overflowed a window that had stayed 368x148.
constexpr int kExpandedWidth = 368;
constexpr int kExpandedHeight = 148;
constexpr int kCollapsedWidth = common::kLocalIndicatorIdleWidth;
constexpr int kCollapsedHeight = common::kLocalIndicatorCollapsedHeight;
constexpr int kCornerMargin = 14;
constexpr int kLogoLogicalSize = 20;

std::int64_t MonotonicNowMs() {
  return static_cast<std::int64_t>(GetTickCount64());
}

/**
 * Asks the node to open (or focus) the local management panel as an independent window -- the one place that decides how (native
 * window, app-mode browser, default browser, single instance). Blocking: runs on its own thread. True only when the node answered
 * 200; an older node (404/501), a node failure (502), no node, or a timeout is false and the caller opens the URL as before.
 */
bool RequestNodeOpenPanelWindow() {
  WSADATA data{};
  if (WSAStartup(MAKEWORD(2, 2), &data) != 0) return false;
  bool accepted = false;
  SOCKET sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (sock != INVALID_SOCKET) {
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_port = htons(common::kLocalManagementPort);
    if (InetPtonA(AF_INET, common::kLocalManagementHost, &address.sin_addr) == 1) {
      const DWORD answer_timeout = common::kLocalManagementOpenWindowAnswerTimeoutMs;
      setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&answer_timeout), sizeof(answer_timeout));
      setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&answer_timeout), sizeof(answer_timeout));
      if (connect(sock, reinterpret_cast<sockaddr*>(&address), sizeof(address)) == 0) {
        const std::string request = common::LocalManagementOpenWindowRequest();
        if (send(sock, request.data(), static_cast<int>(request.size()), 0) == static_cast<int>(request.size())) {
          char buffer[64];
          int received = 0;
          while (received < 12) {
            const int read = recv(sock, buffer + received, static_cast<int>(sizeof(buffer)) - received, 0);
            if (read <= 0) break;
            received += read;
          }
          accepted = common::LocalManagementOpenWindowAccepted(std::string_view(buffer, static_cast<size_t>(received)));
        }
      }
    }
    closesocket(sock);
  }
  WSACleanup();
  return accepted;
}

/** Click on the indicator: the node opens the window; only if it cannot, the browser opens the panel URL (the previous behaviour). */
void OpenLocalManagement() {
  std::thread([] {
    if (RequestNodeOpenPanelWindow()) return;
    const std::string_view url = common::kLocalManagementUrl;
    const std::wstring wide(url.begin(), url.end());
    ShellExecuteW(nullptr, L"open", wide.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
  }).detach();
}

int Scaled(UINT dpi, int logical) {
  return MulDiv(logical, dpi > 0 ? static_cast<int>(dpi) : 96, 96);
}

UINT WindowDpi(HWND window) {
  const UINT dpi = window ? GetDpiForWindow(window) : 0;
  return dpi > 0 ? dpi : 96;
}

/**
 * High contrast replaces the brand palette with the user's chosen system
 * colours. Ignoring it would leave an always-on-top window that a
 * low-vision user cannot read, and it is the one surface they cannot dismiss.
 */
bool HighContrastActive() {
  HIGHCONTRASTW info{};
  info.cbSize = sizeof(info);
  if (!SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(info), &info, 0)) {
    return false;
  }
  return (info.dwFlags & HCF_HIGHCONTRASTON) != 0;
}

struct Palette {
  COLORREF surface;
  COLORREF border;
  COLORREF title;
  COLORREF detail;
  COLORREF stop_fill;
  COLORREF stop_border;
  COLORREF stop_text;
};

Palette CurrentPalette(bool stopping, bool paused, int viewers, int controllers) {
  if (HighContrastActive()) {
    const COLORREF window = GetSysColor(COLOR_WINDOW);
    const COLORREF text = GetSysColor(COLOR_WINDOWTEXT);
    const COLORREF accent = GetSysColor(stopping ? COLOR_GRAYTEXT : COLOR_HOTLIGHT);
    return Palette{window, text, text, text, window, accent, text};
  }
  const COLORREF state = paused ? RGB(129, 139, 151)
      : controllers > 0 ? RGB(244, 80, 112)
      : viewers > 0 ? RGB(242, 169, 59) : RGB(50, 196, 255);
  return Palette{
      RGB(5, 16, 29), state, RGB(227, 247, 255), RGB(137, 177, 205),
      stopping ? RGB(52, 63, 74) : RGB(116, 29, 49),
      stopping ? RGB(88, 103, 117) : RGB(244, 80, 112),
      stopping ? RGB(165, 179, 190) : RGB(255, 236, 241)};
}

/** Nearest compiled bitmap at or above `wanted`, so we never upscale. */
const brand::LogoBitmap* SelectLogoBitmap(int wanted) {
  const brand::LogoBitmap* best = nullptr;
  for (int i = 0; i < brand::kLogoBitmapCount; ++i) {
    const brand::LogoBitmap& candidate = brand::kLogoBitmaps[i];
    if (candidate.size >= wanted && (!best || candidate.size < best->size)) {
      best = &candidate;
    }
  }
  if (best) return best;
  // Every compiled size is smaller than the monitor wants: use the largest.
  for (int i = 0; i < brand::kLogoBitmapCount; ++i) {
    if (!best || brand::kLogoBitmaps[i].size > best->size) {
      best = &brand::kLogoBitmaps[i];
    }
  }
  return best;
}

/**
 * Returns false when the logo could not be composited for any reason -- no
 * compiled bitmap, DIB allocation refused, AlphaBlend unavailable. The caller
 * then draws the text-only layout instead of leaving a hole, so a failed
 * image can never cost the user the disclosure itself.
 */
bool DrawBrandLogo(HDC dc, int x, int y, int edge) {
  const brand::LogoBitmap* bitmap = SelectLogoBitmap(edge);
  if (!bitmap || !bitmap->premultiplied_bgra || bitmap->size <= 0) return false;
  BITMAPINFO info{};
  info.bmiHeader.biSize = sizeof(info.bmiHeader);
  info.bmiHeader.biWidth = bitmap->size;
  // Negative height: the generated rows are top-down.
  info.bmiHeader.biHeight = -bitmap->size;
  info.bmiHeader.biPlanes = 1;
  info.bmiHeader.biBitCount = 32;
  info.bmiHeader.biCompression = BI_RGB;
  void* pixels = nullptr;
  const HDC memory = CreateCompatibleDC(dc);
  if (!memory) return false;
  const HBITMAP dib =
      CreateDIBSection(memory, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
  if (!dib || !pixels) {
    if (dib) DeleteObject(dib);
    DeleteDC(memory);
    return false;
  }
  memcpy(pixels, bitmap->premultiplied_bgra,
         static_cast<size_t>(bitmap->size) * bitmap->size * 4);
  const HGDIOBJ old = SelectObject(memory, dib);
  BLENDFUNCTION blend{};
  blend.BlendOp = AC_SRC_OVER;
  blend.SourceConstantAlpha = 255;
  blend.AlphaFormat = AC_SRC_ALPHA;
  const BOOL drawn = AlphaBlend(dc, x, y, edge, edge, memory, 0, 0,
                                bitmap->size, bitmap->size, blend);
  SelectObject(memory, old);
  DeleteObject(dib);
  DeleteDC(memory);
  return drawn != FALSE;
}

struct InputDispatchRequest {
  UINT count = 0;
  LPINPUT inputs = nullptr;
  int size = 0;
  UINT accepted = 0;
  DWORD error = ERROR_SUCCESS;
};

struct ClipboardReadRequest {
  DWORD previous_sequence = 0;
  std::u16string text;
  bool available = false;
};

/**
 * Whether Windows is hiding the pointer because nothing physical has moved it.
 * Distinct from an application hiding the cursor on purpose, which reports no
 * state at all and must be left alone.
 */
bool PointerSuppressed() {
  CURSORINFO cursor{};
  cursor.cbSize = sizeof(cursor);
  if (!GetCursorInfo(&cursor)) return false;
  return (cursor.flags & CURSOR_SUPPRESSED) != 0 &&
         (cursor.flags & CURSOR_SHOWING) == 0;
}

struct PointerMoveRequest {
  int x = 0;
  int y = 0;
  bool accepted = false;
  DWORD error = ERROR_SUCCESS;
};

bool ReadCollapsedPreference() {
  // Always start compact on startup/upgrade: never restore a legacy
  // persisted `IndicatorCollapsed = 0` expanded preference from older builds.
  return true;
}

void WriteCollapsedPreference(bool collapsed) {
  HKEY key = nullptr;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, kRegistryPath, 0, nullptr, 0,
                      KEY_SET_VALUE, nullptr, &key, nullptr) != ERROR_SUCCESS) {
    return;
  }
  const DWORD value = collapsed ? 1 : 0;
  RegSetValueExW(key, kCollapsedValue, 0, REG_DWORD,
                 reinterpret_cast<const BYTE*>(&value), sizeof(value));
  RegCloseKey(key);
}

std::wstring ResolvePlacementOverridePath(const std::wstring& override_path) {
  if (!override_path.empty()) return override_path;
  const DWORD needed =
      GetEnvironmentVariableW(L"IMCODES_DISCLOSURE_STATE_PATH", nullptr, 0);
  if (needed == 0 || needed > 4096) return {};
  std::wstring value(needed, L'\0');
  const DWORD written = GetEnvironmentVariableW(
      L"IMCODES_DISCLOSURE_STATE_PATH", value.data(), needed);
  if (written == 0 || written >= needed) return {};
  value.resize(written);
  return value;
}

void EnsureParentDirectoryWin32(const std::wstring& file_path) {
  const std::size_t sep = file_path.find_last_of(L"\\/");
  if (sep == std::wstring::npos || sep == 0) return;
  const std::wstring dir = file_path.substr(0, sep);
  for (std::size_t i = 0; i < dir.size(); ++i) {
    if (dir[i] != L'\\' && dir[i] != L'/') continue;
    if (i == 0 || (i == 2 && dir[1] == L':')) continue;
    CreateDirectoryW(dir.substr(0, i).c_str(), nullptr);
  }
  CreateDirectoryW(dir.c_str(), nullptr);
}

std::string WideToUtf8(const std::wstring& wide) {
  if (wide.empty()) return {};
  const int needed = WideCharToMultiByte(CP_UTF8, 0, wide.data(),
                                         static_cast<int>(wide.size()), nullptr,
                                         0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string utf8(static_cast<std::size_t>(needed), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
                      utf8.data(), needed, nullptr, nullptr);
  return utf8;
}

std::wstring Utf8ToWide(const std::string& utf8) {
  if (utf8.empty()) return {};
  const int needed = MultiByteToWideChar(CP_UTF8, 0, utf8.data(),
                                         static_cast<int>(utf8.size()), nullptr,
                                         0);
  if (needed <= 0) return {};
  std::wstring wide(static_cast<std::size_t>(needed), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()),
                      wide.data(), needed);
  return wide;
}

std::optional<std::wstring> QueryUserPreferredLanguageTag() {
  ULONG num_languages = 0;
  ULONG buffer_chars = 0;
  if (GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &num_languages, nullptr,
                                  &buffer_chars) == FALSE ||
      buffer_chars <= 1) {
    return std::nullopt;
  }
  std::wstring buffer(buffer_chars, L'\0');
  if (GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &num_languages,
                                  buffer.data(), &buffer_chars) == FALSE ||
      num_languages == 0) {
    return std::nullopt;
  }
  const std::wstring first(buffer.c_str());
  if (first.empty()) return std::nullopt;
  return first;
}

std::optional<std::wstring> LocaleTagFromLangId(LANGID lang_id) {
  wchar_t locale_name[LOCALE_NAME_MAX_LENGTH] = {};
  const int chars = LCIDToLocaleName(MAKELCID(lang_id, SORT_DEFAULT),
                                     locale_name, LOCALE_NAME_MAX_LENGTH, 0);
  if (chars <= 1) return std::nullopt;
  return std::wstring(locale_name, static_cast<std::size_t>(chars - 1));
}

class ScopedHandle {
 public:
  explicit ScopedHandle(HANDLE handle = nullptr) noexcept : handle_(handle) {}
  ~ScopedHandle() {
    if (handle_ != nullptr && handle_ != INVALID_HANDLE_VALUE) {
      CloseHandle(handle_);
    }
  }
  ScopedHandle(const ScopedHandle&) = delete;
  ScopedHandle& operator=(const ScopedHandle&) = delete;

  HANDLE get() const noexcept { return handle_; }
  HANDLE* out_ptr() noexcept { return &handle_; }
  explicit operator bool() const noexcept {
    return handle_ != nullptr && handle_ != INVALID_HANDLE_VALUE;
  }

 private:
  HANDLE handle_ = nullptr;
};

class ScopedImpersonation {
 public:
  explicit ScopedImpersonation(HANDLE user_token) noexcept {
    if (user_token != nullptr && user_token != INVALID_HANDLE_VALUE) {
      active_ = ImpersonateLoggedOnUser(user_token) != FALSE;
    }
  }
  ~ScopedImpersonation() { Revert(); }
  ScopedImpersonation(const ScopedImpersonation&) = delete;
  ScopedImpersonation& operator=(const ScopedImpersonation&) = delete;

  bool active() const noexcept { return active_; }

  void Revert() noexcept {
    if (!active_) return;
    if (RevertToSelf() == FALSE) {
      // Never continue running UI or SendInput under an un-reverted
      // interactive user token.
      TerminateProcess(GetCurrentProcess(), 17);
      std::abort();
    }
    active_ = false;
  }

 private:
  bool active_ = false;
};

bool IsCurrentProcessLocalSystem() {
  ScopedHandle token;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, token.out_ptr()) ==
          FALSE ||
      !token) {
    return false;
  }
  DWORD required = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &required);
  if (required == 0) {
    return false;
  }
  std::vector<BYTE> token_buf(required);
  if (GetTokenInformation(token.get(), TokenUser, token_buf.data(), required,
                          &required) == FALSE) {
    return false;
  }

  BYTE system_sid[SECURITY_MAX_SID_SIZE] = {};
  DWORD sid_size = sizeof(system_sid);
  if (CreateWellKnownSid(WinLocalSystemSid, nullptr, system_sid, &sid_size) ==
      FALSE) {
    return false;
  }
  const auto* user = reinterpret_cast<const TOKEN_USER*>(token_buf.data());
  return EqualSid(user->User.Sid, system_sid) != FALSE;
}

common::LocalIndicatorLocale DetectWindowsIndicatorLocale() {
  wchar_t env_lang[64] = {};
  const DWORD env_len = GetEnvironmentVariableW(
      L"IMCODES_UI_LANG", env_lang, static_cast<DWORD>(std::size(env_lang)));
  if (env_len > 0 && env_len < std::size(env_lang)) {
    return common::ParseLocalIndicatorLocale(
        WideToUtf8(std::wstring(env_lang, env_len)));
  }

  // Prefer the active interactive user token because LocalSystem services
  // read HKEY_USERS\.DEFAULT for GetUserDefaultUILanguage().
  DWORD session_id = 0;
  if (ProcessIdToSessionId(GetCurrentProcessId(), &session_id) == FALSE) {
    session_id = WTSGetActiveConsoleSessionId();
  }
  if (session_id != 0xFFFFFFFF) {
    ScopedHandle user_token;
    if (WTSQueryUserToken(session_id, user_token.out_ptr()) != FALSE &&
        user_token) {
      std::optional<std::wstring> tag;
      {
        ScopedImpersonation impersonation(user_token.get());
        if (impersonation.active()) {
          tag = QueryUserPreferredLanguageTag();
          if (!tag.has_value()) {
            tag = LocaleTagFromLangId(GetUserDefaultUILanguage());
          }
          impersonation.Revert();
        }
      }
      if (tag.has_value()) {
        return common::ParseLocalIndicatorLocale(WideToUtf8(*tag));
      }
    }
  }

  if (!IsCurrentProcessLocalSystem()) {
    if (const auto tag = QueryUserPreferredLanguageTag(); tag.has_value()) {
      return common::ParseLocalIndicatorLocale(WideToUtf8(*tag));
    }
  }
  if (const auto sys_tag = LocaleTagFromLangId(GetSystemDefaultUILanguage());
      sys_tag.has_value()) {
    return common::ParseLocalIndicatorLocale(WideToUtf8(*sys_tag));
  }
  if (const auto user_tag = LocaleTagFromLangId(GetUserDefaultUILanguage());
      user_tag.has_value()) {
    return common::ParseLocalIndicatorLocale(WideToUtf8(*user_tag));
  }
  return common::LocalIndicatorLocale::kEn;
}

const wchar_t* UiFontFamilyForLocale(common::LocalIndicatorLocale locale) {
  switch (locale) {
    case common::LocalIndicatorLocale::kZhCn:
      return L"Microsoft YaHei UI";
    case common::LocalIndicatorLocale::kZhTw:
      return L"Microsoft JhengHei UI";
    case common::LocalIndicatorLocale::kJa:
      return L"Yu Gothic UI";
    case common::LocalIndicatorLocale::kKo:
      return L"Malgun Gothic";
    case common::LocalIndicatorLocale::kEn:
    case common::LocalIndicatorLocale::kEs:
    case common::LocalIndicatorLocale::kRu:
      return L"Segoe UI";
  }
  return L"Segoe UI";
}

common::LocalIndicatorPersistedState ReadPlacementFile(
    const std::wstring& path) {
  const HANDLE handle =
      CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                  OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (handle == INVALID_HANDLE_VALUE) return {};
  std::string buffer(4096, '\0');
  DWORD bytes_read = 0;
  const BOOL ok = ReadFile(handle, buffer.data(),
                           static_cast<DWORD>(buffer.size()), &bytes_read,
                           nullptr);
  CloseHandle(handle);
  if (ok == FALSE || bytes_read == 0) return {};
  buffer.resize(bytes_read);
  common::LocalIndicatorPersistedState parsed{};
  if (!common::LocalIndicatorParseState(buffer, &parsed)) return {};
  return parsed;
}

void WritePlacementFile(const std::wstring& path, const std::string& data) {
  EnsureParentDirectoryWin32(path);
  const std::wstring tmp_path = path + L".tmp";
  const HANDLE handle = CreateFileW(
      tmp_path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
      FILE_ATTRIBUTE_NORMAL, nullptr);
  if (handle == INVALID_HANDLE_VALUE) return;
  DWORD written = 0;
  const BOOL ok =
      WriteFile(handle, data.data(), static_cast<DWORD>(data.size()), &written,
                nullptr);
  const bool complete =
      (ok != FALSE) && (written == static_cast<DWORD>(data.size()));
  if (complete) {
    FlushFileBuffers(handle);
  }
  CloseHandle(handle);
  if (!complete) {
    DeleteFileW(tmp_path.c_str());
    return;
  }
  if (MoveFileExW(tmp_path.c_str(), path.c_str(),
                  MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) == FALSE) {
    DeleteFileW(tmp_path.c_str());
  }
}

RECT TuckRect(const RECT& client, UINT dpi) {
  return RECT{client.right - Scaled(dpi, 80), Scaled(dpi, 8),
              client.right - Scaled(dpi, 46), Scaled(dpi, 40)};
}

RECT CollapseRect(const RECT& client, UINT dpi) {
  return RECT{client.right - Scaled(dpi, 42), Scaled(dpi, 8),
              client.right - Scaled(dpi, 8), Scaled(dpi, 40)};
}

RECT StopRect(const RECT& client, UINT dpi) {
  return RECT{Scaled(dpi, 16), client.bottom - Scaled(dpi, 50),
              client.right - Scaled(dpi, 16), client.bottom - Scaled(dpi, 14)};
}

void DrawChevronLiteral(HDC dc, common::LocalIndicatorEdge edge, RECT& rect,
                        bool collapse_direction) {
  const auto visual_edge = edge;
  if (!collapse_direction) {
    switch (visual_edge) {
      case common::LocalIndicatorEdge::kRight:
        DrawTextW(dc, L"<", -1, &rect,
                  DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
        break;
      case common::LocalIndicatorEdge::kLeft:
        DrawTextW(dc, L">", -1, &rect,
                  DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
        break;
      case common::LocalIndicatorEdge::kTop:
        DrawTextW(dc, L"v", -1, &rect,
                  DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
        break;
      case common::LocalIndicatorEdge::kBottom:
        DrawTextW(dc, L"^", -1, &rect,
                  DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
        break;
    }
    return;
  }
  switch (visual_edge) {
    case common::LocalIndicatorEdge::kRight:
      DrawTextW(dc, L">", -1, &rect,
                DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
      break;
    case common::LocalIndicatorEdge::kLeft:
      DrawTextW(dc, L"<", -1, &rect,
                DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
      break;
    case common::LocalIndicatorEdge::kTop:
      DrawTextW(dc, L"^", -1, &rect,
                DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
      break;
    case common::LocalIndicatorEdge::kBottom:
      DrawTextW(dc, L"v", -1, &rect,
                DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
      break;
  }
}

bool Contains(const RECT& rect, int x, int y) {
  const POINT point{x, y};
  return PtInRect(&rect, point) != FALSE;
}

POINT EventScreenPoint(HWND window, LPARAM lparam) {
  RECT win_rect{};
  GetWindowRect(window, &win_rect);
  return POINT{win_rect.left + GET_X_LPARAM(lparam),
               win_rect.top + GET_Y_LPARAM(lparam)};
}

common::LocalIndicatorRect RectFromWorkArea(const RECT& rc) {
  return common::LocalIndicatorRect{rc.left, rc.top, rc.right - rc.left,
                                    rc.bottom - rc.top};
}

HMONITOR ActiveMonitor() {
  if (const HWND foreground = GetForegroundWindow()) {
    if (const HMONITOR monitor =
            MonitorFromWindow(foreground, MONITOR_DEFAULTTONULL)) {
      return monitor;
    }
  }
  POINT cursor{};
  if (GetCursorPos(&cursor))
    return MonitorFromPoint(cursor, MONITOR_DEFAULTTOPRIMARY);
  return MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
}

HMONITOR MonitorForAnchor(const common::LocalIndicatorAnchorState& anchor) {
  if (!anchor.has_custom_position) {
    return ActiveMonitor();
  }
  const common::LocalIndicatorPoint center =
      common::LocalIndicatorAnchorCenter(anchor);
  const POINT pt{static_cast<LONG>(center.x), static_cast<LONG>(center.y)};
  if (const HMONITOR monitor = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST)) {
    return monitor;
  }
  return ActiveMonitor();
}

HFONT CreateUiFont(HWND window, int points, int weight,
                   common::LocalIndicatorLocale locale) {
  const UINT dpi = GetDpiForWindow(window);
  const int height = -MulDiv(points, dpi > 0 ? static_cast<int>(dpi) : 96, 72);
  return CreateFontW(height, 0, 0, 0, weight, FALSE, FALSE, FALSE,
                     DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                     CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_DONTCARE,
                     UiFontFamilyForLocale(locale));
}

void DrawRoundedFill(HDC dc, const RECT& rect, int radius, COLORREF fill,
                     COLORREF border) {
  const HBRUSH brush = CreateSolidBrush(fill);
  const HPEN pen = CreatePen(PS_SOLID, 1, border);
  const HGDIOBJ old_brush = SelectObject(dc, brush);
  const HGDIOBJ old_pen = SelectObject(dc, pen);
  RoundRect(dc, rect.left, rect.top, rect.right, rect.bottom, radius, radius);
  SelectObject(dc, old_brush);
  SelectObject(dc, old_pen);
  DeleteObject(brush);
  DeleteObject(pen);
}

void FillSolidRect(HDC dc, const RECT& rect, COLORREF color) {
  const HBRUSH brush = CreateSolidBrush(color);
  FillRect(dc, &rect, brush);
  DeleteObject(brush);
}

void DrawTinyRobot(HDC dc, int x, int y, UINT dpi, int frame, bool active,
                   const Palette& palette) {
  static constexpr int kAntennaDy[4] = {0, -2, -1, 0};
  static constexpr int kEyeDx[4] = {0, 1, 0, -1};
  static constexpr int kRightArmDy[4] = {0, -2, -4, -2};
  static constexpr int kLeftArmDy[4] = {0, -1, 0, -2};
  const int f = active ? (frame & 3) : 0;
  const int ant_dy = active ? Scaled(dpi, kAntennaDy[f]) : 0;
  const int eye_dx = active ? Scaled(dpi, kEyeDx[f]) : 0;
  const int rarm_dy = active ? Scaled(dpi, kRightArmDy[f]) : 0;
  const int larm_dy = active ? Scaled(dpi, kLeftArmDy[f]) : 0;

  const COLORREF accent =
      (active && (f % 2 == 1)) ? palette.title : palette.border;
  // Antenna stem + bulb.
  const int cx = x + Scaled(dpi, 11);
  const int stem_w = std::max(1, Scaled(dpi, 2));
  FillSolidRect(dc, RECT{cx - stem_w / 2, y + Scaled(dpi, 3) + ant_dy,
                         cx + (stem_w + 1) / 2, y + Scaled(dpi, 6)},
                palette.border);
  const int orb_r = std::max(2, Scaled(dpi, 2));
  const HBRUSH orb_brush = CreateSolidBrush(accent);
  const HPEN orb_pen = CreatePen(PS_SOLID, 1, accent);
  const HGDIOBJ old_b = SelectObject(dc, orb_brush);
  const HGDIOBJ old_p = SelectObject(dc, orb_pen);
  Ellipse(dc, cx - orb_r, y + Scaled(dpi, 1) + ant_dy, cx + orb_r + 1,
          y + Scaled(dpi, 1) + ant_dy + orb_r * 2 + 1);
  SelectObject(dc, old_b);
  SelectObject(dc, old_p);
  DeleteObject(orb_brush);
  DeleteObject(orb_pen);

  // Articulated left/right robot arms beside the head.
  const int arm_w = std::max(2, Scaled(dpi, 2));
  const int arm_h = std::max(3, Scaled(dpi, 5));
  FillSolidRect(dc,
                RECT{x + Scaled(dpi, 1), y + Scaled(dpi, 10) + larm_dy,
                     x + Scaled(dpi, 1) + arm_w,
                     y + Scaled(dpi, 10) + larm_dy + arm_h},
                palette.border);
  FillSolidRect(dc,
                RECT{x + Scaled(dpi, 19), y + Scaled(dpi, 10) + rarm_dy,
                     x + Scaled(dpi, 19) + arm_w,
                     y + Scaled(dpi, 10) + rarm_dy + arm_h},
                accent);

  // Rounded robot head.
  const RECT head{x + Scaled(dpi, 4), y + Scaled(dpi, 6), x + Scaled(dpi, 18),
                  y + Scaled(dpi, 18)};
  DrawRoundedFill(dc, head, Scaled(dpi, 5), palette.surface, palette.border);

  // Visor eyes (blink briefly on frame 2 while active).
  const int eye_w = std::max(2, Scaled(dpi, 2));
  const int eye_h = (active && f == 2) ? std::max(1, Scaled(dpi, 1))
                                       : std::max(2, Scaled(dpi, 3));
  const int eye_y = y + Scaled(dpi, 10) + (active && f == 2 ? Scaled(dpi, 1) : 0);
  FillSolidRect(dc,
                RECT{x + Scaled(dpi, 7) + eye_dx, eye_y,
                     x + Scaled(dpi, 7) + eye_dx + eye_w, eye_y + eye_h},
                accent);
  FillSolidRect(dc,
                RECT{x + Scaled(dpi, 13) + eye_dx, eye_y,
                     x + Scaled(dpi, 13) + eye_dx + eye_w, eye_y + eye_h},
                accent);

  // Tiny status chin bar.
  FillSolidRect(dc,
                RECT{x + Scaled(dpi, 8), y + Scaled(dpi, 15),
                     x + Scaled(dpi, 14), y + Scaled(dpi, 16)},
                palette.border);
}

}  // namespace

LocalIndicator::LocalIndicator() = default;
LocalIndicator::~LocalIndicator() { Stop(); }

bool LocalIndicator::Start(StopAll stop_all,
                           EnvironmentChanged environment_changed) {
  if (thread_.joinable()) return start_ok_;
  stop_all_ = std::move(stop_all);
  environment_changed_ = std::move(environment_changed);
  stopping_ = false;
  confirming_stop_ = false;
  stop_requested_ = false;
  {
    std::lock_guard lock(start_mutex_);
    start_complete_ = false;
    start_ok_ = false;
  }
  thread_ = std::thread(&LocalIndicator::ThreadMain, this);
  std::unique_lock lock(start_mutex_);
  start_cv_.wait(lock, [this] { return start_complete_; });
  return start_ok_;
}

void LocalIndicator::Update(int viewers, int controllers) {
  viewers_ = std::max(0, viewers);
  controllers_ = std::max(0, controllers);
  const HWND window = window_.load();
  // Visibility is a privacy boundary: the signaling thread must not return
  // (and start DXGI capture) until the interactive indicator applied state.
  if (window) SendMessageW(window, kUpdateMessage, 0, 0);
}

void LocalIndicator::UpdateAccessPaused(bool paused) {
  access_paused_ = paused;
  const HWND window = window_.load();
  if (window) PostMessageW(window, kUpdateMessage, 0, 0);
}

UINT LocalIndicator::DispatchInput(UINT count, LPINPUT inputs, int size) {
  const HWND window = window_.load();
  if (!window || !inputs || count == 0 || size != sizeof(INPUT)) return 0;
  InputDispatchRequest request{count, inputs, size};
  SendMessageW(window, kDispatchInputMessage, 0,
               reinterpret_cast<LPARAM>(&request));
  SetLastError(request.error);
  return request.accepted;
}

bool LocalIndicator::MovePointer(int x, int y) {
  const HWND window = window_.load();
  if (!window) return false;
  PointerMoveRequest request{x, y};
  SendMessageW(window, kMovePointerMessage, 0,
               reinterpret_cast<LPARAM>(&request));
  SetLastError(request.error);
  return request.accepted;
}

void LocalIndicator::NotifyInputActivity() {
  const HWND window = window_.load();
  if (window) PostMessageW(window, kActivityMessage, 0, 0);
}

bool LocalIndicator::InputAvailable() {
  const HWND window = window_.load();
  return window && SendMessageW(window, kProbeInputMessage, 0, 0) == TRUE;
}

DWORD LocalIndicator::ClipboardSequence() const {
  return GetClipboardSequenceNumber();
}

std::optional<std::u16string> LocalIndicator::ReadClipboardText(
    DWORD previous_sequence) {
  const HWND window = window_.load();
  if (!window) return std::nullopt;
  ClipboardReadRequest request;
  request.previous_sequence = previous_sequence;
  SendMessageW(window, kReadClipboardMessage, 0,
               reinterpret_cast<LPARAM>(&request));
  return request.available
             ? std::optional<std::u16string>(std::move(request.text))
             : std::nullopt;
}

void LocalIndicator::Stop() {
  if (!thread_.joinable()) return;
  stopping_ = true;
  const HWND window = window_.load();
  if (window) PostMessageW(window, kStopMessage, 0, 0);
  thread_.join();
  window_ = nullptr;
  std::lock_guard lock(bound_desktop_mutex_);
  bound_desktop_.clear();
}

LRESULT CALLBACK LocalIndicator::WindowProc(HWND window, UINT message,
                                             WPARAM wparam, LPARAM lparam) {
  LocalIndicator* self = reinterpret_cast<LocalIndicator*>(
      GetWindowLongPtrW(window, GWLP_USERDATA));
  if (message == WM_NCCREATE) {
    const auto* create = reinterpret_cast<CREATESTRUCTW*>(lparam);
    self = static_cast<LocalIndicator*>(create->lpCreateParams);
    SetWindowLongPtrW(window, GWLP_USERDATA,
                      reinterpret_cast<LONG_PTR>(self));
  }
  return self ? self->HandleMessage(window, message, wparam, lparam)
              : DefWindowProcW(window, message, wparam, lparam);
}

LRESULT LocalIndicator::HandleMessage(HWND window, UINT message,
                                       WPARAM wparam, LPARAM lparam) {
  switch (message) {
    case WM_PAINT:
      PaintWindow(window);
      return 0;
    case WM_ERASEBKGND:
      return 1;
    case WM_LBUTTONDOWN: {
      const POINT screen_pt = EventScreenPoint(window, lparam);
      RECT win_rect{};
      GetWindowRect(window, &win_rect);
      gesture_.BeginLeft(screen_pt.x, screen_pt.y, win_rect.left, win_rect.top);
      SetCapture(window);
      return 0;
    }
    case WM_MOUSEMOVE: {
      if (!gesture_.left_down) break;
      const POINT screen_pt = EventScreenPoint(window, lparam);
      if (!gesture_.MoveLeft(screen_pt.x, screen_pt.y)) {
        return 0;
      }
      UpdateDragPosition(window, screen_pt.x, screen_pt.y);
      return 0;
    }
    case WM_CAPTURECHANGED: {
      if (reinterpret_cast<HWND>(lparam) == window) return 0;
      const bool was_dragging = gesture_.Cancel();
      if (was_dragging) {
        if (tucked_) {
          AnchorToCorner(window);
        }
        PersistPlacement();
      }
      return 0;
    }
    case WM_LBUTTONUP: {
      const POINT screen_pt = EventScreenPoint(window, lparam);
      const auto outcome = gesture_.EndLeft(screen_pt.x, screen_pt.y);
      if (GetCapture() == window) {
        ReleaseCapture();
      }
      if (outcome ==
          common::LocalIndicatorGestureTracker::LeftReleaseOutcome::kIgnore) {
        return 0;
      }
      if (outcome ==
          common::LocalIndicatorGestureTracker::LeftReleaseOutcome::kDrag) {
        UpdateDragPosition(window, screen_pt.x, screen_pt.y);
        if (tucked_) {
          AnchorToCorner(window);
        }
        PersistPlacement();
        return 0;
      }
      if (tucked_) {
        SetTucked(false);
        return 0;
      }
      if (collapsed_) {
        SetCollapsed(false, false);
        if (viewers_.load() > 0) {
          SetTimer(window, kAutoCollapseTimer,
                   common::kLocalIndicatorAutoCollapseDelayMs, nullptr);
        }
        return 0;
      }
      RECT client{};
      GetClientRect(window, &client);
      const int x = GET_X_LPARAM(lparam);
      const int y = GET_Y_LPARAM(lparam);
      const UINT click_dpi = WindowDpi(window);
      if (Contains(TuckRect(client, click_dpi), x, y)) {
        SetTucked(true);
      } else if (Contains(CollapseRect(client, click_dpi), x, y)) {
        SetCollapsed(true, true);
      } else if (Contains(StopRect(client, click_dpi), x, y)) {
        RequestStopAll();
      } else {
        OpenLocalManagement();
      }
      return 0;
    }
    case WM_RBUTTONDOWN: {
      const POINT screen_pt = EventScreenPoint(window, lparam);
      gesture_.BeginRight(screen_pt.x, screen_pt.y);
      return 0;
    }
    case WM_RBUTTONUP: {
      const POINT screen_pt = EventScreenPoint(window, lparam);
      if (gesture_.EndRightAsClick(screen_pt.x, screen_pt.y) &&
          collapsed_ && !tucked_) {
        SetTucked(true);
      }
      return 0;
    }
    case WM_TIMER:
      if (wparam == kAutoCollapseTimer) {
        KillTimer(window, kAutoCollapseTimer);
        if (!collapsed_ && !tucked_ && viewers_.load() > 0 &&
            !confirming_stop_.load()) {
          SetCollapsed(true, false);
        }
        return 0;
      }
      if (wparam == kActivityTimer) {
        const std::int64_t now = MonotonicNowMs();
        if (!activity_state_.IsActive(now)) {
          KillTimer(window, kActivityTimer);
          activity_timer_running_ = false;
          if (collapsed_ && !tucked_ &&
              DesiredCollapsedWidth() != presented_collapsed_width_) {
            AnchorToCorner(window);
          }
        }
        InvalidateRect(window, nullptr, FALSE);
        return 0;
      }
      break;
    case WM_SETCURSOR: {
      POINT cursor{};
      GetCursorPos(&cursor);
      ScreenToClient(window, &cursor);
      RECT client{};
      GetClientRect(window, &client);
      const UINT hover_dpi = WindowDpi(window);
      if (tucked_ || collapsed_ ||
          Contains(TuckRect(client, hover_dpi), cursor.x, cursor.y) ||
          Contains(CollapseRect(client, hover_dpi), cursor.x, cursor.y) ||
          Contains(StopRect(client, hover_dpi), cursor.x, cursor.y)) {
        SetCursor(LoadCursorW(nullptr, IDC_HAND));
        return TRUE;
      }
      break;
    }
    case WM_CLOSE:
      RequestStopAll();
      return 0;
    case WM_DISPLAYCHANGE:
      AnchorToCorner(window);
      if (environment_changed_)
        environment_changed_(kEnvironmentDisplayChanged);
      return 0;
    case WM_DWMCOMPOSITIONCHANGED:
      // A DWM restart invalidates more than the output rectangle: active DXGI
      // duplication and encoder state may remain alive but never progress.
      // Force the bounded media reinitialization path instead of treating the
      // compositor restart as an ordinary topology refresh.
      AnchorToCorner(window);
      if (environment_changed_)
        environment_changed_(kEnvironmentCompositionChanged);
      return 0;
    case WM_SETTINGCHANGE:
      locale_.store(DetectWindowsIndicatorLocale());
      InvalidateRect(window, nullptr, FALSE);
      AnchorToCorner(window);
      return 0;
    case WM_DPICHANGED:
      AnchorToCorner(window);
      return 0;
    case WM_POWERBROADCAST:
      if (environment_changed_) {
        if (wparam == PBT_APMSUSPEND)
          environment_changed_(kEnvironmentSuspend);
        else if (wparam == PBT_APMRESUMEAUTOMATIC ||
                 wparam == PBT_APMRESUMESUSPEND ||
                 wparam == PBT_APMRESUMECRITICAL)
          environment_changed_(kEnvironmentResume);
      }
      return TRUE;
    case WM_WTSSESSION_CHANGE:
      if (wparam == WTS_SESSION_UNLOCK || wparam == WTS_SESSION_LOGON ||
          wparam == WTS_CONSOLE_CONNECT) {
        locale_.store(DetectWindowsIndicatorLocale());
        InvalidateRect(window, nullptr, FALSE);
      }
      if (environment_changed_) {
        if (wparam == WTS_SESSION_LOCK) {
          // Locking moves the desktops; it does not end the session. Reporting
          // it as unavailable is what used to make signing in look like a
          // dropped remote-desktop connection.
          environment_changed_(kEnvironmentSessionLocked);
        } else if (wparam == WTS_SESSION_UNLOCK) {
          environment_changed_(kEnvironmentSessionUnlocked);
        } else if (wparam == WTS_SESSION_LOGOFF ||
                   wparam == WTS_CONSOLE_DISCONNECT ||
                   wparam == WTS_REMOTE_DISCONNECT) {
          // "Unavailable" describes the user session, not this LocalSystem
          // worker or its peer. The runtime keeps the peer and waits for the
          // Winlogon desktop to become readable.
          environment_changed_(kEnvironmentSessionUnavailable);
        } else if (wparam == WTS_SESSION_LOGON ||
                   wparam == WTS_CONSOLE_CONNECT ||
                   wparam == WTS_REMOTE_CONNECT) {
          // Logon/connect is the other half of the same in-place desktop
          // transition; it must not request a fresh media process.
          environment_changed_(kEnvironmentSessionAvailable);
        }
      }
      return 0;
    case kUpdateMessage: {
      const int viewers = viewers_.load();
      const int controllers = controllers_.load();
      if (viewers == 0) {
        KillTimer(window, kAutoCollapseTimer);
        if (presented_viewers_ > 0 || presented_controllers_ > 0) {
          SetCollapsed(true, false);
        }
      }
      presented_viewers_ = viewers;
      presented_controllers_ = controllers;
      RefreshWindow();
      return 0;
    }
    case kActivityMessage:
      NotifyInputActivityOnUiThread(window);
      return 0;
    case kDispatchInputMessage: {
      auto* request = reinterpret_cast<InputDispatchRequest*>(lparam);
      if (!request || !request->inputs || request->count == 0 ||
          request->size != sizeof(INPUT)) {
        return 0;
      }
      SetLastError(ERROR_SUCCESS);
      request->accepted =
          SendInput(request->count, request->inputs, request->size);
      request->error = GetLastError();
      if (request->accepted > 0) {
        NotifyInputActivityOnUiThread(window);
      }
      return request->accepted;
    }
    case kProbeInputMessage: {
      POINT cursor{};
      return GetCursorPos(&cursor) && SetCursorPos(cursor.x, cursor.y);
    }
    case kMovePointerMessage: {
      auto* request = reinterpret_cast<PointerMoveRequest*>(lparam);
      if (!request) return FALSE;
      SetLastError(ERROR_SUCCESS);
      request->accepted = SetCursorPos(request->x, request->y) == TRUE;
      request->error = GetLastError();
      // A machine with no physical mouse keeps its pointer suppressed, and
      // SetCursorPos moves a suppressed pointer without ever revealing it — the
      // viewer sees a desktop where the cursor simply is not there. Measured on
      // such a node: a zero-delta mouse move clears the suppression and leaves
      // the position exactly where it was put, so the remote pointer stays
      // pixel-exact and visible.
      if (request->accepted && PointerSuppressed()) {
        INPUT reveal{};
        reveal.type = INPUT_MOUSE;
        reveal.mi.dwFlags = MOUSEEVENTF_MOVE;
        SendInput(1, &reveal, sizeof(INPUT));
      }
      if (request->accepted) {
        NotifyInputActivityOnUiThread(window);
      }
      return request->accepted ? TRUE : FALSE;
    }
    case kReadClipboardMessage: {
      auto* request = reinterpret_cast<ClipboardReadRequest*>(lparam);
      if (!request || GetClipboardSequenceNumber() == 0 ||
          GetClipboardSequenceNumber() == request->previous_sequence ||
          !OpenClipboard(window)) {
        return 0;
      }
      const HANDLE data = GetClipboardData(CF_UNICODETEXT);
      const SIZE_T allocation_bytes = data ? GlobalSize(data) : 0;
      const auto* value = data
          ? static_cast<const wchar_t*>(GlobalLock(data))
          : nullptr;
      constexpr size_t kMaximumClipboardCodeUnits = kMaxClipboardTextBytes;
      size_t length = 0;
      if (value && allocation_bytes >= sizeof(wchar_t)) {
        const size_t allocation_units = allocation_bytes / sizeof(wchar_t);
        const size_t scan_limit = std::min(
            allocation_units, kMaximumClipboardCodeUnits + 1);
        while (length < scan_limit && value[length] != L'\0') ++length;
        if (length > 0 && length <= kMaximumClipboardCodeUnits &&
            length < allocation_units) {
          request->text.assign(
              reinterpret_cast<const char16_t*>(value), length);
          request->available = true;
        }
      }
      if (value) GlobalUnlock(data);
      CloseClipboard();
      return request->available ? TRUE : FALSE;
    }
    case kStopMessage:
      DestroyWindow(window);
      return 0;
    case WM_DESTROY:
      if (wts_registered_) WTSUnRegisterSessionNotification(window);
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(window, message, wparam, lparam);
}

std::wstring LocalIndicator::BoundDesktop() const {
  std::lock_guard lock(bound_desktop_mutex_);
  return bound_desktop_;
}

void LocalIndicator::ThreadMain() {
  // Bind before creating the window: a thread that already owns windows cannot
  // change desktops, so the desktop this indicator serves is fixed here. The
  // worker restarts the indicator to move it, which is how one process follows
  // Windows across the sign-in/user desktop boundary.
  {
    std::wstring bound;
    HDESK input = OpenInputDesktop(0, FALSE, GENERIC_ALL);
    if (input && SetThreadDesktop(input)) {
      wchar_t name[64] = {};
      DWORD needed = 0;
      if (GetUserObjectInformationW(input, UOI_NAME, name, sizeof(name),
                                    &needed)) {
        bound = name;
      }
    } else if (input) {
      CloseDesktop(input);
      input = nullptr;
    }
    if (bound.empty()) {
      wchar_t name[64] = {};
      DWORD needed = 0;
      if (GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()),
                                    UOI_NAME, name, sizeof(name), &needed)) {
        bound = name;
      }
    }
    std::lock_guard lock(bound_desktop_mutex_);
    bound_desktop_ = bound;
  }
  const HINSTANCE instance = GetModuleHandleW(nullptr);
  WNDCLASSW window_class{};
  window_class.style = CS_HREDRAW | CS_VREDRAW;
  window_class.lpfnWndProc = &LocalIndicator::WindowProc;
  window_class.hInstance = instance;
  window_class.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  window_class.lpszClassName = kWindowClass;
  RegisterClassW(&window_class);

  collapsed_ = ReadCollapsedPreference();
  std::wstring override_path;
  {
    std::lock_guard lock(placement_mutex_);
    override_path = placement_path_override_;
  }
  const common::LocalIndicatorPersistedState persisted =
      LoadPlacementState(override_path);
  tucked_ = persisted.tucked;
  if (persisted.has_custom_position) {
    anchor_.has_custom_position = true;
    anchor_.edge = persisted.edge;
    anchor_.anchor_x = persisted.anchor_x;
    anchor_.anchor_y = persisted.anchor_y;
    anchor_.anchor_width = std::max(1, persisted.anchor_width);
    anchor_.anchor_height = std::max(1, persisted.anchor_height);
  } else {
    anchor_ = common::LocalIndicatorAnchorState{};
    anchor_.edge = persisted.edge;
  }
  locale_.store(DetectWindowsIndicatorLocale());
  // Creation size is logical only; the window does not exist yet so its DPI is
  // unknown. AnchorToCorner() re-sizes with the real monitor DPI right after.
  const int width = collapsed_ ? kCollapsedWidth : kExpandedWidth;
  const int height = collapsed_ ? kCollapsedHeight : kExpandedHeight;
  const HWND window = CreateWindowExW(
      WS_EX_TOPMOST | WS_EX_TOOLWINDOW, kWindowClass, kWindowTitle,
      WS_POPUP, 0, 0, width, height, nullptr, nullptr, instance, this);
  window_ = window;
  if (window) {
    // Session notifications improve response time, but their registration can
    // transiently fail during logon. The bounded desktop poll remains active,
    // so do not kill the media worker (the old source of 56ms worker_failed).
    wts_registered_ =
        WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION) != FALSE;
    AnchorToCorner(window);
    RefreshWindow();
  }
  {
    std::lock_guard lock(start_mutex_);
    start_ok_ = window != nullptr;
    start_complete_ = true;
  }
  start_cv_.notify_all();
  if (!start_ok_) return;

  MSG message{};
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
  window_ = nullptr;
}

void LocalIndicator::RefreshWindow() {
  const HWND window = window_.load();
  if (!window) return;
  if (viewers_.load() == 0) {
    confirming_stop_ = false;
    stop_requested_ = false;
  }
  // Idle is still a real product state. The controlled-node process is
  // running and can accept a connection, so hiding its only local affordance
  // made remote access undiscoverable. Collapse remains available, but at
  // least its clickable corner is always on-screen.
  AnchorToCorner(window);
  InvalidateRect(window, nullptr, FALSE);
  ShowWindow(window, SW_SHOWNOACTIVATE);
  SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0,
               SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
}

int LocalIndicator::DesiredCollapsedWidth() const {
  const std::uint32_t viewers =
      static_cast<std::uint32_t>(std::max(0, viewers_.load()));
  const std::uint32_t controllers =
      static_cast<std::uint32_t>(std::max(0, controllers_.load()));
  const bool activity_active = activity_state_.IsActive(MonotonicNowMs());
  return common::LocalIndicatorCollapsedWidth(viewers, controllers,
                                              activity_active);
}

void LocalIndicator::NotifyInputActivityOnUiThread(HWND window) {
  activity_state_.RecordEvent(MonotonicNowMs());
  if (!window) return;
  if (collapsed_ && !tucked_ &&
      DesiredCollapsedWidth() != presented_collapsed_width_) {
    AnchorToCorner(window);
  }
  if (!activity_timer_running_) {
    activity_timer_running_ = true;
    SetTimer(window, kActivityTimer, common::kLocalIndicatorActivityTickMs,
             nullptr);
    InvalidateRect(window, nullptr, FALSE);
  }
}

void LocalIndicator::UpdateDragPosition(HWND window, int screen_x,
                                        int screen_y) {
  if (!window) return;
  RECT win_rect{};
  GetWindowRect(window, &win_rect);
  const int cur_w =
      std::max(1, static_cast<int>(win_rect.right - win_rect.left));
  const int cur_h =
      std::max(1, static_cast<int>(win_rect.bottom - win_rect.top));
  const int raw_x = gesture_.origin_x + (screen_x - gesture_.press_x);
  const int raw_y = gesture_.origin_y + (screen_y - gesture_.press_y);
  MONITORINFO info{};
  info.cbSize = sizeof(info);
  const HMONITOR monitor =
      MonitorFromPoint(POINT{screen_x, screen_y}, MONITOR_DEFAULTTONEAREST);
  if (!GetMonitorInfoW(monitor, &info)) return;
  const auto prev_edge = anchor_.edge;
  common::LocalIndicatorRecordDragAnchor(
      anchor_, RectFromWorkArea(info.rcWork),
      common::LocalIndicatorRect{raw_x, raw_y, cur_w, cur_h});
  SetWindowPos(window, HWND_TOPMOST, anchor_.anchor_x, anchor_.anchor_y, 0, 0,
               SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER);
  if (anchor_.edge != prev_edge) {
    InvalidateRect(window, nullptr, FALSE);
  }
}

void LocalIndicator::SetPlacementPathForTest(std::wstring path) {
  std::lock_guard lock(placement_mutex_);
  placement_path_override_ = std::move(path);
}

common::LocalIndicatorPersistedState LocalIndicator::LoadPlacementState(
    const std::wstring& override_path) {
  const std::wstring resolved_path = ResolvePlacementOverridePath(override_path);
  if (!resolved_path.empty()) {
    return ReadPlacementFile(resolved_path);
  }
  DWORD type = 0;
  DWORD bytes = 0;
  if (RegGetValueW(HKEY_CURRENT_USER, kRegistryPath, kPlacementValue,
                   RRF_RT_REG_SZ, &type, nullptr, &bytes) != ERROR_SUCCESS ||
      bytes == 0 || bytes > 8192) {
    return {};
  }
  std::wstring wide(bytes / sizeof(wchar_t), L'\0');
  if (RegGetValueW(HKEY_CURRENT_USER, kRegistryPath, kPlacementValue,
                   RRF_RT_REG_SZ, &type, wide.data(), &bytes) != ERROR_SUCCESS) {
    return {};
  }
  while (!wide.empty() && wide.back() == L'\0') {
    wide.pop_back();
  }
  common::LocalIndicatorPersistedState parsed{};
  if (!common::LocalIndicatorParseState(WideToUtf8(wide), &parsed)) {
    return {};
  }
  return parsed;
}

void LocalIndicator::SavePlacementState(
    const common::LocalIndicatorPersistedState& state,
    const std::wstring& override_path) {
  const std::string serialized = common::LocalIndicatorSerializeState(state);
  const std::wstring resolved_path = ResolvePlacementOverridePath(override_path);
  if (!resolved_path.empty()) {
    WritePlacementFile(resolved_path, serialized);
    return;
  }
  const std::wstring wide = Utf8ToWide(serialized);
  if (wide.empty()) return;
  HKEY key = nullptr;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, kRegistryPath, 0, nullptr, 0,
                      KEY_SET_VALUE, nullptr, &key, nullptr) != ERROR_SUCCESS) {
    return;
  }
  RegSetValueExW(key, kPlacementValue, 0, REG_SZ,
                 reinterpret_cast<const BYTE*>(wide.c_str()),
                 static_cast<DWORD>((wide.size() + 1) * sizeof(wchar_t)));
  RegCloseKey(key);
}

void LocalIndicator::PersistPlacement() {
  std::wstring override_path;
  {
    std::lock_guard lock(placement_mutex_);
    override_path = placement_path_override_;
  }
  SavePlacementState(
      common::LocalIndicatorPersistedStateFromAnchor(anchor_, tucked_),
      override_path);
}

void LocalIndicator::AnchorToCorner(HWND window) {
  if (!window) return;
  MONITORINFO info{};
  info.cbSize = sizeof(info);
  if (!GetMonitorInfoW(MonitorForAnchor(anchor_), &info)) return;
  const common::LocalIndicatorRect work = RectFromWorkArea(info.rcWork);
  if (anchor_.has_custom_position) {
    const common::LocalIndicatorRect clamped_anchor =
        common::LocalIndicatorClampOrigin(work, anchor_.anchor_width,
                                          anchor_.anchor_height,
                                          anchor_.anchor_x, anchor_.anchor_y);
    anchor_.anchor_x = clamped_anchor.x;
    anchor_.anchor_y = clamped_anchor.y;
    anchor_.anchor_width = clamped_anchor.width;
    anchor_.anchor_height = clamped_anchor.height;
  }
  const UINT dpi = WindowDpi(window);
  const auto mode = common::LocalIndicatorResolveDisplayMode(collapsed_, tucked_);
  int width = 0;
  int height = 0;
  if (mode == common::LocalIndicatorDisplayMode::kTucked) {
    const auto tucked_size = common::LocalIndicatorTuckedSize(anchor_.edge);
    width = Scaled(dpi, tucked_size.width);
    height = Scaled(dpi, tucked_size.height);
  } else if (mode == common::LocalIndicatorDisplayMode::kCompact) {
    const int collapsed_width = DesiredCollapsedWidth();
    width = Scaled(dpi, collapsed_width);
    height = Scaled(dpi, kCollapsedHeight);
    presented_collapsed_width_ = collapsed_width;
  } else {
    width = Scaled(dpi, kExpandedWidth);
    height = Scaled(dpi, kExpandedHeight);
  }
  const int margin = Scaled(dpi, kCornerMargin);
  const common::LocalIndicatorRect target = common::LocalIndicatorAnchorGeometry(
      work, width, height, mode, margin, anchor_);
  SetWindowPos(window, HWND_TOPMOST, target.x, target.y, target.width,
               target.height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
  const int radius = Scaled(dpi, tucked_ ? 5 : (collapsed_ ? 12 : 18));
  SetWindowRgn(window,
               CreateRoundRectRgn(0, 0, target.width + 1, target.height + 1,
                                  radius, radius),
               TRUE);
}

void LocalIndicator::SetCollapsed(bool collapsed, bool persist) {
  if (collapsed_ == collapsed && (!collapsed || !tucked_)) return;
  const bool was_tucked = tucked_;
  collapsed_ = collapsed;
  if (!collapsed) tucked_ = false;
  if (persist) WriteCollapsedPreference(collapsed);
  if (was_tucked && !tucked_) PersistPlacement();
  const HWND window = window_.load();
  if (!window) return;
  AnchorToCorner(window);
  InvalidateRect(window, nullptr, FALSE);
}

void LocalIndicator::SetTucked(bool tucked) {
  if (tucked_ == tucked) return;
  tucked_ = tucked;
  if (tucked) {
    collapsed_ = true;
    confirming_stop_ = false;
  }
  PersistPlacement();
  const HWND window = window_.load();
  if (!window) return;
  if (tucked) {
    KillTimer(window, kAutoCollapseTimer);
  }
  AnchorToCorner(window);
  InvalidateRect(window, nullptr, FALSE);
}

void LocalIndicator::PaintWindow(HWND window) {
  PAINTSTRUCT paint{};
  const HDC dc = BeginPaint(window, &paint);
  RECT client{};
  GetClientRect(window, &client);
  const UINT dpi = WindowDpi(window);
  const bool stopping = stop_requested_.load();
  const Palette palette = CurrentPalette(
      stopping, access_paused_.load(), viewers_.load(), controllers_.load());
  SetBkMode(dc, TRANSPARENT);
  DrawRoundedFill(dc, client, Scaled(dpi, tucked_ ? 5 : (collapsed_ ? 12 : 18)),
                  palette.surface, palette.border);

  if (tucked_) {
    const HFONT tab_font =
        CreateUiFont(window, 8, FW_BOLD, common::LocalIndicatorLocale::kEn);
    const HGDIOBJ old_font = SelectObject(dc, tab_font);
    SetTextColor(dc, palette.border);
    RECT chevron_rect = client;
    DrawChevronLiteral(dc, anchor_.edge, chevron_rect, false);
    SelectObject(dc, old_font);
    DeleteObject(tab_font);
    EndPaint(window, &paint);
    return;
  }

  if (collapsed_) {
    const HFONT arrow_font =
        CreateUiFont(window, 13, FW_BOLD, common::LocalIndicatorLocale::kEn);
    const HGDIOBJ old_font = SelectObject(dc, arrow_font);
    SetTextColor(dc, palette.border);
    RECT arrow{Scaled(dpi, 3), Scaled(dpi, 5), Scaled(dpi, 19),
               Scaled(dpi, 33)};
    static_assert(common::LocalIndicatorExpandChevron(
        common::LocalIndicatorEdge::kRight) == '<');
    DrawChevronLiteral(dc, anchor_.edge, arrow, false);
    const std::int64_t now_ms = MonotonicNowMs();
    const bool activity_active = activity_state_.IsActive(now_ms);
    const int frame = activity_state_.Frame(now_ms);
    const std::string badge = common::LocalIndicatorBadgeText(
        static_cast<std::uint32_t>(std::max(0, viewers_.load())));
    const bool show_active_pill =
        viewers_.load() > 0 || controllers_.load() > 0 || activity_active;
    if (show_active_pill) {
      DrawTinyRobot(dc, Scaled(dpi, 20), Scaled(dpi, 8), dpi, frame,
                    activity_active, palette);
      if (!badge.empty()) {
        RECT bubble{Scaled(dpi, 46), Scaled(dpi, 7), Scaled(dpi, 70),
                    Scaled(dpi, 31)};
        DrawRoundedFill(dc, bubble, Scaled(dpi, 12), palette.border,
                        palette.border);
        SetTextColor(dc, palette.surface);
        const std::wstring value(badge.begin(), badge.end());
        DrawTextW(dc, value.c_str(), -1, &bubble,
                  DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
      } else {
        const HBRUSH mark = CreateSolidBrush(palette.border);
        const HGDIOBJ old_mark = SelectObject(dc, mark);
        Ellipse(dc, Scaled(dpi, 54), Scaled(dpi, 15), Scaled(dpi, 62),
                Scaled(dpi, 23));
        SelectObject(dc, old_mark);
        DeleteObject(mark);
      }
    } else if (!DrawBrandLogo(dc, Scaled(dpi, 28), Scaled(dpi, 10),
                              Scaled(dpi, 18))) {
      const HBRUSH mark = CreateSolidBrush(palette.border);
      const HGDIOBJ old_mark = SelectObject(dc, mark);
      Ellipse(dc, Scaled(dpi, 33), Scaled(dpi, 15), Scaled(dpi, 41),
              Scaled(dpi, 23));
      SelectObject(dc, old_mark);
      DeleteObject(mark);
    }
    SelectObject(dc, old_font);
    DeleteObject(arrow_font);
    EndPaint(window, &paint);
    return;
  }

  const int logo_edge = Scaled(dpi, kLogoLogicalSize);
  const int logo_x = Scaled(dpi, 16);
  const int logo_y = Scaled(dpi, 12);
  const bool logo_drawn = DrawBrandLogo(dc, logo_x, logo_y, logo_edge);
  if (!logo_drawn) {
    // Image failure must not shift the text: the live dot occupies the same
    // box the logo would have.
    const HBRUSH live = CreateSolidBrush(palette.border);
    const HGDIOBJ old_live = SelectObject(dc, live);
    Ellipse(dc, logo_x + logo_edge / 4, logo_y + logo_edge / 4,
            logo_x + logo_edge * 3 / 4, logo_y + logo_edge * 3 / 4);
    SelectObject(dc, old_live);
    DeleteObject(live);
  }

  const common::LocalIndicatorLocale locale = locale_.load();
  const HFONT title_font = CreateUiFont(window, 11, FW_SEMIBOLD, locale);
  const HFONT detail_font = CreateUiFont(window, 9, FW_NORMAL, locale);
  const HFONT button_font = CreateUiFont(window, 9, FW_SEMIBOLD, locale);
  const HGDIOBJ old_font = SelectObject(dc, title_font);
  SetTextColor(dc, palette.title);
  // The product name is spelled out next to the mark so the disclosure is
  // attributable even when the logo cannot render or the user cannot see it.
  const std::wstring heading =
      Utf8ToWide(common::FormatLocalIndicatorHeading(locale));
  RECT title{logo_x + logo_edge + Scaled(dpi, 10), Scaled(dpi, 9),
             client.right - Scaled(dpi, 88), Scaled(dpi, 39)};
  DrawTextW(dc, heading.c_str(), -1, &title,
            DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);

  SelectObject(dc, detail_font);
  SetTextColor(dc, palette.detail);
  // Counts only. See the isolation note on LocalIndicator::Update().
  const std::uint32_t viewer_count =
      static_cast<std::uint32_t>(std::max(0, viewers_.load()));
  const std::uint32_t controller_count =
      static_cast<std::uint32_t>(std::max(0, controllers_.load()));
  const std::wstring detail = Utf8ToWide(common::FormatLocalIndicatorDetail(
      locale, access_paused_.load(), viewer_count, controller_count));
  RECT detail_rect{Scaled(dpi, 18), Scaled(dpi, 42),
                   client.right - Scaled(dpi, 18), Scaled(dpi, 75)};
  DrawTextW(dc, detail.c_str(), -1, &detail_rect,
            DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);

  const RECT tuck = TuckRect(client, dpi);
  DrawRoundedFill(dc, tuck, Scaled(dpi, 10),
                  HighContrastActive() ? palette.surface : RGB(10, 35, 55),
                  HighContrastActive() ? palette.title : RGB(43, 111, 149));
  SetTextColor(dc, HighContrastActive() ? palette.title : RGB(119, 213, 255));
  RECT tuck_text = tuck;
  DrawTextW(dc, L"—", -1, &tuck_text,
            DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);

  const RECT collapse = CollapseRect(client, dpi);
  DrawRoundedFill(dc, collapse, Scaled(dpi, 10),
                  HighContrastActive() ? palette.surface : RGB(10, 35, 55),
                  HighContrastActive() ? palette.title : RGB(43, 111, 149));
  SetTextColor(dc, HighContrastActive() ? palette.title : RGB(119, 213, 255));
  RECT fold_text = collapse;
  DrawChevronLiteral(dc, anchor_.edge, fold_text, true);

  const RECT stop = StopRect(client, dpi);
  DrawRoundedFill(dc, stop, Scaled(dpi, 12), palette.stop_fill,
                  palette.stop_border);
  SelectObject(dc, button_font);
  SetTextColor(dc, palette.stop_text);
  RECT stop_text = stop;
  const std::wstring stop_label = Utf8ToWide(common::FormatLocalIndicatorStopLabel(
      locale, stopping, confirming_stop_.load()));
  DrawTextW(dc, stop_label.c_str(), -1, &stop_text,
            DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_END_ELLIPSIS |
                DT_NOPREFIX);

  SelectObject(dc, old_font);
  DeleteObject(title_font);
  DeleteObject(detail_font);
  DeleteObject(button_font);
  EndPaint(window, &paint);
}

void LocalIndicator::RequestStopAll() {
  if (stopping_ || stop_requested_) return;
  const HWND window = window_.load();
  if (!confirming_stop_.exchange(true)) {
    if (window) InvalidateRect(window, nullptr, FALSE);
    return;
  }
  confirming_stop_ = false;
  stop_requested_ = true;
  if (window) InvalidateRect(window, nullptr, FALSE);
  if (stop_all_) stop_all_();
}

}  // namespace imcodes::rd
