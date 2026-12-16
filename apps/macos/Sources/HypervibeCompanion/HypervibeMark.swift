import AppKit
import SwiftUI

/// The `~/` mark: home, in a terminal. Its slash becomes `!` when an app needs
/// the user, a change of shape that survives the menu bar's single colour.
struct HypervibeMark: View {
    var alert = false

    var body: some View {
        Image(nsImage: HypervibeMarkImage.make(alert: alert))
            .accessibilityLabel(alert ? "Hypervibe — needs attention" : "Hypervibe")
    }
}

@MainActor
enum HypervibeMarkImage {
    static func make(alert: Bool = false) -> NSImage {
        let text = NSAttributedString(
            string: alert ? "~!" : "~/",
            attributes: [
                .font: NSFont.monospacedSystemFont(ofSize: 14, weight: .bold),
                .kern: -1.0,
                .foregroundColor: NSColor.black,
            ]
        )
        let size = text.size()
        let image = NSImage(size: NSSize(width: ceil(size.width), height: 18), flipped: false) { bounds in
            text.draw(at: NSPoint(x: 0, y: (bounds.height - size.height) / 2))
            return true
        }
        image.isTemplate = true
        return image
    }
}
