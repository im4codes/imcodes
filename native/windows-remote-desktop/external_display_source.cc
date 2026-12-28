#include "third_party/imcodes_remote_desktop/external_display_source.h"

#include <objbase.h>
#include <shlobj.h>
#include <wtsapi32.h>

#include <algorithm>
#include <cmath>
#include <initializer_list>
#include <limits>
#include <set>
#include <utility>

#include "third_party/imcodes_remote_desktop/json_protocol.h"

namespace imcodes::rd {
namespace {

constexpr uint32_t kInvalidSessionId = 0xFFFFFFFFu;

struct ScopedWinHandle {
  HANDLE handle = nullptr;
  explicit ScopedWinHandle(HANDLE h = nullptr) noexcept : handle(h) {}
  ~ScopedWinHandle() {
    if (handle && handle != INVALID_HANDLE_VALUE) {
      CloseHandle(handle);
    }
  }
  ScopedWinHandle(const ScopedWinHandle&) = delete;
  ScopedWinHandle& operator=(const ScopedWinHandle&) = delete;
  bool valid() const noexcept {
    return handle != nullptr && handle != INVALID_HANDLE_VALUE;
  }
};

bool IsInteractiveSessionId(uint32_t session_id) noexcept {
  return session_id != 0 && session_id != kInvalidSessionId;
}

std::wstring WidenAscii(std::string_view value) {
  std::wstring out;
  out.reserve(value.size());
  for (char ch : value) {
    out.push_back(static_cast<wchar_t>(static_cast<unsigned char>(ch)));
  }
  return out;
}

std::wstring ReadEnvVar(const wchar_t* name, bool* found) {
  *found = false;
  if (!name || !*name) return {};
  SetLastError(ERROR_SUCCESS);
  const DWORD required = GetEnvironmentVariableW(name, nullptr, 0);
  if (required == 0) {
    const DWORD err = GetLastError();
    if (err == ERROR_ENVVAR_NOT_FOUND) return {};
    *found = true;
    return {};
  }
  *found = true;
  std::wstring value(required, L'\0');
  const DWORD written = GetEnvironmentVariableW(name, value.data(), required);
  if (written == 0 || written >= required) return {};
  value.resize(written);
  return value;
}

bool AllowedKeysOnly(const Json::Value& root,
                     std::initializer_list<const char*> required,
                     std::initializer_list<const char*> optional) {
  if (!root.isObject()) return false;
  std::set<std::string> allowed;
  for (const char* key : required) {
    if (!root.isMember(key)) return false;
    allowed.insert(key);
  }
  for (const char* key : optional) {
    if (root.isMember(key)) allowed.insert(key);
  }
  const auto names = root.getMemberNames();
  return names.size() == allowed.size() &&
         std::all_of(names.begin(), names.end(), [&](const std::string& key) {
           return allowed.contains(key);
         });
}

bool IsFiniteUnitCoord(double value) noexcept {
  return std::isfinite(value) && value >= 0.0 && value <= 1.0;
}

struct TokenUserBuffer {
  static constexpr size_t kCapacity = sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE;
  alignas(TOKEN_USER) uint8_t bytes[kCapacity]{};
  const TOKEN_USER* get() const noexcept {
    return reinterpret_cast<const TOKEN_USER*>(bytes);
  }
};

bool QueryTokenUserSidBuffer(HANDLE token, TokenUserBuffer* out) noexcept {
  if (!token || !out) return false;
  DWORD needed = 0;
  if (GetTokenInformation(token, TokenUser, out->bytes,
                          static_cast<DWORD>(TokenUserBuffer::kCapacity),
                          &needed) == FALSE) {
    return false;
  }
  return needed >= sizeof(TOKEN_USER) && out->get()->User.Sid != nullptr;
}

std::optional<std::wstring> QuerySessionUserLocalAppData(uint32_t session_id) {
  if (!IsInteractiveSessionId(session_id)) return std::nullopt;
  HANDLE raw_user_token = nullptr;
  if (WTSQueryUserToken(static_cast<ULONG>(session_id), &raw_user_token) ==
          FALSE ||
      !raw_user_token) {
    return std::nullopt;
  }
  ScopedWinHandle user_token(raw_user_token);
  PWSTR known_path = nullptr;
  const HRESULT hr = SHGetKnownFolderPath(FOLDERID_LocalAppData, 0,
                                          user_token.handle, &known_path);
  std::optional<std::wstring> result;
  if (SUCCEEDED(hr) && known_path != nullptr && *known_path != L'\0') {
    result = std::wstring(known_path);
  }
  if (known_path != nullptr) {
    CoTaskMemFree(known_path);
  }
  return result;
}

bool IsCurrentProcessLocalSystem(uint32_t* out_session_id) {
  DWORD session_id = 0;
  if (ProcessIdToSessionId(GetCurrentProcessId(), &session_id) == FALSE) {
    return false;
  }
  if (out_session_id) *out_session_id = static_cast<uint32_t>(session_id);
  HANDLE raw_token = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token) == FALSE ||
      !raw_token) {
    return false;
  }
  ScopedWinHandle self_token(raw_token);
  TokenUserBuffer self_buf;
  if (!QueryTokenUserSidBuffer(self_token.handle, &self_buf)) return false;
  return IsWellKnownSid(self_buf.get()->User.Sid, WinLocalSystemSid) != FALSE;
}

