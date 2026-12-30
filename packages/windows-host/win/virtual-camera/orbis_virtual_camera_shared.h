#pragma once
// Shared wire layout and 5-state COM Classes hive ownership model between
// `orbis-desktop-helper.exe` (producer/provisioner) and `OrbisVirtualCamera.dll` (DirectShow filter).

#include <windows.h>

#include <cstdint>
#include <cwchar>
#include <string>
#include <vector>

namespace orbis_win_cam {

inline constexpr const wchar_t* kFilterFriendlyName = L"Orbis Camera";
inline constexpr const wchar_t* kFilterClsidStr = L"{7B9E2A41-5D3C-4E8B-9F1A-2C6D8E4A1B90}";
inline constexpr const wchar_t* kOrbisCamClsidRootRelPath =
    L"CLSID\\{7B9E2A41-5D3C-4E8B-9F1A-2C6D8E4A1B90}";
inline constexpr const wchar_t* kOrbisCamClsidInprocRelPath =
    L"CLSID\\{7B9E2A41-5D3C-4E8B-9F1A-2C6D8E4A1B90}\\InprocServer32";
inline constexpr const wchar_t* kOrbisCamCategoryInstanceRelPath =
    L"CLSID\\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\\Instance\\Orbis Camera";
inline constexpr const wchar_t* kOrbisCamShmName = L"Local\\OrbisVirtualCameraV1";

inline constexpr uint32_t kCamShmMagic = 0x4F524243u; // "ORBC"
inline constexpr uint32_t kCamShmVersion = 1u;
inline constexpr uint32_t kCamMaxWidth = 1280u;
inline constexpr uint32_t kCamMaxHeight = 720u;
inline constexpr size_t kCamSlotBytes = static_cast<size_t>(kCamMaxWidth) * kCamMaxHeight * 4;
inline constexpr size_t kCamHeaderBytes = 64;
inline constexpr size_t kCamTotalBytes = kCamHeaderBytes + kCamSlotBytes * 2;

struct OrbisCamShmHeaderWin {
    uint32_t magic;
    uint32_t version;
    uint32_t active;
    uint32_t activeSlot;
    uint32_t width;
    uint32_t height;
    uint32_t strideBytes;
    uint32_t facing; // 0 = back, 1 = front
    uint64_t seq;
    uint64_t lastWriteMs;
    uint64_t reserved0; // rotation degrees (0, 90, 180, 270) applied by OrbisVirtualCamera.dll
    uint64_t reserved1;
};
static_assert(sizeof(OrbisCamShmHeaderWin) == kCamHeaderBytes, "OrbisCamShmHeaderWin must be 64 bytes");

inline std::wstring canonicalizeWinPath(const std::wstring& raw) {
    size_t first = 0;
    size_t last = raw.size();
    while (first < last && (raw[first] == L' ' || raw[first] == L'\t' || raw[first] == L'"')) {
        ++first;
    }
    while (last > first &&
           (raw[last - 1] == L' ' || raw[last - 1] == L'\t' || raw[last - 1] == L'"' || raw[last - 1] == L'\0')) {
        --last;
    }
    if (first >= last) return L"";
    std::wstring trimmed = raw.substr(first, last - first);
    if (trimmed.find(L'%') != std::wstring::npos) {
        wchar_t expanded[4096] = {};
        const DWORD expLen = ExpandEnvironmentStringsW(trimmed.c_str(), expanded, 4096);
        if (expLen > 0 && expLen < 4096) {
            trimmed.assign(expanded);
        }
    }
    wchar_t fullBuf[4096] = {};
    const DWORD fullLen = GetFullPathNameW(trimmed.c_str(), 4096, fullBuf, nullptr);
    if (fullLen > 0 && fullLen < 4096) {
        return std::wstring(fullBuf, fullLen);
    }
    return trimmed;
}

inline bool fileExistsOnDisk(const std::wstring& path) {
    if (path.empty()) return false;
    const DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

inline bool subKeyExistsInClasses(HKEY classesKey, const wchar_t* relSubKey) {
    HKEY sub = nullptr;
    if (RegOpenKeyExW(classesKey, relSubKey, 0, KEY_READ | KEY_WOW64_64KEY, &sub) == ERROR_SUCCESS && sub) {
        RegCloseKey(sub);
        return true;
    }
    return false;
}

inline std::wstring queryInprocPathInClasses(HKEY classesKey) {
    HKEY key = nullptr;
    if (RegOpenKeyExW(classesKey, kOrbisCamClsidInprocRelPath, 0, KEY_READ | KEY_WOW64_64KEY, &key) != ERROR_SUCCESS || !key) {
        return L"";
    }
    DWORD valType = 0;
    DWORD byteLen = 0;
    std::wstring out;
    if (RegQueryValueExW(key, nullptr, nullptr, &valType, nullptr, &byteLen) == ERROR_SUCCESS &&
        (valType == REG_SZ || valType == REG_EXPAND_SZ) &&
        byteLen >= sizeof(wchar_t) && byteLen <= 16384) {
        std::vector<wchar_t> buf((byteLen / sizeof(wchar_t)) + 2, L'\0');
        if (RegQueryValueExW(key, nullptr, nullptr, &valType, reinterpret_cast<LPBYTE>(buf.data()), &byteLen) == ERROR_SUCCESS) {
            out = canonicalizeWinPath(std::wstring(buf.data()));
        }
    }
    RegCloseKey(key);
    return out;
}

enum class ClassesHiveOwnership {
    NotPresent,
    OwnedBySelf,
    IncompleteWithoutPath,
    ValidOtherLiveInstall,
    BrokenOrOfflineOtherPath,
};

inline constexpr bool shouldUninstallRemoveHive(ClassesHiveOwnership ownership) {
    // Positive path ownership: an uninstaller for directory B may only remove registrations
    // positively pointing to B (or half-written entries with no path), never an explicit path
    // belonging to another directory A (even if A resides on a temporarily offline volume).
    return ownership == ClassesHiveOwnership::OwnedBySelf ||
           ownership == ClassesHiveOwnership::IncompleteWithoutPath;
}

inline constexpr bool shouldPromotionPurgeUserShadow(ClassesHiveOwnership ownership) {
    // Machine-level HKLM promotion of B purges B's own redundant HKCU fallback shadow and
    // any incomplete/broken/missing shadows, while preserving complete live /CURRENTUSER installs at other paths.
    return ownership == ClassesHiveOwnership::OwnedBySelf ||
           ownership == ClassesHiveOwnership::IncompleteWithoutPath ||
           ownership == ClassesHiveOwnership::BrokenOrOfflineOtherPath;
}

struct ClassesHiveProbe {
    bool hiveOpened = false;
    bool hasClsid = false;
    bool hasCategory = false;
    ClassesHiveOwnership ownership = ClassesHiveOwnership::NotPresent;

    bool hasAnyOrbisKey() const {
        return ownership != ClassesHiveOwnership::NotPresent;
    }

    bool isCompleteForSelf(const std::wstring& selfDllPath) const {
        return ownership == ClassesHiveOwnership::OwnedBySelf &&
               hasClsid && hasCategory &&
               fileExistsOnDisk(selfDllPath);
    }
};

inline ClassesHiveProbe inspectClassesKey(HKEY classesKey, const std::wstring& selfDllPath) {
    ClassesHiveProbe p{};
    p.hiveOpened = true;
    p.hasClsid = subKeyExistsInClasses(classesKey, kOrbisCamClsidRootRelPath);
    p.hasCategory = subKeyExistsInClasses(classesKey, kOrbisCamCategoryInstanceRelPath);
    if (!p.hasClsid && !p.hasCategory) {
        p.ownership = ClassesHiveOwnership::NotPresent;
        return p;
    }
    const std::wstring regPath = queryInprocPathInClasses(classesKey);
    if (regPath.empty()) {
        p.ownership = ClassesHiveOwnership::IncompleteWithoutPath;
        return p;
    }
    if (!selfDllPath.empty() && _wcsicmp(regPath.c_str(), selfDllPath.c_str()) == 0) {
        p.ownership = ClassesHiveOwnership::OwnedBySelf;
        return p;
    }
    if (p.hasClsid && p.hasCategory && fileExistsOnDisk(regPath)) {
        p.ownership = ClassesHiveOwnership::ValidOtherLiveInstall;
        return p;
    }
    p.ownership = ClassesHiveOwnership::BrokenOrOfflineOtherPath;
    return p;
}

inline ClassesHiveProbe probeClassesSubKey(HKEY root, const wchar_t* classesSubKey, const std::wstring& selfDllPath) {
    HKEY classesKey = nullptr;
    if (RegOpenKeyExW(root, classesSubKey, 0, KEY_READ | KEY_WOW64_64KEY, &classesKey) != ERROR_SUCCESS || !classesKey) {
        return ClassesHiveProbe{};
    }
    const ClassesHiveProbe p = inspectClassesKey(classesKey, selfDllPath);
    RegCloseKey(classesKey);
    return p;
}

template <typename Fn>
inline bool forEachLoadedUserClassesSubKey(Fn&& fn) {
    for (DWORD idx = 0;; ++idx) {
        wchar_t nameBuf[256] = {};
        DWORD nameLen = 256;
        const LONG enumRc = RegEnumKeyExW(HKEY_USERS, idx, nameBuf, &nameLen, nullptr, nullptr, nullptr, nullptr);
        if (enumRc == ERROR_NO_MORE_ITEMS) break;
        if (enumRc != ERROR_SUCCESS || nameLen < 9) continue;
        const std::wstring subName(nameBuf, nameLen);
        static constexpr const wchar_t* kSuffix = L"_Classes";
        if (subName.size() > 8 && _wcsicmp(subName.c_str() + (subName.size() - 8), kSuffix) == 0) {
            if (fn(subName.c_str())) return true;
        }
    }
    return false;
}

} // namespace orbis_win_cam
