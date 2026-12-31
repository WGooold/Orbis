#include "HostController.h"
#include <algorithm>
#include <cmath>
#include <memory>
#include <utility>
#include "CredentialStore.h"
#include "QaActivation.h"
#include "StartupSettings.h"
#include <QCoreApplication>
#include <QApplication>
#include <QClipboard>
#include <QDateTime>
#include <QTimeZone>
#include <QDesktopServices>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QFileDialog>
#include <QAbstractItemView>
#include <QListView>
#include <QTreeView>
#ifdef Q_OS_MACOS
#include "FolderPickerMac.h"
#endif
#ifdef Q_OS_WIN
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#endif
#include <QFutureWatcher>
#include <QPointer>
#include <QJsonArray>
#include <QJsonDocument>
#include <QNetworkReply>
#include <QRegularExpression>
#include <QSaveFile>
#include <QScopedValueRollback>
#include <QStandardPaths>
#include <QUrlQuery>
#include <QVersionNumber>
#include <QUuid>
#include <QCryptographicHash>
#include <QtConcurrentRun>

static QThreadPool *bridgeDecoderPool() {
    static auto pool = [] {
        auto worker = std::make_unique<QThreadPool>();
        worker->setMaxThreadCount(1);
        return worker;
    }();
    return pool.get();
}

static QThreadPool *windowsProvisionPool() {
    static auto pool = [] {
        auto worker = std::make_unique<QThreadPool>();
        worker->setMaxThreadCount(1);
        return worker;
    }();
    return pool.get();
}

static QString friendlyError(const QString &code) {
    static const QHash<QString, QString> messages{
        {"qq_email_required", "请填写有效的 @qq.com 邮箱"},
        {"registration_unavailable", "注册服务暂未启用：服务器尚未配置邮件发送服务。请稍后再试。"},
        {"email_verification_required", "服务器现在要求验证 QQ 邮箱，请获取验证码后重试"},
        {"verification_delivery_failed", "验证码发送失败，请稍后重试或联系服务维护者"},
        {"invalid_verification_code", "验证码错误、已过期或已使用，请重新获取"},
        {"host_already_registered", "这台电脑已有激活记录，请恢复激活"},
        {"code_cooldown", "验证码已发送，请等待 60 秒后再试"},
        {"too_many_requests", "请求次数过多，请稍后重试"},
        {"registration_busy", "注册服务繁忙，请稍后重试"},
        {"not_found", "服务器尚未支持邮箱注册，请更新 Relay 或检查服务器地址"}
    };
    return messages.value(code, code);
}

static bool validRelay(const QString &value) {
    QUrl url(value);
    return url.isValid() && !url.host().isEmpty() && url.userInfo().isEmpty() && !url.hasQuery() && !url.hasFragment()
        && (url.scheme() == "wss" || (url.scheme() == "ws" && (url.host() == "localhost" || url.host() == "127.0.0.1" || url.host() == "::1")));
}

static constexpr auto kGitHubRepo = "WGooold/Orbis";
static constexpr auto kGitHubRepoUrl = "https://github.com/WGooold/Orbis";
static constexpr int kGitHubStarTimeoutMs = 15000;
static constexpr int kGitHubStarNoticeHoldMs = 4000;
static constexpr qint64 kGitHubStarNagCooldownMs = 3LL * 24 * 60 * 60 * 1000;
static constexpr int kHostUpdateAutoCheckIntervalTicks = 4 * 60 * 60;
static constexpr qint64 kHostUpdateStaleCheckMs = 30LL * 60 * 1000;
static constexpr qint64 kHostUpdateNagCooldownMs = 24LL * 60 * 60 * 1000;
static constexpr int kAgentUpdateAutoCheckIntervalTicks = 2 * 60 * 60;
static constexpr qint64 kAgentUpdateStaleCheckMs = 30LL * 60 * 1000;
static constexpr qint64 kAgentUpdateRetryCooldownMs = 5LL * 60 * 1000;

#ifdef Q_OS_MACOS
static QString resolveWritableMacBundlePath(const QString &executablePath) {
    const QFileInfo exeInfo(executablePath);
    const QString canonicalExe = exeInfo.canonicalFilePath().isEmpty() ? exeInfo.absoluteFilePath() : exeInfo.canonicalFilePath();
    const int marker = canonicalExe.indexOf(QLatin1StringView("/Contents/MacOS/"));
    if (marker <= 0) return {};
    const QString bundlePath = canonicalExe.left(marker);
    if (!bundlePath.endsWith(QLatin1StringView(".app"))) return {};
    if (bundlePath.startsWith(QLatin1StringView("/Volumes/")) || bundlePath.contains(QLatin1StringView("/AppTranslocation/"))) return {};
    const QFileInfo bundleInfo(bundlePath);
    const QFileInfo parentInfo(bundleInfo.dir().absolutePath());
    if (!bundleInfo.exists() || !bundleInfo.isWritable() || !parentInfo.exists() || !parentInfo.isWritable()) return {};
    return bundlePath;
}

static bool launchMacDmgBundleUpdater(const QString &dmgPath, const QString &bundlePath, qint64 waitPid) {
    if (bundlePath.isEmpty() || !dmgPath.endsWith(QLatin1StringView(".dmg"), Qt::CaseInsensitive)) {
        return QProcess::startDetached(QStringLiteral("open"), {dmgPath});
    }
    const QString scriptPath = QFileInfo(dmgPath).dir().filePath(QStringLiteral("install-macos-update.sh"));
    static constexpr auto kScript = R"SH(#!/bin/sh
set -u
DMG_PATH="$1"
TARGET_APP="$2"
WAIT_PID="$3"

fallback_open_dmg() {
  /usr/bin/open "$DMG_PATH" >/dev/null 2>&1 || true
  exit 0
}

if [ ! -f "$DMG_PATH" ] || [ -z "$TARGET_APP" ]; then
  fallback_open_dmg
fi

i=0
while [ "$i" -lt 150 ] && kill -0 "$WAIT_PID" 2>/dev/null; do
  /bin/sleep 0.2
  i=$((i + 1))
done

PARENT_DIR=$(/usr/bin/dirname "$TARGET_APP")
if [ ! -w "$PARENT_DIR" ] || { [ -e "$TARGET_APP" ] && [ ! -w "$TARGET_APP" ]; }; then
  fallback_open_dmg
fi

MOUNT_DIR=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/orbis-dmg-mount.XXXXXX" 2>/dev/null || echo "")
if [ -z "$MOUNT_DIR" ]; then
  fallback_open_dmg
fi

cleanup_mount() {
  /usr/bin/hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || /usr/bin/hdiutil detach -force "$MOUNT_DIR" >/dev/null 2>&1 || true
  /bin/rmdir "$MOUNT_DIR" >/dev/null 2>&1 || true
}

if ! /usr/bin/hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MOUNT_DIR" >/dev/null 2>&1; then
  /bin/rmdir "$MOUNT_DIR" >/dev/null 2>&1 || true
  fallback_open_dmg
fi

SRC_APP=$(/usr/bin/find "$MOUNT_DIR" -maxdepth 1 -type d -name '*.app' | /usr/bin/head -n 1)
if [ -z "$SRC_APP" ] || ! /usr/bin/codesign --verify --deep --strict "$SRC_APP" >/dev/null 2>&1; then
  cleanup_mount
  fallback_open_dmg
fi

STAGE_APP="${TARGET_APP}.orbis-new.$$"
BACKUP_APP="${TARGET_APP}.orbis-old.$$"
/bin/rm -rf "$STAGE_APP" "$BACKUP_APP" >/dev/null 2>&1 || true

if ! /usr/bin/ditto "$SRC_APP" "$STAGE_APP" >/dev/null 2>&1 || ! /usr/bin/codesign --verify --deep --strict "$STAGE_APP" >/dev/null 2>&1; then
  /bin/rm -rf "$STAGE_APP" >/dev/null 2>&1 || true
  cleanup_mount
  fallback_open_dmg
fi
/usr/bin/xattr -dr com.apple.quarantine "$STAGE_APP" >/dev/null 2>&1 || true

if [ -e "$TARGET_APP" ]; then
  if ! /bin/mv "$TARGET_APP" "$BACKUP_APP"; then
    /bin/rm -rf "$STAGE_APP" >/dev/null 2>&1 || true
    cleanup_mount
    fallback_open_dmg
  fi
fi

if /bin/mv "$STAGE_APP" "$TARGET_APP"; then
  /bin/rm -rf "$BACKUP_APP" >/dev/null 2>&1 || true
  cleanup_mount
  /bin/rm -rf "$(/usr/bin/dirname "$DMG_PATH")" >/dev/null 2>&1 || true
  /usr/bin/open "$TARGET_APP" >/dev/null 2>&1 || true
  exit 0
fi

if [ -e "$BACKUP_APP" ]; then
  /bin/mv "$BACKUP_APP" "$TARGET_APP" >/dev/null 2>&1 || true
fi
/bin/rm -rf "$STAGE_APP" >/dev/null 2>&1 || true
cleanup_mount
fallback_open_dmg
)SH";
    QSaveFile scriptFile(scriptPath);
    if (!scriptFile.open(QIODevice::WriteOnly) || scriptFile.write(kScript) < 0 || !scriptFile.commit()) {
        return QProcess::startDetached(QStringLiteral("open"), {dmgPath});
    }
    QFile::setPermissions(scriptPath, QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner);
    if (QProcess::startDetached(QStringLiteral("/bin/sh"), {scriptPath, dmgPath, bundlePath, QString::number(waitPid)}, QDir::tempPath())) {
        return true;
    }
    return QProcess::startDetached(QStringLiteral("open"), {dmgPath});
}
#endif

static QString findGitHubCli() {
#ifdef Q_OS_WIN
    auto gh = QStandardPaths::findExecutable("gh.exe");
    if (!gh.isEmpty()) return gh;
    const QStringList candidates{
        QStringLiteral("C:/Program Files/GitHub CLI/gh.exe"),
        QDir(qEnvironmentVariable("LOCALAPPDATA")).filePath("Programs/GitHub CLI/gh.exe")
    };
#else
    auto gh = QStandardPaths::findExecutable("gh");
    if (!gh.isEmpty()) return gh;
    const QStringList candidates{
        QStringLiteral("/opt/homebrew/bin/gh"),
        QStringLiteral("/usr/local/bin/gh"),
        QStringLiteral("/opt/local/bin/gh"),
        QStringLiteral("/usr/bin/gh")
    };
#endif
    for (const auto &candidate : candidates) {
        const QFileInfo info(candidate);
        if (!candidate.isEmpty() && info.exists() && info.isExecutable()) return candidate;
    }
    return {};
}

static HostController::GitHubStarCommandResult runGitHubCliCommand(HostController::GitHubStarAction action) {
    HostController::GitHubStarCommandResult result;
    const auto gh = findGitHubCli();
    if (gh.isEmpty()) return result;
    QProcess process;
    auto env = QProcessEnvironment::systemEnvironment();
    env.insert(QStringLiteral("GH_PROMPT_DISABLED"), QStringLiteral("1"));
    env.insert(QStringLiteral("GH_TELEMETRY"), QStringLiteral("false"));
    process.setProcessEnvironment(env);
    process.setProgram(gh);
    if (action == HostController::GitHubStarAction::Check) {
        process.setArguments({"api", "--include", QStringLiteral("user/starred/%1").arg(QLatin1StringView(kGitHubRepo))});
    } else {
        process.setArguments({"api", "-X", "PUT", QStringLiteral("user/starred/%1").arg(QLatin1StringView(kGitHubRepo))});
    }
    process.start();
    if (!process.waitForStarted(3000)) return result;
    result.launched = true;
    if (!process.waitForFinished(kGitHubStarTimeoutMs)) {
        process.kill();
        process.waitForFinished(1000);
        return result;
    }
    result.normalExit = process.exitStatus() == QProcess::NormalExit;
    result.exitCode = process.exitCode();
    result.output = QString::fromUtf8(process.readAllStandardOutput()) + '\n' + QString::fromUtf8(process.readAllStandardError());
    return result;
}

static QString classifyGitHubStarCheck(const HostController::GitHubStarCommandResult &result) {
    if (!result.launched) return QStringLiteral("web");
    static const QRegularExpression okRe(QStringLiteral("HTTP/\\S+\\s+(?:200|204)\\b"));
    if (result.normalExit && result.exitCode == 0 && okRe.match(result.output).hasMatch()) {
        return QStringLiteral("starred");
    }
    static const QRegularExpression notFoundRe(QStringLiteral("HTTP(?:/\\S+)?\\s+404\\b"));
    if (notFoundRe.match(result.output).hasMatch()) {
        return QStringLiteral("notStarred");
    }
    return QStringLiteral("web");
}

HostController::HostController(QString runtimeRoot, QString dataDir, QString hostStateDir, QString credentialDir, bool automaticIntegrations, QObject *parent)
    : QObject(parent), m_runtimeRoot(std::move(runtimeRoot)), m_dataDir(std::move(dataDir)), m_hostStateDir(std::move(hostStateDir)), m_credentialDir(std::move(credentialDir)),
      m_settings(m_dataDir + "/settings.ini", QSettings::IniFormat) {
    m_activationPool.setMaxThreadCount(1);
    m_agyVaultPool.setMaxThreadCount(1);
    m_githubStarPool.setMaxThreadCount(1);
    m_githubUrlOpener = [](const QUrl &url) { return QDesktopServices::openUrl(url); };
    m_macPermissionProbe = []() { return queryMacDesktopPermissions(); };
    m_macPermissionOpener = [](const QString &kind, const QUrl &) {
        return requestAndOpenMacDesktopPermissionSettings(kind);
    };
#ifdef Q_OS_MACOS
    m_macDesktopPermissions = queryMacDesktopPermissions();
    if (qGuiApp) {
        connect(qGuiApp, &QGuiApplication::applicationStateChanged, this, [this](Qt::ApplicationState state) {
            if (state == Qt::ApplicationActive) {
                refreshMacDesktopPermissions();
            }
        });
    }
#else
    m_macDesktopPermissions = {true, true};
#endif
    m_githubStarNoticeTimer.setSingleShot(true);
    connect(&m_githubStarNoticeTimer, &QTimer::timeout, this, [this] {
        if (m_githubStarNotice.isEmpty()) return;
        m_githubStarNotice.clear();
        emit githubStarChanged();
    });
    m_githubStarPromptCompleteTimer.setSingleShot(true);
    connect(&m_githubStarPromptCompleteTimer, &QTimer::timeout, this, [this] {
        if (!m_githubStarPromptCompleted && !m_githubStarPromptVisible) return;
        m_githubStarPromptCompleted = false;
        m_githubStarPromptVisible = false;
        emit githubStarChanged();
    });
    m_automaticIntegrations = automaticIntegrations;
#ifdef ORBIS_QA_BUILD
    m_qaMode = true;
    QString qaError;
    const auto qa = QaActivation::load(m_runtimeRoot, &qaError);
    if (!qa || !QaActivation::prepareDirectories(m_dataDir)) {
        m_state = "error";
        setMessage(qa ? "无法创建数据目录" : qaError);
        return;
    }
    m_qaRelay = qa->relayUrl;
    m_settings.setValue("relayUrl", m_qaRelay);
    m_settings.setValue("autoStart", false);
    m_qaCredential = qa->credential;
    m_credential = m_qaCredential;
    m_credentialDir = m_dataDir;
    if (m_hostStateDir.isEmpty()) m_hostStateDir = m_dataDir + "/host";
    m_verificationRequired = false;
    m_automaticIntegrations = false;
#endif
    m_installLauncher = [](const QString &path) {
#ifdef Q_OS_MACOS
        return launchMacDmgBundleUpdater(path, resolveWritableMacBundlePath(QCoreApplication::applicationFilePath()), QCoreApplication::applicationPid());
#else
        return QProcess::startDetached(path, {
            "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOCLOSEAPPLICATIONS",
            "/ORBISHOSTCLOSED=1", "/ORBISRELAUNCH=1",
            QStringLiteral("/ORBISWAITPID=%1").arg(QCoreApplication::applicationPid())
        });
#endif
    };
    m_exitDeadline.setSingleShot(true);
    connect(&m_exitDeadline, &QTimer::timeout, this, [this] {
        m_exitError = "后台收尾超时，请重试；尚未安装更新";
        if (m_finishExitAfterDrain) failExit(m_exitError);
        else m_exitWorker.kill();
    });
    connect(&m_exitWorker, &QProcess::started, this, [this] {
        const QJsonObject request{{"bridgePid", double(m_bridge.processId())}, {"runtimeRoot", m_runtimeRoot},
            {"stateDir", m_hostStateDir}, {"integrations", m_automaticIntegrations}, {"externalDsh", !dshWebUrl().trimmed().isEmpty()}};
        m_exitWorker.write(QJsonDocument(request).toJson(QJsonDocument::Compact) + '\n');
    });
    connect(&m_exitWorker, &QProcess::readyReadStandardError, this, [this] {
        if (m_exitStderr.size() < 65536) m_exitStderr += m_exitWorker.readAllStandardError().left(65536 - m_exitStderr.size());
        else m_exitWorker.readAllStandardError();
    });
    connect(&m_exitWorker, &QProcess::readyReadStandardOutput, this, [this] {
        m_exitOutput += m_exitWorker.readAllStandardOutput();
        if (m_exitOutput.size() > HostBridgeOutput::readChunkBytes) {
            m_exitError = "后台收尾返回了过大的消息";
            m_exitOutput.clear();
            m_exitWorker.kill();
            return;
        }
        int newline;
        while ((newline = m_exitOutput.indexOf('\n')) >= 0) {
            const auto result = QJsonDocument::fromJson(m_exitOutput.left(newline)).object();
            m_exitOutput.remove(0, newline + 1);
            if (result.value("event") == "ready") {
                m_exitWorkerReady = true;
                if (m_bridge.state() == QProcess::Running) { command("shutdown"); m_bridge.closeWriteChannel(); }
                m_exitWorker.write("proceed\n"); m_exitWorker.closeWriteChannel();
            } else if (result.value("event") == "done") m_exitWorkerDone = true;
            else if (result.value("event") == "error") m_exitError = result.value("message").toString();
        }
    });
    connect(&m_exitWorker, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
        if (error != QProcess::FailedToStart) return;
        if (!m_installerOnly && !m_bridgeReady) {
            finishDamagedRuntimeExit(QStringLiteral("内置 Node.js 无法启动，已跳过旧版后台收尾"));
            return;
        }
        failExit("无法启动后台收尾程序，请修复 Host 安装后重试");
    });
    connect(&m_exitWorker, &QProcess::finished, this, [this](int code, QProcess::ExitStatus status) {
        if (m_exitStderr.size() < 65536) m_exitStderr += m_exitWorker.readAllStandardError().left(65536 - m_exitStderr.size());
        else m_exitWorker.readAllStandardError();
        const QString stderrText = QString::fromUtf8(m_exitStderr).trimmed();
        if (!stderrText.isEmpty()) appendLog(stderrText);
        if (code != 0 || status != QProcess::NormalExit || !m_exitWorkerDone) {
            const bool missingRuntimeModule = !m_exitWorkerReady && !m_exitWorkerDone && m_exitError.isEmpty()
                && (stderrText.contains(QLatin1StringView("ERR_MODULE_NOT_FOUND"))
                    || stderrText.contains(QLatin1StringView("MODULE_NOT_FOUND"))
                    || stderrText.contains(QLatin1StringView("ERR_INVALID_MODULE_SPECIFIER")));
            if (missingRuntimeModule && !m_installerOnly) {
                finishDamagedRuntimeExit(QStringLiteral("内置运行时文件缺失，已跳过旧版后台收尾"));
                return;
            }
            failExit(m_exitError.isEmpty() ? "后台收尾失败，请重试；尚未安装更新" : m_exitError);
            return;
        }
        // The helper may observe process exit before Qt has delivered the last pipe frames.
        if (m_bridge.state() != QProcess::NotRunning || m_bridgeExitCode) {
            m_finishExitAfterDrain = true;
            return;
        }
        m_exitDeadline.stop();
        finishExit();
    });
    QDir().mkpath(m_dataDir);
    if (m_credentialDir.isEmpty()) m_credentialDir = m_dataDir;
    QDir().mkpath(m_credentialDir);
    // HOST-ACTIVITY-05: the macOS Keychain may wait for the user to authorize this read (a locked
    // Keychain or a re-signed app). It used to run here on the UI thread, before the window existed.
    if (!m_qaMode) loadStoredActivation();
    connect(&m_bridge, &QProcess::started, this, [this] {
        command("initialize", {{"claudeIntegrationEnabled", m_automaticIntegrations && claudeIntegrationEnabled()}, {"dshEnabled", dshEnabled()}, {"codexEnabled", m_settings.contains("codexEnabled") && codexEnabled()},
            {"piIntegrationEnabled", m_settings.contains("piIntegrationEnabled") && piIntegrationEnabled()},
            {"geminiMcpAdminEnabled", geminiMcpEnabled() && m_settings.value("geminiMcpAdminEnabled", false).toBool()},
            {"geminiMcpAgentOrchestrationEnabled", m_settings.value("geminiMcpAgentOrchestrationEnabled", false).toBool()},
            {"legacyClaudeEnabled", m_settings.contains("claudeIntegrationEnabled") && claudeIntegrationEnabled()},
            {"legacyKimiEnabled", m_settings.contains("kimiCodeEnabled") ? QJsonValue(m_settings.value("kimiCodeEnabled").toBool()) : QJsonValue(QJsonValue::Null)},
            {"agentEntryOverrides", QJsonObject::fromVariantMap(agentEntryOverrides())},
            {"agyAuth", agyAuthSettings(m_settings.value("agyAuthMethod", "oauth-personal").toString(), {}, {})}}, [this](const QJsonValue &result) {
            const auto obj = result.toObject();
            const auto actualId = obj.value("hostId").toString();
            m_hostName = obj.value("hostName").toString(); m_appDownloadQr = obj.value("appDownloadQr").toString();
            m_iosAppDownloadQr = obj.value("iosAppDownloadQr").toString();
            m_hostPub = obj.value("hostPub").toString();
            m_devices = obj.value("devices").toArray().toVariantList();
            refreshDeviceUpdateIndicators();
            m_agentVersionRequirements = obj.value("agentVersionRequirements").toObject().toVariantMap();
            applyAgentEnablement(obj.value("agentEnablement").toObject());
            if (obj.value("agentExtensions").isObject()) applyAgentExtensions(obj.value("agentExtensions").toObject());
            if (obj.value("customAgents").isObject()) applyCustomAgents(obj.value("customAgents").toObject());
            if (obj.value("hostBot").isObject()) applyHostBot(obj.value("hostBot").toObject());
            if (obj.value("geminiMcp").isObject()) applyGeminiMcpStatus(obj.value("geminiMcp").toObject());
            if (obj.value("desktopControl").isObject()) applyDesktopControlStatus(obj.value("desktopControl").toObject());
            m_openClaw = obj.value("openClaw").toObject().toVariantMap();
            m_hermesRemote = obj.value("hermesRemote").toObject().toVariantMap();
            m_kimiCodeSupported = obj.value("kimiCodeSupported").toBool();
            m_openCodeTuiTabsSupported = obj.value("openCodeTuiTabsEnabled").isBool();
            m_openCodeTuiTabsEnabled = obj.value("openCodeTuiTabsEnabled").toBool();
            m_kimiDesktopSupported = obj.value("kimiDesktopSupported").toBool();
            m_kimiCodeDefaultSource = obj.value("kimiCodeDefaultSource").toString("web");
            m_bridgeReady = true;
            if (m_restartIdleHelperOnBridgeReady) {
                m_restartIdleHelperOnBridgeReady = false;
                refreshDesktopControl(true, true);
            }
            const auto agy = obj.value("agySetup").toObject();
            const auto stateDir = obj.value("stateDir").toString();
            // Scope the vault slot to the core's actual state directory, not the
            // activation directory shared by normal and preview desktop launches.
            m_agyVaultPath = QDir::isAbsolutePath(stateDir) && !stateDir.isEmpty()
                ? QDir(stateDir).filePath("antigravity-api-key.dat") : QString();
            finishAgySetup(agy);
            if (obj.value("autoSwitch").isObject()) {
                m_autoSwitch = obj.value("autoSwitch").toObject().toVariantMap();
                emit autoSwitchChanged();
            } else {
                loadAutoSwitch();
            }
            if (agy.value("source").toString() == "none") retryAgySetup();
            emit openClawChanged();
            emit hermesRemoteChanged();
            appendLog("Host 核心已就绪 · " + obj.value("nodeVersion").toString());
            detectAgents(true);
            checkUpdatesInternal(false);
            if (!s_githubStarRunner) checkGitHubStarred();
            // The stored activation names the Relay and Host ID to restore; it may still be waiting on the key store.
            afterStoredActivation([this, actualId] {
                if (!m_hostId.isEmpty() && m_hostId != actualId) { m_credential.clear(); setMessage("电脑身份与激活凭据不匹配，请重新验证邮箱"); }
                m_hostId = actualId;
                refreshRegistrationPolicy();
                restoreActivation(relayUrl(), [this] {
                    if (!m_deferStartup && activated() && m_settings.value("runHost", true).toBool()) startHost();
                });
                emit changed();
            });
            emit changed();
        });
    });
    connect(&m_bridge, &QProcess::readyReadStandardOutput, this, [this] {
        if (m_tearingDown) return;
        // QProcess buffers the pipe itself; contain a broken writer without silently
        // dropping command replies and leaving callers pending on the old process.
        if (!m_bridgeOverflow && m_bridge.bytesAvailable() > 8 * HostBridgeOutput::maxFrameBytes) {
            m_bridgeOverflow = true;
            m_bridge.kill();
        }
        scheduleBridgeOutput();
    });
    connect(&m_bridge, &QProcess::readyReadStandardError, this, [this] { appendLog(QString::fromUtf8(m_bridge.readAllStandardError()).trimmed()); });
    connect(&m_bridge, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
        if (error != QProcess::FailedToStart) return;
        m_state = "error";
        setMessage("无法启动内置 Host：" + m_bridge.errorString());
        if (m_finishExitAfterDrain) { m_bridgeExitCode = -1; scheduleBridgeOutput(); }
        if (!s_githubStarRunner) checkGitHubStarred();
    });
    connect(&m_bridge, &QProcess::finished, this, [this](int code, QProcess::ExitStatus) {
        if (m_tearingDown) { finishBridge(code); return; }
        m_bridgeExitCode = code;
        scheduleBridgeOutput();
    });
    connect(&m_tick, &QTimer::timeout, this, &HostController::tick);
    m_tick.start(1000);
    QTimer::singleShot(0, this, [this] {
        launchBridge();
        if (s_githubStarRunner || m_bridge.state() == QProcess::NotRunning) {
            checkGitHubStarred();
        }
    });
}

HostController::~HostController() { shutdown(); }
int HostController::pairSeconds() const { return int(qMax<qint64>(0, (m_pairExpires - QDateTime::currentMSecsSinceEpoch() + 999) / 1000)); }
void HostController::tick() {
    // HOST-PERF-02: countdowns don't invalidate the Host's unrelated QML bindings.
    if (m_cooldown > 0) setCooldown(m_cooldown - 1);
    if (!m_qr.isEmpty()) {
        if (pairSeconds() <= 0) cancelPair();
        else emit pairSecondsChanged();
    }
    if (!activated() && ++m_policyTicks >= 30) { m_policyTicks = 0; refreshRegistrationPolicy(); }
    if (m_bridgeReady && m_bridge.state() == QProcess::Running) {
        if (m_crashes > 0 && ++m_bridgeHealthyTicks >= kBridgeHealthyResetTicks) {
            m_crashes = 0;
            m_bridgeHealthyTicks = 0;
        }
    } else {
        m_bridgeHealthyTicks = 0;
    }
    if (!m_qaMode && !m_shutdown && !m_exiting && !m_updating && ++m_updateCheckTicks >= kHostUpdateAutoCheckIntervalTicks) {
        m_updateCheckTicks = 0;
        checkUpdatesInternal(false);
    }
    if (!m_qaMode && !m_shutdown && !m_exiting && !m_updating && ++m_agentUpdateCheckTicks >= kAgentUpdateAutoCheckIntervalTicks) {
        m_agentUpdateCheckTicks = 0;
        checkAgentUpdatesIfStale();
    }
}
void HostController::setCooldown(int seconds) {
    if (m_cooldown == seconds) return;
    m_cooldown = seconds;
    emit cooldownChanged();
}
void HostController::setPairing(QString qr, qint64 expiresAt) {
    if (qr.isEmpty()) expiresAt = 0;
    if (m_qr == qr && m_pairExpires == expiresAt) return;
    m_qr = std::move(qr);
    m_pairExpires = expiresAt;
    emit pairSecondsChanged();
}
void HostController::launchBridge() {
    if (m_shutdown || m_exiting || m_bridgeExitCode || m_bridge.state() != QProcess::NotRunning) return;
    if (!configureBridge()) return;
    m_bridge.start();
}
void HostController::scheduleBridgeOutput() {
    if (m_tearingDown || m_bridgeDrainScheduled || m_bridgeDecoding) return;
    m_bridgeDrainScheduled = true;
    QMetaObject::invokeMethod(this, &HostController::drainBridgeOutput, Qt::QueuedConnection);
}
void HostController::drainBridgeOutput() {
    m_bridgeDrainScheduled = false;
    if (m_tearingDown || m_bridgeDraining) return;
    const QScopedValueRollback draining(m_bridgeDraining, true);

    // HOST-PERF-04: one decode in flight. Apply complete messages in FIFO order,
    // yielding between bounded UI turns even if the child sent a burst of updates.
    QElapsedTimer turn;
    turn.start();
    if (!m_bridgeOverflow) {
        while (m_nextBridgeFrame < m_bridgeFrames.size()) {
            const auto frame = std::move(m_bridgeFrames[m_nextBridgeFrame++]);
            if (frame.oversized) setMessage("Host 返回了过大的消息");
            else receiveLine(frame.object, frame.status ? &*frame.status : nullptr);
            if (turn.hasExpired(2)) { scheduleBridgeOutput(); return; }
        }
    }
    m_bridgeFrames.clear();
    m_nextBridgeFrame = 0;
    if (m_bridgeOverflow || (m_bridgeRead.unread.isEmpty() && !m_bridge.bytesAvailable())) {
        if (m_bridgeExitCode) finishBridge(*m_bridgeExitCode);
        return;
    }

    auto chunk = m_bridgeRead.unread.isEmpty() ? m_bridge.read(HostBridgeOutput::readChunkBytes) : QByteArray{};
    auto *watcher = new QFutureWatcher<HostBridgeOutput::Batch>(this);
    m_bridgeDecoding = true;
    connect(watcher, &QFutureWatcher<HostBridgeOutput::Batch>::finished, this, [this, watcher] {
        m_bridgeDecoding = false;
        auto batch = watcher->result(); // The future already finished; this doesn't wait.
        watcher->deleteLater();
        if (m_tearingDown) return;
        m_bridgeRead = std::move(batch.next);
        m_bridgeFrames = std::move(batch.frames);
        scheduleBridgeOutput();
    });
    watcher->setFuture(QtConcurrent::run(bridgeDecoderPool(), [state = std::exchange(m_bridgeRead, {}), chunk = std::move(chunk)]() mutable {
        return HostBridgeOutput::decode(std::move(state), std::move(chunk));
    }));
}
void HostController::finishBridge(int code) {
    // Only retire the old core after its final complete replies. Incomplete EOF
    // tails never carry over into the next process.
    const bool overflow = std::exchange(m_bridgeOverflow, false);
    m_bridgeExitCode.reset();
    m_bridgeRead = {};
    m_bridgeFrames.clear();
    m_nextBridgeFrame = 0;
    m_agentVersionRequirements.clear();
    ++m_agyBridgeGeneration; m_agySetup.clear(); m_agyVaultPath.clear(); emit agySetupChanged();
    m_codexAccounts.clear(); m_claudeAccounts.clear(); m_optimisticAccountSelects.clear(); m_optimisticAutoSwitchUpdates.clear(); m_accountSwitching = false; emit accountsChanged();
    m_claudeLogin.clear(); emit claudeLoginChanged();
    m_agentEnablement.clear(); m_agentChoices.clear(); m_agentReview.reset(); m_agentInFlight.reset(); m_agentWriteId = -1; m_agentChoiceRecheck = false; m_agentReadPending = false;
    emit agentEnablementChanged();
    m_agentExtensions.clear(); emit agentExtensionsChanged();
    m_customAgents.clear(); emit customAgentsChanged();
    m_hostBot.clear(); emit hostBotChanged();
    m_kimiCodeSupported = false;
    m_openCodeTuiTabsSupported = m_openCodeTuiTabsEnabled = false;
    m_bridgeReady = false; m_bridgeHealthyTicks = 0; m_desiredRunning = false; m_githubStarCheckInFlight = false; m_pending.clear(); m_methods.clear(); m_requestParams.clear(); ++m_draftGeneration; m_busy = 0; setPairing({});
    applyGeminiMcpStatus({});
    // 在途命令、插件登记和接入状态都属于已经退出的内核。
    m_activity.clear(); m_activityOrder.clear(); m_claudeDetecting = false; m_claudeCliIssue.clear(); m_hermesCli.clear(); m_agents.clear();
    m_preparations.clear();
    m_settled.clear(); m_resumePending = false; m_relaySelectionPending = false; clearRunningFacts();
    m_codexDesktop.clear();
    m_agyDesktop.clear();
    if (!m_geminiWeb.isEmpty()) { m_geminiWeb.clear(); emit geminiWebChanged(); }
    m_dshDesktopOpen = "idle";
    m_claudeInstalled = false;
    m_claudeCompatible = false;
    m_claudeVersion.clear(); m_claudeMinimumVersion.clear(); m_claudeVersionError.clear();
    m_claudeLatestVersion.clear(); m_claudeLatestError.clear();
    m_claudeLatestChecking = false; m_claudeUpdateAvailable = false;
    m_lastAgentUpdateCheckAt = 0; m_agentUpdateCheckTicks = 0;
    if (agentInstalling()) m_agentInstallStage = "error";
    clearDownload();
    if (std::exchange(m_finishExitAfterDrain, false)) {
        m_exitDeadline.stop();
        finishExit();
        return;
    }
    if (std::exchange(m_restoreBridgeAfterDrain, false)) { launchBridge(); return; }
    if (m_shutdown) return;
    m_state = "error";
    setMessage(overflow ? QString("Host 输出积压过多，已停止内核") : QString("Host 核心已退出（%1）").arg(code));
    if (++m_crashes <= 3) QTimer::singleShot(3000 * m_crashes, this, [this] { if (!m_shutdown) launchBridge(); });
}
QString HostController::resolveNodeProgram() const {
#ifdef Q_OS_WIN
    QString node = m_runtimeRoot + "/node/node.exe";
    if (!QFile::exists(node)) node = QStandardPaths::findExecutable("node.exe");
#else
    QString node = m_runtimeRoot + "/node/node";
    if (!QFile::exists(node)) node = QStandardPaths::findExecutable("node");
#endif
    return node;
}
bool HostController::configureBridge() {
    const QString node = resolveNodeProgram();
    const auto entry = m_runtimeRoot + "/packages/host/dist/desktop-bridge.js";
    if (node.isEmpty() || !QFile::exists(entry)) { m_state = "error"; setMessage("安装不完整：未找到内置 Host 或 Node.js，请重新安装客户端"); return false; }
    auto env = m_qaMode ? QaActivation::processEnvironment(m_runtimeRoot, m_dataDir, m_hostStateDir)
                        : QProcessEnvironment::systemEnvironment();
    if (!m_hostStateDir.isEmpty()) env.insert("ORBIS_HOST_STATE_DIR", m_hostStateDir);
    env.insert("ORBIS_HOST_DIR", QCoreApplication::applicationDirPath());
    m_bridge.setProcessEnvironment(env);
    m_bridge.setWorkingDirectory(m_runtimeRoot);
    m_bridge.setProgram(node);
    QStringList bridgeArgs;
    const QString nodeOptions = env.value(QStringLiteral("NODE_OPTIONS"));
    if (!nodeOptions.contains(QStringLiteral("--max-old-space-size"))
        && !nodeOptions.contains(QStringLiteral("--max_old_space_size"))) {
        bridgeArgs << QStringLiteral("--max-old-space-size=2048");
    }
    bridgeArgs << entry;
    m_bridge.setArguments(bridgeArgs);
    return true;
}
static bool isProviderBackgroundRequest(const QString &method) {
    return method == "provider.check" || method == "provider.models" || method == "provider.accounts.state"
        || method == "provider.autoSwitch.state" || method == "provider.autoSwitch.update"
        || method == "provider.claude.login.start" || method == "provider.claude.login.cancel";
}
/**
 * HOST-LANE-01: requests the bridge runs beside connection commands (desktop-command-lanes.ts). They do
 * not grey out unrelated controls; their own controls read activityKinds instead.
 */
