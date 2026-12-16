#include "macos_remote_desktop_session.h"

#import <dispatch/dispatch.h>

#include <atomic>
#include <algorithm>
#include <cstdio>
#include <limits>
#include <mutex>
#include <optional>
#include <utility>

#include "cg_event_input_adapter.h"
#include "codec_encoder_adapters.h"
#include "macos_permission_readiness.h"
#include "macos_session_monitor.h"
#include "macos_virtual_display_adapter.h"

namespace imcodes::remote_desktop::macos {
namespace {

using common::CapabilityReadiness;
using common::GraphicalSessionEvent;
using common::ReadinessState;
using common::SessionState;
using common::TerminalError;
using common::TerminalErrorCode;

TerminalError Error(TerminalErrorCode code, std::string detail) {
  return TerminalError{code, std::move(detail)};
}

class MacosSessionQualityLadder final : public common::QualityLadder {
 public:
  common::QualitySelection Select(
      const common::QualityTarget& target) const noexcept override {
    const imcodes::rd::QualityPreference& preference = target.preference;
    const bool viewer_shaped =
        preference.max_height > 0 || preference.max_fps != 30 ||
        preference.max_bitrate_bps > 0 ||
        preference.priority != imcodes::rd::QualityPriority::kBalanced;
    if (!viewer_shaped) {
      // No preference (an older browser) and no relay ceiling: keep the
      // historical native-resolution passthrough exactly.
      return common::QualitySelection{
          "macos-videotoolbox",
          target.source_pixels,
          30,
          target.bitrate_bps,
      };
    }
    // A viewer preference (e.g. "Smooth" capping a 5K Retina display at
    // 1080p) or a relay ceiling: use the shared ladder like the other
    // platforms, so capture/encode/transfer all shrink with it.
    const imcodes::rd::QualitySelection selection = imcodes::rd::SelectQuality(
        target.bitrate_bps, static_cast<int>(target.source_pixels.width),
        static_cast<int>(target.source_pixels.height), preference);
    return common::QualitySelection{
        selection.id,
        common::PixelSize{static_cast<std::uint32_t>(selection.width),
                          static_cast<std::uint32_t>(selection.height)},
        static_cast<std::uint32_t>(selection.fps),
        selection.bitrate_bps,
        0,
        selection.meets_preference_floor,
    };
  }
};

common::TerminalError TransportError(common::TransportTerminalReason reason) {
  using Reason = common::TransportTerminalReason;
  switch (reason) {
    case Reason::kRouteExpired:
    case Reason::kLeaseExpired:
    case Reason::kIdleTimeout:
      return Error(TerminalErrorCode::kStopped,
                   "macOS route authority expired or became idle");
    case Reason::kMediaStalled:
      return Error(TerminalErrorCode::kEncoderUnavailable,
                   "macOS transport media progress stalled");
    case Reason::kStopped:
      return Error(TerminalErrorCode::kStopped, "macOS transport stopped");
    case Reason::kNone:
    case Reason::kPeerFailed:
    case Reason::kChannelFailed:
    case Reason::kCandidateOverflow:
    case Reason::kAdapterFailure:
    case Reason::kProtocolViolation:
      return Error(TerminalErrorCode::kAdapterFailure,
                   "macOS transport failed closed");
  }
  return Error(TerminalErrorCode::kAdapterFailure,
               "macOS transport failed closed");
}

class H264BridgeMediaSender final : public MacosEncodedMediaSender {
 public:
  explicit H264BridgeMediaSender(
      std::unique_ptr<H264SenderBackend> pinned_backend)
      : bridge_(std::move(pinned_backend)) {}

  bool Start(common::WorkerGeneration generation,
             common::PixelSize encoded_pixels,
             common::H264Profile profile) override {
    return bridge_.Start(generation, encoded_pixels, profile);
  }

  bool Submit(common::WorkerGeneration generation,
              common::H264AccessUnit access_unit) override {
    return bridge_.Submit(generation, std::move(access_unit));
  }

  void Stop() noexcept override { bridge_.Stop(); }

 private:
  H264SenderBridge bridge_;
};

class ProductionLifecycle final : public MacosSessionLifecycle {
 public:
  ProductionLifecycle(CGEventInputAdapter& input,
                      NSPasteboardClipboardAdapter& clipboard,
                      common::DisclosureAdapter& disclosure,
                      MacosVirtualDisplayAdapter& virtual_display,
                      MacosDisclosureBeginGeneration begin_disclosure)
      : input_(input),
        clipboard_(clipboard),
        disclosure_(disclosure),
        virtual_display_(virtual_display),
        begin_disclosure_(std::move(begin_disclosure)) {}

  bool BeginGeneration(common::WorkerGeneration generation) override {
    if (!begin_disclosure_ || !begin_disclosure_(generation))
      return false;
    if (clipboard_.StartSession())
      return true;
    disclosure_.Hide();
    return false;
  }

  bool BindInputTopology(const common::DesktopTopology& topology,
                         std::string_view display_id) override {
    return input_.BindTopology(topology, display_id);
  }

  void EndGeneration(MacosSessionEndReason reason) noexcept override {
    clipboard_.StopSession();
    input_.HandleLifecycleBoundary(ToInputReason(reason));
    // SessionCore has already stopped capture and released emitted input when
    // this lifecycle callback runs. Never remove the WindowServer display
    // while capture or a stale input mapping can still reference it.
    virtual_display_.ReleaseVirtualDisplay();
  }

 private:
  static CGEventInputReleaseReason ToInputReason(
      MacosSessionEndReason reason) noexcept {
    switch (reason) {
      case MacosSessionEndReason::kPermissionLoss:
        return CGEventInputReleaseReason::kPermissionLoss;
      case MacosSessionEndReason::kUserChanged:
      case MacosSessionEndReason::kGraphicalSessionEnded:
        return CGEventInputReleaseReason::kUserChange;
      case MacosSessionEndReason::kDisclosureLost:
      case MacosSessionEndReason::kAdapterFailure:
        return CGEventInputReleaseReason::kAgentCrash;
      case MacosSessionEndReason::kLocked:
      case MacosSessionEndReason::kSleeping:
        return CGEventInputReleaseReason::kDisconnect;
      case MacosSessionEndReason::kShutdown:
        return CGEventInputReleaseReason::kShutdown;
    }
    return CGEventInputReleaseReason::kShutdown;
  }

  CGEventInputAdapter& input_;
  NSPasteboardClipboardAdapter& clipboard_;
  common::DisclosureAdapter& disclosure_;
  MacosVirtualDisplayAdapter& virtual_display_;
  MacosDisclosureBeginGeneration begin_disclosure_;
};

class ProductionReadinessGate final : public MacosSessionReadinessGate {
 public:
  ProductionReadinessGate(MacosPermissionReadiness& permissions,
                          SessionCapabilityProfile profile)
      : permissions_(permissions), profile_(profile) {}

  CapabilityReadiness Constrain(CapabilityReadiness observed) override {
    const ReadinessState adapter_capture = observed.capture;
    const ReadinessState adapter_input = observed.input;
    [[maybe_unused]] const MacosPermissionReadinessSnapshot snapshot =
        permissions_.Probe();
    CapabilityReadiness constrained = permissions_.ApplyTo(observed);
    // TCC evidence only constrains an adapter observation. It can never turn
    // an unavailable adapter into an authority-granting Ready state.
    if (adapter_capture != ReadinessState::kReady) {
      constrained.capture = ReadinessState::kUnavailable;
    }
    if (adapter_input != ReadinessState::kReady) {
      constrained.input = ReadinessState::kUnavailable;
    }
    // The session-type profile is applied last and only ever removes. This is
    // what makes readiness reflect the authenticated session rather than an
    // Aqua probe: at the login window NSPasteboard still answers, so the
    // clipboard adapter reports Ready even though there is no logged-in user
    // whose clipboard it could legitimately be. Reported readiness is what
    // PasteText/CopySelection and control admission consult, so removing it
    // here is the enforcement, not a label.
    if (!profile_.capture) constrained.capture = ReadinessState::kUnavailable;
    if (!profile_.clipboard) {
      constrained.clipboard = ReadinessState::kUnavailable;
    }
    if (!profile_.pointer && !profile_.keyboard) {
      constrained.input = ReadinessState::kUnavailable;
    }
    return constrained;
  }

 private:
  MacosPermissionReadiness& permissions_;
  SessionCapabilityProfile profile_;
};

class StopRelay final {
 public:
  explicit StopRelay(MacosDisclosureStopAllRoutes external)
      : external_(std::move(external)) {}

  void Bind(common::WorkerGeneration generation,
            std::function<void()> stop_session) {
    std::lock_guard lock(mutex_);
    generation_ = generation;
    stop_session_ = std::move(stop_session);
  }

  void Fire(common::WorkerGeneration generation) noexcept {
    std::function<void()> stop_session;
    MacosDisclosureStopAllRoutes external;
    {
      std::lock_guard lock(mutex_);
      if (generation == 0 || generation != generation_)
        return;
      stop_session = stop_session_;
      external = external_;
    }
    // AppKit invokes disclosure failure on the main queue. Session cleanup can
    // synchronously marshal Hide back to that queue, so never block the main
    // queue trying to enter a composition operation that may already be
    // waiting for AppKit. Route authority is revoked first; local cleanup is
    // then handed to a system queue through a weak session callback.
    // Pinned WebRTC/Chromium builds this target with -fno-exceptions. These
    // lifecycle callbacks are therefore required to be non-throwing.
    if (external)
      external(generation);
    if (stop_session) {
      auto task =
          std::make_shared<std::function<void()>>(std::move(stop_session));
      dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (*task)
          (*task)();
      });
    }
  }

 private:
  std::mutex mutex_;
  common::WorkerGeneration generation_ = 0;
  std::function<void()> stop_session_;
  MacosDisclosureStopAllRoutes external_;
};

class OwnedProductionAdapters;

struct AudioActivationState {
  mutable std::mutex mutex;
  bool active = false;
  bool media_started = false;
  bool desired_audio_enabled = false;
  bool audio_in_flight_or_active = false;
  std::uint64_t media_epoch = 0;
  std::uint64_t audio_request_seq = 0;
  std::optional<common::RouteAuthorityIdentity> identity;

  [[nodiscard]] bool ValidateForEnable(
      std::uint64_t expected_media_epoch,
      std::uint64_t expected_audio_seq,
      const std::optional<common::RouteAuthorityIdentity>& expected_identity)
      const noexcept {
    std::lock_guard lock(mutex);
    if (!active || !media_started || !desired_audio_enabled ||
        media_epoch != expected_media_epoch ||
        audio_request_seq != expected_audio_seq) {
      return false;
    }
    if (expected_identity.has_value()) {
      if (!identity.has_value() ||
          identity->request_id != expected_identity->request_id ||
          identity->session_id != expected_identity->session_id ||
          identity->negotiated_capability_binding !=
              expected_identity->negotiated_capability_binding ||
          identity->daemon_generation !=
              expected_identity->daemon_generation ||
          identity->route_generation !=
              expected_identity->route_generation) {
        return false;
      }
    }
    return true;
  }

  void MarkSettled(std::uint64_t expected_media_epoch,
                   std::uint64_t expected_audio_seq,
                   bool succeeded) noexcept {
    std::lock_guard lock(mutex);
    if (media_epoch == expected_media_epoch &&
        audio_request_seq == expected_audio_seq && !succeeded) {
      audio_in_flight_or_active = false;
    }
  }
};

struct PendingAudioNegotiation {
  std::uint64_t media_epoch = 0;
  std::uint64_t audio_seq = 0;
  std::optional<common::RouteAuthorityIdentity> identity;
  bool supports_audio = false;
  std::function<void(bool, std::function<void(bool)>)> set_async;
  std::function<bool(bool)> set_sync;
  std::function<void(bool, std::function<bool()>)> set_transport;
  std::shared_ptr<AudioActivationState> state;
};

}  // namespace

