#pragma once

#include <QString>
#include <QStringList>

QStringList pickMacDirectoriesModal(const QString &title, const QString &initialPath);
bool revealInMacFinder(const QString &path);
