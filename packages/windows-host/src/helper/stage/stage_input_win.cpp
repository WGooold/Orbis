#include "stage_win_common.h"

#include <imm.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <thread>
#include <unordered_map>

namespace orbis_stage_win {

namespace {

// Self-contained Win10 1809+ Synthetic Pointer definitions so MinGW-w64 and MSVC both compile cleanly
DECLARE_HANDLE(ORBIS_HSYNTHETICPOINTERDEVICE);

constexpr DWORD kOrbisPtTouch = 0x00000002;
constexpr DWORD kOrbisPtPen = 0x00000003;
constexpr ULONG kOrbisPointerFeedbackNone = 3;

constexpr UINT32 kPtrFlagNone = 0x00000000;
constexpr UINT32 kPtrFlagNew = 0x00000001;
constexpr UINT32 kPtrFlagInRange = 0x00000002;
constexpr UINT32 kPtrFlagInContact = 0x00000004;
constexpr UINT32 kPtrFlagFirstButton = 0x00000010;
constexpr UINT32 kPtrFlagPrimary = 0x00002000;
constexpr UINT32 kPtrFlagConfidence = 0x00004000;
constexpr UINT32 kPtrFlagCanceled = 0x00008000;
constexpr UINT32 kPtrFlagDown = 0x00010000;
constexpr UINT32 kPtrFlagUpdate = 0x00020000;
constexpr UINT32 kPtrFlagUp = 0x00040000;

constexpr UINT32 kTouchMaskContactArea = 0x00000001;
constexpr UINT32 kTouchMaskOrientation = 0x00000002;
constexpr UINT32 kTouchMaskPressure = 0x00000004;

constexpr UINT32 kPenMaskPressure = 0x00000001;
constexpr UINT32 kPenMaskTiltX = 0x00000004;
constexpr UINT32 kPenMaskTiltY = 0x00000008;

struct OrbisPointerInfo {
    DWORD pointerType;
    UINT32 pointerId;
    UINT32 frameId;
    UINT32 pointerFlags;
    HANDLE sourceDevice;
    HWND hwndTarget;
    POINT ptPixelLocation;
    POINT ptHimetricLocation;
    POINT ptPixelLocationRaw;
    POINT ptHimetricLocationRaw;
    DWORD dwTime;
    UINT32 historyCount;
    INT32 InputData;
    DWORD dwKeyStates;
    UINT64 PerformanceCount;
    int ButtonChangeType;
};

struct OrbisPointerTouchInfo {
    OrbisPointerInfo pointerInfo;
    UINT32 touchFlags;
    UINT32 touchMask;
    RECT rcContact;
    RECT rcContactRaw;
    UINT32 orientation;
    UINT32 pressure;
};

struct OrbisPointerPenInfo {
    OrbisPointerInfo pointerInfo;
    UINT32 penFlags;
    UINT32 penMask;
    UINT32 pressure;
    UINT32 rotation;
    INT32 tiltX;
    INT32 tiltY;
};

struct OrbisPointerTypeInfo {
    DWORD type;
    union {
        OrbisPointerTouchInfo touchInfo;
        OrbisPointerPenInfo penInfo;
    };
};

using CreateSyntheticPointerDeviceFn = ORBIS_HSYNTHETICPOINTERDEVICE(WINAPI*)(DWORD, ULONG, ULONG);
using InjectSyntheticPointerInputFn = BOOL(WINAPI*)(ORBIS_HSYNTHETICPOINTERDEVICE, const OrbisPointerTypeInfo*, UINT32);
using DestroySyntheticPointerDeviceFn = VOID(WINAPI*)(ORBIS_HSYNTHETICPOINTERDEVICE);

struct SyntheticPointerApi {
    CreateSyntheticPointerDeviceFn create = nullptr;
    InjectSyntheticPointerInputFn inject = nullptr;
    DestroySyntheticPointerDeviceFn destroy = nullptr;
    bool loaded = false;

    bool available() const { return create && inject && destroy; }
};

const SyntheticPointerApi& getSyntheticPointerApi() {
    static const SyntheticPointerApi api = []() {
        SyntheticPointerApi a{};
        if (HMODULE user32 = GetModuleHandleW(L"user32.dll")) {
            a.create = reinterpret_cast<CreateSyntheticPointerDeviceFn>(
                reinterpret_cast<void*>(GetProcAddress(user32, "CreateSyntheticPointerDevice")));
            a.inject = reinterpret_cast<InjectSyntheticPointerInputFn>(
                reinterpret_cast<void*>(GetProcAddress(user32, "InjectSyntheticPointerInput")));
            a.destroy = reinterpret_cast<DestroySyntheticPointerDeviceFn>(
                reinterpret_cast<void*>(GetProcAddress(user32, "DestroySyntheticPointerDevice")));
        }
        a.loaded = true;
        return a;
    }();
    return api;
}

constexpr size_t kMaxTouchSlots = 10;

struct ActiveTouchSlot {
    bool active = false;
    bool isPrimary = false;
    int clientContactId = -1;
    UINT32 pointerId = 0;
    POINT ptPhys{0, 0};
    UINT32 pressure = 512; // 0..1024
    INT32 tiltX = 0;
    INT32 tiltY = 0;
    ULONGLONG lastUpdateTickMs = 0;
};

struct StageInputInternal {
    std::mutex touchMu;
    ORBIS_HSYNTHETICPOINTERDEVICE touchDev = nullptr;
    ORBIS_HSYNTHETICPOINTERDEVICE penDev = nullptr;
    bool penInContact = false;
    POINT penLastPtPhys{0, 0};
    std::array<ActiveTouchSlot, kMaxTouchSlots> slots{};

    std::mutex cursorPinMu;
    std::condition_variable cursorPinCv;
    bool cursorPinStarted = false;
    uint64_t cursorPinSeq = 0;
    uint64_t cursorPinDoneSeq = 0;
    POINT cursorPinTarget{0, 0};

    std::mutex kbdMu;
    bool holdingAscii = false;
    HKL englishHkl = nullptr;
    std::unordered_map<uintptr_t, HKL> savedHklByHwnd;
    std::unordered_map<uintptr_t, LRESULT> savedImeOpenByHwnd;

