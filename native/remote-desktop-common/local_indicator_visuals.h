#ifndef IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_
#define IMCODES_REMOTE_DESKTOP_COMMON_LOCAL_INDICATOR_VISUALS_H_

#include <cstdint>
#include <string>

namespace imcodes::remote_desktop::common {

inline constexpr std::uint32_t kLocalIndicatorBadgeLimit = 9;
inline constexpr int kLocalIndicatorAutoCollapseDelayMs = 4000;
inline constexpr int kLocalIndicatorIdleWidth = 54;
inline constexpr int kLocalIndicatorActiveWidth = 76;
inline constexpr int kLocalIndicatorCollapsedHeight = 38;
inline constexpr std::int64_t kLocalIndicatorActivityWindowMs = 1500;
inline constexpr int kLocalIndicatorActivityTickMs = 180;
inline constexpr int kLocalIndicatorActivityFrames = 4;

enum class LocalIndicatorEdge { kRight, kLeft, kTop, kBottom };

// The arrow points away from the edge, i.e. towards the space into which the
// compact disclosure expands. All three current implementations pin to the
// right edge, but keeping the mapping here prevents a future edge move from
// leaving a misleading or unclickable affordance behind.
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
