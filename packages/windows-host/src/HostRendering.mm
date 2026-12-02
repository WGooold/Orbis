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
