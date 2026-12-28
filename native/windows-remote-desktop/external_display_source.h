#ifndef IMCODES_REMOTE_DESKTOP_EXTERNAL_DISPLAY_SOURCE_H_
#define IMCODES_REMOTE_DESKTOP_EXTERNAL_DISPLAY_SOURCE_H_

#include <windows.h>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace imcodes::rd {

inline constexpr size_t kMaxExternalDisplays = 4;
inline constexpr size_t kMaxExternalDisplayDescriptorBytes = 4096;
inline constexpr size_t kMinExternalDisplaySourceIdLen = 1;
inline constexpr size_t kMaxExternalDisplaySourceIdLen = 48;
inline constexpr size_t kMaxExternalDisplayLabelBytes = 64;
inline constexpr size_t kMaxExternalDisplayTextBytes = 4096;
inline constexpr size_t kMaxExternalDisplayKeyCodeBytes = 64;
inline constexpr size_t kMaxExternalDisplayButtonBytes = 32;
inline constexpr int kExternalDisplayMinWidth = 320;
inline constexpr int kExternalDisplayMaxWidth = 7680;
inline constexpr int kExternalDisplayMinHeight = 240;
inline constexpr int kExternalDisplayMaxHeight = 4320;
inline constexpr double kExternalDisplayMinDpiScale = 0.5;
inline constexpr double kExternalDisplayMaxDpiScale = 4.0;
inline constexpr DWORD kExternalDisplayPipeTimeoutMs = 50;
inline constexpr DWORD kExternalDisplayKeyedMutexTimeoutMs = 50;

inline constexpr char kExternalDisplayIdPrefix[] = "ext_";
inline constexpr char kExternalDisplaySourceKeyPrefix[] = "ext:";
inline constexpr wchar_t kExternalDisplayPipePrefix[] =
    L"\\\\.\\pipe\\imcodes-ext-display-";
inline constexpr wchar_t kExternalDisplayTexturePrefix[] =
    L"Local\\imcodes-ext-display-tex-";
inline constexpr wchar_t kExternalDisplayEventPrefix[] =
    L"Local\\imcodes-ext-display-evt-";
inline constexpr wchar_t kExternalDisplayEnvDirOverride[] =
    L"IMCODES_EXTERNAL_DISPLAYS_DIR";

struct ExternalDisplayDescriptor {
  std::string source_id;
  std::string display_id;
  std::string label;
  int width = 0;
  int height = 0;
  double dpi_scale = 1.0;
  uint32_t pid = 0;
  std::wstring pipe_name;
  std::wstring shared_texture_name;
  std::wstring frame_event_name;
  bool use_keyed_mutex = true;
};

struct ExternalDisplayTarget {
  std::string source_id;
  uint32_t expected_pid = 0;
};

using ExternalDisplayPidVerifier = std::function<bool(uint32_t pid)>;

// Validates `^[a-z0-9_-]{1,48}$`. Rejects dots, slashes, spaces, uppercase,
// control characters, and non-ASCII bytes so derived Win32 object names cannot
// escape their fixed prefixes.
bool IsValidExternalDisplaySourceId(std::string_view source_id) noexcept;

// Strips ASCII control bytes, trims leading/trailing ASCII whitespace, and
// truncates cleanly on a UTF-8 codepoint boundary to at most 64 bytes.
std::string SanitizeExternalDisplayLabel(std::string_view raw);

std::string DeriveExternalDisplayId(std::string_view source_id);
std::wstring DeriveExternalDisplayPipeName(std::string_view source_id);
std::wstring DeriveExternalDisplayTextureName(std::string_view source_id);
std::wstring DeriveExternalDisplayEventName(std::string_view source_id);

// Strictly parses and validates one bounded JSON descriptor document.
// Pipe, shared texture, and frame event names are always derived from the
// validated `sourceId` and never accepted from JSON input.
std::optional<ExternalDisplayDescriptor> ParseExternalDisplayDescriptor(
    const std::string& json_bytes);

// Pure policy check for whether an external display publisher process in
// `target_session_id` is authorized for the current worker process in
// `self_session_id`. Cross-session PIDs are always rejected. Same-session PIDs
// are accepted if their SID matches the worker directly, or if the worker runs
// as LocalSystem in a valid non-zero session and the target SID matches that
// session's active interactive user token.
bool IsAuthorizedExternalDisplayOwner(bool self_is_local_system,
                                      uint32_t self_session_id,
                                      uint32_t target_session_id,
                                      bool self_sid_matches_target,
                                      bool session_user_sid_matches_target) noexcept;