std::string ReadBoundedDescriptorFile(const std::wstring& path) {
  HANDLE file = CreateFileW(
      path.c_str(), GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
      OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_ATTRIBUTE_NORMAL,
      nullptr);
  if (file == INVALID_HANDLE_VALUE) return {};

  std::string content;
  BY_HANDLE_FILE_INFORMATION info{};
  if (GetFileInformationByHandle(file, &info) &&
      (info.dwFileAttributes &
       (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) == 0 &&
      info.nFileSizeHigh == 0 && info.nFileSizeLow > 0 &&
      info.nFileSizeLow <= kMaxExternalDisplayDescriptorBytes) {
    content.resize(info.nFileSizeLow + 1);
    DWORD total_read = 0;
    bool ok = true;
    while (total_read < content.size()) {
      DWORD chunk_read = 0;
      const DWORD to_read =
          static_cast<DWORD>(content.size() - static_cast<size_t>(total_read));
      if (!ReadFile(file, content.data() + total_read, to_read, &chunk_read,
                    nullptr)) {
        ok = false;
        break;
      }
      if (chunk_read == 0) break;
      total_read += chunk_read;
    }
    if (ok && total_read > 0 &&
        total_read <= kMaxExternalDisplayDescriptorBytes) {
      content.resize(total_read);
    } else {
      content.clear();
    }
  }

  CloseHandle(file);
  return content;
}

bool HasValidTargetAndCoords(const ExternalDisplayTarget& target,
                             std::optional<double> x,
                             std::optional<double> y) noexcept {
  if (!IsValidExternalDisplaySourceId(target.source_id)) return false;
  if (x.has_value() != y.has_value()) return false;
  if (x.has_value() && (!IsFiniteUnitCoord(*x) || !IsFiniteUnitCoord(*y))) {
    return false;
  }
  return true;
}

size_t Utf8CharLength(unsigned char lead) noexcept {
  if ((lead & 0x80u) == 0) return 1;
  if ((lead & 0xE0u) == 0xC0u) return 2;
  if ((lead & 0xF0u) == 0xE0u) return 3;
  if ((lead & 0xF8u) == 0xF0u) return 4;
  return 0;
}

bool IsValidUtf8Continuation(std::string_view input,
                             size_t pos,
                             size_t len) noexcept {
  if (pos + len > input.size()) return false;
  for (size_t i = 1; i < len; ++i) {
    if ((static_cast<unsigned char>(input[pos + i]) & 0xC0u) != 0x80u) {
      return false;
    }
  }
  return true;
}

}  // namespace

bool IsValidExternalDisplaySourceId(std::string_view source_id) noexcept {
  if (source_id.size() < kMinExternalDisplaySourceIdLen ||
      source_id.size() > kMaxExternalDisplaySourceIdLen) {
    return false;
  }
  for (char ch : source_id) {
    const bool valid = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ||
                       ch == '_' || ch == '-';
    if (!valid) return false;
  }
  return true;
}

