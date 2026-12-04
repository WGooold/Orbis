#include "../HostController.h"
#include "../NeuSurface.h"
#include <QDateTime>
#include <QDir>
#include <QJsonArray>
#include <QJsonObject>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickItem>
#include <QQuickStyle>
#include <QQuickWindow>
#include <QSignalSpy>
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

QJsonObject buildSiteObject(const QString &version) {
#if defined(Q_OS_MACOS) && defined(Q_PROCESSOR_ARM_64)
    const QString macName = QStringLiteral("OrbisHost-%1-macos-arm64.dmg").arg(version);
#elif defined(Q_OS_MACOS)
    const QString macName = QStringLiteral("OrbisHost-%1-macos-x64.dmg").arg(version);
#else
    const QString macName = QStringLiteral("OrbisHost-%1-macos-arm64.dmg").arg(version);
#endif
    const QString winName = QStringLiteral("OrbisHost-%1-windows-x64-setup.exe").arg(version);
    return QJsonObject{
        {"version", version},
        {"windows", QJsonArray{QJsonObject{
            {"name", winName},
            {"url", "downloads/" + winName},
            {"checksumUrl", "downloads/" + winName + ".sha256"}
        }}},
        {"macos", QJsonArray{QJsonObject{
            {"name", macName},
            {"url", "downloads/" + macName},
            {"checksumUrl", "downloads/" + macName + ".sha256"}
        }}}
    };
}
}

class HostUpdatePromptTest : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        qputenv("ORBIS_NO_KEYCHAIN", "1");
        QQuickStyle::setStyle("Basic");
        QQuickWindow::setGraphicsApi(QSGRendererInterface::Software);
        qmlRegisterType<NeuSurface>("Orbis.Host", 1, 0, "NeuSurface");
    }

    void cleanup() {
        HostController::s_githubStarRunner = {};
    }

    // HOST-UPDATE-PROMPT-01: background discovery shows floating card across pages, emits tray notification once,
    // exposes one-click upgrade on Settings without manual check, and defers per-version for 24h while re-prompting on newer versions.
    void proactivePromptSnoozeSettingsAndOneClickConfirmation() {
        HostController::s_githubStarRunner = [](HostController::GitHubStarAction) {
            return HostController::GitHubStarCommandResult{true, true, 1, QStringLiteral("gh: Not Found (HTTP 404)")};
        };

        QTemporaryDir root;
        QVERIFY(root.isValid());
        const QString dataDir = root.path() + "/desktop";
        QDir().mkpath(dataDir);

        HostController controller(root.path(), dataDir, root.path() + "/state", dataDir, false);
        controller.m_tick.stop();
        controller.m_siteUrl = QStringLiteral("https://test.orbising.local/v1/site");

        // Make GitHub star prompt eligible too so we verify update prompt takes visual precedence.
        QTRY_COMPARE(controller.githubStarState(), QString("notStarred"));
        controller.m_credential = "orbis_host_fixture";
        controller.m_state = "connected";
        controller.m_devices = QVariantList{QVariantMap{{"deviceId", "phone-1"}, {"label", "iPhone"}, {"path", "relay"}}};
        controller.evaluateGitHubStarPrompt();
        QVERIFY(controller.githubStarPromptVisible());

        QQmlApplicationEngine engine;
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());

        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1180, 820);
        QVERIFY(QTest::qWaitForWindowExposed(window));

        QSignalSpy notifications(&controller, &HostController::notification);
        QSignalSpy updatePrompts(&controller, &HostController::updateConfirmationRequested);

        controller.applySiteUpdateDocument(buildSiteObject(QStringLiteral("99.1.0")), false);

        QVERIFY(controller.hostUpdateAvailable());
        QCOMPARE(controller.hostUpdateVersion(), QString("99.1.0"));
        QVERIFY(controller.hostUpdatePromptVisible());
        QCOMPARE(notifications.size(), 1);
        QVERIFY(!controller.githubStarPromptVisible());

        auto *updateCard = findVisualItem(window->contentItem(), "hostUpdatePromptCard");
        auto *starCard = findVisualItem(window->contentItem(), "githubStarPromptCard");
        QVERIFY(updateCard && starCard);
        QTRY_VERIFY(updateCard->isVisible());
        QVERIFY(!starCard->isVisible());

        const QString shotDir = qEnvironmentVariable("ORBIS_UPDATE_SHOT_DIR");
        if (!shotDir.isEmpty()) {
            QDir().mkpath(shotDir);
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(shotDir + "/01-update-detected-with-prompt.png"));
        }

        // Repeated background checks for the same version do not spam tray notifications.
        controller.applySiteUpdateDocument(buildSiteObject(QStringLiteral("99.1.0")), false);
        QCOMPARE(notifications.size(), 1);

        // Clicking "稍后" snoozes 99.1.0 for 24h and hides the update card.
        auto *laterBtn = findVisualItem(window->contentItem(), "hostUpdatePromptLater");
        QVERIFY(laterBtn);
        QVERIFY(!window->grabWindow().isNull());
        QTest::qWait(16);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, laterBtn->mapRectToScene(laterBtn->boundingRect()).center().toPoint());
        QTRY_VERIFY(!controller.hostUpdatePromptVisible());
        QCOMPARE(controller.m_settings.value("updateNagVersion").toString(), QString("99.1.0"));
        QVERIFY(controller.m_settings.value("updateNagDeferredUntil", 0).toLongLong() > QDateTime::currentMSecsSinceEpoch());

        // Even while floating prompt is snoozed, the outermost bottom-left version control shows a compact
        // download icon across pages without opening Settings or manually clicking "Check for updates".
        auto *sidebarVersionBtn = findVisualItem(window->contentItem(), "sidebarVersionButton");
        auto *sidebarUpgradeIcon = findVisualItem(window->contentItem(), "sidebarUpdateHostButton");
        QVERIFY(sidebarVersionBtn && sidebarUpgradeIcon);
        QTRY_VERIFY(sidebarUpgradeIcon->isVisible());
        QVERIFY(findVisualItem(window->contentItem(), "settingsUpdateHostButton") == nullptr);
        QVERIFY(findVisualItem(window->contentItem(), "settingsCheckUpdateButton") == nullptr);
        if (!shotDir.isEmpty()) {
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(shotDir + "/02-update-sidebar-only.png"));
        }

        // When an even newer version (99.2.0) is published, the proactive card and notification re-appear automatically!
        controller.applySiteUpdateDocument(buildSiteObject(QStringLiteral("99.2.0")), false);
        QCOMPARE(controller.hostUpdateVersion(), QString("99.2.0"));
        QVERIFY(controller.hostUpdatePromptVisible());
        QCOMPARE(notifications.size(), 2);

        // Clicking "立即升级" on the floating card opens hostUpdateDialog directly.
        auto *actionBtn = findVisualItem(window->contentItem(), "hostUpdatePromptAction");
        QVERIFY(actionBtn && actionBtn->isVisible());
        QVERIFY(!window->grabWindow().isNull());
        QTest::qWait(16);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, actionBtn->mapRectToScene(actionBtn->boundingRect()).center().toPoint());
        QTRY_COMPARE(updatePrompts.size(), 1);
        auto *dialog = window->findChild<QObject *>("hostUpdateDialog");
        QVERIFY(dialog && dialog->property("visible").toBool());
        QMetaObject::invokeMethod(dialog, "reject");

        controller.shutdown();
    }
};
QTEST_MAIN(HostUpdatePromptTest)
#include "HostUpdatePromptTest.moc"