class MacosRemoteDesktopSession::Impl final
    : public std::enable_shared_from_this<MacosRemoteDesktopSession::Impl>,
      private common::TransportSessionAdapter {
 public:
  Impl(MacosRemoteDesktopSessionDependencies dependencies,
       MacosRemoteDesktopSessionEventSink event_sink,
       std::shared_ptr<void> owned = {},
       std::function<void()> on_input_activity = {})
      : owned_(std::move(owned)),
        on_input_activity_(std::move(on_input_activity)),
        dependencies_(dependencies),
        core_(dependencies_.adapters),
        transport_core_(*this, quality_ladder_),
        event_sink_(std::move(event_sink)) {}

  ~Impl() { Stop(); }

  bool Start(const MacosRemoteDesktopStartRequest& request) {
    std::lock_guard lock(mutex_);
    if (core_.state() != SessionState::kIdle || cleaned_ ||
        request.worker_generation == 0 || request.viewers == 0 ||
        request.controllers > request.viewers ||
        request.video.frame_rate == 0 || request.video.bitrate_bps == 0 ||
        !request.authority_now.IsValid() ||
        request.authority_now.unix_ms >
            std::numeric_limits<std::int64_t>::max() -
                common::kTransportMaximumLeaseFutureMs) {
      return false;
    }

    worker_generation_ = request.worker_generation;
    video_ = request.video;
    viewers_ = request.viewers;
    requested_controllers_ = request.controllers;

    if (!dependencies_.lifecycle.BeginGeneration(worker_generation_)) {
      TerminateLocked(Error(TerminalErrorCode::kDisclosureUnavailable,
                            "macOS session generation failed to initialize"),
                      MacosSessionEndReason::kDisclosureLost);
      return false;
    }
    generation_begun_ = true;

    // The local surface is visible before capture/media is admitted. It starts
    // with zero controllers until current Accessibility readiness is known.
    if (!dependencies_.adapters.disclosure.Show(viewers_, 0)) {
      TerminateLocked(Error(TerminalErrorCode::kDisclosureUnavailable,
                            "local remote-desktop disclosure is unavailable"),
                      MacosSessionEndReason::kDisclosureLost);
      return false;
    }

    const std::weak_ptr<Impl> weak = weak_from_this();
    if (!dependencies_.adapters.session_monitor.Start(
            [weak](GraphicalSessionEvent event) {
              if (const auto self = weak.lock())
                self->DispatchLifecycleEvent(event);
            })) {
      TerminateLocked(Error(TerminalErrorCode::kGraphicalSessionEnded,
                            "graphical-session monitoring is unavailable"),
                      MacosSessionEndReason::kGraphicalSessionEnded);
      return false;
    }
    if (core_.state() == SessionState::kTerminal)
      return false;

    CapabilityReadiness observed = ProbeReadinessLocked();
    if (!observed.ViewReady()) {
      TerminateLocked(Error(TerminalErrorCode::kCaptureUnavailable,
                            "macOS view readiness is incomplete"),
                      MacosSessionEndReason::kPermissionLoss);
      return false;
    }

    const auto backend_topology =
        dependencies_.adapters.display.EnumerateTopology();
    if (!backend_topology || !backend_topology->IsValid() ||
        backend_topology->generation != worker_generation_) {
      TerminateLocked(Error(TerminalErrorCode::kCaptureUnavailable,
                            "no valid active-user display topology"),
                      MacosSessionEndReason::kAdapterFailure);
      return false;
    }
    backend_topology_revision_ = backend_topology->revision;
    exposed_topology_ = PublishTopology(*backend_topology);
    selected_display_id_ =
        SelectRequestedDisplay(exposed_topology_, request.preferred_display_id);
    if (selected_display_id_.empty() ||
        !dependencies_.adapters.display.SelectDisplay(selected_display_id_) ||
        !dependencies_.lifecycle.BindInputTopology(exposed_topology_,
                                                   selected_display_id_)) {
      TerminateLocked(Error(TerminalErrorCode::kAdapterFailure,
                            "selected display could not be bound"),
                      MacosSessionEndReason::kAdapterFailure);
      return false;
    }

    const common::TransportSessionMode initial_mode =
        requested_controllers_ > 0 && observed.ControlReady()
            ? common::TransportSessionMode::kControl
            : common::TransportSessionMode::kView;
    common::RouteAuthority authority = request.route_authority.value_or(
        BuildCompatibilityAuthority(request, initial_mode));
    // The daemon authority generation and the local worker process generation
    // are independent fences. IPC authenticates the latter;
    // TransportSessionCore owns the former. Requiring equality makes every real
    // route fail once either lifecycle advances independently.
    if (authority.mode != initial_mode ||
        !transport_core_.Start(std::move(authority), request.authority_now)) {
      if (!cleaned_) {
        TerminateLocked(Error(TerminalErrorCode::kProtocolViolation,
                              "macOS route authority was rejected"),
                        MacosSessionEndReason::kAdapterFailure);
      }
      return false;
    }
    last_transport_time_ = request.authority_now;

    if (!core_.Start(observed, exposed_topology_) || !StartMediaLocked()) {
      TerminateLocked(Error(TerminalErrorCode::kAdapterFailure,
                            "macOS media pipeline failed to start"),
                      MacosSessionEndReason::kAdapterFailure);
      return false;
    }

    EmitLocked(MacosRemoteDesktopSessionEventType::kStartedViewing);
    if (requested_controllers_ > 0 && observed.ControlReady() &&
        (dependencies_.transport == nullptr ||
         transport_core_.control_ready())) {
      if (!SetControlActiveLocked(true, last_transport_time_))
        return false;
    } else if (requested_controllers_ > 0) {
      EmitLocked(MacosRemoteDesktopSessionEventType::kControlDowngraded);
    }
    return core_.state() != SessionState::kTerminal;
  }

  bool RefreshReadiness() {
    std::lock_guard lock(mutex_);
    return RefreshReadinessLocked();
  }

  bool RefreshTopology() { return RefreshTopologyAndRestoreAudio(false); }

  bool SetDisplayMode(std::string_view display_id, common::PixelSize pixels) {
    std::optional<PendingAudioNegotiation> pending_audio;
    {
      std::lock_guard lock(mutex_);
      const common::DisplayTopology* display =
          exposed_topology_.FindDisplay(std::string(display_id));
      if (!ActiveLocked() || display == nullptr ||
          !display->operations.set_mode ||
          !dependencies_.adapters.display.SetMode(display_id, pixels)) {
        return false;
      }
      if (!RefreshTopologyLocked(true, &pending_audio)) {
        return false;
      }
    }
    if (pending_audio.has_value()) {
      StartAudioNegotiationAsync(std::move(*pending_audio), {});
    }
    return true;
  }

  bool SetDisplayScale(std::string_view display_id, double scale) {
    std::optional<PendingAudioNegotiation> pending_audio;
    {
      std::lock_guard lock(mutex_);
      const common::DisplayTopology* display =
          exposed_topology_.FindDisplay(std::string(display_id));
      if (!ActiveLocked() || display == nullptr ||
          !display->operations.set_scale ||
          !dependencies_.adapters.display.SetScale(display_id, scale)) {
        return false;
      }
      if (!RefreshTopologyLocked(true, &pending_audio)) {
        return false;
      }
    }
    if (pending_audio.has_value()) {
      StartAudioNegotiationAsync(std::move(*pending_audio), {});
    }
    return true;
  }

  bool RefreshTopologyAndRestoreAudio(bool require_revision_advance) {
    std::optional<PendingAudioNegotiation> pending_audio;
    {
      std::lock_guard lock(mutex_);
      if (!RefreshTopologyLocked(require_revision_advance, &pending_audio)) {
        return false;
      }
    }
    if (pending_audio.has_value()) {
      StartAudioNegotiationAsync(std::move(*pending_audio), {});
    }
    return true;
  }

  bool RefreshTopologyLocked(
      bool require_revision_advance,
      std::optional<PendingAudioNegotiation>* pending_audio = nullptr) {
    if (!ActiveLocked())
      return false;
    const auto backend_topology =
        dependencies_.adapters.display.EnumerateTopology();
    if (!backend_topology || !backend_topology->IsValid() ||
        backend_topology->generation != worker_generation_ ||
        backend_topology->revision < backend_topology_revision_) {
      TerminateLocked(Error(TerminalErrorCode::kCaptureUnavailable,
                            "display topology became invalid or regressed"),
                      MacosSessionEndReason::kAdapterFailure);
      return false;
    }
    if (backend_topology->revision == backend_topology_revision_ &&
        !require_revision_advance) {
      return true;
    }
    if (backend_topology->revision == backend_topology_revision_) {
      TerminateLocked(Error(TerminalErrorCode::kCaptureUnavailable,
                            "display mutation did not advance topology"),
                      MacosSessionEndReason::kAdapterFailure);
      return false;
    }

    backend_topology_revision_ = backend_topology->revision;
    common::DesktopTopology next = PublishTopology(*backend_topology);
    std::string selected = selected_display_id_;
    if (next.FindDisplay(selected) == nullptr) {
      selected = SelectRequestedDisplay(next, {});
    }
    if (selected.empty() ||
        !dependencies_.adapters.display.SelectDisplay(selected) ||
        !core_.UpdateTopology(next) ||
        !dependencies_.lifecycle.BindInputTopology(next, selected)) {
      TerminateLocked(Error(TerminalErrorCode::kAdapterFailure,
                            "updated display topology could not be bound"),
                      MacosSessionEndReason::kAdapterFailure);
      return false;
    }
    exposed_topology_ = std::move(next);
    selected_display_id_ = std::move(selected);
    if (!RestartMediaLocked(pending_audio)) {
      TerminateLocked(Error(TerminalErrorCode::kAdapterFailure,
                            "media restart after topology change failed"),
                      MacosSessionEndReason::kAdapterFailure);
      return false;
    }
    EmitLocked(MacosRemoteDesktopSessionEventType::kTopologyChanged);
    return true;
  }

  bool SelectDisplay(std::string_view display_id) {
    std::optional<PendingAudioNegotiation> pending_audio;
    {
      std::lock_guard lock(mutex_);
      if (!ActiveLocked() || display_id.empty() ||
          display_id == selected_display_id_) {
        return display_id == selected_display_id_ && ActiveLocked();
      }
      const common::DisplayTopology* display =
          exposed_topology_.FindDisplay(std::string(display_id));
      if (display == nullptr || !display->operations.selectable ||
          !dependencies_.adapters.display.SelectDisplay(display_id)) {
        return false;
      }

      // Monitor selection changes the logical input mapping even when the
      // backend display set is unchanged. Publish a fresh revision rather than
      // reusing encoded geometry or bypassing CGEvent's stale-topology fence.
      common::DesktopTopology selected_topology = exposed_topology_;
      selected_topology.revision = ++published_topology_revision_;
      if (!core_.UpdateTopology(selected_topology) ||
          !dependencies_.lifecycle.BindInputTopology(selected_topology,
                                                     display_id)) {
        TerminateLocked(Error(TerminalErrorCode::kAdapterFailure,
                              "selected monitor input topology was rejected"),
                        MacosSessionEndReason::kAdapterFailure);
        return false;
      }
      exposed_topology_ = std::move(selected_topology);
      selected_display_id_ = std::string(display_id);
      if (!RestartMediaLocked(&pending_audio)) {
        TerminateLocked(Error(TerminalErrorCode::kAdapterFailure,
                              "media restart after monitor selection failed"),
                        MacosSessionEndReason::kAdapterFailure);
        return false;
      }
      EmitLocked(MacosRemoteDesktopSessionEventType::kDisplaySelected);
      EmitLocked(MacosRemoteDesktopSessionEventType::kTopologyChanged);
    }
    if (pending_audio.has_value()) {
      StartAudioNegotiationAsync(std::move(*pending_audio), {});
    }
    return true;
  }

  bool SetControlActive(bool active) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked())
      return false;
    if (active && !RefreshReadinessLocked())
      return false;
    return SetControlActiveLocked(active, last_transport_time_);
  }

  bool SetControlActive(bool active, common::TransportTime now) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked())
      return false;
    if (active && !RefreshReadinessLocked())
      return false;
    return SetControlActiveLocked(active, now);
  }

  bool RenewRouteAuthority(const common::RouteAuthority& authority,
                           common::TransportTime now) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || !transport_core_.RenewLease(authority, now)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    last_transport_time_ = now;
    SyncAudioStateLocked();
    return true;
  }

  bool ApplyModeAuthority(const common::RouteAuthority& authority,
                          common::TransportTime now) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked())
      return false;
    const bool control =
        authority.mode == common::TransportSessionMode::kControl;
    if (control &&
        (!RefreshReadinessLocked() || !core_.readiness().ControlReady())) {
      return false;
    }
    if (!transport_core_.UpdateMode(authority, now)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    requested_controllers_ = control ? 1 : 0;
    const bool activate_control =
        control && (dependencies_.transport == nullptr ||
                    transport_core_.control_ready());
    if (!core_.SetControlActive(activate_control))
      return false;
    const std::uint32_t active_controllers = activate_control ? 1 : 0;
    if (!dependencies_.adapters.disclosure.Show(viewers_,
                                                active_controllers)) {
      TerminateLocked(Error(TerminalErrorCode::kDisclosureUnavailable,
                            "disclosure failed to reflect controller state"),
                      MacosSessionEndReason::kDisclosureLost);
      return false;
    }
    last_transport_time_ = now;
    SyncAudioStateLocked();
    EmitLocked(activate_control
                   ? MacosRemoteDesktopSessionEventType::kControlEnabled
                   : MacosRemoteDesktopSessionEventType::kControlDowngraded);
    return true;
  }

  bool RecordRouteActivity(const common::RouteAuthorityIdentity& identity,
                           common::TransportTime now) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || !transport_core_.RecordActivity(identity, now)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    last_transport_time_ = now;
    return true;
  }

  bool SetQualityPreference(const imcodes::rd::QualityPreference& preference) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || !transport_core_.SetQualityPreference(preference)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    return true;
  }

  [[nodiscard]] bool SupportsAudio() const noexcept {
    return dependencies_.supports_audio && dependencies_.supports_audio();
  }

  void SetAudioEnabledAsync(
      bool enabled,
      std::function<void(bool active)> completion) noexcept {
    const bool audio_supported = SupportsAudio();
    bool active = false;
    std::optional<PendingAudioNegotiation> pending_audio;
    std::function<void(bool, std::function<void(bool)>)> set_async;
    std::function<bool(bool)> set_sync;
    std::function<void(bool, std::function<bool()>)> set_transport;
    {
      std::lock_guard lock(mutex_);
      active = ActiveLocked() && media_started_;
      set_transport = dependencies_.set_transport_audio_enabled;
      if (!active || (enabled && !audio_supported)) {
        if (!enabled || !audio_supported) {
          desired_audio_enabled_ = false;
        }
        ++audio_request_seq_;
        SyncAudioStateLocked(/*audio_in_flight_or_active=*/false);
        FinalizeIfTransportTerminatedLocked();
      } else if (!enabled) {
        desired_audio_enabled_ = false;
        ++audio_request_seq_;
        SyncAudioStateLocked(/*audio_in_flight_or_active=*/false);
        set_async = dependencies_.set_audio_enabled_async;
        set_sync = dependencies_.set_audio_enabled;
      } else {
        desired_audio_enabled_ = true;
        pending_audio = BuildEnableAudioNegotiationLocked();
      }
    }
    if (!active || (enabled && !audio_supported)) {
      if (set_transport) {
        set_transport(false, {});
      }
      if (completion) {
        completion(false);
      }
      return;
    }
    if (!enabled) {
      // OFF disables transport immediately and clears its loopback ring before
      // asynchronously turning OS capture off.
      if (set_transport) {
        set_transport(false, {});
      }
      if (set_async) {
        set_async(false, [completion = std::move(completion)](bool) {
          if (completion) {
            completion(false);
          }
        });
      } else {
        if (set_sync) {
          (void)set_sync(false);
        }
        if (completion) {
          completion(false);
        }
      }
      return;
    }

    StartAudioNegotiationAsync(std::move(*pending_audio), std::move(completion));
  }

  bool TickTransport(common::TransportTime now) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || !transport_core_.Tick(now)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    last_transport_time_ = now;
    return true;
  }

  void ReportTransportFailure() noexcept {
    std::lock_guard lock(mutex_);
    transport_core_.Stop(common::TransportTerminalReason::kAdapterFailure);
    FinalizeIfTransportTerminatedLocked();
  }

  bool AddRemoteIceCandidate(const common::RouteAuthorityIdentity& identity,
                             common::IceCandidate candidate) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.AddRemoteIceCandidate(identity,
                                               std::move(candidate))) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    return true;
  }

  bool NegotiateOffer(std::string_view offer_sdp, std::string* answer_sdp) {
    if (answer_sdp == nullptr)
      return false;

    MacosRemoteDesktopOfferNegotiator negotiator;
    common::TransportCallbackStamp stamp;
    {
      std::lock_guard lock(mutex_);
      const common::RouteAuthority* authority = transport_core_.authority();
      if (!ActiveLocked() || dependencies_.transport == nullptr ||
          !dependencies_.negotiate_offer || authority == nullptr) {
        return false;
      }
      stamp.daemon_generation = authority->identity.daemon_generation;
      stamp.route_generation = authority->identity.route_generation;
      if (!transport_core_.BeginIceRestart(stamp)) {
        return false;
      }
      negotiator = dependencies_.negotiate_offer;
    }

    // Do not hold the session lock while libwebrtc runs the bounded signaling
    // chain. SetLocalDescription may synchronously produce ICE callbacks that
    // must be able to re-enter OnLocalIceCandidate and queue candidates.
    std::string produced;
    if (!negotiator(offer_sdp, &produced))
      return false;

    std::lock_guard lock(mutex_);
    const common::RouteAuthority* authority = transport_core_.authority();
    if (!ActiveLocked() || authority == nullptr ||
        authority->identity.daemon_generation != stamp.daemon_generation ||
        authority->identity.route_generation != stamp.route_generation ||
        !transport_core_.SetRemoteDescriptionReady(stamp) ||
        !transport_core_.SetLocalIceEmissionReady(stamp)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    *answer_sdp = std::move(produced);
    return true;
  }

  bool SetRemoteDescriptionReady(const common::TransportCallbackStamp& stamp) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.SetRemoteDescriptionReady(stamp)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    return true;
  }

  bool OnLocalIceCandidate(const common::TransportCallbackStamp& stamp,
                           common::IceCandidate candidate) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.OnLocalIceCandidate(stamp, std::move(candidate))) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    return true;
  }

  bool SetLocalIceEmissionReady(const common::TransportCallbackStamp& stamp) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.SetLocalIceEmissionReady(stamp)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    return true;
  }

  bool OnPeerConnectionState(const common::TransportCallbackStamp& stamp,
                             common::PeerConnectionState state,
                             common::TransportTime now) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.OnPeerConnectionState(stamp, state, now)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    last_transport_time_ = now;
    if (state == common::PeerConnectionState::kConnected) {
      ForceImmediateKeyframeLocked();
      return TryPromotePendingControlLocked();
    }
    return true;
  }

  bool OnDataChannelState(const common::TransportCallbackStamp& stamp,
                          common::DataChannelKind channel,
                          common::DataChannelState state) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.OnDataChannelState(stamp, channel, state)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    // A Control route starts View-only until the browser-created channels are
    // all open. Promote through the same SessionCore/disclosure path only at
    // that boundary; otherwise the signaling status can claim input before a
    // payload has any authenticated path to the input ledger.
    if (state == common::DataChannelState::kOpen) {
      if (channel == common::DataChannelKind::kControl) {
        ForceImmediateKeyframeLocked();
      }
      return TryPromotePendingControlLocked();
    }
    return true;
  }

  bool OnTransportPath(const common::TransportCallbackStamp& stamp,
                       common::TransportPath path) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.OnTransportPath(stamp, path)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    return true;
  }

  bool UpdateTransportQuality(const common::TransportCallbackStamp& stamp,
                              const common::QualityTarget& target) {
    std::lock_guard lock(mutex_);
    common::QualityTarget effective_target = target;
    if (const auto* const display =
            exposed_topology_.FindDisplay(selected_display_id_);
        display != nullptr && display->encoded_pixels.IsValid()) {
      // Always evaluate the quality ladder against the physical display's
      // native size rather than any downscaled capture/encoder dimension.
      effective_target.source_pixels = display->encoded_pixels;
    }
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.UpdateQualityTarget(stamp, effective_target)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    return true;
  }

  // The worker's periodic sample: this session's own captured-frame count and
  // the bytes upstream accepted, stamped with the live route.
  void SetPrivacyShield(bool shielded) noexcept {
    std::lock_guard lock(mutex_);
    const bool previous =
        privacy_shielded_.exchange(shielded, std::memory_order_acq_rel);
    if (previous != shielded) {
      ++privacy_shield_generation_;
      last_captured_frame_.reset();
      last_captured_epoch_ = 0;
      last_captured_shield_generation_ = 0;
    }
  }
  [[nodiscard]] bool privacy_shielded() const noexcept {
    return privacy_shielded_.load(std::memory_order_acquire);
  }
  [[nodiscard]] std::uint64_t real_frames_encoded() const noexcept {
    return real_frames_encoded_.load(std::memory_order_acquire);
  }
  [[nodiscard]] bool media_active() {
    std::lock_guard lock(mutex_);
    return ActiveLocked() && media_started_;
  }

  bool RecordMediaProgress(std::uint64_t outbound_video_bytes,
                           common::TransportTime now) {
    common::TransportCallbackStamp stamp;
    {
      std::lock_guard lock(mutex_);
      const common::RouteAuthority* authority = transport_core_.authority();
      if (authority == nullptr)
        return false;
      stamp.daemon_generation = authority->identity.daemon_generation;
      stamp.route_generation = authority->identity.route_generation;
    }
    return RecordTransportMediaProgress(
        stamp, captured_frames_.load(std::memory_order_relaxed),
        outbound_video_bytes, now);
  }

  bool RecordTransportMediaProgress(const common::TransportCallbackStamp& stamp,
                                    std::uint64_t source_frames,
                                    std::uint64_t outbound_video_bytes,
                                    common::TransportTime now) {
    std::lock_guard lock(mutex_);
    if (!ActiveLocked() || dependencies_.transport == nullptr ||
        !transport_core_.RecordMediaProgress(stamp, source_frames,
                                             outbound_video_bytes, now)) {
      FinalizeIfTransportTerminatedLocked();
      return false;
    }
    last_transport_time_ = now;
    return true;
  }

  common::InputResult ApplyPointerMove(const common::PointerMove& move) {
    std::lock_guard lock(mutex_);
    const common::InputResult result = core_.ApplyPointerMove(move);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    NotifyInputActivityIfApplied(result);
    return result;
  }

  common::InputResult ApplyKey(const common::KeyTransition& transition) {
    std::lock_guard lock(mutex_);
    const common::InputResult result = core_.ApplyKey(transition);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    NotifyInputActivityIfApplied(result);
    return result;
  }

  common::InputResult ApplyButton(const common::ButtonTransition& transition) {
    std::lock_guard lock(mutex_);
    const common::InputResult result = core_.ApplyButton(transition);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    NotifyInputActivityIfApplied(result);
    return result;
  }

  common::InputResult ClickButton(const common::ButtonTransition& transition) {
    std::lock_guard lock(mutex_);
    const common::InputResult result = core_.ClickButton(transition);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    NotifyInputActivityIfApplied(result);
    return result;
  }

  common::InputResult ApplyWheel(const common::WheelInput& input) {
    std::lock_guard lock(mutex_);
    const common::InputResult result = core_.ApplyWheel(input);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    NotifyInputActivityIfApplied(result);
    return result;
  }

  common::InputResult ApplyText(const common::TextInput& input) {
    std::lock_guard lock(mutex_);
    const common::InputResult result = core_.ApplyText(input);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    NotifyInputActivityIfApplied(result);
    return result;
  }

  void ReleaseController(std::string_view controller_id) noexcept {
    std::lock_guard lock(mutex_);
    core_.ReleaseController(controller_id);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
  }

  common::InputResult ReconcileHeldInput(
      const std::vector<std::string>& keys,
      const std::vector<std::string>& buttons,
      common::InputSequence declaration_sequence) {
    std::lock_guard lock(mutex_);
    const common::InputResult result =
        core_.ReconcileHeldInput(keys, buttons, declaration_sequence);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    return result;
  }

  bool HoldsInput() noexcept {
    std::lock_guard lock(mutex_);
    return core_.HoldsInput();
  }

  bool ReleaseAllControllers() noexcept {
    std::lock_guard lock(mutex_);
    // SetControlActive(false) is the public seam that calls
    // SessionCore::ReleaseAllControllers() and moves the session to kViewing.
    const bool released = core_.SetControlActive(false);
    FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kAdapterFailure);
    return released;
  }

  bool PasteText(std::string_view text) {
    {
      std::lock_guard lock(mutex_);
      if (core_.state() != SessionState::kControlling ||
          core_.readiness().clipboard != ReadinessState::kReady) {
        return false;
      }
    }
    // NSPasteboard operations may wait for a local clipboard change. Do not
    // hold the session mutex while waiting: a lock/user transition must be
    // able to end the generation and invalidate the operation immediately.
    return dependencies_.adapters.clipboard.PasteText(text);
  }

  bool CopySelection(std::string* text) {
    if (text == nullptr) {
      return false;
    }
    {
      std::lock_guard lock(mutex_);
      if (core_.state() != SessionState::kControlling ||
          core_.readiness().clipboard != ReadinessState::kReady) {
        return false;
      }
    }
    // See PasteText(): lifecycle cleanup must be able to cancel this bounded
    // operation through StopSession() while it is in flight.
    return dependencies_.adapters.clipboard.CopySelection(text);
  }

  bool PollRemoteClipboardChange(std::string* text) {
    if (text == nullptr) {
      return false;
    }
    {
      std::lock_guard lock(mutex_);
      if (core_.state() != SessionState::kControlling ||
          core_.readiness().clipboard != ReadinessState::kReady) {
        return false;
      }
    }
    return dependencies_.adapters.clipboard.PollRemoteClipboardChange(text);
  }

  void ResetRemoteClipboardObserver() {
    {
      std::lock_guard lock(mutex_);
      if (core_.state() != SessionState::kControlling) {
        return;
      }
    }
    dependencies_.adapters.clipboard.ResetRemoteClipboardObserver();
  }

  void Stop() noexcept {
    std::lock_guard lock(mutex_);
    TerminateLocked(Error(TerminalErrorCode::kStopped, "session stopped"),
                    MacosSessionEndReason::kShutdown);
  }

  void HandleDisclosureFailure() noexcept {
    std::unique_lock lock(mutex_, std::try_to_lock);
    if (lock.owns_lock()) {
      TerminateLocked(Error(TerminalErrorCode::kDisclosureUnavailable,
                            "local disclosure stopped or failed"),
                      MacosSessionEndReason::kDisclosureLost);
      return;
    }
    DispatchAsync([weak = weak_from_this()]() {
      if (const auto self = weak.lock()) {
        std::lock_guard blocking_lock(self->mutex_);
        self->TerminateLocked(Error(TerminalErrorCode::kDisclosureUnavailable,
                                    "local disclosure stopped or failed"),
                              MacosSessionEndReason::kDisclosureLost);
      }
    });
  }

  SessionState state() const noexcept {
    std::lock_guard lock(mutex_);
    return core_.state();
  }

  CapabilityReadiness readiness() const noexcept {
    std::lock_guard lock(mutex_);
    return core_.readiness();
  }

  std::optional<common::DesktopTopology> topology() const {
    std::lock_guard lock(mutex_);
    if (!exposed_topology_.IsValid())
      return std::nullopt;
    return exposed_topology_;
  }

  std::string selected_display_id() const {
    std::lock_guard lock(mutex_);
    return selected_display_id_;
  }

  TerminalError terminal_error() const {
    std::lock_guard lock(mutex_);
    return core_.terminal_error();
  }

  common::TransportDiagnostics transport_diagnostics() const {
    std::lock_guard lock(mutex_);
    return transport_core_.diagnostics();
  }

  // The encoder adapter answers from its own state; no session lock is needed.
  common::EncoderClass encoder_class() const noexcept {
    return dependencies_.adapters.encoder.ImplementationClass();
  }

  std::uint64_t dropped_frames() const noexcept {
    return dependencies_.adapters.encoder.DroppedFrames();
  }

  common::TransportTerminalReason transport_terminal_reason() const noexcept {
    std::lock_guard lock(mutex_);
    return transport_core_.terminal_reason();
  }

  bool has_transport_adapter() const noexcept {
    return dependencies_.transport != nullptr;
  }

 private:
  static common::RouteAuthority BuildCompatibilityAuthority(
      const MacosRemoteDesktopStartRequest& request,
      common::TransportSessionMode mode) {
    const std::string generation = std::to_string(request.worker_generation);
    return common::RouteAuthority{
        .identity = {.request_id = "macos-local-request-" + generation,
                     .session_id = "macos-local-session-" + generation,
                     .negotiated_capability_binding =
                         "macos-local-composition-v1",
                     .daemon_generation = request.worker_generation,
                     .route_generation = request.worker_generation},
        .expires_at_unix_ms = request.authority_now.unix_ms +
                              common::kTransportMaximumLeaseFutureMs,
        .lease_expires_at_unix_ms = request.authority_now.unix_ms +
                                    common::kTransportMaximumLeaseFutureMs,
        .mode = mode,
        .input_epoch = mode == common::TransportSessionMode::kControl
                           ? std::uint64_t{1}
                           : std::uint64_t{0},
    };
  }

  CapabilityReadiness ProbeReadinessLocked() {
    CapabilityReadiness observed;
    observed.capture = dependencies_.adapters.capture.ProbeReadiness();
    observed.encoder = dependencies_.adapters.encoder.ProbeReadiness();
    observed.input = dependencies_.adapters.input.ProbeReadiness();
    observed.clipboard = dependencies_.adapters.clipboard.ProbeReadiness();
    observed.display = dependencies_.adapters.display.ProbeReadiness();
    observed.disclosure = dependencies_.adapters.disclosure.ProbeReadiness();
    observed.graphical_session =
        dependencies_.adapters.session_monitor.ProbeReadiness();
    if (observed.display != ReadinessState::kReady) {
      observed.capture = ReadinessState::kUnavailable;
    }
    CapabilityReadiness constrained =
        dependencies_.readiness_gate.Constrain(observed);
    // A caller-supplied gate is also remove-only.
    if (observed.capture != ReadinessState::kReady)
      constrained.capture = ReadinessState::kUnavailable;
    if (observed.encoder != ReadinessState::kReady)
      constrained.encoder = ReadinessState::kUnavailable;
    if (observed.input != ReadinessState::kReady)
      constrained.input = ReadinessState::kUnavailable;
    if (observed.clipboard != ReadinessState::kReady)
      constrained.clipboard = ReadinessState::kUnavailable;
    if (observed.display != ReadinessState::kReady)
      constrained.display = ReadinessState::kUnavailable;
    if (observed.disclosure != ReadinessState::kReady)
      constrained.disclosure = ReadinessState::kUnavailable;
    if (observed.graphical_session != ReadinessState::kReady)
      constrained.graphical_session = ReadinessState::kUnavailable;
    return constrained;
  }

  bool RefreshReadinessLocked() {
    if (!ActiveLocked())
      return false;
    const SessionState previous_state = core_.state();
    CapabilityReadiness next = ProbeReadinessLocked();
    if (next.input == ReadinessState::kReady &&
        core_.readiness().input != ReadinessState::kReady &&
        !dependencies_.lifecycle.BindInputTopology(exposed_topology_,
                                                   selected_display_id_)) {
      next.input = ReadinessState::kUnavailable;
    }
    if (!core_.UpdateReadiness(next)) {
      FinalizeIfCoreTerminatedLocked(MacosSessionEndReason::kPermissionLoss);
      return false;
    }
    if (previous_state == SessionState::kControlling &&
        core_.state() == SessionState::kViewing) {
      return SetControlActiveLocked(false, last_transport_time_);
    }
    return true;
  }

  [[nodiscard]] bool TransportChannelsReadyLocked() const noexcept {
    return transport_core_.started() && !transport_core_.terminal() &&
           transport_core_.peer_state() ==
               common::PeerConnectionState::kConnected &&
           transport_core_.required_channels_ready();
  }

  bool TryPromotePendingControlLocked() {
    if (requested_controllers_ == 0 || !transport_core_.control_ready() ||
        core_.state() != SessionState::kViewing) {
      return true;
    }
    if (!RefreshReadinessLocked()) {
      return false;
    }
    if (!core_.readiness().ControlReady()) {
      // Preserve confirmed server transport authority (mode/epoch) so lease
      // renewals keep matching while local control stays truthfully disabled.
      return true;
    }
    return SetControlActiveLocked(true, last_transport_time_);
  }

  bool SetControlActiveLocked(bool active, common::TransportTime now) {
    if (active &&
        (requested_controllers_ == 0 || !core_.readiness().ControlReady())) {
      return false;
    }
    if (active && dependencies_.transport != nullptr &&
        !TransportChannelsReadyLocked()) {
      return false;
    }
    const common::RouteAuthority* current = transport_core_.authority();
    if (current == nullptr)
      return false;
    const common::TransportSessionMode next_mode =
        active ? common::TransportSessionMode::kControl
               : common::TransportSessionMode::kView;
    if (current->mode != next_mode) {
      if (current->input_epoch == std::numeric_limits<std::uint64_t>::max()) {
        TerminateLocked(Error(TerminalErrorCode::kProtocolViolation,
                              "macOS input authority epoch overflowed"),
                        MacosSessionEndReason::kAdapterFailure);
        return false;
      }
      common::RouteAuthority update = *current;
      update.mode = next_mode;
      ++update.input_epoch;
      if (!transport_core_.UpdateMode(update, now)) {
        FinalizeIfTransportTerminatedLocked();
        return false;
      }
      last_transport_time_ = now;
    }
    if ((active || core_.state() != SessionState::kViewing) &&
        !core_.SetControlActive(active)) {
      return false;
    }
    const std::uint32_t controllers = active ? requested_controllers_ : 0;
    if (!dependencies_.adapters.disclosure.Show(viewers_, controllers)) {
      TerminateLocked(Error(TerminalErrorCode::kDisclosureUnavailable,
                            "disclosure failed to reflect controller state"),
                      MacosSessionEndReason::kDisclosureLost);
      return false;
    }
    EmitLocked(active ? MacosRemoteDesktopSessionEventType::kControlEnabled
                      : MacosRemoteDesktopSessionEventType::kControlDowngraded);
    return true;
  }

  common::DesktopTopology PublishTopology(
      const common::DesktopTopology& backend_topology) {
    common::DesktopTopology published = backend_topology;
    published.revision = ++published_topology_revision_;
    return published;
  }

  static std::string SelectRequestedDisplay(
      const common::DesktopTopology& topology,
      std::string_view preferred_display_id) {
    if (!preferred_display_id.empty() &&
        topology.FindDisplay(std::string(preferred_display_id)) != nullptr) {
      return std::string(preferred_display_id);
    }
    return topology.displays.empty() ? std::string{}
                                     : topology.displays.front().display_id;
  }

  bool StartMediaLocked() {
    if (cleaned_ || terminating_async_)
      return false;
    consecutive_encode_failures_ = 0;
    consecutive_submit_failures_ = 0;
    const common::DisplayTopology* display =
        exposed_topology_.FindDisplay(selected_display_id_);
    if (display == nullptr)
      return false;
    // Every media start is a fresh sender generation. The sender refuses a
    // generation it has already started -- so that a late completion from a
    // stopped stream can never count against its successor -- and this used to
    // pass the worker generation, which never changes within one worker: the
    // first start worked and every restart failed. Switching monitors (or any
    // topology change) therefore ended the session (node m3, two displays).
    const std::uint64_t epoch = ++media_epoch_;
    if (!dependencies_.media_sender.Start(
            epoch, display->encoded_pixels, video_.profile)) {
      return false;
    }
    common::EncoderConfiguration encoder_configuration{
        .encoded_pixels = display->encoded_pixels,
        .frame_rate = video_.frame_rate,
        .bitrate_bps = video_.bitrate_bps,
        .profile = video_.profile,
        // A capture that scales in the compositor is the macOS 12 CGDisplayStream
        // path, where the encoder may be Apple's software one: keep the picture
        // current rather than smooth. Every other capture keeps the old
        // behaviour.
        .latency_first = dependencies_.adapters.capture.SupportsOutputSize(),
    };
    const std::weak_ptr<Impl> weak = weak_from_this();
    if (!dependencies_.adapters.encoder.Configure(
            encoder_configuration,
            [weak, epoch](common::H264AccessUnit access_unit) {
              if (const auto self = weak.lock())
                self->OnAccessUnit(epoch, std::move(access_unit));
            })) {
      dependencies_.media_sender.Stop();
      return false;
    }
    // Feed the capture in the format the encoder prefers; a capture that cannot
    // convert keeps delivering BGRA, which every encoder accepts.
    if (!dependencies_.adapters.capture.SetPixelFormat(
            dependencies_.adapters.encoder.PreferredInputFormat())) {
      (void)dependencies_.adapters.capture.SetPixelFormat(
          common::PixelFormat::kBgra8888);
    }
    (void)dependencies_.adapters.capture.SetFrameRate(
        encoder_configuration.frame_rate);
    if (!dependencies_.adapters.capture.Start(
            *display, [weak, epoch](common::CapturedFrame frame) {
              if (const auto self = weak.lock())
                self->OnCapturedFrame(epoch, std::move(frame));
            })) {
      dependencies_.adapters.encoder.Stop();
      dependencies_.media_sender.Stop();
      return false;
    }
    media_started_ = true;
    SyncAudioStateLocked();
    return true;
  }

  bool RestartMediaLocked(
      std::optional<PendingAudioNegotiation>* pending_audio = nullptr) {
    StopMediaLocked();
    if (!StartMediaLocked()) {
      return false;
    }
    if (desired_audio_enabled_ && ActiveLocked() && media_started_ &&
        pending_audio != nullptr) {
      *pending_audio = BuildEnableAudioNegotiationLocked();
    }
    return true;
  }

  bool EncodeFrameLocked(common::CapturedFrame frame, bool force_keyframe) {
    // Consume the pending keyframe flag BEFORE Encode() so a synchronous
    // OnAccessUnit callback setting force_next_keyframe_ = true during
    // Encode() is preserved, while a failed Encode() restores it.
    const bool request_keyframe = force_keyframe || force_next_keyframe_;
    force_next_keyframe_ = false;
    if (dependencies_.adapters.encoder.Encode(std::move(frame),
                                              request_keyframe)) {
      consecutive_encode_failures_ = 0;
      return true;
    }
    if (request_keyframe) {
      force_next_keyframe_ = true;
    }
    return false;
  }

  void ForceImmediateKeyframeLocked() noexcept {
    force_next_keyframe_ = true;
    if (!ActiveLocked() || !media_started_ ||
        privacy_shielded_.load(std::memory_order_acquire) ||
        !last_captured_frame_.has_value() ||
        last_captured_epoch_ != media_epoch_ ||
        last_captured_shield_generation_ != privacy_shield_generation_) {
      return;
    }
    const common::DisplayTopology* display =
        exposed_topology_.FindDisplay(selected_display_id_);
    const std::optional<common::PixelSize> capture_size =
        dependencies_.adapters.capture.OutputSize();
    const common::PixelSize expected_size =
        capture_size.has_value()
            ? *capture_size
            : (display != nullptr ? display->encoded_pixels
                                  : common::PixelSize{});
    if (display == nullptr || !last_captured_frame_->IsValid() ||
        last_captured_frame_->encoded_pixels.width != expected_size.width ||
        last_captured_frame_->encoded_pixels.height != expected_size.height) {
      return;
    }
    common::CapturedFrame replay = *last_captured_frame_;
    replay.capture_time_us = ++last_captured_timestamp_us_;
    (void)EncodeFrameLocked(std::move(replay), /*force_keyframe=*/true);
  }

  void StopMediaLocked() noexcept {
    ++media_epoch_;
    ++audio_request_seq_;
    media_started_ = false;
    force_next_keyframe_ = false;
    consecutive_encode_failures_ = 0;
    consecutive_submit_failures_ = 0;
    last_captured_frame_.reset();
    last_captured_epoch_ = 0;
    last_captured_shield_generation_ = 0;
    SyncAudioStateLocked(/*audio_in_flight_or_active=*/false);
    if (dependencies_.set_transport_audio_enabled) {
      dependencies_.set_transport_audio_enabled(false, {});
    }
    dependencies_.adapters.capture.Stop();
    dependencies_.adapters.encoder.Stop();
    dependencies_.media_sender.Stop();
  }

  void OnCapturedFrame(std::uint64_t epoch, common::CapturedFrame frame) {
    // Stop() can wait for an Apple callback queue. Never let a late media
    // callback wait on the composition mutex while terminal cleanup waits for
    // that same queue; a busy composition simply drops the bounded frame.
    std::unique_lock lock(mutex_, std::try_to_lock);
    if (!lock.owns_lock() || !ActiveLocked() || epoch != media_epoch_ ||
        !media_started_ || terminating_async_) {
      return;
    }
    captured_frames_.fetch_add(1, std::memory_order_relaxed);
    const common::DisplayTopology* display =
        exposed_topology_.FindDisplay(selected_display_id_);
    // A frame that does not match the selected display is dropped, not fatal.
    // The capture surface changes size transiently -- the display sleeping
    // behind the lock screen, a mode switch before topology catches up -- and
    // ending a live session over one such frame took every locked-Mac session
    // down within milliseconds of connecting.
    //
    // A capture that scales in the compositor delivers frames at the size it
    // was last asked for (SetOutputSize) instead of the display's native size,
    // so that is the size to expect; for every other capture OutputSize() is
    // empty and the rule is unchanged.
    const std::optional<common::PixelSize> capture_size =
        dependencies_.adapters.capture.OutputSize();
    const common::PixelSize expected_size =
        capture_size.has_value()
            ? *capture_size
            : (display != nullptr ? display->encoded_pixels : common::PixelSize{});
    if (display == nullptr || !frame.IsValid() ||
        frame.encoded_pixels.width != expected_size.width ||
        frame.encoded_pixels.height != expected_size.height) {
      if (!reported_frame_mismatch_) {
        reported_frame_mismatch_ = true;
        std::fprintf(stderr,
                     "macos_remote_desktop_session_frame_dropped reason=%s "
                     "frame=%ux%u display=%ux%u\n",
                     display == nullptr ? "no_display"
                     : !frame.IsValid() ? "invalid_frame"
                                        : "size_mismatch",
                     frame.encoded_pixels.width, frame.encoded_pixels.height,
                     display != nullptr ? display->encoded_pixels.width : 0U,
                     display != nullptr ? display->encoded_pixels.height : 0U);
      }
      return;
    }
    // Management privacy: while the owner handles a secret on this Mac, no
    // real pixel may reach any viewer. Only unshielded frames from the active
    // shield generation are cached so replay can never cross a shield boundary
    // or satisfy post-release freshness without a genuinely new capture.
    const bool shielded = privacy_shielded_.load(std::memory_order_acquire);
    if (frame.capture_time_us <= last_captured_timestamp_us_) {
      frame.capture_time_us = last_captured_timestamp_us_ + 1;
    }
    last_captured_timestamp_us_ = frame.capture_time_us;
    if (shielded) {
      last_captured_frame_.reset();
      last_captured_epoch_ = 0;
      last_captured_shield_generation_ = 0;
      frame = ShieldFrameLike(frame);
    } else {
      last_captured_frame_ = frame;
      last_captured_epoch_ = epoch;
      last_captured_shield_generation_ = privacy_shield_generation_;
    }
    if (EncodeFrameLocked(std::move(frame), /*force_keyframe=*/false)) {
      if (!shielded)
        real_frames_encoded_.fetch_add(1, std::memory_order_release);
      return;
    }
    // The encoder refuses a frame under backpressure or while it rebuilds its
    // session; the next frame retries. Only a sustained run -- about two
    // seconds at the capture cadence -- means the encoder is actually gone.
    if (++consecutive_encode_failures_ == 1) {
      std::fprintf(stderr, "macos_remote_desktop_session_encode_refused\n");
    }
    if (consecutive_encode_failures_ >= kMaximumConsecutiveEncodeFailures) {
      ScheduleTerminateFromCallbackLocked(
          Error(TerminalErrorCode::kEncoderUnavailable,
                "captured frames could not be encoded"),
          MacosSessionEndReason::kAdapterFailure);
    }
  }

  void OnAccessUnit(std::uint64_t epoch, common::H264AccessUnit access_unit) {
    std::unique_lock lock(mutex_, std::try_to_lock);
    if (!lock.owns_lock() || !ActiveLocked() || epoch != media_epoch_ ||
        !media_started_ || terminating_async_) {
      return;
    }
    if (!access_unit.IsValid() ||
        !dependencies_.media_sender.Submit(epoch, std::move(access_unit))) {
      // Transient backpressure or out-of-order/stale presentation timestamps
      // recover by dropping the unit and requesting a keyframe. Never invoke
      // TerminateLocked / encoder.Stop synchronously on VideoToolbox's
      // compressionQueue, which self-deadlocks VTCompressionSessionCompleteFrames.
      force_next_keyframe_ = true;
      if (++consecutive_submit_failures_ == 1) {
        std::fprintf(stderr, "macos_remote_desktop_session_submit_refused\n");
      }
      if (consecutive_submit_failures_ >= kMaximumConsecutiveSubmitFailures) {
        ScheduleTerminateFromCallbackLocked(
            Error(TerminalErrorCode::kEncoderUnavailable,
                  "encoded frame sender rejected access unit"),
            MacosSessionEndReason::kAdapterFailure);
      }
      return;
    }
    consecutive_submit_failures_ = 0;
  }

  void DispatchLifecycleEvent(GraphicalSessionEvent event) {
    std::unique_lock lock(mutex_, std::try_to_lock);
    if (lock.owns_lock()) {
      OnLifecycleEventLocked(event);
      return;
    }
    DispatchAsync([weak = weak_from_this(), event]() {
      if (const auto self = weak.lock()) {
        std::lock_guard blocking_lock(self->mutex_);
        self->OnLifecycleEventLocked(event);
      }
    });
  }

  void OnLifecycleEventLocked(GraphicalSessionEvent event) {
    if (cleaned_)
      return;
    EmitLocked(MacosRemoteDesktopSessionEventType::kLifecycleBoundary, event);
    switch (event) {
      case GraphicalSessionEvent::kLocked:
        // A locked screen is still this user's session, and it is exactly when
        // remote access matters most: the person needs to see the lock screen
        // and type the password. Ending the session here made a Mac unreachable
        // the moment it locked. The boundary above is still emitted so the host
        // knows; sleep, a user switch and the session ending stay terminal.
        break;
      case GraphicalSessionEvent::kUserChanged:
        TerminateLocked(Error(TerminalErrorCode::kGraphicalSessionEnded,
                              "active graphical user changed"),
                        MacosSessionEndReason::kUserChanged);
        break;
      case GraphicalSessionEvent::kSleeping:
        TerminateLocked(Error(TerminalErrorCode::kGraphicalSessionEnded,
                              "graphical session is sleeping"),
                        MacosSessionEndReason::kSleeping);
        break;
      case GraphicalSessionEvent::kEnded:
        TerminateLocked(Error(TerminalErrorCode::kGraphicalSessionEnded,
                              "graphical session ended"),
                        MacosSessionEndReason::kGraphicalSessionEnded);
        break;
      case GraphicalSessionEvent::kReady:
      case GraphicalSessionEvent::kUnlocked:
      case GraphicalSessionEvent::kWoke:
        // Nothing to do: an unlock continues the same session, and a terminal
        // authority generation is never revived by a later event.
        break;
    }
  }

  static void DispatchAsync(std::function<void()> callback) {
    if (!callback)
      return;
    auto task = std::make_shared<std::function<void()>>(std::move(callback));
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      if (*task)
        (*task)();
    });
  }

  bool StartTransport(const common::RouteAuthority& authority) override {
    if (dependencies_.transport == nullptr) {
      // Compatibility mode owns route lifetime and cleanup only. The encoded
      // sender remains the sole existing media seam; no PeerConnection or
      // DataChannel is fabricated here.
      return authority.identity.daemon_generation == worker_generation_;
    }
    return dependencies_.transport->StartTransport(authority);
  }

  bool AddRemoteIceCandidate(const common::IceCandidate& candidate) override {
    if (dependencies_.transport == nullptr)
      return false;
    return dependencies_.transport->AddRemoteIceCandidate(candidate);
  }

  bool EmitLocalIceCandidate(const common::IceCandidate& candidate) override {
    if (dependencies_.transport == nullptr)
      return false;
    return dependencies_.transport->EmitLocalIceCandidate(candidate);
  }

  bool ApplyQuality(const common::QualitySelection& selection) override {
    if (dependencies_.transport == nullptr)
      return false;
    // A quality target is congestion-control advice. If the encoder cannot
    // take it right now -- libwebrtc issues its first rate update before
    // capture has started VideoToolbox -- the stream keeps its current
    // settings and the next target tries again. Ending a working session over
    // advice would be worse than a stale bitrate.
    if (dependencies_.apply_quality)
      (void)dependencies_.apply_quality(selection);
    // Same for the send-rate bounds: congestion control keeps running on the
    // previous ones.
    (void)dependencies_.transport->ApplyQuality(selection);
    return true;
  }

  void ReleaseControlAuthority(const common::RouteAuthorityIdentity& identity,
                               std::uint64_t input_epoch) noexcept override {
    // The common transport core owns the ordering: input authority is revoked
    // before channels and transport. SessionCore remains the physical-input
    // ledger owner, so this call releases CGEvent state idempotently before
    // channel closure. SessionCore's terminal safety release may repeat it.
    if (core_.state() == SessionState::kControlling) {
      core_.SetControlActive(false);
    }
    if (dependencies_.transport != nullptr) {
      dependencies_.transport->ReleaseControlAuthority(identity, input_epoch);
    }
  }

  void CloseDataChannel(common::DataChannelKind channel) noexcept override {
    if (dependencies_.transport != nullptr) {
      dependencies_.transport->CloseDataChannel(channel);
    }
  }

  void CloseTransport() noexcept override {
    if (dependencies_.transport != nullptr) {
      dependencies_.transport->CloseTransport();
    }
  }

  void PublishDiagnostics(
      const common::TransportDiagnostics& diagnostics) noexcept override {
    if (dependencies_.transport != nullptr) {
      dependencies_.transport->PublishDiagnostics(diagnostics);
    }
  }

  void OnTerminal(common::TransportTerminalReason reason) noexcept override {
    if (dependencies_.transport != nullptr) {
      dependencies_.transport->OnTerminal(reason);
    }
    if (terminating_locally_ || cleaned_)
      return;
    TerminateLocked(TransportError(reason),
                    reason == common::TransportTerminalReason::kStopped
                        ? MacosSessionEndReason::kShutdown
                        : MacosSessionEndReason::kAdapterFailure);
  }

  bool ActiveLocked() const noexcept {
    return core_.state() == SessionState::kViewing ||
           core_.state() == SessionState::kControlling;
  }

  void FinalizeIfCoreTerminatedLocked(MacosSessionEndReason reason) noexcept {
    if (core_.state() == SessionState::kTerminal) {
      terminating_locally_ = true;
      transport_core_.Stop(common::TransportTerminalReason::kAdapterFailure);
      terminating_locally_ = false;
      FinalizeTerminalLocked(reason);
    }
  }

  void FinalizeIfTransportTerminatedLocked() noexcept {
    if (transport_core_.terminal() && !cleaned_) {
      TerminateLocked(TransportError(transport_core_.terminal_reason()),
                      transport_core_.terminal_reason() ==
                              common::TransportTerminalReason::kStopped
                          ? MacosSessionEndReason::kShutdown
                          : MacosSessionEndReason::kAdapterFailure);
    }
  }

  void ScheduleTerminateFromCallbackLocked(
      TerminalError error, MacosSessionEndReason reason) noexcept {
    if (cleaned_ || terminating_async_)
      return;
    terminating_async_ = true;
    ++media_epoch_;
    media_started_ = false;
    DispatchAsync([weak = weak_from_this(), error = std::move(error),
                   reason]() mutable {
      if (const auto self = weak.lock()) {
        std::lock_guard blocking_lock(self->mutex_);
        self->TerminateLocked(std::move(error), reason);
      }
    });
  }

  void TerminateLocked(TerminalError error,
                       MacosSessionEndReason reason) noexcept {
    if (cleaned_)
      return;
    terminating_locally_ = true;
    transport_core_.Stop(
        reason == MacosSessionEndReason::kShutdown
            ? common::TransportTerminalReason::kStopped
            : common::TransportTerminalReason::kAdapterFailure);
    terminating_locally_ = false;
    core_.Stop(std::move(error));
    FinalizeTerminalLocked(reason);
  }

  [[nodiscard]] bool ValidateAudioActivation(
      std::uint64_t expected_media_epoch,
      std::uint64_t expected_audio_seq,
      const std::optional<common::RouteAuthorityIdentity>& expected_identity)
      const noexcept {
    return audio_state_->ValidateForEnable(
        expected_media_epoch, expected_audio_seq, expected_identity);
  }

  void SyncAudioStateLocked(
      std::optional<bool> override_in_flight = std::nullopt) noexcept {
    std::lock_guard lock(audio_state_->mutex);
    audio_state_->active = ActiveLocked() && !cleaned_;
    audio_state_->media_started = media_started_;
    audio_state_->desired_audio_enabled = desired_audio_enabled_;
    if (override_in_flight.has_value()) {
      audio_state_->audio_in_flight_or_active = *override_in_flight;
    }
    audio_state_->media_epoch = media_epoch_;
    audio_state_->audio_request_seq = audio_request_seq_;
    if (const common::RouteAuthority* authority = transport_core_.authority()) {
      audio_state_->identity = authority->identity;
    } else {
      audio_state_->identity.reset();
    }
  }

  PendingAudioNegotiation BuildEnableAudioNegotiationLocked() noexcept {
    bool already_pending_on_epoch = false;
    {
      std::lock_guard lock(audio_state_->mutex);
      already_pending_on_epoch =
          audio_state_->audio_in_flight_or_active &&
          audio_state_->desired_audio_enabled &&
          audio_state_->media_epoch == media_epoch_;
    }
    if (!already_pending_on_epoch) {
      ++audio_request_seq_;
    }
    SyncAudioStateLocked(/*audio_in_flight_or_active=*/true);
    PendingAudioNegotiation pending;
    pending.media_epoch = media_epoch_;
    pending.audio_seq = audio_request_seq_;
    if (const common::RouteAuthority* authority = transport_core_.authority()) {
      pending.identity = authority->identity;
    }
    pending.supports_audio =
        !dependencies_.supports_audio || dependencies_.supports_audio();
    pending.set_async = dependencies_.set_audio_enabled_async;
    pending.set_sync = dependencies_.set_audio_enabled;
    pending.set_transport = dependencies_.set_transport_audio_enabled;
    pending.state = audio_state_;
    return pending;
  }

  static void StartAudioNegotiationAsync(
      PendingAudioNegotiation pending,
      std::function<void(bool active)> completion) noexcept {
    if (!pending.supports_audio || (!pending.set_async && !pending.set_sync)) {
      pending.state->MarkSettled(pending.media_epoch, pending.audio_seq, false);
      if (pending.set_transport) {
        pending.set_transport(false, {});
      }
      if (completion) {
        completion(false);
      }
      return;
    }

    auto settle = [state = std::move(pending.state),
                   epoch = pending.media_epoch,
                   seq = pending.audio_seq,
                   identity = std::move(pending.identity),
                   set_transport = std::move(pending.set_transport),
                   completion = std::move(completion)](bool capture_ok) mutable {
      const bool still_valid =
          capture_ok && state->ValidateForEnable(epoch, seq, identity);
      if (!still_valid) {
        state->MarkSettled(epoch, seq, false);
        // Side-effect-free cancellation: stale completions must never turn
        // capture OFF over a newer ON or overwrite transport state.
        if (completion) {
          completion(false);
        }
        return;
      }
      if (set_transport) {
        set_transport(true, [state, epoch, seq, identity]() {
          return state->ValidateForEnable(epoch, seq, identity);
        });
      }
      if (completion) {
        completion(true);
      }
    };

    if (pending.set_async) {
      pending.set_async(true, std::move(settle));
    } else {
      const bool ok = pending.set_sync(true);
      settle(ok);
    }
  }

  void FinalizeTerminalLocked(MacosSessionEndReason reason) noexcept {
    if (cleaned_)
      return;
    cleaned_ = true;
    desired_audio_enabled_ = false;
    ++media_epoch_;
    ++audio_request_seq_;
    media_started_ = false;
    force_next_keyframe_ = false;
    last_captured_frame_.reset();
    last_captured_epoch_ = 0;
    last_captured_shield_generation_ = 0;
    SyncAudioStateLocked(/*audio_in_flight_or_active=*/false);
    dependencies_.media_sender.Stop();
    if (dependencies_.set_transport_audio_enabled) {
      dependencies_.set_transport_audio_enabled(false, {});
    }
    if (generation_begun_) {
      dependencies_.lifecycle.EndGeneration(reason);
      generation_begun_ = false;
    }
    EmitLocked(MacosRemoteDesktopSessionEventType::kTerminal,
               GraphicalSessionEvent::kEnded, core_.terminal_error());
  }

  void EmitLocked(
      MacosRemoteDesktopSessionEventType type,
      GraphicalSessionEvent lifecycle = GraphicalSessionEvent::kReady,
      TerminalError error = {}) noexcept {
    if (!event_sink_)
      return;
    MacosRemoteDesktopSessionEvent event{
        .type = type,
        .lifecycle_event = lifecycle,
        .topology_revision = exposed_topology_.revision,
        .display_id = selected_display_id_,
        .terminal_error = std::move(error),
    };
    // Observability callbacks never own session authority or cleanup and must
    // not throw across the pinned -fno-exceptions boundary.
    event_sink_(event);
  }

  void NotifyInputActivityIfApplied(common::InputResult result) noexcept {
    if (result == common::InputResult::kApplied && on_input_activity_) {
      on_input_activity_();
    }
  }

  // Owned adapters precede SessionCore so the core is destroyed first.
  std::shared_ptr<void> owned_;
  std::function<void()> on_input_activity_;
  MacosRemoteDesktopSessionDependencies dependencies_;
  common::SessionCore core_;
  MacosSessionQualityLadder quality_ladder_;
  common::TransportSessionCore transport_core_;
  MacosRemoteDesktopSessionEventSink event_sink_;
  mutable std::recursive_mutex mutex_;
  common::WorkerGeneration worker_generation_ = 0;
  common::TopologyRevision backend_topology_revision_ = 0;
  common::TopologyRevision published_topology_revision_ = 0;
  common::DesktopTopology exposed_topology_;
  std::string selected_display_id_;
  MacosRemoteDesktopVideoConfiguration video_;
  std::uint32_t viewers_ = 0;
  std::uint32_t requested_controllers_ = 0;
  std::uint64_t media_epoch_ = 0;
  std::uint64_t audio_request_seq_ = 0;
  bool desired_audio_enabled_ = false;
  std::shared_ptr<AudioActivationState> audio_state_ =
      std::make_shared<AudioActivationState>();
  common::TransportTime last_transport_time_;
  bool generation_begun_ = false;
  bool media_started_ = false;
  bool force_next_keyframe_ = false;
  bool terminating_locally_ = false;
  std::optional<common::CapturedFrame> last_captured_frame_;
  std::uint64_t last_captured_epoch_ = 0;
  std::uint64_t last_captured_shield_generation_ = 0;
  std::int64_t last_captured_timestamp_us_ = 0;
  std::uint64_t privacy_shield_generation_ = 0;
  std::atomic<std::uint64_t> captured_frames_{0};
  std::atomic<bool> privacy_shielded_{false};
  std::atomic<std::uint64_t> real_frames_encoded_{0};
  // One reusable opaque frame per capture size; frames share its storage.
  std::shared_ptr<const common::FrameStorage> shield_storage_;
  common::PixelSize shield_pixels_{};

  class ShieldStorage final : public common::FrameStorage {
   public:
    explicit ShieldStorage(std::vector<std::byte> bytes)
        : bytes_(std::move(bytes)) {}
    [[nodiscard]] const std::byte* data() const noexcept override {
      return bytes_.data();
    }
    [[nodiscard]] std::size_t size() const noexcept override {
      return bytes_.size();
    }

   private:
    std::vector<std::byte> bytes_;
  };

  // The same flat brand surface Windows shows (#0F1724), at the captured size
  // so the encoder and viewer layout are unchanged while shielded.
  common::CapturedFrame ShieldFrameLike(const common::CapturedFrame& real) {
    const common::PixelSize pixels = real.encoded_pixels;
    if (shield_storage_ == nullptr || shield_pixels_.width != pixels.width ||
        shield_pixels_.height != pixels.height) {
      const std::size_t count =
          static_cast<std::size_t>(pixels.width) * pixels.height;
      std::vector<std::byte> bytes(count * 4);
      for (std::size_t i = 0; i < count; ++i) {
        bytes[i * 4] = std::byte{0x24};      // B
        bytes[i * 4 + 1] = std::byte{0x17};  // G
        bytes[i * 4 + 2] = std::byte{0x0F};  // R
        bytes[i * 4 + 3] = std::byte{0xFF};  // A
      }
      shield_storage_ = std::make_shared<ShieldStorage>(std::move(bytes));
      shield_pixels_ = pixels;
    }
    common::CapturedFrame shield;
    shield.encoded_pixels = pixels;
    shield.pixel_format = common::PixelFormat::kBgra8888;
    shield.row_bytes = pixels.width * 4;
    shield.capture_time_us = real.capture_time_us;
    shield.color_primaries = real.color_primaries;
    shield.storage = shield_storage_;
    return shield;
  }
  static constexpr std::uint32_t kMaximumConsecutiveEncodeFailures = 60;
  static constexpr std::uint32_t kMaximumConsecutiveSubmitFailures = 60;
  std::uint32_t consecutive_encode_failures_ = 0;
  std::uint32_t consecutive_submit_failures_ = 0;
  bool reported_frame_mismatch_ = false;
  bool terminating_async_ = false;
  bool cleaned_ = false;
};