std::string SanitizeExternalDisplayLabel(std::string_view raw) {
  std::string cleaned;
  cleaned.reserve(std::min(raw.size(), kMaxExternalDisplayLabelBytes));
  size_t i = 0;
  while (i < raw.size() && cleaned.size() < kMaxExternalDisplayLabelBytes) {
    const unsigned char lead = static_cast<unsigned char>(raw[i]);
    if (lead < 0x20u || lead == 0x7Fu) {
      if (lead == '\t' || lead == '\r' || lead == '\n') {
        if (!cleaned.empty() && cleaned.back() != ' ') cleaned.push_back(' ');
      }
      ++i;
      continue;
    }
    if (lead == ' ' && cleaned.empty()) {
      ++i;
      continue;
    }
    const size_t char_len = Utf8CharLength(lead);
    if (char_len == 0 || !IsValidUtf8Continuation(raw, i, char_len)) {
      ++i;
      continue;
    }
    if (cleaned.size() + char_len > kMaxExternalDisplayLabelBytes) break;
    cleaned.append(raw.data() + i, char_len);
    i += char_len;
  }
  while (!cleaned.empty() && cleaned.back() == ' ') cleaned.pop_back();
  return cleaned;
}

std::string DeriveExternalDisplayId(std::string_view source_id) {
  if (!IsValidExternalDisplaySourceId(source_id)) return {};
  return std::string(kExternalDisplayIdPrefix) + std::string(source_id);
}

std::wstring DeriveExternalDisplayPipeName(std::string_view source_id) {
  if (!IsValidExternalDisplaySourceId(source_id)) return {};
  return std::wstring(kExternalDisplayPipePrefix) + WidenAscii(source_id);
}

std::wstring DeriveExternalDisplayTextureName(std::string_view source_id) {
  if (!IsValidExternalDisplaySourceId(source_id)) return {};
  return std::wstring(kExternalDisplayTexturePrefix) + WidenAscii(source_id);
}

std::wstring DeriveExternalDisplayEventName(std::string_view source_id) {
  if (!IsValidExternalDisplaySourceId(source_id)) return {};
  return std::wstring(kExternalDisplayEventPrefix) + WidenAscii(source_id);
}

std::optional<ExternalDisplayDescriptor> ParseExternalDisplayDescriptor(
    const std::string& json_bytes) {
  if (json_bytes.empty() ||
      json_bytes.size() > kMaxExternalDisplayDescriptorBytes) {
    return std::nullopt;
  }
  Json::Value root;
  if (!ParseJson(json_bytes, &root)) return std::nullopt;
  if (!AllowedKeysOnly(root, {"sourceId", "label", "width", "height", "pid"},
                       {"version", "dpiScale", "useKeyedMutex"})) {
    return std::nullopt;
  }
  if (root.isMember("version")) {
    if (!root["version"].isInt() || root["version"].asInt() != 1) {
      return std::nullopt;
    }
  }
  if (!root["sourceId"].isString() || !root["label"].isString() ||
      !root["width"].isInt() || !root["height"].isInt() ||
      !root["pid"].isIntegral()) {
    return std::nullopt;
  }
  const std::string source_id = root["sourceId"].asString();
  if (!IsValidExternalDisplaySourceId(source_id)) return std::nullopt;

  const std::string label = SanitizeExternalDisplayLabel(root["label"].asString());
  if (label.empty()) return std::nullopt;

  const int width = root["width"].asInt();
  const int height = root["height"].asInt();
  if (width < kExternalDisplayMinWidth || width > kExternalDisplayMaxWidth ||
      height < kExternalDisplayMinHeight ||
      height > kExternalDisplayMaxHeight) {
    return std::nullopt;
  }

  const Json::Int64 raw_pid = root["pid"].asInt64();
  if (raw_pid <= 0 ||
      raw_pid > static_cast<Json::Int64>(std::numeric_limits<uint32_t>::max())) {
    return std::nullopt;
  }

  double dpi_scale = 1.0;
  if (root.isMember("dpiScale")) {
    if (!root["dpiScale"].isNumeric()) return std::nullopt;
    dpi_scale = root["dpiScale"].asDouble();
    if (!std::isfinite(dpi_scale) || dpi_scale < kExternalDisplayMinDpiScale ||
        dpi_scale > kExternalDisplayMaxDpiScale) {
      return std::nullopt;
    }
  }

  bool use_keyed_mutex = true;
  if (root.isMember("useKeyedMutex")) {
    if (!root["useKeyedMutex"].isBool()) return std::nullopt;
    use_keyed_mutex = root["useKeyedMutex"].asBool();
  }

  ExternalDisplayDescriptor descriptor;
  descriptor.source_id = source_id;
  descriptor.display_id = DeriveExternalDisplayId(source_id);
  descriptor.label = label;
  descriptor.width = width;
  descriptor.height = height;
  descriptor.dpi_scale = dpi_scale;
  descriptor.pid = static_cast<uint32_t>(raw_pid);
  descriptor.pipe_name = DeriveExternalDisplayPipeName(source_id);
  descriptor.shared_texture_name = DeriveExternalDisplayTextureName(source_id);
  descriptor.frame_event_name = DeriveExternalDisplayEventName(source_id);
  descriptor.use_keyed_mutex = use_keyed_mutex;
  return descriptor;
}

