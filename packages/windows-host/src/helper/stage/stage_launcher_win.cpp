#include "stage_win_common.h"

#include <dwmapi.h>
#include <gdiplus.h>
#include <objbase.h>
#include <propsys.h>
#include <sddl.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#include <userenv.h>
#include <wtsapi32.h>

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

// Known Folder GUIDs for redirected Desktop & Start Menu Programs resolution
const GUID kKnownFolderDesktop = {
    0xb4bfcc3a, 0xdb2c, 0x424c, {0xb0, 0x29, 0x7f, 0xe9, 0x9a, 0x87, 0xc6, 0x41}};
const GUID kKnownFolderPrograms = {
    0xa77f5d77, 0x2e2b, 0x44c3, {0xa6, 0xa2, 0xab, 0xa6, 0x01, 0x05, 0x4a, 0x51}};
const IID kIidPropertyStore = {
    0x886d8eeb, 0x8cf2, 0x4446, {0x8d, 0x02, 0xcd, 0xba, 0x1d, 0xbd, 0xcf, 0x99}};
const PROPERTYKEY kPkeyAppUserModelId = {
    {0x9F4C2855, 0x9F79, 0x4B39, {0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3}},
    5};

constexpr size_t kMaxStaticCatalogItems = 2048;
constexpr size_t kMaxEmittedProtocolApps = 256;

struct InteractiveUserIdentity {
    std::wstring profileDir;
    std::wstring userSid;
    HANDLE impersonationToken = nullptr;

    ~InteractiveUserIdentity() {
        if (impersonationToken) {
            CloseHandle(impersonationToken);
        }
    }
};

struct ScopedThreadImpersonation {
    bool active = false;

    explicit ScopedThreadImpersonation(HANDLE hImpToken) {
        if (hImpToken) {
            active = (ImpersonateLoggedOnUser(hImpToken) != FALSE);
        }
    }

    ~ScopedThreadImpersonation() {
        if (active) {
            RevertToSelf();
        }
    }
};

void populateIdentityFromToken(HANDLE hTok, InteractiveUserIdentity& out) {
    if (!hTok) return;

    if (out.profileDir.empty()) {
        if (HMODULE uenv = LoadLibraryW(L"userenv.dll")) {
            using GetProfFn = BOOL(WINAPI*)(HANDLE, LPWSTR, LPDWORD);
            auto fn = reinterpret_cast<GetProfFn>(
                reinterpret_cast<void*>(GetProcAddress(uenv, "GetUserProfileDirectoryW")));
            if (fn) {
                wchar_t buf[MAX_PATH]{};
                DWORD len = MAX_PATH;
                if (fn(hTok, buf, &len) && buf[0] != L'\0') {
                    out.profileDir = buf;
                }
            }
            FreeLibrary(uenv);
        }
    }

    if (out.userSid.empty()) {
        DWORD needed = 0;
        GetTokenInformation(hTok, TokenUser, nullptr, 0, &needed);
        if (needed > 0 && needed <= 4096) {
            std::vector<uint8_t> buf(needed);
            auto* tu = reinterpret_cast<TOKEN_USER*>(buf.data());
            if (GetTokenInformation(hTok, TokenUser, tu, needed, &needed) && tu->User.Sid) {
                LPWSTR sidStr = nullptr;
                if (ConvertSidToStringSidW(tu->User.Sid, &sidStr) && sidStr) {
                    out.userSid = sidStr;
                    LocalFree(sidStr);
                }
            }
        }
    }

    if (!out.impersonationToken) {
        HANDLE hImp = nullptr;
        if (DuplicateTokenEx(
                hTok,
                MAXIMUM_ALLOWED,
                nullptr,
                SecurityImpersonation,
                TokenImpersonation,
                &hImp) &&
            hImp) {
            out.impersonationToken = hImp;
        }
    }
}

// Resolves the interactive logged-in user's profile root, string SID, and impersonation token
// even when the helper worker runs as NT AUTHORITY\SYSTEM via OrbisDesktopService.
void resolveInteractiveUserIdentity(InteractiveUserIdentity& out) {
    const uint32_t sessId = resolveInteractiveUserSessionIdWin();
    HANDLE wtsTok = nullptr;
    if (sessId != 0 && sessId != 0xFFFFFFFFu && WTSQueryUserToken(sessId, &wtsTok) && wtsTok) {
        populateIdentityFromToken(wtsTok, out);
        CloseHandle(wtsTok);
    }

    if (out.profileDir.empty() || out.userSid.empty()) {
        HWND shellWnd = GetShellWindow();
        DWORD shellPid = 0;
        if (shellWnd && GetWindowThreadProcessId(shellWnd, &shellPid) && shellPid != 0) {
            HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, shellPid);
            if (hProc) {
                HANDLE hTok = nullptr;
                if (!OpenProcessToken(hProc, TOKEN_QUERY | TOKEN_DUPLICATE, &hTok)) {
                    OpenProcessToken(hProc, TOKEN_QUERY, &hTok);
                }
                if (hTok) {
                    populateIdentityFromToken(hTok, out);
                    CloseHandle(hTok);
                }
                CloseHandle(hProc);
            }
        }
    }

    if (out.userSid.empty()) {
        HANDLE selfTok = nullptr;
        if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &selfTok) && selfTok) {
            populateIdentityFromToken(selfTok, out);
            CloseHandle(selfTok);
        }
    }

    if (out.profileDir.empty()) {
        wchar_t envBuf[MAX_PATH]{};
        if (GetEnvironmentVariableW(L"USERPROFILE", envBuf, MAX_PATH) > 0 && envBuf[0] != L'\0') {
            out.profileDir = envBuf;
        }
    }
}

std::wstring resolveInteractiveKnownFolder(
    const GUID& folderId,
    HANDLE hImpersonationToken,
    const std::wstring& fallbackPath) {
    PWSTR rawPath = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(folderId, KF_FLAG_DEFAULT, hImpersonationToken, &rawPath)) &&
        rawPath && rawPath[0] != L'\0') {
        std::wstring res(rawPath);
        CoTaskMemFree(rawPath);
        return res;
    }
    if (rawPath) {
        CoTaskMemFree(rawPath);
    }
    return fallbackPath;
}

std::string trimAsciiWhitespace(const std::string& s) {
    size_t b = 0;
    size_t e = s.size();
    while (b < e && (s[b] == ' ' || s[b] == '\t' || s[b] == '\r' || s[b] == '\n')) ++b;
    while (e > b && (s[e - 1] == ' ' || s[e - 1] == '\t' || s[e - 1] == '\r' || s[e - 1] == '\n')) --e;
    return s.substr(b, e - b);
}

std::wstring trimWideWhitespaceAndQuotes(const std::wstring& s) {
    size_t b = 0;
    size_t e = s.size();
    while (b < e && (s[b] == L' ' || s[b] == L'\t' || s[b] == L'\r' || s[b] == L'\n' || s[b] == L'"')) ++b;
    while (e > b && (s[e - 1] == L' ' || s[e - 1] == L'\t' || s[e - 1] == L'\r' || s[e - 1] == L'\n' || s[e - 1] == L'"')) --e;
    return s.substr(b, e - b);
}

std::string normalizeWinPathSeparatorsLower(std::string s) {
    s = stageToLowerAscii(std::move(s));
    for (char& ch : s) {
        if (ch == '/') ch = '\\';
    }
    return s;
}

std::string ensureTrailingBackslashLower(std::string normLowerDir) {
    while (!normLowerDir.empty() && (normLowerDir.back() == '\\' || normLowerDir.back() == '/')) {
        normLowerDir.pop_back();
    }
    if (!normLowerDir.empty()) {
        normLowerDir.push_back('\\');
    }
    return normLowerDir;
}

std::string compactIdentityToken(const std::string& s) {
    const std::string lower = stageToLowerAscii(s);
    std::string out;
    out.reserve(lower.size());
    for (unsigned char ch : lower) {
        if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch >= 0x80) {
            out.push_back(static_cast<char>(ch));
        }
    }
    return out;
}

bool fileExistsNotDirectoryWin(const std::wstring& path) {
    if (path.empty()) return false;
    const DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

bool dirExistsWin(const std::wstring& path) {
    if (path.empty()) return false;
    const DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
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

std::string encodeScaledPng96Base64(Gdiplus::Bitmap& srcBmp) {
    const UINT srcW = srcBmp.GetWidth();
    const UINT srcH = srcBmp.GetHeight();
    if (srcW == 0 || srcH == 0) return {};
    if (srcW == 96 && srcH == 96) {
        return encodeGdipBitmapToBase64(srcBmp, true);
    }
    const double scale = std::min(96.0 / static_cast<double>(srcW), 96.0 / static_cast<double>(srcH));
    const int dstW = std::clamp(static_cast<int>(std::lround(srcW * scale)), 1, 96);
    const int dstH = std::clamp(static_cast<int>(std::lround(srcH * scale)), 1, 96);
    const int dstX = (96 - dstW) / 2;
    const int dstY = (96 - dstH) / 2;

    Gdiplus::Bitmap scaled(96, 96, PixelFormat32bppARGB);
    Gdiplus::Graphics g(&scaled);
    g.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
    g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHalf);
    g.Clear(Gdiplus::Color(0, 0, 0, 0));
    g.DrawImage(&srcBmp, dstX, dstY, dstW, dstH);
    return encodeGdipBitmapToBase64(scaled, true);
}

// Thread-safe cache for 96x96 transparent PNG app icons keyed by normalized path
std::string extractCachedIconPngBase64(const std::wstring& filePath) {
    if (filePath.empty()) return {};
    const std::string key = normalizeWinPathSeparatorsLower(stageWideToUtf8(filePath));

    static std::mutex sIconMu;
    static std::unordered_map<std::string, std::string> sIconCache;
    {
        std::lock_guard<std::mutex> lock(sIconMu);
        if (auto it = sIconCache.find(key); it != sIconCache.end()) {
            return it->second;
        }
    }

    std::string pngB64;

    if (filePath.size() >= 5 &&
        _wcsicmp(filePath.c_str() + filePath.size() - 4, L".png") == 0 &&
        fileExistsNotDirectoryWin(filePath)) {
        Gdiplus::Bitmap pngBmp(filePath.c_str());
        if (pngBmp.GetLastStatus() == Gdiplus::Ok && pngBmp.GetWidth() > 0 && pngBmp.GetHeight() > 0) {
            pngB64 = encodeScaledPng96Base64(pngBmp);
        }
    }

    using CreateItemFn = HRESULT(WINAPI*)(PCWSTR, IBindCtx*, REFIID, void**);
    static const CreateItemFn sCreateItem = []() -> CreateItemFn {
        HMODULE sh = LoadLibraryW(L"shell32.dll");
        return sh ? reinterpret_cast<CreateItemFn>(
                        reinterpret_cast<void*>(GetProcAddress(sh, "SHCreateItemFromParsingName")))
                  : nullptr;
    }();

    static const GUID kIidShellItemImageFactory = {
        0xbcc18b79, 0xba16, 0x442f, {0x80, 0xc4, 0x8a, 0x59, 0xc3, 0x0c, 0x46, 0x3b}};

    HBITMAP hBmp = nullptr;
    if (pngB64.empty() && sCreateItem) {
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
            bmi.bmiHeader.biHeight = -bm.bmHeight;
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
                pngB64 = encodeScaledPng96Base64(srcBmp);
            }
            if (screenDc) ReleaseDC(nullptr, screenDc);
        }
        DeleteObject(hBmp);
    }

    if (pngB64.empty()) {
        SHFILEINFOW sfi{};
        if (SHGetFileInfoW(filePath.c_str(), 0, &sfi, sizeof(sfi), SHGFI_ICON | SHGFI_LARGEICON) && sfi.hIcon) {
            Gdiplus::Bitmap iconBmp(sfi.hIcon);
            pngB64 = encodeScaledPng96Base64(iconBmp);
            DestroyIcon(sfi.hIcon);
        }
    }

    if (!pngB64.empty()) {
        std::lock_guard<std::mutex> lock(sIconMu);
        if (sIconCache.size() > 512) sIconCache.clear();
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
        if (ext == ".exe" || ext == ".lnk" || ext == ".url" || ext == ".ico" || ext == ".png") {
            base = base.substr(0, dot);
        }
    }
    return base;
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

std::wstring expandInteractiveUserPath(const std::wstring& raw, const std::wstring& userProfile) {
    std::wstring trimmed = trimWideWhitespaceAndQuotes(raw);
    if (trimmed.empty()) return {};
    std::wstring pre = rewriteSystemProfileToInteractiveUser(std::move(trimmed), userProfile);
    wchar_t expanded[1024]{};
    const DWORD n = ExpandEnvironmentStringsW(pre.c_str(), expanded, 1023);
    if (n > 0 && n < 1024 && expanded[0] != L'\0') {
        return rewriteSystemProfileToInteractiveUser(std::wstring(expanded), userProfile);
    }
    return pre;
}

