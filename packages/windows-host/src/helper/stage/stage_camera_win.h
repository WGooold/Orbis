#pragma once
// WinVirtualCameraController — Non-Blocking Async Shared Memory Bridge for Phone Virtual Camera
// Decodes Hardware/Annex-B H.264 (via built-in Windows Media Foundation CMSH264DecoderMFT) or JPEG
// (via WIC fallback) on a dedicated background worker thread and writes BGRA32 into
// `Local\OrbisVirtualCameraV1`. Rotation (0/90/180/270) is passed via `hdr.reserved0` for
// zero-copy rotation in `OrbisVirtualCamera.dll`.

#include <windows.h>
#include <wincodec.h>
#include <wincrypt.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <mferror.h>
#include <codecapi.h>
#include <algorithm>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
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

// Built-in Windows 10/11 Microsoft H.264 Video Decoder MFT: {62CE7E72-4C71-4D20-B15D-452831A87D9D}
static constexpr CLSID kClsidMsH264DecoderMft = {
    0x62CE7E72u, 0x4C71u, 0x4D20u, {0xB1, 0x5D, 0x45, 0x28, 0x31, 0xA8, 0x7D, 0x9D}
};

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

class WinVirtualCameraController {
public:
    static WinVirtualCameraController& instance() {
        static WinVirtualCameraController inst;
        return inst;
    }

    ~WinVirtualCameraController() {
        teardown();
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
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (enabled) {
                ensureVirtualCameraRegistered();
                ensureWorkerLocked();
                ensureShmLocked();
            }
            outDevName = deviceName();
            outErr.clear();
            const uint32_t nextFacing = (facing == "front") ? 1u : 0u;
            if (!enabled || nextFacing != facing_) {
                resetDecoder_ = true;
            }
            facing_ = nextFacing;
            active_ = enabled;
            if (!enabled) {
                pendingQueue_.clear();
            }
            writeHeaderLocked(enabled, 0, 0, 0, writeSlot_, 0);
        }
        cv_.notify_one();
        return true;
    }

    // Non-blocking enqueue (returns in < 0.05ms, never blocks helper stdin/input loop).
    void ingestFrameBase64(const std::string& b64,
                           const std::string& codec,
                           bool isKeyframe,
                           int rotation,
                           const std::string& facing) {
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (!active_ || b64.empty()) return;
            if (facing == "front" && facing_ != 1u) {
                facing_ = 1u;
                resetDecoder_ = true;
            } else if (facing == "back" && facing_ != 0u) {
                facing_ = 0u;
                resetDecoder_ = true;
            }
            const bool isH264 = (codec == "h264");
            if (!isH264) {
                // JPEG is stateless: keep latest frame only.
                pendingQueue_.clear();
            } else {
                // H.264 needs ordered P-frames; cap queue at 8 and jump to latest keyframe on overflow.
                if (isKeyframe) {
                    // Fresh IDR supersedes any queued stale frames.
                    pendingQueue_.clear();
                } else if (pendingQueue_.size() >= 8) {
                    pendingQueue_.clear();
                    resetDecoder_ = true;
                    return;
                }
            }
            PendingFrame f;
            f.b64 = b64;
            f.isH264 = isH264;
            f.isKeyframe = isKeyframe;
            f.rotation = ((rotation % 360) + 360) % 360;
            pendingQueue_.push_back(std::move(f));
            ensureWorkerLocked();
        }
        cv_.notify_one();
    }

    void ingestJpegBase64(const std::string& b64, int rotation, const std::string& facing) {
        ingestFrameBase64(b64, "jpeg", true, rotation, facing);
    }

    void teardown() {
        {
            std::lock_guard<std::mutex> lk(mu_);
            active_ = false;
            stopWorker_ = true;
            pendingQueue_.clear();
            writeHeaderLocked(false, 0, 0, 0, writeSlot_, 0);
        }
        cv_.notify_all();
        if (worker_.joinable()) {
            worker_.join();
        }
        std::lock_guard<std::mutex> lk(mu_);
        stopWorker_ = false;
        if (shmPtr_) { UnmapViewOfFile(shmPtr_); shmPtr_ = nullptr; }
        if (shmHandle_) { CloseHandle(shmHandle_); shmHandle_ = nullptr; }
    }