static bool isBackgroundRequest(const QString &method) {
    return isProviderBackgroundRequest(method) || method == "bot.read" || method == "bot.item.preview" || method == "bot.connector.test" || method == "extensions.read" || method == "extensions.mcp.get" || method == "customAgents.read" || method == "detect" || method == "updateAgent" || method == "installAll" || method == "activateInstallation" || method == "selectAgentEntry" || method == "selectCodexEntry" || method == "resources.read" || method == "resources.action" || method == "usage.read" || method == "usage.sync" || method.startsWith("agent.enablement.") || method.startsWith("agy.setup.") || method.startsWith("agy.accounts.") || method.startsWith("github.star.") || method == "openclaw.config.read" || method.startsWith("desktopControl.") || method.startsWith("geminiMcp.") || method.startsWith("geminiWeb.");
}
/**
 * 每个桥命令在界面上叫什么。返回空 = 不值得单独提示（Agent 安装/更新有自己一套进度 UI）。
 * 目的只有一个：按钮因为 busy 变灰时，用户能读到“正在做什么”。
 */
static QPair<QString, QString> activityFor(const QString &method, const QJsonObject &params) {
    if (method == "initialize") return { "core", "正在启动 Host 核心" };
    if (method == "start") return { "connect", "正在连接中继" };
    if (method == "stop") return { "connect", "正在暂停连接" };
    if (method == "detect") return { "agents", params.value("checkLatest").toBool() ? "正在检查 Agent 更新" : "正在检测 Agent" };
    if (method == "pair") return { "pair", "正在生成二维码" };
    // Registration runs over HTTP (api()); activation I/O has its own state, not a bridge command.
    if (method == "replaceIdentity") return { "activation", "正在重新登记这台电脑" };
    if (method == "restartDshServer") return { "dsh", "正在重启 DSH Server" };
    // Not "agents": rows read that kind as "detection in progress", which a version switch is not.
    if (method == "selectAgentEntry") return { "agentEntry", "正在验证 Agent 路径" };
    if (method == "activateInstallation") return { "agentVersion", "正在切换 Agent 版本" };
    if (method == "claudeIntegration") return { "claude", "正在更新 Claude Code 插件" };
    if (method == "revoke" || method == "renameDevice") return { "device", "正在保存设备变更" };
    if (method.startsWith("agent.enablement.write")) return { "agentEnablement", "正在保存 Agent 设置" };
    if (method == "openclaw.save") return { "openClaw", "正在保存 OpenClaw 配置" };
    if (method == "openclaw.config.read") return { "openClawConfig", "正在读取 Gateway 配置" };
    if (method == "openclaw.config.apply") return { "openClawConfig", "正在应用 Gateway 配置" };
    if (method == "hermes.remote.save") return { "hermesRemote", "正在保存 Hermes SSH 配置" };
    if (method == "rename") return { "host", "正在保存电脑名称" };
    if (method.startsWith("provider.")) {
        if (method.startsWith("provider.accounts.") || method.startsWith("provider.autoSwitch.")) return {};
        if (method == "provider.save") return { "provider", "正在保存供应商" };
        if (method == "provider.saveCodexPreferences") return { "provider", "正在保存通用配置" };
        if (method == "provider.default") return { "provider", "正在设置默认供应商" };
        if (method == "provider.switch") return { "provider", "正在切换供应商" };
        if (method == "provider.remove") return { "provider", "正在删除供应商" };
        if (method == "provider.open") return { "provider", "正在打开供应商" };
        if (method == "provider.copy") return { "provider", "正在复制供应商" };
        // Reads have their own kind: an empty list shows as loading, and the list caption only names changes.
        return { "providerList", "正在读取供应商配置" };
    }
    if (method.startsWith("extensions.")) {
        if (method == "extensions.read" || method == "extensions.mcp.get") return { "extensionsRead", "正在读取扩展配置" };
        if (method == "extensions.import") return { "extensions", "正在导入扩展配置" };
        if (method == "extensions.resync") return { "extensions", "正在同步扩展配置" };
        return { "extensions", "正在保存扩展设置" };
    }
    if (method.startsWith("customAgents.")) {
        if (method == "customAgents.read") return { "customAgentsRead", "正在读取接入 Agent" };
        if (method == "customAgents.importAgentServers") return { "customAgents", "正在导入 agent_servers 配置" };
        if (method == "customAgents.reconnect") return { "customAgents", "正在重连接入 Agent" };
        return { "customAgents", "正在保存接入 Agent" };
    }
    if (method.startsWith("bot.")) {
        if (method == "bot.read") return { "botRead", "正在读取 Bot 状态" };
        if (method == "bot.item.preview") return { "botPreview", "正在读取原会话" };
        if (method == "bot.reset") return { "bot", "正在开启新 Bot 对话" };
        if (method == "bot.connector.upsert") return { "bot", "正在保存渠道配置" };
        if (method == "bot.connector.remove") return { "bot", "正在删除渠道" };
        if (method == "bot.connector.test") return { "botConnectorTest", "正在测试渠道连接" };
        if (method == "bot.control") {
            const QString act = params.value("action").toString();
            if (act == "run_schedule_now") return { "bot", "正在触发定时任务" };
            if (act == "upsert_schedule") return { "bot", "正在保存定时任务" };
            if (act == "delete_schedule") return { "bot", "正在删除定时任务" };
            if (act == "toggle_schedule") return { "bot", "正在更新定时任务" };
        }
        return { "bot", "正在保存 Bot 设置" };
    }
    return {};
}
QVariantMap HostController::activity() const {
    if (m_activityOrder.isEmpty()) return {};
    // Commands no longer finish in submission order (HOST-LANE-01). The connection card names the
    // connection first; a detection that started earlier keeps running beside it.
    auto id = m_activityOrder.first();
    for (const auto candidate : m_activityOrder) {
        const auto kind = m_activity.value(candidate).first;
        if (kind == "core" || kind == "connect" || kind == "pair") { id = candidate; break; }
    }
    const auto entry = m_activity.value(id);
    if (entry.first.isEmpty() && entry.second.isEmpty()) return {};
    return { { "kind", entry.first }, { "text", entry.second } };
}
QStringList HostController::activityKinds() const {
    QStringList kinds;
    for (const auto id : m_activityOrder) {
        const auto kind = m_activity.value(id).first;
        if (!kind.isEmpty() && !kinds.contains(kind)) kinds.append(kind);
    }
    return kinds;
}
void HostController::updateActivity(const QString &method, const QString &text) {
    for (auto it = m_methods.cbegin(); it != m_methods.cend(); ++it) {
        if (it.value() == method && m_activity.contains(it.key())) m_activity[it.key()].second = text;
    }
}
/**
 * 与 startHost() 的守卫逐条对应，只用于告诉用户“现在为什么点了没用”。
 * m_desiredRunning 表示已经在跑，不算阻塞。
 */
QString HostController::connectionBlockReason() const {
    if (m_exiting) return "正在退出";
    // A core that exited (crashed repeatedly, or an incomplete install) is not "starting"; its message says why.
    if (!m_bridgeReady) return m_state == "error" ? "Host 核心未运行" : "Host 核心正在启动";
    if (m_activationIO > 0) return m_systemAuthorizationWait ? "正在等待系统授权" : "正在读取激活信息";
    if (m_relaySelectionPending) return "正在切换中继服务器";
    if (!activated()) return "请先激活这台电脑";
    return {};
}
QStringList HostController::checkingProviderIds() const {
    QStringList ids;
    for (auto it = m_methods.cbegin(); it != m_methods.cend(); ++it) {
        const auto params = m_requestParams.value(it.key());
        if (it.value() == "provider.check" && params.value("kind").toString() == m_providerKind) ids.append(params.value("id").toString());
    }
    return ids;
}
int HostController::command(const QString &method, const QJsonObject &params, Callback done) {
    if (m_exiting && method != "shutdown") return -1;
    if (m_bridge.state() != QProcess::Running) { setMessage("Host 核心尚未就绪"); return -1; }
    int id = m_nextId++;
    m_pending.insert(id, std::move(done)); m_methods.insert(id, method);
    if (method != "openclaw.save" && method != "hermes.remote.save" && !method.startsWith("agy.setup.") && !method.startsWith("agy.accounts.") && !method.startsWith("bot.connector.")) m_requestParams.insert(id, params);
    if (!isBackgroundRequest(method)) ++m_busy;
    const auto activity = activityFor(method, params);
    if (!activity.first.isEmpty() || !activity.second.isEmpty()) { m_activity.insert(id, activity); m_activityOrder.append(id); }
    m_bridge.write(QJsonDocument(QJsonObject{{"id", id}, {"method", method}, {"params", params}}).toJson(QJsonDocument::Compact) + '\n');
    emit changed();
    return id;
}
void HostController::afterQueuedCommands(std::function<void()> next) {
    // HOST-LANE-01: the bridge answers connection and background commands out of submission order, so
    // the last request settling no longer means the earlier ones did. Wait for every request sent so far.
    const int last = m_nextId - 1;
    if (!hasPendingUpTo(last)) { next(); return; }
    m_settled.append({ last, std::move(next) });
}
bool HostController::hasPendingUpTo(int last) const {
    for (auto it = m_pending.cbegin(); it != m_pending.cend(); ++it) if (it.key() <= last) return true;
    return false;
}
void HostController::runSettled() {
    // A continuation may queue more commands and more continuations; take only those that are due now.
    for (int index = 0; index < m_settled.size();) {
        if (hasPendingUpTo(m_settled.at(index).first)) { ++index; continue; }
        auto next = m_settled.takeAt(index).second;
        next();
        index = 0;
    }
}
bool HostController::pauseForChange() {
    if (!m_desiredRunning) return false;
    m_desiredRunning = false; m_resumePending = true; setPairing({});
    command("stop");
    return true;
}
void HostController::resumeAfterChange() {
    if (!m_resumePending) return;
    m_resumePending = false;
    // A previously used Relay resumes with its own credential; a new one needs activation.
    startHost();
    emit changed();
}
void HostController::clearRunningFacts() {
    // Desktop connections belong to this Host run; their lifecycles report again on the next start.
    m_backends.clear(); m_activeAgentSessions.clear(); m_runtimeCount = 0; m_codexDesktop.clear(); m_dshDesktop.clear(); m_agyDesktop.clear();
    if (!m_geminiWeb.isEmpty()) { m_geminiWeb.clear(); emit geminiWebChanged(); }
    m_kimiCodeState.clear(); m_kimiCodeDesktopState.clear();
    m_openClawConnection.clear();
    if (!m_openClawNative.isEmpty()) { m_openClawNative.clear(); emit openClawNativeChanged(); }
    // 终端 Codex 与 DeepSeek 后端的准备属于这一次运行：停了就不再有“正在准备”。
    // Claude 插件登记属于 Host 核心本身，暂停连接不影响它。
    m_preparations.remove("codex"); m_preparations.remove("dsh");
    QVariantList devices;
    for (const auto &entry : m_devices) { auto device = entry.toMap(); device.insert("path", "offline"); devices.append(device); }
    m_devices = devices;
}
void HostController::receiveLine(const QJsonObject &line, const HostBridgeOutput::Status *projectedStatus) {
    if (line.contains("id")) {
        int id = line.value("id").toInt();
        if (!m_pending.contains(id)) return;
        auto callback = m_pending.take(id); auto method = m_methods.take(id); const auto params = m_requestParams.take(id);
        if (!isBackgroundRequest(method)) m_busy = qMax(0, m_busy - 1);
        if (m_activity.remove(id)) m_activityOrder.removeAll(id);
        if (line.contains("error") && (method.startsWith("agy.setup.") || method.startsWith("github.star."))) {
            // Credential operations report a local, fixed status code, never arbitrary bridge error text.
            static const QStringList kAllowedAgyErrorCodes{
                QStringLiteral("profileBusy"), QStringLiteral("agentEnabled"), QStringLiteral("loginBusy"),
                QStringLiteral("cliMissing"), QStringLiteral("cliIncompatible"), QStringLiteral("loginStartFailed"),
                QStringLiteral("loginExpired"), QStringLiteral("invalidCode"), QStringLiteral("invalid"),
                QStringLiteral("rejected"), QStringLiteral("unavailable"), QStringLiteral("loginFailed"),
                QStringLiteral("applyError")
            };
            const auto code = method.startsWith("agy.setup.") ? line.value("code").toString() : QString();
            if (callback) callback(kAllowedAgyErrorCodes.contains(code) ? QJsonValue(QJsonObject{{"errorCode", code}}) : QJsonValue());
        } else if (line.contains("error")) {
            if (method.startsWith("agent.enablement.write")) failAgentChoice();
            else if (method == "agent.enablement.read") m_agentReadPending = false;
            if (method == "start") { m_desiredRunning = false; m_state = "error"; }
            if (method == "updateAgent" || method == "installAll") { if (m_agentInstallStage != "cancelled") m_agentInstallStage = "error"; clearDownload(); detectAgents(); }
            if (method == "resources.read") {
                m_resourcesReadPending = false;
                m_resourceError = line.value("error").toString();
                emit resourcesChanged();
            }
            if (method == "usage.read" || method == "usage.sync") {
                m_tokenUsagePending = qMax(0, m_tokenUsagePending - 1);
                m_tokenUsageError = line.value("error").toString();
                emit tokenUsageChanged();
            } else if (method == "resources.action") {
                m_resourceActionPending = qMax(0, m_resourceActionPending - 1);
                m_resourceError = line.value("error").toString();
                emit resourcesChanged();
            } else if (method.startsWith("openclaw.config.")) m_openClawNativeFeedback = line.value("error").toString();
            else if (method == "selectAgentEntry") emit agentEntryFinished(params.value("kind").toString(), line.value("error").toString());
            else if (method == "provider.accounts.state" || method == "provider.autoSwitch.state" || method == "agy.accounts.list") {
                // Background account catalog reads fail quietly against older bridges or fixtures.
            } else if (method == "bot.connector.upsert") {
                const auto error = line.value("error").toString();
                emit botConnectorSaveFinished(error.isEmpty() ? QStringLiteral("保存渠道配置失败") : error);
            } else if (method == "bot.connector.test") {
                m_botConnectorTestBusy = false;
                m_botConnectorTestResult = {
                    {"ok", false},
                    {"latencyMs", 0},
                    {"detail", line.value("error").toString("测试连接失败")}
                };
                emit botConnectorTestChanged();
            } else if (method == "provider.accounts.select" || method == "agy.accounts.select") {
                m_accountSwitching = false;
                if (m_optimisticAccountSelects.contains(id)) {
                    const auto rollback = m_optimisticAccountSelects.take(id);
                    if (rollback.kind == "codex") m_codexAccounts = rollback.previousAccounts;
                    else if (rollback.kind == "claude") m_claudeAccounts = rollback.previousAccounts;
                    else if (rollback.kind == "agy") {
                        m_agySetup = rollback.previousAccounts;
                        emit agySetupChanged();
                    }
                }
                emit accountsChanged();
                setMessage(line.value("error").toString());
            } else if (method == "provider.claude.login.start") {
                m_claudeLogin.insert("inProgress", false);
                m_claudeLogin.insert("error", line.value("error").toString());
                emit claudeLoginChanged();
            } else {
                if (m_optimisticBotScheduleToggles.contains(id)) {
                    restoreOptimisticBotScheduleToggle(m_optimisticBotScheduleToggles.take(id));
                }
                if (m_optimisticAutoSwitchUpdates.contains(id)) {
                    m_autoSwitch = m_optimisticAutoSwitchUpdates.take(id);
                    emit autoSwitchChanged();
                    emit accountsChanged();
                }
                setMessage(line.value("error").toString());
            }
            if (method == "start" && line.value("error").toString().startsWith("Relay 认证失败：unauthorized ")) invalidateActivation();
        }
        else {
            m_optimisticBotScheduleToggles.remove(id);
            m_optimisticAccountSelects.remove(id);
            m_optimisticAutoSwitchUpdates.remove(id);
            if (callback) callback(line.value("result"));
        }
        runSettled();
        if (!m_agentChoices.isEmpty() && !m_agentInFlight && !m_agentReview && agentChoicesAvailable()) pumpAgentChoices();
    } else {
        const auto event = line.value("event").toString();
        if (event == "state") {
            m_state = line.value("state").toString();
            if (m_state == "error") m_desiredRunning = false;
            if (m_state == "connected") { bindHostKey(); evaluateGitHubStarPrompt(); }
            else m_activeAgentSessions.clear(); // Wait for a fresh status snapshot after reconnect.
            if (m_state == "stopped" || m_state == "error") clearRunningFacts();
            if (line.contains("message")) setMessage(line.value("message").toString());
            // Older bundled bridges report only the original authentication message.
            if (m_state == "error" && (line.value("activationRequired").toBool() ||
                line.value("message").toString().startsWith("Relay 认证失败：unauthorized "))) invalidateActivation();
        }
        else if (event == "log") { appendLog(line.value("message").toString()); return; }
        else if (event == "agyInstallation") {
            const auto installed = line.value("installed");
            if (installed.isBool() && m_agySetup.value("installed") != installed.toBool()) {
                m_agySetup.insert("installed", installed.toBool());
                emit agySetupChanged();
            }
            return;
        }
        else if (event == "agyLoginUrl") {
            const auto authMethod = line.value("authMethod").toString();
            const QUrl url(line.value("authorizationUrl").toString(), QUrl::StrictMode);
            const QUrlQuery query(url);
            const auto redirect = query.queryItemValue("redirect_uri", QUrl::FullyDecoded);
            const auto stateValues = query.allQueryItemValues("state");
            const auto responseValues = query.allQueryItemValues("response_type");
            const auto redirectValues = query.allQueryItemValues("redirect_uri");
            const QUrl callback(redirect, QUrl::StrictMode);
            if (authMethod == "oauth-business" && url.scheme() == "https" && url.host() == "accounts.google.com" &&
                url.path() == "/o/oauth2/v2/auth" && url.userInfo().isEmpty() && url.fragment().isEmpty() &&
                stateValues.size() == 1 && !stateValues.first().trimmed().isEmpty() &&
                responseValues == QStringList{"code"} && redirectValues.size() == 1 &&
                callback.isValid() && callback.scheme() == "http" && callback.host() == "127.0.0.1" && callback.port() >= 1024 &&
                callback.path() == "/" && callback.query().isEmpty() && callback.userInfo().isEmpty() && callback.fragment().isEmpty()) {
                m_agySetup.insert("authorizationUrl", url.toString(QUrl::FullyEncoded));
                m_agySetup.insert("authMethod", authMethod);
                m_agySetup.insert("verification", "loginRequired");
                emit agySetupChanged();
            }
        }
        else if (event == "claudeLoginUrl") {
            const QUrl url(line.value("authorizationUrl").toString(), QUrl::StrictMode);
            static const QStringList kClaudeHosts{QStringLiteral("claude.ai"), QStringLiteral("claude.com"), QStringLiteral("console.anthropic.com")};
            if (url.isValid() && url.scheme() == "https" && kClaudeHosts.contains(url.host()) && url.userInfo().isEmpty()) {
                m_claudeLogin.insert("authorizationUrl", url.toString(QUrl::FullyEncoded));
                m_claudeLogin.remove("error");
                emit claudeLoginChanged();
                QDesktopServices::openUrl(url);
            }
        }
        else if (event == "claudeLoginFinished") {
            const bool ok = line.value("ok").toBool();
            m_claudeLogin.insert("inProgress", false);
            m_claudeLogin.remove("authorizationUrl");
            if (ok) {
                m_claudeLogin.remove("error");
                if (line.value("accounts").isObject()) {
                    m_claudeAccounts = line.value("accounts").toObject().toVariantMap();
                    emit accountsChanged();
                }
                if (line.value("providers").isArray() && m_providerKind == "claude") {
                    setProviders(line.value("providers").toArray().toVariantList());
                }
                setMessage("Claude 账号已添加并切换");
            } else {
                const auto err = line.value("error").toString();
                if (!err.contains("已取消")) m_claudeLogin.insert("error", err);
            }
            emit claudeLoginChanged();
        }
        else if (event == "autoSwitchChanged") {
            if (line.value("state").isObject()) {
                m_autoSwitch = line.value("state").toObject().toVariantMap();
                emit autoSwitchChanged();
                emit accountsChanged();
            }
            return;
        }
        else if (event == "providersChanged") {
            const auto changedKind = line.value("kind").toString();
            if (changedKind == m_providerKind) loadProviders(m_providerKind);
            if (changedKind == "codex" || changedKind == "claude" || changedKind == "agy") loadAccounts(changedKind);
        }
        else if (event == "agentInstall") {
            const auto kind = line.value("kind").toString();
            const auto stage = line.value("stage").toString();
            if (m_agentInstallStage == "cancelling" && stage == "downloading") return;
            const bool continuingDownload = kind == m_agentInstallKind && m_agentInstallStage == "downloading" && m_downloadReceived >= 0;
            m_agentInstallKind = kind;
            m_agentInstallStage = stage;
            if (line.contains("version")) m_agentInstallVersion = line.value("version").toString();
            if (stage == "downloading") {
                const auto download = line.value("download").toObject();
                const auto label = kind == "pi" ? "Pi" : kind == "dsh" ? "DeepSeek Harness" : kind == "claude" ? "Claude Code" : "Codex";
                if (!download.isEmpty()) setDownload(label, qint64(download.value("receivedBytes").toDouble()), qint64(download.value("totalBytes").toDouble()));
                else if (!continuingDownload) setDownload(label, 0, 0);
            } else clearDownload();
        }
        else if (event == "agentInstalled") {
            const auto kind = line.value("kind").toString();
            if (QStringList{"pi", "codex", "dsh"}.contains(kind)) {
                m_settings.setValue(kind + "Entry", line.value("entry").toString());
                m_settings.remove(kind + "ManualEntry"); m_settings.sync();
            }
        }
        else if (event == "agentEnablement") { applyAgentEnablement(line.value("snapshot").toObject(), true); }
        else if (event == "agentExtensions") { applyAgentExtensions(line.value("snapshot").toObject()); }
        else if (event == "customAgents") { applyCustomAgents(line.value("snapshot").toObject()); }
        else if (event == "hostBot") { applyHostBot(line.value("snapshot").toObject()); }
        else if (event == "botChanged") {
            // Provider updates carry the default bot. A pinned or secondary bot
            // needs its own refreshed model and level set, not the default's.
            const auto snapshot = line.value("snapshot").toObject();
            if (snapshot.value("botId").toString("default") == m_selectedBotId) applyHostBot(snapshot);
            else loadBot(m_selectedBotId);
        }
        else if (event == "status") {
            const auto projected = projectedStatus ? *projectedStatus : HostBridgeOutput::projectStatus(line);
            m_devices = projected.devices;
            refreshDeviceUpdateIndicators();
            evaluateGitHubStarPrompt();
            m_runtimeCount = line.value("runtimeCount").toInt();
            m_backends = projected.backends;
            m_openClawConnection = m_desiredRunning ? projected.openClawConnection : QVariantMap{};
            m_activeAgentSessions = m_state == "connected" ? projected.activeAgentSessions : QVariantMap{};
            m_kimiCodeState = m_desiredRunning && kimiCodeEnabled() ? line.value("kimiCodeState").toString() : QString();
            m_kimiCodeDesktopState = m_desiredRunning && agentEnabled("kimiCodeDesktop") ? line.value("kimiCodeDesktopState").toString() : QString();
        }
        // Codex Desktop app-server 的接入分档（ADR-0022）：分档真的变了才会到这条事件。
        else if (event == "codexDesktop") { m_codexDesktop = line.value("status").toObject().toVariantMap(); }
        else if (event == "agyDesktop") { m_agyDesktop = line.value("status").toObject().toVariantMap(); }
        else if (event == "geminiWeb") { m_geminiWeb = line.value("status").toObject().toVariantMap(); emit geminiWebChanged(); }
        else if (event == "geminiMcp") { applyGeminiMcpStatus(line.value("status").toObject()); }
        else if (event == "desktopControl") { applyDesktopControlStatus(line.value("status").toObject()); }
        // HOST-PREP-01/04/05：Agent 后端与插件登记在后台准备（Codex 可能要下配套包，Claude 要跑插件命令，
        // DeepSeek 要起本地服务）。它们只影响对应 Agent 何时可用，中继连接与手机早已就绪，
        // 所以这里既不进 busy 也不碰 m_state。结束（ready / idle）即移除，失败保留到下次准备。
        else if (event == "preparation") {
            const auto kind = line.value("kind").toString();
            const auto state = line.value("state").toString();
            if (kind.isEmpty()) return;
            if (state == "ready" || state == "idle") m_preparations.remove(kind);
            else {
                QVariantMap preparation{{ "state", state }};
                if (line.contains("message")) preparation.insert("message", line.value("message").toString());
                if (line.contains("download")) {
                    const auto download = line.value("download").toObject();
                    preparation.insert("receivedBytes", download.value("receivedBytes").toDouble());
                    preparation.insert("totalBytes", download.value("totalBytes").toDouble());
                }
                m_preparations.insert(kind, preparation);
            }
            static const QHash<QString, QString> names{{"codex", "Codex 终端接入"}, {"claude", "Claude Code 插件登记"}, {"dsh", "DeepSeek Harness 后端"}};
            const auto name = names.value(kind, kind);
            if (state == "ready") appendLog(name + "已就绪");
            else if (state == "error") appendLog(name + "失败：" + line.value("message").toString());
            emit changed();
            return;
        }
        // HOST-ACTIVITY-04: a DSH Server restart names the stage it is waiting on.
        else if (event == "dshServer") {
            static const QHash<QString, QString> stages{
                {"waiting", "正在等待另一个 DSH Server 启动完成"}, {"stopping", "正在停止 DSH Server"},
                {"starting", "正在启动 DSH Server"}, {"connecting", "正在连接 DSH Server"}, {"applying", "正在应用 DeepSeek 供应商配置"}};
            const auto text = stages.value(line.value("stage").toString());
            if (!text.isEmpty()) updateActivity("restartDshServer", text);
        }
        else if (event == "dshDesktop") { m_dshDesktop = line.value("status").toObject().toVariantMap(); }
        // The open may wait for the user to quit a Desktop Orbis did not open, so it reports beside the command queue.
        else if (event == "dshDesktopOpen") {
            m_dshDesktopOpen = line.value("state").toString("idle");
            if (line.contains("error")) setMessage(line.value("error").toString());
        }
        else if (event == "hermesCli") { m_hermesCli = line.toVariantMap(); }
        else if (event == "claudeStatus") {
            // 检测进行中时“未安装”只代表还没测完，界面不能把它当成结论。
            m_claudeDetecting = line.value("detecting").toBool(false);
            m_claudeCliIssue = line.value("cliIssue").toString();
            m_claudeInstalled = line.value("installed").toBool();
            m_claudeCompatible = line.value("compatible").toBool(m_claudeInstalled);
            m_claudeVersion = line.value("version").toString();
            m_claudeMinimumVersion = line.value("minimumVersion").toString();
            m_claudeVersionError = line.value("error").toString();
            m_claudeLatestVersion = line.value("latestVersion").toString();
            m_claudeLatestError = line.value("latestError").toString();
            m_claudeLatestChecking = line.value("latestChecking").toBool();
            m_claudeUpdateAvailable = line.value("updateAvailable").toBool();
        }
        else if (event == "paired") { setPairing({}); setMessage("手机配对成功，现在可以在手机上使用 Orbis"); emit paired(); emit notification("Orbis", "新手机已配对"); if (!s_githubStarRunner && m_githubStarState != "starred" && m_githubStarState != "starring") checkGitHubStarred(); evaluateGitHubStarPrompt(); }
    }
    emit changed();
}
void HostController::api(const QString &endpoint, const QJsonObject &body, Callback done, std::function<void()> failed) {
    if (!validRelay(relayUrl())) { setMessage("请在设置中填写有效的 wss:// 中继地址"); return; }
    QUrl url(relayUrl() + endpoint); url.setScheme(url.scheme() == "wss" ? "https" : "http");
    QNetworkRequest request(url); request.setHeader(QNetworkRequest::ContentTypeHeader, "application/json");
    request.setTransferTimeout(30000);
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    auto *reply = m_network.post(request, QJsonDocument(body).toJson(QJsonDocument::Compact));
    const auto generation = m_activationGeneration;
    const auto requestedRelay = relayUrl(), requestedHost = m_hostId;
    const bool mailboxVerified = body.contains("challengeId");
    ++m_busy; emit changed();
    connect(reply, &QNetworkReply::finished, this, [this, reply, generation, requestedRelay, requestedHost, mailboxVerified, done = std::move(done), failed = std::move(failed)] {
        m_busy = qMax(0, m_busy - 1);
        if (generation != m_activationGeneration || requestedRelay != relayUrl() || requestedHost != m_hostId) {
            reply->deleteLater(); emit changed(); return;
        }
        auto result = QJsonDocument::fromJson(reply->readAll());
        int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        if (status >= 200 && status < 300 && result.isObject()) done(result.object());
        else if (failed) failed();
        else if (result.object().contains("error")) handleRegistrationError(result.object(), mailboxVerified);
        else setMessage("无法连接注册服务：" + reply->errorString());
        reply->deleteLater(); emit changed();
    });
}
void HostController::handleRegistrationError(const QJsonObject &result, bool mailboxVerified) {
    const auto code = result.value("error").toString();
    if (code == "host_already_registered") {
        m_registrationRefused = true;
        const auto recovery = result.value("recovery").toString();
        const auto reset = "联系管理员重置激活，电脑 ID：" + m_hostId;
        // HOST-ACT-14: the Relay consumes a code before refusing it; another attempt needs a new one.
        if (mailboxVerified) { m_challenge.clear(); m_challengeEmail.clear(); }
        m_recoverWithEmail = recovery != "administrator";
        if (!m_recoverWithEmail) setMessage("请" + reset);
        else if (mailboxVerified) {
            // A verified mailbox that still conflicts is not the registered one. A released Relay sends
            // no hint, so the Host may also have been activated without a mailbox: asking for the
            // "original mailbox" again would loop forever. Keep the mailbox entry for the right address.
            setMessage(recovery == "email" ? "这个邮箱不是这台电脑的激活邮箱。请改用原 QQ 邮箱，或" + reset
                : "这个邮箱无法恢复这台电脑的激活。如果当初没有用邮箱激活，或忘记了原邮箱，请" + reset);
        } else {
            m_verificationRequired = true;
            setMessage(recovery == "email" ? QString("请验证原 QQ 邮箱以恢复激活")
                : "请验证原 QQ 邮箱以恢复激活。如果当初没有用邮箱激活，请" + reset);
            refreshRegistrationPolicy();
        }
        maybeRecoverWithHostKey();
    } else {
        if (code == "email_verification_required") m_verificationRequired = true;
        setMessage(friendlyError(code));
    }
    emit changed();
}
void HostController::requestCode(const QString &email) {
    if (m_qaMode) return;
    const auto normalized = email.trimmed().toLower();
    if (!QRegularExpression("^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?@qq\\.com$").match(normalized).hasMatch()) { setMessage("注册仅支持 @qq.com 邮箱"); return; }
    if (!m_bridgeReady || m_cooldown > 0 || busy()) return;
    api("/v1/registration/code", {{"email", normalized}, {"hostId", m_hostId}}, [this, normalized](const QJsonValue &value) {
        m_challenge = value.toObject().value("challengeId").toString(); m_challengeEmail = normalized;
        setCooldown(value.toObject().value("retryAfterSeconds").toInt(60));
        setMessage("验证码已发送，请检查 QQ 邮箱和垃圾邮件文件夹");
    });
}
void HostController::activate(const QString &email, const QString &code) {
    if (m_qaMode) return;
    if (!m_bridgeReady || busy()) return;
    const auto normalized = email.trimmed().toLower();
    if (m_challenge.isEmpty() || normalized != m_challengeEmail) { setMessage("请先为这个 QQ 邮箱获取验证码"); return; }
    if (!QRegularExpression("^\\d{6}$").match(code.trimmed()).hasMatch()) { setMessage("请输入 6 位验证码"); return; }
    api("/v1/registration/activate", withHostKey({{"email", normalized}, {"hostId", m_hostId}, {"challengeId", m_challenge}, {"code", code.trimmed()}}), [this](const QJsonValue &value) { saveActivation(value, "QQ 邮箱验证成功，这台电脑已激活"); });
}
void HostController::activateWithoutEmail() {
    if (m_qaMode) return;
    if (!m_bridgeReady || busy() || activated() || m_verificationRequired || !m_registrationAvailable) return;
    api("/v1/registration/activate", withHostKey({{"hostId", m_hostId}}), [this](const QJsonValue &value) { saveActivation(value, "这台电脑已激活，可以开始连接"); });
}
QJsonObject HostController::withHostKey(QJsonObject body) const {
    // HOST-ACT-15: lets a Relay record this computer's key; released Relays ignore the field.
    if (!m_hostPub.isEmpty()) body.insert("hostPub", m_hostPub);
    return body;
}
void HostController::maybeRecoverWithHostKey() {
    // HOST-ACT-15: a computer that still holds its Host key replaces a lost credential by itself. Bounded per
    // run, so two copies of one identity cannot keep replacing each other's credential.
    if (!m_hostKeyRecovery || !m_keyRecoveryArmed || m_keyRecoveries >= 3 || activated() || !m_bridgeReady || m_hostPub.isEmpty() ||
        m_hostId.isEmpty() || m_activationIO > 0 || m_relaySelectionPending || m_exiting || m_updating || !validRelay(relayUrl())) return;
    m_keyRecoveryArmed = false; ++m_keyRecoveries;
    const auto hostId = m_hostId; const auto generation = m_activationGeneration;
    const auto unavailable = [this] { appendLog("本机密钥无法恢复激活，可使用邮箱或作为新电脑激活"); };
    api("/v1/registration/recovery-challenge", {{"hostId", hostId}}, [this, hostId, generation, unavailable](const QJsonValue &value) {
        const auto challenge = value.toObject();
        const auto challengeId = challenge.value("challengeId").toString();
        command("hostRecoveryProof", {{"hostId", hostId}, {"challengeId", challengeId}, {"relayPub", challenge.value("relayPub").toString()}},
            [this, hostId, generation, challengeId, unavailable](const QJsonValue &proof) {
                if (generation != m_activationGeneration || hostId != m_hostId || activated()) return;
                api("/v1/registration/recover", {{"hostId", hostId}, {"challengeId", challengeId}, {"proof", proof.toObject().value("proof").toString()}},
                    [this](const QJsonValue &value) {
                        // A paused Host stays paused; only the credential is restored.
                        saveActivation(value, "已用这台电脑的密钥恢复激活", !m_deferStartup && m_settings.value("runHost", true).toBool());
                    }, unavailable);
            });
    }, unavailable);
}
void HostController::bindHostKey() {
    // HOST-ACT-15: records this computer's key with a Relay that supports recovery, once per credential.
    // Failures and released Relays leave the activation unchanged.
    if (!m_hostKeyRecovery || m_hostPub.isEmpty() || !activated() || !validRelay(relayUrl())) return;
    const auto binding = relayUrl() + '\n' + m_hostId + '\n' + m_credential;
    if (binding == m_keyBoundFor) return;
    m_keyBoundFor = binding;
    QUrl url(relayUrl() + "/v1/registration/host-key"); url.setScheme(url.scheme() == "wss" ? "https" : "http");
    QNetworkRequest request(url); request.setHeader(QNetworkRequest::ContentTypeHeader, "application/json");
    request.setRawHeader("Authorization", "Bearer " + m_credential.toUtf8());
    request.setTransferTimeout(15000);
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    auto *reply = m_network.post(request, QJsonDocument(QJsonObject{{"hostPub", m_hostPub}}).toJson(QJsonDocument::Compact));
    connect(reply, &QNetworkReply::finished, this, [this, reply, binding] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        // Unreachable or failing Relays are retried on the next connection; a refusal is final for this credential.
        if ((status == 0 || status >= 500) && binding == m_keyBoundFor) m_keyBoundFor.clear();
        if (status == 409) appendLog("Relay 记录的电脑密钥与本机不同，本机密钥无法用于恢复激活");
        reply->deleteLater();
    });
}
void HostController::replaceIdentity() {
    // HOST-ACT-16: the always-available path when a Relay will not restore this Host ID.
    if (!identityReplaceable() || busy() || m_desiredRunning) return;
    command("replaceIdentity", {}, [this](const QJsonValue &value) {
        const auto identity = value.toObject();
        m_hostId = identity.value("hostId").toString(); m_hostName = identity.value("hostName").toString();
        m_hostPub = identity.value("hostPub").toString(); m_devices.clear(); refreshDeviceUpdateIndicators();
        m_email.clear(); m_registrationRefused = false; m_recoverWithEmail = false;
        appendLog("已作为新电脑：原电脑身份与手机配对记录已归档");
        restoreActivation(relayUrl(), [this] { setMessage("已作为新电脑，请完成激活后重新添加手机"); });
    });
}
void HostController::saveActivation(const QJsonValue &value, const QString &successMessage, bool start) {
    if (m_qaMode) return;
    auto obj = value.toObject();
    if (obj.value("hostId").toString() != m_hostId || !obj.value("credential").toString().startsWith("orbis_host_")) { setMessage("服务器返回了无效的激活凭据"); return; }
    obj.insert("relayUrl", relayUrl());
    const auto path = activationPath();
    const auto generation = m_activationGeneration;
    beginActivationIO(); emit changed();
    auto *watcher = new QFutureWatcher<QString>(this);
    connect(watcher, &QFutureWatcher<QString>::finished, this, [this, watcher, obj, successMessage, generation, start] {
        const auto error = watcher->result(); watcher->deleteLater(); endActivationIO();
        if (m_shutdown || generation != m_activationGeneration) { emit changed(); return; }
        if (!error.isEmpty()) { setMessage(error); emit changed(); return; }
        m_email = obj.value("email").toString(); m_credential = obj.value("credential").toString();
        m_challenge.clear(); m_challengeEmail.clear(); setCooldown(0); m_recoverWithEmail = false; m_registrationRefused = false;
        setMessage(successMessage); if (start) startHost(); emit changed();
    });
    watcher->setFuture(QtConcurrent::run(&m_activationPool, [path, obj] {
        QString error; CredentialStore::save(path, obj, &error); return error;
    }));
}
void HostController::beginActivationIO() {
    if (m_activationIO++ > 0) return;
#ifdef Q_OS_MACOS
    // HOST-ACTIVITY-05: a Keychain read normally returns at once. Still waiting after a moment almost
    // always means macOS is asking the user to allow it, so name that instead of "reading".
    const auto generation = ++m_activationIOGeneration;
    QTimer::singleShot(1500, this, [this, generation] {
        if (m_activationIO > 0 && generation == m_activationIOGeneration) { m_systemAuthorizationWait = true; emit changed(); }
    });
#endif
}
void HostController::endActivationIO() {
    m_activationIO = qMax(0, m_activationIO - 1);
    if (m_activationIO == 0) { m_systemAuthorizationWait = false; ++m_activationIOGeneration; }
}
void HostController::loadStoredActivation() {
    if (m_qaMode) return;
    const auto path = activationPath();
    const auto generation = m_activationGeneration;
    const auto loader = s_credentialLoader ? s_credentialLoader : CredentialLoader([](const QString &file, QString *error) { return CredentialStore::load(file, error); });
    m_credentialsLoading = true; beginActivationIO();
    using Result = QPair<QJsonObject, QString>;
    auto *watcher = new QFutureWatcher<Result>(this);
    connect(watcher, &QFutureWatcher<Result>::finished, this, [this, watcher, generation] {
        const auto result = watcher->result(); watcher->deleteLater(); endActivationIO();
        m_credentialsLoading = false;
        const auto &stored = result.first;
        // An upgrade must retain an activated installation's endpoint even when the
        // compiled default changes. Fresh installs still use ORBIS_DEFAULT_RELAY.
        if (!m_settings.contains("relayUrl") && validRelay(stored.value("relayUrl").toString())) {
            m_settings.setValue("relayUrl", stored.value("relayUrl").toString());
        }
        // A restore or save that started meanwhile owns the newer activation.
        if (generation == m_activationGeneration
            && CredentialStore::normalizedRelay(stored.value("relayUrl").toString()) == CredentialStore::normalizedRelay(relayUrl())) {
            m_email = stored.value("email").toString();
            m_credential = stored.value("credential").toString();
            m_hostId = stored.value("hostId").toString();
        }
        if (!result.second.isEmpty()) setMessage(result.second);
        auto pending = std::move(m_afterStoredActivation); m_afterStoredActivation.clear();
        for (auto &next : pending) if (!m_shutdown) next();
        emit changed();
    });
    watcher->setFuture(QtConcurrent::run(&m_activationPool, [path, loader] {
        QString error; const auto value = loader(path, &error);
        return Result{value, error};
    }));
}
void HostController::afterStoredActivation(std::function<void()> next) {
    if (m_credentialsLoading) m_afterStoredActivation.append(std::move(next));
    else next();
}
void HostController::restoreActivation(const QString &relay, std::function<void()> done) {
    if (m_qaMode) {
        if (CredentialStore::normalizedRelay(relay) != CredentialStore::normalizedRelay(m_qaRelay)) {
            setMessage("中继地址由打包配置固定"); return;
        }
        done(); emit changed(); return;
    }
    const auto generation = ++m_activationGeneration;
    const auto path = activationPath(), hostId = m_hostId;
    beginActivationIO(); emit changed();
    using Result = QPair<QJsonObject, QString>;
    auto *watcher = new QFutureWatcher<Result>(this);
    connect(watcher, &QFutureWatcher<Result>::finished, this, [this, watcher, relay, generation, done = std::move(done)] {
        const auto result = watcher->result(); watcher->deleteLater(); endActivationIO();
        if (m_shutdown || generation != m_activationGeneration) { emit changed(); return; }
        if (!result.second.isEmpty()) {
            // An unreadable credential store still leaves this Relay's activation and key recovery available now.
            resumeAfterChange(); setMessage(result.second); refreshRegistrationPolicy(); emit changed(); return;
        }
        m_settings.setValue("relayUrl", CredentialStore::normalizedRelay(relay)); m_settings.sync();
        m_email = result.first.value("email").toString(); m_credential = result.first.value("credential").toString();
        m_challenge.clear(); m_challengeEmail.clear(); setCooldown(0); setPairing({});
        m_recoverWithEmail = false; m_verificationRequired = true; m_registrationAvailable = false;
        m_registrationRefused = false; m_keyRecoveryArmed = true;
        refreshRegistrationPolicy(); done(); emit changed();
    });
    watcher->setFuture(QtConcurrent::run(&m_activationPool, [path, relay, hostId] {
        QString error; const auto value = CredentialStore::selectActivation(path, relay, hostId, &error);
        return Result{value, error};
    }));
}
void HostController::invalidateActivation() {
    if (m_credential.isEmpty()) return;
    if (m_qaMode) {
        m_credential.clear(); setPairing({});
        m_state = "error";
        setMessage("激活凭证不匹配");
        emit changed(); return;
    }
    const QJsonObject recovery{{"email", m_email}, {"hostId", m_hostId}, {"relayUrl", relayUrl()}};
    m_credential.clear(); setPairing({}); m_challenge.clear(); m_challengeEmail.clear(); setCooldown(0);
    m_verificationRequired = !m_email.isEmpty();
    m_keyRecoveryArmed = true;
    setMessage("激活凭据已失效，请重新激活");
    // Native key stores may wait on the OS; persist the rejected state off the UI thread.
    const auto generation = m_activationGeneration;
    beginActivationIO();
    auto *watcher = new QFutureWatcher<QString>(this);
    connect(watcher, &QFutureWatcher<QString>::finished, this, [this, watcher, generation] {
        const auto error = watcher->result(); watcher->deleteLater();
        endActivationIO();
        if (!m_shutdown && generation == m_activationGeneration) {
            if (!error.isEmpty()) setMessage("无法重置激活凭据：" + error);
            // HOST-ACT-17: policy may have arrived while secure storage was still busy. Retry the
            // armed recovery now; the helper keeps paused, changing and exiting Hosts in their state.
            maybeRecoverWithHostKey();
        }
        emit changed();
    });
    const auto path = activationPath();
    watcher->setFuture(QtConcurrent::run(&m_activationPool, [path, recovery] {
        QString error;
        CredentialStore::invalidateActivation(path, recovery, &error);
        return error;
    }));
    refreshRegistrationPolicy();
}
void HostController::refreshRegistrationPolicy() {
    if (m_qaMode) return;
    if (!validRelay(relayUrl())) return;
    QUrl url(relayUrl() + "/v1/registration/status"); url.setScheme(url.scheme() == "wss" ? "https" : "http");
    QNetworkRequest request(url); request.setTransferTimeout(15000);
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    const auto requestedRelay = relayUrl();
    const auto generation = m_activationGeneration;
    auto *reply = m_network.get(request);
    connect(reply, &QNetworkReply::finished, this, [this, reply, requestedRelay, generation] {
        const auto status = QJsonDocument::fromJson(reply->readAll()).object();
        if (requestedRelay == relayUrl() && generation == m_activationGeneration) {
            if (reply->error() == QNetworkReply::NoError && status.value("enabled").isBool()) {
                // Re-verifying the original mailbox can rotate an existing registration,
                // even while new computers are allowed to activate without email.
                m_verificationRequired = status.value("qqEmailVerificationRequired").toBool(true) || m_recoverWithEmail || (!activated() && !m_email.isEmpty());
                m_registrationAvailable = status.value("enabled").toBool() &&
                    (!m_verificationRequired || status.value("mailConfigured").toBool(true));
                m_hostKeyRecovery = status.value("hostKeyRecovery").toBool(false);
            } else {
                m_verificationRequired = true; m_registrationAvailable = false; m_hostKeyRecovery = false;
            }
            maybeRecoverWithHostKey();
            if (activated() && m_state == "connected") bindHostKey();
            emit changed();
        }
        reply->deleteLater();
    });
}
static const QStringList manualCliKinds{"pi", "codex", "dsh", "claude", "hermes"};
QVariantMap HostController::agentEntryOverrides() const {
    QVariantMap entries;
    for (const auto &kind : manualCliKinds) entries.insert(kind, m_settings.value(kind + "ManualEntry").toString());
    return entries;
}
QJsonObject HostController::agentSettings() const {
    return {{"piEntry", piEntry()}, {"codexEntry", codexEntry()}, {"dshEntry", dshEntry()}, {"dshWebUrl", dshWebUrl()},
        {"agentEntryOverrides", QJsonObject::fromVariantMap(agentEntryOverrides())}};
}

