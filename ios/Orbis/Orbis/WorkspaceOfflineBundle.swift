import Foundation

// MARK: - Virtual Web Path Mapping

/// Maps a host file path (POSIX, Windows drive, or UNC) into a clean relative virtual path
/// under `orbis-web-preview://<origin>/` so WebKit resolves `../` natively without clamping
/// at the scheme origin root.
func workspaceVirtualWebPath(for hostPath: String) -> String {
    let cleaned = stripQueryAndFragment(hostPath).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else { return "index.html" }

    if let (drive, rest) = splitWindowsDrivePath(cleaned) {
        let normalized = normalizePathSegments(rest)
        if normalized.isEmpty {
            return "win-drive-\(drive)"
        }
        return "win-drive-\(drive)/" + normalized.joined(separator: "/")
    }

    if let (host, share, rest) = splitWindowsUNCPath(cleaned) {
        let normalized = normalizePathSegments(rest)
        let prefix = ["win-unc", host, share]
        return (prefix + normalized).joined(separator: "/")
    }

    let normalized = normalizePathSegments(cleaned)
    return normalized.isEmpty ? "index.html" : normalized.joined(separator: "/")
}

/// Maps a WebKit virtual request path (such as `/Projects/design/shared/logo.png` or
/// `/win-drive-C/Projects/design/shared/logo.png`) back to its host path, preserving the
/// separator style of `baseHostPath`.
func workspaceHostPath(fromVirtualWebPath virtualPath: String, baseHostPath: String) -> String {
    let stripped = stripQueryAndFragment(virtualPath).trimmingCharacters(in: .whitespacesAndNewlines)
    let decoded = stripped.removingPercentEncoding ?? stripped
    let segments = normalizePathSegments(decoded)
    let baseTrimmed = baseHostPath.trimmingCharacters(in: .whitespacesAndNewlines)

    if let first = segments.first, let driveLetter = parseVirtualWindowsDriveSegment(first) {
        let sep = preferredWindowsSeparator(for: baseTrimmed)
        let rest = Array(segments.dropFirst())
        if rest.isEmpty {
            return "\(driveLetter):\(sep)"
        }
        return "\(driveLetter):\(sep)" + rest.joined(separator: sep)
    }

    if let first = segments.first, first.lowercased() == "win-unc", segments.count >= 3 {
        let sep = preferredWindowsSeparator(for: baseTrimmed)
        let host = segments[1]
        let share = segments[2]
        let rest = Array(segments.dropFirst(3))
        if rest.isEmpty {
            return "\(sep)\(sep)\(host)\(sep)\(share)"
        }
        return "\(sep)\(sep)\(host)\(sep)\(share)\(sep)" + rest.joined(separator: sep)
    }

    // Root-relative URL inside a Windows page (e.g. `/assets/app.css` -> `C:\assets\app.css`)
    if let (drive, _) = splitWindowsDrivePath(baseTrimmed) {
        let sep = preferredWindowsSeparator(for: baseTrimmed)
        if segments.isEmpty {
            return "\(drive):\(sep)"
        }
        return "\(drive):\(sep)" + segments.joined(separator: sep)
    }

    if segments.isEmpty {
        return "/"
    }
    return "/" + segments.joined(separator: "/")
}

// MARK: - Offline Local Download Index & Scanner

struct OfflineDownloadRecord: Equatable, Sendable {
    let id: String
    let hostKey: String
    let sourcePath: String
    let name: String
    let localPath: String
    let sha256: String?
    let size: Int64
}

/// Normalizes a POSIX, Windows drive, UNC, or relative source path for deterministic matching.
/// Windows paths are case-folded; POSIX paths preserve case.
func normalizeOfflineSourcePath(_ path: String) -> String {
    let stripped = stripQueryAndFragment(path).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !stripped.isEmpty else { return "" }
    let decoded = stripped.removingPercentEncoding ?? stripped

    if let (drive, rest) = splitWindowsDrivePath(decoded) {
        let segments = normalizePathSegments(rest)
        let joined = segments.isEmpty ? "\(drive.lowercased()):/" : "\(drive.lowercased()):/" + segments.joined(separator: "/")
        return joined.lowercased()
    }

    if let (host, share, rest) = splitWindowsUNCPath(decoded) {
        let segments = normalizePathSegments(rest)
        let base = "//\(host)/\(share)"
        let joined = segments.isEmpty ? base : base + "/" + segments.joined(separator: "/")
        return joined.lowercased()
    }

    if decoded.hasPrefix("/") {
        let segments = normalizePathSegments(decoded)
        return "/" + segments.joined(separator: "/")
    }

    let segments = normalizePathSegments(decoded)
    return segments.joined(separator: "/")
}

/// Finds a completed local download matching `resolvedPath` under the same `hostKey`.
/// Checks exact normalized path first, then falls back to an unambiguous suffix match when a
/// relative path lost a directory prefix (for example, bare filename or origin-clamped URL).
func findMatchingOfflineDownload(
    resolvedPath: String,
    hostKey: String,
    records: [OfflineDownloadRecord]
) -> OfflineDownloadRecord? {
    let target = normalizeOfflineSourcePath(resolvedPath)
    guard !target.isEmpty else { return nil }

    let sameHost = records.filter { $0.hostKey == hostKey && !$0.localPath.isEmpty }
    guard !sameHost.isEmpty else { return nil }

    // Pass 1: exact normalized path match
    if let exact = sameHost.first(where: { normalizeOfflineSourcePath($0.sourcePath) == target }) {
        return exact
    }

    // Pass 2: safe unambiguous suffix match (deduplicated by normalized sourcePath so multiple
    // downloads of the exact same remote file still count as one unambiguous source).
    let suffix = target.hasPrefix("/") ? target : "/" + target
    let suffixLower = suffix.lowercased()
    let bareTarget = target.hasPrefix("/") ? String(target.dropFirst()) : target
    let bareTargetLower = bareTarget.lowercased()
    let isBareFileName = !bareTarget.contains("/")

    var matchedByNormPath: [String: OfflineDownloadRecord] = [:]
    var orderedUniquePaths: [String] = []

    for record in sameHost {
        let normSource = normalizeOfflineSourcePath(record.sourcePath)
        guard !normSource.isEmpty else { continue }
        let windowsStyle = isNormalizedWindowsPath(normSource)
        let isMatch: Bool
        if windowsStyle {
            isMatch = normSource.hasSuffix(suffixLower)
                || (isBareFileName && (normSource == bareTargetLower || record.name.lowercased() == bareTargetLower))
        } else {
            isMatch = normSource.hasSuffix(suffix)
                || (isBareFileName && (normSource == bareTarget || record.name == bareTarget))
        }
        if isMatch, matchedByNormPath[normSource] == nil {
            matchedByNormPath[normSource] = record
            orderedUniquePaths.append(normSource)
        }
    }

    if orderedUniquePaths.count == 1, let onlyPath = orderedUniquePaths.first {
        return matchedByNormPath[onlyPath]
    }
    return nil
}

/// Scans an HTML or Markdown document for local relative/host file references, optionally recursing
/// into referenced CSS and JS files up to `maxDepth` (cycle-protected, capped at 128 paths).
func scanOfflineReferencedPaths(
    text: String,
    baseSourcePath: String,
    isMarkdown: Bool,
    maxDepth: Int = 3,
    readText: ((String) -> String?)? = nil
) -> [String] {
    let limit = 128
    let effectiveMaxDepth = max(0, maxDepth)
    let mainNorm = normalizeOfflineSourcePath(baseSourcePath)

    var results: [String] = []
    var seenResultNorms: Set<String> = []
    if !mainNorm.isEmpty {
        seenResultNorms.insert(mainNorm)
    }

    var visitedFiles: Set<String> = []
    if !mainNorm.isEmpty {
        visitedFiles.insert(mainNorm)
    }

    var queue: [(path: String, depth: Int)] = []

    func record(rawRefs: [String], against sourcePath: String, currentDepth: Int) {
        for raw in rawRefs {
            if results.count >= limit { return }
            guard let resolved = resolveOfflineReference(raw, againstSourcePath: sourcePath) else { continue }
            let norm = normalizeOfflineSourcePath(resolved)
            guard !norm.isEmpty else { continue }
            if seenResultNorms.insert(norm).inserted {
                results.append(resolved)
                if !isMarkdown,
                   currentDepth < effectiveMaxDepth,
                   isRecursivelyScannableAsset(resolved),
                   !visitedFiles.contains(norm) {
                    queue.append((path: resolved, depth: currentDepth + 1))
                }
            }
        }
    }

    if isMarkdown {
        let refs = extractMarkdownLocalReferences(from: text)
        record(rawRefs: refs, against: baseSourcePath, currentDepth: 0)
        return results
    }

    let initialRefs = extractHTMLLocalReferences(from: text)
    record(rawRefs: initialRefs, against: baseSourcePath, currentDepth: 0)

    var cursor = 0
    while cursor < queue.count, results.count < limit {
        let next = queue[cursor]
        cursor += 1
        let norm = normalizeOfflineSourcePath(next.path)
        guard visitedFiles.insert(norm).inserted else { continue }
        guard let readText, let nestedText = readText(next.path), !nestedText.isEmpty else { continue }
        let ext = fileExtensionLowercased(of: next.path)
        let nestedRefs: [String]
        if ext == "css" {
            nestedRefs = extractCSSLocalReferences(from: nestedText)
        } else {
            nestedRefs = extractJSLocalReferences(from: nestedText)
        }
        record(rawRefs: nestedRefs, against: next.path, currentDepth: next.depth)
    }

    return results
}

