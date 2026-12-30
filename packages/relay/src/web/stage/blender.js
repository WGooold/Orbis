import { paint, surface, images, url, mono, sans, tr } from './draw.js'
import { metal } from './metal.js'

const mesh = surface(400, 360),
  outline = surface(400, 360)
let lastView
function renderMesh(s) {
  const view = [s.yaw, s.pitch, s.rough, s.metal, s.mode].join('/')
  if (view === lastView) return
  metal(mesh, s.yaw, s.pitch, s.rough, s.metal, s.mode)
  const o = outline.getContext('2d')
  o.clearRect(0, 0, 800, 720)
  o.drawImage(mesh, 0, 0)
  o.globalCompositeOperation = 'source-in'
  o.fillStyle = '#ff9f2c'
  o.fillRect(0, 0, 800, 720)
  o.globalCompositeOperation = 'source-over'
  lastView = view
}
export function blender(canvas, s) {
  const { c, box, text, line, glyph, gradient } = paint(canvas)
  const orange = '#ff9f2c',
    blue = '#4772b3',
    pale = '#ececec',
    mute = '#bdbdc3'
  box(0, 0, 396, 584, '#282828')
  c.drawImage(images[url(1)], 31, 7, 20, 20)
  text(tr('文件    编辑    渲染    窗口    帮助', 'File    Edit    Render    Window    Help'), 56, 18, 10.5, pale)
  box(244, 6, 53, 26, '#414141', 5)
  text(tr('布局', 'Layout'), 270, 19, 10, pale, 550, 'center')
  text(tr('建模    雕刻', 'Modeling   UV'), 306, 18, 10, mute)
  box(0, 30, 396, 25, '#414141')
  glyph('cube', 13, 42, 15)
  box(26, 33, 99, 18, '#282828', 4)
  text(tr('物体模式', 'Object Mode'), 33, 42, 10.5, pale)
  glyph('down', 115, 42, 10)
  glyph('axes', 144, 42, 14)
  text(tr('全局', 'Global'), 156, 42, 10.5)
  glyph('down', 198, 42, 10)
  glyph('world', 224, 42, 13)
  glyph('eye', 249, 42, 14)
  glyph('layers', 272, 42, 14)
  for (let i = 0; i < 4; i++) {
    const x = 304 + i * 23
    if (s.mode === i) box(x - 10, 32, 20, 20, blue, 4)
    if (!i) glyph('world', x, 42, 17, pale)
    else
      box(
        x - 7,
        35,
        14,
        14,
        [
          null,
          '#ddd',
          gradient(x - 6, 35, x + 6, 49, '#eee', '#eee', '#444', '#999'),
          gradient(x - 4, 35, x + 4, 48, '#fff', '#777', '#222', '#999'),
        ][i],
        8,
        '#ddd',
        0.8,
      )
  }
  c.save()
  c.beginPath()
  c.rect(0, 55, 396, 359)
  c.clip()
  box(0, 55, 396, 359, gradient(0, 55, 0, 414, '#303234', '#505256', '#37393c'))
  const { sin, cos } = Math,
    sa = sin(s.yaw),
    ca = cos(s.yaw),
    p = sin(s.pitch),
    q = cos(s.pitch)
  function project(x, z) {
    const v = x * sa + z * ca,
      k = 800 / Math.max(10, 800 - v * q)
    return [198 + (x * ca - z * sa) * k, 269 + v * p * k]
  }
  for (let i = -25; i <= 25; i++) {
    const color = i === 0 ? null : i % 5 ? '#23242677' : '#242627bb'
    line(...project(-740, i * 32), ...project(740, i * 32), color || '#b14949', 0.7)
    line(...project(i * 32, -740), ...project(i * 32, 740), color || '#4f9748', 0.7)
  }
  c.save()
  c.translate(198, 267)
  c.scale(s.size, s.size * p)
  c.rotate(s.yaw)
  const shade = c.createRadialGradient(0, 0, 16, 0, 0, 185)
  shade.addColorStop(0, '#060708ef')
  shade.addColorStop(0.7, '#11131783')
  shade.addColorStop(1, '#07090800')
  box(-190, -190, 380, 380, shade)
  c.restore()
  renderMesh(s)
  c.save()
  c.translate(198, 242)
  c.scale(s.size, s.size)
  for (const [x, y] of [
    [-1.45, 0],
    [1.45, 0],
    [0, -1.45],
    [0, 1.45],
  ])
    c.drawImage(outline, -200 + x, -192 + y, 400, 360)
  c.drawImage(mesh, -200, -192, 400, 360)
  c.restore()
  const stats = tr(
    ['用户透视', '场景集合', '路径追踪采样'],
    ['User Perspective', 'Collection', 'Path Tracing Samples'],
  )
  ;[stats[0], `(1) ${stats[1]} | Orbis_Chassis_Ti`, `${stats[2]} ${s.samples}/128`].forEach((a, i) =>
    text(a, 9, 70 + i * 14, 10.5, pale, 450),
  )
  ;['move', 'axes', 'replay', 'frame', 'cube', 'pen', 'cut'].forEach((id, i) => {
    box(7, 117 + 30 * i, 27, 27, i ? '#2b2d30de' : blue, 5)
    glyph(id, 20, 130 + 30 * i, 17, i === 1 ? '#accaff' : pale)
  })
  ;[
    ['Z', 0, -26, '#559afa'],
    ['X', 25 * ca, 25 * sa * p, '#f15366'],
    ['Y', -25 * sa, 25 * ca * p, '#9cce4f'],
  ].forEach(([axis, x, y, color]) => {
    line(346 - x * 0.75, 102 - y * 0.75, 346 + x, 102 + y, color, 1.6)
    box(339 + x, 95 + y, 14, 14, color, 8)
    text(axis, 346 + x, 102 + y, 9, '#111', 700, 'center')
  })
  ;['search', 'axes', 'cam', 'world'].forEach((id, i) => {
    box(363, 148 + 27 * i, 23, 23, '#282828aa', 12)
    glyph(id, 374.5, 159 + i * 27, 13)
  })
  text('Blender 4.3    |    Cycles', 10, 400, 10, mute)
  c.restore()
  box(0, 414, 396, 2, '#111')
  box(0, 416, 396, 24, '#393939')
  glyph('layers', 14, 428)
  text(tr('大纲视图', 'Outliner'), 28, 429, 10.5)
  glyph('search', 132, 428)
  box(150, 416, 2, 168, '#141414')
  glyph('world', 169, 428, 13, '#ec7978')
  text('Orbis_Chassis_Ti   /   Ti.001', 187, 429, 10, mute)
  const objects = ['Scene', 'Collection', 'Camera', 'Orbis_Chassis_Ti', 'Area.Key', 'Plane']
  objects.forEach((name, i) => {
    const y = 452 + i * 21,
      x = 12 + Math.min(i, 2) * 10
    if (i === 3) box(0, y - 10, 150, 20, '#365a83')
    glyph(['layers', 'folder', 'cam', 'cube', 'sun', 'section'][i], x, y, 13, i > 1 ? orange : pale)
    text(i === 0 ? tr('场景', name) : i === 1 ? tr('集合', name) : name, x + 11, y, 9.5, pale)
    glyph('eye', 138, y, 12)
  })
  ;['cam', 'file', 'world', 'cube', 'tool', 'world'].forEach((id, i) => {
    if (i === 5) box(155, 558, 25, 23, '#444', 4)
    glyph(id, 168, 453 + i * 23, 15, ['#ddd', '#ddd', '#fc7775', orange, '#67adff', '#f37970'][i])
  })
  box(182, 445, 209, 133, '#363636', 5)
  glyph('down', 193, 458, 12)
  text('Principled BSDF', 206, 458, 11, pale, 550)
  box(369, 452, 10, 10, '#81c578', 5)
  text(tr('基础色', 'Base Color'), 195, 481, 10)
  box(257, 473, 121, 16, '#d7d7d5', 4)
  ;[s.metal, s.rough, 1.5].forEach((v, i) => {
    const y = 504 + i * 23
    text(tr(['金属度', '粗糙度', '折射率'][i], ['Metallic', 'Roughness', 'IOR'][i]), 195, y, 10)
    box(257, y - 9, 121, 18, '#515151', 4)
    box(257, y - 9, (121 * v) / (i === 2 ? 3 : 1), 18, '#737373', 4)
    text(v.toFixed(2), 318, y, 10, pale, 500, 'center', mono)
  })
}