    ~StageInputInternal() {
        const auto& api = getSyntheticPointerApi();
        if (touchDev && api.destroy) api.destroy(touchDev);
        if (penDev && api.destroy) api.destroy(penDev);
    }
};

using ImmGetDefaultIMEWndFn = HWND(WINAPI*)(HWND);

ImmGetDefaultIMEWndFn getImmDefaultImeWndFn() {
    static const ImmGetDefaultIMEWndFn fn = []() -> ImmGetDefaultIMEWndFn {
        HMODULE mod = LoadLibraryW(L"imm32.dll");
        if (!mod) return nullptr;
        return reinterpret_cast<ImmGetDefaultIMEWndFn>(
            reinterpret_cast<void*>(GetProcAddress(mod, "ImmGetDefaultIMEWnd")));
    }();
    return fn;
}

#ifndef WM_IME_CONTROL
#define WM_IME_CONTROL 0x0283
#endif
#ifndef IMC_GETOPENSTATUS
#define IMC_GETOPENSTATUS 0x0005
#endif
#ifndef IMC_SETOPENSTATUS
#define IMC_SETOPENSTATUS 0x0006
#endif

void closeWindowImeConversionLocked(StageInputInternal& st, HWND target) {
    if (!target || !IsWindow(target)) return;
    auto immFn = getImmDefaultImeWndFn();
    if (!immFn) return;
    HWND imeWnd = immFn(target);
    if (!imeWnd || !IsWindow(imeWnd)) return;

    DWORD_PTR curOpen = 0;
    if (SendMessageTimeoutW(imeWnd, WM_IME_CONTROL, IMC_GETOPENSTATUS, 0, SMTO_ABORTIFHUNG, 15, &curOpen)) {
        const uintptr_t key = reinterpret_cast<uintptr_t>(target);
        if (st.savedImeOpenByHwnd.find(key) == st.savedImeOpenByHwnd.end()) {
            st.savedImeOpenByHwnd[key] = static_cast<LRESULT>(curOpen);
        }
        if (curOpen != 0) {
            DWORD_PTR dummy = 0;
            SendMessageTimeoutW(imeWnd, WM_IME_CONTROL, IMC_SETOPENSTATUS, 0, SMTO_ABORTIFHUNG, 15, &dummy);
        }
    }
}

StageInputInternal& inputState() {
    static auto* s = new StageInputInternal();
    return *s;
}

void scheduleAsyncCursorPin(POINT pt) {
    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.cursorPinMu);
    if (!st.cursorPinStarted) {
        st.cursorPinStarted = true;
        std::thread([]() {
            auto& s = inputState();
            while (true) {
                uint64_t seq = 0;
                POINT target{};
                {
                    std::unique_lock<std::mutex> lk(s.cursorPinMu);
                    s.cursorPinCv.wait(lk, [&]() { return s.cursorPinDoneSeq != s.cursorPinSeq; });
                    seq = s.cursorPinSeq;
                    target = s.cursorPinTarget;
                    s.cursorPinDoneSeq = seq;
                }
                Sleep(10);
                SetCursorPos(target.x, target.y);
            }
        }).detach();
    }
    st.cursorPinTarget = pt;
    ++st.cursorPinSeq;
    st.cursorPinCv.notify_one();
}

POINT mapNormToPhysRect(double normX, double normY, const StageRect& area) {
    const double cx = std::clamp(normX, 0.0, 1000.0);
    const double cy = std::clamp(normY, 0.0, 1000.0);
    const int w = std::max(1, area.width);
    const int h = std::max(1, area.height);
    const int px = area.x + static_cast<int>(std::lround((cx / 1000.0) * static_cast<double>(w - 1)));
    const int py = area.y + static_cast<int>(std::lround((cy / 1000.0) * static_cast<double>(h - 1)));
    return POINT{px, py};
}

std::wstring keyboardJournalPath() {
    return stageUserOrbisDir() + L"\\stage-keyboard-win.json";
}

void deleteKeyboardJournal() {
    DeleteFileW(keyboardJournalPath().c_str());
}

void syncKeyboardJournalLocked(const StageInputInternal& st) {
    if (st.savedHklByHwnd.empty()) {
        deleteKeyboardJournal();
        return;
    }
    std::string out = "{\"entries\":[";
    bool first = true;
    for (const auto& [rawHwnd, rawHkl] : st.savedHklByHwnd) {
        if (!rawHwnd || !rawHkl) continue;
        char entry[128]{};
        std::snprintf(
            entry,
            sizeof(entry),
            "%s{\"hwnd\":\"0x%llx\",\"hkl\":\"0x%08llx\"}",
            first ? "" : ",",
            static_cast<unsigned long long>(rawHwnd),
            static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(rawHkl)));
        out += entry;
        first = false;
    }
    out += "]}\n";
    if (first) {
        deleteKeyboardJournal();
        return;
    }
    const std::wstring path = keyboardJournalPath();
    HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
        DWORD wr = 0;
        WriteFile(h, out.data(), static_cast<DWORD>(out.size()), &wr, nullptr);
        CloseHandle(h);
    }
}

bool isWindowAssociatedWithActiveStage(HWND w) {
    if (!w || !IsWindow(w)) return false;
    HWND prim = StageCoordinatorWin::instance().activePrimaryHwnd();
    HWND sec = StageCoordinatorWin::instance().activeSecondaryHwnd();
    if (w == prim || (sec != nullptr && w == sec)) return true;
    HWND root = GetAncestor(w, GA_ROOT);
    if (root && (root == prim || (sec != nullptr && root == sec))) return true;
    HWND rootOwner = GetAncestor(w, GA_ROOTOWNER);
    if (rootOwner && (rootOwner == prim || (sec != nullptr && rootOwner == sec))) return true;
    HMONITOR mon = MonitorFromWindow(root ? root : w, MONITOR_DEFAULTTONULL);
    return mon != nullptr && StageDisplayManagerWin::instance().isOurVirtualMonitor(mon);
}

