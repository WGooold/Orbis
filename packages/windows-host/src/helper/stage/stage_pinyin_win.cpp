#include "stage_win_common.h"

#include <shlobj.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstring>
#include <unordered_map>

namespace orbis_stage_win {

std::wstring stageUtf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    const int needed = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), needed);
    return out;
}

std::string stageWideToUtf8(const std::wstring& w) {
    if (w.empty()) return {};
    const int needed = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), needed, nullptr, nullptr);
    return out;
}

std::string stageToLowerAscii(std::string s) {
    for (char& c : s) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return s;
}

std::string stageBase64Encode(const uint8_t* data, size_t len) {
    static constexpr char kTable[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    for (size_t i = 0; i < len; i += 3) {
        const uint32_t b0 = data[i];
        const uint32_t b1 = (i + 1 < len) ? data[i + 1] : 0;
        const uint32_t b2 = (i + 2 < len) ? data[i + 2] : 0;
        const uint32_t triple = (b0 << 16) | (b1 << 8) | b2;
        out.push_back(kTable[(triple >> 18) & 0x3F]);
        out.push_back(kTable[(triple >> 12) & 0x3F]);
        out.push_back((i + 1 < len) ? kTable[(triple >> 6) & 0x3F] : '=');
        out.push_back((i + 2 < len) ? kTable[triple & 0x3F] : '=');
    }
    return out;
}

uint64_t stageMonotonicMs() {
    static const auto t0 = std::chrono::steady_clock::now();
    const auto now = std::chrono::steady_clock::now();
    return static_cast<uint64_t>(
        std::chrono::duration_cast<std::chrono::milliseconds>(now - t0).count());
}

std::wstring stageUserOrbisDir() {
    wchar_t prof[MAX_PATH]{};
    if (GetEnvironmentVariableW(L"USERPROFILE", prof, MAX_PATH) > 0 && prof[0] != L'\0') {
        std::wstring dir = std::wstring(prof) + L"\\.orbis";
        CreateDirectoryW(dir.c_str(), nullptr);
        return dir;
    }
    wchar_t appData[MAX_PATH]{};
    if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_PROFILE, nullptr, 0, appData)) && appData[0] != L'\0') {
        std::wstring dir = std::wstring(appData) + L"\\.orbis";
        CreateDirectoryW(dir.c_str(), nullptr);
        return dir;
    }
    wchar_t tmp[MAX_PATH]{};
    GetTempPathW(MAX_PATH, tmp);
    std::wstring dir = std::wstring(tmp) + L"orbis-stage";
    CreateDirectoryW(dir.c_str(), nullptr);
    return dir;
}

