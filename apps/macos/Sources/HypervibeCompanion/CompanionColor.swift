import AppKit
import SwiftUI

enum CompanionColor {
    static let menu = adaptive(
        light: NSColor(srgbRed: 0.973, green: 0.980, blue: 0.978, alpha: 1),
        dark: NSColor(srgbRed: 0.051, green: 0.071, blue: 0.082, alpha: 1)
    )

    /// Semantic foreground colors chosen to remain legible on the companion's
    /// surfaces while retaining clear light/dark mode meaning.
    static let success = adaptive(
        light: NSColor(srgbRed: 0.086, green: 0.396, blue: 0.204, alpha: 1),
        dark: NSColor(srgbRed: 0.46, green: 0.85, blue: 0.54, alpha: 1)
    )

    static let warning = adaptive(
        light: NSColor(srgbRed: 0.604, green: 0.204, blue: 0.071, alpha: 1),
        dark: NSColor(srgbRed: 0.992, green: 0.729, blue: 0.455, alpha: 1)
    )

    private static func adaptive(light: NSColor, dark: NSColor) -> Color {
        Color(
            nsColor: NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                    ? dark
                    : light
            }
        )
    }
}

private struct CompanionCardSurface: ViewModifier {
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        content
            .background {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(Color(nsColor: .controlBackgroundColor))
                    .overlay {
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .stroke(Color(nsColor: .separatorColor), lineWidth: 0.5)
                    }
            }
    }
}

extension View {
    func companionCardSurface(cornerRadius: CGFloat) -> some View {
        modifier(CompanionCardSurface(cornerRadius: cornerRadius))
    }
}
