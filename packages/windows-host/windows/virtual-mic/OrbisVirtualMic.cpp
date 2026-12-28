// OrbisVirtualMic.cpp
// Orbis Native Windows 10/11 PortCls WaveRT Virtual Microphone Loopback Driver
// MIT License - Copyright (c) Orbis Project
//
// Build with Windows Driver Kit (WDK 10.0.22621+):
//   msbuild OrbisVirtualMic.vcxproj /p:Configuration=Release /p:Platform=x64
//   msbuild OrbisVirtualMic.vcxproj /p:Configuration=Release /p:Platform=ARM64
//
// Note on Windows 10/11 Secure Boot:
//   PortCls / WaveRT audio drivers execute in Ring-0 kernel mode (ServiceType=1).
//   To load on end-user machines with Secure Boot + HVCI enabled without test-signing,
//   submit the compiled CAB (OrbisVirtualMic.sys + OrbisVirtualMic.inf + OrbisVirtualMic.pdb)
//   to Microsoft Partner Center Hardware Dashboard for WHQL Attestation Signing, then drop
//   the signed package into `packages/windows-host/drivers/orbis-virtual-mic/`.
//   `orbis-desktop-helper.exe` (`WinVirtualMicController::ensureBundledVirtualMicInstalled`)
//   automatically prioritizes `drivers/orbis-virtual-mic/OrbisVirtualMic.inf` (`ROOT\OrbisVirtualMic`).

#include "OrbisVirtualMic.h"

static OrbisSharedLoopbackRing g_OrbisRing = {};

// 48 kHz Stereo IEEE Float32 WaveRT pin data range
static KSDATARANGE_AUDIO g_OrbisFloat48kRange = {
    {
        sizeof(KSDATARANGE_AUDIO),
        0,
        ORBIS_VMIC_BYTES_PER_FRAME,
        0,
        STATICGUIDOF(KSDATAFORMAT_TYPE_AUDIO),
        STATICGUIDOF(KSDATAFORMAT_SUBTYPE_IEEE_FLOAT),
        STATICGUIDOF(KSDATAFORMAT_SPECIFIER_WAVEFORMATEX)
    },
    ORBIS_VMIC_CHANNELS,
    32,
    32,
    ORBIS_VMIC_SAMPLE_RATE,
    ORBIS_VMIC_SAMPLE_RATE
};

static PKSDATARANGE g_OrbisPinRanges[] = {
    reinterpret_cast<PKSDATARANGE>(&g_OrbisFloat48kRange)
};

class OrbisWaveRTStream : public IMiniportWaveRTStream, public CUnknown {
public:
    DECLARE_STD_UNKNOWN();

    OrbisWaveRTStream(_In_opt_ PUNKNOWN Outer, _In_ BOOLEAN Capture)
        : CUnknown(Outer), isCapture_(Capture) {}

    ~OrbisWaveRTStream() override {
        FreeAudioBuffer();
        if (timerInitialized_) {
            KeCancelTimer(&clockTimer_);
        }
    }

    NTSTATUS Init(_In_ PPORTWAVERTSTREAM PortStream) {
        portStream_ = PortStream;
        KeInitializeTimerEx(&clockTimer_, NotificationTimer);
        timerInitialized_ = TRUE;
        return STATUS_SUCCESS;
    }

    // IMiniportWaveRTStream
    STDMETHODIMP_(NTSTATUS) AllocateAudioBuffer(
        _In_  ULONG               RequestedSize,
        _Out_ PMDL*               AudioBufferMdl,
        _Out_ ULONG*              ActualSize,
        _Out_ ULONG*              OffsetFromFirstPage,
        _Out_ MEMORY_CACHING_TYPE* CacheType
    ) override {
        if (!portStream_ || RequestedSize == 0) return STATUS_INVALID_PARAMETER;
        const ULONG aligned = (RequestedSize + (ORBIS_VMIC_BYTES_PER_FRAME - 1)) & ~(ORBIS_VMIC_BYTES_PER_FRAME - 1);
        PHYSICAL_ADDRESS high{};
        high.QuadPart = MAXULONG64;
        mdl_ = portStream_->AllocatePagesForMdl(high, aligned);
        if (!mdl_) return STATUS_INSUFFICIENT_RESOURCES;
        kva_ = static_cast<PUCHAR>(portStream_->MapAllocatedPages(mdl_, MmCached));
        if (!kva_) {
            portStream_->FreePagesFromMdl(mdl_);
            mdl_ = nullptr;
            return STATUS_INSUFFICIENT_RESOURCES;
        }
        RtlZeroMemory(kva_, aligned);
        dmaSize_ = aligned;
        hwPosBytes_ = 0;
        *AudioBufferMdl = mdl_;
        *ActualSize = aligned;
        *OffsetFromFirstPage = 0;
        *CacheType = MmCached;
        return STATUS_SUCCESS;
    }