namespace {

class OwnedProductionAdapters final {
 public:
  OwnedProductionAdapters(
      MacosRemoteDesktopProductionConfiguration configuration,
      std::shared_ptr<StopRelay> stop_relay)
      : capture_(configuration.worker_generation,
                 configuration.capture_backend != nullptr
                     ? std::move(configuration.capture_backend)
                     : CreateAppleScreenCaptureKitBackend(),
                 configuration.capture_limits),
        // The production chain must NOT construct the Apple backend directly.
        // That backend owns a CGVirtualDisplay in THIS process, and this
        // process is not the display's lifetime — a worker crash would strand
        // the display, and release-to-remove was measured not to remove on
        // macOS 26.x. Display ownership belongs to the resident signed helper,
        // so production injects a helper-backed backend and a null injection is
        // a refusal rather than a silent fallback to the in-process path.
        virtual_display_(
            capture_, std::move(configuration.virtual_display_backend),
            {.worker_generation = configuration.worker_generation,
             .serial_number = MacosVirtualDisplaySerialForGeneration(
                 configuration.worker_generation)},
            [this] {
              return capture_.LastError().code ==
                     CaptureErrorCode::kNoPresentableDisplay;
            }),
        encoder_(configuration.encoder_policy, configuration.encoder_limits),
        raw_encoder_(configuration.raw_video),
        switching_encoder_(encoder_, raw_encoder_, configuration.raw_video),
        raw_enabled_(configuration.raw_video != nullptr),
        input_(configuration.worker_generation),
        clipboard_(configuration.request_copy
                       ? std::move(configuration.request_copy)
                       : [this](std::uint64_t deadline) {
                           return input_.EmitClipboardShortcut("KeyC", deadline);
                         },
                   configuration.request_paste
                       ? std::move(configuration.request_paste)
                       : [this](std::uint64_t deadline) {
                           return input_.EmitClipboardShortcut("KeyV", deadline);
                         },
                   configuration.clipboard_options),
        local_disclosure_(
            [stop_relay](std::uint64_t generation) {
              stop_relay->Fire(generation);
            },
            configuration.disclosure_options),
        disclosure_(
            configuration.disclosure != nullptr
                ? *configuration.disclosure
                : static_cast<common::DisclosureAdapter&>(local_disclosure_)),
        uses_local_disclosure_(configuration.disclosure == nullptr),
        permissions_(configuration.worker_generation),
        sender_(std::move(configuration.pinned_libwebrtc_sender_backend)),
        lifecycle_(
            input_,
            clipboard_,
            disclosure_,
            virtual_display_,
            configuration.begin_disclosure
                ? std::move(configuration.begin_disclosure)
                : (configuration.disclosure == nullptr
                       ? MacosDisclosureBeginGeneration(
                             [this](common::WorkerGeneration generation) {
                               return local_disclosure_.BeginSession(
                                   generation);
                             })
                       : MacosDisclosureBeginGeneration{})),
        readiness_(permissions_,
                   CapabilityProfileFor(configuration.session_type)),
        transport_(configuration.transport),
        negotiate_offer_(std::move(configuration.negotiate_offer)),
        session_type_(configuration.session_type),
        audio_buffer_(std::move(configuration.audio_buffer)),
        set_transport_audio_enabled_(
            std::move(configuration.set_transport_audio_enabled)) {
    // A reconfiguration the encoder makes on its own (the speed governor
    // stepping the size) must carry the capture along, exactly like one the
    // quality ladder asks for.
    encoder_view().SetConfigurationObserver(
        [this] { RetargetCaptureToEncoder(); });
    MacosRemoteDesktopSessionDependencies dummy_audio_deps{
        .adapters = {capture_, encoder_view(), input_, clipboard_,
                     virtual_display_, disclosure_, monitor_},
        .media_sender = sender_,
        .lifecycle = lifecycle_,
        .readiness_gate = readiness_,
    };
    ConfigureProductionAudioDependencies(
        session_type_, capture_, audio_buffer_, set_transport_audio_enabled_,
        &dummy_audio_deps);
  }

