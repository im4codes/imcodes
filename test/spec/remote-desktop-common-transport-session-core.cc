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
    FakeTransportAdapter adapter;
    common::TransportSessionCore core(adapter, ladder, Limits());
    Require(core.Start(Authority(), At(0, 0)),
            "direct-only unlimited route-transition fixture starts");
    imcodes::rd::QualityPreference unlimited;
    unlimited.max_height = 0;
    unlimited.max_fps = 0;
    unlimited.max_bitrate_bps = 0;
    Require(core.SetQualityPreference(unlimited),
            "accepts unlimited preference before target/path");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                core.UpdateQualityTarget(
                    Stamp(), common::QualityTarget{80'000'000, {3840, 2160}}) &&
                !adapter.qualities.empty() &&
                adapter.qualities.back().maximum_bitrate_bps ==
                    imcodes::rd::kPerPeerVideoBitrateBps &&
                adapter.qualities.back().frame_rate == 30,
            "relayed path keeps unlimited preference capped");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                adapter.qualities.size() >= 2 &&
                adapter.qualities.back().maximum_bitrate_bps ==
                    imcodes::rd::kMaxViewerVideoBitrateBps &&
                adapter.qualities.back().frame_rate == 240,
            "upgrading ICE path to direct unlocks unlimited FPS and bitrate");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                adapter.qualities.back().maximum_bitrate_bps ==
                    imcodes::rd::kPerPeerVideoBitrateBps &&
                adapter.qualities.back().frame_rate == 30,
            "falling back to relay re-applies FPS and bitrate caps immediately");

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

    // Before any quality selection exists, ResolveCaptureTargetFps follows the
    // route-constrained preference ceiling (30 while not direct, 240 on direct).
    imcodes::rd::QualityPreference unlimited;
    unlimited.max_height = 0;
    unlimited.max_fps = 0;
    unlimited.max_bitrate_bps = 0;
    Require(core.SetQualityPreference(unlimited), "accepts unlimited before selection");
    Require(core.ResolveCaptureTargetFps() == 30,
            "unselected capture stays capped at 30 fps before ICE proves direct");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kDirect) &&
                core.ResolveCaptureTargetFps() == 240,
            "unselected capture unlocks 240 fps once ICE proves direct");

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
    // and drops to 30 fps if routed back through a relay.
    Require(core.UpdateQualityTarget(
                Stamp(), common::QualityTarget{24'000'000, {3840, 2160}}) &&
                adapter.last_capture_fps == 60 &&
                core.ResolveCaptureTargetFps() == 60,
            "high bandwidth on direct unlocks 2160p60");
    Require(core.OnTransportPath(Stamp(), common::TransportPath::kRelay) &&
                adapter.last_capture_fps == 30 &&
                core.ResolveCaptureTargetFps() == 30,
            "relay fallback caps 2160p60 down to 30 fps");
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
