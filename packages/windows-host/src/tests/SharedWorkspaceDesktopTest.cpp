#include "../HostController.h"
#include "../NeuSurface.h"
#include <QApplication>
#include <QDir>
#include <QFile>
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

class SharedWorkspaceDesktopTest : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        qputenv("ORBIS_NO_KEYCHAIN", "1");
        QQuickStyle::setStyle("Basic");
        QQuickWindow::setGraphicsApi(QSGRendererInterface::Software);
        qmlRegisterType<NeuSurface>("Orbis.Host", 1, 0, "NeuSurface");
    }

    void sharedWorkspacePaneRendersAndInteractsCleanly() {
        const QString nodeBin = QStandardPaths::findExecutable("node");
        QVERIFY2(!nodeBin.isEmpty(), "node executable must be on PATH");

        const QString runtimeRoot = qEnvironmentVariable("ORBIS_WORKTREE_ROOT");
        QVERIFY2(!runtimeRoot.isEmpty() && QFile::exists(runtimeRoot + "/packages/host/dist/desktop-bridge.js"),
                 "ORBIS_WORKTREE_ROOT must point to built worktree");

        const QString shotDir = qEnvironmentVariable("ORBIS_SW_SCREENSHOT_DIR");
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString dataDir = temp.filePath("desktop");
        const QString stateDir = temp.filePath("host-state");
        const QString folderA = temp.filePath("OrbisWorkspace");
        const QString folderB = temp.filePath("DesignNotes");
        QDir().mkpath(dataDir);
        QDir().mkpath(stateDir);
        QDir().mkpath(folderA);
        QDir().mkpath(folderB);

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
        controller.m_credential = "orbis_host_qa_sw";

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

        // Navigate to page 7 ("工作区")
        auto *wsNavBtn = findVisualItem(window->contentItem(), "page-button-7");
        QVERIFY2(wsNavBtn && wsNavBtn->isVisible(), "Sidebar button page-button-7 ('工作区') must be visible");
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          wsNavBtn->mapToScene(wsNavBtn->boundingRect().center()).toPoint());
        QTRY_COMPARE(window->property("page").toInt(), 7);

        auto *pane = findVisualItem(window->contentItem(), "sharedWorkspacePane");
        QTRY_VERIFY_WITH_TIMEOUT(pane && pane->isVisible(), 5000);
        QTRY_VERIFY_WITH_TIMEOUT(!controller.sharedWorkspacesLoading(), 10000);

        // 1. Verify header & empty state fill the content width cleanly (no Pane collapse)
        auto *headerCard = findVisualItem(pane, "sharedWorkspaceHeaderCard");
        auto *emptyCard = findVisualItem(pane, "sharedWorkspaceEmptyCard");
        QVERIFY(headerCard && emptyCard && emptyCard->isVisible());
        QVERIFY2(headerCard->width() >= 760, qPrintable(QString("Header card collapsed: width=%1").arg(headerCard->width())));
        QVERIFY2(emptyCard->width() >= 760, qPrintable(QString("Empty card collapsed: width=%1").arg(emptyCard->width())));
        QVERIFY2(emptyCard->height() >= 180, qPrintable(QString("Empty card too short: height=%1").arg(emptyCard->height())));

        // Verify low-intrusion info toggle starts collapsed and toggles cleanly
        auto *infoBtn = findVisualItem(pane, "sharedWorkspaceInfoBtn");
        auto *infoText = findVisualItem(pane, "sharedWorkspaceInfoText");
        QVERIFY(infoBtn && infoText);
        QVERIFY(!infoText->isVisible());
        QVERIFY(QMetaObject::invokeMethod(infoBtn, "clicked"));
        QTRY_VERIFY(infoText->isVisible());
        QVERIFY(QMetaObject::invokeMethod(infoBtn, "clicked"));
        QTRY_VERIFY(!infoText->isVisible());

        QTest::qWait(120);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/01-workspace-empty-light.png"));
        }

        // 2. Add two real folders and verify full-width card layout + controls
        controller.addSharedWorkspace(folderA, "Orbis 代码库");
        QTRY_VERIFY_WITH_TIMEOUT(!controller.sharedWorkspacesLoading() && controller.sharedWorkspaces().size() == 1, 10000);
        controller.addSharedWorkspace(folderB, "设计资料");
        QTRY_VERIFY_WITH_TIMEOUT(!controller.sharedWorkspacesLoading() && controller.sharedWorkspaces().size() == 2, 10000);

        QTRY_VERIFY(!emptyCard->isVisible());

        const auto roots = controller.sharedWorkspaces();
        const QString idA = roots.at(0).toMap().value("id").toString();
        const QString idB = roots.at(1).toMap().value("id").toString();
        QVERIFY(!idA.isEmpty() && !idB.isEmpty());

        auto *cardA = findVisualItem(pane, "workspaceCard_" + idA);
        auto *cardB = findVisualItem(pane, "workspaceCard_" + idB);
        QTRY_VERIFY(cardA && cardB);
        QVERIFY2(cardA->width() >= 760 && cardB->width() >= 760,
                 qPrintable(QString("Workspace cards collapsed: A=%1 B=%2").arg(cardA->width()).arg(cardB->width())));

        // 3. Toggle folder A to read-write via segmented control
        auto *rwBtnA = findVisualItem(pane, "workspacePerm_readwrite_" + idA);
        QVERIFY(rwBtnA && rwBtnA->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(rwBtnA, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.sharedWorkspacesLoading() && controller.sharedWorkspaces().at(0).toMap().value("readOnly").toBool() == false, 10000);

        // 4. Pause folder B via master toggle
        auto *toggleB = findVisualItem(pane, "workspaceToggle_" + idB);
        QVERIFY(toggleB && toggleB->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(toggleB, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(!controller.sharedWorkspacesLoading() && controller.sharedWorkspaces().at(1).toMap().value("enabled").toBool() == false, 10000);

        QTest::qWait(150);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/02-workspace-list-light.png"));
        }

        // 5. Capture dark mode screenshot
        auto *theme = engine.singletonInstance<QObject *>("Orbis.Host", "Theme");
        QVERIFY(theme);
        auto *prefs = theme->property("preferences").value<QObject *>();
        QVERIFY(prefs);
        prefs->setProperty("mode", "dark");
        QTest::qWait(150);
        if (!shotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(shotDir + "/03-workspace-list-dark.png"));
        }

        // Switch back to light for popup check
        prefs->setProperty("mode", "light");
        QTest::qWait(100);

        // 6. Test remove confirmation popup flow
        auto *removeBtnB = findVisualItem(pane, "workspaceRemove_" + idB);
        QVERIFY(removeBtnB && removeBtnB->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(removeBtnB, "clicked"));

        auto *popup = window->findChild<QObject *>("confirmRemoveWorkspacePopup");
        QVERIFY(popup);
        QTRY_VERIFY(popup->property("visible").toBool());

        auto *confirmBtn = popup->findChild<QObject *>("confirmRemoveWorkspaceBtn");
        QVERIFY(confirmBtn);
        QVERIFY(QMetaObject::invokeMethod(confirmBtn, "clicked"));
        QTRY_VERIFY(!popup->property("visible").toBool());
        QTRY_VERIFY_WITH_TIMEOUT(!controller.sharedWorkspacesLoading() && controller.sharedWorkspaces().size() == 1, 10000);

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }
};

QTEST_MAIN(SharedWorkspaceDesktopTest)
#include "SharedWorkspaceDesktopTest.moc"
