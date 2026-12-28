// Orbis 测试用途（场景与判定见本文件断言）：
// - 验证隔离预览中的真实手势、布局、阅读和输入状态，防止返回、取消或更新破坏视口与草稿；不替代用户 / 真机验收。
// - Claude 后台子任务（S26、S17、S20、V05、V12、V16、V18、M03、M06、M10、M20）
// - Claude 模型回复身份（V09、V17、V18）
// - MOT-04 / SC06–10（MOT-04、SC06、C11、C12、C18、R35、M18）
// - MOT-06 / SC14–16（MOT-06、SC14、C05、C06、R37、M17、V09、V10）
// - MOT-11 / SC33（MOT-11、SC33、R45、M08、M14）
// - MOT-13 / SC35、MOT-15 / SC37（MOT-13、SC35、MOT-15、SC37、R47、R49、M20、M12、V13）
// - MOT-14 / SC36（MOT-14、SC36、R48、M22、V21）
// - MOT-19 / SC41（MOT-19、SC41、R53、M19、S10、S17）
// - MOT-21 / SC43（MOT-21、SC43、R55、S18、V13、V18）
// - r15 流式、首页 / 目录视口与飞入（M04、V21、M16）
import XCTest
import UIKit

final class OrbisUITests: XCTestCase {
    override func setUpWithError() throws { continueAfterFailure = false }

    func testSharedWorkspaceManualRegression() {
        let app = launch("chat", arguments: ["--preview-shared-workspace", "--preview-reduce-motion"])
        defer { app.terminate() }

        let entryBtn = app.buttons["chat-shared-workspace"]
        XCTAssertTrue(entryBtn.waitForExistence(timeout: 8), "共享工作区入口按钮应显示在聊天顶栏")
        capture("sw-01-chat-entry", app: app)

        // 1. 打开半屏全盘工作区（自动落脚当前会话目录，网格视图）
        entryBtn.tap()
        XCTAssertTrue(app.staticTexts["工作区"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["当前会话"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["主目录"].exists)
        let imgCard = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "home-preview.png")).firstMatch
        XCTAssertTrue(imgCard.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["新生成"].exists, "近期文件应展示新生成角标")
        XCTAssertFalse(app.staticTexts["仅查看"].exists, "已彻底移除只读权限徽标")
        XCTAssertFalse(app.staticTexts["可读写"].exists, "已彻底移除读写权限徽标")
        XCTAssertFalse(app.staticTexts["电脑尚未添加共享文件夹"].exists, "已彻底移除桌面端授权白名单空态")
        settle()
        capture("sw-02-half-grid", app: app)

        // 在首次唤起键盘前验证大目录，否则系统可能已把半屏面板推到全屏。
        let wsSheet = app.otherElements["orbis-bottom-sheet"]
        let shortcuts = wsSheet.scrollViews["sw-shortcuts"].firstMatch
        // 快捷栏可横滚；屏外按钮也会存在于无障碍树中，先滚到可见区域再点。
        func tapShortcut(_ title: String) {
            let button = shortcuts.buttons[title].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 3))
            for _ in 0..<3 {
                let viewport = shortcuts.frame.intersection(app.frame)
                let frame = button.frame
                if viewport.contains(CGPoint(x: frame.midX, y: frame.midY)) { break }
                if frame.midX < viewport.minX { shortcuts.swipeRight() } else { shortcuts.swipeLeft() }
            }
            button.tap()
        }
        let isPhone = UIDevice.current.userInterfaceIdiom == .phone
        if isPhone { XCTAssertFalse(wsSheet.textFields["搜索当前目录文件"].exists) }
        tapShortcut("下载")
        let halfTruncatedSearch = wsSheet.textFields["搜索当前目录全部文件"].firstMatch
        XCTAssertTrue(halfTruncatedSearch.waitForExistence(timeout: 4), "2,500 文件大目录在半屏态应自动展示全目录搜索栏")
        XCTAssertTrue(wsSheet.staticTexts["200 / 2500"].waitForExistence(timeout: 4), "搜索栏右侧应展示 200 / 2500 分页计数")
        XCTAssertTrue(wsSheet.buttons.matching(NSPredicate(format: "label CONTAINS %@", "build-0001.log")).firstMatch.waitForExistence(timeout: 4))
        settle()
        if isPhone { XCTAssertLessThan(wsSheet.frame.height, app.frame.height * 0.8) }
        capture("sw-02-massive-2500-half", app: app)
        tapShortcut("当前会话")
        XCTAssertTrue(imgCard.waitForExistence(timeout: 4))

        // 1B. 路径直接跳转 (/Users/demo) → 点「当前会话」回跳 → 下钻 outputs 子目录并收藏常用目录 → 上一级返回验证收藏胶囊
        let jumpToggle = app.buttons["输入路径跳转"]
        XCTAssertTrue(jumpToggle.waitForExistence(timeout: 3))
        jumpToggle.tap()
        let pathField = app.textFields["输入电脑目录路径"]
        XCTAssertTrue(pathField.waitForExistence(timeout: 3))
        pathField.tap()
        if let existing = pathField.value as? String, !existing.isEmpty, existing != "输入电脑目录路径" {
            pathField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count + 4))
        }
        pathField.typeText("/Users/demo")
        settle()
        capture("sw-02b-path-jump-input", app: app)
        app.buttons["前往"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "README.md")).firstMatch.waitForExistence(timeout: 4))
        settle()
        capture("sw-02c-jumped-home", app: app)

        tapShortcut("当前会话")
        let outputsDir = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "outputs")).firstMatch
        XCTAssertTrue(outputsDir.waitForExistence(timeout: 4))
        outputsDir.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "dark-mode.png")).firstMatch.waitForExistence(timeout: 4))
        let pinBtn = app.buttons["收藏当前目录"]
        XCTAssertTrue(pinBtn.waitForExistence(timeout: 3))
        pinBtn.tap()
        XCTAssertTrue(app.buttons["取消常用目录"].waitForExistence(timeout: 3), "收藏后星标应切换为取消常用目录")
        let parentUpBtn = app.buttons["上一级目录"]
        XCTAssertTrue(parentUpBtn.exists, "子目录应显示上一级目录按钮")
        settle()
        // 新收藏能直接显示时不应挤走当前会话。
        XCTAssertTrue(shortcuts.frame.contains(shortcuts.buttons["当前会话"].firstMatch.frame))
        capture("sw-02d-subdir-pinned-and-parent-up", app: app)
        parentUpBtn.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "SharedWorkspace.swift")).firstMatch.waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label == %@", "outputs")).firstMatch.exists, "收藏子目录胶囊 outputs 应出现在快捷栏")

        // 1C. 默认全目录可写：验证上传菜单 + 长按行内重命名
        let uploadBtn = app.buttons["上传到当前目录"]
        XCTAssertTrue(uploadBtn.exists, "任意目录默认显示上传按钮")
        let targetFile = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "SharedWorkspace.swift")).firstMatch
        targetFile.press(forDuration: 0.7)
        let renameMenuBtn = app.buttons["重命名"]
        XCTAssertTrue(renameMenuBtn.waitForExistence(timeout: 3))
        renameMenuBtn.tap()
        let renameField = app.textFields["输入新名称"]
        XCTAssertTrue(renameField.waitForExistence(timeout: 3))
        // 点在原文件名末尾，避免从中间删除后留下第二个 .swift 后缀。
        renameField.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.5)).tap()
        renameField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "SharedWorkspace.swift".count))
        renameField.typeText("WorkspaceV1.swift")
        XCTAssertEqual(renameField.value as? String, "WorkspaceV1.swift")
        settle()
        capture("sw-02e-inline-rename", app: app)
        app.buttons["保存"].tap()
        let renamed = wsSheet.buttons.matching(NSPredicate(format: "label CONTAINS %@", "WorkspaceV1.swift")).firstMatch
        XCTAssertTrue(renamed.waitForExistence(timeout: 4))

        // 2. 切换列表视图
        let listToggle = app.buttons["切换为列表"]
        XCTAssertTrue(listToggle.waitForExistence(timeout: 3))
        listToggle.tap()
        settle()
        capture("sw-03-list-view", app: app)

        // 3. 展开全屏并测试搜索过滤
        let searchField = wsSheet.textFields["搜索当前目录文件"].firstMatch
        // 路径输入和重命名可能已将系统面板推到大档；否则从标题栏上滑展开。
        if !searchField.exists { wsSheet.staticTexts["工作区"].swipeUp() }
        XCTAssertTrue(searchField.waitForExistence(timeout: 4), "全屏模式应显示目录搜索栏")
        searchField.tap()
        searchField.typeText("spec")
        settle()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "spec.md")).firstMatch.exists)
        capture("sw-04-fullscreen-search", app: app)
        let clearSearch = wsSheet.buttons["清除搜索"]
        XCTAssertGreaterThanOrEqual(clearSearch.frame.height, 44)
        clearSearch.tap()
        XCTAssertTrue(renamed.waitForExistence(timeout: 4))

        // 3B. 2,500 文件大目录全屏分页加载（200 -> 400）与服务端秒搜第 2,488 项
        tapShortcut("下载")
        let gridToggleBtn = wsSheet.buttons["切换为网格"].firstMatch
        if gridToggleBtn.exists { gridToggleBtn.tap() }
        let fullTruncatedSearch = wsSheet.textFields["搜索当前目录全部文件"].firstMatch
        XCTAssertTrue(fullTruncatedSearch.waitForExistence(timeout: 4))
        XCTAssertTrue(wsSheet.staticTexts["200 / 2500"].waitForExistence(timeout: 4))
        let loadMoreBtn = wsSheet.buttons.matching(NSPredicate(format: "identifier == %@ OR label CONTAINS %@", "sw-load-more", "加载更多文件")).firstMatch
        let wsScroll = wsSheet.scrollViews["sw-entries-scroll"].firstMatch
        XCTAssertTrue(wsScroll.waitForExistence(timeout: 4))
        var swipeCount = 0
        while (!loadMoreBtn.exists || !loadMoreBtn.isHittable) && swipeCount < 28 {
            wsScroll.swipeUp(velocity: .fast)
            swipeCount += 1
        }
        XCTAssertTrue(loadMoreBtn.exists && loadMoreBtn.isHittable, "滑到底部后应看到加载更多文件按钮")
        XCTAssertGreaterThanOrEqual(loadMoreBtn.frame.height, 47.5)
        XCTAssertTrue(wsSheet.staticTexts["已显示 200 / 2500 项"].exists)
        settle()
        capture("sw-04b-massive-2500-page1-footer", app: app)

        loadMoreBtn.tap()
        XCTAssertTrue(wsSheet.staticTexts["400 / 2500"].waitForExistence(timeout: 4), "点击加载更多后计数应推进到 400 / 2500")
        XCTAssertTrue(wsSheet.buttons.matching(NSPredicate(format: "label CONTAINS %@", "build-0201.log")).firstMatch.waitForExistence(timeout: 4))
        settle()
        capture("sw-04c-massive-2500-page2-loaded", app: app)

        fullTruncatedSearch.tap()
        fullTruncatedSearch.typeText("build-2488")
        let deepMatch = wsSheet.buttons.matching(NSPredicate(format: "label CONTAINS %@", "build-2488.log")).firstMatch
        XCTAssertTrue(deepMatch.waitForExistence(timeout: 5), "服务端搜索应命中第 2,488 个文件 build-2488.log")
        settle()
        capture("sw-04d-massive-2500-remote-search", app: app)

        tapShortcut("当前会话")
        settle()

        // 4. 沉浸式图片预览 + 围绕此文件提问
        let imgRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "home-preview.png")).firstMatch
        XCTAssertTrue(imgRow.waitForExistence(timeout: 4))
        imgRow.tap()
        let quickAskTrigger = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "围绕此文件提问")).firstMatch
        XCTAssertTrue(quickAskTrigger.waitForExistence(timeout: 6), "图片预览底部应显示围绕此文件提问快捷栏")
        settle()
        capture("sw-05-image-preview", app: app)

        // 5. 展开快捷提问、点选快捷提示词并发送，验证背景回复横幅
        quickAskTrigger.tap()
        let chip = app.buttons["检查圆角与阴影"]
        XCTAssertTrue(chip.waitForExistence(timeout: 4))
        chip.tap()
        settle()
        capture("sw-06-quick-ask", app: app)
        app.buttons["发送"].tap()
        // 发送后会出现「已发给」轻提示，1.2s 后后台回复横幅到达并自动清除旧轻提示避免双重叠加
        let sentOrReplied = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "已发给", "已回复")
        ).firstMatch
        XCTAssertTrue(sentOrReplied.waitForExistence(timeout: 4), "发送快捷提问后应出现已发给提示或回复横幅")
        let repliedBanner = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "已回复")).firstMatch
        XCTAssertTrue(repliedBanner.waitForExistence(timeout: 3), "后台模拟回复横幅应出现")
        XCTAssertFalse(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "已发给")).firstMatch.exists,
            "回复横幅出现后应自动清除旧的已发给轻提示避免双重叠加"
        )
        capture("sw-07-quick-ask-sent-and-banner", app: app)

        // 6. 返回目录 → Markdown 预览
        app.buttons["返回目录"].tap()
        let specRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "spec.md")).firstMatch
        XCTAssertTrue(specRow.waitForExistence(timeout: 4))
        specRow.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "半屏轻扫")).firstMatch.waitForExistence(timeout: 5))
        settle()
        capture("sw-08-markdown-preview", app: app)

        // 7. 返回目录 → PDF 预览
        app.buttons["返回目录"].tap()
        let pdfRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "report.pdf")).firstMatch
        XCTAssertTrue(pdfRow.waitForExistence(timeout: 4))
        pdfRow.tap()
        XCTAssertTrue(app.buttons["返回目录"].waitForExistence(timeout: 4))
        settle()
        capture("sw-09-pdf-preview", app: app)

        // 8. 引用当前文件到聊天输入框并返回对话核对 @path
        let quoteBtn = app.buttons["引用"].firstMatch
        XCTAssertTrue(quoteBtn.waitForExistence(timeout: 4))
        quoteBtn.tap()
        settle()
        app.buttons["回对话"].tap()
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        let composerText = composer.value as? String ?? ""
        XCTAssertTrue(composerText.contains("report.pdf"), "输入框应包含 @ 引用路径，实际: \(composerText)")
        settle()
        capture("sw-10-quoted-in-composer", app: app)
    }

    func testSharedWorkspaceIPadSplitView() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launch("chat", arguments: ["--preview-shared-workspace", "--preview-reduce-motion"])
        defer { app.terminate() }

        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.windows.firstMatch.frame.width > app.windows.firstMatch.frame.height
        }, object: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [landscape], timeout: 5), .completed)

        let entryBtn = app.buttons["chat-shared-workspace"]
        XCTAssertTrue(entryBtn.waitForExistence(timeout: 8))
        entryBtn.tap()

        let wsTitle = app.staticTexts["工作区"]
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(wsTitle.waitForExistence(timeout: 5))
        XCTAssertTrue(composer.exists && composer.isHittable, "iPad 横屏分栏时聊天输入框应与工作区同时可见且可点击")
        XCTAssertLessThan(composer.frame.maxX, wsTitle.frame.minX + 40, "共享工作区应停靠在右侧分栏")
        settle()
        capture("sw-11-ipad-split-view", app: app)

        // 在右侧分栏打开图片预览，验证左侧对话与右侧预览并行工作
        let imgCard = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "home-preview.png")).firstMatch
        XCTAssertTrue(imgCard.waitForExistence(timeout: 5))
        imgCard.tap()
        XCTAssertTrue(app.buttons["返回目录"].waitForExistence(timeout: 5))
        XCTAssertTrue(composer.isHittable)
        settle()
        capture("sw-12-ipad-split-preview", app: app)
    }

    // FILE-SHARE-01: use the actual context menu and original-file transfer/UIActivityViewController.
    func testWorkspaceFileLongPressSharesAfterPreparingOriginal() {
        let app = launch("chat", arguments: ["--preview-shared-workspace", "--preview-reduce-motion"])
        defer { app.terminate() }
        let workspace = app.buttons["chat-shared-workspace"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 10))
        workspace.tap()
        let file = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "home-preview.png")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 8))
        file.press(forDuration: 0.8)
        let share = fileShareMenuItem("workspace-share-entry", in: app)
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        capture("file-share-workspace-menu", app: app)
        share.tap()
        assertNativeFileShare(in: app, captureName: "file-share-workspace-system-sheet")
    }

    // An offline, completed card opens the system share sheet without needing the file reader.
    func testDownloadedFileLongPressSharesOriginalOffline() {
        let app = launch("downloads", arguments: ["--preview-offline-downloads", "--preview-reduce-motion"])
        defer { app.terminate() }
        let file = app.buttons["download-card-offline-dashboard"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 8))
        file.press(forDuration: 0.8)
        let share = fileShareMenuItem("download-list-share", in: app)
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        let select = app.buttons["download-list-select"].firstMatch
        XCTAssertTrue(select.exists)
        capture("file-share-download-menu", app: app)
        select.tap()
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 5))
        app.buttons["退出多选"].firstMatch.tap()
        XCTAssertTrue(file.isHittable)
        file.press(forDuration: 0.8)
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        share.tap()
        XCTAssertTrue(app.buttons["download-list-share"].firstMatch.waitForNonExistence(timeout: 5),
                      "Tapping Share should close the download card menu")
        assertNativeFileShare(in: app, captureName: "file-share-download-system-sheet")
    }

    private func fileShareMenuItem(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@ OR label == %@", identifier, "分享", "Share")).firstMatch
    }

    private func assertNativeFileShare(in app: XCUIApplication, captureName: String) {
        // Match a system-only action rather than targeting or sending to an external application.
        let systemActions = ["Copy", "拷贝", "复制", "AirDrop", "隔空投送", "Save to Files", "存储到“文件”", "存储到文件"]
        let action = app.descendants(matching: .any).matching(NSPredicate(format: "label IN %@", systemActions)).firstMatch
        let presented = action.waitForExistence(timeout: 15)
        capture(captureName, app: app)
        if !presented {
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = "Share sheet accessibility hierarchy"
            hierarchy.lifetime = .keepAlways
            add(hierarchy)
        }
        XCTAssertTrue(presented, "Expected a native share sheet action after tapping Share")
    }

    func testWorkspaceFileNavigationAndDependenciesRegression() {
        let app = launch("chat", arguments: [
            "--preview-shared-workspace",
            "--preview-workspace-nav",
            "--preview-reduce-motion",
        ])
        defer { app.terminate() }

        func tapMarkdownLink(in root: XCUIElement, linkLabel: String, lineAnchor: String, fallbackDx: CGFloat) {
            let link = root.links.matching(NSPredicate(format: "label CONTAINS %@", linkLabel)).firstMatch
            if link.waitForExistence(timeout: 3), link.frame.width > 1, link.frame.height > 1 {
                if link.label.contains(lineAnchor) {
                    link.coordinate(withNormalizedOffset: CGVector(dx: fallbackDx, dy: 0.5)).tap()
                } else if link.isHittable {
                    link.tap()
                } else {
                    link.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                }
                return
            }
            let line = root.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", lineAnchor, linkLabel)
            ).firstMatch
            XCTAssertTrue(line.waitForExistence(timeout: 5), "应找到包含 \(linkLabel) 的 Markdown 链接行")
            line.coordinate(withNormalizedOffset: CGVector(dx: fallbackDx, dy: 0.5)).tap()
        }

        // Step 1: AGY 消息中的多种文件链接、file_reference 卡片与多文件目录分组胶囊 (outputs · 3 个文件)
        let groupPill = app.buttons["message-workspace-group"].firstMatch
        XCTAssertTrue(groupPill.waitForExistence(timeout: 10), "包含同目录多文件的 AGY 回复应展示目录分组胶囊")
        XCTAssertTrue(groupPill.label.contains("outputs"), "分组胶囊应指向 outputs 目录，实际: \(groupPill.label)")
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "已完成新版分析仪表盘")).firstMatch.waitForExistence(timeout: 5)
        )
        XCTAssertTrue(app.buttons["chat-file-open-workspace"].firstMatch.waitForExistence(timeout: 4))
        settle()
        capture("ws-nav-01-chat-agy-links", app: app)

        // Step 2: 点击聊天中的 dashboard.html 链接，直接打开 HTML 实时渲染预览与依赖状态条
        tapMarkdownLink(in: app, linkLabel: "dashboard.html", lineAnchor: "交互报告", fallbackDx: 0.72)
        let previewBack = app.buttons["sw-preview-back"].firstMatch
        if !previewBack.waitForExistence(timeout: 3) {
            let fallbackLine = app.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "交互报告", "dashboard.html")
            ).firstMatch
            if fallbackLine.exists {
                fallbackLine.coordinate(withNormalizedOffset: CGVector(dx: 0.76, dy: 0.5)).tap()
            }
        }
        XCTAssertTrue(previewBack.waitForExistence(timeout: 8), "点击聊天内 HTML 链接应直接打开工作区预览")
        let previewContainer = app.otherElements["orbis-bottom-sheet"].exists ? app.otherElements["orbis-bottom-sheet"].firstMatch : app
        XCTAssertTrue(previewContainer.staticTexts["dashboard.html"].waitForExistence(timeout: 5))
        let depsChip = previewContainer.buttons["sw-deps-chip"].firstMatch
        XCTAssertTrue(depsChip.waitForExistence(timeout: 6), "HTML 预览顶栏应展示本地依赖芯片")
        let hasFourDeps = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "依赖", "4"),
            object: depsChip
        )
        XCTAssertEqual(XCTWaiter().wait(for: [hasFourDeps], timeout: 5), .completed)
        XCTAssertTrue(
            previewContainer.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "含 1 个较大依赖")).firstMatch.waitForExistence(timeout: 5),
            "包含超限内联依赖时应展示较大依赖提示条"
        )
        XCTAssertTrue(previewContainer.buttons["sw-load-all-deps-inline"].firstMatch.waitForExistence(timeout: 4))
        XCTAssertTrue(previewContainer.webViews.firstMatch.waitForExistence(timeout: 6), "HTML 预览应挂载 WKWebView")
        // 等待 WKWebView 完成 ./styles.css 与 ./chart.png 加载并绘制完成
        Thread.sleep(forTimeInterval: 2.5)
        capture("ws-nav-02-html-live-preview", app: app)

        // Step 3: 点击依赖芯片展开本地依赖面板，核对各依赖状态并触发“下载文件及依赖”
        depsChip.tap()
        XCTAssertTrue(app.staticTexts["本地依赖"].waitForExistence(timeout: 5), "应打开本地依赖底部面板")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "styles.css")).firstMatch.waitForExistence(timeout: 4))
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "chart.png")).firstMatch.exists)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "missing-logo.svg")).firstMatch.exists)
        let downloadAllDepsBtn = app.buttons["sw-deps-download-all"].firstMatch
        XCTAssertTrue(downloadAllDepsBtn.waitForExistence(timeout: 4))
        XCTAssertTrue(downloadAllDepsBtn.label.contains("下载文件及依赖"), "实际: \(downloadAllDepsBtn.label)")
        settle()
        capture("ws-nav-03-html-dependencies", app: app)

        downloadAllDepsBtn.tap()
        Thread.sleep(forTimeInterval: 0.6)
        if app.staticTexts["本地依赖"].exists {
            let closeDeps = app.buttons["关闭"].firstMatch
            if closeDeps.exists && closeDeps.isHittable { closeDeps.tap() }
        }
        XCTAssertTrue(app.staticTexts["本地依赖"].waitForNonExistence(timeout: 4), "点击下载文件及依赖后应关闭依赖面板")

        // Step 4: 返回目录，核对已定位在 /Projects/orbis/outputs 并高亮目标文件
        XCTAssertTrue(previewBack.waitForExistence(timeout: 4))
        XCTAssertEqual(previewBack.label, "返回目录")
        previewBack.tap()
        let wsContainer = app.otherElements["orbis-bottom-sheet"].exists ? app.otherElements["orbis-bottom-sheet"].firstMatch : app
        XCTAssertTrue(wsContainer.staticTexts["工作区"].waitForExistence(timeout: 5))
        XCTAssertTrue(wsContainer.buttons["上一级目录"].waitForExistence(timeout: 4))
        let dashCard = wsContainer.buttons.matching(NSPredicate(format: "label CONTAINS %@", "dashboard.html")).firstMatch
        let walkthroughCard = wsContainer.buttons.matching(NSPredicate(format: "label CONTAINS %@", "walkthrough.md")).firstMatch
        let archiveCard = wsContainer.buttons.matching(NSPredicate(format: "label CONTAINS %@", "archive.zip")).firstMatch
        XCTAssertTrue(dashCard.waitForExistence(timeout: 5))
        XCTAssertTrue(archiveCard.waitForExistence(timeout: 4))
        XCTAssertTrue(walkthroughCard.waitForExistence(timeout: 4))
        settle()
        capture("ws-nav-04-dir-highlighted", app: app)

        // Step 5: 切换按最新修改排序，再进入多选并勾选 2 项核对批量底栏
        let sortToggle = wsContainer.buttons["sw-sort-toggle"].firstMatch
        XCTAssertTrue(sortToggle.waitForExistence(timeout: 4))
        sortToggle.tap()
        let sortedByModified = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", "按名称排序"),
            object: sortToggle
        )
        XCTAssertEqual(XCTWaiter().wait(for: [sortedByModified], timeout: 5), .completed)
        settle()
        XCTAssertTrue(dashCard.waitForExistence(timeout: 4))
        XCTAssertTrue(walkthroughCard.waitForExistence(timeout: 4))
        if archiveCard.exists {
            XCTAssertLessThan(dashCard.frame.minY, archiveCard.frame.minY, "按最新修改排序后 dashboard.html 应排在 archive.zip 之上")
        }

        let multiSelectBtn = wsContainer.buttons["sw-multiselect-toggle"].firstMatch
        XCTAssertTrue(multiSelectBtn.waitForExistence(timeout: 4))
        multiSelectBtn.tap()
        XCTAssertTrue(wsContainer.staticTexts["已选 0 项"].waitForExistence(timeout: 4))
        dashCard.tap()
        XCTAssertTrue(wsContainer.staticTexts["已选 1 项"].waitForExistence(timeout: 3))
        walkthroughCard.tap()
        XCTAssertTrue(wsContainer.staticTexts["已选 2 项"].waitForExistence(timeout: 3))
        let batchDownload = wsContainer.buttons["sw-batch-download"].firstMatch
        let batchReference = wsContainer.buttons["sw-batch-reference"].firstMatch
        XCTAssertTrue(batchDownload.waitForExistence(timeout: 3))
        XCTAssertTrue(batchReference.waitForExistence(timeout: 3))
        XCTAssertTrue(batchDownload.label.contains("下载 (2)"), "实际: \(batchDownload.label)")
        XCTAssertTrue(batchReference.label.contains("引用 (2)"), "实际: \(batchReference.label)")
        settle()
        capture("ws-nav-05-multiselect-batch", app: app)

        wsContainer.buttons["sw-cancel-multiselect"].firstMatch.tap()
        XCTAssertTrue(wsContainer.staticTexts["工作区"].waitForExistence(timeout: 4))

        // Step 6: 打开 walkthrough.md，验证 Markdown 本地图片渲染、依赖 (2) 芯片与同级切换器
        XCTAssertTrue(walkthroughCard.waitForExistence(timeout: 4))
        walkthroughCard.tap()
        XCTAssertTrue(
            wsContainer.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "工作区文件导航说明")).firstMatch.waitForExistence(timeout: 6),
            "应渲染 walkthrough.md 标题"
        )
        let localImageBtn = wsContainer.buttons.matching(NSPredicate(format: "label CONTAINS %@", "性能架构图")).firstMatch
        XCTAssertTrue(localImageBtn.waitForExistence(timeout: 6), "Markdown 相对路径本地图片 ./chart.png 应加载并渲染")
        XCTAssertFalse(wsContainer.staticTexts["文件缺失"].exists)
        let mdDepsChip = wsContainer.buttons["sw-deps-chip"].firstMatch
        XCTAssertTrue(mdDepsChip.waitForExistence(timeout: 5))
        let hasTwoDeps = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "依赖", "2"),
            object: mdDepsChip
        )
        XCTAssertEqual(XCTWaiter().wait(for: [hasTwoDeps], timeout: 5), .completed)
        XCTAssertTrue(wsContainer.buttons["sw-sibling-prev"].waitForExistence(timeout: 4))
        XCTAssertTrue(wsContainer.buttons["sw-sibling-next"].exists)
        Thread.sleep(forTimeInterval: 1.5)
        capture("ws-nav-06-markdown-local-image", app: app)

        // Step 7: 点击 walkthrough.md 内相对链接跳转 detail.md，核对返回上一文件栈并回退验证
        let relLinkCandidate = wsContainer.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "详细设计文档")).firstMatch
        if relLinkCandidate.exists && !relLinkCandidate.isHittable {
            let previewScroll = wsContainer.scrollViews.firstMatch
            if previewScroll.exists { previewScroll.swipeUp() }
            settle()
        }
        tapMarkdownLink(in: wsContainer, linkLabel: "详细设计文档", lineAnchor: "点击相对链接", fallbackDx: 0.82)
        let detailBody = wsContainer.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "你已通过 Markdown 相对链接")).firstMatch
        if !detailBody.waitForExistence(timeout: 3) {
            if relLinkCandidate.exists {
                relLinkCandidate.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).tap()
            }
        }
        XCTAssertTrue(detailBody.waitForExistence(timeout: 6), "点击 Markdown 相对链接应跳转至 detail.md")
        XCTAssertTrue(wsContainer.staticTexts["detail.md"].waitForExistence(timeout: 4))
        let backToPrevFile = wsContainer.buttons["sw-preview-back"].firstMatch
        XCTAssertTrue(backToPrevFile.waitForExistence(timeout: 4))
        XCTAssertEqual(backToPrevFile.label, "返回上一文件")
        settle()
        capture("ws-nav-07-markdown-relative-nav", app: app)

        // 回退到 walkthrough.md，再关闭工作区回到聊天页
        backToPrevFile.tap()
        XCTAssertTrue(
            wsContainer.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "工作区文件导航说明")).firstMatch.waitForExistence(timeout: 6),
            "点击返回上一文件应回退到 walkthrough.md"
        )
        XCTAssertEqual(wsContainer.buttons["sw-preview-back"].firstMatch.label, "返回目录")
        let backToChatBtn = wsContainer.buttons["回对话"].firstMatch
        if backToChatBtn.waitForExistence(timeout: 3) && backToChatBtn.isHittable {
            backToChatBtn.tap()
        } else {
            wsContainer.buttons["关闭"].firstMatch.tap()
        }
        XCTAssertTrue(app.buttons["sw-preview-back"].firstMatch.waitForNonExistence(timeout: 4))

        // Step 8: 回到聊天点击多文件目录分组胶囊 (outputs · 3 个文件)，直接打开 outputs 目录视图
        let pillInChat = app.buttons["message-workspace-group"].firstMatch
        XCTAssertTrue(pillInChat.waitForExistence(timeout: 6))
        pillInChat.tap()
        XCTAssertTrue(app.staticTexts["工作区"].waitForExistence(timeout: 6), "点击多文件分组胶囊应直接打开工作区目录")
        let reopenedWs = app.otherElements["orbis-bottom-sheet"].exists ? app.otherElements["orbis-bottom-sheet"].firstMatch : app
        XCTAssertTrue(reopenedWs.buttons.matching(NSPredicate(format: "label CONTAINS %@", "dashboard.html")).firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(reopenedWs.buttons["上一级目录"].waitForExistence(timeout: 4))
        XCTAssertFalse(reopenedWs.buttons["sw-preview-back"].exists, "点击目录分组胶囊不应打开单个文件预览")
        settle()
        capture("ws-nav-08-chat-group-pill", app: app)
    }

    func testOfflineDownloadsDependenciesAndExportRegression() {
        // Part 1: Workspace smart dependency buttons hide "加载全部依赖" and unlock Export once downloaded.
        let wsApp = launch("chat", arguments: [
            "--preview-shared-workspace",
            "--preview-workspace-nav",
            "--preview-reduce-motion",
        ])
        defer { wsApp.terminate() }

        let groupPill = wsApp.buttons["message-workspace-group"].firstMatch
        XCTAssertTrue(groupPill.waitForExistence(timeout: 10))

        let dashLink = wsApp.links.matching(NSPredicate(format: "label CONTAINS %@", "dashboard.html")).firstMatch
        if dashLink.waitForExistence(timeout: 3), dashLink.isHittable {
            dashLink.tap()
        } else {
            let line = wsApp.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "交互报告", "dashboard.html")
            ).firstMatch
            XCTAssertTrue(line.waitForExistence(timeout: 5))
            line.coordinate(withNormalizedOffset: CGVector(dx: 0.76, dy: 0.5)).tap()
        }

        let previewBack = wsApp.buttons["sw-preview-back"].firstMatch
        XCTAssertTrue(previewBack.waitForExistence(timeout: 8))
        let previewContainer = wsApp.otherElements["orbis-bottom-sheet"].exists ? wsApp.otherElements["orbis-bottom-sheet"].firstMatch : wsApp
        let depsChip = previewContainer.buttons["sw-deps-chip"].firstMatch
        XCTAssertTrue(depsChip.waitForExistence(timeout: 6))

        // Before download: large dependency is unloaded -> both "加载全部依赖" and "下载文件及依赖" are shown.
        depsChip.tap()
        XCTAssertTrue(wsApp.staticTexts["本地依赖"].waitForExistence(timeout: 5))
        let loadAllBtn = wsApp.buttons["sw-deps-load-all"].firstMatch
        let downloadAllBtn = wsApp.buttons["sw-deps-download-all"].firstMatch
        XCTAssertTrue(loadAllBtn.waitForExistence(timeout: 4), "存在未加载的大依赖时应展示「加载全部依赖」按钮")
        XCTAssertTrue(downloadAllBtn.waitForExistence(timeout: 4), "尚未全部下载时应展示「下载文件及依赖」按钮")
        XCTAssertFalse(wsApp.buttons["sw-deps-export-standalone-html"].exists)
        XCTAssertFalse(wsApp.buttons["sw-deps-export-zip"].exists)
        settle()
        capture("ws-deps-smart-before-download", app: wsApp)

        // Trigger download of dashboard.html + all existing dependencies, then wait for large-dep banner to clear.
        downloadAllBtn.tap()
        XCTAssertTrue(wsApp.staticTexts["本地依赖"].waitForNonExistence(timeout: 5))
        let largeDepBanner = previewContainer.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "含 1 个较大依赖")).firstMatch
        XCTAssertTrue(largeDepBanner.waitForNonExistence(timeout: 10), "全量下载完成后大依赖提示条应消失")

        // Reopen dependency sheet: "加载全部依赖" & "下载文件及依赖" are hidden; "已全部下载" & Export buttons appear.
        depsChip.tap()
        XCTAssertTrue(wsApp.staticTexts["本地依赖"].waitForExistence(timeout: 5))
        XCTAssertTrue(wsApp.descendants(matching: .any)["sw-deps-all-downloaded"].firstMatch.waitForExistence(timeout: 5), "全部下载完成后应展示「已全部下载」状态")
        XCTAssertTrue(wsApp.buttons["sw-deps-export-standalone-html"].firstMatch.waitForExistence(timeout: 4), "HTML 全部下载后应展示「导出单文件 HTML」")
        XCTAssertTrue(wsApp.buttons["sw-deps-export-zip"].firstMatch.waitForExistence(timeout: 4), "全部下载后应展示「打包分享 (.zip)」")
        XCTAssertFalse(wsApp.buttons["sw-deps-load-all"].exists, "全部下载完成后应隐藏「加载全部依赖」")
        XCTAssertFalse(wsApp.buttons["sw-deps-download-all"].exists, "全部下载完成后应隐藏「下载文件及依赖」")
        settle()
        capture("ws-deps-smart-after-download-export", app: wsApp)
        wsApp.terminate()

        // Part 2: 100% Offline Downloads reader (no Host) renders local HTML CSS/PNG, Markdown images/links, and Share/Export menu.
        let offlineApp = launch("downloads", arguments: [
            "--preview-offline-downloads",
            "--preview-reduce-motion",
        ])
        defer { offlineApp.terminate() }

        let dashboardCard = offlineApp.buttons["download-card-offline-dashboard"].firstMatch
        XCTAssertTrue(dashboardCard.waitForExistence(timeout: 8), "离线下载页应列出已下载的 dashboard.html")
        dashboardCard.tap()

        XCTAssertTrue(offlineApp.webViews.firstMatch.waitForExistence(timeout: 8), "离线 HTML 应在安全 WKWebView 中渲染")
        let shareExportMenu = offlineApp.buttons["download-share-export-menu"].firstMatch
        XCTAssertTrue(shareExportMenu.waitForExistence(timeout: 6), "含本地依赖的离线 HTML 顶栏应显示分享与导出菜单")
        Thread.sleep(forTimeInterval: 2.0)
        capture("offline-downloads-html-rendered", app: offlineApp)

        shareExportMenu.tap()
        XCTAssertTrue(offlineApp.buttons["导出单文件 HTML"].firstMatch.waitForExistence(timeout: 4), "HTML 导出菜单应提供「导出单文件 HTML」")
        XCTAssertTrue(offlineApp.buttons["打包分享 (.zip)"].firstMatch.exists, "HTML 导出菜单应提供「打包分享 (.zip)」")
        XCTAssertTrue(offlineApp.buttons["仅分享原文件"].firstMatch.exists, "HTML 导出菜单应提供「仅分享原文件」")
        settle()
        capture("offline-downloads-html-export-menu", app: offlineApp)

        // Dismiss menu cleanly and return to Downloads list.
        offlineApp.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.85)).tap()
        XCTAssertTrue(offlineApp.buttons["导出单文件 HTML"].firstMatch.waitForNonExistence(timeout: 4))
        offlineApp.buttons["返回"].firstMatch.tap()

        // Open downloaded walkthrough.md: verify offline local image, Markdown export menu (ZIP only), and relative link nav.
        let walkthroughCard = offlineApp.buttons["download-card-offline-walkthrough"].firstMatch
        XCTAssertTrue(walkthroughCard.waitForExistence(timeout: 5))
        walkthroughCard.tap()
        XCTAssertTrue(
            offlineApp.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "工作区文件导航说明")).firstMatch.waitForExistence(timeout: 6)
        )
        XCTAssertTrue(
            offlineApp.buttons.matching(NSPredicate(format: "label CONTAINS %@", "性能架构图")).firstMatch.waitForExistence(timeout: 6),
            "离线 Markdown 应从本地已下载文件渲染 ./chart.png"
        )
        XCTAssertFalse(offlineApp.staticTexts["未下载此关联文件"].exists)
        XCTAssertTrue(shareExportMenu.waitForExistence(timeout: 6), "含本地依赖的离线 Markdown 顶栏应显示分享与导出菜单")
        shareExportMenu.tap()
        XCTAssertTrue(offlineApp.buttons["打包分享 (.zip)"].firstMatch.waitForExistence(timeout: 4))
        XCTAssertTrue(offlineApp.buttons["仅分享原文件"].firstMatch.exists)
        XCTAssertFalse(offlineApp.buttons["导出单文件 HTML"].exists, "Markdown 导出菜单不应显示「导出单文件 HTML」")
        settle()
        capture("offline-downloads-markdown-export-menu", app: offlineApp)
        offlineApp.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.85)).tap()
        XCTAssertTrue(offlineApp.buttons["打包分享 (.zip)"].firstMatch.waitForNonExistence(timeout: 4))

        // Tap relative Markdown link ./detail.md -> opens detail.md in-place with back stack.
        let detailLink = offlineApp.links.matching(NSPredicate(format: "label CONTAINS %@", "详细设计文档")).firstMatch
        if detailLink.waitForExistence(timeout: 3), detailLink.isHittable {
            detailLink.tap()
        } else {
            let linkLine = offlineApp.staticTexts.matching(
                NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "点击相对链接", "详细设计文档")
            ).firstMatch
            XCTAssertTrue(linkLine.waitForExistence(timeout: 5))
            linkLine.coordinate(withNormalizedOffset: CGVector(dx: 0.84, dy: 0.5)).tap()
        }
        XCTAssertTrue(
            offlineApp.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "你已通过 Markdown 相对链接")).firstMatch.waitForExistence(timeout: 6),
            "点击离线 Markdown 相对链接应原位打开已下载的 detail.md"
        )
        let backPrev = offlineApp.buttons["返回上一文件"].firstMatch
        XCTAssertTrue(backPrev.waitForExistence(timeout: 4), "原位跳转后顶栏返回按钮应切换为「返回上一文件」")
        settle()
        capture("offline-downloads-markdown-relative-nav", app: offlineApp)

        backPrev.tap()
        XCTAssertTrue(
            offlineApp.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "工作区文件导航说明")).firstMatch.waitForExistence(timeout: 5)
        )
        offlineApp.buttons["返回"].firstMatch.tap()

        // Plain file with no dependencies keeps direct ShareLink without extra menu tap.
        let plainCard = offlineApp.buttons["download-card-offline-plain"].firstMatch
        if !plainCard.isHittable {
            offlineApp.scrollViews.firstMatch.swipeUp()
        }
        XCTAssertTrue(plainCard.waitForExistence(timeout: 5))
        plainCard.tap()
        XCTAssertTrue(offlineApp.buttons["分享"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(offlineApp.buttons["download-share-export-menu"].exists)
    }

    // BOT-CARD-01: a tap on the outer padding, not an approval button, selects the original worker.
    func testWorkbenchCardOpensOriginalSessionFromPadding() {
        let app = launch("home", dark: false, arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-reduce-motion"])
        defer { app.terminate() }
        let entry = app.buttons["orbis-bot-workbench-entry"]
        XCTAssertTrue(entry.waitForExistence(timeout: 8))
        entry.tap()
        let card = app.buttons["orbis-bot-item-dispatch-1"]
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["orbis-bot-open-session-dispatch-1"].exists)
        XCTAssertTrue(app.buttons["orbis-bot-decision-dock"].exists)
        settle()
        capture("workbench-card-before-tap", app: app)
        card.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5)).tap()
        let title = app.descendants(matching: .any)["chat-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        capture("workbench-card-original-session", app: app)
        XCTAssertTrue(title.label.contains("检查服务端连接状态"), title.label)
    }

    private func closeWorkbenchPreview(reduced: Bool = false) -> XCUIApplication {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-workbench-close"]
                         + (reduced ? ["--preview-reduce-motion"] : []))
        let entry = app.buttons["orbis-bot-workbench-entry"]
        XCTAssertTrue(entry.waitForExistence(timeout: 8))
        entry.tap()
        XCTAssertTrue(app.buttons["orbis-bot-item-dispatch-1"].waitForExistence(timeout: 5))
        settle()
        return app
    }

    private func dragCard(_ card: XCUIElement, fraction: CGFloat) {
        let start = card.coordinate(withNormalizedOffset: CGVector(dx: fraction > 0 ? 0.12 : 0.88, dy: 0.4))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: card.frame.width * fraction, dy: 0)))
    }

    // BOT-CARD-02: the horizontal pager must yield only leftward card drags.
    func testWorkbenchSwipeReboundConfirmationAndPaging() {
        let app = closeWorkbenchPreview()
        defer { app.terminate() }
        let task = app.buttons["orbis-bot-item-dispatch-1"]
        let watch = app.buttons["orbis-bot-item-dispatch-2"]
        let origin = task.frame.minX
        dragCard(task, fraction: -0.30)
        settle()
        XCTAssertEqual(task.frame.minX, origin, accuracy: 1)
        XCTAssertFalse(app.buttons["停止并关闭"].exists)
        dragCard(task, fraction: -0.59)
        XCTAssertTrue(app.buttons["停止并关闭"].waitForExistence(timeout: 4))
        capture("workbench-stop-confirmation", app: app)
        app.buttons["取消"].tap()
        XCTAssertTrue(task.waitForExistence(timeout: 4))
        dragCard(watch, fraction: -0.6)
        XCTAssertTrue(watch.waitForNonExistence(timeout: 4))
        XCTAssertTrue(task.exists)
        XCTAssertTrue(app.buttons["orbis-bot-decision-dock"].exists)
        if UIDevice.current.userInterfaceIdiom == .phone {
            task.press(forDuration: 0.8)
            XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
            dragCard(task, fraction: 0.72)
            XCTAssertTrue(app.buttons["orbis-bot-workbench-entry"].waitForExistence(timeout: 4))
            app.swipeLeft()
            XCTAssertTrue(task.waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["orbis-bot-workbench-return"].exists)
            XCTAssertFalse(app.buttons["关闭选中卡片"].exists)
            XCTAssertFalse(watch.exists)
        }
    }

    // BOT-CARD-03: no release tap after hold; even a tap over the inline action selects during multi-select.
    func testWorkbenchMixedSelectionCancelAndCommit() {
        let app = closeWorkbenchPreview(reduced: true)
        defer { app.terminate() }
        let task = app.buttons["orbis-bot-item-dispatch-1"]
        let watch = app.buttons["orbis-bot-item-dispatch-2"]
        let inline = app.buttons["取消跟踪"]
        XCTAssertTrue(inline.exists)
        let buttonCenter = inline.frame
        let origin = app.coordinate(withNormalizedOffset: .zero)
        task.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertFalse(inline.exists)
        origin.withOffset(CGVector(dx: buttonCenter.midX, dy: buttonCenter.midY)).tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].waitForExistence(timeout: 3))
        capture("workbench-mixed-selection", app: app)
        let close = app.buttons["关闭选中卡片"]
        close.tap()
        app.buttons["取消"].tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].waitForExistence(timeout: 3))
        XCTAssertTrue(task.exists && watch.exists)
        watch.tap()
        XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
        app.buttons["退出多选"].tap()
        XCTAssertTrue(inline.waitForExistence(timeout: 3))
        watch.press(forDuration: 0.8)
        task.tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].waitForExistence(timeout: 3))
        close.tap()
        app.buttons["停止并关闭"].tap()
        XCTAssertTrue(app.buttons["orbis-bot-workbench-return"].waitForExistence(timeout: 3))
        XCTAssertFalse(task.exists || watch.exists || close.exists)
        XCTAssertTrue(app.descendants(matching: .any)["orbis-bot-item-finished"].firstMatch.exists)
    }

    // BOT-CARD-04: the collapsed summary and the discovery row are not tasks, even when IDs collide.
    func testWorkbenchArchiveAndNoSessionAreIndependent() {
        let app = closeWorkbenchPreview()
        defer { app.terminate() }
        let list = app.scrollViews["orbis-bot-task-strip"].firstMatch
        let summary = app.descendants(matching: .any)["orbis-bot-settled-line"].firstMatch
        let finished = app.descendants(matching: .any)["orbis-bot-item-finished"].firstMatch
        list.swipeUp()
        XCTAssertTrue(summary.isHittable)
        dragCard(summary, fraction: -0.6)
        XCTAssertTrue(summary.exists)
        let discover = app.descendants(matching: .any)["orbis-bot-external-discover"].firstMatch
        discover.press(forDuration: 0.8)
        XCTAssertFalse(app.buttons["关闭选中卡片"].exists)
        summary.tap()
        list.swipeUp()
        let record = app.descendants(matching: .any)["orbis-bot-record-finished"].firstMatch
        let first = app.descendants(matching: .any)["orbis-bot-record-first"].firstMatch
        XCTAssertTrue(record.waitForExistence(timeout: 3))
        dragCard(record, fraction: -0.6)
        XCTAssertTrue(record.waitForNonExistence(timeout: 3))
        XCTAssertTrue(first.exists && finished.exists)
        capture("workbench-archive-keeps-expanded", app: app)
        dragCard(finished, fraction: -0.6)
        XCTAssertTrue(finished.waitForNonExistence(timeout: 3))
        XCTAssertTrue(first.exists && discover.exists)
    }

    // BOT-STARTUP-01: local-first Bot shell is interactive immediately without a blocking cover,
    // shows non-blocking loading skeleton while syncing, and transitions cleanly into chat.
    func testBotStartupHidesIntermediateScreens() {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-bot-startup", "--preview-slow-sync"])
        defer { app.terminate() }
        let cover = app.descendants(matching: .any)["bot-startup"].firstMatch
        let menu = app.buttons["bot-chat-menu"]
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 3))
        XCTAssertTrue(menu.isHittable)
        XCTAssertFalse(cover.exists)
        XCTAssertTrue(composer.waitForExistence(timeout: 12))
        XCTAssertTrue(menu.isHittable)
        XCTAssertTrue(app.staticTexts["正在同步对话…"].waitForNonExistence(timeout: 12))
    }

    func testBotChatHistoryDownloadsAndWorkspaceKeepDraft() {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-shared-workspace", "--preview-reduce-motion"])
        defer { app.terminate() }
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        let menu = app.buttons["bot-chat-menu"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["orbis-bot-workbench-entry"].isHittable)
        XCTAssertTrue(menu.isHittable)
        composer.tap(); composer.typeText("bot draft")
        menu.tap()
        XCTAssertTrue(app.buttons["orbis-bot-settings"].waitForExistence(timeout: 4))
        let history = app.buttons["bot-chat-history"]
        XCTAssertTrue(history.waitForExistence(timeout: 4))
        history.tap()
        let search = app.textFields["bot-history-search"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap(); search.typeText("Android")
        let match = app.buttons["bot-history-row-m1"]
        XCTAssertTrue(match.waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["bot-history-row-m3"].exists)
        match.tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 4))
        XCTAssertTrue((composer.value as? String)?.contains("bot draft") == true)
        capture("bot-history-located", app: app)
        menu.tap()
        let downloads = app.buttons["chat-downloads"]
        XCTAssertTrue(downloads.waitForExistence(timeout: 4)); downloads.tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 4))
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        XCTAssertTrue((composer.value as? String)?.contains("bot draft") == true)
        menu.tap()
        let workspace = app.buttons["orbis-bot-workspace-btn"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 4)); workspace.tap()
        XCTAssertTrue(app.staticTexts["工作区"].waitForExistence(timeout: 5))
        capture("bot-shared-workspace", app: app)
    }

    func testBotChatColdDownloadsAndWorkspaceKeepDraft() {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-bot-cold-failure",
                                             "--preview-shared-workspace", "--preview-reduce-motion"])
        defer { app.terminate() }
        let input = app.descendants(matching: .any)["orbis-bot-cold-input"].firstMatch
        let menu = app.buttons["bot-chat-menu"]
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap(); input.typeText("cold draft")
        XCTAssertTrue(menu.isHittable)
        menu.tap()
        XCTAssertFalse(app.buttons["bot-chat-history"].exists)
        let downloads = app.buttons["chat-downloads"]
        XCTAssertTrue(downloads.waitForExistence(timeout: 4)); downloads.tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 4))
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertTrue((input.value as? String)?.contains("cold draft") == true)
        menu.tap()
        let workspace = app.buttons["orbis-bot-workspace-btn"]
        XCTAssertTrue(waitUntilEnabled(workspace, timeout: 4)); workspace.tap()
        XCTAssertTrue(app.staticTexts["工作区"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["主目录"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["workspace-assign-bot-folder"].exists)
        capture("bot-cold-workspace", app: app)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["工作区"].waitForNonExistence(timeout: 4))
        XCTAssertTrue((input.value as? String)?.contains("cold draft") == true)
    }

    func testBotChatColdFailureDoesNotConsumeDraft() {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-bot-cold-failure", "--preview-reduce-motion"])
        defer { app.terminate() }
        let input = app.descendants(matching: .any)["orbis-bot-cold-input"].firstMatch
        let menu = app.buttons["bot-chat-menu"]
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        XCTAssertTrue(menu.isHittable)
        menu.tap()
        XCTAssertFalse(app.buttons["orbis-bot-workspace-btn"].exists)
        XCTAssertFalse(app.buttons["bot-chat-history"].exists)
        XCTAssertTrue(app.buttons["chat-downloads"].waitForExistence(timeout: 4))
        input.tap()
        XCTAssertTrue(app.buttons["chat-downloads"].waitForNonExistence(timeout: 4))
        input.tap(); input.typeText("check draft")
        let send = app.buttons["orbis-bot-cold-send"]
        XCTAssertTrue(waitUntilEnabled(send, timeout: 3)); send.tap()
        XCTAssertTrue(app.buttons["orbis-bot-wake-retry"].waitForExistence(timeout: 5))
        XCTAssertTrue((input.value as? String)?.contains("check draft") == true)
        XCTAssertTrue(send.isEnabled)
        capture("bot-cold-draft-recovery", app: app)
    }

    func testBotChatUploadPreviewAndSend() {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-upload-waiting", "--preview-reduce-motion"])
        defer { app.terminate() }
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        let preview = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "chat-attachment-preview-")).firstMatch
        XCTAssertTrue(preview.waitForExistence(timeout: 6)); preview.tap()
        let back = app.buttons["返回"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 4))
        XCTAssertFalse(app.staticTexts["此文件无法预览"].exists)
        capture("bot-staged-attachment", app: app)
        back.tap()
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        composer.tap(); composer.typeText("inspect upload")
        app.buttons["发送消息"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["inspect upload"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["移除附件 截图.png"].exists)
        XCTAssertFalse((composer.value as? String)?.contains("inspect upload") == true)
    }

    func testOrbisBotCardAndSettingsSheetInBothAppearances() {
        for dark in [false, true] {
            let suffix = dark ? "dark" : "light"
            let app = launch("home", dark: dark, arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-reduce-motion"])
            defer { app.terminate() }

            let drawerBtn = app.buttons["orbis-bot-drawer-btn"]
            XCTAssertTrue(drawerBtn.waitForExistence(timeout: 8), "Bot 单页模式下顶栏左侧应展示抽屉入口")
            XCTAssertFalse(app.buttons["root-tab-bot"].exists, "Bot 单页模式下应隐藏底部 Bot 标签栏")
            XCTAssertFalse(app.buttons["root-tab-chat"].exists, "Bot 模式下主导航应隐藏普通聊天入口")

            let entry = app.buttons["orbis-bot-workbench-entry"]
            let backToChat = app.buttons["orbis-bot-workbench-return"]
            XCTAssertTrue(entry.waitForExistence(timeout: 6))
            XCTAssertTrue(entry.isHittable)
            XCTAssertGreaterThanOrEqual(entry.frame.height, 44)
            XCTAssertFalse(backToChat.exists)
            // BOT-TOOLBAR-01：工作台与更多菜单同排，独立点击区域在菜单右侧。
            let menuBtn = app.buttons["bot-chat-menu"]
            XCTAssertTrue(menuBtn.isHittable)
            XCTAssertGreaterThanOrEqual(entry.frame.minX, menuBtn.frame.maxX)
            XCTAssertEqual(entry.frame.midY, menuBtn.frame.midY, accuracy: 1)
            // BOT-TOOLBAR-02：提醒角标不能改变圆形按钮尺寸或盖住点击区域。
            XCTAssertEqual(entry.frame.width, menuBtn.frame.width, accuracy: 1)
            XCTAssertEqual(entry.frame.height, menuBtn.frame.height, accuracy: 1)
            capture("orbis-bot-toolbar-\(suffix)", app: app)
            let drawer = app.descendants(matching: .any)["orbis-bot-drawer"].firstMatch
            if UIDevice.current.userInterfaceIdiom == .phone {
                // BOT-SWIPE-01: 同一右滑从工作台只回聊天，从聊天才打开 Bot 切换菜单。
                let window = app.windows.firstMatch
                let left = window.coordinate(withNormalizedOffset: CGVector(dx: 0.18, dy: 0.5))
                let right = window.coordinate(withNormalizedOffset: CGVector(dx: 0.84, dy: 0.5))
                app.swipeLeft()
                XCTAssertTrue(backToChat.waitForExistence(timeout: 4))
                settle()
                left.press(forDuration: 0.05, thenDragTo: right)
                XCTAssertTrue(entry.waitForExistence(timeout: 4))
                settle()
                XCTAssertFalse(drawer.exists)
                left.press(forDuration: 0.05, thenDragTo: right)
                XCTAssertTrue(drawer.waitForExistence(timeout: 4))
                XCTAssertTrue(app.buttons["orbis-bot-drawer-create"].waitForExistence(timeout: 4))
                capture("orbis-bot-swipe-menu-\(suffix)", app: app)
                drawer.swipeLeft()
                XCTAssertTrue(drawer.waitForNonExistence(timeout: 4))
                XCTAssertTrue(entry.waitForExistence(timeout: 4))
            }
            entry.tap()
            XCTAssertTrue(backToChat.waitForExistence(timeout: 4))
            XCTAssertGreaterThanOrEqual(backToChat.frame.height, 47.5)
            XCTAssertTrue(backToChat.isHittable)

            let dock = app.descendants(matching: .any)["orbis-bot-decision-dock"].firstMatch
            XCTAssertTrue(dock.waitForExistence(timeout: 5), "人工审批应在工作台内优先显示")
            XCTAssertTrue(app.descendants(matching: .any)["orbis-bot-settled-line"].firstMatch.exists)
            settle()
            capture("orbis-bot-workbench-\(suffix)", app: app)

            let collabMini = app.descendants(matching: .any)["orbis-bot-collab-mini-cg-preview-dag"].firstMatch
            XCTAssertTrue(collabMini.waitForExistence(timeout: 5), "协作组卡片应展示可点击的微缩拓扑带")
            collabMini.tap()
            let canvasSheet = app.descendants(matching: .any)["orbis-bot-collab-canvas-sheet"].firstMatch
            XCTAssertTrue(canvasSheet.waitForExistence(timeout: 5), "点击协作组微缩拓扑带应展开交互式拓扑画布")
            let iosNode = app.descendants(matching: .any)["orbis-bot-collab-node-ios"].firstMatch
            if iosNode.waitForExistence(timeout: 3) && iosNode.isHittable {
                iosNode.tap()
            }
            settle()
            capture("orbis-bot-collab-canvas-\(suffix)", app: app)
            let closeCanvas = app.buttons["orbis-bot-collab-canvas-close"].firstMatch
            if closeCanvas.waitForExistence(timeout: 3) && closeCanvas.isHittable {
                closeCanvas.tap()
            }
            XCTAssertTrue(canvasSheet.waitForNonExistence(timeout: 4))

            // 收起工作台，打开左侧抽屉验证唯一普通会话入口与返回闭环
            // 命中标题文字之外的上下边缘，避免只扩展布局框而点击仍只认文字。
            backToChat.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: dark ? 0.85 : 0.15)).tap()
            XCTAssertTrue(entry.waitForExistence(timeout: 4))
            drawerBtn.tap()
            XCTAssertTrue(drawer.waitForExistence(timeout: 5), "点击左上角按钮应展开 Bot 抽屉")
            let drawerSessions = app.buttons["orbis-bot-drawer-sessions"]
            XCTAssertTrue(drawerSessions.waitForExistence(timeout: 4), "抽屉底部应展示唯一的普通会话入口")
            settle()
            capture("orbis-bot-drawer-\(suffix)", app: app)

            drawerSessions.tap()
            XCTAssertTrue(app.staticTexts["普通会话"].waitForExistence(timeout: 5), "点击普通会话应进入独立普通会话页")
            settle()
            capture("orbis-bot-normal-sessions-\(suffix)", app: app)
            let backToBot = app.buttons.matching(NSPredicate(format: "label IN %@", ["返回", "Back"])).firstMatch
            XCTAssertTrue(backToBot.waitForExistence(timeout: 4), "普通会话页应提供返回 Bot 按钮")
            backToBot.tap()
            XCTAssertTrue(drawerBtn.waitForExistence(timeout: 5), "从普通会话返回后应回到 Bot 主对话页")

            XCTAssertTrue(menuBtn.waitForExistence(timeout: 4))
            menuBtn.tap()
            let settingsBtn = app.buttons["orbis-bot-settings"]
            XCTAssertTrue(settingsBtn.waitForExistence(timeout: 4))
            settingsBtn.tap()

            let sheet = app.descendants(matching: .any)["orbis-bot-settings-sheet"].firstMatch
            XCTAssertTrue(sheet.waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["orbis-bot-open-direct-sessions"].exists, "Bot 设置内不应再保留重复的底层直连会话入口")
            XCTAssertTrue(app.descendants(matching: .any)["orbis-bot-soul-editor"].firstMatch.waitForExistence(timeout: 4))
            settle()
            capture("orbis-bot-settings-\(suffix)", app: app)

            let resetBtn = app.buttons["orbis-bot-reset"]
            XCTAssertTrue(resetBtn.waitForExistence(timeout: 3))
            XCTAssertGreaterThanOrEqual(resetBtn.frame.height, 47.5)
            resetBtn.tap()
            let cancelReset = app.buttons.matching(NSPredicate(format: "label IN %@", ["取消", "Cancel"])).firstMatch
            if cancelReset.waitForExistence(timeout: 3) && cancelReset.isHittable {
                cancelReset.tap()
            } else {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
            }

            let saveBtn = app.buttons["orbis-bot-save"]
            XCTAssertTrue(saveBtn.waitForExistence(timeout: 3))
            XCTAssertGreaterThanOrEqual(saveBtn.frame.height, 47.5)
            saveBtn.tap()
            XCTAssertTrue(sheet.waitForNonExistence(timeout: 5), "保存设置后表单应自动关闭")

            // 从左侧抽屉进入全局设置，切换回普通模式并验证普通模式彻底移除 Bot 标签
            drawerBtn.tap()
            XCTAssertTrue(drawer.waitForExistence(timeout: 5))
            let drawerSettings = app.buttons["orbis-bot-drawer-settings"]
            XCTAssertTrue(drawerSettings.waitForExistence(timeout: 4))
            drawerSettings.tap()
            let classicModeBtn = app.buttons["orbis-app-mode-classic"]
            XCTAssertTrue(classicModeBtn.waitForExistence(timeout: 5))
            XCTAssertGreaterThanOrEqual(classicModeBtn.frame.height, 47.5)
            classicModeBtn.tap()
            XCTAssertTrue(app.buttons["root-tab-chat"].waitForExistence(timeout: 5), "切换到普通模式后应恢复多会话聊天主标签")
            XCTAssertFalse(app.buttons["root-tab-bot"].exists, "普通模式下应彻底移除 Bot 标签")
            settle()
            capture("orbis-normal-mode-no-bot-\(suffix)", app: app)
        }
    }

    func testBotSidebarLayoutScenarios() {
        let scenarios: [(String, Bool, [String])] = [
            ("light", false, ["--preview-reset-design", "--preview-host-bot", "--preview-bot-sidebar", "--preview-reduce-motion"]),
            ("dark", true, ["--preview-reset-design", "--preview-host-bot", "--preview-bot-sidebar", "--preview-reduce-motion"]),
            ("long-light", false, ["--preview-reset-design", "--preview-host-bot", "--preview-bot-sidebar-long", "--preview-reduce-motion"]),
        ]
        for (name, dark, args) in scenarios {
            let app = launch("home", dark: dark, arguments: args)
            defer { app.terminate() }

            let drawerBtn = app.buttons["orbis-bot-drawer-btn"]
            XCTAssertTrue(drawerBtn.waitForExistence(timeout: 8))
            if name == "light" || name == "dark" { settle(); capture("icon-bot-topbar-\(name)", app: app) }
            drawerBtn.tap()

            let drawer = app.descendants(matching: .any)["orbis-bot-drawer"].firstMatch
            XCTAssertTrue(drawer.waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["orbis-bot-drawer-create"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["orbis-bot-drawer-item-default"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["orbis-bot-drawer-item-reviewer"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["orbis-bot-drawer-sessions"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["orbis-bot-drawer-providers"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["orbis-bot-drawer-settings"].waitForExistence(timeout: 4))

            // Footer must stay within screen bounds and never be pushed off-screen even on long lists.
            let settingsFrame = app.buttons["orbis-bot-drawer-settings"].frame
            XCTAssertGreaterThanOrEqual(settingsFrame.height, 44)
            XCTAssertLessThanOrEqual(settingsFrame.maxY, app.windows.firstMatch.frame.maxY)

            settle()
            capture("bot-sidebar-\(name)", app: app)

            if name == "long-light" {
                drawer.swipeUp()
                settle()
                capture("bot-sidebar-long-scrolled", app: app)
            }
        }
    }

    func testResourceManagerTabsSortingAndConfirmationsInBothAppearances() {
        for dark in [false, true] {
            let suffix = dark ? "dark" : "light"
            let app = launch("status", dark: dark, arguments: ["--preview-reset-design", "--preview-host-resources", "--preview-reduce-motion"])
            defer { app.terminate() }

            let settings = app.descendants(matching: .any)["settings-page"].firstMatch
            XCTAssertTrue(settings.waitForExistence(timeout: 8))
            let entry = app.buttons["settings-resources"]
            for _ in 0..<6 where !entry.isHittable { settings.swipeUp() }
            XCTAssertTrue(entry.waitForExistence(timeout: 5))
            XCTAssertGreaterThanOrEqual(entry.frame.height, 47.5)
            entry.tap()

            XCTAssertTrue(app.staticTexts["内存与 CPU (Footprint)"].waitForExistence(timeout: 6))
            XCTAssertTrue(app.staticTexts["电脑服务核心"].exists)
            let scroll = app.scrollViews.firstMatch
            XCTAssertTrue(scroll.waitForExistence(timeout: 4))
            let codexRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Codex CLI")).firstMatch
            let piRow = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS %@", "Pi", "1 个会话")).firstMatch
            XCTAssertTrue(codexRow.waitForExistence(timeout: 5))
            XCTAssertTrue(piRow.exists)
            XCTAssertLessThan(codexRow.frame.minY, piRow.frame.minY, "按内存排序时 Codex CLI 应在 Pi 之上")
            settle()
            capture("resources-overview-\(suffix)", app: app)

            let cpuSort = app.buttons["CPU"].firstMatch
            XCTAssertTrue(cpuSort.waitForExistence(timeout: 3))
            XCTAssertGreaterThanOrEqual(cpuSort.frame.height, 47.5)
            cpuSort.tap()
            settle()
            XCTAssertLessThan(piRow.frame.minY, codexRow.frame.minY, "按 CPU 排序时 Pi 应在 Codex CLI 之上")

            app.buttons["名称"].firstMatch.tap()
            settle()
            XCTAssertLessThan(codexRow.frame.minY, piRow.frame.minY, "按名称排序时 Codex CLI 应在 Pi 之上")

            let hostSelfBtn = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "电脑端服务")).firstMatch
            for _ in 0..<6 where !hostSelfBtn.isHittable { scroll.swipeUp() }
            XCTAssertTrue(hostSelfBtn.exists)
            hostSelfBtn.tap()
            let uiSlice = app.staticTexts["桌面界面 (PID 1001)"].firstMatch
            for _ in 0..<3 where !uiSlice.isHittable { scroll.swipeUp() }
            XCTAssertTrue(uiSlice.waitForExistence(timeout: 4))
            XCTAssertTrue(app.staticTexts["服务核心 (PID 1002)"].exists)

            let procTab = app.buttons["进程 2"].firstMatch
            for _ in 0..<6 where !procTab.isHittable { scroll.swipeDown() }
            XCTAssertTrue(procTab.waitForExistence(timeout: 4))
            XCTAssertGreaterThanOrEqual(procTab.frame.height, 47.5)
            procTab.tap()
            XCTAssertTrue(app.staticTexts["受管进程 (2)"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "vite dev", "3101")).firstMatch.waitForExistence(timeout: 3))
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "orphan worker", "3102")).firstMatch.exists)
            settle()
            capture("resources-processes-\(suffix)", app: app)

            app.buttons["全选"].firstMatch.tap()
            let batchBtn = app.buttons["结束已选 (2)"].firstMatch
            XCTAssertTrue(batchBtn.waitForExistence(timeout: 4))
            batchBtn.tap()
            let batchAlert = app.alerts["结束已选的 2 个进程？"]
            XCTAssertTrue(batchAlert.waitForExistence(timeout: 4))
            settle()
            let cancelBatch = batchAlert.buttons.matching(NSPredicate(format: "label IN %@", ["取消", "Cancel"])).firstMatch
            if cancelBatch.exists {
                cancelBatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            }
            XCTAssertTrue(batchAlert.waitForNonExistence(timeout: 4))

            let orphanBtn = app.buttons["清理孤儿 (1)"].firstMatch
            XCTAssertTrue(orphanBtn.waitForExistence(timeout: 4))
            orphanBtn.tap()
            let orphanAlert = app.alerts["清理 1 个孤儿进程？"]
            XCTAssertTrue(orphanAlert.waitForExistence(timeout: 4))
            settle()
            let confirmOrphan = orphanAlert.buttons["确认结束"].firstMatch
            XCTAssertTrue(confirmOrphan.waitForExistence(timeout: 3))
            confirmOrphan.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            XCTAssertTrue(orphanAlert.waitForNonExistence(timeout: 4))
            XCTAssertTrue(orphanBtn.waitForNonExistence(timeout: 5), "确认清理孤儿后按钮应消失")
            XCTAssertTrue(app.buttons["进程 1"].waitForExistence(timeout: 5))
        }
    }

    func testAgentExtensionsSheetOpensTogglesAndResyncsInBothAppearances() {
        // 设置页已移除 Agent 分组；扩展只能在预览开启且 Host 声明能力时从 Agent 页进入。
        let prod = launch("status", arguments: ["--preview-reduce-motion"])
        XCTAssertTrue(prod.buttons["settings-connection"].waitForExistence(timeout: 8))
        XCTAssertTrue(prod.buttons["settings-resources"].exists)
        XCTAssertFalse(prod.buttons["settings-open-agent"].exists)
        XCTAssertFalse(prod.buttons["settings-open-extensions"].exists)
        prod.buttons["root-tab-providers"].tap()
        XCTAssertTrue(prod.descendants(matching: .any)["provider-dial-area"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(prod.buttons["provider-open-extensions"].exists)
        prod.terminate()

        let legacy = launch("providers", arguments: ["--preview-agent-extensions-ui", "--preview-reduce-motion"])
        XCTAssertTrue(legacy.descendants(matching: .any)["provider-dial-area"].firstMatch.waitForExistence(timeout: 8))
        XCTAssertFalse(legacy.buttons["provider-open-extensions"].exists, "旧 Host 未协商扩展能力时不应提供无法使用的入口")
        capture("extensions-legacy-host", app: legacy)
        legacy.terminate()

        for dark in [false, true] {
            let suffix = dark ? "dark" : "light"
            let app = launch("providers", dark: dark, arguments: ["--preview-reset-design", "--preview-agent-extensions", "--preview-reduce-motion"])
            let open = app.buttons["provider-open-extensions"]
            XCTAssertTrue(open.waitForExistence(timeout: 8))
            XCTAssertGreaterThanOrEqual(open.frame.height, 47.5)
            XCTAssertGreaterThanOrEqual(open.frame.width, 47.5)
            open.tap()

            XCTAssertFalse(app.staticTexts["新建、编辑与导入请在电脑上的 Orbis 中操作"].exists)
            XCTAssertTrue(app.buttons["extensions-info"].waitForExistence(timeout: 5))
            for idx in 0..<3 {
                let tab = app.buttons["extensions-tab-\(idx)"]
                XCTAssertTrue(tab.exists)
                XCTAssertGreaterThanOrEqual(tab.frame.height, 47.5)
            }
            XCTAssertTrue(app.staticTexts["GitHub MCP"].waitForExistence(timeout: 5))
            XCTAssertFalse(app.staticTexts["Codex Node REPL"].exists, "默认应仅展示用户第三方导入扩展，隐藏自带项")
            XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "ghp_")).firstMatch.exists)
            let builtinFilter = app.buttons["extensions-filter-builtin"]
            XCTAssertTrue(builtinFilter.exists)
            XCTAssertGreaterThanOrEqual(builtinFilter.frame.height, 47.5)
            XCTAssertFalse(builtinFilter.isSelected)
            let resync = app.buttons["extensions-resync"]
            XCTAssertTrue(resync.exists)
            capture("extensions-mcp-\(suffix)", app: app)

            builtinFilter.tap()
            XCTAssertTrue(app.staticTexts["Codex Node REPL"].waitForExistence(timeout: 3))
            XCTAssertTrue(app.staticTexts["Agent 自带"].exists)
            builtinFilter.tap()
            XCTAssertTrue(app.staticTexts["Codex Node REPL"].waitForNonExistence(timeout: 3))

            // Mode A: expand card header to reveal metadata & 1-col Agent toggle list
            let githubHeader = app.buttons["mobile-mcp-github-header"]
            XCTAssertTrue(githubHeader.waitForExistence(timeout: 3))
            githubHeader.tap()
            XCTAssertTrue(app.staticTexts["ENV: GITHUB_PERSONAL_ACCESS_TOKEN"].waitForExistence(timeout: 3))
            let mcpDeepSeek = app.buttons["mobile-mcp-github-chip-dsh"]
            XCTAssertTrue(mcpDeepSeek.waitForExistence(timeout: 3))
            XCTAssertGreaterThanOrEqual(mcpDeepSeek.frame.height, 47.5)
            XCTAssertFalse(mcpDeepSeek.isSelected)
            mcpDeepSeek.tap()
            let mcpSelected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isSelected == true"), object: mcpDeepSeek)
            XCTAssertEqual(XCTWaiter.wait(for: [mcpSelected], timeout: 4), .completed)
            capture("extensions-mcp-expanded-\(suffix)", app: app)

            // Mode B: select single Agent (opencode) on Skill tab for direct 1-tap toggle
            app.buttons["extensions-tab-1"].tap()
            XCTAssertTrue(app.staticTexts["Orbis Release"].waitForExistence(timeout: 4))
            capture("extensions-skill-\(suffix)", app: app)

            let openCodeFilter = app.buttons["extensions-filter-agent-opencode"]
            XCTAssertTrue(openCodeFilter.waitForExistence(timeout: 3))
            openCodeFilter.tap()
            XCTAssertTrue(app.descendants(matching: .any)["extensions-single-agent-banner"].firstMatch.waitForExistence(timeout: 3))
            let skillOpenCode = app.buttons["mobile-skill-orbis-release-chip-opencode"]
            XCTAssertTrue(skillOpenCode.waitForExistence(timeout: 3))
            XCTAssertGreaterThanOrEqual(skillOpenCode.frame.height, 47.5)
            XCTAssertFalse(skillOpenCode.isSelected)
            skillOpenCode.tap()
            let skillSelected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isSelected == true"), object: skillOpenCode)
            XCTAssertEqual(XCTWaiter.wait(for: [skillSelected], timeout: 4), .completed)
            capture("extensions-skill-single-agent-\(suffix)", app: app)
            app.buttons["extensions-filter-all"].tap()

            app.buttons["extensions-tab-2"].tap()
            XCTAssertTrue(app.staticTexts["Browser Helper"].waitForExistence(timeout: 4))
            XCTAssertFalse(app.staticTexts["Skill Creator"].exists, "未纳管标签默认隐藏 Agent 自带技能")
            XCTAssertTrue(app.staticTexts["电脑端管理"].exists)
            capture("extensions-unmanaged-\(suffix)", app: app)

            resync.tap()
            XCTAssertTrue(app.staticTexts["extensions-notice"].waitForExistence(timeout: 4))
            XCTAssertEqual(app.staticTexts["extensions-notice"].label, "已重新同步 2 项扩展配置")
            XCTAssertTrue(resync.waitForNonExistence(timeout: 4))
            app.terminate()
        }

        let dial = launch("providers", arguments: ["--preview-agent-enablement", "--preview-agent-extensions", "--preview-reduce-motion"])
        let dialEntry = dial.buttons["provider-open-extensions"]
        XCTAssertTrue(dialEntry.waitForExistence(timeout: 8))
        XCTAssertGreaterThanOrEqual(dialEntry.frame.height, 47.5)
        XCTAssertGreaterThanOrEqual(dialEntry.frame.width, 47.5)
        dialEntry.tap()
        XCTAssertTrue(dial.staticTexts["GitHub MCP"].waitForExistence(timeout: 5))
        capture("extensions-from-provider-dial", app: dial)
        dial.terminate()
    }

    func testActionFeedbackKeepsTargetsAndCancelsWithoutDispatchInAllAppearances() {
        for dark in [false, true] {
            for reduced in [false, true] {
                let app = launch("feedback", dark: dark, arguments: reduced ? ["--preview-reduce-motion"] : [])
                let count = app.staticTexts["feedback-count"]
                XCTAssertTrue(count.waitForExistence(timeout: 5))
                let gear = app.buttons["设置"]
                let frame = gear.frame
                let origin = gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                origin.press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: 0, dy: 140)))
                XCTAssertEqual(count.label, "0")
                XCTAssertEqual(frame, gear.frame)
                for (index, label) in ["设置", "历史", "刷新", "下载"].enumerated() {
                    app.buttons[label].tap()
                    XCTAssertEqual(count.label, String(index + 1))
                }
                gear.tap(); gear.tap()
                XCTAssertEqual(count.label, "6")
                XCTAssertEqual(frame, gear.frame)
                app.buttons["禁用按钮"].tap()
                XCTAssertFalse(gear.isEnabled)
                capture("quiet-feedback-\(dark ? "dark" : "light")-\(reduced ? "reduced" : "normal")", app: app)
                app.terminate()
            }
        }
    }

    func testBackgroundTasksStayVisibleWhileMainComposerIsIdleAndCannotBeClosed() {
        for dark in [false, true] {
            let app = launch("home", dark: dark, arguments: ["--preview-background-tasks", "--preview-reduce-motion"])
            let card = app.buttons["home-runtime-preview-codex"]
            XCTAssertTrue(card.waitForExistence(timeout: 8))
            XCTAssertTrue(app.staticTexts["2 个子代理运行中"].exists)
            card.swipeLeft()
            XCTAssertTrue(card.exists)
            XCTAssertFalse(app.buttons["关闭选中会话"].exists)
            XCTAssertTrue(app.staticTexts["后台任务尚未结束，暂不能关闭会话。"].waitForExistence(timeout: 3))
            app.buttons["关闭错误提示"].tap()
            XCTAssertTrue(app.buttons["关闭错误提示"].waitForNonExistence(timeout: 3))
            card.tap()
            let toggle = app.buttons["background-tasks-toggle"]
            XCTAssertTrue(toggle.waitForExistence(timeout: 5))
            // S33 / SC52: native-independent subagent labels reuse the same disclosure and rows.
            XCTAssertTrue(toggle.label.contains("子代理 2 项"))
            toggle.tap()
            XCTAssertTrue(app.staticTexts["工作中"].firstMatch.exists)
            XCTAssertTrue(app.descendants(matching: .any)["background-task-review"].exists)
            XCTAssertTrue(app.descendants(matching: .any)["background-task-tests"].exists)
            XCTAssertFalse(app.buttons["停止生成"].exists)
            let input = app.descendants(matching: .any)["chat-composer"].firstMatch
            XCTAssertTrue(input.waitForExistence(timeout: 3))
            input.tap(); input.typeText("background draft")
            toggle.tap(); toggle.tap()
            XCTAssertEqual(input.value as? String, "background draft")
            capture("background-tasks-\(dark ? "dark" : "light")", app: app)
            app.terminate()
        }
    }

    // SC82: a partial inventory of completed tasks must still allow selection and
    // swipe feedback; mixed close leaves the blocked card selected and closes only Pi.
    func testHomeSubagentCardsRemainSelectableAndBlockedSwipesExplainWhy() {
        let app = launch("home", arguments: ["--preview-background-tasks", "--preview-background-incomplete", "--preview-reduce-motion"])
        let card = app.buttons["home-runtime-preview-codex"]
        let pi = app.buttons["home-runtime-preview-pi"]
        XCTAssertTrue(card.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["子代理 2 项，清单不完整"].waitForExistence(timeout: 3))
        let originalFrame = card.frame
        let start = card.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -originalFrame.width * 0.30, dy: 0)))
        XCTAssertFalse(app.staticTexts["后台任务清单不完整，暂不能关闭会话。"].exists)
        waitForX(card, originalFrame.minX, operation: "short blocked swipe")
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -originalFrame.width * 0.6, dy: 0)))
        XCTAssertTrue(app.staticTexts["后台任务清单不完整，暂不能关闭会话。"].waitForExistence(timeout: 3))
        XCTAssertTrue(card.exists)
        waitForX(card, originalFrame.minX, operation: "blocked swipe rebound")
        XCTAssertFalse(app.descendants(matching: .any)["chat-composer"].firstMatch.exists)
        capture("home-subagent-blocked-swipe", app: app)
        app.buttons["关闭错误提示"].tap()
        XCTAssertTrue(app.buttons["关闭错误提示"].waitForNonExistence(timeout: 3))

        card.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertTrue(card.isSelected)
        XCTAssertEqual(card.frame, originalFrame)
        // Accessibility text can remain present underneath an opaque selection fill.
        // Check rendered title pixels so an empty-looking selected card cannot pass.
        XCTAssertGreaterThan(inkPixels(app.staticTexts["对齐移动端的使用体验"].firstMatch), 100)
        pi.tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].waitForExistence(timeout: 3))
        app.buttons["关闭选中会话"].tap()
        XCTAssertTrue(pi.waitForNonExistence(timeout: 5))
        XCTAssertTrue(card.exists)
        XCTAssertTrue(card.isSelected)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["后台任务清单不完整，暂不能关闭会话。"].exists)
        XCTAssertGreaterThan(inkPixels(app.staticTexts["对齐移动端的使用体验"].firstMatch), 100)
        capture("home-subagent-mixed-close-retains-selection", app: app)
        app.buttons["关闭错误提示"].tap()
        XCTAssertTrue(app.buttons["关闭错误提示"].waitForNonExistence(timeout: 3))
        app.buttons["退出多选"].tap()
        card.tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 5))
    }

    private func waitForX(_ element: XCUIElement, _ x: CGFloat, operation: String) {
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in abs(element.frame.minX - x) <= 1 }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 3), .completed, operation)
    }

    // S34–38 / SC54–59: exercise the production root controls and local-only
    // choices in a synthetic computer fixture. A selection alone must not apply a protocol.
    func testDesignAlignmentRootDraftAndExplicitProtocolChoice() {
        let app = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design"])
        let newSession = app.buttons["home-new-session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 8))
        capture("design-home-mist", app: app)
        for tab in ["chat", "providers", "settings"] {
            XCTAssertGreaterThanOrEqual(app.buttons["root-tab-" + tab].frame.height, 48)
        }
        newSession.tap()
        let draft = app.descendants(matching: .any)["draft-message"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 4))
        draft.tap(); draft.typeText("核对设计草稿")
        capture("design-local-draft", app: app)
        // Mounted dial/settings roots must not push the home header out of the
        // keyboard-reduced viewport while a local draft is being edited.
        XCTAssertTrue(newSession.isHittable)
        XCTAssertGreaterThanOrEqual(newSession.frame.minY, 0)
        newSession.tap()
        XCTAssertTrue(draft.waitForNonExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["草稿已保留"].waitForExistence(timeout: 3))
        newSession.tap()
        XCTAssertTrue(draft.waitForExistence(timeout: 3))
        XCTAssertEqual(draft.value as? String, "核对设计草稿")
        newSession.tap()
        XCTAssertTrue(draft.waitForNonExistence(timeout: 3))
        app.buttons["root-tab-providers"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "provider-action-")).firstMatch.waitForExistence(timeout: 5))
        capture("design-provider-dial", app: app)
        app.buttons["root-tab-settings"].tap()
        let settings = app.descendants(matching: .any)["settings-page"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["连接"].waitForExistence(timeout: 3))
        capture("design-settings-connection", app: app)
        let sage = app.buttons["appearance-sage"]
        for _ in 0..<6 where !sage.isHittable { settings.swipeUp() }
        XCTAssertTrue(sage.isHittable); sage.tap()
        let dark = app.buttons["appearance-dark"]
        XCTAssertTrue(dark.isHittable); dark.tap()
        XCTAssertTrue(dark.isSelected)
        capture("design-settings-sage-dark", app: app)
        app.buttons["root-tab-chat"].tap()
        XCTAssertTrue(newSession.waitForExistence(timeout: 3))
        capture("design-home-sage-dark", app: app)
        app.buttons["打开会话目录"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["drawer-session-list"].waitForExistence(timeout: 3))
        capture("design-directory-tree-sage-dark", app: app)
    }

    // SC54 / SC59: tablet keeps a 320pt directory and limits the reading surface
    // to 720pt in a wide window; the same roots remain usable with a draft keyboard.
    func testDesignAlignmentTabletPersistentDirectoryAndReadingWidth() {
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design"])
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        XCUIDevice.shared.orientation = .landscapeLeft
        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.windows.firstMatch.frame.width > app.windows.firstMatch.frame.height
        }, object: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [landscape], timeout: 5), .completed)
        let directory = app.descendants(matching: .any)["persistent-session-directory"].firstMatch
        XCTAssertTrue(directory.waitForExistence(timeout: 8))
        XCTAssertEqual(directory.frame.width, 320, accuracy: 1)
        let list = app.scrollViews["home-session-list"]
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(list.frame.width, 720.5)
        capture("design-tablet-home-landscape", app: app)
        let newSession = app.buttons["home-new-session"]
        newSession.tap()
        let draft = app.descendants(matching: .any)["draft-message"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 4))
        draft.tap(); draft.typeText("平板草稿")
        XCTAssertTrue(newSession.isHittable)
        XCTAssertTrue(directory.exists)
        capture("design-tablet-draft-keyboard", app: app)
        newSession.tap()
        XCTAssertTrue(draft.waitForNonExistence(timeout: 4))
        app.buttons["root-tab-settings"].tap()
        XCTAssertTrue(app.buttons["settings-protocol"].waitForExistence(timeout: 4))
        XCTAssertTrue(directory.exists)
        capture("design-tablet-settings-landscape", app: app)
        app.buttons["root-tab-chat"].tap()
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 3)); card.tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 4))
        directory.buttons["新建会话"].firstMatch.tap()
        XCTAssertTrue(draft.waitForExistence(timeout: 4))
        XCTAssertTrue(newSession.isHittable)
        XCTAssertTrue(app.buttons["draft-directory"].label.contains("/Projects/orbis"))
        newSession.tap()
        XCTAssertTrue(draft.waitForNonExistence(timeout: 3)); card.tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 4))
        directory.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "筛选会话：")).firstMatch.tap()
        app.buttons["设置"].firstMatch.tap()
        XCTAssertTrue(app.buttons["provider-action-official"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["root-tab-providers"].isSelected)
        capture("design-tablet-detail-to-provider-root", app: app)
    }

    // FOLD-01: the session directory and primary surface must stay on opposite
    // sides of the active Duo division in landscape, and the draft input must remain usable.
    func testIPhoneDuoFoldDivisionKeepsDirectoryAndDraftUsable() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design"])
        let window = app.windows.firstMatch
        let directory = app.descendants(matching: .any)["persistent-session-directory"].firstMatch
        let list = app.scrollViews["home-session-list"]
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            window.frame.width > window.frame.height
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 5), .completed)
        XCTAssertGreaterThan(window.frame.width, 600, "Duo must be testing its inner dual-screen canvas")
        XCTAssertTrue(directory.waitForExistence(timeout: 5))
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        let horizontalGap = list.frame.minX - directory.frame.maxX
        let verticalGap = list.frame.minY - directory.frame.maxY
        XCTAssertTrue(horizontalGap > 0 || verticalGap > 0,
                      "The system split arrangement must keep the panes clear of the Duo division")

        let newSession = app.buttons["home-new-session"]
        XCTAssertTrue(newSession.isHittable)
        newSession.tap()
        let draft = app.descendants(matching: .any)["draft-message"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 4))
        XCTAssertTrue(draft.isHittable)
        draft.tap(); draft.typeText("折叠屏草稿")
        XCTAssertEqual(draft.value as? String, "折叠屏草稿")
        XCTAssertTrue(directory.exists)
        capture("iphone-duo-fold-division-draft", app: app)
    }

    // FOLD-02: unfolded Duo in portrait must not mount a top persistent directory panel,
    // leaving the directory in the slide-over drawer and restoring the side panel in landscape.
    func testIPhoneDuoExpandedPortraitOmitsPersistentDirectoryAndUsesDrawer() {
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design"])
        let window = app.windows.firstMatch
        let directory = app.descendants(matching: .any)["persistent-session-directory"].firstMatch
        let list = app.scrollViews["home-session-list"]
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        let portrait = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            window.frame.height > window.frame.width
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [portrait], timeout: 5), .completed)
        XCTAssertGreaterThan(window.frame.width, 600, "Duo must be testing its inner dual-screen canvas")
        XCTAssertFalse(directory.exists, "Expanded Duo portrait must not show the top directory panel")
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        XCTAssertLessThan(list.frame.minY, window.frame.height * 0.35)

        app.buttons["打开会话目录"].tap()
        let drawerList = app.descendants(matching: .any)["drawer-session-list"].firstMatch
        XCTAssertTrue(drawerList.waitForExistence(timeout: 4))
        app.buttons["关闭会话目录"].tap()
        XCTAssertTrue(drawerList.waitForNonExistence(timeout: 4))

        XCUIDevice.shared.orientation = .landscapeLeft
        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            window.frame.width > window.frame.height
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 5), .completed)
        XCTAssertTrue(directory.waitForExistence(timeout: 5))

        XCUIDevice.shared.orientation = .portrait
        XCTAssertEqual(XCTWaiter.wait(for: [portrait], timeout: 5), .completed)
        XCTAssertTrue(directory.waitForNonExistence(timeout: 5))
        capture("iphone-duo-expanded-portrait", app: app)
    }

    // FOLD-07: synthetic posture keeps this independent of the simulator hinge
    // menu. Run on the inner Duo canvas; landscape must retain both side panes.
    func testIPhoneDuoPartialLandscapeKeepsDirectoryAndDraftOnRight() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launch("home", arguments: ["--preview-partially-open", "--preview-reset-design"])
        let window = app.windows.firstMatch
        let directory = app.descendants(matching: .any)["persistent-session-directory"].firstMatch
        let list = app.scrollViews["home-session-list"]
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        XCTAssertGreaterThan(window.frame.width, window.frame.height)
        XCTAssertGreaterThan(window.frame.height, 600, "Run on Duo's expanded inner canvas")
        XCTAssertTrue(directory.waitForExistence(timeout: 5))
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(directory.frame.maxX, window.frame.midX)
        XCTAssertGreaterThanOrEqual(list.frame.minX, window.frame.midX)
        app.buttons["home-new-session"].tap()
        let draft = app.descendants(matching: .any)["draft-message"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 4))
        draft.tap(); draft.typeText("横屏展开草稿")
        XCTAssertEqual(draft.value as? String, "横屏展开草稿")
        XCTAssertTrue(directory.exists)
        capture("iphone-duo-partial-landscape-right-draft", app: app)
    }

    // FOLD-05: synthetic horizontal hinge isolates surface/keyboard behavior from
    // simulator posture controls; real Duo hinge transitions remain a device QA case.
    func testFoldReadingSurfaceAndKeyboardKeepDraftAndViewport() {
        let app = launch("viewport", arguments: ["--preview-fold-reading", "--preview-reduce-motion"])
        defer { app.terminate() }
        let editor = app.descendants(matching: .any)["chat-composer"].firstMatch
        let surface = app.descendants(matching: .any)["fold-reading-surface"].firstMatch
        let directory = app.buttons["fold-reading-directory"]
        XCTAssertTrue(editor.waitForExistence(timeout: 8))
        XCTAssertTrue(surface.waitForExistence(timeout: 5))
        XCTAssertTrue(surface.isHittable)
        XCTAssertFalse(app.descendants(matching: .any)["persistent-session-directory"].firstMatch.exists)
        let transcript = chatTranscript(app)
        XCTAssertLessThan(transcript.frame.maxY, surface.frame.minY)
        let bottomAnchor = app.staticTexts["阅读锚点 79"].firstMatch
        let midAnchor = app.staticTexts["阅读锚点 74"].firstMatch
        XCTAssertTrue(bottomAnchor.waitForExistence(timeout: 4))
        XCTAssertTrue(midAnchor.waitForExistence(timeout: 4))
        func anchorPositions() -> (CGFloat, CGFloat) {
            (bottomAnchor.exists ? bottomAnchor.frame.minY : .greatestFiniteMagnitude,
             midAnchor.exists ? midAnchor.frame.minY : .greatestFiniteMagnitude)
        }
        func dragSurface(down: Bool) {
            let start = surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.2 : 0.8))
            let end = surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.8 : 0.2))
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        let initial = anchorPositions()
        surface.tap()
        XCTAssertEqual(anchorPositions().0, initial.0, accuracy: 2, "A resting grip or tap must not page the transcript")
        XCTAssertEqual(anchorPositions().1, initial.1, accuracy: 2, "A resting grip or tap must not page the transcript")
        dragSurface(down: true)
        let pageChanged = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let current = anchorPositions()
            return abs(current.0 - initial.0) > 12 || abs(current.1 - initial.1) > 12
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [pageChanged], timeout: 6), .completed)
        let earlier = anchorPositions()
        dragSurface(down: false)
        let reversed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let current = anchorPositions()
            return abs(current.0 - earlier.0) > 12 || abs(current.1 - earlier.1) > 12
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [reversed], timeout: 6), .completed)
        capture("fold-reading-surface", app: app)

        editor.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "Requires the software keyboard")
        let draft = String(repeating: "折叠屏多行草稿，不发送。\n", count: 6)
        editor.typeText(draft)
        XCTAssertTrue((editor.value as? String)?.contains("折叠屏多行草稿") == true)
        XCTAssertFalse(surface.isHittable)
        XCTAssertLessThanOrEqual(editor.frame.maxY, app.keyboards.firstMatch.frame.minY + 2)
        XCTAssertLessThanOrEqual(app.buttons["发送消息"].frame.maxY, app.keyboards.firstMatch.frame.minY + 2)
        XCTAssertLessThanOrEqual(transcript.frame.maxY, editor.frame.minY)
        let dismiss = app.buttons["收起键盘"]
        XCTAssertTrue(dismiss.isHittable)
        capture("fold-reading-multiline-keyboard", app: app)
        dismiss.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(surface.isHittable)
        XCTAssertTrue(directory.isHittable)
        directory.tap()
        XCTAssertTrue(app.buttons["关闭会话目录"].waitForExistence(timeout: 4))
        app.buttons["关闭会话目录"].tap()
        XCTAssertTrue((editor.value as? String)?.contains("折叠屏多行草稿") == true)
        capture("fold-reading-restored-draft", app: app)
    }

    // FOLD-05: the operation area fills the gap below navigation, and the three
    // replaced buttons must not survive in either the header or the lower area.
    func testFoldReadingBlankSurfaceReplacesPagingButtons() {
        let app = launch("viewport", arguments: ["--preview-fold-reading", "--preview-reduce-motion"])
        defer { app.terminate() }
        let surface = app.descendants(matching: .any)["fold-reading-surface"].firstMatch
        XCTAssertTrue(surface.waitForExistence(timeout: 8))
        let directory = app.buttons["fold-reading-directory"]
        let downloads = app.buttons["chat-downloads"]
        XCTAssertTrue(directory.isHittable)
        XCTAssertTrue(downloads.isHittable)
        for identifier in ["fold-reading-previous", "fold-reading-latest", "fold-reading-next"] {
            XCTAssertFalse(app.buttons[identifier].exists)
        }
        XCTAssertGreaterThanOrEqual(surface.frame.minY, directory.frame.maxY)
        XCTAssertGreaterThanOrEqual(surface.frame.minY, downloads.frame.maxY)
        XCTAssertGreaterThan(surface.frame.height, 100)
        XCTAssertGreaterThan(surface.frame.width, 300)
        XCTAssertLessThanOrEqual(surface.frame.maxY, app.descendants(matching: .any)["chat-composer"].firstMatch.frame.minY)
        XCTAssertLessThan(chatTranscript(app).frame.maxY, directory.frame.minY)
        capture("fold-reading-blank-operation-area", app: app)
    }

    // FOLD-06: the closed fixture must expose a system tab bar, not a custom
    // header row. Actual Duo vertical placement remains a device posture check.
    func testClosedFoldUsesSystemTabBarAndKeepsPageActions() {
        let app = launch("home", arguments: ["--preview-fold-closed", "--preview-reduce-motion"])
        defer { app.terminate(); XCUIDevice.shared.orientation = .portrait }
        for orientation in [UIDeviceOrientation.portrait, .landscapeLeft] {
            XCUIDevice.shared.orientation = orientation
            let tabBar = app.tabBars.firstMatch
            let hasStandardTabBar = tabBar.waitForExistence(timeout: 4)
            func tabButton(_ name: String) -> XCUIElement {
                hasStandardTabBar ? tabBar.buttons[name] : app.buttons[name].firstMatch
            }
            XCTAssertTrue(tabButton("聊天").waitForExistence(timeout: 4))
            XCTAssertFalse(app.descendants(matching: .any)["root-header-navigation"].firstMatch.exists)
            XCTAssertFalse(app.descendants(matching: .any)["root-bottom-navigation"].firstMatch.exists)
            for tab in ["聊天", "Agent", "设置"] {
                let button = tabButton(tab)
                XCTAssertTrue(button.isHittable)
                if hasStandardTabBar { XCTAssertTrue(tabBar.frame.contains(button.frame)) }
            }
            for action in ["home-downloads", "home-new-session"] {
                let button = app.buttons[action]
                XCTAssertTrue(button.isHittable)
            }
            tabButton("Agent").tap()
            XCTAssertTrue(tabButton("Agent").isSelected)
            XCTAssertTrue(app.buttons["刷新"].waitForExistence(timeout: 4))
            XCTAssertTrue(app.buttons["刷新"].isHittable)
            tabButton("设置").tap()
            XCTAssertTrue(app.buttons["settings-connection"].waitForExistence(timeout: 4))
            XCTAssertTrue(tabButton("设置").isSelected)
            tabButton("聊天").tap()
            XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 4))
            capture(orientation == .portrait ? "closed-fold-root-navigation-portrait" : "closed-fold-root-navigation-landscape", app: app)
        }
    }

    // The desktop Codex backend remains reachable from the four-Agent draft.
    func testDraftCodexLongPressRetainsDesktopBackend() {
        let app = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design", "--preview-draft-desktop"])
        let newSession = app.buttons["home-new-session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 8)); newSession.tap()
        let codex = app.buttons["draft-agent-codex"]
        XCTAssertTrue(codex.waitForExistence(timeout: 4)); codex.press(forDuration: 1)
        let desktop = app.buttons["Codex Desktop"]
        XCTAssertTrue(desktop.waitForExistence(timeout: 3)); desktop.tap()
        let version = app.buttons["draft-codex-version"]
        XCTAssertTrue(version.waitForExistence(timeout: 3))
        XCTAssertEqual(version.label, "Codex")
        XCTAssertEqual(version.value as? String, "Codex Desktop")
        // S48 / SC69: the compact trailing label opens the same version menu.
        version.tap()
        let terminal = app.buttons["Codex CLI"]
        XCTAssertTrue(terminal.waitForExistence(timeout: 3)); terminal.tap()
        XCTAssertEqual(version.value as? String, "Codex CLI")
        version.tap(); desktop.tap()
        XCTAssertEqual(version.value as? String, "Codex Desktop")
        capture("design-draft-codex-desktop", app: app)
    }

    // S42 / SC63: a real inner-ring drag must leave the outer ring movable across
    // repeated Agent changes. Check label positions as well as the selected value
    // so a stale rendering state cannot pass merely by updating the selection.
    func testProviderOuterRingMovesAfterRepeatedAgentDrags() {
        for reduced in [false, true] {
            let arguments = ["--preview-reset-design"] + (reduced ? ["--preview-reduce-motion"] : [])
            let app = launch("providers", arguments: arguments)
            let agent = app.descendants(matching: .any)["provider-agent-keyboard"].firstMatch
            let profile = app.descendants(matching: .any)["provider-profile-keyboard"].firstMatch
            XCTAssertTrue(agent.waitForExistence(timeout: 8))
            XCTAssertTrue(profile.waitForExistence(timeout: 4))
            func waitValue(_ element: XCUIElement, _ value: String) {
                let expected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: element)
                XCTAssertEqual(XCTWaiter().wait(for: [expected], timeout: 4), .completed)
            }
            func drag(_ ring: XCUIElement, inset: CGFloat, dy: CGFloat) {
                let frame = ring.frame
                let start = app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: frame.maxX - inset, dy: frame.midY))
                start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: dy)),
                    withVelocity: .slow, thenHoldForDuration: 0.15)
            }
            for (name, travel) in [("Claude Code", CGFloat(-84)), ("DeepSeek", -84), ("Pi", -84), ("Codex", 252)] {
                drag(agent, inset: 30, dy: travel)
                waitValue(agent, name)
                waitValue(profile, "官方服务")
                let official = app.staticTexts["官方服务"].firstMatch
                let team = app.staticTexts["团队供应商"].firstMatch
                XCTAssertTrue(official.waitForExistence(timeout: 3))
                XCTAssertTrue(team.waitForExistence(timeout: 3))
                let officialY = official.frame.midY, teamY = team.frame.midY
                drag(profile, inset: 16, dy: -110)
                waitValue(profile, "团队供应商")
                XCTAssertLessThan(team.frame.midY, teamY - 40, "The drawn outer ring must rotate after changing Agent")
                XCTAssertLessThan(official.frame.midY, officialY - 40)
                XCTAssertTrue(waitUntilEnabled(app.buttons["provider-action-team"], timeout: 3))
                capture("provider-outer-after-\(name)-\(reduced ? "reduced" : "normal")", app: app)
                drag(profile, inset: 16, dy: 110)
                waitValue(profile, "官方服务")
                XCTAssertEqual(official.frame.midY, officialY, accuracy: 2)
                XCTAssertEqual(team.frame.midY, teamY, accuracy: 2)
                if name != "Pi" { XCTAssertFalse(app.buttons["provider-action-official"].isEnabled) }
            }
            app.terminate()
        }
    }

    // SC57: each circle receives physical keys independently; browsing never applies.
    func testProviderDialHardwareKeysOnlyBrowse() {
        let app = launch("providers", arguments: ["--preview-reduce-motion", "--preview-provider-keyboard", "--preview-reset-design"])
        let profile = app.descendants(matching: .any)["provider-profile-keyboard"].firstMatch
        XCTAssertTrue(profile.waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["provider-action-official"].waitForExistence(timeout: 6))
        profile.typeKey(.end, modifierFlags: [])
        let selectedTeam = NSPredicate(format: "value == %@", "团队供应商")
        XCTAssertTrue(profile.waitForExistence(timeout: 3))
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: selectedTeam, object: profile)], timeout: 3), .completed)
        XCTAssertTrue(app.buttons["provider-action-team"].isEnabled)
        profile.typeKey(.home, modifierFlags: [])
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "官方服务"), object: profile)], timeout: 3), .completed)
        XCTAssertFalse(app.buttons["provider-action-official"].isEnabled)
        profile.typeKey(.tab, modifierFlags: [])
        let agent = app.descendants(matching: .any)["provider-agent-keyboard"].firstMatch
        agent.typeKey(.end, modifierFlags: [])
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Pi"), object: agent)], timeout: 3), .completed)
        agent.typeKey(.home, modifierFlags: [])
        capture("design-provider-keyboard-focus", app: app)
    }
    func testOpenCodeDraftShowsReadyOrIncompatibleService() {
        for ready in [false, true] {
            let fixture = ready ? "--preview-opencode-ready" : "--preview-opencode-incompatible"
            let app = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design", fixture])
            let newSession = app.buttons["home-new-session"]
            XCTAssertTrue(newSession.waitForExistence(timeout: 8)); newSession.tap()
            let openCode = app.buttons["draft-agent-opencode"]
            XCTAssertTrue(openCode.waitForExistence(timeout: 5))
            let unavailable = app.staticTexts["draft-opencode-unavailable"]
            let send = app.buttons["draft-send"]
            XCTAssertFalse(unavailable.exists)
            XCTAssertTrue(openCode.isEnabled)
            openCode.tap()
            XCTAssertTrue(openCode.isSelected)
            if ready {
                XCTAssertFalse(unavailable.exists)
                capture("openCode-ready", app: app)
            } else {
                XCTAssertTrue(unavailable.waitForExistence(timeout: 2))
                XCTAssertFalse(send.isEnabled)
                capture("openCode-incompatible", app: app)
                app.buttons["draft-agent-codex"].tap()
                XCTAssertFalse(unavailable.exists)
            }
            app.terminate()
        }
    }

    // SC55: native text submission must preserve Shift+Return as a newline.
    func testDraftHardwareReturnAndDesktopOnlySelection() {
        let app = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design", "--preview-draft-desktop-only"])
        let newSession = app.buttons["home-new-session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 8)); newSession.tap()
        let codex = app.buttons["draft-agent-codex"]
        XCTAssertTrue(codex.waitForExistence(timeout: 4)); codex.tap()
        let version = app.buttons["draft-codex-version"]
        XCTAssertTrue(version.waitForExistence(timeout: 3))
        XCTAssertEqual(version.label, "Codex")
        XCTAssertEqual(version.value as? String, "Codex Desktop")
        let draft = app.descendants(matching: .any)["draft-message"].firstMatch
        draft.tap(); draft.typeText("first ")
        // Commit the current Pinyin candidate before exercising editing commands.
        draft.typeText(XCUIKeyboardKey.delete.rawValue)
        draft.typeKey(.return, modifierFlags: .shift)
        draft.typeText("second")
        XCTAssertEqual(draft.value as? String, "first\nsecond")
        draft.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 4))
    }

    // S53/S54: info is independent of selection, categories retain the draft, and Apply never scrolls away.
    func testQuietPermissionDraftKeepsApplyVisibleAndInfoDoesNotSelect() {
        let app = launch("home", arguments: ["--preview-permission-options", "--preview-reset-design", "--preview-reduce-motion"])
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        app.buttons["home-new-session"].tap()
        let entry = app.buttons["draft-config-permissions"]
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertTrue(waitUntilEnabled(entry, timeout: 5)); entry.tap()
        let apply = app.buttons["draft-permissions-apply"]
        XCTAssertTrue(apply.waitForExistence(timeout: 4)); XCTAssertTrue(apply.isHittable); XCTAssertFalse(apply.isEnabled)
        let explanation = "允许读取文件；写入需要额外授权。"
        XCTAssertFalse(app.staticTexts[explanation].exists)
        app.buttons["permission-option-sandbox-readOnly"].tap()
        app.buttons["查看只读说明"].tap()
        XCTAssertTrue(app.staticTexts[explanation].waitForExistence(timeout: 3))
        app.buttons["知道了"].tap()
        XCTAssertTrue(apply.isEnabled)
        app.buttons["permission-tab-network"].tap()
        app.buttons["permission-option-network-enabled"].tap()
        app.buttons["permission-tab-sandbox"].tap()
        XCTAssertTrue(app.buttons["permission-option-sandbox-readOnly"].isSelected)
        XCTAssertTrue(apply.isHittable)
        XCTAssertLessThanOrEqual(apply.frame.maxY, app.frame.maxY)
        capture("quiet-draft-permissions", app: app)
        apply.tap()
        XCTAssertTrue(apply.waitForNonExistence(timeout: 4))
        XCTAssertEqual(entry.label, "权限")
        XCTAssertTrue((entry.value as? String ?? "").contains("只读"))
        XCTAssertTrue((entry.value as? String ?? "").contains("允许联网"))
        entry.tap()
        XCTAssertTrue(apply.waitForExistence(timeout: 4)); XCTAssertFalse(apply.isEnabled)
    }

    // S55 / SC79: all Codex permission values stay outside the card's layout allocation.
    func testDraftConfigurationKeepsModelAndThinkingVisibleWithLongPermissions() {
        let app = launch("home", arguments: ["--preview-permission-options", "--preview-reset-design", "--preview-reduce-motion"])
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        app.buttons["home-new-session"].tap()
        let model = app.buttons["draft-config-model"]
        let thinking = app.buttons["draft-config-thinking"]
        let permissions = app.buttons["draft-config-permissions"]
        XCTAssertTrue(model.waitForExistence(timeout: 5)); XCTAssertTrue(waitUntilEnabled(model, timeout: 5))
        XCTAssertTrue(model.isHittable); XCTAssertTrue(thinking.isHittable); XCTAssertTrue(permissions.isHittable)
        XCTAssertEqual(model.value as? String, "GPT-5.4")
        XCTAssertEqual(thinking.value as? String, "高")
        XCTAssertEqual(permissions.label, "权限")
        XCTAssertGreaterThan((permissions.value as? String ?? "").count, 12)
        XCTAssertLessThanOrEqual(model.frame.maxY, thinking.frame.minY)
        XCTAssertLessThan(thinking.frame.maxX, permissions.frame.minX)
        XCTAssertEqual(thinking.frame.width, permissions.frame.width, accuracy: 1)
        XCTAssertEqual(model.frame.minX, thinking.frame.minX, accuracy: 1)
        XCTAssertEqual(model.frame.maxX, permissions.frame.maxX, accuracy: 1)
        capture("draft-config-full-model-and-thinking", app: app)
        thinking.tap()
        XCTAssertTrue(app.staticTexts["思考深度"].waitForExistence(timeout: 3))
    }

    // S07/S34: inspect the real pairing glyph, not merely the size of its image frame.
    func testPairingBrandMarkHasContrastAndFullSizeInBothAppearances() throws {
        for dark in [false, true] {
            let app = launch("pairing", dark: dark, arguments: ["--preview-reset-design", "--preview-reduce-motion"])
            defer { app.terminate() }
            let mark = app.images["pairing-brand-mark"]
            XCTAssertTrue(mark.waitForExistence(timeout: 6))
            settle()
            let image = try XCTUnwrap(mark.screenshot().image.cgImage)
            let width = image.width, height = image.height
            var pixels = [UInt8](repeating: 0, count: width * height * 4)
            let rgb = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
            let context = try XCTUnwrap(CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
                bytesPerRow: width * 4, space: rgb, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            func luminance(_ offset: Int) -> Double {
                [0.2126, 0.7152, 0.0722].enumerated().reduce(0) { sum, channel in
                    let v = Double(pixels[offset + channel.offset]) / 255
                    return sum + channel.element * (v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4))
                }
            }
            let background = luminance(0)
            var minX = width, maxX = -1, count = 0
            for y in 0..<height {
                for x in 0..<width {
                    let ink = luminance((y * width + x) * 4)
                    let contrast = dark ? (ink + 0.05) / (background + 0.05) : (background + 0.05) / (ink + 0.05)
                    if contrast >= 4.5 { minX = min(minX, x); maxX = max(maxX, x); count += 1 }
                }
            }
            XCTAssertGreaterThan(Double(count) / Double(width * height), 0.15)
            XCTAssertGreaterThan(Double(maxX - minX + 1) / Double(width) * mark.frame.width, 47)
            capture(dark ? "icon-pairing-dark" : "icon-pairing-light", app: app)
        }
    }

    func testPairingExplanationOnlyOpensFromTitleInfo() {
        let app = launch("pairing", arguments: ["--preview-reduce-motion"])
        let info = app.buttons["pairing-info"]
        XCTAssertTrue(info.waitForExistence(timeout: 5))
        let explanation = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "电脑端请前往")).firstMatch
        XCTAssertFalse(explanation.exists)
        capture("quiet-pairing-entry", app: app)
        info.tap()
        XCTAssertTrue(explanation.waitForExistence(timeout: 3))
        app.buttons["知道了"].tap()
        XCTAssertTrue(app.buttons["扫码配对"].isHittable)
    }

    private func launch(_ screen: String, dark: Bool = false, arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--preview-screen=" + screen] + arguments
        // IOS-CHAT-06: rerun the original assertions with exactly one diagnostic candidate.
        let environment = ProcessInfo.processInfo.environment
        if environment["ORBIS_CHAT_TRANSCRIPT_BACKEND"] == "swiftui" {
            app.launchArguments.append("--preview-swiftui-transcript")
        }
        if environment["ORBIS_CHAT_ANCHOR_DIAGNOSTICS"] == "1" {
            app.launchArguments.append("--preview-anchor-diagnostics")
            if let candidate = environment["ORBIS_CHAT_ANCHOR_CANDIDATE"],
               ["reading-top", "unbound-reading", "below-only"].contains(candidate) {
                app.launchArguments.append("--preview-anchor-candidate=" + candidate)
            }
        }
        if !arguments.contains(where: { $0.hasPrefix("--preview-language=") }) {
            app.launchArguments.append("--preview-language=zh-Hans")
        }
        if dark { app.launchArguments.append("--preview-dark") }
        app.launch()
        return app
    }

    // MATH-01: native paragraph/table hosts must size real offline math and survive completion.
    func testMathRenderingUsesOfflineFragmentsAndKeepsStreamFallback() {
        for dark in [false, true] {
            let app = launch("math", dark: dark, arguments: ["--preview-reduce-motion"])
            XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 15))
            let all = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                app.webViews.count >= 4 && app.webViews.allElementsBoundByIndex.allSatisfy { $0.frame.height > 10 }
            }, object: nil)
            XCTAssertEqual(XCTWaiter().wait(for: [all], timeout: 15), .completed)
            capture(dark ? "math-dark" : "math-light", app: app)
            app.buttons["math-complete"].tap()
            let completed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in app.webViews.count >= 5 }, object: nil)
            XCTAssertEqual(XCTWaiter().wait(for: [completed], timeout: 15), .completed)
            capture(dark ? "math-completed-dark" : "math-completed-light", app: app)
            app.terminate()
        }
    }
    private func waitUntilEnabled(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: element)
        return XCTWaiter().wait(for: [enabled], timeout: timeout) == .completed
    }
    /// Lets a short state transition (the capsule's 0.16 s fade) settle before a screenshot.
    private func settle() { _ = XCTWaiter().wait(for: [XCTestExpectation(description: "settle")], timeout: 0.5) }
    /// M14: a covered page stays mounted under the top page, and XCUITest's snapshot lists it
    /// even though SwiftUI hides it from accessibility. These read what assistive technologies
    /// reach instead (`--probe-accessibility-reach`); `key` is "identifier|" or "|label".
    private func reachable(_ app: XCUIApplication, _ key: String) -> Bool {
        let lines = ((app.staticTexts["accessibility-reach"].value as? String) ?? "").split(separator: "\n")
        return lines.contains { key.hasSuffix("|") ? $0.hasPrefix(key) : $0.hasSuffix(key) }
    }
    private func waitReachable(_ app: XCUIApplication, _ key: String, _ expected: Bool,
                               file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(3)
        while reachable(app, key) != expected && Date() < deadline { settle() }
        let report = (app.staticTexts["accessibility-reach"].value as? String) ?? "<no probe>"
        XCTAssertEqual(reachable(app, key), expected, "\(key) reachable in:\n\(report.prefix(1500))", file: file, line: line)
    }
    private func waitForY(_ element: XCUIElement, _ y: CGFloat, operation: String) {
        let position = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            element.exists && abs(element.frame.minY - y) <= 1
        }, object: element)
        XCTAssertEqual(XCTWaiter().wait(for: [position], timeout: 5), .completed, operation)
        XCTAssertEqual(element.frame.minY, y, accuracy: 1, operation)
    }
    private func capture(_ name: String, app: XCUIApplication) {
        // App-cropped screenshots use portrait bounds for a landscape iPad.
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = name; screenshot.lifetime = .keepAlways
        add(screenshot)
    }
    private func changedPixels(_ first: UIImage, _ second: UIImage) -> Int {
        guard let left = first.cgImage, let right = second.cgImage,
              left.width == right.width, left.height == right.height else { return -1 }
        let width = left.width, height = left.height
        var firstPixels = [UInt8](repeating: 0, count: width * height * 4)
        var secondPixels = [UInt8](repeating: 0, count: width * height * 4)
        guard let firstContext = CGContext(data: &firstPixels, width: width, height: height, bitsPerComponent: 8,
                                           bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                           bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let secondContext = CGContext(data: &secondPixels, width: width, height: height, bitsPerComponent: 8,
                                            bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return -1 }
        firstContext.draw(left, in: CGRect(x: 0, y: 0, width: width, height: height))
        secondContext.draw(right, in: CGRect(x: 0, y: 0, width: width, height: height))
        return stride(from: 0, to: firstPixels.count, by: 4).filter { offset in
            (0..<3).contains { abs(Int(firstPixels[offset + $0]) - Int(secondPixels[offset + $0])) > 2 }
        }.count
    }
    private func inkPixels(_ element: XCUIElement) -> Int {
        guard let image = element.screenshot().image.cgImage else { return -1 }
        let width = image.width, height = image.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
            bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return -1 }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let background = Array(pixels.prefix(3))
        return stride(from: 0, to: pixels.count, by: 4).filter { offset in
            (0..<3).reduce(0) { $0 + abs(Int(pixels[offset + $1]) - Int(background[$1])) } > 90
        }.count
    }
    private func flightMetrics(_ button: XCUIElement) -> [String: String] {
        Dictionary(uniqueKeysWithValues: (button.value as? String ?? "").split(separator: ";").compactMap { part in
            let pair = part.split(separator: "=", maxSplits: 1).map(String.init)
            return pair.count == 2 ? (pair[0], pair[1]) : nil
        })
    }

    func testClaudeNativeHandoffKeepsOneCopyAcrossConsecutiveTurns() {
        for dark in [false, true] {
            let app = launch("chat", dark: dark, arguments: ["--preview-claude-identity", "--preview-reduce-motion"])
            let reply = app.staticTexts["CLAUDE_IDENTITY_REPLY"]
            XCTAssertTrue(reply.waitForExistence(timeout: 10))
            XCTAssertEqual(app.staticTexts.matching(identifier: "CLAUDE_IDENTITY_REPLY").count, 1)
            let refresh = app.buttons["刷新"].firstMatch
            XCTAssertTrue(waitUntilEnabled(refresh, timeout: 10))
            refresh.tap()
            XCTAssertTrue(app.staticTexts["CLAUDE_IDENTITY_NEXT"].waitForExistence(timeout: 10))
            XCTAssertEqual(app.staticTexts.matching(identifier: "CLAUDE_IDENTITY_REPLY").count, 1)
            XCTAssertEqual(app.staticTexts.matching(identifier: "CLAUDE_IDENTITY_NEXT").count, 1)
            capture("claude-step-handoff-next-turn-\(dark)", app: app)
            XCTAssertTrue(waitUntilEnabled(refresh, timeout: 10))
            refresh.tap()
            settle()
            XCTAssertEqual(app.staticTexts.matching(identifier: "CLAUDE_IDENTITY_REPLY").count, 1)
            XCTAssertEqual(app.staticTexts.matching(identifier: "CLAUDE_IDENTITY_NEXT").count, 1)
            capture("claude-step-handoff-persisted-\(dark)", app: app)
            app.terminate()
        }
    }

    func testStreamingRevealAdvancesInOrderAcrossBlocks() {
        let app = launch("reveal")
        let next = app.buttons["reveal-next-frame"]
        XCTAssertTrue(next.waitForExistence(timeout: 8))
        next.tap(); next.tap(); next.tap()
        for label in ["SECOND", "THIRD", "FOURTH"] {
            let text = app.staticTexts[label]
            XCTAssertTrue(text.exists)
            XCTAssertEqual(inkPixels(text), 0, "\(label) painted before the preceding tail")
        }
        capture("streaming-one-cursor-before-second-block", app: app)
        next.tap() // Finishing the stream must let the queued tail drain.
        XCTAssertEqual(inkPixels(app.staticTexts["SECOND"]), 0)
        next.tap()
        for label in ["SECOND", "THIRD", "FOURTH"] { XCTAssertGreaterThan(inkPixels(app.staticTexts[label]), 10) }
        capture("streaming-one-cursor-finished", app: app)
    }

    func testReplyCardGrowthAndNewCardKeepExistingTextGeometry() {
        let variants: [(String, Bool, [String])] = [
            ("light", false, []), ("dark", true, []), ("reduced", false, ["--preview-reduce-motion"]),
            ("large", false, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        ]
        for (name, dark, arguments) in variants {
            let app = launch("reply-motion", dark: dark, arguments: arguments)
            let card = app.otherElements["reply-card"]
            XCTAssertTrue(card.waitForExistence(timeout: 8))
            let anchor = app.staticTexts["reply-anchor"].frame
            let anchorOffset = anchor.minY - card.frame.minY
            let initial = card.frame.height
            app.buttons["reply-append"].tap()
            settle()
            XCTAssertGreaterThan(card.frame.height, initial)
            XCTAssertEqual(app.staticTexts["reply-anchor"].frame.minY - card.frame.minY, anchorOffset, accuracy: 1)
            capture("reply-growth-\(name)", app: app)
            app.buttons["reply-new"].tap()
            let newCard = app.otherElements["reply-new-card"]
            XCTAssertTrue(newCard.waitForExistence(timeout: 4))
            settle()
            XCTAssertGreaterThan(newCard.frame.height, 40)
            XCTAssertEqual(app.staticTexts["reply-anchor"].frame.minY - card.frame.minY, anchorOffset, accuracy: 1)
            capture("reply-arrival-\(name)", app: app)
            app.buttons["reply-rewrite"].tap()
            settle()
            XCTAssertEqual(card.frame.height, initial, accuracy: 1)
            app.terminate()
        }
    }

    func testStreamingRevealWithReducedMotionShowsEveryBlockImmediately() {
        let app = launch("reveal", arguments: ["--preview-reduce-motion"])
        let next = app.buttons["reveal-next-frame"]
        XCTAssertTrue(next.waitForExistence(timeout: 8))
        next.tap(); next.tap()
        for label in ["SECOND", "THIRD", "FOURTH"] { XCTAssertGreaterThan(inkPixels(app.staticTexts[label]), 10) }
        capture("streaming-reduced-motion-direct", app: app)
    }

    // SC89 / M03: a tool disclosure must carry the surrounding reply surface through
    // intermediate heights, without moving its header, overshooting or snapping on first open.
    func testToolDisclosureAnimatesReplyLayoutContinuously() throws {
        for reduced in [false, true] {
            let app = launch("reply-motion", arguments: ["--preview-reply-disclosure"] + (reduced ? ["--preview-reduce-motion"] : []))
            let toggle = app.buttons["reply-disclosure-toggle"]
            XCTAssertTrue(toggle.waitForExistence(timeout: 8))
            for opening in [true, false, true] {
                toggle.tap()
                let samples = try replyDisclosureFrames(app)
                let first = try XCTUnwrap(samples.first), last = try XCTUnwrap(samples.last)
                XCTAssertGreaterThan(samples.count, 3)
                XCTAssertGreaterThan((last[2] - first[2]) * (opening ? 1 : -1), 100)
                for sample in samples {
                    XCTAssertEqual(sample[0], first[0], accuracy: 1, "Reply header moved during disclosure")
                    XCTAssertEqual(sample[1], first[1], accuracy: 1, "Reply width changed during disclosure")
                }
                for (before, after) in zip(samples, samples.dropFirst()) {
                    XCTAssertGreaterThanOrEqual((after[2] - before[2]) * (opening ? 1 : -1), -1,
                                                "Disclosure reversed direction")
                }
                if !reduced {
                    let low = min(first[2], last[2]), high = max(first[2], last[2])
                    XCTAssertGreaterThan(samples.filter { $0[2] > low + 1 && $0[2] < high - 1 }.count, 2,
                                         "Reply snapped instead of following the disclosure animation")
                }
            }
            app.terminate()
        }
    }

    // Keep the independent streaming-height animation when a disclosure uses natural layout.
    func testReplyGrowthRemainsContinuousWithExpandedTool() throws {
        let app = launch("reply-motion", arguments: ["--preview-reply-disclosure"])
        let toggle = app.buttons["reply-disclosure-toggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 8))
        toggle.tap()
        _ = try replyDisclosureFrames(app)
        app.buttons["reply-append"].tap()
        let samples = try replyDisclosureFrames(app)
        let first = try XCTUnwrap(samples.first), last = try XCTUnwrap(samples.last)
        XCTAssertGreaterThan(last[2] - first[2], 30)
        XCTAssertGreaterThan(samples.filter { $0[2] > first[2] + 1 && $0[2] < last[2] - 1 }.count, 2)
        for (before, after) in zip(samples, samples.dropFirst()) {
            XCTAssertGreaterThanOrEqual(after[2] - before[2], -1, "Streaming growth jumped then reversed")
            XCTAssertEqual(after[0], first[0], accuracy: 1)
            XCTAssertEqual(after[1], first[1], accuracy: 1)
        }
        app.terminate()
    }

    private func replyDisclosureFrames(_ app: XCUIApplication) throws -> [[Double]] {
        let report = app.staticTexts["reply-disclosure-frames"]
        let finished = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label BEGINSWITH '['"), object: report)
        XCTAssertEqual(XCTWaiter.wait(for: [finished], timeout: 3), .completed)
        print("DISCLOSURE_FRAMES \(report.label)")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(report.label.utf8)) as? [[Double]])
    }

    func testHomeTopShowsNewAndPromotedSessions() {
        let app = launch("home", arguments: ["--preview-home-long-list", "--preview-viewport-controls"])
        let first = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        let y = first.frame.minY
        app.buttons["preview-list-insert"].tap()
        let inserted = app.buttons["home-runtime-preview-new"]
        XCTAssertTrue(inserted.waitForExistence(timeout: 8))
        XCTAssertEqual(inserted.frame.minY, y, accuracy: 1)
        app.buttons["preview-list-promote"].tap()
        let promoted = app.buttons["home-runtime-preview-scroll-15"]
        XCTAssertTrue(promoted.waitForExistence(timeout: 8))
        XCTAssertEqual(promoted.frame.minY, y, accuracy: 1)
        capture("home-top-after-insert-and-promote", app: app)
    }

    func testHomePullRefreshReturnsListToItsStartingPosition() {
        checkHomePullRefresh(name: "light")
    }

    func testHomePullRefreshInDarkLargeTextAndReducedMotion() {
        checkHomePullRefresh(name: "dark", dark: true)
        checkHomePullRefresh(name: "large", arguments: ["-UIPreferredContentSizeCategoryName",
                                                     UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue])
        checkHomePullRefresh(name: "reduced", arguments: ["--preview-reduce-motion"])
    }

    func testHomePullRefreshIgnoresShortPullsAndSelection() {
        let app = launch("home", arguments: ["--preview-home-long-list", "--preview-home-refresh-probe"])
        let list = app.scrollViews["home-session-list"]
        let first = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        let reads = app.staticTexts["preview-home-model-reads"]
        XCTAssertTrue(reads.waitForExistence(timeout: 5))
        let originalReads = reads.label, originalY = first.frame.minY
        let pull = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
        pull.press(forDuration: 0.05, thenDragTo: pull.withOffset(CGVector(dx: 0, dy: 60)),
                   withVelocity: .slow, thenHoldForDuration: 0.1)
        waitForY(first, originalY, operation: "short pull")
        XCTAssertEqual(reads.label, originalReads, "A short pull must not refresh")
        first.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        pull.press(forDuration: 0.05, thenDragTo: pull.withOffset(CGVector(dx: 0, dy: 360)),
                   withVelocity: .slow, thenHoldForDuration: 0.25)
        waitForY(first, originalY, operation: "selection pull")
        XCTAssertEqual(reads.label, originalReads, "Selection mode must not refresh")
        XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
        capture("home-pull-refresh-selection-kept", app: app)
    }

    private func checkHomePullRefresh(name: String, dark: Bool = false, arguments: [String] = []) {
        let app = launch("home", dark: dark, arguments: ["--preview-home-long-list", "--preview-home-refresh-probe"] + arguments)
        let list = app.scrollViews["home-session-list"]
        let first = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        let reads = app.staticTexts["preview-home-model-reads"]
        XCTAssertTrue(reads.waitForExistence(timeout: 5))
        let readsBeforePull = Int(reads.label) ?? -1
        XCTAssertGreaterThanOrEqual(readsBeforePull, 1)
        let firstY = first.frame.minY

        let pull = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
        pull.press(forDuration: 0.05,
                   thenDragTo: pull.withOffset(CGVector(dx: 0, dy: 360)),
                   withVelocity: .slow,
                   thenHoldForDuration: 0.25)
        let oneMoreRead = NSPredicate(format: "label == %@", String(readsBeforePull + 1))
        _ = XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: oneMoreRead, object: reads)], timeout: 5)
        XCTAssertEqual(reads.label, String(readsBeforePull + 1),
                       "A single pull must request the runtime model exactly once")
        waitForY(first, firstY, operation: "pull-to-refresh must return the list to its starting position")
        XCTAssertTrue(app.buttons["home-runtime-preview-pi"].isHittable,
                      "Cards must remain interactive after the refresh rebound")
        XCTAssertEqual(reads.label, String(readsBeforePull + 1), "The rebound must not issue a second refresh")
        capture("home-pull-refresh-restored-" + name, app: app)
        app.terminate()
    }

    func testHomeScrolledAnchorSurvivesInsertionAndReordering() {
        let app = launch("home", arguments: ["--preview-home-long-list", "--preview-viewport-controls"])
        XCTAssertTrue(app.buttons["home-runtime-preview-codex"].waitForExistence(timeout: 8))
        let list = app.scrollViews["home-session-list"]
        list.swipeUp()
        let cards = (4...14).map { app.buttons["home-runtime-preview-scroll-\($0)"] }
        guard let anchor = cards.first(where: { $0.exists && $0.isHittable && $0.frame.minY >= list.frame.minY && $0.frame.maxY <= list.frame.maxY }) else {
            return XCTFail("No complete reading anchor")
        }
        let y = anchor.frame.minY
        for operation in ["insert", "promote", "remove"] {
            app.buttons["preview-list-" + operation].tap()
            settle()
            XCTAssertEqual(anchor.frame.minY, y, accuracy: 1, operation)
        }
        capture("home-scrolled-anchor-after-updates", app: app)
    }

    func testDrawerScrolledSessionsKeepTheirPositionDuringCatalogUpdates() {
        let app = launch("drawer", arguments: ["--preview-long-directory", "--preview-viewport-controls"])
        let more = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "再显示")).firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 8))
        more.tap()
        let list = app.scrollViews["drawer-session-list"]
        list.swipeUp()
        let cards = (4...25).map { app.buttons["drawer-session-session-\($0)"] }
        capture("drawer-session-anchor-before-updates", app: app)
        guard let anchor = cards.first(where: { $0.exists && $0.frame.minY >= list.frame.minY && $0.frame.maxY <= list.frame.maxY }) else {
            return XCTFail("No complete directory session anchor: list=\(list.frame), cards=\(cards.filter(\.exists).map { $0.frame })")
        }
        let y = anchor.frame.minY
        for operation in ["insert", "promote", "remove"] {
            app.buttons["preview-list-" + operation].tap(); settle()
            waitForY(anchor, y, operation: operation)
        }
        capture("drawer-session-anchor-after-updates", app: app)
    }

    func testDrawerTopKeepsNewAndPromotedDirectoriesVisible() {
        let app = launch("drawer", arguments: ["--preview-long-directory", "--preview-many-directories", "--preview-viewport-controls"])
        let first = app.buttons["drawer-directory-/Projects/test-1"]
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        let y = first.frame.minY
        app.buttons["preview-list-insert"].tap(); settle()
        let added = app.buttons["drawer-directory-/Projects/new"]
        XCTAssertTrue(added.waitForExistence(timeout: 8))
        waitForY(added, y, operation: "insert directory")
        app.buttons["preview-list-promote"].tap(); settle()
        waitForY(app.buttons["drawer-directory-/Projects/test-15"], y, operation: "promote directory")
        capture("drawer-top-after-directory-updates", app: app)
    }
    func testNativeTurnFileReviewShowsSourceAndReadsOnlySelectedDetail() {
        let app = launch("changes", arguments: ["--preview-native-file-changes"])
        let open = app.buttons["turn-changes-open-preview-review"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        // The scope caveat is a low-interference info disclosure (583dcdbb), not inline copy.
        XCTAssertTrue(app.staticTexts["记录不完整"].exists)
        XCTAssertFalse(app.staticTexts["仅记录 Codex 文件工具变更"].exists)
        app.buttons["查看记录不完整说明"].tap()
        XCTAssertTrue(app.staticTexts["仅记录 Codex 文件工具变更"].waitForExistence(timeout: 3))
        app.buttons["知道了"].tap()
        XCTAssertTrue(app.staticTexts["仅记录 Codex 文件工具变更"].waitForNonExistence(timeout: 3))
        XCTAssertEqual(app.staticTexts["change-detail-requests"].label, "reads=0,0,0")
        capture("native-turn-change-summary", app: app)
        open.tap()
        XCTAssertTrue(app.staticTexts["+CHANGE_FIRST"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["范围：Codex 文件工具"].exists)
        XCTAssertEqual(app.staticTexts.matching(identifier: "change-detail-requests").allElementsBoundByIndex.last?.label, "reads=1,0,0")
        capture("native-turn-change-detail", app: app)
    }
    func testTurnFileReviewLoadsOnlySelectedFilesAndRetainsCache() {
        let app = launch("changes")
        let open = app.buttons["turn-changes-open-preview-review"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        XCTAssertEqual(app.staticTexts["change-detail-requests"].label, "reads=0,0,0")
        // One compact block after the card holding the anchored message (91953f11, both apps).
        // A current Host anchors the turn's last agent message; this fixture keeps an older
        // Host's mid-turn anchor on the first of five steps, so the block follows the first card
        // (steps 1–4) and precedes the final step. The header opens the viewer, then one row per file.
        XCTAssertTrue(open.label.contains("3 个文件已更改"))
        XCTAssertEqual(app.buttons.matching(identifier: "turn-changes-open-preview-review").count, 1)
        let anchoredCardEnd = app.staticTexts["测试通过。"].frame, nextCard = app.staticTexts["已完成本轮文件修改。"].frame
        XCTAssertGreaterThanOrEqual(nextCard.minY, anchoredCardEnd.maxY)
        XCTAssertGreaterThanOrEqual(open.frame.minY, anchoredCardEnd.maxY)
        let rows = ["change-1", "change-2", "change-3"].map { app.buttons["turn-change-file-" + $0].frame }
        XCTAssertLessThanOrEqual(rows[2].maxY, nextCard.minY)
        XCTAssertGreaterThanOrEqual(rows[0].minY, open.frame.maxY)
        for (above, below) in zip(rows, rows.dropFirst()) { XCTAssertGreaterThanOrEqual(below.minY, above.maxY - 0.5) }
        for row in rows { XCTAssertLessThanOrEqual(row.height, 44) }
        XCTAssertTrue(app.staticTexts["二进制"].exists)
        capture("turn-change-summary-light-narrow", app: app)
        open.tap()
        XCTAssertTrue(app.staticTexts["+CHANGE_FIRST"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts.matching(identifier: "change-detail-requests").allElementsBoundByIndex.last?.label, "reads=1,0,0")
        capture("turn-change-detail-light-narrow", app: app)
        let pager = app.otherElements["turn-change-pager"]
        let origin = pager.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.6))
        origin.press(forDuration: 0.1, thenDragTo: pager.coordinate(withNormalizedOffset: CGVector(dx: 0.54, dy: 0.6)), withVelocity: .slow, thenHoldForDuration: 0.4)
        XCTAssertEqual(app.staticTexts["turn-change-page"].label, "1 / 3")
        XCTAssertEqual(app.staticTexts.matching(identifier: "change-detail-requests").allElementsBoundByIndex.last?.label, "reads=1,0,0")
        pager.swipeRight() // First-file boundary rebounds without a new request.
        XCTAssertEqual(app.staticTexts["turn-change-page"].label, "1 / 3")
        XCTAssertEqual(app.staticTexts.matching(identifier: "change-detail-requests").allElementsBoundByIndex.last?.label, "reads=1,0,0")
        pager.swipeLeft()
        XCTAssertTrue(app.staticTexts["+CHANGE_SECOND"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts.matching(identifier: "change-detail-requests").allElementsBoundByIndex.last?.label, "reads=1,1,0")
        pager.swipeRight()
        XCTAssertTrue(app.staticTexts["+CHANGE_FIRST"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts.matching(identifier: "change-detail-requests").allElementsBoundByIndex.last?.label, "reads=1,1,0")
        app.buttons["下一个文件"].tap(); app.buttons["下一个文件"].tap()
        XCTAssertTrue(app.staticTexts["二进制文件，仅显示变更信息。"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts.matching(identifier: "change-detail-requests").allElementsBoundByIndex.last?.label, "reads=1,1,0")
        capture("turn-change-binary", app: app)
    }
    func testTurnFileReviewOnlyHeaderPullCloses() {
        let app = launch("changes")
        let open = app.buttons["turn-changes-open-preview-review"]
        XCTAssertTrue(open.waitForExistence(timeout: 10)); open.tap()
        XCTAssertTrue(app.staticTexts["+CHANGE_FIRST"].waitForExistence(timeout: 5))
        let pager = app.otherElements["turn-change-pager"]
        // Reading back past the diff's top, repeatedly and fast, only bounces inside the diff.
        pager.swipeUp(velocity: .fast)
        for _ in 0..<3 { pager.swipeDown(velocity: .fast) }
        // So does a long pull on the non-scrolling footer.
        let footer = app.staticTexts["turn-change-page"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        footer.press(forDuration: 0.05, thenDragTo: footer.withOffset(CGVector(dx: 0, dy: 300)))
        XCTAssertFalse(pager.waitForNonExistence(timeout: 1))
        XCTAssertTrue(pager.exists)
        XCTAssertTrue(app.staticTexts["+CHANGE_FIRST"].isHittable)
        XCTAssertEqual(app.staticTexts["turn-change-page"].label, "1 / 3")
        capture("turn-change-body-pull-stays-open", app: app)
        let title = app.staticTexts["本轮文件差异"]
        let grip = title.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        // A short header pull springs back.
        grip.press(forDuration: 0.05, thenDragTo: grip.withOffset(CGVector(dx: 0, dy: 60)), withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertFalse(pager.waitForNonExistence(timeout: 1))
        XCTAssertTrue(title.isHittable)
        // A long header pull closes the card.
        grip.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
        XCTAssertTrue(pager.waitForNonExistence(timeout: 5))
        XCTAssertTrue(open.isHittable)
    }
    func testTurnFileReviewDarkAppearance() {
        let app = launch("changes", dark: true, arguments: ["--preview-reduce-motion", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let open = app.buttons["turn-changes-open-preview-review"]
        XCTAssertTrue(open.waitForExistence(timeout: 10)); open.tap()
        XCTAssertTrue(app.staticTexts["+CHANGE_FIRST"].waitForExistence(timeout: 5))
        capture("turn-change-detail-dark-narrow-large-text", app: app)
        app.buttons["下一个文件"].tap()
        XCTAssertTrue(app.staticTexts["+CHANGE_SECOND"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["turn-change-page"].label, "2 / 3")
        capture("turn-change-reduced-motion-settled", app: app)
        // Large text and reduced motion keep the same close rules.
        let pager = app.otherElements["turn-change-pager"]
        pager.swipeDown(velocity: .fast)
        XCTAssertFalse(pager.waitForNonExistence(timeout: 1))
        let grip = app.staticTexts["本轮文件差异"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        grip.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
        XCTAssertTrue(pager.waitForNonExistence(timeout: 5))
        XCTAssertTrue(open.isHittable)
    }

    func testCachedOnlineChatEntryTiming() {
        let app = launch("entry", arguments: ["--measure-chat-entry", "--preview-entry-long-turn"])
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 15))
        for entry in 1...3 {
            let syncsBefore = Int(app.staticTexts["chat-entry-sync-count"].label)!
            card.tap()
            let report = app.staticTexts["chat-entry-metrics"]
            let measured = NSPredicate(format: "label BEGINSWITH %@", "entry=\(entry) ")
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: measured, object: report)], timeout: 15), .completed)
            print("OrbisChatEntry \(report.label)")
            let drawMs = Double(report.label.components(separatedBy: "drawMs=").last!)!
            // Keep content and sync assertions in every run; measure time only on an explicit device baseline.
            if ProcessInfo.processInfo.environment["ORBIS_PERFORMANCE_REGRESSION"] == "1" {
                XCTAssertLessThan(drawMs, entry == 1 ? 1200 : 500)
            }
            XCTAssertTrue(app.staticTexts["ENTRY_LATEST"].isHittable)
            XCTAssertEqual(Int(app.staticTexts["chat-entry-sync-count"].label), syncsBefore + 1)
            if entry == 3 { capture("long-turn-entry-segments", app: app) }
            app.buttons["返回"].firstMatch.tap()
            XCTAssertTrue(card.waitForExistence(timeout: 5))
        }
    }

    // PERF-10: a push builds the long chat before its slide starts, then neither the slide nor a
    // return (back control or swipe) loses frames to main-thread work. Records always print;
    // frame budgets apply only on an explicit device baseline, like the entry timing above.
    func testPageMotionKeepsFramesDuringChatEntryAndReturn() {
        assertPageMotionKeepsFramesDuringChatEntryAndReturn()
    }

    // IOS-CHAT-18: sample in-process from the start of the entry slide, since
    // XCUI's idle wait hides transient reflow. The preview flag selects the real
    // system TabView path; only a Duo device can verify its vertical placement.
    func testSystemTabChatReentryKeepsMessageGeometryStable() throws {
        let app = launch("entry", arguments: ["--preview-fold-closed", "--preview-entry-long-turn",
                                              "--preview-scroll-frames", "--preview-entry-frames"])
        defer { app.terminate() }
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 15))
        for entry in 1...3 {
            card.tap()
            let samples = try chatScrollFrames(app)
            XCTAssertGreaterThan(samples.count, 6)
            XCTAssertLessThan(try XCTUnwrap(samples.first).time, 0.05,
                              "Sampling must start with the slide, not after XCUI becomes idle")
            var comparisons = 0
            for (before, after) in zip(samples, samples.dropFirst()) {
                for (id, frame) in after.cells ?? [:] {
                    guard let previous = before.cells?[id] else { continue }
                    comparisons += 1
                    XCTAssertEqual(frame[0], previous[0], accuracy: 1,
                                   "Entry \(entry): message moved vertically: \(id)")
                    XCTAssertEqual(frame[1], previous[1], accuracy: 1,
                                   "Entry \(entry): message width changed: \(id)")
                    XCTAssertEqual(frame[2], previous[2], accuracy: 1,
                                   "Entry \(entry): message height changed: \(id)")
                }
            }
            XCTAssertGreaterThan(comparisons, 6, "Compare actual native cells throughout entry")
            XCTAssertTrue(app.staticTexts["ENTRY_LATEST"].isHittable)
            let attachment = XCTAttachment(string: (app.buttons["chat-title"].value as? String) ?? "")
            attachment.name = "SYSTEM_TAB_ENTRY_\(entry)"
            attachment.lifetime = .keepAlways
            add(attachment)
            app.buttons["返回"].firstMatch.tap()
            XCTAssertTrue(card.waitForExistence(timeout: 5))
        }
    }

    // IOS-CHAT-10-R1: two appearance callbacks for one prepared token must retain
    // the complete entry slide and both existing return paths.
    func testRepeatedPageAppearanceDoesNotRestartTheEntryAnimation() {
        assertPageMotionKeepsFramesDuringChatEntryAndReturn(arguments: ["--preview-repeat-page-appearance"])
    }

    private func assertPageMotionKeepsFramesDuringChatEntryAndReturn(arguments: [String] = []) {
        let app = launch("entry", arguments: ["--measure-page-motion", "--preview-entry-long-turn"] + arguments)
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 15))
        let report = app.staticTexts["page-motion-metrics"]
        let budget = ProcessInfo.processInfo.environment["ORBIS_PERFORMANCE_REGRESSION"] == "1"
        var count = 0
        func record(_ kind: String) -> [String: Double] {
            count += 1
            let done = NSPredicate(format: "label BEGINSWITH %@", "count=\(count);")
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: done, object: report)], timeout: 10), .completed)
            print("OrbisPageMotion \(kind) \(report.label)")
            let values = Dictionary(uniqueKeysWithValues: report.label.split(separator: ";").compactMap { part -> (String, Double)? in
                let pair = part.split(separator: "=", maxSplits: 1)
                guard pair.count == 2, let number = Double(pair[1]) else { return nil }
                return (String(pair[0]), number)
            })
            XCTAssertGreaterThan(values["frames"] ?? 0, 3, "the motion must be measured over its own frames")
            if budget {
                XCTAssertEqual(values["long"], 0, kind + " dropped frames")
                XCTAssertLessThan(values["maxGapMs"] ?? .infinity, 34, kind)
            }
            return values
        }
        for entry in 1...2 {
            card.tap()
            let push = record("push-\(entry)")
            XCTAssertGreaterThan(push["startMs"] ?? 0, 0, "the slide starts after the page is built")
            XCTAssertTrue(app.staticTexts["ENTRY_LATEST"].waitForExistence(timeout: 5))
            if entry == 1 {
                app.buttons["返回"].firstMatch.tap()
            } else {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
                    .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)),
                           withVelocity: .slow, thenHoldForDuration: 0.1)
            }
            _ = record(entry == 1 ? "return-control" : "return-swipe")
            XCTAssertTrue(card.waitForExistence(timeout: 5))
            XCTAssertTrue(card.isHittable)
        }
    }

    func testClosedDisclosureDefersWorkAcrossChatReentryAndRetainsState() {
        let app = launch("disclosure")
        let disclosure = app.buttons["展开Detail 0"]
        XCTAssertTrue(disclosure.waitForExistence(timeout: 8))
        for _ in 0..<3 {
            app.buttons["Sample"].tap()
            XCTAssertEqual(app.staticTexts["disclosure-counts"].label, "builds=0 layouts=0")
            app.buttons["Reopen"].tap()
        }
        disclosure.tap()
        let counter = app.buttons["disclosure-counter"].firstMatch
        XCTAssertTrue(counter.waitForExistence(timeout: 3))
        XCTAssertTrue(counter.isHittable)
        counter.tap()
        XCTAssertEqual(counter.label, "Count 1")
        app.buttons["Sample"].tap()
        XCTAssertFalse(app.staticTexts["disclosure-counts"].label.contains("builds=0"))
        XCTAssertFalse(app.staticTexts["disclosure-counts"].label.contains("layouts=0"))
        app.buttons["收起Detail 0"].tap()
        XCTAssertFalse(counter.isHittable)
        app.buttons["Update"].tap()
        disclosure.tap()
        XCTAssertEqual(counter.label, "Count 1")
        XCTAssertTrue(app.staticTexts["Updated body"].firstMatch.isHittable)
    }
    func testChatHeaderKeepsNavigationActionsWithoutManualRefresh() throws {
        let app = launch("chat", arguments: ["--preview-slow-sync"])
        let title = app.descendants(matching: .any)["chat-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["历史与分支"].exists)
        XCTAssertTrue(app.buttons["下载"].exists)
        XCTAssertFalse(app.buttons["刷新"].exists)
    }
    func testCompactionStatusInHomeChatAndDrawer() {
        for dark in [false, true] {
            let app = launch("home", dark: dark, arguments: ["--preview-compacting", "--preview-slow-sync"])
            let card = app.buttons["home-runtime-preview-codex"]
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            XCTAssertTrue(card.staticTexts["压缩中"].exists)
            capture("compaction-home-\(dark ? "dark" : "light")", app: app)
            card.tap()
            let title = app.descendants(matching: .any)["chat-title"].firstMatch
            XCTAssertTrue(title.waitForExistence(timeout: 8))
            XCTAssertTrue(title.label.contains("压缩中"))
            let frame = title.frame
            XCTAssertFalse(app.buttons["刷新"].exists)
            XCTAssertTrue(title.label.contains("压缩中"))
            XCTAssertEqual(frame, title.frame)
            capture("compaction-chat-\(dark ? "dark" : "light")", app: app)
            XCTAssertEqual(frame, title.frame)
            app.buttons["返回"].firstMatch.tap()
            app.buttons["打开会话目录"].tap()
            XCTAssertTrue(app.staticTexts["压缩中"].firstMatch.waitForExistence(timeout: 5))
            capture("compaction-drawer-\(dark ? "dark" : "light")", app: app)
            app.terminate()
        }
    }
    // S49 / SC70: the raised card offers a start action while empty and enters
    // the existing launch page without fabricating a first user message.
    func testEmptyDraftStartsWithoutAFirstMessage() {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-launch-slow"])
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        app.buttons["home-new-session"].tap()
        let start = app.buttons["draft-send"]
        XCTAssertTrue(start.waitForExistence(timeout: 4))
        XCTAssertTrue(waitUntilEnabled(start, timeout: 3))
        XCTAssertEqual(start.label, "启动")
        XCTAssertFalse(app.staticTexts["发出第一句话，才会在电脑上创建这个会话"].exists)
        let input = app.descendants(matching: .any)["draft-message"].firstMatch
        input.tap(); input.typeText("a")
        XCTAssertEqual(start.label, "发送")
        input.typeText(XCUIKeyboardKey.delete.rawValue)
        XCTAssertEqual(start.label, "启动")
        capture("draft-empty-start", app: app)
        start.tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 3))
        XCTAssertFalse(app.staticTexts["等待会话启动"].exists)
        XCTAssertTrue(input.waitForNonExistence(timeout: 3))
        capture("draft-empty-launched", app: app)
    }

    func testHomeDirectorySearchAndNewSession() {
        let app = launch("home")
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 8))
        app.buttons["打开会话目录"].tap()
        let search = app.textFields["搜索目录或会话"]
        XCTAssertTrue(search.waitForExistence(timeout: 3)); search.tap(); search.typeText("no-matching-session")
        XCTAssertTrue(app.staticTexts["没有匹配的会话"].waitForExistence(timeout: 3))
        app.buttons["清除搜索"].tap()
        app.buttons["新建会话"].firstMatch.tap()
        XCTAssertTrue(app.descendants(matching: .any)["session-draft"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["draft-send"].exists)
        XCTAssertTrue(app.buttons["draft-send"].isEnabled)
        XCTAssertEqual(app.buttons["draft-send"].label, "启动")
        capture("new-session-local-draft", app: app)
    }

    /// SC84: saving keeps the confirmed model and a separate progress mark; header geometry and send prerequisites remain stable.
    func testModelSwitchShowsTheChoiceWithItsMarkWithoutMovingTheHeader() {
        let app = launch("chat", arguments: ["--preview-reduce-motion"])
        let title = app.descendants(matching: .any)["chat-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        let before = title.frame
        // V10 r27 / §6.2：切换中发送的消息立即出现并清空输入，标明在等模型切换。
        let text = "等模型切好再发"
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        composer.tap(); composer.typeText(text)
        // Start the real operation after keyboard setup, so slow device automation
        // cannot exhaust its unchanged 15-second confirmation deadline beforehand.
        title.tap(); app.buttons["session-config-model"].tap()
        let choice = app.buttons["session-config-option-model-a"]
        if !choice.isHittable { app.scrollViews["session-model-configuration"].swipeUp() }
        choice.tap()
        XCTAssertTrue(app.staticTexts["模型与深度"].waitForNonExistence(timeout: 3))
        XCTAssertEqual(title.frame.minY, before.minY, accuracy: 1)
        XCTAssertEqual(title.frame.height, before.height, accuracy: 1)
        capture("model-switching-header", app: app)
        app.buttons["发送消息"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts[text].waitForExistence(timeout: 1))
        XCTAssertTrue(app.staticTexts["等待模型切换"].waitForExistence(timeout: 1))
        XCTAssertEqual((composer.value as? String)?.contains(text), false)
        capture("model-switching-waiting-send", app: app)
        title.tap()
        let fact = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "默认模型，保存中")).firstMatch
        XCTAssertTrue(fact.waitForExistence(timeout: 3))
        capture("model-switching-facts", app: app)
    }

    // SC84: real header/sheet interaction preserves unsent input, separates this
    // turn from the next choice, and safely falls back with an older Host.
    func testSessionModelPanelSeparatesTurnsAndPreservesDraft() {
        for legacy in [false, true] {
            let args = ["--preview-current-turn", "--preview-reduce-motion"] + (legacy ? ["--preview-old-turn-host"] : [])
            let app = launch("chat", arguments: args)
            let title = app.descendants(matching: .any)["chat-title"].firstMatch
            let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
            XCTAssertTrue(composer.waitForExistence(timeout: 8))
            composer.tap(); composer.typeText("keep config draft")
            title.tap()
            XCTAssertTrue(app.staticTexts["模型与深度"].waitForExistence(timeout: 5))
            XCTAssertEqual(app.staticTexts["session-current-model"].label, legacy ? "模型未确认" : "GPT-5.3")
            XCTAssertEqual(app.staticTexts["session-selected-model"].label, "GPT-5.4")
            XCTAssertTrue(app.staticTexts["本轮使用"].exists)
            XCTAssertTrue(app.staticTexts[legacy ? "当前所选" : "下轮使用"].exists)
            capture(legacy ? "session-config-old-host" : "session-config-current-next", app: app)
            app.buttons["session-config-model"].tap()
            let option = app.buttons["session-config-option-model-a"]
            if !option.isHittable { app.scrollViews["session-model-configuration"].swipeUp() }
            XCTAssertTrue(option.waitForExistence(timeout: 5)); option.tap()
            XCTAssertTrue(app.staticTexts["模型与深度"].waitForNonExistence(timeout: 3))
            XCTAssertEqual(composer.value as? String, "keep config draft")
            XCTAssertTrue((title.value as? String)?.contains(legacy ? "模型未确认" : "GPT-5.3") == true)
            XCTAssertTrue((title.value as? String)?.contains("保存中") == true)
            app.terminate()
        }
    }

    // SC86: an unchanged running selection must not create a next-turn section.
    func testUnchangedSessionModelPanelShowsOneConfiguration() {
        let app = launch("chat", arguments: ["--preview-current-turn", "--preview-unchanged-turn", "--preview-reduce-motion"])
        let title = app.descendants(matching: .any)["chat-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 8)); title.tap()
        XCTAssertTrue(app.staticTexts["模型与深度"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["session-current-model"].label, "GPT-5.4")
        XCTAssertFalse(app.staticTexts["session-selected-model"].exists)
        XCTAssertFalse(app.staticTexts["下轮使用"].exists)
        XCTAssertFalse(app.staticTexts["后续选择"].exists)
        capture("session-config-unchanged", app: app)
    }

    /// V10 r27 / ADR-0049 §6.1–§6.2：附件还在上传时发送，气泡立即出现并带着附件（缩略图、文件名、进度），
    /// 输入框清空；上传完成后正文与附件一起提交，权威行替换本地行。
    func testSendingWhileUploadingShowsTheAttachmentInTheBubbleAndSubmitsTogether() {
        let app = launch("chat", arguments: ["--preview-upload-waiting"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        // 夹具在输入框挂上一个上传中的图片。
        XCTAssertTrue(app.buttons["移除附件 截图.png"].waitForExistence(timeout: 5))
        let text = "看看这张截图"
        composer.tap(); composer.typeText(text)
        let send = app.buttons["发送消息"].firstMatch
        XCTAssertTrue(waitUntilEnabled(send, timeout: 2), "附件上传中也可以发送")
        send.tap()
        XCTAssertTrue(app.staticTexts[text].waitForExistence(timeout: 1))
        // 气泡的标识会覆盖子元素的标识；简体中文下系统以顿号合并“文件名、状态”。
        let chip = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "截图.png、")).firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: 1))
        XCTAssertTrue(chip.label.contains("截图.png"), chip.label)
        XCTAssertTrue(chip.label.contains("上传中"), chip.label)
        XCTAssertFalse(app.buttons["移除附件 截图.png"].exists, "附件随消息离开输入框")
        XCTAssertEqual((composer.value as? String)?.contains(text), false)
        let waiting = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "上传中：截图.png")).firstMatch
        XCTAssertTrue(waiting.exists)
        capture("upload-waiting-bubble", app: app)
        let progressed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "90%"), object: chip)
        XCTAssertEqual(XCTWaiter().wait(for: [progressed], timeout: 5), .completed, "气泡内进度随上传推进")
        capture("upload-waiting-progress", app: app)
        let committed = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "orbis-uploads/aaaa/截图.png")).firstMatch
        XCTAssertTrue(committed.waitForExistence(timeout: 6), "上传完成后正文与附件一起提交")
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: waiting)
        XCTAssertEqual(XCTWaiter().wait(for: [gone], timeout: 3), .completed)
        // 权威行的正文带上了附件路径；本地行已被替换，这句话只出现一次。
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", text)).count, 1, "权威行替换本地行，只出现一次")
        capture("upload-waiting-committed", app: app)
    }

    /// V10 r27 / ADR-0049 §6.2：上传失败只让所属消息转失败并写明附件，后面的纯文本按顺序继续提交；
    /// “放回输入框”让正文与附件一起回到输入框。
    func testFailedUploadFailsOnlyItsMessageAndRestoreReturnsTextAndAttachment() {
        let app = launch("chat", arguments: ["--preview-upload-waiting=fail"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["移除附件 截图.png"].waitForExistence(timeout: 5))
        let first = "带附件的消息", second = "后面这条纯文本"
        let send = app.buttons["发送消息"].firstMatch
        composer.tap(); composer.typeText(first)
        XCTAssertTrue(waitUntilEnabled(send, timeout: 2)); send.tap()
        XCTAssertTrue(app.staticTexts[first].waitForExistence(timeout: 1))
        composer.typeText(second)
        XCTAssertTrue(waitUntilEnabled(send, timeout: 2)); send.tap()
        XCTAssertTrue(app.staticTexts[second].waitForExistence(timeout: 1))
        XCTAssertTrue(app.staticTexts["等待前一条发送"].waitForExistence(timeout: 1), "后一条不越过前一条")
        capture("upload-fail-ordered", app: app)
        let failure = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "附件上传失败：截图.png")).firstMatch
        XCTAssertTrue(failure.waitForExistence(timeout: 8))
        let ordered = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.staticTexts["等待前一条发送"])
        XCTAssertEqual(XCTWaiter().wait(for: [ordered], timeout: 3), .completed, "附件失败只影响所属消息，后面的继续提交")
        capture("upload-fail-only-its-message", app: app)
        let restore = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "pending-restore-")).firstMatch
        XCTAssertTrue(restore.waitForExistence(timeout: 2))
        restore.tap()
        XCTAssertTrue(app.buttons["移除附件 截图.png"].waitForExistence(timeout: 2), "附件回到输入框")
        XCTAssertEqual((composer.value as? String)?.contains(first), true, "正文回到输入框")
        XCTAssertFalse(failure.exists)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", second)).count, 1)
        capture("upload-fail-restored", app: app)
    }

    /// A1–A4（V07、V12、V22）：回答状态、启动中与启动失败原位在浅 / 深色、XXXL、减少动画下语义一致，截图供 L4 审阅。
    func testOptimisticStatesAcrossAppearances() {
        let appearances: [(String, Bool, [String])] = [
            ("light", false, []),
            ("dark", true, []),
            ("xxxl", false, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]),
            ("reduce-motion", false, ["--preview-reduce-motion"]),
        ]
        for (name, dark, options) in appearances {
            let approval = launch("approval", dark: dark, arguments: options)
            let allow = approval.buttons["允许"]
            XCTAssertTrue(allow.waitForExistence(timeout: 8), name)
            let composer = approval.descendants(matching: .any)["chat-composer"].firstMatch
            let before = composer.frame
            allow.tap()
            let status = approval.descendants(matching: .any)["interaction-status"].firstMatch
            XCTAssertTrue(status.waitForExistence(timeout: 2), name)
            XCTAssertTrue(status.label.contains("正在发送…"), "\(name): \(status.label)")
            XCTAssertFalse(status.label.contains("已允许"), name)
            XCTAssertEqual(composer.frame.minY, before.minY, accuracy: 1, name)
            capture("optimistic-respond-" + name, app: approval)
            approval.terminate()

            // The dedicated launch/retry regression covers the default light appearance.
            if name != "light" {
                let home = openNewPiSession(dark: dark, arguments: ["--preview-launch-fail"] + options)
                let starting = home.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "启动中")).firstMatch
                XCTAssertTrue(starting.waitForExistence(timeout: 2), name)
                capture("optimistic-launch-starting-" + name, app: home)
                _ = waitForSessionLaunchFailure(home)
                capture("optimistic-launch-failed-" + name, app: home)
                home.terminate()
            }

            // 上传中发送：气泡内的缩略图、文件名与进度在各外观下完整显示（V10 r27）。
            let chat = launch("chat", dark: dark, arguments: ["--preview-upload-waiting"] + options)
            let chatComposer = chat.descendants(matching: .any)["chat-composer"].firstMatch
            XCTAssertTrue(chatComposer.waitForExistence(timeout: 8), name)
            XCTAssertTrue(chat.buttons["移除附件 截图.png"].waitForExistence(timeout: 5), name)
            chatComposer.tap(); chatComposer.typeText("看图")
            let send = chat.buttons["发送消息"].firstMatch
            XCTAssertTrue(waitUntilEnabled(send, timeout: 2), name)
            send.tap()
            let chip = chat.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "截图.png、")).firstMatch
            XCTAssertTrue(chip.waitForExistence(timeout: 2), name)
            XCTAssertTrue(chip.frame.width > 0 && chip.frame.maxX <= chat.frame.maxX + 1, name)
            capture("optimistic-upload-waiting-" + name, app: chat)
            chat.terminate()
        }
    }

    // Shared navigation for launch failure, appearance and startup-message regressions.
    private func openNewPiSession(dark: Bool = false, arguments: [String]) -> XCUIApplication {
        let app = launch("home", dark: dark, arguments: arguments)
        XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8))
        app.buttons["home-new-session"].tap()
        let pi = app.buttons["draft-agent-pi"]
        XCTAssertTrue(pi.waitForExistence(timeout: 3)); pi.tap()
        let input = app.descendants(matching: .any)["draft-message"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 3)); input.tap(); input.typeText("开始测试会话")
        let send = app.buttons["draft-send"]
        XCTAssertTrue(waitUntilEnabled(send, timeout: 3)); send.tap()
        return app
    }

    private func waitForSessionLaunchFailure(_ app: XCUIApplication) -> XCUIElement {
        let failure = app.staticTexts["启动失败"].firstMatch
        XCTAssertTrue(failure.waitForExistence(timeout: 5))
        let info = app.buttons["查看启动失败说明"].firstMatch
        XCTAssertTrue(info.waitForExistence(timeout: 3))
        XCTAssertTrue(info.isHittable)
        info.tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "所选助手尚未就绪")).firstMatch.waitForExistence(timeout: 3))
        if app.buttons["知道了"].exists { app.buttons["知道了"].tap() }
        XCTAssertTrue(app.buttons["launch-retry"].isHittable)
        XCTAssertTrue(app.buttons["launch-back"].isHittable)
        return failure
    }

    /// V12 r27 / ADR-0049 §6.8：确认新建后立即进入聊天页并显示“启动中”，输入框可用；Host 拒绝时在原位说明，
    /// “重试”用同一目标发起新请求，“返回”回到首页。
    func testNewSessionEntersChatAtOnceAndFailureOffersRetryInPlace() {
        let app = openNewPiSession(arguments: ["--preview-launch-fail"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 2), "The chat page must open before the Host answers")
        let starting = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "启动中")).firstMatch
        XCTAssertTrue(starting.waitForExistence(timeout: 1))
        let title = app.descendants(matching: .any)["chat-title"].firstMatch
        XCTAssertTrue(title.label.contains("开始测试会话"), title.label)
        XCTAssertFalse(title.label.contains("launch:"), title.label)
        capture("launch-starting", app: app)
        let failure = waitForSessionLaunchFailure(app)
        let notice = app.descendants(matching: .any)["launch-notice"].firstMatch
        let transcript = app.collectionViews["chat-transcript-native"].firstMatch.exists
            ? app.collectionViews["chat-transcript-native"].firstMatch : app.scrollViews.firstMatch
        let firstMessage = transcript.staticTexts["开始测试会话"].firstMatch
        XCTAssertTrue(notice.exists && firstMessage.waitForExistence(timeout: 2))
        XCTAssertLessThanOrEqual(notice.frame.maxY, firstMessage.frame.minY + 2,
                                 "Launch failure card must sit above the preserved first message")
        capture("launch-failed", app: app)
        app.buttons["launch-retry"].tap()
        XCTAssertTrue(starting.waitForExistence(timeout: 1))
        XCTAssertFalse(failure.exists, "Retrying starts a new request in place")
        XCTAssertTrue(failure.waitForExistence(timeout: 5))
        app.buttons["launch-back"].tap()
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
        XCTAssertFalse(composer.exists)
    }
    /// V10 / V12 r27（ADR-0049 §6.2、§6.8）：启动中写的消息立即出现并标明“等待会话启动”，输入框清空；
    /// 会话上线后切到真实会话，消息按 Host 身份落地且只出现一次。
    func testSendingWhileTheSessionStartsWaitsAndSubmitsOnceItIsOnline() {
        let app = openNewPiSession(arguments: ["--preview-launch-slow"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 2))
        let starting = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "启动中")).firstMatch
        XCTAssertTrue(starting.waitForExistence(timeout: 1))
        let text = "启动中就发出的消息"
        composer.tap(); composer.typeText(text)
        let send = app.buttons["发送消息"].firstMatch
        XCTAssertTrue(waitUntilEnabled(send, timeout: 2), "启动中也可以发送")
        send.tap()
        XCTAssertTrue(app.staticTexts[text].waitForExistence(timeout: 1))
        XCTAssertTrue(app.staticTexts["等待会话启动"].waitForExistence(timeout: 1))
        XCTAssertEqual((composer.value as? String)?.contains(text), false)
        capture("launch-waiting-send", app: app)
        // 夹具在出现等待中的消息 3 秒后让会话上线；输入框保持焦点，上线后直接接着输入。
        let online = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.staticTexts["等待会话启动"])
        XCTAssertEqual(XCTWaiter().wait(for: [online], timeout: 8), .completed, "会话上线后写入通道")
        let title = app.descendants(matching: .any)["chat-title"].firstMatch
        let switched = XCTNSPredicateExpectation(predicate: NSPredicate(format: "NOT (label CONTAINS %@)", "启动中"), object: title)
        XCTAssertEqual(XCTWaiter().wait(for: [switched], timeout: 3), .completed, title.label)
        let field = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 2))
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        XCTAssertEqual(field.value(forKey: "hasKeyboardFocus") as? Bool, true, "会话上线后输入框保持焦点")
        field.typeText("继续输入")
        XCTAssertEqual((field.value as? String)?.contains("继续输入"), true, "上线后不用重新点输入框就能继续输入")
        let landed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == 1"), object: app.staticTexts.matching(NSPredicate(format: "label == %@", text)))
        XCTAssertEqual(XCTWaiter().wait(for: [landed], timeout: 3), .completed)
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == 0"),
                                                object: app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "pending-status-")))
        XCTAssertEqual(XCTWaiter().wait(for: [settled], timeout: 5), .completed, "权威行替换本地行")
        capture("launch-waiting-landed", app: app)
    }
    func testNewSessionOffersLaunchableDeepSeekBeforeBackendIsReady() {
        let appearances: [(String, Bool, [String])] = [
            ("light", false, []),
            ("dark", true, []),
            ("xxxl", false, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]),
            ("reduce-motion", false, ["--preview-reduce-motion"]),
        ]
        for (name, dark, options) in appearances {
            let app = launch("home", dark: dark, arguments: ["--preview-launchable-dsh"] + options)
            XCTAssertTrue(app.buttons["home-new-session"].waitForExistence(timeout: 8), name)
            app.buttons["home-new-session"].tap()
            let deepSeek = app.buttons["draft-agent-dsh"]
            XCTAssertTrue(deepSeek.waitForExistence(timeout: 3), name)
            XCTAssertTrue(deepSeek.isEnabled, name)
            deepSeek.tap()
            XCTAssertTrue(deepSeek.isSelected)
            XCTAssertTrue(app.descendants(matching: .any)["draft-message"].exists, name)
            capture("new-session-launchable-deepseek-\(name)", app: app)
            app.terminate()
        }
    }
    func testHomeKeepsCardsAfterDirectoryReplay() {
        let app = launch("home", arguments: ["--preview-home-replay"])
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["局域网"].waitForExistence(timeout: 8))
        XCTAssertTrue(card.exists)
        XCTAssertTrue(app.buttons["home-runtime-preview-pi"].exists)
        XCTAssertFalse(app.staticTexts["正在加载会话…"].exists)
        XCTAssertTrue(card.isEnabled)
        card.tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 3))
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(card.waitForExistence(timeout: 3))
        capture("home-after-directory-replay", app: app)
    }
    func testHomePublishesCompleteSnapshotsWithoutReturningToLoading() {
        let app = launch("home", arguments: ["--preview-home-staged"])
        let preparing = app.descendants(matching: .any)["home-loading-skeleton"].firstMatch
        let syncing = app.descendants(matching: .any).matching(identifier: "home-connection-indicator")
            .matching(NSPredicate(format: "value == %@", "正在同步")).firstMatch
        let pill = app.descendants(matching: .any)["home-connection-pill"].firstMatch
        let list = app.scrollViews["home-session-list"]
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(preparing.waitForExistence(timeout: 3))
        XCTAssertTrue(list.exists)
        // No status row between the computer row and the list: first-load status lives in the list area.
        XCTAssertLessThanOrEqual(list.frame.minY - pill.frame.maxY, 10)
        XCTAssertGreaterThanOrEqual(preparing.frame.minY, list.frame.minY)
        XCTAssertFalse(syncing.exists)
        let listFrame = list.frame
        XCTAssertFalse(app.descendants(matching: .any)["home-session-preparing"].exists)
        XCTAssertFalse(app.staticTexts["暂无在线会话"].exists)
        XCTAssertFalse(card.exists)
        capture("home-list-initial-loading", app: app)
        XCTAssertTrue(card.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["home-runtime-preview-pi"].exists)
        XCTAssertTrue(app.buttons["home-runtime-preview-dsh"].exists)
        XCTAssertFalse(preparing.exists)
        XCTAssertEqual(list.frame, listFrame)
        XCTAssertLessThanOrEqual(card.frame.minY - list.frame.minY, 16)
        let cardFrame = card.frame
        // SC53: background sync changes the raised dot's accessible value, keeping text and cards still.
        let pillFrame = pill.frame
        XCTAssertTrue(syncing.waitForExistence(timeout: 8))
        XCTAssertFalse(app.staticTexts["正在同步"].exists)
        XCTAssertTrue(app.staticTexts["局域网"].exists)
        XCTAssertEqual(pill.frame, pillFrame)
        XCTAssertTrue(app.staticTexts["对齐移动端的使用体验"].exists)
        XCTAssertFalse(preparing.exists)
        XCTAssertEqual(list.frame, listFrame)
        XCTAssertEqual(card.frame.minY, cardFrame.minY, accuracy: 0.5)
        XCTAssertFalse(app.staticTexts["暂无在线会话"].exists)
        XCTAssertFalse(app.staticTexts["状态待核对"].exists)
        settle(); capture("home-pill-background-sync", app: app)
        XCTAssertTrue(app.staticTexts["已完整切换的会话"].waitForExistence(timeout: 12))
        XCTAssertTrue(card.isEnabled)
        XCTAssertFalse(preparing.exists)
        XCTAssertFalse(syncing.exists)
        XCTAssertTrue(app.staticTexts["局域网"].exists)
        XCTAssertEqual(list.frame, listFrame)
        // The replaced session may re-sort; the list itself still starts at the same place.
        let topCard = ["preview-codex", "preview-pi", "preview-dsh"].map { app.buttons["home-runtime-\($0)"].frame.minY }.min()
        XCTAssertEqual(topCard ?? 0, cardFrame.minY, accuracy: 0.5)
        settle(); capture("home-pill-sync-completed", app: app)
    }
    func testHomeRetriesFailedBackgroundRuntime() {
        let app = launch("home", arguments: ["--preview-home-read-failure"])
        let retry = app.buttons["重新加载会话"]
        XCTAssertTrue(retry.waitForExistence(timeout: 8))
        let list = app.scrollViews["home-session-list"]
        XCTAssertTrue(list.exists)
        let listFrame = list.frame
        // Nothing is published yet, so the failure takes the empty list's place, not a row above it.
        let message = app.staticTexts["会话状态读取失败，请重试"]
        XCTAssertTrue(message.exists)
        XCTAssertGreaterThanOrEqual(message.frame.minY, list.frame.minY)
        XCTAssertFalse(app.staticTexts["同步失败"].exists)
        XCTAssertFalse(app.staticTexts["暂无在线会话"].exists)
        capture("home-session-read-failure", app: app)
        retry.tap()
        XCTAssertTrue(app.buttons["home-runtime-preview-codex"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["home-runtime-preview-pi"].exists)
        XCTAssertFalse(retry.exists)
        XCTAssertFalse(message.exists)
        XCTAssertEqual(list.frame, listFrame)
        capture("home-session-read-recovered", app: app)
    }
    func testHomeBackgroundSyncFailureStaysInConnectionPill() {
        let app = launch("home", arguments: ["--preview-home-background-failure"])
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 8))
        let list = app.scrollViews["home-session-list"]
        let listFrame = list.frame, cardFrame = card.frame
        let failed = app.staticTexts["同步失败"]
        XCTAssertTrue(failed.waitForExistence(timeout: 8))
        let retry = app.buttons["重新加载会话"]
        XCTAssertTrue(retry.exists)
        XCTAssertTrue(retry.isHittable)
        XCTAssertGreaterThanOrEqual(retry.frame.height, 48)
        XCTAssertGreaterThanOrEqual(retry.frame.width, 48)
        XCTAssertLessThanOrEqual(retry.frame.maxY, list.frame.minY + 1)
        XCTAssertFalse(app.staticTexts["会话状态读取失败，请重试"].exists)
        XCTAssertEqual(list.frame, listFrame)
        XCTAssertEqual(card.frame.minY, cardFrame.minY, accuracy: 0.5)
        XCTAssertFalse(app.buttons["home-runtime-preview-pi"].isEnabled)
        settle(); capture("home-pill-sync-failed", app: app)
        retry.tap()
        XCTAssertTrue(waitUntilEnabled(app.buttons["home-runtime-preview-pi"], timeout: 8))
        XCTAssertFalse(failed.exists)
        XCTAssertFalse(retry.exists)
        XCTAssertEqual(list.frame, listFrame)
        XCTAssertEqual(card.frame.minY, cardFrame.minY, accuracy: 0.5)
        settle(); capture("home-pill-sync-recovered", app: app)
    }
    func testHomeInlineStatusInDarkAndLargeText() {
        for (name, dark, category) in [("dark", true, "UICTContentSizeCategoryL"),
                                       ("large", false, "UICTContentSizeCategoryXXXL")] {
            let textSize = ["-UIPreferredContentSizeCategoryName", category]
            let app = launch("home", dark: dark, arguments: ["--preview-home-staged"] + textSize)
            let loading = app.staticTexts["正在加载会话…"]
            let list = app.scrollViews["home-session-list"]
            XCTAssertTrue(loading.waitForExistence(timeout: 3))
            XCTAssertTrue(loading.isHittable)
            XCTAssertTrue(list.exists)
            let listFrame = list.frame
            XCTAssertGreaterThanOrEqual(loading.frame.minY, listFrame.minY)
            capture("home-list-loading-\(name)", app: app)
            XCTAssertTrue(app.buttons["home-runtime-preview-codex"].waitForExistence(timeout: 15))
            let syncing = app.descendants(matching: .any).matching(identifier: "home-connection-indicator")
                .matching(NSPredicate(format: "value == %@", "正在同步")).firstMatch
            XCTAssertTrue(syncing.waitForExistence(timeout: 4))
            XCTAssertFalse(app.staticTexts["正在同步"].exists)
            settle(); capture("home-pill-syncing-\(name)", app: app)
            XCTAssertEqual(list.frame, listFrame)
            app.terminate()

            let failed = launch("home", dark: dark, arguments: ["--preview-home-read-failure"] + textSize)
            let retry = failed.buttons["重新加载会话"]
            XCTAssertTrue(retry.waitForExistence(timeout: 8))
            XCTAssertTrue(retry.isHittable)
            XCTAssertGreaterThanOrEqual(retry.frame.height, 48)
            XCTAssertGreaterThanOrEqual(retry.frame.width, 48)
            capture("home-list-error-\(name)", app: failed)
            retry.tap()
            XCTAssertTrue(failed.buttons["home-runtime-preview-codex"].waitForExistence(timeout: 8))
            XCTAssertEqual(failed.scrollViews["home-session-list"].frame, listFrame)
            failed.terminate()

            let background = launch("home", dark: dark, arguments: ["--preview-home-background-failure"] + textSize)
            let pillRetry = background.buttons["重新加载会话"]
            XCTAssertTrue(background.staticTexts["同步失败"].waitForExistence(timeout: 10))
            XCTAssertTrue(pillRetry.isHittable)
            XCTAssertGreaterThanOrEqual(pillRetry.frame.height, 48)
            XCTAssertGreaterThanOrEqual(pillRetry.frame.width, 48)
            XCTAssertEqual(background.scrollViews["home-session-list"].frame, listFrame)
            settle(); capture("home-pill-error-\(name)", app: background)
            background.terminate()
        }
    }
    func testHomeVerticalDragsScrollFromCardsAndKeepSelection() {
        let app = launch("home", arguments: ["--preview-home-long-list"])
        let list = app.scrollViews["home-session-list"]
        let codex = app.buttons["home-runtime-preview-codex"]
        let pi = app.buttons["home-runtime-preview-pi"]
        XCTAssertTrue(codex.waitForExistence(timeout: 8))
        XCTAssertTrue(pi.isHittable)
        let original = codex.frame
        let piY = pi.frame.minY
        let start = pi.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -12, dy: -140)))
        XCTAssertLessThan(pi.frame.minY, piY - 60, "从卡片起手的竖向拖动必须滚动会话列表")
        XCTAssertFalse(app.staticTexts["会话目录"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["chat-composer"].firstMatch.exists)
        XCTAssertEqual(pi.frame.minX, original.minX, accuracy: 1, "竖拖不能显露关闭区")
        let movedY = pi.frame.minY
        let down = list.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.45))
        down.press(forDuration: 0.05, thenDragTo: down.withOffset(CGVector(dx: 12, dy: 140)))
        XCTAssertGreaterThan(pi.frame.minY, movedY + 60, "向下拖动必须返回较早的会话")
        XCTAssertTrue(codex.isHittable)
        capture("home-list-scrolled-back", app: app)

        codex.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        let selectingY = pi.frame.minY
        let selectingStart = pi.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        selectingStart.press(forDuration: 0.05, thenDragTo: selectingStart.withOffset(CGVector(dx: 0, dy: -140)))
        XCTAssertLessThan(pi.frame.minY, selectingY - 60, "多选时仍可上下滚动")
        XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
        XCTAssertFalse(app.staticTexts["会话目录"].exists)
        capture("home-list-selection-scrolled", app: app)
    }
    func testHomeLongListScrollsToEndInBothAppearances() {
        for dark in [false, true] {
            let textSize = dark ? ["-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue] : []
            let app = launch("home", dark: dark, arguments: ["--preview-home-long-list"] + textSize)
            let list = app.scrollViews["home-session-list"]
            XCTAssertTrue(app.buttons["home-runtime-preview-codex"].waitForExistence(timeout: 8))
            let last = app.buttons["home-runtime-preview-scroll-15"]
            for _ in 0..<8 where !last.isHittable { list.swipeUp() }
            XCTAssertTrue(last.isHittable, "会话列表必须能够滚到最后一项")
            XCTAssertFalse(app.staticTexts["会话目录"].exists)
            capture("home-list-bottom-\(dark ? "dark-xxxl" : "light")", app: app)
            let closeStart = last.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
            closeStart.press(forDuration: 0.05, thenDragTo: closeStart.withOffset(CGVector(dx: -last.frame.width * 0.6, dy: 0)))
            XCTAssertTrue(last.waitForNonExistence(timeout: 5), "滚动后左滑仍应命中起手卡片")
            app.buttons["home-runtime-preview-scroll-14"].tap()
            XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 5),
                          "滚动停止后卡片仍可正常打开")
            app.terminate()
        }
    }
    func testHomeLongPressSelectsAndClosesOnlyCheckedSessions() {
        let app = launch("home")
        let codex = app.buttons["home-runtime-preview-codex"]
        let pi = app.buttons["home-runtime-preview-pi"]
        let dsh = app.buttons["home-runtime-preview-dsh"]
        XCTAssertTrue(codex.waitForExistence(timeout: 8))
        let selectionFrame = codex.frame
        codex.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertEqual(codex.frame, selectionFrame, "长按选择不能移动或改变卡片大小")
        XCTAssertFalse(app.descendants(matching: .any)["chat-composer"].firstMatch.exists)
        pi.tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].waitForExistence(timeout: 3))
        pi.tap()
        XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
        app.buttons["退出多选"].tap()
        XCTAssertTrue(app.buttons["打开会话目录"].exists)
        codex.press(forDuration: 0.8)
        pi.tap()
        capture("home-session-selection", app: app)
        app.buttons["关闭选中会话"].tap()
        XCTAssertTrue(codex.waitForNonExistence(timeout: 5))
        XCTAssertTrue(pi.waitForNonExistence(timeout: 5))
        XCTAssertTrue(dsh.exists)
        XCTAssertTrue(app.buttons["打开会话目录"].exists)
        dsh.tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 3))
    }
    func testHomeShortSwipeReboundsAndLongSwipeClosesOnlyThatRuntime() {
        let app = launch("home")
        let codex = app.buttons["home-runtime-preview-codex"]
        let pi = app.buttons["home-runtime-preview-pi"]
        XCTAssertTrue(codex.waitForExistence(timeout: 8))
        let originalFrame = codex.frame
        capture("home-neumorphic-cards", app: app)
        let start = codex.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -originalFrame.width * 0.30, dy: 0)))
        XCTAssertTrue(codex.exists)
        let rebounded = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            abs(codex.frame.minX - originalFrame.minX) <= 1
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [rebounded], timeout: 3), .completed)
        XCTAssertFalse(app.descendants(matching: .any)["chat-composer"].firstMatch.exists)
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -originalFrame.width * 0.6, dy: 0)))
        XCTAssertTrue(codex.waitForNonExistence(timeout: 5))
        XCTAssertTrue(pi.exists)
        XCTAssertTrue(app.buttons["打开会话目录"].exists)
    }
    /// ADR-0049 §5: the card leaves as soon as the close is sent and returns if the computer rejects it.
    func testSwipeCloseHidesBeforeConfirmationAndRestoresOnRejection() {
        let app = launch("home", arguments: ["--preview-close=slow"])
        let codex = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(codex.waitForExistence(timeout: 8))
        let start = codex.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -codex.frame.width * 0.6, dy: 0)))
        // The preview confirms after 3 s and goes offline 1 s later; the card is already gone.
        XCTAssertTrue(codex.waitForNonExistence(timeout: 1.5))
        capture("home-close-optimistic", app: app)
        XCTAssertFalse(codex.waitForExistence(timeout: 6))
        app.terminate()

        let rejected = launch("home", arguments: ["--preview-close=fail"])
        let card = rejected.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 8))
        let originalFrame = card.frame
        let origin = card.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        origin.press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: -originalFrame.width * 0.6, dy: 0)))
        XCTAssertTrue(card.waitForNonExistence(timeout: 1.5))
        XCTAssertTrue(card.waitForExistence(timeout: 6))
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in abs(card.frame.minX - originalFrame.minX) <= 1 }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 3), .completed)
        XCTAssertTrue(rejected.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "关闭会话未完成")).firstMatch.waitForExistence(timeout: 3))
        capture("home-close-restored", app: rejected)
    }
    /// V11 r27（ADR-0049 §7.4 L4）：关闭后断线，卡片在断线期间保持隐藏；重连后的首个在线列表里会话仍在，
    /// 卡片回到原位置并提示“关闭会话未确认”，不自动再关闭。
    func testCloseKeepsTheCardHiddenThroughADisconnectAndRestoresItWhenStillOnline() {
        let app = launch("home", arguments: ["--preview-close=drop"])
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 8))
        let originalFrame = card.frame
        let origin = card.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        origin.press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: -originalFrame.width * 0.6, dy: 0)))
        XCTAssertTrue(card.waitForNonExistence(timeout: 1.5))
        // 夹具 1 秒后断线、3 秒后重连：断线期间卡片不回来。
        RunLoop.current.run(until: Date().addingTimeInterval(2.5))
        XCTAssertFalse(card.exists, "断线时列表类操作保持呈现")
        capture("home-close-disconnected", app: app)
        XCTAssertTrue(card.waitForExistence(timeout: 6), "重连后的在线列表仍有该会话")
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in abs(card.frame.minX - originalFrame.minX) <= 1 }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 3), .completed)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "关闭会话未确认")).firstMatch.waitForExistence(timeout: 3))
        capture("home-close-reconnected-restored", app: app)
    }
    func testSwipeRightFromLeftSideOpensDirectory() {
        let app = launch("home")
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 8))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.6))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.6)))
        XCTAssertTrue(app.staticTexts["会话目录"].waitForExistence(timeout: 3))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
        // 从会话卡片上起手横拖：只拉出抽屉，不能同时打开卡片对应的会话。
        let card = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "对齐移动端的使用体验")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 3))
        card.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.3)))
        XCTAssertTrue(app.staticTexts["会话目录"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.descendants(matching: .any)["chat-composer"].firstMatch.exists)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        let closeStart = card.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        closeStart.press(forDuration: 0.05, thenDragTo: closeStart.withOffset(CGVector(dx: -card.frame.width * 0.6, dy: 0)))
        XCTAssertTrue(card.waitForNonExistence(timeout: 5), "目录取消横拖后仍须能够左滑关闭会话")
        XCTAssertTrue(app.buttons["打开会话目录"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["chat-composer"].firstMatch.exists)
    }
    func testDraftSurvivesBackNavigationAndSlashRequiresSelection() {
        let app = launch("chat")
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("保留这段草稿")
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
        let runtime = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "对齐移动端的使用体验")).firstMatch
        XCTAssertTrue(runtime.waitForExistence(timeout: 3)); runtime.tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        XCTAssertTrue((composer.value as? String)?.contains("保留这段草稿") == true)
        composer.tap()
        composer.press(forDuration: 1)
        // The standalone slash screen exercises its menu without depending on system edit menus.
        app.terminate()
        let slash = launch("slash")
        XCTAssertTrue(slash.buttons.matching(NSPredicate(format: "label CONTAINS %@", "/compact")).firstMatch.waitForExistence(timeout: 8))
        capture("slash-menu", app: slash)
    }
    func testChatSwipeBackReboundsThenReturnsHome() {
        let app = launch("chat", arguments: ["--probe-accessibility-reach"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.55))
        start.press(forDuration: 0.05,
                    thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.32, dy: 0.55)),
                    withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(composer.isHittable)
        waitReachable(app, "chat-composer|", true)
        waitReachable(app, "|打开会话目录", false)
        capture("chat-swipe-rebounded", app: app)
        start.press(forDuration: 0.05,
                    thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.55)),
                    withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
        XCTAssertFalse(composer.exists)
        capture("chat-swipe-home", app: app)
    }
    // V21 / M14: returning from chat keeps the previously scrolled home card stationary.
    func testScrolledHomeKeepsCardPositionAfterChatReturn() {
        XCUIDevice.shared.orientation = .portrait
        let app = launch("home", arguments: ["--preview-home-long-list", "--preview-viewport-controls"])
        let list = app.scrollViews["home-session-list"]
        XCTAssertTrue(app.buttons["home-runtime-preview-codex"].waitForExistence(timeout: 8))
        settle()
        list.swipeUp()
        settle()
        let candidates = (9...12).map { app.buttons["home-runtime-preview-scroll-\($0)"] }
        let card = candidates.first(where: {
            let frame = $0.frame
            return $0.exists && frame.minY >= list.frame.minY && frame.maxY <= list.frame.maxY
        })
        guard let card else {
            return XCTFail("no fully visible card after scrolling; list=\(list.frame); app=\(app.frame)")
        }
        let before = card.frame
        // XCTest's hit-test snapshot can mark a visible SwiftUI button as non-hittable
        // on the iPad split layout. Tap the visible point and still require chat to open.
        app.coordinate(withNormalizedOffset: CGVector(dx: before.midX / app.frame.width,
                                                       dy: before.midY / app.frame.height)).tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 3))
        // The root stays live under chat; its updated sessions must be present on return.
        let insert = app.buttons["preview-list-insert"]
        insert.tap()
        XCTAssertEqual(insert.value as? String, "1", "the synthetic update must actually be dispatched underneath chat")
        settle()
        // On iPad the persistent session directory occupies the left side; begin
        // the back gesture inside the chat surface rather than in that sidebar.
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: app.frame.width > 600 ? 0.42 : 0.15, dy: 0.55))
        start.press(forDuration: 0.05,
                    thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.55)),
                    withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertTrue(card.waitForExistence(timeout: 3))
        XCTAssertEqual(card.frame.minY, before.minY, accuracy: 1)
        settle()
        XCTAssertEqual(card.frame.minY, before.minY, accuracy: 1)
        let inserted = app.buttons["home-runtime-preview-new"]
        let listAfterReturn = app.scrollViews["home-session-list"]
        // The synthetic session has the newest modifiedAt, so it is above the retained viewport.
        for _ in 0..<8 where !inserted.exists { listAfterReturn.swipeDown() }
        XCTAssertTrue(inserted.exists, "a home session added underneath chat must appear when returning")
        capture("scrolled-home-after-chat-return", app: app)
    }
    // ADR-0046 §6 / V21: a session closing above the viewport does not move the cards being read.
    func testHomeViewportStaysWhenSessionsChangeAboveIt() {
        let app = launch("home", arguments: ["--preview-home-long-list", "--preview-home-remove-later"])
        let list = app.scrollViews["home-session-list"]
        let top = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(top.waitForExistence(timeout: 8))
        list.swipeUp()
        settle()
        let candidates = (4...15).map { app.buttons["home-runtime-preview-scroll-\($0)"] }
        guard let card = candidates.first(where: { $0.exists && $0.isHittable && $0.frame.minY > list.frame.minY + 40 }) else {
            return XCTFail("no fully visible card after scrolling")
        }
        let before = card.frame
        XCTAssertFalse(top.isHittable)
        XCTAssertTrue(top.waitForNonExistence(timeout: 12))
        settle()
        XCTAssertEqual(card.frame.minY, before.minY, accuracy: 1)
        capture("home-viewport-after-removal", app: app)
    }

    // ADR-0058 M16: a queued download flies from the tap toward the chat's download button.
    func testDownloadFlightStartsAtTapAndEndsAtButton() {
        let app = launch("chat", arguments: ["--preview-chat-artifact", "--preview-slow-flight", "--preview-flight-probe"])
        let file = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "report")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 8))
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        let composerFrame = composer.frame
        let origin = file.frame
        file.tap()
        let target = app.buttons["chat-downloads"]
        let metrics = flightMetrics(target)
        XCTAssertEqual(metrics["mode"], "flight")
        XCTAssertEqual(Double(metrics["fromX"] ?? "") ?? -1, Double(origin.midX), accuracy: 4)
        XCTAssertEqual(Double(metrics["fromY"] ?? "") ?? -1, Double(origin.midY), accuracy: 4)
        XCTAssertEqual(Double(metrics["toX"] ?? "") ?? -1, Double(target.frame.midX), accuracy: 4)
        XCTAssertEqual(Double(metrics["toY"] ?? "") ?? -1, Double(target.frame.midY), accuracy: 4)
        capture("download-flight-midway", app: app)
        // The flight takes no taps and moves nothing beneath it.
        XCTAssertEqual(composer.frame, composerFrame)
        XCTAssertTrue(app.buttons["chat-downloads"].isHittable)
        app.buttons["chat-downloads"].tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "report")).firstMatch.waitForExistence(timeout: 3))
        capture("download-flight-task-listed", app: app)
    }

    func testDownloadFlightWithReducedMotionHighlightsWithoutFlying() {
        let app = launch("chat", arguments: ["--preview-chat-artifact", "--preview-reduce-motion", "--preview-flight-probe"])
        let file = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "report")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 8)); file.tap()
        let metrics = flightMetrics(app.buttons["chat-downloads"])
        XCTAssertEqual(metrics["mode"], "highlight")
        XCTAssertEqual(metrics["count"], "0")
        capture("download-reduced-motion-no-flight", app: app)
        app.buttons["chat-downloads"].tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "report")).firstMatch.waitForExistence(timeout: 3))
    }

    // S45 / SC66: history offers no downloads entry; a file in its preview still queues a task,
    // which the chat's downloads page lists.
    func testHistoryFileDownloadQueuesWithoutADownloadsEntry() {
        let app = launch("history", arguments: ["--preview-chat-artifact", "--preview-history-artifact"])
        XCTAssertTrue(app.buttons["筛选历史"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["history-downloads"].exists)
        let node = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "梳理页面和交互")).firstMatch
        XCTAssertTrue(node.waitForExistence(timeout: 8)); node.tap()
        let file = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "report")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 5))
        file.tap()
        capture("history-file-download-without-entry", app: app)
        app.buttons["返回"].firstMatch.tap()
        let downloads = app.buttons["chat-downloads"]
        XCTAssertTrue(downloads.waitForExistence(timeout: 3))
        downloads.tap()
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "download-card-")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 3), "The history file download must be queued")
    }

    // SC134: the explanation is on demand and remains available when sharing cannot be enabled.
    func testDeviceUsageSharingInfoWorksWhileSharingIsUnavailable() {
        let app = launch("status")
        let settings = app.descendants(matching: .any)["settings-page"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 8))
        let info = app.buttons["settings-device-telemetry-info"]
        for _ in 0..<10 where !info.isHittable { settings.swipeUp() }
        XCTAssertTrue(info.waitForExistence(timeout: 4))
        let toggle = app.switches["settings-device-telemetry"]
        XCTAssertTrue(toggle.exists)
        XCTAssertEqual(toggle.label, "设备使用统计")
        XCTAssertFalse(toggle.isEnabled)
        let originalValue = toggle.value as? String
        let explanation = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "规划服务器开支")).firstMatch
        XCTAssertFalse(explanation.exists)
        info.tap()
        XCTAssertTrue(explanation.waitForExistence(timeout: 4))
        XCTAssertTrue(explanation.label.contains("此设备的收发流量"))
        XCTAssertTrue(explanation.label.contains("不会收集聊天内容、文件内容或密码"))
        capture("SC134-device-usage-info", app: app)
        app.buttons["知道了"].tap()
        XCTAssertTrue(explanation.waitForNonExistence(timeout: 4))
        XCTAssertEqual(toggle.value as? String, originalValue)
        XCTAssertFalse(toggle.isEnabled)
    }

    // ADR-0070 / S37: the header keeps downloads and local draft creation; settings is a root,
    // and computers are added or unpaired only from the drawer's computer menu.
    func testSettingsPageOrderAndSingleHostMenu() {
        let app = launch("home", arguments: ["--preview-hosts=2"])
        let settings = app.buttons["root-tab-settings"]
        XCTAssertTrue(settings.waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["home-downloads"].exists)
        XCTAssertFalse(app.buttons["更多操作"].exists)
        XCTAssertFalse(app.buttons["home-connection-pill"].exists)
        let pill = app.descendants(matching: .any)["home-connection-pill"].firstMatch
        XCTAssertTrue(pill.exists)
        pill.tap()
        XCTAssertFalse(app.descendants(matching: .any)["settings-page"].waitForExistence(timeout: 1.5))
        let switcher = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "切换电脑")).firstMatch
        XCTAssertTrue(switcher.waitForExistence(timeout: 3))
        switcher.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "工作电脑")).firstMatch.waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["添加电脑"].exists)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "取消配对")).firstMatch.exists)
        capture("home-switcher-switch-only", app: app)
        app.terminate()

        for dark in [false, true] {
            let page = launch("status", dark: dark, arguments: ["--preview-hosts=2"])
            XCTAssertTrue(page.descendants(matching: .any)["settings-page"].waitForExistence(timeout: 8))
            let connection = page.staticTexts["连接"], appearance = page.staticTexts["外观"]
            XCTAssertTrue(connection.exists && appearance.exists)
            XCTAssertLessThan(connection.frame.minY, appearance.frame.minY)
            XCTAssertFalse(page.staticTexts["已配对电脑"].exists)
            XCTAssertFalse(page.buttons["添加电脑"].exists)
            capture("settings-order" + (dark ? "-dark" : "-light"), app: page)
            page.terminate()
        }

        let drawer = launch("drawer", arguments: ["--preview-hosts=2"])
        let computer = drawer.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "电脑，当前")).firstMatch
        XCTAssertTrue(computer.waitForExistence(timeout: 8))
        XCTAssertFalse(drawer.buttons["当前电脑操作"].exists)
        computer.tap()
        XCTAssertTrue(drawer.buttons["添加电脑"].waitForExistence(timeout: 3))
        XCTAssertTrue(drawer.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "取消配对")).firstMatch.exists)
        capture("drawer-computer-menu", app: drawer)
    }

    func testLanguageSwitchIsImmediateAndPersistsAcrossLaunches() {
        let app = launch("status")
        let page = app.descendants(matching: .any)["settings-page"].firstMatch
        XCTAssertTrue(page.waitForExistence(timeout: 8))
        app.buttons["settings-language"].tap()
        let english = app.buttons["language-en"]
        for _ in 0..<10 where !english.isHittable { page.swipeUp() }
        XCTAssertTrue(english.isHittable)
        english.tap()
        XCTAssertTrue(english.isSelected)
        XCTAssertTrue(app.staticTexts["Settings"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["language-system"].label.contains("Follow system"))
        capture("language-settings-english", app: app)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["root-tab-settings"].waitForExistence(timeout: 3))
        XCTAssertEqual(app.buttons["root-tab-settings"].label, "Settings")
        app.terminate()

        let reopened = launch("status", arguments: ["--preview-language=preserve"])
        XCTAssertTrue(reopened.staticTexts["Settings"].waitForExistence(timeout: 8))
        let reopenedPage = reopened.descendants(matching: .any)["settings-page"].firstMatch
        let chinese = reopened.buttons["language-zh-Hans"]
        for _ in 0..<10 where !chinese.isHittable { reopenedPage.swipeUp() }
        chinese.tap()
        XCTAssertTrue(chinese.isSelected)
        XCTAssertTrue(reopened.staticTexts["设置"].waitForExistence(timeout: 3))
        capture("language-settings-chinese", app: reopened)
    }

    func testLanguageFollowsSystemAndEnglishFallback() {
        for (tag, expected) in [("zh-Hant", "设置"), ("en-GB", "Settings"), ("ja-JP", "Settings")] {
            let app = launch("status", arguments: ["--preview-language=system", "-AppleLanguages", "(\(tag))"])
            XCTAssertTrue(app.staticTexts[expected].waitForExistence(timeout: 8), tag)
            app.terminate()
        }
    }

    func testEnglishChatKeepsOriginalContentAndDraft() {
        let app = launch("chat", arguments: ["--preview-language=en"])
        let input = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "草稿按电脑和会话隔离")).firstMatch.exists)
        input.tap()
        input.typeText("Draft {1} /repo/file.swift")
        XCTAssertTrue((input.value as? String)?.contains("Draft {1} /repo/file.swift") == true)
        XCTAssertTrue(app.buttons["Send message"].exists)
        XCTAssertTrue(app.staticTexts["Workspace write"].exists)
        XCTAssertFalse(app.staticTexts["工作区写入"].exists)
        capture("language-chat-english-original-draft", app: app)
        app.terminate()

        let history = launch("history", arguments: ["--preview-language=en"])
        let title = history.staticTexts["History and branches"]
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        // S45 leaves one header action, so the title fits on a phone; its two-line limit still
        // prevents truncation on narrower widths. The capture is the truncation review.
        let filter = history.buttons["Filter history"]
        XCTAssertTrue(filter.isHittable)
        XCTAssertLessThanOrEqual(title.frame.maxX, filter.frame.minX, "The title must not run under the action")
        XCTAssertFalse(history.buttons["history-downloads"].exists)
        capture("language-history-english-full-title", app: history)
    }

    func testMaterialAppearanceSwitchPersistsAcrossLaunches() {
        let app = launch("status")
        let page = app.descendants(matching: .any)["settings-page"].firstMatch
        let focus = app.buttons["appearance-sage"]
        XCTAssertTrue(page.waitForExistence(timeout: 8))
        for _ in 0..<8 where !focus.isHittable { page.swipeUp() }
        XCTAssertTrue(focus.isHittable)
        XCTAssertTrue(focus.label.contains("灰绿"))
        focus.tap()
        XCTAssertTrue(focus.isSelected)
        capture("sage-settings-light", app: app)
        app.terminate()

        let dark = launch("status", dark: true)
        let darkPage = dark.descendants(matching: .any)["settings-page"].firstMatch
        let darkChoice = dark.buttons["appearance-sage"]
        for _ in 0..<8 where !darkChoice.isHittable { darkPage.swipeUp() }
        XCTAssertTrue(darkChoice.isSelected)
        capture("sage-settings-dark", app: dark)
        dark.terminate()

        let reopened = launch("status")
        let reopenedPage = reopened.descendants(matching: .any)["settings-page"].firstMatch
        let selected = reopened.buttons["appearance-sage"]
        for _ in 0..<8 where !selected.isHittable { reopenedPage.swipeUp() }
        XCTAssertTrue(selected.isSelected)
        reopened.buttons["appearance-mist"].tap()
        XCTAssertTrue(reopened.buttons["appearance-mist"].isSelected)
        reopened.terminate()
    }

    func testMaterialAppearanceRefreshesMountedHomeCard() {
        let app = launch("home", arguments: ["--preview-reset-design", "--preview-reduce-motion"])
        let card = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(card.waitForExistence(timeout: 8))
        let mistImage = card.screenshot().image

        app.buttons["root-tab-settings"].tap()
        let settings = app.descendants(matching: .any)["settings-page"].firstMatch
        let sage = app.buttons["appearance-sage"]
        for _ in 0..<8 where !sage.isHittable { settings.swipeUp() }
        XCTAssertTrue(sage.isHittable)
        sage.tap()
        XCTAssertTrue(sage.isSelected)

        // Home remains mounted behind Settings; its Equatable views must include
        // the material preference so theme-dependent text is rebuilt on return.
        app.buttons["root-tab-chat"].tap()
        XCTAssertTrue(card.waitForExistence(timeout: 4))
        let sageImage = card.screenshot().image
        XCTAssertGreaterThan(changedPixels(mistImage, sageImage), 0,
                             "The mounted home card must repaint its material-dependent text after switching themes")
        capture("material-home-card-updated", app: app)
    }

    private func returnWithoutSettling(_ app: XCUIApplication, count: Int, reduced: Bool = false) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)),
                   withVelocity: .slow, thenHoldForDuration: 0.1)
        let report = app.staticTexts["page-return-metrics"]
        XCTAssertTrue(report.waitForExistence(timeout: 3))
        let values = Dictionary(uniqueKeysWithValues: report.label.split(separator: ";").compactMap { part -> (String, Double)? in
            let pair = part.split(separator: "=", maxSplits: 1)
            guard pair.count == 2, let number = Double(pair[1]) else { return nil }
            return (String(pair[0]), number)
        })
        XCTAssertEqual(values["count"], Double(count), "一次手势只能弹出一层")
        XCTAssertLessThan(values["commitMs"] ?? .infinity, reduced ? 50 : 300,
                          "松手后不能等待屏外弹簧尾巴；记录应用内时钟，不含 XCTest 等待空闲")
    }

    func testChatReturnImmediatelyAcceptsRepeatedCardEntry() {
        for (name, dark, options) in [("light", false, [String]()), ("dark", true, []),
            ("xxxl", false, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]),
            ("reduced", false, ["--preview-reduce-motion"])] {
            let app = launch("home", dark: dark, arguments: ["--measure-page-return"] + options)
            let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "home-runtime-")).firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 8))
            for count in 1...3 {
                card.tap()
                XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 3))
                returnWithoutSettling(app, count: count, reduced: name == "reduced")
                XCTAssertTrue(card.isHittable)
                XCTAssertFalse(app.descendants(matching: .any)["chat-composer"].exists)
            }
            // A different destination must also accept the very next action.
            app.buttons["root-tab-settings"].tap()
            XCTAssertTrue(app.descendants(matching: .any)["settings-page"].firstMatch.waitForExistence(timeout: 3))
            capture("immediate-return-" + name, app: app)
            app.terminate()
        }
    }

    func testFullPageReturnBudgetAndNestedSourceReentry() {
        let app = launch("home", arguments: ["--measure-page-return", "--probe-accessibility-reach"])
        XCTAssertTrue(app.buttons["root-tab-settings"].waitForExistence(timeout: 8))
        // Settings is a root tab (S37) and leaves through the tab bar, not a page return.
        app.buttons["home-downloads"].tap()
        returnWithoutSettling(app, count: 1)
        XCTAssertTrue(app.buttons["home-downloads"].isHittable)
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "home-runtime-")).firstMatch
        card.tap()
        let history = app.buttons["历史与分支"]
        XCTAssertTrue(history.waitForExistence(timeout: 3))
        // The chat is itself a pushed source; each page above it returns there.
        for count in 2...4 {
            history.tap()
            returnWithoutSettling(app, count: count)
            XCTAssertTrue(history.isHittable)
            waitReachable(app, "|打开会话目录", false)
        }
        app.buttons["chat-downloads"].tap()
        returnWithoutSettling(app, count: 5)
        XCTAssertTrue(app.buttons["chat-downloads"].isHittable)
        capture("immediate-return-nested-chat", app: app)
    }

    // M14: every full page participates, including adding a computer; sheets keep their own gestures.
    func testAddComputerPageReboundsAndSwipesBack() {
        for (dark, arguments) in [(false, [String]()), (true, ["--preview-reduce-motion"])] {
            let app = launch("drawer", dark: dark, arguments: arguments)
            let computer = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "电脑，当前")).firstMatch
            XCTAssertTrue(computer.waitForExistence(timeout: 8))
            computer.tap()
            app.buttons["添加电脑"].tap()
            let title = app.staticTexts["连接你的电脑"]
            XCTAssertTrue(title.waitForExistence(timeout: 3))
            settle()
            let originalX = title.frame.minX
            // Start on an actual control on both compact and standard phones.
            let y = app.buttons["扫码配对"].frame.midY - app.frame.minY
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let start = origin.withOffset(CGVector(dx: app.frame.width * 0.15, dy: y))
            start.press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: app.frame.width * 0.30, dy: y)),
                        withVelocity: .slow, thenHoldForDuration: 0.3)
            XCTAssertTrue(title.exists)
            XCTAssertFalse(app.staticTexts["扫描配对二维码"].exists, "从扫码按钮开始右滑不能同时触发按钮")
            let returned = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                title.exists && abs(title.frame.minX - originalX) <= 1
            }, object: title)
            XCTAssertEqual(XCTWaiter().wait(for: [returned], timeout: 5), .completed)
            XCTAssertEqual(title.frame.minX, originalX, accuracy: 1)
            capture("pairing-short-drag-" + (dark ? "dark-reduced" : "light"), app: app)
            app.buttons["扫码配对"].tap()
            XCTAssertTrue(app.staticTexts["扫描配对二维码"].waitForExistence(timeout: 3), "取消右滑后正常点按立即恢复")
            app.buttons["取消"].tap()
            XCTAssertTrue(app.staticTexts["扫描配对二维码"].waitForNonExistence(timeout: 3))
            start.press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: app.frame.width * 0.88, dy: y)),
                        withVelocity: .slow, thenHoldForDuration: 0.1)
            XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
            XCTAssertFalse(app.buttons["取消添加电脑"].exists)
            XCTAssertTrue(app.buttons["root-tab-settings"].isHittable)
            capture("pairing-returned-home-" + (dark ? "dark-reduced" : "light"), app: app)
            app.terminate()
        }
    }

    // M14: nested full pages return one level at a time; each source keeps its state.
    func testNestedPagesSwipeBackOneLevelAtATime() {
        let app = launch("chat", arguments: ["--probe-accessibility-reach"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("nested page draft")
        app.buttons["chat-downloads"].tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 3))
        func swipeBack() {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)),
                       withVelocity: .slow, thenHoldForDuration: 0.1)
        }
        swipeBack()
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        XCTAssertTrue((composer.value as? String)?.contains("nested page draft") == true)
        waitReachable(app, "chat-composer|", true)
        waitReachable(app, "|打开会话目录", false)
        capture("nested-downloads-return-chat", app: app)
        swipeBack()
        waitReachable(app, "|打开会话目录", true)
        waitReachable(app, "chat-composer|", false)
        capture("nested-chat-return-home", app: app)
    }

    // ADR-0054 / M14: settings and the home downloads page slide back to home like the chat.
    func testSettingsAndDownloadsSwipeBack() {
        let app = launch("home", arguments: ["--probe-accessibility-reach"])
        let directory = app.buttons["打开会话目录"]
        XCTAssertTrue(app.buttons["root-tab-settings"].waitForExistence(timeout: 8))
        for (entry, page) in [("home-downloads", "")] {
            app.buttons[entry].tap()
            let opened = page.isEmpty ? app.staticTexts["下载"] : app.descendants(matching: .any)[page].firstMatch
            XCTAssertTrue(opened.waitForExistence(timeout: 3))
            waitReachable(app, "download-path|", true)
            waitReachable(app, "|打开会话目录", false)
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
            // A short drag rebounds and stays on the page.
            start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.32, dy: 0.6)),
                        withVelocity: .slow, thenHoldForDuration: 0.3)
            XCTAssertTrue(opened.exists)
            // The rebounding page still covers the live home beneath it, which stays unreachable.
            waitReachable(app, "|打开会话目录", false)
            // Past a third of the width it returns home, and home takes taps at once.
            start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)),
                        withVelocity: .slow, thenHoldForDuration: 0.1)
            XCTAssertTrue(directory.waitForExistence(timeout: 3))
            XCTAssertTrue(app.buttons[entry].isHittable)
            capture("swipe-back-from-" + entry, app: app)
        }
    }

    // The optional two-edge enhancement is deferred. A right-edge inward drag must
    // not invent Android navigation; the existing rightward page gesture remains.
    func testOptionalEdgeBackKeepsExistingIOSNavigation() {
        for reduced in [false, true] {
            let app = launch("home", arguments: reduced ? ["--preview-reduce-motion"] : [])
            let entry = app.buttons["home-downloads"]
            XCTAssertTrue(entry.waitForExistence(timeout: 8)); entry.tap()
            let page = app.staticTexts["下载"].firstMatch
            XCTAssertTrue(page.waitForExistence(timeout: 3))
            let before = page.frame
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.99, dy: 0.6))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.6)),
                       withVelocity: .slow, thenHoldForDuration: 0.1)
            XCTAssertTrue(page.exists)
            XCTAssertEqual(page.frame, before)
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
            start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.28, dy: 0.6)),
                        withVelocity: .slow, thenHoldForDuration: 0.3)
            XCTAssertTrue(page.exists)
            waitForY(page, before.minY, operation: "取消返回必须恢复原页")
            XCTAssertEqual(page.frame.width, before.width, accuracy: 1)
            capture("motion-ios-existing-return", app: app)
            start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)),
                        withVelocity: .slow, thenHoldForDuration: 0.1)
            XCTAssertTrue(entry.waitForExistence(timeout: 3))
            XCTAssertTrue(entry.isHittable)
            XCTAssertFalse(page.exists)
            app.terminate()
        }
    }

    func testComputerSubmenuReturnsWithinOneAnchoredPanel() {
        let app = launch("drawer", arguments: ["--preview-hosts=2"])
        let computer = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "电脑，当前")).firstMatch
        XCTAssertTrue(computer.waitForExistence(timeout: 8)); computer.tap()
        let add = app.buttons["添加电脑"]
        XCTAssertTrue(add.waitForExistence(timeout: 3))
        XCTAssertTrue(add.isHittable)
        let anchor = computer.frame
        app.buttons["切换电脑"].tap()
        let target = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "工作电脑")).firstMatch
        XCTAssertTrue(target.waitForExistence(timeout: 3))
        XCTAssertTrue(target.isHittable)
        XCTAssertFalse(add.exists)
        XCTAssertEqual(computer.frame, anchor)
        capture("motion-menu-child", app: app)
        app.buttons["切换电脑"].tap()
        XCTAssertTrue(add.waitForExistence(timeout: 3))
        XCTAssertTrue(add.isHittable)
        XCTAssertEqual(computer.frame, anchor)
        capture("motion-menu-parent", app: app)
    }

    // ADR-0054: the chat's downloads page returns to that same chat, draft and all.
    func testChatDownloadsReturnToSameChat() {
        let app = launch("chat", arguments: ["--probe-accessibility-reach"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("下载前的草稿")
        app.buttons["chat-downloads"].tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 3))
        // XCUI still finds the retained native text view; reachability is the covered contract.
        waitReachable(app, "chat-composer|", false)
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)),
                    withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        waitReachable(app, "chat-composer|", true)
        waitReachable(app, "|打开会话目录", false)
        XCTAssertTrue((composer.value as? String)?.contains("下载前的草稿") == true)
        capture("chat-downloads-returned", app: app)
    }

    // IOS-CHAT-05: use the real page cover/return and real source patches. The
    // mounted chat keeps its lease/draft while only top-stationary Git polls run.
    func testCoveredChatKeepsSourceLeaseAndDraftWhileGitPollingPauses() {
        let app = launch("viewport", arguments: ["--probe-chat-lifecycle", "--preview-fast-git-poll", "--preview-source-controls", "--preview-viewport-rows", "--probe-accessibility-reach"])
        let report = app.staticTexts["chat-lifecycle-report"]
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(report.waitForExistence(timeout: 8))
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        func counts() -> [String: Int] {
            Dictionary(uniqueKeysWithValues: report.label.split(separator: ";").compactMap { field -> (String, Int)? in
                let pair = field.split(separator: "=", maxSplits: 1)
                guard pair.count == 2, let value = Int(pair[1]) else { return nil }
                return (String(pair[0]), value)
            })
        }
        let polling = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in counts()["git", default: 0] >= 3 }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [polling], timeout: 5), .completed)
        composer.tap(); composer.typeText("覆盖页面期间保留的草稿")
        waitReachable(app, "nativeTextInputFocused|true", true)
        let composerFrame = composer.frame
        let composerCenter = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
            dx: composerFrame.midX - app.frame.minX, dy: composerFrame.midY - app.frame.minY))
        let before = counts()
        app.buttons["preview-chat-source-batch"].tap()
        app.buttons["chat-downloads"].tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 3))
        waitReachable(app, "chat-composer|", false)
        waitReachable(app, "nativeTextInputFocused|false", true)
        // A mounted hidden TextField may remain exists/isHittable in XCTest's
        // snapshot. Send an actual coordinate tap and inspect the native responder.
        func nativeInputSample() -> Int {
            let lines = ((app.staticTexts["accessibility-reach"].value as? String) ?? "").split(separator: "\n")
            return lines.first { $0.hasPrefix("nativeTextInputSample|") }
                .flatMap { Int($0.split(separator: "|").last ?? "") } ?? -1
        }
        composerCenter.tap()
        let tapCompletedSample = nativeInputSample()
        let observedTap = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in nativeInputSample() > tapCompletedSample }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [observedTap], timeout: 3), .completed)
        waitReachable(app, "nativeTextInputFocused|false", true)
        waitReachable(app, "|下载", true)
        waitReachable(app, "chat-composer|", false)
        // The fixture waits two seconds, then applies six real source patches.
        Thread.sleep(forTimeInterval: 3)
        // Use the pushed page's horizontal bounds: on iPad, 15% of the whole
        // window is inside the persistent directory sidebar and cannot go back.
        let pageLeft = app.textFields["download-path"].frame.minX - 24
        let pageWidth = app.frame.maxX - pageLeft
        let start = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
            dx: pageLeft - app.frame.minX + pageWidth * 0.15, dy: app.frame.height * 0.6))
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
            dx: pageLeft - app.frame.minX + pageWidth * 0.88, dy: app.frame.height * 0.6)),
                    withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        waitReachable(app, "chat-composer|", true)
        XCTAssertTrue(report.waitForExistence(timeout: 3))
        XCTAssertEqual(composer.value as? String, "覆盖页面期间保留的草稿")
        let resumed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let current = counts()
            return current["git", default: 0] > before["git", default: 0] &&
                current["hiddenSource", default: 0] >= before["hiddenSource", default: 0] + 6
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [resumed], timeout: 5), .completed)
        let after = counts()
        XCTAssertEqual(after["acquired"], 1)
        XCTAssertEqual(after["released"], 0)
        XCTAssertEqual(after["coveredGit"], before["coveredGit"])
        XCTAssertEqual(after["arrivals"], before["arrivals"], "Returning must not replay arrivals for covered source rows")
        XCTAssertTrue(app.staticTexts["新增消息 6"].waitForExistence(timeout: 5))
        capture("covered-chat-source-returned", app: app)
    }

    // IOS-CHAT-05: a replacement read gets a new overlay owner. Retiring A must
    // leave B usable; this exercises the real overlay and its disappearance cleanup.
    func testReplacingToolDetailRetiresOnlyTheOldOverlayOwner() {
        let app = launch("tool", arguments: ["--preview-replace-detail"])
        let summary = app.buttons["展开read，已完成"]
        XCTAssertTrue(summary.waitForExistence(timeout: 8)); summary.tap()
        app.buttons["查看输出"].tap()
        let replace = app.buttons["preview-detail-replace"]
        XCTAssertTrue(replace.waitForExistence(timeout: 5))
        let first = replace.value as? String
        replace.tap()
        let changed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            replace.exists && replace.value as? String != first
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 5), .completed)
        let export = app.buttons["tool-export"]
        XCTAssertTrue(export.waitForExistence(timeout: 3)); XCTAssertTrue(export.isEnabled)
        export.tap()
        XCTAssertTrue(app.buttons["tool-export-share"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Sources checked: 18")).firstMatch.exists)
        capture("detail-replacement-retained-new-owner", app: app)
    }

    // M14: history and branch browsing is a page above the same chat, so a right swipe returns there.
    func testHistorySwipeBackReturnsToChat() {
        let app = launch("chat", arguments: ["--probe-accessibility-reach"])
        let historyButton = app.buttons["历史与分支"]
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(historyButton.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("历史前的草稿")
        historyButton.tap()
        XCTAssertTrue(app.buttons["筛选历史"].waitForExistence(timeout: 3))
        waitReachable(app, "|筛选历史", true)
        waitReachable(app, "chat-composer|", false)
        // The covered chat must not keep the keyboard.
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3))
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.30, dy: 0.6)),
                    withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(app.buttons["筛选历史"].exists)
        XCTAssertFalse(app.buttons["退出预览"].exists, "取消右滑不能同时打开手指下的历史卡片")
        capture("history-swipe-cancelled", app: app)
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)),
                    withVelocity: .slow, thenHoldForDuration: 0.1)
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        XCTAssertTrue(historyButton.exists)
        waitReachable(app, "chat-composer|", true)
        waitReachable(app, "|打开会话目录", false)
        XCTAssertTrue((composer.value as? String)?.contains("历史前的草稿") == true)
        capture("history-swipe-back-to-chat", app: app)
        historyButton.tap()
        XCTAssertTrue(app.buttons["筛选历史"].waitForExistence(timeout: 3))
    }

    func testSlashPickerStaysAboveKeyboard() {
        let app = launch("slash")
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap()

        let keyboard = app.keyboards.firstMatch
        let command = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "/compact")).firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        XCTAssertTrue(command.waitForExistence(timeout: 5))
        XCTAssertTrue(command.isHittable)
        XCTAssertLessThanOrEqual(command.frame.maxY, keyboard.frame.minY)
        capture("slash-keyboard", app: app)
    }
    // S17 / IOS-CHAT-01: replacing a slash prefix must move the native caret
    // after the selected command so its next argument cannot split the name.
    func testSlashSelectionAppendsArgumentsAfterReplacement() {
        let app = launch("chat")
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("/mo")
        XCTAssertEqual(composer.value as? String, "/mo")
        let command = app.buttons.matching(NSPredicate(format: "label == %@", "/model")).firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 3)); command.tap()
        let replaced = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "/model "), object: composer)
        XCTAssertEqual(XCTWaiter.wait(for: [replaced], timeout: 3), .completed)
        composer.typeText("x")
        XCTAssertEqual(composer.value as? String, "/model x")
    }
    func testHistoryPreviewAndNavigation() {
        let app = launch("chat")
        XCTAssertTrue(app.buttons["历史与分支"].waitForExistence(timeout: 8))
        app.buttons["历史与分支"].tap()
        XCTAssertTrue(app.staticTexts["历史与分支"].waitForExistence(timeout: 3))
        let node = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "梳理页面和交互")).firstMatch
        XCTAssertTrue(node.waitForExistence(timeout: 3)); node.tap()
        XCTAssertTrue(app.buttons["从这条回复后继续"].waitForExistence(timeout: 3))
        capture("history-preview", app: app)
        app.buttons["从这条回复后继续"].tap()
        XCTAssertTrue(app.buttons["历史与分支"].waitForExistence(timeout: 5))
    }
    /// ADR-0049: the bubble appears before the Host answers and is replaced, not duplicated, by the
    /// canonical row that only declares the App id; a rejected send stays and can return to the composer.
    func testSendFlightMovesRightThenUpAndHandsOffTheSameMessage() {
        let text = "逐帧检查发送动效"
        // Also exercise the real clock with a settled software keyboard, so recordings
        // cover the live handoff rather than only deterministic frozen projections.
        let live = launch("chat", arguments: ["--preview-send=pi", "--preview-send-probe"])
        let liveComposer = live.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(liveComposer.waitForExistence(timeout: 8))
        liveComposer.tap(); liveComposer.typeText(text); liveComposer.tap()
        XCTAssertTrue(live.keyboards.firstMatch.waitForExistence(timeout: 3))
        capture("send-live-before", app: live)
        live.buttons["发送消息"].firstMatch.tap()
        let liveProbe = live.descendants(matching: .any)["send-flight-probe"].firstMatch
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "count=0"), object: liveProbe)], timeout: 4), .completed)
        XCTAssertEqual(live.staticTexts.matching(NSPredicate(format: "label == %@", text)).count, 1)
        capture("send-live-handed-off", app: live)
        live.terminate()
        for progress in [70.0 / 440, 280.0 / 440, 0.82, 1.0] {
            let app = launch("chat", arguments: ["--preview-send=pi", "--preview-send-probe", "--preview-send-progress=\(progress)"])
            let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
            XCTAssertTrue(composer.waitForExistence(timeout: 8))
            composer.tap(); composer.typeText(text)
            // XCTest may insert CJK through a hardware input session. Re-tap to show
            // the software keyboard before capturing the actual submission geometry.
            composer.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
            let submittedFrom = composer.frame
            capture("send-before-submit", app: app)
            app.buttons["发送消息"].firstMatch.tap()
            let probe = app.descendants(matching: .any)["send-flight-probe"].firstMatch
            let ready = NSPredicate(format: "value CONTAINS %@", "lands=true")
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: ready, object: probe)], timeout: 4), .completed)
            let metrics = flightMetrics(probe)
            let metricsAttachment = XCTAttachment(string: String(describing: metrics))
            metricsAttachment.name = "send-geometry"; metricsAttachment.lifetime = .keepAlways; add(metricsAttachment)
            func number(_ key: String) -> Double { Double(metrics[key] ?? "") ?? -1 }
            XCTAssertEqual(metrics["count"], "1")
            XCTAssertEqual(number("p"), progress, accuracy: 0.001)
            XCTAssertEqual(number("fromY"), submittedFrom.midY, accuracy: 20,
                           "Flight starts at the visible composer, including with the keyboard open")
            if progress == 70.0 / 440 {
                // PW05: the preview is already ascending while travelling right.
                let dx = number("toRight") - min(number("fromWidth"), number("toWidth")) * 0.43 - number("fromX")
                let t = 1 - pow(0.75, 3.0)
                XCTAssertEqual(number("x"), number("fromX") + 2 * t * (1 - t) * max(24, dx) + t * t * dx, accuracy: 2)
                XCTAssertLessThan(number("y"), number("fromY"))
            } else {
                XCTAssertLessThan(number("y"), number("fromY"))
            }
            if progress == 1 {
                XCTAssertEqual(number("x"), number("toX"), accuracy: 1)
                XCTAssertEqual(number("y"), number("toY"), accuracy: 1)
                XCTAssertEqual(number("width"), number("toWidth"), accuracy: 1)
                XCTAssertEqual(number("height"), number("toHeight"), accuracy: 1)
            } else if progress >= 280.0 / 440 {
                XCTAssertLessThan(number("width"), number("toWidth"))
                XCTAssertLessThan(number("height"), number("toHeight"))
                XCTAssertEqual(number("right"), number("toRight"), accuracy: 1)
                XCTAssertEqual(number("bottom"), number("toBottom"), accuracy: 1)
            }
            capture("send-phase-\(progress)", app: app)
            let semantics = XCTAttachment(string: app.debugDescription)
            semantics.name = "send-phase-semantics-\(progress)"; semantics.lifetime = .keepAlways
            add(semantics)
            XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", text)).count, 1)
            app.terminate()
        }
    }

    func testSendFlightUnfoldsLongTextToItsFullHeight() {
        let text = (1...8).map { "第\($0)行：这条消息从输入框上移，再完整展开。" }.joined(separator: "\n")
        for (progress, dark, large) in [(280.0 / 440, false, false), (0.82, false, false), (1.0, false, false),
                                        (0.82, true, false), (1.0, false, true)] {
            let extra = large ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : []
            let app = launch("chat", dark: dark, arguments: ["--preview-send=pi", "--preview-send-probe", "--preview-send-progress=\(progress)"] + extra)
            let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
            XCTAssertTrue(composer.waitForExistence(timeout: 8))
            composer.tap(); composer.typeText(text); composer.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
            app.buttons["发送消息"].firstMatch.tap()
            let probe = app.descendants(matching: .any)["send-flight-probe"].firstMatch
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "value CONTAINS %@", "lands=true"), object: probe)], timeout: 4), .completed)
            let values = flightMetrics(probe)
            let height = Double(values["height"] ?? "") ?? 0
            let targetHeight = Double(values["toHeight"] ?? "") ?? 0
            XCTAssertGreaterThan(targetHeight, 96)
            if progress == 1 { XCTAssertEqual(height, targetHeight, accuracy: 1) }
            else { XCTAssertLessThan(height, targetHeight) }
            XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", text)).count, 1)
            // Semantics remain on the hidden row; check pixels as well, so an empty Canvas
            // symbol cannot pass merely because the message exists in the accessibility tree.
            func number(_ key: String) -> CGFloat { CGFloat(Double(values[key] ?? "") ?? 0) }
            let visible = CGRect(x: number("x") - number("width") / 2 + 8,
                                 y: max(number("clipTop") + 4, number("y") - number("height") / 2 + 8),
                                 width: max(1, number("width") - 16),
                                 height: max(1, number("bottom") - max(number("clipTop") + 4, number("y") - number("height") / 2 + 8) - 8))
            let shot = app.screenshot().image
            let image = shot.cgImage!
            let scale = CGFloat(image.width) / app.frame.width
            let crop = image.cropping(to: CGRect(x: visible.minX * scale, y: visible.minY * scale,
                                                width: visible.width * scale, height: visible.height * scale))!
            var pixels = [UInt8](repeating: 0, count: crop.width * crop.height * 4)
            let context = CGContext(data: &pixels, width: crop.width, height: crop.height, bitsPerComponent: 8,
                                    bytesPerRow: crop.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            context.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
            let ink = stride(from: 0, to: pixels.count, by: 4).filter { index in
                let brightness = (Int(pixels[index]) + Int(pixels[index + 1]) + Int(pixels[index + 2])) / 3
                return dark ? brightness > 180 : brightness < 100
            }.count
            XCTAssertGreaterThan(ink, 30, "The unfolding message must actually draw its text")
            capture("send-long-unfold-\(progress)-dark-\(dark)-large-\(large)", app: app)
            app.terminate()
        }
    }

    func testSendFlightWithReducedMotionKeepsTheMessageAndNoOverlay() {
        let app = launch("chat", arguments: ["--preview-send=pi", "--preview-send-probe", "--preview-send-progress=0.65", "--preview-reduce-motion"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("减少动画发送")
        app.buttons["发送消息"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["减少动画发送"].waitForExistence(timeout: 3))
        let probe = app.descendants(matching: .any)["send-flight-probe"].firstMatch
        XCTAssertEqual(flightMetrics(probe)["count"], "0")
        capture("send-reduced-motion", app: app)
    }

    func testOptimisticSendReconcilesAndRejectedSendRestores() {
        let text = "乐观显示的这条消息"
        let app = launch("chat", arguments: ["--preview-send=pi"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText(text)
        app.buttons["发送消息"].firstMatch.tap()
        let bubble = app.staticTexts[text]
        XCTAssertTrue(bubble.waitForExistence(timeout: 1))
        let sending = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "pending-status-")).firstMatch
        XCTAssertTrue(sending.waitForExistence(timeout: 1))
        XCTAssertTrue(app.staticTexts["发送中"].exists)
        XCTAssertEqual((composer.value as? String)?.contains(text), false)
        capture("optimistic-send-pending", app: app)
        let settled = NSPredicate(format: "exists == false")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: settled, object: sending)], timeout: 8), .completed)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", text)).count, 1)
        // The remaining bubble is the canonical row, whose id is the Host entry id rather than the App id.
        bubble.press(forDuration: 0.6)
        capture("optimistic-source-actions", app: app)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "copy-message-node-")).firstMatch.waitForExistence(timeout: 3))
        capture("optimistic-send-settled", app: app)
        app.terminate()

        let rejected = launch("chat", arguments: ["--preview-send=fail"])
        let input = rejected.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        input.tap(); input.typeText("会被拒绝的消息")
        rejected.buttons["发送消息"].firstMatch.tap()
        XCTAssertTrue(rejected.staticTexts["会话正在运行，请选择插入或完成后发送"].waitForExistence(timeout: 4))
        capture("optimistic-send-rejected", app: rejected)
        rejected.buttons["放回输入框"].firstMatch.tap()
        let restored = NSPredicate(format: "value CONTAINS %@", "会被拒绝的消息")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: restored, object: input)], timeout: 4), .completed)
        XCTAssertFalse(rejected.staticTexts["会话正在运行，请选择插入或完成后发送"].exists)
    }
    func testUnconfirmedSendCanBeCheckedWithoutResending() {
        let app = launch("chat", arguments: ["--preview-send=unknown"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("需要核对的输入")
        app.buttons["发送消息"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["未确认是否送达"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.staticTexts["发送中"].exists)
        XCTAssertFalse(app.buttons["重新发送"].exists)
        let check = app.buttons["核对送达状态"].firstMatch
        XCTAssertTrue(check.exists); check.tap()
        XCTAssertTrue(app.staticTexts["未确认是否送达"].exists)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", "需要核对的输入")).count, 1)
        capture("send-unconfirmed-with-check", app: app)
    }

    func testCompactionQueuedSendCanBeWithdrawn() {
        let app = launch("chat", arguments: ["--preview-send=queue", "--preview-compacting"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap(); composer.typeText("等待压缩后发送")
        app.buttons["发送消息"].firstMatch.tap()
        let withdraw = app.buttons["撤回排队消息"].firstMatch
        XCTAssertTrue(withdraw.waitForExistence(timeout: 4))
        XCTAssertFalse(app.staticTexts["发送中"].exists)
        capture("send-queued-during-compaction", app: app)
        withdraw.tap()
        let removed = NSPredicate(format: "exists == false")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: removed, object: app.staticTexts["等待压缩后发送"])], timeout: 4), .completed)
        capture("send-queue-withdrawn", app: app)
    }

    /// Touch the visible portion as a person would; element.press may auto-scroll a clipped lazy row.
    private func visibleMessagePressPoint(_ message: XCUIElement, app: XCUIApplication, bot: Bool = false) -> XCUICoordinate {
        var visible = CGRect.zero
        for _ in 0..<5 {
            let top = app.buttons[bot ? "bot-chat-menu" : "历史与分支"].frame.maxY + 8
            let bottom = app.descendants(matching: .any)["chat-composer"].firstMatch.frame.minY - 12
            let viewport = CGRect(x: 0, y: top, width: app.frame.width, height: max(0, bottom - top))
            visible = message.frame.intersection(viewport)
            if !visible.isNull && visible.height >= 20 { break }
            if message.frame.minY >= bottom { app.swipeUp() } else { app.swipeDown() }
        }
        XCTAssertFalse(visible.isNull)
        XCTAssertGreaterThanOrEqual(visible.height, 20)
        return app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: visible.midX, dy: visible.midY))
    }

    private func captureMessage(_ name: String, app: XCUIApplication) {
        XCTAssertEqual(app.state, .runningForeground)
        // App-cropped screenshots can clip a landscape iPad window using portrait bounds.
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = name; screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    private func nativeEditAction(_ labels: [String], app: XCUIApplication) -> XCUIElement {
        let predicate = NSPredicate(format: "label IN %@", labels)
        let menuItem = app.menuItems.matching(predicate).firstMatch
        if menuItem.waitForExistence(timeout: 1) { return menuItem }
        let button = app.buttons.matching(predicate).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 3))
        return button
    }

    func testUserMessageCopyAndRewind() {
        let app = launch("chat")
        let message = app.staticTexts["聊天输入和滚动也要保持一致。"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 8))
        let pressPoint = visibleMessagePressPoint(message, app: app)
        let before = message.frame
        let headerBefore = app.buttons["历史与分支"].frame
        XCTAssertFalse(app.buttons["copy-message-m3"].exists)
        pressPoint.press(forDuration: 0.6)
        let copy = app.buttons["copy-message-m3"]
        XCTAssertTrue(copy.waitForExistence(timeout: 3))
        XCTAssertFalse(app.descendants(matching: .any)["message-action-header"].firstMatch.exists)
        XCTAssertTrue(app.buttons["历史与分支"].exists)
        XCTAssertEqual(app.buttons["历史与分支"].frame, headerBefore)
        XCTAssertEqual(app.menuItems.count, 0)
        XCTAssertFalse(app.buttons["关闭文字选择"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["message-selection-text"].firstMatch.exists)
        XCTAssertLessThanOrEqual(copy.frame.maxY, before.minY)
        copy.tap()
        XCTAssertEqual(copy.label, "已复制")
        let copyFrame = copy.frame
        Thread.sleep(forTimeInterval: 1.3)
        copy.tap()
        Thread.sleep(forTimeInterval: 1.2)
        XCTAssertEqual(copy.label, "已复制", "The first deadline must not clear a later copy")
        let restoredCopy = NSPredicate(format: "label == %@", "复制消息")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: restoredCopy, object: copy)], timeout: 3), .completed)
        XCTAssertEqual(copy.frame, copyFrame)
        copy.tap()
        XCTAssertEqual(copy.label, "已复制")
        // The first outside tap dismisses without activating the covered header button.
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: headerBefore.midX, dy: headerBefore.midY)).tap()
        XCTAssertFalse(copy.exists)
        XCTAssertTrue(app.buttons["历史与分支"].exists)
        XCTAssertEqual(app.buttons["历史与分支"].frame, headerBefore)
        XCTAssertEqual(message.frame.minY, before.minY, accuracy: 1)
        visibleMessagePressPoint(message, app: app).press(forDuration: 0.6)
        XCTAssertTrue(copy.waitForExistence(timeout: 3))
        XCTAssertEqual(copy.label, "复制消息", "Reopening actions must not restore a stale checkmark")
        let rewind = app.buttons["rewind-message-m3"]
        XCTAssertTrue(rewind.isEnabled)
        captureMessage("user-message-actions", app: app)
        rewind.tap()
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        let restored = NSPredicate(format: "value CONTAINS %@", "聊天输入和滚动也要保持一致。")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: restored, object: composer)], timeout: 8), .completed)
    }
    func testBotChatMessageTextSelection() {
        verifyMessageTextSelection(arguments: ["--preview-reset-design", "--preview-host-bot", "--preview-reduce-motion"])
    }

    func testMessageTextSelectionIsExplicitAndReturnsToTheSameBubble() {
        verifyMessageTextSelection()
    }

    func testMessageTextSelectionInDarkLargeTextAndReducedMotion() {
        verifyMessageTextSelection(dark: true)
        verifyMessageTextSelection(arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        verifyMessageTextSelection(arguments: ["--preview-reduce-motion"])
    }

    private func verifyMessageTextSelection(dark: Bool = false, arguments: [String] = []) {
        let bot = arguments.contains("--preview-host-bot")
        let app = launch(bot ? "home" : "chat", dark: dark, arguments: arguments)
        if bot { XCTAssertTrue(app.buttons["bot-chat-menu"].waitForExistence(timeout: 8)) }
        let message = app.staticTexts["聊天输入和滚动也要保持一致。"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 8))
        let pressPoint = visibleMessagePressPoint(message, app: app, bot: bot)
        let before = message.frame
        pressPoint.press(forDuration: 0.6)
        let select = app.buttons["select-message-text-m3"]
        XCTAssertTrue(select.waitForExistence(timeout: 3))
        XCTAssertEqual(app.menuItems.count, 0)
        select.tap()
        let body = app.descendants(matching: .any)["message-selection-text"].firstMatch
        XCTAssertTrue(body.waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["rewind-message-m3"].exists)
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        body.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 70, dy: 28)).press(forDuration: 0.7)
        let nativeCopy = nativeEditAction(["拷贝", "复制", "Copy"], app: app)
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        captureMessage("message-native-text-selection", app: app)
        nativeCopy.tap()
        app.buttons["关闭文字选择"].tap()
        XCTAssertFalse(body.exists)
        XCTAssertTrue(app.buttons[bot ? "bot-chat-menu" : "历史与分支"].exists)
        XCTAssertEqual(message.frame.minY, before.minY, accuracy: 1)
        visibleMessagePressPoint(message, app: app, bot: bot).press(forDuration: 0.6)
        XCTAssertTrue(app.buttons["copy-message-m3"].waitForExistence(timeout: 3))
        XCTAssertEqual(app.buttons["copy-message-m3"].label, "复制消息")
        let header = app.buttons[bot ? "bot-chat-menu" : "历史与分支"].frame
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: header.midX, dy: header.midY)).tap()
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        composer.tap(); composer.press(forDuration: 0.7)
        let paste = nativeEditAction(["粘贴", "貼上", "Paste"], app: app)
        paste.tap()
        let copiedRange = composer.value as? String ?? ""
        XCTAssertFalse(copiedRange.isEmpty)
        XCTAssertTrue("聊天输入和滚动也要保持一致。".contains(copiedRange))
        XCTAssertLessThan(copiedRange.count, "聊天输入和滚动也要保持一致。".count,
                          "Explicit selection must copy a range, not only the whole paragraph")
        app.terminate()
    }

    func testMessageMenuDismissesOnOutsideDragWithoutScrollingThroughIt() {
        let app = launch("chat")
        let message = app.staticTexts["聊天输入和滚动也要保持一致。"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 8))
        let point = visibleMessagePressPoint(message, app: app)
        point.press(forDuration: 0.6)
        let copy = app.buttons["copy-message-m3"]
        XCTAssertTrue(copy.waitForExistence(timeout: 3))
        let before = message.frame
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.7))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -100)))
        XCTAssertFalse(copy.exists)
        XCTAssertEqual(message.frame.minY, before.minY, accuracy: 1,
                       "The dismissing gesture must not scroll the page underneath")
        let press = visibleMessagePressPoint(message, app: app)
        press.press(forDuration: 0.05, thenDragTo: press.withOffset(CGVector(dx: 0, dy: -80)))
        XCTAssertFalse(copy.exists, "A scrolling gesture must cancel the pending long press")
        XCTAssertTrue(app.buttons["历史与分支"].exists)
        app.terminate()
    }

    func testToolDetailsLoadPagesAndClose() {
        let app = launch("tool")
        let disclosure = app.buttons["展开read，已完成"]
        XCTAssertTrue(disclosure.waitForExistence(timeout: 8)); disclosure.tap()
        XCTAssertTrue(app.buttons["查看输出"].waitForExistence(timeout: 3)); app.buttons["查看输出"].tap()
        XCTAssertTrue(app.buttons["读取下一页"].waitForExistence(timeout: 5))
        for _ in 0..<4 {
            if app.staticTexts["已到当前读取范围末尾"].exists { break }
            if app.buttons["读取下一页"].waitForExistence(timeout: 3) { app.buttons["读取下一页"].tap() }
        }
        XCTAssertTrue(app.staticTexts["已到当前读取范围末尾"].waitForExistence(timeout: 5))
        capture("tool-detail", app: app)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.buttons["历史与分支"].waitForExistence(timeout: 3))
    }

    func testToolDetailSheetScrollsAndDismissesBySwipeAndInfoDialogWorksInsideSheet() {
        let app = launch("tool")
        let disclosure = app.buttons["展开read，已完成"]
        XCTAssertTrue(disclosure.waitForExistence(timeout: 8)); disclosure.tap()
        XCTAssertTrue(app.buttons["查看输出"].waitForExistence(timeout: 3)); app.buttons["查看输出"].tap()
        XCTAssertTrue(app.buttons["读取下一页"].waitForExistence(timeout: 5))
        for _ in 0..<4 {
            if app.staticTexts["已到当前读取范围末尾"].exists { break }
            if app.buttons["读取下一页"].waitForExistence(timeout: 3) { app.buttons["读取下一页"].tap() }
        }
        XCTAssertTrue(app.staticTexts["已到当前读取范围末尾"].waitForExistence(timeout: 5))

        let scroller = app.scrollViews.firstMatch
        XCTAssertTrue(scroller.waitForExistence(timeout: 3))
        scroller.swipeLeft()
        scroller.swipeUp()
        XCTAssertTrue(app.buttons["关闭"].firstMatch.exists, "Scrolling inside the detail well must not dismiss the sheet")

        let header = app.staticTexts["read"].firstMatch
        XCTAssertTrue(header.exists)
        let start = header.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.92)),
                    withVelocity: .fast, thenHoldForDuration: 0.05)
        XCTAssertTrue(app.buttons["关闭"].firstMatch.waitForNonExistence(timeout: 5))
        let history = app.buttons["历史与分支"]
        XCTAssertTrue(history.waitForExistence(timeout: 3))
        XCTAssertTrue(history.isHittable)
        app.terminate()

        let status = launch("status")
        let row = status.buttons["settings-protocol"]
        XCTAssertTrue(row.waitForExistence(timeout: 8))
        let page = status.descendants(matching: .any)["settings-page"].firstMatch
        for _ in 0..<4 where !row.isHittable && page.exists { page.swipeUp() }
        row.tap()
        let info = status.buttons["查看QUIC说明"]
        XCTAssertTrue(info.waitForExistence(timeout: 3))
        // S67: the same native sheet is the before/after backdrop for the nested dialog.
        capture("modal-lighting-protocol-sheet", app: status)
        info.tap()
        XCTAssertTrue(status.staticTexts["当前网络不支持 QUIC 时无法连接"].waitForExistence(timeout: 3))
        capture("modal-lighting-quic-dialog", app: status)
        status.buttons["知道了"].tap()
        XCTAssertTrue(status.staticTexts["当前网络不支持 QUIC 时无法连接"].waitForNonExistence(timeout: 3))
        XCTAssertTrue(status.buttons["relay-mode-apply"].exists)
        status.terminate()
    }

    func testLongTranscriptAppearsAndToolExpansionKeepsItsPositionWithoutDragging() {
        let app = launch("tool", arguments: ["--preview-long-transcript"])
        let disclosure = app.buttons["展开read，已完成"]
        XCTAssertTrue(disclosure.waitForExistence(timeout: 8))
        XCTAssertTrue(disclosure.isHittable)
        let before = disclosure.frame.minY
        disclosure.tap()
        let expanded = app.buttons["收起read，已完成"]
        XCTAssertTrue(expanded.waitForExistence(timeout: 3))
        capture("tool-expanded-without-drag", app: app)
        XCTAssertTrue(expanded.isHittable, "Expanded tool frame: \(expanded.frame)")
        XCTAssertEqual(before, expanded.frame.minY, accuracy: 1)
        expanded.tap()
        XCTAssertTrue(disclosure.isHittable)
        XCTAssertTrue(app.staticTexts["源文件检查完成。展开工具可查看摘要和按需读取完整输出。"].isHittable)
        app.buttons["返回"].firstMatch.tap()
        let runtime = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "对齐移动端的使用体验")).firstMatch
        XCTAssertTrue(runtime.waitForExistence(timeout: 3)); runtime.tap()
        XCTAssertTrue(disclosure.waitForExistence(timeout: 5))
        XCTAssertTrue(disclosure.isHittable)
        capture("long-transcript-reopened-without-drag", app: app)
    }

    // PERF-12: one uninterrupted typing burst over a long transcript, between idle gaps, so a Time
    // Profiler run can isolate what a keystroke re-renders (iPad: drawer and root pages stay mounted;
    // drafts persist to UserDefaults.standard as in the shipping app).
    // The value is read only after the burst to keep XCTest snapshots out of the measured window.
    func testTypingOverLongTranscriptKeepsTheDraft() {
        let app = launch("tool", arguments: ["--preview-long-transcript", "--preview-standard-preferences"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap()
        Thread.sleep(forTimeInterval: 2)
        composer.typeText(String(repeating: "typing keeps the page still ", count: 4))
        Thread.sleep(forTimeInterval: 2)
        XCTAssertTrue((composer.value as? String)?.lowercased().contains("still typing keeps the page still") == true,
                      "Composer value: \(String(describing: composer.value))")
    }

    // IOS-CHAT-01: typing is editor-local even with retained pages, a long transcript and
    // production preferences. Counters poll from their own subtree so they cannot mask a rebuild.
    func testComposerEditsDoNotRebuildTranscriptOwner() {
        let app = launch("tool", arguments: ["--preview-long-transcript", "--preview-standard-preferences", "--probe-chat-updates"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        let report = app.staticTexts["chat-update-report"]
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap()
        XCTAssertTrue(report.waitForExistence(timeout: 2))
        // Background Markdown preparation must settle before attributing any new work to typing.
        var previousReport = ""
        var stableSince = Date()
        let stable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let current = report.label
            if current != previousReport { previousReport = current; stableSince = Date() }
            return Date().timeIntervalSince(stableSince) >= 1
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [stable], timeout: 12), .completed)
        func counts() -> [String: Int] {
            Dictionary(uniqueKeysWithValues: report.label.split(separator: ";").compactMap { field -> (String, Int)? in
                let pair = field.split(separator: "=", maxSplits: 1)
                guard pair.count == 2, let value = Int(pair[1]) else { return nil }
                return (String(pair[0]), value)
            })
        }
        let before = counts()
        XCTAssertGreaterThan(before["page", default: 0], 0)
        composer.typeText("local editor update\nsecond line\nthird line")
        Thread.sleep(forTimeInterval: 0.3)
        let after = counts()
        XCTAssertTrue((composer.value as? String)?.contains("local editor update") == true)
        XCTAssertGreaterThan(after["composer", default: 0], before["composer", default: 0])
        for region in ["navigation", "page", "header", "transcript", "notices", "workspace", "row", "markdown", "nativeInputs"] {
            XCTAssertEqual(after[region], before[region], "Typing rebuilt \(region): \(before) -> \(after)")
        }
    }

    private struct ComposerLayoutReport: Decodable {
        struct Sample: Decodable {
            let rowSize: CGSize
            let leading: CGRect
            let editor: CGRect
            let trailing: CGRect
            let editorProposalWidth: CGFloat?
        }
        let requests: Int
        let parentHeightProposals: [String]
        let measurements: Int
        let placements: Int
        let invalidHeightProposals: Int
        let invalidSizes: Int
        let samples: [Sample]
    }

    // IOS-CHAT-03: record the actual launch-through-input proposals while a long
    // Chinese draft is installed. Export after typing without publishing during layout.
    // Callback counts describe the LayoutSubview boundary, not physical keystrokes.
    func testComposerRowMeasuresLongChineseDraftAtRemainingWidthAndNaturalHeight() throws {
        let app = launch("tool", arguments: ["--preview-long-transcript", "--preview-standard-preferences",
                                             "--preview-long-composer-draft", "--probe-composer-layout"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        let seededDraft = String(repeating: "跨平台会话输入保持稳定，", count: 24)
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["chat-voice-input"].exists, "The composer should expose voice input without changing the send target.")
        let seeded = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            composer.value as? String == seededDraft
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [seeded], timeout: 8), .completed)
        composer.tap()
        Thread.sleep(forTimeInterval: 1)
        let longHeight = composer.frame.height
        composer.typeKey(XCUIKeyboardKey(rawValue: "a"), modifierFlags: .command)
        composer.typeText("短")
        let shrunk = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            composer.value as? String == "短" && composer.frame.height < longHeight - 20
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [shrunk], timeout: 5), .completed)
        let shortHeight = composer.frame.height
        // Native replacement/typing must invalidate cached intrinsic metrics; the
        // editor remains mounted while shrinking from, then growing back to six lines.
        composer.typeText(seededDraft)
        let grown = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            composer.value as? String == "短" + seededDraft && composer.frame.height > shortHeight + 20
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [grown], timeout: 5), .completed)
        composer.typeText(" layout")
        Thread.sleep(forTimeInterval: 0.3)
        app.buttons["preview-composer-layout-capture"].tap()
        let json = app.staticTexts["composer-layout-report"].label
        let report = try JSONDecoder().decode(ComposerLayoutReport.self, from: Data(json.utf8))
        let proposals = XCTAttachment(string: json)
        proposals.name = "composer-layout-proposals"; proposals.lifetime = .keepAlways; add(proposals)
        XCTAssertGreaterThan(report.requests, 0)
        XCTAssertFalse(report.parentHeightProposals.isEmpty)
        XCTAssertGreaterThan(report.measurements, 0)
        XCTAssertGreaterThan(report.placements, 0)
        XCTAssertEqual(report.invalidHeightProposals, 0)
        XCTAssertEqual(report.invalidSizes, 0)
        XCTAssertFalse(report.samples.isEmpty)
        XCTAssertTrue(report.samples.contains { $0.editor.height > 56 }, "The seeded draft must exercise multiline growth")
        for sample in report.samples {
            XCTAssertEqual(sample.leading.width, 48, accuracy: 0.5)
            XCTAssertEqual(sample.leading.height, 48, accuracy: 0.5)
            XCTAssertEqual(sample.trailing.width, 48, accuracy: 0.5)
            XCTAssertEqual(sample.trailing.height, 48, accuracy: 0.5)
            let remaining = max(0, sample.rowSize.width - sample.leading.width - sample.trailing.width - 20)
            XCTAssertEqual(try XCTUnwrap(sample.editorProposalWidth), remaining, accuracy: 0.5)
            XCTAssertEqual(sample.editor.width, remaining, accuracy: 0.5)
            XCTAssertEqual(sample.editor.minX - sample.leading.maxX, 10, accuracy: 0.5)
            XCTAssertEqual(sample.trailing.minX - sample.editor.maxX, 10, accuracy: 0.5)
            XCTAssertEqual(sample.leading.maxY, sample.rowSize.height, accuracy: 0.5)
            XCTAssertEqual(sample.editor.maxY, sample.rowSize.height, accuracy: 0.5)
            XCTAssertEqual(sample.trailing.maxY, sample.rowSize.height, accuracy: 0.5)
        }
        XCTAssertEqual(app.buttons["添加附件"].firstMatch.frame.width, 48, accuracy: 0.5)
        XCTAssertEqual(app.buttons["发送消息"].firstMatch.frame.width, 48, accuracy: 0.5)
        // No extra tap: Capture must retain the real editor and its focus.
        composer.typeText("!")
        XCTAssertEqual(composer.value as? String, "短" + seededDraft + " layout!")
    }

    // IOS-CHAT-02: actual source patches update the transcript subtree while the stable
    // navigation, header, editor and independent panels retain their body evaluations.
    func testSourcePatchesOnlyRebuildTranscriptRegion() {
        let app = launch("viewport", arguments: ["--probe-chat-updates", "--preview-source-controls", "--preview-reduce-motion"])
        let report = app.staticTexts["chat-update-report"], trigger = app.buttons["preview-chat-source-update"]
        XCTAssertTrue(report.waitForExistence(timeout: 8))
        XCTAssertTrue(trigger.waitForExistence(timeout: 3))
        var previousReport = "", stableSince = Date()
        let stable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let current = report.label
            if current != previousReport { previousReport = current; stableSince = Date() }
            return Date().timeIntervalSince(stableSince) >= 1
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [stable], timeout: 12), .completed)
        func counts() -> [String: Int] {
            Dictionary(uniqueKeysWithValues: report.label.split(separator: ";").compactMap { field -> (String, Int)? in
                let pair = field.split(separator: "=", maxSplits: 1)
                guard pair.count == 2, let value = Int(pair[1]) else { return nil }
                return (String(pair[0]), value)
            })
        }
        let before = counts()
        XCTAssertGreaterThan(before["transcript", default: 0], 0)
        for _ in 0..<3 {
            let previous = counts()["transcript", default: 0]
            trigger.tap()
            let applied = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                counts()["transcript", default: 0] > previous
            }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [applied], timeout: 5), .completed)
        }
        Thread.sleep(forTimeInterval: 0.3)
        let after = counts()
        XCTAssertEqual(trigger.value as? String, "3")
        XCTAssertGreaterThan(after["transcript", default: 0], before["transcript", default: 0])
        for region in ["navigation", "page", "header", "composer", "notices", "workspace"] {
            XCTAssertEqual(after[region], before[region], "Source patches rebuilt \(region): \(before) -> \(after)")
        }
        if before["nativeRow", default: 0] > 0 {
            XCTAssertEqual(after["nativeRow", default: 0] - before["nativeRow", default: 0], 3)
            XCTAssertEqual(after["nativeReconfigure", default: 0] - before["nativeReconfigure", default: 0], 3)
            XCTAssertEqual(after["nativeAuxiliary"], before["nativeAuxiliary"], "Content-only patches rebuilt auxiliary rows")
        }
    }

    // IOS-CHAT-07-R1: each source commit following a locally persisted keystroke
    // must preserve composer equality; the next keystroke is still editor-local.
    func testTypedComposerStaysIsolatedAcrossSourcePatches() {
        let app = launch("viewport", arguments: ["--probe-chat-updates", "--preview-source-controls", "--preview-reduce-motion"])
        let report = app.staticTexts["chat-update-report"], trigger = app.buttons["preview-chat-source-update"]
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        XCTAssertTrue(report.waitForExistence(timeout: 3))
        for character in ["t", "y", "p"] {
            composer.tap(); composer.typeText(character)
            waitForStableChatRegions(report)
            let before = chatRegionCounts(report)
            trigger.tap()
            let committed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                self.chatRegionCounts(report)["transcript", default: 0] > before["transcript", default: 0]
            }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [committed], timeout: 5), .completed)
            waitForStableChatRegions(report)
            let after = chatRegionCounts(report)
            XCTAssertEqual(after["composer"], before["composer"], "Source commit republished the typed draft")
        }
        XCTAssertEqual(composer.value as? String, "typ")
    }

    // SC89 / S31: unified activity trace expansion keeps reading anchors, timeline rows, and direct detail sheet access.
    func testToolGroupAndNestedCallKeepTheirReadingPosition() {
        let app = launch("tool", arguments: ["--preview-long-transcript", "--preview-tool-group"])
        let group = app.buttons["chat-tool-group"]
        XCTAssertTrue(group.waitForExistence(timeout: 8))
        let before = group.frame
        let groupHeader = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: before.midX, dy: before.midY))
        group.tap()
        let call = app.buttons["read，已完成"]
        XCTAssertTrue(call.waitForExistence(timeout: 3))
        XCTAssertEqual(group.frame.minY, before.minY, accuracy: 1)
        XCTAssertEqual(group.frame.width, before.width, accuracy: 1)
        capture("tool-group-nested-expanded", app: app)
        groupHeader.tap()
        XCTAssertFalse(call.isHittable)
        XCTAssertEqual(group.frame.minY, before.minY, accuracy: 1)
        groupHeader.tap()
        XCTAssertTrue(call.waitForExistence(timeout: 3))
        app.terminate()
    }

    func testCompactActivityTraceOneTapSheetAndCompleteHide() {
        let app = launch("tool", arguments: ["--preview-tool-group", "--preview-tool-thinking-loop", "--preview-reset-design"])
        defer { app.terminate() }
        let group = app.buttons["chat-tool-group"]
        XCTAssertTrue(group.waitForExistence(timeout: 8))
        XCTAssertEqual(app.buttons.matching(identifier: "chat-tool-group").count, 1, "All thinking and tools in the turn must merge into 1 capsule")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "思考过程")).firstMatch.exists,
                       "Card must not expose a separate standalone '思考过程' bar outside the unified capsule")
        XCTAssertTrue(group.label.contains("已完成 3 步操作"), "Unexpected trace label: \(group.label)")
        XCTAssertTrue(group.label.contains("读 1 文件"), "Unexpected breakdown label: \(group.label)")
        XCTAssertFalse(app.staticTexts["我先看现有目录结构与分组逻辑，再做统一收敛。"].exists,
                       "Pre-tool commentary must fold into the collapsed trace capsule rather than cluttering card prose")
        let reply = app.staticTexts["源文件检查完成。展开工具可查看摘要和按需读取完整输出。"]
        XCTAssertTrue(reply.exists)
        capture("compact-trace-collapsed-ios", app: app)

        group.tap()
        let readRow = app.buttons["read，已完成"]
        XCTAssertTrue(readRow.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["我先看现有目录结构与分组逻辑，再做统一收敛。"].waitForExistence(timeout: 3),
                      "Expanded timeline must render pre-tool commentary in chronological order")
        let thinkingRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "先定位入口与类型定义。")).firstMatch
        XCTAssertTrue(thinkingRow.exists, "Timeline must keep thinking steps inline inside the unified trace")
        capture("compact-trace-expanded-ios", app: app)

        // Expand inline thinking row to inspect typography, left accent bar, and wrapping, then collapse back.
        thinkingRow.tap()
        let expandedThinkingText = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "再按目录收敛需要检查的源文件范围")).firstMatch
        XCTAssertTrue(expandedThinkingText.waitForExistence(timeout: 3))
        capture("compact-trace-thinking-open-ios", app: app)
        thinkingRow.tap()

        // 1-tap on a readable timeline tool row opens the detail sheet directly.
        readRow.tap()
        XCTAssertTrue(app.buttons["读取下一页"].waitForExistence(timeout: 5))
        capture("compact-trace-sheet-ios", app: app)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.buttons["读取下一页"].waitForNonExistence(timeout: 4))
        XCTAssertTrue(app.buttons["历史与分支"].waitForExistence(timeout: 3))

        // Switch off "显示思考与工具调用" ("完全不显示") and verify both tool calls AND intermediate thinking disappear.
        app.buttons["返回"].firstMatch.tap()
        let settingsTab = app.buttons["root-tab-settings"]
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 4))
        settingsTab.tap()
        let settings = app.descendants(matching: .any)["settings-page"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 4))
        let toggle = app.descendants(matching: .any)["settings-show-tool-output"].firstMatch
        for _ in 0..<5 where !toggle.isHittable { settings.swipeUp() }
        XCTAssertTrue(toggle.waitForExistence(timeout: 3))
        XCTAssertTrue(toggle.label.contains("显示思考与工具调用"), "Unexpected settings toggle label: \(toggle.label)")
        capture("compact-trace-settings-zh-ios", app: app)
        toggle.tap()

        app.buttons["root-tab-chat"].tap()
        let runtime = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "对齐移动端的使用体验")).firstMatch
        XCTAssertTrue(runtime.waitForExistence(timeout: 4))
        runtime.tap()
        XCTAssertTrue(reply.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["chat-tool-group"].exists, "Tool activity trace must be completely hidden")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "先定位入口与类型定义。")).firstMatch.exists,
                       "Inline thinking steps must be hidden when showToolOutput is off")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "思考过程")).firstMatch.exists,
                       "Orphan intermediate thinking disclosures must also be hidden when showToolOutput is off")
        capture("compact-trace-complete-hide-ios", app: app)

        // Restore "显示工具调用输出" ON and confirm the unified trace returns cleanly (keeping UserDefaults clean for later tests).
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 4))
        settingsTab.tap()
        for _ in 0..<5 where !toggle.isHittable { settings.swipeUp() }
        XCTAssertTrue(toggle.waitForExistence(timeout: 3))
        toggle.tap()
        app.buttons["root-tab-chat"].tap()
        XCTAssertTrue(runtime.waitForExistence(timeout: 4))
        runtime.tap()
        XCTAssertTrue(app.buttons["chat-tool-group"].waitForExistence(timeout: 5))
    }

    // IOS-CHAT-13: independent hosts must resize their actual native cells through
    // the disclosure's intermediate heights and retain state after cell recycling.
    func testHostedToolDisclosureKeepsTheReplyAndCellInContinuousLayout() throws {
        let app = launch("tool", arguments: ["--preview-long-transcript", "--preview-tool-group", "--preview-scroll-frames"])
        defer { app.terminate() }
        let group = app.buttons["chat-tool-group"]
        XCTAssertTrue(group.waitForExistence(timeout: 8))
        let transcript = app.collectionViews["chat-transcript-native"].firstMatch
        XCTAssertTrue(transcript.exists)
        func assertContinuousLayout(_ samples: [ChatScrollFrame], opening: Bool) throws {
            let values = try samples.compactMap { sample -> ([Double], [Double], [Double])? in
                guard let row = sample.rows["tool-card:preview-tool"],
                      let cell = sample.cells?["tool-card:preview-tool"] else { return nil }
                let presented = try XCTUnwrap(sample.cells?["#presentation:tool-card:preview-tool"])
                return (row, cell, presented)
            }
            let first = try XCTUnwrap(values.first), last = try XCTUnwrap(values.last)
            let direction = opening ? 1.0 : -1.0
            XCTAssertGreaterThan(values.count, 3)
            XCTAssertGreaterThan((last.0[2] - first.0[2]) * direction, 60)
            XCTAssertGreaterThan((last.1[2] - first.1[2]) * direction, 60)
            XCTAssertGreaterThan((last.2[2] - first.2[2]) * direction, 60)
            for (row, cell, presented) in values {
                XCTAssertEqual(row[0], first.0[0], accuracy: 1)
                XCTAssertEqual(row[1], first.0[1], accuracy: 1)
                XCTAssertEqual(cell[0], first.1[0], accuracy: 1)
                XCTAssertEqual(cell[1], first.1[1], accuracy: 1)
                XCTAssertEqual(presented[0], first.2[0], accuracy: 1)
                XCTAssertEqual(presented[1], first.2[1], accuracy: 1)
                XCTAssertEqual(cell[2], row[2], accuracy: 1, "The native cell must follow the hosted reply's measured height")
                XCTAssertEqual(presented[2], row[2], accuracy: 1, "The presented native cell must follow the hosted reply without UIKit self-sizing lag")
            }
            for (before, after) in zip(values, values.dropFirst()) {
                XCTAssertGreaterThanOrEqual((after.1[2] - before.1[2]) * direction, -1)
                XCTAssertGreaterThanOrEqual((after.2[2] - before.2[2]) * direction, -1)
            }
            let low = min(first.1[2], last.1[2]), high = max(first.1[2], last.1[2])
            XCTAssertGreaterThan(values.filter { $0.1[2] > low + 1 && $0.1[2] < high - 1 }.count, 2)
            XCTAssertGreaterThan(values.filter { $0.2[2] > low + 1 && $0.2[2] < high - 1 }.count, 2)
        }
        for opening in [true, false, true] {
            let button = app.buttons["chat-tool-group"]
            let header = button.frame
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: header.midX, dy: header.minY + 20)).tap()
            try assertContinuousLayout(try chatScrollFrames(app), opening: opening)
        }
        let expandedCall = app.buttons["read，已完成"]
        XCTAssertTrue(expandedCall.exists)
        for _ in 0..<8 { transcript.swipeDown() }
        XCTAssertFalse(expandedCall.exists, "The source cell must leave the native reuse window")
        app.buttons["跳到最新消息"].tap()
        XCTAssertTrue(expandedCall.waitForExistence(timeout: 5), "Cell recycling must retain the trace disclosure state")
        capture("chat-native-tool-disclosure-recycled", app: app)
    }

    // IOS-CHAT-13-R4: sampling after idle misses a one-frame anchor jump. Keep a
    // downstream row fixed on every display tick while the preceding row resizes.
    func testDisclosureAboveViewportPreservesEveryReadingFrame() throws {
        let app = launch("tool", arguments: ["--preview-tool-group", "--preview-above-viewport-disclosure", "--preview-scroll-frames"])
        defer { app.terminate() }
        let transcript = chatTranscript(app)
        let group = app.buttons["chat-tool-group"]
        XCTAssertTrue(app.buttons["preview-above-disclosure"].waitForExistence(timeout: 8))
        for _ in 0..<6 where !group.isHittable { transcript.swipeDown() }
        XCTAssertTrue(group.isHittable)
        let viewport = transcript.frame
        let displacement = max(0, group.frame.maxY - viewport.minY + 5)
        transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.7)).press(forDuration: 0.05,
            thenDragTo: app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: viewport.minX + viewport.width * 0.8,
                dy: viewport.minY + viewport.height * 0.7 - displacement)), withVelocity: .slow, thenHoldForDuration: 0.3)
        let anchor = app.staticTexts["上方展开阅读锚点"]
        XCTAssertTrue(anchor.isHittable)
        XCTAssertLessThan(group.frame.midY, viewport.minY, "The disclosure header must start above the viewport")
        let before = anchor.frame
        for _ in 0..<2 {
            app.buttons["preview-above-disclosure"].tap()
            let samples = try chatScrollFrames(app)
            for id in ["native-reader-user", "#presentation:native-reader-user"] {
                let cells = samples.compactMap { $0.cells?[id] }
                XCTAssertGreaterThan(cells.count, 3)
                XCTAssertEqual(cells.count, samples.count, "The same reading row must be present on every frame")
                let first = try XCTUnwrap(cells.first)
                for frame in cells { XCTAssertEqual(frame[0], first[0], accuracy: 1, id) }
            }
            let heights = samples.compactMap { $0.cells?["tool-card:preview-tool"]?[2] }
            XCTAssertGreaterThan(try XCTUnwrap(heights.max()) - XCTUnwrap(heights.min()), 50,
                "The preceding hosted cell must actually change height during measurement")
            XCTAssertEqual(anchor.frame.minY, before.minY, accuracy: 1)
        }
        capture("above-viewport-disclosure-reading-anchor", app: app)
    }

    // IOS-CHAT-13-R3: a real file-summary cell must retain its disclosure after
    // leaving the reuse window, without borrowing another summary's state.
    func testHostedFileSummaryRetainsExpansionAfterCellReuse() throws {
        let app = launch("changes", arguments: ["--preview-many-files", "--preview-long-transcript"])
        defer { app.terminate() }
        let expand = app.buttons["turn-changes-expand-preview-review"]
        let found = expand.waitForExistence(timeout: 10)
        if !found {
            capture("chat-file-summary-missing", app: app)
            print("FILE_SUMMARY_INPUTS " + String(describing: app.staticTexts["change-detail-requests"].value))
            print("FILE_SUMMARY_MISSING " + app.debugDescription)
        }
        XCTAssertTrue(found)
        expand.tap()
        let sixth = app.buttons["turn-change-file-change-6"]
        XCTAssertTrue(sixth.waitForExistence(timeout: 5))
        XCTAssertTrue(expand.label.contains("收起"))
        let transcript = app.collectionViews["chat-transcript-native"].firstMatch
        for _ in 0..<8 { transcript.swipeDown() }
        XCTAssertFalse(expand.exists, "The source must leave the reuse window")
        app.buttons["跳到最新消息"].tap()
        XCTAssertTrue(sixth.waitForExistence(timeout: 5))
        XCTAssertTrue(expand.label.contains("收起"), "Recycling must retain the file-summary expansion")
        capture("chat-native-file-summary-recycled", app: app)
    }

    // IOS-CHAT-13-R5: prose after a tool call splits the final reply, and the new card
    // takes over the turn anchors. The original row must drop its retained summary.
    func testFileSummaryFollowsAnchorsWhenTheReplySplits() throws {
        let app = launch("changes", arguments: ["--preview-long-transcript", "--preview-source-controls",
                                                "--preview-change-anchor-handoff"])
        defer { app.terminate() }
        let summaries = app.buttons.matching(identifier: "turn-changes-open-preview-review")
        XCTAssertTrue(summaries.firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(summaries.count, 1)
        app.buttons["preview-chat-source-update"].tap()
        let continuation = app.staticTexts["工具调用后的补充说明。"]
        XCTAssertTrue(continuation.waitForExistence(timeout: 5))
        // Wait for the new card's asynchronous match before counting the old row's cards.
        func followed() -> Bool {
            summaries.allElementsBoundByIndex.contains { $0.frame.minY > continuation.frame.minY }
        }
        let deadline = Date().addingTimeInterval(5)
        while !followed() && Date() < deadline { Thread.sleep(forTimeInterval: 0.1) }
        XCTAssertTrue(followed(), "The summary follows the new final card")
        XCTAssertEqual(summaries.count, 1, "Only the row that owns the anchors shows the summary")
        capture("chat-file-summary-anchor-handoff", app: app)
    }

    // IOS-CHAT-13-R3: capture the first native frames on return, before WebKit
    // finishes loading; a final settled screenshot alone misses the height flash.
    func testHostedMathRetainsMeasuredHeightAfterCellReuse() throws {
        let app = launch("tool", arguments: ["--preview-math-row", "--preview-scroll-frames"])
        defer { app.terminate() }
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 15))
        func waitForRenderedFormula() {
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                let web = app.webViews.firstMatch
                return web.isHittable && web.frame.height > 20 &&
                    web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "公式复用锚点")).firstMatch.exists &&
                    !web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "\\frac")).firstMatch.exists
            }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 15), .completed,
                           "A sized web view must contain rendered math, not the raw-source fallback: " + app.webViews.firstMatch.debugDescription)
        }
        waitForRenderedFormula()
        let transcript = app.collectionViews["chat-transcript-native"].firstMatch
        let original = app.webViews.firstMatch.frame.height
        XCTAssertGreaterThan(original, 20)
        for _ in 0..<8 { transcript.swipeDown() }
        XCTAssertFalse(app.webViews.firstMatch.exists, "The math host must leave the reuse window")
        app.buttons["跳到最新消息"].tap()
        let samples = try chatScrollFrames(app)
        let heights = samples.compactMap { $0.cells?["math-recycled"]?[2] }
        XCTAssertGreaterThan(heights.count, 3)
        let first = try XCTUnwrap(heights.first)
        for height in heights { XCTAssertEqual(height, first, accuracy: 1, "A recycled formula must reserve its measured height immediately") }
        waitForRenderedFormula()
        XCTAssertEqual(app.webViews.firstMatch.frame.height, original, accuracy: 1)
        capture("chat-native-math-recycled", app: app)
    }

    // PERF-11: traverse many lazily mounted history cards in both directions; the
    // same gesture sequence is also the Time Profiler baseline/candidate workload.
    func testLongTranscriptScrollsBothWaysAndReturnsToLatest() {
        let app = launch("tool", arguments: ["--preview-long-transcript"])
        let latest = app.staticTexts["源文件检查完成。展开工具可查看摘要和按需读取完整输出。"]
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        XCTAssertTrue(latest.isHittable)
        let transcript = chatTranscript(app)
        let header = app.buttons["chat-title"].frame
        for direction in [1.0, -1.0, 1.0] {
            print("SCROLL_PROBE direction=\(direction) start=\(Date().timeIntervalSince1970)")
            for _ in 0..<5 {
                let start = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: direction > 0 ? 0.25 : 0.75))
                let end = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: direction > 0 ? 0.75 : 0.25))
                start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.05)
            }
            print("SCROLL_PROBE direction=\(direction) end=\(Date().timeIntervalSince1970)")
            XCTAssertEqual(app.buttons["chat-title"].frame, header)
        }
        XCTAssertFalse(latest.isHittable)
        let jump = app.buttons["跳到最新消息"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        capture("long-transcript-reading", app: app)
        jump.tap()
        XCTAssertTrue(latest.isHittable)
        XCTAssertFalse(jump.exists)
        capture("long-transcript-back-at-latest", app: app)
    }

    // SC90: endpoints miss scroll reversals. Sample the actual viewport across a
    // long lazy jump, including the button's disappearance and settling frames.
    func testJumpToLatestMovesContinuouslyWithoutReversing() throws {
        try verifyJumpToLatest(reduced: false, distances: [5, 2, 9])
    }

    // SC90: the same tail target must settle immediately under reduced motion.
    func testJumpToLatestRespectsReducedMotion() throws {
        try verifyJumpToLatest(reduced: true, distances: [5])
    }

    private func verifyJumpToLatest(reduced: Bool, distances: [Int]) throws {
        let app = launch("tool", arguments: ["--preview-long-transcript", "--preview-scroll-frames"]
            + (reduced ? ["--preview-reduce-motion"] : []))
        defer { app.terminate() }
        let latest = app.staticTexts["源文件检查完成。展开工具可查看摘要和按需读取完整输出。"]
        XCTAssertTrue(latest.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        for distance in distances {
            for _ in 0..<distance {
                let start = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.25))
                let end = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.75))
                start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.05)
            }
            XCTAssertFalse(latest.isHittable)
            let jump = app.buttons["跳到最新消息"]
            XCTAssertTrue(jump.waitForExistence(timeout: 3))
            jump.tap()
            let samples = try chatScrollFrames(app)
            try assertChatScrollMotion(samples, reduced: reduced)
            XCTAssertTrue(latest.isHittable)
            XCTAssertFalse(jump.exists)
        }
    }

    // SC90 / V03: source patches arriving during the jump must still land at the
    // newest content; a later user drag must cancel that explicit tail target.
    func testJumpToLatestFollowsUpdatesAndAllowsReadingAgain() throws {
        let app = launch("viewport", arguments: ["--preview-scroll-frames", "--preview-jump-updates"])
        defer { app.terminate() }
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        transcript.swipeDown(); transcript.swipeDown()
        app.buttons["跳到最新消息"].tap()
        let samples = try chatScrollFrames(app)
        try assertChatScrollMotion(samples, stableRowSizes: false)
        let newest = app.staticTexts["新增尾部 4"]
        XCTAssertTrue(newest.isHittable, "The initial tail plus three patches must all be followed")
        XCTAssertFalse(app.buttons["跳到最新消息"].exists)
        transcript.swipeDown(); transcript.swipeDown()
        let anchor = try XCTUnwrap(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 "))
            .allElementsBoundByIndex.first { $0.isHittable && $0.frame.minY > transcript.frame.minY + 10 && $0.frame.maxY < transcript.frame.maxY - 10 })
        let before = anchor.frame
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "刷新 Git 工作分支")).firstMatch.tap()
        XCTAssertEqual(anchor.frame.minY, before.minY, accuracy: 1)
        XCTAssertTrue(app.buttons["跳到最新消息"].exists)
    }

    // IOS-CHAT-13: a second explicit action must interrupt the old native scroll
    // immediately. Endpoints alone pass even if the old question jump runs first.
    func testJumpToLatestInterruptsTheInFlightQuestionLocation() throws {
        let app = launch("viewport", arguments: ["--preview-question-reminder", "--preview-scroll-frames", "--preview-question-preemption"])
        defer { app.terminate() }
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.45)).press(forDuration: 0.05,
            thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.7)),
            withVelocity: .slow, thenHoldForDuration: 0.3)
        let reminder = app.buttons["chat-question-reminder"]
        XCTAssertTrue(reminder.waitForExistence(timeout: 3))
        reminder.tap()
        let samples = try chatScrollFrames(app)
        let command = try XCTUnwrap(samples.compactMap(\.requestPreemption).first)
        XCTAssertTrue(command.oldAnimating, "The replacement must be issued during the original native animation")
        XCTAssertGreaterThan(command.latestSequence, command.questionSequence)
        XCTAssertEqual(command.latestContextGeneration, command.contextGeneration)
        let after = samples.filter { $0.time >= command.issuedAt + 0.05 }
        XCTAssertGreaterThan(after.count, 3)
        XCTAssertTrue(after.allSatisfy { $0.offset >= command.issuedOffset - 2 }, "The old question animator must stop when the new latest action is accepted")
        let last = try XCTUnwrap(after.last)
        XCTAssertEqual(last.bottom - last.offset, 0, accuracy: 2)
        XCTAssertFalse(app.buttons["跳到最新消息"].exists)
        transcript.swipeDown()
        XCTAssertTrue(app.buttons["跳到最新消息"].waitForExistence(timeout: 3), "A later real gesture must still cancel following")
    }

    private func assertChatScrollMotion(_ samples: [ChatScrollFrame], reduced: Bool = false, stableRowSizes: Bool = true) throws {
        let first = try XCTUnwrap(samples.first), last = try XCTUnwrap(samples.last)
        XCTAssertGreaterThan(first.bottom - first.offset, 300)
        XCTAssertEqual(last.bottom - last.offset, 0, accuracy: 2)
        let distance = samples.map { $0.bottom - $0.offset }
        if reduced {
            XCTAssertTrue(samples.filter { $0.time > 0.25 }.allSatisfy { abs($0.bottom - $0.offset) <= 2 })
        } else {
            XCTAssertGreaterThan(distance.filter { $0 > 2 && $0 < distance[0] - 2 }.count, 2)
        }
        var comparedRows = 0
        for (before, after) in zip(samples, samples.dropFirst()) {
            // Lazy estimates can change the total height without moving visible
            // content. Compare the same rendered rows, not estimated bottom distance.
            for (id, frame) in after.rows {
                guard let previous = before.rows[id] else { continue }
                comparedRows += 1
                XCTAssertLessThanOrEqual(frame[0] - previous[0], 2, "Visible row reversed: \(id), \(previous) -> \(frame)")
                XCTAssertEqual(frame[1], previous[1], accuracy: 1, "Visible row width changed: \(id)")
                if stableRowSizes { XCTAssertEqual(frame[2], previous[2], accuracy: 1, "Visible row height changed: \(id)") }
            }
            XCTAssertEqual(after.width, first.width, accuracy: 1)
            XCTAssertEqual(after.height, first.height, accuracy: 1)
        }
        XCTAssertGreaterThan(comparedRows, 3)
    }

    private struct ChatScrollFrame: Decodable {
        struct RequestPreemption: Decodable {
            let issuedAt: Double
            let issuedOffset: Double
            let oldAnimating: Bool
            let questionSequence: Int
            let latestSequence: Int
            let contextGeneration: Int
            let latestContextGeneration: Int
        }
        let time: Double
        let offset: Double
        let bottom: Double
        let width: Double
        let height: Double
        let rows: [String: [Double]]
        let cells: [String: [Double]]?
        let requestPreemption: RequestPreemption?
    }

    private func chatScrollFrames(_ app: XCUIApplication) throws -> [ChatScrollFrame] {
        let report = app.buttons["chat-title"]
        let finished = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value BEGINSWITH '['"), object: report)
        XCTAssertEqual(XCTWaiter.wait(for: [finished], timeout: 4), .completed)
        let json = try XCTUnwrap(report.value as? String)
        print("CHAT_SCROLL_FRAMES \(json)")
        return try JSONDecoder().decode([ChatScrollFrame].self, from: Data(json.utf8))
    }

    func testLongFinalReplyKeepsReadingPositionAndOnlyFollowsAfterJump() {
        let app = launch("viewport")
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        transcript.swipeDown()
        transcript.swipeDown()
        let visible = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 "))
            .allElementsBoundByIndex.filter { $0.isHittable && $0.frame.minY > transcript.frame.minY + 10 && $0.frame.maxY < transcript.frame.maxY - 10 }
        XCTAssertFalse(visible.isEmpty)
        guard let anchor = visible.first else { return }
        let before = anchor.frame.minY
        let refresh = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "刷新 Git 工作分支")).firstMatch
        XCTAssertTrue(refresh.waitForExistence(timeout: 3))
        refresh.tap()
        XCTAssertTrue(app.buttons["跳到最新消息"].waitForExistence(timeout: 3))
        XCTAssertEqual(before, anchor.frame.minY, accuracy: 1)
        capture("viewport-reading", app: app)
        app.buttons["跳到最新消息"].tap()
        let last = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "新增尾部 ")).allElementsBoundByIndex.last
        capture("viewport-after-jump", app: app)
        XCTAssertTrue(last?.isHittable == true, "Latest text frame: \(String(describing: last?.frame)); viewport: \(transcript.frame)")
        refresh.tap()
        let newest = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "新增尾部 ")).allElementsBoundByIndex.last
        XCTAssertTrue(newest?.isHittable == true)
        XCTAssertFalse(app.buttons["跳到最新消息"].exists)
        capture("viewport-following", app: app)
    }

    // CHAT-PAGING-08: a label change must resize the rendered pill over multiple
    // frames; movement within the same pull phase must not resize the pill.
    func testHistoryStatusMorphsOnlyAtPhaseChanges() throws {
        for reduced in [false, true] {
            try checkHistoryStatusMorph(reduced: reduced, narrow: false)
        }
    }

    // CHAT-PAGING-09: a width-constrained loading title must not add a second row
    // at release (including intermediate frames), or move the pill vertically.
    func testNarrowHistoryStatusStaysOnOneLineWhileMorphing() throws {
        try checkHistoryStatusMorph(reduced: false, narrow: true)
    }

    private func checkHistoryStatusMorph(reduced: Bool, narrow: Bool) throws {
        let arguments = (reduced ? ["--preview-reduce-motion"] : []) + (narrow ? ["--preview-narrow-history-status"] : [])
        let app = launch("history-status-motion", arguments: arguments)
        defer { app.terminate() }
        let advance = app.buttons["history-motion-advance"]
        let report = app.staticTexts["history-motion-frames"]
        let pull = app.descendants(matching: .any)["chat-history-pull"].firstMatch
        let loading = app.descendants(matching: .any)["chat-history-loading"].firstMatch
        XCTAssertTrue(pull.waitForExistence(timeout: 5))
        XCTAssertEqual(pull.label, "下拉加载历史")
        for (index, label) in ["下拉加载历史", "松手加载", "下拉加载历史", "松手加载", "正在加载更早的历史…"].enumerated() {
            advance.tap()
            let finished = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label BEGINSWITH '['"), object: report)
            XCTAssertEqual(XCTWaiter.wait(for: [finished], timeout: 3), .completed)
            let samples = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(report.label.utf8)) as? [[Double]])
            let first = try XCTUnwrap(samples.first), last = try XCTUnwrap(samples.last)
            print("HISTORY_STATUS_FRAMES reduced=\(reduced) narrow=\(narrow) step=\(index) \(report.label)")
            XCTAssertGreaterThan(samples.count, 3)
            XCTAssertTrue(samples.allSatisfy { abs($0[2] - first[2]) <= 1 }, "Status changed height between frames")
            // At the default font size, one line fits beside the 18 pt glyph with 16 pt padding.
            XCTAssertLessThanOrEqual(last[2], 35, "Status exceeded the height of a single row")
            if index == 4 {
                XCTAssertFalse(pull.exists)
                XCTAssertEqual(loading.label, label)
                XCTAssertTrue(samples.allSatisfy { abs($0[0] - first[0]) <= 1 }, "Release moved the pill")
            } else {
                XCTAssertEqual(pull.label, label)
            }
            if index == 0 {
                XCTAssertTrue(samples.allSatisfy { abs($0[1] - first[1]) <= 1 }, "Finger movement resized the pill")
                continue
            }
            let direction: Double = index == 1 || index == 3 ? -1 : 1
            XCTAssertGreaterThan((last[1] - first[1]) * direction, 5)
            for (before, after) in zip(samples, samples.dropFirst()) {
                XCTAssertGreaterThanOrEqual((after[1] - before[1]) * direction, -1, "Pill width reversed")
            }
            let low = min(first[1], last[1]), high = max(first[1], last[1])
            let inBetween = samples.filter { $0[1] > low + 1 && $0[1] < high - 1 }
            if reduced {
                XCTAssertTrue(inBetween.isEmpty, "Reduce Motion still interpolated width")
            } else {
                XCTAssertGreaterThan(Set(inBetween.map { Int($0[1].rounded()) }).count, 2,
                                     "Pill width jumped instead of morphing")
            }
        }
    }

    // IOS-CHAT-13: a real remote history page must prepend through SQLite and
    // receive an applied acknowledgement without moving the same native text.
    func testHistoryPrependPreservesTheVisibleReadingAnchor() throws {
        try checkHistoryPrependPreservesTheVisibleReadingAnchor(reduced: true)
    }

    // CHAT-PAGING-07: the animated overlay must preserve the same anchor and retire after prepend.
    func testAnimatedHistoryPrependPreservesTheVisibleReadingAnchor() throws {
        try checkHistoryPrependPreservesTheVisibleReadingAnchor(reduced: false)
    }

    private func checkHistoryPrependPreservesTheVisibleReadingAnchor(reduced: Bool) throws {
        let app = launch("tool", arguments: ["--preview-history-prepend", "--preview-scroll-frames"]
            + (reduced ? ["--preview-reduce-motion"] : []))
        defer { app.terminate() }
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        let delivery = app.buttons["preview-history-deliver"]
        XCTAssertTrue(delivery.waitForExistence(timeout: 3))
        // CHAT-PAGING-02: hold the response and observe the foreground paging indicator.
        let historyProgress = app.descendants(matching: .any)["chat-history-loading"].firstMatch
        func protocolFields() -> [String: String] {
            Dictionary(uniqueKeysWithValues: ((delivery.value as? String) ?? "").split(separator: ";").compactMap { field in
                let pair = field.split(separator: "=", maxSplits: 1)
                return pair.count == 2 ? (String(pair[0]), String(pair[1])) : nil
            })
        }
        let tail = app.staticTexts["历史分页阅读锚点 32"]
        let initialTail = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in tail.isHittable }, object: tail)
        XCTAssertEqual(XCTWaiter.wait(for: [initialTail], timeout: 5), .completed)
        XCTAssertEqual(protocolFields()["requests"], "0", "Paging starts only after the reader scrolls toward older content")
        XCTAssertEqual(protocolFields()["publishedMessages"], "12")
        XCTAssertEqual(protocolFields()["publishedHistory20"], "false")
        XCTAssertFalse(historyProgress.exists)
        for _ in 0..<12 where !delivery.isEnabled {
            transcript.swipeDown()
            settle()
        }
        XCTAssertTrue(waitUntilEnabled(delivery, timeout: 3), (delivery.value as? String) ?? "Missing history request")
        guard delivery.isEnabled else { return }
        XCTAssertTrue(historyProgress.waitForExistence(timeout: 3))
        XCTAssertEqual(historyProgress.label, "正在加载更早的历史…")
        let pending = protocolFields()
        XCTAssertEqual(pending["requests"], "1")
        XCTAssertEqual(pending["responses"], "0")
        XCTAssertEqual(pending["before"], "history-entry-21")
        XCTAssertEqual(pending["target"], "history-entry-32")
        XCTAssertEqual(pending["ack"], "none")
        XCTAssertEqual(pending["error"], "none")
        let syncId = try XCTUnwrap(pending["sync"])
        XCTAssertNotEqual(syncId, "none")
        settle()
        let viewport = transcript.frame
        let anchor = try XCTUnwrap(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "历史分页阅读锚点 "))
            .allElementsBoundByIndex.first { $0.isHittable && $0.frame.minY > viewport.minY + 10 && $0.frame.maxY < viewport.maxY - 10 })
        let anchorLabel = anchor.label
        let before = anchor.frame
        settle()
        XCTAssertEqual(anchor.frame.minY, before.minY, accuracy: 1, "The pending-page measurement must be stationary")
        delivery.tap()
        let applied = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in protocolFields()["ack"] == "applied" }, object: delivery)
        XCTAssertEqual(XCTWaiter.wait(for: [applied], timeout: 5), .completed, (delivery.value as? String) ?? "Missing applied acknowledgement")
        let published = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let fields = protocolFields()
            return fields["publishedMessages"] == "32" && fields["publishedHistory20"] == "true"
        }, object: delivery)
        XCTAssertEqual(XCTWaiter.wait(for: [published], timeout: 5), .completed,
            "Measure only after the chat's observed transcript contains the prepended history: \((delivery.value as? String) ?? "missing")")
        settle()
        let after = app.staticTexts.matching(NSPredicate(format: "label == %@", anchorLabel)).firstMatch
        XCTAssertTrue(after.isHittable, "The same reading text must remain in the viewport after prepend")
        XCTAssertEqual(after.frame.minY, before.minY, accuracy: 1)
        XCTAssertEqual(after.frame.width, before.width, accuracy: 1)
        XCTAssertEqual(after.frame.height, before.height, accuracy: 1)
        XCTAssertEqual(transcript.frame, viewport)
        let frames = try chatScrollFrames(app)
        let firstSample = try XCTUnwrap(frames.first)
        let anchorID = try XCTUnwrap(firstSample.cells?.filter { id, frame in
            id.hasPrefix("history-message-") && frame[0] > viewport.minY + 10 &&
                frame[0] + frame[2] < viewport.maxY - 10
        }.min { $0.value[0] < $1.value[0] }?.key)
        for id in [anchorID, "#presentation:" + anchorID] {
            let cellFrames = frames.compactMap { $0.cells?[id] }
            XCTAssertGreaterThan(cellFrames.count, 3)
            XCTAssertEqual(cellFrames.count, frames.count, "The original row must remain visible in every sampled frame")
            let firstFrame = try XCTUnwrap(cellFrames.first)
            for frame in cellFrames {
                XCTAssertEqual(frame[0], firstFrame[0], accuracy: 1, "History prepend moved the reading anchor for one frame: " + id)
            }
        }
        let completed = protocolFields()
        XCTAssertEqual(completed["requests"], "1")
        XCTAssertEqual(completed["responses"], "1")
        XCTAssertEqual(completed["sync"], syncId)
        XCTAssertEqual(completed["ackSync"], syncId)
        XCTAssertEqual(completed["ack"], "applied")
        XCTAssertEqual(completed["range"], "history")
        XCTAssertEqual(completed["mode"], "prepend")
        XCTAssertEqual(completed["selection"], "absent")
        XCTAssertEqual(completed["entries"], "20")
        XCTAssertEqual(completed["publishedMessages"], "32")
        XCTAssertEqual(completed["publishedHistory20"], "true")
        XCTAssertEqual(completed["error"], "none")
        XCTAssertTrue(historyProgress.waitForNonExistence(timeout: 3))
        capture("history-prepend-reading-anchor", app: app)
        let jump = app.buttons["跳到最新消息"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        jump.tap()
        let latest = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in tail.isHittable }, object: tail)
        XCTAssertEqual(XCTWaiter.wait(for: [latest], timeout: 5), .completed)
        let older = app.staticTexts["历史分页阅读锚点 20"]
        for _ in 0..<20 where !older.isHittable {
            transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.4)).press(forDuration: 0.05,
                thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.75)), withVelocity: .slow, thenHoldForDuration: 0.2)
            settle()
        }
        XCTAssertTrue(older.isHittable, "The applied response must expose real older messages above the original page")
        XCTAssertEqual(protocolFields()["requests"], "1", "The completed history range must not request a second page")
    }

    func testQuestionReminderAppearsWhileReadingAndLocatesTheOriginalWithoutFollowing() {
        for dark in [false, true] {
            let app = launch("viewport", dark: dark, arguments: ["--preview-question-reminder"])
            XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
            let reminder = app.buttons["chat-question-reminder"]
            XCTAssertFalse(reminder.exists, "Following a long reply must not show the question automatically")
            let transcript = chatTranscript(app)
            let viewport = transcript.frame
            transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.45)).press(forDuration: 0.05,
                thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.7)), withVelocity: .slow, thenHoldForDuration: 0.3)
            XCTAssertTrue(reminder.waitForExistence(timeout: 3), String(describing: app.buttons["chat-title"].value))
            XCTAssertTrue(reminder.label.contains("帮我比较这两种实现"))
            XCTAssertTrue(reminder.label.contains("👩🏽‍💻"), "Accessibility keeps the complete question")
            XCTAssertGreaterThanOrEqual(reminder.frame.height, 48)
            XCTAssertLessThan(reminder.frame.height, 110)
            XCTAssertEqual(transcript.frame, viewport, "The reminder must not resize the transcript")
            let anchor = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 "))
                .allElementsBoundByIndex.first { $0.isHittable && $0.frame.minY > viewport.minY + 120 && $0.frame.maxY < viewport.maxY - 20 }
            XCTAssertNotNil(anchor)
            let before = anchor?.frame.minY
            app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "刷新 Git 工作分支")).firstMatch.tap()
            settle()
            recordAnchorDiagnostics(app)
            if let anchor, let before { XCTAssertEqual(anchor.frame.minY, before, accuracy: 1) }
            capture("question-reminder-reading-\(dark)", app: app)
            reminder.tap()
            XCTAssertTrue(reminder.waitForNonExistence(timeout: 5))
            let original = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "帮我比较这两种实现")).firstMatch
            XCTAssertTrue(original.isHittable)
            XCTAssertTrue(app.buttons["跳到最新消息"].exists, "Locating the question leaves following disabled")
            capture("question-reminder-original-\(dark)", app: app)
            transcript.swipeUp()
            XCTAssertTrue(reminder.waitForNonExistence(timeout: 3), "Scrolling toward newer content clears the earlier-reading intent")
            transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.45)).press(forDuration: 0.05,
                thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.6)), withVelocity: .slow, thenHoldForDuration: 0.2)
            recordAnchorDiagnostics(app)
            XCTAssertTrue(reminder.waitForExistence(timeout: 3))
            app.buttons["跳到最新消息"].tap()
            XCTAssertTrue(reminder.waitForNonExistence(timeout: 5))
            app.terminate()
        }
    }

    // IOS-CHAT-13: a hosted message must constrain both horizontal readers to the
    // chat width; their native pans must move content without moving the vertical anchor.
    func testChatCodeAndTableScrollHorizontallyWithoutMovingTheReadingAnchor() {
        let app = launch("viewport", arguments: ["--preview-viewport-rich-content", "--preview-reduce-motion"])
        defer { app.terminate() }
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        let anchor = app.staticTexts["原生行横向阅读锚点"]
        XCTAssertTrue(anchor.waitForExistence(timeout: 5))
        XCTAssertTrue(anchor.isHittable)
        let viewport = transcript.frame
        let before = anchor.frame
        for identifier in ["chat-code-horizontal", "chat-table-horizontal"] {
            let horizontal = app.scrollViews[identifier].firstMatch
            XCTAssertTrue(horizontal.isHittable)
            XCTAssertGreaterThanOrEqual(horizontal.frame.minX, viewport.minX)
            XCTAssertLessThanOrEqual(horizontal.frame.maxX, viewport.maxX)
            let text = identifier == "chat-code-horizontal"
                ? app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "native_horizontal_code_start_")).firstMatch
                : app.staticTexts["横向表格起点"]
            let x = text.frame.minX
            horizontal.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).press(forDuration: 0.05,
                thenDragTo: horizontal.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5)),
                withVelocity: .slow, thenHoldForDuration: 0.2)
            XCTAssertLessThan(text.frame.minX, x - 80, "The horizontal gesture must move actual content")
            XCTAssertEqual(anchor.frame.minY, before.minY, accuracy: 1)
            XCTAssertEqual(transcript.frame, viewport)
        }
        XCTAssertTrue(app.staticTexts["横向表格终点"].isHittable)
        capture("chat-native-horizontal-code-table", app: app)
    }

    // IOS-CHAT-04: after explicit question positioning, native idle and a later source
    // publication cannot resume following. This reaches the command independently of
    // the existing stationary-reading/source assertion in the broader reminder case.
    func testQuestionLocationRemainsReadingAfterNativeIdleAndSourcePublication() {
        let app = launch("viewport", arguments: ["--preview-question-reminder"])
        defer { app.terminate() }
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        let reminder = app.buttons["chat-question-reminder"]
        transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.45)).press(forDuration: 0.05,
            thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.7)), withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(reminder.waitForExistence(timeout: 3))
        reminder.tap()
        XCTAssertTrue(reminder.waitForNonExistence(timeout: 5))
        let original = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "帮我比较这两种实现")).firstMatch
        XCTAssertTrue(original.isHittable)
        XCTAssertTrue(app.buttons["跳到最新消息"].exists)
        settle()
        let locatedY = original.frame.minY
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "刷新 Git 工作分支")).firstMatch.tap()
        settle()
        XCTAssertEqual(original.frame.minY, locatedY, accuracy: 1)
        XCTAssertFalse(reminder.exists)
        XCTAssertTrue(app.buttons["跳到最新消息"].exists)
    }

    // CHAT-QUESTION-02: source appends below a reader must not change the predecessor.
    func testQuestionReminderKeepsTheReadingQuestionAcrossSourceAppends() {
        let app = launch("viewport", arguments: ["--preview-viewport-rows", "--preview-reduce-motion", "--probe-chat-updates"])
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        let reminder = app.buttons["chat-question-reminder"]
        for _ in 0..<8 where !reminder.exists {
            transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.45)).press(forDuration: 0.05,
                thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.7)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        recordAnchorDiagnostics(app)
        XCTAssertTrue(reminder.waitForExistence(timeout: 3))
        XCTAssertTrue(reminder.label.contains("检查长回复滚动"))
        let publication = app.staticTexts["chat-update-report"]
        XCTAssertTrue(publication.waitForExistence(timeout: 5))
        waitForStableChatRegions(publication)
        let anchor = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 "))
            .allElementsBoundByIndex.first { $0.isHittable && $0.frame.minY > transcript.frame.minY + 120 && $0.frame.maxY < transcript.frame.maxY - 20 }
        if anchor == nil {
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = "E3 missing reading anchor accessibility hierarchy"; hierarchy.lifetime = .keepAlways
            add(hierarchy)
            let anchors = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 ")).allElementsBoundByIndex
            let details = anchors.enumerated().map { index, candidate in
                "\(index): label=\(candidate.label); frame=\(candidate.frame); isHittable=\(candidate.isHittable)"
            }
            let query = XCTAttachment(string: "count=\(anchors.count); viewport=\(transcript.frame)\n" + details.joined(separator: "\n"))
            query.name = "E3 missing reading anchor accessibility query"; query.lifetime = .keepAlways
            add(query)
            // Diagnose a delayed AX snapshot without repairing the original nil or
            // changing the assertion. Successful runs never perform these reads.
            let recoveryStarted = Date()
            var polls = 0, finalCount = anchors.count
            var recoveredAfter: TimeInterval?
            var recoveredElement = "none"
            let recovery = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                polls += 1
                let candidates = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 ")).allElementsBoundByIndex
                finalCount = candidates.count
                guard let candidate = candidates.first(where: {
                    $0.isHittable && $0.frame.minY > transcript.frame.minY + 120 && $0.frame.maxY < transcript.frame.maxY - 20
                }) else { return false }
                recoveredAfter = Date().timeIntervalSince(recoveryStarted)
                recoveredElement = "label=\(candidate.label); frame=\(candidate.frame)"
                return true
            }, object: nil)
            let recoveryResult = XCTWaiter.wait(for: [recovery], timeout: 10)
            let recoveryTime = recoveredAfter.map { String(format: "%.3f", $0) } ?? "none"
            let recoveryReport = XCTAttachment(string: "originalAnchor=nil; recovered=\(recoveryResult == .completed); recoveredAfter=\(recoveryTime); elapsed=\(Date().timeIntervalSince(recoveryStarted)); polls=\(polls); finalCount=\(finalCount); \(recoveredElement)")
            recoveryReport.name = "E3 missing reading anchor recovery diagnostic"; recoveryReport.lifetime = .keepAlways
            add(recoveryReport)
            let scopedAnchors = transcript.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 ")).allElementsBoundByIndex
            let scopedFirst = scopedAnchors.first.map { "label=\($0.label); frame=\($0.frame)" } ?? "none"
            let scopedHierarchy = XCTAttachment(string: transcript.debugDescription)
            scopedHierarchy.name = "E3 missing reading anchor transcript hierarchy"; scopedHierarchy.lifetime = .keepAlways
            add(scopedHierarchy)
            let globalAfter = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 ")).allElementsBoundByIndex.count
            let scopedReport = XCTAttachment(string: "originalAnchor=nil; scopedCount=\(scopedAnchors.count); scopedFirst=\(scopedFirst); globalAfterCount=\(globalAfter)")
            scopedReport.name = "E3 missing reading anchor scoped query diagnostic"; scopedReport.lifetime = .keepAlways
            add(scopedReport)
        }
        XCTAssertNotNil(anchor)
        let before = anchor?.frame.minY
        let beforePublication = chatRegionCounts(publication)["transcript"] ?? 0
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "刷新 Git 工作分支")).firstMatch.tap()
        // Wait for the new source row to reach the transcript, then inspect the reminder
        // at the original offset. The fixture's rows are lazy, so use the publication probe.
        let updated = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            (self.chatRegionCounts(publication)["transcript"] ?? 0) > beforePublication
        }, object: publication)
        XCTAssertEqual(XCTWaiter.wait(for: [updated], timeout: 5), .completed)
        waitForStableChatRegions(publication)
        XCTAssertTrue(reminder.label.contains("检查长回复滚动"))
        recordAnchorDiagnostics(app)
        if let anchor, let before { XCTAssertEqual(anchor.frame.minY, before, accuracy: 1) }
        capture("question-reminder-new-source-reduced", app: app)
        app.buttons["跳到最新消息"].tap()
        XCTAssertTrue(reminder.waitForNonExistence(timeout: 5))
    }

    // Select the actual backend container without traversing row accessibility first.
    // Original Text, hittability, viewport and position assertions remain unchanged.
    private func chatTranscript(_ app: XCUIApplication) -> XCUIElement {
        ProcessInfo.processInfo.environment["ORBIS_CHAT_TRANSCRIPT_BACKEND"] != "swiftui"
            ? app.collectionViews["chat-transcript-native"].firstMatch : app.scrollViews.firstMatch
    }

    private func recordAnchorDiagnostics(_ app: XCUIApplication) {
        guard ProcessInfo.processInfo.environment["ORBIS_CHAT_ANCHOR_DIAGNOSTICS"] == "1" else { return }
        let report = app.staticTexts["preview-anchor-diagnostics"]
        let attachment = XCTAttachment(string: (report.value as? String) ?? report.label)
        attachment.name = "Chat anchor native samples"; attachment.lifetime = .keepAlways
        add(attachment)
        // Keep the native AX tree and the exact anchor-query results beside geometry:
        // rendered reading text can otherwise disappear from the accessibility query.
        let hierarchy = XCTAttachment(string: app.debugDescription)
        hierarchy.name = "Chat anchor accessibility hierarchy"; hierarchy.lifetime = .keepAlways
        add(hierarchy)
        let anchors = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 ")).allElementsBoundByIndex
        let details = anchors.enumerated().map { index, anchor in
            "\(index): label=\(anchor.label); frame=\(anchor.frame); isHittable=\(anchor.isHittable)"
        }
        let query = XCTAttachment(string: "count=\(anchors.count)\n" + details.joined(separator: "\n"))
        query.name = "Chat anchor accessibility query"; query.lifetime = .keepAlways
        add(query)
    }

    private func chatRegionCounts(_ report: XCUIElement) -> [String: Int] {
        Dictionary(uniqueKeysWithValues: report.label.split(separator: ";").compactMap { field -> (String, Int)? in
            let pair = field.split(separator: "=", maxSplits: 1)
            guard pair.count == 2, let value = Int(pair[1]) else { return nil }
            return (String(pair[0]), value)
        })
    }

    private func waitForStableChatRegions(_ report: XCUIElement) {
        var previous = "", since = Date()
        let stable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            if report.label != previous { previous = report.label; since = Date() }
            return Date().timeIntervalSince(since) >= 1
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [stable], timeout: 12), .completed)
    }

    // IOS-CHAT-10: visibility alone must not rebuild completed rows/Markdown.
    func testStaticChatRowsDoNotRebuildAcrossCoverAndReturn() {
        let app = launch("viewport", arguments: ["--probe-chat-updates"])
        let report = app.staticTexts["chat-update-report"]
        XCTAssertTrue(report.waitForExistence(timeout: 8))
        waitForStableChatRegions(report)
        let before = chatRegionCounts(report)
        app.buttons["chat-downloads"].tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 3))
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(report.waitForExistence(timeout: 3))
        waitForStableChatRegions(report)
        let after = chatRegionCounts(report)
        for region in ["transcript", "row", "markdown", "nativeRow", "nativeAuxiliary", "nativeReconfigure", "nativeSnapshot"] {
            XCTAssertEqual(after[region], before[region], "Visibility rebuilt " + region)
        }
    }

    // IOS-CHAT-11: a short drag stays within the same long reply. Viewport facts
    // must not rebuild its ForEach owner, mounted row, or prepared Markdown.
    func testDraggingDoesNotRebuildTranscriptRegion() {
        let app = launch("viewport", arguments: ["--probe-chat-updates", "--preview-question-reminder"])
        let report = app.staticTexts["chat-update-report"]
        XCTAssertTrue(report.waitForExistence(timeout: 8))
        waitForStableChatRegions(report)
        let reminder = app.buttons["chat-question-reminder"]
        XCTAssertFalse(reminder.exists)
        let before = chatRegionCounts(report)
        for region in ["transcript", "row", "markdown"] {
            XCTAssertGreaterThan(before[region] ?? 0, 0, "Missing render count for " + region)
        }
        let transcript = chatTranscript(app)
        transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.45)).press(forDuration: 0.05,
            thenDragTo: transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.7)), withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(reminder.waitForExistence(timeout: 3))
        waitForStableChatRegions(report)
        let after = chatRegionCounts(report)
        for region in ["transcript", "row", "markdown", "nativeRow", "nativeAuxiliary", "nativeReconfigure", "nativeSnapshot"] {
            XCTAssertEqual(after[region], before[region], "Dragging rebuilt " + region)
        }
    }

    // Exercise the native keyboard resize while source patches keep replacing a long reply.
    // Input and navigation must remain responsive, with the header fixed and the draft retained.
    func testKeyboardRemainsResponsiveWhileLongReplyIsPublished() throws {
        try verifyInputDuringReplyPublication(resizeFixture: false)
    }

    // The same responsive-input and fixed-header assertions also run with a deterministic
    // viewport reduction on headless runners that do not display a software keyboard.
    func testViewportSqueezeRemainsResponsiveWhileLongReplyIsPublished() throws {
        try verifyInputDuringReplyPublication(resizeFixture: true)
    }

    private func verifyInputDuringReplyPublication(resizeFixture: Bool) throws {
        let app = launch("viewport", arguments: ["--preview-keyboard-stream"] + (resizeFixture ? ["--preview-keyboard-resize"] : []))
        defer { app.terminate() }
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        let height = transcript.frame.height
        let title = app.buttons["chat-title"]
        let header = title.frame
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "刷新 Git 工作分支")).firstMatch.tap()
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
        capture("keyboard-source-publication-open", app: app)
        let keyboard = app.keyboards.firstMatch.frame
        if !resizeFixture {
            try XCTSkipIf(!keyboard.intersects(app.frame) || keyboard.minY >= app.frame.maxY - 1,
                          "Headless Device Hub exposes an offscreen hardware-keyboard frame; native software-keyboard validation requires a visible keyboard")
            XCTAssertGreaterThan(keyboard.height, 100, "This regression requires the software keyboard to be visible")
        }
        composer.typeText("typing while generating")
        XCTAssertEqual(composer.value as? String, "typing while generating")
        XCTAssertLessThan(transcript.frame.height, height - 100)
        XCTAssertEqual(title.frame, header)
        if !resizeFixture { XCTAssertLessThanOrEqual(composer.frame.maxY, app.keyboards.firstMatch.frame.minY + 1) }
        transcript.swipeDown()
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(app.buttons["home-runtime-preview-codex"].waitForExistence(timeout: 5))
        capture("keyboard-during-source-publication", app: app)
    }

    func testNewMessagesAndToolsPreserveTheMovingReadingAnchor() {
        let app = launch("viewport", arguments: ["--preview-viewport-rows", "--preview-viewport-drag"])
        XCTAssertTrue(app.descendants(matching: .any)["chat-composer"].firstMatch.waitForExistence(timeout: 8))
        let transcript = chatTranscript(app)
        transcript.swipeDown()
        transcript.swipeDown()
        var readingAnchor: XCUIElement?
        let viewport = transcript.frame
        for _ in 0..<5 {
            readingAnchor = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "阅读锚点 "))
                .allElementsBoundByIndex.first { $0.exists && $0.isHittable && $0.frame.minY > viewport.minY + 120 && $0.frame.maxY < viewport.maxY - 120 }
            if readingAnchor != nil { break }
            transcript.swipeDown()
        }
        guard let anchor = readingAnchor else { return XCTFail("No reading anchor inside the viewport") }
        let refresh = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "刷新 Git 工作分支")).firstMatch
        func drag(_ direction: Double) {
            let start = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
            let end = start.withOffset(CGVector(dx: 0, dy: direction * 70))
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 3)
        }
        let calibrationStart = anchor.frame.minY
        drag(1)
        let manualDistance = anchor.frame.minY - calibrationStart
        XCTAssertGreaterThan(manualDistance, 30, "The injected gesture must actually scroll before testing concurrent updates")
        for direction in [-1.0, 1.0] {
            let before = anchor.frame.minY
            refresh.tap() // Six source patches arrive two seconds later, while the finger is held.
            drag(direction)
            XCTAssertEqual(anchor.frame.minY - before, direction * manualDistance, accuracy: 2,
                           "Only finger movement may displace the reading anchor; appended rows must not")
            let resting = anchor.frame.minY
            refresh.tap()
            // Wait for the delayed batch without sending another scroll gesture.
            RunLoop.current.run(until: Date().addingTimeInterval(3))
            XCTAssertEqual(anchor.frame.minY, resting, accuracy: 1)
        }
        XCTAssertTrue(app.buttons["跳到最新消息"].exists)
        app.buttons["跳到最新消息"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ViewportTool")).firstMatch.waitForExistence(timeout: 3))
        capture("viewport-live-tools-and-manual-drag", app: app)
    }

    func testApprovalOverlayKeepsComposerStableWhileSubmitting() {
        let app = launch("approval")
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        let allow = app.buttons["允许"]
        XCTAssertTrue(allow.waitForExistence(timeout: 3))
        XCTAssertTrue(allow.isHittable)
        let before = composer.frame
        allow.tap()
        XCTAssertEqual(before.minY, composer.frame.minY, accuracy: 1)
        XCTAssertEqual(before.height, composer.frame.height, accuracy: 1)
        // V07 r27 / V22：写入后面板立即收起，原位显示发送状态，不抢先宣布回答生效。
        let status = app.descendants(matching: .any)["interaction-status"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 2))
        XCTAssertTrue(status.label.contains("正在发送…"), status.label)
        XCTAssertFalse(status.label.contains("已允许"))
        XCTAssertFalse(app.staticTexts["允许执行验证命令？"].exists)
        XCTAssertEqual(before.minY, composer.frame.minY, accuracy: 1)
        capture("approval-submitting", app: app)
    }

    /// V22：Host 明确拒绝回答时，面板在原位置恢复并就近说明，不留下“已允许”摘要。
    func testApprovalRejectionBringsThePanelBackInPlace() {
        let app = launch("approval", arguments: ["--preview-respond-reject"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        let allow = app.buttons["允许"]
        XCTAssertTrue(allow.waitForExistence(timeout: 3))
        let panelTop = allow.frame.minY
        let before = composer.frame
        allow.tap()
        let status = app.descendants(matching: .any)["interaction-status"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 2))
        XCTAssertTrue(app.buttons["允许"].waitForExistence(timeout: 5), "A rejected answer must bring the request back")
        XCTAssertEqual(app.buttons["允许"].frame.minY, panelTop, accuracy: 1)
        XCTAssertFalse(status.exists)
        let rejection = app.staticTexts["interaction-response-error"]
        XCTAssertTrue(rejection.waitForExistence(timeout: 2))
        XCTAssertTrue(rejection.label.contains("回答未提交"), rejection.label)
        XCTAssertEqual(before.minY, composer.frame.minY, accuracy: 1)
        capture("approval-rejected-restored", app: app)
    }
    // S36 / SC57: both subscription windows stay visible together, refreshing
    // quota does not change the browsed profile or apply a configuration.
    func testProviderQuotaShowsBothWindowsAndRefreshIsIndependent() {
        let app = launch("providers", dark: true, arguments: ["--preview-reduce-motion"])
        let refresh = app.buttons["provider-quota-refresh"]
        XCTAssertTrue(refresh.waitForExistence(timeout: 8))
        let action = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "provider-action-")).firstMatch
        let before = action.label
        XCTAssertTrue(waitUntilEnabled(refresh, timeout: 8))
        refresh.tap()
        XCTAssertTrue(app.staticTexts["82"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["35"].exists)
        XCTAssertEqual(action.label, before)
        XCTAssertTrue(app.descendants(matching: .any)["provider-quota-five_hour"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["provider-quota-seven_day"].exists)
        capture("provider-two-quota-windows-dark", app: app)
        // A reading never retires the refresh: the next tap reaches a new read (the preview reports one point less).
        XCTAssertTrue(waitUntilEnabled(refresh, timeout: 8))
        refresh.tap()
        XCTAssertTrue(app.staticTexts["81"].waitForExistence(timeout: 8))
        XCTAssertTrue(waitUntilEnabled(refresh, timeout: 8))
    }

    // FOLD-03: the closed landscape screen keeps quota beside the dial and makes
    // the lower action/count reachable by scrolling without moving either dial.
    func testProviderClosedLandscapePlacesQuotaOnRightAndScrollsToBottom() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = launch("providers", arguments: ["--preview-reduce-motion", "--preview-reset-design"])
        let window = app.windows.firstMatch
        let controls = app.scrollViews["provider-controls-scroll"]
        XCTAssertTrue(controls.waitForExistence(timeout: 8))
        XCTAssertLessThan(window.frame.height, 600, "Run this case on the closed Duo or a phone in landscape")
        let quota = app.descendants(matching: .any)["provider-quota-five_hour"].firstMatch
        let refresh = app.buttons["provider-quota-refresh"]
        XCTAssertTrue(quota.waitForExistence(timeout: 4))
        XCTAssertGreaterThan(quota.frame.minX, window.frame.midX)
        XCTAssertFalse(app.descendants(matching: .any)["persistent-session-directory"].firstMatch.exists)
        XCTAssertTrue(waitUntilEnabled(refresh, timeout: 8))
        refresh.tap()
        XCTAssertTrue(app.staticTexts["82"].waitForExistence(timeout: 8))

        let action = app.buttons["provider-action-official"]
        let position = app.staticTexts["provider-position"]
        let profile = app.descendants(matching: .any)["provider-profile-keyboard"].firstMatch
        let selected = profile.value as? String
        for _ in 0..<4 where !position.isHittable { controls.swipeUp() }
        XCTAssertTrue(position.isHittable, "The bottom count must be reachable inside the right column")
        XCTAssertGreaterThanOrEqual(position.frame.minY, controls.frame.minY)
        XCTAssertLessThanOrEqual(position.frame.maxY, controls.frame.maxY)
        XCTAssertTrue(action.exists)
        XCTAssertFalse(action.isEnabled)
        XCTAssertEqual(profile.value as? String, selected, "Scrolling controls must not browse the dial")
        capture("provider-closed-landscape-right-controls", app: app)

        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(controls.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["provider-quota-refresh"].isHittable)
        XCTAssertEqual(app.descendants(matching: .any)["provider-profile-keyboard"].firstMatch.value as? String, selected)
    }

    // S28 / SC48 and S29 / SC49: verify active protocol reporting and all three saved modes.
    func testCurrentConnectionProtocol() {
        for (dark, value, arguments) in [(false, "WS", [String]()), (true, "QUIC", ["--preview-relay-quic"])] {
            let app = launch("status", dark: dark, arguments: arguments)
            let row = app.buttons["settings-protocol"]
            XCTAssertTrue(row.waitForExistence(timeout: 8))
            XCTAssertTrue(row.label.contains(value))
            row.tap()
            let automatic = app.buttons["relay-mode-auto"], ws = app.buttons["relay-mode-ws"], quic = app.buttons["relay-mode-quic"]
            XCTAssertTrue(automatic.waitForExistence(timeout: 3)); XCTAssertTrue(ws.exists); XCTAssertTrue(quic.exists)
            automatic.tap(); XCTAssertTrue(automatic.isSelected)
            quic.tap(); XCTAssertTrue(quic.isSelected)
            XCTAssertTrue(app.buttons["relay-mode-apply"].isEnabled)
            capture("status-protocol-staged-" + value, app: app)
            app.terminate()
        }
    }

    func testBasicConnectionStatusAndDirectoryProviderMismatch() {
        for dark in [false, true] {
            let app = launch("status", dark: dark)
            XCTAssertTrue(app.staticTexts["当前连接"].waitForExistence(timeout: 8))
            // Providers now come first (ADR-0046 §5); the connection and pairing facts follow below them.
            let page = app.descendants(matching: .any)["settings-page"].firstMatch
            for label in ["已连接", "连接方式", "连接协议", "WS", "连接延迟", "42 ms", "端到端加密", "电脑", "配对状态"] {
                let fact = app.staticTexts[label].firstMatch
                // The language section extends the page; a full swipe can pass the connection facts.
                for _ in 0..<8 where !fact.isHittable {
                    let upwards = fact.frame.midY > page.frame.midY
                    page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: upwards ? 0.65 : 0.35))
                        .press(forDuration: 0.05, thenDragTo: page.coordinate(withNormalizedOffset:
                            CGVector(dx: 0.5, dy: upwards ? 0.35 : 0.65)))
                }
                XCTAssertTrue(fact.isHittable, label)
            }
            for label in ["电脑端诊断记录", "电脑端会话目录", "电脑端供应商", "统一状态模型", "电脑 Agent 服务", "本机 deviceId", "Host hostId", "Host 公钥指纹", "配对根密钥"] {
                XCTAssertFalse(app.staticTexts[label].exists)
            }
            XCTAssertFalse(app.buttons["原始事件"].exists)
            capture(dark ? "status-basic-dark" : "status-basic-light", app: app)
            XCTAssertTrue(app.buttons["provider-switch-codex"].waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["provider-switch-claude"].exists)
            app.terminate()

            let noSample = launch("status", dark: dark, arguments: ["--preview-no-rtt"])
            let noSamplePage = noSample.descendants(matching: .any)["settings-page"].firstMatch
            XCTAssertTrue(noSamplePage.waitForExistence(timeout: 8))
            let latency = noSample.staticTexts["连接延迟"].firstMatch
            for _ in 0..<8 where !latency.isHittable {
                let upwards = latency.frame.midY > noSamplePage.frame.midY
                noSamplePage.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: upwards ? 0.65 : 0.35))
                    .press(forDuration: 0.05, thenDragTo: noSamplePage.coordinate(withNormalizedOffset:
                        CGVector(dx: 0.5, dy: upwards ? 0.35 : 0.65)))
            }
            XCTAssertTrue(noSample.staticTexts["连接延迟"].firstMatch.isHittable)
            XCTAssertTrue(noSample.staticTexts["暂不可用"].firstMatch.isHittable)
            capture(dark ? "status-no-rtt-dark" : "status-no-rtt-light", app: noSample)
            noSample.terminate()
        }
        let drawer = launch("drawer")
        let filter = drawer.buttons["筛选会话：全部"]
        XCTAssertTrue(filter.waitForExistence(timeout: 8)); filter.tap()
        drawer.buttons["Codex CLI"].tap()
        let codexFilter = drawer.buttons["筛选会话：Codex 终端"]
        XCTAssertTrue(codexFilter.waitForExistence(timeout: 3)); codexFilter.tap()
        drawer.buttons["team"].tap()
        let session = drawer.buttons.matching(NSPredicate(format: "label CONTAINS %@", "优化聊天滚动与输入体验")).firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 3))
        // History rows browse the local cache; provider compatibility is checked
        // only when explicitly continuing the session on the computer.
        session.press(forDuration: 0.8)
        drawer.buttons["在电脑继续会话"].tap()
        let dialog = drawer.descendants(matching: .any)["orbis-dialog"].firstMatch
        XCTAssertTrue(dialog.waitForExistence(timeout: 3))
        XCTAssertTrue(dialog.staticTexts["需要切换 provider"].exists)
        capture("provider-mismatch", app: drawer)
        dialog.buttons["设置"].tap()
        XCTAssertTrue(drawer.descendants(matching: .any)["settings-page"].waitForExistence(timeout: 3))
        XCTAssertTrue(drawer.buttons["provider-switch-codex"].exists)
    }
    // S50 / SC71: match Android's preview, nested filters and fixed selection toolbar.
    // Searching must reach a directory outside the three-row preview without expanding it first.
    func testDrawerControlsOpenTheirMenusFromHome() {
        let app = launch("home")
        let open = app.buttons["打开会话目录"]
        XCTAssertTrue(open.waitForExistence(timeout: 8))
        print("DRAWER_HIT_TARGET home=\(open.isHittable) frame=\(open.frame)")
        open.tap()
        let host = app.buttons["drawer-host-switcher"]
        XCTAssertTrue(host.waitForExistence(timeout: 3))
        print("DRAWER_HIT_TARGET host=\(host.isHittable) enabled=\(host.isEnabled) frame=\(host.frame)")
        XCTAssertTrue(host.isHittable)
        let close = app.buttons["关闭会话目录"]
        XCTAssertTrue(close.isHittable)
        XCTAssertGreaterThanOrEqual(close.frame.minX, host.frame.maxX)
        close.tap()
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        open.tap()
        XCTAssertTrue(host.waitForExistence(timeout: 3))
        XCTAssertTrue(host.isHittable)
        let hierarchy = XCTAttachment(string: app.debugDescription)
        hierarchy.name = "drawer-hit-hierarchy"; hierarchy.lifetime = .keepAlways; add(hierarchy)
        host.tap()
        XCTAssertTrue(app.buttons["添加电脑"].waitForExistence(timeout: 3))
        capture("drawer-computer-menu-hit", app: app)
    }

    func testDrawerDirectoryPreviewAndSearchReachAllDirectories() {
        let app = launch("drawer", arguments: ["--preview-many-directories", "--preview-hosts=2"])
        let directories = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "drawer-directory-/"))
        XCTAssertTrue(app.buttons["drawer-directory-/Projects/test-1"].waitForExistence(timeout: 8))
        XCTAssertEqual(directories.count, 3)
        XCTAssertTrue(app.staticTexts["7 个目录"].exists)
        let more = app.buttons["drawer-directory-preview-more"]
        more.tap()
        XCTAssertEqual(directories.count, 7)
        let list = app.scrollViews["drawer-session-list"]
        for _ in 0..<4 where !more.isHittable { list.swipeUp() }
        more.tap()
        XCTAssertEqual(directories.count, 3)
        let search = app.textFields["搜索目录或会话"]
        search.tap(); search.typeText("test-7\n")
        XCTAssertTrue(app.buttons["drawer-directory-/Projects/test-7"].waitForExistence(timeout: 3))
        XCTAssertEqual(directories.count, 1)
        XCTAssertFalse(more.exists)
        capture("drawer-search-outside-preview", app: app)
        app.buttons["清除搜索"].tap()
        XCTAssertTrue(app.buttons["drawer-directory-/Projects/test-1"].waitForExistence(timeout: 3))
        XCTAssertEqual(directories.count, 3)
        XCTAssertTrue(app.buttons["drawer-host-switcher"].isHittable)
        XCTAssertTrue(app.staticTexts["drawer-host-status"].label == "已连接")
        XCTAssertTrue(app.staticTexts["2 台"].exists)
        capture("drawer-three-directories-and-host", app: app)
    }

    func testDrawerSessionPreviewExpandsAndCollapsesAtThreeRows() {
        let app = launch("drawer", arguments: ["--preview-long-directory"])
        XCTAssertTrue(app.buttons["drawer-session-session-4"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["drawer-session-session-5"].exists)
        let more = app.buttons["drawer-session-preview-more"]
        XCTAssertTrue(more.label.contains("查看全部 24 条"))
        XCTAssertLessThanOrEqual(more.frame.maxY, app.buttons["在此目录新建会话"].frame.minY)
        more.tap()
        XCTAssertTrue(app.buttons["drawer-session-session-25"].exists)
        let list = app.scrollViews["drawer-session-list"]
        for _ in 0..<12 where !more.isHittable { list.swipeUp() }
        XCTAssertTrue(more.isHittable)
        more.tap()
        XCTAssertTrue(more.waitForExistence(timeout: 3))
        XCTAssertTrue(more.isHittable, "收起后原生滚动范围应立即回到预览范围")
        XCTAssertFalse(app.buttons["drawer-session-session-5"].exists)
        capture("drawer-three-session-preview", app: app)
    }

    func testDrawerWindowsDriveCaseVariantsMergeIntoSingleCanonicalDirectory() {
        let app = launch("drawer", arguments: ["--preview-windows-drive-case"])
        let canonical = app.buttons["drawer-directory-D:\\Projects\\OrbisApp"]
        XCTAssertTrue(canonical.waitForExistence(timeout: 8))
        let allDirectories = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "drawer-directory-"))
            .allElementsBoundByIndex
            .filter { $0.identifier != "drawer-directory-preview-more" }
        XCTAssertEqual(allDirectories.count, 1)
        XCTAssertTrue(app.staticTexts["1 个目录"].exists)
        let more = app.buttons["drawer-session-preview-more"]
        XCTAssertTrue(more.waitForExistence(timeout: 3))
        XCTAssertTrue(more.label.contains("查看全部 7 条"))
        more.tap()
        XCTAssertTrue(app.buttons["drawer-session-session-7"].waitForExistence(timeout: 3))
        capture("drawer-windows-drive-case-merged", app: app)
    }

    func testDrawerSelectionToolbarKeepsGeometryThroughArchiveAndRestore() {
        for (dark, appearance, reduced) in [(false, "mist", false), (true, "sage", true)] {
            let app = launch("drawer", dark: dark, arguments: ["--preview-drawer-layout", "-orbis.appearance", appearance]
                + (reduced ? ["--preview-reduce-motion"] : []))
            let first = app.buttons["drawer-session-session-4"]
            let second = app.buttons["drawer-session-session-5"]
            XCTAssertTrue(first.waitForExistence(timeout: 8))
            let firstFrame = first.frame, secondFrame = second.frame
            first.press(forDuration: 0.8)
            XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
            XCTAssertEqual(first.frame, firstFrame)
            XCTAssertEqual(second.frame, secondFrame)
            second.tap()
            XCTAssertTrue(app.staticTexts["已选择 2 项"].exists)
            XCTAssertTrue(first.isSelected)
            XCTAssertTrue(second.isSelected)
            XCTAssertEqual(first.frame, firstFrame)
            XCTAssertEqual(second.frame, secondFrame)
            capture("drawer-fixed-selection-\(appearance)", app: app)
            app.buttons["归档选中会话"].tap()
            XCTAssertFalse(first.exists)
            XCTAssertFalse(second.exists)
            let archive = app.buttons["drawer-archive-toggle"]
            archive.tap()
            XCTAssertTrue(first.waitForExistence(timeout: 3))
            XCTAssertTrue(archive.isSelected)
            first.press(forDuration: 0.8); second.tap()
            app.buttons["恢复选中会话"].tap()
            XCTAssertTrue(app.staticTexts["没有已归档的会话"].waitForExistence(timeout: 3))
            archive.tap()
            XCTAssertTrue(first.waitForExistence(timeout: 3))
            XCTAssertTrue(second.exists)
            XCTAssertFalse(archive.isSelected)
            capture("drawer-restored-\(appearance)", app: app)
            app.terminate()
        }
    }

    func testDrawerProviderSubmenuPreservesSearchAndArchiveFilters() {
        let app = launch("drawer")
        let search = app.textFields["搜索目录或会话"]
        XCTAssertTrue(search.waitForExistence(timeout: 8))
        search.tap(); search.typeText("优化\n")
        let filter = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "筛选会话：")).firstMatch
        filter.tap()
        let menu = app.descendants(matching: .any)["orbis-menu-panel"].firstMatch
        capture("drawer-agent-filter-open", app: app)
        let hierarchy = XCTAttachment(string: app.debugDescription)
        hierarchy.name = "drawer-filter-hierarchy"; hierarchy.lifetime = .keepAlways; add(hierarchy)
        XCTAssertTrue(menu.waitForExistence(timeout: 3))
        XCTAssertFalse(menu.buttons["设置"].exists)
        app.buttons["Codex CLI"].tap()
        XCTAssertTrue(app.buttons["team"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["Pi"].exists)
        capture("drawer-provider-submenu", app: app)
        app.buttons["team"].tap()
        XCTAssertTrue(app.buttons["drawer-session-session-4"].waitForExistence(timeout: 3))
        XCTAssertTrue(filter.label.contains("Codex 终端，team"))
        app.buttons["drawer-archive-toggle"].tap()
        XCTAssertEqual(search.value as? String, "优化")
        XCTAssertTrue(filter.label.contains("Codex 终端，team"))
        app.buttons["drawer-archive-toggle"].tap()
        XCTAssertTrue(app.buttons["drawer-session-session-4"].waitForExistence(timeout: 3))
        filter.tap(); app.buttons["全部"].tap()
        XCTAssertEqual(search.value as? String, "优化")
        XCTAssertEqual(filter.label, "筛选会话：全部")
        capture("drawer-provider-search-preserved", app: app)
    }

    func testDrawerCardsKeepUniformGeometryForShortAndLongTitles() {
        for (name, dark, category, style, reduced) in [("light", false, "UICTContentSizeCategoryL", "classic", false),
                                       ("dark", true, "UICTContentSizeCategoryL", "classic", false),
                                       ("fog-light", false, "UICTContentSizeCategoryL", "insetFocus", false),
                                       ("fog-dark", true, "UICTContentSizeCategoryL", "insetFocus", false),
                                       ("large", false, "UICTContentSizeCategoryXXXL", "classic", false),
                                       ("reduced", false, "UICTContentSizeCategoryL", "classic", true)] {
            let app = launch("drawer", dark: dark, arguments: ["--preview-drawer-layout",
                "-orbis.visualStyle", style, "-UIPreferredContentSizeCategoryName", category]
                + (reduced ? ["--preview-reduce-motion"] : []))
            let long = app.buttons["drawer-session-session-4"]
            let short = app.buttons["drawer-session-session-5"]
            XCTAssertTrue(long.waitForExistence(timeout: 8))
            XCTAssertTrue(short.waitForExistence(timeout: 3))
            let longFrame = long.frame
            let shortFrame = short.frame
            XCTAssertEqual(longFrame.width, shortFrame.width, accuracy: 0.5)
            XCTAssertEqual(longFrame.height, shortFrame.height, accuracy: 0.5)
            short.press(forDuration: 0.8)
            XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
            XCTAssertEqual(longFrame, long.frame)
            XCTAssertEqual(shortFrame, short.frame)
            app.buttons["退出多选"].tap()
            capture("drawer-uniform-\(name)", app: app)
            app.terminate()
        }
    }
    func testDrawerLongPressArchivesAndRestoresOnlyCheckedSessions() {
        // S47 / SC68: archive visibility has its own selected button left of the Agent filter.
        // Keep both target rows visible so XCTest does not scroll while synthesizing long press.
        let app = launch("drawer", arguments: ["--preview-drawer-layout"])
        let first = app.buttons["drawer-session-session-4"]
        let second = app.buttons["drawer-session-session-5"]
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["会话操作"].exists)
        let archiveToggle = app.buttons["drawer-archive-toggle"]
        XCTAssertTrue(archiveToggle.isHittable)
        XCTAssertFalse(archiveToggle.isSelected)
        XCTAssertLessThanOrEqual(archiveToggle.frame.maxX, app.buttons["筛选会话：全部"].frame.minX)
        let selectionFrame = first.frame
        first.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
        XCTAssertEqual(first.frame, selectionFrame, "长按选择不能移动或改变卡片大小")
        second.tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].exists)
        first.tap()
        XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
        first.tap()
        capture("drawer-multiselect", app: app)
        app.buttons["归档选中会话"].tap()
        XCTAssertTrue(app.staticTexts["会话目录"].waitForExistence(timeout: 3))
        XCTAssertFalse(first.exists)
        XCTAssertFalse(second.exists)
        XCTAssertTrue(app.buttons["drawer-session-session-1"].exists)

        app.buttons["查看已归档会话"].tap()
        XCTAssertTrue(archiveToggle.isSelected)
        XCTAssertTrue(first.waitForExistence(timeout: 3))
        first.press(forDuration: 0.8)
        second.tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].exists)
        app.buttons["恢复选中会话"].tap()
        XCTAssertTrue(app.staticTexts["没有已归档的会话"].waitForExistence(timeout: 3))
        app.buttons["查看未归档会话"].tap()
        XCTAssertFalse(archiveToggle.isSelected)
        XCTAssertTrue(first.waitForExistence(timeout: 3))
        XCTAssertTrue(second.exists)
    }

    func testDrawerAgyDesktopArchiveGatedByFeatureNegotiationAndSupportsRestore() {
        // 1. Legacy v0.1.36 Host without `agent.agyDesktop.archive`: agyDesktop row (session-5) blocks archive.
        let legacyApp = launch("drawer", arguments: [
            "--preview-reduce-motion",
            "--preview-drawer-layout",
            "--preview-windows-drive-case",
            "--preview-agy-desktop-legacy-no-archive",
        ])
        let legacyDeskRow = legacyApp.buttons["drawer-session-session-5"]
        XCTAssertTrue(legacyDeskRow.waitForExistence(timeout: 8))
        legacyDeskRow.press(forDuration: 0.8)
        XCTAssertTrue(legacyApp.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertTrue(legacyApp.staticTexts["不支持归档"].exists)
        XCTAssertFalse(legacyApp.buttons["归档选中会话"].isEnabled)
        legacyApp.terminate()

        // 2. Upgraded Host with `agent.agyDesktop.archive`: agy CLI (session-4) blocks archive, while agyDesktop (session-5) archives & restores.
        let app = launch("drawer", arguments: [
            "--preview-reduce-motion",
            "--preview-drawer-layout",
            "--preview-windows-drive-case",
            "--preview-agy-desktop-archive",
        ])
        let agyCliRow = app.buttons["drawer-session-session-4"]
        let agyDeskRow = app.buttons["drawer-session-session-5"]
        XCTAssertTrue(agyDeskRow.waitForExistence(timeout: 8))
        agyCliRow.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["不支持归档"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["归档选中会话"].isEnabled)
        agyDeskRow.tap()
        XCTAssertTrue(app.staticTexts["已选择 2 项"].exists)
        XCTAssertFalse(app.buttons["归档选中会话"].isEnabled)
        agyCliRow.tap()
        XCTAssertTrue(app.staticTexts["已选择 1 项"].exists)
        XCTAssertTrue(app.buttons["归档选中会话"].isEnabled)
        app.buttons["归档选中会话"].tap()
        XCTAssertFalse(agyDeskRow.exists)

        let archiveToggle = app.buttons["drawer-archive-toggle"]
        archiveToggle.tap()
        XCTAssertTrue(agyDeskRow.waitForExistence(timeout: 3))
        agyDeskRow.press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["恢复选中会话"].isEnabled)
        app.buttons["恢复选中会话"].tap()
        XCTAssertTrue(app.staticTexts["没有已归档的会话"].waitForExistence(timeout: 3))
        archiveToggle.tap()
        XCTAssertTrue(agyDeskRow.waitForExistence(timeout: 3))
    }

    func testDrawerSelectionClearsOnCancelSearchAndClose() {
        let app = launch("drawer", dark: true)
        let session = app.buttons["drawer-session-session-4"]
        XCTAssertTrue(session.waitForExistence(timeout: 8))
        session.press(forDuration: 0.8)
        app.buttons["退出多选"].tap()
        XCTAssertTrue(app.staticTexts["会话目录"].exists)
        session.press(forDuration: 0.8)
        let search = app.textFields["搜索会话或目录"]
        search.tap(); search.typeText("优化")
        XCTAssertFalse(app.buttons["归档选中会话"].exists)
        app.buttons["清除搜索"].tap()
        session.press(forDuration: 0.8)
        capture("drawer-multiselect-dark", app: app)
        // Closing the drawer with a swipe also ends selection.
        let window = app.windows.firstMatch
        let start = window.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.45))
        start.press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.45)))
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
        app.buttons["打开会话目录"].tap()
        XCTAssertTrue(app.staticTexts["会话目录"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["退出多选"].exists)
    }

    func testDrawerFollowsEdgeDragAndShowsOneDirectory() {
        let app = launch("home")
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 8))
        let window = app.windows.firstMatch
        let edge = window.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        edge.press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
        let directory = app.scrollViews["drawer-session-list"]
        XCTAssertTrue(directory.waitForExistence(timeout: 3))
        // The most recent directory alone is expanded, with three preview rows and a full-list action.
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "收起目录")).count, 1)
        XCTAssertEqual(directory.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "drawer-session-session-")).count, 3)
        XCTAssertEqual(app.buttons["drawer-session-preview-more"].label, "查看全部 6 条")
        capture("drawer-edge-open", app: app)
        let inside = window.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.45))
        inside.press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.45)))
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
        XCTAssertTrue(directory.waitForNonExistence(timeout: 3))
    }

    func testDrawerCollapseShrinksContentWithoutAnotherDrag() {
        let app = launch("drawer", arguments: ["--preview-long-directory"])
        let expanded = app.buttons["收起目录 /Projects/orbis，24 个会话"]
        let collapsed = app.buttons["展开目录 /Projects/orbis，24 个会话"]
        let nextDirectory = app.buttons["展开目录 /Projects/website，1 个会话"]
        XCTAssertTrue(expanded.waitForExistence(timeout: 8))

        for _ in 0..<2 {
            expanded.tap()
            XCTAssertTrue(collapsed.waitForExistence(timeout: 3))
            XCTAssertTrue(nextDirectory.isHittable)
            XCTAssertEqual(nextDirectory.frame.minY - collapsed.frame.maxY, 14, accuracy: 2)
            capture("drawer-directory-collapsed", app: app)
            collapsed.tap()
            XCTAssertTrue(expanded.waitForExistence(timeout: 3))
        }

        let scroll = app.scrollViews.firstMatch
        let showMore = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "再显示 19 个会话")).firstMatch
        for _ in 0..<4 where !showMore.isHittable { scroll.swipeUp() }
        XCTAssertTrue(showMore.isHittable)
        showMore.tap()
        let showLess = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "收起较早会话")).firstMatch
        for _ in 0..<12 where !showLess.isHittable { scroll.swipeUp() }
        XCTAssertTrue(showLess.isHittable)
        showLess.tap()
        // Shrinking the list must clamp the old offset without requiring a corrective drag.
        XCTAssertTrue(showMore.waitForExistence(timeout: 3))
        XCTAssertTrue(showMore.isHittable)
        XCTAssertTrue(nextDirectory.isHittable)
        capture("drawer-older-sessions-collapsed", app: app)
    }

    // FILE-BROWSER-02: a fresh sheet restores the last listing, not its checkmarks or a failed jump.
    func testDownloadBrowserRestoresDirectoryAfterDismissalAndBatchDownload() {
        let app = launch("downloads", arguments: ["--preview-download-browser"])
        let open = app.buttons["浏览电脑文件"]
        let path = app.textFields["download-browser-path"]
        let close = app.buttons["关闭"]
        XCTAssertTrue(open.waitForExistence(timeout: 8))
        XCTAssertTrue(waitUntilEnabled(open, timeout: 5))
        open.tap()
        let projects = app.buttons["/Projects"]
        XCTAssertTrue(projects.waitForExistence(timeout: 5))
        projects.tap()
        let releases = app.buttons["releases"]
        XCTAssertTrue(releases.waitForExistence(timeout: 5))
        releases.tap()
        let report = app.buttons["report.zip"], notes = app.buttons["notes.txt"]
        XCTAssertTrue(report.waitForExistence(timeout: 5))
        report.tap()
        XCTAssertTrue(app.buttons["下载到手机"].isEnabled)
        close.tap()
        XCTAssertTrue(path.waitForNonExistence(timeout: 4))

        open.tap()
        XCTAssertTrue(report.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["下载到手机"].isEnabled)
        path.tap()
        path.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "/Projects/releases".count) + "/missing")
        app.buttons["download-browser-jump"].tap()
        XCTAssertTrue(app.staticTexts["目录不可读"].waitForExistence(timeout: 4))
        close.tap()
        XCTAssertTrue(path.waitForNonExistence(timeout: 4))

        open.tap()
        XCTAssertTrue(report.waitForExistence(timeout: 5))
        report.tap(); notes.tap()
        let download = app.buttons["下载所选 2 个文件"]
        XCTAssertTrue(download.isEnabled)
        capture("download-resumed-multiselect", app: app)
        download.tap()
        XCTAssertTrue(path.waitForNonExistence(timeout: 4))
        let cards = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "download-card-"))
        XCTAssertEqual(cards.count, 2)

        open.tap()
        XCTAssertTrue(report.waitForExistence(timeout: 5))
        XCTAssertEqual(path.value as? String, "/Projects/releases")
        XCTAssertFalse(app.buttons["下载到手机"].isEnabled)
    }

    func testDownloadCardsPauseResumeAndSelectWithoutSideButtons() {
        let app = launch("downloads")
        let path = app.textFields["download-path"]
        XCTAssertTrue(path.waitForExistence(timeout: 8))
        path.tap(); path.typeText("/preview/report.zip")
        app.buttons["按路径下载"].tap()
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "download-card-")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["取消下载"].exists)
        let active = NSPredicate(format: "label CONTAINS %@", "暂停")
        let paused = NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "已暂停", "继续")
        XCTAssertTrue(active.evaluate(with: card))
        let cardWidth = card.frame.width
        card.tap()
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: paused, object: card)], timeout: 3), .completed)
        XCTAssertEqual(card.frame.width, cardWidth)
        capture("download-card-paused", app: app)
        card.tap()
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: active, object: card)], timeout: 3), .completed)
        let selectionFrame = card.frame
        card.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertEqual(card.frame, selectionFrame, "长按选择不能移动或改变卡片大小")
        capture("download-card-selection", app: app)
        card.tap()
        XCTAssertTrue(app.staticTexts["下载"].waitForExistence(timeout: 3))
        XCTAssertTrue(active.evaluate(with: card), "选择和取消选择不能暂停下载")
        capture("download-card-active", app: app)
    }

    // M14 / PERF-10: a selection on a full page consumes the back swipe; the next swipe returns.
    func testDownloadSelectionConsumesBackSwipeBeforeReturning() {
        let app = launch("downloads")
        let path = app.textFields["download-path"]
        XCTAssertTrue(path.waitForExistence(timeout: 8))
        path.tap(); path.typeText("/preview/report.zip")
        app.buttons["按路径下载"].tap()
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "download-card-")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        card.press(forDuration: 0.8)
        let selection = app.staticTexts["已选择 1 项"]
        XCTAssertTrue(selection.waitForExistence(timeout: 3))
        let y = card.frame.midY - app.frame.minY
        let origin = app.coordinate(withNormalizedOffset: .zero)
        func swipeBack() {
            origin.withOffset(CGVector(dx: app.frame.width * 0.15, dy: y))
                .press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: app.frame.width * 0.88, dy: y)),
                       withVelocity: .slow, thenHoldForDuration: 0.1)
        }
        swipeBack()
        XCTAssertTrue(selection.waitForNonExistence(timeout: 3), "the swipe clears the selection")
        XCTAssertTrue(path.exists, "the page stays while a selection consumes the swipe")
        swipeBack()
        XCTAssertTrue(app.buttons["打开会话目录"].waitForExistence(timeout: 3))
        XCTAssertTrue(path.waitForNonExistence(timeout: 3))
    }

    /// Optional visual evidence; enable ORBIS_CAPTURE_UI=1 in the test runner environment.
    func testPageScreenshotsInBothAppearances() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["ORBIS_CAPTURE_UI"] == "1",
                          "Page screenshot collection is opt-in (ORBIS_CAPTURE_UI=1)")
        for dark in [false, true] {
            for screen in ["pairing", "home", "drawer", "chat", "status", "providers", "downloads", "approval"] {
                let app = launch(screen, dark: dark)
                XCTAssertTrue(app.wait(for: .runningForeground, timeout: 8))
                let expected = screen == "pairing" ? "连接你的电脑" : screen == "status" ? "设置" : screen == "providers" ? "供应商" : screen == "downloads" ? "下载" : screen == "drawer" ? "会话目录" : screen == "approval" ? "允许执行验证命令" : "Codex"
                XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", expected)).firstMatch.waitForExistence(timeout: 5))
                capture(screen + (dark ? "-dark" : "-light"), app: app)
                app.terminate()
            }
        }
    }
    func testQueueCancellationNotificationsAndRuntimeFacts() {
        let app = launch("queue")
        let cancel = app.buttons["queue-cancel-preview-queue"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 8)); cancel.tap()
        // ADR-0049 §6.3：撤回后队列项立即退场；cancelled 不再显示，也不会闪回。
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 1.5))
        XCTAssertFalse(app.staticTexts["完成后发送，已撤回"].waitForExistence(timeout: 2))
        XCTAssertFalse(cancel.exists)
        XCTAssertTrue(app.staticTexts["通知状态待核对"].waitForExistence(timeout: 5))
        capture("queue-notification", app: app)
        app.buttons["关闭通知"].firstMatch.tap()
        XCTAssertFalse(app.staticTexts["模型服务等待恢复，电脑端会继续核对。"].waitForExistence(timeout: 2))
        app.buttons["chat-title"].tap()
        XCTAssertTrue(app.staticTexts["模型与深度"].waitForExistence(timeout: 5))
        app.buttons["会话信息"].tap()
        XCTAssertTrue(app.staticTexts["模型与上下文"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["high"].exists)
        XCTAssertTrue(app.staticTexts["本轮耗时"].exists)
        capture("runtime-facts", app: app)
    }

    // This protects the Android-aligned one-question-at-a-time flow and ensures long answer lists scroll inside the sheet rather than dragging the sheet.
    func testQuestionnairePagesAndInnerScrollStayInsideSheet() {
        let app = launch("interactions", arguments: ["--preview-questionnaire", "--preview-reduce-motion"])
        let position = app.staticTexts["questionnaire-position"]
        XCTAssertTrue(position.waitForExistence(timeout: 8))
        XCTAssertTrue(position.label.contains("第 1 / 2 题"))

        let scroll = app.scrollViews["questionnaire-answer-scroll"]
        let firstOption = app.buttons["questionnaire-option-preference-choice-1"]
        let lastOption = app.buttons["questionnaire-option-preference-choice-12"]
        XCTAssertTrue(scroll.waitForExistence(timeout: 5))
        XCTAssertTrue(firstOption.isHittable)
        let scrollTop = scroll.frame.minY

        XCTAssertTrue(lastOption.waitForExistence(timeout: 3))
        for _ in 0..<6 where !lastOption.isHittable { scroll.swipeUp() }
        XCTAssertTrue(lastOption.isHittable)
        XCTAssertEqual(scroll.frame.minY, scrollTop, accuracy: 20)
        for _ in 0..<6 where !firstOption.isHittable { scroll.swipeDown() }
        XCTAssertTrue(firstOption.isHittable)
        XCTAssertEqual(scroll.frame.minY, scrollTop, accuracy: 20)

        firstOption.tap()
        XCTAssertTrue(firstOption.isSelected)
        XCTAssertTrue(app.staticTexts["questionnaire-progress"].label.contains("已回答 1 / 2"))
        app.buttons["questionnaire-next"].tap()
        XCTAssertTrue(position.label.contains("第 2 / 2 题"))
        XCTAssertEqual(app.staticTexts["questionnaire-current-question"].label, "是否还需要补充说明？")
        app.buttons["questionnaire-previous"].tap()
        XCTAssertTrue(position.label.contains("第 1 / 2 题"))
        XCTAssertTrue(firstOption.isSelected)
        capture("questionnaire-page-navigation-and-scroll", app: app)
    }

    // Phone landscape regression: questionnaire inner answers stay scrollable (never crushed to 0pt)
    // and Home new-session draft hides the bottom tab bar so keyboard + draft stay usable.
    func testLandscapeQuestionnaireAndNewSessionStayUsable() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }

        let sheetApp = launch("interactions", arguments: ["--preview-questionnaire", "--preview-reduce-motion"])
        let scroll = sheetApp.scrollViews["questionnaire-answer-scroll"]
        let firstOption = sheetApp.buttons["questionnaire-option-preference-choice-1"]
        let lastOption = sheetApp.buttons["questionnaire-option-preference-choice-12"]
        XCTAssertTrue(scroll.waitForExistence(timeout: 8))
        XCTAssertGreaterThanOrEqual(scroll.frame.height, 100, "Landscape questionnaire answers must stay visible")
        XCTAssertTrue(firstOption.waitForExistence(timeout: 4))
        XCTAssertTrue(firstOption.isHittable)
        firstOption.tap()
        XCTAssertTrue(firstOption.isSelected)
        XCTAssertTrue(sheetApp.staticTexts["questionnaire-progress"].label.contains("已回答 1 / 2"))
        capture("landscape-questionnaire-top", app: sheetApp)
        for _ in 0..<14 where !lastOption.isHittable {
            let start = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
            let end = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            start.press(forDuration: 0.03, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.05)
        }
        XCTAssertTrue(lastOption.isHittable)
        sheetApp.buttons["questionnaire-next"].tap()
        XCTAssertTrue(sheetApp.staticTexts["questionnaire-position"].waitForExistence(timeout: 3))
        XCTAssertTrue(sheetApp.staticTexts["questionnaire-position"].label.contains("第 2 / 2 题"))
        capture("landscape-questionnaire", app: sheetApp)
        sheetApp.terminate()

        let homeApp = launch("home", arguments: ["--preview-reduce-motion", "--preview-reset-design"])
        let newSession = homeApp.buttons["home-new-session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 8))
        newSession.tap()
        XCTAssertFalse(homeApp.descendants(matching: .any)["root-bottom-navigation"].firstMatch.exists,
                       "Bottom tab bar must yield while composing a new session")
        let draftList = homeApp.scrollViews["home-session-list"]
        XCTAssertTrue(draftList.waitForExistence(timeout: 4))
        XCTAssertGreaterThan(draftList.frame.height, 80, "Home draft list must keep usable height in landscape")
        let pi = homeApp.buttons["draft-agent-pi"]
        XCTAssertTrue(pi.waitForExistence(timeout: 4))
        pi.tap()
        let input = homeApp.descendants(matching: .any)["draft-message"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 4))
        input.tap()
        input.typeText("横屏新建会话")
        let send = homeApp.buttons["draft-send"]
        XCTAssertTrue(waitUntilEnabled(send, timeout: 3))
        XCTAssertTrue(send.isHittable)
        capture("landscape-new-session-draft", app: homeApp)
        homeApp.terminate()
    }

    // Managed Agent dial preview: verifies Kimi Code Web / Desktop coexist cleanly with distinct badges
    // and a legacy Host label still appears as "Kimi Code Desktop" in the Chinese UI.
    func testManagedAgentDialShowsKimiWebAndDesktopVariantsWithConsistentNames() {
        let app = launch("providers", arguments: ["--preview-agent-enablement", "--preview-reduce-motion", "--preview-reset-design"])
        let agent = app.descendants(matching: .any)["provider-agent-keyboard"].firstMatch
        XCTAssertTrue(agent.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["4 / 5 已启用"].waitForExistence(timeout: 5))
        let dialArea = app.descendants(matching: .any)["provider-dial-area"].firstMatch
        XCTAssertTrue(dialArea.waitForExistence(timeout: 4))
        // Step through inner ring to Kimi Code Web and Kimi Code Desktop.
        func dragInnerUp() {
            let frame = agent.frame
            let start = app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: frame.maxX - 30, dy: frame.midY))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -84)),
                withVelocity: .slow, thenHoldForDuration: 0.15)
        }
        dragInnerUp() // codexDesktop
        dragInnerUp() // kimiCode
        XCTAssertTrue(app.staticTexts["Kimi Code Web"].waitForExistence(timeout: 4))
        capture("managed-dial-kimi-web", app: app)
        dragInnerUp() // kimiCodeDesktop
        XCTAssertTrue(app.staticTexts["Kimi Code Desktop"].waitForExistence(timeout: 4))
        capture("managed-dial-kimi-desktop", app: app)
        app.terminate()
    }

    // Chat `@` computer file mention opens the session's working directory (not the Downloads folder)
    // and inserts the selected computer file path into the composer.
    func testChatMentionOpensSessionCwdAndInsertsComputerFilePath() {
        let app = launch("chat", arguments: ["--preview-chat-path-mention", "--preview-reduce-motion"])
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        composer.tap()
        composer.typeText("查看 @")
        let pathField = app.textFields["download-browser-path"]
        XCTAssertTrue(pathField.waitForExistence(timeout: 6))
        XCTAssertEqual(pathField.value as? String, "/Projects/orbis")
        let readme = app.buttons["README.md"]
        XCTAssertTrue(readme.waitForExistence(timeout: 4))
        readme.tap()
        let insert = app.buttons["引用到输入框"]
        XCTAssertTrue(waitUntilEnabled(insert, timeout: 3))
        capture("chat-mention-browser-cwd", app: app)
        insert.tap()
        XCTAssertTrue(pathField.waitForNonExistence(timeout: 4))
        XCTAssertTrue((composer.value as? String)?.contains("/Projects/orbis/README.md") == true,
                      "Expected inserted computer path, got \(String(describing: composer.value))")
        capture("chat-mention-inserted", app: app)
        app.terminate()
    }

    // A single long question used to size the request card from its content on compact-height
    // devices, placing the footer below the sheet while the inner answer scroll was already at
    // its end. The submit action must remain pinned inside the actual sheet viewport.
    func testQuestionnaireSubmitStaysHittableOnCompactHeight() {
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }

        let app = launch("interactions", arguments: [
            "--preview-questionnaire", "--preview-questionnaire-single", "--preview-reduce-motion",
        ])
        let sheet = app.descendants(matching: .any)["orbis-bottom-sheet"].firstMatch
        let submit = app.buttons["questionnaire-submit"]
        XCTAssertTrue(sheet.waitForExistence(timeout: 8))
        XCTAssertTrue(submit.waitForExistence(timeout: 5))
        XCTAssertTrue(submit.isHittable)
        XCTAssertGreaterThanOrEqual(submit.frame.minY, sheet.frame.minY)
        XCTAssertLessThanOrEqual(submit.frame.maxY, sheet.frame.maxY)
        capture("questionnaire-submit-compact-height", app: app)
    }

    func testToolExportAndInteractionDraftSwitching() {
        let tool = launch("tool")
        XCTAssertTrue(tool.buttons["展开read，已完成"].waitForExistence(timeout: 8)); tool.buttons["展开read，已完成"].tap()
        tool.buttons["查看输出"].tap()
        XCTAssertTrue(tool.buttons["tool-export"].waitForExistence(timeout: 5)); tool.buttons["tool-export"].tap()
        XCTAssertTrue(tool.buttons["tool-export-share"].waitForExistence(timeout: 8))
        XCTAssertTrue(tool.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Sources checked: 18")).firstMatch.exists)
        capture("tool-export-complete", app: tool)
        tool.terminate()
        let interactions = launch("interactions")
        // SwiftUI's vertical TextField becomes a TextView after its first value.
        let input = interactions.descendants(matching: .any)["interaction-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 8)); input.tap(); input.typeText("保留输入草稿")
        interactions.buttons["确认下一步"].firstMatch.tap()
        interactions.buttons["填写验证说明"].firstMatch.tap()
        XCTAssertTrue((input.value as? String)?.contains("保留输入草稿") == true)
        capture("interaction-draft-restored", app: interactions)
    }

    // IOS-CHAT-05: this enters the full-content flow directly so the independent
    // read/retry/attribution assertions do not depend on the supplement-info copy.
    func testFullEntryRetryKeepsCanonicalContentAndCurrentRequest() {
        let app = launch("truncated", arguments: ["--preview-full-entry-retry"])
        let open = app.buttons["full-entry-truncated-message"]
        XCTAssertTrue(open.waitForExistence(timeout: 8)); open.tap()
        let retry = app.buttons["full-entry-retry"]
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["完整内容读取失败，请重试。"].exists)
        retry.tap()
        XCTAssertTrue(app.staticTexts["完整返回内容：这条消息已按需从电脑取回。"].waitForExistence(timeout: 5))
        let copy = app.buttons["copy-full-entry-node-1"]
        XCTAssertTrue(copy.waitForExistence(timeout: 3)); XCTAssertTrue(copy.isEnabled)
        XCTAssertFalse(retry.exists)
        capture("full-entry-retry-canonical-owner", app: app)
    }

    func testTruncatedContentAndToolArguments() {
        let appearances: [(String, Bool, [String])] = [
            ("light", false, []),
            ("dark", true, []),
            ("large", false, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]),
            ("reduced", false, ["--preview-reduce-motion"]),
        ]
        for (name, dark, arguments) in appearances {
        let app = launch("truncated", dark: dark, arguments: arguments)
        XCTAssertTrue(app.buttons["展开读取 source.swift，已完成"].waitForExistence(timeout: 8))
        app.buttons["展开读取 source.swift，已完成"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "/repo/source.swift")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts["已完成工具参数验证。"].exists)
        XCTAssertTrue(app.staticTexts["内容已截断"].exists)
        capture("tool-arguments-truncated-" + name, app: app)
        app.buttons["full-entry-truncated-message"].tap()
        XCTAssertTrue(app.staticTexts["完整返回内容：这条消息已按需从电脑取回。"].waitForExistence(timeout: 5))
        // previewEntry resolves the display message ID to its authoritative entry (node-1 here).
        let copy = app.buttons["copy-full-entry-node-1"]
        XCTAssertTrue(copy.waitForExistence(timeout: 3))
        XCTAssertTrue(copy.isEnabled)
        let before = copy.frame
        copy.tap()
        XCTAssertEqual(copy.label, "已复制")
        capture("full-entry-copied-" + name, app: app)
        let restored = NSPredicate(format: "label == %@", "复制完整内容")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: restored, object: copy)], timeout: 4), .completed)
        XCTAssertEqual(copy.frame, before)
        capture("full-entry-" + name, app: app)
        app.terminate()
        }
    }

    private func assertNoOverlap(_ aName: String, _ a: CGRect, _ bName: String, _ b: CGRect, file: StaticString = #filePath, line: UInt = #line) {
        let intersects = a.minX < b.maxX - 1 && a.maxX > b.minX + 1 && a.minY < b.maxY - 1 && a.maxY > b.minY + 1
        XCTAssertFalse(intersects, "\(aName) (\(a)) must not overlap \(bName) (\(b))", file: file, line: line)
    }

    private func assertAbove(_ upperName: String, _ upper: CGRect, _ lowerName: String, _ lower: CGRect, file: StaticString = #filePath, line: UInt = #line) {
        assertNoOverlap(upperName, upper, lowerName, lower, file: file, line: line)
        XCTAssertLessThanOrEqual(upper.maxY, lower.minY + 2, "\(upperName) (maxY=\(upper.maxY)) must sit above \(lowerName) (minY=\(lower.minY))", file: file, line: line)
    }

    // F1/F3/F4 geometry verification: docked F4 banner never covers TopBar or Pairing,
    // compact action button never crushes banner height, and F3 sits cleanly above bottom navigation.
    func testFeedbackBannerAndToastNeverOverlapHomeOrPairingControls() {
        let app = launch("home", arguments: ["--preview-f4-banner", "--preview-f3-toast", "--preview-reduce-motion"])
        let f4 = app.descendants(matching: .any)["feedback-f4"].firstMatch
        let f3 = app.descendants(matching: .any)["feedback-f3"].firstMatch
        let newSession = app.buttons["home-new-session"]
        let bottomNav = app.descendants(matching: .any)["root-bottom-navigation"].firstMatch
        XCTAssertTrue(f4.waitForExistence(timeout: 8))
        XCTAssertTrue(f3.waitForExistence(timeout: 5))
        XCTAssertTrue(newSession.waitForExistence(timeout: 5))
        XCTAssertTrue(bottomNav.waitForExistence(timeout: 5))

        // Compact banner height: OrbisTextButton + 28pt close icon must not inflate height like OrbisActionButton did.
        XCTAssertLessThan(f4.frame.height, 110, "F4 banner should stay compact, got \(f4.frame.height)")
        assertAbove("F4 banner", f4.frame, "Home header new-session button", newSession.frame)
        assertAbove("F3 toast", f3.frame, "Root bottom navigation", bottomNav.frame)
        XCTAssertTrue(newSession.isHittable)
        capture("ios-feedback-home-f4-f3", app: app)

        // Tapping "重新配对" pushes PairingEntryView where F4 must hide so cancel button stays unobstructed.
        let repair = f4.buttons["重新配对"]
        XCTAssertTrue(repair.waitForExistence(timeout: 3))
        repair.tap()
        let cancelPair = app.buttons["取消添加电脑"]
        XCTAssertTrue(cancelPair.waitForExistence(timeout: 5))
        XCTAssertTrue(f4.waitForNonExistence(timeout: 3))
        XCTAssertTrue(cancelPair.isHittable)
        capture("ios-feedback-pairing-no-f4", app: app)
    }

    // Chat geometry verification: F4 docks above ChatHeader, while F3, JumpToLatest,
    // InteractionWorkspace, and Composer stack vertically with zero intersection.
    func testFeedbackChatBannerToastJumpAndInteractionNeverOverlap() {
        let app = launch("approval", arguments: [
            "--preview-long-transcript", "--preview-f4-banner", "--preview-f3-toast", "--preview-reduce-motion",
        ])
        let f4 = app.descendants(matching: .any)["feedback-f4"].firstMatch
        let f3 = app.descendants(matching: .any)["feedback-f3"].firstMatch
        let allow = app.buttons["允许"]
        let back = app.buttons["返回"]
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(f4.waitForExistence(timeout: 8))
        XCTAssertTrue(f3.waitForExistence(timeout: 5))
        XCTAssertTrue(allow.waitForExistence(timeout: 5))
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(composer.waitForExistence(timeout: 5))

        // Scroll up to reveal JumpToLatest simultaneously with InteractionWorkspace and F3 toast.
        let window = app.windows.firstMatch
        let topDrag = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        let bottomDrag = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.72))
        for _ in 0..<4 {
            if app.buttons["跳到最新消息"].exists { break }
            topDrag.press(forDuration: 0.05, thenDragTo: bottomDrag)
        }
        let jump = app.buttons["跳到最新消息"]
        XCTAssertTrue(jump.waitForExistence(timeout: 5))

        assertAbove("F4 banner", f4.frame, "Chat back button", back.frame)
        assertAbove("F3 toast", f3.frame, "JumpToLatest", jump.frame)
        assertAbove("JumpToLatest", jump.frame, "Interaction allow button", allow.frame)
        assertAbove("Interaction allow button", allow.frame, "Chat composer", composer.frame)
        XCTAssertTrue(back.isHittable)
        XCTAssertTrue(allow.isHittable)
        capture("ios-feedback-chat-all-layers", app: app)
    }

    // Providers geometry verification: catalog problem sits below the dial (not overlaid on it),
    // and quota error sits below the quota cells (not overlaid on 5-hour/7-day readings).
    func testProviderCatalogProblemAndQuotaErrorNeverOverlapDialOrQuotaCells() {
        let problemApp = launch("providers", arguments: ["--preview-provider-problem", "--preview-reduce-motion"])
        let dial = problemApp.descendants(matching: .any)["provider-dial-area"].firstMatch
        let catalogProblem = problemApp.descendants(matching: .any)["provider-catalog-problem"].firstMatch
        XCTAssertTrue(dial.waitForExistence(timeout: 8))
        XCTAssertTrue(catalogProblem.waitForExistence(timeout: 5))
        assertAbove("Provider dial", dial.frame, "Provider catalog problem", catalogProblem.frame)
        capture("ios-feedback-provider-catalog-problem", app: problemApp)
        problemApp.terminate()

        let quotaApp = launch("providers", arguments: ["--preview-quota-error", "--preview-reduce-motion"])
        let refresh = quotaApp.buttons["provider-quota-refresh"]
        XCTAssertTrue(refresh.waitForExistence(timeout: 8))
        XCTAssertTrue(waitUntilEnabled(refresh, timeout: 8))
        refresh.tap()
        XCTAssertTrue(quotaApp.staticTexts["82"].waitForExistence(timeout: 8))
        XCTAssertTrue(quotaApp.staticTexts["35"].exists)
        XCTAssertTrue(waitUntilEnabled(refresh, timeout: 8))
        refresh.tap()
        let quotaError = quotaApp.descendants(matching: .any)["provider-quota-error"].firstMatch
        let fiveHour = quotaApp.descendants(matching: .any)["provider-quota-five_hour"].firstMatch
        let sevenDay = quotaApp.descendants(matching: .any)["provider-quota-seven_day"].firstMatch
        XCTAssertTrue(quotaError.waitForExistence(timeout: 5))
        XCTAssertTrue(fiveHour.exists)
        XCTAssertTrue(sevenDay.exists)
        XCTAssertTrue(quotaApp.staticTexts["82"].exists)
        XCTAssertTrue(quotaApp.staticTexts["35"].exists)
        assertAbove("5-hour quota cell", fiveHour.frame, "Quota error", quotaError.frame)
        assertAbove("7-day quota cell", sevenDay.frame, "Quota error", quotaError.frame)
        capture("ios-feedback-provider-quota-error", app: quotaApp)
        XCTAssertTrue(waitUntilEnabled(refresh, timeout: 8))
        refresh.tap()
        XCTAssertTrue(quotaError.waitForNonExistence(timeout: 5))
        XCTAssertTrue(quotaApp.staticTexts["80"].waitForExistence(timeout: 8))
        quotaApp.terminate()
    }

    func testAdr0111LiveProjectBotMultiDirRegression() throws {
        let qrB64: String
        if let b64 = ProcessInfo.processInfo.environment["ORBIS_LIVE_PAIRING_QR_B64"], !b64.isEmpty {
            qrB64 = b64
        } else if let qr = ProcessInfo.processInfo.environment["ORBIS_LIVE_PAIRING_QR"], !qr.isEmpty {
            qrB64 = Data(qr.utf8).base64EncodedString()
        } else {
            throw XCTSkip("Requires ORBIS_LIVE_PAIRING_QR_B64 live Relay + HostService")
        }
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_ADR0111_SHOTS_DIR"] ?? "/Users/wgooold/.orbis/tmp/adr0111-shots"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.45)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        let app = XCUIApplication()
        app.launchArguments = ["--preview-reset-design", "--preview-host-bot", "--preview-reduce-motion"]
        app.launchEnvironment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] = qrB64
        app.launch()
        defer { app.terminate() }

        // Wait for real E2EE WebSocket Relay pairing -> Bot Mode workspace + default Bot auto-wake
        let switcherBtn = app.buttons["orbis-bot-switcher-btn"]
        if !switcherBtn.waitForExistence(timeout: 30) {
            let texts = app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | ")
            XCTFail("配对成功后应进入 Bot 工作区; labels=[\(texts)]")
            return
        }
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 45), "默认 Orbis Bot 应完成自动唤醒")

        // Screenshot 01: Switcher showing default Orbis Bot -> 全部工作区
        switcherBtn.tap()
        let switcherSheet = app.descendants(matching: .any)["orbis-bot-switcher-sheet"].firstMatch
        XCTAssertTrue(switcherSheet.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["全部工作区"].waitForExistence(timeout: 8), "默认 Bot 应显示全部工作区")
        saveShot("01-default-bot-all-workspaces-switcher", app: app)

        // Screenshot 02: New Project Bot sheet — zero role templates + 1-tap folder pick
        let createTrigger = app.buttons["orbis-bot-create-trigger"]
        XCTAssertTrue(createTrigger.waitForExistence(timeout: 5))
        createTrigger.tap()

        let createSheet = app.descendants(matching: .any)["orbis-bot-create-sheet"].firstMatch
        XCTAssertTrue(createSheet.waitForExistence(timeout: 8))
        XCTAssertFalse(app.staticTexts["角色模板"].exists, "新建项目 Bot 不应再出现角色身份模板")
        XCTAssertFalse(app.staticTexts["代码审查"].exists, "不应出现行为身份卡片")

        let createConfirm = app.buttons["orbis-bot-create-confirm"]
        XCTAssertTrue(createConfirm.exists)
        XCTAssertFalse(createConfirm.isEnabled, "未选项目目录前创建按钮应禁用")

        let knownApi = app.buttons["orbis-bot-known-dir-api-server"]
        XCTAssertTrue(knownApi.waitForExistence(timeout: 10), "电脑常用目录应展示 api-server")
        XCTAssertTrue(app.buttons["orbis-bot-known-dir-other-secret-repo"].exists, "电脑常用目录应展示 other-secret-repo")
        knownApi.tap()
        XCTAssertTrue(app.staticTexts["已选 1 个"].waitForExistence(timeout: 5))
        XCTAssertTrue(createConfirm.isEnabled)
        saveShot("02-create-project-bot-one-tap-folder", app: app)

        // Screenshot 03: Browse remote computer folder tree (directoriesOnly: true) to add 2nd folder web-app
        let browseBtn = app.buttons["orbis-bot-browse-computer-dir"]
        XCTAssertTrue(browseBtn.waitForExistence(timeout: 5))
        browseBtn.tap()

        let upBtn = app.buttons["上一级"]
        XCTAssertTrue(upBtn.waitForExistence(timeout: 12), "远程目录浏览器应加载 api-server 目录并展示上一级按钮")
        upBtn.tap()

        let refWebApp = app.buttons["reference-directory-web-app"]
        XCTAssertTrue(refWebApp.waitForExistence(timeout: 12), "进入父目录 mall-suite 后应展示兄弟文件夹 web-app")
        XCTAssertFalse(app.staticTexts["README.md"].exists, "纯目录选择模式应过滤普通文件 README.md")
        refWebApp.tap()

        let browserConfirm = app.buttons["download-browser-confirm"]
        XCTAssertTrue(waitUntilEnabled(browserConfirm, timeout: 6))
        saveShot("03-remote-computer-dir-browser-directories-only", app: app)
        browserConfirm.tap()

        // Screenshot 04: Create Sheet with 2 folders bound (api-server + web-app) and custom project name
        XCTAssertTrue(app.staticTexts["已选 2 个"].waitForExistence(timeout: 8), "应成功绑定两个项目文件夹")
        let nameField = app.descendants(matching: .any)["orbis-bot-create-name"].firstMatch
        XCTAssertTrue(nameField.waitForExistence(timeout: 5))
        nameField.tap()
        nameField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 14))
        nameField.typeText("商城项目")
        app.staticTexts["负责目录"].firstMatch.tap()
        saveShot("04-create-sheet-two-folders-bound", app: app)

        // Screenshot 05: Create & wake "商城项目" Project Bot -> TopBar shows api-server · web-app
        XCTAssertTrue(waitUntilEnabled(createConfirm, timeout: 5))
        createConfirm.tap()

        let scopeTopBar = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "api-server · web-app")).firstMatch
        XCTAssertTrue(scopeTopBar.waitForExistence(timeout: 20), "项目 Bot 顶栏副标题应展示管辖目录摘要 api-server · web-app")
        XCTAssertTrue(composer.waitForExistence(timeout: 45), "新创建的项目 Bot 应自动唤醒独立会话")
        saveShot("05-project-bot-workspace-scope-topbar", app: app)

        // Screenshot 06: Bot Settings showing editable bound projectDirs (已选 2 个)
        let menuBtn = app.buttons["bot-chat-menu"]
        XCTAssertTrue(menuBtn.waitForExistence(timeout: 5))
        menuBtn.tap()
        let settingsBtn = app.buttons["orbis-bot-settings"]
        XCTAssertTrue(settingsBtn.waitForExistence(timeout: 5))
        settingsBtn.tap()
        let settingsSheet = app.descendants(matching: .any)["orbis-bot-settings-sheet"].firstMatch
        XCTAssertTrue(settingsSheet.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["已选 2 个"].waitForExistence(timeout: 6))
        saveShot("06-bot-settings-project-dirs-editor", app: app)
        app.buttons["orbis-bot-settings-close"].tap()
        XCTAssertTrue(settingsSheet.waitForNonExistence(timeout: 6))

        // Screenshot 07: Switcher comparing Orbis Bot (全部工作区) vs 商城项目 (api-server · web-app)
        switcherBtn.tap()
        XCTAssertTrue(switcherSheet.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["全部工作区"].exists)
        XCTAssertTrue(app.staticTexts["api-server · web-app"].exists)
        saveShot("07-switcher-multi-bot-project-scopes", app: app)
        let activeChip = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "orbis-bot-chip-", "商城项目")).firstMatch
        if activeChip.exists {
            activeChip.tap()
        } else {
            app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "orbis-bot-chip-")).element(boundBy: 1).tap()
        }
        XCTAssertTrue(switcherSheet.waitForNonExistence(timeout: 6))

        // Screenshot 08: Real live GPT-6.2-sol zero-path session message verifying sandbox isolation & basename worker dispatch
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.tap()
        let prompt = "请先调用 list_workspaces 检查当前可见目录（确认看不到 other-secret-repo），然后直接用短目录名 web-app 调用 dispatch_worker 派发一个单节点快速只读任务：读取 App.tsx 的 APP_BANNER 常量值并在总结里返回，完成后在回复中告诉我可见目录清单和 APP_BANNER 的值。"
        composer.typeText(prompt)
        let sendBtn = app.buttons["发送消息"]
        XCTAssertTrue(waitUntilEnabled(sendBtn, timeout: 8))
        sendBtn.tap()

        let canaryReply = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "MALL_WEB_V2")).firstMatch
        let entry = app.buttons["orbis-bot-workbench-entry"]
        let backToChat = app.buttons["orbis-bot-workbench-return"]
        let dock = app.descendants(matching: .any)["orbis-bot-decision-dock"].firstMatch
        let settleBtn = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "orbis-bot-settle-")).firstMatch
        let leakedWakePrompt = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "[Orbis Bot")).firstMatch

        let liveDeadline = Date().addingTimeInterval(240)
        // Chat and management now have separate accessibility trees. Check each on its own page.
        XCTAssertTrue(entry.waitForExistence(timeout: 8))
        entry.tap()
        XCTAssertTrue(backToChat.waitForExistence(timeout: 5))
        let resultCard = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "orbis-bot-item-")).firstMatch
        let settledLine = app.descendants(matching: .any)["orbis-bot-settled-line"].firstMatch
        while Date() < liveDeadline && !settledLine.exists && !(resultCard.exists && !app.buttons.matching(NSPredicate(format: "label == %@", "停止")).firstMatch.exists && !dock.exists) {
            if dock.exists {
                let approveOnce = dock.buttons.matching(NSPredicate(format: "label IN %@", ["批准一次", "允许一次", "允许", "Allow once"])).firstMatch
                if approveOnce.exists && approveOnce.isHittable { approveOnce.tap() }
            }
            Thread.sleep(forTimeInterval: 1.5)
        }
        XCTAssertTrue(settledLine.exists || resultCard.exists)
        XCTAssertFalse(settleBtn.exists)
        backToChat.tap()
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        let toBottom = app.buttons["回到底部"].firstMatch
        if toBottom.exists && toBottom.isHittable { toBottom.tap() }
        XCTAssertTrue(canaryReply.waitForExistence(timeout: 30), "真实 GPT 总管应在对话流汇报 web-app/App.tsx 中的 MALL_WEB_V2 常量")
        XCTAssertFalse(leakedWakePrompt.exists, "内部唤醒提示词绝不能泄漏为用户消息气泡")
        saveShot("08-live-gpt-zero-path-boundary-session", app: app)
        entry.tap()
        XCTAssertFalse(settleBtn.exists)
        saveShot("09-live-gpt-workbench-results", app: app)
        backToChat.tap()

        // Screenshot 10: Zero-config full-disk workspace (host.workspace.v1) opens directly on Project Bot's primary projectDir (api-server)
        let attachBtn = app.buttons["添加附件"].firstMatch
        XCTAssertTrue(attachBtn.waitForExistence(timeout: 8), "Bot 主对话输入栏应提供添加附件按钮")
        attachBtn.tap()
        let workspaceMenuBtn = app.buttons["工作区"].firstMatch
        XCTAssertTrue(workspaceMenuBtn.waitForExistence(timeout: 8), "添加附件菜单应展示工作区入口 (host.workspace.v1)")
        workspaceMenuBtn.tap()
        XCTAssertTrue(app.staticTexts["server.ts"].waitForExistence(timeout: 15), "项目 Bot 工作区应直接定位到主项目目录 api-server 并展示 server.ts，而非内部 home 目录")
        XCTAssertFalse(app.staticTexts["SOUL.md"].exists, "项目 Bot 工作区绝不能暴露内部 ~/.orbis/bots/<id>/home 目录")
        saveShot("10-zero-config-workspace-api-server", app: app)
        let closeWsBtn = app.buttons["关闭"].firstMatch
        if closeWsBtn.waitForExistence(timeout: 5) {
            closeWsBtn.tap()
            _ = app.staticTexts["server.ts"].waitForNonExistence(timeout: 6)
        }

        // Screenshot 11: Refactored App Settings (UI specs & Dual-Mode switcher without retired Voice Cleanup)
        let settingsTab = app.buttons["root-tab-settings"].firstMatch
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 8), "底部导航栏应展示设置页入口")
        settingsTab.tap()
        let resourcesEntry = app.buttons["settings-resources"].firstMatch
        XCTAssertTrue(resourcesEntry.waitForExistence(timeout: 8), "设置页应展示资源管理入口")
        XCTAssertTrue(app.descendants(matching: .any)["orbis-app-mode-bot"].firstMatch.exists, "设置页应展示工作模式切换器")
        XCTAssertFalse(app.staticTexts["语音润色"].exists, "已废弃的 AI 语音润色设置项不应再出现")
        saveShot("11-app-settings-refactored-mode-switcher", app: app)

        // Screenshot 12 & 13: Resource Manager (host.resources.v1) shows dedicated "Orbis Bot" 本机 group + clean Bot session sleep
        resourcesEntry.tap()
        let rmView = app.descendants(matching: .any)["resource-manager-view"].firstMatch
        XCTAssertTrue(rmView.waitForExistence(timeout: 10), "应进入资源管理页面")
        let orbisBotGroupText = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Orbis Bot")).firstMatch
        XCTAssertTrue(orbisBotGroupText.waitForExistence(timeout: 15), "资源管理器应将进程内 Bot 聚合在独立的 Orbis Bot 分组")
        let mallRowText = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "商城项目")).firstMatch
        if !mallRowText.waitForExistence(timeout: 6) || !mallRowText.isHittable {
            rmView.swipeUp()
            settle()
        }
        XCTAssertTrue(mallRowText.waitForExistence(timeout: 10), "资源管理器应列出活跃项目 Bot 商城项目")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "本机")).firstMatch.exists, "Orbis Bot 分组应展示本机徽章")
        XCTAssertFalse(app.staticTexts["空闲 · home"].exists, "资源管理器不应暴露内部 home 状态目录名")
        saveShot("12-resource-manager-orbis-bot-local", app: app)

        let endButtons = app.buttons.matching(NSPredicate(format: "label == %@ OR (label CONTAINS %@ AND NOT (label CONTAINS %@))", "结束", "结束", "全部结束"))
        XCTAssertGreaterThanOrEqual(endButtons.count, 1, "活跃 Bot 会话应提供结束按钮")
        var targetEndBtn = endButtons.element(boundBy: endButtons.count - 1)
        if !targetEndBtn.isHittable {
            rmView.swipeUp()
            settle()
            targetEndBtn = endButtons.element(boundBy: endButtons.count - 1)
        }
        targetEndBtn.tap()
        let confirmEnd = app.buttons["确认结束"].firstMatch
        XCTAssertTrue(confirmEnd.waitForExistence(timeout: 8), "点击结束应弹出确认对话框")
        confirmEnd.tap()
        let remainingOneSession = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "1 个会话")).firstMatch
        XCTAssertTrue(remainingOneSession.waitForExistence(timeout: 15), "关闭一个 Bot 会话后应平稳休眠并剩余 1 个在线会话，Host 核心保持在线")
        saveShot("13-resource-manager-after-bot-sleep", app: app)
    }

    func testUnifiedCodexDrawerEvictsPhantomPiRowsSupportsPiFilterAndGuardsUntypedArchive() {
        let catalogA = "codex-history:" + String(repeating: "a", count: 64)
        let catalogB = "codex-history:" + String(repeating: "b", count: 64)
        let catalogC = "codex-history:" + String(repeating: "c", count: 64)

        // 1. Offline cold-start cache hydration: seeds unifiedCodexHistory=true from persisted codex-history:*
        // and hides/cleans polluted phantom codex-desktop:* & bare wire-ID duplicates immediately.
        let offlineApp = launch("drawer", arguments: [
            "--preview-reduce-motion",
            "--preview-unified-codex-phantom-regression",
            "--preview-unified-codex-phantom-offline",
        ])
        XCTAssertTrue(offlineApp.buttons["drawer-session-" + catalogA].waitForExistence(timeout: 8))
        let offlineMore = offlineApp.buttons["drawer-session-preview-more"]
        if offlineMore.waitForExistence(timeout: 2) && offlineMore.isHittable { offlineMore.tap() }
        XCTAssertTrue(offlineApp.buttons["drawer-session-" + catalogB].exists)
        XCTAssertTrue(offlineApp.buttons["drawer-session-" + catalogC].exists)
        XCTAssertTrue(offlineApp.buttons["drawer-session-real-pi-1"].exists)
        XCTAssertTrue(offlineApp.buttons["drawer-session-legacy-pi-1"].exists)
        XCTAssertFalse(offlineApp.buttons["drawer-session-codex-desktop:thread-a"].exists)
        XCTAssertFalse(offlineApp.buttons["drawer-session-019c-bare-thread-b"].exists)
        capture("unified-codex-offline-self-healed", app: offlineApp)
        offlineApp.terminate()

        // 2. Online handshake + complete HostState.catalog + busy unified Codex archive guard + Pi filter + untyped archive guard + dual-mode resume.
        let app = launch("drawer", arguments: [
            "--preview-reduce-motion",
            "--preview-unified-codex-phantom-regression",
        ])
        XCTAssertTrue(app.buttons["drawer-session-" + catalogA].waitForExistence(timeout: 8))
        let more = app.buttons["drawer-session-preview-more"]
        XCTAssertTrue(more.waitForExistence(timeout: 4))
        more.tap()
        XCTAssertTrue(app.buttons["drawer-session-" + catalogB].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["drawer-session-" + catalogC].exists)
        XCTAssertTrue(app.buttons["drawer-session-real-pi-1"].exists)
        XCTAssertTrue(app.buttons["drawer-session-legacy-pi-1"].exists)
        XCTAssertTrue(app.buttons["drawer-session-online-pi-untitled"].exists)
        // Zero phantom / orphan / raw wire-ID rows in drawer UI.
        for forbidden in ["codex-desktop:thread-a", "019c-bare-thread-b", "019c-orphan-stub", "019c-cli", "codex-desktop:019c-desk"] {
            XCTAssertFalse(app.buttons["drawer-session-" + forbidden].exists, "不应渲染幽灵残影行 \(forbidden)")
        }
        capture("unified-codex-online-clean-drawer", app: app)

        // Busy running unified Codex Desktop session (catalogB -> codex-desktop:019c-desk) blocks archive via directorySessionId.
        let busyCodexRow = app.buttons["drawer-session-" + catalogB]
        busyCodexRow.press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["等待任务完成后归档"].exists)
        XCTAssertFalse(app.buttons["归档选中会话"].isEnabled)
        capture("unified-codex-busy-archive-guard", app: app)
        app.buttons["退出多选"].tap()

        // Filter menu shows unified "Codex" (no separate "Codex Desktop"); selecting "Pi" shows legacy untyped Pi alongside real/online Pi.
        let filter = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "筛选会话：")).firstMatch
        filter.tap()
        let menu = app.descendants(matching: .any)["orbis-menu-panel"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 3))
        XCTAssertTrue(menu.buttons["Codex"].exists)
        XCTAssertFalse(menu.buttons["Codex Desktop"].exists)
        menu.buttons["Pi"].tap()
        XCTAssertTrue(app.buttons["drawer-session-legacy-pi-1"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["drawer-session-real-pi-1"].exists)
        XCTAssertTrue(app.buttons["drawer-session-online-pi-untitled"].exists)
        XCTAssertFalse(app.buttons["drawer-session-" + catalogA].exists)
        capture("unified-codex-pi-filter-includes-legacy", app: app)

        // Untyped legacy Pi row remains protected from archiving ("尚未获取会话类型").
        app.buttons["drawer-session-legacy-pi-1"].press(forDuration: 0.8)
        XCTAssertTrue(app.staticTexts["已选择 1 项"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["尚未获取会话类型"].exists)
        XCTAssertFalse(app.buttons["归档选中会话"].isEnabled)
        capture("unified-codex-untyped-pi-archive-guard", app: app)
        app.buttons["退出多选"].tap()

        // Switch back to All and tap offline unified Codex session with both launch modes -> verify launch mode dialog.
        let piFilterButton = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "筛选会话：")).firstMatch
        piFilterButton.tap()
        XCTAssertTrue(app.buttons["全部"].waitForExistence(timeout: 3))
        app.buttons["全部"].tap()
        let moreAfterReset = app.buttons["drawer-session-preview-more"]
        if moreAfterReset.waitForExistence(timeout: 2) && moreAfterReset.isHittable { moreAfterReset.tap() }
        let dualModeRow = app.buttons["drawer-session-" + catalogC]
        XCTAssertTrue(dualModeRow.waitForExistence(timeout: 4))
        dualModeRow.tap()
        XCTAssertTrue(app.staticTexts["启动方式"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["桌面启动"].exists)
        XCTAssertTrue(app.buttons["终端启动"].exists)
        capture("unified-codex-dual-mode-resume-dialog", app: app)
        app.terminate()

        // 3. Disabling Pi in Agent Enablement hides both explicit Pi and legacy untyped Pi fallback rows.
        let piDisabledApp = launch("drawer", arguments: [
            "--preview-reduce-motion",
            "--preview-unified-codex-phantom-regression",
            "--preview-agent-enablement",
        ])
        XCTAssertTrue(piDisabledApp.buttons["drawer-session-" + catalogA].waitForExistence(timeout: 8))
        XCTAssertTrue(piDisabledApp.buttons["drawer-session-" + catalogB].exists)
        XCTAssertTrue(piDisabledApp.buttons["drawer-session-" + catalogC].exists)
        // Wait for agent.enablement.snapshot (pi: enabled=false) to settle and evict Pi/untyped rows from drawer projection.
        let legacyGone = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: piDisabledApp.buttons["drawer-session-legacy-pi-1"]
        )
        XCTAssertEqual(XCTWaiter().wait(for: [legacyGone], timeout: 6), .completed)
        XCTAssertFalse(piDisabledApp.buttons["drawer-session-real-pi-1"].exists)
        XCTAssertFalse(piDisabledApp.buttons["drawer-session-online-pi-untitled"].exists)
        capture("unified-codex-pi-disabled-gate", app: piDisabledApp)
        piDisabledApp.terminate()
    }

    /// CHAT-IMAGE-THUMB-01: interactive visual regression on iOS Simulator covering user attachments,
    /// assistant outputs/artifacts, 4-image per-message cap, oversized degradation, and full-screen viewers.
    func testChatImageThumbnailsManualRegression() {
        let app = launch("chat", arguments: ["--preview-chat-image-thumbnails", "--preview-reduce-motion"])
        defer { app.terminate() }

        let hugeCard = app.buttons["预览 huge.png"].firstMatch
        XCTAssertTrue(hugeCard.waitForExistence(timeout: 10), "超大图应自动降级为紧凑文件行，而非停留在加载转圈")
        XCTAssertFalse(app.otherElements["预览 huge.png"].exists, "超大图降级后不应保留缩略图容器")
        settle()
        capture("thumb-ios-01-bottom-degraded", app: app)

        // Note: bubble containers override descendant accessibilityIdentifiers on iOS;
        // thumbnails expose as `Other` with label "预览 <name>", collapsed file cards as `Button` with label "预览 <name>".
        let out1Thumb = app.otherElements["预览 out-1.png"].firstMatch
        let out3Thumb = app.otherElements["预览 out-3.webp"].firstMatch
        let out4Thumb = app.otherElements["预览 out-4.png"].firstMatch
        let out5Card = app.buttons["预览 out-5.png"].firstMatch
        let transcript = app.collectionViews.firstMatch.exists ? app.collectionViews.firstMatch : app.scrollViews.firstMatch

        XCTAssertTrue(out4Thumb.waitForExistence(timeout: 5), "助手第 4 张图片 artifact 应展示缩略图")
        XCTAssertTrue(out5Card.waitForExistence(timeout: 5), "助手第 5 张输出图应直接降级为紧凑文件行，不加载缩略图")
        XCTAssertFalse(app.otherElements["预览 out-5.png"].exists)

        // Scroll up to bring out-1.png into view (and confirm the entire assistant output stayed in ONE Codex card).
        for _ in 0..<8 where !out1Thumb.exists || !out1Thumb.isHittable {
            transcript.swipeDown()
            settle()
        }
        XCTAssertTrue(out1Thumb.waitForExistence(timeout: 5), "助手第 1 张输出图应展示缩略图")
        capture("thumb-ios-02-assistant-outputs", app: app)

        // Tap PNG thumbnail -> opens full-screen verified full-res preview.
        out1Thumb.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.35)).tap()
        let reader = app.descendants(matching: .any)["chat-file-preview-reader"].firstMatch
        XCTAssertTrue(reader.waitForExistence(timeout: 6), "点击 PNG 缩略图应打开全屏预览")
        XCTAssertTrue(app.staticTexts["out-1.png"].waitForExistence(timeout: 4))
        settle()
        capture("thumb-ios-03-fullscreen-png", app: app)
        app.buttons.matching(NSPredicate(format: "label == %@", "返回")).allElementsBoundByIndex.last?.tap()
        XCTAssertTrue(out1Thumb.waitForExistence(timeout: 4))

        // Scroll slightly to find WebP thumbnail (out-3.webp) and verify thumbnail-only full-screen viewer.
        for _ in 0..<4 where !out3Thumb.exists || !out3Thumb.isHittable {
            transcript.swipeUp()
            settle()
        }
        XCTAssertTrue(out3Thumb.waitForExistence(timeout: 5), "助手 WebP 输出图应展示缩略图")
        out3Thumb.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.35)).tap()
        XCTAssertTrue(reader.waitForExistence(timeout: 5), "点击 WebP 缩略图应直接打开缩略图全屏查看")
        XCTAssertTrue(app.staticTexts["out-3.webp"].waitForExistence(timeout: 4))
        settle()
        capture("thumb-ios-04-fullscreen-webp", app: app)
        app.buttons.matching(NSPredicate(format: "label == %@", "返回")).allElementsBoundByIndex.last?.tap()
        settle()

        // Scroll up to the top user message: verify first 4 user images show thumbnails, PDF stays file card, 5th image skips thumbnail.
        let user1Thumb = app.otherElements["预览 user-1.png"].firstMatch
        for _ in 0..<12 where !user1Thumb.exists || !user1Thumb.isHittable {
            transcript.swipeDown()
            settle()
        }
        XCTAssertTrue(user1Thumb.waitForExistence(timeout: 5), "用户第 1 张上传图应展示缩略图")
        XCTAssertTrue(app.buttons["预览 notes.pdf"].waitForExistence(timeout: 4), "非图片 PDF 仍展示普通文件卡片且不占用图片配额")
        capture("thumb-ios-05-user-top", app: app)

        let user5Card = app.buttons["预览 user-5.png"].firstMatch
        for _ in 0..<6 where !user5Card.exists || !user5Card.isHittable {
            transcript.swipeUp()
            settle()
        }
        XCTAssertTrue(user5Card.waitForExistence(timeout: 4), "用户第 5 张上传图应直接降级为紧凑文件行，不加载缩略图")
        XCTAssertFalse(app.otherElements["预览 user-5.png"].exists)
        capture("thumb-ios-06-user-cap", app: app)
    }

    func testBotMultiEngineUiAndUxAcceptance() {
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_BOT_MULTI_ENGINE_SHOTS_DIR"]
            ?? "/Volumes/WD1TB/Orbis/worktrees/feat-bot-multi-engine-backends/.artifacts/ui-acceptance/ios"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.35)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        for dark in [false, true] {
            let suffix = dark ? "dark" : "light"
            let app = launch("home", dark: dark, arguments: [
                "--preview-reset-design",
                "--preview-host-bot",
                "--preview-bot-multi-engine",
                "--preview-reduce-motion",
            ])
            defer { app.terminate() }

            // 1. Bot Chat TopBar with Claude Code badge + Composer Permission Pill
            let topBarTitle = app.buttons["orbis-bot-topbar-title"]
            XCTAssertTrue(topBarTitle.waitForExistence(timeout: 10), "Bot 顶栏标题应展示")
            let badge = app.descendants(matching: .any)["orbis-bot-engine-badge"].firstMatch
            XCTAssertTrue(badge.waitForExistence(timeout: 6), "外部底座 Bot 顶栏应显示底座徽标")
            let permButton = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "会话权限：")).firstMatch
            XCTAssertTrue(permButton.waitForExistence(timeout: 6), "外部底座支持权限模式时，Bot 对话输入框上方应显示会话权限入口")
            saveShot("ios-01-chat-claude-badge-and-permissions-\(suffix)", app: app)

            // 2. Tap permission pill -> SessionPermissionsSheet
            permButton.tap()
            XCTAssertTrue(app.buttons["permissions-apply"].waitForExistence(timeout: 6), "点击会话权限入口应弹出原生权限配置表")
            saveShot("ios-02-chat-permissions-sheet-\(suffix)", app: app)
            let closePerm = app.buttons["关闭"].firstMatch
            if closePerm.waitForExistence(timeout: 3) && closePerm.isHittable {
                closePerm.tap()
            } else {
                app.swipeDown()
            }
            _ = app.buttons["permissions-apply"].waitForNonExistence(timeout: 4)
            settle()

            // 3. Tap TopBar title -> SessionModelConfigurationView (Claude models & thinking levels)
            XCTAssertTrue(topBarTitle.waitForExistence(timeout: 6))
            topBarTitle.tap()
            XCTAssertTrue(app.staticTexts["模型与深度"].waitForExistence(timeout: 6) || app.staticTexts["Claude Sonnet 4.5"].waitForExistence(timeout: 3), "点击顶栏应打开外部底座原生模型与深度配置")
            saveShot("ios-03-chat-model-thinking-sheet-\(suffix)", app: app)
            let closeModel = app.buttons["关闭"].firstMatch
            if closeModel.waitForExistence(timeout: 3) && closeModel.isHittable {
                closeModel.tap()
            } else {
                app.swipeDown()
            }
            settle()

            // 4. Open Bot Drawer -> multi-engine badges across Bots
            let drawerBtn = app.buttons["orbis-bot-drawer-btn"]
            XCTAssertTrue(drawerBtn.waitForExistence(timeout: 6))
            drawerBtn.tap()
            let drawer = app.descendants(matching: .any)["orbis-bot-drawer"].firstMatch
            XCTAssertTrue(drawer.waitForExistence(timeout: 6))
            saveShot("ios-04-drawer-multi-engine-badges-\(suffix)", app: app)

            // 5. Open Create Project Bot sheet from Drawer -> 5-way engine picker (ready + disabled reasons)
            let drawerCreate = app.buttons["orbis-bot-drawer-create"]
            XCTAssertTrue(drawerCreate.waitForExistence(timeout: 6))
            drawerCreate.tap()
            let createSheet = app.descendants(matching: .any)["orbis-bot-create-sheet"].firstMatch
            XCTAssertTrue(createSheet.waitForExistence(timeout: 8))
            let createOrbis = app.buttons["orbis-bot-engine-orbis"]
            let createClaude = app.buttons["orbis-bot-engine-claude"]
            let createCodex = app.buttons["orbis-bot-engine-codex"]
            let createAgy = app.buttons["orbis-bot-engine-agy"]
            let createPi = app.buttons["orbis-bot-engine-pi"]
            XCTAssertTrue(createOrbis.waitForExistence(timeout: 6))
            XCTAssertTrue(createClaude.exists && createCodex.exists && createAgy.exists && createPi.exists)
            XCTAssertTrue(createOrbis.isEnabled && createClaude.isEnabled && createCodex.isEnabled)
            XCTAssertFalse(createAgy.isEnabled, "未就绪 Antigravity 卡片应禁用")
            XCTAssertFalse(createPi.isEnabled, "未就绪 Pi 卡片应禁用")
            if !createCodex.isHittable {
                createSheet.swipeUp()
                settle()
            }
            createCodex.tap()
            saveShot("ios-05-create-sheet-5-engines-\(suffix)", app: app)
            let closeCreate = app.buttons["关闭"].firstMatch
            if closeCreate.waitForExistence(timeout: 3) && closeCreate.isHittable {
                closeCreate.tap()
            } else {
                app.swipeDown()
            }
            _ = createSheet.waitForNonExistence(timeout: 4)
            settle()
            if drawer.exists {
                drawer.swipeLeft()
                _ = drawer.waitForNonExistence(timeout: 4)
            }

            // 6. Open Bot Settings -> 5-way engine picker + switch confirmation dialog
            let moreMenuBtn = app.buttons["bot-chat-menu"]
            XCTAssertTrue(moreMenuBtn.waitForExistence(timeout: 6))
            moreMenuBtn.tap()
            let settingsBtn = app.buttons["orbis-bot-settings"]
            XCTAssertTrue(settingsBtn.waitForExistence(timeout: 6))
            settingsBtn.tap()
            let settingsSheet = app.descendants(matching: .any)["orbis-bot-settings-sheet"].firstMatch
            XCTAssertTrue(settingsSheet.waitForExistence(timeout: 8))
            let settingsCodex = app.buttons["orbis-bot-engine-codex"]
            XCTAssertTrue(settingsCodex.waitForExistence(timeout: 6))
            if !settingsCodex.isHittable {
                settingsSheet.swipeUp()
                settle()
            }
            settingsCodex.tap()
            saveShot("ios-06-settings-engine-picker-\(suffix)", app: app)

            let saveBtn = app.buttons["orbis-bot-save"]
            XCTAssertTrue(saveBtn.waitForExistence(timeout: 5))
            saveBtn.tap()
            let confirmSwitch = app.buttons["确认切换"]
            XCTAssertTrue(confirmSwitch.waitForExistence(timeout: 6), "更改驱动底座后保存应弹出二次确认对话框")
            saveShot("ios-07-confirm-engine-switch-\(suffix)", app: app)
            confirmSwitch.tap()
            XCTAssertTrue(settingsSheet.waitForNonExistence(timeout: 8), "确认切换底座后设置表应自动关闭")
        }
    }

    // BOT-DECISION-01: Floating non-blocking async decision cards above Bot main chat composer.
    func testBotAsyncDecisionCards() {
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_UI_SCREENSHOT_DIR"]
        if let shotsDir, !shotsDir.isEmpty {
            try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)
        }

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.35)
            capture(name, app: app)
            if let shotsDir, !shotsDir.isEmpty {
                let data = XCUIScreen.main.screenshot().pngRepresentation
                try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
            }
        }

        // 1. Light mode full interactive lifecycle
        let app = launch("home", dark: false, arguments: [
            "--preview-reset-design",
            "--preview-host-bot",
            "--preview-bot-async-decisions",
            "--preview-reduce-motion",
        ])
        defer { app.terminate() }

        let card = app.descendants(matching: .any)["orbis-bot-async-decision-card"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10), "Bot 主聊天页输入框上方应展示异步决策卡片")
        XCTAssertTrue(app.staticTexts["是否同步修改 Android 端"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["1/2"].exists)
        XCTAssertTrue(app.staticTexts["默认先修 iOS 端"].exists)
        saveShot("ios-01-async-card-1-light", app: app)

        // 2. Collapse to compact pill & re-expand
        let collapseBtn = app.buttons["收起决策卡"]
        XCTAssertTrue(collapseBtn.waitForExistence(timeout: 4))
        collapseBtn.tap()
        let collapsedPill = app.buttons["orbis-bot-chat-decision-collapsed"]
        XCTAssertTrue(collapsedPill.waitForExistence(timeout: 4), "点击收起后应显示紧凑待选胶囊")
        saveShot("ios-02-async-collapsed-light", app: app)
        collapsedPill.tap()
        XCTAssertTrue(card.waitForExistence(timeout: 4), "点击紧凑胶囊应重新展开决策卡")

        // 3. Page to card 2 (multi-select), pick option & confirm
        let nextBtn = app.buttons["orbis-bot-async-next"]
        XCTAssertTrue(nextBtn.waitForExistence(timeout: 4), "多卡时应显示切卡按钮")
        nextBtn.tap()
        XCTAssertTrue(app.staticTexts["顺带收尾加餐项"].waitForExistence(timeout: 5), "点击下一张应切换到第 2 张多选卡片")
        XCTAssertTrue(app.staticTexts["2/2"].exists)
        let optUnit = app.buttons["orbis-bot-async-opt-unit"]
        XCTAssertTrue(optUnit.waitForExistence(timeout: 4))
        optUnit.tap()
        saveShot("ios-03-async-card-2-multi-light", app: app)

        let confirmBtn = app.buttons["确认选择"]
        XCTAssertTrue(confirmBtn.waitForExistence(timeout: 4))
        confirmBtn.tap()
        XCTAssertTrue(app.staticTexts["是否同步修改 Android 端"].waitForExistence(timeout: 5), "提交第 2 张后应回到剩余的第 1 张卡")
        saveShot("ios-04-after-multi-confirm-light", app: app)

        // 4. Custom reply on card 1 -> resolves last card cleanly
        let customBtn = app.buttons["补充说明"]
        XCTAssertTrue(customBtn.waitForExistence(timeout: 4))
        customBtn.tap()
        let field = app.textFields["输入补充说明"]
        XCTAssertTrue(field.waitForExistence(timeout: 4))
        field.tap()
        field.typeText("先修 iOS 并补单测")
        saveShot("ios-05-custom-reply-light", app: app)
        let sendBtn = app.buttons["发送"].firstMatch
        XCTAssertTrue(sendBtn.waitForExistence(timeout: 4))
        sendBtn.tap()
        XCTAssertTrue(card.waitForNonExistence(timeout: 6), "全部决策卡处理完后吸底槽应平滑退场")
        saveShot("ios-06-resolved-empty-light", app: app)
        app.terminate()

        // 5. Dark mode visual capture
        let darkApp = launch("home", dark: true, arguments: [
            "--preview-reset-design",
            "--preview-host-bot",
            "--preview-bot-async-decisions",
            "--preview-reduce-motion",
        ])
        defer { darkApp.terminate() }
        let darkCard = darkApp.descendants(matching: .any)["orbis-bot-async-decision-card"].firstMatch
        XCTAssertTrue(darkCard.waitForExistence(timeout: 10), "暗色模式应正常展示异步决策卡片")
        saveShot("ios-07-async-card-1-dark", app: darkApp)
    }

    func testRemoteDesktopMobileFileAndImageInputLiveRegression() throws {
        let qrB64: String
        if let b64 = ProcessInfo.processInfo.environment["ORBIS_LIVE_PAIRING_QR_B64"], !b64.isEmpty {
            qrB64 = b64
        } else if let qr = ProcessInfo.processInfo.environment["ORBIS_LIVE_PAIRING_QR"], !qr.isEmpty {
            qrB64 = Data(qr.utf8).base64EncodedString()
        } else {
            throw XCTSkip("Requires ORBIS_LIVE_PAIRING_QR_B64 live Relay + HostService")
        }
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_RD_FILE_SHOTS_DIR"] ?? "/tmp/orbis-rd-file-shots"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.45)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        let app = XCUIApplication()
        app.launchArguments = ["--preview-reset-design", "--preview-reduce-motion"]
        app.launchEnvironment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] = qrB64
        app.launchEnvironment["ORBIS_DEBUG_SEED_PASTEBOARD_IMAGE"] = "1"
        app.launch()
        defer { app.terminate() }

        // 1. Wait for live pairing & open Remote Desktop
        let homeRd = app.buttons["home-remote-desktop"]
        let botRd = app.buttons["orbis-bot-remote-desktop"]
        let rdEntryDeadline = Date().addingTimeInterval(30)
        var tappedRd = false
        while Date() < rdEntryDeadline {
            if homeRd.exists && homeRd.isHittable {
                homeRd.tap()
                tappedRd = true
                break
            }
            if botRd.exists && botRd.isHittable {
                botRd.tap()
                tappedRd = true
                break
            }
            let emptyRd = app.buttons["远程桌面"]
            if emptyRd.exists && emptyRd.isHittable {
                emptyRd.tap()
                tappedRd = true
                break
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
        XCTAssertTrue(tappedRd, "配对后首页应展示远程桌面入口按钮")

        let rdView = app.descendants(matching: .any)["remote-desktop-view"].firstMatch
        XCTAssertTrue(rdView.waitForExistence(timeout: 15), "应进入远程桌面视图")
        // Allow initial H.264 IDR keyframe & P2P connection to render onto canvas
        Thread.sleep(forTimeInterval: 2.0)

        func ensureLandscapeHudVisible() {
            for candidate in [app.buttons["remote-desktop-hud-reveal"], app.buttons["显示工具栏"]] {
                if candidate.exists && candidate.isHittable {
                    candidate.tap()
                    Thread.sleep(forTimeInterval: 0.35)
                    return
                }
            }
        }

        // 2. Landscape Immersive HUD (default entry orientation on iPhone!)
        ensureLandscapeHudVisible()
        let hudClip = app.descendants(matching: .any)["remote-desktop-hud-clipboard"].firstMatch
        let kbTogglePortrait = app.buttons["remote-desktop-keyboard-toggle"]
        XCTAssertTrue(
            hudClip.waitForExistence(timeout: 10) || kbTogglePortrait.waitForExistence(timeout: 3),
            "远程桌面应展示横屏悬浮 HUD 或竖屏底部工具栏"
        )
        saveShot("01-ios-live-desktop-connected", app: app)

        if hudClip.exists {
            // 2a. Enable Control mode (仅查看 -> 操控; .isToggle exposes Switch in XCUITest)
            let controlLatch = app.descendants(matching: .any)["remote-desktop-control-latch"].firstMatch
            if controlLatch.waitForExistence(timeout: 4) {
                ensureLandscapeHudVisible()
                hudClip.tap()
                let menuPhotosRO = app.buttons["rd-file-input-photos"]
                XCTAssertTrue(menuPhotosRO.waitForExistence(timeout: 5), "横屏 HUD 剪贴板菜单应包含 相册图片")
                saveShot("02a-ios-landscape-viewonly-clipboard-menu", app: app)
                // Dismiss menu
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75)).tap()
                Thread.sleep(forTimeInterval: 0.4)

                // Tap 仅查看 latch to enter Control mode
                ensureLandscapeHudVisible()
                if controlLatch.exists && controlLatch.isHittable {
                    controlLatch.tap()
                } else if controlLatch.exists {
                    controlLatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                }
                XCTAssertTrue(controlLatch.waitForNonExistence(timeout: 6), "点击仅查看后应进入可操控模式")
            }

            // 2b. Open Landscape HUD 剪贴板 menu in Control mode -> verify all 4 items are enabled
            ensureLandscapeHudVisible()
            if !hudClip.isHittable {
                let hudKbBtn = app.buttons["remote-desktop-hud-keyboard"]
                if hudKbBtn.exists { hudKbBtn.swipeLeft() }
                Thread.sleep(forTimeInterval: 0.35)
            }
            hudClip.tap()
            let menuPhotos = app.buttons["rd-file-input-photos"]
            let menuFiles = app.buttons["rd-file-input-files"]
            let menuClipImg = app.buttons["rd-file-input-clipboard-image"]
            let menuPathOnly = app.buttons["rd-file-input-path-only"]
            XCTAssertTrue(menuPhotos.waitForExistence(timeout: 5), "横屏 HUD 剪贴板菜单应包含 相册图片")
            XCTAssertTrue(menuPhotos.isEnabled, "操控模式下 相册图片 应可用")
            XCTAssertTrue(menuFiles.exists && menuFiles.isEnabled, "操控模式下 选择文件 应可用")
            XCTAssertTrue(menuClipImg.exists && menuClipImg.isEnabled, "手机剪贴板有图片时 手机剪贴板图片 应可用")
            XCTAssertTrue(menuPathOnly.exists && menuPathOnly.isEnabled, "操控模式下 仅输入文件路径 应可用")
            saveShot("02-ios-landscape-hud-clipboard-menu", app: app)

            // 2c. Tap 手机剪贴板图片 -> live binary upload -> Host staging -> macOS NSPasteboard
            let eventsPath = ProcessInfo.processInfo.environment["ORBIS_RD_EVENTS_FILE"] ?? ""
            menuClipImg.tap()
            let pastedToast = app.staticTexts["已输入到电脑"]
            let uploadDeadline = Date().addingTimeInterval(15)
            var uploadConfirmed = false
            while Date() < uploadDeadline {
                if pastedToast.exists {
                    uploadConfirmed = true
                    break
                }
                if !eventsPath.isEmpty,
                   let evTxt = try? String(contentsOfFile: eventsPath, encoding: .utf8),
                   evTxt.contains("\"write_files\"") {
                    uploadConfirmed = true
                    break
                }
                Thread.sleep(forTimeInterval: 0.1)
            }
            XCTAssertTrue(uploadConfirmed, "剪贴板图片应完成二进制流上传并由原生 Helper 写入电脑剪贴板")
            // Capture immediately while transient toast is visible on screen
            let toastShot = XCUIScreen.main.screenshot().pngRepresentation
            try? toastShot.write(to: URL(fileURLWithPath: "\(shotsDir)/03-ios-landscape-clipboard-image-pasted.png"))
            capture("03-ios-landscape-clipboard-image-pasted", app: app)

            // 2d. Open Landscape dark-glass soft-keyboard strip -> verify 传图/文件 button
            ensureLandscapeHudVisible()
            let hudKb = app.buttons["remote-desktop-hud-keyboard"]
            let fabKb = app.buttons["remote-desktop-fab-keyboard"]
            if hudKb.exists && hudKb.isHittable {
                hudKb.tap()
            } else if fabKb.exists && fabKb.isHittable {
                fabKb.tap()
            }
            let stripAttach = app.descendants(matching: .any)["remote-desktop-strip-attach"].firstMatch
            let headerAttach = app.descendants(matching: .any)["remote-desktop-header-attach"].firstMatch
            XCTAssertTrue(
                stripAttach.waitForExistence(timeout: 6) || headerAttach.waitForExistence(timeout: 3),
                "横屏暗色玻璃键盘栏应展示 传图/文件 按钮"
            )
            saveShot("04-ios-landscape-keyboard-strip-attach", app: app)

            // Close keyboard & switch to Portrait Dock mode
            let collapseById = app.buttons["remote-desktop-collapse-panel"]
            let collapseByLabel = app.buttons["收起键盘"]
            if collapseById.exists && collapseById.isHittable {
                collapseById.tap()
                Thread.sleep(forTimeInterval: 0.5)
            } else if collapseByLabel.exists && collapseByLabel.isHittable {
                collapseByLabel.tap()
                Thread.sleep(forTimeInterval: 0.5)
            }
            ensureLandscapeHudVisible()
            let exitFs = app.buttons["remote-desktop-fullscreen-exit"].exists
                ? app.buttons["remote-desktop-fullscreen-exit"]
                : app.buttons["退出全屏"]
            XCTAssertTrue(exitFs.waitForExistence(timeout: 5), "收起键盘并展开工具栏后应展示退出全屏按钮")
            if !exitFs.isHittable {
                hudClip.swipeLeft()
                Thread.sleep(forTimeInterval: 0.35)
            }
            exitFs.tap()
            XCUIDevice.shared.orientation = .portrait
            Thread.sleep(forTimeInterval: 1.0)
        }

        // Ensure control mode is also enabled if we started in portrait
        let portraitLatch = app.descendants(matching: .any)["remote-desktop-control-latch"].firstMatch
        if portraitLatch.exists && portraitLatch.isHittable {
            portraitLatch.tap()
            _ = portraitLatch.waitForNonExistence(timeout: 5)
        }

        // 3. Portrait Dock verification
        let kbToggle = app.buttons["remote-desktop-keyboard-toggle"]
        XCTAssertTrue(kbToggle.waitForExistence(timeout: 12), "切换到竖屏后底部栏应展示键盘按钮")
        saveShot("05-ios-portrait-dock", app: app)

        // 4. Open Portrait soft-keyboard strip -> verify 传图/文件 button & menu
        kbToggle.tap()
        let pStripAttach = app.descendants(matching: .any)["remote-desktop-strip-attach"].firstMatch
        let pHeaderAttach = app.descendants(matching: .any)["remote-desktop-header-attach"].firstMatch
        XCTAssertTrue(
            pStripAttach.waitForExistence(timeout: 6) || pHeaderAttach.waitForExistence(timeout: 3),
            "竖屏键盘输入栏应展示 传图/文件 按钮"
        )
        saveShot("06-ios-portrait-soft-keyboard-attach", app: app)

        // 5. Toggle 快发 quick-text bar -> verify + button (remote-desktop-input-attach / 34x34 输入图片或文件)
        let quickToggle = app.buttons["remote-desktop-quick-text-toggle"].firstMatch
        XCTAssertTrue(quickToggle.waitForExistence(timeout: 5))
        quickToggle.tap()
        Thread.sleep(forTimeInterval: 0.5)
        let attachButtons = app.buttons.matching(NSPredicate(format: "identifier == 'remote-desktop-input-attach' OR label == '输入图片或文件'"))
        var resolvedPlus: XCUIElement?
        let plusDeadline = Date().addingTimeInterval(5)
        while Date() < plusDeadline && resolvedPlus == nil {
            for i in 0..<attachButtons.count {
                let candidate = attachButtons.element(boundBy: i)
                if candidate.exists && candidate.frame.width > 20 && candidate.frame.width <= 44 {
                    resolvedPlus = candidate
                    break
                }
            }
            if resolvedPlus == nil { Thread.sleep(forTimeInterval: 0.15) }
        }
        let plusAttach = try XCTUnwrap(resolvedPlus, "快捷文字输入栏左侧应展示 + 按钮")
        saveShot("07-ios-portrait-quick-text-plus-bar", app: app)

        // 6. Tap + -> verify menu -> tap 相册图片 -> select real photo in iOS PHPickerViewController
        plusAttach.tap()
        XCTAssertTrue(app.buttons["rd-file-input-photos"].waitForExistence(timeout: 5))
        saveShot("08-ios-portrait-plus-menu-open", app: app)
        app.buttons["rd-file-input-photos"].tap()
        Thread.sleep(forTimeInterval: 1.8)
        saveShot("09-ios-photos-picker-sheet", app: app)

        var tappedPhoto = false
        let pickerImages = app.images
        if pickerImages.count > 0 {
            for idx in 0..<min(pickerImages.count, 8) {
                let img = pickerImages.element(boundBy: idx)
                if img.exists && img.isHittable && img.frame.height > 55 {
                    img.tap()
                    tappedPhoto = true
                    break
                }
            }
        }
        if !tappedPhoto {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.18, dy: 0.42)).tap()
        }
        Thread.sleep(forTimeInterval: 0.7)
        var submittedPicker = false
        for confirmTitle in ["添加", "Add", "完成", "Done"] {
            let btn = app.buttons[confirmTitle].firstMatch
            if btn.exists && btn.isEnabled {
                btn.tap()
                submittedPicker = true
                break
            }
        }
        if !submittedPicker {
            for cancelTitle in ["取消", "Cancel", "关闭", "Close"] {
                let btn = app.buttons[cancelTitle].firstMatch
                if btn.exists {
                    btn.tap()
                    break
                }
            }
        }
        Thread.sleep(forTimeInterval: 2.2)
        if !plusAttach.isHittable {
            app.swipeDown()
            Thread.sleep(forTimeInterval: 0.8)
        }
        saveShot("10-ios-after-photo-picker-upload", app: app)

        // 7. Tap + -> 选择文件 (.fileImporter) -> verify UIDocumentPicker sheet
        if plusAttach.exists && plusAttach.isHittable {
            plusAttach.tap()
            if app.buttons["rd-file-input-files"].waitForExistence(timeout: 5) {
                app.buttons["rd-file-input-files"].tap()
                Thread.sleep(forTimeInterval: 1.8)
                saveShot("11-ios-file-importer-sheet", app: app)
            }
        }
    }


    // ADR-0118: Scheduled Tasks Porcelain UI, >=48pt touch targets, zero '·' middle dots, run-now, history, create/edit/toggle, Light & Dark screenshots.
    func testBotScheduledTasksUiAndUxAcceptance() {
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_BOT_SCHEDULES_SHOTS_DIR"]
            ?? ProcessInfo.processInfo.environment["ORBIS_UI_SCREENSHOT_DIR"]
            ?? "/Volumes/WD1TB/Orbis/worktrees/bot-scheduled-tasks/.artifacts/bot-scheduled-tasks/screenshots/ios"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.35)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        for dark in [false, true] {
            let suffix = dark ? "dark" : "light"
            let app = launch("home", dark: dark, arguments: [
                "--preview-reset-design",
                "--preview-host-bot",
                "--preview-bot-schedules",
                "--preview-reduce-motion",
            ])
            defer { app.terminate() }

            // 1. Open Bot Settings sheet
            let moreMenuBtn = app.buttons["bot-chat-menu"]
            XCTAssertTrue(moreMenuBtn.waitForExistence(timeout: 10), "Bot 顶栏菜单应展示")
            moreMenuBtn.tap()
            let settingsBtn = app.buttons["orbis-bot-settings"]
            XCTAssertTrue(settingsBtn.waitForExistence(timeout: 6))
            settingsBtn.tap()

            let settingsSheet = app.descendants(matching: .any)["orbis-bot-settings-sheet"].firstMatch
            XCTAssertTrue(settingsSheet.waitForExistence(timeout: 8))

            // 2. Scroll to Scheduled Tasks section
            let addBtn = app.buttons["bot.schedule.add"]
            var swipes = 0
            while (!addBtn.exists || !addBtn.isHittable) && swipes < 6 {
                settingsSheet.swipeUp()
                settle()
                swipes += 1
            }
            XCTAssertTrue(addBtn.waitForExistence(timeout: 6), "定时任务新建按钮应展示")
            XCTAssertGreaterThanOrEqual(addBtn.frame.height, 47.0, "新建定时任务触控高度须 >= 48pt")

            let morningRow = app.descendants(matching: .any)["bot.schedule.row.sched-morning"].firstMatch
            XCTAssertTrue(morningRow.waitForExistence(timeout: 6))
            let morningTitle = morningRow.staticTexts["晨间单测巡检"].firstMatch
            XCTAssertTrue(morningTitle.waitForExistence(timeout: 6))
            if !morningTitle.isHittable {
                settingsSheet.swipeUp()
                settle()
            }

            // Verify zero middle-dot separators in visible static texts inside settings sheet
            for label in settingsSheet.staticTexts.allElementsBoundByIndex {
                let txt = label.label
                XCTAssertFalse(txt.contains("·"), "定时任务界面文案禁止出现中点分隔符: \(txt)")
            }

            // 3. Expand row to inspect run history + inline actions (Run Now / Edit / Delete)
            morningTitle.tap()
            settle()
            settingsSheet.swipeUp()
            settle()
            let runNowBtn = app.buttons["bot.schedule.run.sched-morning"]
            if !runNowBtn.isHittable {
                settingsSheet.swipeUp()
                settle()
            }
            XCTAssertTrue(runNowBtn.waitForExistence(timeout: 6), "展开后应显示立即运行按钮")
            XCTAssertGreaterThanOrEqual(runNowBtn.frame.height, 47.0, "立即运行按钮高度须 >= 48pt")
            XCTAssertFalse(app.staticTexts["暂停定时任务"].exists, "行内紧凑开关旁不应重复渲染可见文字标签")
            XCTAssertTrue(app.staticTexts["全部单测通过"].waitForExistence(timeout: 4), "展开后应显示最近运行记录摘要")
            saveShot("ios-schedules-01-list-and-history-\(suffix)", app: app)

            // Trigger manual Run Now & verify manual run entry appears
            runNowBtn.tap()
            settle()

            if !dark {
                // 4. Open New Schedule Editor sheet & create a Weekly Worker schedule with Precheck
                if !addBtn.isHittable {
                    settingsSheet.swipeDown()
                    settle()
                }
                addBtn.tap()
                let editorSheet = app.descendants(matching: .any)["bot.schedule.editor"].firstMatch
                XCTAssertTrue(editorSheet.waitForExistence(timeout: 8), "点击新建应弹出定时任务编辑表")

                let nameField = app.textFields["bot.schedule.name"]
                XCTAssertTrue(nameField.waitForExistence(timeout: 6))
                XCTAssertGreaterThanOrEqual(nameField.frame.height, 47.0)
                nameField.tap()
                nameField.typeText("周五隔离回归")

                let weeklyBtn = app.buttons["bot.schedule.preset.weekly"]
                XCTAssertTrue(weeklyBtn.waitForExistence(timeout: 4))
                XCTAssertGreaterThanOrEqual(weeklyBtn.frame.height, 47.0)
                weeklyBtn.tap()

                let friBtn = app.buttons["bot.schedule.weekday.5"]
                if friBtn.waitForExistence(timeout: 4) && friBtn.isHittable {
                    friBtn.tap()
                }

                let workerBtn = app.buttons["bot.schedule.action.worker"]
                if !workerBtn.isHittable {
                    editorSheet.swipeUp()
                    settle()
                }
                XCTAssertTrue(workerBtn.waitForExistence(timeout: 4))
                XCTAssertGreaterThanOrEqual(workerBtn.frame.height, 47.0)
                workerBtn.tap()

                let promptView = app.textViews["bot.schedule.prompt"]
                if !promptView.isHittable {
                    editorSheet.swipeUp()
                    settle()
                }
                XCTAssertTrue(promptView.waitForExistence(timeout: 4))
                promptView.tap()
                promptView.typeText("在隔离工作树运行全量单测并汇报结果")

                let precheckToggle = app.buttons["bot.schedule.precheck.toggle"]
                if !precheckToggle.isHittable {
                    editorSheet.swipeUp()
                    settle()
                }
                XCTAssertTrue(precheckToggle.waitForExistence(timeout: 4))
                precheckToggle.tap()
                settle()

                let precheckField = app.textFields["bot.schedule.precheck.command"].exists
                    ? app.textFields["bot.schedule.precheck.command"]
                    : app.textViews["bot.schedule.precheck.command"]
                if !precheckField.isHittable {
                    editorSheet.swipeUp()
                    settle()
                }
                if precheckField.waitForExistence(timeout: 4) {
                    precheckField.tap()
                    precheckField.typeText("git rev-parse --verify HEAD")
                }

                saveShot("ios-schedules-02-editor-sheet-\(suffix)", app: app)

                let saveSchedBtn = app.buttons["bot.schedule.save"]
                XCTAssertTrue(saveSchedBtn.waitForExistence(timeout: 4))
                XCTAssertTrue(saveSchedBtn.isEnabled, "填写完整后保存按钮应可用")
                saveSchedBtn.tap()
                XCTAssertTrue(editorSheet.waitForNonExistence(timeout: 8), "保存成功后编辑表应关闭")
                settingsSheet.swipeUp()
                settle()
                XCTAssertTrue(app.staticTexts["周五隔离回归"].waitForExistence(timeout: 6), "新建任务应立即展示在定时任务列表中")
                saveShot("ios-schedules-03-after-create-\(suffix)", app: app)
            }
        }
    }

    func testRemoteDesktopMultiDeviceLiveRegression() throws {
        guard let qrB64 = ProcessInfo.processInfo.environment["ORBIS_LIVE_PAIRING_QR_B64"],
              !qrB64.isEmpty,
              let coordBase = ProcessInfo.processInfo.environment["ORBIS_MULTI_RD_COORD_URL"],
              !coordBase.isEmpty else {
            throw XCTSkip("Requires ORBIS_LIVE_PAIRING_QR_B64 and ORBIS_MULTI_RD_COORD_URL live multi-device harness")
        }
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_MULTI_RD_SHOTS_DIR"] ?? "/tmp/orbis-multi-rd-shots"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.35)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        @discardableResult
        func callCoord(_ path: String) throws -> [String: Any] {
            guard let url = URL(string: "\(coordBase)\(path)") else {
                XCTFail("Invalid coord URL: \(coordBase)\(path)")
                return [:]
            }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = 25
            let sem = DispatchSemaphore(value: 0)
            final class Box: @unchecked Sendable {
                var data: Data?
                var response: URLResponse?
                var error: Error?
            }
            let box = Box()
            URLSession.shared.dataTask(with: req) { d, r, e in
                box.data = d
                box.response = r
                box.error = e
                sem.signal()
            }.resume()
            _ = sem.wait(timeout: .now() + 26)
            if let err = box.error {
                XCTFail("Coordinator \(path) failed: \(err)")
                return [:]
            }
            let http = box.response as? HTTPURLResponse
            let bodyStr = box.data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            XCTAssertEqual(http?.statusCode, 200, "Coordinator \(path) returned status \(http?.statusCode ?? -1): \(bodyStr)")
            let parsed = (box.data.flatMap { try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any] ?? [:]
            return parsed
        }

        let app = XCUIApplication()
        app.launchArguments = ["--preview-reset-design", "--preview-reduce-motion"]
        app.launchEnvironment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] = qrB64
        app.launch()
        defer { app.terminate() }

        // 1. Pair Phone 1 (iOS Simulator) and open Remote Desktop
        let homeRd = app.buttons["home-remote-desktop"]
        let botRd = app.buttons["orbis-bot-remote-desktop"]
        let rdEntryDeadline = Date().addingTimeInterval(30)
        var tappedRd = false
        while Date() < rdEntryDeadline {
            if homeRd.exists && homeRd.isHittable {
                homeRd.tap()
                tappedRd = true
                break
            }
            if botRd.exists && botRd.isHittable {
                botRd.tap()
                tappedRd = true
                break
            }
            let emptyRd = app.buttons["远程桌面"]
            if emptyRd.exists && emptyRd.isHittable {
                emptyRd.tap()
                tappedRd = true
                break
            }
            Thread.sleep(forTimeInterval: 0.4)
        }
        XCTAssertTrue(tappedRd, "配对后应展示远程桌面入口按钮")

        let rdView = app.descendants(matching: .any)["remote-desktop-view"].firstMatch
        XCTAssertTrue(rdView.waitForExistence(timeout: 15), "Phone 1 应进入远程桌面视图")

        func ensureLandscapeHudVisible() {
            for candidate in [app.buttons["remote-desktop-hud-reveal"], app.buttons["显示工具栏"]] {
                if candidate.exists && candidate.isHittable {
                    candidate.tap()
                    Thread.sleep(forTimeInterval: 0.35)
                    return
                }
            }
        }

        // Enable Control mode on Phone 1 (仅查看 -> 操控)
        Thread.sleep(forTimeInterval: 1.5)
        ensureLandscapeHudVisible()
        let controlLatch = app.descendants(matching: .any)["remote-desktop-control-latch"].firstMatch
        if controlLatch.waitForExistence(timeout: 4) {
            if controlLatch.isHittable {
                controlLatch.tap()
            } else {
                controlLatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            }
            XCTAssertTrue(controlLatch.waitForNonExistence(timeout: 6), "Phone 1 点击仅查看后应进入操控模式")
        }

        // Stream live H.264 frames on Phone 1 for >2.5s so lastProcessedSeq advances well past 40+
        Thread.sleep(forTimeInterval: 2.6)
        saveShot("01-stage1-phone1-streaming-blue", app: app)

        // 2. Phone 2 joins the same Host Remote Desktop & changes screen content to STAGE 2 (Emerald Green)
        _ = try callCoord("/phase/phone2-join-and-change-1")
        Thread.sleep(forTimeInterval: 1.2)
        saveShot("02-stage2-after-phone2-change-green", app: app)
        Thread.sleep(forTimeInterval: 0.65)
        saveShot("02b-stage2-live-motion-green", app: app)

        // 3. Phone 2 performs a second screen content mutation -> STAGE 3 (Amber Orange)
        _ = try callCoord("/phase/phone2-change-2")
        Thread.sleep(forTimeInterval: 1.2)
        saveShot("03-stage3-after-phone2-second-change-orange", app: app)

        // 4. Reverse direction: Phone 1 (iOS Simulator) taps live Remote Desktop canvas to change screen -> STAGE 4 (Deep Purple) while Phone 2 streams
        _ = try callCoord("/phase/arm-phone1-input")
        rdView.coordinate(withNormalizedOffset: CGVector(dx: 0.52, dy: 0.48)).tap()
        Thread.sleep(forTimeInterval: 0.25)
        rdView.coordinate(withNormalizedOffset: CGVector(dx: 0.52, dy: 0.48)).tap()
        _ = try callCoord("/phase/verify-phone1-tap-and-phone2-stream")
        Thread.sleep(forTimeInterval: 1.1)
        saveShot("04-stage4-after-simulator-tap-purple", app: app)

        // 5. Phone 2 disconnects while Phone 1 continues live streaming -> STAGE 5 (Crimson Red)
        _ = try callCoord("/phase/phone2-disconnect-and-stage5")
        Thread.sleep(forTimeInterval: 1.2)
        saveShot("05-stage5-after-phone2-disconnect-crimson", app: app)
    }

    // ADR-0125 (VITALITY-01..05): live motion & full-page visual QA across iOS screens and appearances.
    func testAdr0125VitalityPagesAndLiveMotions() throws {
        let outDir = URL(fileURLWithPath: "/private/tmp/orbis-adr0125-shots/ios", isDirectory: true)
        try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
        func dump(_ name: String, app: XCUIApplication) {
            capture(name, app: app)
            let png = XCUIScreen.main.screenshot().pngRepresentation
            try? png.write(to: outDir.appendingPathComponent("\(name).png"))
        }
        func backdropGrainStdDev(_ image: UIImage) -> Double {
            guard let cg = image.cgImage else { return 0 }
            let w = cg.width, h = cg.height
            let px = max(0, min(w - 64, Int(Double(w) * 0.5) - 32))
            let py = max(0, min(h - 64, Int(Double(h) * 0.83)))
            var buf = [UInt8](repeating: 0, count: 64 * 64 * 4)
            guard let ctx = CGContext(data: &buf, width: 64, height: 64, bitsPerComponent: 8,
                                      bytesPerRow: 64 * 4, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
                  let cropped = cg.cropping(to: CGRect(x: px, y: py, width: 64, height: 64)) else { return 0 }
            ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: 64, height: 64))
            var vals: [Double] = []
            vals.reserveCapacity(64 * 64)
            for i in stride(from: 0, to: buf.count, by: 4) {
                vals.append((Double(buf[i]) + Double(buf[i + 1]) + Double(buf[i + 2])) / 3.0)
            }
            let mean = vals.reduce(0, +) / Double(vals.count)
            return sqrt(vals.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Double(vals.count))
        }

        // 1. Classic Home, Frosted Notice, Sliding TabBar Recess, Provider Dial, Settings (Mist/Sage x Light/Dark), Drawer
        do {
            let app = launch("home", arguments: ["--preview-reset-design"])
            defer { app.terminate() }
            let newSession = app.buttons["home-new-session"]
            XCTAssertTrue(newSession.waitForExistence(timeout: 8))
            settle()
            dump("ios-01-home-mist-light", app: app)
            let lightGrain = backdropGrainStdDev(XCUIScreen.main.screenshot().image)
            XCTAssertGreaterThan(lightGrain, 0.35, "VITALITY-05 ceramic grain must remain visible above child page backgrounds in light mode")
            XCTAssertLessThan(lightGrain, 8.0, "VITALITY-05 ceramic grain must remain subtle")

            // Trigger local draft + "草稿已保留" OrbisNotice (VITALITY-05 frosted jade floater)
            newSession.tap()
            let draft = app.descendants(matching: .any)["draft-message"].firstMatch
            XCTAssertTrue(draft.waitForExistence(timeout: 4))
            draft.tap(); draft.typeText("测试釉面与磨砂浮层")
            dump("ios-02-draft-mist-light", app: app)
            newSession.tap()
            XCTAssertTrue(app.staticTexts["草稿已保留"].waitForExistence(timeout: 3))
            dump("ios-03-frosted-notice-mist-light", app: app)

            // VITALITY-02: Live TabBar matchedGeometryEffect sliding recess (Chat -> Providers -> Settings)
            let navBefore = XCUIScreen.main.screenshot().image
            app.buttons["root-tab-providers"].tap()
            Thread.sleep(forTimeInterval: 0.09)
            let navMid = XCUIScreen.main.screenshot().image
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: outDir.appendingPathComponent("ios-04-tab-recess-midslide-90ms.png"))
            XCTAssertGreaterThan(changedPixels(navBefore, navMid), 200, "Tab switch must animate smoothly through intermediate frames")
            XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "provider-action-")).firstMatch.waitForExistence(timeout: 5))
            settle()
            dump("ios-05-providers-dial-mist-light", app: app)

            app.buttons["root-tab-settings"].tap()
            let settings = app.descendants(matching: .any)["settings-page"].firstMatch
            XCTAssertTrue(settings.waitForExistence(timeout: 4))
            settle()
            dump("ios-06-settings-mist-light", app: app)

            // Switch live across Mist Dark -> Sage Light -> Sage Dark
            let sage = app.buttons["appearance-sage"]
            for _ in 0..<6 where !sage.isHittable { settings.swipeUp() }
            let darkBtn = app.buttons["appearance-dark"]
            let lightBtn = app.buttons["appearance-light"]
            XCTAssertTrue(darkBtn.isHittable); darkBtn.tap(); settle()
            dump("ios-07-settings-mist-dark", app: app)

            XCTAssertTrue(sage.isHittable); sage.tap(); settle()
            dump("ios-08-settings-sage-dark", app: app)

            if lightBtn.exists && lightBtn.isHittable {
                lightBtn.tap(); settle()
                dump("ios-09-settings-sage-light", app: app)
                darkBtn.tap(); settle()
            }

            app.buttons["root-tab-chat"].tap()
            XCTAssertTrue(newSession.waitForExistence(timeout: 4))
            settle()
            dump("ios-10-home-sage-dark", app: app)
            let darkGrain = backdropGrainStdDev(XCUIScreen.main.screenshot().image)
            XCTAssertGreaterThan(darkGrain, 0.35, "VITALITY-05 ceramic grain must remain visible above child page backgrounds in dark mode")
            XCTAssertLessThan(darkGrain, 8.0, "VITALITY-05 ceramic grain must remain subtle")

            app.buttons["打开会话目录"].tap()
            XCTAssertTrue(app.descendants(matching: .any)["drawer-session-list"].waitForExistence(timeout: 4))
            settle()
            dump("ios-11-drawer-sage-dark", app: app)
        }

        // 2. Chat Activity Trace + Live 18ms Micro-Stagger (VITALITY-04, zero reading-anchor jump)
        do {
            let app = launch("tool", arguments: ["--preview-tool-group", "--preview-tool-thinking-loop", "--preview-reset-design"])
            defer { app.terminate() }
            let group = app.buttons["chat-tool-group"]
            XCTAssertTrue(group.waitForExistence(timeout: 8))
            let topBefore = group.frame.minY
            dump("ios-12-chat-trace-collapsed", app: app)

            group.tap()
            Thread.sleep(forTimeInterval: 0.05)
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: outDir.appendingPathComponent("ios-13-chat-stagger-mid-50ms.png"))
            let readRow = app.buttons["read，已完成"]
            XCTAssertTrue(readRow.waitForExistence(timeout: 4))
            settle()
            XCTAssertEqual(group.frame.minY, topBefore, accuracy: 1.5, "18ms micro-stagger must not shift trace header anchor")
            dump("ios-14-chat-trace-stagger-settled", app: app)
        }

        // 3. Bot Chat + Frosted Menu (OrbisPanel) + Workbench Running Orbit & Swipe Latch
        do {
            let app = launch("home", dark: true, arguments: ["--preview-reset-design", "--preview-host-bot"])
            defer { app.terminate() }
            let entry = app.buttons["orbis-bot-workbench-entry"]
            XCTAssertTrue(entry.waitForExistence(timeout: 8))
            settle()
            dump("ios-15-bot-chat-dark", app: app)

            let menuBtn = app.buttons["bot-chat-menu"]
            XCTAssertTrue(menuBtn.isHittable)
            menuBtn.tap()
            Thread.sleep(forTimeInterval: 0.3)
            dump("ios-16-bot-frosted-menu-dark", app: app)
            // Dismiss menu by tapping entry or backdrop
            app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.25)).tap()
            Thread.sleep(forTimeInterval: 0.25)

            if entry.isHittable { entry.tap() }
            let backToChat = app.buttons["orbis-bot-workbench-return"]
            if !backToChat.waitForExistence(timeout: 3) {
                app.swipeLeft()
                XCTAssertTrue(backToChat.waitForExistence(timeout: 4))
            }
            settle()
            let wbFrame1 = XCUIScreen.main.screenshot().image
            Thread.sleep(forTimeInterval: 0.45)
            let wbFrame2 = XCUIScreen.main.screenshot().image
            XCTAssertGreaterThan(changedPixels(wbFrame1, wbFrame2), 10, "Running Bot workbench orbit/aura must animate smoothly when Reduce Motion is off")
            dump("ios-17-bot-workbench-running-dark", app: app)
        }
    }

    func testRemoteDesktopFullscreenBackgroundResumeZoomAndControls() throws {
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }

        func countRedPixels(_ image: UIImage) -> Int {
            guard let cg = image.cgImage else { return 0 }
            let w = cg.width, h = cg.height
            var buf = [UInt8](repeating: 0, count: w * h * 4)
            guard let ctx = CGContext(
                data: &buf, width: w, height: h, bitsPerComponent: 8,
                bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return 0 }
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            var red = 0
            for i in stride(from: 0, to: buf.count, by: 16) {
                let r = Int(buf[i]), b = Int(buf[i + 2])
                if r > 170 && r > b + 80 { red += 1 }
            }
            return red
        }

        let app = launch("home", arguments: ["--preview-reset-design", "--preview-reduce-motion", "--preview-remote-desktop", "--preview-rd-live-frames"])
        defer { app.terminate() }

        // Open Chat first, then enter Remote Desktop from Chat so the floating mini-window path is also covered
        let sessionCard = app.buttons["home-runtime-preview-codex"]
        XCTAssertTrue(sessionCard.waitForExistence(timeout: 8))
        sessionCard.tap()
        let chatRd = app.buttons["chat-remote-desktop"].exists ? app.buttons["chat-remote-desktop"] : app.buttons["远程桌面"].firstMatch
        if chatRd.waitForExistence(timeout: 5) && chatRd.isHittable {
            chatRd.tap()
        } else {
            app.buttons["返回"].firstMatch.tap()
            let homeRd = app.buttons["home-remote-desktop"]
            XCTAssertTrue(homeRd.waitForExistence(timeout: 6))
            homeRd.tap()
        }

        let rdView = app.descendants(matching: .any)["remote-desktop-view"].firstMatch
        XCTAssertTrue(rdView.waitForExistence(timeout: 10), "应进入远程桌面全屏页")
        Thread.sleep(forTimeInterval: 0.8)

        // If floating Chat mini-window opened, verify it exists and close it to expose full canvas
        let miniWin = app.descendants(matching: .any)["remote-desktop-floating-mini-window"].firstMatch
        if miniWin.exists {
            let closeMini = miniWin.buttons["关闭"].firstMatch
            if closeMini.exists && closeMini.isHittable {
                closeMini.tap()
                XCTAssertTrue(miniWin.waitForNonExistence(timeout: 4))
            }
        }

        XCUIDevice.shared.orientation = .landscapeLeft
        Thread.sleep(forTimeInterval: 0.6)
        let baselineRed = countRedPixels(XCUIScreen.main.screenshot().image)
        XCTAssertGreaterThan(baselineRed, 100, "首帧桌面画面应正常渲染")

        // 1. Pinch-to-zoom BEFORE backgrounding (keep zoomed state > 1.0x across background transition)
        rdView.pinch(withScale: 2.3, velocity: 2.0)
        Thread.sleep(forTimeInterval: 0.5)
        let zoomResetBtn = app.buttons["remote-desktop-zoom-reset"]
        XCTAssertTrue(zoomResetBtn.waitForExistence(timeout: 4), "全屏双指放大后应暴露 remote-desktop-zoom-reset 胶囊")
        let preBgRed = countRedPixels(XCUIScreen.main.screenshot().image)
        XCTAssertGreaterThan(preBgRed, baselineRed * 2, "切后台前双指捏合应实际放大画面")

        // 2. Switch to Portrait Home Screen (background) and return to Orbis
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 0.4)
        XCUIDevice.shared.orientation = .portrait
        Thread.sleep(forTimeInterval: 1.0)
        app.activate()
        Thread.sleep(forTimeInterval: 1.2)

        let winAfter = app.windows.firstMatch.frame
        XCTAssertGreaterThan(winAfter.width, winAfter.height, "切后台再切回前台后全屏远程桌面应保持横屏窗口几何")

        // 3. Continue pinching to zoom FURTHER without toggling portrait/landscape
        XCUIDevice.shared.orientation = .landscapeLeft
        Thread.sleep(forTimeInterval: 0.5)
        rdView.pinch(withScale: 1.9, velocity: 1.8)
        Thread.sleep(forTimeInterval: 0.5)
        XCTAssertTrue(zoomResetBtn.exists, "切回前台后继续双指放大应保持缩放胶囊可用")
        let postBgFurtherRed = countRedPixels(XCUIScreen.main.screenshot().image)
        XCTAssertGreaterThan(postBgFurtherRed, preBgRed, "切后台再切回前台后应无需切换竖屏即可继续放大画面")
        capture("remote-desktop-zoom-after-bg-resume", app: app)

        // 4. Reset zoom -> 1.0x and pinch-to-zoom again from 1.0x
        zoomResetBtn.tap()
        XCTAssertTrue(zoomResetBtn.waitForNonExistence(timeout: 4), "点击重置缩放胶囊应恢复 1.0x")
        Thread.sleep(forTimeInterval: 0.35)
        let resetRed = countRedPixels(XCUIScreen.main.screenshot().image)
        XCTAssertLessThan(resetRed, preBgRed, "重置缩放后画面应恢复原始比例")

        rdView.pinch(withScale: 2.2, velocity: 2.0)
        Thread.sleep(forTimeInterval: 0.5)
        XCTAssertTrue(zoomResetBtn.waitForExistence(timeout: 4), "重置缩放后再次双指放大应正常生效")
    }

    func testClaudeRemoteControlLiveManualRegression() throws {
        guard let qrB64 = ProcessInfo.processInfo.environment["ORBIS_CLAUDE_LIVE_PAIRING_QR_B64"], !qrB64.isEmpty,
              let coordBase = ProcessInfo.processInfo.environment["ORBIS_CLAUDE_LIVE_COORD_URL"], !coordBase.isEmpty else {
            throw XCTSkip("Requires ORBIS_CLAUDE_LIVE_PAIRING_QR_B64 and ORBIS_CLAUDE_LIVE_COORD_URL live Claude harness")
        }
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_CLAUDE_LIVE_SHOTS_DIR"] ?? "/tmp/orbis-claude-live-shots"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.45)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        @discardableResult
        func coordPost(_ path: String, timeout: TimeInterval = 40) -> [String: Any] {
            guard let url = URL(string: coordBase + path) else {
                XCTFail("Invalid coordinator URL: \(coordBase + path)")
                return [:]
            }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = timeout
            var result: [String: Any] = [:]
            var errText: String?
            let sem = DispatchSemaphore(value: 0)
            let cfg = URLSessionConfiguration.ephemeral
            cfg.timeoutIntervalForRequest = timeout
            cfg.timeoutIntervalForResource = timeout
            let session = URLSession(configuration: cfg)
            session.dataTask(with: req) { data, resp, err in
                defer { sem.signal() }
                if let err {
                    errText = err.localizedDescription
                    return
                }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let raw = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                guard code == 200,
                      let data,
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    errText = "HTTP \(code): \(raw)"
                    return
                }
                result = obj
                if (obj["ok"] as? Bool) == false {
                    errText = "Coordinator error on \(path): \(raw)"
                }
            }.resume()
            if sem.wait(timeout: .now() + timeout + 5) == .timedOut {
                XCTFail("Coordinator timeout on \(path)")
            }
            if let errText {
                XCTFail(errText)
            }
            return result
        }

        let app = XCUIApplication()
        app.launchArguments = ["--preview-reset-design", "--preview-reduce-motion"]
        app.launchEnvironment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] = qrB64
        app.launch()
        defer { app.terminate() }

        // 1. Live E2EE pairing & LAN upgrade on Home
        let newSession = app.buttons["home-new-session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 30), "配对后应进入经典远控首页")
        let lanDeadline = Date().addingTimeInterval(15)
        while Date() < lanDeadline {
            if app.staticTexts["局域网"].exists || app.buttons["home-connection-pill"].label.contains("局域网") {
                break
            }
            Thread.sleep(forTimeInterval: 0.3)
        }
        saveShot("01-home-paired-lan", app: app)

        // 2. Tap + -> Select Claude Code -> Launch real Claude Code v2.1.352 against third-party gateway (Fix 3a + Fix 4)
        newSession.tap()
        let draftClaude = app.buttons["draft-agent-claude"]
        XCTAssertTrue(draftClaude.waitForExistence(timeout: 15), "新建会话面板应包含 Claude Code")
        XCTAssertTrue(waitUntilEnabled(draftClaude, timeout: 15), "Claude Code 启动能力确认后应可点击")
        let selectClaudeDeadline = Date().addingTimeInterval(10)
        while !draftClaude.isSelected && Date() < selectClaudeDeadline {
            draftClaude.tap()
            Thread.sleep(forTimeInterval: 0.35)
        }
        XCTAssertTrue(draftClaude.isSelected, "应选中 Claude Code 而非默认 Pi")
        let draftDir = app.buttons["draft-directory"]
        XCTAssertTrue(draftDir.waitForExistence(timeout: 6))
        let expectedWorkDir = ProcessInfo.processInfo.environment["ORBIS_CLAUDE_LIVE_WORK_DIR"] ?? ""
        if (!expectedWorkDir.isEmpty && !draftDir.label.contains(expectedWorkDir)) || draftDir.label.contains("选择工作目录") {
            draftDir.tap()
            let pickDir = app.buttons["选择这个目录"]
            XCTAssertTrue(pickDir.waitForExistence(timeout: 8), "应打开远程工作目录选择器")
            if !expectedWorkDir.isEmpty {
                let pathField = app.textFields["session-directory-path"]
                if pathField.waitForExistence(timeout: 5) {
                    let currentVal = (pathField.value as? String) ?? ""
                    if currentVal != expectedWorkDir {
                        pathField.tap()
                        Thread.sleep(forTimeInterval: 0.35)
                        if (pathField.value(forKey: "hasKeyboardFocus") as? Bool) != true {
                            pathField.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.5)).tap()
                            Thread.sleep(forTimeInterval: 0.35)
                        }
                        if !currentVal.isEmpty && currentVal != "电脑路径" && currentVal != "电脑根目录" {
                            pathField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: currentVal.count + 8))
                        }
                        pathField.typeText(expectedWorkDir)
                        Thread.sleep(forTimeInterval: 0.25)
                        let jumpBtn = app.buttons["session-directory-jump"]
                        if jumpBtn.waitForExistence(timeout: 4) && jumpBtn.isEnabled {
                            jumpBtn.tap()
                        } else {
                            pathField.typeText("\n")
                        }
                    }
                }
            }
            XCTAssertTrue(waitUntilEnabled(pickDir, timeout: 12), "远程工作目录读取完成后应允许选择")
            pickDir.tap()
            XCTAssertTrue(pickDir.waitForNonExistence(timeout: 6))
        }
        let draftSend = app.buttons["draft-send"]
        XCTAssertTrue(draftSend.waitForExistence(timeout: 10))
        if !waitUntilEnabled(draftSend, timeout: 30) {
            saveShot("02-debug-draft-send-disabled", app: app)
            XCTFail("Claude Code 会话配置确认后应允许启动; labels=\(app.staticTexts.allElementsBoundByIndex.map(\.label))")
        }
        saveShot("02-new-session-claude-draft", app: app)
        draftSend.tap()

        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 40), "启动真实 Claude Code TUI 后应进入会话聊天页")
        let attachBtn = app.buttons["添加附件"].firstMatch
        XCTAssertTrue(attachBtn.waitForExistence(timeout: 20))
        XCTAssertTrue(waitUntilEnabled(attachBtn, timeout: 35), "真实 Claude Code TUI 完成握手后输入区应可发送")

        // Send initial warm-up message so Claude Code emits UserPromptSubmit with its effective permission_mode ("default" via --permission-mode manual fallback)
        composer.tap()
        composer.typeText("你好")
        Thread.sleep(forTimeInterval: 0.25)
        let warmupSend = app.buttons["发送消息"].firstMatch
        XCTAssertTrue(waitUntilEnabled(warmupSend, timeout: 5))
        warmupSend.tap()

        let defaultPermPill = app.buttons["会话权限：默认（需要时询问）"].firstMatch
        XCTAssertTrue(defaultPermPill.waitForExistence(timeout: 20), "第三方网关新建会话应自动回退为默认询问权限且正确投影权限胶囊")
        XCTAssertFalse(app.buttons["会话权限：电脑端管理"].exists, "权限胶囊不应回退为电脑端管理")
        XCTAssertFalse(app.staticTexts["电脑端管理"].exists, "聊天页不应出现电脑端管理文案")
        Thread.sleep(forTimeInterval: 0.8)
        saveShot("03-chat-permission-pill-default", app: app)

        defaultPermPill.tap()
        let permApply = app.buttons["permissions-apply"]
        XCTAssertTrue(permApply.waitForExistence(timeout: 6), "点击权限胶囊应打开当前会话权限面板")
        XCTAssertTrue(app.staticTexts["当前会话权限"].exists)
        XCTAssertFalse(app.staticTexts["电脑端管理"].exists)
        saveShot("04-chat-permissions-sheet", app: app)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(permApply.waitForNonExistence(timeout: 6))

        // 3. Send prompt -> Background app while PermissionRequest arrives on zero-node PTY (Fix 1 + Fix 2) -> Resume & Approve
        composer.tap()
        composer.typeText("运行审批探针并写入确认文件")
        Thread.sleep(forTimeInterval: 0.25)
        let sendBtn = app.buttons["发送消息"].firstMatch
        XCTAssertTrue(waitUntilEnabled(sendBtn, timeout: 5))
        sendBtn.tap()

        // Background Orbis immediately so PermissionRequest arrives while mobile app is backgrounded
        XCUIDevice.shared.press(.home)
        _ = coordPost("/wait-permission-while-backgrounded", timeout: 35)
        app.activate()
        Thread.sleep(forTimeInterval: 0.8)

        let bashTitle = app.staticTexts["允许 Claude 使用 Bash？"]
        if !bashTitle.waitForExistence(timeout: 6) {
            let openBtn = app.buttons["interaction-open"]
            if openBtn.waitForExistence(timeout: 4) && openBtn.isHittable {
                openBtn.tap()
            }
        }
        XCTAssertTrue(bashTitle.waitForExistence(timeout: 10), "从后台切回 Orbis 后应弹出 Bash 权限审批面板")
        let acceptEditsOpt = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "允许并自动接受本会话的后续编辑")).firstMatch
        XCTAssertTrue(acceptEditsOpt.waitForExistence(timeout: 6), "default 模式下应展示三选一审批项")
        saveShot("05-permission-sheet-after-bg-resume", app: app)

        acceptEditsOpt.tap()
        Thread.sleep(forTimeInterval: 0.25)
        let submitApproval = app.buttons["提交"].firstMatch
        XCTAssertTrue(waitUntilEnabled(submitApproval, timeout: 5))
        submitApproval.tap()

        _ = coordPost("/wait-turn1-complete", timeout: 35)
        let acceptEditsPill = app.buttons["会话权限：自动接受编辑"].firstMatch
        XCTAssertTrue(acceptEditsPill.waitForExistence(timeout: 15), "审批选择自动接受后续编辑后，底部权限胶囊应实时切换为自动接受编辑")
        saveShot("06-permission-approved-pill-accept-edits", app: app)

        // 4. AskUserQuestion non-blocking questionnaire -> Select answer on phone & submit
        composer.tap()
        composer.typeText("发起部署环境问卷")
        Thread.sleep(forTimeInterval: 0.25)
        XCTAssertTrue(waitUntilEnabled(app.buttons["发送消息"].firstMatch, timeout: 5))
        app.buttons["发送消息"].firstMatch.tap()

        let qSubmit = app.buttons["questionnaire-submit"]
        if !qSubmit.waitForExistence(timeout: 12) {
            let openBtn = app.buttons["interaction-open"]
            if openBtn.waitForExistence(timeout: 4) && openBtn.isHittable {
                openBtn.tap()
            }
        }
        XCTAssertTrue(qSubmit.waitForExistence(timeout: 12), "AskUserQuestion 应自动弹出远程问卷面板")
        XCTAssertTrue(app.staticTexts["请选择目标部署环境？"].waitForExistence(timeout: 6))
        saveShot("07-ask-user-question-sheet", app: app)

        let prodOpt = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "questionnaire-option-", "生产环境")).firstMatch
        XCTAssertTrue(prodOpt.waitForExistence(timeout: 5), "应展示生产环境问卷选项")
        prodOpt.tap()
        Thread.sleep(forTimeInterval: 0.25)
        XCTAssertTrue(waitUntilEnabled(qSubmit, timeout: 5))
        qSubmit.tap()
        XCTAssertTrue(qSubmit.waitForNonExistence(timeout: 10), "提交答案后面板应自动收起")

        _ = coordPost("/wait-turn2-complete", timeout: 35)
        Thread.sleep(forTimeInterval: 0.8)
        saveShot("08-ask-user-question-completed", app: app)

        // 5. Return Home -> Spawn hand-started terminal `claude` in `auto` mode on 3rd-party gateway (Fix 3b)
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(newSession.waitForExistence(timeout: 10), "点击返回应回到首页会话列表")
        if app.buttons["重新加载会话"].exists && app.buttons["重新加载会话"].isHittable {
            app.buttons["重新加载会话"].tap()
            Thread.sleep(forTimeInterval: 0.5)
        }

        let manualInfo = coordPost("/spawn-manual-auto-session", timeout: 45)
        guard let manualRuntimeId = manualInfo["runtimeId"] as? String, !manualRuntimeId.isEmpty else {
            XCTFail("Missing runtimeId from /spawn-manual-auto-session: \(manualInfo)")
            return
        }
        let manualCard = app.buttons["home-runtime-\(manualRuntimeId)"].firstMatch
        let cardDeadline = Date().addingTimeInterval(18)
        var refreshedForCard = false
        while !manualCard.exists && Date() < cardDeadline {
            if !refreshedForCard, app.buttons["重新加载会话"].exists, app.buttons["重新加载会话"].isHittable {
                app.buttons["重新加载会话"].tap()
                refreshedForCard = true
            }
            Thread.sleep(forTimeInterval: 0.35)
        }
        XCTAssertTrue(manualCard.exists, "首页应出现终端手启的 Claude Code 会话卡片")
        let badgeDeadline = Date().addingTimeInterval(12)
        while Date() < badgeDeadline {
            if manualCard.label.contains("等待交互") || manualCard.label.contains("待确认") ||
                app.staticTexts["等待交互"].exists || app.staticTexts["待确认"].exists {
                break
            }
            Thread.sleep(forTimeInterval: 0.3)
        }
        XCTAssertTrue(
            manualCard.label.contains("等待交互") || manualCard.label.contains("待确认") ||
                app.staticTexts["等待交互"].exists || app.staticTexts["待确认"].exists,
            "首页手启自动模式会话卡片应显示等待交互/待确认状态: \(manualCard.label)"
        )
        saveShot("09-home-manual-auto-waiting-badge", app: app)

        manualCard.tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 15), "应进入手启自动模式会话聊天页")
        let autoPermPill = app.buttons["会话权限：自动模式"].firstMatch
        XCTAssertTrue(autoPermPill.waitForExistence(timeout: 12), "自动模式会话底部胶囊应显示自动模式而非电脑端管理")
        let statusBanner = app.descendants(matching: .any)["interaction-status"].firstMatch
        XCTAssertTrue(statusBanner.waitForExistence(timeout: 12), "无远程 Hook 的自动模式本地确认应展示明确指引横幅")
        XCTAssertTrue(
            statusBanner.label.contains("自动模式需在电脑终端确认，按 Shift+Tab 可切回手机审批"),
            "实际横幅文案不符: \(statusBanner.label)"
        )
        saveShot("10-chat-manual-auto-local-wait-hint", app: app)
    }

    func testDshAgentPresetsLiveEndToEnd() throws {
        guard let qrB64 = ProcessInfo.processInfo.environment["ORBIS_DSH_LIVE_PAIRING_QR_B64"], !qrB64.isEmpty else {
            throw XCTSkip("Requires ORBIS_DSH_LIVE_PAIRING_QR_B64 live DSH harness")
        }
        let expectedWorkDir = ProcessInfo.processInfo.environment["ORBIS_DSH_LIVE_WORK_DIR"] ?? ""
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_DSH_LIVE_SHOTS_DIR"] ?? "/tmp/orbis-dsh-live-shots"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.4)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        let app = XCUIApplication()
        app.launchArguments = ["--preview-reset-design", "--preview-reduce-motion"]
        app.launchEnvironment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] = qrB64
        app.launch()
        defer { app.terminate() }

        // 1. Pair over E2EE with real RelayServer + HostService + real dsh web
        let newSession = app.buttons["home-new-session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 35), "配对后应进入远控首页")
        saveShot("01-ios-dsh-home-paired", app: app)

        // 2. Open New Session -> Select DeepSeek (draft-agent-dsh) -> Choose workspace directory
        newSession.tap()
        let draftDsh = app.buttons["draft-agent-dsh"]
        XCTAssertTrue(draftDsh.waitForExistence(timeout: 15), "新建会话面板应包含 DeepSeek")
        XCTAssertTrue(waitUntilEnabled(draftDsh, timeout: 15), "DeepSeek 启动能力确认后应可点击")
        let selectDeadline = Date().addingTimeInterval(10)
        while !draftDsh.isSelected && Date() < selectDeadline {
            draftDsh.tap()
            Thread.sleep(forTimeInterval: 0.35)
        }
        XCTAssertTrue(draftDsh.isSelected, "应选中 DeepSeek")

        let draftDir = app.buttons["draft-directory"]
        XCTAssertTrue(draftDir.waitForExistence(timeout: 8))
        if (!expectedWorkDir.isEmpty && !draftDir.label.contains(expectedWorkDir)) || draftDir.label.contains("选择工作目录") {
            draftDir.tap()
            let pickDir = app.buttons["选择这个目录"]
            XCTAssertTrue(pickDir.waitForExistence(timeout: 10), "应打开远程工作目录选择器")
            if !expectedWorkDir.isEmpty {
                let pathField = app.textFields["session-directory-path"]
                if pathField.waitForExistence(timeout: 5) {
                    let currentVal = (pathField.value as? String) ?? ""
                    if currentVal != expectedWorkDir {
                        pathField.tap()
                        Thread.sleep(forTimeInterval: 0.35)
                        if (pathField.value(forKey: "hasKeyboardFocus") as? Bool) != true {
                            pathField.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.5)).tap()
                            Thread.sleep(forTimeInterval: 0.35)
                        }
                        if !currentVal.isEmpty && currentVal != "电脑路径" && currentVal != "电脑根目录" {
                            pathField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: currentVal.count + 8))
                        }
                        pathField.typeText(expectedWorkDir)
                        Thread.sleep(forTimeInterval: 0.25)
                        let jumpBtn = app.buttons["session-directory-jump"]
                        if jumpBtn.waitForExistence(timeout: 4) && jumpBtn.isEnabled {
                            jumpBtn.tap()
                        } else {
                            pathField.typeText("\n")
                        }
                    }
                }
            }
            XCTAssertTrue(waitUntilEnabled(pickDir, timeout: 12), "远程工作目录读取完成后应允许选择")
            pickDir.tap()
            XCTAssertTrue(pickDir.waitForNonExistence(timeout: 8))
        }

        // 3. Verify draft-config-mode loads all 7 DSH presets (5 built-in + 2 custom user modes) and select 电脑操控
        let draftModeBtn = app.buttons["draft-config-mode"]
        XCTAssertTrue(draftModeBtn.waitForExistence(timeout: 20), "新建 DeepSeek 会话应展示会话模式选择器")
        XCTAssertTrue(waitUntilEnabled(draftModeBtn, timeout: 20), "DSH sessionConfiguration 加载后会话模式应可点击")
        XCTAssertEqual(draftModeBtn.value as? String, "标准模式")
        draftModeBtn.tap()

        let optStandard = app.buttons["draft-mode-option-standard"]
        XCTAssertTrue(optStandard.waitForExistence(timeout: 8), "应展示内置标准模式")
        XCTAssertTrue(app.buttons["draft-mode-option-chat"].exists, "应展示内置聊天模式")
        XCTAssertTrue(app.buttons["draft-mode-option-ptc"].exists, "应展示内置 PTC 模式")
        let optData = app.buttons["draft-mode-option-data"]
        XCTAssertTrue(optData.exists, "应展示用户自定义数据模式")
        let optComputerUse = app.buttons["draft-mode-option-computer-use"]
        var scrollTries = 0
        while (!optComputerUse.exists || !optComputerUse.isHittable) && scrollTries < 4 {
            app.swipeUp()
            scrollTries += 1
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTAssertTrue(optComputerUse.exists, "应展示用户自定义电脑操控模式")
        saveShot("02-ios-dsh-draft-mode-picker", app: app)
        optComputerUse.tap()
        XCTAssertTrue(optComputerUse.waitForNonExistence(timeout: 6))
        XCTAssertEqual(draftModeBtn.value as? String, "电脑操控")

        // Verify draft-config-permissions opens 新会话权限 directly on 权限预设 without duplicating 会话模式
        let draftPermBtn = app.buttons["draft-config-permissions"]
        XCTAssertTrue(waitUntilEnabled(draftPermBtn, timeout: 8))
        draftPermBtn.tap()
        XCTAssertTrue(app.buttons["permission-tab-permission-preset"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["permission-tab-agent-preset"].exists, "新会话权限面板不应重复出现会话模式分类")
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.buttons["permission-tab-permission-preset"].waitForNonExistence(timeout: 6))

        let draftSend = app.buttons["draft-send"]
        XCTAssertTrue(waitUntilEnabled(draftSend, timeout: 15), "草稿配置确认后应允许空白启动会话")
        saveShot("03-ios-dsh-draft-ready-computer-use", app: app)
        draftSend.tap()

        // 4. Blank session starts in custom mode 电脑操控
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 35), "空白启动 DSH 会话后应进入聊天页")
        let permPill = app.buttons["chat-permissions-button"].firstMatch
        XCTAssertTrue(permPill.waitForExistence(timeout: 25), "底部应显示当前会话权限入口")
        let computerUseDeadline = Date().addingTimeInterval(20)
        while !permPill.label.contains("电脑操控，") && Date() < computerUseDeadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTAssertTrue(permPill.label.contains("电脑操控，"), "新建空白会话应生效电脑操控模式，实际 label=\(permPill.label)")
        saveShot("04-ios-dsh-blank-session-computer-use", app: app)

        // 5. Pre-Turn-1 Switch 1: top-bar chat-title -> 会话配置 -> 会话模式（电脑操控） -> 数据模式
        let chatTitle = app.descendants(matching: .any)["chat-title"].firstMatch
        XCTAssertTrue(chatTitle.waitForExistence(timeout: 10))
        chatTitle.tap()

        let sessionModeBtn = app.buttons["session-config-mode"].firstMatch
        XCTAssertTrue(sessionModeBtn.waitForExistence(timeout: 10), "顶栏会话配置应包含会话模式按钮")
        XCTAssertTrue(sessionModeBtn.isEnabled, "首轮对话前会话模式应可切换")
        XCTAssertTrue(sessionModeBtn.label.contains("会话模式（电脑操控）"), "应展示当前会话模式，实际=\(sessionModeBtn.label)")
        sessionModeBtn.tap()

        let liveOptData = app.buttons["session-config-option-data"].firstMatch
        XCTAssertTrue(liveOptData.waitForExistence(timeout: 8), "活跃会话模式列表应包含自定义数据模式及简介")
        saveShot("05-ios-dsh-session-config-modes", app: app)
        liveOptData.tap()
        XCTAssertTrue(liveOptData.waitForNonExistence(timeout: 8))

        let dataModeDeadline = Date().addingTimeInterval(20)
        while !permPill.label.contains("数据模式，") && Date() < dataModeDeadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTAssertTrue(permPill.label.contains("数据模式，"), "通过顶栏 /mode 切换后底部权限摘要应实时更新为数据模式，实际=\(permPill.label)")

        // 6. Pre-Turn-1 Switch 2: bottom chat-permissions-button -> 当前会话权限 -> PTC 模式
        permPill.tap()
        let permApply = app.buttons["permissions-apply"].firstMatch
        XCTAssertTrue(permApply.waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["permission-tab-agent-preset"].exists)
        let permOptPtc = app.buttons["permission-option-agent-preset-ptc"].firstMatch
        XCTAssertTrue(permOptPtc.waitForExistence(timeout: 6))
        permOptPtc.tap()
        XCTAssertTrue(waitUntilEnabled(permApply, timeout: 6))
        permApply.tap()
        XCTAssertTrue(permApply.waitForNonExistence(timeout: 10))

        let ptcModeDeadline = Date().addingTimeInterval(20)
        while !permPill.label.contains("PTC 模式，") && Date() < ptcModeDeadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTAssertTrue(permPill.label.contains("PTC 模式，"), "通过当前会话权限切换后应实时更新为 PTC 模式，实际=\(permPill.label)")
        saveShot("06-ios-dsh-switched-to-ptc", app: app)

        // 7. Send Turn 1 message -> wait for real dsh web reply -> verify post-turn lock
        composer.tap()
        composer.typeText("测试首轮对话后锁定会话模式")
        Thread.sleep(forTimeInterval: 0.25)
        let sendBtn = app.buttons["发送消息"].firstMatch
        XCTAssertTrue(waitUntilEnabled(sendBtn, timeout: 8))
        sendBtn.tap()

        let replyPredicate = NSPredicate(format: "label CONTAINS %@", "DSH_LIVE_PRESET_OK")
        let replyText = app.descendants(matching: .any).matching(replyPredicate).firstMatch
        XCTAssertTrue(replyText.waitForExistence(timeout: 35), "真实 dsh web 应返回首轮对话内容")
        Thread.sleep(forTimeInterval: 0.8)
        saveShot("07-ios-dsh-turn1-reply", app: app)

        // 8. Verify Post-Turn-1 Lock in both 会话配置 and 当前会话权限
        chatTitle.tap()
        XCTAssertTrue(sessionModeBtn.waitForExistence(timeout: 10))
        let lockDeadline = Date().addingTimeInterval(10)
        while !sessionModeBtn.label.contains("已固定") && Date() < lockDeadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTAssertTrue(sessionModeBtn.label.contains("会话模式（PTC 模式 · 已固定）"), "首轮对话后顶栏会话配置应提示已固定，实际=\(sessionModeBtn.label)")
        XCTAssertFalse(sessionModeBtn.isEnabled, "首轮对话后会话模式按钮应处于禁用态")
        saveShot("08-ios-dsh-post-turn-config-locked", app: app)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(sessionModeBtn.waitForNonExistence(timeout: 8))

        permPill.tap()
        XCTAssertTrue(permApply.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["当前不可修改"].waitForExistence(timeout: 6), "首轮对话后当前会话权限应提示当前不可修改")
        let permPresetTab = app.buttons["permission-tab-permission-preset"].firstMatch
        XCTAssertTrue(permPresetTab.exists)
        permPresetTab.tap()
        let readOnlyOpt = app.buttons["permission-option-permission-preset-read-only"].firstMatch
        XCTAssertTrue(readOnlyOpt.waitForExistence(timeout: 6))
        XCTAssertTrue(readOnlyOpt.isEnabled, "会话模式固定后，会话权限预设仍应保持可修改")
        saveShot("09-ios-dsh-post-turn-permissions-locked", app: app)
        app.buttons["关闭"].firstMatch.tap()
    }

    func testAgyTerminalTuiLiveBidirectionalSync() throws {
        guard let qrB64 = ProcessInfo.processInfo.environment["ORBIS_AGY_LIVE_PAIRING_QR_B64"], !qrB64.isEmpty else {
            throw XCTSkip("Requires ORBIS_AGY_LIVE_PAIRING_QR_B64 live AGY Terminal TUI harness")
        }
        let expectedRuntimeId = ProcessInfo.processInfo.environment["ORBIS_AGY_LIVE_RUNTIME_ID"] ?? ""
        let expectedWorkDir = ProcessInfo.processInfo.environment["ORBIS_AGY_LIVE_WORKDIR"] ?? ""
        let shotsDir = ProcessInfo.processInfo.environment["ORBIS_AGY_LIVE_SHOTS_DIR"] ?? "/tmp/orbis-agy-live-shots"
        try? FileManager.default.createDirectory(atPath: shotsDir, withIntermediateDirectories: true)

        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }

        func saveShot(_ name: String, app: XCUIApplication) {
            settle()
            Thread.sleep(forTimeInterval: 0.5)
            capture(name, app: app)
            let data = XCUIScreen.main.screenshot().pngRepresentation
            try? data.write(to: URL(fileURLWithPath: "\(shotsDir)/\(name).png"))
        }

        func waitChatIdle(_ app: XCUIApplication, timeout: TimeInterval = 45) -> Bool {
            let chatTitle = app.descendants(matching: .any)["chat-title"].firstMatch
            let deadline = Date().addingTimeInterval(timeout)
            while Date() < deadline {
                if chatTitle.exists && chatTitle.label.contains("空闲") {
                    return true
                }
                Thread.sleep(forTimeInterval: 0.25)
            }
            return chatTitle.exists && chatTitle.label.contains("空闲")
        }

        let app = XCUIApplication()
        app.launchArguments = ["--preview-reset-design", "--preview-reduce-motion"]
        app.launchEnvironment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] = qrB64
        app.launch()
        defer { app.terminate() }

        // 1. Pair over E2EE with real RelayServer + HostService + shared agy cli-server
        let newSession = app.buttons["home-new-session"]
        XCTAssertTrue(newSession.waitForExistence(timeout: 35), "配对后应进入远控首页")

        // 2. Verify the session started in macOS Terminal TUI (`agy`) passively auto-attached on Home!
        let card: XCUIElement
        if !expectedRuntimeId.isEmpty {
            card = app.buttons["home-runtime-\(expectedRuntimeId)"].firstMatch
        } else {
            card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "home-runtime-agy:")).firstMatch
        }
        XCTAssertTrue(card.waitForExistence(timeout: 30), "电脑终端裸敲 agy 发起的会话应自动同步出现在手机端首页在线卡片")
        saveShot("01-ios-agy-home-passive-tui", app: app)

        // 3. Tap into the live Terminal TUI session and verify Turn 1 assistant reply ("5555", distinct from user prompt "1234 + 4321") rendered on iPhone
        card.tap()
        let composer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 25), "点击首页在线卡片应进入 Antigravity CLI 实时聊天页")

        let fromTermPred = NSPredicate(format: "label CONTAINS %@", "5555")
        let fromTermElem = app.descendants(matching: .any).matching(fromTermPred).firstMatch
        XCTAssertTrue(fromTermElem.waitForExistence(timeout: 30), "在电脑终端 TUI 中进行的对话回复 5555 应实时同步到手机聊天页")
        XCTAssertTrue(waitChatIdle(app, timeout: 20), "首轮终端对话同步后应处于空闲态")
        saveShot("02-ios-agy-chat-from-terminal", app: app)

        // 4. Send Turn 2 from iPhone -> verify distinct assistant reply ("3825") AND turn completion ("空闲")
        composer.tap()
        Thread.sleep(forTimeInterval: 0.3)
        composer.typeText("2468 + 1357 等于多少？请只回复四位数字")
        Thread.sleep(forTimeInterval: 0.3)
        let sendBtn = app.buttons["发送消息"].firstMatch
        XCTAssertTrue(waitUntilEnabled(sendBtn, timeout: 10), "输入消息后发送按钮应可点击")
        sendBtn.tap()

        let toTermPred = NSPredicate(format: "label CONTAINS %@", "3825")
        let toTermElem = app.descendants(matching: .any).matching(toTermPred).firstMatch
        XCTAssertTrue(toTermElem.waitForExistence(timeout: 75), "手机端发送的消息助手回复 3825 应实时流式展示（并同步到打开的终端 TUI）")
        XCTAssertTrue(waitChatIdle(app, timeout: 30), "手机端第二轮回复完成后聊天顶栏应回到空闲状态")
        Thread.sleep(forTimeInterval: 0.6)
        saveShot("03-ios-agy-chat-phone-to-terminal", app: app)

        // 5. Return to Home -> Tap + (New Session) -> Select Antigravity CLI -> Launch new TUI session (opens real macOS Terminal.app window!)
        let backBtn = app.buttons["返回"].firstMatch
        XCTAssertTrue(backBtn.waitForExistence(timeout: 10), "聊天页顶栏应有返回按钮")
        backBtn.tap()
        XCTAssertTrue(newSession.waitForExistence(timeout: 15), "返回后应回到远控首页")
        newSession.tap()

        let draftAgy = app.buttons["draft-agent-agy"]
        XCTAssertTrue(draftAgy.waitForExistence(timeout: 15), "新建会话面板应包含 Antigravity CLI")
        XCTAssertTrue(waitUntilEnabled(draftAgy, timeout: 15), "Antigravity CLI 启动能力确认后应可点击")
        let selectDeadline = Date().addingTimeInterval(10)
        while !draftAgy.isSelected && Date() < selectDeadline {
            draftAgy.tap()
            Thread.sleep(forTimeInterval: 0.35)
        }
        XCTAssertTrue(draftAgy.isSelected, "应选中 Antigravity CLI")

        let draftDir = app.buttons["draft-directory"]
        XCTAssertTrue(draftDir.waitForExistence(timeout: 8))
        if (!expectedWorkDir.isEmpty && !draftDir.label.contains(expectedWorkDir)) || draftDir.label.contains("选择工作目录") {
            draftDir.tap()
            let pickDir = app.buttons["选择这个目录"]
            XCTAssertTrue(pickDir.waitForExistence(timeout: 10), "应打开远程工作目录选择器")
            if !expectedWorkDir.isEmpty {
                let pathField = app.textFields["session-directory-path"]
                if pathField.waitForExistence(timeout: 5) {
                    let currentVal = (pathField.value as? String) ?? ""
                    if currentVal != expectedWorkDir {
                        pathField.tap()
                        Thread.sleep(forTimeInterval: 0.35)
                        if (pathField.value(forKey: "hasKeyboardFocus") as? Bool) != true {
                            pathField.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.5)).tap()
                            Thread.sleep(forTimeInterval: 0.35)
                        }
                        if !currentVal.isEmpty && currentVal != "电脑路径" && currentVal != "电脑根目录" {
                            pathField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: currentVal.count + 8))
                        }
                        pathField.typeText(expectedWorkDir)
                        Thread.sleep(forTimeInterval: 0.25)
                        let jumpBtn = app.buttons["session-directory-jump"]
                        if jumpBtn.waitForExistence(timeout: 4) && jumpBtn.isEnabled {
                            jumpBtn.tap()
                        } else {
                            pathField.typeText("\n")
                        }
                    }
                }
            }
            XCTAssertTrue(waitUntilEnabled(pickDir, timeout: 12), "远程工作目录读取完成后应允许选择")
            pickDir.tap()
            XCTAssertTrue(pickDir.waitForNonExistence(timeout: 8))
        }

        let draftSend = app.buttons["draft-send"]
        XCTAssertTrue(waitUntilEnabled(draftSend, timeout: 15), "Antigravity CLI 配置加载完成后应允许创建会话")
        draftSend.tap()

        let newComposer = app.descendants(matching: .any)["chat-composer"].firstMatch
        XCTAssertTrue(newComposer.waitForExistence(timeout: 35), "手机端新建 Antigravity CLI 会话后应弹出电脑终端并进入聊天页")
        newComposer.tap()
        Thread.sleep(forTimeInterval: 0.3)
        newComposer.typeText("3333 + 4444 等于多少？请只回复四位数字")
        Thread.sleep(forTimeInterval: 0.3)
        let sendNewBtn = app.buttons["发送消息"].firstMatch
        XCTAssertTrue(waitUntilEnabled(sendNewBtn, timeout: 10))
        sendNewBtn.tap()

        let newWinPred = NSPredicate(format: "label CONTAINS %@", "7777")
        let newWinElem = app.descendants(matching: .any).matching(newWinPred).firstMatch
        XCTAssertTrue(newWinElem.waitForExistence(timeout: 75), "手机端新建会话的首轮助手回复 7777 应流式展示")
        XCTAssertTrue(waitChatIdle(app, timeout: 30), "新建会话回复完成后顶栏应回到空闲状态")
        Thread.sleep(forTimeInterval: 0.6)
        saveShot("04-ios-agy-phone-new-session-tui", app: app)

        // 6. Open Session Configuration -> verify Model, Thinking, Archive, Close Session -> Close Session from iPhone!
        let chatTitle = app.descendants(matching: .any)["chat-title"].firstMatch
        XCTAssertTrue(chatTitle.waitForExistence(timeout: 10))
        chatTitle.tap()

        let modelBtn = app.buttons["session-config-model"].firstMatch
        let archiveBtn = app.buttons["session-config-archive"].firstMatch
        let closeBtn = app.buttons["session-config-close"].firstMatch
        XCTAssertTrue(modelBtn.waitForExistence(timeout: 10), "会话配置面板应展示模型切换入口")
        XCTAssertTrue(archiveBtn.exists, "会话配置面板应展示归档会话入口")
        XCTAssertTrue(closeBtn.exists && closeBtn.isEnabled, "会话配置面板应展示可点击的关闭会话入口")
        saveShot("05-ios-agy-session-config", app: app)

        closeBtn.tap()
        let confirmClose = app.buttons["关闭会话"].firstMatch
        if confirmClose.waitForExistence(timeout: 2) && confirmClose.isHittable {
            confirmClose.tap()
        }
        XCTAssertTrue(newSession.waitForExistence(timeout: 20), "手机端关闭会话后应退出聊天页回到首页并同步关闭电脑端终端 TUI")
        saveShot("06-ios-agy-after-remote-close", app: app)
    }


    func testStageCoreLiveMacVisualAcceptance() throws {
        guard ProcessInfo.processInfo.environment["ORBIS_RUN_LIVE_STAGE_QA"] == "1" else {
            throw XCTSkip("Set TEST_RUNNER_ORBIS_RUN_LIVE_STAGE_QA=1 to run live Mac Stage Core visual QA.")
        }
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }

        let shotsPath = ProcessInfo.processInfo.environment["ORBIS_STAGE_LIVE_SHOTS_DIR"]
            ?? (NSTemporaryDirectory() + "orbis-stage-ux-shots")
        let outDir = URL(fileURLWithPath: shotsPath, isDirectory: true)
        try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
        func saveShot(_ name: String) {
            let png = XCUIScreen.main.screenshot().pngRepresentation
            try? png.write(to: outDir.appendingPathComponent("\(name).png"), options: .atomic)
        }

        let app = XCUIApplication()
        app.launchArguments = ["--preview-reset-design", "--preview-reduce-motion"]
        if let qrB64 = ProcessInfo.processInfo.environment["ORBIS_LIVE_PAIRING_QR_B64"], !qrB64.isEmpty {
            app.launchEnvironment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] = qrB64
        }
        app.launch()
        defer { app.terminate() }

        // 1. Pair with live Mac Host & enter Stage Core (Safari benchmark webpage is frontmost on Mac)
        let remotePred = NSPredicate(
            format: "identifier CONTAINS %@ OR label IN %@",
            "remote-desktop",
            ["远程桌面", "Remote Desktop"]
        )
        let deadline = Date().addingTimeInterval(30)
        var entered = false
        while Date() < deadline {
            let btn = app.buttons.matching(remotePred).firstMatch
            if btn.exists && btn.isHittable && btn.isEnabled {
                btn.tap()
                entered = true
                break
            }
            Thread.sleep(forTimeInterval: 0.35)
        }
        XCTAssertTrue(entered, "配对后应找到并点击远程桌面入口")

        let appPill = app.buttons["stage-app-pill"].firstMatch
        XCTAssertTrue(appPill.waitForExistence(timeout: 18), "竖屏进入 Stage Core 后应展示底栏应用胶囊")
        Thread.sleep(forTimeInterval: 3.4)
        saveShot("01-safari-direct-entry")

        // Ensure Safari benchmark page is active (if another window was frontmost, switch to Safari via Launcher)
        if !(appPill.label.localizedCaseInsensitiveContains("Safari")) {
            appPill.tap()
            Thread.sleep(forTimeInterval: 1.0)
            let safariCard = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "Safari")).firstMatch
            if safariCard.waitForExistence(timeout: 3) && safariCard.isHittable {
                safariCard.tap()
                Thread.sleep(forTimeInterval: 1.4)
                saveShot("01-safari-direct-entry")
            } else {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.91, dy: 0.11)).tap()
                Thread.sleep(forTimeInterval: 0.6)
            }
        }

        // 2. Direct-Touch 1st-Tap Accuracy: single-tap the green CTA button on the real Safari webpage
        // Use dx=0.70, dy=0.38 so it hits the full-width CTA button whether Safari's left sidebar is open or collapsed.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.70, dy: 0.38)).tap()
        Thread.sleep(forTimeInterval: 0.9)
        saveShot("02-safari-1st-tap-detail-opened")

        // 3. Direct-Touch 1-Finger Natural Scroll: single-finger upward swipe scrolls webpage without blue text selection
        let swipeStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.70, dy: 0.74))
        let swipeEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.70, dy: 0.22))
        swipeStart.press(forDuration: 0.02, thenDragTo: swipeEnd, withVelocity: .fast, thenHoldForDuration: 0.0)
        Thread.sleep(forTimeInterval: 1.1)
        saveShot("03-safari-1finger-natural-scroll")

        // 4. Switch to Finder (`tmp`) & invoke real App Menu "新建访达窗口" -> verify new window auto-adopts onto Stage!
        appPill.tap()
        Thread.sleep(forTimeInterval: 1.1)
        let finderCard = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@ OR label CONTAINS[c] %@", "tmp", "访达", "Finder")
        ).firstMatch
        if finderCard.waitForExistence(timeout: 3) && finderCard.isHittable {
            finderCard.tap()
            Thread.sleep(forTimeInterval: 1.2)
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.91, dy: 0.11)).tap()
            Thread.sleep(forTimeInterval: 0.6)
        }

        let menuBtn = app.buttons["应用菜单"].firstMatch
        XCTAssertTrue(menuBtn.waitForExistence(timeout: 5), "底栏应出现原生应用菜单按钮")
        menuBtn.tap()
        let searchField = app.textFields["stage-menu-search"].firstMatch
        XCTAssertTrue(searchField.waitForExistence(timeout: 6), "点击应用菜单后应弹出菜单面板")
        searchField.tap()
        searchField.typeText("xinjianfangda")
        Thread.sleep(forTimeInterval: 0.9)
        let newFinderWinRow = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS[c] %@", "新建访达窗口", "New Finder Window")
        ).firstMatch
        if newFinderWinRow.waitForExistence(timeout: 3) && newFinderWinRow.isHittable {
            newFinderWinRow.tap()
            Thread.sleep(forTimeInterval: 1.6)
            saveShot("04-finder-menu-new-window-opened")
        } else {
            app.swipeDown(velocity: .fast)
            Thread.sleep(forTimeInterval: 0.6)
        }

        // 5. Stationary Long-Press Right-Click Context Menu on Finder
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.56, dy: 0.52)).press(forDuration: 0.62)
        Thread.sleep(forTimeInterval: 0.9)
        saveShot("05-finder-longpress-context-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.14, dy: 0.14)).tap()
        Thread.sleep(forTimeInterval: 0.4)

        // 6. Switch to TextEdit -> open iOS soft keyboard -> verify imePanY local avoidance & CJK text commit
        appPill.tap()
        Thread.sleep(forTimeInterval: 1.1)
        let tePred = NSPredicate(
            format: "label CONTAINS[c] %@ OR label CONTAINS %@ OR label CONTAINS[c] %@",
            "stage-feel-bench",
            "文本编辑",
            "TextEdit"
        )
        let teBtn = app.buttons.matching(tePred).firstMatch
        if teBtn.waitForExistence(timeout: 3) && teBtn.isHittable {
            teBtn.tap()
            Thread.sleep(forTimeInterval: 1.2)
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.91, dy: 0.11)).tap()
            Thread.sleep(forTimeInterval: 0.6)
        }
        // Tap inside TextEdit document body and pop up soft keyboard
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.48, dy: 0.36)).tap()
        Thread.sleep(forTimeInterval: 0.5)
        let kbBtn = app.buttons["键盘"].firstMatch
        if kbBtn.waitForExistence(timeout: 3) && kbBtn.isHittable {
            kbBtn.tap()
            Thread.sleep(forTimeInterval: 0.9)
            app.typeText("Stage顺滑跟手OK!")
            Thread.sleep(forTimeInterval: 0.9)
            saveShot("06-textedit-keyboard-ime-cjk")
            let hideKb = app.buttons["stage-keyboard-dismiss"].firstMatch
            if hideKb.waitForExistence(timeout: 3) && hideKb.isHittable {
                hideKb.tap()
            }
            Thread.sleep(forTimeInterval: 0.6)
        }

        // 7. Open More sheet -> verify Direct-Touch default, switch to Trackpad -> verify centered I-Beam cursor (NOT pinned to x=0!)
        let moreBtn = app.buttons["更多操作"].firstMatch
        if !moreBtn.isHittable {
            // If keyboard is still open, tap top-right keyboard dismiss key on modifier row
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.57)).tap()
            Thread.sleep(forTimeInterval: 0.7)
        }
        if moreBtn.waitForExistence(timeout: 4) && moreBtn.isHittable {
            moreBtn.tap()
            Thread.sleep(forTimeInterval: 0.8)
            saveShot("07a-more-default-direct-touch")
            let trackpadSeg = app.buttons["玻璃触控板"].firstMatch
            if trackpadSeg.waitForExistence(timeout: 3) {
                trackpadSeg.tap()
                Thread.sleep(forTimeInterval: 0.4)
            }
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
            Thread.sleep(forTimeInterval: 0.6)
            if app.buttons["关闭会话"].exists {
                app.swipeDown(velocity: .fast)
                Thread.sleep(forTimeInterval: 0.6)
            }
        }
        // Small trackpad glide near center of TextEdit text body to confirm centered cursor + I-Beam shape
        let c1 = app.coordinate(withNormalizedOffset: CGVector(dx: 0.52, dy: 0.46))
        let c2 = app.coordinate(withNormalizedOffset: CGVector(dx: 0.46, dy: 0.34))
        c1.press(forDuration: 0.04, thenDragTo: c2, withVelocity: .slow, thenHoldForDuration: 0.08)
        Thread.sleep(forTimeInterval: 0.7)
        saveShot("07b-trackpad-centered-ibeam")

        // 8. Stage <-> Chat (`切到对话` <-> `切回桌面`) instant round-trip & pill placement check
        let toChatBtn = app.buttons["切到对话"].firstMatch
        if toChatBtn.waitForExistence(timeout: 4) && toChatBtn.isHittable {
            toChatBtn.tap()
            Thread.sleep(forTimeInterval: 0.9)
            saveShot("08a-chat-return-desktop-pill")
            let returnPill = app.buttons["stage-return-desktop-pill"].firstMatch
            XCTAssertTrue(returnPill.waitForExistence(timeout: 4), "切换到对话后应显示不遮挡输入框的切回桌面胶囊")
            returnPill.tap()
            Thread.sleep(forTimeInterval: 0.8)
            saveShot("08b-instant-return-stage")
        }

        // 9. Rotate to Landscape -> verify 100% edge-to-edge full-bleed + right floating glass rail
        XCUIDevice.shared.orientation = .landscapeLeft
        Thread.sleep(forTimeInterval: 2.0)
        saveShot("09-landscape-fullbleed")
        XCUIDevice.shared.orientation = .portrait
        Thread.sleep(forTimeInterval: 1.1)

        // 10. Clean disconnect so StageLedger WAL restores all Mac windows
        if moreBtn.waitForExistence(timeout: 4) && moreBtn.isHittable {
            moreBtn.tap()
            let disconnectBtn = app.buttons["关闭会话"].firstMatch
            if disconnectBtn.waitForExistence(timeout: 3) {
                disconnectBtn.tap()
                Thread.sleep(forTimeInterval: 1.0)
            }
        }
    }
}
