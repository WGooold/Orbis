// Orbis Remote Desktop & MCP Native Helper for Windows (ADR-0117)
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
#include <dxgi1_2.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <mferror.h>
#include <strmif.h>
#include <wtsapi32.h>
#include <shellscalingapi.h>

#include <algorithm>
using std::max;
using std::min;
#include <gdiplus.h>

#include <fcntl.h>
#include <io.h>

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
constexpr uint8_t kCodecH264 = 1;
constexpr uint8_t kCodecJpeg = 2;
constexpr size_t kMaxPacketPayloadBytes = 8'388'608;
constexpr size_t kOrbdHeaderBytes = 20;
constexpr size_t kMaxMediaFrameBytes = 960 * 1024;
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
    explicit PacketWriter(int fd) : fd_(fd) {}

    void sendRawPacket(uint8_t kind, const uint8_t* payload, size_t len) {
        auto pkt = buildOrhPacket(kind, payload, len);
        if (pkt.empty()) return;
        std::lock_guard<std::mutex> lock(mu_);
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

private:
    int fd_;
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

class MfH264Encoder {
public:
    MfH264Encoder(int width, int height, int bitrateKbps, int maxFps)
        : width_(std::max(16, (width + 1) & ~1)),
          height_(std::max(16, (height + 1) & ~1)),
          bitrateKbps_(std::clamp(bitrateKbps, 100, 50000)),
          maxFps_(std::clamp(maxFps, 1, 60)) {}

    ~MfH264Encoder() { shutdown(); }

    bool init() {
        // Prefer hardware MFT first if available & accepts low-latency synchronous/unlocked flow,
        // falling back cleanly to Microsoft's built-in synchronous CMSH264EncoderMFT.
        if (tryInitWithFlags(MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER)) {
            return true;
        }
        shutdown();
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
            if (configureTransform(std::move(mft))) {
                return true;
            }
        }
        shutdown();
        return false;
    }

    void applyRateControl(int bitrateKbps, int maxFps) {
        bitrateKbps_ = std::clamp(bitrateKbps, 100, 50000);
        maxFps_ = std::clamp(maxFps, 1, 60);
        if (codecApi_) {
            VARIANT v{};
            v.vt = VT_UI4;
            v.ulVal = static_cast<ULONG>(bitrateKbps_ * 1000);
            codecApi_->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v);
        }
    }

    std::optional<EncodedH264Frame> encodeBgra(const uint8_t* bgra, bool forceKeyframe) {
        if (!mft_) return std::nullopt;
        convertBgraToNv12(bgra, width_, height_, nv12Buf_);

        if ((forceKeyframe || frameIndex_ == 0) && codecApi_) {
            VARIANT v{};
            v.vt = VT_UI4;
            v.ulVal = 1;
            if (FAILED(codecApi_->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v))) {
                VARIANT vb{};
                vb.vt = VT_BOOL;
                vb.boolVal = VARIANT_TRUE;
                codecApi_->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &vb);
            }
        }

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

        ComPtr<IMFSample> sample;
        if (FAILED(MFCreateSample(sample.put()))) {
            return std::nullopt;
        }
        sample->AddBuffer(inBuf.get());
        const LONGLONG dur = 10'000'000LL / std::max(1, maxFps_);
        const LONGLONG pts = frameIndex_ * dur;
        ++frameIndex_;
        sample->SetSampleTime(pts);
        sample->SetSampleDuration(dur);

        if (isAsync_ && eventGen_) {
            if (!feedAsyncAndCollect(sample.get())) {
                return std::nullopt;
            }
        } else {
            if (FAILED(mft_->ProcessInput(inStreamId_, sample.get(), 0))) {
                return std::nullopt;
            }
            if (!collectSyncOutput()) {
                return std::nullopt;
            }
        }

        if (lastRawOutput_.empty()) {
            return std::nullopt;
        }
        return packageAnnexB(lastRawOutput_, lastCleanPoint_ || forceKeyframe || frameIndex_ == 1);
    }

    void shutdown() {
        if (mft_) {
            mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, inStreamId_);
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        }
        eventGen_.reset();
        codecApi_.reset();
        mft_.reset();
        isAsync_ = false;
        pendingNeedInput_ = 0;
    }

