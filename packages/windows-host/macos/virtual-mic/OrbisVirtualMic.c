// Pure C11 User-Space CoreAudio HAL AudioServerPlugIn ("Orbis Microphone")
// Zero kernel extensions, zero SIP disabling, lock-free POSIX shared memory SPSC ring buffer.

#include <CoreAudio/AudioServerPlugIn.h>
#include <CoreFoundation/CoreFoundation.h>
#include <mach/mach_time.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>

#define kPlugIn_ObjectID                kAudioObjectPlugInObject
#define kDevice_ObjectID                2
#define kStream_Input_ObjectID          3
#define kVolume_Input_ObjectID          4

#define kOrbisMicSampleRate             48000.0
#define kOrbisMicChannels               2
#define kOrbisMicRingFrames             65536u
#define kOrbisMicRingMask               (kOrbisMicRingFrames - 1u)
#define kOrbisMicHeaderBytes            64u
#define kOrbisMicTotalShmBytes          (kOrbisMicHeaderBytes + kOrbisMicRingFrames * kOrbisMicChannels * sizeof(float))
#define kOrbisMicShmName                "/orbis_virtual_mic_v1"
#define kOrbisMicMagic                  0x4F52424Du

typedef struct {
    uint32_t magic;
    uint32_t version;
    _Atomic uint32_t active;
    uint32_t sampleRate;
    _Atomic uint64_t writeFrame;
    _Atomic uint64_t lastWriteNanos;
    uint64_t reserved[4];
} OrbisMicShmHeader;

static pthread_mutex_t gStateMutex = PTHREAD_MUTEX_INITIALIZER;
static UInt32 gPlugInRefCount = 0;
static AudioServerPlugInHostRef gHost = NULL;
static UInt64 gIoRunningCount = 0;
static uint64_t gAnchorHostTicks = 0;
static uint64_t gTimelineSeed = 1;
static mach_timebase_info_data_t gTimebase = {1, 1};
static Float32 gInputVolumeScalar = 1.0f;

static int gShmFd = -1;
static void *gShmPtr = NULL;
static uint64_t gReaderFrame = 0;
static bool gReaderPrimed = false;

static uint64_t ticksToNanos(uint64_t ticks) {
    return (ticks / gTimebase.denom) * gTimebase.numer +
           ((ticks % gTimebase.denom) * gTimebase.numer) / gTimebase.denom;
}

static void ensureShmMapped(void) {
    if (gShmPtr != NULL) return;
    int fd = shm_open(kOrbisMicShmName, O_RDONLY, 0666);
    if (fd < 0) return;
    struct stat st;
    if (fstat(fd, &st) != 0 || (size_t)st.st_size < kOrbisMicTotalShmBytes) {
        close(fd);
        return;
    }
    void *ptr = mmap(NULL, kOrbisMicTotalShmBytes, PROT_READ, MAP_SHARED, fd, 0);
    if (ptr == MAP_FAILED) {
        close(fd);
        return;
    }
    gShmFd = fd;
    gShmPtr = ptr;
    gReaderPrimed = false;
}

static HRESULT OrbisMic_QueryInterface(void *inDriver, REFIID inUUID, LPVOID *outInterface);
static ULONG OrbisMic_AddRef(void *inDriver);
static ULONG OrbisMic_Release(void *inDriver);
static OSStatus OrbisMic_Initialize(AudioServerPlugInDriverRef inDriver, AudioServerPlugInHostRef inHost);
static OSStatus OrbisMic_CreateDevice(AudioServerPlugInDriverRef inDriver, CFDictionaryRef inDescription, const AudioServerPlugInClientInfo *inClientInfo, AudioObjectID *outDeviceObjectID);
static OSStatus OrbisMic_DestroyDevice(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID);
static OSStatus OrbisMic_AddDeviceClient(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, const AudioServerPlugInClientInfo *inClientInfo);
static OSStatus OrbisMic_RemoveDeviceClient(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, const AudioServerPlugInClientInfo *inClientInfo);
static OSStatus OrbisMic_PerformDeviceConfigurationChange(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt64 inChangeAction, void *inChangeInfo);
static OSStatus OrbisMic_AbortDeviceConfigurationChange(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt64 inChangeAction, void *inChangeInfo);
static Boolean OrbisMic_HasProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress *inAddress);
static OSStatus OrbisMic_IsPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress *inAddress, Boolean *outIsSettable);
static OSStatus OrbisMic_GetPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress *inAddress, UInt32 inQualifierDataSize, const void *inQualifierData, UInt32 *outDataSize);
static OSStatus OrbisMic_GetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress *inAddress, UInt32 inQualifierDataSize, const void *inQualifierData, UInt32 inDataSize, UInt32 *outDataSize, void *outData);
static OSStatus OrbisMic_SetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress *inAddress, UInt32 inQualifierDataSize, const void *inQualifierData, UInt32 inDataSize, const void *inData);
static OSStatus OrbisMic_StartIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID);
static OSStatus OrbisMic_StopIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID);
static OSStatus OrbisMic_GetZeroTimeStamp(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, Float64 *outSampleTime, UInt64 *outHostTime, UInt64 *outSeed);
static OSStatus OrbisMic_WillDoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, Boolean *outWillDo, Boolean *outWillDoInPlace);
static OSStatus OrbisMic_BeginIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo *inIOCycleInfo);
static OSStatus OrbisMic_DoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, AudioObjectID inStreamObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo *inIOCycleInfo, void *ioMainBuffer, void *ioSecondaryBuffer);
static OSStatus OrbisMic_EndIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo *inIOCycleInfo);

