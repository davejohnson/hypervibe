import SwiftUI

/// One dark look for every surface, whatever the system appearance.
enum CompanionColor {
    static let canvas = Color(red: 0.047, green: 0.043, blue: 0.078)
    static let accent = Color(red: 0.655, green: 0.545, blue: 0.98)
    /// The app icon's sunrise: violet through magenta to orange.
    static let brand = LinearGradient(
        colors: [
            Color(red: 0.486, green: 0.227, blue: 0.929),
            Color(red: 0.851, green: 0.275, blue: 0.937),
            Color(red: 0.984, green: 0.573, blue: 0.235),
        ],
        startPoint: .topLeading, endPoint: .bottomTrailing
    )
    static let success = Color(red: 0.310, green: 0.776, blue: 0.525)
    static let warning = Color(red: 0.98, green: 0.75, blue: 0.28)
    static let failure = Color(red: 0.99, green: 0.47, blue: 0.47)
    static let idle = Color(red: 0.44, green: 0.48, blue: 0.57)
    static let hairline = Color.white.opacity(0.08)
}

private struct CompanionBackdrop: ViewModifier {
    let glow: Color

    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background {
                ZStack {
                    CompanionColor.canvas
                    RadialGradient(
                        colors: [glow.opacity(0.20), .clear],
                        center: UnitPoint(x: 0.92, y: 0),
                        startRadius: 8,
                        endRadius: 340
                    )
                }
                .ignoresSafeArea()
                .animation(.easeInOut(duration: 0.6), value: glow)
            }
            .tint(CompanionColor.accent)
            .preferredColorScheme(.dark)
    }
}

private struct CompanionCardSurface: ViewModifier {
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        content
            .background {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(Color.white.opacity(0.05))
                    .overlay {
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
                    }
            }
    }
}

/// A quiet square control that lights up under the pointer.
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
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(hovering ? .primary : .secondary)
                .frame(width: 26, height: 26)
                .background(
                    Color.white.opacity(configuration.isPressed ? 0.16 : (hovering ? 0.10 : 0.05)),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .contentShape(Rectangle())
                .opacity(isEnabled ? 1 : 0.5)
                .onHover { hovering = $0 }
        }
    }
}

/// A status light with a soft halo, so state reads before any word does.
struct StatusLight: View {
    let color: Color
    var size: CGFloat = 8

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .shadow(color: color.opacity(0.9), radius: size * 0.6)
            .accessibilityHidden(true)
    }
}

extension View {
    func companionBackdrop(glow: Color = CompanionColor.accent) -> some View {
        modifier(CompanionBackdrop(glow: glow))
    }

    func companionCardSurface(cornerRadius: CGFloat) -> some View {
        modifier(CompanionCardSurface(cornerRadius: cornerRadius))
    }

    /// Dark pill used for the pickers and small actions.
    func companionChip() -> some View {
        padding(.horizontal, 9)
            .frame(height: 26)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
            }
            .contentShape(Rectangle())
    }
}
