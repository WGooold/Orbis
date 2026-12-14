package com.orbising.orbis

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.util.Base64
import java.util.zip.ZipInputStream

class WorkspaceOfflineBundleTest {

    @Test
    fun virtualWebPathMapsPosixWindowsDotDotEncodedAndQueryHash() {
        assertEquals(
            "Projects/design/outputs/dashboard.html",
            workspaceVirtualWebPath("/Projects/design/outputs/dashboard.html"),
        )
        assertEquals(
            "win-drive-C/Projects/design/outputs/dashboard.html",
            workspaceVirtualWebPath("C:\\Projects\\design\\outputs\\dashboard.html"),
        )
        assertEquals(
            "Projects/design/shared/logo.png",
            workspaceVirtualWebPath("/Projects/design/outputs/../shared/logo.png"),
        )

        // Reverse POSIX mapping with ../, query, hash, and UTF-8 percent encoding
        assertEquals(
            "/Projects/design/shared/中文 图标.png",
            workspaceHostPathFromVirtualWebPath(
                "/Projects/design/outputs/../shared/%E4%B8%AD%E6%96%87%20%E5%9B%BE%E6%A0%87.png?v=2#hero",
                "/Projects/design/outputs/dashboard.html",
            ),
        )
        assertEquals(
            "/Projects/design/outputs/styles.css",
            workspaceHostPathFromVirtualWebPath(
                "/Projects/design/outputs/styles.css?cache=1",
                "/Projects/design/outputs/dashboard.html",
            ),
        )

        // Reverse Windows mapping preserves backslash vs forward-slash style of baseHostPath
        assertEquals(
            "C:\\Projects\\design\\shared\\中文 chart.png",
            workspaceHostPathFromVirtualWebPath(
                "/win-drive-C/Projects/design/outputs/../shared/%E4%B8%AD%E6%96%87%20chart.png?raw=1#top",
                "C:\\Projects\\design\\outputs\\dashboard.html",
            ),
        )
        assertEquals(
            "C:/Projects/design/shared/logo.png",
            workspaceHostPathFromVirtualWebPath(
                "/win-drive-C/Projects/design/shared/logo.png#icon",
                "C:/Projects/design/outputs/dashboard.html",
            ),
        )
    }

    @Test
    fun offlinePathNormalizationAndDownloadMatchingEnforceHostAndSafeSuffix() {
        assertEquals(
            "/Projects/design/shared/logo.png",
            normalizeOfflineSourcePath("/Projects/design/outputs/../shared/./logo.png"),
        )
        assertEquals(
            "c:/projects/design/shared/logo.png",
            normalizeOfflineSourcePath("C:\\Projects\\Design\\outputs\\..\\Shared\\Logo.PNG"),
        )

        val cssHostA = ArtifactDownload(
            taskId = "dl-css-a",
            runtimeId = "host-a",
            hostId = "host-a",
            displayName = "styles.css",
            sourcePath = "/Projects/design/outputs/styles.css",
            status = "completed",
            savedLocation = "/data/Download/styles.css",
            createdAt = 100L,
        )
        val cssHostB = cssHostA.copy(
            taskId = "dl-css-b",
            runtimeId = "host-b",
            hostId = "host-b",
            createdAt = 200L,
        )
        val incompleteCss = cssHostA.copy(
            taskId = "dl-css-pending",
            status = "downloading",
            createdAt = 300L,
        )
        val winImg = ArtifactDownload(
            taskId = "dl-win-img",
            runtimeId = "host-win",
            hostId = "host-win",
            displayName = "Logo.PNG",
            sourcePath = "C:\\Projects\\Design\\Shared\\Logo.PNG",
            status = "completed",
            savedLocation = "/data/Download/logo.png",
            createdAt = 150L,
        )
        val suffixCandidate = ArtifactDownload(
            taskId = "dl-suffix",
            runtimeId = "host-a",
            hostId = "host-a",
            displayName = "chart.png",
            sourcePath = "/Projects/design/outputs/chart.png",
            status = "completed",
            savedLocation = "/data/Download/chart.png",
            createdAt = 120L,
        )
        val unrelatedSameBasename = ArtifactDownload(
            taskId = "dl-unrelated",
            runtimeId = "host-a",
            hostId = "host-a",
            displayName = "other.png",
            sourcePath = "/Elsewhere/other.png",
            status = "completed",
            savedLocation = "/data/Download/other.png",
            createdAt = 130L,
        )

        val all = listOf(cssHostA, cssHostB, incompleteCss, winImg, suffixCandidate, unrelatedSameBasename)

        // Exact same-host match ignores incomplete & other hosts
        assertEquals(
            "dl-css-a",
            findMatchingOfflineDownload("/Projects/design/outputs/styles.css", "host-a", all)?.taskId,
        )
        assertNull(findMatchingOfflineDownload("/Projects/design/outputs/styles.css", "host-c", all))

        // Windows case-insensitive match
        assertEquals(
            "dl-win-img",
            findMatchingOfflineDownload("c:/projects/design/shared/logo.png", "host-win", all)?.taskId,
        )

        // Safe multi-segment path-boundary suffix fallback works for symlink/mount prefixes
        assertEquals(
            "dl-suffix",
            findMatchingOfflineDownload("/private/Projects/design/outputs/chart.png", "host-a", all)?.taskId,
        )
        // Unrelated directory with same basename does NOT match
        assertNull(findMatchingOfflineDownload("/Projects/design/outputs/other.png", "host-a", all))
    }

