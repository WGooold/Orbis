// 测试用途：验证工作区虚拟路径映射、离线本地依赖索引与递归扫描、单文件 HTML 内联打包
// （含 CSS/JS/data URI 与 fetch shim 及体积预算）以及保留相对路径的 PKZIP 2.0 归档写入。
import Foundation
import Testing
@testable import OrbisCore

@Suite("Workspace Offline Bundle, Virtual Path Mapping & ZIP Export")
struct WorkspaceOfflineBundleTests {
    @Test("Maps POSIX, Windows drive, UNC, relative ../ and URL-encoded virtual web paths")
    func virtualWebPathRoundTripAndTraversal() throws {
        // POSIX path + native WebKit ../ resolution without origin clamping
        let posixMain = "/Projects/design/outputs/dashboard.html"
        let posixVirtual = workspaceVirtualWebPath(for: posixMain)
        #expect(posixVirtual == "Projects/design/outputs/dashboard.html")

        let baseURL = try #require(URL(string: "orbis-web-preview://origin/\(posixVirtual)"))
        let siblingURL = try #require(URL(string: "../shared/logo.png?v=3#top", relativeTo: baseURL)?.absoluteURL)
        #expect(siblingURL.path == "/Projects/design/shared/logo.png")
        #expect(
            workspaceHostPath(fromVirtualWebPath: siblingURL.path, baseHostPath: posixMain)
                == "/Projects/design/shared/logo.png"
        )

        // Windows drive path (backslash separator preserved) + ../ traversal
        let winMain = #"C:\Projects\design\outputs\dashboard.html"#
        let winVirtual = workspaceVirtualWebPath(for: winMain)
        #expect(winVirtual == "win-drive-C/Projects/design/outputs/dashboard.html")

