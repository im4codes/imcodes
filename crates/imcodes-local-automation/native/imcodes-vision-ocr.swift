import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import Vision
#if canImport(NaturalLanguage)
import NaturalLanguage
#endif
#if canImport(Translation)
import Translation
#endif
#if canImport(FoundationModels)
import FoundationModels
#endif

// Neutral general-purpose local OCR & on-device translation helper for macOS.
// Reads one JSON request per line from stdin and writes one JSON response per line to stdout.
//
// Backward-compatible default OCR protocol (when `action` is omitted or "ocr"):
//   Request:  {"imagePath":"/abs/file.png","roi":[0.0,0.85,1.0,0.15],"fast":true,"languages":["zh-Hans","en-US"],"maxDimension":1280}
//         or  {"imageBase64":"...","roi":[0.0,0.0,1.0,1.0],"fast":false}
//   Response: {"ok":true,"hits":[{"text":"...","confidence":0.99,"bbox":[x,y,w,h]}],"width":100,"height":100}
//         or  {"ok":false,"error":"..."}
//   BBox coordinates are normalized to the full image with top-left origin [x, y, w, h] in 0..1.
//
// Optional extended actions:
//   - {"action":"capabilities"}
//     -> {"ok":true,"ocrAvailable":true,"ocrEngine":"apple_vision","translateAvailable":bool,"availableEngines":[...],"translateEngine":"..."}
//   - {"action":"translate","text":"...","targetLang":"zh-Hans","sourceLang":"en","preferredEngine":"apple_translation"}
//     -> {"ok":true,"translatedText":"...","sourceLang":"...","targetLang":"...","engine":"..."}
//
// Build with weak linking so older macOS versions still launch cleanly:
//   swiftc -O imcodes-vision-ocr.swift -o imcodes-vision-ocr \
//     -Xlinker -weak_framework -Xlinker Translation -Xlinker -weak_framework -Xlinker FoundationModels

struct WorkerRequest: Decodable {
    let action: String?
    let imagePath: String?
    let imageBase64: String?
    let roi: [Double]?
    let fast: Bool?
    let languages: [String]?
    let maxDimension: Int?
    let text: String?
    let sourceText: String?
    let sourceLang: String?
    let targetLang: String?
    let preferredEngine: String?
}

struct OcrHit: Encodable {
    let text: String
    let confidence: Float
    let bbox: [Float]
}

struct OcrResponse: Encodable {
    let ok: Bool
    let hits: [OcrHit]?
    let width: Int?
    let height: Int?
    let error: String?
}

struct CapabilitiesResponse: Encodable {
    let ok: Bool
    let ocrAvailable: Bool
    let ocrEngine: String
    let translateAvailable: Bool
    let translateEngine: String?
    let availableEngines: [String]
}

struct TranslateResponse: Encodable {
    let ok: Bool
    let translatedText: String?
    let sourceLang: String?
    let targetLang: String?
    let engine: String?
    let error: String?
}

func loadCGImage(from request: WorkerRequest) -> CGImage? {
    let data: Data?
    if let b64 = request.imageBase64, !b64.isEmpty {
        data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters)
    } else if let path = request.imagePath, !path.isEmpty {
        data = try? Data(contentsOf: URL(fileURLWithPath: path))
    } else {
        return nil
    }
    let sourceOptions = [
        kCGImageSourceShouldCache: false,
        kCGImageSourceShouldCacheImmediately: false,
    ] as CFDictionary
    guard let imageData = data,
          let source = CGImageSourceCreateWithData(imageData as CFData, sourceOptions) else {
        return nil
    }
    if let maxDim = request.maxDimension, maxDim > 0 {
        // Avoid allocating a full-resolution bitmap when downscaling large Retina screenshots.
        // Skip thumbnail generation if the source is already within maxDim so small images are never upscaled.
        var shouldDownscale = true
        if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions) as? [CFString: Any],
           let pw = props[kCGImagePropertyPixelWidth] as? Int,
           let ph = props[kCGImagePropertyPixelHeight] as? Int,
           pw > 0,
           ph > 0 {
            shouldDownscale = max(pw, ph) > maxDim
        }
        if shouldDownscale {
            let thumbOptions = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceThumbnailMaxPixelSize: maxDim,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCache: false,
                kCGImageSourceShouldCacheImmediately: false,
            ] as CFDictionary
            if let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions) {
                return thumb
            }
        }
    }
    guard let cgImage = CGImageSourceCreateImageAtIndex(source, 0, sourceOptions) else {
        return nil
    }
    return cgImage
}

