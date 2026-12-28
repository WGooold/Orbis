#include "stage_win_common.h"

#include <audioclient.h>
#include <mmdeviceapi.h>
#include <mmreg.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

namespace orbis_stage_win {

namespace {

// Windows 10 Build 20348+ / Windows 11 Process-Tree Audio Loopback definitions
constexpr wchar_t kVirtualAudioDeviceProcessLoopback[] = L"VAD\\Process_Loopback";

enum OrbisProcessLoopbackMode : int {
    kProcessLoopbackModeIncludeTree = 0,
    kProcessLoopbackModeExcludeTree = 1,
};

enum OrbisAudioClientActivationType : int {
    kAudioClientActivationDefault = 0,
    kAudioClientActivationProcessLoopback = 1,
};

struct OrbisAudioClientProcessLoopbackParams {
    DWORD TargetProcessId;
    OrbisProcessLoopbackMode ProcessLoopbackMode;
};

struct OrbisAudioClientActivationParams {
    OrbisAudioClientActivationType ActivationType;
    OrbisAudioClientProcessLoopbackParams ProcessLoopbackParams;
};

// IID_IAgileObject: {94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90}
const GUID kIidIAgileObject = {
    0x94ea2b94, 0xe9cc, 0x49e0, {0xc0, 0xff, 0xee, 0x64, 0xca, 0x8f, 0x5b, 0x90}};
// IID_IActivateAudioInterfaceCompletionHandler: {41d949ab-9862-444a-80f6-c261334da5eb}
const GUID kIidActivateAudioCompletionHandler = {
    0x41d949ab, 0x9862, 0x444a, {0x80, 0xf6, 0xc2, 0x61, 0x33, 0x4d, 0xa5, 0xeb}};
// IID_IAudioClient: {1cb9ad4c-dbfa-4c32-b178-c2f568a703b2}
const GUID kIidAudioClient = {
    0x1cb9ad4c, 0xdbfa, 0x4c32, {0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}};
// IID_IAudioCaptureClient: {c8adbd64-e71e-48a0-a4de-185c395cd317}
const GUID kIidAudioCaptureClient = {
    0xc8adbd64, 0xe71e, 0x48a0, {0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}};

using ActivateAudioInterfaceAsyncFn = HRESULT(WINAPI*)(
    LPCWSTR deviceInterfacePath,
    REFIID riid,
    PROPVARIANT* activationParams,
    IActivateAudioInterfaceCompletionHandler* completionHandler,
    IActivateAudioInterfaceAsyncOperation** activationOperation);

ActivateAudioInterfaceAsyncFn getActivateAudioAsyncFn() {
    static const ActivateAudioInterfaceAsyncFn fn = []() -> ActivateAudioInterfaceAsyncFn {
        HMODULE mod = LoadLibraryW(L"mmdevapi.dll");
        if (!mod) return nullptr;
        return reinterpret_cast<ActivateAudioInterfaceAsyncFn>(
            reinterpret_cast<void*>(GetProcAddress(mod, "ActivateAudioInterfaceAsync")));
    }();
    return fn;
}

class AgileAudioActivationHandler final : public IActivateAudioInterfaceCompletionHandler {
public:
    AgileAudioActivationHandler() : doneEvent_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) ||
            IsEqualIID(riid, kIidActivateAudioCompletionHandler) ||
            IsEqualIID(riid, kIidIAgileObject)) {
            *ppv = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return static_cast<ULONG>(++refs_);
    }

    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG next = static_cast<ULONG>(--refs_);
        if (next == 0) {
            if (audioClient_) audioClient_->Release();
            if (doneEvent_) CloseHandle(doneEvent_);
            delete this;
        }
        return next;
    }

    HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* op) override {
        if (op) {
            HRESULT actHr = E_FAIL;
            IUnknown* unk = nullptr;
            const HRESULT hr = op->GetActivateResult(&actHr, &unk);
            if (SUCCEEDED(hr) && SUCCEEDED(actHr) && unk) {
                unk->QueryInterface(kIidAudioClient, reinterpret_cast<void**>(&audioClient_));
                unk->Release();
                resultHr_ = audioClient_ ? S_OK : E_NOINTERFACE;
            } else {
                resultHr_ = FAILED(actHr) ? actHr : hr;
            }
        }
        if (doneEvent_) SetEvent(doneEvent_);
        return S_OK;
    }

    bool waitAndTakeClient(DWORD timeoutMs, IAudioClient*& outClient) {
        outClient = nullptr;
        if (!doneEvent_) return false;
        if (WaitForSingleObject(doneEvent_, timeoutMs) != WAIT_OBJECT_0) return false;
        if (FAILED(resultHr_) || !audioClient_) return false;
        outClient = audioClient_;
        audioClient_ = nullptr;
        return true;
    }

