#include "stage_win_common.h"

#include <objbase.h>
#include <oleauto.h>
#include <uiautomation.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <deque>
#include <mutex>
#include <thread>
#include <vector>

namespace orbis_stage_win {

namespace {

constexpr UINT kWmObsUpdateTarget = WM_USER + 201;
constexpr UINT kWmObsStop = WM_USER + 202;
constexpr UINT kWmObsScheduleCursor = WM_USER + 203;
constexpr UINT kWmObsDrainEvents = WM_USER + 204;
constexpr UINT_PTR kTimerTextFocus = 1;
constexpr UINT_PTR kTimerLocation = 2;
constexpr UINT_PTR kTimerCursorSample = 3;
constexpr UINT_PTR kTimerAdoptCheck = 4;
constexpr UINT_PTR kTimerTaskbarSweep = 5;

enum class DeferredObsEventKind : uint8_t {
    WindowClosed,
    WindowHidden,
    WindowShown,
    ForegroundChanged,
    SecondaryTaskbar,
};

struct DeferredObsEvent {
    DeferredObsEventKind kind = DeferredObsEventKind::ForegroundChanged;
    HWND hwnd = nullptr;
};

struct DelayedAdoptItem {
    HWND hwnd = nullptr;
    bool fromShow = false;
};

struct ObserverTargetConfig {
    bool active = false;
    HWND primaryHwnd = nullptr;
    uint32_t primaryPid = 0;
    DWORD primaryTid = 0;
    HWND secondaryHwnd = nullptr;
    uint32_t secondaryPid = 0;
    DWORD secondaryTid = 0;
    StageDisplaySnapshot display{};
    StageRect physShownArea{};
};

struct ObserverInternal {
    std::mutex lifecycleMu;
    std::mutex mu;
    ObserverTargetConfig target{};
    HWND pendingLocationHwnd = nullptr;
    std::deque<DeferredObsEvent> deferredEvents;
    std::vector<DelayedAdoptItem> pendingDelayedAdopts;
    bool drainPosted = false;
    int taskbarSweepStep = 0;

    bool hasLastTextFocus = false;
    std::string lastTextFocusWindowId;
    bool lastTextFocused = false;
    std::optional<StageNormRect> lastCaretNormRect;

    std::thread staThread;
    std::atomic<DWORD> staThreadId{0};
    std::atomic<HWND> msgHwnd{nullptr};
    std::atomic<bool> threadReady{false};
    std::atomic<bool> running{false};
    std::atomic<bool> stopRequested{false};

