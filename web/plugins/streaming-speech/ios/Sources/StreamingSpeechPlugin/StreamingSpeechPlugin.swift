import AVFoundation
import Capacitor
import Metal
import Speech
import AudioCommon
import MLXCommon
import Qwen3ASR
import UIKit
import os

enum StreamingSpeechSystemPcmHelper {
    static let targetSampleRate: Double = 16_000
    static let maxDurationSeconds: Double = 60.0
    static let recognitionTimeoutSeconds: TimeInterval = 12.0

    static func resolveLocale(from rawLanguage: String?) -> Locale {
        let supported = Set(SFSpeechRecognizer.supportedLocales().map(\.identifier))
        return resolveLocale(from: rawLanguage, supportedIdentifiers: supported)
    }

    static func resolveLocale(from rawLanguage: String?, supportedIdentifiers: Set<String>) -> Locale {
        let trimmed = rawLanguage?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty {
            if let matched = matchSupportedLocaleIdentifier(for: trimmed, supportedIdentifiers: supportedIdentifiers) {
                return Locale(identifier: matched)
            }
            return Locale(identifier: trimmed)
        }
        let currentId = Locale.current.identifier
        if let matched = matchSupportedLocaleIdentifier(for: currentId, supportedIdentifiers: supportedIdentifiers) {
            return Locale(identifier: matched)
        }
        return .current
    }

    static func matchSupportedLocaleIdentifier(for rawTag: String, supportedIdentifiers: Set<String>) -> String? {
        let normalized = rawTag.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "_", with: "-")
        guard !normalized.isEmpty, !supportedIdentifiers.isEmpty else { return nil }

        func findExact(_ identifier: String) -> String? {
            let targetLower = identifier.replacingOccurrences(of: "_", with: "-").lowercased()
            return supportedIdentifiers.first {
                $0.replacingOccurrences(of: "_", with: "-").lowercased() == targetLower
            }
        }

        if let exact = findExact(normalized) {
            return exact
        }

        let lower = normalized.lowercased()
        if lower == "zh-hans" || lower.hasPrefix("zh-hans-") {
            for candidate in ["zh-CN", "zh-SG"] {
                if let matched = findExact(candidate) { return matched }
            }
        } else if lower == "zh-hant" || lower.hasPrefix("zh-hant-") {
            for candidate in ["zh-TW", "zh-HK", "zh-MO"] {
                if let matched = findExact(candidate) { return matched }
            }
        }

        let baseLang = lower.split(separator: "-", maxSplits: 1).first.map(String.init) ?? lower
        if baseLang == "zh" {
            for candidate in ["zh-CN", "zh-TW", "zh-HK"] {
                if let matched = findExact(candidate) { return matched }
            }
        }
        let prefix = baseLang + "-"
        return supportedIdentifiers
            .sorted()
            .first {
                let idLower = $0.replacingOccurrences(of: "_", with: "-").lowercased()
                return idLower == baseLang || idLower.hasPrefix(prefix)
            }
    }

    static func makeFloatPcmBuffer(
        from samples: [Float],
        sampleRate: Double = targetSampleRate
    ) -> AVAudioPCMBuffer? {
        guard !samples.isEmpty else { return nil }
        let maxFrames = Int(sampleRate * maxDurationSeconds)
        let clampedCount = min(samples.count, maxFrames)
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: false
        ) else {
            return nil
        }
        guard let buffer = AVAudioPCMBuffer(
            pcmFormat: format,
            frameCapacity: AVAudioFrameCount(clampedCount)
        ),
        let channelData = buffer.floatChannelData?[0] else {
            return nil
        }
        buffer.frameLength = AVAudioFrameCount(clampedCount)
        samples.withUnsafeBufferPointer { src in
            guard let base = src.baseAddress else { return }
            let offset = samples.count - clampedCount
            channelData.update(from: base.advanced(by: offset), count: clampedCount)
        }
        return buffer
    }

    static func isEmptyNoSpeechError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == "kAFAssistantErrorDomain" && nsError.code == 1110
    }
}

// MARK: - Built-In Mic Route & Raw PCM Helpers

struct AudioInputCandidate: Equatable {
    let uid: String
    let portType: String
}

enum BuiltInMicRoutePolicy {
    static let builtInMicPortType = "MicrophoneBuiltIn"

    static func selectPreferredBuiltInMicUid(
        inputs: [AudioInputCandidate],
        currentPreferredUid: String?,
        builtInPortType: String = builtInMicPortType
    ) -> String? {
        guard let builtIn = inputs.first(where: { $0.portType == builtInPortType }) else {
            return nil
        }
        return currentPreferredUid == builtIn.uid ? nil : builtIn.uid
    }

    static func shouldReenforceOnRouteChange(
        hasActiveCapture: Bool,
        hasActiveRawPcmCapture: Bool,
        audioSessionActive: Bool
    ) -> Bool {
        hasActiveCapture || hasActiveRawPcmCapture || audioSessionActive
    }

    static func shouldInvalidateEngineOnRouteChange(
        reasonRawValue: UInt,
        routeChangedFromBuiltIn: Bool
    ) -> Bool {
        if routeChangedFromBuiltIn {
            return true
        }
        // AVAudioSession.RouteChangeReason raw values:
        // 1=newDeviceAvailable, 2=oldDeviceUnavailable, 3=categoryChange,
        // 4=override, 6=wakeFromSleep, 7=noSuitableRouteForCategory, 8=routeConfigurationChange
        switch reasonRawValue {
        case 1, 2, 3, 4, 6, 7, 8:
            return true
        default:
            return false
        }
    }

    static func shouldInvalidateIdleEngineOnRouteChange(
        hasActiveTap: Bool,
        reasonRawValue: UInt,
        routeChangedFromBuiltIn: Bool
    ) -> Bool {
        !hasActiveTap && shouldInvalidateEngineOnRouteChange(
            reasonRawValue: reasonRawValue,
            routeChangedFromBuiltIn: routeChangedFromBuiltIn
        )
    }

    static func didInputPortChange(
        cachedInputUid: String?,
        currentInputUid: String?
    ) -> Bool {
        if let cachedInputUid {
            return cachedInputUid != currentInputUid
        }
        return currentInputUid != nil
    }

    static func shouldRestartActiveTapOnRouteChange(
        hasActiveTap: Bool,
        reasonRawValue: UInt,
        routeChangedFromBuiltIn: Bool,
        formatChanged: Bool,
        engineRunning: Bool,
        inputPortChanged: Bool = false
    ) -> Bool {
        guard hasActiveTap,
              shouldInvalidateEngineOnRouteChange(
                  reasonRawValue: reasonRawValue,
                  routeChangedFromBuiltIn: routeChangedFromBuiltIn
              ) else {
            return false
        }
        return routeChangedFromBuiltIn || formatChanged || !engineRunning || inputPortChanged
    }
}

struct RawPcmEncodedChunk: Equatable {
    let pcmBase64: String
    let level: Float
}

final class RawPcmChunkEncoder {
    static let targetChunkSamples = 1600 // 100ms @ 16kHz mono
    private var buffer: [Float] = []

    func append(samples: [Float]) -> [RawPcmEncodedChunk] {
        guard !samples.isEmpty else { return [] }
        buffer.append(contentsOf: samples)
        var chunks: [RawPcmEncodedChunk] = []
        while buffer.count >= Self.targetChunkSamples {
            let slice = Array(buffer.prefix(Self.targetChunkSamples))
            buffer.removeFirst(Self.targetChunkSamples)
            chunks.append(Self.encode(slice))
        }
        return chunks
    }

    func flush() -> RawPcmEncodedChunk? {
        guard !buffer.isEmpty else { return nil }
        let slice = buffer
        buffer.removeAll(keepingCapacity: false)
        return Self.encode(slice)
    }

    func reset() {
        buffer.removeAll(keepingCapacity: false)
    }

    static func quantizeToInt16(_ sample: Float) -> Int16 {
        let finite = sample.isFinite ? sample : 0
        let clamped = max(-1.0, min(1.0, finite))
        return clamped < 0
            ? Int16(max(-32768, Int((clamped * 32768.0).rounded())))
            : Int16(min(32767, Int((clamped * 32767.0).rounded())))
    }

    static func quantizesToNonZeroInt16(_ sample: Float) -> Bool {
        quantizeToInt16(sample) != 0
    }

    static func encode(_ samples: [Float]) -> RawPcmEncodedChunk {
        var bytes = Data(capacity: samples.count * 2)
        var sumSq: Float = 0
        for sample in samples {
            let finite = sample.isFinite ? sample : 0
            let clamped = max(-1.0, min(1.0, finite))
            sumSq += clamped * clamped
            var le = quantizeToInt16(sample).littleEndian
            withUnsafeBytes(of: &le) { bytes.append(contentsOf: $0) }
        }
        let rms = samples.isEmpty ? 0 : sqrtf(sumSq / Float(samples.count))
        let level = min(1.0, max(0.0, rms * 3.0))
        return RawPcmEncodedChunk(pcmBase64: bytes.base64EncodedString(), level: level)
    }
}

// MARK: - System TTS Voice Selection

struct TtsVoiceCandidate: Equatable {
    enum QualityTier: Int, Comparable {
        case standard = 0
        case enhanced = 1
        case premium = 2

        static func < (lhs: QualityTier, rhs: QualityTier) -> Bool {
            lhs.rawValue < rhs.rawValue
        }
    }

    let identifier: String
    let name: String
    let language: String
    let quality: QualityTier
    let isNoveltyVoice: Bool
}

enum TtsVoiceSelector {
    static func normalizeBcp47LanguageTag(_ lang: String?) -> String? {
        guard let raw = lang?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        return raw.replacingOccurrences(of: "_", with: "-")
    }

    static func isSiriVoiceIdentifier(_ identifier: String) -> Bool {
        let lower = identifier.lowercased()
        return lower.contains(".siri") || lower.contains("ttsbundle.siri")
    }

    static func isMechanicalOrNovelty(_ candidate: TtsVoiceCandidate) -> Bool {
        if candidate.isNoveltyVoice {
            return true
        }
        let lower = candidate.identifier.lowercased()
        return lower.contains("com.apple.eloquence.")
            || lower.contains("com.apple.speech.synthesis.voice.")
    }

    static func score(_ candidate: TtsVoiceCandidate) -> Int {
        if isMechanicalOrNovelty(candidate) {
            return candidate.quality.rawValue
        }
        let lower = candidate.identifier.lowercased()
        let isSiri = isSiriVoiceIdentifier(lower)
        let isPremium = candidate.quality == .premium
            || lower.contains(".premium.")
            || lower.hasSuffix(".premium")
        if isPremium {
            return 600 + (isSiri ? 10 : 0)
        }
        let isEnhanced = candidate.quality == .enhanced
            || lower.contains(".enhanced.")
            || lower.hasSuffix(".enhanced")
        if isEnhanced {
            return 500 + (isSiri ? 10 : 0)
        }
        if isSiri {
            return 450
        }
        if lower.contains("super-compact") {
            return 200
        }
        if lower.contains(".compact") || lower.contains("-compact") || lower.contains("_compact") {
            return 300
        }
        return 100
    }

    static func selectIndex(for lang: String?, from candidates: [TtsVoiceCandidate]) -> Int? {
        guard let normalized = normalizeBcp47LanguageTag(lang) else {
            return nil
        }
        let lower = normalized.lowercased()
        let exactIndices = candidates.indices.filter { candidates[$0].language.lowercased() == lower }
        if let bestExact = exactIndices.max(by: { score(candidates[$0]) < score(candidates[$1]) }) {
            return bestExact
        }
        let primarySubtag = lower.split(separator: "-").first.map(String.init) ?? lower
        let primaryIndices = candidates.indices.filter {
            candidates[$0].language.lowercased().split(separator: "-").first.map(String.init) == primarySubtag
        }
        if let bestPrimary = primaryIndices.max(by: { score(candidates[$0]) < score(candidates[$1]) }) {
            return bestPrimary
        }
        return nil
    }

    static func selectCandidate(for lang: String?, from candidates: [TtsVoiceCandidate]) -> TtsVoiceCandidate? {
        guard let index = selectIndex(for: lang, from: candidates) else {
            return nil
        }
        return candidates[index]
    }
}

// MARK: - Raw PCM Capture Lifecycle Policy & Start Controller

enum RawPcmCaptureLifecyclePolicy {
    static func shouldReleasePhoneCaptureOnError(
        consumedPendingStart: Bool,
        activeMainOwner: UInt64,
        isRawPcmCaptureActive: Bool,
        hasPendingRawPcmStart: Bool
    ) -> Bool {
        consumedPendingStart
            && activeMainOwner == 0
            && !isRawPcmCaptureActive
            && !hasPendingRawPcmStart
    }

    static func shouldRollbackTapOnAudioQueue(
        expectedOwner: UInt64,
        activeRawPcmTapOwner: UInt64?,
        activeAsrTapOwner: UInt64?
    ) -> Bool {
        activeAsrTapOwner == nil && activeRawPcmTapOwner == expectedOwner
    }

    static func shouldDeactivateAudioSessionOnStartError(
        activeMainOwner: UInt64,
        isRawPcmCaptureActive: Bool,
        hasPendingRawPcmStart: Bool,
        isTtsActive: Bool,
        hasPendingTtsGrace: Bool
    ) -> Bool {
        activeMainOwner == 0
            && !isRawPcmCaptureActive
            && !hasPendingRawPcmStart
            && !isTtsActive
            && !hasPendingTtsGrace
    }

    static func shouldStopAudioOnAsrEndCapture(
        activeRawPcmTapOwner: UInt64?,
        isRawPcmCaptureActive: Bool,
        hasPendingRawPcmStart: Bool
    ) -> Bool {
        activeRawPcmTapOwner == nil && !isRawPcmCaptureActive && !hasPendingRawPcmStart
    }

    static func shouldStopAudioOnRawPcmStop(
        activeAsrTapOwner: UInt64?,
        activeRawPcmTapOwner: UInt64?,
        capturedOwner: UInt64
    ) -> Bool {
        guard activeAsrTapOwner == nil else { return false }
        guard let activeTap = activeRawPcmTapOwner else { return true }
        return capturedOwner != 0 && activeTap == capturedOwner
    }

    static func shouldTeardownStartSpeechFailure(
        activeMainOwner: UInt64,
        expectedOwner: UInt64
    ) -> Bool {
        activeMainOwner == expectedOwner
    }

    static func shouldInvalidateEngineOnCaptureStop(
        deactivateSession: Bool,
        forceTeardown: Bool
    ) -> Bool {
        deactivateSession || forceTeardown
    }

    static func shouldInvalidateExistingEngineOnCaptureStart(
        audioSessionWasActive: Bool,
        engineExists: Bool,
        tapInstalled: Bool,
        engineRunning: Bool,
        engineMarkedStale: Bool
    ) -> Bool {
        guard engineExists else { return false }
        return !audioSessionWasActive || !tapInstalled || !engineRunning || engineMarkedStale
    }
}

enum AudioSessionDeactivationOutcome: Equatable {
    case deactivated
    case deactivatedByBusy
    case uncertainNeedsConfirm
}

enum AudioSessionDeactivationPolicy {
    static let audioSessionErrorDomain = "AVAudioSessionErrorDomain"

    static func classify(error: Error, isBusyCode: Int) -> AudioSessionDeactivationOutcome {
        let nsError = error as NSError
        if nsError.code == isBusyCode,
           nsError.domain == audioSessionErrorDomain || nsError.domain == NSOSStatusErrorDomain {
            return .deactivatedByBusy
        }
        return .uncertainNeedsConfirm
    }
}

/// Manages AVAudioSession active state, warm-hold idle timers, and teardown settlement on a serial queue.
/// Per AVAudioSession.setActive(_:options:) semantics, an `isBusy` error on deactivation after all audio
/// objects are stopped/reset indicates the session is already inactive, so it transitions immediately to
/// inactive without queuing async retry timers that could race with a subsequent owner.
final class AudioSessionDeactivationCoordinator {
    static let defaultInternalCycleSettleSeconds: TimeInterval = 0.08

    private let queue: DispatchQueue
    private let warmHoldTimeout: TimeInterval
    private let isBusyErrorCode: Int
    private let deactivateSystemSession: () throws -> Void
    private let deactivateInternalCycleSession: () throws -> Void
    let internalCycleSettleSeconds: TimeInterval
    private let onInvalidateEngine: () -> Void
    private let hasInstalledTap: () -> Bool
    private let logMessage: (String) -> Void

    private(set) var audioSessionActive = false
    var audioSessionCategoryConfigured = false
    private(set) var deactivationNeedsConfirm = false
    private(set) var warmHoldGeneration: UInt64 = 0
    private(set) var warmHoldScheduledForTesting = false
    private var warmHoldIdleWorkItem: DispatchWorkItem?
    private var settledWaiters: [() -> Void] = []

    init(
        queue: DispatchQueue,
        warmHoldTimeout: TimeInterval = 12.0,
        isBusyErrorCode: Int,
        deactivateSystemSession: @escaping () throws -> Void,
        deactivateInternalCycleSession: (() throws -> Void)? = nil,
        internalCycleSettleSeconds: TimeInterval = AudioSessionDeactivationCoordinator.defaultInternalCycleSettleSeconds,
        onInvalidateEngine: @escaping () -> Void,
        hasInstalledTap: @escaping () -> Bool,
        logMessage: @escaping (String) -> Void = { _ in }
    ) {
        self.queue = queue
        self.warmHoldTimeout = warmHoldTimeout
        self.isBusyErrorCode = isBusyErrorCode
        self.deactivateSystemSession = deactivateSystemSession
        self.deactivateInternalCycleSession = deactivateInternalCycleSession ?? deactivateSystemSession
        self.internalCycleSettleSeconds = max(0, internalCycleSettleSeconds)
        self.onInvalidateEngine = onInvalidateEngine
        self.hasInstalledTap = hasInstalledTap
        self.logMessage = logMessage
    }

    var hasPendingWarmHold: Bool {
        warmHoldIdleWorkItem != nil
    }

    func setAudioSessionActiveForActivation(_ active: Bool) {
        dispatchPrecondition(condition: .onQueue(queue))
        audioSessionActive = active
        if active {
            deactivationNeedsConfirm = false
        }
    }

    func cancelWarmHoldTimer() {
        dispatchPrecondition(condition: .onQueue(queue))
        warmHoldGeneration &+= 1
        warmHoldIdleWorkItem?.cancel()
        warmHoldIdleWorkItem = nil
    }

    func flushSettledWaiters() {
        dispatchPrecondition(condition: .onQueue(queue))
        guard !settledWaiters.isEmpty else { return }
        let waiters = settledWaiters
        settledWaiters.removeAll()
        for waiter in waiters {
            waiter()
        }
    }

    func onDeactivationSettled(_ block: @escaping () -> Void) {
        dispatchPrecondition(condition: .onQueue(queue))
        block()
    }

    func markActivated() {
        dispatchPrecondition(condition: .onQueue(queue))
        cancelWarmHoldTimer()
        deactivationNeedsConfirm = false
        flushSettledWaiters()
        audioSessionActive = true
    }

    func scheduleWarmHold() {
        dispatchPrecondition(condition: .onQueue(queue))
        guard !deactivationNeedsConfirm, audioSessionActive else {
            return
        }
        cancelWarmHoldTimer()
        let token = warmHoldGeneration
        warmHoldScheduledForTesting = true
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            dispatchPrecondition(condition: .onQueue(self.queue))
            guard self.warmHoldGeneration == token,
                  !self.hasInstalledTap(),
                  self.audioSessionActive else { return }
            self.warmHoldIdleWorkItem = nil
            self.onInvalidateEngine()
            self.deactivateAudioSession()
        }
        warmHoldIdleWorkItem = work
        queue.asyncAfter(deadline: .now() + warmHoldTimeout, execute: work)
    }

    @discardableResult
    func deactivateAudioSession() -> AudioSessionDeactivationOutcome {
        deactivateAudioSession(internalCycle: false)
    }

    @discardableResult
    func deactivateInternalCycleAudioSession() -> AudioSessionDeactivationOutcome {
        deactivateAudioSession(internalCycle: true)
    }

    @discardableResult
    private func deactivateAudioSession(internalCycle: Bool) -> AudioSessionDeactivationOutcome {
        dispatchPrecondition(condition: .onQueue(queue))
        cancelWarmHoldTimer()
        audioSessionCategoryConfigured = false
        guard !hasInstalledTap() else {
            flushSettledWaiters()
            return .uncertainNeedsConfirm
        }
        guard audioSessionActive || deactivationNeedsConfirm else {
            flushSettledWaiters()
            return .deactivated
        }
        do {
            if internalCycle {
                try deactivateInternalCycleSession()
            } else {
                try deactivateSystemSession()
            }
            audioSessionActive = false
            deactivationNeedsConfirm = false
            flushSettledWaiters()
            return .deactivated
        } catch {
            let outcome = AudioSessionDeactivationPolicy.classify(error: error, isBusyCode: isBusyErrorCode)
            let nsError = error as NSError
            audioSessionActive = false
            switch outcome {
            case .deactivated:
                deactivationNeedsConfirm = false
            case .deactivatedByBusy:
                deactivationNeedsConfirm = false
                logMessage("[StreamingSpeech] AVAudioSession.setActive(false) reported isBusy after engine reset; treating session as deactivated")
            case .uncertainNeedsConfirm:
                deactivationNeedsConfirm = true
                logMessage("[StreamingSpeech] AVAudioSession.setActive(false) failed: \(nsError.domain)(\(nsError.code)) \(nsError.localizedDescription)")
            }
            flushSettledWaiters()
            return outcome
        }
    }

    func stopCaptureAudio(
        deactivateSession: Bool,
        forceTeardown: Bool,
        allowWarmHold: Bool = true,
        removeTapIfNeeded: () -> Void,
        stopRunningEngine: () -> Void
    ) {
        dispatchPrecondition(condition: .onQueue(queue))
        cancelWarmHoldTimer()
        removeTapIfNeeded()
        let effectiveDeactivate = deactivateSession || deactivationNeedsConfirm
        if RawPcmCaptureLifecyclePolicy.shouldInvalidateEngineOnCaptureStop(
            deactivateSession: effectiveDeactivate,
            forceTeardown: forceTeardown || deactivationNeedsConfirm
        ) {
            onInvalidateEngine()
        } else {
            stopRunningEngine()
        }
        if effectiveDeactivate {
            _ = deactivateAudioSession()
        } else if allowWarmHold && audioSessionActive {
            scheduleWarmHold()
        }
    }

    func cancelAllOnDeinit() {
        warmHoldIdleWorkItem?.cancel()
        warmHoldIdleWorkItem = nil
        let waiters = settledWaiters
        settledWaiters.removeAll()
        for waiter in waiters {
            waiter()
        }
    }
}

enum InternalCycleSettleEvent: Equatable {
    case prewarm
    case routeChange(owner: AudioSessionOwnerKind)
    case recover(owner: AudioSessionOwnerKind)
    case stop
    case background
    case newOwner(AudioSessionOwnerKind)
}

enum InternalCycleSettleAction: Equatable {
    case proceed
    case coalesceIntoPendingSettle
    case cancelAndProceed
}

/// Coordinates a non-blocking settle delay on a serial audio queue between an internal
/// session deactivation (`setActive(false, options: [])`) and reactivation (`setActive(true)`).
/// Stops, background transitions, or new owners cancel pending settle work immediately so
/// a stale capture owner can never reactivate hardware after losing ownership, while prewarm
/// and route/recovery notifications for the same settling owner coalesce into the single
/// pending restoration without cancelling it or activating early.
final class InternalCycleSettleCoordinator {
    private let queue: DispatchQueue
    private var generation: UInt64 = 0
    private var pendingWorkItem: DispatchWorkItem?
    private var activeOwner: AudioSessionOwnerKind = .none

    init(queue: DispatchQueue) {
        self.queue = queue
    }

    var hasPendingSettle: Bool {
        dispatchPrecondition(condition: .onQueue(queue))
        return pendingWorkItem != nil
    }

    var pendingOwner: AudioSessionOwnerKind {
        dispatchPrecondition(condition: .onQueue(queue))
        return pendingWorkItem != nil ? activeOwner : .none
    }

    func hasPendingSettle(for owner: AudioSessionOwnerKind) -> Bool {
        dispatchPrecondition(condition: .onQueue(queue))
        return pendingWorkItem != nil && owner != .none && activeOwner == owner
    }

    func decide(for event: InternalCycleSettleEvent) -> InternalCycleSettleAction {
        dispatchPrecondition(condition: .onQueue(queue))
        guard pendingWorkItem != nil else {
            return .proceed
        }
        switch event {
        case .prewarm:
            return .coalesceIntoPendingSettle
        case .routeChange(let owner), .recover(let owner):
            if owner != .none && owner == activeOwner {
                return .coalesceIntoPendingSettle
            }
            return owner == .none ? .coalesceIntoPendingSettle : .cancelAndProceed
        case .stop, .background, .newOwner:
            return .cancelAndProceed
        }
    }

    @discardableResult
    func handleEvent(_ event: InternalCycleSettleEvent) -> InternalCycleSettleAction {
        let action = decide(for: event)
        if action == .cancelAndProceed {
            cancel()
        }
        return action
    }

    func schedule(
        owner: AudioSessionOwnerKind,
        delaySeconds: TimeInterval,
        isStillActive: @escaping () -> Bool,
        onSettle: @escaping () -> Void
    ) {
        dispatchPrecondition(condition: .onQueue(queue))
        cancel()
        let token = generation
        activeOwner = owner
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            dispatchPrecondition(condition: .onQueue(self.queue))
            guard self.generation == token,
                  self.activeOwner == owner,
                  isStillActive() else {
                if self.generation == token {
                    self.pendingWorkItem = nil
                    self.activeOwner = .none
                }
                return
            }
            self.pendingWorkItem = nil
            self.activeOwner = .none
            onSettle()
        }
        pendingWorkItem = work
        queue.asyncAfter(deadline: .now() + max(0, delaySeconds), execute: work)
    }

    func cancel(owner: AudioSessionOwnerKind? = nil) {
        dispatchPrecondition(condition: .onQueue(queue))
        if let owner, activeOwner != owner {
            return
        }
        generation &+= 1
        pendingWorkItem?.cancel()
        pendingWorkItem = nil
        activeOwner = .none
    }

    func cancelAllOnDeinit() {
        generation &+= 1
        pendingWorkItem?.cancel()
        pendingWorkItem = nil
        activeOwner = .none
    }
}

/// Synchronizes raw PCM tap callback admission, 16 kHz Int16 encoding, ordered main-queue
/// delivery, and graceful flush barriers without blocking the audio callback thread.
final class RawPcmCaptureStream {
    typealias MainDispatcher = (@escaping () -> Void) -> Void

    // Always acquire encodeLock before stateLock when both are needed.
    private let encodeLock = NSLock()
    private let stateLock = NSLock()
    private let encoder = RawPcmChunkEncoder()
    private let dispatchMain: MainDispatcher

    private var generation: UInt64 = 0
    private var admittedOwner: UInt64 = 0
    private var acceptingCallbacks = false
    private var emittableOwner: UInt64 = 0
    private var inFlightCallbacks: [UInt64: Int] = [:]
    private var drainWaiters: [UInt64: [DispatchSemaphore]] = [:]
    private var captureTokensByOwner: [UInt64: String] = [:]

    init(dispatchMain: @escaping MainDispatcher = { DispatchQueue.main.async(execute: $0) }) {
        self.dispatchMain = dispatchMain
    }

    func captureToken(for owner: UInt64) -> String? {
        guard owner != 0 else { return nil }
        stateLock.lock()
        defer { stateLock.unlock() }
        return captureTokensByOwner[owner]
    }

    var activeOwner: UInt64 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return admittedOwner
    }

    func isActiveSession(owner: UInt64) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return owner != 0 && acceptingCallbacks && admittedOwner == owner
    }

    var currentEmittableOwner: UInt64 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return emittableOwner
    }

    private func storeCaptureTokenLocked(_ captureToken: String?, for owner: UInt64) {
        if let captureToken, !captureToken.isEmpty {
            captureTokensByOwner[owner] = captureToken
        } else {
            captureTokensByOwner.removeValue(forKey: owner)
        }
        if captureTokensByOwner.count > 16 {
            let staleOwners = captureTokensByOwner.keys.sorted().dropLast(8)
            for oldOwner in staleOwners {
                captureTokensByOwner.removeValue(forKey: oldOwner)
            }
        }
    }

    @discardableResult
    func beginNextSession(
        captureToken: String? = nil,
        unlessCancelled: () -> Bool = { true }
    ) -> UInt64? {
        let waitersToWake: [DispatchSemaphore]
        encodeLock.lock()
        stateLock.lock()
        guard unlessCancelled() else {
            stateLock.unlock()
            encodeLock.unlock()
            return nil
        }
        generation &+= 1
        let owner = generation
        admittedOwner = owner
        acceptingCallbacks = true
        emittableOwner = owner
        storeCaptureTokenLocked(captureToken, for: owner)
        encoder.reset()
        waitersToWake = drainWaiters.values.flatMap { $0 }
        drainWaiters.removeAll()
        stateLock.unlock()
        encodeLock.unlock()
        for waiter in waitersToWake {
            waiter.signal()
        }
        return owner
    }

    func beginSession(owner: UInt64, captureToken: String? = nil) {
        let waitersToWake: [DispatchSemaphore]
        encodeLock.lock()
        stateLock.lock()
        admittedOwner = owner
        acceptingCallbacks = owner != 0
        emittableOwner = owner
        if owner != 0 {
            storeCaptureTokenLocked(captureToken, for: owner)
        }
        encoder.reset()
        waitersToWake = drainWaiters.values.flatMap { $0 }
        drainWaiters.removeAll()
        stateLock.unlock()
        encodeLock.unlock()
        for waiter in waitersToWake {
            waiter.signal()
        }
    }

    /// Close callback admission synchronously when stop begins while keeping already-admitted
    /// callbacks eligible to encode & enqueue before tail flush. Returns the captured owner.
    @discardableResult
    func beginStopAdmission(owner: UInt64? = nil, flush: Bool) -> UInt64 {
        let waitersToWake: [DispatchSemaphore]
        let capturedOwner: UInt64
        if !flush {
            encodeLock.lock()
        }
        stateLock.lock()
        if let owner = owner, admittedOwner != owner && emittableOwner != owner {
            stateLock.unlock()
            if !flush {
                encodeLock.unlock()
            }
            return 0
        }
        capturedOwner = owner ?? admittedOwner
        acceptingCallbacks = false
        if !flush {
            if owner == nil || admittedOwner == owner {
                admittedOwner = 0
            }
            if owner == nil || emittableOwner == owner {
                emittableOwner = 0
            }
            encoder.reset()
            waitersToWake = owner == nil
                ? drainWaiters.values.flatMap { $0 }
                : (drainWaiters.removeValue(forKey: capturedOwner) ?? [])
            if owner == nil {
                drainWaiters.removeAll()
            }
        } else {
            waitersToWake = []
        }
        stateLock.unlock()
        if !flush {
            encodeLock.unlock()
        }
        for waiter in waitersToWake {
            waiter.signal()
        }
        return capturedOwner
    }

    func invalidateIfCurrent(owner: UInt64) {
        let waitersToWake: [DispatchSemaphore]
        encodeLock.lock()
        stateLock.lock()
        if admittedOwner == owner {
            admittedOwner = 0
            acceptingCallbacks = false
        }
        if emittableOwner == owner {
            emittableOwner = 0
        }
        encoder.reset()
        waitersToWake = drainWaiters.removeValue(forKey: owner) ?? []
        stateLock.unlock()
        encodeLock.unlock()
        for waiter in waitersToWake {
            waiter.signal()
        }
    }

    func admitCallback(owner: UInt64) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard owner != 0, acceptingCallbacks, admittedOwner == owner else {
            return false
        }
        inFlightCallbacks[owner, default: 0] += 1
        return true
    }

    func finishCallback(
        owner: UInt64,
        samples: [Float]?,
        emitChunks: @escaping ([RawPcmEncodedChunk]) -> Void
    ) {
        if let samples = samples, !samples.isEmpty {
            encodeLock.lock()
            stateLock.lock()
            let shouldAppend = admittedOwner == owner && emittableOwner == owner
            let chunks = shouldAppend ? encoder.append(samples: samples) : []
            stateLock.unlock()
            if !chunks.isEmpty {
                // Enqueue onto main while still holding encodeLock and before decrementing
                // inFlightCallbacks so finishStopAndFlush strictly follows these chunks.
                dispatchMain { [weak self] in
                    guard let self = self else { return }
                    self.stateLock.lock()
                    let canEmit = self.emittableOwner == owner
                    self.stateLock.unlock()
                    guard canEmit else { return }
                    emitChunks(chunks)
                }
            }
            encodeLock.unlock()
        }
        stateLock.lock()
        var waitersToWake: [DispatchSemaphore] = []
        if let current = inFlightCallbacks[owner] {
            if current <= 1 {
                inFlightCallbacks.removeValue(forKey: owner)
                waitersToWake = drainWaiters.removeValue(forKey: owner) ?? []
            } else {
                inFlightCallbacks[owner] = current - 1
            }
        }
        stateLock.unlock()
        for waiter in waitersToWake {
            waiter.signal()
        }
    }

    func finishStopAndFlush(
        owner: UInt64,
        flush: Bool,
        waitTimeoutSeconds: TimeInterval = 2.0,
        emitTailAndResolveOnMain: @escaping (RawPcmEncodedChunk?) -> Void
    ) {
        var semaphore: DispatchSemaphore?
        stateLock.lock()
        if flush, owner != 0, admittedOwner == owner {
            acceptingCallbacks = false
            if (inFlightCallbacks[owner] ?? 0) > 0 {
                let sem = DispatchSemaphore(value: 0)
                drainWaiters[owner, default: []].append(sem)
                semaphore = sem
            }
        }
        stateLock.unlock()

        if let sem = semaphore {
            _ = sem.wait(timeout: .now() + waitTimeoutSeconds)
        }

        encodeLock.lock()
        stateLock.lock()
        let tailChunk: RawPcmEncodedChunk?
        if flush, owner != 0, admittedOwner == owner, emittableOwner == owner {
            admittedOwner = 0
            tailChunk = encoder.flush()
            encoder.reset()
        } else {
            if owner == 0 || admittedOwner == owner {
                admittedOwner = 0
            }
            if !flush && (owner == 0 || emittableOwner == owner) {
                emittableOwner = 0
            }
            encoder.reset()
            tailChunk = nil
        }
        stateLock.unlock()
        dispatchMain { [weak self] in
            guard let self = self else {
                emitTailAndResolveOnMain(nil)
                return
            }
            self.stateLock.lock()
            let valid = flush && owner != 0 && self.emittableOwner == owner
            if self.emittableOwner == owner {
                self.emittableOwner = 0
            }
            self.stateLock.unlock()
            emitTailAndResolveOnMain(valid ? tailChunk : nil)
        }
        encodeLock.unlock()
    }
}

/// Thread-safe start-token and at-most-once settlement tracker for raw PCM capture.
/// Keeps a strong reference to the pending call until ownership is explicitly consumed for
/// settlement, and invalidates any in-flight start token synchronously on stop/supersede.
final class RawPcmStartController<Call: AnyObject> {
    private let lock = NSLock()
    private var approvedToken: UInt64 = 0
    private var pendingCall: Call?
    private var pendingToken: UInt64 = 0

    var hasPendingStart: Bool {
        lock.lock()
        defer { lock.unlock() }
        return pendingCall != nil
    }

    func beginStart(_ call: Call) -> (token: UInt64, superseded: Call?) {
        lock.lock()
        defer { lock.unlock() }
        let superseded = pendingCall
        approvedToken &+= 1
        let token = approvedToken
        pendingCall = call
        pendingToken = token
        return (token, superseded)
    }

    func isExpected(token: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return approvedToken == token && pendingToken == token && pendingCall != nil
    }

    func invalidateAndTakePending() -> Call? {
        lock.lock()
        defer { lock.unlock() }
        approvedToken &+= 1
        let call = pendingCall
        pendingCall = nil
        pendingToken = 0
        return call
    }

    func takePendingIfCurrent(token: UInt64) -> Call? {
        lock.lock()
        defer { lock.unlock() }
        guard approvedToken == token, pendingToken == token, let call = pendingCall else {
            return nil
        }
        pendingCall = nil
        pendingToken = 0
        return call
    }
}

// MARK: - Background TTS Lifecycle Policy

enum TtsLifecycleEvent: Equatable {
    case willResignActive
    case didEnterBackground
    case audioSessionInterruptionBegan
    case audioSessionInterruptionEnded
}

struct TtsLifecycleDecision: Equatable {
    let shouldStopCapture: Bool
    let shouldStopTts: Bool
    let shouldDeactivateAudioSession: Bool
    let shouldScheduleWarmHold: Bool
}

enum TtsBackgroundLifecyclePolicy {
    static func decide(
        event: TtsLifecycleEvent,
        isTtsActive: Bool,
        hasActiveCapture: Bool,
        hasPendingInterSegmentGrace: Bool = false
    ) -> TtsLifecycleDecision {
        switch event {
        case .audioSessionInterruptionEnded:
            return TtsLifecycleDecision(
                shouldStopCapture: false,
                shouldStopTts: false,
                shouldDeactivateAudioSession: false,
                shouldScheduleWarmHold: false
            )
        case .audioSessionInterruptionBegan:
            return TtsLifecycleDecision(
                shouldStopCapture: true,
                shouldStopTts: isTtsActive || hasPendingInterSegmentGrace,
                shouldDeactivateAudioSession: true,
                shouldScheduleWarmHold: false
            )
        case .willResignActive, .didEnterBackground:
            if isTtsActive || hasPendingInterSegmentGrace {
                // Keep AVAudioSession alive for the active utterance or bounded 1.5s inter-segment
                // grace window; stop capture only if a race left STT open, never deactivating early
                // or resetting the grace deadline.
                return TtsLifecycleDecision(
                    shouldStopCapture: hasActiveCapture,
                    shouldStopTts: false,
                    shouldDeactivateAudioSession: false,
                    shouldScheduleWarmHold: false
                )
            }
            return TtsLifecycleDecision(
                shouldStopCapture: true,
                shouldStopTts: false,
                shouldDeactivateAudioSession: true,
                shouldScheduleWarmHold: false
            )
        }
    }

