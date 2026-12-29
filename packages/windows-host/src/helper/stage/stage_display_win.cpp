#include "stage_win_common.h"

#include <cfgmgr32.h>
#include <shellscalingapi.h>
#include <winioctl.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <mutex>
#include <set>
#include <thread>

namespace orbis_stage_win {

namespace {

// SUVDA_INTERFACE_GUID: {e5bcc234-1e0c-418a-a0d4-ef8b7501414d}
const GUID kSudoVdaInterfaceGuid = {
    0xe5bcc234, 0x1e0c, 0x418a, {0xa0, 0xd4, 0xef, 0x8b, 0x75, 0x01, 0x41, 0x4d}};

// Two rotating Orbis Stage monitor GUIDs so orientation/resolution handoffs swap cleanly
// and Windows persists per-monitor DPI cleanly without registry bloat.
const GUID kOrbisStageMonitorGuids[2] = {
    {0x4f524249, 0x5353, 0x5447, {0x80, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x41}},
    {0x4f524249, 0x5353, 0x5447, {0x80, 0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42}},
};

constexpr DWORD stageCtlCode(DWORD fn) {
    return (0x22u << 16) | (fn << 2); // FILE_DEVICE_UNKNOWN, METHOD_BUFFERED, FILE_ANY_ACCESS
}

constexpr DWORD kIoctlAddDisplay = stageCtlCode(0x800);
constexpr DWORD kIoctlRemoveDisplay = stageCtlCode(0x801);
constexpr DWORD kIoctlPing = stageCtlCode(0x888);

// Windows' 12 native Per-Monitor DPI scaling steps (%)
constexpr std::array<int, 12> kWinDpiSteps = {
    100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500};

#pragma pack(push, 1)
struct SudoVdaAddParams {
    uint32_t width;
    uint32_t height;
    uint32_t refreshRate;
    GUID monitorGuid;
    char deviceName[14];
    char serialNumber[14];
};
#pragma pack(pop)

struct SudoVdaAddOut {
    LUID adapterLuid{};
    uint32_t targetId = 0;
};

struct SudoVdaRemoveParams {
    GUID monitorGuid{};
};

// Undocumented DisplayConfig packets used by Windows Settings > System > Display for Per-Monitor DPI
struct DisplayConfigGetDpiScale {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    int32_t minScaleRel;
    int32_t curScaleRel;
    int32_t maxScaleRel;
};

struct DisplayConfigSetDpiScale {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    int32_t scaleRel;
};

bool openSudoVdaDeviceHandle(HANDLE& outHandle, uint64_t timeoutMs, std::string& outError) {
    outHandle = INVALID_HANDLE_VALUE;
    const uint64_t deadline = stageMonotonicMs() + timeoutMs;
    while (true) {
        ULONG listChars = 0;
        GUID iface = kSudoVdaInterfaceGuid;
        if (CM_Get_Device_Interface_List_SizeW(
                &listChars,
                &iface,
                nullptr,
                CM_GET_DEVICE_INTERFACE_LIST_PRESENT) == CR_SUCCESS &&
            listChars > 1) {
            std::vector<wchar_t> buf(listChars + 2, L'\0');
            if (CM_Get_Device_Interface_ListW(
                    &iface,
                    nullptr,
                    buf.data(),
                    listChars,
                    CM_GET_DEVICE_INTERFACE_LIST_PRESENT) == CR_SUCCESS &&
                buf[0] != L'\0') {
                HANDLE h = CreateFileW(
                    buf.data(),
                    GENERIC_READ | GENERIC_WRITE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    nullptr,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    nullptr);
                if (h != INVALID_HANDLE_VALUE) {
                    outHandle = h;
                    return true;
                }
            }
        }
        if (stageMonotonicMs() >= deadline) {
            outError = "idd_device_interface_open_timeout";
            return false;
        }
        Sleep(120);
    }
}

bool findSourceForAdapterTarget(LUID adapterLuid, uint32_t targetId, LUID& outSourceLuid, uint32_t& outSourceId, std::wstring& outGdiName) {
    UINT32 pathCount = 0;
    UINT32 modeCount = 0;
    if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) != ERROR_SUCCESS || pathCount == 0) {
        return false;
    }
    std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
    std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount);
    if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, modes.data(), nullptr) != ERROR_SUCCESS) {
        return false;
    }
    for (UINT32 i = 0; i < pathCount; ++i) {
        const auto& p = paths[i];
        if (p.targetInfo.adapterId.LowPart == adapterLuid.LowPart &&
            p.targetInfo.adapterId.HighPart == adapterLuid.HighPart &&
            p.targetInfo.id == targetId) {
            DISPLAYCONFIG_SOURCE_DEVICE_NAME srcName{};
            srcName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
            srcName.header.size = sizeof(srcName);
            srcName.header.adapterId = p.sourceInfo.adapterId;
            srcName.header.id = p.sourceInfo.id;
            if (DisplayConfigGetDeviceInfo(&srcName.header) == ERROR_SUCCESS && srcName.viewGdiDeviceName[0] != L'\0') {
                outSourceLuid = p.sourceInfo.adapterId;
                outSourceId = p.sourceInfo.id;
                outGdiName = srcName.viewGdiDeviceName;
                return true;
            }
        }
    }
    return false;
}

