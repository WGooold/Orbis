#pragma once

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>

#include <atomic>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace orbis_stage_win {

struct StageRect {
    int x = 0;
    int y = 0;
    int width = 0;
    int height = 0;

    bool valid() const { return width > 0 && height > 0; }
    bool operator==(const StageRect& o) const {
        return x == o.x && y == o.y && width == o.width && height == o.height;
    }
    bool operator!=(const StageRect& o) const { return !(*this == o); }
};

struct StageNormRect {
    double x = 0.0;
    double y = 0.0;
    double width = 0.0;
    double height = 0.0;
};

struct StageViewport {
    double width = 393.0;
    double height = 852.0;
    double scale = 2.0;
};

struct StageDisplaySnapshot {
    bool active = false;
    std::string displayId;       // e.g. "DISPLAY2"
    std::wstring gdiDeviceName;  // e.g. L"\\\\.\\DISPLAY2"
    HMONITOR hMonitor = nullptr;
    int physLeft = 0;
    int physTop = 0;
    int physWidth = 0;
    int physHeight = 0;
    int workLeft = 0;
    int workTop = 0;
    int workWidth = 0;
    int workHeight = 0;
    double scaleFactor = 2.0;
    int dpiScalePercent = 200;
    int refreshHz = 60;
    LUID adapterLuid{};
    uint32_t targetId = 0;

    StageRect logicalBounds() const {
        const double sf = scaleFactor > 0.05 ? scaleFactor : 1.0;
        return StageRect{
            static_cast<int>(physLeft / sf),
            static_cast<int>(physTop / sf),
            std::max(1, static_cast<int>(physWidth / sf)),
            std::max(1, static_cast<int>(physHeight / sf)),
        };
    }

    StageRect physicalMonitorRect() const {
        return StageRect{physLeft, physTop, physWidth, physHeight};
    }

    StageRect physicalWorkRect() const {
        if (workWidth > 0 && workHeight > 0) {
            return StageRect{workLeft, workTop, workWidth, workHeight};
        }
        return physicalMonitorRect();
    }
};

struct StageMenuItemInfo {
    std::string title;
    std::vector<int> menuPath;
    bool enabled = true;
    bool hasSubmenu = false;
    bool isSeparator = false;
    bool checked = false;
    std::string shortcut;
    std::string breadcrumb;
    std::string pinyinFull;
    std::string pinyinInitials;
};

struct StageLauncherWindowInfo {
    std::string windowId;
    uint32_t pid = 0;
    std::string appName;
    std::string bundleId; // exePath or AUMID as stable app identity on Windows
    std::string title;
    std::string displayId;
    StageRect bounds;
    bool isFocused = false;
    bool isMinimized = false;
    bool isHidden = false;
    std::string pinyinFull;
    std::string pinyinInitials;
    std::string iconPngBase64;
    std::string thumbnailJpegBase64;
};

struct StageLauncherAppInfo {
    std::string appId;
    std::string appName;
    std::string bundleId;
    uint32_t pid = 0;
    bool isRunning = false;
    int windowCount = 0;
    int dockIndex = -1; // >= 0 for Taskbar pinned items
    std::string pinyinFull;
    std::string pinyinInitials;
    std::string iconPngBase64;
};

struct StageTouchContact {
    int id = 0;
    double normX = 500.0;
    double normY = 500.0;
    double pressure = 0.5;
    int tiltX = 0;
    int tiltY = 0;
};

struct StageEventPayload {
    std::string eventKind; // "window_closed" | "focus_changed" | "layout_updated" | "text_focus" | "privacy_cover_changed"
    std::string windowId;
    uint32_t pid = 0;
    std::string appName;
    std::string bundleId;
    std::optional<std::string> activeDocumentPath; // empty string => explicitly null
    std::optional<std::string> secondaryWindowId; // empty string => explicitly null
    uint32_t secondaryPid = 0;
    std::string secondaryAppName;
    std::optional<double> splitRatio;
    std::optional<StageRect> shownArea;
    std::optional<StageRect> originalFrame;
    std::optional<bool> wasMinimized;
    std::optional<bool> wasFullScreen;
    std::optional<bool> focused;
    std::optional<StageNormRect> caretNormRect;
    std::optional<bool> secure;
    std::optional<bool> tapTriggered;
    std::optional<bool> tapHitEditable;
    std::optional<bool> privacyCoverActive;
    std::vector<std::string> restoredWindowIds;
};

struct StageConfigureRequest {
    std::string stageMode = "desktop"; // "desktop" | "stage"
    std::optional<StageViewport> viewportPoints;
    std::optional<std::string> targetWindowId; // empty string => explicitly null
    uint32_t targetPid = 0;
    bool privacyCover = false;
    int targetFps = 120;
};