        let winBaseURL = try #require(URL(string: "orbis-web-preview://origin/\(winVirtual)"))
        let winSiblingURL = try #require(URL(string: "../shared/logo.png", relativeTo: winBaseURL)?.absoluteURL)
        #expect(winSiblingURL.path == "/win-drive-C/Projects/design/shared/logo.png")
        #expect(
            workspaceHostPath(fromVirtualWebPath: winSiblingURL.path, baseHostPath: winMain)
                == #"C:\Projects\design\shared\logo.png"#
        )

        // Windows forward-slash style preserved when baseHostPath uses forward slashes
        #expect(
            workspaceHostPath(
                fromVirtualWebPath: "/win-drive-D/Reports/chart.png",
                baseHostPath: "D:/Reports/index.html"
            ) == "D:/Reports/chart.png"
        )

        // Windows UNC path round-trip
        let uncMain = #"\\fileserver\design\outputs\dashboard.html"#
        let uncVirtual = workspaceVirtualWebPath(for: uncMain)
        #expect(uncVirtual == "win-unc/fileserver/design/outputs/dashboard.html")
        #expect(
            workspaceHostPath(fromVirtualWebPath: "/" + uncVirtual, baseHostPath: uncMain)
                == uncMain
        )

        // URL-encoded Chinese, spaces, query and hash stripped cleanly
        let encoded = "/Projects/%E6%8A%A5%E5%91%8A/my%20chart.png?cache=bust&t=1#section-2"
        #expect(
            workspaceHostPath(fromVirtualWebPath: encoded, baseHostPath: "/Projects/报告/index.html")
                == "/Projects/报告/my chart.png"
        )
    }

    @Test("Scans HTML dependencies recursively with CSS/JS traversal, scheme filtering, and cycle protection")
    func scansHTMLDependenciesRecursivelyWithCycleGuard() {
        let html = """
        <!doctype html>
        <html>
        <head>
          <link rel="stylesheet" href="./styles.css?v=1">
          <link rel="stylesheet" href="https://cdn.example.com/reset.css">
          <link rel="icon" href="../shared/favicon.ico">
          <style>
            @import "./theme.css";
            .hero { background-image: url('../shared/bg.png#hero'); }
          </style>
        </head>
        <body>
          <!-- <img src="./commented-out.png"> -->
          <img src="./chart.png" srcset="./chart-1x.png 1x, ./chart-2x.png 2x, data:image/png;base64,AAAA 3x">
          <video poster="./poster.jpg"><source src="./clip.mp4"></video>
          <audio src="./clip.mp3"></audio>
          <div style="background: url('./inline-tile.webp')"></div>
          <a href="#top">Top</a>
          <a href="mailto:test@example.com">Mail</a>
          <a href="javascript:void(0)">JS</a>
          <script src="./app.js"></script>
          <script>
            import { render } from "./helper.mjs";
            fetch("./metrics.json?ts=42");
            fetch("https://api.example.com/live");
          </script>
        </body>
        </html>
        """

        let files: [String: String] = [
            "/Projects/design/outputs/styles.css": """
            @import "./nested.css";
            body { background: url("../shared/pattern.svg"); }
            """,
            "/Projects/design/outputs/nested.css": """
            /* Cycle back to styles.css must not loop infinitely */
            @import "./styles.css";
            @font-face { src: url("../shared/font.woff2"); }
            """,
            "/Projects/design/outputs/theme.css": """
            .badge { background: url("data:image/svg+xml;base64,AAA"); }
            """,
            "/Projects/design/outputs/app.js": """
            import utils from "./utils.js";
            fetch("../shared/config.json");
            """,
            "/Projects/design/outputs/utils.js": """
            import "./app.js";
            fetch("./extra.csv");
            """,
        ]

        let found = scanOfflineReferencedPaths(
            text: html,
            baseSourcePath: "/Projects/design/outputs/dashboard.html",
            isMarkdown: false,
            maxDepth: 3,
            readText: { files[$0] }
        )

        #expect(found.contains("/Projects/design/outputs/styles.css"))
        #expect(found.contains("/Projects/design/shared/favicon.ico"))
        #expect(found.contains("/Projects/design/outputs/theme.css"))
        #expect(found.contains("/Projects/design/shared/bg.png"))
        #expect(found.contains("/Projects/design/outputs/chart.png"))
        #expect(found.contains("/Projects/design/outputs/chart-1x.png"))
        #expect(found.contains("/Projects/design/outputs/chart-2x.png"))
        #expect(found.contains("/Projects/design/outputs/poster.jpg"))
        #expect(found.contains("/Projects/design/outputs/clip.mp4"))
        #expect(found.contains("/Projects/design/outputs/clip.mp3"))
        #expect(found.contains("/Projects/design/outputs/inline-tile.webp"))
        #expect(found.contains("/Projects/design/outputs/app.js"))
        #expect(found.contains("/Projects/design/outputs/helper.mjs"))
        #expect(found.contains("/Projects/design/outputs/metrics.json"))
        // Recursive CSS + JS deps
        #expect(found.contains("/Projects/design/outputs/nested.css"))
        #expect(found.contains("/Projects/design/shared/pattern.svg"))
        #expect(found.contains("/Projects/design/shared/font.woff2"))
        #expect(found.contains("/Projects/design/outputs/utils.js"))
        #expect(found.contains("/Projects/design/shared/config.json"))
        #expect(found.contains("/Projects/design/outputs/extra.csv"))
        // Skipped external / commented / data schemes
        #expect(!found.contains(where: { $0.contains("cdn.example.com") || $0.contains("api.example.com") }))
        #expect(!found.contains(where: { $0.contains("commented-out.png") }))
        #expect(!found.contains("/Projects/design/outputs/dashboard.html"))
    }

    @Test("Scans Markdown images and links while ignoring fenced and inline code spans")
    func scansMarkdownSkippingCodeBlocksAndInlineCode() {
        let md = """
        # Walkthrough

        ![Chart](./chart.png "Performance")
        See [Detail Document](../docs/detail.md#overview) and [External](https://example.com/doc).
        <img src="./inline-html.png" alt="HTML img">

        Inline code `![ignored](./inline-code.png)` and ``[also-ignored](./double-tick.md)``.

        ```markdown
        ![Fenced](./fenced-code.png)
        [Fenced Link](./fenced.md)
        <img src="./fenced-html.png">
        ```

        ~~~html
        <img src="./tilde-fenced.png">
        ~~~
        """

        let found = scanOfflineReferencedPaths(
            text: md,
            baseSourcePath: "/Projects/orbis/outputs/walkthrough.md",
            isMarkdown: true
        )

        #expect(found == [
            "/Projects/orbis/outputs/chart.png",
            "/Projects/orbis/docs/detail.md",
            "/Projects/orbis/outputs/inline-html.png",
        ])
    }

    @Test("Matches completed same-host offline downloads with normalization, host isolation, and safe suffix fallback")
    func offlineDownloadIndexMatchingAndCollection() {
        let records: [OfflineDownloadRecord] = [
            OfflineDownloadRecord(
                id: "main",
                hostKey: "host-a",
                sourcePath: "/Projects/design/outputs/dashboard.html",
                name: "dashboard.html",
                localPath: "/tmp/main.html",
                sha256: nil,
                size: 100
            ),
            OfflineDownloadRecord(
                id: "css-a",
                hostKey: "host-a",
                sourcePath: "/Projects/design/outputs/styles.css",
                name: "styles.css",
                localPath: "/tmp/styles.css",
                sha256: nil,
                size: 80
            ),
            OfflineDownloadRecord(
                id: "css-other-host",
                hostKey: "host-b",
                sourcePath: "/Projects/design/outputs/other-host.css",
                name: "other-host.css",
                localPath: "/tmp/other.css",
                sha256: nil,
                size: 50
            ),
            OfflineDownloadRecord(
                id: "win-logo",
                hostKey: "host-win",
                sourcePath: #"C:\Projects\Design\Shared\Logo.PNG"#,
                name: "Logo.PNG",
                localPath: "/tmp/logo.png",
                sha256: nil,
                size: 64
            ),
            // Two ambiguous files named dup.png in different dirs on host-a
            OfflineDownloadRecord(
                id: "dup-1",
                hostKey: "host-a",
                sourcePath: "/Projects/dir1/dup.png",
                name: "dup.png",
                localPath: "/tmp/dup1.png",
                sha256: nil,
                size: 10
            ),
            OfflineDownloadRecord(
                id: "dup-2",
                hostKey: "host-a",
                sourcePath: "/Projects/dir2/dup.png",
                name: "dup.png",
                localPath: "/tmp/dup2.png",
                sha256: nil,
                size: 10
            ),
        ]

        // Exact match + host isolation
        #expect(findMatchingOfflineDownload(resolvedPath: "/Projects/design/outputs/styles.css", hostKey: "host-a", records: records)?.id == "css-a")
        #expect(findMatchingOfflineDownload(resolvedPath: "/Projects/design/outputs/other-host.css", hostKey: "host-a", records: records) == nil)

        // Windows path normalization & case folding
        #expect(
            findMatchingOfflineDownload(
                resolvedPath: "c:/projects/design/outputs/../shared/logo.png",
                hostKey: "host-win",
                records: records
            )?.id == "win-logo"
        )

        // Safe suffix fallback: unique match succeeds, ambiguous match returns nil
        #expect(findMatchingOfflineDownload(resolvedPath: "/styles.css", hostKey: "host-a", records: records)?.id == "css-a")
        #expect(findMatchingOfflineDownload(resolvedPath: "/dup.png", hostKey: "host-a", records: records) == nil)

        // Dependency collection excludes self and other hosts
        let deps = collectOfflineDownloadedDependencies(
            mainRecord: records[0],
            mainText: """
            <link rel="stylesheet" href="./styles.css">
            <link rel="stylesheet" href="./other-host.css">
            <a href="./dashboard.html">Self</a>
            """,
            isMarkdown: false,
            allRecords: records
        )
        #expect(deps.map(\.id) == ["css-a"])
    }

    @Test("Builds self-contained standalone HTML with inlined CSS/JS/images, script escaping, fetch shim, and budget cap")
    func buildsStandaloneHTMLWithInliningShimAndBudgetCap() throws {
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01])
        let bgBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x01, 0x02, 0x03])
        let metricsBytes = Data(#"{"throughput":99.4,"latencyMs":42}"#.utf8)
        let cssBytes = Data("""
        @import "./extra.css";
        .hero { background: url("../shared/bg.png"); }
        """.utf8)
        let extraCssBytes = Data("body { color: #182033; }".utf8)
        let jsBytes = Data("""
        const sentinel = "</script><SCRIPT>alert(1)</SCRIPT>";
        fetch("./metrics.json").then(r => r.json());
        """.utf8)

        let html = """
        <!doctype html>
        <html>
        <head>
          <meta charset="utf-8">
          <link rel="stylesheet" href="./styles.css">
        </head>
        <body>
          <div style="background-image: url('../shared/bg.png')"></div>
          <img src="./chart.png" srcset="./chart.png 1x, ./chart.png 2x">
          <script src="./app.js"></script>
        </body>
        </html>
        """

        let assets: [String: (Data, String)] = [
            "/Projects/design/outputs/styles.css": (cssBytes, "text/css; charset=utf-8"),
            "/Projects/design/outputs/extra.css": (extraCssBytes, "text/css; charset=utf-8"),
            "/Projects/design/shared/bg.png": (bgBytes, "image/png"),
            "/Projects/design/outputs/chart.png": (pngBytes, "image/png"),
            "/Projects/design/outputs/app.js": (jsBytes, "application/javascript; charset=utf-8"),
            "/Projects/design/outputs/metrics.json": (metricsBytes, "application/json; charset=utf-8"),
        ]

        let bundledData = OfflineHTMLBundler.buildStandaloneHTML(
            mainSourcePath: "/Projects/design/outputs/dashboard.html",
            mainHTMLData: Data(html.utf8),
            resolveAsset: { assets[$0] }
        )
        let bundled = try #require(String(data: bundledData, encoding: .utf8))

        // Stylesheet & recursive @import + url() inlined as data URI
        #expect(!bundled.contains(#"href="./styles.css""#))
        #expect(bundled.contains("<style>"))
        #expect(bundled.contains("body { color: #182033; }"))
        #expect(bundled.contains("data:image/png;base64,\(bgBytes.base64EncodedString())"))

        // Script inlined with closing </script> escaped
        #expect(!bundled.contains(#"src="./app.js""#))
        #expect(bundled.contains(#"<\/script>"#))
        #expect(!bundled.contains(#"const sentinel = "</script>"#))

        // Image src & srcset rewritten to data URI
        let pngDataURI = "data:image/png;base64,\(pngBytes.base64EncodedString())"
        #expect(bundled.contains(#"src="\#(pngDataURI)""#))
        #expect(bundled.contains(#"srcset="\#(pngDataURI) 1x, \#(pngDataURI) 2x""#))

        // JS fetch asset injected into deterministic __ORBIS_OFFLINE_ASSETS__ shim
        #expect(bundled.contains("window.__ORBIS_OFFLINE_ASSETS__"))
        #expect(bundled.contains("/Projects/design/outputs/metrics.json"))
        #expect(bundled.contains(metricsBytes.base64EncodedString()))

        // Budget cap honored strictly (tiny cap prevents oversized asset injection)
        let hugeAsset = Data(repeating: 0xAB, count: 4096)
        let cappedData = OfflineHTMLBundler.buildStandaloneHTML(
            mainSourcePath: "/Projects/design/outputs/dashboard.html",
            mainHTMLData: Data(#"<html><body><img src="./huge.png"></body></html>"#.utf8),
            resolveAsset: { $0.hasSuffix("huge.png") ? (hugeAsset, "image/png") : nil },
            maxTotalBytes: 256
        )
        #expect(cappedData.count <= 256)
        let cappedText = try #require(String(data: cappedData, encoding: .utf8))
        #expect(cappedText.contains(#"src="./huge.png""#))
    }

    @Test("Computes clean LCA relative ZIP paths and writes valid PKZIP 2.0 archives with IEEE CRC-32")
    func computesRelativeBundlePathsAndBuildsValidZipArchive() throws {
        // Standard IEEE 802.3 CRC-32 check vector
        #expect(OfflineZipBundler.ieeeCRC32(Data("123456789".utf8)) == 0xCBF4_3926)

        // Same directory -> flat filenames
        let sameDir = OfflineZipBundler.computeRelativeBundlePaths(
            mainSourcePath: "/Projects/outputs/dashboard.html",
            dependencySourcePaths: [
                "/Projects/outputs/styles.css",
                "/Projects/outputs/chart.png",
            ]
        )
        #expect(sameDir["/Projects/outputs/dashboard.html"] == "dashboard.html")
        #expect(sameDir["/Projects/outputs/styles.css"] == "styles.css")
        #expect(sameDir["/Projects/outputs/chart.png"] == "chart.png")

        // Sibling directory (../shared/) -> factors out common ancestor /Projects/design
        let siblingDir = OfflineZipBundler.computeRelativeBundlePaths(
            mainSourcePath: "/Projects/design/outputs/dashboard.html",
            dependencySourcePaths: [
                "/Projects/design/outputs/styles.css",
                "/Projects/design/shared/logo.png",
            ]
        )
        #expect(siblingDir["/Projects/design/outputs/dashboard.html"] == "outputs/dashboard.html")
        #expect(siblingDir["/Projects/design/outputs/styles.css"] == "outputs/styles.css")
        #expect(siblingDir["/Projects/design/shared/logo.png"] == "shared/logo.png")
        for (_, rel) in siblingDir {
            #expect(!rel.hasPrefix("/"))
            #expect(!rel.contains(".."))
        }

        // Build ZIP with nested POSIX path + UTF-8 Chinese filename + binary payload and parse every header back
        let entries: [(relativePath: String, data: Data)] = [
            ("outputs/dashboard.html", Data("<h1>性能报告</h1>".utf8)),
            ("outputs/样式.css", Data("body{background:#fff;}".utf8)),
            ("shared/logo.png", Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x42, 0x99])),
        ]
        let archive = OfflineZipBundler.buildZip(entries: entries)
        let parsed = try parseStoredZip(archive)
        #expect(parsed.count == entries.count)
        for (expected, actual) in zip(entries, parsed) {
            #expect(actual.name == expected.relativePath)
            #expect(actual.data == expected.data)
            #expect(actual.utf8FlagSet)
            #expect(actual.crc32 == OfflineZipBundler.ieeeCRC32(expected.data))
        }
    }

    // Minimal strict PKZIP 2.0 STORE parser to verify local headers, central directory, EOCD, and CRCs.
    private struct ParsedZipEntry {
        let name: String
        let data: Data
        let crc32: UInt32
        let utf8FlagSet: Bool
    }

    private func parseStoredZip(_ zip: Data) throws -> [ParsedZipEntry] {
        func readUInt16(_ offset: Int) -> UInt16 {
            UInt16(zip[offset]) | (UInt16(zip[offset + 1]) << 8)
        }
        func readUInt32(_ offset: Int) -> UInt32 {
            UInt32(zip[offset])
                | (UInt32(zip[offset + 1]) << 8)
                | (UInt32(zip[offset + 2]) << 16)
                | (UInt32(zip[offset + 3]) << 24)
        }

        #expect(zip.count >= 22)
        let eocdOffset = zip.count - 22
        #expect(readUInt32(eocdOffset) == 0x0605_4B50)
        let totalEntries = Int(readUInt16(eocdOffset + 10))
        let centralDirSize = Int(readUInt32(eocdOffset + 12))
        let centralDirOffset = Int(readUInt32(eocdOffset + 16))
        #expect(centralDirOffset + centralDirSize == eocdOffset)

        var results: [ParsedZipEntry] = []
        var cdCursor = centralDirOffset
        for _ in 0..<totalEntries {
            #expect(readUInt32(cdCursor) == 0x0201_4B50)
            let flags = readUInt16(cdCursor + 8)
            let method = readUInt16(cdCursor + 10)
            let crc = readUInt32(cdCursor + 16)
            let compSize = Int(readUInt32(cdCursor + 20))
            let uncompSize = Int(readUInt32(cdCursor + 24))
            let nameLen = Int(readUInt16(cdCursor + 28))
            let extraLen = Int(readUInt16(cdCursor + 30))
            let commentLen = Int(readUInt16(cdCursor + 32))
            let localOffset = Int(readUInt32(cdCursor + 42))
            let cdNameData = zip[(cdCursor + 46)..<(cdCursor + 46 + nameLen)]
            let cdName = try #require(String(data: cdNameData, encoding: .utf8))

            #expect(method == 0)
            #expect(compSize == uncompSize)

            // Verify matching local file header
            #expect(readUInt32(localOffset) == 0x0403_4B50)
            let localFlags = readUInt16(localOffset + 6)
            let localCrc = readUInt32(localOffset + 14)
            let localSize = Int(readUInt32(localOffset + 18))
            let localNameLen = Int(readUInt16(localOffset + 26))
            let localExtraLen = Int(readUInt16(localOffset + 28))
            let localNameData = zip[(localOffset + 30)..<(localOffset + 30 + localNameLen)]
            let localName = try #require(String(data: localNameData, encoding: .utf8))
            let dataStart = localOffset + 30 + localNameLen + localExtraLen
            let payload = Data(zip[dataStart..<(dataStart + localSize)])

            #expect(localName == cdName)
            #expect(localCrc == crc)
            #expect(localSize == uncompSize)
            #expect(OfflineZipBundler.ieeeCRC32(payload) == crc)

            results.append(ParsedZipEntry(
                name: cdName,
                data: payload,
                crc32: crc,
                utf8FlagSet: (flags & 0x0800) != 0 && (localFlags & 0x0800) != 0
            ))
            cdCursor += 46 + nameLen + extraLen + commentLen
        }
        #expect(cdCursor == eocdOffset)
        return results
    }
}