private:
    int width_;
    int height_;
    int bitrateKbps_;
    int maxFps_;
    DWORD inStreamId_ = 0;
    DWORD outStreamId_ = 0;
    bool isAsync_ = false;
    int pendingNeedInput_ = 0;
    int64_t frameIndex_ = 0;

    ComPtr<IMFTransform> mft_;
    ComPtr<ICodecAPI> codecApi_;
    ComPtr<IMFMediaEventGenerator> eventGen_;
    std::vector<uint8_t> nv12Buf_;
    std::vector<uint8_t> cachedSps_;
    std::vector<uint8_t> cachedPps_;
    std::vector<uint8_t> lastRawOutput_;
    bool lastCleanPoint_ = false;

    bool tryInitWithFlags(UINT32 flags) {
        MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, MFVideoFormat_H264};
        IMFActivate** activates = nullptr;
        UINT32 count = 0;
        HRESULT hr = MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            nullptr,
            &outInfo,
            &activates,
            &count);
        if (FAILED(hr) || count == 0 || !activates) {
            return false;
        }

        bool ok = false;
        for (UINT32 i = 0; i < count && !ok; ++i) {
            ComPtr<IMFTransform> candidate;
            if (SUCCEEDED(activates[i]->ActivateObject(
                    __uuidof(IMFTransform),
                    reinterpret_cast<void**>(candidate.put())))) {
                if (configureTransform(std::move(candidate))) {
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

    bool configureTransform(ComPtr<IMFTransform> candidate) {
        mft_ = std::move(candidate);

        ComPtr<IMFAttributes> attrs;
        if (SUCCEEDED(mft_->GetAttributes(attrs.put())) && attrs) {
            UINT32 asyncFlag = 0;
            if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncFlag)) && asyncFlag != 0) {
                if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) {
                    return false;
                }
                isAsync_ = true;
                mft_->QueryInterface(
                    __uuidof(IMFMediaEventGenerator),
                    reinterpret_cast<void**>(eventGen_.put()));
                if (!eventGen_) return false;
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
        auto setLowLatencyProps = [&]() {
            if (!codecApi_) return;
            {
                VARIANT vb{};
                vb.vt = VT_BOOL;
                vb.boolVal = VARIANT_TRUE;
                if (FAILED(codecApi_->SetValue(&CODECAPI_AVLowLatencyMode, &vb))) {
                    VARIANT vu{};
                    vu.vt = VT_UI4;
                    vu.ulVal = 1;
                    codecApi_->SetValue(&CODECAPI_AVLowLatencyMode, &vu);
                }
            }
            {
                VARIANT v{};
                v.vt = VT_UI4;
                v.ulVal = 0; // Zero B-frames
                codecApi_->SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &v);
            }
            {
                VARIANT v{};
                v.vt = VT_UI4;
                v.ulVal = 3600;
                codecApi_->SetValue(&CODECAPI_AVEncMPVGOPSize, &v);
            }
            {
                VARIANT v{};
                v.vt = VT_UI4;
                v.ulVal = 70; // Sharp screen-text detail while staying realtime
                codecApi_->SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &v);
            }
        };
        setLowLatencyProps();

        // Set H.264 output media type first (prefer High/Main CABAC+8x8 for sharp desktop text, fallback Base)
        ComPtr<IMFMediaType> outType;
        if (FAILED(MFCreateMediaType(outType.put()))) return false;
        outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
        outType->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(bitrateKbps_ * 1000));
        MFSetAttributeSize(outType.get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(width_), static_cast<UINT32>(height_));
        MFSetAttributeRatio(outType.get(), MF_MT_FRAME_RATE, static_cast<UINT32>(maxFps_), 1);
        MFSetAttributeRatio(outType.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
        outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        bool outputAccepted = false;
        for (const UINT32 prof : {kH264ProfileHigh, kH264ProfileMain, kH264ProfileBase}) {
            outType->SetUINT32(MF_MT_MPEG2_PROFILE, prof);
            if (SUCCEEDED(mft_->SetOutputType(outStreamId_, outType.get(), 0))) {
                outputAccepted = true;
                break;
            }
        }
        if (!outputAccepted) {
            return false;
        }

        // Set NV12 input media type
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
        if (FAILED(mft_->SetInputType(inStreamId_, inType.get(), 0))) {
            return false;
        }

        setLowLatencyProps();
        applyRateControl(bitrateKbps_, maxFps_);
        refreshSequenceHeaderCache();

        if (FAILED(mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0))) {
            return false;
        }
        if (FAILED(mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0))) {
            return false;
        }
        return true;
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

    bool drainSingleOutputPacket() {
        MFT_OUTPUT_STREAM_INFO streamInfo{};
        if (FAILED(mft_->GetOutputStreamInfo(outStreamId_, &streamInfo))) {
            return false;
        }
        const bool mftProvidesSamples =
            (streamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;

        ComPtr<IMFSample> outSample;
        if (!mftProvidesSamples) {
            if (FAILED(MFCreateSample(outSample.put()))) return false;
            ComPtr<IMFMediaBuffer> outBuf;
            const DWORD allocBytes = std::max<DWORD>(streamInfo.cbSize, static_cast<DWORD>(width_ * height_));
            if (FAILED(MFCreateMemoryBuffer(allocBytes, outBuf.put()))) return false;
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
            return drainSingleOutputPacket();
        }
        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT || FAILED(hr)) {
            if (mftProvidesSamples && outData.pSample) outData.pSample->Release();
            return false;
        }

        IMFSample* finalSample = outData.pSample;
        if (!finalSample) return false;

        UINT32 clean = 0;
        if (SUCCEEDED(finalSample->GetUINT32(MFSampleExtension_CleanPoint, &clean)) && clean != 0) {
            lastCleanPoint_ = true;
        }

        ComPtr<IMFMediaBuffer> contig;
        if (SUCCEEDED(finalSample->ConvertToContiguousBuffer(contig.put())) && contig) {
            BYTE* ptr = nullptr;
            DWORD curLen = 0;
            if (SUCCEEDED(contig->Lock(&ptr, nullptr, &curLen)) && ptr && curLen > 0) {
                lastRawOutput_.insert(lastRawOutput_.end(), ptr, ptr + curLen);
                contig->Unlock();
            }
        }
        if (mftProvidesSamples && outData.pSample) {
            outData.pSample->Release();
        }
        return true;
    }

    bool collectSyncOutput() {
        lastRawOutput_.clear();
        lastCleanPoint_ = false;
        while (drainSingleOutputPacket()) {
            // Drain any additional NAL buffers emitted for this frame
        }
        return !lastRawOutput_.empty();
    }

    bool feedAsyncAndCollect(IMFSample* sample) {
        lastRawOutput_.clear();
        lastCleanPoint_ = false;
        bool fed = false;
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(1500);

        while (std::chrono::steady_clock::now() < deadline) {
            if (!fed && pendingNeedInput_ > 0) {
                --pendingNeedInput_;
                if (FAILED(mft_->ProcessInput(inStreamId_, sample, 0))) {
                    return false;
                }
                fed = true;
            }

            ComPtr<IMFMediaEvent> ev;
            const HRESULT hr = eventGen_->GetEvent(0, ev.put());
            if (FAILED(hr) || !ev) break;
            MediaEventType met = MEUnknown;
            ev->GetType(&met);
            if (met == METransformNeedInput) {
                ++pendingNeedInput_;
                if (!fed) {
                    --pendingNeedInput_;
                    if (FAILED(mft_->ProcessInput(inStreamId_, sample, 0))) {
                        return false;
                    }
                    fed = true;
                }
            } else if (met == METransformHaveOutput) {
                drainSingleOutputPacket();
                if (fed && !lastRawOutput_.empty()) {
                    return true;
                }
            } else if (met == METransformDrainComplete) {
                refreshSequenceHeaderCache();
            } else if (met == 604 /* METransformMarker / stream format update */) {
                refreshSequenceHeaderCache();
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
            // Only mark keyframe if clean point and no non-IDR-only P slice contradicts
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
        MfH264Encoder enc(320, 180, 500, 15);
        sSupported = enc.init();
    });
    return sSupported;
}

