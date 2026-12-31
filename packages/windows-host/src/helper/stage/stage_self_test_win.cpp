#include "stage_win_common.h"

#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>

namespace orbis_stage_win {

namespace {

constexpr UINT kCmdTestMenuNew = 4101;
constexpr UINT kCmdTestMenuSave = 4102;
constexpr UINT kCmdTestButtonTap = 4103;

struct SelfTestFixture {
    std::atomic<bool> ready{false};
    std::atomic<int> invokedMenuCmd{0};
    std::atomic<int> buttonClickedCount{0};
    std::atomic<int> pointerDownCount{0};
    std::atomic<int> inputLangChangeReqCount{0};
    HWND primaryWnd = nullptr;
    HWND editWnd = nullptr;
    HWND btnWnd = nullptr;
    HWND secondaryWnd = nullptr;
    DWORD threadId = 0;
    std::thread uiThread;

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
        auto* self = reinterpret_cast<SelfTestFixture*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (msg == WM_NCCREATE) {
            auto* cs = reinterpret_cast<CREATESTRUCTW*>(lParam);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
            return DefWindowProcW(hwnd, msg, wParam, lParam);
        }
        if (msg == WM_COMMAND && self) {
            if (LOWORD(wParam) == kCmdTestButtonTap) {
                self->buttonClickedCount.fetch_add(1);
            } else {
                self->invokedMenuCmd.store(LOWORD(wParam));
            }
            return 0;
        }
        if ((msg == WM_SETFOCUS || msg == WM_USER + 998) && self && self->editWnd) {
            SetFocus(self->editWnd);
            return 0;
        }
        if (msg == WM_POINTERDOWN) {
            if (self) {
                self->pointerDownCount.fetch_add(1);
            }
        }
        if (msg == WM_GETMINMAXINFO) {
            const LONG customMinLogicalX = static_cast<LONG>(
                reinterpret_cast<intptr_t>(GetPropW(hwnd, L"OrbisTestMinLogicalX")));
            if (customMinLogicalX > 0 && lParam != 0) {
                double scale = 1.0;
                if (HMODULE u32 = GetModuleHandleW(L"user32.dll")) {
                    using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
                    static auto sGetDpi = reinterpret_cast<GetDpiForWindowFn>(
                        reinterpret_cast<void*>(GetProcAddress(u32, "GetDpiForWindow")));
                    if (sGetDpi) {
                        const UINT d = sGetDpi(hwnd);
                        if (d >= 72) scale = static_cast<double>(d) / 96.0;
                    }
                }
                auto* mmi = reinterpret_cast<MINMAXINFO*>(lParam);
                const LONG minPhysX = static_cast<LONG>(std::lround(customMinLogicalX * scale));
                mmi->ptMinTrackSize.x = std::max<LONG>(mmi->ptMinTrackSize.x, minPhysX);
                return 0;
            }
        }
        if (msg == WM_INPUTLANGCHANGEREQUEST) {
            if (self) {
                self->inputLangChangeReqCount.fetch_add(1);
            }
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    void start() {
        uiThread = std::thread([this]() {
            HINSTANCE hInst = GetModuleHandleW(nullptr);
            WNDCLASSEXW wc{};
            wc.cbSize = sizeof(wc);
            wc.lpfnWndProc = wndProc;
            wc.hInstance = hInst;
            wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
            wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
            wc.lpszClassName = L"OrbisStageWinSelfTestClass";
            RegisterClassExW(&wc);

            HMENU menuBar = CreateMenu();
            HMENU fileMenu = CreatePopupMenu();
            AppendMenuW(fileMenu, MF_STRING, kCmdTestMenuNew, L"新建项目(&N)\tCtrl+N");
            AppendMenuW(fileMenu, MF_SEPARATOR, 0, nullptr);
            AppendMenuW(fileMenu, MF_STRING | MF_CHECKED, kCmdTestMenuSave, L"保存文件(&S)\tCtrl+S");
            AppendMenuW(menuBar, MF_POPUP, reinterpret_cast<UINT_PTR>(fileMenu), L"文件(&F)");

            primaryWnd = CreateWindowExW(
                WS_EX_APPWINDOW,
                wc.lpszClassName,
                L"Orbis Stage Primary Test",
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                120,
                120,
                820,
                620,
                nullptr,
                menuBar,
                hInst,
                this);

            editWnd = CreateWindowExW(
                WS_EX_CLIENTEDGE,
                L"EDIT",
                L"",
                WS_CHILD | WS_VISIBLE | ES_LEFT | ES_AUTOHSCROLL,
                20,
                40,
                480,
                44,
                primaryWnd,
                nullptr,
                hInst,
                nullptr);

            btnWnd = CreateWindowExW(
                0,
                L"BUTTON",
                L"TAP BUTTON",
                WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
                40,
                200,
                400,
                260,
                primaryWnd,
                reinterpret_cast<HMENU>(static_cast<uintptr_t>(kCmdTestButtonTap)),
                hInst,
                nullptr);

            secondaryWnd = CreateWindowExW(
                WS_EX_APPWINDOW,
                wc.lpszClassName,
                L"Orbis Stage Secondary Snap Test",
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                220,
                220,
                760,
                540,
                nullptr,
                nullptr,
                hInst,
                this);

            threadId = GetCurrentThreadId();
            ready.store(true);

            MSG msg{};
            while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
                if (msg.message == WM_USER + 999) break;
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            if (secondaryWnd && IsWindow(secondaryWnd)) DestroyWindow(secondaryWnd);
            if (primaryWnd && IsWindow(primaryWnd)) DestroyWindow(primaryWnd);
        });

        const uint64_t deadline = stageMonotonicMs() + 3000;
        while (!ready.load() && stageMonotonicMs() < deadline) {
            Sleep(10);
        }
    }

    void stop() {
        if (threadId != 0) {
            PostThreadMessageW(threadId, WM_USER + 999, 0, 0);
        }
        if (uiThread.joinable()) {
            uiThread.join();
        }
    }
};

} // namespace

int runSelfTestStageWin() {
    std::fprintf(stdout, "[self-test-stage-win] Starting Windows Super-Stage native verification...\n");

    // 1. Pinyin & Launcher Catalog verification
    std::string pyFull, pyInit;
    computeStagePinyin("文件资源管理器", pyFull, pyInit);
    if (pyFull != "wenjianziyuanguanliqi" || pyInit != "wjzyglq") {
        std::fprintf(stderr, "[self-test-stage-win] FAIL #1: unexpected pinyin '%s' / '%s'\n", pyFull.c_str(), pyInit.c_str());
        return 1;
    }

    SelfTestFixture fx;
    fx.start();
    if (!fx.primaryWnd || !fx.secondaryWnd || !fx.editWnd) {
        std::fprintf(stderr, "[self-test-stage-win] FAIL #2: failed to create test windows\n");
        fx.stop();
        return 1;
    }
    const StageRect origPrimaryRect = getWindowRawRectPhys(fx.primaryWnd);
    const StageRect origSecondaryRect = getWindowRawRectPhys(fx.secondaryWnd);

    // 2. Classic Win32 HMENU listing, Pinyin search & zero-flicker WM_COMMAND invocation
    const DWORD selfPid = GetCurrentProcessId();
    std::atomic<bool> armReentrantObserverProbe{false};
    std::atomic<int> reentrantProbeCompletedCount{0};
    std::atomic<HWND> reentrantProbeTarget{nullptr};
    StageHostBridge testBridge{};
    testBridge.emitStageEvent = [&](const StageEventPayload& ev) {
        if (ev.eventKind == "focus_changed" &&
            armReentrantObserverProbe.exchange(false, std::memory_order_acq_rel)) {
            HWND probeTarget = reentrantProbeTarget.load(std::memory_order_acquire);
            StageCoordinatorWin::instance().onObserverForegroundChanged(probeTarget);
            StageCoordinatorWin::instance().onObserverWindowShown(probeTarget);
            StageCoordinatorWin::instance().onObserverSecondaryTaskbarSweep();
            reentrantProbeCompletedCount.fetch_add(1, std::memory_order_acq_rel);
        }
    };
    StageCoordinatorWin::instance().attachBridge(std::move(testBridge));

    const auto topMenus = queryStageMenuWin(0, {}, false, "");
    {
        std::string menuTestErr;
        if (!runSelfTestStageMenuWin(menuTestErr)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #2b: stage menu self-test failed (%s)\n", menuTestErr.c_str());
            fx.stop();
            return 1;
        }
        std::fprintf(stdout, "[self-test-stage-win] OK #2b: ADR-0143 UIA SystemMenuBar isolation & synthetic shortcut menu verified\n");
    }
    // Note: our test windows belong to selfPid, while resolveMenuTargetHwnd skips selfPid only in EnumWindows fallback.
    // Let's test menu & Stage lifecycle end-to-end when virtual display driver is available (elevated / service).
    std::string drvErr;
    const bool hasIdd = ensureStageIddDriverReady(drvErr);
    if (!hasIdd) {
        std::fprintf(
            stdout,
            "[self-test-stage-win] Note: IddCx driver not elevated in current CLI token (%s); verifying non-driver subsystems...\n",
            drvErr.c_str());
    } else {
        StageConfigureRequest cfgReq{};
        cfgReq.stageMode = "stage";
        cfgReq.viewportPoints = StageViewport{393.0, 852.0, 3.0};
        cfgReq.targetWindowId = formatStageHwnd(fx.primaryWnd);
        cfgReq.targetFps = 120;

        const auto cfgRes = StageCoordinatorWin::instance().configure(cfgReq);
        if (!cfgRes.ok || cfgRes.backend != "win_idd_virtual_display" || cfgRes.displayId.empty()) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #3: stage.configure failed (%s)\n", cfgRes.error.c_str());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        std::fprintf(
            stdout,
            "[self-test-stage-win] OK #3: Virtual display '%s' online @ %dHz, DPI=%d%%, shownArea=%dx%d, nativeTouch=%d\n",
            cfgRes.displayId.c_str(),
            cfgRes.refreshRate,
            cfgRes.dpiScalePercent,
            cfgRes.shownArea ? cfgRes.shownArea->width : 0,
            cfgRes.shownArea ? cfgRes.shownArea->height : 0,
            cfgRes.nativeTouch ? 1 : 0);

        // Verify zero-black-bar SW_MAXIMIZE full-bleed fit on virtual display!
        const StageRect visPrimary = getWindowVisibleBoundsPhys(fx.primaryWnd);
        if (!cfgRes.shownArea ||
            std::abs(visPrimary.width - cfgRes.shownArea->width) > 4 ||
            std::abs(visPrimary.height - cfgRes.shownArea->height) > 4) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #4: primary visible bounds (%dx%d) != shownArea (%dx%d)\n",
                visPrimary.width,
                visPrimary.height,
                cfgRes.shownArea ? cfgRes.shownArea->width : -1,
                cfgRes.shownArea ? cfgRes.shownArea->height : -1);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // Verify HMENU list + Pinyin search + Invoke on active Stage primary window!
        const auto mTop = queryStageMenuWin(0, {}, false, "");
        if (mTop.items.empty() || mTop.items[0].title != "文件") {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #5: expected top menu '文件'\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        const auto mSearch = queryStageMenuWin(0, {}, false, "xjxm"); // "新建项目" pinyin initials!
        if (mSearch.items.empty() || mSearch.items[0].title != "新建项目") {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #6: pinyin menu search 'xjxm' missed '新建项目'\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        const auto mInv = invokeStageMenuWin(0, mSearch.items[0].menuPath);
        Sleep(50);
        if (!mInv.ok || fx.invokedMenuCmd.load() != static_cast<int>(kCmdTestMenuNew)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #7: menu invoke failed\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // Verify Native PT_TOUCH synthetic touch injection, out-of-order move suppression, releaseAllTouchContacts,
        // duplicate-down recovery, and actual Win32 BUTTON BN_CLICKED delivery on virtual display!
        if (cfgRes.nativeTouch && cfgRes.shownArea && fx.btnWnd) {
            RECT btnRc{};
            GetWindowRect(fx.btnWnd, &btnRc);
            const double btnCenterX =
                (((btnRc.left + btnRc.right) * 0.5 - cfgRes.shownArea->x) / cfgRes.shownArea->width) * 1000.0;
            const double btnCenterY =
                (((btnRc.top + btnRc.bottom) * 0.5 - cfgRes.shownArea->y) / cfgRes.shownArea->height) * 1000.0;
            std::string touchErr;
            StageTouchContact cBtn{0, btnCenterX, btnCenterY, 0.7, 0, 0};

            // 8a. Orphaned out-of-order `move` with no active contact must succeed as a no-op without wedging or clicking
            if (!StageInputManagerWin::instance().injectMultiTouch("move", "touch", {cBtn}, *cfgRes.shownArea, touchErr) ||
                fx.buttonClickedCount.load() != 0) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #8a: orphan move misbehaved (%s)\n", touchErr.c_str());
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }

            // 8b. `down` followed by `releaseAllTouchContacts()` must cleanly cancel kernel contact without kPtrFlagPrimary error
            if (!StageInputManagerWin::instance().injectMultiTouch("down", "touch", {cBtn}, *cfgRes.shownArea, touchErr)) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #8b: PT_TOUCH down before release failed (%s)\n", touchErr.c_str());
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }
            StageInputManagerWin::instance().releaseAllTouchContacts();
            Sleep(30);

            // 8c. Simulate lost `up` packet (`down` id=0, then another `down` id=0 + `up` id=0) -> pre-cancel + real BN_CLICKED!
            if (!StageInputManagerWin::instance().injectMultiTouch("down", "touch", {cBtn}, *cfgRes.shownArea, touchErr)) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #8c: first PT_TOUCH down failed (%s)\n", touchErr.c_str());
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }
            Sleep(25);
            if (!StageInputManagerWin::instance().injectMultiTouch("down", "touch", {cBtn}, *cfgRes.shownArea, touchErr) ||
                !StageInputManagerWin::instance().injectMultiTouch("up", "touch", {cBtn}, *cfgRes.shownArea, touchErr)) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #8d: duplicate-down PT_TOUCH tap failed (%s)\n", touchErr.c_str());
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }
            for (int attempt = 0; attempt < 25 && fx.buttonClickedCount.load() < 1; ++attempt) {
                Sleep(15);
            }
            if (fx.buttonClickedCount.load() < 1) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #8e: PT_TOUCH tap did not trigger BN_CLICKED\n");
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }
        }

        // Verify Direct Touch PT_TOUCH tap on EDIT input box focuses it + atomic CJK & backspace text.commit!
        Sleep(180);
        SendMessageW(fx.editWnd, WM_SETTEXT, 0, reinterpret_cast<LPARAM>(L"abc"));
        if (cfgRes.nativeTouch && cfgRes.shownArea && fx.editWnd) {
            RECT editRc{};
            GetWindowRect(fx.editWnd, &editRc);
            const double editTapX =
                (((editRc.left + editRc.right) * 0.5 - cfgRes.shownArea->x) / cfgRes.shownArea->width) * 1000.0;
            const double editTapY =
                (((editRc.top + editRc.bottom) * 0.5 - cfgRes.shownArea->y) / cfgRes.shownArea->height) * 1000.0;
            std::string editTouchErr;
            StageTouchContact cEdit{0, editTapX, editTapY, 0.7, 0, 0};
            StageInputManagerWin::instance().injectMultiTouch("down", "touch", {cEdit}, *cfgRes.shownArea, editTouchErr);
            Sleep(25);
            StageInputManagerWin::instance().injectMultiTouch("up", "touch", {cEdit}, *cfgRes.shownArea, editTouchErr);
            Sleep(160);
        } else {
            StageCoordinatorWin::instance().ensureStageKeyboardTargetActiveFast();
            SendMessageW(fx.primaryWnd, WM_USER + 998, 0, 0);
        }
        SendMessageW(fx.editWnd, EM_SETSEL, 3, 3);
        int ins = 0, bs = 0;
        std::string txtErr;
        if (!StageInputManagerWin::instance().commitTextAtomic("你好Stage", 2, ins, bs, txtErr)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #9: commitTextAtomic failed (%s)\n", txtErr.c_str());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        std::string gotUtf8;
        for (int attempt = 0; attempt < 40; ++attempt) {
            Sleep(15);
            wchar_t editBuf[128]{};
            GetWindowTextW(fx.editWnd, editBuf, 127);
            gotUtf8 = stageWideToUtf8(editBuf);
            if (gotUtf8 == "a你好Stage") {
                break;
            }
        }
        if (gotUtf8 != "a你好Stage") {
            HWND curFg = GetForegroundWindow();
            wchar_t fgTitle[128]{}, fgCls[128]{};
            if (curFg) {
                GetWindowTextW(curFg, fgTitle, 127);
                GetClassNameW(curFg, fgCls, 127);
            }
            DWORD fgPid = 0;
            if (curFg) GetWindowThreadProcessId(curFg, &fgPid);
            GUITHREADINFO gti{};
            gti.cbSize = sizeof(gti);
            GetGUIThreadInfo(fx.threadId, &gti);
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #9b: expected 'a你好Stage', got '%s' (ins=%d bs=%d err='%s' primary=%p edit=%p fg=%p fgPid=%lu fgCls='%s' fgTitle='%s' gtiActive=%p gtiFocus=%p)\n",
                gotUtf8.c_str(),
                ins,
                bs,
                txtErr.c_str(),
                static_cast<void*>(fx.primaryWnd),
                static_cast<void*>(fx.editWnd),
                static_cast<void*>(curFg),
                static_cast<unsigned long>(fgPid),
                stageWideToUtf8(fgCls).c_str(),
                stageWideToUtf8(fgTitle).c_str(),
                static_cast<void*>(gti.hwndActive),
                static_cast<void*>(gti.hwndFocus));
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // Verify 256-INPUT chunk boundary never tears a UTF-16 surrogate pair (127 ASCII + 🚀 + 测)!
        SendMessageW(fx.editWnd, WM_SETTEXT, 0, reinterpret_cast<LPARAM>(L""));
        const std::string longSurrogateText = std::string(127, 'x') + "🚀测";
        if (!StageInputManagerWin::instance().commitTextAtomic(longSurrogateText, 0, ins, bs, txtErr)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #9c: surrogate commitTextAtomic failed (%s)\n", txtErr.c_str());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        std::string gotLongUtf8;
        for (int attempt = 0; attempt < 40; ++attempt) {
            Sleep(15);
            wchar_t editBuf[256]{};
            GetWindowTextW(fx.editWnd, editBuf, 255);
            gotLongUtf8 = stageWideToUtf8(editBuf);
            if (gotLongUtf8 == longSurrogateText) {
                break;
            }
        }
        if (gotLongUtf8 != longSurrogateText) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #9d: surrogate chunk mismatch (len=%zu)\n", gotLongUtf8.size());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // Verify Vertical Snap Split (`snap_secondary` + `unsnap_secondary`) with zero seam!
        StageWindowActionRequest snapReq{};
        snapReq.action = "snap_secondary";
        snapReq.windowId = formatStageHwnd(fx.secondaryWnd);
        snapReq.splitRatio = 0.5;
        const auto snapRes = StageCoordinatorWin::instance().windowAction(snapReq);
        if (!snapRes.ok) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10: snap_secondary failed (%s)\n", snapRes.error.c_str());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        const StageRect topVis = getWindowVisibleBoundsPhys(fx.primaryWnd);
        const StageRect botVis = getWindowVisibleBoundsPhys(fx.secondaryWnd);
        if (std::abs((topVis.y + topVis.height) - botVis.y) > 2) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #10b: vertical snap seam mismatch (%d vs %d)\n",
                topVis.y + topVis.height,
                botVis.y);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        StageWindowActionRequest unsnapReq{};
        unsnapReq.action = "unsnap_secondary";
        StageCoordinatorWin::instance().windowAction(unsnapReq);

        // Verify Owned Modal Dialog / File Picker adoption & seamless parent return on close!
        HWND modalDlg = CreateWindowExW(
            WS_EX_DLGMODALFRAME,
            L"OrbisStageWinSelfTestClass",
            L"打开文件 (Modal Picker Test)",
            WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_VISIBLE,
            180,
            180,
            640,
            440,
            fx.primaryWnd, // GW_OWNER = fx.primaryWnd (non-WS_EX_APPWINDOW owned modal!)
            nullptr,
            GetModuleHandleW(nullptr),
            &fx);
        if (!modalDlg) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10c: failed to create owned modal dialog\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        EnableWindow(fx.primaryWnd, FALSE);
        StageCoordinatorWin::instance().onObserverWindowShown(modalDlg);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != modalDlg) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10d: owned modal dialog was not adopted onto Stage\n");
            EnableWindow(fx.primaryWnd, TRUE);
            DestroyWindow(modalDlg);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        // Simulate soft-keyboard / rotation `stage.configure` sent by StageController with `targetWindowId = activeWindowId` (`modalDlg`):
        // MUST keep `modalDlg` on Stage without evicting it or wiping `modalParentStack`!
        StageConfigureRequest modalResizeReq{};
        modalResizeReq.stageMode = "stage";
        modalResizeReq.targetWindowId = formatStageHwnd(modalDlg);
        modalResizeReq.viewportPoints = StageViewport{393.0, 520.0, 2.0};
        modalResizeReq.targetFps = 120;
        const auto modalResizeRes = StageCoordinatorWin::instance().configure(modalResizeReq);
        if (!modalResizeRes.ok || StageCoordinatorWin::instance().activePrimaryHwnd() != modalDlg) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10d2: viewport stage.configure evicted active owned modal file picker\n");
            EnableWindow(fx.primaryWnd, TRUE);
            DestroyWindow(modalDlg);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        EnableWindow(fx.primaryWnd, TRUE);
        DestroyWindow(modalDlg);
        StageCoordinatorWin::instance().onObserverWindowClosed(modalDlg);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.primaryWnd) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10e: Stage did not return to parent window after modal closed\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // Verify focusing / entering a window already blocked by a live Win32 owned modal dialog (`GW_ENABLEDPOPUP`)
        // promotes directly to the blocking modal dialog and returns to the parent window once dismissed!
        HWND preExistingModal = CreateWindowExW(
            WS_EX_DLGMODALFRAME,
            L"OrbisStageWinSelfTestClass",
            L"保存更改 (Pre-existing Blocking Modal)",
            WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
            200,
            200,
            520,
            340,
            fx.secondaryWnd,
            nullptr,
            GetModuleHandleW(nullptr),
            &fx);
        if (!preExistingModal) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10k1: failed to create pre-existing blocking modal\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        EnableWindow(fx.secondaryWnd, FALSE);
        StageWindowActionRequest focusBlockedReq{};
        focusBlockedReq.action = "focus";
        focusBlockedReq.windowId = formatStageHwnd(fx.secondaryWnd);
        const auto focusBlockedRes = StageCoordinatorWin::instance().windowAction(focusBlockedReq);
        if (!focusBlockedRes.ok || StageCoordinatorWin::instance().activePrimaryHwnd() != preExistingModal) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10k2: focusing modal-blocked window did not promote GW_ENABLEDPOPUP dialog\n");
            EnableWindow(fx.secondaryWnd, TRUE);
            DestroyWindow(preExistingModal);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        EnableWindow(fx.secondaryWnd, TRUE);
        DestroyWindow(preExistingModal);
        StageCoordinatorWin::instance().onObserverWindowClosed(preExistingModal);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.secondaryWnd) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10k3: closing promoted blocking modal did not return to owner window\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // #10k4 & #10k5: Snap `fx.secondaryWnd` as split secondary, block it with a modal dialog, focus `fx.secondaryWnd`
        // -> must clear duplicate `secondaryHwnd` while promoting modal, and Stage's active `restore` + `close` sequence
        // (exact StageController `#handleCloseWindowAction` sequence) MUST return cleanly to `fx.secondaryWnd`!
        StageWindowActionRequest refocusPrimaryFirst{};
        refocusPrimaryFirst.action = "focus";
        refocusPrimaryFirst.windowId = formatStageHwnd(fx.primaryWnd);
        StageCoordinatorWin::instance().windowAction(refocusPrimaryFirst);

        StageWindowActionRequest snapSecModalTest{};
        snapSecModalTest.action = "snap_secondary";
        snapSecModalTest.windowId = formatStageHwnd(fx.secondaryWnd);
        snapSecModalTest.splitRatio = 0.5;
        StageCoordinatorWin::instance().windowAction(snapSecModalTest);

        HWND secBlockingModal = CreateWindowExW(
            WS_EX_DLGMODALFRAME,
            L"OrbisStageWinSelfTestClass",
            L"另存为 (Split Secondary Blocking Modal)",
            WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
            220,
            220,
            520,
            340,
            fx.secondaryWnd,
            nullptr,
            GetModuleHandleW(nullptr),
            &fx);
        EnableWindow(fx.secondaryWnd, FALSE);
        StageWindowActionRequest focusSnapSecReq{};
        focusSnapSecReq.action = "focus";
        focusSnapSecReq.windowId = formatStageHwnd(fx.secondaryWnd);
        const auto focusSnapSecRes = StageCoordinatorWin::instance().windowAction(focusSnapSecReq);
        if (!focusSnapSecRes.ok ||
            StageCoordinatorWin::instance().activePrimaryHwnd() != secBlockingModal ||
            StageCoordinatorWin::instance().activeSecondaryHwnd() != nullptr) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10k4: promoting blocked secondary left duplicate secondaryHwnd\n");
            EnableWindow(fx.secondaryWnd, TRUE);
            if (secBlockingModal) DestroyWindow(secBlockingModal);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        EnableWindow(fx.secondaryWnd, TRUE);
        StageWindowActionRequest restoreModalBeforeClose{};
        restoreModalBeforeClose.action = "restore";
        restoreModalBeforeClose.windowId = formatStageHwnd(secBlockingModal);
        StageCoordinatorWin::instance().windowAction(restoreModalBeforeClose);
        StageWindowActionRequest closeModalAction{};
        closeModalAction.action = "close";
        closeModalAction.windowId = formatStageHwnd(secBlockingModal);
        StageCoordinatorWin::instance().windowAction(closeModalAction);
        if (secBlockingModal && IsWindow(secBlockingModal)) {
            DestroyWindow(secBlockingModal);
        }
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.secondaryWnd ||
            StageCoordinatorWin::instance().activeSecondaryHwnd() != nullptr) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10k5: active Stage restore+close on promoted modal lost parent window\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // #10k6: Same-app 3-window chain `primaryWnd (A) -> winB -> winC`, then foreground jump directly back to `A`:
        // Both `winB` and `winC` MUST be restored back off the virtual Stage monitor immediately!
        StageWindowActionRequest refocusPrimaryReq{};
        refocusPrimaryReq.action = "focus";
        refocusPrimaryReq.windowId = formatStageHwnd(fx.primaryWnd);
        StageCoordinatorWin::instance().windowAction(refocusPrimaryReq);

        HWND winB = CreateWindowExW(
            WS_EX_APPWINDOW,
            L"OrbisStageWinSelfTestClass",
            L"SameApp Window B",
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            140,
            140,
            620,
            460,
            nullptr,
            nullptr,
            GetModuleHandleW(nullptr),
            &fx);
        StageCoordinatorWin::instance().noteRemoteInteraction();
        StageCoordinatorWin::instance().noteObserverWindowShownFast(winB);
        SetForegroundWindow(winB);
        StageCoordinatorWin::instance().onObserverWindowShown(winB);
        StageCoordinatorWin::instance().onObserverForegroundChanged(winB);
        HWND winC = CreateWindowExW(
            WS_EX_APPWINDOW,
            L"OrbisStageWinSelfTestClass",
            L"SameApp Window C",
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            180,
            180,
            620,
            460,
            nullptr,
            nullptr,
            GetModuleHandleW(nullptr),
            &fx);
        StageCoordinatorWin::instance().noteRemoteInteraction();
        StageCoordinatorWin::instance().noteObserverWindowShownFast(winC);
        SetForegroundWindow(winC);
        StageCoordinatorWin::instance().onObserverWindowShown(winC);
        StageCoordinatorWin::instance().onObserverForegroundChanged(winC);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != winC) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10k6a: 3-window same-app chain did not adopt winC\n");
            if (winB) DestroyWindow(winB);
            if (winC) DestroyWindow(winC);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        SetForegroundWindow(fx.primaryWnd);
        StageCoordinatorWin::instance().onObserverForegroundChanged(fx.primaryWnd);
        const HMONITOR vMonCheck = StageCoordinatorWin::instance().activeDisplay().hMonitor;
        const HMONITOR monBAfterJump = MonitorFromWindow(winB, MONITOR_DEFAULTTONULL);
        const HMONITOR monCAfterJump = MonitorFromWindow(winC, MONITOR_DEFAULTTONULL);
        const bool jumpRestoredBoth =
            StageCoordinatorWin::instance().activePrimaryHwnd() == fx.primaryWnd &&
            monBAfterJump != vMonCheck &&
            monCAfterJump != vMonCheck;
        if (winB) DestroyWindow(winB);
        if (winC) DestroyWindow(winC);
        if (!jumpRestoredBoth) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10k6b: jumping C -> A left visible intermediate/child window on Stage virtual display\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // Verify NTQQ / Electron frameless owned modal (no WS_SYSMENU, no WS_EX_DLGMODALFRAME, parent stays enabled!)
        // AND cached hide-and-reshow (`SW_HIDE` -> parent return -> `SW_SHOW` re-adopt) lifecycle!
        StageCoordinatorWin::instance().noteRemoteInteraction();
        HWND qqFramelessModal = CreateWindowExW(
            WS_EX_WINDOWEDGE,
            L"OrbisStageWinSelfTestClass",
            L"QQ Frameless Modal Test",
            WS_CLIPSIBLINGS | WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_VISIBLE, // 0x14C70000 (no WS_SYSMENU!)
            240,
            200,
            720,
            640,
            fx.primaryWnd,
            nullptr,
            GetModuleHandleW(nullptr),
            &fx);
        if (!qqFramelessModal) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10f: failed to create frameless owned modal\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        StageCoordinatorWin::instance().onObserverWindowShown(qqFramelessModal);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != qqFramelessModal) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10g: frameless owned modal (no WS_SYSMENU, enabled parent) was not adopted\n");
            DestroyWindow(qqFramelessModal);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        // Hide (instead of destroy) like cached Electron/QQ dialogs -> must return to parent AND allow re-adopt on second show!
        ShowWindow(qqFramelessModal, SW_HIDE);
        StageCoordinatorWin::instance().onObserverWindowHidden(qqFramelessModal);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.primaryWnd) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10h: hiding cached modal did not restore parent window\n");
            DestroyWindow(qqFramelessModal);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        // Clear GW_OWNER to simulate NTQQ unowned cached sub-window (`Owner=0x0`) re-opening on a second tap!
        SetWindowLongPtrW(qqFramelessModal, GWLP_HWNDPARENT, 0);
        StageCoordinatorWin::instance().noteRemoteInteraction();
        ShowWindow(qqFramelessModal, SW_SHOW);
        StageCoordinatorWin::instance().onObserverWindowShown(qqFramelessModal);
        StageCoordinatorWin::instance().onObserverForegroundChanged(qqFramelessModal);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != qqFramelessModal) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10i: cached unowned sub-window was not re-adopted on second open\n");
            DestroyWindow(qqFramelessModal);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        ShowWindow(qqFramelessModal, SW_HIDE);
        StageCoordinatorWin::instance().onObserverWindowHidden(qqFramelessModal);
        DestroyWindow(qqFramelessModal);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.primaryWnd) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10j: second hide of cached sub-window did not restore parent\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // 11a. Verify diagonal outer-corner virtual display placement shares 0 horizontal/vertical edge pixels with physical screens!
        const StageDisplaySnapshot activeDisp = StageCoordinatorWin::instance().activeDisplay();
        struct PhysBoundsCheck {
            std::wstring virtGdi;
            bool anyPhys = false;
            LONG maxRight = -2147483647 - 1;
            LONG maxBottom = -2147483647 - 1;
        } pbc{activeDisp.gdiDeviceName, false, -2147483647 - 1, -2147483647 - 1};
        EnumDisplayMonitors(
            nullptr,
            nullptr,
            [](HMONITOR hMon, HDC, LPRECT, LPARAM lp) -> BOOL {
                auto* c = reinterpret_cast<PhysBoundsCheck*>(lp);
                MONITORINFOEXW mi{};
                mi.cbSize = sizeof(mi);
                if (!GetMonitorInfoW(hMon, &mi)) return TRUE;
                if (!c->virtGdi.empty() && _wcsicmp(mi.szDevice, c->virtGdi.c_str()) == 0) return TRUE;
                c->maxRight = std::max<LONG>(c->maxRight, mi.rcMonitor.right);
                c->maxBottom = std::max<LONG>(c->maxBottom, mi.rcMonitor.bottom);
                c->anyPhys = true;
                return TRUE;
            },
            reinterpret_cast<LPARAM>(&pbc));
        if (pbc.anyPhys && (activeDisp.physLeft < pbc.maxRight || activeDisp.physTop < pbc.maxBottom)) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #11a: virtual display (%d,%d) shares edge with physical bounds (%ld,%ld)\n",
                activeDisp.physLeft,
                activeDisp.physTop,
                static_cast<long>(pbc.maxRight),
                static_cast<long>(pbc.maxBottom));
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // 11b. Verify live DWM zero-copy Mirror HUD on physical monitor + auto-hide under Privacy Cover!
        Sleep(40);
        HWND mirrorHud = StageMirrorHudManagerWin::instance().hudHwnd();
        if (!mirrorHud || !IsWindowVisible(mirrorHud)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #11b: live DWM Mirror HUD not visible on physical monitor\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        HMONITOR hudMon = MonitorFromWindow(mirrorHud, MONITOR_DEFAULTTONULL);
        if (!hudMon || StageDisplayManagerWin::instance().isOurVirtualMonitor(hudMon)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #11c: Mirror HUD landed on virtual display instead of physical display\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        StageMirrorHudManagerWin::instance().setPrivacyCoverHidden(true);
        Sleep(40);
        if (IsWindowVisible(mirrorHud)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #11d: Mirror HUD failed to hide under Privacy Cover\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        StageMirrorHudManagerWin::instance().setPrivacyCoverHidden(false);
        Sleep(40);
        if (!IsWindowVisible(mirrorHud)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #11e: Mirror HUD failed to re-show after Privacy Cover cleared\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // 11f. Verify Eager Restore on Window Switch: switching Stage focus to `secondaryWnd` immediately returns
        // `primaryWnd` back to `origPrimaryRect` on the physical monitor while Stage stays active!
        StageWindowActionRequest focusSecReq{};
        focusSecReq.action = "focus";
        focusSecReq.windowId = formatStageHwnd(fx.secondaryWnd);
        const auto focusSecRes = StageCoordinatorWin::instance().windowAction(focusSecReq);
        Sleep(60);
        const std::string expectedEvictedId = formatStageHwnd(fx.primaryWnd);
        bool reportedRestored = false;
        for (const auto& wid : focusSecRes.restoredWindowIds) {
            if (wid == expectedEvictedId) {
                reportedRestored = true;
                break;
            }
        }
        const StageRect eagerRestoredPrimary = getWindowRawRectPhys(fx.primaryWnd);
        HMONITOR eagerPrimaryMon = MonitorFromWindow(fx.primaryWnd, MONITOR_DEFAULTTONULL);
        if (!focusSecRes.ok ||
            !reportedRestored ||
            StageDisplayManagerWin::instance().isOurVirtualMonitor(eagerPrimaryMon) ||
            std::abs(eagerRestoredPrimary.x - origPrimaryRect.x) > 4 ||
            std::abs(eagerRestoredPrimary.y - origPrimaryRect.y) > 4 ||
            std::abs(eagerRestoredPrimary.width - origPrimaryRect.width) > 4 ||
            std::abs(eagerRestoredPrimary.height - origPrimaryRect.height) > 4) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #11f: eager restore on switch failed (ok=%d reported=%d rect=%d,%d %dx%d vs %d,%d %dx%d)\n",
                focusSecRes.ok ? 1 : 0,
                reportedRestored ? 1 : 0,
                eagerRestoredPrimary.x,
                eagerRestoredPrimary.y,
                eagerRestoredPrimary.width,
                eagerRestoredPrimary.height,
                origPrimaryRect.x,
                origPrimaryRect.y,
                origPrimaryRect.width,
                origPrimaryRect.height);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // 11h. Verify Portrait <-> Landscape rotation handoff NEVER daisy-chains outer-corner coordinates!
        StageConfigureRequest landReq{};
        landReq.stageMode = "stage";
        landReq.viewportPoints = StageViewport{852.0, 393.0, 3.0};
        landReq.targetFps = 120;
        const auto landRes = StageCoordinatorWin::instance().configure(landReq);
        const StageDisplaySnapshot landDisp = StageCoordinatorWin::instance().activeDisplay();
        if (!landRes.ok || landDisp.physLeft != activeDisp.physLeft || landDisp.physTop != activeDisp.physTop) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #11h: rotation daisy-chained virtual display corner (%d,%d vs %d,%d)\n",
                landDisp.physLeft,
                landDisp.physTop,
                activeDisp.physLeft,
                activeDisp.physTop);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // 11i. Verify split-screen secondary promotion when primary window hides/closes (never leaves secondary stranded without HUD)!
        StageConfigureRequest backPortReq{};
        backPortReq.stageMode = "stage";
        backPortReq.viewportPoints = StageViewport{393.0, 852.0, 3.0};
        backPortReq.targetFps = 120;
        const auto backPortRes = StageCoordinatorWin::instance().configure(backPortReq);
        StageWindowActionRequest snapPrimAsSec{};
        snapPrimAsSec.action = "snap_secondary";
        snapPrimAsSec.windowId = formatStageHwnd(fx.primaryWnd);
        snapPrimAsSec.splitRatio = 0.5;
        const auto snapPrimRes = StageCoordinatorWin::instance().windowAction(snapPrimAsSec);
        StageWindowActionRequest restoreCurPrim{};
        restoreCurPrim.action = "restore";
        restoreCurPrim.windowId = formatStageHwnd(fx.secondaryWnd);
        const auto restorePrimRes = StageCoordinatorWin::instance().windowAction(restoreCurPrim);
        Sleep(50);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.primaryWnd ||
            StageCoordinatorWin::instance().activeSecondaryHwnd() != nullptr ||
            !StageMirrorHudManagerWin::instance().hudHwnd() ||
            !IsWindowVisible(StageMirrorHudManagerWin::instance().hudHwnd())) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #11i: snapped secondary did not promote cleanly when primary restored (backPort=%d/%s snap=%d/%s restore=%d/%s curPrim=%p expPrim=%p expSec=%p curSec=%p hud=%p hudVis=%d)\n",
                backPortRes.ok ? 1 : 0,
                backPortRes.error.c_str(),
                snapPrimRes.ok ? 1 : 0,
                snapPrimRes.error.c_str(),
                restorePrimRes.ok ? 1 : 0,
                restorePrimRes.error.c_str(),
                static_cast<void*>(StageCoordinatorWin::instance().activePrimaryHwnd()),
                static_cast<void*>(fx.primaryWnd),
                static_cast<void*>(fx.secondaryWnd),
                static_cast<void*>(StageCoordinatorWin::instance().activeSecondaryHwnd()),
                static_cast<void*>(StageMirrorHudManagerWin::instance().hudHwnd()),
                StageMirrorHudManagerWin::instance().hudHwnd() && IsWindowVisible(StageMirrorHudManagerWin::instance().hudHwnd()) ? 1 : 0);
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }

        // 11j. Verify Physical-PC Foreground Focus Isolation: when a physical-monitor window is actively focused
        // by the local PC user, switching Stage windows MUST NOT steal ForegroundWindow away from that physical window!
        HWND pcTypingWnd = CreateWindowExW(
            WS_EX_APPWINDOW,
            L"OrbisStageWinSelfTestClass",
            L"Orbis PC Concurrent Typing Test",
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            80,
            80,
            640,
            420,
            nullptr,
            nullptr,
            GetModuleHandleW(nullptr),
            &fx);
        if (pcTypingWnd) {
            AllowSetForegroundWindow(ASFW_ANY);
            BringWindowToTop(pcTypingWnd);
            SetForegroundWindow(pcTypingWnd);
            Sleep(30);
            const bool pcGotFg = (GetForegroundWindow() == pcTypingWnd);
            StageWindowActionRequest bgSwitchReq{};
            bgSwitchReq.action = "focus";
            bgSwitchReq.windowId = formatStageHwnd(fx.secondaryWnd);
            const auto bgSwitchRes = StageCoordinatorWin::instance().windowAction(bgSwitchReq);
            if (!bgSwitchRes.ok || (pcGotFg && GetForegroundWindow() != pcTypingWnd)) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #11j: Stage switch stole physical-PC foreground focus\n");
                DestroyWindow(pcTypingWnd);
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }

            // 11k. Verify pre-Stage minimized window restores quietly back to minimized (`IsIconic`) without flash or focus theft!
            ShowWindow(fx.primaryWnd, SW_SHOWMINNOACTIVE);
            Sleep(25);
            StageWindowActionRequest focusMinReq{};
            focusMinReq.action = "focus";
            focusMinReq.windowId = formatStageHwnd(fx.primaryWnd);
            StageCoordinatorWin::instance().windowAction(focusMinReq);
            StageWindowActionRequest evictMinReq{};
            evictMinReq.action = "focus";
            evictMinReq.windowId = formatStageHwnd(fx.secondaryWnd);
            StageCoordinatorWin::instance().windowAction(evictMinReq);
            Sleep(40);
            if (!IsIconic(fx.primaryWnd) || (pcGotFg && GetForegroundWindow() != pcTypingWnd)) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #11k: pre-Stage minimized window did not restore quietly to iconic\n");
                DestroyWindow(pcTypingWnd);
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }
            ShowWindow(fx.primaryWnd, SW_SHOWNOACTIVATE);
            SetWindowPos(
                fx.primaryWnd,
                nullptr,
                origPrimaryRect.x,
                origPrimaryRect.y,
                origPrimaryRect.width,
                origPrimaryRect.height,
                SWP_NOZORDER | SWP_NOACTIVATE);
            DestroyWindow(pcTypingWnd);
        }

        // 11l. Verify Same-UI-Thread (`fx.threadId`) Sibling HKL Isolation + Zoomed->Iconic Non-Activating Unzoom:
        // When `fx.primaryWnd` (on the physical monitor, sharing `fx.threadId` with `fx.secondaryWnd`) holds
        // foreground, staging a previously zoomed+minimized window (`WPF_RESTORETOMAXIMIZED`) on `fx.threadId`
        // MUST NOT steal foreground focus AND MUST NOT post passive `WM_INPUTLANGCHANGEREQUEST` to clobber
        // the shared UI thread's active keyboard layout!
        {
            AllowSetForegroundWindow(ASFW_ANY);
            BringWindowToTop(fx.primaryWnd);
            SetForegroundWindow(fx.primaryWnd);
            Sleep(30);
            const bool sharedSiblingGotFg = (GetForegroundWindow() == fx.primaryWnd);

            // Put `fx.primaryWnd` temporarily on Stage? No: keep `fx.primaryWnd` on physical monitor as active
            // foreground, first maximize+minimize a same-process window (`zoomIconicWnd`), then stage `zoomIconicWnd`!
            HWND zoomIconicWnd = CreateWindowExW(
                WS_EX_APPWINDOW,
                L"OrbisStageWinSelfTestClass",
                L"Orbis Zoomed Iconic Stage Target",
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                140,
                140,
                700,
                500,
                nullptr,
                nullptr,
                GetModuleHandleW(nullptr),
                &fx);
            if (zoomIconicWnd) {
                ShowWindow(zoomIconicWnd, SW_SHOWMAXIMIZED);
                ShowWindow(zoomIconicWnd, SW_SHOWMINNOACTIVE);
                BringWindowToTop(fx.primaryWnd);
                SetForegroundWindow(fx.primaryWnd);
                Sleep(30);
                const bool fgReady = (GetForegroundWindow() == fx.primaryWnd);
                fx.inputLangChangeReqCount.store(0);

                // Stage `zoomIconicWnd` (which carries `WPF_RESTORETOMAXIMIZED`), then switch back to `fx.secondaryWnd`
                // (which shares `fx.threadId` with physical-foreground `fx.primaryWnd`)!
                StageWindowActionRequest focusZoomReq{};
                focusZoomReq.action = "focus";
                focusZoomReq.windowId = formatStageHwnd(zoomIconicWnd);
                const auto focusZoomRes = StageCoordinatorWin::instance().windowAction(focusZoomReq);
                const bool keptFgAfterZoomUnstage = (!fgReady || GetForegroundWindow() == fx.primaryWnd);
                const bool unzoomedCleanly = (!IsIconic(zoomIconicWnd) && !IsZoomed(zoomIconicWnd));

                const HKL origSharedHkl = GetKeyboardLayout(fx.threadId);
                const HKL zhHkl = LoadKeyboardLayoutW(L"00000804", KLF_NOTELLSHELL);
                if (zhHkl && LOWORD(reinterpret_cast<uintptr_t>(origSharedHkl)) == 0x0409) {
                    SendMessageW(
                        fx.primaryWnd,
                        WM_INPUTLANGCHANGEREQUEST,
                        0,
                        reinterpret_cast<LPARAM>(zhHkl));
                }
                fx.inputLangChangeReqCount.store(0);
                StageWindowActionRequest focusSharedTidReq{};
                focusSharedTidReq.action = "focus";
                focusSharedTidReq.windowId = formatStageHwnd(fx.secondaryWnd);
                const auto focusSharedRes = StageCoordinatorWin::instance().windowAction(focusSharedTidReq);
                Sleep(30);
                const int passiveLangReqsOnSharedTid = fx.inputLangChangeReqCount.load();
                const bool keptFgAfterSharedSwitch = (!fgReady || GetForegroundWindow() == fx.primaryWnd);
                if (origSharedHkl && GetKeyboardLayout(fx.threadId) != origSharedHkl) {
                    SendMessageW(
                        fx.primaryWnd,
                        WM_INPUTLANGCHANGEREQUEST,
                        0,
                        reinterpret_cast<LPARAM>(origSharedHkl));
                }

                DestroyWindow(zoomIconicWnd);
                (void)sharedSiblingGotFg;
                if (!focusZoomRes.ok ||
                    !focusSharedRes.ok ||
                    !unzoomedCleanly ||
                    !keptFgAfterZoomUnstage ||
                    !keptFgAfterSharedSwitch ||
                    (fgReady && passiveLangReqsOnSharedTid != 0)) {
                    std::fprintf(
                        stderr,
                        "[self-test-stage-win] FAIL #11l: same-tid HKL/zoom focus isolation failed (unzoom=%d fg1=%d fg2=%d langReqs=%d)\n",
                        unzoomedCleanly ? 1 : 0,
                        keptFgAfterZoomUnstage ? 1 : 0,
                        keptFgAfterSharedSwitch ? 1 : 0,
                        passiveLangReqsOnSharedTid);
                    StageCoordinatorWin::instance().shutdown();
                    fx.stop();
                    return 1;
                }
            }
        }

        // 11m. Verify Physical-Monitor Existing Window Anti-Kidnap + Unpumped Physical Foreground Thread Anti-Deadlock:
        // Clicking/focusing an ALREADY-VISIBLE window on the physical PC monitor (`EVENT_SYSTEM_FOREGROUND` without
        // `EVENT_OBJECT_SHOW`) right after a remote phone tap (`noteRemoteInteraction()`) MUST NOT kidnap that
        // physical-PC window onto the virtual Stage display, AND holding foreground on an unpumped thread while an
        // owned modal triggers observer adoption + `windowAction` MUST complete in < 1000ms without ABBA deadlock!
        {
            HWND existingPhysWnd = CreateWindowExW(
                WS_EX_APPWINDOW,
                L"OrbisStageWinSelfTestClass",
                L"Orbis Existing Physical App Window",
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                160,
                160,
                680,
                480,
                nullptr,
                nullptr,
                GetModuleHandleW(nullptr),
                &fx);
            if (existingPhysWnd) {
                Sleep(30);
                // Clear any initial creation `recentlyShown` window by expiring or testing foreground-only on `fx.primaryWnd`
                // (which has been visible on the physical monitor since #11k)!
                StageCoordinatorWin::instance().noteRemoteInteraction();
                AllowSetForegroundWindow(ASFW_ANY);
                SetForegroundWindow(fx.primaryWnd);
                StageCoordinatorWin::instance().onObserverForegroundChanged(fx.primaryWnd);
                HMONITOR primMonNow = MonitorFromWindow(fx.primaryWnd, MONITOR_DEFAULTTONULL);
                if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.secondaryWnd ||
                    StageDisplayManagerWin::instance().isOurVirtualMonitor(primMonNow)) {
                    std::fprintf(stderr, "[self-test-stage-win] FAIL #11m-a: physical-PC click on existing visible window was kidnapped onto Stage\n");
                    DestroyWindow(existingPhysWnd);
                    StageCoordinatorWin::instance().shutdown();
                    fx.stop();
                    return 1;
                }

                // Now put `existingPhysWnd` (owned by this non-pumping main caller thread!) as foreground and
                // trigger concurrent observer adoption from a background thread while calling `windowAction` here!
                SetForegroundWindow(existingPhysWnd);
                const uint64_t tDeadlockStart = stageMonotonicMs();
                HWND transientPopup = CreateWindowExW(
                    WS_EX_DLGMODALFRAME,
                    L"OrbisStageWinSelfTestClass",
                    L"Orbis Concurrent Observer Modal",
                    WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
                    200,
                    200,
                    500,
                    360,
                    fx.secondaryWnd,
                    nullptr,
                    GetModuleHandleW(nullptr),
                    &fx);
                std::thread obsRaceThread([transientPopup]() {
                    if (transientPopup) {
                        StageCoordinatorWin::instance().onObserverWindowShown(transientPopup);
                    }
                });
                StageWindowActionRequest concurrentFocusReq{};
                concurrentFocusReq.action = "focus";
                concurrentFocusReq.windowId = formatStageHwnd(fx.secondaryWnd);
                const auto concurrentFocusRes = StageCoordinatorWin::instance().windowAction(concurrentFocusReq);
                obsRaceThread.join();
                const uint64_t elapsedMs = stageMonotonicMs() - tDeadlockStart;
                if (transientPopup) {
                    DestroyWindow(transientPopup);
                    StageCoordinatorWin::instance().onObserverWindowClosed(transientPopup);
                }
                if (!concurrentFocusRes.ok || elapsedMs > 2500) {
                    DestroyWindow(existingPhysWnd);
                    std::fprintf(
                        stderr,
                        "[self-test-stage-win] FAIL #11m-b: concurrent observer + unpumped foreground thread stalled (%llums)\n",
                        static_cast<unsigned long long>(elapsedMs));
                    StageCoordinatorWin::instance().shutdown();
                    fx.stop();
                    return 1;
                }

                // #11m-c: Same-thread re-entrant observer callbacks while holding `stageLifecycleMutex()`
                // (reproducing the exact `WinEventProc` -> `PeekMessageW` -> `KiUserCallbackDispatcher`
                // re-entry on `libwinpthread` `std::timed_mutex` that deadlocked Thread 8 in live PID 47432).
                reentrantProbeTarget.store(existingPhysWnd, std::memory_order_release);
                armReentrantObserverProbe.store(true, std::memory_order_release);
                const uint64_t tReentrantStart = stageMonotonicMs();
                HWND reentrantModal = CreateWindowExW(
                    WS_EX_DLGMODALFRAME,
                    L"OrbisStageWinSelfTestClass",
                    L"Orbis Reentrant Lifecycle Modal",
                    WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
                    220,
                    220,
                    480,
                    340,
                    fx.secondaryWnd,
                    nullptr,
                    GetModuleHandleW(nullptr),
                    &fx);
                if (reentrantModal) {
                    StageCoordinatorWin::instance().onObserverWindowShown(reentrantModal);
                    DestroyWindow(reentrantModal);
                    StageCoordinatorWin::instance().onObserverWindowClosed(reentrantModal);
                }
                const uint64_t reentrantElapsedMs = stageMonotonicMs() - tReentrantStart;
                armReentrantObserverProbe.store(false, std::memory_order_release);
                DestroyWindow(existingPhysWnd);
                if (reentrantProbeCompletedCount.load(std::memory_order_acquire) != 1 ||
                    reentrantElapsedMs > 1200) {
                    std::fprintf(
                        stderr,
                        "[self-test-stage-win] FAIL #11m-c: re-entrant observer lock probe failed (count=%d elapsed=%llums)\n",
                        reentrantProbeCompletedCount.load(),
                        static_cast<unsigned long long>(reentrantElapsedMs));
                    StageCoordinatorWin::instance().shutdown();
                    fx.stop();
                    return 1;
                }
            }
        }

        // 11n. Verify Portrait Wide-Canvas Fit-Height without DPI miniaturization or monitor hot-plugging:
        // staging a wide-minimum window (`740 epx`) in portrait expands `shownArea` across the ~1.82x wide canvas
        // while keeping full crisp DPI, and switching back restores the portrait slice in 0ms!
        {
            const StageDisplaySnapshot dispBeforeWide = StageCoordinatorWin::instance().activeDisplay();
            const HWND prevActiveStageWnd = StageCoordinatorWin::instance().activePrimaryHwnd()
                ? StageCoordinatorWin::instance().activePrimaryHwnd()
                : fx.secondaryWnd;
            HWND wideBenchWnd = CreateWindowExW(
                WS_EX_APPWINDOW,
                L"OrbisStageWinSelfTestClass",
                L"Orbis Wide File Manager Test",
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                160,
                160,
                1100,
                680,
                nullptr,
                nullptr,
                GetModuleHandleW(nullptr),
                &fx);
            if (wideBenchWnd) {
                SetPropW(
                    wideBenchWnd,
                    L"OrbisTestMinLogicalX",
                    reinterpret_cast<HANDLE>(static_cast<intptr_t>(740)));
                StageWindowActionRequest focusWideReq{};
                focusWideReq.action = "focus";
                focusWideReq.windowId = formatStageHwnd(wideBenchWnd);
                const auto focusWideRes = StageCoordinatorWin::instance().windowAction(focusWideReq);
                const StageDisplaySnapshot dispDuringWide = StageCoordinatorWin::instance().activeDisplay();

                StageWindowActionRequest focusBackReq{};
                focusBackReq.action = "focus";
                focusBackReq.windowId = formatStageHwnd(prevActiveStageWnd);
                const auto focusBackRes = StageCoordinatorWin::instance().windowAction(focusBackReq);

                RemovePropW(wideBenchWnd, L"OrbisTestMinLogicalX");
                DestroyWindow(wideBenchWnd);

                if (!focusWideRes.ok ||
                    !focusWideRes.shownArea.has_value() ||
                    !focusBackRes.ok ||
                    !focusBackRes.shownArea.has_value() ||
                    dispDuringWide.gdiDeviceName != dispBeforeWide.gdiDeviceName ||
                    dispDuringWide.dpiScalePercent != dispBeforeWide.dpiScalePercent ||
                    std::abs(dispBeforeWide.workWidth - focusBackRes.shownArea->width) > 4 ||
                    std::abs(dispDuringWide.workWidth - focusWideRes.shownArea->width) > 4 ||
                    focusWideRes.shownArea->width <= focusBackRes.shownArea->width + 200) {
                    std::fprintf(
                        stderr,
                        "[self-test-stage-win] FAIL #11n: wide Fit-Height canvas / rcWork fencing switch failed (wideShown=%dx%d wideWork=%d backShown=%dx%d beforeWork=%d dpi=%d->%d)\n",
                        focusWideRes.shownArea ? focusWideRes.shownArea->width : -1,
                        focusWideRes.shownArea ? focusWideRes.shownArea->height : -1,
                        dispDuringWide.workWidth,
                        focusBackRes.shownArea ? focusBackRes.shownArea->width : -1,
                        focusBackRes.shownArea ? focusBackRes.shownArea->height : -1,
                        dispBeforeWide.workWidth,
                        dispBeforeWide.dpiScalePercent,
                        dispDuringWide.dpiScalePercent);
                    StageCoordinatorWin::instance().shutdown();
                    fx.stop();
                    return 1;
                }

                // 11o. ADR-0148 §3.1: Verify dynamic `mi.rcWork` snaps back to 1.0x portrait slice after wide-window exit
                // AND any custom non-activating popup (`WS_EX_NOACTIVATE`) spilling past `portraitWork.right` into `1.0x..1.82x`
                // expands `shownArea` immediately without resizing primary window, then retracts cleanly on hide!
                const StageDisplaySnapshot dispAfterBack = StageCoordinatorWin::instance().activeDisplay();
                const StageRect basePortraitShown = *focusBackRes.shownArea;
                if (std::abs(dispAfterBack.workWidth - basePortraitShown.width) > 4 ||
                    dispAfterBack.physWidth <= basePortraitShown.width + 200) {
                    std::fprintf(
                        stderr,
                        "[self-test-stage-win] FAIL #11o-a: portrait mi.rcWork fence did not restore (workW=%d physW=%d shownW=%d)\n",
                        dispAfterBack.workWidth,
                        dispAfterBack.physWidth,
                        basePortraitShown.width);
                    StageCoordinatorWin::instance().shutdown();
                    fx.stop();
                    return 1;
                }
                HWND overhangPopup = CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                    L"OrbisStageWinSelfTestClass",
                    L"",
                    WS_POPUP | WS_VISIBLE,
                    basePortraitShown.x + basePortraitShown.width - 48,
                    basePortraitShown.y + 120,
                    240,
                    300,
                    prevActiveStageWnd,
                    nullptr,
                    GetModuleHandleW(nullptr),
                    &fx);
                if (overhangPopup) {
                    StageCoordinatorWin::instance().onObserverWindowShown(overhangPopup);
                    const auto expandedShown = StageCoordinatorWin::instance().activePhysicalShownArea();
                    ShowWindow(overhangPopup, SW_HIDE);
                    StageCoordinatorWin::instance().onObserverWindowHidden(overhangPopup);
                    const auto retractedShown = StageCoordinatorWin::instance().activePhysicalShownArea();
                    DestroyWindow(overhangPopup);

                    if (!expandedShown.has_value() ||
                        expandedShown->width < basePortraitShown.width + 160 ||
                        !retractedShown.has_value() ||
                        std::abs(retractedShown->width - basePortraitShown.width) > 4) {
                        std::fprintf(
                            stderr,
                            "[self-test-stage-win] FAIL #11o-b: portrait popup overhang union/retract failed (base=%d expanded=%d retracted=%d)\n",
                            basePortraitShown.width,
                            expandedShown ? expandedShown->width : -1,
                            retractedShown ? retractedShown->width : -1);
                        StageCoordinatorWin::instance().shutdown();
                        fx.stop();
                        return 1;
                    }
                }
            }
        }

        // Teardown Stage -> verify promoted `primaryWnd` and earlier `secondaryWnd` both sit at exact original frames and HUD tears down!
        StageConfigureRequest stopReq{};
        stopReq.stageMode = "desktop";
        StageCoordinatorWin::instance().configure(stopReq);
        Sleep(120);

        if (StageMirrorHudManagerWin::instance().hudHwnd() != nullptr) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #11g: Mirror HUD did not tear down on desktop exit\n");
            fx.stop();
            return 1;
        }
        const StageRect finalPrimary = getWindowRawRectPhys(fx.primaryWnd);
        const StageRect finalSecondary = getWindowRawRectPhys(fx.secondaryWnd);
        if (std::abs(finalPrimary.x - origPrimaryRect.x) > 4 ||
            std::abs(finalPrimary.width - origPrimaryRect.width) > 4 ||
            std::abs(finalPrimary.height - origPrimaryRect.height) > 4 ||
            std::abs(finalSecondary.x - origSecondaryRect.x) > 4 ||
            std::abs(finalSecondary.width - origSecondaryRect.width) > 4 ||
            std::abs(finalSecondary.height - origSecondaryRect.height) > 4) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #11: windows did not restore pixel-accurately (prim=%d,%d %dx%d vs %d,%d %dx%d; sec=%d,%d %dx%d vs %d,%d %dx%d)\n",
                finalPrimary.x,
                finalPrimary.y,
                finalPrimary.width,
                finalPrimary.height,
                origPrimaryRect.x,
                origPrimaryRect.y,
                origPrimaryRect.width,
                origPrimaryRect.height,
                finalSecondary.x,
                finalSecondary.y,
                finalSecondary.width,
                finalSecondary.height,
                origSecondaryRect.x,
                origSecondaryRect.y,
                origSecondaryRect.width,
                origSecondaryRect.height);
            fx.stop();
            return 1;
        }
    }

    const auto launcherSnap = queryStageLauncherWin("", false, {});
    {
        wchar_t winDir[MAX_PATH]{};
        wchar_t sysDir[MAX_PATH]{};
        GetWindowsDirectoryW(winDir, MAX_PATH);
        GetSystemDirectoryW(sysDir, MAX_PATH);
        const std::wstring explorerExe = std::wstring(winDir) + L"\\explorer.exe";
        const std::wstring cmdExe = std::wstring(sysDir) + L"\\cmd.exe";
        if (!isWindowsGuiExecutablePathWin(explorerExe) ||
            isWindowsGuiExecutablePathWin(cmdExe)) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #12a: PE GUI/CUI subsystem classifier mismatch\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        if (!msixAumidMatchesExePathWin(
                "shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
                "c:\\program files\\windowsapps\\microsoft.windowsnotepad_11.2609.11.0_x64__8wekyb3d8bbwe\\notepad\\notepad.exe") ||
            !msixAumidMatchesExePathWin(
                "ms-settings:",
                "c:\\windows\\immersivecontrolpanel\\systemsettings.exe") ||
            msixAumidMatchesExePathWin(
                "shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
                "c:\\program files\\windowsapps\\microsoft.paint_11.2609.441.0_x64__8wekyb3d8bbwe\\paintapp\\mspaint.exe") ||
            msixAumidMatchesExePathWin(
                "shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
                "c:\\program files\\windowsapps\\microsoft.windowsnotepad_11.2609.11.0_x64__wrongpub\\notepad.exe")) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #12b: MSIX AUMID to WindowsApps exe matcher failed\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        if (launcherSnap.apps.empty() || launcherSnap.apps.size() > 256) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #12c: launcher apps count out of bounds (%zu)\n",
                launcherSnap.apps.size());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
        for (const auto& a : launcherSnap.apps) {
            const std::string lowerId = stageToLowerAscii(a.appId);
            const std::string lowerName = stageToLowerAscii(a.appName);
            const size_t idUtf16Len = stageUtf8ToWide(a.appId).size();
            const size_t nameUtf16Len = stageUtf8ToWide(a.appName).size();
            if (idUtf16Len == 0 ||
                idUtf16Len > 256 ||
                nameUtf16Len == 0 ||
                nameUtf16Len > 256 ||
                lowerId.rfind("http://", 0) == 0 ||
                lowerId.rfind("https://", 0) == 0 ||
                lowerName.rfind("ms-resource:", 0) == 0 ||
                (!a.appName.empty() && a.appName[0] == '@')) {
                std::fprintf(
                    stderr,
                    "[self-test-stage-win] FAIL #12d: invalid launcher app leaked (name='%s' id='%s' u16=%zu/%zu)\n",
                    a.appName.c_str(),
                    a.appId.c_str(),
                    nameUtf16Len,
                    idUtf16Len);
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }
        }
        // Verify Pinyin & English search filtering works across the full pre-truncation catalog!
        const auto searchNotepad = queryStageLauncherWin("notepad", false, {});
        const auto searchSettings = queryStageLauncherWin("settings", false, {});
        if (searchNotepad.apps.empty() || searchSettings.apps.empty()) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #12e: launcher query search missed well-known system apps (notepad=%zu settings=%zu)\n",
                searchNotepad.apps.size(),
                searchSettings.apps.size());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
    }
    {
        std::string t, s, b;
        const std::string sampleXml =
            "<toast><visual><binding template=\"ToastGeneric\">"
            "<text id=\"1\">微信 &amp; 团队</text>"
            "<text id=\"2\">产品群</text>"
            "<text id=\"3\">今晚 20:00 评审 &lt;Stage&gt;</text>"
            "<text placement=\"attribution\">来自桌面</text>"
            "</binding></visual></toast>";
        if (!parseWindowsToastXmlTexts(sampleXml, t, s, b) ||
            t != "微信 & 团队" ||
            s != "产品群" ||
            b != "今晚 20:00 评审 <Stage>") {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #12: toast XML parser mismatch (t='%s' s='%s' b='%s')\n",
                t.c_str(),
                s.c_str(),
                b.c_str());
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
        }
    }

    // 13. Verify protected system/infra firewall + Orbis Host Stage inclusion + 0-window background tray app recognition + `quit_app` force-kill
    // of a `WM_CLOSE`-ignoring background process!
    if (!isOrbisHostGuiExeWin("D:\\Orbis Host\\OrbisHost.exe", "OrbisHost") ||
        !isOrbisHostGuiExeWin("C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Orbis Host.lnk", "Orbis Host") ||
        !isOrbisHostGuiExeWin("", "Orbis Host") ||
        isOrbisHostGuiExeWin("D:\\Orbis Host\\orbis-desktop-helper.exe", "orbis-desktop-helper") ||
        isOrbisHostGuiExeWin("D:\\OrbisKVM\\orbis-kvm.exe", "orbis-kvm") ||
        !isProtectedFromStageQuitWin(9999, "D:\\Orbis Host\\OrbisHost.exe", "OrbisHost") ||
        !isProtectedFromStageQuitWin(9999, "C:\\Windows\\explorer.exe", "explorer") ||
        !isProtectedFromStageQuitWin(9999, "C:\\Program Files\\Tailscale\\tailscale-ipn.exe", "tailscale-ipn") ||
        isProtectedFromStageQuitWin(9999, "D:\\ClashVerge\\clash-verge.exe", "clash-verge")) {
        std::fprintf(stderr, "[self-test-stage-win] FAIL #13a: protected quit_app firewall / OrbisHost inclusion check failed\n");
        StageCoordinatorWin::instance().shutdown();
        fx.stop();
        return 1;
    }
    {
        wchar_t selfExe[MAX_PATH]{};
        wchar_t tempDir[MAX_PATH]{};
        if (GetModuleFileNameW(nullptr, selfExe, MAX_PATH) > 0 &&
            GetTempPathW(MAX_PATH, tempDir) > 0) {
            const std::wstring dummyExe =
                std::wstring(tempDir) + L"orbis-stage-hung-dummy-" + std::to_wstring(GetCurrentProcessId()) + L".exe";
            DeleteFileW(dummyExe.c_str());
            if (CopyFileW(selfExe, dummyExe.c_str(), FALSE)) {
                const std::wstring selfPathW(selfExe);
                const size_t lastSlash = selfPathW.find_last_of(L"\\/");
                if (lastSlash != std::wstring::npos) {
                    const std::wstring selfDirW = selfPathW.substr(0, lastSlash);
                    wchar_t curPathBuf[8192]{};
                    const DWORD curLen = GetEnvironmentVariableW(L"PATH", curPathBuf, 8191);
                    const std::wstring nextPath = curLen > 0
                        ? (selfDirW + L";" + std::wstring(curPathBuf, curLen))
                        : selfDirW;
                    SetEnvironmentVariableW(L"PATH", nextPath.c_str());
                }
                std::wstring cmdLine = L"\"" + dummyExe + L"\" --self-test-hung-dummy";
                STARTUPINFOW si{};
                si.cb = sizeof(si);
                PROCESS_INFORMATION pi{};
                if (CreateProcessW(
                        dummyExe.c_str(),
                        cmdLine.data(),
                        nullptr,
                        nullptr,
                        FALSE,
                        0,
                        nullptr,
                        nullptr,
                        &si,
                        &pi)) {
                    CloseHandle(pi.hThread);
                    const uint32_t dummyPid = pi.dwProcessId;
                    const std::string dummyUtf8Path = stageWideToUtf8(dummyExe);

                    bool foundBgApp = false;
                    for (int attempt = 0; attempt < 25 && !foundBgApp; ++attempt) {
                        Sleep(40);
                        const auto bgSnap = queryStageLauncherWin("", false, {});
                        for (const auto& a : bgSnap.apps) {
                            if (a.pid == dummyPid && a.isRunning && a.windowCount == 0) {
                                foundBgApp = true;
                                break;
                            }
                        }
                    }
                    if (!foundBgApp) {
                        std::fprintf(
                            stderr,
                            "[self-test-stage-win] FAIL #13b: 0-window background tray dummy (pid=%u) was not recognized by queryStageLauncherWin\n",
                            dummyPid);
                        TerminateProcess(pi.hProcess, 1);
                        WaitForSingleObject(pi.hProcess, 500);
                        CloseHandle(pi.hProcess);
                        DeleteFileW(dummyExe.c_str());
                        StageCoordinatorWin::instance().shutdown();
                        fx.stop();
                        return 1;
                    }

                    if (hasIdd) {
                        int launchCalls = 0;
                        std::wstring lastLaunchedSpec;
                        StageHostBridge wakeBridge{};
                        wakeBridge.launchInteractiveTarget = [&launchCalls, &lastLaunchedSpec](const std::wstring& spec, bool) -> bool {
                            ++launchCalls;
                            lastLaunchedSpec = spec;
                            return true;
                        };
                        StageCoordinatorWin::instance().attachBridge(wakeBridge);

                        const std::string dummyLnkLaunchSpec = dummyUtf8Path + ".lnk";
                        StageWindowActionRequest openReq{};
                        openReq.action = "open_app";
                        openReq.bundleId = dummyUtf8Path;
                        openReq.appId = dummyLnkLaunchSpec;
                        openReq.appName = "Orbis Hung Tray Dummy";
                        openReq.viewportPoints = StageViewport{390.0, 844.0, 3.0};
                        const auto openRes = StageCoordinatorWin::instance().windowAction(openReq);
                        HWND wokenHwnd = parseStageHwnd(openRes.windowId);
                        wchar_t wokenTitleBuf[128]{};
                        DWORD_PTR titleLen = 0;
                        if (wokenHwnd) {
                            if (!SendMessageTimeoutW(
                                    wokenHwnd,
                                    WM_GETTEXT,
                                    127,
                                    reinterpret_cast<LPARAM>(wokenTitleBuf),
                                    SMTO_ABORTIFHUNG | SMTO_BLOCK,
                                    450,
                                    &titleLen) ||
                                wokenTitleBuf[0] == L'\0') {
                                InternalGetWindowText(wokenHwnd, wokenTitleBuf, 127);
                            }
                        }
                        const std::wstring wokenTitle(wokenTitleBuf);
                        if (!openRes.ok ||
                            launchCalls != 0 ||
                            openRes.pid != dummyPid ||
                            !wokenHwnd ||
                            !IsWindowVisible(wokenHwnd) ||
                            wokenTitle != L"Orbis Tray Main Window") {
                            std::fprintf(
                                stderr,
                                "[self-test-stage-win] FAIL #13d: open_app did not wake existing tray window in-place (ok=%d launchCalls=%d resPid=%u wid='%s' title='%s' err='%s')\n",
                                openRes.ok ? 1 : 0,
                                launchCalls,
                                openRes.pid,
                                openRes.windowId.c_str(),
                                stageWideToUtf8(wokenTitle).c_str(),
                                openRes.error.c_str());
                            TerminateProcess(pi.hProcess, 1);
                            WaitForSingleObject(pi.hProcess, 500);
                            CloseHandle(pi.hProcess);
                            DeleteFileW(dummyExe.c_str());
                            StageCoordinatorWin::instance().shutdown();
                            fx.stop();
                            return 1;
                        }

                        StageWindowActionRequest newWinReq{};
                        newWinReq.action = "new_window";
                        newWinReq.bundleId = dummyUtf8Path;
                        newWinReq.appId = dummyLnkLaunchSpec;
                        newWinReq.appName = "Orbis Hung Tray Dummy";
                        const auto newWinRes = StageCoordinatorWin::instance().windowAction(newWinReq);
                        if (!newWinRes.ok ||
                            launchCalls != 1 ||
                            stageWideToUtf8(lastLaunchedSpec) != dummyLnkLaunchSpec ||
                            newWinRes.bundleId != dummyUtf8Path) {
                            std::fprintf(
                                stderr,
                                "[self-test-stage-win] FAIL #13e: new_window did not preserve appId launchSpec while binding canonical bundleId (ok=%d launchCalls=%d spec='%s' bundle='%s' err='%s')\n",
                                newWinRes.ok ? 1 : 0,
                                launchCalls,
                                stageWideToUtf8(lastLaunchedSpec).c_str(),
                                newWinRes.bundleId.c_str(),
                                newWinRes.error.c_str());
                            TerminateProcess(pi.hProcess, 1);
                            WaitForSingleObject(pi.hProcess, 500);
                            CloseHandle(pi.hProcess);
                            DeleteFileW(dummyExe.c_str());
                            StageCoordinatorWin::instance().shutdown();
                            fx.stop();
                            return 1;
                        }
                    }

                    StageWindowActionRequest quitReq{};
                    quitReq.action = "quit_app";
                    quitReq.pid = dummyPid;
                    quitReq.bundleId = dummyUtf8Path;
                    quitReq.appId = dummyUtf8Path;
                    quitReq.appName = "Orbis Hung Tray Dummy";
                    const auto quitRes = StageCoordinatorWin::instance().windowAction(quitReq);
                    const DWORD waitRc = WaitForSingleObject(pi.hProcess, 600);
                    if (!quitRes.ok || waitRc != WAIT_OBJECT_0) {
                        std::fprintf(
                            stderr,
                            "[self-test-stage-win] FAIL #13c: quit_app failed to terminate WM_CLOSE-ignoring background dummy (ok=%d wait=%lu err=%s)\n",
                            quitRes.ok ? 1 : 0,
                            static_cast<unsigned long>(waitRc),
                            quitRes.error.c_str());
                        TerminateProcess(pi.hProcess, 1);
                        WaitForSingleObject(pi.hProcess, 500);
                        CloseHandle(pi.hProcess);
                        DeleteFileW(dummyExe.c_str());
                        StageCoordinatorWin::instance().shutdown();
                        fx.stop();
                        return 1;
                    }
                    CloseHandle(pi.hProcess);
                }
                DeleteFileW(dummyExe.c_str());
            }
        }
    }

    std::string lnkSelfTestErr;
    if (!verifyShortcutIdentityResolutionSelfTestWin(lnkSelfTestErr)) {
        std::fprintf(
            stderr,
            "[self-test-stage-win] FAIL #13f: shortcut identity resolution check failed: %s\n",
            lnkSelfTestErr.c_str());
        StageCoordinatorWin::instance().shutdown();
        StageCoordinatorWin::instance().attachBridge(StageHostBridge{});
        fx.stop();
        return 1;
    }

    std::fprintf(
        stdout,
        "[self-test-stage-win] PASS: windows=%zu apps=%zu hasIdd=%d\n",
        launcherSnap.windows.size(),
        launcherSnap.apps.size(),
        hasIdd ? 1 : 0);

    (void)selfPid;
    (void)topMenus;
    StageCoordinatorWin::instance().shutdown();
    StageCoordinatorWin::instance().attachBridge(StageHostBridge{});
    fx.stop();
    return 0;
}

