#include "stage_win_common.h"

#include <dwmapi.h>
#include <shellscalingapi.h>
#include <tlhelp32.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <mutex>
#include <set>
#include <thread>
#include <unordered_map>

namespace orbis_stage_win {

namespace {

#ifndef DWMWA_EXTENDED_FRAME_BOUNDS
#define DWMWA_EXTENDED_FRAME_BOUNDS 9
#endif
#ifndef DWMWA_CLOAKED
#define DWMWA_CLOAKED 14
#endif

struct SavedWinPlacementRecord {
    HWND hwnd = nullptr;
    uint32_t pid = 0;
    StageRect rawRect{};
    WINDOWPLACEMENT placement{};
    bool hadPlacement = false;
    bool wasMinimized = false;
    bool wasZoomed = false;
    bool wasTopmost = false;
};

struct ModalParentRecord {
    HWND hwnd = nullptr;
    uint32_t pid = 0;
    std::string appName;
    std::string bundleId;
    int prevMinLogicalWidth = 0;
};

struct CoordinatorState {
    mutable std::mutex mu;
    StageHostBridge bridge{};

    bool active = false;
    bool privacyCoverActive = false;
    StageViewport viewport{393.0, 852.0, 2.0};
    int targetFps = 120;
    StageDisplaySnapshot display{};
    StageRect physShownArea{};
    int sessionMinLogicalWidth = 0;

    HWND primaryHwnd = nullptr;
    uint32_t primaryPid = 0;
    std::string primaryAppName;
    std::string primaryBundleId;
    bool primaryIsModalDialog = false;
    std::vector<ModalParentRecord> modalParentStack;

    HWND secondaryHwnd = nullptr;
    uint32_t secondaryPid = 0;
    std::string secondaryAppName;
    double splitRatio = 0.5;

    HWND lastActivePaneHwnd = nullptr;
    HWND lastLaidOutPrimaryHwnd = nullptr;
    StageRect lastLaidOutWork{};
    StageRect lastAchievedPrimaryVis{};
    std::atomic<uint64_t> lastRemoteInteractionMs{0};
    uint64_t lastRemoteLaunchMs = 0;
    uint64_t suppressObserverAdoptUntilMs = 0;
    std::string pendingLaunchSpec;
    std::string pendingLaunchStemLower;
    std::string pendingLaunchExeStemLower;
    uint32_t pendingLaunchPid = 0;

    std::unordered_map<uintptr_t, SavedWinPlacementRecord> savedPlacements;
    std::unordered_map<uintptr_t, uint64_t> evictedAdoptCooldownUntilMs;
    std::unordered_map<uintptr_t, uint64_t> recentlyShownUntilMs;
};

struct PendingSubsystemSync {
    bool shouldSync = false;
    bool privacyCoverActive = false;
    StageHostBridge bridge{};
    StageDisplaySnapshot display{};
    StageRect physShownArea{};
    std::optional<StageRect> localCrop;
    HWND primaryHwnd = nullptr;
    uint32_t primaryPid = 0;
    std::string primaryAppName;
    HWND secondaryHwnd = nullptr;
    uint32_t secondaryPid = 0;
    std::string secondaryAppName;
    double splitRatio = 0.5;
};

std::atomic<uint32_t> gInternalRestoreDepth{0};
std::atomic<uint32_t> gObserverStopPending{0};

struct ScopedInternalRestoreGuard {
    ScopedInternalRestoreGuard() {
        gInternalRestoreDepth.fetch_add(1, std::memory_order_acq_rel);
    }
    ~ScopedInternalRestoreGuard() {
        gInternalRestoreDepth.fetch_sub(1, std::memory_order_acq_rel);
    }
};

struct ScopedObserverStopSignal {
    ScopedObserverStopSignal() {
        gObserverStopPending.fetch_add(1, std::memory_order_acq_rel);
    }
    ~ScopedObserverStopSignal() {
        gObserverStopPending.fetch_sub(1, std::memory_order_acq_rel);
    }
};

struct RecallWorkerState {
    std::mutex mu;
    std::thread worker;
    std::atomic<bool> inFlight{false};
    std::atomic<bool> shuttingDown{false};
};

RecallWorkerState& recallWorkerState() {
    static RecallWorkerState s;
    return s;
}

// Outer lifecycle & layout mutex: serializes `configure`, `windowAction`, observer callbacks,
// local HUD recall, and `shutdown` (including `executeTeardownUnlocked`), while keeping
// `coordState().mu` strictly for microsecond POD snapshots so 120Hz `inputWorker_` never stalls.
std::timed_mutex& stageLifecycleMutex() {
    static std::timed_mutex m;
    return m;
}

std::atomic<DWORD> gLifecycleOwnerTid{0};
thread_local uint32_t tLifecycleHoldDepth = 0;

class StageLifecycleLockGuard {
public:
    StageLifecycleLockGuard() : lk_(stageLifecycleMutex(), std::defer_lock) {
        const DWORD selfTid = GetCurrentThreadId();
        if (tLifecycleHoldDepth > 0 ||
            gLifecycleOwnerTid.load(std::memory_order_acquire) == selfTid) {
            ++tLifecycleHoldDepth;
            ownsLevel_ = true;
            ownsUnderlying_ = false;
            return;
        }
        lk_.lock();
        gLifecycleOwnerTid.store(selfTid, std::memory_order_release);
        tLifecycleHoldDepth = 1;
        ownsLevel_ = true;
        ownsUnderlying_ = true;
    }

    struct ObserverTryTag {};
    explicit StageLifecycleLockGuard(ObserverTryTag)
        : lk_(stageLifecycleMutex(), std::defer_lock) {
        const DWORD selfTid = GetCurrentThreadId();
        // Re-entrant observer call on the thread already holding `stageLifecycleMutex()`:
        // never call `try_lock_for` on non-recursive `std::timed_mutex` (C++ UB & winpthreads self-deadlock).
        if (tLifecycleHoldDepth > 0 ||
            gLifecycleOwnerTid.load(std::memory_order_acquire) == selfTid) {
            return;
        }
        if (gObserverStopPending.load(std::memory_order_acquire) != 0) {
            return;
        }
        for (int slice = 0; slice < 150; ++slice) {
            if (lk_.try_lock_for(std::chrono::milliseconds(8))) {
                break;
            }
            if (gObserverStopPending.load(std::memory_order_acquire) != 0) {
                return;
            }
        }
        if (!lk_.owns_lock()) {
            return;
        }
        if (gObserverStopPending.load(std::memory_order_acquire) != 0) {
            lk_.unlock();
            return;
        }
        gLifecycleOwnerTid.store(selfTid, std::memory_order_release);
        tLifecycleHoldDepth = 1;
        ownsLevel_ = true;
        ownsUnderlying_ = true;
    }

    StageLifecycleLockGuard(const StageLifecycleLockGuard&) = delete;
    StageLifecycleLockGuard& operator=(const StageLifecycleLockGuard&) = delete;

    StageLifecycleLockGuard(StageLifecycleLockGuard&& other) noexcept
        : lk_(std::move(other.lk_)),
          ownsLevel_(other.ownsLevel_),
          ownsUnderlying_(other.ownsUnderlying_) {
        other.ownsLevel_ = false;
        other.ownsUnderlying_ = false;
    }

    ~StageLifecycleLockGuard() {
        if (!ownsLevel_) {
            return;
        }
        if (tLifecycleHoldDepth > 0) {
            --tLifecycleHoldDepth;
        }
        if (ownsUnderlying_) {
            gLifecycleOwnerTid.store(0, std::memory_order_release);
            lk_.unlock();
        }
    }

    bool owns_lock() const noexcept {
        return ownsLevel_;
    }

private:
    std::unique_lock<std::timed_mutex> lk_;
    bool ownsLevel_ = false;
    bool ownsUnderlying_ = false;
};

StageLifecycleLockGuard acquireObserverLifecycleLock() {
    return StageLifecycleLockGuard(StageLifecycleLockGuard::ObserverTryTag{});
}

CoordinatorState& coordState() {
    static auto* s = new CoordinatorState();
    return *s;
}

bool isSingleWindowQueueResponsive(HWND hwnd, UINT timeoutMs) {
    if (!hwnd || !IsWindow(hwnd) || IsHungAppWindow(hwnd)) {
        return false;
    }
    const DWORD tid = GetWindowThreadProcessId(hwnd, nullptr);
    if (tid == 0) {
        return false;
    }
    if (tid == GetCurrentThreadId()) {
        return true;
    }
    DWORD_PTR dummy = 0;
    return SendMessageTimeoutW(
               hwnd,
               WM_NULL,
               0,
               0,
               SMTO_ABORTIFHUNG | SMTO_BLOCK,
               timeoutMs,
               &dummy) != 0;
}

bool isWindowQueueResponsiveForSyncCall(HWND hwnd, UINT timeoutMs = 90) {
    if (!isSingleWindowQueueResponsive(hwnd, timeoutMs)) {
        return false;
    }
    if (HWND popup = GetWindow(hwnd, GW_ENABLEDPOPUP); popup && popup != hwnd && IsWindow(popup)) {
        if (!isSingleWindowQueueResponsive(popup, std::min<UINT>(timeoutMs, 60))) {
            return false;
        }
    }
    if (HWND owner = GetWindow(hwnd, GW_OWNER); owner && owner != hwnd && IsWindow(owner)) {
        if (!isSingleWindowQueueResponsive(owner, std::min<UINT>(timeoutMs, 60))) {
            return false;
        }
    }
    return true;
}

std::wstring readWindowTitleNonBlocking(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) {
        return {};
    }
    using InternalGetWindowTextFn = int(WINAPI*)(HWND, LPWSTR, int);
    static const InternalGetWindowTextFn sInternalGetText = []() -> InternalGetWindowTextFn {
        HMODULE u32 = GetModuleHandleW(L"user32.dll");
        if (!u32) {
            return nullptr;
        }
        return reinterpret_cast<InternalGetWindowTextFn>(
            reinterpret_cast<void*>(GetProcAddress(u32, "InternalGetWindowText")));
    }();
    wchar_t buf[256]{};
    if (sInternalGetText) {
        const int n = sInternalGetText(hwnd, buf, 255);
        if (n > 0) {
            return std::wstring(buf, static_cast<size_t>(n));
        }
    }
    DWORD_PTR len = 0;
    if (SendMessageTimeoutW(
            hwnd,
            WM_GETTEXT,
            255,
            reinterpret_cast<LPARAM>(buf),
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            40,
            &len) != 0 &&
        len > 0) {
        return std::wstring(buf, std::min<size_t>(static_cast<size_t>(len), 255));
    }
    return {};
}

std::wstring trimWinSpacesAndQuotes(std::wstring s) {
    while (!s.empty() && (s.front() == L' ' || s.front() == L'\t' || s.front() == L'"' || s.front() == L'\'')) {
        s.erase(s.begin());
    }
    while (!s.empty() && (s.back() == L' ' || s.back() == L'\t' || s.back() == L'"' || s.back() == L'\'')) {
        s.pop_back();
    }
    return s;
}

std::string normalizeExistingWinPathCandidate(const std::wstring& raw) {
    std::wstring cand = trimWinSpacesAndQuotes(raw);
    if (cand.size() < 2 || cand.size() > 2048) return {};
    if (cand[0] == L'~' && (cand.size() == 1 || cand[1] == L'\\' || cand[1] == L'/')) {
        wchar_t profile[MAX_PATH]{};
        const DWORD n = GetEnvironmentVariableW(L"USERPROFILE", profile, MAX_PATH);
        if (n > 0 && n < MAX_PATH) {
            cand = std::wstring(profile, n) + cand.substr(1);
        }
    }
    const bool isDrivePath =
        cand.size() >= 3 &&
        ((cand[0] >= L'A' && cand[0] <= L'Z') || (cand[0] >= L'a' && cand[0] <= L'z')) &&
        cand[1] == L':' &&
        (cand[2] == L'\\' || cand[2] == L'/');
    const bool isUncPath = cand.size() >= 5 && cand[0] == L'\\' && cand[1] == L'\\';
    if (!isDrivePath && !isUncPath) return {};
    for (auto& ch : cand) {
        if (ch == L'/') ch = L'\\';
    }
    if (GetFileAttributesW(cand.c_str()) == INVALID_FILE_ATTRIBUTES) {
        return {};
    }
    return stageWideToUtf8(cand);
}

std::string extractExistingWinPathFromText(const std::wstring& text) {
    if (text.empty()) return {};
    if (auto direct = normalizeExistingWinPathCandidate(text); !direct.empty()) {
        return direct;
    }
    for (size_t i = 0; i + 2 < text.size(); ++i) {
        const wchar_t c0 = text[i];
        if (((c0 >= L'A' && c0 <= L'Z') || (c0 >= L'a' && c0 <= L'z')) &&
            text[i + 1] == L':' &&
            (text[i + 2] == L'\\' || text[i + 2] == L'/')) {
            std::wstring tail = text.substr(i);
            const wchar_t* seps[] = {L" - ", L" \u2014 ", L" \u2013 ", L" \u2022 ", L" | ", L" (", L" ["};
            for (const wchar_t* sep : seps) {
                const size_t pos = tail.find(sep);
                if (pos != std::wstring::npos) {
                    if (auto hit = normalizeExistingWinPathCandidate(tail.substr(0, pos)); !hit.empty()) {
                        return hit;
                    }
                }
            }
            if (auto hit = normalizeExistingWinPathCandidate(tail); !hit.empty()) {
                return hit;
            }
        }
    }
    return {};
}

std::string resolveWindowDocumentPathWin(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return {};
    const std::wstring title = readWindowTitleNonBlocking(hwnd);
    if (auto fromTitle = extractExistingWinPathFromText(title); !fromTitle.empty()) {
        return fromTitle;
    }

    wchar_t cls[64]{};
    GetClassNameW(hwnd, cls, 63);
    const bool isExplorer =
        _wcsicmp(cls, L"CabinetWClass") == 0 || _wcsicmp(cls, L"ExploreWClass") == 0;
    if (!isExplorer) {
        return {};
    }

    std::string toolbarPath;
    EnumChildWindows(
        hwnd,
        [](HWND child, LPARAM lp) -> BOOL {
            wchar_t ccls[64]{};
            if (GetClassNameW(child, ccls, 63) <= 0) return TRUE;
            if (_wcsicmp(ccls, L"ToolbarWindow32") != 0 && _wcsicmp(ccls, L"Edit") != 0) {
                return TRUE;
            }
            const std::wstring txt = readWindowTitleNonBlocking(child);
            if (txt.empty()) return TRUE;
            std::string hit = extractExistingWinPathFromText(txt);
            if (!hit.empty()) {
                *reinterpret_cast<std::string*>(lp) = std::move(hit);
                return FALSE;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&toolbarPath));
    if (!toolbarPath.empty()) {
        return toolbarPath;
    }

    std::wstring cleanTitle = trimWinSpacesAndQuotes(title);
    const size_t suffixPos = cleanTitle.find(L" - ");
    if (suffixPos != std::wstring::npos) {
        cleanTitle = trimWinSpacesAndQuotes(cleanTitle.substr(0, suffixPos));
    }
    wchar_t profile[MAX_PATH]{};
    const DWORD n = GetEnvironmentVariableW(L"USERPROFILE", profile, MAX_PATH);
    if (n > 0 && n < MAX_PATH && !cleanTitle.empty()) {
        const std::wstring base(profile, n);
        struct KnownEntry {
            const wchar_t* label;
            const wchar_t* rel;
        };
        static constexpr KnownEntry kKnown[] = {
            {L"Downloads", L"\\Downloads"},
            {L"\u4e0b\u8f7d", L"\\Downloads"},
            {L"Desktop", L"\\Desktop"},
            {L"\u684c\u9762", L"\\Desktop"},
            {L"Documents", L"\\Documents"},
            {L"\u6587\u6863", L"\\Documents"},
            {L"Pictures", L"\\Pictures"},
            {L"\u56fe\u7247", L"\\Pictures"},
            {L"Videos", L"\\Videos"},
            {L"\u89c6\u9891", L"\\Videos"},
            {L"Music", L"\\Music"},
            {L"\u97f3\u4e50", L"\\Music"},
        };
        for (const auto& entry : kKnown) {
            if (_wcsicmp(cleanTitle.c_str(), entry.label) == 0) {
                if (auto hit = normalizeExistingWinPathCandidate(base + entry.rel); !hit.empty()) {
                    return hit;
                }
            }
        }
    }
    return {};
}

void unlockForegroundAndActivate(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd) || IsHungAppWindow(hwnd)) {
        return;
    }
    if (!IsWindowEnabled(hwnd)) {
        if (HWND popup = GetWindow(hwnd, GW_ENABLEDPOPUP); popup && IsWindow(popup) && popup != hwnd) {
            hwnd = popup;
        }
    }
    HWND fg = GetForegroundWindow();
    if (fg == hwnd) {
        return;
    }
    if (!isWindowQueueResponsiveForSyncCall(hwnd, 90)) {
        SetWindowPos(
            hwnd,
            HWND_TOP,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_ASYNCWINDOWPOS);
        return;
    }

    // Ensure the calling worker thread (`inputWorker_` / CLI thread) has a Win32 GUI message queue;
    // otherwise `AttachThreadInput` unconditionally fails with FALSE in win32k!
    MSG dummyMsg{};
    PeekMessageW(&dummyMsg, nullptr, 0, 0, PM_NOREMOVE);

    AllowSetForegroundWindow(ASFW_ANY);
    SetWindowPos(
        hwnd,
        HWND_TOP,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_ASYNCWINDOWPOS);
    SetForegroundWindow(hwnd);

    if (GetForegroundWindow() != hwnd) {
        fg = GetForegroundWindow();
        const DWORD curTid = GetCurrentThreadId();
        const DWORD fgTid = (fg && isWindowQueueResponsiveForSyncCall(fg, 60))
            ? GetWindowThreadProcessId(fg, nullptr)
            : 0;
        const DWORD targetTid = isWindowQueueResponsiveForSyncCall(hwnd, 60)
            ? GetWindowThreadProcessId(hwnd, nullptr)
            : 0;
        const bool attachedFg = (fgTid != 0 && fgTid != curTid) &&
            (AttachThreadInput(curTid, fgTid, TRUE) != FALSE);
        const bool attachedTarget = (targetTid != 0 && targetTid != curTid && targetTid != fgTid) &&
            (AttachThreadInput(curTid, targetTid, TRUE) != FALSE);
        SystemParametersInfoW(SPI_SETFOREGROUNDLOCKTIMEOUT, 0, nullptr, 0);
        SetWindowPos(
            hwnd,
            HWND_TOP,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_ASYNCWINDOWPOS);
        SetForegroundWindow(hwnd);
        SetActiveWindow(hwnd);
        if (attachedTarget) {
            AttachThreadInput(curTid, targetTid, FALSE);
        }
        if (attachedFg) {
            AttachThreadInput(curTid, fgTid, FALSE);
        }
    }

    // Fallback when current foreground window on physical DISPLAY1 is elevated (UIPI blocks AttachThreadInput):
    // win32k CanForceForeground permits SetForegroundWindow while VK_MENU is down; pairing with 0xFF prevents SC_KEYMENU menu-bar focus.
    if (GetForegroundWindow() != hwnd) {
        INPUT altDown{};
        altDown.type = INPUT_KEYBOARD;
        altDown.ki.wVk = VK_MENU;
        SendInput(1, &altDown, sizeof(INPUT));

        SetWindowPos(
            hwnd,
            HWND_TOP,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_ASYNCWINDOWPOS);
        SetForegroundWindow(hwnd);

        INPUT releaseSeq[3]{};
        releaseSeq[0].type = INPUT_KEYBOARD;
        releaseSeq[0].ki.wVk = 0xFF;
        releaseSeq[1].type = INPUT_KEYBOARD;
        releaseSeq[1].ki.wVk = 0xFF;
        releaseSeq[1].ki.dwFlags = KEYEVENTF_KEYUP;
        releaseSeq[2].type = INPUT_KEYBOARD;
        releaseSeq[2].ki.wVk = VK_MENU;
        releaseSeq[2].ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(3, releaseSeq, sizeof(INPUT));
    }

    for (int i = 0; i < 15 && GetForegroundWindow() != hwnd; ++i) {
        Sleep(2);
    }
}

bool isWindowResizableOrMaximizable(HWND hwnd) {
    const LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    return (style & (WS_MAXIMIZEBOX | WS_THICKFRAME)) != 0;
}

void raiseWindowToTopOfBand(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) {
        return;
    }
    constexpr UINT kFlags =
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS;
    const bool wasTopmost = (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, kFlags);
    if (!wasTopmost) {
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, kFlags);
    }
}

void pushWindowToBottom(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) {
        return;
    }
    constexpr UINT kFlags =
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS;
    if ((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) {
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, kFlags);
    }
    SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, kFlags);
}

void pushOtherStagedWindowsToBottomList(
    const std::vector<HWND>& stagedWindows,
    HMONITOR stageMon,
    HWND keep1,
    HWND keep2 = nullptr) {
    if (!stageMon) {
        return;
    }
    for (HWND w : stagedWindows) {
        if (!w || w == keep1 || w == keep2 || !IsWindow(w)) {
            continue;
        }
        const HMONITOR mon = MonitorFromWindow(w, MONITOR_DEFAULTTONULL);
        if (mon && mon == stageMon) {
            pushWindowToBottom(w);
        }
    }
}

double queryWindowMonitorScale(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return 1.0;
    using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
    static auto sGetWinDpi = []() -> GetDpiForWindowFn {
        HMODULE u32 = GetModuleHandleW(L"user32.dll");
        return u32 ? reinterpret_cast<GetDpiForWindowFn>(reinterpret_cast<void*>(GetProcAddress(u32, "GetDpiForWindow"))) : nullptr;
    }();
    if (sGetWinDpi) {
        const UINT winDpi = sGetWinDpi(hwnd);
        if (winDpi > 0) {
            return static_cast<double>(winDpi) / 96.0;
        }
    }
    if (HMONITOR curMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTOPRIMARY); curMon) {
        static HMODULE sShcore = LoadLibraryW(L"shcore.dll");
        using GetDpiFn = HRESULT(WINAPI*)(HMONITOR, MONITOR_DPI_TYPE, UINT*, UINT*);
        static auto sGetDpi = sShcore
            ? reinterpret_cast<GetDpiFn>(reinterpret_cast<void*>(GetProcAddress(sShcore, "GetDpiForMonitor")))
            : nullptr;
        UINT dx = 96, dy = 96;
        if (sGetDpi && SUCCEEDED(sGetDpi(curMon, MDT_EFFECTIVE_DPI, &dx, &dy)) && dx > 0) {
            return static_cast<double>(dx) / 96.0;
        }
    }
    return 1.0;
}

int queryFixedWindowRequiredLogicalWidth(HWND hwnd, const StageViewport& vp) {
    if (!hwnd || !IsWindow(hwnd)) return 0;
    StageRect vis = getWindowVisibleBoundsPhys(hwnd);
    if (IsIconic(hwnd) || !vis.valid()) {
        WINDOWPLACEMENT wp{};
        wp.length = sizeof(wp);
        if (GetWindowPlacement(hwnd, &wp) &&
            wp.rcNormalPosition.right > wp.rcNormalPosition.left &&
            wp.rcNormalPosition.bottom > wp.rcNormalPosition.top) {
            vis = StageRect{
                wp.rcNormalPosition.left,
                wp.rcNormalPosition.top,
                wp.rcNormalPosition.right - wp.rcNormalPosition.left,
                wp.rcNormalPosition.bottom - wp.rcNormalPosition.top,
            };
        }
    }
    if (!vis.valid()) return 0;
    const double curScale = std::max(1.0, queryWindowMonitorScale(hwnd));
    const bool isPortrait = vp.width > 0.0 && vp.height > vp.width * 1.15;
    const double baseAspect = std::clamp(vp.width / std::max(1.0, vp.height), 0.2, 5.0);
    const double fullAspect = isPortrait ? (baseAspect * 1.82) : baseAspect;
    const int reqW = static_cast<int>(std::ceil(static_cast<double>(vis.width) / curScale)) + 16;
    const int reqFromH = static_cast<int>(std::ceil((static_cast<double>(vis.height) / curScale + 16.0) * fullAspect));
    return std::max(reqW, reqFromH);
}

POINT queryWindowMinTrackSizePhys(HWND hwnd) {
    POINT out{0, 0};
    if (!hwnd || !IsWindow(hwnd)) return out;
    MINMAXINFO mmi{};
    mmi.ptMinTrackSize.x = GetSystemMetrics(SM_CXMINTRACK);
    mmi.ptMinTrackSize.y = GetSystemMetrics(SM_CYMINTRACK);
    DWORD_PTR res = 0;
    if (SendMessageTimeoutW(
            hwnd,
            WM_GETMINMAXINFO,
            0,
            reinterpret_cast<LPARAM>(&mmi),
            SMTO_ABORTIFHUNG,
            60,
            &res)) {
        out.x = std::max<LONG>(0, mmi.ptMinTrackSize.x);
        out.y = std::max<LONG>(0, mmi.ptMinTrackSize.y);
    }
    return out;
}

int queryWindowRequiredMinLogicalWidth(HWND hwnd, const StageViewport& vp) {
    if (!hwnd || !IsWindow(hwnd)) return 0;
    if (!isWindowResizableOrMaximizable(hwnd)) {
        return queryFixedWindowRequiredLogicalWidth(hwnd, vp);
    }
    const POINT minPhys = queryWindowMinTrackSizePhys(hwnd);
    const double curScale = std::max(1.0, queryWindowMonitorScale(hwnd));
    const bool isPortrait = vp.width > 0.0 && vp.height > vp.width * 1.15;
    const double baseAspect = std::clamp(vp.width / std::max(1.0, vp.height), 0.2, 5.0);
    const double fullAspect = isPortrait ? (baseAspect * 1.82) : baseAspect;
    const int reqW = (minPhys.x > 360)
        ? (static_cast<int>(std::ceil(static_cast<double>(minPhys.x) / curScale)) + 8)
        : 0;
    const int reqFromH = (minPhys.y > 360)
        ? static_cast<int>(std::ceil((static_cast<double>(minPhys.y) / curScale + 8.0) * fullAspect))
        : 0;
    return std::max(reqW, reqFromH);
}

void applyStageSquareWindowCorners(HWND hwnd, bool square) {
    if (!hwnd || !IsWindow(hwnd)) {
        return;
    }
    constexpr DWORD kDwmwaWindowCornerPreference = 33;
    const DWORD pref = square ? 1U /* DWMWCP_DONOTROUND */ : 0U /* DWMWCP_DEFAULT */;
    DWORD curPref = ~0U;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, kDwmwaWindowCornerPreference, &curPref, sizeof(curPref))) &&
        curPref == pref) {
        return;
    }
    DwmSetWindowAttribute(hwnd, kDwmwaWindowCornerPreference, &pref, sizeof(pref));
}

StageRect computePortraitSliceWorkRectPhys(const StageRect& fullWork, const StageViewport& vp) {
    if (!fullWork.valid() || vp.width <= 0.0 || vp.height <= vp.width * 1.15) {
        return fullWork;
    }
    const double aspect = std::clamp(vp.width / std::max(1.0, vp.height), 0.2, 1.0);
    const int sliceW = std::clamp(
        (static_cast<int>(std::lround(static_cast<double>(fullWork.height) * aspect)) + 1) & ~1,
        320,
        fullWork.width);
    return StageRect{fullWork.x, fullWork.y, sliceW, fullWork.height};
}