void HostController::startHost() {
    // HOST-LIVE-02: late change continuations must not claim a restart while
    // command() rejects new work for exit; cleanup failure must remain recoverable.
    if (m_exiting || m_shutdown || !activated() || !m_bridgeReady || m_desiredRunning || m_activationIO > 0 || m_relaySelectionPending) return;
    m_desiredRunning = true; m_resumePending = false; m_state = "connecting"; m_settings.setValue("runHost", true);
    auto params = agentSettings(); params.insert("relayUrl", relayUrl()); params.insert("credential", m_credential); params.insert("codexEnabled", codexEnabled());
    params.insert("dshEnabled", dshEnabled()); params.insert("piIntegrationEnabled", piIntegrationEnabled());
    params.insert("claudeIntegrationEnabled", claudeIntegrationEnabled());
    params.insert("geminiMcpEnabled", geminiMcpEnabled());
    params.insert("geminiMcpAdminEnabled", geminiMcpEnabled() && m_settings.value("geminiMcpAdminEnabled", false).toBool());
    params.insert("geminiMcpAgentOrchestrationEnabled", geminiMcpAgentOrchestrationEnabled());
    if (kimiCodeAvailable() && m_settings.contains("kimiCodeSource")) params.insert("kimiCodeSource", kimiCodeSource());
    command("start", params);
}
bool HostController::kimiCodeEnabled() const {
    for (const auto &value : m_agentEnablement.value("agents").toList()) {
        auto row = value.toMap();
        if (row.value("kind").toString() == "kimiCode") return row.value("enabled").toBool();
    }
    return false;
}
bool HostController::agentEnabled(const QString &kind) const {
    for (const auto &value : m_agentEnablement.value("agents").toList()) {
        const auto row = value.toMap();
        if (row.value("kind").toString() == kind) return row.value("enabled").toBool();
    }
    return false;
}
static QVariantMap agentChoicesIn(const QVariantMap &snapshot) {
    QVariantMap choices;
    for (const auto &entry : snapshot.value("agents").toList()) {
        const auto row = entry.toMap(); choices.insert(row.value("kind").toString(), row.value("enabled"));
    }
    return choices;
}
static bool hasAgentSnapshot(const QJsonObject &snapshot) {
    return snapshot.value("revision").isDouble() && snapshot.value("agents").isArray();
}
void HostController::applyAgentEnablement(const QJsonObject &snapshot, bool announce) {
    if (!hasAgentSnapshot(snapshot)) return;
    const auto revision = snapshot.value("revision").toDouble();
    if (!m_agentEnablement.isEmpty() && revision <= m_agentEnablement.value("revision").toDouble()) return;
    const auto previous = announce ? agentChoicesIn(m_agentEnablement) : QVariantMap{};
    m_agentEnablement = snapshot.toVariantMap();
    if (!kimiCodeEnabled()) m_kimiCodeState.clear();
    if (!agentEnabled("kimiCodeDesktop")) m_kimiCodeDesktopState.clear();
    emit agentEnablementChanged();
    emit changed();
    const auto values = previous.isEmpty() ? QVariantMap{} : agentChoicesIn(m_agentEnablement);
    for (auto it = previous.cbegin(); it != previous.cend(); ++it) {
        if (values.contains(it.key()) && values.value(it.key()) != it.value()
            && (!m_agentInFlight || !m_agentInFlight->kinds.contains(it.key())))
            emit agentWriteFeedback({it.key()}, values.value(it.key()).toBool() ? "externalOn" : "externalOff", revision);
    }
    if (m_bridgeReady && !m_exiting) detectAgents();
}
QVariantMap HostController::agentChanges() const {
    QVariantMap items;
    const auto insert = [&](const AgentChoice &job, bool queued) {
        for (const auto &kind : job.kinds)
            items.insert(kind, QVariantMap{{"target", job.target}, {"previous", job.previous.value(kind)}, {"queued", queued}, {"withdrawable", queued && !job.batch}});
    };
    for (const auto &job : m_agentChoices) insert(job, true);
    if (m_agentInFlight) insert(*m_agentInFlight, false);
    return items;
}
void HostController::setAgentEnabled(const QString &kind, bool enabled, double expectedRevision) {
    enqueueAgentChoices({kind}, enabled, expectedRevision, false);
}
void HostController::setAgentsEnabled(const QStringList &kinds, bool enabled, double expectedRevision) {
    enqueueAgentChoices(kinds, enabled, expectedRevision, kinds.size() > 1);
}
void HostController::confirmAgentReviews() {
    if (!m_agentReview || !agentChoicesAvailable()) return;
    auto job = *std::exchange(m_agentReview, std::nullopt);
    m_agentChoices.prepend(job);
    pumpAgentChoices();
}
void HostController::dismissAgentReviews() {
    m_agentReview.reset();
    pumpAgentChoices();
}
void HostController::refreshAgentChoices() {
    if (!m_bridgeReady || m_agentReadPending || m_agentInFlight || m_agentReview) return;
    m_agentReadPending = true;
    m_agentChoiceRecheck = true;
    if (command("agent.enablement.read", {}, [this](const QJsonValue &value) {
        m_agentReadPending = false;
        const auto snapshot = value.toObject();
        if (!hasAgentSnapshot(snapshot)) { emit changed(); return; }
        applyAgentEnablement(snapshot, true);
        m_agentChoiceRecheck = false;
        pumpAgentChoices();
    }) < 0) m_agentReadPending = false;
    emit changed();
}
void HostController::failAgentChoice() {
    if (!m_agentInFlight) return;
    const auto kinds = m_agentInFlight->kinds;
    m_agentInFlight.reset(); m_agentWriteId = -1; m_agentChoices.clear();
    m_agentChoiceRecheck = true;
    emit agentWriteFeedback(kinds, "failed", m_agentEnablement.value("revision").toDouble());
    // The bridge's read is ordered after the write. Never replay an uncertain write.
    refreshAgentChoices();
}
void HostController::enqueueAgentChoices(const QStringList &kinds, bool enabled, double expectedRevision, bool batch) {
    if (!agentChoicesAvailable() || m_agentReview || kinds.isEmpty()) return;
    const auto revision = m_agentEnablement.value("revision").toDouble();
    if (expectedRevision >= 0 && expectedRevision != revision) { emit agentWriteFeedback(kinds, "conflict", revision); return; }
    const auto values = agentChoicesIn(m_agentEnablement);
    AgentChoice job{{}, enabled, batch, expectedRevision, {}, {}};
    for (const auto &kind : kinds) {
        if (job.kinds.contains(kind)) continue;
        if (!values.contains(kind) || (m_agentInFlight && m_agentInFlight->kinds.contains(kind))) return;
        auto existing = std::find_if(m_agentChoices.begin(), m_agentChoices.end(), [&](const auto &choice) { return choice.kinds.contains(kind); });
        if (existing != m_agentChoices.end()) {
            if (!batch && !existing->batch && existing->target != enabled) { m_agentChoices.erase(existing); emit changed(); }
            return;
        }
        if (values.value(kind).toBool() != enabled) { job.kinds.append(kind); job.previous.insert(kind, values.value(kind)); }
    }
    if (!job.kinds.isEmpty()) m_agentChoices.append(job);
    pumpAgentChoices();
}
void HostController::pumpAgentChoices() {
    if (!agentChoicesAvailable() || m_agentInFlight || m_agentReview) { emit changed(); return; }
    while (!m_agentChoices.isEmpty()) {
        auto job = m_agentChoices.takeFirst();
        const auto revision = m_agentEnablement.value("revision").toDouble();
        const auto values = agentChoicesIn(m_agentEnablement);
        const auto current = [&](const QString &kind) { return values.contains(kind) && values.value(kind) == job.previous.value(kind); };
        if ((job.expectedRevision >= 0 && job.expectedRevision != revision) || !std::all_of(job.kinds.cbegin(), job.kinds.cend(), current)) {
            emit agentWriteFeedback(job.kinds, "conflict", revision);
            continue;
        }
        m_agentInFlight = job;
        QJsonObject params{{"enabled", job.target}, {"expectedRevision", revision}};
        if (job.batch) {
            params.insert("kinds", QJsonArray::fromStringList(job.kinds));
            if (!job.reviews.isEmpty()) params.insert("reviews", QJsonObject::fromVariantMap(job.reviews));
        } else {
            const auto kind = job.kinds.first();
            params.insert("kind", kind);
            params.insert("scoped", true);
            if (job.reviews.contains(kind)) params.insert("review", job.reviews.value(kind).toString());
        }
        const int id = command(job.batch ? "agent.enablement.writeBatch" : "agent.enablement.write", params, [this, job, revision](const QJsonValue &value) {
            const auto result = value.toObject();
            const auto status = result.value("status").toString();
            const auto snapshot = result.value("snapshot").toObject();
            if (status != "review" && (!hasAgentSnapshot(snapshot) || (status != "conflict" && status != "applied" && status != "unchanged"))) { failAgentChoice(); return; }
            m_agentInFlight.reset(); m_agentWriteId = -1;
            const auto priorRevision = m_agentEnablement.value("revision").toDouble();
            const auto currentlyAt = priorRevision;
            if (status == "review") {
                const auto reviews = job.batch ? result.value("reviews").toArray() : QJsonArray{result.value("review")};
                auto reviewed = job;
                reviewed.expectedRevision = revision;
                reviewed.reviews.clear();
                QVariantList details;
                for (const auto &entry : reviews) {
                    const auto row = entry.toObject();
                    const auto kind = row.value("kind").toString();
                    const auto token = row.value("token").toString();
                    if (job.kinds.contains(kind) && !reviewed.reviews.contains(kind) && row.value("revision").toDouble(-1) == revision && token.size() == 64) {
                        reviewed.reviews.insert(kind, token);
                        details.append(row.toVariantMap());
                    }
                }
                if (!job.target && currentlyAt == revision && !reviews.isEmpty() && details.size() == reviews.size()) {
                    m_agentReview = reviewed;
                    emit agentReviewsRequested(job.kinds, details, revision);
                } else emit agentWriteFeedback(job.kinds, "conflict", currentlyAt);
            } else {
                applyAgentEnablement(snapshot);
                const auto received = snapshot.value("revision").toDouble();
                const bool stale = received < priorRevision || status == "applied" && received != revision + 1;
                if (status == "conflict" || stale)
                    emit agentWriteFeedback(job.kinds, "conflict", m_agentEnablement.value("revision").toDouble());
                else if (status == "applied") emit agentWriteFeedback(job.kinds, job.target ? "enabled" : "disabled", received);
            }
            pumpAgentChoices();
        });
        if (id < 0) { failAgentChoice(); return; }
        m_agentWriteId = id;
        QTimer::singleShot(60'000, this, [this, id] {
            if (m_agentWriteId != id) return;
            m_pending.remove(id); m_methods.remove(id); m_requestParams.remove(id); m_activity.remove(id); m_activityOrder.removeAll(id);
            failAgentChoice(); runSettled();
        });
        return;
    }
    emit changed();
}
static QString normalizedAgyKey(const QString &value) {
    static const QRegularExpression format("^[A-Za-z0-9._-]{16,512}$");
    if (value.size() > 512) return {};
    const auto key = value.trimmed();
    return format.match(key).hasMatch() ? key : QString();
}

QJsonObject HostController::agyAuthSettings(const QString &requestedMethod, const QString &project,
                                             const QString &location, const QString &key) const {
    const auto storedMethod = m_settings.value("agyAuthMethod", "oauth-personal").toString();
    const auto method = requestedMethod.isEmpty() ? storedMethod : requestedMethod;
    QJsonObject auth{{"authMethod", method}, {"apiKey", key}};
    if (method == "oauth-business" || method == "agent-platform") {
        auth.insert("gcpProject", project.isEmpty() ? m_settings.value("agyGcpProject").toString() : project.trimmed());
        auth.insert("gcpLocation", location.isEmpty() ? m_settings.value("agyGcpLocation").toString() : location.trimmed());
    } else {
        auth.insert("gcpProject", QString());
        auth.insert("gcpLocation", QString());
    }
    return auth;
}

bool HostController::canEditAgySetup() const {
    const auto source = m_agySetup.value("source").toString();
    return m_bridgeReady && !m_qaMode && !m_exiting && !m_agySetup.value("busy").toBool()
        && !source.isEmpty() && source != "environment" && source != "unsupported";
}

static bool agyGoogleMethod(const QString &method) {
    return method == "oauth-personal" || method == "oauth-business";
}

void HostController::beginAgySetup() {
    m_agySetup.insert("busy", true);
    m_agySetup.remove("verification");
    emit agySetupChanged();
}

void HostController::finishAgySetup(const QJsonObject &info, const QString &verification) {
    const auto source = info.value("source").toString();
    if (QStringList{"none", "saved", "environment", "unsupported", "vaultError"}.contains(source)) m_agySetup.insert("source", source);
    for (const auto key : {"requiredVersion", "authMethod", "gcpProject", "gcpLocation"}) {
        if (info.contains(key)) m_agySetup.insert(QString::fromLatin1(key), info.value(key).toString());
    }
    if (verification == "loginRequired") m_agySetup.insert("authorizationUrl", info.value("authorizationUrl").toString());
    else {
        m_agySetup.remove("authorizationUrl");
        m_agySetup.remove("loginInProgress");
        m_agySetup.remove("loginCancelling");
    }
    if (info.contains("installed")) m_agySetup.insert("installed", info.value("installed").toBool());
    if (info.contains("desktopInstalled")) m_agySetup.insert("desktopInstalled", info.value("desktopInstalled").toBool());
    if (info.contains("accounts") && info.value("accounts").isArray()) m_agySetup.insert("accounts", info.value("accounts").toArray().toVariantList());
    if (info.contains("activeAccountId")) m_agySetup.insert("activeAccountId", info.value("activeAccountId").toString());
    if (source == "none" || source == "environment" || source == "unsupported") {
        bool clearedQuota = false;
        for (auto it = m_providerQuotas.begin(); it != m_providerQuotas.end(); ) {
            if (it.key().startsWith(QStringLiteral("agy:"))) { it = m_providerQuotas.erase(it); clearedQuota = true; }
            else ++it;
        }
        if (clearedQuota) emit providersChanged();
    }
    m_agySetup.insert("busy", false);
    m_agySetup.insert("verification", verification);
    emit agySetupChanged();
    emit accountsChanged();
}

void HostController::persistAgyAuth(const QJsonObject &config) {
    m_settings.setValue("agyAuthMethod", config.value("authMethod").toString("oauth-personal"));
    m_settings.setValue("agyGcpProject", config.value("gcpProject").toString());
    m_settings.setValue("agyGcpLocation", config.value("gcpLocation").toString());
    m_settings.sync();
}

