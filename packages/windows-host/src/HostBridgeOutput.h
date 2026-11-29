#pragma once

#include <QByteArray>
#include <QJsonObject>
#include <QList>
#include <QVariant>
#include <optional>

namespace HostBridgeOutput {
inline constexpr qsizetype readChunkBytes = 64 * 1024;
inline constexpr qsizetype maxFrameBytes = 4 * 1024 * 1024;
inline constexpr qsizetype maxFramesPerBatch = 16;

struct Status {
    QVariantList devices, backends;
    QVariantMap openClawConnection, activeAgentSessions;
};
Status projectStatus(const QJsonObject &object);

struct State {
    QByteArray partial;
    QByteArray unread;
    bool discarding = false;
};
struct Frame {
    QJsonObject object;
    std::optional<Status> status;
    bool oversized = false;
};
struct Batch {
    State next;
    QList<Frame> frames;
};

// HOST-PERF-04: pure worker operation. When `state.unread` is non-empty, drain
// it before reading another chunk. Oversize is signalled once per rejected line.
Batch decode(State state, QByteArray chunk);
}
