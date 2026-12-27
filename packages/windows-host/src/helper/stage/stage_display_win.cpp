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

void applyDisplayMode(const std::wstring& gdiName, int width, int height, int refreshHz) {
    DEVMODEW dm{};
    dm.dmSize = sizeof(dm);
    if (!EnumDisplaySettingsW(gdiName.c_str(), ENUM_CURRENT_SETTINGS, &dm)) {
        return;
    }
    if (static_cast<int>(dm.dmPelsWidth) == width &&
        static_cast<int>(dm.dmPelsHeight) == height &&
        static_cast<int>(dm.dmDisplayFrequency) == refreshHz) {
        return;
    }
    dm.dmPelsWidth = static_cast<DWORD>(width);
    dm.dmPelsHeight = static_cast<DWORD>(height);
    dm.dmDisplayFrequency = static_cast<DWORD>(refreshHz);
    dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
    if (ChangeDisplaySettingsExW(gdiName.c_str(), &dm, nullptr, CDS_UPDATEREGISTRY, nullptr) != DISP_CHANGE_SUCCESSFUL) {
        ChangeDisplaySettingsExW(gdiName.c_str(), &dm, nullptr, 0, nullptr);
    }
}

// Picks the optimal Windows 12-step DPI scale (%) so desktop UI text & hit targets feel mobile-native
// while honoring any wide window's minimum logical width (`requiredMinLogicalWidth`).
int chooseOptimalDpiScalePercent(int physW, int physH, double clientScale, int requiredMinLogicalWidth) {
    const bool isPortrait = physH >= physW;
    // Ideal mobile logical width: ~480 epx in portrait, ~920 epx in landscape.
    const double idealLogicalW = isPortrait ? 480.0 : 920.0;
    double desiredPercent = (static_cast<double>(physW) / idealLogicalW) * 100.0;

    // Respect client retina density floor/ceiling sensibly
    const double clientPercent = std::clamp(clientScale, 1.0, 3.5) * 100.0;
    desiredPercent = std::max(100.0, std::min(desiredPercent, std::max(250.0, clientPercent)));

    if (requiredMinLogicalWidth > 0) {
        const double maxPercentToFitMinWidth = (static_cast<double>(physW) / static_cast<double>(requiredMinLogicalWidth)) * 100.0;
        desiredPercent = std::min(desiredPercent, std::max(100.0, maxPercentToFitMinWidth));
    }

    int bestStep = 100;
    for (int step : kWinDpiSteps) {
        if (step <= static_cast<int>(std::floor(desiredPercent + 12.0))) {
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
    std::set<HWND> hiddenSecondaryTrays;
};

StageDisplayInternalState& dispState() {
    static StageDisplayInternalState s;
    return s;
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
    const int mult = (viewport.scale >= 2.5) ? 3 : ((viewport.scale >= 1.25) ? 2 : 1);
    int targetPhysW = (static_cast<int>(std::lround(std::clamp(viewport.width, 320.0, 2560.0) * mult)) + 1) & ~1;
    int targetPhysH = (static_cast<int>(std::lround(std::clamp(viewport.height, 320.0, 2560.0) * mult)) + 1) & ~1;
    const int maxLong = std::max(targetPhysW, targetPhysH);
    if (maxLong > 3840) {
        const double ratio = 3840.0 / static_cast<double>(maxLong);
        targetPhysW = (static_cast<int>(std::lround(targetPhysW * ratio)) + 1) & ~1;
        targetPhysH = (static_cast<int>(std::lround(targetPhysH * ratio)) + 1) & ~1;
    }
    targetPhysW = std::clamp(targetPhysW, 640, 3840);
    targetPhysH = std::clamp(targetPhysH, 640, 3840);

    const int targetHz = std::clamp(requestedFps > 0 ? requestedFps : 120, 30, 120);
    const int desiredDpi = chooseOptimalDpiScalePercent(targetPhysW, targetPhysH, viewport.scale, requiredMinLogicalWidth);

    // Fast path: if display already matches exact dimensions & refresh rate, adjust DPI in-place if needed and return!
    if (st.hasPluggedMonitor && st.snapshot.active && !st.snapshot.gdiDeviceName.empty()) {
        StageDisplaySnapshot live = st.snapshot;
        if (readMonitorSnapshotByGdiName(st.snapshot.gdiDeviceName, live) &&
            std::abs(live.physWidth - targetPhysW) <= 2 &&
            std::abs(live.physHeight - targetPhysH) <= 2) {
            if (std::abs(live.dpiScalePercent - desiredDpi) >= 20) {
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

    applyDisplayMode(gdiName, targetPhysW, targetPhysH, targetHz);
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

void StageDisplayManagerWin::hideVirtualDisplaySecondaryTaskbars(HMONITOR virtualMon) {
    if (!virtualMon) return;
    auto& st = dispState();
    HWND tray = nullptr;
    while ((tray = FindWindowExW(nullptr, tray, L"Shell_SecondaryTrayWnd", nullptr)) != nullptr) {
        if (MonitorFromWindow(tray, MONITOR_DEFAULTTONULL) == virtualMon && IsWindowVisible(tray)) {
            ShowWindow(tray, SW_HIDE);
            st.hiddenSecondaryTrays.insert(tray);
        }
    }
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    if (GetMonitorInfoW(virtualMon, &mi) &&
        (mi.rcWork.left != mi.rcMonitor.left ||
         mi.rcWork.top != mi.rcMonitor.top ||
         mi.rcWork.right != mi.rcMonitor.right ||
         mi.rcWork.bottom != mi.rcMonitor.bottom)) {
        RECT fullMon = mi.rcMonitor;
        SystemParametersInfoW(SPI_SETWORKAREA, 0, &fullMon, 0);
    }
}

void StageDisplayManagerWin::restoreSecondaryTaskbars() {
    auto& st = dispState();
    for (HWND tray : st.hiddenSecondaryTrays) {
        if (IsWindow(tray)) {
            ShowWindow(tray, SW_SHOWNA);
        }
    }
    st.hiddenSecondaryTrays.clear();
}

void StageDisplayManagerWin::teardown() {
    auto& st = dispState();
    uint64_t disableGen = 0;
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
        stopPingWatchdogAndCloseDriver(st);
        disableGen = ++st.disableGeneration;
    }

    if (const auto& br = StageCoordinatorWin::instance().bridge(); br.invalidateDisplayCache) {
        br.invalidateDisplayCache();
    }

    // Put the IddCx adapter back to sleep in Device Manager after handles settle (2s),
    // ensuring 0% idle tax and zero 60Hz stutter on 144Hz/240Hz gaming monitors.
    std::thread([disableGen]() {
        Sleep(1800);
        auto& s = dispState();
        std::lock_guard<std::mutex> lock(s.mu);
        if (s.disableGeneration == disableGen && !s.hasPluggedMonitor) {
            disableStageIddAdapterNow();
        }
    }).detach();
}

} // namespace orbis_stage_win