static AudioServerPlugInDriverInterface gDriverInterface = {
    NULL,
    OrbisMic_QueryInterface,
    OrbisMic_AddRef,
    OrbisMic_Release,
    OrbisMic_Initialize,
    OrbisMic_CreateDevice,
    OrbisMic_DestroyDevice,
    OrbisMic_AddDeviceClient,
    OrbisMic_RemoveDeviceClient,
    OrbisMic_PerformDeviceConfigurationChange,
    OrbisMic_AbortDeviceConfigurationChange,
    OrbisMic_HasProperty,
    OrbisMic_IsPropertySettable,
    OrbisMic_GetPropertyDataSize,
    OrbisMic_GetPropertyData,
    OrbisMic_SetPropertyData,
    OrbisMic_StartIO,
    OrbisMic_StopIO,
    OrbisMic_GetZeroTimeStamp,
    OrbisMic_WillDoIOOperation,
    OrbisMic_BeginIOOperation,
    OrbisMic_DoIOOperation,
    OrbisMic_EndIOOperation
};

static AudioServerPlugInDriverInterface *gDriverInterfacePtr = &gDriverInterface;
static AudioServerPlugInDriverRef gDriverRef = &gDriverInterfacePtr;

__attribute__((visibility("default")))
void *OrbisVirtualMic_Create(CFAllocatorRef inAllocator, CFUUIDRef inRequestedTypeUUID) {
    (void)inAllocator;
    if (!CFEqual(inRequestedTypeUUID, kAudioServerPlugInTypeUUID)) {
        return NULL;
    }
    mach_timebase_info(&gTimebase);
    return gDriverRef;
}

static HRESULT OrbisMic_QueryInterface(void *inDriver, REFIID inUUID, LPVOID *outInterface) {
    if (inDriver != gDriverRef || outInterface == NULL) return kAudioHardwareUnspecifiedError;
    CFUUIDRef req = CFUUIDCreateFromUUIDBytes(NULL, inUUID);
    bool match = CFEqual(req, IUnknownUUID) || CFEqual(req, kAudioServerPlugInDriverInterfaceUUID);
    CFRelease(req);
    if (!match) return E_NOINTERFACE;
    pthread_mutex_lock(&gStateMutex);
    ++gPlugInRefCount;
    pthread_mutex_unlock(&gStateMutex);
    *outInterface = gDriverRef;
    return S_OK;
}

static ULONG OrbisMic_AddRef(void *inDriver) {
    if (inDriver != gDriverRef) return 0;
    pthread_mutex_lock(&gStateMutex);
    UInt32 rc = ++gPlugInRefCount;
    pthread_mutex_unlock(&gStateMutex);
    return rc;
}

static ULONG OrbisMic_Release(void *inDriver) {
    if (inDriver != gDriverRef) return 0;
    pthread_mutex_lock(&gStateMutex);
    UInt32 rc = gPlugInRefCount > 0 ? --gPlugInRefCount : 0;
    pthread_mutex_unlock(&gStateMutex);
    return rc;
}

static OSStatus OrbisMic_Initialize(AudioServerPlugInDriverRef inDriver, AudioServerPlugInHostRef inHost) {
    if (inDriver != gDriverRef) return kAudioHardwareBadObjectError;
    gHost = inHost;
    mach_timebase_info(&gTimebase);
    return kAudioHardwareNoError;
}

