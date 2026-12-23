#include "third_party/imcodes_remote_desktop/worker_policy.h"

#include <dxgi.h>

#include <algorithm>
#include <atomic>
#include <optional>
#include <vector>

#include "test/gtest.h"

namespace imcodes::rd {
namespace {

TEST(WorkerPolicyTest, ClassifiesBoundedDxgiDeviceRecovery) {
  EXPECT_EQ(ClassifyCaptureAcquireResult(S_OK), CaptureAcquireAction::kFrame);
  EXPECT_EQ(ClassifyCaptureAcquireResult(DXGI_ERROR_WAIT_TIMEOUT),
            CaptureAcquireAction::kWait);
  EXPECT_EQ(ClassifyCaptureAcquireResult(DXGI_ERROR_ACCESS_LOST),
            CaptureAcquireAction::kReset);
  EXPECT_EQ(ClassifyCaptureAcquireResult(DXGI_ERROR_DEVICE_REMOVED),
            CaptureAcquireAction::kReset);
  EXPECT_EQ(ClassifyCaptureAcquireResult(E_FAIL), CaptureAcquireAction::kDrop);
}

TEST(WorkerPolicyTest, FailsClosedAcrossDisplayAndPowerChanges) {
  EXPECT_EQ(SelectWorkerEnvironmentAction(0),
            WorkerEnvironmentAction::kNone);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentDisplayChanged),
            WorkerEnvironmentAction::kRefreshTopology);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentResume),
            WorkerEnvironmentAction::kStopAndReinitialize);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentCompositionChanged),
            WorkerEnvironmentAction::kStopAndReinitialize);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSuspend |
                                           kEnvironmentDisplayChanged),
            WorkerEnvironmentAction::kStopProtected);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionUnavailable |
                                           kEnvironmentResume),
            WorkerEnvironmentAction::kStopAndReinitialize);
}

TEST(WorkerPolicyTest, FollowsTheDesktopThatCurrentlyReceivesInput) {
  int failures = 0;
  EXPECT_EQ(SelectDesktopFollowAction(L"Default", L"Default", false, &failures),
            DesktopFollowAction::kStay);
  EXPECT_EQ(SelectDesktopFollowAction(L"Winlogon", L"Default", false, &failures),
            DesktopFollowAction::kFollow);
  EXPECT_EQ(SelectDesktopFollowAction(L"Default", L"Winlogon", false, &failures),
            DesktopFollowAction::kFollow);
  EXPECT_EQ(failures, 0);
}

TEST(WorkerPolicyTest, GivesUpOnlyAfterTheInputDesktopStaysUnreadable) {
  int failures = 0;
  for (int attempt = 1; attempt < kDesktopFollowFailureLimit; ++attempt) {
    EXPECT_EQ(SelectDesktopFollowAction(L"", L"Default", false, &failures),
              DesktopFollowAction::kStay);
  }
  EXPECT_EQ(SelectDesktopFollowAction(L"", L"Default", false, &failures),
            DesktopFollowAction::kUnavailable);
  EXPECT_EQ(failures, 0);

  // A single readable poll clears the streak, and a missing counter never
  // escalates.
  failures = kDesktopFollowFailureLimit - 1;
  EXPECT_EQ(SelectDesktopFollowAction(L"Default", L"Default", false, &failures),
            DesktopFollowAction::kStay);
  EXPECT_EQ(failures, 0);
  EXPECT_EQ(SelectDesktopFollowAction(L"", L"Default", false, nullptr),
            DesktopFollowAction::kStay);
}

TEST(WorkerPolicyTest, WaitsForDesktopWhileWindowsChangesUserSession) {
  int failures = kDesktopFollowFailureLimit - 1;
  for (int sample = 0; sample < kDesktopFollowFailureLimit * 2; ++sample) {
    EXPECT_EQ(SelectDesktopFollowAction(L"", L"Default", true, &failures),
              DesktopFollowAction::kStay);
    EXPECT_EQ(failures, 0);
  }
  EXPECT_EQ(SelectDesktopFollowAction(L"Winlogon", L"Default", true,
                                      &failures),
            DesktopFollowAction::kFollow);
}

TEST(WorkerPolicyTest, IgnoresTheDesktopFlickerWindowsShowsWhileItLocks) {
  // Measured on real hardware: locking reports the sign-in desktop for well
  // under one poll period, drops the curtain back on the user's own desktop,
  // and only moves for good once a key arrives. Moving on that first sample is
  // what left capture reading a desktop Windows had stopped displaying.
  std::wstring candidate;
  EXPECT_FALSE(DesktopFollowSettled(L"Winlogon", &candidate));
  EXPECT_FALSE(DesktopFollowSettled(L"Default", &candidate));
  EXPECT_TRUE(DesktopFollowSettled(L"Default", &candidate));
  // The real move still lands on the very next agreeing sample.
  EXPECT_FALSE(DesktopFollowSettled(L"Winlogon", &candidate));
  EXPECT_TRUE(DesktopFollowSettled(L"Winlogon", &candidate));
  // An unreadable poll is never a destination and never counts toward one.
  EXPECT_FALSE(DesktopFollowSettled(L"", &candidate));
  EXPECT_FALSE(DesktopFollowSettled(L"Winlogon", &candidate));
  EXPECT_TRUE(DesktopFollowSettled(L"Winlogon", &candidate));
  // Without somewhere to keep the candidate, any readable desktop is settled.
  EXPECT_TRUE(DesktopFollowSettled(L"Default", nullptr));
  EXPECT_FALSE(DesktopFollowSettled(L"", nullptr));
}

TEST(WorkerPolicyTest, RebindsCaptureWheneverItIsNotOnTheDisplayedDesktop) {
  // Compared against what the source reports it is reading, so a rebind
  // Windows refused mid-switch is retried instead of assumed.
  EXPECT_TRUE(ShouldRebindCapture(L"Winlogon", L"Default"));
  EXPECT_TRUE(ShouldRebindCapture(L"Default", L""));
  EXPECT_FALSE(ShouldRebindCapture(L"Default", L"Default"));
  // An unreadable input desktop is no destination: staying put beats moving
  // capture somewhere nobody asked for.
  EXPECT_FALSE(ShouldRebindCapture(L"", L"Default"));
}