    std::mutex cursorMu;
    std::string lastCursorShape;
    std::string lastCursorDisplayId;
};

ObserverInternal& obsState() {
    static auto* s = new ObserverInternal();
    return *s;
}

std::optional<StageNormRect> normalizePhysRectToShownArea(const RECT& rc, const StageRect& area) {
    if (area.width <= 0 || area.height <= 0) return std::nullopt;
    const int left = std::max<int>(rc.left, area.x);
    const int top = std::max<int>(rc.top, area.y);
    const int right = std::min<int>(std::max<int>(rc.right, rc.left + 2), area.x + area.width);
    const int bottom = std::min<int>(std::max<int>(rc.bottom, rc.top + 4), area.y + area.height);
    if (right <= left || bottom <= top) return std::nullopt;

    const double nx = std::clamp(((static_cast<double>(left - area.x)) / area.width) * 1000.0, 0.0, 1000.0);
    const double ny = std::clamp(((static_cast<double>(top - area.y)) / area.height) * 1000.0, 0.0, 1000.0);
    const double nw = std::clamp(((static_cast<double>(right - left)) / area.width) * 1000.0, 0.0, 1000.0 - nx);
    const double nh = std::clamp(((static_cast<double>(bottom - top)) / area.height) * 1000.0, 0.0, 1000.0 - ny);
    return StageNormRect{
        std::round(nx * 10.0) / 10.0,
        std::round(ny * 10.0) / 10.0,
        std::round(nw * 10.0) / 10.0,
        std::round(nh * 10.0) / 10.0,
    };
}

void inspectAndEmitTextFocusOnSta(IUIAutomation* uia) {
    ObserverTargetConfig cfg;
    {
        auto& st = obsState();
        std::lock_guard<std::mutex> lock(st.mu);
        cfg = st.target;
    }
    if (!cfg.active || !cfg.physShownArea.valid()) return;

    HWND fg = GetForegroundWindow();
    if (!fg || (fg != cfg.primaryHwnd && fg != cfg.secondaryHwnd)) {
        HWND rootOwner = fg ? GetAncestor(fg, GA_ROOTOWNER) : nullptr;
        if (!rootOwner || (rootOwner != cfg.primaryHwnd && rootOwner != cfg.secondaryHwnd)) {
            return;
        }
    }

    DWORD fgPid = 0;
    const DWORD fgTid = GetWindowThreadProcessId(fg, &fgPid);

    bool isTextFocused = false;
    bool isPassword = false;
    std::optional<RECT> caretPhysRect;

    if (uia) {
        IUIAutomationElement* focused = nullptr;
        if (SUCCEEDED(uia->GetFocusedElement(&focused)) && focused) {
            CONTROLTYPEID ctrlType = 0;
            focused->get_CurrentControlType(&ctrlType);
            BOOL pwd = FALSE;
            if (SUCCEEDED(focused->get_CurrentIsPassword(&pwd)) && pwd) {
                isPassword = true;
                isTextFocused = true;
            }

            if (ctrlType == UIA_EditControlTypeId || ctrlType == UIA_DocumentControlTypeId) {
                isTextFocused = true;
            }

            IUIAutomationValuePattern* valPat = nullptr;
            if (!isTextFocused &&
                SUCCEEDED(focused->GetCurrentPatternAs(
                    UIA_ValuePatternId,
                    __uuidof(IUIAutomationValuePattern),
                    reinterpret_cast<void**>(&valPat))) &&
                valPat) {
                BOOL readOnly = TRUE;
                if (SUCCEEDED(valPat->get_CurrentIsReadOnly(&readOnly)) && !readOnly) {
                    isTextFocused = true;
                }
                valPat->Release();
            }

            if (!isPassword) {
                IUIAutomationTextPattern2* tp2 = nullptr;
                if (SUCCEEDED(focused->GetCurrentPatternAs(
                        UIA_TextPattern2Id,
                        __uuidof(IUIAutomationTextPattern2),
                        reinterpret_cast<void**>(&tp2))) &&
                    tp2) {
                    isTextFocused = true;
                    BOOL isActive = FALSE;
                    IUIAutomationTextRange* caretRange = nullptr;
                    if (SUCCEEDED(tp2->GetCaretRange(&isActive, &caretRange)) && caretRange) {
                        SAFEARRAY* rects = nullptr;
                        if (SUCCEEDED(caretRange->GetBoundingRectangles(&rects)) && rects) {
                            LONG lb = 0, ub = -1;
                            SafeArrayGetLBound(rects, 1, &lb);
                            SafeArrayGetUBound(rects, 1, &ub);
                            if (ub - lb + 1 >= 4) {
                                double* data = nullptr;
                                if (SUCCEEDED(SafeArrayAccessData(rects, reinterpret_cast<void**>(&data))) && data) {
                                    caretPhysRect = RECT{
                                        static_cast<LONG>(std::lround(data[0])),
                                        static_cast<LONG>(std::lround(data[1])),
                                        static_cast<LONG>(std::lround(data[0] + std::max(2.0, data[2]))),
                                        static_cast<LONG>(std::lround(data[1] + std::max(8.0, data[3]))),
                                    };
                                    SafeArrayUnaccessData(rects);
                                }
                            }
                            SafeArrayDestroy(rects);
                        }
                        caretRange->Release();
                    }
                    tp2->Release();
                }
            }

            if (isTextFocused && !caretPhysRect.has_value()) {
                RECT elemRc{};
                if (SUCCEEDED(focused->get_CurrentBoundingRectangle(&elemRc)) &&
                    elemRc.right > elemRc.left && elemRc.bottom > elemRc.top) {
                    caretPhysRect = elemRc;
                }
            }
            focused->Release();
        }
    }

    // Win32 GUITHREADINFO caret fallback (classic Edit, RichEdit, console, custom IME hosts)
    if (fgTid != 0 && (!caretPhysRect.has_value() || !isTextFocused)) {
        GUITHREADINFO gti{};
        gti.cbSize = sizeof(gti);
        if (GetGUIThreadInfo(fgTid, &gti) && gti.hwndCaret &&
            (gti.rcCaret.bottom > gti.rcCaret.top || gti.rcCaret.right > gti.rcCaret.left)) {
            POINT tl{gti.rcCaret.left, gti.rcCaret.top};
            POINT br{std::max<LONG>(gti.rcCaret.right, gti.rcCaret.left + 2),
                     std::max<LONG>(gti.rcCaret.bottom, gti.rcCaret.top + 14)};
            if (ClientToScreen(gti.hwndCaret, &tl) && ClientToScreen(gti.hwndCaret, &br)) {
                isTextFocused = true;
                caretPhysRect = RECT{tl.x, tl.y, br.x, br.y};
            }
        }
    }

    StageEventPayload ev{};
    ev.eventKind = "text_focus";
    ev.windowId = formatStageHwnd(fg);
    ev.pid = fgPid;
    ev.focused = isTextFocused;
    if (isTextFocused && caretPhysRect.has_value()) {
        ev.caretNormRect = normalizePhysRectToShownArea(*caretPhysRect, cfg.physShownArea);
    }

    {
        auto& st = obsState();
        std::lock_guard<std::mutex> lock(st.mu);
        const bool sameCaret =
            ev.caretNormRect.has_value() == st.lastCaretNormRect.has_value() &&
            (!ev.caretNormRect.has_value() ||
             (std::abs(ev.caretNormRect->x - st.lastCaretNormRect->x) <= 2.0 &&
              std::abs(ev.caretNormRect->y - st.lastCaretNormRect->y) <= 2.0 &&
              std::abs(ev.caretNormRect->width - st.lastCaretNormRect->width) <= 2.0 &&
              std::abs(ev.caretNormRect->height - st.lastCaretNormRect->height) <= 2.0));
        if (st.hasLastTextFocus &&
            st.lastTextFocusWindowId == ev.windowId &&
            st.lastTextFocused == isTextFocused &&
            sameCaret) {
            return;
        }
        st.hasLastTextFocus = true;
        st.lastTextFocusWindowId = ev.windowId;
        st.lastTextFocused = isTextFocused;
        st.lastCaretNormRect = ev.caretNormRect;
    }

    if (const auto& br = StageCoordinatorWin::instance().bridge(); br.emitStageEvent) {
        br.emitStageEvent(ev);
    }
}

void enqueueDeferredObsEvent(
    ObserverInternal& st,
    HWND msgWnd,
    DeferredObsEventKind kind,
    HWND hwnd) {
    bool shouldPost = false;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (!st.target.active) {
            return;
        }
        if (!st.deferredEvents.empty() &&
            st.deferredEvents.back().kind == kind &&
            st.deferredEvents.back().hwnd == hwnd) {
            return;
        }
        if (st.deferredEvents.size() >= 128) {
            st.deferredEvents.pop_front();
        }
        st.deferredEvents.push_back(DeferredObsEvent{kind, hwnd});
        if (!st.drainPosted) {
            st.drainPosted = true;
            shouldPost = true;
        }
    }
    if (shouldPost && !PostMessageW(msgWnd, kWmObsDrainEvents, 0, 0)) {
        std::lock_guard<std::mutex> lock(st.mu);
        st.drainPosted = false;
    }
}

void queueDelayedAdoptCheckLocked(ObserverInternal& st, HWND hwnd, bool fromShow) {
    if (!hwnd) {
        return;
    }
    for (auto& item : st.pendingDelayedAdopts) {
        if (item.hwnd == hwnd) {
            item.fromShow = item.fromShow || fromShow;
            return;
        }
    }
    if (st.pendingDelayedAdopts.size() >= 32) {
        st.pendingDelayedAdopts.erase(st.pendingDelayedAdopts.begin());
    }
    st.pendingDelayedAdopts.push_back(DelayedAdoptItem{hwnd, fromShow});
}

void CALLBACK stageWinEventProc(
    HWINEVENTHOOK,
    DWORD event,
    HWND hwnd,
    LONG idObject,
    LONG,
    DWORD idEventThread,
    DWORD) {
    if (!hwnd) return;
    auto& st = obsState();
    HWND msgWnd = st.msgHwnd.load();
    if (!msgWnd) return;

    ObserverTargetConfig cfg;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        cfg = st.target;
    }
    if (!cfg.active) return;

