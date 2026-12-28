#include "stage_win_common.h"

#include <dwmapi.h>
#include <shellscalingapi.h>
#include <windowsx.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <mutex>
#include <string>
#include <thread>

namespace orbis_stage_win {

namespace {

#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWA_BORDER_COLOR
#define DWMWA_BORDER_COLOR 34
#endif
#ifndef DWM_TNP_RECTDESTINATION
#define DWM_TNP_RECTDESTINATION 0x00000001
#endif
#ifndef DWM_TNP_OPACITY
#define DWM_TNP_OPACITY 0x00000004
#endif
#ifndef DWM_TNP_VISIBLE
#define DWM_TNP_VISIBLE 0x00000008
#endif
#ifndef DWM_TNP_SOURCECLIENTAREAONLY
#define DWM_TNP_SOURCECLIENTAREAONLY 0x00000010
#endif

constexpr UINT kWmHudReconcile = WM_USER + 410;
constexpr UINT kWmHudRefreshThumbSize = WM_USER + 411;
constexpr UINT kWmHudStop = WM_USER + 412;
constexpr UINT_PTR kTimerThumbSizePoll = 1;
constexpr UINT kThumbSizePollIntervalMs = 480;
constexpr wchar_t kMirrorHudClassName[] = L"OrbisStageMirrorHudWnd";

struct MirrorHudTargetConfig {
    bool stageActive = false;
    bool privacyCoverActive = false;
    HWND primaryHwnd = nullptr;
    std::string primaryAppName;
    HWND secondaryHwnd = nullptr;
    std::string secondaryAppName;
    double splitRatio = 0.5;
    StageRect physShownArea{};
};

enum class HudHitZone {
    None,
    DragArea,
    RecallButton,
    CollapseButton,
};

struct MirrorHudUiContext {
    HWND hwnd = nullptr;
    HTHUMBNAIL primaryThumb = nullptr;
    HWND primaryThumbSource = nullptr;
    SIZE primaryLastSrcSize{0, 0};

    HTHUMBNAIL secondaryThumb = nullptr;
    HWND secondaryThumbSource = nullptr;
    SIZE secondaryLastSrcSize{0, 0};

    bool thumbTimerArmed = false;
    bool collapsed = false;
    bool hasAnchor = false;
    int anchorRight = 0;
    int anchorBottom = 0;
    HMONITOR preferredPhysMonitor = nullptr;

    double dpiScale = 1.0;
    int headerHeight = 34;
    RECT recallBtnRc{};
    RECT collapseBtnRc{};
    RECT previewWellRc{};
    std::wstring displayTitle;

    HudHitZone hoverZone = HudHitZone::None;
    HudHitZone pressedZone = HudHitZone::None;
    bool trackingMouseLeave = false;

    bool dragging = false;
    POINT dragStartScreen{};
    RECT dragStartWndRc{};
};

struct MirrorHudSharedState {
    mutable std::mutex lifecycleMu;
    mutable std::mutex mu;
    MirrorHudTargetConfig target{};
    std::thread uiThread;
    std::atomic<DWORD> uiThreadId{0};
    std::atomic<HWND> hwnd{nullptr};
    std::atomic<bool> running{false};
    std::atomic<bool> threadReady{false};
    std::atomic<bool> stopRequested{false};
};

MirrorHudSharedState& hudState() {
    static auto* s = new MirrorHudSharedState();
    return *s;
}

void attachCurrentThreadToInputDesktop() {
    HDESK inputDesk = OpenInputDesktop(0, FALSE, GENERIC_ALL);
    if (!inputDesk) {
        inputDesk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS | DESKTOP_CREATEWINDOW);
    }
    if (inputDesk) {
        SetThreadDesktop(inputDesk);
        CloseDesktop(inputDesk);
    }
}

double queryPhysicalMonitorScale(HMONITOR hMon) {
    static HMODULE sShcore = LoadLibraryW(L"shcore.dll");
    using GetDpiFn = HRESULT(WINAPI*)(HMONITOR, MONITOR_DPI_TYPE, UINT*, UINT*);
    static auto sGetDpi = sShcore
        ? reinterpret_cast<GetDpiFn>(reinterpret_cast<void*>(GetProcAddress(sShcore, "GetDpiForMonitor")))
        : nullptr;
    if (sGetDpi && hMon) {
        UINT dx = 96;
        UINT dy = 96;
        if (SUCCEEDED(sGetDpi(hMon, MDT_EFFECTIVE_DPI, &dx, &dy)) && dx > 0) {
            return std::clamp(static_cast<double>(dx) / 96.0, 1.0, 3.5);
        }
    }
    return 1.0;
}

bool findTargetPhysicalMonitor(HMONITOR preferred, HMONITOR& outMon, RECT& outWork) {
    struct EnumCtx {
        HMONITOR preferred = nullptr;
        HMONITOR matchedPreferred = nullptr;
        RECT preferredWork{};
        HMONITOR primaryMon = nullptr;
        RECT primaryWork{};
        HMONITOR fallbackMon = nullptr;
        RECT fallbackWork{};
    } ctx;
    ctx.preferred = preferred;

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
            auto* c = reinterpret_cast<EnumCtx*>(lp);
            if (c->preferred && hMon == c->preferred) {
                c->matchedPreferred = hMon;
                c->preferredWork = mi.rcWork;
            }
            if ((mi.dwFlags & MONITORINFOF_PRIMARY) != 0) {
                c->primaryMon = hMon;
                c->primaryWork = mi.rcWork;
            }
            if (!c->fallbackMon) {
                c->fallbackMon = hMon;
                c->fallbackWork = mi.rcWork;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ctx));

