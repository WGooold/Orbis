#include "NeuSurface.h"
#include <QFutureWatcher>
#include <QPainter>
#include <QPainterPath>
#include <QQuickWindow>
#include <QThreadPool>
#include <QtConcurrentRun>
#include <algorithm>
#include <array>
#include <cmath>
#include <vector>

namespace {
QThreadPool *shadowPool() {
    static auto pool = [] {
        auto worker = std::make_unique<QThreadPool>();
        worker->setMaxThreadCount(2);
        return worker;
    }();
    return pool.get();
}

bool cancelled(const std::atomic_bool &flag) { return flag.load(std::memory_order_relaxed); }

QPainterPath roundedRect(const QRectF &rect, qreal radius) {
    QPainterPath path;
    path.addRoundedRect(rect, radius, radius);
    return path;
}

QImage gaussianShadow(const QSize &size, const QPainterPath &shape, qreal offset,
                      qreal sigma, const QColor &color, qreal opacity, bool inset,
                      const std::atomic_bool &cancel) {
    if (cancelled(cancel) || !std::isfinite(sigma) || sigma > 64 || !std::isfinite(opacity)) return {};
    const int reach = static_cast<int>(std::ceil(3 * sigma));
    const int padding = reach + static_cast<int>(std::ceil(std::abs(offset))) + 1;
    const int width = size.width() + 2 * padding;
    const int height = size.height() + 2 * padding;
    if (qint64(width) * height > 8 * 1024 * 1024) return {};
    QImage mask(width, height, QImage::Format_ARGB32_Premultiplied);
    if (mask.isNull()) return {};
    mask.fill(Qt::transparent);
    {
        QPainter painter(&mask);
        painter.setRenderHint(QPainter::Antialiasing);
        painter.fillPath(shape.translated(padding + offset, padding + offset), Qt::white);
    }

    std::vector<float> kernel(2 * reach + 1);
    float sum = 0;
    for (int i = -reach; i <= reach; ++i) {
        const float value = std::exp(-float(i * i) / float(2 * sigma * sigma));
        kernel[i + reach] = value;
        sum += value;
    }
    for (float &value : kernel) value /= sum;

    // Two one-dimensional convolutions blur the silhouette without contour bands.
    std::vector<float> horizontal(size_t(width) * height);
    for (int y = 0; y < height; ++y) {
        if (cancelled(cancel)) return {};
        const auto *row = reinterpret_cast<const QRgb *>(mask.constScanLine(y));
        for (int x = 0; x < width; ++x) {
            // The rounded silhouette is convex: fully covered kernel endpoints
            // imply a fully covered interval. Avoid convolving the large flat interior.
            if (x >= reach && x + reach < width && qAlpha(row[x - reach]) == 255 && qAlpha(row[x + reach]) == 255) {
                horizontal[size_t(y) * width + x] = 255;
                continue;
            }
            float alpha = 0;
            for (int k = -reach; k <= reach; ++k) {
                const int sample = x + k;
                if (sample >= 0 && sample < width) alpha += kernel[k + reach] * qAlpha(row[sample]);
            }
            horizontal[size_t(y) * width + x] = alpha;
        }
    }

    QImage base;
    if (inset) {
        base = QImage(size, QImage::Format_ARGB32_Premultiplied);
        if (base.isNull()) return {};
        base.fill(Qt::transparent);
        QPainter painter(&base);
        painter.setRenderHint(QPainter::Antialiasing);
        painter.fillPath(shape, Qt::white);
    }

    // Most pixels are in the fully covered interior. Use the same quantized
    // premultiplied colors as the edge path without per-pixel color conversion.
    std::array<QRgb, 256> palette;
    const int red = color.red(), green = color.green(), blue = color.blue();
    const auto quantize = [opacity](float coverage) { return std::clamp(int(std::lround(coverage * opacity)), 0, 255); };
    for (int alpha = 0; alpha < int(palette.size()); ++alpha)
        palette[alpha] = qRgba(red * alpha / 255, green * alpha / 255, blue * alpha / 255, alpha);
    const auto interior = inset ? QRgb(0) : palette[quantize(255)];
    QImage result(size, QImage::Format_ARGB32_Premultiplied);
    if (result.isNull()) return {};
    for (int y = 0; y < size.height(); ++y) {
        if (cancelled(cancel)) return {};
        auto *pixels = reinterpret_cast<QRgb *>(result.scanLine(y));
        const auto *basePixels = inset ? reinterpret_cast<const QRgb *>(base.constScanLine(y)) : nullptr;
        for (int x = 0; x < size.width(); ++x) {
            if (inset && qAlpha(basePixels[x]) == 0) { pixels[x] = 0; continue; }
            if (horizontal[size_t(y + padding - reach) * width + x + padding] >= 254.999f &&
                horizontal[size_t(y + padding + reach) * width + x + padding] >= 254.999f) {
                pixels[x] = interior;
                continue;
            }
            float blurred = 0;
            for (int k = -reach; k <= reach; ++k)
                blurred += kernel[k + reach] * horizontal[size_t(y + padding + k) * width + x + padding];
            const float coverage = inset ? qAlpha(basePixels[x]) * (1 - blurred / 255.f) : blurred;
            pixels[x] = palette[quantize(coverage)];
        }
    }
    return result;
}
}