    // Never invoke synchronous lifecycle/window-placement calls inside `WinEventProc`
    // (`KiUserCallbackDispatcher`), which can re-enter on `PeekMessageW` / `SendMessageTimeoutW`.
    // Defer all heavy StageCoordinator/StageDisplay work via `kWmObsDrainEvents` to top-level STA loop!
    if ((event == EVENT_OBJECT_CREATE ||
         event == EVENT_OBJECT_SHOW ||
         event == EVENT_OBJECT_LOCATIONCHANGE) &&
        idObject == OBJID_WINDOW) {
        wchar_t clsBuf[48]{};
        if (GetClassNameW(hwnd, clsBuf, 47) > 0 && _wcsicmp(clsBuf, L"Shell_SecondaryTrayWnd") == 0) {
            enqueueDeferredObsEvent(st, msgWnd, DeferredObsEventKind::SecondaryTaskbar, hwnd);
            SetTimer(msgWnd, kTimerTaskbarSweep, 25, nullptr);
            return;
        }
        if (event == EVENT_OBJECT_CREATE) {
            return;
        }
    }

    if (event == EVENT_OBJECT_DESTROY && idObject == OBJID_WINDOW) {
        if (hwnd == cfg.primaryHwnd || (cfg.secondaryHwnd && hwnd == cfg.secondaryHwnd)) {
            enqueueDeferredObsEvent(st, msgWnd, DeferredObsEventKind::WindowClosed, hwnd);
        } else if (
            cfg.primaryHwnd &&
            ((cfg.primaryTid != 0 && idEventThread == cfg.primaryTid) ||
             (cfg.secondaryTid != 0 && idEventThread == cfg.secondaryTid))) {
            {
                std::lock_guard<std::mutex> lock(st.mu);
                st.pendingLocationHwnd = cfg.primaryHwnd;
            }
            SetTimer(msgWnd, kTimerLocation, 45, nullptr);
        }
        return;
    }