bool isSudoVdaGdiDevice(const wchar_t* gdiDevice) {
    if (!gdiDevice || gdiDevice[0] == L'\0') {
        return false;
    }
    for (DWORD idx = 0; idx < 64; ++idx) {
        DISPLAY_DEVICEW dd{};
        dd.cb = sizeof(dd);
        if (!EnumDisplayDevicesW(nullptr, idx, &dd, 0)) {
            break;
        }
        if (_wcsicmp(dd.DeviceName, gdiDevice) != 0) {
            continue;
        }
        return std::wcsstr(dd.DeviceString, L"SudoMaker") != nullptr ||
            std::wcsstr(dd.DeviceString, L"SudoVDA") != nullptr ||
            std::wcsstr(dd.DeviceID, L"sudovda") != nullptr ||
            std::wcsstr(dd.DeviceID, L"SUDOVDA") != nullptr;
    }
    return false;
}

// Selects a real physical monitor's bottom-right vertex `(m*.right, m*.bottom)` that maximizes
// `(m.right + m.bottom)`. Mathematically, `[m*.right, m*.right + W] x [m*.bottom, m*.bottom + H]`
// is guaranteed to touch physical monitor `m*` at `(m*.right, m*.bottom)` while sharing 0 interior
// area and 0 horizontal/vertical edge pixels with EVERY physical monitor in any staggered setup,
// and excludes both active and retiring SudoVDA virtual slots so rotations never daisy-chain.
bool queryPhysicalDesktopOuterCorner(
    const std::wstring& excludeVirtualGdi1,
    const std::wstring& excludeVirtualGdi2,
    POINT& outCorner) {
    struct OuterCornerCtx {
        std::wstring excludeGdi1;
        std::wstring excludeGdi2;
        bool anyPhysical = false;
        LONG bestSum = -2147483647 - 1;
        POINT bestCorner{0, 0};
    } ctx{excludeVirtualGdi1, excludeVirtualGdi2, false, -2147483647 - 1, POINT{0, 0}};

    EnumDisplayMonitors(
        nullptr,
        nullptr,
        [](HMONITOR hMon, HDC, LPRECT, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<OuterCornerCtx*>(lp);
            MONITORINFOEXW mi{};
            mi.cbSize = sizeof(mi);
            if (!GetMonitorInfoW(hMon, &mi)) {
                return TRUE;
            }
            if (!c->excludeGdi1.empty() && _wcsicmp(mi.szDevice, c->excludeGdi1.c_str()) == 0) {
                return TRUE;
            }
            if (!c->excludeGdi2.empty() && _wcsicmp(mi.szDevice, c->excludeGdi2.c_str()) == 0) {
                return TRUE;
            }
            if (isSudoVdaGdiDevice(mi.szDevice)) {
                return TRUE;
            }
            const LONG r = mi.rcMonitor.right;
            const LONG b = mi.rcMonitor.bottom;
            const LONG sum = r + b;
            if (!c->anyPhysical || sum > c->bestSum || (sum == c->bestSum && r > c->bestCorner.x)) {
                c->bestSum = sum;
                c->bestCorner = POINT{r, b};
                c->anyPhysical = true;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ctx));

    if (!ctx.anyPhysical) {
        return false;
    }
    outCorner = ctx.bestCorner;
    return true;
}

// Applies virtual display mode and anchors it at the outer bottom-right vertex of physical monitors
// (`(m*.right, m*.bottom)`), giving 0 pixels of shared horizontal/vertical edge so local mouse
// movement on the PC never slips accidentally onto the virtual Stage screen.
void applyDisplayMode(
    const std::wstring& gdiName,
    const std::wstring& prevVirtualGdiName,
    int width,
    int height,
    int refreshHz) {
    DEVMODEW dm{};
    dm.dmSize = sizeof(dm);
    if (!EnumDisplaySettingsW(gdiName.c_str(), ENUM_CURRENT_SETTINGS, &dm)) {
        return;
    }

    POINT outerCorner{};
    const bool hasCorner = queryPhysicalDesktopOuterCorner(gdiName, prevVirtualGdiName, outerCorner);
    const bool modeMatches =
        static_cast<int>(dm.dmPelsWidth) == width &&
        static_cast<int>(dm.dmPelsHeight) == height &&
        static_cast<int>(dm.dmDisplayFrequency) == refreshHz;
    const bool posMatches =
        !hasCorner ||
        (dm.dmPosition.x == outerCorner.x && dm.dmPosition.y == outerCorner.y);
    if (modeMatches && posMatches) {
        return;
    }

    DEVMODEW dmWithPos = dm;
    dmWithPos.dmPelsWidth = static_cast<DWORD>(width);
    dmWithPos.dmPelsHeight = static_cast<DWORD>(height);
    dmWithPos.dmDisplayFrequency = static_cast<DWORD>(refreshHz);
    dmWithPos.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
    if (hasCorner) {
        dmWithPos.dmPosition.x = outerCorner.x;
        dmWithPos.dmPosition.y = outerCorner.y;
        dmWithPos.dmFields |= DM_POSITION;
    }

    LONG rc = ChangeDisplaySettingsExW(
        gdiName.c_str(),
        &dmWithPos,
        nullptr,
        CDS_UPDATEREGISTRY | CDS_NORESET,
        nullptr);
    if (rc == DISP_CHANGE_SUCCESSFUL) {
        rc = ChangeDisplaySettingsExW(nullptr, nullptr, nullptr, 0, nullptr);
    }
    if (rc != DISP_CHANGE_SUCCESSFUL) {
        rc = ChangeDisplaySettingsExW(gdiName.c_str(), &dmWithPos, nullptr, 0, nullptr);
    }
    if (rc != DISP_CHANGE_SUCCESSFUL && hasCorner) {
        DEVMODEW dmModeOnly = dm;
        dmModeOnly.dmPelsWidth = static_cast<DWORD>(width);
        dmModeOnly.dmPelsHeight = static_cast<DWORD>(height);
        dmModeOnly.dmDisplayFrequency = static_cast<DWORD>(refreshHz);
        dmModeOnly.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
        if (ChangeDisplaySettingsExW(gdiName.c_str(), &dmModeOnly, nullptr, CDS_UPDATEREGISTRY, nullptr) != DISP_CHANGE_SUCCESSFUL) {
            ChangeDisplaySettingsExW(gdiName.c_str(), &dmModeOnly, nullptr, 0, nullptr);
        }
    }
}

// Picks the optimal Windows 12-step DPI scale (%) so desktop UI text & hit targets feel mobile-native
// while honoring any wide window's minimum logical width (`requiredMinLogicalWidth`) against `actualPhysW`.
int chooseOptimalDpiScalePercent(
    int basePhysW,
    int actualPhysW,
    int physH,
    double clientScale,
    int requiredMinLogicalWidth) {
    // Derive target Windows DPI directly from client's OS-calibrated density (`clientScale * 100%`),
    // so `basePhysW / (desiredPercent / 100)` yields the client's exact logical `viewport.width` across
    // phones (~393 epx), foldables (~466..951 epx), and tablets (~1194..1376 epx) with zero magic cliffs.
    // Only cap narrow handheld portrait slices (`< 480 epx` at clientScale) at ~480 epx (`250%` on 1180px)
    // so standard Win32 dialogs fit comfortably without horizontal clipping.
    const double safeScale = std::clamp(clientScale, 1.0, 4.0);
    const double clientPercent = safeScale * 100.0;
    const double rawLogicalW = static_cast<double>(basePhysW) / safeScale;
    const bool isPortrait = physH > static_cast<int>(std::lround(basePhysW * 1.15));
    double desiredPercent = clientPercent;
    if (isPortrait && rawLogicalW < 480.0) {
        desiredPercent = std::min(desiredPercent, (static_cast<double>(basePhysW) / 480.0) * 100.0);
    }
    desiredPercent = std::clamp(desiredPercent, 100.0, 350.0);

    double hardMaxPercent = 500.0;
    if (requiredMinLogicalWidth > 0) {
        const double maxPercentToFitMinWidth =
            (static_cast<double>(actualPhysW) / static_cast<double>(requiredMinLogicalWidth)) * 100.0;
        hardMaxPercent = std::max(100.0, maxPercentToFitMinWidth);
        desiredPercent = std::min(desiredPercent, hardMaxPercent);
    }

    const int softCap = static_cast<int>(std::floor(desiredPercent + 12.0));
    const int hardCap = static_cast<int>(std::floor(hardMaxPercent));
    int bestStep = 100;
    for (int step : kWinDpiSteps) {
        if (step <= softCap && step <= hardCap) {
            bestStep = step;
        }
    }
    return bestStep;
}

int applyPerMonitorDpiScale(LUID sourceLuid, uint32_t sourceId, int targetPercent) {
    DisplayConfigGetDpiScale query{};
    query.header.type = static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(-3);
    query.header.size = sizeof(query);
    query.header.adapterId = sourceLuid;
    query.header.id = sourceId;
    if (DisplayConfigGetDeviceInfo(&query.header) != ERROR_SUCCESS) {
        return 100;
    }

    const int recommendedIdx = std::clamp(-static_cast<int>(query.minScaleRel), 0, static_cast<int>(kWinDpiSteps.size()) - 1);
    int desiredIdx = recommendedIdx;
    int bestDiff = 100000;
    for (int i = 0; i < static_cast<int>(kWinDpiSteps.size()); ++i) {
        const int diff = std::abs(kWinDpiSteps[static_cast<size_t>(i)] - targetPercent);
        if (diff < bestDiff) {
            bestDiff = diff;
            desiredIdx = i;
        }
    }
    const int32_t targetRel = std::clamp(
        static_cast<int32_t>(desiredIdx - recommendedIdx),
        query.minScaleRel,
        query.maxScaleRel);

    if (targetRel != query.curScaleRel) {
        DisplayConfigSetDpiScale setter{};
        setter.header.type = static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(-4);
        setter.header.size = sizeof(setter);
        setter.header.adapterId = sourceLuid;
        setter.header.id = sourceId;
        setter.scaleRel = targetRel;
        DisplayConfigSetDeviceInfo(&setter.header);
    }
    const int appliedIdx = std::clamp(recommendedIdx + static_cast<int>(targetRel), 0, static_cast<int>(kWinDpiSteps.size()) - 1);
    return kWinDpiSteps[static_cast<size_t>(appliedIdx)];
}

double queryEffectiveMonitorScale(HMONITOR hMon) {
    static HMODULE sShcore = LoadLibraryW(L"shcore.dll");
    using GetDpiFn = HRESULT(WINAPI*)(HMONITOR, MONITOR_DPI_TYPE, UINT*, UINT*);
    static auto sGetDpi = sShcore
        ? reinterpret_cast<GetDpiFn>(reinterpret_cast<void*>(GetProcAddress(sShcore, "GetDpiForMonitor")))
        : nullptr;
    if (sGetDpi && hMon) {
        UINT dx = 96, dy = 96;
        if (SUCCEEDED(sGetDpi(hMon, MDT_EFFECTIVE_DPI, &dx, &dy)) && dx > 0) {
            return static_cast<double>(dx) / 96.0;
        }
    }
    return 1.0;
}

bool readMonitorSnapshotByGdiName(const std::wstring& gdiName, StageDisplaySnapshot& ioSnap) {
    struct Ctx {
        std::wstring target;
        StageDisplaySnapshot* out = nullptr;
        bool found = false;
    } ctx{gdiName, &ioSnap, false};

    EnumDisplayMonitors(
        nullptr,
        nullptr,
        [](HMONITOR hMon, HDC, LPRECT, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<Ctx*>(lp);
            MONITORINFOEXW mi{};
            mi.cbSize = sizeof(mi);
            if (!GetMonitorInfoW(hMon, &mi)) return TRUE;
            if (_wcsicmp(mi.szDevice, c->target.c_str()) != 0) return TRUE;

            c->out->hMonitor = hMon;
            c->out->gdiDeviceName = mi.szDevice;
            std::string raw = stageWideToUtf8(mi.szDevice);
            if (raw.rfind("\\\\.\\", 0) == 0) raw = raw.substr(4);
            c->out->displayId = raw;
            c->out->physLeft = mi.rcMonitor.left;
            c->out->physTop = mi.rcMonitor.top;
            c->out->physWidth = std::max<int>(1, mi.rcMonitor.right - mi.rcMonitor.left);
            c->out->physHeight = std::max<int>(1, mi.rcMonitor.bottom - mi.rcMonitor.top);
            c->out->workLeft = mi.rcWork.left;
            c->out->workTop = mi.rcWork.top;
            c->out->workWidth = std::max<int>(1, mi.rcWork.right - mi.rcWork.left);
            c->out->workHeight = std::max<int>(1, mi.rcWork.bottom - mi.rcWork.top);
            c->out->scaleFactor = queryEffectiveMonitorScale(hMon);
            c->out->dpiScalePercent = static_cast<int>(std::lround(c->out->scaleFactor * 100.0));

            DEVMODEW dm{};
            dm.dmSize = sizeof(dm);
            if (EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS, &dm) && dm.dmDisplayFrequency > 1) {
                c->out->refreshHz = static_cast<int>(dm.dmDisplayFrequency);
            }
            c->found = true;
            return FALSE;
        },
        reinterpret_cast<LPARAM>(&ctx));

    return ctx.found;
}

