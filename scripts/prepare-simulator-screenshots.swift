// macOS CI only. Preserve the actual simulator pixels and dimensions. Some
// simctl versions add an alpha channel even when all pixels are opaque.
import CoreGraphics
import Foundation
import ImageIO

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("Z Note screenshots: " + message + "\n").utf8))
    exit(EXIT_FAILURE)
}

let args = CommandLine.arguments
guard args.count >= 5 else { fail("Expected input, output, run and phase names.") }
let input = URL(fileURLWithPath: args[1], isDirectory: true)
let output = URL(fileURLWithPath: args[2], isDirectory: true)
let sizes: [String: Set<String>] = [
    "iphone": ["1320x2868", "1290x2796", "1179x2556", "1206x2622"],
    "ipad": ["2064x2752", "2048x2732"]
]
guard let allowed = sizes[output.lastPathComponent],
      let color = CGColorSpace(name: CGColorSpace.sRGB) else { fail("Unsupported device or color space.") }
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
for phase in args.dropFirst(4) {
    let path = input.appendingPathComponent(args[3] + "-" + phase + ".png")
    guard let source = CGImageSourceCreateWithURL(path as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { fail("Cannot open \(phase).") }
    let size = "\(image.width)x\(image.height)"
    guard allowed.contains(size) else { fail("Unexpected \(size) capture for \(phase).") }
    let info = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
    guard let bitmap = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                 bytesPerRow: image.width * 4, space: color, bitmapInfo: info) else {
        fail("Cannot create RGB bitmap.")
    }
    let bounds = CGRect(x: 0, y: 0, width: CGFloat(image.width), height: CGFloat(image.height))
    bitmap.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    bitmap.fill(bounds)
    bitmap.draw(image, in: bounds)
    let png = NSMutableData()
    guard let rendered = bitmap.makeImage(),
          let encoder = CGImageDestinationCreateWithData(png, "public.png" as CFString, 1, nil) else {
        fail("Cannot encode \(phase).")
    }
    CGImageDestinationAddImage(encoder, rendered, nil)
    guard CGImageDestinationFinalize(encoder),
          let check = CGImageSourceCreateWithData(png, nil),
          let decoded = CGImageSourceCreateImageAtIndex(check, 0, nil),
          decoded.width == image.width, decoded.height == image.height,
          [CGImageAlphaInfo.none, .noneSkipFirst, .noneSkipLast].contains(decoded.alphaInfo) else {
        fail("Invalid RGB PNG for \(phase).")
    }
    try png.write(to: output.appendingPathComponent(phase + ".png"), options: .atomic)
    print("Verified \(output.lastPathComponent) \(phase) (\(size), opaque RGB).")
}
