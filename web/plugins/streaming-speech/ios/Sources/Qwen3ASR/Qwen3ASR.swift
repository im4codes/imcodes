import Foundation
import MLXCommon
import MLX
import MLXNN
import MLXFast
import AudioCommon

/// Optional decoder tunables for `Qwen3ASRModel.transcribe(audio:options:)`.
///
/// Defaults match the historical greedy behaviour of `transcribe(audio:)`
/// so existing callers see zero change. Tune these when greedy decoding
/// collapses onto a single token (typical on silence or ambiguous phonemes).
///
/// The struct also carries the "long-input auto-escalation" knobs used by
/// the public `transcribe(...)` entry points to bound greedy degeneration
/// on >15 s audio without affecting short-clip behaviour. See
/// `adaptedFor(audioDurationSeconds:)`.
public struct Qwen3DecodingOptions: Sendable {
    /// Cap on decoder output per chunk.
    public var maxTokens: Int = 448

    /// Optional language hint ("en", "zh", …). `nil` = auto-detect.
    public var language: String?

    /// Context hint prepended to the decoder prompt.
    public var context: String?

    /// HuggingFace-style repetition penalty. Divides the logits of tokens
    /// already generated this chunk by this factor before `argMax`.
    /// `1.0` disables; `1.1`–`1.3` is the common tuning range.
    public var repetitionPenalty: Float = 1.0

    /// If > 0, masks any next-token whose emission would form a repeated
    /// n-gram of this size. `0` disables.
    public var noRepeatNgramSize: Int = 0

    /// `0` = greedy (argmax). `> 0` = sample with this temperature via
    /// Gumbel-max. Higher = more random.
    public var temperature: Float = 0.0

    /// Adaptive decoding threshold. When the input audio is longer than this
    /// many seconds AND the caller has left `noRepeatNgramSize` at 0 (the
    /// default greedy path), the public `transcribe(...)` entry points
    /// auto-escalate `noRepeatNgramSize` to `longInputNoRepeatNgramSize`
    /// before forwarding into `generateText`. This bounds the 0.6B
    /// greedy-decode degeneration observed on long-form audio without
    /// affecting short clips. Set to `.infinity` to disable entirely.
    public var longInputThresholdSeconds: Double = 15.0

    /// n-gram size applied by the long-input auto-escalation path. Only
    /// used when the threshold above triggers AND the caller hasn't
    /// already set a custom `noRepeatNgramSize`. 3 mirrors the slow-path
    /// default in `E2EQwen3DecodingOptionsTests`.
    public var longInputNoRepeatNgramSize: Int = 3

    public init(
        maxTokens: Int = 448,
        language: String? = nil,
        context: String? = nil,
        repetitionPenalty: Float = 1.0,
        noRepeatNgramSize: Int = 0,
        temperature: Float = 0.0,
        longInputThresholdSeconds: Double = 15.0,
        longInputNoRepeatNgramSize: Int = 3
    ) {
        self.maxTokens = maxTokens
        self.language = language
        self.context = context
        self.repetitionPenalty = repetitionPenalty
        self.noRepeatNgramSize = noRepeatNgramSize
        self.temperature = temperature
        self.longInputThresholdSeconds = longInputThresholdSeconds
        self.longInputNoRepeatNgramSize = longInputNoRepeatNgramSize
    }

    /// Length-gated auto-escalation. Returns a copy with
    /// `noRepeatNgramSize` bumped to `longInputNoRepeatNgramSize` IFF
    ///   1. `audioDurationSeconds > longInputThresholdSeconds`, AND
    ///   2. the caller left `noRepeatNgramSize` at 0 (default greedy), AND
    ///   3. `longInputNoRepeatNgramSize > 0` (escalation not disabled).
    /// Otherwise returns `self` unchanged.
    ///
    /// Any caller that has explicitly tuned `noRepeatNgramSize` — including
    /// setting it to a non-3 value — is honoured. This preserves the
    /// fast-path / slow-path routing semantics in `isGreedyFastPath`.
    func adaptedFor(audioDurationSeconds: Double) -> Qwen3DecodingOptions {
        guard audioDurationSeconds > longInputThresholdSeconds,
              noRepeatNgramSize == 0,
              longInputNoRepeatNgramSize > 0 else {
            return self
        }
        var copy = self
        copy.noRepeatNgramSize = longInputNoRepeatNgramSize
        return copy
    }
}

/// Special token IDs for Qwen3-ASR
public struct Qwen3ASRTokens: Sendable {
    public static let audioTokenId = 151676        // <|audio_pad|>
    public static let audioStartTokenId = 151669   // <|audio_start|>
    public static let audioEndTokenId = 151670     // <|audio_end|>
    public static let eosTokenId = 151645          // <|im_end|>
    public static let padTokenId = 151643          // <|endoftext|>
    public static let imStartTokenId = 151644      // <|im_start|>
    public static let imEndTokenId = 151645        // <|im_end|>
    public static let timestampTokenId = 151705    // <|timestamp|>
    public static let asrTextTokenId = 151704      // <asr_text>
    public static let newlineTokenId = 198         // \n
    public static let systemTokenId = 8948         // system
    public static let userTokenId = 872            // user
    public static let assistantTokenId = 77091     // assistant
}

/// Main Qwen3-ASR model for speech recognition.
///
/// - Warning: This class is not thread-safe. Create separate instances for concurrent use.
public class Qwen3ASRModel {
    /// Default HuggingFace model identifier — the 0.6B 4-bit MLX bundle.
    /// Mirrors `ASRModelSize.small.modelId`; kept as a top-level constant so
    /// the AudioServer registry and other call sites have a single SSOT.
    public static let defaultModelId = "aufklarer/Qwen3-ASR-0.6B-MLX-4bit"

    /// 1.7B 8-bit MLX bundle — higher-capacity sibling of the default.
    public static let largeModelId = "aufklarer/Qwen3-ASR-1.7B-MLX-8bit"

    /// CoreML-packaged variant for Neural Engine deployment.
    public static let coreMLModelId = "aufklarer/Qwen3-ASR-CoreML"

    public let audioEncoder: Qwen3AudioEncoder
    public let featureExtractor: WhisperFeatureExtractor
    public var textDecoder: QuantizedTextModel?

    /// Tokenizer for decoding output tokens
    private var tokenizer: Qwen3Tokenizer?

    /// Text decoder config
    public let textConfig: TextDecoderConfig

    /// Whether the model weights are loaded and ready for inference.
    var _isLoaded = true

    /// Cached KV states for identical leading system/user prompt tokens and
    /// unchanged 8s leading audio blocks across streaming strides.
    private var cachedPromptPrefixIds: [Int32]?
    private var cachedPromptKV: [(MLXArray, MLXArray)]?
    private var cachedAudioPrefixIds: [Int32]?
    private var cachedAudioBlockId: UInt64?
    private var cachedAudioKV: [(MLXArray, MLXArray)]?

    /// Registration in the shared cache-budget coordinator. Released by
    /// `unload()` or automatically when this model is destroyed.
    var mlxCacheLimitLease: Qwen3ASRCacheLimitCoordinator.Lease? = MLXCacheLimitCoordinator.shared.acquireDefault()

    init(
        audioConfig: Qwen3AudioEncoderConfig = .default,
        textConfig: TextDecoderConfig = .small
    ) {
        self.audioEncoder = Qwen3AudioEncoder(config: audioConfig)
        self.featureExtractor = WhisperFeatureExtractor()
        self.textConfig = textConfig
        // Text decoder will be initialized when loading weights
        self.textDecoder = nil
    }

    /// Set tokenizer for text decoding
    func setTokenizer(_ tokenizer: Qwen3Tokenizer) {
        self.tokenizer = tokenizer
    }

    /// Initialize text decoder (called after loading)
    func initializeTextDecoder() {
        self.textDecoder = QuantizedTextModel(config: textConfig)
    }

    // MARK: - Batched Transcription