func clamp01(_ value: Double) -> Double {
    return min(max(value, 0.0), 1.0)
}

/// Copy a `CGImage` into a standalone 32BGRA `CVPixelBuffer` so Vision never holds
/// onto a `CGImage`-backed buffer (avoids a per-frame leak in `VNImageRequestHandler(cgImage:)`
/// observed on macOS 27.2.1 while keeping normalized ROI crop coordinates identical).
func makePixelBuffer(from image: CGImage) -> CVPixelBuffer? {
    let width = image.width
    let height = image.height
    guard width > 0, height > 0 else { return nil }
    var pixelBuffer: CVPixelBuffer?
    let attrs = [
        kCVPixelBufferCGImageCompatibilityKey: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey: true,
    ] as CFDictionary
    let status = CVPixelBufferCreate(
        kCFAllocatorDefault,
        width,
        height,
        kCVPixelFormatType_32BGRA,
        attrs,
        &pixelBuffer
    )
    guard status == kCVReturnSuccess, let pb = pixelBuffer else { return nil }
    let lockStatus = CVPixelBufferLockBaseAddress(pb, [])
    guard lockStatus == kCVReturnSuccess else { return nil }
    defer { CVPixelBufferUnlockBaseAddress(pb, []) }
    guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
    let bytesPerRow = CVPixelBufferGetBytesPerRow(pb)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    guard let ctx = CGContext(
        data: base,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: bytesPerRow,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return pb
}

func recognize(request: WorkerRequest) -> OcrResponse {
    return autoreleasepool {
        guard let fullImage = loadCGImage(from: request) else {
            return OcrResponse(ok: false, hits: nil, width: nil, height: nil, error: "failed_to_load_image")
        }

        let imgW = fullImage.width
        let imgH = fullImage.height
        let roi = request.roi ?? [0.0, 0.0, 1.0, 1.0]
        let rx = roi.count >= 4 ? clamp01(roi[0]) : 0.0
        let ry = roi.count >= 4 ? clamp01(roi[1]) : 0.0
        let rw = roi.count >= 4 ? clamp01(roi[2]) : 1.0
        let rh = roi.count >= 4 ? clamp01(roi[3]) : 1.0

        let cropX = Int((rx * Double(imgW)).rounded(.down))
        let cropY = Int((ry * Double(imgH)).rounded(.down))
        let cropW = max(1, Int((rw * Double(imgW)).rounded(.up)))
        let cropH = max(1, Int((rh * Double(imgH)).rounded(.up)))
        let safeRect = CGRect(
            x: min(cropX, max(0, imgW - 1)),
            y: min(cropY, max(0, imgH - 1)),
            width: min(cropW, max(1, imgW - min(cropX, max(0, imgW - 1)))),
            height: min(cropH, max(1, imgH - min(cropY, max(0, imgH - 1))))
        )

        let isFullImage = safeRect.origin.x == 0
            && safeRect.origin.y == 0
            && Int(safeRect.width) == imgW
            && Int(safeRect.height) == imgH
        let targetImage = isFullImage ? fullImage : (fullImage.cropping(to: safeRect) ?? fullImage)
        let effectiveRx = Double(safeRect.origin.x) / Double(max(1, imgW))
        let effectiveRy = Double(safeRect.origin.y) / Double(max(1, imgH))
        let effectiveRw = Double(safeRect.width) / Double(max(1, imgW))
        let effectiveRh = Double(safeRect.height) / Double(max(1, imgH))

        let vnRequest = VNRecognizeTextRequest()
        vnRequest.recognitionLevel = (request.fast ?? false) ? .fast : .accurate
        vnRequest.usesLanguageCorrection = false
        let langs = request.languages ?? ["zh-Hans", "en-US"]
        if !langs.isEmpty {
            vnRequest.recognitionLanguages = langs
        }

        let handler: VNImageRequestHandler
        if let pixelBuffer = makePixelBuffer(from: targetImage) {
            handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, options: [:])
        } else {
            handler = VNImageRequestHandler(cgImage: targetImage, options: [:])
        }
        do {
            try handler.perform([vnRequest])
        } catch {
            return OcrResponse(ok: false, hits: nil, width: imgW, height: imgH, error: "vision_perform_failed: \(error.localizedDescription)")
        }

        var hits: [OcrHit] = []
        if let observations = vnRequest.results {
            for obs in observations {
                guard let top = obs.topCandidates(1).first else { continue }
                let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty { continue }
                let b = obs.boundingBox
                // Convert Vision bottom-left crop coords to full-image top-left normalized coords.
                let nx = effectiveRx + Double(b.origin.x) * effectiveRw
                let ny = effectiveRy + (1.0 - Double(b.origin.y) - Double(b.height)) * effectiveRh
                let nw = Double(b.width) * effectiveRw
                let nh = Double(b.height) * effectiveRh
                hits.append(OcrHit(
                    text: text,
                    confidence: top.confidence,
                    bbox: [Float(nx), Float(ny), Float(nw), Float(nh)]
                ))
            }
        }

        return OcrResponse(ok: true, hits: hits, width: imgW, height: imgH, error: nil)
    }
}