bool isNonAppShortcutLabel(const std::string& dispName) {
    const std::string l = trimAsciiWhitespace(stageToLowerAscii(dispName));
    if (l.empty()) return true;
    if (l == "tailscale" || l == "run" || l == "website") {
        return true;
    }
    if (l.find("uninstall") != std::string::npos || dispName.find("卸载") != std::string::npos) {
        return true;
    }
    if (l.rfind("documentation", 0) == 0 ||
        l.rfind("sample ", 0) == 0 ||
        l.rfind("tools for ", 0) == 0 ||
        l.rfind("install additional tools", 0) == 0 ||
        l.rfind("report a problem", 0) == 0) {
        return true;
    }
    if (l.find("release notes") != std::string::npos ||
        l.find("manuals") != std::string::npos ||
        l.find("module docs") != std::string::npos ||
        l.find("revision history") != std::string::npos ||
        l.find(" example scripts") != std::string::npos ||
        (l.size() >= 4 && l.substr(l.size() - 4) == " faq")) {
        return true;
    }
    return false;
}

bool isInstallerOrHelperExeStem(const std::string& lowerStem) {
    if (lowerStem.empty()) return true;
    if (lowerStem == "orbis-desktop-helper" ||
        lowerStem == "tailscale" ||
        lowerStem == "tailscale-ipn" ||
        lowerStem == "tailscaled" ||
        lowerStem == "hh" ||
        lowerStem == "msiexec" ||
        lowerStem == "mmc" ||
        lowerStem == "rundll32" ||
        lowerStem == "regsvr32" ||
        lowerStem == "wscript" ||
        lowerStem == "cscript" ||
        lowerStem == "squirrel" ||
        lowerStem == "createdump" ||
        lowerStem == "winsdksetup" ||
        lowerStem == "officeclicktorun" ||
        lowerStem == "onedrivesetup" ||
        lowerStem == "onedrivefilelauncher") {
        return true;
    }
    if (lowerStem.rfind("unins", 0) == 0 ||
        lowerStem.rfind("setup", 0) == 0 ||
        lowerStem.rfind("install", 0) == 0 ||
        lowerStem.rfind("update", 0) == 0 ||
        lowerStem.rfind("upgrader", 0) == 0 ||
        lowerStem.rfind("vcredist", 0) == 0 ||
        lowerStem.rfind("vc_redist", 0) == 0 ||
        lowerStem.rfind("elevate", 0) == 0) {
        return true;
    }
    if (lowerStem.find("uninstall") != std::string::npos ||
        lowerStem.find("crashpad") != std::string::npos ||
        lowerStem.find("crashhandler") != std::string::npos ||
        lowerStem.find("crashreporter") != std::string::npos ||
        lowerStem.find("crashsender") != std::string::npos ||
        lowerStem.find("bugreporter") != std::string::npos ||
        lowerStem.find("licensing.client") != std::string::npos) {
        return true;
    }
    return false;
}

bool isGenericHostRunnerOrProxyExeStem(const std::string& lowerStem) {
    return lowerStem == "explorer" ||
        lowerStem == "cmd" ||
        lowerStem == "powershell" ||
        lowerStem == "pwsh" ||
        lowerStem == "rundll32" ||
        lowerStem == "wscript" ||
        lowerStem == "cscript" ||
        lowerStem == "mshta" ||
        lowerStem == "chrome_proxy" ||
        lowerStem == "msedge_proxy" ||
        lowerStem == "brave_proxy" ||
        lowerStem == "vivaldi_proxy" ||
        lowerStem == "javaw" ||
        lowerStem == "java" ||
        lowerStem == "pythonw" ||
        lowerStem == "python" ||
        lowerStem == "appvlp";
}

bool isBrowserExeStem(const std::string& lowerStem) {
    return lowerStem == "chrome" ||
        lowerStem == "msedge" ||
        lowerStem == "brave" ||
        lowerStem == "vivaldi" ||
        lowerStem == "firefox" ||
        lowerStem == "opera" ||
        lowerStem == "waterfox" ||
        lowerStem == "librewolf" ||
        lowerStem == "floorp" ||
        lowerStem == "zen";
}

bool hasCmdLineSwitchTokenLower(const std::string& lowerArgs, const char* switchToken) {
    const size_t tokLen = std::strlen(switchToken);
    if (tokLen == 0 || lowerArgs.size() < tokLen) return false;
    size_t pos = 0;
    while ((pos = lowerArgs.find(switchToken, pos)) != std::string::npos) {
        const bool okBefore =
            pos == 0 ||
            lowerArgs[pos - 1] == ' ' ||
            lowerArgs[pos - 1] == '\t' ||
            lowerArgs[pos - 1] == '"';
        const size_t afterIdx = pos + tokLen;
        const bool okAfter =
            afterIdx >= lowerArgs.size() ||
            lowerArgs[afterIdx] == ' ' ||
            lowerArgs[afterIdx] == '\t' ||
            lowerArgs[afterIdx] == '=' ||
            lowerArgs[afterIdx] == '"';
        if (okBefore && okAfter) {
            return true;
        }
        pos += tokLen;
    }
    return false;
}

bool isBrowserIsolatedAppShortcut(
    const std::wstring& rawArgs,
    const std::wstring& rawShortcutAumid) {
    const std::string lowerAumid = stageToLowerAscii(stageWideToUtf8(rawShortcutAumid));
    if (lowerAumid.find("._crx_") != std::string::npos ||
        lowerAumid.rfind("crx_", 0) == 0 ||
        lowerAumid.find(".pwa.") != std::string::npos) {
        return true;
    }
    const std::string lowerArgs = stageToLowerAscii(stageWideToUtf8(rawArgs));
    if (lowerArgs.empty()) {
        return false;
    }
    if (lowerArgs.find("--app=") != std::string::npos ||
        lowerArgs.find("--app-id=") != std::string::npos ||
        lowerArgs.find("-app=") != std::string::npos ||
        lowerArgs.find("--user-data-dir") != std::string::npos ||
        lowerArgs.find("--profile-directory") != std::string::npos) {
        return true;
    }
    return hasCmdLineSwitchTokenLower(lowerArgs, "--kiosk") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "--incognito") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "--inprivate") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "-private-window") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "--guest") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "-profile") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "-p") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "-no-remote") ||
        hasCmdLineSwitchTokenLower(lowerArgs, "-new-instance");
}

bool isBroadSharedContainerDirLower(const std::string& dirLowerWithSlash) {
    if (dirLowerWithSlash.size() <= 4) return true;
    const std::string& winRoot = windowsRootDirLower();
    if (!winRoot.empty() && dirLowerWithSlash.rfind(winRoot, 0) == 0) {
        if (dirLowerWithSlash.find("\\immersivecontrolpanel\\") == std::string::npos) {
            return true;
        }
    }
    if (dirLowerWithSlash == "c:\\program files\\" ||
        dirLowerWithSlash == "c:\\program files (x86)\\" ||
        dirLowerWithSlash == "d:\\program files\\" ||
        dirLowerWithSlash == "d:\\program files (x86)\\" ||
        dirLowerWithSlash == "c:\\program files\\windowsapps\\" ||
        dirLowerWithSlash.find("\\appdata\\local\\microsoft\\windowsapps\\") != std::string::npos) {
        return true;
    }
    const size_t firstSlash = dirLowerWithSlash.find('\\');
    if (firstSlash != std::string::npos && firstSlash + 1 < dirLowerWithSlash.size()) {
        const std::string rest = dirLowerWithSlash.substr(firstSlash + 1);
        if (rest == "program files\\" || rest == "program files (x86)\\" || rest == "users\\") {
            return true;
        }
    }
    return false;
}

std::string deriveSpecificInstallDirLower(const std::wstring& exePath) {
    if (exePath.empty()) return {};
    std::string norm = normalizeWinPathSeparatorsLower(stageWideToUtf8(exePath));
    std::string dir = parentDirectoryLower(norm);
    if (dir.size() > 6 && dir.substr(dir.size() - 5) == "\\bin\\") {
        const std::string parent = parentDirectoryLower(dir.substr(0, dir.size() - 1));
        if (!isBroadSharedContainerDirLower(parent)) {
            dir = parent;
        }
    }
    return isBroadSharedContainerDirLower(dir) ? std::string{} : dir;
}

std::string stripLauncherSuffixCompact(std::string lowerStem, bool* outWasLauncher = nullptr) {
    if (outWasLauncher) *outWasLauncher = false;
    static const char* const kSuffixes[] = {
        "-launcher", "_launcher", "launcher", "-app", "_app"
    };
    for (const char* suf : kSuffixes) {
        const size_t slen = std::strlen(suf);
        if (lowerStem.size() > slen + 2 &&
            lowerStem.substr(lowerStem.size() - slen) == suf) {
            lowerStem.resize(lowerStem.size() - slen);
            if (outWasLauncher) *outWasLauncher = true;
            break;
        }
    }
    return compactIdentityToken(lowerStem);
}

struct StaticAppEntry {
    std::string appId;
    std::string canonicalBundleId;
    std::string displayName;
    std::wstring iconSource;
    std::string matchExeLower;
    std::string matchInstallDirLower;
    std::string extraSearchTermsLower;
    std::string searchKeywordsLower;
    std::string pinyinFull;
    std::string pinyinInitials;
    int dockIndex = -1;
};

struct StaticCatalogBuilder {
    std::vector<StaticAppEntry> entries;
    std::unordered_map<std::string, size_t> indexByAppIdLower;
    std::unordered_map<std::string, size_t> indexByExeLower;
    std::unordered_map<std::string, size_t> indexByDisplayCompact;
    std::set<std::string> seenMsixPkgNamesLower;

    void add(StaticAppEntry entry, bool deduplicateByDisplay) {
        if (entries.size() >= kMaxStaticCatalogItems) return;
        entry.displayName = trimAsciiWhitespace(entry.displayName);
        if (entry.appId.empty() || entry.displayName.empty()) {
            return;
        }
        // Protocol Zod schema measures JS UTF-16 code units (`z.string().min(1).max(256)`).
        if (stageUtf8ToWide(entry.appId).size() > 256 ||
            stageUtf8ToWide(entry.displayName).size() > 256) {
            return;
        }

        const std::string lowerId = normalizeWinPathSeparatorsLower(entry.appId);
        if (auto existingIt = indexByAppIdLower.find(lowerId); existingIt != indexByAppIdLower.end()) {
            auto& existing = entries[existingIt->second];
            if (existing.matchInstallDirLower.empty() && !entry.matchInstallDirLower.empty()) {
                existing.matchInstallDirLower = entry.matchInstallDirLower;
            }
            if (existing.canonicalBundleId.empty() && !entry.canonicalBundleId.empty()) {
                existing.canonicalBundleId = entry.canonicalBundleId;
            }
            if (existing.matchExeLower.empty() && !entry.matchExeLower.empty()) {
                existing.matchExeLower = entry.matchExeLower;
                indexByExeLower.emplace(existing.matchExeLower, existingIt->second);
            }
            if (existing.iconSource.empty() && !entry.iconSource.empty()) {
                existing.iconSource = entry.iconSource;
            }
            if (!entry.extraSearchTermsLower.empty() &&
                existing.searchKeywordsLower.find(entry.extraSearchTermsLower) == std::string::npos) {
                existing.searchKeywordsLower += " " + entry.extraSearchTermsLower;
            }
            return;
        }

        if (!entry.matchExeLower.empty()) {
            if (auto exeIt = indexByExeLower.find(entry.matchExeLower); exeIt != indexByExeLower.end()) {
                auto& existing = entries[exeIt->second];
                if (existing.matchInstallDirLower.empty() && !entry.matchInstallDirLower.empty()) {
                    existing.matchInstallDirLower = entry.matchInstallDirLower;
                }
                return;
            }
        }

        const std::string dispCompact = compactIdentityToken(entry.displayName);
        if (deduplicateByDisplay && !dispCompact.empty() &&
            indexByDisplayCompact.find(dispCompact) != indexByDisplayCompact.end()) {
            return;
        }

        computeStagePinyin(entry.displayName, entry.pinyinFull, entry.pinyinInitials);
        const std::string exeStem = !entry.matchExeLower.empty()
            ? stageToLowerAscii(cleanStemName(entry.matchExeLower))
            : stageToLowerAscii(cleanStemName(entry.appId));
        entry.searchKeywordsLower = stageToLowerAscii(entry.displayName);
        if (!exeStem.empty() && entry.searchKeywordsLower.find(exeStem) == std::string::npos) {
            entry.searchKeywordsLower += " " + exeStem;
        }
        if (!entry.extraSearchTermsLower.empty() &&
            entry.searchKeywordsLower.find(entry.extraSearchTermsLower) == std::string::npos) {
            entry.searchKeywordsLower += " " + entry.extraSearchTermsLower;
        }

        const size_t newIdx = entries.size();
        indexByAppIdLower[lowerId] = newIdx;
        if (!entry.matchExeLower.empty()) {
            indexByExeLower[entry.matchExeLower] = newIdx;
        }
        if (!dispCompact.empty()) {
            indexByDisplayCompact.emplace(dispCompact, newIdx);
        }
        entries.push_back(std::move(entry));
    }
};