    /// Transcribe multiple audio chunks in a single batched decoder pass.
    ///
    /// For greedy decoding (default options) this amortises decoder weight
    /// loads across `B` independent token streams on the MLX/GPU backend.
    ///
    /// Non-greedy options fall back to serial per-chunk decoding.
    public func transcribeBatch(
        audios: [[Float]],
        sampleRate: Int = 16000,
        language: String? = nil,
        maxTokens: Int? = nil,
        context: String? = nil,
        options: Qwen3DecodingOptions = Qwen3DecodingOptions()
    ) -> [String] {
        if audios.isEmpty { return [] }

        let resolvedOptions = Self.resolveBatchDecodingOptions(
            language: language, maxTokens: maxTokens, context: context, options: options
        )

        guard Self.isGreedyFastPath(resolvedOptions) else {
            return audios.map { transcribe(audio: $0, sampleRate: sampleRate, options: resolvedOptions) }
        }

        guard let textDecoder = textDecoder else {
            return audios.map { transcribe(audio: $0, sampleRate: sampleRate, options: resolvedOptions) }
        }

        let embedsPairs: [(embeds: MLXArray, seqLen: Int)] = audios.map { audio in
            let mel = featureExtractor.process(audio, sampleRate: sampleRate)
            let batched = mel.expandedDimensions(axis: 0)
            var ae = audioEncoder(batched)
            ae = ae.expandedDimensions(axis: 0)
            return (ae, ae.dim(1))
        }

        guard Self.isExperimentalBatchedDecodeEnabled() else {
            return generateTextBatchedBulkSync(
                audioEmbedsBatch: embedsPairs,
                textDecoder: textDecoder,
                language: resolvedOptions.language,
                maxTokens: resolvedOptions.maxTokens,
                context: resolvedOptions.context
            )
        }

        // Bucket by encoder sequence length. The batched decoder currently
        // requires equal-length prefill so cache offsets stay uniform across
        // rows; mixed-duration inputs are split into independent buckets and
        // restored to the caller's original order.
        let seqLenBatches = Self.makeSeqLenBatches(
            seqLens: embedsPairs.map(\.seqLen),
            maxBatchSize: embedsPairs.count
        )
        var results = Array(repeating: "", count: embedsPairs.count)
        for indices in seqLenBatches {
            if indices.count == 1, let index = indices.first {
                let pair = embedsPairs[index]
                results[index] = generateText(
                    audioEmbeds: pair.embeds,
                    textDecoder: textDecoder,
                    language: resolvedOptions.language,
                    maxTokens: resolvedOptions.maxTokens,
                    context: resolvedOptions.context,
                    decodingOptions: resolvedOptions,
                    checkCancellation: {}
                )
                continue
            }

            let bucketPairs = indices.map { embedsPairs[$0] }
            let bucketResults = generateTextBatched(
                audioEmbedsBatch: bucketPairs,
                textDecoder: textDecoder,
                language: resolvedOptions.language,
                maxTokens: resolvedOptions.maxTokens,
                context: resolvedOptions.context
            )
            for (index, text) in zip(indices, bucketResults) {
                results[index] = text
            }
        }
        return results
    }

    /// Transcribe audio to text with explicit decoder options.
    ///
    /// The legacy `transcribe(audio:sampleRate:language:maxTokens:context:)`
    /// overload below forwards into this path with default (greedy) options.
    ///
    /// Long-input adaptive decoding: before forwarding into `generateText`,
    /// `options.adaptedFor(audioDurationSeconds:)` is applied. On audio
    /// longer than `options.longInputThresholdSeconds` (default 15 s) AND
    /// when the caller hasn't customized `noRepeatNgramSize`, the options
    /// are escalated to engage the no-repeat-n-gram slow path. Short clips
    /// are unaffected; explicit caller settings are honoured.
    public func transcribe(
        audio: [Float],
        sampleRate: Int = 16000,
        options: Qwen3DecodingOptions
    ) -> String {
        transcribeSegment(
            audio: audio, sampleRate: sampleRate, options: options,
            prefixTokens: [], checkCancellation: {}).text
    }

    /// Throwing entry point that validates model readiness and cooperatively
    /// observes cancellation using the native cancellation-aware decoder.
    public func transcribeThrowing(
        audio: [Float],
        sampleRate: Int = 16000,
        options: Qwen3DecodingOptions = Qwen3DecodingOptions()
    ) throws -> String {
        try Task.checkCancellation()
        guard _isLoaded, textDecoder != nil, tokenizer != nil else {
            throw AudioModelError.inferenceFailed(operation: "transcribe", reason: "Model is not loaded")
        }
        return try transcribeCheckingCancellation(
            audio: audio, sampleRate: sampleRate, options: options)
    }

    /// Cancellation-aware transcription for async callers.
    ///
    /// Decodes exactly like `transcribe(audio:sampleRate:options:)` but
    /// observes Swift task cancellation at cooperative checkpoints: before
    /// feature extraction, before the audio encoder, before decoder prefill,
    /// and before every decoder step on both the greedy and the
    /// repetition-aware paths. Once cancellation is observed, this throws
    /// `CancellationError` instead of returning a partial transcript. MLX
    /// work already in flight completes first, so cancellation latency is
    /// bounded by one encoder/prefill evaluation or one token step.
    ///
    /// The synchronous `transcribe` overloads keep their non-throwing
    /// contract and are not task-cancellation entry points. Use this method
    /// from request-scoped tasks (HTTP handlers, WebSocket sessions, UI
    /// tasks) where an abandoned request should release the GPU promptly.
    public func transcribeCheckingCancellation(
        audio: [Float],
        sampleRate: Int = 16000,
        options: Qwen3DecodingOptions = Qwen3DecodingOptions()
    ) throws -> String {
        try transcribeSegment(
            audio: audio, sampleRate: sampleRate, options: options,
            prefixTokens: [], checkCancellation: { try Task.checkCancellation() }).text
    }

    /// Transcribe with caller-supplied cooperative cancellation hook (e.g., generation/app-state guard).
    public func transcribeWithCancellation(
        audio: [Float],
        sampleRate: Int = 16000,
        options: Qwen3DecodingOptions = Qwen3DecodingOptions(),
        synchronizeStream: () -> Void = { Qwen3ASRModel.synchronizeMetalStream() },
        checkCancellation: () throws -> Void
    ) throws -> String {
        try transcribeSegmentWithCancellation(
            audio: audio,
            sampleRate: sampleRate,
            options: options,
            prefixTokens: [],
            synchronizeStream: synchronizeStream,
            checkCancellation: checkCancellation
        ).text
    }

    /// Transcribe an active streaming segment with optional confirmed `prefixTokens`
    /// appended after `<asr_text>` for token-level prefix rollback continuation.
    /// Returns decoded segment text plus the complete non-EOS token sequence.
    public func transcribeSegmentWithCancellation(
        audio: [Float],
        sampleRate: Int = 16000,
        options: Qwen3DecodingOptions = Qwen3DecodingOptions(),
        prefixTokens: [Int32] = [],
        synchronizeStream: () -> Void = { Qwen3ASRModel.synchronizeMetalStream() },
        checkCancellation: () throws -> Void
    ) throws -> (text: String, tokens: [Int32]) {
        guard _isLoaded, textDecoder != nil, tokenizer != nil else {
            throw AudioModelError.inferenceFailed(operation: "transcribe", reason: "Model is not loaded")
        }
        return try transcribeSegment(
            audio: audio,
            sampleRate: sampleRate,
            options: options,
            prefixTokens: prefixTokens,
            synchronizeStream: synchronizeStream,
            checkCancellation: checkCancellation
        )
    }

    /// Trim the trailing `rollbackCount` tokens after excluding EOS/PAD while snapping
    /// back across incomplete multi-byte UTF-8 BPE boundaries (`U+FFFD`).
    public func safePrefixTokensForRollback(
        _ tokens: [Int32],
        rollbackCount: Int = 5,
        expectLanguageHeader: Bool = false
    ) -> [Int32] {
        Self.safePrefixTokensForRollback(
            tokens,
            rollbackCount: rollbackCount,
            tokenizer: tokenizer,
            expectLanguageHeader: expectLanguageHeader
        )
    }

    public static func safePrefixTokensForRollback(
        _ tokens: [Int32],
        rollbackCount: Int = 5,
        tokenizer: Qwen3Tokenizer?,
        expectLanguageHeader: Bool = false
    ) -> [Int32] {
        let eos = Int32(Qwen3ASRTokens.eosTokenId)
        let pad = Int32(Qwen3ASRTokens.padTokenId)
        var end = tokens.count
        while end > 0 && (tokens[end - 1] == eos || tokens[end - 1] == pad) {
            end -= 1
        }
        // In auto-detect mode the model must finish emitting `language <Lang><asr_text>`
        // before any tokens are safe to reuse as a rollback continuation prefix.
        let headerEnd: Int
        if let asrIndex = tokens[..<end].lastIndex(of: Int32(Qwen3ASRTokens.asrTextTokenId)) {
            headerEnd = asrIndex + 1
        } else if expectLanguageHeader {
            return []
        } else {
            headerEnd = 0
        }
        let trim = max(0, rollbackCount)
        guard end - headerEnd > trim else { return [] }
        end -= trim
        if let tokenizer = tokenizer {
            while end > headerEnd {
                let decoded = tokenizer.decode(tokens: tokens[headerEnd..<end].map { Int($0) })
                if !decoded.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("\u{FFFD}") {
                    break
                }
                end -= 1
            }
        }
        return end > headerEnd ? Array(tokens[..<end]) : []
    }