func detectSourceLanguageIdentifier(_ text: String, explicit: String?) -> String? {
    if let exp = explicit?.trimmingCharacters(in: .whitespacesAndNewlines), !exp.isEmpty, exp.lowercased() != "auto" {
        return exp
    }
    #if canImport(NaturalLanguage)
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(text)
    if let dominant = recognizer.dominantLanguage {
        return dominant.rawValue
    }
    #endif
    return nil
}

final class SynchronizedResultBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T?
    private var done: Bool = false

    func publish(_ result: T) {
        lock.lock()
        defer { lock.unlock() }
        guard !done else { return }
        value = result
        done = true
    }

    func snapshot() -> (done: Bool, value: T?) {
        lock.lock()
        defer { lock.unlock() }
        return (done, value)
    }
}

/// Execute an async closure synchronously while pumping `RunLoop.main` so macOS frameworks
/// such as `Translation.LanguageAvailability` that dispatch XPC callbacks via the main run loop
/// never deadlock in a synchronous CLI worker. Publishes completion atomically under `NSLock`
/// and enforces `timeoutSeconds` without blocking on XPC after cancellation.
func runAsyncSync<T>(timeoutSeconds: TimeInterval = 5.0, _ work: @escaping @Sendable () async -> T) -> T? {
    let box = SynchronizedResultBox<T>()
    let task = Task {
        let res = await work()
        box.publish(res)
    }
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while Date() < deadline {
        let snap = box.snapshot()
        if snap.done {
            return snap.value
        }
        RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.02))
    }
    let finalSnap = box.snapshot()
    if finalSnap.done {
        return finalSnap.value
    }
    task.cancel()
    return nil
}