void HostController::runAgyVault(AgyVaultAction action, const QString &key, std::function<void(std::optional<QString>)> done) {
    const auto path = m_agyVaultPath;
    if (path.isEmpty()) { done(std::nullopt); return; }
    const auto generation = m_agyBridgeGeneration;
    auto *watcher = new QFutureWatcher<std::optional<QString>>(this);
    connect(watcher, &QFutureWatcher<std::optional<QString>>::finished, this, [this, watcher, generation, done = std::move(done)] {
        auto result = watcher->result();
        watcher->deleteLater();
        if (generation == m_agyBridgeGeneration && m_bridgeReady && !m_exiting) done(std::move(result));
    });
    watcher->setFuture(QtConcurrent::run(&m_agyVaultPool, [path, action, key, testVault = m_agyVaultForTest]() -> std::optional<QString> {
        if (testVault) return testVault(action, path, key);
        constexpr auto scope = CredentialStore::Scope::Agy;
        if (action == AgyVaultAction::Save)
            return CredentialStore::save(path, {{"key", key}}, nullptr, scope) ? std::optional<QString>(key) : std::nullopt;
        if (action == AgyVaultAction::Remove)
            return CredentialStore::clear(path, nullptr, scope) ? std::optional<QString>(QString()) : std::nullopt;
        QString error;
        const auto data = CredentialStore::load(path, &error, scope);
        const auto stored = normalizedAgyKey(data.value("key").toString());
        if (!error.isEmpty() || (!data.isEmpty() && stored.isEmpty())) return std::nullopt;
        return stored;
    }));
}

void HostController::loadAgyCredential() {
    if (!canEditAgySetup()) return;
    beginAgySetup();
    runAgyVault(AgyVaultAction::Load, {}, [this](auto key) {
        if (!key) { finishAgySetup({{"source", "vaultError"}}, "vaultError"); return; }
        auto method = m_settings.value("agyAuthMethod").toString();
        if (method.isEmpty() && !key->isEmpty()) method = "gemini-api-key"; // Existing Key-only install.
        if (method != "agent-platform" && key->isEmpty()) { finishAgySetup({{"source", "none"}}); return; }
        const auto auth = agyAuthSettings(method, {}, {}, *key);
        const auto id = command("agy.setup.verify", {{"auth", auth}}, [this, auth](const QJsonValue &result) {
            const auto obj = result.toObject();
            const auto checked = obj.value("verification").toString();
            if (checked == "verified") applyAgyCredential(auth, checked);
            else {
                static const QStringList kVerifyStates{
                    QStringLiteral("rejected"), QStringLiteral("invalid"),
                    QStringLiteral("profileBusy"), QStringLiteral("cliMissing"), QStringLiteral("cliIncompatible")
                };
                finishAgySetup({}, kVerifyStates.contains(checked) ? checked : obj.value("errorCode").toString(QStringLiteral("unavailable")));
            }
        });
        if (id < 0) finishAgySetup({}, "unavailable");
    });
}

void HostController::applyAgyCredential(const QJsonValue &auth, const QString &verification) {
    const auto id = command("agy.setup.apply", {{"auth", auth}}, [this, auth, verification](const QJsonValue &result) {
        const auto obj = result.toObject();
        if (!result.isObject() || obj.contains("errorCode")) { finishAgySetup({}, obj.value("errorCode").toString(QStringLiteral("applyError"))); return; }
        persistAgyAuth(auth.toObject());
        finishAgySetup(obj, verification);
    });
    if (id < 0) finishAgySetup({}, "applyError");
}

void HostController::saveAgyCredential(const QString &key, const QString &authMethod, const QString &project, const QString &location) {
    if (!canEditAgySetup() || m_agySetup.value("loginInProgress").toBool()) return;
    const auto method = authMethod.isEmpty() ? QStringLiteral("gemini-api-key") : authMethod;
    const auto candidate = normalizedAgyKey(key);
    if ((method != "gemini-api-key" && method != "agent-platform") || (!key.isEmpty() && candidate.isEmpty()) ||
        (candidate.isEmpty() && (method == "gemini-api-key" || project.trimmed().isEmpty() || location.trimmed().isEmpty()))) {
        finishAgySetup({}, "invalid"); return;
    }
    const auto auth = agyAuthSettings(method, project, location, candidate);
    beginAgySetup();
    const auto id = command("agy.setup.verify", {{"auth", auth}}, [this, auth, candidate](const QJsonValue &result) {
        const auto obj = result.toObject();
        const auto checked = obj.value("verification").toString();
        if (checked != "verified") {
            static const QStringList kCandidateStates{
                QStringLiteral("invalid"), QStringLiteral("profileBusy"),
                QStringLiteral("cliMissing"), QStringLiteral("cliIncompatible")
            };
            const auto reason = checked == "rejected" ? QStringLiteral("candidateRejected")
                : kCandidateStates.contains(checked) ? checked
                : obj.value("errorCode").toString(QStringLiteral("unavailable"));
            finishAgySetup({}, reason);
            return;
        }
        runAgyVault(candidate.isEmpty() ? AgyVaultAction::Remove : AgyVaultAction::Save, candidate, [this, auth](auto saved) {
            if (!saved) { finishAgySetup({}, "vaultError"); return; }
            applyAgyCredential(auth, "verified");
        });
    });
    if (id < 0) finishAgySetup({}, "unavailable");
}

void HostController::finishAgyLogin(const QJsonValue &result) {
    const auto info = result.toObject();
    if (info.value("verification").toString() == "verified" && agyGoogleMethod(info.value("authMethod").toString())) {
        persistAgyAuth(info);
        finishAgySetup(info, "verified");
    } else if (m_agySetup.value("loginCancelling").toBool()) {
        finishAgySetup({}, "cancelled");
    } else {
        finishAgySetup({}, info.value("errorCode").toString(QStringLiteral("loginFailed")));
    }
}

void HostController::startAgyLogin(const QString &method, const QString &project, const QString &location) {
    if (!canEditAgySetup() || m_agySetup.value("loginInProgress").toBool()) return;
    if (!agyGoogleMethod(method) || (method == "oauth-business" && (project.trimmed().isEmpty() || location.trimmed().isEmpty()))) {
        finishAgySetup({}, "invalid"); return;
    }
    m_agySetup.insert("loginInProgress", true);
    m_agySetup.insert("loginMode", method);
    beginAgySetup();
    const auto id = command("agy.setup.login.start", {{"auth", agyAuthSettings(method, project, location)}}, [this, method](const QJsonValue &result) {
        const auto info = result.toObject();
        if (m_agySetup.value("loginCancelling").toBool()) { finishAgySetup({}, "cancelled"); return; }
        if (info.contains("errorCode")) { finishAgySetup({}, info.value("errorCode").toString()); return; }
        const QUrl url(info.value("authorizationUrl").toString(), QUrl::StrictMode);
        if (method == "oauth-personal") {
            if (url.isValid() && url.scheme() == "https" && url.host() == "accounts.google.com" && url.userInfo().isEmpty()) {
                finishAgySetup(info, "loginRequired");
            } else {
                finishAgySetup({}, "loginStartFailed");
            }
        } else if (!result.isObject() && m_agySetup.value("verification").toString() != "loginRequired") {
            finishAgySetup({}, "loginStartFailed");
        } else {
            finishAgyLogin(result);
        }
    });
    if (id < 0) finishAgySetup({}, "loginStartFailed");
}

void HostController::completeAgyLogin(const QString &code) {
    if (!canEditAgySetup() || m_agySetup.value("verification").toString() != "loginRequired") return;
    beginAgySetup();
    const auto id = command("agy.setup.login.complete", {{"code", code}}, [this](const QJsonValue &result) { finishAgyLogin(result); });
    if (id < 0) finishAgySetup({}, "loginFailed");
}

void HostController::cancelAgyLogin() {
    if (!m_bridgeReady || !m_agySetup.value("loginInProgress").toBool() || m_agySetup.value("loginCancelling").toBool()) return;
    m_agySetup.insert("loginCancelling", true);
    const bool wasBusy = m_agySetup.value("busy").toBool();
    beginAgySetup();
    const auto id = command("agy.setup.login.cancel", {}, [this, wasBusy](const QJsonValue &result) {
        const auto obj = result.toObject();
        const bool ok = result.isObject() && !obj.contains("errorCode");
        if (!wasBusy) finishAgySetup({}, ok ? QStringLiteral("cancelled") : obj.value("errorCode").toString(QStringLiteral("loginFailed")));
        // An in-flight start/complete owns its result, including success that won the race.
    });
    if (id < 0) finishAgySetup({}, "loginFailed");
}

void HostController::retryAgySetup() {
    const auto source = m_agySetup.value("source").toString();
    if (!m_bridgeReady || m_exiting || m_qaMode || m_agySetup.value("busy").toBool() || m_agySetup.value("loginInProgress").toBool()) return;
    const auto savedMethod = m_settings.value("agyAuthMethod").toString();
    if (source != "environment" && !agyGoogleMethod(savedMethod) &&
        (source != "saved" || m_agySetup.value("verification").toString() == "applyError")) { loadAgyCredential(); return; }
    beginAgySetup();
    const auto id = command("agy.setup.retry", {}, [this](const QJsonValue &result) {
        const auto obj = result.toObject();
        const auto verified = obj.value("verification").toString();
        static const QStringList kRetryStates{
            QStringLiteral("verified"), QStringLiteral("rejected"), QStringLiteral("invalid"),
            QStringLiteral("profileBusy"), QStringLiteral("cliMissing"), QStringLiteral("cliIncompatible")
        };
        const auto status = kRetryStates.contains(verified) ? verified : obj.value("errorCode").toString(QStringLiteral("unavailable"));
        finishAgySetup(obj.contains("errorCode") ? QJsonObject() : obj, status);
    });
    if (id < 0) finishAgySetup({}, "unavailable");
}

void HostController::removeAgyCredential() {
    if (!canEditAgySetup() || m_agySetup.value("loginInProgress").toBool()) return;
    const auto source = m_agySetup.value("source").toString();
    if (source != "saved" && source != "vaultError") return;
    beginAgySetup();
    if (source == "saved" && agyGoogleMethod(m_agySetup.value("authMethod").toString())) {
        const auto id = command("agy.setup.logout", {}, [this](const QJsonValue &result) {
            const auto obj = result.toObject();
            const bool ok = result.isObject() && !obj.contains("errorCode");
            finishAgySetup(ok ? obj : QJsonObject(), ok ? QStringLiteral("removed") : obj.value("errorCode").toString(QStringLiteral("applyError")));
        });
        if (id < 0) finishAgySetup({}, "applyError");
    } else runAgyVault(AgyVaultAction::Remove, {}, [this](auto removed) {
        if (!removed) { finishAgySetup({}, "vaultError"); return; }
        applyAgyCredential(QJsonValue(QJsonValue::Null), "removed");
    });
}

