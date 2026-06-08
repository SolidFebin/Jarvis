// SystemAudioCapture.m
//
// Captures system-wide audio output on macOS using Core Audio Process Taps
// (AudioHardwareCreateProcessTap, available on macOS 14.2+) and writes the
// resulting PCM stream to stdout.
//
// Unlike the previous ScreenCaptureKit-based SystemAudioDump, this approach
// taps audio at the HAL layer, BELOW the privacy filtering that prevents
// ScreenCaptureKit from receiving audio from iPhone Continuity phone calls,
// FaceTime, CallKit-based apps, etc. As a result this binary captures the
// real speaker mix — including phone calls — for the active output device.
//
// Output format (matches what the JS side already expects from
// SystemAudioDump): little-endian signed 16-bit PCM, 24 000 Hz, 2 channels
// interleaved.
//
// Process Taps on macOS 14.4+ require the `kTCCServiceAudioCapture` TCC
// permission ("System Audio Recording" in System Settings → Privacy &
// Security). Without it `AudioDeviceStart` returns noErr but no samples
// flow. We probe for the permission via TCC SPI and request it on first
// use; if the user denies (or the platform doesn't support tapping), the
// binary exits with a non-zero status so the parent process can fall back
// to the older ScreenCaptureKit-based helper.

#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <errno.h>
#import <signal.h>
#import <stdatomic.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>

// MARK: - Logging

static void logErrf(const char *fmt, ...) {
    char buf[1024];
    va_list args;
    va_start(args, fmt);
    vsnprintf(buf, sizeof(buf), fmt, args);
    va_end(args);
    fprintf(stderr, "%s\n", buf);
    fflush(stderr);
}

// MARK: - Target output format

static const Float64 kTargetSampleRate = 24000.0;
static const UInt32 kTargetChannels = 2;
static const UInt32 kTargetBitsPerChannel = 16;

// MARK: - Capture state

typedef struct {
    AudioObjectID tapID;
    AudioObjectID aggregateDeviceID;
    AudioDeviceIOProcID ioProcID;
    NSString *tapUIDString;

    AudioStreamBasicDescription sourceASBD;
    AudioStreamBasicDescription targetASBD;
    AudioConverterRef converter;

    void *scratchBytes;
    UInt32 scratchCapacityBytes;

    const AudioBufferList *currentInputList;
    UInt32 currentInputFramesRemaining;

    _Atomic(int) shouldStop;
} CaptureState;

static CaptureState gState = {0};
static dispatch_queue_t gIOQueue;

// Keep the tap description alive for the lifetime of the tap. The Core
// Audio HAL retains a weak association with it, and if ARC drops the last
// strong reference the tap silently produces all-zero buffers.
static CATapDescription *gTapDescription = nil;

// MARK: - TCC permission gate
//
// On macOS 14.4+ Process Taps require the kTCCServiceAudioCapture TCC
// permission. We dlopen the private TCC framework to (a) probe whether
// permission is already granted and (b) trigger the system permission
// prompt on first use. The functions exist on every Apple platform that
// ships with the TCC daemon (so since 10.x). If they're missing we fall
// through and let AudioHardwareCreateProcessTap fail naturally.

typedef int (*TCCAccessPreflightFn)(CFStringRef service, CFDictionaryRef options);
typedef void (*TCCAccessRequestFn)(CFStringRef service, CFDictionaryRef options,
                                   void (^)(BOOL granted));

