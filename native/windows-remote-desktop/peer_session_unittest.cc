#include "third_party/imcodes_remote_desktop/peer_session.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "api/audio_codecs/builtin_audio_decoder_factory.h"
#include "api/audio_codecs/builtin_audio_encoder_factory.h"
#include "api/create_modular_peer_connection_factory.h"
#include "api/data_channel_interface.h"
#include "api/enable_media.h"
#include "api/jsep.h"
#include "api/make_ref_counted.h"
#include "api/peer_connection_interface.h"
#include "api/video_codecs/builtin_video_decoder_factory.h"
#include "gtest/gtest.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "rtc_base/ssl_adapter.h"
#include "rtc_base/thread.h"
#include "rtc_base/win32_socket_init.h"
#include "test/create_test_environment.h"
#include "third_party/imcodes_remote_desktop/common/data_channel_constants.h"
#include "third_party/imcodes_remote_desktop/common/loopback_audio_device_module.h"
#include "third_party/imcodes_remote_desktop/display_capture.h"
#include "third_party/imcodes_remote_desktop/mf_h264_encoder.h"

#include <mfapi.h>
#include <mferror.h>
#include <cstring>
#include "api/video/encoded_image.h"
#include "api/video/i420_buffer.h"
#include "api/video/video_codec_constants.h"
#include "modules/video_coding/include/video_codec_interface.h"
#include "third_party/imcodes_remote_desktop/quality_ladder.h"

namespace imcodes::rd {

class PeerSessionTestAccessor {
 public:
  static bool ApplyQualityForTest(PeerSession& session,
                                  const common::QualitySelection& selection) {
    return session.ApplyQuality(selection);
  }
  static void SetClosedForTest(PeerSession& session, bool closed) {
    session.closed_ = closed;
  }
  static void SetLastFailureForTest(PeerSession& session,
                                    std::string source,
                                    std::string detail) {
    session.last_failure_source_ = std::move(source);
    session.last_failure_detail_ = std::move(detail);
  }
  static const std::string& LastFailureSourceForTest(
      const PeerSession& session) {
    return session.last_failure_source_;
  }
  static const std::string& LastFailureDetailForTest(
      const PeerSession& session) {
    return session.last_failure_detail_;
  }
  static std::shared_ptr<PeerSession> CreateReadySession(
      int64_t expires_at_ms,
      int64_t lease_expires_at_ms,
      InputArbiter* input,
      ClipboardSequence clipboard_sequence,
      ReadClipboardText read_clipboard_text,
      std::function<common::TransportTime()> now_clock,
      std::vector<Json::Value>* sent_control_frames,
      const char* mode = kControlMode,
      int input_epoch = 1,
      AudioEnabledCallback on_audio_enabled_changed = {},
      bool layout_acknowledged = true,
      RequestUnlock request_unlock = {},
      bool channels_ready = true,
      std::vector<Json::Value>* emitted_signals = nullptr,
      common::TransportSessionLimits limits = WindowsDefaultTransportLimits(),
      const char* session_id = "session-1",
      bool skip_initial_channels = false) {
    Authority authority;
    authority.request_id = "req-1";
    authority.session_id = session_id;
    authority.capability = "0123456789abcdef0123456789abcdef0123456789a";
    authority.mode = mode;
    authority.input_epoch = input_epoch;
    authority.daemon_generation = 1;
    authority.route_generation = 1;
    authority.expires_at_ms = expires_at_ms;
    authority.lease_expires_at_ms = lease_expires_at_ms;

    DisplayInfo display;
    display.id = "display-1";
    display.label = "Primary";
    display.primary = true;
    display.width = 1920;
    display.height = 1080;
    display.dpi_scale = 1.0;
    display.rotation_degrees = 0;

    auto session = PeerSession::Create(
        std::move(authority),
        /*factory=*/nullptr,
        {display},
        /*acquire_source=*/{},
        /*release_source=*/{},
        input,
        std::move(clipboard_sequence),
        std::move(read_clipboard_text),
        std::move(request_unlock),
        /*signaling_thread=*/nullptr,
        [emitted_signals](const Json::Value& value) {
          if (emitted_signals) emitted_signals->push_back(value);
        },
        std::move(on_audio_enabled_changed),
        std::move(limits));
    session->now_clock_ = std::move(now_clock);
    session->bypass_webrtc_for_testing_ = true;
    session->emit_transport_terminal_ = true;
    session->send_control_override_ =
        [sent_control_frames](const std::string& raw) {
          Json::Value parsed;
          if (!ParseJson(raw, &parsed)) return false;
          sent_control_frames->push_back(std::move(parsed));
          return true;
        };

    const common::TransportTime start_time = session->NowTransportTime();
    EXPECT_TRUE(session->transport_core_.Start(
        session->CommonAuthority(session->authority_), start_time));
    EXPECT_TRUE(session->transport_core_.SetRemoteDescriptionReady(
        session->CallbackStamp()));
    EXPECT_TRUE(session->transport_core_.SetLocalIceEmissionReady(
        session->CallbackStamp()));
    EXPECT_TRUE(session->transport_core_.OnPeerConnectionState(
        session->CallbackStamp(), common::PeerConnectionState::kConnected,
        start_time));
    for (const auto channel : {common::DataChannelKind::kControl,
                               common::DataChannelKind::kKeyboard,
                               common::DataChannelKind::kPointer}) {
      if (skip_initial_channels) {
        continue;
      }
      if (!channels_ready && channel == common::DataChannelKind::kPointer) {
        continue;
      }
      EXPECT_TRUE(session->transport_core_.OnDataChannelState(
          session->CallbackStamp(), channel, common::DataChannelState::kOpen));
    }
    session->layout_acknowledged_ = layout_acknowledged;
    if (!skip_initial_channels && layout_acknowledged && channels_ready &&
        std::string(mode) == kControlMode) {
      EXPECT_TRUE(session->InputReady());
    }
    EXPECT_EQ(session->ChannelsReady(),
              skip_initial_channels ? false : channels_ready);
    return session;
  }

  static bool VideoActivatedForTest(const PeerSession& session) {
    return session.video_activated_;
  }

  static void HandleChannelStateForTest(PeerSession& session,
                                        const std::string& label) {
    session.HandleChannelState(label);
  }

  static bool InputReady(const PeerSession& session) {
    return session.InputReady();
  }
  static void SetDisplaysForTest(PeerSession& session,
                                 std::vector<DisplayInfo> displays,
                                 size_t selected_display = 0,
                                 bool layout_acknowledged = true) {
    session.displays_ = std::move(displays);
    session.selected_display_ = selected_display;
    session.selection_required_ = false;
    session.layout_acknowledged_ = layout_acknowledged;
    session.RefreshCommonTopology();
  }
  static void HandlePointerForTest(PeerSession& session,
                                   const std::string& channel,
                                   const Json::Value& root) {
    session.HandlePointer(channel, root);
  }
  static void HandleKeyboardForTest(PeerSession& session,
                                    const std::string& channel,
                                    const Json::Value& root) {
    session.HandleKeyboard(channel, root);
  }

  static bool ChannelsReady(const PeerSession& session) {
    return session.ChannelsReady();
  }

  static void ReceiveControlData(PeerSession& session,
                                 const Json::Value& root,
                                 const char* channel = kControlChannel) {
    session.HandleData(channel, webrtc::DataBuffer(WriteJson(root)));
  }

  static const std::optional<int>& ClipboardSyncEpoch(
      const PeerSession& session) {
    return session.clipboard_sync_input_epoch_;
  }

  static uint32_t ViewerBitrateCeiling(const PeerSession& session) {
    return session.viewer_bitrate_ceiling_bps_;
  }

  static bool AudioEnabled(const PeerSession& session) {
    return session.audio_enabled_;
  }

  static void AttachPeerForTest(
      PeerSession& session,
      webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer) {
    session.peer_ = std::move(peer);
  }

  static void DetachPeerForTest(PeerSession& session) {
    if (session.peer_) {
      session.peer_->Close();
      session.peer_ = nullptr;
    }
  }

  static bool SetDirectPathForTest(PeerSession& session, bool direct) {
    return session.transport_core_.OnTransportPath(
        session.CallbackStamp(), direct ? common::TransportPath::kDirect
                                        : common::TransportPath::kRelay);
  }

  static bool UpdateQualityTargetForTest(PeerSession& session,
                                         uint32_t bitrate_bps,
                                         uint32_t width,
                                         uint32_t height) {
    return session.transport_core_.UpdateQualityTarget(
        session.CallbackStamp(),
        common::QualityTarget{bitrate_bps, {width, height}});
  }

  static void SyncCaptureFrameRateForTest(PeerSession& session) {
    session.SyncCaptureFrameRate();
  }

  static void AttachSourceForTest(
      PeerSession& session,
      std::unique_ptr<common::NativeVideoSourceLease> source) {
    session.source_ = std::move(source);
  }

  static bool StallHwFallbackAttempted(const PeerSession& session) {
    return session.stall_hw_fallback_attempted_for_episode_;
  }

  static std::shared_ptr<PeerSession> CreateWithCaptureForTest(
      webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory,
      std::vector<DisplayInfo> displays,
      AcquireSource acquire_source,
      ReleaseSource release_source,
      InputArbiter* input,
      std::function<common::TransportTime()> now_clock,
      std::vector<Json::Value>* sent_control_frames) {
    Authority authority;
    authority.request_id = "req-ext-recovery";
    authority.session_id = "session-ext-recovery";
    authority.capability = "0123456789abcdef0123456789abcdef0123456789a";
    authority.mode = kControlMode;
    authority.input_epoch = 1;
    authority.daemon_generation = 1;
    authority.route_generation = 1;
    authority.expires_at_ms = 60'000;
    authority.lease_expires_at_ms = 30'000;

    auto session = PeerSession::Create(
        std::move(authority),
        std::move(factory),
        std::move(displays),
        std::move(acquire_source),
        std::move(release_source),
        input,
        []() -> DWORD { return 1; },
        [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
        {},
        /*signaling_thread=*/nullptr,
        [](const Json::Value&) {},
        {},
        WindowsDefaultTransportLimits());
    session->now_clock_ = std::move(now_clock);
    session->bypass_webrtc_for_testing_ = true;
    session->emit_transport_terminal_ = true;
    session->send_control_override_ =
        [sent_control_frames](const std::string& raw) {
          Json::Value parsed;
          if (!ParseJson(raw, &parsed)) return false;
          sent_control_frames->push_back(std::move(parsed));
          return true;
        };
    const common::TransportTime start_time = session->NowTransportTime();
    EXPECT_TRUE(session->transport_core_.Start(
        session->CommonAuthority(session->authority_), start_time));
    EXPECT_TRUE(session->transport_core_.SetRemoteDescriptionReady(
        session->CallbackStamp()));
    EXPECT_TRUE(session->transport_core_.SetLocalIceEmissionReady(
        session->CallbackStamp()));
    EXPECT_TRUE(session->transport_core_.OnPeerConnectionState(
        session->CallbackStamp(), common::PeerConnectionState::kConnected,
        start_time));
    for (const auto channel : {common::DataChannelKind::kControl,
                               common::DataChannelKind::kKeyboard,
                               common::DataChannelKind::kPointer}) {
      EXPECT_TRUE(session->transport_core_.OnDataChannelState(
          session->CallbackStamp(), channel, common::DataChannelState::kOpen));
    }
    session->layout_acknowledged_ = true;
    return session;
  }

  static bool SelectionRequired(const PeerSession& session) {
    return session.selection_required_;
  }

  static int LayoutRevision(const PeerSession& session) {
    return session.layout_revision_;
  }

  static size_t SelectedDisplayIndex(const PeerSession& session) {
    return session.selected_display_;
  }

  static std::string CurrentSourceIdentity(const PeerSession& session) {
    return session.source_ ? std::string(session.source_->source_identity())
                           : std::string{};
  }

  static ExternalDisplayTarget ActiveExternalTarget(
      const PeerSession& session) {
    return session.ActiveExternalTarget();
  }

  static void SetExternalInputTargetForTest(
      PeerSession& session,
      std::optional<ExternalDisplayTarget> target) {
    session.active_external_input_target_ = std::move(target);
  }

  static bool HasActiveExternalInputTarget(const PeerSession& session) {
    return session.active_external_input_target_.has_value();
  }

  static std::optional<std::string> PendingExternalDisplayId(
      const PeerSession& session) {
    return session.pending_external_display_id_;
  }

  static bool SelectDisplayForTest(PeerSession& session,
                                   const std::string& id) {
    return session.SelectDisplay(id);
  }
};

namespace {

Json::Value BaseControlFrame(uint64_t sequence, const char* kind) {
  Json::Value root(Json::objectValue);
  root["type"] = kControlType;
  root["protocolVersion"] = kProtocolVersion;
  root["sessionId"] = "session-1";
  root["sequence"] = Json::UInt64(sequence);
  root["layoutRevision"] = 1;
  root["inputEpoch"] = 1;
  root["kind"] = kind;
  return root;
}

TEST(PeerSessionTest, SetClipboardSyncToggleStartsAndStopsOnControlChannel) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  std::atomic<DWORD> clip_seq{10};
  std::string clip_text = "copied-once";
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;

  auto session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      [&clip_seq]() -> DWORD { return clip_seq.load(); },
      [&clip_text](DWORD) -> std::optional<std::u16string> {
        return std::u16string(clip_text.begin(), clip_text.end());
      },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames);

  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());
  EXPECT_TRUE(session->Tick(clock_ms));
  EXPECT_TRUE(sent_frames.empty());

  Json::Value enable = BaseControlFrame(1, kSetClipboardSyncKind);
  enable["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, enable);
  ASSERT_TRUE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());
  EXPECT_EQ(*PeerSessionTestAccessor::ClipboardSyncEpoch(*session), 1);

  // Baseline capture does not emit immediately; next clipboard sequence change does.
  clock_ms += 300;
  EXPECT_TRUE(session->Tick(clock_ms));
  EXPECT_TRUE(sent_frames.empty());

  clip_seq.store(11);
  clock_ms += 300;
  EXPECT_TRUE(session->Tick(clock_ms));
  ASSERT_EQ(sent_frames.size(), 1u);
  EXPECT_EQ(sent_frames[0]["type"].asString(), kClipboardUpdateType);
  EXPECT_EQ(sent_frames[0]["text"].asString(), "copied-once");
  EXPECT_EQ(sent_frames[0]["inputEpoch"].asInt(), 1);

  Json::Value disable = BaseControlFrame(2, kSetClipboardSyncKind);
  disable["enabled"] = false;
  PeerSessionTestAccessor::ReceiveControlData(*session, disable);
  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());

  clip_seq.store(12);
  clip_text = "after-disable";
  clock_ms += 300;
  EXPECT_TRUE(session->Tick(clock_ms));
  EXPECT_EQ(sent_frames.size(), 1u);
}