// ── DXGI Desktop Duplication & GDI BitBlt Capture ──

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

        static constexpr D3D_FEATURE_LEVEL kLevels[] = {
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        };
        D3D_FEATURE_LEVEL levelOut = D3D_FEATURE_LEVEL_11_0;
        const HRESULT dhr = D3D11CreateDevice(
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
        if (FAILED(dhr) || !device_ || !context_) {
            return false;
        }

        ComPtr<IDXGIOutput1> output1;
        if (FAILED(matchedOutput->QueryInterface(__uuidof(IDXGIOutput1), reinterpret_cast<void**>(output1.put()))) || !output1) {
            return false;
        }
        if (FAILED(output1->DuplicateOutput(device_.get(), duplication_.put())) || !duplication_) {
            return false;
        }
        return true;
    }

    CaptureStatus captureScaled(
        DWORD timeoutMs,
        int dstW,
        int dstH,
        bool forceEmitEvenIfCursorOnly,
        std::vector<uint8_t>& outBgra) {
        if (!duplication_) return CaptureStatus::LostOrUnsupported;

        DXGI_OUTDUPL_FRAME_INFO frameInfo{};
        ComPtr<IDXGIResource> resource;
        const HRESULT hr = duplication_->AcquireNextFrame(timeoutMs, &frameInfo, resource.put());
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

        if (frameInfo.LastPresentTime.QuadPart == 0 && !forceEmitEvenIfCursorOnly) {
            return CaptureStatus::Unchanged;
        }

        ComPtr<ID3D11Texture2D> srcTex;
        if (FAILED(resource->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(srcTex.put()))) || !srcTex) {
            return CaptureStatus::LostOrUnsupported;
        }

        D3D11_TEXTURE2D_DESC desc{};
        srcTex->GetDesc(&desc);
        if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM && desc.Format != DXGI_FORMAT_B8G8R8X8_UNORM) {
            return CaptureStatus::LostOrUnsupported;
        }

        if (!staging_ || stagingW_ != desc.Width || stagingH_ != desc.Height) {
            staging_.reset();
            D3D11_TEXTURE2D_DESC sdesc = desc;
            sdesc.Usage = D3D11_USAGE_STAGING;
            sdesc.BindFlags = 0;
            sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            sdesc.MiscFlags = 0;
            if (FAILED(device_->CreateTexture2D(&sdesc, nullptr, staging_.put())) || !staging_) {
                return CaptureStatus::LostOrUnsupported;
            }
            stagingW_ = desc.Width;
            stagingH_ = desc.Height;
        }

        context_->CopyResource(staging_.get(), srcTex.get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
            return CaptureStatus::LostOrUnsupported;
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
        return CaptureStatus::FrameReady;
    }

    void shutdown() {
        staging_.reset();
        duplication_.reset();
        context_.reset();
        device_.reset();
        stagingW_ = 0;
        stagingH_ = 0;
    }