    @Test
    fun scanOfflineReferencedPathsHandlesHtmlRecursiveCssJsWithCycleGuard() {
        val html = """
            <!doctype html>
            <html>
            <head>
              <link rel="stylesheet" href="./styles.css">
              <link rel="stylesheet" href="https://cdn.example.com/reset.css">
              <link rel="icon" href="../shared/favicon.png">
              <style>
                @import "./inline-import.css";
                .banner { background-image: url('./bg.webp?v=1'); }
              </style>
              <script src="./app.js"></script>
              <script type="module">
                import { fmt } from "./utils.mjs";
                fetch("./metrics.json");
                fetch("https://api.example.com/live");
              </script>
            </head>
            <body>
              <img src="./chart.png" srcset="./chart-1x.png 1x, ./chart-2x.png 2x" style="background:url('../shared/tile.svg')">
              <video poster="./poster.jpg"><source src="./clip.mp4"></video>
              <audio src="./clip.mp3"></audio>
              <img src="data:image/png;base64,AAAA">
              <a href="mailto:test@example.com">mail</a>
              <a href="javascript:void(0)">js</a>
              <a href="#section">anchor</a>
            </body>
            </html>
        """.trimIndent()

        val files = mapOf(
            "/Projects/design/outputs/styles.css" to """
                @import "./theme.css";
                body { background: url("../shared/noise.png"); }
            """.trimIndent(),
            // Cycle: theme.css imports styles.css back!
            "/Projects/design/outputs/theme.css" to """
                @import "./styles.css";
                @font-face { src: url("./inter.woff2"); }
            """.trimIndent(),
            "/Projects/design/outputs/inline-import.css" to """
                .hero { background: url("./hero.jpg"); }
            """.trimIndent(),
            "/Projects/design/outputs/app.js" to """
                import helper from "./helper.js";
                fetch("./extra.csv");
            """.trimIndent(),
            "/Projects/design/outputs/helper.js" to """
                import "./app.js";
                fetch("./deep.xml");
            """.trimIndent(),
        )

        val refs = scanOfflineReferencedPaths(
            text = html,
            baseSourcePath = "/Projects/design/outputs/dashboard.html",
            isMarkdown = false,
            maxDepth = 3,
            readText = { path -> files[path] },
        )

        val expected = listOf(
            "/Projects/design/outputs/styles.css",
            "/Projects/design/shared/favicon.png",
            "/Projects/design/outputs/inline-import.css",
            "/Projects/design/outputs/bg.webp",
            "/Projects/design/outputs/app.js",
            "/Projects/design/outputs/utils.mjs",
            "/Projects/design/outputs/metrics.json",
            "/Projects/design/outputs/chart.png",
            "/Projects/design/outputs/chart-1x.png",
            "/Projects/design/outputs/chart-2x.png",
            "/Projects/design/shared/tile.svg",
            "/Projects/design/outputs/poster.jpg",
            "/Projects/design/outputs/clip.mp4",
            "/Projects/design/outputs/clip.mp3",
            "/Projects/design/outputs/theme.css",
            "/Projects/design/shared/noise.png",
            "/Projects/design/outputs/hero.jpg",
            "/Projects/design/outputs/helper.js",
            "/Projects/design/outputs/extra.csv",
            "/Projects/design/outputs/inter.woff2",
            "/Projects/design/outputs/deep.xml",
        )
        for (path in expected) {
            assertTrue("Expected scanned ref $path in $refs", path in refs)
        }
        assertFalse(refs.any { it.contains("cdn.example.com") || it.contains("api.example.com") })
        assertFalse(refs.any { it.contains("dashboard.html") })
    }