    /// Shared implementation behind the synchronous and the
    /// cancellation-aware entry points. `checkCancellation` is invoked at
    /// each cooperative checkpoint; the synchronous API passes a no-op.
    private func transcribeSegment(
        audio: [Float],
        sampleRate: Int,
        options: Qwen3DecodingOptions,
        prefixTokens: [Int32],
        synchronizeStream: () -> Void = { Qwen3ASRModel.synchronizeMetalStream() },
        checkCancellation: () throws -> Void
    ) rethrows -> (text: String, tokens: [Int32]) {
        try checkCancellation()
        guard !audio.isEmpty else {
            return ("", [])
        }
        let durationSeconds = sampleRate > 0
            ? Double(audio.count) / Double(sampleRate)
            : 0.0
        let effective = options.adaptedFor(audioDurationSeconds: durationSeconds)

        let melFeatures = featureExtractor.process(audio, sampleRate: sampleRate)
        try checkCancellation()
        guard melFeatures.ndim >= 2, melFeatures.dim(1) > 0 else {
            return ("", [])
        }
        let batchedFeatures = melFeatures.expandedDimensions(axis: 0)
        var audioEmbeds = audioEncoder(batchedFeatures)
        guard audioEmbeds.dim(0) > 0 else {
            return ("", [])
        }
        let audioCacheId = audioEncoder.lastLeadingBlockCacheId
        audioEmbeds = audioEmbeds.expandedDimensions(axis: 0)
        guard let textDecoder = textDecoder else {
            let shape = audioEmbeds.shape
            return ("[Audio encoded: \(shape)] - Text decoder not loaded", [])
        }
        return try generateTextSegment(
            audioEmbeds: audioEmbeds,
            textDecoder: textDecoder,
            language: effective.language,
            maxTokens: effective.maxTokens,
            context: effective.context,
            decodingOptions: effective,
            prefixTokens: prefixTokens,
            audioBlockCacheId: audioCacheId,
            synchronizeStream: synchronizeStream,
            checkCancellation: checkCancellation
        )
    }

    /// Transcribe audio to text
    ///
    /// Long-input adaptive decoding: the legacy overload constructs a
    /// default `Qwen3DecodingOptions` and routes through the same
    /// length-gated escalation as the options-based path. Callers who pin
    /// `noRepeatNgramSize` via `Qwen3DecodingOptions` directly are out of
    /// scope here (they reach the other overload).
    public func transcribe(
        audio: [Float],
        sampleRate: Int = 16000,
        language: String? = nil,
        maxTokens: Int = 448,
        context: String? = nil
    ) -> String {
        guard !audio.isEmpty else {
            return ""
        }
        let durationSeconds = sampleRate > 0
            ? Double(audio.count) / Double(sampleRate)
            : 0.0
        let baseOptions = Qwen3DecodingOptions(
            maxTokens: maxTokens, language: language, context: context)
        let effective = baseOptions.adaptedFor(audioDurationSeconds: durationSeconds)

        // Extract mel features
        let melFeatures = featureExtractor.process(audio, sampleRate: sampleRate)
        guard melFeatures.ndim >= 2, melFeatures.dim(1) > 0 else {
            return ""
        }

        // Add batch dimension: [mel, time] -> [1, mel, time]
        let batchedFeatures = melFeatures.expandedDimensions(axis: 0)

        // Encode audio - returns [time, features] without batch dim (matching Python)
        var audioEmbeds = audioEncoder(batchedFeatures)
        guard audioEmbeds.dim(0) > 0 else {
            return ""
        }

        // Add batch dimension for consistency: [time, features] -> [1, time, features]
        audioEmbeds = audioEmbeds.expandedDimensions(axis: 0)

        // Check if text decoder is loaded
        guard let textDecoder = textDecoder else {
            let shape = audioEmbeds.shape
            return "[Audio encoded: \(shape)] - Text decoder not loaded"
        }

        // Long-form audio that triggered escalation routes through the
        // options-aware codepath (which calls `isGreedyFastPath` and falls
        // out to `generateSlow`); short clips with default greedy take the
        // legacy fast-path call shape, bit-identical to today.
        // Mirror `isGreedyFastPath` exactly so the two routes stay in sync
        // even if a fourth decoder knob is added later.
        if !Self.isGreedyFastPath(effective) {
            return generateText(
                audioEmbeds: audioEmbeds,
                textDecoder: textDecoder,
                language: effective.language,
                maxTokens: effective.maxTokens,
                context: effective.context,
                decodingOptions: effective,
                checkCancellation: {}
            )
        }
        return generateText(
            audioEmbeds: audioEmbeds,
            textDecoder: textDecoder,
            language: effective.language,
            maxTokens: effective.maxTokens,
            context: effective.context,
            checkCancellation: {}
        )
    }

    /// Drain pending MLX GPU work without releasing cached Metal buffers.
    public static func synchronizeMetalStream() {
        StreamOrDevice.default.stream.synchronize()
    }

    /// Run `body` and guarantee `synchronizeStream()` executes in `defer`, enabling callers
    /// to skip synchronous Metal synchronization and defer cleanup when backgrounded.
    static func withStreamCleanup<T>(
        synchronizeStream: () -> Void = { synchronizeMetalStream() },
        body: () throws -> T
    ) rethrows -> T {
        defer {
            // Speculative greedy work can still be running at EOS or
            // cancellation. Wait for its buffers to become reusable before
            // decoder scratch arrays go out of scope, while keeping the
            // bounded Metal cache pool warm across consecutive steps.
            synchronizeStream()
        }
        return try body()
    }

    /// Drain pending MLX GPU work and release cached scratch Metal buffers.
    /// Call at session teardown or memory warnings, never between streaming steps.
    public static func clearMetalCache() {
        StreamOrDevice.default.stream.synchronize()
        Memory.clearCache()
    }

    /// Current MLX spare freed-buffer cache usage in bytes.
    public static var currentMetalCacheBytes: Int {
        Memory.cacheMemory
    }

    /// Drop cached prefix KV states and leading encoder block buffers on session teardown
    /// or memory pressure so transient ~18 MB prefix state does not outlive a capture.
    public func clearInferenceCaches() {
        cachedPromptPrefixIds = nil
        cachedPromptKV = nil
        clearAudioSegmentCache()
    }

    /// Drop stale audio-segment KV and encoder window buffers at live streaming segment
    /// boundaries while keeping the reusable system/user prompt prefix KV cache warm.
    public func clearAudioSegmentCache() {
        cachedAudioPrefixIds = nil
        cachedAudioBlockId = nil
        cachedAudioKV = nil
        audioEncoder.clearWindowCache()
    }

    /// Generate text from audio embeddings.
    ///
    /// When `decodingOptions` is supplied, the decoder loop applies an
    /// HF-style repetition penalty, an optional no-repeat n-gram mask, and
    /// optional temperature sampling before each token selection. With the
    /// default `Qwen3DecodingOptions()` (repetition=1.0, no-repeat=0,
    /// temperature=0) behaviour is bit-identical to plain greedy.
    ///
    /// `checkCancellation` is invoked before decoder prefill and forwarded
    /// to the decoder loop, which invokes it before each token's work is
    /// submitted. Synchronous callers pass a no-op closure.
    func generateText(
        audioEmbeds: MLXArray,
        textDecoder: QuantizedTextModel,
        language: String?,
        maxTokens: Int,
        context: String? = nil,
        decodingOptions: Qwen3DecodingOptions = Qwen3DecodingOptions(),
        synchronizeStream: () -> Void = { synchronizeMetalStream() },
        checkCancellation: () throws -> Void
    ) rethrows -> String {
        try generateTextSegment(
            audioEmbeds: audioEmbeds,
            textDecoder: textDecoder,
            language: language,
            maxTokens: maxTokens,
            context: context,
            decodingOptions: decodingOptions,
            prefixTokens: [],
            synchronizeStream: synchronizeStream,
            checkCancellation: checkCancellation
        ).text
    }

    func generateTextSegment(
        audioEmbeds: MLXArray,
        textDecoder: QuantizedTextModel,
        language: String?,
        maxTokens: Int,
        context: String? = nil,
        decodingOptions: Qwen3DecodingOptions = Qwen3DecodingOptions(),
        prefixTokens: [Int32] = [],
        audioBlockCacheId: UInt64? = nil,
        synchronizeStream: () -> Void = { synchronizeMetalStream() },
        checkCancellation: () throws -> Void
    ) rethrows -> (text: String, tokens: [Int32]) {
        try Self.withStreamCleanup(synchronizeStream: synchronizeStream) {
            try generateTextSegmentImpl(
                audioEmbeds: audioEmbeds, textDecoder: textDecoder,
                language: language, maxTokens: maxTokens, context: context,
                decodingOptions: decodingOptions, prefixTokens: prefixTokens,
                audioBlockCacheId: audioBlockCacheId,
                checkCancellation: checkCancellation)
        }
    }