static BOOL ensureAudioCaptureTCC(BOOL prompt) {
    if (@available(macOS 14.4, *)) {
        // ok
    } else {
        // Older releases don't require kTCCServiceAudioCapture.
        return YES;
    }

    void *handle = dlopen("/System/Library/PrivateFrameworks/TCC.framework/TCC", RTLD_NOW);
    if (!handle) {
        logErrf("dlopen(TCC) failed: %s", dlerror() ?: "unknown");
        // Couldn't introspect; let the audio APIs report the real failure.
        return YES;
    }

    TCCAccessPreflightFn preflight =
        (TCCAccessPreflightFn)dlsym(handle, "TCCAccessPreflight");
    TCCAccessRequestFn request = (TCCAccessRequestFn)dlsym(handle, "TCCAccessRequest");

    CFStringRef service = CFSTR("kTCCServiceAudioCapture");
    int status = preflight ? preflight(service, NULL) : 2;
    // 0 = authorized, 1 = denied, 2 = unknown / not yet requested.
    logErrf("TCC kTCCServiceAudioCapture preflight=%d (0=auth, 1=denied, 2=unknown)", status);

    if (status == 0) {
        return YES;
    }

    if (!prompt) {
        return status == 0;
    }

    if (!request) {
        logErrf("TCCAccessRequest unavailable; cannot prompt for System Audio Recording.");
        return status == 0;
    }

    __block BOOL granted = NO;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    request(service, NULL, ^(BOOL ok) {
        granted = ok;
        dispatch_semaphore_signal(sem);
    });
    // Wait up to 60 seconds for the user to respond to the prompt.
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 60LL * NSEC_PER_SEC));
    logErrf("TCC request result: %s", granted ? "granted" : "denied");
    return granted;
}

// MARK: - Helpers

static OSStatus getDefaultOutputDeviceUID(NSString **outUID) {
    AudioObjectID deviceID = 0;
    UInt32 size = sizeof(deviceID);
    AudioObjectPropertyAddress addr = {
        .mSelector = kAudioHardwarePropertyDefaultOutputDevice,
        .mScope = kAudioObjectPropertyScopeGlobal,
        .mElement = kAudioObjectPropertyElementMain,
    };
    OSStatus status =
        AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &deviceID);
    if (status != noErr) {
        return status;
    }

    CFStringRef uid = NULL;
    size = sizeof(uid);
    addr.mSelector = kAudioDevicePropertyDeviceUID;
    status = AudioObjectGetPropertyData(deviceID, &addr, 0, NULL, &size, &uid);
    if (status != noErr) {
        return status;
    }
    *outUID = (__bridge_transfer NSString *)uid;
    return noErr;
}

// MARK: - Create the tap

static OSStatus createTap(void) {
    // Excluding an empty list of processes gives us a global tap that
    // captures *all* system audio mixed to stereo. This is what allows
    // phone-call audio (CallKit / Continuity) to flow through — Process
    // Taps run at the HAL layer, below ScreenCaptureKit's privacy filter.
    gTapDescription =
        [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[]];
    if (!gTapDescription) {
        logErrf("Failed to allocate CATapDescription.");
        return kAudioHardwareIllegalOperationError;
    }
    gTapDescription.name = @"Cheating Daddy System Audio Tap";
    gTapDescription.privateTap = YES;

    AudioObjectID newTap = kAudioObjectUnknown;
    OSStatus status = AudioHardwareCreateProcessTap(gTapDescription, &newTap);
    if (status != noErr) {
        logErrf("AudioHardwareCreateProcessTap failed: %d", (int)status);
        return status;
    }
    gState.tapID = newTap;

    // Use the UUID the system assigned to the description after creation.
    // (Setting one ahead of time and re-reading via kAudioTapPropertyUID
    // works on macOS 14, but on macOS 15 the description-side UUID is the
    // authoritative one that the aggregate device looks up.)
    gState.tapUIDString = [gTapDescription.UUID UUIDString];
    return noErr;
}

// MARK: - Aggregate device