static OSStatus OrbisMic_CreateDevice(AudioServerPlugInDriverRef d, CFDictionaryRef desc, const AudioServerPlugInClientInfo *c, AudioObjectID *outId) {
    (void)d; (void)desc; (void)c; (void)outId;
    return kAudioHardwareUnsupportedOperationError;
}
static OSStatus OrbisMic_DestroyDevice(AudioServerPlugInDriverRef d, AudioObjectID id) {
    (void)d; (void)id;
    return kAudioHardwareUnsupportedOperationError;
}
static OSStatus OrbisMic_AddDeviceClient(AudioServerPlugInDriverRef d, AudioObjectID id, const AudioServerPlugInClientInfo *c) {
    (void)d; (void)c;
    return id == kDevice_ObjectID ? kAudioHardwareNoError : kAudioHardwareBadObjectError;
}
static OSStatus OrbisMic_RemoveDeviceClient(AudioServerPlugInDriverRef d, AudioObjectID id, const AudioServerPlugInClientInfo *c) {
    (void)d; (void)c;
    return id == kDevice_ObjectID ? kAudioHardwareNoError : kAudioHardwareBadObjectError;
}
static OSStatus OrbisMic_PerformDeviceConfigurationChange(AudioServerPlugInDriverRef d, AudioObjectID id, UInt64 act, void *info) {
    (void)d; (void)id; (void)act; (void)info;
    return kAudioHardwareNoError;
}
static OSStatus OrbisMic_AbortDeviceConfigurationChange(AudioServerPlugInDriverRef d, AudioObjectID id, UInt64 act, void *info) {
    (void)d; (void)id; (void)act; (void)info;
    return kAudioHardwareNoError;
}

static const AudioStreamRangedDescription kStreamFormat = {
    {
        kOrbisMicSampleRate,
        kAudioFormatLinearPCM,
        kAudioFormatFlagIsFloat | kAudioFormatFlagsNativeEndian | kAudioFormatFlagIsPacked,
        8, 1, 8, kOrbisMicChannels, 32, 0
    },
    { kOrbisMicSampleRate, kOrbisMicSampleRate }
};

static Boolean OrbisMic_HasProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t pid, const AudioObjectPropertyAddress *inAddress) {
    (void)pid;
    if (inDriver != gDriverRef || inAddress == NULL) return false;
    switch (inObjectID) {
        case kPlugIn_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioObjectPropertyManufacturer:
                case kAudioObjectPropertyOwnedObjects:
                case kAudioPlugInPropertyDeviceList:
                case kAudioPlugInPropertyTranslateUIDToDevice:
                case kAudioPlugInPropertyResourceBundle:
                    return true;
                default: return false;
            }
        case kDevice_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioObjectPropertyName:
                case kAudioObjectPropertyManufacturer:
                case kAudioObjectPropertyOwnedObjects:
                case kAudioDevicePropertyDeviceUID:
                case kAudioDevicePropertyModelUID:
                case kAudioDevicePropertyTransportType:
                case kAudioDevicePropertyRelatedDevices:
                case kAudioDevicePropertyClockDomain:
                case kAudioDevicePropertyDeviceIsAlive:
                case kAudioDevicePropertyDeviceIsRunning:
                case kAudioDevicePropertyDeviceCanBeDefaultDevice:
                case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
                case kAudioDevicePropertyLatency:
                case kAudioDevicePropertyStreams:
                case kAudioObjectPropertyControlList:
                case kAudioDevicePropertySafetyOffset:
                case kAudioDevicePropertyNominalSampleRate:
                case kAudioDevicePropertyAvailableNominalSampleRates:
                case kAudioDevicePropertyIsHidden:
                case kAudioDevicePropertyZeroTimeStampPeriod:
                    return true;
                default: return false;
            }
        case kStream_Input_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioStreamPropertyIsActive:
                case kAudioStreamPropertyDirection:
                case kAudioStreamPropertyTerminalType:
                case kAudioStreamPropertyStartingChannel:
                case kAudioStreamPropertyLatency:
                case kAudioStreamPropertyVirtualFormat:
                case kAudioStreamPropertyPhysicalFormat:
                case kAudioStreamPropertyAvailableVirtualFormats:
                case kAudioStreamPropertyAvailablePhysicalFormats:
                    return true;
                default: return false;
            }
        case kVolume_Input_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioObjectPropertyOwnedObjects:
                case kAudioControlPropertyScope:
                case kAudioControlPropertyElement:
                case kAudioLevelControlPropertyScalarValue:
                case kAudioLevelControlPropertyDecibelValue:
                case kAudioLevelControlPropertyDecibelRange:
                    return true;
                default: return false;
            }
        default: return false;
    }
}