namespace {

// High-frequency desktop app, window, and menu Chinese character -> Pinyin syllable map,
// paired with GBK (CP936) phoneme boundary fallback for arbitrary Chinese characters.
const std::unordered_map<wchar_t, const char*>& commonPinyinMap() {
    static const std::unordered_map<wchar_t, const char*> kMap = {
        {L'微', "wei"}, {L'信', "xin"}, {L'企', "qi"}, {L'业', "ye"}, {L'钉', "ding"},
        {L'飞', "fei"}, {L'书', "shu"}, {L'腾', "teng"}, {L'讯', "xun"}, {L'会', "hui"},
        {L'议', "yi"}, {L'网', "wang"}, {L'易', "yi"}, {L'云', "yun"}, {L'音', "yin"},
        {L'乐', "yue"}, {L'浏', "liu"}, {L'览', "lan"}, {L'器', "qi"}, {L'谷', "gu"},
        {L'歌', "ge"}, {L'火', "huo"}, {L'狐', "hu"}, {L'资', "zi"}, {L'源', "yuan"},
        {L'管', "guan"}, {L'理', "li"}, {L'文', "wen"}, {L'件', "jian"}, {L'夹', "jia"},
        {L'记', "ji"}, {L'事', "shi"}, {L'本', "ben"}, {L'终', "zhong"}, {L'端', "duan"},
        {L'命', "ming"}, {L'令', "ling"}, {L'提', "ti"}, {L'示', "shi"}, {L'符', "fu"},
        {L'设', "she"}, {L'置', "zhi"}, {L'控', "kong"}, {L'制', "zhi"}, {L'面', "mian"},
        {L'板', "ban"}, {L'任', "ren"}, {L'务', "wu"}, {L'计', "ji"}, {L'算', "suan"},
        {L'画', "hua"}, {L'图', "tu"}, {L'截', "jie"}, {L'屏', "ping"}, {L'照', "zhao"},
        {L'片', "pian"}, {L'相', "xiang"}, {L'机', "ji"}, {L'商', "shang"}, {L'店', "dian"},
        {L'邮', "you"}, {L'箱', "xiang"}, {L'日', "ri"}, {L'历', "li"}, {L'时', "shi"},
        {L'钟', "zhong"}, {L'天', "tian"}, {L'气', "qi"}, {L'新', "xin"}, {L'建', "jian"},
        {L'打', "da"}, {L'开', "kai"}, {L'保', "bao"}, {L'存', "cun"}, {L'另', "ling"},
        {L'为', "wei"}, {L'关', "guan"}, {L'闭', "bi"}, {L'退', "tui"}, {L'出', "chu"},
        {L'编', "bian"}, {L'辑', "ji"}, {L'撤', "che"}, {L'销', "xiao"}, {L'重', "chong"},
        {L'做', "zuo"}, {L'剪', "jian"}, {L'切', "qie"}, {L'复', "fu"}, {L'粘', "zhan"},
        {L'贴', "tie"}, {L'删', "shan"}, {L'除', "chu"}, {L'全', "quan"}, {L'选', "xuan"},
        {L'查', "cha"}, {L'找', "zhao"}, {L'替', "ti"}, {L'换', "huan"}, {L'视', "shi"},
        {L'缩', "suo"}, {L'放', "fang"}, {L'格', "ge"}, {L'式', "shi"}, {L'自', "zi"},
        {L'动', "dong"}, {L'行', "hang"}, {L'字', "zi"}, {L'体', "ti"}, {L'帮', "bang"},
        {L'助', "zhu"}, {L'于', "yu"}, {L'窗', "chuang"}, {L'口', "kou"}, {L'标', "biao"},
        {L'签', "qian"}, {L'页', "ye"}, {L'历', "li"}, {L'史', "shi"}, {L'收', "shou"},
        {L'藏', "cang"}, {L'下', "xia"}, {L'载', "zai"}, {L'扩', "kuo"}, {L'展', "zhan"},
        {L'打', "da"}, {L'印', "yin"}, {L'首', "shou"}, {L'项', "xiang"}, {L'工', "gong"},
        {L'具', "ju"}, {L'调', "tiao"}, {L'试', "shi"}, {L'运', "yun"}, {L'码', "ma"},
        {L'桌', "zhuo"}, {L'百', "bai"}, {L'度', "du"}, {L'阿', "a"}, {L'里', "li"},
        {L'剪', "jian"}, {L'映', "ying"}, {L'爱', "ai"}, {L'奇', "qi"}, {L'艺', "yi"},
        {L'哔', "bi"}, {L'哩', "li"}, {L'抖', "dou"}, {L'快', "kuai"}, {L'手', "shou"},
    };
    return kMap;
}

// GB2312 Level-1 syllable boundary table for fallback initial/syllable lookup on CP936
const char* lookupGb2312Syllable(wchar_t ch) {
    char gbk[4]{};
    BOOL usedDef = FALSE;
    const int n = WideCharToMultiByte(936, 0, &ch, 1, gbk, 2, nullptr, &usedDef);
    if (n != 2 || usedDef) return nullptr;
    const uint8_t hi = static_cast<uint8_t>(gbk[0]);
    const uint8_t lo = static_cast<uint8_t>(gbk[1]);
    if (hi < 0xB0 || hi > 0xD7 || lo < 0xA1 || lo > 0xFE) return nullptr;
    const uint16_t code = static_cast<uint16_t>(hi) * 256u + lo;

    struct Entry { uint16_t start; const char* py; };
    static constexpr Entry kTable[] = {
        {0xB0A1, "a"},    {0xB0C5, "ba"},   {0xB2C1, "ca"},   {0xB4EE, "da"},
        {0xB6EA, "e"},    {0xB7A2, "fa"},   {0xB8C1, "ga"},   {0xB9FE, "ha"},
        {0xBBF7, "ji"},   {0xBFA6, "ka"},   {0xC0AC, "la"},   {0xC2E8, "ma"},
        {0xC4C3, "na"},   {0xC5B6, "o"},    {0xC5BE, "pa"},   {0xC6DA, "qi"},
        {0xC8BB, "ran"},  {0xC8F6, "sa"},   {0xCBFA, "ta"},   {0xCDDA, "wa"},
        {0xCEF4, "xi"},   {0xD1B9, "ya"},   {0xD4D1, "za"},
    };
    const char* best = nullptr;
    for (const auto& e : kTable) {
        if (code >= e.start) best = e.py;
        else break;
    }
    return best;
}

} // namespace

void computeStagePinyin(const std::string& utf8Text, std::string& outFull, std::string& outInitials) {
    outFull.clear();
    outInitials.clear();
    if (utf8Text.empty()) return;

    const std::wstring wide = stageUtf8ToWide(utf8Text);
    const auto& dict = commonPinyinMap();
    bool prevWasAlnum = false;

    for (wchar_t ch : wide) {
        if (ch >= L'A' && ch <= L'Z') {
            const char lower = static_cast<char>(ch - L'A' + 'a');
            outFull.push_back(lower);
            if (!prevWasAlnum) outInitials.push_back(lower);
            prevWasAlnum = true;
            continue;
        }
        if ((ch >= L'a' && ch <= L'z') || (ch >= L'0' && ch <= L'9')) {
            const char c = static_cast<char>(ch);
            outFull.push_back(c);
            if (!prevWasAlnum) outInitials.push_back(c);
            prevWasAlnum = true;
            continue;
        }
        prevWasAlnum = false;
        if (ch < 0x4E00 || ch > 0x9FFF) {
            continue;
        }
        const char* py = nullptr;
        if (auto it = dict.find(ch); it != dict.end()) {
            py = it->second;
        } else {
            py = lookupGb2312Syllable(ch);
        }
        if (py && py[0] != '\0') {
            outFull.append(py);
            outInitials.push_back(py[0]);
        }
    }

    if (outFull.size() > 512) outFull.resize(512);
    if (outInitials.size() > 256) outInitials.resize(256);
}

} // namespace orbis_stage_win
