#include "NeuSurface.h"
#include <QFutureWatcher>
#include <QPainter>
#include <QPainterPath>
#include <QQuickWindow>
#include <QSGImageNode>
#include <QSGNode>
#include <QSGTexture>
#include <QThreadPool>
#include <QtConcurrentRun>
#include <algorithm>
#include <array>
#include <cmath>
#include <list>
#include <mutex>
#include <utility>
#include <vector>

namespace {
constexpr size_t kMaxCachedCanonicalShadows = 64;
constexpr int kMinNinePatchCenterPx = 8;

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

void drawNinePatchImage(QPainter *painter, const QRectF &target, const QImage &image,
                        int left, int top, int right, int bottom) {
    if (image.isNull()) return;
    if ((left == 0 && top == 0 && right == 0 && bottom == 0)
        || target.width() <= left + right || target.height() <= top + bottom
        || image.width() <= left + right || image.height() <= top + bottom) {
        painter->drawImage(target, image);
        return;
    }
    const qreal tx = target.x(), ty = target.y(), tw = target.width(), th = target.height();
    const qreal iw = image.width(), ih = image.height();
    std::vector<std::pair<qreal, qreal>> dstX, srcX, dstY, srcY;
    if (left > 0 || right > 0) {
        dstX = {{tx, tx + left}, {tx + left, tx + tw - right}, {tx + tw - right, tx + tw}};
        srcX = {{0, qreal(left)}, {qreal(left), iw - right}, {iw - right, iw}};
    } else {
        dstX = {{tx, tx + tw}};
        srcX = {{0, iw}};
    }
    if (top > 0 || bottom > 0) {
        dstY = {{ty, ty + top}, {ty + top, ty + th - bottom}, {ty + th - bottom, ty + th}};
        srcY = {{0, qreal(top)}, {qreal(top), ih - bottom}, {ih - bottom, ih}};
    } else {
        dstY = {{ty, ty + th}};
        srcY = {{0, ih}};
    }
    for (size_t row = 0; row < dstY.size(); ++row) {
        const qreal dh = dstY[row].second - dstY[row].first;
        const qreal sh = srcY[row].second - srcY[row].first;
        if (dh <= 0 || sh <= 0) continue;
        for (size_t col = 0; col < dstX.size(); ++col) {
            const qreal dw = dstX[col].second - dstX[col].first;
            const qreal sw = srcX[col].second - srcX[col].first;
            if (dw <= 0 || sw <= 0) continue;
            painter->drawImage(QRectF(dstX[col].first, dstY[row].first, dw, dh),
                               image,
                               QRectF(srcX[col].first, srcY[row].first, sw, sh));
        }
    }
}

class NeuSurfaceNode final : public QSGTransformNode {
public:
    ~NeuSurfaceNode() override {
        clearSlices();
        texture.reset();
    }
    void clearSlices() {
        while (auto *child = firstChild()) {
            removeChildNode(child);
            delete child;
        }
        slices.clear();
    }
    std::unique_ptr<QSGTexture> texture;
    std::vector<QSGImageNode *> slices;
    QSize pixelSize;
    qreal dpr = 0;
    int patchX = 0;
    int patchY = 0;
    bool needsRepaint = true;
};
} // namespace

NeuSurface::NeuSurface(QQuickItem *parent) : QQuickItem(parent) {
    setAntialiasing(true);
    if (auto *win = window()) {
        m_windowVisibility = connect(win, &QWindow::visibleChanged, this, &NeuSurface::syncRenderability);
    }
    syncRenderability();
    connect(this, &QQuickItem::visibleChanged, this, &NeuSurface::syncRenderability);
    connect(this, &QQuickItem::windowChanged, this, [this](QQuickWindow *win) {
        disconnect(m_windowVisibility);
        if (win) m_windowVisibility = connect(win, &QWindow::visibleChanged, this, &NeuSurface::syncRenderability);
        syncRenderability();
    });
}

NeuSurface::~NeuSurface() {
    if (m_cancelShadows) m_cancelShadows->store(true, std::memory_order_relaxed);
}

void NeuSurface::geometryChange(const QRectF &next, const QRectF &previous) {
    QQuickItem::geometryChange(next, previous);
    if (next.size() != previous.size()) {
        m_dirtySceneNode = true;
        syncRenderability();
        update();
        requestShadows();
    }
}

void NeuSurface::itemChange(ItemChange change, const ItemChangeData &value) {
    QQuickItem::itemChange(change, value);
    if (change == ItemVisibleHasChanged || change == ItemSceneChange) {
        syncRenderability();
    }
}