    static func shouldStopTtsOnRouteChange(
        reasonRawValue: UInt,
        isTtsActive: Bool,
        hasPendingInterSegmentGrace: Bool = false
    ) -> Bool {
        // AVAudioSession.RouteChangeReason.oldDeviceUnavailable == 2 (e.g. headphones unplugged)
        (isTtsActive || hasPendingInterSegmentGrace) && reasonRawValue == 2
    }
}

struct TtsInterSegmentGraceTracker: Equatable {
    private(set) var deadline: Date?
    private(set) var token: UInt64 = 0
    private(set) var externalPlaybackId: String?
    private(set) var externalUtteranceId: String?

    mutating func arm(
        at now: Date = Date(),
        graceSeconds: TimeInterval = TtsAudioSessionReleasePolicy.interSegmentGraceSeconds,
        externalPlaybackId: String? = nil,
        externalUtteranceId: String? = nil
    ) -> UInt64 {
        token &+= 1
        deadline = now.addingTimeInterval(graceSeconds)
        self.externalPlaybackId = externalPlaybackId
        self.externalUtteranceId = externalUtteranceId
        return token
    }

    mutating func isActive(at now: Date = Date()) -> Bool {
        guard let deadline else { return false }
        if now < deadline {
            return true
        }
        self.deadline = nil
        self.externalPlaybackId = nil
        self.externalUtteranceId = nil
        return false
    }

    mutating func clear() {
        deadline = nil
        externalPlaybackId = nil
        externalUtteranceId = nil
        token &+= 1
    }

    mutating func expireIfMatching(token expectedToken: UInt64) -> Bool {
        guard token == expectedToken else { return false }
        deadline = nil
        externalPlaybackId = nil
        externalUtteranceId = nil
        return true
    }
}

struct TtsPlaybackInterruptionGuard: Equatable {
    private(set) var lastInterruptedPlaybackId: String?

    mutating func markInterrupted(playbackId: String?) {
        guard let playbackId, !playbackId.isEmpty else { return }
        lastInterruptedPlaybackId = playbackId
    }

    mutating func admitStart(playbackId: String?) -> Bool {
        guard let blockedId = lastInterruptedPlaybackId else {
            return true
        }
        guard let playbackId, !playbackId.isEmpty else {
            lastInterruptedPlaybackId = nil
            return true
        }
        if playbackId == blockedId {
            return false
        }
        lastInterruptedPlaybackId = nil
        return true
    }

    mutating func clear() {
        lastInterruptedPlaybackId = nil
    }
}

enum TtsPlaybackStopReason: Equatable {
    case naturalFinish
    case explicitStop
    case cancelled
    case audioSessionInterruption
    case playbackError
    case capturePreempted
}

enum TtsAudioSessionReleaseDecision: Equatable {
    case deferRelease(delaySeconds: TimeInterval)
    case releaseImmediately
}

enum TtsAudioSessionReleasePolicy {
    static let interSegmentGraceSeconds: TimeInterval = 1.5

    static func decide(reason: TtsPlaybackStopReason) -> TtsAudioSessionReleaseDecision {
        switch reason {
        case .naturalFinish:
            return .deferRelease(delaySeconds: interSegmentGraceSeconds)
        case .explicitStop, .cancelled, .audioSessionInterruption, .playbackError, .capturePreempted:
            return .releaseImmediately
        }
    }
}

enum VoiceCaptureTeardownPolicy {
    static func shouldDeactivateAudioSessionOnCaptureStop(
        hasPendingOrActiveTts: Bool,
        hasOtherCapture: Bool
    ) -> Bool {
        !hasPendingOrActiveTts && !hasOtherCapture
    }
}

enum AudioSessionOwnerKind: Equatable {
    case none
    case asr(UInt64)
    case rawPcm(UInt64)
    case tts
}

enum AudioCaptureTeardownPolicy {
    static func shouldStopCaptureAudioForAsr(
        capturedAsrOwner: UInt64,
        sessionOwner: AudioSessionOwnerKind,
        activeAsrTapOwner: UInt64?,
        activeRawPcmTapOwner: UInt64?,
        isRawPcmCaptureActive: Bool,
        hasPendingRawPcmStart: Bool,
        pendingTtsHandoffEpoch: UInt64 = 0,
        capturedMetricsEpoch: UInt64 = 0,
        sessionHardwareEpoch: UInt64 = 0
    ) -> Bool {
        if activeRawPcmTapOwner != nil || isRawPcmCaptureActive || hasPendingRawPcmStart {
            return false
        }
        switch sessionOwner {
        case .rawPcm:
            return false
        case .tts:
            return pendingTtsHandoffEpoch != 0
                && capturedMetricsEpoch != 0
                && pendingTtsHandoffEpoch <= capturedMetricsEpoch
                && sessionHardwareEpoch <= capturedMetricsEpoch
        case .asr(let currentOwner):
            return capturedAsrOwner != 0 && currentOwner == capturedAsrOwner
        case .none:
            return capturedAsrOwner != 0
                && (activeAsrTapOwner == nil || activeAsrTapOwner == capturedAsrOwner)
        }
    }

    static func shouldStopCaptureAudioForRawPcm(
        capturedRawPcmOwner: UInt64,
        sessionOwner: AudioSessionOwnerKind,
        activeAsrTapOwner: UInt64?,
        activeRawPcmTapOwner: UInt64?,
        hasPendingRawPcmStart: Bool,
        capturedMetricsEpoch: UInt64 = 0,
        sessionHardwareEpoch: UInt64 = 0,
        pendingTtsHandoffEpoch: UInt64 = 0
    ) -> Bool {
        if activeAsrTapOwner != nil {
            return false
        }
        switch sessionOwner {
        case .asr:
            return false
        case .tts:
            return !hasPendingRawPcmStart
                && pendingTtsHandoffEpoch != 0
                && capturedMetricsEpoch != 0
                && pendingTtsHandoffEpoch <= capturedMetricsEpoch
                && sessionHardwareEpoch <= capturedMetricsEpoch
        case .rawPcm(let currentOwner):
            if capturedRawPcmOwner == 0 {
                return currentOwner == 0
                    && !hasPendingRawPcmStart
                    && activeRawPcmTapOwner == nil
                    && (capturedMetricsEpoch == 0 || sessionHardwareEpoch <= capturedMetricsEpoch)
            }
            return currentOwner == 0 || currentOwner == capturedRawPcmOwner
        case .none:
            if hasPendingRawPcmStart {
                return false
            }
            if capturedRawPcmOwner == 0 {
                return activeRawPcmTapOwner == nil
            }
            return activeRawPcmTapOwner == nil || activeRawPcmTapOwner == capturedRawPcmOwner
        }
    }

    /// Dedicated force-teardown decision for WKWebView WebContent termination.
    /// Cleans up ANY capture hardware (ASR or raw PCM, including an orphaned ASR tap
    /// caught mid-handoff while a raw PCM start was pending) belonging to or preceding
    /// `capturedMetricsEpoch`, without touching newer post-reload sessions or active TTS.
    static func shouldStopCaptureAudioOnWebContentTermination(
        sessionOwner: AudioSessionOwnerKind,
        activeAsrTapOwner: UInt64?,
        activeRawPcmTapOwner: UInt64?,
        isRawPcmCaptureActive: Bool,
        hasPendingRawPcmStart: Bool,
        capturedMetricsEpoch: UInt64,
        sessionHardwareEpoch: UInt64
    ) -> Bool {
        if sessionHardwareEpoch > capturedMetricsEpoch {
            return false
        }
        if isRawPcmCaptureActive || hasPendingRawPcmStart {
            return false
        }
        switch sessionOwner {
        case .tts:
            return false
        case .asr, .rawPcm:
            return true
        case .none:
            return activeAsrTapOwner != nil || activeRawPcmTapOwner != nil
        }
    }

    static func shouldFinalizeCaptureReleaseOnDeactivation(
        preserveCaptureAttemptMetrics: Bool,
        deactivationOutcome: AudioSessionDeactivationOutcome
    ) -> Bool {
        !preserveCaptureAttemptMetrics && deactivationOutcome != .uncertainNeedsConfirm
    }
}

enum AudioConfigurationChangeAction: Equatable {
    case ignoreStaleEngine
    case deactivateIdleSession(preserveTts: Bool)
    case teardownForBackground
    case recoverActiveCapture
}

final class AudioConfigurationRecoveryTracker {
    private let lock = NSLock()
    private var owner: AudioSessionOwnerKind = .none
    private var attempts: Int = 0
    private var awaitingHealthyPcm: Bool = false
    private let maxAttemptsPerOwner: Int

    init(maxAttemptsPerOwner: Int = 3) {
        self.maxAttemptsPerOwner = max(1, maxAttemptsPerOwner)
    }

    func recordAttemptAndShouldRecover(for currentOwner: AudioSessionOwnerKind) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        switch currentOwner {
        case .none, .tts:
            return false
        case .asr, .rawPcm:
            if owner != currentOwner {
                owner = currentOwner
                attempts = 1
                awaitingHealthyPcm = true
                return true
            }
            guard attempts < maxAttemptsPerOwner else {
                return false
            }
            attempts += 1
            awaitingHealthyPcm = true
            return true
        }
    }

    /// Ends the current recovery cycle once non-zero PCM audio flows again for the same owner,
    /// allowing future independent route/format transitions in long healthy captures while still
    /// bounding repeated failures or zero-PCM loops.
    func noteHealthyPcm(for currentOwner: AudioSessionOwnerKind, hasNonZeroSample: () -> Bool) {
        lock.lock()
        let needsCheck = (owner == currentOwner && awaitingHealthyPcm)
        lock.unlock()
        guard needsCheck, hasNonZeroSample() else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        if owner == currentOwner && awaitingHealthyPcm {
            attempts = 0
            awaitingHealthyPcm = false
        }
    }

    func reset(owner targetOwner: AudioSessionOwnerKind? = nil) {
        lock.lock()
        defer { lock.unlock() }
        if let targetOwner, owner != targetOwner {
            return
        }
        owner = .none
        attempts = 0
        awaitingHealthyPcm = false
    }
}

enum AudioConfigurationRecoveryOutcome: Equatable {
    case noActiveOwner
    case recoveredFast
    case recoveredAfterSessionCycle
    case abortedStaleOwner
    case exhausted
    case failed(errorCode: Int)
}

enum AudioConfigurationRecoveryExecutor {
    static func execute(
        owner: AudioSessionOwnerKind,
        tracker: AudioConfigurationRecoveryTracker,
        isTargetStillCurrent: () -> Bool,
        recoverFast: () throws -> Void,
        recoverCycled: () throws -> Void,
        onFastError: (_ errorCode: Int) -> Void = { _ in },
        onFail: (_ errorCode: Int?) -> Void
    ) -> AudioConfigurationRecoveryOutcome {
        guard owner != .none, owner != .tts, isTargetStillCurrent() else {
            return .noActiveOwner
        }
        guard tracker.recordAttemptAndShouldRecover(for: owner) else {
            onFail(nil)
            return .exhausted
        }
        do {
            try recoverFast()
            guard isTargetStillCurrent() else { return .abortedStaleOwner }
            return .recoveredFast
        } catch {
            let fastCode = (error as NSError).code
            onFastError(fastCode)
            guard isTargetStillCurrent() else { return .abortedStaleOwner }
            do {
                try recoverCycled()
                guard isTargetStillCurrent() else { return .abortedStaleOwner }
                return .recoveredAfterSessionCycle
            } catch {
                let failCode = (error as NSError).code
                onFail(failCode)
                return .failed(errorCode: failCode)
            }
        }
    }
}

enum SpeechLogErrorCategory: String, Equatable {
    case none
    case permissionDenied = "permission_denied"
    case cancelledDuringStartup = "cancelled_during_startup"
    case audioConfigRecoveryExhausted = "audio_config_recovery_exhausted"
    case audioRebuildFailed = "audio_rebuild_failed"
    case startFailed = "start_failed"
    case modelError = "model_error"
    case recognitionError = "recognition_error"

    static func classify(_ message: String) -> SpeechLogErrorCategory {
        let lower = message.lowercased()
        if lower.contains("permission") || lower.contains("denied") {
            return .permissionDenied
        }
        if lower.contains("cancelled during startup") {
            return .cancelledDuringStartup
        }
        if lower.contains("recovery exhausted") {
            return .audioConfigRecoveryExhausted
        }
        if lower.contains("rebuild") || lower.contains("zero-pcm") {
            return .audioRebuildFailed
        }
        if lower.contains("model") {
            return .modelError
        }
        if lower.contains("start") {
            return .startFailed
        }
        return .recognitionError
    }
}

enum AudioConfigurationChangePolicy {
    static func decide(
        notifiedEngineMatchesActive: Bool,
        hasActiveCapture: Bool,
        isBackgrounded: Bool,
        sessionHardwareOwner: AudioSessionOwnerKind
    ) -> AudioConfigurationChangeAction {
        guard notifiedEngineMatchesActive else {
            return .ignoreStaleEngine
        }
        guard hasActiveCapture else {
            return .deactivateIdleSession(preserveTts: sessionHardwareOwner == .tts)
        }
        if isBackgrounded {
            return .teardownForBackground
        }
        return .recoverActiveCapture
    }
}

/// Low-overhead single-monotonic-clock (`ProcessInfo.processInfo.systemUptime`) startup latency tracker
/// measuring capture invocation -> first valid non-zero captured frame (excluding permission prompts).
final class VoiceCaptureStartupMetrics {
    enum Kind: String, Equatable {
        case first
        case afterRelease = "after_release"
    }

    struct Record: Equatable {
        let seq: Int
        let kind: Kind
        let backend: String
        let startupMs: Double
        let excludedPromptMs: Double
        let hadPermissionPrompt: Bool
        let releaseGapMs: Double?
    }

    static let maxRecords = 16

    private let lock = NSLock()
    private var currentEpoch: UInt64 = 0
    private var attemptActive = false
    private var attemptStartUptime: TimeInterval = 0
    private var excludedPromptSeconds: TimeInterval = 0
    private var hadPermissionPrompt = false
    private var firstValidFrameRecorded = false
    private var lastReleasedUptime: TimeInterval?
    private var recordingSeq = 0
    private var records: [Record] = []

    func beginAttempt(epoch: UInt64 = 1, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        lock.lock()
        if epoch >= currentEpoch {
            currentEpoch = epoch
            attemptActive = true
            attemptStartUptime = now
            excludedPromptSeconds = 0
            hadPermissionPrompt = false
            firstValidFrameRecorded = false
        }
        lock.unlock()
    }

    func excludePermissionPrompt(durationSeconds: TimeInterval, epoch: UInt64? = nil) {
        lock.lock()
        let matchesEpoch = epoch == nil || epoch == currentEpoch
        if attemptActive && matchesEpoch && !firstValidFrameRecorded {
            hadPermissionPrompt = true
            if durationSeconds > 0 && durationSeconds.isFinite {
                excludedPromptSeconds += durationSeconds
            }
        }
        lock.unlock()
    }

    @discardableResult
    func noteTapSamples(
        _ samples: [Float],
        backend: String,
        epoch: UInt64? = nil,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Record? {
        lock.lock()
        let matchesEpoch = epoch == nil || epoch == currentEpoch
        guard attemptActive, matchesEpoch, !firstValidFrameRecorded else {
            lock.unlock()
            return nil
        }
        lock.unlock()

        guard !samples.isEmpty, samples.contains(where: { $0 != 0 && $0.isFinite }) else {
            return nil
        }

        lock.lock()
        let stillMatchesEpoch = epoch == nil || epoch == currentEpoch
        guard attemptActive, stillMatchesEpoch, !firstValidFrameRecorded else {
            lock.unlock()
            return nil
        }
        firstValidFrameRecorded = true
        recordingSeq += 1
        let startupMs = max(0, (now - attemptStartUptime - excludedPromptSeconds) * 1000.0)
        let releaseGapMs = lastReleasedUptime.map { max(0, (attemptStartUptime - $0) * 1000.0) }
        let record = Record(
            seq: recordingSeq,
            kind: lastReleasedUptime == nil ? .first : .afterRelease,
            backend: backend,
            startupMs: startupMs,
            excludedPromptMs: max(0, excludedPromptSeconds * 1000.0),
            hadPermissionPrompt: hadPermissionPrompt,
            releaseGapMs: releaseGapMs
        )
        records.append(record)
        if records.count > Self.maxRecords {
            records.removeFirst(records.count - Self.maxRecords)
        }
        lock.unlock()
        return record
    }

    func markCaptureReleased(epoch: UInt64? = nil, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        lock.lock()
        if let epoch {
            if epoch == currentEpoch {
                attemptActive = false
                lastReleasedUptime = now
            } else if !attemptActive {
                lastReleasedUptime = now
            }
        } else {
            attemptActive = false
            lastReleasedUptime = now
        }
        lock.unlock()
    }

    func cancelAttempt(epoch: UInt64? = nil) {
        lock.lock()
        if epoch == nil || epoch == currentEpoch {
            attemptActive = false
        }
        lock.unlock()
    }

    func snapshotRecords() -> [Record] {
        lock.lock()
        defer { lock.unlock() }
        return records
    }
}

enum TtsAudioPayloadValidationError: Error, Equatable {
    case empty
    case invalidBase64
    case tooLarge(maxBytes: Int)

    var message: String {
        switch self {
        case .empty:
            return "Audio data is required"
        case .invalidBase64:
            return "Invalid base64 audio data"
        case .tooLarge(let maxBytes):
            return "Audio payload exceeds maximum size (\(maxBytes) bytes)"
        }
    }
}

enum TtsAudioPayloadValidator {
    static let maxDecodedBytes = 25 * 1024 * 1024

    static func decodeBase64Audio(_ raw: String?) -> Result<Data, TtsAudioPayloadValidationError> {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else {
            return .failure(.empty)
        }
        // Reject oversized encoded payloads before decoding (base64 expands by ~4/3).
        let maxEncodedChars = ((maxDecodedBytes + 2) / 3) * 4 + 1024
        guard trimmed.count <= maxEncodedChars else {
            return .failure(.tooLarge(maxBytes: maxDecodedBytes))
        }
        guard let decoded = Data(base64Encoded: trimmed) else {
            return .failure(.invalidBase64)
        }
        guard !decoded.isEmpty else {
            return .failure(.empty)
        }
        guard decoded.count <= maxDecodedBytes else {
            return .failure(.tooLarge(maxBytes: maxDecodedBytes))
        }
        return .success(decoded)
    }
}

enum ZeroPcmWatchdogAction: Equatable {
    case none
    case triggerRebuild(attempt: Int)
}

/// Thread-safe pure-Foundation watchdog detecting consecutive all-zero PCM buffers at the
/// start of an audio tap (typically caused by stale CoreAudio/RemoteIO graphs on iOS).
/// Ignores quiet-room non-zero samples and post-speech silence once real audio arrives, and
/// caps rebuild attempts per capture owner.
final class ZeroPcmTapWatchdog {
    static let defaultZeroSampleThreshold = 9_600 // 600ms @ 16kHz mono (headroom above rapid-cycle iOS cold start)
    static let defaultMinimumZeroCallbacks = 2
    static let defaultMaxRebuilds = 2
    // Sub-floor CoreAudio/RemoteIO residual noise (< 1e-5, which quantizes to Int16 0)
    // must not latch healthy capture while preserving 1e-5 quiet-room floor.
    static let defaultNonSilentSampleFloor: Float = 1e-5

    private let lock = NSLock()
    let zeroSampleThreshold: Int
    let minimumZeroCallbacks: Int
    private let maxRebuilds: Int
    private let requireNonZeroInt16Encoding: Bool

    private var activeOwner: UInt64 = 0
    private var hasObservedNonZero = false
    private var consecutiveZeroSamples = 0
    private var consecutiveZeroCallbacks = 0
    private var rebuildAttempts = 0
    private var rebuildPending = false

    init(
        zeroSampleThreshold: Int = ZeroPcmTapWatchdog.defaultZeroSampleThreshold,
        minimumZeroCallbacks: Int = ZeroPcmTapWatchdog.defaultMinimumZeroCallbacks,
        maxRebuilds: Int = ZeroPcmTapWatchdog.defaultMaxRebuilds,
        requireNonZeroInt16Encoding: Bool = false
    ) {
        self.zeroSampleThreshold = max(1, zeroSampleThreshold)
        self.minimumZeroCallbacks = max(1, minimumZeroCallbacks)
        self.maxRebuilds = max(0, maxRebuilds)
        self.requireNonZeroInt16Encoding = requireNonZeroInt16Encoding
    }

    func beginCapture(owner: UInt64) {
        lock.lock()
        defer { lock.unlock() }
        activeOwner = owner
        hasObservedNonZero = false
        consecutiveZeroSamples = 0
        consecutiveZeroCallbacks = 0
        rebuildAttempts = 0
        rebuildPending = false
    }

    func noteTapRestarted(owner: UInt64) {
        lock.lock()
        defer { lock.unlock() }
        guard activeOwner == owner, owner != 0 else { return }
        hasObservedNonZero = false
        consecutiveZeroSamples = 0
        consecutiveZeroCallbacks = 0
        rebuildPending = false
    }

    func clear(owner: UInt64? = nil) {
        lock.lock()
        defer { lock.unlock() }
        if let owner, activeOwner != owner {
            return
        }
        activeOwner = 0
        hasObservedNonZero = false
        consecutiveZeroSamples = 0
        consecutiveZeroCallbacks = 0
        rebuildAttempts = 0
        rebuildPending = false
    }

    func observe(samples: [Float], owner: UInt64) -> ZeroPcmWatchdogAction {
        guard !samples.isEmpty else { return .none }
        let hasNonZeroSample = requireNonZeroInt16Encoding
            ? samples.contains { RawPcmChunkEncoder.quantizesToNonZeroInt16($0) }
            : samples.contains { abs($0) >= Self.defaultNonSilentSampleFloor }
        lock.lock()
        defer { lock.unlock() }
        guard activeOwner == owner, owner != 0 else {
            return .none
        }
        if hasNonZeroSample {
            hasObservedNonZero = true
            consecutiveZeroSamples = 0
            consecutiveZeroCallbacks = 0
            rebuildPending = false
            return .none
        }
        guard !hasObservedNonZero, !rebuildPending, rebuildAttempts < maxRebuilds else {
            return .none
        }
        consecutiveZeroSamples &+= samples.count
        consecutiveZeroCallbacks &+= 1
        guard consecutiveZeroSamples >= zeroSampleThreshold,
              consecutiveZeroCallbacks >= minimumZeroCallbacks else {
            return .none
        }
        rebuildAttempts += 1
        rebuildPending = true
        consecutiveZeroSamples = 0
        consecutiveZeroCallbacks = 0
        return .triggerRebuild(attempt: rebuildAttempts)
    }

    func finishRebuildAttempt(owner: UInt64, succeeded _: Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard activeOwner == owner else { return }
        rebuildPending = false
        consecutiveZeroSamples = 0
        consecutiveZeroCallbacks = 0
    }

    func beginNextRetryAfterFailure(owner: UInt64) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        guard activeOwner == owner, owner != 0, !hasObservedNonZero, rebuildAttempts < maxRebuilds else {
            rebuildPending = false
            return nil
        }
        rebuildAttempts += 1
        rebuildPending = true
        consecutiveZeroSamples = 0
        consecutiveZeroCallbacks = 0
        return rebuildAttempts
    }

    func hasHealthySignal(owner: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeOwner == owner && owner != 0 && hasObservedNonZero
    }

    func triggerNoCallbackRebuild(owner: UInt64) -> ZeroPcmWatchdogAction {
        lock.lock()
        defer { lock.unlock() }
        guard activeOwner == owner, owner != 0, !hasObservedNonZero, !rebuildPending else {
            return .none
        }
        guard rebuildAttempts < maxRebuilds else {
            return .none
        }
        rebuildAttempts += 1
        rebuildPending = true
        consecutiveZeroSamples = 0
        consecutiveZeroCallbacks = 0
        return .triggerRebuild(attempt: rebuildAttempts)
    }

    func isRebuildBudgetExhausted(owner: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeOwner == owner && owner != 0 && !hasObservedNonZero && !rebuildPending && rebuildAttempts >= maxRebuilds
    }
}

/// Thread-safe owner+generation-isolated startup stall watchdog for tap callbacks that never arrive
/// (e.g., silent RemoteIO startup with zero buffers delivered and zero AVAudioSession route events).
final class RawPcmNoCallbackWatchdog {
    static let defaultTimeoutSeconds: TimeInterval = 1.0

    private let lock = NSLock()
    private let queue: DispatchQueue
    private let timeoutSeconds: TimeInterval
    private var generation: UInt64 = 0
    private var activeOwner: UInt64 = 0
    private var observedValidTap = false
    private var workItem: DispatchWorkItem?
    private(set) var armedCountForTesting = 0

    init(
        queue: DispatchQueue,
        timeoutSeconds: TimeInterval = RawPcmNoCallbackWatchdog.defaultTimeoutSeconds
    ) {
        self.queue = queue
        self.timeoutSeconds = max(0.01, timeoutSeconds)
    }

    func arm(owner: UInt64, onStall: @escaping (_ owner: UInt64) -> Void) {
        guard owner != 0 else { return }
        lock.lock()
        generation &+= 1
        let token = generation
        activeOwner = owner
        observedValidTap = false
        workItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            let shouldFire = self.generation == token && self.activeOwner == owner && !self.observedValidTap
            if shouldFire {
                self.workItem = nil
            }
            self.lock.unlock()
            if shouldFire {
                onStall(owner)
            }
        }
        workItem = item
        armedCountForTesting += 1
        lock.unlock()
        queue.asyncAfter(deadline: .now() + timeoutSeconds, execute: item)
    }

    func noteValidTapCallback(owner: UInt64) {
        lock.lock()
        defer { lock.unlock() }
        guard activeOwner == owner, owner != 0 else { return }
        observedValidTap = true
        generation &+= 1
        workItem?.cancel()
        workItem = nil
    }

    func cancel(owner: UInt64? = nil) {
        lock.lock()
        defer { lock.unlock() }
        if let owner, activeOwner != owner {
            return
        }
        activeOwner = 0
        observedValidTap = false
        generation &+= 1
        workItem?.cancel()
        workItem = nil
    }

    var hasPendingTimerForTesting: Bool {
        lock.lock()
        defer { lock.unlock() }
        return workItem != nil && !(workItem?.isCancelled ?? true)
    }
}

enum RawPcmStartupSampleAction: Equatable {
    case none
    case healthy
    case triggerRebuild(attempt: Int)
    case failExhausted(detail: String)
}

enum RawPcmStartupStallAction: Equatable {
    case none
    case triggerRebuild(attempt: Int)
    case failExhausted(detail: String)
}

/// Unified raw-PCM startup watchdog coordinating quantized-Int16 zero-buffer detection
/// and the no-healthy-input stall timer under a shared 2-rebuild budget.
/// Empty or all-zero (sub-LSB) callbacks NEVER disarm the stall timer; only a frame containing
/// at least one sample that quantizes to a non-zero Int16 latches healthy and disarms protection.
final class RawPcmStartupCoordinator {
    let zeroWatchdog: ZeroPcmTapWatchdog
    let noCallbackWatchdog: RawPcmNoCallbackWatchdog

    private let lock = NSLock()
    private var postExhaustOwner: UInt64 = 0
    private var postExhaustZeroSamples: Int = 0
    private var postExhaustZeroCallbacks: Int = 0
    private var postExhaustFailed: Bool = false

    init(
        queue: DispatchQueue,
        timeoutSeconds: TimeInterval = RawPcmNoCallbackWatchdog.defaultTimeoutSeconds,
        zeroSampleThreshold: Int = ZeroPcmTapWatchdog.defaultZeroSampleThreshold,
        minimumZeroCallbacks: Int = ZeroPcmTapWatchdog.defaultMinimumZeroCallbacks,
        maxRebuilds: Int = ZeroPcmTapWatchdog.defaultMaxRebuilds
    ) {
        self.zeroWatchdog = ZeroPcmTapWatchdog(
            zeroSampleThreshold: zeroSampleThreshold,
            minimumZeroCallbacks: minimumZeroCallbacks,
            maxRebuilds: maxRebuilds,
            requireNonZeroInt16Encoding: true
        )
        self.noCallbackWatchdog = RawPcmNoCallbackWatchdog(
            queue: queue,
            timeoutSeconds: timeoutSeconds
        )
    }

    func beginCapture(owner: UInt64) {
        lock.lock()
        postExhaustOwner = owner
        postExhaustZeroSamples = 0
        postExhaustZeroCallbacks = 0
        postExhaustFailed = false
        lock.unlock()
        noCallbackWatchdog.cancel()
        zeroWatchdog.beginCapture(owner: owner)
    }

    func noteTapRestarted(owner: UInt64) {
        lock.lock()
        if postExhaustOwner == owner {
            postExhaustZeroSamples = 0
            postExhaustZeroCallbacks = 0
            postExhaustFailed = false
        }
        lock.unlock()
        noCallbackWatchdog.cancel(owner: owner)
        zeroWatchdog.noteTapRestarted(owner: owner)
    }

    func onTapInstalled(owner: UInt64, onStall: @escaping (_ owner: UInt64) -> Void) {
        guard !zeroWatchdog.hasHealthySignal(owner: owner) else {
            return
        }
        lock.lock()
        if postExhaustOwner == owner {
            postExhaustZeroSamples = 0
            postExhaustZeroCallbacks = 0
        }
        let alreadyFailed = (postExhaustOwner == owner && postExhaustFailed)
        lock.unlock()
        guard !alreadyFailed else { return }
        noCallbackWatchdog.arm(owner: owner, onStall: onStall)
    }

    func observeTapSamples(_ samples: [Float]?, owner: UInt64) -> RawPcmStartupSampleAction {
        guard let samples, !samples.isEmpty else {
            // Nil conversion or empty frame must leave startup stall protection armed.
            return .none
        }
        let hasHealthySignal = samples.contains { RawPcmChunkEncoder.quantizesToNonZeroInt16($0) }
        if hasHealthySignal {
            _ = zeroWatchdog.observe(samples: samples, owner: owner)
            guard zeroWatchdog.hasHealthySignal(owner: owner) else {
                return .none
            }
            noCallbackWatchdog.noteValidTapCallback(owner: owner)
            lock.lock()
            if postExhaustOwner == owner {
                postExhaustZeroSamples = 0
                postExhaustZeroCallbacks = 0
                postExhaustFailed = false
            }
            lock.unlock()
            return .healthy
        }

        // Silent/sub-LSB frame: NEVER cancel noCallbackWatchdog unless zeroWatchdog triggers a rebuild
        // (which cancels the stale timer so tap reinstall re-arms) or exhaustion fails capture.
        if case .triggerRebuild(let attempt) = zeroWatchdog.observe(samples: samples, owner: owner) {
            noCallbackWatchdog.cancel(owner: owner)
            lock.lock()
            if postExhaustOwner == owner {
                postExhaustZeroSamples = 0
                postExhaustZeroCallbacks = 0
            }
            lock.unlock()
            return .triggerRebuild(attempt: attempt)
        }

        if zeroWatchdog.isRebuildBudgetExhausted(owner: owner) {
            var shouldFail = false
            lock.lock()
            if postExhaustOwner == owner && !postExhaustFailed {
                postExhaustZeroSamples &+= samples.count
                postExhaustZeroCallbacks &+= 1
                if postExhaustZeroSamples >= zeroWatchdog.zeroSampleThreshold,
                   postExhaustZeroCallbacks >= zeroWatchdog.minimumZeroCallbacks {
                    postExhaustFailed = true
                    shouldFail = true
                }
            }
            lock.unlock()
            if shouldFail {
                noCallbackWatchdog.cancel(owner: owner)
                return .failExhausted(detail: "Microphone produced no audio")
            }
        }
        return .none
    }

    func handleNoCallbackStall(owner: UInt64) -> RawPcmStartupStallAction {
        if case .triggerRebuild(let attempt) = zeroWatchdog.triggerNoCallbackRebuild(owner: owner) {
            lock.lock()
            if postExhaustOwner == owner {
                postExhaustZeroSamples = 0
                postExhaustZeroCallbacks = 0
            }
            lock.unlock()
            return .triggerRebuild(attempt: attempt)
        }
        if zeroWatchdog.isRebuildBudgetExhausted(owner: owner) {
            var shouldFail = false
            lock.lock()
            if postExhaustOwner == owner && !postExhaustFailed {
                postExhaustFailed = true
                shouldFail = true
            }
            lock.unlock()
            noCallbackWatchdog.cancel(owner: owner)
            if shouldFail {
                return .failExhausted(detail: "Microphone produced no audio")
            }
        }
        return .none
    }

    func clear(owner: UInt64? = nil) {
        noCallbackWatchdog.cancel(owner: owner)
        zeroWatchdog.clear(owner: owner)
        lock.lock()
        if owner == nil || postExhaustOwner == owner {
            postExhaustOwner = 0
            postExhaustZeroSamples = 0
            postExhaustZeroCallbacks = 0
            postExhaustFailed = false
        }
        lock.unlock()
    }

    func cancelTimerOnly(owner: UInt64? = nil) {
        noCallbackWatchdog.cancel(owner: owner)
    }

    var hasPendingTimerForTesting: Bool {
        noCallbackWatchdog.hasPendingTimerForTesting
    }
}

enum ZeroPcmRebuildOutcome: Equatable {
    case rebuilt
    case scheduledRetry(nextAttempt: Int, detail: String)
    case exhaustedFailed(String)
    case abortedInactiveBeforePrepare
    case abortedInactiveAfterPrepare
    case abortedInactiveAfterReinstall
    case abortedInactiveAfterFailure
}

/// Pure-Foundation rebuild lifecycle coordinator so XCTests can exercise the exact
/// live state transitions (owner preservation, watchdog budget retention, attempt-2
/// session cycling, retry on prepare/install throw, exhausted error teardown, and
/// mid-rebuild cancellation/background abort) without AVAudioEngine.
enum ZeroPcmRebuildCoordinator {
    static func executeRebuild(
        owner: UInt64,
        attempt: Int,
        watchdog: ZeroPcmTapWatchdog,
        isStillActive: () -> Bool,
        prepareEngineAndSession: (_ cycleSessionFirst: Bool) throws -> Void,
        reinstallTap: () throws -> Void,
        scheduleRetry: (_ nextAttempt: Int) -> Void,
        abortStaleCapture: () -> Void,
        failActiveCapture: (_ detail: String) -> Void
    ) -> ZeroPcmRebuildOutcome {
        guard isStillActive() else {
            watchdog.clear(owner: owner)
            return .abortedInactiveBeforePrepare
        }
        let cycleSessionFirst = attempt >= 2
        do {
            try prepareEngineAndSession(cycleSessionFirst)
            guard isStillActive() else {
                watchdog.clear(owner: owner)
                abortStaleCapture()
                return .abortedInactiveAfterPrepare
            }
            try reinstallTap()
            guard isStillActive() else {
                watchdog.clear(owner: owner)
                abortStaleCapture()
                return .abortedInactiveAfterReinstall
            }
            watchdog.finishRebuildAttempt(owner: owner, succeeded: true)
            return .rebuilt
        } catch {
            let detail = error.localizedDescription
            guard isStillActive() else {
                watchdog.clear(owner: owner)
                abortStaleCapture()
                return .abortedInactiveAfterFailure
            }
            if let nextAttempt = watchdog.beginNextRetryAfterFailure(owner: owner) {
                scheduleRetry(nextAttempt)
                return .scheduledRetry(nextAttempt: nextAttempt, detail: detail)
            }
            watchdog.clear(owner: owner)
            failActiveCapture(detail)
            return .exhaustedFailed(detail)
        }
    }
}

/// Thread-safe foreground gate and deferred-purge coalescer for MLX Metal caches.
/// Synchronizing or purging MLX Metal caches while iOS is backgrounded triggers a fatal
/// assertion (`SIGTRAP`) via `kIOGPUCommandBufferCallbackErrorBackgroundExecutionNotPermitted`.
final class MetalCacheClearGate {
    static let shared = MetalCacheClearGate()

    private let lock = NSLock()
    private var pendingClear = false
    private let canExecuteMetalNow: () -> Bool
    private let runMetalClear: () -> Void
    private let runMetalSync: () -> Void

    init(
        canExecuteMetalNow: @escaping () -> Bool = { MetalCacheClearGate.isAppActiveOnMain() },
        runMetalClear: @escaping () -> Void = { Qwen3ASRModel.clearMetalCache() },
        runMetalSync: @escaping () -> Void = { Qwen3ASRModel.synchronizeMetalStream() }
    ) {
        self.canExecuteMetalNow = canExecuteMetalNow
        self.runMetalClear = runMetalClear
        self.runMetalSync = runMetalSync
    }

    static func isAppActiveOnMain() -> Bool {
        #if canImport(UIKit)
        if Thread.isMainThread {
            return UIApplication.shared.applicationState == .active
        }
        return DispatchQueue.main.sync {
            UIApplication.shared.applicationState == .active
        }
        #else
        return true
        #endif
    }

    static func isAppForegroundOnMain() -> Bool {
        isAppActiveOnMain()
    }

    static func isAppBackgroundedOnMain() -> Bool {
        !isAppActiveOnMain()
    }

    var hasPendingClear: Bool {
        lock.lock()
        defer { lock.unlock() }
        return pendingClear
    }

    func markPending() {
        lock.lock()
        pendingClear = true
        lock.unlock()
    }

    private func canProceedNow(canRunMetal: () -> Bool) -> Bool {
        // Check main-thread UIKit state first (which may wait on DispatchQueue.main.sync and
        // let queued willResignActive/didEnterBackground handlers update coordinator state),
        // then re-check the coordinator/capture predicate immediately afterward.
        guard canExecuteMetalNow() else { return false }
        return canRunMetal()
    }

    /// Synchronize pending MLX GPU work synchronously only when foreground-active and permitted by
    /// `canRunMetal()`; otherwise skip GPU sync, run `onDefer()`, and record a pending clear.
    @discardableResult
    func synchronizeStreamOrDefer(
        canRunMetal: () -> Bool = { true },
        onDefer: () -> Void = {}
    ) -> Bool {
        guard canProceedNow(canRunMetal: canRunMetal) else {
            onDefer()
            markPending()
            return false
        }
        runMetalSync()
        return true
    }

