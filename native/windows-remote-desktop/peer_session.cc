#include "third_party/imcodes_remote_desktop/peer_session.h"
#include "third_party/imcodes_remote_desktop/common/webrtc_traffic_stats.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <limits>
#include <optional>
#include <utility>

#include "api/jsep.h"
#include "api/make_ref_counted.h"
#include "api/rtp_parameters.h"
#include "api/rtp_sender_interface.h"
#include "api/set_local_description_observer_interface.h"
#include "api/set_remote_description_observer_interface.h"
#include "api/stats/rtc_stats_collector_callback.h"
#include "api/stats/rtcstats_objects.h"
#include "api/transport/bitrate_settings.h"
#include "rtc_base/logging.h"
#include "third_party/imcodes_remote_desktop/common/loopback_audio_device_module.h"
#include "third_party/imcodes_remote_desktop/display_preferences.h"
#include "third_party/imcodes_remote_desktop/mf_h264_encoder.h"
#include "third_party/imcodes_remote_desktop/quality_ladder.h"
#include "third_party/imcodes_remote_desktop/worker_policy.h"

namespace imcodes::rd {
namespace {

bool ExactKeys(const Json::Value& root,
               std::initializer_list<const char*> required,
               std::initializer_list<const char*> optional = {}) {
  if (!root.isObject()) return false;
  std::set<std::string> allowed;
  for (const char* key : required) {
    allowed.insert(key);
    if (!root.isMember(key)) return false;
  }
  for (const char* key : optional) allowed.insert(key);
  for (const std::string& key : root.getMemberNames()) {
    if (!allowed.contains(key)) return false;
  }
  return true;
}

class SetRemoteObserver
    : public webrtc::SetRemoteDescriptionObserverInterface {
 public:
  explicit SetRemoteObserver(std::function<void(bool, std::string)> done)
      : done_(std::move(done)) {}
  void OnSetRemoteDescriptionComplete(webrtc::RTCError error) override {
    done_(error.ok(), error.ok() ? std::string() : std::string(error.message()));
  }

 private:
  const std::function<void(bool, std::string)> done_;
};

class SetLocalObserver
    : public webrtc::SetLocalDescriptionObserverInterface {
 public:
  explicit SetLocalObserver(std::function<void(bool, std::string)> done)
      : done_(std::move(done)) {}
  void OnSetLocalDescriptionComplete(webrtc::RTCError error) override {
    done_(error.ok(), error.ok() ? std::string() : std::string(error.message()));
  }

 private:
  const std::function<void(bool, std::string)> done_;
};

class AnswerObserver
    : public webrtc::CreateSessionDescriptionObserver {
 public:
  explicit AnswerObserver(std::weak_ptr<PeerSession> session)
      : session_(std::move(session)) {}
  void OnSuccess(webrtc::SessionDescriptionInterface* description) override {
    std::unique_ptr<webrtc::SessionDescriptionInterface> owned(description);
    std::string sdp;
    if (!description || !description->ToString(&sdp)) return;
    if (auto session = session_.lock())
      session->SendAnswer(std::move(owned), sdp);
  }
  void OnFailure(webrtc::RTCError error) override {
    if (auto session = session_.lock()) {
      session->Close("peer_failed", true,
                     error.ok() ? "webrtc.create_answer"
                                : "webrtc.create_answer_error");
    }
  }

 private:
  const std::weak_ptr<PeerSession> session_;
};

std::u16string Utf8ToUtf16(const std::string& value) {
  if (value.empty()) return {};
  const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                                       value.data(), value.size(), nullptr, 0);
  if (size <= 0) return {};
  std::wstring wide(static_cast<size_t>(size), L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                          value.size(), wide.data(), size) != size) {
    return {};
  }
  return std::u16string(reinterpret_cast<const char16_t*>(wide.data()),
                        wide.size());
}

std::string Utf16ToUtf8(const std::u16string& value) {
  if (value.empty()) return {};
  const auto* wide = reinterpret_cast<const wchar_t*>(value.data());
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide,
                                       static_cast<int>(value.size()), nullptr,
                                       0, nullptr, nullptr);
  if (size <= 0) return {};
  std::string result(static_cast<size_t>(size), '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide,
                          static_cast<int>(value.size()), result.data(), size,
                          nullptr, nullptr) != size) {
    return {};
  }
  return result;
}

bool SameDisplay(const DisplayInfo& left, const DisplayInfo& right) {
  return left.id == right.id && left.label == right.label &&
         left.device_name == right.device_name &&
         left.desktop_rect.left == right.desktop_rect.left &&
         left.desktop_rect.top == right.desktop_rect.top &&
         left.desktop_rect.right == right.desktop_rect.right &&
         left.desktop_rect.bottom == right.desktop_rect.bottom &&
         left.width == right.width && left.height == right.height &&
         left.rotation_degrees == right.rotation_degrees &&
         std::abs(left.dpi_scale - right.dpi_scale) < 0.001 &&
         left.primary == right.primary && left.available == right.available &&
         left.imcodes_virtual == right.imcodes_virtual &&
         left.external_source == right.external_source &&
         left.external_source_id == right.external_source_id &&
         left.external_pid == right.external_pid &&
         left.external_use_keyed_mutex == right.external_use_keyed_mutex;
}

bool SameTopology(const std::vector<DisplayInfo>& left,
                  const std::vector<DisplayInfo>& right) {
  return left.size() == right.size() &&
         std::equal(left.begin(), left.end(), right.begin(), SameDisplay);
}

bool InputApplied(common::InputResult result) noexcept {
  return result == common::InputResult::kApplied;
}

common::TransportTime CurrentTransportTime() noexcept {
  return {
      std::chrono::duration_cast<std::chrono::milliseconds>(
          std::chrono::system_clock::now().time_since_epoch()).count(),
      std::chrono::duration_cast<std::chrono::milliseconds>(
          std::chrono::steady_clock::now().time_since_epoch()).count(),
  };
}

common::DataChannelKind CommonChannelKind(const std::string& label) {
  if (label == kControlChannel) return common::DataChannelKind::kControl;
  if (label == kKeyboardChannel) return common::DataChannelKind::kKeyboard;
  return common::DataChannelKind::kPointer;
}

const char* ChannelLabel(common::DataChannelKind channel) noexcept {
  switch (channel) {
    case common::DataChannelKind::kControl:
      return kControlChannel;
    case common::DataChannelKind::kKeyboard:
      return kKeyboardChannel;
    case common::DataChannelKind::kPointer:
      return kPointerChannel;
  }
  return kControlChannel;
}

common::PeerConnectionState CommonPeerConnectionState(
    webrtc::PeerConnectionInterface::PeerConnectionState state) noexcept {
  using WebRtcState =
      webrtc::PeerConnectionInterface::PeerConnectionState;
  switch (state) {
    case WebRtcState::kNew:
      return common::PeerConnectionState::kNew;
    case WebRtcState::kConnecting:
      return common::PeerConnectionState::kConnecting;
    case WebRtcState::kConnected:
      return common::PeerConnectionState::kConnected;
    case WebRtcState::kDisconnected:
      return common::PeerConnectionState::kDisconnected;
    case WebRtcState::kFailed:
      return common::PeerConnectionState::kFailed;
    case WebRtcState::kClosed:
      return common::PeerConnectionState::kClosed;
  }
  return common::PeerConnectionState::kFailed;
}

common::DataChannelState CommonDataChannelState(
    webrtc::DataChannelInterface::DataState state) noexcept {
  switch (state) {
    case webrtc::DataChannelInterface::kConnecting:
      return common::DataChannelState::kConnecting;
    case webrtc::DataChannelInterface::kOpen:
      return common::DataChannelState::kOpen;
    case webrtc::DataChannelInterface::kClosing:
    case webrtc::DataChannelInterface::kClosed:
      return common::DataChannelState::kClosed;
  }
  return common::DataChannelState::kFailed;
}

const char* PeerConnectionStateName(
    webrtc::PeerConnectionInterface::PeerConnectionState state) noexcept {
  using WebRtcState =
      webrtc::PeerConnectionInterface::PeerConnectionState;
  switch (state) {
    case WebRtcState::kNew:
      return "new";
    case WebRtcState::kConnecting:
      return "connecting";
    case WebRtcState::kConnected:
      return "connected";
    case WebRtcState::kDisconnected:
      return "disconnected";
    case WebRtcState::kFailed:
      return "failed";
    case WebRtcState::kClosed:
      return "closed";
  }
  return "unknown";
}

const char* IceConnectionStateName(
    webrtc::PeerConnectionInterface::IceConnectionState state) noexcept {
  using IceState = webrtc::PeerConnectionInterface::IceConnectionState;
  switch (state) {
    case IceState::kIceConnectionNew:
      return "new";
    case IceState::kIceConnectionChecking:
      return "checking";
    case IceState::kIceConnectionConnected:
      return "connected";
    case IceState::kIceConnectionCompleted:
      return "completed";
    case IceState::kIceConnectionFailed:
      return "failed";
    case IceState::kIceConnectionDisconnected:
      return "disconnected";
    case IceState::kIceConnectionClosed:
      return "closed";
    default:
      return "unknown";
  }
}

const char* IceGatheringStateName(
    webrtc::PeerConnectionInterface::IceGatheringState state) noexcept {
  using GatherState =
      webrtc::PeerConnectionInterface::IceGatheringState;
  switch (state) {
    case GatherState::kIceGatheringNew:
      return "new";
    case GatherState::kIceGatheringGathering:
      return "gathering";
    case GatherState::kIceGatheringComplete:
      return "complete";
  }
  return "unknown";
}

const char* DataChannelStateName(
    webrtc::DataChannelInterface::DataState state) noexcept {
  switch (state) {
    case webrtc::DataChannelInterface::kConnecting:
      return "connecting";
    case webrtc::DataChannelInterface::kOpen:
      return "open";
    case webrtc::DataChannelInterface::kClosing:
      return "closing";
    case webrtc::DataChannelInterface::kClosed:
      return "closed";
  }
  return "unknown";
}

}  // namespace

const char* TerminalReasonName(
    common::TransportTerminalReason reason) noexcept {
  switch (reason) {
    case common::TransportTerminalReason::kNone:
      return "none";
    case common::TransportTerminalReason::kStopped:
      return "stopped_by_controller";
    case common::TransportTerminalReason::kRouteExpired:
      return "authority_expired";
    case common::TransportTerminalReason::kLeaseExpired:
      return "lease_expired";
    case common::TransportTerminalReason::kIdleTimeout:
      return "idle_timeout";
    case common::TransportTerminalReason::kMediaStalled:
      return "media_stalled";
    case common::TransportTerminalReason::kPeerFailed:
      return "peer_failed";
    case common::TransportTerminalReason::kChannelFailed:
      return "channel_failed";
    case common::TransportTerminalReason::kCandidateOverflow:
      return "candidate_overflow";
    case common::TransportTerminalReason::kAdapterFailure:
      return "adapter_failure";
    case common::TransportTerminalReason::kProtocolViolation:
      return "protocol_error";
  }
  return "unknown";
}

class PeerMediaStatsObserver : public webrtc::RTCStatsCollectorCallback {
 public:
  PeerMediaStatsObserver(std::weak_ptr<PeerSession> session,
                         uint64_t generation)
      : session_(std::move(session)), generation_(generation) {}

  void OnStatsDelivered(
      const webrtc::scoped_refptr<const webrtc::RTCStatsReport>& report)
      override {
    bool has_outbound_video = false;
    uint64_t outbound_bytes = 0;
    if (report) {
      for (const auto* stats :
           report->GetStatsOfType<webrtc::RTCOutboundRtpStreamStats>()) {
        if (!stats->kind || *stats->kind != "video" || !stats->bytes_sent)
          continue;
        has_outbound_video = true;
        const uint64_t bytes = *stats->bytes_sent;
        outbound_bytes = std::numeric_limits<uint64_t>::max() - outbound_bytes <
                                 bytes
                             ? std::numeric_limits<uint64_t>::max()
                             : outbound_bytes + bytes;
      }
    }
    if (auto session = session_.lock()) {
      session->HandleMediaStats(generation_, has_outbound_video,
                                outbound_bytes, report ? imcodes::rd::ReadTrafficStats(*report) : std::vector<imcodes::rd::TrafficSample>{});
    }
  }

 private:
  const std::weak_ptr<PeerSession> session_;
  const uint64_t generation_;
};

PeerDataObserver::PeerDataObserver(std::weak_ptr<PeerSession> session,
                                   std::string label)
    : session_(std::move(session)), label_(std::move(label)) {}

void PeerDataObserver::OnStateChange() {
  if (auto session = session_.lock()) session->HandleChannelState(label_);
}

void PeerDataObserver::OnMessage(const webrtc::DataBuffer& buffer) {
  if (auto session = session_.lock()) session->HandleData(label_, buffer);
}

common::QualitySelection PeerSession::WindowsQualityLadder::Select(
    const common::QualityTarget& target) const noexcept {
  SetMfH264QualityPreferenceForSession(session_id_, target.preference);
  const QualitySelection selected = SelectQuality(
      target.bitrate_bps, static_cast<int>(target.source_pixels.width),
      static_cast<int>(target.source_pixels.height), target.preference);
  return {
      selected.id,
      {static_cast<std::uint32_t>(selected.width),
       static_cast<std::uint32_t>(selected.height)},
      static_cast<std::uint32_t>(selected.fps),
      selected.bitrate_bps,
      0,
      selected.meets_preference_floor,
  };
}

std::shared_ptr<PeerSession> PeerSession::Create(
    Authority authority,
    webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory,
    std::vector<DisplayInfo> displays,
    AcquireSource acquire_source,
    ReleaseSource release_source,
    InputArbiter* input,
    ClipboardSequence clipboard_sequence,
    ReadClipboardText read_clipboard_text,
    RequestUnlock request_unlock,
    webrtc::Thread* signaling_thread,
    EmitJson emit,
    AudioEnabledCallback on_audio_enabled_changed,
    common::TransportSessionLimits limits) {
  return std::shared_ptr<PeerSession>(new PeerSession(
      std::move(authority), std::move(factory), std::move(displays),
      std::move(acquire_source), std::move(release_source), input,
      std::move(clipboard_sequence), std::move(read_clipboard_text),
      std::move(request_unlock), signaling_thread,
      std::move(emit), std::move(on_audio_enabled_changed),
      std::move(limits)));
}

PeerSession::PeerSession(
    Authority authority,
    webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory,
    std::vector<DisplayInfo> displays,
    AcquireSource acquire_source,
    ReleaseSource release_source,
    InputArbiter* input,
    ClipboardSequence clipboard_sequence,
    ReadClipboardText read_clipboard_text,
    RequestUnlock request_unlock,
    webrtc::Thread* signaling_thread,
    EmitJson emit,
    AudioEnabledCallback on_audio_enabled_changed,
    common::TransportSessionLimits limits)
    : authority_(std::move(authority)),
      factory_(std::move(factory)),
      displays_(std::move(displays)),
      input_(input),
      external_input_(std::make_unique<ExternalDisplayInputClient>()),
      request_unlock_(std::move(request_unlock)),
      signaling_thread_(signaling_thread),
      emit_(std::move(emit)),
      on_audio_enabled_changed_(std::move(on_audio_enabled_changed)),
      transport_quality_ladder_(authority_.session_id),
      transport_core_(*this, transport_quality_ladder_, limits) {
  capture_adapter_ = std::make_unique<WindowsDxgiCaptureTrackAdapter>(
      std::move(acquire_source), std::move(release_source));
  if (input_) {
    clipboard_adapter_ = std::make_unique<WindowsClipboardAdapter>(
        *input_, std::move(clipboard_sequence), std::move(read_clipboard_text),
        authority_.session_id + ":clipboard");
  }
  display_adapter_ = std::make_unique<WindowsDisplayAdapter>(
      [this]() -> const std::vector<DisplayInfo>& { return displays_; });
  RefreshCommonTopology();
  const auto primary = std::find_if(displays_.begin(), displays_.end(),
                                    [](const DisplayInfo& display) {
                                      return display.primary;
                                    });
  if (primary != displays_.end())
    selected_display_ = static_cast<size_t>(primary - displays_.begin());
}

