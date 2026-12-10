#include "../HostController.h"
#include "../NeuSurface.h"
#include <QApplication>
#include <QDateTime>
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

QQuickItem *findButtonWithText(QQuickItem *root, const QString &text) {
    if (!root) return nullptr;
    if (root->inherits("QQuickAbstractButton") && root->property("text").toString() == text) return root;
    for (auto *child : root->childItems()) {
        if (auto *match = findButtonWithText(child, text)) return match;
    }
    return nullptr;
}
}

/**
 * Verifies the desktop Host Token Usage subpage under Agent (ADR-0108) & automatic Agent update checks:
 * - Token Usage is removed from the main sidebar (no page-button-8) and reached via Agent's "用量统计" shortcut.
 * - Manual "检查更新" button is removed from Agent page in favor of automatic stale/periodic/focus update checks.
 * - Real Node desktop-bridge usage.read / usage.sync scans synthetic local session logs,
 *   supports 14d range, model filtering, unpriced agent display, non-ghosted active agent pills,
 *   and preserves filter/tab state across page switches.
 */
class TokenUsageDesktopTest : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        qputenv("ORBIS_NO_KEYCHAIN", "1");
        QQuickStyle::setStyle("Basic");
        QQuickWindow::setGraphicsApi(QSGRendererInterface::Software);
        qmlRegisterType<NeuSurface>("Orbis.Host", 1, 0, "NeuSurface");
    }

    void tokenUsagePaneLoadsAndRendersSyntheticLogs() {
        const QString nodeBin = QStandardPaths::findExecutable("node");
        QVERIFY2(!nodeBin.isEmpty(), "node executable must be on PATH");

        QString runtimeRoot = qEnvironmentVariable("ORBIS_WORKTREE_ROOT");
#ifdef ORBIS_DEFAULT_WORKTREE_ROOT
        if (runtimeRoot.isEmpty()) runtimeRoot = QStringLiteral(ORBIS_DEFAULT_WORKTREE_ROOT);
#endif
        QVERIFY2(!runtimeRoot.isEmpty() && QFile::exists(runtimeRoot + "/packages/host/dist/desktop-bridge.js"),
                 "ORBIS_WORKTREE_ROOT must point to built worktree");

        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString fakeHome = temp.filePath("home");
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        const QString claudeProj = fakeHome + "/.claude/projects/demo-proj";
        const QString piSessDir = fakeHome + "/.pi/agent/sessions/demo-ws";
        QDir().mkpath(claudeProj);
        QDir().mkpath(piSessDir);
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);

        // Seed one priced Claude Code session JSONL line (2 minutes ago)
        {
            QFile logFile(claudeProj + "/session-demo.jsonl");
            QVERIFY(logFile.open(QIODevice::WriteOnly | QIODevice::Truncate));
            const QString ts = QDateTime::currentDateTimeUtc().addSecs(-120).toString(Qt::ISODateWithMs);
            const QJsonObject usage{
                {"input_tokens", 1200},
                {"output_tokens", 300},
                {"cache_read_input_tokens", 4500},
                {"cache_creation_input_tokens", 0},
            };
            const QJsonObject message{
                {"id", "msg_desktop_test_1"},
                {"model", "claude-sonnet-4-6"},
                {"stop_reason", "end_turn"},
                {"usage", usage},
            };
            const QJsonObject line{
                {"type", "assistant"},
                {"sessionId", "sess-desktop-1"},
                {"timestamp", ts},
                {"message", message},
            };
            logFile.write(QJsonDocument(line).toJson(QJsonDocument::Compact) + "\n");
            logFile.close();
        }

        // Seed one unpriced Pi session JSONL line (3 days ago, so within 7d/14d but outside today)
        {
            QFile piFile(piSessDir + "/pi-demo.jsonl");
            QVERIFY(piFile.open(QIODevice::WriteOnly | QIODevice::Truncate));
            const qint64 tsMs = QDateTime::currentDateTimeUtc().addDays(-3).toMSecsSinceEpoch();
            const QJsonObject usage{
                {"input", 700},
                {"output", 300},
                {"cacheRead", 0},
                {"cacheWrite", 0},
            };
            const QJsonObject message{
                {"role", "assistant"},
                {"model", "custom-local-unpriced-v1"},
                {"usage", usage},
            };
            const QJsonObject line{
                {"type", "message"},
                {"id", "pi_desktop_test_1"},
                {"timestamp", tsMs},
                {"message", message},
            };
            piFile.write(QJsonDocument(line).toJson(QJsonDocument::Compact) + "\n");
            piFile.close();
        }

        struct EnvBackup {
            const char *key;
            bool wasSet;
            QByteArray value;
        };
        QList<EnvBackup> backups;
        const auto overrideEnv = [&backups](const char *key, const QByteArray &val, bool unset = false) {
            backups.append({key, qEnvironmentVariableIsSet(key), qgetenv(key)});
            if (unset) qunsetenv(key);
            else qputenv(key, val);
        };
        const QByteArray fakeHomeUtf8 = QDir::toNativeSeparators(fakeHome).toUtf8();
        overrideEnv("HOME", fakeHome.toUtf8());
        overrideEnv("USERPROFILE", fakeHomeUtf8);
        overrideEnv("XDG_DATA_HOME", QDir::toNativeSeparators(fakeHome + "/.local/share").toUtf8());
        overrideEnv("APPDATA", QDir::toNativeSeparators(fakeHome + "/AppData/Roaming").toUtf8());
        overrideEnv("LOCALAPPDATA", QDir::toNativeSeparators(fakeHome + "/AppData/Local").toUtf8());
        for (const char *clearKey : {"CODEX_HOME", "PI_CODING_AGENT_DIR", "DSH_HOME", "ORBIS_DSH_SESSIONS_ROOT", "CLAUDE_CONFIG_DIR"}) {
            overrideEnv(clearKey, {}, true);
        }
        auto restoreHome = qScopeGuard([backups]() {
            for (auto it = backups.crbegin(); it != backups.crend(); ++it) {
                if (!it->wasSet) qunsetenv(it->key);
                else qputenv(it->key, it->value);
            }
        });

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
        controller.m_credential = "orbis_host_qa_usage";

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

        // Verify page-button-8 is removed from the left sidebar
        QVERIFY2(findVisualItem(window->contentItem(), "page-button-8") == nullptr,
                 "Token Usage must be a subpage under Agent, not a top-level sidebar button");

        // Wait for initial startup agent detection to settle so we can test stale-based auto check deterministically
        QTRY_VERIFY_WITH_TIMEOUT(!controller.activityKinds().contains("agents") && !controller.claudeLatestChecking(), 15000);
        QVERIFY(controller.m_lastAgentUpdateCheckAt > 0);
        const qint64 initialCheckAt = controller.m_lastAgentUpdateCheckAt;

        // Navigate to page 2 ("Agent")
        auto *agentNavBtn = findVisualItem(window->contentItem(), "page-button-2");
        QVERIFY2(agentNavBtn && agentNavBtn->isVisible(), "Sidebar button page-button-2 ('Agent') must be visible");
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          agentNavBtn->mapToScene(agentNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 2);

        // Manual "检查更新" button must be gone; fresh check timestamp must not trigger duplicate check
        QVERIFY2(findButtonWithText(window->contentItem(), QStringLiteral("检查更新")) == nullptr,
                 "Manual '检查更新' button must be removed from Agent page");
        QCOMPARE(controller.m_lastAgentUpdateCheckAt, initialCheckAt);

        // Aging m_lastAgentUpdateCheckAt past 30 min automatically triggers background detect(checkLatest=true)
        const qint64 staleTs = QDateTime::currentMSecsSinceEpoch() - 31LL * 60 * 1000;
        controller.m_lastAgentUpdateCheckAt = staleTs;
        controller.checkAgentUpdatesIfStale();
        QVERIFY2(controller.m_lastAgentUpdateCheckAt > staleTs,
                 "Stale Agent update timestamp must automatically trigger background update detection");

        // Enter Token Usage subpage via Agent page's "用量统计" shortcut
        auto *usageShortcutBtn = findVisualItem(window->contentItem(), "openTokenUsageShortcut");
        QVERIFY2(usageShortcutBtn && usageShortcutBtn->isVisible() && usageShortcutBtn->isEnabled(),
                 "Agent page must expose enabled '用量统计' shortcut button");
        QVERIFY(QMetaObject::invokeMethod(usageShortcutBtn, "clicked"));
        QTRY_COMPARE(window->property("page").toInt(), 8);
        QVERIFY2(agentNavBtn->property("navSelected").toBool(),
                 "Sidebar 'Agent' item must stay highlighted while inside Token Usage subpage");

        auto *pane = findVisualItem(window->contentItem(), "tokenUsagePane");
        QTRY_VERIFY_WITH_TIMEOUT(pane && pane->isVisible(), 5000);
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().contains("summary"), 15000);

        const auto summary = controller.tokenUsage().value("summary").toMap();
        QCOMPARE(summary.value("requestCount").toInt(), 2);
        QCOMPARE(summary.value("totalTokens").toInt(), 7000);

        auto *tokensLbl = findVisualItem(pane, "usageTotalTokensValue");
        auto *reqLbl = findVisualItem(pane, "usageRequestCountValue");
        auto *piAgentCostLbl = findVisualItem(pane, "usage-agent-cost-pi");
        QVERIFY(tokensLbl && reqLbl && piAgentCostLbl);
        QCOMPARE(tokensLbl->property("text").toString(), QStringLiteral("7.0K"));
        QCOMPARE(reqLbl->property("text").toString(), QStringLiteral("2"));
        QCOMPARE(piAgentCostLbl->property("text").toString(), QStringLiteral("未定价"));

        // Verify 14d range pill
        auto *range14d = findVisualItem(pane, "usage-range-14d");
        QVERIFY(range14d);
        QVERIFY(QMetaObject::invokeMethod(range14d, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("range").toString() == "14d", 10000);

        // Open Agent dropdown selector and filter to Pi
        auto *agentSelector = findVisualItem(pane, "usageAgentSelector");
        QVERIFY(agentSelector && agentSelector->isVisible());
        QVERIFY(QMetaObject::invokeMethod(agentSelector, "clicked"));
        QQuickItem *piOption = nullptr;
        QTRY_VERIFY_WITH_TIMEOUT((piOption = findVisualItem(window->contentItem(), "usage-agent-pi")) != nullptr && piOption->isVisible(), 5000);
        QVERIFY(QMetaObject::invokeMethod(piOption, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("agent").toString() == "pi", 10000);
        auto *totalCostLbl = findVisualItem(pane, "usageTotalCostValue");
        QVERIFY(totalCostLbl);
        QCOMPARE(totalCostLbl->property("text").toString(), QStringLiteral("未定价"));

        // Reset filters button must now be visible
        auto *resetBtn = findVisualItem(pane, "usageResetFiltersButton");
        QVERIFY(resetBtn && resetBtn->isVisible());

        // Switch to "today" where Pi has 0 records -> Pi option must remain selectable in Agent popup (no ghost lock)
        auto *rangeToday = findVisualItem(pane, "usage-range-today");
        QVERIFY(rangeToday);
        QVERIFY(QMetaObject::invokeMethod(rangeToday, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("range").toString() == "today", 10000);
        QVERIFY(QMetaObject::invokeMethod(agentSelector, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT((piOption = findVisualItem(window->contentItem(), "usage-agent-pi")) != nullptr && piOption->isVisible(), 5000);
        QVERIFY(QMetaObject::invokeMethod(agentSelector, "clicked")); // close popup

        // One-click reset returns Agent to "all"
        QVERIFY(QMetaObject::invokeMethod(resetBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("agent").toString() == "all", 10000);
        QVERIFY(!resetBtn->isVisible());

        // Open Model dropdown selector, search for "sonnet", and select claude-sonnet-4-6
        auto *modelSelector = findVisualItem(pane, "usageModelSelector");
        QVERIFY(modelSelector && modelSelector->isVisible());
        QVERIFY(QMetaObject::invokeMethod(modelSelector, "clicked"));
        QQuickItem *modelSearchField = nullptr;
        QTRY_VERIFY_WITH_TIMEOUT((modelSearchField = findVisualItem(window->contentItem(), "usageModelSearchField")) != nullptr && modelSearchField->isVisible(), 5000);
        modelSearchField->setProperty("text", QStringLiteral("sonnet"));
        QQuickItem *claudeModelOption = nullptr;
        QTRY_VERIFY_WITH_TIMEOUT((claudeModelOption = findVisualItem(window->contentItem(), "usage-model-claude-sonnet-4-6")) != nullptr && claudeModelOption->isVisible(), 5000);
        QVERIFY(QMetaObject::invokeMethod(claudeModelOption, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("model").toString() == "claude-sonnet-4-6", 10000);

        // Verify table row click-to-filter drill-down in "按 Agent" tab
        auto *claudeRow = findVisualItem(pane, "usage-row-agent-claude");
        QVERIFY(claudeRow && claudeRow->isVisible());
        QVERIFY(QMetaObject::invokeMethod(claudeRow, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("agent").toString() == "claude", 10000);
        // Reset back so we preserve selectedModel for page-switch persistence check
        QVERIFY(QMetaObject::invokeMethod(resetBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("agent").toString() == "all", 10000);
        QVERIFY(QMetaObject::invokeMethod(modelSelector, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT((claudeModelOption = findVisualItem(window->contentItem(), "usage-model-claude-sonnet-4-6")) != nullptr && claudeModelOption->isVisible(), 5000);
        QVERIFY(QMetaObject::invokeMethod(claudeModelOption, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("model").toString() == "claude-sonnet-4-6", 10000);

        auto *modelTab = findVisualItem(pane, "usage-tab-model");
        QVERIFY(modelTab);
        QVERIFY(QMetaObject::invokeMethod(modelTab, "clicked"));
        QCOMPARE(pane->property("detailTab").toString(), QStringLiteral("model"));

        // Return to Agent page via header "返回 Agent" button and re-enter "用量统计" -> state must be preserved
        auto *backToAgentBtn = findVisualItem(window->contentItem(), "usageBackToAgent");
        QVERIFY2(backToAgentBtn && backToAgentBtn->isVisible(), "Header '返回 Agent' button must be visible on Token Usage subpage");
        QVERIFY(QMetaObject::invokeMethod(backToAgentBtn, "clicked"));
        QTRY_COMPARE(window->property("page").toInt(), 2);

        auto *reopenUsageBtn = findVisualItem(window->contentItem(), "openTokenUsageShortcut");
        QVERIFY(reopenUsageBtn && reopenUsageBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(reopenUsageBtn, "clicked"));
        QTRY_COMPARE(window->property("page").toInt(), 8);

        auto *restoredPane = findVisualItem(window->contentItem(), "tokenUsagePane");
        QTRY_VERIFY_WITH_TIMEOUT(restoredPane && restoredPane->isVisible(), 5000);
        QCOMPARE(restoredPane->property("selectedRange").toString(), QStringLiteral("today"));
        QCOMPARE(restoredPane->property("selectedModel").toString(), QStringLiteral("claude-sonnet-4-6"));
        QCOMPARE(restoredPane->property("detailTab").toString(), QStringLiteral("model"));

        // Wait for page-entry background validation to settle before clicking manual sync
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading(), 10000);

        // Verify top-right "立即同步" runs incremental sync (0 unchanged files rescanned)
        auto *syncBtn = findVisualItem(restoredPane, "usageSyncButton");
        QVERIFY(syncBtn && syncBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(syncBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading(), 10000);
        QCOMPARE(controller.tokenUsage().value("filesScanned").toInt(), 0);

        // Verify "全量重建统计" inside info panel runs force rebuild (all 2 files rescanned)
        auto *infoBtn = findVisualItem(restoredPane, "usageInfoButton");
        QVERIFY(infoBtn);
        QVERIFY(QMetaObject::invokeMethod(infoBtn, "clicked"));
        auto *rebuildBtn = findVisualItem(restoredPane, "usageForceRebuildButton");
        QVERIFY(rebuildBtn && rebuildBtn->isVisible() && rebuildBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(rebuildBtn, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading(), 10000);
        QCOMPARE(controller.tokenUsage().value("filesScanned").toInt(), 2);

        QStringList warningTexts;
        for (const auto &err : qmlWarnings) warningTexts.append(err.toString());
        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(QString("Unexpected QML warnings:\n%1").arg(warningTexts.join("\n"))));
    }

    void tokenUsagePaneScansOrbisBotAndResourceManagerRendersOrbisBotGroup() {
        const QString nodeBin = QStandardPaths::findExecutable("node");
        QVERIFY2(!nodeBin.isEmpty(), "node executable must be on PATH");

        const QString runtimeRoot = qEnvironmentVariable("ORBIS_WORKTREE_ROOT");
        QVERIFY2(!runtimeRoot.isEmpty() && QFile::exists(runtimeRoot + "/packages/host/dist/desktop-bridge.js"),
                 "ORBIS_WORKTREE_ROOT must point to built worktree");
        const QString shotDir = qEnvironmentVariable("ORBIS_BOT_SCREENSHOT_DIR");
        const QString liveBotJsonl = qEnvironmentVariable("ORBIS_LIVE_BOT_JSONL");
        const QString peerScript = qEnvironmentVariable("ORBIS_DESKTOP_PEER_SCRIPT");

        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString fakeHome = temp.filePath("home");
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        const QString claudeProj = fakeHome + "/.claude/projects/mall-suite";
        const QString defaultBotSessDir = stateDir + "/bot/home/sessions/default-ws";
        const QString projectBotSessDir = stateDir + "/bots/mall-bot/home/sessions/mall-ws";
        QDir().mkpath(claudeProj);
        QDir().mkpath(defaultBotSessDir);
        QDir().mkpath(projectBotSessDir);
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);

        // 1. Seed a priced Claude Code worker turn for comparison
        {
            QFile logFile(claudeProj + "/worker-session.jsonl");
            QVERIFY(logFile.open(QIODevice::WriteOnly | QIODevice::Truncate));
            const QString ts = QDateTime::currentDateTimeUtc().addSecs(-300).toString(Qt::ISODateWithMs);
            const QJsonObject line{
                {"type", "assistant"},
                {"sessionId", "sess-claude-worker"},
                {"timestamp", ts},
                {"message", QJsonObject{
                    {"id", "msg_claude_worker_1"},
                    {"model", "claude-sonnet-4-6"},
                    {"stop_reason", "end_turn"},
                    {"usage", QJsonObject{
                        {"input_tokens", 2000},
                        {"output_tokens", 500},
                        {"cache_read_input_tokens", 3500},
                        {"cache_creation_input_tokens", 0},
                    }},
                }},
            };
            logFile.write(QJsonDocument(line).toJson(QJsonDocument::Compact) + "\n");
            logFile.close();
        }

        // 2. Populate Project Bot & Default Orbis Bot JsonlSessionRepo v4 logs (including turn_end to verify zero double-counting)
        int expectedBotRequests = 0;
        int expectedBotTokens = 0;
        if (!liveBotJsonl.isEmpty() && QFile::exists(liveBotJsonl)) {
            QFile src(liveBotJsonl);
            QVERIFY(src.open(QIODevice::ReadOnly));
            QByteArray rawLines = src.readAll();
            src.close();

            QByteArray lastAssistantMsgJson;
            for (const QByteArray &lineBytes : rawLines.split('\n')) {
                if (lineBytes.trimmed().isEmpty()) continue;
                const QJsonObject obj = QJsonDocument::fromJson(lineBytes).object();
                if (obj.value("type").toString() == "message") {
                    const QJsonObject msg = obj.value("message").toObject();
                    if (msg.value("role").toString() == "assistant") {
                        const QJsonObject u = msg.value("usage").toObject();
                        const int tok = u.value("input").toInt() + u.value("output").toInt()
                                      + u.value("cacheRead").toInt() + u.value("cacheWrite").toInt();
                        if (tok > 0) {
                            expectedBotRequests += 1;
                            expectedBotTokens += tok;
                            lastAssistantMsgJson = QJsonDocument(msg).toJson(QJsonDocument::Compact);
                        }
                    }
                }
            }
            QVERIFY2(expectedBotRequests > 0, "Live Orbis Bot JSONL must contain real assistant usage records");

            QFile dst(projectBotSessDir + "/live-project-bot.jsonl");
            QVERIFY(dst.open(QIODevice::WriteOnly | QIODevice::Truncate));
            dst.write(rawLines);
            if (!rawLines.endsWith('\n')) dst.write("\n");
            const QJsonObject turnEndLine{
                {"type", "turn_end"},
                {"id", "turn_end_dup_guard_live"},
                {"timestamp", QDateTime::currentDateTimeUtc().toMSecsSinceEpoch()},
                {"message", QJsonDocument::fromJson(lastAssistantMsgJson).object()},
            };
            dst.write(QJsonDocument(turnEndLine).toJson(QJsonDocument::Compact) + "\n");
            dst.close();
        } else {
            const qint64 nowMs = QDateTime::currentDateTimeUtc().addSecs(-90).toMSecsSinceEpoch();
            const QJsonObject assistantMsg1{
                {"role", "assistant"},
                {"model", "gpt-6.2-sol"},
                {"usage", QJsonObject{{"input", 4200}, {"output", 180}, {"cacheRead", 2600}, {"cacheWrite", 0}}},
            };
            {
                QFile f1(defaultBotSessDir + "/default-bot.jsonl");
                QVERIFY(f1.open(QIODevice::WriteOnly | QIODevice::Truncate));
                f1.write(QJsonDocument(QJsonObject{{"type", "message"}, {"id", "bot_msg_1"}, {"timestamp", nowMs}, {"message", assistantMsg1}}).toJson(QJsonDocument::Compact) + "\n");
                f1.write(QJsonDocument(QJsonObject{{"type", "turn_end"}, {"id", "bot_turn_end_1"}, {"timestamp", nowMs + 5}, {"message", assistantMsg1}}).toJson(QJsonDocument::Compact) + "\n");
                f1.close();
            }
            const QJsonObject assistantMsg2{
                {"role", "assistant"},
                {"model", "claude-sonnet-4-6"},
                {"usage", QJsonObject{{"input", 3000}, {"output", 420}, {"cacheRead", 1600}, {"cacheWrite", 0}}},
            };
            {
                QFile f2(projectBotSessDir + "/mall-bot.jsonl");
                QVERIFY(f2.open(QIODevice::WriteOnly | QIODevice::Truncate));
                f2.write(QJsonDocument(QJsonObject{{"type", "message"}, {"id", "bot_msg_2"}, {"timestamp", nowMs + 1000}, {"message", assistantMsg2}}).toJson(QJsonDocument::Compact) + "\n");
                f2.write(QJsonDocument(QJsonObject{{"type", "turn_end"}, {"id", "bot_turn_end_2"}, {"timestamp", nowMs + 1005}, {"message", assistantMsg2}}).toJson(QJsonDocument::Compact) + "\n");
                f2.close();
            }
            expectedBotRequests = 2;
            expectedBotTokens = 12000;
        }

        // Optional real local Relay + E2EE phone peer pre-seeding host identity & device store
        QProcess peerProc;
        const QString readyFile = temp.filePath("peer-ready.json");
        const QString connectedFile = temp.filePath("peer-connected.json");
        const QString stopFile = temp.filePath("peer-stop.flag");
        QString relayUrl = QStringLiteral("ws://127.0.0.1:1");
        QString hostCred = QStringLiteral("orbis_host_qa_usage_bot");
        QString hostId = QStringLiteral("host-qa-usage");
        const bool runLivePeer = !peerScript.isEmpty() && QFile::exists(peerScript);
        auto stopPeer = qScopeGuard([&]() {
            HostController::s_credentialLoader = nullptr;
            if (peerProc.state() != QProcess::NotRunning) {
                QFile sf(stopFile);
                if (sf.open(QIODevice::WriteOnly)) sf.write("1");
                if (!peerProc.waitForFinished(3000)) peerProc.kill();
            }
        });
        if (runLivePeer) {
            peerProc.setProcessChannelMode(QProcess::ForwardedChannels);
            peerProc.start(nodeBin, {peerScript, stateDir, readyFile, connectedFile, stopFile});
            QVERIFY(peerProc.waitForStarted(5000));
            QTRY_VERIFY_WITH_TIMEOUT(QFile::exists(readyFile), 10000);
            QFile rf(readyFile);
            QVERIFY(rf.open(QIODevice::ReadOnly));
            const QJsonObject readyObj = QJsonDocument::fromJson(rf.readAll()).object();
            relayUrl = readyObj.value("relayUrl").toString();
            hostCred = readyObj.value("hostHandle").toString();
            hostId = readyObj.value("hostId").toString();
            QVERIFY(!relayUrl.isEmpty() && !hostCred.isEmpty() && !hostId.isEmpty());
        }

        HostController::s_credentialLoader = [hostId, relayUrl, hostCred](const QString &, QString *) {
            return QJsonObject{
                {"hostId", hostId},
                {"email", QStringLiteral("qa@orbis.local")},
                {"relayUrl", relayUrl},
                {"credential", hostCred},
            };
        };

        const QByteArray oldHome = qgetenv("HOME");
        const QByteArray oldLanPort = qgetenv("ORBIS_LAN_PORT");
        qputenv("HOME", fakeHome.toUtf8());
        qputenv("ORBIS_LAN_PORT", "0");
        auto restoreHome = qScopeGuard([oldHome, oldLanPort]() {
            if (oldHome.isEmpty()) qunsetenv("HOME");
            else qputenv("HOME", oldHome);
            if (oldLanPort.isNull()) qunsetenv("ORBIS_LAN_PORT");
            else qputenv("ORBIS_LAN_PORT", oldLanPort);
        });

        {
            QSettings appearance(dataDir + "/appearance.ini", QSettings::IniFormat);
            appearance.beginGroup("Appearance");
            appearance.setValue("material", "mist");
            appearance.setValue("mode", "light");
            appearance.endGroup();
        }

        HostController controller(runtimeRoot, dataDir, stateDir, dataDir, false);
        controller.m_settings.setValue("relayUrl", relayUrl);
        controller.m_settings.setValue("runHost", runLivePeer);
        controller.m_settings.setValue("piIntegrationEnabled", false);
        controller.m_settings.setValue("claudeIntegrationEnabled", false);
        controller.m_settings.setValue("codexEnabled", false);
        controller.m_settings.setValue("dshEnabled", false);
        controller.m_tick.stop();

        QQmlApplicationEngine engine;
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());

        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1180, 920);
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.credentialsLoading() && !controller.busy(), 15000);

        if (runLivePeer) {
            controller.m_settings.setValue("relayUrl", relayUrl);
            controller.m_credential = hostCred;
            controller.m_hostId = hostId;
            if (!controller.desiredRunning()) controller.startHost();
            QTRY_VERIFY2_WITH_TIMEOUT(controller.state() == "connected" && QFile::exists(connectedFile),
                                      qPrintable(QString("state=%1 msg=%2 block=%3").arg(controller.state(), controller.message(), controller.connectionBlockReason())),
                                      20000);
            QTest::qWait(450);
            if (!shotDir.isEmpty()) {
                QDir().mkpath(shotDir);
                QVERIFY(window->grabWindow().save(shotDir + "/desktop-01b-overview-connected-live.png"));
            }
        }

        // Navigate to Agent page (page 2) and capture Agent shortcut screenshot
        auto *agentNavBtn = findVisualItem(window->contentItem(), "page-button-2");
        QVERIFY(agentNavBtn && agentNavBtn->isVisible());
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          agentNavBtn->mapToScene(agentNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 2);
        QTest::qWait(350);
        if (!shotDir.isEmpty()) {
            QDir().mkpath(shotDir);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-05-agent-usage-shortcut.png"));
        }

        // Open Token Usage subpage (page 8)
        auto *usageShortcutBtn = findVisualItem(window->contentItem(), "openTokenUsageShortcut");
        QVERIFY(usageShortcutBtn && usageShortcutBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(usageShortcutBtn, "clicked"));
        QTRY_COMPARE(window->property("page").toInt(), 8);

        auto *pane = findVisualItem(window->contentItem(), "tokenUsagePane");
        QTRY_VERIFY_WITH_TIMEOUT(pane && pane->isVisible(), 5000);
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().contains("summary"), 15000);

        // Verify Orbis Bot row exists and turn_end lines were NOT double-counted
        const auto summary = controller.tokenUsage().value("summary").toMap();
        QCOMPARE(summary.value("requestCount").toInt(), expectedBotRequests + 1);
        QCOMPARE(summary.value("totalTokens").toInt(), expectedBotTokens + 6000);

        auto *botRow = findVisualItem(pane, "usage-row-agent-orbisBot");
        QVERIFY2(botRow && botRow->isVisible(), "Orbis Bot row must appear in By-Agent usage table");

        auto scrollTo = [&](qreal y) {
            if (auto *pageScroll = findVisualItem(window->contentItem(), "pageScroll")) {
                for (auto *child : pageScroll->childItems()) {
                    if (child->inherits("QQuickFlickable")) {
                        child->setProperty("contentY", y);
                        break;
                    }
                }
            }
        };

        scrollTo(220);
        QTest::qWait(350);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-06-token-usage-by-agent.png"));
        }

        scrollTo(0);
        QTest::qWait(100);
        auto *agentSelector = findVisualItem(pane, "usageAgentSelector");
        QVERIFY(agentSelector && agentSelector->isVisible());
        QVERIFY(QMetaObject::invokeMethod(agentSelector, "clicked"));
        QQuickItem *botOption = nullptr;
        QTRY_VERIFY_WITH_TIMEOUT((botOption = findVisualItem(window->contentItem(), "usage-agent-orbisBot")) != nullptr && botOption->isVisible(), 5000);
        QVERIFY(QMetaObject::invokeMethod(botOption, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("agent").toString() == "orbisBot", 10000);

        const auto botOnlySummary = controller.tokenUsage().value("summary").toMap();
        QCOMPARE(botOnlySummary.value("requestCount").toInt(), expectedBotRequests);
        QCOMPARE(botOnlySummary.value("totalTokens").toInt(), expectedBotTokens);

        auto *requestsTab = findVisualItem(pane, "usage-tab-requests");
        QVERIFY(requestsTab);
        QVERIFY(QMetaObject::invokeMethod(requestsTab, "clicked"));
        auto *infoBtn = findVisualItem(pane, "usageInfoButton");
        QVERIFY(infoBtn);
        QVERIFY(QMetaObject::invokeMethod(infoBtn, "clicked"));
        QTest::qWait(350);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-07-token-usage-filtered-orbisbot.png"));
            scrollTo(520);
            QTest::qWait(250);
            QVERIFY(window->grabWindow().save(shotDir + "/desktop-07b-token-usage-recent-requests.png"));
            scrollTo(0);
        }

        if (runLivePeer) {
            // 3. Navigate to Resource Manager (page 5) against REAL live HostService + ResourceManager!
            QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 5)));
            QTRY_COMPARE(window->property("page").toInt(), 5);
            auto *rmView = findVisualItem(window->contentItem(), "resourceManagerView");
            QTRY_VERIFY_WITH_TIMEOUT(rmView && rmView->isVisible(), 5000);
            controller.refreshResources(true);
            QTRY_VERIFY_WITH_TIMEOUT(!controller.resourcesLoading() && controller.resourceSnapshot().contains("agents"), 10000);

            bool foundOrbisBotGroup = false;
            QString mallSessionItemId;
            QString mallRuntimeId;
            for (const QVariant &agVar : controller.resourceSnapshot().value("agents").toList()) {
                const QVariantMap ag = agVar.toMap();
                if (ag.value("id").toString() == "agent:orbisBot") {
                    foundOrbisBotGroup = true;
                    QCOMPARE(ag.value("label").toString(), QStringLiteral("Orbis Bot"));
                    QCOMPARE(ag.value("locality").toString(), QStringLiteral("local"));
                    const QVariantList sessions = ag.value("sessions").toList();
                    QCOMPARE(sessions.size(), 2);
                    for (const QVariant &sVar : sessions) {
                        const QVariantMap s = sVar.toMap();
                        if (s.value("title").toString() == QStringLiteral("商城项目")) {
                            QVERIFY2(s.value("cwd").toString().endsWith("/api-server"),
                                     qPrintable(QString("Expected projectDirs[0] api-server cwd, got %1").arg(s.value("cwd").toString())));
                            QVERIFY(s.value("pid").isNull() || s.value("pid").toInt() == 0);
                            mallSessionItemId = s.value("id").toString();
                            mallRuntimeId = s.value("runtimeId").toString();
                        }
                    }
                }
            }
            QVERIFY2(foundOrbisBotGroup && !mallSessionItemId.isEmpty(), "Real ResourceManager must expose agent:orbisBot with 商城项目 session");
            QQuickItem *renderedBotGroupLabel = nullptr;
            QTRY_VERIFY_WITH_TIMEOUT((renderedBotGroupLabel = findVisualItem(rmView, "resource-group-label-agent:orbisBot")) != nullptr && renderedBotGroupLabel->isVisible(), 5000);
            QCOMPARE(renderedBotGroupLabel->property("text").toString(), QStringLiteral("Orbis Bot"));
            QVERIFY2(findVisualItem(rmView, "resource-group-label-agent:pi") == nullptr, "In-process Orbis Bot must never render under Pi group in QML");

            rmView->setProperty("hostExpanded", true);
            QTest::qWait(400);
            if (!shotDir.isEmpty()) {
                QVERIFY(window->grabWindow().save(shotDir + "/desktop-08-resource-manager-orbisbot.png"));
            }

            // Terminate Project Bot session via real resources.action -> verify it transitions to 1 session while Host stays connected!
            controller.runResourceAction(QVariantMap{
                {"kind", "terminate_session"},
                {"sessionItemId", mallSessionItemId},
                {"runtimeId", mallRuntimeId},
            });
            QTRY_VERIFY_WITH_TIMEOUT(!controller.resourceActionBusy(), 10000);
            QCOMPARE(controller.state(), QStringLiteral("connected"));
            int remainingBotSessions = -1;
            for (const QVariant &agVar : controller.resourceSnapshot().value("agents").toList()) {
                const QVariantMap ag = agVar.toMap();
                if (ag.value("id").toString() == "agent:orbisBot") {
                    remainingBotSessions = ag.value("sessions").toList().size();
                }
            }
            QCOMPARE(remainingBotSessions, 1);
            QTest::qWait(350);
            if (!shotDir.isEmpty()) {
                QVERIFY(window->grabWindow().save(shotDir + "/desktop-08b-resource-manager-after-bot-sleep.png"));
            }

            // 4. Navigate to Page 7 (OrbisBotPane) and inspect real multi-project Bot Team ("Orbis Bot" + "商城项目" with api-server & web-app)
            QFile cf(connectedFile);
            QVERIFY(cf.open(QIODevice::ReadOnly));
            const QString mallBotId = QJsonDocument::fromJson(cf.readAll()).object().value("mallBotId").toString();
            QVERIFY(!mallBotId.isEmpty());

            QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 7)));
            QTRY_COMPARE(window->property("page").toInt(), 7);
            controller.selectBot(mallBotId);
            QTRY_VERIFY_WITH_TIMEOUT(controller.hostBot().value("name").toString() == QStringLiteral("商城项目") && !controller.busy(), 10000);
            const QVariantList pDirs = controller.hostBot().value("projectDirs").toList();
            QCOMPARE(pDirs.size(), 2);
            QTest::qWait(400);
            if (!shotDir.isEmpty()) {
                QVERIFY(window->grabWindow().save(shotDir + "/desktop-09-bot-team-multi-project.png"));
            }
        }
    }

};

QTEST_MAIN(TokenUsageDesktopTest)
#include "TokenUsageDesktopTest.moc"