TEST(WorkerPolicyTest, PointerFreshnessIsPerChannelSoOneStreamCannotSilenceAnother) {
  // Motion travels on the unreliable channel; clicks and the reliable position
  // sample travel on the ordered one. They are one stream of sequence numbers
  // but two independent deliveries, so freshness has to be judged per channel.
  // Judging it against a single shared counter is what stopped the remote
  // cursor following: every click raised the bar above the motion already in
  // flight, and that motion was discarded on arrival.
  bool control_seen = false;
  uint64_t control_last = 0;
  bool pointer_seen = false;
  uint64_t pointer_last = 0;

  EXPECT_TRUE(InputSequenceIsFresh(pointer_seen, pointer_last, 10));
  pointer_seen = true;
  pointer_last = 10;

  EXPECT_TRUE(InputSequenceIsFresh(control_seen, control_last, 11));
  control_seen = true;
  control_last = 11;

  // The next motion still lands, even though a higher sequence was just
  // accepted on the other channel.
  EXPECT_TRUE(InputSequenceIsFresh(pointer_seen, pointer_last, 12));
  pointer_last = 12;

  // A genuine replay on that same channel is still refused.
  EXPECT_FALSE(InputSequenceIsFresh(pointer_seen, pointer_last, 12));
  EXPECT_FALSE(InputSequenceIsFresh(pointer_seen, pointer_last, 11));

  // And the reliable channel keeps its own ordering.
  EXPECT_FALSE(InputSequenceIsFresh(control_seen, control_last, 11));
  EXPECT_TRUE(InputSequenceIsFresh(control_seen, control_last, 13));
}

TEST(WorkerPolicyTest, WakesTheLockCurtainBeforeItTypesAnything) {
  // A locked machine rests on the curtain, which has no password box at all,
  // so a session that connects to it finds nothing to type into. That is why
  // typing alone never fired: the sign-in desktop is only reached after a key.
  EXPECT_EQ(SelectAutoUnlockStep(true, true, true, true, false, 0, 0),
            AutoUnlockStep::kRaiseCredentialUi);
  EXPECT_EQ(SelectAutoUnlockStep(true, true, true, true, true, 1, 0),
            AutoUnlockStep::kTypeSecret);
  // Waking is bounded too: the curtain can swallow a keystroke, but not
  // forever.
  EXPECT_EQ(SelectAutoUnlockStep(true, true, true, true, false,
                                 kAutoUnlockRaiseAttemptsPerLock, 0),
            AutoUnlockStep::kNone);
  // One typed attempt per lock: a wrong password must never loop an account
  // into a lockout.
  EXPECT_EQ(SelectAutoUnlockStep(true, true, true, true, true, 1,
                                 kAutoUnlockAttemptsPerLock),
            AutoUnlockStep::kNone);
  // Every guard is independently sufficient to refuse.
  EXPECT_EQ(SelectAutoUnlockStep(false, true, true, true, true, 0, 0),
            AutoUnlockStep::kNone);
  EXPECT_EQ(SelectAutoUnlockStep(true, false, true, true, true, 0, 0),
            AutoUnlockStep::kNone);
  EXPECT_EQ(SelectAutoUnlockStep(true, true, false, true, true, 0, 0),
            AutoUnlockStep::kNone);
  // An unlocked session is never typed into, whatever desktop it reports.
  EXPECT_EQ(SelectAutoUnlockStep(true, true, true, false, true, 0, 0),
            AutoUnlockStep::kNone);
}

TEST(WorkerPolicyTest, LetsAControllerRetryTheUnlockItAskedFor) {
  // Not once-per-lock: the operator asked, and it works on both the lock
  // screen and an unlocked desktop (e.g. UAC / Run-as / credential dialogs).
  EXPECT_TRUE(ShouldAcceptUnlockRequest(true, true, true, true));
  EXPECT_TRUE(ShouldAcceptUnlockRequest(true, true, true, false));
  EXPECT_FALSE(ShouldAcceptUnlockRequest(false, true, true, true));
  EXPECT_FALSE(ShouldAcceptUnlockRequest(true, false, true, true));
  EXPECT_FALSE(ShouldAcceptUnlockRequest(true, true, false, true));
  EXPECT_FALSE(ShouldAcceptUnlockRequest(false, true, true, false));
  EXPECT_FALSE(ShouldAcceptUnlockRequest(true, false, true, false));
  EXPECT_FALSE(ShouldAcceptUnlockRequest(true, true, false, false));
}

TEST(WorkerPolicyTest,
     QueuesAndResolvesPendingManualUnlockAcrossTransientDesktopSwitch) {
  EXPECT_TRUE(ShouldQueuePendingUnlockRequest(true, true, true));
  EXPECT_FALSE(ShouldQueuePendingUnlockRequest(false, true, true));
  EXPECT_FALSE(ShouldQueuePendingUnlockRequest(true, false, true));
  EXPECT_FALSE(ShouldQueuePendingUnlockRequest(true, true, false));

  const PendingUnlockState pending{"session-a", /*input_epoch=*/2,
                                   /*deadline_ms=*/5'000};
  constexpr int64_t kNowUnix = 10'000;
  constexpr int64_t kGrantExp = 60'000;
  constexpr int64_t kLeaseExp = 30'000;
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'000, kNowUnix, true, true, true,
                                  2, kGrantExp, kLeaseExp, false, true),
            PendingUnlockDecision::kWait);
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kNowUnix, true, true, true,
                                  2, kGrantExp, kLeaseExp, true, true),
            PendingUnlockDecision::kExecute);
  EXPECT_EQ(EvaluatePendingUnlock(pending, 5'001, kNowUnix, true, true, true,
                                  2, kGrantExp, kLeaseExp, true, true),
            PendingUnlockDecision::kNone);
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kNowUnix, true, true, true,
                                  2, kGrantExp, kLeaseExp, true, false),
            PendingUnlockDecision::kNone);
  // Original requesting session closed or lost control (even if another
  // controlling session still exists elsewhere): pending unlock MUST drop.
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kNowUnix, true, false, false,
                                  -1, kGrantExp, kLeaseExp, true, true),
            PendingUnlockDecision::kNone);
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kNowUnix, true, true, false,
                                  2, kGrantExp, kLeaseExp, true, true),
            PendingUnlockDecision::kNone);
  // Original session bumped input_epoch (authority rotated): MUST drop.
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kNowUnix, true, true, true,
                                  3, kGrantExp, kLeaseExp, true, true),
            PendingUnlockDecision::kNone);
  // Lease or grant expired before session->Tick runs: MUST drop instead of
  // executing unlock under an expired lease/grant.
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kLeaseExp, true, true, true,
                                  2, kGrantExp, kLeaseExp, true, true),
            PendingUnlockDecision::kNone);
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kGrantExp, true, true, true,
                                  2, kGrantExp, kLeaseExp + 40'000, true, true),
            PendingUnlockDecision::kNone);
  EXPECT_EQ(EvaluatePendingUnlock(pending, 4'500, kNowUnix, false, true, true,
                                  2, kGrantExp, kLeaseExp, true, true),
            PendingUnlockDecision::kNone);
}

