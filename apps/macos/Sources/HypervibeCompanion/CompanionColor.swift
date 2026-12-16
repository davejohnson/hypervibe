import AppKit
import HypervibeCompanionCore
import SwiftUI

/// The Hypervibe site's look: ink surfaces, thin frames, a green signal and a
/// terminal face for machine values. Dark whatever the system appearance.
enum CompanionColor {
    static let canvas = Color(red: 0.031, green: 0.043, blue: 0.051)
    static let panel = Color(red: 0.051, green: 0.071, blue: 0.082)
    static let frame = Color(red: 0.149, green: 0.200, blue: 0.227)
    static let text = Color(red: 0.784, green: 0.820, blue: 0.839)
    static let muted = Color(red: 0.576, green: 0.631, blue: 0.663)
    static let signal = Color(red: 0.475, green: 0.851, blue: 0.545)
    static let accent = Color(red: 0.471, green: 0.784, blue: 0.867)
    static let success = signal
    static let warning = Color(red: 0.847, green: 0.694, blue: 0.357)
    static let failure = Color(red: 0.949, green: 0.655, blue: 0.655)
    static let idle = muted
    static let hairline = frame
}

extension Font {
    /// Machine values: addresses, timings, environments, status words.
    static func terminal(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }
}

extension StatusLevel {
    /// A symbol per level, as on the site's badges, so colour is never the only signal.
    var symbol: String {
        switch self {
        case .good: "✓"
        case .unknown: "○"
        case .attention: "!"
        case .down: "✕"
        }
    }

    var tone: Color { self == .unknown ? CompanionColor.muted : color }
}

private struct CompanionBackdrop: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background {
                ZStack {
                    CompanionColor.canvas
                    Canvas { context, size in
                        var grid = Path()
                        for x in stride(from: 0, through: size.width, by: 32) {
                            grid.move(to: CGPoint(x: x, y: 0))
                            grid.addLine(to: CGPoint(x: x, y: size.height))
                        }
                        for y in stride(from: 0, through: size.height, by: 32) {
                            grid.move(to: CGPoint(x: 0, y: y))
                            grid.addLine(to: CGPoint(x: size.width, y: y))
                        }
                        context.stroke(grid, with: .color(CompanionColor.signal.opacity(0.035)), lineWidth: 1)
                    }
                }
                .ignoresSafeArea()
            }
            .foregroundStyle(CompanionColor.text)
            .tint(CompanionColor.signal)
            .preferredColorScheme(.dark)
    }
}

private struct CompanionPanel: ViewModifier {
    var border = CompanionColor.frame

    func body(content: Content) -> some View {
        content
            .background(CompanionColor.panel, in: RoundedRectangle(cornerRadius: 3))
            .overlay { RoundedRectangle(cornerRadius: 3).strokeBorder(border, lineWidth: 1) }
    }
}

/// A framed square control whose border turns green under the pointer.
struct CompanionIconButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Surface(configuration: configuration)
    }

    private struct Surface: View {
        let configuration: Configuration
        @State private var hovering = false
        @Environment(\.isEnabled) private var isEnabled

        var body: some View {
            configuration.label
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(hovering ? CompanionColor.signal : CompanionColor.muted)
                .frame(width: 26, height: 26)
                .modifier(CompanionPanel(border: hovering ? CompanionColor.signal : CompanionColor.frame))
                .contentShape(Rectangle())
                .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
                .onHover { hovering = $0 }
        }
    }
}

/// The site's primary button: green text in a green frame.
struct CompanionActionButtonStyle: ButtonStyle {
    var tone = CompanionColor.signal

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.terminal(11, weight: .medium))
            .foregroundStyle(tone)
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(tone.opacity(configuration.isPressed ? 0.18 : 0.08), in: RoundedRectangle(cornerRadius: 3))
            .overlay { RoundedRectangle(cornerRadius: 3).strokeBorder(tone.opacity(0.5), lineWidth: 1) }
            .contentShape(Rectangle())
    }
}

/// The project's own mark: an icon from its folder, else its initial.
struct ProjectLogo: View {
    let project: CompanionProject
    var size: CGFloat = 36

    @MainActor private static var cache: [String: NSImage?] = [:]

    private static let candidates = [
        "public/apple-touch-icon.png", "public/icon.png", "public/logo.png", "public/favicon.png",
        "public/favicon.svg", "public/logo.svg", "app/icon.png", "src/app/icon.png", "app/favicon.ico",
        "static/favicon.png", "assets/icon.png", "assets/logo.png", "public/favicon.ico", "favicon.ico",
    ]

    @MainActor private static func image(in folder: String) -> NSImage? {
        if let known = cache[folder] { return known }
        let root = URL(fileURLWithPath: folder, isDirectory: true)
        let found = candidates.lazy.compactMap { NSImage(contentsOf: root.appendingPathComponent($0)) }.first
        cache[folder] = found
        return found
    }

    var body: some View {
        Group {
            if let image = Self.image(in: project.repositoryPath) {
                Image(nsImage: image).resizable().interpolation(.high).scaledToFit()
            } else {
                Text(project.displayName.prefix(1).uppercased())
                    .font(.terminal(size * 0.5, weight: .bold))
                    .foregroundStyle(CompanionColor.signal)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(CompanionColor.panel)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 4))
        .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(CompanionColor.frame, lineWidth: 1) }
        .accessibilityHidden(true)
    }
}

/// "hyper" in white, "vibe" in green, in the terminal face.
struct Wordmark: View {
    var body: some View {
        (Text("hyper").foregroundStyle(.white) + Text("vibe").foregroundStyle(CompanionColor.signal))
            .font(.terminal(15, weight: .semibold))
            .tracking(-0.4)
            .accessibilityLabel("Hypervibe")
    }
}

extension View {
    func companionBackdrop() -> some View {
        modifier(CompanionBackdrop())
    }

    func companionCardSurface(border: Color = CompanionColor.frame) -> some View {
        modifier(CompanionPanel(border: border))
    }

    /// Framed pill used for the pickers and small actions.
    func companionChip() -> some View {
        padding(.horizontal, 9)
            .frame(height: 26)
            .modifier(CompanionPanel())
            .contentShape(Rectangle())
    }

    /// Small uppercase section label.
    func eyebrow() -> some View {
        font(.system(size: 10, weight: .semibold))
            .tracking(0.7)
            .textCase(.uppercase)
            .foregroundStyle(CompanionColor.muted)
    }
}
