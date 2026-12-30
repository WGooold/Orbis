#include "../HostController.h"
#include "../TrayResourceMenu.h"
#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMenu>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QtTest>

class TrayResourceMenuTest : public QObject {
    Q_OBJECT

    static void writeBridgeScript(const QString &root, const QByteArray &script) {
        QDir().mkpath(root + QStringLiteral("/packages/host/dist"));
        QFile bridge(root + QStringLiteral("/packages/host/dist/desktop-bridge.js"));
        QVERIFY(bridge.open(QIODevice::WriteOnly));
        QCOMPARE(bridge.write(script), script.size());
        bridge.close();
    }

private slots:
    void bridgeArgsAvoidInheritableNodeOptions() {
        qunsetenv("NODE_OPTIONS");
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeBridgeScript(root.path(), "process.exit(0);\n");

        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_shutdown = true;
        QVERIFY(host.configureBridge());
        const auto args = host.m_bridge.arguments();
        QVERIFY(args.contains(QStringLiteral("--max-old-space-size=2048")));
        QVERIFY(!host.m_bridge.processEnvironment().value(QStringLiteral("NODE_OPTIONS")).contains(QStringLiteral("--max-old-space-size")));

        // Respect explicit user NODE_OPTIONS including Node's underscore flag alias (--max_old_space_size).
        qputenv("NODE_OPTIONS", "--max_old_space_size=4096");
        QVERIFY(host.configureBridge());
        QVERIFY(!host.m_bridge.arguments().contains(QStringLiteral("--max-old-space-size=2048")));
        qunsetenv("NODE_OPTIONS");
    }

    void bridgeCrashCircuitBreakerResetsAfterSustainedHealthyUptime() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeBridgeScript(root.path(), "setInterval(() => {}, 10000);\n");

        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_tick.stop();
        host.m_shutdown = true;
        QVERIFY(host.configureBridge());
        host.m_bridge.start();
        QVERIFY(host.m_bridge.waitForStarted(5000));

        // Simulate two isolated past crashes followed by sustained healthy operation.
        host.m_crashes = 2;
        host.m_bridgeReady = true;
        for (int i = 0; i < HostController::kBridgeHealthyResetTicks - 1; ++i) {
            host.tick();
            QCOMPARE(host.m_crashes, 2);
        }
        host.tick();
        QCOMPARE(host.m_crashes, 0);
        QCOMPARE(host.m_bridgeHealthyTicks, 0);

        // If bridge drops out of ready state mid-window, healthy tick streak resets cleanly.
        host.m_crashes = 1;
        for (int i = 0; i < 10; ++i) host.tick();
        QCOMPARE(host.m_bridgeHealthyTicks, 10);
        host.m_bridgeReady = false;
        host.tick();
        QCOMPARE(host.m_bridgeHealthyTicks, 0);
        QCOMPARE(host.m_crashes, 1);

