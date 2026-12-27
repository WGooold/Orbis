#include "stage_win_common.h"

#include <dwmapi.h>
#include <shellscalingapi.h>

#include <algorithm>
#include <cmath>
#include <mutex>
#include <unordered_map>

namespace orbis_stage_win {

namespace {

#ifndef DWMWA_EXTENDED_FRAME_BOUNDS
#define DWMWA_EXTENDED_FRAME_BOUNDS 9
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

struct CoordinatorState {
    mutable std::mutex mu;
    StageHostBridge bridge{};

    bool active = false;
    StageViewport viewport{393.0, 852.0, 2.0};
    int targetFps = 120;
    StageDisplaySnapshot display{};
    StageRect physShownArea{};
    int sessionMinLogicalWidth = 0;

    HWND primaryHwnd = nullptr;
    uint32_t primaryPid = 0;
    std::string primaryAppName;
    std::string primaryBundleId;

    HWND secondaryHwnd = nullptr;
    uint32_t secondaryPid = 0;
    std::string secondaryAppName;
    double splitRatio = 0.5;

    HWND lastActivePaneHwnd = nullptr;
    std::atomic<uint64_t> lastRemoteInteractionMs{0};
    uint64_t lastRemoteLaunchMs = 0;
    uint64_t suppressObserverAdoptUntilMs = 0;
    std::string pendingLaunchStemLower;

