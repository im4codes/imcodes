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
                                    /*current_input_epoch=*/1,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConfiguredOnly);
  assert(changed);
  assert(state.configured);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  // Admitted/poll config refresh (request_id=10, reveal=false) and manual
  // unlock request (request_id=11, reveal=true, input_epoch=1) are both in flight.
  state.BeginManualAttempt(/*request_id=*/11, /*input_epoch=*/1,
                           /*now_ms=*/1'000);
  assert(state.pending_request_id == std::optional<std::uint64_t>(11));
  assert(state.pending_input_epoch == std::optional<int>(1));

  // Async config reply 10 arrives first with no secret:
  // MUST update availability without clearing pending manual 11.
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
                                    /*current_input_epoch=*/1,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConfiguredOnly);
  assert(!changed);
  assert(state.pending_request_id == std::optional<std::uint64_t>(11));
  assert(state.pending_input_epoch == std::optional<int>(1));

  // Manual reveal reply 11 arrives second with synthetic dummy payload ("dGVzdA" -> "test")
  // under the same control epoch and live lease: MUST permit typing.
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
                                    /*current_input_epoch=*/1,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kTypeSecret);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());
}

void TestAuthorityLossAndLockScreenLossRefuseTyping() {
  RouteUnlockState state;
  assert(state.ApplyConfigured(true));
  bool changed = false;

  // Control authority lost before reply arrives: consumes pending without typing.
  state.BeginManualAttempt(20, /*input_epoch=*/1, 2'000);
  assert(state.ResolveUnlockReply(20, true, true,
                                    /*has_control_authority=*/false,
                                    /*current_input_epoch=*/1,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  // Same-mode authority input_epoch rotated before reply arrives:
  // MUST invalidate old epoch's pending unlock (even without CancelPending).
  state.BeginManualAttempt(23, /*input_epoch=*/1, 2'500);
  assert(state.ResolveUnlockReply(23, true, true,
                                    /*has_control_authority=*/true,
                                    /*current_input_epoch=*/2,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  // Expired lease/grant before reply arrives: MUST refuse typing.
  state.BeginManualAttempt(24, /*input_epoch=*/2, 2'700);
  assert(state.ResolveUnlockReply(24, true, true,
                                    /*has_control_authority=*/true,
                                    /*current_input_epoch=*/2,
                                    /*authority_alive=*/false,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  // Unlocked desktop (e.g. sudo / Keychain / permission prompt) still allows
  // explicit manual entry when control authority, epoch, and lease hold.
  state.BeginManualAttempt(21, /*input_epoch=*/2, 3'000);
  assert(state.ResolveUnlockReply(21, true, true,
                                    /*has_control_authority=*/true,
                                    /*current_input_epoch=*/2,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/false,
                                    &changed) ==
         UnlockReplyResolution::kTypeSecret);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  // Unlocked desktop still rejects when control authority is lost, epoch
  // rotated, or grant/lease expired.
  state.BeginManualAttempt(25, /*input_epoch=*/2, 3'100);
  assert(state.ResolveUnlockReply(25, true, true,
                                    /*has_control_authority=*/false,
                                    /*current_input_epoch=*/2,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/false,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  state.BeginManualAttempt(26, /*input_epoch=*/2, 3'200);
  assert(state.ResolveUnlockReply(26, true, true,
                                    /*has_control_authority=*/true,
                                    /*current_input_epoch=*/3,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/false,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  state.BeginManualAttempt(27, /*input_epoch=*/3, 3'300);
  assert(state.ResolveUnlockReply(27, true, true,
                                    /*has_control_authority=*/true,
                                    /*current_input_epoch=*/3,
                                    /*authority_alive=*/false,
                                    /*on_lock_screen=*/false,
                                    &changed) ==
         UnlockReplyResolution::kConsumedNoType);
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());

  // CancelPending on mode downgrade, epoch rotation, or stop clears pending.
  state.BeginManualAttempt(22, /*input_epoch=*/2, 4'000);
  state.CancelPending();
  assert(!state.pending_request_id.has_value());
  assert(!state.pending_input_epoch.has_value());
  assert(state.ResolveUnlockReply(22, true, true,
                                    /*has_control_authority=*/true,
                                    /*current_input_epoch=*/2,
                                    /*authority_alive=*/true,
                                    /*on_lock_screen=*/true,
                                    &changed) ==
         UnlockReplyResolution::kConfiguredOnly);
}

void TestApplyConfiguredDoesNotDisturbPendingUnlock() {
  RouteUnlockState state;
  state.BeginManualAttempt(30, /*input_epoch=*/4, 5'000);
  assert(state.ApplyConfigured(true));
  assert(state.pending_request_id == std::optional<std::uint64_t>(30));
  assert(state.pending_input_epoch == std::optional<int>(4));
  assert(state.ApplyConfigured(false));
  assert(state.pending_request_id == std::optional<std::uint64_t>(30));
  assert(state.pending_input_epoch == std::optional<int>(4));
}

void TestRecordTypedUnlockResultLockVsUnlockedDesktop() {
  // Lock screen: arms ObserveTypedUnlock() without emitting immediately.
  RouteUnlockState locked_state;
  assert(!locked_state.RecordTypedUnlockResult(/*on_lock_screen=*/true,
                                               /*active_unlocked=*/false,
                                               1'234));
  assert(locked_state.typed);
  assert(locked_state.typed_at_ms == 1'234);
  assert(!locked_state.typed_succeeded);

  // Inactive / sleeping console: must NOT report unlocked success.
  RouteUnlockState inactive_state;
  assert(!inactive_state.RecordTypedUnlockResult(/*on_lock_screen=*/false,
                                                 /*active_unlocked=*/false,
                                                 1'500));
  assert(!inactive_state.typed);
  assert(!inactive_state.typed_succeeded);

  // Active unlocked desktop (sudo/Keychain/permission prompt): reports success once immediately.
  RouteUnlockState unlocked_state;
  assert(unlocked_state.RecordTypedUnlockResult(/*on_lock_screen=*/false,
                                                /*active_unlocked=*/true,
                                                2'345));
  assert(!unlocked_state.typed);
  assert(unlocked_state.typed_succeeded);
  assert(!unlocked_state.RecordTypedUnlockResult(/*on_lock_screen=*/false,
                                                 /*active_unlocked=*/true,
                                                 3'456));
  assert(unlocked_state.typed_succeeded);
}

}  // namespace

int main() {
  TestConfigRefreshDoesNotSwallowPendingManualUnlock();
  TestAuthorityLossAndLockScreenLossRefuseTyping();
  TestApplyConfiguredDoesNotDisturbPendingUnlock();
  TestRecordTypedUnlockResultLockVsUnlockedDesktop();
  std::cout << "macos unlock reply correlation ok\n";
  return 0;
}
