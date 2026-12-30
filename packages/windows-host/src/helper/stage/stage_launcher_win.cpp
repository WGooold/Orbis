#include "stage_win_common.h"

#include <dwmapi.h>
#include <gdiplus.h>
#include <objbase.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#include <userenv.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <set>
#include <unordered_map>

namespace orbis_stage_win {

namespace {

#ifndef DWMWA_EXTENDED_FRAME_BOUNDS
#define DWMWA_EXTENDED_FRAME_BOUNDS 9
#endif
#ifndef DWMWA_CLOAKED
#define DWMWA_CLOAKED 14
#endif
#ifndef PW_RENDERFULLCONTENT
#define PW_RENDERFULLCONTENT 0x00000002
#endif

// PNG & JPEG GDI+ encoder CLSIDs
const CLSID kClsidPngEncoder = {
    0x557cf406, 0x1a04, 0x11d3, {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
const CLSID kClsidJpegEncoder = {
    0x557cf401, 0x1a04, 0x11d3, {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
const GUID kEncoderQualityGuid = {
    0x1d5be4b5, 0xfa4a, 0x452d, {0x9c, 0xdd, 0x5d, 0xb3, 0x51, 0x05, 0xe7, 0xeb}};

// Resolves the interactive logged-in user's profile root (e.g. C:\Users\Alice) even when the
// helper worker runs as NT AUTHORITY\SYSTEM via OrbisDesktopService!
std::wstring resolveInteractiveUserProfileDir() {
    HWND shellWnd = GetShellWindow();
    DWORD shellPid = 0;
    if (shellWnd && GetWindowThreadProcessId(shellWnd, &shellPid) && shellPid != 0) {
        HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, shellPid);
        if (hProc) {
            HANDLE hTok = nullptr;
            if (OpenProcessToken(hProc, TOKEN_QUERY, &hTok) && hTok) {
                if (HMODULE uenv = LoadLibraryW(L"userenv.dll")) {
                    using GetProfFn = BOOL(WINAPI*)(HANDLE, LPWSTR, LPDWORD);
                    if (auto fn = reinterpret_cast<GetProfFn>(
                            reinterpret_cast<void*>(GetProcAddress(uenv, "GetUserProfileDirectoryW")))) {
                        wchar_t buf[MAX_PATH]{};
                        DWORD len = MAX_PATH;
                        if (fn(hTok, buf, &len) && buf[0] != L'\0') {
                            CloseHandle(hTok);
                            CloseHandle(hProc);
                            FreeLibrary(uenv);
                            return std::wstring(buf);
                        }
                    }
                    FreeLibrary(uenv);
                }
                CloseHandle(hTok);
            }
            CloseHandle(hProc);
        }
    }
    wchar_t envBuf[MAX_PATH]{};
    if (GetEnvironmentVariableW(L"USERPROFILE", envBuf, MAX_PATH) > 0 && envBuf[0] != L'\0') {
        return std::wstring(envBuf);
    }
    return {};
}

std::string encodeGdipBitmapToBase64(Gdiplus::Bitmap& bmp, bool asPng, ULONG jpegQuality = 72) {
    IStream* stream = nullptr;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) || !stream) {
        return {};
    }
    Gdiplus::Status st = Gdiplus::GenericError;
    if (asPng) {
        st = bmp.Save(stream, &kClsidPngEncoder, nullptr);
    } else {
        Gdiplus::EncoderParameters eps{};
        eps.Count = 1;
        eps.Parameter[0].Guid = kEncoderQualityGuid;
        eps.Parameter[0].Type = Gdiplus::EncoderParameterValueTypeLong;
        eps.Parameter[0].NumberOfValues = 1;
        ULONG q = jpegQuality;
        eps.Parameter[0].Value = &q;
        st = bmp.Save(stream, &kClsidJpegEncoder, &eps);
    }
    std::string b64;
    if (st == Gdiplus::Ok) {
        HGLOBAL hg = nullptr;
        if (SUCCEEDED(GetHGlobalFromStream(stream, &hg)) && hg) {
            const SIZE_T sz = GlobalSize(hg);
            if (sz > 0 && sz <= 190000) {
                if (const auto* ptr = static_cast<const uint8_t*>(GlobalLock(hg))) {
                    b64 = stageBase64Encode(ptr, sz);
                    GlobalUnlock(hg);
                }
            }
        }
    }
    stream->Release();
    return b64;
}

// Thread-safe LRU cache for 96x96 transparent PNG app icons keyed by normalized path
std::string extractCachedIconPngBase64(const std::wstring& filePath) {
    if (filePath.empty()) return {};
    const std::string key = stageToLowerAscii(stageWideToUtf8(filePath));

    static std::mutex sIconMu;
    static std::unordered_map<std::string, std::string> sIconCache;
    {
        std::lock_guard<std::mutex> lock(sIconMu);
        if (auto it = sIconCache.find(key); it != sIconCache.end()) {
            return it->second;
        }
    }

    std::string pngB64;

    // Preferred high-DPI alpha-preserving path: IShellItemImageFactory (96x96 SIIGBF_ICONONLY)
    using CreateItemFn = HRESULT(WINAPI*)(PCWSTR, IBindCtx*, REFIID, void**);
    static const CreateItemFn sCreateItem = []() -> CreateItemFn {
        HMODULE sh = LoadLibraryW(L"shell32.dll");
        return sh ? reinterpret_cast<CreateItemFn>(
                        reinterpret_cast<void*>(GetProcAddress(sh, "SHCreateItemFromParsingName")))
                  : nullptr;
    }();

    // IID_IShellItemImageFactory: {bcc18b79-ba16-442f-80c4-8a59c30c463b}
    static const GUID kIidShellItemImageFactory = {
        0xbcc18b79, 0xba16, 0x442f, {0x80, 0xc4, 0x8a, 0x59, 0xc3, 0x0c, 0x46, 0x3b}};

    HBITMAP hBmp = nullptr;
    if (sCreateItem) {
        IShellItemImageFactory* factory = nullptr;
        if (SUCCEEDED(sCreateItem(filePath.c_str(), nullptr, kIidShellItemImageFactory, reinterpret_cast<void**>(&factory))) &&
            factory) {
            SIZE sz{96, 96};
            if (FAILED(factory->GetImage(sz, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK, &hBmp))) {
                hBmp = nullptr;
            }
            factory->Release();
        }
    }

    if (hBmp) {
        BITMAP bm{};
        if (GetObjectW(hBmp, sizeof(bm), &bm) == sizeof(bm) && bm.bmWidth > 0 && bm.bmHeight > 0) {
            BITMAPINFO bmi{};
            bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
            bmi.bmiHeader.biWidth = bm.bmWidth;
            bmi.bmiHeader.biHeight = -bm.bmHeight; // top-down
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;
            std::vector<uint8_t> pixels(static_cast<size_t>(bm.bmWidth) * static_cast<size_t>(bm.bmHeight) * 4);
            HDC screenDc = GetDC(nullptr);
            if (GetDIBits(screenDc, hBmp, 0, static_cast<UINT>(bm.bmHeight), pixels.data(), &bmi, DIB_RGB_COLORS)) {
                Gdiplus::Bitmap srcBmp(
                    bm.bmWidth,
                    bm.bmHeight,
                    bm.bmWidth * 4,
                    PixelFormat32bppARGB,
                    pixels.data());
                if (bm.bmWidth == 96 && bm.bmHeight == 96) {
                    pngB64 = encodeGdipBitmapToBase64(srcBmp, true);
                } else {
                    Gdiplus::Bitmap scaled(96, 96, PixelFormat32bppARGB);
                    Gdiplus::Graphics g(&scaled);
                    g.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
                    g.Clear(Gdiplus::Color(0, 0, 0, 0));
                    g.DrawImage(&srcBmp, 0, 0, 96, 96);
                    pngB64 = encodeGdipBitmapToBase64(scaled, true);
                }
            }
            if (screenDc) ReleaseDC(nullptr, screenDc);
        }
        DeleteObject(hBmp);
    }

    if (pngB64.empty()) {
        SHFILEINFOW sfi{};
        if (SHGetFileInfoW(filePath.c_str(), 0, &sfi, sizeof(sfi), SHGFI_ICON | SHGFI_LARGEICON) && sfi.hIcon) {
            Gdiplus::Bitmap iconBmp(sfi.hIcon);
            Gdiplus::Bitmap scaled(96, 96, PixelFormat32bppARGB);
            Gdiplus::Graphics g(&scaled);
            g.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
            g.Clear(Gdiplus::Color(0, 0, 0, 0));
            g.DrawImage(&iconBmp, 0, 0, 96, 96);
            pngB64 = encodeGdipBitmapToBase64(scaled, true);
            DestroyIcon(sfi.hIcon);
        }
    }

    if (!pngB64.empty()) {
        std::lock_guard<std::mutex> lock(sIconMu);
        if (sIconCache.size() > 256) sIconCache.clear();
        sIconCache[key] = pngB64;
    }
    return pngB64;
}

std::string captureWindowThumbnailJpegBase64(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd) || IsIconic(hwnd)) return {};
    RECT rc{};
    if (!GetWindowRect(hwnd, &rc)) return {};
    const int srcW = rc.right - rc.left;
    const int srcH = rc.bottom - rc.top;
    if (srcW < 32 || srcH < 32) return {};

