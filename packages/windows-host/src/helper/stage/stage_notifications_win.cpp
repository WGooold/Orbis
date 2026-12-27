#include "stage_win_common.h"

#include <shlobj.h>
#include <shobjidl.h>
#include <wtsapi32.h>

#include <algorithm>
#include <chrono>
#include <cctype>
#include <cstring>
#include <cwctype>
#include <deque>
#include <thread>
#include <unordered_map>

namespace orbis_stage_win {

namespace {

// Minimal SQLite3 C ABI definitions resolved dynamically from System32\winsqlite3.dll.
struct sqlite3;
struct sqlite3_stmt;

constexpr int kSqliteOk = 0;
constexpr int kSqliteRow = 100;
constexpr int kSqliteOpenReadOnly = 0x00000001;
constexpr int kSqliteOpenNoMutex = 0x00008000;

using FnSqliteOpenV2 = int (__cdecl*)(const char*, sqlite3**, int, const char*);
using FnSqliteClose = int (__cdecl*)(sqlite3*);
using FnSqliteBusyTimeout = int (__cdecl*)(sqlite3*, int);
using FnSqlitePrepareV2 = int (__cdecl*)(sqlite3*, const char*, int, sqlite3_stmt**, const char**);
using FnSqliteBindInt64 = int (__cdecl*)(sqlite3_stmt*, int, int64_t);
using FnSqliteStep = int (__cdecl*)(sqlite3_stmt*);
using FnSqliteColumnInt64 = int64_t (__cdecl*)(sqlite3_stmt*, int);
using FnSqliteColumnBlob = const void* (__cdecl*)(sqlite3_stmt*, int);
using FnSqliteColumnText = const unsigned char* (__cdecl*)(sqlite3_stmt*, int);
using FnSqliteColumnBytes = int (__cdecl*)(sqlite3_stmt*, int);
using FnSqliteFinalize = int (__cdecl*)(sqlite3_stmt*);

struct WinSqliteApi {
    HMODULE module = nullptr;
    FnSqliteOpenV2 open_v2 = nullptr;
    FnSqliteClose close_db = nullptr;
    FnSqliteBusyTimeout busy_timeout = nullptr;
    FnSqlitePrepareV2 prepare_v2 = nullptr;
    FnSqliteBindInt64 bind_int64 = nullptr;
    FnSqliteStep step = nullptr;
    FnSqliteColumnInt64 column_int64 = nullptr;
    FnSqliteColumnBlob column_blob = nullptr;
    FnSqliteColumnText column_text = nullptr;
    FnSqliteColumnBytes column_bytes = nullptr;
    FnSqliteFinalize finalize = nullptr;