    /// Execute `runMetalClear()` synchronously when both `canExecuteMetalNow()` and `canRunMetal()`
    /// confirm foreground execution; otherwise defer via `pendingClear = true`.
    @discardableResult
    func clearOrDefer(canRunMetal: () -> Bool = { true }) -> Bool {
        guard canProceedNow(canRunMetal: canRunMetal) else {
            markPending()
            return false
        }
        lock.lock()
        pendingClear = false
        lock.unlock()
        // Re-check immediately before Metal execution in case UIKit/coordinator transitioned to background.
        guard canProceedNow(canRunMetal: canRunMetal) else {
            markPending()
            return false
        }
        runMetalClear()
        return true
    }

    /// Flush a previously deferred Metal cache clear when foreground and allowed by `canRunMetal()`.
    @discardableResult
    func flushPendingIfPossible(canRunMetal: () -> Bool = { true }) -> Bool {
        lock.lock()
        let hasPending = pendingClear
        lock.unlock()
        guard hasPending else { return false }
        guard canProceedNow(canRunMetal: canRunMetal) else { return false }

        lock.lock()
        let stillPending = pendingClear
        if stillPending {
            pendingClear = false
        }
        lock.unlock()
        guard stillPending else { return false }

        // Final foreground barrier right before invoking MLX Metal sync/clear.
        guard canProceedNow(canRunMetal: canRunMetal) else {
            markPending()
            return false
        }
        runMetalClear()
        return true
    }
}

/// Pure Foundation/Dispatch session coordinator managing capture ownership, foreground Metal
/// gating, serial inbox draining, and lossless background/stop error reporting.
final class SpeechCoordinator {
    enum Event: Equatable {
        case started
        case stopped
        case audioLevel(Float)
        case partial(String)
        case final(String)
        case error(String)
    }
    enum CaptureResult {
        case samples([Float])
        case failure(String)
        case ignore
    }
    typealias DecodeResult = (text: String, tokens: [Int32])
    typealias DecodeFn = ([Float], [Int32], @escaping () -> Bool) -> DecodeResult?
    typealias RollbackPrefixFn = ([Int32], Int) -> [Int32]
    typealias SegmentCommitFn = () -> Void
    struct Decoder {
        let decode: DecodeFn
        let rollbackPrefix: RollbackPrefixFn
        let onSegmentCommit: SegmentCommitFn
        init(
            decode: @escaping DecodeFn,
            rollbackPrefix: @escaping RollbackPrefixFn = SpeechWindow.defaultRollbackPrefix,
            onSegmentCommit: @escaping SegmentCommitFn = {}
        ) {
            self.decode = decode
            self.rollbackPrefix = rollbackPrefix
            self.onSegmentCommit = onSegmentCommit
        }
    }

    private let lock = NSCondition()
    static let sharedMlxWorker = DispatchQueue(label: "com.imcodes.streaming-speech", qos: .userInteractive)
    let worker: DispatchQueue
    private let emitQueue: DispatchQueue
    private let onEvent: (Event) -> Void

    private var generation: UInt64 = 0
    private var eventOwner: UInt64 = 0
    private var inboxOwner: UInt64 = 0
    private var inFlightCapturesByOwner: [UInt64: Int] = [:]
    private var pendingStopCaptureError: [UInt64: String] = [:]
    private var stopInitiatedOwners: Set<UInt64> = []
    private var abortedOwner: UInt64 = 0
    private var isAppBackgrounded = false
    private var inbox = SpeechInbox()
    private var window = SpeechWindow()
    private var activeDecoder: Decoder?
    private var decoderOwner: UInt64 = 0
    private var startPendingOwner: UInt64 = 0
    private var startReadyCallback: (() -> Void)?
    private var drainInterruptedOwner: UInt64 = 0
    private var reportedErrorOwner: UInt64 = 0
    private var stoppedEmittedOwner: UInt64 = 0
    private var pendingStopCallbacks: [UInt64: [(String?) -> Void]] = [:]
    private var settledStopErrors: [UInt64: String?] = [:]

    init(
        worker: DispatchQueue = SpeechCoordinator.sharedMlxWorker,
        emitQueue: DispatchQueue = .main,
        onEvent: @escaping (Event) -> Void
    ) {
        self.worker = worker
        self.emitQueue = emitQueue
        self.onEvent = onEvent
    }

    func isCurrent(_ owner: UInt64) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return generation == owner
    }

    func isEventOwner(_ owner: UInt64) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return eventOwner == owner
    }

    func canRunMetal(_ owner: UInt64) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return eventOwner == owner && !isAppBackgrounded
    }

    var isBackgrounded: Bool {
        lock.lock(); defer { lock.unlock() }
        return isAppBackgrounded
    }

    var hasActiveCapture: Bool {
        lock.lock(); defer { lock.unlock() }
        return eventOwner != 0 && stoppedEmittedOwner != eventOwner
    }

    private func claimStoppedEmissionLocked(for owner: UInt64) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard eventOwner == owner, stoppedEmittedOwner != owner else { return false }
        stoppedEmittedOwner = owner
        return true
    }

    private func releaseCaptureLeaseLocked(for owner: UInt64) {
        let remaining = (inFlightCapturesByOwner[owner] ?? 1) - 1
        if remaining <= 0 {
            inFlightCapturesByOwner.removeValue(forKey: owner)
            lock.broadcast()
        } else {
            inFlightCapturesByOwner[owner] = remaining
        }
    }

    /// Policy deciding whether default/legacy local-model prewarm may load MLX weights.
    enum LocalRecognizerOwnershipPolicy {
        static func shouldPrewarmLocalRecognizer(
            audioOnly: Bool,
            isBackgrounded: Bool,
            modelAvailable: Bool,
            hasActiveLocalCapture: Bool,
            isRawPcmActiveOrPending: Bool
        ) -> Bool {
            !audioOnly
                && !isBackgrounded
                && modelAvailable
                && !hasActiveLocalCapture
                && !isRawPcmActiveOrPending
        }

        @discardableResult
        static func runPrewarmIfEligible(
            canWarmup: () -> Bool,
            loadRecognizer: () -> Void
        ) -> Bool {
            guard canWarmup() else { return false }
            loadRecognizer()
            return true
        }
    }

    private func deliverStopOutcome(
        owner: UInt64,
        finalText: String? = nil,
        errorMessage: String? = nil,
        outcomeError: String?,
        callbacks: [(String?) -> Void]
    ) {
        emitQueue.async { [weak self] in
            guard let self = self else {
                for cb in callbacks { cb(outcomeError) }
                return
            }
            if let finalText = finalText, self.isEventOwner(owner) {
                self.onEvent(.final(finalText))
            }
            if let errorMessage = errorMessage, self.isEventOwner(owner) {
                self.onEvent(.error(errorMessage))
            }
            if self.claimStoppedEmissionLocked(for: owner) {
                self.onEvent(.stopped)
            }
            for cb in callbacks {
                cb(outcomeError)
            }
        }
    }

    func beginStart(
        warmupSamples: Int = SpeechInbox.warmupSamples,
        makeDecode: @escaping () -> Decoder?,
        onStartReady: @escaping () -> Void,
        onSetupFailureTeardown: @escaping () -> Void
    ) -> UInt64 {
        lock.lock()
        generation &+= 1
        let owner = generation
        eventOwner = owner
        inboxOwner = owner
        abortedOwner = 0
        isAppBackgrounded = false
        inbox = SpeechInbox(warmupSamples: warmupSamples)
        pendingStopCaptureError.removeAll()
        stopInitiatedOwners.removeAll()
        startPendingOwner = owner
        startReadyCallback = onStartReady
        drainInterruptedOwner = 0
        reportedErrorOwner = 0
        settledStopErrors.removeAll()
        lock.broadcast()
        lock.unlock()

        // Enqueue decoder setup on the serial worker queue BEFORE starting AVAudioEngine
        // so any audio buffers captured while the model finishes warming up are queued
        // strictly behind this setup block and decoded in order without losing the first words.
        worker.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            let aborted = self.abortedOwner == owner || self.eventOwner != owner
            self.lock.unlock()
            guard !aborted else { return }
            guard let decoder = makeDecode() else {
                self.lock.lock()
                if self.decoderOwner == owner || self.decoderOwner == 0 {
                    self.activeDecoder = nil
                    self.decoderOwner = 0
                }
                let shouldReport = self.eventOwner == owner && self.reportedErrorOwner != owner
                if shouldReport { self.reportedErrorOwner = owner }
                self.lock.unlock()
                if shouldReport {
                    self.emitQueue.async {
                        if self.isEventOwner(owner) {
                            self.onEvent(.error("Offline speech model initialization failed"))
                            onSetupFailureTeardown()
                        }
                    }
                }
                return
            }
            self.lock.lock()
            let stillActive = self.eventOwner == owner && self.generation == owner && self.abortedOwner != owner
            self.lock.unlock()
            guard stillActive else { return }
            self.activeDecoder = decoder
            self.decoderOwner = owner
            self.window = SpeechWindow()
        }
        return owner
    }

    func cancelStartSetup(owner: UInt64) {
        lock.lock()
        abortedOwner = owner
        if startPendingOwner == owner {
            startPendingOwner = 0
            startReadyCallback = nil
        }
        lock.unlock()
    }

    func preserveFirstSamples(owner: UInt64) {
        lock.lock()
        defer { lock.unlock() }
        if inboxOwner == owner {
            inbox.preserveFirstSamples()
        }
    }

    func markStarted(owner: UInt64) {
        lock.lock()
        guard generation == owner, eventOwner == owner, startPendingOwner == owner else {
            lock.unlock()
            return
        }
        startPendingOwner = 0
        let readyCallback = startReadyCallback
        startReadyCallback = nil
        lock.unlock()

        emitQueue.async { [weak self] in
            readyCallback?()
            guard let self = self, self.isCurrent(owner) else { return }
            self.onEvent(.started)
        }
    }

    func failCapture(owner: UInt64, message: String, teardown: @escaping () -> Void) {
        emitQueue.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            let shouldReport = self.generation == owner && self.eventOwner == owner && self.reportedErrorOwner != owner
            if shouldReport { self.reportedErrorOwner = owner }
            self.lock.unlock()
            guard shouldReport else { return }
            self.onEvent(.error(message))
            teardown()
        }
    }

    @discardableResult
    func admitAndOffer(
        owner: UInt64,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime,
        onOverloadTeardown: @escaping () -> Void,
        onErrorTeardown: (() -> Void)? = nil,
        produce: () -> CaptureResult
    ) -> Bool {
        lock.lock()
        guard generation == owner, inboxOwner == owner else {
            lock.unlock()
            return false
        }
        inFlightCapturesByOwner[owner, default: 0] += 1
        lock.unlock()

        let result = produce()

        lock.lock()
        releaseCaptureLeaseLocked(for: owner)
        guard inboxOwner == owner else {
            lock.unlock()
            return true
        }
        if generation != owner {
            switch result {
            case .samples(let samples):
                do {
                    _ = try inbox.offer(samples)
                } catch {
                    if pendingStopCaptureError[owner] == nil {
                        pendingStopCaptureError[owner] = "Offline speech processing overloaded"
                    }
                }
            case .failure(let message):
                if pendingStopCaptureError[owner] == nil {
                    pendingStopCaptureError[owner] = message
                }
            case .ignore:
                break
            }
            lock.unlock()
            return true
        }

        switch result {
        case .samples(let samples):
            do {
                let schedule = try inbox.offer(samples)
                let level = inbox.pollAudioLevel(now: now)
                lock.unlock()

                if let level = level {
                    emitQueue.async { [weak self] in
                        guard let self = self else { return }
                        self.lock.lock()
                        let active = self.generation == owner && self.eventOwner == owner
                        self.lock.unlock()
                        guard active else { return }
                        self.onEvent(.audioLevel(level))
                    }
                }
                if schedule {
                    worker.async { [weak self] in self?.drain(owner: owner) }
                }
            } catch {
                lock.unlock()
                // Bounded admission fails visibly; never silently discard words.
                failCapture(owner: owner, message: "Offline speech processing overloaded", teardown: onOverloadTeardown)
            }
        case .failure(let message):
            lock.unlock()
            failCapture(owner: owner, message: message, teardown: onErrorTeardown ?? onOverloadTeardown)
        case .ignore:
            lock.unlock()
        }
        return true
    }

    func offerSamples(
        _ samples: [Float],
        owner: UInt64,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime,
        onOverloadTeardown: @escaping () -> Void
    ) {
        _ = admitAndOffer(owner: owner, now: now, onOverloadTeardown: onOverloadTeardown) {
            .samples(samples)
        }
    }

    func setBackgrounded(_ backgrounded: Bool) {
        lock.lock()
        isAppBackgrounded = backgrounded
        lock.unlock()
    }

    func isBackgroundedNow() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return isAppBackgrounded
    }

    /// Immediately abort an orphaned capture (e.g. WKWebView WebContent termination)
    /// without running final tail inference or emitting stale events.
    /// Decoder/window teardown stays strictly serialized on `worker` so abort never
    /// races with in-flight `drain` or `beginStart` setup reads/writes.
    func abortCapture(
        stopAudio: () -> Void,
        onAbortCleanup: @escaping () -> Void = {}
    ) {
        lock.lock()
        let owner = eventOwner
        let wasStartPending = startPendingOwner == owner
        generation &+= 1
        eventOwner = 0
        inboxOwner = 0
        _ = inbox.take()
        var cancelledCallbacks: [(String?) -> Void] = []
        if owner != 0 {
            abortedOwner = owner
            stopInitiatedOwners.insert(owner)
            pendingStopCaptureError.removeValue(forKey: owner)
            cancelledCallbacks = pendingStopCallbacks.removeValue(forKey: owner) ?? []
            settledStopErrors.removeValue(forKey: owner)
            if drainInterruptedOwner == owner {
                drainInterruptedOwner = 0
            }
            if reportedErrorOwner == owner {
                reportedErrorOwner = 0
            }
            if stoppedEmittedOwner == owner {
                stoppedEmittedOwner = 0
            }
        }
        if wasStartPending || owner == 0 {
            startPendingOwner = 0
            startReadyCallback = nil
        }
        lock.broadcast()
        lock.unlock()

        // Tear down audio hardware outside the lock so removeTap/engine.stop cannot deadlock.
        stopAudio()
        if !cancelledCallbacks.isEmpty {
            emitQueue.async {
                for callback in cancelledCallbacks {
                    callback("WebContent process terminated")
                }
            }
        }

        // Release decoder/window state strictly on the serial worker for the aborted owner only.
        worker.async { [weak self] in
            guard let self = self else { return }
            if owner != 0 && self.decoderOwner == owner {
                self.activeDecoder = nil
                self.decoderOwner = 0
                self.window = SpeechWindow()
            } else if owner == 0 && self.decoderOwner == 0 {
                self.window = SpeechWindow()
            }
            onAbortCleanup()
        }
    }

    func endCapture(
        stopCompletion: ((String?) -> Void)? = nil,
        stopAudio: () -> Void,
        onAsyncErrorTeardown: (() -> Void)? = nil
    ) {
        _ = onAsyncErrorTeardown
        lock.lock()
        let owner = eventOwner
        generation &+= 1
        if owner == 0 {
            var readyCallback: (() -> Void)?
            if startPendingOwner == 0 {
                readyCallback = startReadyCallback
                startReadyCallback = nil
            }
            lock.unlock()
            readyCallback?()
            stopAudio()
            if let stopCompletion = stopCompletion {
                emitQueue.async { stopCompletion(nil) }
            }
            return
        }

        let isFirstStopForOwner = !stopInitiatedOwners.contains(owner)
        if isFirstStopForOwner {
            stopInitiatedOwners.insert(owner)
            while inboxOwner == owner && (inFlightCapturesByOwner[owner] ?? 0) > 0 {
                lock.wait()
            }
        }
        let takeTail = isFirstStopForOwner && inboxOwner == owner
        let tail = takeTail ? inbox.take() : nil
        let captureFailure = takeTail ? pendingStopCaptureError.removeValue(forKey: owner) : nil
        if takeTail {
            inboxOwner = 0
        }

        var readyCallback: (() -> Void)?
        if startPendingOwner == owner {
            startPendingOwner = 0
            readyCallback = startReadyCallback
            startReadyCallback = nil
        }

        if !isFirstStopForOwner, let existingOutcome = settledStopErrors[owner] {
            let callbacks = stopCompletion.map { [$0] } ?? []
            let stoppedPending = eventOwner == owner && stoppedEmittedOwner != owner
            lock.unlock()
            readyCallback?()
            stopAudio()
            if stoppedPending || !callbacks.isEmpty {
                deliverStopOutcome(owner: owner, outcomeError: existingOutcome, callbacks: callbacks)
            }
            return
        }

        if let stopCompletion = stopCompletion {
            pendingStopCallbacks[owner, default: []].append(stopCompletion)
        }
        lock.unlock()

        // Stop during warmup must also settle the pending start promise.
        readyCallback?()
        // Release lock before AVAudioEngine teardown so removeTap/engine.stop cannot deadlock.
        stopAudio()
        guard isFirstStopForOwner else { return }

        worker.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            let alreadyReportedError = self.reportedErrorOwner == owner
            let wasDrainInterrupted = self.drainInterruptedOwner == owner
            self.lock.unlock()

            let tailHasSpeech = tail.map { !$0.samples.isEmpty && ($0.speech || !self.window.samples.isEmpty) } ?? false
            let hadUnflushedSpeech = (self.window.newSamples > 0) || tailHasSpeech || wasDrainInterrupted

            var outcomeError: String?
            var errorToEmit: String?
            var finalToEmit: String?

            if let captureFailure = captureFailure {
                if self.isEventOwner(owner) {
                    outcomeError = captureFailure
                    if !alreadyReportedError { errorToEmit = captureFailure }
                }
            } else if self.isEventOwner(owner) {
                if self.decoderOwner == owner, let decoder = self.activeDecoder, self.canRunMetal(owner) {
                    do {
                        if let tail = tail {
                            try self.window.append(
                                tail.samples,
                                speech: tail.speech,
                                trailingSilence: tail.trailingSilence,
                                activeSamples: tail.activeSamples,
                                noiseFloorRMS: tail.noiseFloorRMS,
                                final: true,
                                shouldContinue: { [weak self] in self?.canRunMetal(owner) ?? false },
                                rollbackPrefix: decoder.rollbackPrefix,
                                decode: { [weak self] samples, prefixTokens in
                                    decoder.decode(samples, prefixTokens) { self?.canRunMetal(owner) ?? false }
                                }
                            ) { _ in }
                        }
                        guard self.canRunMetal(owner) else { throw SpeechWindow.Failure.cancelled }
                        let text = try self.window.finish(
                            shouldContinue: { [weak self] in self?.canRunMetal(owner) ?? false },
                            rollbackPrefix: decoder.rollbackPrefix
                        ) { samples, prefixTokens in
                            decoder.decode(samples, prefixTokens) { [weak self] in self?.canRunMetal(owner) ?? false }
                        }
                        finalToEmit = text
                    } catch SpeechWindow.Failure.cancelled {
                        if self.isEventOwner(owner) {
                            let msg = "Offline speech interrupted before final flush"
                            outcomeError = msg
                            if !alreadyReportedError { errorToEmit = msg }
                        }
                    } catch {
                        // Preserve the last successful hypothesis on a visible non-cancel error;
                        // never silently replace the full transcript with an empty tail.
                        finalToEmit = self.window.text
                        if !alreadyReportedError { errorToEmit = "Offline speech final decoding failed" }
                    }
                } else if alreadyReportedError {
                    outcomeError = "Offline speech interrupted"
                } else if hadUnflushedSpeech {
                    // Never mark partial/un-decoded tail as a complete final or silently ACK.
                    let msg = "Offline speech interrupted before final flush"
                    outcomeError = msg
                    errorToEmit = msg
                } else if self.decoderOwner == owner, self.activeDecoder != nil {
                    finalToEmit = self.window.text
                }
            }

            if self.decoderOwner == owner || self.decoderOwner == 0 {
                self.window = SpeechWindow()
                self.activeDecoder = nil
                self.decoderOwner = 0
            }

            self.lock.lock()
            if errorToEmit != nil { self.reportedErrorOwner = owner }
            self.settledStopErrors[owner] = outcomeError
            let callbacks = self.pendingStopCallbacks.removeValue(forKey: owner) ?? []
            self.lock.unlock()

            self.deliverStopOutcome(
                owner: owner,
                finalText: finalToEmit,
                errorMessage: errorToEmit,
                outcomeError: outcomeError,
                callbacks: callbacks
            )
        }
    }

    private func drain(owner: UInt64) {
        while true {
            lock.lock()
            // Stop owns the entire remaining tail. Its single final barrier
            // follows this in-flight decode on worker, without intermediate steps.
            guard generation == owner, let batch = inbox.take() else {
                lock.unlock(); return
            }
            lock.unlock()
            guard decoderOwner == owner, let decoder = activeDecoder else {
                lock.lock()
                if eventOwner == owner && isAppBackgrounded && (!batch.samples.isEmpty && (batch.speech || !window.samples.isEmpty)) {
                    drainInterruptedOwner = owner
                }
                lock.unlock()
                return
            }
            let batchHasSpeech = !batch.samples.isEmpty && (batch.speech || !window.samples.isEmpty)
            do {
                try window.append(
                    batch.samples,
                    speech: batch.speech,
                    trailingSilence: batch.trailingSilence,
                    activeSamples: batch.activeSamples,
                    noiseFloorRMS: batch.noiseFloorRMS,
                    shouldEmitNonFinal: { [weak self] in self?.isCurrent(owner) ?? false },
                    shouldContinue: { [weak self] in self?.canRunMetal(owner) ?? false },
                    rollbackPrefix: decoder.rollbackPrefix,
                    decode: { [weak self] samples, prefixTokens in
                        decoder.decode(samples, prefixTokens) { self?.canRunMetal(owner) ?? false }
                    },
                    onSegmentCommit: {
                        decoder.onSegmentCommit()
                    }
                ) { [weak self] text in
                    guard let self = self else { return }
                    self.emitQueue.async {
                        if self.isEventOwner(owner) {
                            self.onEvent(.partial(text))
                        }
                    }
                }
            } catch SpeechWindow.Failure.cancelled {
                lock.lock()
                if eventOwner == owner && isAppBackgrounded && (batchHasSpeech || window.newSamples > 0) {
                    drainInterruptedOwner = owner
                }
                lock.unlock()
                return
            } catch {
                lock.lock()
                let shouldReport = generation == owner && eventOwner == owner && reportedErrorOwner != owner
                if shouldReport { reportedErrorOwner = owner }
                lock.unlock()
                if shouldReport {
                    emitQueue.async {
                        if self.isCurrent(owner) {
                            self.onEvent(.error("Offline speech decoding failed"))
                            self.endCapture(stopAudio: {})
                        }
                    }
                }
                return
            }
        }
    }
}

