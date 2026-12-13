#ifndef IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_
#define IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_

#include <algorithm>
#include <charconv>
#include <cstdint>
#include <limits>
#include <string>
#include <string_view>
#include <system_error>

namespace imcodes::remote_desktop::common {

inline constexpr std::uint32_t kLocalIndicatorBadgeLimit = 9;
inline constexpr int kLocalIndicatorAutoCollapseDelayMs = 4000;
inline constexpr int kLocalIndicatorIdleWidth = 54;
inline constexpr int kLocalIndicatorActiveWidth = 76;
inline constexpr int kLocalIndicatorCollapsedHeight = 38;
inline constexpr int kLocalIndicatorDragThresholdPx = 5;
inline constexpr int kLocalIndicatorTuckedThickness = 10;
inline constexpr int kLocalIndicatorTuckedLength = 40;
inline constexpr int kLocalIndicatorTuckedMargin = 0;
inline constexpr std::int64_t kLocalIndicatorActivityWindowMs = 1500;
inline constexpr int kLocalIndicatorActivityTickMs = 180;
inline constexpr int kLocalIndicatorActivityFrames = 4;

enum class LocalIndicatorEdge { kRight, kLeft, kTop, kBottom };
enum class LocalIndicatorDisplayMode { kCompact, kExpanded, kTucked };

// The arrow points away from the edge, i.e. towards the space into which the
// compact disclosure expands.
inline constexpr char LocalIndicatorExpandChevron(LocalIndicatorEdge edge) {
  switch (edge) {
    case LocalIndicatorEdge::kRight:
      return '<';
    case LocalIndicatorEdge::kLeft:
      return '>';
    case LocalIndicatorEdge::kTop:
      return 'v';
    case LocalIndicatorEdge::kBottom:
      return '^';
  }
  return '<';
}

// The arrow points back towards the anchored edge to fold the expanded panel.
inline constexpr char LocalIndicatorCollapseChevron(LocalIndicatorEdge edge) {
  switch (edge) {
    case LocalIndicatorEdge::kRight:
      return '>';
    case LocalIndicatorEdge::kLeft:
      return '<';
    case LocalIndicatorEdge::kTop:
      return '^';
    case LocalIndicatorEdge::kBottom:
      return 'v';
  }
  return '>';
}

struct LocalIndicatorPoint {
  int x = 0;
  int y = 0;
};

struct LocalIndicatorSize {
  int width = 0;
  int height = 0;
};

struct LocalIndicatorRect {
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
};

struct LocalIndicatorAnchorState {
  bool has_custom_position = false;
  LocalIndicatorEdge edge = LocalIndicatorEdge::kRight;
  int anchor_x = 0;
  int anchor_y = 0;
  int anchor_width = kLocalIndicatorIdleWidth;
  int anchor_height = kLocalIndicatorCollapsedHeight;
};

inline constexpr LocalIndicatorPoint LocalIndicatorAnchorCenter(
    const LocalIndicatorAnchorState& anchor) noexcept {
  const std::int64_t safe_w = std::max(1, anchor.anchor_width);
  const std::int64_t safe_h = std::max(1, anchor.anchor_height);
  const std::int64_t cx =
      static_cast<std::int64_t>(anchor.anchor_x) + safe_w / 2;
  const std::int64_t cy =
      static_cast<std::int64_t>(anchor.anchor_y) + safe_h / 2;
  constexpr std::int64_t kMin = std::numeric_limits<int>::min();
  constexpr std::int64_t kMax = std::numeric_limits<int>::max();
  return {
      static_cast<int>(std::clamp(cx, kMin, kMax)),
      static_cast<int>(std::clamp(cy, kMin, kMax)),
  };
}

inline constexpr LocalIndicatorDisplayMode LocalIndicatorResolveDisplayMode(
    bool collapsed, bool tucked) noexcept {
  if (tucked) return LocalIndicatorDisplayMode::kTucked;
  return collapsed ? LocalIndicatorDisplayMode::kCompact
                   : LocalIndicatorDisplayMode::kExpanded;
}

inline constexpr bool LocalIndicatorDragExceeded(
    int start_x, int start_y, int current_x, int current_y) noexcept {
  const std::int64_t dx = static_cast<std::int64_t>(current_x) - start_x;
  const std::int64_t dy = static_cast<std::int64_t>(current_y) - start_y;
  const std::int64_t threshold = kLocalIndicatorDragThresholdPx;
  return dx * dx + dy * dy >= threshold * threshold;
}

struct LocalIndicatorGestureTracker {
  enum class LeftReleaseOutcome { kIgnore, kClick, kDrag };