    // Crop out Windows 10/11 invisible DWM resize borders so thumbnails sit 100% flush in rounded cards.
    int cropX = 0;
    int cropY = 0;
    int cropW = srcW;
    int cropH = srcH;
    RECT ext{};
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &ext, sizeof(ext))) &&
        ext.right > ext.left && ext.bottom > ext.top) {
        const int candX = std::clamp(static_cast<int>(ext.left - rc.left), 0, srcW - 1);
        const int candY = std::clamp(static_cast<int>(ext.top - rc.top), 0, srcH - 1);
        const int candW = std::clamp(static_cast<int>(ext.right - ext.left), 0, srcW - candX);
        const int candH = std::clamp(static_cast<int>(ext.bottom - ext.top), 0, srcH - candY);
        if (candW >= 32 && candH >= 32) {
            cropX = candX;
            cropY = candY;
            cropW = candW;
            cropH = candH;
        }
    }

    constexpr int kMaxThumbEdge = 360;
    const double ratio = std::min(
        1.0,
        static_cast<double>(kMaxThumbEdge) / static_cast<double>(std::max(cropW, cropH)));
    const int dstW = std::max(16, static_cast<int>(std::lround(cropW * ratio)));
    const int dstH = std::max(16, static_cast<int>(std::lround(cropH * ratio)));

    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return {};
    HDC srcDc = CreateCompatibleDC(screenDc);
    HBITMAP srcBmp = CreateCompatibleBitmap(screenDc, srcW, srcH);
    std::string outB64;

    if (srcDc && srcBmp) {
        HGDIOBJ oldObj = SelectObject(srcDc, srcBmp);
        BOOL ok = PrintWindow(hwnd, srcDc, PW_RENDERFULLCONTENT);
        if (!ok) ok = PrintWindow(hwnd, srcDc, 0);
        if (ok) {
            Gdiplus::Bitmap fullBmp(srcBmp, nullptr);
            Gdiplus::Bitmap thumb(dstW, dstH, PixelFormat24bppRGB);
            Gdiplus::Graphics g(&thumb);
            g.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBilinear);
            g.DrawImage(&fullBmp, Gdiplus::Rect(0, 0, dstW, dstH), cropX, cropY, cropW, cropH, Gdiplus::UnitPixel);
            outB64 = encodeGdipBitmapToBase64(thumb, false, 72);
        }
        SelectObject(srcDc, oldObj);
    }
    if (srcBmp) DeleteObject(srcBmp);
    if (srcDc) DeleteDC(srcDc);
    ReleaseDC(nullptr, screenDc);
    return outB64;
}

std::string cleanStemName(const std::string& pathOrName) {
    const size_t slash = pathOrName.find_last_of("\\/");
    std::string base = (slash != std::string::npos) ? pathOrName.substr(slash + 1) : pathOrName;
    const size_t dot = base.find_last_of('.');
    if (dot != std::string::npos && dot > 0) {
        const std::string ext = stageToLowerAscii(base.substr(dot));
        if (ext == ".exe" || ext == ".lnk" || ext == ".url") {
            base = base.substr(0, dot);
        }
    }
    return base;
}

struct ShortcutEntry {
    std::wstring lnkPath;
    std::string displayName;
    std::wstring resolvedTarget;
    int dockIndex = -1;
};

void replacePrefixCaseInsensitive(std::wstring& str, const std::wstring& prefix, const std::wstring& replacement) {
    if (prefix.empty() || str.size() < prefix.size()) return;
    if (_wcsnicmp(str.c_str(), prefix.c_str(), prefix.size()) == 0) {
        str = replacement + str.substr(prefix.size());
    }
}

std::wstring rewriteSystemProfileToInteractiveUser(std::wstring raw, const std::wstring& userProfile) {
    if (raw.empty() || userProfile.empty()) return raw;
    replacePrefixCaseInsensitive(raw, L"%LOCALAPPDATA%", userProfile + L"\\AppData\\Local");
    replacePrefixCaseInsensitive(raw, L"%APPDATA%", userProfile + L"\\AppData\\Roaming");
    replacePrefixCaseInsensitive(raw, L"%USERPROFILE%", userProfile);

    wchar_t sysDir[MAX_PATH]{};
    if (GetSystemDirectoryW(sysDir, MAX_PATH) > 0) {
        const std::wstring sysProf = std::wstring(sysDir) + L"\\config\\systemprofile";
        replacePrefixCaseInsensitive(raw, sysProf, userProfile);
    }
    wchar_t winDir[MAX_PATH]{};
    if (GetWindowsDirectoryW(winDir, MAX_PATH) > 0) {
        const std::wstring sysProf64 = std::wstring(winDir) + L"\\System32\\config\\systemprofile";
        const std::wstring sysProf32 = std::wstring(winDir) + L"\\SysWOW64\\config\\systemprofile";
        replacePrefixCaseInsensitive(raw, sysProf64, userProfile);
        replacePrefixCaseInsensitive(raw, sysProf32, userProfile);
    }
    return raw;
}

bool isNonAppShortcutLabel(const std::string& dispName) {
    const std::string l = stageToLowerAscii(dispName);
    if (l.empty()) return true;
    if (l == "orbis host" || l == "orbishost" || l == "tailscale" || l == "run") return true;
    if (l.find("uninstall") != std::string::npos || dispName.find("卸载") != std::string::npos) return true;
    if (l.rfind("documentation", 0) == 0 || l.rfind("sample ", 0) == 0 || l.rfind("tools for ", 0) == 0) return true;
    if (l.rfind("report a problem", 0) == 0) return true;
    if (l.find("release notes") != std::string::npos ||
        l.find("manuals") != std::string::npos ||
        l.find("revision history") != std::string::npos ||
        l.find(" example scripts") != std::string::npos ||
        (l.size() >= 4 && l.substr(l.size() - 4) == " faq")) {
        return true;
    }
    return false;
}