bool threadHasLivePhysicalNonStageWindow(DWORD tid) {
    if (tid == 0) {
        return false;
    }
    bool found = false;
    EnumThreadWindows(
        tid,
        [](HWND w, LPARAM lp) -> BOOL {
            if (!w || !IsWindow(w) || !IsWindowVisible(w) || IsIconic(w)) {
                return TRUE;
            }
            const LONG_PTR style = GetWindowLongPtrW(w, GWL_STYLE);
            if ((style & WS_CHILD) != 0) {
                return TRUE;
            }
            const LONG_PTR exStyle = GetWindowLongPtrW(w, GWL_EXSTYLE);
            if ((exStyle & WS_EX_TOOLWINDOW) != 0 && (exStyle & WS_EX_APPWINDOW) == 0) {
                return TRUE;
            }
            RECT raw{};
            if (!GetWindowRect(w, &raw) ||
                (raw.right - raw.left) < 80 ||
                (raw.bottom - raw.top) < 60) {
                return TRUE;
            }
            if (isWindowAssociatedWithActiveStage(w)) {
                return TRUE;
            }
            *reinterpret_cast<bool*>(lp) = true;
            return FALSE;
        },
        reinterpret_cast<LPARAM>(&found));
    return found;
}

} // namespace

StageInputManagerWin& StageInputManagerWin::instance() {
    static StageInputManagerWin inst;
    return inst;
}

bool StageInputManagerWin::isNativeTouchAvailable() {
    const auto& api = getSyntheticPointerApi();
    if (!api.available()) return false;
    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.touchMu);
    if (!st.touchDev) {
        st.touchDev = api.create(kOrbisPtTouch, static_cast<ULONG>(kMaxTouchSlots), kOrbisPointerFeedbackNone);
    }
    return st.touchDev != nullptr;
}