    private func generateTextSegmentImpl(
        audioEmbeds: MLXArray,
        textDecoder: QuantizedTextModel,
        language: String?,
        maxTokens: Int,
        context: String?,
        decodingOptions: Qwen3DecodingOptions,
        prefixTokens: [Int32],
        audioBlockCacheId: UInt64? = nil,
        checkCancellation: () throws -> Void
    ) rethrows -> (text: String, tokens: [Int32]) {
        let (prefixTokenIds, suffixTokenIds) = Self.buildPromptTokenIds(
            language: language, context: context, tokenizer: tokenizer, prefixTokens: prefixTokens)

        // First pass: process input embeddings, reusing frozen prefix/leading-block KV state
        // on the greedy fast path when unchanged across streaming strides.
        try checkCancellation()
        let generatedTokens: [Int32]
        if Self.isGreedyFastPath(decodingOptions) {
            let audioCount = audioEmbeds.dim(1)
            let leadingAudioTokens = (audioEncoder.config.nWindowInfer / (audioEncoder.config.nWindow * 2)) * 13
            let suffixEmbeds = textDecoder.embedTokens(MLXArray(suffixTokenIds).expandedDimensions(axis: 0))

            let kvCache: [TextLayerKVCache]
            let tailEmbeds: MLXArray

            if let blockId = audioBlockCacheId,
               audioCount >= leadingAudioTokens,
               cachedAudioBlockId == blockId,
               cachedAudioPrefixIds == prefixTokenIds,
               let audioKV = cachedAudioKV {
                kvCache = textDecoder.makeKVCache(prefix: audioKV, step: 256)
                tailEmbeds = audioCount > leadingAudioTokens
                    ? concatenated([audioEmbeds[0..., leadingAudioTokens..<audioCount, 0...], suffixEmbeds], axis: 1)
                    : suffixEmbeds
            } else {
                if cachedPromptPrefixIds == prefixTokenIds, let promptKV = cachedPromptKV {
                    kvCache = textDecoder.makeKVCache(prefix: promptKV, step: 256)
                    tailEmbeds = concatenated([audioEmbeds, suffixEmbeds], axis: 1)
                } else {
                    kvCache = textDecoder.makeKVCache(step: 256)
                    let prefixEmbeds = textDecoder.embedTokens(MLXArray(prefixTokenIds).expandedDimensions(axis: 0))
                    _ = textDecoder.callWithKVCache(inputsEmbeds: prefixEmbeds, cache: kvCache)
                    let snap: [(MLXArray, MLXArray)] = kvCache.compactMap { layerCache in
                        guard let (k, v) = layerCache.activeSlices else { return nil }
                        return (contiguous(k), contiguous(v))
                    }
                    if snap.count == kvCache.count {
                        MLX.eval(snap.flatMap { [$0.0, $0.1] })
                        cachedPromptPrefixIds = prefixTokenIds
                        cachedPromptKV = snap
                    }
                    tailEmbeds = concatenated([audioEmbeds, suffixEmbeds], axis: 1)
                }
            }

            let hiddenStates = textDecoder.callWithKVCache(inputsEmbeds: tailEmbeds, cache: kvCache)
            var pendingAudioSnap: (prefixIds: [Int32], blockId: UInt64, snap: [(MLXArray, MLXArray)])?
            if let blockId = audioBlockCacheId,
               audioCount >= leadingAudioTokens,
               (cachedAudioBlockId != blockId || cachedAudioPrefixIds != prefixTokenIds) {
                let targetLen = prefixTokenIds.count + leadingAudioTokens
                let snap: [(MLXArray, MLXArray)] = kvCache.compactMap { layerCache in
                    guard layerCache.offset >= targetLen,
                          let k = layerCache.keys,
                          let v = layerCache.values else { return nil }
                    return (contiguous(k[0..., 0..., 0..<targetLen, 0...]),
                            contiguous(v[0..., 0..., 0..<targetLen, 0...]))
                }
                if snap.count == kvCache.count {
                    pendingAudioSnap = (prefixTokenIds, blockId, snap)
                }
            }
            let seqLen = hiddenStates.dim(1)
            let logits = textDecoder.embedTokens.asLinear(hiddenStates[0..., (seqLen - 1)..<seqLen, 0...])
            generatedTokens = try Self.generateGreedyAsyncEvalKVCache(
                textDecoder: textDecoder,
                initialLogits: logits,
                cache: kvCache,
                maxTokens: maxTokens,
                checkCancellation: checkCancellation
            )
            if let pending = pendingAudioSnap {
                MLX.eval(pending.snap.flatMap { [$0.0, $0.1] })
                cachedAudioPrefixIds = pending.prefixIds
                cachedAudioBlockId = pending.blockId
                cachedAudioKV = pending.snap
            }
        } else {
            let inputEmbeds = Self.buildInputEmbeds(
                audioEmbeds: audioEmbeds,
                audioTokenCount: audioEmbeds.dim(1),
                prefixTokenIds: prefixTokenIds,
                suffixTokenIds: suffixTokenIds,
                audioStartIndex: prefixTokenIds.count,
                textDecoder: textDecoder
            )
            let (hiddenStates, cache) = textDecoder(inputsEmbeds: inputEmbeds, cache: nil)
            let seqLen = hiddenStates.dim(1)
            let logits = textDecoder.embedTokens.asLinear(hiddenStates[0..., (seqLen - 1)..<seqLen, 0...])
            generatedTokens = try Self.generateSlow(
                textDecoder: textDecoder,
                initialLogits: logits,
                cache: cache,
                maxTokens: maxTokens,
                options: decodingOptions,
                checkCancellation: checkCancellation
            )
        }

        let eos = Int32(Qwen3ASRTokens.eosTokenId)
        let pad = Int32(Qwen3ASRTokens.padTokenId)
        var continuation = generatedTokens
        while let last = continuation.last, last == eos || last == pad {
            continuation.removeLast()
        }
        let fullTokens = prefixTokens + continuation
        let expectLanguageHeader = Self.resolveLanguage(language) == nil
        let text = Self.decodeTokenBatch(
            allTokens: [fullTokens],
            tokenizer: tokenizer,
            expectLanguageHeader: expectLanguageHeader
        )[0]
        return (text, fullTokens)
    }

    /// Greedy with default options: temperature 0, no repetition penalty,
    /// no n-gram blocking. The double-buffered asyncEval loop only kicks
    /// in for this configuration so we can guarantee bit-identical token
    /// sequences vs. the legacy `argMax(...).item()` decoder.
    static func isGreedyFastPath(_ options: Qwen3DecodingOptions) -> Bool {
        return options.repetitionPenalty == 1.0
            && options.noRepeatNgramSize == 0
            && options.temperature == 0.0
    }

    static func resolveBatchDecodingOptions(
        language: String?,
        maxTokens: Int?,
        context: String?,
        options: Qwen3DecodingOptions
    ) -> Qwen3DecodingOptions {
        var resolved = options
        if let language {
            resolved.language = language
        }
        if let maxTokens {
            resolved.maxTokens = maxTokens
        }
        if let context {
            resolved.context = context
        }
        return resolved
    }

    static func isExperimentalBatchedDecodeEnabled() -> Bool {
        ProcessInfo.processInfo.environment["QWEN3_ASR_EXPERIMENTAL_BATCH_DECODE"] == "1"
    }

    /// Return input indices grouped by encoder sequence length, bounded by
    /// `maxBatchSize`. Order within each bucket follows the input order so
    /// equal-length fixed chunks keep deterministic batching behaviour.
    static func makeSeqLenBatches(seqLens: [Int], maxBatchSize: Int) -> [[Int]] {
        guard !seqLens.isEmpty else { return [] }
        let cappedBatchSize = max(1, maxBatchSize)
        var bucketsBySeqLen: [Int: [[Int]]] = [:]
        var orderedSeqLens: [Int] = []

        for (index, seqLen) in seqLens.enumerated() {
            if bucketsBySeqLen[seqLen] == nil {
                bucketsBySeqLen[seqLen] = [[]]
                orderedSeqLens.append(seqLen)
            }
            var batches = bucketsBySeqLen[seqLen]!
            if batches[batches.count - 1].count >= cappedBatchSize {
                batches.append([])
            }
            batches[batches.count - 1].append(index)
            bucketsBySeqLen[seqLen] = batches
        }

        return orderedSeqLens.flatMap { bucketsBySeqLen[$0] ?? [] }
    }

    /// Detect a runaway periodic repetition loop at the tail of `tokens`.
    /// Returns the truncation index (start of the repeating suffix) when
    /// the tail ends in `minRepeats` consecutive identical cycles of length
    /// `p` (`minPeriod...maxPeriod`; `p == 1` enforces at least 8 repeats to
    /// protect normal repeated tokens such as multi-digit zeros `"10000000"`).
    public static func detectTrailingRepetitionLoop(
        in tokens: [Int32],
        minPeriod: Int = 1,
        maxPeriod: Int = 12,
        minRepeats: Int = 4
    ) -> Int? {
        let loPeriod = max(1, minPeriod)
        let hiPeriod = max(loPeriod, maxPeriod)
        let count = tokens.count
        guard count > 0 else { return nil }
        for period in loPeriod...hiPeriod {
            let requiredRepeats = period == 1 ? max(minRepeats, 8) : max(2, minRepeats)
            let span = period * requiredRepeats
            guard count >= span else { continue }
            let start = count - span
            var matched = true
            var idx = count - 1
            while idx >= start + period {
                if tokens[idx] != tokens[idx - period] {
                    matched = false
                    break
                }
                idx -= 1
            }
            if matched {
                return start
            }
        }
        return nil
    }