  MacosRemoteDesktopSessionDependencies Dependencies() {
    MacosRemoteDesktopSessionDependencies deps{
        .adapters = {capture_, encoder_view(), input_, clipboard_,
                     virtual_display_,
                     disclosure_, monitor_},
        .media_sender = sender_,
        .lifecycle = lifecycle_,
        .readiness_gate = readiness_,
        .transport = transport_,
        .negotiate_offer = negotiate_offer_,
        .apply_quality =
            [this](const common::QualitySelection& selection) {
              const bool applied = encoder_view().ReconfigureFromQualitySelection(
                  imcodes::rd::QualitySelection{
                      selection.preset_id.c_str(),
                      static_cast<int>(selection.encoded_pixels.width),
                      static_cast<int>(selection.encoded_pixels.height),
                      static_cast<int>(selection.frame_rate),
                      selection.bitrate_bps,
                  });
              RetargetCaptureToEncoder();
              return applied;
            },
    };
    ConfigureProductionAudioDependencies(
        session_type_, capture_, nullptr, set_transport_audio_enabled_, &deps);
    return deps;
  }

  void NotifyInputActivity() noexcept {
    if (uses_local_disclosure_) {
      local_disclosure_.NotifyInputActivity();
    }
  }

 private:
  // Asks a capture that can scale in the compositor (CGDisplayStream) to
  // deliver frames at the size the encoder is now configured for, so the worker
  // no longer copies and resamples a native-size frame on the CPU for every
  // frame it sends. A no-op for ScreenCaptureKit, whose adapter reports no
  // output-size support. Never blocks: the adapter switches in the background.
  void RetargetCaptureToEncoder() {
    if (const auto configuration = encoder_view().Configuration()) {
      (void)capture_.SetFrameRate(configuration->frame_rate);
      if (capture_.SupportsOutputSize()) {
        (void)capture_.SetOutputSize(configuration->encoded_pixels);
      }
    }
  }