    std::unordered_map<uintptr_t, SavedWinPlacementRecord> savedPlacements;
};

struct PendingSubsystemSync {
    bool shouldSync = false;
    StageHostBridge bridge{};
    StageDisplaySnapshot display{};
    StageRect physShownArea{};
    std::optional<StageRect> localCrop;
    HWND primaryHwnd = nullptr;
    uint32_t primaryPid = 0;
    HWND secondaryHwnd = nullptr;
    uint32_t secondaryPid = 0;
};

CoordinatorState& coordState() {
    static CoordinatorState s;
    return s;
}

void unlockForegroundAndActivate(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return;
    if (!IsWindowEnabled(hwnd)) {
        if (HWND popup = GetWindow(hwnd, GW_ENABLEDPOPUP); popup && IsWindow(popup) && popup != hwnd) {
            hwnd = popup;
        }
    }
    if (GetForegroundWindow() == hwnd) return;
    INPUT unlock{};
    unlock.type = INPUT_KEYBOARD;
    unlock.ki.wVk = 0;
    unlock.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(1, &unlock, sizeof(INPUT));
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
    for (int i = 0; i < 15 && GetForegroundWindow() != hwnd; ++i) {
        Sleep(2);
    }
}

bool isWindowResizableOrMaximizable(HWND hwnd) {
    const LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    return (style & (WS_MAXIMIZEBOX | WS_THICKFRAME)) != 0;
}

void raiseWindowToTopOfBand(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return;
    const bool wasTopmost = (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    if (!wasTopmost) {
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

void pushWindowToBottom(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return;
    if ((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) {
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
    SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
}

void pushOtherStagedWindowsToBottom(CoordinatorState& st, HWND keep1, HWND keep2 = nullptr) {
    for (const auto& [_, rec] : st.savedPlacements) {
        if (!rec.hwnd || rec.hwnd == keep1 || rec.hwnd == keep2 || !IsWindow(rec.hwnd)) {
            continue;
        }
        const HMONITOR mon = MonitorFromWindow(rec.hwnd, MONITOR_DEFAULTTONULL);
        if (mon && mon == st.display.hMonitor) {
            pushWindowToBottom(rec.hwnd);
        }
    }
}

double queryWindowMonitorScale(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return 1.0;
    if (HMONITOR curMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL); curMon) {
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

int queryFixedWindowRequiredLogicalWidth(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return 0;
    const StageRect vis = getWindowVisibleBoundsPhys(hwnd);
    if (!vis.valid()) return 0;
    const double curScale = queryWindowMonitorScale(hwnd);
    return static_cast<int>(std::ceil(static_cast<double>(vis.width) / std::max(1.0, curScale))) + 16;
}

int queryWindowMinTrackWidthPhys(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return 0;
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
        return std::max<int>(0, mmi.ptMinTrackSize.x);
    }
    return 0;
}

int queryWindowRequiredMinLogicalWidth(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return 0;
    if (!isWindowResizableOrMaximizable(hwnd)) {
        return queryFixedWindowRequiredLogicalWidth(hwnd);
    }
    const int minPhys = queryWindowMinTrackWidthPhys(hwnd);
    if (minPhys <= 360) return 0;
    const double curScale = queryWindowMonitorScale(hwnd);
    return static_cast<int>(std::ceil(static_cast<double>(minPhys) / std::max(1.0, curScale))) + 8;
}

// Positions `hwnd` so its *visible* DWM frame (`DWMWA_EXTENDED_FRAME_BOUNDS`) lands pixel-exact
// on `targetVis` — compensating out Windows 10/11's ~7px invisible resize shadow borders!
void placeWindowExactVisiblePhys(HWND hwnd, const StageRect& targetVis, bool activate) {
    if (!hwnd || !IsWindow(hwnd) || !targetVis.valid()) return;
    if (IsIconic(hwnd) || IsZoomed(hwnd)) {
        ShowWindow(hwnd, SW_RESTORE);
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

    SetWindowPos(
        hwnd,
        HWND_TOP,
        rawX,
        rawY,
        rawW,
        rawH,
        SWP_SHOWWINDOW | (activate ? 0 : SWP_NOACTIVATE));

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

SavedWinPlacementRecord recordBeforeStagedLocked(CoordinatorState& st, HWND hwnd) {
    const uintptr_t key = reinterpret_cast<uintptr_t>(hwnd);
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
    if (!rec.rawRect.valid()) {
        rec.rawRect = StageRect{100, 100, 1100, 760};
    }

    st.savedPlacements[key] = rec;
    return rec;
}

void restoreSavedWindowRecord(const SavedWinPlacementRecord& rec, const std::optional<StageRect>& fallbackFrame, std::optional<bool> wasMin, std::optional<bool> wasMax) {
    if (!rec.hwnd || !IsWindow(rec.hwnd)) return;

    const bool restoreMin = wasMin.value_or(rec.wasMinimized);
    const bool restoreMax = wasMax.value_or(rec.wasZoomed);
    const StageRect targetFrame = (rec.rawRect.valid()) ? rec.rawRect : fallbackFrame.value_or(StageRect{100, 100, 1100, 760});

    if (IsZoomed(rec.hwnd) || IsIconic(rec.hwnd)) {
        ShowWindow(rec.hwnd, SW_RESTORE);
    }
    SetWindowPos(
        rec.hwnd,
        rec.wasTopmost ? HWND_TOPMOST : nullptr,
        targetFrame.x,
        targetFrame.y,
        std::max(120, targetFrame.width),
        std::max(80, targetFrame.height),
        (rec.wasTopmost ? 0 : SWP_NOZORDER) | SWP_NOACTIVATE);

    if (restoreMax) {
        ShowWindow(rec.hwnd, SW_SHOWMAXIMIZED);
    } else if (restoreMin) {
        ShowWindow(rec.hwnd, SW_MINIMIZE);
    }
}

// Places primary window (and optional vertical snap secondary window) onto `disp`
// and returns the exact physical `shownArea` to stream (guaranteed zero black bars!).
StageRect layoutStagedWindowsOnDisplayLocked(CoordinatorState& st) {
    StageDisplayManagerWin::instance().hideVirtualDisplaySecondaryTaskbars(st.display.hMonitor);
    st.display = StageDisplayManagerWin::instance().currentSnapshot();
    const StageRect work = st.display.physicalMonitorRect();

    if (!st.primaryHwnd || !IsWindow(st.primaryHwnd)) {
        st.physShownArea = work;
        return work;
    }

    // Vertical Snap Split mode: two windows stacked seamlessly edge-to-edge on the virtual display!
    if (st.secondaryHwnd && IsWindow(st.secondaryHwnd) && st.secondaryHwnd != st.primaryHwnd) {
        pushOtherStagedWindowsToBottom(st, st.primaryHwnd, st.secondaryHwnd);

        const double ratio = std::clamp(st.splitRatio, 0.25, 0.75);
        const int topH = std::clamp(static_cast<int>(std::lround(work.height * ratio)), 160, std::max(160, work.height - 160));
        const int botH = std::max(120, work.height - topH);

        const StageRect topTarget{work.x, work.y, work.width, topH};
        const StageRect botTarget{work.x, work.y + topH, work.width, botH};

        placeWindowExactVisiblePhys(st.secondaryHwnd, botTarget, false);
        raiseWindowToTopOfBand(st.secondaryHwnd);
        placeWindowExactVisiblePhys(st.primaryHwnd, topTarget, false);
        raiseWindowToTopOfBand(st.primaryHwnd);
        unlockForegroundAndActivate(st.primaryHwnd);

        st.physShownArea = StageRect{work.x, work.y, work.width & ~1, work.height & ~1};
        return st.physShownArea;
    }

    // Single-window Super-Stage mode:
    // 1. Standard resizable/maximizable window -> full-bleed on `work` (0 DWM shadow, 0 black bars!).
    if (isWindowResizableOrMaximizable(st.primaryHwnd)) {
        const HMONITOR curMon = MonitorFromWindow(st.primaryHwnd, MONITOR_DEFAULTTONULL);
        if (curMon && curMon == st.display.hMonitor && !IsIconic(st.primaryHwnd)) {
            const StageRect curVis = getWindowVisibleBoundsPhys(st.primaryHwnd);
            if (curVis.valid() &&
                std::abs(curVis.x - work.x) <= 4 &&
                std::abs(curVis.y - work.y) <= 4 &&
                std::abs(curVis.width - work.width) <= 4 &&
                std::abs(curVis.height - work.height) <= 4) {
                // Fast-path (<3ms): already positioned full-bleed on our virtual Stage monitor
                // (either via SW_MAXIMIZE or placeWindowExactVisiblePhys)! Zero resize/relayout passes!
                raiseWindowToTopOfBand(st.primaryHwnd);
                unlockForegroundAndActivate(st.primaryHwnd);
                st.physShownArea = StageRect{work.x, work.y, work.width & ~1, work.height & ~1};
                return st.physShownArea;
            }
        }

        const StageRect dispWorkArea = st.display.physicalWorkRect();
        const bool workMatchesFullMonitor =
            std::abs(dispWorkArea.x - work.x) <= 4 &&
            std::abs(dispWorkArea.y - work.y) <= 4 &&
            std::abs(dispWorkArea.width - work.width) <= 4 &&
            std::abs(dispWorkArea.height - work.height) <= 4;

        if (workMatchesFullMonitor && (GetWindowLongPtrW(st.primaryHwnd, GWL_STYLE) & WS_MAXIMIZEBOX) != 0) {
            if (IsIconic(st.primaryHwnd) || IsZoomed(st.primaryHwnd)) {
                ShowWindow(st.primaryHwnd, SW_RESTORE);
            }
            // Move center onto the virtual display first so `SW_MAXIMIZE` targets our virtual monitor
            const int initW = std::min(work.width, std::max(320, work.width - 40));
            const int initH = std::min(work.height, std::max(240, work.height - 40));
            SetWindowPos(
                st.primaryHwnd,
                HWND_TOP,
                work.x + (work.width - initW) / 2,
                work.y + (work.height - initH) / 2,
                initW,
                initH,
                SWP_SHOWWINDOW);

            ShowWindow(st.primaryHwnd, SW_MAXIMIZE);
            const StageRect maxVis = getWindowVisibleBoundsPhys(st.primaryHwnd);
            if (maxVis.valid() && (std::abs(maxVis.width - work.width) > 4 || std::abs(maxVis.height - work.height) > 4)) {
                ShowWindow(st.primaryHwnd, SW_RESTORE);
                placeWindowExactVisiblePhys(st.primaryHwnd, work, true);
            }
        } else {
            // Secondary taskbar rcWork differs from full monitor rect: size directly to `work` in 1 step!
            placeWindowExactVisiblePhys(st.primaryHwnd, work, true);
        }
        raiseWindowToTopOfBand(st.primaryHwnd);
        unlockForegroundAndActivate(st.primaryHwnd);

        const StageRect vis = getWindowVisibleBoundsPhys(st.primaryHwnd);
        // If an app enforced a smaller max-size or wider min-size than `work`, stream its exact visible bounds
        // (intersected with the virtual monitor) so there are NEVER black/desktop wallpaper bars!
        if (vis.valid() && (std::abs(vis.width - work.width) > 16 || std::abs(vis.height - work.height) > 16)) {
            const StageRect mon = st.display.physicalMonitorRect();
            const int ix = std::max(mon.x, vis.x);
            const int iy = std::max(mon.y, vis.y);
            const int ir = std::min(mon.x + mon.width, vis.x + vis.width);
            const int ib = std::min(mon.y + mon.height, vis.y + vis.height);
            if (ir - ix >= 120 && ib - iy >= 120) {
                st.physShownArea = StageRect{ix, iy, (ir - ix) & ~1, (ib - iy) & ~1};
                return st.physShownArea;
            }
        }
        st.physShownArea = StageRect{work.x, work.y, work.width & ~1, work.height & ~1};
        return st.physShownArea;
    }

    // 2. Fixed-size dialog / non-resizable window -> center on virtual display and crop `sourceRect` tightly to its visible frame!
    pushOtherStagedWindowsToBottom(st, st.primaryHwnd);
    if (IsIconic(st.primaryHwnd)) {
        ShowWindow(st.primaryHwnd, SW_RESTORE);
    }
    const StageRect raw = getWindowRawRectPhys(st.primaryHwnd);
    const int cx = work.x + std::max(0, (work.width - raw.width) / 2);
    const int cy = work.y + std::max(0, (work.height - raw.height) / 2);
    SetWindowPos(st.primaryHwnd, HWND_TOP, cx, cy, raw.width, raw.height, SWP_NOSIZE | SWP_SHOWWINDOW);

    // Re-center after crossing onto the virtual display in case Per-Monitor DPI scaling changed physical dimensions!
    const StageRect rawAfter = getWindowRawRectPhys(st.primaryHwnd);
    const StageRect visAfterMove = getWindowVisibleBoundsPhys(st.primaryHwnd);
    if (rawAfter.valid() && visAfterMove.valid()) {
        const int padL = visAfterMove.x - rawAfter.x;
        const int padT = visAfterMove.y - rawAfter.y;
        const int targetVisX = work.x + std::max(0, (work.width - visAfterMove.width) / 2);
        const int targetVisY = work.y + std::max(0, (work.height - visAfterMove.height) / 2);
        SetWindowPos(
            st.primaryHwnd,
            HWND_TOP,
            targetVisX - padL,
            targetVisY - padT,
            rawAfter.width,
            rawAfter.height,
            SWP_NOSIZE | SWP_SHOWWINDOW);
    }
    raiseWindowToTopOfBand(st.primaryHwnd);
    unlockForegroundAndActivate(st.primaryHwnd);

    StageRect vis = getWindowVisibleBoundsPhys(st.primaryHwnd);
    const StageRect mon = st.display.physicalMonitorRect();
    const int ix = std::clamp(vis.x, mon.x, mon.x + mon.width - 64);
    const int iy = std::clamp(vis.y, mon.y, mon.y + mon.height - 64);
    const int iw = std::max(64, std::min(vis.width, (mon.x + mon.width) - ix) & ~1);
    const int ih = std::max(64, std::min(vis.height, (mon.y + mon.height) - iy) & ~1);
    st.physShownArea = StageRect{ix, iy, iw, ih};
    return st.physShownArea;
}

HWND pickInitialStageWindow(const std::optional<std::string>& targetWindowId, uint32_t targetPid) {
    if (targetWindowId.has_value() && !targetWindowId->empty()) {
        if (HWND h = parseStageHwnd(*targetWindowId); h && isStandardStageCandidateWindow(h, true)) {
            return h;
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
    if (fg && isStandardStageCandidateWindow(fg, false)) {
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
    out.bridge = st.bridge;
    out.display = st.display;
    out.physShownArea = st.physShownArea;
    out.primaryHwnd = st.primaryHwnd;
    out.primaryPid = st.primaryPid;
    out.secondaryHwnd = st.secondaryHwnd;
    out.secondaryPid = st.secondaryPid;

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

    st.active = false;
    st.primaryHwnd = nullptr;
    st.primaryPid = 0;
    st.primaryAppName.clear();
    st.primaryBundleId.clear();
    st.secondaryHwnd = nullptr;
    st.secondaryPid = 0;
    st.secondaryAppName.clear();
    st.splitRatio = 0.5;
    st.lastActivePaneHwnd = nullptr;
    st.lastRemoteLaunchMs = 0;
    st.suppressObserverAdoptUntilMs = 0;
    st.sessionMinLogicalWidth = 0;
    st.pendingLaunchStemLower.clear();
    st.physShownArea = StageRect{};
    st.display = StageDisplaySnapshot{};
    return work;
}

void executeTeardownUnlocked(const PendingTeardownWork& work) {
    StageObserverManagerWin::instance().stopObserving();
    StageProcessAudioWin::instance().stop();
    StageInputManagerWin::instance().releaseAllTouchContacts();
    StageInputManagerWin::instance().restoreHeldKeyboardLayout();
    StagePrivacyCoverManagerWin::instance().teardown();

    for (const auto& rec : work.records) {
        restoreSavedWindowRecord(rec, std::nullopt, std::nullopt, std::nullopt);
    }

    if (work.bridge.updateStreamStageTarget) {
        work.bridge.updateStreamStageTarget("", std::nullopt, 0, 0);
    }
    StageDisplayManagerWin::instance().teardown();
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
    HWND toActivate = nullptr;
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        if (st.secondaryHwnd && IsWindow(st.secondaryHwnd)) {
            const StageRect secVis = getWindowVisibleBoundsPhys(st.secondaryHwnd);
            if (physPt.y >= secVis.y) {
                toActivate = st.secondaryHwnd;
            } else {
                toActivate = st.primaryHwnd;
            }
        } else {
            toActivate = st.primaryHwnd;
        }
        if (toActivate) {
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
    auto& st = coordState();
    std::unique_lock<std::mutex> lock(st.mu);

    StageConfigureResponse resp{};
    if (req.stageMode == "desktop") {
        const auto td = detachTeardownStateLocked(st);
        lock.unlock();
        executeTeardownUnlocked(td);
        resp.ok = true;
        resp.mode = "desktop";
        resp.backend = "desktop";
        resp.privacyCoverActive = false;
        return resp;
    }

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

    HWND candidate = st.active ? st.primaryHwnd : nullptr;
    if (req.targetWindowId.has_value() || req.targetPid > 0 || !candidate || !IsWindow(candidate)) {
        candidate = pickInitialStageWindow(req.targetWindowId, req.targetPid);
    }

    std::optional<SavedWinPlacementRecord> savedRec;
    if (candidate && IsWindow(candidate)) {
        savedRec = recordBeforeStagedLocked(st, candidate);
        st.sessionMinLogicalWidth = std::max(st.sessionMinLogicalWidth, queryWindowRequiredMinLogicalWidth(candidate));
    }
    const int minLogicalWidthHint = st.sessionMinLogicalWidth;

    StageDisplaySnapshot dispSnap{};
    std::string dispErr;
    if (!StageDisplayManagerWin::instance().ensureDisplay(
            st.viewport,
            st.targetFps,
            minLogicalWidthHint,
            dispSnap,
            dispErr)) {
        const auto td = detachTeardownStateLocked(st);
        lock.unlock();
        executeTeardownUnlocked(td);
        resp.ok = false;
        resp.mode = "desktop";
        resp.backend = "desktop";
        resp.error = dispErr.empty() ? "win_idd_display_failed" : dispErr;
        return resp;
    }

    st.active = true;
    st.display = dispSnap;
    st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 1200;

    if (candidate && IsWindow(candidate)) {
        st.primaryHwnd = candidate;
        st.lastActivePaneHwnd = candidate;
        uint32_t pid = 0;
        resolveEffectiveWindowProcess(candidate, pid, st.primaryAppName, st.primaryBundleId);
        st.primaryPid = pid;
    } else {
        st.primaryHwnd = nullptr;
        st.lastActivePaneHwnd = nullptr;
        st.primaryPid = 0;
        st.primaryAppName.clear();
        st.primaryBundleId.clear();
    }

    pushOtherStagedWindowsToBottom(st, st.primaryHwnd, st.secondaryHwnd);
    layoutStagedWindowsOnDisplayLocked(st);
    const bool coverActive = StagePrivacyCoverManagerWin::instance().setEnabled(req.privacyCover);
    const auto sync = prepareSubsystemSyncLocked(st);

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
    }
    resp.dpiScalePercent = st.display.dpiScalePercent;
    resp.refreshRate = st.display.refreshHz;
    resp.nativeTouch = StageInputManagerWin::instance().isNativeTouchAvailable();
    resp.shownArea = st.physShownArea;
    resp.privacyCoverActive = coverActive;
    if (savedRec.has_value()) {
        resp.originalFrame = savedRec->rawRect;
        resp.wasMinimized = savedRec->wasMinimized;
        resp.wasFullScreen = savedRec->wasZoomed;
    }
    lock.unlock();
    applySubsystemSyncUnlocked(sync);
    return resp;
}

StageWindowActionResponse StageCoordinatorWin::windowAction(const StageWindowActionRequest& req) {
    auto& st = coordState();
    std::unique_lock<std::mutex> lock(st.mu);

    StageWindowActionResponse resp{};
    resp.action = req.action;

    if (req.action == "restore") {
        HWND hwnd = parseStageHwnd(req.windowId);
        if (hwnd) {
            const uintptr_t key = reinterpret_cast<uintptr_t>(hwnd);
            if (auto it = st.savedPlacements.find(key); it != st.savedPlacements.end()) {
                restoreSavedWindowRecord(it->second, req.originalFrame, req.wasMinimized, req.wasFullScreen);
                st.savedPlacements.erase(it);
            } else {
                SavedWinPlacementRecord tmp{};
                tmp.hwnd = hwnd;
                tmp.rawRect = req.originalFrame.value_or(StageRect{100, 100, 1100, 760});
                restoreSavedWindowRecord(tmp, req.originalFrame, req.wasMinimized, req.wasFullScreen);
            }
        }
        resp.ok = true;
        resp.windowId = req.windowId;
        return resp;
    }

    if (req.action == "close") {
        HWND target = !req.windowId.empty() ? parseStageHwnd(req.windowId) : st.primaryHwnd;
        if (!target || !IsWindow(target)) {
            resp.ok = false;
            resp.error = "window_not_found";
            return resp;
        }
        uint32_t pid = 0;
        std::string dummyApp, dummyExe;
        resolveEffectiveWindowProcess(target, pid, dummyApp, dummyExe);
        st.savedPlacements.erase(reinterpret_cast<uintptr_t>(target));
        PendingSubsystemSync closeSync{};
        if (target == st.secondaryHwnd) {
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
            if (st.lastActivePaneHwnd == target) st.lastActivePaneHwnd = st.primaryHwnd;
            if (st.active) {
                layoutStagedWindowsOnDisplayLocked(st);
                closeSync = prepareSubsystemSyncLocked(st);
            }
        } else if (target == st.primaryHwnd) {
            st.primaryHwnd = nullptr;
            st.primaryPid = 0;
            st.primaryAppName.clear();
            st.primaryBundleId.clear();
            if (st.lastActivePaneHwnd == target) st.lastActivePaneHwnd = st.secondaryHwnd;
        }
        lock.unlock();
        applySubsystemSyncUnlocked(closeSync);
        PostMessageW(target, WM_CLOSE, 0, 0);
        resp.ok = true;
        resp.windowId = formatStageHwnd(target);
        resp.pid = pid;
        return resp;
    }

    if (req.viewportPoints.has_value()) {
        st.viewport = *req.viewportPoints;
    }

    if (!st.active || !st.display.active) {
        std::string dispErr;
        if (!StageDisplayManagerWin::instance().ensureDisplay(st.viewport, st.targetFps, 0, st.display, dispErr)) {
            resp.ok = false;
            resp.error = dispErr.empty() ? "win_idd_display_failed" : dispErr;
            return resp;
        }
        st.active = true;
    }

    if (req.action == "unsnap_secondary") {
        if (st.secondaryHwnd && IsWindow(st.secondaryHwnd)) {
            const uintptr_t key = reinterpret_cast<uintptr_t>(st.secondaryHwnd);
            if (auto it = st.savedPlacements.find(key); it != st.savedPlacements.end()) {
                restoreSavedWindowRecord(it->second, std::nullopt, std::nullopt, std::nullopt);
                st.savedPlacements.erase(it);
            }
        }
        st.secondaryHwnd = nullptr;
        st.secondaryPid = 0;
        st.secondaryAppName.clear();
        st.splitRatio = 0.5;
        st.lastActivePaneHwnd = st.primaryHwnd;
        st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 700;
        layoutStagedWindowsOnDisplayLocked(st);
        const auto sync = prepareSubsystemSyncLocked(st);

        resp.ok = true;
        resp.backend = "win_idd_virtual_display";
        resp.windowId = formatStageHwnd(st.primaryHwnd);
        resp.pid = st.primaryPid;
        resp.secondaryWindowId = std::string{}; // null
        resp.displayId = st.display.displayId;
        resp.shownArea = st.physShownArea;
        lock.unlock();
        applySubsystemSyncUnlocked(sync);
        return resp;
    }

    if (req.action == "snap_secondary") {
        HWND sec = !req.windowId.empty() ? parseStageHwnd(req.windowId) : pickInitialStageWindow(std::nullopt, req.pid);
        if (!sec || !IsWindow(sec) || sec == st.primaryHwnd) {
            resp.ok = false;
            resp.error = "secondary_window_not_found";
            return resp;
        }
        const auto savedSec = recordBeforeStagedLocked(st, sec);
        st.secondaryHwnd = sec;
        uint32_t sPid = 0;
        std::string sExe;
        resolveEffectiveWindowProcess(sec, sPid, st.secondaryAppName, sExe);
        st.secondaryPid = sPid;
        st.splitRatio = std::clamp(req.splitRatio.value_or(0.5), 0.25, 0.75);
        st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 700;

        layoutStagedWindowsOnDisplayLocked(st);
        const auto sync = prepareSubsystemSyncLocked(st);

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
        lock.unlock();
        applySubsystemSyncUnlocked(sync);
        return resp;
    }

    if (req.action == "open_app" || req.action == "new_window") {
        const std::string targetSpec = !req.bundleId.empty()
            ? req.bundleId
            : (!req.appId.empty() ? req.appId : req.appName);
        if (targetSpec.empty()) {
            resp.ok = false;
            resp.error = "missing_app_target";
            return resp;
        }
        const uint64_t nowMs = stageMonotonicMs();
        st.lastRemoteInteractionMs.store(nowMs, std::memory_order_relaxed);
        st.lastRemoteLaunchMs = nowMs;
        st.pendingLaunchStemLower = normalizeAppStemLower(!req.appName.empty() ? req.appName : targetSpec);
        const std::string curDispId = st.display.displayId;
        const auto launchFn = st.bridge.launchInteractiveTarget;
        lock.unlock();
        bool launched = false;
        if (launchFn) {
            launched = launchFn(stageUtf8ToWide(targetSpec), false);
        }
        if (!launched) {
            resp.ok = false;
            resp.error = "open_app_launch_failed";
            return resp;
        }
        resp.ok = true;
        resp.backend = "win_idd_virtual_display";
        resp.appName = req.appName;
        resp.bundleId = targetSpec;
        resp.displayId = curDispId;
        return resp;
    }

    // Default: `focus`
    HWND target = !req.windowId.empty() ? parseStageHwnd(req.windowId) : pickInitialStageWindow(std::nullopt, req.pid);
    if (!target || !IsWindow(target)) {
        resp.ok = false;
        resp.error = "window_not_found";
        return resp;
    }

    // If user focuses the currently snapped secondary window as primary, promote it cleanly
    if (target == st.secondaryHwnd) {
        st.secondaryHwnd = nullptr;
        st.secondaryPid = 0;
        st.secondaryAppName.clear();
    }

    HWND prevPrimary = st.primaryHwnd;
    if (prevPrimary && prevPrimary != target && prevPrimary != st.secondaryHwnd && IsWindow(prevPrimary)) {
        pushWindowToBottom(prevPrimary);
    }

    const int reqLogicalW = queryWindowRequiredMinLogicalWidth(target);
    const int curDispLogicalW = static_cast<int>(
        std::floor(static_cast<double>(st.display.physWidth) / std::max(1.0, st.display.scaleFactor)));
    if (reqLogicalW > st.sessionMinLogicalWidth && reqLogicalW > curDispLogicalW && curDispLogicalW > 0) {
        st.sessionMinLogicalWidth = reqLogicalW;
        std::string dispErr;
        StageDisplayManagerWin::instance().ensureDisplay(st.viewport, st.targetFps, st.sessionMinLogicalWidth, st.display, dispErr);
    }

    const auto savedRec = recordBeforeStagedLocked(st, target);
    st.primaryHwnd = target;
    st.lastActivePaneHwnd = target;
    st.suppressObserverAdoptUntilMs = stageMonotonicMs() + 450;
    uint32_t pid = 0;
    resolveEffectiveWindowProcess(target, pid, st.primaryAppName, st.primaryBundleId);
    st.primaryPid = pid;

    layoutStagedWindowsOnDisplayLocked(st);
    const auto sync = prepareSubsystemSyncLocked(st);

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
    }
    resp.dpiScalePercent = st.display.dpiScalePercent;
    resp.refreshRate = st.display.refreshHz;
    resp.nativeTouch = StageInputManagerWin::instance().isNativeTouchAvailable();
    resp.displayId = st.display.displayId;
    resp.shownArea = st.physShownArea;
    resp.originalFrame = savedRec.rawRect;
    resp.wasMinimized = savedRec.wasMinimized;
    resp.wasFullScreen = savedRec.wasZoomed;
    lock.unlock();
    applySubsystemSyncUnlocked(sync);
    return resp;
}

void StageCoordinatorWin::onObserverWindowClosed(HWND closedHwnd) {
    StageEventPayload ev{};
    PendingSubsystemSync sync{};
    bool shouldEmit = false;
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active) return;
        st.savedPlacements.erase(reinterpret_cast<uintptr_t>(closedHwnd));

        if (st.secondaryHwnd && closedHwnd == st.secondaryHwnd) {
            ev.eventKind = "window_closed";
            ev.windowId = formatStageHwnd(closedHwnd);
            ev.pid = st.secondaryPid;
            ev.appName = st.secondaryAppName;
            ev.secondaryWindowId = std::string{}; // null
            st.secondaryHwnd = nullptr;
            st.secondaryPid = 0;
            st.secondaryAppName.clear();
            st.splitRatio = 0.5;
            st.lastActivePaneHwnd = st.primaryHwnd;
            layoutStagedWindowsOnDisplayLocked(st);
            sync = prepareSubsystemSyncLocked(st);
            shouldEmit = true;
        } else if (closedHwnd == st.primaryHwnd) {
            ev.eventKind = "window_closed";
            ev.windowId = formatStageHwnd(closedHwnd);
            ev.pid = st.primaryPid;
            ev.appName = st.primaryAppName;
            ev.bundleId = st.primaryBundleId;
            st.primaryHwnd = nullptr;
            st.primaryPid = 0;
            st.primaryAppName.clear();
            st.primaryBundleId.clear();
            st.lastActivePaneHwnd = st.secondaryHwnd;
            shouldEmit = true;
        }
    }
    applySubsystemSyncUnlocked(sync);
    if (shouldEmit) {
        if (const auto& br = bridge(); br.emitStageEvent) {
            br.emitStageEvent(ev);
        }
    }
}

void StageCoordinatorWin::onObserverLocationChanged(HWND movedHwnd) {
    StageEventPayload ev{};
    PendingSubsystemSync sync{};
    bool changed = false;
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active || movedHwnd != st.primaryHwnd || st.secondaryHwnd != nullptr) return;
        if (IsZoomed(movedHwnd)) return; // Maximized windows stay pinned to full work area
        const StageRect prev = st.physShownArea;
        const StageRect next = layoutStagedWindowsOnDisplayLocked(st);
        if (next != prev) {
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
    applySubsystemSyncUnlocked(sync);
    if (changed) {
        if (const auto& br = bridge(); br.emitStageEvent) {
            br.emitStageEvent(ev);
        }
    }
}

namespace {

bool tryAdoptObserverWindow(HWND candHwnd, bool isForegroundEvent) {
    if (!candHwnd || !IsWindow(candHwnd)) return false;
    StageEventPayload ev{};
    PendingSubsystemSync sync{};
    bool switched = false;
    {
        auto& st = coordState();
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.active || !st.display.active) return false;
        if (candHwnd == st.primaryHwnd || candHwnd == st.secondaryHwnd) return false;
        if (!isStandardStageCandidateWindow(candHwnd, false)) return false;

        HMONITOR mon = MonitorFromWindow(candHwnd, MONITOR_DEFAULTTONULL);
        const bool alreadyOnStageMon = (mon && StageDisplayManagerWin::instance().isOurVirtualMonitor(mon));

        const uint64_t nowMs = stageMonotonicMs();
        const uint64_t lastRemote = st.lastRemoteInteractionMs.load(std::memory_order_relaxed);
        const uint64_t sinceRemoteMs = (lastRemote > 0 && nowMs >= lastRemote) ? (nowMs - lastRemote) : 999999;
        const uint64_t sinceLaunchMs = (st.lastRemoteLaunchMs > 0 && nowMs >= st.lastRemoteLaunchMs) ? (nowMs - st.lastRemoteLaunchMs) : 999999;

        const bool wasPreviouslyStaged =
            st.savedPlacements.find(reinterpret_cast<uintptr_t>(candHwnd)) != st.savedPlacements.end();

        uint32_t candPid = 0;
        std::string candApp, candExe;
        resolveEffectiveWindowProcess(candHwnd, candPid, candApp, candExe);
        const std::string candStem = normalizeAppStemLower(!candApp.empty() ? candApp : candExe);
        const std::string primStem = normalizeAppStemLower(st.primaryAppName);

        wchar_t titleBuf[256]{};
        const int tLen = GetWindowTextW(candHwnd, titleBuf, 255);
        const std::string titleLower = tLen > 0 ? stageToLowerAscii(stageWideToUtf8(std::wstring(titleBuf, tLen))) : "";

        auto stemMatchesAlias = [&](const std::string& launchStem, const std::string& cStem) -> bool {
            if (launchStem.empty()) return false;
            if (!cStem.empty() && (cStem.find(launchStem) != std::string::npos || launchStem.find(cStem) != std::string::npos)) {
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

        const bool matchesPendingLaunch =
            sinceLaunchMs <= 8000 &&
            stemMatchesAlias(st.pendingLaunchStemLower, candStem);

        // Background windows that were ALREADY staged earlier in this session must NEVER auto-hijack
        // Stage when DWM reshuffles Z-order during rotation, split-screen, or fixed-dialog layout!
        if (wasPreviouslyStaged && !matchesPendingLaunch) {
            if (alreadyOnStageMon) {
                pushWindowToBottom(candHwnd);
                if (st.secondaryHwnd && IsWindow(st.secondaryHwnd)) {
                    raiseWindowToTopOfBand(st.secondaryHwnd);
                }
                if (st.primaryHwnd && IsWindow(st.primaryHwnd)) {
                    raiseWindowToTopOfBand(st.primaryHwnd);
                }
            }
            return false;
        }

        if (nowMs < st.suppressObserverAdoptUntilMs && !matchesPendingLaunch) {
            return false;
        }

        if (!alreadyOnStageMon) {
            // Physical monitor interactions NEVER hijack the mobile Stage!
            // Only pull a cross-monitor window onto Stage if it is a newly spawned standard window
            // triggered by a recent remote Stage shortcut/menu/click (`<= 3.5s`) or Launcher `open_app`/`new_window` (`<= 8s`).
            const bool sameAppRemoteSpawn =
                !wasPreviouslyStaged &&
                (sinceRemoteMs <= 3500 || sinceLaunchMs <= 8000) &&
                (candPid == st.primaryPid ||
                 (st.secondaryPid != 0 && candPid == st.secondaryPid) ||
                 (!candStem.empty() && candStem == primStem));

            const bool crossAppRemoteSpawn =
                !wasPreviouslyStaged &&
                sinceRemoteMs <= 2600 &&
                (isForegroundEvent || GetForegroundWindow() == candHwnd);

            if (!matchesPendingLaunch && !sameAppRemoteSpawn && !crossAppRemoteSpawn) {
                return false;
            }
        }

        HWND prevPrimary = st.primaryHwnd;
        if (prevPrimary && prevPrimary != candHwnd && prevPrimary != st.secondaryHwnd && IsWindow(prevPrimary)) {
            pushWindowToBottom(prevPrimary);
        }

        const auto savedRec = recordBeforeStagedLocked(st, candHwnd);
        st.primaryHwnd = candHwnd;
        st.lastActivePaneHwnd = candHwnd;
        uint32_t pid = 0;
        resolveEffectiveWindowProcess(candHwnd, pid, st.primaryAppName, st.primaryBundleId);
        st.primaryPid = pid;
        st.lastRemoteLaunchMs = 0;
        st.pendingLaunchStemLower.clear();

        layoutStagedWindowsOnDisplayLocked(st);
        sync = prepareSubsystemSyncLocked(st);

        ev.eventKind = "focus_changed";
        ev.windowId = formatStageHwnd(st.primaryHwnd);
        ev.pid = st.primaryPid;
        ev.appName = st.primaryAppName;
        ev.bundleId = st.primaryBundleId;
        ev.shownArea = st.physShownArea;
        ev.originalFrame = savedRec.rawRect;
        ev.wasMinimized = savedRec.wasMinimized;
        ev.wasFullScreen = savedRec.wasZoomed;
        switched = true;
    }
    applySubsystemSyncUnlocked(sync);
    if (switched) {
        if (const auto& br = StageCoordinatorWin::instance().bridge(); br.emitStageEvent) {
            br.emitStageEvent(ev);
        }
    }
    return switched;
}

} // namespace

void StageCoordinatorWin::onObserverForegroundChanged(HWND fgHwnd) {
    tryAdoptObserverWindow(fgHwnd, true);
}

void StageCoordinatorWin::onObserverWindowShown(HWND shownHwnd) {
    tryAdoptObserverWindow(shownHwnd, false);
}

void StageCoordinatorWin::shutdown() {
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
