#include "../HostController.h"
#include "../ExitGuard.h"
#include <QDir>
#include <QFile>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QStandardPaths>
#include <QCryptographicHash>
#include <QFileInfo>
#include <QTcpServer>
#include <QTcpSocket>
#include <QQmlComponent>
#include <QQmlContext>
#include <QQmlEngine>
#include <QQuickWindow>
#include <QtTest>
#include <memory>

class HostExitTest : public QObject {
    Q_OBJECT
    static void helper(const QString &root, const QByteArray &script) {
        QDir().mkpath(root + "/packages/host/dist");
        QFile file(root + "/packages/host/dist/desktop-shutdown.js");
        QVERIFY(file.open(QIODevice::WriteOnly)); QCOMPARE(file.write(script), script.size());
    }
private slots:
    void approvedWindowClose_data() {
        QTest::addColumn<bool>("trayAvailable");
        QTest::newRow("with-tray") << true;
        QTest::newRow("without-tray") << false;
    }
    // HOST-EXIT-05: run Main.qml's real close handler before, during and after verified cleanup.
    // A controller-only exitReady assertion misses the window veto that leaves the native app alive.
    void approvedWindowClose() {
        QFETCH(bool, trayAvailable);
        QFile source(QStringLiteral(ORBIS_MAIN_QML)); QVERIFY(source.open(QIODevice::ReadOnly));
        const auto text = QString::fromUtf8(source.readAll());
        const auto start = text.indexOf("    onClosing: function(close)");
        const auto end = text.indexOf("\n    component ", start);
        QVERIFY(start >= 0 && end > start);
        QTemporaryDir root;
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_shutdown = true; // No real runtime or credentials are used in this window fixture.
        QSignalSpy prompts(&host, &HostController::exitConfirmationRequested);
        QQmlEngine engine;
        engine.rootContext()->setContextProperty("host", &host);
        engine.rootContext()->setContextProperty("trayAvailable", trayAvailable);
        QQmlComponent component(&engine);
        component.setData(("import QtQuick\nWindow { id: window; width: 320; height: 200; visible: true\n" + text.mid(start, end - start) + "\n}").toUtf8(), QUrl());
        QVERIFY2(component.isReady(), qPrintable(component.errorString()));
        std::unique_ptr<QObject> view(component.create());
        auto *window = qobject_cast<QQuickWindow *>(view.get()); QVERIFY(window);
        QVERIFY(!window->close());
        QCOMPARE(prompts.size(), trayAvailable ? 0 : 1);
        QCOMPARE(window->isVisible(), !trayAvailable);
        window->show(); host.m_exiting = true;
        QVERIFY(!window->close()); QVERIFY(window->isVisible());
        host.finishExit(); QVERIFY(host.exitApproved());
        QVERIFY2(window->close(), "Verified cleanup must release Main.qml's window-close veto");
        QVERIFY(!window->isVisible());
        QCOMPARE(prompts.size(), trayAvailable ? 0 : 1);
    }
    // HOST-EXIT-01: requesting exit/update only opens confirmation; cancellation has no side effects.
    void requestsRequireConfirmation() {
        QTemporaryDir root;
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        QSignalSpy exit(&host, &HostController::exitConfirmationRequested), update(&host, &HostController::updateConfirmationRequested);
        host.m_updateVersion = "99.0.0"; host.m_updateInstallerUrl = "http://127.0.0.1/update"; host.m_updateChecksumUrl = "http://127.0.0.1/hash";
        host.requestExit(); host.updateHost();
        QCOMPARE(exit.size(), 1); QCOMPARE(update.size(), 1);
        QVERIFY(!host.exiting()); QVERIFY(!host.m_updating); QVERIFY(!host.exitApproved());
        QCOMPARE(host.m_exitWorker.state(), QProcess::NotRunning);
        host.m_shutdown = true;
    }
    // HOST-EXIT-02: the real child handshake stays asynchronous and duplicate confirmation is ignored.
    void confirmationWaitsForVerifiedCleanup() {
        QTemporaryDir root;
        helper(root.path(), "const rl=require('node:readline').createInterface({input:process.stdin});let first=true;rl.on('line',line=>{if(first){first=false;console.log('{\"event\":\"ready\"}')}else if(line==='proceed'){setTimeout(()=>{console.log('{\"event\":\"done\"}');rl.close()},100)}});");
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_bridge.setProgram(QStandardPaths::findExecutable("node"));
        QVERIFY(!host.m_bridge.program().isEmpty());
        QSignalSpy ready(&host, &HostController::exitReady);
        host.confirmExit(); host.confirmExit();
        QVERIFY(host.exiting()); QVERIFY(!host.exitApproved()); QCOMPARE(ready.size(), 0);
        QTRY_COMPARE_WITH_TIMEOUT(ready.size(), 1, 5000);
        QVERIFY(host.exitApproved()); QCOMPARE(host.m_exitWorker.state(), QProcess::NotRunning);
    }
    // HOST-PERF-04: a helper receipt is not proof that Qt has reaped the bridge
    // and drained its last frame. The quit/update handoff must remain asynchronous.
    void exitWaitsForBridgeDrainAfterHelperReceipt() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        helper(root.path(), "const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',line=>{if(line==='proceed'){console.log('{\"event\":\"done\"}');rl.close()}else console.log('{\"event\":\"ready\"}');});");
        const QByteArray script = R"JS(
const fs = require('node:fs');
const path = require('node:path');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line);
  if (method === 'initialize') return console.log(JSON.stringify({id, error:'fixture ready'}));
  if (method !== 'shutdown') return;
  const wait = setInterval(() => {
    if (!fs.existsSync(path.resolve(__dirname, '../../../release-bridge'))) return;
    clearInterval(wait);
    process.stdout.write(JSON.stringify({id, result:{}}) + '\n', () => process.exit(0));
  }, 10);
});
)JS";
        QFile bridge(root.filePath("packages/host/dist/desktop-bridge.js"));
        QVERIFY(bridge.open(QIODevice::WriteOnly));
        QCOMPARE(bridge.write(script), script.size());
        bridge.close();
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        QTRY_COMPARE(host.message(), QString("fixture ready"));
        QSignalSpy ready(&host, &HostController::exitReady);
        host.confirmExit();
        QTRY_VERIFY(host.m_finishExitAfterDrain);
        QVERIFY(host.exiting() && !host.exitApproved() && ready.isEmpty());
        QCOMPARE(host.m_bridge.state(), QProcess::Running);
        QFile marker(root.filePath("release-bridge"));
        QVERIFY(marker.open(QIODevice::WriteOnly));
        marker.close();
        QTRY_COMPARE(ready.size(), 1);
        QVERIFY(host.exitApproved() && !host.bridgeReady() && !host.m_bridgeExitCode);
        QCOMPARE(host.m_bridge.state(), QProcess::NotRunning);
    }
    // HOST-UPDATE-01: incomplete cleanup must never authorize quit or start an installer.
    void cleanupFailureKeepsApplicationOpen() {
        QTemporaryDir root;
        helper(root.path(), "console.log(JSON.stringify({event:'error',message:'fixture cleanup refused'}));process.exit(1)");
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_bridge.setProgram(QStandardPaths::findExecutable("node"));
        QSignalSpy ready(&host, &HostController::exitReady);
        host.beginExit(root.path() + "/must-not-launch");
        QTRY_VERIFY_WITH_TIMEOUT(!host.exiting(), 5000);
        QCOMPARE(ready.size(), 0); QVERIFY(!host.exitApproved()); QVERIFY(host.m_exitInstaller.isEmpty());
        QCOMPARE(host.message(), "fixture cleanup refused");
        host.m_shutdown = true;
    }
    void cleanupTimeoutKeepsApplicationOpen() {
        QTemporaryDir root;
        helper(root.path(), "setInterval(()=>{},1000)");
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_bridge.setProgram(QStandardPaths::findExecutable("node"));
        QSignalSpy ready(&host, &HostController::exitReady);
        host.confirmExit();
        QTRY_COMPARE_WITH_TIMEOUT(host.m_exitWorker.state(), QProcess::Running, 5000);
        host.m_exitDeadline.start(20);
        QTRY_VERIFY_WITH_TIMEOUT(!host.exiting(), 5000);
        QCOMPARE(ready.size(), 0); QVERIFY(host.message().contains("超时"));
        host.m_shutdown = true;
    }
    void installerLaunchFailureDoesNotApproveExit() {
        QTemporaryDir root;
        helper(root.path(), "process.stdin.resume();process.stdin.on('data',()=>{console.log('{\"event\":\"done\"}');process.exit(0)})");
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_bridge.setProgram(QStandardPaths::findExecutable("node"));
        int launches = 0;
        host.m_installLauncher = [&](const QString &) { launches++; return false; };
        QSignalSpy ready(&host, &HostController::exitReady);
        host.beginExit(root.path() + "/installer");
        QTRY_VERIFY_WITH_TIMEOUT(!host.exiting(), 5000);
        QCOMPARE(launches, 1); QCOMPARE(ready.size(), 0); QVERIFY(!host.exitApproved()); QVERIFY(host.message().contains("无法打开"));
        host.m_shutdown = true;
    }
    // The native Quit event must use the same prompt as the tray and must not exit on cancellation.
    void nativeQuitIsGuarded() {
        bool approved = false; int requests = 0;
        QObject target; ExitGuard guard([&] { return approved; }, [&] { requests++; }); target.installEventFilter(&guard);
        QEvent quit(QEvent::Quit); QCoreApplication::sendEvent(&target, &quit); QCOMPARE(requests, 1); QVERIFY(!quit.isAccepted());
        approved = true; QEvent confirmed(QEvent::Quit); QCoreApplication::sendEvent(&target, &confirmed); QCOMPARE(requests, 1);
    }
    // A failed download must leave the running Host alone and permit a later retry.
    void downloadFailureDoesNotStartCleanup() {
        QTemporaryDir root; QTcpServer server; QVERIFY(server.listen(QHostAddress::LocalHost));
        connect(&server, &QTcpServer::newConnection, &server, [&] {
            auto *socket = server.nextPendingConnection();
            connect(socket, &QTcpSocket::readyRead, socket, [socket] { socket->readAll(); socket->write("HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); socket->disconnectFromHost(); });
            connect(socket, &QTcpSocket::disconnected, socket, &QObject::deleteLater);
        });
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_shutdown = true; // This fixture never launches the real desktop bridge.
        host.m_updateVersion = "99.0.0";
        host.m_updateInstallerUrl = QString("http://127.0.0.1:%1/update").arg(server.serverPort()); host.m_updateChecksumUrl = host.m_updateInstallerUrl;
        host.confirmHostUpdate(); QVERIFY(host.m_updating);
        QTRY_VERIFY_WITH_TIMEOUT(!host.m_updating, 5000);
        QVERIFY(!host.exiting()); QVERIFY(!host.exitApproved()); QCOMPARE(host.m_exitWorker.state(), QProcess::NotRunning);
        QVERIFY(host.message().contains("下载失败"));
        QCOMPARE(host.hostUpdateReceived(), -1);
    }
    void installerProgress_data() {
        QTest::addColumn<bool>("knownSize");
        QTest::newRow("content-length") << true;
        QTest::newRow("unknown-size") << false;
    }
    // HOST-DOWNLOAD-01: a slow installer publishes real bytes before EOF, even without Content-Length.
    void installerProgress() {
        QFETCH(bool, knownSize);
        QTemporaryDir root; QTcpServer server; QVERIFY(server.listen(QHostAddress::LocalHost));
        connect(&server, &QTcpServer::newConnection, &server, [&] {
            auto *socket = server.nextPendingConnection();
            connect(socket, &QTcpSocket::readyRead, socket, [socket, knownSize] {
                socket->readAll();
                socket->write(knownSize ? "HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n" : "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
                socket->write(QByteArray(50000, 'x'));
            });
        });
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_shutdown = true;
        host.m_updateVersion = "99.0.0";
        host.m_updateInstallerUrl = QString("http://127.0.0.1:%1/update").arg(server.serverPort());
        host.m_updateChecksumUrl = host.m_updateInstallerUrl;
        host.confirmHostUpdate();
        QCOMPARE(host.hostUpdateReceived(), 0);
        QTRY_COMPARE_WITH_TIMEOUT(host.hostUpdateReceived(), 50000, 5000);
        QCOMPARE(host.hostUpdateTotal(), knownSize ? 100000 : 0);
        ++host.m_updateGeneration;
        host.m_updateReplies.front()->abort();
    }
    void verifiedUpdate_data() {
        QTest::addColumn<bool>("valid"); QTest::newRow("checksum-mismatch") << false; QTest::newRow("verified-install") << true;
    }
    // HOST-UPDATE-01: verify bytes before stopping anything and launch exactly once after cleanup completes.
    void verifiedUpdate() {
        QFETCH(bool, valid);
        QTemporaryDir root; QTcpServer server; QVERIFY(server.listen(QHostAddress::LocalHost));
        const QByteArray payload = "synthetic installer; never executed";
        const auto digest = valid ? QCryptographicHash::hash(payload, QCryptographicHash::Sha256).toHex() : QByteArray(64, '0');
        connect(&server, &QTcpServer::newConnection, &server, [&] {
            auto *socket = server.nextPendingConnection();
            connect(socket, &QTcpSocket::readyRead, socket, [=] {
                const auto request = socket->readAll(); const auto body = request.startsWith("GET /hash ") ? digest : payload;
                socket->write("HTTP/1.1 200 OK\r\nContent-Length: " + QByteArray::number(body.size()) + "\r\nConnection: close\r\n\r\n" + body);
                socket->disconnectFromHost();
            });
            connect(socket, &QTcpSocket::disconnected, socket, &QObject::deleteLater);
        });
        helper(root.path(), "const rl=require('node:readline').createInterface({input:process.stdin});let first=true;rl.on('line',()=>{if(first){first=false;console.log('{\"event\":\"ready\"}')}else{console.log('{\"event\":\"done\"}');rl.close()}});");
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_shutdown = true; host.m_bridge.setProgram(QStandardPaths::findExecutable("node"));
        host.m_updateVersion = "99.0.0";
        host.m_updateInstallerUrl = QString("http://127.0.0.1:%1/update.dmg").arg(server.serverPort());
        host.m_updateChecksumUrl = QString("http://127.0.0.1:%1/hash").arg(server.serverPort());
        int launches = 0; QString installed;
        host.m_installLauncher = [&](const QString &path) { launches++; installed = path; return host.m_exitWorkerDone; };
        QSignalSpy ready(&host, &HostController::exitReady);
        host.confirmHostUpdate(); host.confirmHostUpdate();
        QTRY_VERIFY_WITH_TIMEOUT(!host.m_updating, 5000);
        if (valid) {
            QTRY_COMPARE_WITH_TIMEOUT(ready.size(), 1, 5000); QCOMPARE(launches, 1);
            QFile file(installed); QVERIFY(file.open(QIODevice::ReadOnly)); QCOMPARE(file.readAll(), payload); file.close();
            QDir(QFileInfo(installed).absolutePath()).removeRecursively();
        } else {
            QCOMPARE(launches, 0); QCOMPARE(ready.size(), 0); QVERIFY(!host.exiting()); QVERIFY(host.message().contains("校验失败"));
        }
    }
    // An exit requested during a download still prompts; cancellation leaves that download alone.
    void exitWhileDownloading() {
        QTemporaryDir root; HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_shutdown = true; host.m_updating = true;
        QSignalSpy requested(&host, &HostController::exitConfirmationRequested), cancelled(&host, &HostController::exitCancelled);
        host.requestExit(); host.cancelExit(); QCOMPARE(requested.size(), 1); QCOMPARE(cancelled.size(), 1);
        QVERIFY(host.m_updating); QVERIFY(!host.exiting());
    }
    void damagedRuntimeAllowsUpdateAndExit_data() {
        QTest::addColumn<bool>("missingShutdownScript");
        QTest::newRow("esm-missing-module") << false;
        QTest::newRow("missing-shutdown-script") << true;
    }
    // HOST-UPDATE-05: an interrupted previous install that left runtime JS modules missing must not
    // deadlock in-app updates or interactive Quit behind the broken old desktop-shutdown.js helper.
    void damagedRuntimeAllowsUpdateAndExit() {
        QFETCH(bool, missingShutdownScript);
        QTemporaryDir root;
        const QString dist = root.filePath("packages/host/dist");
        QVERIFY(QDir().mkpath(dist));
        auto writeFile = [](const QString &path, const QByteArray &content) {
            QFile f(path);
            return f.open(QIODevice::WriteOnly) && f.write(content) == content.size();
        };
        QVERIFY(writeFile(dist + "/package.json", R"({"type":"module"})"));
        QVERIFY(writeFile(dist + "/desktop-bridge.js", "import './extension-manager.js';\n"));
        if (!missingShutdownScript) {
            QVERIFY(writeFile(dist + "/desktop-shutdown.js", "import './owned-processes.js';\n"));
        }

        QTcpServer server;
        QVERIFY(server.listen(QHostAddress::LocalHost));
        const QByteArray payload = "synthetic repair installer";
        const auto digest = QCryptographicHash::hash(payload, QCryptographicHash::Sha256).toHex();
        connect(&server, &QTcpServer::newConnection, &server, [&] {
            auto *socket = server.nextPendingConnection();
            connect(socket, &QTcpSocket::readyRead, socket, [=] {
                const auto request = socket->readAll();
                const auto body = request.startsWith("GET /hash ") ? digest : payload;
                socket->write("HTTP/1.1 200 OK\r\nContent-Length: " + QByteArray::number(body.size()) + "\r\nConnection: close\r\n\r\n" + body);
                socket->disconnectFromHost();
            });
            connect(socket, &QTcpSocket::disconnected, socket, &QObject::deleteLater);
        });

        HostController host(root.path(), root.filePath("data1"), root.filePath("host1"), root.filePath("cred1"), false);
        QTRY_COMPARE_WITH_TIMEOUT(host.state(), QString("error"), 10000);
        host.m_updateVersion = "99.0.0";
        host.m_updateInstallerUrl = QString("http://127.0.0.1:%1/update.exe").arg(server.serverPort());
        host.m_updateChecksumUrl = QString("http://127.0.0.1:%1/hash").arg(server.serverPort());
        int launches = 0;
        QString installed;
        host.m_installLauncher = [&](const QString &path) { launches++; installed = path; return host.m_exitWorkerDone; };
        QSignalSpy ready(&host, &HostController::exitReady);
        host.confirmHostUpdate();
        QTRY_COMPARE_WITH_TIMEOUT(ready.size(), 1, 10000);
        QVERIFY(host.exitApproved());
        QCOMPARE(launches, 1);
        if (!missingShutdownScript) {
            QVERIFY(host.diagnostics().contains("ERR_MODULE_NOT_FOUND"));
        }
        QFile file(installed);
        QVERIFY(file.open(QIODevice::ReadOnly));
        QCOMPARE(file.readAll(), payload);
        file.close();
        QDir(QFileInfo(installed).absolutePath()).removeRecursively();

        HostController quitHost(root.path(), root.filePath("data2"), root.filePath("host2"), root.filePath("cred2"), false);
        QTRY_COMPARE_WITH_TIMEOUT(quitHost.state(), QString("error"), 10000);
        QSignalSpy quitReady(&quitHost, &HostController::exitReady);
        quitHost.confirmExit();
        QVERIFY(quitHost.exiting());
        QVERIFY(!quitHost.exitApproved());
        QTRY_COMPARE_WITH_TIMEOUT(quitReady.size(), 1, 10000);
        QVERIFY(quitHost.exitApproved());
    }
    // Non-module runtime crashes during process inspection must still fail closed and log stderr.
    void unhandledHelperCrashStillBlocksUpdate() {
        QTemporaryDir root;
        helper(root.path(), "throw new Error('unexpected process inspection crash');\n");
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_bridge.setProgram(QStandardPaths::findExecutable("node"));
        QSignalSpy ready(&host, &HostController::exitReady);
        host.beginExit(root.path() + "/must-not-launch");
        QTRY_VERIFY_WITH_TIMEOUT(!host.exiting(), 5000);
        QCOMPARE(ready.size(), 0);
        QVERIFY(!host.exitApproved());
        QVERIFY(host.m_exitInstaller.isEmpty());
        QVERIFY(host.diagnostics().contains("unexpected process inspection crash"));
        host.m_shutdown = true;
    }
};
QTEST_MAIN(HostExitTest)
#include "HostExitTest.moc"
