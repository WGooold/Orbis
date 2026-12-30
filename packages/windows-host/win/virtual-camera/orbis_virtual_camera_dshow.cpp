// OrbisVirtualCamera.dll — Zero-Dependency DirectShow Virtual Camera Source Filter
// Compatible with Windows 10 & Windows 11 (Chrome, Edge, OBS, WeChat, Tencent Meeting, Zoom, DingTalk, Feishu, FFmpeg).
// Reads double-buffered BGRA32 frames from `Local\OrbisVirtualCameraV1` written by `orbis-desktop-helper.exe`.

#define NOMINMAX
#include <windows.h>
#include <dshow.h>
#include <dvdmedia.h>
#include <ks.h>
#include <ksmedia.h>
#include <initguid.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

// {7B9E2A41-5D3C-4E8B-9F1A-2C6D8E4A1B90}
DEFINE_GUID(CLSID_OrbisVirtualCamera,
            0x7b9e2a41, 0x5d3c, 0x4e8b, 0x9f, 0x1a, 0x2c, 0x6d, 0x8e, 0x4a, 0x1b, 0x90);

static constexpr const wchar_t* kFilterFriendlyName = L"Orbis Camera";
static constexpr const wchar_t* kFilterClsidStr = L"{7B9E2A41-5D3C-4E8B-9F1A-2C6D8E4A1B90}";
static constexpr const wchar_t* kPinId = L"Capture";
static constexpr const wchar_t* kPinName = L"Capture";
static constexpr const wchar_t* kShmName = L"Local\\OrbisVirtualCameraV1";

// Shared memory layout (must match stage_camera_win.h)
static constexpr uint32_t kCamShmMagic = 0x4F524243u; // "ORBC"
static constexpr uint32_t kCamShmVersion = 1u;
static constexpr uint32_t kCamMaxWidth = 1280u;
static constexpr uint32_t kCamMaxHeight = 720u;
static constexpr size_t kCamSlotBytes = static_cast<size_t>(kCamMaxWidth) * kCamMaxHeight * 4;
static constexpr size_t kCamHeaderBytes = 64;
static constexpr size_t kCamTotalBytes = kCamHeaderBytes + kCamSlotBytes * 2;

struct OrbisCamShmHeaderWin {
    uint32_t magic;
    uint32_t version;
    uint32_t active;
    uint32_t activeSlot;
    uint32_t width;
    uint32_t height;
    uint32_t strideBytes;
    uint32_t facing;
    uint64_t seq;
    uint64_t lastWriteMs;
    uint64_t reserved0;
    uint64_t reserved1;
};

static HMODULE g_hModule = nullptr;
static std::atomic<long> g_dllRefCount{0};