TEST(WorkerPolicyTest, KeepsTheClipboardOnTheSignedInDesktopOnly) {
  EXPECT_TRUE(ClipboardAllowedOnDesktop(L"Default"));
  EXPECT_FALSE(ClipboardAllowedOnDesktop(L"Winlogon"));
  EXPECT_FALSE(ClipboardAllowedOnDesktop(L""));
  EXPECT_FALSE(ClipboardAllowedOnDesktop(L"Screen-saver"));
}

TEST(WorkerPolicyTest, FollowsEveryWindowsSessionBoundaryWithoutEndingPeer) {
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionLocked),
            WorkerEnvironmentAction::kFollowDesktop);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionUnlocked),
            WorkerEnvironmentAction::kFollowDesktop);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionUnavailable),
            WorkerEnvironmentAction::kFollowDesktop);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionAvailable),
            WorkerEnvironmentAction::kFollowDesktop);
  // Windows often coalesces unlock with logon/connect, and lock with
  // logoff/disconnect. Every combination remains an in-place picture switch.
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionUnlocked |
                                          kEnvironmentSessionAvailable),
            WorkerEnvironmentAction::kFollowDesktop);
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionLocked |
                                          kEnvironmentSessionUnavailable),
            WorkerEnvironmentAction::kFollowDesktop);
  // A real power boundary still wins over a coincident WTS notification.
  EXPECT_EQ(SelectWorkerEnvironmentAction(kEnvironmentSessionLocked |
                                          kEnvironmentSuspend),
            WorkerEnvironmentAction::kStopProtected);
}

TEST(WorkerPolicyTest, EngagesGdiAfterAnyRunOfFailedCaptures) {
  EXPECT_GT(kGdiFallbackDxgiProbeTicks, kFirstFrameWaitsBeforeGdiFallback);
  EXPECT_LT(kGdiFallbackDxgiProbeTicks, kGdiFallbackDxgiRetryTicks);
  int waits = 0;
  for (int attempt = 1; attempt < kFirstFrameWaitsBeforeGdiFallback; ++attempt) {
    EXPECT_FALSE(AdvanceGdiFallbackState(false, true, &waits));
  }
  EXPECT_TRUE(AdvanceGdiFallbackState(false, true, &waits));
  EXPECT_EQ(waits, 0);

  // A capture that succeeds clears the streak. The run of failures counts even
  // for a source that streamed happily before: locking a session invalidates
  // DXGI duplication on a desktop that was working a moment earlier.
  waits = 0;
  for (int attempt = 0; attempt < kFirstFrameWaitsBeforeGdiFallback * 2; ++attempt) {
    EXPECT_FALSE(AdvanceGdiFallbackState(true, true, &waits));
  }
  waits = kFirstFrameWaitsBeforeGdiFallback - 1;
  EXPECT_FALSE(AdvanceGdiFallbackState(true, true, &waits));
  EXPECT_EQ(waits, 0);

  // Disallowed fallback and a missing counter both stay closed.
  waits = 0;
  for (int attempt = 0; attempt < kFirstFrameWaitsBeforeGdiFallback * 2; ++attempt) {
    EXPECT_FALSE(AdvanceGdiFallbackState(false, false, &waits));
  }
  EXPECT_FALSE(AdvanceGdiFallbackState(false, true, nullptr));
}

TEST(WorkerPolicyTest, RequiresANewDxgiFrameBeforeLeavingGdiFallback) {
  EXPECT_TRUE(CanReuseCaptureFrameAfterWait(
      CaptureWaitPolicy::kReuseLastFrame, true));
  EXPECT_FALSE(CanReuseCaptureFrameAfterWait(
      CaptureWaitPolicy::kReuseLastFrame, false));
  EXPECT_FALSE(CanReuseCaptureFrameAfterWait(
      CaptureWaitPolicy::kRequireFreshFrame, true));
}