static OSStatus OrbisMic_IsPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t pid, const AudioObjectPropertyAddress *inAddress, Boolean *outIsSettable) {
    if (!OrbisMic_HasProperty(inDriver, inObjectID, pid, inAddress) || outIsSettable == NULL) return kAudioHardwareUnknownPropertyError;
    *outIsSettable = (inObjectID == kVolume_Input_ObjectID &&
        (inAddress->mSelector == kAudioLevelControlPropertyScalarValue || inAddress->mSelector == kAudioLevelControlPropertyDecibelValue));
    return kAudioHardwareNoError;
}

static OSStatus OrbisMic_GetPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t pid, const AudioObjectPropertyAddress *inAddress, UInt32 qSize, const void *qData, UInt32 *outDataSize) {
    (void)qSize; (void)qData;
    if (!OrbisMic_HasProperty(inDriver, inObjectID, pid, inAddress) || outDataSize == NULL) return kAudioHardwareUnknownPropertyError;
    switch (inObjectID) {
        case kPlugIn_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioObjectPropertyOwnedObjects:
                case kAudioPlugInPropertyDeviceList:
                case kAudioPlugInPropertyTranslateUIDToDevice: *outDataSize = sizeof(AudioObjectID); return kAudioHardwareNoError;
                case kAudioObjectPropertyManufacturer:
                case kAudioPlugInPropertyResourceBundle: *outDataSize = sizeof(CFStringRef); return kAudioHardwareNoError;
                default: return kAudioHardwareUnknownPropertyError;
            }
        case kDevice_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioDevicePropertyTransportType:
                case kAudioDevicePropertyClockDomain:
                case kAudioDevicePropertyDeviceIsAlive:
                case kAudioDevicePropertyDeviceIsRunning:
                case kAudioDevicePropertyLatency:
                case kAudioDevicePropertySafetyOffset:
                case kAudioDevicePropertyIsHidden:
                case kAudioDevicePropertyZeroTimeStampPeriod:
                case kAudioDevicePropertyRelatedDevices: *outDataSize = sizeof(UInt32); return kAudioHardwareNoError;
                case kAudioDevicePropertyDeviceCanBeDefaultDevice:
                case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
                    *outDataSize = sizeof(UInt32);
                    return kAudioHardwareNoError;
                case kAudioObjectPropertyName:
                case kAudioObjectPropertyManufacturer:
                case kAudioDevicePropertyDeviceUID:
                case kAudioDevicePropertyModelUID: *outDataSize = sizeof(CFStringRef); return kAudioHardwareNoError;
                case kAudioObjectPropertyOwnedObjects:
                    *outDataSize = (inAddress->mScope == kAudioObjectPropertyScopeOutput) ? 0 : 2 * sizeof(AudioObjectID);
                    return kAudioHardwareNoError;
                case kAudioDevicePropertyStreams:
                    *outDataSize = (inAddress->mScope == kAudioObjectPropertyScopeOutput) ? 0 : sizeof(AudioObjectID);
                    return kAudioHardwareNoError;
                case kAudioObjectPropertyControlList:
                    *outDataSize = sizeof(AudioObjectID);
                    return kAudioHardwareNoError;
                case kAudioDevicePropertyNominalSampleRate: *outDataSize = sizeof(Float64); return kAudioHardwareNoError;
                case kAudioDevicePropertyAvailableNominalSampleRates: *outDataSize = sizeof(AudioValueRange); return kAudioHardwareNoError;
                default: return kAudioHardwareUnknownPropertyError;
            }
        case kStream_Input_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioStreamPropertyIsActive:
                case kAudioStreamPropertyDirection:
                case kAudioStreamPropertyTerminalType:
                case kAudioStreamPropertyStartingChannel:
                case kAudioStreamPropertyLatency: *outDataSize = sizeof(UInt32); return kAudioHardwareNoError;
                case kAudioStreamPropertyVirtualFormat:
                case kAudioStreamPropertyPhysicalFormat: *outDataSize = sizeof(AudioStreamBasicDescription); return kAudioHardwareNoError;
                case kAudioStreamPropertyAvailableVirtualFormats:
                case kAudioStreamPropertyAvailablePhysicalFormats: *outDataSize = sizeof(AudioStreamRangedDescription); return kAudioHardwareNoError;
                default: return kAudioHardwareUnknownPropertyError;
            }
        case kVolume_Input_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass:
                case kAudioObjectPropertyClass:
                case kAudioObjectPropertyOwner:
                case kAudioControlPropertyScope:
                case kAudioControlPropertyElement: *outDataSize = sizeof(UInt32); return kAudioHardwareNoError;
                case kAudioObjectPropertyOwnedObjects: *outDataSize = 0; return kAudioHardwareNoError;
                case kAudioLevelControlPropertyScalarValue:
                case kAudioLevelControlPropertyDecibelValue: *outDataSize = sizeof(Float32); return kAudioHardwareNoError;
                case kAudioLevelControlPropertyDecibelRange: *outDataSize = sizeof(AudioValueRange); return kAudioHardwareNoError;
                default: return kAudioHardwareUnknownPropertyError;
            }
        default: return kAudioHardwareBadObjectError;
    }
}

