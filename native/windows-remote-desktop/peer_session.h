#ifndef IMCODES_REMOTE_DESKTOP_PEER_SESSION_H_
#define IMCODES_REMOTE_DESKTOP_PEER_SESSION_H_

#include <atomic>
#include <chrono>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "api/data_channel_interface.h"
#include "api/peer_connection_interface.h"
#include "api/scoped_refptr.h"
#include "rtc_base/thread.h"
#include "third_party/imcodes_remote_desktop/common/transport_session_core.h"
#include "third_party/imcodes_remote_desktop/common/traffic_stats.h"
#include "third_party/imcodes_remote_desktop/common/clipboard_paste_assembler.h"
#include "third_party/imcodes_remote_desktop/display_capture.h"
#include "third_party/imcodes_remote_desktop/external_display_source.h"
#include "third_party/imcodes_remote_desktop/input_injector.h"
#include "third_party/imcodes_remote_desktop/json_protocol.h"
#include "third_party/imcodes_remote_desktop/windows_platform_adapters.h"

namespace imcodes::rd {

using EmitJson = std::function<void(const Json::Value&)>;
using AcquireSource = std::function<webrtc::scoped_refptr<DxgiDesktopSource>(
    const common::DisplayTopology&)>;
using ReleaseSource = std::function<void(const DisplayInfo&)>;
// Runs the node's stored-secret unlock on the worker's signaling thread and
// reports whether it was attempted. The secret itself never crosses this
// boundary — only the request and the outcome do.
using RequestUnlock = std::function<bool()>;
using AudioEnabledCallback = std::function<void(bool enabled)>;
using ClipboardSequence = WindowsClipboardSequence;
using ReadClipboardText = WindowsReadClipboardText;

class PeerSession;

class PeerDataObserver final : public webrtc::DataChannelObserver {
 public:
  PeerDataObserver(std::weak_ptr<PeerSession> session, std::string label);
  void OnStateChange() override;
  void OnMessage(const webrtc::DataBuffer& buffer) override;