std::string disambiguateShortcutDisplayName(
    const std::wstring& dirPath,
    const std::string& rawStemName) {
    const size_t slash = dirPath.find_last_of(L"\\/");
    if (slash == std::wstring::npos || slash + 1 >= dirPath.size()) {
        return rawStemName;
    }
    const std::string parentName = trimAsciiWhitespace(stageWideToUtf8(dirPath.substr(slash + 1)));
    const std::string lowerParent = stageToLowerAscii(parentName);
    if (lowerParent.empty() ||
        lowerParent == "programs" ||
        lowerParent == "desktop" ||
        lowerParent == "startup" ||
        lowerParent == "accessories" ||
        lowerParent == "system tools" ||
        lowerParent == "administrative tools" ||
        lowerParent == "accessibility") {
        return rawStemName;
    }
    const std::string lowerStem = stageToLowerAscii(rawStemName);
    if (!lowerStem.empty() &&
        parentName.size() > rawStemName.size() + 1 &&
        parentName.size() <= 64 &&
        lowerParent.rfind(lowerStem + " ", 0) == 0) {
        return parentName;
    }
    return rawStemName;
}

bool resolveShortcutTargetPath(
    const std::wstring& lnkPath,
    const std::string& dispName,
    bool isPinnedDock,
    const std::wstring& userProfile,
    std::wstring& outLaunchTarget,
    std::wstring& outMatchExe) {
    outLaunchTarget.clear();
    outMatchExe.clear();
    const std::string lowerDisp = stageToLowerAscii(dispName);
    if (lowerDisp == "file explorer" || dispName == "文件资源管理器") {
        wchar_t winDir[MAX_PATH]{};
        if (GetWindowsDirectoryW(winDir, MAX_PATH) > 0) {
            outLaunchTarget = std::wstring(winDir) + L"\\explorer.exe";
            outMatchExe = outLaunchTarget;
            return true;
        }
    }

    IShellLinkW* psl = nullptr;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, reinterpret_cast<void**>(&psl))) || !psl) {
        return true;
    }
    std::wstring target;
    std::wstring args;
    std::wstring shortcutAumid;
    IPersistFile* ppf = nullptr;
    if (SUCCEEDED(psl->QueryInterface(IID_IPersistFile, reinterpret_cast<void**>(&ppf))) && ppf) {
        if (SUCCEEDED(ppf->Load(lnkPath.c_str(), STGM_READ))) {
            wchar_t pathBuf[MAX_PATH]{};
            if (SUCCEEDED(psl->GetPath(pathBuf, MAX_PATH, nullptr, SLGP_RAWPATH)) && pathBuf[0] != L'\0') {
                target = expandInteractiveUserPath(pathBuf, userProfile);
            }
            wchar_t argBuf[1024]{};
            if (SUCCEEDED(psl->GetArguments(argBuf, 1023)) && argBuf[0] != L'\0') {
                args = argBuf;
                while (!args.empty() && (args.front() == L' ' || args.front() == L'\t')) {
                    args.erase(args.begin());
                }
            }
            IPropertyStore* pps = nullptr;
            if (SUCCEEDED(psl->QueryInterface(kIidPropertyStore, reinterpret_cast<void**>(&pps))) && pps) {
                PROPVARIANT pv{};
                PropVariantInit(&pv);
                if (SUCCEEDED(pps->GetValue(kPkeyAppUserModelId, &pv))) {
                    if ((pv.vt == VT_LPWSTR || pv.vt == VT_BSTR) && pv.pwszVal && pv.pwszVal[0] != L'\0') {
                        shortcutAumid = trimWideWhitespaceAndQuotes(pv.pwszVal);
                    }
                    PropVariantClear(&pv);
                }
                pps->Release();
            }
        }
        ppf->Release();
    }
    psl->Release();

    if (target.empty()) {
        return true;
    }

    const DWORD attrs = GetFileAttributesW(target.c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        return false;
    }
    if ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        return false;
    }

    const std::string targetUtf8 = stageWideToUtf8(target);
    const size_t dot = targetUtf8.find_last_of('.');
    const std::string ext = (dot != std::string::npos) ? stageToLowerAscii(targetUtf8.substr(dot)) : "";
    if (ext == ".url" || ext == ".chm" || ext == ".htm" || ext == ".html" ||
        ext == ".txt" || ext == ".pdf" || ext == ".md" || ext == ".msc" ||
        ext == ".zip" || ext == ".apk" || ext == ".step" || ext == ".stl" || ext == ".dxf") {
        return false;
    }

    const std::string stem = stageToLowerAscii(cleanStemName(targetUtf8));
    if (isInstallerOrHelperExeStem(stem)) {
        return false;
    }

    if (!args.empty()) {
        if (!isPinnedDock && stem == "explorer") {
            return false;
        }
        // Preserve `.lnk` in `appId` whenever arguments exist so cold launch honors shortcut
        // flags and working directories, while binding `outMatchExe` (canonical `bundleId`) for
        // true single-app binaries and standard browser shortcuts (excluding generic script/host
        // runners, `*_proxy.exe` PWA stubs, and isolated `--app` / `--profile-directory` targets).
        outLaunchTarget.clear();
        const bool bindTargetIdentity =
            !isGenericHostRunnerOrProxyExeStem(stem) &&
            (!isBrowserExeStem(stem) || !isBrowserIsolatedAppShortcut(args, shortcutAumid));
        if (bindTargetIdentity) {
            outMatchExe = std::move(target);
        }
        return true;
    }

    outLaunchTarget = target;
    outMatchExe = std::move(target);
    return true;
}

bool parseAppProtocolUrlShortcut(
    const std::wstring& urlFilePath,
    const std::wstring& userProfile,
    std::string& outProtocolUrl,
    std::wstring& outIconSource) {
    outProtocolUrl.clear();
    outIconSource = urlFilePath;

    wchar_t urlBuf[512]{};
    const DWORD urlLen = GetPrivateProfileStringW(L"InternetShortcut", L"URL", L"", urlBuf, 511, urlFilePath.c_str());
    if (urlLen == 0 || urlBuf[0] == L'\0') return false;

    const std::string urlUtf8 = trimAsciiWhitespace(stageWideToUtf8(std::wstring(urlBuf, urlLen)));
    const std::string lowerUrl = stageToLowerAscii(urlUtf8);
    const size_t colon = lowerUrl.find("://");
    if (colon == std::string::npos || colon == 0) return false;

    const std::string scheme = lowerUrl.substr(0, colon);
    if (scheme == "http" || scheme == "https" || scheme == "ftp" ||
        scheme == "file" || scheme == "mailto" || scheme == "javascript" || scheme == "about") {
        return false;
    }
    for (char ch : urlUtf8) {
        if (static_cast<unsigned char>(ch) <= 0x20 || ch == '"' || ch == '&' || ch == '|' || ch == '%') {
            return false;
        }
    }

    wchar_t iconBuf[MAX_PATH]{};
    const DWORD iconLen = GetPrivateProfileStringW(L"InternetShortcut", L"IconFile", L"", iconBuf, MAX_PATH - 1, urlFilePath.c_str());
    if (iconLen > 0 && iconBuf[0] != L'\0') {
        const std::wstring expandedIcon = expandInteractiveUserPath(std::wstring(iconBuf, iconLen), userProfile);
        if (fileExistsNotDirectoryWin(expandedIcon)) {
            outIconSource = expandedIcon;
        }
    }

    outProtocolUrl = urlUtf8;
    return true;
}

void collectShortcutsInDir(
    const std::wstring& dir,
    bool isPinnedDock,
    bool isDesktopDir,
    int maxDepth,
    const std::wstring& userProfile,
    int& dockCounter,
    StaticCatalogBuilder& builder) {
    if (dir.empty() || maxDepth < 0 || builder.entries.size() >= kMaxStaticCatalogItems) return;
    WIN32_FIND_DATAW fd{};
    HANDLE hFind = FindFirstFileW((dir + L"\\*").c_str(), &fd);
    if (hFind == INVALID_HANDLE_VALUE) return;

    do {
        if (std::wcscmp(fd.cFileName, L".") == 0 || std::wcscmp(fd.cFileName, L"..") == 0) continue;
        const std::wstring full = dir + L"\\" + fd.cFileName;
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            if (isDesktopDir && (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
                continue;
            }
            if (!isPinnedDock && maxDepth > 0) {
                collectShortcutsInDir(full, false, isDesktopDir, maxDepth - 1, userProfile, dockCounter, builder);
            }
            continue;
        }

        const std::wstring fname(fd.cFileName);
        if (fname.size() < 5) continue;
        const std::wstring ext = fname.substr(fname.size() - 4);

        if (_wcsicmp(ext.c_str(), L".lnk") == 0) {
            std::string dispName = cleanStemName(stageWideToUtf8(fname));
            if (!isPinnedDock && !isDesktopDir) {
                dispName = disambiguateShortcutDisplayName(dir, dispName);
            }
            if (!isPinnedDock && isNonAppShortcutLabel(dispName)) {
                continue;
            }

            std::wstring launchTarget;
            std::wstring matchExe;
            if (!resolveShortcutTargetPath(full, dispName, isPinnedDock, userProfile, launchTarget, matchExe)) {
                continue;
            }

            StaticAppEntry entry{};
            entry.displayName = std::move(dispName);
            entry.appId = !launchTarget.empty() ? stageWideToUtf8(launchTarget) : stageWideToUtf8(full);
            entry.iconSource = !launchTarget.empty() ? launchTarget : full;
            if (!matchExe.empty()) {
                entry.canonicalBundleId = stageWideToUtf8(matchExe);
                entry.matchExeLower = normalizeWinPathSeparatorsLower(entry.canonicalBundleId);
                entry.matchInstallDirLower = deriveSpecificInstallDirLower(matchExe);
            }
            entry.dockIndex = isPinnedDock ? dockCounter++ : -1;
            builder.add(std::move(entry), !isPinnedDock);
        } else if (!isPinnedDock && _wcsicmp(ext.c_str(), L".url") == 0) {
            const std::string dispName = cleanStemName(stageWideToUtf8(fname));
            if (isNonAppShortcutLabel(dispName)) continue;

            std::string protoUrl;
            std::wstring iconSrc;
            if (!parseAppProtocolUrlShortcut(full, userProfile, protoUrl, iconSrc)) {
                continue;
            }

            StaticAppEntry entry{};
            entry.displayName = dispName;
            entry.appId = std::move(protoUrl);
            entry.iconSource = std::move(iconSrc);
            entry.dockIndex = -1;
            builder.add(std::move(entry), true);
        }
    } while (FindNextFileW(hFind, &fd) && builder.entries.size() < kMaxStaticCatalogItems);

    FindClose(hFind);
}

std::wstring readRegStringValue(HKEY hKey, const wchar_t* valueName) {
    DWORD type = 0;
    DWORD cb = 0;
    if (RegQueryValueExW(hKey, valueName, nullptr, &type, nullptr, &cb) != ERROR_SUCCESS ||
        (type != REG_SZ && type != REG_EXPAND_SZ) ||
        cb < sizeof(wchar_t) ||
        cb > 8192) {
        return {};
    }
    std::wstring buf(cb / sizeof(wchar_t) + 1, L'\0');
    if (RegQueryValueExW(hKey, valueName, nullptr, &type, reinterpret_cast<LPBYTE>(buf.data()), &cb) != ERROR_SUCCESS) {
        return {};
    }
    const size_t nul = buf.find(L'\0');
    if (nul != std::wstring::npos) buf.resize(nul);
    return buf;
}

bool readRegDwordValue(HKEY hKey, const wchar_t* valueName, DWORD& outVal) {
    DWORD type = 0;
    DWORD cb = sizeof(DWORD);
    DWORD val = 0;
    if (RegQueryValueExW(hKey, valueName, nullptr, &type, reinterpret_cast<LPBYTE>(&val), &cb) == ERROR_SUCCESS &&
        type == REG_DWORD) {
        outVal = val;
        return true;
    }
    return false;
}

std::wstring invokeShLoadIndirectString(const std::wstring& indirectSpec) {
    using FnLoadIndirect = HRESULT(WINAPI*)(PCWSTR, PWSTR, UINT, PVOID*);
    static const FnLoadIndirect sFn = []() -> FnLoadIndirect {
        HMODULE mod = LoadLibraryW(L"shlwapi.dll");
        return mod ? reinterpret_cast<FnLoadIndirect>(
                         reinterpret_cast<void*>(GetProcAddress(mod, "SHLoadIndirectString")))
                   : nullptr;
    }();
    if (!sFn || indirectSpec.empty()) return {};
    wchar_t outBuf[512]{};
    if (SUCCEEDED(sFn(indirectSpec.c_str(), outBuf, 511, nullptr)) && outBuf[0] != L'\0') {
        return std::wstring(outBuf);
    }
    return {};
}