TEST(PeerSessionTest,
     RejectsMalformedSetClipboardSyncAndForeignEnabledFieldOnOtherKinds) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;

  auto session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames);

  const uint32_t initial_ceiling =
      PeerSessionTestAccessor::ViewerBitrateCeiling(*session);
  EXPECT_EQ(initial_ceiling, kPerPeerVideoBitrateBps);

  // Regression guard for Round-2 P0 #4: non-clipboard-sync control kinds
  // (including set_quality_preference, which runs before ValidateInputBase)
  // must reject any trailing "enabled" field without mutating session state.
  Json::Value polluted_quality = BaseControlFrame(1, "set_quality_preference");
  polluted_quality["maxHeight"] = 720;
  polluted_quality["maxFps"] = 15;
  polluted_quality["maxBitrateBps"] = kMaxViewerVideoBitrateBps;
  polluted_quality["priority"] = "framerate";
  polluted_quality["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, polluted_quality);
  EXPECT_EQ(PeerSessionTestAccessor::ViewerBitrateCeiling(*session),
            initial_ceiling);
  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());
  EXPECT_TRUE(sent_frames.empty());

  // Positive control: the exact same set_quality_preference frame WITHOUT
  // "enabled" succeeds through HandleData and updates viewer bitrate ceiling.
  Json::Value clean_quality = BaseControlFrame(2, "set_quality_preference");
  clean_quality["maxHeight"] = 720;
  clean_quality["maxFps"] = 15;
  clean_quality["maxBitrateBps"] = kLegacyMaxViewerVideoBitrateBps;
  clean_quality["priority"] = "framerate";
  PeerSessionTestAccessor::ReceiveControlData(*session, clean_quality);
  EXPECT_EQ(PeerSessionTestAccessor::ViewerBitrateCeiling(*session),
            kLegacyMaxViewerVideoBitrateBps);
  ASSERT_EQ(sent_frames.size(), 1u);
  EXPECT_EQ(sent_frames.back()["type"].asString(), kQualityType);

  // Unlimited preference stays bitrate-capped on non-direct routes and unlocks only on direct.
  Json::Value unlimited = BaseControlFrame(2, "set_quality_preference");
  unlimited["maxHeight"] = 0;
  unlimited["maxFps"] = 0;
  unlimited["maxBitrateBps"] = 0;
  unlimited["priority"] = "balanced";
  PeerSessionTestAccessor::ReceiveControlData(*session, unlimited);
  EXPECT_EQ(PeerSessionTestAccessor::ViewerBitrateCeiling(*session),
            kPerPeerVideoBitrateBps);
  ASSERT_EQ(sent_frames.size(), 2u);
  EXPECT_EQ(sent_frames.back()["type"].asString(), kQualityType);

  Json::Value polluted_keepalive = BaseControlFrame(3, kKeepaliveKind);
  polluted_keepalive["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, polluted_keepalive);
  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());

  Json::Value non_bool_sync = BaseControlFrame(3, kSetClipboardSyncKind);
  non_bool_sync["enabled"] = "true";
  PeerSessionTestAccessor::ReceiveControlData(*session, non_bool_sync);
  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());

  Json::Value missing_enabled = BaseControlFrame(3, kSetClipboardSyncKind);
  PeerSessionTestAccessor::ReceiveControlData(*session, missing_enabled);
  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());
}

TEST(PeerSessionTest,
     TickAbortsClipboardUpdateWhenClockCrossesLeaseDuringRead) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  std::atomic<DWORD> clip_seq{20};
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;

  // Lease expires at 10'500 while route deadline stays valid through 60'000.
  auto session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/10'500, &input,
      [&clip_seq]() -> DWORD { return clip_seq.load(); },
      [&clock_ms, &clip_seq](DWORD) -> std::optional<std::u16string> {
        if (clip_seq.load() > 20) {
          // Simulate clipboard read blocking across lease expiry boundary.
          clock_ms = 10'500;
        }
        return std::u16string(u"late-clipboard-secret");
      },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames);

  Json::Value enable = BaseControlFrame(1, kSetClipboardSyncKind);
  enable["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, enable);
  ASSERT_TRUE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());

  // First tick seeds observer at seq 20 before lease expiry (10'000 < 10'500).
  EXPECT_TRUE(session->Tick(clock_ms));
  EXPECT_TRUE(sent_frames.empty());

  // Next poll enters at 10'300 (< 10'500), reads at seq 21, and clock_ms
  // advances to 10'500 during ReadClipboardText. SendClipboardUpdate must
  // re-sample wall clock and drop the update rather than emitting it.
  clip_seq.store(21);
  clock_ms = 10'300;
  (void)session->Tick(clock_ms);
  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());
  EXPECT_TRUE(sent_frames.empty());
}

TEST(PeerSessionTest,
     SetAudioAcceptedInBothViewAndControlModesAndResetsOnClose) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;
  std::vector<bool> callback_events;

  // View-only session (input_epoch == 0, !InputReady()) MUST allow set_audio.
  auto view_session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kViewMode, /*input_epoch=*/0,
      [&callback_events](bool enabled) { callback_events.push_back(enabled); });

  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*view_session));
  Json::Value view_enable = BaseControlFrame(1, kSetAudioKind);
  view_enable["inputEpoch"] = 0;
  view_enable["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*view_session, view_enable);
  EXPECT_TRUE(PeerSessionTestAccessor::AudioEnabled(*view_session));
  ASSERT_EQ(callback_events.size(), 1u);
  EXPECT_TRUE(callback_events[0]);

  // Duplicate enabled=true does not emit duplicate refcount updates.
  Json::Value dup_enable = BaseControlFrame(2, kSetAudioKind);
  dup_enable["inputEpoch"] = 0;
  dup_enable["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*view_session, dup_enable);
  EXPECT_EQ(callback_events.size(), 1u);

  // Explicit Close must reset audio once and notify callback(false).
  view_session->Close("stopped_by_controller");
  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*view_session));
  ASSERT_EQ(callback_events.size(), 2u);
  EXPECT_FALSE(callback_events[1]);

  // Control session enables audio, keeps it across SetMode(control -> view),
  // and releases cleanly when destroyed.
  callback_events.clear();
  {
    auto control_session = PeerSessionTestAccessor::CreateReadySession(
        /*expires_at_ms=*/60'000,
        /*lease_expires_at_ms=*/30'000, &input,
        []() -> DWORD { return 1; },
        [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, /*input_epoch=*/1,
        [&callback_events](bool enabled) {
          callback_events.push_back(enabled);
        });

    Json::Value ctrl_enable = BaseControlFrame(1, kSetAudioKind);
    ctrl_enable["enabled"] = true;
    PeerSessionTestAccessor::ReceiveControlData(*control_session, ctrl_enable);
    EXPECT_TRUE(PeerSessionTestAccessor::AudioEnabled(*control_session));
    ASSERT_EQ(callback_events.size(), 1u);
    EXPECT_TRUE(callback_events[0]);

    Authority drop_control = control_session->authority();
    drop_control.mode = kViewMode;
    drop_control.input_epoch = 2;
    EXPECT_TRUE(control_session->SetMode(drop_control, "user_selected"));
    EXPECT_TRUE(PeerSessionTestAccessor::AudioEnabled(*control_session));
    EXPECT_EQ(callback_events.size(), 1u);
  }
  ASSERT_EQ(callback_events.size(), 2u);
  EXPECT_FALSE(callback_events[1]);
}

TEST(PeerSessionTest,
     RejectsMalformedSetAudioAndForeignEnabledFieldOnOtherKinds) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;
  std::vector<bool> callback_events;

  auto session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kViewMode, /*input_epoch=*/0,
      [&callback_events](bool enabled) { callback_events.push_back(enabled); });

  Json::Value missing_enabled = BaseControlFrame(1, kSetAudioKind);
  missing_enabled["inputEpoch"] = 0;
  PeerSessionTestAccessor::ReceiveControlData(*session, missing_enabled);
  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*session));

  Json::Value string_enabled = BaseControlFrame(1, kSetAudioKind);
  string_enabled["inputEpoch"] = 0;
  string_enabled["enabled"] = "true";
  PeerSessionTestAccessor::ReceiveControlData(*session, string_enabled);
  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*session));

  Json::Value extra_display = BaseControlFrame(1, kSetAudioKind);
  extra_display["inputEpoch"] = 0;
  extra_display["enabled"] = true;
  extra_display["displayId"] = "display-1";
  PeerSessionTestAccessor::ReceiveControlData(*session, extra_display);
  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*session));

  Json::Value extra_unknown = BaseControlFrame(1, kSetAudioKind);
  extra_unknown["inputEpoch"] = 0;
  extra_unknown["enabled"] = true;
  extra_unknown["bogus"] = 1;
  PeerSessionTestAccessor::ReceiveControlData(*session, extra_unknown);
  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*session));

  Json::Value wrong_channel = BaseControlFrame(1, kSetAudioKind);
  wrong_channel["inputEpoch"] = 0;
  wrong_channel["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, wrong_channel,
                                              kKeyboardChannel);
  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*session));
  EXPECT_TRUE(callback_events.empty());

  // Sequence 1 was never consumed by rejected messages, so sequence 1 still
  // succeeds when well-formed.
  Json::Value valid = BaseControlFrame(1, kSetAudioKind);
  valid["inputEpoch"] = 0;
  valid["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, valid);
  EXPECT_TRUE(PeerSessionTestAccessor::AudioEnabled(*session));
  ASSERT_EQ(callback_events.size(), 1u);
}

TEST(PeerSessionTest,
     AcceptsSetAudioAcrossLayoutRevisionMismatchWhileKeepingOtherControlsStrict) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;
  std::vector<bool> callback_events;

  auto session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kControlMode, /*input_epoch=*/1,
      [&callback_events](bool enabled) { callback_events.push_back(enabled); });

  // Pre-topology set_audio with layoutRevision=0 (while layout_revision_==1)
  // must succeed.
  Json::Value rev_zero = BaseControlFrame(1, kSetAudioKind);
  rev_zero["layoutRevision"] = 0;
  rev_zero["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, rev_zero);
  EXPECT_TRUE(PeerSessionTestAccessor::AudioEnabled(*session));
  ASSERT_EQ(callback_events.size(), 1u);
  EXPECT_TRUE(callback_events[0]);

  // Stale/in-flight positive layoutRevision mismatch must also succeed.
  Json::Value rev_stale = BaseControlFrame(2, kSetAudioKind);
  rev_stale["layoutRevision"] = 99;
  rev_stale["enabled"] = false;
  PeerSessionTestAccessor::ReceiveControlData(*session, rev_stale);
  EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*session));
  ASSERT_EQ(callback_events.size(), 2u);
  EXPECT_FALSE(callback_events[1]);

  // Negative, non-int, wrong sessionId, and stale/future inputEpoch must still
  // be rejected without consuming sequence 3.
  for (const auto& [field, bad_value] : std::vector<std::pair<const char*, Json::Value>>{
           {"layoutRevision", Json::Value(-1)},
           {"layoutRevision", Json::Value("1")},
           {"layoutRevision", Json::Value(true)},
           {"sessionId", Json::Value("wrong-session")},
           {"inputEpoch", Json::Value(0)},
           {"inputEpoch", Json::Value(2)},
       }) {
    Json::Value bad = BaseControlFrame(3, kSetAudioKind);
    bad[field] = bad_value;
    bad["enabled"] = true;
    PeerSessionTestAccessor::ReceiveControlData(*session, bad);
    EXPECT_FALSE(PeerSessionTestAccessor::AudioEnabled(*session));
    EXPECT_EQ(callback_events.size(), 2u);
  }

  // Sequence 3 was not consumed by rejected attempts and now enables audio.
  Json::Value seq3 = BaseControlFrame(3, kSetAudioKind);
  seq3["layoutRevision"] = 0;
  seq3["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, seq3);
  EXPECT_TRUE(PeerSessionTestAccessor::AudioEnabled(*session));
  ASSERT_EQ(callback_events.size(), 3u);
  EXPECT_TRUE(callback_events[2]);

  // Replayed/non-monotonic sequence must still be rejected.
  Json::Value replay = BaseControlFrame(3, kSetAudioKind);
  replay["layoutRevision"] = 1;
  replay["enabled"] = false;
  PeerSessionTestAccessor::ReceiveControlData(*session, replay);
  EXPECT_TRUE(PeerSessionTestAccessor::AudioEnabled(*session));
  EXPECT_EQ(callback_events.size(), 3u);

  // Other control/layout commands still strictly enforce layoutRevision == 1.
  Json::Value bad_clip_sync = BaseControlFrame(4, kSetClipboardSyncKind);
  bad_clip_sync["layoutRevision"] = 0;
  bad_clip_sync["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, bad_clip_sync);
  EXPECT_FALSE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());

  Json::Value good_clip_sync = BaseControlFrame(4, kSetClipboardSyncKind);
  good_clip_sync["layoutRevision"] = 1;
  good_clip_sync["enabled"] = true;
  PeerSessionTestAccessor::ReceiveControlData(*session, good_clip_sync);
  ASSERT_TRUE(PeerSessionTestAccessor::ClipboardSyncEpoch(*session).has_value());
  EXPECT_EQ(*PeerSessionTestAccessor::ClipboardSyncEpoch(*session), 1);

  sent_frames.clear();
  Json::Value bad_frame_presented = BaseControlFrame(5, "frame_presented");
  bad_frame_presented["layoutRevision"] = 0;
  bad_frame_presented["displayId"] = "display-1";
  bad_frame_presented["frameWidth"] = 1920;
  bad_frame_presented["frameHeight"] = 1080;
  PeerSessionTestAccessor::ReceiveControlData(*session, bad_frame_presented);
  EXPECT_TRUE(sent_frames.empty());
}

