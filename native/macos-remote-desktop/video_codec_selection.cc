#include "video_codec_selection.h"

#include <cctype>
#include <charconv>
#include <cstddef>
#include <map>
#include <optional>
#include <set>
#include <utility>

namespace imcodes::remote_desktop::macos {
namespace {

std::string Upper(std::string_view text) {
  std::string out(text);
  for (char& c : out)
    c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
  return out;
}

bool IsUtilityCodec(std::string_view upper_name) {
  return upper_name == "RTX" || upper_name == "RED" || upper_name == "ULPFEC" ||
         upper_name == "FLEXFEC-03";
}

std::vector<std::string_view> Split(std::string_view text, char separator) {
  std::vector<std::string_view> parts;
  while (!text.empty()) {
    const std::size_t at = text.find(separator);
    const std::string_view part = text.substr(0, at);
    if (!part.empty()) parts.push_back(part);
    if (at == std::string_view::npos) break;
    text.remove_prefix(at + 1);
  }
  return parts;
}

std::optional<int> ParseInt(std::string_view text) {
  int value = 0;
  const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
  if (result.ec != std::errc() || result.ptr != text.data() + text.size())
    return std::nullopt;
  return value;
}

// The first m=video section: its m= line payload types and its rtpmap names.
struct VideoSection {
  std::vector<int> payload_order;
  std::map<int, std::string> names;  // payload type -> upper-case codec name
  std::map<int, int> rtx_apt;        // rtx payload type -> associated media pt
  std::map<int, int> vp9_profile_ids;  // pt -> fmtp profile-id (when present)
};

std::optional<int> ParseFmtpIntParam(std::string_view params,
                                     std::string_view key) {
  std::size_t pos = 0;
  while (pos < params.size()) {
    while (pos < params.size() &&
           (params[pos] == ' ' || params[pos] == '\t' || params[pos] == ';')) {
      ++pos;
    }
    if (pos >= params.size()) break;
    std::size_t end = params.find(';', pos);
    std::size_t sp = params.find(' ', pos);
    if (sp != std::string_view::npos &&
        (end == std::string_view::npos || sp < end)) {
      end = sp;
    }
    const std::string_view token =
        params.substr(pos, end == std::string_view::npos ? std::string_view::npos
                                                         : end - pos);
    if (token.size() > key.size() + 1 &&
        token.compare(0, key.size(), key) == 0 && token[key.size()] == '=') {
      return ParseInt(token.substr(key.size() + 1));
    }
    if (end == std::string_view::npos) break;
    pos = end + 1;
  }
  return std::nullopt;
}

std::optional<VideoSection> FirstVideoSection(std::string_view sdp) {
  VideoSection section;
  bool in_video = false;
  bool found = false;
  while (!sdp.empty()) {
    const std::size_t end = sdp.find('\n');
    std::string_view line = sdp.substr(0, end);
    sdp = end == std::string_view::npos ? std::string_view{} : sdp.substr(end + 1);
    while (!line.empty() && (line.back() == '\r' || line.back() == ' '))
      line.remove_suffix(1);
    if (line.rfind("m=", 0) == 0) {
      if (found) break;  // only the first video section
      if (line.rfind("m=video ", 0) != 0) {
        in_video = false;
        continue;
      }
      // m=video <port> <proto> <pt>...
      const std::vector<std::string_view> fields = Split(line, ' ');
      if (fields.size() < 4) return std::nullopt;
      const std::optional<int> port = ParseInt(fields[1]);
      if (!port.has_value() || *port == 0) return std::nullopt;  // rejected
      for (std::size_t i = 3; i < fields.size(); ++i) {
        if (const std::optional<int> pt = ParseInt(fields[i])) {
          section.payload_order.push_back(*pt);
        } else {
          return std::nullopt;
        }
      }
      in_video = true;
      found = true;
      continue;
    }
    if (!in_video) continue;
    if (line.rfind("a=rtpmap:", 0) == 0) {
      // a=rtpmap:<pt> <name>/<clock>[/<channels>]
      const std::string_view rest = line.substr(9);
      const std::size_t space = rest.find(' ');
      if (space == std::string_view::npos) continue;
      const std::optional<int> pt = ParseInt(rest.substr(0, space));
      if (!pt.has_value()) continue;
      std::string_view name = rest.substr(space + 1);
      name = name.substr(0, name.find('/'));
      section.names[*pt] = Upper(name);
    } else if (line.rfind("a=fmtp:", 0) == 0) {
      // a=fmtp:<pt> <params>
      const std::string_view rest = line.substr(7);
      const std::size_t space = rest.find(' ');
      if (space == std::string_view::npos) continue;
      const std::optional<int> pt = ParseInt(rest.substr(0, space));
      if (!pt.has_value()) continue;
      const std::string_view params = rest.substr(space + 1);
      if (const std::optional<int> apt = ParseFmtpIntParam(params, "apt")) {
        section.rtx_apt[*pt] = *apt;
      }
      if (const std::optional<int> profile_id =
              ParseFmtpIntParam(params, "profile-id")) {
        section.vp9_profile_ids[*pt] = *profile_id;
      }
    }
  }
  if (!found) return std::nullopt;
  return section;
}

}  // namespace

int AnswerCodecRank(std::string_view codec_name, bool raw_allowed) {
  if (!raw_allowed) return 0;
  const std::string name = Upper(codec_name);
  if (name == "VP9") return 0;
  if (name == "VP8") return 1;
  if (name == "H264") return 2;
  return 3;
}

std::vector<std::string> ListVideoCodecNames(std::string_view sdp) {
  std::vector<std::string> names;
  const std::optional<VideoSection> section = FirstVideoSection(sdp);
  if (!section.has_value()) return names;
  for (const int pt : section->payload_order) {
    const auto it = section->names.find(pt);
    if (it != section->names.end()) names.push_back(it->second);
  }
  return names;
}

NegotiatedVideoCodec ParseAnsweredVideoCodec(std::string_view answer_sdp) {
  for (const std::string& name : ListVideoCodecNames(answer_sdp)) {
    if (IsUtilityCodec(name)) continue;
    if (name == "VP9") return NegotiatedVideoCodec::kVp9;
    if (name == "VP8") return NegotiatedVideoCodec::kVp8;
    if (name == "H264") return NegotiatedVideoCodec::kH264;
    return NegotiatedVideoCodec::kUnknown;  // a codec this node does not produce
  }
  return NegotiatedVideoCodec::kUnknown;
}

std::string ReorderAnswerVideoCodecs(std::string_view answer_sdp,
                                     bool raw_allowed) {
  if (!raw_allowed || answer_sdp.empty()) return std::string(answer_sdp);
  const std::optional<VideoSection> section = FirstVideoSection(answer_sdp);
  if (!section.has_value() || section->payload_order.size() <= 1) {
    return std::string(answer_sdp);
  }

  std::set<int> valid_pts(section->payload_order.begin(),
                          section->payload_order.end());
  std::map<int, std::vector<int>> rtx_children;
  std::set<int> attached_rtx;
  for (const int pt : section->payload_order) {
    const auto name_it = section->names.find(pt);
    if (name_it == section->names.end() || name_it->second != "RTX") continue;
    const auto apt_it = section->rtx_apt.find(pt);
    if (apt_it == section->rtx_apt.end()) continue;
    const int parent = apt_it->second;
    if (parent == pt || valid_pts.find(parent) == valid_pts.end()) continue;
    const auto parent_name_it = section->names.find(parent);
    if (parent_name_it != section->names.end() &&
        IsUtilityCodec(parent_name_it->second)) {
      continue;
    }
    rtx_children[parent].push_back(pt);
    attached_rtx.insert(pt);
  }

  struct CodecGroup {
    int rank = 3;
    int sub_rank = 0;
    std::vector<int> pts;
  };
  std::vector<CodecGroup> groups;
  groups.reserve(section->payload_order.size());
  for (const int pt : section->payload_order) {
    if (attached_rtx.find(pt) != attached_rtx.end()) continue;
    const auto name_it = section->names.find(pt);
    const std::string codec_name =
        name_it != section->names.end() ? name_it->second : std::string{};
    CodecGroup group;
    group.rank = AnswerCodecRank(codec_name, true);
    if (group.rank == 0) {
      const auto profile_it = section->vp9_profile_ids.find(pt);
      if (profile_it != section->vp9_profile_ids.end() &&
          profile_it->second != 0) {
        group.sub_rank = 1;
      }
    }
    group.pts.push_back(pt);
    const auto child_it = rtx_children.find(pt);
    if (child_it != rtx_children.end()) {
      for (const int rtx_pt : child_it->second) group.pts.push_back(rtx_pt);
    }
    groups.push_back(std::move(group));
  }

  std::stable_sort(groups.begin(), groups.end(),
                   [](const CodecGroup& a, const CodecGroup& b) {
                     if (a.rank != b.rank) return a.rank < b.rank;
                     return a.sub_rank < b.sub_rank;
                   });

  std::vector<int> reordered_pts;
  reordered_pts.reserve(section->payload_order.size());
  for (const CodecGroup& group : groups) {
    for (const int pt : group.pts) reordered_pts.push_back(pt);
  }
  if (reordered_pts == section->payload_order) {
    return std::string(answer_sdp);
  }

  // Locate the first active `m=video ` line and replace only its payload-type
  // list, preserving the rest of the SDP and exact line endings.
  std::size_t pos = 0;
  while (pos < answer_sdp.size()) {
    const std::size_t nl = answer_sdp.find('\n', pos);
    const std::size_t line_end = nl == std::string_view::npos ? answer_sdp.size() : nl;
    std::string_view raw_line = answer_sdp.substr(pos, line_end - pos);
    std::string_view trimmed = raw_line;
    while (!trimmed.empty() && (trimmed.back() == '\r' || trimmed.back() == ' ')) {
      trimmed.remove_suffix(1);
    }
    if (trimmed.rfind("m=video ", 0) == 0) {
      const std::vector<std::string_view> fields = Split(trimmed, ' ');
      if (fields.size() >= 4) {
        std::string rebuilt;
        rebuilt.reserve(answer_sdp.size());
        rebuilt.append(answer_sdp.substr(0, pos));
        rebuilt.append(fields[0]);
        rebuilt.push_back(' ');
        rebuilt.append(fields[1]);
        rebuilt.push_back(' ');
        rebuilt.append(fields[2]);
        for (const int pt : reordered_pts) {
          rebuilt.push_back(' ');
          rebuilt.append(std::to_string(pt));
        }
        if (!raw_line.empty() && raw_line.back() == '\r') rebuilt.push_back('\r');
        rebuilt.append(answer_sdp.substr(line_end));
        return rebuilt;
      }
      break;
    }
    if (nl == std::string_view::npos) break;
    pos = nl + 1;
  }
  return std::string(answer_sdp);
}

}  // namespace imcodes::remote_desktop::macos