  ScreenCaptureKitAdapter capture_;
  MacosVirtualDisplayAdapter virtual_display_;
  // The encoder the session talks to: the VideoToolbox one itself, or -- when
  // the route carries a raw-frame rendezvous -- the switch that sends frames to
  // libvpx instead once the transport negotiated VP9/VP8.
  ReconfigurableEncoder& encoder_view() {
    return raw_enabled_ ? static_cast<ReconfigurableEncoder&>(switching_encoder_)
                        : static_cast<ReconfigurableEncoder&>(encoder_);
  }

  VideoToolboxH264Encoder encoder_;
  RawFrameEncoderAdapter raw_encoder_;
  CodecSwitchingEncoderAdapter switching_encoder_;
  const bool raw_enabled_;
  CGEventInputAdapter input_;
  NSPasteboardClipboardAdapter clipboard_;
  MacosLocalDisclosureAdapter local_disclosure_;
  common::DisclosureAdapter& disclosure_;
  const bool uses_local_disclosure_;
  MacosSessionMonitor monitor_;
  MacosPermissionReadiness permissions_;
  H264BridgeMediaSender sender_;
  ProductionLifecycle lifecycle_;
  ProductionReadinessGate readiness_;
  common::TransportSessionAdapter* transport_ = nullptr;
  MacosRemoteDesktopOfferNegotiator negotiate_offer_;
  std::string session_type_;
  std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buffer_;
  std::function<void(bool, std::function<bool()>)> set_transport_audio_enabled_;
};

}  // namespace