void HostController::saveOpenClaw(const QString &url, const QString &token, const QString &access, bool clearToken, const QString &auth) {
    if (!m_bridgeReady || busy() || m_openClaw.value("source").toString() != "file") return;
    QJsonObject params{{"url", url}, {"token", token}, {"clearToken", clearToken}};
    if (!access.isEmpty()) params.insert("access", access);
    if (!auth.isEmpty()) params.insert("auth", auth);
    command("openclaw.save", params, [this](const QJsonValue &result) {
        m_openClaw = result.toObject().toVariantMap();
        m_openClawConnection.clear();
        m_openClawNative.clear();
        emit openClawNativeChanged();
        emit openClawChanged();
        // Preserve the current connection when validation or persistence failed.
        reconnectOpenClaw();
        setMessage(m_openClaw.value("url").toString().isEmpty() ? "OpenClaw 连接配置已移除" : "OpenClaw 配置已保存");
    });
}
void HostController::readOpenClawNative() {
    if (!m_bridgeReady || !m_desiredRunning || busy() || m_methods.values().contains("openclaw.config.read") || !m_openClawConnection.value("canEdit").toBool()) return;
    m_openClawNative.clear(); m_openClawNativeFeedback.clear();
    emit openClawNativeChanged();
    command("openclaw.config.read", {}, [this](const QJsonValue &value) {
        const auto result = value.toObject();
        if (!m_desiredRunning || !m_openClawConnection.value("canEdit").toBool()) return;
        if (result.value("ticket").toString().isEmpty() || !result.value("fields").isArray()) {
            m_openClawNativeFeedback = "Gateway 配置未确认，请重新读取。";
            return;
        }
        m_openClawNative = result.toVariantMap();
        emit openClawNativeChanged();
    });
}
void HostController::applyOpenClawNative(const QVariantMap &changes) {
    const auto ticket = m_openClawNative.value("ticket").toString();
    if (!m_bridgeReady || !m_desiredRunning || busy() || ticket.isEmpty() || !m_openClawConnection.value("canEdit").toBool() || changes.isEmpty()) return;
    m_openClawNativeFeedback.clear();
    command("openclaw.config.apply", {{"ticket", ticket}, {"changes", QJsonObject::fromVariantMap(changes)}}, [this](const QJsonValue &value) {
        const auto result = value.toObject();
        const auto state = result.value("state").toString();
        m_openClawNative.clear();
        m_openClawNativeFeedback = state == "unchanged" ? "Gateway 配置没有变化。"
            : state != "saved" ? "未确认是否保存，请重新读取配置。"
            : result.value("restarting").toBool() ? "已保存。等待 Gateway 重启后重新读取。" : "已保存。";
        emit openClawNativeChanged();
    });
}
void HostController::reconnectOpenClaw() {
    if (!m_bridgeReady || busy() || m_openClaw.isEmpty()) return;
    if (pauseForChange()) afterQueuedCommands([this] { resumeAfterChange(); });
}
void HostController::saveHermesRemote(const QString &host, int port, const QString &profile) {
    if (!m_bridgeReady || busy() || m_hermesRemote.value("source").toString() != "file") return;
    command("hermes.remote.save", {{"host", host}, {"port", port}, {"profile", profile}}, [this](const QJsonValue &result) {
        m_hermesRemote = result.toObject().toVariantMap();
        emit hermesRemoteChanged();
        reconnectHermesRemote();
        setMessage(m_hermesRemote.value("host").toString().isEmpty() ? "Hermes 已恢复为本机接入" : "Hermes SSH 配置已保存");
    });
}
void HostController::reconnectHermesRemote() {
    if (!m_bridgeReady || busy() || m_hermesRemote.isEmpty()) return;
    if (pauseForChange()) afterQueuedCommands([this] { resumeAfterChange(); });
}
void HostController::stopHost() { m_desiredRunning = false; m_resumePending = false; m_settings.setValue("runHost", false); setPairing({}); command("stop"); }
void HostController::pair() {
    command("pair", {}, [this](const QJsonValue &value) {
        const auto result = value.toObject();
        setPairing(result.value("qr").toString(), qint64(result.value("expiresAt").toDouble()));
    });
}
void HostController::cancelPair() { setPairing({}); command("cancelPair"); }
void HostController::revoke(const QString &deviceId) { command("revoke", {{"deviceId", deviceId}}, [this](const QJsonValue &) { setMessage("设备已撤销，连接立即失效"); }); }
void HostController::renameDevice(const QString &deviceId, const QString &label) { command("renameDevice", {{"deviceId", deviceId}, {"label", label}}); }
void HostController::detectAgents(bool checkLatest) {
    auto params = agentSettings(); params.insert("checkLatest", checkLatest);
    const int id = command("detect", params, [this](const QJsonValue &value) { m_agents = value.toArray().toVariantList(); emit changed(); });
    if (checkLatest && id >= 0) {
        m_lastAgentUpdateCheckAt = QDateTime::currentMSecsSinceEpoch();
        m_agentUpdateCheckTicks = 0;
    }
}
void HostController::updateAgent(const QString &kind) {
    if (!m_bridgeReady || agentInstalling()) return;
    m_agentInstallKind = kind; m_agentInstallStage = "queued"; m_agentInstallVersion = kind == "claude" ? "" : "latest"; emit changed();
    command("updateAgent", {{"kind", kind}}, [this, kind](const QJsonValue &value) {
        const auto result = value.toObject();
        if (kind != "claude") { m_settings.setValue(kind + "Entry", result.value("entry").toString()); m_settings.sync(); }
        const auto warning = result.value("restartWarning").toString();
        const auto deferred = result.value("deferredRestart").toBool();
        m_agentInstallStage = warning.isEmpty() ? "done" : "restartFailed"; clearDownload(); m_agentInstallVersion = result.value("version").toString();
        setMessage(kind == "claude" ? "Claude Code 已更新到最新版本 " + result.value("version").toString() + "。运行中会话不受影响，新开的会话将使用新版本。" : warning.isEmpty() ? kind + " " + result.value("version").toString() + " 已更新到最新版本" +
            (deferred ? "，当前后台任务继续运行，空闲后自动切换新版本。" : result.value("restarted").toBool() ? "，后台已自动重启。请从 Host 重新打开网页。" : "") : warning); detectAgents();
    });
}
void HostController::cancelInstall() {
    if (!agentInstalling() || m_agentInstallStage == "cancelling" || m_agentInstallStage == "restarting") return;
    m_agentInstallStage = "cancelling"; clearDownload(); emit changed();
    command("cancelInstall");
}
void HostController::installAllAgents(const QString &action) {
    if (!m_bridgeReady || agentInstalling()) return;
    m_agentInstallStage = "queued"; emit changed();
    command("installAll", {{"action", action}}, [this](const QJsonValue &value) {
        const auto result = value.toObject();
        const auto failures = result.value("failures").toArray().toVariantList();
        const auto warnings = result.value("warnings").toArray().toVariantList();
        QStringList details; for (const auto &failure : failures) details.append(failure.toString());
        for (const auto &warning : warnings) details.append(warning.toString());
        m_agentInstallStage = result.value("cancelled").toBool() ? "cancelled" : !failures.isEmpty() ? "error" : !warnings.isEmpty() ? "restartFailed" : "done";
        clearDownload();
        setMessage(QString("%1：成功 %2 项，失败 %3 项%4").arg(m_agentInstallStage == "cancelled" ? "批量操作已取消" : "批量操作完成").arg(result.value("succeeded").toInt()).arg(failures.size()).arg(details.isEmpty() ? "" : "\n" + details.join('\n')));
        detectAgents();
    });
}
void HostController::activateInstallation(const QString &kind, const QString &id) {
    if (!m_bridgeReady || agentInstalling()) return;
    command("activateInstallation", {{"kind", kind}, {"id", id}}, [this](const QJsonValue &value) {
        const auto result = value.toObject();
        const auto deferred = result.value("deferredRestart").toBool();
        setMessage("已切换到 Agent " + result.value("version").toString() + (deferred ? "，当前后台任务继续运行，空闲后自动生效。" : "")); detectAgents();
    });
}
void HostController::piCommand(const QString &action) {
    command("piCommand", {{"action", action}}, [this, action](const QJsonValue &value) {
        m_agents = value.toArray().toVariantList(); emit changed();
        setMessage(action == "install" ? "已安装终端命令 pi，新开的终端窗口里即可使用" : "已移除终端命令 pi");
    });
}
void HostController::enableCodexTerminal() {
    command("enableCodexTerminal", {{"runtimeRoot", m_runtimeRoot}}, [this](const QJsonValue &value) {
        m_agents = value.toArray().toVariantList(); emit changed();
        setMessage("终端接入已修复。请重新打开终端。");
    });
}
void HostController::setOpenCodeTuiTabs(bool enabled) {
    if (!m_bridgeReady || busy() || !openCodeTuiTabsSupported() || enabled == m_openCodeTuiTabsEnabled || (enabled && !agentEnabled("opencode"))) return;
    command("openCodeTuiTabs", {{"enabled", enabled}}, [this](const QJsonValue &value) {
        const auto choice = value.toObject().value("enabled");
        if (!choice.isBool()) { setMessage("无法确认 OpenCode 会话栏设置"); return; }
        m_openCodeTuiTabsEnabled = choice.toBool();
        setMessage(m_openCodeTuiTabsEnabled ? "已启用 OpenCode 会话栏同步" : "已停止同步新会话，已有标签保持不变");
    });
}
void HostController::selectAgentEntry(const QString &kind, const QString &entry) {
    if (!m_bridgeReady || agentInstalling() || activityKinds().contains("agentEntry") || !manualCliKinds.contains(kind)) return;
    command("selectAgentEntry", {{"kind", kind}, {"entry", entry}}, [this, kind](const QJsonValue &value) {
        const auto selected = value.toObject().value("entry");
        if (!selected.isString()) { emit agentEntryFinished(kind, "无法确认所选路径"); return; }
        if (selected.toString().isEmpty()) {
            m_settings.remove(kind + "ManualEntry");
            m_settings.remove(kind + "Entry");
        } else m_settings.setValue(kind + "ManualEntry", selected.toString());
        m_settings.sync();
        emit agentEntryFinished(kind, {});
        detectAgents();
    });
}
void HostController::selectCodexEntry(const QString &entry) {
    if (!m_bridgeReady || agentInstalling()) return;
    command("selectCodexEntry", {{"entry", entry}}, [this](const QJsonValue &value) {
        const auto result = value.toObject();
        m_settings.setValue("codexEntry", result.value("entry").toString()); m_settings.sync();
        setMessage("已切换到 Codex " + result.value("version").toString() + (result.value("deferredRestart").toBool() ? "，当前后台任务继续运行，空闲后自动生效。" : "")); detectAgents();
    });
}
static bool isNativeProviderKind(const QString &kind) {
    return QStringList{"opencode", "openclaw", "hermes", "kimiCode"}.contains(kind);
}
void HostController::setProviders(const QVariantList &providers) {
    if (m_providers == providers) return;
    m_providers = providers; emit providersChanged();
}
void HostController::setProviderPresets(const QVariantList &presets) {
    if (m_providerPresets == presets) return;
    m_providerPresets = presets; emit providerPresetsChanged();
}
void HostController::loadProviders(const QString &kind) {
    if (!m_bridgeReady) return;
    if (m_providerKind != kind) { setProviders({}); setProviderPresets({}); ++m_draftGeneration; }
    m_providerKind = kind; emit changed();
    command("provider.list", {{"kind", kind}}, [this, kind](const QJsonValue &value) {
        if (m_providerKind == kind) setProviders(value.toArray().toVariantList());
    });
    command("provider.presets", {{"kind", kind}}, [this, kind](const QJsonValue &value) {
        if (m_providerKind == kind) setProviderPresets(value.toArray().toVariantList());
    });
    if (kind == "pi") command("provider.piDefault", {}, [this](const QJsonValue &value) { m_piDefaultProvider = value.toString(); emit changed(); });
    if (kind == "codex" || kind == "claude") loadAccounts(kind);
}
void HostController::reorderProviders(const QVariantList &ids) {
    const auto kind = m_providerKind;
    command("provider.reorder", {{"kind", kind}, {"ids", QJsonArray::fromVariantList(ids)}}, [this, kind](const QJsonValue &value) {
        if (kind == m_providerKind) setProviders(value.toArray().toVariantList());
    });
}
void HostController::editProvider(const QString &id) {
    const auto generation = ++m_draftGeneration;
    command("provider.draft", {{"kind", m_providerKind}, {"id", id}}, [this, generation](const QJsonValue &value) { if (generation == m_draftGeneration) emit providerDraftReady(value.toObject().toVariantMap()); });
}
void HostController::presetProvider(const QString &id) {
    const auto generation = ++m_draftGeneration;
    command("provider.draft", {{"kind", m_providerKind}, {"presetId", id == "custom" ? QString() : id}}, [this, generation](const QJsonValue &value) { if (generation == m_draftGeneration) emit providerDraftReady(value.toObject().toVariantMap()); });
}
void HostController::previewProvider(const QVariantMap &draft) {
    const auto generation = m_draftGeneration;
    command("provider.preview", QJsonObject::fromVariantMap(draft), [this, generation](const QJsonValue &value) { if (generation == m_draftGeneration) emit providerPreviewReady(value.toObject().toVariantMap()); });
}
void HostController::loadCodexPreferences() {
    command("provider.codexPreferences", {}, [this](const QJsonValue &value) { emit codexPreferencesReady(value.toObject().toVariantMap()); });
}
void HostController::saveCodexPreferences(const QVariantMap &preferences) {
    command("provider.saveCodexPreferences", QJsonObject::fromVariantMap(preferences), [this](const QJsonValue &) { emit codexPreferencesSaved(); setMessage("Codex 通用配置已保存"); });
}
void HostController::checkProvider(const QString &id) {
    if (checkingProviderIds().contains(id)) return;
    const auto kind = m_providerKind;
    command("provider.check", {{"kind", kind}, {"id", id}}, [this, kind](const QJsonValue &value) {
        if (kind != m_providerKind) return;
        const auto result = value.toObject();
        const bool failed = result.value("status").toString() == "failed";
        emit providerInfoReady("端点连通性", failed ? "端点无法连接或请求超时" : QString("端点可达，%1 ms，HTTP %2\n此检查不验证 API Key 或模型权限。").arg(result.value("latencyMs").toInt()).arg(result.value("httpStatus").toInt()));
    });
}
void HostController::querySubscription(const QString &id, const QString &kindOverride) {
    const auto kind = kindOverride.trimmed().isEmpty() ? m_providerKind : kindOverride.trimmed();
    if (kind.isEmpty() || id.trimmed().isEmpty()) return;
    command("provider.subscription", {{"kind", kind}, {"id", id}}, [this, kind, id](const QJsonValue &value) {
        if (kind == "agy") {
            if (m_agySetup.value("source").toString() != "saved") return;
            const auto activeAccountId = m_agySetup.value("activeAccountId").toString();
            if (!activeAccountId.isEmpty() && id != "antigravity" && activeAccountId != id) return;
        } else {
            if (kind != m_providerKind) return;
            bool current = false;
            for (const auto &item : m_providers) {
                const auto provider = item.toMap();
                if (provider.value("id").toString() == id && provider.value("enabled").toBool()) current = true;
            }
            if (!current) return;
        }
        const auto quota = value.toObject();
        QVariantMap summary;
        QStringList lines;
        for (const auto &item : quota.value("windows").toArray()) {
            const auto window = item.toObject();
            const auto name = window.value("name").toString();
            const auto label = name == "five_hour" ? QStringLiteral("5 小时配额") : QStringLiteral("周配额");
            if (window.value("remainingPercent").isDouble()) {
                summary.insert(name == "five_hour" ? QStringLiteral("fiveHour") : QStringLiteral("sevenDay"),
                               qRound(window.value("remainingPercent").toDouble()));
            }
            QString line = label + "：" + (window.value("remainingPercent").isDouble()
                ? "剩余 " + QString::number(window.value("remainingPercent").toDouble(), 'f', 1) + "%" : "暂不可用");
            if (window.value("resetsAt").isDouble()) line += "\n重置时间：" + QDateTime::fromMSecsSinceEpoch(static_cast<qint64>(window.value("resetsAt").toDouble())).toString("yyyy-MM-dd HH:mm");
            lines.append(line);
        }
        QVariantList poolEntries;
        QStringList poolLines;
        for (const auto &poolValue : quota.value("pools").toArray()) {
            const auto poolObj = poolValue.toObject();
            const auto poolLabel = poolObj.value("label").toString().trimmed();
            if (poolLabel.isEmpty()) continue;
            QVariantMap poolEntry;
            poolEntry.insert("id", poolObj.value("id").toString());
            poolEntry.insert("label", poolLabel);
            QString fiveText = QStringLiteral("—");
            QString sevenText = QStringLiteral("—");
            for (const auto &windowValue : poolObj.value("windows").toArray()) {
                const auto w = windowValue.toObject();
                const auto wName = w.value("name").toString();
                if (!w.value("remainingPercent").isDouble()) continue;
                const double pct = w.value("remainingPercent").toDouble();
                if (wName == "five_hour") {
                    poolEntry.insert("fiveHour", qRound(pct));
                    fiveText = QString::number(pct, 'f', 1) + "%";
                } else if (wName == "seven_day") {
                    poolEntry.insert("sevenDay", qRound(pct));
                    sevenText = QString::number(pct, 'f', 1) + "%";
                }
            }
            poolEntries.append(poolEntry);
            poolLines.append(QString("%1：5 小时 %2 · 周 %3").arg(poolLabel, fiveText, sevenText));
        }
        if (!poolEntries.isEmpty()) {
            summary.insert("pools", poolEntries);
            lines.append(QStringLiteral("模型配额池：\n") + poolLines.join("\n"));
        }
        if (!summary.isEmpty()) {
            m_providerQuotas.insert(kind + ":" + id, summary);
            emit providersChanged();
        }
        lines.append("查询时间：" + QDateTime::fromMSecsSinceEpoch(static_cast<qint64>(quota.value("checkedAt").toDouble())).toString("yyyy-MM-dd HH:mm"));
        emit providerInfoReady("当前订阅配额", lines.join("\n\n"));
    });
}
void HostController::fetchProviderModels(const QVariantMap &draft) {
    if (providerModelsLoading()) return;
    const auto generation = m_draftGeneration;
    command("provider.models", QJsonObject::fromVariantMap(draft), [this, generation](const QJsonValue &value) { if (generation == m_draftGeneration) emit providerModelsReady(value.toArray().toVariantList()); });
}
void HostController::oauthAccount(const QString &operation, const QString &id) {
    command("provider.oauth", {{"operation", operation}, {"accountId", id}}, [this, operation](const QJsonValue &value) {
        emit oauthAccountResult(operation, value.toVariant());
        if (operation == "import" || operation == "default" || operation == "remove"
            || (operation == "poll" && value.isObject() && !value.toObject().value("pending").toBool(true))) {
            loadAccounts("codex");
            if (m_providerKind == "codex") loadProviders("codex");
        }
    });
}
void HostController::copyText(const QString &text) {
    if (auto *clipboard = QApplication::clipboard()) clipboard->setText(text);
}
void HostController::loadAutoSwitch() {
    if (!m_bridgeReady) return;
    command("provider.autoSwitch.state", {}, [this](const QJsonValue &value) {
        if (!value.isObject()) return;
        m_autoSwitch = value.toObject().toVariantMap();
        emit autoSwitchChanged();
        emit accountsChanged();
    });
}
void HostController::setAutoSwitchEnabled(bool enabled) {
    if (!m_bridgeReady) return;
    const QVariantMap previous = m_autoSwitch;
    m_autoSwitch.insert("enabled", enabled);
    emit autoSwitchChanged();
    const auto id = command("provider.autoSwitch.update", {{"enabled", enabled}}, [this](const QJsonValue &value) {
        if (!value.isObject()) return;
        m_autoSwitch = value.toObject().toVariantMap();
        emit autoSwitchChanged();
        emit accountsChanged();
    });
    if (id < 0) {
        m_autoSwitch = previous;
        emit autoSwitchChanged();
    } else {
        m_optimisticAutoSwitchUpdates.insert(id, previous);
    }
}
void HostController::setAccountPaused(const QString &kind, const QString &accountId, bool paused) {
    if (!m_bridgeReady || kind.trimmed().isEmpty() || accountId.trimmed().isEmpty()) return;
    QJsonObject params{{"agentKind", kind.trimmed()}};
    params.insert(paused ? QStringLiteral("pauseAccountId") : QStringLiteral("resumeAccountId"), accountId.trimmed());
    command("provider.autoSwitch.update", params, [this](const QJsonValue &value) {
        if (!value.isObject()) return;
        m_autoSwitch = value.toObject().toVariantMap();
        emit autoSwitchChanged();
        emit accountsChanged();
    });
}
void HostController::moveAccountOrder(const QString &kind, const QString &accountId, int delta, const QVariantList &currentIds) {
    if (!m_bridgeReady || kind.trimmed().isEmpty() || accountId.trimmed().isEmpty() || delta == 0) return;
    QJsonArray ids;
    for (const auto &v : currentIds) {
        const auto s = v.toString().trimmed();
        if (!s.isEmpty()) ids.append(s);
    }
    QJsonObject move{{"accountId", accountId.trimmed()}, {"delta", delta}};
    if (!ids.isEmpty()) move.insert("currentIds", ids);
    command("provider.autoSwitch.update", {{"agentKind", kind.trimmed()}, {"moveAccountOrder", move}}, [this](const QJsonValue &value) {
        if (!value.isObject()) return;
        m_autoSwitch = value.toObject().toVariantMap();
        emit autoSwitchChanged();
        emit accountsChanged();
    });
}
void HostController::loadAccounts(const QString &kind) {
    if (!m_bridgeReady) return;
    if (kind == "agy") {
        command("agy.accounts.list", {}, [this](const QJsonValue &value) {
            if (!value.isObject()) return;
            const auto obj = value.toObject();
            if (obj.value("accounts").isArray()) m_agySetup.insert("accounts", obj.value("accounts").toArray().toVariantList());
            if (obj.contains("activeAccountId")) m_agySetup.insert("activeAccountId", obj.value("activeAccountId").toString());
            emit agySetupChanged();
            emit accountsChanged();
        });
        return;
    }
    if (kind != "codex" && kind != "claude") return;
    command("provider.accounts.state", {{"kind", kind}}, [this, kind](const QJsonValue &value) {
        if (!value.isObject()) return;
        if (kind == "codex") m_codexAccounts = value.toObject().toVariantMap();
        else m_claudeAccounts = value.toObject().toVariantMap();
        emit accountsChanged();
    });
}
void HostController::selectAccount(const QString &kind, const QString &accountId) {
    if (!m_bridgeReady) return;
    if (kind == "agy") { selectAgyAccount(accountId); return; }
    if (kind != "codex" && kind != "claude") return;
    auto &state = (kind == "codex") ? m_codexAccounts : m_claudeAccounts;
    const QVariantMap previous = state;
    // Optimistic 0ms active-account update so desktop clicks feel instantaneous without gray-out locking.
    state.insert("activeMode", accountId.isEmpty() ? QStringLiteral("native") : QStringLiteral("managed"));
    state.insert("activeAccountId", accountId.isEmpty() ? QVariant() : QVariant(accountId));
    QString nextProviderId = accountId.isEmpty() ? state.value("nativeProviderId").toString() : QString();
    QVariantList updatedAccounts;
    for (const auto &entry : state.value("accounts").toList()) {
        auto map = entry.toMap();
        const bool isTarget = !accountId.isEmpty() && map.value("id").toString() == accountId;
        map.insert("active", isTarget);
        if (isTarget && !map.value("providerId").toString().isEmpty()) {
            nextProviderId = map.value("providerId").toString();
        }
        updatedAccounts.append(map);
    }
    state.insert("accounts", updatedAccounts);
    if (!nextProviderId.isEmpty()) state.insert("activeProviderId", nextProviderId);
    emit accountsChanged();

    QJsonObject params{{"kind", kind}};
    if (!accountId.isEmpty()) params.insert("accountId", accountId);
    const auto id = command("provider.accounts.select", params, [this, kind](const QJsonValue &value) {
        m_accountSwitching = false;
        const auto obj = value.toObject();
        if (obj.value("accounts").isObject()) {
            if (kind == "codex") m_codexAccounts = obj.value("accounts").toObject().toVariantMap();
            else m_claudeAccounts = obj.value("accounts").toObject().toVariantMap();
        }
        if (obj.value("providers").isArray() && m_providerKind == kind) {
            setProviders(obj.value("providers").toArray().toVariantList());
        }
        emit accountsChanged();
        setMessage(kind == "codex" ? "已切换 Codex 账号" : "已切换 Claude 账号");
    });
    if (id < 0) {
        state = previous;
        m_accountSwitching = false;
        emit accountsChanged();
    } else {
        m_optimisticAccountSelects.insert(id, {kind, previous});
    }
}
void HostController::renameAccount(const QString &kind, const QString &accountId, const QString &displayName) {
    if (!m_bridgeReady || accountId.isEmpty()) return;
    if (kind == "agy") { renameAgyAccount(accountId, displayName); return; }
    if (kind != "codex" && kind != "claude") return;
    command("provider.accounts.rename", {{"kind", kind}, {"accountId", accountId}, {"displayName", displayName}}, [this, kind](const QJsonValue &value) {
        const auto obj = value.toObject();
        if (obj.value("accounts").isObject()) {
            if (kind == "codex") m_codexAccounts = obj.value("accounts").toObject().toVariantMap();
            else m_claudeAccounts = obj.value("accounts").toObject().toVariantMap();
        }
        if (obj.value("providers").isArray() && m_providerKind == kind) {
            setProviders(obj.value("providers").toArray().toVariantList());
        }
        emit accountsChanged();
    });
}
void HostController::removeAccount(const QString &kind, const QString &accountId) {
    if (!m_bridgeReady || accountId.isEmpty()) return;
    if (kind == "agy") { removeAgyAccount(accountId); return; }
    if (kind != "codex" && kind != "claude") return;
    command("provider.accounts.remove", {{"kind", kind}, {"accountId", accountId}}, [this, kind](const QJsonValue &value) {
        const auto obj = value.toObject();
        if (obj.value("accounts").isObject()) {
            if (kind == "codex") m_codexAccounts = obj.value("accounts").toObject().toVariantMap();
            else m_claudeAccounts = obj.value("accounts").toObject().toVariantMap();
        }
        if (obj.value("providers").isArray() && m_providerKind == kind) {
            setProviders(obj.value("providers").toArray().toVariantList());
        }
        emit accountsChanged();
    });
}
void HostController::startClaudeLogin(const QString &targetId) {
    if (!m_bridgeReady || m_claudeLogin.value("inProgress").toBool()) return;
    m_claudeLogin = QVariantMap{{"inProgress", true}, {"targetId", targetId}};
    emit claudeLoginChanged();
    QJsonObject params;
    if (!targetId.isEmpty()) params.insert("targetId", targetId);
    const auto id = command("provider.claude.login.start", params, [this](const QJsonValue &) {});
    if (id < 0) { m_claudeLogin.insert("inProgress", false); emit claudeLoginChanged(); }
}
void HostController::cancelClaudeLogin() {
    if (!m_bridgeReady || !m_claudeLogin.value("inProgress").toBool()) return;
    command("provider.claude.login.cancel", {}, [this](const QJsonValue &) {
        m_claudeLogin.insert("inProgress", false);
        m_claudeLogin.remove("authorizationUrl");
        emit claudeLoginChanged();
    });
}
void HostController::startAgyAccountLogin(const QString &method, const QString &project, const QString &location, const QString &targetId, const QString &label) {
    if (!canEditAgySetup() || m_agySetup.value("loginInProgress").toBool()) return;
    if (!agyGoogleMethod(method) || (method == "oauth-business" && (project.trimmed().isEmpty() || location.trimmed().isEmpty()))) {
        finishAgySetup({}, "invalid"); return;
    }
    m_agySetup.insert("loginInProgress", true);
    m_agySetup.insert("loginMode", method);
    beginAgySetup();
    QJsonObject params{{"auth", agyAuthSettings(method, project, location)}, {"addAccount", true}};
    if (!targetId.isEmpty()) params.insert("targetId", targetId);
    if (!label.trimmed().isEmpty()) params.insert("label", label.trimmed());
    const auto id = command("agy.setup.login.start", params, [this, method](const QJsonValue &result) {
        const auto info = result.toObject();
        if (m_agySetup.value("loginCancelling").toBool()) { finishAgySetup({}, "cancelled"); return; }
        if (info.contains("errorCode")) { finishAgySetup({}, info.value("errorCode").toString()); return; }
        const QUrl url(info.value("authorizationUrl").toString(), QUrl::StrictMode);
        if (method == "oauth-personal") {
            if (url.isValid() && url.scheme() == "https" && url.host() == "accounts.google.com" && url.userInfo().isEmpty()) {
                finishAgySetup(info, "loginRequired");
            } else {
                finishAgySetup({}, "loginStartFailed");
            }
        } else if (!result.isObject() && m_agySetup.value("verification").toString() != "loginRequired") {
            finishAgySetup({}, "loginStartFailed");
        } else {
            finishAgyLogin(result);
        }
    });
    if (id < 0) finishAgySetup({}, "loginStartFailed");
}
void HostController::saveAgyAccountCredential(const QString &key, const QString &authMethod, const QString &project, const QString &location, const QString &label, const QString &accountId) {
    if (!canEditAgySetup() || m_agySetup.value("loginInProgress").toBool()) return;
    const auto method = authMethod.isEmpty() ? QStringLiteral("gemini-api-key") : authMethod;
    const auto candidate = normalizedAgyKey(key);
    if ((method != "gemini-api-key" && method != "agent-platform") || (!key.isEmpty() && candidate.isEmpty()) ||
        (candidate.isEmpty() && (method == "gemini-api-key" || project.trimmed().isEmpty() || location.trimmed().isEmpty()))) {
        finishAgySetup({}, "invalid"); return;
    }
    const auto auth = agyAuthSettings(method, project, location, candidate);
    const auto targetId = accountId.trimmed().isEmpty() ? QUuid::createUuid().toString(QUuid::WithoutBraces) : accountId.trimmed();
    beginAgySetup();
    const auto id = command("agy.setup.verify", {{"auth", auth}}, [this, auth, candidate, targetId, label](const QJsonValue &result) {
        const auto obj = result.toObject();
        const auto checked = obj.value("verification").toString();
        if (checked != "verified") {
            static const QStringList kCandidateStates{
                QStringLiteral("invalid"), QStringLiteral("profileBusy"),
                QStringLiteral("cliMissing"), QStringLiteral("cliIncompatible")
            };
            const auto reason = checked == "rejected" ? QStringLiteral("candidateRejected")
                : kCandidateStates.contains(checked) ? checked
                : obj.value("errorCode").toString(QStringLiteral("unavailable"));
            finishAgySetup({}, reason);
            return;
        }
        auto applyAccount = [this, auth, targetId, label] {
            QJsonObject params{{"auth", auth}, {"accountId", targetId}, {"addAccount", true}};
            if (!label.trimmed().isEmpty()) params.insert("label", label.trimmed());
            const auto applyId = command("agy.setup.apply", params, [this, auth](const QJsonValue &res) {
                const auto resObj = res.toObject();
                if (!res.isObject() || resObj.contains("errorCode")) { finishAgySetup({}, resObj.value("errorCode").toString(QStringLiteral("applyError"))); return; }
                persistAgyAuth(auth);
                finishAgySetup(resObj, "verified");
            });
            if (applyId < 0) finishAgySetup({}, "applyError");
        };
        if (candidate.isEmpty()) { applyAccount(); return; }
        const auto path = m_agyVaultPath;
        if (path.isEmpty()) { finishAgySetup({}, "vaultError"); return; }
        const auto generation = m_agyBridgeGeneration;
        auto *watcher = new QFutureWatcher<bool>(this);
        connect(watcher, &QFutureWatcher<bool>::finished, this, [this, watcher, generation, applyAccount] {
            const bool saved = watcher->result();
            watcher->deleteLater();
            if (generation != m_agyBridgeGeneration || !m_bridgeReady || m_exiting) return;
            if (!saved) { finishAgySetup({}, "vaultError"); return; }
            applyAccount();
        });
        watcher->setFuture(QtConcurrent::run(&m_agyVaultPool, [path, targetId, candidate, testVault = m_agyVaultForTest]() -> bool {
            if (testVault) return testVault(AgyVaultAction::Save, path, candidate).has_value();
            QString err;
            auto data = CredentialStore::load(path, &err, CredentialStore::Scope::Agy);
            if (!err.isEmpty()) return false;
            auto accounts = data.value("accounts").toObject();
            accounts.insert(targetId, candidate);
            data.insert("accounts", accounts);
            if (targetId == "default" || !data.contains("key")) data.insert("key", candidate);
            return CredentialStore::save(path, data, nullptr, CredentialStore::Scope::Agy);
        }));
    });
    if (id < 0) finishAgySetup({}, "unavailable");
}
void HostController::selectAgyAccount(const QString &accountId) {
    if (!m_bridgeReady || accountId.trimmed().isEmpty()) return;
    const QVariantMap previousAgy = m_agySetup;
    // Optimistic 0ms active-account update on the AGY dock without graying out the UI.
    m_agySetup.insert("activeAccountId", accountId);
    if (m_agySetup.value("source").toString() == "none") m_agySetup.insert("source", QStringLiteral("saved"));
    QVariantList updatedAccounts;
    for (const auto &entry : m_agySetup.value("accounts").toList()) {
        auto map = entry.toMap();
        map.insert("active", map.value("id").toString() == accountId);
        updatedAccounts.append(map);
    }
    m_agySetup.insert("accounts", updatedAccounts);
    emit agySetupChanged();
    emit accountsChanged();

    const auto doSelect = [this, accountId, previousAgy] {
        const auto id = command("agy.accounts.select", {{"accountId", accountId}}, [this](const QJsonValue &value) {
            m_accountSwitching = false;
            if (value.isObject()) {
                const auto obj = value.toObject();
                persistAgyAuth(obj);
                finishAgySetup(obj, "verified");
                setMessage("已切换 Antigravity 账号");
            } else {
                emit accountsChanged();
            }
        });
        if (id < 0) {
            m_agySetup = previousAgy;
            m_accountSwitching = false;
            emit agySetupChanged();
            emit accountsChanged();
        } else {
            m_optimisticAccountSelects.insert(id, {QStringLiteral("agy"), previousAgy});
        }
    };
    // Check if the target account uses a vault API key and hydrate it into Host memory before switching.
    bool needsVaultKey = false;
    for (const auto &entry : previousAgy.value("accounts").toList()) {
        const auto map = entry.toMap();
        if (map.value("id").toString() == accountId && map.value("hasVaultKey").toBool()) needsVaultKey = true;
    }
    if (!needsVaultKey || m_agyVaultPath.isEmpty()) { doSelect(); return; }
    const auto path = m_agyVaultPath;
    const auto generation = m_agyBridgeGeneration;
    auto *watcher = new QFutureWatcher<QString>(this);
    connect(watcher, &QFutureWatcher<QString>::finished, this, [this, watcher, generation, accountId, previousAgy, doSelect] {
        const auto key = watcher->result();
        watcher->deleteLater();
        if (generation != m_agyBridgeGeneration || !m_bridgeReady || m_exiting) {
            m_agySetup = previousAgy;
            m_accountSwitching = false;
            emit agySetupChanged();
            emit accountsChanged();
            return;
        }
        if (key.isEmpty()) { doSelect(); return; }
        command("agy.accounts.setKey", {{"accountId", accountId}, {"apiKey", key}}, [doSelect](const QJsonValue &) { doSelect(); });
    });
    watcher->setFuture(QtConcurrent::run(&m_agyVaultPool, [path, accountId, testVault = m_agyVaultForTest]() -> QString {
        if (testVault) return testVault(AgyVaultAction::Load, path, {}).value_or(QString());
        const auto data = CredentialStore::load(path, nullptr, CredentialStore::Scope::Agy);
        const auto accounts = data.value("accounts").toObject();
        const auto specific = normalizedAgyKey(accounts.value(accountId).toString());
        if (!specific.isEmpty()) return specific;
        return accountId == "default" ? normalizedAgyKey(data.value("key").toString()) : QString();
    }));
}
void HostController::renameAgyAccount(const QString &accountId, const QString &label) {
    if (!m_bridgeReady || accountId.trimmed().isEmpty() || label.trimmed().isEmpty()) return;
    command("agy.accounts.rename", {{"accountId", accountId}, {"label", label.trimmed()}}, [this](const QJsonValue &value) {
        if (value.isObject()) finishAgySetup(value.toObject(), m_agySetup.value("verification").toString());
    });
}
void HostController::removeAgyAccount(const QString &accountId) {
    if (!m_bridgeReady || accountId.trimmed().isEmpty()) return;
    command("agy.accounts.remove", {{"accountId", accountId}}, [this, accountId](const QJsonValue &value) {
        const auto obj = value.toObject();
        if (!obj.isEmpty()) {
            if (m_providerQuotas.remove("agy:" + accountId) > 0) emit providersChanged();
            finishAgySetup(obj, obj.value("source").toString() == "none" ? QStringLiteral("removed") : m_agySetup.value("verification").toString());
            if (obj.value("removedHasVaultKey").toBool() && !m_agyVaultPath.isEmpty()) {
                const auto path = m_agyVaultPath;
                m_agyVaultPool.start([path, accountId] {
                    auto data = CredentialStore::load(path, nullptr, CredentialStore::Scope::Agy);
                    auto accounts = data.value("accounts").toObject();
                    accounts.remove(accountId);
                    data.insert("accounts", accounts);
                    if (accountId == "default") data.remove("key");
                    if (accounts.isEmpty() && !data.contains("key")) CredentialStore::clear(path, nullptr, CredentialStore::Scope::Agy);
                    else CredentialStore::save(path, data, nullptr, CredentialStore::Scope::Agy);
                });
            }
        }
    });
}
void HostController::openProvider(const QString &id) {
    if (!m_bridgeReady || busy()) return;
    QJsonObject params{{"kind", m_providerKind}, {"id", id}};
    if (m_providerKind == "pi" || m_providerKind == "codex") {
        const auto cwd = selectWorkspace(m_providerKind);
        if (cwd.isEmpty()) return;
        params.insert("cwd", cwd);
    }
    command("provider.open", params, [this](const QJsonValue &) { setMessage("供应商已启用，已打开 Agent。Pi 请使用 /model 选择模型。"); });
}
static QString providerEffectiveHint(const QString &kind, bool active) {
    if (!active) return QStringLiteral("供应商已保存至备用列表，可随时一键切换启用");
    if (kind == "claude") return QStringLiteral("供应商已生效；环境变量热更新即时应用，新开会话完整应用全部字段");
    if (kind == "dsh") return QStringLiteral("供应商已热更新生效，无需关闭后台服务或进行中的会话");
    if (kind == "codex") return QStringLiteral("供应商已切换；新请求按最新路由发送，运行中的桌面端或终端重开后刷新模型目录");
    if (kind == "pi") return QStringLiteral("Pi 供应商已更新；新终端即时可用，运行中终端输入 /reload 即可刷新");
    return QStringLiteral("供应商已写入配置文件；新会话即时生效，无需关闭当前连接");
}
void HostController::saveProvider(const QVariantMap &draft) {
    const auto kind = draft.value("kind").toString();
    const auto targetId = draft.value("id").toString();
    command("provider.save", QJsonObject::fromVariantMap(draft), [this, kind, targetId](const QJsonValue &value) {
        if (kind != m_providerKind) return;
        const auto list = value.toArray().toVariantList();
        setProviders(list);
        bool active = false;
        for (const auto &item : list) {
            const auto row = item.toMap();
            if (row.value("id").toString() == targetId && row.value("enabled").toBool()) active = true;
        }
        emit providerSaved();
        setMessage(providerEffectiveHint(kind, active));
    });
}
void HostController::switchProvider(const QString &id, bool enabled) {
    const auto kind = m_providerKind;
    command("provider.switch", {{"kind", kind}, {"id", id}, {"enabled", enabled}}, [this, kind, enabled](const QJsonValue &value) {
        if (kind != m_providerKind) return;
        setProviders(value.toArray().toVariantList());
        setMessage(enabled ? providerEffectiveHint(kind, true) : QStringLiteral("已从配置文件移出，卡片仍保留在列表中"));
    });
}
void HostController::setDefaultProvider(const QString &id) {
    const auto kind = m_providerKind;
    command("provider.default", {{"kind", kind}, {"id", id}}, [this, kind, id](const QJsonValue &value) {
        if (kind != m_providerKind) return;
        setProviders(value.toArray().toVariantList());
        if (kind == "pi") { m_piDefaultProvider = id; emit changed(); }
        setMessage(kind == "pi" ? QStringLiteral("已设为 Pi 默认供应商；运行中终端输入 /reload 后生效") : QStringLiteral("默认供应商已更新，新会话自动生效"));
    });
}
void HostController::removeProvider(const QString &id) {
    const auto kind = m_providerKind;
    command("provider.remove", {{"kind", kind}, {"id", id}}, [this, kind](const QJsonValue &value) { if (kind == m_providerKind) { setProviders(value.toArray().toVariantList()); setMessage("供应商已删除"); } });
}
void HostController::copyProvider(const QString &id) {
    const auto kind = m_providerKind;
    command("provider.copy", {{"kind", kind}, {"id", id}}, [this, kind](const QJsonValue &value) { if (kind == m_providerKind) { setProviders(value.toArray().toVariantList()); setMessage("供应商已复制，请编辑副本后启用"); } });
}
void HostController::applyAgentExtensions(const QJsonObject &snapshot) {
    if (snapshot.isEmpty()) return;
    const double currentRevision = m_agentExtensions.contains("revision") ? m_agentExtensions.value("revision").toDouble() : -1.0;
    if (!m_agentExtensions.isEmpty() && snapshot.value("revision").toDouble(-1) < currentRevision) return;
    m_agentExtensions = snapshot.toVariantMap();
    emit agentExtensionsChanged();
}
void HostController::loadExtensions() {
    if (!m_bridgeReady) return;
    command("extensions.read", {}, [this](const QJsonValue &value) { applyAgentExtensions(value.toObject()); });
}
void HostController::loadExtensionMcp(const QString &id) {
    if (!m_bridgeReady || id.trimmed().isEmpty()) return;
    const auto generation = ++m_draftGeneration;
    command("extensions.mcp.get", {{"id", id}}, [this, generation](const QJsonValue &value) {
        if (generation == m_draftGeneration) emit extensionMcpLoaded(value.toObject().toVariantMap());
    });
}
void HostController::saveExtensionMcp(const QVariantMap &draft) {
    if (!m_bridgeReady) return;
    QJsonObject params = QJsonObject::fromVariantMap(draft);
    if (!params.contains("expectedRevision") && m_agentExtensions.contains("revision"))
        params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.mcp.save", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        const auto status = res.value("status").toString();
        const auto msg = res.value("message").toString();
        if (status == "conflict") { setMessage(msg.isEmpty() ? "扩展配置发生冲突，请刷新后重试" : msg); return; }
        emit extensionSaved("mcp");
        setMessage(msg.isEmpty() ? "MCP 服务已保存并同步到已启用目标" : "MCP 服务已保存：" + msg);
    });
}
void HostController::deleteExtensionMcp(const QString &id) {
    if (!m_bridgeReady || id.trimmed().isEmpty()) return;
    QJsonObject params{{"id", id}};
    if (m_agentExtensions.contains("revision")) params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.mcp.delete", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        if (res.value("status").toString() == "conflict") setMessage(res.value("message").toString("扩展配置已变化，请重试"));
        else setMessage("MCP 服务已删除");
    });
}
void HostController::toggleExtensionMcp(const QString &serverId, const QString &target, bool enabled) {
    if (!m_bridgeReady) return;
    QJsonObject params{{"serverId", serverId}, {"target", target}, {"enabled", enabled}};
    if (m_agentExtensions.contains("revision")) params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.mcp.toggle", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        const auto msg = res.value("message").toString();
        if (res.value("status").toString() == "conflict") setMessage(msg.isEmpty() ? "无法切换该目标 MCP 状态" : msg);
        else if (!msg.isEmpty()) setMessage(msg);
    });
}
void HostController::installExtensionSkill(const QVariantMap &draft) {
    if (!m_bridgeReady) return;
    QJsonObject params = QJsonObject::fromVariantMap(draft);
    if (!params.contains("expectedRevision") && m_agentExtensions.contains("revision"))
        params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.skill.install", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        const auto status = res.value("status").toString();
        const auto msg = res.value("message").toString();
        if (status == "conflict") { setMessage(msg.isEmpty() ? "Skill 安装冲突，请检查同名目录" : msg); return; }
        emit extensionSaved("skill");
        setMessage(msg.isEmpty() ? "Skill 已安装并同步目标" : "Skill 已安装：" + msg);
    });
}
void HostController::deleteExtensionSkill(const QString &id, bool keepSsotFiles) {
    if (!m_bridgeReady || id.trimmed().isEmpty()) return;
    QJsonObject params{{"id", id}, {"keepSsotFiles", keepSsotFiles}};
    if (m_agentExtensions.contains("revision")) params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.skill.delete", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        if (res.value("status").toString() == "conflict") setMessage(res.value("message").toString("扩展配置已变化，请重试"));
        else setMessage("Skill 已移除");
    });
}
void HostController::toggleExtensionSkill(const QString &skillId, const QString &target, bool enabled) {
    if (!m_bridgeReady) return;
    QJsonObject params{{"skillId", skillId}, {"target", target}, {"enabled", enabled}};
    if (m_agentExtensions.contains("revision")) params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.skill.toggle", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        const auto msg = res.value("message").toString();
        if (res.value("status").toString() == "conflict") setMessage(msg.isEmpty() ? "无法切换该目标 Skill 状态" : msg);
        else if (!msg.isEmpty()) setMessage(msg);
    });
}
void HostController::setExtensionDeployMode(const QString &mode) {
    if (!m_bridgeReady) return;
    QJsonObject params{{"mode", mode}};
    if (m_agentExtensions.contains("revision")) params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.deployMode.set", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        if (res.value("status").toString() == "conflict") setMessage(res.value("message").toString("扩展配置已变化，请重试"));
        else setMessage("Skill 部署模式已更新，新启用的目标将按新模式部署");
    });
}
void HostController::importExtensions(const QStringList &sources) {
    if (!m_bridgeReady) return;
    QJsonObject params;
    if (!sources.isEmpty()) params.insert("sources", QJsonArray::fromStringList(sources));
    if (m_agentExtensions.contains("revision")) params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.import", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        const int mcpCount = res.value("importedMcpIds").toArray().size() + res.value("updatedMcpIds").toArray().size();
        const int skillCount = res.value("importedSkillIds").toArray().size() + res.value("updatedSkillIds").toArray().size();
        if (res.value("status").toString() == "conflict") setMessage("扩展配置已变化，请重试导入");
        else if (mcpCount == 0 && skillCount == 0) setMessage("没有发现新的本机或 CC Switch 扩展配置");
        else setMessage(QString("已导入或更新 %1 个 MCP、%2 个 Skill").arg(mcpCount).arg(skillCount));
    });
}
void HostController::resyncExtensions(const QString &target) {
    if (!m_bridgeReady) return;
    QJsonObject params;
    if (!target.trimmed().isEmpty()) params.insert("target", target.trimmed());
    if (m_agentExtensions.contains("revision")) params.insert("expectedRevision", m_agentExtensions.value("revision").toDouble());
    command("extensions.resync", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyAgentExtensions(res.value("snapshot").toObject());
        const auto msg = res.value("message").toString();
        if (res.value("status").toString() == "conflict") setMessage(msg.isEmpty() ? "部分扩展目标存在冲突，未覆盖手动修改项" : msg);
        else setMessage(msg.isEmpty() ? "已重新同步扩展配置" : msg);
    });
}
void HostController::applyCustomAgents(const QJsonObject &snapshot) {
    if (snapshot.isEmpty() || !snapshot.contains("agents")) return;
    m_customAgents = snapshot.toVariantMap();
    emit customAgentsChanged();
}
void HostController::refreshCustomAgents() {
    if (!m_bridgeReady) return;
    command("customAgents.read", {}, [this](const QJsonValue &value) { applyCustomAgents(value.toObject()); });
}
void HostController::upsertCustomAgent(const QVariantMap &agent, bool allowOverwrite) {
    if (!m_bridgeReady) return;
    command("customAgents.upsert", {{"agent", QJsonObject::fromVariantMap(agent)}, {"allowOverwrite", allowOverwrite}}, [this](const QJsonValue &value) {
        applyCustomAgents(value.toObject());
        emit customAgentsSaved("upsert");
        setMessage("接入 Agent 已保存");
    });
}
void HostController::setCustomAgentEnabled(const QString &slug, bool enabled) {
    if (!m_bridgeReady || slug.trimmed().isEmpty()) return;
    command("customAgents.setEnabled", {{"slug", slug.trimmed()}, {"enabled", enabled}}, [this, enabled](const QJsonValue &value) {
        applyCustomAgents(value.toObject());
        setMessage(enabled ? "接入 Agent 已启用" : "接入 Agent 已停用");
    });
}
void HostController::removeCustomAgent(const QString &slug) {
    if (!m_bridgeReady || slug.trimmed().isEmpty()) return;
    command("customAgents.remove", {{"slug", slug.trimmed()}}, [this](const QJsonValue &value) {
        applyCustomAgents(value.toObject());
        setMessage("接入 Agent 已移除");
    });
}
void HostController::importCustomAgentServers(const QString &jsonText) {
    if (!m_bridgeReady || jsonText.trimmed().isEmpty()) return;
    command("customAgents.importAgentServers", {{"json", jsonText}}, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyCustomAgents(res.value("snapshot").toObject());
        const int count = res.value("importedCount").toInt();
        emit customAgentsSaved("import");
        setMessage(count > 0 ? QString("已导入 %1 个接入 Agent").arg(count) : "未发现可导入的 Agent 配置");
    });
}
void HostController::reconnectCustomAgent(const QString &slug) {
    if (!m_bridgeReady || slug.trimmed().isEmpty()) return;
    command("customAgents.reconnect", {{"slug", slug.trimmed()}}, [this](const QJsonValue &value) {
        applyCustomAgents(value.toObject());
        setMessage("已请求重连接入 Agent");
    });
}
void HostController::applyHostBot(const QJsonObject &snapshot, bool forceSwitch) {
    if (snapshot.isEmpty() || !snapshot.contains("revision")) return;
    const QString incomingRaw = snapshot.value("botId").toString(QStringLiteral("default")).trimmed();
    const QString incomingId = incomingRaw.isEmpty() ? QStringLiteral("default") : incomingRaw;
    const QVariantMap incomingMap = snapshot.toVariantMap();
    const double prevCachedRev = (m_botSnapshots.contains(incomingId) && m_botSnapshots.value(incomingId).contains("revision"))
        ? m_botSnapshots.value(incomingId).value("revision").toDouble()
        : -1.0;
    if (snapshot.value("revision").toDouble(-1.0) >= prevCachedRev) {
        m_botSnapshots.insert(incomingId, incomingMap);
    }
    m_prefetchedBotIds.insert(incomingId);

    const auto maybePrefetchFleet = [this](const QVariantList &bots) {
        if (!m_bridgeReady) return;
        for (const QVariant &entry : bots) {
            const QVariantMap m = entry.toMap();
            const QString id = m.value("id").toString().trimmed();
            if (id.isEmpty() || m_prefetchedBotIds.contains(id)) continue;
            m_prefetchedBotIds.insert(id);
            loadBot(id);
        }
    };

    if (!forceSwitch && !m_hostBot.isEmpty() && incomingId != m_selectedBotId) {
        bool touched = false;
        if (snapshot.contains("bots")) {
            const QVariant botsVar = snapshot.value("bots").toVariant();
            m_hostBot.insert(QStringLiteral("bots"), botsVar);
            maybePrefetchFleet(botsVar.toList());
            touched = true;
        }
        if (snapshot.contains("availableModels")) {
            m_hostBot.insert(QStringLiteral("availableModels"), snapshot.value("availableModels").toVariant());
            touched = true;
        }
        if (snapshot.contains("availableEngines")) {
            m_hostBot.insert(QStringLiteral("availableEngines"), snapshot.value("availableEngines").toVariant());
            touched = true;
        }
        if (m_hostBot.value("modelId").toString().trimmed().isEmpty()) {
            if (snapshot.contains("modelReady")) {
                m_hostBot.insert(QStringLiteral("modelReady"), snapshot.value("modelReady").toVariant());
                touched = true;
            }
            if (snapshot.value("modelId").toString().trimmed().isEmpty() && snapshot.contains("modelLabel")) {
                m_hostBot.insert(QStringLiteral("modelLabel"), snapshot.value("modelLabel").toVariant());
                touched = true;
            }
        }
        if (touched) emit hostBotChanged();
        return;
    }
    const QString currentRaw = m_hostBot.value("botId").toString().trimmed();
    const QString currentId = currentRaw.isEmpty() ? QStringLiteral("default") : currentRaw;
    const double currentRevision = (currentId == incomingId && m_hostBot.contains("revision"))
        ? m_hostBot.value("revision").toDouble()
        : -1.0;
    if (!forceSwitch && currentId == incomingId && !m_hostBot.isEmpty() && snapshot.value("revision").toDouble(-1) < currentRevision) return;
    if (m_selectedBotId != incomingId) {
        m_selectedBotId = incomingId;
        emit selectedBotIdChanged();
    }
    m_hostBot = incomingMap;
    emit hostBotChanged();
    if (snapshot.contains("bots")) {
        maybePrefetchFleet(snapshot.value("bots").toVariant().toList());
    }
}
void HostController::loadBot(const QString &botId) {
    if (!m_bridgeReady) return;
    const QString target = botId.trimmed().isEmpty() ? m_selectedBotId : botId.trimmed();
    QJsonObject params{{"botId", target}};
    command("bot.read", params, [this](const QJsonValue &value) {
        const auto obj = value.toObject();
        applyHostBot(obj.contains("snapshot") ? obj.value("snapshot").toObject() : obj, false);
    });
}
void HostController::selectBot(const QString &botId) {
    const QString target = botId.trimmed().isEmpty() ? QStringLiteral("default") : botId.trimmed();
    if (m_selectedBotId != target) {
        m_selectedBotId = target;
        emit selectedBotIdChanged();
    }
    if (!m_hostBot.isEmpty()) {
        const QVariantList bots = m_hostBot.value(QStringLiteral("bots")).toList();
        QVariantMap matchedSummary;
        for (const QVariant &entry : bots) {
            const QVariantMap item = entry.toMap();
            if (item.value(QStringLiteral("id")).toString().trimmed() == target) {
                matchedSummary = item;
                break;
            }
        }
        QVariantMap optimistic = m_botSnapshots.contains(target) ? m_botSnapshots.value(target) : QVariantMap{};
        if (optimistic.isEmpty() && !matchedSummary.isEmpty()) {
            optimistic = m_hostBot;
            optimistic.insert(QStringLiteral("revision"), 0);
            optimistic.insert(QStringLiteral("items"), QVariantList{});
            optimistic.insert(QStringLiteral("collabGroups"), QVariantList{});
            optimistic.insert(QStringLiteral("settledRecords"), QVariantList{});
            optimistic.remove(QStringLiteral("deskDigest"));
            optimistic.remove(QStringLiteral("supportedThinkingLevels"));
            optimistic.remove(QStringLiteral("modelId"));
            optimistic.remove(QStringLiteral("modelReady"));
            optimistic.insert(QStringLiteral("modelReady"), true);
            const QString summaryModelLabel = matchedSummary.value(QStringLiteral("modelLabel")).toString().trimmed();
            if (!summaryModelLabel.isEmpty()) {
                optimistic.insert(QStringLiteral("modelLabel"), summaryModelLabel);
            } else {
                optimistic.remove(QStringLiteral("modelLabel"));
            }
            const QString summaryThinking = matchedSummary.value(QStringLiteral("thinkingLevel")).toString().trimmed();
            if (!summaryThinking.isEmpty()) {
                optimistic.insert(QStringLiteral("thinkingLevel"), summaryThinking);
            } else {
                optimistic.remove(QStringLiteral("thinkingLevel"));
            }
            optimistic.remove(QStringLiteral("codexWorkerPermissionSettings"));
            optimistic.remove(QStringLiteral("soul"));
            optimistic.remove(QStringLiteral("memory"));
            optimistic.remove(QStringLiteral("memoryTopics"));
            optimistic.remove(QStringLiteral("schedules"));
            optimistic.remove(QStringLiteral("connectors"));
            optimistic.remove(QStringLiteral("asyncDecisions"));
        }
        if (!optimistic.isEmpty()) {
            optimistic.insert(QStringLiteral("botId"), target);
            optimistic.insert(QStringLiteral("bots"), bots);
            if (m_hostBot.contains(QStringLiteral("templates")))
                optimistic.insert(QStringLiteral("templates"), m_hostBot.value(QStringLiteral("templates")));
            if (m_hostBot.contains(QStringLiteral("availableModels")))
                optimistic.insert(QStringLiteral("availableModels"), m_hostBot.value(QStringLiteral("availableModels")));
            if (m_hostBot.contains(QStringLiteral("availableEngines")))
                optimistic.insert(QStringLiteral("availableEngines"), m_hostBot.value(QStringLiteral("availableEngines")));
            if (m_hostBot.contains(QStringLiteral("knownDirectories")))
                optimistic.insert(QStringLiteral("knownDirectories"), m_hostBot.value(QStringLiteral("knownDirectories")));
            if (!matchedSummary.isEmpty()) {
                if (matchedSummary.contains(QStringLiteral("name"))) optimistic.insert(QStringLiteral("name"), matchedSummary.value(QStringLiteral("name")));
                if (matchedSummary.contains(QStringLiteral("avatarId"))) optimistic.insert(QStringLiteral("avatarId"), matchedSummary.value(QStringLiteral("avatarId")));
                if (matchedSummary.contains(QStringLiteral("avatarColor"))) optimistic.insert(QStringLiteral("avatarColor"), matchedSummary.value(QStringLiteral("avatarColor")));
                if (matchedSummary.contains(QStringLiteral("enabled"))) optimistic.insert(QStringLiteral("enabled"), matchedSummary.value(QStringLiteral("enabled")));
                if (matchedSummary.contains(QStringLiteral("status"))) optimistic.insert(QStringLiteral("status"), matchedSummary.value(QStringLiteral("status")));
                if (matchedSummary.contains(QStringLiteral("runtimeId"))) optimistic.insert(QStringLiteral("runtimeId"), matchedSummary.value(QStringLiteral("runtimeId")));
                if (matchedSummary.contains(QStringLiteral("sessionId"))) optimistic.insert(QStringLiteral("sessionId"), matchedSummary.value(QStringLiteral("sessionId")));
                if (matchedSummary.contains(QStringLiteral("homeDir"))) optimistic.insert(QStringLiteral("homeDir"), matchedSummary.value(QStringLiteral("homeDir")));
                if (matchedSummary.contains(QStringLiteral("runningCount"))) optimistic.insert(QStringLiteral("runningCount"), matchedSummary.value(QStringLiteral("runningCount")));
                if (matchedSummary.contains(QStringLiteral("needsYouCount"))) optimistic.insert(QStringLiteral("needsYouCount"), matchedSummary.value(QStringLiteral("needsYouCount")));
                if (matchedSummary.contains(QStringLiteral("isDefault"))) optimistic.insert(QStringLiteral("isDefault"), matchedSummary.value(QStringLiteral("isDefault")));
                if (matchedSummary.contains(QStringLiteral("specialty"))) optimistic.insert(QStringLiteral("specialty"), matchedSummary.value(QStringLiteral("specialty")));
                if (matchedSummary.contains(QStringLiteral("decisionMode"))) optimistic.insert(QStringLiteral("decisionMode"), matchedSummary.value(QStringLiteral("decisionMode")));
                if (matchedSummary.contains(QStringLiteral("allowApprovalDelegation"))) optimistic.insert(QStringLiteral("allowApprovalDelegation"), matchedSummary.value(QStringLiteral("allowApprovalDelegation")));
                if (matchedSummary.contains(QStringLiteral("projectDirs"))) optimistic.insert(QStringLiteral("projectDirs"), matchedSummary.value(QStringLiteral("projectDirs")));
                const QString summaryEngine = matchedSummary.value(QStringLiteral("engineKind")).toString().trimmed();
                optimistic.insert(QStringLiteral("engineKind"), summaryEngine.isEmpty() ? QStringLiteral("orbis") : summaryEngine);
            }
            if (m_hostBot != optimistic) {
                m_hostBot = optimistic;
                emit hostBotChanged();
            }
        }
    }
    loadBot(target);
}
void HostController::createBot(const QString &name, const QString &templateId, const QString &soul, const QString &avatarColor, const QString &avatarId, const QVariantList &projectDirs, const QString &engineKind) {
    if (!m_bridgeReady) return;
    QJsonObject params;
    if (!name.trimmed().isEmpty()) params.insert("name", name.trimmed());
    if (!templateId.trimmed().isEmpty()) params.insert("templateId", templateId.trimmed());
    if (!soul.trimmed().isEmpty()) params.insert("soul", soul);
    if (!avatarId.trimmed().isEmpty()) params.insert("avatarId", avatarId.trimmed());
    if (!avatarColor.trimmed().isEmpty()) params.insert("avatarColor", avatarColor.trimmed());
    if (!projectDirs.isEmpty()) {
        QJsonArray dirsArr;
        for (const auto &v : projectDirs) {
            const auto d = v.toString().trimmed();
            if (!d.isEmpty()) dirsArr.append(d);
        }
        if (!dirsArr.isEmpty()) params.insert("projectDirs", dirsArr);
    }
    if (!engineKind.trimmed().isEmpty()) params.insert("engineKind", engineKind.trimmed());
    command("bot.create", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res, true);
        const auto msg = res.value("message").toString();
        setMessage(msg.isEmpty() ? "已创建新的项目 Bot" : msg);
    });
}
void HostController::deleteBot(const QString &botId) {
    if (!m_bridgeReady || botId.trimmed().isEmpty()) return;
    QJsonObject params{{"botId", botId.trimmed()}};
    command("bot.delete", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res, true);
        const auto msg = res.value("message").toString();
        setMessage(msg.isEmpty() ? "已删除 Bot" : msg);
    });
}
void HostController::saveBot(const QVariantMap &draft) {
    if (!m_bridgeReady) return;
    QJsonObject params = QJsonObject::fromVariantMap(draft);
    if (!params.contains("botId")) params.insert("botId", m_selectedBotId);
    if (!params.contains("expectedRevision") && m_hostBot.contains("revision"))
        params.insert("expectedRevision", m_hostBot.value("revision").toDouble());
    command("bot.save", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
        const auto status = res.value("status").toString();
        const auto msg = res.value("message").toString();
        if (status == "conflict") setMessage(msg.isEmpty() ? "Bot 配置已在其他端更新，请刷新后重试" : msg);
        else if (status == "error") setMessage(msg.isEmpty() ? "保存 Bot 设置失败" : msg);
        else if (status == "unchanged") setMessage(msg.isEmpty() ? "未检测到变更" : msg);
        else setMessage(msg.isEmpty() ? "Bot 设置已保存" : msg);
    });
}
void HostController::upsertBotConnector(const QVariantMap &payload) {
    if (!m_bridgeReady) { emit botConnectorSaveFinished(QStringLiteral("Host 核心尚未就绪")); return; }
    QJsonObject params = QJsonObject::fromVariantMap(payload);
    if (!params.contains("botId")) params.insert("botId", m_selectedBotId);
    if (!params.contains("expectedRevision") && m_hostBot.contains("revision"))
        params.insert("expectedRevision", m_hostBot.value("revision").toDouble());
    const int id = command("bot.connector.upsert", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        if (res.contains("snapshot")) applyHostBot(res.value("snapshot").toObject());
        const auto status = res.value("status").toString();
        const auto msg = res.value("message").toString();
        const bool saved = status == "applied" || status == "unchanged";
        const QString fallback = status == "conflict" ? QStringLiteral("Bot 配置已在其他端更新，请刷新后重试")
            : saved ? QStringLiteral("渠道配置已保存") : QStringLiteral("保存渠道配置失败");
        const QString message = msg.isEmpty() ? fallback : msg;
        setMessage(message);
        emit botConnectorSaveFinished(saved ? QString() : message);
        const auto generated = res.value("generatedSigningSecret").toString();
        if (!generated.isEmpty()) {
            m_lastGeneratedWebhookSecret = generated;
            emit botConnectorSecretGenerated();
        }
    });
    if (id < 0) emit botConnectorSaveFinished(QStringLiteral("保存渠道配置失败"));
}
void HostController::removeBotConnector(const QString &connectorId) {
    if (!m_bridgeReady || connectorId.trimmed().isEmpty()) return;
    QJsonObject params{{"botId", m_selectedBotId}, {"connectorId", connectorId.trimmed()}};
    if (m_hostBot.contains("revision"))
        params.insert("expectedRevision", m_hostBot.value("revision").toDouble());
    command("bot.connector.remove", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        if (res.contains("snapshot")) applyHostBot(res.value("snapshot").toObject());
        const auto status = res.value("status").toString();
        const auto msg = res.value("message").toString();
        if (status == "conflict") setMessage(msg.isEmpty() ? "Bot 配置已在其他端更新，请刷新后重试" : msg);
        else if (status == "error") setMessage(msg.isEmpty() ? "删除渠道失败" : msg);
        else setMessage(msg.isEmpty() ? "已删除渠道" : msg);
    });
}
void HostController::testBotConnector(const QVariantMap &payload) {
    if (!m_bridgeReady) return;
    m_botConnectorTestBusy = true;
    m_botConnectorTestResult.clear();
    emit botConnectorTestChanged();
    QJsonObject params = QJsonObject::fromVariantMap(payload);
    if (!params.contains("botId")) params.insert("botId", m_selectedBotId);
    command("bot.connector.test", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        if (res.contains("snapshot")) applyHostBot(res.value("snapshot").toObject());
        m_botConnectorTestBusy = false;
        const auto testObj = res.value("connectorTest").toObject();
        if (!testObj.isEmpty()) {
            m_botConnectorTestResult = testObj.toVariantMap();
        } else {
            m_botConnectorTestResult = {
                {"ok", false},
                {"latencyMs", 0},
                {"detail", res.value("message").toString("测试连接失败")}
            };
        }
        emit botConnectorTestChanged();
    });
}
void HostController::clearGeneratedWebhookSecret() {
    if (m_lastGeneratedWebhookSecret.isEmpty()) return;
    m_lastGeneratedWebhookSecret.clear();
    emit botConnectorSecretGenerated();
}
void HostController::clearBotConnectorTestResult() {
    if (!m_botConnectorTestBusy && m_botConnectorTestResult.isEmpty()) return;
    m_botConnectorTestBusy = false;
    m_botConnectorTestResult.clear();
    emit botConnectorTestChanged();
}
void HostController::resetBotSession() {
    if (!m_bridgeReady) return;
    QJsonObject params{{"botId", m_selectedBotId}};
    command("bot.reset", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
        setMessage("已开启新的 Bot 对话");
    });
}
void HostController::dismissBotItem(const QString &itemId) {
    if (!m_bridgeReady || itemId.trimmed().isEmpty()) return;
    QJsonObject params{{"botId", m_selectedBotId}, {"itemId", itemId.trimmed()}};
    if (m_hostBot.contains("revision")) params.insert("expectedRevision", m_hostBot.value("revision").toDouble());
    command("bot.item.dismiss", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
    });
}
void HostController::clearCompletedBotItems() {
    if (!m_bridgeReady) return;
    QJsonObject params{{"botId", m_selectedBotId}, {"clearCompleted", true}};
    if (m_hostBot.contains("revision")) params.insert("expectedRevision", m_hostBot.value("revision").toDouble());
    command("bot.item.dismiss", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
    });
}
void HostController::watchBotSession(const QString &runtimeId, bool watch) {
    if (!m_bridgeReady || runtimeId.trimmed().isEmpty()) return;
    QJsonObject params{{"botId", m_selectedBotId}, {"runtimeId", runtimeId.trimmed()}, {"watch", watch}};
    command("bot.watch", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
        const auto msg = res.value("message").toString();
        if (!msg.isEmpty()) setMessage(msg);
    });
}
void HostController::respondBotAction(const QString &itemId, const QString &actionRequestId, const QString &decision, const QString &optionId, const QString &note) {
    if (!m_bridgeReady || itemId.trimmed().isEmpty() || actionRequestId.trimmed().isEmpty()) return;
    QJsonObject params{
        {"botId", m_selectedBotId},
        {"itemId", itemId.trimmed()},
        {"actionRequestId", actionRequestId.trimmed()},
        {"decision", decision.trimmed().isEmpty() ? "approve_once" : decision.trimmed()}
    };
    if (!optionId.trimmed().isEmpty()) params.insert("optionId", optionId.trimmed());
    if (!note.trimmed().isEmpty()) params.insert("note", note.trimmed());
    command("bot.respond", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
        const auto msg = res.value("message").toString();
        if (!msg.isEmpty()) setMessage(msg);
    });
}
void HostController::respondBotDecision(const QString &decisionId, const QString &action, const QVariantList &optionIds, const QString &note) {
    if (!m_bridgeReady || decisionId.trimmed().isEmpty() || action.trimmed().isEmpty()) return;
    QJsonObject params{
        {"botId", m_selectedBotId},
        {"decisionId", decisionId.trimmed()},
        {"action", action.trimmed()}
    };
    QJsonArray ids;
    for (const auto &v : optionIds) {
        const QString s = v.toString().trimmed();
        if (!s.isEmpty()) ids.append(s);
    }
    if (!ids.isEmpty()) params.insert("optionIds", ids);
    if (!note.trimmed().isEmpty()) params.insert("note", note.trimmed());
    command("bot.decision.respond", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
        const auto msg = res.value("message").toString();
        if (!msg.isEmpty()) setMessage(msg);
    });
}
void HostController::controlBot(const QString &action, const QString &itemId, const QString &memoryEntry, bool force, const QString &groupId, const QString &nodeId) {
    if (!m_bridgeReady || action.trimmed().isEmpty()) return;
    QJsonObject params{{"botId", m_selectedBotId}, {"action", action.trimmed()}};
    if (!itemId.trimmed().isEmpty()) params.insert("itemId", itemId.trimmed());
    if (!memoryEntry.trimmed().isEmpty()) params.insert("memoryEntry", memoryEntry.trimmed());
    if (force) params.insert("force", true);
    if (!groupId.trimmed().isEmpty()) params.insert("groupId", groupId.trimmed());
    if (!nodeId.trimmed().isEmpty()) params.insert("nodeId", nodeId.trimmed());
    command("bot.control", params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains("snapshot") ? res.value("snapshot").toObject() : res);
        const auto msg = res.value("message").toString();
        if (!msg.isEmpty()) setMessage(msg);
    });
}
static QJsonObject serializeBotScheduleUpsertInput(const QVariantMap &schedule) {
    static const QSet<QString> kIntFields{
        QStringLiteral("onceAt"),
        QStringLiteral("hour"),
        QStringLiteral("minute"),
        QStringLiteral("dayOfWeek"),
        QStringLiteral("timeoutSeconds"),
        QStringLiteral("precheckTimeoutSeconds"),
        QStringLiteral("missedRunGraceMinutes"),
    };
    static const QSet<QString> kNullableFields{
        QStringLiteral("expression"),
        QStringLiteral("onceAt"),
        QStringLiteral("prompt"),
        QStringLiteral("command"),
        QStringLiteral("cwd"),
        QStringLiteral("agentKind"),
        QStringLiteral("model"),
        QStringLiteral("thinking"),
        QStringLiteral("precheckCommand"),
        QStringLiteral("precheckCwd"),
    };
    QJsonObject out;
    for (auto it = schedule.cbegin(); it != schedule.cend(); ++it) {
        const QString &key = it.key();
        const QVariant &val = it.value();
        if (!val.isValid()) continue;
        if (val.isNull()) {
            if (kNullableFields.contains(key)) out.insert(key, QJsonValue::Null);
            continue;
        }
        if (kIntFields.contains(key)) {
            bool ok = false;
            const double d = val.toDouble(&ok);
            if (ok && std::isfinite(d)) {
                out.insert(key, static_cast<qint64>(std::llround(d)));
            }
            continue;
        }
        out.insert(key, QJsonValue::fromVariant(val));
    }
    return out;
}
static bool replaceScheduleInSnapshotMap(QVariantMap &snap, const QString &scheduleId, const QVariantMap &replacement) {
    if (!snap.contains(QStringLiteral("schedules"))) return false;
    QVariantList list = snap.value(QStringLiteral("schedules")).toList();
    for (int i = 0; i < list.size(); ++i) {
        const QVariantMap item = list.at(i).toMap();
        if (item.value(QStringLiteral("id")).toString().trimmed() == scheduleId) {
            if (item == replacement) return false;
            list[i] = replacement;
            snap.insert(QStringLiteral("schedules"), list);
            return true;
        }
    }
    return false;
}
void HostController::restoreOptimisticBotScheduleToggle(const OptimisticBotScheduleToggle &entry) {
    if (entry.botId.isEmpty() || entry.scheduleId.isEmpty() || entry.previousSchedule.isEmpty()) return;
    if (m_botSnapshots.contains(entry.botId)) {
        QVariantMap cached = m_botSnapshots.value(entry.botId);
        const double cachedRev = cached.value(QStringLiteral("revision"), -1.0).toDouble();
        if (cachedRev <= entry.baseRevision && replaceScheduleInSnapshotMap(cached, entry.scheduleId, entry.previousSchedule)) {
            m_botSnapshots.insert(entry.botId, cached);
        }
    }
    const QString activeRaw = m_hostBot.value(QStringLiteral("botId")).toString().trimmed();
    const QString activeId = activeRaw.isEmpty() ? m_selectedBotId : activeRaw;
    if (!m_hostBot.isEmpty() && activeId == entry.botId) {
        const double activeRev = m_hostBot.value(QStringLiteral("revision"), -1.0).toDouble();
        if (activeRev <= entry.baseRevision && replaceScheduleInSnapshotMap(m_hostBot, entry.scheduleId, entry.previousSchedule)) {
            emit hostBotChanged();
        }
    }
}
void HostController::upsertBotSchedule(const QString &botId, const QVariantMap &schedule) {
    if (!m_bridgeReady || schedule.isEmpty()) return;
    const QString target = botId.trimmed().isEmpty()
        ? (m_selectedBotId.trimmed().isEmpty() ? QStringLiteral("default") : m_selectedBotId.trimmed())
        : botId.trimmed();
    const QJsonObject scheduleObj = serializeBotScheduleUpsertInput(schedule);
    if (scheduleObj.value(QStringLiteral("name")).toString().trimmed().isEmpty()) return;
    QJsonObject params{
        {QStringLiteral("botId"), target},
        {QStringLiteral("action"), QStringLiteral("upsert_schedule")},
        {QStringLiteral("schedule"), scheduleObj},
    };
    command(QStringLiteral("bot.control"), params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains(QStringLiteral("snapshot")) ? res.value(QStringLiteral("snapshot")).toObject() : res);
        const auto status = res.value(QStringLiteral("status")).toString();
        const auto msg = res.value(QStringLiteral("message")).toString();
        if (status == QStringLiteral("error") || status == QStringLiteral("conflict")) {
            setMessage(msg.isEmpty() ? QStringLiteral("保存定时任务失败") : msg);
        } else {
            setMessage(msg.isEmpty() ? QStringLiteral("定时任务已保存") : msg);
        }
    });
}
void HostController::toggleBotSchedule(const QString &botId, const QString &scheduleId, bool enabled) {
    const QString cleanScheduleId = scheduleId.trimmed();
    if (!m_bridgeReady || cleanScheduleId.isEmpty()) return;
    const QString target = botId.trimmed().isEmpty()
        ? (m_selectedBotId.trimmed().isEmpty() ? QStringLiteral("default") : m_selectedBotId.trimmed())
        : botId.trimmed();

    OptimisticBotScheduleToggle optimisticEntry;
    optimisticEntry.botId = target;
    optimisticEntry.scheduleId = cleanScheduleId;

    const auto captureAndPatch = [&](QVariantMap &snap) -> bool {
        if (!snap.contains(QStringLiteral("schedules"))) return false;
        QVariantList list = snap.value(QStringLiteral("schedules")).toList();
        for (int i = 0; i < list.size(); ++i) {
            QVariantMap item = list.at(i).toMap();
            if (item.value(QStringLiteral("id")).toString().trimmed() == cleanScheduleId) {
                if (optimisticEntry.previousSchedule.isEmpty()) {
                    optimisticEntry.previousSchedule = item;
                    optimisticEntry.baseRevision = snap.value(QStringLiteral("revision"), -1.0).toDouble();
                }
                if (item.value(QStringLiteral("enabled")).toBool() == enabled) return false;
                item.insert(QStringLiteral("enabled"), enabled);
                if (enabled && item.contains(QStringLiteral("autoDisabledReason"))) {
                    item.insert(QStringLiteral("autoDisabledReason"), QVariant());
                }
                list[i] = item;
                snap.insert(QStringLiteral("schedules"), list);
                return true;
            }
        }
        return false;
    };

    if (m_botSnapshots.contains(target)) {
        QVariantMap cached = m_botSnapshots.value(target);
        if (captureAndPatch(cached)) m_botSnapshots.insert(target, cached);
    }
    const QString activeRaw = m_hostBot.value(QStringLiteral("botId")).toString().trimmed();
    const QString activeId = activeRaw.isEmpty() ? m_selectedBotId : activeRaw;
    if (!m_hostBot.isEmpty() && activeId == target && captureAndPatch(m_hostBot)) {
        emit hostBotChanged();
    }

    QJsonObject params{
        {QStringLiteral("botId"), target},
        {QStringLiteral("action"), QStringLiteral("toggle_schedule")},
        {QStringLiteral("scheduleId"), cleanScheduleId},
        {QStringLiteral("enabled"), enabled},
    };
    const int reqId = command(QStringLiteral("bot.control"), params, [this, optimisticEntry](const QJsonValue &value) {
        const auto res = value.toObject();
        const auto status = res.value(QStringLiteral("status")).toString();
        const QJsonObject snap = res.contains(QStringLiteral("snapshot"))
            ? res.value(QStringLiteral("snapshot")).toObject()
            : (res.contains(QStringLiteral("revision")) ? res : QJsonObject{});
        if (!snap.isEmpty()) {
            applyHostBot(snap);
        } else if (status == QStringLiteral("error") || status == QStringLiteral("conflict")) {
            restoreOptimisticBotScheduleToggle(optimisticEntry);
        }
        const auto msg = res.value(QStringLiteral("message")).toString();
        if (!msg.isEmpty()) {
            setMessage(msg);
        } else if (status == QStringLiteral("error") || status == QStringLiteral("conflict")) {
            setMessage(QStringLiteral("更新定时任务状态失败"));
        }
    });
    if (reqId < 0) {
        restoreOptimisticBotScheduleToggle(optimisticEntry);
    } else if (!optimisticEntry.previousSchedule.isEmpty()) {
        m_optimisticBotScheduleToggles.insert(reqId, optimisticEntry);
    }
}
void HostController::deleteBotSchedule(const QString &botId, const QString &scheduleId) {
    const QString cleanScheduleId = scheduleId.trimmed();
    if (!m_bridgeReady || cleanScheduleId.isEmpty()) return;
    const QString target = botId.trimmed().isEmpty()
        ? (m_selectedBotId.trimmed().isEmpty() ? QStringLiteral("default") : m_selectedBotId.trimmed())
        : botId.trimmed();
    QJsonObject params{
        {QStringLiteral("botId"), target},
        {QStringLiteral("action"), QStringLiteral("delete_schedule")},
        {QStringLiteral("scheduleId"), cleanScheduleId},
    };
    command(QStringLiteral("bot.control"), params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains(QStringLiteral("snapshot")) ? res.value(QStringLiteral("snapshot")).toObject() : res);
        const auto status = res.value(QStringLiteral("status")).toString();
        const auto msg = res.value(QStringLiteral("message")).toString();
        if (status == QStringLiteral("error") || status == QStringLiteral("conflict")) {
            setMessage(msg.isEmpty() ? QStringLiteral("删除定时任务失败") : msg);
        } else {
            setMessage(msg.isEmpty() ? QStringLiteral("已删除定时任务") : msg);
        }
    });
}
void HostController::runBotScheduleNow(const QString &botId, const QString &scheduleId) {
    const QString cleanScheduleId = scheduleId.trimmed();
    if (!m_bridgeReady || cleanScheduleId.isEmpty()) return;
    const QString target = botId.trimmed().isEmpty()
        ? (m_selectedBotId.trimmed().isEmpty() ? QStringLiteral("default") : m_selectedBotId.trimmed())
        : botId.trimmed();
    QJsonObject params{
        {QStringLiteral("botId"), target},
        {QStringLiteral("action"), QStringLiteral("run_schedule_now")},
        {QStringLiteral("scheduleId"), cleanScheduleId},
    };
    command(QStringLiteral("bot.control"), params, [this](const QJsonValue &value) {
        const auto res = value.toObject();
        applyHostBot(res.contains(QStringLiteral("snapshot")) ? res.value(QStringLiteral("snapshot")).toObject() : res);
        const auto status = res.value(QStringLiteral("status")).toString();
        const auto msg = res.value(QStringLiteral("message")).toString();
        if (status == QStringLiteral("error") || status == QStringLiteral("conflict")) {
            setMessage(msg.isEmpty() ? QStringLiteral("运行定时任务失败") : msg);
        } else {
            setMessage(msg.isEmpty() ? QStringLiteral("已触发定时任务运行") : msg);
        }
    });
}
QString HostController::systemTimeZoneId() const {
    const QString tz = QString::fromUtf8(QTimeZone::systemTimeZoneId()).trimmed();
    return tz.isEmpty() ? QStringLiteral("UTC") : tz;
}
void HostController::readBotItemPreview(const QString &itemId, int generation) {
    const auto botId = m_selectedBotId;
    const int request = command("bot.item.preview", {{"botId", botId}, {"itemId", itemId}},
        [this, botId, itemId, generation](const QJsonValue &value) {
            if (m_selectedBotId == botId) emit botItemPreviewReady(generation, itemId, value.toObject().toVariantMap());
        });
    if (request < 0) emit botItemPreviewReady(generation, itemId, {});
}
void HostController::openBotPath(const QString &path) {
    const QString trimmed = path.trimmed();
    if (trimmed.isEmpty()) return;
    if (!QFileInfo::exists(trimmed)) {
        setMessage("路径尚未创建：" + trimmed);
        return;
    }
    QDesktopServices::openUrl(QUrl::fromLocalFile(trimmed));
}
QString HostController::pickBotWorktreeRoot(const QString &currentPath) {
    const QString initial = !currentPath.trimmed().isEmpty() && QDir(currentPath.trimmed()).exists()
        ? currentPath.trimmed()
        : QDir::homePath();
    const auto dir = QFileDialog::getExistingDirectory(nullptr, "选择目录", initial);
    return dir.trimmed();
}
QVariantList HostController::pickBotDirectories(const QString &currentPath) {
    QString initial = currentPath.trimmed();
    if (!initial.isEmpty()) {
        const QFileInfo fi(initial);
        if (fi.exists() && fi.isDir()) {
            const QString parent = fi.dir().absolutePath();
            if (!parent.isEmpty() && QDir(parent).exists()) initial = parent;
        } else {
            initial.clear();
        }
    }
    if (initial.isEmpty()) {
        const QString saved = m_settings.value("lastBotProjectDirParent").toString().trimmed();
        initial = (!saved.isEmpty() && QDir(saved).exists()) ? saved : QDir::homePath();
    }
    QStringList selected;
#ifdef Q_OS_MACOS
    selected = pickMacDirectoriesModal(QStringLiteral("选择负责目录（可按住 ⌘ 或 Shift 多选）"), initial);
#else
    QFileDialog dialog(nullptr, QStringLiteral("选择负责目录（可按住 Ctrl 或 Shift 多选）"), initial);
    dialog.setFileMode(QFileDialog::Directory);
    dialog.setOption(QFileDialog::ShowDirsOnly, true);
    dialog.setOption(QFileDialog::DontUseNativeDialog, true);
    if (auto *lv = dialog.findChild<QListView *>(QStringLiteral("listView"))) {
        lv->setSelectionMode(QAbstractItemView::ExtendedSelection);
    }
    if (auto *tv = dialog.findChild<QTreeView *>()) {
        tv->setSelectionMode(QAbstractItemView::ExtendedSelection);
    }
    if (dialog.exec() == QDialog::Accepted) {
        selected = dialog.selectedFiles();
    }
#endif
    QVariantList out;
    QStringList seen;
    for (const QString &raw : std::as_const(selected)) {
        const QString clean = QDir::cleanPath(raw.trimmed());
        if (clean.isEmpty() || seen.contains(clean)) continue;
        if (!QFileInfo(clean).isDir()) continue;
        seen.append(clean);
        out.append(clean);
    }
    if (!seen.isEmpty()) {
        const QString parent = QFileInfo(seen.last()).dir().absolutePath();
        if (!parent.isEmpty() && QDir(parent).exists()) {
            m_settings.setValue("lastBotProjectDirParent", parent);
        }
    }
    return out;
}
QString HostController::pickSkillDirectory() {
    const auto dir = QFileDialog::getExistingDirectory(nullptr, "选择本地目录",
        m_settings.value("lastSkillSourceDir", QDir::homePath()).toString());
    if (!dir.isEmpty()) m_settings.setValue("lastSkillSourceDir", dir);
    return dir;
}
static QString terminalAgentLabel(const QString &kind) {
    if (kind == "pi") return "Pi";
    if (kind == "claude") return "Claude Code";
    if (kind == "opencode") return "OpenCode";
    if (kind == "agy") return "Antigravity CLI";
    return "Codex";
}
QString HostController::selectWorkspace(const QString &kind) {
    const auto cwd = QFileDialog::getExistingDirectory(nullptr,
        QString("选择 %1 工作区").arg(terminalAgentLabel(kind)),
        m_settings.value("lastWorkspace", QDir::homePath()).toString());
    if (!cwd.isEmpty()) m_settings.setValue("lastWorkspace", cwd);
    return cwd;
}
void HostController::restartDshServer() {
    if (!m_bridgeReady || busy()) return;
    pauseForChange();
    setMessage("正在重启 DSH Server…");
    command("restartDshServer", {}, [this](const QJsonValue &) {
        setMessage("DSH Server 已就绪，请从 Host 重新打开网页工作台");
    });
    if (m_resumePending) afterQueuedCommands([this] { resumeAfterChange(); });
}
void HostController::openGeminiWebExtensionFolder() {
    const auto path = m_geminiWeb.value("extensionPath").toString().trimmed();
    if (path.isEmpty()) return;
    const QFileInfo info(path);
    const QString resolvedPath = info.exists() ? info.absoluteFilePath() : path;
    const QString nativePath = QDir::toNativeSeparators(resolvedPath);
    bool revealed = false;
    if (m_fileRevealOpener) {
        revealed = m_fileRevealOpener(nativePath);
    } else {
#ifdef Q_OS_MACOS
        if (info.exists()) revealed = revealInMacFinder(resolvedPath);
#elif defined(Q_OS_WIN)
        if (info.exists()) {
            const HRESULT coHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
            if (PIDLIST_ABSOLUTE pidl = ILCreateFromPathW(reinterpret_cast<PCWSTR>(nativePath.utf16()))) {
                revealed = SUCCEEDED(SHOpenFolderAndSelectItems(pidl, 0, nullptr, 0));
                ILFree(pidl);
            }
            if (SUCCEEDED(coHr)) CoUninitialize();
        }
#endif
        if (!revealed) {
            const QString fallbackDir = info.exists() ? info.dir().absolutePath() : resolvedPath;
            revealed = QDesktopServices::openUrl(QUrl::fromLocalFile(fallbackDir));
        }
    }
    if (revealed) {
        setMessage("已定位 chrome-extension 文件夹，可直接拖入浏览器扩展页");
    }
}
void HostController::copyGeminiWebExtensionPath() {
    const auto path = m_geminiWeb.value("extensionPath").toString().trimmed();
    if (path.isEmpty()) return;
    const QFileInfo info(path);
    const QString nativePath = QDir::toNativeSeparators(info.exists() ? info.absoluteFilePath() : path);
    if (auto *clipboard = QApplication::clipboard()) clipboard->setText(nativePath);
    setMessage("扩展文件夹路径已复制");
}
void HostController::openGeminiWebExtensionSetup(const QString &browserKind) {
    if (!m_bridgeReady || !m_desiredRunning || !agentEnabled("geminiWeb")) return;
    const QString requested = browserKind.trimmed().toLower();
    const QString connected = m_geminiWeb.value("connectedBrowser").toString().trimmed().toLower();
    const QString preferred = m_geminiWeb.value("preferredBrowser").toString().trimmed().toLower();
    const QString explicitTarget = !requested.isEmpty() ? requested
        : !connected.isEmpty() ? connected
        : preferred;
    const QString effective = !explicitTarget.isEmpty() ? explicitTarget
#ifdef Q_OS_WIN
        : QStringLiteral("edge");
#else
        : QStringLiteral("chrome");
#endif
    const auto extensionsUrlFor = [](const QString &kind) {
        if (kind == "edge") return QStringLiteral("edge://extensions");
        if (kind == "arc") return QStringLiteral("arc://extensions");
        if (kind == "brave") return QStringLiteral("brave://extensions");
        return QStringLiteral("chrome://extensions");
    };
    const auto browserLabelFor = [](const QString &kind) {
        if (kind == "edge") return QStringLiteral("Microsoft Edge");
        if (kind == "arc") return QStringLiteral("Arc");
        if (kind == "brave") return QStringLiteral("Brave");
        if (kind == "chromium") return QStringLiteral("Chromium");
        return QStringLiteral("Google Chrome");
    };
    const QString extUrl = extensionsUrlFor(effective);
    if (auto *clipboard = QApplication::clipboard()) clipboard->setText(extUrl);
    QJsonObject params;
    if (!explicitTarget.isEmpty()) params.insert("browser", explicitTarget);
    command("geminiWeb.openSetup", params, [this, effective, extUrl, browserLabelFor](const QJsonValue &res) {
        const auto obj = res.toObject();
        const QString finalKind = obj.value("kind").toString(effective).trimmed().toLower();
        const QString finalUrl = obj.value("extensionsUrl").toString(extUrl);
        const QString finalLabel = obj.value("label").toString(browserLabelFor(effective));
        if (finalUrl != extUrl) {
            if (auto *clipboard = QApplication::clipboard()) clipboard->setText(finalUrl);
        }
        const QString devModeHint = finalKind == "edge"
            ? QStringLiteral("请先开启右上角或左侧栏的「开发人员模式」开关，再拖入扩展文件夹")
            : QStringLiteral("请先开启右上角的「开发者模式」开关，再拖入扩展文件夹");
        setMessage(QString("已复制 %1 并打开 %2：在地址栏粘贴回车后，%3").arg(finalUrl, finalLabel, devModeHint));
    });
}
void HostController::updateGeminiWebExtension(const QString &browserKind) {
    if (!m_bridgeReady || !m_desiredRunning || !agentEnabled("geminiWeb")) return;
    const QString requested = browserKind.trimmed().toLower();
    const QString connected = m_geminiWeb.value("connectedBrowser").toString().trimmed().toLower();
    const QString preferred = m_geminiWeb.value("preferredBrowser").toString().trimmed().toLower();
    const QString explicitTarget = !requested.isEmpty() ? requested
        : !connected.isEmpty() ? connected
        : preferred;
    QJsonObject params;
    if (!explicitTarget.isEmpty()) params.insert("browser", explicitTarget);
    command("geminiWeb.updateExtension", params, [this](const QJsonValue &res) {
        const auto obj = res.toObject();
        const QString finalUrl = obj.value("extensionsUrl").toString("chrome://extensions");
        const QString finalLabel = obj.value("label").toString("浏览器");
        if (auto *clipboard = QApplication::clipboard()) clipboard->setText(finalUrl);
        setMessage(QString("已触发 %1 扩展更新（若未自动刷新，请粘贴 %2 点击扩展右下角刷新 ⟳）").arg(finalLabel, finalUrl));
    });
}
void HostController::openAgent(const QString &kind) {
    if (kind == "pi" || kind == "claude") { openAgentTui(kind); return; }
    if (kind == "kimiCode" || kind == "kimiCodeDesktop" || kind == "opencode" || kind == "hermes" || kind == "openclaw" || kind == "agy" || kind == "geminiWeb") {
        if (!m_bridgeReady || busy() || !m_desiredRunning ||
            (kind == "agy" && !agentEnabled(kind)) ||
            (kind == "geminiWeb" && !agentEnabled(kind)) ||
            (kind == "kimiCode" && (!kimiCodeAvailable() || !kimiCodeEnabled())) ||
            (kind == "kimiCodeDesktop" && (!kimiDesktopSupported() || !agentEnabled(kind)))) return;
        const auto label = kind == "kimiCode" ? "Kimi Code Web" : kind == "kimiCodeDesktop" ? "Kimi Code Desktop" : kind == "opencode" ? "OpenCode" : kind == "hermes" ? "Hermes Agent" : kind == "agy" ? "Antigravity CLI" : kind == "geminiWeb" ? "Gemini Web" : "OpenClaw";
        command("openAgent", {{"kind", kind}}, [this, kind, label](const QJsonValue &) {
            if (kind == "geminiWeb" && m_geminiWeb.value("state").toString() != "attached") {
                setMessage("已打开 Gemini 网页");
                return;
            }
            setMessage(QString("%1 已接入").arg(label));
        });
        return;
    }
    command("openAgent", {{"kind", kind}});
}
void HostController::openAgentTui(const QString &kind) {
    const auto canOpen = [&] {
        if (kind != "opencode" && kind != "agy") return m_bridgeReady && !busy();
        return agentChoicesAvailable() && agentEnabled(kind) && m_desiredRunning &&
            std::any_of(m_backends.cbegin(), m_backends.cend(), [&](const QVariant &value) {
                const auto backend = value.toMap();
                return backend.value("kind").toString() == kind && backend.value("ready").toBool();
            });
    };
    if (!canOpen()) return;
    QJsonObject params{{"kind", kind}, {"mode", "tui"}};
    if (kind == "pi" || kind == "codex" || kind == "claude" || kind == "opencode" || kind == "agy") {
        const auto cwd = selectWorkspace(kind);
        // The modal picker processes bridge events; OpenCode / Antigravity CLI may no longer be ready after selection.
        if (cwd.isEmpty() || ((kind == "opencode" || kind == "agy") && !canOpen())) return;
        params.insert("cwd", cwd);
    }
    command("openAgent", params, [this, kind](const QJsonValue &) {
        setMessage(kind == "dsh" ? "已打开 DeepSeek Harness 网页工作台" : QString("已打开 %1 终端界面。请在新窗口中继续操作。").arg(terminalAgentLabel(kind)));
    });
}
void HostController::setAutoStart(bool enabled) {
    if (m_qaMode) {
        if (enabled) setMessage("当前版本不支持登录时自动启动");
        return;
    }
    if (enabled == autoStart()) return;
#if defined(Q_OS_WIN)
    QSettings startupRegistry("HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", QSettings::NativeFormat);
    if (enabled) startupRegistry.setValue("OrbisHost", '"' + QDir::toNativeSeparators(QCoreApplication::applicationFilePath()) + "\" --tray");
    else startupRegistry.remove("OrbisHost");
    startupRegistry.sync();
    if (startupRegistry.status() != QSettings::NoError) { setMessage("无法保存 Windows 登录启动设置"); return; }
#elif defined(Q_OS_MACOS)
    const auto plist = QStandardPaths::writableLocation(QStandardPaths::HomeLocation) + "/Library/LaunchAgents/com.orbis.host.plist";
    QString error;
    if (!writeLoginAgent(plist, QCoreApplication::applicationFilePath(), enabled, &error)) { setMessage(error); return; }
#endif
    m_settings.setValue("autoStart", enabled); m_settings.sync();
    emit changed();
    setMessage(enabled ? "已开启登录启动" : "已关闭登录启动");
}