static OSStatus createAggregateDevice(void) {
    NSString *aggregateUID =
        [NSString stringWithFormat:@"cheating-daddy.audio-capture.%@", [[NSUUID UUID] UUIDString]];

    // Tap-only aggregate device — no sub-devices. This is the configuration
    // Chromium and Apple's own AudioCap sample use; including a sub-device
    // for the speakers, while seemingly logical, prevents the device from
    // actually starting (AudioDeviceStart returns noErr but IsRunning stays
    // false and the IO proc never fires).
    NSDictionary *description = @{
        @(kAudioAggregateDeviceNameKey) : @"Cheating Daddy System Audio",
        @(kAudioAggregateDeviceUIDKey) : aggregateUID,
        @(kAudioAggregateDeviceIsPrivateKey) : @(1),
        @(kAudioAggregateDeviceTapAutoStartKey) : @(0),
        @(kAudioAggregateDeviceTapListKey) : @[ @{
            @(kAudioSubTapDriftCompensationKey) : @(1),
            @(kAudioSubTapUIDKey) : gState.tapUIDString,
        } ],
    };

    AudioObjectID newDevice = kAudioObjectUnknown;
    OSStatus status =
        AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)description, &newDevice);
    if (status != noErr) {
        logErrf("AudioHardwareCreateAggregateDevice failed: %d", (int)status);
        return status;
    }

    gState.aggregateDeviceID = newDevice;
    return noErr;
}

// MARK: - Source format

static OSStatus resolveSourceFormat(void) {
    AudioObjectPropertyAddress addr = {
        .mSelector = kAudioTapPropertyFormat,
        .mScope = kAudioObjectPropertyScopeGlobal,
        .mElement = kAudioObjectPropertyElementMain,
    };
    UInt32 size = 0;
    OSStatus status = AudioObjectGetPropertyDataSize(gState.tapID, &addr, 0, NULL, &size);
    if (status != noErr) {
        logErrf("Could not read tap format size: %d", (int)status);
        return status;
    }
    status = AudioObjectGetPropertyData(gState.tapID, &addr, 0, NULL, &size, &gState.sourceASBD);
    if (status != noErr) {
        logErrf("Could not read tap format: %d", (int)status);
        return status;
    }
    return noErr;
}

// MARK: - Converter

static void buildTargetASBD(AudioStreamBasicDescription *asbd) {
    memset(asbd, 0, sizeof(*asbd));
    asbd->mSampleRate = kTargetSampleRate;
    asbd->mFormatID = kAudioFormatLinearPCM;
    asbd->mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
    asbd->mBitsPerChannel = kTargetBitsPerChannel;
    asbd->mChannelsPerFrame = kTargetChannels;
    asbd->mFramesPerPacket = 1;
    asbd->mBytesPerFrame = (kTargetBitsPerChannel / 8) * kTargetChannels;
    asbd->mBytesPerPacket = asbd->mBytesPerFrame;
}

static OSStatus setupConverter(void) {
    buildTargetASBD(&gState.targetASBD);
    OSStatus status = AudioConverterNew(&gState.sourceASBD, &gState.targetASBD, &gState.converter);
    if (status != noErr) {
        logErrf("AudioConverterNew failed: %d", (int)status);
        return status;
    }
    return noErr;
}

static OSStatus converterInputCallback(AudioConverterRef inConverter,
                                       UInt32 *ioNumberDataPackets, AudioBufferList *ioData,
                                       AudioStreamPacketDescription **outDataPacketDescription,
                                       void *inUserData) {
    (void)inConverter;
    (void)outDataPacketDescription;
    CaptureState *state = (CaptureState *)inUserData;

    if (state->currentInputList == NULL || state->currentInputFramesRemaining == 0) {
        *ioNumberDataPackets = 0;
        return noErr;
    }

    UInt32 wantFrames = *ioNumberDataPackets;
    UInt32 giveFrames = wantFrames < state->currentInputFramesRemaining
                            ? wantFrames
                            : state->currentInputFramesRemaining;
    *ioNumberDataPackets = giveFrames;

    const AudioBufferList *src = state->currentInputList;
    UInt32 pairs =
        src->mNumberBuffers < ioData->mNumberBuffers ? src->mNumberBuffers : ioData->mNumberBuffers;
    for (UInt32 i = 0; i < pairs; i++) {
        ioData->mBuffers[i].mNumberChannels = src->mBuffers[i].mNumberChannels;
        ioData->mBuffers[i].mDataByteSize = src->mBuffers[i].mDataByteSize;
        ioData->mBuffers[i].mData = src->mBuffers[i].mData;
    }
    for (UInt32 i = pairs; i < ioData->mNumberBuffers; i++) {
        ioData->mBuffers[i].mNumberChannels = 0;
        ioData->mBuffers[i].mDataByteSize = 0;
        ioData->mBuffers[i].mData = NULL;
    }

    state->currentInputFramesRemaining = 0;
    return noErr;
}