MacosRemoteDesktopSession::MacosRemoteDesktopSession(
    MacosRemoteDesktopSessionDependencies dependencies,
    MacosRemoteDesktopSessionEventSink event_sink)
    : impl_(std::make_shared<Impl>(dependencies, std::move(event_sink))) {}

MacosRemoteDesktopSession::MacosRemoteDesktopSession(std::shared_ptr<Impl> impl)
    : impl_(std::move(impl)) {}

MacosRemoteDesktopSession::~MacosRemoteDesktopSession() {
  if (impl_)
    impl_->Stop();
}

std::unique_ptr<MacosRemoteDesktopSession>
MacosRemoteDesktopSession::CreateWithPinnedLibwebrtcSender(
    MacosRemoteDesktopProductionConfiguration configuration,
    MacosRemoteDesktopSessionEventSink event_sink) {
  if (configuration.worker_generation == 0 ||
      !configuration.pinned_libwebrtc_sender_backend) {
    return nullptr;
  }
  // An unrecognized session type has an all-false profile, so it could never
  // capture; refusing here says so at composition instead of producing a
  // session that can do nothing.
  if (configuration.session_type != kSessionTypeAqua &&
      configuration.session_type != kSessionTypeLoginWindow) {
    return nullptr;
  }
  // A LoginWindow session must arrive with the backend its running release
  // needs already chosen. Composing one without it would silently construct the
  // ordinary Aqua ScreenCaptureKit backend -- which below 14.4 cannot see the
  // login window at all, and above it would still mean the version decision was
  // never made. Refusing is the only answer that cannot become a fake success.
  if (configuration.session_type == kSessionTypeLoginWindow &&
      configuration.capture_backend == nullptr) {
    return nullptr;
  }
  const common::WorkerGeneration generation = configuration.worker_generation;
  auto stop_relay =
      std::make_shared<StopRelay>(std::move(configuration.stop_all_routes));
  auto owned = std::make_shared<OwnedProductionAdapters>(
      std::move(configuration), stop_relay);
  const MacosRemoteDesktopSessionDependencies dependencies =
      owned->Dependencies();
  const std::weak_ptr<OwnedProductionAdapters> weak_owned = owned;
  auto impl = std::make_shared<Impl>(
      dependencies, std::move(event_sink), owned,
      [weak_owned]() {
        if (const auto adapters = weak_owned.lock()) {
          adapters->NotifyInputActivity();
        }
      });
  const std::weak_ptr<Impl> weak = impl;
  stop_relay->Bind(generation, [weak]() {
    if (const auto self = weak.lock())
      self->HandleDisclosureFailure();
  });
  return std::unique_ptr<MacosRemoteDesktopSession>(
      new MacosRemoteDesktopSession(std::move(impl)));
}