    if (event == EVENT_OBJECT_HIDE &&
        idObject == OBJID_WINDOW &&
        (GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_CHILD) == 0) {
        enqueueDeferredObsEvent(st, msgWnd, DeferredObsEventKind::WindowHidden, hwnd);
        return;
    }

    // Note: on Win32, `GetParent(hwnd)` returns `GW_OWNER` (non-null!) for owned top-level modal
    // dialogs such as `#32770` File Open/Save pickers and `MessageBoxW`; check `WS_CHILD` instead!
    if (event == EVENT_OBJECT_SHOW &&
        idObject == OBJID_WINDOW &&
        (GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_CHILD) == 0) {
        if (StageCoordinatorWin::instance().isInternalRestoreInProgress()) {
            return;
        }
        StageCoordinatorWin::instance().noteObserverWindowShownFast(hwnd);
        enqueueDeferredObsEvent(st, msgWnd, DeferredObsEventKind::WindowShown, hwnd);
        {
            std::lock_guard<std::mutex> lock(st.mu);
            queueDelayedAdoptCheckLocked(st, hwnd, true);
        }
        SetTimer(msgWnd, kTimerAdoptCheck, 75, nullptr);
        return;
    }

    if (event == EVENT_SYSTEM_FOREGROUND) {
        if (StageCoordinatorWin::instance().isInternalRestoreInProgress()) {
            return;
        }
        enqueueDeferredObsEvent(st, msgWnd, DeferredObsEventKind::ForegroundChanged, hwnd);
        {
            std::lock_guard<std::mutex> lock(st.mu);
            queueDelayedAdoptCheckLocked(st, hwnd, false);
        }
        SetTimer(msgWnd, kTimerAdoptCheck, 75, nullptr);
        SetTimer(msgWnd, kTimerTextFocus, 55, nullptr);
        return;
    }

