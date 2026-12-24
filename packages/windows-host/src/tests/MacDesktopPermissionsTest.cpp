#include <QSignalSpy>
#include <QTemporaryDir>
#include <QtTest>
#include "HostController.h"

class MacDesktopPermissionsTest : public QObject {
    Q_OBJECT

private slots:
    void mapsKnownSettingsUrlsAndRejectsUnknown() {
        QCOMPARE(
            macDesktopPermissionSettingsUrl("screenRecording").toString(),
            QStringLiteral("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"));
        QCOMPARE(
            macDesktopPermissionSettingsUrl("accessibility").toString(),
            QStringLiteral("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"));
        QVERIFY(!macDesktopPermissionSettingsUrl("unknown").isValid());
        QVERIFY(!macDesktopPermissionSettingsUrl("").isValid());
    }

    void refreshesAndOpensSystemSettingsViaController() {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        HostController controller(temp.path(), temp.path() + "/data", temp.path() + "/host", temp.path() + "/cred", false);

        MacDesktopPermissionStatus current{false, false};
        QList<QPair<QString, QString>> opened;
        controller.setMacDesktopPermissionCallbacksForTest(
            [&]() { return current; },
            [&](const QString &kind, const QUrl &url) {
                opened.append({kind, url.toString()});
                return true;
            });

        controller.refreshMacDesktopPermissions();
        QVERIFY(!controller.macScreenRecordingGranted());
        QVERIFY(!controller.macAccessibilityGranted());

        QSignalSpy changedSpy(&controller, &HostController::macDesktopPermissionsChanged);

        // Unknown kind must be ignored without invoking opener.
        QVERIFY(!controller.openMacDesktopPermissionSettings("bogus"));
        QCOMPARE(opened.size(), 0);

        // Screen recording button opens Privacy_ScreenCapture and sets guidance message.
        QVERIFY(controller.openMacDesktopPermissionSettings("screenRecording"));
        QCOMPARE(opened.size(), 1);
        QCOMPARE(opened[0].first, QStringLiteral("screenRecording"));
        QCOMPARE(opened[0].second, QStringLiteral("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"));
        QVERIFY(controller.message().contains(QStringLiteral("屏幕录制")));

        // Accessibility button opens Privacy_Accessibility and updates status when granted.
        current.accessibility = true;
        QVERIFY(controller.openMacDesktopPermissionSettings("accessibility"));
        QCOMPARE(opened.size(), 2);
        QCOMPARE(opened[1].first, QStringLiteral("accessibility"));
        QCOMPARE(opened[1].second, QStringLiteral("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"));
        QVERIFY(controller.message().contains(QStringLiteral("辅助功能")));
        QVERIFY(!controller.macScreenRecordingGranted());
        QVERIFY(controller.macAccessibilityGranted());
        QCOMPARE(changedSpy.count(), 1);

        // No-op refresh does not emit spurious change signals.
        controller.refreshMacDesktopPermissions();
        QCOMPARE(changedSpy.count(), 1);

        // Granting screen recording emits change signal.
        current.screenRecording = true;
        controller.refreshMacDesktopPermissions();
        QVERIFY(controller.macScreenRecordingGranted());
        QCOMPARE(changedSpy.count(), 2);
    }
};

QTEST_MAIN(MacDesktopPermissionsTest)
#include "MacDesktopPermissionsTest.moc"