bool MacosRemoteDesktopSession::Start(
    const MacosRemoteDesktopStartRequest& request) {
  return impl_->Start(request);
}

bool MacosRemoteDesktopSession::RefreshReadiness() {
  return impl_->RefreshReadiness();
}

bool MacosRemoteDesktopSession::RefreshTopology() {
  return impl_->RefreshTopology();
}

bool MacosRemoteDesktopSession::SelectDisplay(std::string_view display_id) {
  return impl_->SelectDisplay(display_id);
}

bool MacosRemoteDesktopSession::SetDisplayMode(
    std::string_view display_id, common::PixelSize pixels) {
  return impl_->SetDisplayMode(display_id, pixels);
}

bool MacosRemoteDesktopSession::SetDisplayScale(std::string_view display_id,
                                                double scale) {
  return impl_->SetDisplayScale(display_id, scale);
}

bool MacosRemoteDesktopSession::SetControlActive(bool active) {
  return impl_->SetControlActive(active);
}

bool MacosRemoteDesktopSession::SetControlActive(bool active,
                                                 common::TransportTime now) {
  return impl_->SetControlActive(active, now);
}

bool MacosRemoteDesktopSession::RenewRouteAuthority(
    const common::RouteAuthority& authority,
    common::TransportTime now) {
  return impl_->RenewRouteAuthority(authority, now);
}