    if (ctx.matchedPreferred) {
        outMon = ctx.matchedPreferred;
        outWork = ctx.preferredWork;
        return true;
    }
    if (ctx.primaryMon) {
        outMon = ctx.primaryMon;
        outWork = ctx.primaryWork;
        return true;
    }
    if (ctx.fallbackMon) {
        outMon = ctx.fallbackMon;
        outWork = ctx.fallbackWork;
        return true;
    }
    return false;
}

void setThumbPollTimerState(MirrorHudUiContext& ui, bool shouldArm) {
    if (!ui.hwnd || !IsWindow(ui.hwnd)) {
        ui.thumbTimerArmed = false;
        return;
    }
    if (shouldArm && !ui.thumbTimerArmed) {
        SetTimer(ui.hwnd, kTimerThumbSizePoll, kThumbSizePollIntervalMs, nullptr);
        ui.thumbTimerArmed = true;
    } else if (!shouldArm && ui.thumbTimerArmed) {
        KillTimer(ui.hwnd, kTimerThumbSizePoll);
        ui.thumbTimerArmed = false;
    }
}

void unregisterThumbnails(MirrorHudUiContext& ui) {
    if (ui.primaryThumb) {
        DwmUnregisterThumbnail(ui.primaryThumb);
        ui.primaryThumb = nullptr;
    }
    ui.primaryThumbSource = nullptr;
    ui.primaryLastSrcSize = SIZE{0, 0};

    if (ui.secondaryThumb) {
        DwmUnregisterThumbnail(ui.secondaryThumb);
        ui.secondaryThumb = nullptr;
    }
    ui.secondaryThumbSource = nullptr;
    ui.secondaryLastSrcSize = SIZE{0, 0};
}

RECT fitAspectInsideRect(const RECT& box, int srcW, int srcH) {
    const int boxW = std::max<int>(1, box.right - box.left);
    const int boxH = std::max<int>(1, box.bottom - box.top);
    if (srcW <= 0 || srcH <= 0) {
        return box;
    }
    const double scale = std::min(
        static_cast<double>(boxW) / static_cast<double>(srcW),
        static_cast<double>(boxH) / static_cast<double>(srcH));
    const int dstW = std::clamp(static_cast<int>(std::lround(srcW * scale)), 1, boxW);
    const int dstH = std::clamp(static_cast<int>(std::lround(srcH * scale)), 1, boxH);
    const int left = box.left + (boxW - dstW) / 2;
    const int top = box.top + (boxH - dstH) / 2;
    return RECT{left, top, left + dstW, top + dstH};
}

void bindAndPlaceSingleThumbnail(
    HWND hudHwnd,
    HWND sourceHwnd,
    HTHUMBNAIL& ioThumb,
    HWND& ioSource,
    SIZE& ioLastSrcSize,
    const RECT& destBox) {
    if (!sourceHwnd || !IsWindow(sourceHwnd) || destBox.right <= destBox.left || destBox.bottom <= destBox.top) {
        if (ioThumb) {
            DwmUnregisterThumbnail(ioThumb);
            ioThumb = nullptr;
        }
        ioSource = nullptr;
        ioLastSrcSize = SIZE{0, 0};
        return;
    }

    if (!ioThumb || ioSource != sourceHwnd) {
        if (ioThumb) {
            DwmUnregisterThumbnail(ioThumb);
            ioThumb = nullptr;
        }
        ioSource = nullptr;
        ioLastSrcSize = SIZE{0, 0};
        if (FAILED(DwmRegisterThumbnail(hudHwnd, sourceHwnd, &ioThumb)) || !ioThumb) {
            ioThumb = nullptr;
            return;
        }
        ioSource = sourceHwnd;
    }

    SIZE srcSz{};
    RECT fitted = destBox;
    if (SUCCEEDED(DwmQueryThumbnailSourceSize(ioThumb, &srcSz)) && srcSz.cx > 0 && srcSz.cy > 0) {
        ioLastSrcSize = srcSz;
        fitted = fitAspectInsideRect(destBox, srcSz.cx, srcSz.cy);
    }

    DWM_THUMBNAIL_PROPERTIES props{};
    props.dwFlags = DWM_TNP_RECTDESTINATION | DWM_TNP_VISIBLE | DWM_TNP_OPACITY | DWM_TNP_SOURCECLIENTAREAONLY;
    props.rcDestination = fitted;
    props.opacity = 255;
    props.fVisible = TRUE;
    props.fSourceClientAreaOnly = FALSE;
    DwmUpdateThumbnailProperties(ioThumb, &props);
}