    /// Double-buffered greedy decode loop. The key trick is to keep the
    /// "next token" as a lazy 0-D `MLXArray` (the result of `argMax`),
    /// build the *next* step's forward pass on top of it (still lazy),
    /// then call `MLX.asyncEval` so the GPU starts computing step N+1
    /// before we sync step N's int32 to CPU. The host-side EOS check
    /// and `generatedTokens.append` then overlap with the in-flight GPU
    /// work for step N+1 instead of stalling between every token.
    ///
    /// Greedy correctness invariant: argMax is deterministic, so this
    /// produces the exact same token sequence as the legacy loop on
    /// matching inputs.
    ///
    /// Cooperative cancellation: `checkCancellation` runs exactly once
    /// before each token's decoder work is submitted — here for token 0
    /// (the first `asyncEval` also forces the prefill), then inside the
    /// loop before every speculative N+1 graph. A throw abandons the
    /// in-flight step; nothing further is queued on the GPU.
    static func generateGreedyAsyncEvalKVCache(
        textDecoder: QuantizedTextModel,
        initialLogits: MLXArray,
        cache: [TextLayerKVCache],
        maxTokens: Int,
        checkCancellation: () throws -> Void
    ) rethrows -> [Int32] {
        var generatedTokens: [Int32] = []
        guard maxTokens > 0 else { return generatedTokens }
        try checkCancellation()

        func enqueueEval(_ token: MLXArray) {
            var targets: [MLXArray] = []
            targets.reserveCapacity(1 + cache.count * 2)
            targets.append(token)
            for layerCache in cache {
                if let k = layerCache.keys, let v = layerCache.values {
                    targets.append(k)
                    targets.append(v)
                }
            }
            asyncEval(targets)
        }

        // Cast argMax explicitly from uint32 to int32 for quantized embedding dispatch parity.
        var nextTokenArr = argMax(initialLogits, axis: -1).squeezed().asType(.int32)
        enqueueEval(nextTokenArr)

        let eosToken = Int32(Qwen3ASRTokens.eosTokenId)

        for step in 0..<maxTokens {
            var nextTokenArrN1: MLXArray? = nil
            if step + 1 < maxTokens {
                try checkCancellation()
                let nextEmbed = textDecoder.embedTokens(
                    nextTokenArr.expandedDimensions(axis: 0).expandedDimensions(axis: 0)
                )
                let hiddenN1 = textDecoder.callWithKVCache(inputsEmbeds: nextEmbed, cache: cache)
                let logitsN1 = textDecoder.embedTokens.asLinear(hiddenN1[0..., (-1)..., .ellipsis])
                let argN1 = argMax(logitsN1, axis: -1).squeezed().asType(.int32)
                enqueueEval(argN1)
                nextTokenArrN1 = argN1
            }

            let nextToken = nextTokenArr.item(Int32.self)
            generatedTokens.append(nextToken)
            if nextToken == eosToken { break }
            if let truncIndex = Self.detectTrailingRepetitionLoop(in: generatedTokens) {
                generatedTokens.removeSubrange(truncIndex...)
                break
            }

            guard let advancedToken = nextTokenArrN1 else { break }
            nextTokenArr = advancedToken
        }
        return generatedTokens
    }

    // MARK: - Batched Greedy Decode
    //
    // Default path: serial per-row decoder forwards with one batched token
    // sync per step. This keeps row-level correctness identical to serial
    // transcribe while removing the naive B scalar `.item()` sync points.
    //
    // Experimental path (`QWEN3_ASR_EXPERIMENTAL_BATCH_DECODE=1`): true
    // [B,1,H] decoder forward with stacked KV cache, bucketed by encoder
    // sequence length. This is closer to vLLM/SGLang continuous batching but
    // remains gated until row-level correctness is resolved.

    func generateTextBatchedBulkSync(
        audioEmbedsBatch: [(embeds: MLXArray, seqLen: Int)],
        textDecoder: QuantizedTextModel,
        language: String?,
        maxTokens: Int,
        context: String? = nil
    ) -> [String] {
        let B = audioEmbedsBatch.count
        if B == 0 { return [] }
        let expectLanguageHeader = Self.resolveLanguage(language) == nil
        if maxTokens <= 0 {
            return Self.decodeTokenBatch(
                allTokens: Array(repeating: [], count: B),
                tokenizer: tokenizer,
                expectLanguageHeader: expectLanguageHeader
            )
        }

        let (prefixTokenIds, suffixTokenIds) = Self.buildPromptTokenIds(
            language: language, context: context, tokenizer: tokenizer
        )
        let prefixLen = prefixTokenIds.count

        var itemCaches: [[(MLXArray, MLXArray)]] = []
        var currentItemTokenIds: [MLXArray] = []

        for pair in audioEmbedsBatch {
            let inputEmbeds = Self.buildInputEmbeds(
                audioEmbeds: pair.embeds,
                audioTokenCount: pair.seqLen,
                prefixTokenIds: prefixTokenIds,
                suffixTokenIds: suffixTokenIds,
                audioStartIndex: prefixLen,
                textDecoder: textDecoder
            )

            let (hiddenStates, itemCache) = textDecoder(inputsEmbeds: inputEmbeds)
            let seqLen = hiddenStates.dim(1)
            let lastHidden = hiddenStates[0..., (seqLen - 1)..<seqLen, 0...]
            let logits = textDecoder.embedTokens.asLinear(lastHidden)
            currentItemTokenIds.append(argMax(logits, axis: -1).asType(.int32))
            itemCaches.append(itemCache)
        }

        var currentBatchTokenIds = concatenated(currentItemTokenIds, axis: 0)  // [B, 1]
        asyncEval(currentBatchTokenIds)

        let eosToken = Int32(Qwen3ASRTokens.eosTokenId)
        var finished = [Bool](repeating: false, count: B)
        var allTokens: [[Int32]] = (0..<B).map { _ in [] }

        for step in 0..<maxTokens {
            var nextItemTokenIds: [MLXArray]?
            var nextItemCaches: [[(MLXArray, MLXArray)]]?
            var nextBatchTokenIds: MLXArray?

            if step + 1 < maxTokens {
                var stagedTokens: [MLXArray] = []
                var stagedCaches: [[(MLXArray, MLXArray)]] = []
                for b in 0..<B {
                    if finished[b] {
                        stagedTokens.append(currentItemTokenIds[b])
                        stagedCaches.append(itemCaches[b])
                        continue
                    }

                    let tokenEmbeds = textDecoder.embedTokens(currentItemTokenIds[b])
                    let (hiddenStates, newCache) = textDecoder(inputsEmbeds: tokenEmbeds, cache: itemCaches[b])
                    let lastHidden = hiddenStates[0..., (-1)..., .ellipsis]
                    let logits = textDecoder.embedTokens.asLinear(lastHidden)
                    stagedTokens.append(argMax(logits, axis: -1).asType(.int32))
                    stagedCaches.append(newCache)
                }

                let stagedBatch = concatenated(stagedTokens, axis: 0)
                asyncEval(stagedBatch)
                nextItemTokenIds = stagedTokens
                nextItemCaches = stagedCaches
                nextBatchTokenIds = stagedBatch
            }

            // One CPU synchronization per decode step for the whole batch,
            // rather than B scalar `.item()` calls. Decoder forwards remain
            // per-item, so this path preserves serial row correctness while
            // removing the dominant host sync pattern from naive batching.
            let tokenValues = currentBatchTokenIds.reshaped([B]).asArray(Int32.self)
            for b in 0..<B {
                if finished[b] { continue }
                let t = tokenValues[b]
                allTokens[b].append(t)
                if t == eosToken { finished[b] = true }
            }

            if finished.allSatisfy({ $0 }) { break }
            guard let nextItemTokenIds, let nextItemCaches, let nextBatchTokenIds else { break }
            currentItemTokenIds = nextItemTokenIds
            itemCaches = nextItemCaches
            currentBatchTokenIds = nextBatchTokenIds
        }

        return Self.decodeTokenBatch(
            allTokens: allTokens,
            tokenizer: tokenizer,
            expectLanguageHeader: expectLanguageHeader
        )
    }