struct StageDisplayInternalState {
    mutable std::mutex mu;
    HANDLE driverHandle = INVALID_HANDLE_VALUE;
    std::atomic<bool> pingRunning{false};
    std::thread pingThread;
    uint64_t disableGeneration = 0;

    bool hasPluggedMonitor = false;
    int activeSlot = 0;
    GUID activeGuid{};
    LUID sourceLuid{};
    uint32_t sourceId = 0;
    StageDisplaySnapshot snapshot{};
    struct HiddenSecondaryTrayRecord {
        LONG_PTR origExStyle = 0;
        bool hadOrigExStyle = false;
        bool zeroRegionApplied = false;
    };
    mutable std::mutex trayMu;
    std::map<HWND, HiddenSecondaryTrayRecord> hiddenSecondaryTrays;
    mutable std::mutex workMu;
    StageRect desiredWorkArea{};
};

RECT computeClampedVirtualWorkRect(HMONITOR virtualMon, const RECT& rcMon, const StageRect& desired) {
    if (!desired.valid()) {
        return rcMon;
    }
    const LONG left = std::clamp<LONG>(desired.x, rcMon.left, rcMon.right);
    const LONG top = std::clamp<LONG>(desired.y, rcMon.top, rcMon.bottom);
    const LONG right = std::clamp<LONG>(desired.x + desired.width, left, rcMon.right);
    const LONG bottom = std::clamp<LONG>(desired.y + desired.height, top, rcMon.bottom);
    if (right - left < 64 || bottom - top < 64) {
        return rcMon;
    }
    RECT clamped{left, top, right, bottom};
    if (virtualMon && MonitorFromRect(&clamped, MONITOR_DEFAULTTONULL) != virtualMon) {
        return rcMon;
    }
    return clamped;
}