bool prefersWideStageCanvasWin(
    HWND hwnd,
    const StageViewport& vp,
    int portraitSlicePhysW,
    double stageScaleFactor) {
    if (!hwnd || !IsWindow(hwnd) || vp.width <= 0.0 || vp.height <= vp.width * 1.15) {
        return false;
    }
    wchar_t cls[128]{};
    GetClassNameW(hwnd, cls, 127);
    if (_wcsicmp(cls, L"CabinetWClass") == 0 ||
        _wcsicmp(cls, L"ExploreWClass") == 0 ||
        _wcsicmp(cls, L"TaskManagerWindow") == 0 ||
        _wcsicmp(cls, L"MMCMainFrame") == 0 ||
        _wcsicmp(cls, L"RegEdit_RegEdit") == 0 ||
        _wcsicmp(cls, L"TTOTAL_CMD") == 0 ||
        _wcsicmp(cls, L"WinRARWindow") == 0 ||
        _wcsicmp(cls, L"EVERYTHING") == 0) {
        return true;
    }
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid > 0) {
        std::string appName;
        std::string exePath;
        if (extractProcessAppNameAndPath(pid, appName, exePath) && !exePath.empty()) {
            const size_t slash = exePath.find_last_of("\\/");
            std::string stem = (slash == std::string::npos) ? exePath : exePath.substr(slash + 1);
            const size_t dot = stem.find_last_of('.');
            if (dot != std::string::npos) stem.resize(dot);
            for (char& ch : stem) {
                if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
            }
            if (stem == "explorer" ||
                stem == "7zfm" ||
                stem == "taskmgr" ||
                stem == "mmc" ||
                stem == "regedit" ||
                stem == "totalcmd" ||
                stem == "totalcmd64" ||
                stem == "everything") {
                return true;
            }
        }
    }
    if (portraitSlicePhysW > 0) {
        const POINT minTrack = queryWindowMinTrackSizePhys(hwnd);
        if (minTrack.x > 0) {
            const double winScale = std::max(1.0, queryWindowMonitorScale(hwnd));
            const double stageScale = std::max(1.0, stageScaleFactor);
            const double minLogicalW = static_cast<double>(minTrack.x) / winScale;
            const double portraitLogicalW = static_cast<double>(portraitSlicePhysW) / stageScale;
            if (minLogicalW > portraitLogicalW * 1.35) {
                return true;
            }
        }
    }
    return false;
}

bool isTransientIgnoredPopupClass(const wchar_t* clsName) {
    if (!clsName || clsName[0] == L'\0') return true;
    return _wcsicmp(clsName, L"Progman") == 0 ||
        _wcsicmp(clsName, L"WorkerW") == 0 ||
        _wcsicmp(clsName, L"Shell_TrayWnd") == 0 ||
        _wcsicmp(clsName, L"Shell_SecondaryTrayWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStagePrivacyCurtainWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStageMirrorHudWnd") == 0 ||
        _wcsicmp(clsName, L"Windows.UI.Core.CoreWindow") == 0 ||
        _wcsicmp(clsName, L"Chrome_WidgetWin_0") == 0 ||
        _wcsicmp(clsName, L"SysShadow") == 0 ||
        _wcsicmp(clsName, L"tooltips_class32") == 0 ||
        _wcsicmp(clsName, L"IME") == 0 ||
        _wcsicmp(clsName, L"MSCTFIME UI") == 0 ||
        _wcsicmp(clsName, L"DummyDWMListenerWindow") == 0;
}

bool isWindowLiveVisibleOrMinimized(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return false;
    if (!IsWindowVisible(hwnd) && !IsIconic(hwnd)) return false;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked != 0) {
        return false;
    }
    return true;
}

bool isPopupAssociatedWithPrimary(HWND w, HWND primaryHwnd, uint32_t primaryPid) {
    if (!w || w == primaryHwnd || !IsWindow(w) || !IsWindowVisible(w) || IsIconic(w)) return false;
    const LONG_PTR style = GetWindowLongPtrW(w, GWL_STYLE);
    if ((style & WS_CHILD) != 0) return false;
    const LONG_PTR exStyle = GetWindowLongPtrW(w, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TRANSPARENT) != 0) return false;
    if ((exStyle & WS_EX_LAYERED) != 0) {
        BYTE alpha = 255;
        DWORD flags = 0;
        if (GetLayeredWindowAttributes(w, nullptr, &alpha, &flags) && (flags & LWA_ALPHA) != 0 && alpha == 0) {
            return false;
        }
    }
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(w, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked != 0) {
        return false;
    }
    wchar_t cls[128]{};
    GetClassNameW(w, cls, 127);
    if (isTransientIgnoredPopupClass(cls)) return false;

    if (primaryHwnd) {
        if (GetWindow(w, GW_OWNER) == primaryHwnd || GetAncestor(w, GA_ROOTOWNER) == primaryHwnd) {
            return true;
        }
    }
    DWORD wPid = 0;
    GetWindowThreadProcessId(w, &wPid);
    return (primaryPid != 0 && wPid == primaryPid);
}

bool isActivePopupOfPrimaryOnMonitor(HWND fg, HWND primaryHwnd, uint32_t primaryPid, HMONITOR stageMon) {
    if (!fg || !stageMon || !isPopupAssociatedWithPrimary(fg, primaryHwnd, primaryPid)) return false;
    return MonitorFromWindow(fg, MONITOR_DEFAULTTONULL) == stageMon;
}