PeerSession::~PeerSession() {
  Close("worker_failed", false);
}

common::RouteAuthorityIdentity PeerSession::CommonIdentity() const {
  return {
      authority_.request_id,
      authority_.session_id,
      authority_.capability,
      static_cast<common::WorkerGeneration>(authority_.daemon_generation),
      static_cast<std::uint64_t>(authority_.route_generation.value_or(1)),
  };
}

common::RouteAuthority PeerSession::CommonAuthority(
    const Authority& authority) const {
  return {
      {
          authority.request_id,
          authority.session_id,
          authority.capability,
          static_cast<common::WorkerGeneration>(authority.daemon_generation),
          static_cast<std::uint64_t>(authority.route_generation.value_or(1)),
      },
      authority.expires_at_ms,
      authority.lease_expires_at_ms,
      authority.mode == kControlMode ? common::TransportSessionMode::kControl
                                     : common::TransportSessionMode::kView,
      static_cast<std::uint64_t>(authority.input_epoch),
      authority.relay_bitrate_cap_bps,
  };
}

common::TransportCallbackStamp PeerSession::CallbackStamp() const {
  const common::RouteAuthorityIdentity identity = CommonIdentity();
  return {identity.daemon_generation, identity.route_generation};
}

common::TransportTime PeerSession::NowTransportTime() const noexcept {
  return now_clock_ ? now_clock_() : CurrentTransportTime();
}

bool PeerSession::StartTransport(const common::RouteAuthority& authority) {
  if (authority.identity.request_id != authority_.request_id ||
      authority.identity.session_id != authority_.session_id ||
      authority.identity.negotiated_capability_binding !=
          authority_.capability) {
    return false;
  }
  if (bypass_webrtc_for_testing_) {
    emit_transport_terminal_ = true;
    return true;
  }
  webrtc::PeerConnectionInterface::RTCConfiguration config;
  config.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
  config.bundle_policy =
      webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;
  config.continual_gathering_policy =
      webrtc::PeerConnectionInterface::GATHER_CONTINUALLY;
  for (const IceServer& source : authority_.ice_servers) {
    webrtc::PeerConnectionInterface::IceServer server;
    server.urls = source.urls;
    server.username = source.username;
    server.password = source.credential;
    config.servers.push_back(std::move(server));
  }
  webrtc::PeerConnectionDependencies dependencies(this);
  auto result = factory_->CreatePeerConnectionOrError(
      config, std::move(dependencies));
  if (!result.ok()) {
    last_failure_source_ = "webrtc.create_peer_connection";
    last_failure_detail_ = result.error().message();
    EmitDiag("adapter_failure", last_failure_detail_,
             [&]() {
               Json::Value extra(Json::objectValue);
               extra["source"] = last_failure_source_;
               return extra;
             }());
    return false;
  }
  peer_ = std::move(result.value());
  return ApplyTransportBitratePolicy(false);
}

bool PeerSession::Initialize() {
  const auto startup_virtual_display = std::find_if(
      displays_.begin(), displays_.end(),
      [](const DisplayInfo& display) { return display.imcodes_virtual; });
  if (startup_virtual_display != displays_.end()) {
    VirtualDisplayPreferences preferences;
    // Only honor a persisted DPI scale when the persisted mode matches the
    // actual mode currently enumerated. A stale entry left behind by a failed
    // higher-resolution switch (or by another worker that crashed mid-rebind)
    // is treated as no preference, and the recommended scale for the actual
    // current resolution is used instead. This prevents a stale scale from
    // being applied on a display that no longer exposes that resolution, which
    // would otherwise ship mismatched texture descriptors to the compositor and
    // cause c00001ad-format dwm crashes during the first media frame.
    const bool scale_persisted_for_current_mode =
        LoadVirtualDisplayPreferences(&preferences) &&
        preferences.width == startup_virtual_display->width &&
        preferences.height == startup_virtual_display->height &&
        IsAllowedRemoteDisplayScale(preferences.dpi_scale_percent);
    const int desired_scale = scale_persisted_for_current_mode
        ? preferences.dpi_scale_percent
        : RecommendedRemoteDisplayScale(startup_virtual_display->width,
                                        startup_virtual_display->height);
    if (std::lround(startup_virtual_display->dpi_scale * 100.0) !=
            desired_scale &&
        SetDisplayDpiScale(*startup_virtual_display, desired_scale)) {
      std::vector<DisplayInfo> refreshed = EnumerateDisplays();
      if (!refreshed.empty()) displays_ = std::move(refreshed);
    }
  }
  if (!factory_ || !capture_adapter_ ||
      capture_adapter_->ProbeReadiness() != common::ReadinessState::kReady ||
      displays_.empty() || !input_ || !signaling_thread_ ||
      !signaling_thread_->IsCurrent() || !RefreshCommonTopology()) {
    return false;
  }
  if (!transport_core_.Start(CommonAuthority(authority_),
                             NowTransportTime()) ||
      !transport_core_.SetLocalIceEmissionReady(CallbackStamp())) {
    return false;
  }
  // An IM.codes virtual display exists only after the real desktop failed its
  // bounded presentability gate. Prefer that exact adapter on the retry; never
  // select a similarly named third-party virtual adapter. Without it, retain
  // the normal primary-first behavior and try other attached real displays.
  std::vector<size_t> candidates;
  candidates.reserve(displays_.size());
  const auto virtual_display = std::find_if(
      displays_.begin(), displays_.end(),
      [](const DisplayInfo& display) { return display.imcodes_virtual; });
  if (virtual_display != displays_.end()) {
    candidates.push_back(
        static_cast<size_t>(virtual_display - displays_.begin()));
  }
  if (std::find(candidates.begin(), candidates.end(), selected_display_) ==
      candidates.end()) {
    candidates.push_back(selected_display_);
  }
  for (size_t index = 0; index < displays_.size(); ++index) {
    if (std::find(candidates.begin(), candidates.end(), index) ==
        candidates.end()) {
      candidates.push_back(index);
    }
  }
  for (const size_t index : candidates) {
    auto candidate = capture_adapter_->Acquire(ToCommonDisplayTopology(
        displays_[index], CommonIdentity().daemon_generation));
    if (!candidate) continue;
    if (candidate->Start() && candidate->WaitForFirstFrame(
            std::chrono::milliseconds(kFirstPresentableFrameTimeoutMs))) {
      selected_display_ = index;
      source_ = std::move(candidate);
      break;
    }
  }
  if (!source_) {
    last_failure_source_ = "windows.dxgi_acquire";
    last_failure_detail_ = "no_presentable_source";
    EmitDiag("adapter_failure", last_failure_detail_, [&]() {
      Json::Value extra(Json::objectValue);
      extra["source"] = last_failure_source_;
      return extra;
    }());
    return false;
  }
  webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface> native_source(
      source_->source());
  if (!native_source) return false;
  track_ = factory_->CreateVideoTrack(native_source,
                                      "imcodes-remote-desktop");
  if (!track_) return false;
  track_->set_content_hint(
      webrtc::VideoTrackInterface::ContentHint::kDetailed);
  const auto added = peer_->AddTrack(track_, {"imcodes-remote-desktop"});
  if (!added.ok()) return false;
  webrtc::RtpParameters parameters = added.value()->GetParameters();
  if (parameters.encodings.empty()) return false;
  for (webrtc::RtpEncodingParameters& encoding : parameters.encodings) {
    encoding.min_bitrate_bps = static_cast<int>(kMinVideoBitrateBps);
    // The hard per-viewer maximum headroom, set once: left unset, libwebrtc
    // caps at 2.5 Mbps. Route-specific limits (`relay_cap_bps`, non-direct cap,
    // or uncapped direct P2P) move the estimator bound (ApplyTransportBitratePolicy).
    encoding.max_bitrate_bps = static_cast<int>(kMaxViewerVideoBitrateBps);
  }
  parameters.degradation_preference =
      webrtc::DegradationPreference::MAINTAIN_RESOLUTION;
  // Held until the input channels are open — see video_activated_.
  for (webrtc::RtpEncodingParameters& encoding : parameters.encodings) {
    encoding.active = false;
  }
  if (!added.value()->SetParameters(parameters).ok()) return false;
  webrtc::scoped_refptr<webrtc::AudioSourceInterface> audio_source =
      factory_->CreateAudioSource(MakeDesktopAudioOptions());
  if (audio_source) {
    auto audio_track =
        factory_->CreateAudioTrack("imcodes-audio", audio_source.get());
    if (audio_track) {
      audio_track->set_enabled(false);
      const auto audio_added =
          peer_->AddTrack(audio_track, {"imcodes-remote-desktop"});
      if (audio_added.ok()) {
        audio_track_ = std::move(audio_track);
      } else {
        RTC_LOG(LS_WARNING) << "remote desktop failed to add audio track: "
                            << audio_added.error().message();
      }
    }
  }
  Json::Value initial = BaseEnvelope(kModeStateType, authority_);
  initial["mode"] = authority_.mode;
  initial["inputEpoch"] = authority_.input_epoch;
  initial["reason"] = "initial";
  emit_(initial);
  emit_transport_terminal_ = true;
  return true;
}

bool PeerSession::ApplyTransportBitratePolicy(bool direct) {
  if (!peer_) return false;
  viewer_bitrate_ceiling_bps_ = ViewerVideoBitrateCeiling(
      transport_core_.viewer_preference(), direct,
      authority_.relay_bitrate_cap_bps);
  // A route change reseeds the estimate; a viewer ceiling change (Ultra/Unlimited)
  // only moves the bound and keeps the running estimate.
  const bool reseed = !direct_bitrate_policy_.has_value() ||
                      *direct_bitrate_policy_ != direct;
  if (!reseed && applied_bitrate_ceiling_bps_ == viewer_bitrate_ceiling_bps_) {
    return true;
  }
  const TransportBitratePolicy policy = SelectTransportBitratePolicy(
      direct, authority_.relay_bitrate_cap_bps, viewer_bitrate_ceiling_bps_);
  webrtc::BitrateSettings bitrate_settings;
  bitrate_settings.min_bitrate_bps = static_cast<int>(policy.min_bps);
  if (reseed) {
    bitrate_settings.start_bitrate_bps = static_cast<int>(policy.start_bps);
  }
  bitrate_settings.max_bitrate_bps = static_cast<int>(policy.max_bps);
  const webrtc::RTCError result = peer_->SetBitrate(bitrate_settings);
  if (!result.ok()) {
    RTC_LOG(LS_WARNING) << "remote desktop bitrate reseed failed: "
                        << result.message();
    return false;
  }
  direct_bitrate_policy_ = direct;
  applied_bitrate_ceiling_bps_ = viewer_bitrate_ceiling_bps_;
  return true;
}

QualityPreference PeerSession::EffectiveEncoderQualityPreference(
    const QualityPreference& preference) const {
  const bool direct =
      transport_core_.path() == common::TransportPath::kDirect;
  QualityPreference effective_preference =
      NormalizeQualityPreference(preference);
  effective_preference.max_fps =
      EffectiveMaxFps(effective_preference.max_fps, direct);
  effective_preference.max_bitrate_bps = EffectiveBitrateCap(
      effective_preference.max_bitrate_bps, authority_.relay_bitrate_cap_bps,
      direct);
  return effective_preference;
}

void PeerSession::SyncEncoderQualityPreference() {
  SetMfH264QualityPreferenceForSession(
      authority_.session_id,
      EffectiveEncoderQualityPreference(transport_core_.viewer_preference()));
}

void PeerSession::SyncVideoSenderMaxFramerate() {
  if (closed_ || !peer_) return;
  const int ceiling_fps = EffectiveMaxFps(
      transport_core_.viewer_preference().max_fps,
      transport_core_.path() == common::TransportPath::kDirect);
  const double max_framerate =
      static_cast<double>(ceiling_fps > 0 ? ceiling_fps : 240);
  for (const auto& sender : peer_->GetSenders()) {
    if (!sender->track() || sender->track()->kind() !=
                                webrtc::MediaStreamTrackInterface::kVideoKind) {
      continue;
    }
    webrtc::RtpParameters parameters = sender->GetParameters();
    bool changed = false;
    for (webrtc::RtpEncodingParameters& encoding : parameters.encodings) {
      if (!encoding.max_framerate.has_value() ||
          *encoding.max_framerate != max_framerate) {
        encoding.max_framerate = max_framerate;
        changed = true;
      }
    }
    if (changed) {
      (void)sender->SetParameters(parameters);
    }
    break;
  }
}

void PeerSession::SyncCaptureFrameRate() {
  const int target_fps =
      static_cast<int>(transport_core_.ResolveCaptureTargetFps());
  if (source_) {
    source_->SetTargetFps(target_fps);
  }
  SyncVideoSenderMaxFramerate();
}

void PeerSession::SetAudioEnabled(bool enabled) {
  const bool next = !closed_ && enabled;
  if (audio_track_) {
    audio_track_->set_enabled(next);
  }
  if (audio_enabled_ == next) return;
  audio_enabled_ = next;
  if (on_audio_enabled_changed_) {
    on_audio_enabled_changed_(next);
  }
}

bool PeerSession::ApplyOffer(const std::string& sdp) {
  if (closed_ || !peer_ || setting_remote_description_ || sdp.empty() ||
      sdp.size() > 256 * 1024)
    return false;
  webrtc::SdpParseError error;
  std::unique_ptr<webrtc::SessionDescriptionInterface> offer =
      webrtc::CreateSessionDescription(webrtc::SdpType::kOffer, sdp, &error);
  if (!offer) return false;
  if (!transport_core_.BeginIceRestart(CallbackStamp())) return false;
  setting_remote_description_ = true;
  std::weak_ptr<PeerSession> weak = shared_from_this();
  peer_->SetRemoteDescription(
      std::move(offer),
      webrtc::make_ref_counted<SetRemoteObserver>(
          [weak](bool success, std::string error_detail) {
            if (auto session = weak.lock()) {
              session->OnRemoteDescriptionSet(success, std::move(error_detail));
            }
          }));
  return true;
}

void PeerSession::OnRemoteDescriptionSet(bool success,
                                         std::string error_detail) {
  setting_remote_description_ = false;
  if (!success) {
    last_failure_source_ = "webrtc.set_remote_description";
    last_failure_detail_ = error_detail;
    EmitDiag("adapter_failure", error_detail, [&]() {
      Json::Value extra(Json::objectValue);
      extra["source"] = last_failure_source_;
      return extra;
    }());
    Close("peer_failed", true, "webrtc.set_remote_description");
    return;
  }
  if (!transport_core_.SetRemoteDescriptionReady(CallbackStamp())) {
    last_failure_source_ = "transport.set_remote_description_ready";
    last_failure_detail_ = "rejected";
    Close("peer_failed", true, "transport.set_remote_description_ready");
    return;
  }
  CreateAnswer();
}

void PeerSession::CreateAnswer() {
  if (closed_ || !peer_) return;
  answer_observer_ =
      webrtc::make_ref_counted<AnswerObserver>(weak_from_this());
  peer_->CreateAnswer(answer_observer_.get(),
                      webrtc::PeerConnectionInterface::RTCOfferAnswerOptions());
}