TEST(WorkerPolicyTest, SkipsCopyingUninitializedDxgiFramesWithoutLastPresent) {
  EXPECT_FALSE(HasDxgiDesktopImageUpdate(0));
  EXPECT_TRUE(HasDxgiDesktopImageUpdate(1));
  EXPECT_TRUE(HasDxgiDesktopImageUpdate(123'456'789LL));

  // Cold-start or post-reset duplication (no prior DXGI desktop frame):
  // LastPresentTime == 0 must wait rather than copying an all-zero/black texture.
  EXPECT_EQ(ClassifyDxgiAcquiredFrame(0, CaptureWaitPolicy::kReuseLastFrame, false),
            DxgiAcquiredFrameAction::kWaitForDesktopImage);

  // GDI -> DXGI re-probe (kRequireFreshFrame): even if last_frame_ exists from GDI,
  // LastPresentTime == 0 must NOT promote DXGI or copy an uninitialized texture.
  EXPECT_EQ(
      ClassifyDxgiAcquiredFrame(0, CaptureWaitPolicy::kRequireFreshFrame, true),
      DxgiAcquiredFrameAction::kWaitForDesktopImage);
  EXPECT_EQ(ClassifyDxgiAcquiredFrame(0, CaptureWaitPolicy::kRequireFreshFrame,
                                      false),
            DxgiAcquiredFrameAction::kWaitForDesktopImage);

  // Steady-state DXGI with a valid prior DXGI desktop frame:
  // pointer-only LastPresentTime == 0 reuses last_frame_ without touching staging_.
  EXPECT_EQ(ClassifyDxgiAcquiredFrame(0, CaptureWaitPolicy::kReuseLastFrame, true),
            DxgiAcquiredFrameAction::kReuseLastFrame);

  // Any nonzero LastPresentTime carries an actual desktop image update.
  EXPECT_EQ(
      ClassifyDxgiAcquiredFrame(42, CaptureWaitPolicy::kReuseLastFrame, false),
      DxgiAcquiredFrameAction::kCopyDesktopImage);
  EXPECT_EQ(
      ClassifyDxgiAcquiredFrame(42, CaptureWaitPolicy::kRequireFreshFrame, false),
      DxgiAcquiredFrameAction::kCopyDesktopImage);
  EXPECT_EQ(
      ClassifyDxgiAcquiredFrame(42, CaptureWaitPolicy::kReuseLastFrame, true),
      DxgiAcquiredFrameAction::kCopyDesktopImage);
}

TEST(WorkerPolicyTest, DebouncesDisplayTopologyUntilItStabilizes) {
  int remaining = 0;
  EXPECT_FALSE(AdvanceTopologyRefreshDebounce(true, &remaining));
  EXPECT_EQ(remaining, kTopologyRefreshDebounceTicks);
  for (int tick = 1; tick < kTopologyRefreshDebounceTicks; ++tick) {
    EXPECT_FALSE(AdvanceTopologyRefreshDebounce(false, &remaining));
  }
  EXPECT_TRUE(AdvanceTopologyRefreshDebounce(false, &remaining));
  EXPECT_EQ(remaining, 0);
  EXPECT_FALSE(AdvanceTopologyRefreshDebounce(false, &remaining));
  EXPECT_FALSE(AdvanceTopologyRefreshDebounce(true, nullptr));
}

TEST(WorkerPolicyTest, DetectsOnlyARealCompositorProcessReplacement) {
  DWORD previous_process_id = 0;
  EXPECT_FALSE(AdvanceCompositorProcessGeneration(0, &previous_process_id));
  EXPECT_EQ(previous_process_id, 0u);
  EXPECT_FALSE(
      AdvanceCompositorProcessGeneration(101, &previous_process_id));
  EXPECT_EQ(previous_process_id, 101u);
  EXPECT_FALSE(
      AdvanceCompositorProcessGeneration(101, &previous_process_id));
  EXPECT_FALSE(AdvanceCompositorProcessGeneration(0, &previous_process_id));
  EXPECT_EQ(previous_process_id, 101u);
  EXPECT_TRUE(AdvanceCompositorProcessGeneration(202, &previous_process_id));
  EXPECT_EQ(previous_process_id, 202u);
  EXPECT_FALSE(AdvanceCompositorProcessGeneration(303, nullptr));
}

TEST(WorkerPolicyTest, SkipsCompositorPollingWhileIdleOrProcessAlive) {
  // When no remote desktop sessions are active, compositor polling is always skipped.
  EXPECT_FALSE(ShouldPollCompositorPid(false, false));
  EXPECT_FALSE(ShouldPollCompositorPid(false, true));

  // While sessions are active and the tracked process is alive, polling is skipped.
  EXPECT_FALSE(ShouldPollCompositorPid(true, true));

  // While sessions are active and the tracked process is dead or untracked, poll is required.
  EXPECT_TRUE(ShouldPollCompositorPid(true, false));
}

TEST(WorkerPolicyTest, RespectsCompositorPollingBudgetAndConfirmedExit) {
  // Idle: never polls regardless of ticks or exit state.
  EXPECT_FALSE(ShouldPollCompositorPidWithBudget(false, false, true, 4));
  EXPECT_FALSE(ShouldPollCompositorPidWithBudget(false, true, false, 0));

  // Active with tracked process alive: never polls.
  EXPECT_FALSE(ShouldPollCompositorPidWithBudget(true, true, false, 4));

  // Active with untracked/restricted handle: throttled to 4 ticks (1s budget).
  EXPECT_FALSE(ShouldPollCompositorPidWithBudget(true, false, false, 1));
  EXPECT_FALSE(ShouldPollCompositorPidWithBudget(true, false, false, 2));
  EXPECT_FALSE(ShouldPollCompositorPidWithBudget(true, false, false, 3));
  EXPECT_TRUE(ShouldPollCompositorPidWithBudget(true, false, false, 4));

  // Active with confirmed exit or respawn pending: polls immediately (tick 0).
  EXPECT_TRUE(ShouldPollCompositorPidWithBudget(true, false, true, 0));
}

TEST(WorkerPolicyTest, AdvancesCompositorProcessMonitoringWithRespawnTracking) {
  DWORD previous_pid = 101;

  // Restricted handle / query failure: returns 0 with no prior exit -> stays not pending.
  CompositorScanUpdate update =
      AdvanceCompositorProcessMonitoring(0, &previous_pid, false);
  EXPECT_FALSE(update.compositor_restarted);
  EXPECT_FALSE(update.respawn_pending);
  EXPECT_EQ(previous_pid, 101u);

  // Confirmed exit 101 -> 0 -> 202:
  // Step 1: 0 returned while waiting for respawn -> remains pending, retains 101.
  update = AdvanceCompositorProcessMonitoring(0, &previous_pid, true);
  EXPECT_FALSE(update.compositor_restarted);
  EXPECT_TRUE(update.respawn_pending);
  EXPECT_EQ(previous_pid, 101u);

  // Step 2: 202 appears -> triggers restart, clears pending, updates previous_pid to 202.
  update = AdvanceCompositorProcessMonitoring(202, &previous_pid, true);
  EXPECT_TRUE(update.compositor_restarted);
  EXPECT_FALSE(update.respawn_pending);
  EXPECT_EQ(previous_pid, 202u);

  // Same PID 202 -> no restart.
  update = AdvanceCompositorProcessMonitoring(202, &previous_pid, false);
  EXPECT_FALSE(update.compositor_restarted);
  EXPECT_FALSE(update.respawn_pending);
  EXPECT_EQ(previous_pid, 202u);
}