bool IsAuthorizedExternalDisplayOwner(
    bool self_is_local_system,
    uint32_t self_session_id,
    uint32_t target_session_id,
    bool self_sid_matches_target,
    bool session_user_sid_matches_target) noexcept {
  if (target_session_id != self_session_id) return false;
  if (self_sid_matches_target) return true;
  return self_is_local_system && IsInteractiveSessionId(self_session_id) &&
         session_user_sid_matches_target;
}

std::wstring ResolveExternalDisplaysDirectory(
    std::optional<std::wstring_view> env_override,
    std::optional<std::wstring_view> session_user_local_app_data,
    std::optional<std::wstring_view> process_local_app_data) {
  if (env_override.has_value()) {
    return std::wstring(*env_override);
  }
  std::wstring_view base;
  if (session_user_local_app_data.has_value() &&
      !session_user_local_app_data->empty()) {
    base = *session_user_local_app_data;
  } else if (process_local_app_data.has_value() &&
             !process_local_app_data->empty()) {
    base = *process_local_app_data;
  } else {
    return {};
  }
  std::wstring resolved(base);
  if (resolved.back() != L'\\' && resolved.back() != L'/') {
    resolved.push_back(L'\\');
  }
  resolved.append(L"imcodes\\external-displays");
  return resolved;
}

bool VerifySameUserProcessAlive(uint32_t pid) noexcept {
  if (pid == 0) return false;
  ScopedWinHandle target(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                                     static_cast<DWORD>(pid)));
  if (!target.valid()) return false;

  DWORD exit_code = 0;
  if (GetExitCodeProcess(target.handle, &exit_code) == FALSE ||
      exit_code != STILL_ACTIVE) {
    return false;
  }

  DWORD self_session_id = 0;
  DWORD target_session_id = 0;
  if (ProcessIdToSessionId(GetCurrentProcessId(), &self_session_id) == FALSE ||
      ProcessIdToSessionId(static_cast<DWORD>(pid), &target_session_id) ==
          FALSE) {
    return false;
  }
  if (target_session_id != self_session_id) return false;

  HANDLE raw_self_token = nullptr;
  HANDLE raw_target_token = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_self_token) ==
          FALSE ||
      !raw_self_token) {
    return false;
  }
  ScopedWinHandle self_token(raw_self_token);
  if (OpenProcessToken(target.handle, TOKEN_QUERY, &raw_target_token) ==
          FALSE ||
      !raw_target_token) {
    return false;
  }
  ScopedWinHandle target_token(raw_target_token);

  TokenUserBuffer self_buf;
  TokenUserBuffer target_buf;
  if (!QueryTokenUserSidBuffer(self_token.handle, &self_buf) ||
      !QueryTokenUserSidBuffer(target_token.handle, &target_buf)) {
    return false;
  }

  const bool self_sid_matches =
      EqualSid(self_buf.get()->User.Sid, target_buf.get()->User.Sid) != FALSE;
  const bool self_is_local_system =
      IsWellKnownSid(self_buf.get()->User.Sid, WinLocalSystemSid) != FALSE;
  bool session_user_sid_matches = false;
  if (!self_sid_matches && self_is_local_system &&
      IsInteractiveSessionId(static_cast<uint32_t>(self_session_id))) {
    HANDLE raw_session_token = nullptr;
    if (WTSQueryUserToken(static_cast<ULONG>(self_session_id),
                          &raw_session_token) != FALSE &&
        raw_session_token) {
      ScopedWinHandle session_user_token(raw_session_token);
      TokenUserBuffer session_buf;
      if (QueryTokenUserSidBuffer(session_user_token.handle, &session_buf)) {
        session_user_sid_matches =
            EqualSid(session_buf.get()->User.Sid, target_buf.get()->User.Sid) !=
            FALSE;
      }
    }
  }

  return IsAuthorizedExternalDisplayOwner(
      self_is_local_system, static_cast<uint32_t>(self_session_id),
      static_cast<uint32_t>(target_session_id), self_sid_matches,
      session_user_sid_matches);
}