    @Test
    fun scanOfflineReferencedPathsHandlesMarkdownAndSkipsCodeBlocks() {
        val md = """
            # 交付说明

            ![性能图](./chart.png)

            查看 [详细设计](./detail.md#L10-L20) 与 [外部链接](https://example.com/doc) 及 [锚点](#top)。

            内联代码 `![假图片](./inline-ignored.png)` 和 `[假链接](./inline-ignored.md)` 不应扫描。

            ```markdown
            ![代码块图片](./fenced-ignored.png)
            [代码块链接](./fenced-ignored.md)
            <img src="./fenced-html-ignored.png">
            ```

            <img src="../shared/diagram.svg" alt="Arch">
        """.trimIndent()

        val refs = scanOfflineReferencedPaths(
            text = md,
            baseSourcePath = "/Projects/design/outputs/walkthrough.md",
            isMarkdown = true,
        )

        assertEquals(
            listOf(
                "/Projects/design/outputs/chart.png",
                "/Projects/design/outputs/detail.md",
                "/Projects/design/shared/diagram.svg",
            ),
            refs,
        )
    }

    @Test
    fun collectOfflineDownloadedDependenciesDeduplicatesAndExcludesMainTask() {
        val main = ArtifactDownload(
            taskId = "t-main",
            runtimeId = "host-1",
            hostId = "host-1",
            displayName = "dashboard.html",
            sourcePath = "/Projects/design/outputs/dashboard.html",
            status = "completed",
            savedLocation = "/data/Download/dashboard.html",
        )
        val css = main.copy(
            taskId = "t-css",
            displayName = "styles.css",
            sourcePath = "/Projects/design/outputs/styles.css",
            savedLocation = "/data/Download/styles.css",
        )
        val img = main.copy(
            taskId = "t-img",
            displayName = "bg.png",
            sourcePath = "/Projects/design/shared/bg.png",
            savedLocation = "/data/Download/bg.png",
        )
        val otherHostImg = img.copy(taskId = "t-other-host", hostId = "host-2")

        val html = """<link rel="stylesheet" href="./styles.css"><img src="../shared/bg.png"><img src="../shared/bg.png">"""
        val cssText = """body { background: url("../shared/bg.png"); }"""

        val deps = collectOfflineDownloadedDependencies(
            mainTask = main,
            mainText = html,
            isMarkdown = false,
            downloads = listOf(main, css, img, otherHostImg),
            readText = { dl -> if (dl.taskId == "t-css") cssText else null },
        )

        assertEquals(listOf("t-css", "t-img"), deps.map { it.taskId })
    }

