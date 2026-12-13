#ifndef IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_
#define IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_

#include <algorithm>
#include <cstdint>
#include <string>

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

inline constexpr LocalIndicatorRect LocalIndicatorClampOrigin(
    LocalIndicatorRect work, int width, int height, int x, int y) noexcept {
  const int safe_work_w = std::max(1, work.width);
  const int safe_work_h = std::max(1, work.height);
  const int clamped_w = std::max(1, std::min(width, safe_work_w));
  const int clamped_h = std::max(1, std::min(height, safe_work_h));
  const int max_x = work.x + std::max(0, safe_work_w - clamped_w);
  const int max_y = work.y + std::max(0, safe_work_h - clamped_h);
  return {
      std::clamp(x, work.x, max_x),
      std::clamp(y, work.y, max_y),
      clamped_w,
      clamped_h,
  };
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

  const int anchor_center_x = anchor.anchor_x + anchor.anchor_width / 2;
  const int anchor_center_y = anchor.anchor_y + anchor.anchor_height / 2;

  if (mode == LocalIndicatorDisplayMode::kTucked) {
    int x = anchor.anchor_x;
    int y = anchor.anchor_y;
    switch (anchor.edge) {
      case LocalIndicatorEdge::kRight:
        x = work.x + safe_work_w - clamped_w - kLocalIndicatorTuckedMargin;
        y = anchor_center_y - clamped_h / 2;
        break;
      case LocalIndicatorEdge::kLeft:
        x = work.x + kLocalIndicatorTuckedMargin;
        y = anchor_center_y - clamped_h / 2;
        break;
      case LocalIndicatorEdge::kTop:
        x = anchor_center_x - clamped_w / 2;
        y = work.y + kLocalIndicatorTuckedMargin;
        break;
      case LocalIndicatorEdge::kBottom:
        x = anchor_center_x - clamped_w / 2;
        y = work.y + safe_work_h - clamped_h - kLocalIndicatorTuckedMargin;
        break;
    }
    return LocalIndicatorClampOrigin(work, clamped_w, clamped_h, x, y);
  }

  const int work_center_x = work.x + safe_work_w / 2;
  const int work_center_y = work.y + safe_work_h / 2;
  const bool bottom_half = anchor_center_y >= work_center_y;
  const bool right_half = anchor_center_x >= work_center_x;

  int x = anchor.anchor_x;
  int y = anchor.anchor_y;
  switch (anchor.edge) {
    case LocalIndicatorEdge::kRight:
      x = anchor.anchor_x + anchor.anchor_width - clamped_w;
      y = bottom_half ? (anchor.anchor_y + anchor.anchor_height - clamped_h)
                      : anchor.anchor_y;
      break;
    case LocalIndicatorEdge::kLeft:
      x = anchor.anchor_x;
      y = bottom_half ? (anchor.anchor_y + anchor.anchor_height - clamped_h)
                      : anchor.anchor_y;
      break;
    case LocalIndicatorEdge::kTop:
      x = right_half ? (anchor.anchor_x + anchor.anchor_width - clamped_w)
                     : anchor.anchor_x;
      y = anchor.anchor_y;
      break;
    case LocalIndicatorEdge::kBottom:
      x = right_half ? (anchor.anchor_x + anchor.anchor_width - clamped_w)
                     : anchor.anchor_x;
      y = anchor.anchor_y + anchor.anchor_height - clamped_h;
      break;
  }
  return LocalIndicatorClampOrigin(work, clamped_w, clamped_h, x, y);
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

}  // namespace imcodes::remote_desktop::common

#endif  // IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_