namespace {

struct VideoFormatPreset {
    int width;
    int height;
    int fps;
    bool isYuy2; // true = YUY2, false = RGB24
};

static constexpr VideoFormatPreset kPresets[] = {
    {1280, 720, 30, true},
    {640, 480, 30, true},
    {1280, 720, 30, false},
    {640, 480, 30, false},
};
static constexpr int kPresetCount = static_cast<int>(sizeof(kPresets) / sizeof(kPresets[0]));

void FreeMediaTypeLocal(AM_MEDIA_TYPE& mt) {
    if (mt.cbFormat != 0 && mt.pbFormat != nullptr) {
        CoTaskMemFree(mt.pbFormat);
        mt.cbFormat = 0;
        mt.pbFormat = nullptr;
    }
    if (mt.pUnk != nullptr) {
        mt.pUnk->Release();
        mt.pUnk = nullptr;
    }
}

void DeleteMediaTypeLocal(AM_MEDIA_TYPE* pmt) {
    if (!pmt) return;
    FreeMediaTypeLocal(*pmt);
    CoTaskMemFree(pmt);
}

HRESULT CopyMediaTypeLocal(AM_MEDIA_TYPE* dst, const AM_MEDIA_TYPE* src) {
    if (!dst || !src) return E_POINTER;
    *dst = *src;
    dst->pbFormat = nullptr;
    dst->pUnk = nullptr;
    if (src->cbFormat != 0 && src->pbFormat != nullptr) {
        dst->pbFormat = static_cast<BYTE*>(CoTaskMemAlloc(src->cbFormat));
        if (!dst->pbFormat) {
            dst->cbFormat = 0;
            return E_OUTOFMEMORY;
        }
        std::memcpy(dst->pbFormat, src->pbFormat, src->cbFormat);
    }
    if (src->pUnk != nullptr) {
        dst->pUnk = src->pUnk;
        dst->pUnk->AddRef();
    }
    return S_OK;
}

HRESULT BuildVideoMediaType(const VideoFormatPreset& preset, AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    std::memset(pmt, 0, sizeof(AM_MEDIA_TYPE));

    auto* vih = static_cast<VIDEOINFOHEADER*>(CoTaskMemAlloc(sizeof(VIDEOINFOHEADER)));
    if (!vih) return E_OUTOFMEMORY;
    std::memset(vih, 0, sizeof(VIDEOINFOHEADER));

    const WORD bitCount = preset.isYuy2 ? 16 : 24;
    const DWORD compression = preset.isYuy2 ? MAKEFOURCC('Y', 'U', 'Y', '2') : BI_RGB;
    const DWORD imageSize = static_cast<DWORD>(preset.width) * static_cast<DWORD>(preset.height) * (bitCount / 8);

    vih->rcSource = {0, 0, preset.width, preset.height};
    vih->rcTarget = {0, 0, preset.width, preset.height};
    vih->dwBitRate = imageSize * static_cast<DWORD>(preset.fps) * 8;
    vih->AvgTimePerFrame = 10000000LL / preset.fps;
    vih->bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    vih->bmiHeader.biWidth = preset.width;
    vih->bmiHeader.biHeight = preset.height;
    vih->bmiHeader.biPlanes = 1;
    vih->bmiHeader.biBitCount = bitCount;
    vih->bmiHeader.biCompression = compression;
    vih->bmiHeader.biSizeImage = imageSize;

    pmt->majortype = MEDIATYPE_Video;
    pmt->subtype = preset.isYuy2 ? MEDIASUBTYPE_YUY2 : MEDIASUBTYPE_RGB24;
    pmt->bFixedSizeSamples = TRUE;
    pmt->bTemporalCompression = FALSE;
    pmt->lSampleSize = imageSize;
    pmt->formattype = FORMAT_VideoInfo;
    pmt->cbFormat = sizeof(VIDEOINFOHEADER);
    pmt->pbFormat = reinterpret_cast<BYTE*>(vih);
    return S_OK;
}

bool ValidateVideoMediaType(const AM_MEDIA_TYPE* pmt, int* outW = nullptr, int* outH = nullptr,
                            bool* outIsYuy2 = nullptr, bool* outBottomUp = nullptr,
                            REFERENCE_TIME* outAvgTime = nullptr) {
    if (!pmt) return false;
    if (pmt->majortype != MEDIATYPE_Video) return false;
    const bool isYuy2 = (pmt->subtype == MEDIASUBTYPE_YUY2);
    const bool isRgb24 = (pmt->subtype == MEDIASUBTYPE_RGB24);
    if (!isYuy2 && !isRgb24) return false;
    if (pmt->formattype != FORMAT_VideoInfo || !pmt->pbFormat || pmt->cbFormat < sizeof(VIDEOINFOHEADER)) {
        return false;
    }
    const auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(pmt->pbFormat);
    const int w = vih->bmiHeader.biWidth;
    const int rawH = vih->bmiHeader.biHeight;
    const int h = (rawH < 0) ? -rawH : rawH;
    if (w < 160 || w > 1920 || h < 120 || h > 1080 || (w & 1) != 0 || (h & 1) != 0) {
        return false;
    }
    if (isYuy2 && vih->bmiHeader.biBitCount != 16) return false;
    if (isRgb24 && vih->bmiHeader.biBitCount != 24) return false;

    if (outW) *outW = w;
    if (outH) *outH = h;
    if (outIsYuy2) *outIsYuy2 = isYuy2;
    if (outBottomUp) *outBottomUp = (rawH > 0);
    if (outAvgTime) *outAvgTime = (vih->AvgTimePerFrame > 0) ? vih->AvgTimePerFrame : 333333LL;
    return true;
}

inline uint8_t ClampU8(int v) {
    return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
}

inline void RgbToYuv601(uint8_t r, uint8_t g, uint8_t b, uint8_t& y, uint8_t& u, uint8_t& v) {
    const int ri = static_cast<int>(r);
    const int gi = static_cast<int>(g);
    const int bi = static_cast<int>(b);
    y = ClampU8(((66 * ri + 129 * gi + 25 * bi + 128) >> 8) + 16);
    u = ClampU8(((-38 * ri - 74 * gi + 112 * bi + 128) >> 8) + 128);
    v = ClampU8(((112 * ri - 94 * gi - 18 * bi + 128) >> 8) + 128);
}

// Renders either live BGRA32 shared-memory frame (aspect-preserving fit + on-the-fly rotation) or dark standby frame.
void RenderFrameToOutput(const uint8_t* srcBgra, int srcW, int srcH, int srcStride, int rotationDeg, bool hasLiveFrame,
                         uint8_t* dst, int dstW, int dstH, bool isYuy2, bool bottomUpRgb) {
    if (!hasLiveFrame || !srcBgra || srcW <= 0 || srcH <= 0) {
        if (isYuy2) {
            for (int y = 0; y < dstH; ++y) {
                const uint8_t bg = static_cast<uint8_t>(20 + (y * 10) / std::max(dstH, 1));
                uint8_t Y, U, V;
                RgbToYuv601(bg, static_cast<uint8_t>(bg + 2), static_cast<uint8_t>(bg + 6), Y, U, V);
                uint8_t* row = dst + static_cast<size_t>(y) * dstW * 2;
                for (int x = 0; x < dstW; x += 2) {
                    row[x * 2 + 0] = Y;
                    row[x * 2 + 1] = U;
                    row[x * 2 + 2] = Y;
                    row[x * 2 + 3] = V;
                }
            }
        } else {
            for (int y = 0; y < dstH; ++y) {
                const int outRow = bottomUpRgb ? (dstH - 1 - y) : y;
                const uint8_t bg = static_cast<uint8_t>(20 + (y * 10) / std::max(dstH, 1));
                uint8_t* row = dst + static_cast<size_t>(outRow) * dstW * 3;
                for (int x = 0; x < dstW; ++x) {
                    row[x * 3 + 0] = static_cast<uint8_t>(bg + 6); // B
                    row[x * 3 + 1] = static_cast<uint8_t>(bg + 2); // G
                    row[x * 3 + 2] = bg;                           // R
                }
            }
        }
        return;
    }

    // Compute logical dimensions after clockwise rotation (0/90/180/270).
    const int rot = ((rotationDeg % 360) + 360) % 360;
    const int effW = (rot == 90 || rot == 270) ? srcH : srcW;
    const int effH = (rot == 90 || rot == 270) ? srcW : srcH;

    // Compute aspect-preserving letterbox/pillarbox destination rectangle.
    const double scaleX = static_cast<double>(dstW) / static_cast<double>(effW);
    const double scaleY = static_cast<double>(dstH) / static_cast<double>(effH);
    const double scale = (scaleX < scaleY) ? scaleX : scaleY;
    const int drawW = std::max(2, static_cast<int>(std::lround(effW * scale)) & ~1);
    const int drawH = std::max(2, static_cast<int>(std::lround(effH * scale)));
    const int offX = (dstW - drawW) / 2;
    const int offY = (dstH - drawH) / 2;

    auto samplePixel = [&](int dx, int dy, uint8_t& r, uint8_t& g, uint8_t& b) {
        if (dx < offX || dx >= offX + drawW || dy < offY || dy >= offY + drawH) {
            r = 16; g = 18; b = 22;
            return;
        }
        const int lx = std::min(effW - 1, ((dx - offX) * effW) / drawW);
        const int ly = std::min(effH - 1, ((dy - offY) * effH) / drawH);
        int sx = lx;
        int sy = ly;
        if (rot == 90) {
            sx = ly;
            sy = srcH - 1 - lx;
        } else if (rot == 180) {
            sx = srcW - 1 - lx;
            sy = srcH - 1 - ly;
        } else if (rot == 270) {
            sx = srcW - 1 - ly;
            sy = lx;
        }
        const uint8_t* p = srcBgra + static_cast<size_t>(sy) * srcStride + static_cast<size_t>(sx) * 4;
        b = p[0];
        g = p[1];
        r = p[2];
    };

    if (isYuy2) {
        for (int y = 0; y < dstH; ++y) {
            uint8_t* row = dst + static_cast<size_t>(y) * dstW * 2;
            for (int x = 0; x < dstW; x += 2) {
                uint8_t r0, g0, b0, r1, g1, b1;
                samplePixel(x, y, r0, g0, b0);
                samplePixel(x + 1, y, r1, g1, b1);
                uint8_t y0, u0, v0, y1, u1, v1;
                RgbToYuv601(r0, g0, b0, y0, u0, v0);
                RgbToYuv601(r1, g1, b1, y1, u1, v1);
                row[x * 2 + 0] = y0;
                row[x * 2 + 1] = static_cast<uint8_t>((static_cast<int>(u0) + static_cast<int>(u1)) >> 1);
                row[x * 2 + 2] = y1;
                row[x * 2 + 3] = static_cast<uint8_t>((static_cast<int>(v0) + static_cast<int>(v1)) >> 1);
            }
        }
    } else {
        for (int y = 0; y < dstH; ++y) {
            const int outRow = bottomUpRgb ? (dstH - 1 - y) : y;
            uint8_t* row = dst + static_cast<size_t>(outRow) * dstW * 3;
            for (int x = 0; x < dstW; ++x) {
                uint8_t r, g, b;
                samplePixel(x, y, r, g, b);
                row[x * 3 + 0] = b;
                row[x * 3 + 1] = g;
                row[x * 3 + 2] = r;
            }
        }
    }
}

class OrbisCamFilter;
class OrbisCamPin;

// ── IEnumMediaTypes ──────────────────────────────────────────────────────────

class OrbisEnumMediaTypes final : public IEnumMediaTypes {
public:
    explicit OrbisEnumMediaTypes(int startIndex = 0) : refCount_(1), index_(startIndex) {
        g_dllRefCount.fetch_add(1);
    }
    ~OrbisEnumMediaTypes() { g_dllRefCount.fetch_sub(1); }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumMediaTypes) {
            *ppv = static_cast<IEnumMediaTypes*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(refCount_.fetch_add(1) + 1); }
    ULONG STDMETHODCALLTYPE Release() override {
        const long r = refCount_.fetch_sub(1) - 1;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }

