#include <QDateTime>
#include "../HostController.h"
#include "../NeuSurface.h"
#include <QApplication>
#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQmlError>
#include <QQuickItem>
#include <QQuickStyle>
#include <QQuickWindow>
#include <QSettings>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QtTest>

namespace {
QQuickItem *findVisualItem(QQuickItem *root, const QString &name) {
    if (!root) return nullptr;
    if (root->objectName() == name) return root;
    for (auto *child : root->childItems()) {
        if (auto *match = findVisualItem(child, name)) return match;
    }
    return nullptr;
}
}

class OrbisBotDesktopTest : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        qputenv("ORBIS_NO_KEYCHAIN", "1");
        QQuickStyle::setStyle("Basic");
        QQuickWindow::setGraphicsApi(QSGRendererInterface::Software);
        qmlRegisterType<NeuSurface>("Orbis.Host", 1, 0, "NeuSurface");
    }

    void botPaneInteractsWithLiveDesktopBridgeAndRendersCleanly() {
        const QString nodeBin = QStandardPaths::findExecutable("node");
        QVERIFY2(!nodeBin.isEmpty(), "node executable must be on PATH");

        QString runtimeRoot = qEnvironmentVariable("ORBIS_RUNTIME_ROOT_OVERRIDE");
        if (runtimeRoot.isEmpty()) runtimeRoot = qEnvironmentVariable("ORBIS_WORKTREE_ROOT");
#ifdef ORBIS_DEFAULT_WORKTREE_ROOT
        if (runtimeRoot.isEmpty()) runtimeRoot = QStringLiteral(ORBIS_DEFAULT_WORKTREE_ROOT);
#endif
        QVERIFY2(!runtimeRoot.isEmpty() && QFile::exists(runtimeRoot + "/packages/host/dist/desktop-bridge.js"),
                 "ORBIS_WORKTREE_ROOT must point to built worktree");

        const QString shotDir = qEnvironmentVariable("ORBIS_BOT_SCREENSHOT_DIR");
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);

        // Cold start through the real BotManager vault, without network access or user credentials.
        {
            const QString vault = stateDir + "/connector-vault/default";
            QVERIFY(QDir().mkpath(vault));
            QFile file(vault + "/connectors.json");
            QVERIFY(file.open(QIODevice::WriteOnly));
            file.write(R"JSON({"connectors":[{"id":"cold-qq","enabled":false,"label":"QQ 邮箱",
                "config":{"kind":"email","preset":"qq","address":"cold@qq.com"}}]})JSON");
        }

        {
            QSettings appearance(dataDir + "/appearance.ini", QSettings::IniFormat);
            appearance.beginGroup("Appearance");
            appearance.setValue("material", "mist");
            appearance.setValue("mode", "light");
            appearance.endGroup();
        }

        HostController controller(runtimeRoot, dataDir, stateDir, dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_settings.setValue("runHost", false);
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_qa_bot";

        QQmlApplicationEngine engine;
        QList<QQmlError> qmlWarnings;
        QObject::connect(&engine, &QQmlApplicationEngine::warnings, &engine, [&qmlWarnings](const QList<QQmlError> &w) {
            qmlWarnings.append(w);
        });
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());

        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1180, 860);
        QVERIFY(QTest::qWaitForWindowExposed(window));

        // Wait for REAL desktop-bridge.js + BotManager initialization
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 15000);

        // Verify sharedWorkspacePane / page-button-workspace no longer exists in Desktop UI
        QVERIFY2(findVisualItem(window->contentItem(), "sharedWorkspacePane") == nullptr, "sharedWorkspacePane must be removed");
        QTest::qWait(250);
        if (!shotDir.isEmpty()) {
            QDir().mkpath(shotDir);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-01-overview-no-workspace-tab.png"));
        }

        // Verify empty {} snapshot guard does NOT overwrite valid BotManager snapshot
        const int initialRev = controller.hostBot().value("revision", -1).toInt();
        QVERIFY2(initialRev >= 0, "Initial hostBot snapshot should arrive from real BotManager on initialize");
        controller.applyHostBot(QJsonObject{});
        QCOMPARE(controller.hostBot().value("revision", -1).toInt(), initialRev);

        // Click sidebar button for page 7 ("总管")
        auto *botNavBtn = findVisualItem(window->contentItem(), "page-button-7");
        QVERIFY2(botNavBtn && botNavBtn->isVisible(), "Sidebar button page-button-7 ('总管') must be visible");
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          botNavBtn->mapToScene(botNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 7);

        auto *botPane = findVisualItem(window->contentItem(), "orbisBotPane");
        QTRY_VERIFY_WITH_TIMEOUT(botPane && botPane->isVisible(), 5000);
        QTRY_VERIFY_WITH_TIMEOUT(botPane->property("loadedRevision").toInt() >= 0 && !controller.busy(), 10000);

        QTRY_COMPARE(controller.hostBot().value("connectors").toList().size(), 1);
        QTRY_VERIFY(findVisualItem(botPane, "connectorAccount_cold-qq"));
        QCOMPARE(findVisualItem(botPane, "connectorAccount_cold-qq")->property("text").toString(), QString("cold@qq.com"));

        auto *headerCard = findVisualItem(botPane, "botHeaderCard");
        auto *dispatchCard = findVisualItem(botPane, "botDispatchCard");
        QVERIFY(headerCard && dispatchCard);
        QVERIFY2(headerCard->height() >= 60 && dispatchCard->height() >= 140,
                 qPrintable(QString("Cards collapsed! header=%1 dispatch=%2").arg(headerCard->height()).arg(dispatchCard->height())));

        // 1. Verify Bot pane is a clean single-screen v2 workbench (no legacy CLI selector, no secondary tabs, no KPI cards)
        QVERIFY2(findVisualItem(botPane, "botTabBar") == nullptr, "botTabBar must be removed");
        QVERIFY2(findVisualItem(botPane, "botTab_config") == nullptr, "botTab_config must be removed");
        QVERIFY2(findVisualItem(botPane, "botTab_docs") == nullptr, "botTab_docs must be removed");
        QVERIFY2(findVisualItem(botPane, "botConfigCard") == nullptr, "botConfigCard must be removed");
        QVERIFY2(findVisualItem(botPane, "botMetric_running") == nullptr, "redundant KPI cards must be removed");
        QVERIFY2(findVisualItem(botPane, "botAgentDropdownBtn") == nullptr, "legacy CLI carrier dropdown must be removed in v2");
        QVERIFY2(findVisualItem(window->contentItem(), "botSpawn_headless") == nullptr, "spawnMode UI must be removed");
        QVERIFY2(findVisualItem(window->contentItem(), "toggleBotAutoTidyBtn") == nullptr, "autoTidyUp UI must be removed");

        QVERIFY2(!controller.hostBot().contains("spawnMode") && !controller.hostBot().contains("agentKind"), "v1 spawnMode and agentKind must be absent from hostBot snapshot");
        QCOMPARE(controller.hostBot().value("autoTidyUp").toBool(), true);

        QVERIFY2(findVisualItem(headerCard, "refreshBotBtn") == nullptr, "refreshBotBtn must be removed from Bot header");
        QVERIFY2(findVisualItem(headerCard, "openBotProvidersBtn") == nullptr, "openBotProvidersBtn must be removed from Bot header");
        QVERIFY2(findVisualItem(headerCard, "openBotDirBtn") == nullptr, "openBotDirBtn must not sit on Bot header");
        QVERIFY2(findVisualItem(headerCard, "deleteBotBtn") == nullptr, "deleteBotBtn must not sit on Bot header");
        auto *openDocsOnBotBtn = findVisualItem(botPane, "openBotDocsBtn");
        auto *openSettingsOnBotBtn = findVisualItem(botPane, "openBotSettingsBtn");
        QVERIFY2(openDocsOnBotBtn && openDocsOnBotBtn->isVisible(), "Per-bot SOUL.md / MEMORY.md pill must be on Bot header");
        QVERIFY2(openSettingsOnBotBtn && openSettingsOnBotBtn->isVisible(), "Per-bot settings gear button must be on Bot header");

        // 2. Switch to Settings page (page 3): verify per-bot items are NOT on Host Settings page
        auto *settingsNavBtn = findVisualItem(window->contentItem(), "page-button-3");
        QVERIFY2(settingsNavBtn && settingsNavBtn->isVisible(), "Sidebar button page-button-3 ('设置') must be visible");
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          settingsNavBtn->mapToScene(settingsNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 3);
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 10000);

        QVERIFY2(findVisualItem(window->contentItem(), "openBotDocsBtn") == nullptr,
                 "Per-bot SOUL/MEMORY button must not appear on Host Settings page");
        QVERIFY2(findVisualItem(window->contentItem(), "toggleBotDelegationBtn") == nullptr,
                 "Per-bot delegation switch must not appear on Host Settings page");
        QVERIFY2(findVisualItem(window->contentItem(), "toggleBotLookAroundBtn") == nullptr,
                 "Per-bot look-around switch must not appear on Host Settings page");

        // Verify Gemini MCP is a first-level sidebar entry (page 9) and not duplicated in Settings (page 3)
        auto *geminiNavBtn = findVisualItem(window->contentItem(), "page-button-9");
        QVERIFY2(geminiNavBtn && geminiNavBtn->isVisible(), "Sidebar button page-button-9 ('Gemini MCP') must be visible");
        auto *geminiToggleOnSettings = findVisualItem(window->contentItem(), "toggleGeminiMcpBtn");
        QVERIFY2(!geminiToggleOnSettings || !geminiToggleOnSettings->isVisible(),
                 "Gemini MCP toggle must not be visible on Settings page");

        // 1c. Verify Settings (3) and Diagnostics (4) are not flattened into the main sidebar list,
        // while Gemini MCP (9) is in sidebarPageOrder alongside Overview/Devices/Agent,
        // and Diagnostics is reachable one level deeper from Settings with a back button returning to Settings.
        const QVariantList sidebarOrder = window->property("sidebarPageOrder").toList();
        QVERIFY2(!sidebarOrder.contains(QVariant(3)) && !sidebarOrder.contains(QVariant(4)),
                 "Settings (3) and Diagnostics (4) must not be flattened in sidebarPageOrder");
        QVERIFY2(sidebarOrder.contains(QVariant(9)),
                 "Gemini MCP (9) must be in first-level sidebarPageOrder");
        auto *diagEntryBtn = findVisualItem(window->contentItem(), "page-button-4");
        QVERIFY2(diagEntryBtn && diagEntryBtn->isVisible(), "Diagnostics entry button inside Settings must be visible");
        QVERIFY(QMetaObject::invokeMethod(diagEntryBtn, "clicked"));
        QTRY_COMPARE(window->property("page").toInt(), 4);
        QVERIFY2(settingsNavBtn->property("active").toBool(), "Footer settings button should stay active on Diagnostics sub-page");
        auto *diagBackBtn = findVisualItem(window->contentItem(), "diagnosticsBackButton");
        QVERIFY2(diagBackBtn && diagBackBtn->isVisible(), "Back button to Settings must be visible on Diagnostics page");
        QVERIFY(QMetaObject::invokeMethod(diagBackBtn, "clicked"));
        QTRY_COMPARE(window->property("page").toInt(), 3);

        // Navigate to top-level Gemini MCP page (page 9) and verify toggle switch, live bridge round-trip, URL display & copy feedback
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          geminiNavBtn->mapToScene(geminiNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 9);
        QVERIFY2(geminiNavBtn->property("navSelected").toBool(), "Gemini MCP sidebar button should be selected on page 9");
        auto *geminiToggleBtn = findVisualItem(window->contentItem(), "toggleGeminiMcpBtn");
        auto *geminiUrlField = findVisualItem(window->contentItem(), "geminiMcpUrlField");
        auto *geminiCopyBtn = findVisualItem(window->contentItem(), "copyGeminiMcpUrlBtn");
        QVERIFY2(geminiToggleBtn && geminiToggleBtn->isVisible(), "Gemini MCP toggle switch must be visible on page 9");
        QVERIFY(geminiUrlField && !geminiUrlField->isVisible());
        auto *adminToggle = findVisualItem(window->contentItem(), "toggleGeminiMcpAdminBtn");
        auto *adminLabel = findVisualItem(window->contentItem(), "geminiMcpAdminStatus");
        auto *standardBtn = findVisualItem(window->contentItem(), "geminiMcpUseStandardBtn");
        auto *orchestrationToggle = findVisualItem(window->contentItem(), "toggleGeminiMcpAgentOrchestrationBtn");
        auto *orchestrationLabel = findVisualItem(window->contentItem(), "geminiMcpAgentOrchestrationStatus");
        QVERIFY(adminToggle && adminToggle->isVisible() && !adminToggle->isEnabled());
        QVERIFY(adminLabel && adminLabel->property("text").toString().contains("未开启"));
        QVERIFY(standardBtn && !standardBtn->isVisible());
        QVERIFY2(orchestrationToggle && orchestrationToggle->isVisible() && orchestrationToggle->isEnabled(),
                 "Gemini MCP Agent orchestration toggle must be visible and interactive even before tunnel enablement");
        QVERIFY(!controller.geminiMcpAgentOrchestrationEnabled());
        QVERIFY(!orchestrationToggle->property("powered").toBool());
        QVERIFY(orchestrationLabel && orchestrationLabel->property("text").toString().contains("未开启"));
        QVERIFY(QMetaObject::invokeMethod(orchestrationToggle, "clicked"));
        QTRY_VERIFY(controller.geminiMcpAgentOrchestrationEnabled() && !controller.busy());
        QVERIFY(orchestrationToggle->property("powered").toBool());
        QVERIFY(orchestrationLabel->property("text").toString().contains("已开启"));
        QVERIFY(controller.m_settings.value("geminiMcpAgentOrchestrationEnabled").toBool());
        QVERIFY(QMetaObject::invokeMethod(orchestrationToggle, "clicked"));
        QTRY_VERIFY(!controller.geminiMcpAgentOrchestrationEnabled() && !controller.busy());
        QVERIFY(!orchestrationToggle->property("powered").toBool());
        QVERIFY(orchestrationLabel->property("text").toString().contains("未开启"));
        QVERIFY(!controller.m_settings.value("geminiMcpAgentOrchestrationEnabled").toBool());
        QVERIFY(!controller.geminiMcpAdminEnabled());
        QCOMPARE(controller.geminiMcpAdminState(), QString("off"));
        QCOMPARE(controller.geminiMcpEnabled(), false);
        QVERIFY(QMetaObject::invokeMethod(geminiToggleBtn, "clicked"));
        QTRY_COMPARE(controller.geminiMcpEnabled(), true);
        QTRY_VERIFY_WITH_TIMEOUT(controller.geminiMcpState() == QString("error") && !controller.busy(), 10000);
        QVERIFY(controller.geminiMcpError().contains("Relay"));
        const QString sampleEndpoint = QStringLiteral("https://u-8f3k2a9b10.mcp.orbis.test/mcp");
        const qint64 nowMs = QDateTime::currentMSecsSinceEpoch();
        controller.receiveLine(QJsonObject{
            {"event", "geminiMcp"},
            {"status", QJsonObject{
                {"enabled", true},
                {"state", "ready"},
                {"hostname", "u-8f3k2a9b10.mcp.orbis.test"},
                {"endpointUrl", sampleEndpoint},
                {"error", ""},
                {"authorizedClients", 2},
                {"clients", QJsonArray{
                    QJsonObject{
                        {"id", "client-gemini-web"},
                        {"name", "Gemini Web"},
                        {"redirectHost", "oauth-redirect.googleusercontent.com"},
                        {"authorizedAt", nowMs - 3600000},
                        {"lastUsedAt", nowMs - 120000}
                    },
                    QJsonObject{
                        {"id", "client-gemini-mobile"},
                        {"name", "Gemini Mobile"},
                        {"redirectHost", "oauth-redirect.googleusercontent.com"},
                        {"authorizedAt", nowMs - 86400000}
                    }
                }}
            }}
        });
        QTRY_VERIFY(geminiUrlField->isVisible() && geminiCopyBtn && geminiCopyBtn->isVisible());
        QCOMPARE(geminiUrlField->property("text").toString(), sampleEndpoint);
        auto *clientRow1 = findVisualItem(window->contentItem(), "geminiMcpClientRow-client-gemini-web");
        auto *clientRow2 = findVisualItem(window->contentItem(), "geminiMcpClientRow-client-gemini-mobile");
        auto *revokeClient1Btn = findVisualItem(window->contentItem(), "revokeGeminiMcpClientBtn-client-gemini-web");
        QTRY_VERIFY2(clientRow1 && clientRow1->isVisible(), "First authorized Gemini MCP client row must be visible");
        QTRY_VERIFY2(clientRow2 && clientRow2->isVisible(), "Second authorized Gemini MCP client row must be visible");
        QVERIFY2(revokeClient1Btn && revokeClient1Btn->isVisible(), "Per-client revoke button must be visible");
        QVERIFY(QMetaObject::invokeMethod(geminiCopyBtn, "clicked"));
        QCOMPARE(controller.message(), QString("Gemini MCP 地址已复制"));
        if (!shotDir.isEmpty()) {
            QDir().mkpath(shotDir);
            QTest::qWait(120);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-gemini-mcp.png"));
        }
        // Never request actual system authorization in the desktop regression. Replay status events
        // from a synthetic worker; the live bridge only receives cancel and standard-mode requests.
        const auto adminEvent = [&](const QString &state, bool elevated, const QString &error = {}) {
            controller.receiveLine({{"event", "geminiMcp"}, {"status", QJsonObject{
                {"enabled", true}, {"state", "ready"}, {"endpointUrl", sampleEndpoint},
                {"adminState", state}, {"elevated", elevated}, {"adminError", error}, {"authorizedClients", 2}
            }}});
        };
        adminEvent("off", false);
        QTRY_VERIFY2(adminToggle->isEnabled(),
                     qPrintable(QString("adminToggle disabled: bridgeReady=%1 busy=%2 enabled=%3 adminState=%4 state=%5")
                                    .arg(controller.bridgeReady())
                                    .arg(controller.busy())
                                    .arg(controller.geminiMcpEnabled())
                                    .arg(controller.geminiMcpAdminState(), controller.geminiMcpState())));
        controller.m_geminiMcpAdminRequested = true;
        adminEvent("requesting", false);
        QVERIFY(!adminToggle->property("powered").toBool());
        QVERIFY(adminLabel->property("text").toString().contains("正在请求"));
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          adminToggle->mapToScene(adminToggle->boundingRect().center()).toPoint());
        QTRY_VERIFY(controller.geminiMcpAdminState() == QString("error") && !controller.busy());
        adminEvent("active", true); // The user cancelled before this grant reached Qt.
        QCOMPARE(controller.geminiMcpAdminState(), QString("error"));
        QVERIFY(!adminToggle->property("powered").toBool());
        QVERIFY(adminLabel->property("text").toString().contains("普通权限"));
        QVERIFY(adminLabel->property("text").toString().contains("已取消"));
        QVERIFY(standardBtn->isVisible());
        QVERIFY(!controller.m_settings.value("geminiMcpAdminEnabled", false).toBool());
        QVERIFY(QMetaObject::invokeMethod(standardBtn, "clicked"));
        QTRY_VERIFY(controller.geminiMcpAdminState() == QString("off") && !controller.busy());
        controller.m_geminiMcpAdminRequested = true;
        adminEvent("active", true);
        QCOMPARE(controller.geminiMcpAuthorizedClients(), 2);
        QVERIFY(adminToggle->property("powered").toBool());
        QVERIFY(adminLabel->property("text").toString().contains("已开启"));
        QVERIFY(controller.m_settings.value("geminiMcpAdminEnabled").toBool());
        adminEvent("reauthorize", false);
        QVERIFY(!adminToggle->property("powered").toBool());
        QVERIFY(adminLabel->property("text").toString().contains("重新授权"));
        QVERIFY(controller.m_settings.value("geminiMcpAdminEnabled").toBool());
        QVERIFY(QMetaObject::invokeMethod(standardBtn, "clicked"));
        QTRY_VERIFY(controller.geminiMcpAdminState() == QString("off") && !controller.busy());
        QVERIFY(!controller.m_settings.value("geminiMcpAdminEnabled").toBool());
        adminEvent("active", true);
        QCOMPARE(controller.geminiMcpAdminState(), QString("off"));
        QVERIFY(!controller.m_settings.value("geminiMcpAdminEnabled").toBool());
        controller.m_geminiMcpAdminRequested = true;
        adminEvent("active", true);
        QVERIFY(QMetaObject::invokeMethod(adminToggle, "clicked"));
        adminEvent("active", true);
        QVERIFY(!controller.m_settings.value("geminiMcpAdminEnabled").toBool());
        QTRY_VERIFY(controller.geminiMcpAdminState() == QString("off") && !controller.busy());
        adminEvent("active", true);
        QVERIFY(!controller.geminiMcpAdminEnabled());
        QVERIFY(!controller.m_settings.value("geminiMcpAdminEnabled").toBool());
        controller.m_geminiMcpAdminRequested = true;
        adminEvent("active", true);
        QVERIFY(QMetaObject::invokeMethod(geminiToggleBtn, "clicked"));
        QTRY_COMPARE(controller.geminiMcpEnabled(), false);
        QTRY_VERIFY(!controller.geminiMcpAdminEnabled());
        QVERIFY(!controller.m_settings.value("geminiMcpAdminEnabled").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(controller.geminiMcpState() == QString("off") && !controller.busy(), 10000);
        QTRY_VERIFY(!geminiUrlField->isVisible());

        // Exercise Gemini MCP Agent Orchestration UI surfaces (live task panel on page 9, sidebar lighting when built-in Bot is OFF,
        // workbench "Gemini MCP" micro-badge, and one-click session preview jump to page 7)
        controller.clearMessage();
        window->resize(1280, 1040);
        QTest::qWait(80);
        const auto saveMcpShot = [&](const QString &fileName) {
            if (shotDir.isEmpty()) return;
            QDir().mkpath(shotDir);
            QTest::qWait(180);
            QVERIFY2(window->grabWindow().save(shotDir + "/" + fileName),
                     qPrintable("Failed to save MCP UI screenshot: " + fileName));
        };
        auto *orchCard = findVisualItem(window->contentItem(), "geminiMcpOrchestrationCard");
        auto *orchSummaryText = findVisualItem(window->contentItem(), "geminiMcpOrchestrationSummaryText");
        auto *orchEmpty = findVisualItem(window->contentItem(), "geminiMcpOrchestrationEmpty");
        QVERIFY(orchCard && !orchCard->isVisible());
        saveMcpShot(QStringLiteral("mcp-01-page-toggle-off.png"));

        QVERIFY(QMetaObject::invokeMethod(orchestrationToggle, "clicked"));
        QTRY_VERIFY(controller.geminiMcpAgentOrchestrationEnabled() && !controller.busy());
        QTRY_VERIFY(orchCard->isVisible() && orchEmpty && orchEmpty->isVisible());
        QVERIFY(orchSummaryText);
        QCOMPARE(orchSummaryText->property("text").toString(), QStringLiteral("等待派工"));
        controller.m_settings.setValue("geminiMcpEnabled", true);
        controller.receiveLine(QJsonObject{
            {"event", "geminiMcp"},
            {"status", QJsonObject{
                {"enabled", true},
                {"state", "ready"},
                {"hostname", "u-8f3k2a9b10.mcp.orbis.test"},
                {"endpointUrl", sampleEndpoint},
                {"error", ""},
                {"agentOrchestrationEnabled", true},
                {"authorizedClients", 1},
                {"clients", QJsonArray{
                    QJsonObject{
                        {"id", "client-gemini-web"},
                        {"name", "Gemini Web"},
                        {"redirectHost", "oauth-redirect.googleusercontent.com"},
                        {"authorizedAt", nowMs - 3600000},
                        {"lastUsedAt", nowMs - 15000}
                    }
                }}
            }}
        });
        QTRY_VERIFY(geminiUrlField->isVisible());
        saveMcpShot(QStringLiteral("mcp-02-page-toggle-on-empty.png"));

        const QJsonObject savedBotBeforeMcpUi = QJsonObject::fromVariantMap(controller.hostBot());
        const int savedBotRev = savedBotBeforeMcpUi.value("revision").toInt(0);
        QJsonObject mcpDisabledBotSnap = savedBotBeforeMcpUi;
        mcpDisabledBotSnap.insert("revision", savedBotRev + 50);
        mcpDisabledBotSnap.insert("enabled", false);
        mcpDisabledBotSnap.insert("status", QStringLiteral("needs_you"));
        mcpDisabledBotSnap.insert("runningCount", 1);
        mcpDisabledBotSnap.insert("needsYouCount", 1);
        mcpDisabledBotSnap.insert("collabGroups", QJsonArray{
            QJsonObject{
                {"groupId", "cg-mcp-auth"},
                {"title", "认证模块重构与独立安全审查"},
                {"mode", "review_loop"},
                {"status", "running"},
                {"repoPath", "/repo/orbis"},
                {"maxRounds", 2},
                {"currentRound", 1},
                {"createdAt", nowMs - 25000},
                {"updatedAt", nowMs - 1000},
                {"nodes", QJsonArray{
                    QJsonObject{
                        {"nodeId", "dispatch:mcp-task-1"},
                        {"itemId", "mcp-task-1"},
                        {"title", "隔离工作树重构认证模块"},
                        {"role", "implementer"},
                        {"agentKind", "codex"},
                        {"status", "running"},
                        {"layer", 0},
                        {"dependsOn", QJsonArray{}},
                        {"joinMode", "all"},
                        {"branch", "mcp/auth-refactor"},
                        {"round", 1},
                        {"diffAdditions", 42},
                        {"diffDeletions", 7},
                        {"updatedAt", nowMs - 1000}
                    },
                    QJsonObject{
                        {"nodeId", "dispatch:mcp-task-3"},
                        {"itemId", "mcp-task-3"},
                        {"title", "只读审查 Token 边界与权限回归"},
                        {"role", "reviewer"},
                        {"agentKind", "pi"},
                        {"status", "completed"},
                        {"layer", 1},
                        {"dependsOn", QJsonArray{"dispatch:mcp-task-1"}},
                        {"joinMode", "all"},
                        {"branch", "mcp/auth-refactor"},
                        {"round", 1},
                        {"summary", "权限边界与 7 个 agent_* MCP Schema 审查通过"},
                        {"diffAdditions", 18},
                        {"diffDeletions", 2},
                        {"updatedAt", nowMs - 500}
                    }
                }},
                {"edges", QJsonArray{
                    QJsonObject{
                        {"fromNodeId", "dispatch:mcp-task-1"},
                        {"toNodeId", "dispatch:mcp-task-3"},
                        {"kind", "depends_on"},
                        {"active", true}
                    }
                }}
            }
        });
        mcpDisabledBotSnap.insert("items", QJsonArray{
            QJsonObject{
                {"id", "mcp-task-2"},
                {"title", "迁移策略文件原子权限校验"},
                {"repoPath", "/repo/orbis"},
                {"cwd", "/repo/wt/mcp-task-2"},
                {"branch", "mcp/policy-perm"},
                {"agentKind", "claude"},
                {"sessionId", "s-mcp-2"},
                {"runtimeId", "claude:s-mcp-2"},
                {"status", "needs_you"},
                {"origin", "dispatched"},
                {"orchestrator", "gemini_mcp"},
                {"round", 1},
                {"pendingPrompt", "请求在隔离工作树运行 Vitest 权限用例"},
                {"diffAdditions", 64},
                {"diffDeletions", 9},
                {"pendingAction", QJsonObject{
                    {"requestId", "req-mcp-2"},
                    {"kind", "approval"},
                    {"title", "允许执行 Vitest 权限回归测试"},
                    {"prompt", "请求在隔离工作树执行单测校验 0600 策略文件原子写入"},
                    {"commandPreview", "npx vitest run packages/host/src/gemini-mcp/agent-orchestration.test.ts"},
                    {"options", QJsonArray{
                        QJsonObject{{"id", "approve_once"}, {"label", "批准一次"}, {"tone", "primary"}},
                        QJsonObject{{"id", "reject"}, {"label", "驳回"}, {"tone", "danger"}}
                    }}
                }},
                {"createdAt", nowMs - 20000},
                {"updatedAt", nowMs - 500}
            },
            QJsonObject{
                {"id", "mcp-task-1"},
                {"title", "隔离工作树重构认证模块"},
                {"repoPath", "/repo/orbis"},
                {"cwd", "/repo/wt/mcp-task-1"},
                {"branch", "mcp/auth-refactor"},
                {"agentKind", "codex"},
                {"sessionId", "s-mcp-1"},
                {"runtimeId", "codex:s-mcp-1"},
                {"status", "running"},
                {"origin", "dispatched"},
                {"orchestrator", "gemini_mcp"},
                {"round", 1},
                {"activitySummary", "正在运行单元测试与类型检查"},
                {"diffAdditions", 42},
                {"diffDeletions", 7},
                {"createdAt", nowMs - 15000},
                {"updatedAt", nowMs - 1000}
            },
            QJsonObject{
                {"id", "mcp-task-3"},
                {"title", "只读审查 Token 边界与权限回归"},
                {"repoPath", "/repo/orbis"},
                {"cwd", "/repo/wt/mcp-task-1"},
                {"branch", "mcp/auth-refactor"},
                {"agentKind", "pi"},
                {"sessionId", "s-mcp-3"},
                {"runtimeId", "pi:s-mcp-3"},
                {"status", "completed"},
                {"origin", "dispatched"},
                {"orchestrator", "gemini_mcp"},
                {"round", 1},
                {"summary", "权限边界与 7 个 agent_* MCP Schema 审查通过"},
                {"diffAdditions", 18},
                {"diffDeletions", 2},
                {"createdAt", nowMs - 12000},
                {"updatedAt", nowMs - 800}
            },
            QJsonObject{
                {"id", "mcp-watch-4"},
                {"title", "跟踪桌面端 CMake 构建输出"},
                {"repoPath", "/repo/orbis"},
                {"cwd", "/repo/orbis/packages/windows-host"},
                {"agentKind", "codex"},
                {"sessionId", "s-mcp-4"},
                {"runtimeId", "codex:s-mcp-4"},
                {"status", "completed"},
                {"origin", "watched"},
                {"orchestrator", "gemini_mcp"},
                {"round", 1},
                {"summary", "OrbisHost 与 CTest 编译完成"},
                {"createdAt", nowMs - 9000},
                {"updatedAt", nowMs - 600}
            }
        });
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", mcpDisabledBotSnap}});

        QTRY_COMPARE(orchSummaryText->property("text").toString(), QStringLiteral("1 项待确认"));
        QVERIFY(!orchEmpty->isVisible());
        auto *mcpTaskRow = findVisualItem(window->contentItem(), "geminiMcpTaskRow-mcp-task-1");
        auto *openMcpTaskBtn = findVisualItem(window->contentItem(), "openGeminiMcpTaskBtn-mcp-task-1");
        auto *handleMcpTaskBtn = findVisualItem(window->contentItem(), "handleGeminiMcpTaskBtn-mcp-task-2");
        QTRY_VERIFY(mcpTaskRow && mcpTaskRow->isVisible() && openMcpTaskBtn && openMcpTaskBtn->isVisible()
                    && handleMcpTaskBtn && handleMcpTaskBtn->isVisible());

        // Sidebar Orbis Bot spotlight lights up as "needs_you" / "1 项待确认" even when built-in Bot is disabled
        QCOMPARE(botNavBtn->property("botMascotState").toString(), QStringLiteral("needs_you"));
        QCOMPARE(botNavBtn->property("botStatusCaption").toString(), QStringLiteral("1 项待确认"));
        saveMcpShot(QStringLiteral("mcp-03-page-live-tasks-sidebar.png"));

        if (!shotDir.isEmpty()) {
            QMetaObject::invokeMethod(window, "applyAppearance", Q_ARG(QVariant, QStringLiteral("mist")), Q_ARG(QVariant, QStringLiteral("dark")));
            QTest::qWait(260);
            saveMcpShot(QStringLiteral("mcp-04-page-dark-mode.png"));
            QMetaObject::invokeMethod(window, "applyAppearance", Q_ARG(QVariant, QStringLiteral("mist")), Q_ARG(QVariant, QStringLiteral("light")));
            QTest::qWait(260);
        }

        // Clicking "查看会话" on the Gemini MCP page jumps to Workbench (page 7), displays external MCP status & micro-badges, and opens itemPreview
        QVERIFY(QMetaObject::invokeMethod(openMcpTaskBtn, "clicked"));
        QTRY_COMPARE(window->property("page").toInt(), 7);
        QTRY_VERIFY_WITH_TIMEOUT((botPane = findVisualItem(window->contentItem(), "orbisBotPane")) != nullptr
                                 && botPane->isVisible()
                                 && botPane->property("loadedRevision").toInt() >= 0
                                 && !controller.busy(), 10000);
        // Re-apply synthetic snapshot after page 7's initial live loadBot() roundtrip settles so UI assertions & screenshots see the synthetic MCP tasks
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", mcpDisabledBotSnap}});
        window->setProperty("pendingInspectBotItemId", QStringLiteral("mcp-task-1"));

        auto *mcpBotStatusLbl = findVisualItem(botPane, "botStatusLabel");
        auto *mcpDecisionBadge = findVisualItem(botPane, "botDecisionOrchestratorBadge");
        auto *mcpGroupBadge = findVisualItem(botPane, "botGroupOrchestrator_cg-mcp-auth");
        auto *mcpItemBadge = findVisualItem(botPane, "botItemOrchestrator_mcp-watch-4");
        auto *mcpItemPreview = botPane->findChild<QObject *>("botItemPreview");
        QTRY_VERIFY(mcpBotStatusLbl && mcpDecisionBadge && mcpDecisionBadge->isVisible()
                    && mcpGroupBadge && mcpGroupBadge->isVisible()
                    && mcpItemBadge && mcpItemBadge->isVisible()
                    && mcpItemPreview && mcpItemPreview->property("visible").toBool());
        QCOMPARE(mcpBotStatusLbl->property("text").toString(), QStringLiteral("1 个等待审批 · MCP"));
        QCOMPARE(mcpDecisionBadge->property("text").toString(), QStringLiteral("Gemini MCP"));
        QCOMPARE(mcpGroupBadge->property("text").toString(), QStringLiteral("Gemini MCP"));
        QCOMPARE(mcpItemBadge->property("text").toString(), QStringLiteral("Gemini MCP"));
        QCOMPARE(mcpItemPreview->property("itemId").toString(), QStringLiteral("mcp-task-1"));
        QCOMPARE(mcpItemPreview->property("itemOrchestrator").toString(), QStringLiteral("gemini_mcp"));

        if (!shotDir.isEmpty()) {
            QTRY_VERIFY(!mcpItemPreview->property("loadingPreview").toBool());
            mcpItemPreview->setProperty("loadingPreview", false);
            mcpItemPreview->setProperty("unavailable", false);
            mcpItemPreview->setProperty("previewMessages", QVariantList{
                QVariantMap{{"role", "user"}, {"text", "在隔离工作树重构认证模块并补齐单元测试，保持现有 OAuth 授权兼容。"}},
                QVariantMap{{"role", "assistant"}, {"text", "已将鉴权与编排策略解耦至 policy.json（0600 原子写入），正在运行 Vitest 与类型检查。"}}
            });
            mcpItemPreview->setProperty("previewDiff", QStringLiteral(
                "diff --git a/packages/host/src/gemini-mcp/service.ts b/packages/host/src/gemini-mcp/service.ts\n"
                "@@ -274,6 +274,12 @@ export class GeminiMcpService {\n"
                "-  return fail(\"Unknown tool\");\n"
                "+  if (isAgentOrchestrationMcpToolName(name)) {\n"
                "+    return this.#executeOrchestrationTool(name, args, requestSignal);\n"
                "+  }"
            ));
            saveMcpShot(QStringLiteral("mcp-06-workbench-session-diff-preview.png"));
            mcpItemPreview->setProperty("activeTab", 1);
            saveMcpShot(QStringLiteral("mcp-07-workbench-diff-tab.png"));
        }

        QMetaObject::invokeMethod(mcpItemPreview, "close");
        QTRY_VERIFY(!mcpItemPreview->property("visible").toBool());
        saveMcpShot(QStringLiteral("mcp-05-workbench-external-mcp-badges.png"));

        if (!shotDir.isEmpty()) {
            auto *openMcpCanvasBtn = findVisualItem(botPane, "openCollabCanvasBtn_cg-mcp-auth");
            QVERIFY(openMcpCanvasBtn);
            QVERIFY(QMetaObject::invokeMethod(openMcpCanvasBtn, "clicked"));
            auto *mcpCanvas = botPane->findChild<QObject *>("orbisBotCollabCanvasModal");
            QVERIFY(mcpCanvas);
            QTRY_VERIFY(mcpCanvas->property("opened").toBool());
            saveMcpShot(QStringLiteral("mcp-08-workbench-collab-dag.png"));
            QVERIFY(QMetaObject::invokeMethod(mcpCanvas, "close"));
            QTRY_VERIFY(!mcpCanvas->property("visible").toBool());
        }

        // Reset orchestration toggle & restore real Bot snapshot (clearing transient higher revision first) before continuing Bot page tests
        controller.m_settings.setValue("geminiMcpEnabled", false);
        controller.receiveLine(QJsonObject{
            {"event", "geminiMcp"},
            {"status", QJsonObject{
                {"enabled", false},
                {"state", "off"},
                {"hostname", ""},
                {"endpointUrl", ""},
                {"error", ""},
                {"authorizedClients", 0},
                {"clients", QJsonArray{}}
            }}
        });
        window->resize(1180, 860);
        controller.setGeminiMcpAgentOrchestrationEnabled(false);
        QTRY_VERIFY(!controller.geminiMcpAgentOrchestrationEnabled() && !controller.busy());
        controller.m_hostBot.clear();
        controller.m_botSnapshots.clear();
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", savedBotBeforeMcpUi}});
        QTRY_COMPARE(controller.hostBot().value("revision", -1).toInt(), savedBotRev);
        QTRY_COMPARE(controller.hostBot().value("enabled").toBool(), savedBotBeforeMcpUi.value("enabled").toBool());

        // Return to Bot page (page 7) to test per-bot Settings & per-bot SOUL.md / MEMORY.md across multiple bots
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          botNavBtn->mapToScene(botNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 7);
        QTRY_VERIFY_WITH_TIMEOUT((botPane = findVisualItem(window->contentItem(), "orbisBotPane")) != nullptr
                                 && botPane->isVisible()
                                 && botPane->property("loadedRevision").toInt() >= 0
                                 && !controller.busy(), 10000);

        openSettingsOnBotBtn = findVisualItem(botPane, "openBotSettingsBtn");
        openDocsOnBotBtn = findVisualItem(botPane, "openBotDocsBtn");
        QVERIFY(openSettingsOnBotBtn && openDocsOnBotBtn);

        // Open per-bot settings popup on default Bot: exercise delegation & look-around interval
        QVERIFY(QMetaObject::invokeMethod(openSettingsOnBotBtn, "clicked"));
        auto *botSettingsPopup = botPane->findChild<QObject *>("botSettingsPopup");
        QVERIFY(botSettingsPopup);
        QTRY_VERIFY(botSettingsPopup->property("visible").toBool());

        auto *settingsPopupContent = botSettingsPopup->property("contentItem").value<QQuickItem *>();
        QVERIFY(settingsPopupContent);
        auto *delegationBtn = findVisualItem(settingsPopupContent, "toggleBotDelegationBtn");
        auto *lookAroundBtn = findVisualItem(settingsPopupContent, "toggleBotLookAroundBtn");
        auto *openDirBtn = findVisualItem(settingsPopupContent, "openBotDirBtn");
        auto *closeBotSettingsBtn = findVisualItem(settingsPopupContent, "closeBotSettingsBtn");
        QVERIFY(delegationBtn && delegationBtn->isVisible() && lookAroundBtn && lookAroundBtn->isVisible() && openDirBtn && closeBotSettingsBtn);
        const auto original = QJsonObject::fromVariantMap(controller.hostBot());
        auto modelSnapshot = original;
        modelSnapshot["modelReady"] = true;
        modelSnapshot["supportedThinkingLevels"] = QJsonArray{"minimal", "high", "xhigh", "max"};
        modelSnapshot["thinkingLevel"] = "max";
        controller.applyHostBot(modelSnapshot);
        QTRY_VERIFY(findVisualItem(settingsPopupContent, "botThinkingBtn_max"));
        QVERIFY(findVisualItem(settingsPopupContent, "botThinkingBtn_max")->property("selected").toBool());
        QVERIFY(findVisualItem(settingsPopupContent, "botThinkingBtn_minimal")->isVisible());
        QVERIFY(findVisualItem(settingsPopupContent, "botThinkingBtn_xhigh")->isVisible());
        QVERIFY(!findVisualItem(settingsPopupContent, "botThinkingBtn_medium"));
        modelSnapshot["supportedThinkingLevels"] = QJsonArray{"off"};
        modelSnapshot["thinkingLevel"] = "off";
        controller.applyHostBot(modelSnapshot);
        QTRY_VERIFY(findVisualItem(settingsPopupContent, "botThinkingBtn_off"));
        QVERIFY(!findVisualItem(settingsPopupContent, "botThinkingBtn_off")->isEnabled());
        QVERIFY(!findVisualItem(settingsPopupContent, "botThinkingBtn_max"));
        controller.applyHostBot(original);
        if (!shotDir.isEmpty()) {
            QDir().mkpath(shotDir);
            QTest::qWait(120);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-02b-bot-settings-popup-light.png"));
        }

        {
            const int r2 = controller.hostBot().value("revision", -1).toInt();
            QVERIFY(QMetaObject::invokeMethod(delegationBtn, "clicked"));
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > r2 && !controller.busy(), 10000);
        }
        QCOMPARE(controller.hostBot().value("allowApprovalDelegation").toBool(), true);
        QCOMPARE(controller.hostBot().value("decisionMode").toString(), QString("manual"));
        QVERIFY(!findVisualItem(settingsPopupContent, "botDecisionBtn_manual"));
        QVERIFY(!findVisualItem(settingsPopupContent, "botDecisionBtn_smart"));
        QVERIFY(!findVisualItem(settingsPopupContent, "botDecisionBtn_full"));

        QCOMPARE(controller.hostBot().value("lookAroundEnabled").toBool(), false);
        {
            const int r5 = controller.hostBot().value("revision", -1).toInt();
            QVERIFY(QMetaObject::invokeMethod(lookAroundBtn, "clicked"));
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > r5 && !controller.busy(), 10000);
        }
        QCOMPARE(controller.hostBot().value("lookAroundEnabled").toBool(), true);

        auto *iv60Btn = findVisualItem(settingsPopupContent, "botLookInterval_60");
        QVERIFY(iv60Btn && iv60Btn->isVisible());
        {
            const int r6 = controller.hostBot().value("revision", -1).toInt();
            QVERIFY(QMetaObject::invokeMethod(iv60Btn, "clicked"));
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > r6 && !controller.busy(), 10000);
        }
        QCOMPARE(controller.hostBot().value("lookAroundIntervalMinutes").toInt(), 60);

        QVERIFY(QMetaObject::invokeMethod(closeBotSettingsBtn, "clicked"));
        QTRY_VERIFY(!botSettingsPopup->property("visible").toBool());

        // Open 准则与记忆 modal workbench on default Bot, edit SOUL.md & MEMORY.md, and Save
        QVERIFY(QMetaObject::invokeMethod(openDocsOnBotBtn, "clicked"));
        auto *docsPopup = botPane->findChild<QObject *>("botDocsPopup");
        QVERIFY(docsPopup);
        QTRY_VERIFY(docsPopup->property("visible").toBool());

        auto *docsContent = docsPopup->property("contentItem").value<QQuickItem *>();
        QVERIFY(docsContent);
        auto *docsTitleLabel = findVisualItem(docsContent, "botDocsTitleLabel");
        auto *soulEditor = findVisualItem(docsContent, "botSoulEditor");
        auto *memoryEditor = findVisualItem(docsContent, "botMemoryEditor");
        auto *saveBtn = findVisualItem(docsContent, "saveBotBtn");
        auto *closeDocsBtn = findVisualItem(docsContent, "closeBotDocsBtn");
        QVERIFY(docsTitleLabel && soulEditor && memoryEditor && saveBtn && closeDocsBtn);

        const QString customSoul = "## 角色定位\n- 你是这台电脑的常驻工程总管，负责把手机端指令拆解并派发给合适的项目会话。\n\n## 派发原则\n- 先分析根因，再在独立 Git Worktree 执行修改并附带验证摘要。\n- 遇到破坏性命令或外部发布动作必须先向用户确认。";
        const QString customMem = "## 跨项目长期记忆\n- 主力仓库：/Volumes/WD1TB/Orbis/orbis\n- 偏好语言：简体中文\n- 本地覆盖安装不保留历史备份";
        soulEditor->setProperty("text", customSoul);
        memoryEditor->setProperty("text", customMem);
        QTRY_VERIFY(docsPopup->property("docsDirty").toBool());
        QVERIFY(saveBtn->isEnabled());
        if (!shotDir.isEmpty()) {
            QTest::qWait(250);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-04-bot-docs.png"));
        }

        const int revBeforeSave = controller.hostBot().value("revision", -1).toInt();
        QVERIFY(QMetaObject::invokeMethod(saveBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > revBeforeSave && !controller.busy(), 10000);
        QCOMPARE(controller.message(), QString("Bot 设置已保存"));
        QTRY_VERIFY(!docsPopup->property("docsDirty").toBool());

        QVERIFY(QMetaObject::invokeMethod(closeDocsBtn, "clicked"));
        QTRY_VERIFY(!docsPopup->property("visible").toBool());

        // Verify real SOUL.md and MEMORY.md persisted on disk inside stateDir/bot/home/
        QFile soulFile(stateDir + "/bot/home/SOUL.md");
        QFile memFile(stateDir + "/bot/home/MEMORY.md");
        QVERIFY(soulFile.open(QIODevice::ReadOnly));
        QVERIFY(memFile.open(QIODevice::ReadOnly));
        QVERIFY(QString::fromUtf8(soulFile.readAll()).contains("先分析根因"));
        QVERIFY(QString::fromUtf8(memFile.readAll()).contains("简体中文"));
        soulFile.close();
        memFile.close();

        // 2b. Create a second project-scoped Bot and verify independent per-Bot SOUL.md / MEMORY.md & switching
        const QString projRelayDir = temp.filePath("proj-relay");
        const QString projRelayWebDir = temp.filePath("proj-relay-web");
        const QString projRelayInfraDir = temp.filePath("proj-relay-infra");
        QDir().mkpath(projRelayDir);
        QDir().mkpath(projRelayWebDir);
        QDir().mkpath(projRelayInfraDir);

        // Create multi-directory Project Bot via actual createBotPopup UI (3 dirs -> remove 1 -> create with 2 dirs)
        auto *createBotBtn = findVisualItem(botPane, "createBotBtn");
        QVERIFY2(createBotBtn && createBotBtn->isVisible(), "createBotBtn must be visible in roster");
        QVERIFY(QMetaObject::invokeMethod(createBotBtn, "clicked"));
        auto *createPopup = botPane->findChild<QObject *>("createBotPopup");
        QVERIFY(createPopup);
        QTRY_VERIFY(createPopup->property("visible").toBool());
        auto *createPopupContent = createPopup->property("contentItem").value<QQuickItem *>();
        QVERIFY(createPopupContent);

        auto *createCountBadge = findVisualItem(createPopupContent, "createDirCountBadge");
        auto *newBotNameField = findVisualItem(createPopupContent, "newBotNameField");
        auto *confirmCreateBotBtn = findVisualItem(createPopupContent, "confirmCreateBotBtn");
        QVERIFY(createCountBadge && newBotNameField && confirmCreateBotBtn);
        QVERIFY(!confirmCreateBotBtn->isEnabled());

        QVERIFY(QMetaObject::invokeMethod(createPopup, "addDirs",
                                          Q_ARG(QVariant, QVariant::fromValue(QStringList{projRelayDir, projRelayWebDir, projRelayInfraDir}))));
        QCOMPARE(createCountBadge->property("text").toString(), QStringLiteral("负责目录 (3)"));
        QCOMPARE(newBotNameField->property("text").toString(), QFileInfo(projRelayDir).fileName());

        auto *removeSecondCreateDirBtn = findVisualItem(createPopupContent, "createRemoveDirBtn_1");
        QVERIFY(removeSecondCreateDirBtn);
        QVERIFY(QMetaObject::invokeMethod(removeSecondCreateDirBtn, "clicked"));
        QCOMPARE(createCountBadge->property("text").toString(), QStringLiteral("负责目录 (2)"));

        newBotNameField->setProperty("text", QStringLiteral("Relay 运维"));
        QVERIFY(confirmCreateBotBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(confirmCreateBotBtn, "clicked"));
        QTRY_VERIFY(!createPopup->property("visible").toBool());

        QTRY_VERIFY_WITH_TIMEOUT(controller.selectedBotId() != QStringLiteral("default") && !controller.busy(), 10000);
        const QString secondBotId = controller.selectedBotId();
        QCOMPARE(controller.hostBot().value("projectDirs").toList().size(), 2);
        QTRY_VERIFY(findVisualItem(botPane, "botProjectDirChip_0") != nullptr && findVisualItem(botPane, "botProjectDirChip_1") != nullptr);
        QVERIFY2(findVisualItem(botPane, "manageBotDirsChipBtn") == nullptr, "redundant header manageBotDirsChipBtn must be removed");

        // Open Bot Settings via gear button -> dynamically add a 3rd folder & remove one
        QVERIFY(QMetaObject::invokeMethod(openSettingsOnBotBtn, "clicked"));
        QTRY_VERIFY(botSettingsPopup->property("visible").toBool());
        auto *settingsCountBadge = findVisualItem(settingsPopupContent, "settingsDirCountBadge");
        QVERIFY(settingsCountBadge);
        QCOMPARE(settingsCountBadge->property("text").toString(), QStringLiteral("负责目录 (2)"));

        {
            const int revBeforeAddDir = controller.hostBot().value("revision", -1).toInt();
            QVERIFY(QMetaObject::invokeMethod(botSettingsPopup, "addDirs",
                                              Q_ARG(QVariant, QVariant::fromValue(QStringList{projRelayWebDir}))));
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > revBeforeAddDir && !controller.busy(), 10000);
        }
        QCOMPARE(controller.hostBot().value("projectDirs").toList().size(), 3);
        for (const auto &mode : {QString("smart"), QString("full"), QString("manual")}) {
            controller.saveBot({{"decisionMode", mode}});
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("decisionMode").toString() == mode && !controller.busy(), 10000);
        }
        QCOMPARE(settingsCountBadge->property("text").toString(), QStringLiteral("负责目录 (3)"));
        QTRY_VERIFY(findVisualItem(botPane, "botProjectDirChip_2") != nullptr);

        {
            const int revBeforeRmDir = controller.hostBot().value("revision", -1).toInt();
            auto *rmThirdSettingsDirBtn = findVisualItem(settingsPopupContent, "settingsRemoveDirBtn_2");
            QVERIFY(rmThirdSettingsDirBtn);
            QVERIFY(QMetaObject::invokeMethod(rmThirdSettingsDirBtn, "clicked"));
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > revBeforeRmDir && !controller.busy(), 10000);
        }
        QCOMPARE(controller.hostBot().value("projectDirs").toList().size(), 2);
        QVERIFY(QMetaObject::invokeMethod(closeBotSettingsBtn, "clicked"));
        QTRY_VERIFY(!botSettingsPopup->property("visible").toBool());
        const QString secondBotHome = controller.hostBot().value("homeDir").toString();
        QVERIFY(!secondBotHome.isEmpty() && secondBotHome != stateDir + "/bot/home");
        QTRY_VERIFY(botPane->property("liveDocsReady").toBool());

        QVERIFY(QMetaObject::invokeMethod(openDocsOnBotBtn, "clicked"));
        QTRY_VERIFY(docsPopup->property("visible").toBool());
        QVERIFY(docsTitleLabel->property("text").toString().contains("Relay 运维"));
        QVERIFY(!memoryEditor->property("text").toString().contains("跨项目长期记忆"));

        const QString relaySoul = "## Relay 专属准则\n- 仅负责 Relay 节点监控与证书巡检。";
        const QString relayMem = "## Relay 记忆\n- 生产端口 443，健康检查 /healthz";
        soulEditor->setProperty("text", relaySoul);
        memoryEditor->setProperty("text", relayMem);
        QTRY_VERIFY(docsPopup->property("docsDirty").toBool());

        const int secondRevBeforeSave = controller.hostBot().value("revision", -1).toInt();
        QVERIFY(QMetaObject::invokeMethod(saveBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > secondRevBeforeSave && !controller.busy(), 10000);
        QTRY_VERIFY(!docsPopup->property("docsDirty").toBool());
        QVERIFY(QMetaObject::invokeMethod(closeDocsBtn, "clicked"));
        QTRY_VERIFY(!docsPopup->property("visible").toBool());

        QFile secondSoulFile(secondBotHome + "/SOUL.md");
        QFile secondMemFile(secondBotHome + "/MEMORY.md");
        QVERIFY(secondSoulFile.open(QIODevice::ReadOnly));
        QVERIFY(secondMemFile.open(QIODevice::ReadOnly));
        QVERIFY(QString::fromUtf8(secondSoulFile.readAll()).contains("Relay 专属准则"));
        QVERIFY(QString::fromUtf8(secondMemFile.readAll()).contains("健康检查 /healthz"));

        // Switch back to default Bot via left roster chip and confirm default Bot's SOUL/MEMORY are intact
        auto *defaultChip = findVisualItem(botPane, "botChip_default");
        QVERIFY(defaultChip && defaultChip->isVisible());
        QVERIFY(QMetaObject::invokeMethod(defaultChip, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(controller.selectedBotId() == QStringLiteral("default")
                                 && !controller.busy()
                                 && botPane->property("liveDocsReady").toBool(), 10000);
        QVERIFY(QMetaObject::invokeMethod(openDocsOnBotBtn, "clicked"));
        QTRY_VERIFY(docsPopup->property("visible").toBool());
        QVERIFY(soulEditor->property("text").toString().contains("先分析根因"));
        QVERIFY(memoryEditor->property("text").toString().contains("跨项目长期记忆"));
        QVERIFY(QMetaObject::invokeMethod(closeDocsBtn, "clicked"));
        QTRY_VERIFY(!docsPopup->property("visible").toBool());

        // Verify default Bot can also bind multiple directories in Settings and remove them back to 全部工作区
        QVERIFY(QMetaObject::invokeMethod(openSettingsOnBotBtn, "clicked"));
        QTRY_VERIFY(botSettingsPopup->property("visible").toBool());
        QCOMPARE(settingsCountBadge->property("text").toString(), QStringLiteral("负责目录"));
        {
            const int revBeforeScopeDefault = controller.hostBot().value("revision", -1).toInt();
            QVERIFY(QMetaObject::invokeMethod(botSettingsPopup, "addDirs",
                                              Q_ARG(QVariant, QVariant::fromValue(QStringList{projRelayDir, projRelayWebDir}))));
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > revBeforeScopeDefault && !controller.busy(), 10000);
        }
        QCOMPARE(controller.hostBot().value("projectDirs").toList().size(), 2);
        QTRY_VERIFY(findVisualItem(botPane, "botProjectDirChip_0") != nullptr && findVisualItem(botPane, "botProjectDirChip_1") != nullptr);
        for (int remaining = 2; remaining > 0; --remaining) {
            const int revBeforeRm = controller.hostBot().value("revision", -1).toInt();
            auto *rmBtn = findVisualItem(settingsPopupContent, "settingsRemoveDirBtn_0");
            QVERIFY(rmBtn);
            QVERIFY(QMetaObject::invokeMethod(rmBtn, "clicked"));
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("revision", -1).toInt() > revBeforeRm && !controller.busy(), 10000);
        }
        QCOMPARE(controller.hostBot().value("projectDirs").toList().size(), 0);
        QCOMPARE(settingsCountBadge->property("text").toString(), QStringLiteral("负责目录"));
        QVERIFY(QMetaObject::invokeMethod(closeBotSettingsBtn, "clicked"));
        QTRY_VERIFY(!botSettingsPopup->property("visible").toBool());

        // 3. Exercise "开启新对话" -> F5 confirmation dialog -> confirm -> real bot.reset
        auto *resetBtn = findVisualItem(botPane, "resetBotBtn");
        QVERIFY(resetBtn && resetBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(resetBtn, "clicked"));

        auto *resetPopup = window->findChild<QObject *>("confirmResetBotPopup");
        QVERIFY(resetPopup);
        QTRY_VERIFY(resetPopup->property("visible").toBool());

        auto *confirmResetBtn = resetPopup->findChild<QObject *>("confirmResetBotBtn");
        QVERIFY(confirmResetBtn);
        const int revBeforeReset = botPane->property("loadedRevision").toInt();
        QVERIFY(QMetaObject::invokeMethod(confirmResetBtn, "clicked"));
        QTRY_VERIFY(!resetPopup->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy() && controller.message() == QString("已开启新的 Bot 对话"), 10000);
        QVERIFY(botPane->property("loadedRevision").toInt() >= revBeforeReset);

        // 4. Inject rich live dispatched items directly on the single-screen Bot view

        QJsonObject liveSnap = QJsonObject::fromVariantMap(controller.hostBot());
        liveSnap.insert("revision", liveSnap.value("revision").toInt() + 1);
        liveSnap.insert("status", "needs_you");
        liveSnap.insert("needsYouCount", 1);
        liveSnap.insert("runningCount", 1);
        liveSnap.insert("items", QJsonArray{
            QJsonObject{
                {"id", "disp-1"},
                {"title", "修复移动端握手超时与重连提示"},
                {"agentKind", "codex"},
                {"repoPath", "/Volumes/WD1TB/Orbis/orbis"},
                {"cwd", "/Volumes/WD1TB/Orbis/worktrees/handshake"},
                {"branch", "feat/auth-retry"},
                {"status", "needs_you"},
                {"pendingPrompt", "是否允许将重连退避上限从 15 秒调整为 30 秒？"},
                {"summary", QJsonValue::Null},
                {"createdAt", 1764547200000LL},
                {"updatedAt", 1764547260000LL}
            },
            QJsonObject{
                {"id", "disp-2"},
                {"title", "补充 Host 协议层回归测试覆盖"},
                {"agentKind", "claude"},
                {"repoPath", "/Volumes/WD1TB/Orbis/orbis"},
                {"cwd", "/Volumes/WD1TB/Orbis/worktrees/proto-tests"},
                {"branch", "bot/proto-tests"},
                {"status", "running"},
                {"pendingPrompt", QJsonValue::Null},
                {"summary", QJsonValue::Null},
                {"createdAt", 1764547210000LL},
                {"updatedAt", 1764547270000LL}
            },
            QJsonObject{
                {"id", "disp-3"},
                {"title", "整理本周变更日志与发布说明"},
                {"agentKind", "pi"},
                {"repoPath", "/Volumes/WD1TB/Orbis/orbis"},
                {"cwd", "/Volumes/WD1TB/Orbis/worktrees/changelog"},
                {"branch", "docs/changelog"},
                {"status", "completed"},
                {"pendingPrompt", QJsonValue::Null},
                {"summary", "已汇总 14 项变更并同步写入 CHANGELOG.md，所有链接校验通过。"},
                {"createdAt", 1764547100000LL},
                {"updatedAt", 1764547250000LL}
            }
        });
        liveSnap.insert("deskDigest", QJsonObject{
            {"generatedAt", 1764547280000LL},
            {"gitReady", true},
            {"externalSessions", QJsonArray{
                QJsonObject{
                    {"runtimeId", "codex:ext-99"},
                    {"sessionId", "codex:s-99"},
                    {"agentKind", "codex"},
                    {"title", "重构本地重连队列"},
                    {"cwd", "/Volumes/WD1TB/Orbis/orbis"},
                    {"status", "running"},
                    {"watched", false},
                    {"updatedAt", 1764547280000LL}
                }
            }},
            {"recentWorkspaces", QJsonArray{}}
        });
        liveSnap.insert("settledRecords", QJsonArray{
            QJsonObject{
                {"id", "settled-0"},
                {"origin", "dispatched"},
                {"title", "修复底部安全区"},
                {"summary", "已合回并清理临时工作树"},
                {"settledAt", 1764547000000LL},
                {"worktreeCleaned", true}
            }
        });
        liveSnap.insert("modelReady", true);
        liveSnap.insert("modelLabel", "Claude Sonnet 4.5");
        liveSnap.insert("availableModels", QJsonArray{
            QJsonObject{
                {"id", "orbis-claude/claude-sonnet-4-5"},
                {"provider", "orbis-claude"},
                {"providerLabel", "Claude · LinkBus"},
                {"modelId", "claude-sonnet-4-5"},
                {"label", "Claude Sonnet 4.5"}
            },
            QJsonObject{
                {"id", "openai-codex/gpt-5.2-codex"},
                {"provider", "openai-codex"},
                {"providerLabel", "Codex · ChatGPT Pro"},
                {"modelId", "gpt-5.2-codex"},
                {"label", "GPT-5.2 Codex"}
            }
        });
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", liveSnap}});

        auto *statusLabel = findVisualItem(botPane, "botStatusLabel");
        auto *modelSelectBtn = findVisualItem(botPane, "botModelSelectBtn");
        QVERIFY(!findVisualItem(botPane, "clearCompletedBotBtn"));
        auto *decisionDock = findVisualItem(botPane, "botDecisionDockCard");
        auto *watchBtn = findVisualItem(botPane, "watchSessionBtn_codex:ext-99");
        auto *settledRow = findVisualItem(botPane, "settledRow_settled-0");
        QTRY_VERIFY(statusLabel && modelSelectBtn && modelSelectBtn->isVisible() && decisionDock && decisionDock->isVisible() && watchBtn && watchBtn->isVisible() && settledRow && settledRow->isVisible());
        QCOMPARE(statusLabel->property("text").toString(), QString("1 个等待审批"));

        auto *reject = findVisualItem(botPane, "dockRejectBtn");
        QTRY_VERIFY(reject && reject->isVisible());
        auto waiting = liveSnap;
        auto items = waiting.value("items").toArray();
        auto worker = items.at(0).toObject();
        worker.insert("agentKind", "claude");
        worker.insert("pendingPrompt", "等待电脑端处理，请检查 Claude Code 终端");
        items.replace(0, worker);
        waiting.insert("items", items);
        waiting.insert("revision", liveSnap.value("revision").toInt() + 1);
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", waiting}});
        QTRY_VERIFY(decisionDock->isVisible() && !reject->isVisible());
        worker.insert("pendingAction", QJsonObject{{"requestId", "r"}, {"prompt", "确认？"}});
        worker.insert("id", "another-worker");
        items.append(worker); // A native wait must not cover another worker's approval.
        waiting.insert("items", items);
        waiting.insert("revision", liveSnap.value("revision").toInt() + 2);
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", waiting}});
        QTRY_VERIFY(reject->isVisible());
        liveSnap.insert("revision", liveSnap.value("revision").toInt() + 3);
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", liveSnap}});

        QTest::qWait(150);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-02-bot-pane-light.png"));
        }

        // Verify Bot 模型与供应商 picker popup opens cleanly & renders model candidates
        QVERIFY(QMetaObject::invokeMethod(modelSelectBtn, "clicked"));
        auto *modelPopup = window->findChild<QObject *>("botModelPickerPopup");
        QVERIFY(modelPopup);
        QTRY_VERIFY(modelPopup->property("visible").toBool());
        QTest::qWait(120);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/02-qt-bot-model-picker-light.png"));
        }
        QVERIFY(QMetaObject::invokeMethod(modelPopup, "close"));
        QTRY_VERIFY(!modelPopup->property("visible").toBool());

        // 5. Capture Dark mode screenshot of Tab 0
        auto *theme = engine.singletonInstance<QObject *>("Orbis.Host", "Theme");
        QVERIFY(theme);
        auto *prefs = theme->property("preferences").value<QObject *>();
        QVERIFY(prefs);
        prefs->setProperty("mode", "dark");
        QTest::qWait(150);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-03-bot-pane-dark.png"));
        }

        // Keep the real pane, but feed snapshots directly: no worker, approval or cleanup commands are sent.
        const auto created = QDateTime(QDate(2024, 2, 3), QTime(9, 7)).toMSecsSinceEpoch();
        const auto task = [created](const QString &id, const QString &status, const QString &owner = {}) {
            QJsonObject item{{"id", id}, {"title", "same"}, {"cwd", "/repo"}, {"status", status},
                             {"agentKind", "codex"}, {"sessionId", "session-" + id}};
            item.insert("updatedAt", created + 3600000);
            if (id != "orphan") item.insert("createdAt", created);
            if (!owner.isEmpty()) item.insert("pipelineGroupId", owner);
            return item;
        };
        const QJsonObject write{{"nodeId", "write"}, {"itemId", "impl"}, {"title", "Implementation"},
                                {"role", "implementer"}, {"agentKind", "codex"}, {"status", "completed"}};
        const QJsonObject review{{"nodeId", "read"}, {"itemId", "review"}, {"title", "Review"},
                                 {"role", "reviewer"}, {"agentKind", "claude"}, {"status", "running"},
                                 {"dependsOn", QJsonArray{"write"}}};
        const QJsonObject loop{{"groupId", "loop"}, {"title", "same"}, {"mode", "review_loop"},
                               {"createdAt", created}, {"updatedAt", created + 3600000},
                               {"status", "running"}, {"nodes", QJsonArray{review, write}}, {"currentRound", 2}};
        const auto inject = [&](const QJsonArray &groups, const QJsonArray &items) {
            liveSnap.insert("revision", liveSnap.value("revision").toInt() + 1);
            liveSnap.insert("collabGroups", groups);
            liveSnap.insert("items", items);
            liveSnap.insert("runningCount", 9);
            liveSnap.insert("needsYouCount", 6);
            liveSnap.insert("deskDigest", QJsonObject{});
            controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", liveSnap}});
        };
        const auto find = [botPane](const QString &name) { return findVisualItem(botPane, name); };
        // The native interaction, not a generic dock action, owns the choices.
        auto native = task("worker", "needs_you");
        native.insert("pendingAction", QJsonObject{{"kind", "approval"}, {"requestId", "act-test"},
            {"prompt", "请进入子会话核对原始请求和权限范围后再决定。"}, {"options", QJsonArray{}}});
        inject({}, {native});
        QTRY_VERIFY(decisionDock->isVisible() && !find("dockRejectBtn")->isVisible() && !find("dockApproveBtn")->isVisible());
        // Scoped persistence is an explicit selection, never a generic approve/reject pair.
        native.insert("pendingAction", QJsonObject{{"kind", "approval"}, {"requestId", "act-apps"},
            {"prompt", "连接器 app_test · 工具 example，跨会话"}, {"options", QJsonArray{QJsonObject{
                {"id", "delegate_mcp_always"}, {"label", "委托 Bot 判断始终允许"}, {"tone", "primary"}}}}});
        inject({}, {native});
        QTRY_VERIFY(find("dockApproveBtn")->isVisible() && !find("dockRejectBtn")->isVisible());
        QCOMPARE(find("dockApproveBtn")->property("text").toString(), QString("委托 Bot 判断始终允许"));

        // BOT-TOPOLOGY-01: queued placeholders cannot preview the wrong worker.
        const auto single = task("impl", "running");
        inject({}, {single});
        QTRY_VERIFY(find("botItem_impl"));
        auto parent = write;
        parent.insert("nodeId", "dispatch:impl");
        auto child = review;
        child.insert("nodeId", "dispatch:review");
        child.insert("layer", 1);
        child.insert("agentKind", "codex");
        child.insert("dependsOn", QJsonArray{"dispatch:impl"});
        child.insert("status", "queued");
        child.insert("itemId", QJsonValue::Null);
        QJsonObject dynamic{{"groupId", "dispatch:impl"}, {"title", "Implementation"}, {"mode", "graph"},
                            {"status", "running"}, {"nodes", QJsonArray{parent, child}},
                            {"edges", QJsonArray{QJsonObject{{"fromNodeId", "dispatch:impl"}, {"toNodeId", "dispatch:review"}, {"kind", "depends_on"}}}}};
        inject({dynamic}, {single});
        QTRY_VERIFY(find("openCollabCanvasBtn_dispatch:impl") && !find("botItem_impl"));
        QCOMPARE(botPane->property("workbenchSummary").toString(), QString("1 个协作组"));
        QVERIFY(QMetaObject::invokeMethod(find("openCollabCanvasBtn_dispatch:impl"), "clicked"));
        auto *dynamicCanvas = botPane->findChild<QObject *>("orbisBotCollabCanvasModal");
        QVERIFY(dynamicCanvas);
        QTRY_VERIFY(dynamicCanvas->property("opened").toBool());
        auto *origin = dynamicCanvas->findChild<QQuickItem *>("botCanvasOrigin");
        QVERIFY(origin);
        dynamicCanvas->setProperty("selectedNodeId", "dispatch:review");
        QTRY_VERIFY(!origin->isEnabled());
        child.insert("status", "running");
        child.insert("itemId", "review");
        dynamic.insert("nodes", QJsonArray{parent, child});
        inject({dynamic}, {task("review", "running"), task("impl", "completed")});
        QTRY_VERIFY(origin->isEnabled());
        QTRY_COMPARE(dynamicCanvas->property("selectedNodeId").toString(), QString("dispatch:review"));
        if (!shotDir.isEmpty()) {
            QTest::qWait(120);
            QVERIFY(window->grabWindow().save(shotDir + "/incremental-topology.png"));
        }
        for (const auto &id : {QString("review"), QString("impl")}) {
            if (id == "impl") {
                QTRY_VERIFY(!dynamicCanvas->property("visible").toBool());
                QVERIFY(QMetaObject::invokeMethod(find("openCollabCanvasBtn_dispatch:impl"), "clicked"));
                QTRY_VERIFY(dynamicCanvas->property("opened").toBool());
                dynamicCanvas->setProperty("selectedNodeId", "dispatch:impl");
            }
            QTRY_VERIFY(origin->isEnabled());
            QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, origin->mapToScene(QPointF(6, origin->height() / 2)).toPoint());
            auto *original = botPane->findChild<QObject *>("botItemPreview");
            QVERIFY(original);
            QTRY_VERIFY(original->property("opened").toBool());
            QCOMPARE(original->property("sessionId").toString(), "session-" + id);
            QVERIFY(QMetaObject::invokeMethod(original, "close"));
            QTRY_VERIFY(!original->property("visible").toBool());
            // A refreshed snapshot must not leave an empty modal intercepting the workbench.
            QTRY_VERIFY(!dynamicCanvas->property("visible").toBool() && botPane->property("activeCollabGroupId").toString().isEmpty());
        }
        // A request for an existing worker receipt is a selection, never permission to approve/reject.
        auto missing = task("worker", "needs_you");
        missing.insert("pendingAction", QJsonObject{{"kind", "select"}, {"requestId", "receipt-1"},
            {"prompt", "尚未收到本轮有效回执。"}, {"options", QJsonArray{QJsonObject{
                {"id", "resubmit_receipt"}, {"label", "重新提交回执"}, {"tone", "primary"}}}}});
        inject({}, {missing});
        QTRY_VERIFY(decisionDock->isVisible() && !find("dockRejectBtn")->isVisible());
        QVERIFY(find("dockApproveBtn")->isVisible());
        QCOMPARE(find("dockApproveBtn")->property("text").toString(), QString("重新提交回执"));
        inject({}, {task("worker", "completed")});
        QTRY_VERIFY(!decisionDock->isVisible());

        const QJsonArray workers{task("impl", "completed"), task("review", "running", "loop")};
        inject({loop}, workers);
        auto *spotlight = findVisualItem(window->contentItem(), "page-button-7");
        QVERIFY(spotlight);
        QTRY_COMPARE(spotlight->property("botRunning").toInt(), 1);
        QCOMPARE(spotlight->property("botNeedsYou").toInt(), 0);
        auto approval = task("review", "needs_you", "loop");
        approval.insert("pendingAction", QJsonObject{{"kind", "approval"}, {"requestId", "permission"}});
        liveSnap.insert("allowApprovalDelegation", true);
        inject({loop}, {task("impl", "completed"), approval});
        QTRY_COMPARE(botPane->property("needsYouCount").toInt(), 1);
        QCOMPARE(spotlight->property("botNeedsYou").toInt(), 0);
        QVERIFY(decisionDock->isVisible());
        approval.insert("pendingAction", QJsonObject{{"kind", "worker_ask"}, {"requestId", "question"}});
        inject({loop}, {task("impl", "completed"), approval});
        QTRY_COMPARE(spotlight->property("botNeedsYou").toInt(), 1);
        liveSnap.insert("allowApprovalDelegation", false);
        inject({loop}, workers);
        QTRY_VERIFY(find("botCollabGroup_loop"));
        QVERIFY(!find("botItem_impl") && !find("botItem_review"));
        QCOMPARE(botPane->property("workbenchSummary").toString(), QString("1 个协作组"));
        QCOMPARE(botPane->property("runningCount").toInt(), 1);
        QCOMPARE(botPane->property("needsYouCount").toInt(), 0);
        QCOMPARE(botPane->property("completedCount").toInt(), 0);
        QVERIFY(!decisionDock->isVisible());
        auto *progress = find("botGroupProgress_loop");
        QVERIFY(progress);
        const auto text = progress->property("text").toString();
        QVERIFY2(text.contains("1/2") && text.contains("第 2 轮") && text.contains("已完成 → ") && text.contains("审查中"), qPrintable(text));
        const QString createdLabel = "创建于 2024-02-03 09:07";
        QVERIFY(find("botGroupTime_loop") && find("botGroupTime_loop")->isVisible());
        QCOMPARE(find("botGroupTime_loop")->property("text").toString(), createdLabel);
        QVERIFY(find("botMembers_loop"));
        QVERIFY(QMetaObject::invokeMethod(find("botMembers_loop"), "clicked"));
        QTRY_VERIFY(find("botItem_impl") && find("stopBotItem_review") && find("botItemHit_review"));
        QVERIFY(find("botItemTime_impl") && find("botItemTime_review"));
        QCOMPARE(find("botItemTime_impl")->property("text").toString(), createdLabel);
        QCOMPARE(find("botItemTime_review")->property("text").toString(), createdLabel);
        QCOMPARE(controller.hostBot().value("items").toList().size(), 2);
        inject({loop}, workers);
        QTRY_VERIFY(find("botItem_impl") && find("botItemHit_review"));
        // BOT-CARD-01: the full member surface, including its padding, is the preview action.
        QVERIFY(!find("botOrigin_review"));
        auto *hit = find("botItemHit_review");
        QVERIFY(hit->isEnabled());
        QTRY_COMPARE(hit->width(), find("botItem_review")->width());
        QCOMPARE(hit->height(), find("botItem_review")->height());
        // Make the expanded member visible even when the platform clamps window height (e.g. Windows CI HyperVMonitor).
        window->resize(1180, 1500);
        QTest::qWait(80);
        if (auto *scroll = window->findChild<QObject *>("pageScroll")) {
            if (auto *viewport = qobject_cast<QQuickItem *>(scroll->property("contentItem").value<QObject *>())) {
                const auto y = viewport->property("contentY").toReal() + hit->mapToItem(viewport, QPointF()).y() - viewport->height() / 3;
                viewport->setProperty("contentY", qBound(0.0, y, qMax(0.0, viewport->property("contentHeight").toReal() - viewport->height())));
            }
        }
        QTRY_VERIFY(hit->height() > 0 && hit->mapToScene(hit->boundingRect().center()).y() > 0 && hit->mapToScene(hit->boundingRect().center()).y() < window->height());
        QTest::qWait(120);
        const auto paddingPoint = hit->mapToScene(QPointF(6, hit->height() / 2)).toPoint();
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/workbench-members-dark.png"));
        }
        QTest::mousePress(window, Qt::LeftButton, Qt::NoModifier, paddingPoint);
        QVERIFY(hit->property("down").toBool());
        QTest::mouseRelease(window, Qt::LeftButton, Qt::NoModifier, paddingPoint);
        auto *preview = botPane->findChild<QObject *>("botItemPreview");
        QVERIFY(preview);
        QTRY_VERIFY(preview->property("opened").toBool() && !controller.activityKinds().contains("botPreview"));
        QCOMPARE(preview->property("sessionId").toString(), QString("session-review"));
        const auto generation = preview->property("generation").toInt();
        emit controller.botItemPreviewReady(generation, "review", {{"sessionId", "other"}, {"diff", "+wrong"}});
        QVERIFY(!preview->property("content").toString().contains("+wrong"));
        const QVariantMap output{{"sessionId", "session-review"}, {"diff", "+only-review"},
            {"messages", QVariantList{QVariantMap{{"role", "assistant"}, {"text", "Review approved"}}}}};
        emit controller.botItemPreviewReady(generation - 1, "review", output);
        QVERIFY(!preview->property("content").toString().contains("+only-review"));
        emit controller.botItemPreviewReady(generation, "review", output);
        QVERIFY(preview->property("content").toString().contains("+only-review"));
        QVERIFY(preview->property("content").toString().contains("Review approved"));
        QTest::qWait(120);
        if (!shotDir.isEmpty()) {
            window->resize(1180, 860);
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-05-item-preview-dark.png"));
        }
        QVERIFY(QMetaObject::invokeMethod(preview, "close"));
        window->resize(1180, 860);
        QVERIFY(QMetaObject::invokeMethod(find("botMembers_loop"), "clicked"));
        botPane->setProperty("taskFilter", "done");
        QTRY_VERIFY(!find("botCollabGroup_loop") && !find("botItem_impl"));
        QVERIFY(find("botWorkbenchEmpty")->isVisible());

        QJsonArray mixed = workers;
        auto watch = task("watch", "running", "loop");
        watch.insert("origin", "watched");
        mixed.append(watch);
        mixed.append(task("solo", "running"));
        mixed.append(task("old", "failed", "loop"));
        auto orphan = task("orphan", "failed", "truncated");
        orphan.remove("sessionId");
        mixed.append(orphan);
        mixed.append(task("a", "needs_you", "graph"));
        mixed.append(task("b", "needs_you", "graph"));
        const QJsonObject graph{{"groupId", "graph"}, {"title", "same"}, {"mode", "graph"}, {"status", "needs_you"}};
        const QJsonObject draft{{"groupId", "draft"}, {"title", "same"}, {"mode", "dag"}, {"status", "draft"}};
        const QJsonObject race{{"groupId", "race"}, {"title", "same"}, {"mode", "race"}, {"status", "cancelled"}};
        inject({loop, graph, draft, race, graph}, mixed);
        QTRY_VERIFY(!find("botCollabGroup_race") && find("botItem_orphan"));
        QVERIFY(find("botItemTime_orphan") && !find("botItemTime_orphan")->isVisible());
        QVERIFY(find("botItemHit_orphan") && !find("botItemHit_orphan")->isEnabled());
        QVERIFY(!find("botGroupTime_race"));
        QVERIFY(!find("botCollabGroup_graph") && !find("botItem_old") && !find("botItem_watch"));
        QVERIFY(!find("botWorkbenchEmpty")->isVisible() && decisionDock->isVisible());
        QCOMPARE(botPane->property("runningCount").toInt(), 3);
        QCOMPARE(botPane->property("needsYouCount").toInt(), 2);
        QCOMPARE(botPane->property("completedCount").toInt(), 1);
        QCOMPARE(botPane->property("workbenchSummary").toString(), QString("3 个协作组  2 项任务  1 项跟踪"));
        botPane->setProperty("taskFilter", "active");
        QTRY_VERIFY(find("botCollabGroup_graph") && find("startCollabGroup_draft") && find("botCollabGroup_loop"));
        QVERIFY(find("botItem_solo") && find("botItem_watch") && !find("botItem_orphan"));
        QVERIFY(find("botItemTime_solo") && find("botItemTime_watch"));
        QCOMPARE(find("botItemTime_solo")->property("text").toString(), createdLabel);
        QCOMPARE(find("botItemTime_watch")->property("text").toString(), QString("开始跟踪于 2024-02-03 09:07"));
        QVERIFY(!find("botCollabGroup_race") && !find("botItem_a") && !find("botItem_b"));
        QVERIFY(find("dockApproveBtn")->isVisible() && find("dockRejectBtn")->isVisible());
        QVERIFY(QMetaObject::invokeMethod(find("botMembers_loop"), "clicked"));
        QTRY_VERIFY(find("botItem_old"));
        QCOMPARE(controller.hostBot().value("items").toList().size(), mixed.size());

        // Generic graphs can have a pending choice and an escalated review at the same time.
        auto escalated = review;
        escalated.insert("status", "needs_you");
        auto pendingGraph = graph;
        pendingGraph.insert("nodes", QJsonArray{write, escalated,
            QJsonObject{{"nodeId", "other"}, {"title", "Other"}, {"status", "failed"}},
            QJsonObject{{"nodeId", "gate"}, {"title", "Pick"}, {"status", "queued"},
                        {"joinMode", "pick_one"}, {"dependsOn", QJsonArray{"write", "other"}}}});
        inject({pendingGraph}, {task("impl", "completed", "graph"), task("review", "needs_you", "graph")});
        QTRY_VERIFY(find("openCollabCanvasBtn_graph"));
        QVERIFY(QMetaObject::invokeMethod(find("openCollabCanvasBtn_graph"), "clicked"));
        auto *canvas = botPane->findChild<QObject *>("orbisBotCollabCanvasModal");
        QVERIFY(canvas);
        QTRY_VERIFY(canvas->property("opened").toBool());
        QVERIFY(!canvas->findChild<QObject *>("botPickWinner"));
        QVERIFY(!canvas->findChild<QObject *>("botOverrideReview"));
        QVERIFY(!find("settleBotItem_impl"));
        QTest::qWait(120);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-06-collab-canvas-dark.png"));
        }
        // A remote cancellation must close an already-open canvas, even from an older Host
        // that still sends stale node, question and previous-round rows.
        pendingGraph.insert("status", "cancelled");
        botPane->setProperty("taskFilter", "all");
        inject({pendingGraph}, {task("impl", "completed"), task("review", "needs_you", "graph"), task("old", "failed", "graph")});
        QTRY_VERIFY(!canvas->property("visible").toBool() && botPane->property("activeCollabGroupId").toString().isEmpty());
        QTRY_VERIFY(botPane->property("workbenchEmpty").toBool() && !decisionDock->isVisible());
        QCOMPARE(botPane->property("completedCount").toInt(), 0);
        QCOMPARE(spotlight->property("botNeedsYou").toInt(), 0);
        QVERIFY(!find("botCollabGroup_graph") && !find("botItem_impl") && !find("botItem_review") && !find("botItem_old"));

        // Unsorted records at narrow width: compare actual layout positions and text bounds,
        // not just the presence of a delegate. Expansion follows the id through a refresh.
        const QString title = QString("修复界面标题与状态栏重叠").repeated(12);
        const QString summary = "<b>第一行</b>\n" + QString("长中文摘要").repeated(18) + "\n/repo/" + QString(240, 'a') + "\n末行";
        const QJsonObject recent{{"id", "recent"}, {"title", title}, {"summary", summary}, {"settledAt", created + 60000},
            {"delivery", QJsonObject{{"target", "main"}, {"commit", "abc"}, {"base", "def"}, {"head", "abc"},
                                     {"checks", "检查通过"}, {"review", "已复核"}}}};
        const QJsonObject empty{{"id", "empty"}, {"title", "空摘要"}, {"summary", ""}, {"settledAt", 0}};
        const QJsonObject finding{{"id", "note"}, {"title", "定位记录"}, {"summary", "线索"}, {"settledAt", created},
            {"finding", QJsonObject{{"base", "123"}, {"source", "/repo/src/a.ts:6"}}}};
        liveSnap.insert("settledRecords", QJsonArray{empty, recent, finding});
        window->resize(820, 720);
        inject({}, {});
        QTRY_VERIFY(find("settledRow_recent") && find("settledRow_empty") && find("settledRow_note"));
        const auto rowsFit = [&] {
            auto *first = find("settledRow_recent");
            auto *second = find("settledRow_note");
            auto *last = find("settledRow_empty");
            if (!first || !second || !last || first->width() < 100 || first->height() <= 0 ||
                first->y() + first->height() >= second->y() || second->y() + second->height() >= last->y()) return false;
            qreal bottom = 0;
            for (const auto &key : {"Title", "Meta", "Summary", "Details"}) {
                auto *label = find(QString("settled%1_recent").arg(key));
                if (!label) return false;
                if (!label->isVisible()) continue;
                const auto pos = label->mapToItem(first, QPointF{});
                if (pos.y() < bottom || pos.x() < 0 || pos.x() + label->width() > first->width() ||
                    label->property("paintedWidth").toReal() > label->width() + 1 ||
                    label->property("paintedHeight").toReal() > label->height() + 1) return false;
                bottom = pos.y() + label->height();
            }
            return bottom > 0 && bottom <= first->height();
        };
        QTRY_VERIFY(rowsFit());
        QCOMPARE(find("settledTitle_recent")->property("text").toString(), title);
        QCOMPARE(find("settledMeta_recent")->property("text").toString(), QString("已合并  2024-02-03 09:08"));
        QCOMPARE(find("settledMeta_note")->property("text").toString(), QString("调研结论  2024-02-03 09:07"));
        QCOMPARE(find("settledMeta_empty")->property("text").toString(), QString("已结项"));
        QVERIFY(!find("settledSummary_empty")->isVisible());
        auto *summaryLabel = find("settledSummary_recent");
        QCOMPARE(summaryLabel->property("text").toString(), summary);
        QCOMPARE(summaryLabel->property("lineCount").toInt(), 2);
        QVERIFY(summaryLabel->property("truncated").toBool());
        const auto collapsedHeight = find("settledRow_recent")->height();
        QVERIFY(QMetaObject::invokeMethod(find("settledToggle_recent"), "clicked"));
        QTRY_VERIFY(find("settledRow_recent")->height() > collapsedHeight && rowsFit());
        QVERIFY(!summaryLabel->property("truncated").toBool() && summaryLabel->property("lineCount").toInt() > 3);
        QVERIFY(!find("settledTitle_recent")->property("truncated").toBool());
        QVERIFY(find("settledDetails_recent")->property("text").toString().contains("main@abc"));
        inject({}, {});
        QTRY_VERIFY(find("settledDetails_recent") && find("settledDetails_recent")->isVisible() && rowsFit());
        QVERIFY(!find("settledDetails_note")->isVisible());
        QVERIFY(QMetaObject::invokeMethod(find("settledToggle_recent"), "clicked"));
        QTRY_VERIFY(find("settledRow_recent")->height() == collapsedHeight && rowsFit());

        // Multi-task desktop layout verification across wide (1440x920), narrow (1020x740), and Sage themes
        if (!shotDir.isEmpty()) {
            const QJsonObject richWrite{
                {"nodeId", "n-impl"}, {"itemId", "rich-impl"}, {"title", "重构工作台双栏布局与状态条"},
                {"role", "implementer"}, {"agentKind", "codex"}, {"status", "completed"},
                {"summary", "完成响应式双栏工作台、决策区与迷你拓扑条实现"}
            };
            const QJsonObject richReview{
                {"nodeId", "n-rev"}, {"itemId", "rich-rev"}, {"title", "核查深浅色阴影与焦点环对比度"},
                {"role", "reviewer"}, {"agentKind", "claude"}, {"status", "running"},
                {"dependsOn", QJsonArray{"n-impl"}}, {"reworkTarget", "n-impl"},
                {"summary", "正在逐项核对 Mist / Sage 四套主题与无障碍读屏标签"}
            };
            const QJsonObject richVerify{
                {"nodeId", "n-ver"}, {"itemId", "rich-ver"}, {"title", "补齐桌面与移动端自动化回归"},
                {"role", "verifier"}, {"agentKind", "codex"}, {"status", "queued"},
                {"dependsOn", QJsonArray{"n-rev"}}
            };
            const QJsonObject richGroup{
                {"groupId", "grp-redesign"}, {"title", "Orbis Bot 全端体验改版与多端一致性审查"},
                {"mode", "review_loop"}, {"status", "running"}, {"currentRound", 2},
                {"createdAt", created}, {"updatedAt", created + 1800000},
                {"nodes", QJsonArray{richWrite, richReview, richVerify}},
                {"sharedArtifacts", QJsonArray{
                    QJsonObject{{"title", "桌面双栏验收快照"}, {"kind", "report"}, {"summary", "宽屏 1440px 与窄窗 1020px 布局零截断"}},
                    QJsonObject{{"title", "变更清单"}, {"kind", "diff"}, {"summary", "Main.qml, OrbisBotPane.qml, OrbisBotCollabCanvas.qml"}}
                }}
            };
            QJsonObject richImplItem = task("rich-impl", "completed", "grp-redesign");
            richImplItem.insert("title", "重构工作台双栏布局与状态条");
            richImplItem.insert("agentKind", "codex");
            richImplItem.insert("summary", "完成桌面双栏与无边框层级卡片重组");
            QJsonObject richRevItem = task("rich-rev", "running", "grp-redesign");
            richRevItem.insert("title", "核查深浅色阴影与焦点环对比度");
            richRevItem.insert("agentKind", "claude");
            richRevItem.insert("summary", "正在校验 4 套主题色彩规范与大字号回流");
            QJsonObject richSolo = task("rich-solo", "needs_you");
            richSolo.insert("title", "清理过期的离线缓存索引并释放磁盘空间");
            richSolo.insert("agentKind", "agy");
            richSolo.insert("summary", "预计回收 1.4 GB 临时构建缓存，需要你确认执行命令");
            richSolo.insert("pendingAction", QJsonObject{
                {"kind", "approval"}, {"requestId", "req-clean"},
                {"prompt", "是否允许清理 packages/host/.cache 下的旧索引文件？"},
                {"commandPreview", "rm -rf packages/host/.cache/stale-index-2026"}
            });
            QJsonObject richWatch = task("rich-watch", "running");
            richWatch.insert("origin", "watched");
            richWatch.insert("title", "跟踪：移动端本地化词条增量同步脚本");
            richWatch.insert("agentKind", "claude");
            richWatch.insert("summary", "正在比对 iOS Localizable.xcstrings 与 Android strings.xml");

            liveSnap.insert("settledRecords", QJsonArray{
                QJsonObject{{"id", "s-1"}, {"title", "工作台卡片点击区域与凸起样式统一"}, {"summary", "三端任务卡整卡含留白点击均可定位原会话，已保留嵌套按钮独立交互。"}, {"settledAt", created + 900000},
                    {"delivery", QJsonObject{{"target", "main"}, {"commit", "e31199c"}, {"checks", "Qt/Swift/Android 单测通过"}, {"review", "已复核"}}}},
                QJsonObject{{"id", "s-2"}, {"title", "梳理动态拓扑 DAG 与协作画布兼容性"}, {"summary", "确认 graph / dag / review_loop / race 节点结构完全兼容。"}, {"settledAt", created + 300000},
                    {"finding", QJsonObject{{"base", "72129e6"}, {"source", "packages/windows-host/src/qml/OrbisBotCollabCanvas.qml"}}}}
            });
            liveSnap.insert("externalSessions", QJsonArray{
                QJsonObject{{"agentKind", "codex"}, {"sessionId", "ext-codex-1"}, {"title", "修复 Relay 重连退避抖动"}, {"cwd", "/Volumes/WD1TB/Orbis/orbis"}, {"watched", false}},
                QJsonObject{{"agentKind", "claude"}, {"sessionId", "ext-claude-2"}, {"title", "分析桌面端离屏渲染性能"}, {"cwd", "/Volumes/WD1TB/Orbis/orbis/packages/windows-host"}, {"watched", false}}
            });

            botPane->setProperty("taskFilter", "all");
            inject({richGroup}, {richImplItem, richRevItem, richSolo, richWatch});

            window->resize(1440, 920);
            prefs->setProperty("material", "mist");
            prefs->setProperty("mode", "light");
            QTest::qWait(180);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-07-workbench-wide-light.png"));

            prefs->setProperty("mode", "dark");
            QTest::qWait(150);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-08-workbench-wide-dark.png"));

            prefs->setProperty("material", "sage");
            prefs->setProperty("mode", "light");
            QTest::qWait(150);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-09-workbench-wide-sage.png"));

            // Open rich collab canvas in wide light mode & verify open-item handoff
            prefs->setProperty("material", "mist");
            prefs->setProperty("mode", "light");
            QTRY_VERIFY(find("openCollabCanvasBtn_grp-redesign"));
            QVERIFY(QMetaObject::invokeMethod(find("openCollabCanvasBtn_grp-redesign"), "clicked"));
            QTRY_VERIFY(canvas->property("opened").toBool());
            QTest::qWait(150);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-10-collab-canvas-light.png"));
            QVERIFY(QMetaObject::invokeMethod(canvas, "close"));
            QTRY_VERIFY(!canvas->property("visible").toBool());

            // Narrow desktop window (1020x760) single-lane graceful collapse
            window->resize(1020, 760);
            QTest::qWait(150);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-11-workbench-narrow-light.png"));
        }

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }

    void botMultiEngineControllerAndUi() {
        const QString nodeBin = QStandardPaths::findExecutable("node");
        QVERIFY2(!nodeBin.isEmpty(), "node executable must be on PATH");

        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString runtimeRoot = temp.path();
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        const QString projAlpha = temp.filePath("proj-alpha");
        const QString projBeta = temp.filePath("proj-beta");
        QDir().mkpath(runtimeRoot + "/packages/host/dist");
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);
        QDir().mkpath(projAlpha);
        QDir().mkpath(projBeta);

        {
            QSettings appearance(dataDir + "/appearance.ini", QSettings::IniFormat);
            appearance.beginGroup("Appearance");
            appearance.setValue("material", "mist");
            appearance.setValue("mode", "light");
            appearance.endGroup();
        }

        // Deterministic fixture bridge that records bot.create / bot.save params and serves 5 engine options.
        {
            QFile bridgeFile(runtimeRoot + "/packages/host/dist/desktop-bridge.js");
            QVERIFY(bridgeFile.open(QIODevice::WriteOnly));
            bridgeFile.write(R"JS(
const fs = require("node:fs"), path = require("node:path");
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
const callsPath = path.join(__dirname, "bot-calls.jsonl");
const availableEngines = [
  { kind: "orbis", label: "Orbis Bot", ready: true },
  { kind: "claude", label: "Claude Code", ready: true },
  { kind: "codex", label: "Codex", ready: true },
  { kind: "agy", label: "Antigravity", ready: false, reason: "未配置认证" },
  { kind: "pi", label: "Pi", ready: false, reason: "未安装 CLI" }
];
const bots = {
  default: {
    id: "default", name: "Orbis Bot", avatarId: "mochi", enabled: true, status: "idle",
    runtimeId: "orbis-bot", sessionId: "s-default", homeDir: path.join(__dirname, "home-default"),
    engineKind: "orbis", modelReady: false, modelLabel: null, modelId: null,
    supportedThinkingLevels: ["low", "medium", "high"], thinkingLevel: "medium",
    projectDirs: [], isDefault: true, revision: 1, soul: "", memory: ""
  }
};
let nextBotSeq = 1;
const summaries = () => Object.values(bots).map(b => ({
  id: b.id, name: b.name, avatarId: b.avatarId, enabled: b.enabled, status: b.status,
  runtimeId: b.runtimeId, sessionId: b.sessionId, homeDir: b.homeDir,
  engineKind: b.engineKind, modelReady: b.modelReady, modelLabel: b.modelLabel,
  thinkingLevel: b.thinkingLevel, runningCount: 0, needsYouCount: 0,
  updatedAt: 1764547200000, isDefault: b.isDefault, projectDirs: b.projectDirs
}));
const snapshotFor = id => {
  const b = bots[id] || bots.default;
  return {
    botId: b.id, isDefault: b.isDefault, revision: b.revision, enabled: b.enabled,
    name: b.name, avatarId: b.avatarId, availableAgents: ["claude", "codex"],
    homeDir: b.homeDir, worktreeRoot: null, sessionId: b.sessionId, runtimeId: b.runtimeId,
    status: b.status, soul: b.soul, memory: b.memory, runningCount: 0, needsYouCount: 0,
    items: [], collabGroups: [], settledRecords: [], modelId: b.modelId,
    modelLabel: b.modelLabel, modelReady: b.modelReady, engineKind: b.engineKind,
    availableEngines, availableModels: [], supportedThinkingLevels: b.supportedThinkingLevels,
    thinkingLevel: b.thinkingLevel, projectDirs: b.projectDirs, knownDirectories: [],
    bots: summaries()
  };
};
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === "bot.create" || method === "bot.save") {
    fs.appendFileSync(callsPath, JSON.stringify({ method, params }) + "\n");
  }
  if (method === "initialize") {
    return out({
      id,
      result: {
        hostId: "fixture-host", hostName: "fixture-host", nodeVersion: process.version,
        devices: [], agentVersionRequirements: {}, agentEnablement: { revision: 1, agents: [] },
        hostBot: snapshotFor("default")
      }
    });
  }
  if (method === "detect") return out({ id, result: [] });
  if (method === "bot.read") return out({ id, result: { snapshot: snapshotFor(params.botId || "default") } });
  if (method === "bot.create") {
    const botId = "bot-" + (nextBotSeq++);
    bots[botId] = {
      id: botId, name: params.name || botId, avatarId: params.avatarId || "rocket",
      enabled: true, status: "idle", runtimeId: "orbis-bot:" + botId, sessionId: "s-" + botId,
      homeDir: path.join(__dirname, "home-" + botId), engineKind: params.engineKind || "orbis",
      modelReady: false, modelLabel: null, modelId: null,
      supportedThinkingLevels: ["low", "medium", "high"], thinkingLevel: "medium",
      projectDirs: Array.isArray(params.projectDirs) ? params.projectDirs : [],
      isDefault: false, revision: 1, soul: "", memory: ""
    };
    return out({ id, result: { status: "applied", snapshot: snapshotFor(botId) } });
  }
  if (method === "bot.save") {
    const b = bots[params.botId || "default"] || bots.default;
    if (typeof params.engineKind === "string" && params.engineKind) b.engineKind = params.engineKind;
    b.revision += 1;
    return out({ id, result: { status: "applied", snapshot: snapshotFor(b.id) } });
  }
  if (method === "shutdown") { out({ id, result: {} }); return process.exit(0); }
  out({ id, result: {} });
});
)JS");
        }

        const auto readBotCalls = [&]() {
            QList<QJsonObject> calls;
            QFile f(runtimeRoot + "/packages/host/dist/bot-calls.jsonl");
            if (f.open(QIODevice::ReadOnly)) {
                for (const auto &line : f.readAll().split('\n')) {
                    const auto trimmed = line.trimmed();
                    if (!trimmed.isEmpty()) calls.append(QJsonDocument::fromJson(trimmed).object());
                }
            }
            return calls;
        };

        HostController controller(runtimeRoot, dataDir, stateDir, dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_settings.setValue("runHost", false);
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_qa_bot";

        QQmlApplicationEngine engine;
        QList<QQmlError> qmlWarnings;
        QObject::connect(&engine, &QQmlApplicationEngine::warnings, &engine, [&qmlWarnings](const QList<QQmlError> &w) {
            qmlWarnings.append(w);
        });
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());

        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1180, 860);
        QVERIFY(QTest::qWaitForWindowExposed(window));

        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 15000);
        QVERIFY2(!controller.hostBot().contains("spawnMode") && !controller.hostBot().contains("agentKind"),
                 "v1 spawnMode and agentKind must remain absent from hostBot snapshot");
        QCOMPARE(controller.hostBot().value("engineKind").toString(), QString("orbis"));
        QCOMPARE(controller.hostBot().value("availableEngines").toList().size(), 5);

        // 1. HostController::createBot forwards engineKind in "bot.create" params
        controller.createBot(QStringLiteral("Claude 架构师"), {}, {}, {}, QStringLiteral("rocket"),
                             QVariantList{projAlpha}, QStringLiteral("claude"));
        QTRY_VERIFY_WITH_TIMEOUT(controller.selectedBotId() == QStringLiteral("bot-1") && !controller.busy(), 10000);
        {
            const auto calls = readBotCalls();
            QVERIFY(!calls.isEmpty());
            const auto last = calls.last();
            QCOMPARE(last.value("method").toString(), QString("bot.create"));
            QCOMPARE(last.value("params").toObject().value("engineKind").toString(), QString("claude"));
            QCOMPARE(last.value("params").toObject().value("name").toString(), QString("Claude 架构师"));
        }
        QCOMPARE(controller.hostBot().value("engineKind").toString(), QString("claude"));

        // 2. HostController::applyHostBot merges availableEngines from non-selected bot snapshot
        {
            QJsonArray updatedEngines{
                QJsonObject{{"kind", "orbis"}, {"label", "Orbis Bot"}, {"ready", true}},
                QJsonObject{{"kind", "claude"}, {"label", "Claude Code"}, {"ready", true}},
                QJsonObject{{"kind", "codex"}, {"label", "Codex"}, {"ready", true}},
                QJsonObject{{"kind", "agy"}, {"label", "Antigravity"}, {"ready", false}, {"reason", "未配置认证"}},
                QJsonObject{{"kind", "pi"}, {"label", "Pi"}, {"ready", true}}
            };
            controller.applyHostBot(QJsonObject{
                {"botId", "bot-other"},
                {"revision", 1},
                {"availableEngines", updatedEngines}
            }, false);
            QCOMPARE(controller.selectedBotId(), QString("bot-1"));
            const auto mergedEngines = controller.hostBot().value("availableEngines").toList();
            QCOMPARE(mergedEngines.size(), 5);
            QCOMPARE(mergedEngines.at(4).toMap().value("kind").toString(), QString("pi"));
            QCOMPARE(mergedEngines.at(4).toMap().value("ready").toBool(), true);

            // Restore pi to unready for UI verification below
            QJsonArray restoredEngines = updatedEngines;
            restoredEngines.replace(4, QJsonObject{{"kind", "pi"}, {"label", "Pi"}, {"ready", false}, {"reason", "未安装 CLI"}});
            controller.applyHostBot(QJsonObject{
                {"botId", "bot-other"},
                {"revision", 2},
                {"availableEngines", restoredEngines}
            }, false);
        }

        // 3. HostController::selectBot preserves engineKind (default "orbis") & availableEngines optimistically
        controller.selectBot(QStringLiteral("default"));
        QTRY_VERIFY_WITH_TIMEOUT(controller.selectedBotId() == QStringLiteral("default")
                                 && controller.hostBot().value("botId").toString() == QStringLiteral("default")
                                 && !controller.activityKinds().contains("botRead"), 10000);
        controller.m_botSnapshots.remove(QStringLiteral("bot-1"));
        controller.selectBot(QStringLiteral("bot-1"));
        QCOMPARE(controller.hostBot().value("botId").toString(), QString("bot-1"));
        QCOMPARE(controller.hostBot().value("engineKind").toString(), QString("claude"));
        QCOMPARE(controller.hostBot().value("availableEngines").toList().size(), 5);
        QTRY_VERIFY_WITH_TIMEOUT(!controller.activityKinds().contains("botRead"), 10000);

        {
            auto botsList = controller.hostBot().value("bots").toList();
            botsList.append(QVariantMap{
                {"id", QString("bot-no-engine")},
                {"name", QString("默认底座 Bot")},
                {"enabled", true},
                {"status", QString("idle")},
                {"runtimeId", QString("orbis-bot:bot-no-engine")},
                {"runningCount", 0},
                {"needsYouCount", 0}
            });
            controller.m_hostBot.insert(QStringLiteral("bots"), botsList);
            controller.m_hostBot.insert(QStringLiteral("memoryTopics"), QVariantList{
                QVariantMap{{"topic", QString("leaked")}, {"content", QString("previous bot topic")}}
            });
            controller.m_hostBot.insert(QStringLiteral("modelReady"), false);
            controller.m_hostBot.insert(QStringLiteral("modelLabel"), QString("Leaked Model"));
            controller.m_hostBot.insert(QStringLiteral("thinkingLevel"), QString("high"));
            controller.m_botSnapshots.remove(QStringLiteral("bot-no-engine"));
            controller.selectBot(QStringLiteral("bot-no-engine"));
            QCOMPARE(controller.hostBot().value("botId").toString(), QString("bot-no-engine"));
            QCOMPARE(controller.hostBot().value("engineKind").toString(), QString("orbis"));
            QCOMPARE(controller.hostBot().value("availableEngines").toList().size(), 5);
            QVERIFY(!controller.hostBot().contains("memoryTopics"));
            QCOMPARE(controller.hostBot().value("modelReady").toBool(), true);
            QVERIFY(!controller.hostBot().contains("modelLabel"));
            QVERIFY(!controller.hostBot().contains("thinkingLevel"));
            QTRY_VERIFY_WITH_TIMEOUT(!controller.activityKinds().contains("botRead"), 10000);
        }

        controller.selectBot(QStringLiteral("default"));
        QTRY_VERIFY_WITH_TIMEOUT(controller.selectedBotId() == QStringLiteral("default")
                                 && controller.hostBot().value("botId").toString() == QStringLiteral("default")
                                 && !controller.activityKinds().contains("botRead"), 10000);

        // 4. Navigate to OrbisBotPane (page 7)
        auto *botNavBtn = findVisualItem(window->contentItem(), "page-button-7");
        QVERIFY(botNavBtn && botNavBtn->isVisible());
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          botNavBtn->mapToScene(botNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 7);

        auto *botPane = findVisualItem(window->contentItem(), "orbisBotPane");
        QTRY_VERIFY_WITH_TIMEOUT(botPane && botPane->isVisible() && botPane->property("loadedRevision").toInt() >= 0, 5000);

        const QString shotDir = qEnvironmentVariable("ORBIS_BOT_SCREENSHOT_DIR");
        auto saveMultiShot = [&](const QString &fileName) {
            if (shotDir.isEmpty()) return;
            QDir().mkpath(shotDir);
            QTest::qWait(180);
            QVERIFY2(window->grabWindow().save(shotDir + "/" + fileName),
                     qPrintable("Failed to save screenshot: " + fileName));
        };

        auto *modelSelectBtn = findVisualItem(botPane, "botModelSelectBtn");
        auto *engineBadgeBtn = findVisualItem(botPane, "botEngineBadgeBtn");
        auto *statusLabel = findVisualItem(botPane, "botStatusLabel");
        QVERIFY(modelSelectBtn && engineBadgeBtn && statusLabel);
        QTRY_VERIFY(modelSelectBtn->isVisible());
        QVERIFY(!engineBadgeBtn->isVisible());
        QCOMPARE(statusLabel->property("text").toString(), QString("等待配置模型"));

        // Roster shows engine badge for non-orbis bot-1 ("claude") and hides it for default ("orbis")
        QTRY_VERIFY(findVisualItem(botPane, "botRosterEngineBadge_default") != nullptr
                    && findVisualItem(botPane, "botRosterEngineBadge_bot-1") != nullptr);
        QVERIFY(!findVisualItem(botPane, "botRosterEngineBadge_default")->isVisible());
        QVERIFY(findVisualItem(botPane, "botRosterEngineBadge_bot-1")->isVisible());
        saveMultiShot(QStringLiteral("desktop-01-orbis-hero-and-roster.png"));

        // 5. createBotPopup: shows 5 engine options, disables unready options, submits selected engineKind
        auto *createBotBtn = findVisualItem(botPane, "createBotBtn");
        QVERIFY(createBotBtn && createBotBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(createBotBtn, "clicked"));
        auto *createPopup = botPane->findChild<QObject *>("createBotPopup");
        QVERIFY(createPopup);
        QTRY_VERIFY(createPopup->property("visible").toBool());
        auto *createPopupContent = createPopup->property("contentItem").value<QQuickItem *>();
        QVERIFY(createPopupContent);

        auto *createEnginePicker = findVisualItem(createPopupContent, "createBotEnginePicker");
        QVERIFY(createEnginePicker && createEnginePicker->isVisible());
        auto *createOptOrbis = findVisualItem(createPopupContent, "createBotEngineOpt_orbis");
        auto *createOptClaude = findVisualItem(createPopupContent, "createBotEngineOpt_claude");
        auto *createOptCodex = findVisualItem(createPopupContent, "createBotEngineOpt_codex");
        auto *createOptAgy = findVisualItem(createPopupContent, "createBotEngineOpt_agy");
        auto *createOptPi = findVisualItem(createPopupContent, "createBotEngineOpt_pi");
        QVERIFY(createOptOrbis && createOptClaude && createOptCodex && createOptAgy && createOptPi);
        QVERIFY(createOptOrbis->isEnabled() && createOptClaude->isEnabled() && createOptCodex->isEnabled());
        QVERIFY(!createOptAgy->isEnabled() && !createOptPi->isEnabled());

        QVERIFY(QMetaObject::invokeMethod(createOptAgy, "clicked"));
        QCOMPARE(createPopup->property("selectedEngineKind").toString(), QString("orbis"));

        QVERIFY(QMetaObject::invokeMethod(createOptCodex, "clicked"));
        QCOMPARE(createPopup->property("selectedEngineKind").toString(), QString("codex"));

        QVERIFY(QMetaObject::invokeMethod(createPopup, "addDirs",
                                          Q_ARG(QVariant, QVariant::fromValue(QStringList{projBeta}))));
        auto *newBotNameField = findVisualItem(createPopupContent, "newBotNameField");
        auto *confirmCreateBotBtn = findVisualItem(createPopupContent, "confirmCreateBotBtn");
        QVERIFY(newBotNameField && confirmCreateBotBtn);
        newBotNameField->setProperty("text", QStringLiteral("Codex 专员"));
        QVERIFY(confirmCreateBotBtn->isEnabled());
        saveMultiShot(QStringLiteral("desktop-02-create-bot-5-engines.png"));
        QVERIFY(QMetaObject::invokeMethod(confirmCreateBotBtn, "clicked"));
        QTRY_VERIFY(!createPopup->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(controller.selectedBotId() == QStringLiteral("bot-2") && !controller.busy(), 10000);
        {
            const auto calls = readBotCalls();
            QVERIFY(!calls.isEmpty());
            const auto last = calls.last();
            QCOMPARE(last.value("method").toString(), QString("bot.create"));
            QCOMPARE(last.value("params").toObject().value("engineKind").toString(), QString("codex"));
        }
        QTRY_VERIFY(!modelSelectBtn->isVisible() && engineBadgeBtn->isVisible());
        QTRY_COMPARE(statusLabel->property("text").toString(), QString("空闲"));
        auto *projDirChip0 = findVisualItem(botPane, "botProjectDirChip_0");
        QTRY_VERIFY(projDirChip0 && projDirChip0->isVisible());
        {
            const QPointF badgeCenter = engineBadgeBtn->mapToScene(QPointF(engineBadgeBtn->width() / 2.0, engineBadgeBtn->height() / 2.0));
            const QPointF statusCenter = statusLabel->mapToScene(QPointF(statusLabel->width() / 2.0, statusLabel->height() / 2.0));
            const QPointF dirChipTop = projDirChip0->mapToScene(QPointF(0.0, 0.0));
            QVERIFY2(qAbs(badgeCenter.y() - statusCenter.y()) <= 6.0,
                     qPrintable(QString("Expected engineBadgeBtn in title row with statusLabel, badgeY=%1 statusY=%2")
                                    .arg(badgeCenter.y()).arg(statusCenter.y())));
            QVERIFY2(badgeCenter.y() < dirChipTop.y(),
                     qPrintable(QString("Expected engineBadgeBtn above project dir chip row, badgeY=%1 dirTopY=%2")
                                    .arg(badgeCenter.y()).arg(dirChipTop.y())));
        }
        QTRY_VERIFY(findVisualItem(botPane, "botRosterEngineBadge_bot-2") != nullptr
                    && findVisualItem(botPane, "botRosterEngineBadge_bot-2")->isVisible());
        saveMultiShot(QStringLiteral("desktop-03-codex-hero-and-roster.png"));

        // 6. botSettingsPopup: switch default Bot from "orbis" -> "claude" via confirmation dialog,
        // verify botSettingsModelBtn & botModelSelectBtn & thinking chips hide while botEngineBadgeBtn stays visible
        controller.selectBot(QStringLiteral("default"));
        QTRY_VERIFY_WITH_TIMEOUT(controller.selectedBotId() == QStringLiteral("default")
                                 && controller.hostBot().value("botId").toString() == QStringLiteral("default")
                                 && !controller.activityKinds().contains("botRead"), 10000);
        QTRY_VERIFY(modelSelectBtn->isVisible() && !engineBadgeBtn->isVisible());

        auto *openSettingsBtn = findVisualItem(botPane, "openBotSettingsBtn");
        QVERIFY(openSettingsBtn && openSettingsBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(openSettingsBtn, "clicked"));
        auto *botSettingsPopup = botPane->findChild<QObject *>("botSettingsPopup");
        QVERIFY(botSettingsPopup);
        QTRY_VERIFY(botSettingsPopup->property("visible").toBool());
        auto *settingsPopupContent = botSettingsPopup->property("contentItem").value<QQuickItem *>();
        QVERIFY(settingsPopupContent);

        auto *settingsEnginePicker = findVisualItem(settingsPopupContent, "botSettingsEnginePicker");
        auto *settingsModelBtn = findVisualItem(settingsPopupContent, "botSettingsModelBtn");
        auto *settingsOptClaude = findVisualItem(settingsPopupContent, "botSettingsEngineOpt_claude");
        auto *settingsOptAgy = findVisualItem(settingsPopupContent, "botSettingsEngineOpt_agy");
        auto *settingsOptPi = findVisualItem(settingsPopupContent, "botSettingsEngineOpt_pi");
        QVERIFY(settingsEnginePicker && settingsEnginePicker->isVisible());
        QVERIFY(settingsModelBtn && settingsModelBtn->isVisible());
        QVERIFY(settingsOptClaude && settingsOptClaude->isEnabled());
        QVERIFY(settingsOptAgy && !settingsOptAgy->isEnabled());
        QVERIFY(settingsOptPi && !settingsOptPi->isEnabled());
        saveMultiShot(QStringLiteral("desktop-04-settings-orbis-engines.png"));

        QVERIFY(QMetaObject::invokeMethod(settingsOptClaude, "clicked"));
        auto *confirmSwitchDialog = botPane->findChild<QObject *>("confirmEngineSwitchDialog");
        QVERIFY(confirmSwitchDialog);
        QTRY_VERIFY(confirmSwitchDialog->property("visible").toBool());
        saveMultiShot(QStringLiteral("desktop-05-confirm-engine-switch.png"));
        auto *confirmSwitchBtn = confirmSwitchDialog->findChild<QObject *>("confirmEngineSwitchBtn");
        QVERIFY(confirmSwitchBtn);
        QCOMPARE(confirmSwitchBtn->property("text").toString(), QString("确认切换"));
        QVERIFY(QMetaObject::invokeMethod(confirmSwitchBtn, "clicked"));
        QTRY_VERIFY(!confirmSwitchDialog->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("engineKind").toString() == QStringLiteral("claude")
                                 && !controller.busy(), 10000);
        {
            const auto calls = readBotCalls();
            QVERIFY(!calls.isEmpty());
            const auto last = calls.last();
            QCOMPARE(last.value("method").toString(), QString("bot.save"));
            QCOMPARE(last.value("params").toObject().value("engineKind").toString(), QString("claude"));
        }

        // On claude engine: model button and thinking chips are hidden; engine picker & header engine pill stay visible
        QTRY_VERIFY(!settingsModelBtn->isVisible());
        QVERIFY(settingsEnginePicker->isVisible());
        saveMultiShot(QStringLiteral("desktop-06-settings-claude-no-orbis-model.png"));
        {
            QJsonObject claudeWithThinking = QJsonObject::fromVariantMap(controller.hostBot());
            claudeWithThinking.insert("revision", claudeWithThinking.value("revision").toInt() + 1);
            claudeWithThinking.insert("modelReady", true);
            claudeWithThinking.insert("supportedThinkingLevels", QJsonArray{"low", "medium", "high"});
            claudeWithThinking.insert("thinkingLevel", "high");
            controller.applyHostBot(claudeWithThinking);
            QTRY_VERIFY(!settingsModelBtn->isVisible());
            auto *thinkHighBtn = findVisualItem(settingsPopupContent, "botThinkingBtn_high");
            QVERIFY(!thinkHighBtn || !thinkHighBtn->isVisible());
        }

        auto *closeBotSettingsBtn = findVisualItem(settingsPopupContent, "closeBotSettingsBtn");
        QVERIFY(closeBotSettingsBtn);
        QVERIFY(QMetaObject::invokeMethod(closeBotSettingsBtn, "clicked"));
        QTRY_VERIFY(!botSettingsPopup->property("visible").toBool());

        QTRY_VERIFY(!modelSelectBtn->isVisible());
        QVERIFY(engineBadgeBtn->isVisible());
        QCOMPARE(statusLabel->property("text").toString(), QString("空闲"));

        // Clicking header engine badge opens botSettingsPopup
        QVERIFY(QMetaObject::invokeMethod(engineBadgeBtn, "clicked"));
        QTRY_VERIFY(botSettingsPopup->property("visible").toBool());
        QVERIFY(QMetaObject::invokeMethod(closeBotSettingsBtn, "clicked"));
        QTRY_VERIFY(!botSettingsPopup->property("visible").toBool());

        // Switching to an unready external engine ("pi" with ready: false, reason: "未安装 CLI")
        // shows the unavailability reason on botStatusLabel instead of falsely showing "空闲",
        // and QML memoryTopics handles QVariantList without Array.isArray rejecting it.
        {
            QJsonObject unreadyPi = QJsonObject::fromVariantMap(controller.hostBot());
            unreadyPi.insert("revision", unreadyPi.value("revision").toInt() + 1);
            unreadyPi.insert("engineKind", QStringLiteral("pi"));
            unreadyPi.insert("memoryTopics", QJsonArray{
                QJsonObject{{"topic", "ops"}, {"content", "- keep worktree\n"}}
            });
            controller.applyHostBot(unreadyPi);
            QTRY_VERIFY(!modelSelectBtn->isVisible() && engineBadgeBtn->isVisible());
            QTRY_COMPARE(statusLabel->property("text").toString(), QString("未安装 CLI"));
            QCOMPARE(engineBadgeBtn->property("engineUnavailable").toBool(), true);
            saveMultiShot(QStringLiteral("desktop-07-unready-pi-warning.png"));

            auto *docsPopup = botPane->findChild<QObject *>("botDocsPopup");
            QVERIFY(docsPopup);
            QVERIFY(QMetaObject::invokeMethod(docsPopup, "syncFromSnapshot", Q_ARG(QVariant, true)));
            docsPopup->setProperty("activeDocKey", QStringLiteral("topic:ops"));
            QCOMPARE(docsPopup->property("activeTopicDraft").toString(), QStringLiteral("- keep worktree\n"));
            docsPopup->setProperty("activeDocKey", QStringLiteral("soul"));
        }

        QVERIFY2(!controller.hostBot().contains("spawnMode") && !controller.hostBot().contains("agentKind"),
                 "v1 spawnMode and agentKind must remain absent after engine switching");
        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }

    void workChannelsStayVisibleAndScopedToSelectedBot() {
        const QString nodeBin = QStandardPaths::findExecutable("node");
        QVERIFY2(!nodeBin.isEmpty(), "node executable must be on PATH");

        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString runtimeRoot = temp.path();
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        QDir().mkpath(runtimeRoot + "/packages/host/dist");
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);
        // Exercise the actual JSON -> QVariantList -> QML path, without opening a real mailbox.
        {
            QFile bridgeFile(runtimeRoot + "/packages/host/dist/desktop-bridge.js");
            QVERIFY(bridgeFile.open(QIODevice::WriteOnly));
            bridgeFile.write(R"JS(
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
let revision = 1;
let connectors = [{ id: "qq", label: "QQ 邮箱", kind: "email", enabled: true, status: "idle",
  config: {kind:"email", preset:"qq", address:"demo@qq.com", allowedSenders:["guest@test.com"]},
  configuredSecretKeys:["password"], access:{ownerIds:["owner"]} }];
const bots = [{id:"default", name:"Default", isDefault:true}, {id:"other", name:"Other"}];
const snapshot = (botId = "default") => ({ botId, bots, revision, enabled:true, name:botId,
  items:[], collabGroups:[], settledRecords:[], connectors:botId === "default" ? connectors : [] });
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const { id, method, params:p = {} } = JSON.parse(line);
  if (method === "initialize") return out({ id, result:{hostId:"fixture", devices:[], hostBot:snapshot()} });
  if (method === "bot.read") return out({ id, result:{snapshot:snapshot(p.botId)} });
  if (method === "bot.connector.upsert" && p.config.kind === "webhook")
    return out({id, result:{status:"applied", generatedSigningSecret:"fixture-only"}});
  if (method === "bot.connector.upsert" && p.label === "Rejected")
    return out({id, result:{status:"conflict", message:"fixture conflict"}});
  if (p.secrets) {
    const ok = p.config.authMethod === "xoauth2" && p.secrets.oauthAccessToken?.length === 4096 && !("password" in p.secrets);
    if (method === "bot.connector.test") return out({id, result:{connectorTest:{kind:"email", ok, detail:"OAuth"}}});
    return out({id, result:{status:"error", message:ok ? "fixture token checked" : "bad token patch"}});
  }
  if (method === "bot.connector.test" && p.connectorId === "qq" && p.botId === "default")
    return out({ id, result:{connectorTest:{connectorId:"qq", kind:"email", ok:true, latencyMs:42, detail:"OK"}} });
  if (p.botId === "default" && p.expectedRevision === revision && p.connectorId === "qq") {
    if (method === "bot.connector.remove") connectors = [];
    if (method === "bot.connector.upsert" && !p.secrets && p.config.address === "demo@qq.com" &&
        p.access.ownerIds[0] === "owner" && p.config.allowedSenders[0] === "guest@test.com")
      connectors = [{...connectors[0], ...p}];
    if (p.label === "Inbox") {
      connectors[0].config.authMethod = "xoauth2";
      connectors[0].configuredSecretKeys = ["oauthAccessToken"];
    }
    revision++;
    return out({id, result:{status:"applied", snapshot:snapshot()}});
  }
  if (method === "shutdown") process.exit(0);
  out({id, result:{}});
});
)JS");
        }
        HostController controller(runtimeRoot, dataDir, stateDir, dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_settings.setValue("runHost", false);
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_qa_bot";

        QQmlApplicationEngine engine;
        QList<QQmlError> qmlWarnings;
        QObject::connect(&engine, &QQmlApplicationEngine::warnings, &engine, [&qmlWarnings](const QList<QQmlError> &w) {
            qmlWarnings.append(w);
        });
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());

        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1180, 860);
        QVERIFY(QTest::qWaitForWindowExposed(window));

        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 15000);

        // Navigate to OrbisBotPane (page 7)
        auto *botNavBtn = findVisualItem(window->contentItem(), "page-button-7");
        QVERIFY(botNavBtn && botNavBtn->isVisible());
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          botNavBtn->mapToScene(botNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 7);

        auto *botPane = findVisualItem(window->contentItem(), "orbisBotPane");
        QTRY_VERIFY_WITH_TIMEOUT(botPane && botPane->isVisible() && botPane->property("loadedRevision").toInt() >= 0, 5000);

        auto *section = findVisualItem(botPane, "botHomeConnectorsSection");
        QVERIFY(section);
        QTRY_COMPARE(controller.hostBot().value("connectors").toList().size(), 1);
        const auto item = [section](const QString &name) { return findVisualItem(section, name); };
        const auto click = [](QQuickItem *button) {
            return button && button->isVisible() && button->isEnabled() && QMetaObject::invokeMethod(button, "clicked");
        };
        QTRY_VERIFY(item("connectorRow_qq") && item("connectorRow_qq")->isVisible() && item("connectorRow_qq")->height() > 48);
        QVERIFY(item("connectorAccount_qq")->width() > 80);
        QCOMPARE(item("connectorAccount_qq")->property("text").toString(), QString("demo@qq.com"));
        QCOMPARE(item("connectorCount")->property("text").toString(), QString("1/1"));
        const auto capture = [window](const QString &name) {
            const auto dir = qEnvironmentVariable("ORBIS_CONNECTOR_SCREENSHOT_DIR");
            if (dir.isEmpty()) return;
            QDir().mkpath(dir);
            QTest::qWait(150);
            QVERIFY(window->grabWindow().save(dir + "/" + name + ".png"));
        };
        const auto hitTarget = [](QQuickItem *control) {
            return control && control->isVisible() && control->width() >= 48 && control->height() >= 48;
        };
        for (const auto name : {"addConnector", "testConnector_qq", "editConnector_qq", "toggleConnector_qq"})
            QTRY_VERIFY2(hitTarget(item(name)), name);
        capture("channels");
        // A cold switch must clear the previous Bot's account before bot.read completes.
        controller.m_botSnapshots.remove("other");
        controller.selectBot("other");
        QVERIFY(controller.hostBot().value("connectors").toList().isEmpty());
        QTRY_VERIFY(!controller.busy() && !item("connectorRow_qq"));
        QVERIFY(item("quickAddConnector_email")->isVisible());
        QTRY_VERIFY(hitTarget(item("quickAddConnector_email")));
        capture("empty");
        controller.selectBot("default");
        QTRY_VERIFY(!controller.busy() && item("connectorRow_qq"));
        // Click above the compact visual face, not its centre or the synthetic clicked signal.
        const auto clickTopEdge = [window](QQuickItem *button) {
            QVERIFY(button && button->isVisible() && button->isEnabled());
            QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                              button->mapToScene(QPointF(button->width() / 2, 2)).toPoint());
        };
        QTRY_VERIFY(hitTarget(item("testConnector_qq")));
        clickTopEdge(item("testConnector_qq"));
        QTRY_VERIFY(controller.botConnectorTestResult().value("ok").toBool());
        QTRY_VERIFY(item("connectorListFeedback")->isVisible());
        capture("feedback");
        clickTopEdge(item("toggleConnector_qq"));
        QTRY_COMPARE(item("connectorCount")->property("text").toString(), QString("0/1"));
        QVERIFY(click(item("editConnector_qq")));
        auto *popup = section->findChild<QObject *>("botConnectorEditorPopup");
        QVERIFY(popup);
        auto *content = popup->property("contentItem").value<QQuickItem *>();
        QTRY_VERIFY(content && content->isVisible());
        QCOMPARE(popup->property("emailAddress").toString(), QString("demo@qq.com"));
        QCOMPARE(popup->property("emailAllowedSenders").toString(), QString("guest@test.com"));
        QCOMPARE(popup->property("accessOwnerIds").toString(), QString("owner"));
        for (const auto name : {"saveConnector", "deleteConnector", "testConnectorDraft", "connectorEnabled",
                                "connectorChoice_emailPreset_qq", "connectorSetting_emailAllowDirectSend"})
            QTRY_VERIFY2(hitTarget(findVisualItem(content, name)), name);
        capture("editor");
        const auto reject = [&](const char *field, const QString &invalid) {
            const auto original = popup->property(field);
            QVERIFY(popup->setProperty(field, invalid));
            const int nextId = controller.m_nextId;
            for (const auto action : {"testConnectorDraft", "saveConnector"}) {
                QVERIFY(click(findVisualItem(content, action)));
                QCOMPARE(controller.m_nextId, nextId);
                QVERIFY(content->isVisible());
                QVERIFY(!popup->property("validationError").toString().isEmpty());
                QCOMPARE(popup->property(field).toString(), invalid);
            }
            QVERIFY(popup->setProperty(field, original));
        };
        const auto ids = [](int count) {
            QStringList result;
            for (int i = 0; i < count; ++i) result << QString::number(i);
            return result.join(',');
        };
        reject("labelText", QString(129, 'x'));
        for (const auto address : {"@", "a@", "a b@c", "a@@b"}) reject("emailAddress", address);
        reject("emailAddress", QString(255, 'a') + "@b");
        reject("accessOwnerIds", ids(33));
        reject("accessWhoCanAsk", ids(257));
        reject("accessAllowedChats", ids(129));
        reject("accessAllowedChats", QString(161, 'x'));
        reject("emailAllowedSenders", ids(129));
        reject("emailPassword", QString(513, 'x'));
        reject("emailImapPort", "65536");
        reject("emailSmtpPort", "0");
        reject("emailPollMinutes", "1441");
        QVERIFY(popup->setProperty("labelText", "Rejected"));
        QVERIFY(click(findVisualItem(content, "saveConnector")));
        QVERIFY(popup->property("saving").toBool());
        for (const auto name : {"connectorField_labelText", "connectorEnabled", "connectorChoice_emailPreset_qq", "saveConnector"}) {
            auto *control = findVisualItem(content, name);
            QVERIFY(control && !control->isEnabled());
        }
        QTRY_COMPARE(popup->property("validationError").toString(), QString("fixture conflict"));
        QVERIFY(content->isVisible() && content->isEnabled());
        QCOMPARE(popup->property("labelText").toString(), QString("Rejected"));
        auto *nameField = findVisualItem(content, "connectorField_labelText");
        QVERIFY(nameField && nameField->isVisible());
        nameField->forceActiveFocus();
        QTest::keyClick(window, Qt::Key_A, Qt::ControlModifier);
        for (char key : QByteArray("Inbox")) QTest::keyClick(window, key);
        QTRY_COMPARE(popup->property("labelText").toString(), QString("Inbox"));
        QVERIFY(click(findVisualItem(content, "saveConnector")));
        QTRY_COMPARE(item("connectorName_qq")->property("text").toString(), QString("Inbox"));
        QVERIFY(click(item("editConnector_qq")));
        QTRY_VERIFY(content->isVisible());
        QVERIFY(popup->property("oauth").toBool());
        reject("emailPassword", QString(4097, 'x'));
        QVERIFY(popup->setProperty("emailPassword", QString(4096, 'x')));
        QVERIFY(click(findVisualItem(content, "testConnectorDraft")));
        QTRY_COMPARE(controller.botConnectorTestResult().value("detail").toString(), QString("OAuth"));
        QVERIFY(controller.botConnectorTestResult().value("ok").toBool());
        QVERIFY(click(findVisualItem(content, "saveConnector")));
        QTRY_COMPARE(popup->property("validationError").toString(), QString("fixture token checked"));
        QVERIFY(content->isVisible());
        QVERIFY(QMetaObject::invokeMethod(popup, "close"));
        QVERIFY(click(item("editConnector_qq")));
        QTRY_VERIFY(content->isVisible());
        QCOMPARE(popup->property("emailPassword").toString(), QString());
        QVERIFY(click(findVisualItem(content, "deleteConnector")));
        QVERIFY(item("connectorRow_qq"));
        capture("delete");
        QVERIFY(click(findVisualItem(content, "confirmDeleteConnector")));
        QTRY_VERIFY(!item("connectorRow_qq") && item("quickAddConnector_email")->isVisible());
        QVERIFY(click(item("quickAddConnector_email")));
        QTRY_VERIFY(hitTarget(findVisualItem(content, "connectorChoice_kind_email")));
        QCOMPARE(popup->property("kind").toString(), QString("email"));
        QCOMPARE(popup->property("emailAddress").toString(), QString());
        QVERIFY(QMetaObject::invokeMethod(popup, "close"));
        QVERIFY(click(item("quickAddConnector_webhook")));
        QVERIFY(click(findVisualItem(content, "saveConnector")));
        auto *secret = section->findChild<QObject *>("botWebhookSecretPopup");
        QVERIFY(secret);
        QTRY_VERIFY(secret->property("visible").toBool());
        QCOMPARE(controller.lastGeneratedWebhookSecret(), QString("fixture-only"));
        auto *secretContent = secret->property("contentItem").value<QQuickItem *>();
        QTRY_VERIFY(hitTarget(findVisualItem(secretContent, "copyConnectorSecret")));
        QTRY_VERIFY(hitTarget(findVisualItem(secretContent, "closeConnectorSecret")));
        capture("secret");
        clickTopEdge(findVisualItem(secretContent, "closeConnectorSecret"));
        QTRY_VERIFY(controller.lastGeneratedWebhookSecret().isEmpty());
        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
    }

    void scheduledTasksRenderToggleUpsertAndRunNow() {
        const QString nodeBin = QStandardPaths::findExecutable("node");
        QVERIFY2(!nodeBin.isEmpty(), "node executable must be on PATH");

        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString runtimeRoot = temp.path();
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        const QString projRepoDir = temp.filePath("proj-orbis");
        QDir().mkpath(runtimeRoot + "/packages/host/dist");
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);
        QDir().mkpath(projRepoDir);

        {
            QSettings appearance(dataDir + "/appearance.ini", QSettings::IniFormat);
            appearance.beginGroup("Appearance");
            appearance.setValue("material", "mist");
            appearance.setValue("mode", "light");
            appearance.endGroup();
        }

        // Deterministic fixture bridge capturing all bot.control requests and simulating schedule state updates.
        {
            QFile bridgeFile(runtimeRoot + "/packages/host/dist/desktop-bridge.js");
            QVERIFY(bridgeFile.open(QIODevice::WriteOnly));
            bridgeFile.write(R"JS(
const fs = require("node:fs"), path = require("node:path");
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
const callsPath = path.join(__dirname, "schedule-calls.jsonl");
let revision = 1;
let schedules = [];
let nextSeq = 1;
const snapshot = () => ({
  botId: "default",
  isDefault: true,
  revision,
  enabled: true,
  name: "Orbis Bot",
  avatarId: "mochi",
  availableAgents: ["codex", "claude"],
  homeDir: path.join(__dirname, "home-default"),
  worktreeRoot: null,
  sessionId: "s-default",
  runtimeId: "orbis-bot",
  status: "idle",
  soul: "",
  memory: "",
  runningCount: 0,
  needsYouCount: 0,
  items: [],
  collabGroups: [],
  settledRecords: [],
  modelId: null,
  modelLabel: "Claude Sonnet 4.5",
  modelReady: true,
  engineKind: "orbis",
  availableEngines: [{ kind: "orbis", label: "Orbis Bot", ready: true }],
  availableModels: [],
  supportedThinkingLevels: ["low", "medium", "high"],
  thinkingLevel: "medium",
  projectDirs: [],
  knownDirectories: [process.env.ORBIS_TEST_KNOWN_DIR || ""],
  schedules,
  bots: [{
    id: "default", name: "Orbis Bot", avatarId: "mochi", enabled: true, status: "idle",
    runtimeId: "orbis-bot", sessionId: "s-default", homeDir: path.join(__dirname, "home-default"),
    engineKind: "orbis", modelReady: true, modelLabel: "Claude Sonnet 4.5",
    thinkingLevel: "medium", runningCount: 0, needsYouCount: 0,
    updatedAt: 1764547200000, isDefault: true, projectDirs: []
  }]
});
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === "bot.control") {
    fs.appendFileSync(callsPath, JSON.stringify({ method, params }) + "\n");
  }
  if (method === "initialize") {
    return out({
      id,
      result: {
        hostId: "fixture-host", hostName: "fixture-host", nodeVersion: process.version,
        devices: [], agentVersionRequirements: {}, agentEnablement: { revision: 1, agents: [] },
        hostBot: snapshot()
      }
    });
  }
  if (method === "detect") return out({ id, result: [] });
  if (method === "bot.read") return out({ id, result: { snapshot: snapshot() } });
  if (method === "bot.setFixtureSchedules") {
    schedules = Array.isArray(params.schedules) ? params.schedules : [];
    revision = typeof params.revision === "number" ? params.revision : (revision + 1);
    return out({ id, result: { snapshot: snapshot() } });
  }
  if (method === "bot.control") {
    if (params.action === "toggle_schedule") {
      if (params.scheduleId === "sched-fail-toggle") {
        setTimeout(() => out({ id, error: "模拟写入定时任务失败" }), 60);
        return;
      }
      schedules = schedules.map(s => s.id === params.scheduleId
        ? Object.assign({}, s, { enabled: Boolean(params.enabled), autoDisabledReason: params.enabled ? null : s.autoDisabledReason })
        : s);
      revision += 1;
      setTimeout(() => out({ id, result: { status: "applied", snapshot: snapshot() } }), 40);
      return;
    }
    if (params.action === "run_schedule_now") {
      schedules = schedules.map(s => {
        if (s.id !== params.scheduleId) return s;
        const now = Date.now();
        const run = {
          runId: "run-manual-" + (nextSeq++),
          trigger: "manual",
          status: "succeeded",
          scheduledFor: now,
          startedAt: now,
          finishedAt: now + 20,
          summary: "手动巡检通过",
          exitCode: 0
        };
        return Object.assign({}, s, {
          lastRunAt: now,
          lastRunStatus: "succeeded",
          recentRuns: [run].concat(Array.isArray(s.recentRuns) ? s.recentRuns : []).slice(0, 10)
        });
      });
      revision += 1;
      return out({ id, result: { status: "applied", snapshot: snapshot() } });
    }
    if (params.action === "upsert_schedule") {
      const inp = params.schedule || {};
      const now = Date.now();
      const targetId = inp.id || ("sched-new-" + (nextSeq++));
      const existing = schedules.find(s => s.id === targetId);
      const merged = Object.assign({
        id: targetId,
        enabled: inp.enabled !== false,
        timezone: inp.timezone || "UTC",
        preset: inp.preset || (inp.triggerKind === "once" ? "once" : "custom"),
        expression: inp.expression ?? null,
        onceAt: inp.onceAt ?? null,
        nextRunAt: inp.triggerKind === "once" ? (inp.onceAt || now + 3600000) : (now + 3600000),
        lastRunAt: null,
        lastRunStatus: null,
        consecutiveFailures: 0,
        autoDisabledReason: null,
        recentRuns: [],
        createdAt: now,
        updatedAt: now
      }, existing || {}, inp, { id: targetId, updatedAt: now });
      if (existing) {
        schedules = schedules.map(s => s.id === targetId ? merged : s);
      } else {
        schedules = schedules.concat([merged]);
      }
      revision += 1;
      return out({ id, result: { status: "applied", snapshot: snapshot() } });
    }
    if (params.action === "delete_schedule") {
      schedules = schedules.filter(s => s.id !== params.scheduleId);
      revision += 1;
      return out({ id, result: { status: "applied", snapshot: snapshot() } });
    }
  }
  if (method === "shutdown") { out({ id, result: {} }); return process.exit(0); }
  out({ id, result: {} });
});
)JS");
        }

        qputenv("ORBIS_TEST_KNOWN_DIR", projRepoDir.toUtf8());

        const auto readScheduleCalls = [&]() {
            QList<QJsonObject> calls;
            QFile f(runtimeRoot + "/packages/host/dist/schedule-calls.jsonl");
            if (f.open(QIODevice::ReadOnly)) {
                for (const auto &line : f.readAll().split('\n')) {
                    const auto trimmed = line.trimmed();
                    if (!trimmed.isEmpty()) calls.append(QJsonDocument::fromJson(trimmed).object());
                }
            }
            return calls;
        };

        HostController controller(runtimeRoot, dataDir, stateDir, dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_settings.setValue("runHost", false);
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_qa_bot";

        QQmlApplicationEngine engine;
        QList<QQmlError> qmlWarnings;
        QObject::connect(&engine, &QQmlApplicationEngine::warnings, &engine, [&qmlWarnings](const QList<QQmlError> &w) {
            qmlWarnings.append(w);
        });
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());

        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1180, 860);
        QVERIFY(QTest::qWaitForWindowExposed(window));

        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 15000);

        // Navigate to OrbisBotPane (page 7)
        auto *botNavBtn = findVisualItem(window->contentItem(), "page-button-7");
        QVERIFY(botNavBtn && botNavBtn->isVisible());
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          botNavBtn->mapToScene(botNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 7);

        auto *botPane = findVisualItem(window->contentItem(), "orbisBotPane");
        QTRY_VERIFY_WITH_TIMEOUT(botPane && botPane->isVisible() && botPane->property("loadedRevision").toInt() >= 0, 5000);

        // Empty state before injecting schedules: quick-entry header pill hidden, Bot Settings shows "暂无定时任务"
        auto *schedulesPillBtn = findVisualItem(botPane, "openBotSchedulesPillBtn");
        QVERIFY(schedulesPillBtn && !schedulesPillBtn->isVisible());

        auto *openSettingsBtn = findVisualItem(botPane, "openBotSettingsBtn");
        QVERIFY(openSettingsBtn && openSettingsBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(openSettingsBtn, "clicked"));
        auto *botSettingsPopup = botPane->findChild<QObject *>("botSettingsPopup");
        QVERIFY(botSettingsPopup);
        QTRY_VERIFY(botSettingsPopup->property("visible").toBool());
        auto *settingsContent = botSettingsPopup->property("contentItem").value<QQuickItem *>();
        QVERIFY(settingsContent);

        auto *emptyLabel = findVisualItem(settingsContent, "botSchedulesEmptyLabel");
        QVERIFY(emptyLabel && emptyLabel->isVisible());
        QCOMPARE(emptyLabel->property("text").toString(), QStringLiteral("暂无定时任务"));

        // 1. Inject botSnapshot containing schedules + recentRuns into HostController (and sync fixture bridge)
        const QDate tomorrowDate = QDate::currentDate().addDays(1);
        const qint64 tomorrow9amMs = QDateTime(tomorrowDate, QTime(9, 0, 0)).toMSecsSinceEpoch();
        const qint64 earlierTodayMs = QDateTime(QDate::currentDate(), QTime(8, 30, 0)).toMSecsSinceEpoch();

        const QJsonArray initialSchedules{
            QJsonObject{
                {"id", "sched-morning"},
                {"name", "晨间单测巡检"},
                {"enabled", true},
                {"triggerKind", "recurring"},
                {"expression", "0 9 * * 1-5"},
                {"onceAt", QJsonValue::Null},
                {"timezone", controller.systemTimeZoneId()},
                {"preset", "weekdays"},
                {"hour", 9},
                {"minute", 0},
                {"actionKind", "foreman"},
                {"prompt", "检查 main 分支单测与脏工作树"},
                {"precheckCommand", "git status --porcelain | grep -q ."},
                {"nextRunAt", tomorrow9amMs},
                {"lastRunAt", earlierTodayMs},
                {"lastRunStatus", "succeeded"},
                {"consecutiveFailures", 0},
                {"recentRuns", QJsonArray{
                    QJsonObject{
                        {"runId", "run-1"},
                        {"trigger", "scheduled"},
                        {"status", "succeeded"},
                        {"scheduledFor", earlierTodayMs},
                        {"startedAt", earlierTodayMs + 500},
                        {"finishedAt", earlierTodayMs + 4200},
                        {"summary", "全部 42 项测试通过"},
                        {"exitCode", 0}
                    },
                    QJsonObject{
                        {"runId", "run-0"},
                        {"trigger", "scheduled"},
                        {"status", "skipped_precheck"},
                        {"scheduledFor", earlierTodayMs - 86400000LL},
                        {"startedAt", earlierTodayMs - 86400000LL + 200},
                        {"finishedAt", earlierTodayMs - 86400000LL + 400},
                        {"exitCode", 1}
                    }
                }},
                {"createdAt", earlierTodayMs - 172800000LL},
                {"updatedAt", earlierTodayMs}
            },
            QJsonObject{
                {"id", "sched-fail-toggle"},
                {"name", "夜间 Lint 守护"},
                {"enabled", false},
                {"triggerKind", "recurring"},
                {"expression", "30 22 * * *"},
                {"onceAt", QJsonValue::Null},
                {"timezone", controller.systemTimeZoneId()},
                {"preset", "daily"},
                {"hour", 22},
                {"minute", 30},
                {"actionKind", "command"},
                {"command", "pnpm lint"},
                {"cwd", projRepoDir},
                {"nextRunAt", QJsonValue::Null},
                {"lastRunAt", earlierTodayMs - 3600000LL},
                {"lastRunStatus", "failed"},
                {"consecutiveFailures", 5},
                {"autoDisabledReason", "连续失败 5 次已自动暂停"},
                {"recentRuns", QJsonArray{
                    QJsonObject{
                        {"runId", "run-fail-1"},
                        {"trigger", "scheduled"},
                        {"status", "failed"},
                        {"scheduledFor", earlierTodayMs - 3600000LL},
                        {"startedAt", earlierTodayMs - 3600000LL},
                        {"finishedAt", earlierTodayMs - 3595000LL},
                        {"summary", "ESLint 检测到未使用的导入"},
                        {"exitCode", 2}
                    }
                }},
                {"createdAt", earlierTodayMs - 172800000LL},
                {"updatedAt", earlierTodayMs - 3595000LL}
            }
        };

        QJsonObject seededSnap = QJsonObject::fromVariantMap(controller.hostBot());
        seededSnap.insert("revision", 5);
        seededSnap.insert("knownDirectories", QJsonArray{projRepoDir});
        seededSnap.insert("schedules", initialSchedules);
        controller.applyHostBot(seededSnap);
        controller.command("bot.setFixtureSchedules", QJsonObject{{"revision", 5}, {"schedules", initialSchedules}});
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 5000);

        // Verify m_botSnapshots and hostBot preserve nested schedules and recentRuns without dropping fields
        {
            const QVariantList cachedSchedules = controller.m_botSnapshots.value("default").value("schedules").toList();
            QCOMPARE(cachedSchedules.size(), 2);
            const QVariantMap firstSched = cachedSchedules.first().toMap();
            QCOMPARE(firstSched.value("id").toString(), QStringLiteral("sched-morning"));
            const QVariantList nestedRuns = firstSched.value("recentRuns").toList();
            QCOMPARE(nestedRuns.size(), 2);
            QCOMPARE(nestedRuns.first().toMap().value("summary").toString(), QStringLiteral("全部 42 项测试通过"));
            QCOMPARE(nestedRuns.at(1).toMap().value("status").toString(), QStringLiteral("skipped_precheck"));
            QCOMPARE(nestedRuns.at(1).toMap().value("exitCode").toInt(), 1);
        }

        // Verify header quick-entry pill, active badge, row summaries (no middle-dot '·'), and status pills
        QTRY_VERIFY(schedulesPillBtn->isVisible());
        const QString schedShotDir = qEnvironmentVariable("ORBIS_BOT_SCREENSHOT_DIR");
        auto saveSchedShot = [&](const QString &fileName) {
            if (schedShotDir.isEmpty()) return;
            QDir().mkpath(schedShotDir);
            QTest::qWait(180);
            QVERIFY2(window->grabWindow().save(schedShotDir + "/" + fileName),
                     qPrintable("Failed to save schedule screenshot: " + fileName));
        };
        auto *activeBadge = findVisualItem(settingsContent, "botSchedulesActiveBadge");
        QVERIFY(activeBadge && activeBadge->isVisible());
        QVERIFY(!emptyLabel->isVisible());

        auto *rowMorning = findVisualItem(settingsContent, "botScheduleRow_sched-morning");
        auto *rowPaused = findVisualItem(settingsContent, "botScheduleRow_sched-fail-toggle");
        QTRY_VERIFY(rowMorning && rowMorning->isVisible() && rowPaused && rowPaused->isVisible());

        auto *summaryMorning = findVisualItem(settingsContent, "botScheduleSummary_sched-morning");
        auto *pillMorning = findVisualItem(settingsContent, "botScheduleStatusPill_sched-morning");
        auto *summaryPaused = findVisualItem(settingsContent, "botScheduleSummary_sched-fail-toggle");
        auto *pillPaused = findVisualItem(settingsContent, "botScheduleStatusPill_sched-fail-toggle");
        QVERIFY(summaryMorning && pillMorning && summaryPaused && pillPaused);
        QCOMPARE(summaryMorning->property("text").toString(), QStringLiteral("工作日 09:00  下次运行 明天 09:00"));
        QVERIFY(!summaryMorning->property("text").toString().contains(QChar(0x00B7)));
        QCOMPARE(summaryPaused->property("text").toString(), QStringLiteral("每天 22:30  已暂停"));

        // 2. Expand row inline details: verify recentRuns history, precheck summary, and click "立即运行"
        auto *expandMorningBtn = findVisualItem(settingsContent, "botScheduleExpandBtn_sched-morning");
        QVERIFY(expandMorningBtn);
        QVERIFY(QMetaObject::invokeMethod(expandMorningBtn, "clicked"));

        auto *runNowBtn = findVisualItem(settingsContent, "botScheduleRunNow_sched-morning");
        auto *editMorningBtn = findVisualItem(settingsContent, "botScheduleEdit_sched-morning");
        auto *deleteMorningBtn = findVisualItem(settingsContent, "botScheduleDelete_sched-morning");
        auto *precheckSummary = findVisualItem(settingsContent, "botSchedulePrecheckSummary_sched-morning");
        auto *runRow1 = findVisualItem(settingsContent, "botScheduleRunRow_sched-morning_run-1");
        auto *runRow0 = findVisualItem(settingsContent, "botScheduleRunRow_sched-morning_run-0");
        QTRY_VERIFY(runNowBtn && runNowBtn->isVisible() && editMorningBtn && editMorningBtn->isVisible() && deleteMorningBtn && deleteMorningBtn->isVisible());
        QVERIFY(precheckSummary && precheckSummary->isVisible());
        QVERIFY(precheckSummary->property("text").toString().contains("git status --porcelain"));
        QVERIFY(runRow1 && runRow1->isVisible() && runRow0 && runRow0->isVisible());
        QVERIFY(QMetaObject::invokeMethod(botSettingsPopup, "scrollToSchedules"));
        saveSchedShot(QStringLiteral("desktop-schedules-02-settings-list-and-history.png"));

        QVERIFY(QMetaObject::invokeMethod(runNowBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 5000);
        {
            const auto calls = readScheduleCalls();
            QVERIFY(!calls.isEmpty());
            const auto last = calls.last();
            QCOMPARE(last.value("method").toString(), QStringLiteral("bot.control"));
            const auto p = last.value("params").toObject();
            QCOMPARE(p.value("botId").toString(), QStringLiteral("default"));
            QCOMPARE(p.value("action").toString(), QStringLiteral("run_schedule_now"));
            QCOMPARE(p.value("scheduleId").toString(), QStringLiteral("sched-morning"));
            QVERIFY(!p.contains("schedule") && !p.contains("enabled"));
        }
        QCOMPARE(controller.hostBot().value("schedules").toList().first().toMap().value("recentRuns").toList().size(), 3);

        // 3. Toggle AgentLatch: verify optimistic cache update + RPC payload + optimistic rollback on error
        auto *latchMorning = findVisualItem(settingsContent, "botScheduleToggle_sched-morning");
        QVERIFY(latchMorning && latchMorning->property("powered").toBool());
        QVERIFY(QMetaObject::invokeMethod(latchMorning, "clicked"));
        latchMorning = findVisualItem(settingsContent, "botScheduleToggle_sched-morning");
        QVERIFY(latchMorning);
        QCOMPARE(latchMorning->property("powered").toBool(), false);
        QCOMPARE(controller.m_botSnapshots.value("default").value("schedules").toList().first().toMap().value("enabled").toBool(), false);
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 5000);
        {
            const auto calls = readScheduleCalls();
            const auto p = calls.last().value("params").toObject();
            QCOMPARE(p.value("botId").toString(), QStringLiteral("default"));
            QCOMPARE(p.value("action").toString(), QStringLiteral("toggle_schedule"));
            QCOMPARE(p.value("scheduleId").toString(), QStringLiteral("sched-morning"));
            QCOMPARE(p.value("enabled").toBool(), false);
        }
        latchMorning = findVisualItem(settingsContent, "botScheduleToggle_sched-morning");
        QVERIFY(latchMorning);
        QCOMPARE(latchMorning->property("powered").toBool(), false);

        // Optimistic rollback when bridge rejects toggle on sched-fail-toggle
        auto *latchFail = findVisualItem(settingsContent, "botScheduleToggle_sched-fail-toggle");
        QVERIFY(latchFail && !latchFail->property("powered").toBool());
        QVERIFY(QMetaObject::invokeMethod(latchFail, "clicked"));
        latchFail = findVisualItem(settingsContent, "botScheduleToggle_sched-fail-toggle");
        QVERIFY(latchFail);
        QCOMPARE(latchFail->property("powered").toBool(), true);
        QCOMPARE(controller.m_botSnapshots.value("default").value("schedules").toList().at(1).toMap().value("enabled").toBool(), true);
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy()
                                 && (latchFail = findVisualItem(settingsContent, "botScheduleToggle_sched-fail-toggle")) != nullptr
                                 && !latchFail->property("powered").toBool(), 5000);
        QCOMPARE(controller.m_botSnapshots.value("default").value("schedules").toList().at(1).toMap().value("enabled").toBool(), false);
        QCOMPARE(controller.m_botSnapshots.value("default").value("schedules").toList().at(1).toMap().value("autoDisabledReason").toString(),
                 QStringLiteral("连续失败 5 次已自动暂停"));

        // 4. Open botNewScheduleButton -> botScheduleEditorModal, verify validation, fill fields, and save (upsert_schedule)
        auto *newSchedBtn = findVisualItem(settingsContent, "botNewScheduleButton");
        QVERIFY(newSchedBtn && newSchedBtn->isVisible() && newSchedBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(newSchedBtn, "clicked"));

        auto *editorModal = botPane->findChild<QObject *>("botScheduleEditorModal");
        QVERIFY(editorModal);
        QTRY_VERIFY(editorModal->property("visible").toBool());
        auto *editorContent = editorModal->property("contentItem").value<QQuickItem *>();
        QVERIFY(editorContent);

        auto *nameField = findVisualItem(editorContent, "botScheduleNameField");
        auto *saveSchedBtn = findVisualItem(editorContent, "botScheduleSaveButton");
        auto *presetWeeklyBtn = findVisualItem(editorContent, "botSchedulePreset_weekly");
        auto *weekdayFriBtn = findVisualItem(editorContent, "botScheduleWeekday_5");
        auto *hourField = findVisualItem(editorContent, "botScheduleHourField");
        auto *minuteField = findVisualItem(editorContent, "botScheduleMinuteField");
        auto *actionWorkerBtn = findVisualItem(editorContent, "botScheduleAction_worker");
        auto *workerCodexBtn = findVisualItem(editorContent, "botScheduleWorkerAgent_codex");
        auto *worktreeIsolatedBtn = findVisualItem(editorContent, "botScheduleWorktree_isolated");
        auto *promptField = findVisualItem(editorContent, "botSchedulePromptField");
        auto *precheckToggleBtn = findVisualItem(editorContent, "botSchedulePrecheckToggle");
        auto *precheckField = findVisualItem(editorContent, "botSchedulePrecheckField");
        QVERIFY(nameField && saveSchedBtn && presetWeeklyBtn && weekdayFriBtn && hourField && minuteField
                && actionWorkerBtn && workerCodexBtn && worktreeIsolatedBtn && promptField && precheckToggleBtn && precheckField);

        // Save button must be disabled when name or prompt is blank
        QVERIFY(!saveSchedBtn->isEnabled());
        nameField->setProperty("text", QStringLiteral("周五隔离回归"));
        QVERIFY(!saveSchedBtn->isEnabled());

        QVERIFY(QMetaObject::invokeMethod(presetWeeklyBtn, "clicked"));
        QVERIFY(QMetaObject::invokeMethod(weekdayFriBtn, "clicked"));
        editorModal->setProperty("draftHour", 18);
        editorModal->setProperty("draftMinute", 45);

        QVERIFY(QMetaObject::invokeMethod(actionWorkerBtn, "clicked"));
        QVERIFY(QMetaObject::invokeMethod(workerCodexBtn, "clicked"));
        QVERIFY(QMetaObject::invokeMethod(worktreeIsolatedBtn, "clicked"));
        promptField->setProperty("text", QStringLiteral("在隔离工作树运行全量单测并汇报失败用例"));
        QTRY_VERIFY(saveSchedBtn->isEnabled());

        QVERIFY(!precheckField->isVisible());
        QVERIFY(QMetaObject::invokeMethod(precheckToggleBtn, "clicked"));
        QTRY_VERIFY(precheckField->isVisible());
        precheckField->setProperty("text", QStringLiteral("git rev-parse --verify HEAD"));
        saveSchedShot(QStringLiteral("desktop-schedules-03-editor-modal.png"));

        QVERIFY(QMetaObject::invokeMethod(saveSchedBtn, "clicked"));
        QTRY_VERIFY(!editorModal->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 5000);

        {
            const auto calls = readScheduleCalls();
            const auto p = calls.last().value("params").toObject();
            QCOMPARE(p.value("botId").toString(), QStringLiteral("default"));
            QCOMPARE(p.value("action").toString(), QStringLiteral("upsert_schedule"));
            QVERIFY(!p.contains("scheduleId") && !p.contains("enabled"));
            const auto s = p.value("schedule").toObject();
            QVERIFY(!s.contains("id"));
            QCOMPARE(s.value("name").toString(), QStringLiteral("周五隔离回归"));
            QCOMPARE(s.value("triggerKind").toString(), QStringLiteral("recurring"));
            QCOMPARE(s.value("preset").toString(), QStringLiteral("weekly"));
            QCOMPARE(s.value("dayOfWeek").toInt(), 5);
            QCOMPARE(s.value("hour").toInt(), 18);
            QCOMPARE(s.value("minute").toInt(), 45);
            QCOMPARE(s.value("expression").toString(), QStringLiteral("45 18 * * 5"));
            QCOMPARE(s.value("actionKind").toString(), QStringLiteral("worker"));
            QCOMPARE(s.value("agentKind").toString(), QStringLiteral("codex"));
            QCOMPARE(s.value("worktreeMode").toString(), QStringLiteral("isolated"));
            QCOMPARE(s.value("prompt").toString(), QStringLiteral("在隔离工作树运行全量单测并汇报失败用例"));
            QCOMPARE(s.value("precheckCommand").toString(), QStringLiteral("git rev-parse --verify HEAD"));
        }
        QCOMPARE(controller.hostBot().value("schedules").toList().size(), 3);

        // 5. Verify "once" local YYYY-MM-DD HH:mm -> epoch ms parsing + "command" action mode + folder chip
        QVERIFY(QMetaObject::invokeMethod(newSchedBtn, "clicked"));
        QTRY_VERIFY(editorModal->property("visible").toBool());
        auto *presetOnceBtn = findVisualItem(editorContent, "botSchedulePreset_once");
        auto *onceField = findVisualItem(editorContent, "botScheduleOnceField");
        auto *actionCommandBtn = findVisualItem(editorContent, "botScheduleAction_command");
        auto *commandField = findVisualItem(editorContent, "botScheduleCommandField");
        auto *dirChip0 = findVisualItem(editorContent, "botScheduleDirChip_0");
        QVERIFY(presetOnceBtn && onceField && actionCommandBtn && commandField && dirChip0);

        nameField->setProperty("text", QStringLiteral("圣诞版本打包检查"));
        QVERIFY(QMetaObject::invokeMethod(presetOnceBtn, "clicked"));
        onceField->setProperty("text", QStringLiteral("invalid-date"));
        QVERIFY(QMetaObject::invokeMethod(actionCommandBtn, "clicked"));
        commandField->setProperty("text", QStringLiteral("pnpm --filter @orbis/protocol test"));
        QVERIFY(!saveSchedBtn->isEnabled());

        onceField->setProperty("text", QStringLiteral("2026-12-25 14:30"));
        QVERIFY(QMetaObject::invokeMethod(dirChip0, "clicked"));
        QTRY_VERIFY(saveSchedBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(saveSchedBtn, "clicked"));
        QTRY_VERIFY(!editorModal->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 5000);

        {
            const qint64 expectedOnceMs = QDateTime(QDate(2026, 12, 25), QTime(14, 30, 0)).toMSecsSinceEpoch();
            const auto calls = readScheduleCalls();
            const auto s = calls.last().value("params").toObject().value("schedule").toObject();
            QCOMPARE(s.value("name").toString(), QStringLiteral("圣诞版本打包检查"));
            QCOMPARE(s.value("triggerKind").toString(), QStringLiteral("once"));
            QCOMPARE(s.value("preset").toString(), QStringLiteral("once"));
            QCOMPARE(static_cast<qint64>(s.value("onceAt").toDouble()), expectedOnceMs);
            QCOMPARE(s.value("actionKind").toString(), QStringLiteral("command"));
            QCOMPARE(s.value("command").toString(), QStringLiteral("pnpm --filter @orbis/protocol test"));
            QCOMPARE(s.value("cwd").toString(), QDir::cleanPath(projRepoDir));
        }
        QCOMPARE(controller.hostBot().value("schedules").toList().size(), 4);

        // 6. Edit existing schedule (preserves id) and then delete schedule
        editMorningBtn = findVisualItem(settingsContent, "botScheduleEdit_sched-morning");
        QVERIFY(editMorningBtn && editMorningBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(editMorningBtn, "clicked"));
        QTRY_VERIFY(editorModal->property("visible").toBool());
        QCOMPARE(nameField->property("text").toString(), QStringLiteral("晨间单测巡检"));
        nameField->setProperty("text", QStringLiteral("晨间单测与依赖巡检"));
        QVERIFY(QMetaObject::invokeMethod(saveSchedBtn, "clicked"));
        QTRY_VERIFY(!editorModal->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 5000);
        {
            const auto calls = readScheduleCalls();
            const auto s = calls.last().value("params").toObject().value("schedule").toObject();
            QCOMPARE(s.value("id").toString(), QStringLiteral("sched-morning"));
            QCOMPARE(s.value("name").toString(), QStringLiteral("晨间单测与依赖巡检"));
        }

        deleteMorningBtn = findVisualItem(settingsContent, "botScheduleDelete_sched-morning");
        QVERIFY(deleteMorningBtn && deleteMorningBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(deleteMorningBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy(), 5000);
        {
            const auto calls = readScheduleCalls();
            const auto p = calls.last().value("params").toObject();
            QCOMPARE(p.value("action").toString(), QStringLiteral("delete_schedule"));
            QCOMPARE(p.value("scheduleId").toString(), QStringLiteral("sched-morning"));
        }
        QCOMPARE(controller.hostBot().value("schedules").toList().size(), 3);

        // Close Bot Settings to verify hero bar quick-entry pill ("定时任务 2") and click it to jump back to schedules
        auto *closeBotSettingsBtn = findVisualItem(settingsContent, "closeBotSettingsBtn");
        QVERIFY(closeBotSettingsBtn);
        QVERIFY(QMetaObject::invokeMethod(closeBotSettingsBtn, "clicked"));
        QTRY_VERIFY(!botSettingsPopup->property("visible").toBool());
        QVERIFY(schedulesPillBtn->isVisible());
        saveSchedShot(QStringLiteral("desktop-schedules-01-hero-pill.png"));
        QVERIFY(QMetaObject::invokeMethod(schedulesPillBtn, "clicked"));
        QTRY_VERIFY(botSettingsPopup->property("visible").toBool());

        qunsetenv("ORBIS_TEST_KNOWN_DIR");
        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }
};

QTEST_MAIN(OrbisBotDesktopTest)
#include "OrbisBotDesktopTest.moc"
