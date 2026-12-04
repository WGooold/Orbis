#include "TrayResourceMenu.h"
#include "HostController.h"
#include <algorithm>
#include <cmath>
#include <vector>

namespace {
struct ActiveEntry {
    QString label;
    double memoryBytes = 0;
    double cpuPercent = 0;
};

QAction *addReadOnlyAction(QMenu *menu) {
    auto *action = menu->addAction(QString());
    action->setEnabled(false);
    return action;
}
} // namespace

TrayResourceMenu::TrayResourceMenu(HostController *controller,
                                   QMenu *parentMenu,
                                   std::function<void()> openResourceManager,
                                   QObject *parent)
    : QObject(parent),
      m_controller(controller),
      m_parentMenu(parentMenu),
      m_submenu(parentMenu->addMenu(QStringLiteral("资源占用"))),
      m_openResourceManager(std::move(openResourceManager)) {
    m_totalAction = addReadOnlyAction(m_submenu);
    m_hostAction = addReadOnlyAction(m_submenu);
    m_agentAction = addReadOnlyAction(m_submenu);
    m_terminalAction = addReadOnlyAction(m_submenu);
    m_systemAction = addReadOnlyAction(m_submenu);

    m_detailSeparator = m_submenu->addSeparator();
    for (auto &slot : m_detailActions) {
        slot = addReadOnlyAction(m_submenu);
        slot->setVisible(false);
    }

    m_submenu->addSeparator();
    m_refreshAction = m_submenu->addAction(QStringLiteral("刷新资源占用"), this, [this] {
        if (m_controller) m_controller->refreshResources(true);
    });
    m_openManagerAction = m_submenu->addAction(QStringLiteral("打开资源管理"), this, [this] {
        if (m_openResourceManager) m_openResourceManager();
    });

    m_pollTimer.setInterval(2000);
    connect(&m_pollTimer, &QTimer::timeout, this, [this] {
        if (m_controller && m_controller->bridgeReady()) {
            m_controller->refreshResources(false);
        }
    });

    connect(m_parentMenu, &QMenu::aboutToShow, this, &TrayResourceMenu::handleParentShow);
    connect(m_parentMenu, &QMenu::aboutToHide, this, &TrayResourceMenu::handleParentHide);
    connect(m_submenu, &QMenu::aboutToShow, this, &TrayResourceMenu::handleSubmenuShow);
    connect(m_submenu, &QMenu::aboutToHide, this, &TrayResourceMenu::handleSubmenuHide);

    if (m_controller) {
        connect(m_controller, &HostController::resourcesChanged, this, &TrayResourceMenu::syncFromController);
        connect(m_controller, &HostController::changed, this, &TrayResourceMenu::syncFromController);
    }
    syncFromController();
}

QString TrayResourceMenu::formatBytes(double bytes) {
    if (!std::isfinite(bytes) || bytes <= 0) return QStringLiteral("0 MB");
    constexpr double kGb = 1024.0 * 1024.0 * 1024.0;
    constexpr double kMb = 1024.0 * 1024.0;
    if (bytes >= kGb) {
        return QString::number(bytes / kGb, 'f', bytes >= 10.0 * kGb ? 1 : 2) + QStringLiteral(" GB");
    }
    if (bytes >= kMb) {
        return QString::number(qRound64(bytes / kMb)) + QStringLiteral(" MB");
    }
    return QString::number(qMax<qint64>(1, qRound64(bytes / 1024.0))) + QStringLiteral(" KB");
}

QString TrayResourceMenu::formatCpu(double pct) {
    if (!std::isfinite(pct) || pct <= 0) return QStringLiteral("0.0%");
    return QString::number(pct, 'f', 1) + QLatin1Char('%');
}

QString TrayResourceMenu::metricLabel(const QString &kind) {
    if (kind == QLatin1StringView("footprint")) return QStringLiteral("Footprint");
    if (kind == QLatin1StringView("workingSet")) return QStringLiteral("Working Set");
    return QStringLiteral("RSS");
}

QString TrayResourceMenu::toolTipSummary() const {
    if (!m_controller) return {};
    const auto snapshot = m_controller->resourceSnapshot();
    const auto summary = snapshot.value(QStringLiteral("summary")).toMap();
    if (summary.isEmpty()) return {};
    const double trackedBytes = summary.value(QStringLiteral("trackedBytes")).toDouble();
    const double totalCpu = summary.value(QStringLiteral("totalCpuPercent")).toDouble();
    return QStringLiteral("受管占用：%1 / CPU %2").arg(formatBytes(trackedBytes), formatCpu(totalCpu));
}

void TrayResourceMenu::handleParentShow() {
    m_parentOpen = true;
    syncFromController();
    if (m_controller && m_controller->bridgeReady()) {
        m_controller->refreshResources(false);
    }
    updatePollingState();
}

void TrayResourceMenu::handleParentHide() {
    m_parentOpen = false;
    updatePollingState();
}

void TrayResourceMenu::handleSubmenuShow() {
    m_submenuOpen = true;
    syncFromController();
    if (m_controller && m_controller->bridgeReady()) {
        m_controller->refreshResources(false);
    }
    updatePollingState();
}

