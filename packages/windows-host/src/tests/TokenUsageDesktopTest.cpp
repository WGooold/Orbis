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
}

/**
 * Verifies the desktop Host Token Usage page (ADR-0108):
 * - Sidebar entry page-button-9 ("用量") opens TokenUsagePane cleanly with zero QML warnings.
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

        const QString runtimeRoot = qEnvironmentVariable("ORBIS_WORKTREE_ROOT");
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

        const QByteArray oldHome = qgetenv("HOME");
        qputenv("HOME", fakeHome.toUtf8());
        auto restoreHome = qScopeGuard([oldHome]() {
            if (oldHome.isEmpty()) qunsetenv("HOME");
            else qputenv("HOME", oldHome);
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

        // Navigate to page 9 ("用量")
        auto *usageNavBtn = findVisualItem(window->contentItem(), "page-button-9");
        QVERIFY2(usageNavBtn && usageNavBtn->isVisible(), "Sidebar button page-button-9 ('用量') must be visible");
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          usageNavBtn->mapToScene(usageNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 9);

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

        // Switch away to page 0 ("概览") and back to page 9 ("用量") -> state must be preserved
        auto *overviewBtn = findVisualItem(window->contentItem(), "page-button-0");
        QVERIFY(overviewBtn);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          overviewBtn->mapToScene(overviewBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 0);

        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          usageNavBtn->mapToScene(usageNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 9);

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