static void ensureScratchCapacity(UInt32 neededBytes) {
    if (gState.scratchCapacityBytes >= neededBytes) return;
    if (gState.scratchBytes) free(gState.scratchBytes);
    UInt32 grown = neededBytes * 2;
    if (grown < 4096) grown = 4096;
    gState.scratchBytes = malloc(grown);
    gState.scratchCapacityBytes = grown;
}

// MARK: - IO proc

static void handleInputData(const AudioBufferList *inInputData) {
    if (atomic_load(&gState.shouldStop)) return;
    if (!inInputData || inInputData->mNumberBuffers == 0) return;

    const AudioBuffer *firstBuf = &inInputData->mBuffers[0];
    UInt32 bytesPerFrame = gState.sourceASBD.mBytesPerFrame;
    if (bytesPerFrame == 0) {
        UInt32 bitsPerChannel = gState.sourceASBD.mBitsPerChannel;
        if (bitsPerChannel == 0) return;
        bytesPerFrame = bitsPerChannel / 8;
    }
    if (bytesPerFrame == 0) return;
    UInt32 inputFrames = firstBuf->mDataByteSize / bytesPerFrame;
    if (inputFrames == 0) return;

    Float64 ratio = gState.targetASBD.mSampleRate / gState.sourceASBD.mSampleRate;
    UInt32 outputFrames = (UInt32)((Float64)inputFrames * ratio + 64.0);
    UInt32 outputBytes = outputFrames * gState.targetASBD.mBytesPerFrame;
    ensureScratchCapacity(outputBytes);

    AudioBufferList outList;
    outList.mNumberBuffers = 1;
    outList.mBuffers[0].mNumberChannels = gState.targetASBD.mChannelsPerFrame;
    outList.mBuffers[0].mDataByteSize = outputBytes;
    outList.mBuffers[0].mData = gState.scratchBytes;

    gState.currentInputList = inInputData;
    gState.currentInputFramesRemaining = inputFrames;

    UInt32 ioFrames = outputFrames;
    OSStatus status = AudioConverterFillComplexBuffer(
        gState.converter, converterInputCallback, &gState, &ioFrames, &outList, NULL);
    if (status != noErr) {
        logErrf("Converter error: %d", (int)status);
        return;
    }
    UInt32 producedBytes = ioFrames * gState.targetASBD.mBytesPerFrame;
    if (producedBytes == 0) return;

    ssize_t written = 0;
    const unsigned char *bytes = (const unsigned char *)outList.mBuffers[0].mData;
    while (written < (ssize_t)producedBytes) {
        ssize_t n = write(STDOUT_FILENO, bytes + written,
                          (size_t)((ssize_t)producedBytes - written));
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EPIPE) {
                atomic_store(&gState.shouldStop, 1);
                return;
            }
            logErrf("write() failed: %s", strerror(errno));
            return;
        }
        if (n == 0) break;
        written += n;
    }
}

// MARK: - Lifecycle

