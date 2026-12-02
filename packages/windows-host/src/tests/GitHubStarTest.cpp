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

    // HOST-STAR-01 / 03: direct gh star never opens browser, pops completion Notice toast,
    // and clicking again when already starred shows an already-starred reminder without opening browser.
    void directGhStarShowsCompletionNoticeAndRepeatClickRemindsWithoutBrowser() {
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
        auto *noticeToast = findVisualItem(window->contentItem(), "githubStarNoticeToast");
        auto *noticeLabel = findVisualItem(window->contentItem(), "githubStarNoticeLabel");
        QVERIFY(button && caption && noticeToast && noticeLabel);
        QVERIFY(button->isVisible());
        QVERIFY(!noticeToast->isVisible());
        QCOMPARE(caption->property("text").toString(), QString("Star on GitHub"));

        QVERIFY(!window->grabWindow().isNull());
        QTest::qWait(16);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, button->mapRectToScene(button->boundingRect()).center().toPoint());

        QTRY_COMPARE(controller.githubStarState(), QString("starred"));
        QCOMPARE(starCalls, 1);
        QVERIFY(openedUrls.isEmpty());
        QCOMPARE(caption->property("text").toString(), QString("已 Star"));
        QTRY_VERIFY(noticeToast->isVisible());
        QCOMPARE(noticeLabel->property("text").toString(), QString("已在 GitHub 为 Orbis 点好 Star，感谢支持"));

        controller.dismissGitHubStarNotice();
        QTRY_VERIFY(!noticeToast->isVisible());

        // Clicking again when already starred never opens GitHub; it reminds the user they already starred.
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, button->mapRectToScene(button->boundingRect()).center().toPoint());
        QTRY_VERIFY(noticeToast->isVisible());
        QCOMPARE(noticeLabel->property("text").toString(), QString("已经为 Orbis 点过 Star，感谢支持"));
        QCOMPARE(starCalls, 1);
        QVERIFY(openedUrls.isEmpty());

        controller.shutdown();
    }

    // HOST-STAR-01: when gh CLI confirms HTTP 204 on startup, Settings renders static confirmation and Header click reminds.
    void alreadyStarredDetectedOnStartupShowsStaticSettingsConfirmation() {
        HostController::s_githubStarRunner = [](HostController::GitHubStarAction action) {
            if (action == HostController::GitHubStarAction::Check) {
                return HostController::GitHubStarCommandResult{true, true, 0, QStringLiteral("HTTP/2.0 204 No Content\n")};
            }
            return HostController::GitHubStarCommandResult{};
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

        QTRY_COMPARE(controller.githubStarState(), QString("starred"));
        QVERIFY(!controller.githubStarHeaderVisible());
        auto *headerBtn = findVisualItem(window->contentItem(), "githubStarButton");
        QVERIFY(headerBtn);
        QVERIFY(!headerBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 3)));
        QTRY_COMPARE(window->property("page").toInt(), 3);

        auto *settingsStatus = findVisualItem(window->contentItem(), "settingsGithubStarStatus");
        auto *settingsStatusLabel = findVisualItem(window->contentItem(), "settingsGithubStarStatusLabel");
        auto *settingsBtn = findVisualItem(window->contentItem(), "settingsGithubStarButton");
        QVERIFY(settingsStatus && settingsStatusLabel && settingsBtn);
        QVERIFY(settingsStatus->isVisible());
        QVERIFY(!settingsBtn->isVisible());
        QCOMPARE(settingsStatusLabel->property("text").toString(), QString("已点过 Star，感谢支持"));

        controller.starOnGitHub();
        QVERIFY(openedUrls.isEmpty());
        QCOMPARE(controller.githubStarNotice(), QString("已经为 Orbis 点过 Star，感谢支持"));

        controller.shutdown();
    }

    // HOST-STAR-01: matching Orca, failed direct PUT switches to explicit "web" mode without auto-opening browser.
    void directStarFailureSwitchesToWebModeWithoutAutoOpeningBrowser() {
        HostController::s_githubStarRunner = [](HostController::GitHubStarAction action) {
            if (action == HostController::GitHubStarAction::Check) {
                return HostController::GitHubStarCommandResult{true, true, 1, QStringLiteral("gh: Not Found (HTTP 404)")};
            }
            return HostController::GitHubStarCommandResult{true, true, 1, QStringLiteral("gh: HTTP 401 Unauthorized")};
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
        controller.starOnGitHub();
        QTRY_COMPARE(controller.githubStarState(), QString("web"));
        QVERIFY(openedUrls.isEmpty());

        auto *caption = findVisualItem(window->contentItem(), "githubStarCaption");
        QVERIFY(caption);
        QCOMPARE(caption->property("text").toString(), QString("打开 GitHub"));

        // Explicit second click in "web" mode opens the repository URL.
        controller.starOnGitHub();
        QCOMPARE(openedUrls.size(), 1);
        QCOMPARE(openedUrls.first().toString(), QString("https://github.com/WGooold/Orbis"));
        controller.shutdown();
    }

    // HOST-STAR-02: prompt card holds completed confirmation state on direct star, and "稍后" persists 3-day cooldown.
    void promptTriggersAfterValueMomentAndHoldsCompletedConfirmation() {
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

        auto *promptCard = findVisualItem(window->contentItem(), "githubStarPromptCard");
        QVERIFY(promptCard);
        QVERIFY(!controller.githubStarPromptVisible());
        QVERIFY(!promptCard->isVisible());

        controller.m_credential = "orbis_host_fixture";
        controller.m_state = "connected";
        controller.m_devices = QVariantList{QVariantMap{{"deviceId", "phone-1"}, {"label", "iPhone"}, {"path", "relay"}}};
        controller.evaluateGitHubStarPrompt();
        QTRY_VERIFY(controller.githubStarPromptVisible());
        QTRY_VERIFY(promptCard->isVisible());

        auto *laterBtn = findVisualItem(window->contentItem(), "githubStarPromptLater");
        QVERIFY(laterBtn);
        QVERIFY(!window->grabWindow().isNull());
        QTest::qWait(16);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, laterBtn->mapRectToScene(laterBtn->boundingRect()).center().toPoint());
        QTRY_VERIFY(!controller.githubStarPromptVisible());
        QVERIFY(controller.m_settings.value("starNagDeferredUntil", 0).toLongLong() > QDateTime::currentMSecsSinceEpoch());

        // Reset cooldown and click Star directly on the prompt card: holds completed state ("已 Star，感谢支持").
        controller.m_githubStarPromptDismissed = false;
        controller.m_settings.remove("starNagDeferredUntil");
        controller.evaluateGitHubStarPrompt();
        QTRY_VERIFY(controller.githubStarPromptVisible());

        auto *promptAction = findVisualItem(window->contentItem(), "githubStarPromptAction");
        QVERIFY(promptAction);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, promptAction->mapRectToScene(promptAction->boundingRect()).center().toPoint());

        QTRY_COMPARE(controller.githubStarState(), QString("starred"));
        QVERIFY(controller.githubStarPromptCompleted());
        QVERIFY(controller.githubStarPromptVisible());
        QVERIFY(promptCard->isVisible());
        QCOMPARE(promptAction->property("text").toString(), QString("已 Star，感谢支持"));
        QVERIFY(!promptAction->property("enabled").toBool());
        QVERIFY(!laterBtn->isVisible());
        QVERIFY(openedUrls.isEmpty());
        QVERIFY(controller.m_settings.value("starNagCompleted", false).toBool());

        // Closing the completed prompt card dismisses immediately without re-adding a cooldown timestamp.
        controller.dismissGitHubStarPrompt();
        QVERIFY(!controller.githubStarPromptVisible());
        QVERIFY(!controller.githubStarPromptCompleted());
        QVERIFY(!controller.m_settings.contains("starNagDeferredUntil"));

        controller.shutdown();
    }
};
QTEST_MAIN(GitHubStarTest)
#include "GitHubStarTest.moc"