bool VerifyNamedPipeServerSameUser(
    HANDLE pipe,
    uint32_t expected_pid,
    const ExternalDisplayPidVerifier& pid_verifier,
    uint32_t* out_server_pid) {
  if (pipe == INVALID_HANDLE_VALUE || pipe == nullptr) return false;
  ULONG server_pid_ul = 0;
  if (GetNamedPipeServerProcessId(pipe, &server_pid_ul) == FALSE ||
      server_pid_ul == 0) {
    return false;
  }
  const uint32_t server_pid = static_cast<uint32_t>(server_pid_ul);
  if (out_server_pid) *out_server_pid = server_pid;
  if (expected_pid != 0 && server_pid != expected_pid) return false;
  return pid_verifier ? pid_verifier(server_pid)
                      : VerifySameUserProcessAlive(server_pid);
}

std::wstring DefaultExternalDisplaysDirectory() {
  bool env_set = false;
  std::wstring override_dir =
      ReadEnvVar(kExternalDisplayEnvDirOverride, &env_set);
  if (env_set) {
    return ResolveExternalDisplaysDirectory(override_dir, std::nullopt,
                                            std::nullopt);
  }

  std::optional<std::wstring> session_user_local_app_data;
  uint32_t self_session_id = 0;
  if (IsCurrentProcessLocalSystem(&self_session_id) &&
      IsInteractiveSessionId(self_session_id)) {
    session_user_local_app_data = QuerySessionUserLocalAppData(self_session_id);
  }

  bool local_set = false;
  std::wstring process_local_app_data = ReadEnvVar(L"LOCALAPPDATA", &local_set);
  return ResolveExternalDisplaysDirectory(
      std::nullopt,
      session_user_local_app_data
          ? std::optional<std::wstring_view>(*session_user_local_app_data)
          : std::nullopt,
      local_set ? std::optional<std::wstring_view>(process_local_app_data)
                : std::nullopt);
}

