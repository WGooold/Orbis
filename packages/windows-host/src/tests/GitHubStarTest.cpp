#include "../HostController.h"
#include "../NeuSurface.h"
#include <QDateTime>
#include <QDir>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickItem>
#include <QQuickStyle>
#include <QQuickWindow>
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

class GitHubStarTest : public QObject {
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

    // HOST-STAR-01: when gh CLI confirms HTTP 404 (not starred), clicking stars directly via gh without opening the browser.
    void directGhStarSucceedsAndUpdatesHeaderButton() {
        int checkCalls = 0;
        int starCalls = 0;
        HostController::s_githubStarRunner = [&](HostController::GitHubStarAction action) {
            if (action == HostController::GitHubStarAction::Check) {
                ++checkCalls;
                return HostController::GitHubStarCommandResult{true, true, 1, QStringLiteral("gh: Not Found (HTTP 404)")};
            }
            ++starCalls;
            return HostController::GitHubStarCommandResult{true, true, 0, QString()};
        };

        QTemporaryDir root;
        QVERIFY(root.isValid());
        const QString dataDir = root.path() + "/desktop";
        QDir().mkpath(dataDir);

        HostController controller(root.path(), dataDir, root.path() + "/state", dataDir, false);
        controller.m_tick.stop();
        QList<QUrl> openedUrls;
        controller.m_githubUrlOpener = [&](const QUrl &url) { openedUrls.append(url); return true; };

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

        QTRY_COMPARE(controller.githubStarState(), QString("notStarred"));
        QCOMPARE(checkCalls, 1);

        auto *button = findVisualItem(window->contentItem(), "githubStarButton");
        auto *caption = findVisualItem(window->contentItem(), "githubStarCaption");
        QVERIFY(button && caption);
        QVERIFY(button->isVisible());
        QCOMPARE(caption->property("text").toString(), QString("Star on GitHub"));

        QVERIFY(!window->grabWindow().isNull());
        QTest::qWait(16);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, button->mapRectToScene(button->boundingRect()).center().toPoint());

        QTRY_COMPARE(controller.githubStarState(), QString("starred"));
        QCOMPARE(starCalls, 1);
        QVERIFY(openedUrls.isEmpty());
        QCOMPARE(caption->property("text").toString(), QString("已 Star"));

