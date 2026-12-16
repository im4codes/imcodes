#include "json_protocol.h"

#include <algorithm>
#include <memory>
#include <set>
#include <string_view>
#include <utility>

#include "json/reader.h"
#include "json/writer.h"

namespace imcodes::rd {
namespace {

bool ExactKeys(const Json::Value& value,
               std::initializer_list<const char*> keys,
               std::initializer_list<const char*> optional = {}) {
  if (!value.isObject()) return false;
  std::set<std::string> expected;
  for (const char* key : keys) expected.insert(key);
  for (const char* key : optional) {
    if (value.isMember(key)) expected.insert(key);
  }
  const auto names = value.getMemberNames();
  return names.size() == expected.size() &&
         std::all_of(names.begin(), names.end(), [&](const std::string& key) {
           return expected.contains(key);
         });
}

bool ReadBoundedString(const Json::Value& root,
                       const char* key,
                       size_t max_bytes,
                       std::string* out) {
  const Json::Value& value = root[key];
  if (!value.isString()) return false;
  *out = value.asString();
  return !out->empty() && out->size() <= max_bytes;
}

bool ParseIceServers(const Json::Value& value,
                     std::vector<IceServer>* output) {
  if (!value.isArray() || value.empty() || value.size() > 8) return false;
  for (const Json::Value& entry : value) {
    IceServer server;
    if (entry.isString()) {
      const std::string url = entry.asString();
      if (url.empty() || url.size() > 2048) return false;
      server.urls.push_back(url);
    } else if (ExactKeys(entry, {"urls"}, {"username", "credential"}) &&
               entry["urls"].isArray() && !entry["urls"].empty() &&
               entry["urls"].size() <= 8 &&
               // STUN entries carry no credentials; TURN entries carry both.
               // The shared contract accepts exactly that, so a credential-less
               // object must not terminate the worker as a malformed command.
               entry.isMember("username") == entry.isMember("credential") &&
               (!entry.isMember("username") ||
                (entry["username"].isString() &&
                 entry["credential"].isString()))) {
      for (const Json::Value& url : entry["urls"]) {
        if (!url.isString() || url.asString().empty() ||
            url.asString().size() > 2048) {
          return false;
        }
        server.urls.push_back(url.asString());
      }
      if (entry.isMember("username")) {
        server.username = entry["username"].asString();
        server.credential = entry["credential"].asString();
      }
      if (server.username.size() > 1024 || server.credential.size() > 1024) {
        return false;
      }
    } else {
      return false;
    }
    output->push_back(std::move(server));
  }
  return true;
}

bool ParseAuthorityFields(const Json::Value& root,
                          int64_t now_ms,
                          bool with_ice,
                          Authority* authority) {
  if (!ReadBoundedString(root, "requestId", 128, &authority->request_id) ||
      !ReadBoundedString(root, "sessionId", 128, &authority->session_id) ||
      !ReadBoundedString(root, "capability", 128, &authority->capability) ||
      !IsSafeId(authority->request_id) || !IsSafeId(authority->session_id) ||
      !IsSafeCapability(authority->capability)) {
    return false;
  }
  if (root.isMember("mode")) {
    if (!root["mode"].isString()) return false;
    authority->mode = root["mode"].asString();
    if (authority->mode != kViewMode && authority->mode != kControlMode) {
      return false;
    }
  }
  if (root.isMember("inputEpoch")) {
    if (!root["inputEpoch"].isInt() || root["inputEpoch"].asInt() < 0) {
      return false;
    }
    authority->input_epoch = root["inputEpoch"].asInt();
  }
  if (root.isMember("daemonGeneration")) {
    if (!root["daemonGeneration"].isInt() ||
        root["daemonGeneration"].asInt() <= 0) {
      return false;
    }
    authority->daemon_generation = root["daemonGeneration"].asInt();
  }
  if (root.isMember("routeGeneration")) {
    constexpr int64_t kMaximumSafeInteger = 9'007'199'254'740'991;
    if (!root["routeGeneration"].isInt64()) return false;
    const int64_t route_generation = root["routeGeneration"].asInt64();
    if (route_generation < 0 || route_generation > kMaximumSafeInteger) {
      return false;
    }
    authority->route_generation = route_generation;
  }
  if (root.isMember("reconnectAttempt")) {
    if (!root["reconnectAttempt"].isInt() ||
        root["reconnectAttempt"].asInt() < 0 ||
        root["reconnectAttempt"].asInt() > 3) {
      return false;
    }
    authority->reconnect_attempt = root["reconnectAttempt"].asInt();
  }
  if (root.isMember("relayBitrateCapBps")) {
    // Same bounds as shared/remote-desktop.ts isRelayBitrateCap.
    if (!root["relayBitrateCapBps"].isInt64()) return false;
    const int64_t cap = root["relayBitrateCapBps"].asInt64();
    if (cap < static_cast<int64_t>(imcodes::rd::kMinRelayBitrateCapBps) ||
        cap > static_cast<int64_t>(imcodes::rd::kMaxRelayBitrateCapBps)) {
      return false;
    }
    authority->relay_bitrate_cap_bps = static_cast<uint32_t>(cap);
  }
  if (root.isMember("expiresAt")) {
    if (!root["expiresAt"].isInt64()) return false;
    authority->expires_at_ms = root["expiresAt"].asInt64();
    if (authority->expires_at_ms <= now_ms) return false;
  }
  if (root.isMember("leaseExpiresAt")) {
    if (!root["leaseExpiresAt"].isInt64()) return false;
    authority->lease_expires_at_ms = root["leaseExpiresAt"].asInt64();
    if (authority->lease_expires_at_ms <= now_ms ||
        authority->lease_expires_at_ms > now_ms + kLeaseMaxFutureMs) {
      return false;
    }
  }
  return !with_ice || ParseIceServers(root["iceServers"],
                                     &authority->ice_servers);
}

bool HasSafeTokenCharacters(std::string_view value) {
  return std::all_of(value.begin(), value.end(), [](unsigned char character) {
    return (character >= 'A' && character <= 'Z') ||
           (character >= 'a' && character <= 'z') ||
           (character >= '0' && character <= '9') || character == '_' ||
           character == '-';
  });
}

}  // namespace

bool ParseJson(const std::string& text, Json::Value* out) {
  if (text.empty() || text.size() > kMaxIpcLineBytes) return false;
  Json::CharReaderBuilder builder;
  builder["collectComments"] = false;
  builder["allowComments"] = false;
  builder["allowTrailingCommas"] = false;
  builder["failIfExtra"] = true;
  builder["strictRoot"] = true;
  std::unique_ptr<Json::CharReader> reader(builder.newCharReader());
  std::string errors;
  return reader->parse(text.data(), text.data() + text.size(), out, &errors) &&
         out->isObject();
}

std::string WriteJson(const Json::Value& value) {
  Json::StreamWriterBuilder builder;
  builder["indentation"] = "";
  return Json::writeString(builder, value);
}

bool IsSafeId(const std::string& value) {
  return value.size() >= 16 && value.size() <= 128 &&
         HasSafeTokenCharacters(value);
}

bool IsSafeCapability(const std::string& value) {
  return value.size() == 43 && HasSafeTokenCharacters(value);
}

std::optional<Signal> ParseServiceSignal(const Json::Value& root,
                                         int64_t now_ms) {
  if (!root["type"].isString()) return std::nullopt;
  const std::string type = root["type"].asString();
  Signal signal;
  if (type == kPrepareType) {
    if (!ExactKeys(root, {"type", "requestId", "sessionId", "capability",
                          "expiresAt", "leaseExpiresAt", "daemonGeneration",
                          "mode", "inputEpoch", "iceServers"},
                   {"routeGeneration", "reconnectAttempt", "relayBitrateCapBps"}) ||
        !ParseAuthorityFields(root, now_ms, true, &signal.authority)) {
      return std::nullopt;
    }
    signal.kind = Signal::Kind::kPrepare;
  } else if (type == kOfferType) {
    if (!ExactKeys(root, {"type", "requestId", "sessionId", "capability",
                          "sdp"}) ||
        !ParseAuthorityFields(root, now_ms, false, &signal.authority) ||
        !ReadBoundedString(root, "sdp", 256 * 1024, &signal.sdp)) {
      return std::nullopt;
    }
    signal.kind = Signal::Kind::kOffer;
  } else if (type == kIceType) {
    if (!ExactKeys(root, {"type", "requestId", "sessionId", "capability",
                          "candidate", "mid"}) ||
        !ParseAuthorityFields(root, now_ms, false, &signal.authority) ||
        !ReadBoundedString(root, "candidate", 16 * 1024,
                           &signal.candidate) ||
        !ReadBoundedString(root, "mid", 256, &signal.mid)) {
      return std::nullopt;
    }
    signal.kind = Signal::Kind::kIce;
  } else if (type == kLeaseType) {
    if (!ExactKeys(root, {"type", "requestId", "sessionId", "capability",
                          "leaseExpiresAt", "daemonGeneration", "mode",
                          "inputEpoch"}, {"routeGeneration"}) ||
        !ParseAuthorityFields(root, now_ms, false, &signal.authority)) {
      return std::nullopt;
    }
    signal.kind = Signal::Kind::kLease;
  } else if (type == kModeStateType) {
    if (!ExactKeys(root, {"type", "requestId", "sessionId", "capability",
                          "mode", "inputEpoch", "reason"}) ||
        !root["reason"].isString() ||
        !ParseAuthorityFields(root, now_ms, false, &signal.authority)) {
      return std::nullopt;
    }
    signal.reason = root["reason"].asString();
    if (signal.reason != kModeReasonInitial &&
        signal.reason != kModeReasonUserSelected &&
        signal.reason != kModeReasonAuthorityLost)
      return std::nullopt;
    signal.kind = Signal::Kind::kMode;
  } else if (type == kStopType || type == kCancelType) {
    if (!ExactKeys(root, {"type", "requestId", "sessionId", "capability"}) ||
        !ParseAuthorityFields(root, now_ms, false, &signal.authority)) {
      return std::nullopt;
    }
    signal.kind = Signal::Kind::kStop;
  } else {
    return std::nullopt;
  }
  return signal;
}

Json::Value BaseEnvelope(const char* type, const Authority& authority) {
  Json::Value root(Json::objectValue);
  root["type"] = type;
  root["requestId"] = authority.request_id;
  root["sessionId"] = authority.session_id;
  root["capability"] = authority.capability;
  return root;
}

namespace {

bool AsciiCaseInsensitiveEqualAt(std::string_view haystack,
                                 size_t pos,
                                 std::string_view needle) {
  if (pos + needle.size() > haystack.size()) return false;
  for (size_t i = 0; i < needle.size(); ++i) {
    unsigned char a = static_cast<unsigned char>(haystack[pos + i]);
    unsigned char b = static_cast<unsigned char>(needle[i]);
    if (a >= 'A' && a <= 'Z') a = static_cast<unsigned char>(a - 'A' + 'a');
    if (b >= 'A' && b <= 'Z') b = static_cast<unsigned char>(b - 'A' + 'a');
    if (a != b) return false;
  }
  return true;
}

std::string RedactSensitiveMarkers(std::string_view input) {
  static constexpr std::string_view kMarkers[] = {
      "Bearer ",      "a=fingerprint:", "a=ice-pwd:",  "a=ice-ufrag:",
      "capability=",  "credential=",    "password=",   "secret=",
      "token=",       "nonce=",
  };
  std::string current(input);
  for (std::string_view marker : kMarkers) {
    std::string next;
    next.reserve(current.size());
    size_t i = 0;
    while (i < current.size()) {
      if (AsciiCaseInsensitiveEqualAt(current, i, marker)) {
        next.append(current, i, marker.size());
        i += marker.size();
        while (i < current.size() && current[i] == ' ') {
          next.push_back(' ');
          ++i;
        }
        next.append("[REDACTED]");
        auto consume_token = [&]() {
          while (i < current.size()) {
            const char ch = current[i];
            if (ch == ' ' || ch == '\t' || ch == ';' || ch == ',' ||
                ch == '"' || ch == '\'' || ch == ')' || ch == ']' ||
                ch == '}') {
              break;
            }
            ++i;
          }
        };
        consume_token();
        // SDP `a=fingerprint:<alg> <hex>` carries a two-token hash + hex pair.
        if (marker == "a=fingerprint:" && i < current.size() &&
            current[i] == ' ') {
          ++i;
          consume_token();
        }
      } else {
        next.push_back(current[i]);
        ++i;
      }
    }
    current = std::move(next);
  }
  return current;
}

}  // namespace

std::string SanitizeDiagText(std::string_view value, size_t max_bytes) {
  if (value.empty() || max_bytes == 0) return {};
  std::string cleaned;
  cleaned.reserve(value.size());
  for (size_t i = 0; i < value.size(); ++i) {
    const unsigned char c = static_cast<unsigned char>(value[i]);
    if (c >= 0x20 && c <= 0x7e) {
      cleaned.push_back(static_cast<char>(c));
    } else if (c == '\r' || c == '\n' || c == '\t') {
      if (!cleaned.empty() && cleaned.back() != ' ') cleaned.push_back(' ');
    }
  }
  while (!cleaned.empty() && cleaned.back() == ' ') cleaned.pop_back();
  std::string redacted = RedactSensitiveMarkers(cleaned);
  if (redacted.size() <= max_bytes) return redacted;
  if (max_bytes <= 3) return redacted.substr(0, max_bytes);
  return redacted.substr(0, max_bytes - 3) + "...";
}

Json::Value TerminalEnvelope(const Authority& authority,
                             const char* reason,
                             std::string_view detail) {
  Json::Value root = BaseEnvelope(kTerminalType, authority);
  root["reason"] = reason;
  const std::string sanitized = SanitizeDiagText(detail, kMaxErrorDetailBytes);
  if (!sanitized.empty()) {
    root["detail"] = sanitized;
  }
  return root;
}

Json::Value WorkerDiagEnvelope(std::string_view event,
                               std::string_view session_id,
                               std::string_view detail,
                               const Json::Value& extra) {
  Json::Value root(Json::objectValue);
  root["type"] = kWorkerDiagType;
  root["ipcVersion"] = kIpcVersion;
  const std::string safe_event = SanitizeDiagText(event, 64);
  root["event"] = safe_event.empty() ? "diag" : safe_event;
  if (!session_id.empty()) {
    const std::string safe_sid = SanitizeDiagText(session_id, 128);
    if (!safe_sid.empty()) root["sessionId"] = safe_sid;
  }
  const std::string safe_detail = SanitizeDiagText(detail, kMaxErrorDetailBytes);
  if (!safe_detail.empty()) {
    root["detail"] = safe_detail;
  }
  if (extra.isObject()) {
    for (const std::string& key : extra.getMemberNames()) {
      if (key == "type" || key == "ipcVersion" || key == "nonce" ||
          key == "event" || key == "sessionId" || key == "detail" ||
          key == "capability" || key == "sdp" || key == "credential" ||
          key == "username" || key == "password" || key == "token") {
        continue;
      }
      const Json::Value& val = extra[key];
      if (val.isBool() || val.isInt() || val.isInt64() || val.isUInt() ||
          val.isUInt64() || val.isDouble()) {
        root[key] = val;
      } else if (val.isString()) {
        const std::string safe_val = SanitizeDiagText(val.asString(), 256);
        if (!safe_val.empty()) root[key] = safe_val;
      }
    }
  }
  return root;
}

Json::Value WorkerDiagEnvelope(const Authority& authority,
                               std::string_view event,
                               std::string_view detail,
                               const Json::Value& extra) {
  return WorkerDiagEnvelope(event, authority.session_id, detail, extra);
}

}  // namespace imcodes::rd
