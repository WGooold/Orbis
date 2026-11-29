#include "HostRendering.h"
#import <Metal/Metal.h>

bool macMetalAvailable() {
    @autoreleasepool {
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        return [device newCommandQueue] != nil;
    }
}