    HRESULT STDMETHODCALLTYPE Next(ULONG cMediaTypes, AM_MEDIA_TYPE** ppMediaTypes, ULONG* pcFetched) override {
        if (!ppMediaTypes) return E_POINTER;
        ULONG fetched = 0;
        while (fetched < cMediaTypes && index_ < kPresetCount) {
            auto* mt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
            if (!mt) break;
            if (FAILED(BuildVideoMediaType(kPresets[index_], mt))) {
                CoTaskMemFree(mt);
                break;
            }
            ppMediaTypes[fetched++] = mt;
            ++index_;
        }
        if (pcFetched) *pcFetched = fetched;
        return (fetched == cMediaTypes) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Skip(ULONG cMediaTypes) override {
        index_ += static_cast<int>(cMediaTypes);
        return (index_ <= kPresetCount) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Reset() override {
        index_ = 0;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Clone(IEnumMediaTypes** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new (std::nothrow) OrbisEnumMediaTypes(index_);
        return (*ppEnum) ? S_OK : E_OUTOFMEMORY;
    }

private:
    std::atomic<long> refCount_;
    int index_;
};

// ── IEnumPins ────────────────────────────────────────────────────────────────

class OrbisEnumPins final : public IEnumPins {
public:
    OrbisEnumPins(IPin* pin, int startIndex = 0) : refCount_(1), pin_(pin), index_(startIndex) {
        g_dllRefCount.fetch_add(1);
        if (pin_) pin_->AddRef();
    }
    ~OrbisEnumPins() {
        if (pin_) pin_->Release();
        g_dllRefCount.fetch_sub(1);
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumPins) {
            *ppv = static_cast<IEnumPins*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(refCount_.fetch_add(1) + 1); }
    ULONG STDMETHODCALLTYPE Release() override {
        const long r = refCount_.fetch_sub(1) - 1;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }

    HRESULT STDMETHODCALLTYPE Next(ULONG cPins, IPin** ppPins, ULONG* pcFetched) override {
        if (!ppPins) return E_POINTER;
        ULONG fetched = 0;
        if (cPins > 0 && index_ == 0 && pin_) {
            ppPins[0] = pin_;
            pin_->AddRef();
            fetched = 1;
            index_ = 1;
        }
        if (pcFetched) *pcFetched = fetched;
        return (fetched == cPins) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Skip(ULONG cPins) override {
        index_ += static_cast<int>(cPins);
        return (index_ <= 1) ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Reset() override {
        index_ = 0;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Clone(IEnumPins** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new (std::nothrow) OrbisEnumPins(pin_, index_);
        return (*ppEnum) ? S_OK : E_OUTOFMEMORY;
    }

private:
    std::atomic<long> refCount_;
    IPin* pin_;
    int index_;
};

// ── Output Pin (IPin + IAMStreamConfig + IKsPropertySet + IQualityControl) ──

class OrbisCamPin final : public IPin, public IAMStreamConfig, public IKsPropertySet, public IQualityControl {
public:
    explicit OrbisCamPin(OrbisCamFilter* filter);
    ~OrbisCamPin();

    // IUnknown (delegated to owning filter's lifetime or own refcount? DirectShow allows pin-level refcount holding filter ref)
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override;
    ULONG STDMETHODCALLTYPE AddRef() override;
    ULONG STDMETHODCALLTYPE Release() override;

    // IPin
    HRESULT STDMETHODCALLTYPE Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) override;
    HRESULT STDMETHODCALLTYPE ReceiveConnection(IPin*, const AM_MEDIA_TYPE*) override { return E_UNEXPECTED; }
    HRESULT STDMETHODCALLTYPE Disconnect() override;
    HRESULT STDMETHODCALLTYPE ConnectedTo(IPin** pPin) override;
    HRESULT STDMETHODCALLTYPE ConnectionMediaType(AM_MEDIA_TYPE* pmt) override;
    HRESULT STDMETHODCALLTYPE QueryPinInfo(PIN_INFO* pInfo) override;
    HRESULT STDMETHODCALLTYPE QueryDirection(PIN_DIRECTION* pPinDir) override;
    HRESULT STDMETHODCALLTYPE QueryId(LPWSTR* Id) override;
    HRESULT STDMETHODCALLTYPE QueryAccept(const AM_MEDIA_TYPE* pmt) override;
    HRESULT STDMETHODCALLTYPE EnumMediaTypes(IEnumMediaTypes** ppEnum) override;
    HRESULT STDMETHODCALLTYPE QueryInternalConnections(IPin**, ULONG*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE EndOfStream() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE BeginFlush() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE EndFlush() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE NewSegment(REFERENCE_TIME, REFERENCE_TIME, double) override { return S_OK; }

    // IAMStreamConfig
    HRESULT STDMETHODCALLTYPE SetFormat(AM_MEDIA_TYPE* pmt) override;
    HRESULT STDMETHODCALLTYPE GetFormat(AM_MEDIA_TYPE** ppmt) override;
    HRESULT STDMETHODCALLTYPE GetNumberOfCapabilities(int* piCount, int* piSize) override;
    HRESULT STDMETHODCALLTYPE GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) override;

    // IKsPropertySet
    HRESULT STDMETHODCALLTYPE Set(REFGUID, DWORD, LPVOID, DWORD, LPVOID, DWORD) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE Get(REFGUID guidPropSet, DWORD dwPropID, LPVOID, DWORD,
                                  LPVOID pPropData, DWORD cbPropData, DWORD* pcbReturned) override;
    HRESULT STDMETHODCALLTYPE QuerySupported(REFGUID guidPropSet, DWORD dwPropID, DWORD* pTypeSupport) override;

    // IQualityControl
    HRESULT STDMETHODCALLTYPE Notify(IBaseFilter*, Quality) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE SetSink(IQualityControl*) override { return S_OK; }

    // Lifecycle called by Filter
    HRESULT OnStartStreaming();
    void OnStopStreaming();
    HRESULT OnPauseStreaming();

private:
    void WorkerLoop();
    void CloseShm();
    bool TryOpenShm();

    OrbisCamFilter* filter_;
    std::mutex mu_;
    IPin* connectedPin_ = nullptr;
    IMemInputPin* memInputPin_ = nullptr;
    IMemAllocator* allocator_ = nullptr;

    AM_MEDIA_TYPE currentMt_{};
    bool hasCurrentMt_ = false;
    int negotiatedW_ = 1280;
    int negotiatedH_ = 720;
    bool negotiatedYuy2_ = true;
    bool negotiatedBottomUp_ = true;
    REFERENCE_TIME avgFrameDuration_ = 333333LL;

    HANDLE stopEvent_ = nullptr;
    std::thread worker_;
    std::atomic<bool> streaming_{false};

    HANDLE shmHandle_ = nullptr;
    const void* shmPtr_ = nullptr;
    std::vector<uint8_t> localCopyBuf_;
    std::vector<uint8_t> cachedOutBuf_;
    uint64_t cachedSeq_ = UINT64_MAX;
    bool cachedWasLive_ = false;
    int cachedOutW_ = 0;
    int cachedOutH_ = 0;
    bool cachedOutYuy2_ = true;
    bool cachedOutBottomUp_ = true;
};

// ── Filter (IBaseFilter + IAMFilterMiscFlags) ────────────────────────────────

class OrbisCamFilter final : public IBaseFilter, public IAMFilterMiscFlags {
public:
    OrbisCamFilter() : refCount_(1), state_(State_Stopped) {
        g_dllRefCount.fetch_add(1);
        pin_ = new OrbisCamPin(this);
    }
    ~OrbisCamFilter() {
        if (pin_) {
            pin_->OnStopStreaming();
            delete pin_;
            pin_ = nullptr;
        }
        if (clock_) {
            clock_->Release();
            clock_ = nullptr;
        }
        g_dllRefCount.fetch_sub(1);
    }

    // IUnknown
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IPersist || riid == IID_IMediaFilter || riid == IID_IBaseFilter) {
            *ppv = static_cast<IBaseFilter*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == IID_IAMFilterMiscFlags) {
            *ppv = static_cast<IAMFilterMiscFlags*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(refCount_.fetch_add(1) + 1); }
    ULONG STDMETHODCALLTYPE Release() override {
        const long r = refCount_.fetch_sub(1) - 1;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }

    // IPersist
    HRESULT STDMETHODCALLTYPE GetClassID(CLSID* pClassID) override {
        if (!pClassID) return E_POINTER;
        *pClassID = CLSID_OrbisVirtualCamera;
        return S_OK;
    }

    // IMediaFilter
    HRESULT STDMETHODCALLTYPE Stop() override {
        {
            std::lock_guard<std::mutex> lk(mu_);
            state_ = State_Stopped;
        }
        if (pin_) pin_->OnStopStreaming();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Pause() override {
        FILTER_STATE prev;
        {
            std::lock_guard<std::mutex> lk(mu_);
            prev = state_;
            state_ = State_Paused;
        }
        if (prev == State_Stopped && pin_) {
            return pin_->OnPauseStreaming();
        }
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Run(REFERENCE_TIME tStart) override {
        {
            std::lock_guard<std::mutex> lk(mu_);
            startTime_ = tStart;
            state_ = State_Running;
        }
        if (pin_) return pin_->OnStartStreaming();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetState(DWORD, FILTER_STATE* State) override {
        if (!State) return E_POINTER;
        std::lock_guard<std::mutex> lk(mu_);
        *State = state_;
        // Live push source returns VFW_S_CANT_CUE when paused so downstream graph doesn't stall waiting for preroll.
        return (state_ == State_Paused) ? VFW_S_CANT_CUE : S_OK;
    }
    HRESULT STDMETHODCALLTYPE SetSyncSource(IReferenceClock* pClock) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (clock_) clock_->Release();
        clock_ = pClock;
        if (clock_) clock_->AddRef();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetSyncSource(IReferenceClock** pClock) override {
        if (!pClock) return E_POINTER;
        std::lock_guard<std::mutex> lk(mu_);
        *pClock = clock_;
        if (clock_) clock_->AddRef();
        return S_OK;
    }

    // IBaseFilter
    HRESULT STDMETHODCALLTYPE EnumPins(IEnumPins** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new (std::nothrow) OrbisEnumPins(pin_, 0);
        return (*ppEnum) ? S_OK : E_OUTOFMEMORY;
    }
    HRESULT STDMETHODCALLTYPE FindPin(LPCWSTR Id, IPin** ppPin) override {
        if (!ppPin) return E_POINTER;
        if (Id && wcscmp(Id, kPinId) == 0 && pin_) {
            *ppPin = pin_;
            pin_->AddRef();
            return S_OK;
        }
        *ppPin = nullptr;
        return VFW_E_NOT_FOUND;
    }
    HRESULT STDMETHODCALLTYPE QueryFilterInfo(FILTER_INFO* pInfo) override {
        if (!pInfo) return E_POINTER;
        std::lock_guard<std::mutex> lk(mu_);
        wcsncpy_s(pInfo->achName, name_.c_str(), _TRUNCATE);
        pInfo->pGraph = graph_;
        if (graph_) graph_->AddRef();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE JoinFilterGraph(IFilterGraph* pGraph, LPCWSTR pName) override {
        std::lock_guard<std::mutex> lk(mu_);
        graph_ = pGraph; // Weak reference per DirectShow spec (do NOT AddRef)
        name_ = pName ? pName : kFilterFriendlyName;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE QueryVendorInfo(LPWSTR* pVendorInfo) override {
        if (!pVendorInfo) return E_POINTER;
        *pVendorInfo = nullptr;
        return E_NOTIMPL;
    }

    // IAMFilterMiscFlags
    ULONG STDMETHODCALLTYPE GetMiscFlags() override {
        return AM_FILTER_MISC_FLAGS_IS_SOURCE;
    }

    FILTER_STATE CurrentState() {
        std::lock_guard<std::mutex> lk(mu_);
        return state_;
    }

private:
    std::atomic<long> refCount_;
    std::mutex mu_;
    FILTER_STATE state_;
    REFERENCE_TIME startTime_ = 0;
    IReferenceClock* clock_ = nullptr;
    IFilterGraph* graph_ = nullptr;
    std::wstring name_ = kFilterFriendlyName;
    OrbisCamPin* pin_ = nullptr;
};

// ── OrbisCamPin Implementation ───────────────────────────────────────────────

OrbisCamPin::OrbisCamPin(OrbisCamFilter* filter) : filter_(filter) {
    stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (SUCCEEDED(BuildVideoMediaType(kPresets[0], &currentMt_))) {
        hasCurrentMt_ = true;
    }
}

OrbisCamPin::~OrbisCamPin() {
    OnStopStreaming();
    Disconnect();
    if (hasCurrentMt_) {
        FreeMediaTypeLocal(currentMt_);
        hasCurrentMt_ = false;
    }
    CloseShm();
    if (stopEvent_) {
        CloseHandle(stopEvent_);
        stopEvent_ = nullptr;
    }
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::QueryInterface(REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IPin) {
        *ppv = static_cast<IPin*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IAMStreamConfig) {
        *ppv = static_cast<IAMStreamConfig*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IKsPropertySet) {
        *ppv = static_cast<IKsPropertySet*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IQualityControl) {
        *ppv = static_cast<IQualityControl*>(this);
        AddRef();
        return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
}

ULONG STDMETHODCALLTYPE OrbisCamPin::AddRef() { return filter_->AddRef(); }
ULONG STDMETHODCALLTYPE OrbisCamPin::Release() { return filter_->Release(); }

HRESULT STDMETHODCALLTYPE OrbisCamPin::Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) {
    if (!pReceivePin) return E_POINTER;
    std::lock_guard<std::mutex> lk(mu_);
    if (connectedPin_) return VFW_E_ALREADY_CONNECTED;

    auto tryConnectMt = [&](const AM_MEDIA_TYPE& candidate) -> HRESULT {
        int w = 0, h = 0;
        bool isYuy2 = true, bottomUp = true;
        REFERENCE_TIME avgTime = 333333LL;
        if (!ValidateVideoMediaType(&candidate, &w, &h, &isYuy2, &bottomUp, &avgTime)) {
            return VFW_E_TYPE_NOT_ACCEPTED;
        }
        HRESULT hr = pReceivePin->ReceiveConnection(this, &candidate);
        if (FAILED(hr)) return hr;

        IMemInputPin* mip = nullptr;
        hr = pReceivePin->QueryInterface(IID_IMemInputPin, reinterpret_cast<void**>(&mip));
        if (FAILED(hr) || !mip) {
            pReceivePin->Disconnect();
            return VFW_E_NO_TRANSPORT;
        }

        IMemAllocator* alloc = nullptr;
        if (FAILED(mip->GetAllocator(&alloc)) || !alloc) {
            hr = CoCreateInstance(CLSID_MemoryAllocator, nullptr, CLSCTX_INPROC_SERVER,
                                  IID_IMemAllocator, reinterpret_cast<void**>(&alloc));
            if (FAILED(hr) || !alloc) {
                mip->Release();
                pReceivePin->Disconnect();
                return E_OUTOFMEMORY;
            }
        }

        ALLOCATOR_PROPERTIES req{};
        req.cBuffers = 2;
        req.cbBuffer = static_cast<long>(w * h * (isYuy2 ? 2 : 3));
        req.cbAlign = 1;
        req.cbPrefix = 0;
        ALLOCATOR_PROPERTIES actual{};
        hr = alloc->SetProperties(&req, &actual);
        if (SUCCEEDED(hr)) {
            hr = mip->NotifyAllocator(alloc, FALSE);
        }
        if (FAILED(hr)) {
            alloc->Release();
            mip->Release();
            pReceivePin->Disconnect();
            return hr;
        }

        if (hasCurrentMt_) FreeMediaTypeLocal(currentMt_);
        CopyMediaTypeLocal(&currentMt_, &candidate);
        hasCurrentMt_ = true;
        negotiatedW_ = w;
        negotiatedH_ = h;
        negotiatedYuy2_ = isYuy2;
        negotiatedBottomUp_ = bottomUp;
        avgFrameDuration_ = avgTime;

        connectedPin_ = pReceivePin;
        connectedPin_->AddRef();
        memInputPin_ = mip;
        allocator_ = alloc;
        return S_OK;
    };

    if (pmt && pmt->majortype != GUID_NULL) {
        return tryConnectMt(*pmt);
    }

    if (hasCurrentMt_) {
        if (SUCCEEDED(tryConnectMt(currentMt_))) return S_OK;
    }

    for (int i = 0; i < kPresetCount; ++i) {
        AM_MEDIA_TYPE cand{};
        if (SUCCEEDED(BuildVideoMediaType(kPresets[i], &cand))) {
            HRESULT hr = tryConnectMt(cand);
            FreeMediaTypeLocal(cand);
            if (SUCCEEDED(hr)) return S_OK;
        }
    }
    return VFW_E_NO_ACCEPTABLE_TYPES;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::Disconnect() {
    OnStopStreaming();
    std::lock_guard<std::mutex> lk(mu_);
    if (allocator_) {
        allocator_->Decommit();
        allocator_->Release();
        allocator_ = nullptr;
    }
    if (memInputPin_) {
        memInputPin_->Release();
        memInputPin_ = nullptr;
    }
    if (connectedPin_) {
        connectedPin_->Release();
        connectedPin_ = nullptr;
        return S_OK;
    }
    return S_FALSE;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::ConnectedTo(IPin** pPin) {
    if (!pPin) return E_POINTER;
    std::lock_guard<std::mutex> lk(mu_);
    *pPin = connectedPin_;
    if (connectedPin_) {
        connectedPin_->AddRef();
        return S_OK;
    }
    return VFW_E_NOT_CONNECTED;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::ConnectionMediaType(AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    std::lock_guard<std::mutex> lk(mu_);
    if (!connectedPin_ || !hasCurrentMt_) return VFW_E_NOT_CONNECTED;
    return CopyMediaTypeLocal(pmt, &currentMt_);
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::QueryPinInfo(PIN_INFO* pInfo) {
    if (!pInfo) return E_POINTER;
    pInfo->pFilter = filter_;
    if (filter_) filter_->AddRef();
    pInfo->dir = PINDIR_OUTPUT;
    wcsncpy_s(pInfo->achName, kPinName, _TRUNCATE);
    return S_OK;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::QueryDirection(PIN_DIRECTION* pPinDir) {
    if (!pPinDir) return E_POINTER;
    *pPinDir = PINDIR_OUTPUT;
    return S_OK;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::QueryId(LPWSTR* Id) {
    if (!Id) return E_POINTER;
    const size_t bytes = (wcslen(kPinId) + 1) * sizeof(wchar_t);
    *Id = static_cast<LPWSTR>(CoTaskMemAlloc(bytes));
    if (!*Id) return E_OUTOFMEMORY;
    std::memcpy(*Id, kPinId, bytes);
    return S_OK;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::QueryAccept(const AM_MEDIA_TYPE* pmt) {
    return ValidateVideoMediaType(pmt) ? S_OK : S_FALSE;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::EnumMediaTypes(IEnumMediaTypes** ppEnum) {
    if (!ppEnum) return E_POINTER;
    *ppEnum = new (std::nothrow) OrbisEnumMediaTypes(0);
    return (*ppEnum) ? S_OK : E_OUTOFMEMORY;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::SetFormat(AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    int w = 0, h = 0;
    bool isYuy2 = true, bottomUp = true;
    REFERENCE_TIME avgTime = 333333LL;
    if (!ValidateVideoMediaType(pmt, &w, &h, &isYuy2, &bottomUp, &avgTime)) {
        return VFW_E_INVALIDMEDIATYPE;
    }
    std::lock_guard<std::mutex> lk(mu_);
    if (connectedPin_) return VFW_E_ALREADY_CONNECTED;
    if (hasCurrentMt_) FreeMediaTypeLocal(currentMt_);
    HRESULT hr = CopyMediaTypeLocal(&currentMt_, pmt);
    if (SUCCEEDED(hr)) {
        hasCurrentMt_ = true;
        negotiatedW_ = w;
        negotiatedH_ = h;
        negotiatedYuy2_ = isYuy2;
        negotiatedBottomUp_ = bottomUp;
        avgFrameDuration_ = avgTime;
    }
    return hr;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::GetFormat(AM_MEDIA_TYPE** ppmt) {
    if (!ppmt) return E_POINTER;
    std::lock_guard<std::mutex> lk(mu_);
    auto* mt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
    if (!mt) return E_OUTOFMEMORY;
    HRESULT hr = hasCurrentMt_ ? CopyMediaTypeLocal(mt, &currentMt_) : BuildVideoMediaType(kPresets[0], mt);
    if (FAILED(hr)) {
        CoTaskMemFree(mt);
        return hr;
    }
    *ppmt = mt;
    return S_OK;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::GetNumberOfCapabilities(int* piCount, int* piSize) {
    if (!piCount || !piSize) return E_POINTER;
    *piCount = kPresetCount;
    *piSize = sizeof(VIDEO_STREAM_CONFIG_CAPS);
    return S_OK;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) {
    if (!ppmt || !pSCC) return E_POINTER;
    if (iIndex < 0 || iIndex >= kPresetCount) return S_FALSE;

    const auto& p = kPresets[iIndex];
    auto* mt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
    if (!mt) return E_OUTOFMEMORY;
    HRESULT hr = BuildVideoMediaType(p, mt);
    if (FAILED(hr)) {
        CoTaskMemFree(mt);
        return hr;
    }
    *ppmt = mt;

    auto* caps = reinterpret_cast<VIDEO_STREAM_CONFIG_CAPS*>(pSCC);
    std::memset(caps, 0, sizeof(VIDEO_STREAM_CONFIG_CAPS));
    caps->guid = FORMAT_VideoInfo;
    caps->VideoStandard = AnalogVideo_None;
    caps->InputSize = {p.width, p.height};
    caps->MinCroppingSize = {p.width, p.height};
    caps->MaxCroppingSize = {p.width, p.height};
    caps->CropGranularityX = 1;
    caps->CropGranularityY = 1;
    caps->CropAlignX = 0;
    caps->CropAlignY = 0;
    caps->MinOutputSize = {p.width, p.height};
    caps->MaxOutputSize = {p.width, p.height};
    caps->OutputGranularityX = 1;
    caps->OutputGranularityY = 1;
    caps->StretchTapsX = 0;
    caps->StretchTapsY = 0;
    caps->ShrinkTapsX = 0;
    caps->ShrinkTapsY = 0;
    caps->MinFrameInterval = 333333LL;  // 30 fps
    caps->MaxFrameInterval = 1000000LL; // 10 fps
    caps->MinBitsPerSecond = static_cast<LONG>(p.width * p.height * (p.isYuy2 ? 16 : 24) * 10);
    caps->MaxBitsPerSecond = static_cast<LONG>(p.width * p.height * (p.isYuy2 ? 16 : 24) * 30);
    return S_OK;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::Get(REFGUID guidPropSet, DWORD dwPropID, LPVOID, DWORD,
                                           LPVOID pPropData, DWORD cbPropData, DWORD* pcbReturned) {
    if (guidPropSet != AMPROPSETID_Pin) return E_PROP_SET_UNSUPPORTED;
    if (dwPropID != AMPROPERTY_PIN_CATEGORY) return E_PROP_ID_UNSUPPORTED;
    if (!pPropData && !pcbReturned) return E_POINTER;
    if (pcbReturned) *pcbReturned = sizeof(GUID);
    if (!pPropData) return S_OK;
    if (cbPropData < sizeof(GUID)) return E_UNEXPECTED;
    *reinterpret_cast<GUID*>(pPropData) = PIN_CATEGORY_CAPTURE;
    return S_OK;
}

HRESULT STDMETHODCALLTYPE OrbisCamPin::QuerySupported(REFGUID guidPropSet, DWORD dwPropID, DWORD* pTypeSupport) {
    if (guidPropSet != AMPROPSETID_Pin) return E_PROP_SET_UNSUPPORTED;
    if (dwPropID != AMPROPERTY_PIN_CATEGORY) return E_PROP_ID_UNSUPPORTED;
    if (pTypeSupport) *pTypeSupport = KSPROPERTY_SUPPORT_GET;
    return S_OK;
}

HRESULT OrbisCamPin::OnPauseStreaming() {
    std::lock_guard<std::mutex> lk(mu_);
    if (!connectedPin_ || !allocator_) return S_OK;
    return allocator_->Commit();
}

HRESULT OrbisCamPin::OnStartStreaming() {
    std::lock_guard<std::mutex> lk(mu_);
    if (!connectedPin_ || !memInputPin_ || !allocator_) return S_OK;
    if (streaming_.load()) return S_OK;

    HRESULT hr = allocator_->Commit();
    if (FAILED(hr)) return hr;

    ResetEvent(stopEvent_);
    streaming_.store(true);
    worker_ = std::thread(&OrbisCamPin::WorkerLoop, this);
    return S_OK;
}

void OrbisCamPin::OnStopStreaming() {
    if (stopEvent_) SetEvent(stopEvent_);
    streaming_.store(false);
    {
        std::lock_guard<std::mutex> lk(mu_);
        if (allocator_) allocator_->Decommit();
    }
    if (worker_.joinable()) {
        worker_.join();
    }
    CloseShm();
}

void OrbisCamPin::CloseShm() {
    if (shmPtr_) {
        UnmapViewOfFile(shmPtr_);
        shmPtr_ = nullptr;
    }
    if (shmHandle_) {
        CloseHandle(shmHandle_);
        shmHandle_ = nullptr;
    }
}

bool OrbisCamPin::TryOpenShm() {
    if (shmPtr_) return true;
    shmHandle_ = OpenFileMappingW(FILE_MAP_READ, FALSE, kShmName);
    if (!shmHandle_) return false;
    shmPtr_ = MapViewOfFile(shmHandle_, FILE_MAP_READ, 0, 0, kCamTotalBytes);
    if (!shmPtr_) {
        CloseHandle(shmHandle_);
        shmHandle_ = nullptr;
        return false;
    }
    return true;
}

void OrbisCamPin::WorkerLoop() {
    LARGE_INTEGER freq{};
    QueryPerformanceFrequency(&freq);
    LARGE_INTEGER nextTick{};
    QueryPerformanceCounter(&nextTick);

    uint64_t frameIndex = 0;
    ULONGLONG lastShmRetryMs = 0;

    while (streaming_.load()) {
        IMemAllocator* alloc = nullptr;
        IMemInputPin* mip = nullptr;
        int dstW = 1280, dstH = 720;
        bool isYuy2 = true, bottomUp = true;
        REFERENCE_TIME frameDur = 333333LL;
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (!allocator_ || !memInputPin_) break;
            alloc = allocator_;
            alloc->AddRef();
            mip = memInputPin_;
            mip->AddRef();
            dstW = negotiatedW_;
            dstH = negotiatedH_;
            isYuy2 = negotiatedYuy2_;
            bottomUp = negotiatedBottomUp_;
            frameDur = avgFrameDuration_;
        }

        IMediaSample* sample = nullptr;
        HRESULT hr = alloc->GetBuffer(&sample, nullptr, nullptr, 0);
        if (FAILED(hr) || !sample) {
            alloc->Release();
            mip->Release();
            if (!streaming_.load()) break;
            WaitForSingleObject(stopEvent_, 10);
            continue;
        }

        BYTE* dstBuf = nullptr;
        const long outBytes = dstW * dstH * (isYuy2 ? 2 : 3);
        if (SUCCEEDED(sample->GetPointer(&dstBuf)) && dstBuf && sample->GetSize() >= outBytes) {
            const ULONGLONG nowMs = GetTickCount64();
            if (!shmPtr_ && (nowMs - lastShmRetryMs) >= 500) {
                lastShmRetryMs = nowMs;
                TryOpenShm();
            }

            bool hasLive = false;
            int srcW = 0, srcH = 0, srcStride = 0;
            uint64_t liveSeq = 0;
            if (shmPtr_) {
                OrbisCamShmHeaderWin hdr{};
                std::memcpy(&hdr, shmPtr_, sizeof(hdr));
                if (hdr.magic == kCamShmMagic &&
                    hdr.version == kCamShmVersion &&
                    hdr.active == 1u &&
                    hdr.width > 0 && hdr.width <= kCamMaxWidth &&
                    hdr.height > 0 && hdr.height <= kCamMaxHeight &&
                    hdr.strideBytes >= hdr.width * 4u &&
                    hdr.activeSlot <= 1u &&
                    (nowMs >= hdr.lastWriteMs ? (nowMs - hdr.lastWriteMs) < 3500 : true)) {
                    liveSeq = hdr.seq;
                    hasLive = true;
                    const bool needReconvert = (cachedOutBuf_.size() != static_cast<size_t>(outBytes)) ||
                                               !cachedWasLive_ ||
                                               (cachedSeq_ != liveSeq) ||
                                               (cachedOutW_ != dstW) || (cachedOutH_ != dstH) ||
                                               (cachedOutYuy2_ != isYuy2) || (cachedOutBottomUp_ != bottomUp);
                    if (needReconvert) {
                        const size_t copyBytes = static_cast<size_t>(hdr.strideBytes) * hdr.height;
                        if (copyBytes <= kCamSlotBytes) {
                            localCopyBuf_.resize(copyBytes);
                            const auto* slotPtr = static_cast<const uint8_t*>(shmPtr_) +
                                                  kCamHeaderBytes +
                                                  static_cast<size_t>(hdr.activeSlot) * kCamSlotBytes;
                            std::memcpy(localCopyBuf_.data(), slotPtr, copyBytes);
                            srcW = static_cast<int>(hdr.width);
                            srcH = static_cast<int>(hdr.height);
                            srcStride = static_cast<int>(hdr.strideBytes);
                            cachedOutBuf_.resize(static_cast<size_t>(outBytes));
                            const int rotDeg = static_cast<int>(hdr.reserved0);
                            RenderFrameToOutput(localCopyBuf_.data(), srcW, srcH, srcStride, rotDeg, true,
                                                cachedOutBuf_.data(), dstW, dstH, isYuy2, bottomUp);
                            cachedSeq_ = liveSeq;
                            cachedWasLive_ = true;
                            cachedOutW_ = dstW;
                            cachedOutH_ = dstH;
                            cachedOutYuy2_ = isYuy2;
                            cachedOutBottomUp_ = bottomUp;
                        }
                    }
                }
            }

            if (!hasLive) {
                const bool needStandby = (cachedOutBuf_.size() != static_cast<size_t>(outBytes)) ||
                                         cachedWasLive_ ||
                                         (cachedOutW_ != dstW) || (cachedOutH_ != dstH) ||
                                         (cachedOutYuy2_ != isYuy2) || (cachedOutBottomUp_ != bottomUp);
                if (needStandby) {
                    cachedOutBuf_.resize(static_cast<size_t>(outBytes));
                    RenderFrameToOutput(nullptr, 0, 0, 0, 0, false,
                                        cachedOutBuf_.data(), dstW, dstH, isYuy2, bottomUp);
                    cachedSeq_ = UINT64_MAX;
                    cachedWasLive_ = false;
                    cachedOutW_ = dstW;
                    cachedOutH_ = dstH;
                    cachedOutYuy2_ = isYuy2;
                    cachedOutBottomUp_ = bottomUp;
                }
            }

            std::memcpy(dstBuf, cachedOutBuf_.data(), static_cast<size_t>(outBytes));

            REFERENCE_TIME rtStart = static_cast<REFERENCE_TIME>(frameIndex) * frameDur;
            REFERENCE_TIME rtEnd = rtStart + frameDur;
            sample->SetTime(&rtStart, &rtEnd);
            sample->SetSyncPoint(TRUE);
            sample->SetActualDataLength(outBytes);
            ++frameIndex;

            if (streaming_.load()) {
                mip->Receive(sample);
            }
        }

        sample->Release();
        alloc->Release();
        mip->Release();

        // Pace to target frame duration (~30fps)
        const LONGLONG ticksPerFrame = (freq.QuadPart * frameDur) / 10000000LL;
        nextTick.QuadPart += ticksPerFrame;
        LARGE_INTEGER nowTick{};
        QueryPerformanceCounter(&nowTick);
        if (nextTick.QuadPart > nowTick.QuadPart) {
            const DWORD waitMs = static_cast<DWORD>(((nextTick.QuadPart - nowTick.QuadPart) * 1000LL) / freq.QuadPart);
            if (waitMs > 0) {
                if (WaitForSingleObject(stopEvent_, std::min<DWORD>(waitMs, 50)) == WAIT_OBJECT_0) {
                    break;
                }
            }
        } else if (nowTick.QuadPart - nextTick.QuadPart > ticksPerFrame * 4) {
            nextTick = nowTick;
        }
    }
}

// ── IClassFactory ────────────────────────────────────────────────────────────

class OrbisCamClassFactory final : public IClassFactory {
public:
    OrbisCamClassFactory() : refCount_(1) { g_dllRefCount.fetch_add(1); }
    ~OrbisCamClassFactory() { g_dllRefCount.fetch_sub(1); }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IClassFactory) {
            *ppv = static_cast<IClassFactory*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(refCount_.fetch_add(1) + 1); }
    ULONG STDMETHODCALLTYPE Release() override {
        const long r = refCount_.fetch_sub(1) - 1;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }

    HRESULT STDMETHODCALLTYPE CreateInstance(IUnknown* pUnkOuter, REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        *ppv = nullptr;
        if (pUnkOuter) return CLASS_E_NOAGGREGATION;
        auto* filter = new (std::nothrow) OrbisCamFilter();
        if (!filter) return E_OUTOFMEMORY;
        HRESULT hr = filter->QueryInterface(riid, ppv);
        filter->Release();
        return hr;
    }
    HRESULT STDMETHODCALLTYPE LockServer(BOOL fLock) override {
        if (fLock) g_dllRefCount.fetch_add(1);
        else g_dllRefCount.fetch_sub(1);
        return S_OK;
    }

private:
    std::atomic<long> refCount_;
};

static constexpr const wchar_t* kVideoInputCategoryInstanceRelKey =
    L"CLSID\\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\\Instance\\Orbis Camera";

HRESULT SetRegKeyString(HKEY root, const std::wstring& subKey, const wchar_t* valueName, const std::wstring& data) {
    HKEY key = nullptr;
    LONG rc = RegCreateKeyExW(root, subKey.c_str(), 0, nullptr, REG_OPTION_NON_VOLATILE,
                              KEY_WRITE | KEY_WOW64_64KEY, nullptr, &key, nullptr);
    if (rc != ERROR_SUCCESS) return HRESULT_FROM_WIN32(rc);
    rc = RegSetValueExW(key, valueName, 0, REG_SZ,
                        reinterpret_cast<const BYTE*>(data.c_str()),
                        static_cast<DWORD>((data.size() + 1) * sizeof(wchar_t)));
    RegCloseKey(key);
    return HRESULT_FROM_WIN32(rc);
}

std::wstring CanonicalizeDllPath(const std::wstring& raw) {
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

bool DllFileExists(const std::wstring& path) {
    if (path.empty()) return false;
    const DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

std::wstring ResolveSelfDllPath() {
    wchar_t rawDllPath[4096] = {};
    const DWORD rawLen = GetModuleFileNameW(g_hModule, rawDllPath, 4096);
    if (rawLen == 0 || rawLen >= 4096) return L"";
    return CanonicalizeDllPath(std::wstring(rawDllPath, rawLen));
}

bool SubKeyExistsInClasses(HKEY classesKey, const wchar_t* relSubKey) {
    HKEY sub = nullptr;
    if (RegOpenKeyExW(classesKey, relSubKey, 0, KEY_READ | KEY_WOW64_64KEY, &sub) == ERROR_SUCCESS && sub) {
        RegCloseKey(sub);
        return true;
    }
    return false;
}

std::wstring QueryInprocPathInClasses(HKEY classesKey, const std::wstring& clsidRelKey) {
    const std::wstring inprocRel = clsidRelKey + L"\\InprocServer32";
    HKEY key = nullptr;
    if (RegOpenKeyExW(classesKey, inprocRel.c_str(), 0, KEY_READ | KEY_WOW64_64KEY, &key) != ERROR_SUCCESS || !key) {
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
            out = CanonicalizeDllPath(std::wstring(buf.data()));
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

ClassesHiveOwnership InspectClassesHiveOwnership(
    HKEY classesKey,
    const std::wstring& clsidRelKey,
    const std::wstring& selfDllPath) {
    const bool hasClsid = SubKeyExistsInClasses(classesKey, clsidRelKey.c_str());
    const bool hasCategory = SubKeyExistsInClasses(classesKey, kVideoInputCategoryInstanceRelKey);
    if (!hasClsid && !hasCategory) {
        return ClassesHiveOwnership::NotPresent;
    }
    const std::wstring regPath = QueryInprocPathInClasses(classesKey, clsidRelKey);
    if (regPath.empty()) {
        return ClassesHiveOwnership::IncompleteWithoutPath;
    }
    if (!selfDllPath.empty() && _wcsicmp(regPath.c_str(), selfDllPath.c_str()) == 0) {
        return ClassesHiveOwnership::OwnedBySelf;
    }
    if (hasClsid && hasCategory && DllFileExists(regPath)) {
        return ClassesHiveOwnership::ValidOtherLiveInstall;
    }
    return ClassesHiveOwnership::BrokenOrOfflineOtherPath;
}

bool ShouldUninstallRemoveHive(ClassesHiveOwnership ownership) {
    // Positive path ownership: an uninstaller for directory B may only remove registrations
    // positively pointing to B (or half-written entries with no path), never an explicit path
    // belonging to another directory A (even if A resides on a temporarily offline volume).
    return ownership == ClassesHiveOwnership::OwnedBySelf ||
           ownership == ClassesHiveOwnership::IncompleteWithoutPath;
}

bool ShouldPromotionPurgeUserShadow(ClassesHiveOwnership ownership) {
    // Machine-level HKLM promotion of B purges B's own redundant HKCU fallback shadow and
    // any incomplete/broken/missing shadows, while preserving complete live /CURRENTUSER installs at other paths.
    return ownership == ClassesHiveOwnership::OwnedBySelf ||
           ownership == ClassesHiveOwnership::IncompleteWithoutPath ||
           ownership == ClassesHiveOwnership::BrokenOrOfflineOtherPath;
}

HRESULT RegisterInClassesHive(
    HKEY classesKey,
    IFilterMapper2* fm2,
    const REGFILTER2& rf2,
    const std::wstring& clsidRelKey,
    const std::wstring& dllPath) {
    HRESULT hr = SetRegKeyString(classesKey, clsidRelKey, nullptr, kFilterFriendlyName);
    if (SUCCEEDED(hr)) {
        hr = SetRegKeyString(classesKey, clsidRelKey + L"\\InprocServer32", nullptr, dllPath);
    }
    if (SUCCEEDED(hr)) {
        hr = SetRegKeyString(classesKey, clsidRelKey + L"\\InprocServer32", L"ThreadingModel", L"Both");
    }
    if (FAILED(hr)) return hr;

    const LONG ovRc = RegOverridePredefKey(HKEY_CLASSES_ROOT, classesKey);
    if (ovRc != ERROR_SUCCESS) {
        return HRESULT_FROM_WIN32(ovRc);
    }
    fm2->UnregisterFilter(&CLSID_VideoInputDeviceCategory, kFilterFriendlyName, CLSID_OrbisVirtualCamera);
    hr = fm2->RegisterFilter(
        CLSID_OrbisVirtualCamera,
        kFilterFriendlyName,
        nullptr,
        &CLSID_VideoInputDeviceCategory,
        kFilterFriendlyName,
        &rf2);
    RegOverridePredefKey(HKEY_CLASSES_ROOT, nullptr);
    return hr;
}

HRESULT PurgeFromClassesHive(HKEY classesKey, IFilterMapper2* fm2, const std::wstring& clsidRelKey) {
    if (fm2) {
        if (RegOverridePredefKey(HKEY_CLASSES_ROOT, classesKey) == ERROR_SUCCESS) {
            fm2->UnregisterFilter(&CLSID_VideoInputDeviceCategory, kFilterFriendlyName, CLSID_OrbisVirtualCamera);
            RegOverridePredefKey(HKEY_CLASSES_ROOT, nullptr);
        }
    }
    const LONG catRc = RegDeleteTreeW(classesKey, kVideoInputCategoryInstanceRelKey);
    const LONG clsRc = RegDeleteTreeW(classesKey, clsidRelKey.c_str());
    if (catRc != ERROR_SUCCESS && catRc != ERROR_FILE_NOT_FOUND && catRc != ERROR_PATH_NOT_FOUND) {
        return HRESULT_FROM_WIN32(catRc);
    }
    if (clsRc != ERROR_SUCCESS && clsRc != ERROR_FILE_NOT_FOUND && clsRc != ERROR_PATH_NOT_FOUND) {
        return HRESULT_FROM_WIN32(clsRc);
    }
    return S_OK;
}

void PurgeLoadedUserClassesHives(
    IFilterMapper2* fm2,
    const std::wstring& clsidRelKey,
    bool forUninstall,
    const std::wstring& selfDllPath) {
    auto maybePurgeSubKey = [&](HKEY root, const wchar_t* subKeyPath) {
        HKEY readKey = nullptr;
        if (RegOpenKeyExW(root, subKeyPath, 0, KEY_READ | KEY_WOW64_64KEY, &readKey) != ERROR_SUCCESS || !readKey) {
            return;
        }
        const auto ownership = InspectClassesHiveOwnership(readKey, clsidRelKey, selfDllPath);
        RegCloseKey(readKey);
        const bool shouldPurge = forUninstall
            ? ShouldUninstallRemoveHive(ownership)
            : ShouldPromotionPurgeUserShadow(ownership);
        if (!shouldPurge) return;

        HKEY writeKey = nullptr;
        if (RegOpenKeyExW(root, subKeyPath, 0, KEY_ALL_ACCESS | KEY_WOW64_64KEY, &writeKey) == ERROR_SUCCESS && writeKey) {
            PurgeFromClassesHive(writeKey, fm2, clsidRelKey);
            RegCloseKey(writeKey);
        }
    };

    maybePurgeSubKey(HKEY_CURRENT_USER, L"Software\\Classes");

    for (DWORD idx = 0;; ++idx) {
        wchar_t nameBuf[256] = {};
        DWORD nameLen = 256;
        const LONG enumRc = RegEnumKeyExW(HKEY_USERS, idx, nameBuf, &nameLen, nullptr, nullptr, nullptr, nullptr);
        if (enumRc == ERROR_NO_MORE_ITEMS) break;
        if (enumRc != ERROR_SUCCESS || nameLen < 9) continue;
        const std::wstring subName(nameBuf, nameLen);
        static constexpr const wchar_t* kClassesSuffix = L"_Classes";
        const size_t suffixLen = 8;
        if (subName.size() > suffixLen &&
            _wcsicmp(subName.c_str() + (subName.size() - suffixLen), kClassesSuffix) == 0) {
            maybePurgeSubKey(HKEY_USERS, subName.c_str());
        }
    }
}

} // namespace

// ── DLL Exports ──────────────────────────────────────────────────────────────

BOOL WINAPI DllMain(HINSTANCE hinstDLL, DWORD fdwReason, LPVOID) {
    if (fdwReason == DLL_PROCESS_ATTACH) {
        g_hModule = hinstDLL;
        DisableThreadLibraryCalls(hinstDLL);
    }
    return TRUE;
}

STDAPI DllCanUnloadNow() {
    return (g_dllRefCount.load() == 0) ? S_OK : S_FALSE;
}

STDAPI DllGetClassObject(REFCLSID rclsid, REFIID riid, LPVOID* ppv) {
    if (!ppv) return E_POINTER;
    *ppv = nullptr;
    if (rclsid != CLSID_OrbisVirtualCamera) return CLASS_E_CLASSNOTAVAILABLE;
    auto* factory = new (std::nothrow) OrbisCamClassFactory();
    if (!factory) return E_OUTOFMEMORY;
    HRESULT hr = factory->QueryInterface(riid, ppv);
    factory->Release();
    return hr;
}

STDAPI DllRegisterServer() {
    const std::wstring dllPath = ResolveSelfDllPath();
    if (dllPath.empty()) {
        return HRESULT_FROM_WIN32(GetLastError() ? GetLastError() : ERROR_FILENAME_EXCED_RANGE);
    }

    const std::wstring clsidRelKey = std::wstring(L"CLSID\\") + kFilterClsidStr;

    static const REGPINTYPES kPinTypes[] = {
        {&MEDIATYPE_Video, &MEDIASUBTYPE_YUY2},
        {&MEDIATYPE_Video, &MEDIASUBTYPE_RGB24},
    };
    REGFILTERPINS2 pinReg{};
    pinReg.dwFlags = REG_PINFLAG_B_OUTPUT;
    pinReg.cInstances = 1;
    pinReg.nMediaTypes = 2;
    pinReg.lpMediaType = kPinTypes;
    pinReg.nMediums = 0;
    pinReg.lpMedium = nullptr;
    pinReg.clsPinCategory = &PIN_CATEGORY_CAPTURE;

    REGFILTER2 rf2{};
    rf2.dwVersion = 2;
    rf2.dwMerit = MERIT_DO_NOT_USE;
    rf2.cPins2 = 1;
    rf2.rgPins2 = &pinReg;

    const bool comInited = SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));
    IFilterMapper2* fm2 = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER,
                                  IID_IFilterMapper2, reinterpret_cast<void**>(&fm2));
    if (FAILED(hr) || !fm2) {
        if (comInited) CoUninitialize();
        return FAILED(hr) ? hr : E_FAIL;
    }

    // 1. Prefer explicit hive-isolated machine-wide HKLM\Software\Classes registration when elevated.
    HKEY hklmClasses = nullptr;
    LONG hklmOpenRc = RegCreateKeyExW(
        HKEY_LOCAL_MACHINE,
        L"Software\\Classes",
        0,
        nullptr,
        REG_OPTION_NON_VOLATILE,
        KEY_ALL_ACCESS | KEY_WOW64_64KEY,
        nullptr,
        &hklmClasses,
        nullptr);
    if (hklmOpenRc == ERROR_SUCCESS && hklmClasses) {
        hr = RegisterInClassesHive(hklmClasses, fm2, rf2, clsidRelKey, dllPath);
        RegCloseKey(hklmClasses);
        if (SUCCEEDED(hr)) {
            // Purge per-user HKCU / HKEY_USERS\*_Classes shadows across all loaded user profiles
            // so interactive apps (Zoom, Teams, Chrome, OBS) resolve directly to this HKLM registration
            // even when DllRegisterServer runs under LocalSystem (--session-worker) or UAC runas.
            PurgeLoadedUserClassesHives(fm2, clsidRelKey, false, dllPath);
        }
    } else {
        hr = HRESULT_FROM_WIN32(hklmOpenRc);
    }

    // 2. Non-elevated per-user fallback (Portable without admin): write both CLSID and DirectShow
    //    category registration atomically into HKCU\Software\Classes.
    if (hr == HRESULT_FROM_WIN32(ERROR_ACCESS_DENIED) || hr == E_ACCESSDENIED) {
        HKEY hkcuClasses = nullptr;
        const LONG rc = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            L"Software\\Classes",
            0,
            nullptr,
            REG_OPTION_NON_VOLATILE,
            KEY_ALL_ACCESS | KEY_WOW64_64KEY,
            nullptr,
            &hkcuClasses,
            nullptr);
        if (rc != ERROR_SUCCESS || !hkcuClasses) {
            fm2->Release();
            if (comInited) CoUninitialize();
            return HRESULT_FROM_WIN32(rc);
        }
        hr = RegisterInClassesHive(hkcuClasses, fm2, rf2, clsidRelKey, dllPath);
        RegCloseKey(hkcuClasses);
    }

    fm2->Release();
    if (comInited) CoUninitialize();
    return hr;
}

STDAPI DllUnregisterServer() {
    const std::wstring selfDllPath = ResolveSelfDllPath();
    const std::wstring clsidRelKey = std::wstring(L"CLSID\\") + kFilterClsidStr;

    const bool comInited = SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));
    IFilterMapper2* fm2 = nullptr;
    CoCreateInstance(CLSID_FilterMapper2, nullptr, CLSCTX_INPROC_SERVER,
                     IID_IFilterMapper2, reinterpret_cast<void**>(&fm2));

    // Path-owned per-user cleanup: remove HKCU / loaded HKEY_USERS\*_Classes entries ONLY if they
    // belong to this DLL path or are already dangling (never tear down another live install's camera).
    PurgeLoadedUserClassesHives(fm2, clsidRelKey, true, selfDllPath);

    HRESULT finalHr = S_OK;
    HKEY hklmRead = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"Software\\Classes", 0, KEY_READ | KEY_WOW64_64KEY, &hklmRead) == ERROR_SUCCESS && hklmRead) {
        const auto ownership = InspectClassesHiveOwnership(hklmRead, clsidRelKey, selfDllPath);
        RegCloseKey(hklmRead);
        if (ShouldUninstallRemoveHive(ownership)) {
            HKEY hklmWrite = nullptr;
            const LONG openRc = RegOpenKeyExW(
                HKEY_LOCAL_MACHINE,
                L"Software\\Classes",
                0,
                KEY_ALL_ACCESS | KEY_WOW64_64KEY,
                &hklmWrite);
            if (openRc != ERROR_SUCCESS || !hklmWrite) {
                finalHr = HRESULT_FROM_WIN32(openRc ? openRc : ERROR_ACCESS_DENIED);
            } else {
                finalHr = PurgeFromClassesHive(hklmWrite, fm2, clsidRelKey);
                RegCloseKey(hklmWrite);
            }
        }
    }

    if (fm2) fm2->Release();
    if (comInited) CoUninitialize();
    return finalHr;
}