void PeerSession::SendAnswer(
    std::unique_ptr<webrtc::SessionDescriptionInterface> answer,
    const std::string& sdp) {
  if (closed_ || !peer_ || !answer) return;
  std::weak_ptr<PeerSession> weak = shared_from_this();
  peer_->SetLocalDescription(
      std::move(answer),
      webrtc::make_ref_counted<SetLocalObserver>(
          [weak, sdp](bool success, std::string error_detail) {
            if (auto session = weak.lock()) {
              if (!success) {
                session->last_failure_source_ = "webrtc.set_local_description";
                session->last_failure_detail_ = std::move(error_detail);
                session->EmitDiag("adapter_failure",
                                  session->last_failure_detail_, [&]() {
                                    Json::Value extra(Json::objectValue);
                                    extra["source"] =
                                        session->last_failure_source_;
                                    return extra;
                                  }());
                session->Close("peer_failed", true,
                               "webrtc.set_local_description");
                return;
              }
              Json::Value response =
                  BaseEnvelope(kAnswerType, session->authority_);
              response["sdp"] = sdp;
              session->emit_(response);
            }
          }));
}

bool PeerSession::AddIce(const std::string& mid,
                         const std::string& candidate) {
  if (closed_ || !peer_) return false;
  webrtc::SdpParseError error;
  std::unique_ptr<webrtc::IceCandidate> parsed(
      webrtc::CreateIceCandidate(mid, 0, candidate, &error));
  if (!parsed) return false;
  return transport_core_.AddRemoteIceCandidate(
      CommonIdentity(), common::IceCandidate{mid, candidate});
}

bool PeerSession::AddRemoteIceCandidate(
    const common::IceCandidate& candidate) {
  webrtc::SdpParseError error;
  std::unique_ptr<webrtc::IceCandidate> parsed(
      webrtc::CreateIceCandidate(candidate.media_id, 0,
                                candidate.candidate, &error));
  const bool added = parsed && peer_ && peer_->AddIceCandidate(parsed.get());
  if (!added) {
    last_failure_source_ = "webrtc.add_ice_candidate";
    last_failure_detail_ = !parsed ? error.description : "peer_add_ice_failed";
    EmitDiag("adapter_failure", last_failure_detail_, [&]() {
      Json::Value extra(Json::objectValue);
      extra["source"] = last_failure_source_;
      return extra;
    }());
  }
  return added;
}

bool PeerSession::Renew(const Authority& renewal) {
  const Authority bound_renewal =
      BindOmittedAuthorityFields(authority_, renewal);
  if (!Matches(bound_renewal) ||
      bound_renewal.daemon_generation != authority_.daemon_generation ||
      bound_renewal.route_generation != authority_.route_generation ||
      !transport_core_.RenewLease(CommonAuthority(bound_renewal),
                                  NowTransportTime())) {
    return false;
  }
  authority_.lease_expires_at_ms = bound_renewal.lease_expires_at_ms;
  return true;
}

bool PeerSession::SetMode(const Authority& update, const std::string& reason) {
  const Authority bound_update =
      BindOmittedAuthorityFields(authority_, update);
  if (!Matches(bound_update) ||
      (bound_update.mode != kViewMode && bound_update.mode != kControlMode) ||
      !transport_core_.UpdateMode(CommonAuthority(bound_update),
                                  NowTransportTime())) {
    return false;
  }
  // The input epoch moves with the mode, and every input frame is bound to it,
  // so a stale-mode packet is already refused without a separate counter.
  authority_.mode = bound_update.mode;
  authority_.input_epoch = bound_update.input_epoch;
  authority_.lease_expires_at_ms = bound_update.lease_expires_at_ms;
  Json::Value response = BaseEnvelope(kModeStateType, authority_);
  response["mode"] = authority_.mode;
  response["inputEpoch"] = authority_.input_epoch;
  response["reason"] = reason == "initial" ? "initial" : "user_selected";
  emit_(response);
  SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
  return true;
}

bool PeerSession::Tick(int64_t now_unix_ms) {
  ReconcilePendingSoftwareFallbackDiag(/*terminating=*/false);
  clipboard_paste_assembler_.Expire(std::chrono::steady_clock::now());
  common::TransportTime now = NowTransportTime();
  now.unix_ms = now_unix_ms;
  if (!transport_core_.Tick(now)) {
    clipboard_sync_input_epoch_.reset();
    return false;
  }
  if (!controlling() || !clipboard_sync_input_epoch_.has_value() ||
      authority_.input_epoch != *clipboard_sync_input_epoch_) {
    clipboard_sync_input_epoch_.reset();
    return true;
  }
  if (InputReady() && ChannelsReady() && clipboard_adapter_ &&
      now_unix_ms >= next_clipboard_poll_ms_) {
    next_clipboard_poll_ms_ = now_unix_ms + 250;
    std::string text;
    if (clipboard_adapter_->PollRemoteClipboardChange(&text)) {
      (void)SendClipboardUpdate(text);
    }
  }
  return true;
}

void PeerSession::TouchActivity() {
  transport_core_.RecordActivity(CommonIdentity(), NowTransportTime());
}

void PeerSession::CheckMediaProgress() {
  if (closed_ || !peer_ || !source_ ||
      peer_->peer_connection_state() !=
          webrtc::PeerConnectionInterface::PeerConnectionState::kConnected) {
    return;
  }
  const int64_t now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                             std::chrono::steady_clock::now().time_since_epoch())
                             .count();
  if (media_stats_in_flight_ &&
      now_ms - media_stats_requested_at_ms_ < 3'000) {
    return;
  }
  if (!media_stats_in_flight_ && media_stats_requested_at_ms_ > 0 &&
      now_ms - media_stats_requested_at_ms_ < 1'000) {
    return;
  }
  media_stats_in_flight_ = true;
  media_stats_requested_at_ms_ = now_ms;
  const uint64_t generation = ++media_stats_generation_;
  auto callback = webrtc::make_ref_counted<PeerMediaStatsObserver>(
      weak_from_this(), generation);
  peer_->GetStats(callback.get());
}

void PeerSession::HandleMediaStats(uint64_t generation,
                                   bool has_outbound_video,
                                   uint64_t outbound_bytes,
                                   std::vector<imcodes::rd::TrafficSample> traffic) {
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask(
        [weak, generation, has_outbound_video, outbound_bytes, traffic = std::move(traffic)] {
          if (auto session = weak.lock()) {
            session->HandleMediaStats(generation, has_outbound_video,
                                      outbound_bytes, std::move(traffic));
          }
        });
    return;
  }
  if (closed_ || generation != media_stats_generation_) return;
  media_stats_in_flight_ = false;
  ReconcilePendingSoftwareFallbackDiag(/*terminating=*/false);
  for (const auto& sample : traffic) emit_(imcodes::rd::TrafficEnvelope(authority_, sample, traffic_peer_id_));
  if (!has_outbound_video || !source_) return;
  const std::string capture_diag = source_->diagnostics_summary();
  if (!capture_diag.empty()) {
    last_capture_diag_ = capture_diag;
  }
  const common::TransportTime now = NowTransportTime();
  const auto diag_before = transport_core_.diagnostics();
  const uint64_t source_frames = source_->captured_frames();
  const bool media_started = diag_before.last_outbound_video_bytes > 0;
  const bool bytes_advanced =
      outbound_bytes > diag_before.last_outbound_video_bytes;
  const int64_t stall_ms =
      diag_before.last_media_progress_monotonic_ms > 0 &&
              now.monotonic_ms > diag_before.last_media_progress_monotonic_ms
          ? (now.monotonic_ms - diag_before.last_media_progress_monotonic_ms)
          : 0;
  const bool source_frames_advanced =
      source_frames > diag_before.source_frames_at_media_progress;
  if (bytes_advanced) {
    stall_recovery_episode_progress_ms_ = -1;
    stall_hw_fallback_attempted_for_episode_ = false;
    if (last_failure_source_ == "transport.media_stall") {
      last_failure_source_.clear();
      last_failure_detail_.clear();
    }
  } else if (diag_before.last_media_progress_monotonic_ms > 0 &&
             source_frames_advanced) {
    if (stall_ms >= kWindowsMediaStallEncoderFallbackMs &&
        !stall_hw_fallback_attempted_for_episode_) {
      stall_hw_fallback_attempted_for_episode_ = true;
      stall_recovery_episode_progress_ms_ =
          diag_before.last_media_progress_monotonic_ms;
      const auto enc =
          GetMfH264RuntimeDiagnosticsForSession(authority_.session_id);
      const bool enc_is_hw = enc.has_value() && enc->initialized && enc->hardware;
      const bool fallback_requested =
          enc_is_hw && RequestSoftwareFallbackForSession(authority_.session_id);
      RequestImmediateVideoKeyframe();
      Json::Value extra(Json::objectValue);
      extra["stallMs"] = static_cast<Json::Int64>(stall_ms);
      extra["sourceFrames"] = static_cast<Json::UInt64>(source_frames);
      extra["outboundBytes"] = static_cast<Json::UInt64>(outbound_bytes);
      extra["wasHardware"] = enc_is_hw;
      extra["fallbackRequested"] = fallback_requested;
      extra["switchedToSoftware"] = false;
      if (fallback_requested) {
        const auto fb_status =
            GetMfH264SoftwareFallbackStatusForSession(authority_.session_id);
        stall_fallback_pending_ = true;
        stall_fallback_pending_seq_ = fb_status ? fb_status->seq : 0;
        extra["fallbackState"] = "pending";
        extra["action"] = "session_software_fallback_requested";
        EmitDiag("media_stall_encoder_fallback_requested",
                 "stallMs=" + std::to_string(stall_ms), extra);
      } else {
        extra["action"] = "keyframe_requested";
        EmitDiag("media_stall_keyframe_retry",
                 "stallMs=" + std::to_string(stall_ms), extra);
      }
    } else if (stall_ms >= kWindowsMediaStallWarningMs &&
               stall_recovery_episode_progress_ms_ !=
                   diag_before.last_media_progress_monotonic_ms) {
      stall_recovery_episode_progress_ms_ =
          diag_before.last_media_progress_monotonic_ms;
      RequestImmediateVideoKeyframe();
      Json::Value extra(Json::objectValue);
      extra["stallMs"] = static_cast<Json::Int64>(stall_ms);
      extra["sourceFrames"] = static_cast<Json::UInt64>(source_frames);
      extra["outboundBytes"] = static_cast<Json::UInt64>(outbound_bytes);
      extra["action"] = "keyframe_requested";
      EmitDiag("media_stall_warning", "stallMs=" + std::to_string(stall_ms),
               extra);
    }
  }
  if (!transport_core_.RecordMediaProgress(
          CallbackStamp(), source_frames, outbound_bytes, now)) {
    return;
  }
  if (outbound_bytes > 0 && !media_started) {
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
  }
}

void PeerSession::ResetMediaProgressWatchdog() {
  ++media_stats_generation_;
  media_stats_in_flight_ = false;
  media_stats_requested_at_ms_ = 0;
  stall_recovery_episode_progress_ms_ = -1;
  stall_hw_fallback_attempted_for_episode_ = false;
  if (transport_core_.started() && !transport_core_.terminal()) {
    transport_core_.ResetMediaProgress(CallbackStamp(), NowTransportTime());
  }
}

void PeerSession::ReconcilePendingSoftwareFallbackDiag(bool terminating) {
  if (!stall_fallback_pending_) {
    if (terminating) {
      ClearMfH264SoftwareFallbackStatusForSession(authority_.session_id);
    }
    return;
  }
  const auto status =
      GetMfH264SoftwareFallbackStatusForSession(authority_.session_id);
  const bool matches_seq =
      status.has_value() &&
      (stall_fallback_pending_seq_ == 0 ||
       status->seq == stall_fallback_pending_seq_);
  if (matches_seq && status->state == SoftwareFallbackState::kSucceeded) {
    stall_fallback_pending_ = false;
    stall_fallback_pending_seq_ = 0;
    Json::Value extra(Json::objectValue);
    extra["wasHardware"] = true;
    extra["fallbackRequested"] = true;
    extra["switchedToSoftware"] = true;
    extra["fallbackState"] = "confirmed";
    extra["action"] = "session_software_fallback_confirmed";
    EmitDiag("media_stall_encoder_fallback", "fallbackState=confirmed", extra);
  } else if (matches_seq && status->state == SoftwareFallbackState::kFailed) {
    stall_fallback_pending_ = false;
    stall_fallback_pending_seq_ = 0;
    Json::Value extra(Json::objectValue);
    extra["wasHardware"] = true;
    extra["fallbackRequested"] = true;
    extra["switchedToSoftware"] = false;
    extra["fallbackState"] = "failed";
    extra["action"] = "session_software_fallback_failed";
    EmitDiag("media_stall_encoder_fallback_failed", "fallbackState=failed",
             extra);
  } else if (terminating) {
    stall_fallback_pending_ = false;
    stall_fallback_pending_seq_ = 0;
    Json::Value extra(Json::objectValue);
    extra["wasHardware"] = true;
    extra["fallbackRequested"] = true;
    extra["switchedToSoftware"] = false;
    extra["fallbackState"] = "unconfirmed";
    extra["action"] = "session_software_fallback_unconfirmed";
    EmitDiag("media_stall_encoder_fallback_unconfirmed",
             "fallbackState=unconfirmed", extra);
  }
  if (terminating) {
    ClearMfH264SoftwareFallbackStatusForSession(authority_.session_id);
  }
}

void PeerSession::Close(const char* terminal_reason,
                        bool emit_terminal,
                        const char* close_source) {
  if (closed_) return;
  ReconcilePendingSoftwareFallbackDiag(/*terminating=*/true);
  pending_terminal_reason_ = terminal_reason ? terminal_reason : "worker_failed";
  pending_terminal_source_ =
      close_source ? close_source : "session.close";
  emit_transport_terminal_ = emit_terminal;
  CapturePreTerminalSnapshotIfNeeded();
  common::TransportTerminalReason reason =
      common::TransportTerminalReason::kAdapterFailure;
  if (pending_terminal_reason_ == "stopped_by_controller") {
    reason = common::TransportTerminalReason::kStopped;
  } else if (pending_terminal_reason_ == "peer_failed") {
    reason = common::TransportTerminalReason::kPeerFailed;
  } else if (pending_terminal_reason_ == "protocol_error") {
    reason = common::TransportTerminalReason::kProtocolViolation;
  } else if (pending_terminal_reason_ == "idle_timeout") {
    reason = common::TransportTerminalReason::kIdleTimeout;
  } else if (pending_terminal_reason_ == "authority_expired") {
    reason = common::TransportTerminalReason::kRouteExpired;
  } else if (pending_terminal_reason_ == "lease_expired") {
    reason = common::TransportTerminalReason::kLeaseExpired;
  }
  if (transport_core_.started() && !transport_core_.terminal()) {
    transport_core_.Stop(reason);
    return;
  }
  if (closed_.exchange(true)) return;
  const std::string terminal_detail =
      BuildTerminalDetail(reason, pending_terminal_reason_.c_str());
  SetAudioEnabled(false);
  ReleaseInput();
  for (const auto channel : {common::DataChannelKind::kControl,
                             common::DataChannelKind::kKeyboard,
                             common::DataChannelKind::kPointer}) {
    CloseDataChannel(channel);
  }
  CloseTransport();
  if (emit_terminal) {
    Json::Value extra(Json::objectValue);
    extra["subReason"] = TerminalReasonName(reason);
    extra["wireReason"] = pending_terminal_reason_;
    extra["source"] = pending_terminal_source_;
    extra["peerState"] = pre_terminal_snapshot_
                             ? pre_terminal_snapshot_->peer_state
                             : last_reported_peer_state_;
    extra["iceState"] = pre_terminal_snapshot_
                            ? pre_terminal_snapshot_->ice_connection_state
                            : last_ice_connection_state_;
    extra["iceGatheringState"] =
        pre_terminal_snapshot_ ? pre_terminal_snapshot_->ice_gathering_state
                               : last_ice_gathering_state_;
    EmitDiag("session_terminal", terminal_detail, extra);
    emit_(TerminalEnvelope(authority_, pending_terminal_reason_.c_str(),
                           terminal_detail));
  }
  std::fill(authority_.capability.begin(), authority_.capability.end(), '\0');
}