StageDisplayInternalState& dispState() {
    static auto* s = new StageDisplayInternalState();
    return *s;
}

void startPingWatchdogLocked(StageDisplayInternalState& st) {
    if (st.pingRunning.load() || st.driverHandle == INVALID_HANDLE_VALUE) return;
    st.pingRunning.store(true);
    HANDLE h = st.driverHandle;
    st.pingThread = std::thread([h, &st]() {
        while (st.pingRunning.load()) {
            DWORD ret = 0;
            DeviceIoControl(h, kIoctlPing, nullptr, 0, nullptr, 0, &ret, nullptr);
            for (int i = 0; i < 10 && st.pingRunning.load(); ++i) {
                Sleep(100);
            }
        }
    });
}

void stopPingWatchdogAndCloseDriver(StageDisplayInternalState& st) {
    st.pingRunning.store(false);
    if (st.pingThread.joinable()) {
        st.pingThread.join();
    }
    if (st.driverHandle != INVALID_HANDLE_VALUE) {
        CloseHandle(st.driverHandle);
        st.driverHandle = INVALID_HANDLE_VALUE;
    }
}

} // namespace

StageDisplayManagerWin& StageDisplayManagerWin::instance() {
    static StageDisplayManagerWin inst;
    return inst;
}

bool StageDisplayManagerWin::ensureDisplay(
    const StageViewport& viewport,
    int requestedFps,
    int requiredMinLogicalWidth,
    StageDisplaySnapshot& outSnapshot,
    std::string& outError) {
    auto& st = dispState();
    std::unique_lock<std::mutex> lock(st.mu);
    ++st.disableGeneration;

    // Compute exact phone physical dimensions (even-aligned for H.264 NV12).
    // In portrait Stage, provision a ~1.82x wide virtual monitor canvas at the same mobile-native DPI:
    // standard windows occupy the left portrait slice (`basePhysW x targetPhysH`), while wide desktop windows
    // (File Explorer, multi-pane workbenches) expand across `targetPhysW` with 0ms hot-plug and 0 DPI shrink.
    const int mult = (viewport.scale >= 2.5) ? 3 : ((viewport.scale >= 1.25) ? 2 : 1);
    int basePhysW = (static_cast<int>(std::lround(std::clamp(viewport.width, 320.0, 2560.0) * mult)) + 1) & ~1;
    int targetPhysH = (static_cast<int>(std::lround(std::clamp(viewport.height, 320.0, 2560.0) * mult)) + 1) & ~1;
    const bool isPortrait = targetPhysH > static_cast<int>(std::lround(basePhysW * 1.15));
    int targetPhysW = isPortrait
        ? ((static_cast<int>(std::lround(basePhysW * 1.82)) + 1) & ~1)
        : basePhysW;
    const int maxLong = std::max(targetPhysW, targetPhysH);
    if (maxLong > 3840) {
        const double ratio = 3840.0 / static_cast<double>(maxLong);
        basePhysW = (static_cast<int>(std::lround(basePhysW * ratio)) + 1) & ~1;
        targetPhysW = (static_cast<int>(std::lround(targetPhysW * ratio)) + 1) & ~1;
        targetPhysH = (static_cast<int>(std::lround(targetPhysH * ratio)) + 1) & ~1;
    }
    basePhysW = std::clamp(basePhysW, 320, 3840);
    targetPhysW = std::clamp(targetPhysW, 640, 3840);
    targetPhysH = std::clamp(targetPhysH, 640, 3840);

    const int targetHz = std::clamp(requestedFps > 0 ? requestedFps : 120, 30, 120);
    const int desiredDpi = chooseOptimalDpiScalePercent(
        basePhysW,
        targetPhysW,
        targetPhysH,
        viewport.scale,
        requiredMinLogicalWidth);

    // Fast path: if display already matches exact dimensions & refresh rate, adjust position/DPI in-place if needed and return!
    if (st.hasPluggedMonitor && st.snapshot.active && !st.snapshot.gdiDeviceName.empty()) {
        StageDisplaySnapshot live = st.snapshot;
        if (readMonitorSnapshotByGdiName(st.snapshot.gdiDeviceName, live) &&
            std::abs(live.physWidth - targetPhysW) <= 2 &&
            std::abs(live.physHeight - targetPhysH) <= 2) {
            POINT corner{};
            if (queryPhysicalDesktopOuterCorner(st.snapshot.gdiDeviceName, L"", corner) &&
                (live.physLeft != corner.x || live.physTop != corner.y)) {
                applyDisplayMode(st.snapshot.gdiDeviceName, L"", targetPhysW, targetPhysH, targetHz);
                Sleep(40);
                readMonitorSnapshotByGdiName(st.snapshot.gdiDeviceName, live);
            }
            if (live.dpiScalePercent != desiredDpi) {
                applyPerMonitorDpiScale(st.sourceLuid, st.sourceId, desiredDpi);
                Sleep(60);
                readMonitorSnapshotByGdiName(st.snapshot.gdiDeviceName, live);
            }
            live.active = true;
            st.snapshot = live;
            hideVirtualDisplaySecondaryTaskbars(live.hMonitor);
            readMonitorSnapshotByGdiName(st.snapshot.gdiDeviceName, st.snapshot);
            outSnapshot = st.snapshot;
            return true;
        }
    }

    if (!ensureStageIddDriverReady(outError)) {
        return false;
    }

    if (st.driverHandle == INVALID_HANDLE_VALUE) {
        if (!openSudoVdaDeviceHandle(st.driverHandle, 8000, outError)) {
            return false;
        }
        startPingWatchdogLocked(st);
    }

    const bool hadPrevious = st.hasPluggedMonitor;
    const GUID prevGuid = st.activeGuid;
    const std::wstring prevGdiName = st.snapshot.gdiDeviceName;
    const int nextSlot = hadPrevious ? ((st.activeSlot + 1) % 2) : 0;
    const GUID nextGuid = kOrbisStageMonitorGuids[nextSlot];

    SudoVdaAddParams addParams{};
    addParams.width = static_cast<uint32_t>(targetPhysW);
    addParams.height = static_cast<uint32_t>(targetPhysH);
    addParams.refreshRate = static_cast<uint32_t>(targetHz);
    addParams.monitorGuid = nextGuid;
    std::memcpy(addParams.deviceName, "OrbisStage", 10);
    std::memcpy(addParams.serialNumber, nextSlot == 0 ? "ORBISSTG01" : "ORBISSTG02", 10);

    SudoVdaAddOut addOut{};
    DWORD bytesRet = 0;
    bool addedOk = false;
    DWORD lastAddErr = 0;
    for (int attempt = 0; attempt < 10; ++attempt) {
        bytesRet = 0;
        if (DeviceIoControl(
                st.driverHandle,
                kIoctlAddDisplay,
                &addParams,
                sizeof(addParams),
                &addOut,
                sizeof(addOut),
                &bytesRet,
                nullptr)) {
            addedOk = true;
            break;
        }
        lastAddErr = GetLastError();
        // ERROR_OPERATION_IN_PROGRESS (329) or stale handle right after DevNode re-enable: reopen & retry briefly.
        if (lastAddErr != 329 && attempt >= 2) {
            stopPingWatchdogAndCloseDriver(st);
            std::string reopenErr;
            if (openSudoVdaDeviceHandle(st.driverHandle, 3000, reopenErr)) {
                startPingWatchdogLocked(st);
            }
        }
        Sleep(160);
    }
    if (!addedOk) {
        outError = "idd_ioctl_add_display_failed_" + std::to_string(lastAddErr);
        return false;
    }

    // Remove previous orientation slot once the new monitor is plugged in so Windows seamlessly hands over.
    if (hadPrevious) {
        SudoVdaRemoveParams remPrev{prevGuid};
        DWORD r = 0;
        DeviceIoControl(st.driverHandle, kIoctlRemoveDisplay, &remPrev, sizeof(remPrev), nullptr, 0, &r, nullptr);
    }

    st.hasPluggedMonitor = true;
    st.activeSlot = nextSlot;
    st.activeGuid = nextGuid;
    {
        std::lock_guard<std::mutex> wLock(st.workMu);
        st.desiredWorkArea = StageRect{};
    }

    LUID srcLuid{};
    uint32_t srcId = 0;
    std::wstring gdiName;
    const uint64_t deadline = stageMonotonicMs() + 7500;
    bool extendedTried = false;
    while (stageMonotonicMs() < deadline) {
        if (findSourceForAdapterTarget(addOut.adapterLuid, addOut.targetId, srcLuid, srcId, gdiName)) {
            break;
        }
        if (!extendedTried && stageMonotonicMs() + 4500 > deadline) {
            SetDisplayConfig(0, nullptr, 0, nullptr, SDC_APPLY | SDC_TOPOLOGY_EXTEND);
            extendedTried = true;
        }
        Sleep(80);
    }

    if (gdiName.empty()) {
        SudoVdaRemoveParams rem{nextGuid};
        DWORD r = 0;
        DeviceIoControl(st.driverHandle, kIoctlRemoveDisplay, &rem, sizeof(rem), nullptr, 0, &r, nullptr);
        st.hasPluggedMonitor = false;
        outError = "idd_virtual_display_topology_timeout";
        return false;
    }

    st.sourceLuid = srcLuid;
    st.sourceId = srcId;

    applyDisplayMode(gdiName, prevGdiName, targetPhysW, targetPhysH, targetHz);
    applyPerMonitorDpiScale(srcLuid, srcId, desiredDpi);

    StageDisplaySnapshot snap{};
    snap.active = true;
    snap.adapterLuid = addOut.adapterLuid;
    snap.targetId = addOut.targetId;
    const uint64_t settleDeadline = stageMonotonicMs() + 2500;
    while (stageMonotonicMs() < settleDeadline) {
        if (readMonitorSnapshotByGdiName(gdiName, snap) &&
            std::abs(snap.physWidth - targetPhysW) <= 4 &&
            std::abs(snap.physHeight - targetPhysH) <= 4) {
            break;
        }
        Sleep(60);
    }
    readMonitorSnapshotByGdiName(gdiName, snap);
    snap.active = true;
    hideVirtualDisplaySecondaryTaskbars(snap.hMonitor);
    readMonitorSnapshotByGdiName(gdiName, snap);
    snap.active = true;

    st.snapshot = snap;
    outSnapshot = snap;
    lock.unlock();

    if (const auto& br = StageCoordinatorWin::instance().bridge(); br.invalidateDisplayCache) {
        br.invalidateDisplayCache();
    }
    return true;
}