void NeuSurface::releaseResources() {
    m_dirtySceneNode = true;
    m_outerShadow.reset();
    m_innerShadow.reset();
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

bool NeuSurface::canRenderContents() const {
    return isVisible() && (!window() || window()->isVisible()) && width() > 0 && height() > 0;
}

bool NeuSurface::canPrepareShadows() const {
    return canRenderContents()
        && !boundingRect().adjusted(m_margin, m_margin, -m_margin, -m_margin).isEmpty();
}

void NeuSurface::syncRenderability() {
    const bool renderable = canRenderContents();
    if (flags().testFlag(ItemHasContents) != renderable) {
        setFlag(ItemHasContents, renderable);
    }
    if (!renderable) {
        if (m_cancelShadows) m_cancelShadows->store(true, std::memory_order_relaxed);
        m_outerShadow.reset();
        m_innerShadow.reset();
        m_dirtySceneNode = true;
        update();
        return;
    }
    m_dirtySceneNode = true;
    update();
    requestShadows();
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
        if (!cancelled(*cancel) && shadowKey() == key && canPrepareShadows()) {
            auto &cache = inset ? m_innerShadow : m_outerShadow;
            cache = ShadowEntry{key, std::move(images)};
            m_dirtySceneNode = true;
            update();
        }
        requestShadows();
    });
    watcher->setFuture(QtConcurrent::run(shadowPool(), [key, inset = *inset, cancel] {
        return generateShadows(key, inset, *cancel, true);
    }));
}

struct NeuSurface::ShadowCache {
    struct Entry {
        ShadowKey key;
        bool inset;
        ShadowImages images;
    };
    std::mutex mutex;
    std::list<Entry> entries;
};

NeuSurface::ShadowCache &NeuSurface::shadowCache() {
    static ShadowCache cache;
    return cache;
}

void NeuSurface::clearShadowCache() {
    auto &cache = shadowCache();
    std::lock_guard<std::mutex> lock(cache.mutex);
    cache.entries.clear();
}

NeuSurface::ShadowImages NeuSurface::generateShadows(const ShadowKey &key, bool inset,
                                                     const std::atomic_bool &cancel, bool allowNinePatch) {
    if (cancelled(cancel) || key.size.width() <= 0 || key.size.height() <= 0
        || key.size.width() > 16384 || key.size.height() > 16384) return {};
    const auto &style = key.style;
    const QRectF fullInner = QRectF(QPointF(), key.size).adjusted(style.margin, style.margin, -style.margin, -style.margin);
    if (fullInner.isEmpty()) return {};
    const qreal effRadius = std::min({std::max(qreal(0), style.radius), fullInner.width() / 2.0, fullInner.height() / 2.0});
    const qreal offset = std::max(qreal(0.1), 4 * style.scale * style.blur);
    const int reach = static_cast<int>(std::ceil(3 * offset));
    const int corner = static_cast<int>(std::ceil(std::max(qreal(0), style.margin) + effRadius + reach + std::abs(offset) + 4));
    const int fullW = static_cast<int>(std::ceil(key.size.width()));
    const int fullH = static_cast<int>(std::ceil(key.size.height()));
    const bool patchX = allowNinePatch && fullW > 2 * corner + kMinNinePatchCenterPx;
    const bool patchY = allowNinePatch && fullH > 2 * corner + kMinNinePatchCenterPx;
    const int deltaW = patchX ? (fullW - (2 * corner + kMinNinePatchCenterPx)) : 0;
    const int deltaH = patchY ? (fullH - (2 * corner + kMinNinePatchCenterPx)) : 0;
    const QSizeF canonicalSize(key.size.width() - deltaW, key.size.height() - deltaH);
    ShadowStyle canonicalStyle = style;
    canonicalStyle.radius = effRadius;
    const ShadowKey canonicalKey{canonicalSize, canonicalStyle};

    auto &cache = shadowCache();
    if (allowNinePatch) {
        std::lock_guard<std::mutex> lock(cache.mutex);
        for (auto it = cache.entries.begin(); it != cache.entries.end(); ++it) {
            if (it->inset == inset && it->key == canonicalKey) {
                cache.entries.splice(cache.entries.begin(), cache.entries, it);
                return it->images;
            }
        }
    }

    const QSize imageSize(int(std::ceil(canonicalSize.width())), int(std::ceil(canonicalSize.height())));
    const auto shape = roundedRect(
        QRectF(QPointF(), canonicalSize).adjusted(style.margin, style.margin, -style.margin, -style.margin),
        effRadius);
    // Both layers have identical geometry; modal surfaces can suppress the outer light at paint time.
    ShadowImages built{
        gaussianShadow(imageSize, shape, -offset, offset, style.highlight, style.highlightOpacity, inset, cancel),
        gaussianShadow(imageSize, shape, offset, offset, style.shade, style.shadeOpacity * style.depth, inset, cancel),
        patchX ? corner : 0,
        patchY ? corner : 0,
        patchX ? corner : 0,
        patchY ? corner : 0,
    };
    if (allowNinePatch && !cancelled(cancel) && (!built.highlight.isNull() || !built.shade.isNull())) {
        std::lock_guard<std::mutex> lock(cache.mutex);
        cache.entries.push_front(ShadowCache::Entry{canonicalKey, inset, built});
        while (cache.entries.size() > kMaxCachedCanonicalShadows) {
            cache.entries.pop_back();
        }
    }
    return built;
}