/// Collects the deduplicated list of same-host completed downloads actually referenced by
/// `mainRecord` (excluding `mainRecord` itself).
func collectOfflineDownloadedDependencies(
    mainRecord: OfflineDownloadRecord,
    mainText: String,
    isMarkdown: Bool,
    allRecords: [OfflineDownloadRecord],
    readText: ((OfflineDownloadRecord) -> String?)? = nil
) -> [OfflineDownloadRecord] {
    let sameHost = allRecords.filter { $0.hostKey == mainRecord.hostKey && !$0.localPath.isEmpty }
    guard !sameHost.isEmpty else { return [] }

    let mainNorm = normalizeOfflineSourcePath(mainRecord.sourcePath)
    let nestedReader: ((String) -> String?)? = readText.map { reader in
        { resolvedPath in
            guard let matched = findMatchingOfflineDownload(
                resolvedPath: resolvedPath,
                hostKey: mainRecord.hostKey,
                records: sameHost
            ) else { return nil }
            return reader(matched)
        }
    }

    let referencedPaths = scanOfflineReferencedPaths(
        text: mainText,
        baseSourcePath: mainRecord.sourcePath,
        isMarkdown: isMarkdown,
        maxDepth: 3,
        readText: nestedReader
    )

    var collected: [OfflineDownloadRecord] = []
    var seenIds: Set<String> = [mainRecord.id]
    var seenNormPaths: Set<String> = []
    if !mainNorm.isEmpty {
        seenNormPaths.insert(mainNorm)
    }

    for refPath in referencedPaths {
        guard let matched = findMatchingOfflineDownload(
            resolvedPath: refPath,
            hostKey: mainRecord.hostKey,
            records: sameHost
        ) else { continue }
        let matchedNorm = normalizeOfflineSourcePath(matched.sourcePath)
        guard !seenIds.contains(matched.id), (matchedNorm.isEmpty || !seenNormPaths.contains(matchedNorm)) else {
            continue
        }
        seenIds.insert(matched.id)
        if !matchedNorm.isEmpty {
            seenNormPaths.insert(matchedNorm)
        }
        collected.append(matched)
    }

    return collected
}

// MARK: - Standalone Single-File HTML Bundler

enum OfflineHTMLBundler {
    /// Builds a self-contained single-file HTML document by inlining local stylesheets (recursively
    /// rewriting CSS `@import` and `url(...)` assets to `data:` URIs), scripts (escaping `</script`),
    /// media/image/icon/srcset/inline-style attributes, and injecting a tiny `fetch`/`XMLHttpRequest`
    /// shim for remaining scanned local data assets within `maxTotalBytes`.
    static func buildStandaloneHTML(
        mainSourcePath: String,
        mainHTMLData: Data,
        resolveAsset: (_ resolvedSourcePath: String) -> (data: Data, mimeType: String)?,
        maxTotalBytes: Int = 32 * 1024 * 1024
    ) -> Data {
        guard mainHTMLData.count <= maxTotalBytes else { return mainHTMLData }
        guard var html = String(data: mainHTMLData, encoding: .utf8)
            ?? String(data: mainHTMLData, encoding: .isoLatin1) else {
            return mainHTMLData
        }

        var assetMemo: [String: (data: Data, mimeType: String)?] = [:]
        func cachedAsset(_ resolvedPath: String) -> (data: Data, mimeType: String)? {
            let key = normalizeOfflineSourcePath(resolvedPath)
            if let hit = assetMemo[key] { return hit }
            let loaded = resolveAsset(resolvedPath)
            assetMemo[key] = loaded
            return loaded
        }

        var currentBytes = html.utf8.count
        var inlinedNormPaths: Set<String> = []
        var fetchedCandidatePaths: [String] = []
        var fetchedCandidateSeen: Set<String> = []

        func noteFetchedCandidates(from jsText: String, baseSourcePath: String) {
            for raw in extractJSLocalReferences(from: jsText) {
                guard let resolved = resolveOfflineReference(raw, againstSourcePath: baseSourcePath) else { continue }
                let norm = normalizeOfflineSourcePath(resolved)
                if !norm.isEmpty, fetchedCandidateSeen.insert(norm).inserted {
                    fetchedCandidatePaths.append(resolved)
                }
            }
        }

        // Capture any fetch/XHR refs in inline <script> blocks of the original HTML before mutation
        for inlineScript in extractInlineScriptBodies(from: html) {
            noteFetchedCandidates(from: inlineScript, baseSourcePath: mainSourcePath)
        }

        // 1. Inline <link rel="stylesheet" href="...">
        html = replaceRegexMatches(in: html, pattern: #"(?i)<link\b[^>]*>"#) { fullMatch in
            guard let rel = extractHTMLAttribute(named: "rel", from: fullMatch),
                  rel.lowercased().split(whereSeparator: { $0.isWhitespace }).contains("stylesheet"),
                  let href = extractHTMLAttribute(named: "href", from: fullMatch),
                  let resolved = resolveOfflineReference(href, againstSourcePath: mainSourcePath),
                  let asset = cachedAsset(resolved),
                  let cssSource = String(data: asset.data, encoding: .utf8) ?? String(data: asset.data, encoding: .isoLatin1) else {
                return nil
            }

            let norm = normalizeOfflineSourcePath(resolved)
            var visited: Set<String> = [norm]
            let tentativeBudget = max(0, maxTotalBytes - currentBytes + fullMatch.utf8.count - 16)
            var usedByCSS = 0
            let inlinedCSS = inlineCSSContent(
                cssSource,
                baseSourcePath: resolved,
                depth: 1,
                maxDepth: 3,
                visited: &visited,
                maxAddedBytes: tentativeBudget,
                usedBytes: &usedByCSS,
                resolveAsset: cachedAsset,
                inlinedNormPaths: &inlinedNormPaths
            )
            let safeCSS = escapeClosingTag(inlinedCSS, tagName: "style")
            let replacement = "<style>\n\(safeCSS)\n</style>"
            let delta = replacement.utf8.count - fullMatch.utf8.count
            guard currentBytes + delta <= maxTotalBytes else { return nil }
            currentBytes += delta
            inlinedNormPaths.insert(norm)
            return replacement
        }

        // 2. Rewrite @import and url(...) inside existing <style>...</style> blocks
        html = replaceRegexMatches(in: html, pattern: #"(?is)(<style\b[^>]*>)(.*?)(</style\s*>)"#) { fullMatch, groups in
            guard groups.count == 3 else { return nil }
            let openTag = groups[0]
            let cssBody = groups[1]
            let closeTag = groups[2]
            guard !cssBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }

            var visited: Set<String> = []
            let mainNorm = normalizeOfflineSourcePath(mainSourcePath)
            if !mainNorm.isEmpty { visited.insert(mainNorm) }
            let budget = max(0, maxTotalBytes - currentBytes)
            var used = 0
            let rewritten = inlineCSSContent(
                cssBody,
                baseSourcePath: mainSourcePath,
                depth: 0,
                maxDepth: 3,
                visited: &visited,
                maxAddedBytes: budget,
                usedBytes: &used,
                resolveAsset: cachedAsset,
                inlinedNormPaths: &inlinedNormPaths
            )
            guard rewritten != cssBody else { return nil }
            let safeCSS = escapeClosingTag(rewritten, tagName: "style")
            let replacement = openTag + safeCSS + closeTag
            let delta = replacement.utf8.count - fullMatch.utf8.count
            guard currentBytes + delta <= maxTotalBytes else { return nil }
            currentBytes += delta
            return replacement
        }