StageDisplaySnapshot StageDisplayManagerWin::currentSnapshot() const {
    auto& st = dispState();
    std::lock_guard<std::mutex> lock(st.mu);
    if (!st.hasPluggedMonitor || !st.snapshot.active) return {};
    StageDisplaySnapshot snap = st.snapshot;
    readMonitorSnapshotByGdiName(snap.gdiDeviceName, snap);
    snap.active = true;
    return snap;
}

bool StageDisplayManagerWin::isOurVirtualDisplay(const std::wstring& gdiName) const {
    auto& st = dispState();
    std::lock_guard<std::mutex> lock(st.mu);
    return st.hasPluggedMonitor && !st.snapshot.gdiDeviceName.empty() &&
        _wcsicmp(st.snapshot.gdiDeviceName.c_str(), gdiName.c_str()) == 0;
}

bool StageDisplayManagerWin::isOurVirtualDisplayId(const std::string& displayId) const {
    auto& st = dispState();
    std::lock_guard<std::mutex> lock(st.mu);
    if (!st.hasPluggedMonitor || st.snapshot.displayId.empty()) return false;
    return _stricmp(st.snapshot.displayId.c_str(), displayId.c_str()) == 0 ||
        _stricmp(stageWideToUtf8(st.snapshot.gdiDeviceName).c_str(), displayId.c_str()) == 0;
}

