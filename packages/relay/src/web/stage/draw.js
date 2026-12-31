export const root = document.getElementById('stage')
export const $ = (selector) => root.querySelector(selector)
export const tr = (zh, en) => ((root.lang || document.documentElement.lang) === 'en' ? en : zh)
export const clamp = (v, min = 0, max = 1) => Math.max(min, Math.min(v, max))
export const two = (v) => String(v).padStart(2, '0')
export const files = ['figma.svg', 'blender.svg', 'premiere.svg', 'excel.svg', 'xcode.png', 'cursor.svg']
export const apps = ['Figma', 'Blender', 'Premiere Pro', 'Excel', 'Xcode · Cursor']
const assetBase = new URL('./assets/', import.meta.url)
export const asset = (name) => new URL(name, assetBase).href
export const url = (i) => asset(`app-${files[i]}`)
export const images = {}
export function loadImages() {
  return Promise.all(
    [
      ...files.map((_, i) => url(i)),
      'camera-desk.jpg',
      'studio-cmf-shot.jpg',
      'orbis-icon.png',
    ].map((src) => {
      const img = new Image()
      images[src] = img
      img.src = asset(src)
      return img.decode()
    }),
  )
}
const paths = {
  moon: 'M21 14a9.5 9.5 0 0 1-11-11 9.5 9.5 0 1 0 11 11Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  github:
    'M12 1a11 11 0 0 0-3.48 21.44c.55.1.76-.24.76-.54v-2.06c-3.1.69-3.76-1.32-3.76-1.32-.5-1.27-1.23-1.6-1.23-1.6-1-.68.08-.67.08-.67 1.1.07 1.68 1.12 1.68 1.12.99 1.69 2.58 1.2 3.22.92.1-.71.38-1.19.7-1.47-2.47-.28-5.08-1.24-5.08-5.48 0-1.21.43-2.2 1.14-2.98-.12-.28-.5-1.41.1-2.94 0 0 .93-.3 3.04 1.14a10.6 10.6 0 0 1 5.58 0c2.11-1.44 3.04-1.14 3.04-1.14.6 1.53.22 2.66.1 2.94.72.78 1.14 1.77 1.14 2.98 0 4.25-2.61 5.19-5.1 5.47.4.35.76 1.04.76 2.09v3c0 .3.21.65.77.54A11 11 0 0 0 12 1Z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  play: 'M6 3v18l14-9Z',
  pause: 'M5 3h5v18H5zm9 0h5v18h-5z',
  replay: 'M4 5v6h6M4 11a8 8 0 1 1 2 7',
  compare: 'M12 2v20M8 5H3v14h5m8 0h5V5h-5',
  menu: 'M4 6h16M4 12h16M4 18h16',
  up: 'm6 15 6-6 6 6',
  next: 'm9 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  close: 'M6 6l12 12M6 18 18 6',
  check: 'm4 12 5 5L20 6',
  more: 'M4 12h.5m7.25 0h.5m7.25 0h.5',
  keyboard:
    'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM6 9h.25M10 9h.25M14 9h.25M18 9h.25M6 12h.25M10 12h.25M14 12h.25M18 12h.25M8 15h8',
  mic: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 10v1a7 7 0 0 0 14 0v-1m-7 8v4m-3 0h6',
  folder: 'M2 6q0-2 2-2h6l2 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2ZM2 10h20',
  screen: 'M2 4h20v13H2zM8 21h8m-4-4v4',
  cam: 'M4 7h3l2-3h6l2 3h3q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V9q0-2 2-2M16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  undo: 'M9 4 3 10l6 6m-6-6h12a5 5 0 0 1 0 10h-4',
  copy: 'M8 3h12v15H8ZM4 7v14h11',
  paste: 'M9 5H5v16h14V5h-4M9 3h6v4H9Z',
  right: 'M5 9a7 7 0 0 1 14 0v6a7 7 0 0 1-14 0ZM12 2v9h7M15 5v4m2-3v3',
  middle: 'M7 10a5 5 0 0 1 10 0v4a5 5 0 0 1-10 0ZM12 9v5m-2-11 2-2 2 2m-4 18 2 2 2-2',
  upload: 'M9 5H5v16h14V5h-4M9 3h6v4H9Zm3 15v-7m-3 3 3-3 3 3',
  move: 'M4 2l16 12-8 1-4 7Z',
  frame: 'M7 2v20M17 2v20M2 7h20M2 17h20',
  section: 'M3 3h18v18H3zM3 9h6V3',
  pen: 'M3 3l4 13 7 3 5-5-3-7zM3 3l8 8m0 0a1 1 0 1 0 2 2 1 1 0 0 0-2-2m2 8 2 2 6-6-2-2',
  text: 'M4 6V3h16v3M12 3v18m-4 0h8',
  resources: 'M3 4h7v7H3zM3 14h7v7H3zm11 0h7v7h-7zm3-12 5 5-5 5-5-5Z',
  dev: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  layers: 'm3 8 9-5 9 5-9 5zm0 4 9 5 9-5m-18 4 9 5 9-5',
  split: 'M3 4h18v16H3ZM9 4v16',
  search: 'M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0m-2 4 7 7',
  axes: 'M12 2v20M2 12h20M9 5l3-3 3 3M5 9l-3 3 3 3m14-6 3 3-3 3m-10 4 3 3 3-3',
  cube: 'm3 7 9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5m-9 5v10',
  eye: 'M2 12Q12-3 22 12 12 27 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  world: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2q-9 10 0 20 9-10 0-20',
  tool: 'M14 4a5 5 0 0 0-2 6L3 19l2 2 9-9a5 5 0 0 0 7-6l-4 3-3-3z',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3',
  file: 'M5 2h9l5 5v15H5ZM14 2v6h5M8 12h8m-8 4h6',
  cut: 'M4 15 14 4l6 5-10 11zM7 7l10 10',
  speaker: 'M3 9h4l5-4v14l-5-4H3zm13-1q5 4 0 8m2-11q8 7 0 14',
  save: 'M3 3h14l4 4v14H3ZM8 3v6h8V3M7 21v-8h10v8',
}
export function icon(id) {
  const fill = ['play', 'pause', 'github'].includes(id)
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${fill ? 'currentColor' : 'none'}" stroke="${fill ? 'none' : 'currentColor'}" stroke-width="${id === 'more' ? 3.5 : 1.8}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[id]}"/></svg>`
}
const glyphs = Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, new Path2D(v)]))
export const mono = 'Menlo,Consolas,monospace'
export const sans = 'Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
export function surface(w = 396, h = 584, dpi = 2) {
  const canvas = document.createElement('canvas')
  canvas.width = w * dpi
  canvas.height = h * dpi
  return canvas
}
export function paint(canvas, scale = 2) {
  const c = canvas.getContext('2d')
  c.setTransform(scale, 0, 0, scale, 0, 0)
  c.lineJoin = 'round'
  c.lineCap = 'round'
  c.textBaseline = 'middle'
  function box(x, y, w, h, color, r = 0, stroke, lw = 1) {
    c.beginPath()
    c.roundRect(x, y, w, h, r)
    if (color) {
      c.fillStyle = color
      c.fill()
    }
    if (stroke) {
      c.strokeStyle = stroke
      c.lineWidth = lw
      c.stroke()
    }
  }
  function line(x, y, u, v, color = '#444', lw = 1) {
    c.beginPath()
    c.moveTo(x, y)
    c.lineTo(u, v)
    c.strokeStyle = color
    c.lineWidth = lw
    c.stroke()
  }
  function text(str, x, y, size = 10, color = '#ddd', weight = 400, align = 'left', font = sans, width = 1000) {
    c.fillStyle = color
    c.font = `${weight} ${size}px ${font}`
    c.textAlign = align
    c.fillText(str, x, y, width)
  }
  function glyph(id, x, y, size = 13, color = '#ccc', fill = false) {
    c.save()
    c.translate(x - size / 2, y - size / 2)
    c.scale(size / 24, size / 24)
    c.strokeStyle = c.fillStyle = color
    c.lineWidth = 1.8
    if (fill) c.fill(glyphs[id])
    else c.stroke(glyphs[id])
    c.restore()
  }
  function gradient(x, y, u, v, ...colors) {
    const g = c.createLinearGradient(x, y, u, v)
    colors.forEach((s, i) => g.addColorStop(i / (colors.length - 1), s))
    return g
  }
  return { c, box, line, text, glyph, gradient }
}
