#pragma once
#include "HostBridgeOutput.h"
#include "HostVersion.h"
#include "MacDesktopPermissions.h"
#include <QObject>
#include <optional>
#include <QJsonObject>
#include <QJsonValue>
#include <QProcess>
#include <QSettings>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QPointer>
#include <QTimer>
#include <QThreadPool>
#include <QVariantList>
#include <QHash>
#include <functional>
#include "DiagnosticLogModel.h"

class HostController : public QObject {
    Q_OBJECT
    Q_PROPERTY(QVariantMap agentEntryOverrides READ agentEntryOverrides NOTIFY changed)
    Q_PROPERTY(QString claudeCliIssue READ claudeCliIssue NOTIFY changed)
    Q_PROPERTY(QVariantMap hermesCli READ hermesCli NOTIFY changed)
    Q_PROPERTY(QVariantMap geminiWeb READ geminiWeb NOTIFY geminiWebChanged)
    Q_PROPERTY(QString state READ state NOTIFY changed)
    Q_PROPERTY(QString message READ message NOTIFY changed)
    /** 正在进行的下载：已收字节 / 总字节（-1 表示当前没有下载；总字节未知时为 0）。 */
    Q_PROPERTY(qint64 downloadReceived READ downloadReceived NOTIFY changed)
    Q_PROPERTY(qint64 downloadTotal READ downloadTotal NOTIFY changed)
    Q_PROPERTY(qint64 hostUpdateReceived READ hostUpdateReceived NOTIFY changed)
    Q_PROPERTY(qint64 hostUpdateTotal READ hostUpdateTotal NOTIFY changed)
    /** Agent 下载名称。 */
    Q_PROPERTY(QString downloadLabel READ downloadLabel NOTIFY changed)
    Q_PROPERTY(QString email READ email NOTIFY changed)
    Q_PROPERTY(QString hostName READ hostName NOTIFY changed)
    Q_PROPERTY(QString relayUrl READ relayUrl NOTIFY changed)
    Q_PROPERTY(QString hostId READ hostId NOTIFY changed)
    Q_PROPERTY(QString qr READ qr NOTIFY changed)
    Q_PROPERTY(QString appDownloadQr READ appDownloadQr NOTIFY changed)
    Q_PROPERTY(QString iosAppDownloadQr READ iosAppDownloadQr NOTIFY changed)
    Q_PROPERTY(QAbstractItemModel *logModel READ logModel CONSTANT)
    Q_PROPERTY(QString version READ version CONSTANT)
    Q_PROPERTY(bool hostUpdateAvailable READ hostUpdateAvailable NOTIFY changed)
    Q_PROPERTY(QString hostUpdateVersion READ hostUpdateVersion NOTIFY changed)
    Q_PROPERTY(bool hostUpdatePromptVisible READ hostUpdatePromptVisible NOTIFY changed)
    Q_PROPERTY(bool hostUpdating READ hostUpdating NOTIFY changed)
    Q_PROPERTY(bool hostCheckingUpdates READ hostCheckingUpdates NOTIFY changed)
    Q_PROPERTY(QString dshWebUrl READ dshWebUrl NOTIFY changed)
    Q_PROPERTY(bool activated READ activated NOTIFY changed)
    Q_PROPERTY(bool verificationRequired READ verificationRequired NOTIFY changed)
    Q_PROPERTY(bool registrationAvailable READ registrationAvailable NOTIFY changed)
    /** HOST-ACT-16: the Relay will not restore this Host ID (or its mailbox may be out of reach); a new identity always can be activated. */
    Q_PROPERTY(bool identityReplaceable READ identityReplaceable NOTIFY changed)
    Q_PROPERTY(bool busy READ busy NOTIFY changed)
    /**
     * 当前进行中的操作（{kind, text}）。busy 只说明“有事在做”，这个说明“在做什么”：
     * 否则按钮变灰、点击无效，用户看不出是在工作还是已经卡死。空表示空闲。
     */
    Q_PROPERTY(QVariantMap activity READ activity NOTIFY changed)
    /** HOST-LANE-01: every operation in flight, by kind. Commands now overlap, so a control reads its own kind here. */
    Q_PROPERTY(QStringList activityKinds READ activityKinds NOTIFY changed)
    /** 现在点“开始连接”无效的原因；空表示可以点。 */
    Q_PROPERTY(QString connectionBlockReason READ connectionBlockReason NOTIFY changed)
    /** HOST-ACTIVITY-05: the saved activation is still being read from the system key store. */
    Q_PROPERTY(bool credentialsLoading READ credentialsLoading NOTIFY changed)
    /** HOST-ACTIVITY-05: a key store operation has been waiting long enough that macOS is likely asking the user. */
    Q_PROPERTY(bool awaitingSystemAuthorization READ awaitingSystemAuthorization NOTIFY changed)
    /** Claude Code 版本检测进行中：此时“未安装”只代表还没测完。 */
    Q_PROPERTY(bool claudeDetecting READ claudeDetecting NOTIFY changed)
    Q_PROPERTY(bool exiting READ exiting NOTIFY changed)
    Q_PROPERTY(bool exitApproved READ exitApproved NOTIFY exitReady)
    Q_PROPERTY(bool bridgeReady READ bridgeReady NOTIFY changed)
    Q_PROPERTY(bool desiredRunning READ desiredRunning NOTIFY changed)
    /** HOST-LIVE-01: the Host paused itself to apply a change and resumes once that change settles. */
    Q_PROPERTY(bool resumePending READ resumePending NOTIFY changed)
    Q_PROPERTY(bool autoStart READ autoStart NOTIFY changed)
    Q_PROPERTY(bool codexEnabled READ codexEnabled NOTIFY changed)
    Q_PROPERTY(bool kimiCodeAvailable READ kimiCodeAvailable NOTIFY changed)
    Q_PROPERTY(bool kimiCodeEnabled READ kimiCodeEnabled NOTIFY changed)
    Q_PROPERTY(bool kimiDesktopSupported READ kimiDesktopSupported NOTIFY changed)
    Q_PROPERTY(QString kimiCodeSource READ kimiCodeSource NOTIFY changed)
    Q_PROPERTY(QString kimiCodeState READ kimiCodeState NOTIFY changed)
    Q_PROPERTY(QString kimiCodeDesktopState READ kimiCodeDesktopState NOTIFY changed)
    Q_PROPERTY(bool dshEnabled READ dshEnabled NOTIFY changed)
    Q_PROPERTY(bool piIntegrationEnabled READ piIntegrationEnabled NOTIFY changed)
    Q_PROPERTY(bool openCodeTuiTabsSupported READ openCodeTuiTabsSupported NOTIFY changed)
    Q_PROPERTY(bool openCodeTuiTabsEnabled READ openCodeTuiTabsEnabled NOTIFY changed)
    Q_PROPERTY(bool claudeIntegrationEnabled READ claudeIntegrationEnabled NOTIFY changed)
    Q_PROPERTY(bool geminiMcpEnabled READ geminiMcpEnabled NOTIFY changed)
    Q_PROPERTY(bool geminiMcpAdminEnabled READ geminiMcpAdminEnabled NOTIFY changed)
    Q_PROPERTY(bool geminiMcpAgentOrchestrationEnabled READ geminiMcpAgentOrchestrationEnabled NOTIFY changed)
    Q_PROPERTY(QString geminiMcpAdminState READ geminiMcpAdminState NOTIFY changed)
    Q_PROPERTY(QString geminiMcpAdminError READ geminiMcpAdminError NOTIFY changed)
    Q_PROPERTY(QString geminiMcpState READ geminiMcpState NOTIFY changed)
    Q_PROPERTY(QString geminiMcpUrl READ geminiMcpUrl NOTIFY changed)
    Q_PROPERTY(QString geminiMcpError READ geminiMcpError NOTIFY changed)
    Q_PROPERTY(QString geminiMcpPairingCode READ geminiMcpPairingCode NOTIFY changed)
    Q_PROPERTY(int geminiMcpAuthorizedClients READ geminiMcpAuthorizedClients NOTIFY changed)
    Q_PROPERTY(QVariantList geminiMcpClients READ geminiMcpClients NOTIFY changed)
    Q_PROPERTY(bool claudeInstalled READ claudeInstalled NOTIFY changed)
    Q_PROPERTY(bool claudeCompatible READ claudeCompatible NOTIFY changed)
    Q_PROPERTY(QString claudeVersion READ claudeVersion NOTIFY changed)
    Q_PROPERTY(QString claudeMinimumVersion READ claudeMinimumVersion NOTIFY changed)
    Q_PROPERTY(QString claudeVersionError READ claudeVersionError NOTIFY changed)
    Q_PROPERTY(QString claudeLatestVersion READ claudeLatestVersion NOTIFY changed)
    Q_PROPERTY(QString claudeLatestError READ claudeLatestError NOTIFY changed)
    Q_PROPERTY(bool claudeLatestChecking READ claudeLatestChecking NOTIFY changed)
    Q_PROPERTY(bool claudeUpdateAvailable READ claudeUpdateAvailable NOTIFY changed)
    Q_PROPERTY(int cooldown READ cooldown NOTIFY cooldownChanged)
    Q_PROPERTY(int pairSeconds READ pairSeconds NOTIFY pairSecondsChanged)
    Q_PROPERTY(int runtimeCount READ runtimeCount NOTIFY changed)
    /** HOST-GUIDE-01: per-Agent backend facts of the running Host ({kind, ready, launchable, runtimeCount}); empty while paused. */
    Q_PROPERTY(QVariantList backends READ backends NOTIFY changed)
    Q_PROPERTY(QVariantMap agentEnablement READ agentEnablement NOTIFY agentEnablementChanged)
    Q_PROPERTY(QVariantMap agentVersionRequirements READ agentVersionRequirements NOTIFY changed)
    Q_PROPERTY(QVariantMap agentChanges READ agentChanges NOTIFY changed)
    Q_PROPERTY(bool agentChoicesAvailable READ agentChoicesAvailable NOTIFY changed)
    Q_PROPERTY(bool agentChoicesNeedRetry READ agentChoicesNeedRetry NOTIFY changed)
    Q_PROPERTY(QVariantMap activeAgentSessions READ activeAgentSessions NOTIFY changed)
    Q_PROPERTY(QVariantMap agySetup READ agySetup NOTIFY agySetupChanged)
    Q_PROPERTY(QVariantMap openClaw READ openClaw NOTIFY openClawChanged)
    Q_PROPERTY(QVariantMap openClawConnection READ openClawConnection NOTIFY changed)
    Q_PROPERTY(QVariantMap openClawNative READ openClawNative NOTIFY openClawNativeChanged)
    Q_PROPERTY(QString openClawNativeFeedback READ openClawNativeFeedback NOTIFY changed)
    Q_PROPERTY(QVariantMap hermesRemote READ hermesRemote NOTIFY hermesRemoteChanged)
    Q_PROPERTY(QVariantList devices READ devices NOTIFY changed)
    Q_PROPERTY(QVariantList agents READ agents NOTIFY changed)
    Q_PROPERTY(QVariantMap codexDesktop READ codexDesktop NOTIFY changed)
    Q_PROPERTY(QVariantMap agyDesktop READ agyDesktop NOTIFY changed)
    /** 终端 Codex 后端的后台准备（{state, message, receivedBytes, totalBytes}）：state 为 preparing / error；就绪后为空。 */
    Q_PROPERTY(QVariantMap codexTerminal READ codexTerminal NOTIFY changed)
    /** HOST-PREP-01/04/05: background preparation per kind ("codex", "claude", "dsh"); a kind is absent once ready. */
    Q_PROPERTY(QVariantMap preparations READ preparations NOTIFY changed)
    /** ADR-0076 DSH-DESKTOP-01: DeepSeek Desktop attach tier of the running Host ({state, reason, version}); empty while paused. */
    Q_PROPERTY(QVariantMap dshDesktop READ dshDesktop NOTIFY changed)
    /** DSH-DESKTOP-09: the Host UI open of DeepSeek Desktop: "idle", "opening", or "waiting" for the user to quit an instance Orbis did not open. */
    Q_PROPERTY(QString dshDesktopOpen READ dshDesktopOpen NOTIFY changed)
    Q_PROPERTY(QString agentInstallKind READ agentInstallKind NOTIFY changed)
    Q_PROPERTY(QString agentInstallStage READ agentInstallStage NOTIFY changed)
    Q_PROPERTY(QString agentInstallVersion READ agentInstallVersion NOTIFY changed)
    Q_PROPERTY(bool agentInstalling READ agentInstalling NOTIFY changed)
    Q_PROPERTY(QVariantList providers READ providers NOTIFY providersChanged)
    Q_PROPERTY(QVariantMap providerQuotas READ providerQuotas NOTIFY providersChanged)
    Q_PROPERTY(QString providerKind READ providerKind NOTIFY changed)
    Q_PROPERTY(QVariantList providerPresets READ providerPresets NOTIFY providerPresetsChanged)
    Q_PROPERTY(QString piDefaultProvider READ piDefaultProvider NOTIFY changed)
    Q_PROPERTY(QStringList checkingProviderIds READ checkingProviderIds NOTIFY changed)
    Q_PROPERTY(bool providerModelsLoading READ providerModelsLoading NOTIFY changed)
    Q_PROPERTY(QVariantMap codexAccounts READ codexAccounts NOTIFY accountsChanged)
    Q_PROPERTY(QVariantMap claudeAccounts READ claudeAccounts NOTIFY accountsChanged)
    Q_PROPERTY(QVariantMap autoSwitch READ autoSwitch NOTIFY autoSwitchChanged)
    Q_PROPERTY(QVariantMap claudeLogin READ claudeLogin NOTIFY claudeLoginChanged)
    Q_PROPERTY(bool accountSwitching READ accountSwitching NOTIFY accountsChanged)
    /** HOST-STAR-01: GitHub Star state ("checking", "notStarred", "web", "starring", "starred"). */
    Q_PROPERTY(QString githubStarState READ githubStarState NOTIFY githubStarChanged)
    Q_PROPERTY(bool githubStarPromptVisible READ githubStarPromptVisible NOTIFY githubStarChanged)
    Q_PROPERTY(bool githubStarPromptCompleted READ githubStarPromptCompleted NOTIFY githubStarChanged)
    Q_PROPERTY(QString githubStarNotice READ githubStarNotice NOTIFY githubStarChanged)
    Q_PROPERTY(bool githubStarHeaderVisible READ githubStarHeaderVisible NOTIFY githubStarChanged)
    Q_PROPERTY(QVariantMap resourceSnapshot READ resourceSnapshot NOTIFY resourcesChanged)
    Q_PROPERTY(bool resourcesLoading READ resourcesLoading NOTIFY resourcesChanged)
    Q_PROPERTY(bool resourceActionBusy READ resourceActionBusy NOTIFY resourcesChanged)
    Q_PROPERTY(QString resourceError READ resourceError NOTIFY resourcesChanged)
    Q_PROPERTY(QVariantMap agentExtensions READ agentExtensions NOTIFY agentExtensionsChanged)
    Q_PROPERTY(QVariantMap customAgents READ customAgents NOTIFY customAgentsChanged)
    Q_PROPERTY(QVariantMap hostBot READ hostBot NOTIFY hostBotChanged)
    Q_PROPERTY(QString selectedBotId READ selectedBotId NOTIFY selectedBotIdChanged)
    Q_PROPERTY(bool botConnectorTestBusy READ botConnectorTestBusy NOTIFY botConnectorTestChanged)
    Q_PROPERTY(QVariantMap botConnectorTestResult READ botConnectorTestResult NOTIFY botConnectorTestChanged)
    Q_PROPERTY(QString lastGeneratedWebhookSecret READ lastGeneratedWebhookSecret NOTIFY botConnectorSecretGenerated)
    Q_PROPERTY(QVariantMap tokenUsage READ tokenUsage NOTIFY tokenUsageChanged)
    Q_PROPERTY(bool tokenUsageLoading READ tokenUsageLoading NOTIFY tokenUsageChanged)
    Q_PROPERTY(QString tokenUsageError READ tokenUsageError NOTIFY tokenUsageChanged)
    Q_PROPERTY(QVariantMap desktopControl READ desktopControl NOTIFY changed)
    Q_PROPERTY(bool remoteDesktopEnabled READ remoteDesktopEnabled NOTIFY changed)
    Q_PROPERTY(bool remoteDesktopAllowInput READ remoteDesktopAllowInput NOTIFY changed)
    Q_PROPERTY(bool desktopNotificationsEnabled READ desktopNotificationsEnabled NOTIFY changed)
    Q_PROPERTY(QString mcpDesktopMode READ mcpDesktopMode NOTIFY changed)
    Q_PROPERTY(int remoteDesktopActiveCount READ remoteDesktopActiveCount NOTIFY changed)
    Q_PROPERTY(bool mcpDesktopActive READ mcpDesktopActive NOTIFY changed)
    Q_PROPERTY(bool macScreenRecordingGranted READ macScreenRecordingGranted NOTIFY macDesktopPermissionsChanged)
    Q_PROPERTY(bool macAccessibilityGranted READ macAccessibilityGranted NOTIFY macDesktopPermissionsChanged)
public:
    HostController(QString runtimeRoot, QString dataDir, QString hostStateDir, QString credentialDir = {}, bool automaticIntegrations = true, QObject *parent = nullptr);
    ~HostController() override;
    QString state() const { return m_state; }
    bool desiredRunning() const { return m_desiredRunning; }
    bool resumePending() const { return m_resumePending; }
    QString message() const { return m_message; }
    qint64 downloadReceived() const { return m_downloadReceived; }
    qint64 downloadTotal() const { return m_downloadTotal; }
    qint64 hostUpdateReceived() const { return m_hostUpdateReceived; }
    qint64 hostUpdateTotal() const { return m_hostUpdateTotal; }
    QString downloadLabel() const { return m_downloadLabel; }
    QString email() const { return m_email; }
    QString hostName() const { return m_hostName; }
    QString relayUrl() const { return m_settings.value("relayUrl", ORBIS_DEFAULT_RELAY).toString(); }
    QString hostId() const { return m_hostId; }
    QString qr() const { return m_qr; }
    QString appDownloadQr() const { return m_appDownloadQr; }
    QString iosAppDownloadQr() const { return m_iosAppDownloadQr; }
    QAbstractItemModel *logModel() { return &m_logs; }
    QString version() const { return orbisHostVersion(); }
    bool hostUpdateAvailable() const { return !m_updateVersion.isEmpty() && !m_updateInstallerUrl.isEmpty() && !m_updateChecksumUrl.isEmpty(); }
    QString hostUpdateVersion() const { return m_updateVersion; }
    bool hostUpdatePromptVisible() const { return m_hostUpdatePromptVisible; }
    bool hostUpdating() const { return m_updating; }
    bool hostCheckingUpdates() const { return m_updateCheckPending; }
    QVariantMap agentEntryOverrides() const;
    QString claudeCliIssue() const { return m_claudeCliIssue; }
    QVariantMap hermesCli() const { return m_hermesCli; }
    QVariantMap geminiWeb() const { return m_geminiWeb; }
    QString piEntry() const { return m_settings.value("piEntry").toString(); }
    QString codexEntry() const { return m_settings.value("codexEntry").toString(); }
    QString dshEntry() const { return m_settings.value("dshEntry").toString(); }
    QString dshWebUrl() const { return m_settings.value("dshWebUrl").toString(); }
    bool activated() const { return !m_credential.isEmpty(); }
    bool verificationRequired() const { return m_verificationRequired; }
    bool registrationAvailable() const { return m_registrationAvailable; }
    bool identityReplaceable() const { return m_bridgeReady && !activated() && (m_registrationRefused || !m_email.isEmpty()); }
    bool busy() const { return m_busy > 0 || m_activationIO > 0 || m_relaySelectionPending || m_exiting || m_updating; }
    QVariantMap activity() const;
    QStringList activityKinds() const;
    QString connectionBlockReason() const;
    bool credentialsLoading() const { return m_credentialsLoading; }
    bool awaitingSystemAuthorization() const { return m_systemAuthorizationWait; }
    bool claudeDetecting() const { return m_claudeDetecting; }
    bool exiting() const { return m_exiting; }
    bool exitApproved() const { return m_exitApproved; }
    bool bridgeReady() const { return m_bridgeReady; }
    bool autoStart() const { return m_settings.value("autoStart", false).toBool(); }
    bool kimiCodeAvailable() const { return !m_qaMode && m_kimiCodeSupported; }
    bool kimiCodeEnabled() const;
    bool agentEnabled(const QString &kind) const;
    bool kimiDesktopSupported() const { return kimiCodeAvailable() && m_kimiDesktopSupported; }
    QString kimiCodeSource() const { return m_settings.value("kimiCodeSource", m_kimiCodeDefaultSource).toString(); }
    QString kimiCodeState() const { return m_kimiCodeState; }
    QString kimiCodeDesktopState() const { return m_kimiCodeDesktopState; }
    bool codexEnabled() const { return m_settings.value("codexEnabled", true).toBool(); }
    bool dshEnabled() const { return m_settings.value("dshEnabled", false).toBool(); }
    bool piIntegrationEnabled() const { return m_settings.value("piIntegrationEnabled", true).toBool(); }
    bool openCodeTuiTabsSupported() const { return !m_qaMode && m_openCodeTuiTabsSupported; }
    bool openCodeTuiTabsEnabled() const { return m_openCodeTuiTabsEnabled; }
    bool claudeIntegrationEnabled() const { return m_settings.value("claudeIntegrationEnabled", true).toBool(); }
    bool geminiMcpEnabled() const { return m_settings.value("geminiMcpEnabled", false).toBool(); }
    // The latch reflects a live worker, never a saved preference.
    bool geminiMcpAdminEnabled() const { return m_geminiMcpElevated; }
    bool geminiMcpAgentOrchestrationEnabled() const {
        return m_geminiMcpAgentOrchestrationKnown
            ? m_geminiMcpAgentOrchestrationEnabled
            : m_settings.value("geminiMcpAgentOrchestrationEnabled", false).toBool();
    }
    QString geminiMcpAdminState() const { return m_geminiMcpAdminState; }
    QString geminiMcpAdminError() const { return m_geminiMcpAdminError; }
    QString geminiMcpState() const { return m_geminiMcpState; }
    QString geminiMcpUrl() const { return m_geminiMcpUrl; }
    QString geminiMcpError() const { return m_geminiMcpError; }
    QString geminiMcpPairingCode() const { return m_geminiMcpPairingCode; }
    int geminiMcpAuthorizedClients() const { return m_geminiMcpAuthorizedClients; }
    QVariantList geminiMcpClients() const { return m_geminiMcpClients; }
    bool claudeInstalled() const { return m_claudeInstalled; }
    bool claudeCompatible() const { return m_claudeCompatible; }
    QString claudeVersion() const { return m_claudeVersion; }
    QString claudeMinimumVersion() const { return m_claudeMinimumVersion; }
    QString claudeVersionError() const { return m_claudeVersionError; }
    QString claudeLatestVersion() const { return m_claudeLatestVersion; }
    QString claudeLatestError() const { return m_claudeLatestError; }
    bool claudeLatestChecking() const { return m_claudeLatestChecking; }
    bool claudeUpdateAvailable() const { return m_claudeUpdateAvailable; }
    int cooldown() const { return m_cooldown; }
    int pairSeconds() const;
    int runtimeCount() const { return m_runtimeCount; }
    QVariantList backends() const { return m_backends; }
    QVariantMap agentEnablement() const { return m_agentEnablement; }
    QVariantMap agentVersionRequirements() const { return m_agentVersionRequirements; }
    bool agentChoicesNeedRetry() const { return m_bridgeReady && m_agentChoiceRecheck && !m_agentReadPending; }
    bool agentChoicesAvailable() const { return m_bridgeReady && !busy() && !m_agentEnablement.isEmpty() && !m_agentChoiceRecheck; }
    QVariantMap agentChanges() const;
    QVariantMap activeAgentSessions() const { return m_activeAgentSessions; }
    QVariantMap agySetup() const { return m_agySetup; }
    QVariantMap openClaw() const { return m_openClaw; }
    QVariantMap openClawConnection() const { return m_openClawConnection; }
    QVariantMap openClawNative() const { return m_openClawNative; }
    QString openClawNativeFeedback() const { return m_openClawNativeFeedback; }
    QVariantMap hermesRemote() const { return m_hermesRemote; }
    QVariantList devices() const { return m_devices; }
    QVariantList agents() const { return m_agents; }
    QVariantMap codexDesktop() const { return m_codexDesktop; }
    QVariantMap agyDesktop() const { return m_agyDesktop; }
    QVariantMap codexTerminal() const { return m_preparations.value("codex").toMap(); }
    QVariantMap preparations() const { return m_preparations; }
    QVariantMap dshDesktop() const { return m_dshDesktop; }
    QString dshDesktopOpen() const { return m_dshDesktopOpen; }
    QString agentInstallKind() const { return m_agentInstallKind; }
    QString agentInstallStage() const { return m_agentInstallStage; }
    QString agentInstallVersion() const { return m_agentInstallVersion; }
    bool agentInstalling() const { return QStringList{"queued", "resolving", "downloading", "verifying", "activating", "restarting", "cancelling"}.contains(m_agentInstallStage); }
    QVariantList providers() const { return m_providers; }
    QVariantMap providerQuotas() const { return m_providerQuotas; }
    QString providerKind() const { return m_providerKind; }
    QVariantList providerPresets() const { return m_providerPresets; }
    QString piDefaultProvider() const { return m_piDefaultProvider; }
    QStringList checkingProviderIds() const;
    bool providerModelsLoading() const { return m_methods.values().contains("provider.models"); }
    QVariantMap codexAccounts() const { return m_codexAccounts; }
    QVariantMap claudeAccounts() const { return m_claudeAccounts; }
    QVariantMap autoSwitch() const { return m_autoSwitch; }
    QVariantMap claudeLogin() const { return m_claudeLogin; }
    bool accountSwitching() const { return m_accountSwitching; }
    QString githubStarState() const { return m_githubStarState; }
    bool githubStarPromptVisible() const { return m_githubStarPromptVisible; }
    bool githubStarPromptCompleted() const { return m_githubStarPromptCompleted; }
    QString githubStarNotice() const { return m_githubStarNotice; }
    bool githubStarHeaderVisible() const {
        return m_githubStarState == "notStarred" || m_githubStarState == "web" || m_githubStarState == "starring"
            || (m_githubStarState == "starred" && m_githubStarStarredInSession);
    }
    QVariantMap resourceSnapshot() const { return m_resourceSnapshot; }
    bool resourcesLoading() const { return m_resourcesReadPending; }
    bool resourceActionBusy() const { return m_resourceActionPending > 0; }
    QString resourceError() const { return m_resourceError; }
    QVariantMap agentExtensions() const { return m_agentExtensions; }
    QVariantMap customAgents() const { return m_customAgents; }
    QVariantMap hostBot() const { return m_hostBot; }
    QString selectedBotId() const { return m_selectedBotId; }
    bool botConnectorTestBusy() const { return m_botConnectorTestBusy; }
    QVariantMap botConnectorTestResult() const { return m_botConnectorTestResult; }
    QString lastGeneratedWebhookSecret() const { return m_lastGeneratedWebhookSecret; }
    QVariantMap tokenUsage() const { return m_tokenUsage; }
    bool tokenUsageLoading() const { return m_tokenUsagePending > 0; }
    QString tokenUsageError() const { return m_tokenUsageError; }
    QVariantMap desktopControl() const { return m_desktopControl; }
    bool remoteDesktopEnabled() const { return m_desktopControl.value("policy").toMap().value("enabled", true).toBool(); }
    bool remoteDesktopAllowInput() const { return m_desktopControl.value("policy").toMap().value("allowInput", true).toBool(); }
    bool desktopNotificationsEnabled() const { return m_desktopControl.value("policy").toMap().value("forwardNotifications", true).toBool(); }
    QString mcpDesktopMode() const { return m_desktopControl.value("policy").toMap().value("mcpMode", QStringLiteral("full_control")).toString(); }
    int remoteDesktopActiveCount() const { return m_desktopControl.value("activeSessionsCount", 0).toInt(); }
    bool mcpDesktopActive() const { return m_desktopControl.value("mcpActive", false).toBool(); }
    bool macScreenRecordingGranted() const { return m_macDesktopPermissions.screenRecording; }
    bool macAccessibilityGranted() const { return m_macDesktopPermissions.accessibility; }
    void setMacDesktopPermissionCallbacksForTest(
        std::function<MacDesktopPermissionStatus()> probe,
        std::function<bool(const QString &, const QUrl &)> opener) {
        m_macPermissionProbe = std::move(probe);
        m_macPermissionOpener = std::move(opener);
    }
    Q_INVOKABLE void requestCode(const QString &email);
    Q_INVOKABLE void activate(const QString &email, const QString &code);
    Q_INVOKABLE void activateWithoutEmail();
    Q_INVOKABLE void replaceIdentity();
    Q_INVOKABLE void refreshRegistrationPolicy();
    Q_INVOKABLE void startHost();
    Q_INVOKABLE void setAgentEnabled(const QString &kind, bool enabled, double expectedRevision = -1);
    Q_INVOKABLE void setAgentsEnabled(const QStringList &kinds, bool enabled, double expectedRevision = -1);
    Q_INVOKABLE void confirmAgentReviews();
    Q_INVOKABLE void dismissAgentReviews();
    Q_INVOKABLE void refreshAgentChoices();
    Q_INVOKABLE void saveAgyCredential(const QString &key, const QString &authMethod = QString(), const QString &project = QString(), const QString &location = QString());
    Q_INVOKABLE void startAgyLogin(const QString &authMethod, const QString &project = QString(), const QString &location = QString());
    Q_INVOKABLE void completeAgyLogin(const QString &code);
    Q_INVOKABLE void cancelAgyLogin();
    Q_INVOKABLE void retryAgySetup();
    Q_INVOKABLE void removeAgyCredential();
    Q_INVOKABLE void saveOpenClaw(const QString &url, const QString &token, const QString &access = {}, bool clearToken = false, const QString &auth = {});
    Q_INVOKABLE void reconnectOpenClaw();
    Q_INVOKABLE void readOpenClawNative();
    Q_INVOKABLE void applyOpenClawNative(const QVariantMap &changes);
    Q_INVOKABLE void saveHermesRemote(const QString &host, int port, const QString &profile);
    Q_INVOKABLE void reconnectHermesRemote();
    Q_INVOKABLE void stopHost();
    Q_INVOKABLE void pair();
    Q_INVOKABLE void cancelPair();
    Q_INVOKABLE void revoke(const QString &deviceId);
    Q_INVOKABLE void renameDevice(const QString &deviceId, const QString &label);
    Q_INVOKABLE void detectAgents(bool checkLatest = false);
    Q_INVOKABLE void updateAgent(const QString &kind);
    Q_INVOKABLE void installAllAgents(const QString &action);
    Q_INVOKABLE void activateInstallation(const QString &kind, const QString &id);
    Q_INVOKABLE void enableCodexTerminal();
    Q_INVOKABLE void setOpenCodeTuiTabs(bool enabled);
    Q_INVOKABLE void piCommand(const QString &action);
    Q_INVOKABLE void selectAgentEntry(const QString &kind, const QString &entry);
    Q_INVOKABLE void selectCodexEntry(const QString &entry);
    Q_INVOKABLE void cancelInstall();
    Q_INVOKABLE void loadProviders(const QString &kind);
    Q_INVOKABLE void reorderProviders(const QVariantList &ids);
    Q_INVOKABLE void editProvider(const QString &id);
    Q_INVOKABLE void presetProvider(const QString &id);
    Q_INVOKABLE void previewProvider(const QVariantMap &draft);
    Q_INVOKABLE void loadCodexPreferences();
    Q_INVOKABLE void saveCodexPreferences(const QVariantMap &preferences);
    Q_INVOKABLE void checkProvider(const QString &id);
    Q_INVOKABLE void querySubscription(const QString &id, const QString &kindOverride = QString());
    Q_INVOKABLE void fetchProviderModels(const QVariantMap &draft);
    Q_INVOKABLE void oauthAccount(const QString &operation, const QString &id = "");
    Q_INVOKABLE void loadAccounts(const QString &kind);
    Q_INVOKABLE void loadAutoSwitch();
    Q_INVOKABLE void setAutoSwitchEnabled(bool enabled);
    Q_INVOKABLE void setAccountPaused(const QString &kind, const QString &accountId, bool paused);
    Q_INVOKABLE void moveAccountOrder(const QString &kind, const QString &accountId, int delta, const QVariantList &currentIds = {});
    Q_INVOKABLE void selectAccount(const QString &kind, const QString &accountId = "");
    Q_INVOKABLE void renameAccount(const QString &kind, const QString &accountId, const QString &displayName);
    Q_INVOKABLE void removeAccount(const QString &kind, const QString &accountId);
    Q_INVOKABLE void startClaudeLogin(const QString &targetId = "");
    Q_INVOKABLE void cancelClaudeLogin();
    Q_INVOKABLE void startAgyAccountLogin(const QString &authMethod, const QString &gcpProject = "", const QString &gcpLocation = "", const QString &targetId = "", const QString &label = "");
    Q_INVOKABLE void saveAgyAccountCredential(const QString &key, const QString &authMethod, const QString &gcpProject = "", const QString &gcpLocation = "", const QString &label = "", const QString &accountId = "");
    Q_INVOKABLE void selectAgyAccount(const QString &accountId);
    Q_INVOKABLE void renameAgyAccount(const QString &accountId, const QString &label);
    Q_INVOKABLE void removeAgyAccount(const QString &accountId);
    Q_INVOKABLE void copyText(const QString &text);
    Q_INVOKABLE void openProvider(const QString &id);
    Q_INVOKABLE void saveProvider(const QVariantMap &draft);
    Q_INVOKABLE void switchProvider(const QString &id, bool enabled);
    Q_INVOKABLE void setDefaultProvider(const QString &id);
    Q_INVOKABLE void removeProvider(const QString &id);
    Q_INVOKABLE void copyProvider(const QString &id);
    Q_INVOKABLE void loadExtensions();
    Q_INVOKABLE void loadExtensionMcp(const QString &id);
    Q_INVOKABLE void saveExtensionMcp(const QVariantMap &draft);
    Q_INVOKABLE void deleteExtensionMcp(const QString &id);
    Q_INVOKABLE void toggleExtensionMcp(const QString &serverId, const QString &target, bool enabled);
    Q_INVOKABLE void installExtensionSkill(const QVariantMap &draft);
    Q_INVOKABLE void deleteExtensionSkill(const QString &id, bool keepSsotFiles = false);
    Q_INVOKABLE void toggleExtensionSkill(const QString &skillId, const QString &target, bool enabled);
    Q_INVOKABLE void setExtensionDeployMode(const QString &mode);
    Q_INVOKABLE void importExtensions(const QStringList &sources = {});
    Q_INVOKABLE void resyncExtensions(const QString &target = {});
    Q_INVOKABLE QString pickSkillDirectory();
    Q_INVOKABLE void refreshCustomAgents();
    Q_INVOKABLE void upsertCustomAgent(const QVariantMap &agent, bool allowOverwrite = true);
    Q_INVOKABLE void setCustomAgentEnabled(const QString &slug, bool enabled);
    Q_INVOKABLE void removeCustomAgent(const QString &slug);
    Q_INVOKABLE void importCustomAgentServers(const QString &jsonText);
    Q_INVOKABLE void reconnectCustomAgent(const QString &slug);
    Q_INVOKABLE void loadBot(const QString &botId = {});
    Q_INVOKABLE void selectBot(const QString &botId);
    Q_INVOKABLE void createBot(const QString &name = {}, const QString &templateId = {}, const QString &soul = {}, const QString &avatarColor = {}, const QString &avatarId = {}, const QVariantList &projectDirs = {}, const QString &engineKind = {});
    Q_INVOKABLE void deleteBot(const QString &botId);
    Q_INVOKABLE void saveBot(const QVariantMap &draft);
    Q_INVOKABLE void upsertBotConnector(const QVariantMap &payload);
    Q_INVOKABLE void removeBotConnector(const QString &connectorId);
    Q_INVOKABLE void testBotConnector(const QVariantMap &payload);
    Q_INVOKABLE void clearGeneratedWebhookSecret();
    Q_INVOKABLE void clearBotConnectorTestResult();
    Q_INVOKABLE void resetBotSession();
    Q_INVOKABLE void dismissBotItem(const QString &itemId);
    Q_INVOKABLE void clearCompletedBotItems();
    Q_INVOKABLE void watchBotSession(const QString &runtimeId, bool watch = true);
    Q_INVOKABLE void respondBotAction(const QString &itemId, const QString &actionRequestId, const QString &decision, const QString &optionId = {}, const QString &note = {});
    Q_INVOKABLE void respondBotDecision(const QString &decisionId, const QString &action, const QVariantList &optionIds = {}, const QString &note = {});
    Q_INVOKABLE void controlBot(const QString &action, const QString &itemId = {}, const QString &memoryEntry = {}, bool force = false, const QString &groupId = {}, const QString &nodeId = {});
    Q_INVOKABLE void upsertBotSchedule(const QString &botId, const QVariantMap &schedule);
    Q_INVOKABLE void toggleBotSchedule(const QString &botId, const QString &scheduleId, bool enabled);
    Q_INVOKABLE void deleteBotSchedule(const QString &botId, const QString &scheduleId);
    Q_INVOKABLE void runBotScheduleNow(const QString &botId, const QString &scheduleId);
    Q_INVOKABLE QString systemTimeZoneId() const;
    Q_INVOKABLE void readBotItemPreview(const QString &itemId, int generation);
    Q_INVOKABLE void openBotPath(const QString &path);
    Q_INVOKABLE QString pickBotWorktreeRoot(const QString &currentPath = {});
    Q_INVOKABLE QVariantList pickBotDirectories(const QString &currentPath = {});
    Q_INVOKABLE void restartDshServer();
    Q_INVOKABLE void openAgent(const QString &kind);
    Q_INVOKABLE void openGeminiWebExtensionFolder();
    Q_INVOKABLE void copyGeminiWebExtensionPath();
    Q_INVOKABLE void openGeminiWebExtensionSetup(const QString &browserKind = QString());
    Q_INVOKABLE void updateGeminiWebExtension(const QString &browserKind = QString());
    Q_INVOKABLE void openAgentTui(const QString &kind);
    Q_INVOKABLE void setAutoStart(bool enabled);
    Q_INVOKABLE void saveSettings(const QString &relay, bool startup, bool codex, const QString &name, bool dsh, const QString &dshUrl, bool piIntegration = true, bool claudeIntegration = true, const QString &kimiSource = QString());
    Q_INVOKABLE void diagnose();
    Q_INVOKABLE void exportDiagnostics();
    Q_INVOKABLE void copyDiagnostics();
    Q_INVOKABLE void setGeminiMcpEnabled(bool enabled);
    Q_INVOKABLE void setGeminiMcpAdminEnabled(bool enabled);
    Q_INVOKABLE void setGeminiMcpAgentOrchestrationEnabled(bool enabled);
    Q_INVOKABLE void cancelGeminiMcpAdminAuthorization();
    Q_INVOKABLE void copyGeminiMcpUrl();
    Q_INVOKABLE void copyGeminiMcpPairingCode();
    Q_INVOKABLE void regenerateGeminiMcpPairingCode();
    Q_INVOKABLE void revokeGeminiMcpGrants();
    Q_INVOKABLE void revokeGeminiMcpClient(const QString &clientId);
    Q_INVOKABLE void refreshDesktopControl(bool probe = false, bool restartIdleHelper = false);
    void recordWindowsProvisionDeclinedForCurrentHelper(const QString &helperPathOverride = {});
    void ensureWindowsSystemProvisionedOnLaunch(const QString &helperPathOverride = {}, bool verifyOnly = false);
    void notifyWindowsSystemProvisionedExternally(const QString &helperPathOverride = {});
    Q_INVOKABLE void setRemoteDesktopEnabled(bool enabled);
    Q_INVOKABLE void setRemoteDesktopAllowInput(bool allowInput);
    Q_INVOKABLE void setDesktopNotificationsEnabled(bool enabled);
    Q_INVOKABLE void setMcpDesktopMode(const QString &mode);
    Q_INVOKABLE void disconnectAllDesktopSessions();
    Q_INVOKABLE void refreshMacDesktopPermissions();
    Q_INVOKABLE bool openMacDesktopPermissionSettings(const QString &kind);
    Q_INVOKABLE void checkUpdates();
    Q_INVOKABLE void checkUpdatesIfStale();
    Q_INVOKABLE void checkAgentUpdatesIfStale();
    Q_INVOKABLE void updateHost();
    Q_INVOKABLE void confirmHostUpdate();
    Q_INVOKABLE void dismissHostUpdatePrompt();
    Q_INVOKABLE void deferHostUpdatePrompt();
    Q_INVOKABLE void requestExit();
    Q_INVOKABLE void confirmExit();
    Q_INVOKABLE void cancelExit();
    void requestInstallerExit();
    void prepareInstallerExit();
    void deferStartup() { m_deferStartup = true; }
    Q_INVOKABLE void openDownloads();
    Q_INVOKABLE void openDataDirectory();
    Q_INVOKABLE void starOnGitHub(bool fromPrompt = false);
    Q_INVOKABLE void openGitHubRepo();
    Q_INVOKABLE void dismissGitHubStarPrompt();
    Q_INVOKABLE void deferGitHubStarPrompt();
    Q_INVOKABLE void dismissGitHubStarNotice();
    Q_INVOKABLE void refreshResources(bool force = false);
    Q_INVOKABLE void runResourceAction(const QVariantMap &action);
    Q_INVOKABLE void clearResourceError();
    Q_INVOKABLE void loadTokenUsage(const QVariantMap &params = {});
    Q_INVOKABLE void syncTokenUsage(const QVariantMap &params = {});
    Q_INVOKABLE void clearTokenUsageError();
    Q_INVOKABLE void clearMessage();
    void shutdown();
#ifdef ORBIS_SMOKE_INTERACTION
    // Smoke-only (--smoke-test --smoke-guide): synthetic bridge lines go through the real reducer so the
    // guided overview renders each step without activating, connecting or pairing anything.
    void smokeReceive(const QJsonObject &line) { receiveLine(line); }
    void smokeActivation(bool running) { m_credential = "orbis_host_smoke"; m_desiredRunning = running; emit changed(); }
    void smokeAgents(const QVariantList &agents) { m_agents = agents; emit changed(); }
    void smokePauseForChange() { pauseForChange(); emit changed(); }
#endif
signals:
    void agentEntryFinished(const QString &kind, const QString &error);
    void changed();
    void geminiWebChanged();
    void cooldownChanged();
    void pairSecondsChanged();
    void agentEnablementChanged();
    void agentReviewsRequested(const QStringList &kinds, const QVariantList &reviews, double revision);
    void agentWriteFeedback(const QStringList &kinds, const QString &status, double revision);
    void agySetupChanged();
    void openClawChanged();
    void openClawNativeChanged();
    void hermesRemoteChanged();
    void providersChanged();
    void providerPresetsChanged();
    void accountsChanged();
    void autoSwitchChanged();
    void claudeLoginChanged();
    void paired();
    void providerDraftReady(const QVariantMap &draft);
    void providerPreviewReady(const QVariantMap &draft);
    void codexPreferencesReady(const QVariantMap &preferences);
    void codexPreferencesSaved();
    void providerModelsReady(const QVariantList &models);
    void oauthAccountResult(const QString &operation, const QVariant &value);
    void providerInfoReady(const QString &title, const QString &text);
    void providerSaved();
    void agentExtensionsChanged();
    void extensionMcpLoaded(const QVariantMap &detail);
    void extensionSaved(const QString &kind);
    void customAgentsChanged();
    void customAgentsSaved(const QString &action);
    void hostBotChanged();
    void botItemPreviewReady(int generation, const QString &itemId, const QVariantMap &preview);
    void selectedBotIdChanged();
    void botConnectorTestChanged();
    void botConnectorSaveFinished(const QString &error);
    void botConnectorSecretGenerated();
    void notification(const QString &title, const QString &body);
    void exitConfirmationRequested();
    void updateConfirmationRequested();
    void exitReady();
    void installerConfirmationRequested();
    void exitCancelled();
    void exitFailed();
    void githubStarChanged();
    void resourcesChanged();
    void tokenUsageChanged();
    void macDesktopPermissionsChanged();
private:
    friend class HostActivationTest;
    friend class HostQaActivationTest;
    friend class HostExitTest;
    friend class HostLiveChangeTest;
    friend class OverviewRowHoverTest;
    friend class OrbisBotDesktopTest;
    friend class TokenUsageDesktopTest;
    friend class MobileDownloadLayoutTest;
    friend class GitHubStarTest;
    friend class HostUpdatePromptTest;
    friend class TrayResourceMenuTest;
    friend class MacDesktopPermissionsTest;
public:
    enum class GitHubStarAction { Check, Star };
    struct GitHubStarCommandResult { bool launched = false; bool normalExit = false; int exitCode = -1; QString output; };
private:
    using Callback = std::function<void(const QJsonValue &)>;
    void launchBridge();
    bool configureBridge();
    QString resolveNodeProgram() const;
    void scheduleBridgeOutput();
    void drainBridgeOutput();
    void finishBridge(int code);
    void tick();
    void setCooldown(int seconds);
    void setPairing(QString qr, qint64 expiresAt = 0);
    void beginExit(const QString &installer = {});
    void finishExit();
    void failExit(const QString &message);
    void finishDamagedRuntimeExit(const QString &reason);
    /** Queues one bridge request and returns its id, or -1 when it was not sent. */
    int command(const QString &method, const QJsonObject &params = {}, Callback done = {});
    /** `next` runs once every request queued so far has settled, successfully or not (in any order). */
    void afterQueuedCommands(std::function<void()> next);
    bool hasPendingUpTo(int last) const;
    void runSettled();
    /** Replaces the in-flight text of `method` (a restart that reports its stages). */
    void updateActivity(const QString &method, const QString &text);
    void beginActivationIO();
    void endActivationIO();
    /** HOST-ACTIVITY-05: reads the saved activation on the credential worker instead of the UI thread. */
    void loadStoredActivation();
    void afterStoredActivation(std::function<void()> next);
    /** HOST-LIVE-01: pauses a running Host before a change it cannot apply live; false when it was not running. */
    bool pauseForChange();
    void resumeAfterChange();
    /** Paused Hosts have no reachable phones or sessions; drop the running service's facts with it. */
    void clearRunningFacts();
    enum class AgyVaultAction { Load, Save, Remove };
    using AgyVault = std::function<std::optional<QString>(AgyVaultAction, const QString &, const QString &)>;
    void runAgyVault(AgyVaultAction action, const QString &key, std::function<void(std::optional<QString>)> done);
    void loadAgyCredential();
    void applyAgyCredential(const QJsonValue &auth, const QString &verification = QString());
    QJsonObject agyAuthSettings(const QString &authMethod, const QString &project, const QString &location, const QString &key = {}) const;
    void persistAgyAuth(const QJsonObject &config);
    void finishAgyLogin(const QJsonValue &result);
    void finishAgySetup(const QJsonObject &info, const QString &verification = QString());
    void beginAgySetup();
    bool canEditAgySetup() const;
    void applyAgentEnablement(const QJsonObject &snapshot, bool announce = false);
    void applyAgentExtensions(const QJsonObject &snapshot);
    void applyCustomAgents(const QJsonObject &snapshot);
    void applyHostBot(const QJsonObject &snapshot, bool forceSwitch = false);
    void enqueueAgentChoices(const QStringList &kinds, bool enabled, double expectedRevision, bool batch);
    void pumpAgentChoices();
    void failAgentChoice();
    void receiveLine(const QJsonObject &line, const HostBridgeOutput::Status *projectedStatus = nullptr);
    /** `failed`, when given, replaces the user-facing error handling for a refused or unreachable request. */
    void api(const QString &endpoint, const QJsonObject &body, Callback done, std::function<void()> failed = {});
    QJsonObject withHostKey(QJsonObject body) const;
    void maybeRecoverWithHostKey();
    void bindHostKey();
    void saveActivation(const QJsonValue &value, const QString &successMessage, bool start = true);
    void restoreActivation(const QString &relay, std::function<void()> done);
    void invalidateActivation();
    /** `mailboxVerified`: the refused request carried a mailbox verification code. */
    void handleRegistrationError(const QJsonObject &result, bool mailboxVerified = false);
    void setMessage(const QString &message);
    void checkUpdatesInternal(bool announce);
    void applySiteUpdateDocument(const QJsonObject &result, bool announce);
    void evaluateHostUpdatePrompt();
    void checkGitHubStarred();
    void evaluateGitHubStarPrompt();
    void showGitHubStarNotice(const QString &text);
    void refreshDeviceUpdateIndicators();
    /** 开始/更新/结束一次下载进度（`total <= 0` 表示总大小未知）。 */
    void setDownload(const QString &label, qint64 received, qint64 total);
    void clearDownload();
    void setProviders(const QVariantList &providers);
    void setProviderPresets(const QVariantList &presets);
    void appendLog(QString message);
    QString selectWorkspace(const QString &kind);
    QJsonObject agentSettings() const;
    QString diagnostics() const;
    QString activationPath() const { return m_credentialDir + "/activation.dat"; }
    QString m_runtimeRoot, m_dataDir, m_hostStateDir, m_credentialDir;
    bool m_qaMode = false;
    QString m_qaRelay, m_qaCredential;
    QSettings m_settings;
    QThreadPool m_activationPool;
    int m_activationIO = 0, m_activationGeneration = 0, m_activationIOGeneration = 0;
    bool m_credentialsLoading = false, m_systemAuthorizationWait = false;
    QList<std::function<void()>> m_afterStoredActivation;
    using CredentialLoader = std::function<QJsonObject(const QString &, QString *)>;
    /** Test seam: replaces CredentialStore::load for the initial read; set before construction. */
    static inline CredentialLoader s_credentialLoader;
    bool m_relaySelectionPending = false;
    QProcess m_bridge;
    QProcess m_exitWorker;
    QTimer m_exitDeadline;
    QByteArray m_exitOutput, m_exitStderr;
    QString m_exitInstaller, m_exitError;
    bool m_exiting = false, m_updating = false, m_exitApproved = false, m_exitWorkerReady = false, m_exitWorkerDone = false;
    bool m_automaticIntegrations = true;
    bool m_deferStartup = false;
    bool m_installerOnly = false;
    int m_updateGeneration = 0;
    QList<QPointer<QNetworkReply>> m_updateReplies;
    std::function<bool(const QString &)> m_installLauncher;
    QNetworkAccessManager m_network;
    QTimer m_tick;
    HostBridgeOutput::State m_bridgeRead;
    QList<HostBridgeOutput::Frame> m_bridgeFrames;
    qsizetype m_nextBridgeFrame = 0;
    std::optional<int> m_bridgeExitCode;
    bool m_bridgeDrainScheduled = false, m_bridgeDraining = false, m_bridgeDecoding = false, m_bridgeOverflow = false;
    bool m_restoreBridgeAfterDrain = false, m_finishExitAfterDrain = false, m_tearingDown = false;
    QHash<int, Callback> m_pending;
    /** afterQueuedCommands continuations: each waits until no request up to its id is pending. */
    QList<QPair<int, std::function<void()>>> m_settled;
    QHash<int, QString> m_methods;
    QHash<int, QJsonObject> m_requestParams;
    /** 按提交顺序记录每个在途请求的可读说明，界面只展示最靠前的那条。 */
    QHash<int, QPair<QString, QString>> m_activity;
    QList<int> m_activityOrder;
    QVariantMap m_hermesCli;
    QString m_claudeCliIssue;
    bool m_claudeDetecting = false;
    int m_draftGeneration = 0;
    QString m_state = "stopped", m_message, m_email, m_hostName, m_hostId, m_credential, m_qr, m_appDownloadQr, m_iosAppDownloadQr, m_challenge, m_challengeEmail;
    DiagnosticLogModel m_logs;
    QVariantList m_devices, m_agents, m_backends;
    QVariantMap m_agentEnablement, m_agentVersionRequirements, m_activeAgentSessions;
    struct AgentChoice {
        QStringList kinds;
        bool target;
        bool batch;
        double expectedRevision;
        QVariantMap previous;
        QVariantMap reviews;
    };
    QList<AgentChoice> m_agentChoices;
    std::optional<AgentChoice> m_agentInFlight, m_agentReview;
    int m_agentWriteId = -1;
    bool m_agentChoiceRecheck = false, m_agentReadPending = false;
    QVariantMap m_agySetup;
    QString m_agyVaultPath;
    QThreadPool m_agyVaultPool;
    int m_agyBridgeGeneration = 0;
    AgyVault m_agyVaultForTest;
    QVariantMap m_openClaw;
    QVariantMap m_openClawConnection, m_openClawNative;
    QString m_openClawNativeFeedback;
    QVariantMap m_hermesRemote;
    QVariantMap m_codexDesktop, m_dshDesktop, m_agyDesktop;
    QVariantMap m_geminiWeb;
    QString m_kimiCodeState, m_kimiCodeDefaultSource = "web";
    QString m_kimiCodeDesktopState;
    bool m_kimiDesktopSupported = false;
    bool m_kimiCodeSupported = false;
    bool m_openCodeTuiTabsSupported = false, m_openCodeTuiTabsEnabled = false;
    /** 后台准备进度，按 kind 存放（Codex 可能是一次上百 MB 的下载，但都不阻塞中继连接）。 */
    QVariantMap m_preparations;
    QString m_dshDesktopOpen = "idle";
    QString m_agentInstallKind, m_agentInstallStage, m_agentInstallVersion;
    QVariantList m_providers;
    QVariantList m_providerPresets;
    QVariantMap m_providerQuotas;
    QVariantMap m_codexAccounts;
    QVariantMap m_claudeAccounts;
    QVariantMap m_autoSwitch;
    QVariantMap m_claudeLogin;
    bool m_accountSwitching = false;
    QString m_providerKind = "codex";
    QString m_piDefaultProvider;
    QVariantMap m_agentExtensions;
    QVariantMap m_customAgents;
    QVariantMap m_hostBot;
    QHash<QString, QVariantMap> m_botSnapshots;
    QSet<QString> m_prefetchedBotIds;
    QString m_selectedBotId = QStringLiteral("default");
    bool m_botConnectorTestBusy = false;
    QVariantMap m_botConnectorTestResult;
    QString m_lastGeneratedWebhookSecret;
    struct OptimisticAccountSelect {
        QString kind;
        QVariantMap previousAccounts;
    };
    QHash<int, OptimisticAccountSelect> m_optimisticAccountSelects;
    QHash<int, QVariantMap> m_optimisticAutoSwitchUpdates;
    struct OptimisticBotScheduleToggle {
        QString botId;
        QString scheduleId;
        QVariantMap previousSchedule;
        double baseRevision = -1.0;
    };
    QHash<int, OptimisticBotScheduleToggle> m_optimisticBotScheduleToggles;
    void restoreOptimisticBotScheduleToggle(const OptimisticBotScheduleToggle &entry);
    static constexpr int kBridgeHealthyResetTicks = 60;
    int m_nextId = 1, m_busy = 0, m_cooldown = 0, m_runtimeCount = 0, m_crashes = 0, m_bridgeHealthyTicks = 0;
    qint64 m_downloadReceived = -1, m_downloadTotal = 0;
    qint64 m_hostUpdateReceived = -1, m_hostUpdateTotal = 0;
    QString m_downloadLabel;
    int m_policyTicks = 0;
    qint64 m_pairExpires = 0;
    bool m_bridgeReady = false, m_shutdown = false, m_desiredRunning = false, m_resumePending = false;
    void applyGeminiMcpStatus(const QJsonObject &status);
    void applyDesktopControlStatus(const QJsonObject &status);
    QVariantMap m_desktopControl;
    MacDesktopPermissionStatus m_macDesktopPermissions;
    std::function<MacDesktopPermissionStatus()> m_macPermissionProbe;
    std::function<bool(const QString &, const QUrl &)> m_macPermissionOpener;
    std::function<bool(const QString &)> m_fileRevealOpener;
    bool m_geminiMcpAdminRequested = false;
    bool m_geminiMcpElevated = false;
    bool m_geminiMcpAgentOrchestrationKnown = false;
    bool m_geminiMcpAgentOrchestrationEnabled = false;
    QString m_geminiMcpAdminState = QStringLiteral("off"), m_geminiMcpAdminError;
    QString m_geminiMcpState = QStringLiteral("off"), m_geminiMcpUrl, m_geminiMcpError, m_geminiMcpPairingCode;
    int m_geminiMcpAuthorizedClients = 0;
    QVariantList m_geminiMcpClients;
    bool m_claudeInstalled = false;
    bool m_claudeCompatible = false;
    QString m_claudeVersion, m_claudeMinimumVersion, m_claudeVersionError;
    QString m_claudeLatestVersion, m_claudeLatestError;
    bool m_claudeLatestChecking = false, m_claudeUpdateAvailable = false;
    bool m_verificationRequired = true, m_registrationAvailable = false;
    bool m_recoverWithEmail = false;
    // HOST-ACT-15/16: Host key recovery state for the current Relay and Host ID.
    QString m_hostPub, m_keyBoundFor;
    bool m_hostKeyRecovery = false, m_registrationRefused = false, m_keyRecoveryArmed = true;
    int m_keyRecoveries = 0;
    QString m_siteUrl = QStringLiteral("https://orbising.com/v1/site");
    QString m_updateVersion, m_updateInstallerUrl, m_updateChecksumUrl, m_notifiedUpdateVersion;
    qint64 m_lastUpdateCheckAt = 0;
    int m_updateCheckTicks = 0;
    qint64 m_lastAgentUpdateCheckAt = 0;
    int m_agentUpdateCheckTicks = 0;
    bool m_updateCheckPending = false;
    bool m_hostUpdatePromptVisible = false;
    bool m_hostUpdatePromptDismissed = false;
    QString m_androidLatestVersion;
    int m_androidLatestVersionCode = 0;
    using GitHubStarRunner = std::function<GitHubStarCommandResult(GitHubStarAction)>;
    /** Test seam: replaces gh CLI execution; set before construction. */
    static inline GitHubStarRunner s_githubStarRunner;
    std::function<bool(const QUrl &)> m_githubUrlOpener;
    QThreadPool m_githubStarPool;
    QTimer m_githubStarNoticeTimer;
    QTimer m_githubStarPromptCompleteTimer;
    QString m_githubStarState = QStringLiteral("checking");
    QString m_githubStarNotice;
    bool m_githubStarCheckInFlight = false;
    bool m_githubStarPromptVisible = false;
    bool m_githubStarPromptCompleted = false;
    bool m_githubStarPromptDismissed = false;
    bool m_githubStarStarredInSession = false;
    struct WindowsProvisionOutcome {
        enum class Status { AlreadyProvisioned, NewlyProvisioned, SkippedDeclined, Cancelled, Failed, MissingHelper };
        Status status = Status::MissingHelper;
        int exitCode = 0;
    };
    struct WindowsProvisionHooks {
        std::function<bool(const QString &)> checkProvisioned;
        std::function<bool()> isProcessElevated;
        std::function<WindowsProvisionOutcome(const QString &, bool)> runProvision;
    };
    /** Test seam: replaces Win32 helper check/UAC elevation in unit tests; set before calling ensureWindowsSystemProvisionedOnLaunch. */
    static inline std::optional<WindowsProvisionHooks> s_windowsProvisionHooks;
    bool m_winProvisionInFlight = false;
    bool m_winProvisionCheckedInSession = false;
    bool m_restartIdleHelperOnBridgeReady = false;
    QVariantMap m_resourceSnapshot;
    QString m_resourceError;
    bool m_resourcesReadPending = false;
    int m_resourceActionPending = 0;
    QVariantMap m_tokenUsage;
    QString m_tokenUsageError;
    int m_tokenUsagePending = 0;
};