void TrayResourceMenu::handleSubmenuHide() {
    m_submenuOpen = false;
    updatePollingState();
}

void TrayResourceMenu::updatePollingState() {
    const bool shouldPoll = (m_parentOpen || m_submenuOpen) && m_controller && m_controller->bridgeReady();
    if (shouldPoll) {
        if (!m_pollTimer.isActive()) m_pollTimer.start();
    } else {
        m_pollTimer.stop();
    }
}

void TrayResourceMenu::syncFromController() {
    if (!m_controller) return;
    updatePollingState();

    const bool bridgeReady = m_controller->bridgeReady();
    const bool loading = m_controller->resourcesLoading();
    const bool actionBusy = m_controller->resourceActionBusy();
    m_refreshAction->setEnabled(bridgeReady && !loading && !actionBusy);

    const auto snapshot = m_controller->resourceSnapshot();
    const auto summary = snapshot.value(QStringLiteral("summary")).toMap();
    if (summary.isEmpty()) {
        if (!bridgeReady) {
            m_submenu->setTitle(QStringLiteral("资源占用：启动中"));
            m_totalAction->setText(QStringLiteral("正在启动 Host 核心…"));
        } else if (loading) {
            m_submenu->setTitle(QStringLiteral("资源占用：采样中…"));
            m_totalAction->setText(QStringLiteral("正在采样内存与 CPU 占用…"));
        } else if (!m_controller->resourceError().isEmpty()) {
            m_submenu->setTitle(QStringLiteral("资源占用：暂不可用"));
            m_totalAction->setText(m_controller->resourceError());
        } else {
            m_submenu->setTitle(QStringLiteral("资源占用"));
            m_totalAction->setText(QStringLiteral("点击「刷新资源占用」读取实时数据"));
        }
        m_totalAction->setVisible(true);
        m_hostAction->setVisible(false);
        m_agentAction->setVisible(false);
        m_terminalAction->setVisible(false);
        m_systemAction->setVisible(false);
        m_detailSeparator->setVisible(false);
        for (auto *slot : m_detailActions) slot->setVisible(false);
        return;
    }

    const double trackedBytes = summary.value(QStringLiteral("trackedBytes")).toDouble();
    const double totalCpu = summary.value(QStringLiteral("totalCpuPercent")).toDouble();
    const QString kindLabel = metricLabel(summary.value(QStringLiteral("metricKind")).toString());
    m_submenu->setTitle(QStringLiteral("资源占用：%1 / CPU %2")
                            .arg(formatBytes(trackedBytes), formatCpu(totalCpu)));

    m_totalAction->setVisible(true);
    m_totalAction->setText(QStringLiteral("受管总计：%1（%2） / CPU %3")
                               .arg(formatBytes(trackedBytes), kindLabel, formatCpu(totalCpu)));

    const auto ownerSplit = summary.value(QStringLiteral("ownerSplit")).toMap();
    const auto hostSelf = snapshot.value(QStringLiteral("hostSelf")).toMap();
    const auto hostTotal = hostSelf.value(QStringLiteral("total")).toMap();
    const double hostBytes = hostTotal.contains(QStringLiteral("memoryBytes"))
        ? hostTotal.value(QStringLiteral("memoryBytes")).toDouble()
        : ownerSplit.value(QStringLiteral("hostBytes")).toDouble();
    const auto coreSlice = hostSelf.value(QStringLiteral("core")).toMap();
    const double coreBytes = coreSlice.value(QStringLiteral("memoryBytes")).toDouble();
    const auto helpersSlice = hostSelf.value(QStringLiteral("helpers")).toMap();
    const double helperBytes = helpersSlice.value(QStringLiteral("memoryBytes")).toDouble();

    QString hostBreakdown;
    if (hostSelf.contains(QStringLiteral("ui"))) {
        const double uiBytes = hostSelf.value(QStringLiteral("ui")).toMap().value(QStringLiteral("memoryBytes")).toDouble();
        hostBreakdown = QStringLiteral("界面 %1 / 核心 %2").arg(formatBytes(uiBytes), formatBytes(coreBytes));
    } else if (coreBytes > 0) {
        hostBreakdown = QStringLiteral("核心 %1").arg(formatBytes(coreBytes));
    }
    if (helperBytes >= 1024.0 * 1024.0) {
        if (!hostBreakdown.isEmpty()) hostBreakdown += QStringLiteral(" / ");
        hostBreakdown += QStringLiteral("辅助 %1").arg(formatBytes(helperBytes));
    }
    m_hostAction->setVisible(true);
    m_hostAction->setText(hostBreakdown.isEmpty()
                              ? QStringLiteral("Orbis Host：%1").arg(formatBytes(hostBytes))
                              : QStringLiteral("Orbis Host：%1（%2）").arg(formatBytes(hostBytes), hostBreakdown));

    const double agentBytes = ownerSplit.value(QStringLiteral("agentBytes")).toDouble();
    const auto workspaces = snapshot.value(QStringLiteral("workspaces")).toList();
    const auto sharedServices = snapshot.value(QStringLiteral("sharedServices")).toList();
    int sessionCount = 0;
    for (const auto &wsVar : workspaces) {
        sessionCount += wsVar.toMap().value(QStringLiteral("sessions")).toList().size();
    }
    int activeServiceCount = 0;
    for (const auto &svcVar : sharedServices) {
        if (svcVar.toMap().value(QStringLiteral("pid")).toInt() > 0) ++activeServiceCount;
    }
    QStringList agentCounts;
    if (sessionCount > 0) agentCounts << QStringLiteral("%1 个会话").arg(sessionCount);
    if (activeServiceCount > 0) agentCounts << QStringLiteral("%1 个服务").arg(activeServiceCount);
    m_agentAction->setVisible(true);
    m_agentAction->setText(agentCounts.isEmpty()
                               ? QStringLiteral("Agent 会话与服务：%1（空闲）").arg(formatBytes(agentBytes))
                               : QStringLiteral("Agent 会话与服务：%1（%2）").arg(formatBytes(agentBytes), agentCounts.join(QStringLiteral("，"))));

    const double terminalBytes = ownerSplit.value(QStringLiteral("terminalBytes")).toDouble();
    const int orphanCount = snapshot.value(QStringLiteral("orphanCount")).toInt();
    m_terminalAction->setVisible(true);
    m_terminalAction->setText(orphanCount > 0
                                  ? QStringLiteral("终端与孤儿进程：%1（%2 个孤儿进程）").arg(formatBytes(terminalBytes)).arg(orphanCount)
                                  : QStringLiteral("终端与孤儿进程：%1").arg(formatBytes(terminalBytes)));

    const double availableBytes = summary.value(QStringLiteral("availableBytes")).toDouble();
    const double totalBytes = summary.value(QStringLiteral("totalBytes")).toDouble();
    QString sysText = QStringLiteral("系统内存：可用 %1 / 物理 %2")
                          .arg(formatBytes(availableBytes), formatBytes(totalBytes));
    if (summary.contains(QStringLiteral("committedBytes"))) {
        sysText += QStringLiteral(" / 已提交 %1").arg(formatBytes(summary.value(QStringLiteral("committedBytes")).toDouble()));
    }
    m_systemAction->setVisible(true);
    m_systemAction->setText(sysText);

    std::vector<ActiveEntry> activeEntries;
    const auto agents = snapshot.value(QStringLiteral("agents")).toList();
    if (!agents.isEmpty()) {
        activeEntries.reserve(static_cast<size_t>(agents.size()));
        for (const auto &agentVar : agents) {
            const auto group = agentVar.toMap();
            const double mem = group.value(QStringLiteral("memoryBytes")).toDouble();
            const double cpu = group.value(QStringLiteral("cpuPercent")).toDouble();
            if (mem <= 0 && cpu <= 0) continue;
            const QString label = group.value(QStringLiteral("label")).toString();
            activeEntries.push_back(ActiveEntry{label, mem, cpu});
        }
    } else {
        activeEntries.reserve(static_cast<size_t>(workspaces.size() + sharedServices.size()));
        for (const auto &wsVar : workspaces) {
            const auto ws = wsVar.toMap();
            const double mem = ws.value(QStringLiteral("memoryBytes")).toDouble();
            const double cpu = ws.value(QStringLiteral("cpuPercent")).toDouble();
            if (mem <= 0 && cpu <= 0) continue;
            const bool unattributed = ws.value(QStringLiteral("isUnattributed")).toBool();
            const QString name = unattributed
                ? QStringLiteral("未关联终端进程")
                : (QStringLiteral("工作区 ") + ws.value(QStringLiteral("name")).toString());
            activeEntries.push_back(ActiveEntry{name, mem, cpu});
        }
        for (const auto &svcVar : sharedServices) {
            const auto svc = svcVar.toMap();
            const double mem = svc.value(QStringLiteral("memoryBytes")).toDouble();
            const double cpu = svc.value(QStringLiteral("cpuPercent")).toDouble();
            if (mem <= 0 && cpu <= 0) continue;
            const QString label = svc.value(QStringLiteral("label")).toString();
            activeEntries.push_back(ActiveEntry{label, mem, cpu});
        }
    }
    std::sort(activeEntries.begin(), activeEntries.end(), [](const ActiveEntry &a, const ActiveEntry &b) {
        if (a.memoryBytes != b.memoryBytes) return a.memoryBytes > b.memoryBytes;
        return a.cpuPercent > b.cpuPercent;
    });

    const size_t shown = std::min(activeEntries.size(), kMaxDetailItems);
    m_detailSeparator->setVisible(shown > 0);
    for (size_t i = 0; i < kMaxDetailItems; ++i) {
        if (i < shown) {
            const auto &item = activeEntries[i];
            m_detailActions[i]->setText(QStringLiteral("%1：%2 / CPU %3")
                                            .arg(item.label, formatBytes(item.memoryBytes), formatCpu(item.cpuPercent)));
            m_detailActions[i]->setVisible(true);
        } else {
            m_detailActions[i]->setVisible(false);
        }
    }
}
