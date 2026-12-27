// OrbisVirtualMic.h
// Orbis Native Windows 10/11 PortCls WaveRT Virtual Microphone Loopback Miniport
// MIT License - Copyright (c) Orbis Project
//
// Exposes two synchronized 48 kHz 2-channel Float32 / PCM16 WaveRT pins under
// ROOT\OrbisVirtualMic:
//   - "Orbis VirtualMic Loopback" (KSCATEGORY_RENDER, fed by orbis-desktop-helper.exe)
//   - "Orbis Virtual Microphone"  (KSCATEGORY_CAPTURE, consumed by WeChat/Zoom/Chrome/Teams)
// Backed by a lock-free non-paged cyclic ring buffer (65536 stereo frames, ~1.36s @ 48 kHz).

#pragma once

#include <portcls.h>
#include <stdunk.h>
#include <ksdebug.h>

#define ORBIS_VMIC_POOL_TAG        'mbrO'
#define ORBIS_VMIC_SAMPLE_RATE     48000
#define ORBIS_VMIC_CHANNELS        2
#define ORBIS_VMIC_BYTES_PER_FRAME 8 // 2ch * 32-bit IEEE Float
#define ORBIS_VMIC_RING_FRAMES     65536
#define ORBIS_VMIC_RING_BYTES      (ORBIS_VMIC_RING_FRAMES * ORBIS_VMIC_BYTES_PER_FRAME)

struct OrbisSharedLoopbackRing {
    KSPIN_LOCK lock;
    UCHAR      pcmBuffer[ORBIS_VMIC_RING_BYTES];
    ULONG64    renderWriteByteOffset;
    ULONG      activeRenderStreams;
    ULONG      activeCaptureStreams;
};

NTSTATUS CreateOrbisWaveRTMiniport(
    _Out_ PUNKNOWN* Unknown,
    _In_  REFCLSID  ClassId,
    _In_opt_ PUNKNOWN UnknownOuter,
    _In_  POOL_TYPE PoolType
);