private:
    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    ComPtr<IDXGIOutputDuplication> duplication_;
    ComPtr<ID3D11Texture2D> staging_;
    UINT stagingW_ = 0;
    UINT stagingH_ = 0;
};

bool captureGdiBitBlt(
    int srcPhysX,
    int srcPhysY,
    int srcPhysW,
    int srcPhysH,
    int dstW,
    int dstH,
    std::vector<uint8_t>& outBgra) {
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
    SetStretchBltMode(memDc, HALFTONE);
    SetBrushOrgEx(memDc, 0, 0, nullptr);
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
        SRCCOPY | CAPTUREBLT);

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

// ── Stream Controller ──

class StreamController {
public:
    explicit StreamController(PacketWriter& writer) : writer_(writer) {}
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

        const int reqMaxDim = std::clamp(params.find("maxDimension") ? params.find("maxDimension")->asInt(1920) : 1920, 320, 3840);
        const int reqFps = std::clamp(params.find("maxFps") ? params.find("maxFps")->asInt(24) : 24, 1, 60);
        const int reqBitrate = std::clamp(params.find("bitrateKbps") ? params.find("bitrateKbps")->asInt(1200) : 1200, 100, 50000);
        const int reqQuality = std::clamp(params.find("quality") ? params.find("quality")->asInt(68) : 68, 15, 95);