        // 3. Inline <script ... src="...">...</script>
        html = replaceRegexMatches(in: html, pattern: #"(?is)<script\b([^>]*)>\s*</script\s*>"#) { fullMatch, groups in
            guard groups.count == 1 else { return nil }
            let attrs = groups[0]
            guard let src = extractHTMLAttribute(named: "src", from: "<script\(attrs)>"),
                  let resolved = resolveOfflineReference(src, againstSourcePath: mainSourcePath),
                  let asset = cachedAsset(resolved),
                  let jsSource = String(data: asset.data, encoding: .utf8) ?? String(data: asset.data, encoding: .isoLatin1) else {
                return nil
            }

            noteFetchedCandidates(from: jsSource, baseSourcePath: resolved)
            let strippedAttrs = removeHTMLAttributes(["src", "integrity", "crossorigin"], from: attrs)
            let safeJS = escapeClosingTag(jsSource, tagName: "script")
            let replacement = "<script\(strippedAttrs)>\n\(safeJS)\n</script>"
            let delta = replacement.utf8.count - fullMatch.utf8.count
            guard currentBytes + delta <= maxTotalBytes else { return nil }
            currentBytes += delta
            inlinedNormPaths.insert(normalizeOfflineSourcePath(resolved))
            return replacement
        }

        // 4. Rewrite src / poster / href (icons) / srcset / inline style="...url(...)..." ONLY outside <script>/<style>
        html = transformHTMLMarkupOutsideRawBlocks(html) { markup in
            var result = markup

            // 4a. Rewrite src, poster, and <link> icon href attributes
            result = replaceRegexMatches(in: result, pattern: #"(?i)<(img|source|video|audio|input|link)\b[^>]*>"#) { tagMatch, groups in
                guard let tagName = groups.first?.lowercased() else { return nil }
                var updatedTag = tagMatch

                if tagName == "link" {
                    let rel = (extractHTMLAttribute(named: "rel", from: updatedTag) ?? "").lowercased()
                    let relTokens = Set(rel.split(whereSeparator: { $0.isWhitespace }).map(String.init))
                    let isIcon = relTokens.contains("icon") || relTokens.contains("apple-touch-icon") || relTokens.contains("shortcut")
                    if isIcon {
                        updatedTag = rewriteSingleHTMLAttribute(
                            in: updatedTag,
                            attributeName: "href",
                            baseSourcePath: mainSourcePath,
                            currentBytes: &currentBytes,
                            maxTotalBytes: maxTotalBytes,
                            resolveAsset: cachedAsset,
                            inlinedNormPaths: &inlinedNormPaths
                        )
                    }
                } else {
                    updatedTag = rewriteSingleHTMLAttribute(
                        in: updatedTag,
                        attributeName: "src",
                        baseSourcePath: mainSourcePath,
                        currentBytes: &currentBytes,
                        maxTotalBytes: maxTotalBytes,
                        resolveAsset: cachedAsset,
                        inlinedNormPaths: &inlinedNormPaths
                    )
                    if tagName == "video" {
                        updatedTag = rewriteSingleHTMLAttribute(
                            in: updatedTag,
                            attributeName: "poster",
                            baseSourcePath: mainSourcePath,
                            currentBytes: &currentBytes,
                            maxTotalBytes: maxTotalBytes,
                            resolveAsset: cachedAsset,
                            inlinedNormPaths: &inlinedNormPaths
                        )
                    }
                    if tagName == "img" || tagName == "source" {
                        updatedTag = rewriteSrcsetAttribute(
                            in: updatedTag,
                            baseSourcePath: mainSourcePath,
                            currentBytes: &currentBytes,
                            maxTotalBytes: maxTotalBytes,
                            resolveAsset: cachedAsset,
                            inlinedNormPaths: &inlinedNormPaths
                        )
                    }
                }

                return updatedTag == tagMatch ? nil : updatedTag
            }

            // 4b. Rewrite inline style="...url(...)..."
            result = replaceRegexMatches(in: result, pattern: #"(?is)\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')"#) { attrMatch, groups in
                let isDoubleQuoted = attrMatch.contains("\"") && (groups.first.map { !$0.isEmpty } ?? false || !attrMatch.contains("'"))
                let quoteChar = isDoubleQuoted ? "\"" : "'"
                let innerQuote = isDoubleQuoted ? "'" : "\""
                let styleValue = !groups[0].isEmpty ? groups[0] : (groups.count > 1 ? groups[1] : "")
                guard styleValue.range(of: "url(", options: .caseInsensitive) != nil else { return nil }

                var added = 0
                let budget = max(0, maxTotalBytes - currentBytes)
                let rewrittenStyle = rewriteCSSURLs(
                    in: styleValue,
                    baseSourcePath: mainSourcePath,
                    preferredQuote: innerQuote,
                    maxAddedBytes: budget,
                    usedBytes: &added,
                    resolveAsset: cachedAsset,
                    inlinedNormPaths: &inlinedNormPaths
                )
                guard rewrittenStyle != styleValue else { return nil }
                let replacement = "style=\(quoteChar)\(rewrittenStyle)\(quoteChar)"
                let delta = replacement.utf8.count - attrMatch.utf8.count
                guard currentBytes + delta <= maxTotalBytes else { return nil }
                currentBytes += delta
                return replacement
            }

            return result
        }

        // 5. Inject deterministic fetch/XHR shim for remaining scanned local data/asset references
        let originalHTMLText = String(data: mainHTMLData, encoding: .utf8) ?? ""
        let scannedAll = withoutActuallyEscaping(resolveAsset) { escapingResolve in
            scanOfflineReferencedPaths(
                text: originalHTMLText,
                baseSourcePath: mainSourcePath,
                isMarkdown: false,
                maxDepth: 3,
                readText: { path in
                    let key = normalizeOfflineSourcePath(path)
                    let asset: (data: Data, mimeType: String)?
                    if let hit = assetMemo[key] {
                        asset = hit
                    } else {
                        asset = escapingResolve(path)
                    }
                    guard let asset else { return nil }
                    return String(data: asset.data, encoding: .utf8)
                }
            )
        }

        var shimCandidates: [String] = []
        var shimSeen: Set<String> = []
        for path in fetchedCandidatePaths {
            let norm = normalizeOfflineSourcePath(path)
            if !norm.isEmpty, shimSeen.insert(norm).inserted {
                shimCandidates.append(path)
            }
        }
        for path in scannedAll {
            let norm = normalizeOfflineSourcePath(path)
            if !norm.isEmpty, !inlinedNormPaths.contains(norm), shimSeen.insert(norm).inserted {
                shimCandidates.append(path)
            }
        }

        if !shimCandidates.isEmpty {
            let shimOverheadEstimate = 1600
            if currentBytes + shimOverheadEstimate < maxTotalBytes {
                var assetMap: [String: [String: String]] = [:]
                var estimatedMapBytes = 2
                let availableForMap = max(0, maxTotalBytes - currentBytes - shimOverheadEstimate)

                for resolvedPath in shimCandidates {
                    guard let asset = cachedAsset(resolvedPath) else { continue }
                    let key = "/" + workspaceVirtualWebPath(for: resolvedPath)
                    let mime = asset.mimeType.isEmpty ? inferredSharedWorkspaceMimeType(for: resolvedPath) : asset.mimeType
                    let b64 = asset.data.base64EncodedString()
                    let entryEstimate = key.utf8.count + mime.utf8.count + b64.utf8.count + 32
                    guard estimatedMapBytes + entryEstimate <= availableForMap else { continue }
                    assetMap[key] = ["m": mime, "b": b64]
                    estimatedMapBytes += entryEstimate
                }

                if !assetMap.isEmpty,
                   let shimScript = buildOfflineAssetShimScript(mainSourcePath: mainSourcePath, assets: assetMap),
                   currentBytes + shimScript.utf8.count <= maxTotalBytes {
                    html = injectScriptIntoHTML(html, scriptTag: shimScript)
                    currentBytes += shimScript.utf8.count
                }
            }
        }