        // Clicking again after starring opens the repository in the browser.
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, button->mapRectToScene(button->boundingRect()).center().toPoint());
        QTRY_COMPARE(openedUrls.size(), 1);
        QCOMPARE(openedUrls.first().toString(), QString("https://github.com/WGooold/Orbis"));

        controller.shutdown();
    }

    // HOST-STAR-01: when gh CLI confirms HTTP 204, the button starts in the starred state.
    void alreadyStarredDetectedOnStartup() {
        HostController::s_githubStarRunner = [](HostController::GitHubStarAction action) {
            if (action == HostController::GitHubStarAction::Check) {
                return HostController::GitHubStarCommandResult{true, true, 0, QStringLiteral("HTTP/2.0 204 No Content\n")};
            }
            return HostController::GitHubStarCommandResult{};
        };

        QTemporaryDir root;
        QVERIFY(root.isValid());
        HostController controller(root.path(), root.path() + "/desktop", root.path() + "/state", root.path() + "/desktop", false);
        controller.m_tick.stop();

        QTRY_COMPARE(controller.githubStarState(), QString("starred"));
        controller.shutdown();
    }

    // HOST-STAR-01: when gh CLI is unavailable or direct star fails, clicking falls back to opening GitHub in the browser.
    void fallsBackToBrowserWhenGhUnavailableOrFails() {
        HostController::s_githubStarRunner = [](HostController::GitHubStarAction action) {
            if (action == HostController::GitHubStarAction::Check) {
                return HostController::GitHubStarCommandResult{true, true, 1, QStringLiteral("gh: Not Found (HTTP 404)")};
            }
            return HostController::GitHubStarCommandResult{true, true, 1, QStringLiteral("gh: HTTP 401 Unauthorized")};
        };

        QTemporaryDir root;
        QVERIFY(root.isValid());
        HostController controller(root.path(), root.path() + "/desktop", root.path() + "/state", root.path() + "/desktop", false);
        controller.m_tick.stop();
        QList<QUrl> openedUrls;
        controller.m_githubUrlOpener = [&](const QUrl &url) { openedUrls.append(url); return true; };

        QTRY_COMPARE(controller.githubStarState(), QString("notStarred"));
        controller.starOnGitHub();
        QTRY_COMPARE(controller.githubStarState(), QString("web"));
        QCOMPARE(openedUrls.size(), 1);
        QCOMPARE(openedUrls.first().toString(), QString("https://github.com/WGooold/Orbis"));

        // Subsequent clicks in web mode continue opening the repository URL.
        controller.starOnGitHub();
        QCOMPARE(openedUrls.size(), 2);
        controller.shutdown();
    }

    // HOST-STAR-02: low-intrusion prompt appears only when activated + paired + connected,
    // persists a 3-day cooldown on "稍后", and hides permanently when starred; Settings also exposes a Star button.
    void promptTriggersAfterValueMomentAndPersistsCooldownAndCompletion() {
        HostController::s_githubStarRunner = [](HostController::GitHubStarAction action) {
            if (action == HostController::GitHubStarAction::Check) {
                return HostController::GitHubStarCommandResult{true, true, 1, QStringLiteral("gh: Not Found (HTTP 404)")};
            }
            return HostController::GitHubStarCommandResult{true, true, 0, QString()};
        };

        QTemporaryDir root;
        QVERIFY(root.isValid());
        const QString dataDir = root.path() + "/desktop";
        QDir().mkpath(dataDir);

        HostController controller(root.path(), dataDir, root.path() + "/state", dataDir, false);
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
        window->resize(1180, 820);
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_COMPARE(controller.githubStarState(), QString("notStarred"));

        // Hidden before activation + pairing + connection.
        auto *promptCard = findVisualItem(window->contentItem(), "githubStarPromptCard");
        QVERIFY(promptCard);
        QVERIFY(!controller.githubStarPromptVisible());
        QVERIFY(!promptCard->isVisible());

        // Simulate reaching the value moment: activated, paired device, connected.
        controller.m_credential = "orbis_host_fixture";
        controller.m_state = "connected";
        controller.m_devices = QVariantList{QVariantMap{{"deviceId", "phone-1"}, {"label", "iPhone"}, {"path", "relay"}}};
        controller.evaluateGitHubStarPrompt();
        QTRY_VERIFY(controller.githubStarPromptVisible());
        QTRY_VERIFY(promptCard->isVisible());

        // Clicking "稍后" hides the prompt and persists a 3-day cooldown.
        auto *laterBtn = findVisualItem(window->contentItem(), "githubStarPromptLater");
        QVERIFY(laterBtn);
        QVERIFY(!window->grabWindow().isNull());
        QTest::qWait(16);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, laterBtn->mapRectToScene(laterBtn->boundingRect()).center().toPoint());
        QTRY_VERIFY(!controller.githubStarPromptVisible());
        QVERIFY(controller.m_settings.value("starNagDeferredUntil", 0).toLongLong() > QDateTime::currentMSecsSinceEpoch());

        // Reset cooldown to test starring from the Settings page silences future prompts permanently.
        controller.m_githubStarPromptDismissed = false;
        controller.m_settings.remove("starNagDeferredUntil");
        controller.evaluateGitHubStarPrompt();
        QTRY_VERIFY(controller.githubStarPromptVisible());

        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 3)));
        QTRY_COMPARE(window->property("page").toInt(), 3);
        auto *settingsBtn = findVisualItem(window->contentItem(), "settingsGithubStarButton");
        QVERIFY(settingsBtn);
        QTRY_VERIFY(settingsBtn->isVisible());
        QCOMPARE(settingsBtn->property("text").toString(), QString("Star on GitHub"));

        controller.starOnGitHub();
        QTRY_COMPARE(controller.githubStarState(), QString("starred"));
        QVERIFY(!controller.githubStarPromptVisible());
        QVERIFY(controller.m_settings.value("starNagCompleted", false).toBool());
        QCOMPARE(settingsBtn->property("text").toString(), QString("已 Star · 感谢支持"));

        controller.shutdown();
    }
};
QTEST_MAIN(GitHubStarTest)
#include "GitHubStarTest.moc"