void computeHeaderControls(MirrorHudUiContext& ui, int clientW, int clientH) {
    const double s = ui.dpiScale;
    const int padX = static_cast<int>(std::lround(8.0 * s));
    const int btnH = static_cast<int>(std::lround(22.0 * s));
    const int btnTop = std::max(2, (ui.headerHeight - btnH) / 2);
    const int collapseW = static_cast<int>(std::lround(24.0 * s));
    const int gap = static_cast<int>(std::lround(5.0 * s));
    const int recallW = static_cast<int>(std::lround(54.0 * s));

    ui.collapseBtnRc = RECT{
        clientW - padX - collapseW,
        btnTop,
        clientW - padX,
        btnTop + btnH,
    };
    ui.recallBtnRc = RECT{
        ui.collapseBtnRc.left - gap - recallW,
        btnTop,
        ui.collapseBtnRc.left - gap,
        btnTop + btnH,
    };

    if (ui.collapsed) {
        ui.previewWellRc = RECT{0, ui.headerHeight, clientW, ui.headerHeight};
    } else {
        const int wellPad = static_cast<int>(std::lround(6.0 * s));
        ui.previewWellRc = RECT{
            wellPad,
            ui.headerHeight,
            std::max(wellPad + 1, clientW - wellPad),
            std::max(ui.headerHeight + 1, clientH - wellPad),
        };
    }
}

void refreshThumbnailsForCurrentLayout(MirrorHudUiContext& ui, const MirrorHudTargetConfig& cfg) {
    if (ui.collapsed || !ui.hwnd) {
        unregisterThumbnails(ui);
        setThumbPollTimerState(ui, false);
        return;
    }

    const bool hasSecondary =
        cfg.secondaryHwnd != nullptr &&
        cfg.secondaryHwnd != cfg.primaryHwnd &&
        IsWindow(cfg.secondaryHwnd);
    if (!hasSecondary) {
        if (ui.secondaryThumb) {
            DwmUnregisterThumbnail(ui.secondaryThumb);
            ui.secondaryThumb = nullptr;
        }
        ui.secondaryThumbSource = nullptr;
        ui.secondaryLastSrcSize = SIZE{0, 0};
        bindAndPlaceSingleThumbnail(
            ui.hwnd,
            cfg.primaryHwnd,
            ui.primaryThumb,
            ui.primaryThumbSource,
            ui.primaryLastSrcSize,
            ui.previewWellRc);
        setThumbPollTimerState(ui, ui.primaryThumb != nullptr);
        return;
    }

    const int totalH = std::max<int>(4, ui.previewWellRc.bottom - ui.previewWellRc.top);
    const double ratio = std::clamp(cfg.splitRatio, 0.25, 0.75);
    const int divider = std::max(1, static_cast<int>(std::lround(2.0 * ui.dpiScale)));
    const int topH = std::clamp(static_cast<int>(std::lround(totalH * ratio)) - divider / 2, 16, std::max(16, totalH - 16));
    const RECT topBox{
        ui.previewWellRc.left,
        ui.previewWellRc.top,
        ui.previewWellRc.right,
        ui.previewWellRc.top + topH,
    };
    const RECT botBox{
        ui.previewWellRc.left,
        std::min(ui.previewWellRc.bottom, topBox.bottom + divider),
        ui.previewWellRc.right,
        ui.previewWellRc.bottom,
    };
    bindAndPlaceSingleThumbnail(
        ui.hwnd,
        cfg.primaryHwnd,
        ui.primaryThumb,
        ui.primaryThumbSource,
        ui.primaryLastSrcSize,
        topBox);
    bindAndPlaceSingleThumbnail(
        ui.hwnd,
        cfg.secondaryHwnd,
        ui.secondaryThumb,
        ui.secondaryThumbSource,
        ui.secondaryLastSrcSize,
        botBox);
    setThumbPollTimerState(ui, ui.primaryThumb != nullptr || ui.secondaryThumb != nullptr);
}