    func generateTextBatched(
        audioEmbedsBatch: [(embeds: MLXArray, seqLen: Int)],
        textDecoder: QuantizedTextModel,
        language: String?,
        maxTokens: Int,
        context: String? = nil
    ) -> [String] {
        let B = audioEmbedsBatch.count
        if B == 0 { return [] }
        let expectLanguageHeader = Self.resolveLanguage(language) == nil
        if maxTokens <= 0 {
            return Self.decodeTokenBatch(
                allTokens: Array(repeating: [], count: B),
                tokenizer: tokenizer,
                expectLanguageHeader: expectLanguageHeader
            )
        }

        precondition(
            audioEmbedsBatch.allSatisfy { $0.seqLen == audioEmbedsBatch[0].seqLen },
            "generateTextBatched currently requires equal-length audio encoder outputs"
        )

        let eosToken = Int32(Qwen3ASRTokens.eosTokenId)

        // Phase 1: Build prompt token IDs for each item.
        // All items share the same prefix tokens; only the audio_pad count differs.
        let (prefixTokenIds, suffixTokenIds) = Self.buildPromptTokenIds(
            language: language, context: context, tokenizer: tokenizer
        )
        let prefixLen = prefixTokenIds.count

        var perItemInputEmbeds: [MLXArray] = []

        for pair in audioEmbedsBatch {
            let inputEmbeds = Self.buildInputEmbeds(
                audioEmbeds: pair.embeds,
                audioTokenCount: pair.seqLen,
                prefixTokenIds: prefixTokenIds,
                suffixTokenIds: suffixTokenIds,
                audioStartIndex: prefixLen,
                textDecoder: textDecoder
            )
            perItemInputEmbeds.append(inputEmbeds.squeezed(axis: 0))
        }

        // Phase 2: Prefill each chunk independently, then stack the KV cache
        // into one batched cache. This preserves the exact single-item prefill
        // semantics while still letting the autoregressive decode loop run as
        // one [B, 1, H] stream. Batched prefill can be revisited once it has a
        // bit-exact regression test against the serial path.
        var itemCaches: [[(MLXArray, MLXArray)]] = []
        var itemFirstTokenIds: [MLXArray] = []
        for inputEmbeds in perItemInputEmbeds {
            let itemInput = inputEmbeds.expandedDimensions(axis: 0)
            let (hiddenStates, itemCache) = textDecoder(inputsEmbeds: itemInput)
            let seqLen = hiddenStates.dim(1)
            let lastHidden = hiddenStates[0..., (seqLen - 1)..<seqLen, 0...]
            let logits = textDecoder.embedTokens.asLinear(lastHidden)
            itemFirstTokenIds.append(argMax(logits, axis: -1).asType(.int32))
            itemCaches.append(itemCache)
        }

        let batchTokenIds = concatenated(itemFirstTokenIds, axis: 0)  // [B, 1]
        var batchCache: [(MLXArray, MLXArray)] = []
        for layerIndex in 0..<itemCaches[0].count {
            let keys = concatenated(itemCaches.map { $0[layerIndex].0 }, axis: 0)
            let values = concatenated(itemCaches.map { $0[layerIndex].1 }, axis: 0)
            batchCache.append((keys, values))
        }

        var finished = [Bool](repeating: false, count: B)
        var allTokens: [[Int32]] = (0..<B).map { _ in [] }

        // Phase 4: Batched autoregressive decode.
        //
        // Strategy (inspired by vLLM/SGLang continuous batching, simplified):
        //
        // We keep the batched KV cache as a single tensor [B, numKVHeads, T, headDim]
        // and grow it uniformly for ALL items—including finished ones that contribute
        // pad tokens. This avoids the PagedAttention complexity (variable cache lengths
        // per item) at the cost of a small amount of wasted compute on pad tokens for
        // items that already hit EOS. For ASR with equal-length audio chunks, this
        // waste is near-zero because all items finish within a few tokens of each other.
        //
        // The key win: each decode step does ONE batched [B,1,H] forward pass through
        // all 28 decoder layers. The quantized weight dequant + GEMM (the bottleneck)
        // is amortised across B items instead of being repeated B times.

        var batchKVCache = batchCache  // [(MLXArray, MLXArray)], each [B, numKVHeads, T, headDim]
        var currentTokenIds = batchTokenIds  // [B, 1]
        asyncEval(currentTokenIds, batchKVCache)

        for step in 0..<maxTokens {
            var nextTokenIdsN1: MLXArray?
            var cacheN1: [(MLXArray, MLXArray)]?

            if step + 1 < maxTokens {
                // Embed all B tokens (finished items get re-embedded; their
                // logits are ignored). Cache grows uniformly.
                let batchEmbeds = textDecoder.embedTokens(currentTokenIds)  // [B, 1, H]

                // Single batched forward for ALL items.
                let (hidden, newBatchCache) = textDecoder(inputsEmbeds: batchEmbeds, cache: batchKVCache)

                // Batched LM head on the last position.
                let lastH = hidden[0..., (-1)..., 0...]  // [B, 1, H]
                var perItemTokenIds: [MLXArray] = []
                for b in 0..<B {
                    let itemHidden = lastH[b..<(b + 1), 0..., 0...]  // [1, 1, H]
                    let itemLogits = textDecoder.embedTokens.asLinear(itemHidden)  // [1, 1, V]
                    perItemTokenIds.append(argMax(itemLogits, axis: -1).asType(.int32))
                }
                let nextBatchTokenIds = concatenated(perItemTokenIds, axis: 0)  // [B, 1]

                asyncEval(nextBatchTokenIds, newBatchCache)
                nextTokenIdsN1 = nextBatchTokenIds
                cacheN1 = newBatchCache
            }

            // Sync the whole [B, 1] token tensor once. This avoids B separate
            // scalar host/device sync points and keeps row extraction aligned
            // with MLX's contiguous flattened layout.
            let tokenValues = currentTokenIds.reshaped([B]).asArray(Int32.self)
            for b in 0..<B {
                if finished[b] { continue }
                let t = tokenValues[b]
                allTokens[b].append(t)
                if t == eosToken { finished[b] = true }
            }

            if finished.allSatisfy({ $0 }) { break }

            guard let nextTokenIdsN1, let cacheN1 else { break }
            currentTokenIds = nextTokenIdsN1
            batchKVCache = cacheN1
        }

        return Self.decodeTokenBatch(
            allTokens: allTokens,
            tokenizer: tokenizer,
            expectLanguageHeader: expectLanguageHeader
        )
    }

    private static let supportedLanguageMap: [String: String] = [
        "zh": "Chinese",
        "cmn": "Chinese",
        "chinese": "Chinese",
        "yue": "Cantonese",
        "cantonese": "Cantonese",
        "en": "English",
        "english": "English",
        "ja": "Japanese",
        "jp": "Japanese",
        "japanese": "Japanese",
        "ko": "Korean",
        "korean": "Korean",
        "es": "Spanish",
        "spanish": "Spanish",
        "ru": "Russian",
        "russian": "Russian",
        "fr": "French",
        "french": "French",
        "de": "German",
        "german": "German",
        "it": "Italian",
        "italian": "Italian",
        "pt": "Portuguese",
        "portuguese": "Portuguese",
        "ar": "Arabic",
        "arabic": "Arabic",
        "tr": "Turkish",
        "turkish": "Turkish",
        "vi": "Vietnamese",
        "vietnamese": "Vietnamese",
        "th": "Thai",
        "thai": "Thai",
        "id": "Indonesian",
        "indonesian": "Indonesian",
        "ms": "Malay",
        "malay": "Malay",
        "hi": "Hindi",
        "hindi": "Hindi",
        "nl": "Dutch",
        "dutch": "Dutch",
        "pl": "Polish",
        "polish": "Polish",
        "sv": "Swedish",
        "swedish": "Swedish",
        "da": "Danish",
        "danish": "Danish",
        "fi": "Finnish",
        "finnish": "Finnish",
        "cs": "Czech",
        "czech": "Czech",
        "el": "Greek",
        "greek": "Greek",
        "hu": "Hungarian",
        "hungarian": "Hungarian",
        "ro": "Romanian",
        "romanian": "Romanian",
        "fa": "Persian",
        "persian": "Persian",
        "fil": "Filipino",
        "tl": "Filipino",
        "filipino": "Filipino",
        "mk": "Macedonian",
        "macedonian": "Macedonian",
    ]

    /// Normalize a BCP-47 locale tag or Qwen3-ASR language name to its canonical
    /// language string, or `nil` for auto-detect (`nil`, empty, `"auto"`, or unknown).
    public static func resolveLanguage(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        let normalized = trimmed.replacingOccurrences(of: "_", with: "-").lowercased()
        if normalized == "auto" {
            return nil
        }
        if let exact = supportedLanguageMap[normalized] {
            return exact
        }
        let primary = normalized.split(separator: "-", maxSplits: 1).first.map(String.init) ?? normalized
        return supportedLanguageMap[primary]
    }

    /// Build the shared prompt prefix token IDs and per-item suffix.
    /// The prefix is everything up to (not including) the audio_pad tokens.
    /// The suffix is everything after them.
    static func buildPromptTokenIds(
        language: String?,
        context: String?,
        tokenizer: Qwen3Tokenizer?,
        prefixTokens: [Int32] = []
    ) -> (prefix: [Int32], suffix: [Int32]) {
        let T = Qwen3ASRTokens.self

        // Prefix: everything before the audio_pad tokens.
        var prefix: [Int32] = []
        prefix.append(contentsOf: [T.imStartTokenId, T.systemTokenId, T.newlineTokenId].map { Int32($0) })
        if let context = context, !context.isEmpty, let tokenizer = tokenizer {
            let contextTokens = tokenizer.encode(context)
            prefix.append(contentsOf: contextTokens.map { Int32($0) })
        }
        prefix.append(contentsOf: [T.imEndTokenId, T.newlineTokenId].map { Int32($0) })
        prefix.append(contentsOf: [T.imStartTokenId, T.userTokenId, T.newlineTokenId, T.audioStartTokenId].map { Int32($0) })

        // Suffix: everything after the audio_pad tokens.
        var suffix: [Int32] = []
        suffix.append(contentsOf: [T.audioEndTokenId, T.imEndTokenId, T.newlineTokenId].map { Int32($0) })
        suffix.append(contentsOf: [T.imStartTokenId, T.assistantTokenId, T.newlineTokenId].map { Int32($0) })
        if let lang = resolveLanguage(language) {
            // Forced-language prompt ends with `language <Lang><asr_text>`;
            // auto-detect ends at `<|im_start|>assistant\n` so the model predicts
            // `language <Detected><asr_text>` itself before transcription tokens.
            if let tokenizer = tokenizer {
                let langTokens = tokenizer.encode("language \(lang)")
                suffix.append(contentsOf: langTokens.map { Int32($0) })
            }
            suffix.append(Int32(T.asrTextTokenId))
        }
        if !prefixTokens.isEmpty {
            suffix.append(contentsOf: prefixTokens)
        }

        return (prefix, suffix)
    }

