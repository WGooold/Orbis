#import <AppKit/AppKit.h>
#include "FolderPickerMac.h"

QStringList pickMacDirectoriesModal(const QString &title, const QString &initialPath) {
    @autoreleasepool {
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        [panel setCanChooseFiles:NO];
        [panel setCanChooseDirectories:YES];
        [panel setAllowsMultipleSelection:YES];
        [panel setCanCreateDirectories:YES];
        [panel setResolvesAliases:YES];
        if (!title.isEmpty()) {
            NSString *nsTitle = title.toNSString();
            [panel setTitle:nsTitle];
            [panel setMessage:nsTitle];
        }
        [panel setPrompt:@"选择目录"];
        if (!initialPath.isEmpty()) {
            [panel setDirectoryURL:[NSURL fileURLWithPath:initialPath.toNSString() isDirectory:YES]];
        }
        QStringList result;
        if ([panel runModal] == NSModalResponseOK) {
            for (NSURL *url in [panel URLs]) {
                if ([url isFileURL]) {
                    NSString *p = [url path];
                    if (p != nil && [p length] > 0) {
                        const QString trimmed = QString::fromNSString(p).trimmed();
                        if (!trimmed.isEmpty() && !result.contains(trimmed)) {
                            result.append(trimmed);
                        }
                    }
                }
            }
        }
        return result;
    }
}

bool revealInMacFinder(const QString &path) {
    @autoreleasepool {
        const QString trimmed = path.trimmed();
        if (trimmed.isEmpty()) return false;
        NSURL *url = [NSURL fileURLWithPath:trimmed.toNSString()];
        if (!url) return false;
        [[NSWorkspace sharedWorkspace] activateFileViewerSelectingURLs:@[url]];
        return true;
    }
}