void checkAndRefreshIfThumbSourceResized(MirrorHudUiContext& ui) {
    if (ui.collapsed || !ui.hwnd || !IsWindowVisible(ui.hwnd)) {
        setThumbPollTimerState(ui, false);
        return;
    }
    bool changed = false;
    if (ui.primaryThumb) {
        SIZE cur{};
        if (SUCCEEDED(DwmQueryThumbnailSourceSize(ui.primaryThumb, &cur)) &&
            (cur.cx != ui.primaryLastSrcSize.cx || cur.cy != ui.primaryLastSrcSize.cy)) {
            changed = true;
        }
    }
    if (!changed && ui.secondaryThumb) {
        SIZE cur{};
        if (SUCCEEDED(DwmQueryThumbnailSourceSize(ui.secondaryThumb, &cur)) &&
            (cur.cx != ui.secondaryLastSrcSize.cx || cur.cy != ui.secondaryLastSrcSize.cy)) {
            changed = true;
        }
    }
    if (!changed) {
        return;
    }

    MirrorHudTargetConfig cfg;
    {
        auto& st = hudState();
        std::lock_guard<std::mutex> lock(st.mu);
        cfg = st.target;
    }
    if (cfg.stageActive && !cfg.privacyCoverActive && cfg.primaryHwnd && IsWindow(cfg.primaryHwnd)) {
        refreshThumbnailsForCurrentLayout(ui, cfg);
    }
}

std::wstring buildDisplayTitle(const MirrorHudTargetConfig& cfg) {
    std::string label = cfg.primaryAppName;
    if (label.empty() && cfg.primaryHwnd && IsWindow(cfg.primaryHwnd)) {
        wchar_t buf[128]{};
        const int n = GetWindowTextW(cfg.primaryHwnd, buf, 127);
        if (n > 0) {
            label = stageWideToUtf8(std::wstring(buf, n));
        }
    }
    if (label.empty()) {
        label = "Stage";
    }
    if (!cfg.secondaryAppName.empty() && cfg.secondaryHwnd && IsWindow(cfg.secondaryHwnd)) {
        label += " + " + cfg.secondaryAppName;
    }
    return L"Stage \u00B7 " + stageUtf8ToWide(label);
}

void reconcileHudOnUiThread(MirrorHudUiContext& ui) {
    if (!ui.hwnd || !IsWindow(ui.hwnd)) {
        return;
    }

    MirrorHudTargetConfig cfg;
    {
        auto& st = hudState();
        std::lock_guard<std::mutex> lock(st.mu);
        cfg = st.target;
    }

    const bool shouldShow =
        cfg.stageActive &&
        !cfg.privacyCoverActive &&
        cfg.primaryHwnd != nullptr &&
        IsWindow(cfg.primaryHwnd);
    if (!shouldShow) {
        unregisterThumbnails(ui);
        setThumbPollTimerState(ui, false);
        if (IsWindowVisible(ui.hwnd)) {
            ShowWindow(ui.hwnd, SW_HIDE);
        }
        return;
    }

    HMONITOR physMon = nullptr;
    RECT workRc{};
    if (!findTargetPhysicalMonitor(ui.preferredPhysMonitor, physMon, workRc)) {
        unregisterThumbnails(ui);
        setThumbPollTimerState(ui, false);
        if (IsWindowVisible(ui.hwnd)) {
            ShowWindow(ui.hwnd, SW_HIDE);
        }
        return;
    }
    ui.preferredPhysMonitor = physMon;
    ui.dpiScale = queryPhysicalMonitorScale(physMon);
    const double s = ui.dpiScale;

    ui.headerHeight = static_cast<int>(std::lround((ui.collapsed ? 34.0 : 32.0) * s));
    ui.displayTitle = buildDisplayTitle(cfg);

    int cardW = 0;
    int cardH = 0;
    if (ui.collapsed) {
        cardW = static_cast<int>(std::lround(238.0 * s));
        cardH = ui.headerHeight;
    } else {
        double aspect = 9.0 / 19.5;
        if (cfg.physShownArea.width > 0 && cfg.physShownArea.height > 0) {
            aspect = std::clamp(
                static_cast<double>(cfg.physShownArea.width) / static_cast<double>(cfg.physShownArea.height),
                0.36,
                2.50);
        }
        const int pad = static_cast<int>(std::lround(6.0 * s));
        int prevW = 0;
        int prevH = 0;
        if (aspect <= 1.05) {
            prevH = static_cast<int>(std::lround(240.0 * s));
            prevW = std::max(
                static_cast<int>(std::lround(110.0 * s)),
                static_cast<int>(std::lround(prevH * aspect)));
        } else {
            prevW = static_cast<int>(std::lround(272.0 * s));
            prevH = std::max(
                static_cast<int>(std::lround(118.0 * s)),
                static_cast<int>(std::lround(prevW / aspect)));
        }
        cardW = std::max(static_cast<int>(std::lround(224.0 * s)), prevW + pad * 2);
        cardH = ui.headerHeight + prevH + pad;
    }

    const int margin = static_cast<int>(std::lround(16.0 * s));
    if (!ui.hasAnchor) {
        ui.anchorRight = workRc.right - margin;
        ui.anchorBottom = workRc.bottom - margin;
        ui.hasAnchor = true;
    }

    const int minLeft = workRc.left + static_cast<int>(std::lround(8.0 * s));
    const int maxLeft = std::max(minLeft, static_cast<int>(workRc.right) - cardW - static_cast<int>(std::lround(8.0 * s)));
    const int minTop = workRc.top + static_cast<int>(std::lround(8.0 * s));
    const int maxTop = std::max(minTop, static_cast<int>(workRc.bottom) - cardH - static_cast<int>(std::lround(8.0 * s)));

    const int posX = std::clamp(ui.anchorRight - cardW, minLeft, maxLeft);
    const int posY = std::clamp(ui.anchorBottom - cardH, minTop, maxTop);

    computeHeaderControls(ui, cardW, cardH);

    SetWindowPos(
        ui.hwnd,
        HWND_TOPMOST,
        posX,
        posY,
        cardW,
        cardH,
        SWP_NOACTIVATE | SWP_SHOWWINDOW);

    refreshThumbnailsForCurrentLayout(ui, cfg);
    InvalidateRect(ui.hwnd, nullptr, FALSE);
}