    @Test
    fun standaloneHtmlBundlerInlinesCssJsImagesFetchShimAndRespectsBudget() {
        val pngBytes = byteArrayOf(137.toByte(), 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4)
        val iconBytes = byteArrayOf(137.toByte(), 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6)
        val bgBytes = byteArrayOf(137.toByte(), 80, 78, 71, 13, 10, 26, 10, 5, 5, 5, 5)
        val metricsJson = """{"sla":99.4,"p95Ms":42}""".toByteArray(Charsets.UTF_8)

        val stylesCss = """
            @import "./theme.css";
            .hero { background: url("./bg.png"); }
        """.trimIndent().toByteArray(Charsets.UTF_8)
        val themeCss = """
            body { color: #0f172a; }
        """.trimIndent().toByteArray(Charsets.UTF_8)
        val appJs = """
            const closing = "</script>";
            fetch("./metrics.json").then(r => r.json()).then(d => { window.data = d; });
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val html = """
            <!doctype html>
            <html>
            <head>
              <meta charset="utf-8">
              <link rel="icon" href="./favicon.png">
              <link rel="stylesheet" href="./styles.css">
              <script src="./app.js"></script>
            </head>
            <body>
              <div style="background-image: url('./bg.png')"></div>
              <img src="./chart.png" srcset="./chart.png 1x, ./bg.png 2x" alt="chart">
            </body>
            </html>
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val assets = mapOf(
            "/Projects/design/outputs/styles.css" to (stylesCss to "text/css; charset=utf-8"),
            "/Projects/design/outputs/theme.css" to (themeCss to "text/css; charset=utf-8"),
            "/Projects/design/outputs/app.js" to (appJs to "application/javascript; charset=utf-8"),
            "/Projects/design/outputs/chart.png" to (pngBytes to "image/png"),
            "/Projects/design/outputs/favicon.png" to (iconBytes to "image/png"),
            "/Projects/design/outputs/bg.png" to (bgBytes to "image/png"),
            "/Projects/design/outputs/metrics.json" to (metricsJson to "application/json; charset=utf-8"),
        )

        val bundledBytes = OfflineHtmlBundler.buildStandaloneHtml(
            mainSourcePath = "/Projects/design/outputs/dashboard.html",
            mainHtmlBytes = html,
            resolveAsset = { path -> assets[path] },
        )
        val bundled = bundledBytes.toString(Charsets.UTF_8)

        // Stylesheet & @import inlined with data: URI background image
        assertFalse(bundled.contains("""href="./styles.css""""))
        assertTrue(bundled.contains("<style>"))
        assertTrue(bundled.contains("body { color: #0f172a; }"))
        val bgDataUri = "data:image/png;base64,${Base64.getEncoder().encodeToString(bgBytes)}"
        assertTrue(bundled.contains("url($bgDataUri)"))

        // External <script> inlined with </script> escaped as <\/script>
        assertFalse(bundled.contains("""src="./app.js""""))
        assertTrue(bundled.contains("""const closing = "<\/script>";"""))

        // <img>, srcset, favicon, and inline style rewritten to data: URIs
        val chartDataUri = "data:image/png;base64,${Base64.getEncoder().encodeToString(pngBytes)}"
        val iconDataUri = "data:image/png;base64,${Base64.getEncoder().encodeToString(iconBytes)}"
        assertTrue(bundled.contains("""src="$chartDataUri""""))
        assertTrue(bundled.contains("""srcset="$chartDataUri 1x, $bgDataUri 2x""""))
        assertTrue(bundled.contains("""href="$iconDataUri""""))

        // JS fetch("./metrics.json") injected into __ORBIS_OFFLINE_ASSETS__
        assertTrue(bundled.contains("window.__ORBIS_OFFLINE_ASSETS__"))
        val metricsB64 = Base64.getEncoder().encodeToString(metricsJson)
        assertTrue(bundled.contains("\"metrics.json\""))
        assertTrue(bundled.contains(metricsB64))

        // Budget cap is strictly honored: huge asset exceeding maxTotalBytes is not inlined
        val hugePng = ByteArray(4096) { 7 }
        val budgetHtml = """<html><body><img src="./huge.png"></body></html>""".toByteArray(Charsets.UTF_8)
        val cappedBytes = OfflineHtmlBundler.buildStandaloneHtml(
            mainSourcePath = "/Projects/design/outputs/small.html",
            mainHtmlBytes = budgetHtml,
            resolveAsset = { path -> if (path.endsWith("huge.png")) hugePng to "image/png" else null },
            maxTotalBytes = 512,
        )
        val capped = cappedBytes.toString(Charsets.UTF_8)
        assertTrue(cappedBytes.size <= 512)
        assertTrue(capped.contains("""src="./huge.png""""))
        assertFalse(capped.contains("data:image/png;base64,"))
    }

    @Test
    fun zipBundlerComputesCommonAncestorRelativePathsAndRoundTripsEntries() {
        // Same directory -> flat relative names
        val sameDirMap = OfflineZipBundler.computeRelativeBundlePaths(
            mainSourcePath = "/Projects/design/outputs/dashboard.html",
            dependencySourcePaths = listOf(
                "/Projects/design/outputs/styles.css",
                "/Projects/design/outputs/chart.png",
            ),
        )
        assertEquals("dashboard.html", sameDirMap["/Projects/design/outputs/dashboard.html"])
        assertEquals("styles.css", sameDirMap["/Projects/design/outputs/styles.css"])
        assertEquals("chart.png", sameDirMap["/Projects/design/outputs/chart.png"])

        // Sibling directory (../shared/) -> longest common ancestor preserved, zero '..' or leading '/'
        val siblingMap = OfflineZipBundler.computeRelativeBundlePaths(
            mainSourcePath = "/Projects/design/outputs/dashboard.html",
            dependencySourcePaths = listOf(
                "/Projects/design/outputs/styles.css",
                "/Projects/design/shared/logo.png",
            ),
        )
        assertEquals("outputs/dashboard.html", siblingMap["/Projects/design/outputs/dashboard.html"])
        assertEquals("outputs/styles.css", siblingMap["/Projects/design/outputs/styles.css"])
        assertEquals("shared/logo.png", siblingMap["/Projects/design/shared/logo.png"])
        for (zipPath in siblingMap.values) {
            assertFalse(zipPath.startsWith("/"))
            assertFalse(zipPath.split('/').any { it == ".." })
        }

        // Windows paths -> clean POSIX relative ZIP paths
        val winMap = OfflineZipBundler.computeRelativeBundlePaths(
            mainSourcePath = "C:\\Projects\\design\\outputs\\dashboard.html",
            dependencySourcePaths = listOf("C:\\Projects\\design\\shared\\中文.png"),
        )
        assertEquals("outputs/dashboard.html", winMap["C:\\Projects\\design\\outputs\\dashboard.html"])
        assertEquals("shared/中文.png", winMap["C:\\Projects\\design\\shared\\中文.png"])

        // Build ZIP & verify via ZipInputStream round-trip
        val htmlBytes = "<!doctype html><h1>报告</h1>".toByteArray(Charsets.UTF_8)
        val cssBytes = "body { background: #fff; }".toByteArray(Charsets.UTF_8)
        val pngBytes = byteArrayOf(137.toByte(), 80, 78, 71, 13, 10, 26, 10, 42, 43)
        val zipBytes = OfflineZipBundler.buildZip(
            listOf(
                "outputs/dashboard.html" to htmlBytes,
                "outputs/styles.css" to cssBytes,
                "shared/图表.png" to pngBytes,
            ),
        )
        assertTrue(zipBytes.size > 4)

        val decoded = LinkedHashMap<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(zipBytes), Charsets.UTF_8).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                decoded[entry.name] = zis.readBytes()
                zis.closeEntry()
            }
        }
        assertEquals(listOf("outputs/dashboard.html", "outputs/styles.css", "shared/图表.png"), decoded.keys.toList())
        assertArrayEquals(htmlBytes, decoded["outputs/dashboard.html"])
        assertArrayEquals(cssBytes, decoded["outputs/styles.css"])
        assertArrayEquals(pngBytes, decoded["shared/图表.png"])
        assertNotNull(decoded["shared/图表.png"])
    }
}