std::string resolveMsixResourceDisplayName(
    const std::wstring& rawValue,
    const std::wstring& pkgFullName,
    const std::wstring& pkgName,
    const std::wstring& pkgRootDir,
    HANDLE hImpersonationToken) {
    const std::wstring trimmed = trimWideWhitespaceAndQuotes(rawValue);
    if (trimmed.empty()) return {};

    if (trimmed[0] == L'@') {
        std::wstring resolved;
        {
            ScopedThreadImpersonation imp(hImpersonationToken);
            resolved = invokeShLoadIndirectString(trimmed);
        }
        if (resolved.empty()) {
            const size_t q = trimmed.find(L'?');
            const std::wstring priPath = pkgRootDir + L"\\resources.pri";
            if (q != std::wstring::npos && fileExistsNotDirectoryWin(priPath)) {
                resolved = invokeShLoadIndirectString(L"@{" + priPath + trimmed.substr(q));
            }
        }
        return trimAsciiWhitespace(stageWideToUtf8(resolved));
    }

    if (_wcsnicmp(trimmed.c_str(), L"ms-resource:", 12) != 0) {
        return trimAsciiWhitespace(stageWideToUtf8(trimmed));
    }

    std::wstring tail = trimmed.substr(12);
    while (!tail.empty() && tail.front() == L'/') tail.erase(tail.begin());
    if (tail.empty()) return {};

    std::vector<std::wstring> resourceUris;
    if (_wcsnicmp(tail.c_str(), (pkgName + L"/").c_str(), pkgName.size() + 1) == 0) {
        resourceUris.push_back(L"ms-resource://" + tail);
    } else {
        if (_wcsnicmp(tail.c_str(), L"resources/", 10) != 0) {
            resourceUris.push_back(L"ms-resource://" + pkgName + L"/Resources/" + tail);
        }
        resourceUris.push_back(L"ms-resource://" + pkgName + L"/" + tail);
    }

    {
        ScopedThreadImpersonation imp(hImpersonationToken);
        for (const auto& uri : resourceUris) {
            const std::wstring res = invokeShLoadIndirectString(L"@{" + pkgFullName + L"?" + uri + L"}");
            if (!res.empty()) {
                return trimAsciiWhitespace(stageWideToUtf8(res));
            }
        }
    }

    const std::wstring priPath = pkgRootDir + L"\\resources.pri";
    if (fileExistsNotDirectoryWin(priPath)) {
        for (const auto& uri : resourceUris) {
            const std::wstring res = invokeShLoadIndirectString(L"@{" + priPath + L"?" + uri + L"}");
            if (!res.empty()) {
                return trimAsciiWhitespace(stageWideToUtf8(res));
            }
        }
    }
    return {};
}

bool isNonUserMsixPackageName(const std::string& lowerPkgName) {
    if (lowerPkgName.empty()) return true;
    static const char* const kSkipSubstrings[] = {
        "winappruntime",
        "vclibs",
        "net.native",
        "microsoft.ui.xaml",
        "languageexperiencepack",
        "videoextension",
        "imageextension",
        "webmediaextensions",
        "desktopappinstaller",
        "winget.source",
        "widgetsplatformruntime",
        "client.webexperience",
        "startexperiencesapp",
        "applicationcompatibilityenhancements",
        "bingsearch",
        "crossdevice",
        "ink.handwriting",
        "storepurchaseapp",
        "xbox.tcui",
        "xboxidentityprovider",
        "xboxspeechtotextoverlay",
        "xboxgameoverlay",
        "narratorquickstart",
        "aad.brokerplugin",
        "accountscontrol",
        "lockapp",
        "cloudexperiencehost",
        "contentdeliverymanager",
        "parentalcontrols",
        "peopleexperiencehost",
        "printdialog",
        "xgpuarbeject",
    };
    for (const char* sub : kSkipSubstrings) {
        if (lowerPkgName.find(sub) != std::string::npos) {
            return true;
        }
    }
    return false;
}

std::string extractXmlAttrInTag(const std::string& tagText, const char* attrName) {
    const std::string needle = std::string(attrName) + "=\"";
    size_t pos = 0;
    while ((pos = tagText.find(needle, pos)) != std::string::npos) {
        if (pos == 0 || tagText[pos - 1] == ' ' || tagText[pos - 1] == '\t' ||
            tagText[pos - 1] == '\r' || tagText[pos - 1] == '\n') {
            const size_t valStart = pos + needle.size();
            const size_t valEnd = tagText.find('"', valStart);
            if (valEnd != std::string::npos) {
                return tagText.substr(valStart, valEnd - valStart);
            }
        }
        pos += needle.size();
    }
    return {};
}

std::wstring resolveMsixLogoAssetPng(const std::wstring& pkgRootDir, const std::string& relLogoUtf8) {
    if (pkgRootDir.empty() || relLogoUtf8.empty()) return {};
    std::wstring rel = stageUtf8ToWide(relLogoUtf8);
    for (wchar_t& wc : rel) {
        if (wc == L'/') wc = L'\\';
    }
    while (!rel.empty() && rel.front() == L'\\') rel.erase(rel.begin());

    const std::wstring full = pkgRootDir + L"\\" + rel;
    const size_t dot = full.find_last_of(L'.');
    const size_t slash = full.find_last_of(L'\\');
    if (dot == std::wstring::npos || (slash != std::wstring::npos && dot < slash)) {
        return fileExistsNotDirectoryWin(full) ? full : std::wstring{};
    }

    const std::wstring stemPath = full.substr(0, dot);
    const std::wstring ext = full.substr(dot);
    static const wchar_t* const kQualifiers[] = {
        L".targetsize-96_altform-unplated",
        L".targetsize-96_altform-lightunplated",
        L".targetsize-96",
        L".targetsize-256_altform-unplated",
        L".targetsize-256_altform-lightunplated",
        L".targetsize-256",
        L".scale-400",
        L".scale-200",
        L".targetsize-80_altform-unplated",
        L".targetsize-72_altform-unplated",
        L".targetsize-64_altform-unplated",
        L".targetsize-48_altform-unplated",
        L".targetsize-48",
        L".scale-150",
        L".scale-125",
        L".scale-100",
        L"",
    };
    for (const wchar_t* q : kQualifiers) {
        const std::wstring cand = stemPath + q + ext;
        if (fileExistsNotDirectoryWin(cand)) {
            return cand;
        }
    }
    return {};
}