        return Data(html.utf8)
    }

    private static func buildOfflineAssetShimScript(
        mainSourcePath: String,
        assets: [String: [String: String]]
    ) -> String? {
        guard let mapData = try? JSONSerialization.data(withJSONObject: assets, options: [.sortedKeys, .withoutEscapingSlashes]),
              let mapJSON = String(data: mapData, encoding: .utf8) else {
            return nil
        }
        let mainVirtual = workspaceVirtualWebPath(for: mainSourcePath)
        guard let baseData = try? JSONSerialization.data(withJSONObject: "https://orbis.invalid/\(mainVirtual)", options: [.fragmentsAllowed, .withoutEscapingSlashes]),
              let baseJSON = String(data: baseData, encoding: .utf8) else {
            return nil
        }
        let safeMapJSON = sanitizeJSONForInlineScript(mapJSON)
        let safeBaseJSON = sanitizeJSONForInlineScript(baseJSON)
        let isWindows = splitWindowsDrivePath(mainSourcePath) != nil || splitWindowsUNCPath(mainSourcePath) != nil

        return """
        <script>
        (function(){
        var A=window.__ORBIS_OFFLINE_ASSETS__=\(safeMapJSON);
        var B=\(safeBaseJSON);
        var CI=\(isWindows ? "true" : "false");
        var L=null;
        function lookup(u){try{if(typeof u!=="string")return null;if(/^(https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(u))return null;var p=new URL(u,B).pathname;try{p=decodeURIComponent(p);}catch(_){}if(A[p])return A[p];if(CI){if(!L){L={};for(var k in A){if(Object.prototype.hasOwnProperty.call(A,k))L[k.toLowerCase()]=A[k];}}return L[p.toLowerCase()]||null;}return null;}catch(_){return null;}}
        function dec(b){var s=atob(b),a=new Uint8Array(s.length);for(var i=0;i<s.length;i++)a[i]=s.charCodeAt(i);return a;}
        if(typeof window.fetch==="function"){var of=window.fetch.bind(window);window.fetch=function(i,n){var u=typeof i==="string"?i:(i&&i.url);var h=lookup(u);if(h){return Promise.resolve(new Response(dec(h.b),{status:200,headers:{"Content-Type":h.m}}));}return of(i,n);};}
        if(typeof window.XMLHttpRequest==="function"){var oo=XMLHttpRequest.prototype.open,os=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.open=function(m,u){this.__orbisHit=lookup(u);return oo.apply(this,arguments);};XMLHttpRequest.prototype.send=function(){var h=this.__orbisHit;if(h){var s=this,bytes=dec(h.b),txt=new TextDecoder("utf-8").decode(bytes);setTimeout(function(){var r=txt;if(s.responseType==="arraybuffer")r=bytes.buffer;else if(s.responseType==="json"){try{r=JSON.parse(txt);}catch(_){r=null;}}Object.defineProperty(s,"readyState",{configurable:true,value:4});Object.defineProperty(s,"status",{configurable:true,value:200});Object.defineProperty(s,"statusText",{configurable:true,value:"OK"});Object.defineProperty(s,"responseText",{configurable:true,value:txt});Object.defineProperty(s,"response",{configurable:true,value:r});if(typeof s.onreadystatechange==="function")s.onreadystatechange();if(typeof s.onload==="function")s.onload();},0);return;}return os.apply(this,arguments);};}
        })();
        </script>
        """
    }

    private static func sanitizeJSONForInlineScript(_ json: String) -> String {
        json
            .replacingOccurrences(of: "</", with: "<\\/")
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }

    private static func injectScriptIntoHTML(_ html: String, scriptTag: String) -> String {
        if let headRange = html.range(of: #"(?i)<head\b[^>]*>"#, options: .regularExpression) {
            var copy = html
            copy.insert(contentsOf: "\n" + scriptTag + "\n", at: headRange.upperBound)
            return copy
        }
        if let bodyClose = html.range(of: #"(?i)</body\s*>"#, options: .regularExpression) {
            var copy = html
            copy.insert(contentsOf: "\n" + scriptTag + "\n", at: bodyClose.lowerBound)
            return copy
        }
        return scriptTag + "\n" + html
    }
}

// MARK: - Relative-Path-Preserving ZIP Bundler

enum OfflineZipBundler {
    /// Computes clean, relative POSIX paths inside a ZIP archive by factoring out the longest
    /// common ancestor directory of `mainSourcePath` and `dependencySourcePaths`.
    /// Never emits `..` traversal or leading `/`.
    static func computeRelativeBundlePaths(
        mainSourcePath: String,
        dependencySourcePaths: [String]
    ) -> [String: String] {
        var orderedSources: [String] = []
        var seen: Set<String> = []
        for raw in [mainSourcePath] + dependencySourcePaths {
            if seen.insert(raw).inserted {
                orderedSources.append(raw)
            }
        }
        guard !orderedSources.isEmpty else { return [:] }

        struct ParsedPath {
            let raw: String
            let rootKey: String
            let caseInsensitive: Bool
            let dirSegments: [String]
            let fileName: String
        }

        let parsed: [ParsedPath] = orderedSources.map { raw in
            let stripped = stripQueryAndFragment(raw).trimmingCharacters(in: .whitespacesAndNewlines)
            let decoded = stripped.removingPercentEncoding ?? stripped

            if let (drive, rest) = splitWindowsDrivePath(decoded) {
                let segs = normalizePathSegments(rest)
                let fileName = segs.last ?? "file"
                let dir = segs.count > 1 ? Array(segs.dropLast()) : []
                return ParsedPath(raw: raw, rootKey: "win:\(drive.lowercased())", caseInsensitive: true, dirSegments: dir, fileName: fileName)
            }
            if let (host, share, rest) = splitWindowsUNCPath(decoded) {
                let segs = normalizePathSegments(rest)
                let fileName = segs.last ?? "file"
                let dir = segs.count > 1 ? Array(segs.dropLast()) : []
                return ParsedPath(raw: raw, rootKey: "unc:\(host.lowercased())/\(share.lowercased())", caseInsensitive: true, dirSegments: dir, fileName: fileName)
            }
            let isAbsolutePOSIX = decoded.hasPrefix("/")
            let segs = normalizePathSegments(decoded)
            let fileName = segs.last ?? "file"
            let dir = segs.count > 1 ? Array(segs.dropLast()) : []
            return ParsedPath(raw: raw, rootKey: isAbsolutePOSIX ? "posix:/" : "rel:", caseInsensitive: false, dirSegments: dir, fileName: fileName)
        }

        let allSameRoot = Set(parsed.map(\.rootKey)).count == 1
        var result: [String: String] = [:]
        var usedPaths: Set<String> = []

        if allSameRoot, let first = parsed.first {
            let ci = first.caseInsensitive
            var lcaCount = first.dirSegments.count
            for item in parsed.dropFirst() {
                lcaCount = min(lcaCount, item.dirSegments.count)
                var matched = 0
                while matched < lcaCount {
                    let a = first.dirSegments[matched]
                    let b = item.dirSegments[matched]
                    if ci ? (a.lowercased() == b.lowercased()) : (a == b) {
                        matched += 1
                    } else {
                        break
                    }
                }
                lcaCount = matched
            }

            for item in parsed {
                let relSegs = Array(item.dirSegments.dropFirst(lcaCount)) + [item.fileName]
                let candidate = sanitizeZipRelativePath(relSegs.joined(separator: "/"))
                result[item.raw] = makeUniqueZipPath(candidate, used: &usedPaths)
            }
        } else {
            for item in parsed {
                let virtual = sanitizeZipRelativePath(workspaceVirtualWebPath(for: item.raw))
                result[item.raw] = makeUniqueZipPath(virtual, used: &usedPaths)
            }
        }

        return result
    }