bool StageInputManagerWin::injectMultiTouch(
    const std::string& action,
    const std::string& pointerType,
    const std::vector<StageTouchContact>& contacts,
    const StageRect& physShownArea,
    std::string& outError) {
    if (contacts.empty() || !physShownArea.valid()) {
        outError = "invalid_touch_contacts";
        return false;
    }

    const auto& api = getSyntheticPointerApi();
    if (!api.available()) {
        outError = "synthetic_pointer_unavailable";
        return false;
    }

    const bool isPen = (pointerType == "pen");
    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.touchMu);

    if (isPen) {
        if (!st.penDev) {
            st.penDev = api.create(kOrbisPtPen, 1, kOrbisPointerFeedbackNone);
        }
        if (!st.penDev) {
            outError = "create_synthetic_pen_failed";
            return false;
        }
        if (!st.penInContact && (action == "move" || action == "up" || action == "cancel")) {
            return true;
        }
        const auto& c = contacts[0];
        const POINT pt = mapNormToPhysRect(c.normX, c.normY, physShownArea);
        if (action == "down") {
            if (st.penInContact) {
                OrbisPointerTypeInfo preCancel{};
                preCancel.type = kOrbisPtPen;
                preCancel.penInfo.pointerInfo.pointerType = kOrbisPtPen;
                preCancel.penInfo.pointerInfo.pointerId = 0;
                preCancel.penInfo.pointerInfo.pointerFlags = kPtrFlagCanceled | kPtrFlagUp;
                preCancel.penInfo.pointerInfo.ptPixelLocation = st.penLastPtPhys;
                preCancel.penInfo.pointerInfo.ptPixelLocationRaw = st.penLastPtPhys;
                st.penInContact = false;
                if (!api.inject(st.penDev, &preCancel, 1)) {
                    api.destroy(st.penDev);
                    st.penDev = api.create(kOrbisPtPen, 1, kOrbisPointerFeedbackNone);
                    if (!st.penDev) {
                        outError = "recreate_synthetic_pen_failed";
                        return false;
                    }
                }
            }
            StageCoordinatorWin::instance().ensureStageTargetActiveFast(pt);
        }

        OrbisPointerTypeInfo info{};
        info.type = kOrbisPtPen;
        info.penInfo.pointerInfo.pointerType = kOrbisPtPen;
        info.penInfo.pointerInfo.pointerId = 0;
        info.penInfo.pointerInfo.ptPixelLocation = pt;
        info.penInfo.pointerInfo.ptPixelLocationRaw = pt;
        // InjectSyntheticPointerInput requires dwTime and PerformanceCount to be 0 (else ERROR_INVALID_PARAMETER).
        info.penInfo.pointerInfo.dwTime = 0;
        info.penInfo.pointerInfo.PerformanceCount = 0;

        if (action == "down") {
            info.penInfo.pointerInfo.pointerFlags =
                kPtrFlagInRange | kPtrFlagInContact | kPtrFlagFirstButton | kPtrFlagDown;
        } else if (action == "move") {
            info.penInfo.pointerInfo.pointerFlags =
                kPtrFlagInRange | kPtrFlagInContact | kPtrFlagFirstButton | kPtrFlagUpdate;
        } else if (action == "cancel") {
            info.penInfo.pointerInfo.pointerFlags = kPtrFlagCanceled | kPtrFlagUp;
        } else {
            info.penInfo.pointerInfo.pointerFlags = kPtrFlagInRange | kPtrFlagUp;
        }
        info.penInfo.penMask = kPenMaskPressure | kPenMaskTiltX | kPenMaskTiltY;
        info.penInfo.pressure = static_cast<UINT32>(std::clamp(std::lround(c.pressure * 1024.0), 1L, 1024L));
        info.penInfo.tiltX = std::clamp(c.tiltX, -90, 90);
        info.penInfo.tiltY = std::clamp(c.tiltY, -90, 90);

        if (!api.inject(st.penDev, &info, 1)) {
            if (action == "up" || action == "cancel") {
                st.penInContact = false;
            }
            outError = "inject_pen_failed_" + std::to_string(GetLastError());
            return false;
        }
        st.penLastPtPhys = pt;
        st.penInContact = (action == "down" || action == "move");
        return true;
    }

    if (!st.touchDev) {
        st.touchDev = api.create(kOrbisPtTouch, static_cast<ULONG>(kMaxTouchSlots), kOrbisPointerFeedbackNone);
        if (!st.touchDev) {
            outError = "create_synthetic_touch_failed";
            return false;
        }
    }

    const ULONGLONG nowTick = GetTickCount64();

    // If a new touch-down reuses a contact ID whose previous `up` was lost on the network,
    // or if all 10 touch slots are full when a new contact arrives, cleanly pre-cancel collided/evicted
    // kernel contacts without ever killing another legitimately stationary held finger in a multi-touch gesture.
    if (action == "down") {
        bool anyCollided = false;
        size_t freeSlots = 0;
        std::array<bool, kMaxTouchSlots> cancelSlot{};
        cancelSlot.fill(false);
        for (size_t i = 0; i < kMaxTouchSlots; ++i) {
            if (!st.slots[i].active) {
                ++freeSlots;
                continue;
            }
            for (const auto& c : contacts) {
                if (c.id == st.slots[i].clientContactId) {
                    cancelSlot[i] = true;
                    anyCollided = true;
                    break;
                }
            }
        }
        // When a contact ID collision proves a prior `up` packet was lost, also retire any co-orphaned
        // slots that have been idle >1.5s; if no collision occurred, only evict the oldest slot on 10-slot overflow.
        bool needPreCancel = anyCollided;
        if (anyCollided) {
            for (size_t i = 0; i < kMaxTouchSlots; ++i) {
                if (!st.slots[i].active || cancelSlot[i]) continue;
                if (nowTick > st.slots[i].lastUpdateTickMs &&
                    (nowTick - st.slots[i].lastUpdateTickMs) > 1500ULL) {
                    cancelSlot[i] = true;
                }
            }
        } else if (freeSlots < contacts.size()) {
            size_t needed = contacts.size() - freeSlots;
            while (needed > 0) {
                int oldestIdx = -1;
                ULONGLONG oldestTick = ~0ULL;
                for (size_t i = 0; i < kMaxTouchSlots; ++i) {
                    if (!st.slots[i].active || cancelSlot[i]) continue;
                    if (st.slots[i].lastUpdateTickMs < oldestTick) {
                        oldestTick = st.slots[i].lastUpdateTickMs;
                        oldestIdx = static_cast<int>(i);
                    }
                }
                if (oldestIdx < 0) break;
                cancelSlot[static_cast<size_t>(oldestIdx)] = true;
                needPreCancel = true;
                --needed;
            }
        }
        if (needPreCancel) {
            std::vector<OrbisPointerTypeInfo> preFrame;
            preFrame.reserve(kMaxTouchSlots);
            for (size_t i = 0; i < kMaxTouchSlots; ++i) {
                if (!st.slots[i].active) continue;
                OrbisPointerTypeInfo pti{};
                pti.type = kOrbisPtTouch;
                pti.touchInfo.pointerInfo.pointerType = kOrbisPtTouch;
                pti.touchInfo.pointerInfo.pointerId = st.slots[i].pointerId;
                pti.touchInfo.pointerInfo.pointerFlags = cancelSlot[i]
                    ? (kPtrFlagCanceled | kPtrFlagUp)
                    : (kPtrFlagInRange | kPtrFlagInContact | kPtrFlagUpdate);
                pti.touchInfo.pointerInfo.ptPixelLocation = st.slots[i].ptPhys;
                pti.touchInfo.pointerInfo.ptPixelLocationRaw = st.slots[i].ptPhys;
                pti.touchInfo.pointerInfo.dwTime = 0;
                pti.touchInfo.pointerInfo.PerformanceCount = 0;
                preFrame.push_back(pti);
                if (cancelSlot[i]) {
                    st.slots[i] = ActiveTouchSlot{};
                }
            }
            if (!preFrame.empty() && !api.inject(st.touchDev, preFrame.data(), static_cast<UINT32>(preFrame.size()))) {
                api.destroy(st.touchDev);
                st.touchDev = api.create(kOrbisPtTouch, static_cast<ULONG>(kMaxTouchSlots), kOrbisPointerFeedbackNone);
                for (auto& s : st.slots) s = ActiveTouchSlot{};
                if (!st.touchDev) {
                    outError = "recreate_synthetic_touch_failed";
                    return false;
                }
            }
        }
    }

    // Track which slots are touched by this event batch (`down` / `move` / `up` / `cancel`).
    // Windows requires EVERY active contact to be included in each `InjectSyntheticPointerInput` array!
    std::array<UINT32, kMaxTouchSlots> slotActionFlags{};
    slotActionFlags.fill(0);

    bool anyCurrentlyActive = false;
    for (const auto& s : st.slots) {
        if (s.active) anyCurrentlyActive = true;
    }

    if (action == "down" && !anyCurrentlyActive && !contacts.empty()) {
        const POINT firstPt = mapNormToPhysRect(contacts[0].normX, contacts[0].normY, physShownArea);
        StageCoordinatorWin::instance().ensureStageTargetActiveFast(firstPt);
    }

    for (const auto& c : contacts) {
        const POINT pt = mapNormToPhysRect(c.normX, c.normY, physShownArea);
        const UINT32 pressure = static_cast<UINT32>(std::clamp(std::lround(c.pressure * 1024.0), 64L, 1024L));

        int matchedIdx = -1;
        for (size_t i = 0; i < kMaxTouchSlots; ++i) {
            if (st.slots[i].active && st.slots[i].clientContactId == c.id) {
                matchedIdx = static_cast<int>(i);
                break;
            }
        }

        if (action == "down") {
            if (matchedIdx < 0) {
                for (size_t i = 0; i < kMaxTouchSlots; ++i) {
                    if (!st.slots[i].active) {
                        matchedIdx = static_cast<int>(i);
                        break;
                    }
                }
            }
            if (matchedIdx < 0) continue;
            bool hasPrimary = false;
            for (const auto& s : st.slots) {
                if (s.active && s.isPrimary) hasPrimary = true;
            }
            auto& slot = st.slots[static_cast<size_t>(matchedIdx)];
            slot.active = true;
            slot.isPrimary = !hasPrimary;
            slot.clientContactId = c.id;
            slot.pointerId = static_cast<UINT32>(matchedIdx);
            slot.ptPhys = pt;
            slot.pressure = pressure;
            slot.lastUpdateTickMs = nowTick;
            slotActionFlags[static_cast<size_t>(matchedIdx)] =
                kPtrFlagInRange | kPtrFlagInContact | kPtrFlagDown;
        } else if (action == "move") {
            // Ignore out-of-order / late `move` packets for contacts that are not actively down
            // so a delayed UDP `move` arriving after `up` can never synthesize a stuck ghost finger.
            if (matchedIdx < 0) {
                continue;
            }
            auto& slot = st.slots[static_cast<size_t>(matchedIdx)];
            slot.ptPhys = pt;
            slot.pressure = pressure;
            slot.lastUpdateTickMs = nowTick;
            slotActionFlags[static_cast<size_t>(matchedIdx)] =
                kPtrFlagInRange | kPtrFlagInContact | kPtrFlagUpdate;
        } else if (action == "up" || action == "cancel") {
            if (matchedIdx >= 0) {
                auto& slot = st.slots[static_cast<size_t>(matchedIdx)];
                slot.ptPhys = pt;
                slot.lastUpdateTickMs = nowTick;
                slotActionFlags[static_cast<size_t>(matchedIdx)] =
                    (action == "cancel" ? (kPtrFlagCanceled | kPtrFlagUp) : kPtrFlagUp);
            }
        }
    }

    // If none of the contacts matched an active slot (e.g. an orphaned `move`/`up` arrived after lift),
    // do not re-inject unchanged held contacts unless this is a batch `cancel`.
    bool anySlotExplicitlyUpdated = (action == "cancel");
    for (size_t i = 0; i < kMaxTouchSlots; ++i) {
        if (slotActionFlags[i] != 0) {
            anySlotExplicitlyUpdated = true;
            break;
        }
    }
    if (!anySlotExplicitlyUpdated) {
        return true;
    }

    // Build complete active contact frame including untouched held fingers as `UPDATE`
    std::vector<OrbisPointerTypeInfo> frame;
    frame.reserve(kMaxTouchSlots);

    for (size_t i = 0; i < kMaxTouchSlots; ++i) {
        const auto& slot = st.slots[i];
        if (!slot.active) continue;

        UINT32 flags = slotActionFlags[i];
        if (flags == 0) {
            if (action == "cancel") {
                flags = kPtrFlagCanceled | kPtrFlagUp;
                slotActionFlags[i] = flags;
            } else {
                flags = kPtrFlagInRange | kPtrFlagInContact | kPtrFlagUpdate;
            }
        }

        OrbisPointerTypeInfo pti{};
        pti.type = kOrbisPtTouch;
        pti.touchInfo.pointerInfo.pointerType = kOrbisPtTouch;
        pti.touchInfo.pointerInfo.pointerId = slot.pointerId;
        pti.touchInfo.pointerInfo.pointerFlags = flags;
        pti.touchInfo.pointerInfo.ptPixelLocation = slot.ptPhys;
        pti.touchInfo.pointerInfo.ptPixelLocationRaw = slot.ptPhys;
        pti.touchInfo.pointerInfo.dwTime = 0;
        pti.touchInfo.pointerInfo.PerformanceCount = 0;
        pti.touchInfo.touchFlags = 0;
        pti.touchInfo.touchMask = kTouchMaskContactArea | kTouchMaskOrientation | kTouchMaskPressure;
        pti.touchInfo.rcContact = RECT{
            slot.ptPhys.x - 4,
            slot.ptPhys.y - 4,
            slot.ptPhys.x + 4,
            slot.ptPhys.y + 4,
        };
        pti.touchInfo.rcContactRaw = pti.touchInfo.rcContact;
        pti.touchInfo.orientation = 90;
        pti.touchInfo.pressure = slot.pressure;
        frame.push_back(pti);
    }

    // Retire slots that transitioned to UP / CANCELED after assembling the frame
    for (size_t i = 0; i < kMaxTouchSlots; ++i) {
        if ((slotActionFlags[i] & kPtrFlagUp) != 0) {
            st.slots[i] = ActiveTouchSlot{};
        }
    }

    if (frame.empty()) {
        return true;
    }

    POINT savedCursorPos{};
    const bool hadSavedCursor = (GetCursorPos(&savedCursorPos) != FALSE) &&
        physShownArea.valid() &&
        !(savedCursorPos.x >= physShownArea.x &&
          savedCursorPos.x < physShownArea.x + physShownArea.width &&
          savedCursorPos.y >= physShownArea.y &&
          savedCursorPos.y < physShownArea.y + physShownArea.height);

    if (action == "down" || action == "up") {
        StageCoordinatorWin::instance().noteRemoteInteraction();
    }

    if (!api.inject(st.touchDev, frame.data(), static_cast<UINT32>(frame.size()))) {
        const DWORD err = GetLastError();
        // Destroy & reset kernel synthetic pointer device alongside userland slots so win32k never stays wedged
        api.destroy(st.touchDev);
        st.touchDev = nullptr;
        for (auto& s : st.slots) s = ActiveTouchSlot{};
        outError = "inject_touch_failed_" + std::to_string(err);
        return false;
    }
    if (hadSavedCursor) {
        SetCursorPos(savedCursorPos.x, savedCursorPos.y);
        bool anyUp = false;
        for (const auto& pti : frame) {
            if ((pti.touchInfo.pointerInfo.pointerFlags & kPtrFlagUp) != 0) {
                anyUp = true;
                break;
            }
        }
        if (anyUp) {
            scheduleAsyncCursorPin(savedCursorPos);
        }
    }
    return true;
}