TEST(PeerSessionTest,
     LoopbackAudioTrackNegotiatesWithModernAndVideoOnlyOffers) {
  webrtc::WinsockInitializer winsock;
  ASSERT_EQ(winsock.error(), 0);
  webrtc::InitializeSSL();
  auto network_thread = webrtc::Thread::CreateWithSocketServer();
  auto worker_thread = webrtc::Thread::Create();
  auto signaling_thread = webrtc::Thread::Create();
  ASSERT_TRUE(network_thread->Start());
  ASSERT_TRUE(worker_thread->Start());
  ASSERT_TRUE(signaling_thread->Start());

  auto buffer = std::make_shared<AudioLoopbackBuffer>();
  auto adm = webrtc::make_ref_counted<LoopbackAudioDeviceModule>(buffer);
  webrtc::PeerConnectionFactoryDependencies deps;
  deps.network_thread = network_thread.get();
  deps.worker_thread = worker_thread.get();
  deps.signaling_thread = signaling_thread.get();
  deps.env = webrtc::CreateTestEnvironment();
  deps.adm = adm;
  deps.audio_encoder_factory = webrtc::CreateBuiltinAudioEncoderFactory();
  deps.audio_decoder_factory = webrtc::CreateBuiltinAudioDecoderFactory();
  deps.video_encoder_factory = std::make_unique<MfH264EncoderFactory>("test");
  deps.video_decoder_factory = webrtc::CreateBuiltinVideoDecoderFactory();
  webrtc::EnableMedia(deps);
  auto factory = webrtc::CreateModularPeerConnectionFactory(std::move(deps));
  ASSERT_NE(factory, nullptr);

  struct DummyPCObserver : public webrtc::PeerConnectionObserver {
    void OnSignalingChange(
        webrtc::PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(
        webrtc::scoped_refptr<webrtc::DataChannelInterface>) override {}
    void OnIceGatheringChange(
        webrtc::PeerConnectionInterface::IceGatheringState) override {}
    void OnIceCandidate(const webrtc::IceCandidate*) override {}
  };

  auto create_answer_for_offer = [&](bool include_audio_in_offer,
                                     std::string* out_answer_sdp) {
    DummyPCObserver viewer_obs;
    DummyPCObserver worker_obs;
    webrtc::PeerConnectionInterface::RTCConfiguration cfg;
    cfg.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
    cfg.bundle_policy =
        webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;

    auto viewer =
        factory->CreatePeerConnectionOrError(
            cfg, webrtc::PeerConnectionDependencies(&viewer_obs));
    auto worker =
        factory->CreatePeerConnectionOrError(
            cfg, webrtc::PeerConnectionDependencies(&worker_obs));
    ASSERT_TRUE(viewer.ok());
    ASSERT_TRUE(worker.ok());

    webrtc::RtpTransceiverInit recvonly_init;
    recvonly_init.direction = webrtc::RtpTransceiverDirection::kRecvOnly;
    ASSERT_TRUE(
        viewer.value()->AddTransceiver(webrtc::MediaType::VIDEO, recvonly_init).ok());
    if (include_audio_in_offer) {
      ASSERT_TRUE(
          viewer.value()->AddTransceiver(webrtc::MediaType::AUDIO, recvonly_init).ok());
    }

    auto audio_source = factory->CreateAudioSource(MakeDesktopAudioOptions());
    ASSERT_NE(audio_source, nullptr);
    auto audio_track =
        factory->CreateAudioTrack("imcodes-audio", audio_source.get());
    ASSERT_NE(audio_track, nullptr);
    audio_track->set_enabled(false);
    ASSERT_TRUE(
        worker.value()->AddTrack(audio_track, {"imcodes-remote-desktop"}).ok());

    struct OfferCb : public webrtc::CreateSessionDescriptionObserver {
      std::mutex mu;
      std::condition_variable cv;
      bool done = false;
      std::string sdp;
      void OnSuccess(webrtc::SessionDescriptionInterface* desc) override {
        std::unique_ptr<webrtc::SessionDescriptionInterface> owned(desc);
        std::lock_guard<std::mutex> lock(mu);
        if (owned) owned->ToString(&sdp);
        done = true;
        cv.notify_all();
      }
      void OnFailure(webrtc::RTCError) override {
        std::lock_guard<std::mutex> lock(mu);
        done = true;
        cv.notify_all();
      }
    };
    struct SetCb : public webrtc::SetRemoteDescriptionObserverInterface {
      std::mutex mu;
      std::condition_variable cv;
      bool done = false;
      bool ok = false;
      void OnSetRemoteDescriptionComplete(webrtc::RTCError err) override {
        std::lock_guard<std::mutex> lock(mu);
        ok = err.ok();
        done = true;
        cv.notify_all();
      }
    };

    auto offer_cb = webrtc::make_ref_counted<OfferCb>();
    viewer.value()->CreateOffer(
        offer_cb.get(),
        webrtc::PeerConnectionInterface::RTCOfferAnswerOptions());
    {
      std::unique_lock<std::mutex> lock(offer_cb->mu);
      ASSERT_TRUE(offer_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                        [&] { return offer_cb->done; }));
    }
    ASSERT_FALSE(offer_cb->sdp.empty());

    webrtc::SdpParseError parse_err;
    auto offer = webrtc::CreateSessionDescription(webrtc::SdpType::kOffer,
                                                  offer_cb->sdp, &parse_err);
    ASSERT_NE(offer, nullptr);
    auto set_cb = webrtc::make_ref_counted<SetCb>();
    worker.value()->SetRemoteDescription(std::move(offer), set_cb);
    {
      std::unique_lock<std::mutex> lock(set_cb->mu);
      ASSERT_TRUE(set_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                      [&] { return set_cb->done; }));
      ASSERT_TRUE(set_cb->ok);
    }

    auto ans_cb = webrtc::make_ref_counted<OfferCb>();
    worker.value()->CreateAnswer(
        ans_cb.get(), webrtc::PeerConnectionInterface::RTCOfferAnswerOptions());
    {
      std::unique_lock<std::mutex> lock(ans_cb->mu);
      ASSERT_TRUE(ans_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                      [&] { return ans_cb->done; }));
    }
    *out_answer_sdp = ans_cb->sdp;
    worker.value()->Close();
    viewer.value()->Close();
  };

  std::string modern_answer;
  create_answer_for_offer(/*include_audio_in_offer=*/true, &modern_answer);
  EXPECT_NE(modern_answer.find("m=audio "), std::string::npos);
  EXPECT_NE(modern_answer.find("opus/48000/2"), std::string::npos);

  // Older viewer offering only m=video must still negotiate cleanly!
  std::string legacy_answer;
  create_answer_for_offer(/*include_audio_in_offer=*/false, &legacy_answer);
  EXPECT_NE(legacy_answer.find("m=video "), std::string::npos);
  EXPECT_EQ(legacy_answer.find("m=audio "), std::string::npos);

  factory = nullptr;
  signaling_thread->Stop();
  worker_thread->Stop();
  network_thread->Stop();
  webrtc::CleanupSSL();
}

TEST(PeerSessionTest,
     UnlockAcceptedBeforeFramePresentedWhenControllingAndRejectedWithoutControl) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;
  int unlock_calls = 0;

  auto control_session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kControlMode, /*input_epoch=*/1, {},
      /*layout_acknowledged=*/false,
      [&unlock_calls]() {
        ++unlock_calls;
        return true;
      });
  ASSERT_FALSE(PeerSessionTestAccessor::InputReady(*control_session));
  ASSERT_TRUE(PeerSessionTestAccessor::ChannelsReady(*control_session));

  Json::Value unlock_before_frame = BaseControlFrame(1, "unlock");
  PeerSessionTestAccessor::ReceiveControlData(*control_session,
                                              unlock_before_frame);
  EXPECT_EQ(unlock_calls, 1);
  EXPECT_TRUE(sent_frames.empty());

  auto unready_channels_session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kControlMode, /*input_epoch=*/1, {},
      /*layout_acknowledged=*/false,
      [&unlock_calls]() {
        ++unlock_calls;
        return true;
      },
      /*channels_ready=*/false);
  ASSERT_FALSE(
      PeerSessionTestAccessor::ChannelsReady(*unready_channels_session));
  PeerSessionTestAccessor::ReceiveControlData(*unready_channels_session,
                                              BaseControlFrame(1, "unlock"));
  EXPECT_EQ(unlock_calls, 1);
  ASSERT_EQ(sent_frames.size(), 1u);
  EXPECT_EQ(sent_frames[0]["type"].asString(), kControlRejectedType);
  EXPECT_EQ(sent_frames[0]["kind"].asString(), "unlock");
  EXPECT_EQ(sent_frames[0]["reason"].asString(), kRejectNotPermitted);

  sent_frames.clear();
  auto view_session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kViewMode, /*input_epoch=*/0, {},
      /*layout_acknowledged=*/false,
      [&unlock_calls]() {
        ++unlock_calls;
        return true;
      });
  ASSERT_FALSE(PeerSessionTestAccessor::InputReady(*view_session));
  Json::Value view_unlock = BaseControlFrame(1, "unlock");
  view_unlock["inputEpoch"] = 0;
  PeerSessionTestAccessor::ReceiveControlData(*view_session, view_unlock);
  EXPECT_EQ(unlock_calls, 1);
  ASSERT_EQ(sent_frames.size(), 1u);
  EXPECT_EQ(sent_frames[0]["type"].asString(), kControlRejectedType);
  EXPECT_EQ(sent_frames[0]["kind"].asString(), "unlock");
  EXPECT_EQ(sent_frames[0]["reason"].asString(), kRejectNotPermitted);
}

TEST(PeerSessionTest,
     SmokeTestsLiveDxgiCaptureIntoMfH264ZeroCopyAndShieldFallback) {
  wchar_t enabled[8] = {};
  const DWORD len = GetEnvironmentVariableW(
      L"IMCODES_RUN_D3D11_GPU_SMOKE", enabled, std::size(enabled));
  if (len == 0 || len >= std::size(enabled) || enabled[0] != L'1') {
    GTEST_SKIP() << "set IMCODES_RUN_D3D11_GPU_SMOKE=1 on Windows GPU node";
  }

  ASSERT_TRUE(SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_FULL)));
  struct MfShutdownGuard {
    ~MfShutdownGuard() { MFShutdown(); }
  } mf_guard;

  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  const std::vector<DisplayInfo> displays = EnumerateDisplays();
  ASSERT_FALSE(displays.empty());
  const DisplayInfo& selected = displays.front();

  auto source =
      DxgiDesktopSource::Create(selected, CaptureFallback::kDesktopGdi);
  ASSERT_TRUE(source);

  class LiveGpuSmokeSink final
      : public webrtc::VideoSinkInterface<webrtc::VideoFrame>,
        public webrtc::EncodedImageCallback {
   public:
    explicit LiveGpuSmokeSink(const DisplayInfo& display)
        : encoder_(true, "live-d3d11-gpu-smoke") {
      webrtc::VideoCodec codec{};
      codec.codecType = webrtc::kVideoCodecH264;
      codec.width = display.width;
      codec.height = display.height;
      codec.startBitrate = 6000;
      codec.minBitrate = 350;
      codec.maxBitrate = 12000;
      codec.maxFramerate = 30;
      codec.numberOfSimulcastStreams = 1;
      codec.mode = webrtc::VideoCodecMode::kScreensharing;
      codec.active = true;
      EXPECT_EQ(encoder_.RegisterEncodeCompleteCallback(this),
                WEBRTC_VIDEO_CODEC_OK);
      EXPECT_EQ(
          encoder_.InitEncode(
              &codec, webrtc::VideoEncoder::Settings(
                          webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
          WEBRTC_VIDEO_CODEC_OK);
    }

    ~LiveGpuSmokeSink() override { encoder_.Release(); }

    void OnFrame(const webrtc::VideoFrame& frame) override {
      std::lock_guard<std::mutex> lock(mutex_);
      const int64_t ts =
          next_ts_us_ == 0 ? 33'333 : next_ts_us_ + 33'333;
      next_ts_us_ = ts;
      webrtc::VideoFrame paced = webrtc::VideoFrame::Builder()
          .set_video_frame_buffer(frame.video_frame_buffer())
          .set_timestamp_us(ts)
          .set_rtp_timestamp(static_cast<uint32_t>(ts / 1000 * 90))
          .build();
      if (frame.video_frame_buffer()->type() ==
          webrtc::VideoFrameBuffer::Type::kNative) {
        ++native_frames_received;
      } else {
        ++i420_frames_received;
      }
      encoder_.Encode(paced, nullptr);
    }

    Result OnEncodedImage(const webrtc::EncodedImage& image,
                          const webrtc::CodecSpecificInfo*) override {
      encoded_frames.fetch_add(1);
      if (image.IsKey()) keyframe_seen.store(true);
      encoded_bytes.fetch_add(image.size());
      return Result(Result::OK);
    }

    void OnFrameDropped(uint32_t, int, bool) override {}

    MfH264RuntimeDiagnostics Diagnostics() const {
      return encoder_.GetRuntimeDiagnostics();
    }

    std::atomic<int> native_frames_received{0};
    std::atomic<int> i420_frames_received{0};
    std::atomic<int> encoded_frames{0};
    std::atomic<bool> keyframe_seen{false};
    std::atomic<size_t> encoded_bytes{0};

   private:
    std::mutex mutex_;
    MfH264Encoder encoder_;
    int64_t next_ts_us_ = 0;
  };

  LiveGpuSmokeSink sink(selected);
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());
  source->SetTargetFps(30);
  source->Start();

  HWND stimulus = CreateWindowExW(
      WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE, L"STATIC", L"",
      WS_POPUP | WS_VISIBLE, selected.desktop_rect.left + 8,
      selected.desktop_rect.top + 8, 48, 48, nullptr, nullptr,
      GetModuleHandleW(nullptr), nullptr);
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::seconds(8);
  int step = 0;
  while (sink.encoded_frames.load() < 5 &&
         std::chrono::steady_clock::now() < deadline) {
    if (stimulus) {
      SetWindowPos(stimulus, HWND_TOPMOST,
                   selected.desktop_rect.left + 8 + ((step++ % 8) * 4),
                   selected.desktop_rect.top + 8, 48, 48,
                   SWP_NOACTIVATE | SWP_SHOWWINDOW);
      RedrawWindow(stimulus, nullptr, nullptr,
                   RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN);
      GdiFlush();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(40));
  }
  const MfH264RuntimeDiagnostics active_diag = sink.Diagnostics();

  // Exercise privacy shield transition on the live source + encoder.
  source->EngagePrivacyShield();
  const auto shield_deadline =
      std::chrono::steady_clock::now() + std::chrono::seconds(3);
  const int initial_i420 = sink.i420_frames_received.load();
  while (sink.i420_frames_received.load() == initial_i420 &&
         std::chrono::steady_clock::now() < shield_deadline) {
    if (stimulus) {
      SetWindowPos(stimulus, HWND_TOPMOST,
                   selected.desktop_rect.left + 8 + ((step++ % 8) * 4),
                   selected.desktop_rect.top + 8, 48, 48,
                   SWP_NOACTIVATE | SWP_SHOWWINDOW);
      GdiFlush();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(40));
  }
  source->ReleasePrivacyShield();
  if (stimulus) DestroyWindow(stimulus);

  source->Stop();
  source->RemoveSink(&sink);

  const MfH264RuntimeDiagnostics final_diag = sink.Diagnostics();
  RecordProperty("smoke_hardware", active_diag.hardware);
  RecordProperty("smoke_zero_copy_active", active_diag.d3d11_zero_copy_active);
  RecordProperty("smoke_zero_copy_frames",
                 static_cast<int>(active_diag.d3d11_zero_copy_frames));
  RecordProperty("smoke_native_frames_rx", sink.native_frames_received.load());
  RecordProperty("smoke_i420_frames_rx", sink.i420_frames_received.load());
  RecordProperty("smoke_encoded_frames", sink.encoded_frames.load());
  RecordProperty("smoke_cpu_fallback_after_shield",
                 static_cast<int>(final_diag.cpu_fallback_frames));

  EXPECT_GT(sink.encoded_frames.load(), 0);
  EXPECT_GT(sink.encoded_bytes.load(), 0u);
  EXPECT_TRUE(sink.keyframe_seen.load());
  if (source->native_dxgi_frames() > 0) {
    EXPECT_GT(sink.native_frames_received.load(), 0);
    if (active_diag.d3d11_zero_copy_active) {
      EXPECT_GT(active_diag.d3d11_zero_copy_frames, 0u);
    }
  }
}

