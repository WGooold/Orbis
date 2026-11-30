import Combine
import Foundation
#if canImport(UIKit) && !os(macOS)
import UIKit
#endif

public enum AppUpdateManualNotice: Equatable, Sendable {
    case upToDate
    case checkFailed
}

public struct IOSReleaseCandidate: Equatable, Sendable {
    public let version: String
    public let versionTag: String
    public let buildNumber: Int?
    public let primaryURL: URL
    public let directOpenURL: URL?

    public var versionKey: String {
        if let buildNumber {
            return "\(versionTag)#\(buildNumber)"
        }
        return versionTag
    }

    public init(
        version: String,
        versionTag: String,
        buildNumber: Int?,
        primaryURL: URL,
        directOpenURL: URL?
    ) {
        self.version = version
        self.versionTag = versionTag
        self.buildNumber = buildNumber
        self.primaryURL = primaryURL
        self.directOpenURL = directOpenURL
    }
}

public enum IOSAppUpdateLogic {
    public static let siteMetadataURL = URL(string: "https://orbising.com/v1/site")!
    public static let defaultTestFlightWebURL = URL(string: "https://testflight.apple.com/join/9zGP1NZX")!
    public static let defaultBundleIdentifier = "com.orbising.orbis.ios"
    public static let autoCheckInterval: TimeInterval = 4 * 60 * 60
    public static let snoozeInterval: TimeInterval = 24 * 60 * 60

    private static let allowedWebHosts: Set<String> = [
        "testflight.apple.com",
        "apps.apple.com",
        "itunes.apple.com",
        "orbising.com",
    ]