void StageInputManagerWin::releaseAllTouchContacts() {
    const auto& api = getSyntheticPointerApi();
    if (!api.available()) return;
    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.touchMu);

    if (st.touchDev) {
        std::vector<OrbisPointerTypeInfo> frame;
        for (size_t i = 0; i < kMaxTouchSlots; ++i) {
            if (!st.slots[i].active) continue;
            OrbisPointerTypeInfo pti{};
            pti.type = kOrbisPtTouch;
            pti.touchInfo.pointerInfo.pointerType = kOrbisPtTouch;
            pti.touchInfo.pointerInfo.pointerId = st.slots[i].pointerId;
            pti.touchInfo.pointerInfo.pointerFlags = kPtrFlagCanceled | kPtrFlagUp;
            pti.touchInfo.pointerInfo.ptPixelLocation = st.slots[i].ptPhys;
            pti.touchInfo.pointerInfo.ptPixelLocationRaw = st.slots[i].ptPhys;
            pti.touchInfo.pointerInfo.dwTime = 0;
            pti.touchInfo.pointerInfo.PerformanceCount = 0;
            frame.push_back(pti);
            st.slots[i] = ActiveTouchSlot{};
        }
        if (!frame.empty()) {
            if (!api.inject(st.touchDev, frame.data(), static_cast<UINT32>(frame.size()))) {
                api.destroy(st.touchDev);
                st.touchDev = nullptr;
            }
        }
    }

    if (st.penDev && st.penInContact) {
        OrbisPointerTypeInfo penCancel{};
        penCancel.type = kOrbisPtPen;
        penCancel.penInfo.pointerInfo.pointerType = kOrbisPtPen;
        penCancel.penInfo.pointerInfo.pointerId = 0;
        penCancel.penInfo.pointerInfo.pointerFlags = kPtrFlagCanceled | kPtrFlagUp;
        penCancel.penInfo.pointerInfo.ptPixelLocation = st.penLastPtPhys;
        penCancel.penInfo.pointerInfo.ptPixelLocationRaw = st.penLastPtPhys;
        penCancel.penInfo.pointerInfo.dwTime = 0;
        penCancel.penInfo.pointerInfo.PerformanceCount = 0;
        st.penInContact = false;
        if (!api.inject(st.penDev, &penCancel, 1)) {
            api.destroy(st.penDev);
            st.penDev = nullptr;
        }
    }
}