    bool valid() const {
        return module && open_v2 && close_db && prepare_v2 && bind_int64 &&
               step && column_int64 && column_blob && column_text && column_bytes && finalize;
    }
};

const WinSqliteApi& getWinSqliteApi() {
    static const WinSqliteApi api = []() {
        WinSqliteApi out{};
        out.module = LoadLibraryExW(L"winsqlite3.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!out.module) return out;
        out.open_v2 = reinterpret_cast<FnSqliteOpenV2>(GetProcAddress(out.module, "sqlite3_open_v2"));
        out.close_db = reinterpret_cast<FnSqliteClose>(GetProcAddress(out.module, "sqlite3_close_v2"));
        if (!out.close_db) {
            out.close_db = reinterpret_cast<FnSqliteClose>(GetProcAddress(out.module, "sqlite3_close"));
        }
        out.busy_timeout = reinterpret_cast<FnSqliteBusyTimeout>(GetProcAddress(out.module, "sqlite3_busy_timeout"));
        out.prepare_v2 = reinterpret_cast<FnSqlitePrepareV2>(GetProcAddress(out.module, "sqlite3_prepare_v2"));
        out.bind_int64 = reinterpret_cast<FnSqliteBindInt64>(GetProcAddress(out.module, "sqlite3_bind_int64"));
        out.step = reinterpret_cast<FnSqliteStep>(GetProcAddress(out.module, "sqlite3_step"));
        out.column_int64 = reinterpret_cast<FnSqliteColumnInt64>(GetProcAddress(out.module, "sqlite3_column_int64"));
        out.column_blob = reinterpret_cast<FnSqliteColumnBlob>(GetProcAddress(out.module, "sqlite3_column_blob"));
        out.column_text = reinterpret_cast<FnSqliteColumnText>(GetProcAddress(out.module, "sqlite3_column_text"));
        out.column_bytes = reinterpret_cast<FnSqliteColumnBytes>(GetProcAddress(out.module, "sqlite3_column_bytes"));
        out.finalize = reinterpret_cast<FnSqliteFinalize>(GetProcAddress(out.module, "sqlite3_finalize"));
        return out;
    }();
    return api;
}

int64_t currentEpochMillis() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

int64_t filetimeTicksToEpochMillis(int64_t ticks) {
    constexpr int64_t kWindowsToUnixEpochTicks = 116444736000000000LL;
    if (ticks <= kWindowsToUnixEpochTicks) {
        return currentEpochMillis();
    }
    const int64_t ms = (ticks - kWindowsToUnixEpochTicks) / 10000LL;
    const int64_t now = currentEpochMillis();
    if (ms <= 0 || ms > now + 86400000LL) {
        return now;
    }
    return ms;
}

void appendUtf8Codepoint(std::string& out, uint32_t cp) {
    if (cp == 0 || (cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) {
        return;
    }
    if (cp <= 0x7F) {
        out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FF) {
        out.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0xFFFF) {
        out.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else {
        out.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
}

std::string unescapeXmlText(const std::string& raw) {
    std::string out;
    out.reserve(raw.size());
    size_t i = 0;
    while (i < raw.size()) {
        if (raw[i] == '&') {
            const size_t semi = raw.find(';', i + 1);
            if (semi != std::string::npos && semi - i <= 12) {
                const std::string ent = raw.substr(i + 1, semi - i - 1);
                if (ent == "amp") {
                    out.push_back('&');
                    i = semi + 1;
                    continue;
                }
                if (ent == "lt") {
                    out.push_back('<');
                    i = semi + 1;
                    continue;
                }
                if (ent == "gt") {
                    out.push_back('>');
                    i = semi + 1;
                    continue;
                }
                if (ent == "quot") {
                    out.push_back('"');
                    i = semi + 1;
                    continue;
                }
                if (ent == "apos") {
                    out.push_back('\'');
                    i = semi + 1;
                    continue;
                }
                if (!ent.empty() && ent[0] == '#') {
                    uint32_t cp = 0;
                    bool ok = false;
                    if (ent.size() > 2 && (ent[1] == 'x' || ent[1] == 'X')) {
                        ok = true;
                        for (size_t k = 2; k < ent.size(); ++k) {
                            const char ch = ent[k];
                            uint32_t v = 0;
                            if (ch >= '0' && ch <= '9') v = static_cast<uint32_t>(ch - '0');
                            else if (ch >= 'a' && ch <= 'f') v = static_cast<uint32_t>(10 + ch - 'a');
                            else if (ch >= 'A' && ch <= 'F') v = static_cast<uint32_t>(10 + ch - 'A');
                            else { ok = false; break; }
                            cp = (cp << 4) | v;
                        }
                    } else if (ent.size() > 1) {
                        ok = true;
                        for (size_t k = 1; k < ent.size(); ++k) {
                            const char ch = ent[k];
                            if (ch < '0' || ch > '9') { ok = false; break; }
                            cp = cp * 10u + static_cast<uint32_t>(ch - '0');
                        }
                    }
                    if (ok && cp > 0) {
                        appendUtf8Codepoint(out, cp);
                        i = semi + 1;
                        continue;
                    }
                }
            }
        }
        out.push_back(raw[i]);
        ++i;
    }
    return out;
}

std::string trimUtf8Whitespace(const std::string& s) {
    size_t b = 0;
    size_t e = s.size();
    while (b < e && static_cast<unsigned char>(s[b]) <= 0x20) ++b;
    while (e > b && static_cast<unsigned char>(s[e - 1]) <= 0x20) --e;
    return s.substr(b, e - b);
}

std::string collapseSingleLineUtf8(const std::string& s, size_t maxBytes) {
    std::string out;
    out.reserve(std::min(s.size(), maxBytes));
    bool prevSpace = true;
    for (size_t i = 0; i < s.size(); ++i) {
        const unsigned char c = static_cast<unsigned char>(s[i]);
        if (c == '\r' || c == '\n' || c == '\t' || c == ' ') {
            if (!prevSpace && out.size() + 1 <= maxBytes) {
                out.push_back(' ');
                prevSpace = true;
            }
            continue;
        }
        if (c < 0x20) continue;
        // Avoid splitting a multi-byte UTF-8 sequence across maxBytes.
        size_t seqLen = 1;
        if ((c & 0xE0) == 0xC0) seqLen = 2;
        else if ((c & 0xF0) == 0xE0) seqLen = 3;
        else if ((c & 0xF8) == 0xF0) seqLen = 4;
        if (i + seqLen > s.size() || out.size() + seqLen > maxBytes) break;
        out.append(s, i, seqLen);
        i += seqLen - 1;
        prevSpace = false;
    }
    return trimUtf8Whitespace(out);
}

std::string boundMultiLineUtf8(const std::string& s, size_t maxBytes) {
    const std::string trimmed = trimUtf8Whitespace(s);
    if (trimmed.size() <= maxBytes) return trimmed;
    size_t cut = maxBytes;
    while (cut > 0 && (static_cast<unsigned char>(trimmed[cut]) & 0xC0) == 0x80) {
        --cut;
    }
    return trimUtf8Whitespace(trimmed.substr(0, cut));
}

// Opens an impersonation token for the interactive logged-in user in this session so
// `orbis-desktop-helper.exe` resolves the real user's `%LOCALAPPDATA%\Microsoft\Windows\Notifications`
// and `shell:AppsFolder` display names even when spawned as `NT AUTHORITY\SYSTEM` by `OrbisDesktopService`.
HANDLE openInteractiveUserImpersonationToken() {
    auto duplicateForImpersonation = [](HANDLE hSrc) -> HANDLE {
        if (!hSrc) return nullptr;
        HANDLE hDup = nullptr;
        if (DuplicateTokenEx(
                hSrc,
                TOKEN_QUERY | TOKEN_IMPERSONATE | TOKEN_DUPLICATE,
                nullptr,
                SecurityImpersonation,
                TokenImpersonation,
                &hDup) && hDup) {
            return hDup;
        }
        return nullptr;
    };

    HWND shellWnd = GetShellWindow();
    DWORD shellPid = 0;
    if (shellWnd && GetWindowThreadProcessId(shellWnd, &shellPid) && shellPid != 0) {
        HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, shellPid);
        if (hProc) {
            HANDLE hTok = nullptr;
            if (OpenProcessToken(hProc, TOKEN_QUERY | TOKEN_DUPLICATE, &hTok) && hTok) {
                HANDLE hImp = duplicateForImpersonation(hTok);
                CloseHandle(hTok);
                CloseHandle(hProc);
                if (hImp) return hImp;
            } else {
                CloseHandle(hProc);
            }
        }
    }

    DWORD sessionId = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &sessionId) || sessionId == 0) {
        sessionId = WTSGetActiveConsoleSessionId();
    }
    if (sessionId != 0 && sessionId != 0xFFFFFFFFu) {
        HANDLE hWtsTok = nullptr;
        if (WTSQueryUserToken(sessionId, &hWtsTok) && hWtsTok) {
            HANDLE hImp = duplicateForImpersonation(hWtsTok);
            CloseHandle(hWtsTok);
            if (hImp) return hImp;
        }
    }
    return nullptr;
}

std::wstring notificationsDirectoryPath() {
    std::wstring base;
    HANDLE hUserTok = openInteractiveUserImpersonationToken();
    if (hUserTok) {
        PWSTR userLocalAppData = nullptr;
        if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, hUserTok, &userLocalAppData)) &&
            userLocalAppData && userLocalAppData[0] != L'\0') {
            base = userLocalAppData;
            CoTaskMemFree(userLocalAppData);
        } else if (HMODULE uenv = LoadLibraryExW(L"userenv.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32)) {
            using GetProfFn = BOOL(WINAPI*)(HANDLE, LPWSTR, LPDWORD);
            if (auto fn = reinterpret_cast<GetProfFn>(
                    reinterpret_cast<void*>(GetProcAddress(uenv, "GetUserProfileDirectoryW")))) {
                wchar_t profBuf[MAX_PATH * 2]{};
                DWORD len = static_cast<DWORD>(std::size(profBuf));
                if (fn(hUserTok, profBuf, &len) && profBuf[0] != L'\0') {
                    base = std::wstring(profBuf) + L"\\AppData\\Local";
                }
            }
            FreeLibrary(uenv);
        }
        CloseHandle(hUserTok);
    }