  bool left_down = false;
  bool right_down = false;
  bool dragging = false;
  int press_x = 0;
  int press_y = 0;
  int origin_x = 0;
  int origin_y = 0;
  int right_press_x = 0;
  int right_press_y = 0;

  constexpr void BeginLeft(int screen_x, int screen_y, int win_x,
                           int win_y) noexcept {
    left_down = true;
    dragging = false;
    press_x = screen_x;
    press_y = screen_y;
    origin_x = win_x;
    origin_y = win_y;
  }

  constexpr bool MoveLeft(int screen_x, int screen_y) noexcept {
    if (!left_down) return false;
    if (!dragging &&
        LocalIndicatorDragExceeded(press_x, press_y, screen_x, screen_y)) {
      dragging = true;
    }
    return dragging;
  }

  constexpr LeftReleaseOutcome EndLeft(int screen_x, int screen_y) noexcept {
    if (!left_down) return LeftReleaseOutcome::kIgnore;
    const bool was_drag =
        dragging ||
        LocalIndicatorDragExceeded(press_x, press_y, screen_x, screen_y);
    left_down = false;
    dragging = false;
    return was_drag ? LeftReleaseOutcome::kDrag : LeftReleaseOutcome::kClick;
  }

  constexpr void BeginRight(int screen_x, int screen_y) noexcept {
    if (left_down || dragging) return;
    right_down = true;
    right_press_x = screen_x;
    right_press_y = screen_y;
  }

  constexpr bool EndRightAsClick(int screen_x, int screen_y) noexcept {
    if (!right_down) return false;
    const bool ok = !left_down && !dragging &&
                    !LocalIndicatorDragExceeded(right_press_x, right_press_y,
                                                screen_x, screen_y);
    right_down = false;
    return ok;
  }

