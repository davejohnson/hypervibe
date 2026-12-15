import AppKit
import SwiftUI

enum CompanionColor {
    static let menu = adaptive(
        light: NSColor(srgbRed: 0.98, green: 0.984, blue: 0.996, alpha: 1),
        dark: NSColor(srgbRed: 0.09, green: 0.102, blue: 0.13, alpha: 1)
    )

    static let accent = adaptive(
        light: NSColor(srgbRed: 0.33, green: 0.41, blue: 0.62, alpha: 1),
        dark: NSColor(srgbRed: 0.74, green: 0.79, blue: 0.98, alpha: 1)
    )

    static let success = adaptive(
        light: NSColor(srgbRed: 0.16, green: 0.42, blue: 0.38, alpha: 1),
        dark: NSColor(srgbRed: 0.54, green: 0.76, blue: 0.70, alpha: 1)
    )

    static let warning = adaptive(
        light: NSColor(srgbRed: 0.58, green: 0.35, blue: 0.09, alpha: 1),
        dark: NSColor(srgbRed: 0.86, green: 0.70, blue: 0.45, alpha: 1)
    )

    static let failure = adaptive(
        light: NSColor(srgbRed: 0.61, green: 0.30, blue: 0.21, alpha: 1),
        dark: NSColor(srgbRed: 0.89, green: 0.64, blue: 0.55, alpha: 1)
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