HudHitZone hitTestHud(const MirrorHudUiContext& ui, POINT ptClient) {
    if (PtInRect(&ui.recallBtnRc, ptClient)) {
        return HudHitZone::RecallButton;
    }
    if (PtInRect(&ui.collapseBtnRc, ptClient)) {
        return HudHitZone::CollapseButton;
    }
    return HudHitZone::DragArea;
}

void paintHudWindow(HWND hwnd, const MirrorHudUiContext& ui) {
    PAINTSTRUCT ps{};
    HDC hdc = BeginPaint(hwnd, &ps);
    if (!hdc) {
        return;
    }

    RECT rc{};
    GetClientRect(hwnd, &rc);
    const int w = std::max<int>(1, rc.right - rc.left);
    const int h = std::max<int>(1, rc.bottom - rc.top);

    HDC memDc = CreateCompatibleDC(hdc);
    HBITMAP memBmp = CreateCompatibleBitmap(hdc, w, h);
    HGDIOBJ oldBmp = SelectObject(memDc, memBmp);

    HBRUSH cardBg = CreateSolidBrush(RGB(19, 22, 28));
    FillRect(memDc, &rc, cardBg);
    DeleteObject(cardBg);

    if (!ui.collapsed && ui.previewWellRc.bottom > ui.previewWellRc.top) {
        HBRUSH wellBg = CreateSolidBrush(RGB(9, 11, 14));
        FillRect(memDc, &ui.previewWellRc, wellBg);
        DeleteObject(wellBg);
    }

    const double s = ui.dpiScale;
    const int dotSize = std::max(6, static_cast<int>(std::lround(7.0 * s)));
    const int dotLeft = static_cast<int>(std::lround(10.0 * s));
    const int dotTop = (ui.headerHeight - dotSize) / 2;
    HBRUSH dotBrush = CreateSolidBrush(RGB(34, 197, 94));
    HPEN nullPen = static_cast<HPEN>(GetStockObject(NULL_PEN));
    HGDIOBJ oldBrush = SelectObject(memDc, dotBrush);
    HGDIOBJ oldPen = SelectObject(memDc, nullPen);
    Ellipse(memDc, dotLeft, dotTop, dotLeft + dotSize + 1, dotTop + dotSize + 1);
    SelectObject(memDc, oldBrush);
    SelectObject(memDc, oldPen);
    DeleteObject(dotBrush);

    auto fillRoundedButton = [&](const RECT& brc, HudHitZone zone) {
        COLORREF fill = RGB(36, 42, 54);
        if (ui.pressedZone == zone) {
            fill = RGB(26, 31, 41);
        } else if (ui.hoverZone == zone) {
            fill = RGB(52, 61, 78);
        }
        HBRUSH b = CreateSolidBrush(fill);
        HPEN p = CreatePen(PS_SOLID, 1, RGB(62, 71, 89));
        HGDIOBJ ob = SelectObject(memDc, b);
        HGDIOBJ op = SelectObject(memDc, p);
        const int rad = std::max(4, static_cast<int>(std::lround(6.0 * s)));
        RoundRect(memDc, brc.left, brc.top, brc.right, brc.bottom, rad, rad);
        SelectObject(memDc, ob);
        SelectObject(memDc, op);
        DeleteObject(b);
        DeleteObject(p);
    };

    fillRoundedButton(ui.recallBtnRc, HudHitZone::RecallButton);
    fillRoundedButton(ui.collapseBtnRc, HudHitZone::CollapseButton);

    const int fontPx = -std::max(11, static_cast<int>(std::lround(12.0 * s)));
    HFONT hFont = CreateFontW(
        fontPx,
        0,
        0,
        0,
        FW_SEMIBOLD,
        FALSE,
        FALSE,
        FALSE,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        DEFAULT_PITCH | FF_SWISS,
        L"Microsoft YaHei UI");
    HGDIOBJ oldFont = SelectObject(memDc, hFont);
    SetBkMode(memDc, TRANSPARENT);

    RECT titleRc{
        dotLeft + dotSize + static_cast<int>(std::lround(7.0 * s)),
        0,
        std::max(dotLeft + dotSize + 16, static_cast<int>(ui.recallBtnRc.left) - static_cast<int>(std::lround(6.0 * s))),
        ui.headerHeight,
    };
    SetTextColor(memDc, RGB(241, 245, 249));
    DrawTextW(
        memDc,
        ui.displayTitle.c_str(),
        -1,
        &titleRc,
        DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);

    RECT recallTextRc = ui.recallBtnRc;
    SetTextColor(memDc, RGB(226, 232, 240));
    DrawTextW(
        memDc,
        L"\u56DE\u4E3B\u5C4F",
        -1,
        &recallTextRc,
        DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);

    SelectObject(memDc, oldFont);
    DeleteObject(hFont);

    const int cx = (ui.collapseBtnRc.left + ui.collapseBtnRc.right) / 2;
    const int cy = (ui.collapseBtnRc.top + ui.collapseBtnRc.bottom) / 2;
    const int penW = std::max(1, static_cast<int>(std::lround(1.5 * s)));
    HPEN iconPen = CreatePen(PS_SOLID, penW, RGB(226, 232, 240));
    HGDIOBJ prevIconPen = SelectObject(memDc, iconPen);
    HGDIOBJ prevIconBrush = SelectObject(memDc, GetStockObject(HOLLOW_BRUSH));
    if (ui.collapsed) {
        const int half = std::max(3, static_cast<int>(std::lround(4.0 * s)));
        Rectangle(memDc, cx - half, cy - half, cx + half + 1, cy + half + 1);
    } else {
        const int half = std::max(3, static_cast<int>(std::lround(4.5 * s)));
        MoveToEx(memDc, cx - half, cy, nullptr);
        LineTo(memDc, cx + half + 1, cy);
    }
    SelectObject(memDc, prevIconBrush);
    SelectObject(memDc, prevIconPen);
    DeleteObject(iconPen);

    BitBlt(hdc, 0, 0, w, h, memDc, 0, 0, SRCCOPY);

    SelectObject(memDc, oldBmp);
    DeleteObject(memBmp);
    DeleteDC(memDc);
    EndPaint(hwnd, &ps);
}