bool readUtf8FileBounded(const std::wstring& path, size_t maxBytes, std::string& outContent) {
    outContent.clear();
    HANDLE hf = CreateFileW(
        path.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (hf == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER sz{};
    if (!GetFileSizeEx(hf, &sz) || sz.QuadPart <= 0 || static_cast<size_t>(sz.QuadPart) > maxBytes) {
        CloseHandle(hf);
        return false;
    }
    outContent.resize(static_cast<size_t>(sz.QuadPart));
    DWORD readBytes = 0;
    const BOOL ok = ReadFile(hf, outContent.data(), static_cast<DWORD>(outContent.size()), &readBytes, nullptr);
    CloseHandle(hf);
    if (!ok || readBytes == 0) {
        outContent.clear();
        return false;
    }
    outContent.resize(readBytes);
    return true;
}

std::string extraEnglishSearchTermsForWellKnownMsix(const std::string& lowerPkgName) {
    if (lowerPkgName == "microsoft.windowsterminal") return "windows terminal wt";
    if (lowerPkgName == "microsoft.windowscalculator") return "calculator calc";
    if (lowerPkgName == "microsoft.paint") return "paint mspaint";
    if (lowerPkgName == "windows.immersivecontrolpanel") return "settings";
    if (lowerPkgName == "microsoft.windowsnotepad") return "notepad";
    if (lowerPkgName == "microsoft.screensketch") return "snipping tool snip";
    return {};
}

void collectMsixAppsForInteractiveUser(
    const InteractiveUserIdentity& ident,
    StaticCatalogBuilder& builder) {
    const std::wstring subKeyPath = !ident.userSid.empty()
        ? (ident.userSid + L"\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages")
        : L"Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
    HKEY rootHive = !ident.userSid.empty() ? HKEY_USERS : HKEY_CURRENT_USER;

    HKEY hPackages = nullptr;
    if (RegOpenKeyExW(rootHive, subKeyPath.c_str(), 0, KEY_READ, &hPackages) != ERROR_SUCCESS || !hPackages) {
        return;
    }

    for (DWORD idx = 0; idx < 1024 && builder.entries.size() < kMaxStaticCatalogItems; ++idx) {
        wchar_t pkgFullBuf[260]{};
        DWORD pkgFullLen = 259;
        if (RegEnumKeyExW(hPackages, idx, pkgFullBuf, &pkgFullLen, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) {
            break;
        }
        const std::wstring pkgFullW(pkgFullBuf, pkgFullLen);
        const std::string pkgFullUtf8 = stageWideToUtf8(pkgFullW);
        const size_t firstUs = pkgFullUtf8.find('_');
        const size_t lastUs = pkgFullUtf8.rfind('_');
        if (firstUs == std::string::npos || lastUs == std::string::npos || firstUs == 0 || lastUs <= firstUs + 1) {
            continue;
        }
        const std::string pkgName = pkgFullUtf8.substr(0, firstUs);
        const std::string pubId = pkgFullUtf8.substr(lastUs + 1);
        const std::string lowerPkgName = stageToLowerAscii(pkgName);
        if (isNonUserMsixPackageName(lowerPkgName)) {
            continue;
        }

        HKEY hPkg = nullptr;
        if (RegOpenKeyExW(hPackages, pkgFullW.c_str(), 0, KEY_READ, &hPkg) != ERROR_SUCCESS || !hPkg) {
            continue;
        }
        const std::wstring pkgRootDir = trimWideWhitespaceAndQuotes(readRegStringValue(hPkg, L"PackageRootFolder"));
        const std::wstring manifestPath = pkgRootDir.empty() ? std::wstring{} : (pkgRootDir + L"\\AppxManifest.xml");
        std::string xml;
        if (manifestPath.empty() || !readUtf8FileBounded(manifestPath, 524288, xml)) {
            RegCloseKey(hPkg);
            continue;
        }
        if (xml.find("<Framework>true</Framework>") != std::string::npos ||
            xml.find("<ResourcePackage>true</ResourcePackage>") != std::string::npos) {
            RegCloseKey(hPkg);
            continue;
        }

        // Count launchable non-hidden `<Application>` entries in this package so multi-app MSIX
        // packages (such as Mail + Calendar sharing `HxOutlook.exe`) never collide on `matchExeLower`.
        struct ParsedMsixApp {
            std::string appIdAttr;
            std::string exeAttr;
            std::string veTag;
        };
        std::vector<ParsedMsixApp> visibleApps;
        size_t searchPos = 0;
        while (searchPos < xml.size()) {
            const size_t appOpen = xml.find("<Application", searchPos);
            if (appOpen == std::string::npos) break;
            const char afterTag = (appOpen + 12 < xml.size()) ? xml[appOpen + 12] : '\0';
            if (afterTag != ' ' && afterTag != '\t' && afterTag != '\r' && afterTag != '\n' && afterTag != '>') {
                searchPos = appOpen + 12;
                continue;
            }
            const size_t appTagEnd = xml.find('>', appOpen + 12);
            const size_t appClose = xml.find("</Application>", appOpen + 12);
            if (appTagEnd == std::string::npos || appClose == std::string::npos || appTagEnd > appClose) {
                break;
            }
            searchPos = appClose + 14;

            const std::string appOpenTag = xml.substr(appOpen, appTagEnd - appOpen + 1);
            const std::string appBody = xml.substr(appTagEnd + 1, appClose - appTagEnd - 1);
            const std::string appIdAttr = extractXmlAttrInTag(appOpenTag, "Id");
            if (appIdAttr.empty()) continue;

            size_t veOpen = appBody.find(":VisualElements");
            if (veOpen != std::string::npos) {
                while (veOpen > 0 && appBody[veOpen - 1] != '<') --veOpen;
            } else {
                veOpen = appBody.find("<VisualElements");
            }
            if (veOpen == std::string::npos) continue;
            const size_t veEnd = appBody.find('>', veOpen);
            if (veEnd == std::string::npos) continue;
            std::string veTag = appBody.substr(veOpen, veEnd - veOpen + 1);

            if (stageToLowerAscii(extractXmlAttrInTag(veTag, "AppListEntry")) == "none") {
                continue;
            }
            visibleApps.push_back(ParsedMsixApp{
                appIdAttr,
                extractXmlAttrInTag(appOpenTag, "Executable"),
                std::move(veTag),
            });
        }

        const std::wstring pkgNameW = stageUtf8ToWide(pkgName);
        const std::string pkgFamilyName = pkgName + "_" + pubId;
        const std::string pkgRootDirLower = ensureTrailingBackslashLower(
            normalizeWinPathSeparatorsLower(stageWideToUtf8(pkgRootDir)));
        const bool multiAppPackage = (visibleApps.size() > 1);

        for (const auto& parsed : visibleApps) {
            std::string displayName;
            const std::wstring capKeyPath = stageUtf8ToWide(parsed.appIdAttr) + L"\\Capabilities";
            HKEY hCap = nullptr;
            if (RegOpenKeyExW(hPkg, capKeyPath.c_str(), 0, KEY_READ, &hCap) == ERROR_SUCCESS && hCap) {
                const std::wstring capName = readRegStringValue(hCap, L"ApplicationName");
                RegCloseKey(hCap);
                displayName = resolveMsixResourceDisplayName(
                    capName, pkgFullW, pkgNameW, pkgRootDir, ident.impersonationToken);
            }
            if (displayName.empty()) {
                const std::string veDisp = extractXmlAttrInTag(parsed.veTag, "DisplayName");
                displayName = resolveMsixResourceDisplayName(
                    stageUtf8ToWide(veDisp), pkgFullW, pkgNameW, pkgRootDir, ident.impersonationToken);
            }
            if (displayName.empty() ||
                stageToLowerAscii(displayName).rfind("ms-resource:", 0) == 0 ||
                displayName[0] == '@' ||
                isNonAppShortcutLabel(displayName)) {
                continue;
            }

            std::string logoRel = extractXmlAttrInTag(parsed.veTag, "Square44x44Logo");
            if (logoRel.empty()) logoRel = extractXmlAttrInTag(parsed.veTag, "Square150x150Logo");
            if (logoRel.empty()) logoRel = extractXmlAttrInTag(parsed.veTag, "Logo");

            std::wstring exeFullW;
            if (!parsed.exeAttr.empty()) {
                std::wstring relExeW = stageUtf8ToWide(parsed.exeAttr);
                for (wchar_t& wc : relExeW) {
                    if (wc == L'/') wc = L'\\';
                }
                const std::wstring candExe = pkgRootDir + L"\\" + relExeW;
                if (fileExistsNotDirectoryWin(candExe)) {
                    exeFullW = candExe;
                }
            }

            std::wstring iconSource = resolveMsixLogoAssetPng(pkgRootDir, logoRel);
            if (iconSource.empty() && !exeFullW.empty()) {
                iconSource = exeFullW;
            }

            StaticAppEntry entry{};
            entry.displayName = std::move(displayName);
            entry.extraSearchTermsLower = extraEnglishSearchTermsForWellKnownMsix(lowerPkgName);
            if (lowerPkgName == "windows.immersivecontrolpanel") {
                entry.appId = "ms-settings:";
                if (exeFullW.empty()) {
                    const std::wstring sysSettings = pkgRootDir + L"\\SystemSettings.exe";
                    if (fileExistsNotDirectoryWin(sysSettings)) exeFullW = sysSettings;
                }
            } else {
                entry.appId = "shell:AppsFolder\\" + pkgFamilyName + "!" + parsed.appIdAttr;
            }
            entry.iconSource = !iconSource.empty() ? std::move(iconSource) : stageUtf8ToWide(entry.appId);
            if (!multiAppPackage && !exeFullW.empty()) {
                entry.matchExeLower = normalizeWinPathSeparatorsLower(stageWideToUtf8(exeFullW));
            }
            if (!multiAppPackage && !isBroadSharedContainerDirLower(pkgRootDirLower)) {
                entry.matchInstallDirLower = pkgRootDirLower;
            }
            builder.seenMsixPkgNamesLower.insert(lowerPkgName);
            builder.add(std::move(entry), true);
        }

        RegCloseKey(hPkg);
    }

    RegCloseKey(hPackages);
}

std::wstring stripIconResourceIndex(const std::wstring& rawIconSpec, const std::wstring& userProfile) {
    std::wstring s = trimWideWhitespaceAndQuotes(rawIconSpec);
    if (s.empty()) return {};
    const size_t comma = s.find_last_of(L',');
    if (comma != std::wstring::npos && comma > 3) {
        bool numericTail = true;
        for (size_t i = comma + 1; i < s.size(); ++i) {
            const wchar_t c = s[i];
            if (c != L'-' && c != L' ' && (c < L'0' || c > L'9')) {
                numericTail = false;
                break;
            }
        }
        if (numericTail) {
            s = trimWideWhitespaceAndQuotes(s.substr(0, comma));
        }
    }
    return expandInteractiveUserPath(s, userProfile);
}

bool isNonAppUninstallDisplayName(const std::string& dispName) {
    if (isNonAppShortcutLabel(dispName)) return true;
    const std::string l = stageToLowerAscii(dispName);
    if (l.find("redistributable") != std::string::npos ||
        l.find("software development kit") != std::string::npos ||
        l.find("windows sdk") != std::string::npos ||
        l.find("cuda toolkit") != std::string::npos ||
        l.find("physx") != std::string::npos ||
        l.find("frameviewsdk") != std::string::npos ||
        l.find("frameview sdk") != std::string::npos ||
        l.find("update health tools") != std::string::npos ||
        l.find("compatibility fix") != std::string::npos ||
        l.find(" runtime") != std::string::npos ||
        l.find(" driver") != std::string::npos ||
        dispName.find("驱动程序") != std::string::npos ||
        dispName.find("生成工具") != std::string::npos) {
        return true;
    }
    return false;
}

void collectAppPathsByInstallDir(
    HKEY rootHive,
    const std::wstring& subKeyPath,
    const std::wstring& userProfile,
    std::unordered_map<std::string, std::vector<std::wstring>>& outGuiExesByDirLower) {
    HKEY hAppPaths = nullptr;
    if (RegOpenKeyExW(rootHive, subKeyPath.c_str(), 0, KEY_READ, &hAppPaths) != ERROR_SUCCESS || !hAppPaths) {
        return;
    }
    for (DWORD idx = 0; idx < 512; ++idx) {
        wchar_t subBuf[260]{};
        DWORD subLen = 259;
        if (RegEnumKeyExW(hAppPaths, idx, subBuf, &subLen, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) {
            break;
        }
        HKEY hItem = nullptr;
        if (RegOpenKeyExW(hAppPaths, subBuf, 0, KEY_READ, &hItem) != ERROR_SUCCESS || !hItem) {
            continue;
        }
        const std::wstring defVal = expandInteractiveUserPath(readRegStringValue(hItem, nullptr), userProfile);
        RegCloseKey(hItem);
        if (defVal.size() < 5 || _wcsicmp(defVal.c_str() + defVal.size() - 4, L".exe") != 0) {
            continue;
        }
        const std::string utf8Path = stageWideToUtf8(defVal);
        const std::string stem = stageToLowerAscii(cleanStemName(utf8Path));
        if (isInstallerOrHelperExeStem(stem)) continue;
        if (!isWindowsGuiExecutablePathWin(defVal)) continue;

        const std::string dirLower = deriveSpecificInstallDirLower(defVal);
        if (!dirLower.empty()) {
            auto& vec = outGuiExesByDirLower[dirLower];
            bool dup = false;
            for (const auto& existing : vec) {
                if (_wcsicmp(existing.c_str(), defVal.c_str()) == 0) {
                    dup = true;
                    break;
                }
            }
            if (!dup) {
                vec.push_back(defVal);
            }
        }
    }
    RegCloseKey(hAppPaths);
}

std::wstring pickBestGuiExeInInstallDir(
    const std::wstring& installDirRaw,
    const std::string& displayName,
    bool requireExplicitNameMatch,
    const std::unordered_map<std::string, std::vector<std::wstring>>& appPathsByDirLower) {
    std::wstring dir = trimWideWhitespaceAndQuotes(installDirRaw);
    while (!dir.empty() && (dir.back() == L'\\' || dir.back() == L'/')) {
        dir.pop_back();
    }
    if (dir.empty() || !dirExistsWin(dir)) return {};

    const std::string dirLower = ensureTrailingBackslashLower(
        normalizeWinPathSeparatorsLower(stageWideToUtf8(dir)));
    if (isBroadSharedContainerDirLower(dirLower)) return {};
    if (dirLower.find("\\package cache\\") != std::string::npos ||
        dirLower.find("\\installer2\\") != std::string::npos ||
        dirLower.find("\\lib\\") != std::string::npos) {
        return {};
    }

    const size_t slash = dir.find_last_of(L"\\/");
    const std::string folderCompact = (slash != std::wstring::npos)
        ? compactIdentityToken(stageWideToUtf8(dir.substr(slash + 1)))
        : std::string{};
    const std::string dispCompact = compactIdentityToken(displayName);

    struct ExeCandidate {
        std::wstring path;
        std::string lowerStem;
        bool topLevel = true;
        bool fromAppPaths = false;
    };
    std::vector<ExeCandidate> guiExes;
    std::set<std::string> seenLowerPaths;

    if (auto apIt = appPathsByDirLower.find(dirLower); apIt != appPathsByDirLower.end()) {
        for (const auto& apExe : apIt->second) {
            const std::string apUtf8 = stageWideToUtf8(apExe);
            const std::string apKey = normalizeWinPathSeparatorsLower(apUtf8);
            if (!seenLowerPaths.insert(apKey).second) continue;
            const std::string stem = stageToLowerAscii(cleanStemName(apUtf8));
            guiExes.push_back(ExeCandidate{apExe, stem, true, true});
        }
    }

    const auto scanFlatDir = [&guiExes, &seenLowerPaths](const std::wstring& scanDir, bool isTop) {
        WIN32_FIND_DATAW fd{};
        HANDLE hf = FindFirstFileW((scanDir + L"\\*.exe").c_str(), &fd);
        if (hf == INVALID_HANDLE_VALUE) return;
        int inspected = 0;
        do {
            if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) continue;
            if (++inspected > 32) break;
            const std::wstring full = scanDir + L"\\" + fd.cFileName;
            const std::string fullUtf8 = stageWideToUtf8(full);
            const std::string fullKey = normalizeWinPathSeparatorsLower(fullUtf8);
            if (seenLowerPaths.find(fullKey) != seenLowerPaths.end()) continue;
            const std::string stem = stageToLowerAscii(cleanStemName(stageWideToUtf8(fd.cFileName)));
            if (isInstallerOrHelperExeStem(stem)) continue;
            if (!isWindowsGuiExecutablePathWin(full)) continue;
            seenLowerPaths.insert(fullKey);
            guiExes.push_back(ExeCandidate{full, stem, isTop, false});
        } while (FindNextFileW(hf, &fd));
        FindClose(hf);
    };

    scanFlatDir(dir, true);
    if (dirExistsWin(dir + L"\\bin")) {
        scanFlatDir(dir + L"\\bin", false);
    }
    if (guiExes.empty()) return {};

    int bestScore = 0;
    const ExeCandidate* bestCand = nullptr;
    const bool singleGuiExe = (guiExes.size() == 1);

    for (const auto& cand : guiExes) {
        bool isLauncherStub = false;
        const std::string stemCompact = compactIdentityToken(cand.lowerStem);
        const std::string baseCompact = stripLauncherSuffixCompact(cand.lowerStem, &isLauncherStub);

        int score = cand.topLevel ? 10 : 0;
        if (cand.fromAppPaths) score += 15;
        if (singleGuiExe) score += 20;

        if (!dispCompact.empty() && !baseCompact.empty() && baseCompact == dispCompact) {
            score += 100 + (isLauncherStub ? 8 : 0);
        } else if (!dispCompact.empty() && !stemCompact.empty() && stemCompact == dispCompact) {
            score += 95;
        } else if (!folderCompact.empty() && !baseCompact.empty() && baseCompact == folderCompact) {
            score += 75 + (isLauncherStub ? 5 : 0);
        } else if (!dispCompact.empty() && baseCompact.size() >= 3 &&
                   (dispCompact.rfind(baseCompact, 0) == 0 || baseCompact.rfind(dispCompact, 0) == 0)) {
            score += 55;
        }

        if (score > bestScore) {
            bestScore = score;
            bestCand = &cand;
        }
    }

    const int minRequiredScore = requireExplicitNameMatch ? 55 : 20;
    return (bestCand && bestScore >= minRequiredScore) ? bestCand->path : std::wstring{};
}

void collectRegistryUninstallAppsFromKey(
    HKEY rootHive,
    const std::wstring& uninstallSubKey,
    REGSAM wow64Flags,
    const std::wstring& userProfile,
    const std::unordered_map<std::string, std::vector<std::wstring>>& appPathsByDirLower,
    StaticCatalogBuilder& builder) {
    HKEY hUninst = nullptr;
    if (RegOpenKeyExW(rootHive, uninstallSubKey.c_str(), 0, KEY_READ | wow64Flags, &hUninst) != ERROR_SUCCESS || !hUninst) {
        return;
    }

    for (DWORD idx = 0; idx < 1500 && builder.entries.size() < kMaxStaticCatalogItems; ++idx) {
        wchar_t keyNameBuf[260]{};
        DWORD keyNameLen = 259;
        if (RegEnumKeyExW(hUninst, idx, keyNameBuf, &keyNameLen, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) {
            break;
        }
        HKEY hApp = nullptr;
        if (RegOpenKeyExW(hUninst, keyNameBuf, 0, KEY_READ | wow64Flags, &hApp) != ERROR_SUCCESS || !hApp) {
            continue;
        }

        DWORD sysComp = 0;
        const bool isSysComp = readRegDwordValue(hApp, L"SystemComponent", sysComp) && sysComp != 0;
        const std::wstring parentKey = readRegStringValue(hApp, L"ParentKeyName");
        const std::wstring releaseType = readRegStringValue(hApp, L"ReleaseType");
        const std::string displayName = trimAsciiWhitespace(stageWideToUtf8(readRegStringValue(hApp, L"DisplayName")));
        const std::wstring installLoc = expandInteractiveUserPath(readRegStringValue(hApp, L"InstallLocation"), userProfile);
        const std::wstring iconPath = stripIconResourceIndex(readRegStringValue(hApp, L"DisplayIcon"), userProfile);
        RegCloseKey(hApp);

        if (isSysComp || !parentKey.empty() || !releaseType.empty() || displayName.empty()) {
            continue;
        }
        if (isNonAppUninstallDisplayName(displayName)) {
            continue;
        }

        const std::string subKeyUtf8 = stageWideToUtf8(std::wstring(keyNameBuf, keyNameLen));
        if (subKeyUtf8.rfind("Steam App ", 0) == 0 && subKeyUtf8.size() > 10) {
            const std::string steamId = trimAsciiWhitespace(subKeyUtf8.substr(10));
            bool allDigits = !steamId.empty();
            for (char c : steamId) {
                if (c < '0' || c > '9') {
                    allDigits = false;
                    break;
                }
            }
            if (allDigits) {
                StaticAppEntry entry{};
                entry.displayName = displayName;
                entry.appId = "steam://rungameid/" + steamId;
                if (!iconPath.empty() && fileExistsNotDirectoryWin(iconPath)) {
                    entry.iconSource = iconPath;
                }
                if (!installLoc.empty()) {
                    const std::string locLower = ensureTrailingBackslashLower(
                        normalizeWinPathSeparatorsLower(stageWideToUtf8(installLoc)));
                    if (!isBroadSharedContainerDirLower(locLower)) {
                        entry.matchInstallDirLower = locLower;
                    }
                }
                builder.add(std::move(entry), true);
                continue;
            }
        }

        std::wstring resolvedGuiExe;
        if (iconPath.size() >= 5 &&
            _wcsicmp(iconPath.c_str() + iconPath.size() - 4, L".exe") == 0 &&
            fileExistsNotDirectoryWin(iconPath)) {
            const std::string iconStem = stageToLowerAscii(cleanStemName(stageWideToUtf8(iconPath)));
            if (!isInstallerOrHelperExeStem(iconStem) && isWindowsGuiExecutablePathWin(iconPath)) {
                resolvedGuiExe = iconPath;
            }
        }

        if (resolvedGuiExe.empty() && !installLoc.empty()) {
            resolvedGuiExe = pickBestGuiExeInInstallDir(installLoc, displayName, false, appPathsByDirLower);
        }

        if (resolvedGuiExe.empty() && !iconPath.empty()) {
            const size_t slash = iconPath.find_last_of(L"\\/");
            if (slash != std::wstring::npos) {
                const std::wstring iconParent = iconPath.substr(0, slash);
                resolvedGuiExe = pickBestGuiExeInInstallDir(iconParent, displayName, true, appPathsByDirLower);
            }
        }

        if (resolvedGuiExe.empty()) {
            continue;
        }

        StaticAppEntry entry{};
        entry.displayName = displayName;
        entry.appId = stageWideToUtf8(resolvedGuiExe);
        entry.iconSource = (!iconPath.empty() &&
                            iconPath.size() >= 5 &&
                            _wcsicmp(iconPath.c_str() + iconPath.size() - 4, L".ico") == 0 &&
                            fileExistsNotDirectoryWin(iconPath))
            ? iconPath
            : resolvedGuiExe;
        entry.matchExeLower = normalizeWinPathSeparatorsLower(entry.appId);
        if (!installLoc.empty() && dirExistsWin(installLoc)) {
            const std::string locLower = ensureTrailingBackslashLower(
                normalizeWinPathSeparatorsLower(stageWideToUtf8(installLoc)));
            if (!isBroadSharedContainerDirLower(locLower)) {
                entry.matchInstallDirLower = locLower;
            }
        }
        if (entry.matchInstallDirLower.empty()) {
            entry.matchInstallDirLower = deriveSpecificInstallDirLower(resolvedGuiExe);
        }
        builder.add(std::move(entry), true);
    }

    RegCloseKey(hUninst);
}

std::vector<StaticAppEntry> getCachedStaticAppCatalog() {
    InteractiveUserIdentity ident;
    resolveInteractiveUserIdentity(ident);
    const std::string cacheOwnerKey =
        normalizeWinPathSeparatorsLower(stageWideToUtf8(ident.profileDir)) + "|" +
        stageToLowerAscii(stageWideToUtf8(ident.userSid));
    const uint64_t nowMs = GetTickCount64();

    static std::mutex sCatMu;
    static std::string sCachedOwner;
    static uint64_t sCachedAtMs = 0;
    static std::vector<StaticAppEntry> sCachedEntries;
    {
        std::lock_guard<std::mutex> lock(sCatMu);
        if (!sCachedEntries.empty() &&
            sCachedOwner == cacheOwnerKey &&
            nowMs >= sCachedAtMs &&
            (nowMs - sCachedAtMs) < 15000) {
            return sCachedEntries;
        }
    }

    StaticCatalogBuilder builder;
    int dockCounter = 0;

    // 1. Taskbar Pinned shortcuts (Dock equivalents)
    if (!ident.profileDir.empty()) {
        const std::wstring pinnedDir =
            ident.profileDir + L"\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar";
        collectShortcutsInDir(pinnedDir, true, false, 0, ident.profileDir, dockCounter, builder);

        // 2. User Start Menu + User Desktop shortcuts (supporting OneDrive / KnownFolder redirection)
        const std::wstring userStartDir = resolveInteractiveKnownFolder(
            kKnownFolderPrograms,
            ident.impersonationToken,
            ident.profileDir + L"\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs");
        collectShortcutsInDir(userStartDir, false, false, 4, ident.profileDir, dockCounter, builder);

        const std::wstring userDesktopDir = resolveInteractiveKnownFolder(
            kKnownFolderDesktop,
            ident.impersonationToken,
            ident.profileDir + L"\\Desktop");
        collectShortcutsInDir(userDesktopDir, false, true, 1, ident.profileDir, dockCounter, builder);
    }

    // 3. Common Start Menu + Public Desktop shortcuts
    wchar_t commonPrograms[MAX_PATH]{};
    if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_COMMON_PROGRAMS, nullptr, 0, commonPrograms)) &&
        commonPrograms[0] != L'\0') {
        collectShortcutsInDir(commonPrograms, false, false, 4, ident.profileDir, dockCounter, builder);
    }
    wchar_t commonDesktop[MAX_PATH]{};
    if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_COMMON_DESKTOPDIRECTORY, nullptr, 0, commonDesktop)) &&
        commonDesktop[0] != L'\0') {
        collectShortcutsInDir(commonDesktop, false, true, 1, ident.profileDir, dockCounter, builder);
    }

    // 4. Registered MSIX / Modern Windows Apps (per-user AppModel Repository + AppxManifest.xml)
    collectMsixAppsForInteractiveUser(ident, builder);

    // 5. Fallback built-in everyday system tools ONLY when the MSIX package was absent (e.g. LTSC)
    if (!ident.profileDir.empty()) {
        wchar_t sysDir[MAX_PATH]{};
        GetSystemDirectoryW(sysDir, MAX_PATH);
        wchar_t winDir[MAX_PATH]{};
        GetWindowsDirectoryW(winDir, MAX_PATH);
        struct BuiltInCandidate {
            const char* msixPkgLower;
            std::string displayName;
            std::wstring launchTarget;
            std::wstring probeFile;
        };
        const std::vector<BuiltInCandidate> builtIns = {
            {"microsoft.windowsterminal", "Windows Terminal", ident.profileDir + L"\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe", ident.profileDir + L"\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe"},
            {"microsoft.windowscalculator", "Calculator", std::wstring(sysDir) + L"\\calc.exe", std::wstring(sysDir) + L"\\calc.exe"},
            {"microsoft.paint", "Paint", ident.profileDir + L"\\AppData\\Local\\Microsoft\\WindowsApps\\mspaint.exe", ident.profileDir + L"\\AppData\\Local\\Microsoft\\WindowsApps\\mspaint.exe"},
            {"windows.immersivecontrolpanel", "Settings", L"ms-settings:", std::wstring(winDir) + L"\\ImmersiveControlPanel\\SystemSettings.exe"},
        };
        for (const auto& bi : builtIns) {
            if (builder.seenMsixPkgNamesLower.find(bi.msixPkgLower) != builder.seenMsixPkgNamesLower.end()) {
                continue;
            }
            if (fileExistsNotDirectoryWin(bi.probeFile)) {
                StaticAppEntry se{};
                se.displayName = bi.displayName;
                se.appId = stageWideToUtf8(bi.launchTarget);
                se.iconSource = bi.probeFile;
                se.matchExeLower = normalizeWinPathSeparatorsLower(stageWideToUtf8(bi.probeFile));
                se.dockIndex = -1;
                builder.add(std::move(se), true);
            }
        }
    }

    // 6. Registry Uninstall + App Paths GUI desktop applications
    std::unordered_map<std::string, std::vector<std::wstring>> appPathsByDirLower;
    collectAppPathsByInstallDir(
        HKEY_LOCAL_MACHINE,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\App Paths",
        ident.profileDir,
        appPathsByDirLower);
    if (!ident.userSid.empty()) {
        collectAppPathsByInstallDir(
            HKEY_USERS,
            ident.userSid + L"\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths",
            ident.profileDir,
            appPathsByDirLower);
    } else {
        collectAppPathsByInstallDir(
            HKEY_CURRENT_USER,
            L"Software\\Microsoft\\Windows\\CurrentVersion\\App Paths",
            ident.profileDir,
            appPathsByDirLower);
    }

    collectRegistryUninstallAppsFromKey(
        HKEY_LOCAL_MACHINE,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        KEY_WOW64_64KEY,
        ident.profileDir,
        appPathsByDirLower,
        builder);
    collectRegistryUninstallAppsFromKey(
        HKEY_LOCAL_MACHINE,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        KEY_WOW64_32KEY,
        ident.profileDir,
        appPathsByDirLower,
        builder);
    if (!ident.userSid.empty()) {
        collectRegistryUninstallAppsFromKey(
            HKEY_USERS,
            ident.userSid + L"\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
            0,
            ident.profileDir,
            appPathsByDirLower,
            builder);
    } else {
        collectRegistryUninstallAppsFromKey(
            HKEY_CURRENT_USER,
            L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
            0,
            ident.profileDir,
            appPathsByDirLower,
            builder);
    }

    {
        std::lock_guard<std::mutex> lock(sCatMu);
        sCachedOwner = cacheOwnerKey;
        sCachedAtMs = GetTickCount64();
        sCachedEntries = builder.entries;
    }
    return builder.entries;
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
    if (lowerStem == "orbishost" || lowerStem == "orbishost-qa") {
        return false;
    }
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
        lowerStem == "onedrive.sync.service" ||
        lowerStem == "tabtip" ||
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