  constexpr bool Cancel() noexcept {
    const bool was_dragging = dragging;
    left_down = false;
    right_down = false;
    dragging = false;
    return was_dragging;
  }
};

inline constexpr LocalIndicatorSize LocalIndicatorTuckedSize(
    LocalIndicatorEdge edge) noexcept {
  switch (edge) {
    case LocalIndicatorEdge::kTop:
    case LocalIndicatorEdge::kBottom:
      return {kLocalIndicatorTuckedLength, kLocalIndicatorTuckedThickness};
    case LocalIndicatorEdge::kRight:
    case LocalIndicatorEdge::kLeft:
      return {kLocalIndicatorTuckedThickness, kLocalIndicatorTuckedLength};
  }
  return {kLocalIndicatorTuckedThickness, kLocalIndicatorTuckedLength};
}

inline constexpr LocalIndicatorRect LocalIndicatorClampOrigin64(
    LocalIndicatorRect work, int width, int height, std::int64_t x,
    std::int64_t y) noexcept {
  const std::int64_t safe_work_w = std::max(1, work.width);
  const std::int64_t safe_work_h = std::max(1, work.height);
  const std::int64_t clamped_w =
      std::max<std::int64_t>(1, std::min<std::int64_t>(width, safe_work_w));
  const std::int64_t clamped_h =
      std::max<std::int64_t>(1, std::min<std::int64_t>(height, safe_work_h));
  const std::int64_t min_x = work.x;
  const std::int64_t min_y = work.y;
  const std::int64_t max_x =
      min_x + std::max<std::int64_t>(0, safe_work_w - clamped_w);
  const std::int64_t max_y =
      min_y + std::max<std::int64_t>(0, safe_work_h - clamped_h);
  return {
      static_cast<int>(std::clamp(x, min_x, max_x)),
      static_cast<int>(std::clamp(y, min_y, max_y)),
      static_cast<int>(clamped_w),
      static_cast<int>(clamped_h),
  };
}

inline constexpr LocalIndicatorRect LocalIndicatorClampOrigin(
    LocalIndicatorRect work, int width, int height, int x, int y) noexcept {
  return LocalIndicatorClampOrigin64(work, width, height, x, y);
}

inline constexpr LocalIndicatorEdge LocalIndicatorNearestEdge(
    LocalIndicatorRect work, LocalIndicatorRect item) noexcept {
  const int safe_work_w = std::max(1, work.width);
  const int safe_work_h = std::max(1, work.height);
  const int dist_left = std::max(0, item.x - work.x);
  const int dist_right =
      std::max(0, (work.x + safe_work_w) - (item.x + item.width));
  const int dist_top = std::max(0, item.y - work.y);
  const int dist_bottom =
      std::max(0, (work.y + safe_work_h) - (item.y + item.height));
  // Tie-break favours kRight (default home corner), then kLeft, kBottom, kTop.
  if (dist_right <= dist_left && dist_right <= dist_top &&
      dist_right <= dist_bottom) {
    return LocalIndicatorEdge::kRight;
  }
  if (dist_left <= dist_top && dist_left <= dist_bottom) {
    return LocalIndicatorEdge::kLeft;
  }
  if (dist_bottom <= dist_top) {
    return LocalIndicatorEdge::kBottom;
  }
  return LocalIndicatorEdge::kTop;
}

inline constexpr void LocalIndicatorRecordDragAnchor(
    LocalIndicatorAnchorState& state, LocalIndicatorRect work,
    LocalIndicatorRect dragged_rect) noexcept {
  const LocalIndicatorRect clamped = LocalIndicatorClampOrigin(
      work, dragged_rect.width, dragged_rect.height, dragged_rect.x,
      dragged_rect.y);
  state.has_custom_position = true;
  state.edge = LocalIndicatorNearestEdge(work, clamped);
  state.anchor_x = clamped.x;
  state.anchor_y = clamped.y;
  state.anchor_width = clamped.width;
  state.anchor_height = clamped.height;
}

inline constexpr LocalIndicatorRect LocalIndicatorAnchorGeometry(
    LocalIndicatorRect work, int desired_width, int desired_height,
    LocalIndicatorDisplayMode mode, int margin,
    const LocalIndicatorAnchorState& anchor) noexcept {
  const int safe_work_w = std::max(1, work.width);
  const int safe_work_h = std::max(1, work.height);
  const int clamped_w = std::max(1, std::min(desired_width, safe_work_w));
  const int clamped_h = std::max(1, std::min(desired_height, safe_work_h));
  const int safe_margin = std::max(0, margin);

  if (!anchor.has_custom_position) {
    if (mode == LocalIndicatorDisplayMode::kTucked) {
      const int x = work.x + std::max(0, safe_work_w - clamped_w);
      const int y =
          std::max(work.y, work.y + safe_work_h - clamped_h - safe_margin);
      return LocalIndicatorClampOrigin(work, clamped_w, clamped_h, x, y);
    }
    const int x =
        std::max(work.x, work.x + safe_work_w - clamped_w - safe_margin);
    const int y =
        std::max(work.y, work.y + safe_work_h - clamped_h - safe_margin);
    return LocalIndicatorClampOrigin(work, clamped_w, clamped_h, x, y);
  }

  const std::int64_t safe_anchor_w = std::max(1, anchor.anchor_width);
  const std::int64_t safe_anchor_h = std::max(1, anchor.anchor_height);
  const std::int64_t anchor_center_x =
      static_cast<std::int64_t>(anchor.anchor_x) + safe_anchor_w / 2;
  const std::int64_t anchor_center_y =
      static_cast<std::int64_t>(anchor.anchor_y) + safe_anchor_h / 2;

  if (mode == LocalIndicatorDisplayMode::kTucked) {
    std::int64_t x = anchor.anchor_x;
    std::int64_t y = anchor.anchor_y;
    switch (anchor.edge) {
      case LocalIndicatorEdge::kRight:
        x = static_cast<std::int64_t>(work.x) + safe_work_w - clamped_w -
            kLocalIndicatorTuckedMargin;
        y = anchor_center_y - clamped_h / 2;
        break;
      case LocalIndicatorEdge::kLeft:
        x = static_cast<std::int64_t>(work.x) + kLocalIndicatorTuckedMargin;
        y = anchor_center_y - clamped_h / 2;
        break;
      case LocalIndicatorEdge::kTop:
        x = anchor_center_x - clamped_w / 2;
        y = static_cast<std::int64_t>(work.y) + kLocalIndicatorTuckedMargin;
        break;
      case LocalIndicatorEdge::kBottom:
        x = anchor_center_x - clamped_w / 2;
        y = static_cast<std::int64_t>(work.y) + safe_work_h - clamped_h -
            kLocalIndicatorTuckedMargin;
        break;
    }
    return LocalIndicatorClampOrigin64(work, clamped_w, clamped_h, x, y);
  }

  const std::int64_t work_center_x =
      static_cast<std::int64_t>(work.x) + safe_work_w / 2;
  const std::int64_t work_center_y =
      static_cast<std::int64_t>(work.y) + safe_work_h / 2;
  const bool bottom_half = anchor_center_y >= work_center_y;
  const bool right_half = anchor_center_x >= work_center_x;

  std::int64_t x = anchor.anchor_x;
  std::int64_t y = anchor.anchor_y;
  switch (anchor.edge) {
    case LocalIndicatorEdge::kRight:
      x = static_cast<std::int64_t>(anchor.anchor_x) + safe_anchor_w - clamped_w;
      y = bottom_half ? (static_cast<std::int64_t>(anchor.anchor_y) +
                         safe_anchor_h - clamped_h)
                      : static_cast<std::int64_t>(anchor.anchor_y);
      break;
    case LocalIndicatorEdge::kLeft:
      x = static_cast<std::int64_t>(anchor.anchor_x);
      y = bottom_half ? (static_cast<std::int64_t>(anchor.anchor_y) +
                         safe_anchor_h - clamped_h)
                      : static_cast<std::int64_t>(anchor.anchor_y);
      break;
    case LocalIndicatorEdge::kTop:
      x = right_half ? (static_cast<std::int64_t>(anchor.anchor_x) +
                        safe_anchor_w - clamped_w)
                     : static_cast<std::int64_t>(anchor.anchor_x);
      y = static_cast<std::int64_t>(anchor.anchor_y);
      break;
    case LocalIndicatorEdge::kBottom:
      x = right_half ? (static_cast<std::int64_t>(anchor.anchor_x) +
                        safe_anchor_w - clamped_w)
                     : static_cast<std::int64_t>(anchor.anchor_x);
      y = static_cast<std::int64_t>(anchor.anchor_y) + safe_anchor_h - clamped_h;
      break;
  }
  return LocalIndicatorClampOrigin64(work, clamped_w, clamped_h, x, y);
}

inline std::string LocalIndicatorBadgeText(std::uint32_t connections) {
  if (connections == 0) return {};
  if (connections > kLocalIndicatorBadgeLimit) return "9+";
  return std::to_string(connections);
}

inline constexpr bool LocalIndicatorActivityActive(
    std::int64_t last_activity_ms, std::int64_t now_ms) noexcept {
  return last_activity_ms > 0 && now_ms >= last_activity_ms &&
         (now_ms - last_activity_ms) < kLocalIndicatorActivityWindowMs;
}

struct LocalIndicatorActivityState {
  std::int64_t burst_start_ms = 0;
  std::int64_t last_activity_ms = 0;