    /// Writes a standard PKZIP 2.0 archive using STORE (method 0), UTF-8 filenames (flag bit 11),
    /// and standard IEEE 802.3 CRC-32 checksums.
    static func buildZip(entries: [(relativePath: String, data: Data)]) -> Data {
        struct CentralRecord {
            let nameData: Data
            let crc32: UInt32
            let size: UInt32
            let localHeaderOffset: UInt32
        }

        var output = Data()
        var centralRecords: [CentralRecord] = []
        var usedNames: Set<String> = []

        // Fixed valid DOS timestamp: 1980-01-01 00:00:00 (time=0x0000, date=0x0021)
        let dosTime: UInt16 = 0x0000
        let dosDate: UInt16 = 0x0021
        let utf8Flag: UInt16 = 0x0800
        let versionNeeded: UInt16 = 20
        let versionMadeBy: UInt16 = 0x0314 // UNIX, PKZIP 2.0
        let compressionStore: UInt16 = 0
        let externalUnixRegularFile: UInt32 = UInt32(0o100644) << 16

        for entry in entries {
            let sanitized = makeUniqueZipPath(sanitizeZipRelativePath(entry.relativePath), used: &usedNames)
            guard !sanitized.isEmpty else { continue }
            let nameData = Data(sanitized.utf8)
            guard nameData.count <= Int(UInt16.max),
                  entry.data.count <= Int(UInt32.max),
                  output.count <= Int(UInt32.max) else { continue }

            let crc = ieeeCRC32(entry.data)
            let size = UInt32(entry.data.count)
            let localOffset = UInt32(output.count)

            // Local file header (30 bytes + name)
            appendUInt32LE(&output, 0x04034B50)
            appendUInt16LE(&output, versionNeeded)
            appendUInt16LE(&output, utf8Flag)
            appendUInt16LE(&output, compressionStore)
            appendUInt16LE(&output, dosTime)
            appendUInt16LE(&output, dosDate)
            appendUInt32LE(&output, crc)
            appendUInt32LE(&output, size)
            appendUInt32LE(&output, size)
            appendUInt16LE(&output, UInt16(nameData.count))
            appendUInt16LE(&output, 0) // extra length
            output.append(nameData)
            output.append(entry.data)

            centralRecords.append(CentralRecord(
                nameData: nameData,
                crc32: crc,
                size: size,
                localHeaderOffset: localOffset
            ))
        }

        let centralDirOffset = UInt32(output.count)

        for record in centralRecords {
            // Central directory file header (46 bytes + name)
            appendUInt32LE(&output, 0x02014B50)
            appendUInt16LE(&output, versionMadeBy)
            appendUInt16LE(&output, versionNeeded)
            appendUInt16LE(&output, utf8Flag)
            appendUInt16LE(&output, compressionStore)
            appendUInt16LE(&output, dosTime)
            appendUInt16LE(&output, dosDate)
            appendUInt32LE(&output, record.crc32)
            appendUInt32LE(&output, record.size)
            appendUInt32LE(&output, record.size)
            appendUInt16LE(&output, UInt16(record.nameData.count))
            appendUInt16LE(&output, 0) // extra length
            appendUInt16LE(&output, 0) // comment length
            appendUInt16LE(&output, 0) // disk number start
            appendUInt16LE(&output, 0) // internal file attributes
            appendUInt32LE(&output, externalUnixRegularFile)
            appendUInt32LE(&output, record.localHeaderOffset)
            output.append(record.nameData)
        }

        let centralDirSize = UInt32(output.count) - centralDirOffset
        let entryCount = UInt16(min(centralRecords.count, Int(UInt16.max)))

        // End of central directory record (22 bytes)
        appendUInt32LE(&output, 0x06054B50)
        appendUInt16LE(&output, 0) // disk number
        appendUInt16LE(&output, 0) // start disk
        appendUInt16LE(&output, entryCount)
        appendUInt16LE(&output, entryCount)
        appendUInt32LE(&output, centralDirSize)
        appendUInt32LE(&output, centralDirOffset)
        appendUInt16LE(&output, 0) // comment length

        return output
    }

    static func ieeeCRC32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xFFFF_FFFF
        for byte in data {
            let idx = Int((crc ^ UInt32(byte)) & 0xFF)
            crc = crc32Table[idx] ^ (crc >> 8)
        }
        return crc ^ 0xFFFF_FFFF
    }

    private static let crc32Table: [UInt32] = {
        (0..<256).map { i -> UInt32 in
            var c = UInt32(i)
            for _ in 0..<8 {
                if (c & 1) != 0 {
                    c = 0xEDB8_8320 ^ (c >> 1)
                } else {
                    c >>= 1
                }
            }
            return c
        }
    }()
}

// MARK: - Private Path & Scanning Helpers

private func stripQueryAndFragment(_ raw: String) -> String {
    var value = raw
    if let hash = value.firstIndex(of: "#") {
        value = String(value[..<hash])
    }
    if let query = value.firstIndex(of: "?") {
        value = String(value[..<query])
    }
    return value
}

private func splitWindowsDrivePath(_ path: String) -> (drive: String, rest: String)? {
    guard path.count >= 2 else { return nil }
    let chars = Array(path.prefix(3))
    guard chars[0].isASCII && chars[0].isLetter && chars[1] == ":" else { return nil }
    if chars.count == 2 || chars[2] == "\\" || chars[2] == "/" {
        let drive = String(chars[0]).uppercased()
        let rest = String(path.dropFirst(2))
        return (drive, rest)
    }
    return nil
}

private func splitWindowsUNCPath(_ path: String) -> (host: String, share: String, rest: String)? {
    guard path.hasPrefix("\\\\") else { return nil }
    let parts = path.dropFirst(2).split(whereSeparator: { $0 == "\\" || $0 == "/" }).map(String.init)
    guard parts.count >= 2, !parts[0].isEmpty, !parts[1].isEmpty else { return nil }
    let rest = parts.dropFirst(2).joined(separator: "/")
    return (parts[0], parts[1], rest)
}

private func parseVirtualWindowsDriveSegment(_ segment: String) -> String? {
    let prefix = "win-drive-"
    guard segment.count == prefix.count + 1,
          segment.lowercased().hasPrefix(prefix),
          let letter = segment.last,
          letter.isASCII && letter.isLetter else {
        return nil
    }
    return String(letter).uppercased()
}

private func preferredWindowsSeparator(for baseHostPath: String) -> String {
    if baseHostPath.contains("/") && !baseHostPath.contains("\\") {
        return "/"
    }
    return "\\"
}

private func normalizePathSegments(_ raw: String) -> [String] {
    var stack: [String] = []
    for part in raw.split(whereSeparator: { $0 == "/" || $0 == "\\" }) {
        if part.isEmpty || part == "." { continue }
        if part == ".." {
            if !stack.isEmpty { stack.removeLast() }
        } else {
            stack.append(String(part))
        }
    }
    return stack
}

private func isNormalizedWindowsPath(_ normalized: String) -> Bool {
    if normalized.hasPrefix("//") { return true }
    guard normalized.count >= 3 else { return false }
    let chars = Array(normalized.prefix(3))
    return chars[0].isASCII && chars[0].isLetter && chars[1] == ":" && chars[2] == "/"
}

private func offlineParentDirectory(of sourcePath: String) -> String {
    let trimmed = sourcePath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    if !trimmed.contains("/") && !trimmed.contains("\\") {
        return ""
    }
    return sharedWorkspaceParentDirectory(of: trimmed)
}

private func shouldSkipOfflineReference(_ raw: String) -> Bool {
    let trimmed = raw
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .trimmingCharacters(in: CharacterSet(charactersIn: "\"'<>"))
        .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return true }
    if trimmed.hasPrefix("#") || trimmed.hasPrefix("//") { return true }
    if trimmed.contains("${") || trimmed.contains("{{") { return true }

    let lower = trimmed.lowercased()
    let skippedSchemes = [
        "http:", "https:", "data:", "blob:", "mailto:", "tel:",
        "javascript:", "about:", "vbscript:", "ws:", "wss:", "file:",
    ]
    for scheme in skippedSchemes where lower.hasPrefix(scheme) {
        return true
    }
    return false
}

private func resolveOfflineReference(_ raw: String, againstSourcePath sourcePath: String) -> String? {
    let cleaned = raw
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .trimmingCharacters(in: CharacterSet(charactersIn: "\"'<>"))
        .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !shouldSkipOfflineReference(cleaned) else { return nil }
    let stripped = stripQueryAndFragment(cleaned).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !stripped.isEmpty else { return nil }

    let baseDir = offlineParentDirectory(of: sourcePath)
    if baseDir.isEmpty {
        let decoded = stripped.removingPercentEncoding ?? stripped
        if decoded.hasPrefix("/") || splitWindowsDrivePath(decoded) != nil || decoded.hasPrefix("\\\\") {
            return sharedWorkspaceResolveRelativePath(baseDir: "/", relativePath: decoded)
        }
        let segs = normalizePathSegments(decoded)
        return segs.isEmpty ? nil : segs.joined(separator: "/")
    }
    let resolved = sharedWorkspaceResolveRelativePath(baseDir: baseDir, relativePath: stripped)
    return resolved.isEmpty ? nil : resolved
}