bool staticEntryMatchesLauncherSiblingExe(
    const StaticAppEntry& sc,
    const std::string& runningExeKeyLower,
    const std::string& runningAppStemLower) {
    if (sc.matchInstallDirLower.empty() ||
        runningExeKeyLower.rfind(sc.matchInstallDirLower, 0) != 0) {
        return false;
    }
    // Protocol entries without a concrete exe (e.g. `steam://rungameid/*` with `InstallLocation`)
    // match any live window running out of their dedicated game/tool install directory.
    if (sc.matchExeLower.empty()) {
        return sc.appId.find("://") != std::string::npos;
    }
    const std::string scStem = stageToLowerAscii(cleanStemName(sc.matchExeLower));
    bool scWasLauncher = false;
    const std::string scBase = stripLauncherSuffixCompact(scStem, &scWasLauncher);
    const std::string runBase = stripLauncherSuffixCompact(runningAppStemLower);
    if (!scBase.empty() && scBase == runBase) {
        return true;
    }
    if (scWasLauncher && scBase.size() >= 4 && runBase.rfind(scBase, 0) == 0) {
        return true;
    }
    return false;
}

} // namespace

bool isWindowsGuiExecutablePathWin(const std::wstring& exePath) {
    if (exePath.empty()) return false;
    HANDLE hf = CreateFileW(
        exePath.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (hf == INVALID_HANDLE_VALUE) return false;

    uint8_t buf[4096]{};
    DWORD bytesRead = 0;
    const BOOL ok = ReadFile(hf, buf, sizeof(buf), &bytesRead, nullptr);
    CloseHandle(hf);
    if (!ok || bytesRead < 0x100) return false;

    uint16_t mz = 0;
    std::memcpy(&mz, buf, sizeof(mz));
    if (mz != 0x5A4D) return false;

    uint32_t peOffset = 0;
    std::memcpy(&peOffset, buf + 0x3C, sizeof(peOffset));
    if (peOffset > bytesRead || bytesRead - peOffset < 0x5E) return false;

    uint32_t peSig = 0;
    std::memcpy(&peSig, buf + peOffset, sizeof(peSig));
    if (peSig != 0x00004550u) return false;

    uint16_t optMagic = 0;
    std::memcpy(&optMagic, buf + peOffset + 0x18, sizeof(optMagic));
    if (optMagic != 0x010Bu && optMagic != 0x020Bu) return false;

    uint16_t subsystem = 0;
    std::memcpy(&subsystem, buf + peOffset + 0x5C, sizeof(subsystem));
    return subsystem == IMAGE_SUBSYSTEM_WINDOWS_GUI;
}

std::string queryProcessAppUserModelIdWin(uint32_t pid) {
    if (pid <= 4) return {};
    using FnGetAumid = LONG(WINAPI*)(HANDLE, UINT32*, PWSTR);
    static const FnGetAumid sGetAumid = []() -> FnGetAumid {
        HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
        return k32 ? reinterpret_cast<FnGetAumid>(
                         reinterpret_cast<void*>(GetProcAddress(k32, "GetApplicationUserModelId")))
                   : nullptr;
    }();
    if (!sGetAumid) return {};

    HANDLE hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!hp) return {};
    wchar_t buf[260]{};
    UINT32 len = 259;
    const LONG rc = sGetAumid(hp, &len, buf);
    CloseHandle(hp);
    if (rc != ERROR_SUCCESS || buf[0] == L'\0') {
        return {};
    }
    const std::string raw = trimAsciiWhitespace(stageWideToUtf8(std::wstring(buf)));
    const size_t bang = raw.find('!');
    const size_t us = (bang != std::string::npos) ? raw.rfind('_', bang) : std::string::npos;
    if (bang == std::string::npos || bang < 3 || bang + 1 >= raw.size() ||
        us == std::string::npos || us == 0) {
        return {};
    }
    return raw;
}