bool PeerSession::EmitLocalIceCandidate(
    const common::IceCandidate& candidate) {
  if (closed_) {
    last_failure_source_ = "webrtc.emit_local_ice";
    last_failure_detail_ = "session_closed";
    return false;
  }
  Json::Value message = BaseEnvelope(kIceType, authority_);
  message["candidate"] = candidate.candidate;
  message["mid"] = candidate.media_id;
  emit_(message);
  return true;
}

bool PeerSession::ApplyQuality(const common::QualitySelection& selection) {
  if (source_ && selection.frame_rate > 0) {
    source_->SetTargetFps(static_cast<int>(selection.frame_rate));
  }
  SyncVideoSenderMaxFramerate();
  // Quality selection is a per-transport decision.  The Media Foundation
  // encoder is asynchronous and its legacy diagnostics are process-wide, so
  // comparing them here made the second viewer race the first viewer's
  // encoder and terminate itself with kAdapterFailure.  TransportSessionCore
  // has already validated the selection against this viewer's policy; the
  // encoder applies it best-effort through SetRates and reports its own
  // progress asynchronously.  A transient diagnostics mismatch must never
  // tear down an otherwise healthy peer.
  const MfH264QualityDecision decision = EvaluateMfH264QualityDecision(
      GetMfH264RuntimeDiagnosticsForSession(authority_.session_id),
      selection, GetMfH264ActiveEncoderCount(), closed_);
  if (!decision.accepted && (closed_ || !decision.deferred)) {
    last_failure_source_ = "mf_h264.quality_decision";
    last_failure_detail_ = closed_ ? "closed" : "quality_rejected";
    Json::Value extra(Json::objectValue);
    extra["source"] = last_failure_source_;
    extra["preset"] = selection.preset_id;
    EmitDiag("adapter_failure", last_failure_detail_, extra);
  }
  return decision.accepted;
}

void PeerSession::ReleaseControlAuthority(
    const common::RouteAuthorityIdentity& identity,
    std::uint64_t input_epoch) noexcept {
  if (identity.request_id == authority_.request_id &&
      identity.session_id == authority_.session_id &&
      input_epoch == static_cast<std::uint64_t>(authority_.input_epoch)) {
    clipboard_sync_input_epoch_.reset();
    ReleaseInput();
  }
}

void PeerSession::CloseDataChannel(
    common::DataChannelKind channel_kind) noexcept {
  CapturePreTerminalSnapshotIfNeeded();
  const std::string label = ChannelLabel(channel_kind);
  const auto channel = channels_.find(label);
  if (channel == channels_.end()) return;
  const auto observer = channel_observers_.find(label);
  if (observer != channel_observers_.end()) {
    channel->second->UnregisterObserver();
    channel_observers_.erase(observer);
  }
  channel->second->Close();
  channels_.erase(channel);
}

void PeerSession::CloseTransport() noexcept {
  CapturePreTerminalSnapshotIfNeeded();
  closed_ = true;
  SetAudioEnabled(false);
  ++media_stats_generation_;
  media_stats_in_flight_ = false;
  media_stats_requested_at_ms_ = 0;
  stall_recovery_episode_progress_ms_ = -1;
  stall_hw_fallback_attempted_for_episode_ = false;
  if (source_) {
    const std::string capture_diag = source_->diagnostics_summary();
    if (!capture_diag.empty()) {
      last_capture_diag_ = capture_diag;
    }
  }
  // Detach the source before closing the peer. On older Windows hardware
  // encoders this prevents queued full-resolution frames from overlapping a
  // rapid replacement session and exceeding the worker's bounded memory job.
  if (peer_) {
    for (const auto& sender : peer_->GetSenders()) {
      if (sender->track() &&
          (sender->track()->kind() ==
               webrtc::MediaStreamTrackInterface::kVideoKind ||
           sender->track()->kind() ==
               webrtc::MediaStreamTrackInterface::kAudioKind)) {
        sender->SetTrack(nullptr);
      }
    }
  }
  track_ = nullptr;
  audio_track_ = nullptr;
  source_.reset();
  pending_external_display_id_.reset();
  if (peer_) peer_->Close();
  peer_ = nullptr;
  answer_observer_ = nullptr;
  setting_remote_description_ = false;
}

void PeerSession::PublishDiagnostics(
    const common::TransportDiagnostics& diagnostics) noexcept {
  transport_diagnostics_ = diagnostics;
}

void PeerSession::EmitDiag(std::string_view event,
                           std::string_view detail,
                           const Json::Value& extra) const {
  if (!emit_) return;
  emit_(WorkerDiagEnvelope(authority_, event, detail, extra));
}

std::string PeerSession::BuildChannelStatesSummary() const {
  if (channels_.empty()) return "none";
  std::string summary;
  for (const auto& [label, channel] : channels_) {
    if (!summary.empty()) summary.push_back(',');
    summary += label;
    summary.push_back('=');
    summary += channel ? DataChannelStateName(channel->state()) : "null";
  }
  return summary;
}

void PeerSession::CapturePreTerminalSnapshotIfNeeded() {
  if (pre_terminal_snapshot_.has_value()) return;
  if (source_) {
    const std::string capture_diag = source_->diagnostics_summary();
    if (!capture_diag.empty()) {
      last_capture_diag_ = capture_diag;
    }
  }
  std::string enc_summary = "none";
  if (const auto enc =
          GetMfH264RuntimeDiagnosticsForSession(authority_.session_id)) {
    enc_summary = std::string(enc->hardware ? "hw" : "sw") + ":" + enc->preset +
                  (enc->d3d11_zero_copy_active ? ":d3d11" : ":cpu");
  }
  pre_terminal_snapshot_ = PreTerminalSnapshot{
      last_reported_peer_state_,
      last_ice_connection_state_,
      last_ice_gathering_state_,
      BuildChannelStatesSummary(),
      last_capture_diag_.empty() ? std::string("none") : last_capture_diag_,
      std::move(enc_summary),
  };
}

std::string PeerSession::ResolveTerminalSource(
    common::TransportTerminalReason reason) const {
  if (!pending_terminal_source_.empty()) {
    return pending_terminal_source_;
  }
  switch (reason) {
    case common::TransportTerminalReason::kMediaStalled:
      return "transport.media_stall";
    case common::TransportTerminalReason::kIdleTimeout:
      return "transport.idle_timeout";
    case common::TransportTerminalReason::kRouteExpired:
      return "transport.authority_expired";
    case common::TransportTerminalReason::kLeaseExpired:
      return "transport.lease_expired";
    case common::TransportTerminalReason::kStopped:
      return "controller.stop";
    case common::TransportTerminalReason::kCandidateOverflow:
      return "transport.candidate_overflow";
    case common::TransportTerminalReason::kChannelFailed:
      return "webrtc.data_channel";
    case common::TransportTerminalReason::kPeerFailed:
      if (last_failure_source_ == "webrtc.peer_connection_state" ||
          last_failure_source_ == "webrtc.ice_connection" ||
          last_failure_source_ == "webrtc.set_remote_description" ||
          last_failure_source_ == "webrtc.set_local_description") {
        return last_failure_source_;
      }
      return "webrtc.peer_connection";
    case common::TransportTerminalReason::kProtocolViolation:
      if (last_failure_source_.rfind("protocol.", 0) == 0 ||
          last_failure_source_.rfind("webrtc.", 0) == 0) {
        return last_failure_source_;
      }
      return "transport.protocol_violation";
    case common::TransportTerminalReason::kAdapterFailure:
      if (!last_failure_source_.empty() &&
          last_failure_source_ != "webrtc.peer_connection_state" &&
          last_failure_source_ != "webrtc.ice_connection") {
        return last_failure_source_;
      }
      return "transport.adapter";
    case common::TransportTerminalReason::kNone:
      return !last_failure_source_.empty() ? last_failure_source_
                                           : std::string("transport.core");
  }
  return "transport.core";
}

std::string PeerSession::BuildTerminalDetail(
    common::TransportTerminalReason reason,
    const char* wire_reason) const {
  const auto& diag = transport_diagnostics_.value_or(transport_core_.diagnostics());
  const std::string sub_reason = TerminalReasonName(reason);
  const std::string source = ResolveTerminalSource(reason);
  const char* path = diag.path == common::TransportPath::kDirect
                         ? "direct"
                         : (diag.path == common::TransportPath::kRelay
                                ? "relayed"
                                : "unknown");
  const auto now = NowTransportTime();
  const int64_t stall_ms =
      diag.last_media_progress_monotonic_ms > 0 &&
              now.monotonic_ms > diag.last_media_progress_monotonic_ms
          ? (now.monotonic_ms - diag.last_media_progress_monotonic_ms)
          : 0;
  std::string enc_summary = "none";
  if (pre_terminal_snapshot_) {
    enc_summary = pre_terminal_snapshot_->encoder_summary;
  } else if (const auto enc =
                 GetMfH264RuntimeDiagnosticsForSession(authority_.session_id)) {
    enc_summary = std::string(enc->hardware ? "hw" : "sw") + ":" + enc->preset +
                  (enc->d3d11_zero_copy_active ? ":d3d11" : ":cpu");
  }
  const std::string cap_summary =
      pre_terminal_snapshot_
          ? pre_terminal_snapshot_->capture_diag
          : (last_capture_diag_.empty() ? std::string("none")
                                        : last_capture_diag_);
  const std::string peer_state = pre_terminal_snapshot_
                                     ? pre_terminal_snapshot_->peer_state
                                     : last_reported_peer_state_;
  const std::string ice_state = pre_terminal_snapshot_
                                    ? pre_terminal_snapshot_->ice_connection_state
                                    : last_ice_connection_state_;
  const std::string ice_gather =
      pre_terminal_snapshot_ ? pre_terminal_snapshot_->ice_gathering_state
                             : last_ice_gathering_state_;
  const std::string channels_summary =
      pre_terminal_snapshot_ ? pre_terminal_snapshot_->channels_summary
                             : BuildChannelStatesSummary();
  std::string out =
      "subReason=" + sub_reason +
      ";wire=" + (wire_reason ? wire_reason : "peer_failed") +
      ";src=" + source +
      ";peer=" + peer_state +
      ";ice=" + ice_state +
      ";iceGather=" + ice_gather +
      ";path=" + path +
      ";ch=" + channels_summary +
      ";frames=" + std::to_string(diag.last_observed_source_frames) +
      ";bytes=" + std::to_string(diag.last_outbound_video_bytes) +
      ";stallMs=" + std::to_string(stall_ms) +
      ";enc=" + enc_summary +
      ";cap=" + cap_summary;
  if (reason == common::TransportTerminalReason::kMediaStalled) {
    out += ";err=stallMs:" + std::to_string(stall_ms);
  } else if (!last_failure_detail_.empty()) {
    out += ";err=" + last_failure_detail_;
  }
  return SanitizeDiagText(out, kMaxErrorDetailBytes);
}

void PeerSession::OnTerminal(
    common::TransportTerminalReason reason) noexcept {
  ReconcilePendingSoftwareFallbackDiag(/*terminating=*/true);
  const char* wire_reason = pending_terminal_reason_.empty()
                                ? "peer_failed"
                                : pending_terminal_reason_.c_str();
  if (pending_terminal_reason_.empty()) {
    switch (reason) {
      case common::TransportTerminalReason::kStopped:
        wire_reason = "stopped_by_controller";
        break;
      case common::TransportTerminalReason::kRouteExpired:
        wire_reason = "authority_expired";
        break;
      case common::TransportTerminalReason::kLeaseExpired:
        wire_reason = "lease_expired";
        break;
      case common::TransportTerminalReason::kIdleTimeout:
        wire_reason = "idle_timeout";
        break;
      case common::TransportTerminalReason::kProtocolViolation:
      case common::TransportTerminalReason::kCandidateOverflow:
        wire_reason = "protocol_error";
        break;
      case common::TransportTerminalReason::kNone:
      case common::TransportTerminalReason::kMediaStalled:
      case common::TransportTerminalReason::kPeerFailed:
      case common::TransportTerminalReason::kChannelFailed:
      case common::TransportTerminalReason::kAdapterFailure:
        // Keep wire reason=peer_failed on media stall so existing/older Web
        // clients retain auto-reconnect via RECONNECTABLE_FAILURES while
        // detail.subReason=media_stalled distinguishes stall from true
        // hardware/display unavailability (media_unavailable).
        wire_reason = "peer_failed";
        break;
    }
  }
  if (emit_transport_terminal_) {
    const std::string detail = BuildTerminalDetail(reason, wire_reason);
    const std::string source = ResolveTerminalSource(reason);
    Json::Value extra(Json::objectValue);
    extra["subReason"] = TerminalReasonName(reason);
    extra["wireReason"] = wire_reason;
    extra["source"] = source;
    extra["peerState"] = pre_terminal_snapshot_
                             ? pre_terminal_snapshot_->peer_state
                             : last_reported_peer_state_;
    extra["iceState"] = pre_terminal_snapshot_
                            ? pre_terminal_snapshot_->ice_connection_state
                            : last_ice_connection_state_;
    extra["iceGatheringState"] =
        pre_terminal_snapshot_ ? pre_terminal_snapshot_->ice_gathering_state
                               : last_ice_gathering_state_;
    EmitDiag("session_terminal", detail, extra);
    emit_(TerminalEnvelope(authority_, wire_reason, detail));
  }
  std::fill(authority_.capability.begin(), authority_.capability.end(), '\0');
}

bool PeerSession::IsRelayed() const noexcept {
  return transport_core_.path() == common::TransportPath::kRelay;
}

bool PeerSession::controlling() const {
  return !closed_ && authority_.mode == kControlMode &&
         authority_.input_epoch > 0;
}

bool PeerSession::ReleaseInputForPlatformTransition() {
  return ReleaseInput();
}

bool PeerSession::protected_content_masked() const {
  return source_ && source_->protected_content_masked();
}