StageRect computePrimaryShownAreaWithPopups(
    HWND primaryHwnd,
    uint32_t primaryPid,
    HMONITOR stageMon,
    const StageRect& mon,
    const StageRect& baseVis) {
    if (!mon.valid()) return baseVis;
    int left = baseVis.valid() ? std::max(mon.x, baseVis.x) : mon.x;
    int top = baseVis.valid() ? std::max(mon.y, baseVis.y) : mon.y;
    int right = baseVis.valid() ? std::min(mon.x + mon.width, baseVis.x + baseVis.width) : (mon.x + mon.width);
    int bottom = baseVis.valid() ? std::min(mon.y + mon.height, baseVis.y + baseVis.height) : (mon.y + mon.height);
    if (right - left < 64 || bottom - top < 64) {
        left = mon.x;
        top = mon.y;
        right = mon.x + mon.width;
        bottom = mon.y + mon.height;
    }

    if (stageMon && (right - left < mon.width - 2 || bottom - top < mon.height - 2)) {
        struct UnionCtx {
            HWND primary;
            uint32_t primaryPid;
            HMONITOR stageMon;
            StageRect mon;
            int l, t, r, b;
        } uctx{primaryHwnd, primaryPid, stageMon, mon, left, top, right, bottom};

        EnumWindows(
            [](HWND w, LPARAM lp) -> BOOL {
                auto* c = reinterpret_cast<UnionCtx*>(lp);
                if (w == c->primary) {
                    // Stop walking once we reach primaryHwnd so modal ancestors / background windows below primaryHwnd never inflate shownArea!
                    return FALSE;
                }
                if (!isPopupAssociatedWithPrimary(w, c->primary, c->primaryPid)) return TRUE;
                if (MonitorFromWindow(w, MONITOR_DEFAULTTONULL) != c->stageMon) return TRUE;
                const StageRect wVis = getWindowVisibleBoundsPhys(w);
                if (wVis.width < 24 || wVis.height < 20) return TRUE;
                const int wx1 = std::max(c->mon.x, wVis.x);
                const int wy1 = std::max(c->mon.y, wVis.y);
                const int wx2 = std::min(c->mon.x + c->mon.width, wVis.x + wVis.width);
                const int wy2 = std::min(c->mon.y + c->mon.height, wVis.y + wVis.height);
                if (wx2 - wx1 >= 16 && wy2 - wy1 >= 16) {
                    c->l = std::min(c->l, wx1);
                    c->t = std::min(c->t, wy1);
                    c->r = std::max(c->r, wx2);
                    c->b = std::max(c->b, wy2);
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&uctx));
        left = uctx.l;
        top = uctx.t;
        right = uctx.r;
        bottom = uctx.b;
    }

    left = std::clamp(left, mon.x, mon.x + std::max(0, mon.width - 64));
    top = std::clamp(top, mon.y, mon.y + std::max(0, mon.height - 64));
    const int outW = std::max(64, std::min(right - left, (mon.x + mon.width) - left) & ~1);
    const int outH = std::max(64, std::min(bottom - top, (mon.y + mon.height) - top) & ~1);
    return StageRect{left, top, outW, outH};
}

StageRect resolveCanonicalPrimaryShownArea(
    HWND primaryHwnd,
    uint32_t primaryPid,
    HMONITOR stageMon,
    const StageRect& fullMon,
    const StageRect& targetWork,
    const StageRect& curVis) {
    const StageRect effWork = targetWork.valid() ? targetWork : fullMon;
    const StageRect evenWork{effWork.x, effWork.y, effWork.width & ~1, effWork.height & ~1};
    if (!curVis.valid()) {
        return evenWork;
    }
    const bool isSubMonitorSlice = fullMon.valid() && (effWork.width < fullMon.width - 4);
    const bool matchesEffWork =
        std::abs(curVis.x - effWork.x) <= 4 &&
        std::abs(curVis.y - effWork.y) <= 4 &&
        std::abs(curVis.width - effWork.width) <= 4 &&
        std::abs(curVis.height - effWork.height) <= 4;
    if (matchesEffWork && !isSubMonitorSlice) {
        return evenWork;
    }
    const StageRect clampBounds = isSubMonitorSlice ? fullMon : effWork;
    const StageRect baseArea = matchesEffWork ? evenWork : curVis;
    const StageRect unionArea = computePrimaryShownAreaWithPopups(
        primaryHwnd,
        primaryPid,
        stageMon,
        clampBounds,
        baseArea);
    if (unionArea.width >= 120 && unionArea.height >= 120) {
        return unionArea;
    }
    return evenWork;
}

void restoreHiddenSavedPlacementQuietly(const SavedWinPlacementRecord& rec) {
    if (!rec.hwnd || !IsWindow(rec.hwnd)) {
        return;
    }
    StageInputManagerWin::instance().releaseHeldKeyboardForWindow(rec.hwnd);
    applyStageSquareWindowCorners(rec.hwnd, false);
    if (IsWindowVisible(rec.hwnd) || !rec.rawRect.valid()) {
        return;
    }
    ScopedInternalRestoreGuard restoreGuard;
    const int targetW = std::max(120, rec.rawRect.width);
    const int targetH = std::max(80, rec.rawRect.height);
    const bool syncOk = isWindowQueueResponsiveForSyncCall(rec.hwnd, 80);
    const UINT flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW | (syncOk ? 0U : SWP_ASYNCWINDOWPOS);
    SetWindowPos(rec.hwnd, nullptr, rec.rawRect.x, rec.rawRect.y, targetW, targetH, flags);
    if (!syncOk) {
        return;
    }
    // Second pass after crossing from high-DPI virtual Stage monitor back to physical PC monitor
    // in case synchronous `WM_DPICHANGED` rescaled the window dimensions during Pass 1.
    const StageRect afterPass1 = getWindowRawRectPhys(rec.hwnd);
    if (!afterPass1.valid() ||
        std::abs(afterPass1.x - rec.rawRect.x) > 1 ||
        std::abs(afterPass1.y - rec.rawRect.y) > 1 ||
        std::abs(afterPass1.width - targetW) > 1 ||
        std::abs(afterPass1.height - targetH) > 1) {
        SetWindowPos(rec.hwnd, nullptr, rec.rawRect.x, rec.rawRect.y, targetW, targetH, flags);
    }
}

// Positions `hwnd` so its *visible* DWM frame (`DWMWA_EXTENDED_FRAME_BOUNDS`) lands pixel-exact
// on `targetVis` — compensating out Windows 10/11's ~7px invisible resize shadow borders!
void placeWindowExactVisiblePhys(HWND hwnd, const StageRect& targetVis, bool activate) {
    if (!hwnd || !IsWindow(hwnd) || !targetVis.valid()) {
        return;
    }
    const bool syncOk = isWindowQueueResponsiveForSyncCall(hwnd, 90);
    if (IsIconic(hwnd) || IsZoomed(hwnd)) {
        if (!syncOk) {
            ShowWindowAsync(hwnd, activate ? SW_RESTORE : SW_SHOWNOACTIVATE);
        } else {
            if (!activate) {
                WINDOWPLACEMENT wp{};
                wp.length = sizeof(WINDOWPLACEMENT);
                GetWindowPlacement(hwnd, &wp);
                wp.flags &= ~WPF_RESTORETOMAXIMIZED;
                wp.showCmd = SW_SHOWNOACTIVATE;
                wp.rcNormalPosition = RECT{
                    targetVis.x,
                    targetVis.y,
                    targetVis.x + std::max(120, targetVis.width),
                    targetVis.y + std::max(80, targetVis.height),
                };
                SetWindowPlacement(hwnd, &wp);
            }
            if (IsIconic(hwnd) || IsZoomed(hwnd)) {
                ShowWindow(hwnd, SW_RESTORE);
            }
        }
    }

    const StageRect rawBefore = getWindowRawRectPhys(hwnd);
    const StageRect visBefore = getWindowVisibleBoundsPhys(hwnd);

    int padLeft = 0, padTop = 0, padRight = 0, padBottom = 0;
    if (rawBefore.valid() && visBefore.valid()) {
        padLeft = std::clamp(visBefore.x - rawBefore.x, 0, 32);
        padTop = std::clamp(visBefore.y - rawBefore.y, 0, 32);
        padRight = std::clamp((rawBefore.x + rawBefore.width) - (visBefore.x + visBefore.width), 0, 32);
        padBottom = std::clamp((rawBefore.y + rawBefore.height) - (visBefore.y + visBefore.height), 0, 32);
    }

    const int rawX = targetVis.x - padLeft;
    const int rawY = targetVis.y - padTop;
    const int rawW = std::max(64, targetVis.width + padLeft + padRight);
    const int rawH = std::max(48, targetVis.height + padTop + padBottom);
    const UINT asyncFlag = syncOk ? 0U : SWP_ASYNCWINDOWPOS;

    SetWindowPos(
        hwnd,
        HWND_TOP,
        rawX,
        rawY,
        rawW,
        rawH,
        SWP_SHOWWINDOW | asyncFlag | (activate ? 0 : SWP_NOACTIVATE));
    if (!syncOk) {
        return;
    }

    // Single refinement pass in case Per-Monitor DPI scaling changed the invisible border thickness
    // after crossing onto the high-DPI virtual display!
    const StageRect rawAfter = getWindowRawRectPhys(hwnd);
    const StageRect visAfter = getWindowVisibleBoundsPhys(hwnd);
    if (rawAfter.valid() && visAfter.valid() && visAfter != targetVis) {
        const int pL = std::clamp(visAfter.x - rawAfter.x, 0, 48);
        const int pT = std::clamp(visAfter.y - rawAfter.y, 0, 48);
        const int pR = std::clamp((rawAfter.x + rawAfter.width) - (visAfter.x + visAfter.width), 0, 48);
        const int pB = std::clamp((rawAfter.y + rawAfter.height) - (visAfter.y + visAfter.height), 0, 48);
        SetWindowPos(
            hwnd,
            HWND_TOP,
            targetVis.x - pL,
            targetVis.y - pT,
            std::max(64, targetVis.width + pL + pR),
            std::max(48, targetVis.height + pT + pB),
            SWP_NOZORDER | (activate ? 0 : SWP_NOACTIVATE));
    }
}

StageRect sanitizeOriginalPhysicalRect(const StageRect& cand) {
    if (!cand.valid()) {
        return StageRect{100, 100, 1100, 760};
    }

    struct PhysMonProbe {
        StageRect cand{};
        bool overlapsPhysical = false;
        RECT primaryWork{0, 0, 1920, 1080};
        bool hasPrimary = false;
        RECT fallbackWork{0, 0, 1920, 1080};
        bool hasFallback = false;
    } probe;
    probe.cand = cand;

    EnumDisplayMonitors(
        nullptr,
        nullptr,
        [](HMONITOR hMon, HDC, LPRECT, LPARAM lp) -> BOOL {
            if (StageDisplayManagerWin::instance().isOurVirtualMonitor(hMon)) {
                return TRUE;
            }
            MONITORINFOEXW mi{};
            mi.cbSize = sizeof(mi);
            if (!GetMonitorInfoW(hMon, &mi)) {
                return TRUE;
            }
            auto* p = reinterpret_cast<PhysMonProbe*>(lp);
            if (!p->hasFallback) {
                p->fallbackWork = mi.rcWork;
                p->hasFallback = true;
            }
            if ((mi.dwFlags & MONITORINFOF_PRIMARY) != 0 || !p->hasPrimary) {
                if ((mi.dwFlags & MONITORINFOF_PRIMARY) != 0) {
                    p->primaryWork = mi.rcWork;
                    p->hasPrimary = true;
                }
            }
            const LONG ix0 = std::max<LONG>(mi.rcMonitor.left, p->cand.x);
            const LONG iy0 = std::max<LONG>(mi.rcMonitor.top, p->cand.y);
            const LONG ix1 = std::min<LONG>(mi.rcMonitor.right, p->cand.x + p->cand.width);
            const LONG iy1 = std::min<LONG>(mi.rcMonitor.bottom, p->cand.y + p->cand.height);
            if ((ix1 - ix0) >= 64 && (iy1 - iy0) >= 48) {
                p->overlapsPhysical = true;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&probe));

    if (probe.overlapsPhysical || (!probe.hasPrimary && !probe.hasFallback)) {
        return cand;
    }

    // Window was stranded on an outer-corner virtual display (e.g. after a previous helper crash):
    // re-anchor its saved placement inside the primary physical monitor's work area so StageLedger is never poisoned.
    const RECT work = probe.hasPrimary ? probe.primaryWork : probe.fallbackWork;
    const int workW = std::max<int>(320, work.right - work.left);
    const int workH = std::max<int>(240, work.bottom - work.top);
    const int safeW = std::clamp(cand.width, 320, std::max(320, workW - 48));
    const int safeH = std::clamp(cand.height, 240, std::max(240, workH - 48));
    const int safeX = work.left + std::max(0, (workW - safeW) / 2);
    const int safeY = work.top + std::max(0, (workH - safeH) / 2);
    return StageRect{safeX, safeY, safeW, safeH};
}

SavedWinPlacementRecord recordBeforeStagedLocked(CoordinatorState& st, HWND hwnd) {
    const uintptr_t key = reinterpret_cast<uintptr_t>(hwnd);
    st.evictedAdoptCooldownUntilMs.erase(key);
    if (auto it = st.savedPlacements.find(key); it != st.savedPlacements.end()) {
        return it->second;
    }

    SavedWinPlacementRecord rec{};
    rec.hwnd = hwnd;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    rec.pid = pid;
    rec.wasMinimized = (IsIconic(hwnd) != FALSE);
    rec.wasZoomed = (IsZoomed(hwnd) != FALSE);
    rec.wasTopmost = ((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0);
    rec.rawRect = getWindowRawRectPhys(hwnd);
    rec.placement.length = sizeof(WINDOWPLACEMENT);
    if (GetWindowPlacement(hwnd, &rec.placement)) {
        rec.hadPlacement = true;
        if (!rec.rawRect.valid() || rec.wasMinimized) {
            const RECT& np = rec.placement.rcNormalPosition;
            if (np.right > np.left && np.bottom > np.top) {
                rec.rawRect = StageRect{np.left, np.top, np.right - np.left, np.bottom - np.top};
            }
        }
    }
    rec.rawRect = sanitizeOriginalPhysicalRect(rec.rawRect);

    st.savedPlacements[key] = rec;
    return rec;
}

void restoreSavedWindowRecord(
    const SavedWinPlacementRecord& rec,
    const std::optional<StageRect>& fallbackFrame,
    std::optional<bool> wasMin,
    std::optional<bool> wasMax) {
    if (!rec.hwnd || !IsWindow(rec.hwnd)) {
        return;
    }
    StageInputManagerWin::instance().releaseHeldKeyboardForWindow(rec.hwnd);
    applyStageSquareWindowCorners(rec.hwnd, false);
    if (!IsWindowVisible(rec.hwnd) && !rec.wasMinimized) {
        restoreHiddenSavedPlacementQuietly(rec);
        return;
    }

    ScopedInternalRestoreGuard restoreGuard;
    const bool restoreMin = wasMin.value_or(rec.wasMinimized);
    const bool restoreMax = wasMax.value_or(rec.wasZoomed);
    const StageRect targetFrame = rec.rawRect.valid()
        ? rec.rawRect
        : fallbackFrame.value_or(StageRect{100, 100, 1100, 760});
    const int targetW = std::max(120, targetFrame.width);
    const int targetH = std::max(80, targetFrame.height);

    HWND prevFg = GetForegroundWindow();
    const HMONITOR prevFgMon = (prevFg && IsWindow(prevFg))
        ? MonitorFromWindow(prevFg, MONITOR_DEFAULTTONULL)
        : nullptr;
    const bool prevFgWasPhysical =
        prevFgMon != nullptr &&
        !StageDisplayManagerWin::instance().isOurVirtualMonitor(prevFgMon);
    const bool syncOk = isWindowQueueResponsiveForSyncCall(rec.hwnd, 90);

    if (!syncOk) {
        const HWND zOrderAfter = rec.wasTopmost ? HWND_TOPMOST : nullptr;
        const UINT asyncFlags =
            (rec.wasTopmost ? 0U : SWP_NOZORDER) |
            SWP_NOACTIVATE |
            SWP_ASYNCWINDOWPOS |
            (restoreMin ? 0U : SWP_SHOWWINDOW);
        if (restoreMin) {
            ShowWindowAsync(rec.hwnd, SW_SHOWMINNOACTIVE);
        } else if (IsZoomed(rec.hwnd) || IsIconic(rec.hwnd)) {
            ShowWindowAsync(rec.hwnd, SW_SHOWNOACTIVATE);
        }
        SetWindowPos(
            rec.hwnd,
            zOrderAfter,
            targetFrame.x,
            targetFrame.y,
            targetW,
            targetH,
            asyncFlags);
        if (restoreMax && !restoreMin) {
            ShowWindowAsync(rec.hwnd, SW_SHOWMAXIMIZED);
        }
        if (prevFgWasPhysical && prevFg != rec.hwnd && IsWindow(prevFg) && GetForegroundWindow() != prevFg) {
            unlockForegroundAndActivate(prevFg);
        }
        return;
    }

    if (restoreMin) {
        WINDOWPLACEMENT wp{};
        wp.length = sizeof(WINDOWPLACEMENT);
        if (!GetWindowPlacement(rec.hwnd, &wp)) {
            wp = rec.hadPlacement ? rec.placement : WINDOWPLACEMENT{};
            wp.length = sizeof(WINDOWPLACEMENT);
        }
        wp.flags = restoreMax ? WPF_RESTORETOMAXIMIZED : 0;
        wp.showCmd = SW_SHOWMINNOACTIVE;
        wp.rcNormalPosition = RECT{
            targetFrame.x,
            targetFrame.y,
            targetFrame.x + targetW,
            targetFrame.y + targetH,
        };
        SetWindowPlacement(rec.hwnd, &wp);
        if (!IsIconic(rec.hwnd)) {
            ShowWindow(rec.hwnd, SW_SHOWMINNOACTIVE);
        }
        if (prevFgWasPhysical && prevFg != rec.hwnd && IsWindow(prevFg) && GetForegroundWindow() != prevFg) {
            unlockForegroundAndActivate(prevFg);
        }
        return;
    }

    if (IsZoomed(rec.hwnd) || IsIconic(rec.hwnd)) {
        WINDOWPLACEMENT wp{};
        wp.length = sizeof(WINDOWPLACEMENT);
        if (!GetWindowPlacement(rec.hwnd, &wp)) {
            wp = rec.hadPlacement ? rec.placement : WINDOWPLACEMENT{};
            wp.length = sizeof(WINDOWPLACEMENT);
        }
        wp.flags &= ~WPF_RESTORETOMAXIMIZED;
        wp.showCmd = SW_SHOWNOACTIVATE;
        wp.rcNormalPosition = RECT{
            targetFrame.x,
            targetFrame.y,
            targetFrame.x + targetW,
            targetFrame.y + targetH,
        };
        SetWindowPlacement(rec.hwnd, &wp);
        if (IsZoomed(rec.hwnd) || IsIconic(rec.hwnd)) {
            ShowWindow(rec.hwnd, SW_RESTORE);
        }
    }

    const HWND zOrderAfter = rec.wasTopmost ? HWND_TOPMOST : nullptr;
    const UINT swpFlags =
        (rec.wasTopmost ? 0 : SWP_NOZORDER) |
        SWP_NOACTIVATE |
        (restoreMin ? 0 : SWP_SHOWWINDOW);

    // Pass 1: move window onto its original physical monitor (fires synchronous `WM_DPICHANGED`
    // when Per-Monitor DPI v2 differs between virtual Stage display and physical PC monitor).
    SetWindowPos(
        rec.hwnd,
        zOrderAfter,
        targetFrame.x,
        targetFrame.y,
        targetW,
        targetH,
        swpFlags);

    // Pass 2: re-apply exact pre-Stage physical pixel bounds now that the window's DPI context
    // matches the destination physical monitor (prevents `physDpi / virtDpi` size shrinkage/growth).
    const StageRect afterPass1 = getWindowRawRectPhys(rec.hwnd);
    if (!afterPass1.valid() ||
        std::abs(afterPass1.x - targetFrame.x) > 1 ||
        std::abs(afterPass1.y - targetFrame.y) > 1 ||
        std::abs(afterPass1.width - targetW) > 1 ||
        std::abs(afterPass1.height - targetH) > 1) {
        SetWindowPos(
            rec.hwnd,
            zOrderAfter,
            targetFrame.x,
            targetFrame.y,
            targetW,
            targetH,
            swpFlags);
    }

    if (restoreMax) {
        ShowWindow(rec.hwnd, SW_SHOWMAXIMIZED);
    } else if (restoreMin) {
        ShowWindow(rec.hwnd, SW_SHOWMINNOACTIVE);
    }
    if (prevFgWasPhysical && prevFg != rec.hwnd && IsWindow(prevFg) && GetForegroundWindow() != prevFg) {
        unlockForegroundAndActivate(prevFg);
    }
}

// Extracts any previously staged windows that are no longer active on Stage (`primaryHwnd`,
// `secondaryHwnd`, or modal ancestors in `modalParentStack`) so they return immediately to the
// user's physical PC monitor instead of staying hidden on the virtual Stage display.
std::vector<SavedWinPlacementRecord> detachNonActiveStagedWindowsLocked(CoordinatorState& st) {
    const uint64_t nowMs = stageMonotonicMs();
    for (auto coolIt = st.evictedAdoptCooldownUntilMs.begin();
         coolIt != st.evictedAdoptCooldownUntilMs.end();) {
        if (coolIt->second <= nowMs) {
            coolIt = st.evictedAdoptCooldownUntilMs.erase(coolIt);
        } else {
            ++coolIt;
        }
    }
    std::vector<SavedWinPlacementRecord> evicted;
    for (auto it = st.savedPlacements.begin(); it != st.savedPlacements.end();) {
        HWND w = it->second.hwnd;
        bool keepOnStage = (w != nullptr) && (w == st.primaryHwnd || w == st.secondaryHwnd);
        if (!keepOnStage && w != nullptr) {
            for (const auto& mp : st.modalParentStack) {
                if (mp.hwnd == w) {
                    keepOnStage = true;
                    break;
                }
            }
        }
        if (keepOnStage) {
            ++it;
        } else {
            st.evictedAdoptCooldownUntilMs[it->first] = nowMs + 1500;
            evicted.push_back(it->second);
            it = st.savedPlacements.erase(it);
        }
    }
    return evicted;
}

std::vector<std::string> restoreEvictedWindowsNow(
    const std::vector<SavedWinPlacementRecord>& evicted,
    HWND activeStagePrimary) {
    std::vector<std::string> ids;
    if (evicted.empty()) {
        return ids;
    }
    ScopedInternalRestoreGuard restoreGuard;
    HWND fgBefore = GetForegroundWindow();
    const HMONITOR fgBeforeMon = (fgBefore && IsWindow(fgBefore))
        ? MonitorFromWindow(fgBefore, MONITOR_DEFAULTTONULL)
        : nullptr;
    const bool fgBeforeWasPhysical =
        fgBeforeMon != nullptr &&
        !StageDisplayManagerWin::instance().isOurVirtualMonitor(fgBeforeMon);

    ids.reserve(evicted.size());
    for (const auto& rec : evicted) {
        if (rec.hwnd) {
            ids.push_back(formatStageHwnd(rec.hwnd));
        }
        restoreSavedWindowRecord(rec, std::nullopt, std::nullopt, std::nullopt);
    }
    if (fgBeforeWasPhysical && fgBefore && IsWindow(fgBefore)) {
        bool fgWasEvicted = false;
        for (const auto& rec : evicted) {
            if (rec.hwnd == fgBefore) {
                fgWasEvicted = true;
                break;
            }
        }
        if (!fgWasEvicted && GetForegroundWindow() != fgBefore) {
            unlockForegroundAndActivate(fgBefore);
            return ids;
        }
    }
    if (activeStagePrimary && IsWindow(activeStagePrimary)) {
        HWND curFg = GetForegroundWindow();
        for (const auto& rec : evicted) {
            if (rec.hwnd && curFg == rec.hwnd) {
                unlockForegroundAndActivate(activeStagePrimary);
                break;
            }
        }
    }
    return ids;
}

struct LayoutSnapshot {
    StageViewport viewport{393.0, 852.0, 2.0};
    int targetFps = 120;
    StageDisplaySnapshot display{};
    int sessionMinLogicalWidth = 0;
    HWND primaryHwnd = nullptr;
    uint32_t primaryPid = 0;
    bool primaryIsModalDialog = false;
    HWND secondaryHwnd = nullptr;
    double splitRatio = 0.5;
    HWND lastLaidOutPrimaryHwnd = nullptr;
    StageRect lastLaidOutWork{};
    StageRect lastAchievedPrimaryVis{};
    StageRect physShownArea{};
    std::vector<HWND> stagedWindows;
};

LayoutSnapshot captureLayoutSnapshotLocked(const CoordinatorState& st) {
    LayoutSnapshot snap{};
    snap.viewport = st.viewport;
    snap.targetFps = st.targetFps;
    snap.display = st.display;
    snap.sessionMinLogicalWidth = st.sessionMinLogicalWidth;
    snap.primaryHwnd = st.primaryHwnd;
    snap.primaryPid = st.primaryPid;
    snap.primaryIsModalDialog = st.primaryIsModalDialog;
    snap.secondaryHwnd = st.secondaryHwnd;
    snap.splitRatio = st.splitRatio;
    snap.lastLaidOutPrimaryHwnd = st.lastLaidOutPrimaryHwnd;
    snap.lastLaidOutWork = st.lastLaidOutWork;
    snap.lastAchievedPrimaryVis = st.lastAchievedPrimaryVis;
    snap.physShownArea = st.physShownArea;
    snap.stagedWindows.reserve(st.savedPlacements.size());
    for (const auto& [_, rec] : st.savedPlacements) {
        if (rec.hwnd) {
            snap.stagedWindows.push_back(rec.hwnd);
        }
    }
    return snap;
}

void commitLayoutSnapshotLocked(CoordinatorState& st, const LayoutSnapshot& snap) {
    if (!st.active) {
        return;
    }
    st.display = snap.display;
    st.sessionMinLogicalWidth = std::max(st.sessionMinLogicalWidth, snap.sessionMinLogicalWidth);
    st.lastLaidOutPrimaryHwnd = snap.lastLaidOutPrimaryHwnd;
    st.lastLaidOutWork = snap.lastLaidOutWork;
    st.lastAchievedPrimaryVis = snap.lastAchievedPrimaryVis;
    st.physShownArea = snap.physShownArea;
}

void syncActiveStageWorkArea(StageDisplaySnapshot& disp, const StageRect& activeWork) {
    if (!disp.hMonitor || !activeWork.valid()) {
        return;
    }
    StageDisplayManagerWin::instance().syncVirtualDisplayWorkArea(disp.hMonitor, activeWork);
    disp.workLeft = activeWork.x;
    disp.workTop = activeWork.y;
    disp.workWidth = activeWork.width;
    disp.workHeight = activeWork.height;
}

// Places primary window (and optional vertical snap secondary window) onto `snap.display`
// WITHOUT holding `coordState().mu`, returning the exact physical `shownArea` to stream.
StageRect executeLayoutUnlocked(LayoutSnapshot& snap) {
    StageDisplayManagerWin::instance().hideVirtualDisplaySecondaryTaskbars(snap.display.hMonitor);
    snap.display = StageDisplayManagerWin::instance().currentSnapshot();
    const StageRect fullWork = snap.display.physicalMonitorRect();
    const StageRect portraitWork = computePortraitSliceWorkRectPhys(fullWork, snap.viewport);

    if (!snap.primaryHwnd || !IsWindow(snap.primaryHwnd)) {
        syncActiveStageWorkArea(snap.display, portraitWork);
        snap.physShownArea = StageRect{portraitWork.x, portraitWork.y, portraitWork.width & ~1, portraitWork.height & ~1};
        return snap.physShownArea;
    }

    HWND prevFg = GetForegroundWindow();
    const HMONITOR prevFgMon = (prevFg && IsWindow(prevFg))
        ? MonitorFromWindow(prevFg, MONITOR_DEFAULTTONULL)
        : nullptr;
    const bool preservePhysicalForeground =
        prevFg != nullptr &&
        prevFg != snap.primaryHwnd &&
        prevFg != snap.secondaryHwnd &&
        prevFgMon != nullptr &&
        prevFgMon != snap.display.hMonitor &&
        !StageDisplayManagerWin::instance().isOurVirtualMonitor(prevFgMon);
    const bool allowActivateStage = !preservePhysicalForeground;
    const bool primarySyncOk = isWindowQueueResponsiveForSyncCall(snap.primaryHwnd, 90);
    const UINT swpNoActivateFlag =
        (allowActivateStage ? 0U : SWP_NOACTIVATE) |
        (primarySyncOk ? 0U : SWP_ASYNCWINDOWPOS);

    auto restorePhysicalFgIfNeeded = [&]() {
        if (preservePhysicalForeground && prevFg && IsWindow(prevFg) && GetForegroundWindow() != prevFg) {
            unlockForegroundAndActivate(prevFg);
        }
    };

    // Vertical Snap Split mode: two windows stacked seamlessly edge-to-edge on the portrait slice!
    if (snap.secondaryHwnd && IsWindow(snap.secondaryHwnd) && snap.secondaryHwnd != snap.primaryHwnd) {
        pushOtherStagedWindowsToBottomList(snap.stagedWindows, snap.display.hMonitor, snap.primaryHwnd, snap.secondaryHwnd);

        const StageRect splitWork = portraitWork;
        syncActiveStageWorkArea(snap.display, splitWork);
        const bool subMonitorSlice = splitWork.width < fullWork.width - 4;
        applyStageSquareWindowCorners(snap.secondaryHwnd, subMonitorSlice);
        applyStageSquareWindowCorners(snap.primaryHwnd, subMonitorSlice);

        const double ratio = std::clamp(snap.splitRatio, 0.25, 0.75);
        const int topH = std::clamp(static_cast<int>(std::lround(splitWork.height * ratio)), 160, std::max(160, splitWork.height - 160));
        const int botH = std::max(120, splitWork.height - topH);

        const StageRect topTarget{splitWork.x, splitWork.y, splitWork.width, topH};
        const StageRect botTarget{splitWork.x, splitWork.y + topH, splitWork.width, botH};

        placeWindowExactVisiblePhys(snap.secondaryHwnd, botTarget, false);
        raiseWindowToTopOfBand(snap.secondaryHwnd);
        placeWindowExactVisiblePhys(snap.primaryHwnd, topTarget, false);
        raiseWindowToTopOfBand(snap.primaryHwnd);
        if (allowActivateStage) {
            unlockForegroundAndActivate(snap.primaryHwnd);
        } else {
            restorePhysicalFgIfNeeded();
        }

        snap.physShownArea = StageRect{splitWork.x, splitWork.y, splitWork.width & ~1, splitWork.height & ~1};
        return snap.physShownArea;
    }

    // Single-window Super-Stage mode:
    // 1. Standard resizable/maximizable window -> portrait slice for mobile-compatible apps, or full ~1.82x
    //    wide Fit-Height canvas for File Explorer / wide desktop apps (0 DWM shadow, 0 black bars, 0 hot-plug!).
    if (isWindowResizableOrMaximizable(snap.primaryHwnd)) {
        bool wantWideCanvas =
            !snap.primaryIsModalDialog &&
            prefersWideStageCanvasWin(
                snap.primaryHwnd,
                snap.viewport,
                portraitWork.width,
                snap.display.scaleFactor);
        StageRect workNow = wantWideCanvas ? fullWork : portraitWork;
        if (!wantWideCanvas && workNow.width < fullWork.width - 4) {
            const POINT preMinTrack = queryWindowMinTrackSizePhys(snap.primaryHwnd);
            if (preMinTrack.x > portraitWork.width + 6) {
                if (preMinTrack.x > static_cast<int>(std::lround(static_cast<double>(portraitWork.width) * 1.35))) {
                    workNow = fullWork;
                    wantWideCanvas = true;
                } else {
                    workNow.width = std::min(fullWork.width, static_cast<int>((preMinTrack.x + 1) & ~1));
                }
            }
        }
        syncActiveStageWorkArea(snap.display, workNow);
        const HMONITOR curMon = MonitorFromWindow(snap.primaryHwnd, MONITOR_DEFAULTTONULL);
        if (curMon && curMon == snap.display.hMonitor && !IsIconic(snap.primaryHwnd)) {
            const StageRect curVis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
            const bool matchesWorkNow =
                curVis.valid() &&
                std::abs(curVis.x - workNow.x) <= 4 &&
                std::abs(curVis.y - workNow.y) <= 4 &&
                std::abs(curVis.width - workNow.width) <= 4 &&
                std::abs(curVis.height - workNow.height) <= 4;
            const bool matchesSettledClamp =
                !matchesWorkNow &&
                curVis.valid() &&
                snap.primaryHwnd == snap.lastLaidOutPrimaryHwnd &&
                snap.lastLaidOutWork.valid() &&
                std::abs(snap.lastLaidOutWork.x - workNow.x) <= 4 &&
                std::abs(snap.lastLaidOutWork.y - workNow.y) <= 4 &&
                std::abs(snap.lastLaidOutWork.width - workNow.width) <= 4 &&
                std::abs(snap.lastLaidOutWork.height - workNow.height) <= 4 &&
                snap.lastAchievedPrimaryVis.valid() &&
                std::abs(curVis.x - snap.lastAchievedPrimaryVis.x) <= 4 &&
                std::abs(curVis.y - snap.lastAchievedPrimaryVis.y) <= 4 &&
                std::abs(curVis.width - snap.lastAchievedPrimaryVis.width) <= 4 &&
                std::abs(curVis.height - snap.lastAchievedPrimaryVis.height) <= 4;
            if (matchesWorkNow || matchesSettledClamp) {
                applyStageSquareWindowCorners(snap.primaryHwnd, workNow.width < fullWork.width - 4);
                if (!isActivePopupOfPrimaryOnMonitor(GetForegroundWindow(), snap.primaryHwnd, snap.primaryPid, snap.display.hMonitor)) {
                    raiseWindowToTopOfBand(snap.primaryHwnd);
                    if (allowActivateStage) {
                        unlockForegroundAndActivate(snap.primaryHwnd);
                    }
                }
                restorePhysicalFgIfNeeded();
                if (primarySyncOk) {
                    RedrawWindow(snap.primaryHwnd, nullptr, nullptr, RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN);
                }
                snap.lastLaidOutPrimaryHwnd = snap.primaryHwnd;
                snap.lastLaidOutWork = workNow;
                snap.lastAchievedPrimaryVis = curVis;
                snap.physShownArea = resolveCanonicalPrimaryShownArea(
                    snap.primaryHwnd,
                    snap.primaryPid,
                    snap.display.hMonitor,
                    fullWork,
                    workNow,
                    curVis);
                return snap.physShownArea;
            }
        }

        pushOtherStagedWindowsToBottomList(snap.stagedWindows, snap.display.hMonitor, snap.primaryHwnd);
        placeWindowExactVisiblePhys(snap.primaryHwnd, workNow, allowActivateStage);
        StageRect vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);

        // Dynamic wide-canvas promotion: if a frameless Electron/Qt/WinUI window clamped its width wider
        // than the portrait slice (`portraitWork`) without reporting `WM_GETMINMAXINFO` beforehand, absorb
        // it directly into the already-provisioned wide virtual monitor (`fullWork`) at full crisp DPI!
        if (!wantWideCanvas &&
            workNow.width < fullWork.width - 4 &&
            vis.valid() &&
            vis.width > workNow.width + 6) {
            if (vis.width > static_cast<int>(std::lround(static_cast<double>(portraitWork.width) * 1.35))) {
                workNow = fullWork;
                syncActiveStageWorkArea(snap.display, workNow);
                placeWindowExactVisiblePhys(snap.primaryHwnd, workNow, allowActivateStage);
                vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
            } else {
                workNow.width = std::min(fullWork.width, (vis.width + 1) & ~1);
                syncActiveStageWorkArea(snap.display, workNow);
                placeWindowExactVisiblePhys(snap.primaryHwnd, workNow, allowActivateStage);
                vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
            }
        }

        // Self-healing DPI step-down: if an ultra-wide window still clamped its width or height larger
        // than the entire wide virtual display (`fullWork`) at the current DPI, lower Per-Monitor DPI once!
        if (vis.valid() && snap.display.dpiScalePercent > 100 &&
            (vis.width > fullWork.width + 6 || vis.height > fullWork.height + 6)) {
            const double sf = std::max(1.0, snap.display.scaleFactor);
            const double aspect = std::clamp(
                static_cast<double>(fullWork.width) / std::max(1.0, static_cast<double>(fullWork.height)),
                0.2,
                5.0);
            const int overflowLogicalW = std::max(
                static_cast<int>(std::ceil(static_cast<double>(vis.width) / sf)) + 8,
                static_cast<int>(std::ceil((static_cast<double>(vis.height) / sf + 8.0) * aspect)));
            if (overflowLogicalW > snap.sessionMinLogicalWidth) {
                snap.sessionMinLogicalWidth = overflowLogicalW;
                std::string dispErr;
                if (StageDisplayManagerWin::instance().ensureDisplay(
                        snap.viewport,
                        snap.targetFps,
                        snap.sessionMinLogicalWidth,
                        snap.display,
                        dispErr)) {
                    const StageRect refreshedFull = snap.display.physicalMonitorRect();
                    workNow = refreshedFull;
                    syncActiveStageWorkArea(snap.display, workNow);
                    placeWindowExactVisiblePhys(snap.primaryHwnd, workNow, allowActivateStage);
                    vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
                }
            }
        }

        applyStageSquareWindowCorners(snap.primaryHwnd, workNow.width < fullWork.width - 4);
        const bool workMatchesFullMonitor =
            std::abs(fullWork.x - workNow.x) <= 4 &&
            std::abs(fullWork.y - workNow.y) <= 4 &&
            std::abs(fullWork.width - workNow.width) <= 4 &&
            std::abs(fullWork.height - workNow.height) <= 4;
        const POINT minTrack = queryWindowMinTrackSizePhys(snap.primaryHwnd);
        const bool minTrackFitsWork =
            minTrack.x <= workNow.width + 2 && minTrack.y <= workNow.height + 2;

        if (primarySyncOk &&
            allowActivateStage &&
            !snap.primaryIsModalDialog &&
            minTrackFitsWork &&
            vis.valid() &&
            vis.width <= workNow.width + 4 && vis.height <= workNow.height + 4 &&
            (std::abs(vis.width - workNow.width) > 12 || std::abs(vis.height - workNow.height) > 12) &&
            workMatchesFullMonitor &&
            (GetWindowLongPtrW(snap.primaryHwnd, GWL_STYLE) & WS_MAXIMIZEBOX) != 0) {
            ShowWindow(snap.primaryHwnd, SW_MAXIMIZE);
            const StageRect maxVis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
            if (maxVis.valid() &&
                std::abs(maxVis.width - workNow.width) <= 4 &&
                std::abs(maxVis.height - workNow.height) <= 4) {
                vis = maxVis;
            } else {
                ShowWindow(snap.primaryHwnd, SW_RESTORE);
                placeWindowExactVisiblePhys(snap.primaryHwnd, workNow, allowActivateStage);
                vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
            }
        }

        // If the window clamped itself noticeably smaller than `workNow` (e.g. an Electron frameless modal
        // with WS_THICKFRAME or an app enforcing a maximum size, beyond minor <=32px DPI rounding),
        // center it cleanly on `workNow` with a 2-pass visible-bounds refinement so mixed-DPI borders never clip!
        if (vis.valid() && !IsZoomed(snap.primaryHwnd) &&
            (vis.width < workNow.width - 32 || vis.height < workNow.height - 32)) {
            const StageRect rawCur = getWindowRawRectPhys(snap.primaryHwnd);
            if (rawCur.valid()) {
                const int padL = vis.x - rawCur.x;
                const int padT = vis.y - rawCur.y;
                const int targetVisX = workNow.x + std::max(0, (workNow.width - vis.width) / 2);
                const int targetVisY = workNow.y + std::max(0, (workNow.height - vis.height) / 2);
                SetWindowPos(
                    snap.primaryHwnd,
                    HWND_TOP,
                    targetVisX - padL,
                    targetVisY - padT,
                    rawCur.width,
                    rawCur.height,
                    SWP_NOSIZE | SWP_SHOWWINDOW | swpNoActivateFlag);
                vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
                if (primarySyncOk && vis.valid()) {
                    const StageRect rawAfter = getWindowRawRectPhys(snap.primaryHwnd);
                    const int targetVisX2 = workNow.x + std::max(0, (workNow.width - vis.width) / 2);
                    const int targetVisY2 = workNow.y + std::max(0, (workNow.height - vis.height) / 2);
                    if (rawAfter.valid() &&
                        (std::abs(vis.x - targetVisX2) > 2 || std::abs(vis.y - targetVisY2) > 2)) {
                        const int padL2 = vis.x - rawAfter.x;
                        const int padT2 = vis.y - rawAfter.y;
                        SetWindowPos(
                            snap.primaryHwnd,
                            HWND_TOP,
                            targetVisX2 - padL2,
                            targetVisY2 - padT2,
                            rawAfter.width,
                            rawAfter.height,
                            SWP_NOSIZE | SWP_NOZORDER | swpNoActivateFlag);
                        vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
                    }
                }
            }
        }

        if (!isActivePopupOfPrimaryOnMonitor(GetForegroundWindow(), snap.primaryHwnd, snap.primaryPid, snap.display.hMonitor)) {
            raiseWindowToTopOfBand(snap.primaryHwnd);
            if (allowActivateStage) {
                unlockForegroundAndActivate(snap.primaryHwnd);
            }
        }
        restorePhysicalFgIfNeeded();

        snap.lastLaidOutPrimaryHwnd = snap.primaryHwnd;
        snap.lastLaidOutWork = workNow;
        snap.lastAchievedPrimaryVis = vis;
        snap.physShownArea = resolveCanonicalPrimaryShownArea(
            snap.primaryHwnd,
            snap.primaryPid,
            snap.display.hMonitor,
            fullWork,
            workNow,
            vis);
        return snap.physShownArea;
    }

    // 2. Fixed-size dialog / non-resizable window -> center on virtual display and crop `sourceRect` tightly!
    syncActiveStageWorkArea(snap.display, portraitWork);
    pushOtherStagedWindowsToBottomList(snap.stagedWindows, snap.display.hMonitor, snap.primaryHwnd);
    if (IsIconic(snap.primaryHwnd)) {
        if (!primarySyncOk) {
            ShowWindowAsync(snap.primaryHwnd, allowActivateStage ? SW_RESTORE : SW_SHOWNOACTIVATE);
        } else {
            if (!allowActivateStage) {
                WINDOWPLACEMENT wp{};
                wp.length = sizeof(WINDOWPLACEMENT);
                GetWindowPlacement(snap.primaryHwnd, &wp);
                wp.flags &= ~WPF_RESTORETOMAXIMIZED;
                wp.showCmd = SW_SHOWNOACTIVATE;
                SetWindowPlacement(snap.primaryHwnd, &wp);
            }
            if (IsIconic(snap.primaryHwnd)) {
                ShowWindow(snap.primaryHwnd, SW_RESTORE);
            }
        }
    }
    const StageRect raw = getWindowRawRectPhys(snap.primaryHwnd);
    const StageRect visBefore = getWindowVisibleBoundsPhys(snap.primaryHwnd);
    const bool alreadyVisibleCentered =
        MonitorFromWindow(snap.primaryHwnd, MONITOR_DEFAULTTONULL) == snap.display.hMonitor &&
        !IsIconic(snap.primaryHwnd) &&
        visBefore.valid() &&
        std::abs(visBefore.x - (portraitWork.x + std::max(0, (portraitWork.width - visBefore.width) / 2))) <= 4 &&
        std::abs(visBefore.y - (portraitWork.y + std::max(0, (portraitWork.height - visBefore.height) / 2))) <= 4;
    if (!alreadyVisibleCentered) {
        int padL = 0;
        int padT = 0;
        int visW = raw.width;
        int visH = raw.height;
        if (raw.valid() && visBefore.valid()) {
            padL = visBefore.x - raw.x;
            padT = visBefore.y - raw.y;
            visW = visBefore.width;
            visH = visBefore.height;
        }
        const int targetVisX = portraitWork.x + std::max(0, (portraitWork.width - visW) / 2);
        const int targetVisY = portraitWork.y + std::max(0, (portraitWork.height - visH) / 2);
        SetWindowPos(
            snap.primaryHwnd,
            HWND_TOP,
            targetVisX - padL,
            targetVisY - padT,
            raw.width,
            raw.height,
            SWP_NOSIZE | SWP_SHOWWINDOW | swpNoActivateFlag);

        const StageRect rawAfter = getWindowRawRectPhys(snap.primaryHwnd);
        const StageRect visAfterMove = getWindowVisibleBoundsPhys(snap.primaryHwnd);
        if (rawAfter.valid() && visAfterMove.valid()) {
            const int padLAfter = visAfterMove.x - rawAfter.x;
            const int padTAfter = visAfterMove.y - rawAfter.y;
            const int targetVisXAfter = portraitWork.x + std::max(0, (portraitWork.width - visAfterMove.width) / 2);
            const int targetVisYAfter = portraitWork.y + std::max(0, (portraitWork.height - visAfterMove.height) / 2);
            if (std::abs(visAfterMove.x - targetVisXAfter) > 2 ||
                std::abs(visAfterMove.y - targetVisYAfter) > 2) {
                SetWindowPos(
                    snap.primaryHwnd,
                    HWND_TOP,
                    targetVisXAfter - padLAfter,
                    targetVisYAfter - padTAfter,
                    rawAfter.width,
                    rawAfter.height,
                    SWP_NOSIZE | SWP_SHOWWINDOW | swpNoActivateFlag);
            }
        }
    }
    if (!isActivePopupOfPrimaryOnMonitor(GetForegroundWindow(), snap.primaryHwnd, snap.primaryPid, snap.display.hMonitor)) {
        raiseWindowToTopOfBand(snap.primaryHwnd);
        if (allowActivateStage) {
            unlockForegroundAndActivate(snap.primaryHwnd);
        }
    }
    restorePhysicalFgIfNeeded();

    StageRect vis = getWindowVisibleBoundsPhys(snap.primaryHwnd);
    const StageRect mon = snap.display.physicalMonitorRect();
    snap.lastLaidOutPrimaryHwnd = snap.primaryHwnd;
    snap.lastLaidOutWork = mon;
    snap.lastAchievedPrimaryVis = vis;
    snap.physShownArea = computePrimaryShownAreaWithPopups(
        snap.primaryHwnd,
        snap.primaryPid,
        snap.display.hMonitor,
        mon,
        vis);
    return snap.physShownArea;
}

HWND resolveBlockingOwnedModalPopupWin(HWND baseHwnd) {
    if (!baseHwnd || !IsWindow(baseHwnd) || IsWindowEnabled(baseHwnd)) {
        return nullptr;
    }
    HWND popup = GetWindow(baseHwnd, GW_ENABLEDPOPUP);
    if (popup && popup != baseHwnd && IsWindow(popup) && IsWindowVisible(popup) && !IsIconic(popup)) {
        DWORD basePid = 0;
        GetWindowThreadProcessId(baseHwnd, &basePid);
        if (isStageModalOrOwnedDialogWindow(popup, baseHwnd, basePid, nullptr, 0)) {
            return popup;
        }
    }
    return nullptr;
}

bool isExplicitlyTargetableStageWindowWin(
    HWND h,
    HWND existingPrimary = nullptr,
    uint32_t existingPrimaryPid = 0,
    HWND existingSecondary = nullptr,
    uint32_t existingSecondaryPid = 0) {
    if (!h || !IsWindow(h)) return false;
    if (h == existingPrimary && isWindowLiveVisibleOrMinimized(h)) return true;
    if (isStandardStageCandidateWindow(h, true)) return true;
    if (isStageModalOrOwnedDialogWindow(h, existingPrimary, existingPrimaryPid, existingSecondary, existingSecondaryPid)) {
        return true;
    }
    if (HWND owner = GetWindow(h, GW_OWNER); owner && owner != h && IsWindow(owner)) {
        DWORD ownerPid = 0;
        GetWindowThreadProcessId(owner, &ownerPid);
        if (isStageModalOrOwnedDialogWindow(h, owner, ownerPid, nullptr, 0)) {
            return true;
        }
    }
    return false;
}

void pushModalParentRecordLocked(
    CoordinatorState& st,
    HWND parentHwnd,
    uint32_t parentPid,
    const std::string& parentApp,
    const std::string& parentBundle,
    int prevMinLogicalW) {
    if (!parentHwnd || !IsWindow(parentHwnd)) return;
    recordBeforeStagedLocked(st, parentHwnd);
    st.modalParentStack.erase(
        std::remove_if(
            st.modalParentStack.begin(),
            st.modalParentStack.end(),
            [parentHwnd](const ModalParentRecord& r) { return r.hwnd == parentHwnd; }),
        st.modalParentStack.end());
    if (st.modalParentStack.size() >= 16) {
        st.modalParentStack.erase(st.modalParentStack.begin());
    }
    st.modalParentStack.push_back(ModalParentRecord{
        parentHwnd,
        parentPid,
        parentApp,
        parentBundle,
        prevMinLogicalW,
    });
}

void reconcileModalParentStackOnTargetSwitchLocked(
    CoordinatorState& st,
    HWND prevPrimary,
    uint32_t prevPid,
    const std::string& prevApp,
    const std::string& prevBundle,
    int prevMinLogicalW,
    HWND nextTarget,
    HWND promotedModalOwner,
    uint32_t promotedOwnerPid,
    const std::string& promotedOwnerApp,
    const std::string& promotedOwnerBundle) {
    if (nextTarget && nextTarget == prevPrimary && promotedModalOwner == nullptr) {
        return;
    }
    if (nextTarget) {
        auto stackIt = std::find_if(
            st.modalParentStack.begin(),
            st.modalParentStack.end(),
            [nextTarget](const ModalParentRecord& r) { return r.hwnd == nextTarget; });
        if (stackIt != st.modalParentStack.end()) {
            st.modalParentStack.erase(stackIt, st.modalParentStack.end());
            st.primaryIsModalDialog = !st.modalParentStack.empty();
            return;
        }
    }
    if (promotedModalOwner && promotedModalOwner != nextTarget && IsWindow(promotedModalOwner)) {
        if (promotedModalOwner != prevPrimary) {
            auto ownerIt = std::find_if(
                st.modalParentStack.begin(),
                st.modalParentStack.end(),
                [promotedModalOwner](const ModalParentRecord& r) { return r.hwnd == promotedModalOwner; });
            if (ownerIt != st.modalParentStack.end()) {
                st.modalParentStack.erase(ownerIt, st.modalParentStack.end());
            } else {
                st.modalParentStack.clear();
            }
        }
        pushModalParentRecordLocked(
            st,
            promotedModalOwner,
            promotedOwnerPid,
            promotedOwnerApp,
            promotedOwnerBundle,
            prevMinLogicalW);
        st.primaryIsModalDialog = true;
        return;
    }
    if (nextTarget && IsWindow(nextTarget)) {
        const bool ownedByPrev =
            prevPrimary && IsWindow(prevPrimary) &&
            (GetWindow(nextTarget, GW_OWNER) == prevPrimary ||
             GetAncestor(nextTarget, GA_ROOTOWNER) == prevPrimary);
        if (ownedByPrev) {
            pushModalParentRecordLocked(st, prevPrimary, prevPid, prevApp, prevBundle, prevMinLogicalW);
            st.primaryIsModalDialog = !isStandardStageCandidateWindow(nextTarget, true);
            return;
        }
        if (!isStandardStageCandidateWindow(nextTarget, true)) {
            if (HWND owner = GetWindow(nextTarget, GW_OWNER); owner && owner != nextTarget && IsWindow(owner)) {
                uint32_t ownerPid = 0;
                std::string ownerApp;
                std::string ownerBundle;
                resolveEffectiveWindowProcess(owner, ownerPid, ownerApp, ownerBundle);
                ownerBundle = resolveCanonicalProcessBundleIdWin(ownerPid, ownerBundle);
                st.modalParentStack.clear();
                pushModalParentRecordLocked(st, owner, ownerPid, ownerApp, ownerBundle, prevMinLogicalW);
                st.primaryIsModalDialog = true;
                return;
            }
        }
    }
    st.modalParentStack.clear();
    st.primaryIsModalDialog = false;
}

HWND pickInitialStageWindow(
    const std::optional<std::string>& targetWindowId,
    uint32_t targetPid,
    HWND existingPrimary = nullptr,
    uint32_t existingPrimaryPid = 0,
    HWND existingSecondary = nullptr,
    uint32_t existingSecondaryPid = 0) {
    if (targetWindowId.has_value() && !targetWindowId->empty()) {
        if (HWND h = parseStageHwnd(*targetWindowId);
            h && isExplicitlyTargetableStageWindowWin(
                     h,
                     existingPrimary,
                     existingPrimaryPid,
                     existingSecondary,
                     existingSecondaryPid)) {
            return h;
        }
        if (targetPid == 0 && existingPrimary && isWindowLiveVisibleOrMinimized(existingPrimary)) {
            return existingPrimary;
        }
    }
    if (targetPid > 0) {
        struct Ctx {
            DWORD pid;
            HWND found = nullptr;
        } ctx{targetPid, nullptr};
        EnumWindows(
            [](HWND hwnd, LPARAM lp) -> BOOL {
                auto* c = reinterpret_cast<Ctx*>(lp);
                DWORD p = 0;
                GetWindowThreadProcessId(hwnd, &p);
                if (p == c->pid && isStandardStageCandidateWindow(hwnd, true)) {
                    c->found = hwnd;
                    return FALSE;
                }
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&ctx));
        if (ctx.found) return ctx.found;
    }

    if (targetWindowId.has_value() && targetWindowId->empty()) {
        // Explicit `targetWindowId: null` requested an empty launcher stage
        return nullptr;
    }

    HWND fg = GetForegroundWindow();
    if (fg &&
        (isStandardStageCandidateWindow(fg, false) ||
         isExplicitlyTargetableStageWindowWin(
             fg,
             existingPrimary,
             existingPrimaryPid,
             existingSecondary,
             existingSecondaryPid))) {
        return fg;
    }

    HWND first = nullptr;
    EnumWindows(
        [](HWND hwnd, LPARAM lp) -> BOOL {
            if (isStandardStageCandidateWindow(hwnd, false)) {
                *reinterpret_cast<HWND*>(lp) = hwnd;
                return FALSE;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&first));
    return first;
}

PendingSubsystemSync prepareSubsystemSyncLocked(const CoordinatorState& st) {
    PendingSubsystemSync out{};
    if (!st.active || !st.display.active) return out;
    out.shouldSync = true;
    out.privacyCoverActive = st.privacyCoverActive;
    out.bridge = st.bridge;
    out.display = st.display;
    out.physShownArea = st.physShownArea;
    out.primaryHwnd = st.primaryHwnd;
    out.primaryPid = st.primaryPid;
    out.primaryAppName = st.primaryAppName;
    out.secondaryHwnd = st.secondaryHwnd;
    out.secondaryPid = st.secondaryPid;
    out.secondaryAppName = st.secondaryAppName;
    out.splitRatio = st.splitRatio;

    const StageRect mon = st.display.physicalMonitorRect();
    if (st.physShownArea.valid() &&
        (st.physShownArea.x != mon.x ||
         st.physShownArea.y != mon.y ||
         std::abs(st.physShownArea.width - mon.width) > 2 ||
         std::abs(st.physShownArea.height - mon.height) > 2)) {
        out.localCrop = StageRect{
            std::max(0, st.physShownArea.x - mon.x),
            std::max(0, st.physShownArea.y - mon.y),
            st.physShownArea.width,
            st.physShownArea.height,
        };
    }
    return out;
}

void applySubsystemSyncUnlocked(const PendingSubsystemSync& sync) {
    if (!sync.shouldSync) return;

    if (sync.bridge.updateStreamStageTarget) {
        sync.bridge.updateStreamStageTarget(
            sync.display.displayId,
            sync.localCrop,
            sync.primaryPid,
            sync.secondaryPid);
    }

    if (sync.primaryHwnd) {
        StageInputManagerWin::instance().holdAsciiKeyboardForWindow(sync.primaryHwnd);
    }
    if (sync.secondaryHwnd) {
        StageInputManagerWin::instance().holdAsciiKeyboardForWindow(sync.secondaryHwnd);
    }

    StageObserverManagerWin::instance().startObserving(
        sync.primaryHwnd,
        sync.primaryPid,
        sync.secondaryHwnd,
        sync.secondaryPid,
        sync.display,
        sync.physShownArea);

    StageMirrorHudManagerWin::instance().sync(
        true,
        sync.privacyCoverActive,
        sync.primaryHwnd,
        sync.primaryAppName,
        sync.secondaryHwnd,
        sync.secondaryAppName,
        sync.splitRatio,
        sync.physShownArea);
}

struct PendingTeardownWork {
    StageHostBridge bridge{};
    std::vector<SavedWinPlacementRecord> records;
};

PendingTeardownWork detachTeardownStateLocked(CoordinatorState& st) {
    PendingTeardownWork work{};
    work.bridge = st.bridge;
    work.records.reserve(st.savedPlacements.size());
    for (const auto& [_, rec] : st.savedPlacements) {
        work.records.push_back(rec);
    }
    st.savedPlacements.clear();
    st.evictedAdoptCooldownUntilMs.clear();
    st.recentlyShownUntilMs.clear();

    st.active = false;
    st.privacyCoverActive = false;
    st.primaryHwnd = nullptr;
    st.primaryPid = 0;
    st.primaryAppName.clear();
    st.primaryBundleId.clear();
    st.primaryIsModalDialog = false;
    st.modalParentStack.clear();
    st.secondaryHwnd = nullptr;
    st.secondaryPid = 0;
    st.secondaryAppName.clear();
    st.splitRatio = 0.5;
    st.lastActivePaneHwnd = nullptr;
    st.lastLaidOutPrimaryHwnd = nullptr;
    st.lastLaidOutWork = StageRect{};
    st.lastAchievedPrimaryVis = StageRect{};
    st.lastRemoteLaunchMs = 0;
    st.suppressObserverAdoptUntilMs = 0;
    st.sessionMinLogicalWidth = 0;
    st.pendingLaunchSpec.clear();
    st.pendingLaunchStemLower.clear();
    st.pendingLaunchExeStemLower.clear();
    st.pendingLaunchPid = 0;
    st.physShownArea = StageRect{};
    st.display = StageDisplaySnapshot{};
    return work;
}

void executeTeardownUnlocked(const PendingTeardownWork& work, bool teardownPrivacyCover = true) {
    ScopedInternalRestoreGuard restoreGuard;
    ScopedObserverStopSignal stopSignal;
    StageMirrorHudManagerWin::instance().teardown();
    StageObserverManagerWin::instance().stopObserving();
    StageProcessAudioWin::instance().stop();
    StageInputManagerWin::instance().releaseAllTouchContacts();
    StageInputManagerWin::instance().restoreHeldKeyboardLayout();
    if (teardownPrivacyCover) {
        StagePrivacyCoverManagerWin::instance().teardown();
    }

    for (const auto& rec : work.records) {
        restoreSavedWindowRecord(rec, std::nullopt, std::nullopt, std::nullopt);
    }

    if (work.bridge.updateStreamStageTarget) {
        work.bridge.updateStreamStageTarget("", std::nullopt, 0, 0);
    }
    StageDisplayManagerWin::instance().teardown();
}

// Runs `executeLayoutUnlocked` outside `coordState().mu` (caller MUST hold `stageLifecycleMutex()`),
// commits the resulting layout state back into `CoordinatorState`, and prepares `PendingSubsystemSync`.
StageRect runLayoutAndPrepareSyncUnderLifecycleLock(PendingSubsystemSync& outSync) {
    auto& st = coordState();
    LayoutSnapshot snap{};
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active || !st.display.active) {
            outSync = PendingSubsystemSync{};
            return StageRect{};
        }
        snap = captureLayoutSnapshotLocked(st);
    }
    const StageRect shown = executeLayoutUnlocked(snap);
    {
        std::lock_guard<std::mutex> lock(st.mu);
        commitLayoutSnapshotLocked(st, snap);
        outSync = prepareSubsystemSyncLocked(st);
    }
    return shown;
}

bool popLiveModalParentLocked(CoordinatorState& st, HWND excludingHwnd, ModalParentRecord& outParent) {
    while (!st.modalParentStack.empty()) {
        ModalParentRecord cand = std::move(st.modalParentStack.back());
        st.modalParentStack.pop_back();
        if (!cand.hwnd || cand.hwnd == excludingHwnd || !IsWindow(cand.hwnd)) {
            continue;
        }
        if (IsWindowVisible(cand.hwnd) || IsIconic(cand.hwnd)) {
            outParent = std::move(cand);
            return true;
        }
    }
    return false;
}

void restoreModalParentAsPrimaryUnderLifecycleLock(
    const ModalParentRecord& parent,
    StageEventPayload& outEv,
    PendingSubsystemSync& outSync) {
    auto& st = coordState();
    StageViewport vp{};
    int targetFps = 120;
    int curSessionMinW = 0;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        vp = st.viewport;
        targetFps = st.targetFps;
        curSessionMinW = st.sessionMinLogicalWidth;
    }
    if (parent.prevMinLogicalWidth != curSessionMinW) {
        const int nextMinW = std::max(
            parent.prevMinLogicalWidth,
            queryWindowRequiredMinLogicalWidth(parent.hwnd, vp));
        StageDisplaySnapshot nextDisp{};
        std::string dispErr;
        if (StageDisplayManagerWin::instance().ensureDisplay(vp, targetFps, nextMinW, nextDisp, dispErr)) {
            std::lock_guard<std::mutex> lock(st.mu);
            st.sessionMinLogicalWidth = nextMinW;
            st.display = nextDisp;
        }
    }
    SavedWinPlacementRecord savedRec{};
    bool clearedDuplicateSecondary = false;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        savedRec = recordBeforeStagedLocked(st, parent.hwnd);
        if (parent.hwnd == st.secondaryHwnd) {
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
            st.splitRatio = 0.5;
            clearedDuplicateSecondary = true;
        }
        st.lastLaidOutPrimaryHwnd = nullptr;
        st.lastAchievedPrimaryVis = StageRect{};
        st.primaryHwnd = parent.hwnd;
        st.primaryPid = parent.pid;
        st.primaryAppName = parent.appName;
        st.primaryBundleId = parent.bundleId;
        st.primaryIsModalDialog = !st.modalParentStack.empty();
        st.lastActivePaneHwnd = parent.hwnd;
        st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 250;
    }

    runLayoutAndPrepareSyncUnderLifecycleLock(outSync);
    const std::string restoredDocPath = resolveWindowDocumentPathWin(parent.hwnd);
    {
        std::lock_guard<std::mutex> lock(st.mu);
        outEv.eventKind = "focus_changed";
        outEv.windowId = formatStageHwnd(st.primaryHwnd);
        outEv.pid = st.primaryPid;
        outEv.appName = st.primaryAppName;
        outEv.bundleId = st.primaryBundleId;
        outEv.activeDocumentPath = restoredDocPath;
        outEv.shownArea = st.physShownArea;
        outEv.originalFrame = savedRec.rawRect;
        outEv.wasMinimized = savedRec.wasMinimized;
        outEv.wasFullScreen = savedRec.wasZoomed;
        if (clearedDuplicateSecondary) {
            outEv.secondaryWindowId = std::string{};
        }
    }
}