func isAppleTranslationInstalled(sourceLang: String?, sourceText: String?, targetLang: String) -> Bool {
    #if canImport(Translation)
    if #available(macOS 26.0, *) {
        let target = Locale.Language(identifier: targetLang)
        let candidateSources: [String]
        if let exp = sourceLang?.trimmingCharacters(in: .whitespacesAndNewlines), !exp.isEmpty, exp.lowercased() != "auto" {
            candidateSources = [exp]
        } else if let txt = sourceText?.trimmingCharacters(in: .whitespacesAndNewlines), !txt.isEmpty {
            guard let detected = detectSourceLanguageIdentifier(txt, explicit: nil) else {
                return false
            }
            candidateSources = [detected]
        } else {
            candidateSources = ["en", "zh-Hans", "zh-Hant", "ja", "ko", "fr", "de", "es", "ru"]
        }
        return runAsyncSync(timeoutSeconds: 4.0) {
            let availability = LanguageAvailability()
            for srcId in candidateSources {
                if srcId.caseInsensitiveCompare(targetLang) == .orderedSame { continue }
                let source = Locale.Language(identifier: srcId)
                let status = await availability.status(from: source, to: target)
                if status == .installed {
                    return true
                }
            }
            return false
        } ?? false
    }
    #endif
    return false
}

func isFoundationModelsAvailable() -> Bool {
    #if canImport(FoundationModels)
    if #available(macOS 26.0, *) {
        return SystemLanguageModel.default.availability == .available
    }
    #endif
    return false
}

func probeCapabilities(request: WorkerRequest) -> CapabilitiesResponse {
    var engines: [String] = []
    let targetLang = (request.targetLang ?? "zh-Hans").trimmingCharacters(in: .whitespacesAndNewlines)
    let safeTarget = targetLang.isEmpty ? "zh-Hans" : targetLang
    if isAppleTranslationInstalled(sourceLang: request.sourceLang, sourceText: request.sourceText, targetLang: safeTarget) {
        engines.append("apple_translation")
    }
    if isFoundationModelsAvailable() {
        engines.append("apple_foundation_models")
    }
    return CapabilitiesResponse(
        ok: true,
        ocrAvailable: true,
        ocrEngine: "apple_vision",
        translateAvailable: !engines.isEmpty,
        translateEngine: engines.first,
        availableEngines: engines
    )
}

func tryAppleTranslation(text: String, sourceLang: String?, targetLang: String) -> TranslateResponse? {
    #if canImport(Translation)
    if #available(macOS 26.0, *) {
        let detected = sourceLang ?? detectSourceLanguageIdentifier(text, explicit: nil)
        guard let srcId = detected else {
            return TranslateResponse(ok: false, translatedText: nil, sourceLang: nil, targetLang: targetLang, engine: "apple_translation", error: "source_language_undetected")
        }
        let source = Locale.Language(identifier: srcId)
        let target = Locale.Language(identifier: targetLang)
        let resp: TranslateResponse? = runAsyncSync(timeoutSeconds: 20.0) {
            let availability = LanguageAvailability()
            let status = await availability.status(from: source, to: target)
            guard status == .installed else {
                return TranslateResponse(ok: false, translatedText: nil, sourceLang: srcId, targetLang: targetLang, engine: "apple_translation", error: "translation_language_pack_not_installed")
            }
            do {
                let session = TranslationSession(installedSource: source, target: target)
                let result = try await session.translate(text)
                return TranslateResponse(ok: true, translatedText: result.targetText, sourceLang: srcId, targetLang: targetLang, engine: "apple_translation", error: nil)
            } catch {
                return TranslateResponse(ok: false, translatedText: nil, sourceLang: srcId, targetLang: targetLang, engine: "apple_translation", error: "apple_translation_failed: \(error.localizedDescription)")
            }
        }
        return resp ?? TranslateResponse(ok: false, translatedText: nil, sourceLang: srcId, targetLang: targetLang, engine: "apple_translation", error: "apple_translation_timeout")
    }
    #endif
    return nil
}