static OSStatus OrbisMic_GetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t pid, const AudioObjectPropertyAddress *inAddress, UInt32 qSize, const void *qData, UInt32 inDataSize, UInt32 *outDataSize, void *outData) {
    if (!OrbisMic_HasProperty(inDriver, inObjectID, pid, inAddress) || outDataSize == NULL || outData == NULL) return kAudioHardwareUnknownPropertyError;
    switch (inObjectID) {
        case kPlugIn_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioObjectClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioPlugInClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyOwner: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioObjectID*)outData = kAudioObjectUnknown; *outDataSize = 4; return 0;
                case kAudioObjectPropertyManufacturer: if (inDataSize < sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError; *(CFStringRef*)outData = CFSTR("Orbis"); *outDataSize = sizeof(CFStringRef); return 0;
                case kAudioPlugInPropertyResourceBundle: if (inDataSize < sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError; *(CFStringRef*)outData = CFSTR(""); *outDataSize = sizeof(CFStringRef); return 0;
                case kAudioObjectPropertyOwnedObjects:
                case kAudioPlugInPropertyDeviceList:
                    if (inDataSize < sizeof(AudioObjectID)) { *outDataSize = 0; return 0; }
                    *(AudioObjectID*)outData = kDevice_ObjectID;
                    *outDataSize = sizeof(AudioObjectID);
                    return 0;
                case kAudioPlugInPropertyTranslateUIDToDevice: {
                    if (inDataSize < sizeof(AudioObjectID) || qSize < sizeof(CFStringRef) || qData == NULL) return kAudioHardwareBadPropertySizeError;
                    CFStringRef uid = *(const CFStringRef*)qData;
                    *(AudioObjectID*)outData = (uid && CFEqual(uid, CFSTR("OrbisVirtualMic_UID"))) ? kDevice_ObjectID : kAudioObjectUnknown;
                    *outDataSize = sizeof(AudioObjectID);
                    return 0;
                }
                default: return kAudioHardwareUnknownPropertyError;
            }
        case kDevice_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioObjectClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioDeviceClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyOwner: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioObjectID*)outData = kPlugIn_ObjectID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyName: if (inDataSize < sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError; *(CFStringRef*)outData = CFSTR("Orbis Microphone"); *outDataSize = sizeof(CFStringRef); return 0;
                case kAudioObjectPropertyManufacturer: if (inDataSize < sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError; *(CFStringRef*)outData = CFSTR("Orbis"); *outDataSize = sizeof(CFStringRef); return 0;
                case kAudioDevicePropertyDeviceUID: if (inDataSize < sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError; *(CFStringRef*)outData = CFSTR("OrbisVirtualMic_UID"); *outDataSize = sizeof(CFStringRef); return 0;
                case kAudioDevicePropertyModelUID: if (inDataSize < sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError; *(CFStringRef*)outData = CFSTR("OrbisVirtualMic_Model"); *outDataSize = sizeof(CFStringRef); return 0;
                case kAudioDevicePropertyTransportType: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = kAudioDeviceTransportTypeVirtual; *outDataSize = 4; return 0;
                case kAudioDevicePropertyRelatedDevices: if (inDataSize < 4) { *outDataSize = 0; return 0; } *(AudioObjectID*)outData = kDevice_ObjectID; *outDataSize = 4; return 0;
                case kAudioDevicePropertyClockDomain: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = 0; *outDataSize = 4; return 0;
                case kAudioDevicePropertyDeviceIsAlive: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = 1; *outDataSize = 4; return 0;
                case kAudioDevicePropertyDeviceIsRunning:
                    if (inDataSize < 4) return kAudioHardwareBadPropertySizeError;
                    pthread_mutex_lock(&gStateMutex);
                    *(UInt32*)outData = gIoRunningCount > 0 ? 1 : 0;
                    pthread_mutex_unlock(&gStateMutex);
                    *outDataSize = 4;
                    return 0;
                case kAudioDevicePropertyDeviceCanBeDefaultDevice:
                    if (inDataSize < 4) return kAudioHardwareBadPropertySizeError;
                    *(UInt32*)outData = (inAddress->mScope == kAudioObjectPropertyScopeInput) ? 1 : 0;
                    *outDataSize = 4;
                    return 0;
                case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
                    if (inDataSize < 4) return kAudioHardwareBadPropertySizeError;
                    *(UInt32*)outData = 0;
                    *outDataSize = 4;
                    return 0;
                case kAudioDevicePropertyLatency:
                case kAudioDevicePropertySafetyOffset:
                case kAudioDevicePropertyIsHidden:
                    if (inDataSize < 4) return kAudioHardwareBadPropertySizeError;
                    *(UInt32*)outData = 0;
                    *outDataSize = 4;
                    return 0;
                case kAudioDevicePropertyZeroTimeStampPeriod:
                    if (inDataSize < 4) return kAudioHardwareBadPropertySizeError;
                    *(UInt32*)outData = kOrbisMicRingFrames;
                    *outDataSize = 4;
                    return 0;
                case kAudioObjectPropertyOwnedObjects: {
                    if (inAddress->mScope == kAudioObjectPropertyScopeOutput) { *outDataSize = 0; return 0; }
                    AudioObjectID objs[2] = { kStream_Input_ObjectID, kVolume_Input_ObjectID };
                    UInt32 n = inDataSize / sizeof(AudioObjectID);
                    if (n > 2) n = 2;
                    memcpy(outData, objs, n * sizeof(AudioObjectID));
                    *outDataSize = n * sizeof(AudioObjectID);
                    return 0;
                }
                case kAudioDevicePropertyStreams:
                    if (inAddress->mScope == kAudioObjectPropertyScopeOutput || inDataSize < 4) { *outDataSize = 0; return 0; }
                    *(AudioObjectID*)outData = kStream_Input_ObjectID;
                    *outDataSize = 4;
                    return 0;
                case kAudioObjectPropertyControlList:
                    if (inDataSize < 4) { *outDataSize = 0; return 0; }
                    *(AudioObjectID*)outData = kVolume_Input_ObjectID;
                    *outDataSize = 4;
                    return 0;
                case kAudioDevicePropertyNominalSampleRate:
                    if (inDataSize < sizeof(Float64)) return kAudioHardwareBadPropertySizeError;
                    *(Float64*)outData = kOrbisMicSampleRate;
                    *outDataSize = sizeof(Float64);
                    return 0;
                case kAudioDevicePropertyAvailableNominalSampleRates:
                    if (inDataSize < sizeof(AudioValueRange)) return kAudioHardwareBadPropertySizeError;
                    ((AudioValueRange*)outData)->mMinimum = kOrbisMicSampleRate;
                    ((AudioValueRange*)outData)->mMaximum = kOrbisMicSampleRate;
                    *outDataSize = sizeof(AudioValueRange);
                    return 0;
                default: return kAudioHardwareUnknownPropertyError;
            }
        case kStream_Input_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioObjectClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioStreamClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyOwner: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioObjectID*)outData = kDevice_ObjectID; *outDataSize = 4; return 0;
                case kAudioStreamPropertyIsActive: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = 1; *outDataSize = 4; return 0;
                case kAudioStreamPropertyDirection: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = 1; *outDataSize = 4; return 0; // 1 = input
                case kAudioStreamPropertyTerminalType: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = kAudioStreamTerminalTypeMicrophone; *outDataSize = 4; return 0;
                case kAudioStreamPropertyStartingChannel: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = 1; *outDataSize = 4; return 0;
                case kAudioStreamPropertyLatency: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = 0; *outDataSize = 4; return 0;
                case kAudioStreamPropertyVirtualFormat:
                case kAudioStreamPropertyPhysicalFormat:
                    if (inDataSize < sizeof(AudioStreamBasicDescription)) return kAudioHardwareBadPropertySizeError;
                    memcpy(outData, &kStreamFormat.mFormat, sizeof(AudioStreamBasicDescription));
                    *outDataSize = sizeof(AudioStreamBasicDescription);
                    return 0;
                case kAudioStreamPropertyAvailableVirtualFormats:
                case kAudioStreamPropertyAvailablePhysicalFormats:
                    if (inDataSize < sizeof(AudioStreamRangedDescription)) return kAudioHardwareBadPropertySizeError;
                    memcpy(outData, &kStreamFormat, sizeof(AudioStreamRangedDescription));
                    *outDataSize = sizeof(AudioStreamRangedDescription);
                    return 0;
                default: return kAudioHardwareUnknownPropertyError;
            }
        case kVolume_Input_ObjectID:
            switch (inAddress->mSelector) {
                case kAudioObjectPropertyBaseClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioLevelControlClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyClass: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioClassID*)outData = kAudioVolumeControlClassID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyOwner: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(AudioObjectID*)outData = kDevice_ObjectID; *outDataSize = 4; return 0;
                case kAudioObjectPropertyOwnedObjects: *outDataSize = 0; return 0;
                case kAudioControlPropertyScope: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = kAudioObjectPropertyScopeInput; *outDataSize = 4; return 0;
                case kAudioControlPropertyElement: if (inDataSize < 4) return kAudioHardwareBadPropertySizeError; *(UInt32*)outData = kAudioObjectPropertyElementMain; *outDataSize = 4; return 0;
                case kAudioLevelControlPropertyScalarValue:
                case kAudioLevelControlPropertyDecibelValue:
                    if (inDataSize < sizeof(Float32)) return kAudioHardwareBadPropertySizeError;
                    *(Float32*)outData = (inAddress->mSelector == kAudioLevelControlPropertyScalarValue) ? gInputVolumeScalar : 0.0f;
                    *outDataSize = sizeof(Float32);
                    return 0;
                case kAudioLevelControlPropertyDecibelRange:
                    if (inDataSize < sizeof(AudioValueRange)) return kAudioHardwareBadPropertySizeError;
                    ((AudioValueRange*)outData)->mMinimum = -96.0;
                    ((AudioValueRange*)outData)->mMaximum = 0.0;
                    *outDataSize = sizeof(AudioValueRange);
                    return 0;
                default: return kAudioHardwareUnknownPropertyError;
            }
        default: return kAudioHardwareBadObjectError;
    }
}