// Promotes a live split-screen `secondaryHwnd` to full-bleed `primaryHwnd` when the previous
// `primaryHwnd` closes, hides, or is restored back to the physical desktop. Returns `true` if
// `secondaryHwnd` was promoted, or `false` if Stage is now empty (`primaryHwnd == nullptr`).
bool promoteSecondaryOrClearPrimaryUnderLifecycleLock() {
    auto& st = coordState();
    HWND secToPromote = nullptr;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (st.secondaryHwnd && IsWindow(st.secondaryHwnd) && isWindowLiveVisibleOrMinimized(st.secondaryHwnd)) {
            secToPromote = st.secondaryHwnd;
        }
    }
    if (secToPromote) {
        uint32_t nextPid = 0;
        std::string nextApp;
        std::string nextBundle;
        resolveEffectiveWindowProcess(secToPromote, nextPid, nextApp, nextBundle);
        nextBundle = resolveCanonicalProcessBundleIdWin(nextPid, nextBundle);
        std::lock_guard<std::mutex> lock(st.mu);
        st.primaryHwnd = secToPromote;
        st.primaryPid = nextPid;
        st.primaryAppName = std::move(nextApp);
        st.primaryBundleId = std::move(nextBundle);
        st.primaryIsModalDialog = false;
        st.modalParentStack.clear();
        st.secondaryHwnd = nullptr;
        st.secondaryPid = 0;
        st.secondaryAppName.clear();
        st.splitRatio = 0.5;
        st.lastActivePaneHwnd = secToPromote;
        st.lastLaidOutPrimaryHwnd = nullptr;
        st.lastAchievedPrimaryVis = StageRect{};
        return true;
    }

    std::lock_guard<std::mutex> lock(st.mu);
    st.primaryHwnd = nullptr;
    st.primaryPid = 0;
    st.primaryAppName.clear();
    st.primaryBundleId.clear();
    st.primaryIsModalDialog = false;
    st.modalParentStack.clear();
    st.secondaryHwnd = nullptr;
    st.secondaryPid = 0;
    st.secondaryAppName.clear();
    st.splitRatio = 0.5;
    st.lastActivePaneHwnd = nullptr;
    st.lastLaidOutPrimaryHwnd = nullptr;
    st.lastAchievedPrimaryVis = StageRect{};
    return false;
}

std::string normalizeAppStemLower(const std::string& raw) {
    const size_t slash = raw.find_last_of("\\/");
    std::string base = (slash != std::string::npos) ? raw.substr(slash + 1) : raw;
    const size_t dot = base.find_last_of('.');
    if (dot != std::string::npos && dot > 0) {
        const std::string ext = stageToLowerAscii(base.substr(dot));
        if (ext == ".exe" || ext == ".lnk" || ext == ".app") {
            base = base.substr(0, dot);
        }
    }
    return stageToLowerAscii(base);
}

std::string compactStemKey(const std::string& rawLower) {
    std::string out;
    out.reserve(rawLower.size());
    for (char ch : rawLower) {
        if (ch == ' ' || ch == '-' || ch == '_' || ch == '.') continue;
        out.push_back(ch);
    }
    return out;
}

std::string normalizeExePathKeyWin(std::string s) {
    s = stageToLowerAscii(std::move(s));
    for (char& ch : s) {
        if (ch == '/') ch = '\\';
    }
    return s;
}

bool isWinProcessAlive(uint32_t pid) {
    if (pid <= 4) return false;
    HANDLE h = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) {
        return GetLastError() == ERROR_ACCESS_DENIED;
    }
    const DWORD waitRc = WaitForSingleObject(h, 0);
    CloseHandle(h);
    return waitRc == WAIT_TIMEOUT;
}

struct InteractiveProcRecordWin {
    uint32_t pid = 0;
    uint32_t parentPid = 0;
    std::string appName;
    std::string exePath;
    std::string lowerPath;
    std::string lowerStem;
};

std::unordered_map<uint32_t, InteractiveProcRecordWin> snapshotInteractiveProcessesWin() {
    std::unordered_map<uint32_t, InteractiveProcRecordWin> out;
    const uint32_t interactiveSess = resolveInteractiveUserSessionIdWin();
    const DWORD selfPid = GetCurrentProcessId();

    HANDLE hSnap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (hSnap == INVALID_HANDLE_VALUE) return out;

    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(hSnap, &pe)) {
        do {
            const uint32_t pid = pe.th32ProcessID;
            if (pid <= 4 || pid == selfPid) continue;
            DWORD sess = 0;
            if (!ProcessIdToSessionId(pid, &sess) || sess != interactiveSess) continue;

            std::string appName;
            std::string exePath;
            if (!extractProcessAppNameAndPath(pid, appName, exePath) || exePath.empty()) {
                const std::string fallback = stageWideToUtf8(pe.szExeFile);
                appName = normalizeAppStemLower(fallback);
                exePath = fallback;
            }
            InteractiveProcRecordWin rec{};
            rec.pid = pid;
            rec.parentPid = pe.th32ParentProcessID;
            rec.appName = std::move(appName);
            rec.exePath = std::move(exePath);
            rec.lowerPath = normalizeExePathKeyWin(rec.exePath);
            rec.lowerStem = normalizeAppStemLower(!rec.appName.empty() ? rec.appName : rec.exePath);
            out[pid] = std::move(rec);
        } while (Process32NextW(hSnap, &pe));
    }
    CloseHandle(hSnap);
    return out;
}

void expandProtectedFilteredKillTreeWin(
    const std::unordered_map<uint32_t, InteractiveProcRecordWin>& procMap,
    std::set<uint32_t>& killPids) {
    bool added = true;
    while (added) {
        added = false;
        for (const auto& [pid, rec] : procMap) {
            if (killPids.find(pid) != killPids.end()) continue;
            if (rec.parentPid > 4 && killPids.find(rec.parentPid) != killPids.end()) {
                if (!isProtectedFromStageQuitWin(pid, rec.exePath, rec.appName)) {
                    killPids.insert(pid);
                    added = true;
                }
            }
        }
    }
}