void HostController::saveSettings(const QString &relay, bool startup, bool codex, const QString &name, bool dsh, const QString &dshUrl, bool piIntegration, bool claudeIntegration, const QString &kimiSource) {
    if (busy()) return;
    const auto normalized = CredentialStore::normalizedRelay(relay);
    if (!validRelay(normalized)) { setMessage("中继地址必须使用 wss://；本机测试可使用 ws://127.0.0.1"); return; }
    if (m_qaMode && normalized != CredentialStore::normalizedRelay(m_qaRelay)) {
        setMessage("中继地址由打包配置固定"); return;
    }
    if (!dshUrl.trimmed().isEmpty()) {
        const QUrl web(dshUrl.trimmed());
        const auto query = QUrlQuery(web).queryItems();
        if (!web.isValid() || web.scheme() != "http" || !(web.host() == "127.0.0.1" || web.host() == "localhost" || web.host() == "::1")
            || !web.userInfo().isEmpty() || (!web.path().isEmpty() && web.path() != "/") || web.hasFragment()
            || query.size() != 1 || query.first().first != "token" || !QRegularExpression("^[A-Za-z0-9_-]{16,}$").match(query.first().second).hasMatch()) {
            setMessage("请填写本机 dsh web 启动时输出的完整 http://127.0.0.1:端口/?token=... 链接"); return;
        }
    }
    if (normalized != CredentialStore::normalizedRelay(relayUrl())) {
        // Drain the old runtime first: an authentication refusal from that connection
        // must finish persisting before the worker selects another Relay's active slot.
        pauseForChange(); m_relaySelectionPending = true; emit changed();
        afterQueuedCommands([this, normalized, startup, codex, name, dsh, dshUrl, piIntegration, claudeIntegration, kimiSource] {
            m_relaySelectionPending = false;
            restoreActivation(normalized, [this, normalized, startup, codex, name, dsh, dshUrl, piIntegration, claudeIntegration, kimiSource] {
                afterQueuedCommands([this, normalized, startup, codex, name, dsh, dshUrl, piIntegration, claudeIntegration, kimiSource] {
                    saveSettings(normalized, startup, codex, name, dsh, dshUrl, piIntegration, claudeIntegration, kimiSource);
                });
            });
        });
        return;
    }
    // Agent 入口由 Orbis 自己维护（安装、激活、共享记录），设置里不再提供路径字段。
    // Kept in the desktop API for older QML callers; the current switch applies independently.
    if (startup != autoStart()) { setAutoStart(startup); if (startup != autoStart()) return; }

    // HOST-LIVE-01: fields the running service was started with apply by pausing and resuming it;
    // terminal integrations and login startup keep applying live without touching the connection.
    const auto hostName = name.trimmed();
    const bool rename = !hostName.isEmpty() && hostName != m_hostName;
    const bool kimiSourceChanged = kimiCodeAvailable() && (kimiSource == "web" || (kimiSource == "desktop" && kimiDesktopSupported())) && kimiSource != kimiCodeSource();
    if ((kimiSourceChanged && kimiCodeEnabled()) || normalized != relayUrl() || rename || codex != codexEnabled() || dsh != dshEnabled() || dshUrl.trimmed() != dshWebUrl()) pauseForChange();
    m_settings.setValue("relayUrl", normalized); m_settings.setValue("codexEnabled", codex);
    if (kimiSourceChanged) m_settings.setValue("kimiCodeSource", kimiSource);
    m_settings.setValue("dshEnabled", dsh); m_settings.setValue("dshWebUrl", dshUrl.trimmed());
#ifdef Q_OS_MACOS
    // 立即生效，不等下次启动 Host：用户关掉它往往是为了接着删除应用。
    if (piIntegration != piIntegrationEnabled()) command("piIntegration", {{"enabled", piIntegration}});
    m_settings.setValue("piIntegrationEnabled", piIntegration);
#endif
    // Applied immediately as well; the setting is only kept once Claude Code accepted the change.
    if (claudeIntegration != claudeIntegrationEnabled()) {
        command("claudeIntegration", {{"enabled", claudeIntegration}}, [this, claudeIntegration](const QJsonValue &) {
            m_settings.setValue("claudeIntegrationEnabled", claudeIntegration); m_settings.sync(); emit changed();
            setMessage(claudeIntegration ? "已为 Claude Code 安装 Orbis 插件；新开的 Claude Code 会连接 Orbis，已在运行的请执行 /reload-plugins"
                                         : "已从 Claude Code 卸载 Orbis 插件");
        });
    }
    m_settings.sync();
    if (rename) command("rename", {{"name", hostName}}, [this, hostName](const QJsonValue &) { m_hostName = hostName; emit changed(); });
    if (m_resumePending) afterQueuedCommands([this] { resumeAfterChange(); });
    setMessage("设置已保存"); detectAgents(); refreshRegistrationPolicy();
}
void HostController::diagnose() {
    detectAgents();
    QUrl url(relayUrl() + "/healthz"); url.setScheme(url.scheme() == "wss" ? "https" : "http");
    QNetworkRequest request(url); request.setTransferTimeout(15000);
    auto *reply = m_network.get(request);
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        const bool ok = reply->error() == QNetworkReply::NoError && QJsonDocument::fromJson(reply->readAll()).object().value("status").toString() == "ok";
        setMessage(ok ? "中继服务可达；Agent 检测结果已更新" : "中继连接失败：" + reply->errorString());
        reply->deleteLater();
    });
}
QString HostController::diagnostics() const {
    QJsonArray agents;
    for (const auto &value : m_agents) {
        auto agent = QJsonObject::fromVariantMap(value.toMap());
        for (const auto &key : {"path", "entry", "error", "installations", "copies"}) agent.remove(key);
        agents.append(agent);
    }
    auto geminiWebDiag = QJsonObject::fromVariantMap(m_geminiWeb);
    geminiWebDiag.remove("extensionPath");
    QJsonObject result{{"version", version()}, {"state", m_state}, {"activated", activated()}, {"devices", m_devices.size()}, {"agents", agents}, {"codexDesktop", QJsonObject::fromVariantMap(m_codexDesktop)}, {"dshDesktop", QJsonObject::fromVariantMap(m_dshDesktop)}, {"agyDesktop", QJsonObject::fromVariantMap(m_agyDesktop)}, {"geminiWeb", geminiWebDiag}, {"logs", QJsonArray::fromStringList(m_logs.snapshot())}};
    return QString::fromUtf8(QJsonDocument(result).toJson());
}
void HostController::copyDiagnostics() { QApplication::clipboard()->setText(diagnostics()); setMessage("脱敏诊断信息已复制"); }
void HostController::applyGeminiMcpStatus(const QJsonObject &status) {
    if (!status.isEmpty() && status.value("agentOrchestrationEnabled").isBool()) {
        m_geminiMcpAgentOrchestrationKnown = true;
        m_geminiMcpAgentOrchestrationEnabled = status.value("agentOrchestrationEnabled").toBool();
        if (m_settings.value("geminiMcpAgentOrchestrationEnabled", false).toBool() != m_geminiMcpAgentOrchestrationEnabled) {
            m_settings.setValue("geminiMcpAgentOrchestrationEnabled", m_geminiMcpAgentOrchestrationEnabled);
            m_settings.sync();
        }
    }
    const auto adminState = status.value("adminState").toString(QStringLiteral("off"));
    // A saved reminder is not consent. Ignore a queued grant after cancellation/disable.
    if ((adminState == "active" || adminState == "requesting") && (!m_geminiMcpAdminRequested || !geminiMcpEnabled())) return;
    if (status.isEmpty() || adminState == "error" || adminState == "reauthorize") m_geminiMcpAdminRequested = false;
    m_geminiMcpState = status.value("state").toString(QStringLiteral("off"));
    m_geminiMcpAdminState = adminState;
    m_geminiMcpAdminError = status.value("adminError").toString();
    m_geminiMcpElevated = status.value("elevated").toBool() && m_geminiMcpAdminState == "active";
    // Remember only a successful authorization. Stop/exit expires the grant but keeps the reminder.
    if (m_geminiMcpElevated && geminiMcpEnabled() && !m_settings.value("geminiMcpAdminEnabled", false).toBool()) {
        m_settings.setValue("geminiMcpAdminEnabled", true);
        m_settings.sync();
    }
    m_geminiMcpUrl = status.value("endpointUrl").toString();
    m_geminiMcpError = status.value("error").toString();
    m_geminiMcpPairingCode = status.value("pairingCode").toString();
    m_geminiMcpAuthorizedClients = status.value("authorizedClients").toInt(0);
    m_geminiMcpClients = status.value("clients").toArray().toVariantList();
    emit changed();
}
void HostController::setGeminiMcpEnabled(bool enabled) {
    if (m_qaMode) return;
    m_settings.setValue("geminiMcpEnabled", enabled);
    if (!enabled) {
        m_geminiMcpAdminRequested = false;
        m_settings.setValue("geminiMcpAdminEnabled", false);
    }
    m_settings.sync();
    emit changed();
    if (!m_bridgeReady) return;
    command("geminiMcp.setEnabled", {{"enabled", enabled}}, [this](const QJsonValue &result) {
        if (result.isObject()) applyGeminiMcpStatus(result.toObject());
    });
}
void HostController::setGeminiMcpAdminEnabled(bool enabled) {
    if (m_qaMode || !m_bridgeReady || !geminiMcpEnabled()) return;
    if (enabled && (m_geminiMcpState != "ready" || m_geminiMcpAdminState == "requesting" || m_geminiMcpElevated)) return;
    if (!enabled && m_geminiMcpAdminState == "requesting") return cancelGeminiMcpAdminAuthorization();
    m_geminiMcpAdminRequested = enabled;
    if (!enabled) {
        m_settings.setValue("geminiMcpAdminEnabled", false);
        m_settings.sync();
    }
    command("geminiMcp.setAdminEnabled", {{"enabled", enabled}}, [this](const QJsonValue &result) {
        if (result.isObject()) applyGeminiMcpStatus(result.toObject());
    });
}
void HostController::setGeminiMcpAgentOrchestrationEnabled(bool enabled) {
    if (m_qaMode) return;
    m_geminiMcpAgentOrchestrationKnown = true;
    m_geminiMcpAgentOrchestrationEnabled = enabled;
    m_settings.setValue("geminiMcpAgentOrchestrationEnabled", enabled);
    m_settings.sync();
    emit changed();
    if (!m_bridgeReady) return;
    command("geminiMcp.setAgentOrchestrationEnabled", {{"enabled", enabled}}, [this](const QJsonValue &result) {
        if (result.isObject()) applyGeminiMcpStatus(result.toObject());
    });
}
void HostController::cancelGeminiMcpAdminAuthorization() {
    if (m_qaMode || !m_bridgeReady || !geminiMcpEnabled() || m_geminiMcpAdminState != "requesting") return;
    m_geminiMcpAdminRequested = false;
    m_settings.setValue("geminiMcpAdminEnabled", false);
    m_settings.sync();
    command("geminiMcp.cancelAdminAuthorization", {}, [this](const QJsonValue &result) {
        if (result.isObject()) applyGeminiMcpStatus(result.toObject());
    });
}
void HostController::copyGeminiMcpUrl() {
    if (m_geminiMcpUrl.isEmpty()) return;
    QApplication::clipboard()->setText(m_geminiMcpUrl);
    setMessage("Gemini MCP 地址已复制");
}
void HostController::copyGeminiMcpPairingCode() {
    if (m_geminiMcpPairingCode.isEmpty()) return;
    QApplication::clipboard()->setText(m_geminiMcpPairingCode);
    setMessage("一次性授权码已复制");
}
void HostController::regenerateGeminiMcpPairingCode() {
    if (m_qaMode || !m_bridgeReady) return;
    command("geminiMcp.regeneratePairingCode", {}, [this](const QJsonValue &result) {
        if (result.isObject()) applyGeminiMcpStatus(result.toObject());
        setMessage("已生成新的一次性授权码");
    });
}
void HostController::revokeGeminiMcpGrants() {
    if (m_qaMode || !m_bridgeReady) return;
    command("geminiMcp.revokeGrants", {}, [this](const QJsonValue &result) {
        if (result.isObject()) applyGeminiMcpStatus(result.toObject());
        setMessage("已撤销全部 Gemini 客户端授权");
    });
}
void HostController::revokeGeminiMcpClient(const QString &clientId) {
    if (m_qaMode || !m_bridgeReady || clientId.trimmed().isEmpty()) return;
    command("geminiMcp.revokeClient", {{"clientId", clientId.trimmed()}}, [this](const QJsonValue &result) {
        if (result.isObject()) applyGeminiMcpStatus(result.toObject());
        setMessage("已撤销该客户端授权");
    });
}
void HostController::applyDesktopControlStatus(const QJsonObject &status) {
    if (status.isEmpty()) return;
    m_desktopControl = status.toVariantMap();
    emit changed();
}
void HostController::refreshDesktopControl(bool probe, bool restartIdleHelper) {
    if (!m_bridgeReady) {
        if (restartIdleHelper) m_restartIdleHelperOnBridgeReady = true;
        return;
    }
    QJsonObject params{{"probe", probe}};
    if (restartIdleHelper) params.insert(QStringLiteral("restartIdleHelper"), true);
    command("desktopControl.read", params, [this](const QJsonValue &result) {
        if (result.isObject()) applyDesktopControlStatus(result.toObject());
    });
}