TEST(WorkerPolicyTest, AppliesCompositorRestartOnlyToMatchingActiveCohort) {
  // Restart detected for cohort 1 while cohort 1 is active -> applied.
  EXPECT_TRUE(ShouldApplyCompositorRestartToCohort(true, true, 1, 1));

  // Restart detected for cohort 1 after session closed (inactive) -> discarded.
  EXPECT_FALSE(ShouldApplyCompositorRestartToCohort(true, false, 1, 1));

  // Restart detected for cohort 1, but signaling thread already moved to cohort 2 (session B) -> discarded.
  EXPECT_FALSE(ShouldApplyCompositorRestartToCohort(true, true, 2, 1));

  // No restart event detected -> never applied.
  EXPECT_FALSE(ShouldApplyCompositorRestartToCohort(false, true, 1, 1));
}

TEST(WorkerPolicyTest, TerminatesWatchdogOnAcceptedCleanupOrBlockedSignaling) {
  // Accepted recovery: sessions became inactive during StopAll cleanup -> terminates on timeout.
  EXPECT_TRUE(ShouldWatchdogTerminateOnTimeout(true, false, 1, 1));

  // Accepted recovery: still active -> terminates on timeout.
  EXPECT_TRUE(ShouldWatchdogTerminateOnTimeout(true, true, 1, 1));

  // Unaccepted recovery: signaling thread already moved to new cohort 2 -> does NOT terminate.
  EXPECT_FALSE(ShouldWatchdogTerminateOnTimeout(false, true, 2, 1));

  // Unaccepted recovery: signaling thread blocked before callback while cohort 1 still active -> terminates.
  EXPECT_TRUE(ShouldWatchdogTerminateOnTimeout(false, true, 1, 1));

  // Unaccepted recovery: inactive and never accepted -> does NOT terminate.
  EXPECT_FALSE(ShouldWatchdogTerminateOnTimeout(false, false, 0, 1));
}

TEST(WorkerPolicyTest, SimulatesWatchdogRecoveryCausalInterleaving) {
  // Scenario 1: Recovery accepted on signaling thread for cohort 1.
  // Signaling thread enters StopAllOnSignaling, publishing has_active_sessions = false.
  // Then signaling thread hangs in Hide() -> LocalIndicator -> SendMessageW or DXGI reset.
  // Watchdog fires timeout: recovery_accepted is true, active has_active_sessions is false.
  // Must terminate the process!
  std::atomic<bool> recovery_accepted{false};
  bool active_sessions = true;
  uint64_t epoch = 1;
  const uint64_t watchdog_cohort = 1;

  if (ShouldApplyCompositorRestartToCohort(true, active_sessions, epoch,
                                           watchdog_cohort)) {
    recovery_accepted.store(true, std::memory_order_release);
    // Cleanup begins: sessions cleared
    active_sessions = false;
  }
  // Watchdog times out during hung cleanup:
  EXPECT_TRUE(ShouldWatchdogTerminateOnTimeout(
      recovery_accepted.load(std::memory_order_acquire), active_sessions, epoch,
      watchdog_cohort));

  // Scenario 2: Unaccepted recovery when session cohort changed.
  // Session 1 ends, session 2 (epoch 2) connects before maintenance callback executes.
  recovery_accepted.store(false, std::memory_order_release);
  active_sessions = true;
  epoch = 2;
  if (ShouldApplyCompositorRestartToCohort(true, active_sessions, epoch,
                                           watchdog_cohort)) {
    recovery_accepted.store(true, std::memory_order_release);
  }
  // Watchdog times out:
  EXPECT_FALSE(ShouldWatchdogTerminateOnTimeout(
      recovery_accepted.load(std::memory_order_acquire), active_sessions, epoch,
      watchdog_cohort));

  // Scenario 3: Signaling thread blocked before callback while cohort 1 active.
  recovery_accepted.store(false, std::memory_order_release);
  active_sessions = true;
  epoch = 1;
  // Watchdog times out:
  EXPECT_TRUE(ShouldWatchdogTerminateOnTimeout(
      recovery_accepted.load(std::memory_order_acquire), active_sessions, epoch,
      watchdog_cohort));
}

TEST(WorkerPolicyTest, SelectsStableThenPrimaryThenAvailableDisplay) {
  const std::vector<DisplaySelectionCandidate> displays = {
      {"old", false, false}, {"primary", true, true}, {"other", false, true}};
  EXPECT_EQ(SelectDisplayAfterTopologyChange(displays, "other"), 2u);
  EXPECT_EQ(SelectDisplayAfterTopologyChange(displays, "old"), 1u);
  EXPECT_EQ(SelectDisplayAfterTopologyChange({{"none", true, false}}, "none"),
            1u);
}

TEST(WorkerPolicyTest, LeavesTheHeadlessDisplayWhenARealDisplayAppears) {
  const std::vector<DisplaySelectionCandidate> displays = {
      {"headless", true, true, true},
      {"real-secondary", false, true, false},
      {"real-primary", true, true, false}};
  EXPECT_EQ(SelectDisplayAfterTopologyChange(displays, "headless"), 2u);
  EXPECT_EQ(SelectDisplayAfterTopologyChange(displays, "real-secondary"), 1u);
  EXPECT_EQ(SelectDisplayAfterTopologyChange(
                {{"headless", true, true, true}}, "headless"),
            0u);
}

TEST(WorkerPolicyTest, RequiresExplicitChoiceWhenSelectedDisplayDisappears) {
  const std::vector<DisplaySelectionCandidate> displays = {
      {"new-primary", true, true, false},
      {"new-secondary", false, true, false}};
  EXPECT_TRUE(DisplaySelectionRequiresExplicitChoice(displays, "removed"));
  EXPECT_FALSE(
      DisplaySelectionRequiresExplicitChoice(displays, "new-secondary"));
  EXPECT_FALSE(DisplaySelectionRequiresExplicitChoice(displays, ""));
}