bool MacosRemoteDesktopSession::ApplyModeAuthority(
    const common::RouteAuthority& authority,
    common::TransportTime now) {
  return impl_->ApplyModeAuthority(authority, now);
}

bool MacosRemoteDesktopSession::SetQualityPreference(
    const imcodes::rd::QualityPreference& preference) {
  return impl_->SetQualityPreference(preference);
}

bool MacosRemoteDesktopSession::SupportsAudio() const noexcept {
  return impl_->SupportsAudio();
}

void MacosRemoteDesktopSession::SetAudioEnabledAsync(
    bool enabled,
    std::function<void(bool active)> completion) noexcept {
  impl_->SetAudioEnabledAsync(enabled, std::move(completion));
}

void DispatchSetAudioControl(
    MacosRemoteDesktopSession& session,
    std::optional<bool> enabled,
    std::function<void(bool active)> on_settled) {
  if (!enabled.has_value()) {
    if (on_settled) {
      on_settled(false);
    }
    return;
  }
  session.SetAudioEnabledAsync(*enabled, std::move(on_settled));
}

void ConfigureProductionAudioDependencies(
    std::string_view session_type,
    ScreenCaptureKitAdapter& capture,
    std::shared_ptr<imcodes::rd::AudioLoopbackBuffer> audio_buffer,
    std::function<void(bool, std::function<bool()>)> set_transport_audio_enabled,
    MacosRemoteDesktopSessionDependencies* dependencies) {
  if (dependencies == nullptr) return;
  const bool allow_audio = session_type == kSessionTypeAqua &&
                           CapabilityProfileFor(session_type).system_audio;
  if (!allow_audio) {
    dependencies->supports_audio = []() { return false; };
    dependencies->set_audio_enabled_async =
        [](bool, std::function<void(bool)> completion) {
          if (completion) {
            completion(false);
          }
        };
    dependencies->set_transport_audio_enabled = {};
    return;
  }
  if (audio_buffer != nullptr) {
    capture.SetAudioBuffer(std::move(audio_buffer));
  }
  dependencies->supports_audio = [&capture]() {
    return capture.SupportsAudio();
  };
  dependencies->set_audio_enabled_async =
      [&capture](bool enabled, std::function<void(bool)> completion) {
        capture.SetAudioEnabledAsync(enabled, std::move(completion));
      };
  dependencies->set_transport_audio_enabled =
      std::move(set_transport_audio_enabled);
}

bool MacosRemoteDesktopSession::RecordRouteActivity(
    const common::RouteAuthorityIdentity& identity,
    common::TransportTime now) {
  return impl_->RecordRouteActivity(identity, now);
}

bool MacosRemoteDesktopSession::TickTransport(common::TransportTime now) {
  return impl_->TickTransport(now);
}

void MacosRemoteDesktopSession::ReportTransportFailure() noexcept {
  impl_->ReportTransportFailure();
}

bool MacosRemoteDesktopSession::AddRemoteIceCandidate(
    const common::RouteAuthorityIdentity& identity,
    common::IceCandidate candidate) {
  return impl_->AddRemoteIceCandidate(identity, std::move(candidate));
}

bool MacosRemoteDesktopSession::NegotiateOffer(std::string_view offer_sdp,
                                               std::string* answer_sdp) {
  return impl_->NegotiateOffer(offer_sdp, answer_sdp);
}

bool MacosRemoteDesktopSession::SetRemoteDescriptionReady(
    const common::TransportCallbackStamp& stamp) {
  return impl_->SetRemoteDescriptionReady(stamp);
}

bool MacosRemoteDesktopSession::OnLocalIceCandidate(
    const common::TransportCallbackStamp& stamp,
    common::IceCandidate candidate) {
  return impl_->OnLocalIceCandidate(stamp, std::move(candidate));
}

bool MacosRemoteDesktopSession::SetLocalIceEmissionReady(
    const common::TransportCallbackStamp& stamp) {
  return impl_->SetLocalIceEmissionReady(stamp);
}

bool MacosRemoteDesktopSession::OnPeerConnectionState(
    const common::TransportCallbackStamp& stamp,
    common::PeerConnectionState state,
    common::TransportTime now) {
  return impl_->OnPeerConnectionState(stamp, state, now);
}

bool MacosRemoteDesktopSession::OnDataChannelState(
    const common::TransportCallbackStamp& stamp,
    common::DataChannelKind channel,
    common::DataChannelState state) {
  return impl_->OnDataChannelState(stamp, channel, state);
}

bool MacosRemoteDesktopSession::OnTransportPath(
    const common::TransportCallbackStamp& stamp,
    common::TransportPath path) {
  return impl_->OnTransportPath(stamp, path);
}

bool MacosRemoteDesktopSession::UpdateTransportQuality(
    const common::TransportCallbackStamp& stamp,
    const common::QualityTarget& target) {
  return impl_->UpdateTransportQuality(stamp, target);
}

void MacosRemoteDesktopSession::SetPrivacyShield(bool shielded) noexcept {
  impl_->SetPrivacyShield(shielded);
}

bool MacosRemoteDesktopSession::privacy_shielded() const noexcept {
  return impl_->privacy_shielded();
}

std::uint64_t MacosRemoteDesktopSession::real_frames_encoded() const noexcept {
  return impl_->real_frames_encoded();
}

bool MacosRemoteDesktopSession::media_active() {
  return impl_->media_active();
}

bool MacosRemoteDesktopSession::RecordMediaProgress(
    std::uint64_t outbound_video_bytes,
    common::TransportTime now) {
  return impl_->RecordMediaProgress(outbound_video_bytes, now);
}

bool MacosRemoteDesktopSession::RecordTransportMediaProgress(
    const common::TransportCallbackStamp& stamp,
    std::uint64_t source_frames,
    std::uint64_t outbound_video_bytes,
    common::TransportTime now) {
  return impl_->RecordTransportMediaProgress(stamp, source_frames,
                                             outbound_video_bytes, now);
}

common::InputResult MacosRemoteDesktopSession::ApplyPointerMove(
    const common::PointerMove& move) {
  return impl_->ApplyPointerMove(move);
}

common::InputResult MacosRemoteDesktopSession::ApplyKey(
    const common::KeyTransition& transition) {
  return impl_->ApplyKey(transition);
}

common::InputResult MacosRemoteDesktopSession::ApplyButton(
    const common::ButtonTransition& transition) {
  return impl_->ApplyButton(transition);
}

common::InputResult MacosRemoteDesktopSession::ClickButton(
    const common::ButtonTransition& transition) {
  return impl_->ClickButton(transition);
}

common::InputResult MacosRemoteDesktopSession::ApplyWheel(
    const common::WheelInput& input) {
  return impl_->ApplyWheel(input);
}

common::InputResult MacosRemoteDesktopSession::ApplyText(
    const common::TextInput& input) {
  return impl_->ApplyText(input);
}

void MacosRemoteDesktopSession::ReleaseController(
    std::string_view controller_id) noexcept {
  impl_->ReleaseController(controller_id);
}

common::InputResult MacosRemoteDesktopSession::ReconcileHeldInput(
    const std::vector<std::string>& keys, const std::vector<std::string>& buttons,
    common::InputSequence declaration_sequence) {
  return impl_->ReconcileHeldInput(keys, buttons, declaration_sequence);
}

bool MacosRemoteDesktopSession::HoldsInput() const noexcept {
  return impl_->HoldsInput();
}

bool MacosRemoteDesktopSession::ReleaseAllControllers() noexcept {
  return impl_->ReleaseAllControllers();
}

bool MacosRemoteDesktopSession::PasteText(std::string_view text) {
  return impl_->PasteText(text);
}

bool MacosRemoteDesktopSession::CopySelection(std::string* text) {
  return impl_->CopySelection(text);
}

bool MacosRemoteDesktopSession::PollRemoteClipboardChange(std::string* text) {
  return impl_->PollRemoteClipboardChange(text);
}

void MacosRemoteDesktopSession::ResetRemoteClipboardObserver() {
  impl_->ResetRemoteClipboardObserver();
}

void MacosRemoteDesktopSession::Stop() noexcept {
  impl_->Stop();
}

common::SessionState MacosRemoteDesktopSession::state() const noexcept {
  return impl_->state();
}

common::CapabilityReadiness MacosRemoteDesktopSession::readiness()
    const noexcept {
  return impl_->readiness();
}

std::optional<common::DesktopTopology> MacosRemoteDesktopSession::topology()
    const {
  return impl_->topology();
}

std::string MacosRemoteDesktopSession::selected_display_id() const {
  return impl_->selected_display_id();
}

common::TerminalError MacosRemoteDesktopSession::terminal_error() const {
  return impl_->terminal_error();
}

common::EncoderClass MacosRemoteDesktopSession::encoder_class() const noexcept {
  return impl_->encoder_class();
}

std::uint64_t MacosRemoteDesktopSession::dropped_frames() const noexcept {
  return impl_->dropped_frames();
}

common::TransportDiagnostics MacosRemoteDesktopSession::transport_diagnostics()
    const {
  return impl_->transport_diagnostics();
}

common::TransportTerminalReason
MacosRemoteDesktopSession::transport_terminal_reason() const noexcept {
  return impl_->transport_terminal_reason();
}

bool MacosRemoteDesktopSession::has_transport_adapter() const noexcept {
  return impl_->has_transport_adapter();
}

}  // namespace imcodes::remote_desktop::macos
