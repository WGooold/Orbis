#pragma once
// WinVirtualCameraController — User-Mode Shared Memory Bridge for Phone Virtual Camera
// Writes decoded & rotation-corrected BGRA32 frames into `Local\OrbisVirtualCameraV1`
// (consumed by `OrbisVirtualCamera.dll` DirectShow Source Filter on Win10/Win11).

#include <windows.h>
#include <wincodec.h>
#include <wincrypt.h>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace orbis_win_cam {

static constexpr uint32_t kCamShmMagic = 0x4F524243u; // "ORBC"
static constexpr uint32_t kCamShmVersion = 1u;
static constexpr uint32_t kCamMaxWidth = 1280u;
static constexpr uint32_t kCamMaxHeight = 720u;
static constexpr size_t kCamSlotBytes = static_cast<size_t>(kCamMaxWidth) * kCamMaxHeight * 4;
static constexpr size_t kCamHeaderBytes = 64;
static constexpr size_t kCamTotalBytes = kCamHeaderBytes + kCamSlotBytes * 2;

// CLSID_OrbisVirtualCamera: {7B9E2A41-5D3C-4E8B-9F1A-2C6D8E4A1B90}
static constexpr const wchar_t* kOrbisCamClsidRegPath =
    L"CLSID\\{7B9E2A41-5D3C-4E8B-9F1A-2C6D8E4A1B90}\\InprocServer32";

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
    uint64_t reserved0;
    uint64_t reserved1;
};

class WinVirtualCameraController {
public:
    static WinVirtualCameraController& instance() {
        static WinVirtualCameraController inst;
        return inst;
    }

    static bool isVirtualCameraRegistered() {
        HKEY key = nullptr;
        if (RegOpenKeyExW(HKEY_CLASSES_ROOT, kOrbisCamClsidRegPath, 0, KEY_READ, &key) == ERROR_SUCCESS) {
            RegCloseKey(key);
            return true;
        }
        return false;
    }

    static bool ensureVirtualCameraRegistered() {
        if (isVirtualCameraRegistered()) return true;
        wchar_t exePath[MAX_PATH] = {};
        if (GetModuleFileNameW(nullptr, exePath, MAX_PATH) == 0) return false;
        std::wstring dir(exePath);
        const size_t slash = dir.find_last_of(L"\\/");
        if (slash == std::wstring::npos) return false;
        const std::wstring dllPath = dir.substr(0, slash + 1) + L"OrbisVirtualCamera.dll";
        if (GetFileAttributesW(dllPath.c_str()) == INVALID_FILE_ATTRIBUTES) return false;
        HMODULE mod = LoadLibraryW(dllPath.c_str());
        if (!mod) return false;
        using DllRegFn = HRESULT(STDAPICALLTYPE*)();
        auto fn = reinterpret_cast<DllRegFn>(GetProcAddress(mod, "DllRegisterServer"));
        const bool ok = (fn != nullptr) && SUCCEEDED(fn());
        FreeLibrary(mod);
        return ok || isVirtualCameraRegistered();
    }

    std::string deviceName() const {
        return isVirtualCameraRegistered() ? "Orbis Camera" : "Orbis Camera (Unregistered)";
    }

    bool configure(bool enabled, const std::string& facing, std::string& outDevName, std::string& outErr) {
        std::lock_guard<std::mutex> lk(mu_);
        if (enabled) {
            ensureVirtualCameraRegistered();
        }
        outDevName = deviceName();
        outErr.clear();
        facing_ = (facing == "front") ? 1u : 0u;
        active_ = enabled;
        if (enabled) {
            ensureShmLocked();
        }
        writeHeaderLocked(enabled, 0, 0, 0, writeSlot_);
        return true;
    }

