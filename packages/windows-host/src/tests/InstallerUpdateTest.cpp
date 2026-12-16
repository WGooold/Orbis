#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLocalServer>
#include <QLocalSocket>
#include <QLockFile>
#include <QProcess>
#include <QProcessEnvironment>
#include <QTemporaryDir>
#include <QtTest>

class InstallerUpdateTest : public QObject {
    Q_OBJECT
    static bool write(const QString &path, const QByteArray &source) {
        QFile file(path);
        return file.open(QIODevice::WriteOnly) && file.write(source) == source.size();
    }
    static QString serverName(const QString &data) {
        return "OrbisHost-" + QString::fromLatin1(QCryptographicHash::hash(data.toUtf8(), QCryptographicHash::Sha256).toHex().left(24));
    }
    static void fixture(const QString &root, bool failure) {
        const auto dist = root + "/packages/host/dist";
        QVERIFY(QDir().mkpath(dist));
        // CI-PERF-20: a runner may put TEMP under a type:module checkout.
        // Both synthetic Node entry points explicitly use the CommonJS contract.
        QVERIFY(write(dist + "/package.json", R"({"type":"commonjs"})"));
        QVERIFY(write(dist + "/desktop-bridge.js",
            "require('node:fs').appendFileSync(__dirname+'/bridge-started','started\\n');"
            "const rl=require('node:readline').createInterface({input:process.stdin});"
            "rl.on('line',line=>{const r=JSON.parse(line);if(r.method==='shutdown')process.exit(0);"
            "if(r.id)console.log(JSON.stringify({id:r.id,result:{}}))});"));
        const QByteArray result = failure
            ? "console.log(JSON.stringify({event:'error',message:'fixture cleanup refused'}));process.exit(1)"
            : "console.log(JSON.stringify({event:'done'}));rl.close()";
        QVERIFY(write(dist + "/desktop-shutdown.js",
            "const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});"
            "let first=true;rl.on('line',line=>{if(first){first=false;"
            "fs.writeFileSync(__dirname+'/cleanup-request.json',line);"
            "console.log(JSON.stringify({event:'ready'}))}else if(line==='proceed'){" + result + "}});"));
    }
    static QStringList arguments(const QString &root) {
        return {"--runtime-root", root, "--data-dir", root + "/data", "--host-state-dir", root + "/host", "--smoke-test"};
    }
private slots:
    // Shared CI runners stall on antivirus scans and cold starts: a 10s ceiling made the
    // closed-Host case fail once and pass on the next identical run.
    void closedHost_data() {
        QTest::addColumn<bool>("failure");
        QTest::newRow("verified-cleanup") << false;
        QTest::newRow("cleanup-refused") << true;
    }
    // HOST-UPDATE-03: execute the real installer entry without a running Host. A fake bridge
    // records accidental startup; success and failure must both finish without opening the app.
    void closedHost() {
        QFETCH(bool, failure);
        QTemporaryDir root; fixture(root.path(), failure);
        QProcess child;
        child.start(QStringLiteral(ORBIS_HOST_EXECUTABLE), arguments(root.path()) + QStringList{"--prepare-update-confirmed"});
        QVERIFY(child.waitForStarted());
        QVERIFY2(child.waitForFinished(30000), qPrintable(QString::fromUtf8(child.readAllStandardError())));
        QCOMPARE(child.exitStatus(), QProcess::NormalExit);
        QCOMPARE(child.exitCode(), failure ? 20 : 0);
        const auto dist = root.path() + "/packages/host/dist";
        QVERIFY2(!QFile::exists(dist + "/bridge-started"), "Installer cleanup must never start or recover the desktop bridge");
        QFile request(dist + "/cleanup-request.json"); QVERIFY(request.open(QIODevice::ReadOnly));
        QCOMPARE(QJsonDocument::fromJson(request.readAll()).object().value("bridgePid").toInt(), 0);
    }
    // An older running portable Host maps unknown IPC to window activation. Keep its original
    // endpoint untouched and let setup offer manual closure when the new endpoint is unavailable.
    void olderInstanceIsNotActivated() {
        QTemporaryDir root; fixture(root.path(), false);
        const auto data = root.path() + "/data"; QVERIFY(QDir().mkpath(data));
        QLockFile lock(data + "/desktop.lock"); QVERIFY(lock.tryLock());
        QLocalServer old; QVERIFY(old.listen(serverName(data)));
        QSignalSpy connections(&old, &QLocalServer::newConnection);
        QProcess child;
        child.start(QStringLiteral(ORBIS_HOST_EXECUTABLE), arguments(root.path()) + QStringList{"--prepare-update-confirmed"});
        QVERIFY(child.waitForStarted()); QVERIFY(child.waitForFinished(30000));
        QCOMPARE(child.exitCode(), 1);
        QCoreApplication::processEvents(); QCOMPARE(connections.size(), 0);
        QVERIFY(!QFile::exists(root.path() + "/packages/host/dist/cleanup-request.json"));
    }
    // A running Host accepts setup's confirmation once, shuts down its existing bridge and
    // releases the real main event loop. No QML confirmation is answered by this test.
    void runningHostUsesInstallerConfirmation() {
        QTemporaryDir root; fixture(root.path(), false);
        QProcess host;
        auto reapHost = qScopeGuard([&host] {
            if (host.state() != QProcess::NotRunning) {
                host.kill();
                host.waitForFinished(3000);
            }
        });
        // CI-PERF-16: a dead GUI child cannot create the bridge marker. Keep the
        // real IPC and PID assertions, but report early exits and Qt startup errors.
        auto env = QProcessEnvironment::systemEnvironment();
        env.insert("QT_FORCE_STDERR_LOGGING", "1");
#ifdef Q_OS_WIN
        // Exercise the real window and IPC without depending on a hosted GPU.
        env.insert("QT_QUICK_BACKEND", "software");
#endif
        host.setProcessEnvironment(env);
        host.start(QStringLiteral(ORBIS_HOST_EXECUTABLE), arguments(root.path()) + QStringList{"--smoke-hold"});
        QVERIFY2(host.waitForStarted(), qPrintable(host.errorString()));
        const auto marker = root.path() + "/packages/host/dist/bridge-started";
        const bool settled = QTest::qWaitFor([&] { return host.state() == QProcess::NotRunning || QFile::exists(marker); }, 45000);
        if (!settled || host.state() != QProcess::Running || !QFile::exists(marker)) {
            const auto reason = host.state() == QProcess::NotRunning
                ? QString("Host exited before installer IPC (code %1, status %2)").arg(host.exitCode()).arg(int(host.exitStatus()))
                : QString("Host still running without bridge marker after 45s");
            QFAIL(qPrintable(reason + ": " + QString::fromUtf8(host.readAllStandardError().right(4096))));
        }
        QProcess installer;
        installer.start(QStringLiteral(ORBIS_HOST_EXECUTABLE), arguments(root.path()) + QStringList{"--prepare-update-confirmed"});
        QVERIFY(installer.waitForStarted());
        QVERIFY2(installer.waitForFinished(20000), qPrintable(QString::fromUtf8(host.readAllStandardError())));
        QCOMPARE(installer.exitCode(), 0);
        if (host.state() != QProcess::NotRunning) QVERIFY(host.waitForFinished(10000));
        QCOMPARE(host.exitCode(), 0);
        QFile request(root.path() + "/packages/host/dist/cleanup-request.json"); QVERIFY(request.open(QIODevice::ReadOnly));
        QVERIFY(QJsonDocument::fromJson(request.readAll()).object().value("bridgePid").toDouble() > 0);
    }
    // HOST-UPDATE-05: a running GUI Host whose local runtime is missing JS modules must still
    // honor setup's confirmed exit IPC so an external installer can repair the installation.
    void runningDamagedHostReleasesOnInstallerConfirmation() {
        QTemporaryDir root;
        const auto dist = root.path() + "/packages/host/dist";
        QVERIFY(QDir().mkpath(dist));
        QVERIFY(write(dist + "/package.json", R"({"type":"module"})"));
        QVERIFY(write(dist + "/desktop-bridge.js", "import './extension-manager.js';\n"));
        QVERIFY(write(dist + "/desktop-shutdown.js", "import './owned-processes.js';\n"));

        QProcess host;
        auto reapHost = qScopeGuard([&host] {
            if (host.state() != QProcess::NotRunning) {
                host.kill();
                host.waitForFinished(3000);
            }
        });
        auto env = QProcessEnvironment::systemEnvironment();
        env.insert("QT_FORCE_STDERR_LOGGING", "1");
#ifdef Q_OS_WIN
        env.insert("QT_QUICK_BACKEND", "software");
#endif
        host.setProcessEnvironment(env);
        host.start(QStringLiteral(ORBIS_HOST_EXECUTABLE), arguments(root.path()) + QStringList{"--smoke-hold"});
        QVERIFY2(host.waitForStarted(), qPrintable(host.errorString()));
        const QString dataPath = QDir(root.path() + "/data").absolutePath();
        const QString setupEndpoint = "OrbisSetup-" + serverName(dataPath).right(24);
        const bool listening = QTest::qWaitFor([&] {
            if (host.state() == QProcess::NotRunning) return true;
            QLocalSocket probe;
            probe.connectToServer(setupEndpoint);
            if (!probe.waitForConnected(200)) return false;
            probe.disconnectFromServer();
            return true;
        }, 45000);
        if (!listening || host.state() != QProcess::Running) {
            QFAIL(qPrintable(QString("Damaged Host did not open installer IPC endpoint: ")
                + QString::fromUtf8(host.readAllStandardError().right(4096))));
        }

        QProcess installer;
        installer.start(QStringLiteral(ORBIS_HOST_EXECUTABLE), arguments(root.path()) + QStringList{"--prepare-update-confirmed"});
        QVERIFY(installer.waitForStarted());
        QVERIFY2(installer.waitForFinished(20000), qPrintable(QString::fromUtf8(host.readAllStandardError())));
        QCOMPARE(installer.exitCode(), 0);
        if (host.state() != QProcess::NotRunning) QVERIFY(host.waitForFinished(10000));
        QCOMPARE(host.exitCode(), 0);
    }
};

QTEST_GUILESS_MAIN(InstallerUpdateTest)
#include "InstallerUpdateTest.moc"