struct StageConfigureResponse {
    bool ok = true;
    std::string mode = "desktop";
    std::string backend = "desktop"; // "desktop" | "win_idd_virtual_display"
    std::string displayId;
    std::string activeWindowId; // empty => null
    uint32_t activePid = 0;
    std::string activeAppName;
    std::string activeBundleId;
    std::string activeDocumentPath;
    std::optional<std::string> secondaryWindowId; // empty => null
    uint32_t secondaryPid = 0;
    std::string secondaryAppName;
    std::optional<double> splitRatio;
    int dpiScalePercent = 0;
    int refreshRate = 0;
    bool nativeTouch = false;
    std::optional<StageRect> shownArea;
    bool privacyCoverActive = false;
    std::optional<StageRect> originalFrame;
    std::optional<bool> wasMinimized;
    std::optional<bool> wasFullScreen;
    std::vector<std::string> restoredWindowIds;
    std::string error;
};

struct StageWindowActionRequest {
    std::string action; // "focus" | "open_app" | "new_window" | "close" | "quit_app" | "restore" | "snap_secondary" | "unsnap_secondary"
    std::string windowId;
    uint32_t pid = 0;
    std::string bundleId;
    std::string appId;
    std::string appName;
    std::optional<double> splitRatio;
    std::optional<StageViewport> viewportPoints;
    std::optional<StageRect> originalFrame;
    std::optional<bool> wasMinimized;
    std::optional<bool> wasFullScreen;
};

struct StageWindowActionResponse {
    bool ok = true;
    std::string action;
    std::string windowId;
    uint32_t pid = 0;
    std::string appName;
    std::string bundleId;
    std::string activeDocumentPath;
    std::string backend;
    std::optional<std::string> secondaryWindowId;
    uint32_t secondaryPid = 0;
    std::string secondaryAppName;
    std::optional<double> splitRatio;
    int dpiScalePercent = 0;
    int refreshRate = 0;
    bool nativeTouch = false;
    std::string displayId;
    std::optional<StageRect> shownArea;
    std::optional<StageRect> originalFrame;
    std::optional<bool> wasMinimized;
    std::optional<bool> wasFullScreen;
    std::vector<std::string> restoredWindowIds;
    std::string error;
};

struct StageHostBridge {
    std::function<void(const StageEventPayload&)> emitStageEvent;
    std::function<void(const std::string& displayId, double normX, double normY, bool visible, const std::string& shape)> emitCursor;
    std::function<void(const std::string& displayId, const std::optional<StageRect>& physSourceRect, uint32_t primaryPid, uint32_t secondaryPid)> updateStreamStageTarget;
    std::function<bool(uint8_t codec, uint8_t channels, int sampleRateHz, int sampleFrames, uint16_t seq, uint32_t timestampMs, const uint8_t* encoded, size_t len)> sendAudioPacket;
    std::function<bool(const std::wstring& target, bool isUrl)> launchInteractiveTarget;
    std::function<void()> invalidateDisplayCache;
};

// Shared string & conversion helpers
std::wstring stageUtf8ToWide(const std::string& s);
std::string stageWideToUtf8(const std::wstring& w);
std::string stageToLowerAscii(std::string s);
std::string stageBase64Encode(const uint8_t* data, size_t len);
uint64_t stageMonotonicMs();
std::wstring stageUserOrbisDir();

// Pinyin indexing (`stage_pinyin_win.cpp`)
void computeStagePinyin(const std::string& utf8Text, std::string& outFull, std::string& outInitials);

// UMDF2 IddCx Virtual Display Driver Lifecycle (`stage_driver_win.cpp`)
bool isStageIddAdapterInstalled();
bool isStageIddAdapterDisabled();
bool enableStageIddAdapter(std::string& outError);
void disableStageIddAdapterNow();
bool ensureStageIddDriverReady(std::string& outError);
int installStageIddDriverCli(bool quiet);
int uninstallStageIddDriverCli(bool quiet);

// Dynamic High-Refresh Virtual Display & 12-Step Per-Monitor DPI Engine (`stage_display_win.cpp`)
class StageDisplayManagerWin {
public:
    static StageDisplayManagerWin& instance();

    bool ensureDisplay(
        const StageViewport& viewport,
        int requestedFps,
        int requiredMinLogicalWidth,
        StageDisplaySnapshot& outSnapshot,
        std::string& outError);

    StageDisplaySnapshot currentSnapshot() const;
    bool isOurVirtualDisplay(const std::wstring& gdiName) const;
    bool isOurVirtualDisplayId(const std::string& displayId) const;
    bool isOurVirtualMonitor(HMONITOR hMon) const;
    bool syncVirtualDisplayWorkArea(HMONITOR virtualMon, const StageRect& activeWork);
    bool hideVirtualDisplaySecondaryTaskbars(HMONITOR virtualMon);
    void restoreSecondaryTaskbars();
    void teardown();
    void shutdown();

private:
    StageDisplayManagerWin() = default;
};