bool StageDisplayManagerWin::isOurVirtualMonitor(HMONITOR hMon) const {
    if (!hMon) return false;
    MONITORINFOEXW mi{};
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(hMon, &mi)) return false;
    return isOurVirtualDisplay(mi.szDevice);
}

bool StageDisplayManagerWin::syncVirtualDisplayWorkArea(HMONITOR virtualMon, const StageRect& activeWork) {
    if (!virtualMon) return false;
    auto& st = dispState();
    {
        std::lock_guard<std::mutex> wLock(st.workMu);
        st.desiredWorkArea = activeWork;
    }
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(virtualMon, &mi)) return false;

    RECT targetRc = computeClampedVirtualWorkRect(virtualMon, mi.rcMonitor, activeWork);
    const bool needsUpdate =
        std::abs(mi.rcWork.left - targetRc.left) > 2 ||
        std::abs(mi.rcWork.top - targetRc.top) > 2 ||
        std::abs(mi.rcWork.right - targetRc.right) > 2 ||
        std::abs(mi.rcWork.bottom - targetRc.bottom) > 2;
    if (!needsUpdate) {
        return false;
    }
    // `fWinIni = 0`: updates kernel `rcWork` on `virtualMon` in < 0.5ms without broadcasting
    // `WM_SETTINGCHANGE` (`SPIF_SENDCHANGE`) to physical-monitor applications (ADR-0148 §3.1).
    if (!SystemParametersInfoW(SPI_SETWORKAREA, 0, &targetRc, 0)) {
        return false;
    }
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (st.hasPluggedMonitor && st.snapshot.hMonitor == virtualMon) {
            st.snapshot.workLeft = targetRc.left;
            st.snapshot.workTop = targetRc.top;
            st.snapshot.workWidth = std::max<int>(1, targetRc.right - targetRc.left);
            st.snapshot.workHeight = std::max<int>(1, targetRc.bottom - targetRc.top);
        }
    }
    return true;
}