bool resolveShortcutTargetPath(
    const std::wstring& lnkPath,
    const std::string& dispName,
    bool isPinnedDock,
    const std::wstring& userProfile,
    std::wstring& outResolvedTarget) {
    outResolvedTarget.clear();
    const std::string lowerDisp = stageToLowerAscii(dispName);
    if (lowerDisp == "file explorer" || dispName == "文件资源管理器") {
        wchar_t winDir[MAX_PATH]{};
        if (GetWindowsDirectoryW(winDir, MAX_PATH) > 0) {
            outResolvedTarget = std::wstring(winDir) + L"\\explorer.exe";
            return true;
        }
    }

    IShellLinkW* psl = nullptr;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, reinterpret_cast<void**>(&psl))) || !psl) {
        return true;
    }
    std::wstring target;
    std::wstring args;
    IPersistFile* ppf = nullptr;
    if (SUCCEEDED(psl->QueryInterface(IID_IPersistFile, reinterpret_cast<void**>(&ppf))) && ppf) {
        if (SUCCEEDED(ppf->Load(lnkPath.c_str(), STGM_READ))) {
            wchar_t pathBuf[MAX_PATH]{};
            if (SUCCEEDED(psl->GetPath(pathBuf, MAX_PATH, nullptr, SLGP_RAWPATH)) && pathBuf[0] != L'\0') {
                std::wstring pre = rewriteSystemProfileToInteractiveUser(pathBuf, userProfile);
                wchar_t expanded[MAX_PATH]{};
                if (ExpandEnvironmentStringsW(pre.c_str(), expanded, MAX_PATH) > 0 && expanded[0] != L'\0') {
                    target = rewriteSystemProfileToInteractiveUser(expanded, userProfile);
                } else {
                    target = std::move(pre);
                }
            }
            wchar_t argBuf[MAX_PATH]{};
            if (SUCCEEDED(psl->GetArguments(argBuf, MAX_PATH)) && argBuf[0] != L'\0') {
                args = argBuf;
                while (!args.empty() && (args.front() == L' ' || args.front() == L'\t')) args.erase(args.begin());
            }
        }
        ppf->Release();
    }
    psl->Release();

    if (target.empty()) {
        // UWP / Shell IDList shortcut without filesystem path: allow if pinned or standard name
        return true;
    }

    const DWORD attrs = GetFileAttributesW(target.c_str());
    if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        return false; // Folder shortcut (e.g. "Inno Setup Example Scripts")
    }

    const std::string targetUtf8 = stageWideToUtf8(target);
    const size_t dot = targetUtf8.find_last_of('.');
    const std::string ext = (dot != std::string::npos) ? stageToLowerAscii(targetUtf8.substr(dot)) : "";
    if (ext == ".url" || ext == ".chm" || ext == ".htm" || ext == ".html" ||
        ext == ".txt" || ext == ".pdf" || ext == ".md" || ext == ".msc") {
        return false;
    }

    const std::string stem = stageToLowerAscii(cleanStemName(targetUtf8));
    if (stem == "orbishost" || stem == "orbis-desktop-helper" || stem == "tailscale-ipn" ||
        stem == "hh" || stem == "msiexec" || stem == "mmc") {
        return false;
    }

    // Never let wrapper shortcuts with arguments (e.g. "Windows Software Development Kit.lnk" -> "explorer.exe <dir>")
    // claim the canonical `explorer.exe` / `cmd.exe` / `powershell.exe` executable key!
    if (!args.empty() &&
        (stem == "explorer" || stem == "cmd" || stem == "powershell" || stem == "pwsh" || stem == "rundll32")) {
        if (!isPinnedDock && stem == "explorer") {
            return false;
        }
        outResolvedTarget.clear(); // Launch via .lnk so its arguments stay intact without hijacking canonical exe
        return true;
    }

    outResolvedTarget = std::move(target);
    return true;
}

void collectShortcutsInDir(
    const std::wstring& dir,
    bool isPinnedDock,
    int maxDepth,
    const std::wstring& userProfile,
    std::vector<ShortcutEntry>& out) {
    if (dir.empty() || maxDepth < 0 || out.size() >= 140) return;
    WIN32_FIND_DATAW fd{};
    HANDLE hFind = FindFirstFileW((dir + L"\\*").c_str(), &fd);
    if (hFind == INVALID_HANDLE_VALUE) return;

    int dockCounter = 0;
    do {
        if (std::wcscmp(fd.cFileName, L".") == 0 || std::wcscmp(fd.cFileName, L"..") == 0) continue;
        const std::wstring full = dir + L"\\" + fd.cFileName;
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            if (!isPinnedDock && maxDepth > 0) {
                collectShortcutsInDir(full, false, maxDepth - 1, userProfile, out);
            }
            continue;
        }
        const std::wstring fname(fd.cFileName);
        if (fname.size() < 5) continue;
        const std::wstring ext = fname.substr(fname.size() - 4);
        if (_wcsicmp(ext.c_str(), L".lnk") != 0) continue;

        const std::string dispName = cleanStemName(stageWideToUtf8(fname));
        if (!isPinnedDock && isNonAppShortcutLabel(dispName)) {
            continue;
        }

        std::wstring resolved;
        if (!resolveShortcutTargetPath(full, dispName, isPinnedDock, userProfile, resolved)) {
            continue;
        }

        ShortcutEntry entry{};
        entry.lnkPath = full;
        entry.displayName = dispName;
        entry.resolvedTarget = std::move(resolved);
        entry.dockIndex = isPinnedDock ? dockCounter++ : -1;
        out.push_back(std::move(entry));
        if (out.size() >= 140) break;
    } while (FindNextFileW(hFind, &fd));

    FindClose(hFind);
}

bool matchesLauncherQuery(
    const std::string& lowerQuery,
    const std::string& title,
    const std::string& appName,
    const std::string& pyFull,
    const std::string& pyInit) {
    if (lowerQuery.empty()) return true;
    if (stageToLowerAscii(title).find(lowerQuery) != std::string::npos) return true;
    if (stageToLowerAscii(appName).find(lowerQuery) != std::string::npos) return true;
    if (!pyFull.empty() && pyFull.find(lowerQuery) != std::string::npos) return true;
    if (!pyInit.empty() && pyInit.find(lowerQuery) != std::string::npos) return true;
    return false;
}

std::string normalizeWinPathSeparatorsLower(std::string s) {
    s = stageToLowerAscii(std::move(s));
    for (char& ch : s) {
        if (ch == '/') ch = '\\';
    }
    return s;
}

std::string selfHelperInstallDirLower() {
    static const std::string sDir = []() -> std::string {
        wchar_t buf[1024]{};
        const DWORD len = GetModuleFileNameW(nullptr, buf, 1023);
        if (len == 0) return {};
        std::string full = normalizeWinPathSeparatorsLower(stageWideToUtf8(std::wstring(buf, len)));
        const size_t slash = full.find_last_of('\\');
        return (slash != std::string::npos) ? full.substr(0, slash + 1) : std::string{};
    }();
    return sDir;
}

std::string windowsRootDirLower() {
    static const std::string sWinDir = []() -> std::string {
        wchar_t winDir[MAX_PATH]{};
        const UINT len = GetWindowsDirectoryW(winDir, MAX_PATH);
        if (len == 0) return "c:\\windows\\";
        std::string d = normalizeWinPathSeparatorsLower(stageWideToUtf8(std::wstring(winDir, len)));
        if (!d.empty() && d.back() != '\\') d.push_back('\\');
        return d;
    }();
    return sWinDir;
}

std::string parentDirectoryLower(const std::string& normLowerPath) {
    const size_t slash = normLowerPath.find_last_of('\\');
    return (slash != std::string::npos) ? normLowerPath.substr(0, slash + 1) : std::string{};
}