bool StageInputManagerWin::commitTextAtomic(
    const std::string& utf8Text,
    int backspacesBefore,
    int& outInsertedUtf16,
    int& outBackspaces,
    std::string& outError) {
    const int bsCount = std::clamp(backspacesBefore, 0, 4096);
    const std::wstring utf16 = stageUtf8ToWide(utf8Text);

    StageCoordinatorWin::instance().noteRemoteInteraction();
    StageCoordinatorWin::instance().ensureStageKeyboardTargetActiveFast();
    if (HWND fg = GetForegroundWindow(); fg && IsWindow(fg)) {
        ensureAsciiImeClosedFast(fg);
    }

    std::vector<INPUT> inputs;
    inputs.reserve(static_cast<size_t>(bsCount) * 2 + utf16.size() * 2);

    for (int i = 0; i < bsCount; ++i) {
        INPUT dn{};
        dn.type = INPUT_KEYBOARD;
        dn.ki.wVk = VK_BACK;
        inputs.push_back(dn);

        INPUT up = dn;
        up.ki.dwFlags = KEYEVENTF_KEYUP;
        inputs.push_back(up);
    }

    for (wchar_t unit : utf16) {
        if (unit == L'\r') continue;
        if (unit == L'\n') {
            INPUT dn{};
            dn.type = INPUT_KEYBOARD;
            dn.ki.wVk = VK_RETURN;
            inputs.push_back(dn);

            INPUT up = dn;
            up.ki.dwFlags = KEYEVENTF_KEYUP;
            inputs.push_back(up);
            continue;
        }
        INPUT dn{};
        dn.type = INPUT_KEYBOARD;
        dn.ki.wVk = 0;
        dn.ki.wScan = static_cast<WORD>(unit);
        dn.ki.dwFlags = KEYEVENTF_UNICODE;
        inputs.push_back(dn);

        INPUT up = dn;
        up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        inputs.push_back(up);
    }

    outBackspaces = bsCount;
    outInsertedUtf16 = static_cast<int>(utf16.size());
    if (inputs.empty()) {
        return true;
    }

    // Dispatch in bounded even-sized INPUT chunks without ever tearing a UTF-16 surrogate pair across SendInput calls.
    size_t offset = 0;
    while (offset < inputs.size()) {
        size_t batchCount = std::min<size_t>(inputs.size() - offset, 256);
        if (batchCount > 2 && (batchCount % 2) == 1) {
            --batchCount;
        }
        if (offset + batchCount < inputs.size() && batchCount >= 4) {
            const WORD lastUnit = inputs[offset + batchCount - 1].ki.wScan;
            if ((inputs[offset + batchCount - 1].ki.dwFlags & KEYEVENTF_UNICODE) != 0 &&
                lastUnit >= 0xD800 && lastUnit <= 0xDBFF) {
                batchCount -= 2;
            }
        }
        const UINT sent = SendInput(static_cast<UINT>(batchCount), inputs.data() + offset, sizeof(INPUT));
        if (sent == 0) {
            outError = "send_input_text_commit_failed_" + std::to_string(GetLastError());
            return false;
        }
        offset += sent;
        if ((offset % 2) == 1 && offset < inputs.size()) {
            // Partial odd kernel insertion left a key/unit pressed without its paired KEYUP; flush its KEYUP immediately.
            if (SendInput(1, inputs.data() + offset, sizeof(INPUT)) == 1) {
                offset += 1;
            } else {
                outError = "send_input_text_keyup_failed_" + std::to_string(GetLastError());
                return false;
            }
        }
    }
    return true;
}

void StageInputManagerWin::holdAsciiKeyboardForWindow(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) {
        return;
    }
    const DWORD tid = GetWindowThreadProcessId(hwnd, nullptr);
    const HWND fg = GetForegroundWindow();
    const bool stageHoldsForeground = (fg != nullptr && isWindowAssociatedWithActiveStage(fg));
    const bool deferSharedTidSwitch =
        !stageHoldsForeground && threadHasLivePhysicalNonStageWindow(tid);

    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.kbdMu);

    if (!st.englishHkl) {
        st.englishHkl = LoadKeyboardLayoutW(L"00000409", KLF_NOTELLSHELL);
    }
    st.holdingAscii = true;
    if (deferSharedTidSwitch) {
        return;
    }

    const HKL curHkl = tid != 0 ? GetKeyboardLayout(tid) : nullptr;
    const uintptr_t hwndKey = reinterpret_cast<uintptr_t>(hwnd);
    bool mapChanged = false;
    if (curHkl && st.savedHklByHwnd.find(hwndKey) == st.savedHklByHwnd.end()) {
        st.savedHklByHwnd[hwndKey] = curHkl;
        mapChanged = true;
    }

    closeWindowImeConversionLocked(st, hwnd);
    GUITHREADINFO gti{};
    gti.cbSize = sizeof(gti);
    const bool hasGti = (tid != 0 && GetGUIThreadInfo(tid, &gti));
    if (hasGti && gti.hwndFocus && gti.hwndFocus != hwnd) {
        const uintptr_t focusKey = reinterpret_cast<uintptr_t>(gti.hwndFocus);
        const DWORD focusTid = GetWindowThreadProcessId(gti.hwndFocus, nullptr);
        const HKL focusHkl = focusTid != 0 ? GetKeyboardLayout(focusTid) : curHkl;
        if (focusHkl && st.savedHklByHwnd.find(focusKey) == st.savedHklByHwnd.end()) {
            st.savedHklByHwnd[focusKey] = focusHkl;
            mapChanged = true;
        }
        closeWindowImeConversionLocked(st, gti.hwndFocus);
    }
    if (mapChanged) {
        syncKeyboardJournalLocked(st);
    }

    if (st.englishHkl) {
        const WORD langId = LOWORD(reinterpret_cast<uintptr_t>(curHkl));
        if (langId != 0x0409) {
            PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(st.englishHkl));
            if (hasGti && gti.hwndFocus && gti.hwndFocus != hwnd) {
                PostMessageW(gti.hwndFocus, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(st.englishHkl));
            }
        }
    }
}