// Pure path resolver for the external displays directory.
// If `env_override` is present, it is returned verbatim (empty string disables
// discovery). Otherwise selects the first non-empty path from
// `session_user_local_app_data` then `process_local_app_data` and appends
// `imcodes\external-displays`.
std::wstring ResolveExternalDisplaysDirectory(
    std::optional<std::wstring_view> env_override,
    std::optional<std::wstring_view> session_user_local_app_data,
    std::optional<std::wstring_view> process_local_app_data);

// Verifies that `pid` refers to a live same-session process owned by either the
// current worker process's token user SID or, when the worker runs as
// LocalSystem in a valid non-zero interactive session, that session's active
// interactive user SID. Fails closed on every error.
bool VerifySameUserProcessAlive(uint32_t pid) noexcept;

// Verifies that the server process backing `pipe` is alive, matches
// `expected_pid` when non-zero, and satisfies `pid_verifier` (or
// VerifySameUserProcessAlive when empty).
bool VerifyNamedPipeServerSameUser(
    HANDLE pipe,
    uint32_t expected_pid = 0,
    const ExternalDisplayPidVerifier& pid_verifier = {},
    uint32_t* out_server_pid = nullptr);

// Returns `IMCODES_EXTERNAL_DISPLAYS_DIR` when defined (empty disables
// discovery). When running as LocalSystem in a valid non-zero interactive
// session, resolves that session's active interactive user
// `FOLDERID_LocalAppData\imcodes\external-displays` (read-only); otherwise
// falls back to `%LOCALAPPDATA%\imcodes\external-displays`.
std::wstring DefaultExternalDisplaysDirectory();

// Scans `directory` (non-recursive) for bounded `*.json` descriptors, skipping
// reparse-point target directories, reparse-point files, oversized files,
// invalid payloads, duplicate source IDs, and dead, cross-session, or
// unauthorized PIDs. Results are sorted by `source_id` and capped at
// `kMaxExternalDisplays`.
std::vector<ExternalDisplayDescriptor> DiscoverExternalDisplays(
    const std::wstring& directory = DefaultExternalDisplaysDirectory(),
    ExternalDisplayPidVerifier pid_verifier = {});

std::string FormatExternalPointerMoveJson(double x, double y);
std::string FormatExternalButtonJson(std::string_view button,
                                     bool pressed,
                                     std::optional<double> x = std::nullopt,
                                     std::optional<double> y = std::nullopt);
std::string FormatExternalWheelJson(double delta_x,
                                    double delta_y,
                                    std::optional<double> x = std::nullopt,
                                    std::optional<double> y = std::nullopt);
std::string FormatExternalKeyJson(std::string_view code,
                                  bool pressed,
                                  bool repeat = false);
std::string FormatExternalTextJson(std::string_view text);
std::string FormatExternalReleaseAllJson();

// Bounded-timeout, fail-closed NDJSON input client for a same-user local
// external display Named Pipe. Every connection verifies the peer server PID
// and TokenUser SID before writing any event.
class ExternalDisplayInputClient {
 public:
  explicit ExternalDisplayInputClient(
      ExternalDisplayPidVerifier pid_verifier = {},
      DWORD io_timeout_ms = kExternalDisplayPipeTimeoutMs);
  ~ExternalDisplayInputClient();

  ExternalDisplayInputClient(const ExternalDisplayInputClient&) = delete;
  ExternalDisplayInputClient& operator=(const ExternalDisplayInputClient&) =
      delete;

  bool SendPointerMove(const ExternalDisplayTarget& target, double x, double y);
  bool SendButton(const ExternalDisplayTarget& target,
                  std::string_view button,
                  bool pressed,
                  std::optional<double> x = std::nullopt,
                  std::optional<double> y = std::nullopt);
  bool SendWheel(const ExternalDisplayTarget& target,
                 double delta_x,
                 double delta_y,
                 std::optional<double> x = std::nullopt,
                 std::optional<double> y = std::nullopt);
  bool SendKey(const ExternalDisplayTarget& target,
               std::string_view code,
               bool pressed,
               bool repeat = false);
  bool SendText(const ExternalDisplayTarget& target, std::string_view text);
  bool SendReleaseAll(const ExternalDisplayTarget& target);
  void Disconnect();

 private:
  bool SendLine(const ExternalDisplayTarget& target, const std::string& line);
  bool EnsureConnectedLocked(const ExternalDisplayTarget& target);
  void CloseLocked() noexcept;

  const ExternalDisplayPidVerifier pid_verifier_;
  const DWORD io_timeout_ms_;
  std::mutex mutex_;
  HANDLE pipe_ = INVALID_HANDLE_VALUE;
  HANDLE write_event_ = nullptr;
  std::string connected_source_id_;
  uint32_t connected_pid_ = 0;
};

}  // namespace imcodes::rd

#endif  // IMCODES_REMOTE_DESKTOP_EXTERNAL_DISPLAY_SOURCE_H_
