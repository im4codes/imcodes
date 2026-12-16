#include "quality_ladder.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>

namespace imcodes::rd {
namespace {

struct Preset {
  const char* id;
  int width;
  int height;
  int fps;
  uint32_t threshold_bps;
};

// Ordered by descending threshold. Higher-FPS rungs (60/120/240) are eligible
// whenever the viewer's preference allows them (`max_fps == 0` or `>= fps`).
// Mirrored in shared/remote-desktop.ts (REMOTE_DESKTOP_QUALITY_LADDER).
constexpr std::array<Preset, 25> kLadder = {{
    {"2160p240", 3840, 2160, 240, 80'000'000},
    {"2160p120", 3840, 2160, 120, 45'000'000},
    {"1440p240", 2560, 1440, 240, 40'000'000},
    {"2160p60", 3840, 2160, 60, 24'000'000},
    {"1440p120", 2560, 1440, 120, 22'000'000},
    {"1080p240", 1920, 1080, 240, 18'000'000},
    {"2160p30", 3840, 2160, 30, 15'000'000},
    {"1440p60", 2560, 1440, 60, 14'000'000},
    {"1080p120", 1920, 1080, 120, 13'000'000},
    {"2160p15", 3840, 2160, 15, 12'000'000},
    {"1440p30", 2560, 1440, 30, 10'000'000},
    {"1080p60", 1920, 1080, 60, 9'000'000},
    {"720p120", 1280, 720, 120, 7'500'000},
    {"1080p30", 1920, 1080, 30, 6'000'000},
    {"1080p15", 1920, 1080, 15, 1'800'000},
    {"720p60", 1280, 720, 60, 4'800'000},
    {"900p30", 1600, 900, 30, 4'500'000},
    {"720p30", 1280, 720, 30, 3'000'000},
    {"720p15", 1280, 720, 15, 1'800'000},
    {"540p30", 960, 540, 30, 1'600'000},
    {"540p15", 960, 540, 15, 1'000'000},
    {"360p30", 640, 360, 30, 700'000},
    {"720p10", 1280, 720, 10, 450'000},
    {"540p10", 960, 540, 10, 380'000},
    {"360p5", 640, 360, 5, 350'000},
}};

int EvenAtLeastTwo(int value) {
  return std::max(2, value & ~1);
}

}  // namespace

QualityPreference NormalizeQualityPreference(QualityPreference preference) {
  if (preference.max_height > 0) {
    preference.max_height =
        std::max(preference.max_height, kMinimumVideoHeight);
  }
  if (preference.max_bitrate_bps > kMaxViewerVideoBitrateBps) {
    preference.max_bitrate_bps = kMaxViewerVideoBitrateBps;
  }
  if (preference.enforce_bitrate_floor && preference.minimum_bitrate_bps == 0) {
    if (preference.max_bitrate_bps == 0) {
      preference.enforce_bitrate_floor = false;
    } else {
      preference.minimum_bitrate_bps = preference.max_bitrate_bps;
    }
  }
  return preference;
}

TransportBitratePolicy SelectTransportBitratePolicy(bool direct,
                                                    uint32_t relay_cap_bps,
                                                    uint32_t viewer_ceiling_bps) {
  const uint32_t clamped_relay_cap =
      (!direct && relay_cap_bps > 0)
          ? std::clamp(relay_cap_bps, kMinVideoBitrateBps,
                       kMaxViewerVideoBitrateBps)
          : 0;
  const uint32_t route_max_cap =
      direct ? kMaxViewerVideoBitrateBps
             : (clamped_relay_cap > 0 ? clamped_relay_cap
                                      : kLegacyMaxViewerVideoBitrateBps);
  TransportBitratePolicy policy{
      kMinVideoBitrateBps,
      direct ? kInitialVideoBitrateBps : kInitialTransportBitrateBps,
      std::clamp(viewer_ceiling_bps, kMinVideoBitrateBps, route_max_cap),
  };
  policy.start_bps = std::min(policy.start_bps, policy.max_bps);
  if (clamped_relay_cap > 0) {
    policy.max_bps = std::min(policy.max_bps, clamped_relay_cap);
    policy.start_bps = std::min(policy.start_bps, clamped_relay_cap);
  }
  return policy;
}

uint32_t ViewerVideoBitrateCeiling(const QualityPreference& preference,
                                     bool direct,
                                     uint32_t relay_cap_bps) {
  if (direct) {
    if (preference.max_bitrate_bps == 0) return kMaxViewerVideoBitrateBps;
    return std::clamp(preference.max_bitrate_bps, kPerPeerVideoBitrateBps,
                      kMaxViewerVideoBitrateBps);
  }
  if (relay_cap_bps == 0) {
    if (preference.max_bitrate_bps == 0) return kPerPeerVideoBitrateBps;
    return std::clamp(preference.max_bitrate_bps, kPerPeerVideoBitrateBps,
                      kLegacyMaxViewerVideoBitrateBps);
  }
  const uint32_t relay_ceiling =
      std::clamp(relay_cap_bps, kMinVideoBitrateBps, kMaxViewerVideoBitrateBps);
  if (preference.max_bitrate_bps == 0) {
    return relay_ceiling;
  }
  return std::clamp(preference.max_bitrate_bps,
                    std::min(kPerPeerVideoBitrateBps, relay_ceiling),
                    relay_ceiling);
}

int EffectiveMaxFps(int viewer_max_fps, bool /*direct*/) {
  return viewer_max_fps > 0 ? viewer_max_fps : 0;
}

uint32_t EffectiveBitrateCap(uint32_t viewer_cap_bps,
                             uint32_t relay_cap_bps,
                             bool direct) {
  if (direct) return viewer_cap_bps;
  const uint32_t relay =
      relay_cap_bps > 0
          ? std::clamp(relay_cap_bps, kMinVideoBitrateBps,
                       kMaxViewerVideoBitrateBps)
          : 0;
  if (viewer_cap_bps == 0) {
    return relay > 0 ? relay : kPerPeerVideoBitrateBps;
  }
  if (relay == 0) {
    return std::min(viewer_cap_bps, kLegacyMaxViewerVideoBitrateBps);
  }
  return std::min(viewer_cap_bps, relay);
}

uint32_t ClampAggregateVideoBitrate(uint32_t requested_bps,
                                    uint32_t previous_reservation_bps,
                                    uint64_t aggregate_reserved_bps) {
  const uint64_t other_reserved = aggregate_reserved_bps >= previous_reservation_bps
                                      ? aggregate_reserved_bps - previous_reservation_bps
                                      : 0;
  const uint64_t available = other_reserved >= kAggregateVideoBitrateBps
                                 ? 0
                                 : kAggregateVideoBitrateBps - other_reserved;
  if (available < kMinVideoBitrateBps) return 0;
  return static_cast<uint32_t>(std::min<uint64_t>(
      std::clamp(requested_bps, kMinVideoBitrateBps,
                 kMaxViewerVideoBitrateBps),
      available));
}

QualitySelection SelectQuality(uint32_t target_bitrate_bps,
                               int source_width,
                               int source_height) {
  return SelectQuality(target_bitrate_bps, source_width, source_height,
                       QualityPreference{});
}

QualitySelection SelectQuality(uint32_t target_bitrate_bps,
                               int source_width,
                               int source_height,
                               const QualityPreference& preference) {
  const QualityPreference normalized = NormalizeQualityPreference(preference);
  uint32_t ceiling = kMaxViewerVideoBitrateBps;
  if (normalized.max_bitrate_bps > 0) {
    ceiling = std::clamp(normalized.max_bitrate_bps, kMinVideoBitrateBps,
                         kMaxViewerVideoBitrateBps);
  }
  const uint32_t bounded_bitrate =
      std::clamp(target_bitrate_bps, kMinVideoBitrateBps, ceiling);
  source_width = std::max(2, source_width);
  source_height = std::max(2, source_height);
  const uint64_t source_pixels =
      static_cast<uint64_t>(source_width) * source_height;
  // max_fps == 0 means unlimited FPS (within source/ladder capabilities).
  const int max_fps = normalized.max_fps > 0 ? normalized.max_fps
                                             : std::numeric_limits<int>::max();
  const bool source_can_hold_floor = source_width >= kMinimumVideoWidth &&
                                     source_height >= kMinimumVideoHeight;
  const auto affordable = [&](const Preset& candidate) {
    const uint64_t candidate_pixels =
        static_cast<uint64_t>(candidate.width) * candidate.height;
    return bounded_bitrate >= candidate.threshold_bps &&
           candidate_pixels <= source_pixels && candidate.fps <= max_fps &&
           (!source_can_hold_floor || candidate.height >= kMinimumVideoHeight) &&
           (normalized.max_height <= 0 ||
            candidate.height <= normalized.max_height);
  };
  const Preset* preset = nullptr;
  switch (normalized.priority) {
    case QualityPriority::kFramerate: {
      // Pick the affordable rung with the highest frame rate allowed (shedding
      // resolution before frame rate; ties keep the highest resolution/bitrate).
      for (const Preset& candidate : kLadder) {
        if (!affordable(candidate)) continue;
        if (preset == nullptr || candidate.fps > preset->fps) {
          preset = &candidate;
        }
      }
      break;
    }
    case QualityPriority::kResolution: {
      // Most pixels the bitrate affords; the higher frame rate breaks ties.
      for (const Preset& candidate : kLadder) {
        if (!affordable(candidate)) continue;
        const uint64_t pixels =
            static_cast<uint64_t>(candidate.width) * candidate.height;
        const uint64_t best_pixels =
            preset == nullptr
                ? 0
                : static_cast<uint64_t>(preset->width) * preset->height;
        if (preset == nullptr || pixels > best_pixels ||
            (pixels == best_pixels && candidate.fps > preset->fps)) {
          preset = &candidate;
        }
      }
      break;
    }
    case QualityPriority::kBalanced:
      break;
  }
  if (preset == nullptr) {
    for (const Preset& candidate : kLadder) {
      if (affordable(candidate)) {
        preset = &candidate;
        break;
      }
    }
  }
  // Congestion may leave no rung whose historical bitrate threshold is
  // affordable. For a capable source, keep the 1080p floor and shed frame
  // rate instead of dropping to a blurry 720p rung. Always honor max_height
  // and pick the lowest-pixel floor rung (preferring higher fps up to the
  // congestion cap on equal resolution) so low BWE never jumps up to 4K.
  if (preset == nullptr && source_can_hold_floor) {
    const auto pick_congestion_floor = [&](int fps_cap) -> const Preset* {
      const Preset* best = nullptr;
      for (const Preset& candidate : kLadder) {
        if (candidate.height < kMinimumVideoHeight ||
            candidate.height > source_height ||
            candidate.width > source_width ||
            (normalized.max_height > 0 &&
             candidate.height > normalized.max_height) ||
            candidate.fps > fps_cap) {
          continue;
        }
        const uint64_t pixels =
            static_cast<uint64_t>(candidate.width) * candidate.height;
        const uint64_t best_pixels =
            best == nullptr
                ? 0
                : static_cast<uint64_t>(best->width) * best->height;
        if (best == nullptr || pixels < best_pixels ||
            (pixels == best_pixels && candidate.fps > best->fps)) {
          best = &candidate;
        }
      }
      return best;
    };
    const int congestion_fps_cap = std::min(max_fps, 30);
    preset = pick_congestion_floor(congestion_fps_cap);
    if (preset == nullptr) {
      preset = pick_congestion_floor(max_fps);
    }
  }
  if (preset == nullptr) preset = &kLadder.back();
  // A non-zero viewer bitrate is an explicit target floor from the shared
  // preset table. The relay/aggregate cap may make that impossible; preserve
  // the diagnostic bit so the transport can reject it rather than silently
  // downgrading the selected rung.
  const uint32_t requested_bitrate_floor =
      normalized.enforce_bitrate_floor ? normalized.minimum_bitrate_bps : 0;
  const bool bitrate_floor_met = requested_bitrate_floor == 0 ||
                                 bounded_bitrate >= requested_bitrate_floor;
  // Ultra is the one named mode whose minimum resolution exceeds the global
  // 1080p floor. A smaller physical source is not upscaled; report that the
  // explicit preference cannot be met instead of silently selecting 1080p.
  const bool resolution_floor_met =
      normalized.max_height != 2160 ||
      (source_height >= 2160 && preset->height >= 2160);
  const bool meets_preference_floor = bitrate_floor_met && resolution_floor_met;
  const double scale = std::min(
      {1.0, static_cast<double>(preset->width) / source_width,
       static_cast<double>(preset->height) / source_height});
  return QualitySelection{
      preset->id,
      EvenAtLeastTwo(static_cast<int>(std::floor(source_width * scale))),
      EvenAtLeastTwo(static_cast<int>(std::floor(source_height * scale))),
      preset->fps,
      bounded_bitrate,
      meets_preference_floor,
  };
}

uint32_t ApplyEncodeBacklogPressure(uint32_t target_bitrate_bps,
                                    uint32_t backlog_pressure) {
  // A target already at or below the floor has nothing left to discount.
  // Congestion control does report such targets on a fresh path, and the
  // clamp below would otherwise be handed a floor above its ceiling -- the
  // hardened libc++ in the macOS worker aborts on that (node m3: a backlogged
  // dual-5K encoder crashed on every connect).
  if (backlog_pressure == 0 || target_bitrate_bps <= kMinVideoBitrateBps) {
    return target_bitrate_bps;
  }
  // Beyond this the reduction is already deep enough that kMinVideoBitrateBps
  // clamping dominates; capping keeps the pow() argument small and bounded.
  constexpr uint32_t kMaxBacklogPressure = 12;
  const uint32_t capped = std::min(backlog_pressure, kMaxBacklogPressure);
  // Halves roughly every 3 steps of sustained pressure: gentle enough that a
  // couple of isolated blips do not visibly change anything, steep enough
  // that real, sustained backlog reaches the floor within a handful of
  // frames rather than degrading so slowly the queue keeps growing anyway.
  const double reduction = std::pow(0.5, static_cast<double>(capped) / 3.0);
  const double reduced = static_cast<double>(target_bitrate_bps) * reduction;
  return static_cast<uint32_t>(std::clamp(
      reduced, static_cast<double>(kMinVideoBitrateBps),
      static_cast<double>(target_bitrate_bps)));
}

}  // namespace imcodes::rd
