#ifndef IMCODES_REMOTE_DESKTOP_LINUX_LINUX_UNLOCK_STATE_H_
#define IMCODES_REMOTE_DESKTOP_LINUX_LINUX_UNLOCK_STATE_H_

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace imcodes::remote_desktop::linux_platform {

inline constexpr char kLinuxUnlockRequestType[] = "worker.unlock_secret.request";
inline constexpr char kLinuxUnlockReplyType[] = "worker.unlock_secret.reply";
inline constexpr std::uint64_t kMaxUnlockIpcSafeInt = 9'007'199'254'740'991ULL;
inline constexpr std::size_t kMaxUnlockAttemptsPerWindow = 10;
inline constexpr std::int64_t kUnlockAttemptWindowMs = 60'000;

inline void WipeUnlockString(std::string* value) noexcept {
  if (value == nullptr) return;
  if (!value->empty()) {
    volatile char* data = value->data();
    for (std::size_t i = 0; i < value->size(); ++i) {
      data[i] = '\0';
    }
  }
  value->clear();
}

[[nodiscard]] inline bool DecodeBase64Url(std::string_view encoded,
                                          std::string* out) {
  if (out == nullptr || encoded.size() % 4 == 1) return false;
  const auto value = [](char c) -> int {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
  };
  std::string decoded;
  decoded.reserve(encoded.size() * 3 / 4);
  std::uint32_t buffer = 0;
  int bits = 0;
  for (const char c : encoded) {
    const int v = value(c);
    if (v < 0) {
      WipeUnlockString(&decoded);
      return false;
    }
    buffer = (buffer << 6) | static_cast<std::uint32_t>(v);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      decoded.push_back(static_cast<char>((buffer >> bits) & 0xFF));
    }
  }
  // Reject non-zero trailing padding bits for canonical base64url.
  if (bits > 0 && (buffer & ((1u << bits) - 1u)) != 0) {
    WipeUnlockString(&decoded);
    return false;
  }
  WipeUnlockString(out);
  *out = std::move(decoded);
  return true;
}

enum class LinuxUnlockReplyResolution {
  kConfiguredOnly,
  kTypeSecret,
  kDropped,
};

struct LinuxUnlockState {
  bool configured = false;
  bool auto_unlock_succeeded = false;
  std::optional<std::uint64_t> pending_request_id;
  std::optional<std::uint64_t> pending_input_epoch;
  std::vector<std::int64_t> attempts_ms;

  bool ApplyConfigured(bool next_configured) noexcept {
    const bool changed = configured != next_configured;
    configured = next_configured;
    return changed;
  }

  bool RecordAutoUnlockSucceeded() noexcept {
    if (auto_unlock_succeeded) return false;
    auto_unlock_succeeded = true;
    return true;
  }

  static bool DidUnlockInputSucceed(bool text_applied,
                                    bool enter_down_applied,
                                    bool enter_up_applied) noexcept {
    return text_applied && enter_down_applied && enter_up_applied;
  }

  void PruneAttempts(std::int64_t now_monotonic_ms) noexcept {
    attempts_ms.erase(
        std::remove_if(attempts_ms.begin(), attempts_ms.end(),
                       [now_monotonic_ms](std::int64_t at) {
                         return now_monotonic_ms - at >= kUnlockAttemptWindowMs;
                       }),
        attempts_ms.end());
  }

  [[nodiscard]] bool CanBeginManualAttempt(
      std::int64_t now_monotonic_ms) noexcept {
    PruneAttempts(now_monotonic_ms);
    return configured && !pending_request_id.has_value() &&
           attempts_ms.size() < kMaxUnlockAttemptsPerWindow;
  }

  void BeginManualAttempt(std::uint64_t request_id, std::uint64_t input_epoch,
                          std::int64_t now_monotonic_ms) {
    attempts_ms.push_back(now_monotonic_ms);
    pending_request_id = request_id;
    pending_input_epoch = input_epoch;
  }

  void CancelPending() noexcept {
    pending_request_id.reset();
    pending_input_epoch.reset();
  }

  LinuxUnlockReplyResolution ResolveUnlockReply(
      std::uint64_t reply_request_id, bool reply_configured,
      bool reply_has_secret, bool has_control_authority,
      std::uint64_t current_input_epoch, bool authority_alive,
      bool* configured_changed) noexcept {
    const bool changed = ApplyConfigured(reply_configured);
    if (configured_changed != nullptr) {
      *configured_changed = changed;
    }
    if (!pending_request_id.has_value() ||
        *pending_request_id != reply_request_id) {
      return LinuxUnlockReplyResolution::kConfiguredOnly;
    }
    const bool matches_epoch = pending_input_epoch.has_value() &&
                               *pending_input_epoch == current_input_epoch;
    pending_request_id.reset();
    pending_input_epoch.reset();
    if (reply_has_secret && has_control_authority && matches_epoch &&
        authority_alive) {
      return LinuxUnlockReplyResolution::kTypeSecret;
    }
    return LinuxUnlockReplyResolution::kDropped;
  }
};

}  // namespace imcodes::remote_desktop::linux_platform

#endif  // IMCODES_REMOTE_DESKTOP_LINUX_LINUX_UNLOCK_STATE_H_
