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

        const QString runtimeRoot = qEnvironmentVariable("ORBIS_WORKTREE_ROOT");
        QVERIFY2(!runtimeRoot.isEmpty() && QFile::exists(runtimeRoot + "/packages/host/dist/desktop-bridge.js"),
                 "ORBIS_WORKTREE_ROOT must point to built worktree");

        const QString shotDir = qEnvironmentVariable("ORBIS_BOT_SCREENSHOT_DIR");
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);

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
        window->resize(1180, 880);
        QVERIFY(QTest::qWaitForWindowExposed(window));

        // Wait for REAL desktop-bridge.js + BotManager initialization
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 15000);

        // Verify empty {} snapshot guard does NOT overwrite valid BotManager snapshot
        const int initialRev = controller.hostBot().value("revision", -1).toInt();
        QVERIFY2(initialRev >= 0, "Initial hostBot snapshot should arrive from real BotManager on initialize");
        controller.applyHostBot(QJsonObject{});
        QCOMPARE(controller.hostBot().value("revision", -1).toInt(), initialRev);

        // Click sidebar button for page 8 ("总管")
        auto *botNavBtn = findVisualItem(window->contentItem(), "page-button-8");
        QVERIFY2(botNavBtn && botNavBtn->isVisible(), "Sidebar button page-button-8 ('总管') must be visible");
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          botNavBtn->mapToScene(botNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 8);

        auto *botPane = findVisualItem(window->contentItem(), "orbisBotPane");
        QTRY_VERIFY_WITH_TIMEOUT(botPane && botPane->isVisible(), 5000);
        QTRY_VERIFY_WITH_TIMEOUT(botPane->property("loadedRevision").toInt() >= 0 && !controller.busy(), 10000);

        auto *headerCard = findVisualItem(botPane, "botHeaderCard");
        auto *configCard = findVisualItem(botPane, "botConfigCard");
        QVERIFY(headerCard && configCard);
        QVERIFY2(headerCard->height() >= 70 && configCard->height() >= 400,
                 qPrintable(QString("Cards collapsed! header=%1 config=%2").arg(headerCard->height()).arg(configCard->height())));

        QTest::qWait(120);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/01-qt-bot-light-initial.png"));
        }

        // Edit agent, spawnMode, SOUL.md, MEMORY.md and click Save against REAL BotManager
        auto *claudeBtn = findVisualItem(botPane, "botAgent_claude");
        auto *headlessBtn = findVisualItem(botPane, "botSpawn_headless");
        auto *soulEditor = findVisualItem(botPane, "botSoulEditor");
        auto *memoryEditor = findVisualItem(botPane, "botMemoryEditor");
        auto *saveBtn = findVisualItem(botPane, "saveBotBtn");
        QVERIFY(claudeBtn && headlessBtn && soulEditor && memoryEditor && saveBtn);

        QVERIFY(QMetaObject::invokeMethod(claudeBtn, "clicked"));
        QVERIFY(QMetaObject::invokeMethod(headlessBtn, "clicked"));
        const QString customSoul = "# Orbis 总管准则\n- 先分析根因，再派发独立 Git Worktree 子任务\n- 关键写操作必须请求手机端确认";
        const QString customMem = "# 跨项目长期记忆\n- 主力仓库：/Volumes/WD1TB/Orbis/worktrees/orbis-bot\n- 偏好语言：简体中文";
        soulEditor->setProperty("text", customSoul);
        memoryEditor->setProperty("text", customMem);

        const int revBeforeSave = botPane->property("loadedRevision").toInt();
        QVERIFY(saveBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(saveBtn, "clicked"));

        QTRY_VERIFY_WITH_TIMEOUT(botPane->property("loadedRevision").toInt() > revBeforeSave && !controller.busy(), 10000);
        QCOMPARE(controller.message(), QString("总管设置已保存"));
        QCOMPARE(controller.hostBot().value("agentKind").toString(), QString("claude"));
        QCOMPARE(controller.hostBot().value("spawnMode").toString(), QString("headless"));

        // Verify real SOUL.md and MEMORY.md persisted on disk inside stateDir/bot/
        QFile soulFile(stateDir + "/bot/home/SOUL.md");
        QFile memFile(stateDir + "/bot/home/MEMORY.md");
        QVERIFY(soulFile.open(QIODevice::ReadOnly));
        QVERIFY(memFile.open(QIODevice::ReadOnly));
        QVERIFY(QString::fromUtf8(soulFile.readAll()).contains("先分析根因"));
        QVERIFY(QString::fromUtf8(memFile.readAll()).contains("简体中文"));

        QTest::qWait(120);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/02-qt-bot-light-saved.png"));
        }

        // Exercise "开启新对话" -> F5 confirmation dialog -> confirm -> real bot.reset
        auto *resetBtn = findVisualItem(botPane, "resetBotBtn");
        QVERIFY(resetBtn && resetBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(resetBtn, "clicked"));

        auto *resetPopup = window->findChild<QObject *>("confirmResetBotPopup");
        QVERIFY(resetPopup);
        QTRY_VERIFY(resetPopup->property("visible").toBool());
        QTest::qWait(100);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/03-qt-bot-reset-confirm.png"));
        }

        auto *confirmResetBtn = resetPopup->findChild<QObject *>("confirmResetBotBtn");
        QVERIFY(confirmResetBtn);
        const int revBeforeReset = botPane->property("loadedRevision").toInt();
        QVERIFY(QMetaObject::invokeMethod(confirmResetBtn, "clicked"));
        QTRY_VERIFY(!resetPopup->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(!controller.busy() && controller.message() == QString("已开启新的总管对话"), 10000);
        QVERIFY(botPane->property("loadedRevision").toInt() >= revBeforeReset);
        QCOMPARE(controller.message(), QString("已开启新的总管对话"));

        // Inject live dispatched items snapshot (1 needs_you + 1 running) & verify UI + scroll + dark theme
        QJsonObject liveSnap = QJsonObject::fromVariantMap(controller.hostBot());
        liveSnap.insert("revision", liveSnap.value("revision").toInt() + 1);
        liveSnap.insert("status", "needs_you");
        liveSnap.insert("needsYouCount", 1);
        liveSnap.insert("runningCount", 1);
        liveSnap.insert("items", QJsonArray{
            QJsonObject{
                {"id", "disp-1"},
                {"title", "重构移动端连接握手与错误提示"},
                {"agentKind", "claude"},
                {"cwd", "/Volumes/WD1TB/Orbis/worktrees/handshake"},
                {"branch", "bot/handshake-fix"},
                {"status", "needs_you"},
                {"createdAt", 1764547200000LL},
                {"updatedAt", 1764547260000LL}
            },
            QJsonObject{
                {"id", "disp-2"},
                {"title", "补充 Host 协议层回归测试覆盖"},
                {"agentKind", "codex"},
                {"cwd", "/Volumes/WD1TB/Orbis/worktrees/proto-tests"},
                {"branch", "bot/proto-tests"},
                {"status", "running"},
                {"createdAt", 1764547210000LL},
                {"updatedAt", 1764547270000LL}
            }
        });
        controller.receiveLine(QJsonObject{{"event", "hostBot"}, {"snapshot", liveSnap}});

        auto *statusLabel = findVisualItem(botPane, "botStatusLabel");
        auto *dispatchCard = findVisualItem(botPane, "botDispatchCard");
        QTRY_VERIFY(statusLabel && dispatchCard && dispatchCard->isVisible());
        QCOMPARE(statusLabel->property("text").toString(), QString("1 个等待审批"));

        // Scroll down to show dispatched items card clearly
        auto *scroll = window->findChild<QObject *>("pageScroll");
        auto *viewport = scroll ? qobject_cast<QQuickItem *>(scroll->property("contentItem").value<QObject *>()) : nullptr;
        QVERIFY(viewport);
        const qreal maxScroll = qMax(0.0, viewport->property("contentHeight").toReal() - viewport->height());
        viewport->setProperty("contentY", maxScroll);
        QTest::qWait(120);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/04-qt-bot-light-dispatched.png"));
        }

        // Switch Theme to Dark mode and capture dark appearance screenshot
        auto *theme = engine.singletonInstance<QObject *>("Orbis.Host", "Theme");
        QVERIFY(theme);
        auto *prefs = theme->property("preferences").value<QObject *>();
        QVERIFY(prefs);
        prefs->setProperty("mode", "dark");
        viewport->setProperty("contentY", 0.0);
        QTest::qWait(150);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/05-qt-bot-dark-overview.png"));
        }

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }
};

QTEST_MAIN(OrbisBotDesktopTest)
#include "OrbisBotDesktopTest.moc"
