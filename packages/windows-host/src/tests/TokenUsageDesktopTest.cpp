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
 * Verifies the desktop Host Token Usage page (ADR-0107):
 * - Sidebar entry page-button-9 ("用量") opens TokenUsagePane cleanly with zero QML warnings.
 * - Real Node desktop-bridge usage.read / usage.sync scans synthetic local Claude session logs
 *   and populates KPI cards, agent filters, and detail tabs.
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
        QDir().mkpath(claudeProj);
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);

        // Seed one synthetic Claude Code session JSONL line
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
        QCOMPARE(summary.value("requestCount").toInt(), 1);
        QCOMPARE(summary.value("totalTokens").toInt(), 6000);

        auto *tokensLbl = findVisualItem(pane, "usageTotalTokensValue");
        auto *reqLbl = findVisualItem(pane, "usageRequestCountValue");
        QVERIFY(tokensLbl && reqLbl);
        QCOMPARE(tokensLbl->property("text").toString(), QStringLiteral("6.0K"));
        QCOMPARE(reqLbl->property("text").toString(), QStringLiteral("1"));

        // Verify tab switch and range switch work cleanly
        auto *modelTab = findVisualItem(pane, "usage-tab-model");
        QVERIFY(modelTab);
        QVERIFY(QMetaObject::invokeMethod(modelTab, "clicked"));
        QCOMPARE(pane->property("detailTab").toString(), QStringLiteral("model"));

        auto *range30d = findVisualItem(pane, "usage-range-30d");
        QVERIFY(range30d);
        QVERIFY(QMetaObject::invokeMethod(range30d, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.tokenUsageLoading() && controller.tokenUsage().value("range").toString() == "30d", 10000);

        QStringList warningTexts;
        for (const auto &err : qmlWarnings) warningTexts.append(err.toString());
        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(QString("Unexpected QML warnings:\n%1").arg(warningTexts.join("\n"))));
    }
};

QTEST_MAIN(TokenUsageDesktopTest)
#include "TokenUsageDesktopTest.moc"
