#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#include "MacDesktopPermissions.h"

MacDesktopPermissionStatus queryMacDesktopPermissions() {
    @autoreleasepool {
        MacDesktopPermissionStatus status;
        status.screenRecording = CGPreflightScreenCaptureAccess();
        status.accessibility = AXIsProcessTrusted();
        return status;
    }
}

bool requestAndOpenMacDesktopPermissionSettings(const QString &kind) {
    @autoreleasepool {
        const QUrl url = macDesktopPermissionSettingsUrl(kind);
        if (!url.isValid()) {
            return false;
        }
        if (kind == QLatin1String("screenRecording")) {
            if (!CGPreflightScreenCaptureAccess()) {
                CGRequestScreenCaptureAccess();
            }
        } else if (kind == QLatin1String("accessibility")) {
            if (!AXIsProcessTrusted()) {
                NSDictionary *options = @{(__bridge id)kAXTrustedCheckOptionPrompt: @YES};
                AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
            }
        }
        NSURL *nsUrl = [NSURL URLWithString:url.toString().toNSString()];
        if (nsUrl == nil) {
            return false;
        }
        return [[NSWorkspace sharedWorkspace] openURL:nsUrl];
    }
}
