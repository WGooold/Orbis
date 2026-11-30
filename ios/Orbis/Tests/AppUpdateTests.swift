import Foundation
import Testing
@testable import OrbisCore

private final class MockPayloadState: @unchecked Sendable {
    var sitePayload: String
    let lookupPayload: String

    init(sitePayload: String, lookupPayload: String) {
        self.sitePayload = sitePayload
        self.lookupPayload = lookupPayload
    }
}

@Suite("iOS app update detection and one-click routing")
struct AppUpdateTests {
    private static func makeURL(scheme: String, host: String, path: String) -> String {
        var components = URLComponents()
        components.scheme = scheme
        components.host = host
        components.path = path
        return components.string ?? ""
    }

    @Test func comparesSemverBuildAndPrereleaseCorrectly() {
        #expect(IOSAppUpdateLogic.isRemoteReleaseNewer(
            currentVersion: "0.1.63", currentBuild: 64,
            remoteVersion: "0.1.64", remoteBuild: nil
        ))
        #expect(IOSAppUpdateLogic.isRemoteReleaseNewer(
            currentVersion: "0.1.63", currentBuild: 64,
            remoteVersion: "0.1.63", remoteBuild: 65
        ))
        #expect(!IOSAppUpdateLogic.isRemoteReleaseNewer(
            currentVersion: "0.1.63", currentBuild: 64,
            remoteVersion: "0.1.63", remoteBuild: 64
        ))
        #expect(!IOSAppUpdateLogic.isRemoteReleaseNewer(
            currentVersion: "0.1.63", currentBuild: 64,
            remoteVersion: "0.1.64-beta.1", remoteBuild: 70
        ))
    }

    @Test func parsesSiteIOSMetadataAndTestFlightDirectScheme() throws {
        let json = """
        {
          "ios": "https://testflight.apple.com/join/9zGP1NZX",
          "iosVersion": "0.1.64",
          "iosBuild": "65"
        }
        """.data(using: .utf8)!

        let parsed = try #require(IOSAppUpdateLogic.parseSiteUpdate(
            data: json,
            currentVersion: "0.1.63",
            currentBuild: 64
        ))
        #expect(parsed.hasExplicitIOSVersion)
        let candidate = try #require(parsed.candidate)
        #expect(candidate.version == "0.1.64")
        #expect(candidate.versionTag == "v0.1.64")
        #expect(candidate.buildNumber == 65)
        #expect(candidate.primaryURL == IOSAppUpdateLogic.defaultTestFlightWebURL)
        #expect(candidate.directOpenURL?.scheme == "itms-beta")
        #expect(candidate.directOpenURL?.host == "testflight.apple.com")
        #expect(candidate.directOpenURL?.path == "/join/9zGP1NZX")

        let direct = IOSAppUpdateLogic.resolveOneClickOpenURL(for: candidate, canOpenScheme: { $0.scheme == "itms-beta" })
        #expect(direct.scheme == "itms-beta")
        #expect(direct.path == "/join/9zGP1NZX")

        let webFallback = IOSAppUpdateLogic.resolveOneClickOpenURL(for: candidate, canOpenScheme: { _ in false })
        #expect(webFallback == IOSAppUpdateLogic.defaultTestFlightWebURL)
    }

    @Test @MainActor func coordinatorFallsBackToITunesLookupAndHonorsPerVersionSnooze() async throws {
        let suiteName = "orbis.appUpdateTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let storeTrackURL = Self.makeURL(scheme: "https", host: "apps.apple.com", path: "/app/orbis")
        var currentNow = Date(timeIntervalSince1970: 1_700_000_000)
        let payloads = MockPayloadState(
            sitePayload: """
            {
              "ios": "https://testflight.apple.com/join/9zGP1NZX"
            }
            """,
            lookupPayload: """
            {
              "resultCount": 1,
              "results": [
                {
                  "version": "0.2.0",
                  "trackViewUrl": "\(storeTrackURL)"
                }
              ]
            }
            """
        )

        let coordinator = AppUpdateCoordinator(
            currentVersion: "0.1.63",
            currentBuild: 64,
            bundleIdentifier: "com.orbising.orbis.ios",
            defaults: defaults,
            nowProvider: { currentNow },
            skipEnvironmentChecks: true,
            canOpenScheme: { $0.scheme == "itms-apps" || $0.scheme == "itms-beta" },
            fetchData: { url in
                if url.host == "orbising.com" {
                    return Data(payloads.sitePayload.utf8)
                }
                return Data(payloads.lookupPayload.utf8)
            }
        )

        await coordinator.checkAutoIfNeeded()
        let firstCandidate = try #require(coordinator.availableUpdate)
        #expect(firstCandidate.versionTag == "v0.2.0")
        #expect(coordinator.promptVisible)

        var openedURL: URL?
        coordinator.performOneClickUpdate { openedURL = $0 }
        #expect(openedURL?.scheme == "itms-apps")
        #expect(openedURL?.host == "apps.apple.com")
        #expect(openedURL?.path == "/app/orbis")
        #expect(!coordinator.promptVisible)

        coordinator.snoozePrompt()
        currentNow = currentNow.addingTimeInterval(5 * 3600)
        await coordinator.checkAutoIfNeeded()
        #expect(!coordinator.promptVisible)

        payloads.sitePayload = """
        {
          "ios": "https://testflight.apple.com/join/9zGP1NZX",
          "iosVersion": "0.2.1",
          "iosBuild": 80
        }
        """
        currentNow = currentNow.addingTimeInterval(5 * 3600)
        await coordinator.checkAutoIfNeeded()
        #expect(coordinator.availableUpdate?.versionTag == "v0.2.1")
        #expect(coordinator.promptVisible)
    }
}
