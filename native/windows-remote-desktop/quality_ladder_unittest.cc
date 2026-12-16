#include "third_party/imcodes_remote_desktop/quality_ladder.h"

#include "test/gtest.h"

namespace imcodes::rd {
namespace {

TEST(QualityLadderTest, MapsOnlyUpstreamBitrateToFixedPresets) {
  EXPECT_STREQ(SelectQuality(15'000'000, 3840, 2160).id, "2160p30");
  EXPECT_STREQ(SelectQuality(12'000'000, 3840, 2160).id, "2160p15");
  EXPECT_STREQ(SelectQuality(10'000'000, 3840, 2160).id, "1440p30");
  EXPECT_STREQ(SelectQuality(15'000'000, 1920, 1080).id, "1080p30");
  EXPECT_STREQ(SelectQuality(4'500'000, 1920, 1080).id, "1080p15");
  EXPECT_STREQ(SelectQuality(3'000'000, 1920, 1080).id, "1080p15");
  EXPECT_STREQ(SelectQuality(2'999'999, 1920, 1080).id, "1080p15");
  EXPECT_STREQ(SelectQuality(1, 1920, 1080).id, "1080p30");
  EXPECT_EQ(SelectQuality(1, 1920, 1080).width, 1920);
  EXPECT_EQ(SelectQuality(1, 1920, 1080).height, 1080);
}

TEST(QualityLadderTest, SeedsDirectLinksHighWithoutRaisingCongestionFloor) {
  const TransportBitratePolicy direct = SelectTransportBitratePolicy(true);
  EXPECT_EQ(direct.min_bps, 350'000u);
  EXPECT_EQ(direct.start_bps, 12'000'000u);
  EXPECT_EQ(direct.max_bps, 15'000'000u);

  const TransportBitratePolicy relayed = SelectTransportBitratePolicy(false);
  EXPECT_EQ(relayed.min_bps, direct.min_bps);
  EXPECT_EQ(relayed.start_bps, 1'500'000u);
  EXPECT_EQ(relayed.max_bps, direct.max_bps);
}

TEST(QualityLadderTest, NeverUpscalesAndPreservesAspect) {
  const QualitySelection small = SelectQuality(15'000'000, 1366, 768);
  EXPECT_EQ(small.width, 1280);
  EXPECT_EQ(small.height, 718);
  const QualitySelection portrait = SelectQuality(3'000'000, 1080, 1920);
  EXPECT_EQ(portrait.width, 606);
  EXPECT_EQ(portrait.height, 1080);
  EXPECT_EQ(portrait.width % 2, 0);
  EXPECT_EQ(portrait.height % 2, 0);
}

TEST(QualityLadderTest, LegacySub1080PreferenceCannotLowerCapableSource) {
  QualityPreference legacy;
  legacy.max_height = 720;
  legacy.max_fps = 15;
  legacy.max_bitrate_bps = 1'800'000;
  const QualityPreference normalized = NormalizeQualityPreference(legacy);
  EXPECT_EQ(normalized.max_height, 1080);
  const QualitySelection selected =
      SelectQuality(15'000'000, 2560, 1440, legacy);
  EXPECT_EQ(selected.width, 1920);
  EXPECT_EQ(selected.height, 1080);
  EXPECT_EQ(selected.fps, 15);
}

TEST(QualityLadderTest, LowPhysicalSourceIsNotUpscaledToMeetFloor) {
  const QualitySelection selected = SelectQuality(15'000'000, 1366, 768);
  EXPECT_LT(selected.width, kMinimumVideoWidth);
  EXPECT_LT(selected.height, kMinimumVideoHeight);
  EXPECT_EQ(selected.width, 1280);
  EXPECT_EQ(selected.height, 718);
}

TEST(QualityLadderTest, ClampsBitrateAndFps) {
  const QualitySelection low = SelectQuality(0, 1920, 1080);
  EXPECT_EQ(low.bitrate_bps, 350'000u);
  // A capable source stays at the 1080p floor even when bitrate is minimal;
  // the floor fallback keeps the stream at the normal 30 fps rung.
  EXPECT_EQ(low.fps, 30);
  const QualitySelection high = SelectQuality(UINT32_MAX, 3840, 2160);
  EXPECT_EQ(high.bitrate_bps, kMaxViewerVideoBitrateBps);
  EXPECT_EQ(high.fps, 30);

  QualityPreference unlimited;
  unlimited.max_fps = 0;
  unlimited.max_bitrate_bps = 0;
  const QualitySelection high_unlimited =
      SelectQuality(UINT32_MAX, 3840, 2160, unlimited);
  EXPECT_STREQ(high_unlimited.id, "2160p240");
  EXPECT_EQ(high_unlimited.fps, 240);
  EXPECT_EQ(high_unlimited.bitrate_bps, kMaxViewerVideoBitrateBps);
}

TEST(QualityLadderTest, OffersSixtyFpsOnlyWhenTheViewerAllowsIt) {
  QualityPreference sixty;
  sixty.max_fps = 60;
  EXPECT_STREQ(SelectQuality(15'000'000, 2560, 1440).id, "1440p30");
  EXPECT_STREQ(SelectQuality(15'000'000, 2560, 1440, sixty).id, "1440p60");
  EXPECT_STREQ(SelectQuality(9'000'000, 1920, 1080, sixty).id, "1080p60");
}

TEST(QualityLadderTest, SmoothKeepsFrameRateWhenNoLowerRungIsAllowed) {
  QualityPreference smooth;
  smooth.max_height = 1080;
  smooth.priority = QualityPriority::kFramerate;
  EXPECT_STREQ(SelectQuality(15'000'000, 5120, 2880, smooth).id, "1080p30");
  EXPECT_STREQ(SelectQuality(2'000'000, 5120, 2880, smooth).id, "1080p15");
  // The 1080p floor prevents a capable source from descending to sub-1080 rungs,
  // while congestion fallback still honors max_height and picks the lowest-pixel
  // 1080p rung rather than jumping up to 2160p30.
  EXPECT_STREQ(SelectQuality(800'000, 5120, 2880, smooth).id, "1080p30");
  EXPECT_STREQ(SelectQuality(500'000, 5120, 2880, smooth).id, "1080p30");
  EXPECT_EQ(SelectQuality(500'000, 5120, 2880, smooth).height, 1080);
}

TEST(QualityLadderTest, SharpKeepsResolutionByShedFrameRate) {
  QualityPreference sharp;
  sharp.priority = QualityPriority::kResolution;
  EXPECT_STREQ(SelectQuality(12'000'000, 3840, 2160, sharp).id, "2160p15");
  EXPECT_STREQ(SelectQuality(800'000, 1920, 1080, sharp).id, "1080p30");
}

TEST(QualityLadderTest, SaverCapsResolutionFrameRateAndBitrate) {
  QualityPreference saver;
  saver.max_height = 720;  // legacy request is normalized to the floor
  saver.max_fps = 15;
  saver.max_bitrate_bps = 1'800'000;
  const QualitySelection selected = SelectQuality(15'000'000, 1920, 1080, saver);
  EXPECT_STREQ(selected.id, "1080p15");
  EXPECT_EQ(selected.height, 1080);
  EXPECT_EQ(selected.bitrate_bps, 1'800'000u);
}

TEST(QualityLadderTest, RelayCapBindsOnlyRelayedSessions) {
  const TransportBitratePolicy relayed = SelectTransportBitratePolicy(false, 500'000);
  EXPECT_EQ(relayed.start_bps, 500'000u);
  EXPECT_EQ(relayed.max_bps, 500'000u);
  EXPECT_EQ(relayed.min_bps, 350'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(true, 500'000).max_bps, 15'000'000u);
  EXPECT_EQ(EffectiveBitrateCap(0, 500'000, false), 500'000u);
  EXPECT_EQ(EffectiveBitrateCap(0, 500'000, true), 0u);
  EXPECT_EQ(EffectiveBitrateCap(2'000'000, 500'000, false), 500'000u);
  QualityPreference capped;
  capped.max_bitrate_bps = EffectiveBitrateCap(0, 500'000, false);
  const QualitySelection selected = SelectQuality(15'000'000, 1920, 1080, capped);
  EXPECT_STREQ(selected.id, "1080p30");
  EXPECT_EQ(selected.height, 1080);
  EXPECT_EQ(selected.bitrate_bps, 500'000u);
}

TEST(QualityLadderTest, EnforcesPerPeerAndAggregateBitrateBudgets) {
  // The aggregate budget scales for concurrent uncapped direct streams while
  // still bounding each viewer to kMaxViewerVideoBitrateBps.
  EXPECT_EQ(ClampAggregateVideoBitrate(250'000'000, 0, 0),
            kMaxViewerVideoBitrateBps);
  EXPECT_EQ(ClampAggregateVideoBitrate(15'000'000, 0,
                                       kAggregateVideoBitrateBps - 10'000'000),
            10'000'000u);
  EXPECT_EQ(ClampAggregateVideoBitrate(15'000'000, 12'000'000,
                                       kAggregateVideoBitrateBps - 3'000'000),
            15'000'000u);
  EXPECT_EQ(ClampAggregateVideoBitrate(1'000'000, 0, kAggregateVideoBitrateBps),
            0u);
}

TEST(QualityLadderTest, UltraRaisesTheViewerCeilingAndNothingElseDoes) {
  QualityPreference standard;
  EXPECT_EQ(ViewerVideoBitrateCeiling(standard, false), 15'000'000u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(standard, true), kMaxViewerVideoBitrateBps);
  standard.max_bitrate_bps = 8'000'000;
  EXPECT_EQ(ViewerVideoBitrateCeiling(standard), 15'000'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(true).max_bps, 15'000'000u);

  QualityPreference ultra;
  ultra.max_height = 2160;
  ultra.max_bitrate_bps = 30'000'000;
  ultra.priority = QualityPriority::kResolution;
  EXPECT_EQ(ViewerVideoBitrateCeiling(ultra), 30'000'000u);
  ultra.max_bitrate_bps = 50'000'000;
  EXPECT_EQ(ViewerVideoBitrateCeiling(ultra, false), 30'000'000u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(ultra, true), 50'000'000u);
  // Older viewers sending > 80 Mbps clamp cleanly to kMaxViewerVideoBitrateBps.
  ultra.max_bitrate_bps = 200'000'000;
  EXPECT_EQ(ViewerVideoBitrateCeiling(ultra, false), 30'000'000u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(ultra, true), kMaxViewerVideoBitrateBps);
  EXPECT_EQ(kMaxViewerVideoBitrateBps, 80'000'000u);
  ultra.max_bitrate_bps = 30'000'000;

  const TransportBitratePolicy direct =
      SelectTransportBitratePolicy(true, 0, ViewerVideoBitrateCeiling(ultra));
  EXPECT_EQ(direct.max_bps, 30'000'000u);
  EXPECT_EQ(direct.start_bps, 12'000'000u);
  // A relay ceiling still binds a relayed Ultra viewer.
  EXPECT_EQ(SelectTransportBitratePolicy(false, 2'000'000,
                                         ViewerVideoBitrateCeiling(ultra))
                .max_bps,
            2'000'000u);

  // A 5K display is encoded at 4K with the raised target; an explicit 15 Mbps
  // viewer keeps its 15 Mbps cap on the same estimate.
  const QualitySelection sharp4k = SelectQuality(30'000'000, 5120, 2880, ultra);
  EXPECT_STREQ(sharp4k.id, "2160p30");
  EXPECT_EQ(sharp4k.width, 3840);
  EXPECT_EQ(sharp4k.height, 2160);
  EXPECT_EQ(sharp4k.bitrate_bps, 30'000'000u);
  QualityPreference capped15m;
  capped15m.max_bitrate_bps = 15'000'000;
  EXPECT_EQ(SelectQuality(30'000'000, 5120, 2880, capped15m).bitrate_bps,
            15'000'000u);
}

TEST(QualityLadderTest, UnlimitedPreservesFpsOnAllRoutesAndCapsBitrateWhenRelayed) {
  QualityPreference unlimited;
  unlimited.max_height = 0;
  unlimited.max_fps = 0;
  unlimited.max_bitrate_bps = 0;
  unlimited.priority = QualityPriority::kBalanced;

  // Relayed routes preserve the viewer's FPS ceiling (`0`, `120`, `240`, negative -> `0`)
  // while keeping bandwidth governed by EffectiveBitrateCap / relay_cap_bps.
  EXPECT_EQ(EffectiveMaxFps(unlimited.max_fps, false), 0);
  EXPECT_EQ(EffectiveMaxFps(120, false), 120);
  EXPECT_EQ(EffectiveMaxFps(240, false), 240);
  EXPECT_EQ(EffectiveMaxFps(-1, false), 0);
  EXPECT_EQ(EffectiveBitrateCap(unlimited.max_bitrate_bps, 0, false),
            15'000'000u);
  EXPECT_EQ(EffectiveBitrateCap(unlimited.max_bitrate_bps, 500'000, false),
            500'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(
                false, 0, ViewerVideoBitrateCeiling(unlimited, false))
                .max_bps,
            15'000'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(false, 0, kMaxViewerVideoBitrateBps)
                .max_bps,
            30'000'000u);

  // With the relay FPS hard lock removed, available relay bandwidth governs FPS:
  // - 15 Mbps relay on 1080p selects 1080p120
  // - 30 Mbps relay unlocks 1080p240 and 1440p120
  // - 350k / 500k relay keeps the 1080p30 floor (<= 30 fps) on >= 1080p sources
  //   and drops naturally to 360p5 / 720p10 (<= 10 fps) on sub-1080p sources.
  QualityPreference relayed_15m = unlimited;
  relayed_15m.max_fps = EffectiveMaxFps(unlimited.max_fps, false);
  relayed_15m.max_bitrate_bps = EffectiveBitrateCap(0, 15'000'000, false);
  EXPECT_STREQ(SelectQuality(15'000'000, 1920, 1080, relayed_15m).id, "1080p120");

  QualityPreference relayed_30m = unlimited;
  relayed_30m.max_fps = EffectiveMaxFps(unlimited.max_fps, false);
  relayed_30m.max_bitrate_bps = EffectiveBitrateCap(30'000'000, 0, false);
  EXPECT_STREQ(SelectQuality(30'000'000, 1920, 1080, relayed_30m).id, "1080p240");
  EXPECT_STREQ(SelectQuality(30'000'000, 2560, 1440, relayed_30m).id, "1440p120");

  // Explicit operator relay_cap_bps up to 80 Mbps unlocks unlimited relay ceiling while keeping 0 at 15 Mbps.
  EXPECT_EQ(EffectiveBitrateCap(0, 30'000'000, false), 30'000'000u);
  EXPECT_EQ(EffectiveBitrateCap(0, 80'000'000, false), 80'000'000u);
  EXPECT_EQ(EffectiveBitrateCap(6'000'000, 30'000'000, false), 6'000'000u);
  EXPECT_EQ(EffectiveBitrateCap(0, 30'000'000, true), 0u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(unlimited, false, 30'000'000), 30'000'000u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(unlimited, false, 80'000'000), 80'000'000u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(unlimited, false, 0), 15'000'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(
                false, 30'000'000,
                ViewerVideoBitrateCeiling(unlimited, false, 30'000'000))
                .max_bps,
            30'000'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(
                false, 80'000'000,
                ViewerVideoBitrateCeiling(unlimited, false, 80'000'000))
                .max_bps,
            80'000'000u);
  QualityPreference smooth;
  smooth.max_height = 1080;
  smooth.max_fps = 30;
  smooth.max_bitrate_bps = 6'000'000;
  smooth.priority = QualityPriority::kFramerate;
  EXPECT_EQ(ViewerVideoBitrateCeiling(smooth, false, 30'000'000), 6'000'000u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(smooth, false, 80'000'000), 6'000'000u);
  EXPECT_EQ(ViewerVideoBitrateCeiling(smooth, false, 2'000'000), 2'000'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(
                false, 30'000'000,
                ViewerVideoBitrateCeiling(smooth, false, 30'000'000))
                .max_bps,
            6'000'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(
                false, 10'000'000,
                ViewerVideoBitrateCeiling(smooth, false, 10'000'000))
                .max_bps,
            6'000'000u);
  EXPECT_EQ(SelectTransportBitratePolicy(
                false, 2'000'000,
                ViewerVideoBitrateCeiling(smooth, false, 2'000'000))
                .max_bps,
            2'000'000u);

  QualityPreference op_relayed_30m = unlimited;
  op_relayed_30m.max_fps = EffectiveMaxFps(unlimited.max_fps, false);
  op_relayed_30m.max_bitrate_bps = EffectiveBitrateCap(0, 30'000'000, false);
  EXPECT_STREQ(SelectQuality(30'000'000, 1920, 1080, op_relayed_30m).id, "1080p240");
  EXPECT_STREQ(SelectQuality(30'000'000, 2560, 1440, op_relayed_30m).id, "1440p120");
  EXPECT_STREQ(SelectQuality(30'000'000, 3840, 2160, op_relayed_30m).id, "2160p60");

  for (const uint32_t low_cap : {350'000u, 500'000u}) {
    QualityPreference low_relay = unlimited;
    low_relay.max_fps = EffectiveMaxFps(unlimited.max_fps, false);
    low_relay.max_bitrate_bps = EffectiveBitrateCap(0, low_cap, false);
    const QualitySelection hd_low =
        SelectQuality(15'000'000, 1920, 1080, low_relay);
    EXPECT_STREQ(hd_low.id, "1080p30");
    EXPECT_LE(hd_low.fps, 30);
    const QualitySelection uhd_low =
        SelectQuality(15'000'000, 3840, 2160, low_relay);
    EXPECT_STREQ(uhd_low.id, "1080p30");
    EXPECT_LE(uhd_low.fps, 30);
    const QualitySelection small_low =
        SelectQuality(15'000'000, 1366, 768, low_relay);
    EXPECT_LE(small_low.fps, 10);
    EXPECT_STREQ(small_low.id, low_cap == 350'000u ? "360p5" : "720p10");
  }

  // Direct P2P unlocks full viewer bitrate headroom as well as FPS.
  EXPECT_EQ(EffectiveMaxFps(unlimited.max_fps, true), 0);
  EXPECT_EQ(EffectiveMaxFps(120, true), 120);
  EXPECT_EQ(EffectiveBitrateCap(unlimited.max_bitrate_bps, 500'000, true), 0u);
  EXPECT_EQ(SelectTransportBitratePolicy(
                true, 0, ViewerVideoBitrateCeiling(unlimited, true))
                .max_bps,
            kMaxViewerVideoBitrateBps);
  EXPECT_STREQ(SelectQuality(24'000'000, 3840, 2160, unlimited).id, "2160p60");
  EXPECT_STREQ(SelectQuality(45'000'000, 3840, 2160, unlimited).id, "2160p120");
  const QualitySelection qhd240 = SelectQuality(40'000'000, 2560, 1440, unlimited);
  EXPECT_STREQ(qhd240.id, "1440p240");
  EXPECT_EQ(qhd240.width, 2560);
  EXPECT_EQ(qhd240.height, 1440);
  EXPECT_EQ(qhd240.fps, 240);
  EXPECT_STREQ(SelectQuality(18'000'000, 1920, 1080, unlimited).id, "1080p240");
  // Extreme congestion with unlimited FPS never picks 240fps; stays <= 30fps.
  const QualitySelection congested =
      SelectQuality(1, 3840, 2160, unlimited);
  EXPECT_LE(congested.fps, 30);
  EXPECT_GE(congested.height, kMinimumVideoHeight);
}

TEST(QualityLadderTest, ExplicitPresetFloorReportsWhenAHardCapCannotSatisfyIt) {
  struct PresetFloorCase {
    int max_height;
    int max_fps;
    uint32_t bitrate;
    QualityPriority priority;
  };
  const PresetFloorCase cases[] = {
      {1080, 30, 6'000'000, QualityPriority::kFramerate},
      {1440, 30, 10'000'000, QualityPriority::kBalanced},
      {0, 30, 15'000'000, QualityPriority::kResolution},
      {2160, 30, 30'000'000, QualityPriority::kResolution},
      {1080, 15, 1'800'000, QualityPriority::kBalanced},
  };
  for (const PresetFloorCase& test : cases) {
    QualityPreference preference;
    preference.max_height = test.max_height;
    preference.max_fps = test.max_fps;
    preference.max_bitrate_bps = test.bitrate;
    preference.priority = test.priority;
    EXPECT_TRUE(SelectQuality(test.bitrate, 5120, 2880, preference)
                    .meets_preference_floor);
    EXPECT_FALSE(SelectQuality(test.bitrate - 1, 5120, 2880, preference)
                     .meets_preference_floor);
  }

  QualityPreference smooth;
  smooth.max_height = 1080;
  smooth.max_fps = 30;
  smooth.max_bitrate_bps = 6'000'000;
  smooth.priority = QualityPriority::kFramerate;
  EXPECT_FALSE(SelectQuality(500'000, 1920, 1080, smooth)
                   .meets_preference_floor);
  QualityPreference ultra;
  ultra.max_height = 2160;
  ultra.max_fps = 30;
  ultra.max_bitrate_bps = 30'000'000;
  ultra.priority = QualityPriority::kResolution;
  EXPECT_FALSE(SelectQuality(30'000'000, 1920, 1080, ultra)
                   .meets_preference_floor);
}

TEST(QualityLadderTest, BacklogPressureLeavesAnUnstrugglingEncoderAlone) {
  EXPECT_EQ(ApplyEncodeBacklogPressure(6'000'000, 0), 6'000'000u);
}

TEST(QualityLadderTest, BacklogPressureNeverIncreasesTheTarget) {
  uint32_t previous = 6'000'000;
  for (uint32_t pressure = 1; pressure <= 24; ++pressure) {
    const uint32_t current = ApplyEncodeBacklogPressure(6'000'000, pressure);
    EXPECT_LE(current, previous);
    EXPECT_LE(current, 6'000'000u);
    EXPECT_GE(current, kMinVideoBitrateBps);
    previous = current;
  }
}

TEST(QualityLadderTest, BacklogPressureNeverDropsBelowTheMinimumFloor) {
  EXPECT_EQ(ApplyEncodeBacklogPressure(400'000, 12), kMinVideoBitrateBps);
  EXPECT_EQ(ApplyEncodeBacklogPressure(400'000, 24), kMinVideoBitrateBps);
}

TEST(QualityLadderTest, BacklogPressureLeavesATargetBelowTheFloorAlone) {
  // A fresh path reports targets below the floor; there is nothing left to
  // discount, and the result must never be raised above the target.
  EXPECT_EQ(ApplyEncodeBacklogPressure(34'167, 3), 34'167u);
  EXPECT_EQ(ApplyEncodeBacklogPressure(kMinVideoBitrateBps, 12),
            kMinVideoBitrateBps);
}

TEST(QualityLadderTest, BacklogPressureRespectsTheMinimumQualityFloor) {
  // Sustained local backlog discounts the bitrate target, but a capable source
  // remains at the 1080p floor rather than descending to a sub-1080 rung.
  const QualitySelection unpressured = SelectQuality(6'000'000, 1920, 1080);
  EXPECT_STREQ(unpressured.id, "1080p30");

  const uint32_t pressured_bitrate =
      ApplyEncodeBacklogPressure(6'000'000, 9);
  const QualitySelection pressured =
      SelectQuality(pressured_bitrate, 1920, 1080);
  EXPECT_STREQ(pressured.id, unpressured.id);
  EXPECT_EQ(pressured.height, kMinimumVideoHeight);
}

TEST(QualityLadderTest, UncappedPreferenceTightenedForRelayDoesNotRequireRelayCeilingAsFloor) {
  QualityPreference preference;
  preference.max_height = 0;
  preference.max_fps = 0;
  preference.max_bitrate_bps = 0;
  preference = NormalizeQualityPreference(preference);
  EXPECT_FALSE(preference.enforce_bitrate_floor);

  preference.max_fps = EffectiveMaxFps(preference.max_fps, /*direct=*/false);
  preference.max_bitrate_bps =
      EffectiveBitrateCap(preference.max_bitrate_bps, 0, /*direct=*/false);
  EXPECT_EQ(preference.max_fps, 0);
  EXPECT_EQ(preference.max_bitrate_bps, kPerPeerVideoBitrateBps);

  const QualitySelection low_bw =
      SelectQuality(4'000'000, 1920, 1080, preference);
  EXPECT_TRUE(low_bw.meets_preference_floor);
  EXPECT_EQ(low_bw.fps, 15);
}

TEST(QualityLadderTest, LowBandwidthCongestionHonorsMaxHeightAndAvoids4k) {
  QualityPreference cap1080;
  cap1080.max_height = 1080;
  cap1080.max_fps = 30;
  cap1080.priority = QualityPriority::kFramerate;
  const QualitySelection congested_1080 =
      SelectQuality(691'000, 3840, 2160, cap1080);
  EXPECT_STREQ(congested_1080.id, "1080p30");
  EXPECT_EQ(congested_1080.width, 1920);
  EXPECT_EQ(congested_1080.height, 1080);

  QualityPreference native_pref;
  native_pref.max_height = 0;
  native_pref.max_fps = 30;
  const QualitySelection congested_native =
      SelectQuality(691'000, 3840, 2160, native_pref);
  EXPECT_STREQ(congested_native.id, "1080p30");
  EXPECT_EQ(congested_native.width, 1920);
  EXPECT_EQ(congested_native.height, 1080);

  QualityPreference saver;
  saver.max_height = 1080;
  saver.max_fps = 15;
  const QualitySelection congested_saver =
      SelectQuality(691'000, 3840, 2160, saver);
  EXPECT_STREQ(congested_saver.id, "1080p15");
  EXPECT_EQ(congested_saver.width, 1920);
  EXPECT_EQ(congested_saver.height, 1080);
  EXPECT_EQ(congested_saver.fps, 15);

  // High-BWE native 1440p remains unaffected.
  QualityPreference qhd;
  qhd.max_height = 0;
  qhd.max_fps = 60;
  const QualitySelection qhd60 = SelectQuality(15'000'000, 2560, 1440, qhd);
  EXPECT_STREQ(qhd60.id, "1440p60");
  EXPECT_EQ(qhd60.width, 2560);
  EXPECT_EQ(qhd60.height, 1440);
}

}  // namespace
}  // namespace imcodes::rd