void terminateAppAndBackgroundTreeWin(
    const std::set<uint32_t>& initialPids,
    const std::string& canonicalLowerPath) {
    if (initialPids.empty()) return;

    struct WinCollectCtx {
        const std::set<uint32_t>* pids;
        std::vector<HWND> visibleWindows;
        bool anyHung = false;
    } wctx{&initialPids, {}, false};

    EnumWindows(
        [](HWND hwnd, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<WinCollectCtx*>(lp);
            DWORD wPid = 0;
            GetWindowThreadProcessId(hwnd, &wPid);
            if (wPid == 0 || c->pids->find(wPid) == c->pids->end()) {
                return TRUE;
            }
            if (IsWindowVisible(hwnd)) {
                c->visibleWindows.push_back(hwnd);
                if (IsHungAppWindow(hwnd)) {
                    c->anyHung = true;
                }
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&wctx));

    // Phase 1: If the app currently has visible responsive windows, send `WM_CLOSE` and give it up to 200ms
    // to flush state & exit naturally. Close-to-tray apps (`SW_HIDE`) and hung apps proceed to Phase 2.
    if (!wctx.visibleWindows.empty() && !wctx.anyHung) {
        for (HWND w : wctx.visibleWindows) {
            if (IsWindow(w)) {
                PostMessageW(w, WM_CLOSE, 0, 0);
            }
        }
        const uint64_t gracefulDeadline = stageMonotonicMs() + 200;
        while (stageMonotonicMs() < gracefulDeadline) {
            bool anyAlive = false;
            for (uint32_t pid : initialPids) {
                if (isWinProcessAlive(pid)) {
                    anyAlive = true;
                    break;
                }
            }
            if (!anyAlive) {
                return;
            }
            Sleep(20);
        }
    }

    // Phase 2: Re-snapshot interactive processes to catch any children spawned during shutdown,
    // and force-terminate every surviving process in the app & background process tree.
    std::set<uint32_t> finalKillPids = initialPids;
    const auto freshMap = snapshotInteractiveProcessesWin();
    if (!canonicalLowerPath.empty()) {
        for (const auto& [pid, rec] : freshMap) {
            if (rec.lowerPath == canonicalLowerPath &&
                !isProtectedFromStageQuitWin(pid, rec.exePath, rec.appName)) {
                finalKillPids.insert(pid);
            }
        }
    }
    expandProtectedFilteredKillTreeWin(freshMap, finalKillPids);

    std::vector<HANDLE> waitHandles;
    for (uint32_t pid : finalKillPids) {
        HANDLE hProc = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
        if (!hProc) {
            hProc = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
        }
        if (!hProc) continue;
        TerminateProcess(hProc, 1);
        if (waitHandles.size() < MAXIMUM_WAIT_OBJECTS) {
            waitHandles.push_back(hProc);
        } else {
            CloseHandle(hProc);
        }
    }
    if (!waitHandles.empty()) {
        WaitForMultipleObjects(
            static_cast<DWORD>(waitHandles.size()),
            waitHandles.data(),
            TRUE,
            240);
        for (HANDLE h : waitHandles) {
            CloseHandle(h);
        }
    }
}

bool isMultiInstanceShellLauncherStemWin(const std::string& compactStem) {
    return compactStem == "explorer" ||
        compactStem == "fileexplorer" ||
        compactStem == "cmd" ||
        compactStem == "powershell" ||
        compactStem == "pwsh" ||
        compactStem == "conhost" ||
        compactStem == "applicationframehost" ||
        compactStem == "systemsettings";
}

bool isTrayOrNoiseHiddenWindowClassWin(const wchar_t* clsName) {
    if (!clsName || clsName[0] == L'\0') return true;
    if (_wcsicmp(clsName, L"IME") == 0 ||
        _wcsicmp(clsName, L"MSCTFIME UI") == 0 ||
        _wcsicmp(clsName, L"Default IME") == 0 ||
        _wcsicmp(clsName, L"GDI+ Hook Window Class") == 0 ||
        _wcsicmp(clsName, L"crashpad_SessionEndWatcher") == 0 ||
        _wcsicmp(clsName, L"Base_PowerMessageWindow") == 0 ||
        _wcsicmp(clsName, L"PowerNotificationWindow") == 0 ||
        _wcsicmp(clsName, L"tooltips_class32") == 0 ||
        _wcsicmp(clsName, L"SysShadow") == 0 ||
        _wcsicmp(clsName, L"DummyDWMListenerWindow") == 0 ||
        _wcsicmp(clsName, L"Chrome_WidgetWin_0") == 0 ||
        _wcsicmp(clsName, L"Chrome_MessageWindow") == 0 ||
        _wcsicmp(clsName, L"Static") == 0 ||
        _wcsicmp(clsName, L"WorkerW") == 0 ||
        _wcsicmp(clsName, L"Progman") == 0 ||
        _wcsicmp(clsName, L"Shell_TrayWnd") == 0 ||
        _wcsicmp(clsName, L"Shell_SecondaryTrayWnd") == 0 ||
        _wcsicmp(clsName, L"ApplicationFrameWindow") == 0 ||
        _wcsicmp(clsName, L"Windows.UI.Core.CoreWindow") == 0 ||
        _wcsicmp(clsName, L"OrbisStagePrivacyCurtainWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStageMirrorHudWnd") == 0 ||
        _wcsicmp(clsName, L"Tao Thread Event Target") == 0 ||
        _wcsicmp(clsName, L"global_hotkey_app") == 0) {
        return true;
    }
    if (_wcsnicmp(clsName, L"BroadcastListenerWindow", 23) == 0 ||
        _wcsnicmp(clsName, L"NvContainerWindowClass", 22) == 0 ||
        _wcsnicmp(clsName, L".NET-BroadcastEventWindow", 25) == 0 ||
        _wcsnicmp(clsName, L"ATL:", 4) == 0) {
        return true;
    }
    const std::string lower = stageToLowerAscii(stageWideToUtf8(clsName));
    return lower.find("tray_icon") != std::string::npos ||
        lower.find("trayicon") != std::string::npos ||
        lower.find("notifyicon") != std::string::npos ||
        lower.find("statustray") != std::string::npos ||
        lower.find("systray") != std::string::npos ||
        lower.find("sessionend") != std::string::npos ||
        lower.find("powermonitor") != std::string::npos ||
        lower.find("powerdummy") != std::string::npos ||
        lower.find("clipboard") != std::string::npos;
}

std::string queryWindowTitleNonBlockingWin(HWND hwnd, UINT timeoutMs = 50) {
    if (!hwnd || !IsWindow(hwnd)) return {};
    wchar_t buf[256]{};
    DWORD_PTR res = 0;
    if (!SendMessageTimeoutW(
            hwnd,
            WM_GETTEXT,
            255,
            reinterpret_cast<LPARAM>(buf),
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            timeoutMs,
            &res) ||
        res == 0) {
        return {};
    }
    buf[255] = L'\0';
    return stageWideToUtf8(buf);
}

HWND findLiveCandidateWindowForPidsWin(const std::set<uint32_t>& pids) {
    if (pids.empty()) return nullptr;
    struct FindCtx {
        const std::set<uint32_t>* pids;
        HWND bestNormal = nullptr;
        HWND bestMinimized = nullptr;
    } ctx{&pids, nullptr, nullptr};

    EnumWindows(
        [](HWND hwnd, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<FindCtx*>(lp);
            if (!isStandardStageCandidateWindow(hwnd, true)) {
                return TRUE;
            }
            uint32_t wPid = 0;
            std::string wApp;
            std::string wExe;
            if (!resolveEffectiveWindowProcess(hwnd, wPid, wApp, wExe) || wPid == 0) {
                return TRUE;
            }
            if (c->pids->find(wPid) == c->pids->end()) {
                return TRUE;
            }
            if (!IsIconic(hwnd)) {
                c->bestNormal = hwnd;
                return FALSE;
            }
            if (!c->bestMinimized) {
                c->bestMinimized = hwnd;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ctx));

    return ctx.bestNormal ? ctx.bestNormal : ctx.bestMinimized;
}

HWND pollLiveCandidateWindowForPidsWin(const std::set<uint32_t>& pids, uint64_t timeoutMs) {
    const uint64_t deadline = stageMonotonicMs() + timeoutMs;
    while (true) {
        if (HWND found = findLiveCandidateWindowForPidsWin(pids)) {
            return found;
        }
        const uint64_t now = stageMonotonicMs();
        if (now >= deadline) {
            break;
        }
        const DWORD slice = static_cast<DWORD>(std::min<uint64_t>(25, deadline - now));
        Sleep(slice);
    }
    return nullptr;
}

// Wakes an already-running interactive app (including close-to-tray apps such as Electron/NTQQ,
bool isBroadExeContainerDirLowerWin(const std::string& dir) {
    if (dir.size() <= 4) return true;
    if (dir.find(":\\windows\\") != std::string::npos ||
        dir.find("\\windowsapps\\") != std::string::npos) {
        return true;
    }
    const size_t firstSlash = dir.find('\\');
    if (firstSlash != std::string::npos && firstSlash + 1 < dir.size()) {
        const std::string rest = dir.substr(firstSlash + 1);
        if (rest == "program files\\" || rest == "program files (x86)\\" || rest == "users\\") {
            return true;
        }
    }
    return false;
}

std::string deriveSpecificExeInstallDirLowerWin(const std::string& normLowerExePath) {
    const size_t slash = normLowerExePath.find_last_of('\\');
    if (slash == std::string::npos || slash <= 2) return {};
    std::string dir = normLowerExePath.substr(0, slash + 1);
    if (dir.size() > 6 && dir.substr(dir.size() - 5) == "\\bin\\") {
        const std::string candidateParent = dir.substr(0, dir.size() - 4);
        if (!isBroadExeContainerDirLowerWin(candidateParent)) {
            dir = candidateParent;
        }
    }
    return isBroadExeContainerDirLowerWin(dir) ? std::string{} : dir;
}

std::string stripLauncherStemBaseCompactWin(std::string lowerStem) {
    static const char* const kSuf[] = {"-launcher", "_launcher", "launcher", "-app", "_app"};
    for (const char* s : kSuf) {
        const size_t len = std::strlen(s);
        if (lowerStem.size() > len + 2 && lowerStem.substr(lowerStem.size() - len) == s) {
            lowerStem.resize(lowerStem.size() - len);
            break;
        }
    }
    return compactStemKey(lowerStem);
}

// Tauri/GPUI `tray-icon`, Qt, WeChat, and WinForms tray apps) in-place WITHOUT spawning a new `.exe`
// instance, preventing multi-account duplicate login spawns when `open_app` is requested.
HWND tryResolveOrWakeRunningAppWindowWin(
    const StageWindowActionRequest& req,
    const std::string& targetSpec,
    HWND& outPreWakePhysicalFg) {
    outPreWakePhysicalFg = nullptr;

    const bool isUriTarget =
        targetSpec.find(':') != std::string::npos &&
        targetSpec.find('\\') == std::string::npos &&
        targetSpec.find('/') == std::string::npos;
    if (isUriTarget && req.pid <= 4) {
        return nullptr;
    }

    const auto procMap = snapshotInteractiveProcessesWin();
    std::string canonicalLowerPath = normalizeExePathKeyWin(targetSpec);
    const bool isIsolatedLnkTarget =
        canonicalLowerPath.size() >= 4 &&
        canonicalLowerPath.substr(canonicalLowerPath.size() - 4) == ".lnk";
    if (isIsolatedLnkTarget && req.pid <= 4) {
        return nullptr;
    }
    const bool nonExeTargetSpec =
        isIsolatedLnkTarget ||
        (canonicalLowerPath.size() >= 4 &&
         canonicalLowerPath.substr(canonicalLowerPath.size() - 4) == ".url") ||
        canonicalLowerPath.rfind("shell:", 0) == 0 ||
        canonicalLowerPath.find("://") != std::string::npos ||
        isUriTarget;
    if (nonExeTargetSpec) {
        canonicalLowerPath.clear();
    }
    if (req.pid > 4) {
        if (auto it = procMap.find(req.pid); it != procMap.end()) {
            if (canonicalLowerPath.empty()) {
                canonicalLowerPath = it->second.lowerPath;
            }
        }
    }

    const std::string targetStemLower = normalizeAppStemLower(
        !canonicalLowerPath.empty() ? canonicalLowerPath : (!req.appName.empty() ? req.appName : targetSpec));
    const std::string targetCompactStem = compactStemKey(targetStemLower);
    const std::string appNameCompactStem = compactStemKey(normalizeAppStemLower(req.appName));
    if (isMultiInstanceShellLauncherStemWin(targetCompactStem) ||
        isMultiInstanceShellLauncherStemWin(appNameCompactStem)) {
        return nullptr;
    }

    const auto isWakeBlockedProtectedProc = [](uint32_t pid, const std::string& exePath, const std::string& appName) {
        return isProtectedFromStageQuitWin(pid, exePath, appName) &&
            !isOrbisHostGuiExeWin(exePath, appName);
    };

    std::set<uint32_t> matchingPids;
    if (req.pid > 4 && procMap.find(req.pid) != procMap.end()) {
        const auto& rec = procMap.at(req.pid);
        if (!isWakeBlockedProtectedProc(rec.pid, rec.exePath, rec.appName)) {
            matchingPids.insert(req.pid);
        }
    }
    if (!canonicalLowerPath.empty()) {
        for (const auto& [pid, rec] : procMap) {
            if (isWakeBlockedProtectedProc(pid, rec.exePath, rec.appName)) continue;
            if (rec.lowerPath == canonicalLowerPath) {
                matchingPids.insert(pid);
            }
        }
    }
    if (matchingPids.empty() && canonicalLowerPath.empty()) {
        for (const auto& [pid, rec] : procMap) {
            if (isWakeBlockedProtectedProc(pid, rec.exePath, rec.appName)) continue;
            if (msixAumidMatchesExePathWin(targetSpec, rec.lowerPath, rec.pid)) {
                matchingPids.insert(pid);
            }
        }
    }
    if (matchingPids.empty() && (!targetCompactStem.empty() || !appNameCompactStem.empty())) {
        // When `targetSpec` is a concrete `.exe` (e.g. `D:\Blender\blender-launcher.exe` or
        // `D:\Unity\Hub\Editor\2022.3.62f1\Editor\Unity.exe`), confine launcher/stub stem fallback
        // strictly to the same install directory subtree so another version (`6000.7.1f1`) or
        // unrelated sibling app (`Office16\WINWORD.EXE` vs `EXCEL.EXE`) is never cross-matched.
        const std::string requiredDirPrefix = !canonicalLowerPath.empty()
            ? deriveSpecificExeInstallDirLowerWin(canonicalLowerPath)
            : std::string{};
        const bool allowStemFallback = canonicalLowerPath.empty() || !requiredDirPrefix.empty();
        const std::string targetLauncherBase = stripLauncherStemBaseCompactWin(targetStemLower);

        std::string matchedLowerPath;
        if (allowStemFallback) {
            for (const auto& [pid, rec] : procMap) {
                if (isWakeBlockedProtectedProc(pid, rec.exePath, rec.appName)) continue;
                if (!requiredDirPrefix.empty() && rec.lowerPath.rfind(requiredDirPrefix, 0) != 0) {
                    continue;
                }
                const std::string recCompact = compactStemKey(rec.lowerStem);
                const std::string recBase = stripLauncherStemBaseCompactWin(rec.lowerStem);
                const bool stemMatch = !canonicalLowerPath.empty()
                    ? (!recBase.empty() && !targetLauncherBase.empty() && recBase == targetLauncherBase)
                    : (!recCompact.empty() &&
                       (recCompact == targetCompactStem ||
                        (!appNameCompactStem.empty() && recCompact == appNameCompactStem)));
                if (stemMatch && !rec.lowerPath.empty()) {
                    matchedLowerPath = rec.lowerPath;
                    break;
                }
            }
        }
        if (!matchedLowerPath.empty()) {
            for (const auto& [pid, rec] : procMap) {
                if (isWakeBlockedProtectedProc(pid, rec.exePath, rec.appName)) continue;
                if (rec.lowerPath == matchedLowerPath) {
                    matchingPids.insert(pid);
                }
            }
        }
    }

    if (matchingPids.empty()) {
        return nullptr;
    }

    // 1. If a visible or taskbar-minimized window already exists, return it immediately.
    if (HWND existing = findLiveCandidateWindowForPidsWin(matchingPids)) {
        return existing;
    }

    // Capture current physical-monitor foreground window BEFORE waking the tray app so local PC
    // keyboard focus is preserved when the user opens a background app from mobile Stage.
    HWND curFg = GetForegroundWindow();
    if (curFg && IsWindow(curFg)) {
        const HMONITOR fgMon = MonitorFromWindow(curFg, MONITOR_DEFAULTTONULL);
        if (fgMon && !StageDisplayManagerWin::instance().isOurVirtualMonitor(fgMon)) {
            outPreWakePhysicalFg = curFg;
        }
    }

    struct HiddenMainCandidate {
        HWND hwnd = nullptr;
        int64_t score = 0;
        bool hasMinimizeBox = false;
    };

    struct WakeScanCtx {
        const std::set<uint32_t>* pids;
        std::string appNameLower;
        std::string stemLower;
        std::vector<HWND> electronTraySinks;
        std::vector<HWND> rustTraySinks;
        std::vector<HWND> qtTraySinks;
        std::vector<HWND> winFormsTraySinks;
        std::vector<HiddenMainCandidate> hiddenMainWindows;
    } scan{
        &matchingPids,
        stageToLowerAscii(req.appName),
        targetStemLower,
        {},
        {},
        {},
        {},
        {},
    };

    auto classifyTraySink = [&scan](HWND hwnd, const wchar_t* clsName) -> bool {
        if (!clsName || clsName[0] == L'\0') return false;
        if (_wcsicmp(clsName, L"Electron_NotifyIconHostWindow") == 0 ||
            _wcsicmp(clsName, L"Chrome_StatusTrayWindow") == 0) {
            scan.electronTraySinks.push_back(hwnd);
            return true;
        }
        if (_wcsicmp(clsName, L"tray_icon_app") == 0) {
            scan.rustTraySinks.push_back(hwnd);
            return true;
        }
        const std::string lowerCls = stageToLowerAscii(stageWideToUtf8(clsName));
        if (lowerCls.find("qsystemtrayicon") != std::string::npos ||
            lowerCls.find("trayiconmessagewindow") != std::string::npos) {
            scan.qtTraySinks.push_back(hwnd);
            return true;
        }
        if (lowerCls.find("notifyicon") != std::string::npos ||
            lowerCls.find("statustray") != std::string::npos ||
            lowerCls.find("systray") != std::string::npos ||
            lowerCls.find("trayicon") != std::string::npos ||
            lowerCls.find("tray_icon") != std::string::npos) {
            scan.winFormsTraySinks.push_back(hwnd);
            return true;
        }
        return false;
    };

    EnumWindows(
        [](HWND hwnd, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<WakeScanCtx*>(lp);
            DWORD wPid = 0;
            GetWindowThreadProcessId(hwnd, &wPid);
            if (wPid == 0 || c->pids->find(wPid) == c->pids->end()) {
                return TRUE;
            }
            wchar_t clsName[128]{};
            GetClassNameW(hwnd, clsName, 127);

            if (_wcsicmp(clsName, L"Electron_NotifyIconHostWindow") == 0 ||
                _wcsicmp(clsName, L"Chrome_StatusTrayWindow") == 0) {
                c->electronTraySinks.push_back(hwnd);
                return TRUE;
            }
            if (_wcsicmp(clsName, L"tray_icon_app") == 0) {
                c->rustTraySinks.push_back(hwnd);
                return TRUE;
            }
            const std::string lowerCls = stageToLowerAscii(stageWideToUtf8(clsName));
            if (lowerCls.find("qsystemtrayicon") != std::string::npos ||
                lowerCls.find("trayiconmessagewindow") != std::string::npos) {
                c->qtTraySinks.push_back(hwnd);
                return TRUE;
            }
            if (lowerCls.find("notifyicon") != std::string::npos ||
                lowerCls.find("statustray") != std::string::npos ||
                lowerCls.find("systray") != std::string::npos ||
                lowerCls.find("trayicon") != std::string::npos ||
                lowerCls.find("tray_icon") != std::string::npos) {
                c->winFormsTraySinks.push_back(hwnd);
                return TRUE;
            }

            if (IsWindowVisible(hwnd) || isTrayOrNoiseHiddenWindowClassWin(clsName)) {
                return TRUE;
            }
            const LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
            if ((style & WS_CHILD) != 0) {
                return TRUE;
            }
            if (GetWindow(hwnd, GW_OWNER) != nullptr) {
                return TRUE;
            }
            const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if ((exStyle & WS_EX_TOOLWINDOW) != 0 && (exStyle & WS_EX_APPWINDOW) == 0) {
                return TRUE;
            }
            if ((exStyle & WS_EX_NOACTIVATE) != 0 && (exStyle & WS_EX_APPWINDOW) == 0) {
                return TRUE;
            }
            const StageRect rc = getWindowRawRectPhys(hwnd);
            if (rc.width < 200 || rc.height < 140) {
                return TRUE;
            }
            const std::string title = queryWindowTitleNonBlockingWin(hwnd, 50);
            if (title.empty()) {
                return TRUE;
            }

            const std::string lowerTitle = stageToLowerAscii(title);
            const bool hasMinBox = ((style & (WS_MINIMIZEBOX | WS_MAXIMIZEBOX)) != 0);
            int64_t score = static_cast<int64_t>(std::min(rc.width, 4096)) *
                static_cast<int64_t>(std::min(rc.height, 4096)) / 16;
            if (hasMinBox) {
                score += 500000;
            }
            if ((!c->appNameLower.empty() && lowerTitle.find(c->appNameLower) != std::string::npos) ||
                (!c->stemLower.empty() && lowerTitle.find(c->stemLower) != std::string::npos)) {
                score += 1000000;
            }
            c->hiddenMainWindows.push_back(HiddenMainCandidate{hwnd, score, hasMinBox});
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&scan));

    for (HWND msgWnd = FindWindowExW(HWND_MESSAGE, nullptr, nullptr, nullptr);
         msgWnd != nullptr;
         msgWnd = FindWindowExW(HWND_MESSAGE, msgWnd, nullptr, nullptr)) {
        DWORD wPid = 0;
        GetWindowThreadProcessId(msgWnd, &wPid);
        if (wPid == 0 || matchingPids.find(wPid) == matchingPids.end()) continue;
        wchar_t clsName[128]{};
        GetClassNameW(msgWnd, clsName, 127);
        classifyTraySink(msgWnd, clsName);
    }

    // 2A. Trigger registered System-Tray icon left-click callbacks asynchronously (`PostMessageW`)
    // so multi-window Electron/Chromium (NTQQ, Discord, Feishu, VS Code), Tauri/GPUI (`tray-icon`),
    // Qt, and WinForms apps invoke their own tray-activate handler and reveal the true main window.
    bool postedNonElectronTray = false;
    for (HWND h : scan.rustTraySinks) {
        if (!IsWindow(h)) continue;
        // `tray-icon` crate uses `WM_USER_TRAYICON = 6002` (legacy `uVersion = 0`, `lParam = WM_LBUTTON*`)
        PostMessageW(h, 6002, 0, WM_LBUTTONDOWN);
        PostMessageW(h, 6002, 0, WM_LBUTTONUP);
        PostMessageW(h, WM_USER + 1, 0, WM_LBUTTONDOWN);
        PostMessageW(h, WM_USER + 1, 0, WM_LBUTTONUP);
        postedNonElectronTray = true;
    }
    bool postedQtTray = false;
    for (HWND h : scan.qtTraySinks) {
        if (!IsWindow(h)) continue;
        // Qt 5/6 `QWindowsTrayIcon` (`MYWM_NOTIFYICON = WM_APP + 101`, `q_uNOTIFYICONID = 0`,
        // `NOTIFYICON_VERSION_4`: `HIWORD(lParam) == 0`, `LOWORD(lParam) == NIN_SELECT`).
        // Post a single trigger event so toggle-style Qt tray apps never double-toggle back to hidden.
        PostMessageW(h, WM_APP + 101, 0, 0x0400); // NIN_SELECT
        postedQtTray = true;
    }
    for (HWND h : scan.winFormsTraySinks) {
        if (!IsWindow(h)) continue;
        for (WPARAM id = 0; id <= 2; ++id) {
            PostMessageW(h, WM_USER + 1024, id, WM_LBUTTONDOWN);
            PostMessageW(h, WM_USER + 1024, id, WM_LBUTTONUP);
        }
        postedNonElectronTray = true;
    }

    if (!scan.electronTraySinks.empty()) {
        // Electron/Chromium `NotifyIconHost` uses `kNotifyIconMessage = WM_APP + 1` (`0x8001`) with
        // monotonically incrementing `icon_id` starting at `kBaseIconId = 2` (re-created on re-login).
        // Probe in bounded batches so the active icon wakes immediately without over-messaging.
        const std::pair<UINT, UINT> kElectronIconBatches[] = {
            {1, 4},
            {5, 12},
            {13, 24},
        };
        for (const auto& [firstId, lastId] : kElectronIconBatches) {
            for (HWND h : scan.electronTraySinks) {
                if (!IsWindow(h)) continue;
                for (UINT id = firstId; id <= lastId; ++id) {
                    PostMessageW(h, WM_APP + 1, static_cast<WPARAM>(id), WM_LBUTTONDOWN);
                    PostMessageW(h, WM_APP + 1, static_cast<WPARAM>(id), WM_LBUTTONUP);
                }
            }
            if (HWND woken = pollLiveCandidateWindowForPidsWin(matchingPids, 180)) {
                return woken;
            }
        }
    } else if (postedQtTray) {
        // Cold QML/Qt Quick window reconstruction (e.g. unloaded `OrbisHost.exe`) can take ~300-800ms;
        // `pollLiveCandidateWindowForPidsWin` polls every 25ms and returns as soon as the HWND appears.
        if (HWND woken = pollLiveCandidateWindowForPidsWin(matchingPids, 900)) {
            return woken;
        }
        for (HWND h : scan.qtTraySinks) {
            if (!IsWindow(h)) continue;
            PostMessageW(h, WM_USER + 101, 0, WM_LBUTTONUP);
        }
        if (HWND woken = pollLiveCandidateWindowForPidsWin(matchingPids, 300)) {
            return woken;
        }
    } else if (postedNonElectronTray) {
        if (HWND woken = pollLiveCandidateWindowForPidsWin(matchingPids, 350)) {
            return woken;
        }
    }

    // 2B. Direct non-blocking hidden main-window unhide (`ShowWindowAsync(SW_RESTORE)`) for apps
    // that hide their main window (`SW_HIDE`) without an Electron multi-window pool ambiguity
    // (e.g., Qt `Qt*QWindowIcon`, WeChat `WeChatMainWndForPC`, GPUI `Zed::Window`, native Win32/MFC).
    if (!scan.hiddenMainWindows.empty()) {
        std::sort(
            scan.hiddenMainWindows.begin(),
            scan.hiddenMainWindows.end(),
            [](const HiddenMainCandidate& a, const HiddenMainCandidate& b) {
                return a.score > b.score;
            });
        const HiddenMainCandidate& best = scan.hiddenMainWindows.front();
        const bool ambiguousElectronPool =
            !scan.electronTraySinks.empty() &&
            scan.hiddenMainWindows.size() > 1 &&
            !best.hasMinimizeBox;
        if (!ambiguousElectronPool && best.hwnd && IsWindow(best.hwnd)) {
            ShowWindowAsync(best.hwnd, SW_RESTORE);
            if (HWND woken = pollLiveCandidateWindowForPidsWin(matchingPids, 300)) {
                return woken;
            }
        }
    }

    return nullptr;
}

} // namespace

StageCoordinatorWin& StageCoordinatorWin::instance() {
    static StageCoordinatorWin inst;
    return inst;
}

void StageCoordinatorWin::attachBridge(StageHostBridge bridge) {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    st.bridge = std::move(bridge);
}

const StageHostBridge& StageCoordinatorWin::bridge() const {
    return coordState().bridge;
}

bool StageCoordinatorWin::isStageActive() const {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    return st.active && st.display.active;
}

bool StageCoordinatorWin::isInternalRestoreInProgress() const {
    return gInternalRestoreDepth.load(std::memory_order_acquire) > 0;
}

std::optional<StageRect> StageCoordinatorWin::activePhysicalShownArea() const {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    if (!st.active || !st.physShownArea.valid()) return std::nullopt;
    return st.physShownArea;
}

StageDisplaySnapshot StageCoordinatorWin::activeDisplay() const {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    return st.display;
}

HWND StageCoordinatorWin::activePrimaryHwnd() const {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    return st.primaryHwnd;
}

uint32_t StageCoordinatorWin::activePrimaryPid() const {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    return st.primaryPid;
}

HWND StageCoordinatorWin::activeSecondaryHwnd() const {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    return st.secondaryHwnd;
}

uint32_t StageCoordinatorWin::activeSecondaryPid() const {
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    return st.secondaryPid;
}

void StageCoordinatorWin::noteRemoteInteraction() {
    coordState().lastRemoteInteractionMs.store(stageMonotonicMs(), std::memory_order_relaxed);
}

void StageCoordinatorWin::ensureStageTargetActiveFast(POINT physPt) {
    HWND primary = nullptr;
    HWND secondary = nullptr;
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        primary = st.primaryHwnd;
        secondary = st.secondaryHwnd;
    }
    HWND toActivate = primary;
    if (secondary && IsWindow(secondary)) {
        const StageRect secVis = getWindowVisibleBoundsPhys(secondary);
        if (secVis.valid() && physPt.y >= secVis.y) {
            toActivate = secondary;
        }
    }
    if (toActivate) {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (st.active && (toActivate == st.primaryHwnd || toActivate == st.secondaryHwnd)) {
            st.lastActivePaneHwnd = toActivate;
        }
    }
    if (!toActivate || !IsWindow(toActivate)) return;
    HWND fg = GetForegroundWindow();
    if (fg == toActivate) return;
    // Allow clicks into owned modal dialogs/popups/context menus or windows on our virtual monitor,
    // without accidentally treating a sibling document window on physical DISPLAY1 as active!
    if (fg && IsWindow(fg)) {
        HWND rootOwner = GetAncestor(fg, GA_ROOTOWNER);
        if (rootOwner == toActivate) {
            return;
        }
        HMONITOR fgMon = MonitorFromWindow(fg, MONITOR_DEFAULTTONULL);
        if (fgMon && StageDisplayManagerWin::instance().isOurVirtualMonitor(fgMon)) {
            return;
        }
        DWORD fgPid = 0, targetPid = 0;
        GetWindowThreadProcessId(fg, &fgPid);
        GetWindowThreadProcessId(toActivate, &targetPid);
        if (fgPid != 0 && fgPid == targetPid && !isStandardStageCandidateWindow(fg, false)) {
            return;
        }
    }
    unlockForegroundAndActivate(toActivate);
}

void StageCoordinatorWin::ensureStageKeyboardTargetActiveFast() {
    HWND primary = nullptr;
    uint32_t primaryPid = 0;
    HWND secondary = nullptr;
    uint32_t secondaryPid = 0;
    HWND preferred = nullptr;
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        primary = st.primaryHwnd;
        primaryPid = st.primaryPid;
        secondary = st.secondaryHwnd;
        secondaryPid = st.secondaryPid;
        preferred = (st.lastActivePaneHwnd &&
                     (st.lastActivePaneHwnd == st.primaryHwnd || st.lastActivePaneHwnd == st.secondaryHwnd))
            ? st.lastActivePaneHwnd
            : st.primaryHwnd;
    }
    if (!preferred || !IsWindow(preferred)) {
        preferred = (primary && IsWindow(primary)) ? primary : secondary;
    }
    if (!preferred || !IsWindow(preferred)) return;

    HWND fg = GetForegroundWindow();
    if (fg && IsWindow(fg)) {
        if (fg == primary || fg == secondary) {
            if (IsWindowEnabled(fg)) return;
            // Disabled because a modal dialog (e.g. Ctrl+O File Open) is open — fall through to activate GW_ENABLEDPOPUP!
        } else {
            HWND rootOwner = GetAncestor(fg, GA_ROOTOWNER);
            if (rootOwner && (rootOwner == primary || rootOwner == secondary)) {
                return;
            }
            HMONITOR fgMon = MonitorFromWindow(fg, MONITOR_DEFAULTTONULL);
            if (fgMon && StageDisplayManagerWin::instance().isOurVirtualMonitor(fgMon)) {
                return;
            }
            DWORD fgPid = 0;
            GetWindowThreadProcessId(fg, &fgPid);
            if (fgPid != 0 &&
                (fgPid == primaryPid || (secondaryPid != 0 && fgPid == secondaryPid)) &&
                !isStandardStageCandidateWindow(fg, false)) {
                return;
            }
        }
    }
    unlockForegroundAndActivate(preferred);
}