/// The same Capacitor event contract as the existing voice input. No cloud service.
@objc(StreamingSpeechPlugin)
public class StreamingSpeechPlugin: CAPPlugin, CAPBridgedPlugin, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    /// Posted by the host app delegate when WKWebView's WebContent process terminates
    /// so any in-flight native capture/Metal work is torn down before the page reloads.
    public static let webContentProcessDidTerminateNotification = Notification.Name("imcodes.webContentProcessDidTerminate")

    public let identifier = "StreamingSpeechPlugin"
    public let jsName = "StreamingSpeech"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getOfflineModelStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "downloadOfflineModel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelOfflineModelDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteOfflineModel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prewarm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "performHaptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startWithoutPrompt", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "transcribePcm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "transcribeSystemPcm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startRawPcmCapture", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startRawPcmCaptureWithoutPrompt", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopRawPcmCapture", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "releaseAudioSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "speak", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playAudio", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopSpeaking", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isSpeaking", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getTtsVoiceQuality", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openTtsSettings", returnType: CAPPluginReturnPromise)
    ]
    private static let speechLogger = Logger(subsystem: "com.im.codes.speech", category: "speech")

    private func logSpeechEvent(_ message: String) {
        Self.speechLogger.notice("\(message, privacy: .public)")
    }

    private func describeAudioRoute(_ session: AVAudioSession) -> String {
        let inputs = session.currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")
        let outputs = session.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: ",")
        return "in=[\(inputs)] out=[\(outputs)]"
    }

    private lazy var coordinator = SpeechCoordinator { [weak self] event in
        guard let self = self else { return }
        switch event {
        case .started:
            self.logSpeechEvent("coordinator_event status=started")
            self.notifyListeners("listeningState", data: ["status": "started"])
        case .stopped:
            self.logSpeechEvent("coordinator_event status=stopped")
            self.notifyListeners("listeningState", data: ["status": "stopped"])
        case .audioLevel(let level):
            self.notifyListeners("audioLevel", data: ["level": level])
        case .partial(let text):
            self.notifyListeners("partialResults", data: ["matches": [text], "isFinal": false])
        case .final(let text):
            self.notifyListeners("partialResults", data: ["matches": [text], "isFinal": true])
        case .error(let message):
            self.logSpeechEvent("coordinator_event status=error category=\(SpeechLogErrorCategory.classify(message).rawValue)")
            self.notifyListeners("recognitionError", data: ["message": message])
        }
    }
    private static let audioQueueKey = DispatchSpecificKey<Bool>()
    private let audioQueue: DispatchQueue = {
        let queue = DispatchQueue(label: "com.imcodes.streaming-speech.audio", qos: .userInteractive)
        queue.setSpecific(key: StreamingSpeechPlugin.audioQueueKey, value: true)
        return queue
    }()
    var isOnAudioQueueForTesting: Bool {
        DispatchQueue.getSpecific(key: Self.audioQueueKey) == true
    }
    // Audio capture graph & AVAudioSession state are owned strictly by audioQueue.
    private var engine: AVAudioEngine?
    private var tapInstalled = false
    private var engineMarkedStale = false
    private var cachedInputFormat: AVAudioFormat?
    private var cachedInputPortUid: String?
    private var cachedMonoFormat: AVAudioFormat?
    private var cachedConverter: AVAudioConverter?
    private var audioSessionCategoryConfigured: Bool {
        get { audioSessionCoordinator.audioSessionCategoryConfigured }
        set { audioSessionCoordinator.audioSessionCategoryConfigured = newValue }
    }
    private var audioSessionActive: Bool {
        get { audioSessionCoordinator.audioSessionActive }
        set { audioSessionCoordinator.setAudioSessionActiveForActivation(newValue) }
    }
    private static let warmHoldIdleTimeout: TimeInterval = 12.0
    private var _audioSessionCoordinator: AudioSessionDeactivationCoordinator?
    private lazy var internalCycleSettleCoordinator = InternalCycleSettleCoordinator(queue: audioQueue)
    private var audioSessionCoordinator: AudioSessionDeactivationCoordinator {
        if let existing = _audioSessionCoordinator {
            return existing
        }
        let created = AudioSessionDeactivationCoordinator(
            queue: audioQueue,
            warmHoldTimeout: Self.warmHoldIdleTimeout,
            isBusyErrorCode: AVAudioSession.ErrorCode.isBusy.rawValue,
            deactivateSystemSession: {
                try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            },
            deactivateInternalCycleSession: {
                // Internal rebuild/recovery cycle must NOT notify other apps before immediately reactivating.
                try AVAudioSession.sharedInstance().setActive(false, options: [])
            },
            onInvalidateEngine: { [weak self] in
                self?.invalidateEngineOnAudioQueue()
            },
            hasInstalledTap: { [weak self] in
                self?.tapInstalled ?? false
            },
            logMessage: { message in
                CAPLog.print(message)
            }
        )
        _audioSessionCoordinator = created
        return created
    }
    private let audioConfigRecoveryTracker = AudioConfigurationRecoveryTracker()
    private var ttsSessionReleaseWorkItem: DispatchWorkItem? // audioQueue only
    private var ttsSessionReleaseGeneration: UInt64 = 0 // audioQueue only
    private var activeAsrTapOwner: UInt64? // audioQueue only
    private var activeRawPcmTapOwner: UInt64? // audioQueue only
    private let asrZeroWatchdog = ZeroPcmTapWatchdog()
    private var _rawPcmStartupCoordinator: RawPcmStartupCoordinator?
    private var rawPcmStartupCoordinator: RawPcmStartupCoordinator {
        if let existing = _rawPcmStartupCoordinator {
            return existing
        }
        let created = RawPcmStartupCoordinator(queue: audioQueue)
        _rawPcmStartupCoordinator = created
        return created
    }
    private enum CaptureTapKind {
        case asr
        case rawPcm
    }
    private let audioOwnerEpochLock = NSLock()
    private var audioOwnerEpoch: UInt64 = 0
    private var pendingTtsHandoffEpoch: UInt64 = 0
    private var asrCaptureTokensByEpoch: [UInt64: String] = [:]
    private var sessionHardwareOwnerOnAudioQueue: AudioSessionOwnerKind = .none // audioQueue only
    private var sessionHardwareOwnerEpochOnAudioQueue: UInt64 = 0 // audioQueue only
    private var pendingCycleDeactivationReleasedHardwareOnAudioQueue = false // audioQueue only
    private var activeAsrMetricsEpochOnAudioQueue: UInt64 = 0 // audioQueue only
    private var activeRawPcmMetricsEpochOnAudioQueue: UInt64 = 0 // audioQueue only
    private var ttsOwnsAudioSessionOnAudioQueue: Bool {
        sessionHardwareOwnerOnAudioQueue == .tts
    }
    private let captureStartupMetrics = VoiceCaptureStartupMetrics()
    private let rawPcmStream = RawPcmCaptureStream()
    private var isRawPcmCaptureActive: Bool {
        rawPcmStream.activeOwner != 0
    }

    @discardableResult
    private func advanceAudioOwnerEpoch() -> UInt64 {
        audioOwnerEpochLock.lock()
        defer { audioOwnerEpochLock.unlock() }
        audioOwnerEpoch &+= 1
        return audioOwnerEpoch
    }

    private func currentAudioOwnerEpochSnapshot() -> UInt64 {
        audioOwnerEpochLock.lock()
        defer { audioOwnerEpochLock.unlock() }
        return audioOwnerEpoch
    }

    private func markPendingTtsHandoff(epoch: UInt64) {
        audioOwnerEpochLock.lock()
        pendingTtsHandoffEpoch = epoch
        audioOwnerEpochLock.unlock()
    }

    private func pendingTtsHandoffEpochSnapshot() -> UInt64 {
        audioOwnerEpochLock.lock()
        defer { audioOwnerEpochLock.unlock() }
        return pendingTtsHandoffEpoch
    }

    private func clearPendingTtsHandoff(ifEpochAtMost maxEpoch: UInt64? = nil) {
        audioOwnerEpochLock.lock()
        if let maxEpoch {
            if pendingTtsHandoffEpoch <= maxEpoch {
                pendingTtsHandoffEpoch = 0
            }
        } else {
            pendingTtsHandoffEpoch = 0
        }
        audioOwnerEpochLock.unlock()
    }

    private func storeAsrCaptureToken(_ captureToken: String?, for epoch: UInt64) {
        guard epoch != 0 else { return }
        audioOwnerEpochLock.lock()
        defer { audioOwnerEpochLock.unlock() }
        if let captureToken, !captureToken.isEmpty {
            asrCaptureTokensByEpoch[epoch] = captureToken
            if asrCaptureTokensByEpoch.count > 16 {
                let staleEpochs = asrCaptureTokensByEpoch.keys.sorted().dropLast(8)
                for oldEpoch in staleEpochs {
                    asrCaptureTokensByEpoch.removeValue(forKey: oldEpoch)
                }
            }
        } else {
            asrCaptureTokensByEpoch.removeValue(forKey: epoch)
        }
    }

    private func asrCaptureToken(for epoch: UInt64) -> String? {
        guard epoch != 0 else { return nil }
        audioOwnerEpochLock.lock()
        defer { audioOwnerEpochLock.unlock() }
        return asrCaptureTokensByEpoch[epoch]
    }

    private func takeAsrCaptureToken(for epoch: UInt64) -> String? {
        guard epoch != 0 else { return nil }
        audioOwnerEpochLock.lock()
        defer { audioOwnerEpochLock.unlock() }
        return asrCaptureTokensByEpoch.removeValue(forKey: epoch)
    }

    private func finalizeConfirmedCaptureReleaseOnAudioQueue(epoch: UInt64, wasSessionActive: Bool, wasTts: Bool) {
        pendingCycleDeactivationReleasedHardwareOnAudioQueue = false
        let captureToken = epoch != 0 ? takeAsrCaptureToken(for: epoch) : nil
        guard epoch != 0 else { return }
        if wasSessionActive && !wasTts {
            captureStartupMetrics.markCaptureReleased(epoch: epoch)
            if let captureToken {
                DispatchQueue.main.async { [weak self] in
                    self?.notifyListeners("listeningState", data: [
                        "status": "audioReleased",
                        "captureToken": captureToken,
                        "epoch": Int(epoch),
                    ])
                }
            }
        } else {
            captureStartupMetrics.cancelAttempt(epoch: epoch)
        }
    }
    // Call & lifecycle tracking on main thread.
    private var activeMainOwner: UInt64 = 0
    private var startingCall: CAPPluginCall? // main-thread only
    private let rawPcmStartController = RawPcmStartController<CAPPluginCall>()
    private var warmupWatchdog: DispatchWorkItem? // main-thread only
    // System & server TTS playback generation tracking (main-thread only).
    private var speechSynthesizer: AVSpeechSynthesizer?
    private var audioPlayer: AVAudioPlayer?
    private var audioPlayerUtteranceId: UInt64?
    private var audioPlayerExternalPlaybackId: String?
    private var audioPlayerExternalUtteranceId: String?
    private var ttsUtteranceId: UInt64 = 0
    private var ttsExternalPlaybackId: String?
    private var ttsExternalUtteranceId: String?
    private var ttsUtterancePlaybackMap: [ObjectIdentifier: String] = [:]
    private var ttsUtteranceExternalMap: [ObjectIdentifier: String] = [:]
    private var ttsUtteranceMap: [ObjectIdentifier: UInt64] = [:]
    private var ttsGraceTracker = TtsInterSegmentGraceTracker()
    private var ttsInterruptionGuard = TtsPlaybackInterruptionGuard()
    private var ttsSpeaking = false
    private var ttsPreparingPlayback = false
    private var isTtsPlaybackActiveOnMain: Bool {
        ttsSpeaking
            || ttsPreparingPlayback
            || (speechSynthesizer?.isSpeaking ?? false)
            || (audioPlayer?.isPlaying ?? false)
    }
    // Resident recognizer model kept across sessions on worker; Metal state is guarded for foreground use.
    private var recognizer: SpeechRecognizer?
    private let metalCacheClearGate: MetalCacheClearGate = .shared
    private let rawPcmAttemptLock = NSLock()
    private var latestRawPcmAttemptId: UInt64 = 0

    /// Thread-safe ownership check covering both pending and active remote raw-PCM sessions.
    private var isRawPcmActiveOrPending: Bool {
        rawPcmStartController.hasPendingStart || rawPcmStream.activeOwner != 0
    }

    private func nextRawPcmAttemptId() -> UInt64 {
        rawPcmAttemptLock.lock()
        defer { rawPcmAttemptLock.unlock() }
        latestRawPcmAttemptId &+= 1
        return latestRawPcmAttemptId
    }

    private func isCurrentRawPcmAttempt(_ attemptId: UInt64) -> Bool {
        rawPcmAttemptLock.lock()
        defer { rawPcmAttemptLock.unlock() }
        return latestRawPcmAttemptId == attemptId
    }

    public override func load() {
        coordinator.setBackgrounded(UIApplication.shared.applicationState == .background)
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted(_:)), name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(didEnterBackground(_:)), name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(didBecomeActive(_:)), name: UIApplication.didBecomeActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(audioRouteChanged(_:)), name: AVAudioSession.routeChangeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(engineConfigurationChanged(_:)), name: .AVAudioEngineConfigurationChange, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(didReceiveMemoryWarning(_:)), name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleWebContentProcessDidTerminate(_:)), name: Self.webContentProcessDidTerminateNotification, object: nil)
        SharedSpeechRecognizerStore.shared.addStatusObserver { [weak self] payload in
            DispatchQueue.main.async {
                self?.notifyListeners("offlineModelStatus", data: payload)
            }
        }
        SharedSpeechRecognizerStore.shared.verifyLocalModelsIfPresent()
    }

    private func warmUpRecognizerOnWorkerIfIdle() {
        coordinator.worker.async { [weak self] in
            guard let self = self else { return }
            let canWarmup: () -> Bool = { [weak self] in
                guard let self = self else { return false }
                return !self.coordinator.isBackgroundedNow()
                    && !self.coordinator.hasActiveCapture
                    && !self.isRawPcmActiveOrPending
            }
            var loadedRecognizer: SpeechRecognizer?
            let ran = SpeechCoordinator.LocalRecognizerOwnershipPolicy.runPrewarmIfEligible(
                canWarmup: canWarmup,
                loadRecognizer: { loadedRecognizer = self.ensureRecognizer() }
            )
            guard ran, let recognizer = loadedRecognizer else { return }
            recognizer.warmupMetalIfNeeded(
                metalCacheClearGate: self.metalCacheClearGate,
                canSynchronizeMetal: { [weak self] in
                    guard let self = self else { return false }
                    return !self.coordinator.isBackgroundedNow()
                },
                shouldContinue: canWarmup
            )
        }
    }
    @objc private func didReceiveMemoryWarning(_ notification: Notification) {
        if MetalCacheClearGate.isAppBackgroundedOnMain() {
            coordinator.setBackgrounded(true)
        }
        coordinator.worker.async { [weak self] in
            let watchStreamActive = WatchAsrBridge.shared.hasActiveExternalStream
            guard let self = self else {
                SharedSpeechRecognizerStore.shared.handleMemoryWarning(
                    hasActiveCapture: false,
                    hasActiveExternalStream: watchStreamActive,
                    clearPluginRecognizer: {},
                    canRunMetal: { false }
                )
                return
            }
            let captureActive = self.coordinator.hasActiveCapture
            SharedSpeechRecognizerStore.shared.handleMemoryWarning(
                hasActiveCapture: captureActive,
                hasActiveExternalStream: watchStreamActive,
                clearPluginRecognizer: {
                    let activeRecognizer = self.recognizer
                    self.recognizer = nil
                    activeRecognizer?.model.clearInferenceCaches()
                },
                canRunMetal: { [weak self] in
                    guard let self = self else { return false }
                    if self.coordinator.isBackgroundedNow() {
                        return false
                    }
                    if !captureActive && !watchStreamActive {
                        return !self.coordinator.hasActiveCapture && !WatchAsrBridge.shared.hasActiveExternalStream
                    }
                    return true
                }
            )
            if captureActive || watchStreamActive {
                self.recognizer?.model.clearInferenceCaches()
            }
        }
    }

    @objc private func handleWebContentProcessDidTerminate(_ notification: Notification) {
        if Thread.isMainThread {
            tearDownOrphanedCaptureOnWebContentTerminated()
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.tearDownOrphanedCaptureOnWebContentTerminated()
            }
        }
    }

    /// Tear down any orphaned ASR or raw-PCM capture left running across a WKWebView reload
    /// using the dedicated abort path (no final tail inference or stale event emission),
    /// then schedule foreground-safe Metal cache cleanup.
    private func tearDownOrphanedCaptureOnWebContentTerminated() {
        dispatchPrecondition(condition: .onQueue(.main))
        let hasAsr = activeMainOwner != 0 || startingCall != nil || coordinator.hasActiveCapture
        let hasRaw = isRawPcmCaptureActive || rawPcmStartController.hasPendingStart
        let capturedAsrOwner = activeMainOwner
        let capturedMetricsEpoch = currentAudioOwnerEpochSnapshot()
        logSpeechEvent("web_content_terminated_teardown asr=\(hasAsr) raw=\(hasRaw) owner=\(capturedAsrOwner) epoch=\(capturedMetricsEpoch)")
        if hasAsr {
            settleStartingCall(errorMessage: "WebContent process terminated")
            activeMainOwner = 0
        }
        // Cancel raw pending/active state first so the single termination hardware check below
        // can also reclaim any orphaned ASR tap caught mid-handoff (activeMainOwner already 0).
        if hasRaw {
            stopRawPcmCaptureOnMain(nil, deactivateSession: true, flush: false, forceTeardown: true, allowWarmHold: false)
        }
        SharedSpeechRecognizerStore.shared.setPhoneCaptureActive(false)
        coordinator.abortCapture(
            stopAudio: {
                audioQueue.async { [weak self] in
                    guard let self = self else { return }
                    guard AudioCaptureTeardownPolicy.shouldStopCaptureAudioOnWebContentTermination(
                        sessionOwner: self.sessionHardwareOwnerOnAudioQueue,
                        activeAsrTapOwner: self.activeAsrTapOwner,
                        activeRawPcmTapOwner: self.activeRawPcmTapOwner,
                        isRawPcmCaptureActive: self.isRawPcmCaptureActive,
                        hasPendingRawPcmStart: self.rawPcmStartController.hasPendingStart,
                        capturedMetricsEpoch: capturedMetricsEpoch,
                        sessionHardwareEpoch: self.sessionHardwareOwnerEpochOnAudioQueue
                    ) else {
                        return
                    }
                    self.clearPendingTtsHandoff(ifEpochAtMost: capturedMetricsEpoch)
                    self.stopCaptureAudioOnAudioQueue(
                        deactivateSession: true,
                        forceTeardown: true,
                        allowWarmHold: false,
                        metricsEpoch: capturedMetricsEpoch
                    )
                }
            },
            onAbortCleanup: { [weak self] in
                self?.recognizer?.model.clearInferenceCaches()
                let gate = self?.metalCacheClearGate ?? MetalCacheClearGate.shared
                gate.clearOrDefer { [weak self] in
                    guard let self = self else { return false }
                    return !self.coordinator.isBackgroundedNow()
                }
            }
        )
    }
    deinit {
        NotificationCenter.default.removeObserver(self)
        warmupWatchdog?.cancel()
        warmupWatchdog = nil
        if let pendingRawStart = rawPcmStartController.invalidateAndTakePending() {
            pendingRawStart.reject("Raw PCM capture plugin deallocated")
        }
        rawPcmStream.beginStopAdmission(flush: false)
        internalCycleSettleCoordinator.cancelAllOnDeinit()
        _audioSessionCoordinator?.cancelAllOnDeinit()
        _rawPcmStartupCoordinator?.clear()
        _rawPcmStartupCoordinator = nil
        ttsSessionReleaseWorkItem?.cancel()
        ttsSessionReleaseWorkItem = nil
        speechSynthesizer?.delegate = nil
        speechSynthesizer?.stopSpeaking(at: .immediate)
        speechSynthesizer = nil
        audioPlayer?.delegate = nil
        audioPlayer?.stop()
        audioPlayer = nil
        audioPlayerUtteranceId = nil
        audioPlayerExternalPlaybackId = nil
        audioPlayerExternalUtteranceId = nil
        ttsExternalPlaybackId = nil
        ttsExternalUtteranceId = nil
        ttsUtteranceMap.removeAll()
        ttsUtterancePlaybackMap.removeAll()
        ttsUtteranceExternalMap.removeAll()
        ttsGraceTracker.clear()
        ttsInterruptionGuard.clear()
        let retainedRecognizer = recognizer
        if retainedRecognizer != nil {
            coordinator.worker.async {
                _ = retainedRecognizer
            }
        }
    }
    private func cancelWarmupWatchdog() {
        warmupWatchdog?.cancel()
        warmupWatchdog = nil
    }
    private func settleStartingCall(errorMessage: String? = nil) {
        cancelWarmupWatchdog()
        guard let call = startingCall else { return }
        startingCall = nil
        if let errorMessage = errorMessage {
            call.reject(errorMessage)
        } else {
            call.resolve()
        }
    }
    private func ensureRecognizer() -> SpeechRecognizer? {
        if let existing = recognizer { return existing }
        guard let shared = SharedSpeechRecognizerStore.shared.ensureRecognizer() else { return nil }
        recognizer = shared
        return shared
    }
    private func isMetalDeviceAvailable() -> Bool {
        SpeechRecognizer.isMetalSupported
    }
    var modelRoot: URL? { SharedSpeechRecognizerStore.shared.modelRoot }
    private var modelAvailable: Bool {
        guard isMetalDeviceAvailable() else { return false }
        return SharedSpeechRecognizerStore.shared.hasRequiredModelFiles
    }
    @objc public func available(_ call: CAPPluginCall) {
        let downloadStatus = SharedSpeechRecognizerStore.shared.downloadStatus
        call.resolve([
            "available": modelAvailable,
            "downloading": downloadStatus.isDownloading,
            "progress": downloadStatus.progress,
        ])
    }
    @objc public func getOfflineModelStatus(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            let status = SharedSpeechRecognizerStore.shared.offlineModelStatusDictionary()
            call.resolve(status)
        }
    }
    @objc public func downloadOfflineModel(_ call: CAPPluginCall) {
        let allowCellular = call.getBool("allowCellular") ?? false
        DispatchQueue.global(qos: .userInitiated).async {
            SharedSpeechRecognizerStore.shared.startManualDownload(allowCellular: allowCellular) { result in
                call.resolve(result)
            }
        }
    }
    @objc public func cancelOfflineModelDownload(_ call: CAPPluginCall) {
        let result = SharedSpeechRecognizerStore.shared.cancelManualDownload()
        call.resolve(result)
    }
    @objc public func deleteOfflineModel(_ call: CAPPluginCall) {
        coordinator.worker.async { [weak self] in
            self?.recognizer = nil
            SharedSpeechRecognizerStore.shared.deleteDownloadedModels(canRunMetal: { [weak self] in
                guard let self = self else { return false }
                return !self.coordinator.isBackgroundedNow() && !self.coordinator.hasActiveCapture
            }) { result in
                call.resolve(result)
            }
        }
    }
    func requestRecordPermission(
        requester: @escaping (@escaping (Bool) -> Void) -> Void = { completion in
            AVAudioSession.sharedInstance().requestRecordPermission(completion)
        },
        completion: @escaping (Bool) -> Void
    ) {
        audioQueue.async {
            dispatchPrecondition(condition: .onQueue(self.audioQueue))
            requester { allowed in
                DispatchQueue.main.async {
                    completion(allowed)
                }
            }
        }
    }

    static func mapRecordPermissionStatus(_ permission: AVAudioSession.RecordPermission) -> String {
        switch permission {
        case .granted:
            return "granted"
        case .denied:
            return "denied"
        case .undetermined:
            return "prompt"
        @unknown default:
            return "prompt"
        }
    }

    @objc public override func checkPermissions(_ call: CAPPluginCall) {
        call.resolve(["speechRecognition": Self.mapRecordPermissionStatus(AVAudioSession.sharedInstance().recordPermission)])
    }

    @objc public override func requestPermissions(_ call: CAPPluginCall) {
        let permission = AVAudioSession.sharedInstance().recordPermission
        let promptStart = permission == .undetermined ? ProcessInfo.processInfo.systemUptime : 0
        let didPrompt = (permission == .undetermined)
        requestRecordPermission { allowed in
            var result: [String: Any] = [
                "speechRecognition": allowed ? "granted" : "denied",
                "prompted": didPrompt,
            ]
            if didPrompt {
                result["permissionPromptMs"] = max(0, (ProcessInfo.processInfo.systemUptime - promptStart) * 1000.0)
            }
            call.resolve(result)
        }
    }
    @objc public func prewarm(_ call: CAPPluginCall) {
        let audioOnly = call.getBool("audioOnly") ?? false
        DispatchQueue.main.async {
            let backgrounded = UIApplication.shared.applicationState == .background
            self.coordinator.setBackgrounded(backgrounded)
            if SpeechCoordinator.LocalRecognizerOwnershipPolicy.shouldPrewarmLocalRecognizer(
                audioOnly: audioOnly,
                isBackgrounded: backgrounded,
                modelAvailable: self.modelAvailable,
                hasActiveLocalCapture: self.coordinator.hasActiveCapture,
                isRawPcmActiveOrPending: self.isRawPcmActiveOrPending
            ) {
                self.warmUpRecognizerOnWorkerIfIdle()
            }
            self.audioQueue.async { [weak self] in
                self?.prewarmAudioOnAudioQueue()
                call.resolve()
            }
        }
    }

    /// Release any idle resident local Qwen3-ASR MLX model when remote voice raw PCM capture
    /// begins (or immediately after a superseded local ASR capture finishes stopping) so the
    /// app holds 0 MB local GPU model residency while recording remotely.
    private func releaseIdleLocalRecognizerForRemoteVoice(forAttemptId attemptId: UInt64) {
        coordinator.worker.async { [weak self] in
            guard let self = self else { return }
            guard self.isCurrentRawPcmAttempt(attemptId),
                  self.isRawPcmActiveOrPending else {
                return
            }
            let captureActive = self.coordinator.hasActiveCapture
            let watchStreamActive = WatchAsrBridge.shared.hasActiveExternalStream
            SharedSpeechRecognizerStore.shared.releaseIdleRecognizerIfPossible(
                hasActiveCapture: captureActive,
                hasActiveExternalStream: watchStreamActive,
                clearPluginRecognizer: {
                    let activeRecognizer = self.recognizer
                    self.recognizer = nil
                    activeRecognizer?.model.clearInferenceCaches()
                },
                canRunMetal: { [weak self] in
                    guard let self = self else { return false }
                    return !self.coordinator.isBackgroundedNow()
                        && !self.coordinator.hasActiveCapture
                        && !WatchAsrBridge.shared.hasActiveExternalStream
                }
            )
        }
    }

    private func preferBuiltInMicIfAvailable(session: AVAudioSession) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) else {
            return
        }
        if session.preferredInput?.uid != builtInMic.uid {
            try? session.setPreferredInput(builtInMic)
        }
    }

    private func configureAudioSessionCategoryIfNeeded(session: AVAudioSession) throws {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        let desiredOptions: AVAudioSession.CategoryOptions = [.mixWithOthers, .defaultToSpeaker, .allowBluetoothA2DP]
        let categoryMatches = audioSessionCategoryConfigured
            && audioSessionActive
            && session.category == .playAndRecord
            && (session.mode == .spokenAudio || session.mode == .default)
            && session.categoryOptions == desiredOptions
            && !session.categoryOptions.contains(.allowBluetooth)
        if !categoryMatches {
            do {
                try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.mixWithOthers, .defaultToSpeaker, .allowBluetoothA2DP])
            } catch {
                try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
            }
            audioSessionCategoryConfigured = true
        }
    }

    private func cancelWarmHoldDeactivationOnAudioQueue() {
        audioSessionCoordinator.cancelWarmHoldTimer()
    }

    private func scheduleWarmHoldDeactivationOnAudioQueue() {
        audioSessionCoordinator.scheduleWarmHold()
    }

    private func onAudioDeactivationSettledOnAudioQueue(_ block: @escaping () -> Void) {
        audioSessionCoordinator.onDeactivationSettled(block)
    }

    private func markAudioSessionActivatedOnAudioQueue() {
        audioSessionCoordinator.markActivated()
    }

    private func deactivateAudioSessionOnAudioQueue(preserveCaptureAttemptMetrics: Bool = false) {
        let wasTts = sessionHardwareOwnerOnAudioQueue == .tts
        let ownerEpoch = sessionHardwareOwnerEpochOnAudioQueue
        let wasSessionActive =
            audioSessionCoordinator.audioSessionActive
            || audioSessionCoordinator.deactivationNeedsConfirm
            || pendingCycleDeactivationReleasedHardwareOnAudioQueue
        let outcome = preserveCaptureAttemptMetrics
            ? audioSessionCoordinator.deactivateInternalCycleAudioSession()
            : audioSessionCoordinator.deactivateAudioSession()
        if AudioCaptureTeardownPolicy.shouldFinalizeCaptureReleaseOnDeactivation(
            preserveCaptureAttemptMetrics: preserveCaptureAttemptMetrics,
            deactivationOutcome: outcome
        ) {
            sessionHardwareOwnerOnAudioQueue = .none
            sessionHardwareOwnerEpochOnAudioQueue = 0
            finalizeConfirmedCaptureReleaseOnAudioQueue(
                epoch: ownerEpoch,
                wasSessionActive: wasSessionActive,
                wasTts: wasTts
            )
        } else if preserveCaptureAttemptMetrics && outcome != .uncertainNeedsConfirm && wasSessionActive {
            pendingCycleDeactivationReleasedHardwareOnAudioQueue = true
        }
    }

    private func invalidateEngineOnAudioQueue(preserveSessionCategoryConfigured: Bool = false) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        _rawPcmStartupCoordinator?.cancelTimerOnly()
        if tapInstalled {
            engine?.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        engine?.stop()
        engine?.reset()
        engine = nil
        engineMarkedStale = false
        cachedInputFormat = nil
        cachedInputPortUid = nil
        cachedMonoFormat = nil
        cachedConverter = nil
        if !preserveSessionCategoryConfigured {
            audioSessionCategoryConfigured = false
        }
    }

    private func resetStaleEngineAndConfigureSessionOnAudioQueue(
        session: AVAudioSession,
        cycleSessionFirst: Bool = false,
        preserveActiveTapOwnership: Bool = false
    ) throws {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        internalCycleSettleCoordinator.cancel()
        cancelWarmHoldDeactivationOnAudioQueue()
        cancelTtsSessionReleaseOnAudioQueue()
        let sessionWasActive = audioSessionActive
        if !preserveActiveTapOwnership {
            // Unconditionally force-stop any prior tap/stream and discard any previous AVAudioEngine
            // on every capture start so a fresh AVAudioEngine is created cleanly every time.
            activeAsrTapOwner = nil
            activeRawPcmTapOwner = nil
            asrZeroWatchdog.clear()
            _rawPcmStartupCoordinator?.clear()
        }
        if cycleSessionFirst {
            invalidateEngineOnAudioQueue()
            deactivateAudioSessionOnAudioQueue(preserveCaptureAttemptMetrics: preserveActiveTapOwnership)
        } else {
            invalidateEngineOnAudioQueue(preserveSessionCategoryConfigured: sessionWasActive)
        }
        try configureAudioSessionCategoryIfNeeded(session: session)
        if sessionWasActive && !cycleSessionFirst {
            preferBuiltInMicIfAvailable(session: session)
        }
    }

    private func activateAudioSessionForCaptureOnAudioQueue(
        cycleSessionFirst: Bool = false,
        preserveActiveTapOwnership: Bool = false,
        ownerKind: AudioSessionOwnerKind? = nil,
        metricsEpoch: UInt64? = nil
    ) throws {
        if let ownerKind {
            sessionHardwareOwnerOnAudioQueue = ownerKind
        } else if sessionHardwareOwnerOnAudioQueue == .tts {
            sessionHardwareOwnerOnAudioQueue = .none
        }
        if let metricsEpoch {
            sessionHardwareOwnerEpochOnAudioQueue = metricsEpoch
            clearPendingTtsHandoff(ifEpochAtMost: metricsEpoch)
        }
        let session = AVAudioSession.sharedInstance()
        try resetStaleEngineAndConfigureSessionOnAudioQueue(
            session: session,
            cycleSessionFirst: cycleSessionFirst,
            preserveActiveTapOwnership: preserveActiveTapOwnership
        )
        try finishSessionActivationForCaptureOnAudioQueue(session: session, forceActivate: cycleSessionFirst)
    }

    private func finishSessionActivationForCaptureOnAudioQueue(
        session: AVAudioSession,
        forceActivate: Bool
    ) throws {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        if forceActivate || !audioSessionActive {
            try session.setActive(true)
            audioSessionActive = true
            pendingCycleDeactivationReleasedHardwareOnAudioQueue = false
            preferBuiltInMicIfAvailable(session: session)
        } else if session.currentRoute.inputs.isEmpty || session.currentRoute.inputs.contains(where: { $0.portType != .builtInMic }) {
            preferBuiltInMicIfAvailable(session: session)
        }
        pendingCycleDeactivationReleasedHardwareOnAudioQueue = false
        markAudioSessionActivatedOnAudioQueue()
        if session.isInputGainSettable, session.inputGain != 1.0 {
            try? session.setInputGain(1.0)
        }
    }

    /// Step 1 of a non-blocking internal session cycle: release hardware with `options: []`
    /// (no `.notifyOthersOnDeactivation`) and return immediately so `audioQueue` stays open
    /// to stops, background transitions, or superseding starts during the settle window.
    private func beginInternalSessionCycleOnAudioQueue(
        owner: AudioSessionOwnerKind,
        isStillActive: @escaping () -> Bool,
        onReadyToActivate: @escaping () -> Void
    ) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        internalCycleSettleCoordinator.cancel()
        cancelWarmHoldDeactivationOnAudioQueue()
        cancelTtsSessionReleaseOnAudioQueue()
        sessionHardwareOwnerOnAudioQueue = owner
        invalidateEngineOnAudioQueue()
        deactivateAudioSessionOnAudioQueue(preserveCaptureAttemptMetrics: true)
        internalCycleSettleCoordinator.schedule(
            owner: owner,
            delaySeconds: audioSessionCoordinator.internalCycleSettleSeconds,
            isStillActive: isStillActive,
            onSettle: onReadyToActivate
        )
    }

    private func prepareGraphOnAudioQueue() throws -> (
        engine: AVAudioEngine,
        format: AVAudioFormat,
        mono: AVAudioFormat,
        converter: AVAudioConverter
    ) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        if let existing = engine {
            let format = existing.inputNode.outputFormat(forBus: 0)
            if format.sampleRate > 0, format.channelCount > 0 {
                if let cachedIn = cachedInputFormat,
                   let cachedMono = cachedMonoFormat,
                   let cachedConv = cachedConverter,
                   cachedIn == format {
                    cachedConv.reset()
                    return (existing, format, cachedMono, cachedConv)
                }
                asrZeroWatchdog.clear()
                _rawPcmStartupCoordinator?.clear()
                if tapInstalled {
                    existing.inputNode.removeTap(onBus: 0)
                    tapInstalled = false
                }
                if let mono = cachedMonoFormat ?? AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false),
                   let converter = AVAudioConverter(from: format, to: mono) {
                    cachedInputFormat = format
                    cachedInputPortUid = AVAudioSession.sharedInstance().currentRoute.inputs.first?.uid
                    cachedMonoFormat = mono
                    cachedConverter = converter
                    return (existing, format, mono, converter)
                }
            }
            invalidateEngineOnAudioQueue()
        }

        let created = AVAudioEngine()
        let format = created.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "StreamingSpeech", code: 1, userInfo: [NSLocalizedDescriptionKey: "Microphone format unavailable"])
        }
        guard let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: format, to: mono) else {
            throw NSError(domain: "StreamingSpeech", code: 2, userInfo: nil)
        }
        created.prepare()
        engine = created
        cachedInputFormat = format
        cachedInputPortUid = AVAudioSession.sharedInstance().currentRoute.inputs.first?.uid
        cachedMonoFormat = mono
        cachedConverter = converter
        return (created, format, mono, converter)
    }

    private func prewarmAudioOnAudioQueue() {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        guard !tapInstalled else { return }
        if internalCycleSettleCoordinator.handleEvent(.prewarm) == .coalesceIntoPendingSettle {
            return
        }
        let session = AVAudioSession.sharedInstance()
        try? configureAudioSessionCategoryIfNeeded(session: session)
        // Touching inputNode when permission is .undetermined can trigger the OS prompt;
        // also avoid creating a pre-activation AVAudioEngine while AVAudioSession is inactive,
        // because reusing a pre-activation engine often outputs all-zero PCM frames on iOS.
        guard session.recordPermission == .granted, audioSessionActive else { return }
        preferBuiltInMicIfAvailable(session: session)
    }

    private func installTapAndStartOnAudioQueue(
        owner: UInt64,
        metricsEpoch: UInt64? = nil,
        resetWatchdogBudget: Bool = true
    ) throws {
        activeAsrTapOwner = owner
        activeRawPcmTapOwner = nil
        if let metricsEpoch {
            activeAsrMetricsEpochOnAudioQueue = metricsEpoch
        }
        let resolvedEpoch = metricsEpoch ?? activeAsrMetricsEpochOnAudioQueue
        if resetWatchdogBudget {
            asrZeroWatchdog.beginCapture(owner: owner)
            _rawPcmStartupCoordinator?.clear()
        }
        try installInputTapAndStartOnAudioQueue { [weak self] buffer, mono, converter in
            self?.consume(buffer, owner: owner, metricsEpoch: resolvedEpoch, converter: converter, mono: mono)
        }
    }

    private func installRawPcmTapAndStartOnAudioQueue(
        owner: UInt64,
        metricsEpoch: UInt64? = nil,
        resetWatchdogBudget: Bool = true
    ) throws {
        activeAsrTapOwner = nil
        activeRawPcmTapOwner = owner
        if let metricsEpoch {
            activeRawPcmMetricsEpochOnAudioQueue = metricsEpoch
        }
        let resolvedEpoch = metricsEpoch ?? activeRawPcmMetricsEpochOnAudioQueue
        if resetWatchdogBudget {
            rawPcmStartupCoordinator.beginCapture(owner: owner)
            asrZeroWatchdog.clear()
        }
        try installInputTapAndStartOnAudioQueue { [weak self] buffer, mono, converter in
            self?.consumeRawPcm(buffer, owner: owner, metricsEpoch: resolvedEpoch, converter: converter, mono: mono)
        }
        rawPcmStartupCoordinator.onTapInstalled(owner: owner) { [weak self] stalledOwner in
            self?.handleRawPcmNoCallbackStallOnAudioQueue(owner: stalledOwner)
        }
    }

    private func installInputTapAndStartOnAudioQueue(
        onBuffer: @escaping (AVAudioPCMBuffer, AVAudioFormat, AVAudioConverter) -> Void
    ) throws {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        let installAndStart: (AVAudioEngine, AVAudioFormat, AVAudioFormat, AVAudioConverter) throws -> Void = { eng, fmt, mono, conv in
            if self.tapInstalled {
                eng.inputNode.removeTap(onBus: 0)
                self.tapInstalled = false
            }
            let tapFrames = AVAudioFrameCount(max(512, Int(fmt.sampleRate / 40)))
            conv.reset()
            eng.inputNode.installTap(onBus: 0, bufferSize: tapFrames, format: fmt) { buffer, _ in
                onBuffer(buffer, mono, conv)
            }
            self.tapInstalled = true
            try eng.start()
        }

        let hadExistingEngine = (engine != nil)
        let graph = try prepareGraphOnAudioQueue()
        do {
            try installAndStart(graph.engine, graph.format, graph.mono, graph.converter)
        } catch {
            guard hadExistingEngine else { throw error }
            invalidateEngineOnAudioQueue()
            let rebuilt = try prepareGraphOnAudioQueue()
            try installAndStart(rebuilt.engine, rebuilt.format, rebuilt.mono, rebuilt.converter)
        }
    }

    private func stopCaptureAudioOnAudioQueue(
        deactivateSession: Bool,
        forceTeardown: Bool,
        allowWarmHold: Bool = true,
        metricsEpoch: UInt64? = nil
    ) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        internalCycleSettleCoordinator.cancel()
        activeAsrTapOwner = nil
        activeRawPcmTapOwner = nil
        asrZeroWatchdog.clear()
        _rawPcmStartupCoordinator?.clear()
        if deactivateSession {
            audioConfigRecoveryTracker.reset()
        }
        let wasTts = sessionHardwareOwnerOnAudioQueue == .tts
        let capturedMetricEpoch = sessionHardwareOwnerEpochOnAudioQueue != 0 ? sessionHardwareOwnerEpochOnAudioQueue : metricsEpoch
        let wasSessionActive =
            audioSessionCoordinator.audioSessionActive
            || audioSessionCoordinator.deactivationNeedsConfirm
            || pendingCycleDeactivationReleasedHardwareOnAudioQueue
        if deactivateSession {
            sessionHardwareOwnerOnAudioQueue = .none
        }
        audioSessionCoordinator.stopCaptureAudio(
            deactivateSession: deactivateSession,
            forceTeardown: forceTeardown,
            allowWarmHold: allowWarmHold,
            removeTapIfNeeded: {
                _rawPcmStartupCoordinator?.cancelTimerOnly()
                if tapInstalled {
                    engine?.inputNode.removeTap(onBus: 0)
                    tapInstalled = false
                }
            },
            stopRunningEngine: {
                // Dispose the stopped AVAudioEngine instance while keeping AVAudioSession warm for
                // consecutive presses: reusing a stopped AVAudioEngine across warm-hold frequently
                // yields all-zero RemoteIO tap buffers on iOS.
                invalidateEngineOnAudioQueue(preserveSessionCategoryConfigured: audioSessionActive)
            }
        )
        if deactivateSession && !audioSessionCoordinator.audioSessionActive && !audioSessionCoordinator.deactivationNeedsConfirm {
            sessionHardwareOwnerOnAudioQueue = .none
            sessionHardwareOwnerEpochOnAudioQueue = 0
            finalizeConfirmedCaptureReleaseOnAudioQueue(
                epoch: capturedMetricEpoch ?? 0,
                wasSessionActive: wasSessionActive,
                wasTts: wasTts
            )
        }
    }

    @objc public func releaseAudioSession(_ call: CAPPluginCall) {
        let onlyIfIdle = call.getBool("onlyIfIdle") ?? false
        DispatchQueue.main.async {
            self.logSpeechEvent("release_audio_session_call onlyIfIdle=\(onlyIfIdle)")
            let hasActiveOwnerOnMain =
                self.isTtsPlaybackActiveOnMain
                || self.ttsGraceTracker.isActive()
                || self.isRawPcmCaptureActive
                || self.rawPcmStartController.hasPendingStart
                || self.activeMainOwner != 0
                || self.startingCall != nil
            if onlyIfIdle && hasActiveOwnerOnMain {
                call.resolve()
                return
            }
            let cutoffEpoch = self.currentAudioOwnerEpochSnapshot()
            if !onlyIfIdle {
                if self.isTtsPlaybackActiveOnMain || self.ttsGraceTracker.isActive() {
                    self.stopTtsPlaybackOnMain(deactivateSession: true, reason: .capturePreempted)
                }
                if self.isRawPcmCaptureActive || self.rawPcmStartController.hasPendingStart {
                    self.stopRawPcmCaptureOnMain(nil, deactivateSession: true, flush: false, forceTeardown: true, allowWarmHold: false)
                }
                if self.activeMainOwner != 0 || self.startingCall != nil {
                    self.settleStartingCall(errorMessage: "Offline speech released for another audio consumer")
                    self.endCapture(nil, deactivateSession: true, forceTeardown: true, allowWarmHold: false)
                }
            }
            self.audioQueue.async { [weak self] in
                guard let self = self else {
                    DispatchQueue.main.async { call.resolve() }
                    return
                }
                guard self.currentAudioOwnerEpochSnapshot() <= cutoffEpoch else {
                    DispatchQueue.main.async { call.resolve() }
                    return
                }
                if onlyIfIdle && (self.activeAsrTapOwner != nil || self.activeRawPcmTapOwner != nil || self.isRawPcmCaptureActive) {
                    DispatchQueue.main.async { call.resolve() }
                    return
                }
                self.cancelTtsSessionReleaseOnAudioQueue()
                self.stopCaptureAudioOnAudioQueue(deactivateSession: true, forceTeardown: true, allowWarmHold: false)
                self.onAudioDeactivationSettledOnAudioQueue {
                    DispatchQueue.main.async {
                        call.resolve()
                    }
                }
            }
        }
    }

    @objc public func start(_ call: CAPPluginCall) {
        startSpeech(call, requireGrantedPermission: false)
    }

    @objc public func startWithoutPrompt(_ call: CAPPluginCall) {
        startSpeech(call, requireGrantedPermission: true)
    }

    private func startSpeech(_ call: CAPPluginCall, requireGrantedPermission: Bool) {
        let rawToken = call.getString("captureToken")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let captureToken = (rawToken?.isEmpty == false) ? rawToken : nil
        let initialSamples: [Float]
        if let rawInitialPcm = call.getString("initialPcmBase64")?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawInitialPcm.isEmpty {
            guard let decoded = StreamingSpeechPcmCodec.decodePcm16Base64(rawInitialPcm) else {
                call.reject("Invalid initialPcmBase64")
                return
            }
            initialSamples = decoded.count > StreamingSpeechPcmCodec.maxPrefillSamples
                ? Array(decoded.suffix(StreamingSpeechPcmCodec.maxPrefillSamples))
                : decoded
        } else {
            initialSamples = []
        }

        DispatchQueue.main.async {
            self.logSpeechEvent("start_speech_call requireGrantedPermission=\(requireGrantedPermission)")
            guard UIApplication.shared.applicationState != .background else {
                self.logSpeechEvent("start_speech_rejected reason=background")
                call.reject("Speech requires a foreground app"); return
            }
            if requireGrantedPermission && AVAudioSession.sharedInstance().recordPermission != .granted {
                call.reject("Microphone permission denied"); return
            }
            guard self.modelAvailable else {
                call.reject("Offline speech model missing"); return
            }
            var preemptedTtsWithoutDeactivate = false
            if self.isTtsPlaybackActiveOnMain || self.ttsGraceTracker.isActive() {
                // Keep the AVAudioSession active across TTS -> capture handoff so we avoid a
                // full deactivate(.notifyOthersOnDeactivation) + reactivate stall; category switches
                // directly from .playback to .playAndRecord on audioQueue.
                self.stopTtsPlaybackOnMain(deactivateSession: false, reason: .capturePreempted)
                preemptedTtsWithoutDeactivate = true
            }
            if self.isRawPcmCaptureActive || self.rawPcmStartController.hasPendingStart {
                self.stopRawPcmCaptureOnMain(nil, deactivateSession: false, flush: false, forceTeardown: true)
            }
            if self.activeMainOwner != 0 || self.startingCall != nil || self.coordinator.hasActiveCapture {
                self.settleStartingCall(errorMessage: "Offline speech superseded by new session")
                self.endCapture(nil, deactivateSession: false, forceTeardown: true)
            }
            WatchAsrBridge.shared.cancelExternalStream(
                reason: "iPhone microphone session is active",
                code: "phone_mic_busy"
            )
            SharedSpeechRecognizerStore.shared.setPhoneCaptureActive(true)
            let metricsEpoch = self.advanceAudioOwnerEpoch()
            if preemptedTtsWithoutDeactivate {
                self.markPendingTtsHandoff(epoch: metricsEpoch)
            }
            self.storeAsrCaptureToken(captureToken, for: metricsEpoch)
            self.captureStartupMetrics.beginAttempt(epoch: metricsEpoch)
            let expectedCall = call
            self.startingCall = call
            let targetLanguage = Qwen3LanguageMapper.resolve(call.getString("language"))
            let requestHotwords = SpeechDecoder.extractRequestHotwords(
                array: call.getArray("hotwords", String.self),
                string: call.getString("hotwords")
            )
            let owner = self.coordinator.beginStart(
                warmupSamples: initialSamples.isEmpty ? SpeechInbox.warmupSamples : 0,
                makeDecode: { [weak self] in
                    guard let self = self,
                          let recognizer = self.ensureRecognizer(),
                          let decoder = SpeechDecoder(recognizer: recognizer, language: targetLanguage, hotwords: requestHotwords) else { return nil }
                    return SpeechCoordinator.Decoder(
                        decode: { [weak self] samples, prefixTokens, shouldContinue in
                            decoder.decode(
                                samples: samples,
                                prefixTokens: prefixTokens,
                                canSynchronizeMetal: { [weak self] in
                                    !(self?.coordinator.isBackgroundedNow() ?? true)
                                },
                                shouldContinue: shouldContinue
                            )
                        },
                        rollbackPrefix: { tokens, rollbackCount in
                            decoder.rollbackPrefix(tokens, rollbackCount: rollbackCount)
                        },
                        onSegmentCommit: { [weak self, weak recognizer] in
                            recognizer?.model.clearAudioSegmentCache()
                            guard let self = self else { return }
                            guard SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(
                                cacheMemoryBytes: Qwen3ASRModel.currentMetalCacheBytes
                            ) else { return }
                            self.metalCacheClearGate.clearOrDefer { [weak self] in
                                guard let self = self else { return false }
                                return !self.coordinator.isBackgroundedNow()
                            }
                        }
                    )
                },
                onStartReady: { [weak self, weak expectedCall] in
                    guard let self = self, let expectedCall = expectedCall,
                          self.startingCall === expectedCall else { return }
                    self.settleStartingCall()
                },
                onSetupFailureTeardown: { [weak self] in
                    DispatchQueue.main.async {
                        guard let self = self,
                              self.currentAudioOwnerEpochSnapshot() == metricsEpoch else { return }
                        self.settleStartingCall(errorMessage: "Offline speech model initialization failed")
                        self.endCapture(nil, deactivateSession: true, forceTeardown: true, allowWarmHold: false)
                    }
                }
            )
            self.activeMainOwner = owner
            if !initialSamples.isEmpty {
                // Enqueue pre-fallback PCM strictly before live AVAudioEngine capture starts
                // so initial words are decoded ahead of any newly captured mic audio.
                self.coordinator.offerSamples(initialSamples, owner: owner) { [weak self] in
                    self?.endCapture(nil, deactivateSession: true, forceTeardown: true, allowWarmHold: false, expectedOwner: owner)
                }
            }
            let watchdog = DispatchWorkItem { [weak self, weak expectedCall] in
                guard let self = self, let expectedCall = expectedCall,
                      self.startingCall === expectedCall else { return }
                self.settleStartingCall(errorMessage: "Offline speech microphone failed to start")
                self.coordinator.cancelStartSetup(owner: owner)
                self.endCapture(nil, deactivateSession: true, forceTeardown: true, allowWarmHold: false, expectedOwner: owner)
            }
            self.cancelWarmupWatchdog()
            self.warmupWatchdog = watchdog
            DispatchQueue.main.asyncAfter(deadline: .now() + 12.0, execute: watchdog)

            self.audioQueue.async { [weak self] in
                guard let self = self else { return }
                guard self.coordinator.isCurrent(owner) else {
                    self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                    _ = self.takeAsrCaptureToken(for: metricsEpoch)
                    if !self.tapInstalled
                        && self.audioSessionActive
                        && (self.sessionHardwareOwnerOnAudioQueue == .none
                            || self.sessionHardwareOwnerOnAudioQueue == .asr(owner)
                            || (self.sessionHardwareOwnerOnAudioQueue == .tts && self.sessionHardwareOwnerEpochOnAudioQueue <= metricsEpoch)) {
                        self.cancelTtsSessionReleaseOnAudioQueue()
                        self.releasePlaybackAudioSessionOnAudioQueue()
                    }
                    DispatchQueue.main.async {
                        if self.startingCall === expectedCall {
                            self.logSpeechEvent("start_speech_cancelled_pre_install owner=\(owner)")
                            self.settleStartingCall(errorMessage: "Offline speech cancelled during startup")
                        }
                    }
                    return
                }
                let session = AVAudioSession.sharedInstance()
                guard session.recordPermission == .granted else {
                    self.logSpeechEvent("start_speech_denied owner=\(owner)")
                    self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                    _ = self.takeAsrCaptureToken(for: metricsEpoch)
                    self.coordinator.cancelStartSetup(owner: owner)
                    if !self.tapInstalled
                        && self.audioSessionActive
                        && (self.sessionHardwareOwnerOnAudioQueue == .none
                            || self.sessionHardwareOwnerOnAudioQueue == .asr(owner)
                            || (self.sessionHardwareOwnerOnAudioQueue == .tts && self.sessionHardwareOwnerEpochOnAudioQueue <= metricsEpoch)) {
                        self.cancelTtsSessionReleaseOnAudioQueue()
                        self.releasePlaybackAudioSessionOnAudioQueue()
                    }
                    DispatchQueue.main.async {
                        if self.startingCall === expectedCall {
                            self.settleStartingCall(errorMessage: "Microphone permission denied")
                        }
                        if RawPcmCaptureLifecyclePolicy.shouldTeardownStartSpeechFailure(
                            activeMainOwner: self.activeMainOwner,
                            expectedOwner: owner
                        ) {
                            self.endCapture(nil, deactivateSession: true, allowWarmHold: false, expectedOwner: owner)
                        }
                    }
                    return
                }
                do {
                    try self.resetStaleEngineAndConfigureSessionOnAudioQueue(session: session)
                    self.sessionHardwareOwnerOnAudioQueue = .asr(owner)
                    self.sessionHardwareOwnerEpochOnAudioQueue = metricsEpoch
                    self.activeAsrMetricsEpochOnAudioQueue = metricsEpoch
                    if self.audioSessionActive {
                        self.coordinator.preserveFirstSamples(owner: owner)
                    } else {
                        try session.setActive(true)
                        self.audioSessionActive = true
                        self.preferBuiltInMicIfAvailable(session: session)
                    }
                    self.markAudioSessionActivatedOnAudioQueue()
                    if session.isInputGainSettable, session.inputGain != 1.0 {
                        try? session.setInputGain(1.0)
                    }
                    try self.installTapAndStartOnAudioQueue(owner: owner)
                    guard self.coordinator.isCurrent(owner) else {
                        self.stopCaptureAudioOnAudioQueue(deactivateSession: true, forceTeardown: true, allowWarmHold: false, metricsEpoch: metricsEpoch)
                        DispatchQueue.main.async {
                            if self.startingCall === expectedCall {
                                self.logSpeechEvent("start_speech_cancelled_post_install owner=\(owner)")
                                self.settleStartingCall(errorMessage: "Offline speech cancelled during startup")
                            }
                        }
                        return
                    }
                    // Hardware capture is live; resolve start() and emit .started immediately
                    // while SpeechInbox still drops warmupSamples before feeding gain/window/levels.
                    self.logSpeechEvent("start_speech_live owner=\(owner) epoch=\(metricsEpoch) route=\(self.describeAudioRoute(session))")
                    self.coordinator.markStarted(owner: owner)
                } catch {
                    self.logSpeechEvent("start_speech_failed owner=\(owner) errCode=\((error as NSError).code)")
                    self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                    let shouldStopAudio = self.coordinator.isCurrent(owner)
                        || self.activeAsrTapOwner == owner
                        || self.sessionHardwareOwnerOnAudioQueue == .asr(owner)
                    self.coordinator.cancelStartSetup(owner: owner)
                    if shouldStopAudio {
                        self.stopCaptureAudioOnAudioQueue(deactivateSession: true, forceTeardown: true, allowWarmHold: false, metricsEpoch: metricsEpoch)
                    } else {
                        _ = self.takeAsrCaptureToken(for: metricsEpoch)
                    }
                    DispatchQueue.main.async {
                        if self.startingCall === expectedCall {
                            self.cancelWarmupWatchdog()
                            self.startingCall = nil
                        }
                        if RawPcmCaptureLifecyclePolicy.shouldTeardownStartSpeechFailure(
                            activeMainOwner: self.activeMainOwner,
                            expectedOwner: owner
                        ) {
                            self.endCapture(nil, deactivateSession: true, forceTeardown: true, allowWarmHold: false, expectedOwner: owner)
                        }
                        call.reject("Offline speech could not start", nil, error)
                    }
                }
            }
        }
    }
    @objc public func transcribePcm(_ call: CAPPluginCall) {
        let rawPcm = call.getString("pcmBase64")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if rawPcm.isEmpty {
            call.resolve(["text": ""])
            return
        }
        guard let samples = StreamingSpeechPcmCodec.decodePcm16Base64(rawPcm) else {
            call.reject("Invalid pcmBase64")
            return
        }
        if samples.isEmpty {
            call.resolve(["text": ""])
            return
        }
        let targetLanguage = Qwen3LanguageMapper.resolve(call.getString("language"))
        let requestHotwords = SpeechDecoder.extractRequestHotwords(
            array: call.getArray("hotwords", String.self),
            string: call.getString("hotwords")
        )
        DispatchQueue.main.async {
            guard UIApplication.shared.applicationState != .background else {
                call.reject("Speech requires a foreground app")
                return
            }
            guard self.modelAvailable else {
                call.reject("Offline speech model missing")
                return
            }
            SpeechCoordinator.sharedMlxWorker.async { [weak self] in
                guard let self = self else {
                    DispatchQueue.main.async { call.reject("Speech plugin unavailable") }
                    return
                }
                guard !self.coordinator.isBackgroundedNow() else {
                    DispatchQueue.main.async { call.reject("Speech requires a foreground app") }
                    return
                }
                guard let recognizer = self.ensureRecognizer(),
                      let decoder = SpeechDecoder(recognizer: recognizer, language: targetLanguage, hotwords: requestHotwords) else {
                    DispatchQueue.main.async { call.reject("Offline speech model initialization failed") }
                    return
                }
                defer {
                    SharedSpeechRecognizerStore.shared.clearInferenceCaches { [weak self] in
                        guard let self = self else { return false }
                        return !self.coordinator.isBackgroundedNow()
                    }
                }
                do {
                    let text = try StreamingSpeechPcmCodec.transcribeOfflineSamples(
                        samples,
                        rollbackPrefix: { tokens, rollbackCount in
                            decoder.rollbackPrefix(tokens, rollbackCount: rollbackCount)
                        },
                        decode: { segSamples, prefixTokens in
                            decoder.decode(samples: segSamples, prefixTokens: prefixTokens) { [weak self] in
                                !(self?.coordinator.isBackgroundedNow() ?? true)
                            }
                        },
                        shouldContinue: { [weak self] in
                            !(self?.coordinator.isBackgroundedNow() ?? true)
                        }
                    )
                    DispatchQueue.main.async {
                        call.resolve(["text": text])
                    }
                } catch SpeechWindow.Failure.cancelled {
                    DispatchQueue.main.async {
                        call.reject("Speech requires a foreground app")
                    }
                } catch {
                    DispatchQueue.main.async {
                        call.reject("Offline speech decoding failed")
                    }
                }
            }
        }
    }

    /// Transcribe a bounded 16kHz Int16 PCM buffer using Apple `SFSpeechRecognizer` without touching Qwen3-ASR / MLX.
    @objc public func transcribeSystemPcm(_ call: CAPPluginCall) {
        let rawPcm = call.getString("pcmBase64")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if rawPcm.isEmpty {
            call.resolve(["text": ""])
            return
        }
        guard let samples = StreamingSpeechPcmCodec.decodePcm16Base64(rawPcm) else {
            call.reject("Invalid pcmBase64")
            return
        }
        if samples.isEmpty {
            call.resolve(["text": ""])
            return
        }
        guard let buffer = StreamingSpeechSystemPcmHelper.makeFloatPcmBuffer(from: samples) else {
            call.reject("Failed to build audio buffer")
            return
        }
        let locale = StreamingSpeechSystemPcmHelper.resolveLocale(from: call.getString("language"))
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("Speech plugin unavailable")
                return
            }
            guard UIApplication.shared.applicationState != .background else {
                call.reject("Speech requires a foreground app")
                return
            }
            switch SFSpeechRecognizer.authorizationStatus() {
            case .authorized:
                self.runSystemPcmRecognition(buffer: buffer, locale: locale, call: call)
            case .notDetermined:
                SFSpeechRecognizer.requestAuthorization { [weak self] status in
                    DispatchQueue.main.async {
                        guard let self = self else {
                            call.reject("Speech plugin unavailable")
                            return
                        }
                        guard status == .authorized else {
                            call.reject("Speech recognition permission denied")
                            return
                        }
                        guard UIApplication.shared.applicationState != .background else {
                            call.reject("Speech requires a foreground app")
                            return
                        }
                        self.runSystemPcmRecognition(buffer: buffer, locale: locale, call: call)
                    }
                }
            case .denied, .restricted:
                call.reject("Speech recognition permission denied")
            @unknown default:
                call.reject("Speech recognition permission denied")
            }
        }
    }

    private func runSystemPcmRecognition(
        buffer: AVAudioPCMBuffer,
        locale: Locale,
        call: CAPPluginCall
    ) {
        guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(),
              recognizer.isAvailable else {
            call.reject("Speech recognition unavailable")
            return
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(iOS 16.0, *) {
            request.addsPunctuation = true
        }

        final class RecognitionSettleState: @unchecked Sendable {
            let lock = NSLock()
            var settled = false
            var latestText = ""
            var task: SFSpeechRecognitionTask?
            var timeoutItem: DispatchWorkItem?
        }
        let state = RecognitionSettleState()

        let settle: (Result<String, Error>) -> Void = { outcome in
            state.lock.lock()
            if state.settled {
                state.lock.unlock()
                return
            }
            state.settled = true
            let task = state.task
            state.task = nil
            let timeout = state.timeoutItem
            state.timeoutItem = nil
            state.lock.unlock()

            timeout?.cancel()
            task?.cancel()
            DispatchQueue.main.async {
                switch outcome {
                case .success(let text):
                    call.resolve(["text": text])
                case .failure(let error):
                    call.reject(error.localizedDescription)
                }
            }
        }

        let timeoutItem = DispatchWorkItem {
            state.lock.lock()
            let partial = state.latestText.trimmingCharacters(in: .whitespacesAndNewlines)
            state.lock.unlock()
            if !partial.isEmpty {
                settle(.success(partial))
            } else {
                settle(.failure(NSError(
                    domain: "StreamingSpeechSystemPcm",
                    code: -2,
                    userInfo: [NSLocalizedDescriptionKey: "Speech recognition timed out"]
                )))
            }
        }
        state.lock.lock()
        state.timeoutItem = timeoutItem
        state.lock.unlock()
        DispatchQueue.main.asyncAfter(
            deadline: .now() + StreamingSpeechSystemPcmHelper.recognitionTimeoutSeconds,
            execute: timeoutItem
        )

        let task = recognizer.recognitionTask(with: request) { result, error in
            if let result = result {
                let text = result.bestTranscription.formattedString
                state.lock.lock()
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    state.latestText = text
                }
                state.lock.unlock()
                if result.isFinal {
                    state.lock.lock()
                    let finalText = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? state.latestText
                        : text
                    state.lock.unlock()
                    settle(.success(finalText))
                    return
                }
            }
            if let error = error {
                state.lock.lock()
                let partial = state.latestText.trimmingCharacters(in: .whitespacesAndNewlines)
                state.lock.unlock()
                if !partial.isEmpty {
                    settle(.success(partial))
                } else if StreamingSpeechSystemPcmHelper.isEmptyNoSpeechError(error) {
                    settle(.success(""))
                } else {
                    settle(.failure(error))
                }
            }
        }

        state.lock.lock()
        let alreadySettled = state.settled
        if !alreadySettled {
            state.task = task
        }
        state.lock.unlock()
        if alreadySettled {
            task.cancel()
            return
        }

        request.append(buffer)
        request.endAudio()
    }

    @objc public func startRawPcmCapture(_ call: CAPPluginCall) {
        startRawPcmCapture(call, allowPrompt: true)
    }

    @objc public func startRawPcmCaptureWithoutPrompt(_ call: CAPPluginCall) {
        startRawPcmCapture(call, allowPrompt: false)
    }

    private func startRawPcmCapture(_ call: CAPPluginCall, allowPrompt: Bool) {
        let rawToken = call.getString("captureToken")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let captureToken = (rawToken?.isEmpty == false) ? rawToken : nil
        DispatchQueue.main.async {
            self.logSpeechEvent("start_raw_pcm_call allowPrompt=\(allowPrompt)")
            guard UIApplication.shared.applicationState != .background else {
                self.logSpeechEvent("start_raw_pcm_rejected reason=background")
                call.reject("Speech requires a foreground app"); return
            }
            if !allowPrompt && AVAudioSession.sharedInstance().recordPermission != .granted {
                call.reject("Microphone permission denied"); return
            }
            let permissionSnapshot = AVAudioSession.sharedInstance().recordPermission
            let willPromptPermission = allowPrompt && permissionSnapshot == .undetermined
            var preemptedTtsWithoutDeactivate = false
            if self.isTtsPlaybackActiveOnMain || self.ttsGraceTracker.isActive() {
                if willPromptPermission {
                    // Waiting on a user permission prompt: release TTS audio session immediately
                    // rather than leaving an orphaned .tts session alive if the user cancels.
                    self.stopTtsPlaybackOnMain(deactivateSession: true, reason: .capturePreempted)
                } else {
                    // Already authorized: keep AVAudioSession active across TTS -> mic handoff to
                    // avoid deactivate(.notifyOthersOnDeactivation) + reactivate stall, while marking
                    // the handoff epoch right after stopTtsPlaybackOnMain advances epoch.
                    self.stopTtsPlaybackOnMain(deactivateSession: false, reason: .capturePreempted)
                    preemptedTtsWithoutDeactivate = true
                }
            }
            let attemptId = self.nextRawPcmAttemptId()
            let hadActiveLocalAsr = self.activeMainOwner != 0 || self.startingCall != nil || self.coordinator.hasActiveCapture
            if self.isRawPcmCaptureActive || self.rawPcmStartController.hasPendingStart {
                self.stopRawPcmCaptureOnMain(nil, deactivateSession: false, flush: false, forceTeardown: true)
            }
            WatchAsrBridge.shared.cancelExternalStream(
                reason: "iPhone microphone session is active",
                code: "phone_mic_busy"
            )
            SharedSpeechRecognizerStore.shared.setPhoneCaptureActive(true)
            let metricsEpoch = self.advanceAudioOwnerEpoch()
            if preemptedTtsWithoutDeactivate {
                self.markPendingTtsHandoff(epoch: metricsEpoch)
            }
            self.captureStartupMetrics.beginAttempt(epoch: metricsEpoch)
            let startController = self.rawPcmStartController
            let (startToken, superseded) = startController.beginStart(call)
            self.logSpeechEvent("raw_pcm_start epoch=\(metricsEpoch) allowPrompt=\(allowPrompt) supersededPending=\(superseded != nil)")
            superseded?.reject("Raw PCM capture superseded by new session")
            if hadActiveLocalAsr {
                self.settleStartingCall(errorMessage: "Offline speech superseded by raw PCM capture")
                // Sequence the MLX unload strictly after the prior local ASR finishes stopping
                // (when coordinator.hasActiveCapture has transitioned to false).
                self.endCapture(
                    nil,
                    deactivateSession: false,
                    forceTeardown: true,
                    onFinished: { [weak self] in
                        self?.releaseIdleLocalRecognizerForRemoteVoice(forAttemptId: attemptId)
                    }
                )
            } else {
                self.releaseIdleLocalRecognizerForRemoteVoice(forAttemptId: attemptId)
            }

            let startOnAudioQueue = { [weak self] (permissionPromptMs: Double?) in
                guard let self = self else {
                    if let unsettled = startController.takePendingIfCurrent(token: startToken) {
                        DispatchQueue.main.async {
                            unsettled.reject("Raw PCM capture plugin unavailable")
                        }
                    }
                    return
                }
                self.audioQueue.async { [weak self] in
                    guard let self = self else {
                        if let unsettled = startController.takePendingIfCurrent(token: startToken) {
                            DispatchQueue.main.async {
                                unsettled.reject("Raw PCM capture plugin unavailable")
                            }
                        }
                        return
                    }
                    let session = AVAudioSession.sharedInstance()
                    let canReleaseIdleSession =
                        self.sessionHardwareOwnerOnAudioQueue == .none
                        || (self.sessionHardwareOwnerOnAudioQueue == .tts && self.sessionHardwareOwnerEpochOnAudioQueue <= metricsEpoch)
                    guard session.recordPermission == .granted else {
                        self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                        if !self.tapInstalled && self.audioSessionActive && canReleaseIdleSession {
                            self.cancelTtsSessionReleaseOnAudioQueue()
                            self.releasePlaybackAudioSessionOnAudioQueue()
                        }
                        DispatchQueue.main.async {
                            self.finishRawPcmStartErrorOnMain(
                                token: startToken,
                                message: "Microphone permission denied"
                            )
                        }
                        return
                    }
                    guard startController.isExpected(token: startToken) else {
                        self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                        if !self.tapInstalled && self.audioSessionActive && canReleaseIdleSession {
                            self.cancelTtsSessionReleaseOnAudioQueue()
                            self.releasePlaybackAudioSessionOnAudioQueue()
                        }
                        return
                    }
                    var startedOwner: UInt64? = nil
                    do {
                        try self.activateAudioSessionForCaptureOnAudioQueue(ownerKind: .rawPcm(0), metricsEpoch: metricsEpoch)
                        let owner = self.rawPcmStream.beginNextSession(captureToken: captureToken) {
                            startController.isExpected(token: startToken)
                        }
                        guard let owner = owner else {
                            self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                            let hasNewerStart = startController.hasPendingStart || self.currentAudioOwnerEpochSnapshot() > metricsEpoch
                            if self.sessionHardwareOwnerOnAudioQueue == .rawPcm(0),
                               self.sessionHardwareOwnerEpochOnAudioQueue == metricsEpoch,
                               !hasNewerStart,
                               self.activeAsrTapOwner == nil,
                               self.activeRawPcmTapOwner == nil,
                               !self.ttsOwnsAudioSessionOnAudioQueue {
                                self.stopCaptureAudioOnAudioQueue(
                                    deactivateSession: true,
                                    forceTeardown: true,
                                    allowWarmHold: false,
                                    metricsEpoch: metricsEpoch
                                )
                            }
                            return
                        }
                        startedOwner = owner
                        self.sessionHardwareOwnerOnAudioQueue = .rawPcm(owner)
                        try self.installRawPcmTapAndStartOnAudioQueue(owner: owner, metricsEpoch: metricsEpoch)
                        guard startController.isExpected(token: startToken) else {
                            self.rawPcmStream.invalidateIfCurrent(owner: owner)
                            if RawPcmCaptureLifecyclePolicy.shouldRollbackTapOnAudioQueue(
                                expectedOwner: owner,
                                activeRawPcmTapOwner: self.activeRawPcmTapOwner,
                                activeAsrTapOwner: self.activeAsrTapOwner
                            ) {
                                let hasAsrHardwareOwner: Bool
                                if case .asr = self.sessionHardwareOwnerOnAudioQueue {
                                    hasAsrHardwareOwner = true
                                } else {
                                    hasAsrHardwareOwner = false
                                }
                                let hasOtherOwner =
                                    startController.hasPendingStart
                                    || self.ttsOwnsAudioSessionOnAudioQueue
                                    || self.activeAsrTapOwner != nil
                                    || hasAsrHardwareOwner
                                self.stopCaptureAudioOnAudioQueue(
                                    deactivateSession: !hasOtherOwner,
                                    forceTeardown: !hasOtherOwner,
                                    allowWarmHold: false,
                                    metricsEpoch: metricsEpoch
                                )
                            }
                            self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                            return
                        }
                        DispatchQueue.main.async {
                            if let settled = startController.takePendingIfCurrent(token: startToken) {
                                var result: [String: Any] = ["owner": Int(owner)]
                                if let captureToken {
                                    result["captureToken"] = captureToken
                                }
                                if let permissionPromptMs, permissionPromptMs > 0 {
                                    result["permissionPromptMs"] = permissionPromptMs
                                }
                                settled.resolve(result)
                            }
                        }
                    } catch {
                        self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                        if let owner = startedOwner {
                            self.rawPcmStream.invalidateIfCurrent(owner: owner)
                        }
                        if self.activeAsrTapOwner == nil
                            && !self.ttsOwnsAudioSessionOnAudioQueue
                            && (startedOwner == nil || self.activeRawPcmTapOwner == startedOwner || self.sessionHardwareOwnerOnAudioQueue == .rawPcm(0)) {
                            self.stopCaptureAudioOnAudioQueue(deactivateSession: true, forceTeardown: true, allowWarmHold: false, metricsEpoch: metricsEpoch)
                        }
                        DispatchQueue.main.async {
                            self.finishRawPcmStartErrorOnMain(
                                token: startToken,
                                message: "Raw PCM capture could not start",
                                error: error
                            )
                        }
                    }
                }
            }

            let permission = AVAudioSession.sharedInstance().recordPermission
            let promptStart = allowPrompt && permission == .undetermined ? ProcessInfo.processInfo.systemUptime : 0
            if allowPrompt && permission == .undetermined {
                self.requestRecordPermission { [weak self] allowed in
                    let promptSeconds = max(0, ProcessInfo.processInfo.systemUptime - promptStart)
                    self?.captureStartupMetrics.excludePermissionPrompt(durationSeconds: promptSeconds, epoch: metricsEpoch)
                    guard let self = self else {
                        if let unsettled = startController.takePendingIfCurrent(token: startToken) {
                            DispatchQueue.main.async {
                                unsettled.reject("Raw PCM capture plugin unavailable")
                            }
                        }
                        return
                    }
                    guard allowed else {
                        self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                        DispatchQueue.main.async {
                            self.finishRawPcmStartErrorOnMain(
                                token: startToken,
                                message: "Microphone permission denied"
                            )
                        }
                        return
                    }
                    guard startController.isExpected(token: startToken) else {
                        self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                        return
                    }
                    guard !self.coordinator.isBackgrounded, UIApplication.shared.applicationState != .background else {
                        self.captureStartupMetrics.cancelAttempt(epoch: metricsEpoch)
                        self.finishRawPcmStartErrorOnMain(
                            token: startToken,
                            message: "Speech requires a foreground app"
                        )
                        return
                    }
                    startOnAudioQueue(promptSeconds * 1000.0)
                }
            } else {
                startOnAudioQueue(nil)
            }
        }
    }

    private func finishRawPcmStartErrorOnMain(token: UInt64, message: String, error: Error? = nil) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let settled = rawPcmStartController.takePendingIfCurrent(token: token) else {
            return
        }
        if RawPcmCaptureLifecyclePolicy.shouldReleasePhoneCaptureOnError(
            consumedPendingStart: true,
            activeMainOwner: activeMainOwner,
            isRawPcmCaptureActive: isRawPcmCaptureActive,
            hasPendingRawPcmStart: rawPcmStartController.hasPendingStart
        ) {
            SharedSpeechRecognizerStore.shared.setPhoneCaptureActive(false)
        }
        if RawPcmCaptureLifecyclePolicy.shouldDeactivateAudioSessionOnStartError(
            activeMainOwner: activeMainOwner,
            isRawPcmCaptureActive: isRawPcmCaptureActive,
            hasPendingRawPcmStart: rawPcmStartController.hasPendingStart,
            isTtsActive: isTtsPlaybackActiveOnMain,
            hasPendingTtsGrace: ttsGraceTracker.isActive()
        ) {
            audioQueue.async { [weak self] in
                guard let self = self else { return }
                self.cancelTtsSessionReleaseOnAudioQueue()
                self.releasePlaybackAudioSessionOnAudioQueue()
            }
        }
        if let error = error {
            settled.reject(message, nil, error)
        } else {
            settled.reject(message)
        }
    }

    @objc public func stopRawPcmCapture(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.stopRawPcmCaptureOnMain(
                call,
                deactivateSession: true,
                flush: true,
                forceTeardown: true,
                allowWarmHold: false
            )
        }
    }

    private func stopRawPcmCaptureOnMain(
        _ call: CAPPluginCall?,
        deactivateSession: Bool,
        flush: Bool,
        forceTeardown: Bool = false,
        allowWarmHold: Bool = true
    ) {
        dispatchPrecondition(condition: .onQueue(.main))
        let capturedEpoch = currentAudioOwnerEpochSnapshot()
        let cancelledPendingStart = rawPcmStartController.invalidateAndTakePending()
        if let pending = cancelledPendingStart {
            pending.reject("Raw PCM capture stopped before ready")
        }
        let capturedOwner = rawPcmStream.beginStopAdmission(flush: flush)
        _rawPcmStartupCoordinator?.clear(owner: capturedOwner)
        logSpeechEvent("raw_pcm_stop owner=\(capturedOwner) epoch=\(capturedEpoch) deactivate=\(deactivateSession) flush=\(flush) force=\(forceTeardown)")
        if cancelledPendingStart != nil && capturedOwner == 0 {
            captureStartupMetrics.cancelAttempt(epoch: capturedEpoch)
        }
        if activeMainOwner == 0 {
            SharedSpeechRecognizerStore.shared.setPhoneCaptureActive(false)
        }
        audioQueue.async { [weak self] in
            guard let self = self else {
                DispatchQueue.main.async { call?.resolve() }
                return
            }
            let hasPendingNewStart =
                self.rawPcmStartController.hasPendingStart
                || self.currentAudioOwnerEpochSnapshot() > capturedEpoch
            if AudioCaptureTeardownPolicy.shouldStopCaptureAudioForRawPcm(
                capturedRawPcmOwner: capturedOwner,
                sessionOwner: self.sessionHardwareOwnerOnAudioQueue,
                activeAsrTapOwner: self.activeAsrTapOwner,
                activeRawPcmTapOwner: self.activeRawPcmTapOwner,
                hasPendingRawPcmStart: hasPendingNewStart,
                capturedMetricsEpoch: capturedEpoch,
                sessionHardwareEpoch: self.sessionHardwareOwnerEpochOnAudioQueue,
                pendingTtsHandoffEpoch: self.pendingTtsHandoffEpochSnapshot()
            ) {
                self.clearPendingTtsHandoff(ifEpochAtMost: capturedEpoch)
                self.stopCaptureAudioOnAudioQueue(
                    deactivateSession: deactivateSession,
                    forceTeardown: forceTeardown,
                    allowWarmHold: allowWarmHold,
                    metricsEpoch: capturedEpoch
                )
            }
            self.rawPcmStream.finishStopAndFlush(owner: capturedOwner, flush: flush) { tail in
                if let tail = tail {
                    self.emitRawPcmChunk(
                        pcmBase64: tail.pcmBase64,
                        level: tail.level,
                        owner: capturedOwner,
                        captureToken: self.rawPcmStream.captureToken(for: capturedOwner)
                    )
                }
                call?.resolve()
            }
        }
    }

    private func convertBufferTo16kHzMono(_ buffer: AVAudioPCMBuffer, converter: AVAudioConverter, mono: AVAudioFormat) -> [Float]? {
        let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 16000 / buffer.format.sampleRate) + 16)
        guard let converted = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: capacity) else { return nil }
        let activeConverter: AVAudioConverter
        if converter.inputFormat == buffer.format {
            activeConverter = converter
        } else if let fallback = AVAudioConverter(from: buffer.format, to: mono) {
            activeConverter = fallback
        } else {
            return nil
        }
        var supplied = false
        var conversionError: NSError?
        activeConverter.convert(to: converted, error: &conversionError) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true; status.pointee = .haveData; return buffer
        }
        guard conversionError == nil, let channel = converted.floatChannelData?[0] else {
            return nil
        }
        return Array(UnsafeBufferPointer(start: channel, count: Int(converted.frameLength)))
    }

    private func handleRawPcmNoCallbackStallOnAudioQueue(owner: UInt64) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        guard !coordinator.isBackgroundedNow(),
              rawPcmStream.isActiveSession(owner: owner),
              activeRawPcmTapOwner == owner else {
            return
        }
        switch rawPcmStartupCoordinator.handleNoCallbackStall(owner: owner) {
        case .triggerRebuild(let attempt):
            CAPLog.print("[StreamingSpeech] Raw PCM tap delivered zero healthy callbacks; rebuilding AVAudioEngine (owner=\(owner), attempt=\(attempt))")
            logSpeechEvent("raw_pcm_no_callback_rebuild owner=\(owner) attempt=\(attempt)")
            scheduleZeroPcmRebuildOnAudioQueue(kind: .rawPcm, owner: owner, attempt: attempt)
        case .failExhausted(let detail):
            failActiveCaptureOnAudioQueue(kind: .rawPcm, owner: owner, detail: detail)
        case .none:
            break
        }
    }

    private func scheduleZeroPcmRebuildOnAudioQueue(kind: CaptureTapKind, owner: UInt64, attempt: Int) {
        audioQueue.async { [weak self] in
            self?.rebuildCaptureEngineOnAudioQueue(kind: kind, owner: owner, attempt: attempt)
        }
    }

    private func failActiveCaptureOnAudioQueue(kind: CaptureTapKind, owner: UInt64, detail: String) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        let message = detail.isEmpty ? "Microphone audio rebuild failed" : detail
        let kindLabel = kind == .rawPcm ? "rawPcm" : "asr"
        logSpeechEvent("capture_fail kind=\(kindLabel) owner=\(owner) category=\(SpeechLogErrorCategory.classify(message).rawValue)")
        switch kind {
        case .rawPcm:
            let captureToken = rawPcmStream.captureToken(for: owner)
            rawPcmStream.invalidateIfCurrent(owner: owner)
            if activeRawPcmTapOwner == owner {
                stopCaptureAudioOnAudioQueue(deactivateSession: true, forceTeardown: true, allowWarmHold: false)
            }
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                if self.activeMainOwner == 0,
                   !self.isRawPcmCaptureActive,
                   !self.rawPcmStartController.hasPendingStart {
                    SharedSpeechRecognizerStore.shared.setPhoneCaptureActive(false)
                }
                let currentEmittable = self.rawPcmStream.currentEmittableOwner
                guard currentEmittable == 0 || currentEmittable == owner else {
                    return
                }
                self.emitRawPcmChunk(
                    pcmBase64: "",
                    level: 0.0,
                    owner: owner,
                    captureToken: captureToken,
                    error: message
                )
            }
        case .asr:
            if activeAsrTapOwner == owner {
                stopCaptureAudioOnAudioQueue(deactivateSession: true, forceTeardown: true, allowWarmHold: false)
            }
            coordinator.failCapture(owner: owner, message: message) { [weak self] in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    if self.startingCall != nil && (self.activeMainOwner == 0 || self.activeMainOwner == owner) {
                        self.settleStartingCall(errorMessage: message)
                    }
                    guard self.activeMainOwner == owner else { return }
                    self.endCapture(nil, deactivateSession: true, forceTeardown: true, allowWarmHold: false, expectedOwner: owner)
                }
            }
        }
    }

    @discardableResult
    private func recoverActiveCaptureOnAudioQueue(source: String) -> Bool {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        let target: (kind: CaptureTapKind, owner: UInt64, ownerKind: AudioSessionOwnerKind)?
        if let asrOwner = activeAsrTapOwner, coordinator.isCurrent(asrOwner) {
            target = (.asr, asrOwner, .asr(asrOwner))
        } else if rawPcmStream.activeOwner != 0,
                  activeRawPcmTapOwner == rawPcmStream.activeOwner,
                  rawPcmStream.isActiveSession(owner: rawPcmStream.activeOwner) {
            let rawOwner = rawPcmStream.activeOwner
            target = (.rawPcm, rawOwner, .rawPcm(rawOwner))
        } else {
            target = nil
        }
        guard let target else {
            return false
        }
        if internalCycleSettleCoordinator.handleEvent(.recover(owner: target.ownerKind)) == .coalesceIntoPendingSettle {
            logSpeechEvent("capture_recover_coalesced_pending_settle source=\(source) kind=\(target.kind == .rawPcm ? "rawPcm" : "asr") owner=\(target.owner)")
            return true
        }
        let kindLabel = target.kind == .rawPcm ? "rawPcm" : "asr"
        let session = AVAudioSession.sharedInstance()
        logSpeechEvent("capture_recover_start source=\(source) kind=\(kindLabel) owner=\(target.owner) route=\(describeAudioRoute(session))")

        let isTargetStillCurrent: () -> Bool = {
            switch target.kind {
            case .asr:
                return self.coordinator.isCurrent(target.owner)
            case .rawPcm:
                return self.rawPcmStream.isActiveSession(owner: target.owner)
            }
        }
        let reinstallTargetTap: () throws -> Void = {
            switch target.kind {
            case .asr:
                self.asrZeroWatchdog.noteTapRestarted(owner: target.owner)
                try self.installTapAndStartOnAudioQueue(owner: target.owner, resetWatchdogBudget: false)
            case .rawPcm:
                self.rawPcmStartupCoordinator.noteTapRestarted(owner: target.owner)
                try self.installRawPcmTapAndStartOnAudioQueue(owner: target.owner, resetWatchdogBudget: false)
            }
        }

        let outcome = AudioConfigurationRecoveryExecutor.execute(
            owner: target.ownerKind,
            tracker: audioConfigRecoveryTracker,
            isTargetStillCurrent: isTargetStillCurrent,
            recoverFast: {
                self.invalidateEngineOnAudioQueue(preserveSessionCategoryConfigured: self.audioSessionActive)
                try self.configureAudioSessionCategoryIfNeeded(session: session)
                if !self.audioSessionActive {
                    try session.setActive(true)
                    self.audioSessionActive = true
                }
                self.preferBuiltInMicIfAvailable(session: session)
                guard isTargetStillCurrent() else { return }
                try reinstallTargetTap()
            },
            recoverCycled: {
                // Non-blocking internal cycle settle: release with options: [] now and let
                // audioQueue handle any stop/background/new start immediately during the 80ms wait.
                self.beginInternalSessionCycleOnAudioQueue(
                    owner: target.ownerKind,
                    isStillActive: {
                        !self.coordinator.isBackgroundedNow() && isTargetStillCurrent()
                    },
                    onReadyToActivate: { [weak self] in
                        guard let self = self else { return }
                        do {
                            try self.configureAudioSessionCategoryIfNeeded(session: session)
                            try self.finishSessionActivationForCaptureOnAudioQueue(session: session, forceActivate: true)
                            guard !self.coordinator.isBackgroundedNow(), isTargetStillCurrent() else {
                                self.stopCaptureAudioOnAudioQueue(deactivateSession: true, forceTeardown: true, allowWarmHold: false)
                                return
                            }
                            try reinstallTargetTap()
                            self.logSpeechEvent("capture_recover_ok source=\(source) kind=\(kindLabel) owner=\(target.owner) cycled=true route=\(self.describeAudioRoute(session))")
                        } catch {
                            let failCode = (error as NSError).code
                            self.logSpeechEvent("capture_recover_failed source=\(source) kind=\(kindLabel) owner=\(target.owner) errCode=\(failCode)")
                            let detail = error.localizedDescription
                            self.failActiveCaptureOnAudioQueue(
                                kind: target.kind,
                                owner: target.owner,
                                detail: detail.isEmpty ? "Microphone audio recovery failed" : detail
                            )
                        }
                    }
                )
            },
            onFastError: { errCode in
                self.logSpeechEvent("capture_recover_retry source=\(source) kind=\(kindLabel) owner=\(target.owner) errCode=\(errCode)")
            },
            onFail: { errCode in
                if let errCode {
                    self.logSpeechEvent("capture_recover_failed source=\(source) kind=\(kindLabel) owner=\(target.owner) errCode=\(errCode)")
                    self.failActiveCaptureOnAudioQueue(kind: target.kind, owner: target.owner, detail: "Microphone audio recovery failed")
                } else {
                    self.logSpeechEvent("capture_recover_exhausted source=\(source) kind=\(kindLabel) owner=\(target.owner) route=\(self.describeAudioRoute(session))")
                    self.failActiveCaptureOnAudioQueue(
                        kind: target.kind,
                        owner: target.owner,
                        detail: "Microphone audio configuration recovery exhausted"
                    )
                }
            }
        )
        switch outcome {
        case .recoveredFast:
            logSpeechEvent("capture_recover_ok source=\(source) kind=\(kindLabel) owner=\(target.owner) cycled=false route=\(describeAudioRoute(session))")
            return true
        case .recoveredAfterSessionCycle:
            // Logged inside onReadyToActivate once the non-blocking settle completes and tap restarts.
            return true
        case .noActiveOwner, .abortedStaleOwner, .exhausted, .failed:
            return false
        }
    }

    private func rebuildCaptureEngineOnAudioQueue(kind: CaptureTapKind, owner: UInt64, attempt: Int) {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        let isStillActive: () -> Bool = {
            guard !self.coordinator.isBackgroundedNow() else { return false }
            switch kind {
            case .rawPcm:
                return self.rawPcmStream.isActiveSession(owner: owner) && self.activeRawPcmTapOwner == owner
            case .asr:
                return self.coordinator.isCurrent(owner) && self.activeAsrTapOwner == owner
            }
        }
        let watchdog = kind == .rawPcm ? rawPcmStartupCoordinator.zeroWatchdog : asrZeroWatchdog
        let kindLabel = kind == .rawPcm ? "rawPcm" : "asr"
        let ownerKind: AudioSessionOwnerKind = kind == .rawPcm ? .rawPcm(owner) : .asr(owner)
        let rebuildMsg = "[StreamingSpeech] Zero-PCM watchdog rebuilding AVAudioEngine (kind=\(kindLabel), owner=\(owner), attempt=\(attempt))"
        CAPLog.print(rebuildMsg)
        logSpeechEvent("zero_pcm_rebuild_start kind=\(kindLabel) owner=\(owner) attempt=\(attempt)")
        let reinstallTapBlock: () throws -> Void = {
            switch kind {
            case .rawPcm:
                try self.installRawPcmTapAndStartOnAudioQueue(owner: owner, resetWatchdogBudget: false)
            case .asr:
                try self.installTapAndStartOnAudioQueue(owner: owner, resetWatchdogBudget: false)
            }
        }
        let abortStaleBlock: () -> Void = {
            let ownsTap = (kind == .rawPcm && self.activeRawPcmTapOwner == owner)
                || (kind == .asr && self.activeAsrTapOwner == owner)
            if ownsTap {
                let hasAsrSessionOwner: Bool
                if case .asr = self.sessionHardwareOwnerOnAudioQueue {
                    hasAsrSessionOwner = true
                } else {
                    hasAsrSessionOwner = false
                }
                let hasOtherOwner =
                    self.rawPcmStartController.hasPendingStart
                    || self.ttsOwnsAudioSessionOnAudioQueue
                    || (kind == .rawPcm && (hasAsrSessionOwner || self.activeAsrTapOwner != nil))
                    || (kind == .asr && (self.isRawPcmCaptureActive || self.activeRawPcmTapOwner != nil))
                self.stopCaptureAudioOnAudioQueue(
                    deactivateSession: !hasOtherOwner,
                    forceTeardown: !hasOtherOwner,
                    allowWarmHold: false
                )
            }
        }
        // Attempt >= 2 cycles the AVAudioSession internally using a non-blocking asyncAfter
        // settle window on audioQueue so stop/background/new-start never block or race.
        if attempt >= 2 {
            guard isStillActive() else {
                watchdog.clear(owner: owner)
                return
            }
            beginInternalSessionCycleOnAudioQueue(
                owner: ownerKind,
                isStillActive: isStillActive,
                onReadyToActivate: { [weak self] in
                    guard let self = self else { return }
                    let outcome = ZeroPcmRebuildCoordinator.executeRebuild(
                        owner: owner,
                        attempt: attempt,
                        watchdog: watchdog,
                        isStillActive: isStillActive,
                        prepareEngineAndSession: { _ in
                            let session = AVAudioSession.sharedInstance()
                            try self.configureAudioSessionCategoryIfNeeded(session: session)
                            try self.finishSessionActivationForCaptureOnAudioQueue(session: session, forceActivate: true)
                        },
                        reinstallTap: reinstallTapBlock,
                        scheduleRetry: { nextAttempt in
                            self.scheduleZeroPcmRebuildOnAudioQueue(kind: kind, owner: owner, attempt: nextAttempt)
                        },
                        abortStaleCapture: abortStaleBlock,
                        failActiveCapture: { [weak self] detail in
                            self?.failActiveCaptureOnAudioQueue(kind: kind, owner: owner, detail: detail)
                        }
                    )
                    switch outcome {
                    case .rebuilt, .abortedInactiveBeforePrepare, .abortedInactiveAfterPrepare, .abortedInactiveAfterReinstall, .abortedInactiveAfterFailure:
                        break
                    case .scheduledRetry(let nextAttempt, let detail):
                        CAPLog.print("[StreamingSpeech] Zero-PCM AVAudioEngine rebuild attempt \(attempt) failed (\(detail)); scheduling attempt \(nextAttempt)")
                        self.logSpeechEvent("zero_pcm_rebuild_retry kind=\(kindLabel) owner=\(owner) attempt=\(attempt) next=\(nextAttempt) category=\(SpeechLogErrorCategory.classify(detail).rawValue)")
                    case .exhaustedFailed(let detail):
                        CAPLog.print("[StreamingSpeech] Zero-PCM AVAudioEngine rebuild exhausted after attempt \(attempt): \(detail)")
                        self.logSpeechEvent("zero_pcm_rebuild_exhausted kind=\(kindLabel) owner=\(owner) attempt=\(attempt) category=\(SpeechLogErrorCategory.classify(detail).rawValue)")
                    }
                }
            )
            return
        }
        let outcome = ZeroPcmRebuildCoordinator.executeRebuild(
            owner: owner,
            attempt: attempt,
            watchdog: watchdog,
            isStillActive: isStillActive,
            prepareEngineAndSession: { cycleSessionFirst in
                try self.activateAudioSessionForCaptureOnAudioQueue(
                    cycleSessionFirst: cycleSessionFirst,
                    preserveActiveTapOwnership: true
                )
            },
            reinstallTap: reinstallTapBlock,
            scheduleRetry: { nextAttempt in
                self.scheduleZeroPcmRebuildOnAudioQueue(kind: kind, owner: owner, attempt: nextAttempt)
            },
            abortStaleCapture: abortStaleBlock,
            failActiveCapture: { [weak self] detail in
                self?.failActiveCaptureOnAudioQueue(kind: kind, owner: owner, detail: detail)
            }
        )
        switch outcome {
        case .rebuilt, .abortedInactiveBeforePrepare, .abortedInactiveAfterPrepare, .abortedInactiveAfterReinstall, .abortedInactiveAfterFailure:
            break
        case .scheduledRetry(let nextAttempt, let detail):
            CAPLog.print("[StreamingSpeech] Zero-PCM AVAudioEngine rebuild attempt \(attempt) failed (\(detail)); scheduling attempt \(nextAttempt)")
            logSpeechEvent("zero_pcm_rebuild_retry kind=\(kindLabel) owner=\(owner) attempt=\(attempt) next=\(nextAttempt) category=\(SpeechLogErrorCategory.classify(detail).rawValue)")
        case .exhaustedFailed(let detail):
            CAPLog.print("[StreamingSpeech] Zero-PCM AVAudioEngine rebuild exhausted after attempt \(attempt): \(detail)")
            logSpeechEvent("zero_pcm_rebuild_exhausted kind=\(kindLabel) owner=\(owner) attempt=\(attempt) category=\(SpeechLogErrorCategory.classify(detail).rawValue)")
        }
    }

    private func emitRawPcmChunk(
        pcmBase64: String,
        level: Float,
        owner: UInt64,
        captureToken: String?,
        error: String? = nil
    ) {
        var data: [String: Any] = [
            "pcmBase64": pcmBase64,
            "level": level,
            "owner": Int(owner),
        ]
        if let captureToken, !captureToken.isEmpty {
            data["captureToken"] = captureToken
        }
        if let error, !error.isEmpty {
            data["error"] = error
        }
        notifyListeners("rawPcmChunk", data: data)
    }

    private func consumeRawPcm(_ buffer: AVAudioPCMBuffer, owner: UInt64, metricsEpoch: UInt64, converter: AVAudioConverter, mono: AVAudioFormat) {
        guard rawPcmStream.admitCallback(owner: owner) else {
            return
        }
        let samples = convertBufferTo16kHzMono(buffer, converter: converter, mono: mono)
        switch rawPcmStartupCoordinator.observeTapSamples(samples, owner: owner) {
        case .healthy:
            audioConfigRecoveryTracker.noteHealthyPcm(for: .rawPcm(owner)) { true }
            if let samples, let metric = captureStartupMetrics.noteTapSamples(samples, backend: "raw_pcm", epoch: metricsEpoch) {
                let gapText = metric.releaseGapMs.map { String(format: ", gapMs=%.1f", $0) } ?? ""
                CAPLog.print(String(
                    format: "[StreamingSpeech] startup_latency seq=%d kind=%@ backend=%@ startupMs=%.1f promptMs=%.1f%@",
                    metric.seq, metric.kind.rawValue, metric.backend, metric.startupMs, metric.excludedPromptMs, gapText
                ))
            }
        case .triggerRebuild(let attempt):
            audioConfigRecoveryTracker.noteHealthyPcm(for: .rawPcm(owner)) { false }
            scheduleZeroPcmRebuildOnAudioQueue(kind: .rawPcm, owner: owner, attempt: attempt)
        case .failExhausted(let detail):
            audioConfigRecoveryTracker.noteHealthyPcm(for: .rawPcm(owner)) { false }
            audioQueue.async { [weak self] in
                guard let self = self,
                      self.rawPcmStream.isActiveSession(owner: owner),
                      self.activeRawPcmTapOwner == owner else {
                    return
                }
                self.failActiveCaptureOnAudioQueue(kind: .rawPcm, owner: owner, detail: detail)
            }
        case .none:
            if samples != nil {
                audioConfigRecoveryTracker.noteHealthyPcm(for: .rawPcm(owner)) { false }
            }
            if let samples, let metric = captureStartupMetrics.noteTapSamples(samples, backend: "raw_pcm", epoch: metricsEpoch) {
                let gapText = metric.releaseGapMs.map { String(format: ", gapMs=%.1f", $0) } ?? ""
                CAPLog.print(String(
                    format: "[StreamingSpeech] startup_latency seq=%d kind=%@ backend=%@ startupMs=%.1f promptMs=%.1f%@",
                    metric.seq, metric.kind.rawValue, metric.backend, metric.startupMs, metric.excludedPromptMs, gapText
                ))
            }
        }
        let captureToken = rawPcmStream.captureToken(for: owner)
        rawPcmStream.finishCallback(owner: owner, samples: samples) { [weak self] chunks in
            guard let self = self else { return }
            for chunk in chunks {
                self.emitRawPcmChunk(
                    pcmBase64: chunk.pcmBase64,
                    level: chunk.level,
                    owner: owner,
                    captureToken: captureToken
                )
            }
        }
    }

    private func consume(_ buffer: AVAudioPCMBuffer, owner: UInt64, metricsEpoch: UInt64, converter: AVAudioConverter, mono: AVAudioFormat) {
        coordinator.admitAndOffer(
            owner: owner,
            onOverloadTeardown: { [weak self] in self?.endCapture(nil, expectedOwner: owner) },
            onErrorTeardown: { [weak self] in self?.endCapture(nil, expectedOwner: owner) }
        ) {
            let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 16000 / buffer.format.sampleRate) + 16)
            guard let converted = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: capacity) else { return .ignore }
            let activeConverter: AVAudioConverter
            if converter.inputFormat == buffer.format {
                activeConverter = converter
            } else if let fallback = AVAudioConverter(from: buffer.format, to: mono) {
                activeConverter = fallback
            } else {
                return .failure("Offline audio conversion failed: incompatible tap format")
            }
            var supplied = false
            var conversionError: NSError?
            activeConverter.convert(to: converted, error: &conversionError) { _, status in
                if supplied { status.pointee = .noDataNow; return nil }
                supplied = true; status.pointee = .haveData; return buffer
            }
            guard conversionError == nil, let channel = converted.floatChannelData?[0] else {
                let detail = conversionError?.localizedDescription ?? "missing converted channel data"
                return .failure("Offline audio conversion failed: \(detail)")
            }
            let samples = Array(UnsafeBufferPointer(start: channel, count: Int(converted.frameLength)))
            audioConfigRecoveryTracker.noteHealthyPcm(for: .asr(owner)) {
                !samples.isEmpty && samples.contains { abs($0) >= ZeroPcmTapWatchdog.defaultNonSilentSampleFloor }
            }
            if case .triggerRebuild(let attempt) = asrZeroWatchdog.observe(samples: samples, owner: owner) {
                scheduleZeroPcmRebuildOnAudioQueue(kind: .asr, owner: owner, attempt: attempt)
            } else if let metric = captureStartupMetrics.noteTapSamples(samples, backend: "asr", epoch: metricsEpoch) {
                let gapText = metric.releaseGapMs.map { String(format: ", gapMs=%.1f", $0) } ?? ""
                CAPLog.print(String(
                    format: "[StreamingSpeech] startup_latency seq=%d kind=%@ backend=%@ startupMs=%.1f promptMs=%.1f%@",
                    metric.seq, metric.kind.rawValue, metric.backend, metric.startupMs, metric.excludedPromptMs, gapText
                ))
                if let captureToken = asrCaptureToken(for: metricsEpoch) {
                    DispatchQueue.main.async { [weak self] in
                        self?.notifyListeners("listeningState", data: [
                            "status": "firstFrame",
                            "captureToken": captureToken,
                            "epoch": Int(metricsEpoch),
                            "hadPermissionPrompt": metric.hadPermissionPrompt,
                            "excludedPromptMs": metric.excludedPromptMs,
                        ])
                    }
                }
            }
            return .samples(samples)
        }
    }

    private final class BackgroundTaskLease {
        private let lock = NSLock()
        private var taskId: UIBackgroundTaskIdentifier = .invalid

        init(name: String) {
            dispatchPrecondition(condition: .onQueue(.main))
            var id: UIBackgroundTaskIdentifier = .invalid
            id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
                self?.end()
            }
            lock.lock()
            taskId = id
            lock.unlock()
        }

        func end() {
            lock.lock()
            let id = taskId
            taskId = .invalid
            lock.unlock()
            guard id != .invalid else { return }
            if Thread.isMainThread {
                UIApplication.shared.endBackgroundTask(id)
            } else {
                DispatchQueue.main.async {
                    UIApplication.shared.endBackgroundTask(id)
                }
            }
        }
    }

    private func handleLifecycleEventOnMain(_ event: TtsLifecycleEvent) {
        dispatchPrecondition(condition: .onQueue(.main))
        let hasRawPcm = isRawPcmCaptureActive || rawPcmStartController.hasPendingStart
        let hasActiveCapture = (activeMainOwner != 0 || startingCall != nil || coordinator.hasActiveCapture || hasRawPcm)
        let decision = TtsBackgroundLifecyclePolicy.decide(
            event: event,
            isTtsActive: isTtsPlaybackActiveOnMain,
            hasActiveCapture: hasActiveCapture,
            hasPendingInterSegmentGrace: ttsGraceTracker.isActive()
        )
        let needsBgGuard = (event == .willResignActive || event == .didEnterBackground)
            && (decision.shouldStopCapture || decision.shouldDeactivateAudioSession)
        let bgLease = needsBgGuard ? BackgroundTaskLease(name: "StreamingSpeechAudioTeardown") : nil
        if decision.shouldStopCapture {
            if hasRawPcm {
                stopRawPcmCaptureOnMain(
                    nil,
                    deactivateSession: decision.shouldDeactivateAudioSession,
                    flush: false,
                    forceTeardown: decision.shouldDeactivateAudioSession,
                    allowWarmHold: decision.shouldScheduleWarmHold
                )
            }
            if startingCall != nil {
                let message = event == .didEnterBackground
                    ? "Speech requires a foreground app"
                    : "Offline speech interrupted during startup"
                settleStartingCall(errorMessage: message)
            }
            endCapture(
                nil,
                deactivateSession: decision.shouldDeactivateAudioSession,
                forceTeardown: decision.shouldDeactivateAudioSession,
                allowWarmHold: decision.shouldScheduleWarmHold
            )
        }
        if decision.shouldStopTts {
            let stopReason: TtsPlaybackStopReason = event == .audioSessionInterruptionBegan
                ? .audioSessionInterruption
                : .explicitStop
            stopTtsPlaybackOnMain(deactivateSession: decision.shouldDeactivateAudioSession, reason: stopReason)
        } else if decision.shouldDeactivateAudioSession {
            ttsGraceTracker.clear()
            audioQueue.async { [weak self] in
                self?.cancelTtsSessionReleaseOnAudioQueue()
                self?.releasePlaybackAudioSessionOnAudioQueue()
            }
        }
        if let bgLease {
            audioQueue.async { [weak self] in
                guard let self = self else {
                    bgLease.end()
                    return
                }
                self.onAudioDeactivationSettledOnAudioQueue {
                    bgLease.end()
                }
            }
        }
    }

    @objc private func audioRouteChanged(_ notification: Notification) {
        let reasonRaw = (notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
        if reasonRaw == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
            DispatchQueue.main.async { [weak self] in
                guard let self = self,
                      TtsBackgroundLifecyclePolicy.shouldStopTtsOnRouteChange(
                        reasonRawValue: reasonRaw,
                        isTtsActive: self.isTtsPlaybackActiveOnMain,
                        hasPendingInterSegmentGrace: self.ttsGraceTracker.isActive()
                      ) else {
                    return
                }
                self.stopTtsPlaybackOnMain(deactivateSession: true, reason: .audioSessionInterruption)
            }
        }
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            let rawPcmOwner = self.rawPcmStream.activeOwner
            let asrOwner = self.activeAsrTapOwner
            let hasActive = self.tapInstalled || rawPcmOwner != 0 || asrOwner != nil
            let session = AVAudioSession.sharedInstance()
            let routeChangedFromBuiltIn = session.currentRoute.inputs.isEmpty
                || session.currentRoute.inputs.contains { $0.portType != .builtInMic }
            self.logSpeechEvent("route_change reason=\(reasonRaw) active=\(hasActive) sessionActive=\(self.audioSessionActive) cat=\(session.category.rawValue) route=\(self.describeAudioRoute(session))")
            let activeOwnerKind: AudioSessionOwnerKind = rawPcmOwner != 0
                ? .rawPcm(rawPcmOwner)
                : (asrOwner.map { .asr($0) } ?? .none)
            if self.internalCycleSettleCoordinator.handleEvent(.routeChange(owner: activeOwnerKind)) == .coalesceIntoPendingSettle {
                self.logSpeechEvent("route_change_coalesced_pending_settle reason=\(reasonRaw)")
                return
            }
            if !hasActive {
                if BuiltInMicRoutePolicy.shouldInvalidateIdleEngineOnRouteChange(
                    hasActiveTap: false,
                    reasonRawValue: reasonRaw,
                    routeChangedFromBuiltIn: routeChangedFromBuiltIn
                ) {
                    self.invalidateEngineOnAudioQueue(preserveSessionCategoryConfigured: self.audioSessionActive)
                }
                if BuiltInMicRoutePolicy.shouldReenforceOnRouteChange(
                    hasActiveCapture: false,
                    hasActiveRawPcmCapture: false,
                    audioSessionActive: self.audioSessionActive
                ), session.category == .playAndRecord {
                    self.preferBuiltInMicIfAvailable(session: session)
                }
                return
            }
            guard BuiltInMicRoutePolicy.shouldReenforceOnRouteChange(
                hasActiveCapture: self.coordinator.hasActiveCapture || asrOwner != nil,
                hasActiveRawPcmCapture: rawPcmOwner != 0,
                audioSessionActive: self.audioSessionActive
            ) else {
                return
            }
            try? self.configureAudioSessionCategoryIfNeeded(session: session)
            guard session.category == .playAndRecord else {
                return
            }
            self.preferBuiltInMicIfAvailable(session: session)
            guard let activeEngine = self.engine else {
                _ = self.recoverActiveCaptureOnAudioQueue(source: "routeChangeMissingEngine(reason=\(reasonRaw))")
                return
            }
            let currentFormat = activeEngine.inputNode.outputFormat(forBus: 0)
            let currentInputUid = session.currentRoute.inputs.first?.uid
            let inputPortChanged = BuiltInMicRoutePolicy.didInputPortChange(
                cachedInputUid: self.cachedInputPortUid,
                currentInputUid: currentInputUid
            )
            guard BuiltInMicRoutePolicy.shouldRestartActiveTapOnRouteChange(
                hasActiveTap: hasActive,
                reasonRawValue: reasonRaw,
                routeChangedFromBuiltIn: routeChangedFromBuiltIn,
                formatChanged: currentFormat != self.cachedInputFormat,
                engineRunning: activeEngine.isRunning,
                inputPortChanged: inputPortChanged
            ) else {
                return
            }
            _ = self.recoverActiveCaptureOnAudioQueue(source: "routeChange(reason=\(reasonRaw))")
        }
    }

    @objc private func interrupted(_ notification: Notification) {
        let event: TtsLifecycleEvent
        if notification.name == UIApplication.willResignActiveNotification {
            coordinator.setBackgrounded(true)
            event = .willResignActive
        } else if notification.name == AVAudioSession.interruptionNotification {
            guard let value = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: value) else { return }
            switch type {
            case .began:
                event = .audioSessionInterruptionBegan
            case .ended:
                event = .audioSessionInterruptionEnded
            @unknown default:
                return
            }
            logSpeechEvent("audio_interruption type=\(type == .began ? "began" : "ended")")
            audioQueue.async { [weak self] in
                guard let self = self else { return }
                if type == .began {
                    _ = self.internalCycleSettleCoordinator.handleEvent(.background)
                }
                if !self.tapInstalled {
                    self.invalidateEngineOnAudioQueue()
                } else {
                    self.engineMarkedStale = true
                }
            }
        } else {
            return
        }
        DispatchQueue.main.async {
            self.handleLifecycleEventOnMain(event)
        }
    }
    @objc private func didEnterBackground(_ notification: Notification) {
        coordinator.setBackgrounded(true)
        logSpeechEvent("app_did_enter_background")
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            _ = self.internalCycleSettleCoordinator.handleEvent(.background)
            if !self.tapInstalled {
                self.invalidateEngineOnAudioQueue()
            } else {
                self.engineMarkedStale = true
            }
        }
        DispatchQueue.main.async {
            self.handleLifecycleEventOnMain(.didEnterBackground)
        }
    }
    @objc private func engineConfigurationChanged(_ notification: Notification) {
        let notifiedEngine = notification.object as? AVAudioEngine
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            let notifiedMatches = self.engine != nil && (notifiedEngine == nil || notifiedEngine === self.engine)
            let hasActiveCapture = self.tapInstalled || self.activeAsrTapOwner != nil || self.activeRawPcmTapOwner != nil
            let isBackgrounded = self.coordinator.isBackgroundedNow()
            let sessionOwner = self.sessionHardwareOwnerOnAudioQueue
            let action = AudioConfigurationChangePolicy.decide(
                notifiedEngineMatchesActive: notifiedMatches,
                hasActiveCapture: hasActiveCapture,
                isBackgrounded: isBackgrounded,
                sessionHardwareOwner: sessionOwner
            )
            let session = AVAudioSession.sharedInstance()
            self.logSpeechEvent("engine_config_changed matches=\(notifiedMatches) activeCapture=\(hasActiveCapture) bg=\(isBackgrounded) action=\(action) route=\(self.describeAudioRoute(session))")
            switch action {
            case .ignoreStaleEngine:
                return
            case .deactivateIdleSession(let preserveTts):
                self.cancelWarmHoldDeactivationOnAudioQueue()
                self.invalidateEngineOnAudioQueue(preserveSessionCategoryConfigured: preserveTts && self.audioSessionActive)
                if !preserveTts {
                    self.cancelTtsSessionReleaseOnAudioQueue()
                    self.deactivateAudioSessionOnAudioQueue()
                }
            case .teardownForBackground:
                self.cancelWarmHoldDeactivationOnAudioQueue()
                self.cancelTtsSessionReleaseOnAudioQueue()
                self.invalidateEngineOnAudioQueue()
                self.deactivateAudioSessionOnAudioQueue()
                DispatchQueue.main.async {
                    if self.isRawPcmCaptureActive || self.rawPcmStartController.hasPendingStart {
                        self.stopRawPcmCaptureOnMain(nil, deactivateSession: true, flush: false, forceTeardown: true)
                    }
                    if self.startingCall != nil {
                        self.settleStartingCall(errorMessage: "Offline speech interrupted by audio configuration change")
                    }
                    if self.activeMainOwner != 0 {
                        self.endCapture(nil, deactivateSession: true, forceTeardown: true)
                    }
                }
            case .recoverActiveCapture:
                _ = self.recoverActiveCaptureOnAudioQueue(source: "engineConfigurationChanged")
            }
        }
    }
    @objc private func didBecomeActive(_ notification: Notification) {
        coordinator.setBackgrounded(false)
        coordinator.worker.async { [weak self] in
            guard let self = self else { return }
            self.metalCacheClearGate.flushPendingIfPossible { [weak self] in
                guard let self = self else { return false }
                return !self.coordinator.isBackgroundedNow() && !self.coordinator.hasActiveCapture
            }
        }
        SharedSpeechRecognizerStore.shared.verifyLocalModelsIfPresent()
    }
    @objc public func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.logSpeechEvent("stop_call activeOwner=\(self.activeMainOwner) starting=\(self.startingCall != nil)")
            let hasCaptureToStop =
                self.activeMainOwner != 0
                || self.startingCall != nil
                || self.coordinator.hasActiveCapture
            if !hasCaptureToStop && (self.isTtsPlaybackActiveOnMain || self.ttsGraceTracker.isActive()) {
                call.resolve()
                return
            }
            // Destroy recording engine and deactivate AVAudioSession immediately on stop/send/cancel.
            self.endCapture(call, deactivateSession: true, forceTeardown: true, allowWarmHold: false)
        }
    }
    // Capture teardown dispatches CoreAudio/AVAudioSession work off main onto audioQueue;
    // serial decoder flush still precedes .stopped emission and stop() resolution.
    private func endCapture(
        _ call: CAPPluginCall?,
        deactivateSession: Bool = true,
        forceTeardown: Bool = false,
        allowWarmHold: Bool = true,
        expectedOwner: UInt64? = nil,
        onFinished: (() -> Void)? = nil
    ) {
        if let expectedOwner, activeMainOwner != 0, activeMainOwner != expectedOwner {
            onFinished?()
            return
        }
        cancelWarmupWatchdog()
        let capturedAsrOwner: UInt64
        if let expectedOwner {
            capturedAsrOwner = activeMainOwner == expectedOwner ? expectedOwner : 0
        } else {
            capturedAsrOwner = activeMainOwner
        }
        let capturedMetricsEpoch = currentAudioOwnerEpochSnapshot()
        logSpeechEvent("end_capture owner=\(capturedAsrOwner) activeOwner=\(activeMainOwner) deactivate=\(deactivateSession) force=\(forceTeardown) warmHold=\(allowWarmHold)")
        if expectedOwner == nil || activeMainOwner == expectedOwner {
            activeMainOwner = 0
        }
        if !isRawPcmCaptureActive && !rawPcmStartController.hasPendingStart {
            SharedSpeechRecognizerStore.shared.setPhoneCaptureActive(false)
        }
        let completion: ((String?) -> Void)? = (call != nil || onFinished != nil)
            ? { errorMsg in
                if let call {
                    if let errorMsg = errorMsg { call.reject(errorMsg) }
                    else { call.resolve() }
                }
                onFinished?()
            }
            : nil
        coordinator.endCapture(
            stopCompletion: completion,
            stopAudio: {
                audioQueue.async { [weak self] in
                    guard let self = self else { return }
                    guard AudioCaptureTeardownPolicy.shouldStopCaptureAudioForAsr(
                        capturedAsrOwner: capturedAsrOwner,
                        sessionOwner: self.sessionHardwareOwnerOnAudioQueue,
                        activeAsrTapOwner: self.activeAsrTapOwner,
                        activeRawPcmTapOwner: self.activeRawPcmTapOwner,
                        isRawPcmCaptureActive: self.isRawPcmCaptureActive,
                        hasPendingRawPcmStart: self.rawPcmStartController.hasPendingStart,
                        pendingTtsHandoffEpoch: self.pendingTtsHandoffEpochSnapshot(),
                        capturedMetricsEpoch: capturedMetricsEpoch,
                        sessionHardwareEpoch: self.sessionHardwareOwnerEpochOnAudioQueue
                    ) else {
                        return
                    }
                    self.clearPendingTtsHandoff(ifEpochAtMost: capturedMetricsEpoch)
                    self.stopCaptureAudioOnAudioQueue(
                        deactivateSession: deactivateSession,
                        forceTeardown: forceTeardown,
                        allowWarmHold: allowWarmHold,
                        metricsEpoch: capturedMetricsEpoch
                    )
                }
            }
        )
        coordinator.worker.async { [weak self] in
            self?.recognizer?.model.clearInferenceCaches()
            let gate = self?.metalCacheClearGate ?? MetalCacheClearGate.shared
            gate.clearOrDefer { [weak self] in
                guard let self = self else { return false }
                return !self.coordinator.isBackgroundedNow()
            }
        }
    }

    // MARK: - System Text-to-Speech (AVSpeechSynthesizer)

    static func mapTtsSpeechRate(_ rate: Double?) -> Float {
        let minRate = AVSpeechUtteranceMinimumSpeechRate
        let defaultRate = AVSpeechUtteranceDefaultSpeechRate
        let maxRate = AVSpeechUtteranceMaximumSpeechRate
        let raw = rate ?? 1.0
        let multiplier = raw.isFinite ? min(2.0, max(0.5, raw)) : 1.0
        if multiplier <= 1.0 {
            let scaled = minRate + (defaultRate - minRate) * Float(multiplier)
            return min(maxRate, max(minRate, scaled))
        }
        let scaled = defaultRate + (maxRate - defaultRate) * Float(multiplier - 1.0)
        return min(maxRate, max(minRate, scaled))
    }

    static func normalizeBcp47LanguageTag(_ lang: String?) -> String? {
        TtsVoiceSelector.normalizeBcp47LanguageTag(lang)
    }

    private static func makeVoiceCandidate(_ voice: AVSpeechSynthesisVoice) -> TtsVoiceCandidate {
        let tier: TtsVoiceCandidate.QualityTier
        if #available(iOS 16.0, macOS 13.0, *), voice.quality == .premium {
            tier = .premium
        } else if voice.quality == .enhanced {
            tier = .enhanced
        } else {
            tier = .standard
        }
        let isNovelty: Bool
        if #available(iOS 17.0, macOS 14.0, *) {
            isNovelty = voice.voiceTraits.contains(.isNoveltyVoice)
        } else {
            isNovelty = false
        }
        return TtsVoiceCandidate(
            identifier: voice.identifier,
            name: voice.name,
            language: voice.language,
            quality: tier,
            isNoveltyVoice: isNovelty
        )
    }

    static func selectTtsVoice(
        for lang: String?,
        from voices: [AVSpeechSynthesisVoice] = AVSpeechSynthesisVoice.speechVoices()
    ) -> AVSpeechSynthesisVoice? {
        guard let normalized = normalizeBcp47LanguageTag(lang) else {
            return nil
        }
        let candidates = voices.map(makeVoiceCandidate)
        if let index = TtsVoiceSelector.selectIndex(for: normalized, from: candidates) {
            return voices[index]
        }
        return AVSpeechSynthesisVoice(language: normalized)
    }

    private func ensureSpeechSynthesizerOnMain() -> AVSpeechSynthesizer {
        dispatchPrecondition(condition: .onQueue(.main))
        if let existing = speechSynthesizer {
            return existing
        }
        let created = AVSpeechSynthesizer()
        created.delegate = self
        speechSynthesizer = created
        return created
    }

    private func configurePlaybackAudioSessionOnAudioQueue() throws {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        internalCycleSettleCoordinator.cancel()
        cancelWarmHoldDeactivationOnAudioQueue()
        cancelTtsSessionReleaseOnAudioQueue()
        invalidateEngineOnAudioQueue()
        audioSessionCategoryConfigured = false
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .default, options: [])
        try session.setActive(true)
        sessionHardwareOwnerOnAudioQueue = .tts
        sessionHardwareOwnerEpochOnAudioQueue = currentAudioOwnerEpochSnapshot()
        markAudioSessionActivatedOnAudioQueue()
    }

    private func cancelTtsSessionReleaseOnAudioQueue() {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        ttsSessionReleaseGeneration &+= 1
        ttsSessionReleaseWorkItem?.cancel()
        ttsSessionReleaseWorkItem = nil
    }

    private func releasePlaybackAudioSessionOnAudioQueue() {
        dispatchPrecondition(condition: .onQueue(audioQueue))
        internalCycleSettleCoordinator.cancel()
        guard !tapInstalled else {
            audioSessionCoordinator.flushSettledWaiters()
            return
        }
        cancelWarmHoldDeactivationOnAudioQueue()
        invalidateEngineOnAudioQueue()
        deactivateAudioSessionOnAudioQueue()
    }

    private static func normalizeExternalUtteranceId(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func emitTtsStateOnMain(
        status: String,
        playbackId: String? = nil,
        utteranceId: String? = nil,
        message: String? = nil,
        reason: String? = nil
    ) {
        dispatchPrecondition(condition: .onQueue(.main))
        var payload: [String: Any] = ["status": status]
        if let playbackId {
            payload["playbackId"] = playbackId
        }
        if let utteranceId {
            payload["utteranceId"] = utteranceId
        }
        if let message {
            payload["message"] = message
        }
        if let reason {
            payload["reason"] = reason
        }
        notifyListeners("ttsState", data: payload)
    }

    private func scheduleTtsSessionRelease(
        reason: TtsPlaybackStopReason,
        externalPlaybackId: String? = nil,
        externalUtteranceId: String? = nil
    ) {
        dispatchPrecondition(condition: .onQueue(.main))
        let decision = TtsAudioSessionReleasePolicy.decide(reason: reason)
        let graceToken: UInt64?
        switch decision {
        case .releaseImmediately:
            ttsGraceTracker.clear()
            graceToken = nil
        case .deferRelease(let delaySeconds):
            graceToken = ttsGraceTracker.arm(
                graceSeconds: delaySeconds,
                externalPlaybackId: externalPlaybackId,
                externalUtteranceId: externalUtteranceId
            )
        }
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            switch decision {
            case .releaseImmediately:
                self.cancelTtsSessionReleaseOnAudioQueue()
                self.releasePlaybackAudioSessionOnAudioQueue()
            case .deferRelease(let delaySeconds):
                self.cancelTtsSessionReleaseOnAudioQueue()
                let queueToken = self.ttsSessionReleaseGeneration
                let expectedGraceToken = graceToken
                let work = DispatchWorkItem { [weak self] in
                    guard let self = self else { return }
                    dispatchPrecondition(condition: .onQueue(self.audioQueue))
                    guard self.ttsSessionReleaseGeneration == queueToken else { return }
                    self.ttsSessionReleaseWorkItem = nil
                    self.releasePlaybackAudioSessionOnAudioQueue()
                    if let expectedGraceToken {
                        DispatchQueue.main.async { [weak self] in
                            _ = self?.ttsGraceTracker.expireIfMatching(token: expectedGraceToken)
                        }
                    }
                }
                self.ttsSessionReleaseWorkItem = work
                self.audioQueue.asyncAfter(deadline: .now() + delaySeconds, execute: work)
            }
        }
    }

    private func stopActiveTtsEnginesOnMain() {
        dispatchPrecondition(condition: .onQueue(.main))
        if let synth = speechSynthesizer, synth.isSpeaking || synth.isPaused {
            synth.stopSpeaking(at: .immediate)
        }
        if let player = audioPlayer {
            audioPlayer = nil
            audioPlayerUtteranceId = nil
            audioPlayerExternalPlaybackId = nil
            audioPlayerExternalUtteranceId = nil
            player.delegate = nil
            if player.isPlaying {
                player.stop()
            }
        }
    }

    private func prepareForNewTtsPlaybackOnMain(
        externalPlaybackId: String?,
        externalUtteranceId: String?
    ) -> UInt64 {
        dispatchPrecondition(condition: .onQueue(.main))
        if isRawPcmCaptureActive || rawPcmStartController.hasPendingStart {
            stopRawPcmCaptureOnMain(nil, deactivateSession: true, flush: false, forceTeardown: true)
        }
        if activeMainOwner != 0 || startingCall != nil {
            settleStartingCall(errorMessage: "Speech recognition stopped for TTS playback")
            endCapture(nil, deactivateSession: true, forceTeardown: true)
        }
        ttsGraceTracker.clear()
        clearPendingTtsHandoff()
        advanceAudioOwnerEpoch()
        ttsUtteranceId &+= 1
        ttsExternalPlaybackId = externalPlaybackId
        ttsExternalUtteranceId = externalUtteranceId
        ttsUtteranceMap.removeAll()
        ttsUtterancePlaybackMap.removeAll()
        ttsUtteranceExternalMap.removeAll()
        ttsPreparingPlayback = true
        ttsSpeaking = false
        stopActiveTtsEnginesOnMain()
        return ttsUtteranceId
    }

    private func runOnPlaybackSessionMain(
        requestId: UInt64,
        externalPlaybackId: String?,
        externalUtteranceId: String?,
        sessionErrorPrefix: String,
        call: CAPPluginCall,
        onReadyOnMain: @escaping () -> Void
    ) {
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                try self.configurePlaybackAudioSessionOnAudioQueue()
            } catch {
                self.releasePlaybackAudioSessionOnAudioQueue()
                DispatchQueue.main.async {
                    if self.ttsUtteranceId == requestId {
                        self.ttsPreparingPlayback = false
                        self.ttsSpeaking = false
                        self.ttsExternalPlaybackId = nil
                        self.ttsExternalUtteranceId = nil
                        self.emitTtsStateOnMain(
                            status: "error",
                            playbackId: externalPlaybackId,
                            utteranceId: externalUtteranceId,
                            message: error.localizedDescription
                        )
                        call.reject(sessionErrorPrefix, nil, error)
                    } else {
                        call.resolve()
                    }
                }
                return
            }

            DispatchQueue.main.async {
                guard self.ttsUtteranceId == requestId else {
                    call.resolve()
                    return
                }
                onReadyOnMain()
            }
        }
    }

    private func stopTtsPlaybackOnMain(deactivateSession: Bool, reason: TtsPlaybackStopReason = .explicitStop) {
        dispatchPrecondition(condition: .onQueue(.main))
        let wasActiveOrGrace = isTtsPlaybackActiveOnMain || ttsGraceTracker.isActive()
        let stoppedPlaybackId = ttsExternalPlaybackId ?? ttsGraceTracker.externalPlaybackId
        let stoppedExternalId = ttsExternalUtteranceId ?? ttsGraceTracker.externalUtteranceId
        if reason == .audioSessionInterruption {
            ttsInterruptionGuard.markInterrupted(playbackId: stoppedPlaybackId)
        }
        ttsGraceTracker.clear()
        if deactivateSession {
            clearPendingTtsHandoff()
        }
        advanceAudioOwnerEpoch()
        ttsUtteranceId &+= 1
        ttsExternalPlaybackId = nil
        ttsExternalUtteranceId = nil
        ttsUtteranceMap.removeAll()
        ttsUtterancePlaybackMap.removeAll()
        ttsUtteranceExternalMap.removeAll()
        ttsPreparingPlayback = false
        ttsSpeaking = false
        stopActiveTtsEnginesOnMain()
        if wasActiveOrGrace {
            emitTtsStateOnMain(
                status: "stopped",
                playbackId: stoppedPlaybackId,
                utteranceId: stoppedExternalId,
                reason: reason == .audioSessionInterruption ? "interrupted" : nil
            )
        }
        if deactivateSession {
            scheduleTtsSessionRelease(reason: .explicitStop)
        } else {
            audioQueue.async { [weak self] in
                guard let self = self else { return }
                self.cancelTtsSessionReleaseOnAudioQueue()
                self.invalidateEngineOnAudioQueue()
            }
        }
    }

    @objc public func speak(_ call: CAPPluginCall) {
        let trimmed = call.getString("text")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else {
            call.reject("TTS text is required")
            return
        }
        let lang = Self.normalizeBcp47LanguageTag(call.getString("lang"))
        let rate = call.getDouble("rate")
        let externalPlaybackId = Self.normalizeExternalUtteranceId(call.getString("playbackId"))
        let externalUtteranceId = Self.normalizeExternalUtteranceId(call.getString("utteranceId"))

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("TTS plugin unavailable")
                return
            }
            guard self.ttsInterruptionGuard.admitStart(playbackId: externalPlaybackId) else {
                call.reject("TTS playback interrupted")
                return
            }
            let requestId = self.prepareForNewTtsPlaybackOnMain(
                externalPlaybackId: externalPlaybackId,
                externalUtteranceId: externalUtteranceId
            )
            self.runOnPlaybackSessionMain(
                requestId: requestId,
                externalPlaybackId: externalPlaybackId,
                externalUtteranceId: externalUtteranceId,
                sessionErrorPrefix: "System TTS audio session failed",
                call: call
            ) {
                let synth = self.ensureSpeechSynthesizerOnMain()
                if synth.isSpeaking || synth.isPaused {
                    synth.stopSpeaking(at: .immediate)
                }
                let utterance = AVSpeechUtterance(string: trimmed)
                utterance.rate = Self.mapTtsSpeechRate(rate)
                utterance.postUtteranceDelay = 0.12
                if let voice = Self.selectTtsVoice(for: lang) {
                    utterance.voice = voice
                }
                self.ttsUtteranceMap[ObjectIdentifier(utterance)] = requestId
                if let externalPlaybackId {
                    self.ttsUtterancePlaybackMap[ObjectIdentifier(utterance)] = externalPlaybackId
                }
                if let externalUtteranceId {
                    self.ttsUtteranceExternalMap[ObjectIdentifier(utterance)] = externalUtteranceId
                }
                self.ttsPreparingPlayback = false
                self.ttsSpeaking = true
                synth.speak(utterance)
                call.resolve()
            }
        }
    }

    @objc public func playAudio(_ call: CAPPluginCall) {
        let _ = call.getString("mimeType")
        let externalPlaybackId = Self.normalizeExternalUtteranceId(call.getString("playbackId"))
        let externalUtteranceId = Self.normalizeExternalUtteranceId(call.getString("utteranceId"))
        let audioData: Data
        switch TtsAudioPayloadValidator.decodeBase64Audio(call.getString("data")) {
        case .success(let decoded):
            audioData = decoded
        case .failure(let validationError):
            call.reject(validationError.message)
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("TTS plugin unavailable")
                return
            }
            guard self.ttsInterruptionGuard.admitStart(playbackId: externalPlaybackId) else {
                call.reject("TTS playback interrupted")
                return
            }
            let requestId = self.prepareForNewTtsPlaybackOnMain(
                externalPlaybackId: externalPlaybackId,
                externalUtteranceId: externalUtteranceId
            )
            self.runOnPlaybackSessionMain(
                requestId: requestId,
                externalPlaybackId: externalPlaybackId,
                externalUtteranceId: externalUtteranceId,
                sessionErrorPrefix: "Server TTS audio session failed",
                call: call
            ) {
                do {
                    let player = try AVAudioPlayer(data: audioData)
                    player.delegate = self
                    guard player.prepareToPlay(), player.play() else {
                        throw NSError(
                            domain: "StreamingSpeechPlugin",
                            code: -1,
                            userInfo: [NSLocalizedDescriptionKey: "Failed to start audio playback"]
                        )
                    }
                    self.audioPlayer = player
                    self.audioPlayerUtteranceId = requestId
                    self.audioPlayerExternalPlaybackId = externalPlaybackId
                    self.audioPlayerExternalUtteranceId = externalUtteranceId
                    self.ttsPreparingPlayback = false
                    self.ttsSpeaking = true
                    self.emitTtsStateOnMain(
                        status: "started",
                        playbackId: externalPlaybackId,
                        utteranceId: externalUtteranceId
                    )
                    call.resolve()
                } catch {
                    self.audioPlayer = nil
                    self.audioPlayerUtteranceId = nil
                    self.audioPlayerExternalPlaybackId = nil
                    self.audioPlayerExternalUtteranceId = nil
                    self.ttsPreparingPlayback = false
                    self.ttsSpeaking = false
                    self.ttsExternalPlaybackId = nil
                    self.ttsExternalUtteranceId = nil
                    self.emitTtsStateOnMain(
                        status: "error",
                        playbackId: externalPlaybackId,
                        utteranceId: externalUtteranceId,
                        message: error.localizedDescription
                    )
                    self.scheduleTtsSessionRelease(reason: .playbackError)
                    call.reject("Server TTS audio playback failed", nil, error)
                }
            }
        }
    }

    @objc public func stopSpeaking(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.stopTtsPlaybackOnMain(deactivateSession: true, reason: .explicitStop)
            call.resolve()
        }
    }

    @objc public func isSpeaking(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            let speaking = (self?.ttsSpeaking ?? false)
                || (self?.speechSynthesizer?.isSpeaking ?? false)
                || (self?.audioPlayer?.isPlaying ?? false)
            call.resolve(["speaking": speaking])
        }
    }

    static func ttsVoiceQualityLabel(_ quality: AVSpeechSynthesisVoiceQuality) -> String {
        if #available(iOS 16.0, macOS 13.0, *) {
            if quality == .premium {
                return "premium"
            }
        }
        if quality == .enhanced {
            return "enhanced"
        }
        return "default"
    }

    @objc public func getTtsVoiceQuality(_ call: CAPPluginCall) {
        let requested = Self.normalizeBcp47LanguageTag(call.getString("lang"))
            ?? Self.normalizeBcp47LanguageTag(Locale.preferredLanguages.first)
            ?? "en-US"
        guard let voice = Self.selectTtsVoice(for: requested) else {
            call.resolve(["quality": "unavailable", "language": requested])
            return
        }
        call.resolve([
            "quality": Self.ttsVoiceQualityLabel(voice.quality),
            "language": voice.language,
            "voiceName": voice.name,
            "voiceIdentifier": voice.identifier,
        ])
    }

    @objc public func performHaptic(_ call: CAPPluginCall) {
        let style = call.getString("style") ?? "medium"
        #if canImport(UIKit)
        DispatchQueue.main.async {
            switch style {
            case "selection":
                let generator = UISelectionFeedbackGenerator()
                generator.prepare()
                generator.selectionChanged()
            case "light":
                let generator = UIImpactFeedbackGenerator(style: .light)
                generator.prepare()
                generator.impactOccurred()
            case "success":
                let generator = UINotificationFeedbackGenerator()
                generator.prepare()
                generator.notificationOccurred(.success)
            case "warning":
                let generator = UINotificationFeedbackGenerator()
                generator.prepare()
                generator.notificationOccurred(.warning)
            default:
                let generator = UIImpactFeedbackGenerator(style: .medium)
                generator.prepare()
                generator.impactOccurred()
            }
            call.resolve()
        }
        #else
        call.resolve()
        #endif
    }

    @objc public func openTtsSettings(_ call: CAPPluginCall) {
        #if canImport(UIKit)
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else {
                call.resolve(["opened": false])
                return
            }
            UIApplication.shared.open(url, options: [:]) { opened in
                call.resolve(["opened": opened])
            }
        }
        #else
        call.resolve(["opened": false])
        #endif
    }

    private func handleUtteranceFinishedOnMain(_ utterance: AVSpeechUtterance, reason: TtsPlaybackStopReason) {
        dispatchPrecondition(condition: .onQueue(.main))
        let key = ObjectIdentifier(utterance)
        let owner = ttsUtteranceMap.removeValue(forKey: key)
        let externalPlaybackId = ttsUtterancePlaybackMap.removeValue(forKey: key)
        let externalId = ttsUtteranceExternalMap.removeValue(forKey: key)
        guard owner == ttsUtteranceId else { return }
        ttsSpeaking = false
        ttsExternalPlaybackId = nil
        ttsExternalUtteranceId = nil
        emitTtsStateOnMain(status: "stopped", playbackId: externalPlaybackId, utteranceId: externalId)
        scheduleTtsSessionRelease(
            reason: reason,
            externalPlaybackId: externalPlaybackId,
            externalUtteranceId: externalId
        )
    }

    private func handleAudioPlayerFinishedOnMain(_ player: AVAudioPlayer, successfully flag: Bool, error: Error?) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard audioPlayer === player, audioPlayerUtteranceId == ttsUtteranceId else { return }
        let externalPlaybackId = audioPlayerExternalPlaybackId
        let externalId = audioPlayerExternalUtteranceId
        audioPlayer = nil
        audioPlayerUtteranceId = nil
        audioPlayerExternalPlaybackId = nil
        audioPlayerExternalUtteranceId = nil
        ttsExternalPlaybackId = nil
        ttsExternalUtteranceId = nil
        player.delegate = nil
        ttsSpeaking = false
        ttsPreparingPlayback = false
        if flag && error == nil {
            emitTtsStateOnMain(status: "stopped", playbackId: externalPlaybackId, utteranceId: externalId)
            scheduleTtsSessionRelease(
                reason: .naturalFinish,
                externalPlaybackId: externalPlaybackId,
                externalUtteranceId: externalId
            )
        } else {
            let message = error?.localizedDescription ?? "Server TTS audio playback failed"
            emitTtsStateOnMain(
                status: "error",
                playbackId: externalPlaybackId,
                utteranceId: externalId,
                message: message
            )
            scheduleTtsSessionRelease(reason: .playbackError)
        }
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            let key = ObjectIdentifier(utterance)
            guard let self = self,
                  self.ttsUtteranceMap[key] == self.ttsUtteranceId else { return }
            self.ttsSpeaking = true
            self.emitTtsStateOnMain(
                status: "started",
                playbackId: self.ttsUtterancePlaybackMap[key],
                utteranceId: self.ttsUtteranceExternalMap[key]
            )
        }
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            self?.handleUtteranceFinishedOnMain(utterance, reason: .naturalFinish)
        }
    }

    public func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            self?.handleUtteranceFinishedOnMain(utterance, reason: .cancelled)
        }
    }

    public func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        DispatchQueue.main.async { [weak self] in
            self?.handleAudioPlayerFinishedOnMain(player, successfully: flag, error: nil)
        }
    }

    public func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        DispatchQueue.main.async { [weak self] in
            self?.handleAudioPlayerFinishedOnMain(player, successfully: false, error: error)
        }
    }
}