    static func buildInputEmbeds(
        audioEmbeds: MLXArray,
        audioTokenCount: Int,
        prefixTokenIds: [Int32],
        suffixTokenIds: [Int32],
        audioStartIndex: Int,
        textDecoder: QuantizedTextModel
    ) -> MLXArray {
        _ = audioTokenCount
        _ = audioStartIndex
        let prefixEmbeds = textDecoder.embedTokens(MLXArray(prefixTokenIds).expandedDimensions(axis: 0))
        let suffixEmbeds = textDecoder.embedTokens(MLXArray(suffixTokenIds).expandedDimensions(axis: 0))
        let audioEmbedsTyped = audioEmbeds.dtype == prefixEmbeds.dtype
            ? audioEmbeds
            : audioEmbeds.asType(prefixEmbeds.dtype)
        return concatenated([prefixEmbeds, audioEmbedsTyped, suffixEmbeds], axis: 1)
    }

    static func decodeTokenBatch(
        allTokens: [[Int32]],
        tokenizer: Qwen3Tokenizer?,
        expectLanguageHeader: Bool = false
    ) -> [String] {
        guard let tokenizer = tokenizer else {
            return allTokens.map { $0.map { String($0) }.joined(separator: " ") }
        }
        return allTokens.map { tokens in
            let rawText = tokenizer.decode(tokens: tokens.map { Int($0) })
            if let range = rawText.range(of: "<asr_text>", options: .backwards) {
                return String(rawText[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if expectLanguageHeader {
                // Before `<asr_text>` arrives in auto-detect mode, decoded text is only
                // a partial `language ...` header and must not leak as spoken transcript.
                return ""
            }
            return rawText
        }
    }

    /// Legacy decode loop kept verbatim for the non-greedy slow path.
    /// `pickNextToken` here pulls logits to CPU for repetition penalty,
    /// n-gram masking, and temperature sampling, so there's no benefit
    /// from `asyncEval` overlap.
    static func generateSlow(
        textDecoder: QuantizedTextModel,
        initialLogits: MLXArray,
        cache initialCache: [(MLXArray, MLXArray)],
        maxTokens: Int,
        options: Qwen3DecodingOptions,
        checkCancellation: () throws -> Void
    ) rethrows -> [Int32] {
        var generatedTokens: [Int32] = []
        guard maxTokens > 0 else { return generatedTokens }
        var cache: [(MLXArray, MLXArray)]? = initialCache

        // Cooperative cancellation: one checkpoint before each token's
        // decoder work — here for token 0 (this pick forces the prefill),
        // then per loop iteration after the EOS exit so natural termination
        // never runs an extra checkpoint.
        try checkCancellation()
        var nextToken = Self.pickNextToken(
            logits: initialLogits,
            generatedSoFar: generatedTokens,
            options: options
        )
        generatedTokens.append(nextToken)

        for _ in 1..<maxTokens {
            if nextToken == Int32(Qwen3ASRTokens.eosTokenId) { break }
            try checkCancellation()

            let tokenEmbeds = textDecoder.embedTokens(
                MLXArray([nextToken]).expandedDimensions(axis: 0)
            )
            let (hiddenStates, newCache) = textDecoder(inputsEmbeds: tokenEmbeds, cache: cache)
            cache = newCache

            let lastHiddenNext = hiddenStates[0..., (-1)..., .ellipsis]
            let logits = textDecoder.embedTokens.asLinear(lastHiddenNext)
            nextToken = Self.pickNextToken(
                logits: logits,
                generatedSoFar: generatedTokens,
                options: options
            )
            generatedTokens.append(nextToken)
            if let truncIndex = Self.detectTrailingRepetitionLoop(in: generatedTokens) {
                generatedTokens.removeSubrange(truncIndex...)
                break
            }
        }
        return generatedTokens
    }

    // MARK: - Decoder knobs

    /// Pick the next token from a logits tensor, applying repetition
    /// penalty, no-repeat n-gram masking, and optional temperature sampling.
    ///
    /// With default options (repetition=1.0, noRepeat=0, temperature=0) the
    /// result is the same `argMax` the decoder used pre-refactor.
    /// Implementation pulls logits to CPU (a 1-D Float array of vocab size)
    /// so we can manipulate entries in-place without fighting MLX indexing.
    ///
    /// Access is `internal static` (not `private`) so
    /// ``Qwen3DecodingOptionsTests`` can exercise the sampler directly via
    /// ``@testable import Qwen3ASR`` — there is no GPU or model download
    /// involved so the path is trivially unit-testable once reachable.
    static func pickNextToken(
        logits: MLXArray,
        generatedSoFar: [Int32],
        options: Qwen3DecodingOptions
    ) -> Int32 {
        // Fast path — pure greedy, no modifications.
        if options.repetitionPenalty == 1.0,
           options.noRepeatNgramSize == 0,
           options.temperature == 0 {
            return argMax(logits, axis: -1).squeezed().item(Int32.self)
        }

        // Pull logits to CPU. `logits` is [1, 1, vocabSize]; after squeeze
        // and conversion we have a plain `[Float]` of length vocabSize.
        let flat = logits.squeezed().asType(.float32)
        let vocabSize = flat.size
        var scores: [Float] = flat.asArray(Float.self)
        precondition(scores.count == vocabSize, "pickNextToken: vocab size mismatch")

        // Repetition penalty: divide logits for already-generated tokens.
        if options.repetitionPenalty > 1.0 && !generatedSoFar.isEmpty {
            let penalty = options.repetitionPenalty
            for token in Set(generatedSoFar) {
                let idx = Int(token)
                guard idx >= 0, idx < vocabSize else { continue }
                let v = scores[idx]
                // Positive logits divide; negative logits multiply — matches
                // HuggingFace's implementation so the penalty always reduces
                // the probability of the repeated token.
                scores[idx] = v > 0 ? v / penalty : v * penalty
            }
        }

        // No-repeat-ngram: any next token whose emission would form a
        // repeated n-gram of size N gets pushed to -infinity.
        let n = options.noRepeatNgramSize
        if n > 0 && generatedSoFar.count >= n - 1 {
            let lastPrefix = Array(generatedSoFar.suffix(n - 1))
            // Walk every position where `lastPrefix` already appeared —
            // the token that followed it becomes forbidden as the NEXT
            // token now.
            if generatedSoFar.count >= n {
                for i in 0...(generatedSoFar.count - n) {
                    let window = Array(generatedSoFar[i..<(i + n - 1)])
                    guard window == lastPrefix else { continue }
                    let forbidden = Int(generatedSoFar[i + n - 1])
                    if forbidden >= 0 && forbidden < vocabSize {
                        scores[forbidden] = -.infinity
                    }
                }
            }
        }

        // Temperature sampling via Gumbel-max trick:
        // argmax(logits/T + Gumbel(0,1)) ~ categorical(softmax(logits/T)).
        if options.temperature > 0 {
            let t = options.temperature
            for i in 0..<vocabSize {
                let u = Float.random(in: 1e-6...1.0)
                scores[i] = scores[i] / t - Float.log(-Float.log(u))
            }
        }

        // Argmax of the adjusted scores.
        var bestIdx = 0
        var bestScore = -Float.infinity
        for i in 0..<vocabSize where scores[i] > bestScore {
            bestScore = scores[i]
            bestIdx = i
        }
        return Int32(bestIdx)
    }
}

// MARK: - Model Size Detection

/// Supported ASR model sizes
public enum ASRModelSize {
    case small  // 0.6B
    case large  // 1.7B

    /// Default model IDs on HuggingFace
    public var defaultModelId: String {
        switch self {
        case .small: return "aufklarer/Qwen3-ASR-0.6B-MLX-4bit"
        case .large: return "aufklarer/Qwen3-ASR-1.7B-MLX-8bit"
        }
    }

    /// Audio encoder config for this model size
    public var audioConfig: Qwen3AudioEncoderConfig {
        switch self {
        case .small: return .small
        case .large: return .large
        }
    }

    /// Text decoder config for this model size and quantization bits
    public func textConfig(bits: Int) -> TextDecoderConfig {
        switch (self, bits) {
        case (.small, 8): return .small8bit
        case (.small, 5): return .small5bit
        case (.small, _): return .small
        case (.large, 8): return .large8bit
        case (.large, 5): return .large5bit
        case (.large, _): return .large
        }
    }

    /// Text decoder config for this model size (default bits)
    public var textConfig: TextDecoderConfig {
        switch self {
        case .small: return .small
        case .large: return .large
        }
    }

    /// Detect model size from a HuggingFace model ID
    public static func detect(from modelId: String) -> ASRModelSize {
        if modelId.contains("1.7B") || modelId.contains("1.7b") {
            return .large
        }
        return .small
    }

    /// Detect quantization bits from a HuggingFace model ID.
    /// Returns 4 by default for 0.6B, 8 for 1.7B if not specified.
    public static func detectBits(from modelId: String) -> Int {
        let lower = modelId.lowercased()
        if lower.contains("8bit") || lower.contains("8-bit") {
            return 8
        }
        if lower.contains("5bit") || lower.contains("5-bit") {
            return 5
        }
        if lower.contains("4bit") || lower.contains("4-bit") {
            return 4
        }
        // Default: 4 for small, 8 for large (backwards-compatible)
        let size = detect(from: modelId)
        return size == .large ? 8 : 4
    }
}

// MARK: - Memory guards (Bug 4b/4f support)

internal enum Qwen3ASRMemory {
    /// Threshold below which the 1.7B variant triggers a load-time RAM
    /// warning. Total physical memory is the pragmatic signal — observed
    /// hangs cluster on 8/16 GB Macs with other apps open; 24 GB+ has
    /// consistently completed inference in our benchmarks. Exposed
    /// `internal` so unit tests can pin the threshold.
    static let largeModelRAMWarningThresholdGB: Double = 24.0

    /// Maximum spare Metal cache ceiling on iOS for the 1.7B variant (Jetsam-safe).
    static let iosLargeCeilingMaxBytes = 128 * 1024 * 1024 // 128 MB
    static let iosLargeMinCeilingBytes = 32 * 1024 * 1024 // 32 MB

    /// MLX cache ceiling applied when loading the 1.7B variant. On macOS, mlx-swift's
    /// default tracks `recommendedMaxWorkingSetSize` which can grow to several GB under
    /// sustained decoding, so we bound it to `min(4 GB, 25% of physical RAM)`. On iOS,
    /// bound freed scratch buffers tightly to `<= 128 MB` to avoid Jetsam kills alongside
    /// the host app and WKWebView WebContent process.
    static func cacheLimitForLarge(
        physicalMemoryBytes: Int,
        isIos: Bool = MLXCacheLimitPolicy.isRunningOnIOS
    ) -> Int {
        guard physicalMemoryBytes > 0 else { return 0 }
        if isIos {
            let bounded = min(iosLargeCeilingMaxBytes, physicalMemoryBytes / 32)
            if physicalMemoryBytes >= MLXCacheLimitPolicy.iosMinFloorRAMBytes {
                return max(iosLargeMinCeilingBytes, bounded)
            }
            return max(0, bounded)
        }
        let fourGB = 4 * 1024 * 1024 * 1024
        let quarterRAM = physicalMemoryBytes / 4
        return max(0, min(fourGB, quarterRAM))
    }

    /// The 0.6B variant needs a smaller scratch pool than 1.7B. On macOS, bound it
    /// to `min(1 GB, 12.5% of physical RAM)` for repeated transcription. On iOS,
    /// use the tight Jetsam-safe `MLXCacheLimitPolicy` ceiling (`<= 64 MB`).
    static func cacheLimitForSmall(
        physicalMemoryBytes: Int,
        isIos: Bool = MLXCacheLimitPolicy.isRunningOnIOS
    ) -> Int {
        if isIos {
            return MLXCacheLimitPolicy.defaultCeiling(
                physicalMemoryBytes: physicalMemoryBytes,
                isIos: true
            )
        }
        guard physicalMemoryBytes > 0 else { return 0 }
        let oneGB = 1 * 1024 * 1024 * 1024
        let eighthRAM = physicalMemoryBytes / 8
        return max(0, min(oneGB, eighthRAM))
    }

    /// True when the 1.7B variant should print the soft RAM warning. Total
    /// (not available) RAM is the pragmatic signal — see threshold doc.
    static func shouldWarnForLarge(physicalMemoryBytes: UInt64) -> Bool {
        let physicalGB = Double(physicalMemoryBytes) / 1_073_741_824.0
        return physicalGB < largeModelRAMWarningThresholdGB
    }

    /// Emit a human-readable RAM-pressure warning to stderr (NDJSON-IPC safe).
    /// Naming the alternative model IDs so the user can copy-paste.
    static func emitLargeRAMWarning(physicalMemoryBytes: UInt64) {
        let physicalGB = Double(physicalMemoryBytes) / 1_073_741_824.0
        let msg = """
            [Qwen3ASR] Warning: loading 1.7B variant on \(String(format: "%.0f", physicalGB)) GB Mac.
            [Qwen3ASR]   The 1.7B model has been observed to swap and stall on <\(Int(largeModelRAMWarningThresholdGB)) GB systems
            [Qwen3ASR]   when other apps are running. If you see a hang, consider:
            [Qwen3ASR]     aufklarer/Qwen3-ASR-0.6B-MLX-8bit   (recommended for 8-16 GB)
            [Qwen3ASR]     aufklarer/Qwen3-ASR-1.7B-MLX-4bit   (smaller, similar quality)
            """
        FileHandle.standardError.write(Data((msg + "\n").utf8))
    }

    /// Format memory readings (active / cache / peak in bytes) for
    /// human-readable logging. Centralized so the formatting is consistent
    /// across load-time + transcribe-time telemetry. Sizes are reported in
    /// MB. This overload takes `Int` directly so unit tests don't depend on
    /// `MLX.Memory.Snapshot`'s sealed initializer.
    static func formatSnapshot(active: Int, cache: Int, peak: Int, label: String) -> String {
        let mb: (Int) -> String = { String(format: "%.0f MB", Double($0) / 1_048_576.0) }
        return "[Qwen3ASR][mem] \(label): "
            + "active=\(mb(active)) "
            + "cache=\(mb(cache)) "
            + "peak=\(mb(peak))"
    }

    /// Production-callsite overload that adapts a live `MLX.Memory.Snapshot`.
    static func formatSnapshot(_ s: MLX.Memory.Snapshot, label: String) -> String {
        formatSnapshot(
            active: s.activeMemory, cache: s.cacheMemory, peak: s.peakMemory,
            label: label)
    }
}

// MARK: - Model Loading

public extension Qwen3ASRModel {
    /// Load bundled offline Qwen3-ASR MLX weights and tokenizer from a local directory.
    static func loadLocal(
        from directory: URL,
        modelId: String = "aufklarer/Qwen3-ASR-0.6B-MLX-4bit",
        canClearMetalCache: () -> Bool = { true }
    ) throws -> Qwen3ASRModel {
        let modelSize = ASRModelSize.detect(from: modelId)
        let detectedBits = ASRModelSize.detectBits(from: modelId)
        let memBeforeLoad = MLX.Memory.snapshot()

        let model = withThrowawayRandomState {
            Qwen3ASRModel(
                audioConfig: modelSize.audioConfig,
                textConfig: modelSize.textConfig(bits: detectedBits)
            )
        }

        // Apply the model-specific cache ceiling before weight loading and dtype
        // conversion so dead temporary buffers never pile up under a looser default cap.
        let physical = Int(ProcessInfo.processInfo.physicalMemory)
        let cacheCeiling = modelSize == .large
            ? Qwen3ASRMemory.cacheLimitForLarge(physicalMemoryBytes: physical)
            : Qwen3ASRMemory.cacheLimitForSmall(physicalMemoryBytes: physical)
        model.mlxCacheLimitLease = Qwen3ASRCacheLimitCoordinator.shared.acquire(
            ceiling: cacheCeiling)

        let vocabPath = directory.appendingPathComponent("vocab.json")
        guard FileManager.default.isReadableFile(atPath: vocabPath.path) else {
            throw AudioModelError.modelLoadFailed(modelId: modelId, reason: "Missing vocab.json at \(directory.path)")
        }
        let tokenizer = Qwen3Tokenizer()
        try tokenizer.load(from: vocabPath)
        model.setTokenizer(tokenizer)

        try WeightLoader.loadWeights(into: model.audioEncoder, from: directory)

        model.initializeTextDecoder()
        if let textDecoder = model.textDecoder {
            try WeightLoader.loadTextDecoderWeights(into: textDecoder, from: directory)
        }

        // Apple A-series GPUs run IEEE float16 natively while bfloat16 incurs software
        // conversion and mixed-dtype Float32 promotion overhead.
        model.audioEncoder.update(parameters: model.audioEncoder.parameters().mapValues {
            $0.dtype == .bfloat16 ? $0.asType(.float16) : $0
        })
        MLX.eval(model.audioEncoder.parameters())
        if let textDecoder = model.textDecoder {
            textDecoder.update(parameters: textDecoder.parameters().mapValues {
                $0.dtype == .bfloat16 ? $0.asType(.float16) : $0
            })
            MLX.eval(textDecoder.parameters())
        }

        // Release temporary bfloat16 -> float16 conversion buffers immediately when
        // foreground Metal execution is permitted.
        if canClearMetalCache() {
            Memory.clearCache()
        }

        MetalBudget.pinMemory()

        let memAfterLoad = MLX.Memory.snapshot()
        AudioLog.modelLoading.info("\(Qwen3ASRMemory.formatSnapshot(memBeforeLoad, label: "pre-load"))")
        AudioLog.modelLoading.info("\(Qwen3ASRMemory.formatSnapshot(memAfterLoad, label: "post-load"))")
        let loadActiveDelta = max(0, memAfterLoad.activeMemory - memBeforeLoad.activeMemory)
        AudioLog.modelLoading.info(
            "[Qwen3ASR][mem] load delta (active): \(String(format: "%.0f MB", Double(loadActiveDelta) / 1_048_576.0))")

        return model
    }
}