StageConfigureResponse StageCoordinatorWin::configure(const StageConfigureRequest& req) {
    StageLifecycleLockGuard lifeLock;
    auto& st = coordState();

    StageConfigureResponse resp{};
    if (req.stageMode == "desktop") {
        bool hadStageToTearDown = false;
        PendingTeardownWork td;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            hadStageToTearDown = st.active || !st.savedPlacements.empty() || st.display.active;
            if (hadStageToTearDown) {
                td = detachTeardownStateLocked(st);
            }
        }
        if (hadStageToTearDown || StageDisplayManagerWin::instance().currentSnapshot().active) {
            executeTeardownUnlocked(td, /*teardownPrivacyCover=*/!req.privacyCover);
        } else if (!req.privacyCover) {
            StagePrivacyCoverManagerWin::instance().teardown();
        }
        bool liveCoverActive = false;
        if (req.privacyCover) {
            StagePrivacyCoverManagerWin::instance().setEnabled(true);
            liveCoverActive = StagePrivacyCoverManagerWin::instance().isActive();
        }
        {
            std::lock_guard<std::mutex> lock(st.mu);
            st.privacyCoverActive = liveCoverActive;
        }
        resp.ok = true;
        resp.mode = "desktop";
        resp.backend = "desktop";
        resp.privacyCoverActive = liveCoverActive;
        return resp;
    }

    recallWorkerState().shuttingDown.store(false, std::memory_order_release);
    StageViewport vp{};
    int targetFps = 120;
    int prevMinLogicalW = 0;
    bool hadActiveStageBefore = false;
    HWND existingPrimary = nullptr;
    uint32_t existingPrimaryPid = 0;
    std::string existingPrimaryApp;
    std::string existingPrimaryBundle;
    HWND existingSecondary = nullptr;
    uint32_t existingSecondaryPid = 0;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (req.viewportPoints.has_value()) {
            if (std::abs(req.viewportPoints->width - st.viewport.width) > 1.0 ||
                std::abs(req.viewportPoints->height - st.viewport.height) > 1.0) {
                st.sessionMinLogicalWidth = 0;
            }
            st.viewport = *req.viewportPoints;
        }
        if (req.targetFps > 0) {
            st.targetFps = std::clamp(req.targetFps, 30, 120);
        }
        vp = st.viewport;
        targetFps = st.targetFps;
        prevMinLogicalW = st.sessionMinLogicalWidth;
        hadActiveStageBefore = st.active && st.display.active;
        existingPrimary = st.active ? st.primaryHwnd : nullptr;
        existingPrimaryPid = st.active ? st.primaryPid : 0;
        existingPrimaryApp = st.active ? st.primaryAppName : std::string{};
        existingPrimaryBundle = st.active ? st.primaryBundleId : std::string{};
        existingSecondary = st.active ? st.secondaryHwnd : nullptr;
        existingSecondaryPid = st.active ? st.secondaryPid : 0;
    }

    std::string staleRequestedWindowId;
    if (req.targetWindowId.has_value() && !req.targetWindowId->empty()) {
        const HWND parsedReq = parseStageHwnd(*req.targetWindowId);
        if (!parsedReq || !IsWindow(parsedReq)) {
            staleRequestedWindowId = *req.targetWindowId;
        }
    }

    HWND candidate = existingPrimary;
    if (req.targetWindowId.has_value() || req.targetPid > 0 || !candidate || !IsWindow(candidate)) {
        candidate = pickInitialStageWindow(
            req.targetWindowId,
            req.targetPid,
            existingPrimary,
            existingPrimaryPid,
            existingSecondary,
            existingSecondaryPid);
    }

    HWND promotedModalOwner = nullptr;
    uint32_t promotedOwnerPid = 0;
    std::string promotedOwnerApp;
    std::string promotedOwnerBundle;
    if (HWND blockingModal = resolveBlockingOwnedModalPopupWin(candidate)) {
        promotedModalOwner = candidate;
        resolveEffectiveWindowProcess(promotedModalOwner, promotedOwnerPid, promotedOwnerApp, promotedOwnerBundle);
        promotedOwnerBundle = resolveCanonicalProcessBundleIdWin(promotedOwnerPid, promotedOwnerBundle);
        candidate = blockingModal;
    }

    int candReqLogicalW = 0;
    uint32_t candPid = 0;
    std::string candAppName;
    std::string candBundleId;
    if (candidate && IsWindow(candidate)) {
        candReqLogicalW = queryWindowRequiredMinLogicalWidth(candidate, vp);
        resolveEffectiveWindowProcess(candidate, candPid, candAppName, candBundleId);
        candBundleId = resolveCanonicalProcessBundleIdWin(candPid, candBundleId);
    }

    std::optional<SavedWinPlacementRecord> savedRec;
    int minLogicalWidthHint = std::max(prevMinLogicalW, candReqLogicalW);
    if (candidate && IsWindow(candidate)) {
        std::lock_guard<std::mutex> lock(st.mu);
        if (promotedModalOwner && IsWindow(promotedModalOwner)) {
            recordBeforeStagedLocked(st, promotedModalOwner);
        }
        savedRec = recordBeforeStagedLocked(st, candidate);
        st.sessionMinLogicalWidth = std::max(st.sessionMinLogicalWidth, candReqLogicalW);
        minLogicalWidthHint = st.sessionMinLogicalWidth;
    }

    StageDisplaySnapshot dispSnap{};
    std::string dispErr;
    if (!StageDisplayManagerWin::instance().ensureDisplay(
            vp,
            targetFps,
            minLogicalWidthHint,
            dispSnap,
            dispErr)) {
        PendingTeardownWork td;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            td = detachTeardownStateLocked(st);
        }
        executeTeardownUnlocked(td);
        resp.ok = false;
        resp.mode = "desktop";
        resp.backend = "desktop";
        resp.error = dispErr.empty() ? "win_idd_display_failed" : dispErr;
        return resp;
    }

    std::vector<SavedWinPlacementRecord> evicted;
    HWND activePrimaryForRestore = nullptr;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        st.active = true;
        st.display = dispSnap;
        const bool isPassiveSameTargetConfigure =
            hadActiveStageBefore &&
            candidate != nullptr &&
            candidate == existingPrimary &&
            promotedModalOwner == nullptr;
        if (!isPassiveSameTargetConfigure) {
            st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 1200;
        }

        if (req.targetWindowId.has_value() || req.targetPid > 0 || candidate != existingPrimary || promotedModalOwner != nullptr) {
            reconcileModalParentStackOnTargetSwitchLocked(
                st,
                existingPrimary,
                existingPrimaryPid,
                existingPrimaryApp,
                existingPrimaryBundle,
                prevMinLogicalW,
                candidate,
                promotedModalOwner,
                promotedOwnerPid,
                promotedOwnerApp,
                promotedOwnerBundle);
        }

        if (candidate && IsWindow(candidate)) {
            if (candidate == st.secondaryHwnd ||
                (promotedModalOwner != nullptr && promotedModalOwner == st.secondaryHwnd)) {
                st.secondaryHwnd = nullptr;
                st.secondaryPid = 0;
                st.secondaryAppName.clear();
                st.splitRatio = 0.5;
            }
            st.primaryHwnd = candidate;
            st.lastActivePaneHwnd = candidate;
            st.primaryPid = candPid;
            st.primaryAppName = candAppName;
            st.primaryBundleId = candBundleId;
        } else {
            st.primaryHwnd = nullptr;
            st.lastActivePaneHwnd = nullptr;
            st.primaryPid = 0;
            st.primaryAppName.clear();
            st.primaryBundleId.clear();
            st.primaryIsModalDialog = false;
        }
        activePrimaryForRestore = st.primaryHwnd;
        evicted = detachNonActiveStagedWindowsLocked(st);
    }

    auto restoredIds = restoreEvictedWindowsNow(evicted, activePrimaryForRestore);
    if (!staleRequestedWindowId.empty() &&
        std::find(restoredIds.begin(), restoredIds.end(), staleRequestedWindowId) == restoredIds.end()) {
        restoredIds.push_back(staleRequestedWindowId);
    }
    PendingSubsystemSync unusedLayoutSync{};
    runLayoutAndPrepareSyncUnderLifecycleLock(unusedLayoutSync);
    StagePrivacyCoverManagerWin::instance().setEnabled(req.privacyCover);
    bool liveCoverActive = false;

    PendingSubsystemSync sync{};
    {
        std::lock_guard<std::mutex> lock(st.mu);
        liveCoverActive = req.privacyCover && StagePrivacyCoverManagerWin::instance().isActive();
        st.privacyCoverActive = liveCoverActive;
        sync = prepareSubsystemSyncLocked(st);

        resp.ok = true;
        resp.mode = "stage";
        resp.backend = "win_idd_virtual_display";
        resp.displayId = st.display.displayId;
        resp.activeWindowId = formatStageHwnd(st.primaryHwnd);
        resp.activePid = st.primaryPid;
        resp.activeAppName = st.primaryAppName;
        resp.activeBundleId = st.primaryBundleId;
        if (st.secondaryHwnd && IsWindow(st.secondaryHwnd)) {
            resp.secondaryWindowId = formatStageHwnd(st.secondaryHwnd);
            resp.secondaryPid = st.secondaryPid;
            resp.secondaryAppName = st.secondaryAppName;
            resp.splitRatio = st.splitRatio;
        } else {
            resp.secondaryWindowId = std::string{};
        }
        resp.dpiScalePercent = st.display.dpiScalePercent;
        resp.refreshRate = st.display.refreshHz;
        resp.shownArea = st.physShownArea;
    }
    resp.activeDocumentPath = resolveWindowDocumentPathWin(sync.primaryHwnd);
    resp.nativeTouch = StageInputManagerWin::instance().isNativeTouchAvailable();
    resp.privacyCoverActive = liveCoverActive;
    resp.restoredWindowIds = restoredIds;
    if (savedRec.has_value()) {
        resp.originalFrame = savedRec->rawRect;
        resp.wasMinimized = savedRec->wasMinimized;
        resp.wasFullScreen = savedRec->wasZoomed;
    }
    applySubsystemSyncUnlocked(sync);
    return resp;
}

StageWindowActionResponse StageCoordinatorWin::windowAction(const StageWindowActionRequest& req) {
    StageLifecycleLockGuard lifeLock;
    auto& st = coordState();

    StageWindowActionResponse resp{};
    resp.action = req.action;

    if (req.action == "restore") {
        HWND hwnd = parseStageHwnd(req.windowId);
        if (hwnd) {
            SavedWinPlacementRecord recToRestore{};
            bool wasActivePrimary = false;
            bool wasActiveSecondary = false;
            bool stageStillActive = false;
            bool hasModalParentToRestore = false;
            ModalParentRecord modalParent{};
            StageHostBridge br{};
            {
                std::lock_guard<std::mutex> lock(st.mu);
                br = st.bridge;
                const uintptr_t key = reinterpret_cast<uintptr_t>(hwnd);
                st.evictedAdoptCooldownUntilMs[key] = stageMonotonicMs() + 1500;
                if (auto it = st.savedPlacements.find(key); it != st.savedPlacements.end()) {
                    recToRestore = it->second;
                    st.savedPlacements.erase(it);
                } else {
                    recToRestore.hwnd = hwnd;
                    recToRestore.rawRect = req.originalFrame.value_or(StageRect{100, 100, 1100, 760});
                }
                stageStillActive = st.active;
                if (hwnd == st.secondaryHwnd) {
                    wasActiveSecondary = true;
                    st.secondaryHwnd = nullptr;
                    st.secondaryPid = 0;
                    st.secondaryAppName.clear();
                    st.splitRatio = 0.5;
                    if (st.lastActivePaneHwnd == hwnd) {
                        st.lastActivePaneHwnd = st.primaryHwnd;
                    }
                } else if (hwnd == st.primaryHwnd) {
                    wasActivePrimary = true;
                    if (stageStillActive && popLiveModalParentLocked(st, hwnd, modalParent)) {
                        hasModalParentToRestore = true;
                    }
                }
            }
            restoreSavedWindowRecord(recToRestore, req.originalFrame, req.wasMinimized, req.wasFullScreen);
            if (stageStillActive && (wasActivePrimary || wasActiveSecondary)) {
                PendingSubsystemSync restoreSync{};
                StageEventPayload modalEv{};
                if (hasModalParentToRestore) {
                    restoreModalParentAsPrimaryUnderLifecycleLock(modalParent, modalEv, restoreSync);
                    applySubsystemSyncUnlocked(restoreSync);
                    if (br.emitStageEvent) {
                        br.emitStageEvent(modalEv);
                    }
                } else {
                    if (wasActivePrimary) {
                        promoteSecondaryOrClearPrimaryUnderLifecycleLock();
                    }
                    runLayoutAndPrepareSyncUnderLifecycleLock(restoreSync);
                    applySubsystemSyncUnlocked(restoreSync);
                }
            }
        }
        resp.ok = true;
        resp.windowId = req.windowId;
        return resp;
    }

    if (req.action == "close") {
        HWND target = nullptr;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            target = !req.windowId.empty() ? parseStageHwnd(req.windowId) : st.primaryHwnd;
        }
        if (!target || !IsWindow(target)) {
            resp.ok = false;
            resp.error = "window_not_found";
            return resp;
        }
        uint32_t pid = 0;
        std::string dummyApp;
        std::string dummyExe;
        resolveEffectiveWindowProcess(target, pid, dummyApp, dummyExe);
        StageInputManagerWin::instance().releaseHeldKeyboardForWindow(target);

        bool wasPrimary = false;
        bool wasSecondary = false;
        bool stageActive = false;
        bool hasModalParentToRestore = false;
        ModalParentRecord modalParent{};
        StageHostBridge br{};
        {
            std::lock_guard<std::mutex> lock(st.mu);
            br = st.bridge;
            st.savedPlacements.erase(reinterpret_cast<uintptr_t>(target));
            stageActive = st.active;
            if (target == st.secondaryHwnd) {
                wasSecondary = true;
                st.secondaryHwnd = nullptr;
                st.secondaryPid = 0;
                st.secondaryAppName.clear();
                st.splitRatio = 0.5;
                if (st.lastActivePaneHwnd == target) {
                    st.lastActivePaneHwnd = st.primaryHwnd;
                }
            } else if (target == st.primaryHwnd) {
                wasPrimary = true;
                if (stageActive && popLiveModalParentLocked(st, target, modalParent)) {
                    hasModalParentToRestore = true;
                }
            }
        }

        PendingSubsystemSync closeSync{};
        StageEventPayload modalEv{};
        if (stageActive && wasSecondary) {
            runLayoutAndPrepareSyncUnderLifecycleLock(closeSync);
            applySubsystemSyncUnlocked(closeSync);
        } else if (stageActive && wasPrimary) {
            if (hasModalParentToRestore) {
                restoreModalParentAsPrimaryUnderLifecycleLock(modalParent, modalEv, closeSync);
                applySubsystemSyncUnlocked(closeSync);
                if (br.emitStageEvent) {
                    br.emitStageEvent(modalEv);
                }
            } else {
                const bool promoted = promoteSecondaryOrClearPrimaryUnderLifecycleLock();
                if (promoted) {
                    runLayoutAndPrepareSyncUnderLifecycleLock(closeSync);
                } else {
                    std::lock_guard<std::mutex> lock(st.mu);
                    closeSync = prepareSubsystemSyncLocked(st);
                }
                applySubsystemSyncUnlocked(closeSync);
            }
        }
        PostMessageW(target, WM_CLOSE, 0, 0);
        resp.ok = true;
        resp.windowId = formatStageHwnd(target);
        resp.pid = pid;
        return resp;
    }

    if (req.action == "quit_app") {
        const bool hasExplicitTarget =
            !req.windowId.empty() ||
            req.pid > 0 ||
            !req.bundleId.empty() ||
            !req.appId.empty() ||
            !req.appName.empty();

        HWND targetHwnd = nullptr;
        uint32_t fallbackPrimaryPid = 0;
        std::string fallbackPrimaryBundle;
        std::string fallbackPrimaryApp;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            targetHwnd = !req.windowId.empty()
                ? parseStageHwnd(req.windowId)
                : (!hasExplicitTarget ? st.primaryHwnd : nullptr);
            if (!hasExplicitTarget) {
                fallbackPrimaryPid = st.primaryPid;
                fallbackPrimaryBundle = st.primaryBundleId;
                fallbackPrimaryApp = st.primaryAppName;
            }
        }

        uint32_t targetPid = req.pid;
        std::string resolvedAppName = req.appName;
        std::string resolvedExePath = !req.bundleId.empty() ? req.bundleId : req.appId;

        if (targetHwnd && IsWindow(targetHwnd)) {
            uint32_t wndPid = 0;
            std::string wndApp;
            std::string wndExe;
            if (resolveEffectiveWindowProcess(targetHwnd, wndPid, wndApp, wndExe) && wndPid > 0) {
                targetPid = wndPid;
                if (resolvedAppName.empty()) resolvedAppName = wndApp;
                if (resolvedExePath.empty()) resolvedExePath = wndExe;
            }
        }
        if (targetPid == 0 && !hasExplicitTarget) {
            targetPid = fallbackPrimaryPid;
        }
        if (resolvedExePath.empty() && !hasExplicitTarget) {
            resolvedExePath = fallbackPrimaryBundle;
        }
        if (resolvedAppName.empty() && !hasExplicitTarget) {
            resolvedAppName = fallbackPrimaryApp;
        }
        if (targetPid > 0 && resolvedExePath.empty()) {
            std::string pApp;
            std::string pExe;
            if (extractProcessAppNameAndPath(targetPid, pApp, pExe)) {
                if (resolvedAppName.empty()) resolvedAppName = pApp;
                resolvedExePath = pExe;
            }
        }

        if (targetPid == 0 && resolvedExePath.empty() && resolvedAppName.empty()) {
            resp.ok = false;
            resp.error = "quit_app_requires_target";
            return resp;
        }

        if (isProtectedFromStageQuitWin(targetPid, resolvedExePath, resolvedAppName)) {
            resp.ok = false;
            resp.error = "protected_system_app";
            return resp;
        }

        const std::string origResolvedSpec = resolvedExePath;
        const std::string origLowerSpec = normalizeExePathKeyWin(origResolvedSpec);
        std::string targetMsixSpec;
        if (origLowerSpec.rfind("shell:appsfolder\\", 0) == 0 || origLowerSpec == "ms-settings:") {
            targetMsixSpec = origResolvedSpec;
        } else if (targetPid > 4) {
            const std::string pidBundle = resolveCanonicalProcessBundleIdWin(targetPid, "");
            if (!pidBundle.empty()) {
                targetMsixSpec = pidBundle;
            }
        }

        const auto procMap = snapshotInteractiveProcessesWin();
        std::string canonicalLowerPath = normalizeExePathKeyWin(resolvedExePath);
        if (!targetMsixSpec.empty() ||
            (canonicalLowerPath.size() >= 4 &&
             (canonicalLowerPath.substr(canonicalLowerPath.size() - 4) == ".lnk" ||
              canonicalLowerPath.substr(canonicalLowerPath.size() - 4) == ".url")) ||
            canonicalLowerPath.rfind("shell:", 0) == 0 ||
            canonicalLowerPath.find("://") != std::string::npos) {
            canonicalLowerPath.clear();
        }
        if (targetPid > 0) {
            if (auto it = procMap.find(targetPid); it != procMap.end()) {
                if (isProtectedFromStageQuitWin(it->second.pid, it->second.exePath, it->second.appName)) {
                    resp.ok = false;
                    resp.error = "protected_system_app";
                    return resp;
                }
                if (targetMsixSpec.empty()) {
                    canonicalLowerPath = it->second.lowerPath;
                    resolvedExePath = it->second.exePath;
                } else {
                    resolvedExePath = targetMsixSpec;
                }
                if (resolvedAppName.empty()) {
                    resolvedAppName = it->second.appName;
                }
            }
        }

        const std::string targetStemLower = normalizeAppStemLower(
            !canonicalLowerPath.empty() ? canonicalLowerPath : (!resolvedAppName.empty() ? resolvedAppName : origResolvedSpec));
        const std::string targetCompactStem = compactStemKey(targetStemLower);
        const std::string targetLauncherBase = stripLauncherStemBaseCompactWin(targetStemLower);
        const std::string appNameCompactStem = compactStemKey(normalizeAppStemLower(resolvedAppName));
        const std::string requiredQuitDirPrefix = !canonicalLowerPath.empty()
            ? deriveSpecificExeInstallDirLowerWin(canonicalLowerPath)
            : std::string{};

        std::set<uint32_t> killPids;
        if (targetPid > 4 && isWinProcessAlive(targetPid)) {
            if (targetMsixSpec.empty() || msixAumidMatchesExePathWin(targetMsixSpec, "", targetPid)) {
                killPids.insert(targetPid);
            }
        }
        for (const auto& [pid, rec] : procMap) {
            if (isProtectedFromStageQuitWin(pid, rec.exePath, rec.appName)) continue;
            if (!targetMsixSpec.empty()) {
                if (msixAumidMatchesExePathWin(targetMsixSpec, rec.lowerPath, rec.pid)) {
                    killPids.insert(pid);
                    if (targetPid == 0) targetPid = pid;
                }
            } else if (!canonicalLowerPath.empty() && rec.lowerPath == canonicalLowerPath) {
                killPids.insert(pid);
                if (targetPid == 0) targetPid = pid;
            }
        }
        if (killPids.empty() && targetMsixSpec.empty()) {
            const bool allowQuitStemFallback = canonicalLowerPath.empty() || !requiredQuitDirPrefix.empty();
            if (allowQuitStemFallback) {
                for (const auto& [pid, rec] : procMap) {
                    if (isProtectedFromStageQuitWin(pid, rec.exePath, rec.appName)) continue;
                    if (!requiredQuitDirPrefix.empty() && rec.lowerPath.rfind(requiredQuitDirPrefix, 0) != 0) {
                        continue;
                    }
                    const std::string recCompact = compactStemKey(rec.lowerStem);
                    const std::string recBase = stripLauncherStemBaseCompactWin(rec.lowerStem);
                    const bool stemMatch = !canonicalLowerPath.empty()
                        ? (!recBase.empty() && !targetLauncherBase.empty() && recBase == targetLauncherBase)
                        : ((!targetCompactStem.empty() && recCompact == targetCompactStem) ||
                           (!appNameCompactStem.empty() && recCompact == appNameCompactStem));
                    if (stemMatch) {
                        killPids.insert(pid);
                        if (targetPid == 0) targetPid = pid;
                        canonicalLowerPath = rec.lowerPath;
                        resolvedExePath = rec.exePath;
                        break;
                    }
                }
                if (!canonicalLowerPath.empty()) {
                    for (const auto& [pid, rec] : procMap) {
                        if (isProtectedFromStageQuitWin(pid, rec.exePath, rec.appName)) continue;
                        if (rec.lowerPath == canonicalLowerPath) {
                            killPids.insert(pid);
                        }
                    }
                }
            }
        }
        expandProtectedFilteredKillTreeWin(procMap, killPids);

        if (killPids.empty()) {
            resp.ok = false;
            resp.error = "app_not_running";
            return resp;
        }

        std::vector<HWND> stagedWindowsToRelease;
        bool killedPrimary = false;
        bool killedSecondary = false;
        bool stageActive = false;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            stageActive = st.active;
            for (auto it = st.savedPlacements.begin(); it != st.savedPlacements.end();) {
                if ((targetHwnd && it->second.hwnd == targetHwnd) ||
                    killPids.find(it->second.pid) != killPids.end()) {
                    if (it->second.hwnd) {
                        stagedWindowsToRelease.push_back(it->second.hwnd);
                    }
                    it = st.savedPlacements.erase(it);
                } else {
                    ++it;
                }
            }
            st.modalParentStack.erase(
                std::remove_if(
                    st.modalParentStack.begin(),
                    st.modalParentStack.end(),
                    [&killPids, targetHwnd](const ModalParentRecord& r) {
                        return (targetHwnd && r.hwnd == targetHwnd) ||
                            killPids.find(r.pid) != killPids.end();
                    }),
                st.modalParentStack.end());

            if (st.secondaryHwnd &&
                ((targetHwnd && st.secondaryHwnd == targetHwnd) ||
                 killPids.find(st.secondaryPid) != killPids.end())) {
                killedSecondary = true;
                stagedWindowsToRelease.push_back(st.secondaryHwnd);
                st.secondaryHwnd = nullptr;
                st.secondaryPid = 0;
                st.secondaryAppName.clear();
                st.splitRatio = 0.5;
                if (st.lastActivePaneHwnd != st.primaryHwnd) {
                    st.lastActivePaneHwnd = st.primaryHwnd;
                }
            }
            if (st.primaryHwnd &&
                ((targetHwnd && st.primaryHwnd == targetHwnd) ||
                 killPids.find(st.primaryPid) != killPids.end())) {
                killedPrimary = true;
                stagedWindowsToRelease.push_back(st.primaryHwnd);
            }
        }

        for (HWND w : stagedWindowsToRelease) {
            StageInputManagerWin::instance().releaseHeldKeyboardForWindow(w);
        }

        PendingSubsystemSync quitSync{};
        if (stageActive && killedPrimary) {
            const bool promoted = promoteSecondaryOrClearPrimaryUnderLifecycleLock();
            if (promoted) {
                runLayoutAndPrepareSyncUnderLifecycleLock(quitSync);
            } else {
                std::lock_guard<std::mutex> lock(st.mu);
                quitSync = prepareSubsystemSyncLocked(st);
            }
        } else if (stageActive && killedSecondary) {
            runLayoutAndPrepareSyncUnderLifecycleLock(quitSync);
        }
        applySubsystemSyncUnlocked(quitSync);

        terminateAppAndBackgroundTreeWin(killPids, canonicalLowerPath);

        resp.ok = true;
        if (targetHwnd) {
            resp.windowId = formatStageHwnd(targetHwnd);
        }
        resp.pid = targetPid;
        resp.appName = resolvedAppName;
        resp.bundleId = resolvedExePath;
        return resp;
    }

    StageViewport vp{};
    int targetFps = 120;
    bool needEnsureDisplay = false;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (req.viewportPoints.has_value()) {
            st.viewport = *req.viewportPoints;
        }
        vp = st.viewport;
        targetFps = st.targetFps;
        needEnsureDisplay = (!st.active || !st.display.active);
    }

    if (needEnsureDisplay) {
        StageDisplaySnapshot dispSnap{};
        std::string dispErr;
        if (!StageDisplayManagerWin::instance().ensureDisplay(vp, targetFps, 0, dispSnap, dispErr)) {
            resp.ok = false;
            resp.error = dispErr.empty() ? "win_idd_display_failed" : dispErr;
            return resp;
        }
        std::lock_guard<std::mutex> lock(st.mu);
        st.display = dispSnap;
        st.active = true;
    }

    if (req.action == "unsnap_secondary") {
        std::optional<SavedWinPlacementRecord> secToRestore;
        std::vector<std::string> restoredIds;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            if (st.secondaryHwnd && IsWindow(st.secondaryHwnd)) {
                const uintptr_t key = reinterpret_cast<uintptr_t>(st.secondaryHwnd);
                st.evictedAdoptCooldownUntilMs[key] = stageMonotonicMs() + 1500;
                if (auto it = st.savedPlacements.find(key); it != st.savedPlacements.end()) {
                    restoredIds.push_back(formatStageHwnd(it->second.hwnd));
                    secToRestore = it->second;
                    st.savedPlacements.erase(it);
                }
            }
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
            st.splitRatio = 0.5;
            st.lastActivePaneHwnd = st.primaryHwnd;
            st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 700;
        }
        if (secToRestore.has_value()) {
            restoreSavedWindowRecord(*secToRestore, std::nullopt, std::nullopt, std::nullopt);
        }

        PendingSubsystemSync sync{};
        runLayoutAndPrepareSyncUnderLifecycleLock(sync);
        {
            std::lock_guard<std::mutex> lock(st.mu);
            resp.ok = true;
            resp.backend = "win_idd_virtual_display";
            resp.windowId = formatStageHwnd(st.primaryHwnd);
            resp.pid = st.primaryPid;
            resp.secondaryWindowId = std::string{};
            resp.displayId = st.display.displayId;
            resp.shownArea = st.physShownArea;
            resp.restoredWindowIds = std::move(restoredIds);
        }
        applySubsystemSyncUnlocked(sync);
        return resp;
    }

    if (req.action == "snap_secondary") {
        HWND sec = !req.windowId.empty() ? parseStageHwnd(req.windowId) : pickInitialStageWindow(std::nullopt, req.pid);
        HWND curPrimary = nullptr;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            curPrimary = st.primaryHwnd;
        }
        if (!sec || !isWindowLiveVisibleOrMinimized(sec) || sec == curPrimary) {
            resp.ok = false;
            resp.error = "secondary_window_not_found";
            return resp;
        }
        uint32_t sPid = 0;
        std::string sAppName;
        std::string sExe;
        resolveEffectiveWindowProcess(sec, sPid, sAppName, sExe);

        SavedWinPlacementRecord savedSec{};
        std::vector<SavedWinPlacementRecord> evicted;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            savedSec = recordBeforeStagedLocked(st, sec);
            st.secondaryHwnd = sec;
            st.secondaryPid = sPid;
            st.secondaryAppName = sAppName;
            st.splitRatio = std::clamp(req.splitRatio.value_or(0.5), 0.25, 0.75);
            st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 700;
            curPrimary = st.primaryHwnd;
            evicted = detachNonActiveStagedWindowsLocked(st);
        }
        const auto restoredIds = restoreEvictedWindowsNow(evicted, curPrimary);

        PendingSubsystemSync sync{};
        runLayoutAndPrepareSyncUnderLifecycleLock(sync);
        {
            std::lock_guard<std::mutex> lock(st.mu);
            resp.ok = true;
            resp.backend = "win_idd_virtual_display";
            resp.windowId = formatStageHwnd(sec);
            resp.pid = sPid;
            resp.secondaryWindowId = formatStageHwnd(sec);
            resp.secondaryPid = sPid;
            resp.secondaryAppName = st.secondaryAppName;
            resp.splitRatio = st.splitRatio;
            resp.displayId = st.display.displayId;
            resp.shownArea = st.physShownArea;
            resp.originalFrame = savedSec.rawRect;
            resp.wasMinimized = savedSec.wasMinimized;
            resp.wasFullScreen = savedSec.wasZoomed;
            resp.restoredWindowIds = restoredIds;
        }
        applySubsystemSyncUnlocked(sync);
        return resp;
    }

    HWND wokenOpenAppTarget = nullptr;
    HWND preWakePhysicalFg = nullptr;
    if (req.action == "open_app" || req.action == "new_window") {
        std::string identitySpec = !req.bundleId.empty()
            ? req.bundleId
            : (!req.appId.empty() ? req.appId : req.appName);
        if (identitySpec.empty() && req.pid > 0) {
            std::string pApp;
            std::string pExe;
            if (extractProcessAppNameAndPath(req.pid, pApp, pExe) && !pExe.empty()) {
                identitySpec = pExe;
            }
        }
        const std::string launchSpec = !req.appId.empty() ? req.appId : identitySpec;
        if (identitySpec.empty() && launchSpec.empty()) {
            resp.ok = false;
            resp.error = "missing_app_target";
            return resp;
        }
        if (req.action == "open_app" || isOrbisHostGuiExeWin(identitySpec, req.appName)) {
            wokenOpenAppTarget = tryResolveOrWakeRunningAppWindowWin(req, identitySpec, preWakePhysicalFg);
        }
        if (!wokenOpenAppTarget) {
            const uint64_t nowMs = stageMonotonicMs();
            std::string curDispId;
            StageDisplaySnapshot obsDisp{};
            StageRect obsShown{};
            HWND obsPrim = nullptr;
            uint32_t obsPrimPid = 0;
            HWND obsSec = nullptr;
            uint32_t obsSecPid = 0;
            std::function<bool(const std::wstring&, bool)> launchFn;
            {
                std::lock_guard<std::mutex> lock(st.mu);
                st.modalParentStack.clear();
                st.primaryIsModalDialog = false;
                st.lastRemoteInteractionMs.store(nowMs, std::memory_order_relaxed);
                st.lastRemoteLaunchMs = nowMs;
                st.pendingLaunchSpec = identitySpec;
                st.pendingLaunchStemLower =
                    normalizeAppStemLower(!req.appName.empty() ? req.appName : identitySpec);
                st.pendingLaunchExeStemLower = normalizeAppStemLower(identitySpec);
                st.pendingLaunchPid = req.pid;
                curDispId = st.display.displayId;
                obsDisp = st.display;
                obsShown = st.physShownArea.valid() ? st.physShownArea : st.display.physicalWorkRect();
                obsPrim = st.primaryHwnd;
                obsPrimPid = st.primaryPid;
                obsSec = st.secondaryHwnd;
                obsSecPid = st.secondaryPid;
                launchFn = st.bridge.launchInteractiveTarget;
            }
            if (needEnsureDisplay) {
                StageObserverManagerWin::instance().startObserving(
                    obsPrim, obsPrimPid, obsSec, obsSecPid, obsDisp, obsShown);
            }
            bool launched = false;
            if (launchFn) {
                launched = launchFn(stageUtf8ToWide(launchSpec), false);
            }
            if (!launched) {
                resp.ok = false;
                resp.error = "open_app_launch_failed";
                return resp;
            }
            resp.ok = true;
            resp.backend = "win_idd_virtual_display";
            resp.appName = req.appName;
            resp.bundleId = identitySpec;
            resp.displayId = curDispId;
            return resp;
        }
    }

    // Default: `focus` (or woken `open_app` window)
    HWND target = wokenOpenAppTarget
        ? wokenOpenAppTarget
        : (!req.windowId.empty() ? parseStageHwnd(req.windowId) : pickInitialStageWindow(std::nullopt, req.pid));
    if (!target || !isWindowLiveVisibleOrMinimized(target)) {
        resp.ok = false;
        resp.error = "window_not_found";
        return resp;
    }

    HWND promotedModalOwner = nullptr;
    uint32_t promotedOwnerPid = 0;
    std::string promotedOwnerApp;
    std::string promotedOwnerBundle;
    if (HWND blockingModal = resolveBlockingOwnedModalPopupWin(target)) {
        promotedModalOwner = target;
        resolveEffectiveWindowProcess(promotedModalOwner, promotedOwnerPid, promotedOwnerApp, promotedOwnerBundle);
        promotedOwnerBundle = resolveCanonicalProcessBundleIdWin(promotedOwnerPid, promotedOwnerBundle);
        target = blockingModal;
    }

    HWND prevPrimary = nullptr;
    uint32_t prevPrimaryPid = 0;
    std::string prevPrimaryApp;
    std::string prevPrimaryBundle;
    HWND curSecondary = nullptr;
    int prevSessionMinW = 0;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        prevPrimary = st.primaryHwnd;
        prevPrimaryPid = st.primaryPid;
        prevPrimaryApp = st.primaryAppName;
        prevPrimaryBundle = st.primaryBundleId;
        if (target == st.secondaryHwnd ||
            (promotedModalOwner != nullptr && promotedModalOwner == st.secondaryHwnd)) {
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
            st.splitRatio = 0.5;
        }
        curSecondary = st.secondaryHwnd;
        vp = st.viewport;
        targetFps = st.targetFps;
        prevSessionMinW = st.sessionMinLogicalWidth;
    }

    const int reqLogicalW = queryWindowRequiredMinLogicalWidth(target, vp);
    const int secLogicalW = (curSecondary && IsWindow(curSecondary))
        ? queryWindowRequiredMinLogicalWidth(curSecondary, vp)
        : 0;
    const int nextSessionMinW = std::max(reqLogicalW, secLogicalW);
    if (nextSessionMinW != prevSessionMinW) {
        StageDisplaySnapshot nextDisp{};
        std::string dispErr;
        if (StageDisplayManagerWin::instance().ensureDisplay(vp, targetFps, nextSessionMinW, nextDisp, dispErr)) {
            std::lock_guard<std::mutex> lock(st.mu);
            st.display = nextDisp;
        }
    }

    uint32_t pid = 0;
    std::string appName;
    std::string bundleId;
    resolveEffectiveWindowProcess(target, pid, appName, bundleId);
    bundleId = resolveCanonicalProcessBundleIdWin(pid, bundleId);

    SavedWinPlacementRecord savedRec{};
    std::vector<SavedWinPlacementRecord> evicted;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        st.sessionMinLogicalWidth = nextSessionMinW;
        reconcileModalParentStackOnTargetSwitchLocked(
            st,
            prevPrimary,
            prevPrimaryPid,
            prevPrimaryApp,
            prevPrimaryBundle,
            prevSessionMinW,
            target,
            promotedModalOwner,
            promotedOwnerPid,
            promotedOwnerApp,
            promotedOwnerBundle);
        savedRec = recordBeforeStagedLocked(st, target);
        st.lastLaidOutPrimaryHwnd = nullptr;
        st.lastAchievedPrimaryVis = StageRect{};
        st.primaryHwnd = target;
        st.lastActivePaneHwnd = target;
        if (target != prevPrimary || promotedModalOwner != nullptr) {
            st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 450;
        }
        st.primaryPid = pid;
        st.primaryAppName = std::move(appName);
        st.primaryBundleId = std::move(bundleId);
        evicted = detachNonActiveStagedWindowsLocked(st);
    }

    const auto restoredIds = restoreEvictedWindowsNow(evicted, target);
    PendingSubsystemSync sync{};
    runLayoutAndPrepareSyncUnderLifecycleLock(sync);
    if (preWakePhysicalFg && preWakePhysicalFg != target && IsWindow(preWakePhysicalFg)) {
        const HMONITOR fgMon = MonitorFromWindow(preWakePhysicalFg, MONITOR_DEFAULTTONULL);
        if (fgMon &&
            !StageDisplayManagerWin::instance().isOurVirtualMonitor(fgMon) &&
            GetForegroundWindow() != preWakePhysicalFg) {
            unlockForegroundAndActivate(preWakePhysicalFg);
        }
    }
    {
        std::lock_guard<std::mutex> lock(st.mu);
        resp.ok = true;
        resp.backend = "win_idd_virtual_display";
        resp.windowId = formatStageHwnd(st.primaryHwnd);
        resp.pid = st.primaryPid;
        resp.appName = st.primaryAppName;
        resp.bundleId = st.primaryBundleId;
        if (st.secondaryHwnd && IsWindow(st.secondaryHwnd)) {
            resp.secondaryWindowId = formatStageHwnd(st.secondaryHwnd);
            resp.secondaryPid = st.secondaryPid;
            resp.secondaryAppName = st.secondaryAppName;
            resp.splitRatio = st.splitRatio;
        } else {
            resp.secondaryWindowId = std::string{};
        }
        resp.dpiScalePercent = st.display.dpiScalePercent;
        resp.refreshRate = st.display.refreshHz;
        resp.displayId = st.display.displayId;
        resp.shownArea = st.physShownArea;
    }
    resp.activeDocumentPath = resolveWindowDocumentPathWin(target);
    resp.nativeTouch = StageInputManagerWin::instance().isNativeTouchAvailable();
    resp.originalFrame = savedRec.rawRect;
    resp.wasMinimized = savedRec.wasMinimized;
    resp.wasFullScreen = savedRec.wasZoomed;
    resp.restoredWindowIds = restoredIds;
    applySubsystemSyncUnlocked(sync);
    return resp;
}

