// Orbis Remote Desktop & MCP Native Helper for Windows (ADR-0120)
// Speaks newline-delimited UTF-8 JSON on stdin and 8-byte "ORH" length-prefixed
// binary packets on stdout (kind=1 UTF-8 JSON, kind=2 20-byte "ORBD" media frame).

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <objbase.h>

// Define CODECAPI_* GUIDs in this translation unit before mfidl.h/strmif.h can include codecapi.h
#include <initguid.h>
#include <codecapi.h>
#undef INITGUID
#include <guiddef.h>

#include <d3d11.h>
#include <dxgi1_5.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <mferror.h>
#include <strmif.h>
#include <wtsapi32.h>
#include <dwmapi.h>
#include <shellscalingapi.h>
#include <shlobj.h>
#include <mmsystem.h>
#include <mmreg.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <oleacc.h>
#include <sddl.h>
#include <aclapi.h>
#include <tlhelp32.h>
#ifndef PSAPI_VERSION
#define PSAPI_VERSION 2
#endif
#include <psapi.h>
#include <setupapi.h>
#include <newdev.h>

#ifndef PIPE_REJECT_REMOTE_CLIENTS
#define PIPE_REJECT_REMOTE_CLIENTS 0x00000008
#endif

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000
#endif

#include <algorithm>
using std::max;
using std::min;
#include <gdiplus.h>

#include <fcntl.h>
#include <io.h>

#include <array>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <cwctype>
#include <functional>
#include <future>
#include <iomanip>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <variant>
#include <vector>

#include "stage/stage_win_common.h"
#include "stage/stage_camera_win.h"

namespace {

// CLSID_CMSH264EncoderMFT: {6CA50344-051A-4DED-9779-A43305165E35}
static const GUID kClsidCmsH264EncoderMft = {
    0x6ca50344, 0x051a, 0x4ded, {0x97, 0x79, 0xa4, 0x33, 0x05, 0x16, 0x5e, 0x35}};
// GDI+ EncoderQuality: {1D5BE4B5-FA4A-452D-9CDD-5DB35105E7EB}
static const GUID kGdipEncoderQuality = {
    0x1d5be4b5, 0xfa4a, 0x452d, {0x9c, 0xdd, 0x5d, 0xb3, 0x51, 0x05, 0xe7, 0xeb}};
constexpr UINT32 kH264ProfileBase = 66;
constexpr UINT32 kH264ProfileMain = 77;
constexpr UINT32 kH264ProfileHigh = 100;

constexpr uint8_t kPacketKindJson = 1;
constexpr uint8_t kPacketKindMedia = 2;
constexpr uint8_t kPacketKindAudio = 3;
constexpr uint8_t kCodecH264 = 1;
constexpr uint8_t kCodecJpeg = 2;
constexpr uint8_t kAudioCodecImaAdpcm = 1;
constexpr size_t kMaxPacketPayloadBytes = 8'388'608;
constexpr size_t kOrbdHeaderBytes = 20;
constexpr size_t kOrbaHeaderBytes = 16;
constexpr size_t kMaxMediaFrameBytes = 960 * 1024;
constexpr size_t kMaxAudioPacketBytes = 16 * 1024;
constexpr size_t kMaxScreenshotBytes = 2'500'000;

// Minimal RAII COM pointer compatible with both MinGW-w64 and MSVC
template <typename T>
class ComPtr {
public:
    ComPtr() = default;
    ~ComPtr() { reset(); }
    ComPtr(const ComPtr& other) : ptr_(other.ptr_) {
        if (ptr_) ptr_->AddRef();
    }
    ComPtr& operator=(const ComPtr& other) {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            if (ptr_) ptr_->AddRef();
        }
        return *this;
    }
    ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) { other.ptr_ = nullptr; }
    ComPtr& operator=(ComPtr&& other) noexcept {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            other.ptr_ = nullptr;
        }
        return *this;
    }
    void reset() {
        if (ptr_) {
            ptr_->Release();
            ptr_ = nullptr;
        }
    }
    T* get() const { return ptr_; }
    T* operator->() const { return ptr_; }
    explicit operator bool() const { return ptr_ != nullptr; }
    T** put() {
        reset();
        return &ptr_;
    }
    void attach(T* raw) {
        reset();
        ptr_ = raw;
    }
    T* detach() {
        T* tmp = ptr_;
        ptr_ = nullptr;
        return tmp;
    }

private:
    T* ptr_ = nullptr;
};

uint64_t monotonicMillis() {
    static const auto t0 = std::chrono::steady_clock::now();
    const auto now = std::chrono::steady_clock::now();
    return static_cast<uint64_t>(
        std::chrono::duration_cast<std::chrono::milliseconds>(now - t0).count());
}

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    const int needed = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), needed);
    return out;
}

std::string wideToUtf8(const std::wstring& w) {
    if (w.empty()) return {};
    const int needed = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), needed, nullptr, nullptr);
    return out;
}

std::string base64Encode(const uint8_t* data, size_t len) {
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

std::vector<uint8_t> base64Decode(const std::string& b64) {
    static constexpr int8_t kDec[256] = {
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,62,-1,63,52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-2,-1,-1,
        -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,63,
        -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    };
    std::vector<uint8_t> out;
    out.reserve((b64.size() * 3) / 4);
    uint32_t val = 0;
    int valb = -8;
    for (unsigned char c : b64) {
        const int8_t d = kDec[c];
        if (d == -1) continue;
        if (d == -2) break;
        val = (val << 6) | static_cast<uint32_t>(d);
        valb += 6;
        if (valb >= 0) {
            out.push_back(static_cast<uint8_t>((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return out;
}

// ── Minimal RFC 8259 JSON Value, Parser & Serializer ──

struct JsonValue {
    using Array = std::vector<JsonValue>;
    using Object = std::map<std::string, JsonValue>;
    std::variant<std::nullptr_t, bool, double, std::string, Array, Object> v = nullptr;

    JsonValue() = default;
    JsonValue(std::nullptr_t) : v(nullptr) {}
    JsonValue(bool b) : v(b) {}
    JsonValue(int i) : v(static_cast<double>(i)) {}
    JsonValue(int64_t i) : v(static_cast<double>(i)) {}
    JsonValue(uint32_t i) : v(static_cast<double>(i)) {}
    JsonValue(size_t i) : v(static_cast<double>(i)) {}
    JsonValue(double d) : v(d) {}
    JsonValue(const char* s) : v(std::string(s)) {}
    JsonValue(std::string s) : v(std::move(s)) {}
    JsonValue(Array a) : v(std::move(a)) {}
    JsonValue(Object o) : v(std::move(o)) {}

    bool isNull() const { return std::holds_alternative<std::nullptr_t>(v); }
    bool isBool() const { return std::holds_alternative<bool>(v); }
    bool isNumber() const { return std::holds_alternative<double>(v); }
    bool isString() const { return std::holds_alternative<std::string>(v); }
    bool isArray() const { return std::holds_alternative<Array>(v); }
    bool isObject() const { return std::holds_alternative<Object>(v); }

    bool asBool(bool def = false) const {
        return isBool() ? std::get<bool>(v) : def;
    }
    double asDouble(double def = 0.0) const {
        return isNumber() ? std::get<double>(v) : def;
    }
    int asInt(int def = 0) const {
        return isNumber() ? static_cast<int>(std::lround(std::get<double>(v))) : def;
    }
    std::string asString(const std::string& def = "") const {
        return isString() ? std::get<std::string>(v) : def;
    }
    const Array& asArray() const {
        static const Array kEmpty;
        return isArray() ? std::get<Array>(v) : kEmpty;
    }
    const Object& asObject() const {
        static const Object kEmpty;
        return isObject() ? std::get<Object>(v) : kEmpty;
    }
    const JsonValue* find(const std::string& key) const {
        if (!isObject()) return nullptr;
        const auto& obj = std::get<Object>(v);
        auto it = obj.find(key);
        return (it != obj.end()) ? &it->second : nullptr;
    }
};

class JsonParser {
public:
    explicit JsonParser(std::string src) : s_(std::move(src)) {}

    std::optional<JsonValue> parse() {
        skipWs();
        auto val = parseValue();
        if (!val) return std::nullopt;
        skipWs();
        if (pos_ != s_.size()) return std::nullopt;
        return val;
    }

private:
    std::string s_;
    size_t pos_ = 0;

    void skipWs() {
        while (pos_ < s_.size()) {
            const char c = s_[pos_];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') ++pos_;
            else break;
        }
    }

    std::optional<JsonValue> parseValue() {
        skipWs();
        if (pos_ >= s_.size()) return std::nullopt;
        const char c = s_[pos_];
        if (c == '{') return parseObject();
        if (c == '[') return parseArray();
        if (c == '"') {
            auto str = parseString();
            if (!str) return std::nullopt;
            return JsonValue(std::move(*str));
        }
        if (c == 't') {
            if (s_.compare(pos_, 4, "true") == 0) { pos_ += 4; return JsonValue(true); }
            return std::nullopt;
        }
        if (c == 'f') {
            if (s_.compare(pos_, 5, "false") == 0) { pos_ += 5; return JsonValue(false); }
            return std::nullopt;
        }
        if (c == 'n') {
            if (s_.compare(pos_, 4, "null") == 0) { pos_ += 4; return JsonValue(nullptr); }
            return std::nullopt;
        }
        if (c == '-' || (c >= '0' && c <= '9')) return parseNumber();
        return std::nullopt;
    }

    std::optional<JsonValue> parseObject() {
        ++pos_; // '{'
        JsonValue::Object obj;
        skipWs();
        if (pos_ < s_.size() && s_[pos_] == '}') { ++pos_; return JsonValue(std::move(obj)); }
        while (pos_ < s_.size()) {
            skipWs();
            if (pos_ >= s_.size() || s_[pos_] != '"') return std::nullopt;
            auto key = parseString();
            if (!key) return std::nullopt;
            skipWs();
            if (pos_ >= s_.size() || s_[pos_] != ':') return std::nullopt;
            ++pos_;
            auto val = parseValue();
            if (!val) return std::nullopt;
            obj[*key] = std::move(*val);
            skipWs();
            if (pos_ >= s_.size()) return std::nullopt;
            if (s_[pos_] == '}') { ++pos_; return JsonValue(std::move(obj)); }
            if (s_[pos_] != ',') return std::nullopt;
            ++pos_;
        }
        return std::nullopt;
    }

    std::optional<JsonValue> parseArray() {
        ++pos_; // '['
        JsonValue::Array arr;
        skipWs();
        if (pos_ < s_.size() && s_[pos_] == ']') { ++pos_; return JsonValue(std::move(arr)); }
        while (pos_ < s_.size()) {
            auto val = parseValue();
            if (!val) return std::nullopt;
            arr.push_back(std::move(*val));
            skipWs();
            if (pos_ >= s_.size()) return std::nullopt;
            if (s_[pos_] == ']') { ++pos_; return JsonValue(std::move(arr)); }
            if (s_[pos_] != ',') return std::nullopt;
            ++pos_;
        }
        return std::nullopt;
    }

    bool parseHex4(uint32_t& out) {
        if (pos_ + 4 > s_.size()) return false;
        out = 0;
        for (int i = 0; i < 4; ++i) {
            const char c = s_[pos_++];
            out <<= 4;
            if (c >= '0' && c <= '9') out |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') out |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') out |= static_cast<uint32_t>(c - 'A' + 10);
            else return false;
        }
        return true;
    }

    static void appendCodepointUtf8(std::string& out, uint32_t cp) {
        if (cp <= 0x7F) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0x10FFFF) {
            out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }

    std::optional<std::string> parseString() {
        ++pos_; // '"'
        std::string out;
        while (pos_ < s_.size()) {
            const char c = s_[pos_++];
            if (c == '"') return out;
            if (c == '\\') {
                if (pos_ >= s_.size()) return std::nullopt;
                const char esc = s_[pos_++];
                switch (esc) {
                case '"': out.push_back('"'); break;
                case '\\': out.push_back('\\'); break;
                case '/': out.push_back('/'); break;
                case 'b': out.push_back('\b'); break;
                case 'f': out.push_back('\f'); break;
                case 'n': out.push_back('\n'); break;
                case 'r': out.push_back('\r'); break;
                case 't': out.push_back('\t'); break;
                case 'u': {
                    uint32_t u1 = 0;
                    if (!parseHex4(u1)) return std::nullopt;
                    uint32_t cp = u1;
                    if (u1 >= 0xD800 && u1 <= 0xDBFF) {
                        if (pos_ + 2 <= s_.size() && s_[pos_] == '\\' && s_[pos_ + 1] == 'u') {
                            pos_ += 2;
                            uint32_t u2 = 0;
                            if (!parseHex4(u2)) return std::nullopt;
                            if (u2 >= 0xDC00 && u2 <= 0xDFFF) {
                                cp = 0x10000 + (((u1 - 0xD800) << 10) | (u2 - 0xDC00));
                            }
                        }
                    }
                    appendCodepointUtf8(out, cp);
                    break;
                }
                default:
                    return std::nullopt;
                }
            } else {
                out.push_back(c);
            }
        }
        return std::nullopt;
    }

    std::optional<JsonValue> parseNumber() {
        const size_t start = pos_;
        if (s_[pos_] == '-') ++pos_;
        while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
        if (pos_ < s_.size() && s_[pos_] == '.') {
            ++pos_;
            while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
        }
        if (pos_ < s_.size() && (s_[pos_] == 'e' || s_[pos_] == 'E')) {
            ++pos_;
            if (pos_ < s_.size() && (s_[pos_] == '+' || s_[pos_] == '-')) ++pos_;
            while (pos_ < s_.size() && s_[pos_] >= '0' && s_[pos_] <= '9') ++pos_;
        }
        const std::string token = s_.substr(start, pos_ - start);
        char* endPtr = nullptr;
        const double d = std::strtod(token.c_str(), &endPtr);
        if (!endPtr || endPtr == token.c_str()) return std::nullopt;
        return JsonValue(d);
    }
};

void serializeJsonTo(const JsonValue& val, std::string& out) {
    if (val.isNull()) {
        out += "null";
    } else if (val.isBool()) {
        out += val.asBool() ? "true" : "false";
    } else if (val.isNumber()) {
        const double d = val.asDouble();
        if (!std::isfinite(d)) {
            out += "0";
        } else {
            const double rounded = std::round(d);
            if (std::fabs(d - rounded) < 1e-9 && std::fabs(d) < 9e15) {
                out += std::to_string(static_cast<int64_t>(rounded));
            } else {
                std::ostringstream oss;
                oss << std::setprecision(10) << d;
                out += oss.str();
            }
        }
    } else if (val.isString()) {
        out.push_back('"');
        for (unsigned char c : val.asString()) {
            switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
                break;
            }
        }
        out.push_back('"');
    } else if (val.isArray()) {
        out.push_back('[');
        const auto& arr = val.asArray();
        for (size_t i = 0; i < arr.size(); ++i) {
            if (i > 0) out.push_back(',');
            serializeJsonTo(arr[i], out);
        }
        out.push_back(']');
    } else if (val.isObject()) {
        out.push_back('{');
        const auto& obj = val.asObject();
        bool first = true;
        for (const auto& [k, v] : obj) {
            if (!first) out.push_back(',');
            first = false;
            serializeJsonTo(JsonValue(k), out);
            out.push_back(':');
            serializeJsonTo(v, out);
        }
        out.push_back('}');
    }
}

std::string serializeJson(const JsonValue& val) {
    std::string out;
    out.reserve(256);
    serializeJsonTo(val, out);
    return out;
}

// ── Binary Framing ("ORH" + "ORBD") ──

std::vector<uint8_t> buildOrbdFrame(
    uint8_t codec,
    bool keyframe,
    int width,
    int height,
    int scalePercent,
    uint32_t seq,
    uint32_t timestampMs,
    const uint8_t* data,
    size_t len) {
    if (width < 1 || width > 65535 || height < 1 || height > 65535 ||
        scalePercent < 1 || scalePercent > 65535 || len < 1 ||
        len + kOrbdHeaderBytes > kMaxMediaFrameBytes) {
        return {};
    }
    std::vector<uint8_t> out(kOrbdHeaderBytes + len);
    out[0] = 0x4F; // 'O'
    out[1] = 0x52; // 'R'
    out[2] = 0x42; // 'B'
    out[3] = 0x44; // 'D'
    out[4] = codec;
    out[5] = keyframe ? 1 : 0;
    out[6] = static_cast<uint8_t>((width >> 8) & 0xFF);
    out[7] = static_cast<uint8_t>(width & 0xFF);
    out[8] = static_cast<uint8_t>((height >> 8) & 0xFF);
    out[9] = static_cast<uint8_t>(height & 0xFF);
    out[10] = static_cast<uint8_t>((scalePercent >> 8) & 0xFF);
    out[11] = static_cast<uint8_t>(scalePercent & 0xFF);
    out[12] = static_cast<uint8_t>((seq >> 24) & 0xFF);
    out[13] = static_cast<uint8_t>((seq >> 16) & 0xFF);
    out[14] = static_cast<uint8_t>((seq >> 8) & 0xFF);
    out[15] = static_cast<uint8_t>(seq & 0xFF);
    out[16] = static_cast<uint8_t>((timestampMs >> 24) & 0xFF);
    out[17] = static_cast<uint8_t>((timestampMs >> 16) & 0xFF);
    out[18] = static_cast<uint8_t>((timestampMs >> 8) & 0xFF);
    out[19] = static_cast<uint8_t>(timestampMs & 0xFF);
    std::memcpy(out.data() + kOrbdHeaderBytes, data, len);
    return out;
}

std::vector<uint8_t> buildOrbaPacket(
    uint8_t codec,
    uint8_t channels,
    int sampleRateHz,
    int sampleFrames,
    uint16_t seq,
    uint32_t timestampMs,
    const uint8_t* data,
    size_t len) {
    const int srDiv100 = sampleRateHz / 100;
    if ((channels != 1 && channels != 2) ||
        srDiv100 < 80 || srDiv100 > 1920 || srDiv100 * 100 != sampleRateHz ||
        sampleFrames < 1 || sampleFrames > 8192 || len < 1 ||
        len + kOrbaHeaderBytes > kMaxAudioPacketBytes) {
        return {};
    }
    std::vector<uint8_t> out(kOrbaHeaderBytes + len);
    out[0] = 0x4F; // 'O'
    out[1] = 0x52; // 'R'
    out[2] = 0x42; // 'B'
    out[3] = 0x41; // 'A'
    out[4] = codec;
    out[5] = channels;
    out[6] = static_cast<uint8_t>((srDiv100 >> 8) & 0xFF);
    out[7] = static_cast<uint8_t>(srDiv100 & 0xFF);
    out[8] = static_cast<uint8_t>((sampleFrames >> 8) & 0xFF);
    out[9] = static_cast<uint8_t>(sampleFrames & 0xFF);
    out[10] = static_cast<uint8_t>((seq >> 8) & 0xFF);
    out[11] = static_cast<uint8_t>(seq & 0xFF);
    out[12] = static_cast<uint8_t>((timestampMs >> 24) & 0xFF);
    out[13] = static_cast<uint8_t>((timestampMs >> 16) & 0xFF);
    out[14] = static_cast<uint8_t>((timestampMs >> 8) & 0xFF);
    out[15] = static_cast<uint8_t>(timestampMs & 0xFF);
    std::memcpy(out.data() + kOrbaHeaderBytes, data, len);
    return out;
}

class ImaAdpcmStereoEncoder {
public:
    void reset() {
        predL_ = 0;
        indexL_ = 0;
        predR_ = 0;
        indexR_ = 0;
    }

    std::vector<uint8_t> encodeStereo(const int16_t* interleavedPcm16, int sampleFrames) {
        if (!interleavedPcm16 || sampleFrames < 1) return {};
        predL_ = std::clamp(predL_, -32768, 32767);
        indexL_ = std::clamp(indexL_, 0, 88);
        predR_ = std::clamp(predR_, -32768, 32767);
        indexR_ = std::clamp(indexR_, 0, 88);

        std::vector<uint8_t> out(static_cast<size_t>(8 + sampleFrames));
        const int16_t pl = static_cast<int16_t>(predL_);
        const int16_t pr = static_cast<int16_t>(predR_);
        out[0] = static_cast<uint8_t>(pl & 0xFF);
        out[1] = static_cast<uint8_t>((pl >> 8) & 0xFF);
        out[2] = static_cast<uint8_t>(indexL_);
        out[3] = 0;
        out[4] = static_cast<uint8_t>(pr & 0xFF);
        out[5] = static_cast<uint8_t>((pr >> 8) & 0xFF);
        out[6] = static_cast<uint8_t>(indexR_);
        out[7] = 0;
        for (int i = 0; i < sampleFrames; ++i) {
            const uint8_t l = encodeSample(interleavedPcm16[i * 2], predL_, indexL_);
            const uint8_t r = encodeSample(interleavedPcm16[i * 2 + 1], predR_, indexR_);
            out[static_cast<size_t>(8 + i)] = static_cast<uint8_t>((r << 4) | l);
        }
        return out;
    }

private:
    int predL_ = 0;
    int indexL_ = 0;
    int predR_ = 0;
    int indexR_ = 0;

    static uint8_t encodeSample(int sample, int& predictor, int& stepIndex) {
        static constexpr int kIndexTable[16] = {
            -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};
        static constexpr int kStepTable[89] = {
            7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
            50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
            253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
            1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
            3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
            11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
            32767};
        const int step = kStepTable[stepIndex];
        int diff = sample - predictor;
        int sign = 0;
        if (diff < 0) {
            sign = 8;
            diff = -diff;
        }
        int code = 0;
        int vpdiff = step >> 3;
        if (diff >= step) {
            code |= 4;
            diff -= step;
            vpdiff += step;
        }
        const int halfStep = step >> 1;
        if (diff >= halfStep) {
            code |= 2;
            diff -= halfStep;
            vpdiff += halfStep;
        }
        const int quarterStep = step >> 2;
        if (diff >= quarterStep) {
            code |= 1;
            vpdiff += quarterStep;
        }
        int nextPred = (sign != 0) ? (predictor - vpdiff) : (predictor + vpdiff);
        nextPred = std::clamp(nextPred, -32768, 32767);
        predictor = nextPred;
        code |= sign;
        stepIndex = std::clamp(stepIndex + kIndexTable[code], 0, 88);
        return static_cast<uint8_t>(code & 0x0F);
    }
};

std::vector<uint8_t> buildOrhPacket(uint8_t kind, const uint8_t* payload, size_t len) {
    if (len < 1 || len > kMaxPacketPayloadBytes) return {};
    std::vector<uint8_t> out(8 + len);
    out[0] = 0x4F; // 'O'
    out[1] = 0x52; // 'R'
    out[2] = 0x48; // 'H'
    out[3] = kind;
    const uint32_t ulen = static_cast<uint32_t>(len);
    out[4] = static_cast<uint8_t>((ulen >> 24) & 0xFF);
    out[5] = static_cast<uint8_t>((ulen >> 16) & 0xFF);
    out[6] = static_cast<uint8_t>((ulen >> 8) & 0xFF);
    out[7] = static_cast<uint8_t>(ulen & 0xFF);
    std::memcpy(out.data() + 8, payload, len);
    return out;
}

class PacketWriter {
public:
    using WriteSink = std::function<bool(const uint8_t*, size_t)>;

    explicit PacketWriter(int fd) : fd_(fd) {}
    explicit PacketWriter(WriteSink customSink) : fd_(-1), customSink_(std::move(customSink)) {}

    void sendRawPacket(uint8_t kind, const uint8_t* payload, size_t len) {
        auto pkt = buildOrhPacket(kind, payload, len);
        if (pkt.empty()) return;
        std::lock_guard<std::mutex> lock(mu_);
        if (customSink_) {
            customSink_(pkt.data(), pkt.size());
            return;
        }
        size_t written = 0;
        while (written < pkt.size()) {
            const unsigned chunk = static_cast<unsigned>(
                std::min<size_t>(pkt.size() - written, 1u << 20));
            const int n = _write(fd_, pkt.data() + written, chunk);
            if (n > 0) {
                written += static_cast<size_t>(n);
            } else {
                break;
            }
        }
    }

    void sendJson(const JsonValue& obj) {
        const std::string s = serializeJson(obj);
        sendRawPacket(kPacketKindJson, reinterpret_cast<const uint8_t*>(s.data()), s.size());
    }

    void sendOk(const std::string& id, JsonValue result) {
        JsonValue::Object env;
        env["id"] = id;
        env["ok"] = true;
        env["result"] = std::move(result);
        sendJson(JsonValue(std::move(env)));
    }

    void sendError(const std::string& id, const std::string& err) {
        JsonValue::Object env;
        env["id"] = id;
        env["ok"] = false;
        env["error"] = err;
        sendJson(JsonValue(std::move(env)));
    }

    bool sendMedia(
        uint8_t codec,
        bool keyframe,
        int width,
        int height,
        int scalePercent,
        uint32_t seq,
        uint32_t timestampMs,
        const uint8_t* encoded,
        size_t len) {
        auto orbd = buildOrbdFrame(codec, keyframe, width, height, scalePercent, seq, timestampMs, encoded, len);
        if (orbd.empty()) return false;
        sendRawPacket(kPacketKindMedia, orbd.data(), orbd.size());
        return true;
    }

    bool sendAudio(
        uint8_t codec,
        uint8_t channels,
        int sampleRateHz,
        int sampleFrames,
        uint16_t seq,
        uint32_t timestampMs,
        const uint8_t* encoded,
        size_t len) {
        auto orba = buildOrbaPacket(codec, channels, sampleRateHz, sampleFrames, seq, timestampMs, encoded, len);
        if (orba.empty()) return false;
        sendRawPacket(kPacketKindAudio, orba.data(), orba.size());
        return true;
    }

private:
    int fd_;
    WriteSink customSink_;
    std::mutex mu_;
};

// ── DPI & Secure Desktop / Winlogon Switching Helper ──

void enablePerMonitorDpiAwareness() {
    if (HMODULE user32 = GetModuleHandleW(L"user32.dll")) {
        using SetDpiCtxFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
        auto fn = reinterpret_cast<SetDpiCtxFn>(
            reinterpret_cast<void*>(GetProcAddress(user32, "SetProcessDpiAwarenessContext")));
        if (fn && fn(reinterpret_cast<DPI_AWARENESS_CONTEXT>(-4))) { // PER_MONITOR_AWARE_V2
            return;
        }
    }
    if (HMODULE shcore = LoadLibraryW(L"shcore.dll")) {
        using SetDpiFn = HRESULT(WINAPI*)(PROCESS_DPI_AWARENESS);
        auto fn = reinterpret_cast<SetDpiFn>(
            reinterpret_cast<void*>(GetProcAddress(shcore, "SetProcessDpiAwareness")));
        if (fn && SUCCEEDED(fn(PROCESS_PER_MONITOR_DPI_AWARE))) {
            return;
        }
    }
    SetProcessDPIAware();
}

std::wstring queryDesktopName(HDESK desk) {
    if (!desk) return {};
    DWORD bytes = 0;
    GetUserObjectInformationW(desk, UOI_NAME, nullptr, 0, &bytes);
    if (bytes < sizeof(wchar_t)) return {};
    std::vector<wchar_t> buf((bytes / sizeof(wchar_t)) + 2, L'\0');
    if (!GetUserObjectInformationW(desk, UOI_NAME, buf.data(), bytes, &bytes)) {
        return {};
    }
    return std::wstring(buf.data());
}

struct WinProcPrivilege {
    DWORD integrityRid = 0x2000; // Medium default
    bool uiAccess = false;
    bool valid = false;
};

WinProcPrivilege queryProcessTokenPrivilege(HANDLE hProcess) {
    WinProcPrivilege out{};
    HANDLE hToken = nullptr;
    if (!OpenProcessToken(hProcess, TOKEN_QUERY, &hToken) || !hToken) {
        return out;
    }
    alignas(TOKEN_MANDATORY_LABEL) BYTE buf[sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE]{};
    DWORD retLen = 0;
    if (GetTokenInformation(hToken, TokenIntegrityLevel, buf, sizeof(buf), &retLen)) {
        const auto* tml = reinterpret_cast<const TOKEN_MANDATORY_LABEL*>(buf);
        if (tml->Label.Sid && IsValidSid(tml->Label.Sid)) {
            const UCHAR count = *GetSidSubAuthorityCount(tml->Label.Sid);
            if (count > 0) {
                out.integrityRid = *GetSidSubAuthority(tml->Label.Sid, count - 1);
                out.valid = true;
            }
        }
    }
    DWORD uiAcc = 0;
    DWORD uiLen = 0;
    if (GetTokenInformation(hToken, TokenUIAccess, &uiAcc, sizeof(uiAcc), &uiLen)) {
        out.uiAccess = (uiAcc != 0);
    }
    CloseHandle(hToken);
    return out;
}

const WinProcPrivilege& getSelfPrivilege() {
    static const WinProcPrivilege kSelf = queryProcessTokenPrivilege(GetCurrentProcess());
    return kSelf;
}

std::wstring queryTokenUserSidString(HANDLE hToken) {
    DWORD needed = 0;
    GetTokenInformation(hToken, TokenUser, nullptr, 0, &needed);
    if (needed == 0) return {};
    std::vector<BYTE> buf(needed, 0);
    if (!GetTokenInformation(hToken, TokenUser, buf.data(), needed, &needed)) return {};
    const auto* tu = reinterpret_cast<const TOKEN_USER*>(buf.data());
    if (!tu->User.Sid || !IsValidSid(tu->User.Sid)) return {};
    LPWSTR sidStr = nullptr;
    if (!ConvertSidToStringSidW(tu->User.Sid, &sidStr) || !sidStr) return {};
    std::wstring out(sidStr);
    LocalFree(sidStr);
    return out;
}

std::mutex gSessionClientSidMu;
std::wstring gAllowedSessionClientSid;

/// Switches the calling thread onto the active input desktop (e.g., WinSta0\Default or
/// WinSta0\Winlogon during UAC / Lock Screen when running under LocalSystem).
/// Throttled to once per 200ms per thread unless `force` is true to avoid per-mouse-packet kernel lock churn.
bool syncThreadInputDesktop(bool force = false) {
    thread_local HDESK sOwnedDesktop = nullptr;
    thread_local uint64_t sLastSyncMs = 0;
    thread_local bool sLastOk = false;

    const uint64_t nowMs = monotonicMillis();
    if (!force && sLastOk && (nowMs - sLastSyncMs < 200)) {
        return true;
    }
    sLastSyncMs = nowMs;

    HDESK inputDesk = OpenInputDesktop(0, FALSE, GENERIC_ALL);
    if (!inputDesk) {
        inputDesk = OpenInputDesktop(
            0,
            FALSE,
            DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS | DESKTOP_SWITCHDESKTOP |
                DESKTOP_HOOKCONTROL | DESKTOP_JOURNALPLAYBACK);
    }
    if (!inputDesk) {
        sLastOk = false;
        return false;
    }

    HDESK currentDesk = GetThreadDesktop(GetCurrentThreadId());
    const std::wstring inputName = queryDesktopName(inputDesk);
    const std::wstring currentName = queryDesktopName(currentDesk);
    if (!inputName.empty() && inputName == currentName) {
        CloseDesktop(inputDesk);
        sLastOk = true;
        return true;
    }

    if (SetThreadDesktop(inputDesk)) {
        if (sOwnedDesktop) {
            CloseDesktop(sOwnedDesktop);
        }
        sOwnedDesktop = inputDesk;
        sLastOk = true;
        return true;
    }

    CloseDesktop(inputDesk);
    sLastOk = !currentName.empty();
    return sLastOk;
}

bool queryCurrentSessionConnectState(WTS_CONNECTSTATE_CLASS& outState) {
    WTS_CONNECTSTATE_CLASS* statePtr = nullptr;
    DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSConnectState,
            reinterpret_cast<LPWSTR*>(&statePtr),
            &bytes) ||
        !statePtr) {
        return false;
    }
    outState = *statePtr;
    WTSFreeMemory(statePtr);
    return true;
}

std::wstring queryCurrentSessionUserSid() {
    {
        std::lock_guard<std::mutex> lock(gSessionClientSidMu);
        if (!gAllowedSessionClientSid.empty()) {
            return gAllowedSessionClientSid;
        }
    }
    DWORD selfSess = 0;
    if (ProcessIdToSessionId(GetCurrentProcessId(), &selfSess) && selfSess != 0) {
        HANDLE hUserTok = nullptr;
        if (WTSQueryUserToken(selfSess, &hUserTok) && hUserTok) {
            std::wstring sid = queryTokenUserSidString(hUserTok);
            CloseHandle(hUserTok);
            if (!sid.empty()) return sid;
        }
    }
    HANDLE hProcTok = nullptr;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &hProcTok) && hProcTok) {
        std::wstring sid = queryTokenUserSidString(hProcTok);
        CloseHandle(hProcTok);
        if (_wcsicmp(sid.c_str(), L"S-1-5-18") != 0) {
            return sid;
        }
    }
    return {};
}

/// Reattaches a session left in `WTSDisconnected` (after closing Windows `mstsc` RDP) back onto the
/// local physical console when running as `LocalSystem` and no other interactive user owns the console.
bool tryReattachDisconnectedSessionToConsole() {
    if (getSelfPrivilege().integrityRid < SECURITY_MANDATORY_SYSTEM_RID) {
        return false;
    }
    static std::atomic<uint64_t> sLastAttemptMs{0};
    const uint64_t nowMs = monotonicMillis();
    const uint64_t prevMs = sLastAttemptMs.load(std::memory_order_relaxed);
    if (prevMs != 0 && nowMs - prevMs < 2500) {
        return false;
    }
    sLastAttemptMs.store(nowMs, std::memory_order_relaxed);

    DWORD selfSess = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &selfSess) || selfSess == 0) {
        return false;
    }
    const DWORD consoleSess = WTSGetActiveConsoleSessionId();
    if (consoleSess == 0xFFFFFFFFu || consoleSess == 0 || consoleSess == selfSess) {
        return false;
    }

    const std::wstring selfUserSid = queryCurrentSessionUserSid();
    if (selfUserSid.empty()) {
        return false;
    }

    HANDLE hConsoleTok = nullptr;
    if (WTSQueryUserToken(consoleSess, &hConsoleTok) && hConsoleTok) {
        const std::wstring consoleSid = queryTokenUserSidString(hConsoleTok);
        CloseHandle(hConsoleTok);
        if (consoleSid.empty() || _wcsicmp(consoleSid.c_str(), selfUserSid.c_str()) != 0) {
            return false;
        }
    } else if (GetLastError() != ERROR_NO_TOKEN) {
        return false;
    }

    static HMODULE sWinsta = LoadLibraryW(L"winsta.dll");
    using WinStationConnectWFn = BOOLEAN(WINAPI*)(HANDLE, ULONG, ULONG, PWSTR, BOOLEAN);
    static auto sConnectFn = sWinsta
        ? reinterpret_cast<WinStationConnectWFn>(
              reinterpret_cast<void*>(GetProcAddress(sWinsta, "WinStationConnectW")))
        : nullptr;
    if (!sConnectFn) {
        return false;
    }
    wchar_t emptyPwd[] = L"";
    return sConnectFn(nullptr, selfSess, consoleSess, emptyPwd, TRUE) != FALSE;
}

struct WinInputDesktopState {
    bool deskOk = false;
    bool sessionLocked = false;
    std::string blocker;
};

WinInputDesktopState inspectWindowsInputDesktopState(bool forceSync = true) {
    WinInputDesktopState out{};
    WTS_CONNECTSTATE_CLASS connState = WTSActive;
    bool hasConnState = queryCurrentSessionConnectState(connState);
    if (hasConnState && connState == WTSDisconnected) {
        if (tryReattachDisconnectedSessionToConsole()) {
            Sleep(80);
            hasConnState = queryCurrentSessionConnectState(connState);
        }
    }

    out.deskOk = syncThreadInputDesktop(forceSync);
    if (out.deskOk) {
        std::wstring deskName;
        if (HDESK probeDesk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS)) {
            deskName = queryDesktopName(probeDesk);
            CloseDesktop(probeDesk);
        } else {
            deskName = queryDesktopName(GetThreadDesktop(GetCurrentThreadId()));
        }
        out.sessionLocked = !deskName.empty() && _wcsicmp(deskName.c_str(), L"Default") != 0;
        return out;
    }

    out.sessionLocked = true;
    if (hasConnState && connState == WTSDisconnected) {
        out.blocker = "rdp_session_disconnected";
    } else {
        out.blocker = "secure_desktop_service_required";
    }
    return out;
}

// ── Display Enumeration ──

struct DisplayInfo {
    HMONITOR hMonitor = nullptr;
    std::wstring deviceName;
    std::string id;
    std::string name;
    int width = 1920;          // logical width
    int height = 1080;         // logical height
    int physicalWidth = 1920;  // physical pixels
    int physicalHeight = 1080; // physical pixels
    double scaleFactor = 1.0;
    int originX = 0;           // logical originX
    int originY = 0;           // logical originY
    int physLeft = 0;
    int physTop = 0;
    bool isPrimary = false;
    int refreshHz = 60;

    int scalePercent() const {
        return std::clamp(static_cast<int>(std::lround(scaleFactor * 100.0)), 1, 65535);
    }

    JsonValue toJson() const {
        JsonValue::Object o;
        o["id"] = id;
        o["name"] = name;
        o["width"] = width;
        o["height"] = height;
        o["physicalWidth"] = physicalWidth;
        o["physicalHeight"] = physicalHeight;
        o["scaleFactor"] = scaleFactor;
        o["originX"] = originX;
        o["originY"] = originY;
        o["isPrimary"] = isPrimary;
        if (refreshHz > 0) {
            o["refreshHz"] = refreshHz;
        }
        return JsonValue(std::move(o));
    }
};

double queryMonitorScaleFactor(HMONITOR hMon) {
    static HMODULE sShcore = LoadLibraryW(L"shcore.dll");
    using GetDpiFn = HRESULT(WINAPI*)(HMONITOR, MONITOR_DPI_TYPE, UINT*, UINT*);
    static auto sGetDpi = sShcore
        ? reinterpret_cast<GetDpiFn>(reinterpret_cast<void*>(GetProcAddress(sShcore, "GetDpiForMonitor")))
        : nullptr;
    if (sGetDpi) {
        UINT dpiX = 96, dpiY = 96;
        if (SUCCEEDED(sGetDpi(hMon, MDT_EFFECTIVE_DPI, &dpiX, &dpiY)) && dpiX > 0) {
            return std::clamp(std::round((static_cast<double>(dpiX) / 96.0) * 100.0) / 100.0, 0.5, 16.0);
        }
    }
    HDC hdc = GetDC(nullptr);
    int dpi = hdc ? GetDeviceCaps(hdc, LOGPIXELSX) : 96;
    if (hdc) ReleaseDC(nullptr, hdc);
    if (dpi <= 0) dpi = 96;
    return std::clamp(std::round((static_cast<double>(dpi) / 96.0) * 100.0) / 100.0, 0.5, 16.0);
}

std::vector<DisplayInfo> enumerateDisplays(bool includeStageVirtual = false) {
    syncThreadInputDesktop();
    struct EnumMonitorsCtx {
        std::vector<DisplayInfo> list;
        bool includeStageVirtual = false;
    } ctx{{}, includeStageVirtual};

    auto proc = [](HMONITOR hMon, HDC, LPRECT, LPARAM lParam) -> BOOL {
        auto* c = reinterpret_cast<EnumMonitorsCtx*>(lParam);
        auto* out = &c->list;
        if (out->size() >= 16) return FALSE;
        if (!c->includeStageVirtual &&
            orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualMonitor(hMon)) {
            return TRUE;
        }

        MONITORINFOEXW mi{};
        mi.cbSize = sizeof(mi);
        if (!GetMonitorInfoW(hMon, &mi)) return TRUE;

        DisplayInfo info;
        info.hMonitor = hMon;
        info.deviceName = mi.szDevice;
        info.physLeft = mi.rcMonitor.left;
        info.physTop = mi.rcMonitor.top;
        info.physicalWidth = std::clamp(static_cast<int>(mi.rcMonitor.right - mi.rcMonitor.left), 1, 65536);
        info.physicalHeight = std::clamp(static_cast<int>(mi.rcMonitor.bottom - mi.rcMonitor.top), 1, 65536);
        info.scaleFactor = queryMonitorScaleFactor(hMon);
        info.width = std::clamp(static_cast<int>(std::lround(info.physicalWidth / info.scaleFactor)), 1, 32768);
        info.height = std::clamp(static_cast<int>(std::lround(info.physicalHeight / info.scaleFactor)), 1, 32768);
        info.originX = std::clamp(static_cast<int>(std::lround(info.physLeft / info.scaleFactor)), -131072, 131072);
        info.originY = std::clamp(static_cast<int>(std::lround(info.physTop / info.scaleFactor)), -131072, 131072);
        info.isPrimary = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0;

        DEVMODEW dm{};
        dm.dmSize = sizeof(dm);
        if (EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS, &dm) && dm.dmDisplayFrequency > 1) {
            info.refreshHz = std::clamp(static_cast<int>(dm.dmDisplayFrequency), 1, 500);
        }

        std::string rawDev = wideToUtf8(info.deviceName);
        const std::string prefix = "\\\\.\\";
        if (rawDev.rfind(prefix, 0) == 0) {
            info.id = rawDev.substr(prefix.size());
        } else if (!rawDev.empty()) {
            info.id = rawDev;
        } else {
            info.id = "DISPLAY" + std::to_string(out->size() + 1);
        }
        if (!c->includeStageVirtual &&
            orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualDisplayId(info.id)) {
            return TRUE;
        }

        DISPLAY_DEVICEW dd{};
        dd.cb = sizeof(dd);
        std::string friendly;
        if (EnumDisplayDevicesW(mi.szDevice, 0, &dd, 0) && dd.DeviceString[0] != L'\0') {
            friendly = wideToUtf8(dd.DeviceString);
        }
        if (friendly.empty()) {
            friendly = info.id;
        } else {
            friendly += " (" + info.id + ")";
        }
        if (friendly.size() > 256) friendly.resize(256);
        info.name = friendly;

        out->push_back(std::move(info));
        return TRUE;
    };

    EnumDisplayMonitors(nullptr, nullptr, proc, reinterpret_cast<LPARAM>(&ctx));
    auto& list = ctx.list;
    if (!list.empty()) {
        bool anyPrimary = false;
        for (const auto& d : list) {
            if (d.isPrimary) anyPrimary = true;
        }
        if (!anyPrimary) list[0].isPrimary = true;
        std::sort(list.begin(), list.end(), [](const DisplayInfo& a, const DisplayInfo& b) {
            if (a.isPrimary != b.isPrimary) return a.isPrimary;
            if (a.physLeft != b.physLeft) return a.physLeft < b.physLeft;
            return a.physTop < b.physTop;
        });
    }
    return list;
}

std::vector<DisplayInfo> enumerateDisplaysCached(bool forceRefresh = false, bool includeStageVirtual = false) {
    if (includeStageVirtual) {
        return enumerateDisplays(true);
    }
    static std::mutex sCacheMu;
    static std::vector<DisplayInfo> sCached;
    static uint64_t sCachedAtMs = 0;

    const uint64_t nowMs = monotonicMillis();
    {
        std::lock_guard<std::mutex> lock(sCacheMu);
        if (!forceRefresh && !sCached.empty() && (nowMs - sCachedAtMs < 2000)) {
            return sCached;
        }
    }
    auto fresh = enumerateDisplays(false);
    {
        std::lock_guard<std::mutex> lock(sCacheMu);
        if (!fresh.empty() || forceRefresh) {
            sCached = fresh;
            sCachedAtMs = monotonicMillis();
        }
        return sCached;
    }
}

const DisplayInfo* resolveDisplay(const std::string& displayId, const std::vector<DisplayInfo>& displays) {
    if (displays.empty()) return nullptr;
    if (displayId.empty() || displayId == "primary") {
        for (const auto& d : displays) {
            if (d.isPrimary) return &d;
        }
        return &displays[0];
    }
    for (const auto& d : displays) {
        if (d.id == displayId || wideToUtf8(d.deviceName) == displayId) {
            return &d;
        }
    }
    char* endPtr = nullptr;
    const long idx = std::strtol(displayId.c_str(), &endPtr, 10);
    if (endPtr && *endPtr == '\0' && idx >= 1 && static_cast<size_t>(idx) <= displays.size()) {
        return &displays[static_cast<size_t>(idx - 1)];
    }
    return nullptr;
}

// ── Image Scaling, Dirty Hashing, NV12 Conversion & GDI+ Encoding ──

std::pair<int, int> computeScaledDimensions(int srcW, int srcH, int maxDim, bool forceEven) {
    const int clampedMax = std::max(64, maxDim);
    const int longest = std::max(srcW, srcH);
    int outW = srcW;
    int outH = srcH;
    if (longest > clampedMax && longest > 0) {
        const double ratio = static_cast<double>(clampedMax) / static_cast<double>(longest);
        outW = static_cast<int>(std::lround(srcW * ratio));
        outH = static_cast<int>(std::lround(srcH * ratio));
    }
    if (forceEven) {
        outW = std::max(16, (outW + 1) & ~1);
        outH = std::max(16, (outH + 1) & ~1);
        if (outW > clampedMax && clampedMax >= 16) outW = clampedMax & ~1;
        if (outH > clampedMax && clampedMax >= 16) outH = clampedMax & ~1;
    } else {
        outW = std::max(1, outW);
        outH = std::max(1, outH);
    }
    return {outW, outH};
}

// ADR-0151 Invariant 4: Single pure source-surface geometry truth shared across `StreamController::start`,
// `configure`, `updateStageTarget`, `pollCursor`, DXGI VRAM crop, initial GDI seed, and GDI/JPEG fallback.
struct StreamCaptureGeometry {
    bool applyStageCrop = false;
    std::optional<RECT> localCrop;
    int srcPhysX = 0;
    int srcPhysY = 0;
    int srcPhysW = 1920;
    int srcPhysH = 1080;
    int outW = 1920;
    int outH = 1080;
};

StreamCaptureGeometry resolveStreamCaptureGeometry(
    const DisplayInfo& disp,
    bool stageActive,
    const std::optional<RECT>& stageCropRect,
    int maxDimension) {
    StreamCaptureGeometry g{};
    const int dispW = std::max(16, disp.physicalWidth);
    const int dispH = std::max(16, disp.physicalHeight);
    const bool isStageVirtual =
        orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualDisplayId(disp.id) ||
        (disp.hMonitor != nullptr &&
         orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualMonitor(disp.hMonitor));
    if (stageActive && isStageVirtual && stageCropRect.has_value()) {
        const int cl = std::clamp<int>(stageCropRect->left, 0, std::max(0, dispW - 16));
        const int ct = std::clamp<int>(stageCropRect->top, 0, std::max(0, dispH - 16));
        const int cr = std::clamp<int>(stageCropRect->right, cl + 16, dispW);
        const int cb = std::clamp<int>(stageCropRect->bottom, ct + 16, dispH);
        g.applyStageCrop = true;
        g.localCrop = RECT{cl, ct, cr, cb};
        g.srcPhysX = disp.physLeft + cl;
        g.srcPhysY = disp.physTop + ct;
        g.srcPhysW = cr - cl;
        g.srcPhysH = cb - ct;
    } else {
        g.applyStageCrop = false;
        g.localCrop = std::nullopt;
        g.srcPhysX = disp.physLeft;
        g.srcPhysY = disp.physTop;
        g.srcPhysW = dispW;
        g.srcPhysH = dispH;
    }
    auto [ow, oh] = computeScaledDimensions(g.srcPhysW, g.srcPhysH, maxDimension, true);
    g.outW = ow;
    g.outH = oh;
    return g;
}

uint64_t computeBgraHash(const uint8_t* bgra, int width, int height, int stride) {
    if (!bgra || width <= 0 || height <= 0) return 0;
    uint64_t hash = 14695981039346656037ULL;
    constexpr uint64_t kPrime = 1099511628211ULL;
    const int stepY = std::max(1, height / 48);
    const int stepX = std::max(1, width / 64);
    for (int y = 0; y < height; y += stepY) {
        const uint8_t* row = bgra + static_cast<size_t>(y) * static_cast<size_t>(stride);
        for (int x = 0; x < width; x += stepX) {
            const size_t off = static_cast<size_t>(x) * 4;
            const uint64_t px = static_cast<uint64_t>(row[off]) |
                (static_cast<uint64_t>(row[off + 1]) << 8) |
                (static_cast<uint64_t>(row[off + 2]) << 16);
            hash ^= px;
            hash *= kPrime;
        }
    }
    return hash;
}

void resizeBgraBilinear(
    const uint8_t* src,
    int srcW,
    int srcH,
    int srcStride,
    uint8_t* dst,
    int dstW,
    int dstH) {
    if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) return;
    if (srcW == dstW && srcH == dstH) {
        const size_t rowBytes = static_cast<size_t>(dstW) * 4;
        for (int y = 0; y < dstH; ++y) {
            std::memcpy(
                dst + static_cast<size_t>(y) * rowBytes,
                src + static_cast<size_t>(y) * static_cast<size_t>(srcStride),
                rowBytes);
        }
        return;
    }

    // Exact fixed-point (1/256 px) box / area-average integration for crisp 1px desktop text downscaling
    if (dstW <= srcW && dstH <= srcH) {
        struct AxisSpan {
            int i0;
            int i1;
            uint32_t w0;
            uint32_t w1;
        };
        auto buildSpans = [](int srcLen, int dstLen) {
            std::vector<AxisSpan> spans(static_cast<size_t>(dstLen));
            for (int d = 0; d < dstLen; ++d) {
                const int64_t f0 = (static_cast<int64_t>(d) * srcLen * 256) / dstLen;
                const int64_t f1 = (static_cast<int64_t>(d + 1) * srcLen * 256) / dstLen;
                const int i0 = std::clamp(static_cast<int>(f0 >> 8), 0, srcLen - 1);
                int i1 = static_cast<int>((f1 - 1) >> 8);
                i1 = std::clamp(i1, i0, srcLen - 1);
                if (i0 == i1) {
                    spans[static_cast<size_t>(d)] = AxisSpan{i0, i0, static_cast<uint32_t>(std::max<int64_t>(1, f1 - f0)), 0};
                } else {
                    const uint32_t w0 = static_cast<uint32_t>(((static_cast<int64_t>(i0) + 1) << 8) - f0);
                    const uint32_t w1 = static_cast<uint32_t>(f1 - (static_cast<int64_t>(i1) << 8));
                    spans[static_cast<size_t>(d)] = AxisSpan{i0, i1, w0, w1};
                }
            }
            return spans;
        };

        const auto xSpans = buildSpans(srcW, dstW);
        const auto ySpans = buildSpans(srcH, dstH);

        for (int y = 0; y < dstH; ++y) {
            const AxisSpan& ys = ySpans[static_cast<size_t>(y)];
            uint8_t* outRow = dst + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
            for (int x = 0; x < dstW; ++x) {
                const AxisSpan& xs = xSpans[static_cast<size_t>(x)];
                uint64_t sumB = 0, sumG = 0, sumR = 0, totalW = 0;
                for (int sy = ys.i0; sy <= ys.i1; ++sy) {
                    const uint32_t wy = (sy == ys.i0) ? ys.w0 : ((sy == ys.i1) ? ys.w1 : 256u);
                    if (wy == 0) continue;
                    const uint8_t* sRow = src + static_cast<size_t>(sy) * static_cast<size_t>(srcStride);
                    for (int sx = xs.i0; sx <= xs.i1; ++sx) {
                        const uint32_t wx = (sx == xs.i0) ? xs.w0 : ((sx == xs.i1) ? xs.w1 : 256u);
                        const uint64_t w = static_cast<uint64_t>(wx) * static_cast<uint64_t>(wy);
                        if (w == 0) continue;
                        const uint8_t* p = sRow + static_cast<size_t>(sx) * 4;
                        sumB += static_cast<uint64_t>(p[0]) * w;
                        sumG += static_cast<uint64_t>(p[1]) * w;
                        sumR += static_cast<uint64_t>(p[2]) * w;
                        totalW += w;
                    }
                }
                uint8_t* d = outRow + static_cast<size_t>(x) * 4;
                if (totalW > 0) {
                    const uint64_t half = totalW >> 1;
                    d[0] = static_cast<uint8_t>((sumB + half) / totalW);
                    d[1] = static_cast<uint8_t>((sumG + half) / totalW);
                    d[2] = static_cast<uint8_t>((sumR + half) / totalW);
                } else {
                    const uint8_t* p = src + static_cast<size_t>(ys.i0) * static_cast<size_t>(srcStride) + static_cast<size_t>(xs.i0) * 4;
                    d[0] = p[0];
                    d[1] = p[1];
                    d[2] = p[2];
                }
                d[3] = 0xFF;
            }
        }
        return;
    }

    // Center-aligned true fractional bilinear interpolation for rare upscaling cases
    for (int y = 0; y < dstH; ++y) {
        const double fy = std::clamp(((y + 0.5) * srcH) / dstH - 0.5, 0.0, static_cast<double>(srcH - 1));
        const int sy0 = static_cast<int>(fy);
        const int sy1 = std::min(srcH - 1, sy0 + 1);
        const int wy1 = static_cast<int>((fy - sy0) * 256.0 + 0.5);
        const int wy0 = 256 - wy1;
        const uint8_t* row0 = src + static_cast<size_t>(sy0) * static_cast<size_t>(srcStride);
        const uint8_t* row1 = src + static_cast<size_t>(sy1) * static_cast<size_t>(srcStride);
        uint8_t* outRow = dst + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
        for (int x = 0; x < dstW; ++x) {
            const double fx = std::clamp(((x + 0.5) * srcW) / dstW - 0.5, 0.0, static_cast<double>(srcW - 1));
            const int sx0 = static_cast<int>(fx);
            const int sx1 = std::min(srcW - 1, sx0 + 1);
            const int wx1 = static_cast<int>((fx - sx0) * 256.0 + 0.5);
            const int wx0 = 256 - wx1;
            const uint8_t* p00 = row0 + sx0 * 4;
            const uint8_t* p10 = row0 + sx1 * 4;
            const uint8_t* p01 = row1 + sx0 * 4;
            const uint8_t* p11 = row1 + sx1 * 4;
            uint8_t* d = outRow + x * 4;
            for (int c = 0; c < 3; ++c) {
                const int top = p00[c] * wx0 + p10[c] * wx1;
                const int bot = p01[c] * wx0 + p11[c] * wx1;
                d[c] = static_cast<uint8_t>((top * wy0 + bot * wy1 + 32768) >> 16);
            }
            d[3] = 0xFF;
        }
    }
}

void convertBgraToNv12(const uint8_t* bgra, int width, int height, std::vector<uint8_t>& nv12) {
    const size_t ySize = static_cast<size_t>(width) * static_cast<size_t>(height);
    const size_t uvSize = ySize / 2;
    nv12.resize(ySize + uvSize);
    uint8_t* yPlane = nv12.data();
    uint8_t* uvPlane = nv12.data() + ySize;

    for (int y = 0; y < height; ++y) {
        const uint8_t* row = bgra + static_cast<size_t>(y) * static_cast<size_t>(width) * 4;
        uint8_t* yRow = yPlane + static_cast<size_t>(y) * static_cast<size_t>(width);
        for (int x = 0; x < width; ++x) {
            const int b = row[x * 4 + 0];
            const int g = row[x * 4 + 1];
            const int r = row[x * 4 + 2];
            const int yVal = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            yRow[x] = static_cast<uint8_t>(std::clamp(yVal, 16, 235));
        }
    }

    for (int y = 0; y < height; y += 2) {
        const uint8_t* row0 = bgra + static_cast<size_t>(y) * static_cast<size_t>(width) * 4;
        const uint8_t* row1 = bgra + static_cast<size_t>(std::min(height - 1, y + 1)) * static_cast<size_t>(width) * 4;
        uint8_t* uvRow = uvPlane + static_cast<size_t>(y / 2) * static_cast<size_t>(width);
        for (int x = 0; x < width; x += 2) {
            const int x1 = std::min(width - 1, x + 1);
            const int b = (row0[x * 4 + 0] + row0[x1 * 4 + 0] + row1[x * 4 + 0] + row1[x1 * 4 + 0] + 2) >> 2;
            const int g = (row0[x * 4 + 1] + row0[x1 * 4 + 1] + row1[x * 4 + 1] + row1[x1 * 4 + 1] + 2) >> 2;
            const int r = (row0[x * 4 + 2] + row0[x1 * 4 + 2] + row1[x * 4 + 2] + row1[x1 * 4 + 2] + 2) >> 2;
            const int uVal = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            const int vVal = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            uvRow[x + 0] = static_cast<uint8_t>(std::clamp(uVal, 16, 240));
            uvRow[x + 1] = static_cast<uint8_t>(std::clamp(vVal, 16, 240));
        }
    }
}

bool findGdiplusEncoderClsid(const wchar_t* mimeType, CLSID& outClsid) {
    UINT num = 0;
    UINT size = 0;
    if (Gdiplus::GetImageEncodersSize(&num, &size) != Gdiplus::Ok || size == 0) {
        return false;
    }
    std::vector<uint8_t> buf(size);
    auto* info = reinterpret_cast<Gdiplus::ImageCodecInfo*>(buf.data());
    if (Gdiplus::GetImageEncoders(num, size, info) != Gdiplus::Ok) {
        return false;
    }
    for (UINT i = 0; i < num; ++i) {
        if (info[i].MimeType && std::wcscmp(info[i].MimeType, mimeType) == 0) {
            outClsid = info[i].Clsid;
            return true;
        }
    }
    return false;
}

bool encodeBgraWithGdiplus(
    const uint8_t* bgra,
    int width,
    int height,
    int stride,
    bool png,
    int quality,
    size_t maxBytes,
    std::vector<uint8_t>& outBytes) {
    CLSID clsid{};
    if (!findGdiplusEncoderClsid(png ? L"image/png" : L"image/jpeg", clsid)) {
        return false;
    }

    Gdiplus::Bitmap bmp(width, height, stride, PixelFormat32bppRGB, const_cast<BYTE*>(bgra));
    if (bmp.GetLastStatus() != Gdiplus::Ok) {
        return false;
    }

    int curQuality = std::clamp(quality, 15, 100);
    while (true) {
        ComPtr<IStream> stream;
        if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, stream.put()))) {
            return false;
        }
        Gdiplus::Status st = Gdiplus::GenericError;
        if (png) {
            st = bmp.Save(stream.get(), &clsid, nullptr);
        } else {
            Gdiplus::EncoderParameters params{};
            params.Count = 1;
            params.Parameter[0].Guid = kGdipEncoderQuality;
            params.Parameter[0].Type = Gdiplus::EncoderParameterValueTypeLong;
            params.Parameter[0].NumberOfValues = 1;
            ULONG q = static_cast<ULONG>(curQuality);
            params.Parameter[0].Value = &q;
            st = bmp.Save(stream.get(), &clsid, &params);
        }
        if (st != Gdiplus::Ok) {
            return false;
        }

        HGLOBAL hg = nullptr;
        if (FAILED(GetHGlobalFromStream(stream.get(), &hg)) || !hg) {
            return false;
        }
        const SIZE_T sz = GlobalSize(hg);
        const void* ptr = GlobalLock(hg);
        if (!ptr || sz == 0) {
            if (ptr) GlobalUnlock(hg);
            return false;
        }
        outBytes.assign(static_cast<const uint8_t*>(ptr), static_cast<const uint8_t*>(ptr) + sz);
        GlobalUnlock(hg);

        if (png || outBytes.size() <= maxBytes || curQuality <= 20) {
            return true;
        }
        curQuality = std::max(20, curQuality - 15);
    }
}

// ── Media Foundation Zero-B-Frame H.264 Annex-B Encoder ──

struct AnnexBNal {
    uint8_t type = 0;
    std::vector<uint8_t> bytes; // Raw NALU bytes without start code
};

std::vector<AnnexBNal> parseAnnexBNals(const uint8_t* data, size_t len) {
    std::vector<AnnexBNal> nals;
    std::vector<std::pair<size_t, size_t>> starts; // (nalBodyOffset, startCodeOffset)
    size_t i = 0;
    while (i + 3 < len) {
        if (data[i] == 0x00 && data[i + 1] == 0x00) {
            if (data[i + 2] == 0x01) {
                starts.emplace_back(i + 3, i);
                i += 3;
                continue;
            }
            if (i + 4 <= len && data[i + 2] == 0x00 && data[i + 3] == 0x01) {
                starts.emplace_back(i + 4, i);
                i += 4;
                continue;
            }
        }
        ++i;
    }
    for (size_t idx = 0; idx < starts.size(); ++idx) {
        const size_t bodyStart = starts[idx].first;
        const size_t bodyEnd = (idx + 1 < starts.size()) ? starts[idx + 1].second : len;
        if (bodyStart < bodyEnd) {
            AnnexBNal nal;
            nal.type = data[bodyStart] & 0x1F;
            nal.bytes.assign(data + bodyStart, data + bodyEnd);
            nals.push_back(std::move(nal));
        }
    }
    return nals;
}

struct EncodedH264Frame {
    std::vector<uint8_t> data;
    bool keyframe = false;
    int width = 0;
    int height = 0;
    std::vector<uint8_t> nalTypes;
};

// ── D3D11 Pure-VRAM VideoProcessor (GPU Scaling + BGRA8 -> NV12 BT.709, Zero CPU Readback) ──
// Borrowed from nnDesk (`win_d3d11_vp.rs` / `win_mf_tuning.rs`):
// - 3-slot NV12 GPU render-target ring prevents async NVENC/QSV/AMF surface contention;
// - Explicitly disables GPU driver auto-denoise/sharpen (`VideoProcessorSetStreamAutoProcessingMode(FALSE)`)
//   so 1px desktop code/text glyphs stay razor-sharp.

bool sameD3d11Device(ID3D11Texture2D* tex, ID3D11Device* expectedDev) {
    if (!tex || !expectedDev) return false;
    ComPtr<ID3D11Device> texDev;
    tex->GetDevice(texDev.put());
    if (!texDev) return false;
    ComPtr<IUnknown> u1, u2;
    texDev->QueryInterface(__uuidof(IUnknown), reinterpret_cast<void**>(u1.put()));
    expectedDev->QueryInterface(__uuidof(IUnknown), reinterpret_cast<void**>(u2.put()));
    return u1.get() != nullptr && u1.get() == u2.get();
}

void enableD3d11Multithread(ID3D11Device* device) {
    if (!device) return;
    ComPtr<ID3D10Multithread> mt;
    if (SUCCEEDED(device->QueryInterface(__uuidof(ID3D10Multithread), reinterpret_cast<void**>(mt.put()))) && mt) {
        mt->SetMultithreadProtected(TRUE);
    }
}

class D3d11VramVideoProcessor {
public:
    bool init(ID3D11Device* device, ID3D11DeviceContext* context, int inW, int inH, int outW, int outH) {
        shutdown();
        if (!device || !context || inW <= 0 || inH <= 0 || outW <= 0 || outH <= 0) return false;
        if ((outW & 1) != 0 || (outH & 1) != 0) return false;

        device_ = ComPtr<ID3D11Device>();
        device->AddRef();
        device_.attach(device);
        context_ = ComPtr<ID3D11DeviceContext>();
        context->AddRef();
        context_.attach(context);

        if (FAILED(device_->QueryInterface(__uuidof(ID3D11VideoDevice), reinterpret_cast<void**>(videoDevice_.put()))) || !videoDevice_) {
            shutdown();
            return false;
        }
        if (FAILED(context_->QueryInterface(__uuidof(ID3D11VideoContext), reinterpret_cast<void**>(videoContext_.put()))) || !videoContext_) {
            shutdown();
            return false;
        }

        D3D11_VIDEO_PROCESSOR_CONTENT_DESC cdesc{};
        cdesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        cdesc.InputFrameRate.Numerator = 60;
        cdesc.InputFrameRate.Denominator = 1;
        cdesc.InputWidth = static_cast<UINT>(inW);
        cdesc.InputHeight = static_cast<UINT>(inH);
        cdesc.OutputFrameRate.Numerator = 60;
        cdesc.OutputFrameRate.Denominator = 1;
        cdesc.OutputWidth = static_cast<UINT>(outW);
        cdesc.OutputHeight = static_cast<UINT>(outH);
        cdesc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;

        if (FAILED(videoDevice_->CreateVideoProcessorEnumerator(&cdesc, enumerator_.put())) || !enumerator_) {
            shutdown();
            return false;
        }
        if (FAILED(videoDevice_->CreateVideoProcessor(enumerator_.get(), 0, processor_.put())) || !processor_) {
            shutdown();
            return false;
        }

        D3D11_VIDEO_PROCESSOR_COLOR_SPACE inCs{};
        inCs.Usage = 0;
        inCs.RGB_Range = 0;     // Full RGB 0..255
        inCs.YCbCr_Matrix = 1;  // BT.709
        inCs.Nominal_Range = 2; // 0..255
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs{};
        outCs.Usage = 0;
        outCs.YCbCr_Matrix = 1;  // BT.709
        outCs.Nominal_Range = 1; // Limited YUV 16..235
        videoContext_->VideoProcessorSetStreamColorSpace(processor_.get(), 0, &inCs);
        videoContext_->VideoProcessorSetOutputColorSpace(processor_.get(), &outCs);
        videoContext_->VideoProcessorSetStreamAutoProcessingMode(processor_.get(), 0, FALSE);

        const RECT srcRect{0, 0, inW, inH};
        const RECT dstRect{0, 0, outW, outH};
        videoContext_->VideoProcessorSetStreamSourceRect(processor_.get(), 0, TRUE, &srcRect);
        videoContext_->VideoProcessorSetStreamDestRect(processor_.get(), 0, TRUE, &dstRect);
        videoContext_->VideoProcessorSetOutputTargetRect(processor_.get(), TRUE, &dstRect);

        for (int i = 0; i < kRingLen; ++i) {
            D3D11_TEXTURE2D_DESC td{};
            td.Width = static_cast<UINT>(outW);
            td.Height = static_cast<UINT>(outH);
            td.MipLevels = 1;
            td.ArraySize = 1;
            td.Format = DXGI_FORMAT_NV12;
            td.SampleDesc.Count = 1;
            td.SampleDesc.Quality = 0;
            td.Usage = D3D11_USAGE_DEFAULT;
            td.BindFlags = D3D11_BIND_RENDER_TARGET;
            if (FAILED(device_->CreateTexture2D(&td, nullptr, ringTex_[i].put())) || !ringTex_[i]) {
                shutdown();
                return false;
            }
            D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
            ovd.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
            ovd.Texture2D.MipSlice = 0;
            if (FAILED(videoDevice_->CreateVideoProcessorOutputView(
                    ringTex_[i].get(), enumerator_.get(), &ovd, ringView_[i].put())) || !ringView_[i]) {
                shutdown();
                return false;
            }
        }

        inW_ = inW;
        inH_ = inH;
        outW_ = outW;
        outH_ = outH;
        ringCursor_ = 0;
        return true;
    }

    bool matches(int inW, int inH, int outW, int outH) const {
        return processor_ && inW_ == inW && inH_ == inH && outW_ == outW && outH_ == outH;
    }

    ID3D11Texture2D* process(ID3D11Texture2D* srcBgra, const std::optional<RECT>& srcCrop = std::nullopt) {
        if (!processor_ || !srcBgra || !sameD3d11Device(srcBgra, device_.get())) return nullptr;
        D3D11_TEXTURE2D_DESC desc{};
        srcBgra->GetDesc(&desc);
        if (static_cast<int>(desc.Width) != inW_ || static_cast<int>(desc.Height) != inH_) return nullptr;

        RECT effectiveSrc{0, 0, inW_, inH_};
        if (srcCrop.has_value()) {
            const int cl = std::clamp<int>(srcCrop->left, 0, std::max(0, inW_ - 16));
            const int ct = std::clamp<int>(srcCrop->top, 0, std::max(0, inH_ - 16));
            const int cr = std::clamp<int>(srcCrop->right, cl + 16, inW_);
            const int cb = std::clamp<int>(srcCrop->bottom, ct + 16, inH_);
            effectiveSrc = RECT{cl, ct, cr, cb};
        }
        videoContext_->VideoProcessorSetStreamSourceRect(processor_.get(), 0, TRUE, &effectiveSrc);

        if (cachedInputRaw_ != srcBgra || !cachedInputView_) {
            cachedInputView_.reset();
            cachedInputTex_.reset();
            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
            ivd.FourCC = 0;
            ivd.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
            ivd.Texture2D.MipSlice = 0;
            ivd.Texture2D.ArraySlice = 0;
            if (FAILED(videoDevice_->CreateVideoProcessorInputView(
                    srcBgra, enumerator_.get(), &ivd, cachedInputView_.put())) || !cachedInputView_) {
                return nullptr;
            }
            srcBgra->AddRef();
            cachedInputTex_.attach(srcBgra);
            cachedInputRaw_ = srcBgra;
        }

        const int slot = ringCursor_;
        ringCursor_ = (ringCursor_ + 1) % kRingLen;

        D3D11_VIDEO_PROCESSOR_STREAM stream{};
        stream.Enable = TRUE;
        stream.pInputSurface = cachedInputView_.get();
        if (FAILED(videoContext_->VideoProcessorBlt(processor_.get(), ringView_[slot].get(), 0, 1, &stream))) {
            return nullptr;
        }
        return ringTex_[slot].get();
    }

    void shutdown() {
        cachedInputView_.reset();
        cachedInputTex_.reset();
        cachedInputRaw_ = nullptr;
        for (int i = 0; i < kRingLen; ++i) {
            ringView_[i].reset();
            ringTex_[i].reset();
        }
        processor_.reset();
        enumerator_.reset();
        videoContext_.reset();
        videoDevice_.reset();
        context_.reset();
        device_.reset();
        inW_ = inH_ = outW_ = outH_ = 0;
    }

private:
    static constexpr int kRingLen = 3;
    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    ComPtr<ID3D11VideoDevice> videoDevice_;
    ComPtr<ID3D11VideoContext> videoContext_;
    ComPtr<ID3D11VideoProcessorEnumerator> enumerator_;
    ComPtr<ID3D11VideoProcessor> processor_;
    ComPtr<ID3D11Texture2D> ringTex_[kRingLen];
    ComPtr<ID3D11VideoProcessorOutputView> ringView_[kRingLen];
    int ringCursor_ = 0;
    ID3D11Texture2D* cachedInputRaw_ = nullptr;
    ComPtr<ID3D11Texture2D> cachedInputTex_;
    ComPtr<ID3D11VideoProcessorInputView> cachedInputView_;
    int inW_ = 0, inH_ = 0, outW_ = 0, outH_ = 0;
};

// ── DXGI Desktop Duplication (VRAM GPU Copy + Optional CPU Staging Readback) ──

enum class CaptureStatus {
    FrameReady,
    Unchanged,
    LostOrUnsupported,
};

class DxgiDuplicator {
public:
    bool init(HMONITOR targetMonitor) {
        shutdown();
        ComPtr<IDXGIFactory1> factory;
        if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(factory.put())))) {
            return false;
        }

        ComPtr<IDXGIAdapter1> matchedAdapter;
        ComPtr<IDXGIOutput> matchedOutput;
        for (UINT ai = 0;; ++ai) {
            ComPtr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapters1(ai, adapter.put()) == DXGI_ERROR_NOT_FOUND) break;
            for (UINT oi = 0;; ++oi) {
                ComPtr<IDXGIOutput> output;
                if (adapter->EnumOutputs(oi, output.put()) == DXGI_ERROR_NOT_FOUND) break;
                DXGI_OUTPUT_DESC desc{};
                if (SUCCEEDED(output->GetDesc(&desc)) && desc.Monitor == targetMonitor) {
                    matchedAdapter = adapter;
                    matchedOutput = output;
                    break;
                }
            }
            if (matchedOutput) break;
        }
        if (!matchedAdapter || !matchedOutput) {
            return false;
        }

        DXGI_ADAPTER_DESC1 adesc{};
        if (SUCCEEDED(matchedAdapter->GetDesc1(&adesc))) {
            adapterLuid_ = adesc.AdapterLuid;
            vendorId_ = adesc.VendorId;
        }

        static constexpr D3D_FEATURE_LEVEL kLevels[] = {
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        };
        D3D_FEATURE_LEVEL levelOut = D3D_FEATURE_LEVEL_11_0;
        HRESULT dhr = D3D11CreateDevice(
            matchedAdapter.get(),
            D3D_DRIVER_TYPE_UNKNOWN,
            nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            kLevels,
            static_cast<UINT>(std::size(kLevels)),
            D3D11_SDK_VERSION,
            device_.put(),
            &levelOut,
            context_.put());
        if (FAILED(dhr) || !device_ || !context_) {
            dhr = D3D11CreateDevice(
                matchedAdapter.get(),
                D3D_DRIVER_TYPE_UNKNOWN,
                nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                kLevels,
                static_cast<UINT>(std::size(kLevels)),
                D3D11_SDK_VERSION,
                device_.put(),
                &levelOut,
                context_.put());
        }
        if (FAILED(dhr) || !device_ || !context_) {
            return false;
        }
        enableD3d11Multithread(device_.get());

        HRESULT dupHr = E_FAIL;
        ComPtr<IDXGIOutput5> output5;
        if (SUCCEEDED(matchedOutput->QueryInterface(__uuidof(IDXGIOutput5), reinterpret_cast<void**>(output5.put()))) && output5) {
            static constexpr DXGI_FORMAT kBgraFormats[] = {
                DXGI_FORMAT_B8G8R8A8_UNORM,
                DXGI_FORMAT_B8G8R8A8_UNORM_SRGB,
            };
            dupHr = output5->DuplicateOutput1(
                device_.get(),
                0,
                static_cast<UINT>(std::size(kBgraFormats)),
                kBgraFormats,
                duplication_.put());
        }
        if (FAILED(dupHr) || !duplication_) {
            ComPtr<IDXGIOutput1> output1;
            if (SUCCEEDED(matchedOutput->QueryInterface(__uuidof(IDXGIOutput1), reinterpret_cast<void**>(output1.put()))) && output1) {
                dupHr = output1->DuplicateOutput(device_.get(), duplication_.put());
            }
        }
        lastDuplicateHr_ = dupHr;
        if (FAILED(dupHr) || !duplication_) {
            shutdown();
            lastDuplicateHr_ = dupHr;
            return false;
        }
        return true;
    }

    ID3D11Device* device() const { return device_.get(); }
    ID3D11DeviceContext* context() const { return context_.get(); }
    LUID adapterLuid() const { return adapterLuid_; }
    UINT vendorId() const { return vendorId_; }
    HRESULT lastDuplicateHr() const { return lastDuplicateHr_; }

    // Pure-VRAM capture: copies the desktop texture into a persistent GPU texture (<0.08ms)
    // and immediately releases the DXGI frame lock so DWM composition never stalls.
    CaptureStatus captureGpuTexture(
        DWORD timeoutMs,
        bool forceEmitEvenIfCursorOnly,
        ID3D11Texture2D*& outGpuTex,
        int& outSrcW,
        int& outSrcH) {
        outGpuTex = nullptr;
        if (!duplication_) return CaptureStatus::LostOrUnsupported;

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
        while (true) {
            DWORD waitSliceMs = 0;
            const auto now = std::chrono::steady_clock::now();
            if (now < deadline) {
                waitSliceMs = static_cast<DWORD>(
                    std::max<int64_t>(1, std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count()));
            }

            DXGI_OUTDUPL_FRAME_INFO frameInfo{};
            ComPtr<IDXGIResource> resource;
            const HRESULT hr = duplication_->AcquireNextFrame(waitSliceMs, &frameInfo, resource.put());
            if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
                return CaptureStatus::Unchanged;
            }
            if (hr == DXGI_ERROR_ACCESS_LOST || hr == DXGI_ERROR_INVALID_CALL || FAILED(hr)) {
                return CaptureStatus::LostOrUnsupported;
            }

            struct FrameReleaser {
                IDXGIOutputDuplication* dup;
                ~FrameReleaser() { if (dup) dup->ReleaseFrame(); }
            } releaser{duplication_.get()};

            // Hardware cursor movements and initial DuplicateOutput notifications wake AcquireNextFrame with
            // LastPresentTime == 0; per Microsoft DXGI spec, ppDesktopResource carries NO desktop pixels when
            // LastPresentTime == 0 (even on frame 0), so never emit it as a desktop frame.
            if (frameInfo.LastPresentTime.QuadPart == 0) {
                if (std::chrono::steady_clock::now() < deadline) {
                    continue;
                }
                return CaptureStatus::Unchanged;
            }
            if (frameInfo.AccumulatedFrames == 0 && !forceEmitEvenIfCursorOnly) {
                if (std::chrono::steady_clock::now() < deadline) {
                    continue;
                }
                return CaptureStatus::Unchanged;
            }

            ComPtr<ID3D11Texture2D> srcTex;
            if (FAILED(resource->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(srcTex.put()))) || !srcTex) {
                return CaptureStatus::LostOrUnsupported;
            }

            D3D11_TEXTURE2D_DESC desc{};
            srcTex->GetDesc(&desc);
            if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM &&
                desc.Format != DXGI_FORMAT_B8G8R8X8_UNORM &&
                desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM_SRGB &&
                desc.Format != DXGI_FORMAT_B8G8R8X8_UNORM_SRGB) {
                return CaptureStatus::LostOrUnsupported;
            }

            if (!gpuCopyTex_ || gpuCopyW_ != desc.Width || gpuCopyH_ != desc.Height) {
                gpuCopyTex_.reset();
                D3D11_TEXTURE2D_DESC gdesc{};
                gdesc.Width = desc.Width;
                gdesc.Height = desc.Height;
                gdesc.MipLevels = 1;
                gdesc.ArraySize = 1;
                gdesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                gdesc.SampleDesc.Count = 1;
                gdesc.SampleDesc.Quality = 0;
                gdesc.Usage = D3D11_USAGE_DEFAULT;
                gdesc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
                if (FAILED(device_->CreateTexture2D(&gdesc, nullptr, gpuCopyTex_.put())) || !gpuCopyTex_) {
                    gdesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                    if (FAILED(device_->CreateTexture2D(&gdesc, nullptr, gpuCopyTex_.put())) || !gpuCopyTex_) {
                        return CaptureStatus::LostOrUnsupported;
                    }
                }
                gpuCopyW_ = desc.Width;
                gpuCopyH_ = desc.Height;
            }

            context_->CopyResource(gpuCopyTex_.get(), srcTex.get());
            outGpuTex = gpuCopyTex_.get();
            outSrcW = static_cast<int>(desc.Width);
            outSrcH = static_cast<int>(desc.Height);
            return CaptureStatus::FrameReady;
        }
    }

    // Maps `srcGpuTex` on `device_` via persistent staging texture and uploads directly into `dstDevice`
    // (`CrossAdapterTextureBridge` for Optimus iGPU capture -> dGPU NVENC hardware encode).
    bool uploadCrossAdapterTexture(
        ID3D11Texture2D* srcGpuTex,
        ID3D11Device* dstDevice,
        ID3D11DeviceContext* dstContext,
        ComPtr<ID3D11Texture2D>& ioDstTex) {
        if (!srcGpuTex || !device_ || !context_ || !dstDevice || !dstContext) return false;
        D3D11_TEXTURE2D_DESC desc{};
        srcGpuTex->GetDesc(&desc);

        if (!ensureStaging(desc)) return false;
        context_->CopyResource(staging_.get(), srcGpuTex);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
            return false;
        }

        bool ok = true;
        D3D11_TEXTURE2D_DESC curDst{};
        if (ioDstTex) ioDstTex->GetDesc(&curDst);
        if (!ioDstTex || curDst.Width != desc.Width || curDst.Height != desc.Height || !sameD3d11Device(ioDstTex.get(), dstDevice)) {
            ioDstTex.reset();
            D3D11_TEXTURE2D_DESC ddesc{};
            ddesc.Width = desc.Width;
            ddesc.Height = desc.Height;
            ddesc.MipLevels = 1;
            ddesc.ArraySize = 1;
            ddesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            ddesc.SampleDesc.Count = 1;
            ddesc.Usage = D3D11_USAGE_DEFAULT;
            ddesc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
            if (FAILED(dstDevice->CreateTexture2D(&ddesc, nullptr, ioDstTex.put())) || !ioDstTex) {
                ddesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                if (FAILED(dstDevice->CreateTexture2D(&ddesc, nullptr, ioDstTex.put())) || !ioDstTex) {
                    ok = false;
                }
            }
        }
        if (ok) {
            dstContext->UpdateSubresource(ioDstTex.get(), 0, nullptr, mapped.pData, mapped.RowPitch, 0);
        }
        context_->Unmap(staging_.get(), 0);
        return ok;
    }

    bool readbackScaledBgra(
        ID3D11Texture2D* srcGpuTex,
        int dstW,
        int dstH,
        std::vector<uint8_t>& outBgra,
        const std::optional<RECT>& crop = std::nullopt) {
        if (!srcGpuTex || !device_ || !context_) return false;
        D3D11_TEXTURE2D_DESC desc{};
        srcGpuTex->GetDesc(&desc);
        if (!ensureStaging(desc)) return false;

        context_->CopyResource(staging_.get(), srcGpuTex);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
            return false;
        }
        const int fullW = static_cast<int>(desc.Width);
        const int fullH = static_cast<int>(desc.Height);
        int x0 = 0, y0 = 0, sw = fullW, sh = fullH;
        if (crop.has_value() && fullW >= 16 && fullH >= 16) {
            x0 = std::clamp<int>(crop->left, 0, std::max(0, fullW - 16));
            y0 = std::clamp<int>(crop->top, 0, std::max(0, fullH - 16));
            const int x1 = std::clamp<int>(crop->right, x0 + 16, fullW);
            const int y1 = std::clamp<int>(crop->bottom, y0 + 16, fullH);
            sw = x1 - x0;
            sh = y1 - y0;
        }
        const uint8_t* srcBase = static_cast<const uint8_t*>(mapped.pData) +
            static_cast<size_t>(y0) * mapped.RowPitch +
            static_cast<size_t>(x0) * 4;
        outBgra.resize(static_cast<size_t>(dstW) * static_cast<size_t>(dstH) * 4);
        resizeBgraBilinear(
            srcBase,
            sw,
            sh,
            static_cast<int>(mapped.RowPitch),
            outBgra.data(),
            dstW,
            dstH);
        context_->Unmap(staging_.get(), 0);
        return true;
    }

    bool isTextureNearlyAllBlack(ID3D11Texture2D* srcGpuTex, const std::optional<RECT>& crop = std::nullopt) {
        if (!srcGpuTex || !device_ || !context_) return true;
        D3D11_TEXTURE2D_DESC desc{};
        srcGpuTex->GetDesc(&desc);
        if (desc.Width == 0 || desc.Height == 0 || !ensureStaging(desc)) return true;

        context_->CopyResource(staging_.get(), srcGpuTex);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
            return true;
        }

        const int w = static_cast<int>(desc.Width);
        const int h = static_cast<int>(desc.Height);
        const int x0 = crop ? std::clamp<int>(crop->left, 0, std::max(0, w - 1)) : 0;
        const int y0 = crop ? std::clamp<int>(crop->top, 0, std::max(0, h - 1)) : 0;
        const int x1 = crop ? std::clamp<int>(crop->right, x0 + 1, w) : w;
        const int y1 = crop ? std::clamp<int>(crop->bottom, y0 + 1, h) : h;
        const int stepX = std::max(1, (x1 - x0) / 24);
        const int stepY = std::max(1, (y1 - y0) / 24);

        size_t nonBlack = 0;
        const auto* base = static_cast<const uint8_t*>(mapped.pData);
        for (int y = y0; y < y1 && nonBlack < 4; y += stepY) {
            const uint8_t* row = base + static_cast<size_t>(y) * mapped.RowPitch;
            for (int x = x0; x < x1; x += stepX) {
                const uint8_t* p = row + static_cast<size_t>(x) * 4;
                if (p[0] > 2 || p[1] > 2 || p[2] > 2) {
                    if (++nonBlack >= 4) break;
                }
            }
        }
        context_->Unmap(staging_.get(), 0);
        return nonBlack < 4;
    }

    void clearLastGpuTexture() {
        gpuCopyTex_.reset();
        gpuCopyW_ = gpuCopyH_ = 0;
    }

    CaptureStatus captureScaled(
        DWORD timeoutMs,
        int dstW,
        int dstH,
        bool forceEmitEvenIfCursorOnly,
        std::vector<uint8_t>& outBgra,
        const std::optional<RECT>& crop = std::nullopt) {
        ID3D11Texture2D* gpuTex = nullptr;
        int srcW = 0, srcH = 0;
        const auto st = captureGpuTexture(timeoutMs, forceEmitEvenIfCursorOnly, gpuTex, srcW, srcH);
        if (st != CaptureStatus::FrameReady || !gpuTex) return st;
        if (!readbackScaledBgra(gpuTex, dstW, dstH, outBgra, crop)) {
            return CaptureStatus::LostOrUnsupported;
        }
        return CaptureStatus::FrameReady;
    }

    ID3D11Texture2D* lastGpuTexture() const { return gpuCopyTex_.get(); }
    int lastWidth() const { return static_cast<int>(gpuCopyW_); }
    int lastHeight() const { return static_cast<int>(gpuCopyH_); }

    void shutdown() {
        gpuCopyTex_.reset();
        staging_.reset();
        duplication_.reset();
        context_.reset();
        device_.reset();
        gpuCopyW_ = gpuCopyH_ = 0;
        stagingW_ = stagingH_ = 0;
        adapterLuid_ = LUID{};
        vendorId_ = 0;
    }

private:
    bool ensureStaging(const D3D11_TEXTURE2D_DESC& desc) {
        if (staging_ && stagingW_ == desc.Width && stagingH_ == desc.Height) return true;
        staging_.reset();
        D3D11_TEXTURE2D_DESC sdesc = desc;
        sdesc.Usage = D3D11_USAGE_STAGING;
        sdesc.BindFlags = 0;
        sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        sdesc.MiscFlags = 0;
        if (FAILED(device_->CreateTexture2D(&sdesc, nullptr, staging_.put())) || !staging_) {
            return false;
        }
        stagingW_ = desc.Width;
        stagingH_ = desc.Height;
        return true;
    }

    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    ComPtr<IDXGIOutputDuplication> duplication_;
    ComPtr<ID3D11Texture2D> gpuCopyTex_;
    ComPtr<ID3D11Texture2D> staging_;
    UINT gpuCopyW_ = 0, gpuCopyH_ = 0;
    UINT stagingW_ = 0, stagingH_ = 0;
    LUID adapterLuid_{};
    UINT vendorId_ = 0;
    HRESULT lastDuplicateHr_ = S_OK;
};

bool captureGdiBitBlt(
    int srcPhysX,
    int srcPhysY,
    int srcPhysW,
    int srcPhysH,
    int dstW,
    int dstH,
    std::vector<uint8_t>& outBgra,
    bool highQualityScreenshot = false) {
    syncThreadInputDesktop();
    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return false;
    HDC memDc = CreateCompatibleDC(screenDc);
    if (!memDc) {
        ReleaseDC(nullptr, screenDc);
        return false;
    }

    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = dstW;
    bmi.bmiHeader.biHeight = -dstH; // top-down BGRA
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;

    void* bits = nullptr;
    HBITMAP dib = CreateDIBSection(memDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!dib || !bits) {
        if (dib) DeleteObject(dib);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
        return false;
    }

    HGDIOBJ oldObj = SelectObject(memDc, dib);
    const bool useHalftone = highQualityScreenshot && (srcPhysW != dstW || srcPhysH != dstH);
    SetStretchBltMode(memDc, useHalftone ? HALFTONE : COLORONCOLOR);
    SetBrushOrgEx(memDc, 0, 0, nullptr);
    // ADR-0151 Invariant 4: Always include `CAPTUREBLT` so `WS_EX_LAYERED` windows, menus, and popups render cleanly.
    const DWORD rop = SRCCOPY | CAPTUREBLT;
    const BOOL ok = StretchBlt(
        memDc,
        0,
        0,
        dstW,
        dstH,
        screenDc,
        srcPhysX,
        srcPhysY,
        srcPhysW,
        srcPhysH,
        rop);

    if (ok) {
        const size_t totalBytes = static_cast<size_t>(dstW) * static_cast<size_t>(dstH) * 4;
        outBgra.resize(totalBytes);
        std::memcpy(outBgra.data(), bits, totalBytes);
        for (size_t i = 3; i < totalBytes; i += 4) {
            outBgra[i] = 0xFF;
        }
    }

    SelectObject(memDc, oldObj);
    DeleteObject(dib);
    DeleteDC(memDc);
    ReleaseDC(nullptr, screenDc);
    return ok != FALSE;
}

// ── Hardware D3D11 + Media Foundation Ultra-Low-Latency H.264 Encoder ──
// Combines nnDesk (`win_mf_common.rs`, `win_mf_enc.rs`, `win_mf_enc_vram.rs`, `win_mf_tuning.rs`)
// and CrossDesk/MiniRTC (`wmf_video_encoder.cpp`) best practices:
// 1. Enumerates hardware encoders WITH `MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_HARDWARE` (unlocking
//    RTX NVENC, Intel QSV, and AMD AMF MFTs);
// 2. Binds `IMFDXGIDeviceManager` BEFORE media-type negotiation and feeds GPU `DXGI_FORMAT_NV12`
//    surfaces directly via `MFCreateDXGISurfaceBuffer` (with seamless Optimus cross-GPU bridge);
// 3. Configures LowDelayVBR (1.5x burst, 0.5s VBV), 0 B-frames, 60s long GOP, CABAC High Profile,
//    `QualityVsSpeed = 33`, and BT.709 VUI color metadata.

bool createHardwareD3d11DeviceForVendor(
    UINT preferredVendor,
    ComPtr<ID3D11Device>& outDev,
    ComPtr<ID3D11DeviceContext>& outCtx) {
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(factory.put())))) {
        return false;
    }

    ComPtr<IDXGIAdapter1> bestAdapter;
    int64_t bestScore = -1;
    for (UINT i = 0;; ++i) {
        ComPtr<IDXGIAdapter1> adapter;
        if (factory->EnumAdapters1(i, adapter.put()) == DXGI_ERROR_NOT_FOUND) break;
        DXGI_ADAPTER_DESC1 desc{};
        if (FAILED(adapter->GetDesc1(&desc))) continue;
        if ((desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0 || desc.VendorId == 0x1414) continue;
        // Skip virtual display adapters with 0 dedicated VRAM & unknown vendor
        if (desc.VendorId != 0x10DE && desc.VendorId != 0x8086 && desc.VendorId != 0x1002 &&
            desc.DedicatedVideoMemory == 0) {
            continue;
        }
        int64_t score = static_cast<int64_t>(desc.DedicatedVideoMemory / (1024 * 1024));
        if (preferredVendor != 0 && desc.VendorId == preferredVendor) score += 10'000'000;
        else if (desc.VendorId == 0x10DE) score += 1'000'000;
        else if (desc.VendorId == 0x1002) score += 800'000;
        else if (desc.VendorId == 0x8086) score += 500'000;
        if (score > bestScore) {
            bestScore = score;
            bestAdapter = adapter;
        }
    }
    if (!bestAdapter) return false;

    static constexpr D3D_FEATURE_LEVEL kLevels[] = {
        D3D_FEATURE_LEVEL_11_1,
        D3D_FEATURE_LEVEL_11_0,
        D3D_FEATURE_LEVEL_10_1,
        D3D_FEATURE_LEVEL_10_0,
    };
    D3D_FEATURE_LEVEL levelOut = D3D_FEATURE_LEVEL_11_0;
    const HRESULT hr = D3D11CreateDevice(
        bestAdapter.get(),
        D3D_DRIVER_TYPE_UNKNOWN,
        nullptr,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
        kLevels,
        static_cast<UINT>(std::size(kLevels)),
        D3D11_SDK_VERSION,
        outDev.put(),
        &levelOut,
        outCtx.put());
    if (FAILED(hr) || !outDev || !outCtx) return false;
    enableD3d11Multithread(outDev.get());
    return true;
}

std::wstring readMftFriendlyName(IMFActivate* act) {
    if (!act) return L"";
    WCHAR buf[256]{};
    UINT32 len = 0;
    if (SUCCEEDED(act->GetString(MFT_FRIENDLY_NAME_Attribute, buf, 255, &len)) && len > 0) {
        return std::wstring(buf, len);
    }
    return L"";
}

UINT inferVendorFromMftName(const std::wstring& name) {
    std::wstring lower = name;
    for (wchar_t& c : lower) c = static_cast<wchar_t>(std::towlower(c));
    if (lower.find(L"nvidia") != std::wstring::npos || lower.find(L"nvenc") != std::wstring::npos) return 0x10DE;
    if (lower.find(L"intel") != std::wstring::npos || lower.find(L"quicksync") != std::wstring::npos || lower.find(L"qsv") != std::wstring::npos) return 0x8086;
    if (lower.find(L"amd") != std::wstring::npos || lower.find(L"amf") != std::wstring::npos || lower.find(L"radeon") != std::wstring::npos) return 0x1002;
    return 0;
}

class AsyncMftEventCallback final : public IMFAsyncCallback {
public:
    AsyncMftEventCallback() : eventHandle_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {}

    ~AsyncMftEventCallback() {
        if (eventHandle_) {
            CloseHandle(eventHandle_);
            eventHandle_ = nullptr;
        }
    }

    HANDLE eventHandle() const { return eventHandle_; }

    ComPtr<IMFAsyncResult> takeResult() {
        std::lock_guard<std::mutex> lock(mu_);
        return std::move(result_);
    }

    void clearResult() {
        std::lock_guard<std::mutex> lock(mu_);
        result_.reset();
        if (eventHandle_) {
            ResetEvent(eventHandle_);
        }
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (IsEqualIID(riid, __uuidof(IUnknown)) || IsEqualIID(riid, __uuidof(IMFAsyncCallback))) {
            *ppv = static_cast<IMFAsyncCallback*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return refCount_.fetch_add(1, std::memory_order_relaxed) + 1;
    }

    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG next = refCount_.fetch_sub(1, std::memory_order_acq_rel) - 1;
        if (next == 0) {
            delete this;
        }
        return next;
    }

    HRESULT STDMETHODCALLTYPE GetParameters(DWORD* pdwFlags, DWORD* pdwQueue) override {
        if (pdwFlags) *pdwFlags = 0;
        if (pdwQueue) *pdwQueue = MFASYNC_CALLBACK_QUEUE_MULTITHREADED;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE Invoke(IMFAsyncResult* pAsyncResult) override {
        if (pAsyncResult) {
            std::lock_guard<std::mutex> lock(mu_);
            pAsyncResult->AddRef();
            result_.attach(pAsyncResult);
        }
        if (eventHandle_) {
            SetEvent(eventHandle_);
        }
        return S_OK;
    }

private:
    std::atomic<ULONG> refCount_{1};
    HANDLE eventHandle_ = nullptr;
    std::mutex mu_;
    ComPtr<IMFAsyncResult> result_;
};

class MfH264Encoder {
public:
    MfH264Encoder(int width, int height, int bitrateKbps, int maxFps)
        : width_(std::max(16, (width + 1) & ~1)),
          height_(std::max(16, (height + 1) & ~1)),
          bitrateKbps_(std::clamp(bitrateKbps, 100, 100000)),
          maxFps_(std::clamp(maxFps, 1, 120)) {}

    ~MfH264Encoder() { shutdown(); }

    bool isHardware() const { return isHardware_; }
    bool hasFatalError() const { return fatalError_; }
    bool supportsVram() const { return vramEnabled_ && d3dDevice_ && d3dContext_; }

    bool init(ID3D11Device* captureDevice = nullptr, ID3D11DeviceContext* captureContext = nullptr, UINT captureVendorId = 0) {
        // 1. Hardware GPU MFTs MUST include MFT_ENUM_FLAG_ASYNCMFT (NVENC, Intel QSV, AMD AMF are all async MFTs!).
        if (tryInitHardware(captureDevice, captureContext, captureVendorId)) {
            return true;
        }
        shutdown();
        // 2. Fallback to synchronous/local software MFT (`CMSH264EncoderMFT`)
        if (tryInitWithFlags(MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER)) {
            return true;
        }
        shutdown();
        ComPtr<IMFTransform> mft;
        if (SUCCEEDED(CoCreateInstance(
                kClsidCmsH264EncoderMft,
                nullptr,
                CLSCTX_INPROC_SERVER,
                __uuidof(IMFTransform),
                reinterpret_cast<void**>(mft.put())))) {
            if (configureTransform(std::move(mft), nullptr, nullptr, false)) {
                return true;
            }
        }
        shutdown();
        return false;
    }

    void applyRateControl(int bitrateKbps, int maxFps) {
        bitrateKbps_ = std::clamp(bitrateKbps, 100, 100000);
        maxFps_ = std::clamp(maxFps, 1, 120);
        if (!codecApi_) return;
        const ULONG meanBps = static_cast<ULONG>(bitrateKbps_ * 1000);
        const ULONG maxBps = static_cast<ULONG>(std::min<uint64_t>(
            300'000'000ULL,
            (static_cast<uint64_t>(meanBps) * (bitrateKbps_ <= 3000 ? 5 : 6)) / 4));
        const ULONG vbvDiv = (bitrateKbps_ <= 3000) ? 28 : 16;
        const ULONG vbvBytes = std::clamp<ULONG>(meanBps / vbvDiv, 16384, 860 * 1024);
        // Never rewrite CODECAPI_AVEncCommonQualityVsSpeed mid-stream: Intel QSV / AMD AMF treat it as
        // a pre-stream static attribute and may emit MEError or unrequested MFT resets on mid-stream writes.
        setCodecU32(CODECAPI_AVEncCommonMeanBitRate, meanBps);
        setCodecU32(CODECAPI_AVEncCommonMaxBitRate, maxBps);
        setCodecU32(CODECAPI_AVEncCommonBufferSize, vbvBytes);
    }

    std::optional<EncodedH264Frame> encodeTexture(
        ID3D11Texture2D* srcBgraTex,
        DxgiDuplicator& duplicator,
        bool forceKeyframe,
        const std::optional<RECT>& srcCrop = std::nullopt) {
        if (!mft_ || !srcBgraTex) return std::nullopt;

        if (supportsVram()) {
            ID3D11Texture2D* encBgraTex = nullptr;
            if (sameD3d11Device(srcBgraTex, d3dDevice_.get())) {
                encBgraTex = srcBgraTex;
            } else if (duplicator.uploadCrossAdapterTexture(srcBgraTex, d3dDevice_.get(), d3dContext_.get(), crossUploadTex_)) {
                encBgraTex = crossUploadTex_.get();
            }

            if (encBgraTex) {
                D3D11_TEXTURE2D_DESC desc{};
                encBgraTex->GetDesc(&desc);
                const int inW = static_cast<int>(desc.Width);
                const int inH = static_cast<int>(desc.Height);
                if (!vramVp_.matches(inW, inH, width_, height_)) {
                    vramVp_.init(d3dDevice_.get(), d3dContext_.get(), inW, inH, width_, height_);
                }
                if (ID3D11Texture2D* nv12Tex = vramVp_.process(encBgraTex, srcCrop)) {
                    ComPtr<IMFMediaBuffer> dxgiBuf;
                    if (SUCCEEDED(MFCreateDXGISurfaceBuffer(
                            __uuidof(ID3D11Texture2D), nv12Tex, 0, FALSE, dxgiBuf.put())) && dxgiBuf) {
                        ComPtr<IMF2DBuffer> buf2d;
                        DWORD contigLen = 0;
                        if (SUCCEEDED(dxgiBuf->QueryInterface(__uuidof(IMF2DBuffer), reinterpret_cast<void**>(buf2d.put()))) &&
                            buf2d && SUCCEEDED(buf2d->GetContiguousLength(&contigLen)) && contigLen > 0) {
                            dxgiBuf->SetCurrentLength(contigLen);
                        } else {
                            DWORD maxLen = 0;
                            if (SUCCEEDED(dxgiBuf->GetMaxLength(&maxLen)) && maxLen > 0) {
                                dxgiBuf->SetCurrentLength(maxLen);
                            }
                        }
                        if (auto res = submitBufferAndCollect(dxgiBuf.get(), forceKeyframe)) {
                            return res;
                        }
                        if (fatalError_ || frameIndex_ > 2) {
                            return std::nullopt;
                        }
                    }
                    // Quirky startup driver rejected DXGI surface buffer on frame 0..2 -> fall back cleanly to CPU NV12
                    vramEnabled_ = false;
                }
            }
        }

        // Seamless CPU NV12 fallback (still uses hardware MFT if active!)
        if (!duplicator.readbackScaledBgra(srcBgraTex, width_, height_, cpuFallbackBgra_, srcCrop)) {
            return std::nullopt;
        }
        return encodeBgra(cpuFallbackBgra_.data(), forceKeyframe);
    }

    std::optional<EncodedH264Frame> encodeBgra(const uint8_t* bgra, bool forceKeyframe) {
        if (!mft_ || !bgra) return std::nullopt;

        // Hardware MFTs bound to IMFDXGIDeviceManager (NVENC / QSV / AMF) expect DXGI VRAM surfaces;
        // upload BGRA into `d3dDevice_` and run the hardware NV12 VideoProcessor so D3D11-bound MFTs never reject CPU buffers.
        if (supportsVram()) {
            D3D11_TEXTURE2D_DESC curDesc{};
            if (cpuUploadTex_) cpuUploadTex_->GetDesc(&curDesc);
            if (!cpuUploadTex_ || static_cast<int>(curDesc.Width) != width_ || static_cast<int>(curDesc.Height) != height_) {
                cpuUploadTex_.reset();
                D3D11_TEXTURE2D_DESC udesc{};
                udesc.Width = static_cast<UINT>(width_);
                udesc.Height = static_cast<UINT>(height_);
                udesc.MipLevels = 1;
                udesc.ArraySize = 1;
                udesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                udesc.SampleDesc.Count = 1;
                udesc.Usage = D3D11_USAGE_DEFAULT;
                udesc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
                if (FAILED(d3dDevice_->CreateTexture2D(&udesc, nullptr, cpuUploadTex_.put())) || !cpuUploadTex_) {
                    udesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                    d3dDevice_->CreateTexture2D(&udesc, nullptr, cpuUploadTex_.put());
                }
            }
            if (cpuUploadTex_) {
                d3dContext_->UpdateSubresource(cpuUploadTex_.get(), 0, nullptr, bgra, static_cast<UINT>(width_ * 4), 0);
                if (!vramVp_.matches(width_, height_, width_, height_)) {
                    vramVp_.init(d3dDevice_.get(), d3dContext_.get(), width_, height_, width_, height_);
                }
                if (ID3D11Texture2D* nv12Tex = vramVp_.process(cpuUploadTex_.get(), std::nullopt)) {
                    ComPtr<IMFMediaBuffer> dxgiBuf;
                    if (SUCCEEDED(MFCreateDXGISurfaceBuffer(
                            __uuidof(ID3D11Texture2D), nv12Tex, 0, FALSE, dxgiBuf.put())) && dxgiBuf) {
                        ComPtr<IMF2DBuffer> buf2d;
                        DWORD contigLen = 0;
                        if (SUCCEEDED(dxgiBuf->QueryInterface(__uuidof(IMF2DBuffer), reinterpret_cast<void**>(buf2d.put()))) &&
                            buf2d && SUCCEEDED(buf2d->GetContiguousLength(&contigLen)) && contigLen > 0) {
                            dxgiBuf->SetCurrentLength(contigLen);
                        } else {
                            DWORD maxLen = 0;
                            if (SUCCEEDED(dxgiBuf->GetMaxLength(&maxLen)) && maxLen > 0) {
                                dxgiBuf->SetCurrentLength(maxLen);
                            }
                        }
                        if (auto res = submitBufferAndCollect(dxgiBuf.get(), forceKeyframe)) {
                            return res;
                        }
                    }
                }
            }
        }

        convertBgraToNv12(bgra, width_, height_, nv12Buf_);

        ComPtr<IMFMediaBuffer> inBuf;
        if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(nv12Buf_.size()), inBuf.put()))) {
            return std::nullopt;
        }
        BYTE* dstPtr = nullptr;
        if (FAILED(inBuf->Lock(&dstPtr, nullptr, nullptr))) {
            return std::nullopt;
        }
        std::memcpy(dstPtr, nv12Buf_.data(), nv12Buf_.size());
        inBuf->Unlock();
        inBuf->SetCurrentLength(static_cast<DWORD>(nv12Buf_.size()));

        return submitBufferAndCollect(inBuf.get(), forceKeyframe);
    }

    void shutdown() {
        vramVp_.shutdown();
        crossUploadTex_.reset();
        cpuUploadTex_.reset();
        if (mft_) {
            if (isAsync_ && eventGen_ && asyncEventPending_ && asyncCallback_ && asyncCallback_->eventHandle()) {
                if (WaitForSingleObject(asyncCallback_->eventHandle(), 60) == WAIT_OBJECT_0) {
                    if (auto res = asyncCallback_->takeResult()) {
                        ComPtr<IMFMediaEvent> ignoredEv;
                        eventGen_->EndGetEvent(res.get(), ignoredEv.put());
                    }
                    asyncEventPending_ = false;
                }
            }
            mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, inStreamId_);
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
            if (isAsync_ && eventGen_ && !asyncEventPending_) {
                const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(80);
                while (std::chrono::steady_clock::now() < deadline) {
                    ComPtr<IMFMediaEvent> ev;
                    const HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, ev.put());
                    if (hr == MF_E_NO_EVENTS_AVAILABLE) {
                        std::this_thread::sleep_for(std::chrono::milliseconds(1));
                        continue;
                    }
                    if (FAILED(hr) || !ev) break;
                    MediaEventType met = MEUnknown;
                    ev->GetType(&met);
                    if (met == METransformHaveOutput) {
                        drainSingleOutputPacket(nullptr);
                    } else if (met == METransformDrainComplete) {
                        break;
                    }
                }
            }
            mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            ComPtr<IMFShutdown> mfShut;
            if (SUCCEEDED(mft_->QueryInterface(__uuidof(IMFShutdown), reinterpret_cast<void**>(mfShut.put()))) && mfShut) {
                mfShut->Shutdown();
            }
        }
        asyncCallback_.reset();
        asyncEventPending_ = false;
        fatalError_ = false;
        eventGen_.reset();
        codecApi_.reset();
        mft_.reset();
        if (activate_) {
            activate_->ShutdownObject();
            activate_.reset();
        }
        dxgiManager_.reset();
        d3dContext_.reset();
        d3dDevice_.reset();
        isAsync_ = false;
        isHardware_ = false;
        vramEnabled_ = false;
        needInputCount_ = 0;
        haveOutputCount_ = 0;
    }

private:
    int width_;
    int height_;
    int bitrateKbps_;
    int maxFps_;
    DWORD inStreamId_ = 0;
    DWORD outStreamId_ = 0;
    bool isAsync_ = false;
    bool isHardware_ = false;
    bool vramEnabled_ = false;
    bool asyncEventPending_ = false;
    bool fatalError_ = false;
    int needInputCount_ = 0;
    int haveOutputCount_ = 0;
    int64_t frameIndex_ = 0;

    ComPtr<IMFActivate> activate_;
    ComPtr<IMFTransform> mft_;
    ComPtr<ICodecAPI> codecApi_;
    ComPtr<IMFMediaEventGenerator> eventGen_;
    ComPtr<AsyncMftEventCallback> asyncCallback_;
    ComPtr<ID3D11Device> d3dDevice_;
    ComPtr<ID3D11DeviceContext> d3dContext_;
    ComPtr<IMFDXGIDeviceManager> dxgiManager_;
    D3d11VramVideoProcessor vramVp_;
    ComPtr<ID3D11Texture2D> crossUploadTex_;
    ComPtr<ID3D11Texture2D> cpuUploadTex_;
    std::vector<uint8_t> cpuFallbackBgra_;
    std::vector<uint8_t> nv12Buf_;
    std::vector<uint8_t> cachedSps_;
    std::vector<uint8_t> cachedPps_;
    std::vector<uint8_t> lastRawOutput_;
    bool lastCleanPoint_ = false;

    bool setCodecBool(const GUID& key, bool val) {
        if (!codecApi_) return false;
        VARIANT vb{};
        vb.vt = VT_BOOL;
        vb.boolVal = val ? VARIANT_TRUE : VARIANT_FALSE;
        if (SUCCEEDED(codecApi_->SetValue(&key, &vb))) return true;
        VARIANT vu{};
        vu.vt = VT_UI4;
        vu.ulVal = val ? 1 : 0;
        return SUCCEEDED(codecApi_->SetValue(&key, &vu));
    }

    bool setCodecU32(const GUID& key, ULONG val) {
        if (!codecApi_) return false;
        VARIANT v{};
        v.vt = VT_UI4;
        v.ulVal = val;
        return SUCCEEDED(codecApi_->SetValue(&key, &v));
    }

    bool tryInitHardware(ID3D11Device* captureDevice, ID3D11DeviceContext* captureContext, UINT captureVendorId) {
        MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, MFVideoFormat_H264};
        IMFActivate** activates = nullptr;
        UINT32 count = 0;
        const UINT32 hwFlags =
            MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;
        if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, hwFlags, nullptr, &outInfo, &activates, &count)) ||
            count == 0 || !activates) {
            return false;
        }

        struct Candidate {
            IMFActivate* act;
            UINT vendor;
            int score;
        };
        std::vector<Candidate> cands;
        cands.reserve(count);
        for (UINT32 i = 0; i < count; ++i) {
            const std::wstring name = readMftFriendlyName(activates[i]);
            const UINT vendor = inferVendorFromMftName(name);
            int score = 100;
            // Prefer discrete NVENC first (fastest 2ms ultra-low-latency & best text AQ),
            // or same-vendor zero-copy GPU when capture device matches!
            if (vendor == 0x10DE) score = 950;
            else if (vendor == 0x1002) score = 850;
            else if (vendor == 0x8086) score = 800;
            if (captureVendorId != 0 && vendor == captureVendorId) {
                score += 200; // Same-GPU zero-PCIe-copy bonus!
            }
            cands.push_back(Candidate{activates[i], vendor, score});
        }
        std::sort(cands.begin(), cands.end(), [](const Candidate& a, const Candidate& b) {
            return a.score > b.score;
        });

        bool ok = false;
        for (const auto& c : cands) {
            if (ok) break;
            ComPtr<IMFTransform> candidate;
            if (FAILED(c.act->ActivateObject(__uuidof(IMFTransform), reinterpret_cast<void**>(candidate.put()))) || !candidate) {
                continue;
            }
            c.act->AddRef();
            activate_.attach(c.act);

            // Pick matching D3D11 device: reuse captureDevice when same vendor (0-copy VRAM!),
            // otherwise create dedicated hardware D3D11 device for this encoder vendor (e.g. RTX 5070 NVENC).
            ComPtr<ID3D11Device> encDev;
            ComPtr<ID3D11DeviceContext> encCtx;
            if (captureDevice && captureContext && (c.vendor == 0 || c.vendor == captureVendorId)) {
                captureDevice->AddRef();
                encDev.attach(captureDevice);
                captureContext->AddRef();
                encCtx.attach(captureContext);
            } else {
                createHardwareD3d11DeviceForVendor(c.vendor, encDev, encCtx);
            }

            if (configureTransform(std::move(candidate), encDev.get(), encCtx.get(), true)) {
                ok = true;
            } else {
                shutdown();
            }
        }

        for (UINT32 i = 0; i < count; ++i) {
            activates[i]->Release();
        }
        CoTaskMemFree(activates);
        return ok;
    }

    bool tryInitWithFlags(UINT32 flags) {
        MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, MFVideoFormat_H264};
        IMFActivate** activates = nullptr;
        UINT32 count = 0;
        if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, nullptr, &outInfo, &activates, &count)) ||
            count == 0 || !activates) {
            return false;
        }

        bool ok = false;
        for (UINT32 i = 0; i < count && !ok; ++i) {
            ComPtr<IMFTransform> candidate;
            if (SUCCEEDED(activates[i]->ActivateObject(__uuidof(IMFTransform), reinterpret_cast<void**>(candidate.put()))) && candidate) {
                activates[i]->AddRef();
                activate_.attach(activates[i]);
                if (configureTransform(std::move(candidate), nullptr, nullptr, false)) {
                    ok = true;
                } else {
                    shutdown();
                }
            }
        }
        for (UINT32 i = 0; i < count; ++i) {
            activates[i]->Release();
        }
        CoTaskMemFree(activates);
        return ok;
    }

    bool configureTransform(
        ComPtr<IMFTransform> candidate,
        ID3D11Device* d3dDev,
        ID3D11DeviceContext* d3dCtx,
        bool isHw) {
        mft_ = std::move(candidate);
        isHardware_ = isHw;
        isAsync_ = false;
        vramEnabled_ = false;
        needInputCount_ = 0;
        haveOutputCount_ = 0;

        ComPtr<IMFAttributes> attrs;
        bool d3dAware = false;
        if (SUCCEEDED(mft_->GetAttributes(attrs.put())) && attrs) {
            UINT32 asyncFlag = 0;
            if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncFlag)) && asyncFlag != 0) {
                if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) {
                    return false;
                }
                isAsync_ = true;
                mft_->QueryInterface(__uuidof(IMFMediaEventGenerator), reinterpret_cast<void**>(eventGen_.put()));
                if (!eventGen_) return false;
                asyncCallback_.attach(new AsyncMftEventCallback());
                if (!asyncCallback_->eventHandle()) return false;
                asyncEventPending_ = false;
                fatalError_ = false;
            }
            attrs->SetUINT32(MF_LOW_LATENCY, TRUE);
            UINT32 awareVal = 0;
            if (SUCCEEDED(attrs->GetUINT32(MF_SA_D3D11_AWARE, &awareVal)) && awareVal != 0) {
                d3dAware = true;
            }
        }

        // Attach IMFDXGIDeviceManager BEFORE negotiating media types so hardware MFT enables VRAM surface input!
        if (isHw && d3dAware && d3dDev && d3dCtx) {
            UINT resetToken = 0;
            ComPtr<IMFDXGIDeviceManager> mgr;
            if (SUCCEEDED(MFCreateDXGIDeviceManager(&resetToken, mgr.put())) && mgr &&
                SUCCEEDED(mgr->ResetDevice(d3dDev, resetToken)) &&
                SUCCEEDED(mft_->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(mgr.get())))) {
                d3dDev->AddRef();
                d3dDevice_.attach(d3dDev);
                d3dCtx->AddRef();
                d3dContext_.attach(d3dCtx);
                dxgiManager_ = std::move(mgr);
                vramEnabled_ = true;
            }
        }

        DWORD inCount = 0, outCount = 0;
        if (SUCCEEDED(mft_->GetStreamCount(&inCount, &outCount)) && inCount >= 1 && outCount >= 1) {
            std::vector<DWORD> inIds(inCount, 0), outIds(outCount, 0);
            if (SUCCEEDED(mft_->GetStreamIDs(inCount, inIds.data(), outCount, outIds.data()))) {
                inStreamId_ = inIds[0];
                outStreamId_ = outIds[0];
            }
        }

        static const IID kIidICodecAPI = {
            0x901db4c7, 0x31ce, 0x41a2, {0x85, 0xdc, 0x8f, 0xa0, 0xbf, 0x41, 0xb8, 0xda}
        };
        mft_->QueryInterface(kIidICodecAPI, reinterpret_cast<void**>(codecApi_.put()));

        auto applyLowLatencyTuning = [&]() {
            if (!codecApi_) return;
            setCodecBool(CODECAPI_AVLowLatencyMode, true);
            setCodecBool(CODECAPI_AVEncCommonLowLatency, true);
            setCodecBool(CODECAPI_AVEncCommonRealTime, true);
            setCodecU32(CODECAPI_AVEncMPVDefaultBPictureCount, 0);
            // 60-second long GOP prevents periodic 2s I-frame breathing blur; IDR is requested on demand via PLI.
            const ULONG gop = static_cast<ULONG>(std::clamp(maxFps_ * 60, 300, 7200));
            setCodecU32(CODECAPI_AVEncMPVGOPSize, gop);
            // LowDelayVBR (3) with 1.5x burst & 0.5s VBV gives instant sharp text convergence; fallback CBR (0).
            if (!setCodecU32(CODECAPI_AVEncCommonRateControlMode, 3)) {
                setCodecU32(CODECAPI_AVEncCommonRateControlMode, 0);
            }
            // QualityVsSpeed = 33 (nnDesk tuned sweet-spot: avoids slow QSV TU2 / CPU motion-search stalls!)
            setCodecU32(CODECAPI_AVEncCommonQualityVsSpeed, isHw ? (bitrateKbps_ >= 10000 ? 55 : 33) : 20);
            setCodecBool(CODECAPI_AVEncH264CABACEnable, true);
            applyRateControl(bitrateKbps_, maxFps_);
        };
        applyLowLatencyTuning();

        auto stampBt709Metadata = [](IMFMediaType* mt) {
            if (!mt) return;
            mt->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
            mt->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
            mt->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
            mt->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        };

        // 1. Set H.264 output media type (High -> Main -> Base -> driver default)
        ComPtr<IMFMediaType> outType;
        if (FAILED(MFCreateMediaType(outType.put()))) return false;
        outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
        outType->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(bitrateKbps_ * 1000));
        MFSetAttributeSize(outType.get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(width_), static_cast<UINT32>(height_));
        MFSetAttributeRatio(outType.get(), MF_MT_FRAME_RATE, static_cast<UINT32>(maxFps_), 1);
        MFSetAttributeRatio(outType.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        stampBt709Metadata(outType.get());

        bool outputAccepted = false;
        for (const UINT32 prof : {kH264ProfileHigh, kH264ProfileMain, kH264ProfileBase}) {
            outType->SetUINT32(MF_MT_MPEG2_PROFILE, prof);
            if (SUCCEEDED(mft_->SetOutputType(outStreamId_, outType.get(), 0))) {
                outputAccepted = true;
                break;
            }
        }
        if (!outputAccepted) {
            outType->DeleteItem(MF_MT_MPEG2_PROFILE);
            if (SUCCEEDED(mft_->SetOutputType(outStreamId_, outType.get(), 0))) {
                outputAccepted = true;
            }
        }
        if (!outputAccepted) return false;

        // 2. Set NV12 input media type
        ComPtr<IMFMediaType> inType;
        for (DWORD idx = 0; idx < 32; ++idx) {
            ComPtr<IMFMediaType> avail;
            if (FAILED(mft_->GetInputAvailableType(inStreamId_, idx, avail.put()))) break;
            GUID sub{};
            if (SUCCEEDED(avail->GetGUID(MF_MT_SUBTYPE, &sub)) && IsEqualGUID(sub, MFVideoFormat_NV12)) {
                inType = std::move(avail);
                break;
            }
        }
        if (!inType) {
            if (FAILED(MFCreateMediaType(inType.put()))) return false;
            inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
            inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
        }
        MFSetAttributeSize(inType.get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(width_), static_cast<UINT32>(height_));
        MFSetAttributeRatio(inType.get(), MF_MT_FRAME_RATE, static_cast<UINT32>(maxFps_), 1);
        MFSetAttributeRatio(inType.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        stampBt709Metadata(inType.get());
        if (FAILED(mft_->SetInputType(inStreamId_, inType.get(), 0))) {
            return false;
        }

        applyLowLatencyTuning();
        refreshSequenceHeaderCache();

        if (FAILED(mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0))) return false;
        if (FAILED(mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0))) return false;
        return true;
    }

    bool consumeAsyncEvent(IMFMediaEvent* ev) {
        if (!ev) return false;
        MediaEventType met = MEUnknown;
        ev->GetType(&met);
        if (met == METransformNeedInput) {
            ++needInputCount_;
            return true;
        }
        if (met == METransformHaveOutput) {
            ++haveOutputCount_;
            return true;
        }
        if (met == MEError) {
            fatalError_ = true;
            return false;
        }
        if (met == METransformDrainComplete || met == 604) {
            refreshSequenceHeaderCache();
        }
        return false;
    }

    void drainAsyncEventsNonblocking() {
        if (!isAsync_ || !eventGen_ || fatalError_) return;
        // If a previous timed-out BeginGetEvent callback has since completed, harvest it first!
        if (asyncEventPending_ && asyncCallback_ && asyncCallback_->eventHandle()) {
            if (WaitForSingleObject(asyncCallback_->eventHandle(), 0) != WAIT_OBJECT_0) {
                return;
            }
            auto res = asyncCallback_->takeResult();
            asyncEventPending_ = false;
            if (!res) return;
            ComPtr<IMFMediaEvent> ev;
            if (FAILED(eventGen_->EndGetEvent(res.get(), ev.put())) || !ev) {
                fatalError_ = true;
                return;
            }
            consumeAsyncEvent(ev.get());
        }
        while (!fatalError_) {
            ComPtr<IMFMediaEvent> ev;
            const HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, ev.put());
            if (hr == MF_E_NO_EVENTS_AVAILABLE) break;
            if (FAILED(hr) || !ev) break;
            consumeAsyncEvent(ev.get());
        }
    }

    bool waitNextAsyncEventUntil(std::chrono::steady_clock::time_point deadline) {
        if (!isAsync_ || !eventGen_ || !asyncCallback_ || !asyncCallback_->eventHandle() || fatalError_) {
            return false;
        }
        while (!fatalError_) {
            if (!asyncEventPending_) {
                ComPtr<IMFMediaEvent> ev;
                const HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, ev.put());
                if (SUCCEEDED(hr) && ev) {
                    if (consumeAsyncEvent(ev.get())) return true;
                    continue;
                }
                if (hr != MF_E_NO_EVENTS_AVAILABLE) {
                    fatalError_ = true;
                    return false;
                }
                if (std::chrono::steady_clock::now() >= deadline) {
                    return false;
                }
                asyncCallback_->clearResult();
                if (FAILED(eventGen_->BeginGetEvent(asyncCallback_.get(), nullptr))) {
                    fatalError_ = true;
                    return false;
                }
                asyncEventPending_ = true;
            }

            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline) {
                return false;
            }
            const auto remUs = std::chrono::duration_cast<std::chrono::microseconds>(deadline - now).count();
            const DWORD waitMs = static_cast<DWORD>(std::clamp<int64_t>((remUs + 999) / 1000, 1, 500));
            const DWORD waitRc = WaitForSingleObject(asyncCallback_->eventHandle(), waitMs);
            if (waitRc == WAIT_TIMEOUT) {
                return false;
            }
            if (waitRc != WAIT_OBJECT_0) {
                fatalError_ = true;
                return false;
            }
            auto res = asyncCallback_->takeResult();
            asyncEventPending_ = false;
            if (!res) {
                fatalError_ = true;
                return false;
            }
            ComPtr<IMFMediaEvent> ev;
            if (FAILED(eventGen_->EndGetEvent(res.get(), ev.put())) || !ev) {
                fatalError_ = true;
                return false;
            }
            if (consumeAsyncEvent(ev.get())) {
                return true;
            }
        }
        return false;
    }

    std::optional<EncodedH264Frame> submitBufferAndCollect(IMFMediaBuffer* mediaBuf, bool forceKeyframe) {
        if (!mft_ || !mediaBuf) return std::nullopt;
        if ((forceKeyframe || frameIndex_ == 0) && codecApi_) {
            if (!setCodecU32(CODECAPI_AVEncVideoForceKeyFrame, 1)) {
                setCodecBool(CODECAPI_AVEncVideoForceKeyFrame, true);
            }
        }

        ComPtr<IMFSample> sample;
        if (FAILED(MFCreateSample(sample.put()))) return std::nullopt;
        sample->AddBuffer(mediaBuf);
        const LONGLONG dur = 10'000'000LL / std::max(1, maxFps_);
        const LONGLONG pts = frameIndex_ * dur;
        ++frameIndex_;
        sample->SetSampleTime(pts);
        sample->SetSampleDuration(dur);

        if (isAsync_ && eventGen_) {
            if (!feedAsyncAndCollect(sample.get())) return std::nullopt;
        } else {
            if (FAILED(mft_->ProcessInput(inStreamId_, sample.get(), 0))) return std::nullopt;
            if (!collectSyncOutput()) return std::nullopt;
        }
        if (lastRawOutput_.empty()) return std::nullopt;
        return packageAnnexB(lastRawOutput_, lastCleanPoint_ || forceKeyframe || frameIndex_ == 1);
    }

    void refreshSequenceHeaderCache() {
        if (!mft_) return;
        ComPtr<IMFMediaType> curOut;
        if (FAILED(mft_->GetOutputCurrentType(outStreamId_, curOut.put())) || !curOut) return;
        UINT32 seqLen = 0;
        if (SUCCEEDED(curOut->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &seqLen)) && seqLen > 0) {
            std::vector<uint8_t> blob(seqLen);
            if (SUCCEEDED(curOut->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, blob.data(), seqLen, &seqLen))) {
                for (const auto& nal : parseAnnexBNals(blob.data(), seqLen)) {
                    if (nal.type == 7) cachedSps_ = nal.bytes;
                    else if (nal.type == 8) cachedPps_ = nal.bytes;
                }
            }
        }
    }

    // Returns: 1 = got output bytes, 0 = need more input / error, -1 = stream change handled (async caller must await next HaveOutput!)
    int drainSingleOutputPacket(std::vector<uint8_t>* appendTo) {
        MFT_OUTPUT_STREAM_INFO streamInfo{};
        if (FAILED(mft_->GetOutputStreamInfo(outStreamId_, &streamInfo))) {
            return 0;
        }
        const bool mftProvidesSamples =
            (streamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;

        ComPtr<IMFSample> outSample;
        if (!mftProvidesSamples) {
            if (FAILED(MFCreateSample(outSample.put()))) return 0;
            ComPtr<IMFMediaBuffer> outBuf;
            const DWORD allocBytes = std::max<DWORD>(streamInfo.cbSize, std::max<DWORD>(512 * 1024, static_cast<DWORD>(width_ * height_)));
            if (FAILED(MFCreateMemoryBuffer(allocBytes, outBuf.put()))) return 0;
            outSample->AddBuffer(outBuf.get());
        }

        MFT_OUTPUT_DATA_BUFFER outData{};
        outData.dwStreamID = outStreamId_;
        outData.pSample = outSample.get();
        DWORD status = 0;
        const HRESULT hr = mft_->ProcessOutput(0, 1, &outData, &status);
        if (outData.pEvents) {
            outData.pEvents->Release();
            outData.pEvents = nullptr;
        }
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            ComPtr<IMFMediaType> newOut;
            if (SUCCEEDED(mft_->GetOutputAvailableType(outStreamId_, 0, newOut.put())) && newOut) {
                mft_->SetOutputType(outStreamId_, newOut.get(), 0);
                refreshSequenceHeaderCache();
            }
            if (mftProvidesSamples && outData.pSample) outData.pSample->Release();
            return -1;
        }
        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT || FAILED(hr)) {
            if (mftProvidesSamples && outData.pSample) outData.pSample->Release();
            return 0;
        }

        IMFSample* finalSample = outData.pSample;
        if (!finalSample) return 0;

        UINT32 clean = 0;
        if (SUCCEEDED(finalSample->GetUINT32(MFSampleExtension_CleanPoint, &clean)) && clean != 0) {
            lastCleanPoint_ = true;
        }

        if (appendTo) {
            ComPtr<IMFMediaBuffer> contig;
            if (SUCCEEDED(finalSample->ConvertToContiguousBuffer(contig.put())) && contig) {
                BYTE* ptr = nullptr;
                DWORD curLen = 0;
                if (SUCCEEDED(contig->Lock(&ptr, nullptr, &curLen)) && ptr && curLen > 0) {
                    appendTo->insert(appendTo->end(), ptr, ptr + curLen);
                    contig->Unlock();
                }
            }
        }
        if (mftProvidesSamples && outData.pSample) {
            outData.pSample->Release();
        }
        return 1;
    }

    bool collectSyncOutput() {
        lastRawOutput_.clear();
        lastCleanPoint_ = false;
        for (int guard = 0; guard < 8; ++guard) {
            const int st = drainSingleOutputPacket(&lastRawOutput_);
            if (st == -1) continue; // Synchronous MFT stream change -> retry ProcessOutput immediately
            if (st == 0) break;
        }
        return !lastRawOutput_.empty();
    }

    bool feedAsyncAndCollect(IMFSample* sample) {
        lastRawOutput_.clear();
        lastCleanPoint_ = false;
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(220);

        drainAsyncEventsNonblocking();
        while (needInputCount_ == 0 && waitNextAsyncEventUntil(deadline)) {}
        if (needInputCount_ == 0 || fatalError_) return false;

        HRESULT inHr = mft_->ProcessInput(inStreamId_, sample, 0);
        if (inHr == MF_E_NOTACCEPTING) {
            drainAsyncEventsNonblocking();
            if (haveOutputCount_ > 0) {
                --haveOutputCount_;
                drainSingleOutputPacket(nullptr);
            }
            inHr = mft_->ProcessInput(inStreamId_, sample, 0);
        }
        if (FAILED(inHr)) return false;
        --needInputCount_;

        while (std::chrono::steady_clock::now() < deadline) {
            drainAsyncEventsNonblocking();
            while (haveOutputCount_ == 0 && waitNextAsyncEventUntil(deadline)) {}
            if (haveOutputCount_ == 0) break;
            --haveOutputCount_;
            const int st = drainSingleOutputPacket(&lastRawOutput_);
            if (st == -1) {
                // Async MFT emitted STREAM_CHANGE; wait for the next METransformHaveOutput carrying the encoded NALUs!
                continue;
            }
            if (st == 1 && !lastRawOutput_.empty()) {
                return true;
            }
        }
        return !lastRawOutput_.empty();
    }

    EncodedH264Frame packageAnnexB(const std::vector<uint8_t>& raw, bool hintKeyframe) {
        refreshSequenceHeaderCache();
        auto nals = parseAnnexBNals(raw.data(), raw.size());
        bool isKeyframe = false;
        bool hasSps = false;
        bool hasPps = false;

        for (const auto& nal : nals) {
            if (nal.type == 7) {
                cachedSps_ = nal.bytes;
                hasSps = true;
            } else if (nal.type == 8) {
                cachedPps_ = nal.bytes;
                hasPps = true;
            } else if (nal.type == 5) {
                isKeyframe = true;
            }
        }
        if (!isKeyframe && hintKeyframe && !nals.empty()) {
            bool hasNonIdrSlice = false;
            for (const auto& nal : nals) {
                if (nal.type == 1) hasNonIdrSlice = true;
            }
            if (!hasNonIdrSlice) isKeyframe = true;
        }

        static constexpr uint8_t kStartCode[4] = {0x00, 0x00, 0x00, 0x01};
        EncodedH264Frame out;
        out.keyframe = isKeyframe;
        out.width = width_;
        out.height = height_;

        if (isKeyframe) {
            if (!hasSps && !cachedSps_.empty()) {
                out.data.insert(out.data.end(), kStartCode, kStartCode + 4);
                out.data.insert(out.data.end(), cachedSps_.begin(), cachedSps_.end());
                out.nalTypes.push_back(7);
            }
            if (!hasPps && !cachedPps_.empty()) {
                out.data.insert(out.data.end(), kStartCode, kStartCode + 4);
                out.data.insert(out.data.end(), cachedPps_.begin(), cachedPps_.end());
                out.nalTypes.push_back(8);
            }
        }

        for (const auto& nal : nals) {
            // Strip CBR filler data NALUs (H.264 nal_unit_type == 12) so static screens waste zero wire bytes.
            if (nal.type == 12) continue;
            out.data.insert(out.data.end(), kStartCode, kStartCode + 4);
            out.data.insert(out.data.end(), nal.bytes.begin(), nal.bytes.end());
            out.nalTypes.push_back(nal.type);
        }
        return out;
    }
};

bool probeMfH264Supported() {
    static std::once_flag sOnce;
    static bool sSupported = false;
    std::call_once(sOnce, []() {
        // Fast <1ms registry/MFT enumeration first so `probe` never cold-wakes a sleeping dGPU!
        MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, MFVideoFormat_H264};
        IMFActivate** activates = nullptr;
        UINT32 count = 0;
        const UINT32 hwFlags =
            MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;
        if (SUCCEEDED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, hwFlags, nullptr, &outInfo, &activates, &count)) &&
            activates) {
            for (UINT32 i = 0; i < count; ++i) activates[i]->Release();
            CoTaskMemFree(activates);
            if (count > 0) {
                sSupported = true;
                return;
            }
        }
        MfH264Encoder enc(320, 180, 500, 30);
        sSupported = enc.init();
    });
    return sSupported;
}

// ── Low-Latency WASAPI System Audio Loopback Capturer ("ORBA" IMA ADPCM) ──

class WasapiLoopbackCapturer {
public:
    explicit WasapiLoopbackCapturer(PacketWriter& writer) : writer_(writer) {}
    ~WasapiLoopbackCapturer() { stop(); }

    void setEnabled(bool enabled) {
        if (enabled) {
            start();
        } else {
            stop();
        }
    }

    void start() {
        bool expected = false;
        if (!running_.compare_exchange_strong(expected, true)) return;
        worker_ = std::thread(&WasapiLoopbackCapturer::runLoop, this);
    }

    void stop() {
        if (!running_.exchange(false)) return;
        if (worker_.joinable()) {
            worker_.join();
        }
    }

private:
    PacketWriter& writer_;
    std::atomic<bool> running_{false};
    std::thread worker_;

    static int16_t clampFloatToPcm16(float v) {
        if (!std::isfinite(v)) return 0;
        const float scaled = std::clamp(v, -1.0f, 1.0f) * 32767.0f;
        return static_cast<int16_t>(std::lround(scaled));
    }

    static bool isFloatWaveFormat(const WAVEFORMATEX* fmt) {
        if (!fmt) return false;
        if (fmt->wFormatTag == WAVE_FORMAT_IEEE_FLOAT && fmt->wBitsPerSample == 32) return true;
        if (fmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE && fmt->cbSize >= 22) {
            static const GUID kIeeeFloat = {
                0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};
            const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(fmt);
            return std::memcmp(&ext->SubFormat, &kIeeeFloat, sizeof(GUID)) == 0 && fmt->wBitsPerSample == 32;
        }
        return false;
    }

    static bool isPcm16WaveFormat(const WAVEFORMATEX* fmt) {
        if (!fmt) return false;
        if (fmt->wFormatTag == WAVE_FORMAT_PCM && fmt->wBitsPerSample == 16) return true;
        if (fmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE && fmt->cbSize >= 22) {
            static const GUID kPcm = {
                0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}};
            const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(fmt);
            return std::memcmp(&ext->SubFormat, &kPcm, sizeof(GUID)) == 0 && fmt->wBitsPerSample == 16;
        }
        return false;
    }

    void runLoop() {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        static const CLSID kClsidMMDeviceEnumerator = {
            0xbcde0395, 0xe52f, 0x467c, {0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}};
        static const IID kIidIMMDeviceEnumerator = {
            0xa95664d2, 0x9614, 0x4f35, {0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}};
        static const IID kIidIAudioClient = {
            0x1cb9ad4c, 0xdbfa, 0x4c32, {0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}};
        static const IID kIidIAudioCaptureClient = {
            0xc8adbd64, 0xe71e, 0x48a0, {0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}};

        uint16_t audioSeq = 0;
        ImaAdpcmStereoEncoder adpcm;

        while (running_.load()) {
            ComPtr<IMMDeviceEnumerator> enumerator;
            if (FAILED(CoCreateInstance(
                    kClsidMMDeviceEnumerator,
                    nullptr,
                    CLSCTX_ALL,
                    kIidIMMDeviceEnumerator,
                    reinterpret_cast<void**>(enumerator.put()))) || !enumerator) {
                std::this_thread::sleep_for(std::chrono::milliseconds(500));
                continue;
            }

            ComPtr<IMMDevice> device;
            if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, device.put())) || !device) {
                std::this_thread::sleep_for(std::chrono::milliseconds(500));
                continue;
            }

            ComPtr<IAudioClient> client;
            if (FAILED(device->Activate(
                    kIidIAudioClient,
                    CLSCTX_ALL,
                    nullptr,
                    reinterpret_cast<void**>(client.put()))) || !client) {
                std::this_thread::sleep_for(std::chrono::milliseconds(500));
                continue;
            }

            int srcRate = 32000;
            int srcChannels = 2;
            bool srcIsFloat = true;
            bool initialized = false;

            // Preferred path: ask Windows Audio Engine to deliver 32kHz stereo float32 directly
            WAVEFORMATEX desired{};
            desired.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
            desired.nChannels = 2;
            desired.nSamplesPerSec = 32000;
            desired.wBitsPerSample = 32;
            desired.nBlockAlign = 8;
            desired.nAvgBytesPerSec = 32000 * 8;
            desired.cbSize = 0;

            if (SUCCEEDED(client->Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                    400'000, // 40ms ring buffer
                    0,
                    &desired,
                    nullptr))) {
                initialized = true;
            } else {
                // Native mix-format fallback (44.1kHz / 48kHz / 96kHz float32 or int16)
                client.reset();
                if (SUCCEEDED(device->Activate(
                        kIidIAudioClient,
                        CLSCTX_ALL,
                        nullptr,
                        reinterpret_cast<void**>(client.put()))) && client) {
                    WAVEFORMATEX* mixFmt = nullptr;
                    if (SUCCEEDED(client->GetMixFormat(&mixFmt)) && mixFmt) {
                        const bool flt = isFloatWaveFormat(mixFmt);
                        const bool pcm16 = !flt && isPcm16WaveFormat(mixFmt);
                        if ((flt || pcm16) && mixFmt->nChannels >= 1 &&
                            mixFmt->nSamplesPerSec >= 8000 && mixFmt->nSamplesPerSec <= 192000 &&
                            SUCCEEDED(client->Initialize(
                                AUDCLNT_SHAREMODE_SHARED,
                                AUDCLNT_STREAMFLAGS_LOOPBACK,
                                400'000,
                                0,
                                mixFmt,
                                nullptr))) {
                            srcRate = static_cast<int>(mixFmt->nSamplesPerSec);
                            srcChannels = static_cast<int>(mixFmt->nChannels);
                            srcIsFloat = flt;
                            initialized = true;
                        }
                        CoTaskMemFree(mixFmt);
                    }
                }
            }

            if (!initialized) {
                std::this_thread::sleep_for(std::chrono::milliseconds(500));
                continue;
            }

            ComPtr<IAudioCaptureClient> capture;
            if (FAILED(client->GetService(kIidIAudioCaptureClient, reinterpret_cast<void**>(capture.put()))) ||
                !capture || FAILED(client->Start())) {
                std::this_thread::sleep_for(std::chrono::milliseconds(500));
                continue;
            }

            const int outRate = (srcRate % 100 == 0 && srcRate <= 48000) ? srcRate : 32000;
            const int packetFrames = std::max(160, outRate / 50); // 20ms per packet
            const size_t samplesPerPacket = static_cast<size_t>(packetFrames) * 2;
            std::vector<int16_t> accum;
            accum.reserve(samplesPerPacket * 4);
            int hangoverPackets = 0;
            adpcm.reset();

            bool deviceLost = false;
            while (running_.load() && !deviceLost) {
                UINT32 nextFrames = 0;
                HRESULT phr = capture->GetNextPacketSize(&nextFrames);
                if (FAILED(phr)) {
                    deviceLost = true;
                    break;
                }
                if (nextFrames == 0) {
                    std::this_thread::sleep_for(std::chrono::milliseconds(4));
                    continue;
                }

                while (running_.load() && nextFrames > 0) {
                    BYTE* dataPtr = nullptr;
                    UINT32 numFrames = 0;
                    DWORD flags = 0;
                    HRESULT ghr = capture->GetBuffer(&dataPtr, &numFrames, &flags, nullptr, nullptr);
                    if (FAILED(ghr)) {
                        deviceLost = true;
                        break;
                    }
                    const bool silentBuf = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == nullptr;
                    auto readStereo = [&](UINT32 idx) -> std::pair<int16_t, int16_t> {
                        if (silentBuf) return {0, 0};
                        if (srcIsFloat) {
                            const float* f = reinterpret_cast<const float*>(dataPtr) + static_cast<size_t>(idx) * srcChannels;
                            const int16_t l = clampFloatToPcm16(f[0]);
                            const int16_t r = (srcChannels > 1) ? clampFloatToPcm16(f[1]) : l;
                            return {l, r};
                        }
                        const int16_t* s = reinterpret_cast<const int16_t*>(dataPtr) + static_cast<size_t>(idx) * srcChannels;
                        const int16_t l = s[0];
                        const int16_t r = (srcChannels > 1) ? s[1] : l;
                        return {l, r};
                    };

                    if (numFrames > 0) {
                        if (srcRate == outRate) {
                            for (UINT32 i = 0; i < numFrames; ++i) {
                                auto [l, r] = readStereo(i);
                                accum.push_back(l);
                                accum.push_back(r);
                            }
                        } else {
                            const int outFrames = std::max(
                                1,
                                static_cast<int>(std::lround(static_cast<double>(numFrames) * outRate / srcRate)));
                            for (int o = 0; o < outFrames; ++o) {
                                const UINT32 srcIdx = std::min<UINT32>(
                                    numFrames - 1,
                                    static_cast<UINT32>((static_cast<uint64_t>(o) * srcRate) / outRate));
                                auto [l, r] = readStereo(srcIdx);
                                accum.push_back(l);
                                accum.push_back(r);
                            }
                        }
                    }

                    capture->ReleaseBuffer(numFrames);

                    while (accum.size() >= samplesPerPacket) {
                        int peakAbs = 0;
                        for (size_t i = 0; i < samplesPerPacket; ++i) {
                            const int a = std::abs(static_cast<int>(accum[i]));
                            if (a > peakAbs) peakAbs = a;
                        }
                        if (peakAbs >= 24) {
                            hangoverPackets = 6;
                        } else if (hangoverPackets > 0) {
                            --hangoverPackets;
                        } else {
                            adpcm.reset();
                            accum.erase(accum.begin(), accum.begin() + static_cast<std::ptrdiff_t>(samplesPerPacket));
                            continue;
                        }

                        const auto encoded = adpcm.encodeStereo(accum.data(), packetFrames);
                        accum.erase(accum.begin(), accum.begin() + static_cast<std::ptrdiff_t>(samplesPerPacket));
                        if (!encoded.empty()) {
                            const uint32_t ts32 = static_cast<uint32_t>(monotonicMillis() & 0xFFFFFFFFULL);
                            writer_.sendAudio(
                                kAudioCodecImaAdpcm,
                                2,
                                outRate,
                                packetFrames,
                                audioSeq++,
                                ts32,
                                encoded.data(),
                                encoded.size());
                        }
                    }

                    if (FAILED(capture->GetNextPacketSize(&nextFrames))) {
                        deviceLost = true;
                        break;
                    }
                }
            }

            client->Stop();
            if (running_.load() && deviceLost) {
                std::this_thread::sleep_for(std::chrono::milliseconds(350));
            }
        }

        CoUninitialize();
    }
};

// ── Low-Latency WASAPI Virtual Microphone Loopback & PolicyConfig Default Input Router ──

namespace {

// Invoke CPolicyConfigClient::SetDefaultEndpoint (vtable slot 13 on IPolicyConfig {f8679f50-850a-41cf-9c72-430f290290c8})
// directly via raw COM vtable pointer so GCC -fdevirtualize never assumes internal-linkage zero subclasses.
static HRESULT invokePolicyConfigSetDefaultEndpoint(PCWSTR wszDeviceId, ERole role) {
    if (!wszDeviceId || !wszDeviceId[0]) return E_INVALIDARG;
    static const CLSID kClsidPolicyConfig = {
        0x870af99c, 0x171d, 0x4f9e, {0xaf, 0x0d, 0xe6, 0x3d, 0xf4, 0x0c, 0x2b, 0xc9}};
    static const IID kIidPolicyConfig = {
        0xf8679f50, 0x850a, 0x41cf, {0x9c, 0x72, 0x43, 0x0f, 0x29, 0x02, 0x90, 0xc8}};
    IUnknown* unk = nullptr;
    const HRESULT hr = CoCreateInstance(kClsidPolicyConfig, nullptr, CLSCTX_ALL, kIidPolicyConfig, reinterpret_cast<void**>(&unk));
    if (FAILED(hr) || !unk) return FAILED(hr) ? hr : E_FAIL;
    using SetDefaultFn = HRESULT(STDMETHODCALLTYPE*)(IUnknown*, PCWSTR, ERole);
    void** vtbl = *reinterpret_cast<void***>(unk);
    const auto fn = reinterpret_cast<SetDefaultFn>(vtbl[13]);
    const HRESULT callHr = fn ? fn(unk, wszDeviceId, role) : E_NOTIMPL;
    unk->Release();
    return callHr;
}

class WinVirtualMicController {
public:
    static WinVirtualMicController& instance() {
        static WinVirtualMicController s;
        return s;
    }

    ~WinVirtualMicController() { stop(); }

    struct PairInfo {
        std::wstring renderId;
        std::wstring captureId;
        std::string friendlyName;
    };

    std::optional<PairInfo> probePair() {
        const HRESULT hrCo = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const bool uninit = SUCCEEDED(hrCo);
        if (!running_.load(std::memory_order_relaxed)) {
            recoverCrashedDefaultCaptureIfNeeded();
        }
        auto res = discoverVirtualLoopbackPair();
        if (!res.has_value() && !autoInstallAttempted_.exchange(true)) {
            if (ensureBundledVirtualMicInstalled()) {
                res = discoverVirtualLoopbackPair();
            }
        }
        if (uninit) CoUninitialize();
        return res;
    }

    bool configure(bool enabled, std::string& outDeviceName, std::string& outError) {
        std::lock_guard<std::mutex> lock(ctlMu_);
        if (!enabled) {
            stopLocked();
            return true;
        }
        if (running_.load()) {
            outDeviceName = activeDeviceName_;
            return true;
        }
        const auto pair = probePair();
        if (!pair.has_value()) {
            outError = "virtual_mic_driver_not_found";
            return false;
        }
        {
            std::lock_guard<std::mutex> rLock(ringMu_);
            ringL_.assign(kRingCap, 0.0f);
            ringR_.assign(kRingCap, 0.0f);
            readIdx_ = 0;
            writeIdx_ = 0;
            count_ = 0;
            priming_ = true;
            resamplePhase_ = 0.0;
            hasPrev_ = false;
        }
        activePair_ = *pair;
        activeDeviceName_ = pair->friendlyName;
        outDeviceName = activeDeviceName_;

        HANDLE readyEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!readyEvent) {
            outError = "virtual_mic_event_failed";
            return false;
        }
        initOk_.store(false, std::memory_order_relaxed);
        running_.store(true);
        worker_ = std::thread(&WinVirtualMicController::renderThreadMain, this, readyEvent);
        const DWORD waitRes = WaitForSingleObject(readyEvent, 2500);
        const bool ok = (waitRes == WAIT_OBJECT_0) && initOk_.load(std::memory_order_acquire);
        CloseHandle(readyEvent);
        if (!ok) {
            running_.store(false);
            if (worker_.joinable()) worker_.join();
            outError = "virtual_mic_wasapi_init_failed";
            return false;
        }
        return true;
    }

    void stop() {
        std::lock_guard<std::mutex> lock(ctlMu_);
        stopLocked();
    }

    void ingestOrbaBase64(const std::string& b64) {
        if (!running_.load(std::memory_order_relaxed) || b64.size() < 20) return;
        const auto bytes = base64Decode(b64);
        ingestOrbaBytes(bytes.data(), bytes.size());
    }

    void ingestOrbaBytes(const uint8_t* data, size_t len) {
        if (!running_.load(std::memory_order_relaxed) || !data || len <= 16 || len > 16384) return;
        if (data[0] != 0x4F || data[1] != 0x52 || data[2] != 0x42 || data[3] != 0x41) return; // "ORBA"
        const uint8_t codec = data[4];
        const int channels = data[5];
        if ((codec != 1 && codec != 2) || (channels != 1 && channels != 2)) return;
        const int srDiv100 = (static_cast<int>(data[6]) << 8) | static_cast<int>(data[7]);
        const int sampleFrames = (static_cast<int>(data[8]) << 8) | static_cast<int>(data[9]);
        if (srDiv100 < 80 || srDiv100 > 1920 || sampleFrames < 1 || sampleFrames > 8192) return;
        const uint8_t* payload = data + 16;
        const size_t payloadLen = len - 16;

        std::vector<float> decL(sampleFrames), decR(sampleFrames);
        constexpr float kInv = 1.0f / 32768.0f;
        if (codec == 1) {
            if (channels == 1) {
                if (payloadLen < static_cast<size_t>(4 + (sampleFrames + 1) / 2)) return;
                int pred = static_cast<int16_t>(static_cast<uint16_t>(payload[0]) | (static_cast<uint16_t>(payload[1]) << 8));
                int idx = std::clamp<int>(payload[2], 0, 88);
                for (int i = 0; i < sampleFrames; ++i) {
                    const int b = payload[4 + (i >> 1)];
                    const int nib = ((i & 1) == 0) ? (b & 0x0F) : ((b >> 4) & 0x0F);
                    const float s = static_cast<float>(decodeImaNib(nib, pred, idx)) * kInv;
                    decL[i] = s;
                    decR[i] = s;
                }
            } else {
                if (payloadLen < static_cast<size_t>(8 + sampleFrames)) return;
                int predL = static_cast<int16_t>(static_cast<uint16_t>(payload[0]) | (static_cast<uint16_t>(payload[1]) << 8));
                int idxL = std::clamp<int>(payload[2], 0, 88);
                int predR = static_cast<int16_t>(static_cast<uint16_t>(payload[4]) | (static_cast<uint16_t>(payload[5]) << 8));
                int idxR = std::clamp<int>(payload[6], 0, 88);
                for (int i = 0; i < sampleFrames; ++i) {
                    const int b = payload[8 + i];
                    decL[i] = static_cast<float>(decodeImaNib(b & 0x0F, predL, idxL)) * kInv;
                    decR[i] = static_cast<float>(decodeImaNib((b >> 4) & 0x0F, predR, idxR)) * kInv;
                }
            }
        } else {
            if (payloadLen < static_cast<size_t>(sampleFrames * channels * 2)) return;
            for (int i = 0; i < sampleFrames; ++i) {
                const size_t base = static_cast<size_t>(i * channels * 2);
                const float sL = static_cast<float>(static_cast<int16_t>(payload[base] | (payload[base + 1] << 8))) * kInv;
                const float sR = (channels == 2)
                    ? static_cast<float>(static_cast<int16_t>(payload[base + 2] | (payload[base + 3] << 8))) * kInv
                    : sL;
                decL[i] = sL;
                decR[i] = sR;
            }
        }

        const int inRate = srDiv100 * 100;
        constexpr int kTargetRate = 48000;
        std::lock_guard<std::mutex> rLock(ringMu_);
        std::vector<float> outL, outR;
        if (inRate == kTargetRate) {
            outL = std::move(decL);
            outR = std::move(decR);
            prevL_ = outL.back();
            prevR_ = outR.back();
            hasPrev_ = true;
        } else {
            if (!hasPrev_) {
                prevL_ = decL[0];
                prevR_ = decR[0];
                hasPrev_ = true;
                resamplePhase_ = 0.0;
            }
            const double step = static_cast<double>(inRate) / static_cast<double>(kTargetRate);
            const size_t est = static_cast<size_t>(std::ceil((sampleFrames + 2) * (static_cast<double>(kTargetRate) / inRate))) + 4;
            outL.reserve(est);
            outR.reserve(est);
            double pos = resamplePhase_;
            while (pos < static_cast<double>(sampleFrames)) {
                const int i0 = static_cast<int>(std::floor(pos));
                const float frac = static_cast<float>(pos - std::floor(pos));
                float s0L, s0R, s1L, s1R;
                if (i0 < 0) {
                    s0L = prevL_; s0R = prevR_; s1L = decL[0]; s1R = decR[0];
                } else if (i0 + 1 < sampleFrames) {
                    s0L = decL[i0]; s0R = decR[i0]; s1L = decL[i0 + 1]; s1R = decR[i0 + 1];
                } else {
                    s0L = s1L = decL[sampleFrames - 1];
                    s0R = s1R = decR[sampleFrames - 1];
                }
                outL.push_back(s0L + (s1L - s0L) * frac);
                outR.push_back(s0R + (s1R - s0R) * frac);
                pos += step;
            }
            resamplePhase_ = pos - static_cast<double>(sampleFrames);
            prevL_ = decL[sampleFrames - 1];
            prevR_ = decR[sampleFrames - 1];
        }

        const size_t n = outL.size();
        if (count_ + n > 6720) {
            const size_t desired = (n < 2400) ? (2400 - n) : 0;
            if (count_ > desired) {
                const size_t drop = count_ - desired;
                readIdx_ = (readIdx_ + drop) % kRingCap;
                count_ -= drop;
            }
        }
        const size_t writable = std::min(n, kRingCap - count_);
        for (size_t i = 0; i < writable; ++i) {
            ringL_[writeIdx_] = outL[i];
            ringR_[writeIdx_] = outR[i];
            writeIdx_ = (writeIdx_ + 1) % kRingCap;
        }
        count_ += writable;
        if (priming_ && count_ >= 1440) {
            priming_ = false;
        }
    }

private:
    static constexpr size_t kRingCap = 65536;
    std::mutex ctlMu_;
    std::atomic<bool> running_{false};
    std::atomic<bool> initOk_{false};
    std::atomic<bool> autoInstallAttempted_{false};
    std::thread worker_;
    PairInfo activePair_{};
    std::string activeDeviceName_;

    std::mutex ringMu_;
    std::vector<float> ringL_ = std::vector<float>(kRingCap, 0.0f);
    std::vector<float> ringR_ = std::vector<float>(kRingCap, 0.0f);
    size_t readIdx_ = 0;
    size_t writeIdx_ = 0;
    size_t count_ = 0;
    bool priming_ = true;
    double resamplePhase_ = 0.0;
    bool hasPrev_ = false;
    float prevL_ = 0.0f;
    float prevR_ = 0.0f;

    static int decodeImaNib(int code, int& pred, int& idx) {
        static constexpr int kIdx[16] = {-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8};
        static constexpr int kStep[89] = {
            7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,
            130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,
            1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,
            5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,
            27086,29794,32767,
        };
        const int step = kStep[idx];
        int vpdiff = step >> 3;
        if (code & 4) vpdiff += step;
        if (code & 2) vpdiff += step >> 1;
        if (code & 1) vpdiff += step >> 2;
        pred = (code & 8) ? (pred - vpdiff) : (pred + vpdiff);
        pred = std::clamp(pred, -32768, 32767);
        idx = std::clamp(idx + kIdx[code & 0x0F], 0, 88);
        return pred;
    }

    static std::wstring readEndpointFriendlyName(IMMDevice* dev) {
        if (!dev) return L"";
        IPropertyStore* store = nullptr;
        if (FAILED(dev->OpenPropertyStore(STGM_READ, &store)) || !store) return L"";
        static const PROPERTYKEY kFriendlyKey = {
            {0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14};
        PROPVARIANT pv;
        PropVariantInit(&pv);
        std::wstring out;
        if (SUCCEEDED(store->GetValue(kFriendlyKey, &pv)) && pv.vt == VT_LPWSTR && pv.pwszVal) {
            out = pv.pwszVal;
        }
        PropVariantClear(&pv);
        store->Release();
        return out;
    }

    static std::wstring toLowerW(std::wstring s) {
        for (auto& ch : s) {
            if (ch >= L'A' && ch <= L'Z') ch = static_cast<wchar_t>(ch - L'A' + L'a');
        }
        return s;
    }

    static std::optional<PairInfo> discoverVirtualLoopbackPair() {
        IMMDeviceEnumerator* enumr = nullptr;
        if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumr))) || !enumr) {
            return std::nullopt;
        }
        struct Ep { std::wstring id; std::wstring name; std::wstring lower; };
        auto listFlow = [&](EDataFlow flow) {
            std::vector<Ep> out;
            IMMDeviceCollection* col = nullptr;
            if (SUCCEEDED(enumr->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &col)) && col) {
                UINT n = 0;
                col->GetCount(&n);
                for (UINT i = 0; i < n; ++i) {
                    IMMDevice* d = nullptr;
                    if (SUCCEEDED(col->Item(i, &d)) && d) {
                        LPWSTR wid = nullptr;
                        if (SUCCEEDED(d->GetId(&wid)) && wid) {
                            std::wstring nm = readEndpointFriendlyName(d);
                            out.push_back(Ep{wid, nm, toLowerW(nm)});
                            CoTaskMemFree(wid);
                        }
                        d->Release();
                    }
                }
                col->Release();
            }
            return out;
        };
        const auto renders = listFlow(eRender);
        const auto captures = listFlow(eCapture);
        enumr->Release();

        auto pickPair = [&](const wchar_t* renderTag, const wchar_t* captureTag, bool avoid16Ch) -> std::optional<PairInfo> {
            const Ep* rMatch = nullptr;
            const Ep* rFallback = nullptr;
            for (const auto& r : renders) {
                if (r.lower.find(renderTag) != std::wstring::npos) {
                    if (avoid16Ch && r.lower.find(L"16 ch") != std::wstring::npos) {
                        if (!rFallback) rFallback = &r;
                        continue;
                    }
                    rMatch = &r;
                    break;
                }
            }
            if (!rMatch) rMatch = rFallback;

            const Ep* cMatch = nullptr;
            const Ep* cFallback = nullptr;
            for (const auto& c : captures) {
                if (c.lower.find(captureTag) != std::wstring::npos) {
                    if (avoid16Ch && c.lower.find(L"16 ch") != std::wstring::npos) {
                        if (!cFallback) cFallback = &c;
                        continue;
                    }
                    cMatch = &c;
                    break;
                }
            }
            if (!cMatch) cMatch = cFallback;
            if (rMatch && cMatch) {
                return PairInfo{rMatch->id, cMatch->id, wideToUtf8(cMatch->name)};
            }
            return std::nullopt;
        };

        if (auto p = pickPair(L"orbis", L"orbis", false)) return p;
        // VB-Cable across localized Windows 10/11 (e.g. "扬声器 (VB-Audio Virtual Cable)" / "Speakers (VB-Audio Virtual Cable)" / "CABLE Input" -> "CABLE Output (VB-Audio Virtual Cable)")
        if (auto p = pickPair(L"cable input", L"cable output", true)) return p;
        if (auto p = pickPair(L"vb-audio virtual cable", L"cable output", true)) return p;
        if (auto p = pickPair(L"vb-audio virtual cable", L"vb-audio virtual cable", true)) return p;
        if (auto p = pickPair(L"vb-audio cable", L"vb-audio cable", true)) return p;
        if (auto p = pickPair(L"todesk virtual audio", L"todesk virtual audio", false)) return p;
        if (auto p = pickPair(L"steam streaming microphone", L"steam streaming microphone", false)) return p;
        if (auto p = pickPair(L"virtual audio cable", L"virtual audio cable", false)) return p;
        if (auto p = pickPair(L"voicemeeter input", L"voicemeeter out", false)) return p;
        if (auto p = pickPair(L"voicemeeter", L"voicemeeter", false)) return p;
        return std::nullopt;
    }

    static std::wstring getDefaultEndpointId(IMMDeviceEnumerator* enumr, EDataFlow flow, ERole role) {
        if (!enumr) return {};
        IMMDevice* dev = nullptr;
        std::wstring out;
        if (SUCCEEDED(enumr->GetDefaultAudioEndpoint(flow, role, &dev)) && dev) {
            LPWSTR wid = nullptr;
            if (SUCCEEDED(dev->GetId(&wid)) && wid) {
                out = wid;
                CoTaskMemFree(wid);
            }
            dev->Release();
        }
        return out;
    }

    static void setDefaultEndpointRole(const std::wstring& deviceId, ERole role) {
        if (deviceId.empty()) return;
        invokePolicyConfigSetDefaultEndpoint(deviceId.c_str(), role);
    }

    static std::wstring journalFilePath() {
        wchar_t tmpDir[MAX_PATH]{};
        const DWORD n = GetTempPathW(MAX_PATH, tmpDir);
        if (n == 0 || n >= MAX_PATH) return L"";
        return std::wstring(tmpDir) + L"orbis_virtual_mic_prev_capture.txt";
    }

    static void writeCaptureJournal(
        const std::wstring& virtualId,
        const std::wstring& prevConsole,
        const std::wstring& prevMulti,
        const std::wstring& prevComm
    ) {
        const std::wstring path = journalFilePath();
        if (path.empty() || (prevConsole.empty() && prevMulti.empty() && prevComm.empty())) return;
        FILE* f = _wfopen(path.c_str(), L"wb");
        if (!f) return;
        const std::string payload =
            wideToUtf8(virtualId) + "\n" +
            wideToUtf8(prevConsole) + "\n" +
            wideToUtf8(prevMulti) + "\n" +
            wideToUtf8(prevComm) + "\n";
        std::fwrite(payload.data(), 1, payload.size(), f);
        std::fclose(f);
    }

    static void clearCaptureJournal() {
        const std::wstring path = journalFilePath();
        if (!path.empty()) DeleteFileW(path.c_str());
    }

    static void recoverCrashedDefaultCaptureIfNeeded() {
        const std::wstring path = journalFilePath();
        if (path.empty()) return;
        FILE* f = _wfopen(path.c_str(), L"rb");
        if (!f) return;
        char buf[2048]{};
        const size_t n = std::fread(buf, 1, sizeof(buf) - 1, f);
        std::fclose(f);
        if (n == 0) {
            DeleteFileW(path.c_str());
            return;
        }
        std::istringstream iss(std::string(buf, n));
        std::string vUtf8, c0Utf8, c1Utf8, c2Utf8;
        std::getline(iss, vUtf8);
        std::getline(iss, c0Utf8);
        std::getline(iss, c1Utf8);
        std::getline(iss, c2Utf8);
        auto toWide = [](const std::string& s) -> std::wstring {
            if (s.empty()) return {};
            const int wlen = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
            if (wlen <= 0) return {};
            std::wstring out(static_cast<size_t>(wlen), L'\0');
            MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), wlen);
            return out;
        };
        const std::wstring vId = toWide(vUtf8);
        const std::wstring c0 = toWide(c0Utf8);
        const std::wstring c1 = toWide(c1Utf8);
        const std::wstring c2 = toWide(c2Utf8);
        IMMDeviceEnumerator* enumr = nullptr;
        if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumr))) && enumr) {
            const std::wstring cur = getDefaultEndpointId(enumr, eCapture, eConsole);
            enumr->Release();
            if (!vId.empty() && _wcsicmp(cur.c_str(), vId.c_str()) == 0) {
                if (!c0.empty()) setDefaultEndpointRole(c0, eConsole);
                if (!c1.empty()) setDefaultEndpointRole(c1, eMultimedia);
                if (!c2.empty()) setDefaultEndpointRole(c2, eCommunications);
            }
        }
        DeleteFileW(path.c_str());
    }

    static bool ensureBundledVirtualMicInstalled() {
        wchar_t exeBuf[MAX_PATH]{};
        const DWORD len = GetModuleFileNameW(nullptr, exeBuf, MAX_PATH);
        if (len == 0 || len >= MAX_PATH) return false;
        std::wstring exeDir(exeBuf, len);
        const size_t slash = exeDir.find_last_of(L"\\/");
        if (slash == std::wstring::npos) return false;
        exeDir.resize(slash);

        struct CandidatePkg {
            const wchar_t* relPath;
            const wchar_t* hwId;
        };
        static constexpr CandidatePkg kCandidates[] = {
            {L"\\drivers\\orbis-virtual-mic\\OrbisVirtualMic.inf", L"ROOT\\OrbisVirtualMic"},
            {L"\\..\\drivers\\orbis-virtual-mic\\OrbisVirtualMic.inf", L"ROOT\\OrbisVirtualMic"},
            {L"\\drivers\\vbcable\\vbMmeCable64_win10.inf", L"VBAudioVACWDM"},
            {L"\\..\\drivers\\vbcable\\vbMmeCable64_win10.inf", L"VBAudioVACWDM"},
        };

        std::wstring infPath;
        const wchar_t* selectedHwId = nullptr;
        for (const auto& cand : kCandidates) {
            const std::wstring full = exeDir + cand.relPath;
            if (GetFileAttributesW(full.c_str()) != INVALID_FILE_ATTRIBUTES) {
                infPath = full;
                selectedHwId = cand.hwId;
                break;
            }
        }
        if (!selectedHwId || infPath.empty()) {
            return false;
        }

        IMMDeviceEnumerator* enumr = nullptr;
        if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumr))) || !enumr) {
            return false;
        }
        const std::wstring rConsole = getDefaultEndpointId(enumr, eRender, eConsole);
        const std::wstring rMulti   = getDefaultEndpointId(enumr, eRender, eMultimedia);
        const std::wstring rComm    = getDefaultEndpointId(enumr, eRender, eCommunications);
        const std::wstring cConsole = getDefaultEndpointId(enumr, eCapture, eConsole);
        const std::wstring cMulti   = getDefaultEndpointId(enumr, eCapture, eMultimedia);
        const std::wstring cComm    = getDefaultEndpointId(enumr, eCapture, eCommunications);
        enumr->Release();

        const GUID kGuidMedia = {0x4d36e96c, 0xe325, 0x11ce, {0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18}};

        HDEVINFO devList = SetupDiCreateDeviceInfoList(&kGuidMedia, nullptr);
        if (devList == INVALID_HANDLE_VALUE) return false;

        SP_DEVINFO_DATA devData{};
        devData.cbSize = sizeof(devData);
        if (!SetupDiCreateDeviceInfoW(devList, L"MEDIA", &kGuidMedia, nullptr, nullptr, DICD_GENERATE_ID, &devData)) {
            SetupDiDestroyDeviceInfoList(devList);
            return false;
        }
        wchar_t hwMulti[64]{};
        const size_t hwChars = std::wcslen(selectedHwId);
        std::memcpy(hwMulti, selectedHwId, (hwChars + 1) * sizeof(wchar_t));
        const DWORD byteLen = static_cast<DWORD>((hwChars + 2) * sizeof(wchar_t));
        if (!SetupDiSetDeviceRegistryPropertyW(devList, &devData, SPDRP_HARDWAREID, reinterpret_cast<const BYTE*>(hwMulti), byteLen) ||
            !SetupDiCallClassInstaller(DIF_REGISTERDEVICE, devList, &devData)) {
            SetupDiDestroyDeviceInfoList(devList);
            return false;
        }

        BOOL rebootReq = FALSE;
        const BOOL updated = UpdateDriverForPlugAndPlayDevicesW(nullptr, selectedHwId, infPath.c_str(), INSTALLFLAG_FORCE, &rebootReq);
        if (!updated) {
            SetupDiCallClassInstaller(DIF_REMOVE, devList, &devData);
            SetupDiDestroyDeviceInfoList(devList);
            return false;
        }
        SetupDiDestroyDeviceInfoList(devList);

        for (int attempt = 0; attempt < 25; ++attempt) {
            if (discoverVirtualLoopbackPair().has_value()) break;
            Sleep(120);
        }
        Sleep(200);
        setDefaultEndpointRole(rConsole, eConsole);
        setDefaultEndpointRole(rMulti, eMultimedia);
        setDefaultEndpointRole(rComm, eCommunications);
        setDefaultEndpointRole(cConsole, eConsole);
        setDefaultEndpointRole(cMulti, eMultimedia);
        setDefaultEndpointRole(cComm, eCommunications);
        return true;
    }

    static void setDefaultCaptureEndpoint(const std::wstring& deviceId) {
        if (deviceId.empty()) return;
        invokePolicyConfigSetDefaultEndpoint(deviceId.c_str(), eConsole);
        invokePolicyConfigSetDefaultEndpoint(deviceId.c_str(), eMultimedia);
        invokePolicyConfigSetDefaultEndpoint(deviceId.c_str(), eCommunications);
    }

    void stopLocked() {
        if (!running_.exchange(false)) return;
        if (worker_.joinable()) worker_.join();
    }

    void renderThreadMain(HANDLE readyEvent) {
        const HRESULT hrCo = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const bool uninit = SUCCEEDED(hrCo);
        auto failOut = [&]() {
            initOk_.store(false, std::memory_order_release);
            SetEvent(readyEvent);
            if (uninit) CoUninitialize();
        };

        IMMDeviceEnumerator* enumr = nullptr;
        if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumr))) || !enumr) {
            failOut();
            return;
        }

        std::wstring prevConsoleId, prevMultiId, prevCommId;
        {
            const std::wstring c0 = getDefaultEndpointId(enumr, eCapture, eConsole);
            const std::wstring c1 = getDefaultEndpointId(enumr, eCapture, eMultimedia);
            const std::wstring c2 = getDefaultEndpointId(enumr, eCapture, eCommunications);
            if (!c0.empty() && _wcsicmp(c0.c_str(), activePair_.captureId.c_str()) != 0) prevConsoleId = c0;
            if (!c1.empty() && _wcsicmp(c1.c_str(), activePair_.captureId.c_str()) != 0) prevMultiId = c1;
            if (!c2.empty() && _wcsicmp(c2.c_str(), activePair_.captureId.c_str()) != 0) prevCommId = c2;
        }

        IMMDevice* renderDev = nullptr;
        if (FAILED(enumr->GetDevice(activePair_.renderId.c_str(), &renderDev)) || !renderDev) {
            enumr->Release();
            failOut();
            return;
        }
        enumr->Release();

        IAudioClient* client = nullptr;
        if (FAILED(renderDev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client))) || !client) {
            renderDev->Release();
            failOut();
            return;
        }
        renderDev->Release();

        WAVEFORMATEX fmt{};
        fmt.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
        fmt.nChannels = 2;
        fmt.nSamplesPerSec = 48000;
        fmt.wBitsPerSample = 32;
        fmt.nBlockAlign = 8;
        fmt.nAvgBytesPerSec = 48000 * 8;

        HANDLE hEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        HRESULT ihr = client->Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            400000, // 40ms buffer
            0,
            &fmt,
            nullptr);
        if (FAILED(ihr)) {
            if (hEvent) CloseHandle(hEvent);
            client->Release();
            failOut();
            return;
        }
        client->SetEventHandle(hEvent);

        UINT32 bufFrames = 0;
        client->GetBufferSize(&bufFrames);
        IAudioRenderClient* render = nullptr;
        if (FAILED(client->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(&render))) || !render) {
            if (hEvent) CloseHandle(hEvent);
            client->Release();
            failOut();
            return;
        }

        writeCaptureJournal(activePair_.captureId, prevConsoleId, prevMultiId, prevCommId);
        setDefaultCaptureEndpoint(activePair_.captureId);
        if (FAILED(client->Start())) {
            if (!prevConsoleId.empty()) setDefaultEndpointRole(prevConsoleId, eConsole);
            if (!prevMultiId.empty()) setDefaultEndpointRole(prevMultiId, eMultimedia);
            if (!prevCommId.empty()) setDefaultEndpointRole(prevCommId, eCommunications);
            clearCaptureJournal();
            render->Release();
            if (hEvent) CloseHandle(hEvent);
            client->Release();
            failOut();
            return;
        }

        initOk_.store(true, std::memory_order_release);
        SetEvent(readyEvent);

        float lastL = 0.0f, lastR = 0.0f;
        while (running_.load(std::memory_order_relaxed)) {
            WaitForSingleObject(hEvent, 15);
            UINT32 padding = 0;
            if (FAILED(client->GetCurrentPadding(&padding)) || padding >= bufFrames) continue;
            const UINT32 framesToWrite = bufFrames - padding;
            BYTE* pData = nullptr;
            if (FAILED(render->GetBuffer(framesToWrite, &pData)) || !pData) continue;

            float* dst = reinterpret_cast<float*>(pData);
            std::lock_guard<std::mutex> rLock(ringMu_);
            const size_t avail = priming_ ? 0 : count_;
            const size_t take = std::min<size_t>(framesToWrite, avail);
            for (size_t i = 0; i < take; ++i) {
                lastL = ringL_[readIdx_];
                lastR = ringR_[readIdx_];
                readIdx_ = (readIdx_ + 1) % kRingCap;
                dst[i * 2] = lastL;
                dst[i * 2 + 1] = lastR;
            }
            count_ -= take;
            if (take < framesToWrite) {
                if (avail == 0) priming_ = true;
                for (size_t i = take; i < framesToWrite; ++i) {
                    lastL *= 0.88f;
                    lastR *= 0.88f;
                    if (std::abs(lastL) < 1e-5f) lastL = 0.0f;
                    if (std::abs(lastR) < 1e-5f) lastR = 0.0f;
                    dst[i * 2] = lastL;
                    dst[i * 2 + 1] = lastR;
                }
            }
            render->ReleaseBuffer(framesToWrite, 0);
        }

        client->Stop();
        if (!prevConsoleId.empty()) setDefaultEndpointRole(prevConsoleId, eConsole);
        if (!prevMultiId.empty()) setDefaultEndpointRole(prevMultiId, eMultimedia);
        if (!prevCommId.empty()) setDefaultEndpointRole(prevCommId, eCommunications);
        clearCaptureJournal();
        render->Release();
        if (hEvent) CloseHandle(hEvent);
        client->Release();
        if (uninit) CoUninitialize();
    }
};

} // namespace

// ── Stream Controller ──

class StreamController {
public:
    explicit StreamController(PacketWriter& writer) : writer_(writer), audioCapturer_(writer) {}
    ~StreamController() { stop(); }

    bool start(const JsonValue& params, JsonValue& outResult, std::string& outError) {
        const auto deskState = inspectWindowsInputDesktopState(true);
        if (!deskState.deskOk) {
            outError = deskState.blocker.empty() ? "secure_desktop_service_required" : deskState.blocker;
            return false;
        }
        const bool isStageActive = orbis_stage_win::StageCoordinatorWin::instance().isStageActive();
        const auto displays = enumerateDisplays(isStageActive);
        if (displays.empty()) {
            outError = "no_displays";
            return false;
        }
        const std::string reqDisplayId = params.find("displayId") ? params.find("displayId")->asString() : "";
        const DisplayInfo* disp = resolveDisplay(reqDisplayId, displays);
        if (!disp) {
            disp = resolveDisplay("primary", displays);
        }
        if (!disp) {
            outError = "display_not_found";
            return false;
        }

        std::string reqCodec = params.find("codec") ? params.find("codec")->asString("h264") : "h264";
        for (char& c : reqCodec) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        if (reqCodec != "h264" && reqCodec != "jpeg") {
            outError = "unsupported_codec";
            return false;
        }
        bool allowJpegFallback = true;
        if (const auto* pref = params.find("preferredCodecs"); pref && pref->isArray()) {
            allowJpegFallback = false;
            for (const auto& item : pref->asArray()) {
                std::string p = item.asString();
                for (char& c : p) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
                if (p == "jpeg") {
                    allowJpegFallback = true;
                    break;
                }
            }
        }

        const int reqMaxDim = std::clamp(params.find("maxDimension") ? params.find("maxDimension")->asInt(1920) : 1920, 320, 4096);
        const int reqFps = std::clamp(params.find("maxFps") ? params.find("maxFps")->asInt(30) : 30, 1, 120);
        const int reqBitrate = std::clamp(params.find("bitrateKbps") ? params.find("bitrateKbps")->asInt(2400) : 2400, 100, 100000);
        const int reqQuality = std::clamp(params.find("quality") ? params.find("quality")->asInt(68) : 68, 15, 95);
        const bool reqAudio = params.find("audio") ? params.find("audio")->asBool(true) : true;

        std::string activeCodec = reqCodec;
        if (activeCodec == "h264" && !probeMfH264Supported()) {
            if (allowJpegFallback) {
                activeCodec = "jpeg";
            } else {
                outError = "h264_encoder_init_failed";
                return false;
            }
        }

        stop();
        uint32_t curPid = 0;
        bool curStage = false;
        int initialW = 0;
        int initialH = 0;
        {
            std::lock_guard<std::mutex> lock(cfgMu_);
            const auto geom = resolveStreamCaptureGeometry(*disp, stageActive_, stageCropRect_, reqMaxDim);
            display_ = *disp;
            codec_ = activeCodec;
            allowJpegFallback_ = allowJpegFallback;
            maxDimension_ = reqMaxDim;
            maxFps_ = reqFps;
            bitrateKbps_ = reqBitrate;
            quality_ = reqQuality;
            targetWidth_ = geom.outW;
            targetHeight_ = geom.outH;
            initialW = geom.outW;
            initialH = geom.outH;
            configGeneration_ = 1;
            appliedGeneration_ = 0;
            forceKeyframe_ = true;
            pendingFreshCaptureKeyframe_ = true;
            seq_ = 0;
            audioEnabled_ = reqAudio;
            curPid = stagePrimaryPid_;
            curStage = stageActive_;
        }

        running_.store(true);
        worker_ = std::thread(&StreamController::runLoop, this);
        reconcileAudioBackend(reqAudio, curPid, curStage);
        auto nudgeStageWindowRepaint = [](HWND p) {
            if (!p || !IsWindow(p)) return;
            RECT cl{};
            if (GetClientRect(p, &cl) && cl.right > cl.left && cl.bottom > cl.top) {
                DWORD_PTR dummy = 0;
                const WPARAM wp = IsZoomed(p) ? SIZE_MAXIMIZED : SIZE_RESTORED;
                SendMessageTimeoutW(p, WM_SIZE, wp, MAKELPARAM(cl.right - cl.left, std::max<LONG>(1, cl.bottom - cl.top - 1)), SMTO_ABORTIFHUNG, 25, &dummy);
                SendMessageTimeoutW(p, WM_SIZE, wp, MAKELPARAM(cl.right - cl.left, cl.bottom - cl.top), SMTO_ABORTIFHUNG, 25, &dummy);
            }
            RedrawWindow(p, nullptr, nullptr, RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN);
        };
        if (curStage) {
            nudgeStageWindowRepaint(orbis_stage_win::StageCoordinatorWin::instance().activePrimaryHwnd());
        }

        JsonValue::Object res;
        res["started"] = true;
        res["displayId"] = disp->id;
        res["codec"] = activeCodec;
        res["width"] = initialW;
        res["height"] = initialH;
        res["scalePercent"] = disp->scalePercent();
        outResult = JsonValue(std::move(res));
        return true;
    }

    bool configure(const JsonValue& params, JsonValue& outResult, std::string& outError) {
        if (!running_.load()) {
            outError = "stream_not_active";
            return false;
        }
        std::lock_guard<std::mutex> lock(cfgMu_);
        bool rebuild = false;
        if (const auto* didVal = params.find("displayId"); didVal && didVal->isString()) {
            auto displays = enumerateDisplaysCached(false, stageActive_);
            const DisplayInfo* resolved = resolveDisplay(didVal->asString(), displays);
            if (!resolved) {
                displays = enumerateDisplaysCached(true, stageActive_);
                resolved = resolveDisplay(didVal->asString(), displays);
            }
            if (!resolved && !stageActive_) {
                resolved = resolveDisplay("primary", displays);
            }
            if (!resolved) {
                outError = "display_not_found";
                return false;
            }
            if (resolved->id != display_.id) {
                display_ = *resolved;
                rebuild = true;
            }
        }
        if (const auto* md = params.find("maxDimension"); md && md->isNumber()) {
            const int clamped = std::clamp(md->asInt(maxDimension_), 320, 4096);
            if (clamped != maxDimension_) {
                maxDimension_ = clamped;
                rebuild = true;
            }
        }
        if (const auto* fps = params.find("maxFps"); fps && fps->isNumber()) {
            maxFps_ = std::clamp(fps->asInt(maxFps_), 1, 120);
        }
        if (const auto* br = params.find("bitrateKbps"); br && br->isNumber()) {
            bitrateKbps_ = std::clamp(br->asInt(bitrateKbps_), 100, 100000);
        }
        if (const auto* q = params.find("quality"); q && q->isNumber()) {
            quality_ = std::clamp(q->asInt(quality_), 15, 95);
        }
        std::optional<bool> audioToggle;
        if (const auto* aud = params.find("audio"); aud && aud->isBool()) {
            const bool nextAudio = aud->asBool(true);
            if (nextAudio != audioEnabled_) {
                audioEnabled_ = nextAudio;
                audioToggle = nextAudio;
            }
        }
        if (const auto* kf = params.find("requestKeyframe"); kf && kf->asBool()) {
            forceKeyframe_ = true;
        }
        if (rebuild) {
            const auto geom = resolveStreamCaptureGeometry(display_, stageActive_, stageCropRect_, maxDimension_);
            targetWidth_ = geom.outW;
            targetHeight_ = geom.outH;
            ++configGeneration_;
            forceKeyframe_ = true;
        }

        if (audioToggle.has_value()) {
            reconcileAudioBackend(*audioToggle, stagePrimaryPid_, stageActive_);
        }

        JsonValue::Object res;
        res["configured"] = true;
        res["displayId"] = display_.id;
        res["width"] = targetWidth_;
        res["height"] = targetHeight_;
        outResult = JsonValue(std::move(res));
        return true;
    }

    // Hot-switches Stage capture target, 0.01ms GPU VRAM `sourceRect` crop, and Per-Process-Tree WASAPI audio!
    void updateStageTarget(
        const std::string& displayId,
        const std::optional<orbis_stage_win::StageRect>& localCrop,
        uint32_t primaryPid,
        uint32_t /*secondaryPid*/) {
        bool curAudioEnabled = false;
        bool curStageActive = false;
        bool shouldRedrawPrimary = false;
        const HWND activePrimary = !displayId.empty()
            ? orbis_stage_win::StageCoordinatorWin::instance().activePrimaryHwnd()
            : nullptr;
        {
            std::lock_guard<std::mutex> lock(cfgMu_);
            const bool wasStageActive = stageActive_;
            stageActive_ = !displayId.empty();
            stagePrimaryPid_ = stageActive_ ? primaryPid : 0;
            curStageActive = stageActive_;
            const bool primaryHwndChanged = (activePrimary != stagePrimaryHwnd_);
            stagePrimaryHwnd_ = stageActive_ ? activePrimary : nullptr;

            std::optional<RECT> nextCrop;
            if (localCrop.has_value() && localCrop->valid()) {
                nextCrop = RECT{
                    localCrop->x,
                    localCrop->y,
                    localCrop->x + localCrop->width,
                    localCrop->y + localCrop->height,
                };
            }
            const bool cropChanged =
                nextCrop.has_value() != stageCropRect_.has_value() ||
                (nextCrop.has_value() &&
                 (nextCrop->left != stageCropRect_->left ||
                  nextCrop->top != stageCropRect_->top ||
                  nextCrop->right != stageCropRect_->right ||
                  nextCrop->bottom != stageCropRect_->bottom));
            stageCropRect_ = nextCrop;

            if (running_.load() && !displayId.empty()) {
                bool dispChanged = (displayId != display_.id);
                if (dispChanged) {
                    auto displays = enumerateDisplaysCached(false, true);
                    const DisplayInfo* resolved = resolveDisplay(displayId, displays);
                    if (!resolved) {
                        displays = enumerateDisplaysCached(true, true);
                        resolved = resolveDisplay(displayId, displays);
                    }
                    if (resolved) {
                        display_ = *resolved;
                    } else {
                        dispChanged = false;
                    }
                }
                const auto geom = resolveStreamCaptureGeometry(display_, stageActive_, stageCropRect_, maxDimension_);
                if (dispChanged || geom.outW != targetWidth_ || geom.outH != targetHeight_) {
                    targetWidth_ = geom.outW;
                    targetHeight_ = geom.outH;
                    ++configGeneration_;
                }
                if (!wasStageActive || dispChanged || cropChanged || primaryHwndChanged) {
                    forceKeyframe_ = true;
                    pendingFreshCaptureKeyframe_ = true;
                    postSwitchBoostUntilMs_ = monotonicMillis() + 180;
                }
                shouldRedrawPrimary = (!wasStageActive || dispChanged || primaryHwndChanged);
            } else if (running_.load() && displayId.empty()) {
                // Exiting Stage: immediately switch capture back to primary physical monitor before virtual display unplugs!
                bool dispChanged = false;
                if (orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualDisplayId(display_.id)) {
                    auto displays = enumerateDisplaysCached(true, false);
                    const DisplayInfo* resolved = resolveDisplay("primary", displays);
                    if (resolved) {
                        display_ = *resolved;
                        dispChanged = true;
                    }
                }
                const auto geom = resolveStreamCaptureGeometry(display_, false, std::nullopt, maxDimension_);
                if (dispChanged || geom.outW != targetWidth_ || geom.outH != targetHeight_) {
                    targetWidth_ = geom.outW;
                    targetHeight_ = geom.outH;
                    ++configGeneration_;
                }
                forceKeyframe_ = true;
                pendingFreshCaptureKeyframe_ = true;
            }
            curAudioEnabled = running_.load() && audioEnabled_;
        }
        reconcileAudioBackend(curAudioEnabled, curStageActive ? primaryPid : 0, curStageActive);
        if (curStageActive && shouldRedrawPrimary && activePrimary && IsWindow(activePrimary)) {
            RedrawWindow(activePrimary, nullptr, nullptr, RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN);
        }
    }

    void stop() {
        orbis_stage_win::StageProcessAudioWin::instance().stop();
        audioCapturer_.stop();
        running_.store(false);
        if (worker_.joinable()) {
            worker_.join();
        }
    }

private:
    PacketWriter& writer_;
    WasapiLoopbackCapturer audioCapturer_;
    std::atomic<bool> running_{false};
    std::thread worker_;

    std::mutex cfgMu_;
    DisplayInfo display_;
    std::string codec_ = "h264";
    bool allowJpegFallback_ = true;
    int maxDimension_ = 1920;
    int maxFps_ = 30;
    int bitrateKbps_ = 2400;
    int quality_ = 68;
    int targetWidth_ = 1920;
    int targetHeight_ = 1080;
    uint64_t configGeneration_ = 0;
    uint64_t appliedGeneration_ = 0;
    bool forceKeyframe_ = true;
    bool pendingFreshCaptureKeyframe_ = false;
    uint64_t postSwitchBoostUntilMs_ = 0;
    bool audioEnabled_ = true;
    bool stageActive_ = false;
    HWND stagePrimaryHwnd_ = nullptr;
    uint32_t stagePrimaryPid_ = 0;
    std::optional<RECT> stageCropRect_;
    uint32_t seq_ = 0;

    void reconcileAudioBackend(bool enabled, uint32_t targetPid, bool stageActive) {
        if (!enabled) {
            orbis_stage_win::StageProcessAudioWin::instance().setTargetProcessAsync(0);
            audioCapturer_.setEnabled(false);
            return;
        }
        if (targetPid > 0 && stageActive && orbis_stage_win::StageProcessAudioWin::isSupportedOnCurrentOs()) {
            audioCapturer_.setEnabled(false);
            orbis_stage_win::StageProcessAudioWin::instance().setTargetProcessAsync(targetPid, [this]() {
                if (running_.load()) {
                    bool shouldFallback = false;
                    {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        shouldFallback = audioEnabled_;
                    }
                    if (shouldFallback) {
                        audioCapturer_.setEnabled(true);
                    }
                }
            });
            return;
        }
        orbis_stage_win::StageProcessAudioWin::instance().setTargetProcessAsync(0);
        audioCapturer_.setEnabled(true);
    }

    std::string detectCursorShape(HCURSOR hCur) const {
        static const HCURSOR kIBeam = LoadCursorW(nullptr, IDC_IBEAM);
        static const HCURSOR kHand = LoadCursorW(nullptr, IDC_HAND);
        static const HCURSOR kCross = LoadCursorW(nullptr, IDC_CROSS);
        static const HCURSOR kSizeWE = LoadCursorW(nullptr, IDC_SIZEWE);
        static const HCURSOR kSizeNS = LoadCursorW(nullptr, IDC_SIZENS);
        static const HCURSOR kWait = LoadCursorW(nullptr, IDC_WAIT);
        static const HCURSOR kAppStarting = LoadCursorW(nullptr, IDC_APPSTARTING);
        if (hCur == kIBeam) return "ibeam";
        if (hCur == kHand) return "pointing";
        if (hCur == kCross) return "crosshair";
        if (hCur == kSizeWE) return "resize_ew";
        if (hCur == kSizeNS) return "resize_ns";
        if (hCur == kWait || hCur == kAppStarting) return "busy";
        return "arrow";
    }

    void pollCursor(
        const DisplayInfo& activeDisp,
        const StreamCaptureGeometry& activeGeom,
        std::string& lastCursorKey) {
        CURSORINFO ci{};
        ci.cbSize = sizeof(ci);
        if (!GetCursorInfo(&ci)) return;

        double normX = 0.0;
        double normY = 0.0;
        std::string reportDisplayId = activeDisp.id;
        if (activeGeom.applyStageCrop) {
            normX = std::clamp(
                ((static_cast<double>(ci.ptScreenPos.x - activeGeom.srcPhysX)) /
                 static_cast<double>(std::max(1, activeGeom.srcPhysW))) *
                    1000.0,
                0.0,
                1000.0);
            normY = std::clamp(
                ((static_cast<double>(ci.ptScreenPos.y - activeGeom.srcPhysY)) /
                 static_cast<double>(std::max(1, activeGeom.srcPhysH))) *
                    1000.0,
                0.0,
                1000.0);
        } else {
            const auto displays = enumerateDisplaysCached(false, false);
            const DisplayInfo* containing = &activeDisp;
            for (const auto& d : displays) {
                if (ci.ptScreenPos.x >= d.physLeft && ci.ptScreenPos.x < d.physLeft + d.physicalWidth &&
                    ci.ptScreenPos.y >= d.physTop && ci.ptScreenPos.y < d.physTop + d.physicalHeight) {
                    containing = &d;
                    break;
                }
            }
            reportDisplayId = containing->id;
            normX = std::clamp(
                ((static_cast<double>(ci.ptScreenPos.x - containing->physLeft)) /
                 static_cast<double>(std::max(1, containing->physicalWidth))) *
                    1000.0,
                0.0,
                1000.0);
            normY = std::clamp(
                ((static_cast<double>(ci.ptScreenPos.y - containing->physTop)) /
                 static_cast<double>(std::max(1, containing->physicalHeight))) *
                    1000.0,
                0.0,
                1000.0);
        }
        const bool visible = (ci.flags & CURSOR_SHOWING) != 0;
        const std::string shape = detectCursorShape(ci.hCursor);
        const int qx = static_cast<int>(std::lround(normX * 10.0));
        const int qy = static_cast<int>(std::lround(normY * 10.0));
        const std::string key = reportDisplayId + ":" + std::to_string(qx) + ":" + std::to_string(qy) +
            ":" + (visible ? "1" : "0") + ":" + shape;
        if (key == lastCursorKey) return;
        lastCursorKey = key;

        JsonValue::Object cursorObj;
        cursorObj["displayId"] = reportDisplayId;
        cursorObj["normX"] = static_cast<double>(qx) / 10.0;
        cursorObj["normY"] = static_cast<double>(qy) / 10.0;
        cursorObj["visible"] = visible;
        cursorObj["shape"] = shape;

        JsonValue::Object evObj;
        evObj["event"] = "cursor";
        evObj["cursor"] = JsonValue(std::move(cursorObj));
        writer_.sendJson(JsonValue(std::move(evObj)));
    }

    void runLoop() {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        timeBeginPeriod(1); // Sub-millisecond sleep precision for smooth 60 FPS pacing

        DxgiDuplicator dxgi;
        bool useDxgi = false;
        std::string activeDxgiDisplayId;
        std::unique_ptr<MfH264Encoder> h264;
        std::vector<uint8_t> frameBgra;
        std::vector<uint8_t> cachedBgra;
        std::optional<uint64_t> lastHash;
        bool hasEverCaptured = false;
        bool awaitingFirstGpuFrame = false;
        bool hasEmittedNonBlackStageFrame = true;
        uint64_t stageBringupStartMs = 0;
        uint64_t lastStageBlackJiggleMs = 0;
        int gdiBlackSeedSkips = 0;
        std::string lastCursorKey;

        auto isBgraNearlyAllBlack = [](const std::vector<uint8_t>& buf) -> bool {
            if (buf.size() < 4) return true;
            const size_t totalPixels = buf.size() / 4;
            const size_t stride = std::max<size_t>(1, totalPixels / 2048);
            size_t nonBlack = 0;
            for (size_t idx = 0; idx < totalPixels; idx += stride) {
                const uint8_t* p = buf.data() + idx * 4;
                if (p[0] > 2 || p[1] > 2 || p[2] > 2) {
                    if (++nonBlack >= 4) return false;
                }
            }
            return true;
        };

        auto nudgeStageSurfaceForDxgi = []() {
            if (HWND p = orbis_stage_win::StageCoordinatorWin::instance().activePrimaryHwnd(); p && IsWindow(p)) {
                SetWindowPos(p, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                RedrawWindow(p, nullptr, nullptr, RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN | RDW_UPDATENOW);
            }
            if (HWND s = orbis_stage_win::StageCoordinatorWin::instance().activeSecondaryHwnd(); s && IsWindow(s)) {
                RedrawWindow(s, nullptr, nullptr, RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN | RDW_UPDATENOW);
            }
            DwmFlush();
        };

        auto jiggleStageSurfaceForIddBringup = [&](uint64_t nowTickMs) {
            if (HWND p = orbis_stage_win::StageCoordinatorWin::instance().activePrimaryHwnd(); p && IsWindow(p)) {
                if (nowTickMs - stageBringupStartMs >= 200 && nowTickMs - lastStageBlackJiggleMs >= 260) {
                    lastStageBlackJiggleMs = nowTickMs;
                    RECT wr{};
                    if (GetWindowRect(p, &wr)) {
                        const int w = wr.right - wr.left;
                        const int h = wr.bottom - wr.top;
                        if (w > 64 && h > 64) {
                            SetWindowPos(p, nullptr, wr.left, wr.top, w - 1, h, SWP_NOZORDER | SWP_NOACTIVATE);
                            SetWindowPos(p, nullptr, wr.left, wr.top, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                        }
                    }
                }
            }
            nudgeStageSurfaceForDxgi();
        };
        uint64_t lastFrameMs = 0;
        auto nextFrameDue = std::chrono::steady_clock::now();
        uint64_t lastRefinementMs = 0;
        uint64_t lastCursorMs = 0;
        uint64_t lastDxgiRetryMs = 0;
        int appliedBitrate = 0;
        int appliedFps = 0;
        int stillRefinementRemaining = 0;
        int consecutiveEncodeFailures = 0;

        while (running_.load()) {
            syncThreadInputDesktop(false);

            DisplayInfo disp;
            std::string codec;
            int outW = 1920, outH = 1080, maxDim = 1920, fps = 30, bitrate = 2400, quality = 68;
            bool stageActiveSnap = false;
            std::optional<RECT> rawStageCrop;
            bool needRebuild = false;
            bool forceKeyframe = false;
            bool pendingFreshIdr = false;
            bool inSwitchBoost = false;
            {
                std::lock_guard<std::mutex> lock(cfgMu_);
                disp = display_;
                codec = codec_;
                maxDim = maxDimension_;
                fps = maxFps_;
                bitrate = bitrateKbps_;
                quality = quality_;
                stageActiveSnap = stageActive_;
                rawStageCrop = stageCropRect_;
                const auto snapGeom = resolveStreamCaptureGeometry(disp, stageActiveSnap, rawStageCrop, maxDim);
                if (snapGeom.outW != targetWidth_ || snapGeom.outH != targetHeight_) {
                    targetWidth_ = snapGeom.outW;
                    targetHeight_ = snapGeom.outH;
                    ++configGeneration_;
                }
                outW = targetWidth_;
                outH = targetHeight_;
                if (appliedGeneration_ != configGeneration_) {
                    appliedGeneration_ = configGeneration_;
                    needRebuild = true;
                }
                if (forceKeyframe_) {
                    forceKeyframe = true;
                    forceKeyframe_ = false;
                }
                pendingFreshIdr = pendingFreshCaptureKeyframe_;
                inSwitchBoost = (monotonicMillis() < postSwitchBoostUntilMs_);
            }
            const auto geom = resolveStreamCaptureGeometry(disp, stageActiveSnap, rawStageCrop, maxDim);
            const std::optional<RECT> stageCrop = geom.localCrop;

            if (needRebuild) {
                h264.reset();
                // Keep IDXGIOutputDuplication alive across resolution/preset upgrades on the same monitor
                // (avoids 700ms Windows Optimus DWM re-duplication penalty when UDP P2P upgrades 1920 -> 2560!).
                if (!useDxgi || activeDxgiDisplayId != disp.id) {
                    dxgi.shutdown();
                    useDxgi = dxgi.init(disp.hMonitor);
                    activeDxgiDisplayId = useDxgi ? disp.id : "";
                    cachedBgra.clear();
                    hasEverCaptured = false;
                    awaitingFirstGpuFrame = useDxgi;
                    gdiBlackSeedSkips = 0;
                    const bool stageVirtualActive =
                        orbis_stage_win::StageCoordinatorWin::instance().isStageActive() &&
                        (orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualMonitor(disp.hMonitor) ||
                         orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualDisplayId(disp.id));
                    hasEmittedNonBlackStageFrame = !stageVirtualActive;
                    stageBringupStartMs = monotonicMillis();
                    lastStageBlackJiggleMs = 0;
                    if (useDxgi && stageVirtualActive) {
                        // Trigger a composited DWM Present AFTER DuplicateOutput1 subscribes so an already-laid-out
                        // motionless Stage window on the IddCx virtual display immediately produces a real GPU texture.
                        nudgeStageSurfaceForDxgi();
                    }
                } else {
                    hasEverCaptured = (dxgi.lastGpuTexture() != nullptr) || !cachedBgra.empty();
                    awaitingFirstGpuFrame = useDxgi && (dxgi.lastGpuTexture() == nullptr);
                }
                if (codec == "h264") {
                    auto enc = std::make_unique<MfH264Encoder>(outW, outH, bitrate, fps);
                    if (enc->init(
                            useDxgi ? dxgi.device() : nullptr,
                            useDxgi ? dxgi.context() : nullptr,
                            useDxgi ? dxgi.vendorId() : 0)) {
                        h264 = std::move(enc);
                    } else if (allowJpegFallback_) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        codec_ = "jpeg";
                        codec = "jpeg";
                    }
                }
                appliedBitrate = bitrate;
                appliedFps = fps;
                consecutiveEncodeFailures = 0;
                lastHash.reset();
                stillRefinementRemaining = 3;
                nextFrameDue = std::chrono::steady_clock::now();
                forceKeyframe = true;
            } else if (h264 && (h264->hasFatalError() || consecutiveEncodeFailures >= 3)) {
                // Runtime encoder self-heal (nnDesk encoder_runtime_recovery): recreate MFT on MEError / 3 timeouts.
                h264.reset();
                auto enc = std::make_unique<MfH264Encoder>(outW, outH, bitrate, fps);
                if (enc->init(
                        useDxgi ? dxgi.device() : nullptr,
                        useDxgi ? dxgi.context() : nullptr,
                        useDxgi ? dxgi.vendorId() : 0)) {
                    h264 = std::move(enc);
                }
                appliedBitrate = bitrate;
                appliedFps = fps;
                consecutiveEncodeFailures = 0;
                stillRefinementRemaining = 3;
                forceKeyframe = true;
            } else if (h264 && (bitrate != appliedBitrate || fps != appliedFps)) {
                h264->applyRateControl(bitrate, fps);
                appliedBitrate = bitrate;
                appliedFps = fps;
            }

            const uint64_t nowMs = monotonicMillis();
            if (nowMs - lastCursorMs >= 33) {
                lastCursorMs = nowMs;
                pollCursor(disp, geom, lastCursorKey);
            }

            // Auto-recover DXGI Desktop Duplication after temporary ACCESS_LOST (fullscreen/UAC/mode switch)
            if (!useDxgi && nowMs - lastDxgiRetryMs >= 600) {
                lastDxgiRetryMs = nowMs;
                if (dxgi.init(disp.hMonitor)) {
                    useDxgi = true;
                    activeDxgiDisplayId = disp.id;
                    hasEverCaptured = false;
                }
            }

            const int64_t intervalUs = 1'000'000LL / std::max(1, fps);
            const auto nowTp = std::chrono::steady_clock::now();
            if (!forceKeyframe && nowTp < nextFrameDue) {
                const auto remainUs = std::chrono::duration_cast<std::chrono::microseconds>(nextFrameDue - nowTp).count();
                if (remainUs > 1500) {
                    std::this_thread::sleep_for(std::chrono::milliseconds(1));
                } else {
                    std::this_thread::yield();
                }
                continue;
            }

            // ── Fast Path: Pure-VRAM DXGI + Hardware H.264 (Zero CPU pixel loops!) ──
            if (useDxgi && codec == "h264" && h264) {
                ID3D11Texture2D* gpuTex = nullptr;
                int srcW = 0, srcH = 0;
                const bool needFirstGpu = !hasEverCaptured || awaitingFirstGpuFrame;
                const DWORD waitMs = needFirstGpu ? (hasEverCaptured ? 16 : 55) : 3;
                const auto st = dxgi.captureGpuTexture(waitMs, needFirstGpu, gpuTex, srcW, srcH);
                if (st == CaptureStatus::LostOrUnsupported) {
                    if (forceKeyframe) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        forceKeyframe_ = true;
                    }
                    dxgi.shutdown();
                    useDxgi = false;
                    awaitingFirstGpuFrame = false;
                    lastDxgiRetryMs = monotonicMillis();
                    continue;
                }

                std::optional<EncodedH264Frame> encoded;
                bool isStaticRefinement = false;
                bool attemptedEncode = false;
                bool markCapturedOnEncodeSuccess = false;
                const uint64_t captureTickMs = monotonicMillis();
                const bool inStageBringupBlackGate =
                    !hasEmittedNonBlackStageFrame &&
                    orbis_stage_win::StageCoordinatorWin::instance().isStageActive() &&
                    (captureTickMs - stageBringupStartMs < 2400);

                if (st == CaptureStatus::FrameReady && gpuTex) {
                    if (inStageBringupBlackGate && dxgi.isTextureNearlyAllBlack(gpuTex, stageCrop)) {
                        dxgi.clearLastGpuTexture();
                        jiggleStageSurfaceForIddBringup(captureTickMs);
                        std::this_thread::sleep_for(std::chrono::milliseconds(25));
                        continue;
                    }
                    const bool wasAwaitingFirstGpu = awaitingFirstGpuFrame;
                    const bool wasAwaitingFirstNonBlack = !hasEmittedNonBlackStageFrame;
                    hasEmittedNonBlackStageFrame = true;
                    hasEverCaptured = true;
                    awaitingFirstGpuFrame = false;
                    gdiBlackSeedSkips = 0;
                    const bool emitIdr = forceKeyframe || pendingFreshIdr || wasAwaitingFirstGpu || wasAwaitingFirstNonBlack;
                    if (pendingFreshIdr) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        pendingFreshCaptureKeyframe_ = false;
                    }
                    stillRefinementRemaining = emitIdr ? 4 : 6;
                    lastRefinementMs = monotonicMillis();
                    attemptedEncode = true;
                    encoded = h264->encodeTexture(gpuTex, dxgi, emitIdr, stageCrop);
                    forceKeyframe = emitIdr;
                } else if (!hasEverCaptured) {
                    // Completely motionless desktop on frame 0: grab 1 initial GDI snapshot (with CAPTUREBLT) to seed IDR,
                    // refusing transient all-black uncomposited IddCx frames while nudging DWM to present a real GPU frame!
                    if (captureGdiBitBlt(geom.srcPhysX, geom.srcPhysY, geom.srcPhysW, geom.srcPhysH, outW, outH, cachedBgra, true)) {
                        if (isBgraNearlyAllBlack(cachedBgra) && (inStageBringupBlackGate || gdiBlackSeedSkips < 5)) {
                            ++gdiBlackSeedSkips;
                            cachedBgra.clear();
                            if (inStageBringupBlackGate) {
                                jiggleStageSurfaceForIddBringup(captureTickMs);
                                std::this_thread::sleep_for(std::chrono::milliseconds(25));
                            } else {
                                nudgeStageSurfaceForDxgi();
                            }
                            continue;
                        }
                        if (!isBgraNearlyAllBlack(cachedBgra)) {
                            hasEmittedNonBlackStageFrame = true;
                        }
                        markCapturedOnEncodeSuccess = true;
                        stillRefinementRemaining = 2;
                        lastRefinementMs = monotonicMillis();
                        attemptedEncode = true;
                        encoded = h264->encodeBgra(cachedBgra.data(), true);
                        forceKeyframe = true;
                    }
                } else if (forceKeyframe) {
                    if (ID3D11Texture2D* lastGpu = dxgi.lastGpuTexture()) {
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(lastGpu, dxgi, true, stageCrop);
                    } else if (!cachedBgra.empty()) {
                        if (isBgraNearlyAllBlack(cachedBgra)) {
                            nudgeStageSurfaceForDxgi();
                        }
                        attemptedEncode = true;
                        encoded = h264->encodeBgra(cachedBgra.data(), true);
                    }
                } else if (awaitingFirstGpuFrame) {
                    // Keep pumping DWM briefly until DXGI acquires its first live GPU texture on a static virtual monitor.
                    if (gdiBlackSeedSkips < 8) {
                        ++gdiBlackSeedSkips;
                        nudgeStageSurfaceForDxgi();
                    }
                    continue;
                } else if (h264->isHardware() && dxgi.lastGpuTexture() != nullptr) {
                    // Constant-cadence VRAM P_SKIP pacing (<0.2ms GPU, ~300-800B slice, 0% CPU):
                    // run full cadence during the 6-frame static refinement window (or 180ms post-switch boost),
                    // then pace idle motionless P_SKIP keepalives at <= 30fps when target fps > 60.
                    if (stillRefinementRemaining > 0 || inSwitchBoost) {
                        if (stillRefinementRemaining > 0) --stillRefinementRemaining;
                        isStaticRefinement = !inSwitchBoost;
                        lastRefinementMs = monotonicMillis();
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(dxgi.lastGpuTexture(), dxgi, false, stageCrop);
                    } else if (fps <= 60 || (monotonicMillis() - lastFrameMs >= 33)) {
                        lastRefinementMs = monotonicMillis();
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(dxgi.lastGpuTexture(), dxgi, false, stageCrop);
                    } else {
                        continue;
                    }
                } else if (stillRefinementRemaining > 0 && (monotonicMillis() - lastRefinementMs >= 33)) {
                    --stillRefinementRemaining;
                    lastRefinementMs = monotonicMillis();
                    isStaticRefinement = true;
                    if (ID3D11Texture2D* lastGpu = dxgi.lastGpuTexture()) {
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(lastGpu, dxgi, false, stageCrop);
                    } else if (!cachedBgra.empty()) {
                        attemptedEncode = true;
                        encoded = h264->encodeBgra(cachedBgra.data(), false);
                    }
                } else {
                    continue;
                }

                if (encoded) {
                    if (markCapturedOnEncodeSuccess) {
                        hasEverCaptured = true;
                    }
                    consecutiveEncodeFailures = 0;
                    if (forceKeyframe && !encoded->keyframe) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        forceKeyframe_ = true;
                    }
                    // nnDesk static refinement early-exit: once delta P-frame <= 2048B, text QP has fully converged!
                    if (isStaticRefinement && !encoded->keyframe && encoded->data.size() <= 2048) {
                        stillRefinementRemaining = 0;
                    }
                    lastFrameMs = monotonicMillis();
                    {
                        const auto afterTp = std::chrono::steady_clock::now();
                        nextFrameDue += std::chrono::microseconds(intervalUs);
                        if (nextFrameDue < afterTp - std::chrono::microseconds(intervalUs)) {
                            nextFrameDue = afterTp;
                        }
                    }
                    const uint32_t ts32 = static_cast<uint32_t>(lastFrameMs & 0xFFFFFFFFULL);
                    uint32_t curSeq = 0;
                    {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        curSeq = seq_;
                    }
                    if (writer_.sendMedia(
                            kCodecH264,
                            encoded->keyframe,
                            encoded->width,
                            encoded->height,
                            disp.scalePercent(),
                            curSeq,
                            ts32,
                            encoded->data.data(),
                            encoded->data.size())) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        ++seq_;
                    } else {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        bitrateKbps_ = std::max(350, static_cast<int>(bitrateKbps_ * 0.70));
                        forceKeyframe_ = true;
                    }
                } else {
                    if (attemptedEncode) {
                        ++consecutiveEncodeFailures;
                    }
                    if (forceKeyframe) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        forceKeyframe_ = true;
                    }
                }
                continue;
            }

            // ── Fallback Path: GDI BitBlt or JPEG Codec ──
            bool gotNewPixels = false;
            if (useDxgi) {
                const DWORD waitMs = cachedBgra.empty() ? 40 : 12;
                const auto st = dxgi.captureScaled(waitMs, outW, outH, cachedBgra.empty(), frameBgra, stageCrop);
                if (st == CaptureStatus::FrameReady) {
                    gotNewPixels = true;
                } else if (st == CaptureStatus::LostOrUnsupported) {
                    dxgi.shutdown();
                    useDxgi = false;
                }
            }
            if (!useDxgi && !gotNewPixels) {
                if (captureGdiBitBlt(
                        geom.srcPhysX,
                        geom.srcPhysY,
                        geom.srcPhysW,
                        geom.srcPhysH,
                        outW,
                        outH,
                        frameBgra)) {
                    gotNewPixels = true;
                }
            }
            if (!gotNewPixels && cachedBgra.empty()) {
                if (captureGdiBitBlt(
                        geom.srcPhysX,
                        geom.srcPhysY,
                        geom.srcPhysW,
                        geom.srcPhysH,
                        outW,
                        outH,
                        frameBgra)) {
                    gotNewPixels = true;
                }
            }

            const uint8_t* encodePtr = nullptr;
            bool isStaticRefinement = false;
            if (gotNewPixels) {
                const uint64_t h = computeBgraHash(frameBgra.data(), outW, outH, outW * 4);
                if (!forceKeyframe && lastHash.has_value() && *lastHash == h) {
                    if (codec == "h264" && stillRefinementRemaining > 0 && !cachedBgra.empty()) {
                        --stillRefinementRemaining;
                        isStaticRefinement = true;
                        encodePtr = cachedBgra.data();
                    } else {
                        if (!useDxgi) {
                            std::this_thread::sleep_for(std::chrono::milliseconds(8));
                        }
                        continue;
                    }
                } else {
                    lastHash = h;
                    cachedBgra = frameBgra;
                    encodePtr = cachedBgra.data();
                    stillRefinementRemaining = (codec == "h264" && !forceKeyframe) ? 6 : 2;
                }
            } else if ((forceKeyframe || (codec == "h264" && stillRefinementRemaining > 0)) && !cachedBgra.empty()) {
                if (!forceKeyframe) {
                    --stillRefinementRemaining;
                    isStaticRefinement = true;
                }
                encodePtr = cachedBgra.data();
            } else {
                if (forceKeyframe) {
                    std::lock_guard<std::mutex> lock(cfgMu_);
                    forceKeyframe_ = true;
                }
                continue;
            }

            lastFrameMs = monotonicMillis();
            {
                const auto afterTp = std::chrono::steady_clock::now();
                nextFrameDue += std::chrono::microseconds(intervalUs);
                if (nextFrameDue < afterTp - std::chrono::microseconds(intervalUs)) {
                    nextFrameDue = afterTp;
                }
            }
            const uint32_t ts32 = static_cast<uint32_t>(lastFrameMs & 0xFFFFFFFFULL);

            if (codec == "h264") {
                if (h264) {
                    if (auto encoded = h264->encodeBgra(encodePtr, forceKeyframe)) {
                        consecutiveEncodeFailures = 0;
                        if (forceKeyframe && !encoded->keyframe) {
                            std::lock_guard<std::mutex> lock(cfgMu_);
                            forceKeyframe_ = true;
                        }
                        if (isStaticRefinement && !encoded->keyframe && encoded->data.size() <= 2048) {
                            stillRefinementRemaining = 0;
                        }
                        uint32_t curSeq = 0;
                        {
                            std::lock_guard<std::mutex> lock(cfgMu_);
                            curSeq = seq_;
                        }
                        if (writer_.sendMedia(
                                kCodecH264,
                                encoded->keyframe,
                                encoded->width,
                                encoded->height,
                                disp.scalePercent(),
                                curSeq,
                                ts32,
                                encoded->data.data(),
                                encoded->data.size())) {
                            std::lock_guard<std::mutex> lock(cfgMu_);
                            ++seq_;
                        } else {
                            std::lock_guard<std::mutex> lock(cfgMu_);
                            bitrateKbps_ = std::max(350, static_cast<int>(bitrateKbps_ * 0.70));
                            forceKeyframe_ = true;
                        }
                    } else {
                        ++consecutiveEncodeFailures;
                        if (forceKeyframe) {
                            std::lock_guard<std::mutex> lock(cfgMu_);
                            forceKeyframe_ = true;
                        }
                    }
                }
            } else if (codec == "jpeg") {
                std::vector<uint8_t> jpegBytes;
                if (encodeBgraWithGdiplus(
                        encodePtr,
                        outW,
                        outH,
                        outW * 4,
                        false,
                        quality,
                        kMaxMediaFrameBytes - kOrbdHeaderBytes,
                        jpegBytes)) {
                    uint32_t curSeq = 0;
                    {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        curSeq = seq_;
                    }
                    if (writer_.sendMedia(
                            kCodecJpeg,
                            true,
                            outW,
                            outH,
                            disp.scalePercent(),
                            curSeq,
                            ts32,
                            jpegBytes.data(),
                            jpegBytes.size())) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        ++seq_;
                    }
                }
            }
        }

        h264.reset();
        dxgi.shutdown();
        timeEndPeriod(1);
        CoUninitialize();
    }
};

// ── Win32 Input Injection (SendInput) ──

struct MappedWinKey {
    WORD vk = 0;
    bool needsShift = false;
    bool extended = false;
};

std::optional<MappedWinKey> mapWinVirtualKey(const std::string& rawKey) {
    if (rawKey == " ") return MappedWinKey{VK_SPACE, false, false};
    if (rawKey.size() == 1) {
        const unsigned char ch = static_cast<unsigned char>(rawKey[0]);
        if (ch >= 'a' && ch <= 'z') {
            return MappedWinKey{static_cast<WORD>('A' + (ch - 'a')), false, false};
        }
        if (ch >= 'A' && ch <= 'Z') {
            return MappedWinKey{static_cast<WORD>(ch), true, false};
        }
        if (ch >= '0' && ch <= '9') {
            return MappedWinKey{static_cast<WORD>(ch), false, false};
        }
        const SHORT scan = VkKeyScanW(static_cast<WCHAR>(ch));
        if (scan != -1) {
            const WORD vk = static_cast<WORD>(scan & 0xFF);
            const bool shift = ((scan >> 8) & 1) != 0;
            return MappedWinKey{vk, shift, false};
        }
        switch (ch) {
            case '!': return MappedWinKey{'1', true, false};
            case '@': return MappedWinKey{'2', true, false};
            case '#': return MappedWinKey{'3', true, false};
            case '$': return MappedWinKey{'4', true, false};
            case '%': return MappedWinKey{'5', true, false};
            case '^': return MappedWinKey{'6', true, false};
            case '&': return MappedWinKey{'7', true, false};
            case '*': return MappedWinKey{'8', true, false};
            case '(': return MappedWinKey{'9', true, false};
            case ')': return MappedWinKey{'0', true, false};
            case '-': return MappedWinKey{VK_OEM_MINUS, false, false};
            case '_': return MappedWinKey{VK_OEM_MINUS, true, false};
            case '=': return MappedWinKey{VK_OEM_PLUS, false, false};
            case '+': return MappedWinKey{VK_OEM_PLUS, true, false};
            case '[': return MappedWinKey{VK_OEM_4, false, false};
            case '{': return MappedWinKey{VK_OEM_4, true, false};
            case ']': return MappedWinKey{VK_OEM_6, false, false};
            case '}': return MappedWinKey{VK_OEM_6, true, false};
            case '\\': return MappedWinKey{VK_OEM_5, false, false};
            case '|': return MappedWinKey{VK_OEM_5, true, false};
            case ';': return MappedWinKey{VK_OEM_1, false, false};
            case ':': return MappedWinKey{VK_OEM_1, true, false};
            case '\'': return MappedWinKey{VK_OEM_7, false, false};
            case '"': return MappedWinKey{VK_OEM_7, true, false};
            case ',': return MappedWinKey{VK_OEM_COMMA, false, false};
            case '<': return MappedWinKey{VK_OEM_COMMA, true, false};
            case '.': return MappedWinKey{VK_OEM_PERIOD, false, false};
            case '>': return MappedWinKey{VK_OEM_PERIOD, true, false};
            case '/': return MappedWinKey{VK_OEM_2, false, false};
            case '?': return MappedWinKey{VK_OEM_2, true, false};
            case '`': return MappedWinKey{VK_OEM_3, false, false};
            case '~': return MappedWinKey{VK_OEM_3, true, false};
            default: break;
        }
    }

    std::string k = rawKey;
    for (char& c : k) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    if (k == "enter" || k == "return") return MappedWinKey{VK_RETURN, false, false};
    if (k == "escape" || k == "esc") return MappedWinKey{VK_ESCAPE, false, false};
    if (k == "tab") return MappedWinKey{VK_TAB, false, false};
    if (k == "backspace") return MappedWinKey{VK_BACK, false, false};
    if (k == "delete" || k == "forwarddelete" || k == "del") return MappedWinKey{VK_DELETE, false, true};
    if (k == "space" || k == "spacebar") return MappedWinKey{VK_SPACE, false, false};
    if (k == "arrowup" || k == "up") return MappedWinKey{VK_UP, false, true};
    if (k == "arrowdown" || k == "down") return MappedWinKey{VK_DOWN, false, true};
    if (k == "arrowleft" || k == "left") return MappedWinKey{VK_LEFT, false, true};
    if (k == "arrowright" || k == "right") return MappedWinKey{VK_RIGHT, false, true};
    if (k == "home") return MappedWinKey{VK_HOME, false, true};
    if (k == "end") return MappedWinKey{VK_END, false, true};
    if (k == "pageup" || k == "pgup") return MappedWinKey{VK_PRIOR, false, true};
    if (k == "pagedown" || k == "pgdn") return MappedWinKey{VK_NEXT, false, true};
    if (k == "insert" || k == "ins") return MappedWinKey{VK_INSERT, false, true};
    if (k == "printscreen" || k == "prtsc" || k == "snapshot") return MappedWinKey{VK_SNAPSHOT, false, true};
    if (k == "capslock") return MappedWinKey{VK_CAPITAL, false, false};
    if (k == "shift" || k == "shiftleft") return MappedWinKey{VK_LSHIFT, false, false};
    if (k == "shiftright") return MappedWinKey{VK_RSHIFT, false, true};
    if (k == "ctrl" || k == "control" || k == "controlleft") return MappedWinKey{VK_LCONTROL, false, false};
    if (k == "controlright") return MappedWinKey{VK_RCONTROL, false, true};
    if (k == "alt" || k == "option" || k == "altleft") return MappedWinKey{VK_LMENU, false, false};
    if (k == "altright") return MappedWinKey{VK_RMENU, false, true};
    if (k == "meta" || k == "win" || k == "super" || k == "cmd" || k == "command" || k == "metaleft") {
        return MappedWinKey{VK_LWIN, false, true};
    }
    if (k == "metaright") return MappedWinKey{VK_RWIN, false, true};
    for (int f = 1; f <= 24; ++f) {
        if (k == "f" + std::to_string(f)) {
            return MappedWinKey{static_cast<WORD>(VK_F1 + (f - 1)), false, false};
        }
    }
    if (k == "scrolllock" || k == "scroll_lock") return MappedWinKey{VK_SCROLL, false, false};
    if (k == "pause") return MappedWinKey{VK_PAUSE, false, false};
    if (k == "numlock" || k == "num_lock") return MappedWinKey{VK_NUMLOCK, false, true};
    for (int n = 0; n <= 9; ++n) {
        if (k == "numpad" + std::to_string(n)) {
            return MappedWinKey{static_cast<WORD>(VK_NUMPAD0 + n), false, false};
        }
    }
    if (k == "numpadmultiply" || k == "multiply") return MappedWinKey{VK_MULTIPLY, false, false};
    if (k == "numpadadd" || k == "add") return MappedWinKey{VK_ADD, false, false};
    if (k == "numpadsubtract" || k == "subtract") return MappedWinKey{VK_SUBTRACT, false, false};
    if (k == "numpaddecimal" || k == "decimal") return MappedWinKey{VK_DECIMAL, false, false};
    if (k == "numpaddivide" || k == "divide") return MappedWinKey{VK_DIVIDE, false, true};
    if (k == "numpadenter") return MappedWinKey{VK_RETURN, false, true};
    if (k == "volumeup" || k == "volume_up") return MappedWinKey{VK_VOLUME_UP, false, true};
    if (k == "volumedown" || k == "volume_down") return MappedWinKey{VK_VOLUME_DOWN, false, true};
    if (k == "volumemute" || k == "volume_mute" || k == "mute") return MappedWinKey{VK_VOLUME_MUTE, false, true};
    if (k == "mediaplaypause" || k == "media_play_pause") return MappedWinKey{VK_MEDIA_PLAY_PAUSE, false, true};
    if (k == "medianext" || k == "media_next") return MappedWinKey{VK_MEDIA_NEXT_TRACK, false, true};
    if (k == "mediaprevious" || k == "media_previous") return MappedWinKey{VK_MEDIA_PREV_TRACK, false, true};
    if (k == "mediastop" || k == "media_stop") return MappedWinKey{VK_MEDIA_STOP, false, true};
    if (k == "contextmenu" || k == "menu" || k == "apps") return MappedWinKey{VK_APPS, false, true};
    return std::nullopt;
}

constexpr ULONG_PTR kOrbisExtraInfoTag = static_cast<ULONG_PTR>(0x4F524253ULL); // "ORBS"
static std::atomic<uint64_t> gLastInjectedTickMs{0};

int getPhysicalInputIdleMs() {
    LASTINPUTINFO lii{};
    lii.cbSize = sizeof(lii);
    if (!GetLastInputInfo(&lii)) return 3'600'000;
    const DWORD nowTick = GetTickCount();
    const DWORD rawIdle = nowTick - lii.dwTime;
    const uint64_t lastInj = gLastInjectedTickMs.load(std::memory_order_relaxed);
    if (lastInj > 0) {
        const uint64_t now64 = GetTickCount64();
        const int64_t sinceInj = static_cast<int64_t>(now64 >= lastInj ? (now64 - lastInj) : 0);
        if (std::abs(static_cast<int64_t>(rawIdle) - sinceInj) <= 110) {
            return static_cast<int>(std::max<int64_t>(rawIdle, 5000));
        }
    }
    return static_cast<int>(std::min<DWORD>(rawIdle, 3'600'000));
}

// ── Windows UIPI Silent-Drop Probe (nnDesk win_sendinput_uipi.rs + CrossDesk pattern) ──

bool isHwndBlockedByUipi(HWND hwnd) {
    if (!hwnd) return false;
    const auto& self = getSelfPrivilege();
    if (!self.valid || self.integrityRid >= SECURITY_MANDATORY_SYSTEM_RID || self.uiAccess) {
        return false;
    }
    HWND root = GetAncestor(hwnd, GA_ROOT);
    if (!root) root = hwnd;
    DWORD pid = 0;
    if (!GetWindowThreadProcessId(root, &pid) || pid == 0 || pid == GetCurrentProcessId()) {
        return false;
    }

    struct CacheEntry {
        DWORD pid = 0;
        bool blocked = false;
        uint64_t expiresMs = 0;
    };
    static std::mutex sCacheMu;
    static std::array<CacheEntry, 32> sCache{};
    static size_t sCursor = 0;

    const uint64_t nowMs = GetTickCount64();
    {
        std::lock_guard<std::mutex> lock(sCacheMu);
        for (const auto& e : sCache) {
            if (e.pid == pid && nowMs < e.expiresMs) {
                return e.blocked;
            }
        }
    }

    bool blocked = false;
    uint64_t ttlMs = 5000;
    HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!hProc) {
        if (GetLastError() == ERROR_ACCESS_DENIED) {
            blocked = true;
        }
        ttlMs = 600;
    } else {
        const auto target = queryProcessTokenPrivilege(hProc);
        CloseHandle(hProc);
        if (!target.valid) {
            if (GetLastError() == ERROR_ACCESS_DENIED) blocked = true;
            ttlMs = 600;
        } else if (target.integrityRid > self.integrityRid ||
                   (target.integrityRid == self.integrityRid && target.uiAccess && !self.uiAccess)) {
            blocked = true;
        }
    }

    {
        std::lock_guard<std::mutex> lock(sCacheMu);
        sCache[sCursor++ % sCache.size()] = CacheEntry{pid, blocked, nowMs + ttlMs};
    }
    return blocked;
}

bool isDualUipiBlocked(const POINT* mouseTarget) {
    const auto& self = getSelfPrivilege();
    if (!self.valid || self.integrityRid >= SECURITY_MANDATORY_SYSTEM_RID || self.uiAccess) {
        return false;
    }
    if (mouseTarget != nullptr) {
        HWND hit = WindowFromPoint(*mouseTarget);
        if (hit && isHwndBlockedByUipi(hit)) return true;
    }
    HWND fg = GetForegroundWindow();
    if (fg && isHwndBlockedByUipi(fg)) return true;
    return false;
}

// Dynamic oleacc.dll loader (zero extra link flags required for MinGW / CMake)
using FnAccessibleObjectFromWindow = HRESULT(WINAPI*)(HWND, DWORD, REFIID, void**);
using FnAccessibleChildren = HRESULT(WINAPI*)(IAccessible*, LONG, LONG, VARIANT*, LONG*);

struct OleAccApi {
    FnAccessibleObjectFromWindow fromWindow = nullptr;
    FnAccessibleChildren children = nullptr;
};

const OleAccApi& getOleAccApi() {
    static const OleAccApi kApi = []() {
        OleAccApi api{};
        HMODULE mod = LoadLibraryW(L"oleacc.dll");
        if (mod) {
            api.fromWindow = reinterpret_cast<FnAccessibleObjectFromWindow>(GetProcAddress(mod, "AccessibleObjectFromWindow"));
            api.children = reinterpret_cast<FnAccessibleChildren>(GetProcAddress(mod, "AccessibleChildren"));
        }
        return api;
    }();
    return kApi;
}

bool isWinHwndPasswordField(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) return false;
    const LONG style = GetWindowLongW(hwnd, GWL_STYLE);
    if ((style & ES_PASSWORD) != 0) {
        return true;
    }
    DWORD_PTR pwdChar = 0;
    if (SendMessageTimeoutW(hwnd, EM_GETPASSWORDCHAR, 0, 0, SMTO_ABORTIFHUNG, 40, &pwdChar) && pwdChar != 0) {
        return true;
    }
    const auto& accApi = getOleAccApi();
    if (accApi.fromWindow) {
        ComPtr<IAccessible> acc;
        if (SUCCEEDED(accApi.fromWindow(hwnd, static_cast<DWORD>(OBJID_CLIENT), IID_IAccessible, reinterpret_cast<void**>(acc.put()))) && acc) {
            VARIANT varSelf{};
            varSelf.vt = VT_I4;
            varSelf.lVal = CHILDID_SELF;
            VARIANT varState{};
            VariantInit(&varState);
            if (SUCCEEDED(acc->get_accState(varSelf, &varState)) && varState.vt == VT_I4) {
                const bool prot = (varState.lVal & STATE_SYSTEM_PROTECTED) != 0;
                VariantClear(&varState);
                if (prot) return true;
            }
            VariantClear(&varState);
        }
    }
    return false;
}

bool isWinFocusedPasswordField() {
    GUITHREADINFO gti{};
    gti.cbSize = sizeof(gti);
    if (!GetGUIThreadInfo(0, &gti) || !gti.hwndFocus) {
        return false;
    }
    return isWinHwndPasswordField(gti.hwndFocus);
}

int maskWinVisiblePasswordFieldsInBgra(
    std::vector<uint8_t>& bgra,
    int outW,
    int outH,
    int srcPhysX,
    int srcPhysY,
    int srcPhysW,
    int srcPhysH
) {
    if (bgra.empty() || outW <= 0 || outH <= 0 || srcPhysW <= 0 || srcPhysH <= 0) return 0;
    std::vector<RECT> secureRects;

    auto maybeCollectHwnd = [&](HWND h) {
        if (!h || !IsWindowVisible(h)) return;
        if (!isWinHwndPasswordField(h)) return;
        RECT r{};
        if (GetWindowRect(h, &r) && (r.right - r.left) > 2 && (r.bottom - r.top) > 2) {
            secureRects.push_back(r);
        }
    };

    GUITHREADINFO gti{};
    gti.cbSize = sizeof(gti);
    if (GetGUIThreadInfo(0, &gti) && gti.hwndFocus) {
        maybeCollectHwnd(gti.hwndFocus);
    }
    if (HWND fg = GetForegroundWindow()) {
        struct EnumCtx {
            std::vector<HWND> list;
        } ctx;
        EnumChildWindows(fg, [](HWND child, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<EnumCtx*>(lp);
            if (c->list.size() >= 96) return FALSE;
            if (IsWindowVisible(child)) c->list.push_back(child);
            return TRUE;
        }, reinterpret_cast<LPARAM>(&ctx));
        for (HWND child : ctx.list) {
            maybeCollectHwnd(child);
        }
    }

    int masked = 0;
    const RECT capRect{srcPhysX, srcPhysY, srcPhysX + srcPhysW, srcPhysY + srcPhysH};
    for (const auto& sr : secureRects) {
        RECT inter{};
        if (!IntersectRect(&inter, &sr, &capRect)) continue;
        const double sx = static_cast<double>(outW) / static_cast<double>(srcPhysW);
        const double sy = static_cast<double>(outH) / static_cast<double>(srcPhysH);
        const int x0 = std::max(0, static_cast<int>(std::floor((inter.left - srcPhysX) * sx)) - 2);
        const int y0 = std::max(0, static_cast<int>(std::floor((inter.top - srcPhysY) * sy)) - 2);
        const int x1 = std::min(outW, static_cast<int>(std::ceil((inter.right - srcPhysX) * sx)) + 2);
        const int y1 = std::min(outH, static_cast<int>(std::ceil((inter.bottom - srcPhysY) * sy)) + 2);
        if (x1 <= x0 || y1 <= y0) continue;
        for (int y = y0; y < y1; ++y) {
            uint8_t* row = bgra.data() + static_cast<size_t>(y) * static_cast<size_t>(outW) * 4;
            for (int x = x0; x < x1; ++x) {
                row[x * 4 + 0] = 0x18; // B
                row[x * 4 + 1] = 0x13; // G
                row[x * 4 + 2] = 0x11; // R
                row[x * 4 + 3] = 0xFF; // A
            }
        }
        ++masked;
    }
    return masked;
}

static std::atomic<HWND> gLastWinBackgroundHwnd{nullptr};

HWND descendToLeafChildAtScreenPoint(HWND parent, POINT screenPt) {
    if (!parent || !IsWindow(parent)) return parent;
    HWND cur = parent;
    for (int depth = 0; depth < 12; ++depth) {
        POINT localPt = screenPt;
        ScreenToClient(cur, &localPt);
        HWND child = ChildWindowFromPointEx(cur, localPt, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED);
        if (!child || child == cur || !IsWindow(child)) break;
        cur = child;
    }
    return cur;
}

HWND findPreferredBackgroundKeyChild(HWND topHwnd) {
    if (!topHwnd || !IsWindow(topHwnd)) return topHwnd;
    struct ChildSearch {
        HWND bestEdit = nullptr;
        HWND bestLeaf = nullptr;
    } ctx;
    EnumChildWindows(topHwnd, [](HWND child, LPARAM lp) -> BOOL {
        auto* c = reinterpret_cast<ChildSearch*>(lp);
        if (!IsWindowVisible(child) || !IsWindowEnabled(child)) return TRUE;
        wchar_t cls[128]{};
        GetClassNameW(child, cls, 127);
        std::string clsLower = wideToUtf8(cls);
        for (char& ch : clsLower) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
        if (clsLower.find("richedit") != std::string::npos ||
            clsLower == "edit" ||
            clsLower.find("scintilla") != std::string::npos ||
            clsLower.find("renderwidget") != std::string::npos) {
            c->bestEdit = child;
            return FALSE;
        }
        if (!GetWindow(child, GW_CHILD)) {
            c->bestLeaf = child;
        }
        return TRUE;
    }, reinterpret_cast<LPARAM>(&ctx));
    if (ctx.bestEdit) return ctx.bestEdit;
    if (ctx.bestLeaf) return ctx.bestLeaf;
    return topHwnd;
}

HWND resolveWinTargetChildAtPoint(DWORD targetPid, POINT screenPt) {
    const bool hasRealPoint = (screenPt.x > -16000 && screenPt.y > -16000);
    if (hasRealPoint) {
        if (HWND hit = WindowFromPoint(screenPt)) {
            DWORD hitPid = 0;
            GetWindowThreadProcessId(hit, &hitPid);
            if (targetPid == 0 || hitPid == targetPid) {
                return descendToLeafChildAtScreenPoint(hit, screenPt);
            }
        }
    }
    if (targetPid > 0) {
        struct FindCtx {
            DWORD pid;
            POINT pt;
            bool hasPt;
            HWND best = nullptr;
            HWND anyTop = nullptr;
        } ctx{targetPid, screenPt, hasRealPoint};
        EnumWindows([](HWND h, LPARAM lp) -> BOOL {
            auto* c = reinterpret_cast<FindCtx*>(lp);
            if (!IsWindowVisible(h)) return TRUE;
            DWORD p = 0;
            GetWindowThreadProcessId(h, &p);
            if (p != c->pid) return TRUE;
            if (!c->anyTop) c->anyTop = h;
            if (c->hasPt) {
                RECT r{};
                if (GetWindowRect(h, &r) && PtInRect(&r, c->pt)) {
                    c->best = descendToLeafChildAtScreenPoint(h, c->pt);
                    return FALSE;
                }
            }
            return TRUE;
        }, reinterpret_cast<LPARAM>(&ctx));
        if (ctx.best) return ctx.best;
        if (ctx.anyTop) {
            return hasRealPoint
                ? descendToLeafChildAtScreenPoint(ctx.anyTop, screenPt)
                : findPreferredBackgroundKeyChild(ctx.anyTop);
        }
    }
    return gLastWinBackgroundHwnd.load(std::memory_order_relaxed);
}

void appendVkInput(std::vector<INPUT>& batch, WORD vk, bool extended, bool keyUp) {
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
    in.ki.dwFlags = (keyUp ? KEYEVENTF_KEYUP : 0) | (extended ? KEYEVENTF_EXTENDEDKEY : 0);
    in.ki.dwExtraInfo = kOrbisExtraInfoTag;
    batch.push_back(in);
}

std::vector< std::pair<WORD, bool> > parseModifiers(const JsonValue* modVal) {
    std::vector< std::pair<WORD, bool> > mods;
    if (!modVal || !modVal->isArray()) return mods;
    for (const auto& item : modVal->asArray()) {
        std::string m = item.asString();
        for (char& c : m) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        if (m == "shift") mods.emplace_back(VK_LSHIFT, false);
        else if (m == "ctrl" || m == "control") mods.emplace_back(VK_LCONTROL, false);
        else if (m == "alt" || m == "option") mods.emplace_back(VK_LMENU, false);
        else if (m == "meta" || m == "win" || m == "cmd" || m == "command" || m == "super") {
            mods.emplace_back(VK_LWIN, true);
        }
    }
    return mods;
}

static std::atomic<uint8_t> gHeldMouseButtonsMask{0};
constexpr uint8_t kHeldMouseLeft = 0x01;
constexpr uint8_t kHeldMouseRight = 0x02;
constexpr uint8_t kHeldMouseMiddle = 0x04;
static std::mutex gHeldKeysMu;
static std::vector<std::pair<WORD, bool>> gHeldNonModKeys;
static std::vector<std::pair<WORD, bool>> gHeldKeyModifiers;
static std::vector<std::pair<WORD, std::vector<std::pair<WORD, bool>>>> gHeldKeyChordModifiers;
static std::vector<std::pair<WORD, bool>> gHeldMouseModifiers;
static std::vector<std::pair<WORD, bool>> gSystemModifiers;

bool isWinModifierVk(WORD vk) {
    switch (vk) {
        case VK_SHIFT:
        case VK_LSHIFT:
        case VK_RSHIFT:
        case VK_CONTROL:
        case VK_LCONTROL:
        case VK_RCONTROL:
        case VK_MENU:
        case VK_LMENU:
        case VK_RMENU:
        case VK_LWIN:
        case VK_RWIN:
            return true;
        default:
            return false;
    }
}

bool containsVkPair(const std::vector<std::pair<WORD, bool>>& vec, WORD vk) {
    for (const auto& p : vec) {
        if (p.first == vk) return true;
    }
    return false;
}

void appendUniqueVkPairs(
    std::vector<std::pair<WORD, bool>>& dst,
    const std::vector<std::pair<WORD, bool>>& src) {
    for (const auto& p : src) {
        if (!containsVkPair(dst, p.first)) {
            dst.push_back(p);
        }
    }
}

std::vector<std::pair<WORD, bool>> computeBaseSystemModifiersLocked() {
    std::vector<std::pair<WORD, bool>> out;
    appendUniqueVkPairs(out, gHeldMouseModifiers);
    appendUniqueVkPairs(out, gHeldKeyModifiers);
    for (const auto& entry : gHeldKeyChordModifiers) {
        appendUniqueVkPairs(out, entry.second);
    }
    return out;
}

void reconcileSystemModifiersLocked(
    const std::vector<std::pair<WORD, bool>>& rawDesired,
    std::vector<INPUT>& batch) {
    std::vector<std::pair<WORD, bool>> desired;
    desired.reserve(rawDesired.size());
    appendUniqueVkPairs(desired, rawDesired);

    for (auto it = gSystemModifiers.rbegin(); it != gSystemModifiers.rend(); ++it) {
        if (!containsVkPair(desired, it->first)) {
            appendVkInput(batch, it->first, it->second, true);
        }
    }
    for (const auto& next : desired) {
        if (!containsVkPair(gSystemModifiers, next.first)) {
            appendVkInput(batch, next.first, next.second, false);
        }
    }
    gSystemModifiers.swap(desired);
}

void prepareMouseModifierTransition(
    const std::string& action,
    uint8_t priorMask,
    uint8_t buttonBit,
    bool hasExplicitMods,
    const std::vector<std::pair<WORD, bool>>& explicitMods,
    std::vector<INPUT>& preBatch) {
    std::lock_guard<std::mutex> lock(gHeldKeysMu);
    std::vector<std::pair<WORD, bool>> upCarry;
    if (action == "down") {
        if (hasExplicitMods) {
            gHeldMouseModifiers.clear();
            appendUniqueVkPairs(gHeldMouseModifiers, explicitMods);
        } else if (priorMask == 0) {
            gHeldMouseModifiers.clear();
        }
    } else if (action == "move") {
        if (priorMask != 0 && hasExplicitMods) {
            gHeldMouseModifiers.clear();
            appendUniqueVkPairs(gHeldMouseModifiers, explicitMods);
        }
    } else if (action == "up") {
        upCarry = hasExplicitMods ? explicitMods : gHeldMouseModifiers;
        const uint8_t nextMask = static_cast<uint8_t>(priorMask & static_cast<uint8_t>(~buttonBit));
        if (nextMask == 0) {
            gHeldMouseModifiers.clear();
        } else if (hasExplicitMods) {
            gHeldMouseModifiers.clear();
            appendUniqueVkPairs(gHeldMouseModifiers, explicitMods);
        }
    } else if (action == "click" || action == "double_click" || action == "drag") {
        const uint8_t nextMask = static_cast<uint8_t>(priorMask & static_cast<uint8_t>(~buttonBit));
        if (nextMask == 0) {
            gHeldMouseModifiers.clear();
        }
    }
    std::vector<std::pair<WORD, bool>> peak = computeBaseSystemModifiersLocked();
    if (action == "up") {
        appendUniqueVkPairs(peak, upCarry);
    } else {
        appendUniqueVkPairs(peak, explicitMods);
    }
    reconcileSystemModifiersLocked(peak, preBatch);
}

void finishToBaseSystemModifiers(std::vector<INPUT>& postBatch) {
    std::lock_guard<std::mutex> lock(gHeldKeysMu);
    reconcileSystemModifiersLocked(computeBaseSystemModifiersLocked(), postBatch);
}

void sendInputWithDesktopRetry(std::vector<INPUT>& batch) {
    if (batch.empty()) return;
    gLastInjectedTickMs.store(GetTickCount64(), std::memory_order_relaxed);
    UINT sent = SendInput(static_cast<UINT>(batch.size()), batch.data(), sizeof(INPUT));
    if (sent == 0) {
        syncThreadInputDesktop(true);
        gLastInjectedTickMs.store(GetTickCount64(), std::memory_order_relaxed);
        SendInput(static_cast<UINT>(batch.size()), batch.data(), sizeof(INPUT));
    }
}

void releaseHeldMouseButtons() {
    const uint8_t held = gHeldMouseButtonsMask.exchange(0);
    std::vector<std::pair<WORD, bool>> heldNonMod;
    std::vector<INPUT> modReleaseBatch;
    {
        std::lock_guard<std::mutex> lock(gHeldKeysMu);
        heldNonMod.swap(gHeldNonModKeys);
        gHeldKeyModifiers.clear();
        gHeldKeyChordModifiers.clear();
        gHeldMouseModifiers.clear();
        reconcileSystemModifiersLocked({}, modReleaseBatch);
    }
    if (held == 0 && heldNonMod.empty() && modReleaseBatch.empty()) return;
    if (!syncThreadInputDesktop(false)) {
        syncThreadInputDesktop(true);
    }
    std::vector<INPUT> batch;
    auto pushRelease = [&](DWORD flag) {
        INPUT m{};
        m.type = INPUT_MOUSE;
        m.mi.dwFlags = flag;
        m.mi.dwExtraInfo = kOrbisExtraInfoTag;
        batch.push_back(m);
    };
    if (held & kHeldMouseLeft) pushRelease(MOUSEEVENTF_LEFTUP);
    if (held & kHeldMouseRight) pushRelease(MOUSEEVENTF_RIGHTUP);
    if (held & kHeldMouseMiddle) pushRelease(MOUSEEVENTF_MIDDLEUP);
    for (auto it = heldNonMod.rbegin(); it != heldNonMod.rend(); ++it) {
        appendVkInput(batch, it->first, it->second, true);
    }
    batch.insert(batch.end(), modReleaseBatch.begin(), modReleaseBatch.end());
    sendInputWithDesktopRetry(batch);
}

void injectUnicodeText(const std::string& utf8) {
    const std::wstring wide = utf8ToWide(utf8);
    if (wide.empty()) return;
    std::vector<INPUT> batch;
    batch.reserve(wide.size() * 2);
    for (wchar_t unit : wide) {
        INPUT down{};
        down.type = INPUT_KEYBOARD;
        down.ki.wVk = 0;
        down.ki.wScan = static_cast<WORD>(unit);
        down.ki.dwFlags = KEYEVENTF_UNICODE;
        down.ki.dwExtraInfo = kOrbisExtraInfoTag;
        batch.push_back(down);

        INPUT up = down;
        up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        batch.push_back(up);

        // Flush on non-high-surrogate boundary every 32 characters
        if (batch.size() >= 64 && !(unit >= 0xD800 && unit <= 0xDBFF)) {
            sendInputWithDesktopRetry(batch);
            batch.clear();
        }
    }
    if (!batch.empty()) {
        sendInputWithDesktopRetry(batch);
    }
}

struct WinHorizontalScrollAccumulator {
    std::mutex mu;
    HWND targetHwnd = nullptr;
    ULONGLONG lastTickMs = 0;
    int wheelRemainder = 0;
    double pixelRemainder = 0.0;
};

WinHorizontalScrollAccumulator& winHScrollAccum() {
    static auto* s = new WinHorizontalScrollAccumulator();
    return *s;
}

bool isClassicDetentHWheelControlClassWin(const wchar_t* cls) {
    if (!cls || cls[0] == L'\0') {
        return false;
    }
    return _wcsicmp(cls, L"DirectUIHWND") == 0 ||
        _wcsicmp(cls, L"SysTreeView32") == 0 ||
        _wcsicmp(cls, L"ListBox") == 0 ||
        _wcsicmp(cls, L"ComboLBox") == 0 ||
        _wcsicmp(cls, L"Edit") == 0 ||
        _wcsicmp(cls, L"RegEdit_RegEdit") == 0 ||
        _wcsnicmp(cls, L"MMC", 3) == 0 ||
        _wcsnicmp(cls, L"WindowsForms10.", 15) == 0 ||
        _wcsnicmp(cls, L"Afx", 3) == 0 ||
        _wcsnicmp(cls, L"ATL:", 4) == 0 ||
        _wcsnicmp(cls, L"Qt5", 3) == 0;
}

// Resolves horizontal scroll (`scrollX`) for Win32 controls that otherwise drop sub-120 `WM_MOUSEHWHEEL`
// packets (`delta / WHEEL_DELTA == 0`) or ignore `WM_MOUSEHWHEEL` altogether (`SysListView32` -> `LVM_SCROLL`).
// Returns the `WM_MOUSEHWHEEL` / `MOUSEEVENTF_HWHEEL` delta to emit (0 when handled directly or buffered).
int resolveWinHorizontalWheelDelta(
    HWND targetChild,
    int rawScrollX,
    const std::string& scrollPhase,
    bool allowDirectListViewScroll) {
    auto& acc = winHScrollAccum();
    std::lock_guard<std::mutex> lock(acc.mu);
    const ULONGLONG nowMs = GetTickCount64();
    const bool targetChanged = (targetChild != acc.targetHwnd);
    const bool idleExpired = (acc.lastTickMs > 0 && nowMs > acc.lastTickMs && (nowMs - acc.lastTickMs) > 320ULL);

    if (scrollPhase == "began" || scrollPhase == "cancelled" || targetChanged || idleExpired) {
        acc.targetHwnd = targetChild;
        acc.wheelRemainder = 0;
        acc.pixelRemainder = 0.0;
    }
    acc.lastTickMs = nowMs;

    wchar_t cls[128]{};
    if (targetChild && IsWindow(targetChild)) {
        GetClassNameW(targetChild, cls, 127);
    }

    if (allowDirectListViewScroll && targetChild && _wcsicmp(cls, L"SysListView32") == 0) {
        if (rawScrollX != 0 && !isHwndBlockedByUipi(targetChild)) {
            UINT dpi = 96;
            if (HMODULE u32 = GetModuleHandleW(L"user32.dll")) {
                using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
                static auto sGetDpiForWindow = reinterpret_cast<GetDpiForWindowFn>(
                    reinterpret_cast<void*>(GetProcAddress(u32, "GetDpiForWindow")));
                if (sGetDpiForWindow) {
                    const UINT d = sGetDpiForWindow(targetChild);
                    if (d >= 72) dpi = d;
                }
            }
            const double scale = static_cast<double>(dpi) / 96.0;
            acc.pixelRemainder += (static_cast<double>(rawScrollX) / 120.0) * 52.0 * scale;
            const int px = static_cast<int>(std::lround(acc.pixelRemainder));
            if (px != 0) {
                acc.pixelRemainder -= static_cast<double>(px);
                constexpr UINT kLvmScroll = 0x1014;
                DWORD_PTR lvmRes = 0;
                if (SendMessageTimeoutW(
                        targetChild,
                        kLvmScroll,
                        static_cast<WPARAM>(static_cast<intptr_t>(px)),
                        0,
                        SMTO_ABORTIFHUNG,
                        20,
                        &lvmRes)) {
                    if (scrollPhase == "ended") {
                        acc.pixelRemainder = 0.0;
                    }
                    return 0;
                }
            } else if (scrollPhase != "ended") {
                return 0;
            }
        } else if (rawScrollX == 0) {
            if (scrollPhase == "ended") {
                acc.pixelRemainder = 0.0;
            }
            return 0;
        }
    }

    if (isClassicDetentHWheelControlClassWin(cls)) {
        acc.wheelRemainder += rawScrollX;
        int emit = (acc.wheelRemainder / 120) * 120;
        acc.wheelRemainder -= emit;
        if (scrollPhase == "ended") {
            if (emit == 0 && std::abs(acc.wheelRemainder) >= 44) {
                emit = (acc.wheelRemainder > 0) ? 120 : -120;
            }
            acc.wheelRemainder = 0;
        }
        return emit;
    }

    if (scrollPhase == "ended") {
        acc.wheelRemainder = 0;
        acc.pixelRemainder = 0.0;
    }
    return rawScrollX;
}

bool applyInputEvents(const JsonValue& eventsVal, int& outApplied, std::string& outError) {
    if (!eventsVal.isArray()) {
        outError = "invalid_events";
        return false;
    }
    if (!syncThreadInputDesktop(false)) {
        const auto deskState = inspectWindowsInputDesktopState(true);
        if (!deskState.deskOk) {
            outError = deskState.blocker.empty() ? "secure_desktop_service_required" : deskState.blocker;
            return false;
        }
    }

    const bool stageInputActive = orbis_stage_win::StageCoordinatorWin::instance().isStageActive();
    auto displays = enumerateDisplaysCached(false, stageInputActive);
    if (displays.empty()) {
        displays = enumerateDisplaysCached(true, stageInputActive);
    }
    const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    const int vw = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    const int vh = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));

    auto toVirtualAbs = [&](double physX, double physY) -> std::pair<LONG, LONG> {
        const LONG ax = static_cast<LONG>(std::clamp(
            std::lround(((physX - vx) * 65535.0) / std::max(1, vw - 1)), 0L, 65535L));
        const LONG ay = static_cast<LONG>(std::clamp(
            std::lround(((physY - vy) * 65535.0) / std::max(1, vh - 1)), 0L, 65535L));
        return {ax, ay};
    };

    outApplied = 0;
    for (const auto& ev : eventsVal.asArray()) {
        if (!ev.isObject()) continue;
        const std::string kind = ev.find("kind") ? ev.find("kind")->asString() : "";

        if (kind == "touch") {
            const std::string action = ev.find("action") ? ev.find("action")->asString() : "";
            const auto* ptsVal = ev.find("touches");
            if (!ptsVal) ptsVal = ev.find("points");
            if (!ptsVal || !ptsVal->isArray() || ptsVal->asArray().empty()) {
                if (action == "cancel") {
                    orbis_stage_win::StageInputManagerWin::instance().releaseAllTouchContacts();
                    ++outApplied;
                    continue;
                }
                outError = "invalid_touch_points";
                return false;
            }
            std::string ptrType = ev.find("pointerType") ? ev.find("pointerType")->asString("touch") : "touch";
            if (!ev.find("pointerType")) {
                for (const auto& p : ptsVal->asArray()) {
                    if (p.isObject() && p.find("pointerType")) {
                        ptrType = p.find("pointerType")->asString("touch");
                        break;
                    }
                }
            }
            orbis_stage_win::StageRect targetArea{};
            if (const auto stageArea = orbis_stage_win::StageCoordinatorWin::instance().activePhysicalShownArea()) {
                targetArea = *stageArea;
            } else {
                const std::string did = ev.find("displayId") ? ev.find("displayId")->asString() : "";
                const DisplayInfo* disp = resolveDisplay(did, displays);
                if (!disp && !did.empty()) {
                    displays = enumerateDisplaysCached(true, stageInputActive);
                    disp = resolveDisplay(did, displays);
                }
                if (disp) {
                    targetArea = orbis_stage_win::StageRect{disp->physLeft, disp->physTop, disp->physicalWidth, disp->physicalHeight};
                }
            }
            if (!targetArea.valid()) {
                outError = "display_not_found";
                return false;
            }
            std::vector<orbis_stage_win::StageTouchContact> contacts;
            contacts.reserve(ptsVal->asArray().size());
            for (const auto& p : ptsVal->asArray()) {
                if (!p.isObject()) continue;
                orbis_stage_win::StageTouchContact c{};
                c.id = p.find("id") ? p.find("id")->asInt(0) : 0;
                c.normX = p.find("normX") ? p.find("normX")->asDouble(500.0) : 500.0;
                c.normY = p.find("normY") ? p.find("normY")->asDouble(500.0) : 500.0;
                c.pressure = p.find("pressure") ? p.find("pressure")->asDouble(0.5) : 0.5;
                c.tiltX = p.find("tiltX") ? p.find("tiltX")->asInt(0) : 0;
                c.tiltY = p.find("tiltY") ? p.find("tiltY")->asInt(0) : 0;
                contacts.push_back(c);
            }
            if (!orbis_stage_win::StageInputManagerWin::instance().injectMultiTouch(
                    action,
                    ptrType,
                    contacts,
                    targetArea,
                    outError)) {
                return false;
            }
            ++outApplied;
            continue;
        }

        if (kind == "mouse") {
            const std::string action = ev.find("action") ? ev.find("action")->asString() : "";
            std::string btn = ev.find("button") ? ev.find("button")->asString("left") : "left";
            for (char& c : btn) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

            POINT cur{};
            GetCursorPos(&cur);
            double targetPhysX = cur.x;
            double targetPhysY = cur.y;
            bool hasPositionMove = false;
            bool targetsStageDisplay = false;

            const auto* nx = ev.find("normX");
            const auto* ny = ev.find("normY");
            const auto* lxNode = ev.find("x");
            const auto* lyNode = ev.find("y");
            if (nx && ny && nx->isNumber() && ny->isNumber()) {
                const std::string did = ev.find("displayId") ? ev.find("displayId")->asString() : "";
                if (orbis_stage_win::StageCoordinatorWin::instance().isStageActive() &&
                    (did.empty() || orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualDisplayId(did))) {
                    if (const auto stageArea = orbis_stage_win::StageCoordinatorWin::instance().activePhysicalShownArea()) {
                        const double clampedX = std::clamp(nx->asDouble(), 0.0, 1000.0);
                        const double clampedY = std::clamp(ny->asDouble(), 0.0, 1000.0);
                        targetPhysX = stageArea->x + (clampedX / 1000.0) * std::max(1, stageArea->width - 1);
                        targetPhysY = stageArea->y + (clampedY / 1000.0) * std::max(1, stageArea->height - 1);
                        hasPositionMove = true;
                        targetsStageDisplay = true;
                    }
                }
                if (!hasPositionMove) {
                    const DisplayInfo* disp = resolveDisplay(did, displays);
                    if (!disp && !did.empty()) {
                        displays = enumerateDisplaysCached(true, stageInputActive);
                        disp = resolveDisplay(did, displays);
                    }
                    if (disp) {
                        const double clampedX = std::clamp(nx->asDouble(), 0.0, 1000.0);
                        const double clampedY = std::clamp(ny->asDouble(), 0.0, 1000.0);
                        targetPhysX = disp->physLeft + (clampedX / 1000.0) * std::max(1, disp->physicalWidth - 1);
                        targetPhysY = disp->physTop + (clampedY / 1000.0) * std::max(1, disp->physicalHeight - 1);
                        hasPositionMove = true;
                    }
                }
            } else if (lxNode && lyNode && lxNode->isNumber() && lyNode->isNumber()) {
                const std::string did = ev.find("displayId") ? ev.find("displayId")->asString() : "";
                const DisplayInfo* disp = resolveDisplay(did, displays);
                if (!disp && !did.empty()) {
                    displays = enumerateDisplaysCached(true, stageInputActive);
                    disp = resolveDisplay(did, displays);
                }
                if (disp) {
                    const double sf = disp->scaleFactor > 0.0 ? disp->scaleFactor : 1.0;
                    targetPhysX = disp->physLeft + (lxNode->asDouble() - disp->originX) * sf;
                    targetPhysY = disp->physTop + (lyNode->asDouble() - disp->originY) * sf;
                } else {
                    targetPhysX = lxNode->asDouble();
                    targetPhysY = lyNode->asDouble();
                }
                hasPositionMove = true;
            } else if (ev.find("deltaX") || ev.find("deltaY")) {
                double scale = 1.0;
                for (const auto& d : displays) {
                    if (cur.x >= d.physLeft && cur.x < d.physLeft + d.physicalWidth &&
                        cur.y >= d.physTop && cur.y < d.physTop + d.physicalHeight) {
                        scale = d.scaleFactor;
                        break;
                    }
                }
                const double dx = ev.find("deltaX") ? ev.find("deltaX")->asDouble() : 0.0;
                const double dy = ev.find("deltaY") ? ev.find("deltaY")->asDouble() : 0.0;
                targetPhysX = std::clamp(cur.x + dx * scale, static_cast<double>(vx), static_cast<double>(vx + vw - 1));
                targetPhysY = std::clamp(cur.y + dy * scale, static_cast<double>(vy), static_cast<double>(vy + vh - 1));
                hasPositionMove = true;
            }

            DWORD downFlag = MOUSEEVENTF_LEFTDOWN;
            DWORD upFlag = MOUSEEVENTF_LEFTUP;
            uint8_t buttonBit = kHeldMouseLeft;
            if (btn == "right") {
                downFlag = MOUSEEVENTF_RIGHTDOWN;
                upFlag = MOUSEEVENTF_RIGHTUP;
                buttonBit = kHeldMouseRight;
            } else if (btn == "middle") {
                downFlag = MOUSEEVENTF_MIDDLEDOWN;
                upFlag = MOUSEEVENTF_MIDDLEUP;
                buttonBit = kHeldMouseMiddle;
            }

            const auto [absX, absY] = toVirtualAbs(targetPhysX, targetPhysY);
            const POINT hitPt{static_cast<LONG>(std::lround(targetPhysX)), static_cast<LONG>(std::lround(targetPhysY))};
            const bool isBackground = ev.find("background") ? ev.find("background")->asBool(false) : false;
            const bool checkOcclusion = ev.find("checkOcclusion") ? ev.find("checkOcclusion")->asBool(false) : false;
            const DWORD expectedPid = ev.find("targetPid") ? static_cast<DWORD>(std::max(0, ev.find("targetPid")->asInt(0))) : 0;

            if (!isBackground && checkOcclusion && expectedPid > 0 &&
                (action == "click" || action == "double_click" || action == "down" || action == "drag")) {
                if (HWND topHit = WindowFromPoint(hitPt)) {
                    HWND topRoot = GetAncestor(topHit, GA_ROOT);
                    if (!topRoot) topRoot = topHit;
                    DWORD hitPid = 0;
                    GetWindowThreadProcessId(topRoot, &hitPid);
                    if (hitPid != 0 && hitPid != GetCurrentProcessId() && hitPid != expectedPid) {
                        wchar_t titleBuf[128]{};
                        GetWindowTextW(topRoot, titleBuf, 127);
                        const std::string blocker = wideToUtf8(titleBuf);
                        outError = blocker.empty() ? "off_target_window" : ("off_target_window:" + blocker);
                        return false;
                    }
                }
            }

            if (isBackground) {
                HWND targetHwnd = resolveWinTargetChildAtPoint(expectedPid, hitPt);
                if (!targetHwnd || !IsWindow(targetHwnd)) {
                    outError = "window_not_found";
                    return false;
                }
                if (isHwndBlockedByUipi(targetHwnd)) {
                    outError = "uipi_permission_denied";
                    return false;
                }
                gLastWinBackgroundHwnd.store(targetHwnd, std::memory_order_relaxed);
                POINT clientPt = hitPt;
                ScreenToClient(targetHwnd, &clientPt);
                const LPARAM lParam = MAKELPARAM(clientPt.x, clientPt.y);
                const UINT downMsg = (btn == "right") ? WM_RBUTTONDOWN : (btn == "middle" ? WM_MBUTTONDOWN : WM_LBUTTONDOWN);
                const UINT upMsg = (btn == "right") ? WM_RBUTTONUP : (btn == "middle" ? WM_MBUTTONUP : WM_LBUTTONUP);
                const WPARAM wBtn = (btn == "right") ? MK_RBUTTON : (btn == "middle" ? MK_MBUTTON : MK_LBUTTON);
                if (action == "click") {
                    PostMessageW(targetHwnd, downMsg, wBtn, lParam);
                    PostMessageW(targetHwnd, upMsg, 0, lParam);
                } else if (action == "double_click") {
                    PostMessageW(targetHwnd, downMsg, wBtn, lParam);
                    PostMessageW(targetHwnd, upMsg, 0, lParam);
                    PostMessageW(targetHwnd, (btn == "right") ? WM_RBUTTONDBLCLK : WM_LBUTTONDBLCLK, wBtn, lParam);
                    PostMessageW(targetHwnd, upMsg, 0, lParam);
                } else if (action == "down") {
                    PostMessageW(targetHwnd, downMsg, wBtn, lParam);
                } else if (action == "up") {
                    PostMessageW(targetHwnd, upMsg, 0, lParam);
                } else if (action == "scroll") {
                    const int sy = ev.find("scrollY") ? ev.find("scrollY")->asInt(0) : 0;
                    const int rawSx = ev.find("scrollX") ? ev.find("scrollX")->asInt(0) : 0;
                    const std::string scrollPhase = ev.find("scrollPhase") ? ev.find("scrollPhase")->asString() : "";
                    const int sx = (rawSx != 0 || !scrollPhase.empty())
                        ? resolveWinHorizontalWheelDelta(targetHwnd, rawSx, scrollPhase, true)
                        : 0;
                    const LPARAM screenLp = MAKELPARAM(hitPt.x, hitPt.y);
                    if (sy != 0) PostMessageW(targetHwnd, WM_MOUSEWHEEL, MAKEWPARAM(0, static_cast<SHORT>(sy)), screenLp);
                    if (sx != 0) PostMessageW(targetHwnd, WM_MOUSEHWHEEL, MAKEWPARAM(0, static_cast<SHORT>(sx)), screenLp);
                }
                ++outApplied;
                continue;
            }

            if (isDualUipiBlocked(&hitPt)) {
                outError = "uipi_permission_denied";
                return false;
            }
            if (action != "move" && action != "down" && action != "up" &&
                action != "click" && action != "double_click" &&
                action != "drag" && action != "scroll") {
                continue;
            }
            const auto* modNode = ev.find("modifiers");
            const bool hasExplicitMods = (modNode != nullptr);
            const auto mods = parseModifiers(modNode);
            const uint8_t priorMask = gHeldMouseButtonsMask.load();
            std::vector<INPUT> batch;
            prepareMouseModifierTransition(action, priorMask, buttonBit, hasExplicitMods, mods, batch);

            auto pushMouseAt = [&](LONG mx, LONG my, DWORD flags, DWORD mouseData = 0) {
                INPUT m{};
                m.type = INPUT_MOUSE;
                m.mi.dx = mx;
                m.mi.dy = my;
                m.mi.mouseData = mouseData;
                m.mi.dwFlags = flags;
                m.mi.dwExtraInfo = kOrbisExtraInfoTag;
                batch.push_back(m);
            };
            auto pushMouse = [&](DWORD flags, DWORD mouseData = 0) {
                pushMouseAt(absX, absY, flags, mouseData);
            };

            constexpr DWORD kAbsFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            if (action == "move") {
                pushMouse(kAbsFlags);
            } else if (action == "down") {
                if (hasPositionMove) pushMouse(kAbsFlags);
                pushMouse(downFlag);
                gHeldMouseButtonsMask.fetch_or(buttonBit);
            } else if (action == "up") {
                if (hasPositionMove) pushMouse(kAbsFlags);
                pushMouse(upFlag);
                gHeldMouseButtonsMask.fetch_and(static_cast<uint8_t>(~buttonBit));
            } else if (action == "click") {
                if (hasPositionMove) pushMouse(kAbsFlags);
                pushMouse(downFlag);
                pushMouse(upFlag);
                gHeldMouseButtonsMask.fetch_and(static_cast<uint8_t>(~buttonBit));
            } else if (action == "double_click") {
                if (hasPositionMove) pushMouse(kAbsFlags);
                pushMouse(downFlag);
                pushMouse(upFlag);
                pushMouse(downFlag);
                pushMouse(upFlag);
                gHeldMouseButtonsMask.fetch_and(static_cast<uint8_t>(~buttonBit));
            } else if (action == "drag") {
                double endPhysX = targetPhysX;
                double endPhysY = targetPhysY;
                const auto* enx = ev.find("endNormX");
                const auto* eny = ev.find("endNormY");
                const auto* elx = ev.find("endX");
                const auto* ely = ev.find("endY");
                const std::string edid = ev.find("endDisplayId")
                    ? ev.find("endDisplayId")->asString()
                    : (ev.find("displayId") ? ev.find("displayId")->asString() : "");
                const DisplayInfo* edisp = resolveDisplay(edid, displays);
                if (enx && eny && enx->isNumber() && eny->isNumber()) {
                    if (edisp) {
                        endPhysX = edisp->physLeft + (std::clamp(enx->asDouble(), 0.0, 1000.0) / 1000.0) * std::max(1, edisp->physicalWidth - 1);
                        endPhysY = edisp->physTop + (std::clamp(eny->asDouble(), 0.0, 1000.0) / 1000.0) * std::max(1, edisp->physicalHeight - 1);
                    }
                } else if (elx && ely && elx->isNumber() && ely->isNumber()) {
                    if (edisp) {
                        const double esf = edisp->scaleFactor > 0.0 ? edisp->scaleFactor : 1.0;
                        endPhysX = edisp->physLeft + (elx->asDouble() - edisp->originX) * esf;
                        endPhysY = edisp->physTop + (ely->asDouble() - edisp->originY) * esf;
                    } else {
                        endPhysX = elx->asDouble();
                        endPhysY = ely->asDouble();
                    }
                }
                const int durationMs = std::clamp(ev.find("durationMs") ? ev.find("durationMs")->asInt(160) : 160, 24, 5000);
                const int steps = std::clamp(ev.find("steps") ? ev.find("steps")->asInt(std::max(6, durationMs / 16)) : std::max(6, durationMs / 16), 4, 48);
                const int stepSleepMs = std::max(2, durationMs / steps);

                pushMouse(kAbsFlags);
                pushMouse(downFlag);
                gHeldMouseButtonsMask.fetch_or(buttonBit);
                sendInputWithDesktopRetry(batch);
                batch.clear();
                std::this_thread::sleep_for(std::chrono::milliseconds(12));

                for (int s = 1; s <= steps; ++s) {
                    const double t = static_cast<double>(s) / static_cast<double>(steps);
                    const double ix = targetPhysX + (endPhysX - targetPhysX) * t;
                    const double iy = targetPhysY + (endPhysY - targetPhysY) * t;
                    const auto [iax, iay] = toVirtualAbs(ix, iy);
                    pushMouseAt(iax, iay, kAbsFlags);
                    sendInputWithDesktopRetry(batch);
                    batch.clear();
                    if (s < steps) {
                        std::this_thread::sleep_for(std::chrono::milliseconds(stepSleepMs));
                    }
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(10));
                const auto [eax, eay] = toVirtualAbs(endPhysX, endPhysY);
                pushMouseAt(eax, eay, upFlag);
                gHeldMouseButtonsMask.fetch_and(static_cast<uint8_t>(~buttonBit));
            } else if (action == "scroll") {
                if (hasPositionMove) pushMouse(kAbsFlags);
                const int sy = ev.find("scrollY") ? ev.find("scrollY")->asInt(0) : 0;
                const int rawSx = ev.find("scrollX") ? ev.find("scrollX")->asInt(0) : 0;
                const std::string scrollPhase = ev.find("scrollPhase") ? ev.find("scrollPhase")->asString() : "";
                HWND hitChild = (rawSx != 0 || !scrollPhase.empty()) ? WindowFromPoint(hitPt) : nullptr;
                const int sx = (rawSx != 0 || !scrollPhase.empty())
                    ? resolveWinHorizontalWheelDelta(hitChild, rawSx, scrollPhase, true)
                    : 0;
                if (sy != 0) pushMouse(MOUSEEVENTF_WHEEL, static_cast<DWORD>(static_cast<int32_t>(sy)));
                if (sx != 0) pushMouse(MOUSEEVENTF_HWHEEL, static_cast<DWORD>(static_cast<int32_t>(sx)));
            } else {
                continue;
            }

            finishToBaseSystemModifiers(batch);
            bool preservePhysCursor = false;
            if (targetsStageDisplay && (action == "click" || action == "double_click")) {
                orbis_stage_win::StageCoordinatorWin::instance().noteRemoteInteraction();
                HMONITOR curMon = MonitorFromPoint(cur, MONITOR_DEFAULTTONULL);
                if (curMon && !orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualMonitor(curMon)) {
                    preservePhysCursor = true;
                }
                orbis_stage_win::StageCoordinatorWin::instance().ensureStageTargetActiveFast(hitPt);
            } else if (targetsStageDisplay && (action == "down" || action == "drag" || action == "scroll")) {
                if (action != "scroll") {
                    orbis_stage_win::StageCoordinatorWin::instance().noteRemoteInteraction();
                }
                orbis_stage_win::StageCoordinatorWin::instance().ensureStageTargetActiveFast(hitPt);
            }
            sendInputWithDesktopRetry(batch);
            if (targetsStageDisplay &&
                (action == "click" || action == "double_click") &&
                downFlag == MOUSEEVENTF_LEFTDOWN) {
                bool cursorIsIBeam = false;
                static const HCURSOR kWinIBeam = LoadCursorW(nullptr, IDC_IBEAM);
                CURSORINFO ci{};
                ci.cbSize = sizeof(ci);
                if (GetCursorInfo(&ci) && ci.hCursor == kWinIBeam) {
                    cursorIsIBeam = true;
                } else if (HWND hitWnd = WindowFromPoint(hitPt)) {
                    HCURSOR clsCur = reinterpret_cast<HCURSOR>(GetClassLongPtrW(hitWnd, GCLP_HCURSOR));
                    if (clsCur == kWinIBeam) {
                        cursorIsIBeam = true;
                    }
                }
                orbis_stage_win::StageObserverManagerWin::instance().schedulePostTapTextFocusCheck(
                    hitPt,
                    cursorIsIBeam);
            }
            if (preservePhysCursor) {
                SetCursorPos(cur.x, cur.y);
            }
            if (targetsStageDisplay) {
                orbis_stage_win::StageObserverManagerWin::instance().sampleAndEmitCursorIfChanged();
                orbis_stage_win::StageObserverManagerWin::instance().scheduleDelayedCursorSample(18);
            }
            ++outApplied;
        } else if (kind == "key") {
            const bool isBackground = ev.find("background") ? ev.find("background")->asBool(false) : false;
            const DWORD expectedPid = ev.find("targetPid") ? static_cast<DWORD>(std::max(0, ev.find("targetPid")->asInt(0))) : 0;
            if (isBackground) {
                HWND targetHwnd = gLastWinBackgroundHwnd.load(std::memory_order_relaxed);
                if (expectedPid > 0) {
                    DWORD curPid = 0;
                    if (targetHwnd && IsWindow(targetHwnd)) GetWindowThreadProcessId(targetHwnd, &curPid);
                    if (curPid != expectedPid) {
                        targetHwnd = resolveWinTargetChildAtPoint(expectedPid, POINT{-32000, -32000});
                    }
                }
                if (!targetHwnd || !IsWindow(targetHwnd)) {
                    outError = "window_not_found";
                    return false;
                }
                if (isHwndBlockedByUipi(targetHwnd)) {
                    outError = "uipi_permission_denied";
                    return false;
                }
                gLastWinBackgroundHwnd.store(targetHwnd, std::memory_order_relaxed);
                const std::string action = ev.find("action") ? ev.find("action")->asString() : "";
                if (action == "type") {
                    const bool allowSecure = ev.find("allowSecureField") ? ev.find("allowSecureField")->asBool(false) : false;
                    if (!allowSecure && isWinHwndPasswordField(targetHwnd)) {
                        outError = "secure_field_refused";
                        return false;
                    }
                    const std::wstring wide = utf8ToWide(ev.find("text") ? ev.find("text")->asString() : "");
                    for (wchar_t ch : wide) {
                        PostMessageW(targetHwnd, WM_CHAR, static_cast<WPARAM>(ch), 1);
                    }
                    if (!wide.empty()) ++outApplied;
                    continue;
                }
                const std::string key = ev.find("key") ? ev.find("key")->asString() : "";
                if (!key.empty()) {
                    if (auto mapped = mapWinVirtualKey(key)) {
                        if (action == "down" || action == "press") PostMessageW(targetHwnd, WM_KEYDOWN, mapped->vk, 1);
                        if (action == "up" || action == "press") PostMessageW(targetHwnd, WM_KEYUP, mapped->vk, (1u << 30) | (1u << 31) | 1u);
                        ++outApplied;
                    } else if (action == "press") {
                        for (wchar_t ch : utf8ToWide(key)) PostMessageW(targetHwnd, WM_CHAR, static_cast<WPARAM>(ch), 1);
                        ++outApplied;
                    }
                }
                continue;
            }
            if (orbis_stage_win::StageCoordinatorWin::instance().isStageActive()) {
                orbis_stage_win::StageCoordinatorWin::instance().noteRemoteInteraction();
                orbis_stage_win::StageCoordinatorWin::instance().ensureStageKeyboardTargetActiveFast();
                orbis_stage_win::StageInputManagerWin::instance().ensureAsciiImeClosedFast(GetForegroundWindow());
            }
            if (isDualUipiBlocked(nullptr)) {
                outError = "uipi_permission_denied";
                return false;
            }
            const std::string action = ev.find("action") ? ev.find("action")->asString() : "";
            if (action == "type") {
                const bool allowSecure = ev.find("allowSecureField") ? ev.find("allowSecureField")->asBool(false) : false;
                if (!allowSecure && isWinFocusedPasswordField()) {
                    outError = "secure_field_refused";
                    return false;
                }
                const std::string text = ev.find("text") ? ev.find("text")->asString() : "";
                if (!text.empty()) {
                    injectUnicodeText(text);
                    ++outApplied;
                }
                continue;
            }
            const std::string key = ev.find("key") ? ev.find("key")->asString() : "";
            if (key.empty()) continue;
            auto mods = parseModifiers(ev.find("modifiers"));
            if (auto mapped = mapWinVirtualKey(key)) {
                const bool hadExplicitMods = !mods.empty();
                if (mapped->needsShift) {
                    bool hasShift = false;
                    for (const auto& [vk, _] : mods) {
                        if (vk == VK_LSHIFT || vk == VK_RSHIFT || vk == VK_SHIFT) hasShift = true;
                    }
                    if (!hasShift) mods.emplace_back(VK_LSHIFT, false);
                }
                const bool selfIsMod = isWinModifierVk(mapped->vk);
                std::vector<INPUT> batch;
                if (action == "down") {
                    {
                        std::lock_guard<std::mutex> lock(gHeldKeysMu);
                        if (selfIsMod) {
                            appendUniqueVkPairs(gHeldKeyModifiers, {{mapped->vk, mapped->extended}});
                            appendUniqueVkPairs(gHeldKeyModifiers, mods);
                        } else {
                            if (!containsVkPair(gHeldNonModKeys, mapped->vk)) {
                                gHeldNonModKeys.emplace_back(mapped->vk, mapped->extended);
                            }
                            gHeldKeyChordModifiers.erase(
                                std::remove_if(
                                    gHeldKeyChordModifiers.begin(),
                                    gHeldKeyChordModifiers.end(),
                                    [&](const auto& e) { return e.first == mapped->vk; }),
                                gHeldKeyChordModifiers.end());
                            if (!mods.empty()) {
                                gHeldKeyChordModifiers.emplace_back(mapped->vk, mods);
                            }
                        }
                        reconcileSystemModifiersLocked(computeBaseSystemModifiersLocked(), batch);
                    }
                    if (!selfIsMod) {
                        appendVkInput(batch, mapped->vk, mapped->extended, false);
                    }
                    sendInputWithDesktopRetry(batch);
                } else if (action == "up") {
                    std::vector<std::pair<WORD, bool>> releasedChordMods;
                    {
                        std::lock_guard<std::mutex> lock(gHeldKeysMu);
                        if (!selfIsMod) {
                            for (const auto& e : gHeldKeyChordModifiers) {
                                if (e.first == mapped->vk) {
                                    releasedChordMods = e.second;
                                    break;
                                }
                            }
                            std::vector<std::pair<WORD, bool>> upPeak = computeBaseSystemModifiersLocked();
                            appendUniqueVkPairs(upPeak, releasedChordMods);
                            appendUniqueVkPairs(upPeak, mods);
                            reconcileSystemModifiersLocked(upPeak, batch);
                        }
                    }
                    if (!selfIsMod) {
                        appendVkInput(batch, mapped->vk, mapped->extended, true);
                    }
                    {
                        std::lock_guard<std::mutex> lock(gHeldKeysMu);
                        if (selfIsMod) {
                            gHeldKeyModifiers.erase(
                                std::remove_if(
                                    gHeldKeyModifiers.begin(),
                                    gHeldKeyModifiers.end(),
                                    [&](const auto& p) { return p.first == mapped->vk; }),
                                gHeldKeyModifiers.end());
                        } else {
                            gHeldNonModKeys.erase(
                                std::remove_if(
                                    gHeldNonModKeys.begin(),
                                    gHeldNonModKeys.end(),
                                    [&](const auto& p) { return p.first == mapped->vk; }),
                                gHeldNonModKeys.end());
                            gHeldKeyChordModifiers.erase(
                                std::remove_if(
                                    gHeldKeyChordModifiers.begin(),
                                    gHeldKeyChordModifiers.end(),
                                    [&](const auto& e) { return e.first == mapped->vk; }),
                                gHeldKeyChordModifiers.end());
                        }
                        reconcileSystemModifiersLocked(computeBaseSystemModifiersLocked(), batch);
                    }
                    sendInputWithDesktopRetry(batch);
                } else if (action == "press") {
                    const bool splitDownUp =
                        !selfIsMod && (
                            hadExplicitMods ||
                            mapped->vk == VK_ESCAPE ||
                            mapped->vk == VK_RETURN ||
                            mapped->vk == VK_TAB ||
                            (mapped->vk >= VK_F1 && mapped->vk <= VK_F24));
                    {
                        std::lock_guard<std::mutex> lock(gHeldKeysMu);
                        std::vector<std::pair<WORD, bool>> peak = computeBaseSystemModifiersLocked();
                        appendUniqueVkPairs(peak, mods);
                        if (selfIsMod) {
                            appendUniqueVkPairs(peak, {{mapped->vk, mapped->extended}});
                        }
                        reconcileSystemModifiersLocked(peak, batch);
                    }
                    if (!selfIsMod) {
                        appendVkInput(batch, mapped->vk, mapped->extended, false);
                        if (splitDownUp) {
                            sendInputWithDesktopRetry(batch);
                            batch.clear();
                            std::this_thread::sleep_for(std::chrono::milliseconds(2));
                        }
                        appendVkInput(batch, mapped->vk, mapped->extended, true);
                    }
                    finishToBaseSystemModifiers(batch);
                    sendInputWithDesktopRetry(batch);
                } else {
                    continue;
                }
                ++outApplied;
            } else if (mods.empty() && action == "press") {
                injectUnicodeText(key);
                ++outApplied;
            }
        } else if (kind == "text") {
            const bool isBackground = ev.find("background") ? ev.find("background")->asBool(false) : false;
            const DWORD expectedPid = ev.find("targetPid") ? static_cast<DWORD>(std::max(0, ev.find("targetPid")->asInt(0))) : 0;
            const bool allowSecure = ev.find("allowSecureField") ? ev.find("allowSecureField")->asBool(false) : false;
            if (isBackground) {
                HWND targetHwnd = gLastWinBackgroundHwnd.load(std::memory_order_relaxed);
                if (expectedPid > 0) {
                    DWORD curPid = 0;
                    if (targetHwnd && IsWindow(targetHwnd)) GetWindowThreadProcessId(targetHwnd, &curPid);
                    if (curPid != expectedPid) {
                        targetHwnd = resolveWinTargetChildAtPoint(expectedPid, POINT{-32000, -32000});
                    }
                }
                if (!targetHwnd || !IsWindow(targetHwnd)) {
                    outError = "window_not_found";
                    return false;
                }
                if (isHwndBlockedByUipi(targetHwnd)) {
                    outError = "uipi_permission_denied";
                    return false;
                }
                if (!allowSecure && isWinHwndPasswordField(targetHwnd)) {
                    outError = "secure_field_refused";
                    return false;
                }
                gLastWinBackgroundHwnd.store(targetHwnd, std::memory_order_relaxed);
                const std::wstring wide = utf8ToWide(ev.find("text") ? ev.find("text")->asString() : "");
                for (wchar_t ch : wide) {
                    PostMessageW(targetHwnd, WM_CHAR, static_cast<WPARAM>(ch), 1);
                }
                if (!wide.empty()) ++outApplied;
                continue;
            }
            if (orbis_stage_win::StageCoordinatorWin::instance().isStageActive()) {
                orbis_stage_win::StageCoordinatorWin::instance().noteRemoteInteraction();
                orbis_stage_win::StageCoordinatorWin::instance().ensureStageKeyboardTargetActiveFast();
            }
            if (isDualUipiBlocked(nullptr)) {
                outError = "uipi_permission_denied";
                return false;
            }
            if (!allowSecure && isWinFocusedPasswordField()) {
                outError = "secure_field_refused";
                return false;
            }
            const std::string text = ev.find("text") ? ev.find("text")->asString() : "";
            if (!text.empty()) {
                injectUnicodeText(text);
                ++outApplied;
            }
        }
    }
    return true;
}

// ── Win32 Unicode Clipboard ──

bool openClipboardWithRetry() {
    for (int i = 0; i < 6; ++i) {
        if (OpenClipboard(nullptr)) return true;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return false;
}

bool readClipboardUtf8(std::string& outText) {
    syncThreadInputDesktop();
    if (!openClipboardWithRetry()) return false;
    outText.clear();
    if (IsClipboardFormatAvailable(CF_UNICODETEXT)) {
        HANDLE hData = GetClipboardData(CF_UNICODETEXT);
        if (hData) {
            const auto* wptr = static_cast<const wchar_t*>(GlobalLock(hData));
            if (wptr) {
                outText = wideToUtf8(std::wstring(wptr));
                GlobalUnlock(hData);
            }
        }
    }
    CloseClipboard();
    return true;
}

bool writeClipboardUtf8(const std::string& text) {
    syncThreadInputDesktop();
    const std::wstring wide = utf8ToWide(text);
    if (!openClipboardWithRetry()) return false;
    if (!EmptyClipboard()) {
        CloseClipboard();
        return false;
    }
    const size_t bytes = (wide.size() + 1) * sizeof(wchar_t);
    HGLOBAL hMem = GlobalAlloc(GMEM_MOVEABLE, bytes);
    if (!hMem) {
        CloseClipboard();
        return false;
    }
    void* dst = GlobalLock(hMem);
    if (!dst) {
        GlobalFree(hMem);
        CloseClipboard();
        return false;
    }
    std::memcpy(dst, wide.c_str(), bytes);
    GlobalUnlock(hMem);
    if (!SetClipboardData(CF_UNICODETEXT, hMem)) {
        GlobalFree(hMem);
        CloseClipboard();
        return false;
    }
    CloseClipboard();
    return true;
}

enum class WinPasteTarget {
    RichApp,
    FileDialogPathEdit,
    FileDialogNeedFocus,
    LegacyConsoleText,
    ModernTerminalText,
    FileDropPreferred,
};

std::wstring queryWindowClassLower(HWND hwnd) {
    if (!hwnd) return {};
    wchar_t buf[128]{};
    const int n = GetClassNameW(hwnd, buf, 127);
    if (n <= 0) return {};
    std::wstring cls(buf, static_cast<size_t>(n));
    for (wchar_t& ch : cls) ch = static_cast<wchar_t>(std::towlower(ch));
    return cls;
}

WinPasteTarget detectWinForegroundPasteTarget() {
    syncThreadInputDesktop();
    const HWND fg = GetForegroundWindow();
    const std::wstring fgCls = queryWindowClassLower(fg);
    if (fgCls == L"consolewindowclass") {
        return WinPasteTarget::LegacyConsoleText;
    }
    if (fgCls == L"cascadia_hosting_window_class" ||
        fgCls == L"virtualconsoleclass" || fgCls == L"mintty") {
        return WinPasteTarget::ModernTerminalText;
    }
    if (fgCls == L"cabinetwclass" || fgCls == L"explorewclass" ||
        fgCls == L"progman" || fgCls == L"workerw") {
        return WinPasteTarget::FileDropPreferred;
    }
    if (fgCls == L"#32770") {
        DWORD tid = GetWindowThreadProcessId(fg, nullptr);
        GUITHREADINFO gui{};
        gui.cbSize = sizeof(GUITHREADINFO);
        if (tid != 0 && GetGUIThreadInfo(tid, &gui) && gui.hwndFocus) {
            const std::wstring focusCls = queryWindowClassLower(gui.hwndFocus);
            if (focusCls == L"edit" || focusCls == L"comboboxex32" || focusCls == L"combobox") {
                return WinPasteTarget::FileDialogPathEdit;
            }
        }
        // Standard Win32 GetOpenFileNameW / Vista+ IFileDialog hosts cmb13 (0x047c), edt1 (0x0480), or DUIViewWndClassName.
        if (GetDlgItem(fg, 0x047c) != nullptr ||
            GetDlgItem(fg, 0x0480) != nullptr ||
            FindWindowExW(fg, nullptr, L"DUIViewWndClassName", nullptr) != nullptr) {
            return WinPasteTarget::FileDialogNeedFocus;
        }
    }
    return WinPasteTarget::RichApp;
}

bool readRawFileBytesWin(const std::wstring& widePath, std::vector<uint8_t>& outBytes) {
    HANDLE hFile = CreateFileW(
        widePath.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (hFile == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER li{};
    if (!GetFileSizeEx(hFile, &li) || li.QuadPart <= 0 || li.QuadPart > 64LL * 1024 * 1024) {
        CloseHandle(hFile);
        return false;
    }
    outBytes.resize(static_cast<size_t>(li.QuadPart));
    size_t offset = 0;
    while (offset < outBytes.size()) {
        const DWORD chunk = static_cast<DWORD>(std::min<size_t>(1024 * 1024, outBytes.size() - offset));
        DWORD got = 0;
        if (!ReadFile(hFile, outBytes.data() + offset, chunk, &got, nullptr) || got == 0) {
            CloseHandle(hFile);
            return false;
        }
        offset += got;
    }
    CloseHandle(hFile);
    return true;
}

bool hasImageExtensionWin(const std::wstring& widePath, bool& outIsPng) {
    outIsPng = false;
    const size_t dot = widePath.find_last_of(L'.');
    if (dot == std::wstring::npos) return false;
    std::wstring ext = widePath.substr(dot + 1);
    for (wchar_t& ch : ext) ch = static_cast<wchar_t>(std::towlower(ch));
    outIsPng = (ext == L"png");
    return ext == L"png" || ext == L"jpg" || ext == L"jpeg" ||
           ext == L"bmp" || ext == L"gif" || ext == L"tif" ||
           ext == L"tiff" || ext == L"webp";
}

bool decodeImageForWinClipboard(
    const std::wstring& widePath,
    std::vector<uint8_t>& outPngBytes,
    std::vector<uint8_t>& outDibBytes) {
    bool isPngFile = false;
    if (!hasImageExtensionWin(widePath, isPngFile)) return false;

    Gdiplus::Bitmap bmp(widePath.c_str(), FALSE);
    if (bmp.GetLastStatus() != Gdiplus::Ok) return false;
    UINT w = bmp.GetWidth();
    UINT h = bmp.GetHeight();
    if (w == 0 || h == 0 || w > 16384 || h > 16384) return false;

    // Respect EXIF orientation tag (0x0112) so portrait phone photos never paste sideways.
    bool rotated = false;
    const UINT propBytes = bmp.GetPropertyItemSize(0x0112);
    if (propBytes >= sizeof(Gdiplus::PropertyItem)) {
        std::vector<uint8_t> propBuf(propBytes);
        auto* item = reinterpret_cast<Gdiplus::PropertyItem*>(propBuf.data());
        if (bmp.GetPropertyItem(0x0112, propBytes, item) == Gdiplus::Ok &&
            item->value && item->length >= sizeof(uint16_t)) {
            const uint16_t orient = *reinterpret_cast<const uint16_t*>(item->value);
            Gdiplus::RotateFlipType rf = Gdiplus::RotateNoneFlipNone;
            switch (orient) {
                case 2: rf = Gdiplus::RotateNoneFlipX; break;
                case 3: rf = Gdiplus::Rotate180FlipNone; break;
                case 4: rf = Gdiplus::Rotate180FlipX; break;
                case 5: rf = Gdiplus::Rotate90FlipX; break;
                case 6: rf = Gdiplus::Rotate90FlipNone; break;
                case 7: rf = Gdiplus::Rotate270FlipX; break;
                case 8: rf = Gdiplus::Rotate270FlipNone; break;
                default: break;
            }
            if (rf != Gdiplus::RotateNoneFlipNone && bmp.RotateFlip(rf) == Gdiplus::Ok) {
                rotated = true;
                w = bmp.GetWidth();
                h = bmp.GetHeight();
            }
        }
    }

    Gdiplus::Rect rect(0, 0, static_cast<INT>(w), static_cast<INT>(h));
    Gdiplus::BitmapData bd{};
    if (bmp.LockBits(&rect, Gdiplus::ImageLockModeRead, PixelFormat32bppARGB, &bd) != Gdiplus::Ok) {
        return false;
    }

    const size_t rowBytes = static_cast<size_t>(w) * 4;
    const size_t pixelBytes = rowBytes * static_cast<size_t>(h);
    outDibBytes.resize(sizeof(BITMAPINFOHEADER) + pixelBytes);
    BITMAPINFOHEADER bih{};
    bih.biSize = sizeof(BITMAPINFOHEADER);
    bih.biWidth = static_cast<LONG>(w);
    bih.biHeight = static_cast<LONG>(h); // Bottom-up DIB for maximum Win32 compatibility
    bih.biPlanes = 1;
    bih.biBitCount = 32;
    bih.biCompression = BI_RGB;
    bih.biSizeImage = static_cast<DWORD>(pixelBytes);
    std::memcpy(outDibBytes.data(), &bih, sizeof(BITMAPINFOHEADER));

    uint8_t* dibPixels = outDibBytes.data() + sizeof(BITMAPINFOHEADER);
    const auto* srcBase = static_cast<const uint8_t*>(bd.Scan0);
    for (UINT y = 0; y < h; ++y) {
        const uint8_t* srcRow = srcBase + static_cast<ptrdiff_t>(h - 1 - y) * bd.Stride;
        uint8_t* dstRow = dibPixels + static_cast<size_t>(y) * rowBytes;
        for (UINT x = 0; x < w; ++x) {
            const uint8_t b = srcRow[x * 4 + 0];
            const uint8_t g = srcRow[x * 4 + 1];
            const uint8_t r = srcRow[x * 4 + 2];
            const uint8_t a = srcRow[x * 4 + 3];
            if (a == 255) {
                dstRow[x * 4 + 0] = b;
                dstRow[x * 4 + 1] = g;
                dstRow[x * 4 + 2] = r;
                dstRow[x * 4 + 3] = 255;
            } else {
                // Composite transparent pixels over white for legacy CF_DIB consumers while "PNG" keeps full alpha.
                dstRow[x * 4 + 0] = static_cast<uint8_t>((b * a + 255 * (255 - a) + 127) / 255);
                dstRow[x * 4 + 1] = static_cast<uint8_t>((g * a + 255 * (255 - a) + 127) / 255);
                dstRow[x * 4 + 2] = static_cast<uint8_t>((r * a + 255 * (255 - a) + 127) / 255);
                dstRow[x * 4 + 3] = 255;
            }
        }
    }
    bmp.UnlockBits(&bd);

    outPngBytes.clear();
    if (isPngFile && !rotated) {
        readRawFileBytesWin(widePath, outPngBytes);
    }
    if (outPngBytes.empty()) {
        CLSID pngClsid{};
        if (findGdiplusEncoderClsid(L"image/png", pngClsid)) {
            ComPtr<IStream> stream;
            if (SUCCEEDED(CreateStreamOnHGlobal(nullptr, TRUE, stream.put())) && stream) {
                if (bmp.Save(stream.get(), &pngClsid, nullptr) == Gdiplus::Ok) {
                    HGLOBAL hg = nullptr;
                    if (SUCCEEDED(GetHGlobalFromStream(stream.get(), &hg)) && hg) {
                        STATSTG stg{};
                        if (SUCCEEDED(stream->Stat(&stg, STATFLAG_NONAME)) &&
                            stg.cbSize.QuadPart > 0 &&
                            stg.cbSize.QuadPart <= 64ULL * 1024 * 1024) {
                            const void* ptr = GlobalLock(hg);
                            if (ptr) {
                                outPngBytes.resize(static_cast<size_t>(stg.cbSize.QuadPart));
                                std::memcpy(outPngBytes.data(), ptr, outPngBytes.size());
                                GlobalUnlock(hg);
                            }
                        }
                    }
                }
            }
        }
    }
    return !outDibBytes.empty();
}

bool setClipboardGlobalBytes(UINT format, const void* data, size_t size) {
    if (!data || size == 0) return false;
    HGLOBAL hMem = GlobalAlloc(GMEM_MOVEABLE, size);
    if (!hMem) return false;
    void* dst = GlobalLock(hMem);
    if (!dst) {
        GlobalFree(hMem);
        return false;
    }
    std::memcpy(dst, data, size);
    GlobalUnlock(hMem);
    if (!SetClipboardData(format, hMem)) {
        GlobalFree(hMem);
        return false;
    }
    return true;
}

std::vector<uint8_t> buildHdropBytesWin(const std::vector<std::wstring>& widePaths) {
    if (widePaths.empty()) return {};
    size_t totalWchars = 1; // Final trailing NUL of double-NUL list
    for (const auto& p : widePaths) {
        totalWchars += p.size() + 1;
    }
    const size_t totalBytes = sizeof(DROPFILES) + totalWchars * sizeof(wchar_t);
    std::vector<uint8_t> buf(totalBytes, 0);
    auto* df = reinterpret_cast<DROPFILES*>(buf.data());
    df->pFiles = sizeof(DROPFILES);
    df->fWide = TRUE;
    auto* cursor = reinterpret_cast<wchar_t*>(buf.data() + sizeof(DROPFILES));
    for (const auto& p : widePaths) {
        std::memcpy(cursor, p.c_str(), (p.size() + 1) * sizeof(wchar_t));
        cursor += p.size() + 1;
    }
    *cursor = L'\0';
    return buf;
}

bool writeClipboardImageWin(
    const std::vector<uint8_t>& pngBytes,
    const std::vector<uint8_t>& dibBytes,
    const std::vector<std::wstring>* optionalHdropPaths = nullptr,
    const std::string* optionalUtf8Text = nullptr) {
    syncThreadInputDesktop();
    if (!openClipboardWithRetry()) return false;
    if (!EmptyClipboard()) {
        CloseClipboard();
        return false;
    }
    bool ok = false;
    if (optionalUtf8Text != nullptr) {
        const std::wstring wide = utf8ToWide(*optionalUtf8Text);
        const size_t textBytes = (wide.size() + 1) * sizeof(wchar_t);
        if (setClipboardGlobalBytes(CF_UNICODETEXT, wide.c_str(), textBytes)) {
            ok = true;
        }
    }
    if (!pngBytes.empty()) {
        const UINT pngFmt = RegisterClipboardFormatW(L"PNG");
        if (pngFmt != 0 && setClipboardGlobalBytes(pngFmt, pngBytes.data(), pngBytes.size())) {
            ok = true;
        }
    }
    if (!dibBytes.empty()) {
        if (setClipboardGlobalBytes(CF_DIB, dibBytes.data(), dibBytes.size())) {
            ok = true;
        }
    }
    if (optionalHdropPaths != nullptr && !optionalHdropPaths->empty()) {
        const auto hdropBuf = buildHdropBytesWin(*optionalHdropPaths);
        if (!hdropBuf.empty() && setClipboardGlobalBytes(CF_HDROP, hdropBuf.data(), hdropBuf.size())) {
            ok = true;
            const UINT effectFmt = RegisterClipboardFormatW(L"Preferred DropEffect");
            if (effectFmt != 0) {
                const DWORD copyEffect = DROPEFFECT_COPY;
                setClipboardGlobalBytes(effectFmt, &copyEffect, sizeof(DWORD));
            }
        }
    }
    CloseClipboard();
    return ok;
}

bool writeClipboardHdropWin(const std::vector<std::wstring>& widePaths) {
    const auto buf = buildHdropBytesWin(widePaths);
    if (buf.empty()) return false;
    syncThreadInputDesktop();

    if (!openClipboardWithRetry()) return false;
    if (!EmptyClipboard()) {
        CloseClipboard();
        return false;
    }
    const bool dropOk = setClipboardGlobalBytes(CF_HDROP, buf.data(), buf.size());
    if (dropOk) {
        const UINT effectFmt = RegisterClipboardFormatW(L"Preferred DropEffect");
        if (effectFmt != 0) {
            const DWORD copyEffect = DROPEFFECT_COPY;
            setClipboardGlobalBytes(effectFmt, &copyEffect, sizeof(DWORD));
        }
    }
    CloseClipboard();
    return dropOk;
}

std::string formatWinPathsForTextPaste(const std::vector<std::string>& utf8Paths, bool forFileDialog) {
    if (utf8Paths.size() == 1) {
        const std::string& p = utf8Paths[0];
        if (forFileDialog || p.find(' ') == std::string::npos) {
            return p;
        }
        return "\"" + p + "\"";
    }
    std::string out;
    for (size_t i = 0; i < utf8Paths.size(); ++i) {
        if (i > 0) out.push_back(' ');
        out += "\"" + utf8Paths[i] + "\"";
    }
    return out;
}

// ── Self-Test Encode Mode (--self-test-encode) ──

std::vector<uint8_t> synthesizeTestBgra(int width, int height, int variant) {
    std::vector<uint8_t> buf(static_cast<size_t>(width) * static_cast<size_t>(height) * 4);
    const int boxX = 80 + variant * 140;
    const int boxY = 60 + variant * 70;
    for (int y = 0; y < height; ++y) {
        uint8_t* row = buf.data() + static_cast<size_t>(y) * static_cast<size_t>(width) * 4;
        for (int x = 0; x < width; ++x) {
            const bool inside = (x >= boxX && x < boxX + 160 && y >= boxY && y < boxY + 120);
            row[x * 4 + 0] = inside ? 0x20 : static_cast<uint8_t>((x + variant * 37) & 0xFF);
            row[x * 4 + 1] = inside ? 0xE0 : static_cast<uint8_t>((y + variant * 19) & 0xFF);
            row[x * 4 + 2] = inside ? 0xF0 : static_cast<uint8_t>(((x ^ y) + variant * 53) & 0xFF);
            row[x * 4 + 3] = 0xFF;
        }
    }
    return buf;
}

int runSelfTestEncode() {
    constexpr int kWidth = 640;
    constexpr int kHeight = 360;
    const auto frame0Bgra = synthesizeTestBgra(kWidth, kHeight, 0);
    const auto frame1Bgra = synthesizeTestBgra(kWidth, kHeight, 1);

    MfH264Encoder encoder(kWidth, kHeight, 1200, 24);
    if (!encoder.init()) {
        std::fprintf(stderr, "Failed to initialize Media Foundation H.264 encoder\n");
        return 2;
    }

    const auto f0 = encoder.encodeBgra(frame0Bgra.data(), true);
    const auto f1 = encoder.encodeBgra(frame1Bgra.data(), false);
    const auto f2 = encoder.encodeBgra(frame0Bgra.data(), true);
    encoder.shutdown();

    if (!f0 || !f1 || !f2) {
        std::fprintf(stderr, "Media Foundation encodeBgra failed\n");
        return 3;
    }

    auto hasType = [](const std::vector<uint8_t>& types, uint8_t t) {
        return std::find(types.begin(), types.end(), t) != types.end();
    };
    if (!f0->keyframe || !hasType(f0->nalTypes, 7) || !hasType(f0->nalTypes, 8) || !hasType(f0->nalTypes, 5)) {
        std::fprintf(stderr, "Frame 0 missing SPS/PPS/IDR NALUs\n");
        return 4;
    }
    if (f1->keyframe || !hasType(f1->nalTypes, 1)) {
        std::fprintf(stderr, "Frame 1 expected delta P-frame (non-keyframe)\n");
        return 5;
    }
    if (!f2->keyframe || !hasType(f2->nalTypes, 7) || !hasType(f2->nalTypes, 8) || !hasType(f2->nalTypes, 5)) {
        std::fprintf(stderr, "Frame 2 forced IDR missing SPS/PPS/IDR NALUs\n");
        return 6;
    }

    const EncodedH264Frame* frames[3] = {&(*f0), &(*f1), &(*f2)};
    JsonValue::Array summaries;
    for (int idx = 0; idx < 3; ++idx) {
        const auto* fr = frames[idx];
        const auto orbd = buildOrbdFrame(
            kCodecH264,
            fr->keyframe,
            kWidth,
            kHeight,
            100,
            static_cast<uint32_t>(idx),
            static_cast<uint32_t>(1000 + idx * 41),
            fr->data.data(),
            fr->data.size());
        const auto orh = buildOrhPacket(kPacketKindMedia, orbd.data(), orbd.size());
        if (orbd.empty() || orh.size() != 8 + 20 + fr->data.size() ||
            orh[0] != 0x4F || orh[1] != 0x52 || orh[2] != 0x48 || orh[3] != kPacketKindMedia ||
            orh[8] != 0x4F || orh[9] != 0x52 || orh[10] != 0x42 || orh[11] != 0x44 ||
            orh[12] != kCodecH264 || orh[13] != (fr->keyframe ? 1 : 0) ||
            orh[28] != 0x00 || orh[29] != 0x00 || orh[30] != 0x00 || orh[31] != 0x01) {
            std::fprintf(stderr, "ORH/ORBD/Annex-B packet header check failed on frame %d\n", idx);
            return 7;
        }

        JsonValue::Array nalArr;
        for (uint8_t nt : fr->nalTypes) nalArr.emplace_back(static_cast<int>(nt));
        JsonValue::Object item;
        item["seq"] = idx;
        item["keyframe"] = fr->keyframe;
        item["annexBBytes"] = fr->data.size();
        item["orbdBytes"] = orbd.size();
        item["orhBytes"] = orh.size();
        item["nalTypes"] = JsonValue(std::move(nalArr));
        summaries.emplace_back(std::move(item));
    }

    // Verify 20ms stereo IMA ADPCM + ORBA + ORH framing
    std::vector<int16_t> testPcm(640 * 2, 0);
    for (int i = 0; i < 640; ++i) {
        const double t = static_cast<double>(i) / 32000.0;
        testPcm[static_cast<size_t>(i * 2)] = static_cast<int16_t>(std::lround(std::sin(2.0 * 3.141592653589793 * 440.0 * t) * 14000.0));
        testPcm[static_cast<size_t>(i * 2 + 1)] = static_cast<int16_t>(std::lround(std::sin(2.0 * 3.141592653589793 * 660.0 * t) * 12000.0));
    }
    ImaAdpcmStereoEncoder adpcm;
    const auto adpcmPayload = adpcm.encodeStereo(testPcm.data(), 640);
    const auto orba = buildOrbaPacket(kAudioCodecImaAdpcm, 2, 32000, 640, 7, 2048, adpcmPayload.data(), adpcmPayload.size());
    const auto orhAudio = buildOrhPacket(kPacketKindAudio, orba.data(), orba.size());
    if (adpcmPayload.size() != 8 + 640 || orba.size() != 16 + 8 + 640 || orhAudio.size() != 8 + orba.size()) {
        std::fprintf(stderr, "ORBA/ORH audio packet self-test failed\n");
        return 8;
    }

    JsonValue::Object report;
    report["ok"] = true;
    report["platform"] = "win32";
    report["codec"] = "h264";
    report["audioOrbaBytes"] = orba.size();
    report["width"] = kWidth;
    report["height"] = kHeight;
    report["frames"] = JsonValue(std::move(summaries));
    const std::string text = serializeJson(JsonValue(std::move(report)));
    std::printf("%s\n", text.c_str());
    return 0;
}

// ── Windows Cursor Composite, Window Manager, MSAA Accessibility & Skydive Overlay ──

std::string formatHex64(uint64_t val) {
    char buf[24]{};
    std::snprintf(buf, sizeof(buf), "%016llx", static_cast<unsigned long long>(val));
    return std::string(buf);
}

void compositeWin32CursorIntoBgra(
    std::vector<uint8_t>& bgra,
    int dstW,
    int dstH,
    int srcPhysX,
    int srcPhysY,
    int srcPhysW,
    int srcPhysH) {
    if (bgra.size() < static_cast<size_t>(dstW) * static_cast<size_t>(dstH) * 4 ||
        srcPhysW <= 0 || srcPhysH <= 0 || dstW <= 0 || dstH <= 0) {
        return;
    }
    CURSORINFO ci{};
    ci.cbSize = sizeof(ci);
    if (!GetCursorInfo(&ci) || (ci.flags & CURSOR_SHOWING) == 0 || !ci.hCursor) {
        return;
    }
    ICONINFO ii{};
    int hotX = 0;
    int hotY = 0;
    if (GetIconInfo(ci.hCursor, &ii)) {
        hotX = static_cast<int>(ii.xHotspot);
        hotY = static_cast<int>(ii.yHotspot);
        if (ii.hbmMask) DeleteObject(ii.hbmMask);
        if (ii.hbmColor) DeleteObject(ii.hbmColor);
    }
    const double scaleX = static_cast<double>(dstW) / static_cast<double>(srcPhysW);
    const double scaleY = static_cast<double>(dstH) / static_cast<double>(srcPhysH);
    const int drawX = static_cast<int>(std::lround((ci.ptScreenPos.x - hotX - srcPhysX) * scaleX));
    const int drawY = static_cast<int>(std::lround((ci.ptScreenPos.y - hotY - srcPhysY) * scaleY));
    const int curW = std::max(12, static_cast<int>(std::lround(GetSystemMetrics(SM_CXCURSOR) * scaleX)));
    const int curH = std::max(12, static_cast<int>(std::lround(GetSystemMetrics(SM_CYCURSOR) * scaleY)));
    if (drawX + curW < 0 || drawY + curH < 0 || drawX >= dstW || drawY >= dstH) {
        return;
    }

    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return;
    HDC memDc = CreateCompatibleDC(screenDc);
    if (!memDc) {
        ReleaseDC(nullptr, screenDc);
        return;
    }
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = dstW;
    bmi.bmiHeader.biHeight = -dstH;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HBITMAP dib = CreateDIBSection(memDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (dib && bits) {
        std::memcpy(bits, bgra.data(), bgra.size());
        HGDIOBJ old = SelectObject(memDc, dib);
        DrawIconEx(memDc, drawX, drawY, ci.hCursor, curW, curH, 0, nullptr, DI_NORMAL);
        std::memcpy(bgra.data(), bits, bgra.size());
        for (size_t i = 3; i < bgra.size(); i += 4) bgra[i] = 0xFF;
        SelectObject(memDc, old);
    }
    if (dib) DeleteObject(dib);
    DeleteDC(memDc);
    ReleaseDC(nullptr, screenDc);
}

bool isWinWindowCloaked(HWND hwnd) {
    using FnDwmGetWindowAttribute = HRESULT(WINAPI*)(HWND, DWORD, PVOID, DWORD);
    static const FnDwmGetWindowAttribute sDwmGetAttr = []() -> FnDwmGetWindowAttribute {
        HMODULE mod = LoadLibraryW(L"dwmapi.dll");
        return mod ? reinterpret_cast<FnDwmGetWindowAttribute>(GetProcAddress(mod, "DwmGetWindowAttribute")) : nullptr;
    }();
    if (!sDwmGetAttr) return false;
    DWORD cloaked = 0;
    constexpr DWORD kDwmwaCloaked = 14;
    if (SUCCEEDED(sDwmGetAttr(hwnd, kDwmwaCloaked, &cloaked, sizeof(cloaked)))) {
        return cloaked != 0;
    }
    return false;
}

std::string toLowerAscii(std::string s) {
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

struct WinWindowRecord {
    HWND hwnd = nullptr;
    std::string windowId;
    DWORD pid = 0;
    std::string appName;
    std::string exePath;
    std::string title;
    std::string displayId;
    int logicalX = 0;
    int logicalY = 0;
    int logicalW = 0;
    int logicalH = 0;
    bool isFocused = false;
    bool isMinimized = false;

    JsonValue toJson() const {
        JsonValue::Object b;
        b["x"] = logicalX;
        b["y"] = logicalY;
        b["width"] = logicalW;
        b["height"] = logicalH;

        JsonValue::Object obj;
        obj["windowId"] = windowId;
        obj["pid"] = static_cast<int64_t>(pid);
        obj["appName"] = appName;
        if (!exePath.empty()) obj["exePath"] = exePath;
        obj["title"] = title;
        if (!displayId.empty()) obj["displayId"] = displayId;
        obj["bounds"] = JsonValue(std::move(b));
        obj["isFocused"] = isFocused;
        obj["isMinimized"] = isMinimized;
        return JsonValue(std::move(obj));
    }
};

std::vector<WinWindowRecord> enumerateWinWindows(bool includeMinimized) {
    syncThreadInputDesktop();
    const auto displays = enumerateDisplaysCached(false);
    const HWND fg = GetForegroundWindow();
    const DWORD selfPid = GetCurrentProcessId();

    struct EnumCtx {
        const std::vector<DisplayInfo>* displays;
        HWND fg;
        DWORD selfPid;
        bool includeMinimized;
        std::vector<WinWindowRecord> out;
    } ctx{&displays, fg, selfPid, includeMinimized, {}};

    EnumWindows(
        [](HWND hwnd, LPARAM lParam) -> BOOL {
            auto& c = *reinterpret_cast<EnumCtx*>(lParam);
            if (c.out.size() >= 128) return FALSE;
            if (!IsWindowVisible(hwnd)) return TRUE;
            if (isWinWindowCloaked(hwnd)) return TRUE;
            const LONG exStyle = GetWindowLongW(hwnd, GWL_EXSTYLE);
            if ((exStyle & WS_EX_TOOLWINDOW) != 0 && (exStyle & WS_EX_APPWINDOW) == 0) return TRUE;
            if (GetWindow(hwnd, GW_OWNER) != nullptr && (exStyle & WS_EX_APPWINDOW) == 0) return TRUE;

            DWORD pid = 0;
            GetWindowThreadProcessId(hwnd, &pid);
            if (pid == 0 || pid == c.selfPid) return TRUE;

            const bool iconic = IsIconic(hwnd) != FALSE;
            if (iconic && !c.includeMinimized) return TRUE;

            RECT rc{};
            if (!GetWindowRect(hwnd, &rc)) return TRUE;
            const int pw = rc.right - rc.left;
            const int ph = rc.bottom - rc.top;
            if (!iconic && (pw < 32 || ph < 24)) return TRUE;

            wchar_t titleBuf[512]{};
            const int tLen = GetWindowTextW(hwnd, titleBuf, 511);
            std::string title = tLen > 0 ? wideToUtf8(std::wstring(titleBuf, tLen)) : "";

            std::string exePath;
            std::string appName;
            HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            if (hProc) {
                wchar_t pathBuf[1024]{};
                DWORD pathLen = 1023;
                if (QueryFullProcessImageNameW(hProc, 0, pathBuf, &pathLen) && pathLen > 0) {
                    exePath = wideToUtf8(std::wstring(pathBuf, pathLen));
                    const size_t slash = exePath.find_last_of("\\/");
                    appName = (slash != std::string::npos) ? exePath.substr(slash + 1) : exePath;
                }
                CloseHandle(hProc);
            }
            if (title.empty() && appName.empty()) return TRUE;

            const DisplayInfo* disp = nullptr;
            const int cx = (rc.left + rc.right) / 2;
            const int cy = (rc.top + rc.bottom) / 2;
            for (const auto& d : *c.displays) {
                if (cx >= d.physLeft && cx < d.physLeft + d.physicalWidth &&
                    cy >= d.physTop && cy < d.physTop + d.physicalHeight) {
                    disp = &d;
                    break;
                }
            }
            if (!disp && !c.displays->empty()) disp = &(*c.displays)[0];

            WinWindowRecord rec;
            rec.hwnd = hwnd;
            rec.windowId = std::to_string(reinterpret_cast<uintptr_t>(hwnd));
            rec.pid = pid;
            rec.appName = appName;
            rec.exePath = exePath;
            rec.title = title;
            rec.isFocused = (hwnd == c.fg);
            rec.isMinimized = iconic;
            if (disp && disp->scaleFactor > 0.0) {
                rec.displayId = disp->id;
                rec.logicalX = disp->originX + static_cast<int>(std::lround((rc.left - disp->physLeft) / disp->scaleFactor));
                rec.logicalY = disp->originY + static_cast<int>(std::lround((rc.top - disp->physTop) / disp->scaleFactor));
                rec.logicalW = std::max(1, static_cast<int>(std::lround(pw / disp->scaleFactor)));
                rec.logicalH = std::max(1, static_cast<int>(std::lround(ph / disp->scaleFactor)));
            } else {
                rec.logicalX = rc.left;
                rec.logicalY = rc.top;
                rec.logicalW = std::max(1, pw);
                rec.logicalH = std::max(1, ph);
            }
            c.out.push_back(std::move(rec));
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ctx));

    return ctx.out;
}

const WinWindowRecord* matchWinWindow(const JsonValue& params, const std::vector<WinWindowRecord>& windows) {
    std::string reqId;
    if (const auto* wid = params.find("windowId")) {
        reqId = wid->isString() ? wid->asString() : (wid->isNumber() ? std::to_string(static_cast<uint64_t>(wid->asDouble())) : "");
    }
    const int reqPid = params.find("pid") ? params.find("pid")->asInt(0) : 0;
    const std::string reqApp = params.find("appName") ? toLowerAscii(params.find("appName")->asString()) : "";
    const std::string reqTitle = params.find("title") ? toLowerAscii(params.find("title")->asString()) : "";

    if (!reqId.empty()) {
        for (const auto& w : windows) {
            if (w.windowId == reqId) return &w;
        }
    }
    if (reqPid > 0) {
        for (const auto& w : windows) {
            if (static_cast<int>(w.pid) != reqPid) continue;
            if (!reqTitle.empty() && toLowerAscii(w.title).find(reqTitle) == std::string::npos &&
                toLowerAscii(w.appName).find(reqTitle) == std::string::npos) {
                continue;
            }
            return &w;
        }
    }
    if (!reqApp.empty() || !reqTitle.empty()) {
        for (const auto& w : windows) {
            if (!reqApp.empty() && toLowerAscii(w.appName).find(reqApp) == std::string::npos &&
                toLowerAscii(w.exePath).find(reqApp) == std::string::npos) {
                continue;
            }
            if (!reqTitle.empty() && toLowerAscii(w.title).find(reqTitle) == std::string::npos &&
                toLowerAscii(w.appName).find(reqTitle) == std::string::npos) {
                continue;
            }
            return &w;
        }
    }
    return nullptr;
}

bool dynamicShellExecuteOpen(const std::wstring& target) {
    using FnShellExecuteW = HINSTANCE(WINAPI*)(HWND, LPCWSTR, LPCWSTR, LPCWSTR, LPCWSTR, INT);
    static const FnShellExecuteW sShellExec = []() -> FnShellExecuteW {
        HMODULE mod = LoadLibraryW(L"shell32.dll");
        return mod ? reinterpret_cast<FnShellExecuteW>(GetProcAddress(mod, "ShellExecuteW")) : nullptr;
    }();
    if (!sShellExec) return false;
    const auto res = reinterpret_cast<INT_PTR>(sShellExec(nullptr, L"open", target.c_str(), nullptr, nullptr, SW_SHOWNORMAL));
    return res > 32;
}

// nnDesk win_user_process.rs pattern: When the session worker runs as LocalSystem + TokenUIAccess=1,
// user-requested URLs/apps must ALWAYS launch under the active interactive user's Medium-IL token
// with TokenUIAccess explicitly cleared to 0 (never spawning browsers or editors as NT AUTHORITY\SYSTEM).
bool openInteractiveUserPrimaryToken(HANDLE& outPrimaryToken) {
    outPrimaryToken = nullptr;
    DWORD sessionId = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &sessionId) || sessionId == 0) {
        sessionId = WTSGetActiveConsoleSessionId();
    }
    HANDLE hBaseToken = nullptr;
    if (sessionId != 0 && sessionId != 0xFFFFFFFFu) {
        WTSQueryUserToken(sessionId, &hBaseToken);
    }
    if (!hBaseToken) {
        HWND shellWnd = GetShellWindow();
        DWORD shellPid = 0;
        if (shellWnd && GetWindowThreadProcessId(shellWnd, &shellPid) && shellPid != 0) {
            HANDLE hShellProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, shellPid);
            if (hShellProc) {
                OpenProcessToken(hShellProc, TOKEN_DUPLICATE | TOKEN_QUERY, &hBaseToken);
                CloseHandle(hShellProc);
            }
        }
    }
    if (!hBaseToken) return false;

    HANDLE hPrimary = nullptr;
    const BOOL dupOk = DuplicateTokenEx(
        hBaseToken,
        TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID,
        nullptr,
        SecurityImpersonation,
        TokenPrimary,
        &hPrimary);
    CloseHandle(hBaseToken);
    if (!dupOk || !hPrimary) return false;

    DWORD uiZero = 0;
    SetTokenInformation(hPrimary, TokenUIAccess, &uiZero, sizeof(uiZero));
    outPrimaryToken = hPrimary;
    return true;
}

bool launchTargetAsInteractiveUser(const std::wstring& target, bool isUrl) {
    if (target.empty()) return false;
    if (getSelfPrivilege().integrityRid < SECURITY_MANDATORY_SYSTEM_RID) {
        return dynamicShellExecuteOpen(target);
    }

    // Reject control characters or embedded double-quotes before constructing command lines.
    for (wchar_t ch : target) {
        if (ch < 0x20 || ch == L'"') return false;
    }

    HANDLE hUserPrimary = nullptr;
    if (!openInteractiveUserPrimaryToken(hUserPrimary) || !hUserPrimary) {
        return false;
    }

    using FnCreateEnv = BOOL(WINAPI*)(LPVOID*, HANDLE, BOOL);
    using FnDestroyEnv = BOOL(WINAPI*)(LPVOID);
    using FnGetProfileDir = BOOL(WINAPI*)(HANDLE, LPWSTR, LPDWORD);
    static HMODULE sUserEnv = LoadLibraryW(L"userenv.dll");
    static auto sCreateEnv = sUserEnv ? reinterpret_cast<FnCreateEnv>(GetProcAddress(sUserEnv, "CreateEnvironmentBlock")) : nullptr;
    static auto sDestroyEnv = sUserEnv ? reinterpret_cast<FnDestroyEnv>(GetProcAddress(sUserEnv, "DestroyEnvironmentBlock")) : nullptr;
    static auto sGetProfileDir = sUserEnv ? reinterpret_cast<FnGetProfileDir>(GetProcAddress(sUserEnv, "GetUserProfileDirectoryW")) : nullptr;

    LPVOID envBlock = nullptr;
    if (sCreateEnv) sCreateEnv(&envBlock, hUserPrimary, FALSE);

    wchar_t profileDir[MAX_PATH]{};
    DWORD profileLen = MAX_PATH;
    const wchar_t* workDir = nullptr;
    if (sGetProfileDir && sGetProfileDir(hUserPrimary, profileDir, &profileLen) && profileDir[0] != L'\0') {
        workDir = profileDir;
    }

    wchar_t sysDir[MAX_PATH]{};
    GetSystemDirectoryW(sysDir, MAX_PATH);
    wchar_t winDir[MAX_PATH]{};
    GetWindowsDirectoryW(winDir, MAX_PATH);

    std::wstring appPath;
    std::wstring cmdLine;
    DWORD extraFlags = 0;
    if (isUrl) {
        for (wchar_t ch : target) {
            if (ch == L' ' || ch == L'\t') {
                if (envBlock && sDestroyEnv) sDestroyEnv(envBlock);
                CloseHandle(hUserPrimary);
                return false;
            }
        }
        appPath = std::wstring(sysDir) + L"\\rundll32.exe";
        cmdLine = L"\"" + appPath + L"\" url.dll,FileProtocolHandler " + target;
    } else {
        const DWORD attrs = GetFileAttributesW(target.c_str());
        bool isDirectStandaloneExe = false;
        if (attrs != INVALID_FILE_ATTRIBUTES &&
            (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 &&
            (attrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0 &&
            target.size() >= 5) {
            const std::wstring ext = target.substr(target.size() - 4);
            if (_wcsicmp(ext.c_str(), L".exe") == 0) {
                std::wstring lowerT = target;
                for (wchar_t& wc : lowerT) wc = static_cast<wchar_t>(std::towlower(wc));
                // Avoid System32 MSIX stub launch failures (mspaint/calc/notepad) under CreateProcessAsUserW;
                // run them via interactive ShellExecute (`start "" "<target>"`) just like .lnk & WindowsApps aliases.
                if (lowerT.find(L"\\windowsapps\\") == std::wstring::npos &&
                    lowerT.find(L"\\mspaint.exe") == std::wstring::npos &&
                    lowerT.find(L"\\calc.exe") == std::wstring::npos) {
                    isDirectStandaloneExe = true;
                }
            }
        }

        if (isDirectStandaloneExe) {
            appPath = target;
            cmdLine = L"\"" + target + L"\"";
        } else {
            for (wchar_t ch : target) {
                if (ch == L'&' || ch == L'|' || ch == L'<' || ch == L'>' || ch == L'^' || ch == L'%') {
                    if (envBlock && sDestroyEnv) sDestroyEnv(envBlock);
                    CloseHandle(hUserPrimary);
                    return false;
                }
            }
            appPath = std::wstring(sysDir) + L"\\cmd.exe";
            cmdLine = L"\"" + appPath + L"\" /d /s /c \"start \"\" \"" + target + L"\"\"";
            extraFlags = CREATE_NO_WINDOW;
        }
    }

    wchar_t desktopName[] = L"winsta0\\default";
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.lpDesktop = desktopName;
    PROCESS_INFORMATION pi{};
    const DWORD flags = (envBlock ? CREATE_UNICODE_ENVIRONMENT : 0) | extraFlags;
    const BOOL ok = CreateProcessAsUserW(
        hUserPrimary,
        appPath.empty() ? nullptr : appPath.c_str(),
        cmdLine.data(),
        nullptr,
        nullptr,
        FALSE,
        flags,
        envBlock,
        workDir,
        &si,
        &pi);
    if (pi.hThread) CloseHandle(pi.hThread);
    if (pi.hProcess) CloseHandle(pi.hProcess);
    if (envBlock && sDestroyEnv) sDestroyEnv(envBlock);
    CloseHandle(hUserPrimary);
    return ok != FALSE;
}

bool handleWinWindowsCommand(const JsonValue& params, JsonValue& outResult, std::string& outError) {
    const std::string action = toLowerAscii(params.find("action") ? params.find("action")->asString("list") : "list");
    if (action == "list") {
        const bool incMin = params.find("includeMinimized") ? params.find("includeMinimized")->asBool(false) : false;
        const auto wins = enumerateWinWindows(incMin);
        JsonValue::Array arr;
        for (const auto& w : wins) arr.push_back(w.toJson());
        JsonValue::Object res;
        res["windows"] = JsonValue(std::move(arr));
        outResult = JsonValue(std::move(res));
        return true;
    }
    if (action == "open_url") {
        const std::string url = params.find("url") ? params.find("url")->asString() : "";
        const std::string lower = toLowerAscii(url);
        if (lower.rfind("http://", 0) != 0 && lower.rfind("https://", 0) != 0) {
            outError = "invalid_http_url";
            return false;
        }
        if (!launchTargetAsInteractiveUser(utf8ToWide(url), true)) {
            outError = "open_url_failed";
            return false;
        }
        JsonValue::Object res;
        res["ok"] = true;
        res["action"] = "open_url";
        res["url"] = url;
        outResult = JsonValue(std::move(res));
        return true;
    }
    if (action == "launch_app") {
        const std::string app = params.find("app") ? params.find("app")->asString() : "";
        if (app.empty()) {
            outError = "invalid_app_target";
            return false;
        }
        if (!launchTargetAsInteractiveUser(utf8ToWide(app), false)) {
            outError = "launch_app_failed";
            return false;
        }
        JsonValue::Object res;
        res["ok"] = true;
        res["action"] = "launch_app";
        res["app"] = app;
        outResult = JsonValue(std::move(res));
        return true;
    }

    const auto wins = enumerateWinWindows(true);
    const WinWindowRecord* target = matchWinWindow(params, wins);
    if (!target || !target->hwnd) {
        outError = "window_not_found";
        return false;
    }
    if (isHwndBlockedByUipi(target->hwnd)) {
        outError = "uipi_permission_denied";
        return false;
    }

    if (action == "activate" || action == "restore") {
        if (IsIconic(target->hwnd)) {
            ShowWindow(target->hwnd, SW_RESTORE);
        }
        if (GetForegroundWindow() != target->hwnd) {
            // Unlock Win32 foreground lock token safely via a no-op synthetic keyup (never AttachThreadInput onto WinUI 3 XAML threads!)
            INPUT unlock{};
            unlock.type = INPUT_KEYBOARD;
            unlock.ki.wVk = 0;
            unlock.ki.dwFlags = KEYEVENTF_KEYUP;
            unlock.ki.dwExtraInfo = kOrbisExtraInfoTag;
            SendInput(1, &unlock, sizeof(INPUT));
            BringWindowToTop(target->hwnd);
            SetForegroundWindow(target->hwnd);
        }
        WinWindowRecord refreshed = *target;
        refreshed.isFocused = true;
        refreshed.isMinimized = false;
        JsonValue::Object res;
        res["ok"] = true;
        res["action"] = action;
        res["window"] = refreshed.toJson();
        outResult = JsonValue(std::move(res));
        return true;
    }
    if (action == "minimize") {
        ShowWindow(target->hwnd, SW_MINIMIZE);
        JsonValue::Object res;
        res["ok"] = true;
        res["action"] = "minimize";
        res["window"] = target->toJson();
        outResult = JsonValue(std::move(res));
        return true;
    }
    if (action == "close") {
        PostMessageW(target->hwnd, WM_CLOSE, 0, 0);
        JsonValue::Object res;
        res["ok"] = true;
        res["action"] = "close";
        res["window"] = target->toJson();
        outResult = JsonValue(std::move(res));
        return true;
    }
    if (action == "move_resize") {
        const auto* b = params.find("bounds");
        if (!b || !b->isObject()) {
            outError = "invalid_bounds";
            return false;
        }
        const auto displays = enumerateDisplaysCached(false);
        const DisplayInfo* disp = resolveDisplay(target->displayId, displays);
        const double sf = (disp && disp->scaleFactor > 0.0) ? disp->scaleFactor : 1.0;
        const int lx = b->find("x") ? b->find("x")->asInt(target->logicalX) : target->logicalX;
        const int ly = b->find("y") ? b->find("y")->asInt(target->logicalY) : target->logicalY;
        const int lw = std::max(64, b->find("width") ? b->find("width")->asInt(target->logicalW) : target->logicalW);
        const int lh = std::max(48, b->find("height") ? b->find("height")->asInt(target->logicalH) : target->logicalH);
        const int px = disp ? (disp->physLeft + static_cast<int>(std::lround((lx - disp->originX) * sf))) : lx;
        const int py = disp ? (disp->physTop + static_cast<int>(std::lround((ly - disp->originY) * sf))) : ly;
        const int pw = std::max(64, static_cast<int>(std::lround(lw * sf)));
        const int ph = std::max(48, static_cast<int>(std::lround(lh * sf)));
        if (!SetWindowPos(target->hwnd, nullptr, px, py, pw, ph, SWP_NOZORDER | SWP_NOACTIVATE)) {
            outError = "window_action_failed";
            return false;
        }
        WinWindowRecord updated = *target;
        updated.logicalX = lx;
        updated.logicalY = ly;
        updated.logicalW = lw;
        updated.logicalH = lh;
        JsonValue::Object applied;
        applied["x"] = lx;
        applied["y"] = ly;
        applied["width"] = lw;
        applied["height"] = lh;
        JsonValue::Object res;
        res["ok"] = true;
        res["action"] = "move_resize";
        res["window"] = updated.toJson();
        res["appliedBounds"] = JsonValue(std::move(applied));
        outResult = JsonValue(std::move(res));
        return true;
    }
    outError = "unsupported_window_action";
    return false;
}

std::string bstrToUtf8AndFree(BSTR b) {
    if (!b) return "";
    const UINT len = SysStringLen(b);
    std::string out = len > 0 ? wideToUtf8(std::wstring(b, len)) : "";
    SysFreeString(b);
    return out;
}

std::string accRoleToName(LONG roleId) {
    switch (roleId) {
        case ROLE_SYSTEM_WINDOW: return "Window";
        case ROLE_SYSTEM_DIALOG: return "Dialog";
        case ROLE_SYSTEM_PUSHBUTTON: return "Button";
        case ROLE_SYSTEM_CHECKBUTTON: return "CheckBox";
        case ROLE_SYSTEM_RADIOBUTTON: return "RadioButton";
        case ROLE_SYSTEM_COMBOBOX: return "ComboBox";
        case ROLE_SYSTEM_TEXT: return "TextField";
        case ROLE_SYSTEM_STATICTEXT: return "StaticText";
        case ROLE_SYSTEM_LINK: return "Link";
        case ROLE_SYSTEM_MENUITEM: return "MenuItem";
        case ROLE_SYSTEM_MENUBAR: return "MenuBar";
        case ROLE_SYSTEM_MENUPOPUP: return "MenuPopup";
        case ROLE_SYSTEM_PAGETAB: return "Tab";
        case ROLE_SYSTEM_PAGETABLIST: return "TabList";
        case ROLE_SYSTEM_LIST: return "List";
        case ROLE_SYSTEM_LISTITEM: return "ListItem";
        case ROLE_SYSTEM_OUTLINE: return "Tree";
        case ROLE_SYSTEM_OUTLINEITEM: return "TreeItem";
        case ROLE_SYSTEM_TOOLBAR: return "ToolBar";
        case ROLE_SYSTEM_SLIDER: return "Slider";
        case ROLE_SYSTEM_DOCUMENT: return "Document";
        case ROLE_SYSTEM_PANE: return "Pane";
        case ROLE_SYSTEM_GROUPING: return "Group";
        default: return "Control(" + std::to_string(roleId) + ")";
    }
}

struct AccNodeResolved {
    ComPtr<IAccessible> acc;
    VARIANT childVar{};
    std::string role;
    std::string title;
    bool isSecure = false;
    ~AccNodeResolved() { VariantClear(&childVar); }
};

void readAccNodeProps(
    IAccessible* acc,
    const VARIANT& childId,
    std::string& outRole,
    std::string& outTitle,
    std::string& outVal,
    std::string& outAction,
    bool& outEnabled,
    bool& outFocused,
    bool& outInvisible,
    bool& outSecure,
    RECT& outPhysRect,
    bool& outHasRect) {
    VARIANT vRole{};
    VariantInit(&vRole);
    if (SUCCEEDED(acc->get_accRole(childId, &vRole))) {
        if (vRole.vt == VT_I4) outRole = accRoleToName(vRole.lVal);
        else if (vRole.vt == VT_BSTR && vRole.bstrVal) outRole = wideToUtf8(std::wstring(vRole.bstrVal, SysStringLen(vRole.bstrVal)));
    }
    VariantClear(&vRole);
    if (outRole.empty()) outRole = "Control";

    BSTR bName = nullptr;
    if (SUCCEEDED(acc->get_accName(childId, &bName)) && bName) {
        outTitle = bstrToUtf8AndFree(bName);
    }

    VARIANT vState{};
    VariantInit(&vState);
    LONG stateBits = 0;
    if (SUCCEEDED(acc->get_accState(childId, &vState)) && vState.vt == VT_I4) {
        stateBits = vState.lVal;
    }
    VariantClear(&vState);
    outEnabled = (stateBits & STATE_SYSTEM_UNAVAILABLE) == 0;
    outFocused = (stateBits & STATE_SYSTEM_FOCUSED) != 0;
    outInvisible = (stateBits & STATE_SYSTEM_INVISIBLE) != 0;
    outSecure = (stateBits & STATE_SYSTEM_PROTECTED) != 0;

    if (outSecure) {
        outVal = "[REDACTED_SECURE]";
    } else {
        BSTR bVal = nullptr;
        if (SUCCEEDED(acc->get_accValue(childId, &bVal)) && bVal) {
            outVal = bstrToUtf8AndFree(bVal);
            if (outVal.size() > 240) outVal = outVal.substr(0, 240) + "...";
        }
    }

    BSTR bAct = nullptr;
    if (SUCCEEDED(acc->get_accDefaultAction(childId, &bAct)) && bAct) {
        outAction = bstrToUtf8AndFree(bAct);
    }

    LONG px = 0, py = 0, pw = 0, ph = 0;
    if (SUCCEEDED(acc->accLocation(&px, &py, &pw, &ph, childId)) && pw > 0 && ph > 0) {
        outPhysRect = RECT{px, py, px + pw, py + ph};
        outHasRect = true;
    } else {
        outHasRect = false;
    }
}

std::vector<HWND> enumerateVisibleChildHwnds(HWND rootHwnd, size_t maxChildren = 32) {
    struct ChildCtx {
        size_t maxCount;
        std::vector<HWND> out;
    } ctx{maxChildren, {}};
    if (!rootHwnd) return ctx.out;
    EnumChildWindows(
        rootHwnd,
        [](HWND child, LPARAM lParam) -> BOOL {
            auto& c = *reinterpret_cast<ChildCtx*>(lParam);
            if (c.out.size() >= c.maxCount) return FALSE;
            if (!IsWindowVisible(child)) return TRUE;
            RECT rc{};
            if (!GetWindowRect(child, &rc) || (rc.right - rc.left) < 4 || (rc.bottom - rc.top) < 4) {
                return TRUE;
            }
            c.out.push_back(child);
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&ctx));
    return ctx.out;
}

bool resolveAccNodeByPath(HWND targetHwnd, IAccessible* rootAcc, const std::string& path, AccNodeResolved& outNode) {
    const auto& api = getOleAccApi();
    if (!api.fromWindow || !api.children || path.empty()) return false;

    ComPtr<IAccessible> startRoot;
    std::string subPath = path;
    if (path[0] == 'c') {
        const size_t dot = path.find('.');
        const std::string idxTok = path.substr(1, dot == std::string::npos ? std::string::npos : (dot - 1));
        if (idxTok.empty()) return false;
        const int childIdx = std::atoi(idxTok.c_str());
        const auto children = enumerateVisibleChildHwnds(targetHwnd, 48);
        if (childIdx < 0 || static_cast<size_t>(childIdx) >= children.size()) return false;
        if (FAILED(api.fromWindow(children[static_cast<size_t>(childIdx)], static_cast<DWORD>(OBJID_CLIENT), IID_IAccessible, reinterpret_cast<void**>(startRoot.put()))) || !startRoot) {
            return false;
        }
        if (dot == std::string::npos) {
            outNode.acc = std::move(startRoot);
            VariantInit(&outNode.childVar);
            outNode.childVar.vt = VT_I4;
            outNode.childVar.lVal = CHILDID_SELF;
            std::string val, act;
            bool en = true, foc = false, inv = false, hasR = false;
            RECT rc{};
            readAccNodeProps(outNode.acc.get(), outNode.childVar, outNode.role, outNode.title, val, act, en, foc, inv, outNode.isSecure, rc, hasR);
            return true;
        }
        subPath = path.substr(dot + 1);
    } else {
        if (!rootAcc) return false;
        rootAcc->AddRef();
        startRoot.attach(rootAcc);
    }

    std::vector<int> indices;
    size_t pos = 0;
    while (pos < subPath.size()) {
        const size_t dot = subPath.find('.', pos);
        const std::string tok = subPath.substr(pos, dot == std::string::npos ? std::string::npos : (dot - pos));
        if (tok.empty()) return false;
        indices.push_back(std::atoi(tok.c_str()));
        if (dot == std::string::npos) break;
        pos = dot + 1;
    }
    if (indices.empty()) return false;

    ComPtr<IAccessible> cur = std::move(startRoot);

    for (size_t depth = 0; depth < indices.size(); ++depth) {
        LONG count = 0;
        if (FAILED(cur->get_accChildCount(&count)) || count <= 0) return false;
        const LONG fetchCount = std::min<LONG>(count, 96);
        const int idx = indices[depth];
        if (idx < 0 || idx >= fetchCount) return false;

        std::vector<VARIANT> vars(static_cast<size_t>(fetchCount));
        for (auto& v : vars) VariantInit(&v);
        LONG obtained = 0;
        const HRESULT hr = api.children(cur.get(), 0, fetchCount, vars.data(), &obtained);
        if (FAILED(hr) || idx >= obtained) {
            for (auto& v : vars) VariantClear(&v);
            return false;
        }

        const bool isLeaf = (depth + 1 == indices.size());
        VARIANT picked = vars[static_cast<size_t>(idx)];
        vars[static_cast<size_t>(idx)].vt = VT_EMPTY;
        for (auto& v : vars) VariantClear(&v);

        if (picked.vt == VT_DISPATCH && picked.pdispVal) {
            ComPtr<IAccessible> childAcc;
            const HRESULT qhr = picked.pdispVal->QueryInterface(IID_IAccessible, reinterpret_cast<void**>(childAcc.put()));
            VariantClear(&picked);
            if (FAILED(qhr) || !childAcc) return false;
            cur = std::move(childAcc);
            if (isLeaf) {
                outNode.acc = std::move(cur);
                VariantInit(&outNode.childVar);
                outNode.childVar.vt = VT_I4;
                outNode.childVar.lVal = CHILDID_SELF;
            }
        } else if (picked.vt == VT_I4 && isLeaf) {
            outNode.acc = std::move(cur);
            outNode.childVar = picked;
        } else {
            VariantClear(&picked);
            return false;
        }
    }

    if (!outNode.acc) return false;
    std::string val, act;
    bool en = true, foc = false, inv = false, hasR = false;
    RECT rc{};
    readAccNodeProps(outNode.acc.get(), outNode.childVar, outNode.role, outNode.title, val, act, en, foc, inv, outNode.isSecure, rc, hasR);
    return true;
}

bool handleWinInspectCommand(const JsonValue& params, JsonValue& outResult, std::string& outError) {
    const auto& api = getOleAccApi();
    if (!api.fromWindow || !api.children) {
        outError = "accessibility_unavailable";
        return false;
    }
    const std::string action = toLowerAscii(params.find("action") ? params.find("action")->asString("tree") : "tree");
    const auto wins = enumerateWinWindows(true);
    const bool hasSel = params.find("windowId") || params.find("pid") || params.find("appName") || params.find("title");
    const WinWindowRecord* target = hasSel ? matchWinWindow(params, wins) : nullptr;
    if (!target && !hasSel) {
        for (const auto& w : wins) {
            if (w.isFocused) { target = &w; break; }
        }
        if (!target && !wins.empty()) target = &wins[0];
    }
    if (!target || !target->hwnd) {
        outError = "window_not_found";
        return false;
    }
    if (action != "tree" && isHwndBlockedByUipi(target->hwnd)) {
        outError = "uipi_permission_denied";
        return false;
    }

    ComPtr<IAccessible> rootAcc;
    if (FAILED(api.fromWindow(target->hwnd, static_cast<DWORD>(OBJID_WINDOW), IID_IAccessible, reinterpret_cast<void**>(rootAcc.put()))) || !rootAcc) {
        outError = isHwndBlockedByUipi(target->hwnd) ? "uipi_permission_denied" : "inspect_unavailable";
        return false;
    }

    const auto displays = enumerateDisplaysCached(false);
    const DisplayInfo* disp = resolveDisplay(target->displayId, displays);
    const double sf = (disp && disp->scaleFactor > 0.0) ? disp->scaleFactor : 1.0;

    if (action == "tree") {
        const int maxDepth = std::clamp(params.find("maxDepth") ? params.find("maxDepth")->asInt(8) : 8, 1, 16);
        const int maxNodes = std::clamp(params.find("maxNodes") ? params.find("maxNodes")->asInt(120) : 120, 1, 250);
        const std::string query = params.find("query") ? toLowerAscii(params.find("query")->asString()) : "";

        JsonValue::Array nodes;
        bool truncated = false;

        auto physToLogicalBounds = [&](const RECT& rc) -> JsonValue {
            JsonValue::Object b;
            if (disp) {
                b["x"] = disp->originX + static_cast<int>(std::lround((rc.left - disp->physLeft) / sf));
                b["y"] = disp->originY + static_cast<int>(std::lround((rc.top - disp->physTop) / sf));
                b["width"] = std::max(1, static_cast<int>(std::lround((rc.right - rc.left) / sf)));
                b["height"] = std::max(1, static_cast<int>(std::lround((rc.bottom - rc.top) / sf)));
            } else {
                b["x"] = static_cast<int>(rc.left);
                b["y"] = static_cast<int>(rc.top);
                b["width"] = std::max(1, static_cast<int>(rc.right - rc.left));
                b["height"] = std::max(1, static_cast<int>(rc.bottom - rc.top));
            }
            return JsonValue(std::move(b));
        };

        std::vector<std::string> seenKeys;
        auto emitIfMatches = [&](IAccessible* acc, const VARIANT& cid, const std::string& path, int depth) -> bool {
            std::string role, title, val, defAct;
            bool enabled = true, focused = false, invisible = false, secure = false, hasRect = false;
            RECT rc{};
            readAccNodeProps(acc, cid, role, title, val, defAct, enabled, focused, invisible, secure, rc, hasRect);
            if (invisible) return false;
            const bool isInteractiveRole =
                role == "TextField" || role == "Document" || role == "Button" || role == "ComboBox" || role == "Tab";
            const bool meaningful = !title.empty() || !val.empty() || !defAct.empty() || focused || secure || (isInteractiveRole && hasRect);
            const bool qMatch = query.empty() ||
                toLowerAscii(role).find(query) != std::string::npos ||
                toLowerAscii(title).find(query) != std::string::npos ||
                toLowerAscii(val).find(query) != std::string::npos;
            if (!path.empty() && meaningful && qMatch) {
                std::string dedupKey = role + "|" + title + "|" +
                    (hasRect ? (std::to_string(rc.left) + "," + std::to_string(rc.top) + "," + std::to_string(rc.right) + "," + std::to_string(rc.bottom)) : path);
                if (std::find(seenKeys.begin(), seenKeys.end(), dedupKey) == seenKeys.end()) {
                    seenKeys.push_back(std::move(dedupKey));
                    JsonValue::Object nd;
                    nd["path"] = path;
                    nd["depth"] = depth;
                    nd["role"] = role;
                    nd["title"] = title;
                    nd["enabled"] = enabled;
                    nd["focused"] = focused;
                    if (!val.empty()) nd["value"] = val;
                    if (secure) nd["isSecure"] = true;
                    if (!defAct.empty()) {
                        JsonValue::Array acts;
                        acts.emplace_back(defAct);
                        nd["actions"] = JsonValue(std::move(acts));
                    }
                    if (hasRect) nd["bounds"] = physToLogicalBounds(rc);
                    nodes.emplace_back(std::move(nd));
                }
            }
            return true;
        };

        std::function<void(IAccessible*, const std::string&, int)> walk = [&](IAccessible* acc, const std::string& path, int depth) {
            if (static_cast<int>(nodes.size()) >= maxNodes) {
                truncated = true;
                return;
            }
            VARIANT selfVar{};
            selfVar.vt = VT_I4;
            selfVar.lVal = CHILDID_SELF;
            if (!emitIfMatches(acc, selfVar, path, depth)) return;
            if (depth >= maxDepth) return;

            LONG count = 0;
            if (FAILED(acc->get_accChildCount(&count)) || count <= 0) return;
            const LONG fetchCount = std::min<LONG>(count, 96);
            std::vector<VARIANT> vars(static_cast<size_t>(fetchCount));
            for (auto& v : vars) VariantInit(&v);
            LONG obtained = 0;
            if (SUCCEEDED(api.children(acc, 0, fetchCount, vars.data(), &obtained))) {
                for (LONG i = 0; i < obtained; ++i) {
                    if (static_cast<int>(nodes.size()) >= maxNodes) {
                        truncated = true;
                        break;
                    }
                    const std::string childPath = path.empty() ? std::to_string(i) : (path + "." + std::to_string(i));
                    if (vars[static_cast<size_t>(i)].vt == VT_DISPATCH && vars[static_cast<size_t>(i)].pdispVal) {
                        ComPtr<IAccessible> childAcc;
                        if (SUCCEEDED(vars[static_cast<size_t>(i)].pdispVal->QueryInterface(IID_IAccessible, reinterpret_cast<void**>(childAcc.put()))) && childAcc) {
                            walk(childAcc.get(), childPath, depth + 1);
                        }
                    } else if (vars[static_cast<size_t>(i)].vt == VT_I4) {
                        emitIfMatches(acc, vars[static_cast<size_t>(i)], childPath, depth + 1);
                    }
                }
            }
            for (auto& v : vars) VariantClear(&v);
        };

        walk(rootAcc.get(), "", 0);
        // Also walk visible child HWNDs (WinUI 3 DesktopWindowXamlSource, RichEditD2DPT, Chromium RenderWidget)
        const auto childHwnds = enumerateVisibleChildHwnds(target->hwnd, 32);
        for (size_t ci = 0; ci < childHwnds.size() && static_cast<int>(nodes.size()) < maxNodes; ++ci) {
            ComPtr<IAccessible> childRoot;
            if (SUCCEEDED(api.fromWindow(childHwnds[ci], static_cast<DWORD>(OBJID_CLIENT), IID_IAccessible, reinterpret_cast<void**>(childRoot.put()))) && childRoot) {
                walk(childRoot.get(), "c" + std::to_string(ci), 1);
            }
        }
        JsonValue::Object res;
        res["window"] = target->toJson();
        res["dialogScoped"] = false;
        res["truncated"] = truncated;
        res["nodes"] = JsonValue(std::move(nodes));
        outResult = JsonValue(std::move(res));
        return true;
    }

    const std::string path = params.find("elementPath") ? params.find("elementPath")->asString() : "";
    AccNodeResolved resolved;
    if (!resolveAccNodeByPath(target->hwnd, rootAcc.get(), path, resolved)) {
        outError = "element_not_found";
        return false;
    }
    const std::string expRole = params.find("expectedRole") ? params.find("expectedRole")->asString() : "";
    const std::string expTitle = params.find("expectedTitle") ? params.find("expectedTitle")->asString() : "";
    if (!expRole.empty() && expRole != resolved.role) {
        outError = "element_stale_mismatch";
        return false;
    }
    if (!expTitle.empty() && expTitle != resolved.title) {
        outError = "element_stale_mismatch";
        return false;
    }

    if (action == "press") {
        if (FAILED(resolved.acc->accDoDefaultAction(resolved.childVar))) {
            outError = "element_action_failed";
            return false;
        }
    } else if (action == "focus") {
        if (FAILED(resolved.acc->accSelect(SELFLAG_TAKEFOCUS, resolved.childVar))) {
            outError = "element_action_failed";
            return false;
        }
    } else if (action == "set_value") {
        if (resolved.isSecure) {
            outError = "secure_field_refused";
            return false;
        }
        const std::wstring wval = utf8ToWide(params.find("value") ? params.find("value")->asString() : "");
        BSTR bval = SysAllocStringLen(wval.data(), static_cast<UINT>(wval.size()));
        const HRESULT hr = resolved.acc->put_accValue(resolved.childVar, bval);
        if (bval) SysFreeString(bval);
        if (FAILED(hr)) {
            outError = "element_action_failed";
            return false;
        }
    } else {
        outError = "unsupported_inspect_action";
        return false;
    }

    JsonValue::Object res;
    res["ok"] = true;
    res["action"] = action;
    res["path"] = path;
    res["role"] = resolved.role;
    res["title"] = resolved.title;
    outResult = JsonValue(std::move(res));
    return true;
}

JsonValue::Array collectWinVisibleTextBlocks(const DisplayInfo& disp, int srcPhysX, int srcPhysY, int srcPhysW, int srcPhysH) {
    JsonValue::Array blocks;
    const auto& api = getOleAccApi();
    if (!api.fromWindow || !api.children) return blocks;
    const auto wins = enumerateWinWindows(false);
    const RECT clip{srcPhysX, srcPhysY, srcPhysX + srcPhysW, srcPhysY + srcPhysH};
    const double sf = disp.scaleFactor > 0.0 ? disp.scaleFactor : 1.0;

    for (const auto& w : wins) {
        if (blocks.size() >= 160) break;
        ComPtr<IAccessible> rootAcc;
        if (FAILED(api.fromWindow(w.hwnd, static_cast<DWORD>(OBJID_WINDOW), IID_IAccessible, reinterpret_cast<void**>(rootAcc.put()))) || !rootAcc) {
            continue;
        }
        std::function<void(IAccessible*, int)> collect = [&](IAccessible* acc, int depth) {
            if (blocks.size() >= 160 || depth > 7) return;
            auto tryAdd = [&](const VARIANT& cid) {
                std::string role, title, val, act;
                bool en = true, foc = false, inv = false, sec = false, hasR = false;
                RECT rc{};
                readAccNodeProps(acc, cid, role, title, val, act, en, foc, inv, sec, rc, hasR);
                if (inv || !hasR) return;
                RECT inter{};
                if (!IntersectRect(&inter, &rc, &clip)) return;
                const std::string text = !title.empty() ? title : (!sec ? val : "");
                if (text.empty()) return;
                const double lx = (rc.left - disp.physLeft) / sf;
                const double ly = (rc.top - disp.physTop) / sf;
                const double lw = std::max(1.0, (rc.right - rc.left) / sf);
                const double lh = std::max(1.0, (rc.bottom - rc.top) / sf);
                const double normX = std::clamp(((lx + lw * 0.5) / std::max(1, disp.width)) * 1000.0, 0.0, 1000.0);
                const double normY = std::clamp(((ly + lh * 0.5) / std::max(1, disp.height)) * 1000.0, 0.0, 1000.0);
                JsonValue::Object b;
                b["x"] = static_cast<int>(std::lround(lx));
                b["y"] = static_cast<int>(std::lround(ly));
                b["width"] = static_cast<int>(std::lround(lw));
                b["height"] = static_cast<int>(std::lround(lh));
                JsonValue::Object item;
                item["text"] = text;
                item["confidence"] = 0.99;
                item["normX"] = std::round(normX * 10.0) / 10.0;
                item["normY"] = std::round(normY * 10.0) / 10.0;
                item["bounds"] = JsonValue(std::move(b));
                blocks.emplace_back(std::move(item));
            };

            VARIANT selfVar{};
            selfVar.vt = VT_I4;
            selfVar.lVal = CHILDID_SELF;
            tryAdd(selfVar);

            LONG count = 0;
            if (FAILED(acc->get_accChildCount(&count)) || count <= 0) return;
            const LONG fetchCount = std::min<LONG>(count, 64);
            std::vector<VARIANT> vars(static_cast<size_t>(fetchCount));
            for (auto& v : vars) VariantInit(&v);
            LONG obtained = 0;
            if (SUCCEEDED(api.children(acc, 0, fetchCount, vars.data(), &obtained))) {
                for (LONG i = 0; i < obtained && blocks.size() < 160; ++i) {
                    if (vars[static_cast<size_t>(i)].vt == VT_DISPATCH && vars[static_cast<size_t>(i)].pdispVal) {
                        ComPtr<IAccessible> childAcc;
                        if (SUCCEEDED(vars[static_cast<size_t>(i)].pdispVal->QueryInterface(IID_IAccessible, reinterpret_cast<void**>(childAcc.put()))) && childAcc) {
                            collect(childAcc.get(), depth + 1);
                        }
                    } else if (vars[static_cast<size_t>(i)].vt == VT_I4) {
                        tryAdd(vars[static_cast<size_t>(i)]);
                    }
                }
            }
            for (auto& v : vars) VariantClear(&v);
        };
        collect(rootAcc.get(), 0);
    }
    return blocks;
}

class WinOverlayAnnotationController {
public:
    ~WinOverlayAnnotationController() { stop(); }

    JsonValue update(const DisplayInfo& disp, const JsonValue::Array& rawShapes, bool clear, int ttlMs) {
        if (clear || rawShapes.empty()) {
            clearAll();
            JsonValue::Object res;
            res["ok"] = true;
            res["displayId"] = disp.id;
            res["shapesCount"] = 0;
            res["cleared"] = true;
            res["ttlMs"] = 0;
            res["captureExcluded"] = true;
            return JsonValue(std::move(res));
        }

        const int clampedTtl = std::clamp(ttlMs, 250, 30000);
        const double sf = disp.scaleFactor > 0.0 ? disp.scaleFactor : 1.0;
        std::vector<Shape> shapes;
        for (size_t i = 0; i < rawShapes.size() && i < 24; ++i) {
            const auto& it = rawShapes[i];
            if (!it.isObject()) continue;
            Shape s;
            s.kind = toLowerAscii(it.find("kind") ? it.find("kind")->asString("circle") : "circle");
            s.x = static_cast<float>((it.find("x") ? it.find("x")->asDouble(0.0) : 0.0) * sf);
            s.y = static_cast<float>((it.find("y") ? it.find("y")->asDouble(0.0) : 0.0) * sf);
            s.w = static_cast<float>((it.find("width") ? it.find("width")->asDouble(80.0) : 80.0) * sf);
            s.h = static_cast<float>((it.find("height") ? it.find("height")->asDouble(40.0) : 40.0) * sf);
            s.r = static_cast<float>((it.find("radius") ? it.find("radius")->asDouble(28.0) : 28.0) * sf);
            const auto* toXNode = it.find("toX") ? it.find("toX") : it.find("endX");
            const auto* toYNode = it.find("toY") ? it.find("toY") : it.find("endY");
            s.toX = static_cast<float>((toXNode ? toXNode->asDouble(0.0) : 0.0) * sf);
            s.toY = static_cast<float>((toYNode ? toYNode->asDouble(0.0) : 0.0) * sf);
            s.color = parseColor(it.find("color") ? it.find("color")->asString("blue") : "blue");
            s.label = utf8ToWide(it.find("label") ? it.find("label")->asString() : "");
            if (s.label.size() > 120) s.label.resize(120);
            shapes.push_back(std::move(s));
        }

        ensureThreadStarted();
        {
            std::lock_guard<std::mutex> lock(mu_);
            pendingLeft_ = disp.physLeft;
            pendingTop_ = disp.physTop;
            pendingW_ = disp.physicalWidth;
            pendingH_ = disp.physicalHeight;
            pendingTtlMs_ = clampedTtl;
            pendingClear_ = false;
            pendingShapes_ = shapes;
        }
        if (hwnd_) PostMessageW(hwnd_, WM_APP + 1, 0, 0);

        JsonValue::Object res;
        res["ok"] = true;
        res["displayId"] = disp.id;
        res["shapesCount"] = static_cast<int>(shapes.size());
        res["cleared"] = false;
        res["ttlMs"] = clampedTtl;
        res["captureExcluded"] = true;
        return JsonValue(std::move(res));
    }

    void clearAll() {
        std::lock_guard<std::mutex> lock(mu_);
        pendingClear_ = true;
        pendingShapes_.clear();
        if (hwnd_) PostMessageW(hwnd_, WM_APP + 1, 0, 0);
    }

    void stop() {
        HWND h = nullptr;
        {
            std::lock_guard<std::mutex> lock(mu_);
            h = hwnd_;
            hwnd_ = nullptr;
        }
        if (h) PostMessageW(h, WM_CLOSE, 0, 0);
        if (thread_.joinable()) thread_.join();
        started_ = false;
    }

private:
    struct Shape {
        std::string kind;
        float x = 0, y = 0, w = 80, h = 40, r = 28, toX = 0, toY = 0;
        Gdiplus::Color color{255, 53, 115, 245};
        std::wstring label;
    };

    std::mutex mu_;
    std::condition_variable readyCv_;
    std::thread thread_;
    bool started_ = false;
    HWND hwnd_ = nullptr;
    int pendingLeft_ = 0, pendingTop_ = 0, pendingW_ = 0, pendingH_ = 0, pendingTtlMs_ = 4000;
    bool pendingClear_ = false;
    std::vector<Shape> pendingShapes_;

    static Gdiplus::Color parseColor(const std::string& raw) {
        const std::string c = toLowerAscii(raw);
        if (c == "red") return Gdiplus::Color(255, 239, 68, 68);
        if (c == "green") return Gdiplus::Color(255, 34, 197, 94);
        if (c == "amber" || c == "yellow" || c == "orange") return Gdiplus::Color(255, 245, 158, 11);
        if (c == "purple" || c == "violet") return Gdiplus::Color(255, 139, 92, 246);
        if (c == "white") return Gdiplus::Color(255, 250, 250, 250);
        return Gdiplus::Color(255, 53, 115, 245);
    }

    void ensureThreadStarted() {
        std::unique_lock<std::mutex> lock(mu_);
        if (started_) return;
        started_ = true;
        thread_ = std::thread([this]() { runLoop(); });
        readyCv_.wait_for(lock, std::chrono::milliseconds(1500), [&]() { return hwnd_ != nullptr; });
    }

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        if (msg == WM_NCCREATE) {
            const auto* cs = reinterpret_cast<const CREATESTRUCTW*>(lp);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
            return TRUE;
        }
        auto* self = reinterpret_cast<WinOverlayAnnotationController*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (msg == WM_APP + 1 && self) {
            self->applyPendingOnGuiThread(hwnd);
            return 0;
        }
        if (msg == WM_TIMER && wp == 1) {
            KillTimer(hwnd, 1);
            ShowWindow(hwnd, SW_HIDE);
            return 0;
        }
        if (msg == WM_DESTROY) {
            PostQuitMessage(0);
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    void runLoop() {
        syncThreadInputDesktop(true);
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = &WinOverlayAnnotationController::wndProc;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpszClassName = L"OrbisSkydiveOverlayWnd";
        RegisterClassExW(&wc);

        HWND h = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            wc.lpszClassName,
            L"",
            WS_POPUP,
            0, 0, 16, 16,
            nullptr, nullptr, wc.hInstance, this);
        if (h) {
            constexpr DWORD kWdaExcludeFromCapture = 0x00000011;
            SetWindowDisplayAffinity(h, kWdaExcludeFromCapture);
        }
        {
            std::lock_guard<std::mutex> lock(mu_);
            hwnd_ = h;
        }
        readyCv_.notify_all();
        if (!h) return;

        MSG msg{};
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    void applyPendingOnGuiThread(HWND hwnd) {
        int left = 0, top = 0, w = 0, h = 0, ttl = 4000;
        bool clear = false;
        std::vector<Shape> shapes;
        {
            std::lock_guard<std::mutex> lock(mu_);
            left = pendingLeft_;
            top = pendingTop_;
            w = pendingW_;
            h = pendingH_;
            ttl = pendingTtlMs_;
            clear = pendingClear_;
            shapes = pendingShapes_;
        }
        KillTimer(hwnd, 1);
        if (clear || shapes.empty() || w <= 0 || h <= 0) {
            ShowWindow(hwnd, SW_HIDE);
            return;
        }

        HDC screenDc = GetDC(nullptr);
        if (!screenDc) return;
        HDC memDc = CreateCompatibleDC(screenDc);
        BITMAPINFO bmi{};
        bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = -h;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;
        void* bits = nullptr;
        HBITMAP dib = CreateDIBSection(memDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
        if (dib && bits) {
            std::memset(bits, 0, static_cast<size_t>(w) * static_cast<size_t>(h) * 4);
            HGDIOBJ old = SelectObject(memDc, dib);
            {
                Gdiplus::Graphics g(memDc);
                g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
                g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
                Gdiplus::Font font(L"Segoe UI", 11.0f, Gdiplus::FontStyleBold, Gdiplus::UnitPoint);
                Gdiplus::SolidBrush whiteText(Gdiplus::Color(255, 255, 255, 255));
                Gdiplus::Pen whiteOutline(Gdiplus::Color(230, 255, 255, 255), 5.0f);
                whiteOutline.SetLineCap(Gdiplus::LineCapRound, Gdiplus::LineCapRound, Gdiplus::DashCapRound);

                for (const auto& s : shapes) {
                    Gdiplus::Pen pen(s.color, 3.0f);
                    pen.SetLineCap(Gdiplus::LineCapRound, Gdiplus::LineCapRound, Gdiplus::DashCapRound);
                    Gdiplus::SolidBrush fill(Gdiplus::Color(38, s.color.GetR(), s.color.GetG(), s.color.GetB()));
                    Gdiplus::SolidBrush solid(s.color);
                    float bx = s.x;
                    float by = s.y;

                    if (s.kind == "circle") {
                        const float r = std::max(8.0f, s.r);
                        g.FillEllipse(&fill, s.x - r, s.y - r, r * 2.0f, r * 2.0f);
                        g.DrawEllipse(&whiteOutline, s.x - r, s.y - r, r * 2.0f, r * 2.0f);
                        g.DrawEllipse(&pen, s.x - r, s.y - r, r * 2.0f, r * 2.0f);
                        g.FillEllipse(&solid, s.x - 4.0f, s.y - 4.0f, 8.0f, 8.0f);
                        bx = s.x + r + 8.0f;
                        by = s.y - 14.0f;
                    } else if (s.kind == "box") {
                        const float rw = std::max(8.0f, s.w);
                        const float rh = std::max(8.0f, s.h);
                        g.FillRectangle(&fill, s.x, s.y, rw, rh);
                        g.DrawRectangle(&whiteOutline, s.x, s.y, rw, rh);
                        g.DrawRectangle(&pen, s.x, s.y, rw, rh);
                        bx = s.x;
                        by = std::max(4.0f, s.y - 30.0f);
                    } else if (s.kind == "arrow") {
                        const float ang = std::atan2(s.toY - s.y, s.toX - s.x);
                        const float hl = 16.0f;
                        const float ha = 0.5235988f;
                        const Gdiplus::PointF p1(s.toX - hl * std::cos(ang - ha), s.toY - hl * std::sin(ang - ha));
                        const Gdiplus::PointF p2(s.toX - hl * std::cos(ang + ha), s.toY - hl * std::sin(ang + ha));
                        g.DrawLine(&whiteOutline, s.x, s.y, s.toX, s.toY);
                        g.DrawLine(&whiteOutline, p1.X, p1.Y, s.toX, s.toY);
                        g.DrawLine(&whiteOutline, p2.X, p2.Y, s.toX, s.toY);
                        g.DrawLine(&pen, s.x, s.y, s.toX, s.toY);
                        g.DrawLine(&pen, p1.X, p1.Y, s.toX, s.toY);
                        g.DrawLine(&pen, p2.X, p2.Y, s.toX, s.toY);
                        bx = s.x + 8.0f;
                        by = std::max(4.0f, s.y - 28.0f);
                    }

                    if (!s.label.empty()) {
                        Gdiplus::RectF layout(0, 0, 600, 80);
                        Gdiplus::RectF measured;
                        g.MeasureString(s.label.c_str(), -1, &font, layout, &measured);
                        const float pw = measured.Width + 16.0f;
                        const float ph = measured.Height + 8.0f;
                        const float cx = std::clamp(bx, 4.0f, std::max(4.0f, w - pw - 4.0f));
                        const float cy = std::clamp(by, 4.0f, std::max(4.0f, h - ph - 4.0f));
                        Gdiplus::SolidBrush pillBg(Gdiplus::Color(240, s.color.GetR(), s.color.GetG(), s.color.GetB()));
                        g.FillRectangle(&pillBg, cx, cy, pw, ph);
                        g.DrawString(s.label.c_str(), -1, &font, Gdiplus::PointF(cx + 8.0f, cy + 4.0f), &whiteText);
                    }
                }
            }

            POINT ptDst{left, top};
            SIZE szWnd{w, h};
            POINT ptSrc{0, 0};
            BLENDFUNCTION bf{};
            bf.BlendOp = AC_SRC_OVER;
            bf.SourceConstantAlpha = 255;
            bf.AlphaFormat = AC_SRC_ALPHA;
            SetWindowPos(hwnd, HWND_TOPMOST, left, top, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
            UpdateLayeredWindow(hwnd, screenDc, &ptDst, &szWnd, memDc, &ptSrc, 0, &bf, ULW_ALPHA);
            SetTimer(hwnd, 1, static_cast<UINT>(ttl), nullptr);
            SelectObject(memDc, old);
        }
        if (dib) DeleteObject(dib);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
    }
};

// ── Dedicated Asynchronous Input Worker (Move Coalescing, Non-Blocking Stdin) ──

bool isCoalesceableAbsoluteMoveBatch(const JsonValue& eventsVal, std::string& outDisplayId) {
    if (!eventsVal.isArray()) return false;
    const auto& arr = eventsVal.asArray();
    if (arr.size() != 1 || !arr[0].isObject()) return false;
    const auto& ev = arr[0];
    const std::string kind = ev.find("kind") ? ev.find("kind")->asString() : "";
    const std::string action = ev.find("action") ? ev.find("action")->asString() : "";
    if (kind == "touch" && action == "move") {
        outDisplayId = "touch:" + (ev.find("displayId") ? ev.find("displayId")->asString() : "");
        return true;
    }
    if (kind != "mouse" || action != "move") return false;
    const auto* nx = ev.find("normX");
    const auto* ny = ev.find("normY");
    if (!nx || !ny || !nx->isNumber() || !ny->isNumber()) return false;
    outDisplayId = ev.find("displayId") ? ev.find("displayId")->asString() : "";
    return true;
}

class AsyncInputWorker {
public:
    ~AsyncInputWorker() { stop(); }

    void enqueue(JsonValue eventsVal) {
        std::string incomingDisp;
        const bool incomingIsAbsMove = isCoalesceableAbsoluteMoveBatch(eventsVal, incomingDisp);

        std::lock_guard<std::mutex> lock(mu_);
        ensureStartedLocked();
        if (incomingIsAbsMove && !queue_.empty() && queue_.back().syncWaiter == nullptr) {
            std::string tailDisp;
            if (isCoalesceableAbsoluteMoveBatch(queue_.back().events, tailDisp) && tailDisp == incomingDisp) {
                // Overwrite stale pending move in-place (zero queue lag, never drops button/key edges)
                queue_.back().events = std::move(eventsVal);
                cv_.notify_one();
                return;
            }
        }
        if (queue_.size() >= 128) {
            // Evict oldest pure async move if backlogged; never evict synchronous RPC items
            bool droppedMove = false;
            for (auto it = queue_.begin(); it != queue_.end(); ++it) {
                std::string d;
                if (it->syncWaiter == nullptr && isCoalesceableAbsoluteMoveBatch(it->events, d)) {
                    queue_.erase(it);
                    droppedMove = true;
                    break;
                }
            }
            if (!droppedMove && !queue_.empty() && queue_.front().syncWaiter == nullptr) {
                queue_.pop_front();
            }
        }
        queue_.push_back(WorkItem{std::move(eventsVal), nullptr, false});
        cv_.notify_one();
    }

    bool executeSync(const JsonValue& eventsVal, int& outApplied, std::string& outError) {
        SyncWaiter waiter;
        {
            std::unique_lock<std::mutex> lock(mu_);
            ensureStartedLocked();
            queue_.push_back(WorkItem{eventsVal, &waiter, false});
            cv_.notify_one();
            waiter.cv.wait(lock, [&]() { return waiter.done; });
        }
        outApplied = waiter.applied;
        outError = std::move(waiter.error);
        return waiter.ok;
    }

    void enqueueTask(std::function<void()> task) {
        std::lock_guard<std::mutex> lock(mu_);
        ensureStartedLocked();
        WorkItem item{};
        item.customTask = std::move(task);
        queue_.push_back(std::move(item));
        cv_.notify_one();
    }

    void releaseButtonsAsync() {
        std::lock_guard<std::mutex> lock(mu_);
        if (!started_) {
            releaseHeldMouseButtons();
            orbis_stage_win::StageInputManagerWin::instance().releaseAllTouchContacts();
            return;
        }
        WorkItem item{};
        item.releaseButtonsOnly = true;
        queue_.push_back(std::move(item));
        cv_.notify_one();
    }

    void stop() {
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (!started_) {
                releaseHeldMouseButtons();
                return;
            }
            stopping_ = true;
        }
        cv_.notify_all();
        if (worker_.joinable()) {
            worker_.join();
        }
        std::lock_guard<std::mutex> lock(mu_);
        for (auto& item : queue_) {
            if (item.syncWaiter != nullptr) {
                item.syncWaiter->ok = false;
                item.syncWaiter->error = "helper_stopping";
                item.syncWaiter->done = true;
                item.syncWaiter->cv.notify_all();
            }
        }
        queue_.clear();
        started_ = false;
        releaseHeldMouseButtons();
    }

private:
    struct SyncWaiter {
        std::condition_variable cv;
        bool done = false;
        bool ok = false;
        int applied = 0;
        std::string error;
    };

    struct WorkItem {
        JsonValue events;
        SyncWaiter* syncWaiter = nullptr;
        bool releaseButtonsOnly = false;
        std::function<void()> customTask;
    };

    std::mutex mu_;
    std::condition_variable cv_;
    std::deque<WorkItem> queue_;
    std::thread worker_;
    bool started_ = false;
    bool stopping_ = false;

    void ensureStartedLocked() {
        if (!started_) {
            stopping_ = false;
            started_ = true;
            worker_ = std::thread(&AsyncInputWorker::run, this);
        }
    }

    void run() {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        while (true) {
            WorkItem nextItem;
            {
                std::unique_lock<std::mutex> lock(mu_);
                cv_.wait(lock, [&]() { return stopping_ || !queue_.empty(); });
                if (queue_.empty()) {
                    if (stopping_) break;
                    continue;
                }
                nextItem = std::move(queue_.front());
                queue_.pop_front();
            }
            if (nextItem.customTask) {
                syncThreadInputDesktop(false);
                nextItem.customTask();
                continue;
            }
            if (nextItem.releaseButtonsOnly) {
                releaseHeldMouseButtons();
                orbis_stage_win::StageInputManagerWin::instance().releaseAllTouchContacts();
                continue;
            }
            int applied = 0;
            std::string err;
            const bool ok = applyInputEvents(nextItem.events, applied, err);
            if (nextItem.syncWaiter != nullptr) {
                std::lock_guard<std::mutex> lock(mu_);
                nextItem.syncWaiter->ok = ok;
                nextItem.syncWaiter->applied = applied;
                nextItem.syncWaiter->error = std::move(err);
                nextItem.syncWaiter->done = true;
                nextItem.syncWaiter->cv.notify_all();
            }
        }
        releaseHeldMouseButtons();
        orbis_stage_win::StageInputManagerWin::instance().releaseAllTouchContacts();
    }
};

// Dedicated background worker lane for Stage Launcher & MenuBar queries (never blocks input or Stage layout!)
class AsyncBackgroundLane {
public:
    ~AsyncBackgroundLane() { stop(); }

    void enqueue(std::function<void()> job) {
        std::lock_guard<std::mutex> lock(mu_);
        if (!started_) {
            stopping_ = false;
            started_ = true;
            worker_ = std::thread(&AsyncBackgroundLane::run, this);
        }
        if (jobs_.size() >= 64) {
            jobs_.pop_front();
        }
        jobs_.push_back(std::move(job));
        cv_.notify_one();
    }

    void stop() {
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (!started_) return;
            stopping_ = true;
        }
        cv_.notify_all();
        if (worker_.joinable()) {
            worker_.join();
        }
        std::lock_guard<std::mutex> lock(mu_);
        jobs_.clear();
        started_ = false;
    }

private:
    std::mutex mu_;
    std::condition_variable cv_;
    std::deque<std::function<void()>> jobs_;
    std::thread worker_;
    bool started_ = false;
    bool stopping_ = false;

    void run() {
        const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        while (true) {
            std::function<void()> job;
            {
                std::unique_lock<std::mutex> lock(mu_);
                cv_.wait(lock, [&]() { return stopping_ || !jobs_.empty(); });
                if (jobs_.empty()) {
                    if (stopping_) break;
                    continue;
                }
                job = std::move(jobs_.front());
                jobs_.pop_front();
            }
            if (job) {
                syncThreadInputDesktop(false);
                job();
            }
        }
        if (SUCCEEDED(comHr)) CoUninitialize();
    }
};

JsonValue stageRectToJson(const orbis_stage_win::StageRect& r) {
    JsonValue::Object o;
    o["x"] = r.x;
    o["y"] = r.y;
    o["width"] = r.width;
    o["height"] = r.height;
    return JsonValue(std::move(o));
}

std::optional<orbis_stage_win::StageRect> parseStageRectParam(const JsonValue* v) {
    if (!v || !v->isObject()) return std::nullopt;
    const auto* x = v->find("x");
    const auto* y = v->find("y");
    const auto* w = v->find("width");
    const auto* h = v->find("height");
    if (!x || !y || !w || !h || !w->isNumber() || !h->isNumber()) return std::nullopt;
    return orbis_stage_win::StageRect{x->asInt(0), y->asInt(0), w->asInt(0), h->asInt(0)};
}

std::optional<orbis_stage_win::StageViewport> parseStageViewportParam(const JsonValue* v) {
    if (!v || !v->isObject()) return std::nullopt;
    const auto* w = v->find("width");
    const auto* h = v->find("height");
    if (!w || !h || !w->isNumber() || !h->isNumber()) return std::nullopt;
    orbis_stage_win::StageViewport vp{};
    vp.width = std::clamp(w->asDouble(393.0), 1.0, 8192.0);
    vp.height = std::clamp(h->asDouble(852.0), 1.0, 8192.0);
    vp.scale = std::clamp(v->find("scale") ? v->find("scale")->asDouble(2.0) : 2.0, 1.0, 4.0);
    return vp;
}

// ── Command Dispatcher ──

bool isDesktopServiceMatchingCurrentBinary();

class HelperServer {
public:
    explicit HelperServer(PacketWriter& writer) : writer_(writer), stream_(writer) {
        orbis_stage_win::StageInputManagerWin::instance().recoverStaleKeyboardJournal();

        orbis_stage_win::StageHostBridge bridge{};
        bridge.emitStageEvent = [this](const orbis_stage_win::StageEventPayload& ev) {
            JsonValue::Object obj;
            obj["event"] = "stage.event";
            obj["eventKind"] = ev.eventKind;
            if (!ev.windowId.empty()) obj["windowId"] = ev.windowId;
            if (ev.pid > 0) obj["pid"] = static_cast<int64_t>(ev.pid);
            if (!ev.appName.empty()) obj["appName"] = ev.appName;
            if (!ev.bundleId.empty()) obj["bundleId"] = ev.bundleId;
            if (ev.activeDocumentPath.has_value()) {
                if (ev.activeDocumentPath->empty()) obj["activeDocumentPath"] = JsonValue(nullptr);
                else obj["activeDocumentPath"] = *ev.activeDocumentPath;
            }
            if (ev.secondaryWindowId.has_value()) {
                if (ev.secondaryWindowId->empty()) obj["secondaryWindowId"] = JsonValue(nullptr);
                else obj["secondaryWindowId"] = *ev.secondaryWindowId;
            }
            if (ev.secondaryPid > 0) obj["secondaryPid"] = static_cast<int64_t>(ev.secondaryPid);
            if (!ev.secondaryAppName.empty()) obj["secondaryAppName"] = ev.secondaryAppName;
            if (ev.splitRatio.has_value()) obj["splitRatio"] = *ev.splitRatio;
            if (ev.shownArea.has_value()) obj["shownArea"] = stageRectToJson(*ev.shownArea);
            if (ev.originalFrame.has_value()) obj["originalFrame"] = stageRectToJson(*ev.originalFrame);
            if (ev.wasMinimized.has_value()) obj["wasMinimized"] = *ev.wasMinimized;
            if (ev.wasFullScreen.has_value()) obj["wasFullScreen"] = *ev.wasFullScreen;
            if (ev.focused.has_value()) obj["focused"] = *ev.focused;
            if (ev.caretNormRect.has_value()) {
                JsonValue::Object cr;
                cr["x"] = ev.caretNormRect->x;
                cr["y"] = ev.caretNormRect->y;
                cr["width"] = ev.caretNormRect->width;
                cr["height"] = ev.caretNormRect->height;
                obj["caretNormRect"] = JsonValue(std::move(cr));
            }
            if (ev.secure.has_value()) obj["secure"] = *ev.secure;
            if (ev.tapTriggered.has_value()) obj["tapTriggered"] = *ev.tapTriggered;
            if (ev.tapHitEditable.has_value()) obj["tapHitEditable"] = *ev.tapHitEditable;
            if (ev.privacyCoverActive.has_value()) obj["privacyCoverActive"] = *ev.privacyCoverActive;
            if (!ev.restoredWindowIds.empty()) {
                JsonValue::Array rw;
                for (const auto& wid : ev.restoredWindowIds) {
                    if (!wid.empty()) rw.push_back(wid);
                }
                obj["restoredWindowIds"] = JsonValue(std::move(rw));
            }
            writer_.sendJson(JsonValue(std::move(obj)));
        };
        bridge.emitCursor = [this](const std::string& displayId, double normX, double normY, bool visible, const std::string& shape) {
            JsonValue::Object c;
            c["displayId"] = displayId;
            c["normX"] = std::round(normX * 10.0) / 10.0;
            c["normY"] = std::round(normY * 10.0) / 10.0;
            c["visible"] = visible;
            c["shape"] = shape;
            JsonValue::Object env;
            env["event"] = "cursor";
            env["cursor"] = JsonValue(std::move(c));
            writer_.sendJson(JsonValue(std::move(env)));
        };
        bridge.updateStreamStageTarget = [this](
                                             const std::string& displayId,
                                             const std::optional<orbis_stage_win::StageRect>& localCrop,
                                             uint32_t primaryPid,
                                             uint32_t secondaryPid) {
            stream_.updateStageTarget(displayId, localCrop, primaryPid, secondaryPid);
        };
        bridge.sendAudioPacket = [this](
                                     uint8_t codec,
                                     uint8_t channels,
                                     int sampleRateHz,
                                     int sampleFrames,
                                     uint16_t seq,
                                     uint32_t timestampMs,
                                     const uint8_t* encoded,
                                     size_t len) {
            return writer_.sendAudio(codec, channels, sampleRateHz, sampleFrames, seq, timestampMs, encoded, len);
        };
        bridge.launchInteractiveTarget = [](const std::wstring& target, bool isUrl) {
            return launchTargetAsInteractiveUser(target, isUrl);
        };
        bridge.invalidateDisplayCache = []() {
            enumerateDisplaysCached(true);
        };
        orbis_stage_win::StageCoordinatorWin::instance().attachBridge(std::move(bridge));
    }
    ~HelperServer() { shutdown(); }

    void shutdown() {
        launcherLane_.stop();
        inputWorker_.stop();
        overlay_.stop();
        orbis_stage_win::StageNotificationsManagerWin::instance().teardown();
        WinVirtualMicController::instance().stop();
        stream_.stop();
        orbis_stage_win::StageCoordinatorWin::instance().shutdown();
        orbis_stage_win::StageDisplayManagerWin::instance().shutdown();
    }

    void handleLine(const std::string& rawLine) {
        size_t start = 0;
        size_t end = rawLine.size();
        while (start < end && (rawLine[start] == ' ' || rawLine[start] == '\t' || rawLine[start] == '\r' || rawLine[start] == '\n')) ++start;
        while (end > start && (rawLine[end - 1] == ' ' || rawLine[end - 1] == '\t' || rawLine[end - 1] == '\r' || rawLine[end - 1] == '\n')) --end;
        if (start >= end) return;

        JsonParser parser(rawLine.substr(start, end - start));
        auto parsed = parser.parse();
        if (!parsed || !parsed->isObject()) return;

        const std::string id = parsed->find("id") ? parsed->find("id")->asString() : "";
        const std::string cmd = parsed->find("cmd") ? parsed->find("cmd")->asString() : "";
        if (cmd.empty() || (cmd != "input" && cmd != "mic.audio" && cmd != "camera.frame" && id.empty())) {
            if (!id.empty()) writer_.sendError(id, "invalid_command");
            return;
        }
        const JsonValue emptyObj{JsonValue::Object{}};
        const JsonValue& params = parsed->find("params") && parsed->find("params")->isObject()
            ? *parsed->find("params")
            : emptyObj;

        if (cmd == "probe") {
            handleProbe(id);
        } else if (cmd == "screenshot") {
            handleScreenshot(id, params);
        } else if (cmd == "stream.start") {
            JsonValue res;
            std::string err;
            if (stream_.start(params, res, err)) writer_.sendOk(id, std::move(res));
            else writer_.sendError(id, err);
        } else if (cmd == "stream.configure") {
            JsonValue res;
            std::string err;
            if (stream_.configure(params, res, err)) writer_.sendOk(id, std::move(res));
            else writer_.sendError(id, err);
        } else if (cmd == "stream.stop") {
            inputWorker_.releaseButtonsAsync();
            orbis_stage_win::StagePrivacyCoverManagerWin::instance().teardown();
            orbis_stage_win::StageCoordinatorWin::instance().onLocalPrivacyCoverBroken();
            stream_.stop();
            JsonValue::Object res;
            res["stopped"] = true;
            writer_.sendOk(id, JsonValue(std::move(res)));
        } else if (cmd == "input") {
            const auto* evs = params.find("events");
            if (!evs || !evs->isArray()) {
                if (!id.empty()) writer_.sendError(id, "invalid_events");
                return;
            }
            if (id.empty()) {
                // Fire-and-forget live stream input: zero stdin stall, coalesced on worker thread
                inputWorker_.enqueue(*evs);
            } else {
                // Synchronous RPC input (e.g. MCP desktop_mouse / desktop_keyboard): serialize on worker thread
                int applied = 0;
                std::string err;
                if (inputWorker_.executeSync(*evs, applied, err)) {
                    JsonValue::Object res;
                    res["applied"] = applied;
                    writer_.sendOk(id, JsonValue(std::move(res)));
                } else {
                    writer_.sendError(id, err.empty() ? "invalid_events" : err);
                }
            }
        } else if (cmd == "input.release") {
            const bool clearAnnot = params.find("clearAnnotations") ? params.find("clearAnnotations")->asBool(true) : true;
            inputWorker_.releaseButtonsAsync();
            if (clearAnnot) overlay_.clearAll();
            JsonValue::Object res;
            res["released"] = true;
            res["clearedAnnotations"] = clearAnnot;
            writer_.sendOk(id, JsonValue(std::move(res)));
        } else if (cmd == "clipboard") {
            handleClipboard(id, params);
        } else if (cmd == "windows") {
            JsonValue res;
            std::string err;
            if (handleWinWindowsCommand(params, res, err)) writer_.sendOk(id, std::move(res));
            else writer_.sendError(id, err.empty() ? "window_action_failed" : err);
        } else if (cmd == "inspect") {
            JsonValue res;
            std::string err;
            if (handleWinInspectCommand(params, res, err)) writer_.sendOk(id, std::move(res));
            else writer_.sendError(id, err.empty() ? "inspect_failed" : err);
        } else if (cmd == "annotate") {
            handleAnnotate(id, params);
        } else if (cmd == "mic.configure") {
            const bool enabled = params.find("enabled") ? params.find("enabled")->asBool(false) : false;
            std::string devName, err;
            const bool ok = WinVirtualMicController::instance().configure(enabled, devName, err);
            JsonValue::Object res;
            res["ok"] = ok;
            res["active"] = (ok && enabled);
            if (!devName.empty()) res["deviceName"] = devName;
            if (!err.empty()) res["error"] = err;
            writer_.sendOk(id, JsonValue(std::move(res)));
        } else if (cmd == "mic.audio") {
            if (const auto* b64 = params.find("dataBase64"); b64 && b64->isString()) {
                WinVirtualMicController::instance().ingestOrbaBase64(b64->asString());
            }
        } else if (cmd == "camera.configure") {
            const bool enabled = params.find("enabled") ? params.find("enabled")->asBool(false) : false;
            const std::string facing = params.find("facing") ? params.find("facing")->asString() : "back";
            std::string devName, err;
            const bool ok = orbis_win_cam::WinVirtualCameraController::instance().configure(enabled, facing, devName, err);
            JsonValue::Object res;
            res["ok"] = ok;
            res["active"] = (ok && enabled);
            if (!devName.empty()) res["deviceName"] = devName;
            if (!err.empty()) res["error"] = err;
            writer_.sendOk(id, JsonValue(std::move(res)));
        } else if (cmd == "camera.frame") {
            if (const auto* b64 = params.find("dataBase64"); b64 && b64->isString()) {
                const std::string codec = params.find("codec") ? params.find("codec")->asString() : "jpeg";
                const bool isKeyframe = params.find("isKeyframe") ? params.find("isKeyframe")->asBool(false) : false;
                const int rotation = params.find("rotation") ? static_cast<int>(params.find("rotation")->asInt(0)) : 0;
                const std::string facing = params.find("facing") ? params.find("facing")->asString() : "";
                orbis_win_cam::WinVirtualCameraController::instance().ingestFrameBase64(
                    b64->asString(), codec, isKeyframe, rotation, facing);
            }
        } else if (cmd == "notifications.configure") {
            const bool enabled = params.find("enabled") ? params.find("enabled")->asBool(false) : false;
            std::string err;
            const bool ok = orbis_stage_win::StageNotificationsManagerWin::instance().configure(
                enabled,
                [this](const orbis_stage_win::DesktopNotificationPayload& ev) {
                    JsonValue::Object obj;
                    obj["event"] = "desktop.notification";
                    obj["notificationId"] = ev.notificationId;
                    if (!ev.appName.empty()) obj["appName"] = ev.appName;
                    if (!ev.appId.empty()) obj["appId"] = ev.appId;
                    obj["title"] = ev.title;
                    if (!ev.subtitle.empty()) obj["subtitle"] = ev.subtitle;
                    if (!ev.body.empty()) obj["body"] = ev.body;
                    obj["createdAt"] = ev.createdAtMs;
                    writer_.sendJson(JsonValue(std::move(obj)));
                },
                err);
            JsonValue::Object res;
            res["ok"] = ok;
            res["active"] = (ok && enabled);
            if (!err.empty()) res["error"] = err;
            writer_.sendOk(id, JsonValue(std::move(res)));
        } else if (cmd == "stage.configure") {
            handleStageConfigure(id, params);
        } else if (cmd == "stage.window.action") {
            handleStageWindowAction(id, params);
        } else if (cmd == "stage.text.commit") {
            const std::string text = params.find("text") ? params.find("text")->asString() : "";
            const int bs = params.find("backspacesBefore") ? params.find("backspacesBefore")->asInt(0) : 0;
            inputWorker_.enqueueTask([this, id, text, bs]() {
                if (!syncThreadInputDesktop(false)) {
                    syncThreadInputDesktop(true);
                }
                gLastInjectedTickMs.store(GetTickCount64(), std::memory_order_relaxed);
                int ins = 0, appliedBs = 0;
                std::string err;
                if (orbis_stage_win::StageInputManagerWin::instance().commitTextAtomic(text, bs, ins, appliedBs, err)) {
                    JsonValue::Object res;
                    res["ok"] = true;
                    res["insertedUtf16"] = ins;
                    res["backspaces"] = appliedBs;
                    writer_.sendOk(id, JsonValue(std::move(res)));
                } else {
                    writer_.sendError(id, err.empty() ? "text_commit_failed" : err);
                }
            });
        } else if (cmd == "stage.launcher.list") {
            const std::string query = params.find("query") ? params.find("query")->asString() : "";
            const bool thumbs = params.find("includeThumbnails") ? params.find("includeThumbnails")->asBool(false) : false;
            std::vector<std::string> knownIcons;
            if (const auto* arr = params.find("knownIconAppIds"); arr && arr->isArray()) {
                for (const auto& it : arr->asArray()) {
                    if (it.isString()) knownIcons.push_back(it.asString());
                }
            }
            launcherLane_.enqueue([this, id, query, thumbs, knownIcons = std::move(knownIcons)]() {
                const auto listed = orbis_stage_win::queryStageLauncherWin(query, thumbs, knownIcons);
                JsonValue::Array wArr;
                for (const auto& w : listed.windows) {
                    JsonValue::Object wo;
                    wo["windowId"] = w.windowId;
                    wo["pid"] = static_cast<int64_t>(w.pid);
                    wo["appName"] = w.appName;
                    if (!w.bundleId.empty()) wo["bundleId"] = w.bundleId;
                    wo["title"] = w.title;
                    if (!w.displayId.empty()) wo["displayId"] = w.displayId;
                    wo["bounds"] = stageRectToJson(w.bounds);
                    wo["isFocused"] = w.isFocused;
                    wo["isMinimized"] = w.isMinimized;
                    wo["isHidden"] = w.isHidden;
                    if (!w.pinyinFull.empty()) wo["pinyinFull"] = w.pinyinFull;
                    if (!w.pinyinInitials.empty()) wo["pinyinInitials"] = w.pinyinInitials;
                    if (!w.iconPngBase64.empty()) wo["iconPngBase64"] = w.iconPngBase64;
                    if (!w.thumbnailJpegBase64.empty()) wo["thumbnailJpegBase64"] = w.thumbnailJpegBase64;
                    wArr.push_back(JsonValue(std::move(wo)));
                }
                JsonValue::Array aArr;
                for (const auto& a : listed.apps) {
                    JsonValue::Object ao;
                    ao["appId"] = a.appId;
                    ao["appName"] = a.appName;
                    if (!a.bundleId.empty()) ao["bundleId"] = a.bundleId;
                    if (a.pid > 0) ao["pid"] = static_cast<int64_t>(a.pid);
                    ao["isRunning"] = a.isRunning;
                    ao["windowCount"] = a.windowCount;
                    if (a.dockIndex >= 0) ao["dockIndex"] = a.dockIndex;
                    if (!a.pinyinFull.empty()) ao["pinyinFull"] = a.pinyinFull;
                    if (!a.pinyinInitials.empty()) ao["pinyinInitials"] = a.pinyinInitials;
                    if (!a.iconPngBase64.empty()) ao["iconPngBase64"] = a.iconPngBase64;
                    aArr.push_back(JsonValue(std::move(ao)));
                }
                JsonValue::Object res;
                res["windows"] = JsonValue(std::move(wArr));
                res["apps"] = JsonValue(std::move(aArr));
                if (!listed.error.empty()) res["error"] = listed.error;
                writer_.sendOk(id, JsonValue(std::move(res)));
            });
        } else if (cmd == "stage.menu.list") {
            const uint32_t pid = params.find("pid") ? static_cast<uint32_t>(std::max(0, params.find("pid")->asInt(0))) : 0;
            const std::string query = params.find("query") ? params.find("query")->asString() : "";
            std::vector<int> parentPath;
            bool hasParent = false;
            if (const auto* pp = params.find("parentPath"); pp && pp->isArray()) {
                hasParent = true;
                for (const auto& step : pp->asArray()) {
                    if (step.isNumber()) parentPath.push_back(std::clamp(step.asInt(0), 0, 255));
                }
            }
            launcherLane_.enqueue([this, id, pid, parentPath = std::move(parentPath), hasParent, query]() {
                const auto menuOut = orbis_stage_win::queryStageMenuWin(pid, parentPath, hasParent, query);
                JsonValue::Array items;
                for (const auto& m : menuOut.items) {
                    JsonValue::Object mo;
                    mo["title"] = m.title;
                    JsonValue::Array mp;
                    for (int idx : m.menuPath) mp.push_back(idx);
                    mo["menuPath"] = JsonValue(std::move(mp));
                    mo["enabled"] = m.enabled;
                    mo["hasSubmenu"] = m.hasSubmenu;
                    if (m.isSeparator) mo["isSeparator"] = true;
                    if (m.checked) mo["checked"] = true;
                    if (!m.shortcut.empty()) mo["shortcut"] = m.shortcut;
                    if (!m.breadcrumb.empty()) mo["breadcrumb"] = m.breadcrumb;
                    if (!m.pinyinFull.empty()) mo["pinyinFull"] = m.pinyinFull;
                    if (!m.pinyinInitials.empty()) mo["pinyinInitials"] = m.pinyinInitials;
                    items.push_back(JsonValue(std::move(mo)));
                }
                JsonValue::Object res;
                if (menuOut.pid > 0) res["pid"] = static_cast<int64_t>(menuOut.pid);
                if (!menuOut.appName.empty()) res["appName"] = menuOut.appName;
                if (menuOut.hasParentPath) {
                    JsonValue::Array pp;
                    for (int idx : menuOut.parentPath) pp.push_back(idx);
                    res["parentPath"] = JsonValue(std::move(pp));
                }
                res["items"] = JsonValue(std::move(items));
                if (!menuOut.error.empty()) res["error"] = menuOut.error;
                writer_.sendOk(id, JsonValue(std::move(res)));
            });
        } else if (cmd == "stage.menu.invoke") {
            const uint32_t pid = params.find("pid") ? static_cast<uint32_t>(std::max(0, params.find("pid")->asInt(0))) : 0;
            std::vector<int> menuPath;
            if (const auto* mp = params.find("menuPath"); mp && mp->isArray()) {
                for (const auto& step : mp->asArray()) {
                    if (step.isNumber()) menuPath.push_back(std::clamp(step.asInt(0), 0, 255));
                }
            }
            launcherLane_.enqueue([this, id, pid, menuPath = std::move(menuPath)]() {
                const auto inv = orbis_stage_win::invokeStageMenuWin(pid, menuPath);
                if (!inv.ok) {
                    writer_.sendError(id, inv.error.empty() ? "menu_invoke_failed" : inv.error);
                    return;
                }
                JsonValue::Object res;
                res["ok"] = true;
                if (!inv.triggeredTitle.empty()) res["triggeredTitle"] = inv.triggeredTitle;
                writer_.sendOk(id, JsonValue(std::move(res)));
            });
        } else {
            writer_.sendError(id, "unknown_command");
        }
    }

private:
    PacketWriter& writer_;
    StreamController stream_;
    AsyncInputWorker inputWorker_;
    AsyncBackgroundLane launcherLane_;
    WinOverlayAnnotationController overlay_;

    void handleStageConfigure(const std::string& id, const JsonValue& params) {
        syncThreadInputDesktop(false);
        orbis_stage_win::StageConfigureRequest req{};
        req.stageMode = params.find("stageMode") ? params.find("stageMode")->asString("desktop") : "desktop";
        req.viewportPoints = parseStageViewportParam(params.find("viewportPoints"));
        if (const auto* tw = params.find("targetWindowId")) {
            if (tw->isNull()) req.targetWindowId = std::string{};
            else if (tw->isString()) req.targetWindowId = tw->asString();
        }
        if (const auto* tp = params.find("targetPid"); tp && tp->isNumber()) {
            req.targetPid = static_cast<uint32_t>(std::max(0, tp->asInt(0)));
        } else if (const auto* p = params.find("pid"); p && p->isNumber()) {
            req.targetPid = static_cast<uint32_t>(std::max(0, p->asInt(0)));
        }
        req.privacyCover = params.find("privacyCover") ? params.find("privacyCover")->asBool(false) : false;
        req.targetFps = params.find("targetFps") ? params.find("targetFps")->asInt(120) : 120;

        auto out = orbis_stage_win::StageCoordinatorWin::instance().configure(req);
        const auto isStagePrivilegeOrDriverInstallFailure = [](const std::string& err) {
            return err == "idd_adapter_enable_access_denied" ||
                   err == "idd_adapter_not_installed" ||
                   err == "cert_open_local_machine_store_failed" ||
                   err == "cert_add_to_store_failed" ||
                   err == "setupdi_create_list_failed" ||
                   err == "setupdi_register_device_failed" ||
                   err.rfind("update_driver_for_pnp_failed_", 0) == 0 ||
                   err.rfind("idd_adapter_enable_failed_", 0) == 0;
        };
        if (!out.ok && req.stageMode == "stage" &&
            isStagePrivilegeOrDriverInstallFailure(out.error) &&
            getSelfPrivilege().integrityRid < SECURITY_MANDATORY_HIGH_RID) {
            wchar_t directGuard[16]{};
            const bool forcedDirect =
                GetEnvironmentVariableW(L"ORBIS_DESKTOP_HELPER_DIRECT", directGuard, 16) > 0 &&
                directGuard[0] != L'0';
            if (!forcedDirect && isDesktopServiceMatchingCurrentBinary()) {
                out.error = "service_ready_restart_helper:" + out.error;
            }
        }
        JsonValue::Object res;
        res["ok"] = out.ok;
        res["mode"] = out.mode;
        res["backend"] = out.backend;
        if (!out.displayId.empty()) res["displayId"] = out.displayId;
        if (out.activeWindowId.empty()) res["activeWindowId"] = JsonValue(nullptr);
        else res["activeWindowId"] = out.activeWindowId;
        if (out.activePid > 0) res["activePid"] = static_cast<int64_t>(out.activePid);
        if (!out.activeAppName.empty()) res["activeAppName"] = out.activeAppName;
        if (!out.activeBundleId.empty()) res["activeBundleId"] = out.activeBundleId;
        if (!out.activeDocumentPath.empty()) res["activeDocumentPath"] = out.activeDocumentPath;
        if (out.secondaryWindowId.has_value()) {
            if (out.secondaryWindowId->empty()) res["secondaryWindowId"] = JsonValue(nullptr);
            else res["secondaryWindowId"] = *out.secondaryWindowId;
        }
        if (out.secondaryPid > 0) res["secondaryPid"] = static_cast<int64_t>(out.secondaryPid);
        if (!out.secondaryAppName.empty()) res["secondaryAppName"] = out.secondaryAppName;
        if (out.splitRatio.has_value()) res["splitRatio"] = *out.splitRatio;
        if (out.dpiScalePercent > 0) res["dpiScalePercent"] = out.dpiScalePercent;
        if (out.refreshRate > 0) res["refreshRate"] = out.refreshRate;
        res["nativeTouch"] = out.nativeTouch;
        if (out.shownArea.has_value()) res["shownArea"] = stageRectToJson(*out.shownArea);
        res["privacyCoverActive"] = out.privacyCoverActive;
        if (out.originalFrame.has_value()) res["originalFrame"] = stageRectToJson(*out.originalFrame);
        if (out.wasMinimized.has_value()) res["wasMinimized"] = *out.wasMinimized;
        if (out.wasFullScreen.has_value()) res["wasFullScreen"] = *out.wasFullScreen;
        if (!out.restoredWindowIds.empty()) {
            JsonValue::Array rw;
            for (const auto& wid : out.restoredWindowIds) {
                if (!wid.empty()) rw.push_back(wid);
            }
            res["restoredWindowIds"] = JsonValue(std::move(rw));
        }
        if (!out.error.empty()) res["error"] = out.error;
        writer_.sendOk(id, JsonValue(std::move(res)));
    }

    void handleStageWindowAction(const std::string& id, const JsonValue& params) {
        syncThreadInputDesktop(false);
        orbis_stage_win::StageWindowActionRequest req{};
        req.action = params.find("action") ? params.find("action")->asString("focus") : "focus";
        req.windowId = params.find("windowId") ? params.find("windowId")->asString() : "";
        req.pid = params.find("pid") ? static_cast<uint32_t>(std::max(0, params.find("pid")->asInt(0))) : 0;
        req.bundleId = params.find("bundleId") ? params.find("bundleId")->asString() : "";
        req.appId = params.find("appId") ? params.find("appId")->asString() : "";
        req.appName = params.find("appName") ? params.find("appName")->asString() : "";
        if (const auto* sr = params.find("splitRatio"); sr && sr->isNumber()) {
            req.splitRatio = std::clamp(sr->asDouble(0.5), 0.25, 0.75);
        }
        req.viewportPoints = parseStageViewportParam(params.find("viewportPoints"));
        req.originalFrame = parseStageRectParam(params.find("originalFrame"));
        if (!req.originalFrame.has_value()) {
            req.originalFrame = parseStageRectParam(params.find("restoreFrame"));
        }
        if (const auto* wm = params.find("wasMinimized"); wm && wm->isBool()) req.wasMinimized = wm->asBool();
        if (const auto* wf = params.find("wasFullScreen"); wf && wf->isBool()) req.wasFullScreen = wf->asBool();

        const auto out = orbis_stage_win::StageCoordinatorWin::instance().windowAction(req);
        if (!out.ok) {
            writer_.sendError(id, out.error.empty() ? "stage_window_action_failed" : out.error);
            return;
        }
        JsonValue::Object res;
        res["ok"] = true;
        res["action"] = out.action;
        if (!out.windowId.empty()) res["windowId"] = out.windowId;
        if (out.pid > 0) res["pid"] = static_cast<int64_t>(out.pid);
        if (!out.appName.empty()) res["appName"] = out.appName;
        if (!out.bundleId.empty()) res["bundleId"] = out.bundleId;
        if (!out.activeDocumentPath.empty()) res["activeDocumentPath"] = out.activeDocumentPath;
        if (!out.backend.empty()) res["backend"] = out.backend;
        if (out.secondaryWindowId.has_value()) {
            if (out.secondaryWindowId->empty()) res["secondaryWindowId"] = JsonValue(nullptr);
            else res["secondaryWindowId"] = *out.secondaryWindowId;
        }
        if (out.secondaryPid > 0) res["secondaryPid"] = static_cast<int64_t>(out.secondaryPid);
        if (!out.secondaryAppName.empty()) res["secondaryAppName"] = out.secondaryAppName;
        if (out.splitRatio.has_value()) res["splitRatio"] = *out.splitRatio;
        if (out.dpiScalePercent > 0) res["dpiScalePercent"] = out.dpiScalePercent;
        if (out.refreshRate > 0) res["refreshRate"] = out.refreshRate;
        res["nativeTouch"] = out.nativeTouch;
        if (!out.displayId.empty()) res["displayId"] = out.displayId;
        if (out.shownArea.has_value()) res["shownArea"] = stageRectToJson(*out.shownArea);
        if (out.originalFrame.has_value()) res["originalFrame"] = stageRectToJson(*out.originalFrame);
        if (out.wasMinimized.has_value()) res["wasMinimized"] = *out.wasMinimized;
        if (out.wasFullScreen.has_value()) res["wasFullScreen"] = *out.wasFullScreen;
        if (!out.restoredWindowIds.empty()) {
            JsonValue::Array rw;
            for (const auto& wid : out.restoredWindowIds) {
                if (!wid.empty()) rw.push_back(wid);
            }
            res["restoredWindowIds"] = JsonValue(std::move(rw));
        }
        writer_.sendOk(id, JsonValue(std::move(res)));
    }

    void handleAnnotate(const std::string& id, const JsonValue& params) {
        const bool clear = params.find("clear") ? params.find("clear")->asBool(false) : false;
        const auto* shapesVal = params.find("shapes");
        if (clear || !shapesVal || !shapesVal->isArray() || shapesVal->asArray().empty()) {
            overlay_.clearAll();
            JsonValue::Object res;
            res["ok"] = true;
            res["displayId"] = params.find("displayId") ? params.find("displayId")->asString("primary") : "primary";
            res["shapesCount"] = 0;
            res["cleared"] = true;
            res["ttlMs"] = 0;
            res["captureExcluded"] = true;
            writer_.sendOk(id, JsonValue(std::move(res)));
            return;
        }
        const auto displays = enumerateDisplays();
        const std::string did = params.find("displayId") ? params.find("displayId")->asString() : "";
        const DisplayInfo* disp = resolveDisplay(did, displays);
        if (!disp) {
            writer_.sendError(id, "display_not_found");
            return;
        }
        const int ttlMs = params.find("ttlMs") ? params.find("ttlMs")->asInt(4000) : 4000;
        writer_.sendOk(id, overlay_.update(*disp, shapesVal->asArray(), clear, ttlMs));
    }

    void handleProbe(const std::string& id) {
        const auto deskState = inspectWindowsInputDesktopState(true);
        const bool deskOk = deskState.deskOk;
        const auto displays = enumerateDisplaysCached(true);

        JsonValue::Array dispArr;
        for (const auto& d : displays) {
            dispArr.push_back(d.toJson());
        }

        JsonValue::Array codecs;
        if (probeMfH264Supported()) {
            codecs.emplace_back("h264");
        }
        codecs.emplace_back("jpeg");

        // Windows has no macOS-style TCC Screen Recording / Accessibility system permission switches;
        // surface secure-desktop / RDP-disconnect / headless states via `desktopBlocker` instead of `"denied"`.
        JsonValue::Object perms;
        perms["screenRecording"] = "granted";
        perms["accessibility"] = "granted";

        JsonValue::Array caps;
        caps.emplace_back("ocr");
        caps.emplace_back("windows");
        caps.emplace_back("inspect");
        caps.emplace_back("annotate");
        caps.emplace_back("release_inputs");
        caps.emplace_back("uipi_probe");
        caps.emplace_back("secure_field_guard");
        caps.emplace_back("secure_field_mask");
        caps.emplace_back("background_input");
        caps.emplace_back("occlusion_guard");
        caps.emplace_back("stage_core");
        caps.emplace_back("win_idd_super_stage");
        caps.emplace_back("desktop_notifications");
        const auto micPair = WinVirtualMicController::instance().probePair();
        if (micPair.has_value()) {
            caps.emplace_back("virtual_mic");
        }
        caps.emplace_back("virtual_camera");
        const auto& selfPriv = getSelfPrivilege();
        if (selfPriv.integrityRid >= SECURITY_MANDATORY_SYSTEM_RID) {
            caps.emplace_back("system_privilege");
            caps.emplace_back("secure_desktop");
        } else if (selfPriv.integrityRid >= SECURITY_MANDATORY_HIGH_RID) {
            caps.emplace_back("high_privilege");
        }
        if (selfPriv.uiAccess) {
            caps.emplace_back("ui_access");
        }

        JsonValue::Object res;
        res["platform"] = "win32";
        res["permissions"] = JsonValue(std::move(perms));
        res["supportedCodecs"] = JsonValue(std::move(codecs));
        res["displays"] = JsonValue(std::move(dispArr));
        res["sessionLocked"] = deskState.sessionLocked;
        if (!deskState.blocker.empty()) {
            res["desktopBlocker"] = deskState.blocker;
        }
        res["lastPhysicalInputAgeMs"] = getPhysicalInputIdleMs();
        res["capabilities"] = JsonValue(std::move(caps));
        if (micPair.has_value() && !micPair->friendlyName.empty()) {
            res["virtualMicDeviceName"] = micPair->friendlyName;
        }
        res["virtualCameraDeviceName"] = orbis_win_cam::WinVirtualCameraController::instance().deviceName();
        if (deskOk) {
            const auto wins = enumerateWinWindows(false);
            const WinWindowRecord* front = nullptr;
            for (const auto& w : wins) {
                if (w.isFocused) { front = &w; break; }
            }
            if (!front && !wins.empty()) front = &wins[0];
            if (front) {
                JsonValue fw = front->toJson();
                if (fw.isObject()) {
                    auto obj = fw.asObject();
                    obj["isSecureFieldFocused"] = isWinFocusedPasswordField();
                    res["frontmostWindow"] = JsonValue(std::move(obj));
                }
            }
        }
        writer_.sendOk(id, JsonValue(std::move(res)));
    }

    void handleScreenshot(const std::string& id, const JsonValue& params) {
        const auto deskState = inspectWindowsInputDesktopState(true);
        if (!deskState.deskOk) {
            writer_.sendError(
                id,
                deskState.blocker.empty() ? "secure_desktop_service_required" : deskState.blocker);
            return;
        }
        const auto displays = enumerateDisplays();
        if (displays.empty()) {
            writer_.sendError(id, "no_displays");
            return;
        }
        const std::string did = params.find("displayId") ? params.find("displayId")->asString() : "";
        const DisplayInfo* disp = resolveDisplay(did, displays);
        if (!disp) {
            writer_.sendError(id, "display_not_found");
            return;
        }

        const int maxDim = std::clamp(params.find("maxDimension") ? params.find("maxDimension")->asInt(1568) : 1568, 64, 8192);
        const int quality = std::clamp(params.find("quality") ? params.find("quality")->asInt(80) : 80, 15, 100);
        std::string fmt = params.find("format") ? params.find("format")->asString("jpeg") : "jpeg";
        for (char& c : fmt) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        if (fmt != "jpeg" && fmt != "png") {
            writer_.sendError(id, "unsupported_format");
            return;
        }

        int srcPhysX = disp->physLeft;
        int srcPhysY = disp->physTop;
        int srcPhysW = disp->physicalWidth;
        int srcPhysH = disp->physicalHeight;

        const auto* reg = params.find("region");
        if (reg && reg->isObject()) {
            const auto* rx = reg->find("x");
            const auto* ry = reg->find("y");
            const auto* rw = reg->find("width");
            const auto* rh = reg->find("height");
            if (rx && ry && rw && rh && rw->asDouble() >= 1.0 && rh->asDouble() >= 1.0) {
                double lx = rx->asDouble();
                double ly = ry->asDouble();
                if ((lx < 0 || lx >= disp->width || ly < 0 || ly >= disp->height) &&
                    lx >= disp->originX && lx < disp->originX + disp->width &&
                    ly >= disp->originY && ly < disp->originY + disp->height) {
                    lx -= disp->originX;
                    ly -= disp->originY;
                }
                lx = std::clamp(lx, 0.0, static_cast<double>(disp->width - 1));
                ly = std::clamp(ly, 0.0, static_cast<double>(disp->height - 1));
                const double lw = std::clamp(rw->asDouble(), 1.0, disp->width - lx);
                const double lh = std::clamp(rh->asDouble(), 1.0, disp->height - ly);
                srcPhysX = disp->physLeft + static_cast<int>(std::lround(lx * disp->scaleFactor));
                srcPhysY = disp->physTop + static_cast<int>(std::lround(ly * disp->scaleFactor));
                srcPhysW = std::max(1, static_cast<int>(std::lround(lw * disp->scaleFactor)));
                srcPhysH = std::max(1, static_cast<int>(std::lround(lh * disp->scaleFactor)));
            }
        } else if (orbis_stage_win::StageCoordinatorWin::instance().isStageActive() &&
                   (orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualMonitor(disp->hMonitor) ||
                    orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualDisplayId(disp->id))) {
            if (const auto shown = orbis_stage_win::StageCoordinatorWin::instance().activePhysicalShownArea();
                shown.has_value() && shown->valid()) {
                srcPhysX = shown->x;
                srcPhysY = shown->y;
                srcPhysW = shown->width;
                srcPhysH = shown->height;
            }
        }

        auto [outW, outH] = computeScaledDimensions(srcPhysW, srcPhysH, maxDim, false);
        std::vector<uint8_t> bgra;
        bool captured = false;

        auto isBgraNearlyAllZero = [](const std::vector<uint8_t>& buf) -> bool {
            if (buf.size() < 4) return true;
            const size_t totalPixels = buf.size() / 4;
            const size_t stride = std::max<size_t>(1, totalPixels / 2048);
            size_t nonBlack = 0;
            for (size_t idx = 0; idx < totalPixels; idx += stride) {
                const uint8_t* p = buf.data() + idx * 4;
                if (p[0] > 2 || p[1] > 2 || p[2] > 2) {
                    if (++nonBlack >= 4) return false;
                }
            }
            return true;
        };

        // One-shot screenshots capture the composited DWM desktop directly via GDI BitBlt (SRCCOPY | CAPTUREBLT)
        // in ~6ms — avoiding ephemeral DuplicateOutput black-frame / VSync timeout races on static desktops
        // while preserving WDA_EXCLUDEFROMCAPTURE overlay invisibility — with DXGI fallback for exclusive D3D surfaces.
        const bool isStageVirtualShot =
            orbis_stage_win::StageCoordinatorWin::instance().isStageActive() &&
            (orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualMonitor(disp->hMonitor) ||
             orbis_stage_win::StageDisplayManagerWin::instance().isOurVirtualDisplayId(disp->id));
        const int maxGdiRetries = isStageVirtualShot ? 14 : 3;
        captured = captureGdiBitBlt(srcPhysX, srcPhysY, srcPhysW, srcPhysH, outW, outH, bgra, true);
        for (int retry = 0; retry < maxGdiRetries && (!captured || isBgraNearlyAllZero(bgra)); ++retry) {
            if (HWND p = orbis_stage_win::StageCoordinatorWin::instance().activePrimaryHwnd(); p && IsWindow(p)) {
                if (isStageVirtualShot && (retry == 2 || retry == 5 || retry == 9)) {
                    RECT wr{};
                    if (GetWindowRect(p, &wr) && (wr.right - wr.left) > 64 && (wr.bottom - wr.top) > 64) {
                        const int w = wr.right - wr.left;
                        const int h = wr.bottom - wr.top;
                        SetWindowPos(p, nullptr, wr.left, wr.top, w - 1, h, SWP_NOZORDER | SWP_NOACTIVATE);
                        SetWindowPos(p, nullptr, wr.left, wr.top, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                    }
                } else {
                    SetWindowPos(p, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                }
                RedrawWindow(p, nullptr, nullptr, RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN | RDW_UPDATENOW);
            } else {
                InvalidateRect(nullptr, nullptr, FALSE);
            }
            DwmFlush();
            Sleep(110);
            captured = captureGdiBitBlt(srcPhysX, srcPhysY, srcPhysW, srcPhysH, outW, outH, bgra, true);
        }
        if ((!captured || isBgraNearlyAllZero(bgra)) &&
            srcPhysX == disp->physLeft && srcPhysY == disp->physTop &&
            srcPhysW == disp->physicalWidth && srcPhysH == disp->physicalHeight) {
            DxgiDuplicator dxgi;
            if (dxgi.init(disp->hMonitor)) {
                if (HWND p = orbis_stage_win::StageCoordinatorWin::instance().activePrimaryHwnd(); p && IsWindow(p)) {
                    RedrawWindow(p, nullptr, nullptr, RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN);
                } else {
                    InvalidateRect(nullptr, nullptr, FALSE);
                }
                std::vector<uint8_t> dxgiBgra;
                for (int attempt = 0; attempt < 3; ++attempt) {
                    if (dxgi.captureScaled(150, outW, outH, false, dxgiBgra) == CaptureStatus::FrameReady &&
                        !isBgraNearlyAllZero(dxgiBgra)) {
                        bgra = std::move(dxgiBgra);
                        captured = true;
                        break;
                    }
                }
            }
        }
        if (!captured || bgra.empty()) {
            writer_.sendError(id, "capture_failed");
            return;
        }

        const bool showCursor = params.find("showCursor") ? params.find("showCursor")->asBool(true) : true;
        if (showCursor) {
            compositeWin32CursorIntoBgra(bgra, outW, outH, srcPhysX, srcPhysY, srcPhysW, srcPhysH);
        }
        const bool maskSecure = params.find("maskSecureFields") ? params.find("maskSecureFields")->asBool(true) : true;
        int maskedSecureCount = 0;
        if (maskSecure) {
            maskedSecureCount = maskWinVisiblePasswordFieldsInBgra(bgra, outW, outH, srcPhysX, srcPhysY, srcPhysW, srcPhysH);
        }
        const std::string frameHash = formatHex64(computeBgraHash(bgra.data(), outW, outH, outW * 4));
        const bool wantOcr = params.find("ocr") ? params.find("ocr")->asBool(false) : false;

        const bool isPng = (fmt == "png");
        std::vector<uint8_t> encoded;
        if (!encodeBgraWithGdiplus(bgra.data(), outW, outH, outW * 4, isPng, quality, kMaxScreenshotBytes, encoded)) {
            writer_.sendError(id, "encode_failed");
            return;
        }

        JsonValue::Object res;
        res["mimeType"] = isPng ? "image/png" : "image/jpeg";
        res["dataBase64"] = base64Encode(encoded.data(), encoded.size());
        res["width"] = outW;
        res["height"] = outH;
        res["frameHash"] = frameHash;
        res["display"] = disp->toJson();
        if (maskedSecureCount > 0) {
            res["maskedSecureFields"] = maskedSecureCount;
        }
        if (wantOcr) {
            res["ocrBlocks"] = JsonValue(collectWinVisibleTextBlocks(*disp, srcPhysX, srcPhysY, srcPhysW, srcPhysH));
        }
        writer_.sendOk(id, JsonValue(std::move(res)));
    }

    void handleClipboard(const std::string& id, const JsonValue& params) {
        const std::string action = params.find("action") ? params.find("action")->asString() : "";
        if (action == "read") {
            std::string text;
            if (readClipboardUtf8(text)) {
                JsonValue::Object res;
                res["text"] = std::move(text);
                writer_.sendOk(id, JsonValue(std::move(res)));
            } else {
                writer_.sendError(id, "clipboard_read_failed");
            }
        } else if (action == "write") {
            const std::string text = params.find("text") ? params.find("text")->asString() : "";
            if (writeClipboardUtf8(text)) {
                JsonValue::Object res;
                res["text"] = text;
                writer_.sendOk(id, JsonValue(std::move(res)));
            } else {
                writer_.sendError(id, "clipboard_write_failed");
            }
        } else if (action == "write_files") {
            const auto* pathsNode = params.find("paths");
            if (!pathsNode || !pathsNode->isArray() || pathsNode->asArray().empty()) {
                writer_.sendError(id, "invalid_clipboard_paths");
                return;
            }
            std::vector<std::string> utf8Paths;
            std::vector<std::wstring> widePaths;
            for (const auto& item : pathsNode->asArray()) {
                if (!item.isString()) continue;
                const std::string raw = item.asString();
                if (raw.empty()) continue;
                const std::wstring wide = utf8ToWide(raw);
                const DWORD attrs = GetFileAttributesW(wide.c_str());
                if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0) {
                    utf8Paths.push_back(raw);
                    widePaths.push_back(wide);
                    if (widePaths.size() >= 16) break;
                }
            }
            if (widePaths.empty()) {
                writer_.sendError(id, "clipboard_file_not_found");
                return;
            }

            const bool wantPaste = params.find("paste") ? params.find("paste")->asBool(true) : true;
            std::string pasteMode = params.find("pasteMode") ? params.find("pasteMode")->asString("auto") : "auto";
            for (char& c : pasteMode) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

            const WinPasteTarget fgTarget = detectWinForegroundPasteTarget();
            const bool isFileDialogTarget =
                (fgTarget == WinPasteTarget::FileDialogPathEdit ||
                 fgTarget == WinPasteTarget::FileDialogNeedFocus);
            const bool isTerminalTarget =
                (fgTarget == WinPasteTarget::LegacyConsoleText ||
                 fgTarget == WinPasteTarget::ModernTerminalText);

            bool wroteOk = false;
            if (pasteMode == "path_text" ||
                (pasteMode == "auto" && (isFileDialogTarget || isTerminalTarget))) {
                const std::string formatted = formatWinPathsForTextPaste(utf8Paths, isFileDialogTarget);
                if (pasteMode == "auto" && fgTarget == WinPasteTarget::ModernTerminalText && widePaths.size() == 1) {
                    std::vector<uint8_t> pngBytes;
                    std::vector<uint8_t> dibBytes;
                    if (decodeImageForWinClipboard(widePaths[0], pngBytes, dibBytes)) {
                        wroteOk = writeClipboardImageWin(pngBytes, dibBytes, nullptr, &formatted);
                    }
                }
                if (!wroteOk) {
                    wroteOk = writeClipboardUtf8(formatted);
                }
            } else {
                if (widePaths.size() == 1 && fgTarget != WinPasteTarget::FileDropPreferred) {
                    std::vector<uint8_t> pngBytes;
                    std::vector<uint8_t> dibBytes;
                    if (decodeImageForWinClipboard(widePaths[0], pngBytes, dibBytes)) {
                        wroteOk = writeClipboardImageWin(pngBytes, dibBytes, nullptr, nullptr);
                    }
                }
                if (!wroteOk) {
                    wroteOk = writeClipboardHdropWin(widePaths);
                }
            }

            if (!wroteOk) {
                writer_.sendError(id, "clipboard_write_failed");
                return;
            }

            bool didPaste = false;
            if (wantPaste && pasteMode != "clipboard_only") {
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
                if (pasteMode == "auto" && fgTarget == WinPasteTarget::FileDialogNeedFocus) {
                    // Focus the standard File Open dialog's File name box (Alt+N) before Ctrl+V so pasting
                    // never copies the file into the currently browsed folder list view.
                    JsonValue::Array altMods;
                    altMods.emplace_back("alt");
                    JsonValue::Object focusEv;
                    focusEv["kind"] = "key";
                    focusEv["action"] = "press";
                    focusEv["key"] = "n";
                    focusEv["modifiers"] = JsonValue(std::move(altMods));
                    JsonValue::Array focusArr;
                    focusArr.emplace_back(std::move(focusEv));
                    int focusApplied = 0;
                    std::string focusErr;
                    inputWorker_.executeSync(JsonValue(std::move(focusArr)), focusApplied, focusErr);
                    std::this_thread::sleep_for(std::chrono::milliseconds(35));
                }
                JsonValue::Array mods;
                mods.emplace_back("ctrl");
                JsonValue::Object keyEv;
                keyEv["kind"] = "key";
                keyEv["action"] = "press";
                keyEv["key"] = "v";
                keyEv["modifiers"] = JsonValue(std::move(mods));
                JsonValue::Array evArr;
                evArr.emplace_back(std::move(keyEv));

                int applied = 0;
                std::string err;
                if (!inputWorker_.executeSync(JsonValue(std::move(evArr)), applied, err)) {
                    writer_.sendError(id, err.empty() ? "input_injection_failed" : err);
                    return;
                }
                didPaste = true;
            }

            JsonValue::Array resPaths;
            for (const auto& p : utf8Paths) resPaths.emplace_back(p);
            JsonValue::Object res;
            res["paths"] = JsonValue(std::move(resPaths));
            res["pasted"] = didPaste;
            writer_.sendOk(id, JsonValue(std::move(res)));
        } else {
            writer_.sendError(id, "invalid_clipboard_action");
        }
    }
};

// Microsoft KB 3019314: On Windows Hybrid (Optimus) laptops, if NVIDIA/AMD assigns the helper process
// to the discrete GPU, `DuplicateOutput1` / `DuplicateOutput` fails with `DXGI_ERROR_UNSUPPORTED` (0x887A0004)
// and falls back to 12 FPS CPU GDI capture. Before reading a single byte from stdin, check once whether this
// machine is a multi-GPU hybrid system hitting `DXGI_ERROR_UNSUPPORTED`; if so, persist `GpuPreference=1;`
// (power-saving compositor GPU) in `HKCU\Software\Microsoft\DirectX\UserGpuPreferences` for our executable
// path and transparently re-exec inheriting stdin/stdout under a kill-on-close Job Object.
int maybeHealOptimusHybridGpuAndReexec() {
    wchar_t reexecGuard[16]{};
    if (GetEnvironmentVariableW(L"ORBIS_HELPER_GPU_REEXEC", reexecGuard, 16) > 0) {
        return -1;
    }

    std::vector<wchar_t> exeBuf(4096, L'\0');
    const DWORD exeLen = GetModuleFileNameW(nullptr, exeBuf.data(), static_cast<DWORD>(exeBuf.size() - 1));
    if (exeLen == 0 || exeLen >= exeBuf.size() - 1) {
        return -1;
    }
    const std::wstring exePath(exeBuf.data(), exeLen);

    static constexpr const wchar_t* kGpuPrefSubkey = L"Software\\Microsoft\\DirectX\\UserGpuPreferences";
    DWORD existingBytes = 0;
    if (RegGetValueW(
            HKEY_CURRENT_USER,
            kGpuPrefSubkey,
            exePath.c_str(),
            RRF_RT_REG_SZ,
            nullptr,
            nullptr,
            &existingBytes) == ERROR_SUCCESS &&
        existingBytes > sizeof(wchar_t)) {
        return -1; // Already configured; 0.03ms fast path!
    }

    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(factory.put()))) || !factory) {
        return -1;
    }
    std::vector<UINT> hwVendors;
    for (UINT ai = 0;; ++ai) {
        ComPtr<IDXGIAdapter1> adapter;
        if (factory->EnumAdapters1(ai, adapter.put()) == DXGI_ERROR_NOT_FOUND) break;
        DXGI_ADAPTER_DESC1 adesc{};
        if (FAILED(adapter->GetDesc1(&adesc))) continue;
        if ((adesc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0 || adesc.VendorId == 0x1414 || adesc.VendorId == 0) {
            continue;
        }
        // Only count real physical iGPU/dGPU vendors (Intel 0x8086, NVIDIA 0x10DE, AMD 0x1002, Qualcomm 0x5143)
        if (adesc.VendorId == 0x8086 || adesc.VendorId == 0x10DE || adesc.VendorId == 0x1002 || adesc.VendorId == 0x5143) {
            if (std::find(hwVendors.begin(), hwVendors.end(), adesc.VendorId) == hwVendors.end()) {
                hwVendors.push_back(adesc.VendorId);
            }
        }
    }
    if (hwVendors.size() < 2) {
        return -1; // Single-GPU desktop: no Optimus hybrid routing mismatch possible.
    }

    if (!syncThreadInputDesktop(true)) {
        return -1;
    }
    const auto displays = enumerateDisplays();
    const DisplayInfo* primary = resolveDisplay("primary", displays);
    if (!primary || !primary->hMonitor) {
        return -1;
    }

    DxgiDuplicator probeDxgi;
    if (probeDxgi.init(primary->hMonitor)) {
        probeDxgi.shutdown();
        return -1; // Monitor is directly wired to the active GPU (e.g. MUX dGPU mode or desktop); keep as-is!
    }
    if (probeDxgi.lastDuplicateHr() != DXGI_ERROR_UNSUPPORTED) {
        return -1;
    }

    // Confirmed KB 3019314 Optimus Hybrid mismatch (0x887A0004): persist `GpuPreference=1;` for this binary!
    HKEY hKey = nullptr;
    if (RegCreateKeyExW(
            HKEY_CURRENT_USER,
            kGpuPrefSubkey,
            0,
            nullptr,
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            nullptr,
            &hKey,
            nullptr) != ERROR_SUCCESS ||
        !hKey) {
        return -1;
    }
    static constexpr const wchar_t kIgpuValue[] = L"GpuPreference=1;";
    const LSTATUS setSt = RegSetValueExW(
        hKey,
        exePath.c_str(),
        0,
        REG_SZ,
        reinterpret_cast<const BYTE*>(kIgpuValue),
        static_cast<DWORD>(sizeof(kIgpuValue)));
    RegCloseKey(hKey);
    if (setSt != ERROR_SUCCESS) {
        return -1;
    }

    SetEnvironmentVariableW(L"ORBIS_HELPER_GPU_REEXEC", L"1");

    HANDLE hJob = CreateJobObjectW(nullptr, nullptr);
    if (hJob) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

    PROCESS_INFORMATION pi{};
    std::wstring cmdLine = L"\"" + exePath + L"\"";
    if (!CreateProcessW(
            exePath.c_str(),
            cmdLine.data(),
            nullptr,
            nullptr,
            TRUE,
            CREATE_NO_WINDOW,
            nullptr,
            nullptr,
            &si,
            &pi)) {
        if (hJob) CloseHandle(hJob);
        return -1;
    }
    if (hJob) {
        AssignProcessToJobObject(hJob, pi.hProcess);
    }
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD exitCode = 0;
    GetExitCodeProcess(pi.hProcess, &exitCode);
    CloseHandle(pi.hProcess);
    if (hJob) CloseHandle(hJob);
    return static_cast<int>(exitCode);
}

// ── Highest-Privilege Windows Service & Session-1 Worker (CrossDesk + nnDesk Architecture) ──
//
// Why this architecture exists:
// - Windows 10/11 UIPI silently drops `SendInput` and blocks `SetCursorPos` / `SetForegroundWindow`
//   whenever the foreground window belongs to a higher Integrity Level (High-IL 0x3000 Admin apps like
//   Task Manager, Admin Terminal, installers) OR `TokenUIAccess=1` utilities (like OrbisKVM or
//   ScreenClippingHost.exe), and blocks `OpenInputDesktop("Winlogon")` on UAC prompts & Lock Screen.
// - Running `OrbisHost.exe` / `node.exe` itself as SYSTEM or Admin breaks user DPAPI credentials,
//   `~/.codex` / `~/.claude` profiles, and Medium-IL Explorer drag-and-drop.
// - Therefore, `OrbisDesktopService` runs on-demand (`SERVICE_DEMAND_START`) as `LocalSystem` in Session 0
//   with `Authenticated Users` granted `SERVICE_START`, spawns `orbis-desktop-helper.exe --session-worker`
//   into the active interactive session with `LocalSystem (0x4000) + TokenUIAccess=1`, bridges binary
//   `stdin` / `ORH stdout` over dedicated per-client SDDL-locked unidirectional pipes, and auto-stops
//   after 8s idle (`0 MB` idle RAM, `0` locked `.exe` files during updates).

static constexpr const wchar_t* kOrbisServiceName = L"OrbisDesktopService";
static constexpr const wchar_t* kOrbisServiceDisplayName = L"Orbis Remote Desktop Service";
static constexpr const wchar_t* kOrbisServiceDescription =
    L"Provides highest-privilege desktop capture, input injection, and UAC/lock-screen passthrough for Orbis Remote Desktop.";
static constexpr const wchar_t* kOrbisServiceControlPipe = L"\\\\.\\pipe\\OrbisDesktopService_v1";

std::wstring currentExecutablePathWide() {
    std::vector<wchar_t> buf(1024, L'\0');
    while (buf.size() <= 32768) {
        const DWORD len = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
        if (len == 0) return {};
        if (len < buf.size() - 1) return std::wstring(buf.data(), len);
        buf.resize(buf.size() * 2, L'\0');
    }
    return {};
}

std::wstring queryProcessImagePathWide(DWORD pid) {
    HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!hProc) return {};
    wchar_t buf[4096]{};
    DWORD len = static_cast<DWORD>(std::size(buf) - 1);
    std::wstring out;
    if (QueryFullProcessImageNameW(hProc, 0, buf, &len) && len > 0) {
        out.assign(buf, len);
    }
    CloseHandle(hProc);
    return out;
}

std::wstring normalizeWinPathForCompare(const std::wstring& raw) {
    std::wstring s = raw;
    for (wchar_t& ch : s) {
        if (ch == L'/') ch = L'\\';
    }
    while (s.size() > 3 && s.back() == L'\\') s.pop_back();
    return s;
}

bool equalsPathCaseInsensitive(const std::wstring& a, const std::wstring& b) {
    if (a.empty() || b.empty()) return false;
    const std::wstring na = normalizeWinPathForCompare(a);
    const std::wstring nb = normalizeWinPathForCompare(b);
    return _wcsicmp(na.c_str(), nb.c_str()) == 0;
}

std::wstring extractExecutableFromServiceCommand(const std::wstring& cmdLine) {
    size_t i = 0;
    while (i < cmdLine.size() && (cmdLine[i] == L' ' || cmdLine[i] == L'\t')) ++i;
    if (i >= cmdLine.size()) return {};
    if (cmdLine[i] == L'"') {
        const size_t closeQuote = cmdLine.find(L'"', i + 1);
        if (closeQuote == std::wstring::npos) return cmdLine.substr(i + 1);
        return cmdLine.substr(i + 1, closeQuote - (i + 1));
    }
    const size_t sp = cmdLine.find_first_of(L" \t", i);
    return sp == std::wstring::npos ? cmdLine.substr(i) : cmdLine.substr(i, sp - i);
}

bool tokenHasEnabledBuiltinAdminGroup(HANDLE hToken) {
    DWORD needed = 0;
    GetTokenInformation(hToken, TokenGroups, nullptr, 0, &needed);
    if (needed == 0) return false;
    std::vector<BYTE> buf(needed, 0);
    if (!GetTokenInformation(hToken, TokenGroups, buf.data(), needed, &needed)) return false;

    BYTE adminSid[SECURITY_MAX_SID_SIZE]{};
    DWORD sidSize = sizeof(adminSid);
    if (!CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, adminSid, &sidSize)) return false;

    const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(buf.data());
    for (DWORD i = 0; i < groups->GroupCount; ++i) {
        const auto& g = groups->Groups[i];
        if (!g.Sid) continue;
        const bool enabled = (g.Attributes & SE_GROUP_ENABLED) != 0 &&
                             (g.Attributes & SE_GROUP_USE_FOR_DENY_ONLY) == 0;
        if (enabled && EqualSid(g.Sid, adminSid)) {
            return true;
        }
    }
    return false;
}

void enableTokenPrivilegeBestEffort(HANDLE hToken, const wchar_t* privName) {
    LUID luid{};
    if (!LookupPrivilegeValueW(nullptr, privName, &luid)) return;
    TOKEN_PRIVILEGES tp{};
    tp.PrivilegeCount = 1;
    tp.Privileges[0].Luid = luid;
    tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    AdjustTokenPrivileges(hToken, FALSE, &tp, sizeof(tp), nullptr, nullptr);
}

bool isValidSidText(const std::wstring& sid) {
    if (sid.size() < 5 || sid.size() > 128) return false;
    if (_wcsnicmp(sid.c_str(), L"S-1-", 4) != 0) return false;
    for (wchar_t ch : sid) {
        const bool ok = (ch >= L'0' && ch <= L'9') || ch == L'-' || ch == L'S' || ch == L's';
        if (!ok) return false;
    }
    return true;
}

// CrossDesk service_host.cpp GrantCrossDeskServiceStartAccessToAuthenticatedUsers pattern:
// Allow standard interactive users (`AU`) to start and query `OrbisDesktopService` on-demand without UAC.
bool grantServiceStartAccessToAuthenticatedUsers(SC_HANDLE hService, DWORD* outErr = nullptr) {
    PACL existingDacl = nullptr;
    PACL updatedDacl = nullptr;
    PSECURITY_DESCRIPTOR sd = nullptr;
    DWORD err = GetSecurityInfo(
        hService,
        SE_SERVICE,
        DACL_SECURITY_INFORMATION,
        nullptr,
        nullptr,
        &existingDacl,
        nullptr,
        &sd);
    if (err != ERROR_SUCCESS) {
        if (outErr) *outErr = err;
        return false;
    }

    BYTE sidBuf[SECURITY_MAX_SID_SIZE]{};
    DWORD sidSize = sizeof(sidBuf);
    if (!CreateWellKnownSid(WinAuthenticatedUserSid, nullptr, sidBuf, &sidSize)) {
        err = GetLastError();
        LocalFree(sd);
        if (outErr) *outErr = err;
        return false;
    }

    EXPLICIT_ACCESSW access{};
    access.grfAccessPermissions = SERVICE_START | SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG;
    access.grfAccessMode = GRANT_ACCESS;
    access.grfInheritance = NO_INHERITANCE;
    access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    access.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
    access.Trustee.ptstrName = reinterpret_cast<LPWSTR>(sidBuf);

    err = SetEntriesInAclW(1, &access, existingDacl, &updatedDacl);
    if (err != ERROR_SUCCESS) {
        LocalFree(sd);
        if (outErr) *outErr = err;
        return false;
    }

    err = SetSecurityInfo(hService, SE_SERVICE, DACL_SECURITY_INFORMATION, nullptr, nullptr, updatedDacl, nullptr);
    LocalFree(updatedDacl);
    LocalFree(sd);
    if (outErr) *outErr = err;
    return err == ERROR_SUCCESS;
}

enum class RunningServiceImageState {
    NotRunning,
    Matches,
    Mismatch,
    Unknown,
};

struct DesktopServiceProbeInfo {
    bool installed = false;
    DWORD currentState = 0;
    DWORD processId = 0;
    bool pathMatchesSelf = false;
    bool binaryMatches = false;
    RunningServiceImageState runningImageState = RunningServiceImageState::NotRunning;
    std::wstring binaryPath;
};

bool queryRunningProcessImagePathWide(DWORD pid, std::wstring& outWin32Path) {
    outWin32Path.clear();
    if (pid == 0) return false;
    HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (hProc) {
        wchar_t runningPath[32768]{};
        DWORD runningLen = static_cast<DWORD>(std::size(runningPath));
        const BOOL ok = QueryFullProcessImageNameW(hProc, 0, runningPath, &runningLen);
        CloseHandle(hProc);
        if (ok && runningLen > 0) {
            outWin32Path.assign(runningPath, runningLen);
            return true;
        }
    }
    // Medium-IL callers cannot OpenProcess a LocalSystem Session 0 service PID directly;
    // SystemProcessIdInformation (88, Vista+) queries the kernel image NT path without a process handle
    // and maps NT device prefix (\Device\HarddiskVolumeX\...) to Win32 drive path for exact comparison.
    struct UnicodeStringNative {
        USHORT Length;
        USHORT MaximumLength;
        PWSTR Buffer;
    };
    struct SystemProcessIdInfoNative {
        PVOID ProcessId;
        UnicodeStringNative ImageName;
    };
    using NtQuerySystemInformationFn = LONG(WINAPI*)(ULONG, PVOID, ULONG, PULONG);
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    auto ntQuery = ntdll
        ? reinterpret_cast<NtQuerySystemInformationFn>(
              reinterpret_cast<void*>(GetProcAddress(ntdll, "NtQuerySystemInformation")))
        : nullptr;
    if (!ntQuery) return false;
    std::vector<wchar_t> ntBuf(2048, L'\0');
    SystemProcessIdInfoNative spi{};
    spi.ProcessId = reinterpret_cast<PVOID>(static_cast<ULONG_PTR>(pid));
    spi.ImageName.Length = 0;
    spi.ImageName.MaximumLength = static_cast<USHORT>((ntBuf.size() - 1) * sizeof(wchar_t));
    spi.ImageName.Buffer = ntBuf.data();
    ULONG retLen = 0;
    if (ntQuery(88 /* SystemProcessIdInformation */, &spi, sizeof(spi), &retLen) != 0 ||
        spi.ImageName.Length == 0) {
        return false;
    }
    const std::wstring ntPath(spi.ImageName.Buffer, spi.ImageName.Length / sizeof(wchar_t));
    wchar_t drives[512]{};
    const DWORD drivesLen = GetLogicalDriveStringsW(static_cast<DWORD>(std::size(drives) - 1), drives);
    for (const wchar_t* d = drives; drivesLen > 0 && *d != L'\0'; d += std::wcslen(d) + 1) {
        const std::wstring driveLetter(d, 2); // e.g. L"D:"
        wchar_t devTarget[1024]{};
        if (QueryDosDeviceW(driveLetter.c_str(), devTarget, static_cast<DWORD>(std::size(devTarget))) > 0) {
            const std::wstring devPrefix(devTarget);
            if (!devPrefix.empty() &&
                ntPath.size() > devPrefix.size() &&
                _wcsnicmp(ntPath.c_str(), devPrefix.c_str(), devPrefix.size()) == 0 &&
                ntPath[devPrefix.size()] == L'\\') {
                outWin32Path = driveLetter + ntPath.substr(devPrefix.size());
                return true;
            }
        }
    }
    return false;
}

DesktopServiceProbeInfo queryDesktopServiceInfo();

bool isDesktopServiceMatchingCurrentBinary() {
    const auto svc = queryDesktopServiceInfo();
    return svc.installed && svc.binaryMatches &&
           svc.runningImageState != RunningServiceImageState::Mismatch;
}

DesktopServiceProbeInfo queryDesktopServiceInfo() {
    DesktopServiceProbeInfo info{};
    const std::wstring selfExe = currentExecutablePathWide();
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return info;

    SC_HANDLE svc = OpenServiceW(scm, kOrbisServiceName, SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG);
    if (!svc) {
        CloseServiceHandle(scm);
        return info;
    }
    info.installed = true;

    SERVICE_STATUS_PROCESS ssp{};
    DWORD statusBytes = 0;
    if (QueryServiceStatusEx(
            svc,
            SC_STATUS_PROCESS_INFO,
            reinterpret_cast<LPBYTE>(&ssp),
            sizeof(ssp),
            &statusBytes)) {
        info.currentState = ssp.dwCurrentState;
        info.processId = ssp.dwProcessId;
    } else {
        SERVICE_STATUS ss{};
        if (QueryServiceStatus(svc, &ss)) {
            info.currentState = ss.dwCurrentState;
        }
    }

    if (info.currentState == 0 || info.currentState == SERVICE_STOPPED) {
        info.runningImageState = RunningServiceImageState::NotRunning;
    } else {
        std::wstring runningPath;
        if (queryRunningProcessImagePathWide(info.processId, runningPath)) {
            info.runningImageState = equalsPathCaseInsensitive(runningPath, selfExe)
                ? RunningServiceImageState::Matches
                : RunningServiceImageState::Mismatch;
        } else {
            info.runningImageState = RunningServiceImageState::Unknown;
        }
    }

    DWORD bytesNeeded = 0;
    QueryServiceConfigW(svc, nullptr, 0, &bytesNeeded);
    if (bytesNeeded > 0 && bytesNeeded <= 65536) {
        std::vector<BYTE> cfgBuf(bytesNeeded, 0);
        auto* cfg = reinterpret_cast<QUERY_SERVICE_CONFIGW*>(cfgBuf.data());
        if (QueryServiceConfigW(svc, cfg, bytesNeeded, &bytesNeeded) && cfg->lpBinaryPathName) {
            info.binaryPath = extractExecutableFromServiceCommand(cfg->lpBinaryPathName);
            info.pathMatchesSelf = equalsPathCaseInsensitive(info.binaryPath, selfExe);
            info.binaryMatches =
                info.pathMatchesSelf &&
                cfg->dwStartType == SERVICE_DEMAND_START;
        }
    }

    CloseServiceHandle(svc);
    CloseServiceHandle(scm);
    return info;
}

bool waitServiceStoppedBounded(SC_HANDLE svc, DWORD maxWaitMs = 12000) {
    SERVICE_STATUS ss{};
    if (!QueryServiceStatus(svc, &ss)) return false;
    if (ss.dwCurrentState == SERVICE_STOPPED) return true;
    if (ss.dwCurrentState != SERVICE_STOP_PENDING) {
        ControlService(svc, SERVICE_CONTROL_STOP, &ss);
    }
    const ULONGLONG deadline = GetTickCount64() + maxWaitMs;
    while (GetTickCount64() < deadline) {
        if (!QueryServiceStatus(svc, &ss)) return false;
        if (ss.dwCurrentState == SERVICE_STOPPED) return true;
        Sleep(200);
    }
    return QueryServiceStatus(svc, &ss) && ss.dwCurrentState == SERVICE_STOPPED;
}

int installOrUpdateDesktopService(bool quiet = false) {
    const std::wstring exePath = currentExecutablePathWide();
    if (exePath.empty()) {
        if (!quiet) std::fprintf(stderr, "Failed to resolve executable path\n");
        return 1;
    }
    const std::wstring cmdLine = L"\"" + exePath + L"\" --run-service";

    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE);
    if (!scm) {
        const DWORD err = GetLastError();
        if (!quiet) std::fprintf(stderr, "OpenSCManagerW failed (error=%lu, administrator required)\n", err);
        return static_cast<int>(err ? err : 5);
    }

    SC_HANDLE svc = OpenServiceW(
        scm,
        kOrbisServiceName,
        SERVICE_QUERY_CONFIG | SERVICE_CHANGE_CONFIG | SERVICE_QUERY_STATUS | SERVICE_STOP |
            READ_CONTROL | WRITE_DAC);
    if (svc) {
        // Stop any running older instance before updating binary path so upgrades swap cleanly.
        waitServiceStoppedBounded(svc, 10000);
        if (!ChangeServiceConfigW(
                svc,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_DEMAND_START,
                SERVICE_ERROR_NORMAL,
                cmdLine.c_str(),
                nullptr,
                nullptr,
                nullptr,
                L"LocalSystem",
                L"",
                kOrbisServiceDisplayName)) {
            const DWORD err = GetLastError();
            if (!quiet) std::fprintf(stderr, "ChangeServiceConfigW failed (error=%lu)\n", err);
            CloseServiceHandle(svc);
            CloseServiceHandle(scm);
            return static_cast<int>(err ? err : 1);
        }
    } else {
        svc = CreateServiceW(
            scm,
            kOrbisServiceName,
            kOrbisServiceDisplayName,
            SERVICE_ALL_ACCESS,
            SERVICE_WIN32_OWN_PROCESS,
            SERVICE_DEMAND_START,
            SERVICE_ERROR_NORMAL,
            cmdLine.c_str(),
            nullptr,
            nullptr,
            nullptr,
            nullptr,
            nullptr);
        if (!svc) {
            const DWORD err = GetLastError();
            if (!quiet) std::fprintf(stderr, "CreateServiceW failed (error=%lu)\n", err);
            CloseServiceHandle(scm);
            return static_cast<int>(err ? err : 1);
        }
    }

    SERVICE_DESCRIPTIONW desc{};
    desc.lpDescription = const_cast<LPWSTR>(kOrbisServiceDescription);
    ChangeServiceConfig2W(svc, SERVICE_CONFIG_DESCRIPTION, &desc);

    DWORD aclErr = 0;
    if (!grantServiceStartAccessToAuthenticatedUsers(svc, &aclErr)) {
        if (!quiet) std::fprintf(stderr, "Warning: grantServiceStartAccessToAuthenticatedUsers failed (error=%lu)\n", aclErr);
    }

    CloseServiceHandle(svc);
    CloseServiceHandle(scm);
    return 0;
}

bool runHiddenSystemCommandBounded(const std::wstring& exePath, const std::wstring& args, DWORD timeoutMs = 10000, DWORD* outExitCode = nullptr) {
    if (outExitCode) *outExitCode = static_cast<DWORD>(-1);
    if (exePath.empty()) return false;
    std::wstring cmdLine = L"\"" + exePath + L"\" " + args;
    std::vector<wchar_t> mutableCmd(cmdLine.begin(), cmdLine.end());
    mutableCmd.push_back(L'\0');

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(
            exePath.c_str(),
            mutableCmd.data(),
            nullptr,
            nullptr,
            FALSE,
            CREATE_NO_WINDOW,
            nullptr,
            nullptr,
            &si,
            &pi)) {
        return false;
    }
    CloseHandle(pi.hThread);
    if (WaitForSingleObject(pi.hProcess, timeoutMs) == WAIT_TIMEOUT) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        return false;
    }
    DWORD exitCode = 1;
    const BOOL gotCode = GetExitCodeProcess(pi.hProcess, &exitCode);
    CloseHandle(pi.hProcess);
    if (outExitCode && gotCode) *outExitCode = exitCode;
    return gotCode && exitCode == 0;
}

std::wstring resolveBundledRuntimeNodeExePath() {
    const std::wstring exePath = currentExecutablePathWide();
    const size_t sep = exePath.find_last_of(L"\\/");
    if (sep == std::wstring::npos) return L"";
    return orbis_win_cam::canonicalizeWinPath(exePath.substr(0, sep) + L"\\runtime\\node\\node.exe");
}

void deleteUdpP2pFirewallRuleForCurrentAppBestEffort() {
    const std::wstring nodeExe = resolveBundledRuntimeNodeExePath();
    if (nodeExe.empty()) return;
    wchar_t sysDir[MAX_PATH]{};
    const UINT sysLen = GetSystemDirectoryW(sysDir, MAX_PATH);
    if (sysLen == 0 || sysLen >= MAX_PATH) return;
    const std::wstring netshExe = std::wstring(sysDir, sysLen) + L"\\netsh.exe";

    runHiddenSystemCommandBounded(
        netshExe,
        L"advfirewall firewall delete rule name=\"Orbis Host UDP P2P\" program=\"" + nodeExe + L"\"");
}

bool hasUdpP2pFirewallRuleForCurrentApp() {
    const std::wstring expectedNode = resolveBundledRuntimeNodeExePath();
    if (expectedNode.empty()) return false;

    HKEY rulesKey = nullptr;
    if (RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            L"SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules",
            0,
            KEY_READ | KEY_WOW64_64KEY,
            &rulesKey) != ERROR_SUCCESS || !rulesKey) {
        return false;
    }
    bool found = false;
    for (DWORD idx = 0;; ++idx) {
        wchar_t valName[256] = {};
        DWORD valNameLen = 256;
        DWORD valType = 0;
        DWORD dataBytes = 0;
        const LONG rc = RegEnumValueW(rulesKey, idx, valName, &valNameLen, nullptr, &valType, nullptr, &dataBytes);
        if (rc == ERROR_NO_MORE_ITEMS) break;
        if (rc != ERROR_SUCCESS || valType != REG_SZ || dataBytes < sizeof(wchar_t) || dataBytes > 32768) continue;
        std::vector<wchar_t> dataBuf((dataBytes / sizeof(wchar_t)) + 2, L'\0');
        valNameLen = 256;
        if (RegEnumValueW(rulesKey, idx, valName, &valNameLen, nullptr, &valType, reinterpret_cast<LPBYTE>(dataBuf.data()), &dataBytes) != ERROR_SUCCESS) {
            continue;
        }
        const std::wstring rule(dataBuf.data());
        if (rule.find(L"|Name=Orbis Host UDP P2P|") == std::wstring::npos) continue;
        const size_t appPos = rule.find(L"|App=");
        if (appPos == std::wstring::npos) continue;
        const size_t valStart = appPos + 5;
        const size_t valEnd = rule.find(L'|', valStart);
        const std::wstring ruleApp = orbis_win_cam::canonicalizeWinPath(
            valEnd == std::wstring::npos ? rule.substr(valStart) : rule.substr(valStart, valEnd - valStart));
        if (!ruleApp.empty() && _wcsicmp(ruleApp.c_str(), expectedNode.c_str()) == 0) {
            found = true;
            break;
        }
    }
    RegCloseKey(rulesKey);
    return found;
}

bool ensureUdpP2pFirewallRuleForCurrentApp(bool quiet = false) {
    const std::wstring nodeExe = resolveBundledRuntimeNodeExePath();
    if (nodeExe.empty() || !orbis_win_cam::fileExistsOnDisk(nodeExe)) {
        return true;
    }
    if (hasUdpP2pFirewallRuleForCurrentApp()) {
        return true;
    }
    wchar_t sysDir[MAX_PATH]{};
    const UINT sysLen = GetSystemDirectoryW(sysDir, MAX_PATH);
    if (sysLen == 0 || sysLen >= MAX_PATH) return false;
    const std::wstring netshExe = std::wstring(sysDir, sysLen) + L"\\netsh.exe";

    DWORD addExitCode = 1;
    const bool ranOk = runHiddenSystemCommandBounded(
        netshExe,
        L"advfirewall firewall add rule name=\"Orbis Host UDP P2P\" dir=in action=allow program=\"" +
            nodeExe + L"\" protocol=UDP edge=yes profile=any",
        10000,
        &addExitCode);
    const bool verified = ranOk && hasUdpP2pFirewallRuleForCurrentApp();
    if (!verified && !quiet) {
        std::fprintf(stderr, "Failed to configure Orbis Host UDP P2P firewall rule (exit=%lu)\n", static_cast<unsigned long>(addExitCode));
    }
    return verified;
}

bool isServicePositivelyOwnedByCurrentApp(const DesktopServiceProbeInfo& svc) {
    if (!svc.installed) return false;
    if (svc.pathMatchesSelf) return true;
    return svc.binaryPath.empty();
}

bool isWindowsSystemProvisioned() {
    const auto svc = queryDesktopServiceInfo();
    if (!svc.installed || !svc.binaryMatches ||
        svc.runningImageState == RunningServiceImageState::Mismatch ||
        !orbis_stage_win::isStageIddAdapterInstalled()) {
        return false;
    }
    const std::wstring nodeExe = resolveBundledRuntimeNodeExePath();
    if (!nodeExe.empty() && orbis_win_cam::fileExistsOnDisk(nodeExe)) {
        if (!hasUdpP2pFirewallRuleForCurrentApp()) {
            return false;
        }
    }
    const std::wstring camDll = orbis_win_cam::WinVirtualCameraController::resolveBundledCameraDllPath();
    if (!camDll.empty() && orbis_win_cam::fileExistsOnDisk(camDll)) {
        if (!orbis_win_cam::WinVirtualCameraController::isVirtualCameraMachineProvisioned(camDll)) {
            return false;
        }
    }
    return true;
}

bool needsMachineUnprovisionForCurrentApp() {
    const auto svc = queryDesktopServiceInfo();
    if (isServicePositivelyOwnedByCurrentApp(svc)) {
        return true;
    }
    if (orbis_win_cam::WinVirtualCameraController::doesMachineHiveNeedUnprovisionForBundledDll()) {
        return true;
    }
    if (hasUdpP2pFirewallRuleForCurrentApp()) {
        return true;
    }
    return false;
}

int provisionWindowsSystem(bool quiet = false) {
    const auto& self = getSelfPrivilege();
    if (self.integrityRid < SECURITY_MANDATORY_HIGH_RID) {
        if (!quiet) {
            std::fprintf(stderr, "provision-system requires Administrator privileges\n");
        }
        return static_cast<int>(ERROR_ACCESS_DENIED);
    }
    int firstFailureRc = 0;
    const auto svc = queryDesktopServiceInfo();
    const bool serviceUpToDate =
        svc.installed &&
        svc.binaryMatches &&
        (svc.runningImageState == RunningServiceImageState::NotRunning ||
         svc.runningImageState == RunningServiceImageState::Matches);
    if (!serviceUpToDate) {
        const int svcRc = installOrUpdateDesktopService(quiet);
        if (svcRc != 0 && firstFailureRc == 0) {
            firstFailureRc = svcRc;
        }
    }
    if (!orbis_stage_win::isStageIddAdapterInstalled()) {
        const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const int drvRc = orbis_stage_win::installStageIddDriverCli(quiet);
        if (SUCCEEDED(hr)) {
            CoUninitialize();
        }
        if (drvRc != 0 && firstFailureRc == 0) {
            firstFailureRc = drvRc;
        }
    }
    // Firewall and HKLM virtual camera registration do not depend on SudoVDA driver acceptance;
    // always execute them independently before reporting aggregated status.
    if (!ensureUdpP2pFirewallRuleForCurrentApp(quiet) && firstFailureRc == 0) {
        firstFailureRc = 1;
    }
    const std::wstring camDll = orbis_win_cam::WinVirtualCameraController::resolveBundledCameraDllPath();
    if (!camDll.empty() && orbis_win_cam::fileExistsOnDisk(camDll)) {
        std::string camErr;
        if (!orbis_win_cam::WinVirtualCameraController::ensureVirtualCameraMachineRegistered(&camErr)) {
            if (!quiet) {
                std::fprintf(stderr, "Failed to register OrbisVirtualCamera.dll (%s)\n", camErr.c_str());
            }
            if (firstFailureRc == 0) {
                firstFailureRc = 1;
            }
        }
    }
    return firstFailureRc;
}

enum class IdleStopPipeOutcome {
    Stopping,
    WorkersActive,
    Unauthorized,
    UnrecognizedResponse,
    Unreachable,
};

IdleStopPipeOutcome requestIdleServiceStopViaPipe() {
    HANDLE hCtrl = CreateFileW(
        kOrbisServiceControlPipe,
        GENERIC_READ | GENERIC_WRITE,
        0,
        nullptr,
        OPEN_EXISTING,
        0,
        nullptr);
    if (hCtrl == INVALID_HANDLE_VALUE) {
        if (GetLastError() == ERROR_PIPE_BUSY && WaitNamedPipeW(kOrbisServiceControlPipe, 200)) {
            hCtrl = CreateFileW(
                kOrbisServiceControlPipe,
                GENERIC_READ | GENERIC_WRITE,
                0,
                nullptr,
                OPEN_EXISTING,
                0,
                nullptr);
        }
    }
    if (hCtrl == INVALID_HANDLE_VALUE) return IdleStopPipeOutcome::Unreachable;

    DWORD pipeMode = PIPE_READMODE_MESSAGE;
    SetNamedPipeHandleState(hCtrl, &pipeMode, nullptr, nullptr);

    static constexpr const char kStopIdleReq[] = "stop_if_idle";
    DWORD written = 0;
    const BOOL writeOk = WriteFile(hCtrl, kStopIdleReq, sizeof(kStopIdleReq) - 1, &written, nullptr);
    char respBuf[256]{};
    DWORD nRead = 0;
    const BOOL readOk = writeOk && ReadFile(hCtrl, respBuf, sizeof(respBuf) - 1, &nRead, nullptr);
    CloseHandle(hCtrl);
    if (!readOk || nRead == 0) return IdleStopPipeOutcome::Unreachable;

    const std::string_view resp(respBuf, nRead);
    if (resp.find("\"stopping\":true") != std::string_view::npos) {
        return IdleStopPipeOutcome::Stopping;
    }
    if (resp.find("\"workers_active\"") != std::string_view::npos) {
        return IdleStopPipeOutcome::WorkersActive;
    }
    if (resp.find("\"unauthorized_pipe_client\"") != std::string_view::npos) {
        return IdleStopPipeOutcome::Unauthorized;
    }
    return IdleStopPipeOutcome::UnrecognizedResponse;
}

int stopDesktopService(bool quiet = false) {
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return 0;
    SC_HANDLE svc = OpenServiceW(scm, kOrbisServiceName, SERVICE_STOP | SERVICE_QUERY_STATUS);
    if (!svc) {
        const DWORD err = GetLastError();
        if (err == ERROR_SERVICE_DOES_NOT_EXIST) {
            CloseServiceHandle(scm);
            return 0;
        }
        if (err == ERROR_ACCESS_DENIED) {
            const auto probe = queryDesktopServiceInfo();
            SC_HANDLE querySvc = OpenServiceW(scm, kOrbisServiceName, SERVICE_QUERY_STATUS);
            if (!querySvc) {
                CloseServiceHandle(scm);
                return static_cast<int>(err);
            }
            SERVICE_STATUS ss{};
            if (QueryServiceStatus(querySvc, &ss) && ss.dwCurrentState == SERVICE_STOPPED) {
                CloseServiceHandle(querySvc);
                CloseServiceHandle(scm);
                return 0;
            }
            if (!probe.binaryMatches) {
                CloseServiceHandle(querySvc);
                CloseServiceHandle(scm);
                return static_cast<int>(ERROR_ACCESS_DENIED);
            }
            // Only send stop_if_idle when the live service process is verified to be running our current on-disk binary;
            // pre-0.1.38 services treated all control-pipe requests as session-worker spawn requests.
            if (probe.runningImageState == RunningServiceImageState::Matches) {
                const auto outcome = requestIdleServiceStopViaPipe();
                if (outcome == IdleStopPipeOutcome::WorkersActive ||
                    outcome == IdleStopPipeOutcome::Unauthorized) {
                    CloseServiceHandle(querySvc);
                    CloseServiceHandle(scm);
                    if (!quiet) {
                        std::fprintf(stderr, "OrbisDesktopService refused non-admin stop (active workers or unauthorized)\n");
                    }
                    return 1;
                }
            }
            const ULONGLONG deadline = GetTickCount64() + 9500;
            bool stopped = false;
            while (GetTickCount64() < deadline) {
                if (!QueryServiceStatus(querySvc, &ss)) break;
                if (ss.dwCurrentState == SERVICE_STOPPED) {
                    stopped = true;
                    break;
                }
                Sleep(100);
            }
            CloseServiceHandle(querySvc);
            CloseServiceHandle(scm);
            if (!stopped && !quiet) {
                std::fprintf(stderr, "Timed out waiting for idle OrbisDesktopService to stop\n");
            }
            return stopped ? 0 : 1;
        }
        CloseServiceHandle(scm);
        return static_cast<int>(err);
    }
    const bool stopped = waitServiceStoppedBounded(svc, 12000);
    if (!stopped && !quiet) {
        std::fprintf(stderr, "Timed out waiting for OrbisDesktopService to stop\n");
    }
    CloseServiceHandle(svc);
    CloseServiceHandle(scm);
    return stopped ? 0 : 1;
}

int uninstallDesktopService(bool quiet = false) {
    const auto probe = queryDesktopServiceInfo();
    if (!probe.installed) {
        return 0;
    }
    if (!isServicePositivelyOwnedByCurrentApp(probe)) {
        if (!quiet) {
            std::fprintf(stderr, "Skipping OrbisDesktopService uninstall: service is registered to another Orbis directory\n");
        }
        return 0;
    }
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) {
        const DWORD err = GetLastError();
        if (!quiet) std::fprintf(stderr, "OpenSCManagerW failed (error=%lu)\n", err);
        return static_cast<int>(err ? err : 5);
    }
    SC_HANDLE svc = OpenServiceW(scm, kOrbisServiceName, SERVICE_STOP | SERVICE_QUERY_STATUS | DELETE);
    if (!svc) {
        const DWORD err = GetLastError();
        CloseServiceHandle(scm);
        if (err == ERROR_SERVICE_DOES_NOT_EXIST) return 0;
        if (!quiet) std::fprintf(stderr, "OpenServiceW failed (error=%lu)\n", err);
        return static_cast<int>(err ? err : 1);
    }
    if (!waitServiceStoppedBounded(svc, 12000)) {
        if (!quiet) std::fprintf(stderr, "Timed out stopping OrbisDesktopService before uninstall\n");
        CloseServiceHandle(svc);
        CloseServiceHandle(scm);
        return 1;
    }
    const BOOL delOk = DeleteService(svc);
    const DWORD delErr = delOk ? 0 : GetLastError();
    CloseServiceHandle(svc);
    CloseServiceHandle(scm);
    if (!delOk && delErr != ERROR_SERVICE_MARKED_FOR_DELETE) {
        if (!quiet) std::fprintf(stderr, "DeleteService failed (error=%lu)\n", delErr);
        return static_cast<int>(delErr ? delErr : 1);
    }
    return 0;
}

int unprovisionWindowsSystem(bool quiet = false) {
    const auto& self = getSelfPrivilege();
    if (self.integrityRid < SECURITY_MANDATORY_HIGH_RID) {
        if (!quiet) {
            std::fprintf(stderr, "unprovision-system requires Administrator privileges\n");
        }
        return static_cast<int>(ERROR_ACCESS_DENIED);
    }

    const auto svcProbe = queryDesktopServiceInfo();
    const bool ownsServiceOrNoService = !svcProbe.installed || isServicePositivelyOwnedByCurrentApp(svcProbe);

    deleteUdpP2pFirewallRuleForCurrentAppBestEffort();

    int finalRc = 0;
    std::string camErr;
    if (!orbis_win_cam::WinVirtualCameraController::unregisterBundledVirtualCameraDll(&camErr)) {
        if (!quiet) {
            std::fprintf(stderr, "Failed to unregister OrbisVirtualCamera.dll (%s)\n", camErr.c_str());
        }
        finalRc = 1;
    }

    if (ownsServiceOrNoService) {
        const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const int drvRc = orbis_stage_win::uninstallStageIddDriverCli(quiet);
        if (SUCCEEDED(hr)) {
            CoUninitialize();
        }
        if (drvRc != 0 && !quiet) {
            std::fprintf(stderr, "uninstallStageIddDriverCli returned %d\n", drvRc);
        }

        const int svcRc = uninstallDesktopService(quiet);
        if (svcRc != 0) {
            finalRc = svcRc;
        }
    }
    return finalRc;
}

const char* serviceStateToString(DWORD st) {
    switch (st) {
        case SERVICE_STOPPED: return "stopped";
        case SERVICE_START_PENDING: return "start_pending";
        case SERVICE_STOP_PENDING: return "stop_pending";
        case SERVICE_RUNNING: return "running";
        case SERVICE_CONTINUE_PENDING: return "continue_pending";
        case SERVICE_PAUSE_PENDING: return "pause_pending";
        case SERVICE_PAUSED: return "paused";
        default: return "unknown";
    }
}

int printPrivilegeStatusJson() {
    const auto& self = getSelfPrivilege();
    DWORD sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &sessionId);
    std::wstring sid;
    HANDLE hTok = nullptr;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &hTok) && hTok) {
        sid = queryTokenUserSidString(hTok);
        CloseHandle(hTok);
    }
    const bool isSystem = (_wcsicmp(sid.c_str(), L"S-1-5-18") == 0);
    const auto svc = queryDesktopServiceInfo();

    JsonValue::Object out;
    out["ok"] = true;
    out["selfIntegrityRid"] = static_cast<int>(self.integrityRid);
    out["selfUiAccess"] = self.uiAccess;
    out["isLocalSystem"] = isSystem;
    out["sessionId"] = static_cast<int>(sessionId);
    out["userSid"] = wideToUtf8(sid);
    const bool stageDriverInstalled = orbis_stage_win::isStageIddAdapterInstalled();
    out["serviceInstalled"] = svc.installed;
    out["serviceState"] = serviceStateToString(svc.currentState);
    out["serviceBinaryMatches"] = svc.binaryMatches;
    out["serviceBinaryPath"] = wideToUtf8(svc.binaryPath);
    out["stageDriverInstalled"] = stageDriverInstalled;
    out["systemProvisioned"] = (svc.installed && svc.binaryMatches && stageDriverInstalled);
    if (self.integrityRid >= SECURITY_MANDATORY_SYSTEM_RID) {
        out["effectiveMode"] = "direct_system";
    } else if (svc.installed && svc.binaryMatches) {
        out["effectiveMode"] = "service_system_uiaccess";
    } else if (self.integrityRid >= SECURITY_MANDATORY_HIGH_RID) {
        out["effectiveMode"] = self.uiAccess ? "direct_high_uiaccess" : "auto_install_service_on_launch";
    } else {
        out["effectiveMode"] = "direct_medium_fallback";
    }

    const std::string json = serializeJson(JsonValue(std::move(out)));
    std::printf("%s\n", json.c_str());
    std::fflush(stdout);
    return 0;
}

std::wstring generateRandomHexNonce() {
    GUID guid{};
    if (FAILED(CoCreateGuid(&guid))) {
        guid.Data1 = GetCurrentProcessId() ^ static_cast<DWORD>(GetTickCount64());
        guid.Data2 = static_cast<WORD>(GetCurrentThreadId());
        guid.Data3 = static_cast<WORD>(GetTickCount64() >> 16);
    }
    wchar_t buf[48]{};
    std::swprintf(
        buf,
        std::size(buf),
        L"%08lx%04x%04x%02x%02x%02x%02x%02x%02x%02x%02x",
        static_cast<unsigned long>(guid.Data1),
        static_cast<unsigned int>(guid.Data2),
        static_cast<unsigned int>(guid.Data3),
        static_cast<unsigned int>(guid.Data4[0]),
        static_cast<unsigned int>(guid.Data4[1]),
        static_cast<unsigned int>(guid.Data4[2]),
        static_cast<unsigned int>(guid.Data4[3]),
        static_cast<unsigned int>(guid.Data4[4]),
        static_cast<unsigned int>(guid.Data4[5]),
        static_cast<unsigned int>(guid.Data4[6]),
        static_cast<unsigned int>(guid.Data4[7]));
    return std::wstring(buf);
}

// nnDesk win_session.rs `spawn_worker_in_session` + CrossDesk `CreateSessionSystemToken` pattern:
// Duplicates the Session-0 `LocalSystem` token, binds `TokenSessionId` to the active console/interactive
// session, enables `TokenUIAccess = 1`, and launches `--session-worker` in `winsta0\default`.
bool spawnSessionSystemWorker(
    DWORD targetSessionId,
    const std::wstring& nonce,
    DWORD clientPid,
    const std::wstring& clientSid,
    HANDLE& outProcess,
    DWORD& outWorkerPid,
    DWORD& outError) {
    outProcess = nullptr;
    outWorkerPid = 0;
    outError = 0;

    const std::wstring exePath = currentExecutablePathWide();
    if (exePath.empty() || !isValidSidText(clientSid)) {
        outError = ERROR_INVALID_PARAMETER;
        return false;
    }

    HANDLE procToken = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &procToken) || !procToken) {
        outError = GetLastError();
        return false;
    }
    enableTokenPrivilegeBestEffort(procToken, SE_TCB_NAME);
    enableTokenPrivilegeBestEffort(procToken, SE_ASSIGNPRIMARYTOKEN_NAME);
    enableTokenPrivilegeBestEffort(procToken, SE_INCREASE_QUOTA_NAME);

    HANDLE primaryToken = nullptr;
    const BOOL dupOk = DuplicateTokenEx(
        procToken,
        TOKEN_ALL_ACCESS,
        nullptr,
        SecurityImpersonation,
        TokenPrimary,
        &primaryToken);
    CloseHandle(procToken);
    if (!dupOk || !primaryToken) {
        outError = GetLastError();
        return false;
    }

    enableTokenPrivilegeBestEffort(primaryToken, SE_TCB_NAME);
    enableTokenPrivilegeBestEffort(primaryToken, SE_ASSIGNPRIMARYTOKEN_NAME);
    enableTokenPrivilegeBestEffort(primaryToken, SE_INCREASE_QUOTA_NAME);

    if (!SetTokenInformation(primaryToken, TokenSessionId, &targetSessionId, sizeof(targetSessionId))) {
        outError = GetLastError();
        CloseHandle(primaryToken);
        return false;
    }

    // Enable TokenUIAccess = 1 under LocalSystem SeTcbPrivilege so even Windows UIAccess overlays
    // (OrbisKVM, ScreenClippingHost.exe, On-Screen Keyboard, WinUI Z-band windows) receive input freely!
    DWORD uiAccess = 1;
    SetTokenInformation(primaryToken, TokenUIAccess, &uiAccess, sizeof(uiAccess));

    std::wstring cmdLine = L"\"" + exePath + L"\" --session-worker " + nonce + L" " +
                           std::to_wstring(clientPid) + L" " + clientSid;
    wchar_t desktopName[] = L"winsta0\\default";
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.lpDesktop = desktopName;
    PROCESS_INFORMATION pi{};

    const BOOL created = CreateProcessAsUserW(
        primaryToken,
        exePath.c_str(),
        cmdLine.data(),
        nullptr,
        nullptr,
        FALSE,
        CREATE_NO_WINDOW,
        nullptr,
        nullptr,
        &si,
        &pi);
    outError = created ? 0 : GetLastError();
    CloseHandle(primaryToken);
    if (pi.hThread) CloseHandle(pi.hThread);
    if (!created) {
        if (pi.hProcess) CloseHandle(pi.hProcess);
        return false;
    }
    outProcess = pi.hProcess;
    outWorkerPid = pi.dwProcessId;
    return true;
}

class OrbisDesktopServiceRuntime {
public:
    static OrbisDesktopServiceRuntime& instance() {
        static OrbisDesktopServiceRuntime sInst;
        return sInst;
    }

    int runFromScm() {
        SERVICE_TABLE_ENTRYW table[] = {
            {const_cast<LPWSTR>(kOrbisServiceName), &OrbisDesktopServiceRuntime::serviceMainThunk},
            {nullptr, nullptr}};
        if (!StartServiceCtrlDispatcherW(table)) {
            return static_cast<int>(GetLastError());
        }
        return 0;
    }

private:
    SERVICE_STATUS_HANDLE statusHandle_ = nullptr;
    SERVICE_STATUS status_{};
    HANDLE stopEvent_ = nullptr;

    static void WINAPI serviceMainThunk(DWORD argc, LPWSTR* argv) {
        ULONGLONG idleTimeoutMs = 8000;
        for (DWORD i = 1; i < argc && argv && argv[i]; ++i) {
            static constexpr const wchar_t* kPrefix = L"--idle-timeout-ms=";
            if (_wcsnicmp(argv[i], kPrefix, 18) == 0) {
                const unsigned long parsed = std::wcstoul(argv[i] + 18, nullptr, 10);
                if (parsed >= 1000 && parsed <= 120000) {
                    idleTimeoutMs = static_cast<ULONGLONG>(parsed);
                }
            }
        }
        instance().serviceMain(idleTimeoutMs);
    }

    static DWORD WINAPI controlHandlerThunk(DWORD control, DWORD, LPVOID, LPVOID ctx) {
        auto* self = static_cast<OrbisDesktopServiceRuntime*>(ctx);
        if (!self) return ERROR_CALL_NOT_IMPLEMENTED;
        switch (control) {
            case SERVICE_CONTROL_INTERROGATE:
                self->reportStatus(self->status_.dwCurrentState, NO_ERROR, 0);
                return NO_ERROR;
            case SERVICE_CONTROL_STOP:
            case SERVICE_CONTROL_SHUTDOWN:
                self->reportStatus(SERVICE_STOP_PENDING, NO_ERROR, 10000);
                if (self->stopEvent_) SetEvent(self->stopEvent_);
                return NO_ERROR;
            default:
                return ERROR_CALL_NOT_IMPLEMENTED;
        }
    }

    void reportStatus(DWORD state, DWORD exitCode, DWORD waitHintMs) {
        if (!statusHandle_) return;
        status_.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
        status_.dwCurrentState = state;
        status_.dwWin32ExitCode = exitCode;
        status_.dwWaitHint = waitHintMs;
        status_.dwControlsAccepted = (state == SERVICE_RUNNING)
            ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN)
            : 0;
        SetServiceStatus(statusHandle_, &status_);
    }

    bool verifyControlPipeClient(HANDLE hPipe, DWORD& outClientPid, DWORD& outSessionId, std::wstring& outSid) {
        ULONG clientPid = 0;
        if (!GetNamedPipeClientProcessId(hPipe, &clientPid) || clientPid == 0) return false;
        outClientPid = static_cast<DWORD>(clientPid);

        // Caller MUST be the exact same `orbis-desktop-helper.exe` binary as this service.
        const std::wstring selfExe = currentExecutablePathWide();
        const std::wstring callerExe = queryProcessImagePathWide(outClientPid);
        if (!equalsPathCaseInsensitive(selfExe, callerExe)) {
            return false;
        }

        DWORD clientSession = 0xFFFFFFFFu;
        if (!ProcessIdToSessionId(outClientPid, &clientSession) ||
            clientSession == 0 || clientSession == 0xFFFFFFFFu) {
            return false;
        }
        outSessionId = clientSession;

        HANDLE hClientProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, outClientPid);
        if (!hClientProc) return false;
        HANDLE hClientTok = nullptr;
        const BOOL tokOk = OpenProcessToken(hClientProc, TOKEN_QUERY, &hClientTok);
        CloseHandle(hClientProc);
        if (!tokOk || !hClientTok) return false;

        outSid = queryTokenUserSidString(hClientTok);
        const bool isAdmin = tokenHasEnabledBuiltinAdminGroup(hClientTok);
        CloseHandle(hClientTok);
        if (!isValidSidText(outSid)) return false;

        if (_wcsicmp(outSid.c_str(), L"S-1-5-18") == 0 || isAdmin) {
            return true;
        }

        // Standard interactive user: verify SID matches the logged-in user of that session.
        HANDLE hSessionUserTok = nullptr;
        if (WTSQueryUserToken(clientSession, &hSessionUserTok) && hSessionUserTok) {
            const std::wstring sessionUserSid = queryTokenUserSidString(hSessionUserTok);
            CloseHandle(hSessionUserTok);
            if (!sessionUserSid.empty() && _wcsicmp(sessionUserSid.c_str(), outSid.c_str()) == 0) {
                return true;
            }
        }
        return false;
    }

    static bool overlappedTransferWithTimeout(
        HANDLE hPipe,
        HANDLE hEvent,
        bool isWrite,
        void* buffer,
        DWORD len,
        DWORD timeoutMs,
        DWORD& outBytes) {
        outBytes = 0;
        OVERLAPPED ov{};
        ResetEvent(hEvent);
        ov.hEvent = hEvent;
        BOOL ok = isWrite
            ? WriteFile(hPipe, buffer, len, &outBytes, &ov)
            : ReadFile(hPipe, buffer, len, &outBytes, &ov);
        if (!ok) {
            const DWORD err = GetLastError();
            if (err != ERROR_IO_PENDING) return false;
            if (WaitForSingleObject(hEvent, timeoutMs) != WAIT_OBJECT_0) {
                CancelIoEx(hPipe, &ov);
                DWORD ignored = 0;
                GetOverlappedResult(hPipe, &ov, &ignored, TRUE);
                return false;
            }
            if (!GetOverlappedResult(hPipe, &ov, &outBytes, FALSE)) return false;
        }
        return outBytes > 0;
    }

    void serviceMain(ULONGLONG idleAutoStopMs = 8000) {
        statusHandle_ = RegisterServiceCtrlHandlerExW(
            kOrbisServiceName,
            &OrbisDesktopServiceRuntime::controlHandlerThunk,
            this);
        if (!statusHandle_) return;
        reportStatus(SERVICE_START_PENDING, NO_ERROR, 3000);

        stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!stopEvent_) {
            reportStatus(SERVICE_STOPPED, GetLastError(), 0);
            return;
        }

        PSECURITY_DESCRIPTOR pipeSd = nullptr;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
                L"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)",
                SDDL_REVISION_1,
                &pipeSd,
                nullptr)) {
            const DWORD err = GetLastError();
            CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
            reportStatus(SERVICE_STOPPED, err, 0);
            return;
        }
        SECURITY_ATTRIBUTES pipeSa{sizeof(SECURITY_ATTRIBUTES), pipeSd, FALSE};

        HANDLE hPipe = CreateNamedPipeW(
            kOrbisServiceControlPipe,
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            4096,
            4096,
            0,
            &pipeSa);
        LocalFree(pipeSd);
        if (hPipe == INVALID_HANDLE_VALUE) {
            const DWORD err = GetLastError();
            CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
            reportStatus(SERVICE_STOPPED, err, 0);
            return;
        }

        HANDLE hIoEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!hIoEvent) {
            const DWORD err = GetLastError();
            CloseHandle(hPipe);
            CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
            reportStatus(SERVICE_STOPPED, err, 0);
            return;
        }

        reportStatus(SERVICE_RUNNING, NO_ERROR, 0);

        std::vector<HANDLE> activeWorkers;
        auto reapExitedWorkers = [&]() {
            size_t writeIdx = 0;
            for (size_t i = 0; i < activeWorkers.size(); ++i) {
                if (WaitForSingleObject(activeWorkers[i], 0) == WAIT_TIMEOUT) {
                    activeWorkers[writeIdx++] = activeWorkers[i];
                } else {
                    CloseHandle(activeWorkers[i]);
                }
            }
            activeWorkers.resize(writeIdx);
        };

        ULONGLONG lastActivityTick = GetTickCount64();
        const ULONGLONG kIdleAutoStopMs = idleAutoStopMs;

        while (WaitForSingleObject(stopEvent_, 0) != WAIT_OBJECT_0) {
            OVERLAPPED connectOv{};
            ResetEvent(hIoEvent);
            connectOv.hEvent = hIoEvent;
            BOOL connected = ConnectNamedPipe(hPipe, &connectOv);
            const DWORD connErr = connected ? ERROR_SUCCESS : GetLastError();
            if (!connected && connErr == ERROR_PIPE_CONNECTED) {
                connected = TRUE;
                SetEvent(hIoEvent);
            } else if (!connected && connErr != ERROR_IO_PENDING) {
                Sleep(100);
                continue;
            }

            bool stopRequested = false;
            while (!connected) {
                HANDLE waits[2] = {stopEvent_, hIoEvent};
                const DWORD wr = WaitForMultipleObjects(2, waits, FALSE, 1000);
                if (wr == WAIT_OBJECT_0) {
                    stopRequested = true;
                    break;
                }
                if (wr == WAIT_OBJECT_0 + 1) {
                    DWORD dummy = 0;
                    connected = GetOverlappedResult(hPipe, &connectOv, &dummy, FALSE);
                    break;
                }
                reapExitedWorkers();
                if (!activeWorkers.empty()) {
                    lastActivityTick = GetTickCount64();
                } else if (GetTickCount64() - lastActivityTick >= kIdleAutoStopMs) {
                    stopRequested = true;
                    break;
                }
            }

            if (stopRequested) {
                if (!connected) {
                    CancelIoEx(hPipe, &connectOv);
                    DWORD ignored = 0;
                    GetOverlappedResult(hPipe, &connectOv, &ignored, TRUE);
                }
                break;
            }
            if (!connected) {
                DisconnectNamedPipe(hPipe);
                continue;
            }

            lastActivityTick = GetTickCount64();
            char reqBuf[512]{};
            DWORD bytesRead = 0;
            if (overlappedTransferWithTimeout(hPipe, hIoEvent, false, reqBuf, sizeof(reqBuf) - 1, 1500, bytesRead)) {
                std::string respJson;
                DWORD clientPid = 0;
                DWORD clientSession = 0;
                std::wstring clientSid;
                if (!verifyControlPipeClient(hPipe, clientPid, clientSession, clientSid)) {
                    respJson = "{\"ok\":false,\"error\":\"unauthorized_pipe_client\"}";
                } else if (bytesRead >= 12 && std::strncmp(reqBuf, "stop_if_idle", 12) == 0) {
                    reapExitedWorkers();
                    if (activeWorkers.empty()) {
                        SetEvent(stopEvent_);
                        respJson = "{\"ok\":true,\"stopping\":true}";
                    } else {
                        respJson = "{\"ok\":false,\"error\":\"workers_active\"}";
                    }
                } else {
                    const std::wstring nonce = generateRandomHexNonce();
                    const std::wstring readyName = L"Global\\OrbisDesktopReady_" + nonce;

                    PSECURITY_DESCRIPTOR evSd = nullptr;
                    ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        L"D:P(A;;GA;;;SY)",
                        SDDL_REVISION_1,
                        &evSd,
                        nullptr);
                    SECURITY_ATTRIBUTES evSa{sizeof(SECURITY_ATTRIBUTES), evSd, FALSE};
                    HANDLE hReadyEv = CreateEventW(evSd ? &evSa : nullptr, TRUE, FALSE, readyName.c_str());
                    if (evSd) LocalFree(evSd);

                    HANDLE hWorker = nullptr;
                    DWORD workerPid = 0;
                    DWORD spawnErr = 0;
                    if (hReadyEv && spawnSessionSystemWorker(clientSession, nonce, clientPid, clientSid, hWorker, workerPid, spawnErr)) {
                        HANDLE spawnWaits[3] = {stopEvent_, hReadyEv, hWorker};
                        const DWORD swr = WaitForMultipleObjects(3, spawnWaits, FALSE, 10000);
                        if (swr == WAIT_OBJECT_0 + 1) {
                            activeWorkers.push_back(hWorker);
                            JsonValue::Object okObj;
                            okObj["ok"] = true;
                            okObj["nonce"] = wideToUtf8(nonce);
                            okObj["workerPid"] = static_cast<int>(workerPid);
                            respJson = serializeJson(JsonValue(std::move(okObj)));
                        } else {
                            TerminateProcess(hWorker, 1);
                            CloseHandle(hWorker);
                            respJson = "{\"ok\":false,\"error\":\"worker_ready_timeout\"}";
                        }
                    } else {
                        respJson = "{\"ok\":false,\"error\":\"worker_spawn_failed\",\"code\":" + std::to_string(spawnErr) + "}";
                    }
                    if (hReadyEv) CloseHandle(hReadyEv);
                }

                DWORD bytesWritten = 0;
                overlappedTransferWithTimeout(
                    hPipe,
                    hIoEvent,
                    true,
                    const_cast<char*>(respJson.data()),
                    static_cast<DWORD>(respJson.size()),
                    1500,
                    bytesWritten);
                FlushFileBuffers(hPipe);
            }
            DisconnectNamedPipe(hPipe);
            reapExitedWorkers();
        }

        reportStatus(SERVICE_STOP_PENDING, NO_ERROR, 5000);
        CloseHandle(hIoEvent);
        CloseHandle(hPipe);

        // If SCM explicitly stopped the service (e.g. during installer upgrade), terminate remaining workers cleanly.
        if (WaitForSingleObject(stopEvent_, 0) == WAIT_OBJECT_0) {
            for (HANDLE h : activeWorkers) {
                if (WaitForSingleObject(h, 500) == WAIT_TIMEOUT) {
                    TerminateProcess(h, 0);
                    WaitForSingleObject(h, 1500);
                }
                CloseHandle(h);
            }
            activeWorkers.clear();
        } else {
            for (HANDLE h : activeWorkers) CloseHandle(h);
            activeWorkers.clear();
        }

        CloseHandle(stopEvent_);
        stopEvent_ = nullptr;
        reportStatus(SERVICE_STOPPED, NO_ERROR, 0);
    }
};

// Pre-seeds `GpuPreference=1;` (power-saving compositor iGPU) in `<1ms` via PnP Display Class hardware IDs
// BEFORE `dxgi.dll` is ever initialized in `--session-worker`. Avoids waking a PCIe D3cold discrete GPU
// (which previously took 2.5-5.5s inside `CreateDXGIFactory1` and tripped the 3.5s service ready timeout).
void ensureOptimusIgpuPreferenceBeforeDxgi() {
    const std::wstring exePath = currentExecutablePathWide();
    if (exePath.empty()) return;

    static constexpr const wchar_t* kGpuPrefSubkey = L"Software\\Microsoft\\DirectX\\UserGpuPreferences";
    DWORD existingBytes = 0;
    if (RegGetValueW(
            HKEY_CURRENT_USER,
            kGpuPrefSubkey,
            exePath.c_str(),
            RRF_RT_REG_SZ,
            nullptr,
            nullptr,
            &existingBytes) == ERROR_SUCCESS &&
        existingBytes > sizeof(wchar_t)) {
        return;
    }

    static const GUID kDisplayClassGuid = {
        0x4d36e968, 0xe325, 0x11ce, {0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18}};
    HDEVINFO devs = SetupDiGetClassDevsW(&kDisplayClassGuid, L"PCI", nullptr, DIGCF_PRESENT);
    if (devs == INVALID_HANDLE_VALUE) return;

    std::vector<UINT> hwVendors;
    for (DWORD idx = 0;; ++idx) {
        SP_DEVINFO_DATA info{};
        info.cbSize = sizeof(info);
        if (!SetupDiEnumDeviceInfo(devs, idx, &info)) break;

        wchar_t buf[512]{};
        DWORD reqBytes = 0;
        if (!SetupDiGetDeviceRegistryPropertyW(
                devs,
                &info,
                SPDRP_HARDWAREID,
                nullptr,
                reinterpret_cast<PBYTE>(buf),
                sizeof(buf) - sizeof(wchar_t),
                &reqBytes)) {
            continue;
        }
        for (const wchar_t* p = buf; *p != L'\0'; p += std::wcslen(p) + 1) {
            UINT vendor = 0;
            if (_wcsnicmp(p, L"PCI\\VEN_8086", 12) == 0) vendor = 0x8086;
            else if (_wcsnicmp(p, L"PCI\\VEN_10DE", 12) == 0) vendor = 0x10DE;
            else if (_wcsnicmp(p, L"PCI\\VEN_1002", 12) == 0) vendor = 0x1002;
            else if (_wcsnicmp(p, L"PCI\\VEN_5143", 12) == 0) vendor = 0x5143;
            if (vendor != 0 && std::find(hwVendors.begin(), hwVendors.end(), vendor) == hwVendors.end()) {
                hwVendors.push_back(vendor);
            }
        }
    }
    SetupDiDestroyDeviceInfoList(devs);

    const bool hasDiscrete =
        std::find(hwVendors.begin(), hwVendors.end(), 0x10DEu) != hwVendors.end();
    if (hwVendors.size() < 2 || !hasDiscrete) {
        return;
    }

    HKEY hKey = nullptr;
    if (RegCreateKeyExW(
            HKEY_CURRENT_USER,
            kGpuPrefSubkey,
            0,
            nullptr,
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            nullptr,
            &hKey,
            nullptr) != ERROR_SUCCESS ||
        !hKey) {
        return;
    }
    static constexpr const wchar_t kIgpuValue[] = L"GpuPreference=1;";
    RegSetValueExW(
        hKey,
        exePath.c_str(),
        0,
        REG_SZ,
        reinterpret_cast<const BYTE*>(kIgpuValue),
        static_cast<DWORD>(sizeof(kIgpuValue)));
    RegCloseKey(hKey);
}

int runSessionWorkerMain(const std::wstring& nonce, DWORD expectedClientPid, const std::wstring& allowedClientSid) {
    if (nonce.empty() || expectedClientPid == 0 || !isValidSidText(allowedClientSid)) {
        return 1;
    }
    {
        std::lock_guard<std::mutex> lock(gSessionClientSidMu);
        gAllowedSessionClientSid = allowedClientSid;
    }
    orbis_win_cam::WinVirtualCameraController::setInteractiveUserSid(allowedClientSid);

    ensureOptimusIgpuPreferenceBeforeDxgi();

    const std::wstring sddl = L"D:P(A;;GA;;;SY)(A;;GRGW;;;" + allowedClientSid + L")";
    PSECURITY_DESCRIPTOR sd = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &sd, nullptr)) {
        return 1;
    }
    SECURITY_ATTRIBUTES sa{sizeof(SECURITY_ATTRIBUTES), sd, FALSE};

    const std::wstring pipeInName = L"\\\\.\\pipe\\OrbisDesktopIn_" + nonce;
    const std::wstring pipeOutName = L"\\\\.\\pipe\\OrbisDesktopOut_" + nonce;

    HANDLE hPipeIn = CreateNamedPipeW(
        pipeInName.c_str(),
        PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1,
        262144,
        262144,
        0,
        &sa);
    HANDLE hPipeOut = (hPipeIn != INVALID_HANDLE_VALUE)
        ? CreateNamedPipeW(
              pipeOutName.c_str(),
              PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
              PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
              1,
              1048576,
              1048576,
              0,
              &sa)
        : INVALID_HANDLE_VALUE;
    LocalFree(sd);

    if (hPipeIn == INVALID_HANDLE_VALUE || hPipeOut == INVALID_HANDLE_VALUE) {
        if (hPipeIn != INVALID_HANDLE_VALUE) CloseHandle(hPipeIn);
        if (hPipeOut != INVALID_HANDLE_VALUE) CloseHandle(hPipeOut);
        return 1;
    }

    // Signal Session-0 service that both unidirectional worker pipes exist and are ready for Proxy open!
    const std::wstring readyName = L"Global\\OrbisDesktopReady_" + nonce;
    if (HANDLE hReady = OpenEventW(EVENT_MODIFY_STATE, FALSE, readyName.c_str())) {
        SetEvent(hReady);
        CloseHandle(hReady);
    }

    // Guard against a crashed Proxy never completing the two-pipe handshake.
    HANDLE hHandshakeDone = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::thread handshakeGuard([hHandshakeDone]() {
        if (hHandshakeDone && WaitForSingleObject(hHandshakeDone, 5000) == WAIT_TIMEOUT) {
            ExitProcess(1);
        }
    });

    auto connectAndVerifyClient = [&](HANDLE hPipe) -> bool {
        const BOOL ok = ConnectNamedPipe(hPipe, nullptr);
        if (!ok && GetLastError() != ERROR_PIPE_CONNECTED) return false;
        ULONG connectedPid = 0;
        if (!GetNamedPipeClientProcessId(hPipe, &connectedPid)) return false;
        return static_cast<DWORD>(connectedPid) == expectedClientPid;
    };

    const bool connectedOk = connectAndVerifyClient(hPipeIn) && connectAndVerifyClient(hPipeOut);
    if (hHandshakeDone) SetEvent(hHandshakeDone);
    if (handshakeGuard.joinable()) handshakeGuard.join();
    if (hHandshakeDone) CloseHandle(hHandshakeDone);

    if (!connectedOk) {
        CloseHandle(hPipeIn);
        CloseHandle(hPipeOut);
        return 1;
    }

    const bool mfInit = SUCCEEDED(MFStartup(MF_VERSION));
    ULONG_PTR gdiplusToken = 0;
    Gdiplus::GdiplusStartupInput gdiInput;
    const bool gdipInit = (Gdiplus::GdiplusStartup(&gdiplusToken, &gdiInput, nullptr) == Gdiplus::Ok);

    HANDLE hOwnerProc = OpenProcess(SYNCHRONIZE, FALSE, expectedClientPid);
    HANDLE hWorkerDone = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HANDLE hMainThread = nullptr;
    DuplicateHandle(
        GetCurrentProcess(),
        GetCurrentThread(),
        GetCurrentProcess(),
        &hMainThread,
        0,
        FALSE,
        DUPLICATE_SAME_ACCESS);

    std::atomic<bool> ownerLost{false};
    std::thread ownerWatchdog;
    if (hOwnerProc && hWorkerDone) {
        ownerWatchdog = std::thread([hOwnerProc, hWorkerDone, hMainThread, &ownerLost]() {
            HANDLE waits[2] = {hWorkerDone, hOwnerProc};
            const DWORD wr = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
            if (wr == WAIT_OBJECT_0 + 1) {
                ownerLost.store(true);
                if (hMainThread) {
                    using FnCancelSyncIo = BOOL(WINAPI*)(HANDLE);
                    static auto sCancel = reinterpret_cast<FnCancelSyncIo>(
                        GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "CancelSynchronousIo"));
                    if (sCancel) sCancel(hMainThread);
                }
                if (WaitForSingleObject(hWorkerDone, 2500) == WAIT_TIMEOUT) {
                    TerminateProcess(GetCurrentProcess(), 1);
                }
            }
        });
    }

    {
        PacketWriter writer([hPipeOut](const uint8_t* data, size_t len) -> bool {
            size_t offset = 0;
            while (offset < len) {
                const DWORD chunk = static_cast<DWORD>(std::min<size_t>(len - offset, 1u << 20));
                DWORD written = 0;
                if (!WriteFile(hPipeOut, data + offset, chunk, &written, nullptr) || written == 0) {
                    return false;
                }
                offset += static_cast<size_t>(written);
            }
            return true;
        });
        HelperServer server(writer);

        std::string buffer;
        char chunk[16384];
        while (!ownerLost.load()) {
            DWORD nRead = 0;
            const BOOL ok = ReadFile(hPipeIn, chunk, sizeof(chunk), &nRead, nullptr);
            if (!ok || nRead == 0) {
                break;
            }
            buffer.append(chunk, static_cast<size_t>(nRead));
            size_t nlPos = 0;
            while ((nlPos = buffer.find('\n')) != std::string::npos) {
                const std::string line = buffer.substr(0, nlPos);
                buffer.erase(0, nlPos + 1);
                server.handleLine(line);
            }
        }
        if (!ownerLost.load() && !buffer.empty()) {
            server.handleLine(buffer);
        }
        server.shutdown();
    }

    if (hWorkerDone) SetEvent(hWorkerDone);
    if (ownerWatchdog.joinable()) ownerWatchdog.join();
    if (hMainThread) CloseHandle(hMainThread);
    if (hOwnerProc) CloseHandle(hOwnerProc);
    if (hWorkerDone) CloseHandle(hWorkerDone);

    FlushFileBuffers(hPipeOut);
    DisconnectNamedPipe(hPipeOut);
    DisconnectNamedPipe(hPipeIn);
    CloseHandle(hPipeOut);
    CloseHandle(hPipeIn);

    if (gdipInit) Gdiplus::GdiplusShutdown(gdiplusToken);
    if (mfInit) MFShutdown();
    return 0;
}

bool verifyServicePipeServerIsLocalSystem(HANDLE hPipe) {
    ULONG serverPid = 0;
    if (!GetNamedPipeServerProcessId(hPipe, &serverPid) || serverPid == 0) return false;
    if (serverPid == GetCurrentProcessId()) return true;

    HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(serverPid));
    if (hProc) {
        HANDLE hTok = nullptr;
        if (OpenProcessToken(hProc, TOKEN_QUERY, &hTok) && hTok) {
            const std::wstring sid = queryTokenUserSidString(hTok);
            CloseHandle(hTok);
            CloseHandle(hProc);
            return _wcsicmp(sid.c_str(), L"S-1-5-18") == 0;
        }
        const std::wstring serverExe = queryProcessImagePathWide(static_cast<DWORD>(serverPid));
        CloseHandle(hProc);
        if (!serverExe.empty() && !equalsPathCaseInsensitive(serverExe, currentExecutablePathWide())) {
            return false;
        }
    }
    const auto svc = queryDesktopServiceInfo();
    return svc.installed && svc.binaryMatches &&
           (svc.currentState == SERVICE_RUNNING || svc.currentState == SERVICE_START_PENDING);
}

bool ensureOrbisDesktopServiceStarted() {
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return false;
    SC_HANDLE svc = OpenServiceW(scm, kOrbisServiceName, SERVICE_QUERY_STATUS | SERVICE_START);
    if (!svc) {
        CloseServiceHandle(scm);
        return false;
    }

    SERVICE_STATUS ss{};
    if (!QueryServiceStatus(svc, &ss)) {
        CloseServiceHandle(svc);
        CloseServiceHandle(scm);
        return false;
    }

    // If the service is just finishing an idle shutdown, wait briefly for SERVICE_STOPPED before restarting.
    if (ss.dwCurrentState == SERVICE_STOP_PENDING) {
        const ULONGLONG stopWaitDeadline = GetTickCount64() + 2500;
        while (GetTickCount64() < stopWaitDeadline && ss.dwCurrentState == SERVICE_STOP_PENDING) {
            Sleep(50);
            if (!QueryServiceStatus(svc, &ss)) break;
        }
    }

    if (ss.dwCurrentState == SERVICE_STOPPED) {
        if (!StartServiceW(svc, 0, nullptr)) {
            const DWORD err = GetLastError();
            if (err != ERROR_SERVICE_ALREADY_RUNNING) {
                CloseServiceHandle(svc);
                CloseServiceHandle(scm);
                return false;
            }
        }
    }

    const ULONGLONG runDeadline = GetTickCount64() + 3500;
    bool running = false;
    while (GetTickCount64() < runDeadline) {
        if (!QueryServiceStatus(svc, &ss)) break;
        if (ss.dwCurrentState == SERVICE_RUNNING) {
            running = true;
            break;
        }
        if (ss.dwCurrentState == SERVICE_STOPPED) break;
        Sleep(25);
    }

    CloseServiceHandle(svc);
    CloseServiceHandle(scm);
    return running;
}

std::optional<int> tryRunViaDesktopServiceProxy() {
    wchar_t directGuard[16]{};
    if (GetEnvironmentVariableW(L"ORBIS_DESKTOP_HELPER_DIRECT", directGuard, 16) > 0 &&
        directGuard[0] != L'0') {
        return std::nullopt;
    }

    const auto& self = getSelfPrivilege();
    if (self.integrityRid >= SECURITY_MANDATORY_SYSTEM_RID) {
        return std::nullopt; // Already running at highest SYSTEM privilege.
    }

    DWORD selfSession = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &selfSession) || selfSession == 0) {
        return std::nullopt;
    }

    auto svcInfo = queryDesktopServiceInfo();
    if (!svcInfo.installed || !svcInfo.binaryMatches) {
        wchar_t noAutoInstall[16]{};
        const bool skipAuto = GetEnvironmentVariableW(L"ORBIS_NO_AUTO_SERVICE_INSTALL", noAutoInstall, 16) > 0 &&
                              noAutoInstall[0] != L'0';
        if (!skipAuto && self.integrityRid >= SECURITY_MANDATORY_HIGH_RID) {
            if (installOrUpdateDesktopService(true) == 0) {
                svcInfo = queryDesktopServiceInfo();
            }
        }
    }
    if (!svcInfo.installed || !svcInfo.binaryMatches) {
        return std::nullopt;
    }

    if (!ensureOrbisDesktopServiceStarted()) {
        return std::nullopt;
    }

    HANDLE hCtrl = INVALID_HANDLE_VALUE;
    const ULONGLONG connectDeadline = GetTickCount64() + 3500;
    while (GetTickCount64() < connectDeadline) {
        hCtrl = CreateFileW(
            kOrbisServiceControlPipe,
            GENERIC_READ | GENERIC_WRITE,
            0,
            nullptr,
            OPEN_EXISTING,
            0,
            nullptr);
        if (hCtrl != INVALID_HANDLE_VALUE) break;
        const DWORD err = GetLastError();
        if (err == ERROR_PIPE_BUSY) {
            WaitNamedPipeW(kOrbisServiceControlPipe, 80);
        } else {
            Sleep(25);
        }
    }
    if (hCtrl == INVALID_HANDLE_VALUE) {
        return std::nullopt;
    }

    if (!verifyServicePipeServerIsLocalSystem(hCtrl)) {
        CloseHandle(hCtrl);
        return std::nullopt;
    }

    DWORD pipeMode = PIPE_READMODE_MESSAGE;
    SetNamedPipeHandleState(hCtrl, &pipeMode, nullptr, nullptr);

    static constexpr const char kSpawnReq[] = "spawn";
    DWORD written = 0;
    if (!WriteFile(hCtrl, kSpawnReq, sizeof(kSpawnReq) - 1, &written, nullptr)) {
        CloseHandle(hCtrl);
        return std::nullopt;
    }

    char respBuf[1024]{};
    DWORD nRead = 0;
    const BOOL readOk = ReadFile(hCtrl, respBuf, sizeof(respBuf) - 1, &nRead, nullptr);
    CloseHandle(hCtrl);
    if (!readOk || nRead == 0) {
        return std::nullopt;
    }

    JsonParser parser(std::string(respBuf, nRead));
    auto parsed = parser.parse();
    if (!parsed || !parsed->isObject()) return std::nullopt;
    if (!parsed->find("ok") || !parsed->find("ok")->asBool(false)) return std::nullopt;
    const std::string nonceUtf8 = parsed->find("nonce") ? parsed->find("nonce")->asString() : "";
    if (nonceUtf8.empty()) return std::nullopt;

    const std::wstring nonce = utf8ToWide(nonceUtf8);
    const std::wstring pipeInName = L"\\\\.\\pipe\\OrbisDesktopIn_" + nonce;
    const std::wstring pipeOutName = L"\\\\.\\pipe\\OrbisDesktopOut_" + nonce;

    HANDLE hPipeIn = CreateFileW(pipeInName.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (hPipeIn == INVALID_HANDLE_VALUE) {
        return std::nullopt;
    }
    HANDLE hPipeOut = CreateFileW(pipeOutName.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (hPipeOut == INVALID_HANDLE_VALUE) {
        CloseHandle(hPipeIn);
        return std::nullopt;
    }

    std::fflush(stdout);
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    const int rawOutFd = _dup(_fileno(stdout));
    if (rawOutFd < 0) {
        CloseHandle(hPipeOut);
        CloseHandle(hPipeIn);
        return 1;
    }
    _dup2(_fileno(stderr), _fileno(stdout));

    // Pump stdin -> hPipeIn on a detached thread; closing hPipeIn on stdin EOF sends clean half-close to worker.
    std::thread stdinPump([hPipeIn]() {
        char buf[16384];
        while (true) {
            const int n = _read(_fileno(stdin), buf, sizeof(buf));
            if (n <= 0) break;
            size_t offset = 0;
            bool ok = true;
            while (offset < static_cast<size_t>(n)) {
                DWORD w = 0;
                if (!WriteFile(hPipeIn, buf + offset, static_cast<DWORD>(static_cast<size_t>(n) - offset), &w, nullptr) || w == 0) {
                    ok = false;
                    break;
                }
                offset += static_cast<size_t>(w);
            }
            if (!ok) break;
        }
        FlushFileBuffers(hPipeIn);
        CloseHandle(hPipeIn);
    });
    stdinPump.detach();

    // Pump hPipeOut -> rawOutFd on main thread until worker flushes all ORH frames and closes hPipeOut.
    std::vector<uint8_t> outBuf(65536);
    while (true) {
        DWORD nr = 0;
        const BOOL ok = ReadFile(hPipeOut, outBuf.data(), static_cast<DWORD>(outBuf.size()), &nr, nullptr);
        if (!ok || nr == 0) break;
        size_t offset = 0;
        bool writeOk = true;
        while (offset < static_cast<size_t>(nr)) {
            const int nw = _write(rawOutFd, outBuf.data() + offset, static_cast<unsigned int>(static_cast<size_t>(nr) - offset));
            if (nw <= 0) {
                writeOk = false;
                break;
            }
            offset += static_cast<size_t>(nw);
        }
        if (!writeOk) break;
    }

    CloseHandle(hPipeOut);
    _close(rawOutFd);
    return 0;
}

std::string escapeSampleJsonString(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char ch : s) {
        switch (ch) {
            case '"': out.append("\\\""); break;
            case '\\': out.append("\\\\"); break;
            case '\b': out.append("\\b"); break;
            case '\f': out.append("\\f"); break;
            case '\n': out.append("\\n"); break;
            case '\r': out.append("\\r"); break;
            case '\t': out.append("\\t"); break;
            default:
                if (ch < 0x20) {
                    char hex[8]{};
                    std::snprintf(hex, sizeof(hex), "\\u%04x", static_cast<unsigned int>(ch));
                    out.append(hex);
                } else {
                    out.push_back(static_cast<char>(ch));
                }
                break;
        }
    }
    return out;
}

int printSampleProcessesJson() {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) {
        return 1;
    }
    // Offset between Win32 FILETIME epoch (1601-01-01 UTC) and .NET DateTime.Ticks epoch (0001-01-01 UTC) in 100-ns ticks.
    constexpr uint64_t kFileTimeToDotNetTicksOffset = 504911232000000000ULL;

    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (!Process32FirstW(snap, &pe)) {
        CloseHandle(snap);
        return 1;
    }

    std::string out;
    out.reserve(65536);
    out.push_back('[');
    bool first = true;

    do {
        const DWORD pid = pe.th32ProcessID;
        if (pid == 0) continue;
        HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!hProc) continue;

        FILETIME ftCreate{}, ftExit{}, ftKernel{}, ftUser{};
        if (!GetProcessTimes(hProc, &ftCreate, &ftExit, &ftKernel, &ftUser)) {
            CloseHandle(hProc);
            continue;
        }
        const uint64_t createTicks =
            (static_cast<uint64_t>(ftCreate.dwHighDateTime) << 32) | static_cast<uint64_t>(ftCreate.dwLowDateTime);
        if (createTicks == 0) {
            CloseHandle(hProc);
            continue;
        }
        // Align to 1-microsecond (10 x 100ns ticks) so native GetProcessTimes matches CIM WMI CreationDate.Ticks identically.
        const uint64_t dotNetTicks = ((createTicks + kFileTimeToDotNetTicksOffset) / 10ULL) * 10ULL;
        const uint64_t kernelTicks =
            (static_cast<uint64_t>(ftKernel.dwHighDateTime) << 32) | static_cast<uint64_t>(ftKernel.dwLowDateTime);
        const uint64_t userTicks =
            (static_cast<uint64_t>(ftUser.dwHighDateTime) << 32) | static_cast<uint64_t>(ftUser.dwLowDateTime);
        const double cpuMs = static_cast<double>(kernelTicks + userTicks) / 10000.0;

        wchar_t pathBuf[4096]{};
        DWORD pathLen = static_cast<DWORD>(std::size(pathBuf) - 1);
        std::wstring fullPath;
        if (QueryFullProcessImageNameW(hProc, 0, pathBuf, &pathLen) && pathLen > 0) {
            fullPath.assign(pathBuf, pathLen);
        }

        PROCESS_MEMORY_COUNTERS_EX pmc{};
        pmc.cb = sizeof(pmc);
        uint64_t workingSet = 0;
        uint64_t privateBytes = 0;
        if (K32GetProcessMemoryInfo(hProc, reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&pmc), sizeof(pmc))) {
            workingSet = static_cast<uint64_t>(pmc.WorkingSetSize);
            privateBytes = static_cast<uint64_t>(pmc.PrivateUsage);
        }
        CloseHandle(hProc);

        std::wstring nameWide(pe.szExeFile);
        const size_t dotPos = nameWide.find_last_of(L'.');
        if (dotPos != std::wstring::npos && _wcsicmp(nameWide.c_str() + dotPos, L".exe") == 0) {
            nameWide.erase(dotPos);
        }
        const std::string exeUtf8 = wideToUtf8(!fullPath.empty() ? fullPath : std::wstring(pe.szExeFile));
        if (exeUtf8.empty()) continue;
        const std::string nameUtf8 = wideToUtf8(nameWide);

        if (!first) out.push_back(',');
        first = false;
        char numBuf[256]{};
        std::snprintf(
            numBuf,
            sizeof(numBuf),
            "{\"pid\":%lu,\"parent\":%lu,\"started\":\"%llu\",",
            static_cast<unsigned long>(pid),
            static_cast<unsigned long>(pe.th32ParentProcessID),
            static_cast<unsigned long long>(dotNetTicks));
        out.append(numBuf);
        out.append("\"executable\":\"");
        out.append(escapeSampleJsonString(exeUtf8));
        out.append("\",\"hasFullPath\":");
        out.append(!fullPath.empty() ? "true" : "false");
        out.append(",\"name\":\"");
        out.append(escapeSampleJsonString(nameUtf8));
        std::snprintf(
            numBuf,
            sizeof(numBuf),
            "\",\"workingSet\":%llu,\"privateBytes\":%llu,\"cpuMs\":%.3f}",
            static_cast<unsigned long long>(workingSet),
            static_cast<unsigned long long>(privateBytes),
            cpuMs);
        out.append(numBuf);
    } while (Process32NextW(snap, &pe));

    CloseHandle(snap);
    out.append("]\n");
    _setmode(_fileno(stdout), _O_BINARY);
    std::fwrite(out.data(), 1, out.size(), stdout);
    std::fflush(stdout);
    return 0;
}

} // namespace

int main(int argc, char** argv) {
    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--sample-processes") == 0) {
            return printSampleProcessesJson();
        }
        if (std::strcmp(argv[i], "--check-provisioned") == 0) {
            return isWindowsSystemProvisioned() ? 0 : 1;
        }
        if (std::strcmp(argv[i], "--check-needs-unprovision") == 0) {
            return needsMachineUnprovisionForCurrentApp() ? 0 : 1;
        }
        if (std::strcmp(argv[i], "--unprovision-user") == 0) {
            orbis_win_cam::WinVirtualCameraController::unprovisionUserScopeForBundledDll();
            return 0;
        }
        if (std::strcmp(argv[i], "--provision-system") == 0) {
            bool quiet = false;
            for (int j = 1; j < argc; ++j) {
                if (std::strcmp(argv[j], "--quiet") == 0) quiet = true;
            }
            return provisionWindowsSystem(quiet);
        }
        if (std::strcmp(argv[i], "--unprovision-system") == 0) {
            bool quiet = false;
            for (int j = 1; j < argc; ++j) {
                if (std::strcmp(argv[j], "--quiet") == 0) quiet = true;
            }
            return unprovisionWindowsSystem(quiet);
        }
        if (std::strcmp(argv[i], "--install-service") == 0) {
            return installOrUpdateDesktopService(false);
        }
        if (std::strcmp(argv[i], "--stop-service") == 0) {
            return stopDesktopService(false);
        }
        if (std::strcmp(argv[i], "--uninstall-service") == 0) {
            return uninstallDesktopService(false);
        }
        if (std::strcmp(argv[i], "--install-stage-driver") == 0) {
            bool quiet = false;
            for (int j = 1; j < argc; ++j) {
                if (std::strcmp(argv[j], "--quiet") == 0) quiet = true;
            }
            const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            const int rc = orbis_stage_win::installStageIddDriverCli(quiet);
            if (SUCCEEDED(hr)) CoUninitialize();
            return rc;
        }
        if (std::strcmp(argv[i], "--uninstall-stage-driver") == 0) {
            bool quiet = false;
            for (int j = 1; j < argc; ++j) {
                if (std::strcmp(argv[j], "--quiet") == 0) quiet = true;
            }
            const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            const int rc = orbis_stage_win::uninstallStageIddDriverCli(quiet);
            if (SUCCEEDED(hr)) CoUninitialize();
            return rc;
        }
        if (std::strcmp(argv[i], "--privilege-status") == 0) {
            return printPrivilegeStatusJson();
        }
        if (std::strcmp(argv[i], "--run-service") == 0) {
            const HRESULT svcComHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            const int rc = OrbisDesktopServiceRuntime::instance().runFromScm();
            if (SUCCEEDED(svcComHr)) CoUninitialize();
            return rc;
        }
    }

    enablePerMonitorDpiAwareness();

    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInit = SUCCEEDED(comHr);

    if (argc >= 5 && std::strcmp(argv[1], "--session-worker") == 0) {
        const std::wstring nonce = utf8ToWide(argv[2]);
        const DWORD clientPid = static_cast<DWORD>(std::strtoul(argv[3], nullptr, 10));
        const std::wstring clientSid = utf8ToWide(argv[4]);
        const int rc = runSessionWorkerMain(nonce, clientPid, clientSid);
        if (comInit) CoUninitialize();
        return rc;
    }

    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--self-test-encode") == 0) {
            const bool mfInit = SUCCEEDED(MFStartup(MF_VERSION));
            ULONG_PTR gdiplusToken = 0;
            Gdiplus::GdiplusStartupInput gdiInput;
            const bool gdipInit = (Gdiplus::GdiplusStartup(&gdiplusToken, &gdiInput, nullptr) == Gdiplus::Ok);
            const int rc = runSelfTestEncode();
            if (gdipInit) Gdiplus::GdiplusShutdown(gdiplusToken);
            if (mfInit) MFShutdown();
            if (comInit) CoUninitialize();
            return rc;
        }
        if (std::strcmp(argv[i], "--self-test-stage") == 0) {
            ULONG_PTR gdiplusToken = 0;
            Gdiplus::GdiplusStartupInput gdiInput;
            const bool gdipInit = (Gdiplus::GdiplusStartup(&gdiplusToken, &gdiInput, nullptr) == Gdiplus::Ok);
            const int rc = orbis_stage_win::runSelfTestStageWin();
            if (gdipInit) Gdiplus::GdiplusShutdown(gdiplusToken);
            if (comInit) CoUninitialize();
            return rc;
        }
        if (std::strcmp(argv[i], "--self-test-hung-dummy") == 0) {
            const int rc = orbis_stage_win::runSelfTestHungTrayDummyWin();
            if (comInit) CoUninitialize();
            return rc;
        }
    }

    if (argc <= 1) {
        if (const auto proxyRc = tryRunViaDesktopServiceProxy(); proxyRc.has_value()) {
            if (comInit) CoUninitialize();
            return *proxyRc;
        }
        const int reexecRc = maybeHealOptimusHybridGpuAndReexec();
        if (reexecRc >= 0) {
            if (comInit) CoUninitialize();
            return reexecRc;
        }
    }

    const bool mfInit = SUCCEEDED(MFStartup(MF_VERSION));

    ULONG_PTR gdiplusToken = 0;
    Gdiplus::GdiplusStartupInput gdiInput;
    const bool gdipInit = (Gdiplus::GdiplusStartup(&gdiplusToken, &gdiInput, nullptr) == Gdiplus::Ok);

    std::fflush(stdout);
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    const int rawOutFd = _dup(_fileno(stdout));
    if (rawOutFd < 0) {
        std::fprintf(stderr, "Failed to duplicate stdout fd\n");
        return 1;
    }
    _dup2(_fileno(stderr), _fileno(stdout));

    {
        PacketWriter writer(rawOutFd);
        HelperServer server(writer);

        std::string buffer;
        char chunk[16384];
        while (true) {
            const int n = _read(_fileno(stdin), chunk, sizeof(chunk));
            if (n > 0) {
                buffer.append(chunk, static_cast<size_t>(n));
                size_t nlPos = 0;
                while ((nlPos = buffer.find('\n')) != std::string::npos) {
                    const std::string line = buffer.substr(0, nlPos);
                    buffer.erase(0, nlPos + 1);
                    server.handleLine(line);
                }
            } else {
                break;
            }
        }
        if (!buffer.empty()) {
            server.handleLine(buffer);
        }
        server.shutdown();
    }

    _close(rawOutFd);
    if (gdipInit) Gdiplus::GdiplusShutdown(gdiplusToken);
    if (mfInit) MFShutdown();
    if (comInit) CoUninitialize();
    return 0;
}