static OSStatus startIO(void) {
    dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(
        DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0);
    gIOQueue = dispatch_queue_create("cheating-daddy.audio-io", attr);

    AudioDeviceIOProcID procID = NULL;
    OSStatus status = AudioDeviceCreateIOProcIDWithBlock(
        &procID, gState.aggregateDeviceID, gIOQueue,
        ^(const AudioTimeStamp *inNow, const AudioBufferList *inInputData,
          const AudioTimeStamp *inInputTime, AudioBufferList *outOutputData,
          const AudioTimeStamp *inOutputTime) {
            (void)inNow;
            (void)inInputTime;
            (void)outOutputData;
            (void)inOutputTime;
            handleInputData(inInputData);
        });
    if (status != noErr || procID == NULL) {
        logErrf("AudioDeviceCreateIOProcIDWithBlock failed: %d", (int)status);
        return status != noErr ? status : kAudioHardwareIllegalOperationError;
    }
    gState.ioProcID = procID;

    status = AudioDeviceStart(gState.aggregateDeviceID, gState.ioProcID);
    if (status != noErr) {
        logErrf("AudioDeviceStart failed: %d", (int)status);
        return status;
    }
    return noErr;
}

static void cleanup(void) {
    atomic_store(&gState.shouldStop, 1);
    if (gState.ioProcID && gState.aggregateDeviceID != kAudioObjectUnknown) {
        AudioDeviceStop(gState.aggregateDeviceID, gState.ioProcID);
        AudioDeviceDestroyIOProcID(gState.aggregateDeviceID, gState.ioProcID);
        gState.ioProcID = NULL;
    }
    if (gState.aggregateDeviceID != kAudioObjectUnknown) {
        AudioHardwareDestroyAggregateDevice(gState.aggregateDeviceID);
        gState.aggregateDeviceID = kAudioObjectUnknown;
    }
    if (gState.tapID != kAudioObjectUnknown) {
        AudioHardwareDestroyProcessTap(gState.tapID);
        gState.tapID = kAudioObjectUnknown;
    }
    if (gState.converter) {
        AudioConverterDispose(gState.converter);
        gState.converter = NULL;
    }
    if (gState.scratchBytes) {
        free(gState.scratchBytes);
        gState.scratchBytes = NULL;
        gState.scratchCapacityBytes = 0;
    }
    gTapDescription = nil;
}

static void signalHandler(int sig) {
    logErrf("Received signal %d, shutting down...", sig);
    cleanup();
    _exit(0);
}

int main(int argc, char **argv) {
    BOOL prompt = YES;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--no-prompt") == 0) prompt = NO;
        else if (strcmp(argv[i], "--check-permission") == 0) {
            // Probe-only mode: exit 0 if permission is already granted,
            // 1 otherwise. Lets the JS side decide whether to prompt.
            @autoreleasepool {
                BOOL ok = ensureAudioCaptureTCC(NO);
                return ok ? 0 : 1;
            }
        }
    }

    @autoreleasepool {
        signal(SIGINT, signalHandler);
        signal(SIGTERM, signalHandler);
        signal(SIGPIPE, SIG_IGN);

        if (@available(macOS 14.2, *)) {
            // ok
        } else {
            logErrf("SystemAudioCapture requires macOS 14.2 or later.");
            return 2;
        }

        if (!ensureAudioCaptureTCC(prompt)) {
            logErrf("System Audio Recording permission is required. Open System Settings → "
                    "Privacy & Security → System Audio Recording to grant access.");
            return 3;
        }

        logErrf("Starting SystemAudioCapture (Core Audio Process Tap)...");

        OSStatus status = createTap();
        if (status != noErr) {
            cleanup();
            return 1;
        }
        status = createAggregateDevice();
        if (status != noErr) {
            cleanup();
            return 1;
        }
        status = resolveSourceFormat();
        if (status != noErr) {
            cleanup();
            return 1;
        }
        status = setupConverter();
        if (status != noErr) {
            cleanup();
            return 1;
        }
        status = startIO();
        if (status != noErr) {
            cleanup();
            return 1;
        }

        logErrf("Capturing system audio. Press Ctrl-C to stop.");

        [[NSRunLoop currentRunLoop] run];
    }
    return 0;
}