void StageCoordinatorWin::onObserverWindowClosed(HWND closedHwnd) {
    auto lifeLock = acquireObserverLifecycleLock();
    if (!lifeLock.owns_lock()) {
        return;
    }
    StageInputManagerWin::instance().releaseHeldKeyboardForWindow(closedHwnd);

    StageEventPayload ev{};
    PendingSubsystemSync sync{};
    StageHostBridge br{};
    bool shouldEmit = false;
    bool needLayoutForSecondaryClosed = false;
    bool hasModalParentToRestore = false;
    bool needPromoteOrClearPrimary = false;
    ModalParentRecord modalParent{};

    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        br = st.bridge;
        st.savedPlacements.erase(reinterpret_cast<uintptr_t>(closedHwnd));
        st.modalParentStack.erase(
            std::remove_if(
                st.modalParentStack.begin(),
                st.modalParentStack.end(),
                [closedHwnd](const ModalParentRecord& r) { return r.hwnd == closedHwnd || !IsWindow(r.hwnd); }),
            st.modalParentStack.end());

        if (st.secondaryHwnd && closedHwnd == st.secondaryHwnd) {
            ev.eventKind = "window_closed";
            ev.windowId = formatStageHwnd(closedHwnd);
            ev.pid = st.secondaryPid;
            ev.appName = st.secondaryAppName;
            ev.secondaryWindowId = std::string{};
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
            st.splitRatio = 0.5;
            st.lastActivePaneHwnd = st.primaryHwnd;
            needLayoutForSecondaryClosed = true;
            shouldEmit = true;
        } else if (closedHwnd == st.primaryHwnd) {
            if (popLiveModalParentLocked(st, closedHwnd, modalParent)) {
                hasModalParentToRestore = true;
                shouldEmit = true;
            } else {
                ev.eventKind = "window_closed";
                ev.windowId = formatStageHwnd(closedHwnd);
                ev.pid = st.primaryPid;
                ev.appName = st.primaryAppName;
                ev.bundleId = st.primaryBundleId;
                needPromoteOrClearPrimary = true;
                shouldEmit = true;
            }
        }
    }

    if (needLayoutForSecondaryClosed) {
        runLayoutAndPrepareSyncUnderLifecycleLock(sync);
    } else if (hasModalParentToRestore) {
        restoreModalParentAsPrimaryUnderLifecycleLock(modalParent, ev, sync);
    } else if (needPromoteOrClearPrimary) {
        const bool promoted = promoteSecondaryOrClearPrimaryUnderLifecycleLock();
        if (promoted) {
            runLayoutAndPrepareSyncUnderLifecycleLock(sync);
        } else {
            auto& st = coordState();
            std::lock_guard<std::mutex> lock(st.mu);
            sync = prepareSubsystemSyncLocked(st);
        }
    }

    applySubsystemSyncUnlocked(sync);
    if (shouldEmit && br.emitStageEvent) {
        br.emitStageEvent(ev);
    }
}

void StageCoordinatorWin::onObserverWindowHidden(HWND hiddenHwnd) {
    if (!hiddenHwnd) return;
    if (IsWindow(hiddenHwnd) && (IsWindowVisible(hiddenHwnd) || IsIconic(hiddenHwnd))) return;

    auto lifeLock = acquireObserverLifecycleLock();
    if (!lifeLock.owns_lock()) {
        return;
    }
    if (IsWindow(hiddenHwnd) && (IsWindowVisible(hiddenHwnd) || IsIconic(hiddenHwnd))) return;

    StageEventPayload ev{};
    PendingSubsystemSync sync{};
    StageHostBridge br{};
    std::optional<SavedWinPlacementRecord> hiddenSavedRec;
    bool shouldEmit = false;
    bool checkPopupShrink = false;
    bool needLayoutForSecondaryHidden = false;
    bool hasModalParentToRestore = false;
    bool needPromoteOrClearPrimary = false;
    ModalParentRecord modalParent{};

    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        br = st.bridge;

        const uintptr_t key = reinterpret_cast<uintptr_t>(hiddenHwnd);
        if (auto savedIt = st.savedPlacements.find(key); savedIt != st.savedPlacements.end()) {
            hiddenSavedRec = savedIt->second;
            st.savedPlacements.erase(savedIt);
        }

        if (hiddenHwnd != st.primaryHwnd && hiddenHwnd != st.secondaryHwnd) {
            st.modalParentStack.erase(
                std::remove_if(
                    st.modalParentStack.begin(),
                    st.modalParentStack.end(),
                    [hiddenHwnd](const ModalParentRecord& r) {
                        return r.hwnd == hiddenHwnd || !IsWindow(r.hwnd) || (!IsWindowVisible(r.hwnd) && !IsIconic(r.hwnd));
                    }),
                st.modalParentStack.end());
            if (st.primaryHwnd && st.secondaryHwnd == nullptr) {
                checkPopupShrink = true;
            }
        } else if (st.secondaryHwnd && hiddenHwnd == st.secondaryHwnd) {
            ev.eventKind = "window_closed";
            ev.windowId = formatStageHwnd(hiddenHwnd);
            ev.pid = st.secondaryPid;
            ev.appName = st.secondaryAppName;
            ev.secondaryWindowId = std::string{};
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
            st.splitRatio = 0.5;
            st.lastActivePaneHwnd = st.primaryHwnd;
            needLayoutForSecondaryHidden = true;
            shouldEmit = true;
        } else if (hiddenHwnd == st.primaryHwnd) {
            if (popLiveModalParentLocked(st, hiddenHwnd, modalParent)) {
                hasModalParentToRestore = true;
                shouldEmit = true;
            } else {
                ev.eventKind = "window_closed";
                ev.windowId = formatStageHwnd(hiddenHwnd);
                ev.pid = st.primaryPid;
                ev.appName = st.primaryAppName;
                ev.bundleId = st.primaryBundleId;
                needPromoteOrClearPrimary = true;
                shouldEmit = true;
            }
        }
    }

    if (hiddenSavedRec.has_value()) {
        restoreHiddenSavedPlacementQuietly(*hiddenSavedRec);
    } else if (needLayoutForSecondaryHidden || needPromoteOrClearPrimary || hasModalParentToRestore) {
        StageInputManagerWin::instance().releaseHeldKeyboardForWindow(hiddenHwnd);
    }

    if (checkPopupShrink) {
        HWND prim = nullptr;
        uint32_t primPid = 0;
        HMONITOR stageMon = nullptr;
        StageRect work{};
        StageRect targetWork{};
        {
            auto& st = coordState();
            std::lock_guard<std::mutex> lock(st.mu);
            if (st.active && st.primaryHwnd && st.secondaryHwnd == nullptr) {
                prim = st.primaryHwnd;
                primPid = st.primaryPid;
                stageMon = st.display.hMonitor;
                work = st.display.physicalMonitorRect();
                targetWork = (st.lastLaidOutPrimaryHwnd == st.primaryHwnd && st.lastLaidOutWork.valid())
                    ? st.lastLaidOutWork
                    : work;
            }
        }
        if (prim && IsWindow(prim)) {
            const StageRect curVis = getWindowVisibleBoundsPhys(prim);
            if (curVis.valid()) {
                const StageRect nextArea = resolveCanonicalPrimaryShownArea(
                    prim,
                    primPid,
                    stageMon,
                    work,
                    targetWork,
                    curVis);
                auto& st = coordState();
                std::lock_guard<std::mutex> lock(st.mu);
                if (st.active && st.primaryHwnd == prim && nextArea != st.physShownArea) {
                    st.physShownArea = nextArea;
                    sync = prepareSubsystemSyncLocked(st);
                    ev.eventKind = "layout_updated";
                    ev.windowId = formatStageHwnd(st.primaryHwnd);
                    ev.pid = st.primaryPid;
                    ev.appName = st.primaryAppName;
                    ev.bundleId = st.primaryBundleId;
                    ev.shownArea = nextArea;
                    shouldEmit = true;
                }
            }
        }
    } else if (needLayoutForSecondaryHidden) {
        runLayoutAndPrepareSyncUnderLifecycleLock(sync);
    } else if (hasModalParentToRestore) {
        restoreModalParentAsPrimaryUnderLifecycleLock(modalParent, ev, sync);
    } else if (needPromoteOrClearPrimary) {
        const bool promoted = promoteSecondaryOrClearPrimaryUnderLifecycleLock();
        if (promoted) {
            runLayoutAndPrepareSyncUnderLifecycleLock(sync);
        } else {
            auto& st = coordState();
            std::lock_guard<std::mutex> lock(st.mu);
            sync = prepareSubsystemSyncLocked(st);
        }
    }

    applySubsystemSyncUnlocked(sync);
    if (shouldEmit && br.emitStageEvent) {
        br.emitStageEvent(ev);
    }
}

void StageCoordinatorWin::onObserverLocationChanged(HWND movedHwnd) {
    auto lifeLock = acquireObserverLifecycleLock();
    if (!lifeLock.owns_lock()) {
        return;
    }

    HWND prim = nullptr;
    uint32_t primPid = 0;
    HWND sec = nullptr;
    HMONITOR stageMon = nullptr;
    StageRect work{};
    HWND lastLaidOutPrim = nullptr;
    StageRect lastLaidOutWork{};
    StageRect lastAchievedVis{};
    StageRect prevShownArea{};
    StageHostBridge br{};
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        prim = st.primaryHwnd;
        primPid = st.primaryPid;
        sec = st.secondaryHwnd;
        stageMon = st.display.hMonitor;
        work = st.display.physicalMonitorRect();
        lastLaidOutPrim = st.lastLaidOutPrimaryHwnd;
        lastLaidOutWork = st.lastLaidOutWork;
        lastAchievedVis = st.lastAchievedPrimaryVis;
        prevShownArea = st.physShownArea;
        br = st.bridge;
    }

    if (movedHwnd == prim || (sec != nullptr && movedHwnd == sec)) {
        StageMirrorHudManagerWin::instance().notifySourceGeometryChanged();
    }
    if (movedHwnd != prim || sec != nullptr) {
        return;
    }

    const StageRect curVis = getWindowVisibleBoundsPhys(movedHwnd);
    if (!curVis.valid()) return;

    const bool lastWorkWithinDisplay =
        lastLaidOutWork.valid() &&
        lastLaidOutWork.x >= work.x - 4 &&
        lastLaidOutWork.y >= work.y - 4 &&
        lastLaidOutWork.x + lastLaidOutWork.width <= work.x + work.width + 4 &&
        lastLaidOutWork.y + lastLaidOutWork.height <= work.y + work.height + 4;
    const StageRect effectiveWork =
        (movedHwnd == lastLaidOutPrim && lastWorkWithinDisplay)
            ? lastLaidOutWork
            : work;
    const bool matchesTargetWork =
        std::abs(curVis.x - effectiveWork.x) <= 4 &&
        std::abs(curVis.y - effectiveWork.y) <= 4 &&
        std::abs(curVis.width - effectiveWork.width) <= 4 &&
        std::abs(curVis.height - effectiveWork.height) <= 4;
    const bool matchesSettledClamp =
        movedHwnd == lastLaidOutPrim &&
        lastWorkWithinDisplay &&
        lastAchievedVis.valid() &&
        std::abs(curVis.x - lastAchievedVis.x) <= 4 &&
        std::abs(curVis.y - lastAchievedVis.y) <= 4 &&
        std::abs(curVis.width - lastAchievedVis.width) <= 4 &&
        std::abs(curVis.height - lastAchievedVis.height) <= 4;

    StageEventPayload ev{};
    PendingSubsystemSync sync{};
    bool changed = false;

    if (matchesTargetWork || matchesSettledClamp) {
        const StageRect next = resolveCanonicalPrimaryShownArea(
            prim,
            primPid,
            stageMon,
            work,
            effectiveWork,
            curVis);
        if (next != prevShownArea) {
            auto& st = coordState();
            std::lock_guard<std::mutex> lock(st.mu);
            if (st.active && st.primaryHwnd == prim && next != st.physShownArea) {
                st.physShownArea = next;
                sync = prepareSubsystemSyncLocked(st);
                ev.eventKind = "layout_updated";
                ev.windowId = formatStageHwnd(st.primaryHwnd);
                ev.pid = st.primaryPid;
                ev.appName = st.primaryAppName;
                ev.bundleId = st.primaryBundleId;
                ev.shownArea = next;
                changed = true;
            }
        }
    } else {
        const StageRect next = runLayoutAndPrepareSyncUnderLifecycleLock(sync);
        if (next.valid() && next != prevShownArea) {
            auto& st = coordState();
            std::lock_guard<std::mutex> lock(st.mu);
            ev.eventKind = "layout_updated";
            ev.windowId = formatStageHwnd(st.primaryHwnd);
            ev.pid = st.primaryPid;
            ev.appName = st.primaryAppName;
            ev.bundleId = st.primaryBundleId;
            ev.shownArea = next;
            changed = true;
        } else {
            sync = PendingSubsystemSync{};
        }
    }

    if (changed) {
        applySubsystemSyncUnlocked(sync);
        if (br.emitStageEvent) {
            br.emitStageEvent(ev);
        }
    }
}

namespace {

bool stemsBelongToSameAppFamily(const std::string& a, const std::string& b) {
    if (a.empty() || b.empty()) return false;
    if (a == b) return true;
    if (a.rfind("qq", 0) == 0 && b.rfind("qq", 0) == 0) return true;
    if (a.rfind("wechat", 0) == 0 && b.rfind("wechat", 0) == 0) return true;
    return false;
}

bool tryAdoptObserverWindow(HWND candHwnd, bool isForegroundEvent) {
    if (!candHwnd || !IsWindow(candHwnd)) return false;
    if (gInternalRestoreDepth.load(std::memory_order_acquire) > 0) return false;

    auto lifeLock = acquireObserverLifecycleLock();
    if (!lifeLock.owns_lock()) {
        return false;
    }
    if (gInternalRestoreDepth.load(std::memory_order_acquire) > 0) return false;

    auto& st = coordState();
    HWND curPrimary = nullptr;
    uint32_t curPrimaryPid = 0;
    std::string curPrimaryApp;
    std::string curPrimaryBundle;
    bool curPrimaryIsModal = false;
    HWND curSecondary = nullptr;
    uint32_t curSecondaryPid = 0;
    StageViewport vp{};
    int targetFps = 120;
    StageDisplaySnapshot disp{};
    int prevMinLogicalW = 0;
    uint64_t lastRemote = 0;
    uint64_t lastLaunchMs = 0;
    uint64_t suppressUntilMs = 0;
    std::string pendingLaunchSpec;
    std::string pendingLaunchStem;
    std::string pendingLaunchExeStem;
    uint32_t pendingLaunchPid = 0;
    bool wasPreviouslyStaged = false;
    bool onEvictCooldown = false;
    bool wasRecentlyShown = !isForegroundEvent;
    bool isModalParent = false;
    ModalParentRecord matchedModalParent{};
    StageHostBridge br{};

    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active || !st.display.active) return false;
        if (candHwnd == st.primaryHwnd || candHwnd == st.secondaryHwnd) return false;
        curPrimary = st.primaryHwnd;
        curPrimaryPid = st.primaryPid;
        curPrimaryApp = st.primaryAppName;
        curPrimaryBundle = st.primaryBundleId;
        curPrimaryIsModal = st.primaryIsModalDialog;
        curSecondary = st.secondaryHwnd;
        curSecondaryPid = st.secondaryPid;
        vp = st.viewport;
        targetFps = st.targetFps;
        disp = st.display;
        prevMinLogicalW = st.sessionMinLogicalWidth;
        lastRemote = st.lastRemoteInteractionMs.load(std::memory_order_relaxed);
        lastLaunchMs = st.lastRemoteLaunchMs;
        suppressUntilMs = st.suppressObserverAdoptUntilMs;
        pendingLaunchSpec = st.pendingLaunchSpec;
        pendingLaunchStem = st.pendingLaunchStemLower;
        pendingLaunchExeStem = st.pendingLaunchExeStemLower;
        pendingLaunchPid = st.pendingLaunchPid;
        const uintptr_t candKey = reinterpret_cast<uintptr_t>(candHwnd);
        const uint64_t checkNowMs = stageMonotonicMs();
        wasPreviouslyStaged = st.savedPlacements.find(candKey) != st.savedPlacements.end();
        if (auto coolIt = st.evictedAdoptCooldownUntilMs.find(candKey);
            coolIt != st.evictedAdoptCooldownUntilMs.end()) {
            if (checkNowMs < coolIt->second) {
                onEvictCooldown = true;
            } else {
                st.evictedAdoptCooldownUntilMs.erase(coolIt);
            }
        }
        if (auto shownIt = st.recentlyShownUntilMs.find(candKey);
            shownIt != st.recentlyShownUntilMs.end()) {
            if (checkNowMs <= shownIt->second) {
                wasRecentlyShown = true;
            } else {
                st.recentlyShownUntilMs.erase(shownIt);
            }
        }
        br = st.bridge;