        host.m_bridge.kill();
        host.m_bridge.waitForFinished(3000);
    }

    void rendersFootprintWorkingSetAndRssBreakdowns() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        host.m_shutdown = true;

        QMenu rootMenu;
        int openCalls = 0;
        TrayResourceMenu tray(&host, &rootMenu, [&] { ++openCalls; });

        // Before bridge ready
        QCOMPARE(tray.submenu()->title(), QStringLiteral("资源占用：启动中"));
        QVERIFY(!tray.refreshAction()->isEnabled());
        QVERIFY(tray.openManagerAction()->isEnabled());
        QVERIFY(tray.toolTipSummary().isEmpty());

        // Fixed QAction pointers preserved across updates (required for Linux DBusMenu / StatusNotifierItem)
        const auto initialSlots = tray.detailActions();

        host.m_bridgeReady = true;
        host.m_resourcesReadPending = true;
        emit host.resourcesChanged();
        QCOMPARE(tray.submenu()->title(), QStringLiteral("资源占用：采样中…"));
        QVERIFY(!tray.refreshAction()->isEnabled());

        // 1. macOS Footprint snapshot with UI + Core + Workspaces + Services + Orphans
        constexpr double kMb = 1024.0 * 1024.0;
        constexpr double kGb = 1024.0 * 1024.0 * 1024.0;
        host.m_resourcesReadPending = false;
        host.m_resourceSnapshot = QJsonDocument::fromJson(R"JSON({
          "platform": "darwin",
          "orphanCount": 1,
          "summary": {
            "metricKind": "footprint",
            "trackedBytes": 169869312,
            "totalBytes": 25769803776,
            "availableBytes": 10737418240,
            "totalCpuPercent": 2.4,
            "ownerSplit": {
              "hostBytes": 65011712,
              "agentBytes": 90177536,
              "terminalBytes": 14680064
            }
          },
          "hostSelf": {
            "total": { "memoryBytes": 65011712, "cpuPercent": 0.4, "pidCount": 2 },
            "ui": { "pid": 1001, "memoryBytes": 18874368, "cpuPercent": 0.1, "pidCount": 1 },
            "core": { "pid": 1002, "memoryBytes": 46137344, "cpuPercent": 0.3, "pidCount": 1 },
            "helpers": { "memoryBytes": 0, "cpuPercent": 0, "pidCount": 0 }
          },
          "workspaces": [
            {
              "id": "/repo/orbis",
              "name": "orbis",
              "isUnattributed": false,
              "memoryBytes": 70254592,
              "cpuPercent": 1.7,
              "sessions": [{ "id": "s1" }, { "id": "s2" }]
            },
            {
              "id": "__unattributed__",
              "name": "unattributed",
              "isUnattributed": true,
              "memoryBytes": 14680064,
              "cpuPercent": 0.2,
              "sessions": []
            }
          ],
          "sharedServices": [
            {
              "id": "service:codex",
              "label": "Codex 服务",
              "pid": 2001,
              "memoryBytes": 19922944,
              "cpuPercent": 0.1
            }
          ]
        })JSON").object().toVariantMap();
        emit host.resourcesChanged();

        QCOMPARE(tray.submenu()->title(), QStringLiteral("资源占用：162 MB / CPU 2.4%"));
        QCOMPARE(tray.toolTipSummary(), QStringLiteral("受管占用：162 MB / CPU 2.4%"));
        QVERIFY(tray.totalAction()->text().contains(QStringLiteral("162 MB（Footprint）")));
        QVERIFY(tray.hostAction()->text().contains(QStringLiteral("界面 18 MB / 核心 44 MB")));
        QVERIFY(tray.agentAction()->text().contains(QStringLiteral("2 个会话，1 个服务")));
        QVERIFY(tray.terminalAction()->text().contains(QStringLiteral("1 个孤儿进程")));
        QVERIFY(tray.systemAction()->text().contains(QStringLiteral("可用 10.0 GB / 物理 24.0 GB")));
        QVERIFY(tray.detailActions()[0]->isVisible());
        QVERIFY(tray.detailActions()[0]->text().contains(QStringLiteral("工作区 orbis：67 MB")));
        QVERIFY(tray.detailActions()[1]->isVisible());
        QVERIFY(tray.detailActions()[1]->text().contains(QStringLiteral("Codex 服务：19 MB")));
        QVERIFY(tray.detailActions()[2]->isVisible());
        QVERIFY(tray.detailActions()[2]->text().contains(QStringLiteral("未关联终端进程：14 MB")));
        QVERIFY(!tray.detailActions()[3]->isVisible());
        QCOMPARE(tray.detailActions(), initialSlots);

        // 1b. When `agents` per-Agent breakdown is present, Top 4 ranks by Agent groups
        QVariantList agentGroups;
        QVariantMap codexDesktopGroup;
        codexDesktopGroup.insert(QStringLiteral("id"), QStringLiteral("agent:codexDesktop"));
        codexDesktopGroup.insert(QStringLiteral("label"), QStringLiteral("Codex Desktop"));
        codexDesktopGroup.insert(QStringLiteral("memoryBytes"), 80 * kMb);
        codexDesktopGroup.insert(QStringLiteral("cpuPercent"), 2.1);
        agentGroups.append(codexDesktopGroup);
        QVariantMap claudeGroup;
        claudeGroup.insert(QStringLiteral("id"), QStringLiteral("agent:claude"));
        claudeGroup.insert(QStringLiteral("label"), QStringLiteral("Claude Code"));
        claudeGroup.insert(QStringLiteral("memoryBytes"), 45 * kMb);
        claudeGroup.insert(QStringLiteral("cpuPercent"), 0.8);
        agentGroups.append(claudeGroup);
        host.m_resourceSnapshot.insert(QStringLiteral("agents"), agentGroups);
        emit host.resourcesChanged();
        QVERIFY(tray.detailActions()[0]->text().contains(QStringLiteral("Codex Desktop：80 MB")));
        QVERIFY(tray.detailActions()[1]->text().contains(QStringLiteral("Claude Code：45 MB")));
        QVERIFY(!tray.detailActions()[2]->isVisible());
        host.m_resourceSnapshot.remove(QStringLiteral("agents"));

        // 2. Windows Working Set + committedBytes
        QVariantMap winSummary = host.m_resourceSnapshot.value(QStringLiteral("summary")).toMap();
        winSummary.insert(QStringLiteral("metricKind"), QStringLiteral("workingSet"));
        winSummary.insert(QStringLiteral("committedBytes"), 210 * kMb);
        winSummary.insert(QStringLiteral("availableBytes"), 6.25 * kGb);
        winSummary.insert(QStringLiteral("totalBytes"), 16.0 * kGb);
        host.m_resourceSnapshot.insert(QStringLiteral("summary"), winSummary);
        emit host.resourcesChanged();
        QVERIFY(tray.totalAction()->text().contains(QStringLiteral("Working Set")));
        QVERIFY(tray.systemAction()->text().contains(QStringLiteral("已提交 210 MB")));

        // 3. Linux RSS without UI slice (headless/unloaded core-only fallback)
        winSummary.remove(QStringLiteral("committedBytes"));
        winSummary.insert(QStringLiteral("metricKind"), QStringLiteral("rss"));
        host.m_resourceSnapshot.insert(QStringLiteral("summary"), winSummary);
        QVariantMap linuxSelf = host.m_resourceSnapshot.value(QStringLiteral("hostSelf")).toMap();
        linuxSelf.remove(QStringLiteral("ui"));
        host.m_resourceSnapshot.insert(QStringLiteral("hostSelf"), linuxSelf);
        emit host.resourcesChanged();
        QVERIFY(tray.totalAction()->text().contains(QStringLiteral("RSS")));
        QVERIFY(tray.hostAction()->text().contains(QStringLiteral("核心 44 MB")));
        QVERIFY(!tray.hostAction()->text().contains(QStringLiteral("界面")));

        tray.openManagerAction()->trigger();
        QCOMPARE(openCalls, 1);
    }

    void pollsOnlyWhileOpenAndTriggersRefresh() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        const QByteArray script = R"JS(
