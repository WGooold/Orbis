import { paint, surface, images, url, tr, clamp, two, mono, sans } from './draw.js'
import { hero } from './metal.js'

// Normalized positions in the eight-second, 24 fps sequence. The end of
// the movable V2 shot snaps to the switch between the two V1 cameras.
const cameraCut = 120 / 192
const clipLength = 60 / 192
export const originalIn = 126 / 192
export const alignedIn = cameraCut - clipLength
export const clipCenter = (start) => 85 + (start + clipLength / 2) * 304
export function moveClip(start, dx) {
  const next = Math.round((start + dx / 304) * 192) / 192
  return Math.abs(next - alignedIn) < 0.025 ? alignedIn : clamp(next, 0, 1 - clipLength)
}
const fullRows = [331, 363, 412, 469, 514, 554]
const compactRows = [331, 349, 380, 412, 437, 461]
export function onClip(x, y, start, compact) {
  const rows = compact ? compactRows : fullRows
  const trackY = compact ? y + 67 : y
  return trackY >= rows[1] && trackY < rows[2] && Math.abs(x - clipCenter(start)) <= clipLength * 152
}

const monitor = surface(232, 144)
const frame = monitor.getContext('2d', { willReadFrequently: true })
const sequence = traces()
// The source clips have no audio stream. Draw two independent, deterministic
// amplitude envelopes for the mock mix and sample them for both VU meters.
function traces() {
  let seed = 2784
  return [1, 2].map((t) =>
    Float32Array.from({ length: 1280 }, (_, i) => {
      seed = Math.imul(48271, seed) >>> 0
      return (
        (0.17 + (0.83 * seed) / 2 ** 32) *
        (0.25 + 0.75 * Math.abs(Math.sin(i * 0.032 * t) * Math.sin((i * 0.073) / t)))
      )
    }),
  )
}
function drawFrame(c, t, start, x, y, w, h) {
  if (start != null && t >= start && t < start + clipLength) {
    // Pan from the level meters to the dial on the same model as the review sheet.
    const u = (t - start) / clipLength
    const sw = 398 - 80 * u,
      sh = (sw * h) / w
    c.fillStyle = '#e3dfd6'
    c.fillRect(x, y, w, h)
    c.drawImage(hero(), 292 + 216 * u - sw / 2, 293 + 68 * u - sh / 2, sw, sh, x, y, w, h)
    return
  }
  const img = images[t < cameraCut ? 'camera-desk.jpg' : 'studio-cmf-shot.jpg']
  const u = t < cameraCut ? t / cameraCut : (t - cameraCut) / (1 - cameraCut)
  const k = Math.min(img.width / w, img.height / h) * (0.91 + 0.09 * u)
  c.drawImage(img, (img.width - w * k) * u, (img.height - h * k) * 0.5, w * k, h * k, x, y, w, h)
}
function parade({ c, line, text, box }) {
  box(0, 64, 132, 144, '#121212')
  for (let i = 0; i <= 10; i++) {
    line(18, 70 + i * 13, 129, 70 + i * 13, '#7777', 0.6)
    text(100 - i * 10, 16, 70 + i * 13, 6.7, '#ccc', 400, 'right', mono)
  }
  const pixels = frame.getImageData(0, 0, 464, 288).data
  c.save()
  c.globalCompositeOperation = 'lighter'
  for (let ch = 0; ch < 3; ch++) {
    c.fillStyle = ['#ff28481c', '#18fb4519', '#315aff24'][ch]
    for (let y = 0; y < 288; y += 3)
      for (let x = 0; x < 464; x += 2) {
        const value = pixels[4 * (y * 464 + x) + ch]
        c.fillRect(19 + ch * 37 + x / 13, 199 - value * 0.5, 0.57, 0.68)
      }
  }
  c.restore()
}
export function premiere(canvas, s) {
  const d = paint(canvas),
    { c, line, text, box, glyph, gradient } = d,
    t = s.time
  // Reflow the panel and track rows above the input deck instead of
  // scaling the desktop vertically or hiding the current edit point.
  const height = canvas.height / 2,
    compact = height === 409,
    top = compact ? 203 : 270
  const blue = '#53afff',
    pale = '#e5e5e5',
    mute = '#aeaeae'
  const f = 24 * 71 + 8 + Math.floor(t * 192),
    code = `00:01:${two(Math.floor(f / 24) % 60)}:${two(f % 24)}`
  box(0, 0, 396, 584, '#222')
  box(0, 0, 396, 33, '#141414')
  c.drawImage(images[url(2)], 34, 8, 18, 18)
  text(tr('导入       编辑       导出', 'Import      Edit      Export'), 65, 17, 11, pale, 530)
  line(108, 30, 135, 30, blue, 2)
  text('Orbis_Studio.prproj', 382, 17, 10, mute, 450, 'right', mono)
  text(tr('示波器 · RGB 分量', 'Lumetri · RGB Parade'), 8, 49, 10, pale, 550)
  glyph('menu', 121, 49, 11)
  text(tr('节目：Studio_01', 'Program: Studio_01'), 143, 49, 10.5, pale, 550)
  glyph('menu', 256, 49, 11)
  text('dB', 380, 49, 9, mute, 450, 'center', mono)
  line(142, 60, 266, 60, pale, 0.9)
  line(133, 34, 133, top, '#111', 2)
  drawFrame(frame, t, s.start, 0, 0, 464, 288)
  if (compact) {
    c.drawImage(monitor, 138, 64, 232, 124)
    text(code, 138, 195, 9, blue, 550, 'left', mono)
  } else c.drawImage(monitor, 138, 64, 232, 144)
  c.save()
  if (compact) {
    c.translate(0, 9)
    c.scale(1, 0.86)
  }
  parade(d)
  for (let i = 0; i < 2; i++) {
    const a = sequence[i][Math.floor(t * 1279)],
      height = 52 + a * 89
    box(375 + i * 6, 64, 4, 144, '#151515')
    box(375 + i * 6, 208 - height, 4, height, gradient(0, 64, 0, 208, '#ff5347', '#eff553', '#2ae76f', '#2aa955'))
    for (let j = 0; j < 36; j++) line(375 + i * 6, 64 + 4 * j, 379 + i * 6, 64 + 4 * j, '#1117', 0.7)
  }
  for (let i = 0; i <= 4; i++) text(i ? -i * 6 : 0, 395, 68 + 34 * i, 6, mute, 450, 'right', mono)
  c.restore()
  if (!compact) {
    text('Rec.709', 9, 221, 9, mute)
    text('8 bit', 91, 221, 9, mute)
    text(code, 141, 221, 11, blue, 530, 'left', mono)
    text(tr('适合', 'Fit'), 237, 221, 9, mute)
    glyph('down', 265, 221, 10)
    text('1/2', 286, 221, 9, mute)
    glyph('tool', 315, 221, 12)
    text('00:01:19:08', 391, 221, 9, mute, 450, 'right', mono)
    line(141, 235, 389, 235, '#707070', 2)
    box(140 + t * 246, 231, 5, 8, blue)
    ;['undo', 'section', 'replay', 'down', 'play', 'up', 'frame', 'cam', 'more'].forEach((id, i) => {
      const play = id === 'play'
      glyph(play && s.preview ? 'pause' : id, 151 + i * 28, 254, 14, play ? blue : pale, play)
    })
  }
  c.save()
  c.translate(0, top - 270)
  box(0.8, 270, 394, height - top - 2, null, 3, '#408fdd', 1.4)
  text('Studio_01', 10, 287, 11, pale, 550)
  glyph('menu', 81, 287, 12)
  line(10, 299, 89, 299, pale)
  text(code, 108, 287, 12, blue, 520, 'left', mono)
  const onV2 = t >= s.start && t < s.start + clipLength
  const yellow = '#ffd364'
  const label = onV2 ? tr('V2  特写', 'V2  Cutaway') : tr('V1  主机位', 'V1  Studio')
  text(label, 222, 287, 11, onV2 ? yellow : blue, 600)
  glyph('cut', 354, 287, 16, blue)
  glyph('tool', 379, 287, 14)
  box(4, 306, 76, 21, '#292929')
  glyph('move', 16, 316, 14, blue)
  glyph('axes', 38, 316, 14)
  glyph('cut', 59, 316, 14, blue)
  for (let i = 0; i < 32; i++) {
    const x = 85 + i * 9.5
    line(x, 327, x, i % 4 ? 323 : 319, '#aaa', 0.7)
    if (i % 8 === 0) text(`01:${11 + i / 4}:00`, x, 311, 8, mute, 500, 'left', mono)
  }
  line(85, 327, 389, 327, '#dcb23e', 1.5)
  const titles = tr(
    ['调色层', '特写画面', '主机位', '人声旁白', '环境音'],
    ['Lumetri', 'Cutaway', 'Studio', 'Voice', 'Room'],
  )
  const colors = ['#ba86d7', '#7cbdbf', '#81aee3', '#6dbe96', '#5ca689']
  const cuts = [
    [0.08, 0.65, 1],
    [s.start, s.start + clipLength],
    [0, cameraCut, 1],
    [0, 0.21, 0.49, 0.72, 1],
    [0, 0.57, 1],
  ]
  const levels = compact ? compactRows : fullRows
  titles.forEach((name, i) => {
    const y = levels[i],
      h = levels[i + 1] - y - 2
    line(6, y - 1, 390, y - 1, '#111', 1.2)
    box(5, y, 77, h, '#303030')
    box(8, y + 4, 21, 15, '#3b6892', 2)
    text(i < 3 ? 'V' + (3 - i) : 'A' + (i - 2), 18, y + 12, 9.5, pale, 600, 'center', mono)
    glyph('lock', 42, y + 12, 11)
    glyph(i < 3 ? 'eye' : 'speaker', 64, y + 12, 13)
    if (i > 0 && h >= 35) text(name, 11, y + h - 10, 9, mute)
    if (i === 1 && s.moving) {
      const from = clipCenter(s.from) - clipLength * 152
      box(from, y, clipLength * 304, h, '#ffffff12', 3, '#ffffff6b')
    }
    cuts[i].slice(1).forEach((end, j) => {
      const start = cuts[i][j],
        x = 85 + start * 304,
        w = (end - start) * 304 - 1
      box(x, y, w, h, colors[i], 2)
      text(name, x + 4, y + 8, 8.5, '#132730', 560, 'left', sans, w - 8)
      if (i === 1 || i === 2) {
        const n = Math.max(1, Math.round(w / 33)),
          gap = compact ? 12 : 16
        for (let k = 0; k < n; k++)
          drawFrame(
            c,
            start + ((end - start) * k) / n,
            i === 1 ? start : null,
            x + (k * w) / n,
            y + gap,
            w / n,
            h - gap - 3,
          )
      }
      if (i === 1) {
        box(x, y, w, h, null, 2, yellow, s.moving ? 3 : 2)
        for (let k = 0; k < 3; k++) line(x + w - 8 - k * 3, y + 5, x + w - 8 - k * 3, y + 11, '#132730')
        if (s.moving) {
          const frames = Math.round((s.start - s.from) * 192)
          const delta = `${frames < 0 ? '−' : '+'}${two(Math.floor(Math.abs(frames) / 24))}:${two(Math.abs(frames) % 24)}`
          box(x + w / 2 - 33, y - 27, 66, 22, '#171717', 4, yellow)
          text(delta, x + w / 2, y - 16, 12, yellow, 600, 'center', mono)
          if (s.start === alignedIn) line(x + w, y, x + w, levels[3], yellow, 2)
        }
      }
      if (i >= 3) {
        const mid = y + 15 + (h - 15) * 0.5
        for (let k = 0; k < w; k += 0.5) {
          const level = sequence[i - 3][Math.floor((k + x - 85) * 4.2)] * (h - 14) * 0.52
          line(x + k, mid - level, x + k, mid + level, '#113e36', 0.65)
        }
        line(x, mid, x + w, mid, '#d2efe5', 0.6)
      }
    })
  })
  const x = 85 + 304 * t
  if (s.cut != null) {
    const mark = 85 + 304 * s.cut
    line(mark, levels[2], mark, levels[3] - 3, '#101010', 3)
    line(mark + 1, levels[2], mark + 1, levels[3] - 3, '#fbe5b1', 1.4)
  }
  line(x, 324, x, levels[5] + 2, blue, 1.55)
  box(x - 5, 315, 10, 10, blue, 2)
  line(x - 4, 324, x, 328, blue, 2)
  line(x + 4, 324, x, 328, blue, 2)
  c.restore()
  box(11, height - 15, 373, 6, '#161616', 4)
  box(40, height - 15, 235, 6, '#868686', 4)
}