std::vector<ExternalDisplayDescriptor> DiscoverExternalDisplays(
    const std::wstring& directory,
    ExternalDisplayPidVerifier pid_verifier) {
  if (directory.empty()) return {};
  const DWORD dir_attrs = GetFileAttributesW(directory.c_str());
  if (dir_attrs == INVALID_FILE_ATTRIBUTES ||
      (dir_attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      (dir_attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    return {};
  }
  std::wstring pattern = directory;
  if (pattern.back() != L'\\' && pattern.back() != L'/') {
    pattern.push_back(L'\\');
  }
  const std::wstring base_dir = pattern;
  pattern.append(L"*.json");

  WIN32_FIND_DATAW find_data{};
  HANDLE find = FindFirstFileW(pattern.c_str(), &find_data);
  if (find == INVALID_HANDLE_VALUE) return {};

  std::vector<std::wstring> filenames;
  do {
    if ((find_data.dwFileAttributes &
         (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) {
      continue;
    }
    if (find_data.nFileSizeHigh != 0 || find_data.nFileSizeLow == 0 ||
        find_data.nFileSizeLow > kMaxExternalDisplayDescriptorBytes) {
      continue;
    }
    filenames.emplace_back(find_data.cFileName);
  } while (FindNextFileW(find, &find_data) != FALSE);
  FindClose(find);

  std::sort(filenames.begin(), filenames.end());

  std::vector<ExternalDisplayDescriptor> results;
  std::set<std::string> seen_ids;
  for (const std::wstring& filename : filenames) {
    const std::string json_bytes = ReadBoundedDescriptorFile(base_dir + filename);
    if (json_bytes.empty()) continue;
    std::optional<ExternalDisplayDescriptor> desc =
        ParseExternalDisplayDescriptor(json_bytes);
    if (!desc.has_value()) continue;
    if (seen_ids.contains(desc->source_id)) continue;
    const bool pid_ok = pid_verifier ? pid_verifier(desc->pid)
                                     : VerifySameUserProcessAlive(desc->pid);
    if (!pid_ok) continue;
    seen_ids.insert(desc->source_id);
    results.push_back(std::move(*desc));
  }

  std::sort(results.begin(), results.end(),
            [](const ExternalDisplayDescriptor& left,
               const ExternalDisplayDescriptor& right) {
              return left.source_id < right.source_id;
            });
  if (results.size() > kMaxExternalDisplays) {
    results.resize(kMaxExternalDisplays);
  }
  return results;
}

std::string FormatExternalPointerMoveJson(double x, double y) {
  Json::Value root(Json::objectValue);
  root["type"] = "pointer_move";
  root["x"] = x;
  root["y"] = y;
  return WriteJson(root) + "\n";
}

std::string FormatExternalButtonJson(std::string_view button,
                                     bool pressed,
                                     std::optional<double> x,
                                     std::optional<double> y) {
  Json::Value root(Json::objectValue);
  root["type"] = "button";
  root["button"] = std::string(button);
  root["pressed"] = pressed;
  if (x.has_value() && y.has_value()) {
    root["x"] = *x;
    root["y"] = *y;
  }
  return WriteJson(root) + "\n";
}

std::string FormatExternalWheelJson(double delta_x,
                                    double delta_y,
                                    std::optional<double> x,
                                    std::optional<double> y) {
  Json::Value root(Json::objectValue);
  root["type"] = "wheel";
  root["deltaX"] = delta_x;
  root["deltaY"] = delta_y;
  if (x.has_value() && y.has_value()) {
    root["x"] = *x;
    root["y"] = *y;
  }
  return WriteJson(root) + "\n";
}

std::string FormatExternalKeyJson(std::string_view code,
                                  bool pressed,
                                  bool repeat) {
  Json::Value root(Json::objectValue);
  root["type"] = "key";
  root["code"] = std::string(code);
  root["pressed"] = pressed;
  root["repeat"] = repeat;
  return WriteJson(root) + "\n";
}

std::string FormatExternalTextJson(std::string_view text) {
  Json::Value root(Json::objectValue);
  root["type"] = "text";
  root["text"] = std::string(text);
  return WriteJson(root) + "\n";
}

std::string FormatExternalReleaseAllJson() {
  Json::Value root(Json::objectValue);
  root["type"] = "release_all";
  return WriteJson(root) + "\n";
}

ExternalDisplayInputClient::ExternalDisplayInputClient(
    ExternalDisplayPidVerifier pid_verifier,
    DWORD io_timeout_ms)
    : pid_verifier_(std::move(pid_verifier)),
      io_timeout_ms_(std::clamp<DWORD>(io_timeout_ms, 1,
                                       kExternalDisplayPipeTimeoutMs)) {}

ExternalDisplayInputClient::~ExternalDisplayInputClient() {
  Disconnect();
}

bool ExternalDisplayInputClient::SendPointerMove(
    const ExternalDisplayTarget& target,
    double x,
    double y) {
  if (!HasValidTargetAndCoords(target, x, y)) return false;
  return SendLine(target, FormatExternalPointerMoveJson(x, y));
}

bool ExternalDisplayInputClient::SendButton(
    const ExternalDisplayTarget& target,
    std::string_view button,
    bool pressed,
    std::optional<double> x,
    std::optional<double> y) {
  if (!HasValidTargetAndCoords(target, x, y) || button.empty() ||
      button.size() > kMaxExternalDisplayButtonBytes) {
    return false;
  }
  return SendLine(target, FormatExternalButtonJson(button, pressed, x, y));
}

bool ExternalDisplayInputClient::SendWheel(
    const ExternalDisplayTarget& target,
    double delta_x,
    double delta_y,
    std::optional<double> x,
    std::optional<double> y) {
  if (!HasValidTargetAndCoords(target, x, y) || !std::isfinite(delta_x) ||
      !std::isfinite(delta_y)) {
    return false;
  }
  return SendLine(target, FormatExternalWheelJson(delta_x, delta_y, x, y));
}

bool ExternalDisplayInputClient::SendKey(const ExternalDisplayTarget& target,
                                         std::string_view code,
                                         bool pressed,
                                         bool repeat) {
  if (!IsValidExternalDisplaySourceId(target.source_id) || code.empty() ||
      code.size() > kMaxExternalDisplayKeyCodeBytes) {
    return false;
  }
  return SendLine(target, FormatExternalKeyJson(code, pressed, repeat));
}

bool ExternalDisplayInputClient::SendText(const ExternalDisplayTarget& target,
                                          std::string_view text) {
  if (!IsValidExternalDisplaySourceId(target.source_id) || text.empty() ||
      text.size() > kMaxExternalDisplayTextBytes) {
    return false;
  }
  return SendLine(target, FormatExternalTextJson(text));
}

bool ExternalDisplayInputClient::SendReleaseAll(
    const ExternalDisplayTarget& target) {
  if (!IsValidExternalDisplaySourceId(target.source_id)) return false;
  return SendLine(target, FormatExternalReleaseAllJson());
}

void ExternalDisplayInputClient::Disconnect() {
  std::lock_guard<std::mutex> lock(mutex_);
  CloseLocked();
}

bool ExternalDisplayInputClient::SendLine(const ExternalDisplayTarget& target,
                                          const std::string& line) {
  if (line.empty()) return false;
  std::lock_guard<std::mutex> lock(mutex_);
  if (!EnsureConnectedLocked(target)) return false;

  OVERLAPPED overlapped{};
  overlapped.hEvent = write_event_;
  ResetEvent(write_event_);

  const DWORD byte_count = static_cast<DWORD>(line.size());
  DWORD written = 0;
  const BOOL started =
      WriteFile(pipe_, line.data(), byte_count, nullptr, &overlapped);
  bool ok = false;
  if (started != FALSE) {
    ok = GetOverlappedResult(pipe_, &overlapped, &written, FALSE) != FALSE &&
         written == byte_count;
  } else if (GetLastError() == ERROR_IO_PENDING) {
    const DWORD wait_result =
        WaitForSingleObject(write_event_, io_timeout_ms_);
    if (wait_result == WAIT_OBJECT_0) {
      ok = GetOverlappedResult(pipe_, &overlapped, &written, FALSE) != FALSE &&
           written == byte_count;
    } else {
      CancelIoEx(pipe_, &overlapped);
      DWORD cancelled_bytes = 0;
      GetOverlappedResult(pipe_, &overlapped, &cancelled_bytes, TRUE);
      ok = false;
    }
  }

  if (!ok) CloseLocked();
  return ok;
}

bool ExternalDisplayInputClient::EnsureConnectedLocked(
    const ExternalDisplayTarget& target) {
  if (pipe_ != INVALID_HANDLE_VALUE && pipe_ != nullptr &&
      connected_source_id_ == target.source_id &&
      connected_pid_ == target.expected_pid) {
    return true;
  }
  CloseLocked();

  const std::wstring pipe_name = DeriveExternalDisplayPipeName(target.source_id);
  if (pipe_name.empty()) return false;

  const DWORD flags = FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED |
                      SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION;
  HANDLE pipe = CreateFileW(pipe_name.c_str(), GENERIC_WRITE, 0, nullptr,
                            OPEN_EXISTING, flags, nullptr);
  if (pipe == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY) {
    if (WaitNamedPipeW(pipe_name.c_str(), io_timeout_ms_) != FALSE) {
      pipe = CreateFileW(pipe_name.c_str(), GENERIC_WRITE, 0, nullptr,
                         OPEN_EXISTING, flags, nullptr);
    }
  }
  if (pipe == INVALID_HANDLE_VALUE) return false;

  uint32_t server_pid = 0;
  if (!VerifyNamedPipeServerSameUser(pipe, target.expected_pid, pid_verifier_,
                                     &server_pid)) {
    CloseHandle(pipe);
    return false;
  }

  HANDLE write_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!write_event) {
    CloseHandle(pipe);
    return false;
  }

  pipe_ = pipe;
  write_event_ = write_event;
  connected_source_id_ = target.source_id;
  connected_pid_ = target.expected_pid;
  return true;
}

void ExternalDisplayInputClient::CloseLocked() noexcept {
  if (pipe_ != INVALID_HANDLE_VALUE && pipe_ != nullptr) {
    CancelIoEx(pipe_, nullptr);
    CloseHandle(pipe_);
  }
  pipe_ = INVALID_HANDLE_VALUE;
  if (write_event_) {
    CloseHandle(write_event_);
    write_event_ = nullptr;
  }
  connected_source_id_.clear();
  connected_pid_ = 0;
}

}  // namespace imcodes::rd
