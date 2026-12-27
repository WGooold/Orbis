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

struct SelfTestFixture {
    std::atomic<bool> ready{false};
    std::atomic<int> invokedMenuCmd{0};
    std::atomic<int> pointerDownCount{0};
    HWND primaryWnd = nullptr;
    HWND editWnd = nullptr;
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
            self->invokedMenuCmd.store(LOWORD(wParam));
            return 0;
        }
        if ((msg == WM_SETFOCUS || msg == WM_USER + 998) && self && self->editWnd) {
            SetFocus(self->editWnd);
            return 0;
        }
        if (msg == WM_POINTERDOWN || msg == WM_POINTERUPDATE || msg == WM_POINTERUP) {
            if (msg == WM_POINTERDOWN && self) {
                self->pointerDownCount.fetch_add(1);
            }
            return 0;
        }
        if (msg == WM_LBUTTONDOWN && self) {
            self->pointerDownCount.fetch_add(1);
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

        // Verify Native PT_TOUCH synthetic touch injection on virtual display!
        if (cfgRes.nativeTouch && cfgRes.shownArea) {
            std::string touchErr;
            StageTouchContact c0{0, 120.0, 60.0, 0.7, 0, 0};
            if (!StageInputManagerWin::instance().injectMultiTouch("down", "touch", {c0}, *cfgRes.shownArea, touchErr) ||
                !StageInputManagerWin::instance().injectMultiTouch("up", "touch", {c0}, *cfgRes.shownArea, touchErr)) {
                std::fprintf(stderr, "[self-test-stage-win] FAIL #8: PT_TOUCH injection failed (%s)\n", touchErr.c_str());
                StageCoordinatorWin::instance().shutdown();
                fx.stop();
                return 1;
            }
        }

        // Verify atomic CJK + backspace text.commit into EDIT control!
        Sleep(60);
        StageCoordinatorWin::instance().ensureStageKeyboardTargetActiveFast();
        SendMessageW(fx.primaryWnd, WM_USER + 998, 0, 0);
        SendMessageW(fx.editWnd, WM_SETTEXT, 0, reinterpret_cast<LPARAM>(L"abc"));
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
            std::fprintf(stderr, "[self-test-stage-win] FAIL #9b: expected 'a你好Stage', got '%s'\n", gotUtf8.c_str());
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

        // Teardown Stage -> verify window restores to physical monitor and virtual display unplugs!
        StageConfigureRequest stopReq{};
        stopReq.stageMode = "desktop";
        StageCoordinatorWin::instance().configure(stopReq);
        Sleep(120);

        const StageRect restoredPrimary = getWindowRawRectPhys(fx.primaryWnd);
        if (std::abs(restoredPrimary.x - origPrimaryRect.x) > 8 ||
            std::abs(restoredPrimary.width - origPrimaryRect.width) > 8) {
            std::fprintf(
                stderr,
                "[self-test-stage-win] FAIL #11: window did not restore cleanly (%d,%d %dx%d vs %d,%d %dx%d)\n",
                restoredPrimary.x,
                restoredPrimary.y,
                restoredPrimary.width,
                restoredPrimary.height,
                origPrimaryRect.x,
                origPrimaryRect.y,
                origPrimaryRect.width,
                origPrimaryRect.height);
            fx.stop();
            return 1;
        }
    }

    const auto launcherSnap = queryStageLauncherWin("", false, {});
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