        auto [outW, outH] = computeScaledDimensions(disp->physicalWidth, disp->physicalHeight, reqMaxDim, true);
        std::string activeCodec = reqCodec;
        if (activeCodec == "h264") {
            MfH264Encoder probeEnc(outW, outH, reqBitrate, reqFps);
            if (!probeEnc.init()) {
                if (allowJpegFallback) {
                    activeCodec = "jpeg";
                } else {
                    outError = "h264_encoder_init_failed";
                    return false;
                }
            }
            probeEnc.shutdown();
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
        }

        running_.store(true);
        worker_ = std::thread(&StreamController::runLoop, this);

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
            const auto displays = enumerateDisplays();
            const DisplayInfo* resolved = resolveDisplay(didVal->asString(), displays);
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
            const int clamped = std::clamp(md->asInt(maxDimension_), 320, 3840);
            if (clamped != maxDimension_) {
                maxDimension_ = clamped;
                rebuild = true;
            }
        }
        if (const auto* fps = params.find("maxFps"); fps && fps->isNumber()) {
            maxFps_ = std::clamp(fps->asInt(maxFps_), 1, 60);
        }
        if (const auto* br = params.find("bitrateKbps"); br && br->isNumber()) {
            bitrateKbps_ = std::clamp(br->asInt(bitrateKbps_), 100, 50000);
        }
        if (const auto* q = params.find("quality"); q && q->isNumber()) {
            quality_ = std::clamp(q->asInt(quality_), 15, 95);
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

        JsonValue::Object res;
        res["configured"] = true;
        res["displayId"] = display_.id;
        res["width"] = targetWidth_;
        res["height"] = targetHeight_;
        outResult = JsonValue(std::move(res));
        return true;
    }

    void stop() {
        running_.store(false);
        if (worker_.joinable()) {
            worker_.join();
        }
    }