std::string queryProcessAppUserModelIdLowerWin(uint32_t pid) {
    return stageToLowerAscii(queryProcessAppUserModelIdWin(pid));
}

std::string resolveCanonicalProcessBundleIdWin(
    uint32_t pid,
    const std::string& fallbackExePath) {
    const std::string rawAumid = queryProcessAppUserModelIdWin(pid);
    if (rawAumid.empty()) {
        return fallbackExePath;
    }
    const std::string lowerAumid = stageToLowerAscii(rawAumid);
    if (lowerAumid.rfind("windows.immersivecontrolpanel_", 0) == 0) {
        return "ms-settings:";
    }
    const std::string candidateSpec = "shell:AppsFolder\\" + rawAumid;
    const std::string lowerSpec = normalizeWinPathSeparatorsLower(candidateSpec);
    for (const auto& sc : getCachedStaticAppCatalog()) {
        if (normalizeWinPathSeparatorsLower(sc.appId) == lowerSpec) {
            return sc.appId;
        }
    }
    return candidateSpec;
}

bool msixAumidMatchesExePathWin(
    const std::string& targetSpec,
    const std::string& lowerNormalizedExePath,
    uint32_t candidatePid) {
    if (targetSpec.empty()) return false;
    const std::string lowerSpec = normalizeWinPathSeparatorsLower(targetSpec);
    if (lowerSpec == "ms-settings:") {
        return lowerNormalizedExePath.find("\\immersivecontrolpanel\\systemsettings.exe") != std::string::npos;
    }
    const std::string prefix = "shell:appsfolder\\";
    if (lowerSpec.rfind(prefix, 0) != 0) return false;

    const std::string aumid = lowerSpec.substr(prefix.size());
    const size_t bang = aumid.find('!');
    if (bang == std::string::npos || bang < 3) return false;

    // When a live process PID is available, compare the full kernel AUMID (`<Family>!<AppId>`)
    // so multi-app MSIX packages (e.g. Mail vs Calendar) never cross-match.
    if (candidatePid > 4) {
        const std::string procAumid = queryProcessAppUserModelIdLowerWin(candidatePid);
        if (!procAumid.empty()) {
            return procAumid == aumid;
        }
    }

    if (lowerNormalizedExePath.empty()) return false;
    const std::string family = aumid.substr(0, bang);
    const size_t us = family.rfind('_');
    if (us == std::string::npos || us == 0 || us + 1 >= family.size()) return false;

    const std::string pkgName = family.substr(0, us);
    const std::string pubId = family.substr(us + 1);
    if (pkgName == "windows.immersivecontrolpanel") {
        return lowerNormalizedExePath.find("\\immersivecontrolpanel\\") != std::string::npos;
    }

    const std::string winAppsMarker = "\\windowsapps\\" + pkgName + "_";
    const size_t pkgStart = lowerNormalizedExePath.find(winAppsMarker);
    if (pkgStart == std::string::npos) return false;

    const size_t dirStart = pkgStart + std::strlen("\\windowsapps\\");
    const size_t nextSlash = lowerNormalizedExePath.find('\\', dirStart);
    if (nextSlash == std::string::npos) return false;

    const std::string pkgFullDir = lowerNormalizedExePath.substr(dirStart, nextSlash - dirStart);
    const std::string expectedPubTail = "_" + pubId;
    return pkgFullDir.size() > expectedPubTail.size() &&
        pkgFullDir.substr(pkgFullDir.size() - expectedPubTail.size()) == expectedPubTail;
}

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

bool isOrbisHostGuiExeWin(
    const std::string& exePath,
    const std::string& appName) {
    const auto matchesHostStem = [](const std::string& s) {
        return s == "orbishost" ||
            s == "orbishost-qa" ||
            s == "orbis host" ||
            s == "orbis host qa";
    };
    const std::string exeStem = trimAsciiWhitespace(stageToLowerAscii(cleanStemName(exePath)));
    if (!exeStem.empty()) {
        return matchesHostStem(exeStem);
    }
    const std::string nameStem = trimAsciiWhitespace(stageToLowerAscii(cleanStemName(appName)));
    return matchesHostStem(nameStem);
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
    if (_wcsicmp(clsName, L"#32768") == 0 ||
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

    return ownerDisabled || isCommonDialog || ownedByStaged;
}

StageLauncherListResult queryStageLauncherWin(
    const std::string& query,
    bool includeThumbnails,
    const std::vector<std::string>& knownIconAppIds) {
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    StageLauncherListResult out{};
    const std::string lowerQ = trimAsciiWhitespace(stageToLowerAscii(query));

    std::set<std::string> exactKnownIcons;
    for (const auto& id : knownIconAppIds) {
        if (!id.empty()) {
            exactKnownIcons.insert(id);
        }
    }

    HWND fgHwnd = GetForegroundWindow();
    const DWORD selfPid = GetCurrentProcessId();
    const uint32_t interactiveSess = resolveInteractiveUserSessionIdWin();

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
                if (isProtectedFromStageQuitWin(pid, exePath, appName) &&
                    !isOrbisHostGuiExeWin(exePath, appName)) {
                    continue;
                }
                const std::string rawStemLower = stageToLowerAscii(appName);
                if (rawStemLower == "orbishost") {
                    appName = "Orbis Host";
                } else if (rawStemLower == "orbishost-qa") {
                    appName = "Orbis Host QA";
                }
                SessionProcNode node{};
                node.pid = pid;
                node.parentPid = pe.th32ParentProcessID;
                node.appName = std::move(appName);
                node.exePath = std::move(exePath);
                node.lowerPath = normalizeWinPathSeparatorsLower(node.exePath);
                node.lowerStem = rawStemLower;
                procByPid[pid] = std::move(node);
            } while (Process32NextW(hSnap, &pe));
        }
        CloseHandle(hSnap);
    }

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

    const std::vector<StaticAppEntry> staticCatalog = getCachedStaticAppCatalog();
    std::unordered_map<std::string, const StaticAppEntry*> staticByLowerId;
    staticByLowerId.reserve(staticCatalog.size());
    for (const auto& sc : staticCatalog) {
        staticByLowerId.emplace(normalizeWinPathSeparatorsLower(sc.appId), &sc);
    }

    struct RunningAppAgg {
        std::string appId;
        std::string appName;
        std::wstring iconWide;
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
        const std::string lowerWinStem = stageToLowerAscii(appName);
        if (lowerWinStem == "orbishost") {
            appName = "Orbis Host";
        } else if (lowerWinStem == "orbishost-qa") {
            appName = "Orbis Host QA";
        }

        wchar_t titleBuf[512]{};
        const int tLen = GetWindowTextW(hwnd, titleBuf, 511);
        std::string title = tLen > 0 ? stageWideToUtf8(std::wstring(titleBuf, tLen)) : "";
        if (title.empty() && appName.empty()) continue;
        if (appName.empty()) appName = title;

        const std::string fallbackId = !exePath.empty() ? exePath : (appName + "#" + std::to_string(pid));
        const std::string canonicalId = resolveCanonicalProcessBundleIdWin(pid, fallbackId);
        const std::string lowerKey = normalizeWinPathSeparatorsLower(canonicalId);
        const bool isMsixCanonical =
            lowerKey.rfind("shell:appsfolder\\", 0) == 0 || lowerKey == "ms-settings:";

        std::wstring resolvedIconWide = stageUtf8ToWide(exePath);
        if (isMsixCanonical) {
            if (auto scIt = staticByLowerId.find(lowerKey); scIt != staticByLowerId.end()) {
                appName = scIt->second->displayName;
                if (!scIt->second->iconSource.empty()) {
                    resolvedIconWide = scIt->second->iconSource;
                }
            }
        }

        auto& agg = runningByKey[lowerKey];
        if (agg.appId.empty()) {
            agg.appId = canonicalId;
            agg.appName = appName;
            agg.iconWide = std::move(resolvedIconWide);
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

        if (!agg.iconWide.empty() &&
            exactKnownIcons.find(w.bundleId) == exactKnownIcons.end()) {
            w.iconPngBase64 = extractCachedIconPngBase64(agg.iconWide);
        }
        if (includeThumbnails && !w.isMinimized && thumbCaptured < 16) {
            w.thumbnailJpegBase64 = captureWindowThumbnailJpegBase64(hwnd);
            if (!w.thumbnailJpegBase64.empty()) ++thumbCaptured;
        }

        out.windows.push_back(std::move(w));
    }

    struct BgRunningCandidate {
        std::string appId;
        std::string appName;
        std::wstring exeWide;
        uint32_t pid = 0;
        bool hasGuiOrTray = false;
    };
    std::unordered_map<std::string, BgRunningCandidate> bgProcByPath;
    for (const auto& [pid, node] : procByPid) {
        if (node.subHelperOfParent || node.lowerPath.empty()) continue;
        const std::string bgCanonicalId = resolveCanonicalProcessBundleIdWin(pid, node.exePath);
        const std::string bgLowerKey = normalizeWinPathSeparatorsLower(bgCanonicalId);
        if (runningByKey.find(bgLowerKey) != runningByKey.end() ||
            runningByKey.find(node.lowerPath) != runningByKey.end()) {
            continue;
        }

        const auto guiIt = ectx.bgGuiByPid.find(pid);
        const bool hasGuiOrTray =
            guiIt != ectx.bgGuiByPid.end() &&
            (guiIt->second.hasTraySink || guiIt->second.hasHiddenAppWindow);

        std::string displayAppName = node.appName;
        if (guiIt != ectx.bgGuiByPid.end() && !guiIt->second.bestHiddenTitle.empty()) {
            displayAppName = guiIt->second.bestHiddenTitle;
        }

        BgRunningCandidate cand{};
        cand.appId = bgCanonicalId;
        cand.appName = std::move(displayAppName);
        cand.exeWide = stageUtf8ToWide(node.exePath);
        cand.pid = pid;
        cand.hasGuiOrTray = hasGuiOrTray;

        auto existingPath = bgProcByPath.find(bgLowerKey);
        if (existingPath == bgProcByPath.end() || (!existingPath->second.hasGuiOrTray && hasGuiOrTray)) {
            bgProcByPath[bgLowerKey] = std::move(cand);
        }
    }

    // Two-pass running-process binding:
    // Pass 1 binds exact `.exe` paths across the entire catalog first so disjoint versions
    // (such as `Unity 2022` vs `Unity 6000`) or multi-app suites (`Office16\Word` vs `Excel`)
    // can NEVER have their running process stolen by another entry's fallback matcher.
    std::set<std::string> allStaticExactExes;
    for (const auto& sc : staticCatalog) {
        if (!sc.matchExeLower.empty()) {
            allStaticExactExes.insert(sc.matchExeLower);
        }
    }

    struct ResolvedStaticState {
        bool isRunning = false;
        uint32_t pid = 0;
        int windowCount = 0;
        std::string matchedRunKey;
    };
    std::vector<ResolvedStaticState> resolvedStates(staticCatalog.size());
    std::set<std::string> emittedAppKeys;
    std::set<std::string> claimedRunningKeys;

    // Pass 1: Exact path match (`appId` or `matchExeLower`)
    for (size_t i = 0; i < staticCatalog.size(); ++i) {
        const auto& sc = staticCatalog[i];
        const std::string lowerKey = normalizeWinPathSeparatorsLower(sc.appId);
        const std::string scStem = stageToLowerAscii(cleanStemName(
            !sc.matchExeLower.empty() ? sc.matchExeLower : sc.appId));

        auto runIt = runningByKey.find(lowerKey);
        if (runIt == runningByKey.end() && !sc.matchExeLower.empty()) {
            runIt = runningByKey.find(sc.matchExeLower);
        }
        if (runIt != runningByKey.end()) {
            resolvedStates[i] = {true, runIt->second.pid, runIt->second.windowCount, runIt->first};
            claimedRunningKeys.insert(runIt->first);
            continue;
        }

        if (scStem != "explorer" && scStem != "cmd" && scStem != "powershell" && scStem != "systemsettings") {
            auto bgIt = bgProcByPath.find(lowerKey);
            if (bgIt == bgProcByPath.end() && !sc.matchExeLower.empty()) {
                bgIt = bgProcByPath.find(sc.matchExeLower);
            }
            if (bgIt != bgProcByPath.end()) {
                resolvedStates[i] = {true, bgIt->second.pid, 0, bgIt->first};
                claimedRunningKeys.insert(bgIt->first);
            }
        }
    }

    // Pass 2:MSI/MSIX AUMID & same-directory launcher-stub fallback against unclaimed processes only
    for (size_t i = 0; i < staticCatalog.size(); ++i) {
        if (resolvedStates[i].isRunning) continue;
        const auto& sc = staticCatalog[i];
        const std::string scStem = stageToLowerAscii(cleanStemName(
            !sc.matchExeLower.empty() ? sc.matchExeLower : sc.appId));

        for (const auto& [rKey, rVal] : runningByKey) {
            if (claimedRunningKeys.find(rKey) != claimedRunningKeys.end()) continue;
            if (allStaticExactExes.find(rKey) != allStaticExactExes.end()) continue;
            const std::string rStem = stageToLowerAscii(rVal.appName);
            if (msixAumidMatchesExePathWin(sc.appId, rKey, rVal.pid) ||
                staticEntryMatchesLauncherSiblingExe(sc, rKey, rStem)) {
                resolvedStates[i] = {true, rVal.pid, rVal.windowCount, rKey};
                claimedRunningKeys.insert(rKey);
                break;
            }
        }

        if (!resolvedStates[i].isRunning &&
            scStem != "explorer" &&
            scStem != "cmd" &&
            scStem != "powershell" &&
            scStem != "systemsettings") {
            for (const auto& [bKey, bVal] : bgProcByPath) {
                if (claimedRunningKeys.find(bKey) != claimedRunningKeys.end()) continue;
                if (allStaticExactExes.find(bKey) != allStaticExactExes.end()) continue;
                const std::string bStem = stageToLowerAscii(cleanStemName(bVal.appId));
                if (msixAumidMatchesExePathWin(sc.appId, bKey, bVal.pid) ||
                    staticEntryMatchesLauncherSiblingExe(sc, bKey, bStem)) {
                    resolvedStates[i] = {true, bVal.pid, 0, bKey};
                    claimedRunningKeys.insert(bKey);
                    break;
                }
            }
        }
    }

    for (size_t i = 0; i < staticCatalog.size(); ++i) {
        const auto& sc = staticCatalog[i];
        const auto& st = resolvedStates[i];
        const std::string lowerKey = normalizeWinPathSeparatorsLower(sc.appId);
        if (emittedAppKeys.find(lowerKey) != emittedAppKeys.end()) continue;

        emittedAppKeys.insert(lowerKey);
        if (!sc.matchExeLower.empty()) {
            emittedAppKeys.insert(sc.matchExeLower);
        }
        if (!st.matchedRunKey.empty()) {
            emittedAppKeys.insert(st.matchedRunKey);
        }

        if (!matchesLauncherQuery(lowerQ, sc.searchKeywordsLower, sc.displayName, sc.pinyinFull, sc.pinyinInitials)) {
            continue;
        }

        StageLauncherAppInfo app{};
        app.appId = sc.appId;
        app.bundleId = !sc.canonicalBundleId.empty() ? sc.canonicalBundleId : sc.appId;
        app.appName = sc.displayName;
        app.dockIndex = sc.dockIndex;
        app.isRunning = st.isRunning;
        app.pid = st.pid;
        app.windowCount = st.windowCount;
        app.pinyinFull = sc.pinyinFull;
        app.pinyinInitials = sc.pinyinInitials;
        if (!sc.iconSource.empty()) {
            app.iconPngBase64 = stageWideToUtf8(sc.iconSource);
        }
        out.apps.push_back(std::move(app));
    }

    // 2. Append any running windowed apps not covered by the static catalog (e.g. unpacked portable .exe)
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
        if (!rVal.iconWide.empty()) {
            app.iconPngBase64 = stageWideToUtf8(rVal.iconWide);
        }
        emittedAppKeys.insert(lowerKey);
        out.apps.push_back(std::move(app));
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
        if (!bgVal.exeWide.empty()) {
            app.iconPngBase64 = stageWideToUtf8(bgVal.exeWide);
        }
        emittedAppKeys.insert(lowerKey);
        out.apps.push_back(std::move(app));
    }

    std::sort(out.apps.begin(), out.apps.end(), [](const StageLauncherAppInfo& a, const StageLauncherAppInfo& b) {
        const bool aPinned = a.dockIndex >= 0;
        const bool bPinned = b.dockIndex >= 0;
        if (aPinned != bPinned) return aPinned;
        if (aPinned && a.dockIndex != b.dockIndex) return a.dockIndex < b.dockIndex;
        if (a.isRunning != b.isRunning) return a.isRunning;
        const std::string la = stageToLowerAscii(a.appName);
        const std::string lb = stageToLowerAscii(b.appName);
        if (la != lb) return la < lb;
        return a.appName < b.appName;
    });

    if (out.apps.size() > kMaxEmittedProtocolApps) {
        out.apps.resize(kMaxEmittedProtocolApps);
    }

    for (auto& app : out.apps) {
        const std::string deferredIconPath = std::move(app.iconPngBase64);
        app.iconPngBase64.clear();
        if (!deferredIconPath.empty() &&
            exactKnownIcons.find(app.appId) == exactKnownIcons.end() &&
            exactKnownIcons.find(app.bundleId) == exactKnownIcons.end()) {
            app.iconPngBase64 = extractCachedIconPngBase64(stageUtf8ToWide(deferredIconPath));
        }
    }

    if (SUCCEEDED(comHr)) CoUninitialize();
    return out;
}