// Native Multi-Touch (`PT_TOUCH` / `PT_PEN`), Cursor Guard & ASCII Hold (`stage_input_win.cpp`)
class StageInputManagerWin {
public:
    static StageInputManagerWin& instance();

    bool isNativeTouchAvailable();
    bool injectMultiTouch(
        const std::string& action,
        const std::string& pointerType,
        const std::vector<StageTouchContact>& contacts,
        const StageRect& physShownArea,
        std::string& outError);
    void releaseAllTouchContacts();

    bool commitTextAtomic(
        const std::string& utf8Text,
        int backspacesBefore,
        int& outInsertedUtf16,
        int& outBackspaces,
        std::string& outError);

    void holdAsciiKeyboardForWindow(HWND hwnd);
    void releaseHeldKeyboardForWindow(HWND hwnd);
    void ensureAsciiImeClosedFast(HWND hwnd);
    void restoreHeldKeyboardLayout();
    void recoverStaleKeyboardJournal();

private:
    StageInputManagerWin() = default;
};

// Event-Driven STA Observer (`SetWinEventHook` + UIA `TextPattern2`) (`stage_observer_win.cpp`)
class StageObserverManagerWin {
public:
    static StageObserverManagerWin& instance();

    void startObserving(
        HWND primaryHwnd,
        uint32_t primaryPid,
        HWND secondaryHwnd,
        uint32_t secondaryPid,
        const StageDisplaySnapshot& display,
        const StageRect& physShownArea);
    void stopObserving();
    void sampleAndEmitCursorIfChanged();
    void scheduleDelayedCursorSample(UINT delayMs = 18);
    void schedulePostTapTextFocusCheck(POINT clickPhysPt, bool cursorWasIBeam);

private:
    StageObserverManagerWin() = default;
};

// Per-Process-Tree WASAPI Audio Loopback (`stage_audio_win.cpp`)
class StageProcessAudioWin {
public:
    static StageProcessAudioWin& instance();

    static bool isSupportedOnCurrentOs();
    bool startForProcess(uint32_t targetPid);
    void setTargetProcessAsync(uint32_t targetPid, std::function<void()> onAsyncFallbackNeeded = {});
    void stop();
    bool isActive() const;
    uint32_t activePid() const;

private:
    StageProcessAudioWin() = default;
};

// Physical Monitor Privacy Curtain with Double-Physical-Esc Break-Glass (`stage_privacy_cover_win.cpp`)
class StagePrivacyCoverManagerWin {
public:
    static StagePrivacyCoverManagerWin& instance();

    bool setEnabled(bool enabled);
    bool isActive() const;
    void reconcileMonitors();
    void teardown();

private:
    StagePrivacyCoverManagerWin() = default;
};

// Zero-Copy DWM Live Mirror PiP & One-Click Recall HUD on Physical Monitor (`stage_mirror_hud_win.cpp`)
class StageMirrorHudManagerWin {
public:
    static StageMirrorHudManagerWin& instance();

    void sync(
        bool stageActive,
        bool privacyCoverActive,
        HWND primaryHwnd,
        const std::string& primaryAppName,
        HWND secondaryHwnd,
        const std::string& secondaryAppName,
        double splitRatio,
        const StageRect& physShownArea);
    void notifySourceGeometryChanged();
    void setPrivacyCoverHidden(bool hidden);
    void teardown();
    HWND hudHwnd() const;

private:
    StageMirrorHudManagerWin() = default;
};

// Taskbar Pinned, Start Menu, High-DPI PNG Icons & Window Thumbnails (`stage_launcher_win.cpp`)
struct StageLauncherListResult {
    std::vector<StageLauncherWindowInfo> windows;
    std::vector<StageLauncherAppInfo> apps;
    std::string error;
};

StageLauncherListResult queryStageLauncherWin(
    const std::string& query,
    bool includeThumbnails,
    const std::vector<std::string>& knownIconAppIds);

uint32_t resolveInteractiveUserSessionIdWin();
bool isOrbisHostGuiExeWin(
    const std::string& exePath,
    const std::string& appName);
bool isProtectedFromStageQuitWin(
    uint32_t pid,
    const std::string& exePath,
    const std::string& appName);
bool isWindowsGuiExecutablePathWin(const std::wstring& exePath);
std::string queryProcessAppUserModelIdWin(uint32_t pid);
std::string queryProcessAppUserModelIdLowerWin(uint32_t pid);
std::string resolveCanonicalProcessBundleIdWin(
    uint32_t pid,
    const std::string& fallbackExePath);
