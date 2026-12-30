#include "../HostController.h"
#include "../NeuSurface.h"
#include <QAccessible>
#include <QApplication>
#include <QClipboard>
#include <QDir>
#include <QElapsedTimer>
#include <QSignalSpy>
#include <QFile>
#include <QFileDialog>
#include <QMouseEvent>
#include <QPointer>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickItem>
#include <QQmlProperty>
#include <QQuickStyle>
#include <QQuickWindow>
#include <QSettings>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QTimer>
#include <QtTest>
#include <algorithm>

namespace {
QQuickItem *findVisualItem(QQuickItem *root, const QString &name) {
    if (!root) return nullptr;
    if (root->objectName() == name) return root;
    for (auto *child : root->childItems()) {
        if (auto *match = findVisualItem(child, name)) return match;
    }
    return nullptr;
}

QQuickItem *findTextLabel(QQuickItem *root, const QString &text) {
    if (!root) return nullptr;
    if (root->metaObject()->className() && QByteArray(root->metaObject()->className()).contains("Label") &&
        root->property("text").toString() == text)
        return root;
    for (auto *child : root->childItems()) {
        if (auto *match = findTextLabel(child, text)) return match;
    }
    return nullptr;
}

QQuickItem *findHoverHighlight(QQuickItem *card, const QColor &expectedColor) {
    if (!card) return nullptr;
    QList<QQuickItem *> queue{card};
    while (!queue.isEmpty()) {
        auto *item = queue.takeFirst();
        if (item->metaObject()->className() &&
            QByteArray(item->metaObject()->className()) == "QQuickRectangle" &&
            item->isVisible() && item->height() >= 48 &&
            item->property("color").value<QColor>() == expectedColor) {
            return item;
        }
        queue.append(item->childItems());
    }
    return nullptr;
}

// A visible QML item may still be clipped by the page's ScrollView.
bool revealForPointer(QQuickItem *item) {
    auto *scroll = findVisualItem(item->window()->contentItem(), "pageScroll");
    auto *viewport = scroll ? scroll->property("contentItem").value<QQuickItem *>() : nullptr;
    if (!viewport || !viewport->isVisible()) return false;
    const auto point = item->mapToItem(viewport, item->boundingRect().center());
    if (viewport->boundingRect().contains(point)) return true;
    const auto origin = viewport->property("originY").toReal();
    const auto extent = qMax(qreal(0), viewport->property("contentHeight").toReal() - viewport->height());
    const auto target = viewport->property("contentY").toReal() + point.y() - viewport->height() / 2;
    return viewport->setProperty("contentY", qBound(origin, target, origin + extent))
        && viewport->boundingRect().contains(item->mapToItem(viewport, item->boundingRect().center()));
}

bool clickWithWorkspacePicker(QQuickItem *action, const QString &workspace, QString &pickerTitle) {
    const bool usedQtPicker = QCoreApplication::testAttribute(Qt::AA_DontUseNativeDialogs);
    QCoreApplication::setAttribute(Qt::AA_DontUseNativeDialogs);
    QTimer pickerProbe;
    pickerProbe.setSingleShot(true);
    QObject::connect(&pickerProbe, &QTimer::timeout, [&] {
        auto *picker = qobject_cast<QFileDialog *>(QApplication::activeModalWidget());
        if (!picker) return;
        pickerTitle = picker->windowTitle();
        if (!workspace.isEmpty()) {
            picker->setDirectory(workspace);
            QMetaObject::invokeMethod(picker, "accept");
        }
        if (picker->isVisible()) picker->reject();
    });
    // The timer runs inside the directory picker's nested event loop, if it opens.
    pickerProbe.start(0);
    const bool clicked = QMetaObject::invokeMethod(action, "clicked");
    QCoreApplication::setAttribute(Qt::AA_DontUseNativeDialogs, usedQtPicker);
    return clicked;
}

void writeFixtureBridge(const QString &root) {
    QDir().mkpath(root + "/packages/host/dist");
    QFile file(root + "/packages/host/dist/desktop-bridge.js");
    QVERIFY(file.open(QIODevice::WriteOnly));
    file.write(R"JS(
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
const agents = [
  { kind: "pi", label: "Pi", enabled: true },
  { kind: "codex", label: "Codex", enabled: true },
  { kind: "codexDesktop", label: "Codex Desktop", enabled: true },
  { kind: "claude", label: "Claude Code", enabled: true },
  { kind: "dsh", label: "DeepSeek CLI", enabled: true },
  { kind: "dshDesktop", label: "DeepSeek Desktop", enabled: true },
  { kind: "kimiCode", label: "Kimi Code", enabled: true },
  { kind: "kimiCodeDesktop", label: "Kimi Code Desktop", enabled: false },
  { kind: "opencode", label: "OpenCode", enabled: true },
  { kind: "agy", label: "Antigravity CLI", enabled: true },
  { kind: "hermes", label: "Hermes Agent", enabled: true },
  { kind: "openclaw", label: "OpenClaw", enabled: true }
];
let currentAgents = agents;
const nativeKinds = ["opencode", "openclaw", "hermes", "kimiCode"];
let nativeProviders = [
  { id: "relay", name: "Relay", mode: "additive", enabled: true, globalDefault: true, canSetDefault: false, websiteUrl: "https:\/\/relay.example" },
  { id: "spare", name: "Spare", mode: "additive", enabled: true, globalDefault: false, canSetDefault: true },
  { id: "overlay", name: "Overlay", mode: "additive", enabled: true, globalDefault: false, canSetDefault: true, readOnly: true }
];
let providers = [
  { id: "openai", name: "OpenAI Official", kind: "codex", mode: "exclusive", category: "official", enabled: true, subscriptionSupported: true,
    websiteUrl: "https:\/\/platform.openai.com", notes: "官方 ChatGPT 托管登录与原生 CLI 配置" },
  { id: "openrouter", name: "OpenRouter Aggregator Gateway", kind: "codex", mode: "exclusive", category: "aggregator", enabled: false, subscriptionSupported: false,
    websiteUrl: "https:\/\/openrouter.ai/api/v1/responses", notes: "备用中转节点，支持多模型路由与连通性检测" }
];
const launchStatus = (kind, state, ready) => ({ event: "status", ...(kind === "kimiCode" ? { kimiCodeState: state } : {}), model: { domains: [{ domain: "backends", value: {
  backends: [{ kind, ready, launchable: true, runtimeCount: 0, reason: state }]
} }] } });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    out({
      id,
      result: {
        hostId: "fixture-host",
        hostName: "Fixture",
        devices: [{ deviceId: "phone-1", label: "iPhone", path: "relay", createdAt: 1 }],
        agentEnablement: { revision: 1, agents: currentAgents },
        agentVersionRequirements: {
          codex: { kind: "reference", version: "0.167.0" },
          codexDesktop: { kind: "unknown" },
          claude: { kind: "minimum", version: "2.1.287" },
          dsh: { kind: "baseline", version: "0.2.2-rc.2" },
          dshDesktop: { kind: "baseline", version: "0.2.2-rc.2" },
          pi: { kind: "reference", version: "0.84.4" },
          kimiCode: { kind: "minimum", version: "2.6.3" },
          kimiCodeDesktop: { kind: "embeddedServiceMinimum", version: process.platform === "win32" ? "2.8.1" : "2.6.2" },
          opencode: { kind: "minimum", version: "2.3.2" },
          hermes: { kind: "reference", version: "0.22.5" },
          openclaw: { kind: "localLaunchMinimum", version: "2026.11.5" },
          agy: { kind: "minimum", version: "1.6.2" }
        },
        kimiCodeSupported: true,
        kimiDesktopSupported: true,
        openCodeTuiTabsEnabled: false,
        openClaw: { source: "file", url: "", hasToken: false },
        hermesRemote: { source: "file", host: "", port: 22, profile: "" }
      }
    });
    out({ event: "state", state: "connected" });
    out({ event: "claudeStatus", installed: true, compatible: true, version: "2.1.300", minimumVersion: "2.1.287" });
    out({ event: "codexDesktop", status: { state: "attached", reason: "" } });
    out({ event: "dshDesktop", status: { state: "attached", reason: "已接入 DeepSeek Desktop 0.2.2-rc.2", version: "0.2.2-rc.2" } });
    out({ event: "hermesCli", installed: true, version: "0.1.4" });
    out({
      event: "status",
      kimiCodeState: "not_running",
      runtimeCount: 4,
      devices: [{ deviceId: "phone-1", label: "iPhone", path: "relay", createdAt: 1 }],
      activeAgentSessions: { codexDesktop: { total: 4, sessions: [
        "整理 Sync 状态", "同步和布局回归：" + "核对中英混排、窄窗口、连接途径与状态标签。".repeat(7) + " This is a deliberately long session title"
      ] } },
      model: {
        domains: [{
          domain: "backends",
          value: {
            backends: [
              { kind: "pi", ready: true, launchable: true, runtimeCount: 0 },
              { kind: "codex", ready: true, launchable: true, runtimeCount: 0 },
              { kind: "codexDesktop", ready: true, launchable: true, runtimeCount: 4 },
              { kind: "claude", ready: true, launchable: true, runtimeCount: 0 },
              { kind: "dsh", ready: true, launchable: true, runtimeCount: 0 },
              { kind: "dshDesktop", ready: true, launchable: true, runtimeCount: 0 },
              { kind: "hermes", ready: true, launchable: true, runtimeCount: 0 },
              { kind: "kimiCode", ready: false, launchable: true, runtimeCount: 0 }
            ]
          }
        }]
      }
    });
    return;
  }
  if (method === "detect") {
    globalThis.__detectCalls = (globalThis.__detectCalls || 0) + 1;
    const withUpdates = !!(params && params.checkLatest) && globalThis.__detectCalls > 1;
    out({
      id,
      result: [
        { kind: "pi", installed: true, version: "0.70.0", latestVersion: "0.70.0", recommendedVersion: "0.70.0", updateAvailable: false },
        { kind: "codex", installed: true, desktopInstalled: true, version: "0.130.0", ...(withUpdates ? { latestVersion: "0.132.0", recommendedVersion: "0.132.0", updateAvailable: true } : {}) },
        { kind: "dsh", installed: true, desktopInstalled: true, version: "0.2.0", ...(withUpdates ? { latestVersion: "0.2.2", recommendedVersion: "0.2.2", updateAvailable: true, compatibilityNote: "Orbis 手机接入需要 0.2.2 或兼容版本，推荐安装 0.2.2" } : {}) }
      ]
    });
    if (withUpdates) {
      out({ event: "claudeStatus", installed: true, compatible: true, version: "2.1.300", minimumVersion: "2.1.287", latestVersion: "2.1.325", updateAvailable: true });
    }
    return;
  }
  if (method === "agent.enablement.write") {
    currentAgents = currentAgents.map(agent => agent.kind === params.kind ? { ...agent, enabled: params.enabled } : agent);
    const snapshot = { revision: params.expectedRevision + 1, agents: currentAgents };
    const fs = require("node:fs");
    const held = require("node:path").resolve(__dirname, "../../../hold-agent-write");
    const respond = () => {
      if (params.kind === "dsh" && fs.existsSync(held)) return setTimeout(respond, 16);
      out({ id, result: { status: "applied", snapshot } });
    };
    setTimeout(respond, 320);
    return;
  }
  if (method === "openCodeTuiTabs") {
    setTimeout(() => out({ id, result: { enabled: params.enabled } }), 100);
    return;
  }
  if (method === "openAgent" && (params.kind === "opencode" || params.kind === "agy") && params.mode === "tui") {
    out({ id, result: {} });
    return;
  }
  if (method === "openAgent" && ["kimiCode", "opencode", "hermes", "openclaw", "agy"].includes(params.kind)) {
    out(launchStatus(params.kind, "starting", false));
    const held = require("node:path").resolve(__dirname, "../../../hold-agent-start");
    const complete = () => {
      if (require("node:fs").existsSync(held)) return setTimeout(complete, 16);
      out(launchStatus(params.kind, "connected", true)); out({ id, result: {} });
    };
    setTimeout(complete, 360);
    return;
  }
  if (method === "provider.default") {
    nativeProviders = nativeProviders.map(row => ({ ...row, enabled: row.enabled || row.id === params.id, globalDefault: row.id === params.id, canSetDefault: row.id !== params.id }));
    out({ id, result: nativeProviders });
    return;
  }
  if (method === "provider.draft" && nativeKinds.includes(params.kind)) {
    out({ id, result: { id: "", kind: params.kind, name: "", config: {}, create: true, presetId: "custom", official: false, nativeOnly: false, accounts: [],
      fields: { providerKey: "", baseUrl: "", apiKey: "", model: "", api: "openai-completions", headers: {}, models: [{ id: "model-a", name: "Model A", input: ["text"], contextWindow: 1000 }] } } });
    return;
  }
  if (method === "provider.list") {
    out({ id, result: nativeKinds.includes(params.kind) ? nativeProviders : providers });
    return;
  }
  if (method === "provider.reorder") {
    providers = params.ids.map(target => providers.find(row => row.id === target));
    out({ id, result: providers });
    return;
  }
  if (method === "provider.copy") {
    providers = providers.concat({ ...providers.find(row => row.id === params.id), id: params.id + "-copy", enabled: false });
    out({ id, result: providers });
    return;
  }
  if (method === "provider.presets") {
    out({ id, result: [] });
    return;
  }
  if (method === "openclaw.save") {
    out({ id, result: { source: "file", url: params.url, hasToken: !!params.token, access: params.access ?? "auto" } });
    return;
  }
  if (method === "openclaw.config.read") {
    out({ id, result: { ticket: "fixture", fields: [
      { key: "workspace", label: "默认工作区", group: "模型与工作区", kind: "workspace", editable: true, value: "/fixture" },
      { key: "profile", label: "工具配置", group: "权限与隔离", kind: "choice", editable: true, value: "coding", options: { coding: "编程", minimal: "最少工具" } }
    ] } });
    return;
  }
  if (method === "openclaw.config.apply") {
    out({ id, result: { state: params.ticket === "fixture" && params.changes.workspace === "/new-workspace" ? "saved" : "unexpected" } });
    return;
  }
  if (method === "hermes.remote.save") {
    out({ id, result: { source: "file", host: params.host, port: params.port, profile: params.profile } });
    return;
  }
  if (method === "shutdown") {
    out({ id, result: {} });
    process.exit(0);
  }
  out({ id, result: {} });
});
)JS");
}
}