LRESULT CALLBACK mirrorHudWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    auto* ui = reinterpret_cast<MirrorHudUiContext*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lParam);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
    if (!ui) {
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    switch (msg) {
    case WM_MOUSEACTIVATE:
        return MA_NOACTIVATE;

    case WM_ERASEBKGND:
        return 1;

    case WM_PAINT:
        paintHudWindow(hwnd, *ui);
        return 0;

    case kWmHudReconcile:
    case WM_DISPLAYCHANGE:
        reconcileHudOnUiThread(*ui);
        return 0;

    case WM_DPICHANGED:
        reconcileHudOnUiThread(*ui);
        if (ui->dragging) {
            GetCursorPos(&ui->dragStartScreen);
            GetWindowRect(hwnd, &ui->dragStartWndRc);
        }
        return 0;

    case kWmHudRefreshThumbSize:
        checkAndRefreshIfThumbSourceResized(*ui);
        return 0;

    case WM_TIMER:
        if (wParam == kTimerThumbSizePoll) {
            checkAndRefreshIfThumbSourceResized(*ui);
            return 0;
        }
        break;

    case WM_MOUSEMOVE: {
        const POINT ptClient{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
        if (ui->dragging) {
            POINT ptScreen{};
            if (GetCursorPos(&ptScreen)) {
                const int dx = ptScreen.x - ui->dragStartScreen.x;
                const int dy = ptScreen.y - ui->dragStartScreen.y;
                const int w = ui->dragStartWndRc.right - ui->dragStartWndRc.left;
                const int h = ui->dragStartWndRc.bottom - ui->dragStartWndRc.top;
                int nextX = ui->dragStartWndRc.left + dx;
                int nextY = ui->dragStartWndRc.top + dy;

                HMONITOR candMon = MonitorFromPoint(ptScreen, MONITOR_DEFAULTTONEAREST);
                if (candMon && !StageDisplayManagerWin::instance().isOurVirtualMonitor(candMon)) {
                    ui->preferredPhysMonitor = candMon;
                    MONITORINFO mi{};
                    mi.cbSize = sizeof(mi);
                    if (GetMonitorInfoW(candMon, &mi)) {
                        nextX = std::clamp<int>(nextX, mi.rcWork.left, std::max<int>(mi.rcWork.left, mi.rcWork.right - w));
                        nextY = std::clamp<int>(nextY, mi.rcWork.top, std::max<int>(mi.rcWork.top, mi.rcWork.bottom - h));
                    }
                }
                ui->anchorRight = nextX + w;
                ui->anchorBottom = nextY + h;
                ui->hasAnchor = true;
                SetWindowPos(hwnd, HWND_TOPMOST, nextX, nextY, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
            }
            return 0;
        }

        if (!ui->trackingMouseLeave) {
            TRACKMOUSEEVENT tme{};
            tme.cbSize = sizeof(tme);
            tme.dwFlags = TME_LEAVE;
            tme.hwndTrack = hwnd;
            TrackMouseEvent(&tme);
            ui->trackingMouseLeave = true;
        }

        const HudHitZone nextHover = hitTestHud(*ui, ptClient);
        if (nextHover != ui->hoverZone) {
            ui->hoverZone = nextHover;
            InvalidateRect(hwnd, nullptr, FALSE);
        }
        return 0;
    }

    case WM_MOUSELEAVE:
        ui->trackingMouseLeave = false;
        if (ui->hoverZone != HudHitZone::None) {
            ui->hoverZone = HudHitZone::None;
            InvalidateRect(hwnd, nullptr, FALSE);
        }
        return 0;

    case WM_LBUTTONDOWN: {
        const POINT ptClient{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
        const HudHitZone zone = hitTestHud(*ui, ptClient);
        ui->pressedZone = zone;
        SetCapture(hwnd);
        if (zone == HudHitZone::DragArea) {
            ui->dragging = true;
            GetCursorPos(&ui->dragStartScreen);
            GetWindowRect(hwnd, &ui->dragStartWndRc);
        }
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
    }

    case WM_LBUTTONUP: {
        const POINT ptClient{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
        const bool wasDragging = ui->dragging;
        const HudHitZone wasPressed = ui->pressedZone;
        ui->dragging = false;
        ui->pressedZone = HudHitZone::None;
        if (GetCapture() == hwnd) {
            ReleaseCapture();
        }
        const HudHitZone upZone = hitTestHud(*ui, ptClient);
        ui->hoverZone = upZone;
        InvalidateRect(hwnd, nullptr, FALSE);

        if (!wasDragging && wasPressed != HudHitZone::None && wasPressed == upZone) {
            if (upZone == HudHitZone::CollapseButton) {
                ui->collapsed = !ui->collapsed;
                reconcileHudOnUiThread(*ui);
            } else if (upZone == HudHitZone::RecallButton) {
                StageCoordinatorWin::instance().requestAsyncLocalHudRecall();
            }
        }
        return 0;
    }

    case WM_CAPTURECHANGED:
        ui->dragging = false;
        ui->pressedZone = HudHitZone::None;
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;

    default:
        break;
    }

    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

void ensureHudThreadStartedLocked(MirrorHudSharedState& st) {
    if (st.running.load()) {
        return;
    }
    if (st.uiThread.joinable() && GetCurrentThreadId() != st.uiThreadId.load()) {
        st.uiThread.join();
    }
    st.stopRequested.store(false);
    st.threadReady.store(false);
    st.running.store(true);

    st.uiThread = std::thread([]() {
        auto& s = hudState();
        attachCurrentThreadToInputDesktop();
        HINSTANCE hInst = GetModuleHandleW(nullptr);

        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = mirrorHudWndProc;
        wc.hInstance = hInst;
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.lpszClassName = kMirrorHudClassName;
        RegisterClassExW(&wc);

        MirrorHudUiContext ui{};
        HWND hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            kMirrorHudClassName,
            L"Orbis Stage Mirror",
            WS_POPUP | WS_CLIPCHILDREN,
            0,
            0,
            240,
            34,
            nullptr,
            nullptr,
            hInst,
            &ui);
        ui.hwnd = hwnd;

        if (hwnd) {
            const DWORD cornerRound = 2; // DWMWCP_ROUND on Windows 11
            DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &cornerRound, sizeof(cornerRound));
            const COLORREF borderColor = RGB(52, 60, 76);
            DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, &borderColor, sizeof(borderColor));
        }

        s.uiThreadId.store(GetCurrentThreadId());
        s.hwnd.store(hwnd);
        if (!s.stopRequested.load()) {
            reconcileHudOnUiThread(ui);
        }
        s.threadReady.store(true);

        MSG msg{};
        while (!s.stopRequested.load() && GetMessageW(&msg, nullptr, 0, 0) > 0) {
            if (msg.message == kWmHudStop) {
                break;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        setThumbPollTimerState(ui, false);
        unregisterThumbnails(ui);
        s.hwnd.store(nullptr);
        if (hwnd && IsWindow(hwnd)) {
            DestroyWindow(hwnd);
        }
        s.uiThreadId.store(0);
        s.running.store(false);
    });

    const uint64_t deadline = stageMonotonicMs() + 1200;
    while (!st.threadReady.load() && stageMonotonicMs() < deadline) {
        Sleep(10);
    }
}

} // namespace

StageMirrorHudManagerWin& StageMirrorHudManagerWin::instance() {
    static StageMirrorHudManagerWin inst;
    return inst;
}

void StageMirrorHudManagerWin::sync(
    bool stageActive,
    bool privacyCoverActive,
    HWND primaryHwnd,
    const std::string& primaryAppName,
    HWND secondaryHwnd,
    const std::string& secondaryAppName,
    double splitRatio,
    const StageRect& physShownArea) {
    if (!stageActive) {
        teardown();
        return;
    }

    auto& st = hudState();
    std::lock_guard<std::mutex> lifeLock(st.lifecycleMu);
    {
        std::lock_guard<std::mutex> lock(st.mu);
        st.target.stageActive = stageActive;
        st.target.privacyCoverActive = privacyCoverActive;
        st.target.primaryHwnd = primaryHwnd;
        st.target.primaryAppName = primaryAppName;
        st.target.secondaryHwnd = secondaryHwnd;
        st.target.secondaryAppName = secondaryAppName;
        st.target.splitRatio = splitRatio;
        st.target.physShownArea = physShownArea;
    }

    ensureHudThreadStartedLocked(st);
    if (HWND targetWnd = st.hwnd.load(); targetWnd && IsWindow(targetWnd)) {
        PostMessageW(targetWnd, kWmHudReconcile, 0, 0);
    }
}

void StageMirrorHudManagerWin::notifySourceGeometryChanged() {
    auto& st = hudState();
    if (!st.running.load()) {
        return;
    }
    if (HWND targetWnd = st.hwnd.load(); targetWnd && IsWindow(targetWnd)) {
        PostMessageW(targetWnd, kWmHudRefreshThumbSize, 0, 0);
    }
}

void StageMirrorHudManagerWin::setPrivacyCoverHidden(bool hidden) {
    auto& st = hudState();
    {
        std::lock_guard<std::mutex> lock(st.mu);
        st.target.privacyCoverActive = hidden;
    }
    if (HWND targetWnd = st.hwnd.load(); targetWnd && IsWindow(targetWnd)) {
        PostMessageW(targetWnd, kWmHudReconcile, 0, 0);
    }
}

HWND StageMirrorHudManagerWin::hudHwnd() const {
    HWND w = hudState().hwnd.load();
    return (w && IsWindow(w)) ? w : nullptr;
}

void StageMirrorHudManagerWin::teardown() {
    auto& st = hudState();
    std::lock_guard<std::mutex> lifeLock(st.lifecycleMu);
    {
        std::lock_guard<std::mutex> lock(st.mu);
        st.target = MirrorHudTargetConfig{};
    }
    st.stopRequested.store(true);
    const DWORD tid = st.uiThreadId.load();
    if (HWND w = st.hwnd.load(); w && IsWindow(w)) {
        PostMessageW(w, kWmHudStop, 0, 0);
    } else if (tid != 0) {
        PostThreadMessageW(tid, kWmHudStop, 0, 0);
    }
    if (st.uiThread.joinable() && GetCurrentThreadId() != tid) {
        st.uiThread.join();
    }
}

} // namespace orbis_stage_win