bool verifyShortcutIdentityResolutionSelfTestWin(std::string& outErr) {
    outErr.clear();
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    wchar_t tmpDir[MAX_PATH]{};
    const DWORD tmpLen = GetTempPathW(MAX_PATH, tmpDir);
    if (tmpLen == 0 || tmpLen >= MAX_PATH) {
        if (SUCCEEDED(comHr)) CoUninitialize();
        outErr = "GetTempPathW failed";
        return false;
    }

    const std::wstring baseDir =
        std::wstring(tmpDir) + L"orbis_lnk_test_" + std::to_wstring(GetCurrentProcessId());
    CreateDirectoryW(baseDir.c_str(), nullptr);
    const std::wstring fakeChromeExe = baseDir + L"\\chrome.exe";
    const std::wstring fakePythonwExe = baseDir + L"\\pythonw.exe";
    const std::wstring mainChromeLnk = baseDir + L"\\Google Chrome.lnk";
    const std::wstring pwaChromeLnk = baseDir + L"\\Orbis Docs PWA.lnk";
    const std::wstring incogChromeLnk = baseDir + L"\\Chrome Incognito.lnk";
    const std::wstring idleLnk = baseDir + L"\\IDLE (Python 3.12).lnk";

    const auto touchDummyExe = [](const std::wstring& p) -> bool {
        HANDLE hf = CreateFileW(p.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (hf == INVALID_HANDLE_VALUE) return false;
        const char bytes[4] = {'M', 'Z', 0, 0};
        DWORD written = 0;
        WriteFile(hf, bytes, sizeof(bytes), &written, nullptr);
        CloseHandle(hf);
        return true;
    };

    const auto writeLnk = [](
        const std::wstring& lnkPath,
        const std::wstring& targetPath,
        const std::wstring& args,
        const wchar_t* aumid) -> bool {
        IShellLinkW* psl = nullptr;
        if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, reinterpret_cast<void**>(&psl))) || !psl) {
            return false;
        }
        psl->SetPath(targetPath.c_str());
        psl->SetArguments(args.c_str());
        if (aumid && aumid[0] != L'\0') {
            IPropertyStore* pps = nullptr;
            if (SUCCEEDED(psl->QueryInterface(kIidPropertyStore, reinterpret_cast<void**>(&pps))) && pps) {
                PROPVARIANT pv{};
                pv.vt = VT_LPWSTR;
                pv.pwszVal = const_cast<LPWSTR>(aumid);
                pps->SetValue(kPkeyAppUserModelId, pv);
                pps->Commit();
                pps->Release();
            }
        }
        bool saved = false;
        IPersistFile* ppf = nullptr;
        if (SUCCEEDED(psl->QueryInterface(IID_IPersistFile, reinterpret_cast<void**>(&ppf))) && ppf) {
            saved = SUCCEEDED(ppf->Save(lnkPath.c_str(), TRUE));
            ppf->Release();
        }
        psl->Release();
        return saved;
    };

    const auto cleanupAll = [&]() {
        DeleteFileW(mainChromeLnk.c_str());
        DeleteFileW(pwaChromeLnk.c_str());
        DeleteFileW(incogChromeLnk.c_str());
        DeleteFileW(idleLnk.c_str());
        DeleteFileW(fakeChromeExe.c_str());
        DeleteFileW(fakePythonwExe.c_str());
        RemoveDirectoryW(baseDir.c_str());
        if (SUCCEEDED(comHr)) CoUninitialize();
    };

    if (!touchDummyExe(fakeChromeExe) ||
        !touchDummyExe(fakePythonwExe) ||
        !writeLnk(mainChromeLnk, fakeChromeExe, L"--source-shortcut-location=taskbar", L"Chrome") ||
        !writeLnk(pwaChromeLnk, fakeChromeExe, L"--profile-directory=Default --app-id=abcdef", L"Chrome._crx_abcdef") ||
        !writeLnk(incogChromeLnk, fakeChromeExe, L"--incognito", L"Chrome") ||
        !writeLnk(idleLnk, fakePythonwExe, L"\"C:\\Python312\\Lib\\idlelib\\idle.pyw\"", nullptr)) {
        cleanupAll();
        outErr = "failed to create temporary shortcut fixtures";
        return false;
    }

    std::wstring launchTarget;
    std::wstring matchExe;
    if (!resolveShortcutTargetPath(mainChromeLnk, "Google Chrome", true, L"", launchTarget, matchExe) ||
        !launchTarget.empty() ||
        _wcsicmp(matchExe.c_str(), fakeChromeExe.c_str()) != 0) {
        outErr = "main browser .lnk with --source-shortcut-location failed to bind canonical chrome.exe matchExe";
        cleanupAll();
        return false;
    }

    if (!resolveShortcutTargetPath(pwaChromeLnk, "Orbis Docs PWA", false, L"", launchTarget, matchExe) ||
        !launchTarget.empty() ||
        !matchExe.empty()) {
        outErr = "PWA browser .lnk unexpectedly bound shared chrome.exe matchExe";
        cleanupAll();
        return false;
    }

    if (!resolveShortcutTargetPath(incogChromeLnk, "Chrome Incognito", false, L"", launchTarget, matchExe) ||
        !launchTarget.empty() ||
        !matchExe.empty()) {
        outErr = "Incognito browser .lnk unexpectedly bound shared chrome.exe matchExe";
        cleanupAll();
        return false;
    }

    if (!isBrowserIsolatedAppShortcut(L"--inprivate", L"MSEdge") ||
        !isBrowserIsolatedAppShortcut(L"-private-window", L"") ||
        !isBrowserIsolatedAppShortcut(L"--guest", L"Chrome") ||
        isBrowserIsolatedAppShortcut(L"--source-shortcut-location=start-menu", L"MSEdge")) {
        outErr = "Browser privacy flag classification check failed";
        cleanupAll();
        return false;
    }

    if (!resolveShortcutTargetPath(idleLnk, "IDLE (Python 3.12)", false, L"", launchTarget, matchExe) ||
        !launchTarget.empty() ||
        !matchExe.empty()) {
        outErr = "pythonw script-runner .lnk unexpectedly bound shared pythonw.exe matchExe";
        cleanupAll();
        return false;
    }

    cleanupAll();
    return true;
}

} // namespace orbis_stage_win