void StageInputManagerWin::releaseHeldKeyboardForWindow(HWND hwnd) {
    if (!hwnd) {
        return;
    }
    const bool alive = (IsWindow(hwnd) != FALSE);
    const DWORD tid = alive ? GetWindowThreadProcessId(hwnd, nullptr) : 0;
    const HWND fg = GetForegroundWindow();
    const bool fgIsPhysicalNonStage =
        (fg != nullptr && IsWindow(fg) && !isWindowAssociatedWithActiveStage(fg));
    const DWORD fgTid = fgIsPhysicalNonStage ? GetWindowThreadProcessId(fg, nullptr) : 0;
    const bool anyStageWindowRemains =
        (StageCoordinatorWin::instance().activePrimaryHwnd() != nullptr ||
         StageCoordinatorWin::instance().activeSecondaryHwnd() != nullptr);

    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.kbdMu);

    HWND focusChild = nullptr;
    if (alive) {
        GUITHREADINFO gti{};
        gti.cbSize = sizeof(gti);
        if (tid != 0 && GetGUIThreadInfo(tid, &gti) && gti.hwndFocus && gti.hwndFocus != hwnd) {
            focusChild = gti.hwndFocus;
        }
    }

    auto shouldSkipSharedTidRestore = [&](HWND targetWnd) -> bool {
        if (fgTid == 0 || !targetWnd || !IsWindow(targetWnd)) {
            return false;
        }
        const DWORD targetTid = GetWindowThreadProcessId(targetWnd, nullptr);
        return targetTid != 0 && targetTid == fgTid;
    };

    auto restoreSingle = [&](HWND w) {
        if (!w) {
            return;
        }
        const uintptr_t k = reinterpret_cast<uintptr_t>(w);
        const bool skipActiveTid = shouldSkipSharedTidRestore(w);
        if (auto imeIt = st.savedImeOpenByHwnd.find(k); imeIt != st.savedImeOpenByHwnd.end()) {
            const LRESULT prevOpen = imeIt->second;
            st.savedImeOpenByHwnd.erase(imeIt);
            if (!skipActiveTid && IsWindow(w) && prevOpen != 0) {
                if (auto immFn = getImmDefaultImeWndFn()) {
                    if (HWND imeWnd = immFn(w); imeWnd && IsWindow(imeWnd)) {
                        DWORD_PTR dummy = 0;
                        SendMessageTimeoutW(
                            imeWnd,
                            WM_IME_CONTROL,
                            IMC_SETOPENSTATUS,
                            static_cast<LPARAM>(prevOpen),
                            SMTO_ABORTIFHUNG,
                            15,
                            &dummy);
                    }
                }
            }
        }
        if (auto hklIt = st.savedHklByHwnd.find(k); hklIt != st.savedHklByHwnd.end()) {
            const HKL origHkl = hklIt->second;
            st.savedHklByHwnd.erase(hklIt);
            if (!skipActiveTid && IsWindow(w) && origHkl) {
                PostMessageW(w, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(origHkl));
            }
        }
    };

    if (focusChild) {
        restoreSingle(focusChild);
    }
    restoreSingle(hwnd);

    // Also purge any dead child HWNDs belonging to closed controls so maps stay bounded.
    for (auto it = st.savedImeOpenByHwnd.begin(); it != st.savedImeOpenByHwnd.end();) {
        HWND w = reinterpret_cast<HWND>(it->first);
        if (!w || !IsWindow(w) || (alive && GetAncestor(w, GA_ROOT) == hwnd)) {
            if (w && IsWindow(w) && !shouldSkipSharedTidRestore(w) && it->second != 0) {
                if (auto immFn = getImmDefaultImeWndFn()) {
                    if (HWND imeWnd = immFn(w); imeWnd && IsWindow(imeWnd)) {
                        DWORD_PTR dummy = 0;
                        SendMessageTimeoutW(
                            imeWnd,
                            WM_IME_CONTROL,
                            IMC_SETOPENSTATUS,
                            static_cast<LPARAM>(it->second),
                            SMTO_ABORTIFHUNG,
                            15,
                            &dummy);
                    }
                }
            }
            it = st.savedImeOpenByHwnd.erase(it);
        } else {
            ++it;
        }
    }
    for (auto it = st.savedHklByHwnd.begin(); it != st.savedHklByHwnd.end();) {
        HWND w = reinterpret_cast<HWND>(it->first);
        if (!w || !IsWindow(w) || (alive && GetAncestor(w, GA_ROOT) == hwnd)) {
            if (w && IsWindow(w) && !shouldSkipSharedTidRestore(w) && it->second) {
                PostMessageW(w, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(it->second));
            }
            it = st.savedHklByHwnd.erase(it);
        } else {
            ++it;
        }
    }

    if (st.savedHklByHwnd.empty() && st.savedImeOpenByHwnd.empty()) {
        st.holdingAscii = anyStageWindowRemains;
        deleteKeyboardJournal();
    } else {
        syncKeyboardJournalLocked(st);
    }
}