// MARK: - Shared Recognizer Store & Watch External ASR Bridge

final class SharedSpeechRecognizerStore {
    static let shared = SharedSpeechRecognizerStore()
    private let lock = NSLock()
    private let downloader: IosSpeechModelDownloader
    private let bundleResourceURL: URL?
    private let fileManager: FileManager
    private var cachedRecognizer: SpeechRecognizer?
    private var phoneCaptureActive = false
    private let metalCacheClearGate: MetalCacheClearGate

    init(
        downloader: IosSpeechModelDownloader = .shared,
        bundleResourceURL: URL? = Bundle.module.resourceURL,
        fileManager: FileManager = .default,
        metalCacheClearGate: MetalCacheClearGate = .shared
    ) {
        self.downloader = downloader
        self.bundleResourceURL = bundleResourceURL
        self.fileManager = fileManager
        self.metalCacheClearGate = metalCacheClearGate
    }

    static func directoryContainsRequiredModelFiles(_ root: URL, fileManager: FileManager = .default) -> Bool {
        ["config.json", "model.safetensors", "vocab.json", "merges.txt", "tokenizer_config.json", "hotwords.txt"].allSatisfy {
            fileManager.isReadableFile(atPath: root.appendingPathComponent($0).path)
        }
    }

    var bundledModelRoot: URL? {
        guard let root = bundleResourceURL?.appendingPathComponent("ios-models", isDirectory: true),
              Self.directoryContainsRequiredModelFiles(root, fileManager: fileManager) else {
            return nil
        }
        return root
    }