    if (base.empty()) {
        PWSTR localAppData = nullptr;
        if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData)) && localAppData) {
            base = localAppData;
            CoTaskMemFree(localAppData);
        } else {
            wchar_t envBuf[MAX_PATH * 2]{};
            const DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", envBuf, static_cast<DWORD>(std::size(envBuf)));
            if (n > 0 && n < std::size(envBuf)) {
                base.assign(envBuf, n);
            }
        }
    }
    if (base.empty()) return L"";
    if (base.back() != L'\\' && base.back() != L'/') base.push_back(L'\\');
    return base + L"Microsoft\\Windows\\Notifications";
}

std::string fallbackFriendlyNameFromAumid(const std::string& primaryId) {
    if (primaryId.empty()) return "";
    std::string work = primaryId;
    // Strip leading {KNOWNFOLDER_GUID}\ if present.
    if (!work.empty() && work.front() == '{') {
        const size_t closeBrace = work.find('}');
        if (closeBrace != std::string::npos && closeBrace + 1 < work.size()) {
            work = work.substr(closeBrace + 1);
            while (!work.empty() && (work.front() == '\\' || work.front() == '/')) {
                work.erase(work.begin());
            }
        }
    }
    // Strip UWP package publisher suffix `_8wekyb3d8bbwe!App`.
    const size_t bang = work.find('!');
    if (bang != std::string::npos) {
        const size_t underscore = work.rfind('_', bang);
        if (underscore != std::string::npos && underscore > 0) {
            work = work.substr(0, underscore);
        } else {
            work = work.substr(0, bang);
        }
    }
    const size_t slash = work.find_last_of("\\/");
    if (slash != std::string::npos && slash + 1 < work.size()) {
        work = work.substr(slash + 1);
    }
    if (work.size() > 4) {
        const std::string tail = stageToLowerAscii(work.substr(work.size() - 4));
        if (tail == ".exe") {
            work.resize(work.size() - 4);
        }
    }
    const size_t dot = work.rfind('.');
    if (dot != std::string::npos && dot + 1 < work.size()) {
        const std::string lastSeg = work.substr(dot + 1);
        if (lastSeg.size() >= 2 && stageToLowerAscii(lastSeg) != "windows" && stageToLowerAscii(lastSeg) != "app") {
            work = lastSeg;
        }
    }
    return collapseSingleLineUtf8(work, 256);
}