void NeuSurface::paint(QPainter *painter) {
    paintSurface(painter, size());
}

void NeuSurface::paintSurface(QPainter *painter, const QSizeF &logicalSize, std::optional<qreal> radiusOverride) const {
    painter->setRenderHint(QPainter::Antialiasing);
    const QRectF rect = QRectF(QPointF(), logicalSize).adjusted(m_margin, m_margin, -m_margin, -m_margin);
    if (rect.isEmpty()) return;
    const qreal effRadius = radiusOverride.value_or(
        std::min({std::max(qreal(0), m_radius), rect.width() / 2.0, rect.height() / 2.0}));
    const auto base = roundedRect(rect, effRadius);
    const auto inset = shadowInset();
    const auto key = shadowKey();
    const auto drawShadows = [&](const std::optional<ShadowEntry> &cache, bool highlight) {
        // HOST-PERF-05: never calculate or wait here. During resize, reuse a
        // style-compatible frame until the new pixel-exact layers are ready.
        if (!cache || cache->key.style != key.style) return;
        const QRectF target(0, 0, std::ceil(logicalSize.width()), std::ceil(logicalSize.height()));
        const auto &imgs = cache->images;
        if (highlight && !imgs.highlight.isNull())
            drawNinePatchImage(painter, target, imgs.highlight, imgs.patchLeft, imgs.patchTop, imgs.patchRight, imgs.patchBottom);
        if (!imgs.shade.isNull())
            drawNinePatchImage(painter, target, imgs.shade, imgs.patchLeft, imgs.patchTop, imgs.patchRight, imgs.patchBottom);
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
        painter->drawPath(roundedRect(rect.adjusted(0.5, 0.5, -0.5, -0.5), std::max(qreal(0), effRadius - 0.5)));
    }
    if (m_focused) {
        painter->setPen(QPen(m_focusColor, 2));
        painter->setBrush(Qt::NoBrush);
        painter->drawPath(roundedRect(rect.adjusted(-3, -3, 3, 3), effRadius + 3));
    }
}

