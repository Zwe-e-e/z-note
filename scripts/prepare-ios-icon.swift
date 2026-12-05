import Foundation
import CoreGraphics
import ImageIO

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("Z Note icon: " + message + "\n").utf8))
    exit(EXIT_FAILURE)
}

guard CommandLine.arguments.count == 3 else { fail("Usage: prepare-ios-icon.swift <input.png> <output.png>") }
let input = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
let output = URL(fileURLWithPath: CommandLine.arguments[2]).standardizedFileURL
guard input != output else { fail("Output must not replace the original icon.") }
guard let source = CGImageSourceCreateWithURL(input as CFURL, nil) else { fail("Cannot open input PNG: \(input.path)") }
guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { fail("Cannot decode input PNG: \(input.path)") }
guard let space = CGColorSpace(name: CGColorSpace.sRGB) else { fail("Cannot create the sRGB color space.") }
let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
guard let context = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8,
                              bytesPerRow: 4096, space: space, bitmapInfo: bitmapInfo) else {
    fail("Cannot create the 32-bit opaque RGB drawing context.")
}
let bounds = CGRect(x: 0, y: 0, width: 1024, height: 1024)
context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
context.fill(bounds)
context.interpolationQuality = .high
context.draw(image, in: bounds)
guard let rendered = context.makeImage() else { fail("Cannot read the rendered icon pixels.") }
let png = NSMutableData()
guard let destination = CGImageDestinationCreateWithData(png, "public.png" as CFString, 1, nil) else {
    fail("Cannot create the PNG encoder.")
}
CGImageDestinationAddImage(destination, rendered, nil)
guard CGImageDestinationFinalize(destination) else { fail("Cannot finish encoding the PNG.") }
do {
    try FileManager.default.createDirectory(at: output.deletingLastPathComponent(), withIntermediateDirectories: true)
    try png.write(to: output, options: .atomic)
} catch { fail("Cannot write the generated PNG: \(error.localizedDescription)") }
guard let encoded = CGImageSourceCreateWithURL(output as CFURL, nil),
      let decoded = CGImageSourceCreateImageAtIndex(encoded, 0, nil) else {
    fail("The generated PNG could not be decoded.")
}
guard decoded.width == 1024 && decoded.height == 1024 else { fail("The generated icon has incorrect dimensions.") }
guard [CGImageAlphaInfo.none, .noneSkipFirst, .noneSkipLast].contains(decoded.alphaInfo) else {
    fail("The generated icon still has an alpha channel.")
}
print("Generated opaque 1024x1024 icon from the existing Z Note artwork.")