    if (event == EVENT_OBJECT_LOCATIONCHANGE) {
        if (idObject == OBJID_CARET) {
            SetTimer(msgWnd, kTimerTextFocus, 50, nullptr);
            return;
        }
        if (idObject == OBJID_WINDOW && (hwnd == cfg.primaryHwnd || hwnd == cfg.secondaryHwnd)) {
            {
                std::lock_guard<std::mutex> lock(st.mu);
                st.pendingLocationHwnd = hwnd;
            }
            SetTimer(msgWnd, kTimerLocation, 80, nullptr);
        }
        return;
    }

    if (event == EVENT_SYSTEM_MENUPOPUPSTART || event == EVENT_SYSTEM_MENUPOPUPEND) {
        if (cfg.primaryHwnd) {
            DWORD evPid = 0;
            GetWindowThreadProcessId(hwnd, &evPid);
            if (evPid != 0 && (evPid == cfg.primaryPid || (cfg.secondaryPid != 0 && evPid == cfg.secondaryPid))) {
                {
                    std::lock_guard<std::mutex> lock(st.mu);
                    st.pendingLocationHwnd = cfg.primaryHwnd;
                }
                SetTimer(msgWnd, kTimerLocation, 35, nullptr);
            }
        }
        return;
    }

    if (event == EVENT_SYSTEM_MOVESIZEEND && (hwnd == cfg.primaryHwnd || hwnd == cfg.secondaryHwnd)) {
        {
            std::lock_guard<std::mutex> lock(st.mu);
            st.pendingLocationHwnd = hwnd;
        }
        SetTimer(msgWnd, kTimerLocation, 40, nullptr);
        return;
    }

    if (event == EVENT_OBJECT_FOCUS || event == EVENT_OBJECT_TEXTSELECTIONCHANGED) {
        if (event == EVENT_OBJECT_FOCUS) {
            DWORD evPid = 0;
            GetWindowThreadProcessId(hwnd, &evPid);
            if (evPid != 0 && (evPid == cfg.primaryPid || (cfg.secondaryPid != 0 && evPid == cfg.secondaryPid))) {
                HWND fg = GetForegroundWindow();
                if (fg && IsWindow(fg)) {
                    HWND fgRootOwner = GetAncestor(fg, GA_ROOTOWNER);
                    HMONITOR fgMon = MonitorFromWindow(fg, MONITOR_DEFAULTTONULL);
                    const bool fgBelongsToStage =
                        fg == cfg.primaryHwnd ||
                        (cfg.secondaryHwnd != nullptr && fg == cfg.secondaryHwnd) ||
                        (cfg.primaryHwnd != nullptr && fgRootOwner == cfg.primaryHwnd) ||
                        (cfg.secondaryHwnd != nullptr && fgRootOwner == cfg.secondaryHwnd) ||
                        (fgMon != nullptr && StageDisplayManagerWin::instance().isOurVirtualMonitor(fgMon));
                    HWND evRoot = GetAncestor(hwnd, GA_ROOT);
                    HMONITOR evMon = evRoot ? MonitorFromWindow(evRoot, MONITOR_DEFAULTTONULL) : nullptr;
                    const bool evBelongsToStage =
                        !evRoot ||
                        evRoot == fg ||
                        evRoot == cfg.primaryHwnd ||
                        (cfg.secondaryHwnd != nullptr && evRoot == cfg.secondaryHwnd) ||
                        (evMon != nullptr && StageDisplayManagerWin::instance().isOurVirtualMonitor(evMon));
                    if (fgBelongsToStage && evBelongsToStage) {
                        StageInputManagerWin::instance().ensureAsciiImeClosedFast(fg);
                    }
                }
            }
        }
        SetTimer(msgWnd, kTimerTextFocus, 50, nullptr);
    }
}

std::string classifyWinCursorShape(HCURSOR hCur) {
    static const HCURSOR kIBeam = LoadCursorW(nullptr, IDC_IBEAM);
    static const HCURSOR kHand = LoadCursorW(nullptr, IDC_HAND);
    static const HCURSOR kCross = LoadCursorW(nullptr, IDC_CROSS);
    static const HCURSOR kSizeWE = LoadCursorW(nullptr, IDC_SIZEWE);
    static const HCURSOR kSizeNS = LoadCursorW(nullptr, IDC_SIZENS);
    static const HCURSOR kWait = LoadCursorW(nullptr, IDC_WAIT);
    static const HCURSOR kAppStarting = LoadCursorW(nullptr, IDC_APPSTARTING);
    if (hCur == kIBeam) return "ibeam";
    if (hCur == kHand) return "pointing";
    if (hCur == kCross) return "crosshair";
    if (hCur == kSizeWE) return "resize_ew";
    if (hCur == kSizeNS) return "resize_ns";
    if (hCur == kWait || hCur == kAppStarting) return "busy";
    return "arrow";
}

