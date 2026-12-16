#include <cstdlib>
#include <iostream>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "signaling_types.h"
#include "transport_session_core.h"

namespace common = imcodes::remote_desktop::common;

namespace {

void Require(bool condition, std::string_view message) {
  if (condition) return;
  std::cerr << "remote-desktop common transport failure: " << message << '\n';
  std::exit(1);
}

const char* ChannelName(common::DataChannelKind channel) {
  switch (channel) {
    case common::DataChannelKind::kControl:
      return "control";
    case common::DataChannelKind::kKeyboard:
      return "keyboard";
    case common::DataChannelKind::kPointer:
      return "pointer";
  }
  return "invalid";
}

class FakeQualityLadder final : public common::QualityLadder {
 public:
  common::QualitySelection Select(
      const common::QualityTarget& target) const noexcept override {
    return common::QualitySelection{
        target.preference.max_height == 2160 ? "ultra" : "bounded",
        target.source_pixels,
        static_cast<std::uint32_t>(
            target.preference.max_fps == 0 ? 240 : target.preference.max_fps),
        target.bitrate_bps,
        0,
        !reject_quality &&
            (target.preference.minimum_bitrate_bps == 0 ||
             target.bitrate_bps >= target.preference.minimum_bitrate_bps),
    };
  }

  bool reject_quality = false;
};

class FakeTransportAdapter final : public common::TransportSessionAdapter {
 public:
  bool StartTransport(const common::RouteAuthority& authority) override {
    ++start_count;
    started_authority = authority;
    events.push_back("start");
    return start_result;
  }

  bool AddRemoteIceCandidate(const common::IceCandidate& candidate) override {
    remote_ice.push_back(candidate);
    events.push_back("remote-ice");
    return remote_ice_result;
  }

  bool EmitLocalIceCandidate(const common::IceCandidate& candidate) override {
    local_ice.push_back(candidate);
    events.push_back("local-ice");
    return local_ice_result;
  }

  bool ApplyQuality(const common::QualitySelection& selection) override {
    qualities.push_back(selection);
    events.push_back("quality");
    return quality_result;
  }

  void ReleaseControlAuthority(const common::RouteAuthorityIdentity&,
                               std::uint64_t input_epoch) noexcept override {
    released_epochs.push_back(input_epoch);
    events.push_back("release");
  }

  void CloseDataChannel(common::DataChannelKind channel) noexcept override {
    events.push_back(std::string("close:") + ChannelName(channel));
  }

  void CloseTransport() noexcept override {
    ++close_transport_count;
    events.push_back("close:transport");
  }

  void PublishDiagnostics(
      const common::TransportDiagnostics& diagnostics) noexcept override {
    published_diagnostics.push_back(diagnostics);
  }

  void OnTerminal(common::TransportTerminalReason reason) noexcept override {
    ++terminal_count;
    terminal_reason = reason;
    events.push_back("terminal");
  }

  bool start_result = true;
  bool remote_ice_result = true;
  bool local_ice_result = true;
  bool quality_result = true;
  int start_count = 0;
  int close_transport_count = 0;
  int terminal_count = 0;
  common::TransportTerminalReason terminal_reason =
      common::TransportTerminalReason::kNone;
  common::RouteAuthority started_authority;
  std::vector<common::IceCandidate> remote_ice;
  std::vector<common::IceCandidate> local_ice;
  std::vector<common::QualitySelection> qualities;
  std::vector<std::uint64_t> released_epochs;
  std::vector<common::TransportDiagnostics> published_diagnostics;
  std::vector<std::string> events;
};

common::TransportSessionLimits Limits() {
  common::TransportSessionLimits limits;
  limits.maximum_remote_ice_candidates = 2;
  limits.maximum_local_ice_candidates = 2;
  limits.maximum_lease_future_ms = 10'000;
  limits.idle_timeout_ms = 1'000;
  limits.media_stall_timeout_ms = 100;
  return limits;
}

common::RouteAuthority Authority(
    common::TransportSessionMode mode = common::TransportSessionMode::kControl,
    std::uint64_t input_epoch = 7,
    std::int64_t lease_expires_at_unix_ms = 5'000,
    std::int64_t expires_at_unix_ms = 9'000) {
  return common::RouteAuthority{
      common::RouteAuthorityIdentity{
          "request_1234567890",
          "session_1234567890",
          "negotiated_binding_1234567890",
          41,
          9,
      },
      expires_at_unix_ms,
      lease_expires_at_unix_ms,
      mode,
      input_epoch,
  };
}

common::TransportTime At(std::int64_t unix_ms, std::int64_t monotonic_ms) {
  return common::TransportTime{unix_ms, monotonic_ms};
}

common::TransportCallbackStamp Stamp(
    common::WorkerGeneration daemon_generation = 41,
    std::uint64_t route_generation = 9) {
  return common::TransportCallbackStamp{daemon_generation, route_generation};
}

common::IceCandidate Candidate(std::string suffix) {
  return common::IceCandidate{"0", "candidate:" + std::move(suffix)};
}

std::vector<std::string> CleanupEvents(const std::vector<std::string>& events) {
  std::vector<std::string> result;
  for (const std::string& event : events) {
    if (event == "release" || event.starts_with("close:") ||
        event == "terminal") {
      result.push_back(event);
    }
  }
  return result;
}

}  // namespace

