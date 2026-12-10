#include "../HostController.h"
#include "../NeuSurface.h"
#include <QApplication>
#include <QDateTime>
#include <QDir>
#include <QFile>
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
};

QTEST_MAIN(TokenUsageDesktopTest)
#include "TokenUsageDesktopTest.moc"