TEST(WorkerPolicyTest, KeepsTheScreensOwnModeInTheOfferedList) {
  // Drivers enumerate in their own order and repeat every size once per refresh
  // rate and colour depth, so the list is deduplicated, sorted and only then
  // trimmed — and the mode the screen is actually running is never the one
  // dropped, whatever the driver reported.
  std::vector<DisplayMode> modes{{1280, 720}, {1280, 720}, {1600, 900},
                                 {320, 240},  {1024, 768}};
  FinalizeDisplayModeList(&modes, 1366, 768);
  ASSERT_EQ(modes.size(), 4u);
  EXPECT_EQ(modes[0].width, 1600);
  EXPECT_EQ(modes[1].width, 1366);  // the current mode, absent from the driver
  EXPECT_EQ(modes[2].width, 1280);
  EXPECT_EQ(modes[3].width, 1024);

  // Beyond the cap the current mode still survives, at the cost of the
  // smallest size that would otherwise have made it.
  std::vector<DisplayMode> many;
  for (size_t index = 0; index < kMaxDisplayModes + 4; ++index) {
    many.push_back({3840 - static_cast<int>(index) * 8, 2160});
  }
  FinalizeDisplayModeList(&many, 800, 600);
  EXPECT_EQ(many.size(), kMaxDisplayModes);
  EXPECT_TRUE(std::any_of(many.begin(), many.end(), [](const DisplayMode& mode) {
    return mode.width == 800 && mode.height == 600;
  }));

  // A display whose driver reports nothing still offers what it is running.
  std::vector<DisplayMode> empty;
  FinalizeDisplayModeList(&empty, 1920, 1080);
  ASSERT_EQ(empty.size(), 1u);
  EXPECT_EQ(empty[0].height, 1080);

  // A current mode outside the bounds is not smuggled in by being current.
  std::vector<DisplayMode> tiny;
  FinalizeDisplayModeList(&tiny, 320, 240);
  EXPECT_TRUE(tiny.empty());
}

TEST(WorkerPolicyTest, BoundsDisplayModesInsteadOfEnumeratingThem) {
  EXPECT_TRUE(IsAllowedRemoteDisplayMode(1280, 720));
  EXPECT_TRUE(IsAllowedRemoteDisplayMode(3840, 2160));
  // Which resolutions exist is the driver's answer. A monitor-less GPU usually
  // offers exactly 1024x768, and refusing it here is what left the operator
  // clicking sizes that could never apply.
  EXPECT_TRUE(IsAllowedRemoteDisplayMode(1024, 768));
  EXPECT_TRUE(IsAllowedRemoteDisplayMode(800, 600));
  EXPECT_TRUE(IsAllowedRemoteDisplayMode(3840, 1080));
  // Bounds still hold.
  EXPECT_FALSE(IsAllowedRemoteDisplayMode(320, 240));
  EXPECT_FALSE(IsAllowedRemoteDisplayMode(kMaxRemoteDisplayEdge + 1, 1080));
  EXPECT_FALSE(IsAllowedRemoteDisplayMode(0, 0));
}

TEST(WorkerPolicyTest, AllowsOnlyFixedDpiScalesAndRecommendsPerResolution) {
  for (const int percent : {100, 125, 150, 175, 200, 225, 250, 300})
    EXPECT_TRUE(IsAllowedRemoteDisplayScale(percent));
  EXPECT_FALSE(IsAllowedRemoteDisplayScale(110));
  EXPECT_FALSE(IsAllowedRemoteDisplayScale(500));
  EXPECT_EQ(RecommendedRemoteDisplayScale(1280, 720), 125);
  EXPECT_EQ(RecommendedRemoteDisplayScale(1920, 1080), 150);
  EXPECT_EQ(RecommendedRemoteDisplayScale(2560, 1440), 175);
  EXPECT_EQ(RecommendedRemoteDisplayScale(3840, 2160), 225);
  EXPECT_EQ(RecommendedRemoteDisplayScale(1024, 768), 100);
  // An arbitrary driver-reported size still lands in a band.
  EXPECT_EQ(RecommendedRemoteDisplayScale(1600, 900), 125);
  EXPECT_EQ(RecommendedRemoteDisplayScale(2048, 1152), 150);
}