static OSStatus OrbisMic_SetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t pid, const AudioObjectPropertyAddress *inAddress, UInt32 qSize, const void *qData, UInt32 inDataSize, const void *inData) {
    (void)qSize; (void)qData;
    if (!OrbisMic_HasProperty(inDriver, inObjectID, pid, inAddress) || inData == NULL) return kAudioHardwareUnknownPropertyError;
    if (inObjectID == kVolume_Input_ObjectID && inAddress->mSelector == kAudioLevelControlPropertyScalarValue && inDataSize >= sizeof(Float32)) {
        Float32 v = *(const Float32*)inData;
        if (v < 0.0f) v = 0.0f;
        if (v > 1.0f) v = 1.0f;
        gInputVolumeScalar = v;
        return 0;
    }
    return kAudioHardwareUnsupportedOperationError;
}

static OSStatus OrbisMic_StartIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID) {
    (void)inClientID;
    if (inDriver != gDriverRef || inDeviceObjectID != kDevice_ObjectID) return kAudioHardwareBadObjectError;
    pthread_mutex_lock(&gStateMutex);
    if (gIoRunningCount == 0) {
        gAnchorHostTicks = mach_absolute_time();
        ++gTimelineSeed;
        gReaderPrimed = false;
        ensureShmMapped();
    }
    ++gIoRunningCount;
    pthread_mutex_unlock(&gStateMutex);
    return 0;
}