 private:
  const std::weak_ptr<PeerSession> session_;
  const std::string label_;
};

inline constexpr std::int64_t kWindowsMediaStallTimeoutMs = 20'000;
inline constexpr std::int64_t kWindowsMediaStallWarningMs = 8'000;
inline constexpr std::int64_t kWindowsMediaStallEncoderFallbackMs = 14'000;

inline common::TransportSessionLimits WindowsDefaultTransportLimits() noexcept {
  common::TransportSessionLimits limits;
  limits.media_stall_timeout_ms = kWindowsMediaStallTimeoutMs;
  return limits;
}

const char* TerminalReasonName(common::TransportTerminalReason reason) noexcept;

class PeerSession final : public webrtc::PeerConnectionObserver,
                          private common::TransportSessionAdapter,
                          public std::enable_shared_from_this<PeerSession> {
 public:
  static std::shared_ptr<PeerSession> Create(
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
      AudioEnabledCallback on_audio_enabled_changed = {},
      common::TransportSessionLimits limits = WindowsDefaultTransportLimits());
  ~PeerSession() override;

  bool Initialize();
  bool ApplyOffer(const std::string& sdp);
  bool AddIce(const std::string& mid, const std::string& candidate);
  bool Renew(const Authority& renewal);
  bool SetMode(const Authority& update, const std::string& reason);
  bool RefreshDisplays(std::vector<DisplayInfo> displays);
  bool Tick(int64_t now_unix_ms);
  void Close(const char* terminal_reason,
             bool emit_terminal = true,
             const char* close_source = nullptr);
  const Authority& authority() const { return authority_; }
  bool controlling() const;
  /**
   * Tell this session what the node is showing. A viewer that lands on a lock
   * screen must be told so — the picture alone cannot say whether a password
   * box is the desktop or a barrier — and the unlock control only exists while
   * a stored secret can actually answer it.
   */
  void SetSignInState(bool sign_in_screen, bool unlock_available);
  // The built-in auto unlock succeeded while this session was controlling.
  // Sticky: every later status repeats it; the Server notifies once per route.
  void MarkAutoUnlockSucceeded();
  bool protected_content_masked() const;
  bool closed() const { return closed_.load(); }
  void CheckMediaProgress();
  /**
   * Push a status the moment input becomes usable (or stops being), instead of
   * leaving the viewer to discover it on the next lease renewal. Called from
   * the worker's tick, so the dead window after a connect or a desktop switch
   * is one tick rather than one renewal interval.
   */
  void PublishInputReadinessIfChanged();
  // Internal lifecycle seam: clear this session's stamped common controllers
  // before Windows changes desktops or raises the privacy shield.
  bool ReleaseInputForPlatformTransition();
  /** Let the video out once the input channels are up, or the wait expires. */
  void ActivateVideoIfReady();
  void RequestImmediateVideoKeyframe();
  void HandleMediaStats(uint64_t generation,
                        bool has_outbound_video,
                        uint64_t outbound_bytes,
                        std::vector<imcodes::rd::TrafficSample> traffic = {});

  void HandleData(const std::string& label,
                  const webrtc::DataBuffer& buffer);
  void HandleChannelState(const std::string& label);
  void CreateAnswer();
  void SendAnswer(std::unique_ptr<webrtc::SessionDescriptionInterface> answer,
                  const std::string& sdp);
  void OnRemoteDescriptionSet(bool success, std::string error_detail = {});

  // PeerConnectionObserver.
  void OnSignalingChange(
      webrtc::PeerConnectionInterface::SignalingState) override {}
  void OnDataChannel(
      webrtc::scoped_refptr<webrtc::DataChannelInterface> channel) override;
  void OnIceConnectionChange(
      webrtc::PeerConnectionInterface::IceConnectionState state) override;
  void OnStandardizedIceConnectionChange(
      webrtc::PeerConnectionInterface::IceConnectionState state) override;
  void OnIceGatheringChange(
      webrtc::PeerConnectionInterface::IceGatheringState state) override;
  void OnIceCandidate(const webrtc::IceCandidate* candidate) override;
  void OnConnectionChange(
      webrtc::PeerConnectionInterface::PeerConnectionState state) override;
  void OnIceSelectedCandidatePairChanged(
      const webrtc::CandidatePairChangeEvent& event) override;

 private:
  PeerSession(Authority authority,
              webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface>
                  factory,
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
              common::TransportSessionLimits limits);

  bool Matches(const Authority& authority) const;
  bool ValidateInputBase(const Json::Value& root,
                         const std::string& channel,
                         bool require_control,
                         uint64_t* sequence,
                         bool require_layout_match = true);
  bool ConsumeRate(const std::string& bucket, int maximum,
                   std::chrono::seconds window);
  void HandleDataOnSignaling(const std::string& label,
                             const std::string& text);
  void HandleControl(const std::string& channel, const Json::Value& root);
  void HandlePointer(const std::string& channel, const Json::Value& root);
  void HandleKeyboard(const std::string& channel, const Json::Value& root);
  void SendTopology();
  void SendQuality();
  void SendInputAck(uint64_t acknowledged_sequence);
  bool CopySelection(const std::string& request_id);
  bool SendClipboard(const std::string& request_id,
                     const std::optional<std::u16string>& text);
  bool SendClipboardUpdate(const std::string& text);
  void SendStatus(const char* state, bool input_enabled);
  /** What input is waiting on, or nullptr when nothing is. */
  const char* InputBlockedReason() const;
  // Tell the controller why a control command did nothing. Always returns
  // false so refusal paths can `return SendControlRejected(...)`.
  bool SendControlRejected(const char* kind,
                           const char* reason,
                           const std::string& display_id = {});
  void EmitIceCandidate(std::string mid, std::string candidate);
  bool SelectDisplay(const std::string& id);
  bool SetDisplayMode(const std::string& id, int width, int height);
  bool SetDisplayScale(const std::string& id, int percent);
  bool SendControl(const Json::Value& value);
  bool ChannelsReady() const;
  bool InputReady() const;
  bool ApplyTransportBitratePolicy(bool direct);
  QualityPreference EffectiveEncoderQualityPreference(
      const QualityPreference& preference) const;
  void SyncEncoderQualityPreference();
  void SyncVideoSenderMaxFramerate();
  void SyncCaptureFrameRate();
  void SetAudioEnabled(bool enabled);
  bool ReleaseInput();
  bool IsSelectedDisplayExternal() const noexcept;
  ExternalDisplayTarget ActiveExternalTarget() const;
  bool RefreshCommonTopology();
  std::string InputControllerId(const std::string& channel) const;
  void TouchActivity();
  void ResetMediaProgressWatchdog();

  // common::TransportSessionAdapter. These are the only methods that touch
  // libwebrtc transport objects; TransportSessionCore owns their state,
  // fencing, deadlines and cleanup ordering.
  bool StartTransport(const common::RouteAuthority& authority) override;
  bool AddRemoteIceCandidate(
      const common::IceCandidate& candidate) override;
  bool EmitLocalIceCandidate(const common::IceCandidate& candidate) override;
  bool ApplyQuality(const common::QualitySelection& selection) override;
  void ReleaseControlAuthority(
      const common::RouteAuthorityIdentity& identity,
      std::uint64_t input_epoch) noexcept override;
  void CloseDataChannel(common::DataChannelKind channel) noexcept override;
  void CloseTransport() noexcept override;
  void PublishDiagnostics(
      const common::TransportDiagnostics& diagnostics) noexcept override;
  void OnTerminal(common::TransportTerminalReason reason) noexcept override;

  common::RouteAuthority CommonAuthority(const Authority& authority) const;
  common::RouteAuthorityIdentity CommonIdentity() const;
  common::TransportCallbackStamp CallbackStamp() const;
  common::TransportTime NowTransportTime() const noexcept;
  bool IsRelayed() const noexcept;
  void EmitDiag(std::string_view event,
                std::string_view detail = {},
                const Json::Value& extra = Json::nullValue) const;
  void HandleIceConnectionChange(
      webrtc::PeerConnectionInterface::IceConnectionState state);
  std::string ResolveTerminalSource(common::TransportTerminalReason reason) const;
  void CapturePreTerminalSnapshotIfNeeded();
  std::string BuildTerminalDetail(common::TransportTerminalReason reason,
                                  const char* wire_reason) const;
  std::string BuildChannelStatesSummary() const;
  void ReconcilePendingSoftwareFallbackDiag(bool terminating);

  Authority authority_;
  const webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory_;
  std::vector<DisplayInfo> displays_;
  InputArbiter* const input_;
  std::unique_ptr<ExternalDisplayInputClient> external_input_;
  std::optional<ExternalDisplayTarget> active_external_input_target_;
  std::unique_ptr<common::NativeCaptureAdapter> capture_adapter_;
  std::unique_ptr<WindowsDisplayAdapter> display_adapter_;
  std::unique_ptr<WindowsClipboardAdapter> clipboard_adapter_;
  common::ClipboardPasteAssembler clipboard_paste_assembler_;
  std::optional<common::DesktopTopology> common_topology_;
  const RequestUnlock request_unlock_;
  /**
   * Video is held back until the input channels are open. Their handshake is a
   * few small packets; the first video is megabits, and on a relayed link that
   * is one ordered pipe, so whichever goes first decides how long the other
   * waits. Bounded: a viewer that never opens all three still gets a picture.
   */
  bool video_activated_ = false;
  bool control_channel_announced_ = false;
  int64_t video_gate_deadline_ms_ = 0;
  bool sign_in_screen_ = false;
  bool unlock_available_ = false;
  bool auto_unlock_succeeded_ = false;
  /** Last input readiness reported, so only changes are pushed. */
  bool reported_input_ready_ = false;
  webrtc::Thread* const signaling_thread_;
  const EmitJson emit_;
  const AudioEnabledCallback on_audio_enabled_changed_;
  const std::string traffic_peer_id_ = imcodes::rd::NewTrafficPeerId();
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> peer_;
  webrtc::scoped_refptr<webrtc::CreateSessionDescriptionObserver>
      answer_observer_;
  webrtc::scoped_refptr<webrtc::VideoTrackInterface> track_;
  webrtc::scoped_refptr<webrtc::AudioTrackInterface> audio_track_;
  bool audio_enabled_ = false;
  std::unique_ptr<common::NativeVideoSourceLease> source_;
  std::optional<std::string> pending_external_display_id_;
  size_t selected_display_ = 0;
  bool selection_required_ = false;
  int layout_revision_ = 1;
  uint64_t outbound_sequence_ = 0;
  std::map<std::string, uint64_t> last_sequence_by_channel_;
  std::map<std::string, webrtc::scoped_refptr<webrtc::DataChannelInterface>>
      channels_;
  std::map<std::string, std::unique_ptr<PeerDataObserver>> channel_observers_;
  std::set<std::string> pressed_codes_;
  struct RateWindow {
    std::chrono::steady_clock::time_point start;
    int count = 0;
  };
  std::map<std::string, RateWindow> rate_windows_;
  bool setting_remote_description_ = false;
  bool layout_acknowledged_ = false;
  std::atomic<bool> closed_{false};
  std::optional<bool> direct_bitrate_policy_;
  // ViewerVideoBitrateCeiling of this viewer's preference, and what the
  // estimator was last bounded by.
  uint32_t viewer_bitrate_ceiling_bps_ = kPerPeerVideoBitrateBps;
  uint32_t applied_bitrate_ceiling_bps_ = 0;
  class WindowsQualityLadder final : public common::QualityLadder {
   public:
    explicit WindowsQualityLadder(std::string session_id)
        : session_id_(std::move(session_id)) {}
    common::QualitySelection Select(
        const common::QualityTarget& target) const noexcept override;
   private:
    std::string session_id_;
  } transport_quality_ladder_;
  common::TransportSessionCore transport_core_;
  std::optional<common::TransportDiagnostics> transport_diagnostics_;
  std::string pending_terminal_reason_;
  std::string pending_terminal_source_;
  std::string last_failure_source_;
  std::string last_failure_detail_;
  std::string last_capture_diag_;
  std::string last_reported_peer_state_ = "new";
  std::string last_ice_connection_state_ = "new";
  std::string last_ice_gathering_state_ = "new";
  struct PreTerminalSnapshot {
    std::string peer_state;
    std::string ice_connection_state;
    std::string ice_gathering_state;
    std::string channels_summary;
    std::string capture_diag;
    std::string encoder_summary;
  };
  std::optional<PreTerminalSnapshot> pre_terminal_snapshot_;
  int64_t stall_recovery_episode_progress_ms_ = -1;
  bool stall_hw_fallback_attempted_for_episode_ = false;
  bool stall_fallback_pending_ = false;
  uint64_t stall_fallback_pending_seq_ = 0;
  bool emit_transport_terminal_ = false;
  uint64_t media_stats_generation_ = 0;
  int64_t media_stats_requested_at_ms_ = 0;
  bool media_stats_in_flight_ = false;
  std::function<common::TransportTime()> now_clock_;
  std::function<bool(const std::string&)> send_control_override_;
  bool bypass_webrtc_for_testing_ = false;
  std::optional<int> clipboard_sync_input_epoch_;
  int64_t next_clipboard_poll_ms_ = 0;

  friend class PeerSessionTestAccessor;
};

}  // namespace imcodes::rd

#endif  // IMCODES_REMOTE_DESKTOP_PEER_SESSION_H_