NeuSurface::NeuSurface(QQuickItem *parent) : QQuickPaintedItem(parent) {
    setAntialiasing(true);
    connect(this, &QQuickItem::visibleChanged, this, &NeuSurface::requestShadows);
    connect(this, &QQuickItem::windowChanged, this, [this](QQuickWindow *window) {
        disconnect(m_windowVisibility);
        if (window) m_windowVisibility = connect(window, &QWindow::visibleChanged, this, &NeuSurface::requestShadows);
        requestShadows();
    });
}

NeuSurface::~NeuSurface() {
    if (m_cancelShadows) m_cancelShadows->store(true, std::memory_order_relaxed);
}

void NeuSurface::geometryChange(const QRectF &next, const QRectF &previous) {
    QQuickPaintedItem::geometryChange(next, previous);
    if (next.size() != previous.size()) requestShadows();
}

qreal NeuSurface::effectiveRelief() const {
    return std::isfinite(m_relief) ? std::clamp(m_relief, qreal(-1), qreal(1)) : (m_inset ? -1 : 1);
}

NeuSurface::ShadowKey NeuSurface::shadowKey() const {
    return {size(), {m_radius, m_margin, m_depth, m_blur, m_shadowScale, m_highlightColor, m_shadeColor,
                     m_highlightOpacity, m_shadeOpacity}};
}

std::optional<bool> NeuSurface::shadowInset() const {
    const auto relief = effectiveRelief();
    if (m_flat || relief == 0 || (relief > 0 && !m_outerShadowEnabled)) return std::nullopt;
    return relief < 0;
}

bool NeuSurface::canPrepareShadows() const {
    return isVisible() && (!window() || window()->isVisible()) && width() > 0 && height() > 0
        && !boundingRect().adjusted(m_margin, m_margin, -m_margin, -m_margin).isEmpty();
}

bool NeuSurface::hasCurrentShadows() const {
    const auto inset = shadowInset();
    if (!inset) return true;
    const auto &cache = *inset ? m_innerShadow : m_outerShadow;
    return cache && cache->key == shadowKey();
}

void NeuSurface::requestShadows() {
    if (m_cancelShadows) {
        if (!canPrepareShadows() || m_preparingKey != shadowKey())
            m_cancelShadows->store(true, std::memory_order_relaxed);
        return;
    }
    if (m_shadowQueued || !canPrepareShadows() || hasCurrentShadows()) return;
    // A layout or palette change may set several properties in one UI turn.
    m_shadowQueued = true;
    QMetaObject::invokeMethod(this, &NeuSurface::startShadows, Qt::QueuedConnection);
}