bool PeerSession::RefreshDisplays(std::vector<DisplayInfo> displays) {
  if (closed_) return false;
  // A transient `displays.empty()` is the same observation the WorkerRuntime
  // already debounces through AdvanceEmptyTopologyConsecutive(); treating it
  // as a hard fail here would short-circuit that grace window and surface a
  // premature `media_unavailable` to the caller.
  if (displays.empty()) return true;
  if (source_ && SameTopology(displays_, displays)) return true;
  const std::string previous_id =
      source_ ? std::string(source_->display_id())
              : (pending_external_display_id_.has_value()
                     ? *pending_external_display_id_
                     : displays_[selected_display_].id);
  std::vector<DisplaySelectionCandidate> candidates;
  candidates.reserve(displays.size());
  for (const auto& display : displays) {
    candidates.push_back({display.id, display.primary, display.available,
                          display.imcodes_virtual});
  }
  if (DisplaySelectionRequiresExplicitChoice(candidates, previous_id)) {
    if (selection_required_ && SameTopology(displays_, displays)) {
      return true;
    }
    // Never silently retarget pointer/keyboard input when the selected monitor
    // disappears. Keep the old track only as a bounded visual handoff until
    // the controller explicitly chooses one of the new opaque display ids.
    ReleaseInput();
    layout_acknowledged_ = false;
    displays_ = std::move(displays);
    selected_display_ = 0;
    selection_required_ = true;
    ++layout_revision_;
    if (!RefreshCommonTopology()) return false;
    last_sequence_by_channel_.clear();
    SendTopology();
    SendQuality();
    SendStatus("switching_display", false);
    return true;
  }
  const size_t selected_index =
      SelectDisplayAfterTopologyChange(candidates, previous_id);
  if (selected_index >= displays.size()) return false;
  auto selected = displays.begin() + selected_index;

  ReleaseInput();
  layout_acknowledged_ = false;
  const bool replace_source =
      !source_ || source_->source_identity() != DisplaySourceKey(*selected);
  if (replace_source) {
    webrtc::scoped_refptr<webrtc::RtpSenderInterface> video_sender;
    for (const auto& sender : peer_->GetSenders()) {
      if (sender->track() && sender->track()->kind() ==
                                 webrtc::MediaStreamTrackInterface::kVideoKind) {
        video_sender = sender;
        break;
      }
    }
    // A topology transition is allowed to be noisy: indirect-display drivers
    // commonly publish the new output before DXGI duplication can open it.
    // Keep the proven live track attached until the replacement is ready.
    // Dropping it first turns a transient display change into a terminal
    // media_unavailable for the whole remote-control session.
    if (!video_sender) return true;
    bool released_stale_external = false;
    const auto remember_released_target = [&]() {
      if (released_stale_external || !source_) {
        pending_external_display_id_ = selected->id;
        selected_display_ = selected_index;
        displays_ = std::move(displays);
        selection_required_ = true;
      }
      return true;
    };
    const std::string expected_key = DisplaySourceKey(*selected);
    bool identity_mismatch = false;
    const auto acquire_matching =
        [&]() -> std::unique_ptr<common::NativeVideoSourceLease> {
      auto candidate = capture_adapter_->Acquire(ToCommonDisplayTopology(
          *selected, CommonIdentity().daemon_generation));
      if (candidate && candidate->source_identity() != expected_key) {
        identity_mismatch = true;
        return nullptr;
      }
      return candidate;
    };
    auto next_source = acquire_matching();
    if (!next_source && !identity_mismatch && source_ &&
        selected->external_source && source_->display_id() == selected->id) {
      // At the 4-source capture cap, Acquire-before-Release rejects a new
      // PID/geometry key for this same external display. Release the stale
      // source first to free its slot, then retry once.
      pending_external_display_id_ = selected->id;
      source_.reset();
      released_stale_external = true;
      next_source = acquire_matching();
    }
    if (!next_source) return remember_released_target();
    if (!next_source->Start()) return remember_released_target();
    webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface>
        next_native_source(next_source->source());
    if (!next_native_source) return remember_released_target();
    auto next_track = factory_->CreateVideoTrack(next_native_source,
                                                 "imcodes-remote-desktop");
    if (!next_track) return remember_released_target();
    const bool replaced = video_sender->SetTrack(next_track.get()) &&
                          video_sender->GenerateKeyFrame({}).ok();
    if (!replaced) {
      return remember_released_target();
    }
    auto previous_source = std::move(source_);
    source_ = std::move(next_source);
    track_ = std::move(next_track);
    previous_source.reset();
    // Re-emit the cached first frame if capture produced it before SetTrack.
    source_->RequestImmediateFrame();
    ResetMediaProgressWatchdog();
  }
  selected_display_ = static_cast<size_t>(selected - displays.begin());
  pending_external_display_id_.reset();
  selection_required_ = false;
  displays_ = std::move(displays);
  ++layout_revision_;
  if (!RefreshCommonTopology()) return false;
  last_sequence_by_channel_.clear();
  SendTopology();
  SendQuality();
  SendStatus("switching_display", false);
  return true;
}

void PeerSession::OnDataChannel(
    webrtc::scoped_refptr<webrtc::DataChannelInterface> channel) {
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, channel = std::move(channel)]() mutable {
      if (auto session = weak.lock())
        session->OnDataChannel(std::move(channel));
    });
    return;
  }
  if (closed_ || !channel) return;
  const std::string label = channel->label();
  bool valid = false;
  if (label == kControlChannel)
    valid = channel->ordered() && !channel->maxRetransmitsOpt();
  else if (label == kKeyboardChannel)
    valid = channel->ordered() && !channel->maxRetransmitsOpt();
  else if (label == kPointerChannel)
    valid = !channel->ordered() && channel->maxRetransmitsOpt() == 0;
  if (!valid || channels_.contains(label)) {
    channel->Close();
    return;
  }
  auto observer = std::make_unique<PeerDataObserver>(weak_from_this(), label);
  channel->RegisterObserver(observer.get());
  channels_[label] = channel;
  channel_observers_[label] = std::move(observer);
  HandleChannelState(label);
}

void PeerSession::OnIceConnectionChange(
    webrtc::PeerConnectionInterface::IceConnectionState state) {
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, state] {
      if (auto session = weak.lock()) session->HandleIceConnectionChange(state);
    });
    return;
  }
  HandleIceConnectionChange(state);
}

void PeerSession::OnStandardizedIceConnectionChange(
    webrtc::PeerConnectionInterface::IceConnectionState state) {
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, state] {
      if (auto session = weak.lock()) session->HandleIceConnectionChange(state);
    });
    return;
  }
  HandleIceConnectionChange(state);
}

void PeerSession::HandleIceConnectionChange(
    webrtc::PeerConnectionInterface::IceConnectionState state) {
  if (closed_) return;
  const std::string next = IceConnectionStateName(state);
  const bool changed = (next != last_ice_connection_state_);
  last_ice_connection_state_ = next;
  if (state == webrtc::PeerConnectionInterface::IceConnectionState::
                   kIceConnectionFailed ||
      state == webrtc::PeerConnectionInterface::IceConnectionState::
                   kIceConnectionDisconnected ||
      state == webrtc::PeerConnectionInterface::IceConnectionState::
                   kIceConnectionClosed) {
    last_failure_source_ = "webrtc.ice_connection";
    last_failure_detail_ = next;
  } else if (state == webrtc::PeerConnectionInterface::IceConnectionState::
                          kIceConnectionConnected ||
             state == webrtc::PeerConnectionInterface::IceConnectionState::
                          kIceConnectionCompleted) {
    if (last_failure_source_ == "webrtc.ice_connection") {
      last_failure_source_.clear();
      last_failure_detail_.clear();
    }
  }
  if (!changed) return;
  Json::Value extra(Json::objectValue);
  extra["iceState"] = next;
  extra["path"] = IsRelayed() ? "relayed" : "direct";
  EmitDiag("ice_connection_state", next, extra);
}

void PeerSession::OnIceGatheringChange(
    webrtc::PeerConnectionInterface::IceGatheringState state) {
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, state] {
      if (auto session = weak.lock()) session->OnIceGatheringChange(state);
    });
    return;
  }
  if (closed_) return;
  last_ice_gathering_state_ = IceGatheringStateName(state);
  Json::Value extra(Json::objectValue);
  extra["iceGatheringState"] = last_ice_gathering_state_;
  extra["state"] = last_ice_gathering_state_;
  EmitDiag("ice_gathering_state", last_ice_gathering_state_, extra);
}

void PeerSession::OnIceCandidate(const webrtc::IceCandidate* candidate) {
  if (closed_ || !candidate) return;
  std::string value;
  if (!candidate->ToString(&value) || value.size() > 16 * 1024) return;
  std::string mid = candidate->sdp_mid();
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask(
        [weak, mid = std::move(mid), value = std::move(value)]() mutable {
          if (auto session = weak.lock())
            session->EmitIceCandidate(std::move(mid), std::move(value));
        });
    return;
  }
  EmitIceCandidate(std::move(mid), std::move(value));
}

void PeerSession::EmitIceCandidate(std::string mid, std::string candidate) {
  if (closed_) return;
  transport_core_.OnLocalIceCandidate(
      CallbackStamp(), common::IceCandidate{std::move(mid),
                                             std::move(candidate)});
}

void PeerSession::OnConnectionChange(
    webrtc::PeerConnectionInterface::PeerConnectionState state) {
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, state] {
      if (auto session = weak.lock()) session->OnConnectionChange(state);
    });
    return;
  }
  last_reported_peer_state_ = PeerConnectionStateName(state);
  if (state == webrtc::PeerConnectionInterface::PeerConnectionState::kFailed ||
      state == webrtc::PeerConnectionInterface::PeerConnectionState::kClosed ||
      state == webrtc::PeerConnectionInterface::PeerConnectionState::kDisconnected) {
    last_failure_source_ = "webrtc.peer_connection_state";
    last_failure_detail_ = last_reported_peer_state_;
  } else if (state ==
             webrtc::PeerConnectionInterface::PeerConnectionState::kConnected) {
    if (last_failure_source_ == "webrtc.peer_connection_state" ||
        last_failure_source_ == "webrtc.ice_connection") {
      last_failure_source_.clear();
      last_failure_detail_.clear();
    }
  }
  Json::Value extra(Json::objectValue);
  extra["state"] = last_reported_peer_state_;
  extra["path"] = IsRelayed() ? "relayed" : "direct";
  extra["channels"] = BuildChannelStatesSummary();
  EmitDiag("peer_connection_state", last_reported_peer_state_, extra);
  if (!transport_core_.OnPeerConnectionState(
          CallbackStamp(), CommonPeerConnectionState(state),
          NowTransportTime())) {
    return;
  }
  if (state == webrtc::PeerConnectionInterface::PeerConnectionState::kConnected) {
    // Start the bounded wait for the input channels here: a viewer that never
    // opens all three must still end up with a picture.
    if (video_gate_deadline_ms_ == 0) {
      video_gate_deadline_ms_ =
          std::chrono::duration_cast<std::chrono::milliseconds>(
              std::chrono::steady_clock::now().time_since_epoch())
              .count() + kVideoGateTimeoutMs;
    }
    ActivateVideoIfReady();
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
  } else if (state ==
                 webrtc::PeerConnectionInterface::PeerConnectionState::kNew ||
             state == webrtc::PeerConnectionInterface::PeerConnectionState::kConnecting ||
             state == webrtc::PeerConnectionInterface::PeerConnectionState::kDisconnected ||
             state == webrtc::PeerConnectionInterface::PeerConnectionState::kFailed) {
    SendStatus("connecting", false);
  }
}

void PeerSession::OnIceSelectedCandidatePairChanged(
    const webrtc::CandidatePairChangeEvent& event) {
  const bool relayed =
      event.selected_candidate_pair.local_candidate().is_relay() ||
      event.selected_candidate_pair.remote_candidate().is_relay();
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, relayed] {
      if (auto session = weak.lock()) {
        Json::Value extra(Json::objectValue);
        extra["path"] = relayed ? "relayed" : "direct";
        session->EmitDiag("candidate_pair_changed",
                          relayed ? "relayed" : "direct", extra);
        if (!session->transport_core_.OnTransportPath(
                session->CallbackStamp(),
                relayed ? common::TransportPath::kRelay
                        : common::TransportPath::kDirect)) {
          return;
        }
        session->ApplyTransportBitratePolicy(!relayed);
        session->SyncEncoderQualityPreference();
        session->SyncCaptureFrameRate();
        session->ActivateVideoIfReady();
        session->SendStatus(relayed ? "relayed" : "direct",
                            session->InputReady());
      }
    });
    return;
  }
  Json::Value extra(Json::objectValue);
  extra["path"] = relayed ? "relayed" : "direct";
  EmitDiag("candidate_pair_changed", relayed ? "relayed" : "direct", extra);
  if (!transport_core_.OnTransportPath(
          CallbackStamp(), relayed ? common::TransportPath::kRelay
                                   : common::TransportPath::kDirect)) {
    return;
  }
  ApplyTransportBitratePolicy(!relayed);
  SyncEncoderQualityPreference();
  SyncCaptureFrameRate();
  ActivateVideoIfReady();
  SendStatus(relayed ? "relayed" : "direct", InputReady());
}

void PeerSession::HandleChannelState(const std::string& label) {
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, label] {
      if (auto session = weak.lock()) session->HandleChannelState(label);
    });
    return;
  }
  const auto found = channels_.find(label);
  if (found == channels_.end()) return;
  const auto state = found->second->state();
  Json::Value extra(Json::objectValue);
  extra["channel"] = label;
  extra["state"] = DataChannelStateName(state);
  EmitDiag("data_channel_state", label + ":" + DataChannelStateName(state),
           extra);
  if (state == webrtc::DataChannelInterface::kClosing ||
      state == webrtc::DataChannelInterface::kClosed) {
    if (label == kControlChannel) {
      control_channel_announced_ = false;
    }
    last_failure_source_ = "webrtc.data_channel";
    last_failure_detail_ = label + ":" + DataChannelStateName(state);
  } else if (state == webrtc::DataChannelInterface::kOpen &&
             last_failure_source_ == "webrtc.data_channel") {
    last_failure_source_.clear();
    last_failure_detail_.clear();
  }
  if (!transport_core_.OnDataChannelState(
          CallbackStamp(), CommonChannelKind(label),
          CommonDataChannelState(state))) {
    return;
  }
  if (found->second->state() == webrtc::DataChannelInterface::kOpen &&
      label == kControlChannel) {
    if (!control_channel_announced_) {
      control_channel_announced_ = true;
      SendTopology();
      SendQuality();
      if (video_activated_) {
        RequestImmediateVideoKeyframe();
      }
    }
  }
  if (found->second->state() == webrtc::DataChannelInterface::kOpen &&
      ChannelsReady()) {
    // The channels are up, so the pipe is free for the picture now.
    ActivateVideoIfReady();
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
  }
}

void PeerSession::HandleData(const std::string& label,
                             const webrtc::DataBuffer& buffer) {
  if (closed_ || buffer.binary || buffer.size() == 0 ||
      buffer.size() > kMaxDataMessageBytes) {
    return;
  }
  const std::string text(reinterpret_cast<const char*>(buffer.data.data()),
                         buffer.data.size());
  if (signaling_thread_ && !signaling_thread_->IsCurrent()) {
    std::weak_ptr<PeerSession> weak = weak_from_this();
    signaling_thread_->PostTask([weak, label, text] {
      if (auto session = weak.lock())
        session->HandleDataOnSignaling(label, text);
    });
    return;
  }
  HandleDataOnSignaling(label, text);
}

void PeerSession::HandleDataOnSignaling(const std::string& label,
                                        const std::string& text) {
  if (closed_) return;
  Json::Value root;
  if (!ParseJson(text, &root) || !root["type"].isString()) return;
  const std::string type = root["type"].asString();
  if (label == kControlChannel && type == kControlType)
    HandleControl(label, root);
  else if (label == kControlChannel && type == kPointerType)
    HandlePointer(label, root);
  else if (label == kControlChannel && type == kReleaseAllType) {
    uint64_t sequence = 0;
    if (ExactKeys(root, {"type", "protocolVersion", "sessionId", "sequence",
                          "layoutRevision", "inputEpoch"}) &&
        ValidateInputBase(root, label, true, &sequence)) {
      if (ReleaseInput()) {
        last_sequence_by_channel_[label] = sequence;
        TouchActivity();
        SendInputAck(sequence);
      }
    }
  } else if (label == kKeyboardChannel && type == kKeyboardType)
    HandleKeyboard(label, root);
  else if (label == kPointerChannel && type == kPointerType)
    HandlePointer(label, root);
}

bool PeerSession::Matches(const Authority& other) const {
  return other.request_id == authority_.request_id &&
         other.session_id == authority_.session_id &&
         other.capability == authority_.capability;
}

