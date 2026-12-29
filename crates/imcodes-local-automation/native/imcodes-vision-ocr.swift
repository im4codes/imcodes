import CoreGraphics
import Foundation
import ImageIO
import Vision

// Neutral general-purpose local OCR helper for macOS using Apple Vision.
// Reads one JSON request per line from stdin and writes one JSON response per line to stdout.
// Request:  {"imagePath":"/abs/file.png","roi":[0.0,0.85,1.0,0.15],"fast":true,"languages":["zh-Hans","en-US"]}
//       or  {"imageBase64":"...","roi":[0.0,0.0,1.0,1.0],"fast":false}
// Response: {"ok":true,"hits":[{"text":"...","confidence":0.99,"bbox":[x,y,w,h]}],"width":100,"height":100}
//       or  {"ok":false,"error":"..."}
// BBox coordinates are normalized to the full image with top-left origin [x, y, w, h] in 0..1.

struct OcrRequest: Decodable {
    let imagePath: String?
    let imageBase64: String?
    let roi: [Double]?
    let fast: Bool?
    let languages: [String]?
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

func loadCGImage(from request: OcrRequest) -> CGImage? {
    let data: Data?
    if let b64 = request.imageBase64, !b64.isEmpty {
        data = Data(base64Encoded: b64)
    } else if let path = request.imagePath, !path.isEmpty {
        data = try? Data(contentsOf: URL(fileURLWithPath: path))
    } else {
        return nil
    }
    guard let imageData = data,
          let source = CGImageSourceCreateWithData(imageData as CFData, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        return nil
    }
    return cgImage
}

func clamp01(_ value: Double) -> Double {
    return min(max(value, 0.0), 1.0)
}

func recognize(request: OcrRequest) -> OcrResponse {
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

    let targetImage = fullImage.cropping(to: safeRect) ?? fullImage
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

    let handler = VNImageRequestHandler(cgImage: targetImage, options: [:])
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

let decoder = JSONDecoder()
let encoder = JSONEncoder()

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let req = try? decoder.decode(OcrRequest.self, from: data) else {
        let errResp = OcrResponse(ok: false, hits: nil, width: nil, height: nil, error: "invalid_request_json")
        if let out = try? encoder.encode(errResp), let str = String(data: out, encoding: .utf8) {
            print(str)
            fflush(stdout)
        }
        continue
    }
    let resp = recognize(request: req)
    if let out = try? encoder.encode(resp), let str = String(data: out, encoding: .utf8) {
        print(str)
        fflush(stdout)
    }
}