    var modelRoot: URL? {
        if let verifiedRoot = downloader.verifiedModelRoot {
            return verifiedRoot
        }
        return bundledModelRoot
    }

    var hasRequiredModelFiles: Bool {
        guard let root = modelRoot else { return false }
        return Self.directoryContainsRequiredModelFiles(root, fileManager: fileManager)
    }

    var modelAvailable: Bool {
        SpeechRecognizer.isMetalSupported && hasRequiredModelFiles
    }

    var downloadStatus: IosSpeechDownloadStatus {
        if hasRequiredModelFiles { return .ready }
        return downloader.status
    }

    func verifyLocalModelsIfPresent(completion: ((Bool) -> Void)? = nil) {
        if bundledModelRoot != nil {
            completion?(true)
            return
        }
        downloader.verifyExistingLocalModelsIfPresent(completion: completion)
    }

    func ensureBackgroundModelDownloadIfNeeded(allowCellular: Bool = false, completion: ((Bool) -> Void)? = nil) {
        if bundledModelRoot != nil {
            completion?(true)
            return
        }
        downloader.ensureDownloadedIfNeeded(allowCellular: allowCellular, completion: completion)
    }

    func addStatusObserver(_ observer: @escaping ([String: Any]) -> Void) {
        downloader.addStatusObserver { [weak self] snapshot in
            guard let self else { return }
            observer(self.formatOfflineModelStatusDictionary(snapshot))
        }
    }