private:
    PacketWriter& writer_;
    std::atomic<bool> running_{false};
    std::thread worker_;

    std::mutex cfgMu_;
    DisplayInfo display_;
    std::string codec_ = "h264";
    bool allowJpegFallback_ = true;
    int maxDimension_ = 1920;
    int maxFps_ = 24;
    int bitrateKbps_ = 1200;
    int quality_ = 68;
    int targetWidth_ = 1920;
    int targetHeight_ = 1080;
    uint64_t configGeneration_ = 0;
    uint64_t appliedGeneration_ = 0;
    bool forceKeyframe_ = true;
    uint32_t seq_ = 0;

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

        DxgiDuplicator dxgi;
        bool useDxgi = false;
        std::unique_ptr<MfH264Encoder> h264;
        std::vector<uint8_t> frameBgra;
        std::vector<uint8_t> cachedBgra;
        std::optional<uint64_t> lastHash;
        std::string lastCursorKey;
        uint64_t lastFrameMs = 0;
        uint64_t lastCursorMs = 0;
        int appliedBitrate = 0;
        int appliedFps = 0;
        int stillRefinementRemaining = 0;

        while (running_.load()) {
            syncThreadInputDesktop();

            DisplayInfo disp;
            std::string codec;
            int outW = 1920, outH = 1080, fps = 24, bitrate = 1200, quality = 68;
            bool needRebuild = false;
            bool forceKeyframe = false;
            {
                std::lock_guard<std::mutex> lock(cfgMu_);
                disp = display_;
                codec = codec_;
                outW = targetWidth_;
                outH = targetHeight_;
                fps = maxFps_;
                bitrate = bitrateKbps_;
                quality = quality_;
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
                dxgi.shutdown();
                useDxgi = dxgi.init(disp.hMonitor);
                h264.reset();
                if (codec == "h264") {
                    auto enc = std::make_unique<MfH264Encoder>(outW, outH, bitrate, fps);
                    if (enc->init()) {
                        h264 = std::move(enc);
                    } else if (allowJpegFallback_) {
                        std::lock_guard<std::mutex> lock(cfgMu_);
                        codec_ = "jpeg";
                        codec = "jpeg";
                    }
                }
                appliedBitrate = bitrate;
                appliedFps = fps;
                lastHash.reset();
                cachedBgra.clear();
                stillRefinementRemaining = 0;
                forceKeyframe = true;
            } else if (h264 && (bitrate != appliedBitrate || fps != appliedFps)) {
                h264->applyRateControl(bitrate, fps);
                appliedBitrate = bitrate;
                appliedFps = fps;
            }

            const uint64_t nowMs = monotonicMillis();
            if (nowMs - lastCursorMs >= 67) {
                lastCursorMs = nowMs;
                pollCursor(disp, lastCursorKey);
            }

            const uint64_t intervalMs = static_cast<uint64_t>(std::max(16, 1000 / std::max(1, fps)));
            if (!forceKeyframe && nowMs - lastFrameMs < intervalMs) {
                std::this_thread::sleep_for(std::chrono::milliseconds(4));
                continue;
            }

            bool gotNewPixels = false;
            if (useDxgi) {
                const DWORD waitMs = cachedBgra.empty() ? 50 : 16;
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
            // If DXGI timed out on the very first frame (completely motionless desktop), grab 1 initial GDI frame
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
            if (gotNewPixels) {
                const uint64_t h = computeBgraHash(frameBgra.data(), outW, outH, outW * 4);
                if (!forceKeyframe && lastHash.has_value() && *lastHash == h) {
                    if (codec == "h264" && stillRefinementRemaining > 0 && !cachedBgra.empty()) {
                        --stillRefinementRemaining;
                        encodePtr = cachedBgra.data();
                    } else {
                        // Static screen already refined: emit 0 frames
                        if (!useDxgi) {
                            std::this_thread::sleep_for(std::chrono::milliseconds(10));
                        }
                        continue;
                    }
                } else {
                    lastHash = h;
                    cachedBgra = frameBgra;
                    encodePtr = cachedBgra.data();
                    stillRefinementRemaining = (codec == "h264" && !forceKeyframe) ? 4 : 2;
                }
            } else if ((forceKeyframe || (codec == "h264" && stillRefinementRemaining > 0)) && !cachedBgra.empty()) {
                if (!forceKeyframe) {
                    --stillRefinementRemaining;
                }
                encodePtr = cachedBgra.data();
            } else {
                continue;
            }

            lastFrameMs = monotonicMillis();
            const uint32_t ts32 = static_cast<uint32_t>(lastFrameMs & 0xFFFFFFFFULL);

            if (codec == "h264") {
                if (h264) {
                    if (auto encoded = h264->encodeBgra(encodePtr, forceKeyframe)) {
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
                            bitrateKbps_ = std::max(150, static_cast<int>(bitrateKbps_ * 0.65));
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

        dxgi.shutdown();
        h264.reset();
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
    for (int f = 1; f <= 12; ++f) {
        if (k == "f" + std::to_string(f)) {
            return MappedWinKey{static_cast<WORD>(VK_F1 + (f - 1)), false, false};
        }
    }
    return std::nullopt;
}

void appendVkInput(std::vector<INPUT>& batch, WORD vk, bool extended, bool keyUp) {
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
    in.ki.dwFlags = (keyUp ? KEYEVENTF_KEYUP : 0) | (extended ? KEYEVENTF_EXTENDEDKEY : 0);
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

void sendInputWithDesktopRetry(std::vector<INPUT>& batch) {
    if (batch.empty()) return;
    UINT sent = SendInput(static_cast<UINT>(batch.size()), batch.data(), sizeof(INPUT));
    if (sent == 0) {
        syncThreadInputDesktop(true);
        SendInput(static_cast<UINT>(batch.size()), batch.data(), sizeof(INPUT));
    }
}

void releaseHeldMouseButtons() {
    const uint8_t held = gHeldMouseButtonsMask.exchange(0);
    if (held == 0) return;
    if (!syncThreadInputDesktop(false)) {
        syncThreadInputDesktop(true);
    }
    std::vector<INPUT> batch;
    auto pushRelease = [&](DWORD flag) {
        INPUT m{};
        m.type = INPUT_MOUSE;
        m.mi.dwFlags = flag;
        batch.push_back(m);
    };
    if (held & kHeldMouseLeft) pushRelease(MOUSEEVENTF_LEFTUP);
    if (held & kHeldMouseRight) pushRelease(MOUSEEVENTF_RIGHTUP);
    if (held & kHeldMouseMiddle) pushRelease(MOUSEEVENTF_MIDDLEUP);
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
            const auto mods = parseModifiers(ev.find("modifiers"));
            std::vector<INPUT> batch;
            for (const auto& [vk, ext] : mods) appendVkInput(batch, vk, ext, false);

            auto pushMouse = [&](DWORD flags, DWORD mouseData = 0) {
                INPUT m{};
                m.type = INPUT_MOUSE;
                m.mi.dx = absX;
                m.mi.dy = absY;
                m.mi.mouseData = mouseData;
                m.mi.dwFlags = flags;
                batch.push_back(m);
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
            const std::string action = ev.find("action") ? ev.find("action")->asString() : "";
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
                    for (const auto& [vk, ext] : mods) appendVkInput(batch, vk, ext, false);
                    appendVkInput(batch, mapped->vk, mapped->extended, false);
                } else if (action == "up") {
                    appendVkInput(batch, mapped->vk, mapped->extended, true);
                    for (auto it = mods.rbegin(); it != mods.rend(); ++it) {
                        appendVkInput(batch, it->first, it->second, true);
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

    JsonValue::Object report;
    report["ok"] = true;
    report["platform"] = "win32";
    report["codec"] = "h264";
    report["width"] = kWidth;
    report["height"] = kHeight;
    report["frames"] = JsonValue(std::move(summaries));
    const std::string text = serializeJson(JsonValue(std::move(report)));
    std::printf("%s\n", text.c_str());
    return 0;
}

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
        } else if (cmd == "clipboard") {
            handleClipboard(id, params);
        } else {
            writer_.sendError(id, "unknown_command");
        }
    }

private:
    PacketWriter& writer_;
    StreamController stream_;
    AsyncInputWorker inputWorker_;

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

        JsonValue::Object res;
        res["platform"] = "win32";
        res["permissions"] = JsonValue(std::move(perms));
        res["supportedCodecs"] = JsonValue(std::move(codecs));
        res["displays"] = JsonValue(std::move(dispArr));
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

        // Use DXGI Desktop Duplication when capturing full monitor, with instant GDI BitBlt fallback
        if (srcPhysX == disp->physLeft && srcPhysY == disp->physTop &&
            srcPhysW == disp->physicalWidth && srcPhysH == disp->physicalHeight) {
            DxgiDuplicator dxgi;
            if (dxgi.init(disp->hMonitor)) {
                if (dxgi.captureScaled(80, outW, outH, true, bgra) == CaptureStatus::FrameReady) {
                    captured = true;
                }
            }
        }
        if (!captured) {
            captured = captureGdiBitBlt(srcPhysX, srcPhysY, srcPhysW, srcPhysH, outW, outH, bgra);
        }
        if (!captured || bgra.empty()) {
            writer_.sendError(id, "screen_recording_denied");
            return;
        }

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
        res["display"] = disp->toJson();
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
        } else {
            writer_.sendError(id, "invalid_clipboard_action");
        }
    }
};

} // namespace

int main(int argc, char** argv) {
    enablePerMonitorDpiAwareness();

    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInit = SUCCEEDED(comHr);
    const bool mfInit = SUCCEEDED(MFStartup(MF_VERSION));

    ULONG_PTR gdiplusToken = 0;
    Gdiplus::GdiplusStartupInput gdiInput;
    const bool gdipInit = (Gdiplus::GdiplusStartup(&gdiplusToken, &gdiInput, nullptr) == Gdiplus::Ok);

    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--self-test-encode") == 0) {
            const int rc = runSelfTestEncode();
            if (gdipInit) Gdiplus::GdiplusShutdown(gdiplusToken);
            if (mfInit) MFShutdown();
            if (comInit) CoUninitialize();
            return rc;
        }
    }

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
