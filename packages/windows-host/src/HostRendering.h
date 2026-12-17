#pragma once
#include <functional>

// macOS only. Check that the default device can actually create a command queue.
bool macMetalAvailable();
void macReleaseFreeMemory();
void macInstallReopenHandler(std::function<void()> onReopen);
void macRequestUserFolderPermissionsAsync();