    public static func normalizeSemverCore(_ raw: String) -> [Int]? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            trimmed.removeFirst()
        }
        guard !trimmed.isEmpty else { return nil }
        let withoutBuild = trimmed.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        let core = withoutBuild.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? withoutBuild
        let parts = core.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count >= 3 else { return nil }
        var numbers: [Int] = []
        numbers.reserveCapacity(3)
        for part in parts.prefix(3) {
            guard !part.isEmpty, part.allSatisfy({ $0.isNumber }), let val = Int(part) else {
                return nil
            }
            numbers.append(val)
        }
        return numbers
    }

    public static func isPreReleaseSemver(_ raw: String) -> Bool {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            trimmed.removeFirst()
        }
        let withoutBuild = trimmed.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        return withoutBuild.contains("-")
    }

    public static func isRemoteReleaseNewer(
        currentVersion: String,
        currentBuild: Int?,
        remoteVersion: String,
        remoteBuild: Int?
    ) -> Bool {
        if !isPreReleaseSemver(currentVersion) && isPreReleaseSemver(remoteVersion) {
            return false
        }
        guard let current = normalizeSemverCore(currentVersion),
              let remote = normalizeSemverCore(remoteVersion) else {
            return false
        }
        for idx in 0..<3 {
            if remote[idx] > current[idx] { return true }
            if remote[idx] < current[idx] { return false }
        }
        if let remoteBuild, let currentBuild, remoteBuild > currentBuild {
            return true
        }
        return false
    }

    public static func validatedWebURL(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "https",
              let host = url.host?.lowercased(),
              allowedWebHosts.contains(host) else {
            return nil
        }
        return url
    }

    public static func makeDirectSchemeURL(from webURL: URL) -> URL? {
        guard let scheme = webURL.scheme?.lowercased(), scheme == "https",
              let host = webURL.host?.lowercased() else {
            return nil
        }
        var components = URLComponents(url: webURL, resolvingAgainstBaseURL: false)
        if host == "testflight.apple.com" && webURL.path.hasPrefix("/join/") {
            components?.scheme = "itms-beta"
            return components?.url
        }
        if host == "apps.apple.com" || host == "itunes.apple.com" {
            components?.scheme = "itms-apps"
            return components?.url
        }
        return nil
    }

    public struct SiteParseResult: Equatable, Sendable {
        public let candidate: IOSReleaseCandidate?
        public let hasExplicitIOSVersion: Bool
        public let fallbackWebURL: URL
    }

    public static func parseSiteUpdate(
        data: Data,
        currentVersion: String,
        currentBuild: Int?
    ) -> SiteParseResult? {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return nil
        }
        let fallbackURL = validatedWebURL(obj["ios"] as? String) ?? defaultTestFlightWebURL
        let rawVersion = (obj["iosVersion"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let remoteBuild: Int? = {
            if let num = obj["iosBuild"] as? Int, num > 0 { return num }
            if let str = (obj["iosBuild"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               let num = Int(str), num > 0 { return num }
            return nil
        }()

        guard !rawVersion.isEmpty else {
            return SiteParseResult(candidate: nil, hasExplicitIOSVersion: false, fallbackWebURL: fallbackURL)
        }
        guard normalizeSemverCore(rawVersion) != nil else {
            return SiteParseResult(candidate: nil, hasExplicitIOSVersion: true, fallbackWebURL: fallbackURL)
        }
        guard isRemoteReleaseNewer(
            currentVersion: currentVersion,
            currentBuild: currentBuild,
            remoteVersion: rawVersion,
            remoteBuild: remoteBuild
        ) else {
            return SiteParseResult(candidate: nil, hasExplicitIOSVersion: true, fallbackWebURL: fallbackURL)
        }

        let normalized = rawVersion.hasPrefix("v") || rawVersion.hasPrefix("V")
            ? String(rawVersion.dropFirst())
            : rawVersion
        let candidate = IOSReleaseCandidate(
            version: normalized,
            versionTag: "v\(normalized)",
            buildNumber: remoteBuild,
            primaryURL: fallbackURL,
            directOpenURL: makeDirectSchemeURL(from: fallbackURL)
        )
        return SiteParseResult(candidate: candidate, hasExplicitIOSVersion: true, fallbackWebURL: fallbackURL)
    }

    public struct IOSReleaseResult: Equatable, Sendable {
        public let candidate: IOSReleaseCandidate?
    }

    public static func parseITunesLookupUpdate(
        data: Data,
        currentVersion: String,
        currentBuild: Int?
    ) -> IOSReleaseResult? {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let results = obj["results"] as? [[String: Any]] else {
            return nil
        }
        guard let first = results.first else {
            return IOSReleaseResult(candidate: nil)
        }
        let rawVersion = (first["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !rawVersion.isEmpty,
              isRemoteReleaseNewer(
                  currentVersion: currentVersion,
                  currentBuild: currentBuild,
                  remoteVersion: rawVersion,
                  remoteBuild: nil
              ),
              let storeURL = validatedWebURL(first["trackViewUrl"] as? String) else {
            return IOSReleaseResult(candidate: nil)
        }
        let normalized = rawVersion.hasPrefix("v") || rawVersion.hasPrefix("V")
            ? String(rawVersion.dropFirst())
            : rawVersion
        return IOSReleaseResult(
            candidate: IOSReleaseCandidate(
                version: normalized,
                versionTag: "v\(normalized)",
                buildNumber: nil,
                primaryURL: storeURL,
                directOpenURL: makeDirectSchemeURL(from: storeURL)
            )
        )
    }

    public static func resolveOneClickOpenURL(
        for candidate: IOSReleaseCandidate?,
        fallbackWebURL: URL = defaultTestFlightWebURL,
        canOpenScheme: (URL) -> Bool
    ) -> URL {
        if let candidate {
            if let direct = candidate.directOpenURL, canOpenScheme(direct) {
                return direct
            }
            return candidate.primaryURL
        }
        if let directFallback = makeDirectSchemeURL(from: fallbackWebURL), canOpenScheme(directFallback) {
            return directFallback
        }
        return fallbackWebURL
    }

    public static func shouldShowProactivePrompt(
        versionKey: String,
        snoozedVersionKey: String?,
        snoozedUntil: Date?,
        now: Date
    ) -> Bool {
        guard let snoozedVersionKey, !snoozedVersionKey.isEmpty,
              snoozedVersionKey == versionKey,
              let snoozedUntil else {
            return true
        }
        return now >= snoozedUntil
    }
}

@MainActor
public final class AppUpdateCoordinator: ObservableObject {
    public static let shared = AppUpdateCoordinator()

    private static let keyLastCheckEpoch = "orbis.appUpdate.lastCheckEpoch"
    private static let keySnoozedVersion = "orbis.appUpdate.snoozedVersion"
    private static let keySnoozedUntilEpoch = "orbis.appUpdate.snoozedUntilEpoch"

    @Published public private(set) var availableUpdate: IOSReleaseCandidate?
    @Published public private(set) var checking: Bool = false
    @Published public private(set) var manualNotice: AppUpdateManualNotice?
    @Published public var promptVisible: Bool = false

    public let currentVersion: String
    public let currentBuild: Int?
    public let bundleIdentifier: String

    private let defaults: UserDefaults
    private let nowProvider: () -> Date
    private let fetchData: @Sendable (URL) async throws -> Data
    private let canOpenScheme: @MainActor (URL) -> Bool
    private let skipEnvironmentChecks: Bool
    private var fallbackWebURL: URL = IOSAppUpdateLogic.defaultTestFlightWebURL

    public init(
        currentVersion: String? = nil,
        currentBuild: Int? = nil,
        bundleIdentifier: String? = nil,
        defaults: UserDefaults = .standard,
        nowProvider: @escaping () -> Date = Date.init,
        skipEnvironmentChecks: Bool = true,
        canOpenScheme: (@MainActor (URL) -> Bool)? = nil,
        fetchData: (@Sendable (URL) async throws -> Data)? = nil
    ) {
        let info = Bundle.main.infoDictionary
        let resolvedVersion = currentVersion
            ?? (info?["CFBundleShortVersionString"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? "0.1.63"
        self.currentVersion = resolvedVersion.hasPrefix("v") ? String(resolvedVersion.dropFirst()) : resolvedVersion
        if let currentBuild {
            self.currentBuild = currentBuild
        } else if let rawBuild = (info?["CFBundleVersion"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let parsedBuild = Int(rawBuild) {
            self.currentBuild = parsedBuild
        } else {
            self.currentBuild = nil
        }
        self.bundleIdentifier = bundleIdentifier
            ?? Bundle.main.bundleIdentifier
            ?? IOSAppUpdateLogic.defaultBundleIdentifier
        self.defaults = defaults
        self.nowProvider = nowProvider
        self.skipEnvironmentChecks = skipEnvironmentChecks
        self.canOpenScheme = canOpenScheme ?? { url in
            #if canImport(UIKit) && !os(macOS)
            return UIApplication.shared.canOpenURL(url)
            #else
            _ = url
            return false
            #endif
        }
        self.fetchData = fetchData ?? { url in
            var request = URLRequest(url: url)
            request.timeoutInterval = 12
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            let session = URLSession(configuration: config)
            defer { session.finishTasksAndInvalidate() }
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw URLError(.badServerResponse)
            }
            return data
        }
    }

    private convenience init() {
        self.init(skipEnvironmentChecks: false)
    }

    private var shouldSkipAutoCheck: Bool {
        guard !skipEnvironmentChecks else { return false }
        let args = ProcessInfo.processInfo.arguments
        if args.contains(where: { $0.hasPrefix("--preview-") || $0 == "-XCTest" }) {
            return true
        }
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            return true
        }
        return false
    }

    public func checkAutoIfNeeded() async {
        guard !shouldSkipAutoCheck, !checking else { return }
        let now = nowProvider()
        let lastEpoch = defaults.double(forKey: Self.keyLastCheckEpoch)
        if lastEpoch > 0, now.timeIntervalSince1970 - lastEpoch < IOSAppUpdateLogic.autoCheckInterval {
            if let existing = availableUpdate, isPromptAllowed(for: existing, now: now) {
                promptVisible = true
            }
            return
        }
        await performCheck(manual: false)
    }

    public func checkManual() async {
        guard !checking else { return }
        await performCheck(manual: true)
    }

    private func performCheck(manual: Bool) async {
        checking = true
        if manual {
            manualNotice = nil
        }
        defer { checking = false }

        do {
            let siteData = try await fetchData(IOSAppUpdateLogic.siteMetadataURL)
            guard let siteResult = IOSAppUpdateLogic.parseSiteUpdate(
                data: siteData,
                currentVersion: currentVersion,
                currentBuild: currentBuild
            ) else {
                throw URLError(.cannotParseResponse)
            }
            fallbackWebURL = siteResult.fallbackWebURL

            var resolvedCandidate = siteResult.candidate
            if resolvedCandidate == nil && !siteResult.hasExplicitIOSVersion {
                var lookupComponents = URLComponents(string: "https://itunes.apple.com/lookup")
                lookupComponents?.queryItems = [URLQueryItem(name: "bundleId", value: bundleIdentifier)]
                if let lookupURL = lookupComponents?.url,
                   let lookupData = try? await fetchData(lookupURL),
                   let lookupResult = IOSAppUpdateLogic.parseITunesLookupUpdate(
                       data: lookupData,
                       currentVersion: currentVersion,
                       currentBuild: currentBuild
                   ) {
                    resolvedCandidate = lookupResult.candidate
                }
            }

            let now = nowProvider()
            defaults.set(now.timeIntervalSince1970, forKey: Self.keyLastCheckEpoch)
            availableUpdate = resolvedCandidate
            if let candidate = resolvedCandidate {
                manualNotice = nil
                if manual || isPromptAllowed(for: candidate, now: now) {
                    promptVisible = true
                }
            } else {
                promptVisible = false
                if manual {
                    manualNotice = .upToDate
                }
            }
        } catch is CancellationError {
            return
        } catch {
            if manual {
                manualNotice = .checkFailed
            }
        }
    }

    public func markPromptPresented() {
        promptVisible = false
    }

    public func snoozePrompt() {
        promptVisible = false
        guard let candidate = availableUpdate else { return }
        let until = nowProvider().addingTimeInterval(IOSAppUpdateLogic.snoozeInterval)
        defaults.set(candidate.versionKey, forKey: Self.keySnoozedVersion)
        defaults.set(until.timeIntervalSince1970, forKey: Self.keySnoozedUntilEpoch)
    }

    public func performOneClickUpdate(openURL: (URL) -> Void) {
        promptVisible = false
        let target = IOSAppUpdateLogic.resolveOneClickOpenURL(
            for: availableUpdate,
            fallbackWebURL: fallbackWebURL,
            canOpenScheme: canOpenScheme
        )
        openURL(target)
    }

    private func isPromptAllowed(for candidate: IOSReleaseCandidate, now: Date) -> Bool {
        let snoozedVersion = defaults.string(forKey: Self.keySnoozedVersion)
        let snoozedEpoch = defaults.double(forKey: Self.keySnoozedUntilEpoch)
        let snoozedUntil = snoozedEpoch > 0 ? Date(timeIntervalSince1970: snoozedEpoch) : nil
        return IOSAppUpdateLogic.shouldShowProactivePrompt(
            versionKey: candidate.versionKey,
            snoozedVersionKey: snoozedVersion,
            snoozedUntil: snoozedUntil,
            now: now
        )
    }
}