void StageInputManagerWin::ensureAsciiImeClosedFast(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) {
        hwnd = GetForegroundWindow();
    }
    if (!hwnd || !IsWindow(hwnd)) {
        return;
    }
    if (!isWindowAssociatedWithActiveStage(hwnd)) {
        return;
    }
    const DWORD tid = GetWindowThreadProcessId(hwnd, nullptr);
    const HWND fg = GetForegroundWindow();
    const bool stageHoldsForeground = (fg != nullptr && isWindowAssociatedWithActiveStage(fg));
    if (!stageHoldsForeground && threadHasLivePhysicalNonStageWindow(tid)) {
        return;
    }

    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.kbdMu);
    if (!st.holdingAscii) {
        return;
    }
    if (!st.englishHkl) {
        st.englishHkl = LoadKeyboardLayoutW(L"00000409", KLF_NOTELLSHELL);
    }

    const HKL rootHkl = tid != 0 ? GetKeyboardLayout(tid) : nullptr;
    const uintptr_t rootKey = reinterpret_cast<uintptr_t>(hwnd);
    bool mapChanged = false;
    if (rootHkl && st.savedHklByHwnd.find(rootKey) == st.savedHklByHwnd.end()) {
        st.savedHklByHwnd[rootKey] = rootHkl;
        mapChanged = true;
    }

    closeWindowImeConversionLocked(st, hwnd);
    GUITHREADINFO gti{};
    gti.cbSize = sizeof(gti);
    if (tid != 0 && GetGUIThreadInfo(tid, &gti) && gti.hwndFocus && gti.hwndFocus != hwnd) {
        const DWORD focusTid = GetWindowThreadProcessId(gti.hwndFocus, nullptr);
        const HKL focusHkl = focusTid != 0 ? GetKeyboardLayout(focusTid) : rootHkl;
        const uintptr_t focusKey = reinterpret_cast<uintptr_t>(gti.hwndFocus);
        if (focusHkl && st.savedHklByHwnd.find(focusKey) == st.savedHklByHwnd.end()) {
            st.savedHklByHwnd[focusKey] = focusHkl;
            mapChanged = true;
        }
        closeWindowImeConversionLocked(st, gti.hwndFocus);
        if (st.englishHkl && LOWORD(reinterpret_cast<uintptr_t>(focusHkl)) != 0x0409) {
            PostMessageW(gti.hwndFocus, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(st.englishHkl));
        }
    }
    if (st.englishHkl && rootHkl && LOWORD(reinterpret_cast<uintptr_t>(rootHkl)) != 0x0409) {
        PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(st.englishHkl));
    }
    if (mapChanged) {
        syncKeyboardJournalLocked(st);
    }
}

void StageInputManagerWin::restoreHeldKeyboardLayout() {
    const HWND fg = GetForegroundWindow();
    const bool fgIsPhysicalNonStage =
        (fg != nullptr && IsWindow(fg) && !isWindowAssociatedWithActiveStage(fg));
    const DWORD fgTid = fgIsPhysicalNonStage ? GetWindowThreadProcessId(fg, nullptr) : 0;

    auto& st = inputState();
    std::lock_guard<std::mutex> lock(st.kbdMu);
    auto shouldSkipSharedTidRestore = [&](HWND targetWnd) -> bool {
        if (fgTid == 0 || !targetWnd || !IsWindow(targetWnd)) {
            return false;
        }
        const DWORD targetTid = GetWindowThreadProcessId(targetWnd, nullptr);
        return targetTid != 0 && targetTid == fgTid;
    };

    if (auto immFn = getImmDefaultImeWndFn()) {
        for (const auto& [rawKey, prevOpen] : st.savedImeOpenByHwnd) {
            HWND w = reinterpret_cast<HWND>(rawKey);
            if (w && IsWindow(w) && !shouldSkipSharedTidRestore(w) && prevOpen != 0) {
                if (HWND imeWnd = immFn(w); imeWnd && IsWindow(imeWnd)) {
                    DWORD_PTR dummy = 0;
                    SendMessageTimeoutW(
                        imeWnd,
                        WM_IME_CONTROL,
                        IMC_SETOPENSTATUS,
                        static_cast<LPARAM>(prevOpen),
                        SMTO_ABORTIFHUNG,
                        15,
                        &dummy);
                }
            }
        }
    }
    st.savedImeOpenByHwnd.clear();

    for (const auto& [rawKey, origHkl] : st.savedHklByHwnd) {
        HWND w = reinterpret_cast<HWND>(rawKey);
        if (w && IsWindow(w) && !shouldSkipSharedTidRestore(w) && origHkl) {
            PostMessageW(w, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(origHkl));
        }
    }
    st.savedHklByHwnd.clear();

    st.holdingAscii = false;
    deleteKeyboardJournal();
}

void StageInputManagerWin::recoverStaleKeyboardJournal() {
    const std::wstring path = keyboardJournalPath();
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        return;
    }
    std::string raw;
    char chunk[1024]{};
    DWORD rd = 0;
    while (ReadFile(h, chunk, sizeof(chunk), &rd, nullptr) && rd > 0 && raw.size() < 65536) {
        raw.append(chunk, rd);
    }
    CloseHandle(h);

    size_t pos = 0;
    while (true) {
        const size_t hwndTag = raw.find("\"hwnd\":\"0x", pos);
        if (hwndTag == std::string::npos) break;
        const size_t hwndHexStart = hwndTag + 10;
        char* endHwnd = nullptr;
        const unsigned long long hwndVal = std::strtoull(raw.c_str() + hwndHexStart, &endHwnd, 16);
        const size_t hklTag = raw.find("\"hkl\":\"0x", hwndHexStart);
        if (hklTag == std::string::npos) break;
        const size_t hklHexStart = hklTag + 9;
        char* endHkl = nullptr;
        const unsigned long long hklVal = std::strtoull(raw.c_str() + hklHexStart, &endHkl, 16);
        pos = hklHexStart;

        HWND target = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwndVal));
        HKL origHkl = reinterpret_cast<HKL>(static_cast<uintptr_t>(hklVal));
        if (target && origHkl && IsWindow(target)) {
            PostMessageW(target, WM_INPUTLANGCHANGEREQUEST, 0, reinterpret_cast<LPARAM>(origHkl));
        }
    }
    deleteKeyboardJournal();
}

} // namespace orbis_stage_win