private:
    std::atomic<long> refs_{1};
    HANDLE doneEvent_ = nullptr;
    HRESULT resultHr_ = E_FAIL;
    IAudioClient* audioClient_ = nullptr;
};

// Exact IMA ADPCM stereo encoder matching Orbis "ORBA" codec=1 (32kHz, 2ch, 640 frames/packet)
struct ImaAdpcmChannelState {
    int predictor = 0;
    int index = 0;
};

uint8_t encodeImaSample(int sample, ImaAdpcmChannelState& st) {
    static constexpr int kStepTable[89] = {
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
        50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
        253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
        1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
        3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
        12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767};
    static constexpr int kIndexTable[16] = {
        -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};

    const int step = kStepTable[st.index];
    int diff = sample - st.predictor;
    uint8_t nibble = 0;
    if (diff < 0) {
        nibble = 8;
        diff = -diff;
    }
    int vpdiff = step >> 3;
    if (diff >= step) { nibble |= 4; diff -= step; vpdiff += step; }
    if (diff >= (step >> 1)) { nibble |= 2; diff -= (step >> 1); vpdiff += (step >> 1); }
    if (diff >= (step >> 2)) { nibble |= 1; vpdiff += (step >> 2); }

    if (nibble & 8) st.predictor -= vpdiff;
    else st.predictor += vpdiff;
    st.predictor = std::clamp(st.predictor, -32768, 32767);
    st.index = std::clamp(st.index + kIndexTable[nibble & 0x0F], 0, 88);
    return nibble & 0x0F;
}

std::vector<uint8_t> encodeStereoImaBlock(
    const int16_t* interleavedPcm,
    int frames,
    ImaAdpcmChannelState& leftSt,
    ImaAdpcmChannelState& rightSt) {
    if (frames <= 0) return {};
    std::vector<uint8_t> out(8 + static_cast<size_t>(frames));
    leftSt.predictor = interleavedPcm[0];
    rightSt.predictor = interleavedPcm[1];
    out[0] = static_cast<uint8_t>(leftSt.predictor & 0xFF);
    out[1] = static_cast<uint8_t>((leftSt.predictor >> 8) & 0xFF);
    out[2] = static_cast<uint8_t>(leftSt.index & 0xFF);
    out[3] = 0;
    out[4] = static_cast<uint8_t>(rightSt.predictor & 0xFF);
    out[5] = static_cast<uint8_t>((rightSt.predictor >> 8) & 0xFF);
    out[6] = static_cast<uint8_t>(rightSt.index & 0xFF);
    out[7] = 0;

    size_t wp = 8;
    out[wp++] = 0;
    for (int f = 1; f < frames; ++f) {
        const uint8_t ln = encodeImaSample(interleavedPcm[f * 2], leftSt);
        const uint8_t rn = encodeImaSample(interleavedPcm[f * 2 + 1], rightSt);
        out[wp++] = static_cast<uint8_t>(ln | (rn << 4));
    }
    return out;
}

struct ProcessAudioInternal {
    mutable std::mutex mu;
    std::atomic<bool> running{false};
    std::atomic<uint32_t> targetPid{0};
    HANDLE stopEvent = nullptr;
    std::thread worker;

    std::mutex asyncMu;
    std::condition_variable asyncCv;
    bool asyncThreadStarted = false;
    bool asyncBusy = false;
    uint32_t desiredPid = 0;
    uint64_t desiredSeq = 0;
    uint64_t appliedSeq = 0;
    std::function<void()> fallbackCb;
    std::thread asyncWorker;
};

ProcessAudioInternal& procAudState() {
    static auto* s = new ProcessAudioInternal();
    return *s;
}

void stopActiveWorkerSync() {
    auto& st = procAudState();
    std::lock_guard<std::mutex> lock(st.mu);
    st.running.store(false);
    st.targetPid.store(0);
    if (st.stopEvent) {
        SetEvent(st.stopEvent);
    }
    if (st.worker.joinable()) {
        st.worker.join();
    }
    if (st.stopEvent) {
        CloseHandle(st.stopEvent);
        st.stopEvent = nullptr;
    }
}

} // namespace

StageProcessAudioWin& StageProcessAudioWin::instance() {
    static StageProcessAudioWin inst;
    return inst;
}

bool StageProcessAudioWin::isSupportedOnCurrentOs() {
    return getActivateAudioAsyncFn() != nullptr;
}

