import { paint, images, url, mono, sans, tr } from './draw.js'
import { hero } from './metal.js'

// The layer tree, inspector and canvas all share artboard coordinates.
export const layers = [
  [0, 0, 182, 326],
  [10, 12, 162, 14],
  [0, 39, 182, 199],
  [12, 51, 158, 42],
  [8, 81, 166, 142],
  [12, 249, 158, 26],
  [12, 285, 158, 27],
  [0, 358, 182, 208],
]
export function pickLayer(x, y, s) {
  if (x < 85 && y > 180 && y < 356) return Math.floor((y - 180) / 22)
  if (x < 85 || x > 297) return -1
  const u = (x - 191 - s.x) / s.zoom + 91,
    v = (y - 243 - s.y) / s.zoom + 163
  return layers.findLastIndex(([a, b, w, h]) => u >= a && u <= a + w && v >= b && v <= b + h)
}
export function figma(canvas, s) {
  const { c, box, line, text, glyph, gradient } = paint(canvas)
  const blue = '#0d99ff',
    light = '#f4f4f4',
    mute = '#b5b5b5',
    purple = '#bc90ff',
    red = '#ff365e'
  box(0, 0, 396, 584, '#1e1e1e')
  c.save()
  c.beginPath()
  c.rect(85, 35, 212, 549)
  c.clip()
  c.translate(191 + s.x, 243 + s.y)
  c.scale(s.zoom, s.zoom)
  c.translate(-91, -163)
  const ink = '#171818',
    orange = '#ff5116'
  for (const x of [-200, 0, 200]) {
    box(x, 0, 182, 326, '#fbfbf9')
    box(x, 358, 182, 220, '#eee')
    text(x === 0 ? '01  /  Studio' : '03  /  Detail', x, -9, 9, mute)
    box(x, 39, 182, 199, gradient(x, 39, x + 50, 240, '#f6f5f1', '#dededc', '#b8b9b8'))
  }
  text('Orbis', 11, 19, 9, ink, 740)
  text(tr('产品      设计      购买', 'Studio     Specs     Bag'), 170, 19, 6, ink, 550, 'right')
  text('Studio 01', 10, 69, 32, ink, 680)
  box(151, 56, 12, 12, orange, 6)
  text(tr('钛金属桌面音频控制器', 'TITANIUM  /  AUDIO INTERFACE'), 13, 91, 6, ink, 600, 'left', mono)
  c.save()
  c.shadowColor = '#25231fc9'
  c.shadowBlur = 17
  c.shadowOffsetY = 18
  c.shadowOffsetX = 7
  c.drawImage(hero(), -8, 62, 198, 178.2)
  c.restore()
  text(tr('钛原色', 'Natural titanium'), 12, 255, 9, ink, 620)
  text(tr('阳极氧化铝   /   磨砂', 'Anodized   /   Matte finish'), 12, 270, 6.5, '#646566')
  ;['#c9c7bd', '#676968', '#19191b'].forEach((v, i) => box(127 + i * 16, 255, 11, 11, v, 6))
  box(125, 253, 15, 15, null, 8, '#171818', 0.8)
  box(12, 285, 158, 27, orange, 14)
  text(tr('加入购物袋', 'Add to bag'), 24, 299, 8, '#fff', 600)
  text('$ 349', 156, 299, 8, '#fff', 600, 'right', mono)
  text('02  /  Material', 0, 348, 9, mute)
  c.save()
  c.beginPath()
  c.rect(0, 358, 182, 220)
  c.clip()
  box(0, 358, 182, 220, '#111212')
  text(tr('表面处理', 'Finishes.'), 10, 383, 26, light, 560)
  text('01 — 03', 171, 379, 7, '#ccc', 500, 'right', mono)
  c.drawImage(hero(), -135, 348, 380, 342)
  c.restore()
  const [x, y, w, h] = layers[s.layer],
    measure = [24, 12, 24, 12, 16, 16, 24, 32][s.layer]
  const lw = 1 / s.zoom
  box(x, y, w, h, null, 0, blue, 1.4 * lw)
  for (const X of [x, x + w])
    for (const Y of [y, y + h]) box(X - 2.5 * lw, Y - 2.5 * lw, 5 * lw, 5 * lw, '#fff', 0.2, blue, lw)
  const mx = x + w / 2,
    ry = y + h
  line(mx, ry, mx, ry + measure, red, lw)
  line(mx - 24, ry + measure, mx + 24, ry + measure, red, lw)
  box(mx + 4, ry + measure / 2 - 6, 17, 12, red, 2)
  text(measure, mx + 12.5, ry + measure / 2, 8, 'white', 550, 'center', mono)
  if (h > 80) {
    box(mx - 30, ry - 20, 60, 14, blue, 3)
    text(`${w * 2} × ${h * 2}`, mx, ry - 13, 8.5, 'white', 550, 'center', mono)
  }
  c.restore()
  box(0, 0, 396, 35, '#2c2c2c')
  c.drawImage(images[url(0)], 35, 9, 16, 16)
  text('Orbis   /   Studio 01', 56, 18, 11, light, 580)
  glyph('down', 163, 18, 11)
  box(239, 8, 19, 19, '#a259ff', 10)
  text('O', 248.5, 18, 10, '#fff', 650, 'center')
  glyph('play', 277, 18, 14)
  box(297, 6, 52, 23, blue, 6)
  text(tr('分享', 'Share'), 323, 18, 10, 'white', 550, 'center')
  text(`${Math.round(50 * s.zoom)}%`, 372, 18, 10, light, 520, 'center')
  box(0, 35, 85, 549, '#2c2c2c')
  box(297, 35, 99, 549, '#2c2c2c')
  const heading = (zh, en, y) => text(tr(zh, en), 8, y, 10.5, light, 580)
  heading('文件', 'File', 55)
  text(tr('资源', 'Assets'), 42, 55, 10, mute)
  line(0, 72, 85, 72)
  heading('页面', 'Pages', 90)
  text('+', 73, 91, 13)
  box(5, 104, 75, 20, '#414141', 5)
  text('01  Studio', 11, 114, 10, light, 550)
  text('02  UI Kit', 11, 136, 10, mute)
  line(0, 151, 85, 151)
  heading('图层', 'Layers', 167)
  glyph('search', 71, 166, 12)
  const labels = tr(
    ['首页', '导航栏', '主视觉', '标题', '渲染图', '材质', '按钮', '细节'],
    ['Home', 'Nav', 'Hero', 'Title', 'Render', 'Finish', 'Button', 'Detail'],
  )
  labels.forEach((name, i) => {
    const y = 191 + i * 22,
      indent = [0, 1, 1, 2, 2, 1, 1, 0][i] * 8
    const component = [1, 5, 6].includes(i)
    if (s.layer === i) box(3, y - 10, 79, 20, '#0c4a70', 5)
    if (component) {
      c.save()
      c.translate(12 + indent, y)
      c.rotate(Math.PI / 4)
      for (const a of [-5, 1]) for (const b of [-5, 1]) box(a, b, 4, 4, '#a259ff')
      c.restore()
    } else glyph(['frame', '', 'layers', 'text', 'section', '', '', 'frame'][i], 12 + indent, y, 11)
    text(name, 22 + indent, y, 10, component ? purple : light, 450, 'left', sans, 59 - indent)
  })
  for (const y of [72, 208, 338, 405, 469, 541]) line(297, y, 396, y)
  const label = (z, e, y) => text(tr(z, e), 305, y, 10.5, light, 570)
  label('设计', 'Design', 55)
  text(tr('原型', 'Proto'), 354, 55, 10, mute)
  label('位置', 'Position', 90)
  const field = (key, v, a, b) => {
    box(a, b, 40, 20, '#393939', 4)
    text(key, a + 4, b + 10, 9, mute)
    text(v, a + 16, b + 10, 10, light, 450, 'left', mono)
  }
  field('X', x * 2, 305, 105)
  field('Y', y * 2, 349, 105)
  field('W', w * 2, 305, 129)
  field('H', h * 2, 349, 129)
  text(tr('圆角半径', 'Corner radius'), 305, 164, 9.5, mute)
  field('R', s.layer === 6 ? 27 : 0, 305, 177)
  glyph('frame', 369, 187, 13)
  label('自动布局', 'Auto layout', 227)
  text('−', 381, 227, 13)
  box(305, 245, 83, 49, '#383838', 5, '#505050', 0.5)
  for (let r = 0; r < 3; r++) for (let j = 0; j < 3; j++) box(315 + 30 * j, 253 + r * 15, 2, 2, '#828282', 1)
  for (let j = 0; j < 3; j++) box(337, 260 + j * 8, 18, 5, blue, 1)
  field('V', 16, 305, 304)
  field('H', 24, 349, 304)
  label('填充', 'Fill', 355)
  text('+', 381, 356, 13)
  box(305, 373, 13, 13, '#fbfbf9', 2)
  text('FBFBF9', 322, 380, 9, light, 420, 'left', mono)
  text('100%', 390, 380, 9, mute, 450, 'right')
  label('描边', 'Stroke', 423)
  text('+', 381, 423, 13)
  box(305, 440, 13, 13, '#111', 2, '#555')
  text('111111   8%', 322, 447, 9, mute, 400, 'left', mono)
  label('效果', 'Effects', 488)
  text('+', 381, 488, 13)
  glyph('eye', 312, 515, 12)
  text(tr('投影', 'Drop shadow'), 323, 515, 9.6)
  text(tr('导出', 'Export'), 339, 560, 10.5, light, 570)
  text('+', 381, 560, 13)
  c.save()
  c.shadowBlur = 18
  c.shadowColor = '#0009'
  c.shadowOffsetY = 8
  box(66, 527, 264, 44, '#2d2d2d', 13, '#555', 0.7)
  c.restore()
  ;['move', 'frame', 'section', 'pen', 'text', 'resources', 'dev'].forEach((id, i) => {
    const a = 90 + 36 * i
    if (s.tool === i) box(a - 16, 533, 32, 32, i === 6 ? '#189d65' : blue, 8)
    glyph(id, a - 2, 549, 17, '#fff')
    if (i < 4) glyph('down', a + 11, 550, 7)
    if (i === 6) line(a - 21, 538, a - 21, 560, '#555')
  })
}
