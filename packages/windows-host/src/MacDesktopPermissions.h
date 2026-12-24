#pragma once

#include <QString>
#include <QUrl>

struct MacDesktopPermissionStatus {
    bool screenRecording = false;
    bool accessibility = false;
    bool operator==(const MacDesktopPermissionStatus &other) const = default;
};

inline QUrl macDesktopPermissionSettingsUrl(const QString &kind) {
    if (kind == QLatin1String("screenRecording")) {
        return QUrl(QStringLiteral("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"));
    }
    if (kind == QLatin1String("accessibility")) {
        return QUrl(QStringLiteral("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"));
    }
    return {};
}

#ifdef Q_OS_MACOS
MacDesktopPermissionStatus queryMacDesktopPermissions();
bool requestAndOpenMacDesktopPermissionSettings(const QString &kind);
#else
inline MacDesktopPermissionStatus queryMacDesktopPermissions() {
    return {true, true};
}
inline bool requestAndOpenMacDesktopPermissionSettings(const QString &) {
    return false;
}
#endif