static OSStatus OrbisMic_StopIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID) {
    (void)inClientID;
    if (inDriver != gDriverRef || inDeviceObjectID != kDevice_ObjectID) return kAudioHardwareBadObjectError;
    pthread_mutex_lock(&gStateMutex);
    if (gIoRunningCount > 0) --gIoRunningCount;
    pthread_mutex_unlock(&gStateMutex);
    return 0;
}

static OSStatus OrbisMic_GetZeroTimeStamp(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, Float64 *outSampleTime, UInt64 *outHostTime, UInt64 *outSeed) {
    (void)inClientID;
    if (inDriver != gDriverRef || inDeviceObjectID != kDevice_ObjectID) return kAudioHardwareBadObjectError;
    uint64_t nowTicks = mach_absolute_time();
    uint64_t anchor = gAnchorHostTicks;
    uint64_t elapsedNanos = nowTicks > anchor ? ticksToNanos(nowTicks - anchor) : 0;
    double nanosPerPeriod = ((double)kOrbisMicRingFrames / kOrbisMicSampleRate) * 1e9;
    uint64_t periods = (uint64_t)((double)elapsedNanos / nanosPerPeriod);
    uint64_t periodNanos = (uint64_t)((double)periods * nanosPerPeriod);
    uint64_t periodTicks = (periodNanos / gTimebase.numer) * gTimebase.denom +
                           ((periodNanos % gTimebase.numer) * gTimebase.denom) / gTimebase.numer;
    *outSampleTime = (Float64)(periods * kOrbisMicRingFrames);
    *outHostTime = anchor + periodTicks;
    *outSeed = gTimelineSeed;
    return 0;
}