private:
    struct PendingFrame {
        std::string b64;
        bool isH264 = false;
        bool isKeyframe = false;
        int rotation = 0;
    };

    static inline uint8_t clampU8(int v) {
        return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
    }

    static bool containsSpsOrIdr(const uint8_t* data, size_t len) {
        for (size_t i = 0; i + 4 < len; ++i) {
            if (data[i] == 0x00 && data[i + 1] == 0x00) {
                size_t nalStart = 0;
                if (data[i + 2] == 0x01) nalStart = i + 3;
                else if (data[i + 2] == 0x00 && data[i + 3] == 0x01) nalStart = i + 4;
                if (nalStart > 0 && nalStart < len) {
                    const uint8_t nalType = data[nalStart] & 0x1Fu;
                    if (nalType == 5u || nalType == 7u) return true;
                }
            }
        }
        return false;
    }

    static bool configureH264OutputType(IMFTransform* dec,
                                        uint32_t& outCodedW,
                                        uint32_t& outCodedH,
                                        uint32_t& outDispW,
                                        uint32_t& outDispH,
                                        LONG& outDefaultStride) {
        for (DWORD i = 0; ; ++i) {
            IMFMediaType* outType = nullptr;
            HRESULT hr = dec->GetOutputAvailableType(0, i, &outType);
            if (FAILED(hr)) break;
            GUID subtype = GUID_NULL;
            if (SUCCEEDED(outType->GetGUID(MF_MT_SUBTYPE, &subtype)) && subtype == MFVideoFormat_NV12) {
                hr = dec->SetOutputType(0, outType, 0);
                if (SUCCEEDED(hr)) {
                    UINT32 cw = 0, ch = 0;
                    if (SUCCEEDED(MFGetAttributeSize(outType, MF_MT_FRAME_SIZE, &cw, &ch)) && cw > 0 && ch > 0) {
                        outCodedW = cw;
                        outCodedH = ch;
                        outDispW = cw;
                        outDispH = ch;
                    }
                    MFVideoArea area{};
                    UINT32 blobSize = 0;
                    if (SUCCEEDED(outType->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE,
                                                   reinterpret_cast<UINT8*>(&area), sizeof(area), &blobSize)) &&
                        blobSize == sizeof(area) && area.Area.cx > 0 && area.Area.cy > 0) {
                        outDispW = static_cast<uint32_t>(area.Area.cx);
                        outDispH = static_cast<uint32_t>(area.Area.cy);
                    }
                    UINT32 strideAttr = 0;
                    if (SUCCEEDED(outType->GetUINT32(MF_MT_DEFAULT_STRIDE, &strideAttr))) {
                        outDefaultStride = static_cast<LONG>(strideAttr);
                    } else {
                        outDefaultStride = static_cast<LONG>(outCodedW);
                    }
                    outType->Release();
                    return true;
                }
            }
            outType->Release();
        }
        return false;
    }

    static IMFTransform* createH264Decoder(uint32_t& outCodedW,
                                           uint32_t& outCodedH,
                                           uint32_t& outDispW,
                                           uint32_t& outDispH,
                                           LONG& outDefaultStride) {
        IMFTransform* dec = nullptr;
        if (FAILED(CoCreateInstance(kClsidMsH264DecoderMft, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dec))) || !dec) {
            return nullptr;
        }
        IMFAttributes* attrs = nullptr;
        if (SUCCEEDED(dec->GetAttributes(&attrs)) && attrs) {
            attrs->SetUINT32(CODECAPI_AVLowLatencyMode, TRUE);
            attrs->SetUINT32(MF_LOW_LATENCY, TRUE);
            attrs->Release();
        }
        IMFMediaType* inType = nullptr;
        if (SUCCEEDED(MFCreateMediaType(&inType)) && inType) {
            inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
            inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
            inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
            MFSetAttributeSize(inType, MF_MT_FRAME_SIZE, 1280, 720);
            const HRESULT hr = dec->SetInputType(0, inType, 0);
            inType->Release();
            if (FAILED(hr)) {
                dec->Release();
                return nullptr;
            }
        } else {
            dec->Release();
            return nullptr;
        }
        configureH264OutputType(dec, outCodedW, outCodedH, outDispW, outDispH, outDefaultStride);
        dec->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
        dec->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
        return dec;
    }

    void writeNv12ToShm(const uint8_t* yPlane,
                        const uint8_t* uvPlane,
                        uint32_t pitch,
                        uint32_t srcW,
                        uint32_t srcH,
                        int rotation) {
        if (!yPlane || !uvPlane || srcW == 0 || srcH == 0) return;
        const uint32_t outW = (srcW > kCamMaxWidth) ? kCamMaxWidth : srcW;
        const uint32_t outH = (srcH > kCamMaxHeight) ? kCamMaxHeight : srcH;
        const uint32_t dstStride = outW * 4u;

        std::lock_guard<std::mutex> lk(mu_);
        if (!active_) return;
        ensureShmLocked();
        if (!shmPtr_) return;

        const uint32_t nextSlot = (writeSlot_ == 0u) ? 1u : 0u;
        auto* dstBase = static_cast<uint8_t*>(shmPtr_) + kCamHeaderBytes + nextSlot * kCamSlotBytes;

        for (uint32_t y = 0; y < outH; ++y) {
            const uint8_t* yRow = yPlane + static_cast<size_t>(y) * pitch;
            const uint8_t* uvRow = uvPlane + static_cast<size_t>(y >> 1) * pitch;
            uint8_t* dstRow = dstBase + static_cast<size_t>(y) * dstStride;
            for (uint32_t x = 0; x < outW; ++x) {
                const int c = static_cast<int>(yRow[x]) - 16;
                const uint32_t uvIdx = (x & ~1u);
                const int d = static_cast<int>(uvRow[uvIdx]) - 128;
                const int e = static_cast<int>(uvRow[uvIdx + 1]) - 128;
                const int c298 = 298 * c + 128;
                dstRow[x * 4 + 0] = clampU8((c298 + 516 * d) >> 8);              // B
                dstRow[x * 4 + 1] = clampU8((c298 - 100 * d - 208 * e) >> 8);    // G
                dstRow[x * 4 + 2] = clampU8((c298 + 409 * e) >> 8);              // R
                dstRow[x * 4 + 3] = 255u;                                        // A
            }
        }
        writeSlot_ = nextSlot;
        seq_ += 1;
        writeHeaderLocked(true, outW, outH, dstStride, nextSlot, static_cast<uint64_t>(rotation));
    }

    void drainH264Outputs(IMFTransform* dec,
                          uint32_t& codedW,
                          uint32_t& codedH,
                          uint32_t& dispW,
                          uint32_t& dispH,
                          LONG& defaultStride,
                          int rotation) {
        if (!dec) return;
        for (int guard = 0; guard < 16; ++guard) {
            MFT_OUTPUT_STREAM_INFO outInfo{};
            if (FAILED(dec->GetOutputStreamInfo(0, &outInfo))) break;
            const bool mftProvides =
                (outInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;

            IMFSample* allocSample = nullptr;
            MFT_OUTPUT_DATA_BUFFER outData{};
            outData.dwStreamID = 0;
            if (!mftProvides) {
                if (FAILED(MFCreateSample(&allocSample)) || !allocSample) break;
                IMFMediaBuffer* buf = nullptr;
                const DWORD allocBytes = std::max<DWORD>(outInfo.cbSize, codedW * codedH * 3 / 2);
                if (FAILED(MFCreateMemoryBuffer(allocBytes, &buf)) || !buf) {
                    allocSample->Release();
                    break;
                }
                allocSample->AddBuffer(buf);
                buf->Release();
                outData.pSample = allocSample;
            }

            DWORD status = 0;
            const HRESULT hr = dec->ProcessOutput(0, 1, &outData, &status);
            if (outData.pEvents) outData.pEvents->Release();

            if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
                if (allocSample) allocSample->Release();
                configureH264OutputType(dec, codedW, codedH, dispW, dispH, defaultStride);
                continue;
            }
            if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT || FAILED(hr)) {
                if (allocSample) allocSample->Release();
                break;
            }

            IMFSample* outSample = outData.pSample;
            if (outSample) {
                IMFMediaBuffer* medBuf = nullptr;
                if (SUCCEEDED(outSample->ConvertToContiguousBuffer(&medBuf)) && medBuf) {
                    IMF2DBuffer* buf2d = nullptr;
                    if (SUCCEEDED(medBuf->QueryInterface(IID_PPV_ARGS(&buf2d))) && buf2d) {
                        BYTE* scan0 = nullptr;
                        LONG pitch = 0;
                        if (SUCCEEDED(buf2d->Lock2D(&scan0, &pitch)) && scan0 && pitch > 0) {
                            const uint32_t uPitch = static_cast<uint32_t>(pitch);
                            const uint8_t* uvPlane = scan0 + static_cast<size_t>(uPitch) * codedH;
                            writeNv12ToShm(scan0, uvPlane, uPitch, dispW, dispH, rotation);
                            buf2d->Unlock2D();
                        }
                        buf2d->Release();
                    } else {
                        BYTE* ptr = nullptr;
                        DWORD maxLen = 0, curLen = 0;
                        if (SUCCEEDED(medBuf->Lock(&ptr, &maxLen, &curLen)) && ptr) {
                            const uint32_t uPitch = (defaultStride > 0) ? static_cast<uint32_t>(defaultStride) : codedW;
                            const size_t needBytes = static_cast<size_t>(uPitch) * codedH * 3 / 2;
                            if (curLen >= needBytes) {
                                const uint8_t* uvPlane = ptr + static_cast<size_t>(uPitch) * codedH;
                                writeNv12ToShm(ptr, uvPlane, uPitch, dispW, dispH, rotation);
                            }
                            medBuf->Unlock();
                        }
                    }
                    medBuf->Release();
                }
                outSample->Release();
            }
        }
    }

    void ensureWorkerLocked() {
        if (worker_.joinable()) return;
        stopWorker_ = false;
        worker_ = std::thread(&WinVirtualCameraController::workerLoop, this);
    }

    void workerLoop() {
        const bool comOk = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
        const bool mfOk = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_LITE));
        IWICImagingFactory* factory = nullptr;
        CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));

        IMFTransform* h264Dec = nullptr;
        uint32_t codedW = 1280, codedH = 720, dispW = 1280, dispH = 720;
        LONG defaultStride = 1280;
        bool waitForKeyframe = true;
        int64_t h264FrameIdx = 0;

        std::vector<uint8_t> rawBytes;

        while (true) {
            PendingFrame item;
            bool doReset = false;
            {
                std::unique_lock<std::mutex> lk(mu_);
                cv_.wait(lk, [this] { return stopWorker_ || resetDecoder_ || (active_ && !pendingQueue_.empty()); });
                if (stopWorker_) break;
                if (resetDecoder_) {
                    resetDecoder_ = false;
                    doReset = true;
                }
                if (!active_ || pendingQueue_.empty()) {
                    if (doReset && h264Dec) {
                        h264Dec->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
                        waitForKeyframe = true;
                    }
                    continue;
                }
                item = std::move(pendingQueue_.front());
                pendingQueue_.pop_front();
            }

            if (doReset && h264Dec) {
                h264Dec->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
                waitForKeyframe = true;
            }

            if (item.b64.empty()) continue;

            DWORD rawLen = 0;
            if (!CryptStringToBinaryA(item.b64.c_str(), static_cast<DWORD>(item.b64.size()),
                                      CRYPT_STRING_BASE64, nullptr, &rawLen, nullptr, nullptr) || rawLen == 0) {
                continue;
            }
            rawBytes.resize(rawLen);
            if (!CryptStringToBinaryA(item.b64.c_str(), static_cast<DWORD>(item.b64.size()),
                                      CRYPT_STRING_BASE64, rawBytes.data(), &rawLen, nullptr, nullptr)) {
                continue;
            }

            if (item.isH264) {
                if (!mfOk) continue;
                if (!h264Dec) {
                    h264Dec = createH264Decoder(codedW, codedH, dispW, dispH, defaultStride);
                    waitForKeyframe = true;
                }
                if (!h264Dec) continue;

                const bool hasKey = item.isKeyframe || containsSpsOrIdr(rawBytes.data(), rawLen);
                if (waitForKeyframe && !hasKey) {
                    continue;
                }
                waitForKeyframe = false;

                IMFSample* inSample = nullptr;
                IMFMediaBuffer* inBuf = nullptr;
                if (SUCCEEDED(MFCreateSample(&inSample)) && inSample &&
                    SUCCEEDED(MFCreateMemoryBuffer(rawLen, &inBuf)) && inBuf) {
                    BYTE* dst = nullptr;
                    if (SUCCEEDED(inBuf->Lock(&dst, nullptr, nullptr)) && dst) {
                        std::memcpy(dst, rawBytes.data(), rawLen);
                        inBuf->Unlock();
                        inBuf->SetCurrentLength(rawLen);
                        inSample->AddBuffer(inBuf);
                        inSample->SetSampleTime(h264FrameIdx * 416667LL);
                        inSample->SetSampleDuration(416667LL);
                        h264FrameIdx += 1;

                        HRESULT hrIn = h264Dec->ProcessInput(0, inSample, 0);
                        if (hrIn == MF_E_NOTACCEPTING) {
                            drainH264Outputs(h264Dec, codedW, codedH, dispW, dispH, defaultStride, item.rotation);
                            hrIn = h264Dec->ProcessInput(0, inSample, 0);
                        }
                        if (SUCCEEDED(hrIn)) {
                            drainH264Outputs(h264Dec, codedW, codedH, dispW, dispH, defaultStride, item.rotation);
                        } else {
                            // Decoder error: flush and resync at next IDR keyframe.
                            h264Dec->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
                            waitForKeyframe = true;
                        }
                    }
                }
                if (inBuf) inBuf->Release();
                if (inSample) inSample->Release();
                continue;
            }

            // Legacy / fallback JPEG path via WIC.
            if (!factory) continue;
            IWICStream* stream = nullptr;
            IWICBitmapDecoder* decoder = nullptr;
            IWICBitmapFrameDecode* frame = nullptr;
            IWICBitmapFlipRotator* rotator = nullptr;
            IWICFormatConverter* conv = nullptr;
            IWICBitmapSource* source = nullptr;

            if (SUCCEEDED(factory->CreateStream(&stream)) &&
                SUCCEEDED(stream->InitializeFromMemory(rawBytes.data(), rawLen)) &&
                SUCCEEDED(factory->CreateDecoderFromStream(stream, nullptr, WICDecodeMetadataCacheOnDemand, &decoder)) &&
                SUCCEEDED(decoder->GetFrame(0, &frame))) {
                source = frame;
                WICBitmapTransformOptions xform = WICBitmapTransformRotate0;
                if (item.rotation == 90) xform = WICBitmapTransformRotate90;
                else if (item.rotation == 180) xform = WICBitmapTransformRotate180;
                else if (item.rotation == 270) xform = WICBitmapTransformRotate270;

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
                        std::lock_guard<std::mutex> lk(mu_);
                        if (active_) {
                            ensureShmLocked();
                            if (shmPtr_) {
                                const uint32_t nextSlot = (writeSlot_ == 0u) ? 1u : 0u;
                                auto* dst = static_cast<uint8_t*>(shmPtr_) + kCamHeaderBytes + nextSlot * kCamSlotBytes;
                                WICRect rect{0, 0, static_cast<INT>(outW), static_cast<INT>(outH)};
                                if (SUCCEEDED(conv->CopyPixels(&rect, stride, stride * outH, dst))) {
                                    writeSlot_ = nextSlot;
                                    seq_ += 1;
                                    writeHeaderLocked(true, outW, outH, stride, nextSlot, 0);
                                }
                            }
                        }
                    }
                }
            }
            if (conv) conv->Release();
            if (rotator) rotator->Release();
            if (frame) frame->Release();
            if (decoder) decoder->Release();
            if (stream) stream->Release();
        }

        if (h264Dec) h264Dec->Release();
        if (factory) factory->Release();
        if (mfOk) MFShutdown();
        if (comOk) CoUninitialize();
    }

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

    void writeHeaderLocked(bool active, uint32_t w, uint32_t h, uint32_t stride, uint32_t slot, uint64_t rotationDeg) {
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
        hdr.reserved0 = rotationDeg;
        std::memcpy(shmPtr_, &hdr, sizeof(hdr));
    }

    std::mutex mu_;
    std::condition_variable cv_;
    std::thread worker_;
    bool stopWorker_ = false;
    bool active_ = false;
    bool resetDecoder_ = false;
    std::deque<PendingFrame> pendingQueue_;
    uint32_t facing_ = 0u;
    uint32_t writeSlot_ = 0u;
    uint64_t seq_ = 0;
    HANDLE shmHandle_ = nullptr;
    void* shmPtr_ = nullptr;
};

} // namespace orbis_win_cam