func tryFoundationModelsTranslate(text: String, sourceLang: String?, targetLang: String) -> TranslateResponse? {
    #if canImport(FoundationModels)
    if #available(macOS 26.0, *) {
        guard SystemLanguageModel.default.availability == .available else {
            return nil
        }
        let src = sourceLang ?? detectSourceLanguageIdentifier(text, explicit: nil)
        let prompt = "Translate the following text into \(targetLang). Output ONLY the translated text without explanations, quotes, or extra commentary:\n\n\(text)"
        let resp: TranslateResponse? = runAsyncSync(timeoutSeconds: 20.0) {
            do {
                let session = LanguageModelSession()
                let output = try await session.respond(to: prompt)
                let translated = output.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if translated.isEmpty {
                    return TranslateResponse(ok: false, translatedText: nil, sourceLang: src, targetLang: targetLang, engine: "apple_foundation_models", error: "empty_translation")
                }
                return TranslateResponse(ok: true, translatedText: translated, sourceLang: src, targetLang: targetLang, engine: "apple_foundation_models", error: nil)
            } catch {
                return TranslateResponse(ok: false, translatedText: nil, sourceLang: src, targetLang: targetLang, engine: "apple_foundation_models", error: "foundation_models_failed: \(error.localizedDescription)")
            }
        }
        return resp ?? TranslateResponse(ok: false, translatedText: nil, sourceLang: src, targetLang: targetLang, engine: "apple_foundation_models", error: "foundation_models_timeout")
    }
    #endif
    return nil
}

func translate(request: WorkerRequest) -> TranslateResponse {
    let text = (request.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let targetLang = (request.targetLang ?? "zh-Hans").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else {
        return TranslateResponse(ok: false, translatedText: nil, sourceLang: nil, targetLang: targetLang, engine: nil, error: "empty_text")
    }
    guard !targetLang.isEmpty else {
        return TranslateResponse(ok: false, translatedText: nil, sourceLang: nil, targetLang: targetLang, engine: nil, error: "missing_target_lang")
    }

    let sourceLang = detectSourceLanguageIdentifier(text, explicit: request.sourceLang)
    let preferred = request.preferredEngine?.trimmingCharacters(in: .whitespacesAndNewlines)
    var lastErr: TranslateResponse?

    if preferred == "apple_foundation_models" {
        if let fm = tryFoundationModelsTranslate(text: text, sourceLang: sourceLang, targetLang: targetLang), fm.ok {
            return fm
        } else {
            lastErr = TranslateResponse(ok: false, translatedText: nil, sourceLang: sourceLang, targetLang: targetLang, engine: "apple_foundation_models", error: "foundation_models_unavailable")
        }
        if let tr = tryAppleTranslation(text: text, sourceLang: sourceLang, targetLang: targetLang) {
            return tr
        }
        return lastErr!
    }

    if let tr = tryAppleTranslation(text: text, sourceLang: sourceLang, targetLang: targetLang) {
        if tr.ok { return tr }
        lastErr = tr
    }
    if let fm = tryFoundationModelsTranslate(text: text, sourceLang: sourceLang, targetLang: targetLang) {
        if fm.ok { return fm }
        lastErr = fm
    }
    return lastErr ?? TranslateResponse(ok: false, translatedText: nil, sourceLang: sourceLang, targetLang: targetLang, engine: nil, error: "no_macos_translation_engine")
}

func writeJsonLine<T: Encodable>(_ value: T, encoder: JSONEncoder) {
    if let out = try? encoder.encode(value), let str = String(data: out, encoding: .utf8) {
        print(str)
        fflush(stdout)
    }
}

let decoder = JSONDecoder()
let encoder = JSONEncoder()

while let line = readLine(strippingNewline: true) {
    // Drain per-request Objective-C/CoreGraphics/Vision autoreleased buffers immediately.
    autoreleasepool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return }
        guard let data = trimmed.data(using: .utf8),
              let req = try? decoder.decode(WorkerRequest.self, from: data) else {
            writeJsonLine(OcrResponse(ok: false, hits: nil, width: nil, height: nil, error: "invalid_request_json"), encoder: encoder)
            return
        }
        let action = (req.action ?? "ocr").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch action {
        case "capabilities":
            writeJsonLine(probeCapabilities(request: req), encoder: encoder)
        case "translate":
            writeJsonLine(translate(request: req), encoder: encoder)
        default:
            writeJsonLine(recognize(request: req), encoder: encoder)
        }
    }
}