bool isBackgroundNoiseWindowClass(const wchar_t* clsName) {
    if (!clsName || clsName[0] == L'\0') return true;
    if (_wcsicmp(clsName, L"IME") == 0 ||
        _wcsicmp(clsName, L"MSCTFIME UI") == 0 ||
        _wcsicmp(clsName, L"Default IME") == 0 ||
        _wcsicmp(clsName, L"GDI+ Hook Window Class") == 0 ||
        _wcsicmp(clsName, L"crashpad_SessionEndWatcher") == 0 ||
        _wcsicmp(clsName, L"Base_PowerMessageWindow") == 0 ||
        _wcsicmp(clsName, L"PowerNotificationWindow") == 0 ||
        _wcsicmp(clsName, L"tooltips_class32") == 0 ||
        _wcsicmp(clsName, L"SysShadow") == 0 ||
        _wcsicmp(clsName, L"DummyDWMListenerWindow") == 0 ||
        _wcsicmp(clsName, L"Chrome_WidgetWin_0") == 0 ||
        _wcsicmp(clsName, L"Static") == 0 ||
        _wcsicmp(clsName, L"WorkerW") == 0 ||
        _wcsicmp(clsName, L"Progman") == 0 ||
        _wcsicmp(clsName, L"Shell_TrayWnd") == 0 ||
        _wcsicmp(clsName, L"Shell_SecondaryTrayWnd") == 0 ||
        _wcsicmp(clsName, L"ApplicationFrameWindow") == 0 ||
        _wcsicmp(clsName, L"Windows.UI.Core.CoreWindow") == 0 ||
        _wcsicmp(clsName, L"OrbisStagePrivacyCurtainWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStageMirrorHudWnd") == 0) {
        return true;
    }
    return _wcsnicmp(clsName, L"BroadcastListenerWindow", 23) == 0 ||
        _wcsnicmp(clsName, L"NvContainerWindowClass", 22) == 0 ||
        _wcsnicmp(clsName, L".NET-BroadcastEventWindow", 25) == 0 ||
        _wcsnicmp(clsName, L"ATL:", 4) == 0;
}

bool isExplicitTraySinkWindowClass(const wchar_t* clsName) {
    if (!clsName || clsName[0] == L'\0') return false;
    const std::string lower = stageToLowerAscii(stageWideToUtf8(clsName));
    return lower.find("tray_icon") != std::string::npos ||
        lower.find("trayicon") != std::string::npos ||
        lower.find("notifyicon") != std::string::npos ||
        lower.find("statustray") != std::string::npos ||
        lower.find("systray") != std::string::npos;
}

bool isUnindexedBackgroundSystemOrHelperExe(
    const std::string& lowerPath,
    const std::string& lowerStem) {
    if (lowerPath.empty() || lowerStem.empty()) return true;
    const std::string& winRoot = windowsRootDirLower();
    if (!winRoot.empty() && lowerPath.rfind(winRoot, 0) == 0) {
        return true;
    }
    const std::string& selfDir = selfHelperInstallDirLower();
    if (!selfDir.empty() && lowerPath.rfind(selfDir, 0) == 0) {
        return true;
    }
    if (lowerPath.find("\\microsoft\\edgewebview\\") != std::string::npos ||
        lowerPath.find("\\nvidia corporation\\nvcontainer\\") != std::string::npos ||
        lowerPath.find("\\windowsapps\\microsoft.") != std::string::npos ||
        lowerPath.find("\\windowsapps\\microsoftwindows.") != std::string::npos) {
        return true;
    }
    if (lowerStem == "crashpad_handler" ||
        lowerStem.find("crashpad") != std::string::npos ||
        lowerStem.find("crashhandler") != std::string::npos ||
        lowerStem.find("licensing.client") != std::string::npos ||
        lowerStem == "orbis-kvm" ||
        lowerStem == "gemini-approve" ||
        lowerStem == "gemini-approvew" ||
        lowerStem == "adb" ||
        lowerStem == "node" ||
        lowerStem == "codex") {
        return true;
    }
    return false;
}

} // namespace

uint32_t resolveInteractiveUserSessionIdWin() {
    HWND shellWnd = GetShellWindow();
    DWORD shellPid = 0;
    DWORD sessId = 0;
    if (shellWnd && GetWindowThreadProcessId(shellWnd, &shellPid) && shellPid != 0) {
        if (ProcessIdToSessionId(shellPid, &sessId)) {
            return sessId;
        }
    }
    const DWORD consoleSess = WTSGetActiveConsoleSessionId();
    if (consoleSess != 0xFFFFFFFF) {
        return consoleSess;
    }
    if (ProcessIdToSessionId(GetCurrentProcessId(), &sessId)) {
        return sessId;
    }
    return 1;
}

bool isProtectedFromStageQuitWin(
    uint32_t pid,
    const std::string& exePath,
    const std::string& appName) {
    if (pid > 0 && (pid <= 4 || pid == GetCurrentProcessId())) {
        return true;
    }
    const std::string lowerPath = normalizeWinPathSeparatorsLower(exePath);
    const std::string lowerStem = stageToLowerAscii(
        !appName.empty() ? cleanStemName(appName) : cleanStemName(exePath));

    // Allow `--self-test-stage` temporary hung-tray dummy process even when spawned from self dir / temp
    if (lowerStem.rfind("orbis-stage-hung-dummy", 0) == 0) {
        return false;
    }

    const std::string& selfDir = selfHelperInstallDirLower();
    if (!selfDir.empty() && !lowerPath.empty() && lowerPath.rfind(selfDir, 0) == 0) {
        return true;
    }
    static const std::set<std::string> kProtectedStems = {
        "orbishost",
        "orbis host",
        "orbis-desktop-helper",
        "tailscale",
        "tailscale-ipn",
        "tailscaled",
        "explorer",
        "file explorer",
        "applicationframehost",
        "dwm",
        "csrss",
        "winlogon",
        "wininit",
        "lsass",
        "services",
        "smss",
        "svchost",
        "sihost",
        "taskhostw",
        "shellhost",
        "shellexperiencehost",
        "startmenuexperiencehost",
        "searchhost",
        "textinputhost",
        "runtimebroker",
        "backgroundtaskhost",
        "securityhealthsystray",
        "smartscreen",
        "ctfmon",
        "conhost",
        "dllhost",
        "fontdrvhost",
        "audiodg",
        "spoolsv",
        "msiexec",
        "wmiprvse",
    };
    if (!lowerStem.empty() && kProtectedStems.find(lowerStem) != kProtectedStems.end()) {
        return true;
    }
    const std::string& winRoot = windowsRootDirLower();
    if (!winRoot.empty() && !lowerPath.empty() && lowerPath.rfind(winRoot + "systemapps\\", 0) == 0) {
        return true;
    }
    return false;
}

bool extractProcessAppNameAndPath(uint32_t pid, std::string& outAppName, std::string& outExePath) {
    outAppName.clear();
    outExePath.clear();
    if (pid == 0) return false;
    HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!hProc) return false;
    wchar_t buf[1024]{};
    DWORD len = 1023;
    if (QueryFullProcessImageNameW(hProc, 0, buf, &len) && len > 0) {
        outExePath = stageWideToUtf8(std::wstring(buf, len));
        outAppName = cleanStemName(outExePath);
    }
    CloseHandle(hProc);
    return !outAppName.empty();
}

