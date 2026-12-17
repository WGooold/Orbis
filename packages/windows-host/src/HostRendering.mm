#include "HostRendering.h"
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#include <malloc/malloc.h>
#include <utility>

@interface OrbisReopenTarget : NSObject
@property(nonatomic, copy) void (^callback)(void);
- (void)handleReopen:(NSAppleEventDescriptor *)event withReplyEvent:(NSAppleEventDescriptor *)reply;
@end

@implementation OrbisReopenTarget
- (void)handleReopen:(NSAppleEventDescriptor *)event withReplyEvent:(NSAppleEventDescriptor *)reply {
    (void)event;
    (void)reply;
    if (self.callback) self.callback();
}
@end

bool macMetalAvailable() {
    @autoreleasepool {
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        return [device newCommandQueue] != nil;
    }
}

void macReleaseFreeMemory() {
    malloc_zone_pressure_relief(nullptr, 0);
}

void macInstallReopenHandler(std::function<void()> onReopen) {
    @autoreleasepool {
        static OrbisReopenTarget *target = nil;
        target = [[OrbisReopenTarget alloc] init];
        auto handler = std::move(onReopen);
        target.callback = ^{
            [NSApp activateIgnoringOtherApps:YES];
            if (handler) handler();
        };
        [[NSAppleEventManager sharedAppleEventManager]
            setEventHandler:target
                andSelector:@selector(handleReopen:withReplyEvent:)
              forEventClass:kCoreEventClass
                 andEventID:kAEReopenApplication];
    }
}

void macRequestUserFolderPermissionsAsync() {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        @autoreleasepool {
            NSFileManager *fm = [NSFileManager defaultManager];
            NSArray<NSNumber *> *dirs = @[
                @(NSDesktopDirectory),
                @(NSDownloadsDirectory),
                @(NSDocumentDirectory)
            ];
            for (NSNumber *dir in dirs) {
                NSURL *url = [fm URLForDirectory:(NSSearchPathDirectory)dir.unsignedIntegerValue
                                        inDomain:NSUserDomainMask
                               appropriateForURL:nil
                                          create:NO
                                           error:nil];
                if (url != nil) {
                    // Probing each TCC-protected folder once off the main thread triggers
                    // the native macOS permission dialog on first launch and returns
                    // immediately once the user has granted or denied access.
                    (void)[fm contentsOfDirectoryAtURL:url
                            includingPropertiesForKeys:nil
                                               options:NSDirectoryEnumerationSkipsHiddenFiles
                                                 error:nil];
                }
            }
            NSArray<NSURL *> *volumes = [fm mountedVolumeURLsIncludingResourceValuesForKeys:@[
                NSURLVolumeIsRemovableKey,
                NSURLVolumeIsInternalKey
            ] options:NSVolumeEnumerationSkipHiddenVolumes];
            for (NSURL *vol in volumes) {
                NSNumber *isRemovable = nil;
                NSNumber *isInternal = nil;
                [vol getResourceValue:&isRemovable forKey:NSURLVolumeIsRemovableKey error:nil];
                [vol getResourceValue:&isInternal forKey:NSURLVolumeIsInternalKey error:nil];
                if ((isRemovable && isRemovable.boolValue) || (isInternal && !isInternal.boolValue)) {
                    (void)[fm contentsOfDirectoryAtURL:vol
                            includingPropertiesForKeys:nil
                                               options:NSDirectoryEnumerationSkipsHiddenFiles
                                                 error:nil];
                    break;
                }
            }
        }
    });
}