TEST(WorkerPolicyTest, RequiresPresentedFrameGeometryForSelectedDisplay) {
  EXPECT_TRUE(PresentedFrameMatchesDisplay(1920, 1080, 3840, 2160));
  EXPECT_TRUE(PresentedFrameMatchesDisplay(1600, 900, 3840, 2160));
  EXPECT_TRUE(PresentedFrameMatchesDisplay(900, 1600, 1080, 1920));
  EXPECT_TRUE(PresentedFrameMatchesDisplay(1364, 768, 1920, 1080));
  EXPECT_FALSE(PresentedFrameMatchesDisplay(1920, 1080, 1080, 1920));
  EXPECT_FALSE(PresentedFrameMatchesDisplay(1600, 900, 2560, 1600));
  EXPECT_FALSE(PresentedFrameMatchesDisplay(0, 1080, 1920, 1080));
  EXPECT_FALSE(PresentedFrameMatchesDisplay(16'385, 1080, 1920, 1080));
}

TEST(WorkerPolicyTest, EnforcesQueueAndKeyframePolicy) {
  EXPECT_TRUE(EncoderQueueHasCapacity(2, 3));
  EXPECT_FALSE(EncoderQueueHasCapacity(3, 3));
  EXPECT_FALSE(EncoderQueueHasCapacity(0, 0));
  EXPECT_TRUE(EncoderKeyFrameRequested(true, false));
  EXPECT_TRUE(EncoderKeyFrameRequested(false, true));
  EXPECT_FALSE(EncoderKeyFrameRequested(false, false));
  EXPECT_FALSE(HardwareEncoderShouldFallback(0, 3, 3));
  EXPECT_FALSE(HardwareEncoderShouldFallback(1, 2, 3));
  EXPECT_TRUE(HardwareEncoderShouldFallback(1, 3, 3));
  EXPECT_TRUE(HardwareEncoderShouldFallback(3, 0, 3));
}

TEST(WorkerPolicyTest, FallsBackOnlyAfterSustainedMissedFrameBudgets) {
  // Healthy GPU latency (even 8-48 ms across 60/120/240 fps) must NEVER
  // accumulate slow frames or demote hardware encoding to CPU software.
  EXPECT_EQ(UpdateHardwareSlowFrameCount(8'000, 240, 5), 0u);
  EXPECT_EQ(UpdateHardwareSlowFrameCount(25'000, 120, 5), 0u);
  EXPECT_EQ(UpdateHardwareSlowFrameCount(48'000, 60, 5), 0u);
  EXPECT_EQ(UpdateHardwareSlowFrameCount(80'000, 240, 5), 0u);

  // Sustained extreme latency above the 80 ms real-time floor falls back.
  size_t slow_frames = 0;
  for (size_t index = 0; index < kHardwareSlowFrameLimit - 1; ++index) {
    slow_frames = UpdateHardwareSlowFrameCount(90'000, 240, slow_frames);
    EXPECT_FALSE(HardwareEncoderThroughputShouldFallback(slow_frames));
  }
  slow_frames = UpdateHardwareSlowFrameCount(90'000, 240, slow_frames);
  EXPECT_TRUE(HardwareEncoderThroughputShouldFallback(slow_frames));

  EXPECT_EQ(UpdateHardwareSlowFrameCount(33'000, 30, slow_frames), 0u);
  // 10 fps keeps the larger 105 ms budget; 90 ms is within budget while 120 ms misses.
  EXPECT_EQ(UpdateHardwareSlowFrameCount(90'000, 10, slow_frames), 0u);
  EXPECT_EQ(UpdateHardwareSlowFrameCount(120'000, 10, 0), 1u);
  EXPECT_EQ(UpdateHardwareSlowFrameCount(-1, 30, slow_frames), 0u);
  EXPECT_EQ(UpdateHardwareSlowFrameCount(90'000, 0, slow_frames), 0u);
}

TEST(WorkerPolicyTest, ToleratesCaptureJitterWhileEnforcingLowerFpsCaps) {
  // 60 fps nominal (16,666 us): 15,000 us arrival (10% jitter) is NOT dropped.
  EXPECT_FALSE(ShouldThrottleEncodedFrameInterval(100'000 + 15'000, 100'000, 60));
  // 240 fps nominal (4,166 us): 3,700 us arrival (~11% jitter) is NOT dropped.
  EXPECT_FALSE(ShouldThrottleEncodedFrameInterval(100'000 + 3'700, 100'000, 240));
  // Lower FPS caps still drop frames arriving at higher source cadence.
  EXPECT_TRUE(ShouldThrottleEncodedFrameInterval(100'000 + 16'666, 100'000, 15));
  EXPECT_FALSE(ShouldThrottleEncodedFrameInterval(100'000 + 66'666, 100'000, 15));
  EXPECT_TRUE(ShouldThrottleEncodedFrameInterval(100'000 + 16'666, 100'000, 30));
  EXPECT_FALSE(ShouldThrottleEncodedFrameInterval(100'000 + 33'333, 100'000, 30));
  // First frame is never throttled.
  EXPECT_FALSE(ShouldThrottleEncodedFrameInterval(100'000, 0, 240));
}

TEST(WorkerPolicyTest, AcquiresAndReleasesHighResolutionTimer) {
  ScopedHighResolutionTimer timer(1);
  EXPECT_TRUE(timer.active());
  EXPECT_EQ(timer.period_ms(), 1u);
}

TEST(WorkerPolicyTest, KeepsHardwareFallbackStickyAcrossRateReconfiguration) {
  EXPECT_TRUE(ShouldAttemptHardwareEncoder(true, false));
  EXPECT_FALSE(ShouldAttemptHardwareEncoder(true, true));
  EXPECT_FALSE(ShouldAttemptHardwareEncoder(false, false));
  EXPECT_FALSE(ShouldAttemptHardwareEncoder(false, true));
}

TEST(WorkerPolicyTest, AcceptsZeroAsTheFirstChannelSequenceOnly) {
  EXPECT_TRUE(InputSequenceIsFresh(false, 0, 0));
  EXPECT_TRUE(InputSequenceIsFresh(false, 42, 0));
  EXPECT_FALSE(InputSequenceIsFresh(true, 0, 0));
  EXPECT_TRUE(InputSequenceIsFresh(true, 0, 1));
  EXPECT_FALSE(InputSequenceIsFresh(true, 2, 1));
}

TEST(WorkerPolicyTest, OrdersIdleAuthorityAndLeaseExpiry) {
  EXPECT_STREQ(SessionExpiryReason(100, 200, 150, true), "idle_timeout");
  EXPECT_STREQ(SessionExpiryReason(200, 200, 250, false),
               "authority_expired");
  EXPECT_STREQ(SessionExpiryReason(160, 200, 150, false), "lease_expired");
  EXPECT_EQ(SessionExpiryReason(100, 200, 150, false), nullptr);
}

// REPRODUCTION: prior to the empty-topology-grace fix, the worker had no
// bounded counter between transient DXGI/DWM dips and the terminal
// `media_unavailable` emission in Maintenance() / RefreshTopologyOnSignaling()
// / RefreshDisplays(). This test calls the helper that did not yet exist and
// the constant that did not yet exist. On the unfixed worker, this file fails
// to compile (proving the missing bounded grace), then passes once the helper
// lands in worker_policy.{h,cc} and is wired into worker_main.cc.
TEST(WorkerPolicyTest, DelaysEmptyTopologyActionUntilGraceExceeded) {
  EXPECT_EQ(kEmptyTopologyGraceTicks, kTopologyRefreshDebounceTicks);

  int consecutive = 0;
  for (int tick = 1; tick < kEmptyTopologyGraceTicks; ++tick) {
    EXPECT_FALSE(AdvanceEmptyTopologyConsecutive(&consecutive));
  }
  EXPECT_FALSE(AdvanceEmptyTopologyConsecutive(&consecutive));
  EXPECT_TRUE(AdvanceEmptyTopologyConsecutive(&consecutive));
  EXPECT_EQ(consecutive, 0);
  EXPECT_FALSE(AdvanceEmptyTopologyConsecutive(nullptr));
}

TEST(WorkerPolicyTest, SkipsShutdownOnlyForLegacyIntelHardwareMft) {
  // Software MFTs always run IMFShutdown, drain, and quality recreate even
  // when legacy Intel DLLs exist.
  EXPECT_FALSE(IsLegacyIntelHardwareMft(false, 6u));
  EXPECT_FALSE(IsLegacyIntelHardwareMft(false, 0u));
  EXPECT_FALSE(IsLegacyIntelHardwareMft(false, std::nullopt));
  EXPECT_TRUE(ShouldCallHardwareMftShutdown(false, 6u));
  EXPECT_TRUE(ShouldCallHardwareMftShutdown(false, 0u));
  EXPECT_TRUE(ShouldCallHardwareMftShutdown(false, std::nullopt));
  EXPECT_TRUE(ShouldDrainHardwareMftOnRelease(false, 6u));
  EXPECT_TRUE(ShouldDrainHardwareMftOnRelease(false, 0u));
  EXPECT_TRUE(ShouldDrainHardwareMftOnRelease(false, std::nullopt));
  EXPECT_TRUE(ShouldRecreateHardwareMftForQualityChange(false, 6u));
  EXPECT_TRUE(ShouldRecreateHardwareMftForQualityChange(false, 0u));
  EXPECT_TRUE(ShouldRecreateHardwareMftForQualityChange(false, std::nullopt));

  // IvyBridge / legacy mfx_mft_h264ve_64.dll < 7.0 skips hardware IMFShutdown,
  // drain, and quality-switch teardown/recreate.
  for (const uint32_t major : {0u, 5u, 6u}) {
    EXPECT_TRUE(IsLegacyIntelHardwareMft(true, major));
    EXPECT_FALSE(ShouldCallHardwareMftShutdown(true, major));
    EXPECT_FALSE(ShouldDrainHardwareMftOnRelease(true, major));
    EXPECT_FALSE(ShouldRecreateHardwareMftForQualityChange(true, major));
  }

  // Modern Intel (>= 7.0) and non-Intel / unprobed hardware keep IMFShutdown,
  // drain, and quality-switch recreate.
  for (const std::optional<uint32_t> major :
       {std::optional<uint32_t>(7u), std::optional<uint32_t>(10u),
        std::optional<uint32_t>(std::nullopt)}) {
    EXPECT_FALSE(IsLegacyIntelHardwareMft(true, major));
    EXPECT_TRUE(ShouldCallHardwareMftShutdown(true, major));
    EXPECT_TRUE(ShouldDrainHardwareMftOnRelease(true, major));
    EXPECT_TRUE(ShouldRecreateHardwareMftForQualityChange(true, major));
  }
}

TEST(WorkerPolicyTest, ScalesDynamicMftMeanBitrateWithinSafeBounds) {
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(12'000'000u, 30, 30, 200'000'000u),
            12'000'000u);
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(12'000'000u, 30, 60, 200'000'000u),
            6'000'000u);
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(24'000'000u, 30, 240, 200'000'000u),
            3'000'000u);
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(12'000'000u, 60, 30, 200'000'000u),
            24'000'000u);

  // Guard against zero FPS or zero bitrate inputs.
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(0u, 30, 60, 200'000'000u), 0u);
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(12'000'000u, 0, 60, 200'000'000u),
            12'000'000u);
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(12'000'000u, 30, 0, 200'000'000u),
            12'000'000u);

  // Prevent 32-bit overflow on 190 Mbps transitions and enforce SW/HW ceilings.
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(190'000'000u, 30, 60, 200'000'000u),
            95'000'000u);
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(190'000'000u, 240, 30, 200'000'000u),
            200'000'000u);
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(25'000'000u, 60, 30, 25'000'000u),
            25'000'000u);

  // Congestion floor (~700 kbps) scales smoothly without dropping to zero.
  EXPECT_EQ(ComputeDynamicMftMeanBitrateBps(700'000u, 30, 240, 200'000'000u),
            87'500u);
}

TEST(WorkerPolicyTest, MarksUnlockedDesktopSecretSuccessImmediatelyWhileGatingLockScreen) {
  // Unlocked desktop (UAC / credential prompt): mark success only when text AND Enter down/up succeeded.
  EXPECT_TRUE(ShouldMarkUnlockedSecretSuccess(/*session_locked=*/false,
                                              /*typed_ok=*/true,
                                              /*enter_down_ok=*/true,
                                              /*enter_up_ok=*/true));
  EXPECT_FALSE(ShouldMarkUnlockedSecretSuccess(/*session_locked=*/false,
                                               /*typed_ok=*/false,
                                               /*enter_down_ok=*/true,
                                               /*enter_up_ok=*/true));
  EXPECT_FALSE(ShouldMarkUnlockedSecretSuccess(/*session_locked=*/false,
                                               /*typed_ok=*/true,
                                               /*enter_down_ok=*/false,
                                               /*enter_up_ok=*/true));
  EXPECT_FALSE(ShouldMarkUnlockedSecretSuccess(/*session_locked=*/false,
                                               /*typed_ok=*/true,
                                               /*enter_down_ok=*/true,
                                               /*enter_up_ok=*/false));
  // Lock screen: keep waiting for IsTypedUnlockSuccess() lock -> unlocked transition.
  EXPECT_FALSE(ShouldMarkUnlockedSecretSuccess(/*session_locked=*/true,
                                               /*typed_ok=*/true,
                                               /*enter_down_ok=*/true,
                                               /*enter_up_ok=*/true));
  EXPECT_FALSE(ShouldMarkUnlockedSecretSuccess(/*session_locked=*/true,
                                               /*typed_ok=*/false,
                                               /*enter_down_ok=*/true,
                                               /*enter_up_ok=*/true));
}

}  // namespace
}  // namespace imcodes::rd