QSGNode *NeuSurface::updatePaintNode(QSGNode *oldNode, UpdatePaintNodeData *) {
    if (!canRenderContents() || !window()) {
        delete oldNode;
        return nullptr;
    }
    const QRectF innerRect = boundingRect().adjusted(m_margin, m_margin, -m_margin, -m_margin);
    if (innerRect.isEmpty()) {
        delete oldNode;
        return nullptr;
    }

    auto *node = static_cast<NeuSurfaceNode *>(oldNode);
    if (!node) node = new NeuSurfaceNode();

    const qreal dpr = std::max(qreal(1), window()->effectiveDevicePixelRatio());
    const int fullW = static_cast<int>(std::ceil(width()));
    const int fullH = static_cast<int>(std::ceil(height()));
    const qreal effRadius = std::min({std::max(qreal(0), m_radius), innerRect.width() / 2.0, innerRect.height() / 2.0});
    const qreal offset = std::max(qreal(0.1), 4 * m_shadowScale * m_blur);
    const int reach = static_cast<int>(std::ceil(3 * offset));
    const int corner = static_cast<int>(std::ceil(std::max(qreal(0), m_margin) + effRadius + reach + std::abs(offset) + 4));
    const int patchX = (fullW > 2 * corner + kMinNinePatchCenterPx) ? corner : 0;
    const int patchY = (fullH > 2 * corner + kMinNinePatchCenterPx) ? corner : 0;
    const int deltaW = patchX > 0 ? (fullW - (2 * corner + kMinNinePatchCenterPx)) : 0;
    const int deltaH = patchY > 0 ? (fullH - (2 * corner + kMinNinePatchCenterPx)) : 0;
    const QSizeF logicalPatchSize(width() - deltaW, height() - deltaH);
    const int logicalPatchCeilW = std::max(1, static_cast<int>(std::ceil(logicalPatchSize.width())));
    const int logicalPatchCeilH = std::max(1, static_cast<int>(std::ceil(logicalPatchSize.height())));
    const QSize texPixelSize(std::max(1, static_cast<int>(std::lround(logicalPatchCeilW * dpr))),
                             std::max(1, static_cast<int>(std::lround(logicalPatchCeilH * dpr))));

    const bool textureOutdated = m_dirtySceneNode || node->needsRepaint || !node->texture
        || node->pixelSize != texPixelSize || node->dpr != dpr
        || node->patchX != patchX || node->patchY != patchY;

    std::unique_ptr<QSGTexture> replacementTexture;
    if (textureOutdated) {
        QImage image(texPixelSize, QImage::Format_ARGB32_Premultiplied);
        if (image.isNull()) {
            delete node;
            return nullptr;
        }
        image.fill(Qt::transparent);
        {
            QPainter painter(&image);
            painter.scale(qreal(texPixelSize.width()) / logicalPatchCeilW,
                          qreal(texPixelSize.height()) / logicalPatchCeilH);
            paintSurface(&painter, logicalPatchSize, effRadius);
        }
        replacementTexture.reset(window()->createTextureFromImage(image));
        if (!replacementTexture) {
            delete node;
            return nullptr;
        }
        m_dirtySceneNode = false;
        node->needsRepaint = false;
        node->pixelSize = texPixelSize;
        node->dpr = dpr;
        node->patchX = patchX;
        node->patchY = patchY;
    }

    QSGTexture *activeTexture = replacementTexture ? replacementTexture.get() : node->texture.get();
    std::vector<std::pair<qreal, qreal>> dstX, srcX, dstY, srcY;
    if (patchX > 0) {
        const qreal sx1 = qreal(patchX) * texPixelSize.width() / logicalPatchCeilW;
        const qreal sx2 = qreal(logicalPatchCeilW - patchX) * texPixelSize.width() / logicalPatchCeilW;
        dstX = {{0, qreal(patchX)}, {qreal(patchX), qreal(fullW - patchX)}, {qreal(fullW - patchX), qreal(fullW)}};
        srcX = {{0, sx1}, {sx1, sx2}, {sx2, qreal(texPixelSize.width())}};
    } else {
        dstX = {{0, qreal(fullW)}};
        srcX = {{0, qreal(texPixelSize.width())}};
    }
    if (patchY > 0) {
        const qreal sy1 = qreal(patchY) * texPixelSize.height() / logicalPatchCeilH;
        const qreal sy2 = qreal(logicalPatchCeilH - patchY) * texPixelSize.height() / logicalPatchCeilH;
        dstY = {{0, qreal(patchY)}, {qreal(patchY), qreal(fullH - patchY)}, {qreal(fullH - patchY), qreal(fullH)}};
        srcY = {{0, sy1}, {sy1, sy2}, {sy2, qreal(texPixelSize.height())}};
    } else {
        dstY = {{0, qreal(fullH)}};
        srcY = {{0, qreal(texPixelSize.height())}};
    }

    const size_t neededSlices = dstX.size() * dstY.size();
    const bool rebuildSlices = node->slices.size() != neededSlices;
    if (rebuildSlices) {
        node->clearSlices();
        node->slices.reserve(neededSlices);
    }

    size_t idx = 0;
    for (size_t row = 0; row < dstY.size(); ++row) {
        for (size_t col = 0; col < dstX.size(); ++col) {
            QSGImageNode *slice = nullptr;
            if (rebuildSlices) {
                slice = window()->createImageNode();
                slice->setOwnsTexture(false);
                slice->setFiltering(QSGTexture::Linear);
            } else {
                slice = node->slices[idx++];
            }
            if (slice->texture() != activeTexture) {
                slice->setTexture(activeTexture);
            }
            slice->setSourceRect(QRectF(srcX[col].first, srcY[row].first,
                                        srcX[col].second - srcX[col].first,
                                        srcY[row].second - srcY[row].first));
            slice->setRect(QRectF(dstX[col].first, dstY[row].first,
                                  dstX[col].second - dstX[col].first,
                                  dstY[row].second - dstY[row].first));
            if (rebuildSlices) {
                node->appendChildNode(slice);
                node->slices.push_back(slice);
            }
        }
    }
    if (replacementTexture) {
        node->texture = std::move(replacementTexture);
    }
    return node;
}