        auto parentIt = std::find_if(
            st.modalParentStack.begin(),
            st.modalParentStack.end(),
            [candHwnd](const ModalParentRecord& r) { return r.hwnd == candHwnd; });
        if (parentIt != st.modalParentStack.end()) {
            isModalParent = true;
            matchedModalParent = *parentIt;
        }
    }

    const uint64_t nowMs = stageMonotonicMs();
    const uint64_t sinceRemoteMs = (lastRemote > 0 && nowMs >= lastRemote) ? (nowMs - lastRemote) : 999999;
    const uint64_t sinceLaunchMs = (lastLaunchMs > 0 && nowMs >= lastLaunchMs) ? (nowMs - lastLaunchMs) : 999999;

    StageEventPayload ev{};
    PendingSubsystemSync sync{};

    if (isModalParent) {
        const bool curModalGone =
            !curPrimary ||
            !IsWindow(curPrimary) ||
            !IsWindowVisible(curPrimary) ||
            (isForegroundEvent && IsWindowEnabled(candHwnd) && GetForegroundWindow() == candHwnd);
        if (!curModalGone) {
            return false;
        }
        std::vector<SavedWinPlacementRecord> evicted;
        {
            std::lock_guard<std::mutex> lock(st.mu);
            auto eraseIt = std::find_if(
                st.modalParentStack.begin(),
                st.modalParentStack.end(),
                [candHwnd](const ModalParentRecord& r) { return r.hwnd == candHwnd; });
            if (eraseIt != st.modalParentStack.end()) {
                st.modalParentStack.erase(eraseIt, st.modalParentStack.end());
            }
            if (matchedModalParent.hwnd == st.secondaryHwnd) {
                st.secondaryHwnd = nullptr;
                st.secondaryPid = 0;
                st.secondaryAppName.clear();
                st.splitRatio = 0.5;
            }
            st.primaryHwnd = matchedModalParent.hwnd;
            evicted = detachNonActiveStagedWindowsLocked(st);
        }
        std::vector<SavedWinPlacementRecord> visibleEvicted;
        std::vector<std::string> restoredIds;
        for (const auto& rec : evicted) {
            if (!rec.hwnd || !IsWindow(rec.hwnd)) {
                if (rec.hwnd) restoredIds.push_back(formatStageHwnd(rec.hwnd));
                continue;
            }
            if (!IsWindowVisible(rec.hwnd) && !IsIconic(rec.hwnd)) {
                restoreHiddenSavedPlacementQuietly(rec);
                restoredIds.push_back(formatStageHwnd(rec.hwnd));
            } else {
                visibleEvicted.push_back(rec);
            }
        }
        if (!visibleEvicted.empty()) {
            const auto visRestored = restoreEvictedWindowsNow(visibleEvicted, matchedModalParent.hwnd);
            for (const auto& id : visRestored) {
                if (std::find(restoredIds.begin(), restoredIds.end(), id) == restoredIds.end()) {
                    restoredIds.push_back(id);
                }
            }
        }
        restoreModalParentAsPrimaryUnderLifecycleLock(matchedModalParent, ev, sync);
        ev.restoredWindowIds = std::move(restoredIds);
        applySubsystemSyncUnlocked(sync);
        if (br.emitStageEvent) {
            br.emitStageEvent(ev);
        }
        return true;
    }

    const bool isStandard = isStandardStageCandidateWindow(candHwnd, false);
    const bool isModalDialog = !isStandard &&
        isStageModalOrOwnedDialogWindow(
            candHwnd,
            curPrimary,
            curPrimaryPid,
            curSecondary,
            curSecondaryPid);
    if (!isStandard && !isModalDialog) {
        if (curPrimary && IsWindow(curPrimary) &&
            isPopupAssociatedWithPrimary(candHwnd, curPrimary, curPrimaryPid)) {
            const StageRect fullWork = disp.physicalMonitorRect();
            StageRect effectiveWork = fullWork;
            {
                std::lock_guard<std::mutex> lock(st.mu);
                if (st.lastLaidOutPrimaryHwnd == curPrimary && st.lastLaidOutWork.valid()) {
                    effectiveWork = st.lastLaidOutWork;
                }
            }
            HMONITOR pMon = MonitorFromWindow(candHwnd, MONITOR_DEFAULTTONULL);
            const bool ownedByPrimary =
                GetWindow(candHwnd, GW_OWNER) == curPrimary ||
                GetAncestor(candHwnd, GA_ROOTOWNER) == curPrimary;
            if (pMon != disp.hMonitor && ownedByPrimary && sinceRemoteMs <= 3000) {
                const StageRect pRaw = getWindowRawRectPhys(candHwnd);
                if (pRaw.width >= 32 && pRaw.height >= 24 &&
                    pRaw.width <= effectiveWork.width && pRaw.height <= effectiveWork.height) {
                    const StageRect primVis = getWindowVisibleBoundsPhys(curPrimary);
                    const StageRect anchor = primVis.valid() ? primVis : effectiveWork;
                    const int nx = std::clamp(
                        anchor.x + (anchor.width - pRaw.width) / 2,
                        effectiveWork.x,
                        effectiveWork.x + std::max(0, effectiveWork.width - pRaw.width));
                    const int ny = std::clamp(
                        anchor.y + (anchor.height - pRaw.height) / 2,
                        effectiveWork.y,
                        effectiveWork.y + std::max(0, effectiveWork.height - pRaw.height));
                    const UINT popupAsync = isWindowQueueResponsiveForSyncCall(candHwnd, 60) ? 0U : SWP_ASYNCWINDOWPOS;
                    SetWindowPos(candHwnd, HWND_TOP, nx, ny, pRaw.width, pRaw.height, SWP_NOSIZE | SWP_NOACTIVATE | popupAsync);
                    pMon = MonitorFromWindow(candHwnd, MONITOR_DEFAULTTONULL);
                }
            }
            if (curSecondary == nullptr && pMon == disp.hMonitor) {
                const StageRect curVis = getWindowVisibleBoundsPhys(curPrimary);
                if (curVis.valid()) {
                    const StageRect nextArea = resolveCanonicalPrimaryShownArea(
                        curPrimary,
                        curPrimaryPid,
                        disp.hMonitor,
                        fullWork,
                        effectiveWork,
                        curVis);
                    bool layoutChanged = false;
                    {
                        std::lock_guard<std::mutex> lock(st.mu);
                        if (st.active && st.primaryHwnd == curPrimary && nextArea != st.physShownArea) {
                            st.physShownArea = nextArea;
                            sync = prepareSubsystemSyncLocked(st);
                            ev.eventKind = "layout_updated";
                            ev.windowId = formatStageHwnd(st.primaryHwnd);
                            ev.pid = st.primaryPid;
                            ev.appName = st.primaryAppName;
                            ev.bundleId = st.primaryBundleId;
                            ev.shownArea = nextArea;
                            layoutChanged = true;
                        }
                    }
                    if (layoutChanged) {
                        applySubsystemSyncUnlocked(sync);
                        if (br.emitStageEvent) {
                            br.emitStageEvent(ev);
                        }
                    }
                }
            }
        }
        return false;
    }

    HMONITOR mon = MonitorFromWindow(candHwnd, MONITOR_DEFAULTTONULL);
    const bool alreadyOnStageMon = (mon && StageDisplayManagerWin::instance().isOurVirtualMonitor(mon));

    uint32_t candPid = 0;
    std::string candApp;
    std::string candExe;
    resolveEffectiveWindowProcess(candHwnd, candPid, candApp, candExe);
    const std::string candStem = normalizeAppStemLower(!candApp.empty() ? candApp : candExe);
    const std::string primStem = normalizeAppStemLower(curPrimaryApp);
    const bool sameAppAsPrimary =
        (curPrimaryPid != 0 && candPid == curPrimaryPid) ||
        (curSecondaryPid != 0 && candPid == curSecondaryPid) ||
        stemsBelongToSameAppFamily(candStem, primStem);

    const std::wstring titleWide = readWindowTitleNonBlocking(candHwnd);
    const std::string titleLower = !titleWide.empty()
        ? stageToLowerAscii(stageWideToUtf8(titleWide))
        : "";

    auto stemMatchesAlias = [&](const std::string& launchStem, const std::string& cStem) -> bool {
        if (launchStem.empty()) return false;
        if (!cStem.empty() && (cStem.find(launchStem) != std::string::npos || launchStem.find(cStem) != std::string::npos)) {
            return true;
        }
        const std::string compactLaunch = compactStemKey(launchStem);
        const std::string compactCand = compactStemKey(cStem);
        if (!compactLaunch.empty() && !compactCand.empty() &&
            (compactCand.find(compactLaunch) != std::string::npos || compactLaunch.find(compactCand) != std::string::npos)) {
            return true;
        }
        if (!titleLower.empty() && titleLower.find(launchStem) != std::string::npos) {
            return true;
        }
        if ((launchStem == "calc" || launchStem == "calculator") &&
            (cStem.find("calculator") != std::string::npos || titleLower.find("计算器") != std::string::npos)) {
            return true;
        }
        if ((launchStem.find("ms-settings") != std::string::npos || launchStem == "settings") &&
            (cStem.find("systemsettings") != std::string::npos || titleLower.find("设置") != std::string::npos || titleLower.find("settings") != std::string::npos)) {
            return true;
        }
        if ((launchStem == "wt" || launchStem == "windows terminal") &&
            (cStem.find("windowsterminal") != std::string::npos || cStem.find("openconsole") != std::string::npos)) {
            return true;
        }
        if ((launchStem == "file explorer" || launchStem == "explorer") && cStem == "explorer") {
            return true;
        }
        return false;
    };

    const std::string candExeStem = normalizeAppStemLower(candExe);
    const std::string candExeLower = normalizeExePathKeyWin(candExe);
    const std::string pendingSpecLower = normalizeExePathKeyWin(pendingLaunchSpec);
    const bool pendingIsConcreteExe =
        pendingSpecLower.size() >= 7 &&
        pendingSpecLower.substr(pendingSpecLower.size() - 4) == ".exe" &&
        ((pendingSpecLower[1] == ':' && pendingSpecLower[2] == '\\') ||
         pendingSpecLower.rfind("\\\\", 0) == 0);
    const bool pendingIsExecAlias =
        pendingIsConcreteExe &&
        pendingSpecLower.find("\\appdata\\local\\microsoft\\windowsapps\\") != std::string::npos;
    const std::string pendingExeDirPrefix =
        (pendingIsConcreteExe && !pendingIsExecAlias)
            ? deriveSpecificExeInstallDirLowerWin(pendingSpecLower)
            : std::string{};
    bool msixExplicitAumidMismatch = false;
    if (pendingSpecLower.rfind("shell:appsfolder\\", 0) == 0 && candPid > 4) {
        const std::string expectedAumid = pendingSpecLower.substr(std::strlen("shell:appsfolder\\"));
        const std::string actualAumid = queryProcessAppUserModelIdLowerWin(candPid);
        if (!actualAumid.empty() && actualAumid != expectedAumid) {
            msixExplicitAumidMismatch = true;
        }
    }
    const bool allowPendingStemAlias =
        !msixExplicitAumidMismatch &&
        (!pendingIsConcreteExe ||
         pendingIsExecAlias ||
         candExeLower == pendingSpecLower ||
         (!pendingExeDirPrefix.empty() && candExeLower.rfind(pendingExeDirPrefix, 0) == 0));

    const bool matchesPendingLaunch =
        sinceLaunchMs <= 8000 &&
        ((pendingLaunchPid > 0 && candPid == pendingLaunchPid) ||
         (!pendingLaunchSpec.empty() && msixAumidMatchesExePathWin(pendingLaunchSpec, candExeLower, candPid)) ||
         (allowPendingStemAlias &&
          (stemMatchesAlias(pendingLaunchStem, candStem) ||
           stemMatchesAlias(pendingLaunchStem, candExeStem) ||
           stemMatchesAlias(pendingLaunchExeStem, candStem) ||
           stemMatchesAlias(pendingLaunchExeStem, candExeStem))));

    if (onEvictCooldown && !matchesPendingLaunch) {
        return false;
    }

    const StageRect candRaw = getWindowRawRectPhys(candHwnd);
    const bool primaryDisabled = (curPrimary && IsWindow(curPrimary) && !IsWindowEnabled(curPrimary));
    const bool activelyFocusedOrModal =
        isForegroundEvent || GetForegroundWindow() == candHwnd || primaryDisabled || isModalDialog;
    if (!alreadyOnStageMon && !matchesPendingLaunch && !isModalDialog && !primaryDisabled) {
        POINT curPt{};
        const bool cursorOnPhysMon =
            (GetCursorPos(&curPt) != FALSE) &&
            !StageDisplayManagerWin::instance().isOurVirtualMonitor(
                MonitorFromPoint(curPt, MONITOR_DEFAULTTONULL));
        const bool physMouseDown =
            cursorOnPhysMon &&
            (((GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0) ||
             ((GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0) ||
             ((GetAsyncKeyState(VK_MBUTTON) & 0x8000) != 0));
        const bool physSwitchKeyDown =
            ((GetAsyncKeyState(VK_MENU) & 0x8000) != 0) ||
            ((GetAsyncKeyState(VK_LWIN) & 0x8000) != 0) ||
            ((GetAsyncKeyState(VK_RWIN) & 0x8000) != 0);
        if (physMouseDown || physSwitchKeyDown) {
            return false;
        }
    }
    if (curPrimary && IsWindow(curPrimary) && !matchesPendingLaunch) {
        if (candRaw.width < 160 || candRaw.height < 96) {
            return false;
        }
        if (!activelyFocusedOrModal) {
            return false;
        }
    }

    if (!isModalDialog && wasPreviouslyStaged && !matchesPendingLaunch) {
        const bool explicitSameAppReopen =
            wasRecentlyShown &&
            !alreadyOnStageMon &&
            sameAppAsPrimary &&
            sinceRemoteMs <= 3000 &&
            (isForegroundEvent || GetForegroundWindow() == candHwnd);
        if (!explicitSameAppReopen) {
            if (alreadyOnStageMon) {
                pushWindowToBottom(candHwnd);
                if (curSecondary && IsWindow(curSecondary)) {
                    raiseWindowToTopOfBand(curSecondary);
                }
                if (curPrimary && IsWindow(curPrimary)) {
                    raiseWindowToTopOfBand(curPrimary);
                }
            }
            return false;
        }
    }

    const bool userTriggeredSameAppPopup =
        wasRecentlyShown &&
        sameAppAsPrimary &&
        sinceRemoteMs <= 3500 &&
        activelyFocusedOrModal;
    if (!isModalDialog && !userTriggeredSameAppPopup && nowMs < suppressUntilMs && !matchesPendingLaunch) {
        return false;
    }

    if (!isModalDialog && !alreadyOnStageMon) {
        const bool sameAppRemoteSpawn =
            (wasRecentlyShown || primaryDisabled) &&
            sameAppAsPrimary &&
            (sinceRemoteMs <= 5000 || sinceLaunchMs <= 8000) &&
            activelyFocusedOrModal;

        const bool crossAppRemoteSpawn =
            wasRecentlyShown &&
            !wasPreviouslyStaged &&
            sinceRemoteMs <= 2200 &&
            (isForegroundEvent || GetForegroundWindow() == candHwnd);

        if (!matchesPendingLaunch && !sameAppRemoteSpawn && !crossAppRemoteSpawn) {
            return false;
        }
    }

    const bool treatAsModalChild =
        isModalDialog ||
        (primaryDisabled && (sameAppAsPrimary || GetAncestor(candHwnd, GA_ROOTOWNER) == curPrimary)) ||
        (sameAppAsPrimary && curPrimary && IsWindow(curPrimary) && !matchesPendingLaunch);

    if (treatAsModalChild && curPrimary && IsWindow(curPrimary) && curPrimary != candHwnd) {
        pushWindowToBottom(curPrimary);
    }

    const int reqLogicalW = queryWindowRequiredMinLogicalWidth(candHwnd, vp);
    const int curDispLogicalW = static_cast<int>(
        std::floor(static_cast<double>(disp.physWidth) / std::max(1.0, disp.scaleFactor)));
    if (reqLogicalW > prevMinLogicalW && reqLogicalW > curDispLogicalW && curDispLogicalW > 0) {
        StageDisplaySnapshot nextDisp{};
        std::string dispErr;
        if (StageDisplayManagerWin::instance().ensureDisplay(vp, targetFps, reqLogicalW, nextDisp, dispErr)) {
            std::lock_guard<std::mutex> lock(st.mu);
            st.sessionMinLogicalWidth = reqLogicalW;
            st.display = nextDisp;
        }
    }

    SavedWinPlacementRecord savedRec{};
    std::vector<SavedWinPlacementRecord> evicted;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return false;
        if (treatAsModalChild && curPrimary && IsWindow(curPrimary) && curPrimary != candHwnd) {
            st.modalParentStack.erase(
                std::remove_if(
                    st.modalParentStack.begin(),
                    st.modalParentStack.end(),
                    [curPrimary](const ModalParentRecord& r) { return r.hwnd == curPrimary; }),
                st.modalParentStack.end());
            if (st.modalParentStack.size() >= 8) {
                st.modalParentStack.erase(st.modalParentStack.begin());
            }
            st.modalParentStack.push_back(ModalParentRecord{
                curPrimary,
                curPrimaryPid,
                curPrimaryApp,
                curPrimaryBundle,
                prevMinLogicalW,
            });
        } else if (!treatAsModalChild) {
            st.modalParentStack.clear();
        }
        if (candHwnd == st.secondaryHwnd) {
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
        }
        savedRec = recordBeforeStagedLocked(st, candHwnd);
        st.lastLaidOutPrimaryHwnd = nullptr;
        st.lastAchievedPrimaryVis = StageRect{};
        st.primaryHwnd = candHwnd;
        st.primaryIsModalDialog = treatAsModalChild;
        st.lastActivePaneHwnd = candHwnd;
        st.primaryPid = candPid;
        st.primaryAppName = candApp;
        st.primaryBundleId = resolveCanonicalProcessBundleIdWin(candPid, candExe);
        st.lastRemoteLaunchMs = 0;
        st.pendingLaunchSpec.clear();
        st.pendingLaunchStemLower.clear();
        st.pendingLaunchExeStemLower.clear();
        st.pendingLaunchPid = 0;
        evicted = detachNonActiveStagedWindowsLocked(st);
    }

    const auto restoredIds = restoreEvictedWindowsNow(evicted, candHwnd);
    runLayoutAndPrepareSyncUnderLifecycleLock(sync);
    const std::string adoptedDocPath = resolveWindowDocumentPathWin(candHwnd);

    {
        std::lock_guard<std::mutex> lock(st.mu);
        ev.eventKind = "focus_changed";
        ev.windowId = formatStageHwnd(st.primaryHwnd);
        ev.pid = st.primaryPid;
        ev.appName = st.primaryAppName;
        ev.bundleId = st.primaryBundleId;
        ev.activeDocumentPath = adoptedDocPath;
        if (!st.secondaryHwnd) {
            ev.secondaryWindowId = std::string{};
        }
        ev.shownArea = st.physShownArea;
        ev.originalFrame = savedRec.rawRect;
        ev.wasMinimized = savedRec.wasMinimized;
        ev.wasFullScreen = savedRec.wasZoomed;
        ev.restoredWindowIds = restoredIds;
    }

    applySubsystemSyncUnlocked(sync);
    if (br.emitStageEvent) {
        br.emitStageEvent(ev);
    }
    return true;
}

} // namespace

void StageCoordinatorWin::onObserverForegroundChanged(HWND fgHwnd) {
    tryAdoptObserverWindow(fgHwnd, true);
}

void StageCoordinatorWin::noteObserverWindowShownFast(HWND shownHwnd) {
    if (!shownHwnd || !IsWindow(shownHwnd) || isInternalRestoreInProgress()) {
        return;
    }
    auto& st = coordState();
    std::lock_guard<std::mutex> lock(st.mu);
    const uint64_t nowMs = stageMonotonicMs();
    for (auto it = st.recentlyShownUntilMs.begin(); it != st.recentlyShownUntilMs.end();) {
        if (it->second < nowMs) {
            it = st.recentlyShownUntilMs.erase(it);
        } else {
            ++it;
        }
    }
    st.recentlyShownUntilMs[reinterpret_cast<uintptr_t>(shownHwnd)] = nowMs + 1800;
}

void StageCoordinatorWin::onObserverWindowShown(HWND shownHwnd) {
    noteObserverWindowShownFast(shownHwnd);
    tryAdoptObserverWindow(shownHwnd, false);
}

void StageCoordinatorWin::onObserverSecondaryTaskbarSweep() {
    auto lifeLock = acquireObserverLifecycleLock();
    if (!lifeLock.owns_lock()) {
        return;
    }

    HMONITOR stageMon = nullptr;
    HWND prim = nullptr;
    HWND sec = nullptr;
    StageRect lastAchievedVis{};
    StageRect prevShown{};
    StageHostBridge br{};
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active || !st.display.active) return;
        stageMon = st.display.hMonitor;
        prim = st.primaryHwnd;
        sec = st.secondaryHwnd;
        lastAchievedVis = st.lastAchievedPrimaryVis;
        prevShown = st.physShownArea;
        br = st.bridge;
    }

    StageDisplayManagerWin::instance().hideVirtualDisplaySecondaryTaskbars(stageMon);
    const StageDisplaySnapshot freshDisp = StageDisplayManagerWin::instance().currentSnapshot();
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        st.display = freshDisp;
    }
    const StageRect work = freshDisp.physicalMonitorRect();

    bool needsRelayout = false;
    if (prim && IsWindow(prim) && sec == nullptr && isWindowResizableOrMaximizable(prim)) {
        const StageRect curVis = getWindowVisibleBoundsPhys(prim);
        if (curVis.valid() && lastAchievedVis.valid() &&
            (std::abs(curVis.width - lastAchievedVis.width) > 4 ||
             std::abs(curVis.height - lastAchievedVis.height) > 4)) {
            needsRelayout = true;
        } else if (curVis.valid() &&
                   std::abs(prevShown.height - work.height) <= 4 &&
                   std::abs(curVis.height - work.height) > 4 &&
                   (!lastAchievedVis.valid() || std::abs(lastAchievedVis.height - work.height) <= 4)) {
            needsRelayout = true;
        }
    }
    if (!needsRelayout) return;

    PendingSubsystemSync sync{};
    const StageRect next = runLayoutAndPrepareSyncUnderLifecycleLock(sync);
    if (!next.valid() || next == prevShown) {
        return;
    }

    StageEventPayload ev{};
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        ev.eventKind = "layout_updated";
        ev.windowId = formatStageHwnd(st.primaryHwnd);
        ev.pid = st.primaryPid;
        ev.appName = st.primaryAppName;
        ev.bundleId = st.primaryBundleId;
        ev.shownArea = next;
    }
    applySubsystemSyncUnlocked(sync);
    if (br.emitStageEvent) {
        br.emitStageEvent(ev);
    }
}

void StageCoordinatorWin::onLocalPrivacyCoverBroken() {
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        st.privacyCoverActive = false;
    }
    StageMirrorHudManagerWin::instance().setPrivacyCoverHidden(false);
}

void StageCoordinatorWin::recallToPhysicalDesktopFromLocalHud() {
    PendingTeardownWork td;
    HWND lastPrimary = nullptr;
    StageHostBridge br;
    {
        StageLifecycleLockGuard lifeLock;
        {
            auto& st = coordState();
            std::lock_guard<std::mutex> lock(st.mu);
            if (!st.active && st.savedPlacements.empty()) {
                return;
            }
            lastPrimary = st.primaryHwnd;
            br = st.bridge;
            td = detachTeardownStateLocked(st);
        }
        executeTeardownUnlocked(td);
        if (lastPrimary && IsWindow(lastPrimary) && !IsIconic(lastPrimary)) {
            ScopedInternalRestoreGuard restoreGuard;
            unlockForegroundAndActivate(lastPrimary);
        }
    }
    if (br.emitStageEvent) {
        StageEventPayload ev{};
        ev.eventKind = "recalled_to_desktop";
        br.emitStageEvent(ev);
    }
}

void StageCoordinatorWin::requestAsyncLocalHudRecall() {
    auto& rw = recallWorkerState();
    if (rw.shuttingDown.load(std::memory_order_acquire)) {
        return;
    }
    bool expected = false;
    if (!rw.inFlight.compare_exchange_strong(expected, true, std::memory_order_acq_rel)) {
        return;
    }
    std::lock_guard<std::mutex> lock(rw.mu);
    if (rw.shuttingDown.load(std::memory_order_acquire)) {
        rw.inFlight.store(false, std::memory_order_release);
        return;
    }
    if (rw.worker.joinable()) {
        rw.worker.join();
    }
    rw.worker = std::thread([]() {
        StageCoordinatorWin::instance().recallToPhysicalDesktopFromLocalHud();
        recallWorkerState().inFlight.store(false, std::memory_order_release);
    });
}

void StageCoordinatorWin::shutdown() {
    {
        auto& rw = recallWorkerState();
        rw.shuttingDown.store(true, std::memory_order_release);
        std::thread toJoin;
        {
            std::lock_guard<std::mutex> lock(rw.mu);
            if (rw.worker.joinable() && rw.worker.get_id() != std::this_thread::get_id()) {
                toJoin = std::move(rw.worker);
            }
        }
        if (toJoin.joinable()) {
            toJoin.join();
        }
    }

    StageLifecycleLockGuard lifeLock;
    PendingTeardownWork td;
    bool hadWork = false;
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (st.active || !st.savedPlacements.empty()) {
            td = detachTeardownStateLocked(st);
            hadWork = true;
        }
    }
    if (hadWork) {
        executeTeardownUnlocked(td);
    }
}

} // namespace orbis_stage_win