TEST(PeerSessionTest,
     SetQualityPreferenceEmitsImmediateQualityUpdateOnControlChannel) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;

  auto session = PeerSessionTestAccessor::CreateReadySession(
      /*expires_at_ms=*/60'000,
      /*lease_expires_at_ms=*/30'000, &input,
      []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames);

  Json::Value pref = BaseControlFrame(1, "set_quality_preference");
  pref["maxHeight"] = 0;
  pref["maxFps"] = 240;
  pref["maxBitrateBps"] = 0;
  pref["priority"] = "balanced";
  PeerSessionTestAccessor::ReceiveControlData(*session, pref);

  ASSERT_FALSE(sent_frames.empty());
  const Json::Value& quality = sent_frames.back();
  EXPECT_EQ(quality["type"].asString(), kQualityType);
  EXPECT_TRUE(quality.isMember("encoderClass"));
}

TEST(PeerSessionTest,
     SyncCaptureFrameRateUsesPreferenceCeilingAcrossLowBweAndRampUp) {
  webrtc::WinsockInitializer winsock;
  ASSERT_EQ(winsock.error(), 0);
  webrtc::InitializeSSL();
  auto network_thread = webrtc::Thread::CreateWithSocketServer();
  auto worker_thread = webrtc::Thread::Create();
  auto signaling_thread = webrtc::Thread::Create();
  ASSERT_TRUE(network_thread->Start());
  ASSERT_TRUE(worker_thread->Start());
  ASSERT_TRUE(signaling_thread->Start());

  auto buffer = std::make_shared<AudioLoopbackBuffer>();
  auto adm = webrtc::make_ref_counted<LoopbackAudioDeviceModule>(buffer);
  webrtc::PeerConnectionFactoryDependencies deps;
  deps.network_thread = network_thread.get();
  deps.worker_thread = worker_thread.get();
  deps.signaling_thread = signaling_thread.get();
  deps.env = webrtc::CreateTestEnvironment();
  deps.adm = adm;
  deps.audio_encoder_factory = webrtc::CreateBuiltinAudioEncoderFactory();
  deps.audio_decoder_factory = webrtc::CreateBuiltinAudioDecoderFactory();
  deps.video_encoder_factory = std::make_unique<MfH264EncoderFactory>("test");
  deps.video_decoder_factory = webrtc::CreateBuiltinVideoDecoderFactory();
  webrtc::EnableMedia(deps);
  auto factory = webrtc::CreateModularPeerConnectionFactory(std::move(deps));
  ASSERT_NE(factory, nullptr);

  struct DummyPCObserver : public webrtc::PeerConnectionObserver {
    void OnSignalingChange(
        webrtc::PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(
        webrtc::scoped_refptr<webrtc::DataChannelInterface>) override {}
    void OnIceGatheringChange(
        webrtc::PeerConnectionInterface::IceGatheringState) override {}
    void OnIceCandidate(const webrtc::IceCandidate*) override {}
  };
  {
    DummyPCObserver pc_obs;
    webrtc::PeerConnectionInterface::RTCConfiguration cfg;
    cfg.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
    cfg.bundle_policy =
        webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;
    auto peer = factory->CreatePeerConnectionOrError(
        cfg, webrtc::PeerConnectionDependencies(&pc_obs));
    ASSERT_TRUE(peer.ok());

    DisplayInfo display;
    display.id = "display-1";
    display.label = "Primary";
    display.primary = true;
    display.width = 2560;
    display.height = 1440;
    display.dpi_scale = 1.0;
    display.rotation_degrees = 0;
    auto video_source = DxgiDesktopSource::Create(display);
    ASSERT_NE(video_source, nullptr);
    webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface> track_source(
        video_source.get());
    auto video_track =
        factory->CreateVideoTrack(track_source, "imcodes-remote-desktop");
    ASSERT_NE(video_track, nullptr);
    auto added =
        peer.value()->AddTrack(video_track, {"imcodes-remote-desktop"});
    ASSERT_TRUE(added.ok());
    auto sender = added.value();

    InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                       []() { return true; });
    int64_t clock_ms = 10'000;
    std::vector<Json::Value> sent_frames;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        /*expires_at_ms=*/60'000,
        /*lease_expires_at_ms=*/30'000, &input,
        []() -> DWORD { return 1; },
        [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames);
    PeerSessionTestAccessor::AttachPeerForTest(*session, peer.value());

    signaling_thread->BlockingCall([&] {
      ASSERT_TRUE(PeerSessionTestAccessor::SetDirectPathForTest(*session, true));

      // Viewer asks for 240 fps while BWE starts at a low 6 Mbps rung
      // (1080p30): libwebrtc sender max_framerate must stay at the 240 fps
      // preference ceiling instead of pinning at 30 fps.
      Json::Value pref_240 = BaseControlFrame(1, "set_quality_preference");
      pref_240["maxHeight"] = 0;
      pref_240["maxFps"] = 240;
      pref_240["maxBitrateBps"] = 0;
      pref_240["priority"] = "balanced";
      PeerSessionTestAccessor::ReceiveControlData(*session, pref_240);
      ASSERT_TRUE(PeerSessionTestAccessor::UpdateQualityTargetForTest(
          *session, 6'000'000, 2560, 1440));
      PeerSessionTestAccessor::SyncCaptureFrameRateForTest(*session);

      auto params_low = sender->GetParameters();
      ASSERT_FALSE(params_low.encodings.empty());
      ASSERT_TRUE(params_low.encodings[0].max_framerate.has_value());
      EXPECT_DOUBLE_EQ(*params_low.encodings[0].max_framerate, 240.0);

      // Lowering preference caps sender max_framerate to 60 fps immediately.
      Json::Value pref_60 = BaseControlFrame(2, "set_quality_preference");
      pref_60["maxHeight"] = 0;
      pref_60["maxFps"] = 60;
      pref_60["maxBitrateBps"] = 0;
      pref_60["priority"] = "balanced";
      PeerSessionTestAccessor::ReceiveControlData(*session, pref_60);
      auto params_60 = sender->GetParameters();
      ASSERT_TRUE(params_60.encodings[0].max_framerate.has_value());
      EXPECT_DOUBLE_EQ(*params_60.encodings[0].max_framerate, 60.0);

      // Raising preference back to unlimited (0) on direct unlocks 240 fps
      // even if quality selection ramps via ApplyQuality.
      Json::Value pref_unlim = BaseControlFrame(3, "set_quality_preference");
      pref_unlim["maxHeight"] = 0;
      pref_unlim["maxFps"] = 0;
      pref_unlim["maxBitrateBps"] = 0;
      pref_unlim["priority"] = "balanced";
      PeerSessionTestAccessor::ReceiveControlData(*session, pref_unlim);
      ASSERT_TRUE(PeerSessionTestAccessor::UpdateQualityTargetForTest(
          *session, 45'000'000, 2560, 1440));
      auto params_unlim = sender->GetParameters();
      ASSERT_TRUE(params_unlim.encodings[0].max_framerate.has_value());
      EXPECT_DOUBLE_EQ(*params_unlim.encodings[0].max_framerate, 240.0);

      PeerSessionTestAccessor::DetachPeerForTest(*session);
    });
  }
  factory = nullptr;
  signaling_thread->Stop();
  worker_thread->Stop();
  network_thread->Stop();
  webrtc::CleanupSSL();
}

class FakeVideoSourceLease final : public common::NativeVideoSourceLease {
 public:
  bool Start() override { return true; }
  bool WaitForFirstFrame(std::chrono::milliseconds) override { return true; }
  webrtc::VideoTrackSourceInterface* source() const noexcept override {
    return nullptr;
  }
  std::string_view display_id() const noexcept override { return "display-1"; }
  std::string_view source_identity() const noexcept override {
    return "display-1";
  }
  common::PixelSize encoded_pixels() const noexcept override {
    return {1920, 1080};
  }
  std::uint64_t captured_frames() const noexcept override {
    return frames.load();
  }
  std::uint64_t dropped_frames() const noexcept override { return 0; }
  bool protected_content_masked() const noexcept override { return false; }
  std::string diagnostics_summary() const override {
    return "capture=dxgi;resets=0;fails=0;hr=0x0";
  }

  std::atomic<std::uint64_t> frames{1};
};

TEST(PeerSessionTest, SplitsWireTerminalReasonsAndEmitsDiagForSubReasons) {
  struct Case {
    webrtc::PeerConnectionInterface::PeerConnectionState pc_state;
    const char* expected_wire;
    const char* expected_sub_reason;
  };
  const Case cases[] = {
      {webrtc::PeerConnectionInterface::PeerConnectionState::kClosed,
       "peer_failed", "peer_failed"},
      {webrtc::PeerConnectionInterface::PeerConnectionState::kFailed,
       "peer_failed", "peer_failed"},
  };
  for (const Case& item : cases) {
    InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                       []() { return true; });
    int64_t clock_ms = 10'000;
    std::vector<Json::Value> sent_frames;
    std::vector<Json::Value> emitted_signals;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        60'000, 30'000, &input, []() -> DWORD { return 1; },
        [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, 1, {}, true, {}, true, &emitted_signals);

    session->OnIceGatheringChange(
        webrtc::PeerConnectionInterface::IceGatheringState::kIceGatheringComplete);
    session->OnConnectionChange(item.pc_state);
    if (!session->closed()) {
      clock_ms = 35'000;
      EXPECT_FALSE(session->Tick(clock_ms));
    }

    auto term_it = std::find_if(
        emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
          return v["type"].asString() == kTerminalType;
        });
    ASSERT_NE(term_it, emitted_signals.end());
    if (item.pc_state ==
        webrtc::PeerConnectionInterface::PeerConnectionState::kClosed) {
      EXPECT_EQ((*term_it)["reason"].asString(), item.expected_wire);
      EXPECT_NE((*term_it)["detail"].asString().find(
                    std::string("subReason=") + item.expected_sub_reason),
                std::string::npos);
    } else {
      EXPECT_EQ((*term_it)["reason"].asString(), "lease_expired");
    }
    EXPECT_TRUE(std::any_of(
        emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
          return v["type"].asString() == kWorkerDiagType &&
                 v["event"].asString() == "peer_connection_state";
        }));
  }

  // Authority expiration maps to "authority_expired", never invalid "route_expired".
  {
    InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                       []() { return true; });
    int64_t clock_ms = 10'000;
    std::vector<Json::Value> sent_frames;
    std::vector<Json::Value> emitted_signals;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        20'000, 20'000, &input, []() -> DWORD { return 1; },
        [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, 1, {}, true, {}, true, &emitted_signals);
    clock_ms = 21'000;
    EXPECT_FALSE(session->Tick(clock_ms));
    auto term_it = std::find_if(
        emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
          return v["type"].asString() == kTerminalType;
        });
    ASSERT_NE(term_it, emitted_signals.end());
    EXPECT_EQ((*term_it)["reason"].asString(), "authority_expired");
    EXPECT_NE((*term_it)["detail"].asString().find("subReason=authority_expired"),
              std::string::npos);
  }
}

TEST(PeerSessionTest, MediaStallMidRecoverySurvivesTransientOcuContentionAndTerminatesAt20s) {
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;
  std::vector<Json::Value> emitted_signals;
  auto session = PeerSessionTestAccessor::CreateReadySession(
      120'000, 60'000, &input, []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kControlMode, 1, {}, true, {}, true, &emitted_signals);

  auto fake_source = std::make_unique<FakeVideoSourceLease>();
  auto* raw_source = fake_source.get();
  PeerSessionTestAccessor::AttachSourceForTest(*session, std::move(fake_source));

  // Initial sample sets baseline at t=10s.
  session->HandleMediaStats(0, true, 0);
  EXPECT_FALSE(session->closed());

  // At 8.5s stall with new captured frames: emits keyframe warning, does NOT close.
  clock_ms = 18'500;
  raw_source->frames.store(5);
  session->HandleMediaStats(0, true, 0);
  EXPECT_FALSE(session->closed());
  EXPECT_TRUE(std::any_of(
      emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
        return v["type"].asString() == kWorkerDiagType &&
               v["event"].asString() == "media_stall_warning";
      }));

  // Without an active hardware encoder for this session, 14.5s emits
  // media_stall_keyframe_retry (never faking a HW->SW switch or poisoning
  // process-wide hardware encoding).
  clock_ms = 24'500;
  raw_source->frames.store(8);
  session->HandleMediaStats(0, true, 0);
  EXPECT_FALSE(session->closed());
  EXPECT_TRUE(PeerSessionTestAccessor::StallHwFallbackAttempted(*session));
  EXPECT_TRUE(MfH264Encoder::IsHardwareEncoderAllowedForProcess());
  EXPECT_TRUE(std::any_of(
      emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
        return v["type"].asString() == kWorkerDiagType &&
               v["event"].asString() == "media_stall_keyframe_retry" &&
               v["wasHardware"].asBool() == false &&
               v["switchedToSoftware"].asBool() == false;
      }));

  // Outbound bytes advance at 16s: resets stall recovery state cleanly!
  clock_ms = 26'000;
  raw_source->frames.store(10);
  session->HandleMediaStats(0, true, 4096);
  EXPECT_FALSE(session->closed());
  EXPECT_FALSE(PeerSessionTestAccessor::StallHwFallbackAttempted(*session));

  // Transient disconnect followed by recovery must NOT pollute later stall source.
  session->OnIceConnectionChange(
      webrtc::PeerConnectionInterface::IceConnectionState::kIceConnectionDisconnected);
  session->OnConnectionChange(
      webrtc::PeerConnectionInterface::PeerConnectionState::kDisconnected);
  session->OnIceConnectionChange(
      webrtc::PeerConnectionInterface::IceConnectionState::kIceConnectionConnected);
  session->OnConnectionChange(
      webrtc::PeerConnectionInterface::PeerConnectionState::kConnected);

  // Establish post-reconnect media stats baseline (OnPeerConnectionState(kConnected)
  // resets media progress state so the reconnected peer gets a fresh stall budget).
  clock_ms = 26'500;
  raw_source->frames.store(11);
  session->HandleMediaStats(0, true, 4096);
  EXPECT_FALSE(session->closed());

  // Now stall cleanly past the 20s threshold: closes with wire peer_failed +
  // subReason=media_stalled + src=transport.media_stall + ice=connected!
  clock_ms = 47'000;
  raw_source->frames.store(15);
  session->HandleMediaStats(0, true, 4096);
  EXPECT_TRUE(session->closed());
  auto term_it = std::find_if(
      emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
        return v["type"].asString() == kTerminalType;
      });
  ASSERT_NE(term_it, emitted_signals.end());
  EXPECT_EQ((*term_it)["reason"].asString(), "peer_failed");
  EXPECT_NE((*term_it)["detail"].asString().find("subReason=media_stalled"),
            std::string::npos);
  EXPECT_NE((*term_it)["detail"].asString().find("src=transport.media_stall"),
            std::string::npos);
  EXPECT_NE((*term_it)["detail"].asString().find("ice=connected"),
            std::string::npos);
  EXPECT_NE((*term_it)["detail"].asString().find("cap=capture=dxgi"),
            std::string::npos);
}

