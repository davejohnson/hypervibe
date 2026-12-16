import AppKit
import Foundation

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write(
        Data("usage: GenerateAppIcon.swift <iconset-directory>\n".utf8)
    )
    exit(2)
}

let outputDirectory = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(
    at: outputDirectory,
    withIntermediateDirectories: true
)

let variants: [(name: String, pixels: Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

func rgb(_ red: CGFloat, _ green: CGFloat, _ blue: CGFloat, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(calibratedRed: red / 255, green: green / 255, blue: blue / 255, alpha: alpha)
}

for variant in variants {
    let size = CGFloat(variant.pixels)
    let image = NSImage(size: NSSize(width: size, height: size))
    image.lockFocus()
    NSGraphicsContext.current?.imageInterpolation = .high

    // Standard macOS app-icon metrics: the tile fills ~824/1024 of the canvas.
    let canvas = NSRect(x: 0, y: 0, width: size, height: size)
    let tile = canvas.insetBy(dx: size * 0.098, dy: size * 0.098)
    let tilePath = NSBezierPath(
        roundedRect: tile,
        xRadius: tile.width * 0.225,
        yRadius: tile.width * 0.225
    )

    // The Hypervibe site's ink, frame and signal green.
    rgb(8, 11, 13).setFill()
    tilePath.fill()
    rgb(38, 51, 58).setStroke()
    tilePath.lineWidth = max(size * 0.012, 1)
    tilePath.stroke()

    let mark = NSAttributedString(
        string: "~/",
        attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: size * 0.40, weight: .bold),
            .kern: -size * 0.03,
            .foregroundColor: rgb(121, 217, 139),
        ]
    )
    let markSize = mark.size()
    // The kern trails the last glyph; shift right by half of it to centre the ink.
    mark.draw(at: NSPoint(x: tile.midX - markSize.width / 2 + size * 0.015, y: tile.midY - markSize.height / 2))

    image.unlockFocus()

    guard let tiff = image.tiffRepresentation,
        let bitmap = NSBitmapImageRep(data: tiff),
        let png = bitmap.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "HypervibeIcon", code: 1)
    }
    try png.write(to: outputDirectory.appendingPathComponent(variant.name))
}