bool resolveEffectiveWindowProcess(HWND hwnd, uint32_t& outPid, std::string& outAppName, std::string& outExePath) {
    outPid = 0;
    outAppName.clear();
    outExePath.clear();
    if (!hwnd || !IsWindow(hwnd)) return false;

    DWORD topPid = 0;
    GetWindowThreadProcessId(hwnd, &topPid);
    outPid = topPid;

    wchar_t clsName[128]{};
    GetClassNameW(hwnd, clsName, 127);
    if (_wcsicmp(clsName, L"ApplicationFrameWindow") == 0) {
        HWND core = FindWindowExW(hwnd, nullptr, L"Windows.UI.Core.CoreWindow", nullptr);
        DWORD childPid = 0;
        if (core) {
            GetWindowThreadProcessId(core, &childPid);
        }
        if (childPid == 0 || childPid == topPid) {
            struct ChildCtx {
                DWORD framePid;
                DWORD foundPid = 0;
            } cctx{topPid, 0};
            EnumChildWindows(
                hwnd,
                [](HWND ch, LPARAM lp) -> BOOL {
                    auto* c = reinterpret_cast<ChildCtx*>(lp);
                    DWORD p = 0;
                    GetWindowThreadProcessId(ch, &p);
                    if (p != 0 && p != c->framePid) {
                        c->foundPid = p;
                        return FALSE;
                    }
                    return TRUE;
                },
                reinterpret_cast<LPARAM>(&cctx));
            if (cctx.foundPid != 0) childPid = cctx.foundPid;
        }
        if (childPid != 0 && childPid != topPid) {
            outPid = childPid;
        }
    }

    extractProcessAppNameAndPath(outPid, outAppName, outExePath);
    if (_wcsicmp(clsName, L"ApplicationFrameWindow") == 0 &&
        (outAppName.empty() || stageToLowerAscii(outAppName) == "applicationframehost")) {
        wchar_t titleBuf[256]{};
        const int tLen = GetWindowTextW(hwnd, titleBuf, 255);
        if (tLen > 0) {
            outAppName = stageWideToUtf8(std::wstring(titleBuf, tLen));
        }
    }
    return outPid != 0;
}

HWND parseStageHwnd(const std::string& windowId) {
    if (windowId.empty()) return nullptr;
    uintptr_t val = 0;
    if (windowId.rfind("0x", 0) == 0 || windowId.rfind("0X", 0) == 0) {
        val = static_cast<uintptr_t>(std::strtoull(windowId.c_str() + 2, nullptr, 16));
    } else {
        val = static_cast<uintptr_t>(std::strtoull(windowId.c_str(), nullptr, 10));
    }
    if (val == 0) return nullptr;
    HWND hwnd = reinterpret_cast<HWND>(val);
    return IsWindow(hwnd) ? hwnd : nullptr;
}

std::string formatStageHwnd(HWND hwnd) {
    return hwnd ? std::to_string(reinterpret_cast<uintptr_t>(hwnd)) : "";
}

StageRect getWindowRawRectPhys(HWND hwnd) {
    RECT rc{};
    if (!hwnd || !GetWindowRect(hwnd, &rc)) return {};
    return StageRect{rc.left, rc.top, std::max<int>(0, rc.right - rc.left), std::max<int>(0, rc.bottom - rc.top)};
}

StageRect getWindowVisibleBoundsPhys(HWND hwnd) {
    if (!hwnd) return {};
    RECT ext{};
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &ext, sizeof(ext))) &&
        ext.right > ext.left && ext.bottom > ext.top) {
        return StageRect{ext.left, ext.top, ext.right - ext.left, ext.bottom - ext.top};
    }
    return getWindowRawRectPhys(hwnd);
}

bool isStandardStageCandidateWindow(HWND hwnd, bool allowMinimized) {
    if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return false;

    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked != 0) {
        return false;
    }

    wchar_t clsName[128]{};
    GetClassNameW(hwnd, clsName, 127);
    if (_wcsicmp(clsName, L"Progman") == 0 ||
        _wcsicmp(clsName, L"WorkerW") == 0 ||
        _wcsicmp(clsName, L"Shell_TrayWnd") == 0 ||
        _wcsicmp(clsName, L"Shell_SecondaryTrayWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStagePrivacyCurtainWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStageMirrorHudWnd") == 0 ||
        _wcsicmp(clsName, L"Windows.UI.Core.CoreWindow") == 0 ||
        _wcsicmp(clsName, L"Chrome_WidgetWin_0") == 0) {
        return false;
    }

    if (_wcsicmp(clsName, L"ApplicationFrameWindow") == 0) {
        // Filter empty suspended UWP frame hosts that have no hosted CoreWindow / child content
        if (GetWindow(hwnd, GW_CHILD) == nullptr || GetWindowTextLengthW(hwnd) == 0) {
            return false;
        }
    }

    const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TOOLWINDOW) != 0 && (exStyle & WS_EX_APPWINDOW) == 0) return false;
    if ((exStyle & WS_EX_NOACTIVATE) != 0 && (exStyle & WS_EX_APPWINDOW) == 0) return false;
    if (GetWindow(hwnd, GW_OWNER) != nullptr && (exStyle & WS_EX_APPWINDOW) == 0) return false;

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0 || (pid == GetCurrentProcessId() && _wcsicmp(clsName, L"OrbisStageWinSelfTestClass") != 0)) return false;

    const bool iconic = IsIconic(hwnd) != FALSE;
    if (iconic) return allowMinimized;

    const StageRect rc = getWindowRawRectPhys(hwnd);
    return rc.width >= 64 && rc.height >= 48;
}

bool isStageModalOrOwnedDialogWindow(
    HWND hwnd,
    HWND primaryHwnd,
    uint32_t primaryPid,
    HWND secondaryHwnd,
    uint32_t secondaryPid) {
    if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
    if (hwnd == primaryHwnd || hwnd == secondaryHwnd) return false;

    const LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    if ((style & WS_CHILD) != 0) return false;

    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked != 0) {
        return false;
    }

    wchar_t clsName[128]{};
    GetClassNameW(hwnd, clsName, 127);
    if (_wcsicmp(clsName, L"#32768") == 0 || // Win32 popup menu
        _wcsicmp(clsName, L"#32769") == 0 ||
        _wcsicmp(clsName, L"#32771") == 0 ||
        _wcsicmp(clsName, L"#32772") == 0 ||
        _wcsicmp(clsName, L"Progman") == 0 ||
        _wcsicmp(clsName, L"WorkerW") == 0 ||
        _wcsicmp(clsName, L"Shell_TrayWnd") == 0 ||
        _wcsicmp(clsName, L"Shell_SecondaryTrayWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStagePrivacyCurtainWnd") == 0 ||
        _wcsicmp(clsName, L"OrbisStageMirrorHudWnd") == 0 ||
        _wcsicmp(clsName, L"Windows.UI.Core.CoreWindow") == 0 ||
        _wcsicmp(clsName, L"Chrome_WidgetWin_0") == 0 ||
        _wcsicmp(clsName, L"ComboLBox") == 0 ||
        _wcsicmp(clsName, L"Auto-Suggest Dropdown") == 0 ||
        _wcsicmp(clsName, L"tooltips_class32") == 0 ||
        _wcsicmp(clsName, L"SysShadow") == 0 ||
        _wcsicmp(clsName, L"IME") == 0 ||
        _wcsicmp(clsName, L"MSCTFIME UI") == 0 ||
        _wcsicmp(clsName, L"Xaml_WindowedPopupClass") == 0 ||
        _wcsicmp(clsName, L"PopupHost") == 0 ||
        std::wcsstr(clsName, L"DropDown") != nullptr ||
        std::wcsstr(clsName, L"Tooltip") != nullptr) {
        return false;
    }

    const bool isCommonDialog = (_wcsicmp(clsName, L"#32770") == 0);
    const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_NOACTIVATE) != 0) return false;
    if ((exStyle & WS_EX_TRANSPARENT) != 0) return false;
    if ((exStyle & WS_EX_TOOLWINDOW) != 0 && (exStyle & WS_EX_APPWINDOW) == 0 && !isCommonDialog) {
        return false;
    }

    const StageRect rc = getWindowRawRectPhys(hwnd);
    if (rc.width < 160 || rc.height < 96) return false;

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) return false;
    if (pid == GetCurrentProcessId() &&
        _wcsicmp(clsName, L"OrbisStageWinSelfTestClass") != 0 &&
        !isCommonDialog) {
        return false;
    }

    HWND owner = GetWindow(hwnd, GW_OWNER);
    HWND rootOwner = GetAncestor(hwnd, GA_ROOTOWNER);
    if (rootOwner == hwnd) rootOwner = nullptr;

    const bool ownedByStaged =
        (primaryHwnd && (owner == primaryHwnd || rootOwner == primaryHwnd)) ||
        (secondaryHwnd && (owner == secondaryHwnd || rootOwner == secondaryHwnd));
    const bool sameStagedPid =
        (primaryPid != 0 && pid == primaryPid) ||
        (secondaryPid != 0 && pid == secondaryPid);
    if (!ownedByStaged && !sameStagedPid) {
        return false;
    }

    const bool ownerDisabled =
        (primaryHwnd && IsWindow(primaryHwnd) && !IsWindowEnabled(primaryHwnd)) ||
        (secondaryHwnd && IsWindow(secondaryHwnd) && !IsWindowEnabled(secondaryHwnd));

    // Owned top-level activatable non-toolwindow popups (`ownedByStaged`, >= 160x96) include Electron/NTQQ,
    // WeChat, Feishu, WebView2, and Qt frameless modal/sub-windows (`frame: false` without WS_SYSMENU).
    // Menus, tooltips, dropdowns, and autocomplete popups carry WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE and are already excluded.
    return ownerDisabled || isCommonDialog || ownedByStaged;
}