void ensureObserverStaThreadStartedLocked(ObserverInternal& st) {
    if (st.running.load()) return;
    if (st.staThread.joinable()) {
        st.staThread.join();
    }
    st.stopRequested.store(false);
    st.threadReady.store(false);
    st.running.store(true);

    st.staThread = std::thread([]() {
        auto& s = obsState();
        const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        IUIAutomation* uia = nullptr;
        CoCreateInstance(
            __uuidof(CUIAutomation),
            nullptr,
            CLSCTX_INPROC_SERVER,
            __uuidof(IUIAutomation),
            reinterpret_cast<void**>(&uia));

        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = DefWindowProcW;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpszClassName = L"OrbisStageObserverMsgWnd";
        RegisterClassExW(&wc);

        HWND hwnd = CreateWindowExW(
            0,
            wc.lpszClassName,
            L"",
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            nullptr,
            wc.hInstance,
            nullptr);

        HWINEVENTHOOK hDestroy = SetWinEventHook(
            EVENT_OBJECT_CREATE,
            EVENT_OBJECT_HIDE,
            nullptr,
            stageWinEventProc,
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        HWINEVENTHOOK hFg = SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_MOVESIZEEND,
            nullptr,
            stageWinEventProc,
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        HWINEVENTHOOK hFocusAndLoc = SetWinEventHook(
            EVENT_OBJECT_FOCUS,
            EVENT_OBJECT_TEXTSELECTIONCHANGED,
            nullptr,
            stageWinEventProc,
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);

        s.staThreadId.store(GetCurrentThreadId());
        s.msgHwnd.store(hwnd);
        s.threadReady.store(true);

        MSG msg{};
        while (!s.stopRequested.load() && GetMessageW(&msg, nullptr, 0, 0) > 0) {
            if (msg.message == kWmObsStop) {
                break;
            }
            if (msg.message == kWmObsUpdateTarget) {
                SetTimer(hwnd, kTimerTextFocus, 60, nullptr);
                s.taskbarSweepStep = 0;
                SetTimer(hwnd, kTimerTaskbarSweep, 160, nullptr);
                continue;
            }
            if (msg.message == kWmObsScheduleCursor) {
                const UINT delayMs = std::clamp<UINT>(static_cast<UINT>(msg.wParam), 8, 250);
                SetTimer(hwnd, kTimerCursorSample, delayMs, nullptr);
                continue;
            }
            if (msg.message == kWmObsDrainEvents) {
                std::deque<DeferredObsEvent> batch;
                {
                    std::lock_guard<std::mutex> lock(s.mu);
                    batch.swap(s.deferredEvents);
                    s.drainPosted = false;
                }
                for (const auto& ev : batch) {
                    if (s.stopRequested.load()) {
                        break;
                    }
                    switch (ev.kind) {
                        case DeferredObsEventKind::SecondaryTaskbar: {
                            HMONITOR hMon = nullptr;
                            {
                                std::lock_guard<std::mutex> lock(s.mu);
                                if (s.target.active) {
                                    hMon = s.target.display.hMonitor;
                                }
                            }
                            if (hMon) {
                                StageDisplayManagerWin::instance().hideVirtualDisplaySecondaryTaskbars(hMon);
                            }
                            break;
                        }
                        case DeferredObsEventKind::WindowClosed:
                            StageCoordinatorWin::instance().onObserverWindowClosed(ev.hwnd);
                            break;
                        case DeferredObsEventKind::WindowHidden:
                            StageCoordinatorWin::instance().onObserverWindowHidden(ev.hwnd);
                            break;
                        case DeferredObsEventKind::WindowShown:
                            if (!StageCoordinatorWin::instance().isInternalRestoreInProgress()) {
                                StageCoordinatorWin::instance().onObserverWindowShown(ev.hwnd);
                            }
                            break;
                        case DeferredObsEventKind::ForegroundChanged:
                            if (!StageCoordinatorWin::instance().isInternalRestoreInProgress()) {
                                StageCoordinatorWin::instance().onObserverForegroundChanged(ev.hwnd);
                            }
                            break;
                    }
                }
                continue;
            }
            if (msg.message == WM_TIMER && msg.hwnd == hwnd) {
                KillTimer(hwnd, msg.wParam);
                if (msg.wParam == kTimerTextFocus) {
                    inspectAndEmitTextFocusOnSta(uia);
                } else if (msg.wParam == kTimerLocation) {
                    HWND targetHwnd = nullptr;
                    {
                        std::lock_guard<std::mutex> lock(s.mu);
                        targetHwnd = s.pendingLocationHwnd;
                        s.pendingLocationHwnd = nullptr;
                    }
                    if (targetHwnd) {
                        StageCoordinatorWin::instance().onObserverLocationChanged(targetHwnd);
                    }
                } else if (msg.wParam == kTimerCursorSample) {
                    StageObserverManagerWin::instance().sampleAndEmitCursorIfChanged();
                } else if (msg.wParam == kTimerAdoptCheck) {
                    std::vector<DelayedAdoptItem> adopts;
                    {
                        std::lock_guard<std::mutex> lock(s.mu);
                        adopts.swap(s.pendingDelayedAdopts);
                    }
                    for (const auto& item : adopts) {
                        if (s.stopRequested.load()) {
                            break;
                        }
                        if (item.hwnd &&
                            IsWindow(item.hwnd) &&
                            !StageCoordinatorWin::instance().isInternalRestoreInProgress()) {
                            if (item.fromShow) {
                                StageCoordinatorWin::instance().onObserverWindowShown(item.hwnd);
                            } else {
                                StageCoordinatorWin::instance().onObserverForegroundChanged(item.hwnd);
                            }
                        }
                    }
                } else if (msg.wParam == kTimerTaskbarSweep) {
                    StageCoordinatorWin::instance().onObserverSecondaryTaskbarSweep();
                    ++s.taskbarSweepStep;
                    if (s.taskbarSweepStep == 1) {
                        SetTimer(hwnd, kTimerTaskbarSweep, 380, nullptr);
                    } else if (s.taskbarSweepStep == 2) {
                        SetTimer(hwnd, kTimerTaskbarSweep, 950, nullptr);
                    }
                }
                continue;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        if (hFocusAndLoc) UnhookWinEvent(hFocusAndLoc);
        if (hFg) UnhookWinEvent(hFg);
        if (hDestroy) UnhookWinEvent(hDestroy);
        s.msgHwnd.store(nullptr);
        if (hwnd) DestroyWindow(hwnd);
        if (uia) uia->Release();
        if (SUCCEEDED(comHr)) CoUninitialize();
        s.staThreadId.store(0);
        s.running.store(false);
    });

    const uint64_t deadline = stageMonotonicMs() + 1500;
    while (!st.threadReady.load() && stageMonotonicMs() < deadline) {
        Sleep(10);
    }
}

} // namespace

StageObserverManagerWin& StageObserverManagerWin::instance() {
    static StageObserverManagerWin inst;
    return inst;
}

void StageObserverManagerWin::startObserving(
    HWND primaryHwnd,
    uint32_t primaryPid,
    HWND secondaryHwnd,
    uint32_t secondaryPid,
    const StageDisplaySnapshot& display,
    const StageRect& physShownArea) {
    auto& st = obsState();
    std::lock_guard<std::mutex> lifeLock(st.lifecycleMu);
    ensureObserverStaThreadStartedLocked(st);
    const DWORD primTid = (primaryHwnd && IsWindow(primaryHwnd))
        ? GetWindowThreadProcessId(primaryHwnd, nullptr)
        : 0;
    const DWORD secTid = (secondaryHwnd && IsWindow(secondaryHwnd))
        ? GetWindowThreadProcessId(secondaryHwnd, nullptr)
        : 0;
    bool targetIdentityChanged = false;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        targetIdentityChanged =
            !st.target.active ||
            st.target.primaryHwnd != primaryHwnd ||
            st.target.secondaryHwnd != secondaryHwnd ||
            st.target.display.hMonitor != display.hMonitor ||
            st.target.display.displayId != display.displayId;
        if (targetIdentityChanged) {
            st.hasLastTextFocus = false;
        }
        st.target.active = true;
        st.target.primaryHwnd = primaryHwnd;
        st.target.primaryPid = primaryPid;
        st.target.primaryTid = primTid;
        st.target.secondaryHwnd = secondaryHwnd;
        st.target.secondaryPid = secondaryPid;
        st.target.secondaryTid = secTid;
        st.target.display = display;
        st.target.physShownArea = physShownArea;
    }
    if (targetIdentityChanged) {
        if (HWND mw = st.msgHwnd.load(); mw && IsWindow(mw)) {
            PostMessageW(mw, kWmObsUpdateTarget, 0, 0);
        } else if (DWORD tid = st.staThreadId.load(); tid != 0) {
            PostThreadMessageW(tid, kWmObsUpdateTarget, 0, 0);
        }
    }
}

void StageObserverManagerWin::stopObserving() {
    auto& st = obsState();
    std::lock_guard<std::mutex> lifeLock(st.lifecycleMu);
    {
        std::lock_guard<std::mutex> lock(st.mu);
        st.target = ObserverTargetConfig{};
        st.pendingLocationHwnd = nullptr;
        st.deferredEvents.clear();
        st.pendingDelayedAdopts.clear();
        st.drainPosted = false;
        st.hasLastTextFocus = false;
    }
    st.stopRequested.store(true);
    if (HWND mw = st.msgHwnd.load(); mw && IsWindow(mw)) {
        PostMessageW(mw, kWmObsStop, 0, 0);
    } else if (DWORD tid = st.staThreadId.load(); tid != 0) {
        PostThreadMessageW(tid, kWmObsStop, 0, 0);
    }
    if (st.staThread.joinable() && GetCurrentThreadId() != st.staThreadId.load()) {
        st.staThread.join();
    }
    st.staThreadId.store(0);
    {
        std::lock_guard<std::mutex> lock(st.cursorMu);
        st.lastCursorShape.clear();
        st.lastCursorDisplayId.clear();
    }
}

void StageObserverManagerWin::scheduleDelayedCursorSample(UINT delayMs) {
    auto& st = obsState();
    if (!st.running.load()) return;
    if (HWND mw = st.msgHwnd.load(); mw && IsWindow(mw)) {
        PostMessageW(mw, kWmObsScheduleCursor, static_cast<WPARAM>(delayMs), 0);
    } else if (DWORD tid = st.staThreadId.load(); tid != 0) {
        PostThreadMessageW(tid, kWmObsScheduleCursor, static_cast<WPARAM>(delayMs), 0);
    }
}

void StageObserverManagerWin::sampleAndEmitCursorIfChanged() {
    auto& st = obsState();
    ObserverTargetConfig cfg;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        cfg = st.target;
    }
    if (!cfg.active || cfg.display.displayId.empty() || !cfg.physShownArea.valid()) return;

    CURSORINFO ci{};
    ci.cbSize = sizeof(ci);
    if (!GetCursorInfo(&ci)) return;

    const std::string shape = classifyWinCursorShape(ci.hCursor);
    {
        std::lock_guard<std::mutex> lock(st.cursorMu);
        if (shape == st.lastCursorShape && cfg.display.displayId == st.lastCursorDisplayId) {
            return;
        }
        st.lastCursorShape = shape;
        st.lastCursorDisplayId = cfg.display.displayId;
    }

    const double normX = std::clamp(
        ((static_cast<double>(ci.ptScreenPos.x - cfg.physShownArea.x)) /
         static_cast<double>(std::max(1, cfg.physShownArea.width))) *
            1000.0,
        0.0,
        1000.0);
    const double normY = std::clamp(
        ((static_cast<double>(ci.ptScreenPos.y - cfg.physShownArea.y)) /
         static_cast<double>(std::max(1, cfg.physShownArea.height))) *
            1000.0,
        0.0,
        1000.0);
    const bool visible = (ci.flags & CURSOR_SHOWING) != 0;
    if (const auto& br = StageCoordinatorWin::instance().bridge(); br.emitCursor) {
        br.emitCursor(cfg.display.displayId, normX, normY, visible, shape);
    }
}

} // namespace orbis_stage_win
