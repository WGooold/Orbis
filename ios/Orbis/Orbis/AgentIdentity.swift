/// Presentation identity, shared by the app and Live Activity without changing wire kinds.
struct AgentIdentity {
    static let pi = AgentIdentity("Pi", "AgentPi", original: true)
    static let codexDesktopTitle = AgentCatalog.desktopTitle(for: "codexDesktop") ?? "Codex Desktop"
    static let deepSeekDesktopTitle = AgentCatalog.desktopTitle(for: "dshDesktop") ?? "DeepSeek Desktop"
    static let kimiDesktopTitle = AgentCatalog.desktopTitle(for: "kimiCodeDesktop") ?? "Kimi Code Desktop"

    static func desktopTitle(for kind: String) -> String? {
        AgentCatalog.desktopTitle(for: kind)
    }

    let title: String
    let original: Bool
    let monogram: String?
    private let asset: String
    private let darkAsset: String?

    private init(_ title: String, _ asset: String, darkAsset: String? = nil, original: Bool = false, monogram: String? = nil) {
        self.title = title
        self.asset = asset
        self.darkAsset = darkAsset
        self.original = original
        self.monogram = monogram
    }

    init?(kind: String?) {
        if AgentCatalog.isExtKind(kind), let title = AgentCatalog.mobileTitle(for: kind) {
            self.init(title, "OrbisMark", original: false, monogram: AgentCatalog.monogram(for: kind))
            return
        }
        guard let brand = AgentCatalog.brand(for: kind),
              let title = AgentCatalog.mobileTitle(for: kind) else { return nil }
        self.init(title, brand.iosAsset, darkAsset: brand.iosDarkAsset, original: brand.iosOriginal)
    }

    func assetName(dark: Bool) -> String { dark ? (darkAsset ?? asset) : asset }
}