    void ingestJpegBase64(const std::string& b64, int rotation, const std::string& facing) {
        std::lock_guard<std::mutex> lk(mu_);
        if (!active_ || b64.empty()) return;
        if (facing == "front") facing_ = 1u;
        else if (facing == "back") facing_ = 0u;

        DWORD rawLen = 0;
        if (!CryptStringToBinaryA(b64.c_str(), static_cast<DWORD>(b64.size()),
                                  CRYPT_STRING_BASE64, nullptr, &rawLen, nullptr, nullptr) || rawLen == 0) {
            return;
        }
        std::vector<uint8_t> jpeg(rawLen);
        if (!CryptStringToBinaryA(b64.c_str(), static_cast<DWORD>(b64.size()),
                                  CRYPT_STRING_BASE64, jpeg.data(), &rawLen, nullptr, nullptr)) {
            return;
        }

        ensureShmLocked();
        if (!shmPtr_) return;

        IWICImagingFactory* factory = nullptr;
        if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                    IID_PPV_ARGS(&factory))) || !factory) {
            return;
        }
        IWICStream* stream = nullptr;
        IWICBitmapDecoder* decoder = nullptr;
        IWICBitmapFrameDecode* frame = nullptr;
        IWICBitmapFlipRotator* rotator = nullptr;
        IWICFormatConverter* conv = nullptr;
        IWICBitmapSource* source = nullptr;

        if (SUCCEEDED(factory->CreateStream(&stream)) &&
            SUCCEEDED(stream->InitializeFromMemory(jpeg.data(), rawLen)) &&
            SUCCEEDED(factory->CreateDecoderFromStream(stream, nullptr, WICDecodeMetadataCacheOnDemand, &decoder)) &&
            SUCCEEDED(decoder->GetFrame(0, &frame))) {
            source = frame;
            const int normRot = ((rotation % 360) + 360) % 360;
            WICBitmapTransformOptions xform = WICBitmapTransformRotate0;
            if (normRot == 90) xform = WICBitmapTransformRotate90;
            else if (normRot == 180) xform = WICBitmapTransformRotate180;
            else if (normRot == 270) xform = WICBitmapTransformRotate270;

            if (xform != WICBitmapTransformRotate0 &&
                SUCCEEDED(factory->CreateBitmapFlipRotator(&rotator)) &&
                SUCCEEDED(rotator->Initialize(frame, xform))) {
                source = rotator;
            }

            if (SUCCEEDED(factory->CreateFormatConverter(&conv)) &&
                SUCCEEDED(conv->Initialize(source, GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone,
                                           nullptr, 0.0, WICBitmapPaletteTypeCustom))) {
                UINT w = 0, h = 0;
                if (SUCCEEDED(conv->GetSize(&w, &h)) && w > 0 && h > 0) {
                    const uint32_t outW = (w > kCamMaxWidth) ? kCamMaxWidth : w;
                    const uint32_t outH = (h > kCamMaxHeight) ? kCamMaxHeight : h;
                    const uint32_t stride = outW * 4u;
                    const uint32_t nextSlot = (writeSlot_ == 0u) ? 1u : 0u;
                    auto* dst = static_cast<uint8_t*>(shmPtr_) + kCamHeaderBytes + nextSlot * kCamSlotBytes;
                    WICRect rect{0, 0, static_cast<INT>(outW), static_cast<INT>(outH)};
                    if (SUCCEEDED(conv->CopyPixels(&rect, stride, stride * outH, dst))) {
                        writeSlot_ = nextSlot;
                        seq_ += 1;
                        writeHeaderLocked(true, outW, outH, stride, nextSlot);
                    }
                }
            }
        }
        if (conv) conv->Release();
        if (rotator) rotator->Release();
        if (frame) frame->Release();
        if (decoder) decoder->Release();
        if (stream) stream->Release();
        factory->Release();
    }

    void teardown() {
        std::lock_guard<std::mutex> lk(mu_);
        active_ = false;
        writeHeaderLocked(false, 0, 0, 0, writeSlot_);
        if (shmPtr_) { UnmapViewOfFile(shmPtr_); shmPtr_ = nullptr; }
        if (shmHandle_) { CloseHandle(shmHandle_); shmHandle_ = nullptr; }
    }

private:
    void ensureShmLocked() {
        if (shmPtr_) return;
        const DWORD sizeHi = static_cast<DWORD>((kCamTotalBytes >> 32) & 0xFFFFFFFFu);
        const DWORD sizeLo = static_cast<DWORD>(kCamTotalBytes & 0xFFFFFFFFu);
        shmHandle_ = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE,
                                        sizeHi, sizeLo, L"Local\\OrbisVirtualCameraV1");
        if (!shmHandle_) return;
        shmPtr_ = MapViewOfFile(shmHandle_, FILE_MAP_ALL_ACCESS, 0, 0, kCamTotalBytes);
        if (!shmPtr_) {
            CloseHandle(shmHandle_);
            shmHandle_ = nullptr;
        }
    }

    void writeHeaderLocked(bool active, uint32_t w, uint32_t h, uint32_t stride, uint32_t slot) {
        if (!shmPtr_) return;
        OrbisCamShmHeaderWin hdr{};
        hdr.magic = kCamShmMagic;
        hdr.version = kCamShmVersion;
        hdr.active = active ? 1u : 0u;
        hdr.activeSlot = slot;
        hdr.width = w;
        hdr.height = h;
        hdr.strideBytes = stride;
        hdr.facing = facing_;
        hdr.seq = seq_;
        hdr.lastWriteMs = GetTickCount64();
        std::memcpy(shmPtr_, &hdr, sizeof(hdr));
    }

    std::mutex mu_;
    bool active_ = false;
    uint32_t facing_ = 0u;
    uint32_t writeSlot_ = 0u;
    uint64_t seq_ = 0;
    HANDLE shmHandle_ = nullptr;
    void* shmPtr_ = nullptr;
};

} // namespace orbis_win_cam