class OverviewRowHoverTest : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        qputenv("ORBIS_NO_KEYCHAIN", "1");
        QQuickStyle::setStyle("Basic");
        QQuickWindow::setGraphicsApi(QSGRendererInterface::Software);
        qmlRegisterType<NeuSurface>("Orbis.Host", 1, 0, "NeuSurface");
    }

    // HOST-PERF-03: updating the device and session facts must not discard their
    // delegates, while a changed device identity must replace the visible row.
    void statusRefreshPreservesDelegates() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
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
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 10000);

        const auto item = [window](const QString &name) { return findVisualItem(window->contentItem(), name); };
        // The ready reply can be applied before the fixture's initial status batch.
        // Observe that baseline before injecting the next status, so it cannot overwrite the test input.
        QTRY_VERIFY_WITH_TIMEOUT(item("overviewAgentRow-codexDesktop")
                                 && item("overviewAgentRow-codexDesktop")->property("sessions").toInt() == 4, 10000);
        const QPointer<QQuickItem> row = item("overviewAgentRow-codexDesktop");
        const QPointer<QQuickItem> chip = item("overviewDevice-phone-1");
        const QPointer<QQuickItem> card = item("deviceCard-phone-1");
        const QPointer<QQuickItem> rail = item("agent-rail-codexDesktop");
        QVERIFY(row && chip && card && rail);

        const auto publishStatus = [&controller](const QString &deviceId) {
            const QJsonArray devices{QJsonObject{{"deviceId", deviceId}, {"label", "Renamed phone"}, {"path", "lan"}, {"createdAt", 1}}};
            const QJsonArray backends{QJsonObject{{"kind", "codexDesktop"}, {"ready", true}, {"runtimeCount", 5}}};
            const QJsonArray domains{QJsonObject{{"domain", "backends"}, {"value", QJsonObject{{"backends", backends}}}}};
            controller.receiveLine({{"event", "status"}, {"devices", devices}, {"model", QJsonObject{{"domains", domains}}}});
        };
        publishStatus("phone-1");
        auto enablement = QJsonObject::fromVariantMap(controller.agentEnablement());
        enablement.insert("revision", enablement.value("revision").toInt() + 1);
        controller.applyAgentEnablement(enablement);
        // Wait for the new bindings without relaxing the assertions on delegate identity.
        QTRY_VERIFY_WITH_TIMEOUT(row && chip && row->property("sessions").toInt() == 5
                                 && chip->property("path").toString() == QString("lan"), 1500);
        QVERIFY(row && chip && card && rail);
        QCOMPARE(item("overviewAgentRow-codexDesktop"), row.data());
        QCOMPARE(item("overviewDevice-phone-1"), chip.data());
        QCOMPARE(item("deviceCard-phone-1"), card.data());
        QCOMPARE(item("agent-rail-codexDesktop"), rail.data());
        QCOMPARE(row->property("sessions").toInt(), 5);
        auto *label = findVisualItem(chip, "overviewDeviceStatus");
        QVERIFY(label);
        QCOMPARE(label->property("text").toString(), QString("Renamed phone"));
        QCOMPARE(chip->property("path").toString(), QString("lan"));

        publishStatus("phone-2");
        QTRY_VERIFY(item("overviewDevice-phone-2") && item("deviceCard-phone-2"));
        QVERIFY(!item("overviewDevice-phone-1") && !item("deviceCard-phone-1"));
    }

    // HOST-AGENT-VERSION-01: the explanation follows the selected Agent, including powered-off
    // and unmanaged rows, and stays separate from the installed/update version.
    void showsVersionRequirementsOnDemand() {
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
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
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 10000);

        const QList<QPair<QString, QString>> requirements = {
            {"codex", "最低版本未确认 · 接入参考 v0.167.0"}, {"codexDesktop", "最低版本未确认"},
            {"claude", "最低支持 v2.1.287"}, {"dsh", "兼容基线 v0.2.2-rc.2"},
            {"dshDesktop", "兼容基线 v0.2.2-rc.2"}, {"pi", "最低版本未确认 · 接入参考 v0.84.4"},
            {"kimiCode", "最低支持 v2.6.3"},
#ifdef Q_OS_WIN
            {"kimiCodeDesktop", "内嵌服务最低 v2.8.1"},
#else
            {"kimiCodeDesktop", "内嵌服务最低 v2.6.2"},
#endif
            {"opencode", "最低支持 v2.3.2"}, {"hermes", "最低版本未确认 · 接入参考 v0.22.5"},
            {"openclaw", "本机启动最低 v2026.11.5；已有网关按协议接入"}, {"agy", "最低支持 v1.6.2"}
        };
        for (const auto &[kind, expected] : requirements) {
            QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, kind)));
            auto *info = findVisualItem(window->contentItem(), "agentVersionInfo");
            auto *hint = findVisualItem(window->contentItem(), "agentVersionRequirement");
            QTRY_VERIFY(info && info->isVisible() && info->isEnabled() && hint && !hint->isVisible());
            QVERIFY(QMetaObject::invokeMethod(info, "clicked"));
            QTRY_VERIFY(hint->isVisible());
            QCOMPARE(hint->property("text").toString(), expected);
        }
        // An older bridge that omits the optional metadata cannot imply compatibility.
        controller.m_agentVersionRequirements.clear();
        emit controller.changed();
        auto *hint = findVisualItem(window->contentItem(), "agentVersionRequirement");
        QCOMPARE(hint->property("text").toString(), QString("最低版本未确认"));
    }

    void startsLocalAgentFromHost_data() {
        QTest::addColumn<QString>("kind");
        for (const auto *kind : {"kimiCode", "opencode", "hermes", "openclaw", "agy"}) QTest::newRow(kind) << QString(kind);
    }

    // KIMI-12 / HOST-AGENT-START-01 / AGY-13: shared start UI reflects process status; configured remote gateways cannot be started here.
    // OPENCODE-TUI-01: only a ready OpenCode switches both existing actions from headless start to the workspace picker.
    void startsLocalAgentFromHost() {
        QFETCH(QString, kind);
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";
        controller.m_desiredRunning = true;

        QQmlApplicationEngine engine;
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy() && controller.kimiCodeState() == "not_running", 10000);
        if (kind != "kimiCode") {
            if (kind == "openclaw") controller.m_openClaw.insert("url", "ws://127.0.0.1:18789");
            controller.receiveLine({{"event", "status"}, {"model", QJsonObject{{"domains", QJsonArray{
                QJsonObject{{"domain", "backends"}, {"value", QJsonObject{{"backends", QJsonArray{
                    QJsonObject{{"kind", kind}, {"ready", false}, {"launchable", true}, {"runtimeCount", 0}}
                }}}}}
            }}}}});
        }
        const auto overviewAction = [&] { return findVisualItem(window->contentItem(), "overviewAgent-" + kind); };
        auto *overview = overviewAction();
        QVERIFY(overview && overview->isVisible() && overview->isEnabled());
        QCOMPARE(overview->property("text").toString(), QString("启动"));
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, kind)));
        auto *detail = findVisualItem(window->contentItem(), "agentDetailOpen");
        auto *status = findVisualItem(window->contentItem(), kind == "kimiCode" ? "kimiCodeStatus" : "agentDetailState");
        QTRY_VERIFY(detail && status && detail->isVisible() && detail->isEnabled() && status->isVisible());
        QCOMPARE(status->property("text").toString(), QString("可启动"));
        if (kind == "hermes" || kind == "openclaw") {
            if (kind == "hermes") controller.m_hermesRemote.insert("host", "fixture.example");
            else controller.m_openClaw.insert("url", "wss://fixture.example");
            emit controller.changed();
            QTRY_VERIFY(!detail->isVisible());
            if (kind == "hermes") controller.m_hermesRemote.remove("host");
            else controller.m_openClaw.insert("url", "ws://127.0.0.1:18789");
            emit controller.changed();
            QTRY_VERIFY(detail->isVisible() && detail->isEnabled());
        }
        QFile holdStart(root.filePath("hold-agent-start"));
        QVERIFY(holdStart.open(QIODevice::WriteOnly));
        holdStart.close();
        if (kind == "opencode") {
            auto *syncTabs = findVisualItem(window->contentItem(), "openCodeTuiTabsAction");
            QTRY_VERIFY(syncTabs && syncTabs->isVisible() && syncTabs->isEnabled());
            for (const bool enable : {true, false}) {
                QCOMPARE(syncTabs->property("text").toString(), QString(enable ? "启用会话栏同步" : "停用会话栏同步"));
                const int tabsRequestId = controller.m_nextId;
                QVERIFY(QMetaObject::invokeMethod(syncTabs, "clicked"));
                QCOMPARE(controller.m_methods.value(tabsRequestId), QString("openCodeTuiTabs"));
                QCOMPARE(controller.m_requestParams.value(tabsRequestId), (QJsonObject{{"enabled", enable}}));
                QVERIFY(!syncTabs->isEnabled());
                QTRY_COMPARE(controller.openCodeTuiTabsEnabled(), enable);
                QTRY_VERIFY(syncTabs->isEnabled());
            }
            QCOMPARE(detail->property("text").toString(), QString("启动"));
            const int requestId = controller.m_nextId;
            QString pickerTitle;
            QVERIFY(clickWithWorkspacePicker(detail, {}, pickerTitle));
            QVERIFY(pickerTitle.isEmpty());
            QCOMPARE(controller.m_methods.value(requestId), QString("openAgent"));
            QCOMPARE(controller.m_requestParams.value(requestId), (QJsonObject{{"kind", "opencode"}}));
        } else {
            QVERIFY(QMetaObject::invokeMethod(detail, "clicked"));
        }
        QTRY_COMPARE(status->property("text").toString(), QString("正在启动"));
        QVERIFY(!detail->isEnabled());
        QVERIFY(holdStart.remove());
        QTRY_COMPARE(status->property("text").toString(), QString(kind == "kimiCode" ? "已接入" : "可用"));
        if (kind == "opencode" || kind == "agy") {
            const QString agentLabel = kind == "opencode" ? QString("OpenCode") : QString("Antigravity CLI");
            QTRY_VERIFY(detail->isVisible() && detail->isEnabled());
            QCOMPARE(detail->property("text").toString(), QString("打开终端"));
            QVERIFY(!detail->property("loading").toBool());
            const auto workspace = root.filePath("workspace");
            QVERIFY(QDir().mkpath(workspace));
            for (const int page : {2, 0}) {
                QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, page)));
                auto *action = page == 2 ? detail : overviewAction();
                QVERIFY(action && action->isVisible() && action->isEnabled());
                QCOMPARE(action->property("text").toString(), QString("打开终端"));

                const int beforeCancelId = controller.m_nextId;
                QString pickerTitle;
                QVERIFY(clickWithWorkspacePicker(action, {}, pickerTitle));
                QCOMPARE(pickerTitle, QString("选择 %1 工作区").arg(agentLabel));
                // Closing the modal picker on Windows reactivates page 0 and may trigger background resources.read;
                // verify that cancelling never dispatches openAgent.
                for (int id = beforeCancelId; id < controller.m_nextId; ++id) {
                    QVERIFY2(controller.m_methods.value(id) != QString("openAgent"),
                             "Cancel must not dispatch an openAgent bridge command");
                }
                pickerTitle.clear();
                const int beforeAcceptId = controller.m_nextId;
                QVERIFY(clickWithWorkspacePicker(action, workspace, pickerTitle));
                QCOMPARE(pickerTitle, QString("选择 %1 工作区").arg(agentLabel));
                int openAgentId = -1;
                for (int id = beforeAcceptId; id < controller.m_nextId; ++id) {
                    if (controller.m_methods.value(id) == QString("openAgent")) {
                        openAgentId = id;
                        break;
                    }
                }
                QVERIFY2(openAgentId >= 0, "Accepting workspace picker must dispatch openAgent");
                QCOMPARE(controller.m_requestParams.value(openAgentId),
                         (QJsonObject{{"kind", kind}, {"mode", "tui"}, {"cwd", workspace}}));
                QVERIFY(!action->isEnabled());
                QTRY_VERIFY(!controller.busy());
                QTRY_COMPARE(controller.message(), QString("已打开 %1 终端界面。请在新窗口中继续操作。").arg(agentLabel));
            }

            auto disabledAgents = QJsonArray::fromVariantList(controller.agentEnablement().value("agents").toList());
            for (qsizetype i = 0; i < disabledAgents.size(); ++i) {
                auto agent = disabledAgents.at(i).toObject();
                if (agent.value("kind") != kind) continue;
                agent.insert("enabled", false);
                disabledAgents.replace(i, agent);
            }
            controller.receiveLine({{"event", "agentEnablement"}, {"snapshot", QJsonObject{{"revision", 2}, {"agents", disabledAgents}}}});
            QTRY_VERIFY(overviewAction() == nullptr);
            QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 2)));
            QVERIFY(!detail->isVisible());
        } else {
            QVERIFY(!detail->isVisible());
        }
        controller.shutdown();
    }

    // AGY-15: setup is discoverable with the source disabled and with no Host connection.
    // The password stays masked, and the card clears the draft after sending it to the bridge.
    void offersLocalAgySetupBeforeEnabling() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const auto desktop = root.filePath("desktop");
        HostController controller(root.path(), desktop, root.filePath("state"), desktop, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        QQmlApplicationEngine engine;
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(desktop + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady(), 10000);
        controller.applyAgentEnablement({{"revision", 2}, {"agents", QJsonArray{QJsonObject{
            {"kind", "agy"}, {"label", "Antigravity CLI"}, {"enabled", false}
        }}}});
        controller.m_desiredRunning = false;
        controller.finishAgySetup({{"source", "none"}, {"installed", false}, {"requiredVersion", "1.6.2"}});
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("agy"))));
        auto *field = findVisualItem(window->contentItem(), "agyApiKey");
        auto *save = findVisualItem(window->contentItem(), "agySaveCredential");
        auto *install = findVisualItem(window->contentItem(), "agyInstallGuide");
        auto *method = findVisualItem(window->contentItem(), "agyAuthMethod");
        auto *google = findVisualItem(window->contentItem(), "agyGoogleLogin");
        QTRY_VERIFY(google && google->isVisible() && method && method->isVisible() && install && install->isVisible());
        QCOMPARE(method->property("currentValue").toString(), QString("oauth-personal"));
        QVERIFY(!google->isEnabled());
        auto *retry = findVisualItem(window->contentItem(), "agyRetryCredential");
        QVERIFY(retry);
        QTRY_VERIFY(retry->isVisible());
        QTRY_VERIFY(!retry->property("loading").toBool());
        QVERIFY(retry->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(retry, "clicked"));
        QVERIFY(controller.m_methods.values().contains("detect"));
        controller.receiveLine({{"event", "agyInstallation"}, {"installed", true}});
        QTRY_VERIFY(google->isEnabled());
        QCOMPARE(controller.agySetup().value("source").toString(), QString("none"));
        QVERIFY(!controller.agentEnabled("agy"));
        controller.receiveLine({{"event", "agyInstallation"}, {"installed", false}});
        QTRY_VERIFY(!google->isEnabled());
        QVERIFY(field && !field->isVisible() && save && !save->isVisible());
        QVERIFY(method->setProperty("currentIndex", 2));
        QVERIFY(QMetaObject::invokeMethod(method, "activated", Q_ARG(int, 2)));
        QTRY_VERIFY(field->isVisible() && save->isVisible());
        QVERIFY(!controller.agentEnabled("agy"));
        QVERIFY(!save->isEnabled());
        auto *enable = findVisualItem(window->contentItem(), "agentDetailEnable");
        QVERIFY(enable && enable->isVisible() && !enable->isEnabled());
        QCOMPARE(field->property("echoMode").toInt(), 2); // TextInput.Password
        auto *agyCard = findVisualItem(window->contentItem(), "agySetupCard");
        QVERIFY(agyCard);
        controller.finishAgySetup({{"source", "none"}, {"installed", true}, {"requiredVersion", "1.6.2"}}, "profileBusy");
        QCOMPARE(agyCard->property("credentialMessage").toString(), QString("Antigravity CLI 专用目录正被占用，请关闭其他实例后重试。"));
        controller.finishAgySetup({{"source", "none"}, {"installed", true}, {"requiredVersion", "1.6.2"}}, "loginStartFailed");
        QCOMPARE(agyCard->property("credentialMessage").toString(), QString("无法启动 Google 登录，请检查本机 Antigravity CLI 后重试。"));
        controller.finishAgySetup({{"source", "none"}, {"installed", false}, {"requiredVersion", "1.6.2"}});
        field->setProperty("text", "fixture-only-not-a-key");
        QVERIFY(save->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(save, "clicked"));
        QCOMPARE(field->property("text").toString(), QString());
        controller.shutdown();
    }

    // OPENCLAW-HOST-SETTINGS-01: report Gateway refusal, require acknowledged remote admin, then review exact native changes.
    void openClawSettingsShowsGrantAndConfirmsChanges() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const auto dir = root.filePath("desktop");
        QDir().mkpath(dir);
        HostController controller(root.path(), dir, root.filePath("state"), dir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";
        QQmlApplicationEngine engine;
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window && QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY(controller.bridgeReady() && !controller.busy() && !controller.agents().isEmpty());
        controller.m_openClaw = {{"source", "file"}, {"url", "wss://gateway.example.test"}, {"access", "sessions"}};
        emit controller.openClawChanged();
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("openclaw"))));
        auto *rootItem = window->contentItem();
        auto *access = findVisualItem(rootItem, "openClawAccess");
        auto *apply = findVisualItem(rootItem, "applyOpenClaw");
        auto *state = findVisualItem(rootItem, "openClawState");
        QVERIFY(access && apply && state);
        QTRY_VERIFY(access->isVisible() && access->isEnabled());
        QCOMPARE(access->property("currentIndex").toInt(), 1);
        QVERIFY(!apply->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(access, "picked", Q_ARG(int, 2)));
        QTRY_VERIFY(apply->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(apply, "clicked"));
        auto *adminDialog = window->findChild<QObject *>("openClawAdminConfirm");
        QVERIFY(adminDialog);
        QTRY_VERIFY(adminDialog->property("visible").toBool());
        QCOMPARE(controller.openClaw().value("access").toString(), QString("sessions"));
        auto *confirm = adminDialog->findChild<QObject *>("confirmOpenClawAdmin");
        QVERIFY(confirm && QMetaObject::invokeMethod(confirm, "clicked"));
        QTRY_COMPARE(controller.openClaw().value("access").toString(), QString("admin"));
        controller.m_desiredRunning = true;
        controller.receiveLine({{"event", "status"}, {"openClawConnection", QJsonObject{{"phase", "access_denied"}, {"granted", "sessions"}, {"canEdit", false}}}});
        QTRY_COMPARE(state->property("text").toString(), QString("权限未授予"));
        auto *native = findVisualItem(rootItem, "openClawNativeSettings");
        auto *dialog = window->findChild<QObject *>("openClawNativeDialog");
        QVERIFY(native && dialog && QMetaObject::invokeMethod(native, "clicked"));
        QTRY_VERIFY(dialog->property("visible").toBool());
        QVERIFY(!dialog->property("canEdit").toBool());
        controller.receiveLine({{"event", "status"}, {"openClawConnection", QJsonObject{{"phase", "connected"}, {"granted", "admin"}, {"canEdit", true}}}});
        auto *read = dialog->findChild<QObject *>("readOpenClawNative");
        QVERIFY(read && QMetaObject::invokeMethod(read, "clicked"));
        QTRY_VERIFY(dialog->property("loaded").toBool());
        const auto screenshotPath = qEnvironmentVariable("ORBIS_OPENCLAW_SETTINGS_SCREENSHOT");
        if (!screenshotPath.isEmpty()) QVERIFY(window->grabWindow().save(screenshotPath));
        QVERIFY(QMetaObject::invokeMethod(dialog, "edit", Q_ARG(QVariant, QString("workspace")), Q_ARG(QVariant, QString("/new-workspace"))));
        auto *applyNative = dialog->findChild<QObject *>("applyOpenClawNative");
        QVERIFY(applyNative && QMetaObject::invokeMethod(applyNative, "clicked"));
        auto *review = window->findChild<QObject *>("openClawNativeConfirm");
        QVERIFY(review);
        QTRY_VERIFY(review->property("visible").toBool());
        QVERIFY(controller.openClawNativeFeedback().isEmpty());
        auto *confirmNative = review->findChild<QObject *>("confirmOpenClawNative");
        QVERIFY(confirmNative && QMetaObject::invokeMethod(confirmNative, "clicked"));
        QTRY_COMPARE(controller.openClawNativeFeedback(), QString("已保存。"));
        controller.shutdown();
    }

    void hoveringEnabledAgentRowPreservesRowAndCardGeometry_data() {
        QTest::addColumn<int>("windowWidth");
        QTest::newRow("compact") << 1020;
        QTest::newRow("default") << 1180;
    }

    // Hovering an overview agent row must keep its mark, label, action button, and
    // hover highlight inside the overviewAgents card without pushing siblings right.
    void hoveringEnabledAgentRowPreservesRowAndCardGeometry() {
        QFETCH(int, windowWidth);
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());

        const QString dataDir = root.path() + "/desktop";
        QDir().mkpath(dataDir);
        {
            QSettings appearance(dataDir + "/appearance.ini", QSettings::IniFormat);
            appearance.beginGroup("Appearance");
            appearance.setValue("material", "mist");
            appearance.setValue("mode", "light");
            appearance.endGroup();
        }

        HostController controller(root.path(), dataDir, root.path() + "/state", dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";

        QQmlApplicationEngine engine;
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());

        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(windowWidth, 820);
        QVERIFY(QTest::qWaitForWindowExposed(window));

        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy() &&
                                 !controller.agents().isEmpty() &&
                                 !controller.activityKinds().contains("agents"), 10000);
        auto *card = findVisualItem(window->contentItem(), "overviewAgents");
        QVERIFY(card);
        auto *codexRow = findVisualItem(card, "overviewAgentRow-codex");
        auto *codexMark = findVisualItem(card, "overviewAgentMark-codex");
        auto *desktopMark = findVisualItem(card, "overviewAgentMark-codexDesktop");
        auto *codexAction = findVisualItem(card, "overviewAgent-codex");
        auto *desktopAction = findVisualItem(card, "overviewAgent-codexDesktop");
        auto *codexLabel = findTextLabel(card, "Codex");
        QVERIFY(codexRow && codexMark && desktopMark && codexAction && desktopAction && codexLabel);
        QTRY_VERIFY(codexRow->isVisible() && codexMark->isVisible() && codexAction->isVisible());

        // Scroll overviewAgents into the viewport before sending scene pointer events.
        auto *scroll = window->findChild<QObject *>("pageScroll");
        auto *viewport = scroll ? qobject_cast<QQuickItem *>(scroll->property("contentItem").value<QObject *>()) : nullptr;
        QVERIFY(viewport);
        const qreal targetY = viewport->property("contentY").toReal() + card->mapToItem(viewport, QPointF()).y() - 24;
        viewport->setProperty("contentY", qBound(0.0, targetY, qMax(0.0, viewport->property("contentHeight").toReal() - viewport->height())));
        QTest::qWait(80);

        QTRY_VERIFY(revealForPointer(codexRow));
        const auto cardBounds = card->mapRectToScene(card->boundingRect());
        const auto initialMarkBounds = codexMark->mapRectToScene(codexMark->boundingRect());
        const auto initialDesktopMarkBounds = desktopMark->mapRectToScene(desktopMark->boundingRect());
        const auto initialActionBounds = codexAction->mapRectToScene(codexAction->boundingRect());
        const auto initialLabelBounds = codexLabel->mapRectToScene(codexLabel->boundingRect());
        QVERIFY(qAbs(initialMarkBounds.left() - initialDesktopMarkBounds.left()) <= 1.0);
        QVERIFY(initialLabelBounds.width() > 30);
        QVERIFY(initialActionBounds.right() <= cardBounds.right() + 0.5);

        const QPoint hoverPoint = codexRow->mapRectToScene(codexRow->boundingRect()).center().toPoint();
        QTest::mouseMove(window, hoverPoint);

        auto *theme = engine.singletonInstance<QObject *>("Orbis.Host", "Theme");
        QVERIFY(theme);
        const QColor surfaceLift = theme->property("surfaceLift").value<QColor>();
        QQuickItem *highlight = nullptr;
        QTRY_VERIFY((highlight = findHoverHighlight(card, surfaceLift)) != nullptr);
        const auto screenshotBase = qEnvironmentVariable("ORBIS_OVERVIEW_HOVER_SCREENSHOT");
        if (!screenshotBase.isEmpty()) {
            window->grabWindow().save(QString("%1-%2.png").arg(screenshotBase).arg(windowWidth));
        }

        const auto hoveredRowBounds = codexRow->mapRectToScene(codexRow->boundingRect());
        const auto hoveredMarkBounds = codexMark->mapRectToScene(codexMark->boundingRect());
        const auto hoveredDesktopMarkBounds = desktopMark->mapRectToScene(desktopMark->boundingRect());
        const auto hoveredActionBounds = codexAction->mapRectToScene(codexAction->boundingRect());
        const auto hoveredDesktopActionBounds = desktopAction->mapRectToScene(desktopAction->boundingRect());
        const auto hoveredLabelBounds = codexLabel->mapRectToScene(codexLabel->boundingRect());
        const auto hoveredCardBounds = card->mapRectToScene(card->boundingRect());

        QVERIFY2(hoveredRowBounds.left() >= hoveredCardBounds.left() - 0.5 && hoveredRowBounds.right() <= hoveredCardBounds.right() + 0.5,
                 qPrintable(QString("Row overflowed card: row=[%1,%2] card=[%3,%4]")
                                .arg(hoveredRowBounds.left()).arg(hoveredRowBounds.right())
                                .arg(hoveredCardBounds.left()).arg(hoveredCardBounds.right())));

        QVERIFY2(highlight != nullptr, "Hover highlight rectangle did not appear");
        const auto highlightBounds = highlight->mapRectToScene(highlight->boundingRect());
        QVERIFY2(highlightBounds.left() >= hoveredCardBounds.left() - 0.5 && highlightBounds.right() <= hoveredCardBounds.right() + 0.5,
                 qPrintable(QString("Hover highlight overflowed card: highlight=[%1,%2] card=[%3,%4]")
                                .arg(highlightBounds.left()).arg(highlightBounds.right())
                                .arg(hoveredCardBounds.left()).arg(hoveredCardBounds.right())));
        QVERIFY2(qAbs(hoveredMarkBounds.left() - hoveredDesktopMarkBounds.left()) <= 1.0,
                 qPrintable(QString("Agent mark shifted on hover: codex=%1 desktop=%2")
                                .arg(hoveredMarkBounds.left()).arg(hoveredDesktopMarkBounds.left())));
        QVERIFY2(hoveredLabelBounds.width() > 30 && hoveredLabelBounds.left() > hoveredMarkBounds.right(),
                 qPrintable(QString("Agent label collapsed/shifted: label=[%1, w=%2] markRight=%3")
                                .arg(hoveredLabelBounds.left()).arg(hoveredLabelBounds.width()).arg(hoveredMarkBounds.right())));
        QVERIFY2(hoveredActionBounds.right() <= hoveredCardBounds.right() + 0.5 &&
                     qAbs(hoveredActionBounds.left() - hoveredDesktopActionBounds.left()) <= 1.0,
                 qPrintable(QString("Action button overflowed/shifted: action=[%1,%2] desktop=%3 cardRight=%4")
                                .arg(hoveredActionBounds.left()).arg(hoveredActionBounds.right())
                                .arg(hoveredDesktopActionBounds.left()).arg(hoveredCardBounds.right())));

        // Clicking the row area (not the status dot or action button) opens that Agent's detail page.
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, hoverPoint);
        QTRY_COMPARE(window->property("page").toInt(), 2);
        QCOMPARE(window->property("selectedAgent").toString(), QString("codex"));

        // AGENT-DIAL-02: Agent-specific settings and twin-agent navigation live inside the Agent detail pane.
        auto *rail = findVisualItem(window->contentItem(), "agentRail");
        auto *detail = findVisualItem(window->contentItem(), "agentDetail");
        auto *integrationSection = findVisualItem(detail, "agentIntegrationSection");
        auto *codexPrestart = findVisualItem(detail, "codexPrestartSwitch");
        auto *twinChip = findVisualItem(detail, "twinAgentChip");
        auto *providerSection = findVisualItem(detail, "agentProviderSection");
        auto *detailLatch = findVisualItem(detail, "detailAgentLatch");
        auto *detailTitle = findVisualItem(detail, "agentDetailTitle");
        auto *detailVersion = findVisualItem(detail, "agentDetailVersion");
        auto *detailVersionState = findVisualItem(detail, "agentDetailVersionState");
        auto *detailInstall = findVisualItem(detail, "agentDetailInstall");
        auto *detailNotice = findVisualItem(detail, "agentDetailNotice");
        auto *codexRailDot = findVisualItem(rail, "agentRailUpdateDot-codex");
        auto *piRailDot = findVisualItem(rail, "agentRailUpdateDot-pi");
        QVERIFY(rail && detail && integrationSection && codexPrestart && twinChip && providerSection && detailLatch && detailTitle &&
                detailVersion && detailVersionState && detailInstall && detailNotice && codexRailDot && piRailDot);
        QTRY_VERIFY(integrationSection->isVisible() && codexPrestart->isVisible() && twinChip->isVisible() && providerSection->isVisible());
        auto *socket = findVisualItem(detailLatch, "agentLatchSocket");
        auto *knobFace = findVisualItem(detailLatch, "agentLatchKnobFace");
        QVERIFY(socket && knobFace);
        QCOMPARE(socket->width(), 26.0);
        QCOMPARE(knobFace->width(), 28.0);
        QVERIFY(knobFace->width() > socket->width());
        auto *latchTheme = engine.singletonInstance<QObject *>("Orbis.Host", "Theme");
        QVERIFY(latchTheme);
        const auto socketTint = QQmlProperty(socket, "border.color").read().value<QColor>();
        QCOMPARE(socketTint, latchTheme->property("agentCodex").value<QColor>());
        const auto knobOutline = QQmlProperty(knobFace, "border.color").read().value<QColor>();
        QCOMPARE(knobOutline, latchTheme->property("hairline").value<QColor>());
        controller.detectAgents(true);
        QTRY_VERIFY(!controller.busy() && !controller.activityKinds().contains("agents") && controller.claudeUpdateAvailable());

        // Version appears directly below the Agent title, while the target update version appears only once on the primary update button.
        QTRY_VERIFY(detailVersion->isVisible() && detailInstall->isVisible() && detailInstall->isEnabled() && detailInstall->property("primary").toBool());
        QCOMPARE(detailVersion->property("text").toString(), QString("· v0.130.0"));
        QCOMPARE(detailInstall->property("text").toString(), QString("更新到 v0.132.0"));
        QVERIFY(codexRailDot->isVisible());
        QVERIFY(!piRailDot->isVisible());
        QVERIFY(findTextLabel(integrationSection, "当前版本") == nullptr);

        // Up-to-date managed CLI (Pi) hides the update button and marks the header version as latest.
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("pi")), Q_ARG(QVariant, 0)));
        QCOMPARE(detailVersion->property("text").toString(), QString("· v0.70.0"));
        QVERIFY(detailVersionState->isVisible());
        QCOMPARE(detailVersionState->property("text").toString(), QString("· 已是最新"));
        QVERIFY(!detailInstall->isVisible());

        // Claude Code uses the exact same header version and single update button presentation as npm CLIs.
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("claude")), Q_ARG(QVariant, 0)));
        QCOMPARE(detailVersion->property("text").toString(), QString("· v2.1.300"));
        QVERIFY(detailInstall->isVisible() && detailInstall->property("primary").toBool());
        QCOMPARE(detailInstall->property("text").toString(), QString("更新到 v2.1.325"));
        QVERIFY(findVisualItem(detail, "claudeVersions") == nullptr);
        QVERIFY(findVisualItem(detail, "updateClaude") == nullptr);

        // DeepSeek Web does not duplicate its recommended update version in a separate compatibility notice line.
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("dsh")), Q_ARG(QVariant, 0)));
        QCOMPARE(detailTitle->property("text").toString(), QString("DeepSeek Web"));
        QCOMPARE(detailVersion->property("text").toString(), QString("· v0.2.0"));
        QVERIFY(detailInstall->isVisible());
        QCOMPARE(detailInstall->property("text").toString(), QString("更新到 v0.2.2"));
        QVERIFY(!detailNotice->isVisible());

        // Hermes and OpenClaw render their connection settings inside the unified agentIntegrationSection.
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("hermes")), Q_ARG(QVariant, 0)));
        QVERIFY(detailVersion->isVisible());
        QCOMPARE(detailVersion->property("text").toString(), QString("· v0.1.4"));
        QVERIFY(integrationSection->isVisible());
        auto *hermesCard = findVisualItem(integrationSection, "hermesRemoteCard");
        QVERIFY(hermesCard && hermesCard->isVisible());

        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("openclaw")), Q_ARG(QVariant, 0)));
        QVERIFY(!detailVersion->isVisible());
        QVERIFY(integrationSection->isVisible());
        auto *openClawCard = findVisualItem(integrationSection, "openClawCard");
        QVERIFY(openClawCard && openClawCard->isVisible());

        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("codex")), Q_ARG(QVariant, 0)));
        QVERIFY(QMetaObject::invokeMethod(twinChip, "clicked"));
        QCOMPARE(window->property("selectedAgent").toString(), QString("codexDesktop"));
        QCOMPARE(window->property("detailProviderGroup").toString(), QString("codex"));
        QVERIFY(providerSection->isVisible());
        QVERIFY(QMetaObject::invokeMethod(twinChip, "clicked"));
        QCOMPARE(window->property("selectedAgent").toString(), QString("codex"));

        // DeepSeek Desktop shares the same provider group and inline controls as DeepSeek Web, and shows its version under the title.
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("dshDesktop")), Q_ARG(QVariant, 0)));
        QCOMPARE(window->property("selectedAgent").toString(), QString("dshDesktop"));
        QCOMPARE(window->property("detailProviderGroup").toString(), QString("dsh"));
        QVERIFY(detailVersion->isVisible());
        QCOMPARE(detailVersion->property("text").toString(), QString("· v0.2.2-rc.2"));
        QTRY_VERIFY(providerSection->isVisible());
        QTRY_COMPARE(controller.providerKind(), QString("dsh"));
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("codex")), Q_ARG(QVariant, 0)));

        // A hosted runner can defer the Agent page's first paint. Measure the settled
        // two-column geometry, not a provisional one that the next layout pass widens.
        QVERIFY(!window->grabWindow().isNull());
        QTest::qWait(16);

        // HOST-PROVIDER-INLINE-01: every catalog action works on the first-level list; a missing second page must
        // not strand an action, and no row may outgrow the two-column page or move its name under the pointer.
        const qreal railWidthBefore = rail->width();
        const qreal detailWidthBefore = detail->width();
        QTRY_COMPARE(controller.providers().size(), 2);
        QVERIFY(findVisualItem(detail, "openAgentProviders") == nullptr);
        QQuickItem *officialRow = nullptr;
        QQuickItem *customRow = nullptr;
        QTRY_VERIFY((officialRow = findVisualItem(detail, "providerRow-openai")) && officialRow->isVisible() &&
                    (customRow = findVisualItem(detail, "providerRow-openrouter")) && customRow->isVisible());
        for (const auto &name : {"addAgentProvider", "codexProviderAccounts", "codexProviderPreferences", "refreshAgentProviders"}) {
            auto *action = findVisualItem(detail, name);
            QVERIFY2(action && action->isVisible(), name);
            QTRY_VERIFY2(action->isEnabled(), name);
            const auto bounds = action->mapRectToItem(providerSection, action->boundingRect());
            QVERIFY2(bounds.left() >= -0.5 && bounds.right() <= providerSection->width() + 0.5, name);
        }
        QVERIFY(!findVisualItem(detail, "providerSearch")->isVisible());
        auto *quotaRefresh = findVisualItem(officialRow, "providerQuotaRefresh-openai");
        QVERIFY(quotaRefresh && quotaRefresh->isVisible());
        QCOMPARE(quotaRefresh->property("text").toString(), QString());
        auto *quotaAccessible = QAccessible::queryAccessibleInterface(quotaRefresh);
        QVERIFY(quotaAccessible);
        QCOMPARE(quotaAccessible->text(QAccessible::Name), QString("刷新配额"));
        controller.m_providerQuotas.insert("codex:openai", QVariantMap{{"fiveHour", 100}, {"sevenDay", 100}});
        emit controller.providersChanged();
        QTest::qWait(80);
        QVERIFY2(qAbs(rail->width() - railWidthBefore) <= 0.5 && qAbs(detail->width() - detailWidthBefore) <= 0.5,
                 "Provider rows shifted rail/detail width");
        QTRY_VERIFY((officialRow = findVisualItem(detail, "providerRow-openai")) && (customRow = findVisualItem(detail, "providerRow-openrouter")));
        quotaRefresh = findVisualItem(officialRow, "providerQuotaRefresh-openai");
        for (auto *item : {quotaRefresh, findVisualItem(officialRow, "providerMore-openai"), findVisualItem(customRow, "providerMore-openrouter")}) {
            QVERIFY(item && item->isVisible());
            QVERIFY(item->mapRectToItem(providerSection, item->boundingRect()).right() <= providerSection->width() + 0.5);
        }

        // Engaging a row reveals its switch action in place: the name keeps its width and the row its height.
        auto *customName = findVisualItem(customRow, "providerName-openrouter");
        auto *customSwitch = findVisualItem(customRow, "providerSwitch-openrouter");
        QVERIFY(customName && customSwitch && !customSwitch->isVisible());
        QVERIFY2(customName->width() >= 100, qPrintable(QString("provider name squeezed to %1").arg(customName->width())));
        const qreal nameWidth = customName->width(), rowHeight = customRow->height();
        window->setProperty("previewProviderId", "openrouter");
        QTRY_VERIFY(customSwitch->isVisible() && customSwitch->isEnabled());
        QCOMPARE(customName->width(), nameWidth);
        QCOMPARE(customRow->height(), rowHeight);

        const auto screenshot = [&](const QString &suffix) {
            const auto base = qEnvironmentVariable("ORBIS_PROVIDER_INLINE_SCREENSHOT");
            if (!base.isEmpty()) window->grabWindow().save(QString("%1-%2-%3.png").arg(base).arg(windowWidth).arg(suffix));
        };
        auto *pageFlick = qobject_cast<QQuickItem *>(scroll->property("contentItem").value<QObject *>());
        pageFlick->setProperty("contentY", qBound(0.0, providerSection->mapToItem(pageFlick, QPointF()).y() + pageFlick->property("contentY").toReal() - 300,
                                                  qMax(0.0, pageFlick->property("contentHeight").toReal() - pageFlick->height())));
        QTest::qWait(80);
        screenshot("list");

        // The shared menu keeps copy / reorder / delete reachable and refuses to delete the profile in use.
        auto *menu = window->findChild<QObject *>("providerMenu");
        QVERIFY(menu);
        const auto menuItem = [&](const char *name) { return menu->findChild<QObject *>(name); };
        const auto openMenu = [&](const QString &id) {
            auto *more = findVisualItem(detail, "providerMore-" + id);
            return more && QMetaObject::invokeMethod(more, "clicked") && QTest::qWaitFor([&] { return menu->property("opened").toBool(); }, 2000);
        };
        QVERIFY(openMenu("openrouter"));
        for (const auto &name : {"providerMenuCopy", "providerMenuCheck", "providerMenuUp", "providerMenuDown", "providerMenuDelete"})
            QVERIFY2(menuItem(name), name);
        QVERIFY(menuItem("providerMenuCheck")->property("visible").toBool());
        QVERIFY(menuItem("providerMenuDelete")->property("enabled").toBool());
        QVERIFY(menuItem("providerMenuUp")->property("enabled").toBool() && !menuItem("providerMenuDown")->property("enabled").toBool());
        QTest::qWait(80);
        screenshot("menu");
        QVERIFY(QMetaObject::invokeMethod(menuItem("providerMenuUp"), "triggered"));
        QVERIFY(QMetaObject::invokeMethod(menu, "close"));
        QTRY_COMPARE(controller.providers().first().toMap().value("id").toString(), QString("openrouter"));
        QTRY_VERIFY(!controller.busy() && !menu->property("visible").toBool());
        QVERIFY(openMenu("openai"));
        QVERIFY(!menuItem("providerMenuDelete")->property("enabled").toBool());
        QVERIFY(!menuItem("providerMenuCheck")->property("visible").toBool());
        QVERIFY(QMetaObject::invokeMethod(menuItem("providerMenuCopy"), "triggered"));
        QVERIFY(QMetaObject::invokeMethod(menu, "close"));
        QTRY_COMPARE(controller.providers().size(), 3);
        QTRY_VERIFY(!controller.busy() && !menu->property("visible").toBool());

        // Dragging a row's handle reorders the list in place.
        auto *dragFrom = findVisualItem(detail, "providerDragHandle-openai-copy");
        auto *dragTo = findVisualItem(detail, "providerDragHandle-openrouter");
        QVERIFY(dragFrom && dragTo);
        auto *dragArea = findVisualItem(detail, "providerDragArea-openai-copy");
        auto *destinationRow = findVisualItem(detail, "providerRow-openrouter");
        QVERIFY(dragArea && destinationRow);
        QTRY_VERIFY(window->property("canReorderProviders").toBool());
        QTRY_VERIFY(destinationRow->width() > 10 && dragFrom->width() > 0 &&
                    qAbs(destinationRow->mapRectToScene(destinationRow->boundingRect()).center().y() -
                         dragFrom->mapToScene(dragFrom->boundingRect().center()).y()) > 20);
        QTRY_VERIFY(revealForPointer(dragFrom) && revealForPointer(dragTo));
        const auto from = dragFrom->mapToScene(dragFrom->boundingRect().center()).toPoint();
        // The source slot and provider rows can move when the floating menu
        // closes and the layout polishes. Track the destination row, not its
        // old handle position, while the pointer stream is in progress.
        const auto target = [&] {
            const auto row = destinationRow->mapRectToScene(destinationRow->boundingRect());
            return QPoint(qBound(qCeil(row.left() + 1), from.x(), qFloor(row.right() - 1)), qRound(row.center().y()));
        };
        // The handle's mouse area is interactive even before the hover icon
        // is painted. The press assertion verifies the real drag owner.
        // Deliver a single pressed pointer stream to Qt Quick. Do not let the
        // runner's real desktop cursor or a synthetic-button timestamp enter it.
        auto pointer = [window](QEvent::Type type, const QPoint &pos, Qt::MouseButton button, Qt::MouseButtons buttons) {
            QMouseEvent event(type, pos, pos, window->mapToGlobal(pos), button, buttons, Qt::NoModifier);
            QCoreApplication::sendEvent(window, &event);
        };
        pointer(QEvent::MouseButtonPress, from, Qt::LeftButton, Qt::LeftButton);
        QTRY_COMPARE(window->property("draggedProviderId").toString(), QString("openai-copy"));
        auto *providerRows = findVisualItem(detail, "inlineProviderRows");
        QVERIFY(providerRows);
        for (int step = 1; step <= 12; ++step) {
            pointer(QEvent::MouseMove, from + (target() - from) * step / 12, Qt::NoButton, Qt::LeftButton);
            QCoreApplication::processEvents();
        }
        const auto to = target();
        const auto dragTarget = providerRows->property("dragTarget").toString();
        if (dragTarget != "openrouter") {
            qInfo() << "Provider drag" << from << to << window->size()
                    << "viewport" << pageFlick->mapRectToScene(pageFlick->boundingRect())
                    << "target" << destinationRow->mapRectToScene(destinationRow->boundingRect())
                    << "pressed" << dragArea->property("pressed") << "reordering" << dragArea->property("reordering")
                    << "pointer" << dragArea->property("mouseX") << dragArea->property("mouseY")
                    << "offset" << dragArea->property("offsetY") << "expected local" << dragArea->mapFromScene(to);
        }
        pointer(QEvent::MouseButtonRelease, to, Qt::LeftButton, Qt::NoButton);
        QCOMPARE(dragTarget, QString("openrouter"));
        QTRY_COMPARE(controller.providers().first().toMap().value("id").toString(), QString("openai-copy"));
        QTRY_VERIFY(!controller.busy());
        QTRY_COMPARE(window->property("draggedProviderId").toString(), QString());

        // A long catalog offers search; filtering blocks reordering, and leaving the Agent clears it.
        QVariantList many;
        for (int index = 0; index < 7; ++index)
            many.append(QVariantMap{{"id", QString("p%1").arg(index)}, {"name", QString("供应商 %1").arg(index)}, {"mode", "exclusive"}, {"enabled", index == 0}});
        controller.setProviders(many);
        auto *search = findVisualItem(detail, "providerSearch");
        QTRY_VERIFY(search->isVisible());
        screenshot("search");
        search->setProperty("text", "p3");
        QTRY_COMPARE(findVisualItem(detail, "agentProviderCount")->property("text").toString(), QString("1 / 7"));
        QVERIFY(!window->property("canReorderProviders").toBool());
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("pi")), Q_ARG(QVariant, 0)));
        QTRY_COMPARE(search->property("text").toString(), QString());
        QTRY_COMPARE(controller.providerKind(), QString("pi"));
        QTRY_VERIFY(!controller.busy());
        QVERIFY(!findVisualItem(detail, "codexProviderAccounts")->isVisible());

        // PROVIDER-NATIVE-01: the remaining Agents manage their own providers here too; a remote Agent's file is not this computer's.
        for (const auto &kind : {"opencode", "openclaw", "hermes", "kimiCode"}) {
            QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString(kind)), Q_ARG(QVariant, 0)));
            QTRY_COMPARE(controller.providerKind(), QString(kind));
            QTRY_VERIFY2(providerSection->isVisible() && controller.providers().size() == 3 && !controller.busy(), kind);
            QTRY_VERIFY(findVisualItem(detail, "providerEdit-overlay"));
            QVERIFY(!findVisualItem(detail, "providerEdit-overlay")->isEnabled());
            QVERIFY(findVisualItem(detail, "providerEdit-spare")->isEnabled());
            const bool spareDefault = std::any_of(controller.providers().cbegin(), controller.providers().cend(), [](const QVariant &row) {
                return row.toMap().value("id") == "spare" && row.toMap().value("globalDefault").toBool(); });
            const QString other = spareDefault ? "relay" : "spare";
            window->setProperty("previewProviderId", other);
            auto *setDefault = findVisualItem(detail, "providerSwitch-" + other);
            QTRY_VERIFY2(setDefault && setDefault->isVisible() && setDefault->isEnabled(), kind);
            QCOMPARE(setDefault->property("text").toString(), QString("设为默认"));
            screenshot(QString("native-") + kind);
            QVERIFY(QMetaObject::invokeMethod(setDefault, "clicked"));
            QTRY_VERIFY(std::any_of(controller.providers().cbegin(), controller.providers().cend(), [&other](const QVariant &row) {
                return row.toMap().value("id") == other && row.toMap().value("globalDefault").toBool(); }));
            QTRY_VERIFY(!controller.busy());
            auto *add = findVisualItem(detail, "addAgentProvider");
            QVERIFY(QMetaObject::invokeMethod(add, "clicked"));
            auto *nameField = window->findChild<QQuickItem *>("providerName");
            QTRY_VERIFY2(nameField && nameField->isVisible(), kind);
            QTRY_COMPARE(window->property("providerModels").toList().size(), 1);
            QTest::qWait(60);
            screenshot(QString("editor-") + kind);
            QVERIFY(QMetaObject::invokeMethod(window, "closeProviderEditor"));
            QTRY_VERIFY(!nameField->isVisible());
        }
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("openclaw")), Q_ARG(QVariant, 0)));
        controller.m_openClaw.insert("url", "wss:/" "/gateway.example.com"); emit controller.openClawChanged();
        QTRY_VERIFY(!providerSection->isVisible());
        controller.m_openClaw.insert("url", ""); emit controller.openClawChanged();
        QTRY_VERIFY(providerSection->isVisible());
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("pi")), Q_ARG(QVariant, 0)));
        QTRY_COMPARE(controller.providerKind(), QString("pi"));
        QTRY_VERIFY(!controller.busy());

        QJsonArray disabledAgents;
        for (const auto &agent : controller.agentEnablement().value("agents").toList()) {
            auto row = agent.toMap();
            if (row.value("kind").toString() == "dsh") row.insert("enabled", false);
            disabledAgents.append(QJsonObject::fromVariantMap(row));
        }
        controller.receiveLine({{"event", "agentEnablement"}, {"snapshot", QJsonObject{{"revision", 2}, {"agents", disabledAgents}}}});
        QVERIFY(QMetaObject::invokeMethod(window, "chooseAgent", Q_ARG(QVariant, QString("dsh")), Q_ARG(QVariant, 0)));
        QCOMPARE(detailTitle->property("text").toString(), QString("DeepSeek Web"));
        auto *inactiveState = findVisualItem(detail, "agentDetailInactiveState");
        auto *enableAction = findVisualItem(detail, "agentDetailEnable");
        QVERIFY(inactiveState && enableAction && inactiveState->isVisible() && enableAction->isVisible());
        QCOMPARE(enableAction->property("text").toString(), QString("启用 DeepSeek Web"));
        QCOMPARE(inactiveState->property("horizontalAlignment").toInt(), int(Qt::AlignHCenter));
        // Visibility changes immediately; the layout centers its new children
        // on the next polish. Check the same tolerance on settled geometry.
        const auto isCentered = [](QQuickItem *item) {
            const auto center = item->mapToItem(item->parentItem(), item->boundingRect().center());
            return item->width() > 0 && qAbs(center.x() - item->parentItem()->width() / 2) <= 0.5;
        };
        QTRY_VERIFY(isCentered(inactiveState));
        QTRY_VERIFY(isCentered(enableAction));
        QVERIFY(QAccessible::queryAccessibleInterface(enableAction));
        const auto inactiveScreenshot = qEnvironmentVariable("ORBIS_AGENT_INACTIVE_SCREENSHOT");
        if (!inactiveScreenshot.isEmpty()) QVERIFY(window->grabWindow().save(inactiveScreenshot));

        // The switch animation must progress over rendered frames while its asynchronous Host write is pending.
        auto *movingKnob = findVisualItem(detailLatch, "agentLatchMovingKnob");
        QVERIFY(movingKnob);
        engine.rootContext()->setContextProperty("orbisMotionEnabled", true);
        QSignalSpy rendered(window, &QQuickWindow::afterRendering);
        const qreal initialX = movingKnob->x();
        // Keep the receipt pending until movement and multiple frames are observed.
        QFile holdWrite(root.filePath("hold-agent-write"));
        QVERIFY(holdWrite.open(QIODevice::WriteOnly));
        holdWrite.close();
        QElapsedTimer pendingFrameWindow;
        pendingFrameWindow.start();
        QVERIFY(window->property("canEditAgent").toBool());
        QVERIFY(QMetaObject::invokeMethod(window, "flipAgent", Q_ARG(QVariant, QString("dsh"))));
        QTRY_VERIFY_WITH_TIMEOUT(movingKnob->x() > initialX + 1 && rendered.count() > 2, 2000);
        QVERIFY(movingKnob->x() < 43);
        qInfo() << "Agent-page switch during pending write:" << rendered.count()
                << "afterRendering frames in" << pendingFrameWindow.elapsed() << "ms; knob moved from"
                << initialX << "to" << movingKnob->x();
        QVERIFY(holdWrite.remove());
        QTRY_VERIFY_WITH_TIMEOUT(movingKnob->x() > 42, 2000);
        auto dshEnabled = [&controller] {
            const auto finalAgents = controller.agentEnablement().value("agents").toList();
            return std::any_of(finalAgents.cbegin(), finalAgents.cend(), [](const QVariant &agent) {
                const auto row = agent.toMap();
                return row.value("kind").toString() == "dsh" && row.value("enabled").toBool();
            });
        };
        QTRY_VERIFY_WITH_TIMEOUT(dshEnabled(), 2000);

        controller.shutdown();
    }
    void runningSessionTitleElidesWithoutMovingDot_data() {
        QTest::addColumn<int>("windowWidth");
        QTest::newRow("compact") << 1020;
        QTest::newRow("default") << 1180;
    }

    // HOST-STATUS-ALIGN-01: a long running-session title must elide, not push its dot between lines.
    void runningSessionTitleElidesWithoutMovingDot() {
        QFETCH(int, windowWidth);
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        QDir().mkpath(dataDir);
        {
            QSettings appearance(dataDir + "/appearance.ini", QSettings::IniFormat);
            appearance.beginGroup("Appearance");
            appearance.setValue("material", "mist");
            appearance.setValue("mode", "light");
        }
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";

        QQmlApplicationEngine engine;
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(dataDir + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(windowWidth, 900);
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY(controller.bridgeReady() && !controller.agents().isEmpty() &&
                    controller.activeAgentSessions().contains("codexDesktop"));
        auto *content = window->contentItem();
        const auto aligned = [](QQuickItem *row, const QString &textName) {
            auto *dot = findVisualItem(row, "statusDotInk");
            auto *text = findVisualItem(row, textName);
            return row && row->isVisible() && dot && text && text->height() > 0 &&
                   text->property("lineCount").toInt() == 1 &&
                   qAbs(dot->mapToScene(dot->boundingRect().center()).y() -
                        text->mapToScene(text->boundingRect().center()).y()) <= 0.5;
        };
        QTRY_VERIFY(aligned(findVisualItem(content, "hostConnectionStatus"), "statusText"));
        QTRY_VERIFY(aligned(findVisualItem(content, "overviewDeviceStatus"), "statusText"));

        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("codexDesktop"))));
        QTRY_COMPARE(window->property("page").toInt(), 2);
        QQuickItem *shortRow = nullptr;
        QQuickItem *longRow = nullptr;
        QTRY_VERIFY((shortRow = findVisualItem(content, "agentRunningSession-0")) && shortRow->isVisible() &&
                    (longRow = findVisualItem(content, "agentRunningSession-1")) && longRow->isVisible());
        QTRY_VERIFY(aligned(shortRow, "statusText") && aligned(longRow, "statusText"));
        QCOMPARE(shortRow->height(), longRow->height());
        QVERIFY(!shortRow->property("statusTruncated").toBool());
        auto *longText = findVisualItem(longRow, "statusText");
        QVERIFY(longText);
        QTRY_VERIFY2(longRow->property("statusTruncated").toBool(),
                     qPrintable(QString("long row %1, label %2, implicit %3, content %4")
                                    .arg(longRow->width()).arg(longText->width()).arg(longText->implicitWidth())
                                    .arg(longText->property("contentWidth").toReal())));
        QVERIFY(longRow->property("text").toString().endsWith("deliberately long session title"));

        const auto screenshotBase = qEnvironmentVariable("ORBIS_HOST_STATUS_ALIGNMENT_SCREENSHOT");
        if (!screenshotBase.isEmpty()) {
            QVERIFY(window->grabWindow().save(QString("%1-%2.png").arg(screenshotBase).arg(windowWidth)));
        }

        // HOST-RUNNING-01: every agent uses the same state, count and session pane, even
        // for a native-only running session with no mobile runtime. Idle and paused hide it.
        QJsonObject running;
        const QStringList kinds{"pi", "codex", "codexDesktop", "claude", "dsh", "dshDesktop", "kimiCode", "opencode", "hermes", "openclaw"};
        controller.m_openClaw.insert("url", "ws://127.0.0.1:18789");
        for (const auto &kind : kinds)
            running.insert(kind, QJsonObject{{"total", 1}, {"sessions", QJsonArray{kind + " test turn"}}});
        controller.receiveLine({{"event", "status"}, {"activeAgentSessions", running}});
        auto *pane = findVisualItem(content, "agentRunningSessions");
        auto *detailState = findVisualItem(content, "agentDetailState");
        QVERIFY(pane && detailState);
        for (const auto &kind : kinds) {
            QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, kind)));
            auto *rail = findVisualItem(content, "agent-rail-" + kind);
            QVERIFY(rail);
            QTRY_VERIFY(pane->isVisible());
            QCOMPARE(detailState->property("text").toString(), QString("已连接，1 个运行中"));
            QCOMPARE(rail->property("subText").toString(), detailState->property("text").toString());
            auto *session = findVisualItem(pane, "agentRunningSession-0");
            QVERIFY(session);
            QCOMPARE(session->property("text").toString(), kind + " test turn");
        }
        controller.receiveLine({{"event", "status"}, {"activeAgentSessions", QJsonObject{}}});
        QVERIFY(!pane->isVisible());
        controller.receiveLine({{"event", "status"}, {"activeAgentSessions", running}});
        QVERIFY(pane->isVisible());
        controller.receiveLine({{"event", "state"}, {"state", "reconnecting"}});
        QVERIFY(!pane->isVisible());
        controller.receiveLine({{"event", "state"}, {"state", "connected"}});
        QVERIFY(!pane->isVisible()); // A state event alone cannot revive stale running facts.
        controller.receiveLine({{"event", "status"}, {"activeAgentSessions", running}});
        QVERIFY(pane->isVisible());

        // HOST-DESKTOP-STATUS-01: overview routes Codex details to Agent; both desktop integrations are described there, not in diagnostics.
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("codexDesktop"))));
        auto *codexIntegrationStatus = findVisualItem(content, "codexDesktopIntegrationStatus");
        QTRY_VERIFY(codexIntegrationStatus && codexIntegrationStatus->isVisible());
        QCOMPARE(codexIntegrationStatus->property("text").toString(), QString("已接入"));
        auto *codexIntegrationReason = findVisualItem(content, "codexDesktopIntegrationReason");
        QVERIFY(codexIntegrationReason);
        QVERIFY(!codexIntegrationReason->isVisible());

        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("dshDesktop"))));
        auto *dshIntegrationStatus = findVisualItem(content, "dshDesktopIntegrationStatus");
        auto *dshIntegrationReason = findVisualItem(content, "dshDesktopIntegrationReason");
        QTRY_VERIFY(dshIntegrationStatus && dshIntegrationStatus->isVisible());
        QCOMPARE(dshIntegrationStatus->property("text").toString(), QString("已接入"));
        QTRY_VERIFY(dshIntegrationReason && dshIntegrationReason->isVisible());
        QCOMPARE(dshIntegrationReason->property("text").toString(), QString("已接入 DeepSeek Desktop 0.2.2-rc.2"));

        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 4)));
        QVERIFY(!findVisualItem(content, "codexDesktopAttach"));
        QVERIFY(!findVisualItem(content, "dshDesktopAttach"));
        controller.shutdown();
    }

    void gatewayConnectionModeIsExclusiveAndAppliesExplicitly_data() {
        QTest::addColumn<bool>("hermes");
        QTest::newRow("Hermes") << true;
        QTest::newRow("OpenClaw") << false;
    }

    // HOST-GATEWAY-MODE-01: click and keyboard selection edit one draft, not two connections.
    void gatewayConnectionModeIsExclusiveAndAppliesExplicitly() {
        QFETCH(bool, hermes);
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        QDir().mkpath(dataDir);
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";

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
        QTRY_VERIFY(controller.bridgeReady() && !controller.busy() && !controller.agents().isEmpty());
        const QString localUrl = "ws://127.0.0.1:18789";
        const QString remoteTarget = hermes ? "ssh.example.test" : "wss://gateway.example.test";
        if (!hermes) {
            controller.m_openClaw.insert("url", localUrl);
            emit controller.openClawChanged();
        }
        const QString kind = hermes ? "hermes" : "openclaw";
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, kind)));
        // Selecting this Agent starts a deferred provider read. Its busy state
        // disables the mode controls and may resize the connection card.
        QTRY_VERIFY(controller.providerKind() == kind && !controller.busy());

        const QString pickerName = hermes ? "hermesMode" : "openClawMode";
        auto *picker = findVisualItem(window->contentItem(), pickerName);
        auto *local = findVisualItem(picker, pickerName + "-0");
        auto *remote = findVisualItem(picker, pickerName + "-1");
        auto *remoteField = findVisualItem(window->contentItem(), hermes ? "hermesSshHost" : "openClawUrl");
        auto *apply = findVisualItem(window->contentItem(), hermes ? "applyHermesRemote" : "applyOpenClaw");
        QVERIFY(picker && local && remote && remoteField && apply);
        QTRY_VERIFY(local->isVisible() && local->isEnabled() && local->property("checked").toBool());
        auto *remoteAccess = QAccessible::queryAccessibleInterface(remote);
        QVERIFY(remoteAccess);
        QCOMPARE(remoteAccess->role(), QAccessible::RadioButton);
        QVERIFY(!remote->property("checked").toBool() && !remoteField->isVisible() && !apply->isEnabled());
        auto click = [window](QQuickItem *item) {
            // Changing modes reveals fields and can reposition the controls on
            // the next layout pass. Let that frame settle before hit-testing.
            QSignalSpy frame(window, &QQuickWindow::afterRendering);
            window->update();
            QTRY_VERIFY(frame.count() > 0);
            QTRY_VERIFY(revealForPointer(item));
            QSignalSpy clicks(item, SIGNAL(clicked()));
            QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, item->mapToScene(item->boundingRect().center()).toPoint());
            QTRY_COMPARE(clicks.count(), 1);
        };
        auto savedTarget = [&controller, hermes] {
            return hermes ? controller.hermesRemote().value("host").toString()
                          : controller.openClaw().value("url").toString();
        };

        click(remote);
        QTRY_VERIFY(remote->property("checked").toBool() && remoteField->isVisible());
        QVERIFY(!local->property("checked").toBool());
        click(remote); // Clicking the selected radio cannot deselect both modes.
        QVERIFY(remote->property("checked").toBool() && !local->property("checked").toBool());
        QVERIFY(!apply->isEnabled()); // No remote target yet.
        QVERIFY(remoteField->setProperty("text", remoteTarget));
        QTRY_VERIFY(apply->isEnabled());
        QCOMPARE(savedTarget(), hermes ? QString() : localUrl);
        if (hermes) {
            auto *state = findVisualItem(window->contentItem(), "hermesConnectionState");
            QVERIFY(state);
            QCOMPARE(state->property("text").toString(), QString("当前：本机"));
        }
        const auto screenshotBase = qEnvironmentVariable("ORBIS_GATEWAY_MODE_SCREENSHOT");
        if (!screenshotBase.isEmpty()) {
            QVERIFY(window->grabWindow().save(screenshotBase + (hermes ? "-hermes.png" : "-openclaw.png")));
        }

        click(apply);
        QTRY_COMPARE(savedTarget(), remoteTarget);
        QTRY_VERIFY(!controller.busy() && local->isEnabled() && !apply->isEnabled());
        QVERIFY(remote->property("checked").toBool() && !local->property("checked").toBool());
        local->forceActiveFocus(Qt::TabFocusReason);
        QTest::keyClick(window, Qt::Key_Space);
        QTRY_VERIFY(local->property("checked").toBool() && !remoteField->isVisible());
        QVERIFY(!remote->property("checked").toBool() && apply->isEnabled());
        QCOMPARE(savedTarget(), remoteTarget);
        click(apply);
        QTRY_COMPARE(savedTarget(), hermes ? QString() : localUrl);
        QTRY_VERIFY(!controller.busy() && local->isEnabled() && !apply->isEnabled());
        QVERIFY(local->property("checked").toBool() && !remote->property("checked").toBool());
        if (hermes) {
            controller.m_hermesRemote.insert("source", "environment");
            controller.m_hermesRemote.insert("host", remoteTarget);
            emit controller.hermesRemoteChanged();
        } else {
            controller.m_openClaw.insert("source", "environment");
            controller.m_openClaw.insert("url", remoteTarget);
            emit controller.openClawChanged();
        }
        QTRY_VERIFY(remote->property("checked").toBool() && !local->property("checked").toBool());
        QVERIFY(!remote->isEnabled() && !local->isEnabled() && !apply->isVisible());
        controller.shutdown();
    }

    void resourceManagerPageRendersSnapshotAndTabs() {
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        QDir().mkpath(dataDir);
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";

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
        window->resize(1220, 960);
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 10000);

        // Extensions is a subpage under Agent; page-button-6 is removed from the sidebar,
        // and page 6 is reached via Agent's "Skill 与 MCP" button and returns via "返回 Agent".
        QVERIFY(findVisualItem(window->contentItem(), "page-button-6") == nullptr);
        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 2)));
        auto *extShortcut = findVisualItem(window->contentItem(), "openExtensionsShortcut");
        QVERIFY(extShortcut && extShortcut->isVisible() && extShortcut->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(extShortcut, "clicked"));
        QCOMPARE(window->property("page").toInt(), 6);
        auto *agentSidebarButton = findVisualItem(window->contentItem(), "page-button-2");
        QVERIFY(agentSidebarButton && agentSidebarButton->property("navSelected").toBool());
        auto *extBackBtn = findVisualItem(window->contentItem(), "extensionsBackToAgent");
        QTRY_VERIFY(extBackBtn && extBackBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(extBackBtn, "clicked"));
        QCOMPARE(window->property("page").toInt(), 2);

        // Resource Manager is fused into Overview; page-button-5 is removed from the sidebar,
        // and page 5 is reached via Overview's "进程明细" button (or tray menu).
        QVERIFY(findVisualItem(window->contentItem(), "page-button-5") == nullptr);
        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 0)));
        auto *overviewResStrip = findVisualItem(window->contentItem(), "overviewResourceStrip");
        auto *overviewResBtn = findVisualItem(window->contentItem(), "overviewResourceDetailsButton");
        QTRY_VERIFY(overviewResStrip && overviewResStrip->isVisible() && overviewResBtn && overviewResBtn->isVisible());

        const QString snapPath = qEnvironmentVariable("ORBIS_RESOURCE_MANAGER_SNAPSHOT_FILE");
        if (!snapPath.isEmpty()) {
            QFile snapFile(snapPath);
            QVERIFY(snapFile.open(QIODevice::ReadOnly));
            const auto doc = QJsonDocument::fromJson(snapFile.readAll());
            QVERIFY(doc.isObject());
            controller.m_resourceSnapshot = doc.object().toVariantMap();
        } else {
            QVariantMap ownerSplit{{"hostBytes", 134217728LL}, {"agentBytes", 268435456LL}, {"terminalBytes", 67108864LL}};
            QVariantMap summary{
                {"metricKind", "footprint"},
                {"trackedBytes", 469762048LL},
                {"totalBytes", 17179869184LL},
                {"availableBytes", 8589934592LL},
                {"usedBytes", 8589934592LL},
                {"usedRatio", 0.5},
                {"cpuCores", 8},
                {"totalCpuPercent", 14.2},
                {"ownerSplit", ownerSplit},
            };
            QVariantMap coreSlice{{"pid", 200}, {"pidCount", 1}, {"cpuPercent", 1.5}, {"memoryBytes", 100000000LL}};
            QVariantMap helperSlice{{"pidCount", 1}, {"cpuPercent", 0.5}, {"memoryBytes", 34217728LL}};
            QVariantMap totalSlice{{"pidCount", 2}, {"cpuPercent", 2.0}, {"memoryBytes", 134217728LL}};
            QVariantMap hostSelf{{"total", totalSlice}, {"history", QVariantList{120000000LL, 134217728LL}}, {"core", coreSlice}, {"helpers", helperSlice}};
            QVariantMap sessionItem{
                {"id", "session:pi-1"}, {"runtimeId", "pi-1"}, {"sessionId", "s-1"}, {"agentKind", "pi"},
                {"title", "Resource Manager"}, {"cwd", "/Users/dev/Orbis"}, {"status", "running"},
                {"pid", 301}, {"pidCount", 1}, {"cpuPercent", 10.4}, {"memoryBytes", 268435456LL},
                {"canTerminate", true}, {"terminateMode", "process"},
            };
            QVariantMap workspace{
                {"id", "/Users/dev/Orbis"}, {"cwd", "/Users/dev/Orbis"}, {"name", "Orbis"},
                {"isUnattributed", false}, {"cpuPercent", 10.4}, {"memoryBytes", 268435456LL},
                {"history", QVariantList{250000000LL, 268435456LL}}, {"sessions", QVariantList{sessionItem}},
                {"processes", QVariantList{}},
            };
            QVariantMap procItem{
                {"id", "proc:401"}, {"pid", 401}, {"pidCount", 1}, {"label", "orphan-node"},
                {"command", "node worker.js"}, {"kind", "orphan"}, {"isOrphan", true},
                {"cpuPercent", 1.8}, {"memoryBytes", 67108864LL}, {"canTerminate", true},
            };
            QVariantMap piAgentGroup{
                {"id", "agent:pi"}, {"agentKind", "pi"}, {"label", "Pi"}, {"isTerminalGroup", false},
                {"cpuPercent", 10.4}, {"memoryBytes", 268435456LL},
                {"history", QVariantList{250000000LL, 268435456LL}},
                {"services", QVariantList{}}, {"sessions", QVariantList{sessionItem}}, {"processes", QVariantList{}},
            };
            controller.m_resourceSnapshot = QVariantMap{
                {"timestamp", 1700000000000LL}, {"platform", "darwin"}, {"summary", summary},
                {"hostSelf", hostSelf}, {"workspaces", QVariantList{workspace}},
                {"sharedServices", QVariantList{}}, {"agents", QVariantList{piAgentGroup}},
                {"processes", QVariantList{procItem}}, {"orphanCount", 1},
            };
        }
        emit controller.resourcesChanged();
        QCoreApplication::processEvents();

        auto *overviewResMem = findVisualItem(overviewResStrip, "overviewResourceMemory");
        QTRY_VERIFY(overviewResMem && overviewResMem->isVisible() && !overviewResMem->property("text").toString().isEmpty());
        if (snapPath.isEmpty()) {
            auto *piResChip = findVisualItem(window->contentItem(), "overviewAgentResource-pi");
            auto *piResDrawer = findVisualItem(window->contentItem(), "overviewAgentResourceDrawer-pi");
            QTRY_VERIFY(piResChip && piResChip->isVisible() && piResDrawer && !piResDrawer->isVisible());
            QVERIFY(QMetaObject::invokeMethod(piResChip, "clicked"));
            QTRY_VERIFY(piResDrawer->isVisible());
            QVERIFY(QMetaObject::invokeMethod(piResChip, "clicked"));
            QTRY_VERIFY(!piResDrawer->isVisible());
        }

        // Clicking "进程明细" drills down to page 5, which offers "返回概览".
        QVERIFY(QMetaObject::invokeMethod(overviewResBtn, "clicked"));
        QCOMPARE(window->property("page").toInt(), 5);
        auto *backBtn = findVisualItem(window->contentItem(), "resourceBackToOverview");
        QTRY_VERIFY(backBtn && backBtn->isVisible());
        auto *resourceView = findVisualItem(window->contentItem(), "resourceManagerView");
        QTRY_VERIFY(resourceView && resourceView->isVisible());
        QCOMPARE(resourceView->property("hasSnapshot").toBool(), true);
        QVERIFY(resourceView->property("orphanCount").toInt() >= 1);

        QVariant badgeOut;
        QVERIFY(QMetaObject::invokeMethod(resourceView, "groupFallbackBadge",
                                          Q_RETURN_ARG(QVariant, badgeOut),
                                          Q_ARG(QVariant, (QVariantMap{{"locality", "local"}}))));
        QCOMPARE(badgeOut.toString(), QString("本机"));
        QVERIFY(QMetaObject::invokeMethod(resourceView, "groupFallbackBadge",
                                          Q_RETURN_ARG(QVariant, badgeOut),
                                          Q_ARG(QVariant, (QVariantMap{{"locality", "local"}, {"services", QVariantList{QVariantMap{{"status", "attached"}}}}}))));
        QCOMPARE(badgeOut.toString(), QString("桌面托管"));
        QVERIFY(QMetaObject::invokeMethod(resourceView, "groupFallbackBadge",
                                          Q_RETURN_ARG(QVariant, badgeOut),
                                          Q_ARG(QVariant, (QVariantMap{{"locality", "local"}, {"services", QVariantList{QVariantMap{{"status", "starting"}}}}}))));
        QCOMPARE(badgeOut.toString(), QString("启动中"));
        QVERIFY(QMetaObject::invokeMethod(resourceView, "groupFallbackBadge",
                                          Q_RETURN_ARG(QVariant, badgeOut),
                                          Q_ARG(QVariant, (QVariantMap{{"locality", "remote"}}))));
        QCOMPARE(badgeOut.toString(), QString("远程"));

        // Empty {} bridge responses must not overwrite an existing valid resourceSnapshot.
        controller.refreshResources(true);
        QTRY_VERIFY(!controller.resourcesLoading());
        QCOMPARE(resourceView->property("hasSnapshot").toBool(), true);

        const QString screenshotDir = qEnvironmentVariable("ORBIS_RESOURCE_MANAGER_SCREENSHOT_DIR");
        if (!screenshotDir.isEmpty()) {
            QDir().mkpath(screenshotDir);
            QVERIFY(resourceView->setProperty("hostExpanded", true));
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/1-resources-light.png"));
        }

        QVERIFY(resourceView->setProperty("activeTab", "processes"));
        const auto procs = controller.m_resourceSnapshot.value("processes").toList();
        if (procs.size() >= 2) {
            QVariantMap sel;
            sel.insert(procs[0].toMap().value("id").toString(), true);
            sel.insert(procs[1].toMap().value("id").toString(), true);
            QVERIFY(resourceView->setProperty("selectedTargetIds", sel));
        }
        QCoreApplication::processEvents();
        QCOMPARE(resourceView->property("activeTab").toString(), QString("processes"));
        if (!screenshotDir.isEmpty()) {
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/2-processes-multiselect.png"));
        }

        auto *confirmPopup = resourceView->findChild<QObject *>("resourceConfirmPopup");
        QVERIFY(confirmPopup);
        QCOMPARE(confirmPopup->property("visible").toBool(), false);
        QVERIFY(QMetaObject::invokeMethod(
            resourceView, "askConfirm",
            Q_ARG(QVariant, QString("清理孤儿进程？")),
            Q_ARG(QVariant, QString("这些进程不再关联活跃会话，结束后不会删除历史会话记录。")),
            Q_ARG(QVariant, (QVariantMap{{"kind", "cleanup_orphans"}})),
            Q_ARG(QVariant, true)));
        QCoreApplication::processEvents();
        QCOMPARE(confirmPopup->property("visible").toBool(), true);
        if (!screenshotDir.isEmpty()) {
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/3-confirm-dialog.png"));
        }

        // Clearing confirmDialogState to QVariant() / undefined must immediately close confirmPopup.
        QVERIFY(resourceView->setProperty("confirmDialogState", QVariant()));
        QCoreApplication::processEvents();
        QCOMPARE(confirmPopup->property("visible").toBool(), false);

        if (!screenshotDir.isEmpty()) {
            QVERIFY(resourceView->setProperty("activeTab", "resources"));
            if (auto *themeObj = engine.singletonInstance<QObject *>("Orbis.Host", "Theme")) {
                if (auto *prefs = themeObj->property("preferences").value<QObject *>()) {
                    prefs->setProperty("mode", "dark");
                }
            }
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/4-resources-dark.png"));
        }

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }

    void extensionsPaneHidesBuiltinsByDefaultAndTogglesVisibility() {
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        QDir().mkpath(dataDir);
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";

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
        window->resize(1220, 920);
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 10000);

        QJsonArray mcpServers{
            QJsonObject{
                {"id", "github"},
                {"name", "GitHub MCP"},
                {"transport", "stdio"},
                {"endpointSummary", "npx -y @modelcontextprotocol/server-github"},
                {"envKeys", QJsonArray{"GITHUB_PERSONAL_ACCESS_TOKEN"}},
                {"headerKeys", QJsonArray{}},
                {"description", "仓库与 Issue 检索"},
                {"source", "cc-switch"},
                {"origin", "user"},
                {"updatedAt", 1},
                {"targets", QJsonArray{QJsonObject{{"target", "claude"}, {"enabled", true}, {"state", "synced"}},
                                       QJsonObject{{"target", "codex"}, {"enabled", true}, {"state", "drifted"}}}},
            },
            QJsonObject{
                {"id", "node_repl"},
                {"name", "Codex Node REPL"},
                {"transport", "stdio"},
                {"endpointSummary", "node_repl"},
                {"envKeys", QJsonArray{}},
                {"headerKeys", QJsonArray{}},
                {"description", "Codex 桌面端内置运行时桥接"},
                {"source", "cc-switch"},
                {"origin", "builtin"},
                {"updatedAt", 1},
                {"targets", QJsonArray{QJsonObject{{"target", "codex"}, {"enabled", true}, {"state", "drifted"}}}},
            },
        };
        QJsonArray skills{
            QJsonObject{
                {"id", "orbis-release"},
                {"directory", "orbis-release"},
                {"name", "Orbis Release"},
                {"description", "整理客户端发版与合规构建"},
                {"contentHash", "abc"},
                {"source", "native-import"},
                {"origin", "user"},
                {"installedAt", 1},
                {"updatedAt", 1},
                {"targets", QJsonArray{QJsonObject{{"target", "claude"}, {"enabled", true}, {"state", "synced"}}}},
            },
        };
        QJsonArray unmanaged{
            QJsonObject{{"kind", "skill"}, {"target", "openclaw"}, {"id", "browser-helper"}, {"name", "Browser Helper"}, {"origin", "user"}, {"description", "OpenClaw 原生目录扩展"}},
            QJsonObject{{"kind", "skill"}, {"target", "codex"}, {"id", "skill-creator"}, {"name", "Skill Creator"}, {"origin", "builtin"}, {"description", "Codex 系统内置技能"}},
        };
        QJsonObject snapshot{
            {"revision", 3},
            {"skillDeployMode", "auto"},
            {"targets", QJsonArray{}},
            {"mcpServers", mcpServers},
            {"skills", skills},
            {"unmanaged", unmanaged},
        };

        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 6)));
        auto *extPane = findVisualItem(window->contentItem(), "extensionsPane");
        QTRY_VERIFY(extPane && extPane->isVisible());

        // Inject snapshot AFTER selectPage(6) since loadExtensions() returns {} in fixture bridge (which has revision -1 so revision 3 wins).
        controller.applyAgentExtensions(snapshot);
        QCoreApplication::processEvents();

        // Default: showBuiltin == false -> only user third-party items visible, driftedCount == 1 (excludes builtin node_repl)
        QCOMPARE(extPane->property("showBuiltin").toBool(), false);
        QCOMPARE(extPane->property("driftedCount").toInt(), 1);
        QCOMPARE(extPane->property("builtinTotalCount").toInt(), 2);
        QVERIFY(findVisualItem(extPane, "mcpCard-github") != nullptr);
        QVERIFY(findVisualItem(extPane, "mcpCard-node_repl") == nullptr);
        QVERIFY(findTextLabel(extPane, "第三方导入") != nullptr);
        QVERIFY(findTextLabel(extPane, "Agent 自带") == nullptr);

        auto *toggleBuiltin = findVisualItem(extPane, "toggleBuiltinBtn");
        QVERIFY(toggleBuiltin && toggleBuiltin->isVisible());
        QCOMPARE(toggleBuiltin->property("text").toString(), QString("显示自带（2）"));

        const QString screenshotDir = qEnvironmentVariable("ORBIS_EXTENSIONS_SCREENSHOT_DIR");
        if (!screenshotDir.isEmpty()) {
            QDir().mkpath(screenshotDir);
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-extensions-default-light.png"));
        }

        // Toggle built-ins ON -> node_repl card appears with "Agent 自带" and "移出台账"
        QVERIFY(QMetaObject::invokeMethod(toggleBuiltin, "clicked"));
        QCoreApplication::processEvents();
        QCOMPARE(extPane->property("showBuiltin").toBool(), true);
        QTRY_VERIFY(findVisualItem(extPane, "mcpCard-node_repl") != nullptr);
        QVERIFY(findTextLabel(extPane, "Agent 自带") != nullptr);
        auto *removeBtn = findVisualItem(extPane, "deleteMcpBtn-node_repl");
        QVERIFY(removeBtn && removeBtn->isVisible());
        QCOMPARE(removeBtn->property("text").toString(), QString("移出台账"));

        if (!screenshotDir.isEmpty()) {
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-extensions-with-builtin-light.png"));
            if (auto *themeObj = engine.singletonInstance<QObject *>("Orbis.Host", "Theme")) {
                if (auto *prefs = themeObj->property("preferences").value<QObject *>()) {
                    prefs->setProperty("mode", "dark");
                }
            }
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-extensions-with-builtin-dark.png"));
        }

        // Toggle built-ins OFF -> node_repl disappears again
        QVERIFY(QMetaObject::invokeMethod(toggleBuiltin, "clicked"));
        QCoreApplication::processEvents();
        QCOMPARE(extPane->property("showBuiltin").toBool(), false);
        QTRY_VERIFY(findVisualItem(extPane, "mcpCard-node_repl") == nullptr);

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }

    void extensionsPaneInspectorMoreMenuAndMatrixToggle() {
        QVERIFY(!QStandardPaths::findExecutable("node").isEmpty());
        QTemporaryDir root;
        QVERIFY(root.isValid());
        writeFixtureBridge(root.path());
        const QString dataDir = root.filePath("desktop");
        QDir().mkpath(dataDir);
        HostController controller(root.path(), dataDir, root.filePath("state"), dataDir, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";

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
        window->resize(1220, 920);
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 10000);

        QJsonArray mcpServers{
            QJsonObject{
                {"id", "github"},
                {"name", "GitHub MCP"},
                {"transport", "stdio"},
                {"endpointSummary", "npx -y @modelcontextprotocol/server-github"},
                {"envKeys", QJsonArray{"GITHUB_PERSONAL_ACCESS_TOKEN"}},
                {"headerKeys", QJsonArray{}},
                {"description", "仓库与 Issue 检索"},
                {"source", "cc-switch"},
                {"origin", "user"},
                {"updatedAt", 1},
                {"targets", QJsonArray{QJsonObject{{"target", "claude"}, {"enabled", true}, {"state", "synced"}}}},
            },
            QJsonObject{
                {"id", "context7"},
                {"name", "Context7 MCP"},
                {"transport", "http"},
                {"endpointSummary", "https://mcp.context7.com/mcp"},
                {"envKeys", QJsonArray{}},
                {"headerKeys", QJsonArray{"Authorization"}},
                {"description", "最新文档实时查询"},
                {"source", "manual"},
                {"origin", "user"},
                {"updatedAt", 2},
                {"targets", QJsonArray{QJsonObject{{"target", "codex"}, {"enabled", true}, {"state", "synced"}}}},
            },
        };
        QJsonArray skills{
            QJsonObject{
                {"id", "orbis-release"},
                {"directory", "orbis-release"},
                {"name", "Orbis Release"},
                {"description", "整理客户端发版与合规构建"},
                {"contentHash", "abc"},
                {"source", "native-import"},
                {"origin", "user"},
                {"installedAt", 1},
                {"updatedAt", 1},
                {"targets", QJsonArray{
                    QJsonObject{{"target", "claude"}, {"enabled", true}, {"state", "synced"}},
                    QJsonObject{{"target", "bot:default"}, {"enabled", true}, {"state", "synced"}},
                    QJsonObject{{"target", "bot:frontend"}, {"enabled", false}, {"state", "disabled"}},
                }},
            },
            QJsonObject{
                {"id", "pdf-export"},
                {"directory", "pdf-export"},
                {"name", "PDF Export"},
                {"description", "导出格式化 PDF 文档"},
                {"contentHash", "def"},
                {"source", "manual"},
                {"origin", "user"},
                {"installedAt", 2},
                {"updatedAt", 2},
                {"targets", QJsonArray{
                    QJsonObject{{"target", "pi"}, {"enabled", true}, {"state", "synced"}},
                    QJsonObject{{"target", "bot:default"}, {"enabled", false}, {"state", "disabled"}},
                    QJsonObject{{"target", "bot:frontend"}, {"enabled", false}, {"state", "disabled"}},
                }},
            },
        };
        QJsonArray botTargets{
            QJsonObject{
                {"target", "bot:default"},
                {"botId", "default"},
                {"name", "Orbis Bot"},
                {"avatarId", "mochi"},
                {"specialty", "全部工作区"},
                {"isDefault", true},
                {"enabled", true},
                {"skillReloadEffect", "immediate"},
            },
            QJsonObject{
                {"target", "bot:frontend"},
                {"botId", "frontend"},
                {"name", "前端 Bot"},
                {"avatarId", "pixel"},
                {"specialty", "web-app"},
                {"isDefault", false},
                {"enabled", true},
                {"skillReloadEffect", "immediate"},
            },
        };
        QJsonArray unmanaged{
            QJsonObject{
                {"kind", "skill"},
                {"target", "bot:default"},
                {"id", "skill-creator"},
                {"name", "skill-creator"},
                {"origin", "builtin"},
                {"description", "创建、编写或迭代当前 Bot 专属 Skill"},
            },
        };
        QJsonObject snapshot{
            {"revision", 5},
            {"skillDeployMode", "auto"},
            {"targets", QJsonArray{}},
            {"botTargets", botTargets},
            {"mcpServers", mcpServers},
            {"skills", skills},
            {"unmanaged", unmanaged},
        };

        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 6)));
        auto *extPane = findVisualItem(window->contentItem(), "extensionsPane");
        QTRY_VERIFY(extPane && extPane->isVisible());
        controller.applyAgentExtensions(snapshot);
        QCoreApplication::processEvents();

        // 1. Right inspector defaults to first MCP item and switches when clicking another row.
        auto *mcpInspector = findVisualItem(extPane, "mcpInspector");
        QVERIFY(mcpInspector && mcpInspector->isVisible());
        QVERIFY(findTextLabel(mcpInspector, "GitHub MCP") != nullptr);

        auto *context7Row = findVisualItem(extPane, "mcpCard-context7");
        QVERIFY(context7Row && context7Row->isVisible());
        QTRY_VERIFY(context7Row->width() > 40 && context7Row->height() > 20);
        QVERIFY(revealForPointer(context7Row));
        const QPoint context7Click(qRound(context7Row->mapToScene(QPointF(24, context7Row->height() / 2)).x()),
                                   qRound(context7Row->mapToScene(QPointF(24, context7Row->height() / 2)).y()));
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, context7Click);
        QTRY_COMPARE(extPane->property("selectedMcpId").toString(), QString("context7"));
        QVERIFY(findTextLabel(mcpInspector, "Context7 MCP") != nullptr);
        QVERIFY(findTextLabel(mcpInspector, "https://mcp.context7.com/mcp") != nullptr);

        // 2. Clicking a matrix cell toggles that (item, target) in place and selects the row.
        auto *githubPiCell = findVisualItem(extPane, "mcpCell-github-pi");
        QVERIFY(githubPiCell && githubPiCell->isVisible() && githubPiCell->isEnabled());
        const int mcpToggleReqId = controller.m_nextId;
        QVERIFY(QMetaObject::invokeMethod(githubPiCell, "clicked"));
        QCOMPARE(extPane->property("selectedMcpId").toString(), QString("github"));
        QCOMPARE(controller.m_methods.value(mcpToggleReqId), QString("extensions.mcp.toggle"));
        QCOMPARE(controller.m_requestParams.value(mcpToggleReqId).value("serverId").toString(), QString("github"));
        QCOMPARE(controller.m_requestParams.value(mcpToggleReqId).value("target").toString(), QString("pi"));
        QCOMPARE(controller.m_requestParams.value(mcpToggleReqId).value("enabled").toBool(), true);
        QTRY_VERIFY(!controller.activityKinds().contains("extensions"));

        // 3. Skill tab inspector switching and matrix cell toggle.
        auto *skillTab = findVisualItem(extPane, "extensionsTab-1");
        QVERIFY(skillTab && skillTab->isVisible());
        QVERIFY(QMetaObject::invokeMethod(skillTab, "clicked"));
        QTRY_COMPARE(extPane->property("sectionIndex").toInt(), 1);

        auto *skillInspector = findVisualItem(extPane, "skillInspector");
        QVERIFY(skillInspector && skillInspector->isVisible());
        QVERIFY(findTextLabel(skillInspector, "Orbis Release") != nullptr);
        QVERIFY(findTextLabel(skillInspector, "~/.agents/skills/orbis-release") != nullptr);

        auto *pdfRow = findVisualItem(extPane, "skillCard-pdf-export");
        QTRY_VERIFY(pdfRow && pdfRow->isVisible() && pdfRow->width() > 0 && pdfRow->height() > 0);
        {
            QSignalSpy frame(window, &QQuickWindow::afterRendering);
            window->update();
            QTRY_VERIFY(frame.count() > 0);
        }
        QTRY_VERIFY(revealForPointer(pdfRow));
        const QPoint pdfClick(qRound(pdfRow->mapToScene(QPointF(24, pdfRow->height() / 2)).x()),
                              qRound(pdfRow->mapToScene(QPointF(24, pdfRow->height() / 2)).y()));
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, pdfClick);
        QTRY_COMPARE(extPane->property("selectedSkillId").toString(), QString("pdf-export"));
        QVERIFY(findTextLabel(skillInspector, "PDF Export") != nullptr);
        QVERIFY(findTextLabel(skillInspector, "~/.agents/skills/pdf-export") != nullptr);

        const QString screenshotDir = qEnvironmentVariable("ORBIS_EXTENSIONS_SCREENSHOT_DIR");
        if (!screenshotDir.isEmpty()) {
            QDir().mkpath(screenshotDir);
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-extensions-skill-light.png"));
        }

        auto *releaseCodexCell = findVisualItem(extPane, "skillCell-orbis-release-codex");
        QVERIFY(releaseCodexCell && releaseCodexCell->isVisible() && releaseCodexCell->isEnabled());
        const int skillToggleReqId = controller.m_nextId;
        QVERIFY(QMetaObject::invokeMethod(releaseCodexCell, "clicked"));
        QCOMPARE(extPane->property("selectedSkillId").toString(), QString("orbis-release"));
        QCOMPARE(controller.m_methods.value(skillToggleReqId), QString("extensions.skill.toggle"));
        QCOMPARE(controller.m_requestParams.value(skillToggleReqId).value("skillId").toString(), QString("orbis-release"));
        QCOMPARE(controller.m_requestParams.value(skillToggleReqId).value("target").toString(), QString("codex"));
        QCOMPARE(controller.m_requestParams.value(skillToggleReqId).value("enabled").toBool(), true);
        QTRY_VERIFY(!controller.activityKinds().contains("extensions"));

        // 3b. Per-Bot independent Skill matrix popup, inspector listing, and Bot filter pill.
        QVERIFY(findTextLabel(skillInspector, "Orbis Bot（按实例独立）") != nullptr);
        QVERIFY(findVisualItem(skillInspector, "inspBotSkill-bot:default") != nullptr);
        QVERIFY(findVisualItem(skillInspector, "inspBotSkill-bot:frontend") != nullptr);

        auto *releaseBotCell = findVisualItem(extPane, "skillBotCell-orbis-release");
        auto *botPopup = extPane->findChild<QObject *>("botTargetPopup");
        QVERIFY(releaseBotCell && releaseBotCell->isVisible() && botPopup);
        QCOMPARE(releaseBotCell->property("countValue").toInt(), 1);
        QVERIFY(QMetaObject::invokeMethod(releaseBotCell, "clicked"));
        QTRY_VERIFY(botPopup->property("opened").toBool());

        auto *frontendPopupToggle = findVisualItem(
            botPopup->property("contentItem").value<QQuickItem *>(),
            "botPopupToggle-orbis-release-bot:frontend");
        QVERIFY(frontendPopupToggle != nullptr);
        const int botToggleReqId = controller.m_nextId;
        QVERIFY(QMetaObject::invokeMethod(frontendPopupToggle, "clicked"));
        QCOMPARE(controller.m_methods.value(botToggleReqId), QString("extensions.skill.toggle"));
        QCOMPARE(controller.m_requestParams.value(botToggleReqId).value("skillId").toString(), QString("orbis-release"));
        QCOMPARE(controller.m_requestParams.value(botToggleReqId).value("target").toString(), QString("bot:frontend"));
        QCOMPARE(controller.m_requestParams.value(botToggleReqId).value("enabled").toBool(), true);
        QTRY_VERIFY(!controller.activityKinds().contains("extensions"));
        QVERIFY(QMetaObject::invokeMethod(botPopup, "close"));

        auto *defaultBotFilter = findVisualItem(extPane, "targetFilter-bot:default");
        QVERIFY(defaultBotFilter && defaultBotFilter->isVisible());
        QVERIFY(QMetaObject::invokeMethod(defaultBotFilter, "clicked"));
        QCoreApplication::processEvents();
        QCOMPARE(extPane->property("targetFilter").toString(), QString("bot:default"));
        QVERIFY(findVisualItem(extPane, "skillCard-orbis-release") != nullptr);
        QVERIFY(findVisualItem(extPane, "skillCard-pdf-export") == nullptr);
        QVERIFY(findVisualItem(extPane, "skillCell-orbis-release-bot:default") != nullptr);
        QVERIFY(QMetaObject::invokeMethod(defaultBotFilter, "clicked"));
        QCoreApplication::processEvents();
        QCOMPARE(extPane->property("targetFilter").toString(), QString(""));

        // 4. More menu exposes deploy mode selection and import action.
        auto *moreBtn = findVisualItem(extPane, "extensionsMoreBtn");
        auto *moreMenu = extPane->findChild<QObject *>("extensionsMoreMenu");
        QVERIFY(moreBtn && moreBtn->isVisible() && moreMenu);
        QVERIFY(QMetaObject::invokeMethod(moreBtn, "clicked"));
        QTRY_VERIFY(moreMenu->property("opened").toBool());

        if (!screenshotDir.isEmpty()) {
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-extensions-skill-more-menu-light.png"));
            if (auto *themeObj = engine.singletonInstance<QObject *>("Orbis.Host", "Theme")) {
                if (auto *prefs = themeObj->property("preferences").value<QObject *>()) {
                    prefs->setProperty("mode", "dark");
                }
            }
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-extensions-skill-more-menu-dark.png"));
        }

        auto *autoMode = moreMenu->findChild<QObject *>("deployMode-auto");
        auto *symlinkMode = moreMenu->findChild<QObject *>("deployMode-symlink");
        auto *importItem = moreMenu->findChild<QObject *>("importExtensionsBtn");
        QVERIFY(autoMode && symlinkMode && importItem);
        QCOMPARE(autoMode->property("checkedMark").toBool(), true);
        QCOMPARE(autoMode->property("enabled").toBool(), false);
        QCOMPARE(symlinkMode->property("enabled").toBool(), true);

        const int deployModeReqId = controller.m_nextId;
        QVERIFY(QMetaObject::invokeMethod(symlinkMode, "triggered"));
        QCOMPARE(controller.m_methods.value(deployModeReqId), QString("extensions.deployMode.set"));
        QCOMPARE(controller.m_requestParams.value(deployModeReqId).value("mode").toString(), QString("symlink"));
        QTRY_VERIFY(!controller.activityKinds().contains("extensions"));

        const int importReqId = controller.m_nextId;
        QVERIFY(QMetaObject::invokeMethod(importItem, "triggered"));
        QCOMPARE(controller.m_methods.value(importReqId), QString("extensions.import"));
        QTRY_VERIFY(!controller.activityKinds().contains("extensions"));

        QVERIFY(QMetaObject::invokeMethod(moreMenu, "close"));

        // 5. Built-in Bot skills (`skill-creator`) stay hidden from manual checkboxes by default and appear as read-only built-ins when `showBuiltin` is toggled.
        auto *unmanagedTab = findVisualItem(extPane, "extensionsTab-2");
        auto *builtinBtn = findVisualItem(extPane, "toggleBuiltinBtn");
        QVERIFY(unmanagedTab && builtinBtn && builtinBtn->isVisible());
        QVERIFY(QMetaObject::invokeMethod(unmanagedTab, "clicked"));
        QTRY_COMPARE(extPane->property("sectionIndex").toInt(), 2);
        QVERIFY(findTextLabel(extPane, "skill-creator") == nullptr);
        QVERIFY(QMetaObject::invokeMethod(builtinBtn, "clicked"));
        QCoreApplication::processEvents();
        QCOMPARE(extPane->property("showBuiltin").toBool(), true);
        QVERIFY(findTextLabel(extPane, "skill-creator") != nullptr);
        QVERIFY(findTextLabel(extPane, "Skill / Orbis Bot") != nullptr);
        QVERIFY(findTextLabel(extPane, "内置只读") != nullptr);

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }

    // MULTI-ACCOUNT-DOCK-01: Codex, Claude Code and Antigravity surface tactile inline multi-account
    // slot grids, dashed "+" ghost slots, header quick-switch avatar stacks and one-click switching.
    void multiAccountDocksSwitchAndGuideVisually() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        QDir().mkpath(root.filePath("packages/host/dist"));
        QFile file(root.filePath("packages/host/dist/desktop-bridge.js"));
        QVERIFY(file.open(QIODevice::WriteOnly));
        file.write(R"JS(
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
let codexActive = "acc-work";
let agyActive = "agy-1";
const codexState = () => ({
  kind: "codex",
  activeMode: "managed",
  activeAccountId: codexActive,
  accounts: [
    { id: "acc-work", label: "work@team.com", email: "work@team.com", planType: "plus", detail: "Team Workspace", active: codexActive === "acc-work", providerId: "prov-work" },
    { id: "acc-personal", label: "me@home.com", email: "me@home.com", planType: "pro", detail: "Personal", active: codexActive === "acc-personal", providerId: "prov-personal" }
  ]
});
const codexProviders = () => ([
  { id: "prov-work", name: "work@team.com", kind: "codex", mode: "exclusive", category: "official", enabled: codexActive === "acc-work", subscriptionSupported: true, authProvider: "codex_oauth", authAccountId: "acc-work" },
  { id: "prov-personal", name: "me@home.com", kind: "codex", mode: "exclusive", category: "official", enabled: codexActive === "acc-personal", subscriptionSupported: true, authProvider: "codex_oauth", authAccountId: "acc-personal" },
  { id: "openrouter", name: "OpenRouter", kind: "codex", mode: "exclusive", category: "aggregator", enabled: false, subscriptionSupported: false, websiteUrl: "https:\/\/openrouter.ai" }
]);
const claudeState = () => ({
  kind: "claude",
  activeMode: "native",
  nativeProviderId: "claude-official",
  nativeLogin: { email: "dev@anthropic.example", planType: "max_5x", organizationName: "Orbis Lab" },
  accounts: []
});
const agyAccounts = () => ([
  { id: "agy-1", label: "alice@gmail.com", email: "alice@gmail.com", authMethod: "oauth-personal", active: agyActive === "agy-1", hasVaultKey: false },
  { id: "agy-2", label: "Work Vertex", email: "bob@company.com", authMethod: "oauth-business", gcpProject: "orbis-prod", gcpLocation: "us-central1", active: agyActive === "agy-2", hasVaultKey: false }
]);
const autoSwitchState = {
  enabled: false,
  autoContinue: true,
  agents: {
    codex: { agentKind: "codex", pausedAccountIds: [], accountOrder: [], cooldowns: {}, switchFloor: 0 },
    claude: { agentKind: "claude", pausedAccountIds: [], accountOrder: [], cooldowns: {}, switchFloor: 0 },
    agy: { agentKind: "agy", pausedAccountIds: [], accountOrder: [], cooldowns: {}, switchFloor: 0 }
  }
};
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    out({
      id,
      result: {
        hostId: "fixture-multi",
        hostName: "Fixture",
        devices: [{ deviceId: "phone-1", label: "iPhone", path: "lan", createdAt: 1 }],
        agentEnablement: {
          revision: 1,
          agents: [
            { kind: "codex", label: "Codex", enabled: true },
            { kind: "claude", label: "Claude Code", enabled: true },
            { kind: "agy", label: "Antigravity CLI", enabled: true }
          ]
        },
        agentVersionRequirements: {
          codex: { kind: "reference", version: "0.167.0" },
          claude: { kind: "minimum", version: "2.1.287" },
          agy: { kind: "minimum", version: "1.6.2" }
        },
        agySetup: { source: "saved", installed: true, authMethod: "oauth-personal", verification: "verified", activeAccountId: agyActive, accounts: agyAccounts() },
        autoSwitch: autoSwitchState
      }
    });
    out({ event: "state", state: "connected" });
    out({ event: "claudeStatus", installed: true, compatible: true, version: "2.1.300", minimumVersion: "2.1.287" });
    out({ event: "status", runtimeCount: 0, devices: [{ deviceId: "phone-1", label: "iPhone", path: "lan", createdAt: 1 }],
          model: { domains: [{ domain: "backends", value: { backends: [
            { kind: "codex", ready: true, launchable: true, runtimeCount: 0 },
            { kind: "claude", ready: true, launchable: true, runtimeCount: 0 },
            { kind: "agy", ready: true, launchable: true, runtimeCount: 0 }
          ] } }] } });
    return;
  }
  if (method === "provider.list") {
    out({ id, result: params.kind === "codex" ? codexProviders() : [{ id: "claude-official", name: "Claude Official", kind: "claude", mode: "exclusive", category: "official", enabled: true, subscriptionSupported: true }] });
    return;
  }
  if (method === "provider.presets") { out({ id, result: [] }); return; }
  if (method === "provider.accounts.state") {
    out({ id, result: params.kind === "codex" ? codexState() : claudeState() });
    return;
  }
  if (method === "provider.autoSwitch.state") {
    out({ id, result: autoSwitchState });
    return;
  }
  if (method === "provider.autoSwitch.update") {
    if (typeof params.enabled === "boolean") autoSwitchState.enabled = params.enabled;
    const k = params.agentKind;
    if (k && autoSwitchState.agents[k]) {
      const ag = autoSwitchState.agents[k];
      if (params.pauseAccountId && !ag.pausedAccountIds.includes(params.pauseAccountId)) ag.pausedAccountIds.push(params.pauseAccountId);
      if (params.resumeAccountId) ag.pausedAccountIds = ag.pausedAccountIds.filter(x => x !== params.resumeAccountId);
      if (params.moveAccountOrder) {
        const cur = ag.accountOrder.length ? [...ag.accountOrder] : [...(params.moveAccountOrder.currentIds || [])];
        const idx = cur.indexOf(params.moveAccountOrder.accountId);
        if (idx >= 0) {
          const next = Math.max(0, Math.min(cur.length - 1, idx + params.moveAccountOrder.delta));
          cur.splice(idx, 1);
          cur.splice(next, 0, params.moveAccountOrder.accountId);
          ag.accountOrder = cur;
        }
      }
    }
    out({ id, result: autoSwitchState });
    return;
  }
  if (method === "provider.accounts.select") {
    codexActive = params.accountId || "acc-work";
    out({ id, result: { accounts: codexState(), providers: codexProviders() } });
    return;
  }
  if (method === "provider.claude.login.start") {
    out({ id, result: { started: true } });
    setTimeout(() => out({ event: "claudeLoginUrl", authorizationUrl: "https:\/\/claude.ai/oauth/authorize?client_id=fixture" }), 20);
    return;
  }
  if (method === "provider.claude.login.cancel") {
    out({ id, result: { cancelled: true } });
    return;
  }
  if (method === "agy.accounts.select") {
    agyActive = params.accountId;
    out({ id, result: { source: "saved", installed: true, authMethod: agyActive === "agy-2" ? "oauth-business" : "oauth-personal", verification: "verified", activeAccountId: agyActive, accounts: agyAccounts() } });
    return;
  }
  if (method === "provider.subscription" && params.kind === "agy") {
    out({
      id,
      result: {
        checkedAt: 1765688160000,
        windows: [
          { name: "five_hour", remainingPercent: 75.1, resetsAt: 1765703198000 },
          { name: "seven_day", remainingPercent: 50.1, resetsAt: 1766194075000 }
        ],
        pools: [
          { id: "gemini", label: "Gemini", windows: [{ name: "five_hour", remainingPercent: 75.1, resetsAt: null }, { name: "seven_day", remainingPercent: 50.1, resetsAt: null }] },
          { id: "3p", label: "Claude & GPT (shared)", windows: [{ name: "five_hour", remainingPercent: 100, resetsAt: null }, { name: "seven_day", remainingPercent: 100, resetsAt: null }] }
        ]
      }
    });
    return;
  }
  if (method === "shutdown") { out({ id, result: {} }); process.exit(0); }
  out({ id, result: {} });
});
)JS");
        file.close();

        const auto desktop = root.filePath("desktop");
        QDir().mkpath(desktop);
        HostController controller(root.path(), desktop, root.filePath("state"), desktop, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";

        QQmlApplicationEngine engine;
        QList<QQmlError> qmlWarnings;
        QObject::connect(&engine, &QQmlApplicationEngine::warnings, &engine, [&](const QList<QQmlError> &warnings) {
            qmlWarnings.append(warnings);
        });
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(desktop + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1120, 820);
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady(), 10000);
        const auto screenshotDir = qEnvironmentVariable("ORBIS_MULTI_ACCOUNT_SCREENSHOT_DIR");

        // 1. Codex: 2 managed accounts appear in inline dock (NOT duplicated in API providers), plus dashed "+" slot and header avatar stack pill.
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("codex"))));
        auto *detail = findVisualItem(window->contentItem(), "agentDetail");
        QVERIFY(detail);
        QTRY_VERIFY(findVisualItem(detail, "accountCard-codex-acc-work") != nullptr);
        auto *codexDock = findVisualItem(detail, "accountSwitcherDock-codex");
        auto *codexAddSlot = findVisualItem(detail, "addAccountSlot-codex");
        auto *codexAutoToggle = findVisualItem(detail, "autoSwitchToggle-codex");
        auto *codexAutoLabel = findVisualItem(detail, "autoSwitchLabel-codex");
        auto *headerPill = findVisualItem(detail, "headerAccountSwitchPill");
        QVERIFY(codexDock && codexDock->isVisible());
        QVERIFY(codexAddSlot && codexAddSlot->isVisible());
        QVERIFY(codexAutoToggle && codexAutoToggle->isVisible());
        QVERIFY(codexAutoLabel && codexAutoLabel->isVisible());
        QVERIFY(findVisualItem(codexAutoToggle, "agentLatchSocket") != nullptr);
        QVERIFY(findVisualItem(codexAutoToggle, "agentLatchMovingKnob") != nullptr);
        QVERIFY(headerPill && headerPill->isVisible());
        QCOMPARE(controller.autoSwitch().value("enabled").toBool(), false);
        QCOMPARE(codexAutoToggle->property("powered").toBool(), false);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          codexAutoToggle->mapToScene(codexAutoToggle->boundingRect().center()).toPoint());
        QTest::mouseMove(window, QPoint(8, 8));
        QTRY_COMPARE(controller.autoSwitch().value("enabled").toBool(), true);
        QCOMPARE(codexAutoToggle->property("powered").toBool(), true);
        QVERIFY(codexAutoToggle->isVisible());
        controller.setAccountPaused("codex", "acc-personal", true);
        QTRY_VERIFY(findVisualItem(detail, "accountAutoSwitchBadge-codex-acc-personal") &&
                    findVisualItem(detail, "accountAutoSwitchBadge-codex-acc-personal")->isVisible());
        controller.moveAccountOrder("codex", "acc-personal", -1, QVariantList{"acc-work", "acc-personal"});
        QTRY_COMPARE(codexDock->property("accounts").toList().first().toMap().value("id").toString(), QString("acc-personal"));
        // Managed Codex accounts stay in the account dock; only OpenRouter appears in the lower API provider list.
        QTRY_VERIFY(findVisualItem(detail, "providerRow-openrouter") != nullptr);
        QVERIFY(findVisualItem(detail, "providerRow-prov-work") == nullptr);
        QVERIFY(findVisualItem(detail, "providerRow-prov-personal") == nullptr);
        controller.m_providerQuotas.insert("codex:prov-work", QVariantMap{{"fiveHour", 84}, {"sevenDay", 62}});
        emit controller.providersChanged();
        QTest::qWait(60);
        if (!screenshotDir.isEmpty()) {
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-codex-accounts-light.png"));
        }
        // One-click switch to the second Codex account.
        controller.selectAccount("codex", "acc-personal");
        QTRY_COMPARE(controller.codexAccounts().value("activeAccountId").toString(), QString("acc-personal"));

        // 2. Claude Code: even with 1 native login, the roster pill + dashed "+" slot make multi-account obvious,
        // and toggling the mechanical auto-switch latch OFF/ON on a 1-account dock never hides the control.
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("claude"))));
        QTRY_VERIFY(findVisualItem(detail, "accountCard-claude-__native__") != nullptr);
        auto *claudeAddSlot = findVisualItem(detail, "addAccountSlot-claude");
        auto *claudeAutoToggle = findVisualItem(detail, "autoSwitchToggle-claude");
        auto *claudeAutoLabel = findVisualItem(detail, "autoSwitchLabel-claude");
        QVERIFY(claudeAddSlot && claudeAddSlot->isVisible());
        QVERIFY(claudeAutoToggle && claudeAutoToggle->isVisible());
        QVERIFY(claudeAutoLabel && claudeAutoLabel->isVisible());
        QTRY_VERIFY(claudeAutoToggle->isEnabled() && claudeAutoToggle->width() >= 60);
        QTest::qWait(40);
        QCOMPARE(claudeAutoToggle->property("powered").toBool(), true);
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          claudeAutoToggle->mapRectToScene(claudeAutoToggle->boundingRect()).center().toPoint());
        QTest::mouseMove(window, QPoint(8, 8));
        QTRY_COMPARE(controller.autoSwitch().value("enabled").toBool(), false);
        QCOMPARE(claudeAutoToggle->property("powered").toBool(), false);
        QVERIFY(claudeAutoToggle->isVisible());
        QVERIFY(claudeAutoLabel->isVisible());
        if (!screenshotDir.isEmpty()) {
            QTest::qWait(60);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-claude-accounts-off-light.png"));
        }
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier,
                          claudeAutoToggle->mapRectToScene(claudeAutoToggle->boundingRect()).center().toPoint());
        QTest::mouseMove(window, QPoint(8, 8));
        QTRY_COMPARE(controller.autoSwitch().value("enabled").toBool(), true);
        QCOMPARE(claudeAutoToggle->property("powered").toBool(), true);
        QVERIFY(claudeAutoToggle->isVisible());
        QVERIFY(headerPill->isVisible());
        if (!screenshotDir.isEmpty()) {
            QTest::qWait(60);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-claude-accounts-light.png"));
        }
        controller.startClaudeLogin();
        QTRY_VERIFY(findVisualItem(detail, "claudeInlineLoginDrawer") && findVisualItem(detail, "claudeInlineLoginDrawer")->isVisible());
        QTRY_VERIFY(findVisualItem(detail, "claudeCopyLoginUrl") && findVisualItem(detail, "claudeCopyLoginUrl")->isVisible());
        controller.cancelClaudeLogin();
        QTRY_VERIFY(!controller.claudeLogin().value("inProgress").toBool());

        // 3. Antigravity (AGY): inline 2-account dock, quota refresh with model pools, one-click switch, and adding another Google account stays enabled while AGY is active.
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("agy"))));
        QTRY_VERIFY(findVisualItem(detail, "accountCard-agy-agy-1") != nullptr);
        QTRY_VERIFY(findVisualItem(detail, "accountCard-agy-agy-2") != nullptr);
        auto *agyQuotaRefresh = findVisualItem(detail, "accountQuotaRefresh-agy-agy-1");
        QTRY_VERIFY(agyQuotaRefresh && agyQuotaRefresh->isVisible());
        controller.querySubscription("agy-1", "agy");
        QTRY_VERIFY(controller.providerQuotas().contains("agy:agy-1"));
        const auto agyQuota = controller.providerQuotas().value("agy:agy-1").toMap();
        QCOMPARE(agyQuota.value("fiveHour").toInt(), 75);
        QCOMPARE(agyQuota.value("sevenDay").toInt(), 50);
        QCOMPARE(agyQuota.value("pools").toList().size(), 2);
        auto *agyGeminiPool = findVisualItem(detail, "accountQuotaPool-agy-agy-1-gemini");
        QTRY_VERIFY(agyGeminiPool && agyGeminiPool->isVisible());
        auto *agyAddSlot = findVisualItem(detail, "addAccountSlot-agy");
        QVERIFY(agyAddSlot && agyAddSlot->isVisible());
        QVERIFY(headerPill->isVisible());
        if (!screenshotDir.isEmpty()) {
            QTest::qWait(60);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-agy-accounts-light.png"));
            if (auto *themeObj = engine.singletonInstance<QObject *>("Orbis.Host", "Theme")) {
                if (auto *prefs = themeObj->property("preferences").value<QObject *>()) prefs->setProperty("mode", "dark");
            }
            QTest::qWait(80);
            QVERIFY(window->grabWindow().save(screenshotDir + "/desktop-agy-accounts-dark.png"));
        }
        controller.selectAgyAccount("agy-2");
        QTRY_COMPARE(controller.agySetup().value("activeAccountId").toString(), QString("agy-2"));
        auto *agyCard = findVisualItem(detail, "agySetupCard");
        QVERIFY(agyCard);
        agyCard->setProperty("addingAccount", true);
        auto *agyGoogleLogin = findVisualItem(detail, "agyGoogleLogin");
        QTRY_VERIFY(agyGoogleLogin && agyGoogleLogin->isVisible() && agyGoogleLogin->isEnabled());

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }

    void geminiWebBrowserSetupWizardHighlightsFolderAndAutoConnects() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        const QString extDirPath = root.filePath("state/gemini-web/chrome-extension");
        QVERIFY(QDir().mkpath(extDirPath));
        QFile manifestFile(extDirPath + "/manifest.json");
        QVERIFY(manifestFile.open(QIODevice::WriteOnly));
        manifestFile.write("{\"manifest_version\":3,\"version\":\"1.5.0\"}\n");
        manifestFile.close();

        QDir().mkpath(root.filePath("packages/host/dist"));
        QFile bridgeFile(root.filePath("packages/host/dist/desktop-bridge.js"));
        QVERIFY(bridgeFile.open(QIODevice::WriteOnly));
        bridgeFile.write(R"JS(
const fs = require("node:fs"), path = require("node:path");
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
const extDir = process.env.ORBIS_TEST_GEMINI_EXT_DIR || "";
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify({ method, params: params || {} }) + "\n");
  if (method === "initialize") {
    out({
      id,
      result: {
        hostId: "fixture-gemini-web-host",
        hostName: "Fixture",
        devices: [],
        agentEnablement: {
          revision: 1,
          agents: [
            { kind: "pi", label: "Pi", enabled: true },
            { kind: "geminiWeb", label: "Gemini Web", enabled: true }
          ]
        },
        agentVersionRequirements: { pi: { kind: "reference", version: "0.84.4" }, geminiWeb: { kind: "unknown" } }
      }
    });
    out({ event: "state", state: "connected" });
    out({
      event: "geminiWeb",
      status: {
        state: "waitingExtension",
        reason: "待连接浏览器扩展（在桌面端点击「连接浏览器」即可拖入加载）",
        extensionPath: extDir,
        port: 19450,
        activeTabs: 0,
        preferredBrowser: "edge",
        browsers: [
          { kind: "edge", label: "Microsoft Edge", shortLabel: "Edge", extensionsUrl: "edge:\/\/extensions" },
          { kind: "chrome", label: "Google Chrome", shortLabel: "Chrome", extensionsUrl: "chrome:\/\/extensions" }
        ]
      }
    });
    return;
  }
  if (method === "detect") {
    out({ id, result: [{ kind: "pi", installed: true, version: "0.84.4" }] });
    return;
  }
  if (method === "geminiWeb.openSetup") {
    const b = (params && params.browser) || "edge";
    const actual = b === "arc" ? "chrome" : b;
    out({
      id,
      result: actual === "chrome"
        ? { kind: "chrome", label: "Google Chrome", shortLabel: "Chrome", extensionsUrl: "chrome:\/\/extensions" }
        : { kind: "edge", label: "Microsoft Edge", shortLabel: "Edge", extensionsUrl: "edge:\/\/extensions" }
    });
    return;
  }
  out({ id, result: {} });
});
)JS");
        bridgeFile.close();

        qputenv("ORBIS_TEST_GEMINI_EXT_DIR", extDirPath.toUtf8());
        const auto desktop = root.filePath("desktop");
        QDir().mkpath(desktop);
        HostController controller(root.path(), desktop, root.filePath("state"), desktop, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";
        controller.m_desiredRunning = true;

        QStringList revealedPaths;
        controller.m_fileRevealOpener = [&](const QString &nativePath) {
            revealedPaths.append(nativePath);
            return true;
        };

        QQmlApplicationEngine engine;
        QList<QQmlError> qmlWarnings;
        QObject::connect(&engine, &QQmlApplicationEngine::warnings, &engine, [&](const QList<QQmlError> &warnings) {
            qmlWarnings.append(warnings);
        });
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(desktop + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1080, 780);
        window->show();
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 10000);
        controller.m_credential = "orbis_host_fixture";
        controller.m_desiredRunning = true;
        emit controller.changed();
        QTRY_COMPARE(controller.geminiWeb().value("state").toString(), QString("waitingExtension"));

        // Redacted diagnostics must never leak extensionPath (contains local OS username)
        QVERIFY(!controller.diagnostics().contains(extDirPath));

        // Navigate to Gemini Web detail page and verify primary action says "连接浏览器"
        QVERIFY(QMetaObject::invokeMethod(window, "goAgent", Q_ARG(QVariant, QString("geminiWeb"))));
        auto *detail = findVisualItem(window->contentItem(), "agentDetail");
        QVERIFY(detail);
        auto *statusLabel = findVisualItem(detail, "geminiWebIntegrationStatus");
        QTRY_VERIFY(statusLabel != nullptr);
        QCOMPARE(statusLabel->property("text").toString(), QString("待连接扩展"));

        auto *detailOpenBtn = findVisualItem(detail, "agentDetailOpen");
        QVERIFY(detailOpenBtn && detailOpenBtn->isVisible() && detailOpenBtn->isEnabled());
        QCOMPARE(detailOpenBtn->property("text").toString(), QString("连接浏览器"));
        QCOMPARE(detailOpenBtn->property("primary").toBool(), true);

        // Clicking "连接浏览器" opens the 2-step guided setup dialog
        QVERIFY(QMetaObject::invokeMethod(detailOpenBtn, "clicked"));
        auto *setupDialog = window->findChild<QObject *>("geminiWebSetupDialog");
        QVERIFY(setupDialog);
        QTRY_COMPARE(setupDialog->property("opened").toBool(), true);

        auto *dialogContent = setupDialog->property("contentItem").value<QQuickItem *>();
        auto *dialogFooter = setupDialog->property("footer").value<QQuickItem *>();
        QVERIFY(dialogContent && dialogFooter);

        auto *openBrowserBtn = findVisualItem(dialogContent, "geminiWebSetupOpenBrowser");
        auto *chromePill = findVisualItem(dialogContent, "geminiWebBrowserOption_chrome");
        auto *edgePill = findVisualItem(dialogContent, "geminiWebBrowserOption_edge");
        auto *devModeCard = findVisualItem(dialogContent, "geminiWebSetupDevModeCard");
        auto *devModeTitle = findVisualItem(dialogContent, "geminiWebSetupDevModeTitle");
        auto *devModeBadge = findVisualItem(dialogContent, "geminiWebSetupDevModeBadge");
        auto *revealBtn = findVisualItem(dialogContent, "geminiWebSetupRevealFolder");
        auto *copyPathBtn = findVisualItem(dialogContent, "geminiWebSetupCopyPath");
        auto *liveStatusLabel = findVisualItem(dialogContent, "geminiWebSetupStatusLabel");
        QVERIFY(openBrowserBtn && chromePill && edgePill && devModeCard && devModeTitle && devModeBadge && revealBtn && copyPathBtn && liveStatusLabel);

        // Default preferredBrowser from bridge is Edge
        QCOMPARE(openBrowserBtn->property("text").toString(), QString("复制地址并打开 Edge"));
        QVERIFY(devModeTitle->property("text").toString().contains("开发人员模式"));

        // Switch browser pill to Chrome -> Step 2 explicitly reminds user to turn on top-right Developer Mode
        QVERIFY(QMetaObject::invokeMethod(chromePill, "clicked"));
        QCOMPARE(openBrowserBtn->property("text").toString(), QString("复制地址并打开 Chrome"));
        QVERIFY(devModeTitle->property("text").toString().contains("开启右上角「开发者模式」"));
        QVERIFY(QMetaObject::invokeMethod(edgePill, "clicked"));
        QCOMPARE(openBrowserBtn->property("text").toString(), QString("复制地址并打开 Edge"));

        // Step 1: Click open browser -> copies edge://extensions and invokes geminiWeb.openSetup without making Host busy
        QVERIFY(QMetaObject::invokeMethod(openBrowserBtn, "clicked"));
        QCOMPARE(QApplication::clipboard()->text(), QString("edge://extensions"));
        QVERIFY(!controller.busy());

        // Fallback browser propagation: if openSetup falls back from arc -> chrome, clipboard updates to chrome://extensions
        controller.openGeminiWebExtensionSetup("arc");
        QTRY_COMPARE(QApplication::clipboard()->text(), QString("chrome://extensions"));

        // Step 2: Reveal folder highlights the chrome-extension directory itself using native separators, and copy path puts native path on clipboard
        const QString expectedNativePath = QDir::toNativeSeparators(QFileInfo(extDirPath).absoluteFilePath());
        QVERIFY(QMetaObject::invokeMethod(revealBtn, "clicked"));
        QCOMPARE(revealedPaths, QStringList{expectedNativePath});
        QVERIFY(QMetaObject::invokeMethod(copyPathBtn, "clicked"));
        QCOMPARE(QApplication::clipboard()->text(), expectedNativePath);

        // Simulate extension dragged into Edge -> heartbeat arrives -> dialog live banner flips to connected and exposes "打开 Gemini 网页"
        controller.receiveLine(QJsonObject{
            {"event", "geminiWeb"},
            {"status", QJsonObject{
                {"state", "noGeminiTab"},
                {"reason", "Edge 桥已在线，发送消息时将自动打开 Gemini 标签页"},
                {"extensionPath", extDirPath},
                {"port", 19450},
                {"activeTabs", 0},
                {"connectedBrowser", "edge"},
                {"preferredBrowser", "edge"}
            }}
        });
        QTRY_VERIFY(liveStatusLabel->property("text").toString().contains("已连接 Microsoft Edge 扩展"));
        auto *openGeminiBtn = findVisualItem(dialogFooter, "geminiWebSetupOpenGemini");
        QTRY_VERIFY(openGeminiBtn && openGeminiBtn->isVisible() && openGeminiBtn->isEnabled());
        QVERIFY(QMetaObject::invokeMethod(openGeminiBtn, "clicked"));
        QTRY_COMPARE(setupDialog->property("opened").toBool(), false);

        const auto readCalls = [&] {
            QFile f(root.filePath("packages/host/dist/calls.jsonl"));
            return f.open(QIODevice::ReadOnly) ? QString::fromUtf8(f.readAll()) : QString();
        };
        QTRY_VERIFY(readCalls().contains("\"method\":\"openAgent\""));
        const QString loggedCalls = readCalls();
        QVERIFY(loggedCalls.contains("\"method\":\"geminiWeb.openSetup\""));
        QVERIFY(loggedCalls.contains("\"browser\":\"edge\""));
        QVERIFY(loggedCalls.contains("\"kind\":\"geminiWeb\""));

        qunsetenv("ORBIS_TEST_GEMINI_EXT_DIR");
        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }

    void agentRailGroupsEnabledAboveDisabledAndSuppressesSplitTwinConnector() {
        QTemporaryDir root;
        QVERIFY(root.isValid());
        QDir().mkpath(root.filePath("packages/host/dist"));
        QFile bridgeFile(root.filePath("packages/host/dist/desktop-bridge.js"));
        QVERIFY(bridgeFile.open(QIODevice::WriteOnly));
        bridgeFile.write(R"JS(
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
let revision = 1;
let agents = [
  { kind: "codex", label: "Codex CLI", enabled: false },
  { kind: "codexDesktop", label: "Codex Desktop", enabled: true },
  { kind: "claude", label: "Claude Code", enabled: false },
  { kind: "dsh", label: "DeepSeek CLI", enabled: false },
  { kind: "dshDesktop", label: "DeepSeek Desktop", enabled: false },
  { kind: "geminiWeb", label: "Gemini Web", enabled: true }
];
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    out({
      id,
      result: {
        hostId: "fixture-rail-groups",
        hostName: "Fixture",
        devices: [],
        agentEnablement: { revision, agents },
        agentVersionRequirements: {}
      }
    });
    out({ event: "state", state: "connected" });
    return;
  }
  if (method === "agent.enablement.write") {
    revision += 1;
    agents = agents.map(row => row.kind === params.kind ? { ...row, enabled: params.enabled } : row);
    const snapshot = { revision, agents };
    out({ id, result: { status: "applied", snapshot } });
    return;
  }
  out({ id, result: {} });
});
)JS");
        bridgeFile.close();

        const auto desktop = root.filePath("desktop");
        QDir().mkpath(desktop);
        HostController controller(root.path(), desktop, root.filePath("state"), desktop, false);
        controller.m_settings.setValue("relayUrl", "ws://127.0.0.1:1");
        controller.m_tick.stop();
        controller.m_credential = "orbis_host_fixture";
        controller.m_desiredRunning = true;

        QQmlApplicationEngine engine;
        QList<QQmlError> qmlWarnings;
        QObject::connect(&engine, &QQmlApplicationEngine::warnings, &engine, [&](const QList<QQmlError> &warnings) {
            qmlWarnings.append(warnings);
        });
        engine.rootContext()->setContextProperty("host", &controller);
        engine.rootContext()->setContextProperty("orbisAppearanceSettings", QUrl::fromLocalFile(desktop + "/appearance.ini"));
        engine.rootContext()->setContextProperty("orbisMotionEnabled", false);
        engine.rootContext()->setContextProperty("trayAvailable", false);
        engine.loadFromModule("Orbis.Host", "Main");
        QVERIFY(!engine.rootObjects().isEmpty());
        auto *window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
        QVERIFY(window);
        window->resize(1080, 780);
        window->show();
        QVERIFY(QTest::qWaitForWindowExposed(window));
        QTRY_VERIFY_WITH_TIMEOUT(controller.bridgeReady() && !controller.busy(), 10000);

        // Initial selection defaults to the first enabled Agent ("codexDesktop") rather than disabled "codex".
        QTRY_COMPARE(window->property("selectedAgent").toString(), QString("codexDesktop"));
        QVERIFY(QMetaObject::invokeMethod(window, "selectPage", Q_ARG(QVariant, 2)));
        QTest::qWait(32);

        const auto item = [window](const QString &name) { return findVisualItem(window->contentItem(), name); };
        const auto sceneTop = [](QQuickItem *node) { return node->mapToScene(QPointF(0, 0)).y(); };

        auto *enabledHeader = item("agentRailEnabledHeader");
        auto *statusDivider = item("agentRailStatusDivider");
        auto *disabledHeader = item("agentRailDisabledHeader");
        auto *rowCodexDesktop = item("agent-rail-codexDesktop");
        auto *rowGeminiWeb = item("agent-rail-geminiWeb");
        auto *rowCodex = item("agent-rail-codex");
        auto *rowClaude = item("agent-rail-claude");
        auto *rowDsh = item("agent-rail-dsh");
        auto *rowDshDesktop = item("agent-rail-dshDesktop");
        QVERIFY(enabledHeader && statusDivider && disabledHeader);
        QVERIFY(rowCodexDesktop && rowGeminiWeb && rowCodex && rowClaude && rowDsh && rowDshDesktop);
        QVERIFY(enabledHeader->isVisible() && statusDivider->isVisible() && disabledHeader->isVisible());

        // Enabled rows sit above the status divider, and all disabled rows sit below the disabled header.
        QVERIFY(sceneTop(enabledHeader) < sceneTop(rowCodexDesktop));
        QVERIFY(sceneTop(rowCodexDesktop) < sceneTop(rowGeminiWeb));
        QVERIFY(sceneTop(rowGeminiWeb) < sceneTop(statusDivider));
        QVERIFY(sceneTop(statusDivider) < sceneTop(disabledHeader));
        QVERIFY(sceneTop(disabledHeader) < sceneTop(rowCodex));
        QVERIFY(sceneTop(rowCodex) < sceneTop(rowClaude));
        QVERIFY(sceneTop(rowClaude) < sceneTop(rowDsh));
        QVERIFY(sceneTop(rowDsh) < sceneTop(rowDshDesktop));

        // Split twins (codex disabled, codexDesktop enabled) hide dangling connector stubs;
        // co-grouped twins (dsh & dshDesktop both disabled) keep their connector visible.
        auto *codexConnector = item("agentRailTwinConnector-codex");
        auto *codexDesktopConnector = item("agentRailTwinConnector-codexDesktop");
        auto *dshConnector = item("agentRailTwinConnector-dsh");
        auto *dshDesktopConnector = item("agentRailTwinConnector-dshDesktop");
        QVERIFY(codexConnector && codexDesktopConnector && dshConnector && dshDesktopConnector);
        QVERIFY(!codexConnector->isVisible() && !codexDesktopConnector->isVisible());
        QVERIFY(dshConnector->isVisible() && dshDesktopConnector->isVisible());

        // Enabling "codex" moves it into the top enabled section above "codexDesktop" and restores the twin connector.
        auto *enableCodex = item("enableAgent-codex");
        QVERIFY(enableCodex);
        QTRY_VERIFY_WITH_TIMEOUT(controller.agentChoicesAvailable() && enableCodex->isEnabled(), 10000);
        QVERIFY(QMetaObject::invokeMethod(enableCodex, "clicked"));
        QTRY_VERIFY_WITH_TIMEOUT(sceneTop(item("agent-rail-codex")) < sceneTop(item("agent-rail-codexDesktop")), 10000);
        QVERIFY(sceneTop(item("agent-rail-geminiWeb")) < sceneTop(statusDivider));
        QVERIFY(item("agentRailTwinConnector-codex")->isVisible());
        QVERIFY(item("agentRailTwinConnector-codexDesktop")->isVisible());

        QVERIFY2(qmlWarnings.isEmpty(), qPrintable(qmlWarnings.isEmpty() ? QString() : qmlWarnings.first().toString()));
        controller.shutdown();
    }
};
QTEST_MAIN(OverviewRowHoverTest)
#include "OverviewRowHoverTest.moc"