StageLauncherListResult queryStageLauncherWin(
    const std::string& query,
    bool includeThumbnails,
    const std::vector<std::string>& knownIconAppIds) {
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    StageLauncherListResult out{};
    const std::string lowerQ = stageToLowerAscii(query);

    std::set<std::string> exactKnownIcons;
    for (const auto& id : knownIconAppIds) {
        if (!id.empty()) {
            exactKnownIcons.insert(id);
        }
    }

    HWND fgHwnd = GetForegroundWindow();
    const DWORD selfPid = GetCurrentProcessId();
    const uint32_t interactiveSess = resolveInteractiveUserSessionIdWin();

    // 0. Snapshot interactive-session processes (`< 0.6ms`) so apps that closed their windows to
    // the Windows System Tray or background (`windowCount == 0`) are accurately recognized and killable.
    struct SessionProcNode {
        uint32_t pid = 0;
        uint32_t parentPid = 0;
        std::string appName;
        std::string exePath;
        std::string lowerPath;
        std::string lowerStem;
        bool subHelperOfParent = false;
    };
    std::unordered_map<uint32_t, SessionProcNode> procByPid;
    HANDLE hSnap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (hSnap != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        if (Process32FirstW(hSnap, &pe)) {
            do {
                const uint32_t pid = pe.th32ProcessID;
                if (pid <= 4 || pid == selfPid) continue;
                DWORD sess = 0;
                if (!ProcessIdToSessionId(pid, &sess) || sess != interactiveSess) continue;

                std::string appName;
                std::string exePath;
                if (!extractProcessAppNameAndPath(pid, appName, exePath) || exePath.empty()) {
                    const std::string fallbackExe = stageWideToUtf8(pe.szExeFile);
                    appName = cleanStemName(fallbackExe);
                    exePath = fallbackExe;
                }
                if (isProtectedFromStageQuitWin(pid, exePath, appName)) {
                    continue;
                }
                SessionProcNode node{};
                node.pid = pid;
                node.parentPid = pe.th32ParentProcessID;
                node.appName = std::move(appName);
                node.exePath = std::move(exePath);
                node.lowerPath = normalizeWinPathSeparatorsLower(node.exePath);
                node.lowerStem = stageToLowerAscii(node.appName);
                procByPid[pid] = std::move(node);
            } while (Process32NextW(hSnap, &pe));
        }
        CloseHandle(hSnap);
    }

    // Collapse child sub-helpers (e.g. `QQEX.exe` / `crashpad_handler.exe` under `QQ.exe`,
    // `GeminiAppLauncher.exe` under `Gemini.exe`, `Unity.Licensing.Client.exe` under `Unity Hub.exe`)
    // into their parent root application directory so background lists never show duplicate helper processes.
    for (auto& [pid, node] : procByPid) {
        const std::string nodeDir = parentDirectoryLower(node.lowerPath);
        uint32_t curParent = node.parentPid;
        for (int depth = 0; depth < 6 && curParent > 4; ++depth) {
            auto pIt = procByPid.find(curParent);
            if (pIt == procByPid.end()) break;
            if (pIt->second.lowerPath == node.lowerPath) {
                node.subHelperOfParent = true;
                break;
            }
            const std::string ancDir = parentDirectoryLower(pIt->second.lowerPath);
            if (!ancDir.empty() && !nodeDir.empty() &&
                (nodeDir.rfind(ancDir, 0) == 0 || ancDir.rfind(nodeDir, 0) == 0)) {
                node.subHelperOfParent = true;
                break;
            }
            curParent = pIt->second.parentPid;
        }
    }

    struct BgHiddenGuiInfo {
        bool hasTraySink = false;
        bool hasHiddenAppWindow = false;
        std::string bestHiddenTitle;
    };

    struct EnumWinCtx {
        HWND fg;
        DWORD selfPid;
        const std::unordered_map<uint32_t, SessionProcNode>* procMap;
        std::vector<HWND> hwnds;
        std::unordered_map<uint32_t, BgHiddenGuiInfo> bgGuiByPid;
    } ectx{fgHwnd, selfPid, &procByPid, {}, {}};

    EnumWindows(
        [](HWND hwnd, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<EnumWinCtx*>(lp);
            if (IsWindowVisible(hwnd)) {
                if (c->hwnds.size() < 96 && isStandardStageCandidateWindow(hwnd, true)) {
                    c->hwnds.push_back(hwnd);
                }
                return TRUE;
            }

            DWORD pid = 0;
            GetWindowThreadProcessId(hwnd, &pid);
            if (pid <= 4 || pid == c->selfPid || c->procMap->find(pid) == c->procMap->end()) {
                return TRUE;
            }
            wchar_t clsName[128]{};
            GetClassNameW(hwnd, clsName, 127);
            if (isExplicitTraySinkWindowClass(clsName)) {
                c->bgGuiByPid[pid].hasTraySink = true;
                return TRUE;
            }
            if (isBackgroundNoiseWindowClass(clsName)) {
                return TRUE;
            }
            if ((GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_CHILD) != 0) {
                return TRUE;
            }
            if (GetWindow(hwnd, GW_OWNER) != nullptr) {
                return TRUE;
            }
            wchar_t titleBuf[256]{};
            const int tLen = GetWindowTextW(hwnd, titleBuf, 255);
            if (tLen <= 0) {
                return TRUE;
            }
            std::string title = stageWideToUtf8(std::wstring(titleBuf, tLen));
            const StageRect rc = getWindowRawRectPhys(hwnd);
            const bool knownAppClass =
                _wcsicmp(clsName, L"Chrome_WidgetWin_1") == 0 ||
                _wcsicmp(clsName, L"Tauri Window") == 0 ||
                _wcsicmp(clsName, L"Zed::Window") == 0 ||
                _wcsnicmp(clsName, L"Qt", 2) == 0 ||
                _wcsnicmp(clsName, L"OneDriveReactNative", 19) == 0;
            if (!knownAppClass && (rc.width < 120 || rc.height < 80)) {
                return TRUE;
            }
            auto& info = c->bgGuiByPid[pid];
            info.hasHiddenAppWindow = true;
            if (info.bestHiddenTitle.empty() && title.size() <= 48) {
                info.bestHiddenTitle = std::move(title);
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ectx));

    // Also inspect message-only tray callback windows (`HWND_MESSAGE` children) in `< 0.1ms`.
    for (HWND msgWnd = FindWindowExW(HWND_MESSAGE, nullptr, nullptr, nullptr);
         msgWnd != nullptr;
         msgWnd = FindWindowExW(HWND_MESSAGE, msgWnd, nullptr, nullptr)) {
        DWORD pid = 0;
        GetWindowThreadProcessId(msgWnd, &pid);
        if (pid <= 4 || pid == selfPid || procByPid.find(pid) == procByPid.end()) continue;
        wchar_t clsName[128]{};
        GetClassNameW(msgWnd, clsName, 127);
        if (isExplicitTraySinkWindowClass(clsName)) {
            ectx.bgGuiByPid[pid].hasTraySink = true;
        }
    }

    struct RunningAppAgg {
        std::string appId;
        std::string appName;
        std::wstring exeWide;
        uint32_t pid = 0;
        int windowCount = 0;
    };
    std::unordered_map<std::string, RunningAppAgg> runningByKey;

    int thumbCaptured = 0;
    for (HWND hwnd : ectx.hwnds) {
        uint32_t pid = 0;
        std::string appName;
        std::string exePath;
        resolveEffectiveWindowProcess(hwnd, pid, appName, exePath);
        if (stageToLowerAscii(appName) == "orbishost") {
            continue;
        }

        wchar_t titleBuf[512]{};
        const int tLen = GetWindowTextW(hwnd, titleBuf, 511);
        std::string title = tLen > 0 ? stageWideToUtf8(std::wstring(titleBuf, tLen)) : "";
        if (title.empty() && appName.empty()) continue;
        if (appName.empty()) appName = title;

        const std::string canonicalId = !exePath.empty() ? exePath : (appName + "#" + std::to_string(pid));
        const std::string lowerKey = normalizeWinPathSeparatorsLower(canonicalId);

        auto& agg = runningByKey[lowerKey];
        if (agg.appId.empty()) {
            agg.appId = canonicalId;
            agg.appName = appName;
            agg.exeWide = stageUtf8ToWide(exePath);
            agg.pid = pid;
        }
        agg.windowCount += 1;

        std::string pyFull, pyInit;
        computeStagePinyin(appName + " " + title, pyFull, pyInit);
        if (!matchesLauncherQuery(lowerQ, title, appName, pyFull, pyInit)) {
            continue;
        }

        StageLauncherWindowInfo w{};
        w.windowId = formatStageHwnd(hwnd);
        w.pid = pid;
        w.appName = appName;
        w.bundleId = canonicalId;
        w.title = title.empty() ? appName : title;
        w.isFocused = (hwnd == fgHwnd);
        w.isMinimized = (IsIconic(hwnd) != FALSE);
        w.bounds = getWindowVisibleBoundsPhys(hwnd);
        if (!w.bounds.valid()) {
            w.bounds = StageRect{0, 0, 800, 600};
        }

        HMONITOR hMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if (hMon) {
            MONITORINFOEXW mi{};
            mi.cbSize = sizeof(mi);
            if (GetMonitorInfoW(hMon, &mi)) {
                std::string dev = stageWideToUtf8(mi.szDevice);
                if (dev.rfind("\\\\.\\", 0) == 0) dev = dev.substr(4);
                w.displayId = dev;
            }
        }

        w.pinyinFull = pyFull;
        w.pinyinInitials = pyInit;

        if (!exePath.empty() &&
            exactKnownIcons.find(w.bundleId) == exactKnownIcons.end()) {
            w.iconPngBase64 = extractCachedIconPngBase64(agg.exeWide);
        }
        if (includeThumbnails && !w.isMinimized && thumbCaptured < 16) {
            w.thumbnailJpegBase64 = captureWindowThumbnailJpegBase64(hwnd);
            if (!w.thumbnailJpegBase64.empty()) ++thumbCaptured;
        }

        out.windows.push_back(std::move(w));
    }

    // Collect Taskbar Pinned apps (Dock equivalents) + Start Menu shortcuts
    const std::wstring userProfile = resolveInteractiveUserProfileDir();
    std::vector<ShortcutEntry> shortcuts;
    if (!userProfile.empty()) {
        const std::wstring pinnedDir =
            userProfile + L"\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar";
        collectShortcutsInDir(pinnedDir, true, 0, userProfile, shortcuts);
        const std::wstring userStartDir =
            userProfile + L"\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs";
        collectShortcutsInDir(userStartDir, false, 2, userProfile, shortcuts);
    }
    wchar_t commonPrograms[MAX_PATH]{};
    if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_COMMON_PROGRAMS, nullptr, 0, commonPrograms)) && commonPrograms[0] != L'\0') {
        collectShortcutsInDir(commonPrograms, false, 2, userProfile, shortcuts);
    }

    // Add built-in Windows 11 MSIX / System everyday apps (registered in shell:AppsFolder rather than Start Menu .lnk)
    if (!userProfile.empty()) {
        wchar_t sysDir[MAX_PATH]{};
        GetSystemDirectoryW(sysDir, MAX_PATH);
        wchar_t winDir[MAX_PATH]{};
        GetWindowsDirectoryW(winDir, MAX_PATH);
        struct BuiltInCandidate {
            std::string displayName;
            std::wstring launchTarget;
            std::wstring probeFile;
        };
        const std::vector<BuiltInCandidate> builtIns = {
            {"Windows Terminal", userProfile + L"\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe", userProfile + L"\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe"},
            {"Calculator", std::wstring(sysDir) + L"\\calc.exe", std::wstring(sysDir) + L"\\calc.exe"},
            {"Paint", userProfile + L"\\AppData\\Local\\Microsoft\\WindowsApps\\mspaint.exe", userProfile + L"\\AppData\\Local\\Microsoft\\WindowsApps\\mspaint.exe"},
            {"Settings", L"ms-settings:", std::wstring(winDir) + L"\\ImmersiveControlPanel\\SystemSettings.exe"},
        };
        for (const auto& bi : builtIns) {
            if (GetFileAttributesW(bi.probeFile.c_str()) != INVALID_FILE_ATTRIBUTES) {
                ShortcutEntry se{};
                se.lnkPath = bi.probeFile;
                se.displayName = bi.displayName;
                se.resolvedTarget = bi.launchTarget;
                se.dockIndex = -1;
                shortcuts.push_back(std::move(se));
            }
        }
    }

    // Overlay windowless background-running interactive processes (`windowCount == 0`) onto `bgProcByPath` / `bgProcByStem`
    // so Taskbar/Start-Menu apps closed to tray AND portable tray/hidden-window apps are surfaced with `isRunning = true`.
    struct BgRunningCandidate {
        std::string appId;
        std::string appName;
        std::wstring exeWide;
        uint32_t pid = 0;
        bool hasGuiOrTray = false;
    };
    std::unordered_map<std::string, BgRunningCandidate> bgProcByPath;
    std::unordered_map<std::string, BgRunningCandidate> bgProcByStem;
    for (const auto& [pid, node] : procByPid) {
        if (node.subHelperOfParent || node.lowerPath.empty()) continue;
        if (runningByKey.find(node.lowerPath) != runningByKey.end()) continue;

        const auto guiIt = ectx.bgGuiByPid.find(pid);
        const bool hasGuiOrTray =
            guiIt != ectx.bgGuiByPid.end() &&
            (guiIt->second.hasTraySink || guiIt->second.hasHiddenAppWindow);

        std::string displayAppName = node.appName;
        if (guiIt != ectx.bgGuiByPid.end() && !guiIt->second.bestHiddenTitle.empty()) {
            displayAppName = guiIt->second.bestHiddenTitle;
        }

        BgRunningCandidate cand{};
        cand.appId = node.exePath;
        cand.appName = std::move(displayAppName);
        cand.exeWide = stageUtf8ToWide(node.exePath);
        cand.pid = pid;
        cand.hasGuiOrTray = hasGuiOrTray;

        auto existingPath = bgProcByPath.find(node.lowerPath);
        if (existingPath == bgProcByPath.end() || (!existingPath->second.hasGuiOrTray && hasGuiOrTray)) {
            bgProcByPath[node.lowerPath] = cand;
        }
        if (!node.lowerStem.empty()) {
            auto existingStem = bgProcByStem.find(node.lowerStem);
            if (existingStem == bgProcByStem.end() || (!existingStem->second.hasGuiOrTray && hasGuiOrTray)) {
                bgProcByStem[node.lowerStem] = std::move(cand);
            }
        }
    }

    std::set<std::string> emittedAppKeys;

    // 1. Pinned Taskbar items & Start Menu shortcuts matched against running processes (windowed OR background/tray)
    for (const auto& sc : shortcuts) {
        const bool isUriTarget = (!sc.resolvedTarget.empty() && sc.resolvedTarget.find(L':') != std::wstring::npos && sc.resolvedTarget.find(L'\\') == std::wstring::npos);
        const std::wstring iconSource = (!sc.resolvedTarget.empty() && !isUriTarget) ? sc.resolvedTarget : sc.lnkPath;
        const std::string appId = !sc.resolvedTarget.empty()
            ? stageWideToUtf8(sc.resolvedTarget)
            : stageWideToUtf8(sc.lnkPath);
        const std::string lowerKey = normalizeWinPathSeparatorsLower(appId);
        if (emittedAppKeys.find(lowerKey) != emittedAppKeys.end()) continue;

        std::string pyFull, pyInit;
        computeStagePinyin(sc.displayName, pyFull, pyInit);
        if (!matchesLauncherQuery(lowerQ, sc.displayName, sc.displayName, pyFull, pyInit)) {
            continue;
        }

        StageLauncherAppInfo app{};
        app.appId = appId;
        app.bundleId = appId;
        app.appName = sc.displayName;
        app.dockIndex = sc.dockIndex;
        app.pinyinFull = pyFull;
        app.pinyinInitials = pyInit;

        const std::string scStem = stageToLowerAscii(cleanStemName(appId));
        if (auto runIt = runningByKey.find(lowerKey); runIt != runningByKey.end()) {
            app.isRunning = true;
            app.pid = runIt->second.pid;
            app.windowCount = runIt->second.windowCount;
        } else {
            // Secondary match by stem name among windowed apps (e.g., Squirrel stub `Gemini.exe` vs `app-1.29.3\Gemini.exe`)
            for (const auto& [rKey, rVal] : runningByKey) {
                if (!scStem.empty() && stageToLowerAscii(rVal.appName) == scStem) {
                    app.isRunning = true;
                    app.pid = rVal.pid;
                    app.windowCount = rVal.windowCount;
                    emittedAppKeys.insert(rKey);
                    break;
                }
            }
            // Match windowless background/tray processes (`windowCount == 0`)
            if (!app.isRunning && scStem != "explorer" && scStem != "cmd" && scStem != "powershell" && scStem != "systemsettings") {
                if (auto bgIt = bgProcByPath.find(lowerKey); bgIt != bgProcByPath.end()) {
                    app.isRunning = true;
                    app.pid = bgIt->second.pid;
                    app.windowCount = 0;
                    emittedAppKeys.insert(bgIt->first);
                } else if (!scStem.empty()) {
                    if (auto bgStemIt = bgProcByStem.find(scStem); bgStemIt != bgProcByStem.end()) {
                        app.isRunning = true;
                        app.pid = bgStemIt->second.pid;
                        app.windowCount = 0;
                        emittedAppKeys.insert(normalizeWinPathSeparatorsLower(bgStemIt->second.appId));
                    }
                }
            }
        }

        if (exactKnownIcons.find(appId) == exactKnownIcons.end()) {
            app.iconPngBase64 = extractCachedIconPngBase64(iconSource);
        }

        emittedAppKeys.insert(lowerKey);
        out.apps.push_back(std::move(app));
        if (out.apps.size() >= 160) break;
    }

    // 2. Append any running windowed apps that didn't have a Start Menu / Taskbar .lnk
    for (const auto& [lowerKey, rVal] : runningByKey) {
        if (emittedAppKeys.find(lowerKey) != emittedAppKeys.end()) continue;
        std::string pyFull, pyInit;
        computeStagePinyin(rVal.appName, pyFull, pyInit);
        if (!matchesLauncherQuery(lowerQ, rVal.appName, rVal.appName, pyFull, pyInit)) {
            continue;
        }

        StageLauncherAppInfo app{};
        app.appId = rVal.appId;
        app.bundleId = rVal.appId;
        app.appName = rVal.appName;
        app.pid = rVal.pid;
        app.isRunning = true;
        app.windowCount = rVal.windowCount;
        app.dockIndex = -1;
        app.pinyinFull = pyFull;
        app.pinyinInitials = pyInit;
        if (exactKnownIcons.find(rVal.appId) == exactKnownIcons.end() &&
            !rVal.exeWide.empty()) {
            app.iconPngBase64 = extractCachedIconPngBase64(rVal.exeWide);
        }
        emittedAppKeys.insert(lowerKey);
        out.apps.push_back(std::move(app));
        if (out.apps.size() >= 200) break;
    }

    // 3. Append unindexed / portable background tray & close-to-background GUI apps (`windowCount == 0`)
    for (const auto& [lowerKey, bgVal] : bgProcByPath) {
        if (!bgVal.hasGuiOrTray) continue;
        if (emittedAppKeys.find(lowerKey) != emittedAppKeys.end()) continue;
        const std::string lowerStem = stageToLowerAscii(cleanStemName(bgVal.appId));
        if (isUnindexedBackgroundSystemOrHelperExe(lowerKey, lowerStem)) continue;

        std::string pyFull, pyInit;
        computeStagePinyin(bgVal.appName + " " + lowerStem, pyFull, pyInit);
        if (!matchesLauncherQuery(lowerQ, bgVal.appName, lowerStem, pyFull, pyInit)) {
            continue;
        }

        StageLauncherAppInfo app{};
        app.appId = bgVal.appId;
        app.bundleId = bgVal.appId;
        app.appName = bgVal.appName;
        app.pid = bgVal.pid;
        app.isRunning = true;
        app.windowCount = 0;
        app.dockIndex = -1;
        app.pinyinFull = pyFull;
        app.pinyinInitials = pyInit;
        if (exactKnownIcons.find(bgVal.appId) == exactKnownIcons.end() &&
            !bgVal.exeWide.empty()) {
            app.iconPngBase64 = extractCachedIconPngBase64(bgVal.exeWide);
        }
        emittedAppKeys.insert(lowerKey);
        out.apps.push_back(std::move(app));
        if (out.apps.size() >= 220) break;
    }

    // Sort apps: Pinned Dock items first (by dockIndex), then running apps, then alphabetical
    std::sort(out.apps.begin(), out.apps.end(), [](const StageLauncherAppInfo& a, const StageLauncherAppInfo& b) {
        const bool aPinned = a.dockIndex >= 0;
        const bool bPinned = b.dockIndex >= 0;
        if (aPinned != bPinned) return aPinned;
        if (aPinned && a.dockIndex != b.dockIndex) return a.dockIndex < b.dockIndex;
        if (a.isRunning != b.isRunning) return a.isRunning;
        return a.appName < b.appName;
    });

    if (SUCCEEDED(comHr)) CoUninitialize();
    return out;
}

} // namespace orbis_stage_win
