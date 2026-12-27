#include "stage_win_common.h"

#include <atomic>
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
    StageCoordinatorWin::instance().attachBridge(StageHostBridge{});

    const auto topMenus = queryStageMenuWin(0, {}, false, "");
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
        EnableWindow(fx.primaryWnd, TRUE);
        DestroyWindow(modalDlg);
        StageCoordinatorWin::instance().onObserverWindowClosed(modalDlg);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.primaryWnd) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #10e: Stage did not return to parent window after modal closed\n");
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
        StageCoordinatorWin::instance().configure(backPortReq);
        StageWindowActionRequest snapPrimAsSec{};
        snapPrimAsSec.action = "snap_secondary";
        snapPrimAsSec.windowId = formatStageHwnd(fx.primaryWnd);
        snapPrimAsSec.splitRatio = 0.5;
        StageCoordinatorWin::instance().windowAction(snapPrimAsSec);
        StageWindowActionRequest restoreCurPrim{};
        restoreCurPrim.action = "restore";
        restoreCurPrim.windowId = formatStageHwnd(fx.secondaryWnd);
        StageCoordinatorWin::instance().windowAction(restoreCurPrim);
        Sleep(50);
        if (StageCoordinatorWin::instance().activePrimaryHwnd() != fx.primaryWnd ||
            StageCoordinatorWin::instance().activeSecondaryHwnd() != nullptr ||
            !StageMirrorHudManagerWin::instance().hudHwnd() ||
            !IsWindowVisible(StageMirrorHudManagerWin::instance().hudHwnd())) {
            std::fprintf(stderr, "[self-test-stage-win] FAIL #11i: snapped secondary did not promote cleanly when primary restored\n");
            StageCoordinatorWin::instance().shutdown();
            fx.stop();
            return 1;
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
    std::fprintf(
        stdout,
        "[self-test-stage-win] PASS: windows=%zu apps=%zu hasIdd=%d\n",
        launcherSnap.windows.size(),
        launcherSnap.apps.size(),
        hasIdd ? 1 : 0);

    (void)selfPid;
    (void)topMenus;
    StageCoordinatorWin::instance().shutdown();
    fx.stop();
    return 0;
}

} // namespace orbis_stage_win