TEST(PeerSessionTest, IceConnectionStateAndPreTerminalSnapshotSurviveTickCleanup) {
  webrtc::InitializeSSL();
  auto network_thread = webrtc::Thread::CreateWithSocketServer();
  auto worker_thread = webrtc::Thread::Create();
  auto signaling_thread = webrtc::Thread::Create();
  ASSERT_TRUE(network_thread->Start());
  ASSERT_TRUE(worker_thread->Start());
  ASSERT_TRUE(signaling_thread->Start());

  auto buffer = std::make_shared<AudioLoopbackBuffer>();
  auto adm = webrtc::make_ref_counted<LoopbackAudioDeviceModule>(buffer);
  webrtc::PeerConnectionFactoryDependencies deps;
  deps.network_thread = network_thread.get();
  deps.worker_thread = worker_thread.get();
  deps.signaling_thread = signaling_thread.get();
  deps.env = webrtc::CreateTestEnvironment();
  deps.adm = adm;
  deps.audio_encoder_factory = webrtc::CreateBuiltinAudioEncoderFactory();
  deps.audio_decoder_factory = webrtc::CreateBuiltinAudioDecoderFactory();
  deps.video_encoder_factory = std::make_unique<MfH264EncoderFactory>("test");
  deps.video_decoder_factory = webrtc::CreateBuiltinVideoDecoderFactory();
  webrtc::EnableMedia(deps);
  auto factory = webrtc::CreateModularPeerConnectionFactory(std::move(deps));
  ASSERT_NE(factory, nullptr);

  struct DummyPCObserver : public webrtc::PeerConnectionObserver {
    void OnSignalingChange(
        webrtc::PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(
        webrtc::scoped_refptr<webrtc::DataChannelInterface>) override {}
    void OnIceGatheringChange(
        webrtc::PeerConnectionInterface::IceGatheringState) override {}
    void OnIceCandidate(const webrtc::IceCandidate*) override {}
  };
  {
    DummyPCObserver pc_obs;
    webrtc::PeerConnectionInterface::RTCConfiguration cfg;
    cfg.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
    auto peer = factory->CreatePeerConnectionOrError(
        cfg, webrtc::PeerConnectionDependencies(&pc_obs));
    ASSERT_TRUE(peer.ok());

    webrtc::DataChannelInit pointer_init;
    pointer_init.ordered = false;
    pointer_init.maxRetransmits = 0;
    auto dc_pointer =
        peer.value()->CreateDataChannelOrError(kPointerChannel, &pointer_init);
    ASSERT_TRUE(dc_pointer.ok());

    InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                       []() { return true; });
    int64_t clock_ms = 10'000;
    std::vector<Json::Value> sent_frames;
    std::vector<Json::Value> emitted_signals;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        120'000, 60'000, &input, []() -> DWORD { return 1; },
        [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, 1, {}, true, {}, false, &emitted_signals);

    // Register a real DataChannelInterface (pointer channel starts unopened when
    // channels_ready=false, so OnDataChannel accepts kConnecting cleanly).
    session->OnDataChannel(dc_pointer.value());
    auto fake_source = std::make_unique<FakeVideoSourceLease>();
    auto* raw_source = fake_source.get();
    PeerSessionTestAccessor::AttachSourceForTest(*session, std::move(fake_source));

    session->OnIceGatheringChange(
        webrtc::PeerConnectionInterface::IceGatheringState::kIceGatheringComplete);
    session->OnIceConnectionChange(
        webrtc::PeerConnectionInterface::IceConnectionState::kIceConnectionFailed);
    session->OnIceConnectionChange(
        webrtc::PeerConnectionInterface::IceConnectionState::kIceConnectionConnected);
    session->OnConnectionChange(
        webrtc::PeerConnectionInterface::PeerConnectionState::kConnected);

    // Arm media watchdog at 10s, advance frames, then trigger media stall via Tick().
    session->HandleMediaStats(0, true, 1024);
    clock_ms = 15'000;
    raw_source->frames.store(12);
    session->HandleMediaStats(0, true, 1024);
    clock_ms = 32'000;
    EXPECT_FALSE(session->Tick(clock_ms));
    EXPECT_TRUE(session->closed());

    auto term_it = std::find_if(
        emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
          return v["type"].asString() == kTerminalType;
        });
    ASSERT_NE(term_it, emitted_signals.end());
    EXPECT_EQ((*term_it)["reason"].asString(), "peer_failed");
    const std::string detail = (*term_it)["detail"].asString();
    EXPECT_NE(detail.find("subReason=media_stalled"), std::string::npos);
    EXPECT_NE(detail.find("src=transport.media_stall"), std::string::npos);
    EXPECT_NE(detail.find("ice=connected"), std::string::npos);
    EXPECT_NE(detail.find("iceGather=complete"), std::string::npos);
    // Live DataChannel summary must be snapshotted BEFORE CloseDataChannel clears it.
    EXPECT_NE(detail.find(std::string("ch=") + kPointerChannel + "="),
              std::string::npos);
    EXPECT_EQ(detail.find("ch=none"), std::string::npos);

    EXPECT_TRUE(std::any_of(
        emitted_signals.begin(), emitted_signals.end(), [](const Json::Value& v) {
          return v["type"].asString() == kWorkerDiagType &&
                 v["event"].asString() == "ice_connection_state" &&
                 v["iceState"].asString() == "failed";
        }));

    peer.value()->Close();
  }
  factory = nullptr;
  signaling_thread->Stop();
  worker_thread->Stop();
  network_thread->Stop();
  webrtc::CleanupSSL();
}