    STDMETHODIMP_(VOID) FreeAudioBuffer(
        _In_opt_ PMDL Mdl = nullptr,
        _In_     ULONG Size = 0
    ) override {
        UNREFERENCED_PARAMETER(Mdl);
        UNREFERENCED_PARAMETER(Size);
        if (portStream_ && kva_ && mdl_) {
            portStream_->UnmapAllocatedPages(kva_, mdl_);
            kva_ = nullptr;
        }
        if (portStream_ && mdl_) {
            portStream_->FreePagesFromMdl(mdl_);
            mdl_ = nullptr;
        }
        dmaSize_ = 0;
    }

    STDMETHODIMP_(VOID) GetHWLatency(_Out_ KSRTAUDIO_HWLATENCY* Latency) override {
        if (!Latency) return;
        Latency->FifoSize = 64;
        Latency->ChipsetDelay = 0;
        Latency->CodecDelay = 0;
    }

    STDMETHODIMP_(NTSTATUS) GetPositionRegister(_Out_ KSRTAUDIO_HWREGISTER* Register) override {
        UNREFERENCED_PARAMETER(Register);
        return STATUS_UNSUCCESSFUL;
    }

    STDMETHODIMP_(NTSTATUS) GetClockRegister(_Out_ KSRTAUDIO_HWREGISTER* Register) override {
        UNREFERENCED_PARAMETER(Register);
        return STATUS_UNSUCCESSFUL;
    }

    STDMETHODIMP_(NTSTATUS) SetFormat(_In_ PKSDATAFORMAT Format) override {
        UNREFERENCED_PARAMETER(Format);
        return STATUS_SUCCESS;
    }

    STDMETHODIMP_(NTSTATUS) SetState(_In_ KSSTATE State) override {
        KIRQL oldIrql;
        KeAcquireSpinLock(&g_OrbisRing.lock, &oldIrql);
        if (State == KSSTATE_RUN && state_ != KSSTATE_RUN) {
            startQpc_ = KeQueryPerformanceCounter(&qpcFreq_);
            ringReadCursor_ = g_OrbisRing.renderWriteByteOffset;
            if (isCapture_) g_OrbisRing.activeCaptureStreams++;
            else g_OrbisRing.activeRenderStreams++;
        } else if (State != KSSTATE_RUN && state_ == KSSTATE_RUN) {
            if (isCapture_ && g_OrbisRing.activeCaptureStreams > 0) g_OrbisRing.activeCaptureStreams--;
            if (!isCapture_ && g_OrbisRing.activeRenderStreams > 0) {
                g_OrbisRing.activeRenderStreams--;
                if (g_OrbisRing.activeRenderStreams == 0) {
                    RtlZeroMemory(g_OrbisRing.pcmBuffer, ORBIS_VMIC_RING_BYTES);
                }
            }
        }
        state_ = State;
        KeReleaseSpinLock(&g_OrbisRing.lock, oldIrql);
        return STATUS_SUCCESS;
    }