bool PeerSession::ValidateInputBase(const Json::Value& root,
                                    const std::string& channel,
                                    bool require_control,
                                    uint64_t* sequence,
                                    bool require_layout_match) {
  if (!root["protocolVersion"].isInt() ||
      root["protocolVersion"].asInt() != kProtocolVersion ||
      !root["sessionId"].isString() ||
      root["sessionId"].asString() != authority_.session_id ||
      !root["sequence"].isUInt64() ||
      !root["layoutRevision"].isInt() ||
      root["layoutRevision"].asInt() < 0 ||
      (require_layout_match &&
       root["layoutRevision"].asInt() != layout_revision_) ||
      !root["inputEpoch"].isInt() || root["inputEpoch"].asInt() < 0 ||
      root["inputEpoch"].asInt() != authority_.input_epoch ||
      (require_control && !InputReady())) {
    return false;
  }
  *sequence = root["sequence"].asUInt64();
  const auto previous = last_sequence_by_channel_.find(channel);
  return InputSequenceIsFresh(previous != last_sequence_by_channel_.end(),
                              previous == last_sequence_by_channel_.end()
                                  ? 0
                                  : previous->second,
                              *sequence);
}

bool PeerSession::ConsumeRate(const std::string& bucket, int maximum,
                              std::chrono::seconds window) {
  const auto now = std::chrono::steady_clock::now();
  RateWindow& rate = rate_windows_[bucket];
  if (rate.start.time_since_epoch().count() == 0 || now - rate.start >= window) {
    rate.start = now;
    rate.count = 0;
  }
  return ++rate.count <= maximum;
}

void PeerSession::HandleControl(const std::string& channel,
                                const Json::Value& root) {
  if (!ExactKeys(root, {"type", "protocolVersion", "sessionId", "sequence",
                        "layoutRevision", "inputEpoch", "kind"},
                 {"displayId", "width", "height", "dpiScalePercent",
                  "requestId",
                  "frameWidth", "frameHeight", "acknowledgedSequence",
                  "maxHeight", "maxFps", "maxBitrateBps", "priority",
                  "pasteId", "chunkIndex", "chunkCount", "text",
                  "enabled"}) ||
      !root["kind"].isString()) {
    return;
  }
  const std::string kind = root["kind"].asString();
  if (kind != kSetClipboardSyncKind && kind != kSetAudioKind &&
      root.isMember("enabled")) {
    return;
  }
  if (kind != kPasteTextKind && (root.isMember("pasteId") ||
                                root.isMember("chunkIndex") ||
                                root.isMember("chunkCount") ||
                                root.isMember("text"))) {
    return;
  }
  if (kind == "set_quality_preference") {
    // Per viewer and needs no control authority: it shapes only this
    // viewer's own stream. Same wire shape as shared/remote-desktop.ts.
    if (!root["maxHeight"].isUInt() || !root["maxFps"].isUInt() ||
        !root["maxBitrateBps"].isUInt() || !root["priority"].isString() ||
        root.isMember("displayId") || root.isMember("width") ||
        root.isMember("height") || root.isMember("dpiScalePercent") ||
        root.isMember("requestId") || root.isMember("frameWidth") ||
        root.isMember("frameHeight") ||
        root.isMember("acknowledgedSequence")) {
      return;
    }
    const unsigned height = root["maxHeight"].asUInt();
    const unsigned fps = root["maxFps"].asUInt();
    const unsigned bitrate = root["maxBitrateBps"].asUInt();
    const std::string priority = root["priority"].asString();
    if (!(height == 0 || height == 720 || height == 1080 || height == 1440 ||
          height == 2160) ||
        !(fps == 0 || fps == 15 || fps == 30 || fps == 60 || fps == 120 ||
          fps == 240) ||
        !(bitrate == 0 || (bitrate >= kMinVideoBitrateBps &&
                           bitrate <= kMaxProtocolVideoBitrateBps)) ||
        !(priority == "framerate" || priority == "balanced" ||
          priority == "resolution")) {
      return;
    }
    if (!ConsumeRate("quality", 30, std::chrono::minutes(1))) return;
    QualityPreference preference;
    preference.max_height = static_cast<int>(height);
    preference.max_fps = static_cast<int>(fps);
    preference.max_bitrate_bps = bitrate;
    preference.priority = priority == "framerate"
                              ? QualityPriority::kFramerate
                              : priority == "resolution"
                                    ? QualityPriority::kResolution
                                    : QualityPriority::kBalanced;
    // Push the viewer preference to the encoder before TransportSessionCore
    // validates and invokes ApplyQuality(). If validation fails and
    // TransportSessionCore rolls back viewer_preference_, restore the previous
    // preference on the encoder immediately.
    SetMfH264QualityPreferenceForSession(
        authority_.session_id, EffectiveEncoderQualityPreference(preference));
    if (!transport_core_.SetQualityPreference(preference)) {
      SyncEncoderQualityPreference();
      (void)SendControlRejected("set_quality_preference", kRejectQualityUnavailable);
      return;
    }
    const bool direct =
        transport_core_.path() == common::TransportPath::kDirect;
    SyncCaptureFrameRate();
    const uint32_t ceiling = ViewerVideoBitrateCeiling(
        preference, direct, authority_.relay_bitrate_cap_bps);
    if (ceiling != viewer_bitrate_ceiling_bps_) {
      viewer_bitrate_ceiling_bps_ = ceiling;
      if (direct_bitrate_policy_.has_value()) {
        (void)ApplyTransportBitratePolicy(*direct_bitrate_policy_);
      }
    }
    SendQuality();
    return;
  }
  for (const char* quality_key :
       {"maxHeight", "maxFps", "maxBitrateBps", "priority"}) {
    if (root.isMember(quality_key)) return;
  }
  uint64_t sequence = 0;
  const bool is_unlock = kind == "unlock";
  const bool require_control = kind == "set_display_mode" ||
      kind == "set_display_scale" || kind == "copy_selection" ||
      kind == kPasteTextKind || kind == kSetClipboardSyncKind;
  // A command that needs control but arrives without it is the one refusal the
  // controller cannot see any other way: the picture keeps updating and the
  // click simply vanishes. Answer it, but only for this session's own frames.
  // Unlock does not modify desktop layout or pointer geometry, so it only
  // requires an active controller with open channels rather than FRAME_PRESENTED.
  if (((require_control && !InputReady()) ||
       (is_unlock && (!controlling() || !ChannelsReady()))) &&
      root["sessionId"].isString() &&
      root["sessionId"].asString() == authority_.session_id) {
    SendControlRejected(kind.c_str(), kRejectNotPermitted);
    return;
  }
  if (!ValidateInputBase(
          root, channel, require_control, &sequence,
          /*require_layout_match=*/kind != kSetAudioKind && !is_unlock)) {
    return;
  }
  bool acknowledge_layout = false;
  if (kind == "hello" || kind == "keepalive") {
    if (root.isMember("displayId") || root.isMember("width") ||
        root.isMember("height") || root.isMember("frameWidth") ||
        root.isMember("frameHeight") ||
        root.isMember("dpiScalePercent") || root.isMember("requestId") ||
        root.isMember("acknowledgedSequence"))
      return;
  } else if (kind == "frame_presented") {
    const common::DisplayTopology* presented =
        common_topology_ && selected_display_ < displays_.size()
            ? common_topology_->FindDisplay(displays_[selected_display_].id)
            : nullptr;
    if (selection_required_ || selected_display_ >= displays_.size() ||
        presented == nullptr ||
        !root["displayId"].isString() || !root["frameWidth"].isInt() ||
        !root["frameHeight"].isInt() || root.isMember("width") ||
        root.isMember("height") || root.isMember("dpiScalePercent") ||
        root.isMember("requestId") || root.isMember("acknowledgedSequence") ||
        root["displayId"].asString() != displays_[selected_display_].id ||
        !PresentedFrameMatchesDisplay(
            root["frameWidth"].asInt(), root["frameHeight"].asInt(),
            static_cast<int>(presented->encoded_pixels.width),
            static_cast<int>(presented->encoded_pixels.height))) {
      return;
    }
    acknowledge_layout = true;
  } else if (kind == "select_display") {
    if (!root["displayId"].isString() ||
        root.isMember("width") || root.isMember("height") ||
        root.isMember("dpiScalePercent") || root.isMember("requestId") ||
        root.isMember("frameWidth") || root.isMember("frameHeight") ||
        root.isMember("acknowledgedSequence")) {
      return;
    }
    const std::string display_id = root["displayId"].asString();
    if (!ConsumeRate("monitor", 30, std::chrono::minutes(1))) {
      SendControlRejected(kind.c_str(), kRejectRateLimited, display_id);
      return;
    }
    // The layout operations report their own specific refusal reason.
    if (!SelectDisplay(display_id)) return;
  } else if (kind == "set_display_mode") {
    if (!root["displayId"].isString() || !root["width"].isInt() ||
        !root["height"].isInt() || root.isMember("frameWidth") ||
        root.isMember("frameHeight") || root.isMember("dpiScalePercent") ||
        root.isMember("requestId") ||
        root.isMember("acknowledgedSequence")) {
      return;
    }
    const std::string display_id = root["displayId"].asString();
    if (!ConsumeRate("monitor", 30, std::chrono::minutes(1))) {
      SendControlRejected(kind.c_str(), kRejectRateLimited, display_id);
      return;
    }
    if (!SetDisplayMode(display_id, root["width"].asInt(),
                        root["height"].asInt())) {
      return;
    }
  } else if (kind == "set_display_scale") {
    if (!root["displayId"].isString() || !root["dpiScalePercent"].isInt() ||
        root.isMember("width") || root.isMember("height") ||
        root.isMember("requestId") || root.isMember("frameWidth") ||
        root.isMember("frameHeight") ||
        root.isMember("acknowledgedSequence")) {
      return;
    }
    const std::string display_id = root["displayId"].asString();
    if (!ConsumeRate("monitor", 30, std::chrono::minutes(1))) {
      SendControlRejected(kind.c_str(), kRejectRateLimited, display_id);
      return;
    }
    if (!SetDisplayScale(display_id, root["dpiScalePercent"].asInt())) return;
  } else if (kind == "unlock") {
    if (root.isMember("displayId") || root.isMember("width") ||
        root.isMember("height") || root.isMember("dpiScalePercent") ||
        root.isMember("requestId") || root.isMember("frameWidth") ||
        root.isMember("frameHeight") ||
        root.isMember("acknowledgedSequence")) {
      return;
    }
    // Bounded like every other privileged action, and answered either way: a
    // silent unlock button is exactly the "nothing happened" this session
    // already suffered from once.
    if (!ConsumeRate("unlock", 10, std::chrono::minutes(1))) {
      SendControlRejected(kind.c_str(), kRejectRateLimited);
      return;
    }
    if (!request_unlock_ || !request_unlock_()) {
      SendControlRejected(kind.c_str(), kRejectUnlockUnavailable);
      return;
    }
  } else if (kind == "copy_selection") {
    if (!root["requestId"].isString() ||
        !IsSafeId(root["requestId"].asString()) ||
        root.isMember("displayId") || root.isMember("width") ||
        root.isMember("height") || root.isMember("dpiScalePercent") ||
        root.isMember("frameWidth") || root.isMember("frameHeight") ||
        root.isMember("acknowledgedSequence") ||
        !ConsumeRate("clipboard", 30, std::chrono::minutes(1)) ||
        !CopySelection(root["requestId"].asString())) {
      return;
    }
  } else if (kind == kPasteTextKind) {
    if (!root["pasteId"].isString() || !IsSafeId(root["pasteId"].asString()) ||
        !root["chunkIndex"].isUInt64() || !root["chunkCount"].isUInt64() ||
        !root["text"].isString() || root["text"].asString().empty() ||
        root["text"].asString().size() > kMaxPasteTextChunkBytes ||
        root["chunkCount"].asUInt64() == 0 ||
        root["chunkCount"].asUInt64() > kMaxPasteTextChunks ||
        root["chunkIndex"].asUInt64() >= root["chunkCount"].asUInt64() ||
        root.isMember("displayId") || root.isMember("width") ||
        root.isMember("height") || root.isMember("dpiScalePercent") ||
        root.isMember("requestId") || root.isMember("frameWidth") ||
        root.isMember("frameHeight") || root.isMember("acknowledgedSequence")) {
      return;
    }
    std::string pasted;
    const auto assembled = clipboard_paste_assembler_.Append(
        root["pasteId"].asString(), root["chunkIndex"].asUInt64(),
        root["chunkCount"].asUInt64(), root["text"].asString(),
        std::chrono::steady_clock::now(), &pasted);
    if (assembled == common::ClipboardPasteAssembler::Result::kRejected) {
      SendControlRejected(kPasteTextKind, kRejectPasteUnavailable);
      return;
    }
    if (assembled == common::ClipboardPasteAssembler::Result::kComplete) {
      if (IsSelectedDisplayExternal()) {
        const ExternalDisplayTarget target = ActiveExternalTarget();
        active_external_input_target_ = target;
        if (!external_input_ || !external_input_->SendText(target, pasted)) {
          SendControlRejected(kPasteTextKind, kRejectPasteUnavailable);
          return;
        }
      } else if (!clipboard_adapter_ || !clipboard_adapter_->PasteText(pasted)) {
        SendControlRejected(kPasteTextKind, kRejectPasteUnavailable);
        return;
      }
    }
  } else if (kind == kSetClipboardSyncKind) {
    if (!root["enabled"].isBool() ||
        root.isMember("displayId") || root.isMember("width") ||
        root.isMember("height") || root.isMember("dpiScalePercent") ||
        root.isMember("requestId") || root.isMember("frameWidth") ||
        root.isMember("frameHeight") || root.isMember("acknowledgedSequence")) {
      return;
    }
    const bool enabled = root["enabled"].asBool();
    if (enabled) {
      const bool already_bound =
          clipboard_sync_input_epoch_.has_value() &&
          *clipboard_sync_input_epoch_ == authority_.input_epoch;
      clipboard_sync_input_epoch_ = authority_.input_epoch;
      if (!already_bound && clipboard_adapter_) {
        clipboard_adapter_->ResetRemoteClipboardObserver();
        next_clipboard_poll_ms_ = 0;
      }
    } else {
      clipboard_sync_input_epoch_.reset();
    }
  } else if (kind == kSetAudioKind) {
    if (!root["enabled"].isBool() ||
        root.isMember("displayId") || root.isMember("width") ||
        root.isMember("height") || root.isMember("dpiScalePercent") ||
        root.isMember("requestId") || root.isMember("frameWidth") ||
        root.isMember("frameHeight") || root.isMember("acknowledgedSequence")) {
      return;
    }
    SetAudioEnabled(root["enabled"].asBool());
  } else {
    return;
  }
  last_sequence_by_channel_[channel] = sequence;
  TouchActivity();
  if (kind == kPasteTextKind) SendInputAck(sequence);
  if (acknowledge_layout) {
    layout_acknowledged_ = true;
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
  }
}