bool StageDisplayManagerWin::hideVirtualDisplaySecondaryTaskbars(HMONITOR virtualMon) {
    if (!virtualMon) return false;
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(virtualMon, &mi)) return false;

    auto& st = dispState();
    bool changed = false;
    HWND tray = nullptr;
    while ((tray = FindWindowExW(nullptr, tray, L"Shell_SecondaryTrayWnd", nullptr)) != nullptr) {
        bool belongsToVirtualMon = (MonitorFromWindow(tray, MONITOR_DEFAULTTONULL) == virtualMon);
        if (!belongsToVirtualMon) {
            RECT tr{};
            if (GetWindowRect(tray, &tr)) {
                const LONG ox = std::min(tr.right, mi.rcMonitor.right) - std::max(tr.left, mi.rcMonitor.left);
                const LONG oy = std::min(tr.bottom, mi.rcMonitor.bottom) - std::max(tr.top, mi.rcMonitor.top);
                belongsToVirtualMon = (ox >= 16 && oy >= 2);
            }
        }
        if (belongsToVirtualMon) {
            bool applyZeroRgn = false;
            {
                std::lock_guard<std::mutex> tLock(st.trayMu);
                auto& rec = st.hiddenSecondaryTrays[tray];
                if (!rec.hadOrigExStyle) {
                    rec.origExStyle = GetWindowLongPtrW(tray, GWL_EXSTYLE);
                    rec.hadOrigExStyle = true;
                }
                if (!rec.zeroRegionApplied) {
                    rec.zeroRegionApplied = true;
                    applyZeroRgn = true;
                }
            }
            // Make the virtual-display secondary taskbar / tablet pill bar 0-alpha & 0x0-clipped in DWM
            // so even if Explorer.exe calls SWP_SHOWWINDOW before our out-of-context WinEvent hook fires,
            // DWM composites zero pixels and never flashes the bottom horizontal bar!
            const LONG_PTR curEx = GetWindowLongPtrW(tray, GWL_EXSTYLE);
            const LONG_PTR cloakEx = curEx | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
            if (curEx != cloakEx) {
                SetWindowLongPtrW(tray, GWL_EXSTYLE, cloakEx);
            }
            BYTE curAlpha = 255;
            DWORD curFlags = 0;
            if (!GetLayeredWindowAttributes(tray, nullptr, &curAlpha, &curFlags) ||
                (curFlags & LWA_ALPHA) == 0 || curAlpha != 0) {
                SetLayeredWindowAttributes(tray, 0, 0, LWA_ALPHA);
            }
            if (applyZeroRgn || IsWindowVisible(tray)) {
                HRGN emptyRgn = CreateRectRgn(0, 0, 0, 0);
                if (emptyRgn && !SetWindowRgn(tray, emptyRgn, FALSE)) {
                    DeleteObject(emptyRgn);
                }
            }
            if (IsWindowVisible(tray)) {
                SetWindowPos(
                    tray,
                    HWND_BOTTOM,
                    0,
                    0,
                    0,
                    0,
                    SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOSENDCHANGING);
                changed = true;
            }
        }
    }
    StageRect desiredWork{};
    {
        std::lock_guard<std::mutex> wLock(st.workMu);
        desiredWork = st.desiredWorkArea;
    }
    if (GetMonitorInfoW(virtualMon, &mi)) {
        RECT targetWork = computeClampedVirtualWorkRect(virtualMon, mi.rcMonitor, desiredWork);
        if (std::abs(mi.rcWork.left - targetWork.left) > 2 ||
            std::abs(mi.rcWork.top - targetWork.top) > 2 ||
            std::abs(mi.rcWork.right - targetWork.right) > 2 ||
            std::abs(mi.rcWork.bottom - targetWork.bottom) > 2) {
            SystemParametersInfoW(SPI_SETWORKAREA, 0, &targetWork, 0);
            changed = true;
        }
    }
    return changed;
}