bool msixAumidMatchesExePathWin(
    const std::string& targetSpec,
    const std::string& lowerNormalizedExePath,
    uint32_t candidatePid = 0);
bool verifyShortcutIdentityResolutionSelfTestWin(std::string& outErr);

bool extractProcessAppNameAndPath(uint32_t pid, std::string& outAppName, std::string& outExePath);
bool resolveEffectiveWindowProcess(HWND hwnd, uint32_t& outPid, std::string& outAppName, std::string& outExePath);
HWND parseStageHwnd(const std::string& windowId);
std::string formatStageHwnd(HWND hwnd);
bool isStandardStageCandidateWindow(HWND hwnd, bool allowMinimized);
bool isStageModalOrOwnedDialogWindow(
    HWND hwnd,
    HWND primaryHwnd,
    uint32_t primaryPid,
    HWND secondaryHwnd = nullptr,
    uint32_t secondaryPid = 0);
StageRect getWindowVisibleBoundsPhys(HWND hwnd);
StageRect getWindowRawRectPhys(HWND hwnd);

// Dual-Stack Win32 HMENU + UIA MenuBar (`stage_menubar_win.cpp`)
struct StageMenuListOutput {
    uint32_t pid = 0;
    std::string appName;
    std::vector<int> parentPath;
    bool hasParentPath = false;
    std::vector<StageMenuItemInfo> items;
    std::string error;
};

struct StageMenuInvokeOutput {
    bool ok = false;
    std::string triggeredTitle;
    std::string error;
};

StageMenuListOutput queryStageMenuWin(
    uint32_t requestedPid,
    const std::vector<int>& parentPath,
    bool hasParentPath,
    const std::string& query);
StageMenuInvokeOutput invokeStageMenuWin(uint32_t requestedPid, const std::vector<int>& menuPath);
bool runSelfTestStageMenuWin(std::string& outError);

// Stage Coordinator (`stage_window_manager_win.cpp`)
class StageCoordinatorWin {
public:
    static StageCoordinatorWin& instance();

    void attachBridge(StageHostBridge bridge);
    const StageHostBridge& bridge() const;

    bool isStageActive() const;
    bool isInternalRestoreInProgress() const;
    std::optional<StageRect> activePhysicalShownArea() const;
    StageDisplaySnapshot activeDisplay() const;
    HWND activePrimaryHwnd() const;
    uint32_t activePrimaryPid() const;
    HWND activeSecondaryHwnd() const;
    uint32_t activeSecondaryPid() const;
    void ensureStageTargetActiveFast(POINT physPt);
    void ensureStageKeyboardTargetActiveFast();
    void noteRemoteInteraction();

    StageConfigureResponse configure(const StageConfigureRequest& req);
    StageWindowActionResponse windowAction(const StageWindowActionRequest& req);
    void onObserverWindowClosed(HWND closedHwnd);
    void onObserverWindowHidden(HWND hiddenHwnd);
    void onObserverLocationChanged(HWND movedHwnd);
    void onObserverForegroundChanged(HWND fgHwnd);
    void noteObserverWindowShownFast(HWND shownHwnd);
    void onObserverWindowShown(HWND shownHwnd);
    void onObserverSecondaryTaskbarSweep();
    void onLocalPrivacyCoverBroken();
    void recallToPhysicalDesktopFromLocalHud();
    void requestAsyncLocalHudRecall();
    void shutdown();

private:
    StageCoordinatorWin() = default;
};

// Event-Driven Windows Notification Center Toast Watcher (`stage_notifications_win.cpp`)
struct DesktopNotificationPayload {
    std::string notificationId;
    std::string appName;
    std::string appId;
    std::string title;
    std::string subtitle;
    std::string body;
    int64_t createdAtMs = 0;
};

using DesktopNotificationCallback = std::function<void(const DesktopNotificationPayload&)>;

bool parseWindowsToastXmlTexts(
    const std::string& xmlPayload,
    std::string& outTitle,
    std::string& outSubtitle,
    std::string& outBody);

class StageNotificationsManagerWin {
public:
    static StageNotificationsManagerWin& instance();

    bool configure(bool enabled, DesktopNotificationCallback callback, std::string& outError);
    bool isActive() const;
    void teardown();

    ~StageNotificationsManagerWin();

private:
    StageNotificationsManagerWin();
    struct Impl;
    Impl* impl_ = nullptr;
};

// Native E2E Self-Test (`--self-test-stage`) (`stage_self_test_win.cpp`)
int runSelfTestStageWin();
int runSelfTestHungTrayDummyWin();

} // namespace orbis_stage_win
