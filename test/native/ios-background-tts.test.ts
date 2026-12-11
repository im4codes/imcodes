import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let scratchDir = '';
afterEach(async () => {
  if (scratchDir) {
    await rm(scratchDir, { recursive: true, force: true });
    scratchDir = '';
  }
});

describe('iOS background & lock-screen TTS contract', () => {
  it('declares UIBackgroundModes audio alongside remote-notification in Info.plist', async () => {
    const infoPlistUrl = new URL('../../web/ios/App/App/Info.plist', import.meta.url);
    const plist = await readFile(infoPlistUrl, 'utf8');
    expect(plist).toContain('<key>UIBackgroundModes</key>');
    expect(plist).toContain('<string>remote-notification</string>');
    expect(plist).toContain('<string>audio</string>');

    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('plutil', ['-lint', infoPlistUrl.pathname]);
      expect(stdout).toContain('OK');
    }
  });

  it('implements AVAudioPlayerDelegate, playAudio, and unified stop/isSpeaking in StreamingSpeechPlugin.swift', async () => {
    const swiftUrl = new URL(
      '../../web/plugins/streaming-speech/ios/Sources/StreamingSpeechPlugin/StreamingSpeechPlugin.swift',
      import.meta.url,
    );
    const source = await readFile(swiftUrl, 'utf8');

    expect(source).toContain('AVAudioPlayerDelegate');
    expect(source).toContain('CAPPluginMethod(name: "playAudio", returnType: CAPPluginReturnPromise)');
    expect(source).toContain('@objc public func playAudio(_ call: CAPPluginCall)');
    expect(source).toContain('audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool)');
    expect(source).toContain('audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?)');
    expect(source).toContain('(audioPlayer?.isPlaying ?? false)');
    expect(source).toContain('call.getString("playbackId")');
    expect(source).toContain('ttsInterruptionGuard.admitStart');
    expect(source).toContain('import os');
    expect(source).toContain('Logger(subsystem: "com.im.codes.speech", category: "speech")');
    expect(source).toContain('AudioConfigurationChangePolicy');
    expect(source).toContain('AudioConfigurationRecoveryTracker');
    expect(source).toContain('recoverActiveCaptureOnAudioQueue(');
    // Privacy safety: route logger inspects portType only (never portName), coordinator partial/final never log text,
    // and no os.Logger / logSpeechEvent call may interpolate free-form error text (localizedDescription, message, detail).
    expect(source).not.toContain('portName');
    const partialLogMatch = source.match(/case \.partial[\s\S]*?case \.final[\s\S]*?case \.error/);
    expect(partialLogMatch?.[0]).toBeTruthy();
    expect(partialLogMatch?.[0]).not.toContain('logSpeechEvent');
    expect(partialLogMatch?.[0]).not.toContain('speechLogger');
    const speechLogLines = source
      .split('\n')
      .filter((line) => line.includes('logSpeechEvent(') || line.includes('speechLogger.'))
      .filter((line) => !line.includes('private func logSpeechEvent(') && !line.includes('Self.speechLogger.notice('));
    expect(speechLogLines.length).toBeGreaterThan(10);
    for (const line of speechLogLines) {
      expect(line).not.toContain('localizedDescription');
      expect(line).not.toMatch(/\bmessage=\\\(|\bdetail=\\\(|\berr=\\\(/);
    }

    const policyStart = source.indexOf('struct RawPcmEncodedChunk: Equatable {');
    const policyEnd = source.indexOf('/// Thread-safe foreground gate');
    expect(policyStart).toBeGreaterThan(0);
    expect(policyEnd).toBeGreaterThan(policyStart);
    const policySlice = source.slice(policyStart, policyEnd);
    expect(policySlice).toContain('final class RawPcmChunkEncoder');
    expect(policySlice).toContain('RawPcmCaptureStream');
    expect(policySlice).toContain('TtsBackgroundLifecyclePolicy');
    expect(policySlice).toContain('VoiceCaptureTeardownPolicy');
    expect(policySlice).toContain('VoiceCaptureStartupMetrics');
    expect(policySlice).toContain('shouldFinalizeCaptureReleaseOnDeactivation(');
    expect(source).toContain('deactivateAudioSessionOnAudioQueue(preserveCaptureAttemptMetrics: Bool = false)');
    expect(source).toContain('deactivateAudioSessionOnAudioQueue(preserveCaptureAttemptMetrics: preserveActiveTapOwnership)');
    expect(source).toContain('pendingCycleDeactivationReleasedHardwareOnAudioQueue');
    expect(policySlice).not.toMatch(/\b(import\s+UIKit|import\s+AVFoundation|import\s+Capacitor|CAPPlugin)\b/);
    const policyCodeOnly = policySlice
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    expect(policyCodeOnly).not.toMatch(/\b(AVAudioSession|CAPLog|UIApplication)\b/);
  });

  it.skipIf(process.platform !== 'darwin')(
    'executes Swift TtsBackgroundLifecyclePolicy, TtsAudioSessionReleasePolicy, and TtsAudioPayloadValidator',
    async () => {
      const swiftUrl = new URL(
        '../../web/plugins/streaming-speech/ios/Sources/StreamingSpeechPlugin/StreamingSpeechPlugin.swift',
        import.meta.url,
      );
      const source = await readFile(swiftUrl, 'utf8');
      const start = source.indexOf('struct RawPcmEncodedChunk: Equatable {');
      const end = source.indexOf('/// Thread-safe foreground gate');
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const slice = source.slice(start, end);

      scratchDir = await mkdtemp(join(tmpdir(), 'imcodes-ios-bg-tts-'));
      const swiftFile = join(scratchDir, 'TtsPolicyCheck.swift');
      const binFile = join(scratchDir, 'tts-policy-check');

      await writeFile(
        swiftFile,
        `import Foundation

${slice}

func require(_ cond: @autoclosure () -> Bool, _ msg: String) {
    if !cond() {
        FileHandle.standardError.write(Data(("FAIL: " + msg + "\\n").utf8))
        exit(1)
    }
}

// 1. Inter-segment natural finish defers session release briefly; explicit stop/error/interruption/preempt release immediately.
require(
    TtsAudioSessionReleasePolicy.decide(reason: .naturalFinish)
        == .deferRelease(delaySeconds: TtsAudioSessionReleasePolicy.interSegmentGraceSeconds),
    "naturalFinish must defer session release"
)
require(
    TtsAudioSessionReleasePolicy.interSegmentGraceSeconds > 0
        && TtsAudioSessionReleasePolicy.interSegmentGraceSeconds <= 2.0,
    "interSegmentGraceSeconds must be bounded within (0, 2.0]"
)
for reason in [TtsPlaybackStopReason.explicitStop, .cancelled, .audioSessionInterruption, .playbackError, .capturePreempted] {
    require(
        TtsAudioSessionReleasePolicy.decide(reason: reason) == .releaseImmediately,
        "reason \\(reason) must release AVAudioSession immediately"
    )
}

// 2. Route change oldDeviceUnavailable stops active TTS only.
require(TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(reasonRawValue: 2, isTtsActive: true), "headphone unplug must stop active TTS")
require(!TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(reasonRawValue: 2, isTtsActive: false), "headphone unplug when idle must not trigger TTS stop")
require(!TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(reasonRawValue: 1, isTtsActive: true), "new device available must not stop TTS")

// 3. Payload validator rejects empty/invalid/oversized payloads and accepts valid base64 bytes.
require(TtsAudioPayloadValidator.decodeBase64Audio(nil) == .failure(.empty), "nil must fail with empty")
require(TtsAudioPayloadValidator.decodeBase64Audio("   ") == .failure(.empty), "whitespace must fail with empty")
require(TtsAudioPayloadValidator.decodeBase64Audio("not!valid!base64") == .failure(.invalidBase64), "invalid base64 must fail")
let overChars = ((TtsAudioPayloadValidator.maxDecodedBytes + 2) / 3) * 4 + 1028
require(
    TtsAudioPayloadValidator.decodeBase64Audio(String(repeating: "A", count: overChars))
        == .failure(.tooLarge(maxBytes: TtsAudioPayloadValidator.maxDecodedBytes)),
    "oversized payload must fail cleanly"
)
let sample = Data([0x49, 0x44, 0x33, 0x03])
require(TtsAudioPayloadValidator.decodeBase64Audio(sample.base64EncodedString()) == .success(sample), "valid base64 must decode")

// 4. Bounded inter-segment grace window preserves session across background/lock and releases+notifies on interruption/unplug.
var grace = TtsInterSegmentGraceTracker()
let t0 = Date(timeIntervalSince1970: 2_000)
let tok = grace.arm(at: t0, externalUtteranceId: "tts-1-1")
let origDeadline = grace.deadline
require(grace.externalUtteranceId == "tts-1-1", "grace must preserve playback identity")
require(grace.isActive(at: t0.addingTimeInterval(0.3)), "grace window must be active before deadline")
let bgDuringGrace = TtsBackgroundLifecyclePolicy.decide(
    event: .didEnterBackground,
    isTtsActive: false,
    hasActiveCapture: false,
    hasPendingInterSegmentGrace: grace.isActive(at: t0.addingTimeInterval(0.3))
)
require(!bgDuringGrace.shouldDeactivateAudioSession, "background during 1.5s grace must preserve session")
require(grace.deadline == origDeadline, "background must preserve original grace deadline")
grace.clear()
require(grace.externalUtteranceId == nil, "clearing grace must clear external utterance id")
require(!grace.expireIfMatching(token: tok), "cleared grace must invalidate old timer token")
_ = grace.arm(at: t0, externalUtteranceId: "tts-1-2")
require(!grace.isActive(at: t0.addingTimeInterval(1.5)), "grace must expire at deadline")
let intDuringGrace = TtsBackgroundLifecyclePolicy.decide(
    event: .audioSessionInterruptionBegan,
    isTtsActive: false,
    hasActiveCapture: false,
    hasPendingInterSegmentGrace: true
)
require(intDuringGrace.shouldStopTts && intDuringGrace.shouldDeactivateAudioSession, "interruption during grace must notify stop and release immediately")
require(TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(reasonRawValue: 2, isTtsActive: false, hasPendingInterSegmentGrace: true), "headphone unplug during grace must stop and release immediately")

// 5. Capture permission denial / start error releases audio session when idle.
require(
    RawPcmCaptureLifecyclePolicy.shouldDeactivateAudioSessionOnStartError(
        activeMainOwner: 0,
        isRawPcmCaptureActive: false,
        hasPendingRawPcmStart: false,
        isTtsActive: false,
        hasPendingTtsGrace: false
    ),
    "idle capture error must deactivate leftover session"
)

// 6. Whole-message playbackId interruption guard rejects same-message next segment while admitting new messages.
var guardState = TtsPlaybackInterruptionGuard()
guardState.markInterrupted(playbackId: "tts-msg-1")
require(!guardState.admitStart(playbackId: "tts-msg-1"), "same interrupted playbackId must be rejected")
require(guardState.admitStart(playbackId: "tts-msg-2"), "genuinely new playbackId must be admitted")

// 7. AudioSessionDeactivationCoordinator compiles Foundation-only and forwards injected deactivation/logging callbacks.
let coordQueue = DispatchQueue(label: "test.ios-background-tts.coordinator")
var coordLogs: [String] = []
let coord = AudioSessionDeactivationCoordinator(
    queue: coordQueue,
    warmHoldTimeout: 12.0,
    isBusyErrorCode: 560_030_580,
    deactivateSystemSession: {
        throw NSError(domain: "AVAudioSessionErrorDomain", code: 560_030_580, userInfo: nil)
    },
    onInvalidateEngine: {},
    hasInstalledTap: { false },
    logMessage: { coordLogs.append($0) }
)
coordQueue.sync {
    coord.markActivated()
    let outcome = coord.deactivateAudioSession()
    require(outcome == .deactivatedByBusy, "isBusy error code must map to deactivatedByBusy")
    require(!coord.audioSessionActive && !coord.deactivationNeedsConfirm, "deactivatedByBusy must clear active/confirm state")
    require(coordLogs.count == 1 && coordLogs[0].contains("isBusy"), "logMessage must receive coordinator diagnostic")
}

// 8. VoiceCaptureTeardownPolicy & VoiceCaptureStartupMetrics enforce immediate release and monotonic startup latency.
require(
    VoiceCaptureTeardownPolicy.shouldDeactivateAudioSessionOnCaptureStop(hasPendingOrActiveTts: false, hasOtherCapture: false),
    "idle capture stop must deactivate session immediately"
)
require(
    !VoiceCaptureTeardownPolicy.shouldDeactivateAudioSessionOnCaptureStop(hasPendingOrActiveTts: true, hasOtherCapture: false),
    "active TTS must not be deactivated by stale capture stop"
)
let startupMetrics = VoiceCaptureStartupMetrics()
startupMetrics.beginAttempt(now: 100.0)
startupMetrics.excludePermissionPrompt(durationSeconds: 2.5)
require(startupMetrics.noteTapSamples([0, 0, 0], backend: "raw_pcm", now: 102.52) == nil, "all-zero buffer must not count as first valid frame")
let firstRec = startupMetrics.noteTapSamples([0, 0.01, -0.02], backend: "raw_pcm", now: 102.60)
require(firstRec?.seq == 1 && firstRec?.kind == .first, "first valid non-zero frame must record .first")
require(abs((firstRec?.startupMs ?? 0) - 100.0) < 0.01, "permission prompt duration must be excluded")
require(startupMetrics.noteTapSamples([0.05], backend: "raw_pcm", now: 102.70) == nil, "subsequent frames in same recording must short-circuit")
startupMetrics.markCaptureReleased(epoch: 1, now: 105.0)
startupMetrics.beginAttempt(epoch: 2, now: 105.25)
startupMetrics.markCaptureReleased(epoch: 1, now: 105.30) // stale epoch 1 release must NOT clear epoch 2
startupMetrics.cancelAttempt(epoch: 1) // stale epoch 1 cancel must NOT clear epoch 2
let secondRec = startupMetrics.noteTapSamples([0.02], backend: "raw_pcm", epoch: 2, now: 105.33)
require(secondRec?.seq == 2 && secondRec?.kind == .afterRelease, "post-release capture must record .afterRelease")
require(abs((secondRec?.releaseGapMs ?? 0) - 250.0) < 0.01, "releaseGapMs must track gap from prior full release")

// 9. AudioCaptureTeardownPolicy distinguishes active audio ownership from draining decoder sessions.
require(
    !AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
        capturedAsrOwner: 0,
        sessionOwner: .tts,
        activeAsrTapOwner: nil,
        activeRawPcmTapOwner: nil,
        isRawPcmCaptureActive: false,
        hasPendingRawPcmStart: false
    ),
    "repeated ASR stop while decoder drains must not tear down active TTS"
)
require(
    AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
        capturedAsrOwner: 2,
        sessionOwner: .asr(2),
        activeAsrTapOwner: 2,
        activeRawPcmTapOwner: nil,
        isRawPcmCaptureActive: false,
        hasPendingRawPcmStart: false
    ),
    "matching ASR hardware owner must tear down immediately"
)
require(
    !AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
        capturedRawPcmOwner: 0,
        sessionOwner: .tts,
        activeAsrTapOwner: nil,
        activeRawPcmTapOwner: nil,
        hasPendingRawPcmStart: false
    ),
    "idle raw PCM stop must not tear down active TTS"
)
require(
    AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
        capturedRawPcmOwner: 0,
        sessionOwner: .rawPcm(0),
        activeAsrTapOwner: nil,
        activeRawPcmTapOwner: nil,
        hasPendingRawPcmStart: false,
        capturedMetricsEpoch: 1,
        sessionHardwareEpoch: 1
    ),
    "provisional raw PCM(0) rollback in the same epoch must deactivate session"
)
require(
    !AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
        capturedRawPcmOwner: 0,
        sessionOwner: .rawPcm(0),
        activeAsrTapOwner: nil,
        activeRawPcmTapOwner: nil,
        hasPendingRawPcmStart: false,
        capturedMetricsEpoch: 1,
        sessionHardwareEpoch: 2
    ),
    "stale epoch 1 raw PCM(0) stop must not tear down epoch 2 provisional start"
)
require(
    !AudioCaptureTeardownPolicy.shouldFinalizeCaptureReleaseOnDeactivation(
        preserveCaptureAttemptMetrics: true,
        deactivationOutcome: .deactivated
    ),
    "zero-PCM cycle deactivation preserving tap ownership must NOT finalize capture release"
)
require(
    AudioConfigurationChangePolicy.decide(
        notifiedEngineMatchesActive: true,
        hasActiveCapture: true,
        isBackgrounded: false,
        sessionHardwareOwner: .asr(5)
    ) == .recoverActiveCapture,
    "foreground active capture engine configuration change must recover instead of killing capture"
)
require(
    AudioConfigurationChangePolicy.decide(
        notifiedEngineMatchesActive: true,
        hasActiveCapture: false,
        isBackgrounded: false,
        sessionHardwareOwner: .tts
    ) == .deactivateIdleSession(preserveTts: true),
    "idle engine configuration change during TTS playback must preserve TTS audio session"
)
let recoveryTracker = AudioConfigurationRecoveryTracker(maxAttemptsPerOwner: 3)
// Healthy PCM after each recovery resets the budget so >3 independent transitions succeed.
for _ in 1...5 {
    let outcome = AudioConfigurationRecoveryExecutor.execute(
        owner: .asr(5),
        tracker: recoveryTracker,
        isTargetStillCurrent: { true },
        recoverFast: {},
        recoverCycled: {},
        onFail: { _ in require(false, "healthy route recovery must not fail") }
    )
    require(outcome == .recoveredFast, "expected fast recovery on healthy cycle")
    recoveryTracker.noteHealthyPcm(for: .asr(5)) { true }
}
// Stale owner during prime -> start handoff aborts cleanly without failure.
require(
    AudioConfigurationRecoveryExecutor.execute(
        owner: .asr(5),
        tracker: recoveryTracker,
        isTargetStillCurrent: { false },
        recoverFast: {},
        recoverCycled: {},
        onFail: { _ in require(false, "stale owner must not fail") }
    ) == .noActiveOwner,
    "stale owner must abort cleanly"
)
// Consecutive recoveries without healthy PCM still hit the 3-attempt bound on the 4th attempt.
for _ in 1...3 {
    let outcome = AudioConfigurationRecoveryExecutor.execute(
        owner: .rawPcm(6),
        tracker: recoveryTracker,
        isTargetStillCurrent: { true },
        recoverFast: {},
        recoverCycled: {},
        onFail: { _ in require(false, "should not fail within 3-attempt budget") }
    )
    require(outcome == .recoveredFast, "within budget attempt should recover")
    recoveryTracker.noteHealthyPcm(for: .rawPcm(6)) { false }
}
var failFired = false
require(
    AudioConfigurationRecoveryExecutor.execute(
        owner: .rawPcm(6),
        tracker: recoveryTracker,
        isTargetStillCurrent: { true },
        recoverFast: {},
        recoverCycled: {},
        onFail: { _ in failFired = true }
    ) == .exhausted,
    "4th zero-PCM attempt must exhaust"
)
require(failFired, "exhausted attempt must call onFail")
require(SpeechLogErrorCategory.classify("Microphone permission denied") == .permissionDenied, "classify permission denied")
require(SpeechLogErrorCategory.classify("arbitrary dynamic text") == .recognitionError, "classify dynamic text safely")
require(
    !AudioCaptureTeardownPolicy.shouldFinalizeCaptureReleaseOnDeactivation(
        preserveCaptureAttemptMetrics: false,
        deactivationOutcome: .uncertainNeedsConfirm
    ),
    "uncertain audio session deactivation must NOT finalize capture release early"
)
require(
    AudioCaptureTeardownPolicy.shouldFinalizeCaptureReleaseOnDeactivation(
        preserveCaptureAttemptMetrics: false,
        deactivationOutcome: .deactivated
    ),
    "confirmed non-rebuild deactivation must finalize capture release"
)

print("IOS_BACKGROUND_TTS_SWIFT:PASS")
`,
      );

      await execFileAsync('swiftc', ['-swift-version', '5', swiftFile, '-o', binFile], { timeout: 120_000 });
      const { stdout } = await execFileAsync(binFile, [], { timeout: 30_000 });
      expect(stdout.trim()).toBe('IOS_BACKGROUND_TTS_SWIFT:PASS');
    },
    180_000,
  );
});