void StageDisplayManagerWin::restoreSecondaryTaskbars() {
    auto& st = dispState();
    std::map<HWND, StageDisplayInternalState::HiddenSecondaryTrayRecord> trays;
    {
        std::lock_guard<std::mutex> tLock(st.trayMu);
        trays.swap(st.hiddenSecondaryTrays);
    }
    for (const auto& [tray, rec] : trays) {
        if (IsWindow(tray)) {
            SetWindowRgn(tray, nullptr, FALSE);
            SetLayeredWindowAttributes(tray, 0, 255, LWA_ALPHA);
            if (rec.hadOrigExStyle) {
                SetWindowLongPtrW(tray, GWL_EXSTYLE, rec.origExStyle);
            }
            ShowWindowAsync(tray, SW_SHOWNA);
        }
    }
}

void StageDisplayManagerWin::teardown() {
    auto& st = dispState();
    {
        std::lock_guard<std::mutex> lock(st.mu);
        restoreSecondaryTaskbars();
        if (st.hasPluggedMonitor && st.driverHandle != INVALID_HANDLE_VALUE) {
            SudoVdaRemoveParams rem{st.activeGuid};
            DWORD ret = 0;
            DeviceIoControl(st.driverHandle, kIoctlRemoveDisplay, &rem, sizeof(rem), nullptr, 0, &ret, nullptr);
        }
        st.hasPluggedMonitor = false;
        st.snapshot = StageDisplaySnapshot{};
        {
            std::lock_guard<std::mutex> wLock(st.workMu);
            st.desiredWorkArea = StageRect{};
        }
        stopPingWatchdogAndCloseDriver(st);
        ++st.disableGeneration;
    }

    if (const auto& br = StageCoordinatorWin::instance().bridge(); br.invalidateDisplayCache) {
        br.invalidateDisplayCache();
    }
}

void StageDisplayManagerWin::shutdown() {
    // Unplug all virtual monitors (`kIoctlRemoveDisplay`) and close driver handles so 0 virtual monitors
    // remain attached at idle, while keeping the UMDF SudoVDA root adapter warm (`Status=OK`, 0% idle GPU/CPU)
    // to eliminate both `Kernel-PnP` Event 225 self-vetoes and 1.1s cold UMDF swapchain dark bring-up delays.
    teardown();
}

} // namespace orbis_stage_win