std::string resolveAumidDisplayName(
    const std::string& primaryId,
    HANDLE hUserImpToken,
    std::unordered_map<std::string, std::string>& cache) {
    if (primaryId.empty()) return "";
    const auto it = cache.find(primaryId);
    if (it != cache.end()) return it->second;

    std::string resolved;
    const std::wstring wideId = stageUtf8ToWide(primaryId);
    if (!wideId.empty()) {
        const bool impersonated = (hUserImpToken != nullptr) && (ImpersonateLoggedOnUser(hUserImpToken) != FALSE);
        const std::wstring shellPath = L"shell:AppsFolder\\" + wideId;
        IShellItem* item = nullptr;
        if (SUCCEEDED(SHCreateItemFromParsingName(shellPath.c_str(), nullptr, IID_PPV_ARGS(&item))) && item) {
            PWSTR displayName = nullptr;
            if (SUCCEEDED(item->GetDisplayName(SIGDN_NORMALDISPLAY, &displayName)) && displayName) {
                resolved = collapseSingleLineUtf8(stageWideToUtf8(displayName), 256);
                CoTaskMemFree(displayName);
            }
            item->Release();
        }
        if (impersonated) {
            RevertToSelf();
        }
    }

    if (resolved.empty()) {
        resolved = fallbackFriendlyNameFromAumid(primaryId);
    }
    if (cache.size() >= 256) {
        cache.clear();
    }
    cache[primaryId] = resolved;
    return resolved;
}

bool isSelfOrbisNotification(const std::string& primaryId, const std::string& appName) {
    const std::string pLower = stageToLowerAscii(primaryId);
    if (pLower.find("com.orbis.host") != std::string::npos ||
        pLower.find("orbishost") != std::string::npos ||
        pLower.find("com.orbising.orbis") != std::string::npos) {
        return true;
    }
    const std::string aLower = stageToLowerAscii(appName);
    return aLower == "orbis" || aLower == "orbis host" || aLower == "orbis host qa";
}

} // namespace

