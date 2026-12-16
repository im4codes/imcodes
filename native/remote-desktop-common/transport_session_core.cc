#include "transport_session_core.h"

#include <algorithm>
#include <limits>
#include <utility>

namespace imcodes::remote_desktop::common {
namespace {

bool IsBoundedIdentityPart(std::string_view value,
                           std::size_t maximum_bytes) noexcept {
  if (value.empty() || value.size() > maximum_bytes) return false;
  return std::none_of(value.begin(), value.end(), [](unsigned char byte) {
    return byte == 0 || byte < 0x20 || byte == 0x7f;
  });
}

void ClearString(std::string* value) noexcept {
  std::fill(value->begin(), value->end(), '\0');
  value->clear();
}

void ClearCandidate(IceCandidate* candidate) noexcept {
  ClearString(&candidate->media_id);
  ClearString(&candidate->candidate);
}

bool SameIdentity(const RouteAuthorityIdentity& left,
                  const RouteAuthorityIdentity& right) noexcept {
  return left.request_id == right.request_id &&
         left.session_id == right.session_id &&
         left.negotiated_capability_binding ==
             right.negotiated_capability_binding &&
         left.daemon_generation == right.daemon_generation &&
         left.route_generation == right.route_generation;
}

bool PeerTransitionAllowed(PeerConnectionState previous,
                           PeerConnectionState next) noexcept {
  if (previous == next) return true;
  switch (previous) {
    case PeerConnectionState::kNew:
      return next == PeerConnectionState::kConnecting ||
             next == PeerConnectionState::kConnected ||
             next == PeerConnectionState::kFailed ||
             next == PeerConnectionState::kClosed;
    case PeerConnectionState::kConnecting:
      return next == PeerConnectionState::kConnected ||
             next == PeerConnectionState::kDisconnected ||
             next == PeerConnectionState::kFailed ||
             next == PeerConnectionState::kClosed;
    case PeerConnectionState::kConnected:
      return next == PeerConnectionState::kConnecting ||
             next == PeerConnectionState::kDisconnected ||
             next == PeerConnectionState::kFailed ||
             next == PeerConnectionState::kClosed;
    case PeerConnectionState::kDisconnected:
      return next == PeerConnectionState::kConnecting ||
             next == PeerConnectionState::kConnected ||
             next == PeerConnectionState::kFailed ||
             next == PeerConnectionState::kClosed;
    case PeerConnectionState::kFailed:
      // libwebrtc permits an in-place ICE restart after failure. The route is
      // still bounded by its renewable lease and the server's restart budget;
      // only an explicit close is terminal here. With continual gathering, a
      // host network change after failure forms new candidate pairs on a
      // transport that was writable before, which libwebrtc reports as
      // disconnected (not connecting) -- refusing that ended the route as a
      // protocol violation the moment the host's interfaces changed.
      return next == PeerConnectionState::kConnecting ||
             next == PeerConnectionState::kDisconnected ||
             next == PeerConnectionState::kConnected ||
             next == PeerConnectionState::kClosed;
    case PeerConnectionState::kClosed:
      return false;
  }
  return false;
}

bool DataChannelTransitionAllowed(DataChannelState previous,
                                  DataChannelState next) noexcept {
  if (previous == next) return true;
  switch (previous) {
    case DataChannelState::kMissing:
      return next == DataChannelState::kConnecting ||
             next == DataChannelState::kOpen ||
             next == DataChannelState::kClosed ||
             next == DataChannelState::kFailed;
    case DataChannelState::kConnecting:
      return next == DataChannelState::kOpen ||
             next == DataChannelState::kClosed ||
             next == DataChannelState::kFailed;
    case DataChannelState::kOpen:
      return next == DataChannelState::kClosed ||
             next == DataChannelState::kFailed;
    case DataChannelState::kClosed:
    case DataChannelState::kFailed:
      return false;
  }
  return false;
}

}  // namespace

bool RouteAuthorityIdentity::IsValid() const noexcept {
  return IsBoundedIdentityPart(request_id, 128) &&
         IsBoundedIdentityPart(session_id, 128) &&
         IsBoundedIdentityPart(negotiated_capability_binding, 128) &&
         daemon_generation != 0 && route_generation != 0;
}

bool RouteAuthority::IsValid(const TransportTime& now,
                             std::int64_t maximum_future_ms) const noexcept {
  if (!identity.IsValid() || !now.IsValid() || maximum_future_ms <= 0 ||
      expires_at_unix_ms <= now.unix_ms ||
      lease_expires_at_unix_ms <= now.unix_ms ||
      lease_expires_at_unix_ms > expires_at_unix_ms ||
      lease_expires_at_unix_ms - now.unix_ms > maximum_future_ms) {
    return false;
  }
  return mode != TransportSessionMode::kControl || input_epoch != 0;
}

bool TransportSessionLimits::IsValid() const noexcept {
  return maximum_remote_ice_candidates != 0 &&
         maximum_remote_ice_candidates <= kTransportMaximumIceCandidates &&
         maximum_local_ice_candidates != 0 &&
         maximum_local_ice_candidates <= kTransportMaximumIceCandidates &&
         maximum_ice_media_id_bytes != 0 &&
         maximum_ice_media_id_bytes <= kTransportMaximumIceMediaIdBytes &&
         maximum_ice_candidate_bytes != 0 &&
         maximum_ice_candidate_bytes <= kTransportMaximumIceCandidateBytes &&
         maximum_lease_future_ms > 0 &&
         maximum_lease_future_ms <= kTransportMaximumLeaseFutureMs &&
         idle_timeout_ms > 0 &&
         idle_timeout_ms <= kTransportMaximumIdleTimeoutMs &&
         media_stall_timeout_ms > 0 &&
         media_stall_timeout_ms <= kTransportMaximumMediaStallTimeoutMs &&
         maximum_quality_target_bps != 0 &&
         maximum_quality_target_bps <= kTransportMaximumQualityTargetBps;
}

TransportSessionCore::TransportSessionCore(TransportSessionAdapter& adapter,
                                           const QualityLadder& quality_ladder,
                                           TransportSessionLimits limits)
    : adapter_(adapter), quality_ladder_(quality_ladder), limits_(limits) {}

TransportSessionCore::~TransportSessionCore() {
  if (started_ && !terminal_) Stop();
}

bool TransportSessionCore::Start(RouteAuthority authority, TransportTime now) {
  if (started_ || terminal_ || !limits_.IsValid() ||
      !authority.IsValid(now, limits_.maximum_lease_future_ms)) {
    return false;
  }

  authority_ = std::move(authority);
  started_ = true;
  last_observed_monotonic_ms_ = now.monotonic_ms;
  last_activity_monotonic_ms_ = now.monotonic_ms;
  ResetMediaProgressState(now.monotonic_ms);
  control_authority_released_ =
      authority_.mode != TransportSessionMode::kControl;
  peer_state_ = PeerConnectionState::kNew;
  if (!adapter_.StartTransport(authority_)) {
    Terminate(TransportTerminalReason::kAdapterFailure);
    return false;
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::RenewLease(const RouteAuthority& renewal,
                                      TransportTime now) {
  // LEASE carries only the renewable deadline.  Its immutable absolute
  // expiresAt was authenticated by PREPARE and is deliberately absent from
  // every renewal envelope, so the native JSON parser leaves it at zero. Bind
  // that omission to the already-held value before validation; a non-zero
  // different value is still rejected below and can never move the boundary.
  RouteAuthority bound_renewal = renewal;
  if (bound_renewal.expires_at_unix_ms == 0) {
    bound_renewal.expires_at_unix_ms = authority_.expires_at_unix_ms;
  }
  if (!started_ || terminal_ || !ObserveTime(now) || !AuthorityAlive(now) ||
      !bound_renewal.IsValid(now, limits_.maximum_lease_future_ms) ||
      !SameIdentity(authority_.identity, bound_renewal.identity) ||
      bound_renewal.expires_at_unix_ms != authority_.expires_at_unix_ms ||
      bound_renewal.mode != authority_.mode ||
      bound_renewal.input_epoch != authority_.input_epoch ||
      bound_renewal.lease_expires_at_unix_ms <=
          authority_.lease_expires_at_unix_ms) {
    return false;
  }
  authority_.lease_expires_at_unix_ms =
      bound_renewal.lease_expires_at_unix_ms;
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::UpdateMode(const RouteAuthority& update,
                                      TransportTime now) {
  if (!started_ || terminal_ || !ObserveTime(now) || !AuthorityAlive(now) ||
      !update.IsValid(now, limits_.maximum_lease_future_ms) ||
      !SameIdentity(authority_.identity, update.identity) ||
      update.expires_at_unix_ms != authority_.expires_at_unix_ms ||
      update.lease_expires_at_unix_ms < authority_.lease_expires_at_unix_ms) {
    return false;
  }

  const bool changed = update.mode != authority_.mode;
  const bool epoch_unchanged = update.input_epoch == authority_.input_epoch;
  const bool epoch_advanced =
      authority_.input_epoch != std::numeric_limits<std::uint64_t>::max() &&
      update.input_epoch == authority_.input_epoch + 1;
  if ((changed && !epoch_advanced) ||
      (!changed && !epoch_unchanged && !epoch_advanced)) {
    return false;
  }

  // A same-mode epoch advance is the signaling-resume fence: release every
  // key/button owned by the old browser before accepting the replacement
  // browser's frames. Idempotent same-epoch updates do not release twice.
  if (authority_.mode == TransportSessionMode::kControl &&
      (update.mode == TransportSessionMode::kView || epoch_advanced)) {
    ReleaseControlAuthority();
  }
  authority_ = update;
  if (authority_.mode == TransportSessionMode::kControl) {
    control_authority_released_ = false;
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::IdentityMatches(
    const RouteAuthorityIdentity& identity) const noexcept {
  return started_ && !terminal_ && SameIdentity(authority_.identity, identity);
}

bool TransportSessionCore::CallbackMatches(
    const TransportCallbackStamp& stamp) const noexcept {
  return started_ && !terminal_ &&
         stamp.daemon_generation == authority_.identity.daemon_generation &&
         stamp.route_generation == authority_.identity.route_generation;
}

bool TransportSessionCore::CandidateIsValid(
    const IceCandidate& candidate) const noexcept {
  return !candidate.media_id.empty() &&
         candidate.media_id.size() <= limits_.maximum_ice_media_id_bytes &&
         !candidate.candidate.empty() &&
         candidate.candidate.size() <= limits_.maximum_ice_candidate_bytes &&
         candidate.media_id.find('\0') == std::string::npos &&
         candidate.candidate.find('\0') == std::string::npos;
}

bool TransportSessionCore::AddRemoteIceCandidate(
    const RouteAuthorityIdentity& identity, IceCandidate candidate) {
  if (!IdentityMatches(identity)) return false;
  if (!CandidateIsValid(candidate)) {
    ClearCandidate(&candidate);
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }
  if (accepted_remote_ice_ >= limits_.maximum_remote_ice_candidates) {
    ClearCandidate(&candidate);
    Terminate(TransportTerminalReason::kCandidateOverflow);
    return false;
  }
  ++accepted_remote_ice_;
  if (remote_description_ready_) {
    const bool applied = adapter_.AddRemoteIceCandidate(candidate);
    ClearCandidate(&candidate);
    if (!applied) Terminate(TransportTerminalReason::kAdapterFailure);
    return applied;
  }
  pending_remote_ice_.push_back(std::move(candidate));
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::BeginIceRestart(
    const TransportCallbackStamp& callback_stamp) {
  if (!CallbackMatches(callback_stamp)) return false;
  // The first offer can race with early local/remote candidate delivery while
  // the remote description is still absent. Preserve that initial queue; only
  // a route that already installed a description is crossing into a new ICE
  // generation.
  if (!remote_description_ready_) return true;
  // A new offer establishes a new candidate generation. Do not carry either
  // the flood budget or queued candidates from the superseded generation into
  // it; the route identity stays the same and continues to fence callbacks.
  accepted_remote_ice_ = 0;
  accepted_local_ice_ = 0;
  ClearCandidates();
  remote_description_ready_ = false;
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::SetRemoteDescriptionReady(
    const TransportCallbackStamp& callback_stamp) {
  if (!CallbackMatches(callback_stamp)) return false;
  remote_description_ready_ = true;
  return FlushRemoteIce();
}

bool TransportSessionCore::OnLocalIceCandidate(
    const TransportCallbackStamp& callback_stamp, IceCandidate candidate) {
  if (!CallbackMatches(callback_stamp)) return false;
  if (!CandidateIsValid(candidate)) {
    ClearCandidate(&candidate);
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }
  if (accepted_local_ice_ >= limits_.maximum_local_ice_candidates) {
    ClearCandidate(&candidate);
    Terminate(TransportTerminalReason::kCandidateOverflow);
    return false;
  }
  ++accepted_local_ice_;
  if (local_ice_emission_ready_) {
    const bool emitted = adapter_.EmitLocalIceCandidate(candidate);
    ClearCandidate(&candidate);
    if (!emitted) Terminate(TransportTerminalReason::kAdapterFailure);
    return emitted;
  }
  pending_local_ice_.push_back(std::move(candidate));
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::SetLocalIceEmissionReady(
    const TransportCallbackStamp& callback_stamp) {
  if (!CallbackMatches(callback_stamp)) return false;
  local_ice_emission_ready_ = true;
  return FlushLocalIce();
}

bool TransportSessionCore::FlushRemoteIce() {
  while (!pending_remote_ice_.empty()) {
    IceCandidate candidate = std::move(pending_remote_ice_.front());
    pending_remote_ice_.pop_front();
    const bool applied = adapter_.AddRemoteIceCandidate(candidate);
    ClearCandidate(&candidate);
    if (!applied) {
      Terminate(TransportTerminalReason::kAdapterFailure);
      return false;
    }
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::FlushLocalIce() {
  while (!pending_local_ice_.empty()) {
    IceCandidate candidate = std::move(pending_local_ice_.front());
    pending_local_ice_.pop_front();
    const bool emitted = adapter_.EmitLocalIceCandidate(candidate);
    ClearCandidate(&candidate);
    if (!emitted) {
      Terminate(TransportTerminalReason::kAdapterFailure);
      return false;
    }
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::OnPeerConnectionState(
    const TransportCallbackStamp& callback_stamp, PeerConnectionState state,
    TransportTime now) {
  if (!CallbackMatches(callback_stamp) || !ObserveTime(now) ||
      !AuthorityAlive(now)) {
    return false;
  }
  const PeerConnectionState previous = peer_state_;
  if (!PeerTransitionAllowed(previous, state)) {
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }
  peer_state_ = state;
  if (state == PeerConnectionState::kClosed) {
    Terminate(TransportTerminalReason::kPeerFailed);
    return false;
  }
  if (state == PeerConnectionState::kFailed) {
    // Release keys/buttons immediately, but keep the transport available for
    // the server-authorized ICE restart. The restart offer rekeys input before
    // it is forwarded, so delayed frames from this failed path stay fenced.
    ReleaseControlAuthority();
  }
  if (state == PeerConnectionState::kConnected &&
      previous != PeerConnectionState::kConnected) {
    media_watchdog_armed_ = true;
    ResetMediaProgressState(now.monotonic_ms);
  } else if (state != PeerConnectionState::kConnected) {
    media_watchdog_armed_ = false;
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::OnDataChannelState(
    const TransportCallbackStamp& callback_stamp, DataChannelKind channel,
    DataChannelState state) {
  if (!CallbackMatches(callback_stamp)) return false;
  const std::size_t index = ChannelIndex(channel);
  if (index >= channels_.size()) {
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }
  const DataChannelState previous = channels_[index];
  if (!DataChannelTransitionAllowed(previous, state)) {
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }
  channels_[index] = state;
  if (state == DataChannelState::kClosed ||
      state == DataChannelState::kFailed) {
    Terminate(TransportTerminalReason::kChannelFailed);
    return false;
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::OnTransportPath(
    const TransportCallbackStamp& callback_stamp, TransportPath path) {
  if (!CallbackMatches(callback_stamp)) return false;
  if (path == TransportPath::kUnknown) {
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }
  const bool changed = path_ != path;
  path_ = path;
  // The relay and non-direct bitrate ceilings bind only while not direct: a
  // route that turns out direct (or falls back to TURN) re-selects under
  // the right caps.
  if (changed && last_quality_target_ &&
      (authority_.relay_bitrate_cap_bps > 0 ||
       viewer_preference_.max_bitrate_bps == 0 ||
       viewer_preference_.max_bitrate_bps >
           imcodes::rd::kLegacyMaxViewerVideoBitrateBps)) {
    return ApplyQualityTarget(*last_quality_target_);
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::QualitySelectionIsValid(
    const QualitySelection& selection) const noexcept {
  return !selection.preset_id.empty() && selection.preset_id.size() <= 64 &&
         selection.encoded_pixels.IsValid() && selection.frame_rate > 0 &&
         selection.frame_rate <= 240 && selection.bitrate_bps > 0 &&
         selection.bitrate_bps <= limits_.maximum_quality_target_bps &&
         selection.meets_preference_floor;
}

bool TransportSessionCore::UpdateQualityTarget(
    const TransportCallbackStamp& callback_stamp, const QualityTarget& target) {
  if (!CallbackMatches(callback_stamp) || !target.source_pixels.IsValid() ||
      target.bitrate_bps == 0 ||
      target.bitrate_bps > limits_.maximum_quality_target_bps) {
    return false;
  }
  last_quality_target_ = target;
  return ApplyQualityTarget(target);
}

bool TransportSessionCore::ApplyQualityTarget(const QualityTarget& target,
                                              bool* deferred,
                                              bool enforce_requested_floor) {
  if (deferred != nullptr) *deferred = false;
  QualityTarget effective = target;
  effective.preference =
      imcodes::rd::NormalizeQualityPreference(viewer_preference_);
  const bool direct = path_ == TransportPath::kDirect;
  const uint32_t route_bitrate_cap = imcodes::rd::EffectiveBitrateCap(
      viewer_preference_.max_bitrate_bps, authority_.relay_bitrate_cap_bps,
      direct);
  // Already-accepted preferences (e.g. active on direct before ICE falls back
  // to TURN) must clamp cleanly under the non-direct bitrate cap both on the
  // route switch and on subsequent BWE updates, while keeping `viewer_preference_`
  // untouched so returning to direct restores it. Explicit new requests via
  // SetQualityPreference pass `enforce_requested_floor = true` and still reject
  // unmeetable floors on the active path.
  if (!enforce_requested_floor && !direct) {
    const uint32_t normalized_cap = effective.preference.max_bitrate_bps;
    const bool tightened_by_route =
        normalized_cap > 0 && route_bitrate_cap > 0 &&
        route_bitrate_cap < normalized_cap;
    if (tightened_by_route) {
      effective.preference.enforce_bitrate_floor = false;
      effective.preference.minimum_bitrate_bps = 0;
      if (effective.preference.max_height == 2160) {
        effective.preference.max_height = 0;
      }
    }
  }
  // A direct peer (or a relay without an explicit operator ceiling) can probe
  // up to the viewer's requested floor even when congestion feedback has
  // temporarily driven the current target lower. This keeps a quality change
  // on the existing peer and lets later target updates retry after a transient
  // encoder reconfiguration refusal.
  const bool canProbeToPreferenceFloor =
      path_ == TransportPath::kDirect || authority_.relay_bitrate_cap_bps == 0;
  if (canProbeToPreferenceFloor &&
      effective.preference.enforce_bitrate_floor &&
      effective.preference.minimum_bitrate_bps > effective.bitrate_bps) {
    effective.bitrate_bps = effective.preference.minimum_bitrate_bps;
  }
  // Until ICE proves the route direct, treat it as relayed: the relay and
  // non-direct bitrate ceilings apply.
  effective.preference.max_fps =
      imcodes::rd::EffectiveMaxFps(viewer_preference_.max_fps, direct);
  effective.preference.max_bitrate_bps = route_bitrate_cap;
  QualitySelection selection = quality_ladder_.Select(effective);
  if (!enforce_requested_floor && !direct && !selection.meets_preference_floor) {
    effective.preference.enforce_bitrate_floor = false;
    effective.preference.minimum_bitrate_bps = 0;
    if (effective.preference.max_height == 2160) {
      effective.preference.max_height = 0;
    }
    selection = quality_ladder_.Select(effective);
  }
  // The transport's bound: the viewer's ceiling, held to the relay / non-direct
  // bitrate ceiling until ICE proves the route direct.
  selection.maximum_bitrate_bps =
      imcodes::rd::SelectTransportBitratePolicy(
          direct, authority_.relay_bitrate_cap_bps,
          imcodes::rd::ViewerVideoBitrateCeiling(
              viewer_preference_, direct, authority_.relay_bitrate_cap_bps))
          .max_bps;
  if (!QualitySelectionIsValid(selection)) {
    // A viewer preference can be impossible under the current relay or
    // aggregate cap. Reject that preference without tearing down the live
    // peer; the caller reports a typed control rejection and keeps the last
    // accepted quality. The same rule covers a transient encoder refusal.
    return false;
  }
  if (!adapter_.ApplyQuality(selection)) {
    // Reconfiguring an encoder is advisory and may fail transiently while a
    // hardware session is rebuilding. A quality switch must never become a
    // peer failure; retain the last applied selection and let a later target
    // retry on the same route.
    if (deferred != nullptr) *deferred = true;
    return false;
  }
  quality_ = std::move(selection);
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::SetQualityPreference(
    const imcodes::rd::QualityPreference& preference) {
  if (!started_ || terminal_) return false;
  const imcodes::rd::QualityPreference previous = viewer_preference_;
  viewer_preference_ = imcodes::rd::NormalizeQualityPreference(preference);
  if (!last_quality_target_) return true;
  bool deferred = false;
  if (ApplyQualityTarget(*last_quality_target_, &deferred,
                         /*enforce_requested_floor=*/true)) {
    return true;
  }
  // A live encoder can refuse one reconfiguration while rebuilding hardware.
  // Keep the new preference and report receipt; the next estimator update
  // retries on the same peer instead of surfacing quality_unavailable.
  if (deferred) return true;
  // Keep the last known-good preference as well as the last known-good
  // selection. A rejected request must not poison future congestion updates.
  viewer_preference_ = previous;
  return false;
}

bool TransportSessionCore::RecordActivity(
    const RouteAuthorityIdentity& identity, TransportTime now) {
  if (!IdentityMatches(identity) || !ObserveTime(now) || !AuthorityAlive(now)) {
    return false;
  }
  last_activity_monotonic_ms_ = now.monotonic_ms;
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::RecordMediaProgress(
    const TransportCallbackStamp& callback_stamp, std::uint64_t source_frames,
    std::uint64_t outbound_video_bytes, TransportTime now) {
  if (!CallbackMatches(callback_stamp) ||
      peer_state_ != PeerConnectionState::kConnected || !ObserveTime(now) ||
      !AuthorityAlive(now)) {
    return false;
  }
  if (media_progress_initialized_ &&
      (outbound_video_bytes < last_outbound_video_bytes_ ||
       source_frames < last_observed_source_frames_)) {
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }

  last_observed_source_frames_ = source_frames;
  if (!media_progress_initialized_ ||
      outbound_video_bytes > last_outbound_video_bytes_) {
    media_progress_initialized_ = true;
    last_outbound_video_bytes_ = outbound_video_bytes;
    source_frames_at_media_progress_ = source_frames;
    last_media_progress_monotonic_ms_ = now.monotonic_ms;
  } else if (source_frames > source_frames_at_media_progress_ &&
             now.monotonic_ms - last_media_progress_monotonic_ms_ >=
                 limits_.media_stall_timeout_ms) {
    Terminate(TransportTerminalReason::kMediaStalled);
    return false;
  }
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::ResetMediaProgress(
    const TransportCallbackStamp& callback_stamp, TransportTime now) {
  if (!CallbackMatches(callback_stamp) || !ObserveTime(now) ||
      !AuthorityAlive(now)) {
    return false;
  }
  ResetMediaProgressState(now.monotonic_ms);
  PublishDiagnostics();
  return true;
}

bool TransportSessionCore::Tick(TransportTime now) {
  if (!started_ || terminal_ || !ObserveTime(now)) return false;
  if (now.monotonic_ms - last_activity_monotonic_ms_ >=
      limits_.idle_timeout_ms) {
    Terminate(TransportTerminalReason::kIdleTimeout);
    return false;
  }
  if (!AuthorityAlive(now)) return false;
  if (media_watchdog_armed_ && media_progress_initialized_ &&
      peer_state_ == PeerConnectionState::kConnected &&
      last_observed_source_frames_ > source_frames_at_media_progress_ &&
      now.monotonic_ms - last_media_progress_monotonic_ms_ >=
          limits_.media_stall_timeout_ms) {
    Terminate(TransportTerminalReason::kMediaStalled);
    return false;
  }
  return true;
}

bool TransportSessionCore::required_channels_ready() const noexcept {
  return std::all_of(
      channels_.begin(), channels_.end(),
      [](DataChannelState state) { return state == DataChannelState::kOpen; });
}

bool TransportSessionCore::control_ready() const noexcept {
  return started_ && !terminal_ &&
         authority_.mode == TransportSessionMode::kControl &&
         peer_state_ == PeerConnectionState::kConnected &&
         required_channels_ready();
}

TransportDiagnostics TransportSessionCore::diagnostics() const {
  return TransportDiagnostics{
      diagnostics_sequence_,
      peer_state_,
      path_,
      authority_.mode,
      required_channels_ready(),
      pending_remote_ice_.size(),
      pending_local_ice_.size(),
      accepted_remote_ice_,
      accepted_local_ice_,
      authority_.expires_at_unix_ms,
      authority_.lease_expires_at_unix_ms,
      last_activity_monotonic_ms_,
      last_media_progress_monotonic_ms_,
      source_frames_at_media_progress_,
      last_observed_source_frames_,
      last_outbound_video_bytes_,
      quality_,
      terminal_reason_,
  };
}

bool TransportSessionCore::ObserveTime(TransportTime now) noexcept {
  if (!now.IsValid() || now.monotonic_ms < last_observed_monotonic_ms_) {
    Terminate(TransportTerminalReason::kProtocolViolation);
    return false;
  }
  last_observed_monotonic_ms_ = now.monotonic_ms;
  return true;
}

bool TransportSessionCore::AuthorityAlive(TransportTime now) noexcept {
  if (now.unix_ms >= authority_.expires_at_unix_ms) {
    Terminate(TransportTerminalReason::kRouteExpired);
    return false;
  }
  if (now.unix_ms >= authority_.lease_expires_at_unix_ms) {
    Terminate(TransportTerminalReason::kLeaseExpired);
    return false;
  }
  return true;
}

void TransportSessionCore::ResetMediaProgressState(
    std::int64_t monotonic_ms) noexcept {
  media_progress_initialized_ = false;
  last_media_progress_monotonic_ms_ = monotonic_ms;
  last_outbound_video_bytes_ = 0;
  source_frames_at_media_progress_ = 0;
  last_observed_source_frames_ = 0;
}

void TransportSessionCore::ReleaseControlAuthority() noexcept {
  if (control_authority_released_ || !started_) return;
  control_authority_released_ = true;
  adapter_.ReleaseControlAuthority(authority_.identity, authority_.input_epoch);
}

void TransportSessionCore::PublishDiagnostics() noexcept {
  ++diagnostics_sequence_;
  adapter_.PublishDiagnostics(diagnostics());
}

void TransportSessionCore::ClearCandidates() noexcept {
  for (IceCandidate& candidate : pending_remote_ice_) {
    ClearCandidate(&candidate);
  }
  pending_remote_ice_.clear();
  for (IceCandidate& candidate : pending_local_ice_) {
    ClearCandidate(&candidate);
  }
  pending_local_ice_.clear();
}

void TransportSessionCore::Terminate(TransportTerminalReason reason) noexcept {
  if (terminal_ || cleanup_complete_) return;
  terminal_ = true;
  terminal_reason_ = reason == TransportTerminalReason::kNone
                         ? TransportTerminalReason::kProtocolViolation
                         : reason;

  // Safety ordering is deliberate and shared by both platforms: revoke input
  // authority first, close every required SCTP surface, erase queued network
  // material, close the PeerConnection once, then publish the terminal fact.
  ReleaseControlAuthority();
  for (DataChannelKind channel :
       {DataChannelKind::kControl, DataChannelKind::kKeyboard,
        DataChannelKind::kPointer}) {
    adapter_.CloseDataChannel(channel);
  }
  ClearCandidates();
  adapter_.CloseTransport();
  cleanup_complete_ = true;
  peer_state_ = PeerConnectionState::kClosed;
  PublishDiagnostics();
  adapter_.OnTerminal(terminal_reason_);
}

void TransportSessionCore::Stop(TransportTerminalReason reason) noexcept {
  if (!started_ || terminal_) return;
  Terminate(reason);
}

}  // namespace imcodes::remote_desktop::common
