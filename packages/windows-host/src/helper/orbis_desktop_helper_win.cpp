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
#include <functional>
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
constexpr uint8_t kCodecPngTile = 3;
constexpr uint32_t kTileSeqFlag = 0x80000000U;
constexpr size_t kLosslessTileHeaderBytes = 12;
constexpr int kLosslessCellPx = 256;
constexpr int kLosslessCollarPx = 16;
constexpr int kLosslessFeatherPx = 12;
constexpr size_t kLosslessMaxBytesPerCell = 28 * 1024;
constexpr uint64_t kLosslessStillnessMs = 200;
constexpr std::array<uint8_t, 12> kFeatherAlphaLut = {1, 11, 30, 54, 83, 113, 142, 172, 201, 225, 244, 254};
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

std::vector<DisplayInfo> enumerateDisplays() {
    syncThreadInputDesktop();
    std::vector<DisplayInfo> list;

    auto proc = [](HMONITOR hMon, HDC, LPRECT, LPARAM lParam) -> BOOL {
        auto* out = reinterpret_cast<std::vector<DisplayInfo>*>(lParam);
        if (out->size() >= 16) return FALSE;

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

    EnumDisplayMonitors(nullptr, nullptr, proc, reinterpret_cast<LPARAM>(&list));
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

std::vector<DisplayInfo> enumerateDisplaysCached(bool forceRefresh = false) {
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
    auto fresh = enumerateDisplays();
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

struct BgraAxisSpan {
    int i0;
    int i1;
    uint32_t w0;
    uint32_t w1;
};

static inline BgraAxisSpan computeBgraAxisSpan(int d, int srcLen, int dstLen) {
    const int64_t f0 = (static_cast<int64_t>(d) * srcLen * 256) / dstLen;
    const int64_t f1 = (static_cast<int64_t>(d + 1) * srcLen * 256) / dstLen;
    const int i0 = std::clamp(static_cast<int>(f0 >> 8), 0, srcLen - 1);
    int i1 = static_cast<int>((f1 - 1) >> 8);
    i1 = std::clamp(i1, i0, srcLen - 1);
    if (i0 == i1) {
        return BgraAxisSpan{i0, i0, static_cast<uint32_t>(std::max<int64_t>(1, f1 - f0)), 0};
    }
    const uint32_t w0 = static_cast<uint32_t>(((static_cast<int64_t>(i0) + 1) << 8) - f0);
    const uint32_t w1 = static_cast<uint32_t>(f1 - (static_cast<int64_t>(i1) << 8));
    return BgraAxisSpan{i0, i1, w0, w1};
}

void computeBgraResizeSourceBox(
    int srcW,
    int srcH,
    int dstW,
    int dstH,
    int dstX0,
    int dstY0,
    int dstX1,
    int dstY1,
    int& outSrcX0,
    int& outSrcY0,
    int& outSrcX1,
    int& outSrcY1) {
    dstX0 = std::clamp(dstX0, 0, dstW - 1);
    dstY0 = std::clamp(dstY0, 0, dstH - 1);
    dstX1 = std::clamp(dstX1, dstX0 + 1, dstW);
    dstY1 = std::clamp(dstY1, dstY0 + 1, dstH);

    if (srcW == dstW && srcH == dstH) {
        outSrcX0 = dstX0;
        outSrcY0 = dstY0;
        outSrcX1 = dstX1;
        outSrcY1 = dstY1;
        return;
    }

    if (dstW <= srcW && dstH <= srcH) {
        outSrcX0 = computeBgraAxisSpan(dstX0, srcW, dstW).i0;
        outSrcX1 = std::clamp(computeBgraAxisSpan(dstX1 - 1, srcW, dstW).i1 + 1, outSrcX0 + 1, srcW);
        outSrcY0 = computeBgraAxisSpan(dstY0, srcH, dstH).i0;
        outSrcY1 = std::clamp(computeBgraAxisSpan(dstY1 - 1, srcH, dstH).i1 + 1, outSrcY0 + 1, srcH);
        return;
    }

    auto bilBounds = [](int d0, int d1, int sLen, int dLen, int& s0, int& s1) {
        const double f0 = std::clamp(((d0 + 0.5) * sLen) / dLen - 0.5, 0.0, static_cast<double>(sLen - 1));
        const double f1 = std::clamp((((d1 - 1) + 0.5) * sLen) / dLen - 0.5, 0.0, static_cast<double>(sLen - 1));
        s0 = std::clamp(static_cast<int>(f0), 0, sLen - 1);
        const int i1 = std::min(sLen - 1, static_cast<int>(f1) + 1);
        s1 = std::clamp(i1 + 1, s0 + 1, sLen);
    };
    bilBounds(dstX0, dstX1, srcW, dstW, outSrcX0, outSrcX1);
    bilBounds(dstY0, dstY1, srcH, dstH, outSrcY0, outSrcY1);
}

void resizeBgraBilinearSubrect(
    const uint8_t* subSrc,
    int subSrcX0,
    int subSrcY0,
    int subSrcStride,
    int fullSrcW,
    int fullSrcH,
    uint8_t* dst,
    int dstW,
    int dstH,
    int dstX0,
    int dstY0,
    int dstX1,
    int dstY1) {
    if (fullSrcW <= 0 || fullSrcH <= 0 || dstW <= 0 || dstH <= 0) return;
    dstX0 = std::clamp(dstX0, 0, dstW);
    dstY0 = std::clamp(dstY0, 0, dstH);
    dstX1 = std::clamp(dstX1, dstX0, dstW);
    dstY1 = std::clamp(dstY1, dstY0, dstH);
    if (dstX1 <= dstX0 || dstY1 <= dstY0) return;

    if (fullSrcW == dstW && fullSrcH == dstH) {
        const size_t copyBytes = static_cast<size_t>(dstX1 - dstX0) * 4;
        for (int y = dstY0; y < dstY1; ++y) {
            std::memcpy(
                dst + (static_cast<size_t>(y) * static_cast<size_t>(dstW) + static_cast<size_t>(dstX0)) * 4,
                subSrc + static_cast<size_t>(y - subSrcY0) * static_cast<size_t>(subSrcStride) +
                    static_cast<size_t>(dstX0 - subSrcX0) * 4,
                copyBytes);
        }
        return;
    }

    if (dstW <= fullSrcW && dstH <= fullSrcH) {
        const int subDstW = dstX1 - dstX0;
        const int subDstH = dstY1 - dstY0;
        std::vector<BgraAxisSpan> xSpans(static_cast<size_t>(subDstW));
        std::vector<BgraAxisSpan> ySpans(static_cast<size_t>(subDstH));
        for (int i = 0; i < subDstW; ++i) xSpans[static_cast<size_t>(i)] = computeBgraAxisSpan(dstX0 + i, fullSrcW, dstW);
        for (int i = 0; i < subDstH; ++i) ySpans[static_cast<size_t>(i)] = computeBgraAxisSpan(dstY0 + i, fullSrcH, dstH);

        for (int yi = 0; yi < subDstH; ++yi) {
            const int y = dstY0 + yi;
            const BgraAxisSpan& ys = ySpans[static_cast<size_t>(yi)];
            uint8_t* outRow = dst + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
            for (int xi = 0; xi < subDstW; ++xi) {
                const int x = dstX0 + xi;
                const BgraAxisSpan& xs = xSpans[static_cast<size_t>(xi)];
                uint64_t sumB = 0, sumG = 0, sumR = 0, totalW = 0;
                for (int sy = ys.i0; sy <= ys.i1; ++sy) {
                    const uint32_t wy = (sy == ys.i0) ? ys.w0 : ((sy == ys.i1) ? ys.w1 : 256u);
                    if (wy == 0) continue;
                    const uint8_t* sRow = subSrc + static_cast<size_t>(sy - subSrcY0) * static_cast<size_t>(subSrcStride);
                    for (int sx = xs.i0; sx <= xs.i1; ++sx) {
                        const uint32_t wx = (sx == xs.i0) ? xs.w0 : ((sx == xs.i1) ? xs.w1 : 256u);
                        const uint64_t w = static_cast<uint64_t>(wx) * static_cast<uint64_t>(wy);
                        if (w == 0) continue;
                        const uint8_t* p = sRow + static_cast<size_t>(sx - subSrcX0) * 4;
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
                    const uint8_t* p = subSrc +
                        static_cast<size_t>(ys.i0 - subSrcY0) * static_cast<size_t>(subSrcStride) +
                        static_cast<size_t>(xs.i0 - subSrcX0) * 4;
                    d[0] = p[0];
                    d[1] = p[1];
                    d[2] = p[2];
                }
                d[3] = 0xFF;
            }
        }
        return;
    }

    for (int y = dstY0; y < dstY1; ++y) {
        const double fy = std::clamp(((y + 0.5) * fullSrcH) / dstH - 0.5, 0.0, static_cast<double>(fullSrcH - 1));
        const int sy0 = static_cast<int>(fy);
        const int sy1 = std::min(fullSrcH - 1, sy0 + 1);
        const int wy1 = static_cast<int>((fy - sy0) * 256.0 + 0.5);
        const int wy0 = 256 - wy1;
        const uint8_t* row0 = subSrc + static_cast<size_t>(sy0 - subSrcY0) * static_cast<size_t>(subSrcStride);
        const uint8_t* row1 = subSrc + static_cast<size_t>(sy1 - subSrcY0) * static_cast<size_t>(subSrcStride);
        uint8_t* outRow = dst + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
        for (int x = dstX0; x < dstX1; ++x) {
            const double fx = std::clamp(((x + 0.5) * fullSrcW) / dstW - 0.5, 0.0, static_cast<double>(fullSrcW - 1));
            const int sx0 = static_cast<int>(fx);
            const int sx1 = std::min(fullSrcW - 1, sx0 + 1);
            const int wx1 = static_cast<int>((fx - sx0) * 256.0 + 0.5);
            const int wx0 = 256 - wx1;
            const uint8_t* p00 = row0 + (sx0 - subSrcX0) * 4;
            const uint8_t* p10 = row0 + (sx1 - subSrcX0) * 4;
            const uint8_t* p01 = row1 + (sx0 - subSrcX0) * 4;
            const uint8_t* p11 = row1 + (sx1 - subSrcX0) * 4;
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

    ID3D11Texture2D* process(ID3D11Texture2D* srcBgra) {
        if (!processor_ || !srcBgra || !sameD3d11Device(srcBgra, device_.get())) return nullptr;
        D3D11_TEXTURE2D_DESC desc{};
        srcBgra->GetDesc(&desc);
        if (static_cast<int>(desc.Width) != inW_ || static_cast<int>(desc.Height) != inH_) return nullptr;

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
        DXGI_OUTDUPL_DESC duplDesc{};
        duplication_->GetDesc(&duplDesc);
        rotation_ = duplDesc.Rotation;
        return true;
    }

    ID3D11Device* device() const { return device_.get(); }
    ID3D11DeviceContext* context() const { return context_.get(); }

    bool initDeviceOnlyForSelfTest() {
        shutdown();
        static constexpr D3D_FEATURE_LEVEL kLevels[] = {
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        };
        D3D_FEATURE_LEVEL levelOut{};
        HRESULT hr = D3D11CreateDevice(
            nullptr,
            D3D_DRIVER_TYPE_HARDWARE,
            nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            kLevels,
            static_cast<UINT>(std::size(kLevels)),
            D3D11_SDK_VERSION,
            device_.put(),
            &levelOut,
            context_.put());
        if (FAILED(hr) || !device_ || !context_) {
            hr = D3D11CreateDevice(
                nullptr,
                D3D_DRIVER_TYPE_WARP,
                nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                kLevels,
                static_cast<UINT>(std::size(kLevels)),
                D3D11_SDK_VERSION,
                device_.put(),
                &levelOut,
                context_.put());
        }
        return SUCCEEDED(hr) && static_cast<bool>(device_) && static_cast<bool>(context_);
    }
    LUID adapterLuid() const { return adapterLuid_; }
    UINT vendorId() const { return vendorId_; }
    HRESULT lastDuplicateHr() const { return lastDuplicateHr_; }
    DXGI_MODE_ROTATION rotation() const { return rotation_; }

    // Per Microsoft DXGI Desktop Duplication spec (and DisplayManager::SetDirtyVert / WebRTC DxgiOutputDuplicator),
    // AcquireNextFrame's ID3D11Texture2D, GetFrameDirtyRects, and GetFrameMoveRects ALL share the exact same
    // unrotated surface coordinate space (`0..surfaceW x 0..surfaceH`). Since both D3d11VramVideoProcessor and
    // readbackScaledBgra scale directly from that unrotated surface to `(outW, outH)`, clamp directly in surface space.
    static RECT clampDxgiSurfaceRect(const RECT& r, int surfaceW, int surfaceH) {
        RECT out = r;
        if (out.left > out.right) std::swap(out.left, out.right);
        if (out.top > out.bottom) std::swap(out.top, out.bottom);
        out.left = std::clamp<LONG>(out.left, 0, surfaceW);
        out.top = std::clamp<LONG>(out.top, 0, surfaceH);
        out.right = std::clamp<LONG>(out.right, out.left, surfaceW);
        out.bottom = std::clamp<LONG>(out.bottom, out.top, surfaceH);
        return out;
    }

    // Pure-VRAM capture: copies the desktop texture into a persistent GPU texture (<0.08ms)
    // and immediately releases the DXGI frame lock so DWM composition never stalls.
    // Optionally collects read-only rotation-normalized DXGI DirtyRects + MoveRects metadata.
    CaptureStatus captureGpuTexture(
        DWORD timeoutMs,
        bool forceEmitEvenIfCursorOnly,
        ID3D11Texture2D*& outGpuTex,
        int& outSrcW,
        int& outSrcH,
        std::vector<RECT>* outDirtyRects = nullptr) {
        outGpuTex = nullptr;
        if (outDirtyRects) outDirtyRects->clear();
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

            if (outDirtyRects && frameInfo.TotalMetadataBufferSize > 0) {
                const UINT hintBytes = std::min<UINT>(frameInfo.TotalMetadataBufferSize, 256 * 1024);
                // 1. Read-only MoveRects (both source and destination become dirty relative to prior video frame)
                if (moveMetaBuf_.size() < hintBytes) {
                    moveMetaBuf_.resize(hintBytes);
                }
                UINT moveBytesReq = 0;
                HRESULT mhr = duplication_->GetFrameMoveRects(
                    static_cast<UINT>(moveMetaBuf_.size()),
                    reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(moveMetaBuf_.data()),
                    &moveBytesReq);
                if (mhr == DXGI_ERROR_MORE_DATA && moveBytesReq > 0 && moveBytesReq <= 512 * 1024) {
                    moveMetaBuf_.resize(moveBytesReq);
                    mhr = duplication_->GetFrameMoveRects(
                        static_cast<UINT>(moveMetaBuf_.size()),
                        reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(moveMetaBuf_.data()),
                        &moveBytesReq);
                }
                if (SUCCEEDED(mhr) && moveBytesReq >= sizeof(DXGI_OUTDUPL_MOVE_RECT)) {
                    const size_t moveCount = moveBytesReq / sizeof(DXGI_OUTDUPL_MOVE_RECT);
                    const auto* moves = reinterpret_cast<const DXGI_OUTDUPL_MOVE_RECT*>(moveMetaBuf_.data());
                    for (size_t i = 0; i < moveCount; ++i) {
                        const RECT& rawDst = moves[i].DestinationRect;
                        const RECT dstR = clampDxgiSurfaceRect(rawDst, outSrcW, outSrcH);
                        if (dstR.right > dstR.left && dstR.bottom > dstR.top) {
                            outDirtyRects->push_back(dstR);
                        }
                        const RECT rawSrc{
                            moves[i].SourcePoint.x,
                            moves[i].SourcePoint.y,
                            moves[i].SourcePoint.x + (rawDst.right - rawDst.left),
                            moves[i].SourcePoint.y + (rawDst.bottom - rawDst.top),
                        };
                        const RECT srcR = clampDxgiSurfaceRect(rawSrc, outSrcW, outSrcH);
                        if (srcR.right > srcR.left && srcR.bottom > srcR.top) {
                            outDirtyRects->push_back(srcR);
                        }
                    }
                }

                // 2. Read-only DirtyRects
                if (dirtyMetaBuf_.size() < hintBytes) {
                    dirtyMetaBuf_.resize(hintBytes);
                }
                UINT dirtyBytesReq = 0;
                HRESULT dhr = duplication_->GetFrameDirtyRects(
                    static_cast<UINT>(dirtyMetaBuf_.size()),
                    reinterpret_cast<RECT*>(dirtyMetaBuf_.data()),
                    &dirtyBytesReq);
                if (dhr == DXGI_ERROR_MORE_DATA && dirtyBytesReq > 0 && dirtyBytesReq <= 512 * 1024) {
                    dirtyMetaBuf_.resize(dirtyBytesReq);
                    dhr = duplication_->GetFrameDirtyRects(
                        static_cast<UINT>(dirtyMetaBuf_.size()),
                        reinterpret_cast<RECT*>(dirtyMetaBuf_.data()),
                        &dirtyBytesReq);
                }
                if (SUCCEEDED(dhr) && dirtyBytesReq >= sizeof(RECT)) {
                    const size_t rectCount = dirtyBytesReq / sizeof(RECT);
                    const auto* rects = reinterpret_cast<const RECT*>(dirtyMetaBuf_.data());
                    for (size_t i = 0; i < rectCount; ++i) {
                        const RECT tr = clampDxgiSurfaceRect(rects[i], outSrcW, outSrcH);
                        if (tr.right > tr.left && tr.bottom > tr.top) {
                            outDirtyRects->push_back(tr);
                        }
                    }
                }
            }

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

    bool readbackScaledBgra(ID3D11Texture2D* srcGpuTex, int dstW, int dstH, std::vector<uint8_t>& outBgra) {
        if (!srcGpuTex || !device_ || !context_) return false;
        D3D11_TEXTURE2D_DESC desc{};
        srcGpuTex->GetDesc(&desc);
        if (!ensureStaging(desc)) return false;

        context_->CopyResource(staging_.get(), srcGpuTex);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
            return false;
        }
        outBgra.resize(static_cast<size_t>(dstW) * static_cast<size_t>(dstH) * 4);
        resizeBgraBilinear(
            static_cast<const uint8_t*>(mapped.pData),
            static_cast<int>(desc.Width),
            static_cast<int>(desc.Height),
            static_cast<int>(mapped.RowPitch),
            outBgra.data(),
            dstW,
            dstH);
        context_->Unmap(staging_.get(), 0);
        return true;
    }

    bool readbackScaledSubrectBgra(
        ID3D11Texture2D* srcGpuTex,
        int dstW,
        int dstH,
        int subX0,
        int subY0,
        int subW,
        int subH,
        std::vector<uint8_t>& outBgra) {
        if (!srcGpuTex || !device_ || !context_ || dstW <= 0 || dstH <= 0 || subW <= 0 || subH <= 0) {
            return false;
        }
        D3D11_TEXTURE2D_DESC desc{};
        srcGpuTex->GetDesc(&desc);
        const int srcW = static_cast<int>(desc.Width);
        const int srcH = static_cast<int>(desc.Height);
        if (srcW <= 0 || srcH <= 0) return false;

        const int dstX0 = std::clamp(subX0, 0, dstW - 1);
        const int dstY0 = std::clamp(subY0, 0, dstH - 1);
        const int dstX1 = std::clamp(subX0 + subW, dstX0 + 1, dstW);
        const int dstY1 = std::clamp(subY0 + subH, dstY0 + 1, dstH);

        int srcX0 = 0, srcY0 = 0, srcX1 = 0, srcY1 = 0;
        computeBgraResizeSourceBox(srcW, srcH, dstW, dstH, dstX0, dstY0, dstX1, dstY1, srcX0, srcY0, srcX1, srcY1);
        const UINT copyW = static_cast<UINT>(srcX1 - srcX0);
        const UINT copyH = static_cast<UINT>(srcY1 - srcY0);
        if (!ensureSubStaging(desc, copyW, copyH)) return false;

        D3D11_BOX srcBox{};
        srcBox.left = static_cast<UINT>(srcX0);
        srcBox.top = static_cast<UINT>(srcY0);
        srcBox.front = 0;
        srcBox.right = static_cast<UINT>(srcX1);
        srcBox.bottom = static_cast<UINT>(srcY1);
        srcBox.back = 1;
        context_->CopySubresourceRegion(subStaging_.get(), 0, 0, 0, 0, srcGpuTex, 0, &srcBox);

        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(subStaging_.get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
            return false;
        }
        const size_t fullBytes = static_cast<size_t>(dstW) * static_cast<size_t>(dstH) * 4;
        if (outBgra.size() != fullBytes) {
            outBgra.resize(fullBytes);
        }
        resizeBgraBilinearSubrect(
            static_cast<const uint8_t*>(mapped.pData),
            srcX0,
            srcY0,
            static_cast<int>(mapped.RowPitch),
            srcW,
            srcH,
            outBgra.data(),
            dstW,
            dstH,
            dstX0,
            dstY0,
            dstX1,
            dstY1);
        context_->Unmap(subStaging_.get(), 0);
        return true;
    }

    CaptureStatus captureScaled(
        DWORD timeoutMs,
        int dstW,
        int dstH,
        bool forceEmitEvenIfCursorOnly,
        std::vector<uint8_t>& outBgra) {
        ID3D11Texture2D* gpuTex = nullptr;
        int srcW = 0, srcH = 0;
        const auto st = captureGpuTexture(timeoutMs, forceEmitEvenIfCursorOnly, gpuTex, srcW, srcH);
        if (st != CaptureStatus::FrameReady || !gpuTex) return st;
        if (!readbackScaledBgra(gpuTex, dstW, dstH, outBgra)) {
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
        subStaging_.reset();
        duplication_.reset();
        context_.reset();
        device_.reset();
        gpuCopyW_ = gpuCopyH_ = 0;
        stagingW_ = stagingH_ = 0;
        subStagingW_ = subStagingH_ = 0;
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

    bool ensureSubStaging(const D3D11_TEXTURE2D_DESC& srcDesc, UINT minW, UINT minH) {
        if (subStaging_ && subStagingW_ >= minW && subStagingH_ >= minH && subStagingFormat_ == srcDesc.Format) {
            return true;
        }
        const UINT targetW = std::min(srcDesc.Width, ((std::max(subStagingW_, minW) + 255u) & ~255u));
        const UINT targetH = std::min(srcDesc.Height, ((std::max(subStagingH_, minH) + 255u) & ~255u));
        subStaging_.reset();
        D3D11_TEXTURE2D_DESC sdesc = srcDesc;
        sdesc.Width = std::max(1u, targetW);
        sdesc.Height = std::max(1u, targetH);
        sdesc.Usage = D3D11_USAGE_STAGING;
        sdesc.BindFlags = 0;
        sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        sdesc.MiscFlags = 0;
        if (FAILED(device_->CreateTexture2D(&sdesc, nullptr, subStaging_.put())) || !subStaging_) {
            subStagingW_ = subStagingH_ = 0;
            return false;
        }
        subStagingW_ = sdesc.Width;
        subStagingH_ = sdesc.Height;
        subStagingFormat_ = srcDesc.Format;
        return true;
    }

    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    ComPtr<IDXGIOutputDuplication> duplication_;
    ComPtr<ID3D11Texture2D> gpuCopyTex_;
    ComPtr<ID3D11Texture2D> staging_;
    ComPtr<ID3D11Texture2D> subStaging_;
    UINT gpuCopyW_ = 0, gpuCopyH_ = 0;
    UINT stagingW_ = 0, stagingH_ = 0;
    UINT subStagingW_ = 0, subStagingH_ = 0;
    DXGI_FORMAT subStagingFormat_ = DXGI_FORMAT_UNKNOWN;
    LUID adapterLuid_{};
    UINT vendorId_ = 0;
    HRESULT lastDuplicateHr_ = S_OK;
    DXGI_MODE_ROTATION rotation_ = DXGI_MODE_ROTATION_IDENTITY;
    std::vector<uint8_t> dirtyMetaBuf_;
    std::vector<uint8_t> moveMetaBuf_;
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
    const DWORD rop = highQualityScreenshot ? (SRCCOPY | CAPTUREBLT) : SRCCOPY;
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
        bool forceKeyframe) {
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
                if (ID3D11Texture2D* nv12Tex = vramVp_.process(encBgraTex)) {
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
        if (!duplicator.readbackScaledBgra(srcBgraTex, width_, height_, cpuFallbackBgra_)) {
            return std::nullopt;
        }
        return encodeBgra(cpuFallbackBgra_.data(), forceKeyframe);
    }

    std::optional<EncodedH264Frame> encodeBgra(const uint8_t* bgra, bool forceKeyframe) {
        if (!mft_ || !bgra) return std::nullopt;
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

// ── Stream Controller ──

bool isLosslessBgraCacheHit(
    const std::optional<uint32_t>& cachedSeq,
    uint32_t baseVideoSeq,
    int cachedW,
    int cachedH,
    size_t cachedByteLen,
    int validX0,
    int validY0,
    int validX1,
    int validY1,
    int outW,
    int outH,
    int reqX0,
    int reqY0,
    int reqX1,
    int reqY1) {
    if (outW <= 0 || outH <= 0 || reqX1 <= reqX0 || reqY1 <= reqY0) return false;
    const size_t fullBytes = static_cast<size_t>(outW) * static_cast<size_t>(outH) * 4;
    return cachedSeq.has_value() &&
        *cachedSeq == baseVideoSeq &&
        cachedW == outW &&
        cachedH == outH &&
        cachedByteLen == fullBytes &&
        reqX0 >= validX0 &&
        reqY0 >= validY0 &&
        reqX1 <= validX1 &&
        reqY1 <= validY1;
}

class StreamController {
public:
    explicit StreamController(PacketWriter& writer) : writer_(writer), audioCapturer_(writer) {}
    ~StreamController() { stop(); }

    bool start(const JsonValue& params, JsonValue& outResult, std::string& outError) {
        if (!syncThreadInputDesktop()) {
            outError = "screen_recording_denied";
            return false;
        }
        const auto displays = enumerateDisplays();
        if (displays.empty()) {
            outError = "no_displays";
            return false;
        }
        const std::string reqDisplayId = params.find("displayId") ? params.find("displayId")->asString() : "";
        const DisplayInfo* disp = resolveDisplay(reqDisplayId, displays);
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
        const bool reqLosslessTiles = params.find("losslessTiles") ? params.find("losslessTiles")->asBool(false) : false;

        auto [outW, outH] = computeScaledDimensions(disp->physicalWidth, disp->physicalHeight, reqMaxDim, true);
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
        {
            std::lock_guard<std::mutex> lock(cfgMu_);
            display_ = *disp;
            codec_ = activeCodec;
            allowJpegFallback_ = allowJpegFallback;
            maxDimension_ = reqMaxDim;
            maxFps_ = reqFps;
            bitrateKbps_ = reqBitrate;
            quality_ = reqQuality;
            targetWidth_ = outW;
            targetHeight_ = outH;
            configGeneration_ = 1;
            appliedGeneration_ = 0;
            forceKeyframe_ = true;
            seq_ = 0;
            audioEnabled_ = reqAudio;
            losslessTilesEnabled_ = reqLosslessTiles;
        }

        running_.store(true);
        worker_ = std::thread(&StreamController::runLoop, this);
        audioCapturer_.setEnabled(reqAudio);

        JsonValue::Object res;
        res["started"] = true;
        res["displayId"] = disp->id;
        res["codec"] = activeCodec;
        res["width"] = targetWidth_;
        res["height"] = targetHeight_;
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
            auto displays = enumerateDisplaysCached(false);
            const DisplayInfo* resolved = resolveDisplay(didVal->asString(), displays);
            if (!resolved) {
                displays = enumerateDisplaysCached(true);
                resolved = resolveDisplay(didVal->asString(), displays);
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
        if (const auto* lt = params.find("losslessTiles"); lt && lt->isBool()) {
            losslessTilesEnabled_ = lt->asBool(false);
        }
        if (const auto* kf = params.find("requestKeyframe"); kf && kf->asBool()) {
            forceKeyframe_ = true;
        }
        if (rebuild) {
            auto [outW, outH] = computeScaledDimensions(display_.physicalWidth, display_.physicalHeight, maxDimension_, true);
            targetWidth_ = outW;
            targetHeight_ = outH;
            ++configGeneration_;
            forceKeyframe_ = true;
        }

        if (audioToggle.has_value()) {
            audioCapturer_.setEnabled(*audioToggle);
        }

        JsonValue::Object res;
        res["configured"] = true;
        res["displayId"] = display_.id;
        res["width"] = targetWidth_;
        res["height"] = targetHeight_;
        outResult = JsonValue(std::move(res));
        return true;
    }

    void stop() {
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
    bool audioEnabled_ = true;
    bool losslessTilesEnabled_ = false;
    uint32_t seq_ = 0;

    static bool encodeFeatheredTilePngWin(
        const uint8_t* canvasBgra,
        int canvasW,
        int canvasH,
        int tileX,
        int tileY,
        int tileW,
        int tileH,
        const CLSID& pngClsid,
        std::vector<uint8_t>& outPngBytes) {
        outPngBytes.clear();
        if (!canvasBgra || tileW < 1 || tileH < 1) return false;
        const bool featherLeft = tileX > 0;
        const bool featherTop = tileY > 0;
        const bool featherRight = (tileX + tileW) < canvasW;
        const bool featherBottom = (tileY + tileH) < canvasH;

        const int stride = tileW * 4;
        std::vector<uint8_t> argbPixels(static_cast<size_t>(stride) * static_cast<size_t>(tileH));
        for (int ly = 0; ly < tileH; ++ly) {
            int minDist = kLosslessFeatherPx;
            if (featherTop && ly < minDist) minDist = ly;
            if (featherBottom) {
                const int db = (tileH - 1) - ly;
                if (db < minDist) minDist = db;
            }
            const uint8_t* srcRow =
                canvasBgra + static_cast<size_t>(tileY + ly) * static_cast<size_t>(canvasW) * 4;
            uint8_t* dstRow = argbPixels.data() + static_cast<size_t>(ly) * static_cast<size_t>(stride);
            for (int lx = 0; lx < tileW; ++lx) {
                int d = minDist;
                if (featherLeft && lx < d) d = lx;
                if (featherRight) {
                    const int dr = (tileW - 1) - lx;
                    if (dr < d) d = dr;
                }
                const size_t sOff = static_cast<size_t>(tileX + lx) * 4;
                const size_t dOff = static_cast<size_t>(lx) * 4;
                // GDI+ PixelFormat32bppARGB uses straight (unpremultiplied) BGRA byte order on little-endian x86_64
                dstRow[dOff + 0] = srcRow[sOff + 0];
                dstRow[dOff + 1] = srcRow[sOff + 1];
                dstRow[dOff + 2] = srcRow[sOff + 2];
                dstRow[dOff + 3] = (d >= kLosslessFeatherPx)
                    ? 255
                    : kFeatherAlphaLut[static_cast<size_t>(std::max(0, d))];
            }
        }

        Gdiplus::Bitmap bmp(tileW, tileH, stride, PixelFormat32bppARGB, argbPixels.data());
        if (bmp.GetLastStatus() != Gdiplus::Ok) return false;
        ComPtr<IStream> stream;
        if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, stream.put())) || !stream) return false;
        if (bmp.Save(stream.get(), &pngClsid, nullptr) != Gdiplus::Ok) return false;
        HGLOBAL hg = nullptr;
        if (FAILED(GetHGlobalFromStream(stream.get(), &hg)) || !hg) return false;
        STATSTG stg{};
        if (FAILED(stream->Stat(&stg, STATFLAG_NONAME)) ||
            stg.cbSize.QuadPart <= 8 ||
            stg.cbSize.QuadPart > kMaxMediaFrameBytes) {
            return false;
        }
        const void* ptr = GlobalLock(hg);
        if (!ptr) return false;
        outPngBytes.resize(static_cast<size_t>(stg.cbSize.QuadPart));
        std::memcpy(outPngBytes.data(), ptr, outPngBytes.size());
        GlobalUnlock(hg);
        return true;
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

    void pollCursor(const DisplayInfo& activeDisp, std::string& lastCursorKey) {
        CURSORINFO ci{};
        ci.cbSize = sizeof(ci);
        if (!GetCursorInfo(&ci)) return;

        const auto displays = enumerateDisplaysCached(false);
        const DisplayInfo* containing = &activeDisp;
        for (const auto& d : displays) {
            if (ci.ptScreenPos.x >= d.physLeft && ci.ptScreenPos.x < d.physLeft + d.physicalWidth &&
                ci.ptScreenPos.y >= d.physTop && ci.ptScreenPos.y < d.physTop + d.physicalHeight) {
                containing = &d;
                break;
            }
        }

        const double normX = std::clamp(
            ((static_cast<double>(ci.ptScreenPos.x - containing->physLeft)) /
             static_cast<double>(std::max(1, containing->physicalWidth))) *
                1000.0,
            0.0,
            1000.0);
        const double normY = std::clamp(
            ((static_cast<double>(ci.ptScreenPos.y - containing->physTop)) /
             static_cast<double>(std::max(1, containing->physicalHeight))) *
                1000.0,
            0.0,
            1000.0);
        const bool visible = (ci.flags & CURSOR_SHOWING) != 0;
        const std::string shape = detectCursorShape(ci.hCursor);
        const int qx = static_cast<int>(std::lround(normX * 10.0));
        const int qy = static_cast<int>(std::lround(normY * 10.0));
        const std::string key = containing->id + ":" + std::to_string(qx) + ":" + std::to_string(qy) +
            ":" + (visible ? "1" : "0") + ":" + shape;
        if (key == lastCursorKey) return;
        lastCursorKey = key;

        JsonValue::Object cursorObj;
        cursorObj["displayId"] = containing->id;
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
        std::string lastCursorKey;
        uint64_t lastFrameMs = 0;
        auto nextFrameDue = std::chrono::steady_clock::now();
        uint64_t lastRefinementMs = 0;
        uint64_t lastCursorMs = 0;
        uint64_t lastDxgiRetryMs = 0;
        int appliedBitrate = 0;
        int appliedFps = 0;
        int stillRefinementRemaining = 0;
        int consecutiveEncodeFailures = 0;
        CLSID pngClsid{};
        const bool hasPngEncoder = findGdiplusEncoderClsid(L"image/png", pngClsid);
        std::vector<RECT> dxgiDirtyRects;
        std::vector<uint8_t> dirtyCells;
        std::vector<uint8_t> noMergeCells;
        std::vector<uint8_t> losslessBgra;
        std::optional<uint32_t> losslessBgraSeq;
        int losslessBgraW = 0;
        int losslessBgraH = 0;
        int losslessBgraValidX0 = 0;
        int losslessBgraValidY0 = 0;
        int losslessBgraValidX1 = 0;
        int losslessBgraValidY1 = 0;
        std::vector<uint8_t> tilePngBytes;
        std::vector<uint8_t> tilePayloadBuf;
        int gridCols = 0;
        int gridRows = 0;
        bool losslessPending = false;
        bool prevLosslessTiles = false;
        uint64_t lastMotionMs = 0;
        uint64_t nextLosslessPassMs = 0;
        std::optional<uint32_t> lastEmittedVideoSeq;
        uint32_t tileSeqCounter = 0;

        auto ensureDirtyGrid = [&](int w, int h, bool markAllDirty) {
            const int cols = (w + kLosslessCellPx - 1) / kLosslessCellPx;
            const int rows = (h + kLosslessCellPx - 1) / kLosslessCellPx;
            const size_t count = static_cast<size_t>(std::max(1, cols * rows));
            if (cols != gridCols || rows != gridRows || dirtyCells.size() != count || noMergeCells.size() != count) {
                gridCols = cols;
                gridRows = rows;
                dirtyCells.assign(count, markAllDirty ? 1 : 0);
                noMergeCells.assign(count, 0);
            } else if (markAllDirty) {
                std::fill(dirtyCells.begin(), dirtyCells.end(), 1);
                std::fill(noMergeCells.begin(), noMergeCells.end(), 0);
            }
        };

        auto markDirtyRectsScaled = [&](const std::vector<RECT>& rects, int srcW, int srcH, int dstW, int dstH) {
            ensureDirtyGrid(dstW, dstH, false);
            if (rects.empty() || srcW <= 0 || srcH <= 0) {
                std::fill(dirtyCells.begin(), dirtyCells.end(), 1);
                std::fill(noMergeCells.begin(), noMergeCells.end(), 0);
                return;
            }
            const double sx = static_cast<double>(dstW) / static_cast<double>(srcW);
            const double sy = static_cast<double>(dstH) / static_cast<double>(srcH);
            for (const RECT& r : rects) {
                if (r.right <= r.left || r.bottom <= r.top) continue;
                const int px0 = std::clamp(static_cast<int>(std::floor(r.left * sx)), 0, dstW - 1);
                const int py0 = std::clamp(static_cast<int>(std::floor(r.top * sy)), 0, dstH - 1);
                const int px1 = std::clamp(static_cast<int>(std::ceil(r.right * sx)), px0 + 1, dstW);
                const int py1 = std::clamp(static_cast<int>(std::ceil(r.bottom * sy)), py0 + 1, dstH);
                const int cx0 = std::clamp(px0 / kLosslessCellPx, 0, gridCols - 1);
                const int cy0 = std::clamp(py0 / kLosslessCellPx, 0, gridRows - 1);
                const int cx1 = std::clamp((px1 - 1) / kLosslessCellPx, cx0, gridCols - 1);
                const int cy1 = std::clamp((py1 - 1) / kLosslessCellPx, cy0, gridRows - 1);
                for (int cy = cy0; cy <= cy1; ++cy) {
                    for (int cx = cx0; cx <= cx1; ++cx) {
                        const size_t idx = static_cast<size_t>(cy * gridCols + cx);
                        dirtyCells[idx] = 1;
                        noMergeCells[idx] = 0;
                    }
                }
            }
        };

        while (running_.load()) {
            syncThreadInputDesktop(false);

            DisplayInfo disp;
            std::string codec;
            int outW = 1920, outH = 1080, fps = 30, bitrate = 2400, quality = 68;
            bool needRebuild = false;
            bool forceKeyframe = false;
            bool losslessTiles = false;
            {
                std::lock_guard<std::mutex> lock(cfgMu_);
                disp = display_;
                codec = codec_;
                outW = targetWidth_;
                outH = targetHeight_;
                fps = maxFps_;
                bitrate = bitrateKbps_;
                quality = quality_;
                losslessTiles = losslessTilesEnabled_;
                if (appliedGeneration_ != configGeneration_) {
                    appliedGeneration_ = configGeneration_;
                    needRebuild = true;
                }
                if (forceKeyframe_) {
                    forceKeyframe = true;
                    forceKeyframe_ = false;
                }
            }

            if (needRebuild) {
                ensureDirtyGrid(outW, outH, true);
                losslessPending = true;
                nextLosslessPassMs = 0;
                lastEmittedVideoSeq.reset();
                losslessBgraSeq.reset();
                losslessBgraW = 0;
                losslessBgraH = 0;
                losslessBgraValidX0 = losslessBgraValidY0 = losslessBgraValidX1 = losslessBgraValidY1 = 0;
            } else if (forceKeyframe || (losslessTiles && !prevLosslessTiles)) {
                ensureDirtyGrid(outW, outH, true);
                losslessPending = true;
                nextLosslessPassMs = 0;
                losslessBgraSeq.reset();
                losslessBgraValidX0 = losslessBgraValidY0 = losslessBgraValidX1 = losslessBgraValidY1 = 0;
                if (lastMotionMs == 0) {
                    lastMotionMs = monotonicMillis();
                }
            }
            prevLosslessTiles = losslessTiles;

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
                } else {
                    hasEverCaptured = (dxgi.lastGpuTexture() != nullptr) || !cachedBgra.empty();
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
                pollCursor(disp, lastCursorKey);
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
                const DWORD waitMs = hasEverCaptured ? 3 : 40;
                const auto st = dxgi.captureGpuTexture(
                    waitMs,
                    !hasEverCaptured,
                    gpuTex,
                    srcW,
                    srcH,
                    losslessTiles ? &dxgiDirtyRects : nullptr);
                if (st == CaptureStatus::LostOrUnsupported) {
                    if (forceKeyframe) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        forceKeyframe_ = true;
                    }
                    dxgi.shutdown();
                    useDxgi = false;
                    lastDxgiRetryMs = monotonicMillis();
                    continue;
                }

                std::optional<EncodedH264Frame> encoded;
                bool isStaticRefinement = false;
                bool attemptedEncode = false;
                if (st == CaptureStatus::FrameReady && gpuTex) {
                    hasEverCaptured = true;
                    losslessBgraSeq.reset();
                    nextLosslessPassMs = 0;
                    stillRefinementRemaining = forceKeyframe ? 3 : 6;
                    lastRefinementMs = monotonicMillis();
                    lastMotionMs = lastRefinementMs;
                    if (losslessTiles) {
                        markDirtyRectsScaled(dxgiDirtyRects, srcW, srcH, outW, outH);
                        losslessPending = true;
                    }
                    attemptedEncode = true;
                    encoded = h264->encodeTexture(gpuTex, dxgi, forceKeyframe);
                } else if (!hasEverCaptured) {
                    // Completely motionless desktop on frame 0: grab 1 initial GDI snapshot to seed IDR immediately
                    if (captureGdiBitBlt(disp.physLeft, disp.physTop, disp.physicalWidth, disp.physicalHeight, outW, outH, cachedBgra)) {
                        hasEverCaptured = true;
                        losslessBgraSeq.reset();
                        nextLosslessPassMs = 0;
                        stillRefinementRemaining = 2;
                        lastRefinementMs = monotonicMillis();
                        lastMotionMs = lastRefinementMs;
                        if (losslessTiles) {
                            ensureDirtyGrid(outW, outH, true);
                            losslessPending = true;
                        }
                        attemptedEncode = true;
                        encoded = h264->encodeBgra(cachedBgra.data(), true);
                    }
                } else if (forceKeyframe) {
                    nextLosslessPassMs = 0;
                    stillRefinementRemaining = 2;
                    lastRefinementMs = monotonicMillis();
                    lastMotionMs = lastRefinementMs;
                    if (ID3D11Texture2D* lastGpu = dxgi.lastGpuTexture()) {
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(lastGpu, dxgi, true);
                    } else if (!cachedBgra.empty()) {
                        attemptedEncode = true;
                        encoded = h264->encodeBgra(cachedBgra.data(), true);
                    }
                } else if (
                    losslessTiles &&
                    hasPngEncoder &&
                    losslessPending &&
                    stillRefinementRemaining == 0 &&
                    lastEmittedVideoSeq.has_value() &&
                    (monotonicMillis() - lastMotionMs >= kLosslessStillnessMs) &&
                    (monotonicMillis() >= nextLosslessPassMs)) {
                    ensureDirtyGrid(outW, outH, false);
                    int minCx = gridCols, minCy = gridRows, maxCx = -1, maxCy = -1;
                    for (int cy = 0; cy < gridRows; ++cy) {
                        for (int cx = 0; cx < gridCols; ++cx) {
                            if (dirtyCells[static_cast<size_t>(cy * gridCols + cx)]) {
                                minCx = std::min(minCx, cx);
                                minCy = std::min(minCy, cy);
                                maxCx = std::max(maxCx, cx);
                                maxCy = std::max(maxCy, cy);
                            }
                        }
                    }
                    const uint32_t baseVideoSeq = *lastEmittedVideoSeq;
                    const bool havePixels = [&]() -> bool {
                        if (maxCx < minCx || maxCy < minCy) return false;
                        const int reqX0 = std::max(0, minCx * kLosslessCellPx - kLosslessCollarPx);
                        const int reqY0 = std::max(0, minCy * kLosslessCellPx - kLosslessCollarPx);
                        const int reqX1 = std::min(outW, (maxCx + 1) * kLosslessCellPx + kLosslessCollarPx);
                        const int reqY1 = std::min(outH, (maxCy + 1) * kLosslessCellPx + kLosslessCollarPx);
                        if (isLosslessBgraCacheHit(
                                losslessBgraSeq,
                                baseVideoSeq,
                                losslessBgraW,
                                losslessBgraH,
                                losslessBgra.size(),
                                losslessBgraValidX0,
                                losslessBgraValidY0,
                                losslessBgraValidX1,
                                losslessBgraValidY1,
                                outW,
                                outH,
                                reqX0,
                                reqY0,
                                reqX1,
                                reqY1)) {
                            return true;
                        }
                        if (ID3D11Texture2D* lastGpu = dxgi.lastGpuTexture()) {
                            const int64_t subArea = static_cast<int64_t>(reqX1 - reqX0) * static_cast<int64_t>(reqY1 - reqY0);
                            const int64_t fullArea = static_cast<int64_t>(outW) * static_cast<int64_t>(outH);
                            const bool useSubrect = (subArea * 2 < fullArea);
                            const bool ok = useSubrect
                                ? dxgi.readbackScaledSubrectBgra(
                                      lastGpu,
                                      outW,
                                      outH,
                                      reqX0,
                                      reqY0,
                                      reqX1 - reqX0,
                                      reqY1 - reqY0,
                                      losslessBgra)
                                : dxgi.readbackScaledBgra(lastGpu, outW, outH, losslessBgra);
                            if (ok) {
                                losslessBgraSeq = baseVideoSeq;
                                losslessBgraW = outW;
                                losslessBgraH = outH;
                                losslessBgraValidX0 = useSubrect ? reqX0 : 0;
                                losslessBgraValidY0 = useSubrect ? reqY0 : 0;
                                losslessBgraValidX1 = useSubrect ? reqX1 : outW;
                                losslessBgraValidY1 = useSubrect ? reqY1 : outH;
                            }
                            return ok;
                        }
                        if (static_cast<int>(cachedBgra.size()) == outW * outH * 4) {
                            losslessBgra = cachedBgra;
                            losslessBgraSeq = baseVideoSeq;
                            losslessBgraW = outW;
                            losslessBgraH = outH;
                            losslessBgraValidX0 = 0;
                            losslessBgraValidY0 = 0;
                            losslessBgraValidX1 = outW;
                            losslessBgraValidY1 = outH;
                            return true;
                        }
                        return false;
                    }();
                    if (havePixels) {
                        static constexpr int kMaxEncodeAttemptsPerPass = 4;
                        int emittedBoxes = 0;
                        int encodeAttempts = 0;
                        bool anyRemainingDirty = false;
                        bool stopTilePass = false;
                        for (int cy = 0; cy < gridRows && emittedBoxes < 4 && encodeAttempts < kMaxEncodeAttemptsPerPass && !stopTilePass; ++cy) {
                            for (int cx = 0; cx < gridCols && emittedBoxes < 4 && encodeAttempts < kMaxEncodeAttemptsPerPass && !stopTilePass; ++cx) {
                                const size_t originIdx = static_cast<size_t>(cy * gridCols + cx);
                                if (!dirtyCells[originIdx]) continue;
                                const bool canMergeOrigin = (noMergeCells[originIdx] == 0);
                                int endCx = cx;
                                if (canMergeOrigin) {
                                    while ((endCx + 1) < gridCols &&
                                           (endCx + 1 - cx) < 4 &&
                                           dirtyCells[static_cast<size_t>(cy * gridCols + (endCx + 1))] &&
                                           noMergeCells[static_cast<size_t>(cy * gridCols + (endCx + 1))] == 0) {
                                        ++endCx;
                                    }
                                }
                                int endCy = cy;
                                if (canMergeOrigin) {
                                    while ((endCy + 1) < gridRows && (endCy + 1 - cy) < 4) {
                                        bool rowAllDirty = true;
                                        for (int tx = cx; tx <= endCx; ++tx) {
                                            const size_t nextIdx = static_cast<size_t>((endCy + 1) * gridCols + tx);
                                            if (!dirtyCells[nextIdx] || noMergeCells[nextIdx] != 0) {
                                                rowAllDirty = false;
                                                break;
                                            }
                                        }
                                        if (!rowAllDirty) break;
                                        ++endCy;
                                    }
                                }
                                for (int ty = cy; ty <= endCy; ++ty) {
                                    for (int tx = cx; tx <= endCx; ++tx) {
                                        dirtyCells[static_cast<size_t>(ty * gridCols + tx)] = 0;
                                    }
                                }

                                auto computeTileAndEncode = [&](int boxEndCx, int boxEndCy, int& outTileX, int& outTileY, int& outTileW, int& outTileH) -> bool {
                                    ++encodeAttempts;
                                    const int rx0 = cx * kLosslessCellPx;
                                    const int ry0 = cy * kLosslessCellPx;
                                    const int rx1 = std::min(outW, (boxEndCx + 1) * kLosslessCellPx);
                                    const int ry1 = std::min(outH, (boxEndCy + 1) * kLosslessCellPx);
                                    outTileX = std::max(0, rx0 - kLosslessCollarPx);
                                    outTileY = std::max(0, ry0 - kLosslessCollarPx);
                                    outTileW = std::min(outW, rx1 + kLosslessCollarPx) - outTileX;
                                    outTileH = std::min(outH, ry1 + kLosslessCollarPx) - outTileY;
                                    if (outTileW < 8 || outTileH < 8) return false;
                                    const double areaCells = std::max(
                                        1.0,
                                        (static_cast<double>(outTileW) * static_cast<double>(outTileH)) /
                                            static_cast<double>(kLosslessCellPx * kLosslessCellPx));
                                    const size_t maxAllowedPng = std::min<size_t>(
                                        kMaxMediaFrameBytes - kOrbdHeaderBytes - kLosslessTileHeaderBytes,
                                        static_cast<size_t>(std::ceil(areaCells * static_cast<double>(kLosslessMaxBytesPerCell))));
                                    return encodeFeatheredTilePngWin(
                                               losslessBgra.data(),
                                               outW,
                                               outH,
                                               outTileX,
                                               outTileY,
                                               outTileW,
                                               outTileH,
                                               pngClsid,
                                               tilePngBytes) &&
                                        tilePngBytes.size() <= maxAllowedPng;
                                };

                                int tileX = 0, tileY = 0, tileW = 0, tileH = 0;
                                if (!computeTileAndEncode(endCx, endCy, tileX, tileY, tileW, tileH)) {
                                    if (endCx > cx || endCy > cy) {
                                        // Multi-cell box mixed high-entropy photo with text: mark sub-cells as no-merge,
                                        // re-queue sibling sub-cells, and retry `(cx, cy)` individually so adjacent text still sharpens!
                                        for (int ty = cy; ty <= endCy; ++ty) {
                                            for (int tx = cx; tx <= endCx; ++tx) {
                                                const size_t idx = static_cast<size_t>(ty * gridCols + tx);
                                                noMergeCells[idx] = 1;
                                                if (ty != cy || tx != cx) {
                                                    dirtyCells[idx] = 1;
                                                }
                                            }
                                        }
                                        if (encodeAttempts >= kMaxEncodeAttemptsPerPass) {
                                            dirtyCells[originIdx] = 1;
                                            stopTilePass = true;
                                            break;
                                        }
                                        if (!computeTileAndEncode(cx, cy, tileX, tileY, tileW, tileH)) {
                                            continue;
                                        }
                                    } else {
                                        continue;
                                    }
                                }
                                ++emittedBoxes;

                                tilePayloadBuf.resize(kLosslessTileHeaderBytes + tilePngBytes.size());
                                tilePayloadBuf[0] = static_cast<uint8_t>((baseVideoSeq >> 24) & 0xFF);
                                tilePayloadBuf[1] = static_cast<uint8_t>((baseVideoSeq >> 16) & 0xFF);
                                tilePayloadBuf[2] = static_cast<uint8_t>((baseVideoSeq >> 8) & 0xFF);
                                tilePayloadBuf[3] = static_cast<uint8_t>(baseVideoSeq & 0xFF);
                                tilePayloadBuf[4] = static_cast<uint8_t>((tileX >> 8) & 0xFF);
                                tilePayloadBuf[5] = static_cast<uint8_t>(tileX & 0xFF);
                                tilePayloadBuf[6] = static_cast<uint8_t>((tileY >> 8) & 0xFF);
                                tilePayloadBuf[7] = static_cast<uint8_t>(tileY & 0xFF);
                                tilePayloadBuf[8] = static_cast<uint8_t>((tileW >> 8) & 0xFF);
                                tilePayloadBuf[9] = static_cast<uint8_t>(tileW & 0xFF);
                                tilePayloadBuf[10] = static_cast<uint8_t>((tileH >> 8) & 0xFF);
                                tilePayloadBuf[11] = static_cast<uint8_t>(tileH & 0xFF);
                                std::memcpy(
                                    tilePayloadBuf.data() + kLosslessTileHeaderBytes,
                                    tilePngBytes.data(),
                                    tilePngBytes.size());

                                tileSeqCounter = (tileSeqCounter + 1) & 0x7FFFFFFFU;
                                if (tileSeqCounter == 0) tileSeqCounter = 1;
                                const uint32_t tileFrameSeq = kTileSeqFlag | tileSeqCounter;
                                const uint32_t tsTile = static_cast<uint32_t>(monotonicMillis() & 0xFFFFFFFFULL);
                                writer_.sendMedia(
                                    kCodecPngTile,
                                    false,
                                    outW,
                                    outH,
                                    disp.scalePercent(),
                                    tileFrameSeq,
                                    tsTile,
                                    tilePayloadBuf.data(),
                                    tilePayloadBuf.size());
                            }
                        }
                        for (uint8_t flag : dirtyCells) {
                            if (flag != 0) {
                                anyRemainingDirty = true;
                                break;
                            }
                        }
                        losslessPending = anyRemainingDirty;
                        nextLosslessPassMs = anyRemainingDirty ? (monotonicMillis() + 45) : 0;
                    } else {
                        losslessPending = false;
                        nextLosslessPassMs = 0;
                    }
                    nextFrameDue = std::chrono::steady_clock::now() + std::chrono::milliseconds(losslessPending ? 16 : 8);
                    continue;
                } else if (h264->isHardware() && dxgi.lastGpuTexture() != nullptr) {
                    // Constant-cadence VRAM P_SKIP pacing (<0.2ms GPU, ~300-800B slice, 0% CPU):
                    // run full cadence during the 6-frame static refinement window, then pause idle P_SKIP
                    // once Build-to-Lossless still overlays have settled so `seq` stays locked to `baseVideoSeq`
                    // (0 B/s idle motionless video bandwidth and 0 premature overlay teardown).
                    if (stillRefinementRemaining > 0) {
                        --stillRefinementRemaining;
                        isStaticRefinement = true;
                        lastRefinementMs = monotonicMillis();
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(dxgi.lastGpuTexture(), dxgi, false);
                    } else if (
                        losslessTiles &&
                        hasPngEncoder &&
                        lastMotionMs > 0 &&
                        (monotonicMillis() - lastMotionMs >= kLosslessStillnessMs)) {
                        nextFrameDue = std::chrono::steady_clock::now() + std::chrono::milliseconds(8);
                        continue;
                    } else if (fps <= 60 || (monotonicMillis() - lastFrameMs >= 33)) {
                        lastRefinementMs = monotonicMillis();
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(dxgi.lastGpuTexture(), dxgi, false);
                    } else {
                        continue;
                    }
                } else if (stillRefinementRemaining > 0 && (monotonicMillis() - lastRefinementMs >= 33)) {
                    --stillRefinementRemaining;
                    lastRefinementMs = monotonicMillis();
                    isStaticRefinement = true;
                    if (ID3D11Texture2D* lastGpu = dxgi.lastGpuTexture()) {
                        attemptedEncode = true;
                        encoded = h264->encodeTexture(lastGpu, dxgi, false);
                    } else if (!cachedBgra.empty()) {
                        attemptedEncode = true;
                        encoded = h264->encodeBgra(cachedBgra.data(), false);
                    }
                } else {
                    continue;
                }

                if (encoded) {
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
                        lastEmittedVideoSeq = curSeq;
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
                const auto st = dxgi.captureScaled(waitMs, outW, outH, cachedBgra.empty(), frameBgra);
                if (st == CaptureStatus::FrameReady) {
                    gotNewPixels = true;
                } else if (st == CaptureStatus::LostOrUnsupported) {
                    dxgi.shutdown();
                    useDxgi = false;
                }
            }
            if (!useDxgi && !gotNewPixels) {
                if (captureGdiBitBlt(
                        disp.physLeft,
                        disp.physTop,
                        disp.physicalWidth,
                        disp.physicalHeight,
                        outW,
                        outH,
                        frameBgra)) {
                    gotNewPixels = true;
                }
            }
            if (!gotNewPixels && cachedBgra.empty()) {
                if (captureGdiBitBlt(
                        disp.physLeft,
                        disp.physTop,
                        disp.physicalWidth,
                        disp.physicalHeight,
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
static std::vector<std::pair<WORD, bool>> gHeldVirtualKeys;

void trackHeldKeyDown(WORD vk, bool extended) {
    std::lock_guard<std::mutex> lock(gHeldKeysMu);
    for (const auto& p : gHeldVirtualKeys) {
        if (p.first == vk) return;
    }
    gHeldVirtualKeys.emplace_back(vk, extended);
}

void trackHeldKeyUp(WORD vk) {
    std::lock_guard<std::mutex> lock(gHeldKeysMu);
    gHeldVirtualKeys.erase(
        std::remove_if(gHeldVirtualKeys.begin(), gHeldVirtualKeys.end(), [&](const auto& p) { return p.first == vk; }),
        gHeldVirtualKeys.end());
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
    std::vector<std::pair<WORD, bool>> heldKeys;
    {
        std::lock_guard<std::mutex> lock(gHeldKeysMu);
        heldKeys.swap(gHeldVirtualKeys);
    }
    if (held == 0 && heldKeys.empty()) return;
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
    for (auto it = heldKeys.rbegin(); it != heldKeys.rend(); ++it) {
        appendVkInput(batch, it->first, it->second, true);
    }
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

bool applyInputEvents(const JsonValue& eventsVal, int& outApplied, std::string& outError) {
    if (!eventsVal.isArray()) {
        outError = "invalid_events";
        return false;
    }
    if (!syncThreadInputDesktop(false) && !syncThreadInputDesktop(true)) {
        outError = "accessibility_denied";
        return false;
    }

    auto displays = enumerateDisplaysCached(false);
    if (displays.empty()) {
        displays = enumerateDisplaysCached(true);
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

        if (kind == "mouse") {
            const std::string action = ev.find("action") ? ev.find("action")->asString() : "";
            std::string btn = ev.find("button") ? ev.find("button")->asString("left") : "left";
            for (char& c : btn) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

            POINT cur{};
            GetCursorPos(&cur);
            double targetPhysX = cur.x;
            double targetPhysY = cur.y;
            bool hasPositionMove = false;

            const auto* nx = ev.find("normX");
            const auto* ny = ev.find("normY");
            const auto* lxNode = ev.find("x");
            const auto* lyNode = ev.find("y");
            if (nx && ny && nx->isNumber() && ny->isNumber()) {
                const std::string did = ev.find("displayId") ? ev.find("displayId")->asString() : "";
                const DisplayInfo* disp = resolveDisplay(did, displays);
                if (!disp && !did.empty()) {
                    displays = enumerateDisplaysCached(true);
                    disp = resolveDisplay(did, displays);
                }
                if (disp) {
                    const double clampedX = std::clamp(nx->asDouble(), 0.0, 1000.0);
                    const double clampedY = std::clamp(ny->asDouble(), 0.0, 1000.0);
                    targetPhysX = disp->physLeft + (clampedX / 1000.0) * std::max(1, disp->physicalWidth - 1);
                    targetPhysY = disp->physTop + (clampedY / 1000.0) * std::max(1, disp->physicalHeight - 1);
                    hasPositionMove = true;
                }
            } else if (lxNode && lyNode && lxNode->isNumber() && lyNode->isNumber()) {
                const std::string did = ev.find("displayId") ? ev.find("displayId")->asString() : "";
                const DisplayInfo* disp = resolveDisplay(did, displays);
                if (!disp && !did.empty()) {
                    displays = enumerateDisplaysCached(true);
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
                    const int sx = ev.find("scrollX") ? ev.find("scrollX")->asInt(0) : 0;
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
            const auto mods = parseModifiers(ev.find("modifiers"));
            std::vector<INPUT> batch;
            for (const auto& [vk, ext] : mods) appendVkInput(batch, vk, ext, false);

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
                const int sx = ev.find("scrollX") ? ev.find("scrollX")->asInt(0) : 0;
                if (sy != 0) pushMouse(MOUSEEVENTF_WHEEL, static_cast<DWORD>(static_cast<int32_t>(sy)));
                if (sx != 0) pushMouse(MOUSEEVENTF_HWHEEL, static_cast<DWORD>(static_cast<int32_t>(sx)));
            } else {
                continue;
            }

            for (auto it = mods.rbegin(); it != mods.rend(); ++it) {
                appendVkInput(batch, it->first, it->second, true);
            }
            sendInputWithDesktopRetry(batch);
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
                if (mapped->needsShift) {
                    bool hasShift = false;
                    for (const auto& [vk, _] : mods) {
                        if (vk == VK_LSHIFT || vk == VK_RSHIFT || vk == VK_SHIFT) hasShift = true;
                    }
                    if (!hasShift) mods.emplace_back(VK_LSHIFT, false);
                }
                std::vector<INPUT> batch;
                if (action == "down") {
                    for (const auto& [vk, ext] : mods) {
                        appendVkInput(batch, vk, ext, false);
                        trackHeldKeyDown(vk, ext);
                    }
                    appendVkInput(batch, mapped->vk, mapped->extended, false);
                    trackHeldKeyDown(mapped->vk, mapped->extended);
                } else if (action == "up") {
                    appendVkInput(batch, mapped->vk, mapped->extended, true);
                    trackHeldKeyUp(mapped->vk);
                    for (auto it = mods.rbegin(); it != mods.rend(); ++it) {
                        appendVkInput(batch, it->first, it->second, true);
                        trackHeldKeyUp(it->first);
                    }
                } else if (action == "press") {
                    for (const auto& [vk, ext] : mods) appendVkInput(batch, vk, ext, false);
                    appendVkInput(batch, mapped->vk, mapped->extended, false);
                    appendVkInput(batch, mapped->vk, mapped->extended, true);
                    for (auto it = mods.rbegin(); it != mods.rend(); ++it) {
                        appendVkInput(batch, it->first, it->second, true);
                    }
                } else {
                    continue;
                }
                sendInputWithDesktopRetry(batch);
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
    LegacyConsoleText,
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
    if (fgCls == L"cabinetwclass" || fgCls == L"explorewclass" ||
        fgCls == L"progman" || fgCls == L"workerw" ||
        fgCls == L"cascadia_hosting_window_class" ||
        fgCls == L"virtualconsoleclass" || fgCls == L"mintty") {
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

bool writeClipboardImageWin(const std::vector<uint8_t>& pngBytes, const std::vector<uint8_t>& dibBytes) {
    syncThreadInputDesktop();
    if (!openClipboardWithRetry()) return false;
    if (!EmptyClipboard()) {
        CloseClipboard();
        return false;
    }
    bool ok = false;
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
    CloseClipboard();
    return ok;
}

bool writeClipboardHdropWin(const std::vector<std::wstring>& widePaths) {
    if (widePaths.empty()) return false;
    syncThreadInputDesktop();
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

    // Verify 4K (3840x2160) D3D11 GPU partial subrect readback -> full-grid cache miss upgrade (zero black-tile corruption)
    DxgiDuplicator selfDxgi;
    if (!selfDxgi.initDeviceOnlyForSelfTest()) {
        std::fprintf(stderr, "Failed to initialize D3D11 device for subrect readback self-test\n");
        return 9;
    }
    constexpr int k4kW = 3840;
    constexpr int k4kH = 2160;
    std::vector<uint8_t> init4k(static_cast<size_t>(k4kW) * static_cast<size_t>(k4kH) * 4);
    for (int y = 0; y < k4kH; ++y) {
        uint8_t* row = init4k.data() + static_cast<size_t>(y) * static_cast<size_t>(k4kW) * 4;
        for (int x = 0; x < k4kW; ++x) {
            row[x * 4 + 0] = static_cast<uint8_t>(40 + ((x + y) % 180)); // B
            row[x * 4 + 1] = static_cast<uint8_t>(50 + ((x * 3) % 170)); // G
            row[x * 4 + 2] = static_cast<uint8_t>(60 + ((y * 5) % 160)); // R
            row[x * 4 + 3] = 255;                                        // A
        }
    }
    D3D11_TEXTURE2D_DESC texDesc{};
    texDesc.Width = k4kW;
    texDesc.Height = k4kH;
    texDesc.MipLevels = 1;
    texDesc.ArraySize = 1;
    texDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    texDesc.SampleDesc.Count = 1;
    texDesc.Usage = D3D11_USAGE_DEFAULT;
    texDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    D3D11_SUBRESOURCE_DATA subData{};
    subData.pSysMem = init4k.data();
    subData.SysMemPitch = static_cast<UINT>(k4kW * 4);
    ComPtr<ID3D11Texture2D> gpuTex4k;
    if (FAILED(selfDxgi.device()->CreateTexture2D(&texDesc, &subData, gpuTex4k.put())) || !gpuTex4k) {
        std::fprintf(stderr, "Failed to create 3840x2160 D3D11 texture\n");
        return 10;
    }

    std::vector<uint8_t> losslessBgra(static_cast<size_t>(k4kW) * static_cast<size_t>(k4kH) * 4, 0);
    if (!selfDxgi.readbackScaledSubrectBgra(gpuTex4k.get(), k4kW, k4kH, 0, 0, 288, 288, losslessBgra)) {
        std::fprintf(stderr, "4K D3D11 readbackScaledSubrectBgra failed\n");
        return 11;
    }
    std::optional<uint32_t> cachedSeq = 42U;
    int validX0 = 0, validY0 = 0, validX1 = 288, validY1 = 288;
    // Subrect inside (0,0,288,288) MUST hit cache; full-frame (0,0,3840,2160) MUST miss so black pixels outside subrect are never served!
    if (!isLosslessBgraCacheHit(cachedSeq, 42U, k4kW, k4kH, losslessBgra.size(), validX0, validY0, validX1, validY1, k4kW, k4kH, 0, 0, 272, 272)) {
        std::fprintf(stderr, "Expected cache hit for contained subrect (0,0,272,272)\n");
        return 12;
    }
    if (isLosslessBgraCacheHit(cachedSeq, 42U, k4kW, k4kH, losslessBgra.size(), validX0, validY0, validX1, validY1, k4kW, k4kH, 0, 0, k4kW, k4kH)) {
        std::fprintf(stderr, "Expected cache miss when full 4K grid exceeds partial subrect valid box!\n");
        return 13;
    }
    // Verify far bottom-right pixel WAS still 0x00 before full readback upgrade, then matches exact GPU pixel after upgrade:
    const size_t farOff = (static_cast<size_t>(2000) * static_cast<size_t>(k4kW) + 3600) * 4;
    if (losslessBgra[farOff] != 0 || losslessBgra[farOff + 1] != 0 || losslessBgra[farOff + 2] != 0) {
        std::fprintf(stderr, "Unexpected pre-upgrade pixel state outside subrect\n");
        return 14;
    }
    if (!selfDxgi.readbackScaledBgra(gpuTex4k.get(), k4kW, k4kH, losslessBgra)) {
        std::fprintf(stderr, "4K D3D11 readbackScaledBgra upgrade failed\n");
        return 15;
    }
    validX0 = 0; validY0 = 0; validX1 = k4kW; validY1 = k4kH;
    if (!isLosslessBgraCacheHit(cachedSeq, 42U, k4kW, k4kH, losslessBgra.size(), validX0, validY0, validX1, validY1, k4kW, k4kH, 0, 0, k4kW, k4kH)) {
        std::fprintf(stderr, "Expected cache hit after full 4K readback upgrade\n");
        return 16;
    }
    if (losslessBgra[farOff] != init4k[farOff] ||
        losslessBgra[farOff + 1] != init4k[farOff + 1] ||
        losslessBgra[farOff + 2] != init4k[farOff + 2]) {
        std::fprintf(stderr, "4K bottom-right quadrant pixel mismatch after upgrade!\n");
        return 17;
    }
    selfDxgi.shutdown();

    JsonValue::Object report;
    report["ok"] = true;
    report["d3d11SubrectUpgrade4kVerified"] = true;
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
        if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0) {
            appPath = target;
            cmdLine = L"\"" + target + L"\"";
        } else {
            wchar_t resolvedBuf[MAX_PATH]{};
            const DWORD found = SearchPathW(nullptr, target.c_str(), L".exe", MAX_PATH, resolvedBuf, nullptr);
            if (found > 0 && found < MAX_PATH) {
                appPath = resolvedBuf;
                cmdLine = L"\"" + appPath + L"\"";
            } else {
                appPath = std::wstring(winDir) + L"\\explorer.exe";
                cmdLine = L"\"" + appPath + L"\" \"" + target + L"\"";
            }
        }
    }

    wchar_t desktopName[] = L"winsta0\\default";
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.lpDesktop = desktopName;
    PROCESS_INFORMATION pi{};
    const DWORD flags = (envBlock ? CREATE_UNICODE_ENVIRONMENT : 0);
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
        outError = "accessibility_denied";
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
    if (!ev.find("kind") || ev.find("kind")->asString() != "mouse") return false;
    if (!ev.find("action") || ev.find("action")->asString() != "move") return false;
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

    void releaseButtonsAsync() {
        std::lock_guard<std::mutex> lock(mu_);
        if (!started_) {
            releaseHeldMouseButtons();
            return;
        }
        queue_.push_back(WorkItem{JsonValue{}, nullptr, true});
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
            if (nextItem.releaseButtonsOnly) {
                releaseHeldMouseButtons();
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
    }
};

// ── Command Dispatcher ──

class HelperServer {
public:
    explicit HelperServer(PacketWriter& writer) : writer_(writer), stream_(writer) {}
    ~HelperServer() { shutdown(); }

    void shutdown() {
        inputWorker_.stop();
        overlay_.stop();
        stream_.stop();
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
        if (cmd.empty() || (cmd != "input" && id.empty())) {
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
        } else {
            writer_.sendError(id, "unknown_command");
        }
    }

private:
    PacketWriter& writer_;
    StreamController stream_;
    AsyncInputWorker inputWorker_;
    WinOverlayAnnotationController overlay_;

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
        const bool deskOk = syncThreadInputDesktop(true);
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

        JsonValue::Object perms;
        perms["screenRecording"] = (deskOk && !displays.empty()) ? "granted" : "denied";
        perms["accessibility"] = deskOk ? "granted" : "denied";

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
        res["sessionLocked"] = !deskOk;
        res["lastPhysicalInputAgeMs"] = getPhysicalInputIdleMs();
        res["capabilities"] = JsonValue(std::move(caps));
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
        if (!syncThreadInputDesktop()) {
            writer_.sendError(id, "screen_recording_denied");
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

        if (const auto* reg = params.find("region"); reg && reg->isObject()) {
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
        captured = captureGdiBitBlt(srcPhysX, srcPhysY, srcPhysW, srcPhysH, outW, outH, bgra, true);
        if ((!captured || isBgraNearlyAllZero(bgra)) &&
            srcPhysX == disp->physLeft && srcPhysY == disp->physTop &&
            srcPhysW == disp->physicalWidth && srcPhysH == disp->physicalHeight) {
            DxgiDuplicator dxgi;
            if (dxgi.init(disp->hMonitor)) {
                std::vector<uint8_t> dxgiBgra;
                if (dxgi.captureScaled(80, outW, outH, false, dxgiBgra) == CaptureStatus::FrameReady &&
                    !isBgraNearlyAllZero(dxgiBgra)) {
                    bgra = std::move(dxgiBgra);
                    captured = true;
                }
            }
        }
        if (!captured || bgra.empty()) {
            writer_.sendError(id, "screen_recording_denied");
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
            bool wroteOk = false;
            if (pasteMode == "path_text" ||
                (pasteMode == "auto" && (fgTarget == WinPasteTarget::FileDialogPathEdit ||
                                         fgTarget == WinPasteTarget::LegacyConsoleText))) {
                const std::string formatted = formatWinPathsForTextPaste(
                    utf8Paths,
                    fgTarget == WinPasteTarget::FileDialogPathEdit);
                wroteOk = writeClipboardUtf8(formatted);
            } else {
                if (widePaths.size() == 1 && fgTarget != WinPasteTarget::FileDropPreferred) {
                    std::vector<uint8_t> pngBytes;
                    std::vector<uint8_t> dibBytes;
                    if (decodeImageForWinClipboard(widePaths[0], pngBytes, dibBytes)) {
                        wroteOk = writeClipboardImageWin(pngBytes, dibBytes);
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
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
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
                    writer_.sendError(id, err.empty() ? "accessibility_denied" : err);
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

struct DesktopServiceProbeInfo {
    bool installed = false;
    DWORD currentState = 0;
    bool binaryMatches = false;
    std::wstring binaryPath;
};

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

    SERVICE_STATUS ss{};
    if (QueryServiceStatus(svc, &ss)) {
        info.currentState = ss.dwCurrentState;
    }

    DWORD bytesNeeded = 0;
    QueryServiceConfigW(svc, nullptr, 0, &bytesNeeded);
    if (bytesNeeded > 0 && bytesNeeded <= 65536) {
        std::vector<BYTE> cfgBuf(bytesNeeded, 0);
        auto* cfg = reinterpret_cast<QUERY_SERVICE_CONFIGW*>(cfgBuf.data());
        if (QueryServiceConfigW(svc, cfg, bytesNeeded, &bytesNeeded) && cfg->lpBinaryPathName) {
            info.binaryPath = extractExecutableFromServiceCommand(cfg->lpBinaryPathName);
            info.binaryMatches = equalsPathCaseInsensitive(info.binaryPath, selfExe);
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

int stopDesktopService(bool quiet = false) {
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return 0;
    SC_HANDLE svc = OpenServiceW(scm, kOrbisServiceName, SERVICE_STOP | SERVICE_QUERY_STATUS);
    if (!svc) {
        const DWORD err = GetLastError();
        CloseServiceHandle(scm);
        return (err == ERROR_SERVICE_DOES_NOT_EXIST) ? 0 : static_cast<int>(err);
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
    out["serviceInstalled"] = svc.installed;
    out["serviceState"] = serviceStateToString(svc.currentState);
    out["serviceBinaryMatches"] = svc.binaryMatches;
    out["serviceBinaryPath"] = wideToUtf8(svc.binaryPath);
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

    static void WINAPI serviceMainThunk(DWORD, LPWSTR*) {
        instance().serviceMain();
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

    void serviceMain() {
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
        constexpr ULONGLONG kIdleAutoStopMs = 8000;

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
                        const DWORD swr = WaitForMultipleObjects(3, spawnWaits, FALSE, 3500);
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

// Ensures Optimus hybrid laptops bind compositor iGPU (`GpuPreference=1;`) inside `--session-worker` before DXGI init.
int maybeHealOptimusForSessionWorker(const std::wstring& nonce, DWORD clientPid, const std::wstring& clientSid) {
    wchar_t reexecGuard[16]{};
    if (GetEnvironmentVariableW(L"ORBIS_HELPER_GPU_REEXEC", reexecGuard, 16) > 0) {
        return -1;
    }
    const std::wstring exePath = currentExecutablePathWide();
    if (exePath.empty()) return -1;

    static constexpr const wchar_t* kGpuPrefSubkey = L"Software\\Microsoft\\DirectX\\UserGpuPreferences";
    DWORD existingBytes = 0;
    if (RegGetValueW(HKEY_CURRENT_USER, kGpuPrefSubkey, exePath.c_str(), RRF_RT_REG_SZ, nullptr, nullptr, &existingBytes) == ERROR_SUCCESS &&
        existingBytes > sizeof(wchar_t)) {
        return -1;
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
        if ((adesc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0 || adesc.VendorId == 0x1414 || adesc.VendorId == 0) continue;
        if (adesc.VendorId == 0x8086 || adesc.VendorId == 0x10DE || adesc.VendorId == 0x1002 || adesc.VendorId == 0x5143) {
            if (std::find(hwVendors.begin(), hwVendors.end(), adesc.VendorId) == hwVendors.end()) {
                hwVendors.push_back(adesc.VendorId);
            }
        }
    }
    if (hwVendors.size() < 2 || !syncThreadInputDesktop(true)) return -1;
    const auto displays = enumerateDisplays();
    const DisplayInfo* primary = resolveDisplay("primary", displays);
    if (!primary || !primary->hMonitor) return -1;

    DxgiDuplicator probeDxgi;
    if (probeDxgi.init(primary->hMonitor)) {
        probeDxgi.shutdown();
        return -1;
    }
    if (probeDxgi.lastDuplicateHr() != DXGI_ERROR_UNSUPPORTED) return -1;

    HKEY hKey = nullptr;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, kGpuPrefSubkey, 0, nullptr, REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, nullptr, &hKey, nullptr) != ERROR_SUCCESS || !hKey) {
        return -1;
    }
    static constexpr const wchar_t kIgpuValue[] = L"GpuPreference=1;";
    const LSTATUS setSt = RegSetValueExW(hKey, exePath.c_str(), 0, REG_SZ, reinterpret_cast<const BYTE*>(kIgpuValue), static_cast<DWORD>(sizeof(kIgpuValue)));
    RegCloseKey(hKey);
    if (setSt != ERROR_SUCCESS) return -1;

    SetEnvironmentVariableW(L"ORBIS_HELPER_GPU_REEXEC", L"1");
    std::wstring cmdLine = L"\"" + exePath + L"\" --session-worker " + nonce + L" " +
                           std::to_wstring(clientPid) + L" " + clientSid;
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(exePath.c_str(), cmdLine.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
        return -1;
    }
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD exitCode = 0;
    GetExitCodeProcess(pi.hProcess, &exitCode);
    CloseHandle(pi.hProcess);
    return static_cast<int>(exitCode);
}

int runSessionWorkerMain(const std::wstring& nonce, DWORD expectedClientPid, const std::wstring& allowedClientSid) {
    if (nonce.empty() || expectedClientPid == 0 || !isValidSidText(allowedClientSid)) {
        return 1;
    }

    const int reexecRc = maybeHealOptimusForSessionWorker(nonce, expectedClientPid, allowedClientSid);
    if (reexecRc >= 0) {
        return reexecRc;
    }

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
        const uint64_t totalCpuTicks = kernelTicks + userTicks;
        const uint64_t cpuWholeMs = totalCpuTicks / 10000ULL;
        const uint64_t cpuFracMilli = (totalCpuTicks % 10000ULL) / 10ULL;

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
            "\",\"workingSet\":%llu,\"privateBytes\":%llu,\"cpuMs\":%llu.%03llu}",
            static_cast<unsigned long long>(workingSet),
            static_cast<unsigned long long>(privateBytes),
            static_cast<unsigned long long>(cpuWholeMs),
            static_cast<unsigned long long>(cpuFracMilli));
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
        if (std::strcmp(argv[i], "--install-service") == 0) {
            return installOrUpdateDesktopService(false);
        }
        if (std::strcmp(argv[i], "--stop-service") == 0) {
            return stopDesktopService(false);
        }
        if (std::strcmp(argv[i], "--uninstall-service") == 0) {
            return uninstallDesktopService(false);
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