int runSelfTestHungTrayDummyWin() {
    static HWND sMainHiddenWnd = nullptr;
    static HWND sDecoyPoolWnd = nullptr;

    WNDCLASSEXW mainWc{};
    mainWc.cbSize = sizeof(mainWc);
    mainWc.lpfnWndProc = [](HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) -> LRESULT {
        if (msg == WM_CLOSE) {
            // Simulate close-to-tray apps (like NTQQ / Electron) that hide on WM_CLOSE instead of exiting!
            ShowWindow(hwnd, SW_HIDE);
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    };
    mainWc.hInstance = GetModuleHandleW(nullptr);
    mainWc.lpszClassName = L"Chrome_WidgetWin_1";
    RegisterClassExW(&mainWc);

    // Create a hidden decoy pool window AND the true hidden logged-in main window (both SW_HIDE)
    sDecoyPoolWnd = CreateWindowExW(
        0,
        L"Chrome_WidgetWin_1",
        L"Orbis Decoy Pool Window",
        WS_OVERLAPPEDWINDOW,
        240,
        200,
        720,
        540,
        nullptr,
        nullptr,
        mainWc.hInstance,
        nullptr);

    sMainHiddenWnd = CreateWindowExW(
        0,
        L"Chrome_WidgetWin_1",
        L"Orbis Tray Main Window",
        WS_OVERLAPPEDWINDOW,
        160,
        120,
        900,
        680,
        nullptr,
        nullptr,
        mainWc.hInstance,
        nullptr);

    WNDCLASSEXW trayWc{};
    trayWc.cbSize = sizeof(trayWc);
    trayWc.lpfnWndProc = [](HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) -> LRESULT {
        if (msg == WM_CLOSE) {
            return 0;
        }
        // Respond to Electron NotifyIconHost callback (`WM_APP + 1`, post-login `icon_id == 3`, `WM_LBUTTONUP`)
        if (msg == (WM_APP + 1) && wp == 3 && lp == WM_LBUTTONUP) {
            if (sMainHiddenWnd && IsWindow(sMainHiddenWnd)) {
                ShowWindow(sMainHiddenWnd, SW_SHOW);
            }
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    };
    trayWc.hInstance = GetModuleHandleW(nullptr);
    trayWc.lpszClassName = L"Electron_NotifyIconHostWindow";
    RegisterClassExW(&trayWc);

    HWND hiddenTrayWnd = CreateWindowExW(
        0,
        L"Electron_NotifyIconHostWindow",
        L"",
        WS_POPUP,
        0,
        0,
        0,
        0,
        nullptr,
        nullptr,
        trayWc.hInstance,
        nullptr);
    SetTimer(hiddenTrayWnd, 1, 45000, nullptr);

    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        if (msg.message == WM_TIMER && msg.hwnd == hiddenTrayWnd && msg.wParam == 1) {
            break;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    if (sMainHiddenWnd && IsWindow(sMainHiddenWnd)) {
        DestroyWindow(sMainHiddenWnd);
    }
    if (sDecoyPoolWnd && IsWindow(sDecoyPoolWnd)) {
        DestroyWindow(sDecoyPoolWnd);
    }
    if (hiddenTrayWnd && IsWindow(hiddenTrayWnd)) {
        DestroyWindow(hiddenTrayWnd);
    }
    return 0;
}

} // namespace orbis_stage_win