    func offlineModelStatusDictionary() -> [String: Any] {
        formatOfflineModelStatusDictionary(downloader.statusSnapshot())
    }

    func startManualDownload(allowCellular: Bool, completion: @escaping ([String: Any]) -> Void) {
        if bundledModelRoot != nil || !SpeechRecognizer.isMetalSupported {
            completion([
                "started": false,
                "requiresCellularConfirmation": false,
                "status": offlineModelStatusDictionary(),
            ])
            return
        }
        downloader.startDownload(allowCellular: allowCellular) { [weak self] result in
            guard let self else {
                completion(["started": false, "requiresCellularConfirmation": false])
                return
            }
            completion([
                "started": result.started,
                "requiresCellularConfirmation": result.requiresCellularConfirmation,
                "status": self.formatOfflineModelStatusDictionary(result.snapshot),
            ])
        }
    }

    func cancelManualDownload() -> [String: Any] {
        let cancelled = downloader.cancelDownload()
        return [
            "cancelled": cancelled,
            "status": offlineModelStatusDictionary(),
        ]
    }

    func deleteDownloadedModels(
        canRunMetal: @escaping () -> Bool = { true },
        completion: @escaping ([String: Any]) -> Void
    ) {
        clearRecognizer(canRunMetal: canRunMetal)
        downloader.deleteDownloadedModels { [weak self] in
            guard let self else {
                completion(["deleted": true])
                return
            }
            completion([
                "deleted": true,
                "status": self.offlineModelStatusDictionary(),
            ])
        }
    }

    func clearSwiftInferenceCaches() {
        lock.lock()
        let existing = cachedRecognizer
        lock.unlock()
        existing?.model.clearInferenceCaches()
    }

    func clearRecognizer(canRunMetal: @escaping () -> Bool = { true }) {
        lock.lock()
        let existing = cachedRecognizer
        cachedRecognizer = nil
        lock.unlock()
        existing?.model.clearInferenceCaches()
        metalCacheClearGate.clearOrDefer(canRunMetal: canRunMetal)
    }

    private func formatOfflineModelStatusDictionary(_ snapshot: IosSpeechModelStatusSnapshot) -> [String: Any] {
        let bundled = bundledModelRoot != nil
        var dict: [String: Any] = [
            "status": bundled ? "ready" : snapshot.statusString,
            "progress": bundled ? 1.0 : snapshot.progress,
            "downloadedBytes": bundled ? snapshot.totalBytes : snapshot.downloadedBytes,
            "totalBytes": snapshot.totalBytes,
            "allowCellular": snapshot.allowCellular,
            "networkType": snapshot.networkStatus.networkType.rawValue,
            "requiresCellularConfirmation": snapshot.requiresCellularConfirmation,
            "supported": SpeechRecognizer.isMetalSupported,
            "bundled": bundled,
        ]
        if !bundled, let err = snapshot.errorMessage, !err.isEmpty {
            dict["error"] = err
        }
        return dict
    }

    func ensureRecognizer() -> SpeechRecognizer? {
        lock.lock(); defer { lock.unlock() }
        if let existing = cachedRecognizer { return existing }
        guard modelAvailable, let root = modelRoot else { return nil }
        if root != bundledModelRoot && !downloader.verifyAssetsOnDisk(at: root) {
            return nil
        }
        if !Self.directoryContainsRequiredModelFiles(root, fileManager: fileManager) {
            return nil
        }
        guard let created = SpeechRecognizer(root: root) else { return nil }
        cachedRecognizer = created
        return created
    }

    func clearInferenceCaches(canRunMetal: @escaping () -> Bool = { true }) {
        clearSwiftInferenceCaches()
        metalCacheClearGate.clearOrDefer(canRunMetal: canRunMetal)
    }

    @discardableResult
    func releaseIdleRecognizerIfPossible(
        hasActiveCapture: Bool,
        hasActiveExternalStream: Bool,
        clearPluginRecognizer: () -> Void,
        canRunMetal: @escaping () -> Bool = { true }
    ) -> Bool {
        guard !hasActiveCapture && !hasActiveExternalStream else { return false }
        clearPluginRecognizer()
        clearRecognizer(canRunMetal: canRunMetal)
        return true
    }

    @discardableResult
    func handleMemoryWarning(
        hasActiveCapture: Bool,
        hasActiveExternalStream: Bool,
        clearPluginRecognizer: () -> Void,
        canRunMetal: @escaping () -> Bool = { true }
    ) -> Bool {
        if !hasActiveCapture && !hasActiveExternalStream {
            clearPluginRecognizer()
            clearRecognizer(canRunMetal: canRunMetal)
            return true
        }
        clearInferenceCaches(canRunMetal: canRunMetal)
        return false
    }

    func setPhoneCaptureActive(_ active: Bool) {
        lock.lock()
        phoneCaptureActive = active
        lock.unlock()
    }

    var isPhoneCaptureActive: Bool {
        lock.lock(); defer { lock.unlock() }
        return phoneCaptureActive
    }
}

public struct WatchAsrUpdate: Equatable {
    public let streamId: String
    public let text: String
    public let isFinal: Bool
    public let errorCode: String?
    public let errorMessage: String?

    public init(
        streamId: String,
        text: String,
        isFinal: Bool,
        errorCode: String? = nil,
        errorMessage: String? = nil
    ) {
        self.streamId = streamId
        self.text = text
        self.isFinal = isFinal
        self.errorCode = errorCode
        self.errorMessage = errorMessage
    }
}

public enum WatchAsrError: Error, Equatable {
    case invalidStreamId
    case modelNotReady
    case phoneMicBusy
    case phoneBackgrounded
    case invalidAudioFormat

    public var code: String {
        switch self {
        case .invalidStreamId: return "invalid_stream_id"
        case .modelNotReady: return "model_not_ready"
        case .phoneMicBusy: return "phone_mic_busy"
        case .phoneBackgrounded: return "phone_backgrounded"
        case .invalidAudioFormat: return "invalid_audio_format"
        }
    }

    public var message: String {
        switch self {
        case .invalidStreamId: return "Invalid Watch audio stream id"
        case .modelNotReady: return "Offline speech model is not ready on iPhone"
        case .phoneMicBusy: return "iPhone microphone session is active"
        case .phoneBackgrounded: return "Open IM.codes on iPhone for live transcription"
        case .invalidAudioFormat: return "Unsupported Watch audio format (expected 16kHz mono PCM16)"
        }
    }
}

/// Public Swift bridge allowing host app extensions (such as WatchConnectivity)
/// to stream 16kHz mono PCM16 audio through the shared resident Qwen3-ASR engine
/// while serializing GPU/capture ownership with the iPhone Capacitor plugin.
public final class WatchAsrBridge {
    public static let shared = WatchAsrBridge()

    private struct ActiveExternalStream {
        let streamId: String
        let owner: UInt64
        let coordinator: SpeechCoordinator
        let onUpdate: (WatchAsrUpdate) -> Void
        var cancelled: Bool
    }

    private let lock = NSLock()
    private let emitQueue = DispatchQueue(label: "com.imcodes.watch-asr.emit", qos: .userInitiated)
    private var activeStream: ActiveExternalStream?

    private init() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillResignOrBackground),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillResignOrBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    public var isModelAvailable: Bool {
        SharedSpeechRecognizerStore.shared.modelAvailable
    }

    public var isPhoneMicBusy: Bool {
        SharedSpeechRecognizerStore.shared.isPhoneCaptureActive
    }

    var hasActiveExternalStream: Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let current = activeStream else { return false }
        return !current.cancelled
    }

    private static func isAppBackgroundedOnMain() -> Bool {
        MetalCacheClearGate.isAppBackgroundedOnMain()
    }

    @objc private func handleWillResignOrBackground() {
        lock.lock()
        let coordinator = activeStream?.coordinator
        lock.unlock()
        coordinator?.setBackgrounded(true)
    }

    @objc private func handleDidBecomeActive() {
        lock.lock()
        let coordinator = activeStream?.coordinator
        lock.unlock()
        coordinator?.setBackgrounded(false)
        SpeechCoordinator.sharedMlxWorker.async { [weak self] in
            MetalCacheClearGate.shared.flushPendingIfPossible { [weak self] in
                guard let self = self else { return false }
                self.lock.lock()
                let stream = self.activeStream
                self.lock.unlock()
                let activeCapture = stream?.coordinator.hasActiveCapture ?? false
                let streamBackgrounded = stream?.coordinator.isBackgroundedNow() ?? false
                return !Self.isAppBackgroundedOnMain()
                    && !SharedSpeechRecognizerStore.shared.isPhoneCaptureActive
                    && !activeCapture
                    && !streamBackgrounded
            }
        }
    }

    @discardableResult
    public func startExternalStream(
        streamId: String,
        language: String? = nil,
        onUpdate: @escaping (WatchAsrUpdate) -> Void
    ) -> Result<Void, WatchAsrError> {
        guard !streamId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .failure(.invalidStreamId)
        }
        guard !SharedSpeechRecognizerStore.shared.isPhoneCaptureActive else {
            return .failure(.phoneMicBusy)
        }
        guard !Self.isAppBackgroundedOnMain() else {
            return .failure(.phoneBackgrounded)
        }
        guard SharedSpeechRecognizerStore.shared.modelAvailable else {
            return .failure(.modelNotReady)
        }

        // Supersede any abandoned Watch stream cleanly.
        cancelExternalStream()

        let resolvedLanguage = Qwen3LanguageMapper.resolve(language)
        var capturedOwner: UInt64 = 0
        let coordinator = SpeechCoordinator(
            worker: SpeechCoordinator.sharedMlxWorker,
            emitQueue: emitQueue
        ) { [weak self] event in
            self?.handleCoordinatorEvent(event, streamId: streamId, owner: capturedOwner)
        }

        let owner = coordinator.beginStart(
            warmupSamples: 0,
            makeDecode: {
                guard let recognizer = SharedSpeechRecognizerStore.shared.ensureRecognizer(),
                      let decoder = SpeechDecoder(recognizer: recognizer, language: resolvedLanguage) else {
                    return nil
                }
                return SpeechCoordinator.Decoder(
                    decode: { [weak coordinator] samples, prefixTokens, shouldContinue in
                        decoder.decode(
                            samples: samples,
                            prefixTokens: prefixTokens,
                            canSynchronizeMetal: { [weak coordinator] in
                                !(coordinator?.isBackgroundedNow() ?? true)
                            },
                            shouldContinue: shouldContinue
                        )
                    },
                    rollbackPrefix: { tokens, rollbackCount in
                        decoder.rollbackPrefix(tokens, rollbackCount: rollbackCount)
                    },
                    onSegmentCommit: { [weak recognizer, weak coordinator] in
                        recognizer?.model.clearAudioSegmentCache()
                        guard SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(
                            cacheMemoryBytes: Qwen3ASRModel.currentMetalCacheBytes
                        ) else { return }
                        MetalCacheClearGate.shared.clearOrDefer {
                            !(coordinator?.isBackgroundedNow() ?? true)
                        }
                    }
                )
            },
            onStartReady: {},
            onSetupFailureTeardown: { [weak self] in
                self?.cancelExternalStream(
                    streamId: streamId,
                    reason: WatchAsrError.modelNotReady.message,
                    code: WatchAsrError.modelNotReady.code
                )
            }
        )
        capturedOwner = owner

        lock.lock()
        activeStream = ActiveExternalStream(
            streamId: streamId,
            owner: owner,
            coordinator: coordinator,
            onUpdate: onUpdate,
            cancelled: false
        )
        lock.unlock()

        coordinator.setBackgrounded(Self.isAppBackgroundedOnMain())
        coordinator.markStarted(owner: owner)
        return .success(())
    }

    public func appendExternalPcm16(streamId: String, data: Data, isFinal: Bool) {
        lock.lock()
        guard let current = activeStream, current.streamId == streamId, !current.cancelled else {
            lock.unlock()
            return
        }
        lock.unlock()

        let samples = Self.decodePcm16LittleEndian(data)
        if !samples.isEmpty {
            current.coordinator.offerSamples(
                samples,
                owner: current.owner,
                onOverloadTeardown: { [weak self] in
                    self?.cancelExternalStream(
                        streamId: streamId,
                        reason: "Offline speech processing overloaded",
                        code: "asr_overload"
                    )
                }
            )
        }

        if isFinal {
            current.coordinator.endCapture(stopAudio: {})
            let streamCoordinator = current.coordinator
            SpeechCoordinator.sharedMlxWorker.async {
                SharedSpeechRecognizerStore.shared.clearInferenceCaches {
                    !streamCoordinator.isBackgroundedNow() && !Self.isAppBackgroundedOnMain()
                }
            }
        }
    }

    public func cancelExternalStream(
        streamId: String? = nil,
        reason: String? = nil,
        code: String? = nil
    ) {
        lock.lock()
        guard var current = activeStream else {
            lock.unlock()
            return
        }
        if let streamId, current.streamId != streamId {
            lock.unlock()
            return
        }
        current.cancelled = true
        activeStream = nil
        lock.unlock()

        current.coordinator.endCapture(stopAudio: {})
        let streamCoordinator = current.coordinator
        SpeechCoordinator.sharedMlxWorker.async {
            SharedSpeechRecognizerStore.shared.clearInferenceCaches {
                !streamCoordinator.isBackgroundedNow() && !Self.isAppBackgroundedOnMain()
            }
        }

        if let reason, !reason.isEmpty {
            let update = WatchAsrUpdate(
                streamId: current.streamId,
                text: "",
                isFinal: true,
                errorCode: code ?? "asr_cancelled",
                errorMessage: reason
            )
            emitQueue.async {
                current.onUpdate(update)
            }
        }
    }

    public func transcribeExternalFile(
        streamId: String,
        fileURL: URL,
        language: String? = nil,
        completion: @escaping (WatchAsrUpdate) -> Void
    ) {
        guard !streamId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            completion(WatchAsrUpdate(
                streamId: streamId,
                text: "",
                isFinal: true,
                errorCode: WatchAsrError.invalidStreamId.code,
                errorMessage: WatchAsrError.invalidStreamId.message
            ))
            return
        }
        guard !SharedSpeechRecognizerStore.shared.isPhoneCaptureActive else {
            completion(WatchAsrUpdate(
                streamId: streamId,
                text: "",
                isFinal: true,
                errorCode: WatchAsrError.phoneMicBusy.code,
                errorMessage: WatchAsrError.phoneMicBusy.message
            ))
            return
        }
        guard !Self.isAppBackgroundedOnMain() else {
            completion(WatchAsrUpdate(
                streamId: streamId,
                text: "",
                isFinal: true,
                errorCode: WatchAsrError.phoneBackgrounded.code,
                errorMessage: WatchAsrError.phoneBackgrounded.message
            ))
            return
        }
        guard SharedSpeechRecognizerStore.shared.modelAvailable else {
            completion(WatchAsrUpdate(
                streamId: streamId,
                text: "",
                isFinal: true,
                errorCode: WatchAsrError.modelNotReady.code,
                errorMessage: WatchAsrError.modelNotReady.message
            ))
            return
        }
        guard let rawData = try? Data(contentsOf: fileURL),
              let extracted = Self.extractPcm16FromWavOrRaw(rawData),
              extracted.sampleRate == SpeechWindow.sampleRate,
              extracted.channels == 1 else {
            completion(WatchAsrUpdate(
                streamId: streamId,
                text: "",
                isFinal: true,
                errorCode: WatchAsrError.invalidAudioFormat.code,
                errorMessage: WatchAsrError.invalidAudioFormat.message
            ))
            return
        }

        let samples = Self.decodePcm16LittleEndian(extracted.pcm16)
        guard !samples.isEmpty else {
            completion(WatchAsrUpdate(streamId: streamId, text: "", isFinal: true))
            return
        }

        let resolvedLanguage = Qwen3LanguageMapper.resolve(language)
        SpeechCoordinator.sharedMlxWorker.async {
            guard !SharedSpeechRecognizerStore.shared.isPhoneCaptureActive else {
                self.emitQueue.async {
                    completion(WatchAsrUpdate(
                        streamId: streamId,
                        text: "",
                        isFinal: true,
                        errorCode: WatchAsrError.phoneMicBusy.code,
                        errorMessage: WatchAsrError.phoneMicBusy.message
                    ))
                }
                return
            }
            guard !Self.isAppBackgroundedOnMain() else {
                self.emitQueue.async {
                    completion(WatchAsrUpdate(
                        streamId: streamId,
                        text: "",
                        isFinal: true,
                        errorCode: WatchAsrError.phoneBackgrounded.code,
                        errorMessage: WatchAsrError.phoneBackgrounded.message
                    ))
                }
                return
            }
            guard let recognizer = SharedSpeechRecognizerStore.shared.ensureRecognizer(),
                  let decoder = SpeechDecoder(recognizer: recognizer, language: resolvedLanguage) else {
                self.emitQueue.async {
                    completion(WatchAsrUpdate(
                        streamId: streamId,
                        text: "",
                        isFinal: true,
                        errorCode: WatchAsrError.modelNotReady.code,
                        errorMessage: WatchAsrError.modelNotReady.message
                    ))
                }
                return
            }

            defer {
                SharedSpeechRecognizerStore.shared.clearInferenceCaches {
                    !Self.isAppBackgroundedOnMain()
                }
            }

            var gain = SpeechGain()
            var window = SpeechWindow()
            let chunkSize = SpeechWindow.sampleRate * 2 // 2s chunks matching Qwen3-ASR stride
            var offset = 0
            do {
                while offset < samples.count {
                    let end = min(samples.count, offset + chunkSize)
                    let slice = Array(samples[offset..<end])
                    let processed = gain.process(slice)
                    let isLast = end >= samples.count
                    try window.append(
                        processed.samples,
                        speech: processed.anyVoiced || !window.samples.isEmpty,
                        trailingSilence: processed.trailingUnvoicedSamples,
                        activeSamples: processed.voicedSamples,
                        noiseFloorRMS: processed.noiseFloorRMS,
                        final: isLast,
                        shouldEmitNonFinal: { !isLast && !Self.isAppBackgroundedOnMain() },
                        shouldContinue: { !Self.isAppBackgroundedOnMain() },
                        rollbackPrefix: { tokens, rollbackCount in
                            decoder.rollbackPrefix(tokens, rollbackCount: rollbackCount)
                        },
                        decode: { segSamples, prefixTokens in
                            decoder.decode(samples: segSamples, prefixTokens: prefixTokens) {
                                !Self.isAppBackgroundedOnMain()
                            }
                        },
                        onSegmentCommit: { [weak recognizer] in
                            recognizer?.model.clearAudioSegmentCache()
                            guard SpeechRecognizer.shouldTrimMetalCacheOnSegmentCommit(
                                cacheMemoryBytes: Qwen3ASRModel.currentMetalCacheBytes
                            ) else { return }
                            MetalCacheClearGate.shared.clearOrDefer {
                                !Self.isAppBackgroundedOnMain()
                            }
                        }
                    ) { _ in }
                    offset = end
                }
                let finalText = try window.finish(
                    shouldContinue: { !Self.isAppBackgroundedOnMain() },
                    rollbackPrefix: { tokens, rollbackCount in
                        decoder.rollbackPrefix(tokens, rollbackCount: rollbackCount)
                    }
                ) { segSamples, prefixTokens in
                    decoder.decode(samples: segSamples, prefixTokens: prefixTokens) {
                        !Self.isAppBackgroundedOnMain()
                    }
                }
                self.emitQueue.async {
                    completion(WatchAsrUpdate(streamId: streamId, text: finalText, isFinal: true))
                }
            } catch SpeechWindow.Failure.cancelled {
                self.emitQueue.async {
                    completion(WatchAsrUpdate(
                        streamId: streamId,
                        text: window.text,
                        isFinal: true,
                        errorCode: WatchAsrError.phoneBackgrounded.code,
                        errorMessage: WatchAsrError.phoneBackgrounded.message
                    ))
                }
            } catch {
                self.emitQueue.async {
                    completion(WatchAsrUpdate(
                        streamId: streamId,
                        text: window.text,
                        isFinal: true,
                        errorCode: "asr_decode_failed",
                        errorMessage: "Offline speech file decoding failed"
                    ))
                }
            }
        }
    }

    private func handleCoordinatorEvent(_ event: SpeechCoordinator.Event, streamId: String, owner: UInt64) {
        lock.lock()
        guard let current = activeStream,
              current.streamId == streamId,
              current.owner == owner,
              !current.cancelled else {
            lock.unlock()
            return
        }
        let callback = current.onUpdate
        switch event {
        case .partial(let text):
            lock.unlock()
            callback(WatchAsrUpdate(streamId: streamId, text: text, isFinal: false))
        case .final(let text):
            activeStream = nil
            lock.unlock()
            callback(WatchAsrUpdate(streamId: streamId, text: text, isFinal: true))
        case .error(let message):
            activeStream = nil
            lock.unlock()
            callback(WatchAsrUpdate(
                streamId: streamId,
                text: "",
                isFinal: true,
                errorCode: "asr_error",
                errorMessage: message
            ))
        case .started, .stopped, .audioLevel:
            lock.unlock()
        }
    }

    public static func decodePcm16LittleEndian(_ data: Data) -> [Float] {
        let sampleCount = data.count / MemoryLayout<Int16>.size
        guard sampleCount > 0 else { return [] }
        var out = [Float]()
        out.reserveCapacity(sampleCount)
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            let bytePtr = base.assumingMemoryBound(to: UInt8.self)
            for i in 0..<sampleCount {
                let offset = i * 2
                let lo = UInt16(bytePtr[offset])
                let hi = UInt16(bytePtr[offset + 1]) << 8
                let sample = Int16(bitPattern: lo | hi)
                out.append(Float(sample) / 32768.0)
            }
        }
        return out
    }

    public static func extractPcm16FromWavOrRaw(_ data: Data) -> (sampleRate: Int, channels: Int, pcm16: Data)? {
        guard data.count >= 12,
              String(data: data.subdata(in: 0..<4), encoding: .ascii) == "RIFF",
              String(data: data.subdata(in: 8..<12), encoding: .ascii) == "WAVE" else {
            guard !data.isEmpty else { return nil }
            return (SpeechWindow.sampleRate, 1, data)
        }

        func readUInt16LE(_ offset: Int) -> UInt16 {
            UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
        }
        func readUInt32LE(_ offset: Int) -> UInt32 {
            UInt32(data[offset])
                | (UInt32(data[offset + 1]) << 8)
                | (UInt32(data[offset + 2]) << 16)
                | (UInt32(data[offset + 3]) << 24)
        }

        var offset = 12
        var sampleRate: Int?
        var channels: Int?
        var bitsPerSample: Int?
        var audioFormat: UInt16?
        var pcmData: Data?

        while offset + 8 <= data.count {
            let chunkId = String(data: data.subdata(in: offset..<(offset + 4)), encoding: .ascii) ?? ""
            let chunkSize = Int(readUInt32LE(offset + 4))
            let payloadStart = offset + 8
            guard chunkSize >= 0, payloadStart <= data.count else { break }
            let payloadEnd = min(data.count, payloadStart + chunkSize)

            if chunkId == "fmt " && payloadEnd - payloadStart >= 16 {
                audioFormat = readUInt16LE(payloadStart)
                channels = Int(readUInt16LE(payloadStart + 2))
                sampleRate = Int(readUInt32LE(payloadStart + 4))
                bitsPerSample = Int(readUInt16LE(payloadStart + 14))
            } else if chunkId == "data" {
                pcmData = data.subdata(in: payloadStart..<payloadEnd)
            }

            let paddedSize = chunkSize + (chunkSize & 1)
            offset = payloadStart + paddedSize
        }

        guard audioFormat == 1,
              bitsPerSample == 16,
              let sr = sampleRate,
              let ch = channels,
              let pcm = pcmData else {
            return nil
        }
        return (sr, ch, pcm)
    }
}

// Resident MLX Metal GPU Qwen3-ASR recognizer; all decode calls stay on the
// plugin's serial worker and remain guarded against background Metal submission.
final class SpeechRecognizer {
    static var isMetalSupported: Bool {
        #if targetEnvironment(simulator)
        return false
        #else
        return MTLCreateSystemDefaultDevice() != nil
        #endif
    }
    let model: Qwen3ASRModel
    let hotwords: String?
    private var didWarmupMetal = false // Accessed strictly on coordinator.worker.
    static let macosSegmentTrimThresholdBytes = 64 * 1024 * 1024 // 64 MB

    /// On iOS, always trim dead segment scratch buffers via `MetalCacheClearGate` on
    /// completed segment commit (never during mid-segment 2s strides). On macOS, trim
    /// once spare cache reaches 64 MB.
    static func shouldTrimMetalCacheOnSegmentCommit(
        cacheMemoryBytes: Int,
        isIos: Bool = MLXCacheLimitPolicy.isRunningOnIOS
    ) -> Bool {
        if isIos {
            return true
        }
        return cacheMemoryBytes >= macosSegmentTrimThresholdBytes
    }

    init?(root: URL) {
        guard Self.isMetalSupported else { return nil }
        let words = ((try? String(contentsOf: root.appendingPathComponent("hotwords.txt"), encoding: .utf8)) ?? "")
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        self.hotwords = words.isEmpty ? nil : words.joined(separator: ", ")
        guard let loaded = try? Qwen3ASRModel.loadLocal(
            from: root,
            canClearMetalCache: {
                guard MetalCacheClearGate.isAppActiveOnMain() else {
                    MetalCacheClearGate.shared.markPending()
                    return false
                }
                return true
            }
        ) else { return nil }
        self.model = loaded
    }

    func warmupMetalIfNeeded(
        metalCacheClearGate: MetalCacheClearGate = .shared,
        canSynchronizeMetal: (() -> Bool)? = nil,
        shouldContinue: () -> Bool
    ) {
        guard !didWarmupMetal, shouldContinue() else { return }
        let silent = [Float](repeating: 0, count: 1600)
        let options = Qwen3DecodingOptions(maxTokens: 1, language: nil, context: hotwords)
        do {
            _ = try model.transcribeSegmentWithCancellation(
                audio: silent,
                sampleRate: 16000,
                options: options,
                prefixTokens: [],
                synchronizeStream: {
                    _ = metalCacheClearGate.synchronizeStreamOrDefer(
                        canRunMetal: { canSynchronizeMetal?() ?? shouldContinue() },
                        onDefer: { self.model.clearInferenceCaches() }
                    )
                }
            ) {
                if !shouldContinue() { throw CancellationError() }
            }
            didWarmupMetal = true
        } catch {
            // Cancelled or transient failure: allow retry on next prewarm/capture.
        }
        metalCacheClearGate.clearOrDefer(canRunMetal: shouldContinue)
    }
}

final class SpeechDecoder {
    let recognizer: SpeechRecognizer
    let language: String?
    let hotwords: String?