void NeuSurface::startShadows() {
    m_shadowQueued = false;
    const auto inset = shadowInset();
    if (!inset || !canPrepareShadows() || m_cancelShadows || hasCurrentShadows()) return;
    const auto key = shadowKey();
    m_preparingKey = key;
    auto cancel = m_cancelShadows = std::make_shared<std::atomic_bool>(false);
    auto *watcher = new QFutureWatcher<ShadowImages>(this);
    connect(watcher, &QFutureWatcher<ShadowImages>::finished, this, [this, watcher, key, inset = *inset, cancel] {
        auto images = watcher->result(); // Already finished; no render- or UI-thread wait.
        watcher->deleteLater();
        m_cancelShadows.reset();
        m_preparingKey.reset();
        if (!cancelled(*cancel) && shadowKey() == key) {
            auto &cache = inset ? m_innerShadow : m_outerShadow;
            cache = ShadowEntry{key, std::move(images)};
            update();
        }
        requestShadows();
    });
    watcher->setFuture(QtConcurrent::run(shadowPool(), [key, inset = *inset, cancel] {
        return generateShadows(key, inset, *cancel);
    }));
}

NeuSurface::ShadowImages NeuSurface::generateShadows(const ShadowKey &key, bool inset,
                                                     const std::atomic_bool &cancel) {
    if (cancelled(cancel) || key.size.width() > 16384 || key.size.height() > 16384) return {};
    const auto &style = key.style;
    const QSize imageSize(int(std::ceil(key.size.width())), int(std::ceil(key.size.height())));
    const auto shape = roundedRect(QRectF(QPointF(), key.size).adjusted(style.margin, style.margin, -style.margin, -style.margin), style.radius);
    const qreal offset = std::max(qreal(0.1), 4 * style.scale * style.blur);
    // Both layers have identical geometry; modal surfaces can suppress the outer light at paint time.
    return {gaussianShadow(imageSize, shape, -offset, offset, style.highlight, style.highlightOpacity, inset, cancel),
            gaussianShadow(imageSize, shape, offset, offset, style.shade, style.shadeOpacity * style.depth, inset, cancel)};
}

void NeuSurface::paint(QPainter *painter) {
    painter->setRenderHint(QPainter::Antialiasing);
    const QRectF rect = boundingRect().adjusted(m_margin, m_margin, -m_margin, -m_margin);
    if (rect.isEmpty()) return;
    const auto base = roundedRect(rect, m_radius);
    const auto inset = shadowInset();
    const auto key = shadowKey();
    const auto drawShadows = [&](const std::optional<ShadowEntry> &cache, bool highlight) {
        // HOST-PERF-05: never calculate or wait here. During resize, reuse a
        // style-compatible frame until the new pixel-exact layers are ready.
        if (!cache || cache->key.style != key.style) return;
        const QRectF target(0, 0, std::ceil(key.size.width()), std::ceil(key.size.height()));
        if (highlight && !cache->images.highlight.isNull()) painter->drawImage(target, cache->images.highlight);
        if (!cache->images.shade.isNull()) painter->drawImage(target, cache->images.shade);
    };
    const auto relief = effectiveRelief();
    if (inset && !*inset) {
        painter->setOpacity(relief);
        drawShadows(m_outerShadow, m_outerHighlightEnabled);
        painter->setOpacity(1);
    }
    painter->fillPath(base, m_surface);
    if (inset && *inset) {
        painter->setOpacity(-relief);
        drawShadows(m_innerShadow, true);
        painter->setOpacity(1);
    }
    if (m_outlined) {
        painter->setPen(QPen(m_outlineColor, 1));
        painter->setBrush(Qt::NoBrush);
        painter->drawPath(roundedRect(rect.adjusted(0.5, 0.5, -0.5, -0.5), std::max(qreal(0), m_radius - 0.5)));
    }
    if (m_focused) {
        painter->setPen(QPen(m_focusColor, 2));
        painter->setBrush(Qt::NoBrush);
        painter->drawPath(roundedRect(rect.adjusted(-3, -3, 3, 3), m_radius + 3));
    }
}