  constexpr void RecordEvent(std::int64_t now_ms) noexcept {
    if (now_ms <= 0) now_ms = 1;
    if (!LocalIndicatorActivityActive(last_activity_ms, now_ms) ||
        burst_start_ms <= 0 || now_ms < burst_start_ms) {
      burst_start_ms = now_ms;
    }
    last_activity_ms = now_ms;
  }

  [[nodiscard]] constexpr bool IsActive(std::int64_t now_ms) const noexcept {
    return LocalIndicatorActivityActive(last_activity_ms, now_ms);
  }

  [[nodiscard]] constexpr int Frame(std::int64_t now_ms) const noexcept {
    if (!IsActive(now_ms) || burst_start_ms <= 0 || now_ms < burst_start_ms) {
      return 0;
    }
    const std::int64_t elapsed = now_ms - burst_start_ms;
    return static_cast<int>((elapsed / kLocalIndicatorActivityTickMs) %
                            kLocalIndicatorActivityFrames);
  }
};

inline constexpr int LocalIndicatorActivityFrame(
    std::int64_t burst_start_ms, std::int64_t last_activity_ms,
    std::int64_t now_ms) noexcept {
  LocalIndicatorActivityState state{burst_start_ms, last_activity_ms};
  return state.Frame(now_ms);
}

inline constexpr int LocalIndicatorActivityFrame(
    std::int64_t last_activity_ms, std::int64_t now_ms) noexcept {
  return LocalIndicatorActivityFrame(last_activity_ms, last_activity_ms, now_ms);
}

inline constexpr int LocalIndicatorCollapsedWidth(
    std::uint32_t viewers, std::uint32_t controllers,
    bool activity_active) noexcept {
  return (viewers > 0 || controllers > 0 || activity_active)
             ? kLocalIndicatorActiveWidth
             : kLocalIndicatorIdleWidth;
}

struct LocalIndicatorPersistedState {
  int version = 1;
  bool has_custom_position = false;
  LocalIndicatorEdge edge = LocalIndicatorEdge::kRight;
  int anchor_x = 0;
  int anchor_y = 0;
  int anchor_width = kLocalIndicatorIdleWidth;
  int anchor_height = kLocalIndicatorCollapsedHeight;
  bool tucked = false;
};

inline constexpr std::string_view LocalIndicatorEdgeToString(
    LocalIndicatorEdge edge) noexcept {
  switch (edge) {
    case LocalIndicatorEdge::kRight:
      return "right";
    case LocalIndicatorEdge::kLeft:
      return "left";
    case LocalIndicatorEdge::kTop:
      return "top";
    case LocalIndicatorEdge::kBottom:
      return "bottom";
  }
  return "right";
}

inline constexpr bool LocalIndicatorEdgeFromString(
    std::string_view token, LocalIndicatorEdge* out) noexcept {
  if (out == nullptr) return false;
  if (token == "right") {
    *out = LocalIndicatorEdge::kRight;
    return true;
  }
  if (token == "left") {
    *out = LocalIndicatorEdge::kLeft;
    return true;
  }
  if (token == "top") {
    *out = LocalIndicatorEdge::kTop;
    return true;
  }
  if (token == "bottom") {
    *out = LocalIndicatorEdge::kBottom;
    return true;
  }
  return false;
}

inline constexpr LocalIndicatorPersistedState
LocalIndicatorPersistedStateFromAnchor(const LocalIndicatorAnchorState& anchor,
                                       bool tucked) noexcept {
  LocalIndicatorPersistedState state{};
  state.version = 1;
  state.has_custom_position = anchor.has_custom_position;
  state.edge = anchor.edge;
  state.anchor_x = anchor.has_custom_position ? anchor.anchor_x : 0;
  state.anchor_y = anchor.has_custom_position ? anchor.anchor_y : 0;
  state.anchor_width = anchor.has_custom_position
                           ? std::max(1, anchor.anchor_width)
                           : kLocalIndicatorIdleWidth;
  state.anchor_height = anchor.has_custom_position
                            ? std::max(1, anchor.anchor_height)
                            : kLocalIndicatorCollapsedHeight;
  state.tucked = tucked;
  return state;
}

inline bool LocalIndicatorParseStrictInt(std::string_view token,
                                         int* out) noexcept {
  if (token.empty() || out == nullptr) return false;
  int value = 0;
  const char* begin = token.data();
  const char* end = begin + token.size();
  const auto [ptr, ec] = std::from_chars(begin, end, value);
  if (ec != std::errc{} || ptr != end) return false;
  *out = value;
  return true;
}

inline constexpr bool LocalIndicatorParseStrictBool(std::string_view token,
                                                    bool* out) noexcept {
  if (out == nullptr) return false;
  if (token == "1" || token == "true") {
    *out = true;
    return true;
  }
  if (token == "0" || token == "false") {
    *out = false;
    return true;
  }
  return false;
}

inline std::string LocalIndicatorSerializeState(
    const LocalIndicatorPersistedState& state) {
  std::string out;
  out.reserve(160);
  out += "version=1\n";
  out += "has_custom_position=";
  out += (state.has_custom_position ? "1\n" : "0\n");
  out += "edge=";
  const std::string_view edge_sv = LocalIndicatorEdgeToString(state.edge);
  out.append(edge_sv.data(), edge_sv.size());
  out += '\n';
  out += "anchor_x=";
  out += std::to_string(state.has_custom_position ? state.anchor_x : 0);
  out += '\n';
  out += "anchor_y=";
  out += std::to_string(state.has_custom_position ? state.anchor_y : 0);
  out += '\n';
  out += "anchor_width=";
  out += std::to_string(std::max(1, state.anchor_width));
  out += '\n';
  out += "anchor_height=";
  out += std::to_string(std::max(1, state.anchor_height));
  out += '\n';
  out += "tucked=";
  out += (state.tucked ? "1\n" : "0\n");
  return out;
}

inline bool LocalIndicatorParseState(std::string_view input,
                                     LocalIndicatorPersistedState* out) noexcept {
  if (out == nullptr || input.empty() || input.size() > 4096) {
    if (out != nullptr) *out = LocalIndicatorPersistedState{};
    return false;
  }
  LocalIndicatorPersistedState parsed{};
  bool seen_version = false;
  bool seen_custom = false;
  bool seen_edge = false;
  bool seen_x = false;
  bool seen_y = false;
  bool seen_w = false;
  bool seen_h = false;
  bool seen_tucked = false;

  std::size_t pos = 0;
  while (pos < input.size()) {
    const std::size_t nl = input.find('\n', pos);
    std::string_view line = (nl == std::string_view::npos)
                                ? input.substr(pos)
                                : input.substr(pos, nl - pos);
    pos = (nl == std::string_view::npos) ? input.size() : nl + 1;
    if (!line.empty() && line.back() == '\r') {
      line.remove_suffix(1);
    }
    if (line.empty()) continue;

    const std::size_t eq = line.find('=');
    if (eq == std::string_view::npos || eq == 0) {
      *out = LocalIndicatorPersistedState{};
      return false;
    }
    const std::string_view key = line.substr(0, eq);
    const std::string_view val = line.substr(eq + 1);
    if (val.empty()) {
      *out = LocalIndicatorPersistedState{};
      return false;
    }

    if (key == "version") {
      if (seen_version || !LocalIndicatorParseStrictInt(val, &parsed.version) ||
          parsed.version != 1) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_version = true;
    } else if (key == "has_custom_position") {
      if (seen_custom ||
          !LocalIndicatorParseStrictBool(val, &parsed.has_custom_position)) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_custom = true;
    } else if (key == "edge") {
      if (seen_edge || !LocalIndicatorEdgeFromString(val, &parsed.edge)) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_edge = true;
    } else if (key == "anchor_x") {
      if (seen_x || !LocalIndicatorParseStrictInt(val, &parsed.anchor_x)) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_x = true;
    } else if (key == "anchor_y") {
      if (seen_y || !LocalIndicatorParseStrictInt(val, &parsed.anchor_y)) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_y = true;
    } else if (key == "anchor_width") {
      if (seen_w || !LocalIndicatorParseStrictInt(val, &parsed.anchor_width) ||
          parsed.anchor_width <= 0) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_w = true;
    } else if (key == "anchor_height") {
      if (seen_h ||
          !LocalIndicatorParseStrictInt(val, &parsed.anchor_height) ||
          parsed.anchor_height <= 0) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_h = true;
    } else if (key == "tucked") {
      if (seen_tucked ||
          !LocalIndicatorParseStrictBool(val, &parsed.tucked)) {
        *out = LocalIndicatorPersistedState{};
        return false;
      }
      seen_tucked = true;
    } else {
      *out = LocalIndicatorPersistedState{};
      return false;
    }
  }

  if (!seen_version || !seen_custom || !seen_edge || !seen_x || !seen_y ||
      !seen_w || !seen_h || !seen_tucked) {
    *out = LocalIndicatorPersistedState{};
    return false;
  }
  if (!parsed.has_custom_position) {
    parsed.anchor_x = 0;
    parsed.anchor_y = 0;
  }
  *out = parsed;
  return true;
}

inline constexpr void LocalIndicatorApplyPersistedState(
    const LocalIndicatorPersistedState& persisted, LocalIndicatorRect work,
    LocalIndicatorAnchorState* anchor_out, bool* tucked_out) noexcept {
  if (tucked_out != nullptr) {
    *tucked_out = persisted.tucked;
  }
  if (anchor_out == nullptr) {
    return;
  }
  if (!persisted.has_custom_position) {
    *anchor_out = LocalIndicatorAnchorState{};
    anchor_out->edge = persisted.edge;
    return;
  }
  const int safe_w = std::max(1, persisted.anchor_width);
  const int safe_h = std::max(1, persisted.anchor_height);
  const LocalIndicatorRect clamped = LocalIndicatorClampOrigin(
      work, safe_w, safe_h, persisted.anchor_x, persisted.anchor_y);
  anchor_out->has_custom_position = true;
  anchor_out->edge = persisted.edge;
  anchor_out->anchor_x = clamped.x;
  anchor_out->anchor_y = clamped.y;
  anchor_out->anchor_width = clamped.width;
  anchor_out->anchor_height = clamped.height;
}

}  // namespace imcodes::remote_desktop::common

#endif  // IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_
