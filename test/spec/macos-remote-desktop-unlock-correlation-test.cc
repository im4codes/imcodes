#include <cassert>
#include <cstdint>
#include <iostream>
#include <string>

#include "macos_worker_ipc_client.h"

namespace {

using imcodes::remote_desktop::macos::HostFrameOutcome;
using imcodes::remote_desktop::macos::ParseUnlockReplyFrame;
using imcodes::remote_desktop::macos::RouteUnlockState;
using imcodes::remote_desktop::macos::UnlockReplyFrame;
using imcodes::remote_desktop::macos::UnlockReplyResolution;

void TestConfigRefreshDoesNotSwallowPendingManualUnlock() {
  RouteUnlockState state;
  bool changed = false;

  // Startup probe reply reports secret configured.
  assert(state.ResolveUnlockReply(/*reply_request_id=*/1,
                                    /*reply_configured=*/true,
                                    /*reply_has_secret=*/false,
                                    /*has_control_authority=*/false,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConfiguredOnly);
  assert(changed);
  assert(state.configured);
  assert(!state.pending_request_id.has_value());

  // Admitted/poll config refresh (request_id=10, reveal=false) and manual
  // unlock request (request_id=11, reveal=true) are both in flight.
  state.BeginManualAttempt(/*request_id=*/11, /*now_ms=*/1'000);
  assert(state.pending_request_id == std::optional<std::uint64_t>(11));

  // Async config reply 10 arrives first with no secret (and even toggled
  // availability): MUST update availability without clearing pending manual 11.
  const std::string config_reply_json =
      "{\"type\":\"remote_desktop.macos_ipc.unlock_reply\",\"ipcVersion\":1,"
      "\"workerGeneration\":7,\"requestId\":10,\"configured\":true,"
      "\"secret\":\"\"}";
  UnlockReplyFrame config_reply;
  assert(ParseUnlockReplyFrame(config_reply_json, 7, &config_reply) ==
         HostFrameOutcome::kAccepted);
  changed = true;
  assert(state.ResolveUnlockReply(config_reply.request_id,
                                    config_reply.configured,
                                    !config_reply.sign_in_base64url.empty(),
                                    /*has_control_authority=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConfiguredOnly);
  assert(!changed);
  assert(state.pending_request_id == std::optional<std::uint64_t>(11));

  // Manual reveal reply 11 arrives second with synthetic dummy payload ("dGVzdA" -> "test"):
  // MUST match pending_request_id=11, consume it, and permit typing.
  const std::string manual_reply_json =
      "{\"type\":\"remote_desktop.macos_ipc.unlock_reply\",\"ipcVersion\":1,"
      "\"workerGeneration\":7,\"requestId\":11,\"configured\":true,"
      "\"secret\":\"dGVzdA\"}";
  UnlockReplyFrame manual_reply;
  assert(ParseUnlockReplyFrame(manual_reply_json, 7, &manual_reply) ==
         HostFrameOutcome::kAccepted);
  assert(state.ResolveUnlockReply(manual_reply.request_id,
                                    manual_reply.configured,
                                    !manual_reply.sign_in_base64url.empty(),
                                    /*has_control_authority=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kTypeSecret);
  assert(!state.pending_request_id.has_value());
}

void TestAuthorityLossAndLockScreenLossRefuseTyping() {
  RouteUnlockState state;
  assert(state.ApplyConfigured(true));
  bool changed = false;

  // Control authority lost before reply arrives: consumes pending without typing.
  state.BeginManualAttempt(20, 2'000);
  assert(state.ResolveUnlockReply(20, true, true,
                                    /*has_control_authority=*/false,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());

  // Screen already unlocked before reply arrives: consumes pending without typing.
  state.BeginManualAttempt(21, 3'000);
  assert(state.ResolveUnlockReply(21, true, true,
                                    /*has_control_authority=*/true,
                                    /*on_lock_screen=*/false,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());

  // CancelPending on mode downgrade/stop clears pending immediately.
  state.BeginManualAttempt(22, 4'000);
  state.CancelPending();
  assert(!state.pending_request_id.has_value());
  assert(state.ResolveUnlockReply(22, true, true,
                                    /*has_control_authority=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConfiguredOnly);
}

void TestApplyConfiguredDoesNotDisturbPendingUnlock() {
  RouteUnlockState state;
  state.BeginManualAttempt(30, 5'000);
  assert(state.ApplyConfigured(true));
  assert(state.pending_request_id == std::optional<std::uint64_t>(30));
  assert(state.ApplyConfigured(false));
  assert(state.pending_request_id == std::optional<std::uint64_t>(30));
}

}  // namespace

int main() {
  TestConfigRefreshDoesNotSwallowPendingManualUnlock();
  TestAuthorityLossAndLockScreenLossRefuseTyping();
  TestApplyConfiguredDoesNotDisturbPendingUnlock();
  std::cout << "macos unlock reply correlation ok\n";
  return 0;
}