bool parseWindowsToastXmlTexts(
    const std::string& xmlPayload,
    std::string& outTitle,
    std::string& outSubtitle,
    std::string& outBody) {
    outTitle.clear();
    outSubtitle.clear();
    outBody.clear();
    if (xmlPayload.empty()) return false;

    std::vector<std::string> mainTexts;
    std::string attributionText;

    size_t pos = 0;
    while (pos < xmlPayload.size()) {
        const size_t openTag = xmlPayload.find("<text", pos);
        if (openTag == std::string::npos) break;
        const size_t afterName = openTag + 5;
        if (afterName >= xmlPayload.size()) break;
        const char nextCh = xmlPayload[afterName];
        if (nextCh != '>' && nextCh != '/' && nextCh != ' ' && nextCh != '\t' && nextCh != '\r' && nextCh != '\n') {
            pos = afterName;
            continue;
        }
        const size_t tagEnd = xmlPayload.find('>', afterName);
        if (tagEnd == std::string::npos) break;
        // Self-closing `<text .../>` carries no inner content.
        if (tagEnd > openTag && xmlPayload[tagEnd - 1] == '/') {
            pos = tagEnd + 1;
            continue;
        }
        const std::string attrSlice = stageToLowerAscii(xmlPayload.substr(afterName, tagEnd - afterName));
        const bool isAttribution = attrSlice.find("placement=\"attribution\"") != std::string::npos ||
                                   attrSlice.find("placement='attribution'") != std::string::npos;

        const size_t contentStart = tagEnd + 1;
        size_t closeTag = contentStart;
        while (true) {
            closeTag = xmlPayload.find("</text", closeTag);
            if (closeTag == std::string::npos) break;
            const size_t afterClose = closeTag + 6;
            if (afterClose < xmlPayload.size() &&
                (xmlPayload[afterClose] == '>' || xmlPayload[afterClose] == ' ' || xmlPayload[afterClose] == '\t')) {
                break;
            }
            closeTag = afterClose;
        }
        if (closeTag == std::string::npos) break;

        std::string inner = xmlPayload.substr(contentStart, closeTag - contentStart);
        // Unwrap optional `<![CDATA[...]]>` blocks.
        const std::string cdataOpen = "<![CDATA[";
        const std::string cdataClose = "]]>";
        size_t cdPos = 0;
        std::string unwrapped;
        bool hadCdata = false;
        while ((cdPos = inner.find(cdataOpen, cdPos)) != std::string::npos) {
            const size_t endCd = inner.find(cdataClose, cdPos + cdataOpen.size());
            if (endCd == std::string::npos) break;
            hadCdata = true;
            unwrapped += inner.substr(cdPos + cdataOpen.size(), endCd - (cdPos + cdataOpen.size()));
            cdPos = endCd + cdataClose.size();
        }
        std::string clean = trimUtf8Whitespace(hadCdata ? unwrapped : unescapeXmlText(inner));
        if (!clean.empty()) {
            if (isAttribution) {
                if (attributionText.empty()) attributionText = clean;
            } else {
                mainTexts.push_back(std::move(clean));
            }
        }

        const size_t closeGt = xmlPayload.find('>', closeTag + 6);
        pos = (closeGt == std::string::npos) ? xmlPayload.size() : (closeGt + 1);
    }

    if (mainTexts.empty()) return false;

    outTitle = collapseSingleLineUtf8(mainTexts[0], 512);
    if (mainTexts.size() == 2) {
        outBody = boundMultiLineUtf8(mainTexts[1], 2048);
    } else if (mainTexts.size() >= 3) {
        outSubtitle = collapseSingleLineUtf8(mainTexts[1], 512);
        std::string joined;
        for (size_t i = 2; i < mainTexts.size(); ++i) {
            if (!joined.empty()) joined.push_back('\n');
            joined += mainTexts[i];
        }
        outBody = boundMultiLineUtf8(joined, 2048);
    }
    if (outSubtitle.empty() && !attributionText.empty() && !outBody.empty()) {
        outSubtitle = collapseSingleLineUtf8(attributionText, 512);
    }
    return !outTitle.empty();
}

struct StageNotificationsManagerWin::Impl {
    std::mutex mu;
    bool active = false;
    HANDLE stopEvent = nullptr;
    std::thread worker;
    DesktopNotificationCallback callback;
};

