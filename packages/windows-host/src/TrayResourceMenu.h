#pragma once
#include <QAction>
#include <QMenu>
#include <QObject>
#include <QTimer>
#include <array>
#include <functional>

class HostController;

/**
 * Cross-platform tray context-menu resource inspector (macOS NSMenu, Windows QMenu,
 * Linux StatusNotifierItem / DBusMenu / XEmbed).
 *
 * Pre-allocates fixed QAction slots so Linux DBusMenu exporters never drop dynamically
 * inserted/deleted items while open, and samples only on-demand while the menu is visible
 * so idle tray footprint remains untouched.
 */
class TrayResourceMenu : public QObject {
    Q_OBJECT
public:
    static constexpr size_t kMaxDetailItems = 4;

    explicit TrayResourceMenu(HostController *controller,
                              QMenu *parentMenu,
                              std::function<void()> openResourceManager,
                              QObject *parent = nullptr);

    QMenu *submenu() const { return m_submenu; }
    QAction *menuAction() const { return m_submenu->menuAction(); }
    QAction *totalAction() const { return m_totalAction; }
    QAction *hostAction() const { return m_hostAction; }
    QAction *agentAction() const { return m_agentAction; }
    QAction *terminalAction() const { return m_terminalAction; }
    QAction *systemAction() const { return m_systemAction; }
    QAction *refreshAction() const { return m_refreshAction; }
    QAction *openManagerAction() const { return m_openManagerAction; }
    const std::array<QAction *, kMaxDetailItems> &detailActions() const { return m_detailActions; }
    bool isPolling() const { return m_pollTimer.isActive(); }

    QString toolTipSummary() const;
    void syncFromController();

    static QString formatBytes(double bytes);
    static QString formatCpu(double pct);
    static QString metricLabel(const QString &kind);

private:
    void handleParentShow();
    void handleParentHide();
    void handleSubmenuShow();
    void handleSubmenuHide();
    void updatePollingState();

    HostController *m_controller = nullptr;
    QMenu *m_parentMenu = nullptr;
    QMenu *m_submenu = nullptr;
    std::function<void()> m_openResourceManager;
    QTimer m_pollTimer;
    bool m_parentOpen = false;
    bool m_submenuOpen = false;

    QAction *m_totalAction = nullptr;
    QAction *m_hostAction = nullptr;
    QAction *m_agentAction = nullptr;
    QAction *m_terminalAction = nullptr;
    QAction *m_systemAction = nullptr;
    QAction *m_detailSeparator = nullptr;
    std::array<QAction *, kMaxDetailItems> m_detailActions{};
    QAction *m_refreshAction = nullptr;
    QAction *m_openManagerAction = nullptr;
};