int main() {
  FakeQualityLadder ladder;

  {
    imcodes::rd::Authority current;
    current.expires_at_ms = 9'000;
    current.lease_expires_at_ms = 5'000;
    current.daemon_generation = 41;
    current.route_generation = 9;

    imcodes::rd::Authority incremental;
    incremental.lease_expires_at_ms = 6'000;
    const imcodes::rd::Authority bound =
        imcodes::rd::BindOmittedAuthorityFields(current, incremental);
    Require(bound.expires_at_ms == 9'000 &&
                bound.lease_expires_at_ms == 6'000 &&
                bound.daemon_generation == 41 &&
                bound.route_generation == 9,
            "incremental authority inherits only omitted route fields");

    incremental.expires_at_ms = 9'001;
    incremental.daemon_generation = 42;
    incremental.route_generation = 10;
    const imcodes::rd::Authority attempted_change =
        imcodes::rd::BindOmittedAuthorityFields(current, incremental);
    Require(attempted_change.expires_at_ms == 9'001 &&
                attempted_change.daemon_generation == 42 &&
                attempted_change.route_generation == 10,
            "incremental authority never overwrites explicit route changes");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionLimits unbounded = Limits();
    unbounded.maximum_remote_ice_candidates =
        common::kTransportMaximumIceCandidates + 1;
    common::TransportSessionCore core(adapter, ladder, unbounded);
    Require(!core.Start(Authority(), At(0, 0)) && adapter.start_count == 0,
            "caller limits cannot exceed the compiled hard bounds");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)),
            "a valid bounded authority starts the transport");
    const std::int64_t original_lease =
        core.authority()->lease_expires_at_unix_ms;

    common::RouteAuthority stale_generation = Authority();
    stale_generation.identity.daemon_generation++;
    stale_generation.lease_expires_at_unix_ms = 6'000;
    Require(!core.RenewLease(stale_generation, At(100, 100)) &&
                core.authority()->lease_expires_at_unix_ms == original_lease,
            "stale generation renewal cannot extend route authority");

    common::RouteAuthority stale_renewal = Authority();
    stale_renewal.lease_expires_at_unix_ms = original_lease;
    Require(!core.RenewLease(stale_renewal, At(100, 101)),
            "non-increasing renewal is rejected");

    common::RouteAuthority renewal = Authority();
    renewal.lease_expires_at_unix_ms = 6'000;
    Require(core.RenewLease(renewal, At(100, 102)) &&
                core.authority()->lease_expires_at_unix_ms == 6'000,
            "matching increasing renewal extends the lease");

    // The signed LEASE wire envelope deliberately does not carry expiresAt:
    // that immutable deadline was bound by PREPARE and a renewal must not be
    // able to replace it.  The native parser therefore represents the omitted
    // field as zero.  The first real Server renewal arrives after 15 seconds;
    // rejecting that zero as a changed deadline made every healthy Windows
    // session terminate as protocol_error at that exact boundary.
    common::RouteAuthority wire_renewal = renewal;
    wire_renewal.expires_at_unix_ms = 0;
    wire_renewal.lease_expires_at_unix_ms = 7'000;
    Require(core.RenewLease(wire_renewal, At(100, 103)) &&
                core.authority()->expires_at_unix_ms == 9'000 &&
                core.authority()->lease_expires_at_unix_ms == 7'000,
            "lease wire omission inherits the bound absolute route expiry");

    common::RouteAuthority changed_absolute_expiry = renewal;
    changed_absolute_expiry.expires_at_unix_ms++;
    changed_absolute_expiry.lease_expires_at_unix_ms = 8'000;
    Require(!core.RenewLease(changed_absolute_expiry, At(100, 104)) &&
                core.authority()->expires_at_unix_ms == 9'000 &&
                core.authority()->lease_expires_at_unix_ms == 7'000,
            "renewal cannot mutate the bound absolute route expiry");

    common::RouteAuthority beyond_absolute_expiry = renewal;
    beyond_absolute_expiry.lease_expires_at_unix_ms = 9'001;
    Require(!core.RenewLease(beyond_absolute_expiry, At(100, 105)) &&
                core.authority()->lease_expires_at_unix_ms == 7'000,
            "renewal lease cannot outlive absolute route authority");

    common::RouteAuthority changed_binding = renewal;
    changed_binding.identity.negotiated_capability_binding =
        "other_binding_1234567890";
    changed_binding.lease_expires_at_unix_ms = 8'000;
    Require(!core.RenewLease(changed_binding, At(100, 106)) &&
                core.authority()->lease_expires_at_unix_ms == 7'000,
            "negotiated capability binding fences renewal authority");

    Require(!core.OnPeerConnectionState(Stamp(40, 9),
                                        common::PeerConnectionState::kConnected,
                                        At(100, 106)) &&
                core.peer_state() == common::PeerConnectionState::kNew,
            "stale callback generation cannot connect a replacement route");

    common::RouteAuthority expired_renewal = renewal;
    expired_renewal.lease_expires_at_unix_ms = 8'000;
    Require(!core.RenewLease(expired_renewal, At(7'000, 107)) &&
                core.authority()->lease_expires_at_unix_ms == 7'000,
            "expired authority cannot be revived by a late renewal");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    common::RouteAuthority invalid = Authority();
    invalid.expires_at_unix_ms = invalid.lease_expires_at_unix_ms - 1;
    Require(!core.Start(invalid, At(0, 0)) && adapter.start_count == 0,
            "absolute authority expiry cannot precede its renewable lease");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(
        core.Start(Authority(), At(0, 0)) &&
            core.peer_state() == common::PeerConnectionState::kNew &&
            core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kNew, At(1, 1)) &&
            core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnecting, At(2, 2)) &&
            core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(3, 3)),
        "first libwebrtc callback may report new before connecting and "
        "connected");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)) &&
                core.OnPeerConnectionState(
                    Stamp(), common::PeerConnectionState::kConnected,
                    At(1, 1)),
            "recoverable failure transport starts connected");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kFailed, At(2, 2)) &&
                !core.terminal() && adapter.close_transport_count == 0 &&
                adapter.released_epochs == std::vector<std::uint64_t>{7},
            "failed peer releases input but stays alive for ICE restart");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnecting,
                At(3, 3)) &&
                core.OnPeerConnectionState(
                    Stamp(), common::PeerConnectionState::kConnected,
                    At(4, 4)) &&
                !core.terminal(),
            "failed peer can recover in place through connecting");
    Require(!core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kClosed, At(5, 5)) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kPeerFailed,
            "an explicit peer close remains terminal after recovery");
  }

  {
    // libwebrtc's own sequence when a host network change forms new
    // candidate pairs on a failed, previously-writable transport under
    // continual gathering (observed live on a Docker host).
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)) &&
                core.OnPeerConnectionState(
                    Stamp(), common::PeerConnectionState::kConnected,
                    At(1, 1)) &&
                core.OnPeerConnectionState(
                    Stamp(), common::PeerConnectionState::kFailed, At(2, 2)),
            "network-change transport reaches failed");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kDisconnected,
                At(3, 3)) &&
                !core.terminal() && adapter.close_transport_count == 0,
            "failed peer that re-forms candidate pairs reports disconnected "
            "without ending the route");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(4, 4)) &&
                !core.terminal(),
            "disconnected-after-failure peer can still recover in place");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)) &&
                core.OnPeerConnectionState(
                    Stamp(), common::PeerConnectionState::kConnected,
                    At(1, 1)) &&
                core.OnPeerConnectionState(
                    Stamp(), common::PeerConnectionState::kFailed, At(2, 2)),
            "failed-regression transport reaches failed");
    Require(!core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kNew, At(3, 3)) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kProtocolViolation,
            "a failed peer still cannot regress to new");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "ICE test transport starts");
    Require(
        core.AddRemoteIceCandidate(Authority().identity, Candidate("r1")) &&
            core.AddRemoteIceCandidate(Authority().identity, Candidate("r2")) &&
            core.pending_remote_ice() == 2 && adapter.remote_ice.empty(),
        "remote ICE remains bounded before remote description");
    Require(core.SetRemoteDescriptionReady(Stamp()) &&
                core.pending_remote_ice() == 0 &&
                adapter.remote_ice.size() == 2 &&
                adapter.remote_ice[0].candidate == "candidate:r1" &&
                adapter.remote_ice[1].candidate == "candidate:r2",
            "remote ICE flushes FIFO through the transport adapter");

    Require(core.OnLocalIceCandidate(Stamp(), Candidate("l1")) &&
                core.OnLocalIceCandidate(Stamp(), Candidate("l2")) &&
                core.pending_local_ice() == 2 && adapter.local_ice.empty(),
            "local ICE remains bounded before signaling emission is ready");
    Require(core.SetLocalIceEmissionReady(Stamp()) &&
                core.pending_local_ice() == 0 &&
                adapter.local_ice.size() == 2 &&
                adapter.local_ice[0].candidate == "candidate:l1" &&
                adapter.local_ice[1].candidate == "candidate:l2",
            "local ICE flushes FIFO through the signaling adapter");

    // A later offer is a fresh ICE generation on the same logical route. Its
    // candidate budget and pending queues must not inherit the prior offer's
    // state, or a healthy shared viewer eventually trips protocol_error after
    // enough bounded restarts.
    Require(core.BeginIceRestart(Stamp()) &&
                core.pending_remote_ice() == 0 &&
                core.pending_local_ice() == 0,
            "ICE restart clears the superseded generation queues");
    Require(core.AddRemoteIceCandidate(Authority().identity,
                                       Candidate("r3")) &&
                core.AddRemoteIceCandidate(Authority().identity,
                                           Candidate("r4")) &&
                core.OnLocalIceCandidate(Stamp(), Candidate("l3")) &&
                core.OnLocalIceCandidate(Stamp(), Candidate("l4")),
            "ICE restart receives a fresh bounded candidate budget");
    Require(core.SetRemoteDescriptionReady(Stamp()) &&
                core.SetLocalIceEmissionReady(Stamp()) &&
                !core.terminal() && adapter.remote_ice.size() == 4 &&
                adapter.local_ice.size() == 4,
            "fresh ICE generation remains live at the same per-generation bound");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "overflow transport starts");
    Require(
        core.AddRemoteIceCandidate(Authority().identity, Candidate("one")) &&
            core.AddRemoteIceCandidate(Authority().identity, Candidate("two")),
        "candidate queue fills to its exact bound");
    Require(!core.AddRemoteIceCandidate(Authority().identity,
                                        Candidate("overflow")) &&
                core.terminal() &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kCandidateOverflow &&
                core.pending_remote_ice() == 0,
            "candidate overflow terminates and erases queued material");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)),
            "local overflow transport starts");
    Require(core.OnLocalIceCandidate(Stamp(), Candidate("one")) &&
                core.OnLocalIceCandidate(Stamp(), Candidate("two")),
            "local candidate queue fills to its exact bound");
    Require(!core.OnLocalIceCandidate(Stamp(), Candidate("overflow")) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kCandidateOverflow &&
                core.pending_local_ice() == 0,
            "local candidate overflow is bounded and terminal");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "channel test transport starts");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(10, 10)),
            "peer reaches connected state");
    Require(
        core.OnDataChannelState(Stamp(), common::DataChannelKind::kControl,
                                common::DataChannelState::kOpen) &&
            core.OnDataChannelState(Stamp(), common::DataChannelKind::kKeyboard,
                                    common::DataChannelState::kOpen) &&
            core.OnDataChannelState(Stamp(), common::DataChannelKind::kPointer,
                                    common::DataChannelState::kOpen) &&
            core.required_channels_ready() && core.control_ready(),
        "all required DataChannels gate control readiness");

    Require(
        !core.OnDataChannelState(Stamp(), common::DataChannelKind::kKeyboard,
                                 common::DataChannelState::kFailed) &&
            core.terminal_reason() ==
                common::TransportTerminalReason::kChannelFailed,
        "required channel failure is terminal");
    const std::vector<std::string> expected = {
        "release",       "close:control",   "close:keyboard",
        "close:pointer", "close:transport", "terminal",
    };
    Require(CleanupEvents(adapter.events) == expected,
            "terminal cleanup orders authority release before channels and "
            "transport");
    core.Stop();
    Require(adapter.close_transport_count == 1 && adapter.terminal_count == 1,
            "transport close and terminal callback happen exactly once");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "lifecycle transport starts");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(10, 10)),
            "lifecycle reaches connected state");
    Require(!core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kNew, At(11, 11)) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kProtocolViolation,
            "peer lifecycle cannot regress to new and bypass watchdog state");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "mode test transport starts");
    common::RouteAuthority view =
        Authority(common::TransportSessionMode::kView, 8);
    common::RouteAuthority changed_expiry = view;
    changed_expiry.expires_at_unix_ms++;
    Require(!core.UpdateMode(changed_expiry, At(9, 9)) &&
                adapter.released_epochs.empty(),
            "mode update cannot mutate absolute route expiry before release");
    Require(core.UpdateMode(view, At(10, 10)) &&
                adapter.released_epochs.size() == 1 &&
                adapter.released_epochs[0] == 7,
            "control downgrade releases the previous input epoch");
    core.Stop();
    Require(adapter.released_epochs.size() == 1,
            "terminal cleanup does not double-release a downgraded epoch");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    const common::RouteAuthority control = Authority(
        common::TransportSessionMode::kControl, 7, 10'000, 20'000);
    Require(core.Start(control, At(0, 0)),
            "control transport starts before same-mode rekey");
    common::RouteAuthority rekeyed = control;
    rekeyed.input_epoch = 8;
    Require(core.UpdateMode(rekeyed, At(10, 10)) &&
                adapter.released_epochs == std::vector<std::uint64_t>{7},
            "same-mode rekey releases every input owned by the old epoch");
    Require(core.UpdateMode(rekeyed, At(11, 11)) &&
                adapter.released_epochs == std::vector<std::uint64_t>{7},
            "duplicate rekey is idempotent and does not release twice");
    common::RouteAuthority skipped = rekeyed;
    skipped.input_epoch = 10;
    Require(!core.UpdateMode(skipped, At(12, 12)) &&
                adapter.released_epochs == std::vector<std::uint64_t>{7},
            "same-mode rekey cannot skip an input authority generation");
    core.Stop();
    Require(adapter.released_epochs == std::vector<std::uint64_t>{7, 8},
            "terminal cleanup releases only the replacement epoch");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    common::RouteAuthority view =
        Authority(common::TransportSessionMode::kView, 0);
    Require(core.Start(view, At(0, 0)), "view mode transport starts");
    common::RouteAuthority control =
        Authority(common::TransportSessionMode::kControl, 1,
                  view.lease_expires_at_unix_ms, view.expires_at_unix_ms);
    Require(core.UpdateMode(control, At(10, 10)),
            "view can advance to control epoch");
    core.Stop();
    Require(adapter.released_epochs == std::vector<std::uint64_t>{1},
            "terminal cleanup releases newly granted control authority");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(common::TransportSessionMode::kControl, 7,
                                 10'000, 20'000),
                       At(0, 0)),
            "watchdog transport starts");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(10, 10)),
            "media watchdog arms on connection");
    Require(core.RecordMediaProgress(Stamp(), 20, 100, At(50, 50)) &&
                core.RecordMediaProgress(Stamp(), 21, 100, At(9'999, 149)) &&
                core.Tick(At(500, 149)),
            "fresh media progress keeps the watchdog alive");
    Require(core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(500, 149)),
            "duplicate connected callbacks remain observable");
    Require(!core.Tick(At(500, 150)) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kMediaStalled,
            "wall-clock jumps and duplicate callbacks cannot postpone a real "
            "media stall");
  }

  {
    // The stall must be reported BY RecordMediaProgress, not only by the next
    // Tick.
    //
    // Both paths terminate, so a Tick-only stall looks identical in the
    // transport diagnostics -- and that is exactly why this needs its own
    // counterfactual. The Windows worker burns the process-local hardware
    // encoder in HandleMediaStats, on the strength of RecordMediaProgress
    // returning false with kMediaStalled. Nothing reacts to a stall observed
    // by Tick: PeerSession::OnTerminal maps kMediaStalled to a wire reason and
    // stops there. So if this call started returning true and left the
    // termination to Tick, the session would still fail -- and then reconnect
    // straight back onto the same hardware encoder that had just stalled,
    // forever.
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(common::TransportSessionMode::kControl, 7,
                                 10'000, 20'000),
                       At(0, 0)) &&
                core.OnPeerConnectionState(Stamp(),
                                           common::PeerConnectionState::kConnected,
                                           At(10, 10)) &&
                core.RecordMediaProgress(Stamp(), 20, 100, At(50, 50)),
            "immediate-stall transport establishes a media baseline");
    // Capture advanced (21 > 20) but not one outbound byte moved, and the
    // stall timeout has elapsed on the monotonic clock.
    Require(!core.RecordMediaProgress(Stamp(), 21, 100, At(60, 150)),
            "RecordMediaProgress itself reports the stall, because its return "
            "value is what disqualifies the hardware encoder");
    Require(core.terminal_reason() ==
                common::TransportTerminalReason::kMediaStalled,
            "the immediate stall is attributed to kMediaStalled");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(
        core.Start(Authority(common::TransportSessionMode::kControl, 7, 10'000,
                             20'000),
                   At(0, 0)) &&
            core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(10, 10)) &&
            core.RecordMediaProgress(Stamp(), 20, 100, At(50, 50)) &&
            core.RecordMediaProgress(Stamp(), 20, 100, At(9'999, 150)) &&
            core.Tick(At(500, 151)),
        "a static source never trips the media watchdog across wall-clock "
        "jumps");
    Require(!core.terminal(),
            "static desktop remains live while capture is not advancing");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(
        core.Start(Authority(), At(0, 0)) &&
            core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(10, 10)) &&
            core.RecordMediaProgress(Stamp(), 100, 1'000, At(50, 50)) &&
            core.ResetMediaProgress(Stamp(), At(60, 60)) &&
            core.RecordMediaProgress(Stamp(), 1, 1, At(61, 61)) &&
            core.diagnostics().last_observed_source_frames == 1 &&
            core.diagnostics().last_outbound_video_bytes == 1,
        "explicit media reset admits fresh monotonic counters after track "
        "replacement");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(
        core.Start(Authority(), At(0, 0)) &&
            core.OnPeerConnectionState(
                Stamp(), common::PeerConnectionState::kConnected, At(10, 10)) &&
            core.RecordMediaProgress(Stamp(), 20, 100, At(50, 50)),
        "counter regression transport establishes a media baseline");
    Require(
        !core.RecordMediaProgress(Stamp(), 19, 100, At(51, 51)) &&
            core.terminal_reason() ==
                common::TransportTerminalReason::kProtocolViolation &&
            adapter.close_transport_count == 1,
        "media counter regression fails closed instead of resetting watchdogs");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 100)),
            "monotonic regression transport starts");
    Require(!core.RecordActivity(Authority().identity, At(100, 99)) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kProtocolViolation &&
                adapter.close_transport_count == 1,
            "monotonic clock regression fails closed with one cleanup");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(common::TransportSessionMode::kControl, 7,
                                 7'000, 7'000),
                       At(0, 0)),
            "absolute expiry transport starts");
    Require(!core.Tick(At(7'000, 1)) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kRouteExpired,
            "absolute route expiry wins over lease expiry at the same Unix "
            "deadline");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "lease expiry transport starts");
    Require(!core.Tick(At(5'000, 1)) &&
                core.terminal_reason() ==
                    common::TransportTerminalReason::kLeaseExpired,
            "renewable lease expiry remains distinct from absolute authority "
            "expiry");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "diagnostic transport starts");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                core.path() == common::TransportPath::kDirect,
            "direct transport status is owned by the common core");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                core.path() == common::TransportPath::kRelay,
            "relay transport status replaces direct status");
    Require(
        core.UpdateQualityTarget(
            Stamp(), common::QualityTarget{4'000'000, {1920, 1080}}) &&
            adapter.qualities.size() == 1 &&
            adapter.qualities[0].preset_id == "bounded" &&
            core.diagnostics().quality.has_value(),
        "quality target and selected diagnostics use the shared ladder seam");
    Require(!adapter.published_diagnostics.empty() &&
                adapter.published_diagnostics.back().path ==
                    common::TransportPath::kRelay,
            "transport diagnostics publish bounded route state");
  }

  {
    FakeTransportAdapter adapter_a;
    FakeTransportAdapter adapter_b;
    common::TransportSessionCore core_a(adapter_a, ladder, Limits());
    common::TransportSessionCore core_b(adapter_b, ladder, Limits());
    common::RouteAuthority authority_a = Authority();
    authority_a.identity.request_id = "request_a_1234567890";
    authority_a.identity.session_id = "session_a_1234567890";
    authority_a.identity.route_generation = 101;
    common::RouteAuthority authority_b = Authority();
    authority_b.identity.request_id = "request_b_1234567890";
    authority_b.identity.session_id = "session_b_1234567890";
    authority_b.identity.route_generation = 202;
    const common::TransportCallbackStamp stamp_a{41, 101};
    const common::TransportCallbackStamp stamp_b{41, 202};
    const common::QualityTarget baseline{4'000'000, {1920, 1080}};
    Require(core_a.Start(authority_a, At(0, 0)) &&
                core_b.Start(authority_b, At(0, 0)) &&
                core_a.UpdateQualityTarget(stamp_a, baseline) &&
                core_b.UpdateQualityTarget(stamp_b, baseline),
            "two independent quality routes start with baselines");
    const auto b_before = core_b.diagnostics().quality;
    adapter_a.quality_result = false;
    imcodes::rd::QualityPreference request_a;
    request_a.max_height = 2160;
    Require(core_a.SetQualityPreference(request_a) && !core_a.terminal() &&
                adapter_a.close_transport_count == 0,
            "route A defers a transient quality refusal without closing");
    Require(!core_b.terminal() && adapter_b.close_transport_count == 0 &&
                core_b.diagnostics().quality.has_value() && b_before.has_value() &&
                core_b.diagnostics().quality->preset_id == b_before->preset_id &&
                core_b.diagnostics().quality->bitrate_bps == b_before->bitrate_bps,
            "route B quality and peer remain untouched by route A refusal");
    adapter_a.quality_result = true;
    Require(core_a.UpdateQualityTarget(stamp_a, baseline) &&
                core_a.diagnostics().quality->preset_id == "ultra" &&
                core_b.diagnostics().quality->preset_id == b_before->preset_id,
            "route A retries while route B keeps its prior selection");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)),
            "quality refusal transport starts");
    Require(core.UpdateQualityTarget(
                Stamp(), common::QualityTarget{4'000'000, {1920, 1080}}),
            "quality refusal fixture has an accepted baseline");
    adapter.quality_result = false;
    Require(!core.UpdateQualityTarget(
                Stamp(), common::QualityTarget{5'000'000, {1920, 1080}}) &&
                !core.terminal() && adapter.close_transport_count == 0,
            "transient encoder refusal keeps the peer alive");
    adapter.quality_result = true;
    ladder.reject_quality = true;
    imcodes::rd::QualityPreference impossible;
    impossible.max_height = 2160;
    impossible.max_bitrate_bps = 30'000'000;
    Require(!core.SetQualityPreference(impossible) && !core.terminal() &&
                adapter.close_transport_count == 0,
            "an impossible quality floor is rejected without reconnecting");
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)),
            "direct quality preference fixture starts");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect),
            "direct quality preference fixture proves its path");
    ladder.reject_quality = false;
    const bool low_target = core.UpdateQualityTarget(
        Stamp(), common::QualityTarget{4'000'000, {1920, 1080}});
    Require(low_target,
            "direct quality preference fixture accepts a low estimator target");
    imcodes::rd::QualityPreference preference;
    preference.max_height = 1440;
    preference.max_bitrate_bps = 10'000'000;
    Require(core.SetQualityPreference(preference),
            "direct quality preference probes its floor instead of rejecting the live peer");
    Require(!core.terminal() && adapter.qualities.size() == 2 &&
                adapter.qualities.back().bitrate_bps >= preference.max_bitrate_bps,
            "direct quality preference keeps the live peer and applies the requested floor");
  }

  {
    {
      class RelayLadderAdapter final : public common::QualityLadder {
       public:
        common::QualitySelection Select(
            const common::QualityTarget& target) const noexcept override {
          const imcodes::rd::QualitySelection selected =
              imcodes::rd::SelectQuality(
                  target.bitrate_bps, static_cast<int>(target.source_pixels.width),
                  static_cast<int>(target.source_pixels.height),
                  target.preference);
          return common::QualitySelection{
              selected.id,
              common::PixelSize{static_cast<std::uint32_t>(selected.width),
                                static_cast<std::uint32_t>(selected.height)},
              static_cast<std::uint32_t>(selected.fps),
              selected.bitrate_bps,
              0,
              selected.meets_preference_floor,
          };
        }
      };
      RelayLadderAdapter relay_ladder;
      FakeTransportAdapter relay_adapter;
      common::TransportSessionCore core(relay_adapter, relay_ladder, Limits());
      Require(core.Start(Authority(), At(0, 0)),
              "unlimited route-transition fixture starts");
      imcodes::rd::QualityPreference unlimited;
      unlimited.max_height = 0;
      unlimited.max_fps = 0;
      unlimited.max_bitrate_bps = 0;
      Require(core.SetQualityPreference(unlimited),
              "accepts unlimited preference before target/path");
      // 1920x1080 on relay (15 Mbps ceiling) unlocks 1080p120 without an artificial 30/60 FPS lock.
      Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                  core.UpdateQualityTarget(
                      Stamp(), common::QualityTarget{80'000'000, {1920, 1080}}) &&
                  !relay_adapter.qualities.empty() &&
                  relay_adapter.qualities.back().maximum_bitrate_bps ==
                      imcodes::rd::kPerPeerVideoBitrateBps &&
                  relay_adapter.qualities.back().frame_rate == 120,
              "relayed 1080p at 15 Mbps unlocks 120 fps while keeping bitrate ceiling");
      // On 3840x2160, direct unlocks 2160p240 @ 80 Mbps, and relay fallback re-applies the
      // 15 Mbps ceiling cleanly (2160p30 @ 15 Mbps, not 2160p60 @ 24 Mbps).
      Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                  core.UpdateQualityTarget(
                      Stamp(), common::QualityTarget{80'000'000, {3840, 2160}}) &&
                  relay_adapter.qualities.back().maximum_bitrate_bps ==
                      imcodes::rd::kMaxViewerVideoBitrateBps &&
                  relay_adapter.qualities.back().frame_rate == 240,
              "upgrading ICE path to direct unlocks unlimited FPS and 80 Mbps bitrate");
      Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                  relay_adapter.qualities.back().maximum_bitrate_bps ==
                      imcodes::rd::kPerPeerVideoBitrateBps &&
                  relay_adapter.qualities.back().frame_rate == 30 &&
                  relay_adapter.qualities.back().bitrate_bps <=
                      imcodes::rd::kPerPeerVideoBitrateBps,
              "falling back to relay on 4K clamps bitrate to 15 Mbps immediately");

      // Explicit custom 50 Mbps @ 60 fps preference with default `enforce_bitrate_floor = true`
      // (as parsed from live control frames): active on direct, safely clamped on direct -> relay
      // fallback without rejecting OnTransportPath, kept bounded across subsequent BWE updates,
      // restored on returning to direct, while rejecting a new 50 Mbps request made while relayed.
      imcodes::rd::QualityPreference explicit_50m;
      explicit_50m.max_height = 2160;
      explicit_50m.max_fps = 60;
      explicit_50m.max_bitrate_bps = 50'000'000;
      Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                  core.SetQualityPreference(explicit_50m) &&
                  relay_adapter.qualities.back().maximum_bitrate_bps ==
                      50'000'000u &&
                  relay_adapter.qualities.back().bitrate_bps == 50'000'000u &&
                  relay_adapter.qualities.back().frame_rate == 60,
              "direct allows explicit 50 Mbps preference with default floor");
      Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                  relay_adapter.qualities.back().maximum_bitrate_bps ==
                      imcodes::rd::kLegacyMaxViewerVideoBitrateBps &&
                  relay_adapter.qualities.back().bitrate_bps <=
                      imcodes::rd::kLegacyMaxViewerVideoBitrateBps,
              "relay fallback clamps explicit >30 Mbps preference cleanly");
      Require(core.UpdateQualityTarget(
                  Stamp(), common::QualityTarget{80'000'000, {3840, 2160}}) &&
                  relay_adapter.qualities.back().maximum_bitrate_bps ==
                      imcodes::rd::kLegacyMaxViewerVideoBitrateBps &&
                  relay_adapter.qualities.back().bitrate_bps <=
                      imcodes::rd::kLegacyMaxViewerVideoBitrateBps,
              "subsequent high BWE update on relay stays <= 30 Mbps");
      Require(core.UpdateQualityTarget(
                  Stamp(), common::QualityTarget{10'000'000, {3840, 2160}}) &&
                  relay_adapter.qualities.back().bitrate_bps <= 10'000'000u,
              "subsequent low BWE update on relay adapts down without false floor lock");
      Require(!core.SetQualityPreference(explicit_50m),
              "new >30 Mbps floor request on relay still rejects cleanly");
      Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                  core.UpdateQualityTarget(
                      Stamp(), common::QualityTarget{60'000'000, {3840, 2160}}) &&
                  relay_adapter.qualities.back().maximum_bitrate_bps ==
                      50'000'000u &&
                  relay_adapter.qualities.back().bitrate_bps == 50'000'000u &&
                  relay_adapter.qualities.back().frame_rate == 60,
              "returning to direct restores original 50 Mbps preference");

      // Operator relay_bitrate_cap_bps (15 Mbps and 500 kbps) with active direct 50M / 60 fps
      // fallback -> relay clamps to operator cap even after BWE dips, stays bounded across BWE
      // updates, rejects new 50M request while relayed, and restores 50M on direct return.
      for (const std::uint32_t op_cap : {15'000'000u, 500'000u}) {
        common::RouteAuthority op_auth = Authority();
        op_auth.relay_bitrate_cap_bps = op_cap;
        FakeTransportAdapter op_adapter;
        common::TransportSessionCore op_core(op_adapter, relay_ladder, Limits());
        Require(op_core.Start(op_auth, At(0, 0)) &&
                    op_core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                    op_core.UpdateQualityTarget(
                        Stamp(), common::QualityTarget{60'000'000, {3840, 2160}}) &&
                    op_core.SetQualityPreference(explicit_50m) &&
                    op_core.UpdateQualityTarget(
                        Stamp(), common::QualityTarget{10'000'000, {3840, 2160}}) &&
                    op_adapter.qualities.back().maximum_bitrate_bps == 50'000'000u,
                "direct 50M starts cleanly with operator relay cap present");
        Require(op_core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                    op_adapter.qualities.back().maximum_bitrate_bps == op_cap &&
                    op_adapter.qualities.back().bitrate_bps <= op_cap,
                "relay fallback with operator cap clamps 50M cleanly");
        Require(op_core.UpdateQualityTarget(
                    Stamp(), common::QualityTarget{80'000'000, {3840, 2160}}) &&
                    op_adapter.qualities.back().maximum_bitrate_bps == op_cap &&
                    op_adapter.qualities.back().bitrate_bps <= op_cap,
                "subsequent BWE on operator-capped relay stays bounded");
        Require(!op_core.SetQualityPreference(explicit_50m),
                "new 50M floor request rejected while on operator-capped relay");
        Require(op_core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                    op_core.UpdateQualityTarget(
                        Stamp(), common::QualityTarget{60'000'000, {3840, 2160}}) &&
                    op_adapter.qualities.back().maximum_bitrate_bps == 50'000'000u &&
                    op_adapter.qualities.back().bitrate_bps == 50'000'000u,
                "direct return restores 50M when operator relay cap present");
      }

      // 14M / 14_999_999 / 15M BWE boundary (where `balanced` picks 1440p60 ahead of 2160p15):
      // direct -> relay fallback with 4K 50M/60fps (both uncapped relay_cap=0 and relay_cap=15M)
      // must immediately apply <=30M / <=15M on switch and across follow-up BWE updates.
      for (const std::uint32_t relay_cap : {0u, 15'000'000u}) {
        const std::uint32_t expected_relay_max =
            relay_cap == 0u ? imcodes::rd::kLegacyMaxViewerVideoBitrateBps
                            : relay_cap;
        for (const std::uint32_t pre_switch_bwe :
             {14'000'000u, 14'999'999u, 15'000'000u}) {
          common::RouteAuthority auth_14m = Authority();
          auth_14m.relay_bitrate_cap_bps = relay_cap;
          FakeTransportAdapter adapter_14m;
          common::TransportSessionCore core_14m(adapter_14m, relay_ladder,
                                                Limits());
          Require(core_14m.Start(auth_14m, At(0, 0)) &&
                      core_14m.OnTransportPath(Stamp(),
                                               common::TransportPath::kDirect) &&
                      core_14m.UpdateQualityTarget(
                          Stamp(),
                          common::QualityTarget{60'000'000, {3840, 2160}}) &&
                      core_14m.SetQualityPreference(explicit_50m) &&
                      core_14m.UpdateQualityTarget(
                          Stamp(),
                          common::QualityTarget{pre_switch_bwe, {3840, 2160}}) &&
                      adapter_14m.qualities.back().maximum_bitrate_bps ==
                          50'000'000u,
                  "direct 4K 50M initializes cleanly before relay switch");
          const std::size_t before_switch = adapter_14m.qualities.size();
          Require(core_14m.OnTransportPath(Stamp(),
                                           common::TransportPath::kRelay) &&
                      adapter_14m.qualities.size() == before_switch + 1 &&
                      adapter_14m.qualities.back().maximum_bitrate_bps ==
                          expected_relay_max &&
                      adapter_14m.qualities.back().bitrate_bps <=
                          expected_relay_max,
                  "relay fallback clamps 4K 50M at 14M/15M pre-switch BWE");
          Require(core_14m.UpdateQualityTarget(
                      Stamp(),
                      common::QualityTarget{14'999'999, {3840, 2160}}) &&
                      adapter_14m.qualities.back().maximum_bitrate_bps ==
                          expected_relay_max &&
                      adapter_14m.qualities.back().bitrate_bps <=
                          expected_relay_max,
                  "follow-up 14_999_999 BWE on relay remains bounded");
          Require(core_14m.UpdateQualityTarget(
                      Stamp(),
                      common::QualityTarget{80'000'000, {3840, 2160}}) &&
                      adapter_14m.qualities.back().maximum_bitrate_bps ==
                          expected_relay_max &&
                      adapter_14m.qualities.back().bitrate_bps <=
                          expected_relay_max,
                  "follow-up 80M BWE on relay remains bounded");
        }
      }

      // Hard low-bitrate relay caps (350 kbps / 500 kbps): >=1080p keeps the 1080p30 floor (<= 30 fps),
      // while sub-1080p sources select 360p5 / 720p10 (<= 10 fps).
      for (const std::uint32_t low_cap : {350'000u, 500'000u}) {
        common::RouteAuthority low_auth = Authority();
        low_auth.relay_bitrate_cap_bps = low_cap;
        FakeTransportAdapter low_adapter;
        common::TransportSessionCore low_core(low_adapter, relay_ladder, Limits());
        Require(low_core.Start(low_auth, At(0, 0)) &&
                    low_core.SetQualityPreference(unlimited) &&
                    low_core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                    low_core.UpdateQualityTarget(
                        Stamp(), common::QualityTarget{15'000'000, {1920, 1080}}) &&
                    !low_adapter.qualities.empty() &&
                    low_adapter.qualities.back().maximum_bitrate_bps == low_cap &&
                    low_adapter.qualities.back().frame_rate == 30 &&
                    low_adapter.qualities.back().encoded_pixels.height == 1080,
                "350k/500k relay on 1080p preserves 1080p30 floor (<= 30 fps)");
        Require(low_core.UpdateQualityTarget(
                    Stamp(), common::QualityTarget{15'000'000, {1366, 768}}) &&
                    low_adapter.qualities.back().frame_rate ==
                        (low_cap == 350'000u ? 5u : 10u),
                "350k/500k relay on sub-1080p selects 360p5/720p10 (<= 10 fps)");
      }
    }

    // Version skew: older viewers sending > 80 Mbps (e.g. 80M+1, 90M, 200M) with
    // derived bitrate floor must clamp to 80 Mbps cleanly and satisfy direct floor,
    // while keeping 0 (unlimited), independent caller floors, and relay rejections intact.
    for (const std::uint32_t legacy_bps :
         {0u, imcodes::rd::kMaxViewerVideoBitrateBps,
          imcodes::rd::kMaxViewerVideoBitrateBps + 1u, 90'000'000u,
          200'000'000u}) {
      imcodes::rd::QualityPreference legacy;
      legacy.max_height = 0;
      legacy.max_fps = 120;
      legacy.max_bitrate_bps = legacy_bps;
      legacy.enforce_bitrate_floor = true;
      const imcodes::rd::QualityPreference normalized =
          imcodes::rd::NormalizeQualityPreference(legacy);
      const std::uint32_t expected_cap =
          legacy_bps == 0u
              ? 0u
              : std::min(legacy_bps, imcodes::rd::kMaxViewerVideoBitrateBps);
      Require(normalized.max_bitrate_bps == expected_cap &&
                  normalized.minimum_bitrate_bps == expected_cap &&
                  normalized.enforce_bitrate_floor == (legacy_bps != 0u),
              "NormalizeQualityPreference clamps derived floor to 80 Mbps while preserving 0");

      const imcodes::rd::QualitySelection selected_direct =
          imcodes::rd::SelectQuality(200'000'000, 1920, 1080, normalized);
      Require(selected_direct.meets_preference_floor &&
                  selected_direct.bitrate_bps ==
                      (legacy_bps == 0u ? imcodes::rd::kMaxViewerVideoBitrateBps
                                        : expected_cap),
              "legacy direct selection meets normalized preference floor");
    }

    imcodes::rd::QualityPreference explicit_floor;
    explicit_floor.max_bitrate_bps = 200'000'000;
    explicit_floor.minimum_bitrate_bps = 90'000'000;
    explicit_floor.enforce_bitrate_floor = true;
    Require(imcodes::rd::NormalizeQualityPreference(explicit_floor)
                    .minimum_bitrate_bps == 90'000'000,
            "NormalizeQualityPreference preserves caller-supplied explicit floor");

    {
      class DirectClampLadder final : public common::QualityLadder {
       public:
        common::QualitySelection Select(
            const common::QualityTarget& target) const noexcept override {
          const imcodes::rd::QualitySelection selected =
              imcodes::rd::SelectQuality(
                  target.bitrate_bps, static_cast<int>(target.source_pixels.width),
                  static_cast<int>(target.source_pixels.height),
                  target.preference);
          return common::QualitySelection{
              selected.id,
              common::PixelSize{static_cast<std::uint32_t>(selected.width),
                                static_cast<std::uint32_t>(selected.height)},
              static_cast<std::uint32_t>(selected.fps),
              selected.bitrate_bps,
              0,
              selected.meets_preference_floor,
          };
        }
      };
      DirectClampLadder real_clamp_ladder;
      FakeTransportAdapter real_adapter;
      common::TransportSessionCore real_core(real_adapter, real_clamp_ladder,
                                             Limits());
      Require(real_core.Start(Authority(), At(0, 0)) &&
                  real_core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                  real_core.UpdateQualityTarget(
                      Stamp(),
                      common::QualityTarget{imcodes::rd::kMaxViewerVideoBitrateBps,
                                            {3840, 2160}}),
              "legacy 200M clamp fixture initializes on relay");

      imcodes::rd::QualityPreference legacy_200m;
      legacy_200m.max_height = 2160;
      legacy_200m.max_fps = 120;
      legacy_200m.max_bitrate_bps = 200'000'000;
      legacy_200m.enforce_bitrate_floor = true;
      Require(!real_core.SetQualityPreference(legacy_200m),
              "relay path still rejects 80 Mbps floor");
      Require(real_core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                  real_core.SetQualityPreference(legacy_200m) &&
                  !real_adapter.qualities.empty() &&
                  real_adapter.qualities.back().meets_preference_floor &&
                  real_adapter.qualities.back().bitrate_bps ==
                      imcodes::rd::kMaxViewerVideoBitrateBps &&
                  real_adapter.qualities.back().maximum_bitrate_bps ==
                      imcodes::rd::kMaxViewerVideoBitrateBps,
              "direct path accepts legacy 200 Mbps preference clamped cleanly to 80 Mbps");
    }
  }

  {
    // Counterexample for Linux/Windows capture FPS sync across route and
    // preference switches: once a low-bandwidth rung is selected, switching
    // to unlimited or upgrading to direct must preserve the bandwidth-selected
    // FPS rather than overwriting capture with the 240 fps ceiling.
    class RealLadderAdapter final : public common::QualityLadder {
     public:
      common::QualitySelection Select(
          const common::QualityTarget& target) const noexcept override {
        const imcodes::rd::QualitySelection selected = imcodes::rd::SelectQuality(
            target.bitrate_bps, static_cast<int>(target.source_pixels.width),
            static_cast<int>(target.source_pixels.height), target.preference);
        return common::QualitySelection{
            selected.id,
            common::PixelSize{static_cast<std::uint32_t>(selected.width),
                              static_cast<std::uint32_t>(selected.height)},
            static_cast<std::uint32_t>(selected.fps),
            selected.bitrate_bps,
            0,
            selected.meets_preference_floor,
        };
      }
    };
    class CaptureRecordingAdapter final : public common::TransportSessionAdapter {
     public:
      bool StartTransport(const common::RouteAuthority&) override { return true; }
      bool AddRemoteIceCandidate(const common::IceCandidate&) override { return true; }
      bool EmitLocalIceCandidate(const common::IceCandidate&) override { return true; }
      bool ApplyQuality(const common::QualitySelection& selection) override {
        last_capture_fps = selection.frame_rate;
        return true;
      }
      void ReleaseControlAuthority(const common::RouteAuthorityIdentity&,
                                   std::uint64_t) noexcept override {}
      void CloseDataChannel(common::DataChannelKind) noexcept override {}
      void CloseTransport() noexcept override {}
      void PublishDiagnostics(const common::TransportDiagnostics&) noexcept override {}
      void OnTerminal(common::TransportTerminalReason) noexcept override {}
      std::uint32_t last_capture_fps = 0;
    };

    RealLadderAdapter real_ladder;
    CaptureRecordingAdapter adapter;
    common::TransportSessionCore core(adapter, real_ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)), "capture sync fixture starts");

    // Before any quality selection exists, ResolveCaptureTargetFps preserves the
    // requested unlimited preference ceiling (240) across both non-direct and direct routes.
    imcodes::rd::QualityPreference unlimited;
    unlimited.max_height = 0;
    unlimited.max_fps = 0;
    unlimited.max_bitrate_bps = 0;
    Require(core.SetQualityPreference(unlimited), "accepts unlimited before selection");
    Require(core.ResolveCaptureTargetFps() == 240,
            "unselected unlimited capture no longer pins to 30 fps on non-direct route");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                core.ResolveCaptureTargetFps() == 240,
            "unselected capture keeps 240 fps once ICE proves direct");

    // Low bandwidth (4 Mbps on 1080p) selects 1080p15 -> capture FPS becomes 15.
    Require(core.UpdateQualityTarget(
                Stamp(), common::QualityTarget{4'000'000, {1920, 1080}}) &&
                adapter.last_capture_fps == 15 &&
                core.ResolveCaptureTargetFps() == 15,
            "low bandwidth on direct selects 15 fps rung");

    // Switching to Balanced and back to Unlimited while still at 4 Mbps keeps
    // the bandwidth-selected 15 fps rather than overwriting with 240.
    imcodes::rd::QualityPreference balanced;
    balanced.max_height = 1440;
    balanced.max_fps = 30;
    balanced.max_bitrate_bps = 0;
    Require(core.SetQualityPreference(balanced) &&
                adapter.last_capture_fps == 15 &&
                core.ResolveCaptureTargetFps() == 15,
            "switching to balanced at 4 Mbps keeps 15 fps");
    Require(core.SetQualityPreference(unlimited) &&
                adapter.last_capture_fps == 15 &&
                core.ResolveCaptureTargetFps() == 15,
            "switching back to unlimited at 4 Mbps never overwrites capture with 240 fps");

    // Route churn (direct -> relay -> direct) at 4 Mbps preserves 15 fps.
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                adapter.last_capture_fps == 15 &&
                core.ResolveCaptureTargetFps() == 15,
            "route fallback to relay at 4 Mbps keeps 15 fps");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                adapter.last_capture_fps == 15 &&
                core.ResolveCaptureTargetFps() == 15,
            "route upgrade to direct at 4 Mbps keeps bandwidth-selected 15 fps");

    // When bandwidth actually rises to 24 Mbps on 4K direct, capture climbs to 60 fps,
    // and drops to 30 fps if routed back through a relay (because 2160p30 is the highest
    // 4K rung within the 15 Mbps relay cap). Meanwhile 1080p at 15 Mbps relay runs at 120 fps.
    Require(core.UpdateQualityTarget(
                Stamp(), common::QualityTarget{24'000'000, {3840, 2160}}) &&
                adapter.last_capture_fps == 60 &&
                core.ResolveCaptureTargetFps() == 60,
            "high bandwidth on direct unlocks 2160p60");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                adapter.last_capture_fps == 30 &&
                core.ResolveCaptureTargetFps() == 30,
            "relay fallback on 4K caps bitrate to 15 Mbps (2160p30)");
    Require(core.UpdateQualityTarget(
                Stamp(), common::QualityTarget{15'000'000, {1920, 1080}}) &&
                adapter.last_capture_fps == 120 &&
                core.ResolveCaptureTargetFps() == 120,
            "1080p on 15 Mbps relay unlocks 120 fps without artificial FPS lock");

    // Extended operator relay_bitrate_cap_bps (30 Mbps and 80 Mbps) through TransportSessionCore
    // + RealLadderAdapter: unlimited reaches high-FPS rungs on relay (1080p240 / 1440p120 /
    // 2160p60 at 30M; 2160p240 at 80M), while explicit viewer caps (smooth 6M) and relay=0 (15M)
    // stay bounded, and direct ignores relay_cap_bps cleanly.
    for (const std::uint32_t ext_cap : {30'000'000u, 80'000'000u}) {
      common::RouteAuthority ext_auth = Authority();
      ext_auth.relay_bitrate_cap_bps = ext_cap;
      FakeTransportAdapter ext_capture;
      common::TransportSessionCore ext_core(ext_capture, real_ladder, Limits());
      Require(ext_core.Start(ext_auth, At(0, 0)) &&
                  ext_core.SetQualityPreference(unlimited) &&
                  ext_core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                  ext_core.UpdateQualityTarget(
                      Stamp(), common::QualityTarget{ext_cap, {1920, 1080}}) &&
                  ext_capture.qualities.back().maximum_bitrate_bps == ext_cap &&
                  ext_capture.qualities.back().frame_rate == 240,
              "extended 30M/80M relay unlimited unlocks 1080p240 through TransportSessionCore");
      Require(ext_core.UpdateQualityTarget(
                  Stamp(), common::QualityTarget{ext_cap, {2560, 1440}}) &&
                  ext_capture.qualities.back().frame_rate ==
                      (ext_cap >= 40'000'000u ? 240u : 120u),
              "extended 30M/80M relay unlimited unlocks 1440p120/240 through TransportSessionCore");
      Require(ext_core.UpdateQualityTarget(
                  Stamp(), common::QualityTarget{ext_cap, {3840, 2160}}) &&
                  ext_capture.qualities.back().frame_rate ==
                      (ext_cap >= 80'000'000u ? 240u : 60u) &&
                  ext_capture.qualities.back().encoded_pixels.height == 2160,
              "extended 30M/80M relay unlimited unlocks 2160p60/240 through TransportSessionCore");

      // Viewer smooth 6M remains capped at min(6M, relay_cap) = 6M for both
      // selected bitrate AND transport maximum_bitrate_bps.
      imcodes::rd::QualityPreference smooth;
      smooth.max_height = 1080;
      smooth.max_fps = 30;
      smooth.max_bitrate_bps = 6'000'000;
      smooth.priority = imcodes::rd::QualityPriority::kFramerate;
      Require(ext_core.SetQualityPreference(smooth) &&
                  ext_capture.qualities.back().bitrate_bps <= 6'000'000u &&
                  ext_capture.qualities.back().maximum_bitrate_bps ==
                      6'000'000u &&
                  ext_capture.qualities.back().frame_rate == 30,
              "viewer smooth 6M stays capped under extended relay cap");

      // Direct ignores relay_cap_bps and retains 80M unlimited headroom.
      Require(ext_core.SetQualityPreference(unlimited) &&
                  ext_core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                  ext_core.UpdateQualityTarget(
                      Stamp(), common::QualityTarget{80'000'000, {3840, 2160}}) &&
                  ext_capture.qualities.back().maximum_bitrate_bps ==
                      imcodes::rd::kMaxViewerVideoBitrateBps &&
                  ext_capture.qualities.back().frame_rate == 240,
              "direct route ignores extended relay cap and keeps 80M ceiling");
    }

    {
      // Lower explicit relay_cap_bps (2M < viewer smooth 6M) further bounds
      // both transport maximum_bitrate_bps and selected quality bitrate.
      common::RouteAuthority low_auth = Authority();
      low_auth.relay_bitrate_cap_bps = 2'000'000u;
      FakeTransportAdapter low_capture;
      common::TransportSessionCore low_core(low_capture, real_ladder, Limits());
      imcodes::rd::QualityPreference smooth;
      smooth.max_height = 1080;
      smooth.max_fps = 30;
      smooth.max_bitrate_bps = 6'000'000;
      smooth.priority = imcodes::rd::QualityPriority::kFramerate;
      Require(low_core.Start(low_auth, At(0, 0)) &&
                  low_core.SetQualityPreference(smooth) &&
                  low_core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                  low_core.UpdateQualityTarget(
                      Stamp(), common::QualityTarget{10'000'000, {1920, 1080}}) &&
                  low_capture.qualities.back().maximum_bitrate_bps == 2'000'000u &&
                  low_capture.qualities.back().bitrate_bps <= 2'000'000u,
              "lower 2M relay cap overrides viewer 6M preference across ladder and transport");
    }
  }

  {
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(common::TransportSessionMode::kControl, 7,
                                 10'000, 20'000),
                       At(1'000, 0)),
            "idle watchdog transport starts");
    Require(core.RecordActivity(Authority().identity, At(1'100, 900)) &&
                core.Tick(At(9'999, 1'899)),
            "wall-clock forward jump does not expire the idle watchdog");
    Require(
        !core.Tick(At(500, 1'900)) &&
            core.terminal_reason() ==
                common::TransportTerminalReason::kIdleTimeout,
        "wall-clock rollback does not postpone the monotonic idle watchdog");
  }

  std::cout << "remote-desktop common transport counterfactuals passed\n";
  return 0;
}