StageNotificationsManagerWin& StageNotificationsManagerWin::instance() {
    static StageNotificationsManagerWin inst;
    return inst;
}

StageNotificationsManagerWin::StageNotificationsManagerWin()
    : impl_(new Impl()) {}

StageNotificationsManagerWin::~StageNotificationsManagerWin() {
    teardown();
    delete impl_;
}

namespace {

bool queryCurrentMaxToastOrder(const std::string& utf8DbPath, int64_t& outMaxOrder, std::string& outError) {
    outMaxOrder = 0;
    const auto& api = getWinSqliteApi();
    if (!api.valid()) {
        outError = "winsqlite3_unavailable";
        return false;
    }
    sqlite3* db = nullptr;
    if (api.open_v2(utf8DbPath.c_str(), &db, kSqliteOpenReadOnly | kSqliteOpenNoMutex, nullptr) != kSqliteOk || !db) {
        if (db) api.close_db(db);
        outError = "wpndatabase_open_failed";
        return false;
    }
    if (api.busy_timeout) api.busy_timeout(db, 150);

    sqlite3_stmt* stmt = nullptr;
    const char* sql = "SELECT COALESCE(MAX(\"Order\"), 0) FROM Notification WHERE Type = 'toast'";
    if (api.prepare_v2(db, sql, -1, &stmt, nullptr) == kSqliteOk && stmt) {
        if (api.step(stmt) == kSqliteRow) {
            outMaxOrder = api.column_int64(stmt, 0);
        }
        api.finalize(stmt);
    }
    api.close_db(db);
    return true;
}

struct RawWpnToastRow {
    int64_t orderSeq = 0;
    int64_t notifId = 0;
    std::string primaryId;
    std::string xmlPayload;
    int64_t arrivalTicks = 0;
};

struct WpnWalSignature {
    uint8_t shmHeader[96]{};
    DWORD shmReadBytes = 0;
    uint64_t dbWriteTicks = 0;
    uint64_t dbSize = 0;

