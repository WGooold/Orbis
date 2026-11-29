#include "HostBridgeOutput.h"
#include <QJsonArray>
#include <QJsonDocument>
#include <utility>

namespace HostBridgeOutput {
Status projectStatus(const QJsonObject &object) {
    Status status;
    status.devices = object.value("devices").toArray().toVariantList();
    // Offline status events have no running-service backend model.
    for (const auto &domain : object.value("model").toObject().value("domains").toArray()) {
        const auto row = domain.toObject();
        if (row.value("domain").toString() == "backends")
            status.backends = row.value("value").toObject().value("backends").toArray().toVariantList();
    }
    status.openClawConnection = object.value("openClawConnection").toObject().toVariantMap();
    status.activeAgentSessions = object.value("activeAgentSessions").toObject().toVariantMap();
    return status;
}

Batch decode(State state, QByteArray chunk) {
    Q_ASSERT(state.unread.isEmpty() || chunk.isEmpty());
    if (!state.unread.isEmpty()) chunk = std::exchange(state.unread, {});

    Batch result{std::move(state), {}};
    auto &next = result.next;
    qsizetype begin = 0;
    for (qsizetype lines = 0; begin < chunk.size() && lines < maxFramesPerBatch; ++lines) {
        const auto newline = chunk.indexOf('\n', begin);
        const auto end = newline < 0 ? chunk.size() : newline;
        const auto length = end - begin;
        if (!next.discarding && next.partial.size() + length > maxFrameBytes) {
            next.partial.clear();
            next.discarding = true;
            Frame rejected;
            rejected.oversized = true;
            result.frames.append(std::move(rejected));
        }
        if (!next.discarding) {
            if (newline < 0 || !next.partial.isEmpty()) next.partial.append(chunk.constData() + begin, length);
            if (newline >= 0) {
                const auto line = next.partial.isEmpty() ? QByteArray::fromRawData(chunk.constData() + begin, length)
                                                        : std::exchange(next.partial, {});
                const auto document = QJsonDocument::fromJson(line);
                if (document.isObject()) {
                    Frame frame{document.object(), {}, false};
                    if (!frame.object.contains("id") && frame.object.value("event").toString() == "status")
                        frame.status = projectStatus(frame.object);
                    result.frames.append(std::move(frame));
                }
            }
        }
        begin = end;
        if (newline >= 0) {
            next.discarding = false;
            ++begin;
        }
    }
    if (begin < chunk.size()) next.unread = chunk.mid(begin);
    return result;
}
}
