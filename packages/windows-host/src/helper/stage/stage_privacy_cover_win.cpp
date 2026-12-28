#include "stage_win_common.h"

#include <atomic>
#include <mutex>
#include <thread>
#include <vector>

namespace orbis_stage_win {

namespace {

#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif

constexpr UINT kWmCoverReconcile = WM_USER + 301;
constexpr UINT kWmCoverStop = WM_USER + 302;
constexpr UINT kWmCoverBreakGlass = WM_USER + 303;

struct PrivacyCoverInternal {
    mutable std::mutex lifecycleMu;
    mutable std::mutex mu;
    std::atomic<bool> active{false};
    std::atomic<bool> stopRequested{false};
    std::thread uiThread;
    std::atomic<DWORD> uiThreadId{0};
    std::atomic<bool> threadReady{false};
    uint64_t lastPhysicalEscMs = 0;
};

PrivacyCoverInternal& coverState() {
    static auto* s = new PrivacyCoverInternal();
    return *s;
}

LRESULT CALLBACK privacyKeyboardHookProc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode == HC_ACTION && (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN) && lParam != 0) {
        const auto* kb = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
        // Ignore all synthetic/injected remote key events: only real local physical keyboard Esc breaks glass!
        const bool isPhysical = (kb->flags & LLKHF_INJECTED) == 0;
        if (isPhysical && kb->vkCode == VK_ESCAPE) {
            auto& st = coverState();
            if (st.active.load()) {
                const uint64_t nowMs = stageMonotonicMs();
                if (st.lastPhysicalEscMs > 0 && (nowMs - st.lastPhysicalEscMs) <= 480) {
                    st.lastPhysicalEscMs = 0;
                    const DWORD tid = st.uiThreadId.load();
                    if (tid != 0) {
                        PostThreadMessageW(tid, kWmCoverBreakGlass, 0, 0);
                    }
                } else {
                    st.lastPhysicalEscMs = nowMs;
                }
            }
        }
    }
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
}

