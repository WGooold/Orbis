import Foundation

/// Ink metrics for meaningful small marks, not for decorative tracks or shadows.
enum OrbisIconLegibility {
    static let statusStroke: CGFloat = 1.75
    static let selectionStroke: CGFloat = 1.75
}

struct OrbisBotAvatarTreatment {
    let imageOpacity: Double
    let saturation: Double
    let outlineWidth: CGFloat

    init(dark: Bool, size: CGFloat, status: String, selected: Bool) {
        let offline = status == "offline"
        imageOpacity = offline ? 0.86 : 1
        saturation = offline ? 0.60 : 1
        // The selected accent outline already defines the edge. In dark themes the
        // light artwork has its own silhouette; on light wells give it a quiet inset edge.
        outlineWidth = dark || selected ? 0 : (size <= 24 ? 1 : 0.75)
    }
}