void HostController::recordWindowsProvisionDeclinedForCurrentHelper(const QString &helperPathOverride) {
    const QString candidate = !helperPathOverride.isEmpty()
        ? helperPathOverride
        : QDir(QCoreApplication::applicationDirPath()).filePath(QStringLiteral("orbis-desktop-helper.exe"));
    const QFileInfo info(candidate);
    if (!info.exists() || !info.isFile()) return;
    const QString canonical = info.canonicalFilePath();
    const QString helperExe = canonical.isEmpty() ? info.absoluteFilePath() : canonical;
    m_settings.setValue(QStringLiteral("winProvisionDeclinedPath"), QDir::cleanPath(helperExe).toLower());
    m_settings.sync();
}

void HostController::notifyWindowsSystemProvisionedExternally(const QString &helperPathOverride) {
    ensureWindowsSystemProvisionedOnLaunch(helperPathOverride, /*verifyOnly=*/true);
}

void HostController::ensureWindowsSystemProvisionedOnLaunch(const QString &helperPathOverride, bool verifyOnly) {
    if (m_qaMode || m_installerOnly || m_shutdown || m_tearingDown || m_exiting || m_winProvisionInFlight) return;
    if (!verifyOnly && helperPathOverride.isEmpty() && m_winProvisionCheckedInSession) return;
#ifndef Q_OS_WIN
    if (!s_windowsProvisionHooks.has_value()) return;
#endif
    const QString candidate = !helperPathOverride.isEmpty()
        ? helperPathOverride
        : QDir(QCoreApplication::applicationDirPath()).filePath(QStringLiteral("orbis-desktop-helper.exe"));
    const QFileInfo info(candidate);
    if (!info.exists() || !info.isFile()) return;
    const QString canonical = info.canonicalFilePath();
    const QString helperExe = canonical.isEmpty() ? info.absoluteFilePath() : canonical;
    const QString normalizedKey = QDir::cleanPath(helperExe).toLower();
    const QString declinedKey = m_settings.value(QStringLiteral("winProvisionDeclinedPath")).toString();
    const bool previouslyDeclined = !declinedKey.isEmpty() && declinedKey == normalizedKey;

    WindowsProvisionHooks hooks;
    if (s_windowsProvisionHooks.has_value()) {
        hooks = *s_windowsProvisionHooks;
    } else {
        hooks.checkProvisioned = [](const QString &exe) {
            QProcess proc;
            proc.start(exe, {QStringLiteral("--check-provisioned")});
            if (!proc.waitForStarted(3000) || !proc.waitForFinished(5000)) {
                if (proc.state() != QProcess::NotRunning) {
                    proc.kill();
                    proc.waitForFinished(500);
                }
                return false;
            }
            return proc.exitStatus() == QProcess::NormalExit && proc.exitCode() == 0;
        };
        hooks.isProcessElevated = []() {
#ifdef Q_OS_WIN
            return IsUserAnAdmin() != FALSE;
#else
            return false;
#endif
        };
        hooks.runProvision = [](const QString &exe, bool alreadyElevated) -> WindowsProvisionOutcome {
            if (alreadyElevated) {
                QProcess proc;
                proc.start(exe, {QStringLiteral("--provision-system"), QStringLiteral("--quiet")});
                if (!proc.waitForStarted(5000) || !proc.waitForFinished(45000)) {
                    if (proc.state() != QProcess::NotRunning) {
                        proc.kill();
                        proc.waitForFinished(500);
                    }
                    return {WindowsProvisionOutcome::Status::Failed, -2};
                }
                const bool ok = proc.exitStatus() == QProcess::NormalExit && proc.exitCode() == 0;
                return {ok ? WindowsProvisionOutcome::Status::NewlyProvisioned
                           : WindowsProvisionOutcome::Status::Failed,
                        proc.exitCode()};
            }
#ifdef Q_OS_WIN
            const std::wstring fileW = QDir::toNativeSeparators(exe).toStdWString();
            const std::wstring dirW = QDir::toNativeSeparators(QFileInfo(exe).absolutePath()).toStdWString();
            static constexpr const wchar_t *kParams = L"--provision-system --quiet";
            SHELLEXECUTEINFOW sei{};
            sei.cbSize = sizeof(sei);
            sei.fMask = SEE_MASK_NOCLOSEPROCESS;
            sei.lpVerb = L"runas";
            sei.lpFile = fileW.c_str();
            sei.lpParameters = kParams;
            sei.lpDirectory = dirW.c_str();
            sei.nShow = SW_HIDE;
            if (!ShellExecuteExW(&sei)) {
                const DWORD err = GetLastError();
                return {err == ERROR_CANCELLED ? WindowsProvisionOutcome::Status::Cancelled
                                               : WindowsProvisionOutcome::Status::Failed,
                        static_cast<int>(err)};
            }
            if (!sei.hProcess) {
                return {WindowsProvisionOutcome::Status::Failed, -1};
            }
            const DWORD wr = WaitForSingleObject(sei.hProcess, 45000);
            DWORD code = 1;
            if (wr == WAIT_OBJECT_0) {
                GetExitCodeProcess(sei.hProcess, &code);
            }
            CloseHandle(sei.hProcess);
            if (wr == WAIT_OBJECT_0 && code == 0) {
                return {WindowsProvisionOutcome::Status::NewlyProvisioned, 0};
            }
            return {WindowsProvisionOutcome::Status::Failed,
                    wr == WAIT_TIMEOUT ? -2 : static_cast<int>(code)};
#else
            return {WindowsProvisionOutcome::Status::Failed, -1};
#endif
        };
    }

    if (!verifyOnly && helperPathOverride.isEmpty()) m_winProvisionCheckedInSession = true;
    m_winProvisionInFlight = true;
    QPointer<HostController> self(this);
    windowsProvisionPool()->start([self, hooks, helperExe, normalizedKey, previouslyDeclined, verifyOnly]() {
        WindowsProvisionOutcome outcome;
        if (hooks.checkProvisioned && hooks.checkProvisioned(helperExe)) {
            outcome = {
                verifyOnly ? WindowsProvisionOutcome::Status::NewlyProvisioned
                           : WindowsProvisionOutcome::Status::AlreadyProvisioned,
                0,
            };
        } else if (verifyOnly) {
            outcome = {WindowsProvisionOutcome::Status::MissingHelper, 0};
        } else {
            const bool elevated = hooks.isProcessElevated && hooks.isProcessElevated();
            if (!elevated && previouslyDeclined) {
                outcome = {WindowsProvisionOutcome::Status::SkippedDeclined, 0};
            } else if (hooks.runProvision) {
                outcome = hooks.runProvision(helperExe, elevated);
                if (outcome.status == WindowsProvisionOutcome::Status::NewlyProvisioned &&
                    hooks.checkProvisioned && !hooks.checkProvisioned(helperExe)) {
                    outcome = {WindowsProvisionOutcome::Status::Failed, 1};
                }
            }
        }
        if (!self) return;
        QMetaObject::invokeMethod(self.data(), [self, outcome, normalizedKey]() {
            if (!self) return;
            self->m_winProvisionInFlight = false;
            if (self->m_shutdown || self->m_tearingDown || self->m_exiting) return;
            switch (outcome.status) {
                case WindowsProvisionOutcome::Status::AlreadyProvisioned:
                    if (self->m_settings.contains(QStringLiteral("winProvisionDeclinedPath"))) {
                        self->m_settings.remove(QStringLiteral("winProvisionDeclinedPath"));
                        self->m_settings.sync();
                    }
                    break;
                case WindowsProvisionOutcome::Status::NewlyProvisioned:
                    if (self->m_settings.contains(QStringLiteral("winProvisionDeclinedPath"))) {
                        self->m_settings.remove(QStringLiteral("winProvisionDeclinedPath"));
                        self->m_settings.sync();
                    }
                    self->appendLog(QStringLiteral("Windows 原生模式虚拟显示器驱动与系统服务已就绪"));
                    self->refreshDesktopControl(true, true);
                    break;
                case WindowsProvisionOutcome::Status::Cancelled:
                    self->m_settings.setValue(QStringLiteral("winProvisionDeclinedPath"), normalizedKey);
                    self->m_settings.sync();
                    self->appendLog(QStringLiteral("已跳过管理员授权；如需使用原生模式虚拟显示器，请以管理员身份运行一次 Orbis Host"));
                    break;
                case WindowsProvisionOutcome::Status::SkippedDeclined:
                    self->appendLog(QStringLiteral("Windows 原生模式驱动尚未授权安装；如需使用原生模式，请以管理员身份运行一次 Orbis Host"));
                    break;
                case WindowsProvisionOutcome::Status::Failed:
                    self->appendLog(QStringLiteral("Windows 原生模式驱动与系统服务配置未完成（代码 %1），请以管理员身份运行一次 Orbis Host").arg(outcome.exitCode));
                    break;
                case WindowsProvisionOutcome::Status::MissingHelper:
                    break;
            }
        }, Qt::QueuedConnection);
    });
}
void HostController::setRemoteDesktopEnabled(bool enabled) {
    if (!m_bridgeReady) return;
    command("desktopControl.setPolicy", {{"enabled", enabled}}, [this, enabled](const QJsonValue &result) {
        if (result.isObject()) applyDesktopControlStatus(result.toObject());
        setMessage(enabled ? "已开启手机远程桌面" : "已关闭手机远程桌面");
    });
}
void HostController::setRemoteDesktopAllowInput(bool allowInput) {
    if (!m_bridgeReady) return;
    command("desktopControl.setPolicy", {{"allowInput", allowInput}}, [this, allowInput](const QJsonValue &result) {
        if (result.isObject()) applyDesktopControlStatus(result.toObject());
        setMessage(allowInput ? "已允许远程键鼠与剪贴板操控" : "已切换为仅查看屏幕模式");
    });
}
void HostController::setDesktopNotificationsEnabled(bool enabled) {
    if (!m_bridgeReady) return;
    command("desktopControl.setPolicy", {{"forwardNotifications", enabled}}, [this, enabled](const QJsonValue &result) {
        if (result.isObject()) applyDesktopControlStatus(result.toObject());
        setMessage(enabled ? "已开启电脑通知捕获并推送到手机" : "已关闭电脑通知推送");
    });
}
void HostController::setMcpDesktopMode(const QString &mode) {
    if (!m_bridgeReady) return;
    if (mode != "off" && mode != "view_only" && mode != "full_control") return;
    command("desktopControl.setPolicy", {{"mcpMode", mode}}, [this](const QJsonValue &result) {
        if (result.isObject()) applyDesktopControlStatus(result.toObject());
    });
}
void HostController::disconnectAllDesktopSessions() {
    if (!m_bridgeReady) return;
    command("desktopControl.disconnectAll", {}, [this](const QJsonValue &result) {
        if (result.isObject()) applyDesktopControlStatus(result.toObject());
        setMessage("已断开全部远程桌面连接");
    });
}
void HostController::refreshMacDesktopPermissions() {
    if (!m_macPermissionProbe) return;
    const MacDesktopPermissionStatus previous = m_macDesktopPermissions;
    const MacDesktopPermissionStatus next = m_macPermissionProbe();
    if (next == previous) return;
    const bool gained = (!previous.screenRecording && next.screenRecording)
        || (!previous.accessibility && next.accessibility);
    m_macDesktopPermissions = next;
    emit macDesktopPermissionsChanged();
    if (gained && m_bridgeReady) {
        refreshDesktopControl(true);
    }
}
bool HostController::openMacDesktopPermissionSettings(const QString &kind) {
    const QUrl url = macDesktopPermissionSettingsUrl(kind);
    if (!url.isValid()) return false;
    const bool opened = m_macPermissionOpener ? m_macPermissionOpener(kind, url) : false;
    refreshMacDesktopPermissions();
    if (opened) {
        if (kind == QLatin1String("screenRecording")) {
            setMessage("已打开系统设置「屏幕录制」，勾选 Orbis Host 后重启应用即可生效");
        } else if (kind == QLatin1String("accessibility")) {
            setMessage("已打开系统设置「辅助功能」，勾选 Orbis Host 后将自动生效");
        }
    } else {
        setMessage("无法打开 macOS 系统设置，请手动前往「隐私与安全性」授权");
    }
    return opened;
}
void HostController::exportDiagnostics() {
    const auto path = QFileDialog::getSaveFileName(nullptr, "导出诊断信息", QStandardPaths::writableLocation(QStandardPaths::DesktopLocation) + "/orbis-diagnostics.json", "JSON (*.json)");
    if (path.isEmpty()) return;
    QSaveFile file(path);
    if (file.open(QIODevice::WriteOnly) && file.write(diagnostics().toUtf8()) >= 0 && file.commit()) setMessage("诊断信息已导出"); else setMessage("无法写入诊断文件");
}
void HostController::checkUpdates() { checkUpdatesInternal(true); }
void HostController::checkAgentUpdatesIfStale() {
    if (m_qaMode || m_shutdown || m_exiting || m_updating || !m_bridgeReady || m_bridge.state() != QProcess::Running) return;
    if (agentInstalling() || m_claudeLatestChecking || activityKinds().contains("agents")) return;
    bool hadLookupError = !m_claudeLatestError.isEmpty();
    if (!hadLookupError) {
        for (const auto &entry : m_agents) {
            if (!entry.toMap().value("latestError").toString().isEmpty()) {
                hadLookupError = true;
                break;
            }
        }
    }
    const qint64 threshold = hadLookupError ? kAgentUpdateRetryCooldownMs : kAgentUpdateStaleCheckMs;
    const auto now = QDateTime::currentMSecsSinceEpoch();
    if (m_lastAgentUpdateCheckAt > 0 && (now - m_lastAgentUpdateCheckAt) < threshold) return;
    detectAgents(true);
}
void HostController::checkUpdatesIfStale() {
    checkAgentUpdatesIfStale();
    if (m_qaMode || m_shutdown || m_exiting || m_updating || m_updateCheckPending) return;
    const auto now = QDateTime::currentMSecsSinceEpoch();
    if (m_lastUpdateCheckAt > 0 && now - m_lastUpdateCheckAt < kHostUpdateStaleCheckMs) return;
    checkUpdatesInternal(false);
}
void HostController::checkUpdatesInternal(bool announce) {
    if (m_qaMode) {
        if (announce) setMessage("当前版本不支持检查更新");
        return;
    }
    if (m_updateCheckPending && !announce) return;
    m_updateCheckPending = true;
    m_updateCheckTicks = 0;
    emit changed();
    const QUrl siteUrl(m_siteUrl);
    QNetworkRequest request(siteUrl); request.setRawHeader("User-Agent", "OrbisHost/" + orbisHostVersion().toUtf8()); request.setTransferTimeout(15000);
    auto *reply = m_network.get(request);
    connect(reply, &QNetworkReply::finished, this, [this, reply, announce] {
        m_updateCheckPending = false;
        const auto payload = reply->readAll();
        const auto status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const auto document = QJsonDocument::fromJson(payload);
        const auto result = document.object();
        if (reply->error() != QNetworkReply::NoError || (status != 0 && (status < 200 || status >= 300)) || !document.isObject()) {
            if (announce) setMessage("暂时无法获取公开版本信息，请在下载页查看发布状态");
            emit changed();
        }
        else {
            m_lastUpdateCheckAt = QDateTime::currentMSecsSinceEpoch();
            applySiteUpdateDocument(result, announce);
            emit changed();
        }
        reply->deleteLater();
    });
}
void HostController::applySiteUpdateDocument(const QJsonObject &result, bool announce) {
    m_androidLatestVersion = result.value("androidVersion").toString();
    m_androidLatestVersionCode = result.value("androidVersionCode").toInt();
    refreshDeviceUpdateIndicators();
    auto tag = result.value("version").toString(); if (tag.startsWith('v')) tag.remove(0, 1);
    QString installerUrl, checksumUrl;
#ifdef Q_OS_MACOS
    const auto releaseFiles = result.value("macos").toArray();
#if defined(Q_PROCESSOR_ARM_64)
    const QString suffix = "-macos-arm64.dmg";
#else
    const QString suffix = "-macos-x64.dmg";
#endif
    // macOS versions are independent of the Windows updater's version field.
    tag.clear();
    for (const auto &fileValue : releaseFiles) {
        const auto name = fileValue.toObject().value("name").toString();
        if (!name.startsWith("OrbisHost-") || !name.endsWith(suffix)) continue;
        const auto candidate = name.mid(10, name.size() - 10 - suffix.size());
        if (QVersionNumber::fromString(candidate) > QVersionNumber::fromString(tag)) tag = candidate;
    }
    const auto expectedName = QString("OrbisHost-%1%2").arg(tag, suffix);
#else
    const auto releaseFiles = result.value("windows").toArray();
    const auto expectedName = QString("OrbisHost-%1-windows-x64-setup.exe").arg(tag);
#endif
    const QUrl base = QUrl(m_siteUrl).resolved(QUrl("../"));
    for (const auto &fileValue : releaseFiles) {
        const auto file = fileValue.toObject();
        if (file.value("name").toString() != expectedName) continue;
        installerUrl = base.resolved(QUrl(file.value("url").toString())).toString();
        checksumUrl = base.resolved(QUrl(file.value("checksumUrl").toString())).toString();
        break;
    }
    if (QVersionNumber::fromString(tag) > QVersionNumber::fromString(version()) && !installerUrl.isEmpty() && !checksumUrl.isEmpty()) {
        const bool versionChanged = m_updateVersion != tag;
        m_updateVersion = tag; m_updateInstallerUrl = installerUrl; m_updateChecksumUrl = checksumUrl;
        if (versionChanged || announce) m_hostUpdatePromptDismissed = false;
        if (announce) {
            setMessage("发现新版本 " + tag + "，点击“立即升级”下载安装");
        } else if (m_notifiedUpdateVersion != tag) {
            m_notifiedUpdateVersion = tag;
            const auto deferredVersion = m_settings.value("updateNagVersion").toString();
            const auto deferredUntil = m_settings.value("updateNagDeferredUntil", 0).toLongLong();
            if (deferredVersion != tag || QDateTime::currentMSecsSinceEpoch() >= deferredUntil) {
                emit notification("Orbis Host 发现新版本", QString("新版本 v%1 已发布，打开 Orbis 即可一键升级").arg(tag));
            }
        }
    }
    else {
        m_updateVersion.clear(); m_updateInstallerUrl.clear(); m_updateChecksumUrl.clear();
        if (announce) setMessage("当前已是最新公开版本");
    }
    evaluateHostUpdatePrompt();
    emit changed();
}
void HostController::refreshDeviceUpdateIndicators() {
    const auto latestVersion = QVersionNumber::fromString(m_androidLatestVersion);
    QVariantList updated;
    updated.reserve(m_devices.size());
    for (const auto &entry : m_devices) {
        auto device = entry.toMap();
        const auto installedVersion = QVersionNumber::fromString(device.value("appVersion").toString());
        const auto installedCode = device.value("appVersionCode").toInt();
        const bool hasLatest = !latestVersion.isNull() && m_androidLatestVersionCode > 0;
        const bool hasInstalled = !installedVersion.isNull() && installedCode > 0;
        device.insert("latestAndroidVersion", m_androidLatestVersion);
        device.insert("androidUpdateAvailable", hasLatest && (hasInstalled
            ? m_androidLatestVersionCode > installedCode
            : !installedVersion.isNull() && QVersionNumber::compare(latestVersion, installedVersion) > 0));
        updated.append(device);
    }
    m_devices = updated;
}