namespace {

class MinimalSyncH264Transform final : public IMFTransform {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IMFTransform) {
      *ppv = static_cast<IMFTransform*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG next = --refs_;
    if (next == 0) delete this;
    return next;
  }
  HRESULT STDMETHODCALLTYPE GetStreamLimits(DWORD*, DWORD*, DWORD*,
                                            DWORD*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetStreamCount(DWORD* in_c, DWORD* out_c) override {
    if (in_c) *in_c = 1;
    if (out_c) *out_c = 1;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetStreamIDs(DWORD, DWORD*, DWORD, DWORD*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetInputStreamInfo(DWORD,
                                               MFT_INPUT_STREAM_INFO* info) override {
    if (!info) return E_POINTER;
    *info = {};
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetOutputStreamInfo(
      DWORD,
      MFT_OUTPUT_STREAM_INFO* info) override {
    if (!info) return E_POINTER;
    *info = {};
    info->cbSize = 4096;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetAttributes(IMFAttributes** attrs) override {
    if (!attrs) return E_POINTER;
    Microsoft::WRL::ComPtr<IMFAttributes> created;
    HRESULT hr = MFCreateAttributes(&created, 4);
    if (FAILED(hr)) return hr;
    created->SetUINT32(MF_TRANSFORM_ASYNC, FALSE);
    created->SetUINT32(MF_SA_D3D11_AWARE, FALSE);
    *attrs = created.Detach();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetInputStreamAttributes(DWORD,
                                                     IMFAttributes**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetOutputStreamAttributes(DWORD,
                                                      IMFAttributes**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE DeleteInputStream(DWORD) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE AddInputStreams(DWORD, DWORD*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetInputAvailableType(DWORD,
                                                  DWORD,
                                                  IMFMediaType**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetOutputAvailableType(DWORD,
                                                   DWORD,
                                                   IMFMediaType**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetInputType(DWORD, IMFMediaType*, DWORD) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE SetOutputType(DWORD, IMFMediaType*, DWORD) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetInputCurrentType(DWORD,
                                                IMFMediaType**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetOutputCurrentType(DWORD,
                                                 IMFMediaType**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetInputStatus(DWORD, DWORD* flags) override {
    if (flags) *flags = MFT_INPUT_STATUS_ACCEPT_DATA;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetOutputStatus(DWORD* flags) override {
    if (flags) *flags = has_output_ ? MFT_OUTPUT_STATUS_SAMPLE_READY : 0;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE SetOutputBounds(LONGLONG, LONGLONG) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE ProcessEvent(DWORD, IMFMediaEvent*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE ProcessMessage(MFT_MESSAGE_TYPE,
                                           ULONG_PTR) override {
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE ProcessInput(DWORD, IMFSample*, DWORD) override {
    has_output_ = true;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE ProcessOutput(DWORD,
                                          DWORD count,
                                          MFT_OUTPUT_DATA_BUFFER* samples,
                                          DWORD* status) override {
    if (status) *status = 0;
    if (!has_output_ || count == 0 || !samples || !samples[0].pSample) {
      return MF_E_TRANSFORM_NEED_MORE_INPUT;
    }
    has_output_ = false;
    Microsoft::WRL::ComPtr<IMFMediaBuffer> buf;
    if (FAILED(samples[0].pSample->GetBufferByIndex(0, &buf)) || !buf) {
      return E_FAIL;
    }
    BYTE* dst = nullptr;
    DWORD max_len = 0;
    if (FAILED(buf->Lock(&dst, &max_len, nullptr)) || max_len < 5) {
      return E_FAIL;
    }
    static constexpr BYTE kFakeIdr[5] = {0x00, 0x00, 0x00, 0x01, 0x65};
    std::memcpy(dst, kFakeIdr, sizeof(kFakeIdr));
    buf->Unlock();
    buf->SetCurrentLength(sizeof(kFakeIdr));
    return S_OK;
  }

 private:
  std::atomic<ULONG> refs_{1};
  bool has_output_ = false;
};

class MinimalEncodedCallback final : public webrtc::EncodedImageCallback {
 public:
  Result OnEncodedImage(const webrtc::EncodedImage&,
                        const webrtc::CodecSpecificInfo*) override {
    return Result(Result::OK);
  }
  void OnFrameDropped(uint32_t, int, bool) override {}
};

webrtc::VideoCodec MakePeerTestH264Codec() {
  webrtc::VideoCodec codec{};
  codec.codecType = webrtc::kVideoCodecH264;
  codec.width = 1280;
  codec.height = 720;
  codec.maxFramerate = 30;
  codec.startBitrate = 2'000;
  codec.maxBitrate = 5'000;
  codec.minBitrate = 300;
  return codec;
}

webrtc::VideoFrame MakeBlackPeerTestFrame(int64_t ts_us, uint32_t rtp_ts) {
  auto buf = webrtc::I420Buffer::Create(1280, 720);
  webrtc::I420Buffer::SetBlack(buf.get());
  return webrtc::VideoFrame::Builder()
      .set_video_frame_buffer(buf)
      .set_timestamp_us(ts_us)
      .set_rtp_timestamp(rtp_ts)
      .build();
}

std::vector<Json::Value> FilterWorkerDiags(const std::vector<Json::Value>& out,
                                           const std::string& event) {
  std::vector<Json::Value> matches;
  for (const auto& v : out) {
    if (v["type"].asString() == kWorkerDiagType &&
        v["event"].asString() == event) {
      matches.push_back(v);
    }
  }
  return matches;
}

}  // namespace

TEST(PeerSessionTest,
     StallSoftwareFallbackReportsPendingThenConfirmedFailedOrUnconfirmed) {
  ASSERT_TRUE(SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_FULL)));
  const webrtc::VideoEncoder::Settings enc_settings(
      webrtc::VideoEncoder::Capabilities(false), 2, 1200);
  const webrtc::VideoCodec codec = MakePeerTestH264Codec();
  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  auto noop_seq = []() -> DWORD { return 1; };
  auto noop_clip = [](DWORD) -> std::optional<std::u16string> {
    return std::nullopt;
  };

  // Case 1: 14s stall requests fallback ("pending", switchedToSoftware=false),
  // and session closes with NO subsequent frame -> "unconfirmed".
  {
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform = [](bool,
                                   Microsoft::WRL::ComPtr<IMFTransform>* out) {
      Microsoft::WRL::ComPtr<MinimalSyncH264Transform> tx;
      tx.Attach(new MinimalSyncH264Transform());
      *out = tx;
      return true;
    };
    MfH264Encoder enc(/*prefer_hardware=*/true, "sess_stall_unconfirmed");
    enc.SetTestHooksForTest(hooks);
    MinimalEncodedCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(&codec, enc_settings), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_TRUE(enc.GetRuntimeDiagnostics().hardware);

    std::vector<Json::Value> sent_frames;
    std::vector<Json::Value> emitted;
    int64_t clock_ms = 10'000;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        120'000, 60'000, &input, noop_seq, noop_clip,
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, 1, {}, true, {}, true, &emitted,
        WindowsDefaultTransportLimits(), "sess_stall_unconfirmed");
    auto fake_source = std::make_unique<FakeVideoSourceLease>();
    auto* raw_source = fake_source.get();
    PeerSessionTestAccessor::AttachSourceForTest(*session,
                                                 std::move(fake_source));
    session->HandleMediaStats(0, true, 1024);

    clock_ms = 25'000;  // 15s >= kWindowsMediaStallEncoderFallbackMs (14s)
    raw_source->frames.store(12);
    session->HandleMediaStats(0, true, 1024);

    auto reqs = FilterWorkerDiags(emitted, "media_stall_encoder_fallback_requested");
    ASSERT_EQ(reqs.size(), 1u);
    EXPECT_TRUE(reqs[0]["wasHardware"].asBool());
    EXPECT_TRUE(reqs[0]["fallbackRequested"].asBool());
    EXPECT_FALSE(reqs[0]["switchedToSoftware"].asBool());
    EXPECT_EQ(reqs[0]["fallbackState"].asString(), "pending");
    EXPECT_TRUE(FilterWorkerDiags(emitted, "media_stall_encoder_fallback").empty());
    EXPECT_TRUE(enc.GetRuntimeDiagnostics().hardware);

    session->Close("stopped_by_controller", true, "controller.stop");
    auto unconf =
        FilterWorkerDiags(emitted, "media_stall_encoder_fallback_unconfirmed");
    ASSERT_EQ(unconf.size(), 1u);
    EXPECT_TRUE(unconf[0]["fallbackRequested"].asBool());
    EXPECT_FALSE(unconf[0]["switchedToSoftware"].asBool());
    EXPECT_EQ(unconf[0]["fallbackState"].asString(), "unconfirmed");
    EXPECT_TRUE(FilterWorkerDiags(emitted, "media_stall_encoder_fallback").empty());
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
  }

  // Case 2: 14s stall requests fallback ("pending"), next Encode() fails
  // software reconfiguration -> "failed" even if encoder is released before stats.
  {
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform = [](bool hardware,
                                   Microsoft::WRL::ComPtr<IMFTransform>* out) {
      if (!hardware) return false;
      Microsoft::WRL::ComPtr<MinimalSyncH264Transform> tx;
      tx.Attach(new MinimalSyncH264Transform());
      *out = tx;
      return true;
    };
    MfH264Encoder enc(/*prefer_hardware=*/true, "sess_stall_failed");
    enc.SetTestHooksForTest(hooks);
    MinimalEncodedCallback cb;
    ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc.InitEncode(&codec, enc_settings), WEBRTC_VIDEO_CODEC_OK);

    std::vector<Json::Value> sent_frames;
    std::vector<Json::Value> emitted;
    int64_t clock_ms = 10'000;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        120'000, 60'000, &input, noop_seq, noop_clip,
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, 1, {}, true, {}, true, &emitted,
        WindowsDefaultTransportLimits(), "sess_stall_failed");
    auto fake_source = std::make_unique<FakeVideoSourceLease>();
    auto* raw_source = fake_source.get();
    PeerSessionTestAccessor::AttachSourceForTest(*session,
                                                 std::move(fake_source));
    session->HandleMediaStats(0, true, 1024);

    clock_ms = 25'000;
    raw_source->frames.store(12);
    session->HandleMediaStats(0, true, 1024);
    ASSERT_EQ(
        FilterWorkerDiags(emitted, "media_stall_encoder_fallback_requested").size(),
        1u);
    EXPECT_TRUE(FilterWorkerDiags(emitted, "media_stall_encoder_fallback").empty());

    EXPECT_EQ(enc.Encode(MakeBlackPeerTestFrame(100'000, 0), nullptr),
              WEBRTC_VIDEO_CODEC_ERROR);
    EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);

    clock_ms = 26'000;
    session->HandleMediaStats(0, true, 1024);
    auto failed = FilterWorkerDiags(emitted, "media_stall_encoder_fallback_failed");
    ASSERT_EQ(failed.size(), 1u);
    EXPECT_TRUE(failed[0]["fallbackRequested"].asBool());
    EXPECT_FALSE(failed[0]["switchedToSoftware"].asBool());
    EXPECT_EQ(failed[0]["fallbackState"].asString(), "failed");
    EXPECT_TRUE(FilterWorkerDiags(emitted, "media_stall_encoder_fallback").empty());
    session->Close("stopped_by_controller", true, "controller.stop");
  }

  // Case 3: 14s stall requests fallback ("pending"), next Encode() succeeds
  // in switching ONLY target session to software -> "confirmed" once realized.
  {
    auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
    hooks->activate_transform = [](bool,
                                   Microsoft::WRL::ComPtr<IMFTransform>* out) {
      Microsoft::WRL::ComPtr<MinimalSyncH264Transform> tx;
      tx.Attach(new MinimalSyncH264Transform());
      *out = tx;
      return true;
    };
    MfH264Encoder enc_target(/*prefer_hardware=*/true, "sess_stall_confirmed");
    MfH264Encoder enc_other(/*prefer_hardware=*/true, "sess_healthy_concurrent");
    enc_target.SetTestHooksForTest(hooks);
    enc_other.SetTestHooksForTest(hooks);
    MinimalEncodedCallback cb;
    ASSERT_EQ(enc_target.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc_other.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc_target.InitEncode(&codec, enc_settings), WEBRTC_VIDEO_CODEC_OK);
    ASSERT_EQ(enc_other.InitEncode(&codec, enc_settings), WEBRTC_VIDEO_CODEC_OK);

    std::vector<Json::Value> sent_frames;
    std::vector<Json::Value> emitted;
    int64_t clock_ms = 10'000;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        120'000, 60'000, &input, noop_seq, noop_clip,
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, 1, {}, true, {}, true, &emitted,
        WindowsDefaultTransportLimits(), "sess_stall_confirmed");
    auto fake_source = std::make_unique<FakeVideoSourceLease>();
    auto* raw_source = fake_source.get();
    PeerSessionTestAccessor::AttachSourceForTest(*session,
                                                 std::move(fake_source));
    session->HandleMediaStats(0, true, 1024);

    clock_ms = 25'000;
    raw_source->frames.store(12);
    session->HandleMediaStats(0, true, 1024);
    ASSERT_EQ(
        FilterWorkerDiags(emitted, "media_stall_encoder_fallback_requested").size(),
        1u);
    EXPECT_TRUE(FilterWorkerDiags(emitted, "media_stall_encoder_fallback").empty());
    EXPECT_TRUE(enc_target.GetRuntimeDiagnostics().hardware);

    ASSERT_EQ(enc_target.Encode(MakeBlackPeerTestFrame(100'000, 0), nullptr),
              WEBRTC_VIDEO_CODEC_OK);
    EXPECT_FALSE(enc_target.GetRuntimeDiagnostics().hardware);
    EXPECT_TRUE(enc_other.GetRuntimeDiagnostics().hardware);

    clock_ms = 26'000;
    session->HandleMediaStats(0, true, 4096);
    auto confirmed = FilterWorkerDiags(emitted, "media_stall_encoder_fallback");
    ASSERT_EQ(confirmed.size(), 1u);
    EXPECT_TRUE(confirmed[0]["fallbackRequested"].asBool());
    EXPECT_TRUE(confirmed[0]["switchedToSoftware"].asBool());
    EXPECT_EQ(confirmed[0]["fallbackState"].asString(), "confirmed");
    EXPECT_TRUE(
        FilterWorkerDiags(emitted, "media_stall_encoder_fallback_failed").empty());
    EXPECT_TRUE(
        FilterWorkerDiags(emitted, "media_stall_encoder_fallback_unconfirmed").empty());

    session->Close("stopped_by_controller", true, "controller.stop");
    EXPECT_EQ(enc_target.Release(), WEBRTC_VIDEO_CODEC_OK);
    EXPECT_EQ(enc_other.Release(), WEBRTC_VIDEO_CODEC_OK);
  }
}

TEST(PeerSessionTest,
     SetQualityPreferenceAvoidsSpuriousAdapterFailureWhileKeepingClosedReject) {
  ASSERT_TRUE(SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_FULL)));
  struct MfShutdownGuard {
    ~MfShutdownGuard() { MFShutdown(); }
  } mf_guard;

  InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                     []() { return true; });
  auto noop_seq = []() -> DWORD { return 1; };
  auto noop_clip = [](DWORD) -> std::optional<std::u16string> {
    return std::nullopt;
  };
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;
  std::vector<Json::Value> emitted;

  constexpr const char* kSessionId = "sess_quality_no_spurious_fail";
  auto session = PeerSessionTestAccessor::CreateReadySession(
      120'000, 60'000, &input, noop_seq, noop_clip,
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kControlMode, 1, {}, true, {}, true, &emitted,
      WindowsDefaultTransportLimits(), kSessionId);
  PeerSessionTestAccessor::SetLastFailureForTest(*session, "prior.source",
                                                 "prior.detail");

  // Use MinimalSyncH264Transform + modern Intel probe (>= 7) so this test is
  // self-contained and does not depend on host software MFTs or test ordering.
  auto hooks = std::make_shared<MfH264Encoder::TestHooks>();
  hooks->probe_intel_mfx_mft_major_version =
      []() -> std::optional<uint32_t> { return 7u; };
  hooks->activate_transform = [](bool,
                                 Microsoft::WRL::ComPtr<IMFTransform>* out) {
    Microsoft::WRL::ComPtr<MinimalSyncH264Transform> tx;
    tx.Attach(new MinimalSyncH264Transform());
    *out = tx;
    return true;
  };
  QualityPreference init_pref;
  init_pref.max_height = 0;
  init_pref.max_fps = 30;
  init_pref.max_bitrate_bps = 0;
  SetMfH264QualityPreferenceForSession(kSessionId, init_pref);

  MfH264Encoder enc(/*prefer_hardware=*/true, kSessionId);
  enc.SetTestHooksForTest(hooks);
  MinimalEncodedCallback cb;
  ASSERT_EQ(enc.RegisterEncodeCompleteCallback(&cb), WEBRTC_VIDEO_CODEC_OK);
  webrtc::VideoCodec codec{};
  codec.codecType = webrtc::kVideoCodecH264;
  codec.width = 1600;
  codec.height = 900;
  codec.startBitrate = 12'000;
  codec.minBitrate = 350;
  codec.maxBitrate = 20'000;
  codec.maxFramerate = 30;
  codec.numberOfSimulcastStreams = 1;
  codec.mode = webrtc::VideoCodecMode::kScreensharing;
  codec.active = true;
  ASSERT_EQ(enc.InitEncode(
                &codec, webrtc::VideoEncoder::Settings(
                            webrtc::VideoEncoder::Capabilities(false), 2, 1200)),
            WEBRTC_VIDEO_CODEC_OK);
  ASSERT_EQ(enc.GetRuntimeDiagnostics().width, 1600);
  ASSERT_EQ(enc.GetRuntimeDiagnostics().height, 900);
  ASSERT_EQ(enc.GetRuntimeDiagnostics().fps, 30);
  ASSERT_EQ(enc.GetRuntimeDiagnostics().bitrate_bps, 12'000'000u);

  ASSERT_TRUE(PeerSessionTestAccessor::SetDirectPathForTest(*session, true));
  // Align transport viewer preference to 900p30@12Mbps before establishing
  // the initial target so both sides agree on the baseline.
  uint64_t seq = 1;
  Json::Value baseline = BaseControlFrame(seq++, "set_quality_preference");
  baseline["sessionId"] = kSessionId;
  baseline["maxHeight"] = 0;
  baseline["maxFps"] = 30;
  baseline["maxBitrateBps"] = 0;
  baseline["priority"] = "balanced";
  PeerSessionTestAccessor::ReceiveControlData(*session, baseline);
  ASSERT_TRUE(PeerSessionTestAccessor::UpdateQualityTargetForTest(
      *session, 12'000'000, 1600, 900));
  sent_frames.clear();
  emitted.clear();
  PeerSessionTestAccessor::SetLastFailureForTest(*session, "prior.source",
                                                 "prior.detail");

  for (const auto& [max_h, max_fps] :
       std::vector<std::pair<int, int>>{{0, 30}, {720, 120}, {0, 30}}) {
    const size_t sent_before = sent_frames.size();
    Json::Value pref = BaseControlFrame(seq++, "set_quality_preference");
    pref["sessionId"] = kSessionId;
    pref["maxHeight"] = max_h;
    pref["maxFps"] = max_fps;
    pref["maxBitrateBps"] = 0;
    pref["priority"] = "balanced";
    PeerSessionTestAccessor::ReceiveControlData(*session, pref);
    ASSERT_GT(sent_frames.size(), sent_before);
    EXPECT_EQ(sent_frames.back()["type"].asString(), kQualityType);
  }

  // Normal quality switches (including pending reconfigure on 720p120) must NOT
  // emit adapter_failure or clobber last_failure_source_.
  EXPECT_TRUE(FilterWorkerDiags(emitted, "adapter_failure").empty());
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureSourceForTest(*session),
            "prior.source");
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureDetailForTest(*session),
            "prior.detail");

  // Direct 8 -> 12 Mbps preference-floor probe (encoder still holds 8 Mbps
  // reserved) must also defer silently without emitting adapter_failure.
  webrtc::VideoEncoder::RateControlParameters rate_8m;
  ASSERT_TRUE(rate_8m.bitrate.SetBitrate(0, 0, 8'000'000));
  rate_8m.framerate_fps = 30.0;
  enc.SetRates(rate_8m);
  ASSERT_TRUE(PeerSessionTestAccessor::UpdateQualityTargetForTest(
      *session, 8'000'000, 1600, 900));
  emitted.clear();
  PeerSessionTestAccessor::SetLastFailureForTest(*session, "prior.source",
                                                 "prior.detail");
  Json::Value probe_pref = BaseControlFrame(seq++, "set_quality_preference");
  probe_pref["sessionId"] = kSessionId;
  probe_pref["maxHeight"] = 0;
  probe_pref["maxFps"] = 30;
  probe_pref["maxBitrateBps"] = 12'000'000;
  probe_pref["priority"] = "balanced";
  PeerSessionTestAccessor::ReceiveControlData(*session, probe_pref);
  EXPECT_TRUE(FilterWorkerDiags(emitted, "adapter_failure").empty());
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureSourceForTest(*session),
            "prior.source");
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureDetailForTest(*session),
            "prior.detail");

  // Genuine unexpected mismatch on a steady-state open single-viewer encoder
  // (no pending reconfigure, no legacy/HW/SW cap, no floor probe) must still
  // emit adapter_failure("quality_rejected").
  EXPECT_FALSE(enc.GetRuntimeDiagnostics().reconfigure_pending);
  const common::QualitySelection unexpected_mismatch{
      "900p30", {1600, 900}, 30, 4'000'000, 12'000'000};
  EXPECT_FALSE(
      PeerSessionTestAccessor::ApplyQualityForTest(*session, unexpected_mismatch));
  auto open_failures = FilterWorkerDiags(emitted, "adapter_failure");
  ASSERT_EQ(open_failures.size(), 1u);
  EXPECT_EQ(open_failures[0]["source"].asString(), "mf_h264.quality_decision");
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureSourceForTest(*session),
            "mf_h264.quality_decision");
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureDetailForTest(*session),
            "quality_rejected");

  // On a closed peer, ApplyQuality still rejects with adapter_failure("closed").
  emitted.clear();
  PeerSessionTestAccessor::SetClosedForTest(*session, true);
  EXPECT_FALSE(
      PeerSessionTestAccessor::ApplyQualityForTest(*session, unexpected_mismatch));
  auto closed_failures = FilterWorkerDiags(emitted, "adapter_failure");
  ASSERT_EQ(closed_failures.size(), 1u);
  EXPECT_EQ(closed_failures[0]["source"].asString(),
            "mf_h264.quality_decision");
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureSourceForTest(*session),
            "mf_h264.quality_decision");
  EXPECT_EQ(PeerSessionTestAccessor::LastFailureDetailForTest(*session),
            "closed");

  EXPECT_EQ(enc.Release(), WEBRTC_VIDEO_CODEC_OK);
}

TEST(PeerSessionTest,
     OnDataChannelAlreadyOpenTriggersTopologyQualityVideoAndStatus) {
  webrtc::InitializeSSL();
  auto network_thread = webrtc::Thread::CreateWithSocketServer();
  auto worker_thread = webrtc::Thread::Create();
  auto signaling_thread = webrtc::Thread::Create();
  ASSERT_TRUE(network_thread->Start());
  ASSERT_TRUE(worker_thread->Start());
  ASSERT_TRUE(signaling_thread->Start());

  auto buffer = std::make_shared<AudioLoopbackBuffer>();
  auto adm = webrtc::make_ref_counted<LoopbackAudioDeviceModule>(buffer);
  webrtc::PeerConnectionFactoryDependencies deps;
  deps.network_thread = network_thread.get();
  deps.worker_thread = worker_thread.get();
  deps.signaling_thread = signaling_thread.get();
  deps.env = webrtc::CreateTestEnvironment();
  deps.adm = adm;
  deps.audio_encoder_factory = webrtc::CreateBuiltinAudioEncoderFactory();
  deps.audio_decoder_factory = webrtc::CreateBuiltinAudioDecoderFactory();
  deps.video_encoder_factory = std::make_unique<MfH264EncoderFactory>("test");
  deps.video_decoder_factory = webrtc::CreateBuiltinVideoDecoderFactory();
  webrtc::EnableMedia(deps);
  auto factory = webrtc::CreateModularPeerConnectionFactory(std::move(deps));
  ASSERT_NE(factory, nullptr);

  struct LoopbackObserver : public webrtc::PeerConnectionObserver {
    webrtc::PeerConnectionInterface* remote = nullptr;
    std::mutex mu;
    std::condition_variable cv;
    std::vector<webrtc::scoped_refptr<webrtc::DataChannelInterface>> channels;
    void OnSignalingChange(
        webrtc::PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(
        webrtc::scoped_refptr<webrtc::DataChannelInterface> dc) override {
      std::lock_guard<std::mutex> lock(mu);
      channels.push_back(std::move(dc));
      cv.notify_all();
    }
    void OnIceGatheringChange(
        webrtc::PeerConnectionInterface::IceGatheringState) override {}
    void OnIceCandidate(const webrtc::IceCandidate* candidate) override {
      if (!remote || !candidate) return;
      std::string sdp;
      if (!candidate->ToString(&sdp)) return;
      webrtc::SdpParseError err;
      auto copy = std::unique_ptr<webrtc::IceCandidate>(
          webrtc::CreateIceCandidate(candidate->sdp_mid(),
                                     candidate->sdp_mline_index(), sdp, &err));
      if (copy) remote->AddIceCandidate(copy.get());
    }
  };

  struct CreateDescCb : public webrtc::CreateSessionDescriptionObserver {
    std::mutex mu;
    std::condition_variable cv;
    bool done = false;
    std::unique_ptr<webrtc::SessionDescriptionInterface> desc;
    void OnSuccess(webrtc::SessionDescriptionInterface* d) override {
      std::lock_guard<std::mutex> lock(mu);
      desc.reset(d);
      done = true;
      cv.notify_all();
    }
    void OnFailure(webrtc::RTCError) override {
      std::lock_guard<std::mutex> lock(mu);
      done = true;
      cv.notify_all();
    }
  };
  struct SetLocalCb : public webrtc::SetLocalDescriptionObserverInterface {
    std::mutex mu;
    std::condition_variable cv;
    bool done = false;
    bool ok = false;
    std::string error_message;
    void OnSetLocalDescriptionComplete(webrtc::RTCError err) override {
      std::lock_guard<std::mutex> lock(mu);
      ok = err.ok();
      error_message = err.ok() ? std::string() : std::string(err.message());
      done = true;
      cv.notify_all();
    }
  };
  struct SetRemoteCb : public webrtc::SetRemoteDescriptionObserverInterface {
    std::mutex mu;
    std::condition_variable cv;
    bool done = false;
    bool ok = false;
    std::string error_message;
    void OnSetRemoteDescriptionComplete(webrtc::RTCError err) override {
      std::lock_guard<std::mutex> lock(mu);
      ok = err.ok();
      error_message = err.ok() ? std::string() : std::string(err.message());
      done = true;
      cv.notify_all();
    }
  };

  {
    LoopbackObserver viewer_obs;
    LoopbackObserver worker_obs;
    webrtc::PeerConnectionInterface::RTCConfiguration cfg;
    cfg.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
    cfg.bundle_policy =
        webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;
    auto viewer = factory->CreatePeerConnectionOrError(
        cfg, webrtc::PeerConnectionDependencies(&viewer_obs));
    auto worker = factory->CreatePeerConnectionOrError(
        cfg, webrtc::PeerConnectionDependencies(&worker_obs));
    ASSERT_TRUE(viewer.ok());
    ASSERT_TRUE(worker.ok());
    viewer_obs.remote = worker.value().get();
    worker_obs.remote = viewer.value().get();

    // Negotiate DataChannels only so headless Windows CI never rejects m=video
    // due to mismatched viewer (builtin VP8/VP9/AV1) vs worker (MF H.264) codecs.
    // The video sender track is attached below once all 3 channels are kOpen so
    // ActivateVideoIfReady() / VideoActivatedForTest() remain covered.
    webrtc::DataChannelInit ordered_init;
    ordered_init.ordered = true;
    webrtc::DataChannelInit pointer_init;
    pointer_init.ordered = false;
    pointer_init.maxRetransmits = 0;
    ASSERT_TRUE(
        viewer.value()
            ->CreateDataChannelOrError(kControlChannel, &ordered_init)
            .ok());
    ASSERT_TRUE(
        viewer.value()
            ->CreateDataChannelOrError(kKeyboardChannel, &ordered_init)
            .ok());
    ASSERT_TRUE(
        viewer.value()
            ->CreateDataChannelOrError(kPointerChannel, &pointer_init)
            .ok());

    auto offer_cb = webrtc::make_ref_counted<CreateDescCb>();
    viewer.value()->CreateOffer(
        offer_cb.get(),
        webrtc::PeerConnectionInterface::RTCOfferAnswerOptions());
    {
      std::unique_lock<std::mutex> lock(offer_cb->mu);
      ASSERT_TRUE(offer_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                        [&] { return offer_cb->done; }));
    }
    ASSERT_NE(offer_cb->desc, nullptr);
    std::string offer_sdp;
    offer_cb->desc->ToString(&offer_sdp);

    auto v_local_cb = webrtc::make_ref_counted<SetLocalCb>();
    viewer.value()->SetLocalDescription(std::move(offer_cb->desc), v_local_cb);
    {
      std::unique_lock<std::mutex> lock(v_local_cb->mu);
      ASSERT_TRUE(v_local_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                          [&] { return v_local_cb->done; }));
      ASSERT_TRUE(v_local_cb->ok) << v_local_cb->error_message;
    }

    webrtc::SdpParseError parse_err;
    auto worker_offer = webrtc::CreateSessionDescription(
        webrtc::SdpType::kOffer, offer_sdp, &parse_err);
    ASSERT_NE(worker_offer, nullptr);
    auto w_remote_cb = webrtc::make_ref_counted<SetRemoteCb>();
    worker.value()->SetRemoteDescription(std::move(worker_offer), w_remote_cb);
    {
      std::unique_lock<std::mutex> lock(w_remote_cb->mu);
      ASSERT_TRUE(w_remote_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                           [&] { return w_remote_cb->done; }));
      ASSERT_TRUE(w_remote_cb->ok) << w_remote_cb->error_message;
    }

    auto answer_cb = webrtc::make_ref_counted<CreateDescCb>();
    worker.value()->CreateAnswer(
        answer_cb.get(),
        webrtc::PeerConnectionInterface::RTCOfferAnswerOptions());
    {
      std::unique_lock<std::mutex> lock(answer_cb->mu);
      ASSERT_TRUE(answer_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                         [&] { return answer_cb->done; }));
    }
    ASSERT_NE(answer_cb->desc, nullptr);
    std::string answer_sdp;
    answer_cb->desc->ToString(&answer_sdp);

    auto w_local_cb = webrtc::make_ref_counted<SetLocalCb>();
    worker.value()->SetLocalDescription(std::move(answer_cb->desc), w_local_cb);
    {
      std::unique_lock<std::mutex> lock(w_local_cb->mu);
      ASSERT_TRUE(w_local_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                          [&] { return w_local_cb->done; }));
      ASSERT_TRUE(w_local_cb->ok) << w_local_cb->error_message;
    }

    auto viewer_answer = webrtc::CreateSessionDescription(
        webrtc::SdpType::kAnswer, answer_sdp, &parse_err);
    ASSERT_NE(viewer_answer, nullptr);
    auto v_remote_cb = webrtc::make_ref_counted<SetRemoteCb>();
    viewer.value()->SetRemoteDescription(std::move(viewer_answer), v_remote_cb);
    {
      std::unique_lock<std::mutex> lock(v_remote_cb->mu);
      ASSERT_TRUE(v_remote_cb->cv.wait_for(lock, std::chrono::seconds(5),
                                           [&] { return v_remote_cb->done; }));
      ASSERT_TRUE(v_remote_cb->ok) << v_remote_cb->error_message;
    }

    // Wait until all 3 channels arrive on worker and are ALREADY kOpen.
    std::vector<webrtc::scoped_refptr<webrtc::DataChannelInterface>> open_dcs;
    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::seconds(10);
    while (std::chrono::steady_clock::now() < deadline) {
      {
        std::lock_guard<std::mutex> lock(worker_obs.mu);
        if (worker_obs.channels.size() == 3) {
          bool all_open = true;
          for (const auto& dc : worker_obs.channels) {
            if (dc->state() != webrtc::DataChannelInterface::kOpen) {
              all_open = false;
              break;
            }
          }
          if (all_open) {
            open_dcs = worker_obs.channels;
            break;
          }
        }
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    ASSERT_EQ(open_dcs.size(), 3u);

    DisplayInfo display;
    display.id = "display-1";
    display.label = "Primary";
    display.primary = true;
    display.width = 1920;
    display.height = 1080;
    display.dpi_scale = 1.0;
    display.rotation_degrees = 0;
    auto video_source = DxgiDesktopSource::Create(display);
    ASSERT_NE(video_source, nullptr);
    webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface> track_source(
        video_source.get());
    auto video_track =
        factory->CreateVideoTrack(track_source, "imcodes-remote-desktop");
    ASSERT_NE(video_track, nullptr);
    ASSERT_TRUE(
        worker.value()->AddTrack(video_track, {"imcodes-remote-desktop"}).ok());

    InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                       []() { return true; });
    int64_t clock_ms = 10'000;
    std::vector<Json::Value> sent_frames;
    std::vector<Json::Value> emitted_signals;
    auto session = PeerSessionTestAccessor::CreateReadySession(
        120'000, 60'000, &input, []() -> DWORD { return 1; },
        [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames, kControlMode, 1, {}, false, {}, false, &emitted_signals,
        WindowsDefaultTransportLimits(), "session-1",
        /*skip_initial_channels=*/true);
    PeerSessionTestAccessor::AttachPeerForTest(*session, worker.value());

    for (auto& dc : open_dcs) {
      session->OnDataChannel(dc);
    }

    EXPECT_TRUE(PeerSessionTestAccessor::ChannelsReady(*session));
    EXPECT_TRUE(PeerSessionTestAccessor::VideoActivatedForTest(*session));
    const auto count_type = [](const std::vector<Json::Value>& frames,
                               const char* type) {
      return std::count_if(frames.begin(), frames.end(),
                           [type](const Json::Value& v) {
                             return v["type"].asString() == type;
                           });
    };
    EXPECT_EQ(count_type(sent_frames, kTopologyType), 1);
    EXPECT_EQ(count_type(sent_frames, kQualityType), 1);
    EXPECT_GE(count_type(emitted_signals, kStatusType), 1);

    // Re-observing kOpen on control must not resend duplicate initial topology.
    PeerSessionTestAccessor::HandleChannelStateForTest(*session,
                                                       kControlChannel);
    EXPECT_EQ(count_type(sent_frames, kTopologyType), 1);

    viewer_obs.remote = nullptr;
    worker_obs.remote = nullptr;
    PeerSessionTestAccessor::DetachPeerForTest(*session);
    viewer.value()->Close();
  }
  factory = nullptr;
  signaling_thread->Stop();
  worker_thread->Stop();
  network_thread->Stop();
  webrtc::CleanupSSL();
}

TEST(PeerSessionTest, ExternalDisplayRoutesInputOverPipeWithoutSendInputAndReleasesOnTeardown) {
  const uint32_t self_pid = static_cast<uint32_t>(GetCurrentProcessId());
  const std::string source_id = "ps_ext_" + std::to_string(self_pid);
  const std::wstring pipe_name = DeriveExternalDisplayPipeName(source_id);
  HANDLE server_pipe = CreateNamedPipeW(
      pipe_name.c_str(),
      PIPE_ACCESS_INBOUND | FILE_FLAG_OVERLAPPED |
          FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, 1, 0, 65536, 1000,
      nullptr);
  ASSERT_NE(server_pipe, INVALID_HANDLE_VALUE);

  std::atomic<bool> stop_reader{false};
  std::mutex lines_mu;
  std::vector<std::string> received_lines;
  std::thread reader([&] {
    OVERLAPPED ov{};
    ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const BOOL conn = ConnectNamedPipe(server_pipe, &ov);
    if (!conn && GetLastError() == ERROR_IO_PENDING) {
      while (!stop_reader.load()) {
        if (WaitForSingleObject(ov.hEvent, 20) == WAIT_OBJECT_0) break;
      }
    }
    CloseHandle(ov.hEvent);
    std::string pending;
    char buf[4096];
    while (!stop_reader.load()) {
      OVERLAPPED r_ov{};
      r_ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      DWORD n = 0;
      const BOOL ok = ReadFile(server_pipe, buf, sizeof(buf), nullptr, &r_ov);
      if (!ok && GetLastError() == ERROR_IO_PENDING) {
        bool done = false;
        while (!stop_reader.load()) {
          if (WaitForSingleObject(r_ov.hEvent, 20) == WAIT_OBJECT_0) {
            done = GetOverlappedResult(server_pipe, &r_ov, &n, FALSE) != FALSE;
            break;
          }
        }
        if (!done) {
          CancelIoEx(server_pipe, &r_ov);
          DWORD ignored = 0;
          GetOverlappedResult(server_pipe, &r_ov, &ignored, TRUE);
          CloseHandle(r_ov.hEvent);
          break;
        }
      } else if (ok) {
        if (!GetOverlappedResult(server_pipe, &r_ov, &n, FALSE)) {
          CloseHandle(r_ov.hEvent);
          break;
        }
      } else {
        CloseHandle(r_ov.hEvent);
        break;
      }
      CloseHandle(r_ov.hEvent);
      if (n == 0) break;
      pending.append(buf, n);
      size_t nl = 0;
      while ((nl = pending.find('\n')) != std::string::npos) {
        std::lock_guard<std::mutex> lock(lines_mu);
        received_lines.push_back(pending.substr(0, nl));
        pending.erase(0, nl + 1);
      }
    }
  });

  std::atomic<int> physical_send_input_calls{0};
  InputArbiter input(
      [&](UINT count, LPINPUT, int) {
        physical_send_input_calls.fetch_add(static_cast<int>(count));
        return count;
      },
      []() { return false; });  // Physical SendInput intentionally unavailable.
  int64_t clock_ms = 10'000;
  std::vector<Json::Value> sent_frames;
  auto session = PeerSessionTestAccessor::CreateReadySession(
      120'000, 60'000, &input, []() -> DWORD { return 1; },
      [](DWORD) -> std::optional<std::u16string> { return std::nullopt; },
      [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
      &sent_frames, kControlMode, 1, {}, /*layout_acknowledged=*/false, {},
      /*channels_ready=*/true, nullptr, WindowsDefaultTransportLimits(),
      "session-ext-1", /*skip_initial_channels=*/false);

  DisplayInfo ext;
  ext.id = DeriveExternalDisplayId(source_id);
  ext.label = "External";
  ext.width = 1280;
  ext.height = 720;
  ext.desktop_rect = {0, 0, 1280, 720};
  ext.dpi_scale = 1.0;
  ext.available = true;
  ext.external_source = true;
  ext.external_source_id = source_id;
  ext.external_pid = self_pid;
  PeerSessionTestAccessor::SetDisplaysForTest(*session, {ext}, 0,
                                              /*layout_acknowledged=*/true);
  EXPECT_TRUE(PeerSessionTestAccessor::InputReady(*session));

  auto base_msg = [&](const char* type, uint64_t seq, const char* kind) {
    Json::Value v(Json::objectValue);
    v["type"] = type;
    v["protocolVersion"] = kProtocolVersion;
    v["sessionId"] = "session-ext-1";
    v["sequence"] = Json::UInt64(seq);
    v["layoutRevision"] = 1;
    v["inputEpoch"] = 1;
    v["kind"] = kind;
    return v;
  };

  Json::Value move = base_msg(kPointerType, 1, "move");
  move["x"] = 0.25;
  move["y"] = 0.75;
  PeerSessionTestAccessor::HandlePointerForTest(*session, kPointerChannel, move);

  Json::Value key = base_msg(kKeyboardType, 1, "key_down");
  key["code"] = "KeyA";
  key["key"] = "a";
  key["repeat"] = false;
  PeerSessionTestAccessor::HandleKeyboardForTest(*session, kKeyboardChannel, key);

  session->ReleaseInputForPlatformTransition();

  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
  while (std::chrono::steady_clock::now() < deadline) {
    std::lock_guard<std::mutex> lock(lines_mu);
    if (received_lines.size() >= 3) break;
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  stop_reader.store(true);
  reader.join();
  DisconnectNamedPipe(server_pipe);
  CloseHandle(server_pipe);

  EXPECT_EQ(physical_send_input_calls.load(), 0);
  std::lock_guard<std::mutex> lock(lines_mu);
  ASSERT_EQ(received_lines.size(), 3u);
  Json::Value p;
  ASSERT_TRUE(ParseJson(received_lines[0], &p));
  EXPECT_EQ(p["type"].asString(), "pointer_move");
  ASSERT_TRUE(ParseJson(received_lines[1], &p));
  EXPECT_EQ(p["type"].asString(), "key");
  EXPECT_EQ(p["code"].asString(), "KeyA");
  ASSERT_TRUE(ParseJson(received_lines[2], &p));
  EXPECT_EQ(p["type"].asString(), "release_all");
}

TEST(PeerSessionTest, ExternalDisplayAutoRecoversOnPidRestartResizeSlotCapAndRespectsManualSwitch) {
  webrtc::WinsockInitializer winsock;
  ASSERT_EQ(winsock.error(), 0);
  webrtc::InitializeSSL();
  auto network_thread = webrtc::Thread::CreateWithSocketServer();
  auto worker_thread = webrtc::Thread::Create();
  auto signaling_thread = webrtc::Thread::Create();
  ASSERT_TRUE(network_thread->Start());
  ASSERT_TRUE(worker_thread->Start());
  ASSERT_TRUE(signaling_thread->Start());

  auto buffer = std::make_shared<AudioLoopbackBuffer>();
  auto adm = webrtc::make_ref_counted<LoopbackAudioDeviceModule>(buffer);
  webrtc::PeerConnectionFactoryDependencies deps;
  deps.network_thread = network_thread.get();
  deps.worker_thread = worker_thread.get();
  deps.signaling_thread = signaling_thread.get();
  deps.env = webrtc::CreateTestEnvironment();
  deps.adm = adm;
  deps.audio_encoder_factory = webrtc::CreateBuiltinAudioEncoderFactory();
  deps.audio_decoder_factory = webrtc::CreateBuiltinAudioDecoderFactory();
  deps.video_encoder_factory = std::make_unique<MfH264EncoderFactory>("test");
  deps.video_decoder_factory = webrtc::CreateBuiltinVideoDecoderFactory();
  webrtc::EnableMedia(deps);
  auto factory = webrtc::CreateModularPeerConnectionFactory(std::move(deps));
  ASSERT_NE(factory, nullptr);

  struct DummyPcObserver : public webrtc::PeerConnectionObserver {
    void OnSignalingChange(
        webrtc::PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(
        webrtc::scoped_refptr<webrtc::DataChannelInterface>) override {}
    void OnIceGatheringChange(
        webrtc::PeerConnectionInterface::IceGatheringState) override {}
    void OnIceCandidate(const webrtc::IceCandidate*) override {}
  };

  auto make_primary = []() {
    DisplayInfo d;
    d.id = "display-primary";
    d.label = "Primary";
    d.primary = true;
    d.available = true;
    d.width = 1920;
    d.height = 1080;
    d.desktop_rect = {0, 0, 1920, 1080};
    d.dpi_scale = 1.0;
    return d;
  };
  auto make_ext = [](uint32_t pid, int width, int height) {
    DisplayInfo d;
    d.id = "ext_panel_1";
    d.label = "External Panel";
    d.primary = false;
    d.available = true;
    d.external_source = true;
    d.external_source_id = "panel_1";
    d.external_pid = pid;
    d.external_use_keyed_mutex = true;
    d.width = width;
    d.height = height;
    d.desktop_rect = {0, 0, width, height};
    d.dpi_scale = 1.0;
    d.modes = {{width, height}};
    return d;
  };

  const DisplayInfo primary = make_primary();
  const DisplayInfo ext_old = make_ext(1001, 1080, 1920);
  const DisplayInfo ext_new = make_ext(2002, 1080, 1920);
  const DisplayInfo ext_resized = make_ext(2002, 1440, 2560);

  std::vector<DisplayInfo> live_displays = {primary, ext_old};
  std::vector<std::string> acquired_keys;
  std::vector<std::string> released_keys;
  bool simulate_slot_cap_once = false;
  bool simulate_fail_all_acquires = false;
  std::optional<DisplayInfo> spoofed_display;

  auto acquire_cb = [&](const common::DisplayTopology& requested)
      -> webrtc::scoped_refptr<DxgiDesktopSource> {
    if (simulate_fail_all_acquires) {
      return nullptr;
    }
    if (simulate_slot_cap_once) {
      simulate_slot_cap_once = false;
      return nullptr;
    }
    if (spoofed_display.has_value()) {
      DisplayInfo d = *spoofed_display;
      spoofed_display.reset();
      acquired_keys.push_back(DisplaySourceKey(d));
      return DxgiDesktopSource::Create(d);
    }
    for (const auto& d : live_displays) {
      if (d.id == requested.display_id &&
          static_cast<uint32_t>(d.width) == requested.encoded_pixels.width &&
          static_cast<uint32_t>(d.height) == requested.encoded_pixels.height) {
        acquired_keys.push_back(DisplaySourceKey(d));
        return DxgiDesktopSource::Create(d);
      }
    }
    return nullptr;
  };
  auto release_cb = [&](const DisplayInfo& d) {
    released_keys.push_back(DisplaySourceKey(d));
  };

  {
    DummyPcObserver pc_obs;
    webrtc::PeerConnectionInterface::RTCConfiguration cfg;
    cfg.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
    cfg.bundle_policy =
        webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;
    auto peer = factory->CreatePeerConnectionOrError(
        cfg, webrtc::PeerConnectionDependencies(&pc_obs));
    ASSERT_TRUE(peer.ok());

    auto initial_src = DxgiDesktopSource::Create(ext_old);
    ASSERT_NE(initial_src, nullptr);
    webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface> initial_track_src(
        initial_src.get());
    auto initial_track =
        factory->CreateVideoTrack(initial_track_src, "imcodes-remote-desktop");
    ASSERT_TRUE(peer.value()->AddTrack(initial_track, {"imcodes-remote-desktop"}).ok());

    InputArbiter input([](UINT count, LPINPUT, int) { return count; },
                       []() { return true; });
    int64_t clock_ms = 10'000;
    std::vector<Json::Value> sent_frames;
    auto session = PeerSessionTestAccessor::CreateWithCaptureForTest(
        factory, live_displays, acquire_cb, release_cb, &input,
        [&clock_ms]() { return common::TransportTime{clock_ms, clock_ms}; },
        &sent_frames);
    PeerSessionTestAccessor::AttachPeerForTest(*session, peer.value());
    WindowsDxgiCaptureTrackAdapter initial_adapter(acquire_cb, release_cb);
    auto initial_lease =
        initial_adapter.Acquire(ToCommonDisplayTopology(ext_old, 1));
    ASSERT_NE(initial_lease, nullptr);
    PeerSessionTestAccessor::AttachSourceForTest(*session, std::move(initial_lease));
    PeerSessionTestAccessor::SetDisplaysForTest(*session, live_displays, 1, true);
    PeerSessionTestAccessor::SetExternalInputTargetForTest(
        *session, ExternalDisplayTarget{"panel_1", ext_old.external_pid});

    signaling_thread->BlockingCall([&] {
      // (a) External display exits -> selection_required_ = true, old input target cleared.
      live_displays = {primary};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_TRUE(PeerSessionTestAccessor::SelectionRequired(*session));
      EXPECT_FALSE(PeerSessionTestAccessor::HasActiveExternalInputTarget(*session));

      // Reappears with NEW PID -> auto-replaces source, clears selection_required_,
      // bumps layout_revision_, emits topology with selectedDisplayId = ext_panel_1.
      const int rev_before_return = PeerSessionTestAccessor::LayoutRevision(*session);
      sent_frames.clear();
      live_displays = {primary, ext_new};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_FALSE(PeerSessionTestAccessor::SelectionRequired(*session));
      EXPECT_EQ(PeerSessionTestAccessor::SelectedDisplayIndex(*session), 1u);
      EXPECT_EQ(PeerSessionTestAccessor::LayoutRevision(*session),
                rev_before_return + 1);
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session),
                DisplaySourceKey(ext_new));
      const ExternalDisplayTarget new_input_target =
          PeerSessionTestAccessor::ActiveExternalTarget(*session);
      EXPECT_EQ(new_input_target.source_id, "panel_1");
      EXPECT_EQ(new_input_target.expected_pid, 2002u);
      EXPECT_NE(std::find(released_keys.begin(), released_keys.end(),
                          DisplaySourceKey(ext_old)),
                released_keys.end());
      EXPECT_TRUE(std::any_of(
          sent_frames.begin(), sent_frames.end(), [](const Json::Value& f) {
            return f["type"].asString() == kTopologyType &&
                   f["selectedDisplayId"].asString() == "ext_panel_1";
          }));

      // (b) Direct PID restart in a single RefreshDisplays call.
      const DisplayInfo ext_pid3 = make_ext(3003, 1080, 1920);
      live_displays = {primary, ext_pid3};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session),
                DisplaySourceKey(ext_pid3));
      EXPECT_NE(std::find(released_keys.begin(), released_keys.end(),
                          DisplaySourceKey(ext_new)),
                released_keys.end());

      // (c) Same-PID resize in a single RefreshDisplays call.
      const DisplayInfo ext_pid3_big = make_ext(3003, 1440, 2560);
      live_displays = {primary, ext_pid3_big};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session),
                DisplaySourceKey(ext_pid3_big));
      EXPECT_NE(std::find(released_keys.begin(), released_keys.end(),
                          DisplaySourceKey(ext_pid3)),
                released_keys.end());

      // (d) Slot-cap 4 fallback: first Acquire returns nullptr, old source is
      // released first, retry Acquire succeeds.
      const DisplayInfo ext_pid4 = make_ext(4004, 1440, 2560);
      live_displays = {primary, ext_pid4};
      simulate_slot_cap_once = true;
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session),
                DisplaySourceKey(ext_pid4));