const readline = require('node:readline');
let reads = 0;
let forcedReads = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: req.id, result: { state: 'stopped', activated: false } }) + '\n');
    return;
  }
  if (req.method === 'resources.read') {
    reads += 1;
    if (req.params && req.params.force) forcedReads += 1;
    process.stdout.write(JSON.stringify({
      id: req.id,
      result: {
        platform: process.platform,
        orphanCount: 0,
        summary: {
          metricKind: 'footprint',
          trackedBytes: (50 + reads) * 1024 * 1024,
          totalBytes: 16 * 1024 * 1024 * 1024,
          availableBytes: 8 * 1024 * 1024 * 1024,
          totalCpuPercent: forcedReads > 0 ? 3.5 : 0.6,
          ownerSplit: { hostBytes: 50 * 1024 * 1024, agentBytes: 0, terminalBytes: 0 }
        },
        hostSelf: {
          total: { memoryBytes: 50 * 1024 * 1024, cpuPercent: 0.6, pidCount: 1 },
          core: { pid: process.pid, memoryBytes: 50 * 1024 * 1024, cpuPercent: 0.6, pidCount: 1 },
          helpers: { memoryBytes: 0, cpuPercent: 0, pidCount: 0 }
        },
        workspaces: [],
        sharedServices: [],
        processes: []
      }
    }) + '\n');
    return;
  }
  if (req.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, result: {} }) + '\n', () => process.exit(0));
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, result: {} }) + '\n');
});
)JS";
        writeBridgeScript(root.path(), script);

        HostController host(root.path(), root.path(), root.path(), root.path(), false);
        QTRY_VERIFY_WITH_TIMEOUT(host.bridgeReady(), 5000);

        QMenu rootMenu;
        TrayResourceMenu tray(&host, &rootMenu, [] {});
        QVERIFY(!tray.isPolling());

        // Simulate right-clicking the tray icon (aboutToShow) while minimized/unloaded.
        QMetaObject::invokeMethod(&rootMenu, "aboutToShow");
        QVERIFY(tray.isPolling());
        QTRY_COMPARE_WITH_TIMEOUT(tray.submenu()->title(), QStringLiteral("资源占用：51 MB / CPU 0.6%"), 5000);

        // Closing the menu stops background polling immediately so idle memory/CPU stay near zero.
        QMetaObject::invokeMethod(&rootMenu, "aboutToHide");
        QVERIFY(!tray.isPolling());

        // Clicking manual refresh forces an immediate sample.
        tray.refreshAction()->trigger();
        QTRY_COMPARE_WITH_TIMEOUT(tray.submenu()->title(), QStringLiteral("资源占用：52 MB / CPU 3.5%"), 5000);

        host.shutdown();
    }
};

QTEST_MAIN(TrayResourceMenuTest)
#include "TrayResourceMenuTest.moc"