bool StageProcessAudioWin::startForProcess(uint32_t pid) {
    if (pid == 0 || !isSupportedOnCurrentOs()) {
        stopActiveWorkerSync();
        return false;
    }

    auto& st = procAudState();
    {
        std::lock_guard<std::mutex> lock(st.mu);
        if (st.running.load() && st.targetPid.load() == pid) {
            return true;
        }
    }
    stopActiveWorkerSync();

    std::lock_guard<std::mutex> lock(st.mu);
    HANDLE stopEv = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!stopEv) return false;

    std::atomic<int> initState{0}; // 0=pending, 1=ok, -1=fail
    st.stopEvent = stopEv;
    st.targetPid.store(pid);
    st.running.store(true);

    st.worker = std::thread([pid, stopEv, &initState]() {
        const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        auto activateFn = getActivateAudioAsyncFn();
        if (!activateFn) {
            initState.store(-1);
            if (SUCCEEDED(comHr)) CoUninitialize();
            return;
        }

        OrbisAudioClientActivationParams params{};
        params.ActivationType = kAudioClientActivationProcessLoopback;
        params.ProcessLoopbackParams.TargetProcessId = pid;
        params.ProcessLoopbackParams.ProcessLoopbackMode = kProcessLoopbackModeIncludeTree;

        PROPVARIANT pv{};
        pv.vt = VT_BLOB;
        pv.blob.cbSize = sizeof(params);
        pv.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

        auto* handler = new AgileAudioActivationHandler();
        IActivateAudioInterfaceAsyncOperation* asyncOp = nullptr;
        const HRESULT actCallHr = activateFn(
            kVirtualAudioDeviceProcessLoopback,
            kIidAudioClient,
            &pv,
            handler,
            &asyncOp);

        IAudioClient* client = nullptr;
        const bool activatedOk = SUCCEEDED(actCallHr) && handler->waitAndTakeClient(2000, client) && client != nullptr;
        if (asyncOp) asyncOp->Release();
        if (!activatedOk) {
            handler->Release();
            initState.store(-1);
            if (SUCCEEDED(comHr)) CoUninitialize();
            return;
        }
        handler->Release();

        WAVEFORMATEX fmt{};
        fmt.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
        fmt.nChannels = 2;
        fmt.nSamplesPerSec = 32000;
        fmt.wBitsPerSample = 32;
        fmt.nBlockAlign = 8;
        fmt.nAvgBytesPerSec = 32000 * 8;

        constexpr DWORD kFlags =
            AUDCLNT_STREAMFLAGS_LOOPBACK |
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
            0x80000000u | // AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            0x08000000u;  // AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY

        HANDLE sampleEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!sampleEvent ||
            FAILED(client->Initialize(AUDCLNT_SHAREMODE_SHARED, kFlags, 200000, 0, &fmt, nullptr)) ||
            FAILED(client->SetEventHandle(sampleEvent))) {
            if (sampleEvent) CloseHandle(sampleEvent);
            client->Release();
            initState.store(-1);
            if (SUCCEEDED(comHr)) CoUninitialize();
            return;
        }

        IAudioCaptureClient* capture = nullptr;
        if (FAILED(client->GetService(kIidAudioCaptureClient, reinterpret_cast<void**>(&capture))) || !capture ||
            FAILED(client->Start())) {
            if (capture) capture->Release();
            CloseHandle(sampleEvent);
            client->Release();
            initState.store(-1);
            if (SUCCEEDED(comHr)) CoUninitialize();
            return;
        }

        initState.store(1);

        constexpr int kPacketFrames = 640; // 20ms @ 32kHz
        std::vector<int16_t> pcmAccum;
        pcmAccum.reserve(kPacketFrames * 4);
        ImaAdpcmChannelState leftSt{}, rightSt{};
        uint16_t audioSeq = 0;

        HANDLE waits[2] = {stopEv, sampleEvent};
        while (WaitForSingleObject(stopEv, 0) != WAIT_OBJECT_0) {
            const DWORD w = WaitForMultipleObjects(2, waits, FALSE, 50);
            if (w == WAIT_OBJECT_0) break;

            UINT32 pktLen = 0;
            while (SUCCEEDED(capture->GetNextPacketSize(&pktLen)) && pktLen > 0) {
                BYTE* data = nullptr;
                UINT32 numFrames = 0;
                DWORD flags = 0;
                if (FAILED(capture->GetBuffer(&data, &numFrames, &flags, nullptr, nullptr))) break;

                const bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || !data;
                const float* flt = reinterpret_cast<const float*>(data);
                for (UINT32 i = 0; i < numFrames; ++i) {
                    if (silent) {
                        pcmAccum.push_back(0);
                        pcmAccum.push_back(0);
                    } else {
                        const float l = std::clamp(flt[i * 2], -1.0f, 1.0f);
                        const float r = std::clamp(flt[i * 2 + 1], -1.0f, 1.0f);
                        pcmAccum.push_back(static_cast<int16_t>(std::lround(l * 32767.0f)));
                        pcmAccum.push_back(static_cast<int16_t>(std::lround(r * 32767.0f)));
                    }
                }
                capture->ReleaseBuffer(numFrames);

                while (static_cast<int>(pcmAccum.size()) >= kPacketFrames * 2) {
                    bool nonSilent = false;
                    for (int s = 0; s < kPacketFrames * 2; ++s) {
                        if (std::abs(pcmAccum[static_cast<size_t>(s)]) > 6) {
                            nonSilent = true;
                            break;
                        }
                    }
                    if (nonSilent) {
                        auto encoded = encodeStereoImaBlock(pcmAccum.data(), kPacketFrames, leftSt, rightSt);
                        if (!encoded.empty()) {
                            if (const auto& br = StageCoordinatorWin::instance().bridge(); br.sendAudioPacket) {
                                br.sendAudioPacket(
                                    1, // kAudioCodecImaAdpcm
                                    2,
                                    32000,
                                    kPacketFrames,
                                    audioSeq++,
                                    static_cast<uint32_t>(stageMonotonicMs()),
                                    encoded.data(),
                                    encoded.size());
                            }
                        }
                    }
                    pcmAccum.erase(pcmAccum.begin(), pcmAccum.begin() + kPacketFrames * 2);
                }
            }
        }

        client->Stop();
        capture->Release();
        CloseHandle(sampleEvent);
        client->Release();
        if (SUCCEEDED(comHr)) CoUninitialize();
    });

    while (initState.load() == 0) {
        Sleep(10);
    }
    if (initState.load() < 0) {
        SetEvent(st.stopEvent);
        if (st.worker.joinable()) st.worker.join();
        CloseHandle(st.stopEvent);
        st.stopEvent = nullptr;
        st.running.store(false);
        st.targetPid.store(0);
        return false;
    }
    return true;
}