static OSStatus OrbisMic_WillDoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, Boolean *outWillDo, Boolean *outWillDoInPlace) {
    (void)inClientID;
    if (inDriver != gDriverRef || inDeviceObjectID != kDevice_ObjectID) return kAudioHardwareBadObjectError;
    bool isRead = (inOperationID == kAudioServerPlugInIOOperationReadInput);
    if (outWillDo) *outWillDo = isRead;
    if (outWillDoInPlace) *outWillDoInPlace = true;
    return 0;
}

static OSStatus OrbisMic_BeginIOOperation(AudioServerPlugInDriverRef d, AudioObjectID id, UInt32 c, UInt32 op, UInt32 frames, const AudioServerPlugInIOCycleInfo *info) {
    (void)d; (void)id; (void)c; (void)op; (void)frames; (void)info;
    if (gShmPtr == NULL) ensureShmMapped();
    return 0;
}

static OSStatus OrbisMic_DoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, AudioObjectID inStreamObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo *inIOCycleInfo, void *ioMainBuffer, void *ioSecondaryBuffer) {
    (void)inDriver; (void)inDeviceObjectID; (void)inStreamObjectID; (void)inClientID; (void)inIOCycleInfo; (void)ioSecondaryBuffer;
    if (inOperationID != kAudioServerPlugInIOOperationReadInput || ioMainBuffer == NULL) return 0;

    float *dst = (float *)ioMainBuffer;
    const size_t totalFloats = (size_t)inIOBufferFrameSize * kOrbisMicChannels;

    if (gShmPtr == NULL) {
        memset(dst, 0, totalFloats * sizeof(float));
        return 0;
    }

    const OrbisMicShmHeader *hdr = (const OrbisMicShmHeader *)gShmPtr;
    if (hdr->magic != kOrbisMicMagic || atomic_load_explicit(&hdr->active, memory_order_acquire) == 0) {
        gReaderPrimed = false;
        memset(dst, 0, totalFloats * sizeof(float));
        return 0;
    }

    const uint64_t lastWriteNs = atomic_load_explicit(&hdr->lastWriteNanos, memory_order_acquire);
    const uint64_t nowNs = ticksToNanos(mach_absolute_time());
    if (lastWriteNs == 0 || (nowNs > lastWriteNs && (nowNs - lastWriteNs) > 250000000ULL)) {
        gReaderPrimed = false;
        memset(dst, 0, totalFloats * sizeof(float));
        return 0;
    }

    const uint64_t wf = atomic_load_explicit(&hdr->writeFrame, memory_order_acquire);
    if (!gReaderPrimed) {
        if (wf < 1440) {
            memset(dst, 0, totalFloats * sizeof(float));
            return 0;
        }
        gReaderFrame = wf - 1440;
        gReaderPrimed = true;
    } else if (wf < gReaderFrame || (wf - gReaderFrame) > 7200) {
        gReaderFrame = wf > 1920 ? (wf - 1920) : 0;
    }

    const float *ring = (const float *)((const uint8_t *)gShmPtr + kOrbisMicHeaderBytes);
    const float gain = gInputVolumeScalar;
    uint64_t rf = gReaderFrame;
    const uint32_t avail = (wf > rf) ? (uint32_t)(wf - rf) : 0;
    const uint32_t take = avail < inIOBufferFrameSize ? avail : inIOBufferFrameSize;

    for (uint32_t i = 0; i < take; ++i) {
        const uint32_t slot = (uint32_t)(rf & kOrbisMicRingMask) * 2u;
        dst[i * 2u] = ring[slot] * gain;
        dst[i * 2u + 1u] = ring[slot + 1u] * gain;
        ++rf;
    }
    gReaderFrame = rf;
    if (take < inIOBufferFrameSize) {
        memset(dst + take * 2u, 0, (size_t)(inIOBufferFrameSize - take) * 2u * sizeof(float));
    }
    return 0;
}

static OSStatus OrbisMic_EndIOOperation(AudioServerPlugInDriverRef d, AudioObjectID id, UInt32 c, UInt32 op, UInt32 frames, const AudioServerPlugInIOCycleInfo *info) {
    (void)d; (void)id; (void)c; (void)op; (void)frames; (void)info;
    return 0;
}