    STDMETHODIMP_(NTSTATUS) GetPosition(_Out_ PKSAUDIO_POSITION Position) override {
        if (!Position || dmaSize_ == 0) return STATUS_INVALID_PARAMETER;
        if (state_ != KSSTATE_RUN) {
            Position->PlayOffset = hwPosBytes_;
            Position->WriteOffset = hwPosBytes_;
            return STATUS_SUCCESS;
        }

        LARGE_INTEGER now = KeQueryPerformanceCounter(nullptr);
        const LONGLONG elapsedTicks = now.QuadPart - startQpc_.QuadPart;
        const ULONG64 bytesPerSec = static_cast<ULONG64>(ORBIS_VMIC_SAMPLE_RATE) * ORBIS_VMIC_BYTES_PER_FRAME;
        const ULONG64 totalBytes = (qpcFreq_.QuadPart > 0)
            ? ((static_cast<ULONG64>(elapsedTicks) * bytesPerSec) / static_cast<ULONG64>(qpcFreq_.QuadPart)) & ~7ULL
            : 0;
        const ULONG curOffset = static_cast<ULONG>(totalBytes % dmaSize_);
        PumpLoopbackBytes(curOffset);
        hwPosBytes_ = curOffset;
        Position->PlayOffset = curOffset;
        Position->WriteOffset = (curOffset + (ORBIS_VMIC_BYTES_PER_FRAME * 240)) % dmaSize_;
        return STATUS_SUCCESS;
    }

private:
    void PumpLoopbackBytes(ULONG nextDmaOffset) {
        if (!kva_ || dmaSize_ == 0 || nextDmaOffset == hwPosBytes_) return;
        const ULONG delta = (nextDmaOffset >= hwPosBytes_)
            ? (nextDmaOffset - hwPosBytes_)
            : (dmaSize_ - hwPosBytes_ + nextDmaOffset);
        if (delta == 0 || delta > dmaSize_) return;

        KIRQL oldIrql;
        KeAcquireSpinLock(&g_OrbisRing.lock, &oldIrql);
        ULONG dmaCursor = hwPosBytes_;
        ULONG rem = delta;
        while (rem > 0) {
            const ULONG dmaChunk = min(rem, dmaSize_ - dmaCursor);
            const ULONG ringIdx = static_cast<ULONG>((isCapture_ ? ringReadCursor_ : g_OrbisRing.renderWriteByteOffset) % ORBIS_VMIC_RING_BYTES);
            const ULONG step = min(dmaChunk, static_cast<ULONG>(ORBIS_VMIC_RING_BYTES - ringIdx));
            if (!isCapture_) {
                RtlCopyMemory(g_OrbisRing.pcmBuffer + ringIdx, kva_ + dmaCursor, step);
                g_OrbisRing.renderWriteByteOffset += step;
            } else {
                if (g_OrbisRing.activeRenderStreams > 0 && ringReadCursor_ + step <= g_OrbisRing.renderWriteByteOffset) {
                    RtlCopyMemory(kva_ + dmaCursor, g_OrbisRing.pcmBuffer + ringIdx, step);
                    ringReadCursor_ += step;
                } else {
                    RtlZeroMemory(kva_ + dmaCursor, step);
                }
            }
            dmaCursor = (dmaCursor + step) % dmaSize_;
            rem -= step;
        }
        KeReleaseSpinLock(&g_OrbisRing.lock, oldIrql);
    }

    PPORTWAVERTSTREAM portStream_ = nullptr;
    PMDL              mdl_ = nullptr;
    PUCHAR            kva_ = nullptr;
    ULONG             dmaSize_ = 0;
    ULONG             hwPosBytes_ = 0;
    ULONG64           ringReadCursor_ = 0;
    BOOLEAN           isCapture_ = FALSE;
    BOOLEAN           timerInitialized_ = FALSE;
    KSSTATE           state_ = KSSTATE_STOP;
    KTIMER            clockTimer_{};
    LARGE_INTEGER     startQpc_{};
    LARGE_INTEGER     qpcFreq_{};
};

STDMETHODIMP_(NTSTATUS) OrbisWaveRTStream::NonDelegatingQueryInterface(
    _In_ REFIID Interface,
    _COM_Outptr_ PVOID* Object
) {
    if (IsEqualGUIDAligned(Interface, IID_IUnknown) ||
        IsEqualGUIDAligned(Interface, IID_IMiniportWaveRTStream)) {
        *Object = static_cast<IMiniportWaveRTStream*>(this);
        AddRef();
        return STATUS_SUCCESS;
    }
    *Object = nullptr;
    return STATUS_INVALID_PARAMETER;
}

extern "C" NTSTATUS DriverEntry(
    _In_ PDRIVER_OBJECT  DriverObject,
    _In_ PUNICODE_STRING RegistryPath
) {
    KeInitializeSpinLock(&g_OrbisRing.lock);
    RtlZeroMemory(g_OrbisRing.pcmBuffer, ORBIS_VMIC_RING_BYTES);
    return PcInitializeAdapterDriver(
        DriverObject,
        RegistryPath,
        [](PDRIVER_OBJECT DrvObj, PDEVICE_OBJECT PhysicalDeviceObject) -> NTSTATUS {
            return PcAddAdapterDevice(
                DrvObj,
                PhysicalDeviceObject,
                [](PDEVICE_OBJECT /*Fdo*/, PIRP Irp, PRESOURCELIST ResourceList) -> NTSTATUS {
                    PPORT port = nullptr;
                    PUNKNOWN miniport = nullptr;
                    NTSTATUS nt = PcNewPort(&port, CLSID_PortWaveRT);
                    if (NT_SUCCESS(nt)) {
                        nt = CreateOrbisWaveRTMiniport(&miniport, CLSID_PortWaveRT, nullptr, NonPagedPoolNx);
                        if (NT_SUCCESS(nt)) {
                            nt = port->Init(PhysicalDeviceObject, Irp, miniport, nullptr, ResourceList);
                            miniport->Release();
                        }
                        port->Release();
                    }
                    return nt;
                },
                2,
                0
            );
        }
    );
}