void PeerSession::HandlePointer(const std::string& channel,
                                const Json::Value& root) {
  if (!ExactKeys(root, {"type", "protocolVersion", "sessionId", "sequence",
                        "layoutRevision", "inputEpoch", "kind"},
                 {"x", "y", "button", "deltaX", "deltaY"}) ||
      !root["kind"].isString() ||
      !ConsumeRate("pointer", 240, std::chrono::seconds(1))) {
    return;
  }
  uint64_t sequence = 0;
  // Replay protection is per channel, and deliberately so. The pointer channel
  // is unordered and may drop what it likes; the control channel is reliable
  // and ordered. A single sequence bar shared between them means every clicked
  // button and every reliable position sample raises it above the motion
  // already in flight on the other channel, which is then discarded on
  // arrival — the remote cursor stops following and only moves when a click
  // carries a position with it. ValidateInputBase already requires a strict
  // increase within each channel, which is what stale-packet rejection needs.
  if (!ValidateInputBase(root, channel, true, &sequence) ||
      authority_.input_epoch <= 0) return;
  const std::string kind = root["kind"].asString();
  const bool is_external = IsSelectedDisplayExternal();
  const common::InputStamp stamp{
      InputControllerId(channel),
      static_cast<common::InputEpoch>(authority_.input_epoch),
      static_cast<common::InputSequence>(sequence),
      static_cast<common::TopologyRevision>(layout_revision_),
  };
  common::InputStamp pointer_stamp = stamp;
  pointer_stamp.controller_id += ":position";
  bool accepted = false;
  if (kind == "move" && root["x"].isNumeric() && root["y"].isNumeric() &&
      !root.isMember("button") && !root.isMember("deltaX") &&
      !root.isMember("deltaY") && root["x"].asDouble() >= 0.0 &&
      root["x"].asDouble() <= 1.0 && root["y"].asDouble() >= 0.0 &&
      root["y"].asDouble() <= 1.0) {
    if (is_external) {
      const ExternalDisplayTarget target = ActiveExternalTarget();
      active_external_input_target_ = target;
      accepted = external_input_ &&
                 external_input_->SendPointerMove(
                     target, root["x"].asDouble(), root["y"].asDouble());
    } else {
      accepted = InputApplied(input_->ApplyPointerStamped(
          pointer_stamp, static_cast<common::TopologyRevision>(layout_revision_),
          displays_[selected_display_], root["x"].asDouble(),
          root["y"].asDouble()));
    }
  } else if ((kind == "button_down" || kind == "button_up" ||
              kind == "button_click") &&
             root["button"].isString() && !root.isMember("deltaX") &&
             !root.isMember("deltaY") &&
             (!root.isMember("x") || (root["x"].isNumeric() &&
              root["x"].asDouble() >= 0.0 && root["x"].asDouble() <= 1.0)) &&
             (!root.isMember("y") || (root["y"].isNumeric() &&
              root["y"].asDouble() >= 0.0 && root["y"].asDouble() <= 1.0))) {
    if (is_external) {
      const ExternalDisplayTarget target = ActiveExternalTarget();
      active_external_input_target_ = target;
      const std::optional<double> x =
          root.isMember("x") && root.isMember("y")
              ? std::optional<double>(root["x"].asDouble())
              : std::nullopt;
      const std::optional<double> y =
          root.isMember("x") && root.isMember("y")
              ? std::optional<double>(root["y"].asDouble())
              : std::nullopt;
      const std::string button = root["button"].asString();
      if (kind == "button_down") {
        accepted = external_input_ &&
                   external_input_->SendButton(target, button, true, x, y);
      } else if (kind == "button_up") {
        accepted = external_input_ &&
                   external_input_->SendButton(target, button, false, x, y);
      } else {
        accepted = external_input_ &&
                   external_input_->SendButton(target, button, true, x, y) &&
                   external_input_->SendButton(target, button, false, x, y);
      }
    } else {
      if (root.isMember("x") && root.isMember("y") &&
          !InputApplied(input_->ApplyPointerStamped(
              pointer_stamp,
              static_cast<common::TopologyRevision>(layout_revision_),
              displays_[selected_display_], root["x"].asDouble(),
              root["y"].asDouble()))) {
        return;
      }
      if (kind == "button_down") {
        accepted = InputApplied(input_->ApplyButtonStamped(
            stamp, static_cast<common::TopologyRevision>(layout_revision_),
            root["button"].asString(), true));
      } else if (kind == "button_up") {
        accepted = InputApplied(input_->ApplyButtonStamped(
            stamp, static_cast<common::TopologyRevision>(layout_revision_),
            root["button"].asString(), false));
      } else {
        accepted = InputApplied(input_->ClickStamped(
            stamp, static_cast<common::TopologyRevision>(layout_revision_),
            root["button"].asString()));
      }
    }
  } else if (kind == "wheel" && root["deltaX"].isNumeric() &&
             root["deltaY"].isNumeric() && !root.isMember("button") &&
             root["deltaX"].asDouble() >= -10000.0 &&
             root["deltaX"].asDouble() <= 10000.0 &&
             root["deltaY"].asDouble() >= -10000.0 &&
             root["deltaY"].asDouble() <= 10000.0 &&
             (!root.isMember("x") || (root["x"].isNumeric() &&
              root["x"].asDouble() >= 0.0 && root["x"].asDouble() <= 1.0)) &&
             (!root.isMember("y") || (root["y"].isNumeric() &&
              root["y"].asDouble() >= 0.0 && root["y"].asDouble() <= 1.0))) {
    if (is_external) {
      const ExternalDisplayTarget target = ActiveExternalTarget();
      active_external_input_target_ = target;
      const std::optional<double> x =
          root.isMember("x") && root.isMember("y")
              ? std::optional<double>(root["x"].asDouble())
              : std::nullopt;
      const std::optional<double> y =
          root.isMember("x") && root.isMember("y")
              ? std::optional<double>(root["y"].asDouble())
              : std::nullopt;
      accepted = external_input_ &&
                 external_input_->SendWheel(target, root["deltaX"].asDouble(),
                                            root["deltaY"].asDouble(), x, y);
    } else {
      if (root.isMember("x") && root.isMember("y") &&
          !InputApplied(input_->ApplyPointerStamped(
              pointer_stamp,
              static_cast<common::TopologyRevision>(layout_revision_),
              displays_[selected_display_], root["x"].asDouble(),
              root["y"].asDouble()))) {
        return;
      }
      accepted = InputApplied(input_->ApplyWheelStamped(
          stamp, static_cast<common::TopologyRevision>(layout_revision_),
          root["deltaX"].asDouble(), root["deltaY"].asDouble()));
    }
  }
  if (accepted) {
    last_sequence_by_channel_[channel] = sequence;
    TouchActivity();
    if (channel == kControlChannel &&
        (kind == "button_down" || kind == "button_up" ||
         kind == "button_click")) {
      SendInputAck(sequence);
    }
  }
}

void PeerSession::HandleKeyboard(const std::string& channel,
                                 const Json::Value& root) {
  if (!ExactKeys(root, {"type", "protocolVersion", "sessionId", "sequence",
                        "layoutRevision", "inputEpoch", "kind"},
                 {"code", "key", "repeat", "text"}) ||
      !root["kind"].isString() ||
      !ConsumeRate("keyboard", 120, std::chrono::seconds(1))) {
    return;
  }
  uint64_t sequence = 0;
  if (!ValidateInputBase(root, channel, true, &sequence) ||
      authority_.input_epoch <= 0) return;
  const std::string kind = root["kind"].asString();
  const bool is_external = IsSelectedDisplayExternal();
  const common::InputStamp stamp{
      InputControllerId(channel),
      static_cast<common::InputEpoch>(authority_.input_epoch),
      static_cast<common::InputSequence>(sequence),
      static_cast<common::TopologyRevision>(layout_revision_),
  };
  bool accepted = false;
  if ((kind == "key_down" || kind == "key_up") &&
      root["code"].isString() && root["key"].isString() &&
      root["repeat"].isBool() && !root.isMember("text") &&
      root["code"].asString().size() <= 64 &&
      root["key"].asString().size() <= 64) {
    const std::string code = root["code"].asString();
    const bool secure_attention = code == "Delete" &&
        (pressed_codes_.contains("ControlLeft") ||
         pressed_codes_.contains("ControlRight")) &&
        (pressed_codes_.contains("AltLeft") ||
         pressed_codes_.contains("AltRight"));
    if (secure_attention) return;
    if (kind == "key_down") {
      if (is_external) {
        const ExternalDisplayTarget target = ActiveExternalTarget();
        active_external_input_target_ = target;
        accepted = external_input_ &&
                   external_input_->SendKey(target, code, true,
                                            root["repeat"].asBool());
      } else {
        accepted = InputApplied(input_->ApplyKeyStamped(
            stamp, static_cast<common::TopologyRevision>(layout_revision_), code,
            true, root["repeat"].asBool()));
      }
      if (accepted) pressed_codes_.insert(code);
    } else {
      if (is_external) {
        const ExternalDisplayTarget target = ActiveExternalTarget();
        active_external_input_target_ = target;
        accepted = external_input_ &&
                   external_input_->SendKey(target, code, false, false);
      } else {
        accepted = InputApplied(input_->ApplyKeyStamped(
            stamp, static_cast<common::TopologyRevision>(layout_revision_), code,
            false));
      }
      pressed_codes_.erase(code);
    }
  } else if (kind == "text" && root["text"].isString()) {
    if (root.isMember("code") || root.isMember("key") ||
        root.isMember("repeat") || root["text"].asString().size() > 4096) {
      return;
    }
    if (is_external) {
      const ExternalDisplayTarget target = ActiveExternalTarget();
      active_external_input_target_ = target;
      accepted = external_input_ &&
                 external_input_->SendText(target, root["text"].asString());
    } else {
      accepted = InputApplied(input_->ApplyTextStamped(
          stamp, static_cast<common::TopologyRevision>(layout_revision_),
          root["text"].asString()));
    }
  }
  if (accepted) {
    last_sequence_by_channel_[channel] = sequence;
    TouchActivity();
    SendInputAck(sequence);
  }
}

void PeerSession::SendTopology() {
  Json::Value root(Json::objectValue);
  root["type"] = kTopologyType;
  root["protocolVersion"] = kProtocolVersion;
  root["sessionId"] = authority_.session_id;
  root["sequence"] = Json::UInt64(outbound_sequence_++);
  root["layoutRevision"] = layout_revision_;
  Json::Value displays(Json::arrayValue);
  for (const DisplayInfo& display : displays_) {
    const common::DisplayTopology* topology =
        common_topology_ ? common_topology_->FindDisplay(display.id) : nullptr;
    if (topology == nullptr) continue;
    Json::Value value(Json::objectValue);
    value["id"] = display.id;
    value["label"] = display.label;
    value["primary"] = display.primary;
    value["available"] = display.available;
    value["width"] = topology->encoded_pixels.width;
    value["height"] = topology->encoded_pixels.height;
    value["dpiScale"] = topology->scale;
    value["rotation"] = static_cast<unsigned int>(topology->rotation);
    if (!display.modes.empty()) {
      // The resolutions this driver actually offers. Without them the browser
      // can only guess at a fixed set, and every guess the driver lacks is a
      // menu entry that does nothing.
      Json::Value modes(Json::arrayValue);
      for (const DisplayMode& mode : display.modes) {
        Json::Value entry(Json::objectValue);
        entry["width"] = mode.width;
        entry["height"] = mode.height;
        modes.append(entry);
      }
      value["modes"] = modes;
    }
    displays.append(value);
  }
  root["displays"] = displays;
  if (!selection_required_)
    root["selectedDisplayId"] = displays_[selected_display_].id;
  SendControl(root);
}

void PeerSession::SendQuality() {
  const common::TransportDiagnostics before = transport_core_.diagnostics();
  const auto peer_actual =
      GetMfH264RuntimeDiagnosticsForSession(authority_.session_id);
  if (source_ && transport_core_.started() && !transport_core_.terminal()) {
    // The encoder is created lazily. Do not publish another viewer's rate or
    // pin the target to a default while this session is still unbound.
    if (peer_actual && peer_actual->initialized) {
      transport_core_.UpdateQualityTarget(
          CallbackStamp(),
          common::QualityTarget{peer_actual->bitrate_bps,
                                source_->encoded_pixels()});
    }
    if (closed_) return;
  }
  const common::TransportDiagnostics transport_diagnostics =
      transport_core_.diagnostics();
  const common::QualitySelection selected =
      peer_actual && peer_actual->initialized
          ? common::QualitySelection{peer_actual->preset,
                                     {static_cast<std::uint32_t>(peer_actual->width),
                                      static_cast<std::uint32_t>(peer_actual->height)},
                                     static_cast<std::uint32_t>(peer_actual->fps),
                                     peer_actual->bitrate_bps}
          : transport_diagnostics.quality.value_or(
                common::QualitySelection{
                    "1080p30", {1920, 1080}, 30, kInitialVideoBitrateBps});
  Json::Value root(Json::objectValue);
  root["type"] = kQualityType;
  root["protocolVersion"] = kProtocolVersion;
  root["sessionId"] = authority_.session_id;
  root["sequence"] = Json::UInt64(outbound_sequence_++);
  root["preset"] = selected.preset_id;
  const bool hardware_encoder =
      peer_actual && peer_actual->initialized
          ? peer_actual->hardware
          : GetMfH264RuntimeDiagnostics().hardware;
  root["encoderClass"] = hardware_encoder ? "hardware" : "software";
  root["width"] = selected.encoded_pixels.width;
  root["height"] = selected.encoded_pixels.height;
  root["fps"] = selected.frame_rate;
  root["bitrateBps"] = selected.bitrate_bps;
  root["droppedFrames"] = Json::UInt64(source_ ? source_->dropped_frames() : 0);
  root["rttMs"] = 0;
  SendControl(root);
}

void PeerSession::SendInputAck(uint64_t acknowledged_sequence) {
  Json::Value root(Json::objectValue);
  root["type"] = kControlType;
  root["protocolVersion"] = kProtocolVersion;
  root["sessionId"] = authority_.session_id;
  root["sequence"] = Json::UInt64(outbound_sequence_++);
  root["layoutRevision"] = layout_revision_;
  root["inputEpoch"] = authority_.input_epoch;
  root["kind"] = "input_ack";
  root["acknowledgedSequence"] = Json::UInt64(acknowledged_sequence);
  SendControl(root);
}

bool PeerSession::CopySelection(const std::string& request_id) {
  std::string text;
  if (!clipboard_adapter_ || !clipboard_adapter_->CopySelection(&text)) {
    return SendClipboard(request_id, std::nullopt);
  }
  const std::u16string decoded = Utf8ToUtf16(text);
  return SendClipboard(request_id,
                       decoded.empty()
                           ? std::optional<std::u16string>{}
                           : std::optional<std::u16string>{decoded});
}

bool PeerSession::SendClipboard(
    const std::string& request_id,
    const std::optional<std::u16string>& text) {
  std::string encoded = text ? Utf16ToUtf8(*text) : std::string{};
  const bool available = !encoded.empty() &&
      encoded.size() <= kMaxClipboardTextBytes;
  Json::Value root(Json::objectValue);
  root["type"] = kClipboardType;
  root["protocolVersion"] = kProtocolVersion;
  root["sessionId"] = authority_.session_id;
  root["sequence"] = Json::UInt64(outbound_sequence_++);
  root["requestId"] = request_id;
  root["available"] = available;
  if (available) root["text"] = std::move(encoded);
  return SendControl(root);
}

bool PeerSession::SendClipboardUpdate(const std::string& text) {
  const common::TransportTime post_read = NowTransportTime();
  if (!transport_core_.Tick(post_read)) {
    clipboard_sync_input_epoch_.reset();
    return false;
  }
  const common::RouteAuthority* core_authority = transport_core_.authority();
  if (!clipboard_sync_input_epoch_.has_value() ||
      *clipboard_sync_input_epoch_ != authority_.input_epoch ||
      core_authority == nullptr ||
      core_authority->mode != common::TransportSessionMode::kControl ||
      core_authority->input_epoch != static_cast<std::uint64_t>(authority_.input_epoch) ||
      authority_.expires_at_ms <= post_read.unix_ms ||
      authority_.lease_expires_at_ms <= post_read.unix_ms ||
      !InputReady() || !ChannelsReady() || text.empty() ||
      text.size() > kMaxClipboardTextBytes) {
    return false;
  }
  Json::Value root(Json::objectValue);
  root["type"] = kClipboardUpdateType;
  root["protocolVersion"] = kProtocolVersion;
  root["sessionId"] = authority_.session_id;
  root["sequence"] = Json::UInt64(outbound_sequence_++);
  root["inputEpoch"] = authority_.input_epoch;
  root["text"] = text;
  return SendControl(root);
}

