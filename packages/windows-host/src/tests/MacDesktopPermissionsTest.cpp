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

    void provisionsWindowsSystemOnceSkipsAfterDeclineAndRecoversWhenElevated() {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString fakeHelperA = temp.path() + "/helperA/orbis-desktop-helper.exe";
        const QString fakeHelperB = temp.path() + "/helperB/orbis-desktop-helper.exe";
        QVERIFY(QDir().mkpath(QFileInfo(fakeHelperA).absolutePath()));
        QVERIFY(QDir().mkpath(QFileInfo(fakeHelperB).absolutePath()));
        {
            QFile fA(fakeHelperA);
            QVERIFY(fA.open(QIODevice::WriteOnly));
            fA.write("stub");
            QFile fB(fakeHelperB);
            QVERIFY(fB.open(QIODevice::WriteOnly));
            fB.write("stub");
        }

        auto resetHooks = qScopeGuard([] {
            HostController::s_windowsProvisionHooks.reset();
        });

        bool provisioned = false;
        bool elevated = false;
        int checkCalls = 0;
        int runCalls = 0;
        QList<bool> runElevatedArgs;
        auto nextStatus = HostController::WindowsProvisionOutcome::Status::Cancelled;

        HostController::s_windowsProvisionHooks = HostController::WindowsProvisionHooks{
            [&](const QString &) {
                ++checkCalls;
                return provisioned;
            },
            [&]() { return elevated; },
            [&](const QString &, bool isElev) -> HostController::WindowsProvisionOutcome {
                ++runCalls;
                runElevatedArgs.append(isElev);
                if (nextStatus == HostController::WindowsProvisionOutcome::Status::NewlyProvisioned) {
                    provisioned = true;
                    return {nextStatus, 0};
                }
                return {nextStatus, 1223};
            },
        };

        HostController controller(temp.path(), temp.path() + "/data", temp.path() + "/host", temp.path() + "/cred", false);

        // 1. User declines UAC on helperA -> records winProvisionDeclinedPath and does not nag again on same path
        controller.ensureWindowsSystemProvisionedOnLaunch(fakeHelperA);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 1);
        QCOMPARE(runElevatedArgs.last(), false);
        QVERIFY(!controller.m_settings.value("winProvisionDeclinedPath").toString().isEmpty());

        controller.ensureWindowsSystemProvisionedOnLaunch(fakeHelperA);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 1); // Skipped without nagging UAC again

        // 2. Moving Portable folder to helperB prompts once for the new path
        nextStatus = HostController::WindowsProvisionOutcome::Status::Cancelled;
        controller.ensureWindowsSystemProvisionedOnLaunch(fakeHelperB);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 2);

        // 3. Running OrbisHost as Administrator (`isProcessElevated == true`) overrides prior decline,
        //    provisions without UAC, clears `winProvisionDeclinedPath`, and schedules idle helper recycle!
        elevated = true;
        nextStatus = HostController::WindowsProvisionOutcome::Status::NewlyProvisioned;
        controller.ensureWindowsSystemProvisionedOnLaunch(fakeHelperB);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 3);
        QCOMPARE(runElevatedArgs.last(), true);
        QVERIFY(!controller.m_settings.contains("winProvisionDeclinedPath"));
        QVERIFY(controller.m_restartIdleHelperOnBridgeReady);

        // 4. Subsequent launch sees `checkProvisioned == true` and performs zero provisioning calls.
        controller.ensureWindowsSystemProvisionedOnLaunch(fakeHelperB);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 3);
        QVERIFY(checkCalls >= 4);

        // 5. Setup `--skip-provision-prompt` handoff (`recordWindowsProvisionDeclinedForCurrentHelper`)
        //    prevents a duplicate UAC prompt on launch, and `notifyWindowsSystemProvisionedExternally`
        //    only clears `winProvisionDeclinedPath` when THIS instance's own helper path is provisioned.
        provisioned = false;
        elevated = false;
        controller.m_restartIdleHelperOnBridgeReady = false;
        controller.recordWindowsProvisionDeclinedForCurrentHelper(fakeHelperA);
        QVERIFY(!controller.m_settings.value("winProvisionDeclinedPath").toString().isEmpty());

        controller.ensureWindowsSystemProvisionedOnLaunch(fakeHelperA);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 3); // Zero duplicate UAC prompt after Setup already prompted & declined

        // Another Portable B directory provisioned as admin (`provisioned == false` for helperA):
        controller.notifyWindowsSystemProvisionedExternally(fakeHelperA);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 3);
        QVERIFY(!controller.m_settings.value("winProvisionDeclinedPath").toString().isEmpty());
        QVERIFY(!controller.m_restartIdleHelperOnBridgeReady);

        // Same install helperA provisioned externally as admin (`provisioned == true` for helperA):
        provisioned = true;
        controller.notifyWindowsSystemProvisionedExternally(fakeHelperA);
        QTRY_VERIFY(!controller.m_winProvisionInFlight);
        QCOMPARE(runCalls, 3);
        QVERIFY(!controller.m_settings.contains("winProvisionDeclinedPath"));
        QVERIFY(controller.m_restartIdleHelperOnBridgeReady);
    }
};

QTEST_MAIN(MacDesktopPermissionsTest)
#include "MacDesktopPermissionsTest.moc"