void ensureAsyncAudioReconcilerStarted() {
    auto& st = procAudState();
    if (st.asyncThreadStarted) return;
    st.asyncThreadStarted = true;
    st.asyncWorker = std::thread([]() {
        auto& s = procAudState();
        while (true) {
            uint32_t nextPid = 0;
            uint64_t seq = 0;
            std::function<void()> fb;
            {
                std::unique_lock<std::mutex> lock(s.asyncMu);
                s.asyncCv.wait(lock, [&]() { return s.appliedSeq != s.desiredSeq; });
                nextPid = s.desiredPid;
                seq = s.desiredSeq;
                fb = s.fallbackCb;
                s.appliedSeq = seq;
                s.asyncBusy = true;
            }

            if (nextPid == 0) {
                stopActiveWorkerSync();
            } else {
                const bool ok = StageProcessAudioWin::instance().startForProcess(nextPid);
                if (!ok && fb) {
                    bool stillCurrent = false;
                    {
                        std::lock_guard<std::mutex> lock(s.asyncMu);
                        stillCurrent = (s.desiredSeq == seq && s.desiredPid == nextPid);
                    }
                    if (stillCurrent) {
                        fb();
                    }
                }
            }

            {
                std::lock_guard<std::mutex> lock(s.asyncMu);
                if (s.appliedSeq == s.desiredSeq) {
                    s.asyncBusy = false;
                    s.asyncCv.notify_all();
                }
            }
        }
    });
    st.asyncWorker.detach();
}

void StageProcessAudioWin::setTargetProcessAsync(uint32_t pid, std::function<void()> onAsyncFallbackNeeded) {
    auto& st = procAudState();
    std::lock_guard<std::mutex> lock(st.asyncMu);
    ensureAsyncAudioReconcilerStarted();
    if (st.desiredPid == pid && st.appliedSeq == st.desiredSeq && !st.asyncBusy &&
        ((pid == 0 && !st.running.load()) || (pid > 0 && st.running.load() && st.targetPid.load() == pid))) {
        return;
    }
    st.desiredPid = pid;
    st.fallbackCb = std::move(onAsyncFallbackNeeded);
    ++st.desiredSeq;
    st.asyncCv.notify_all();
}

void StageProcessAudioWin::stop() {
    auto& st = procAudState();
    {
        std::unique_lock<std::mutex> lock(st.asyncMu);
        if (st.asyncThreadStarted) {
            st.desiredPid = 0;
            st.fallbackCb = nullptr;
            ++st.desiredSeq;
            const uint64_t targetSeq = st.desiredSeq;
            st.asyncCv.notify_all();
            st.asyncCv.wait_for(lock, std::chrono::milliseconds(600), [&]() {
                return st.appliedSeq >= targetSeq && !st.asyncBusy;
            });
        }
    }
    stopActiveWorkerSync();
}

bool StageProcessAudioWin::isActive() const {
    return procAudState().running.load();
}

uint32_t StageProcessAudioWin::activePid() const {
    return procAudState().targetPid.load();
}

} // namespace orbis_stage_win