void PeerSession::SendStatus(const char* state, bool input_enabled) {
  reported_input_ready_ = input_enabled;
  Json::Value root = BaseEnvelope(kStatusType, authority_);
  root["mode"] = authority_.mode;
  root["inputEpoch"] = authority_.input_epoch;
  const common::TransportDiagnostics diagnostics =
      transport_core_.diagnostics();
  const bool peer_connected =
      diagnostics.peer_state == common::PeerConnectionState::kConnected;
  const bool route_state = std::strcmp(state, "direct") == 0 ||
                           std::strcmp(state, "relayed") == 0;
  // A selected candidate pair is transport diagnostics, not PeerConnection
  // readiness. Until libwebrtc reports kConnected, keep the lifecycle state
  // truthful so the Server cannot clear its negotiation timeout early.
  root["state"] = route_state && !peer_connected ? "connecting" : state;
  if (diagnostics.path != common::TransportPath::kUnknown) {
    root["route"] = diagnostics.path == common::TransportPath::kRelay
                        ? "relay"
                        : "direct";
  }
  root["peerConnected"] = peer_connected;
  root["dataChannelsReady"] = diagnostics.required_channels_ready;
  root["mediaStarted"] = diagnostics.last_outbound_video_bytes > 0;
  root["firstFramePresented"] = layout_acknowledged_;
  if (!selection_required_ && selected_display_ < displays_.size()) {
    root["selectedDisplayId"] = displays_[selected_display_].id;
    root["layoutRevision"] = layout_revision_;
  }
  root["inputEnabled"] = input_enabled;
  root["atomicButtonClick"] = true;
  // Honours set_quality_preference; the browser sends it only when true.
  root["qualityPreference"] = true;
  // ...including Ultra: maxHeight 2160 and a raised bitrate ceiling.
  root["qualityUltra"] = true;
  // ...and uncapped FPS (0/120/240) + uncapped direct P2P bitrate.
  root["qualityFpsUncapped"] = true;
  if (!input_enabled) {
    // A session that is connected and controlling but cannot type is the most
    // opaque state this protocol has: every control greys out with nothing to
    // explain it. Name what it is waiting on.
    if (const char* blocked = InputBlockedReason()) root["inputBlocked"] = blocked;
  }
  if (sign_in_screen_) root["signInScreen"] = true;
  if (unlock_available_) root["unlockAvailable"] = true;
  if (auto_unlock_succeeded_) root["autoUnlockSucceeded"] = true;
  emit_(root);
}

void PeerSession::MarkAutoUnlockSucceeded() {
  if (closed_ || auto_unlock_succeeded_) return;
  auto_unlock_succeeded_ = true;
  SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
}

void PeerSession::SetSignInState(bool sign_in_screen, bool unlock_available) {
  if (closed_ ||
      (sign_in_screen == sign_in_screen_ &&
       unlock_available == unlock_available_)) {
    return;
  }
  sign_in_screen_ = sign_in_screen;
  unlock_available_ = unlock_available;
  SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
}

bool PeerSession::SendControlRejected(const char* kind,
                                      const char* reason,
                                      const std::string& display_id) {
  // Bounded like every other outbound answer: a controller that floods control
  // frames must not be able to make this session answer each one.
  if (!ConsumeRate("reject", 60, std::chrono::minutes(1))) return false;
  Json::Value root(Json::objectValue);
  root["type"] = kControlRejectedType;
  root["protocolVersion"] = kProtocolVersion;
  root["sessionId"] = authority_.session_id;
  root["sequence"] = Json::UInt64(outbound_sequence_++);
  root["kind"] = kind;
  root["reason"] = reason;
  if (!display_id.empty()) root["displayId"] = display_id;
  SendControl(root);
  return false;
}

bool PeerSession::SelectDisplay(const std::string& id) {
  if (!display_adapter_ || !display_adapter_->SelectDisplay(id)) {
    return SendControlRejected("select_display", kRejectDisplayUnavailable, id);
  }
  const auto found = std::find_if(displays_.begin(), displays_.end(),
                                  [&](const DisplayInfo& display) {
                                    return display.id == id && display.available;
                                  });
  if (found == displays_.end()) {
    return SendControlRejected("select_display", kRejectDisplayUnavailable, id);
  }
  const size_t index = static_cast<size_t>(found - displays_.begin());
  if (index == selected_display_ && !selection_required_) return true;
  ReleaseInput();
  const bool previous_layout_acknowledged = layout_acknowledged_;
  layout_acknowledged_ = false;
  const std::string expected_key = DisplaySourceKey(*found);
  auto next_source = capture_adapter_->Acquire(ToCommonDisplayTopology(
      *found, CommonIdentity().daemon_generation));
  if (!next_source || next_source->source_identity() != expected_key) {
    layout_acknowledged_ = previous_layout_acknowledged;
    SendTopology();
    SendQuality();
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
    return SendControlRejected("select_display", kRejectCaptureFailed, id);
  }
  if (!next_source->Start()) {
    layout_acknowledged_ = previous_layout_acknowledged;
    return SendControlRejected("select_display", kRejectCaptureFailed, id);
  }
  webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface> next_native_source(
      next_source->source());
  if (!next_native_source) {
    layout_acknowledged_ = previous_layout_acknowledged;
    return SendControlRejected("select_display", kRejectCaptureFailed, id);
  }
  auto next_track = factory_->CreateVideoTrack(next_native_source,
                                               "imcodes-remote-desktop");
  if (!next_track) {
    layout_acknowledged_ = previous_layout_acknowledged;
    return SendControlRejected("select_display", kRejectCaptureFailed, id);
  }
  bool replaced = false;
  for (const auto& sender : peer_->GetSenders()) {
    if (sender->track() && sender->track()->kind() ==
                               webrtc::MediaStreamTrackInterface::kVideoKind) {
      replaced = sender->SetTrack(next_track.get()) &&
                 sender->GenerateKeyFrame({}).ok();
      break;
    }
  }
  if (!replaced) {
    layout_acknowledged_ = previous_layout_acknowledged;
    SendTopology();
    SendQuality();
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
    return SendControlRejected("select_display", kRejectCaptureFailed, id);
  }
  auto previous_source = std::move(source_);
  selected_display_ = index;
  pending_external_display_id_.reset();
  selection_required_ = false;
  source_ = std::move(next_source);
  track_ = std::move(next_track);
  ResetMediaProgressWatchdog();
  previous_source.reset();
  source_->RequestImmediateFrame();
  ++layout_revision_;
  if (!RefreshCommonTopology()) return false;
  last_sequence_by_channel_.clear();
  SendTopology();
  SendQuality();
  SendStatus("switching_display", false);
  return true;
}

bool PeerSession::SetDisplayMode(const std::string& id,
                                 int width,
                                 int height) {
  if (!IsAllowedRemoteDisplayMode(width, height)) {
    return SendControlRejected("set_display_mode", kRejectModeUnsupported, id);
  }
  const auto restore_current_status = [&](const char* reason) {
    SendTopology();
    SendQuality();
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
    return SendControlRejected("set_display_mode", reason, id);
  };
  const auto found = std::find_if(displays_.begin(), displays_.end(),
                                  [&](const DisplayInfo& display) {
                                    return display.id == id && display.available;
                                  });
  if (found == displays_.end() || found->device_name.empty()) {
    return restore_current_status(kRejectDisplayUnavailable);
  }
  if (found->width == width && found->height == height) {
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
    return true;
  }

  DEVMODEW mode{};
  mode.dmSize = sizeof(mode);
  if (!EnumDisplaySettingsExW(found->device_name.c_str(),
                              ENUM_CURRENT_SETTINGS, &mode, EDS_RAWMODE)) {
    return restore_current_status(kRejectDisplayUnavailable);
  }
  mode.dmPelsWidth = static_cast<DWORD>(width);
  mode.dmPelsHeight = static_cast<DWORD>(height);
  mode.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
  // A GPU with no monitor attached exposes only its fallback mode list, so this
  // is where a headless box refuses every resolution the operator picks — the
  // reason the controller needs to see rather than a click that does nothing.
  if (ChangeDisplaySettingsExW(found->device_name.c_str(), &mode, nullptr,
                               CDS_TEST, nullptr) != DISP_CHANGE_SUCCESSFUL) {
    return restore_current_status(kRejectModeUnsupported);
  }

  ReleaseInput();
  const bool previous_layout_acknowledged = layout_acknowledged_;
  layout_acknowledged_ = false;
  if (!display_adapter_ ||
      !display_adapter_->SetMode(
          id, common::PixelSize{static_cast<std::uint32_t>(width),
                                static_cast<std::uint32_t>(height)})) {
    layout_acknowledged_ = previous_layout_acknowledged;
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
    return SendControlRejected("set_display_mode", kRejectModeChangeFailed, id);
  }
  SendStatus("switching_display", false);
  return true;
}

bool PeerSession::SetDisplayScale(const std::string& id, int percent) {
  if (!IsAllowedRemoteDisplayScale(percent)) {
    return SendControlRejected("set_display_scale", kRejectScaleChangeFailed,
                               id);
  }
  const auto found = std::find_if(displays_.begin(), displays_.end(),
                                  [&](const DisplayInfo& display) {
                                    return display.id == id && display.available;
                                  });
  if (found == displays_.end() || found->device_name.empty()) {
    return SendControlRejected("set_display_scale", kRejectDisplayUnavailable,
                               id);
  }
  if (std::lround(found->dpi_scale * 100.0) == percent) {
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
    return true;
  }
  ReleaseInput();
  const bool previous_layout_acknowledged = layout_acknowledged_;
  layout_acknowledged_ = false;
  if (!display_adapter_ ||
      !display_adapter_->SetScale(id, static_cast<double>(percent) / 100.0)) {
    layout_acknowledged_ = previous_layout_acknowledged;
    SendTopology();
    SendStatus(IsRelayed() ? "relayed" : "direct", InputReady());
    return SendControlRejected("set_display_scale", kRejectScaleChangeFailed,
                               id);
  }
  found->dpi_scale = static_cast<double>(percent) / 100.0;
  ++layout_revision_;
  if (!RefreshCommonTopology()) return false;
  last_sequence_by_channel_.clear();
  SendTopology();
  SendQuality();
  SendStatus("switching_display", false);
  return true;
}

bool PeerSession::SendControl(const Json::Value& value) {
  if (send_control_override_) {
    return send_control_override_(WriteJson(value));
  }
  const auto channel = channels_.find(kControlChannel);
  if (channel == channels_.end() ||
      channel->second->state() != webrtc::DataChannelInterface::kOpen ||
      channel->second->buffered_amount() > 256 * 1024) {
    return false;
  }
  return channel->second->Send(webrtc::DataBuffer(WriteJson(value)));
}

bool PeerSession::ChannelsReady() const {
  return transport_core_.required_channels_ready();
}

void PeerSession::ActivateVideoIfReady() {
  if (video_activated_ || closed_ || !peer_) return;
  const int64_t now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                             std::chrono::steady_clock::now().time_since_epoch())
                             .count();
  const bool expired = video_gate_deadline_ms_ > 0 &&
                       now_ms >= video_gate_deadline_ms_;
  const bool direct_connected =
      transport_core_.peer_state() == common::PeerConnectionState::kConnected &&
      transport_core_.path() == common::TransportPath::kDirect;
  if (!ChannelsReady() && !expired && !direct_connected) return;
  for (const auto& sender : peer_->GetSenders()) {
    if (!sender->track() || sender->track()->kind() !=
                                webrtc::MediaStreamTrackInterface::kVideoKind) {
      continue;
    }
    webrtc::RtpParameters parameters = sender->GetParameters();
    for (webrtc::RtpEncodingParameters& encoding : parameters.encodings) {
      encoding.active = true;
    }
    if (!sender->SetParameters(parameters).ok()) return;
    sender->GenerateKeyFrame({});
    if (source_) source_->RequestImmediateFrame();
    video_activated_ = true;
    return;
  }
}

void PeerSession::RequestImmediateVideoKeyframe() {
  if (closed_ || !peer_) return;
  for (const auto& sender : peer_->GetSenders()) {
    if (!sender->track() || sender->track()->kind() !=
                                webrtc::MediaStreamTrackInterface::kVideoKind) {
      continue;
    }
    sender->GenerateKeyFrame({});
    if (source_) source_->RequestImmediateFrame();
    return;
  }
}

void PeerSession::PublishInputReadinessIfChanged() {
  if (closed_ || !peer_) return;
  ActivateVideoIfReady();
  const bool ready = InputReady();
  if (ready == reported_input_ready_) return;
  reported_input_ready_ = ready;
  SendStatus(IsRelayed() ? "relayed" : "direct", ready);
}

const char* PeerSession::InputBlockedReason() const {
  if (!controlling()) return kInputBlockedNoControl;
  if (!ChannelsReady()) return kInputBlockedChannels;
  if (selection_required_) return kInputBlockedSelectDisplay;
  // Input stays off across a layout change until the viewer confirms it is
  // looking at a frame of the new one — the common reason it is off after a
  // desktop switch.
  if (!layout_acknowledged_) return kInputBlockedAwaitingFrame;
  const bool backend_available =
      IsSelectedDisplayExternal() ? external_input_ != nullptr
                                  : input_->Available();
  if (!backend_available) return kInputBlockedInputUnavailable;
  return nullptr;
}

bool PeerSession::InputReady() const {
  const bool backend_available =
      IsSelectedDisplayExternal() ? external_input_ != nullptr
                                  : input_->Available();
  return controlling() && ChannelsReady() && layout_acknowledged_ &&
         !selection_required_ && backend_available;
}

bool PeerSession::IsSelectedDisplayExternal() const noexcept {
  return !selection_required_ && selected_display_ < displays_.size() &&
         displays_[selected_display_].external_source;
}

ExternalDisplayTarget PeerSession::ActiveExternalTarget() const {
  const DisplayInfo& display = displays_[selected_display_];
  return {display.external_source_id, display.external_pid};
}

bool PeerSession::RefreshCommonTopology() {
  if (!display_adapter_) return false;
  display_adapter_->SetTopologyVersion(
      static_cast<common::WorkerGeneration>(
          std::max(1, authority_.daemon_generation)),
      static_cast<common::TopologyRevision>(std::max(1, layout_revision_)));
  common_topology_ = display_adapter_->EnumerateTopology();
  return common_topology_.has_value();
}

std::string PeerSession::InputControllerId(const std::string& channel) const {
  const char* suffix = channel == kKeyboardChannel
                           ? "k"
                           : channel == kPointerChannel ? "p" : "c";
  // Capability tokens are fixed at 43 URL-safe bytes, keeping the controller
  // identity well below the common 128-byte bound even with a channel suffix.
  return "rd:" + authority_.capability + ":" + suffix;
}

bool PeerSession::ReleaseInput() {
  if (external_input_) {
    if (active_external_input_target_.has_value()) {
      external_input_->SendReleaseAll(*active_external_input_target_);
    }
    external_input_->Disconnect();
  }
  active_external_input_target_.reset();
  bool released = input_->ReleaseOwner(authority_.session_id);
  released = input_->ReleaseOwner(authority_.session_id + ":clipboard") &&
             released;
  for (const char* channel : {kControlChannel, kKeyboardChannel,
                              kPointerChannel}) {
    const std::string controller = InputControllerId(channel);
    released = InputApplied(input_->ReleaseControllerStamped(controller)) &&
               released;
    released = InputApplied(input_->ReleaseControllerStamped(
                   controller + ":position")) &&
               released;
  }
  pressed_codes_.clear();
  return released;
}

}  // namespace imcodes::rd