void HostController::updateHost() {
    if (m_exiting || m_updating) return;
    if (m_updateInstallerUrl.isEmpty() || m_updateChecksumUrl.isEmpty()) { checkUpdates(); return; }
    emit updateConfirmationRequested();
}
void HostController::confirmHostUpdate() {
    if (m_exiting || m_updating || !hostUpdateAvailable()) return;
    m_updating = true;
    evaluateHostUpdatePrompt();
    const auto generation = ++m_updateGeneration;
    const auto checksumUrl = m_updateChecksumUrl;
    const auto installerUrl = m_updateInstallerUrl;
    const auto updateVersion = m_updateVersion;
    m_hostUpdateReceived = 0; m_hostUpdateTotal = 0;
    setMessage("正在下载 Host 更新 " + m_updateVersion + "…");
    QNetworkRequest installerRequest{QUrl(m_updateInstallerUrl)};
    installerRequest.setRawHeader("User-Agent", "OrbisHost/" + orbisHostVersion().toUtf8());
    installerRequest.setTransferTimeout(120000);
    auto *installerReply = m_network.get(installerRequest);
    m_updateReplies = {installerReply};
    // The update body stays buffered until verification. readyRead also exposes
    // the first chunk when Qt's throttled downloadProgress has not fired yet.
    connect(installerReply, &QNetworkReply::readyRead, this, [this, installerReply, generation] {
        if (generation != m_updateGeneration || m_hostUpdateReceived < 0) return;
        const auto status = installerReply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        if (status < 200 || status >= 300) return;
        const auto received = installerReply->bytesAvailable();
        const auto length = installerReply->header(QNetworkRequest::ContentLengthHeader).toLongLong();
        const auto total = length > 0 && length >= received ? length : 0;
        if (m_hostUpdateReceived == received && m_hostUpdateTotal == total) return;
        m_hostUpdateReceived = received; m_hostUpdateTotal = total;
        emit changed();
    });
    connect(installerReply, &QNetworkReply::finished, this, [this, installerReply, generation, checksumUrl, installerUrl, updateVersion] {
        if (generation != m_updateGeneration) { installerReply->deleteLater(); return; }
        m_hostUpdateReceived = -1; m_hostUpdateTotal = 0;
        const auto installer = installerReply->readAll();
        const auto error = installerReply->error();
        const auto errorText = installerReply->errorString();
        const auto status = installerReply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        installerReply->deleteLater();
        if (error != QNetworkReply::NoError || (status != 0 && (status < 200 || status >= 300)) || installer.isEmpty()) {
            m_updating = false;
            evaluateHostUpdatePrompt();
            setMessage("Host 更新下载失败：" + (errorText.isEmpty() ? QString("HTTP %1").arg(status) : errorText)); return;
        }
        setMessage("正在校验 Host 更新 " + updateVersion + "…");
        QNetworkRequest checksumRequest{QUrl(checksumUrl)};
        checksumRequest.setRawHeader("User-Agent", "OrbisHost/" + orbisHostVersion().toUtf8());
        checksumRequest.setTransferTimeout(15000);
        auto *checksumReply = m_network.get(checksumRequest);
        m_updateReplies = {checksumReply};
        connect(checksumReply, &QNetworkReply::finished, this, [this, checksumReply, installer, generation, installerUrl, updateVersion] {
            if (generation != m_updateGeneration) { checksumReply->deleteLater(); return; }
            const auto checksumText = QString::fromUtf8(checksumReply->readAll()).trimmed();
            const auto error = checksumReply->error();
            const auto errorText = checksumReply->errorString();
            const auto status = checksumReply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
            checksumReply->deleteLater();
            if (error != QNetworkReply::NoError || (status != 0 && (status < 200 || status >= 300))) {
                m_updating = false;
                evaluateHostUpdatePrompt();
                setMessage("Host 更新校验文件下载失败：" + (errorText.isEmpty() ? QString("HTTP %1").arg(status) : errorText)); return;
            }
            const auto expected = checksumText.section(QRegularExpression("\\s+"), 0, 0).toLower();
            const auto directory = QDir(QStandardPaths::writableLocation(QStandardPaths::TempLocation)).filePath("orbis-update-" + QUuid::createUuid().toString(QUuid::WithoutBraces));
            const auto path = QDir(directory).filePath(
#ifdef Q_OS_MACOS
                QUrl(installerUrl).fileName()
#else
                QString("OrbisHost-%1-setup.exe").arg(updateVersion)
#endif
            );
            // Hashing and committing a large installer must not block confirmation or window input.
            auto *verified = new QFutureWatcher<QString>(this);
            connect(verified, &QFutureWatcher<QString>::finished, this, [this, verified, generation, path] {
                const auto error = verified->result(); verified->deleteLater();
                if (generation != m_updateGeneration) { QFile::remove(path); return; }
                m_updating = false;
                if (!error.isEmpty()) { evaluateHostUpdatePrompt(); setMessage(error); return; }
                beginExit(path);
            });
            verified->setFuture(QtConcurrent::run([installer, expected, directory, path]() -> QString {
                const auto actual = QCryptographicHash::hash(installer, QCryptographicHash::Sha256).toHex().toLower();
                if (expected.size() != 64 || expected != actual) return "Host 更新校验失败，已取消安装";
                QSaveFile file(path);
                if (!QDir().mkpath(directory) || !file.open(QIODevice::WriteOnly) || file.write(installer) != installer.size() || !file.commit())
                    return "无法保存 Host 更新安装包";
                return {};
            }));
        });
    });
}
void HostController::requestExit() {
    if (!m_exiting) emit exitConfirmationRequested();
}
void HostController::requestInstallerExit() {
    if (!m_exiting && !m_updating) emit installerConfirmationRequested();
    else emit exitCancelled();
}
void HostController::prepareInstallerExit() {
    // HOST-UPDATE-03: an idle installation only runs verified cleanup, never the desktop bridge.
    m_installerOnly = true; m_deferStartup = true; m_shutdown = true; m_tick.stop();
    if (!configureBridge()) { emit exitFailed(); return; }
    confirmExit();
}
void HostController::cancelExit() { if (!m_exiting) emit exitCancelled(); }
void HostController::confirmExit() {
    if (m_exiting) return;
    ++m_updateGeneration; m_updating = false;
    m_hostUpdateReceived = -1; m_hostUpdateTotal = 0;
    for (const auto &reply : m_updateReplies) if (reply) reply->abort();
    m_updateReplies.clear();
    beginExit();
}
void HostController::beginExit(const QString &installer) {
    if (m_exiting || m_exitWorker.state() != QProcess::NotRunning) return;
    m_exiting = true; m_shutdown = true; m_tick.stop();
    m_exitInstaller = installer; m_exitError.clear(); m_exitOutput.clear(); m_exitStderr.clear();
    m_exitWorkerReady = false; m_exitWorkerDone = false;
    m_finishExitAfterDrain = false;
    setMessage("正在停止相关后台…");
    QString program = m_bridge.program();
    if (program.isEmpty()) program = resolveNodeProgram();
    const QString shutdownScript = m_runtimeRoot + "/packages/host/dist/desktop-shutdown.js";
    if (program.isEmpty() || !QFile::exists(shutdownScript)) {
        m_exitDeadline.start(60000);
        if (!m_installerOnly) {
            const QString reason = program.isEmpty()
                ? QStringLiteral("未找到内置 Node.js，已跳过旧版后台收尾")
                : QStringLiteral("内置收尾脚本缺失，已跳过旧版后台收尾");
            QTimer::singleShot(0, this, [this, reason] {
                if (m_exiting) finishDamagedRuntimeExit(reason);
            });
            return;
        }
        QTimer::singleShot(0, this, [this] {
            if (m_exiting) failExit("无法启动后台收尾程序，请修复 Host 安装后重试");
        });
        return;
    }
    auto env = m_bridge.processEnvironment();
    if (env.isEmpty()) {
        env = m_qaMode ? QaActivation::processEnvironment(m_runtimeRoot, m_dataDir, m_hostStateDir)
                       : QProcessEnvironment::systemEnvironment();
        if (!m_hostStateDir.isEmpty()) env.insert("ORBIS_HOST_STATE_DIR", m_hostStateDir);
    }
    m_exitWorker.setProcessEnvironment(env);
    m_exitWorker.setProgram(program);
    m_exitWorker.setArguments({shutdownScript});
    m_exitDeadline.start(60000);
    m_exitWorker.start();
}
void HostController::finishDamagedRuntimeExit(const QString &reason) {
    appendLog(reason);
    m_exitWorkerDone = true;
    if (m_bridge.state() != QProcess::NotRunning) {
        m_finishExitAfterDrain = true;
        if (m_bridge.state() == QProcess::Running) {
            command("shutdown");
            m_bridge.closeWriteChannel();
            QTimer::singleShot(3000, this, [this] {
                if (m_finishExitAfterDrain && m_bridge.state() != QProcess::NotRunning) m_bridge.kill();
            });
        } else {
            m_bridge.kill();
        }
        return;
    }
    if (m_bridgeExitCode) {
        m_finishExitAfterDrain = true;
        return;
    }
    m_exitDeadline.stop();
    finishExit();
}
void HostController::failExit(const QString &message) {
    m_exitDeadline.stop(); m_exiting = false; m_shutdown = false; m_updating = false;
    m_finishExitAfterDrain = false;
    m_exitInstaller.clear();
    if (m_installerOnly) {
        m_shutdown = true; setMessage(message); emit exitFailed(); return;
    }
    m_tick.start();
    // Reopen only the bridge after partial cleanup; the user explicitly resumes connections.
    if (m_bridge.state() == QProcess::NotRunning) {
        m_deferStartup = true;
        m_state = "stopped";
        if (m_bridgeExitCode) m_restoreBridgeAfterDrain = true;
        else launchBridge();
    }
    setMessage(message);
    emit exitFailed();
}
void HostController::finishExit() {
    if (!m_exitInstaller.isEmpty()) {
        if (!m_installLauncher(m_exitInstaller)) { failExit("无法打开更新安装包，请重试"); return; }
    }
    m_exitApproved = true;
    emit exitReady();
}
void HostController::openDownloads() { QDesktopServices::openUrl(QUrl("https://orbising.com/")); }
void HostController::openDataDirectory() { QDesktopServices::openUrl(QUrl::fromLocalFile(m_dataDir)); }
void HostController::evaluateHostUpdatePrompt() {
    const auto now = QDateTime::currentMSecsSinceEpoch();
    const auto deferredVersion = m_settings.value("updateNagVersion").toString();
    const auto deferredUntil = m_settings.value("updateNagDeferredUntil", 0).toLongLong();
    const bool snoozed = !m_updateVersion.isEmpty() && deferredVersion == m_updateVersion && now < deferredUntil;
    const bool allowAutoPrompt = m_automaticIntegrations || m_siteUrl != QLatin1StringView("https://orbising.com/v1/site");
    const bool eligible = !m_qaMode && !m_shutdown && !m_tearingDown && !m_exiting && !m_updating
        && allowAutoPrompt && hostUpdateAvailable() && !m_hostUpdatePromptDismissed && !snoozed;
    if (m_hostUpdatePromptVisible != eligible) {
        m_hostUpdatePromptVisible = eligible;
        emit changed();
    }
    evaluateGitHubStarPrompt();
}
void HostController::dismissHostUpdatePrompt() {
    deferHostUpdatePrompt();
}
void HostController::deferHostUpdatePrompt() {
    m_hostUpdatePromptDismissed = true;
    if (!m_updateVersion.isEmpty()) {
        m_settings.setValue("updateNagVersion", m_updateVersion);
        m_settings.setValue("updateNagDeferredUntil", QDateTime::currentMSecsSinceEpoch() + kHostUpdateNagCooldownMs);
        m_settings.sync();
    }
    evaluateHostUpdatePrompt();
}
void HostController::showGitHubStarNotice(const QString &text) {
    if (m_shutdown || m_tearingDown) return;
    m_githubStarNotice = text;
    if (text.isEmpty()) m_githubStarNoticeTimer.stop();
    else m_githubStarNoticeTimer.start(kGitHubStarNoticeHoldMs);
    emit githubStarChanged();
}
void HostController::dismissGitHubStarNotice() {
    if (m_githubStarNotice.isEmpty()) return;
    m_githubStarNoticeTimer.stop();
    m_githubStarNotice.clear();
    emit githubStarChanged();
}
void HostController::openGitHubRepo() {
    if (m_shutdown || m_tearingDown) return;
    m_githubUrlOpener(QUrl(QString::fromLatin1(kGitHubRepoUrl)));
    if (m_githubStarPromptVisible && !m_githubStarPromptCompleted) {
        deferGitHubStarPrompt();
    }
}
void HostController::evaluateGitHubStarPrompt() {
    if (m_qaMode || m_shutdown || m_tearingDown || m_hostUpdatePromptVisible) {
        m_githubStarPromptCompleteTimer.stop();
        if (m_githubStarPromptVisible || m_githubStarPromptCompleted) {
            m_githubStarPromptCompleted = false;
            m_githubStarPromptVisible = false;
            emit githubStarChanged();
        }
        return;
    }
    if (m_githubStarPromptCompleted) {
        if (!m_githubStarPromptVisible) {
            m_githubStarPromptVisible = true;
            emit githubStarChanged();
        }
        return;
    }
    const bool eligible = !m_githubStarPromptDismissed
        && (m_githubStarState == "notStarred" || m_githubStarState == "web")
        && !m_settings.value("starNagCompleted", false).toBool()
        && QDateTime::currentMSecsSinceEpoch() >= m_settings.value("starNagDeferredUntil", 0).toLongLong()
        && activated() && !m_devices.isEmpty() && m_state == "connected";
    if (m_githubStarPromptVisible == eligible) return;
    m_githubStarPromptVisible = eligible;
    emit githubStarChanged();
}
void HostController::dismissGitHubStarPrompt() {
    if (m_githubStarPromptCompleted) {
        m_githubStarPromptCompleteTimer.stop();
        m_githubStarPromptCompleted = false;
        m_githubStarPromptVisible = false;
        emit githubStarChanged();
        return;
    }
    deferGitHubStarPrompt();
}
void HostController::deferGitHubStarPrompt() {
    m_githubStarPromptDismissed = true;
    m_settings.setValue("starNagDeferredUntil", QDateTime::currentMSecsSinceEpoch() + kGitHubStarNagCooldownMs);
    m_settings.sync();
    if (m_githubStarPromptVisible || m_githubStarPromptCompleted) {
        m_githubStarPromptCompleteTimer.stop();
        m_githubStarPromptCompleted = false;
        m_githubStarPromptVisible = false;
        emit githubStarChanged();
    }
}
void HostController::checkGitHubStarred() {
    if (m_shutdown || m_tearingDown || m_githubStarCheckInFlight || m_githubStarState == "starred" || m_githubStarState == "starring") return;
    m_githubStarCheckInFlight = true;
    const auto applyState = [this](const QString &nextState) {
        m_githubStarCheckInFlight = false;
        if (m_shutdown || m_tearingDown || m_githubStarState == "starred" || m_githubStarState == "starring") return;
        const QString resolved = (nextState == "starred" || nextState == "notStarred") ? nextState : QStringLiteral("web");
        m_githubStarState = resolved;
        if (resolved == "starred") {
            m_settings.setValue("starNagCompleted", true);
            m_settings.remove("starNagDeferredUntil");
            m_settings.sync();
            if (!m_githubStarPromptCompleted) m_githubStarPromptVisible = false;
        }
        emit githubStarChanged();
        evaluateGitHubStarPrompt();
    };
    if (!s_githubStarRunner && m_bridgeReady && m_bridge.state() == QProcess::Running) {
        if (command("github.star.check", {}, [applyState](const QJsonValue &result) {
            applyState(result.toObject().value("state").toString("web"));
        }) >= 0) {
            return;
        }
    }
    const auto runner = s_githubStarRunner ? s_githubStarRunner : GitHubStarRunner(runGitHubCliCommand);
    auto *watcher = new QFutureWatcher<QString>(this);
    connect(watcher, &QFutureWatcher<QString>::finished, this, [watcher, applyState] {
        const auto nextState = watcher->result();
        watcher->deleteLater();
        applyState(nextState);
    });
    watcher->setFuture(QtConcurrent::run(&m_githubStarPool, [runner] {
        return classifyGitHubStarCheck(runner(GitHubStarAction::Check));
    }));
}
void HostController::starOnGitHub(bool fromPrompt) {
    if (m_shutdown || m_tearingDown || m_githubStarState == "starring") return;
    if (m_githubStarState == "starred") {
        showGitHubStarNotice(QStringLiteral("已经为 Orbis 点过 Star，感谢支持"));
        return;
    }
    if (m_githubStarState == "web") {
        openGitHubRepo();
        return;
    }
    m_githubStarState = QStringLiteral("starring");
    emit githubStarChanged();
    const auto finishStar = [this, fromPrompt](bool ok) {
        if (m_shutdown || m_tearingDown) return;
        if (ok) {
            m_githubStarState = QStringLiteral("starred");
            m_githubStarStarredInSession = true;
            m_settings.setValue("starNagCompleted", true);
            m_settings.remove("starNagDeferredUntil");
            m_settings.sync();
            if (fromPrompt && m_githubStarPromptVisible && !m_hostUpdatePromptVisible) {
                m_githubStarPromptCompleted = true;
                m_githubStarNoticeTimer.stop();
                m_githubStarNotice.clear();
                m_githubStarPromptCompleteTimer.start(kGitHubStarNoticeHoldMs);
                emit githubStarChanged();
            } else {
                m_githubStarPromptCompleteTimer.stop();
                m_githubStarPromptCompleted = false;
                m_githubStarPromptVisible = false;
                showGitHubStarNotice(QStringLiteral("已在 GitHub 为 Orbis 点好 Star，感谢支持"));
            }
        } else {
            // Match Orca: never auto-open browser when direct gh PUT fails; switch to explicit web mode.
            m_githubStarState = QStringLiteral("web");
            if (!fromPrompt) {
                showGitHubStarNotice(QStringLiteral("未能直接完成 Star，再次点击可打开 GitHub 仓库"));
            } else {
                emit githubStarChanged();
            }
        }
    };
    if (!s_githubStarRunner && m_bridgeReady && m_bridge.state() == QProcess::Running) {
        if (command("github.star.put", {}, [finishStar](const QJsonValue &result) {
            finishStar(result.toObject().value("ok").toBool(false));
        }) >= 0) {
            return;
        }
    }
    const auto runner = s_githubStarRunner ? s_githubStarRunner : GitHubStarRunner(runGitHubCliCommand);
    auto *watcher = new QFutureWatcher<bool>(this);
    connect(watcher, &QFutureWatcher<bool>::finished, this, [watcher, finishStar] {
        const bool ok = watcher->result();
        watcher->deleteLater();
        finishStar(ok);
    });
    watcher->setFuture(QtConcurrent::run(&m_githubStarPool, [runner] {
        const auto result = runner(GitHubStarAction::Star);
        return result.launched && result.normalExit && result.exitCode == 0;
    }));
}
void HostController::clearMessage() { m_message.clear(); emit changed(); }
void HostController::setMessage(const QString &message) { m_message = message; appendLog(message); emit changed(); }
void HostController::setDownload(const QString &label, qint64 received, qint64 total) {
    m_downloadLabel = label; m_downloadReceived = qMax<qint64>(0, received); m_downloadTotal = qMax<qint64>(0, total);
    emit changed();
}
void HostController::clearDownload() {
    if (m_downloadReceived < 0) return;
    m_downloadReceived = -1; m_downloadTotal = 0; m_downloadLabel.clear();
    emit changed();
}
void HostController::appendLog(QString message) {
    if (message.isEmpty()) return;
    if (!m_qaCredential.isEmpty()) message.replace(m_qaCredential, "[credential]");
    message.replace(QRegularExpression("orbis_host_[A-Za-z0-9_-]+"), "[credential]");
    message.replace(QRegularExpression("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"), "[email]");
    message.replace(QDir::homePath(), "[user]", Qt::CaseInsensitive);
    message.replace(QDir::toNativeSeparators(QDir::homePath()), "[user]", Qt::CaseInsensitive);
    if (!m_credential.isEmpty()) message.replace(m_credential, "[credential]");
    m_logs.append(QDateTime::currentDateTime().toString("HH:mm:ss") + "  " + message.left(1500));
}
void HostController::shutdown() {
    if (m_shutdown) return;
    // Emergency/final teardown only; interactive Exit goes through beginExit()
    // and keeps its event loop alive until the helper and output drain finish.
    m_tearingDown = true; m_shutdown = true; m_tick.stop();
    m_githubStarNoticeTimer.stop();
    m_githubStarPromptCompleteTimer.stop();
    if (m_bridgeExitCode) finishBridge(*m_bridgeExitCode);
    if (m_bridge.state() == QProcess::Running) {
        command("shutdown");
        m_bridge.waitForBytesWritten(2000);
        m_bridge.closeWriteChannel();
        if (!m_bridge.waitForFinished(45000)) { m_bridge.terminate(); if (!m_bridge.waitForFinished(2000)) { m_bridge.kill(); m_bridge.waitForFinished(1000); } }
    }
}

void HostController::refreshResources(bool force) {
    if (m_exiting || !m_bridgeReady || m_bridge.state() != QProcess::Running) return;
    if (m_resourcesReadPending && !force) return;
    m_resourcesReadPending = true;
    emit resourcesChanged();
    const int id = command("resources.read", QJsonObject{{"force", force}}, [this](const QJsonValue &result) {
        m_resourcesReadPending = false;
        if (result.isObject()) {
            const auto obj = result.toObject();
            if (obj.contains("summary") && obj.value("summary").isObject()) {
                m_resourceSnapshot = obj.toVariantMap();
                m_resourceError.clear();
            }
        }
        emit resourcesChanged();
    });
    if (id < 0) {
        m_resourcesReadPending = false;
        emit resourcesChanged();
    }
}
void HostController::loadTokenUsage(const QVariantMap &params) {
    if (m_exiting || !m_bridgeReady || m_bridge.state() != QProcess::Running) return;
    ++m_tokenUsagePending;
    m_tokenUsageError.clear();
    emit tokenUsageChanged();
    const int id = command("usage.read", QJsonObject::fromVariantMap(params), [this](const QJsonValue &result) {
        m_tokenUsagePending = qMax(0, m_tokenUsagePending - 1);
        if (result.isObject()) {
            const auto obj = result.toObject();
            if (obj.contains("summary") && obj.value("summary").isObject()) {
                m_tokenUsage = obj.toVariantMap();
                m_tokenUsageError.clear();
            }
        }
        emit tokenUsageChanged();
    });
    if (id < 0) {
        m_tokenUsagePending = qMax(0, m_tokenUsagePending - 1);
        emit tokenUsageChanged();
    }
}
void HostController::syncTokenUsage(const QVariantMap &params) {
    if (m_exiting || !m_bridgeReady || m_bridge.state() != QProcess::Running) return;
    ++m_tokenUsagePending;
    m_tokenUsageError.clear();
    emit tokenUsageChanged();
    const int id = command("usage.sync", QJsonObject::fromVariantMap(params), [this](const QJsonValue &result) {
        m_tokenUsagePending = qMax(0, m_tokenUsagePending - 1);
        if (result.isObject()) {
            const auto obj = result.toObject();
            if (obj.contains("summary") && obj.value("summary").isObject()) {
                m_tokenUsage = obj.toVariantMap();
                m_tokenUsageError.clear();
            }
        }
        emit tokenUsageChanged();
    });
    if (id < 0) {
        m_tokenUsagePending = qMax(0, m_tokenUsagePending - 1);
        emit tokenUsageChanged();
    }
}
void HostController::clearTokenUsageError() {
    if (m_tokenUsageError.isEmpty()) return;
    m_tokenUsageError.clear();
    emit tokenUsageChanged();
}
void HostController::runResourceAction(const QVariantMap &action) {
    if (m_exiting || !m_bridgeReady || m_bridge.state() != QProcess::Running) return;
    ++m_resourceActionPending;
    m_resourceError.clear();
    emit resourcesChanged();
    const QJsonObject payload{{"action", QJsonObject::fromVariantMap(action)}};
    const int id = command("resources.action", payload, [this](const QJsonValue &result) {
        m_resourceActionPending = qMax(0, m_resourceActionPending - 1);
        const auto obj = result.toObject();
        if (obj.contains("snapshot") && obj.value("snapshot").isObject()) {
            m_resourceSnapshot = obj.value("snapshot").toObject().toVariantMap();
        }
        if (!obj.value("ok").toBool(true)) {
            m_resourceError = obj.value("error").toString("操作未完成，请稍后重试");
        } else {
            m_resourceError.clear();
        }
        emit resourcesChanged();
    });
    if (id < 0) {
        m_resourceActionPending = qMax(0, m_resourceActionPending - 1);
        emit resourcesChanged();
    }
}
void HostController::clearResourceError() {
    if (m_resourceError.isEmpty()) return;
    m_resourceError.clear();
    emit resourcesChanged();
}