    bool operator==(const WpnWalSignature& other) const {
        return shmReadBytes == other.shmReadBytes &&
               dbWriteTicks == other.dbWriteTicks &&
               dbSize == other.dbSize &&
               std::memcmp(shmHeader, other.shmHeader, sizeof(shmHeader)) == 0;
    }
    bool operator!=(const WpnWalSignature& other) const {
        return !(*this == other);
    }
};

// Reads the 96-byte SQLite WAL-index header (`2 x 48B WalIndexHdr`) from `wpndatabase.db-shm`
// plus `wpndatabase.db` attributes. In SQLite WAL mode on NTFS, `WpnUserService` overwrites
// pre-allocated frames inside `wpndatabase.db-wal` and updates the memory-mapped `-shm` header
// (`iChange` / `mxFrame` / `aFrameCksum`) without triggering NTFS directory change notifications.
WpnWalSignature readWpnWalSignature(const std::wstring& dbWidePath, const std::wstring& shmWidePath) {
    WpnWalSignature sig{};
    WIN32_FILE_ATTRIBUTE_DATA fad{};
    if (GetFileAttributesExW(dbWidePath.c_str(), GetFileExInfoStandard, &fad)) {
        sig.dbWriteTicks =
            (static_cast<uint64_t>(fad.ftLastWriteTime.dwHighDateTime) << 32) |
            static_cast<uint64_t>(fad.ftLastWriteTime.dwLowDateTime);
        sig.dbSize =
            (static_cast<uint64_t>(fad.nFileSizeHigh) << 32) |
            static_cast<uint64_t>(fad.nFileSizeLow);
    }
    HANDLE hShm = CreateFileW(
        shmWidePath.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (hShm != INVALID_HANDLE_VALUE && hShm != nullptr) {
        DWORD got = 0;
        if (ReadFile(hShm, sig.shmHeader, sizeof(sig.shmHeader), &got, nullptr)) {
            sig.shmReadBytes = got;
        }
        CloseHandle(hShm);
    }
    return sig;
}

void queryNewToastRows(
    const std::string& utf8DbPath,
    int64_t afterOrder,
    std::vector<RawWpnToastRow>& outRows) {
    outRows.clear();
    const auto& api = getWinSqliteApi();
    if (!api.valid()) return;

    sqlite3* db = nullptr;
    if (api.open_v2(utf8DbPath.c_str(), &db, kSqliteOpenReadOnly | kSqliteOpenNoMutex, nullptr) != kSqliteOk || !db) {
        if (db) api.close_db(db);
        return;
    }
    if (api.busy_timeout) api.busy_timeout(db, 150);

    sqlite3_stmt* stmt = nullptr;
    const char* sql =
        "SELECT N.\"Order\", N.Id, COALESCE(H.PrimaryId, ''), N.Payload, COALESCE(N.ArrivalTime, 0) "
        "FROM Notification N "
        "LEFT JOIN NotificationHandler H ON N.HandlerId = H.RecordId "
        "WHERE N.Type = 'toast' AND N.\"Order\" > ?1 "
        "ORDER BY N.\"Order\" ASC "
        "LIMIT 32";

    if (api.prepare_v2(db, sql, -1, &stmt, nullptr) == kSqliteOk && stmt) {
        api.bind_int64(stmt, 1, afterOrder);
        while (api.step(stmt) == kSqliteRow) {
            RawWpnToastRow row;
            row.orderSeq = api.column_int64(stmt, 0);
            row.notifId = api.column_int64(stmt, 1);
            const unsigned char* pText = api.column_text(stmt, 2);
            const int pBytes = api.column_bytes(stmt, 2);
            if (pText && pBytes > 0) {
                row.primaryId.assign(reinterpret_cast<const char*>(pText), static_cast<size_t>(pBytes));
            }
            const void* xBlob = api.column_blob(stmt, 3);
            const int xBytes = api.column_bytes(stmt, 3);
            if (xBlob && xBytes > 0) {
                row.xmlPayload.assign(static_cast<const char*>(xBlob), static_cast<size_t>(xBytes));
                while (!row.xmlPayload.empty() && row.xmlPayload.back() == '\0') {
                    row.xmlPayload.pop_back();
                }
            }
            row.arrivalTicks = api.column_int64(stmt, 4);
            outRows.push_back(std::move(row));
        }
        api.finalize(stmt);
    }
    api.close_db(db);
}

} // namespace

bool StageNotificationsManagerWin::configure(
    bool enabled,
    DesktopNotificationCallback callback,
    std::string& outError) {
    outError.clear();
    if (!enabled) {
        teardown();
        return true;
    }

    const std::wstring notifDir = notificationsDirectoryPath();
    if (notifDir.empty()) {
        outError = "notifications_dir_not_found";
        return false;
    }
    const std::wstring dbWidePath = notifDir + L"\\wpndatabase.db";
    if (GetFileAttributesW(dbWidePath.c_str()) == INVALID_FILE_ATTRIBUTES) {
        outError = "wpndatabase_not_found";
        return false;
    }
    const std::string utf8DbPath = stageWideToUtf8(dbWidePath);
    int64_t initialMaxOrder = 0;
    if (!queryCurrentMaxToastOrder(utf8DbPath, initialMaxOrder, outError)) {
        return false;
    }

    std::lock_guard<std::mutex> lock(impl_->mu);
    if (impl_->active && impl_->worker.joinable()) {
        impl_->callback = std::move(callback);
        return true;
    }

    HANDLE stopEv = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!stopEv) {
        outError = "create_stop_event_failed";
        return false;
    }

    HANDLE changeHandle = FindFirstChangeNotificationW(
        notifDir.c_str(),
        FALSE,
        FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_FILE_NAME);
    if (changeHandle == INVALID_HANDLE_VALUE || !changeHandle) {
        CloseHandle(stopEv);
        outError = "watch_notifications_dir_failed";
        return false;
    }

    impl_->stopEvent = stopEv;
    impl_->callback = std::move(callback);
    impl_->active = true;

