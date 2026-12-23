// deck-vision: local image helper for Marcel Deck (macOS 13+, Vision + CoreImage + ImageIO).
//   deck-vision analyze <image>                          JSON: size, text lines (with words) and faces, pixels, origin top-left
//   deck-vision blur <image> <out.png> <boxes.json|->    pixelate then blur each box [{x,y,w,h}] (or {"boxes":[...]})
//   deck-vision blur --all <image> <out.png>             pixelate the whole image coarsely
// Errors: one line "ERR <code>: <message>" on stderr and a non-zero exit code.
import Foundation
import Vision
import CoreImage
import ImageIO
import UniformTypeIdentifiers

let maxPixels = 40_000_000

func fail(_ code: String, _ message: String, _ status: Int32) -> Never {
    FileHandle.standardError.write(Data("ERR \(code): \(message)\n".utf8))
    exit(status)
}

// Reads the image with its orientation applied. Refuses images over 40 megapixels.
func loadImage(_ path: String) -> CGImage {
    let url = URL(fileURLWithPath: path)
    guard FileManager.default.isReadableFile(atPath: path) else { fail("not_found", "cannot read \(path)", 3) }
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(src) > 0 else {
        fail("unsupported", "not an image that this system can read", 4)
    }
    guard let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
          let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int, w > 0, h > 0 else {
        fail("unsupported", "no size in the image", 4)
    }
    if w * h > maxPixels { fail("too_large", "\(w)x\(h) is over 40 megapixels", 5) }
    let opts: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: max(w, h),
        kCGImageSourceShouldCacheImmediately: true,
    ]
    guard let img = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { fail("decode", "cannot decode the image", 6) }
    return img
}

func rectJSON(_ r: CGRect) -> [String: Any] {
    ["x": Int(r.minX.rounded(.down)), "y": Int(r.minY.rounded(.down)), "w": Int(r.width.rounded(.up)), "h": Int(r.height.rounded(.up))]
}

// Vision boxes are normalized with the origin at the bottom left: convert to pixels with the origin at the top left.
func pixelRect(_ n: CGRect, _ w: Int, _ h: Int) -> CGRect {
    CGRect(x: n.minX * CGFloat(w), y: (1 - n.maxY) * CGFloat(h), width: n.width * CGFloat(w), height: n.height * CGFloat(h))
}

func analyze(_ path: String) {
    let img = loadImage(path)
    let w = img.width, h = img.height
    let text = VNRecognizeTextRequest()
    text.recognitionLevel = .accurate
    text.recognitionLanguages = ["fr-FR", "en-US"]
    text.usesLanguageCorrection = false
    let faces = VNDetectFaceRectanglesRequest()
    do { try VNImageRequestHandler(cgImage: img, options: [:]).perform([text, faces]) }
    catch { fail("vision", "\(error.localizedDescription)", 7) }

    var lines: [[String: Any]] = []
    for obs in text.results ?? [] {
        guard let cand = obs.topCandidates(1).first else { continue }
        var words: [[String: Any]] = []
        let s = cand.string
        var i = s.startIndex
        while i < s.endIndex {
            while i < s.endIndex, s[i].isWhitespace { i = s.index(after: i) }
            let start = i
            while i < s.endIndex, !s[i].isWhitespace { i = s.index(after: i) }
            if start < i, let b = try? cand.boundingBox(for: start..<i) {
                words.append(["text": String(s[start..<i]), "box": rectJSON(pixelRect(b.boundingBox, w, h))])
            }
        }
        lines.append(["text": s, "confidence": Double(cand.confidence), "box": rectJSON(pixelRect(obs.boundingBox, w, h)), "words": words])
    }
    let faceList = (faces.results ?? []).map { ["box": rectJSON(pixelRect($0.boundingBox, w, h))] }
    let out: [String: Any] = ["width": w, "height": h, "lines": lines, "faces": faceList]
    let data = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

func readBoxes(_ spec: String) -> [CGRect] {
    let data: Data
    if spec == "-" { data = FileHandle.standardInput.readDataToEndOfFile() }
    else if let d = FileManager.default.contents(atPath: spec) { data = d }
    else { fail("not_found", "cannot read \(spec)", 3) }
    guard let json = try? JSONSerialization.jsonObject(with: data) else { fail("bad_boxes", "boxes are not JSON", 8) }
    let arr = (json as? [[String: Any]]) ?? ((json as? [String: Any])?["boxes"] as? [[String: Any]])
    guard let list = arr else { fail("bad_boxes", "expected a list of {x,y,w,h}", 8) }
    return list.compactMap { b in
        guard let x = (b["x"] as? NSNumber)?.doubleValue, let y = (b["y"] as? NSNumber)?.doubleValue,
              let w = (b["w"] as? NSNumber)?.doubleValue, let h = (b["h"] as? NSNumber)?.doubleValue, w > 0, h > 0 else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
    }
}

// Pixelate first (the detail is gone), then blur the blocks. Never a light blur alone.
func scramble(_ base: CIImage, _ rect: CGRect, cell: CGFloat) -> CIImage {
    let region = base.cropped(to: rect).clampedToExtent()
    let pix = region.applyingFilter("CIPixellate", parameters: [kCIInputScaleKey: cell, kCIInputCenterKey: CIVector(x: rect.minX, y: rect.minY)])
    return pix.applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: cell * 0.6]).cropped(to: rect)
}

func blur(_ path: String, _ outPath: String, boxes: [CGRect]?) {
    let img = loadImage(path)
    let w = CGFloat(img.width), h = CGFloat(img.height)
    let base = CIImage(cgImage: img)
    var result = base
    let bounds = CGRect(x: 0, y: 0, width: w, height: h)
    if let boxes = boxes {
        for b in boxes {
            let pad = max(3, min(b.width, b.height) * 0.15)
            // Flip to the CoreImage origin (bottom left), pad, and keep inside the image.
            let r = CGRect(x: b.minX - pad, y: h - b.maxY - pad, width: b.width + 2 * pad, height: b.height + 2 * pad).intersection(bounds).integral
            if r.isNull || r.width < 1 || r.height < 1 { continue }
            let cell = max(6, min(r.width, r.height) / 2.5)
            result = scramble(base, r, cell: cell).composited(over: result)
        }
    } else {
        // The whole image: about 24 cells on the long side, a coarse layout stays.
        result = scramble(base, bounds, cell: max(8, max(w, h) / 24))
    }
    let ctx = CIContext(options: [.useSoftwareRenderer: false])
    guard let cg = ctx.createCGImage(result, from: bounds),
          let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: outPath) as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fail("encode", "cannot write \(outPath)", 9)
    }
    CGImageDestinationAddImage(dest, cg, nil)
    if !CGImageDestinationFinalize(dest) { fail("encode", "cannot write \(outPath)", 9) }
}

let a = Array(CommandLine.arguments.dropFirst())
switch (a.first, a.count) {
case ("analyze", 2): analyze(a[1])
case ("blur", 4) where a[1] == "--all": blur(a[2], a[3], boxes: nil)
case ("blur", 4): blur(a[1], a[2], boxes: readBoxes(a[3]))
default: fail("usage", "deck-vision analyze <image> | blur <image> <out.png> <boxes.json|-> | blur --all <image> <out.png>", 2)
}