private func fileExtensionLowercased(of path: String) -> String {
    let cleaned = stripQueryAndFragment(path).replacingOccurrences(of: "\\", with: "/")
    return ((cleaned as NSString).lastPathComponent as NSString).pathExtension.lowercased()
}

private func isRecursivelyScannableAsset(_ path: String) -> Bool {
    let ext = fileExtensionLowercased(of: path)
    return ["css", "js", "mjs", "cjs"].contains(ext)
}

// MARK: - HTML / CSS / JS / Markdown Reference Extractors

private func stripHTMLComments(_ html: String) -> String {
    replaceRegexMatches(in: html, pattern: #"<!--[\s\S]*?-->"#) { _ in "" }
}

private func stripCSSComments(_ css: String) -> String {
    replaceRegexMatches(in: css, pattern: #"/\*[\s\S]*?\*/"#) { _ in "" }
}

private func extractHTMLLocalReferences(from html: String) -> [String] {
    let cleaned = stripHTMLComments(html)
    var refs: [String] = []

    // 1. Tag attributes
    let tagMatches = regexMatches(in: cleaned, pattern: #"(?is)<(link|script|img|source|video|audio|iframe|embed|object)\b[^>]*>"#)
    for match in tagMatches {
        let tag = match.full
        let name = (match.groups.first ?? "").lowercased()
        switch name {
        case "link":
            if let href = extractHTMLAttribute(named: "href", from: tag) { refs.append(href) }
        case "script", "audio", "iframe", "embed":
            if let src = extractHTMLAttribute(named: "src", from: tag) { refs.append(src) }
        case "img", "source":
            if let src = extractHTMLAttribute(named: "src", from: tag) { refs.append(src) }
            if let srcset = extractHTMLAttribute(named: "srcset", from: tag) {
                refs.append(contentsOf: parseSrcsetURLs(srcset))
            }
        case "video":
            if let poster = extractHTMLAttribute(named: "poster", from: tag) { refs.append(poster) }
            if let src = extractHTMLAttribute(named: "src", from: tag) { refs.append(src) }
        case "object":
            if let dataAttr = extractHTMLAttribute(named: "data", from: tag) { refs.append(dataAttr) }
        default:
            break
        }
    }

    // 2. Inline style="...url(...)..." on any tag (outside <script>/<style> blocks)
    let markupOnly = transformHTMLMarkupOutsideRawBlocks(cleaned) { segment in
        let styleMatches = regexMatches(in: segment, pattern: #"(?is)\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')"#)
        for m in styleMatches {
            let value = !m.groups[0].isEmpty ? m.groups[0] : (m.groups.count > 1 ? m.groups[1] : "")
            if value.range(of: "url(", options: .caseInsensitive) != nil {
                refs.append(contentsOf: extractCSSLocalReferences(from: value))
            }
        }
        return segment
    }
    _ = markupOnly

    // 3. <style>...</style> blocks
    let styleBlocks = regexMatches(in: cleaned, pattern: #"(?is)<style\b[^>]*>(.*?)</style\s*>"#)
    for block in styleBlocks where !block.groups.isEmpty {
        refs.append(contentsOf: extractCSSLocalReferences(from: block.groups[0]))
    }

    // 4. Inline <script>...</script> blocks
    for body in extractInlineScriptBodies(from: cleaned) {
        refs.append(contentsOf: extractJSLocalReferences(from: body))
    }

    return refs
}

private func extractInlineScriptBodies(from html: String) -> [String] {
    let matches = regexMatches(in: html, pattern: #"(?is)<script\b([^>]*)>(.*?)</script\s*>"#)
    var bodies: [String] = []
    for match in matches where match.groups.count >= 2 {
        let attrs = match.groups[0]
        if extractHTMLAttribute(named: "src", from: "<script\(attrs)>") != nil { continue }
        let body = match.groups[1]
        if !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            bodies.append(body)
        }
    }
    return bodies
}

private func extractCSSLocalReferences(from css: String) -> [String] {
    let cleaned = stripCSSComments(css)
    var refs: [String] = []

    // @import url("...") / @import "..."
    let importMatches = regexMatches(
        in: cleaned,
        pattern: #"(?i)@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')"#
    )
    for m in importMatches {
        if let value = m.groups.first(where: { !$0.isEmpty }) {
            refs.append(value)
        }
    }

    // url("...") / url('...') / url(...)
    let urlMatches = regexMatches(
        in: cleaned,
        pattern: #"(?i)\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)"#
    )
    for m in urlMatches {
        if let value = m.groups.first(where: { !$0.isEmpty }) {
            refs.append(value)
        }
    }

    return refs
}

private func extractJSLocalReferences(from js: String) -> [String] {
    // Strip block comments only (avoid stripping "http://" inside strings)
    let cleaned = stripCSSComments(js)
    var refs: [String] = []

    // ES static import / export from "..." or bare import "..."
    let esImportMatches = regexMatches(
        in: cleaned,
        pattern: #"(?:^|[\s;{}()])(?:import|export)\s+(?:[^'"`\n;]*?\s+from\s+)?(?:"([^"\n]+)"|'([^'\n]+)')"#
    )
    for m in esImportMatches {
        if let value = m.groups.first(where: { !$0.isEmpty }) {
            refs.append(value)
        }
    }

    // Dynamic import("...")
    let dynImportMatches = regexMatches(
        in: cleaned,
        pattern: #"\bimport\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*\)"#
    )
    for m in dynImportMatches {
        if let value = m.groups.first(where: { !$0.isEmpty }) {
            refs.append(value)
        }
    }

    // fetch("...")
    let fetchMatches = regexMatches(
        in: cleaned,
        pattern: #"\bfetch\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)')"#
    )
    for m in fetchMatches {
        if let value = m.groups.first(where: { !$0.isEmpty }) {
            refs.append(value)
        }
    }

    // XMLHttpRequest.open("GET", "...")
    let xhrMatches = regexMatches(
        in: cleaned,
        pattern: #"\.open\s*\(\s*(?:"[A-Za-z]+"|'[A-Za-z]+')\s*,\s*(?:"([^"\n]+)"|'([^'\n]+)')"#
    )
    for m in xhrMatches {
        if let value = m.groups.first(where: { !$0.isEmpty }) {
            refs.append(value)
        }
    }

    return refs
}

private func extractMarkdownLocalReferences(from markdown: String) -> [String] {
    let stripped = stripMarkdownCode(markdown)
    var refs: [String] = []

    // 1. Scan Markdown ![alt](target) and [label](target)
    let chars = Array(stripped)
    let n = chars.count
    var i = 0
    while i < n {
        if chars[i] == "\\" && i + 1 < n {
            i += 2
            continue
        }
        if chars[i] == "[" {
            // Find matching closing `]` (allow one nested `[...]`, e.g. [![alt](img)](link))
            var j = i + 1
            var bracketDepth = 1
            while j < n && bracketDepth > 0 {
                if chars[j] == "\\" && j + 1 < n {
                    j += 2
                    continue
                }
                if chars[j] == "[" {
                    bracketDepth += 1
                } else if chars[j] == "]" {
                    bracketDepth -= 1
                }
                j += 1
            }
            if bracketDepth == 0, j < n, chars[j] == "(" {
                // Parse balanced destination inside (...)
                var k = j + 1
                var parenDepth = 1
                while k < n && parenDepth > 0 {
                    if chars[k] == "\\" && k + 1 < n {
                        k += 2
                        continue
                    }
                    if chars[k] == "(" {
                        parenDepth += 1
                    } else if chars[k] == ")" {
                        parenDepth -= 1
                    }
                    k += 1
                }
                if parenDepth == 0 {
                    let rawInner = String(chars[(j + 1)..<(k - 1)]).trimmingCharacters(in: .whitespacesAndNewlines)
                    if let target = extractMarkdownLinkDestination(rawInner) {
                        refs.append(target)
                    }
                    // Continue scanning inside bracket text too in case of [![img](a.png)](b.md)
                    i += 1
                    continue
                }
            }
        }
        i += 1
    }

    // 2. Scan embedded <img src="..."> and <source src="..."> HTML tags outside code
    let htmlImgMatches = regexMatches(in: stripped, pattern: #"(?is)<(img|source)\b[^>]*>"#)
    for m in htmlImgMatches {
        if let src = extractHTMLAttribute(named: "src", from: m.full) {
            refs.append(src)
        }
        if let srcset = extractHTMLAttribute(named: "srcset", from: m.full) {
            refs.append(contentsOf: parseSrcsetURLs(srcset))
        }
    }

    return refs
}

private func extractMarkdownLinkDestination(_ rawInner: String) -> String? {
    let trimmed = rawInner.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if trimmed.hasPrefix("<") {
        if let close = trimmed.firstIndex(of: ">") {
            let dest = String(trimmed[trimmed.index(after: trimmed.startIndex)..<close])
            return dest.isEmpty ? nil : dest
        }
    }
    // Strip optional title after whitespace (e.g. `./chart.png "Title"`)
    var end = trimmed.startIndex
    while end < trimmed.endIndex {
        let ch = trimmed[end]
        if ch.isWhitespace { break }
        end = trimmed.index(after: end)
    }
    let dest = String(trimmed[..<end])
    return dest.isEmpty ? nil : dest
}

private func stripMarkdownCode(_ markdown: String) -> String {
    let lines = markdown.split(separator: "\n", omittingEmptySubsequences: false)
    var activeFenceChar: Character?
    var activeFenceCount = 0
    var keptLines: [String] = []
    keptLines.reserveCapacity(lines.count)

    for rawLine in lines {
        let line = String(rawLine)
        let trimmedLeading = line.drop(while: { $0 == " " || $0 == "\t" })
        if let fenceChar = activeFenceChar {
            let runCount = trimmedLeading.prefix(while: { $0 == fenceChar }).count
            let afterRun = trimmedLeading.dropFirst(runCount).trimmingCharacters(in: .whitespaces)
            if runCount >= activeFenceCount && afterRun.isEmpty {
                activeFenceChar = nil
                activeFenceCount = 0
            }
            keptLines.append("")
            continue
        }
        if let first = trimmedLeading.first, (first == "`" || first == "~") {
            let runCount = trimmedLeading.prefix(while: { $0 == first }).count
            if runCount >= 3 {
                // Backtick info string cannot contain backticks per CommonMark
                let rest = trimmedLeading.dropFirst(runCount)
                if first == "~" || !rest.contains("`") {
                    activeFenceChar = first
                    activeFenceCount = runCount
                    keptLines.append("")
                    continue
                }
            }
        }
        keptLines.append(stripInlineCodeSpans(line))
    }

    return keptLines.joined(separator: "\n")
}

private func stripInlineCodeSpans(_ line: String) -> String {
    guard line.contains("`") else { return line }
    let chars = Array(line)
    let n = chars.count
    var out: [Character] = []
    out.reserveCapacity(n)
    var i = 0
    while i < n {
        if chars[i] == "`" {
            var tickCount = 0
            while i + tickCount < n && chars[i + tickCount] == "`" {
                tickCount += 1
            }
            // Look for matching closing run of exact length `tickCount`
            var j = i + tickCount
            var foundEnd: Int?
            while j < n {
                if chars[j] == "`" {
                    var closeCount = 0
                    while j + closeCount < n && chars[j + closeCount] == "`" {
                        closeCount += 1
                    }
                    if closeCount == tickCount {
                        foundEnd = j + closeCount
                        break
                    }
                    j += closeCount
                } else {
                    j += 1
                }
            }
            if let end = foundEnd {
                out.append(" ")
                i = end
            } else {
                for _ in 0..<tickCount { out.append("`") }
                i += tickCount
            }
        } else {
            out.append(chars[i])
            i += 1
        }
    }
    return String(out)
}

private func parseSrcsetURLs(_ srcset: String) -> [String] {
    var urls: [String] = []
    let parts = srcset.split(separator: ",")
    var skipNextDataChunk = false
    for part in parts {
        let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
        if skipNextDataChunk {
            skipNextDataChunk = false
            continue
        }
        if trimmed.lowercased().hasPrefix("data:") {
            // `data:image/png;base64,AAAA 1x` splits across a comma
            skipNextDataChunk = true
            continue
        }
        if let urlToken = trimmed.split(whereSeparator: { $0.isWhitespace }).first {
            urls.append(String(urlToken))
        }
    }
    return urls
}

// MARK: - HTML/CSS Inlining Helpers

private func inlineCSSContent(
    _ css: String,
    baseSourcePath: String,
    depth: Int,
    maxDepth: Int,
    visited: inout Set<String>,
    maxAddedBytes: Int,
    usedBytes: inout Int,
    resolveAsset: (String) -> (data: Data, mimeType: String)?,
    inlinedNormPaths: inout Set<String>
) -> String {
    var output = css

    // 1. Inline @import rules (up to maxDepth)
    if depth < maxDepth {
        let importPattern = #"(?i)@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')\s*([^;]*);"#
        output = replaceRegexMatches(in: output, pattern: importPattern) { fullMatch, groups in
            guard let rawRef = groups.prefix(5).first(where: { !$0.isEmpty }),
                  let resolved = resolveOfflineReference(rawRef, againstSourcePath: baseSourcePath) else {
                return nil
            }
            let norm = normalizeOfflineSourcePath(resolved)
            guard !visited.contains(norm),
                  let asset = resolveAsset(resolved),
                  let importedCSS = String(data: asset.data, encoding: .utf8) ?? String(data: asset.data, encoding: .isoLatin1) else {
                return nil
            }
            visited.insert(norm)
            let mediaQuery = groups.count > 5 ? groups[5].trimmingCharacters(in: .whitespacesAndNewlines) : ""
            let nested = inlineCSSContent(
                importedCSS,
                baseSourcePath: resolved,
                depth: depth + 1,
                maxDepth: maxDepth,
                visited: &visited,
                maxAddedBytes: maxAddedBytes,
                usedBytes: &usedBytes,
                resolveAsset: resolveAsset,
                inlinedNormPaths: &inlinedNormPaths
            )
            let wrapped = mediaQuery.isEmpty ? nested : "@media \(mediaQuery) {\n\(nested)\n}"
            let delta = wrapped.utf8.count - fullMatch.utf8.count
            guard usedBytes + delta <= maxAddedBytes else { return nil }
            usedBytes += delta
            inlinedNormPaths.insert(norm)
            return wrapped
        }
    }

    // 2. Rewrite url(...) to data URIs
    output = rewriteCSSURLs(
        in: output,
        baseSourcePath: baseSourcePath,
        preferredQuote: "\"",
        maxAddedBytes: maxAddedBytes,
        usedBytes: &usedBytes,
        resolveAsset: resolveAsset,
        inlinedNormPaths: &inlinedNormPaths
    )
    return output
}

private func rewriteCSSURLs(
    in css: String,
    baseSourcePath: String,
    preferredQuote: String,
    maxAddedBytes: Int,
    usedBytes: inout Int,
    resolveAsset: (String) -> (data: Data, mimeType: String)?,
    inlinedNormPaths: inout Set<String>
) -> String {
    let pattern = #"(?i)\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)"#
    return replaceRegexMatches(in: css, pattern: pattern) { fullMatch, groups in
        guard let rawRef = groups.first(where: { !$0.isEmpty }),
              let resolved = resolveOfflineReference(rawRef, againstSourcePath: baseSourcePath),
              let asset = resolveAsset(resolved) else {
            return nil
        }
        let mime = asset.mimeType.isEmpty ? inferredSharedWorkspaceMimeType(for: resolved) : asset.mimeType
        let cleanMime = mime.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? mime
        let b64 = asset.data.base64EncodedString()
        let replacement = "url(\(preferredQuote)data:\(cleanMime);base64,\(b64)\(preferredQuote))"
        let delta = replacement.utf8.count - fullMatch.utf8.count
        guard usedBytes + delta <= maxAddedBytes else { return nil }
        usedBytes += delta
        inlinedNormPaths.insert(normalizeOfflineSourcePath(resolved))
        return replacement
    }
}

private func rewriteSingleHTMLAttribute(
    in tag: String,
    attributeName: String,
    baseSourcePath: String,
    currentBytes: inout Int,
    maxTotalBytes: Int,
    resolveAsset: (String) -> (data: Data, mimeType: String)?,
    inlinedNormPaths: inout Set<String>
) -> String {
    let escapedName = NSRegularExpression.escapedPattern(for: attributeName)
    let pattern = #"(?is)(\b\#(escapedName)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))"#
    return replaceRegexMatches(in: tag, pattern: pattern) { fullMatch, groups in
        guard groups.count >= 4 else { return nil }
        let prefix = groups[0]
        let rawVal = !groups[1].isEmpty ? groups[1] : (!groups[2].isEmpty ? groups[2] : groups[3])
        guard let resolved = resolveOfflineReference(rawVal, againstSourcePath: baseSourcePath),
              let asset = resolveAsset(resolved) else {
            return nil
        }
        let mime = asset.mimeType.isEmpty ? inferredSharedWorkspaceMimeType(for: resolved) : asset.mimeType
        let cleanMime = mime.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? mime
        let b64 = asset.data.base64EncodedString()
        let replacement = "\(prefix)\"data:\(cleanMime);base64,\(b64)\""
        let delta = replacement.utf8.count - fullMatch.utf8.count
        guard currentBytes + delta <= maxTotalBytes else { return nil }
        currentBytes += delta
        inlinedNormPaths.insert(normalizeOfflineSourcePath(resolved))
        return replacement
    }
}

private func rewriteSrcsetAttribute(
    in tag: String,
    baseSourcePath: String,
    currentBytes: inout Int,
    maxTotalBytes: Int,
    resolveAsset: (String) -> (data: Data, mimeType: String)?,
    inlinedNormPaths: inout Set<String>
) -> String {
    let pattern = #"(?is)(\bsrcset\s*=\s*)(?:"([^"]*)"|'([^']*)')"#
    return replaceRegexMatches(in: tag, pattern: pattern) { fullMatch, groups in
        guard groups.count >= 3 else { return nil }
        let prefix = groups[0]
        let rawSrcset = !groups[1].isEmpty ? groups[1] : groups[2]
        guard !rawSrcset.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }

        var rewrittenParts: [String] = []
        var changed = false
        var addedBytes = 0
        let budget = max(0, maxTotalBytes - currentBytes)

        let items = rawSrcset.split(separator: ",")
        var idx = 0
        while idx < items.count {
            let trimmed = items[idx].trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.lowercased().hasPrefix("data:"), idx + 1 < items.count {
                rewrittenParts.append("\(trimmed),\(items[idx + 1])")
                idx += 2
                continue
            }
            let tokens = trimmed.split(whereSeparator: { $0.isWhitespace }).map(String.init)
            if let urlToken = tokens.first,
               let resolved = resolveOfflineReference(urlToken, againstSourcePath: baseSourcePath),
               let asset = resolveAsset(resolved) {
                let mime = asset.mimeType.isEmpty ? inferredSharedWorkspaceMimeType(for: resolved) : asset.mimeType
                let cleanMime = mime.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? mime
                let dataURI = "data:\(cleanMime);base64,\(asset.data.base64EncodedString())"
                let descriptor = tokens.dropFirst().joined(separator: " ")
                let candidate = descriptor.isEmpty ? dataURI : "\(dataURI) \(descriptor)"
                let delta = candidate.utf8.count - trimmed.utf8.count
                if addedBytes + delta <= budget {
                    rewrittenParts.append(candidate)
                    addedBytes += delta
                    changed = true
                    inlinedNormPaths.insert(normalizeOfflineSourcePath(resolved))
                } else {
                    rewrittenParts.append(trimmed)
                }
            } else {
                rewrittenParts.append(trimmed)
            }
            idx += 1
        }

        guard changed else { return nil }
        let replacement = "\(prefix)\"\(rewrittenParts.joined(separator: ", "))\""
        let delta = replacement.utf8.count - fullMatch.utf8.count
        guard currentBytes + delta <= maxTotalBytes else { return nil }
        currentBytes += delta
        return replacement
    }
}

private func transformHTMLMarkupOutsideRawBlocks(_ html: String, transform: (String) -> String) -> String {
    guard let regex = try? NSRegularExpression(pattern: #"(?is)<(script|style)\b[^>]*>.*?</\1\s*>"#) else {
        return transform(html)
    }
    let ns = html as NSString
    let matches = regex.matches(in: html, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return transform(html) }

    var output = ""
    var cursor = 0
    for match in matches {
        if match.range.location > cursor {
            let chunk = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            output += transform(chunk)
        }
        output += ns.substring(with: match.range)
        cursor = match.range.location + match.range.length
    }
    if cursor < ns.length {
        output += transform(ns.substring(from: cursor))
    }
    return output
}

private func extractHTMLAttribute(named name: String, from tag: String) -> String? {
    let escaped = NSRegularExpression.escapedPattern(for: name)
    let pattern = #"(?is)\b\#(escaped)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))"#
    guard let match = regexMatches(in: tag, pattern: pattern).first else { return nil }
    return match.groups.first(where: { !$0.isEmpty })
}

private func removeHTMLAttributes(_ names: [String], from attrs: String) -> String {
    var result = attrs
    for name in names {
        let escaped = NSRegularExpression.escapedPattern(for: name)
        let pattern = #"(?is)\s*\b\#(escaped)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?"#
        result = replaceRegexMatches(in: result, pattern: pattern) { _ in "" }
    }
    return result
}

private func escapeClosingTag(_ text: String, tagName: String) -> String {
    let escaped = NSRegularExpression.escapedPattern(for: tagName)
    return replaceRegexMatches(in: text, pattern: "(?i)</\(escaped)") { _ in
        "<\\/\(tagName)"
    }
}

// MARK: - Regex & ZIP Utilities

private struct RegexMatchResult {
    let full: String
    let groups: [String]
}

private func regexMatches(in text: String, pattern: String) -> [RegexMatchResult] {
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
    let ns = text as NSString
    let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
    return matches.map { match in
        let full = ns.substring(with: match.range)
        var groups: [String] = []
        if match.numberOfRanges > 1 {
            for idx in 1..<match.numberOfRanges {
                let r = match.range(at: idx)
                groups.append(r.location != NSNotFound ? ns.substring(with: r) : "")
            }
        }
        return RegexMatchResult(full: full, groups: groups)
    }
}

private func replaceRegexMatches(
    in text: String,
    pattern: String,
    replacement: (String) -> String?
) -> String {
    replaceRegexMatches(in: text, pattern: pattern) { full, _ in replacement(full) }
}

private func replaceRegexMatches(
    in text: String,
    pattern: String,
    replacement: (String, [String]) -> String?
) -> String {
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return text }
    let ns = text as NSString
    let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return text }

    var output = ""
    output.reserveCapacity(text.count)
    var cursor = 0
    for match in matches {
        if match.range.location > cursor {
            output += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
        }
        let full = ns.substring(with: match.range)
        var groups: [String] = []
        if match.numberOfRanges > 1 {
            for idx in 1..<match.numberOfRanges {
                let r = match.range(at: idx)
                groups.append(r.location != NSNotFound ? ns.substring(with: r) : "")
            }
        }
        output += replacement(full, groups) ?? full
        cursor = match.range.location + match.range.length
    }
    if cursor < ns.length {
        output += ns.substring(from: cursor)
    }
    return output
}

private func sanitizeZipRelativePath(_ raw: String) -> String {
    let cleaned = raw
        .replacingOccurrences(of: "\\", with: "/")
        .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let segments = cleaned
        .split(separator: "/")
        .map(String.init)
        .filter { !$0.isEmpty && $0 != "." && $0 != ".." }
    return segments.isEmpty ? "file" : segments.joined(separator: "/")
}

private func makeUniqueZipPath(_ path: String, used: inout Set<String>) -> String {
    if used.insert(path).inserted { return path }
    let ns = path as NSString
    let dir = ns.deletingLastPathComponent
    let file = ns.lastPathComponent
    let ext = (file as NSString).pathExtension
    let stem = (file as NSString).deletingPathExtension
    var counter = 2
    while true {
        let renamed = ext.isEmpty ? "\(stem)-\(counter)" : "\(stem)-\(counter).\(ext)"
        let candidate = dir.isEmpty ? renamed : "\(dir)/\(renamed)"
        if used.insert(candidate).inserted {
            return candidate
        }
        counter += 1
    }
}

private func appendUInt16LE(_ data: inout Data, _ value: UInt16) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
}

private func appendUInt32LE(_ data: inout Data, _ value: UInt32) {
    var le = value.littleEndian
    withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
}