    impl_->worker = std::thread([this, stopEv, changeHandle, dbWidePath, utf8DbPath, initialMaxOrder]() {
        const HRESULT hrCom = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        HANDLE hUserImpTok = openInteractiveUserImpersonationToken();
        const std::wstring shmWidePath = dbWidePath + L"-shm";
        WpnWalSignature lastWalSig = readWpnWalSignature(dbWidePath, shmWidePath);
        int64_t highWaterOrder = initialMaxOrder;
        std::unordered_map<std::string, std::string> aumidNameCache;
        std::deque<std::pair<std::string, int64_t>> recentFingerprints;
        constexpr int64_t kDedupWindowMs = 2500;
        constexpr DWORD kWalShmCheckIntervalMs = 350;

        HANDLE waitHandles[2] = {stopEv, changeHandle};
        std::vector<RawWpnToastRow> rows;

        while (true) {
            const DWORD waitRc = WaitForMultipleObjects(2, waitHandles, FALSE, kWalShmCheckIntervalMs);
            if (waitRc == WAIT_OBJECT_0) {
                break;
            }
            if (waitRc == WAIT_OBJECT_0 + 1) {
                // Rearm directory notification and coalesce rapid flushes over 50ms.
                if (!FindNextChangeNotification(changeHandle)) {
                    break;
                }
                if (WaitForSingleObject(stopEv, 50) == WAIT_OBJECT_0) {
                    break;
                }
                while (WaitForSingleObject(changeHandle, 0) == WAIT_OBJECT_0) {
                    if (!FindNextChangeNotification(changeHandle)) break;
                }
            } else if (waitRc != WAIT_TIMEOUT) {
                break;
            }

            const WpnWalSignature nextWalSig = readWpnWalSignature(dbWidePath, shmWidePath);
            if (waitRc == WAIT_TIMEOUT && nextWalSig == lastWalSig) {
                continue;
            }
            lastWalSig = nextWalSig;

            queryNewToastRows(utf8DbPath, highWaterOrder, rows);
            if (rows.empty()) continue;

            const int64_t nowMs = currentEpochMillis();
            while (!recentFingerprints.empty() && nowMs - recentFingerprints.front().second > kDedupWindowMs * 4) {
                recentFingerprints.pop_front();
            }

            for (const auto& row : rows) {
                if (row.orderSeq > highWaterOrder) {
                    highWaterOrder = row.orderSeq;
                }
                std::string title, subtitle, body;
                if (!parseWindowsToastXmlTexts(row.xmlPayload, title, subtitle, body)) {
                    continue;
                }
                const std::string appName = resolveAumidDisplayName(row.primaryId, hUserImpTok, aumidNameCache);
                if (isSelfOrbisNotification(row.primaryId, appName)) {
                    continue;
                }

                const std::string fp = stageToLowerAscii(row.primaryId) + "|" + title + "|" + subtitle + "|" + body;
                bool duplicate = false;
                for (const auto& prev : recentFingerprints) {
                    if (prev.first == fp && nowMs - prev.second < kDedupWindowMs) {
                        duplicate = true;
                        break;
                    }
                }
                if (duplicate) continue;
                recentFingerprints.emplace_back(fp, nowMs);
                if (recentFingerprints.size() > 128) {
                    recentFingerprints.pop_front();
                }

                DesktopNotificationPayload ev;
                ev.notificationId = "win-wpn:" + std::to_string(row.orderSeq) + ":" + std::to_string(row.notifId);
                ev.appName = appName;
                ev.appId = collapseSingleLineUtf8(row.primaryId, 256);
                ev.title = title;
                ev.subtitle = subtitle;
                ev.body = body;
                ev.createdAtMs = filetimeTicksToEpochMillis(row.arrivalTicks);

                DesktopNotificationCallback cb;
                {
                    std::lock_guard<std::mutex> lock(impl_->mu);
                    if (!impl_->active) break;
                    cb = impl_->callback;
                }
                if (cb) {
                    cb(ev);
                }
            }
        }

        FindCloseChangeNotification(changeHandle);
        if (hUserImpTok) {
            CloseHandle(hUserImpTok);
        }
        if (SUCCEEDED(hrCom)) {
            CoUninitialize();
        }
    });

    return true;
}

bool StageNotificationsManagerWin::isActive() const {
    std::lock_guard<std::mutex> lock(impl_->mu);
    return impl_->active;
}

void StageNotificationsManagerWin::teardown() {
    std::thread toJoin;
    HANDLE stopEv = nullptr;
    {
        std::lock_guard<std::mutex> lock(impl_->mu);
        impl_->active = false;
        impl_->callback = nullptr;
        stopEv = impl_->stopEvent;
        impl_->stopEvent = nullptr;
        if (impl_->worker.joinable()) {
            toJoin = std::move(impl_->worker);
        }
    }
    if (stopEv) {
        SetEvent(stopEv);
    }
    if (toJoin.joinable()) {
        toJoin.join();
    }
    if (stopEv) {
        CloseHandle(stopEv);
    }
}

} // namespace orbis_stage_win