    static func extractRequestHotwords(array: [String]?, string: String?) -> String? {
        let parts: [String]
        if let array {
            parts = array
        } else if let string {
            parts = string
                .split(whereSeparator: { $0 == "," || $0 == "\n" || $0 == "\r" })
                .map { String($0) }
        } else {
            return nil
        }
        let cleaned = parts
            .map { raw -> String in
                let stripped = raw.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
                return String(String.UnicodeScalarView(stripped)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            .filter { !$0.isEmpty }
        return cleaned.isEmpty ? nil : cleaned.joined(separator: ", ")
    }

    static func mergeHotwords(base: String?, request: String?) -> String? {
        var terms: [String] = []
        var seen = Set<String>()
        var totalChars = 0

        func appendSource(_ raw: String?) {
            guard let raw, !raw.isEmpty else { return }
            for part in raw.split(whereSeparator: { $0 == "," || $0 == "\n" || $0 == "\r" }) {
                guard terms.count < 60 else { return }
                let stripped = String(part).unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
                let cleaned = String(String.UnicodeScalarView(stripped)).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !cleaned.isEmpty else { continue }
                let bounded = cleaned.count > 64 ? String(cleaned.prefix(64)).trimmingCharacters(in: .whitespacesAndNewlines) : cleaned
                guard !bounded.isEmpty else { continue }
                let key = bounded.lowercased()
                guard !seen.contains(key) else { continue }
                let sepLen = terms.isEmpty ? 0 : 2
                guard totalChars + sepLen + bounded.count <= 1000 else { return }
                seen.insert(key)
                terms.append(bounded)
                totalChars += sepLen + bounded.count
            }
        }

        appendSource(request)
        if terms.isEmpty {
            return base
        }
        appendSource(base)
        return terms.joined(separator: ", ")
    }

    init?(recognizer: SpeechRecognizer, language: String? = nil, hotwords: String? = nil) {
        self.recognizer = recognizer
        self.language = language
        self.hotwords = Self.mergeHotwords(base: recognizer.hotwords, request: hotwords)
    }
    func decode(
        samples: [Float],
        prefixTokens: [Int32] = [],
        metalCacheClearGate: MetalCacheClearGate = .shared,
        canSynchronizeMetal: (() -> Bool)? = nil,
        shouldContinue: () -> Bool = { true }
    ) -> (text: String, tokens: [Int32])? {
        if samples.isEmpty { return ("", prefixTokens) }
        guard shouldContinue() else { return nil }
        let options = Qwen3DecodingOptions(maxTokens: 192, language: language, context: hotwords)
        do {
            let result = try recognizer.model.transcribeSegmentWithCancellation(
                audio: samples,
                sampleRate: 16000,
                options: options,
                prefixTokens: prefixTokens,
                synchronizeStream: {
                    _ = metalCacheClearGate.synchronizeStreamOrDefer(
                        canRunMetal: { canSynchronizeMetal?() ?? shouldContinue() },
                        onDefer: { [recognizer] in recognizer.model.clearInferenceCaches() }
                    )
                }
            ) {
                if !shouldContinue() { throw CancellationError() }
            }
            return (result.text.trimmingCharacters(in: .whitespacesAndNewlines), result.tokens)
        } catch is CancellationError {
            return nil
        } catch {
            return nil
        }
    }

    func rollbackPrefix(_ tokens: [Int32], rollbackCount: Int = SpeechWindow.unfixedTokenNum) -> [Int32] {
        recognizer.model.safePrefixTokensForRollback(
            tokens,
            rollbackCount: rollbackCount,
            expectLanguageHeader: Qwen3ASRModel.resolveLanguage(language) == nil
        )
    }
}

// MARK: - Token Prefix Rollback streaming segmentation
// Uses Qwen3-ASR native token-level prefix continuation (unfixedChunkNum = 2,
// unfixedTokenNum = 5) inside an active segment, strict committed-vs-active
// isolation across VAD pauses, and disjoint lowest-RMS micro-frame cuts when
// continuous unpaused speech exceeds `segmentCapacity`. No string-overlap seam
// matching or character-rollback heuristics are used.
struct SpeechWindow {
    typealias DecodeResult = (text: String, tokens: [Int32])
    typealias DecodeFn = ([Float], [Int32]) -> DecodeResult?
    typealias RollbackFn = ([Int32], Int) -> [Int32]

    static let sampleRate = 16000
    static let stride = sampleRate * 2 // 2.0s of NEW audio per partial decode (Qwen3-ASR chunk_size_sec=2.0)
    static let segmentCapacity = sampleRate * 27 / 2 // 13.5s bounded active segment capacity (216,000 samples, below 15s threshold)
    static let splitSearchWindow = sampleRate * 5 / 2 // Search trailing 2.5s band for a sustained quiet interval boundary
    static let finalSilencePadding = sampleRate * 2 / 10 // 200ms (3200 zero samples) flushed once at final boundary
    static let unfixedChunkNum = 2
    static let unfixedTokenNum = 5
    static let punctuationPause = sampleRate * 4 / 10
    static let vadPause = sampleRate * 7 / 10
    static let onsetConfirmSamples = sampleRate * 15 / 100 // 150ms sustained low-level speech before locking window open
    static let onsetClearSilenceSamples = sampleRate / 5 // Keep an opening consonant over a short unvoiced gap.
    static let shortOnsetMinVoicedSamples = sampleRate * 75 / 1000 // Three VAD frames, excluding isolated pops.
    static let onsetBypassRMS: Float = 0.05 // Normal handheld speech (>= -26 dBFS) opens window immediately without onset buffering
    static let minDecodeWindowRMS: Float = 0.0024 // Skip decoder call if no 200ms window reaches soft-speech energy (-52.4 dBFS)
    static let minDecodeNoiseMultiplier: Float = 1.75 // Require ~4.9 dB above adapted ambient noise floor
    static let decodeEnergyWindowSamples = sampleRate * 2 / 10 // 200ms @ 16 kHz
    static let decodeEnergyHopSamples = sampleRate / 10 // 100ms hop @ 16 kHz
    enum Failure: Error { case decode, cancelled }

    private(set) var samples: [Float] = []
    private(set) var committed = ""
    private(set) var partial = ""
    private var activeTokens: [Int32] = []
    private var chunkCount = 0
    private var lastDecodedSampleCount = 0
    private(set) var newSamples = 0
    private var silentSamples = 0
    private var lastEmitted = ""
    private var pendingOnsetSamples: [Float] = []
    private var pendingOnsetActiveSamples = 0
    private var pendingOnsetSilenceSamples = 0
    private var latestNoiseFloorRMS: Float = SpeechGain.initialNoiseFloorRMS
    private var voicedSinceSilenceSamples = 0
    static let silenceResetMinVoicedSamples = sampleRate / 20 // 50ms voiced continuity required to reset active pause clock
    var text: String { Self.join(committed, partial) }

    static func hasDecodableEnergy(
        in audio: [Float],
        count: Int? = nil,
        noiseFloorRMS: Float = SpeechGain.initialNoiseFloorRMS
    ) -> Bool {
        let n = min(audio.count, count ?? audio.count)
        guard n > 0 else { return false }
        let effectiveMinRMS = max(minDecodeWindowRMS, noiseFloorRMS * minDecodeNoiseMultiplier)
        let threshSq = Double(effectiveMinRMS) * Double(effectiveMinRMS)
        let win = decodeEnergyWindowSamples
        if n <= win {
            var sumSq: Double = 0
            for i in 0..<n {
                let v = audio[i]
                if v.isFinite {
                    let dv = Double(v)
                    sumSq += dv * dv
                }
            }
            return (sumSq / Double(n)) >= threshSq
        }

        let hop = decodeEnergyHopSamples
        var prevSum: Double = 0
        var prevCount = 0
        var pos = 0
        while pos < n {
            let end = min(n, pos + hop)
            var blockSum: Double = 0
            for i in pos..<end {
                let v = audio[i]
                if v.isFinite {
                    let dv = Double(v)
                    blockSum += dv * dv
                }
            }
            let blockCount = end - pos
            let totalCount = prevCount + blockCount
            if totalCount > 0 && ((prevSum + blockSum) / Double(totalCount)) >= threshSq {
                return true
            }
            prevSum = blockSum
            prevCount = blockCount
            pos = end
        }
        let tailStart = max(0, n - win)
        var tailSum: Double = 0
        for i in tailStart..<n {
            let v = audio[i]
            if v.isFinite {
                let dv = Double(v)
                tailSum += dv * dv
            }
        }
        return (tailSum / Double(n - tailStart)) >= threshSq
    }

    private mutating func clearPendingOnset() {
        pendingOnsetSamples.removeAll(keepingCapacity: true)
        pendingOnsetActiveSamples = 0
        pendingOnsetSilenceSamples = 0
    }

    static func defaultRollbackPrefix(_ tokens: [Int32], rollbackCount: Int = SpeechWindow.unfixedTokenNum) -> [Int32] {
        let trim = max(0, rollbackCount)
        guard tokens.count > trim else { return [] }
        return Array(tokens.dropLast(trim))
    }

    static func lowestEnergySplitIndex(
        in samples: [Float],
        searchBack: Int = SpeechWindow.splitSearchWindow,
        frameSize: Int = 1920,
        hop: Int = 160
    ) -> Int {
        guard samples.count > frameSize, searchBack > frameSize else { return samples.count }
        let searchStart = max(samples.count / 2, samples.count - searchBack)
        let limit = samples.count - frameSize
        guard searchStart <= limit else { return samples.count }
        // Prefix sum of squared amplitudes over [searchStart..<samples.count] for O(searchBack) scoring.
        let span = samples.count - searchStart
        var prefixSq = [Double](repeating: 0, count: span + 1)
        for idx in 0..<span {
            let v = Double(samples[searchStart + idx])
            prefixSq[idx + 1] = prefixSq[idx] + v * v
        }
        var bestStart = limit
        var minEnergy = Double.infinity
        var maxEnergy: Double = 0
        var pos = searchStart
        while pos <= limit {
            let rel = pos - searchStart
            let energy = prefixSq[rel + frameSize] - prefixSq[rel]
            if energy < minEnergy {
                minEnergy = energy
                bestStart = pos
            }
            if energy > maxEnergy {
                maxEnergy = energy
            }
            pos += hop
        }
        // Constant-amplitude synthetic signals split cleanly at segmentCapacity without an arbitrary offset.
        if (maxEnergy - minEnergy) / Double(frameSize) <= 1e-9 {
            return samples.count
        }
        return bestStart + frameSize / 2
    }

    private mutating func advanceSilence(
        sliceCount: Int,
        speech: Bool,
        trailingSilence: Int,
        activeInSlice: Int,
        sliceRMS: Float,
        tailRemaining: Int
    ) {
        guard speech else {
            voicedSinceSilenceSamples = 0
            silentSamples += sliceCount
            return
        }
        voicedSinceSilenceSamples += activeInSlice
        guard sliceRMS >= Self.onsetBypassRMS || voicedSinceSilenceSamples >= Self.silenceResetMinVoicedSamples else {
            // Isolated single-subframe (25ms) ambient blip must not reset an active pause clock.
            silentSamples += sliceCount
            return
        }
        let silentEnd = max(0, trailingSilence - tailRemaining)
        // If voiced speech preceded silentEnd inside this slice, reset prior clock; otherwise the whole slice
        // belongs to trailing silence and extends only the post-cut carried silence of the active segment.
        silentSamples = silentEnd < sliceCount ? silentEnd : silentSamples + sliceCount
    }

    mutating func append(
        _ input: [Float],
        speech: Bool,
        trailingSilence: Int = 0,
        activeSamples: Int? = nil,
        noiseFloorRMS: Float = SpeechGain.initialNoiseFloorRMS,
        final: Bool = false,
        shouldEmitNonFinal: () -> Bool = { true },
        shouldContinue: () -> Bool = { true },
        rollbackPrefix: RollbackFn = SpeechWindow.defaultRollbackPrefix,
        decode: DecodeFn,
        onSegmentCommit: (() -> Void)? = nil,
        emit: (String) -> Void
    ) throws {
        latestNoiseFloorRMS = noiseFloorRMS
        guard !input.isEmpty else { return }
        var remaining: ArraySlice<Float>
        if samples.isEmpty {
            if !speech && pendingOnsetSamples.isEmpty { return }
            let silentEnd = speech ? min(input.count, max(0, trailingSilence)) : input.count
            let activeInChunk = speech
                ? (activeSamples.map { min(input.count, max(0, $0)) } ?? input.count - silentEnd)
                : 0
            let bypassOnset = speech && SpeechGain.rms(input) >= Self.onsetBypassRMS
            if pendingOnsetSamples.isEmpty && (bypassOnset || activeInChunk >= Self.onsetConfirmSamples) {
                remaining = input[...]
            } else {
                pendingOnsetSamples.append(contentsOf: input)
                pendingOnsetActiveSamples += activeInChunk
                pendingOnsetSilenceSamples = activeInChunk > 0 ? silentEnd : pendingOnsetSilenceSamples + input.count
                let gapEnded = pendingOnsetSilenceSamples >= Self.onsetClearSilenceSamples
                let promoted = bypassOnset || pendingOnsetActiveSamples >= Self.onsetConfirmSamples
                if !promoted {
                    if gapEnded {
                        if pendingOnsetActiveSamples < Self.shortOnsetMinVoicedSamples {
                            clearPendingOnset()
                        } else {
                            // Keep a confirmed short syllable for finish(), without
                            // accumulating unbounded silence while awaiting more speech.
                            let excess = pendingOnsetSilenceSamples - Self.onsetClearSilenceSamples
                            pendingOnsetSamples.removeLast(excess)
                            pendingOnsetSilenceSamples -= excess
                        }
                    }
                    return
                }
                let buffered = pendingOnsetSamples
                clearPendingOnset()
                remaining = buffered[...]
            }
        } else {
            remaining = input[...]
        }
        let activeForSilence = activeSamples ?? input.count
        let inputRMS = SpeechGain.rms(input)
        while samples.count + remaining.count > Self.segmentCapacity {
            guard shouldContinue() else { throw Failure.cancelled }
            let takeCount = max(0, Self.segmentCapacity - samples.count)
            let chunk = remaining.prefix(takeCount)
            remaining = remaining.dropFirst(takeCount)
            samples.append(contentsOf: chunk)
            newSamples += chunk.count
            advanceSilence(
                sliceCount: chunk.count,
                speech: speech,
                trailingSilence: trailingSilence,
                activeInSlice: min(chunk.count, activeForSilence),
                sliceRMS: inputRMS,
                tailRemaining: remaining.count
            )
            let pause = Self.endsSentence(partial) ? Self.punctuationPause : Self.vadPause
            if silentSamples >= pause {
                try evaluate(samples, allowPrefix: true, rollbackPrefix: rollbackPrefix, shouldContinue: shouldContinue, decode: decode)
                commitSegment()
                onSegmentCommit?()
            } else {
                try splitAtLowestEnergy(
                    rollbackPrefix: rollbackPrefix,
                    shouldContinue: shouldContinue,
                    decode: decode,
                    onSegmentCommit: onSegmentCommit
                )
            }
            if !final && shouldEmitNonFinal() && text != lastEmitted { lastEmitted = text; emit(text) }
        }
        guard !remaining.isEmpty else { return }
        guard shouldContinue() else { throw Failure.cancelled }
        samples.append(contentsOf: remaining)
        newSamples += remaining.count
        advanceSilence(
            sliceCount: remaining.count,
            speech: speech,
            trailingSilence: trailingSilence,
            activeInSlice: min(remaining.count, activeForSilence),
            sliceRMS: inputRMS,
            tailRemaining: 0
        )
        if final || !shouldEmitNonFinal() {
            // Stop flushes the final bounded segment once in finish() with 200ms silence padding;
            // skip redundant non-final decodes once stop has already been requested.
            return
        }
        let pause = Self.endsSentence(partial) ? Self.punctuationPause : Self.vadPause
        let endpoint = silentSamples >= pause
        if endpoint {
            try evaluate(samples, allowPrefix: true, rollbackPrefix: rollbackPrefix, shouldContinue: shouldContinue, decode: decode)
            commitSegment()
            onSegmentCommit?()
            if text != lastEmitted { lastEmitted = text; emit(text) }
        } else if samples.count >= Self.segmentCapacity {
            try splitAtLowestEnergy(
                rollbackPrefix: rollbackPrefix,
                shouldContinue: shouldContinue,
                decode: decode,
                onSegmentCommit: onSegmentCommit
            )
            if text != lastEmitted { lastEmitted = text; emit(text) }
        } else if newSamples >= Self.stride {
            try evaluate(samples, allowPrefix: true, rollbackPrefix: rollbackPrefix, shouldContinue: shouldContinue, decode: decode)
            if text != lastEmitted { lastEmitted = text; emit(text) }
        }
    }

    mutating func finish(
        shouldContinue: () -> Bool = { true },
        rollbackPrefix: RollbackFn = SpeechWindow.defaultRollbackPrefix,
        decode: DecodeFn
    ) throws -> String {
        if samples.isEmpty && !pendingOnsetSamples.isEmpty {
            if pendingOnsetActiveSamples >= Self.shortOnsetMinVoicedSamples {
                samples = Array(pendingOnsetSamples.dropLast(pendingOnsetSilenceSamples))
                newSamples = samples.count
            }
            clearPendingOnset()
        }
        if newSamples > 0 {
            let padded = samples + Array(repeating: Float(0), count: Self.finalSilencePadding)
            try evaluate(
                padded,
                allowPrefix: true,
                rollbackPrefix: rollbackPrefix,
                shouldContinue: shouldContinue,
                decode: decode,
                decodedSampleCount: samples.count
            )
        }
        commitSegment()
        return text
    }

    private mutating func splitAtLowestEnergy(
        rollbackPrefix: RollbackFn,
        shouldContinue: () -> Bool,
        decode: DecodeFn,
        onSegmentCommit: (() -> Void)? = nil
    ) throws {
        let cutIndex = Self.lowestEnergySplitIndex(in: samples)
        let segmentAudio = Array(samples[..<cutIndex])
        let carriedAudio = Array(samples[cutIndex...])
        let preCommitSilent = silentSamples
        if !segmentAudio.isEmpty && (newSamples > 0 || cutIndex != lastDecodedSampleCount) {
            let allowPrefix = cutIndex >= lastDecodedSampleCount
            try evaluate(
                segmentAudio,
                allowPrefix: allowPrefix,
                rollbackPrefix: rollbackPrefix,
                shouldContinue: shouldContinue,
                decode: decode,
                decodedSampleCount: segmentAudio.count
            )
        }
        commitSegment()
        onSegmentCommit?()
        samples = carriedAudio
        newSamples = carriedAudio.count
        silentSamples = carriedAudio.isEmpty ? 0 : min(preCommitSilent, carriedAudio.count)
    }

    private mutating func evaluate(
        _ audio: [Float],
        allowPrefix: Bool,
        rollbackPrefix: RollbackFn,
        shouldContinue: () -> Bool = { true },
        decode: DecodeFn,
        decodedSampleCount: Int? = nil
    ) throws {
        guard shouldContinue() else { throw Failure.cancelled }
        guard Self.hasDecodableEnergy(in: audio, count: decodedSampleCount, noiseFloorRMS: latestNoiseFloorRMS) else {
            partial = ""
            newSamples = 0
            return
        }
        let prefixTokens: [Int32]
        if allowPrefix && chunkCount >= Self.unfixedChunkNum {
            prefixTokens = rollbackPrefix(activeTokens, Self.unfixedTokenNum)
        } else {
            prefixTokens = []
        }
        guard let result = decode(audio, prefixTokens) else {
            throw shouldContinue() ? Failure.decode : Failure.cancelled
        }
        partial = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        activeTokens = result.tokens
        chunkCount += 1
        lastDecodedSampleCount = decodedSampleCount ?? audio.count
        newSamples = 0
    }

    private mutating func commitSegment() {
        committed = text
        partial = ""
        activeTokens.removeAll(keepingCapacity: true)
        chunkCount = 0
        lastDecodedSampleCount = 0
        samples.removeAll(keepingCapacity: true)
        newSamples = 0
        silentSamples = 0
        voicedSinceSilenceSamples = 0
        clearPendingOnset()
    }

    private static func endsSentence(_ text: String) -> Bool {
        guard let last = text.last else { return false }
        return "，、；,;.。！？!?".contains(last)
    }

    private static func join(_ previous: String, _ next: String) -> String {
        if previous.isEmpty { return next }
        if next.isEmpty { return previous }
        let ascii = previous.unicodeScalars.last!.value < 128 && next.unicodeScalars.first!.value < 128
        let separated = previous.last!.isWhitespace || next.first!.isWhitespace
        return previous + (ascii && !separated ? " " : "") + next
    }
}


/// Bounded adaptive speech AGC + adaptive pre-gain noise floor + soft-knee tanh limiter
/// for 16 kHz mono float PCM. Lifts quiet-to-normal handheld speech toward an ASR-friendly
/// RMS while adapting to stationary ambient noise/hum and bounding peaks inside (-1.0, 1.0).
struct SpeechGain {
    static let sampleRate = 16000
    static let targetRMS: Float = 0.14
    static let minGain: Float = 1.0
    static let maxGain: Float = 1.0
    static let minNoiseFloorRMS: Float = 0.0006
    static let initialNoiseFloorRMS: Float = 0.00075
    static let maxNoiseFloorRMS: Float = 0.015
    static let maxNoiseCeilingRMS: Float = 0.018
    static let noiseFloorLowRMS: Float = 0.0006
    static let noiseFloorHighRMS: Float = 0.0014
    static let voicedRawRMSFloor: Float = 0.0012
    static let voicedNoiseMultiplier: Float = 1.75
    static let voicedBoostedRMSFloor: Float = 0.0012
    static let unpitchedSpeechRMSFloor: Float = 0.05
    static let stationaryHoldSeconds: Float = 0.22
    static let noiseFloorAttackTau: Float = 0.12
    static let noiseFloorReleaseTau: Float = 0.25
    static let gainAttackUpTau: Float = 0.018
    static let gainReleaseTau: Float = 0.125
    static let analysisSubframeSamples = 400 // 25 ms @ 16 kHz keeps tracker & gain chunk-size invariant
    static let hpfCutoffHz: Float = 125.0
    private static let hpfAlpha: Float = 1.0 / (1.0 + 2.0 * Float.pi * hpfCutoffHz / Float(sampleRate))
    static let minSpeechBandRatio: Float = 0.50
    static let minPitchPeriodicity: Float = 0.55
    static let noiseAdaptMaxPitchPeriodicity: Float = 0.72
    static let pitchLagMin = 40   // 400 Hz @ 16 kHz
    static let pitchLagMax = 200  // 80 Hz @ 16 kHz
    static let pitchLagStep = 2
    static let softKnee: Float = 0.75
    static let softHeadroom: Float = 0.24 // softKnee + softHeadroom = 0.99 < 1.0
    static let maxUpRampSamples = 80    // 5 ms at 16 kHz avoids step clicks without dropping onset
    static let maxDownRampSamples = 16  // 1 ms at 16 kHz pulls down loud transients immediately

    struct Result {
        let samples: [Float]
        let rawRMS: Float
        let boostedRMS: Float
        let anyVoiced: Bool
        let lastVoiced: Bool
        let trailingUnvoicedSamples: Int
        let voicedSamples: Int
        let noiseFloorRMS: Float
    }

    private(set) var currentGain: Float = 1.0
    private(set) var noiseFloorRMS: Float = SpeechGain.initialNoiseFloorRMS
    private var prevSubframeRMS: Float = 0.0
    private var stationaryAnchorRMS: Float = 0.0
    private var stationaryDuration: Float = 0.0
    private var hpfPrevX: Float = 0.0
    private var hpfStage1Y: Float = 0.0
    private var hpfStage2PrevX: Float = 0.0
    private var hpfStage2Y: Float = 0.0
    private var hpHistory = [Float](repeating: 0, count: SpeechGain.analysisSubframeSamples)
    private var hpHistoryCount: Int = 0
    private var hpPrefixSq = [Double](repeating: 0, count: SpeechGain.analysisSubframeSamples + 1)

    static func rms(_ samples: ArraySlice<Float>) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSq: Double = 0
        for sample in samples where sample.isFinite {
            let v = Double(sample)
            sumSq += v * v
        }
        return Float(sqrt(sumSq / Double(samples.count)))
    }

    static func rms(_ samples: [Float]) -> Float {
        rms(samples[...])
    }

    static func speechConfidence(rawRMS: Float, noiseFloor: Float = initialNoiseFloorRMS) -> Float {
        let low = max(noiseFloorLowRMS, noiseFloor * 1.15)
        let high = max(noiseFloorHighRMS, noiseFloor * 1.75)
        guard rawRMS.isFinite, rawRMS > low else { return 0 }
        if rawRMS >= high { return 1 }
        return (rawRMS - low) / max(high - low, 1e-6)
    }

    static func softLimit(_ x: Float) -> Float {
        guard x.isFinite else { return 0 }
        let mag = abs(x)
        if mag <= softKnee { return x }
        let sign: Float = x < 0 ? -1 : 1
        let excess = (mag - softKnee) / softHeadroom
        let limited = sign * (softKnee + softHeadroom * tanhf(excess))
        return min(0.9999, max(-0.9999, limited))
    }

    /// Computes raw RMS and updates the continuous 2-pole ~125 Hz HPF buffer in one pass.
    private mutating func analyzeSubframe(_ subframe: ArraySlice<Float>) -> (rawRMS: Float, hpRatio: Float) {
        let count = subframe.count
        guard count > 0 else { return (0, 0) }
        let cap = Self.analysisSubframeSamples
        let writeStart: Int
        if count >= cap {
            writeStart = 0
            hpHistoryCount = cap
        } else {
            let keep = min(hpHistoryCount, cap - count)
            if keep > 0 {
                let shift = hpHistoryCount - keep
                for i in 0..<keep {
                    hpHistory[i] = hpHistory[shift + i]
                }
            }
            writeStart = keep
            hpHistoryCount = keep + count
        }

        var sumSqRaw: Double = 0
        var sumSqHp: Double = 0
        let alpha = Self.hpfAlpha
        var idx = subframe.startIndex
        for i in 0..<count {
            let s = subframe[idx]
            idx += 1
            let x = s.isFinite ? s : 0
            let dx = Double(x)
            sumSqRaw += dx * dx

            let s1 = alpha * (hpfStage1Y + x - hpfPrevX)
            hpfPrevX = x
            hpfStage1Y = s1
            let s2 = alpha * (hpfStage2Y + s1 - hpfStage2PrevX)
            hpfStage2PrevX = s1
            hpfStage2Y = s2
            let ds2 = Double(s2)
            sumSqHp += ds2 * ds2
            if i < cap {
                hpHistory[writeStart + i] = s2
            }
        }
        let invN = 1.0 / Double(count)
        let rawRMS = Float(sqrt(sumSqRaw * invN))
        let hpRMS = Float(sqrt(sumSqHp * invN))
        let hpRatio = rawRMS > 1e-7 ? (hpRMS / rawRMS) : 0
        return (rawRMS, hpRatio)
    }

    /// Maximum normalized autocorrelation of the high-passed buffer over human speech pitch lags (80-400 Hz).
    /// Broadband fan noise lacks periodicity here, while sustained quiet voiced tones/vowels score high.
    private mutating func hpPitchPeriodicity() -> Float {
        let n = hpHistoryCount
        guard n >= Self.analysisSubframeSamples else { return 0 }
        hpPrefixSq[0] = 0
        for i in 0..<n {
            let v = Double(hpHistory[i])
            hpPrefixSq[i + 1] = hpPrefixSq[i] + v * v
        }
        let totalEndSq = hpPrefixSq[n]
        var best: Double = 0
        var lag = Self.pitchLagMin
        while lag <= Self.pitchLagMax {
            let m = n - lag
            let e0 = hpPrefixSq[m]
            let e1 = totalEndSq - hpPrefixSq[lag]
            let prod = e0 * e1
            if prod > 1e-18 {
                var num: Double = 0
                for i in 0..<m {
                    num += Double(hpHistory[i]) * Double(hpHistory[i + lag])
                }
                let r = num / sqrt(prod)
                if r > best { best = r }
            }
            lag += Self.pitchLagStep
        }
        return Float(best)
    }

    private mutating func updateNoiseFloor(rawRMS: Float, hpRatio: Float, pitch: Float, dt: Float) {
        guard rawRMS.isFinite, rawRMS > 1e-6 else { return }
        if rawRMS > Self.maxNoiseCeilingRMS {
            stationaryDuration = 0
            stationaryAnchorRMS = 0
            prevSubframeRMS = rawRMS
            return
        }
        if rawRMS < noiseFloorRMS {
            let alpha = 1.0 - expf(-dt / Self.noiseFloorReleaseTau)
            noiseFloorRMS = max(Self.minNoiseFloorRMS, noiseFloorRMS + (rawRMS - noiseFloorRMS) * alpha)
        }
        let isEnvelopeCandidate: Bool
        if prevSubframeRMS <= 0 || hpHistoryCount < Self.analysisSubframeSamples {
            isEnvelopeCandidate = false
            prevSubframeRMS = rawRMS
            stationaryAnchorRMS = rawRMS
            stationaryDuration = 0
        } else {
            let ratio = rawRMS / prevSubframeRMS
            let anchorOk = stationaryAnchorRMS <= 0
                || (rawRMS >= stationaryAnchorRMS * 0.58 && rawRMS <= stationaryAnchorRMS * 1.72)
            if ratio >= 0.65 && ratio <= 1.54 && anchorOk {
                isEnvelopeCandidate = true
                prevSubframeRMS += (rawRMS - prevSubframeRMS) * 0.35
                if stationaryAnchorRMS <= 0 { stationaryAnchorRMS = rawRMS }
            } else {
                isEnvelopeCandidate = false
                stationaryDuration = 0
                prevSubframeRMS = rawRMS
                stationaryAnchorRMS = rawRMS
            }
        }
        guard isEnvelopeCandidate else { return }

        // Require sustained vocal harmonic clarity before exempting stationary low-level audio from
        // ambient noise adaptation; room/fan hum with moderate 25ms autocorrelation still adapts.
        if hpRatio >= Self.minSpeechBandRatio && pitch >= Self.noiseAdaptMaxPitchPeriodicity {
            stationaryDuration = 0
            stationaryAnchorRMS = rawRMS
            return
        }

        stationaryDuration += dt
        if rawRMS > noiseFloorRMS && stationaryDuration >= Self.stationaryHoldSeconds {
            let alpha = 1.0 - expf(-dt / Self.noiseFloorAttackTau)
            noiseFloorRMS = min(Self.maxNoiseFloorRMS, noiseFloorRMS + (rawRMS - noiseFloorRMS) * alpha)
        }
    }

    private mutating func processSubframe(
        _ subframe: ArraySlice<Float>,
        into out: inout [Float],
        outOffset: Int
    ) -> (voiced: Bool, sumSqOut: Double) {
        let count = subframe.count
        let dt = Float(count) / Float(Self.sampleRate)
        let (rawRMS, hpRatio) = analyzeSubframe(subframe)
        let pitch = hpRatio >= Self.minSpeechBandRatio ? hpPitchPeriodicity() : 0
        updateNoiseFloor(rawRMS: rawRMS, hpRatio: hpRatio, pitch: pitch, dt: dt)

        // Preserve clean native microphone PCM at unity gain (1.0x) with finite sanitize + soft-knee
        // peak protection only; software normalization boost amplifies room noise and degrades audio.
        currentGain = 1.0
        var sumSqOut: Double = 0
        var idx = subframe.startIndex
        for i in 0..<count {
            let sample = subframe[idx]
            idx += 1
            let y = Self.softLimit(sample.isFinite ? sample : 0)
            out[outOffset + i] = y
            let dy = Double(y)
            sumSqOut += dy * dy
        }
        let outputRMS = Float(sqrt(sumSqOut / Double(count)))
        let minSpeechFloor = max(Self.voicedRawRMSFloor, noiseFloorRMS * Self.voicedNoiseMultiplier)
        let amplitudeVoiced = rawRMS >= minSpeechFloor && outputRMS >= Self.voicedBoostedRMSFloor
        let speechLike = rawRMS >= Self.unpitchedSpeechRMSFloor
            || (hpRatio >= Self.minSpeechBandRatio && pitch >= Self.minPitchPeriodicity)
        let voiced = amplitudeVoiced && speechLike
        return (voiced, sumSqOut)
    }

    mutating func process(_ samples: [Float]) -> Result {
        guard !samples.isEmpty else {
            return Result(
                samples: [],
                rawRMS: 0,
                boostedRMS: 0,
                anyVoiced: false,
                lastVoiced: false,
                trailingUnvoicedSamples: 0,
                voicedSamples: 0,
                noiseFloorRMS: noiseFloorRMS
            )
        }
        let overallRawRMS = Self.rms(samples)
        var out = [Float](repeating: 0, count: samples.count)
        var totalSumSqOut: Double = 0
        var anyVoiced = false
        var lastVoiced = false
        var trailingUnvoiced = 0
        var voicedSamples = 0

        var pos = 0
        while pos < samples.count {
            let end = min(samples.count, pos + Self.analysisSubframeSamples)
            let (voiced, subSumSqOut) = processSubframe(samples[pos..<end], into: &out, outOffset: pos)
            totalSumSqOut += subSumSqOut
            let subCount = end - pos
            anyVoiced = anyVoiced || voiced
            lastVoiced = voiced
            if voiced { voicedSamples += subCount }
            trailingUnvoiced = voiced ? 0 : (trailingUnvoiced + subCount)
            pos = end
        }
        let overallBoostedRMS = Float(sqrt(totalSumSqOut / Double(out.count)))
        return Result(
            samples: out,
            rawRMS: overallRawRMS,
            boostedRMS: overallBoostedRMS,
            anyVoiced: anyVoiced,
            lastVoiced: lastVoiced,
            trailingUnvoicedSamples: trailingUnvoiced,
            voicedSamples: voicedSamples,
            noiseFloorRMS: noiseFloorRMS
        )
    }
}

/// Caller holds the capture lock. PCM ownership swaps at take(), in O(1);
/// only copying admitted audio is O(n), bounded at 32s / 2,048,000 PCM bytes.
struct SpeechInbox {
    static let limit = 16000 * 320 / 10
    static let warmupSamples = 320 // 20ms at 16kHz drops route startup pop without clipping the first syllable
    static let audioLevelInterval: TimeInterval = 0.05 // ~20fps (50ms) main-thread audioLevel throttle
    private(set) var pending: [Float] = []
    private var scheduled = false
    private var speech = false
    private var trailingSilence = 0
    private var activeSamples = 0
    private var gain = SpeechGain()
    private(set) var warmupRemaining: Int
    private var pendingAudioLevel: Float?
    private var lastAudioLevelAt: TimeInterval = -.infinity
    private(set) var lastVoiced = false
    var currentNoiseFloorRMS: Float { gain.noiseFloorRMS }
    enum Failure: Error { case overload }
    init(warmupSamples: Int = SpeechInbox.warmupSamples) {
        self.warmupRemaining = max(0, warmupSamples)
    }
    mutating func preserveFirstSamples() {
        warmupRemaining = 0
    }
    mutating func offer(_ input: [Float]) throws -> Bool {
        let skip = min(warmupRemaining, input.count)
        warmupRemaining -= skip
        let audio = input.dropFirst(skip)
        guard !audio.isEmpty else { return false }
        guard audio.count <= Self.limit - pending.count else { throw Failure.overload }
        let result = gain.process(Array(audio))
        let level = min(1, max(0, result.rawRMS * 4.0))
        pendingAudioLevel = level
        lastVoiced = result.lastVoiced
        speech = speech || result.anyVoiced
        activeSamples += result.voicedSamples
        if result.anyVoiced {
            trailingSilence = result.trailingUnvoicedSamples
        } else {
            trailingSilence += result.samples.count
        }
        pending.append(contentsOf: result.samples)
        if scheduled { return false }
        scheduled = true
        return true
    }
    mutating func pollAudioLevel(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Float? {
        guard warmupRemaining == 0, let level = pendingAudioLevel, now - lastAudioLevelAt >= Self.audioLevelInterval else { return nil }
        pendingAudioLevel = nil
        lastAudioLevelAt = now
        return level
    }
    struct Batch {
        let samples: [Float]
        let speech: Bool
        let trailingSilence: Int
        let activeSamples: Int
        let noiseFloorRMS: Float
    }
    mutating func take() -> Batch? {
        guard !pending.isEmpty else { scheduled = false; return nil }
        let batch = Batch(
            samples: pending,
            speech: speech,
            trailingSilence: trailingSilence,
            activeSamples: activeSamples,
            noiseFloorRMS: gain.noiseFloorRMS
        )
        pending = []; speech = false; trailingSilence = 0; activeSamples = 0
        return batch
    }
}

enum StreamingSpeechPcmCodec {
    static let maxPrefillSamples = 16_000 * 30 // 30s @ 16kHz Int16

    static func decodePcm16LittleEndian(_ pcm16: Data) -> [Float] {
        let sampleCount = pcm16.count / 2
        guard sampleCount > 0 else { return [] }
        return pcm16.withUnsafeBytes { rawBuffer in
            let bound = rawBuffer.bindMemory(to: UInt8.self)
            var out: [Float] = []
            out.reserveCapacity(sampleCount)
            for i in 0..<sampleCount {
                let lo = UInt16(bound[i * 2])
                let hi = UInt16(bound[i * 2 + 1])
                let sample = Int16(bitPattern: lo | (hi << 8))
                out.append(Float(sample) / 32768.0)
            }
            return out
        }
    }

    static func decodePcm16Base64(_ base64: String) -> [Float]? {
        let trimmed = base64.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = Data(base64Encoded: trimmed),
              data.count % 2 == 0 else {
            return nil
        }
        return decodePcm16LittleEndian(data)
    }

    static func transcribeOfflineSamples(
        _ samples: [Float],
        rollbackPrefix: @escaping ([Int32], Int) -> [Int32],
        decode: @escaping ([Float], [Int32]) -> (text: String, tokens: [Int32])?,
        shouldContinue: @escaping () -> Bool
    ) throws -> String {
        var gain = SpeechGain()
        var window = SpeechWindow()
        let chunkSize = SpeechWindow.sampleRate * 2 // 2s chunks matching Qwen3-ASR stride
        var offset = 0
        while offset < samples.count {
            let end = min(samples.count, offset + chunkSize)
            let slice = Array(samples[offset..<end])
            let processed = gain.process(slice)
            let isLast = end >= samples.count
            try window.append(
                processed.samples,
                speech: processed.anyVoiced || !window.samples.isEmpty,
                trailingSilence: processed.trailingUnvoicedSamples,
                activeSamples: processed.voicedSamples,
                noiseFloorRMS: processed.noiseFloorRMS,
                final: isLast,
                shouldEmitNonFinal: { !isLast && shouldContinue() },
                shouldContinue: shouldContinue,
                rollbackPrefix: rollbackPrefix,
                decode: decode
            ) { _ in }
            offset = end
        }
        return try window.finish(
            shouldContinue: shouldContinue,
            rollbackPrefix: rollbackPrefix,
            decode: decode
        )
    }
}