LRESULT CALLBACK coverWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_ERASEBKGND) {
        HDC hdc = reinterpret_cast<HDC>(wParam);
        RECT rc{};
        GetClientRect(hwnd, &rc);
        FillRect(hdc, &rc, static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
        return 1;
    }
    if (msg == WM_DISPLAYCHANGE) {
        auto& st = coverState();
        const DWORD tid = st.uiThreadId.load();
        if (tid != 0) {
            PostThreadMessageW(tid, kWmCoverReconcile, 0, 0);
        }
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

void buildCurtainWindowsForPhysicalMonitors(HINSTANCE hInst, const wchar_t* clsName, std::vector<HWND>& ioWindows) {
    for (HWND w : ioWindows) {
        if (IsWindow(w)) DestroyWindow(w);
    }
    ioWindows.clear();

    struct MonEntry {
        RECT rc;
    };
    std::vector<MonEntry> physMons;
    EnumDisplayMonitors(
        nullptr,
        nullptr,
        [](HMONITOR hMon, HDC, LPRECT, LPARAM lp) -> BOOL {
            if (StageDisplayManagerWin::instance().isOurVirtualMonitor(hMon)) {
                return TRUE; // Never cover the virtual Stage display!
            }
            MONITORINFOEXW mi{};
            mi.cbSize = sizeof(mi);
            if (GetMonitorInfoW(hMon, &mi)) {
                auto* out = reinterpret_cast<std::vector<MonEntry>*>(lp);
                out->push_back(MonEntry{mi.rcMonitor});
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&physMons));

    for (const auto& m : physMons) {
        const int w = m.rc.right - m.rc.left;
        const int h = m.rc.bottom - m.rc.top;
        if (w <= 0 || h <= 0) continue;

        HWND hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            clsName,
            L"",
            WS_POPUP,
            m.rc.left,
            m.rc.top,
            w,
            h,
            nullptr,
            nullptr,
            hInst,
            nullptr);
        if (hwnd) {
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            SetWindowPos(hwnd, HWND_TOPMOST, m.rc.left, m.rc.top, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
            ioWindows.push_back(hwnd);
        }
    }
}

} // namespace

StagePrivacyCoverManagerWin& StagePrivacyCoverManagerWin::instance() {
    static StagePrivacyCoverManagerWin inst;
    return inst;
}

bool StagePrivacyCoverManagerWin::setEnabled(bool enabled) {
    if (!enabled) {
        teardown();
        return false;
    }

    auto& st = coverState();
    std::lock_guard<std::mutex> lifeLock(st.lifecycleMu);
    std::lock_guard<std::mutex> lock(st.mu);
    if (st.active.load()) {
        const DWORD tid = st.uiThreadId.load();
        if (tid != 0) {
            PostThreadMessageW(tid, kWmCoverReconcile, 0, 0);
        }
        return true;
    }
    if (st.uiThread.joinable() && GetCurrentThreadId() != st.uiThreadId.load()) {
        st.uiThread.join();
    }

    st.stopRequested.store(false);
    st.threadReady.store(false);
    st.active.store(true);
    st.lastPhysicalEscMs = 0;

    st.uiThread = std::thread([]() {
        auto& s = coverState();
        HINSTANCE hInst = GetModuleHandleW(nullptr);
        const wchar_t* clsName = L"OrbisStagePrivacyCurtainWnd";

        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = coverWndProc;
        wc.hInstance = hInst;
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
        wc.lpszClassName = clsName;
        RegisterClassExW(&wc);

        std::vector<HWND> curtains;
        buildCurtainWindowsForPhysicalMonitors(hInst, clsName, curtains);

        HHOOK kbHook = SetWindowsHookExW(WH_KEYBOARD_LL, privacyKeyboardHookProc, hInst, 0);

        MSG peekMsg{};
        PeekMessageW(&peekMsg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
        s.uiThreadId.store(GetCurrentThreadId());
        s.threadReady.store(true);

        MSG msg{};
        bool brokeGlass = false;
        while (!s.stopRequested.load() && GetMessageW(&msg, nullptr, 0, 0) > 0) {
            if (msg.message == kWmCoverStop) {
                break;
            }
            if (msg.message == kWmCoverBreakGlass) {
                brokeGlass = true;
                break;
            }
            if (msg.message == kWmCoverReconcile) {
                buildCurtainWindowsForPhysicalMonitors(hInst, clsName, curtains);
                continue;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        if (kbHook) UnhookWindowsHookEx(kbHook);
        for (HWND w : curtains) {
            if (IsWindow(w)) DestroyWindow(w);
        }
        s.active.store(false);
        s.uiThreadId.store(0);

        if (brokeGlass) {
            StageCoordinatorWin::instance().onLocalPrivacyCoverBroken();
            StageEventPayload ev{};
            ev.eventKind = "privacy_cover_changed";
            ev.privacyCoverActive = false;
            if (const auto& br = StageCoordinatorWin::instance().bridge(); br.emitStageEvent) {
                br.emitStageEvent(ev);
            }
        }
    });

    const uint64_t deadline = stageMonotonicMs() + 1500;
    while (!st.threadReady.load() && stageMonotonicMs() < deadline) {
        Sleep(10);
    }
    return st.active.load();
}

bool StagePrivacyCoverManagerWin::isActive() const {
    return coverState().active.load();
}

void StagePrivacyCoverManagerWin::reconcileMonitors() {
    auto& st = coverState();
    const DWORD tid = st.uiThreadId.load();
    if (st.active.load() && tid != 0) {
        PostThreadMessageW(tid, kWmCoverReconcile, 0, 0);
    }
}

void StagePrivacyCoverManagerWin::teardown() {
    auto& st = coverState();
    std::lock_guard<std::mutex> lifeLock(st.lifecycleMu);
    std::thread toJoin;
    {
        std::lock_guard<std::mutex> lock(st.mu);
        st.stopRequested.store(true);
        st.active.store(false);
        const DWORD tid = st.uiThreadId.load();
        if (tid != 0) {
            PostThreadMessageW(tid, kWmCoverStop, 0, 0);
        }
        if (st.uiThread.joinable() && GetCurrentThreadId() != tid) {
            toJoin = std::move(st.uiThread);
        }
    }
    if (toJoin.joinable()) {
        for (int i = 0; i < 6; ++i) {
            const DWORD tid = st.uiThreadId.load();
            if (tid == 0) {
                break;
            }
            PostThreadMessageW(tid, kWmCoverStop, 0, 0);
            Sleep(5);
        }
        toJoin.join();
    }
}

} // namespace orbis_stage_win