      // (e) Mid-Acquire PID race: mismatched source_identity is rejected cleanly.
      const DisplayInfo ext_pid5 = make_ext(5005, 1440, 2560);
      spoofed_display = make_ext(9999, 1440, 2560);
      live_displays = {primary, ext_pid5};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session),
                DisplaySourceKey(ext_pid4));
      EXPECT_NE(std::find(released_keys.begin(), released_keys.end(),
                          DisplaySourceKey(make_ext(9999, 1440, 2560))),
                released_keys.end());

      // (f) Double Acquire failure releases stale source, preserves pending
      // external display_id across one or more missing topology ticks without
      // churning layout_revision_, and auto-recovers the returning external
      // display instead of switching to primary.
      const DisplayInfo ext_pid6 = make_ext(6006, 1440, 2560);
      live_displays = {primary, ext_pid6};
      simulate_fail_all_acquires = true;
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session), "");
      EXPECT_TRUE(PeerSessionTestAccessor::SelectionRequired(*session));
      EXPECT_EQ(PeerSessionTestAccessor::PendingExternalDisplayId(*session),
                std::optional<std::string>("ext_panel_1"));

      // External display transiently vanishes for two consecutive ticks.
      live_displays = {primary};
      sent_frames.clear();
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_TRUE(PeerSessionTestAccessor::SelectionRequired(*session));
      EXPECT_EQ(PeerSessionTestAccessor::PendingExternalDisplayId(*session),
                std::optional<std::string>("ext_panel_1"));
      const int rev_while_missing =
          PeerSessionTestAccessor::LayoutRevision(*session);
      sent_frames.clear();
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_EQ(PeerSessionTestAccessor::LayoutRevision(*session),
                rev_while_missing);
      EXPECT_FALSE(std::any_of(
          sent_frames.begin(), sent_frames.end(), [](const Json::Value& f) {
            return f["type"].asString() == kTopologyType;
          }));

      // External display returns with a new PID -> must auto-recover external,
      // NOT primary.
      simulate_fail_all_acquires = false;
      live_displays = {primary, ext_pid6};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_FALSE(PeerSessionTestAccessor::SelectionRequired(*session));
      EXPECT_EQ(PeerSessionTestAccessor::PendingExternalDisplayId(*session),
                std::nullopt);
      EXPECT_EQ(PeerSessionTestAccessor::SelectedDisplayIndex(*session), 1u);
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session),
                DisplaySourceKey(ext_pid6));
      EXPECT_EQ(PeerSessionTestAccessor::ActiveExternalTarget(*session)
                    .expected_pid,
                6006u);

      // (g) User explicitly selects primary while external is gone -> clears
      // pending external display_id and returning external display must NOT
      // hijack selection away from primary.
      live_displays = {primary};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_TRUE(PeerSessionTestAccessor::SelectionRequired(*session));
      ASSERT_TRUE(
          PeerSessionTestAccessor::SelectDisplayForTest(*session, primary.id));
      EXPECT_EQ(PeerSessionTestAccessor::SelectedDisplayIndex(*session), 0u);
      EXPECT_FALSE(PeerSessionTestAccessor::SelectionRequired(*session));
      EXPECT_EQ(PeerSessionTestAccessor::PendingExternalDisplayId(*session),
                std::nullopt);
      live_displays = {primary, ext_resized};
      ASSERT_TRUE(session->RefreshDisplays(live_displays));
      EXPECT_EQ(PeerSessionTestAccessor::SelectedDisplayIndex(*session), 0u);
      EXPECT_EQ(PeerSessionTestAccessor::CurrentSourceIdentity(*session),
                DisplaySourceKey(primary));

      PeerSessionTestAccessor::DetachPeerForTest(*session);
    });
  }
  factory = nullptr;
  signaling_thread->Stop();
  worker_thread->Stop();
  network_thread->Stop();
  webrtc::CleanupSSL();
}

}  // namespace
}  // namespace imcodes::rd
