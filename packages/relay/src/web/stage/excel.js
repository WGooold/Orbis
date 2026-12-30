import { paint, images, url, tr, mono, sans } from './draw.js'
const xs = [23, 106, 151, 193, 256, 327, 396]
export function cellAt(x, y) {
  const row = Math.floor((y - 140) / 19)
  const col = xs.findLastIndex((v) => v <= x)
  return row >= 3 && row <= 10 && col >= 0 ? [col, row] : null
}
export function excel(canvas, s) {
  const { c, box, text, line, glyph } = paint(canvas)
  const ink = '#1d293a',
    green = '#107747',
    grey = '#e3e6e9',
    muted = '#5f6874',
    white = '#fff'
  const costs = [82, 36, 49, 28, s.quote, 19, 22],
    qty = [1, 2, 1, 2, 1, 1, 4]
  const parts = tr(
    ['钛合金外壳', '编码器', '音频主板', '平衡接口', '控制芯片', '电源模组', '阻尼脚垫'],
    ['Ti enclosure', 'Encoder', 'Audio PCB', 'XLR port', 'DSP chip', 'Power IC', 'Foot'],
  )
  const sum = costs.reduce((a, b) => a + b, 0),
    price = 499
  const pct = (v) => (v * 100).toFixed(1) + '%'
  const [col, row] = s.cell
  const data = costs.map((v, i) => [
    parts[i],
    qty[i],
    (v / qty[i]).toFixed(1),
    v.toFixed(2),
    pct(v / sum),
    pct(1 - (sum + v * 0.15) / price),
  ])
  data.push([tr('成本合计', 'Total cost'), 11, '', sum.toFixed(2), '100%', pct(1 - sum / price)])
  box(0, 0, 396, 584, white)
  box(0, 0, 396, 31, '#17573b')
  c.drawImage(images[url(3)], 35, 5, 21, 21)
  text('Orbis_Studio_BOM.xlsx', 198, 16, 11.5, white, 560, 'center')
  glyph('save', 348, 16, 16, white)
  glyph('undo', 375, 16, 15, white)
  box(0, 31, 396, 67, '#f5f6f8')
  text(
    tr(
      '开始      插入      页面布局      公式      数据      审阅      视图',
      'Home     Insert     Layout     Formulas     Data     Review     View',
    ),
    10,
    44,
    11,
    ink,
    520,
  )
  line(8, 56, 39, 56, green, 2.3)
  glyph('paste', 19, 77, 23, green)
  glyph('cut', 45, 77, 17, muted)
  box(61, 63, 94, 24, white, 3, grey)
  text('Aptos      11', 69, 76, 11, ink)
  glyph('down', 145, 75, 10, ink)
  text('B', 164, 76, 14, ink, 750)
  text('I    U', 183, 76, 12, ink, 540)
  glyph('frame', 229, 76, 15, ink)
  text('A', 250, 74, 13, ink)
  line(248, 84, 261, 84, '#d02c30', 2)
  glyph('menu', 282, 76, 16, ink)
  text('$     %     Σ', 303, 76, 13, ink, 500)
  glyph('down', 379, 76, 11, ink)
  box(1, 98, 65, 23, white, 0, grey)
  text(`${'ABCDEF'[col]}${row + 1}`, 9, 110, 11, ink, 500, 'left', mono)
  glyph('down', 56, 110, 11, ink)
  glyph('close', 81, 110, 15, '#bb4544')
  glyph('check', 101, 110, 15, green)
  text('fx', 117, 110, 14, muted, 500)
  box(137, 98, 258, 23, white, 0, grey)
  text(row === 10 && col === 3 ? '=SUM(D4:D10)' : data[row - 3][col], 146, 110, 11, ink, 470, 'left', mono)
  box(0, 121, 396, 19, '#f3f4f4')
  box(0, 121, 23, 361, '#f3f4f4')
  box(xs[col], 121, xs[col + 1] - xs[col], 19, '#d3eadf')
  box(0, 140 + 19 * row, 23, 19, '#d3eadf')
  for (let i = 0; i < 18; i++) {
    const y = 140 + 19 * i
    text(i + 1, 11, y + 10, 10, i === row ? green : muted, 450, 'center')
    line(0, y, 396, y, grey, 0.8)
    if (i >= 3 && i <= 9 && i % 2) box(23, y, 373, 19, '#f2f8f6')
  }
  xs.slice(0, 6).forEach((x, i) => {
    text('ABCDEF'[i], (x + xs[i + 1]) / 2, 131, 10, i === col ? green : muted, 500, 'center')
    line(x, 121, x, 485, grey, 0.8)
  })
  box(23, 140, 373, 38, '#163d36')
  text(
    tr('Studio 01   /   物料成本与毛利率敏感度', 'Studio 01   /   BOM & margin sensitivity'),
    31,
    159,
    13,
    white,
    620,
  )
  text('USD', 387, 159, 10, '#a6dfc8', 450, 'right', mono)
  box(23, 178, 373, 19, green)
  box(23, 330, 373, 19, '#dcf1e7')
  line(23, 330, 396, 330, green)
  const headers = tr(
    ['物料名称', '数量', '单价', '报价', '成本占比', '毛利率'],
    ['Component', 'Qty', 'Unit', 'Quote', 'Weight', 'Margin'],
  )
  headers.forEach((a, i) => {
    text(a, xs[i] + 5, 188, 10, white, 540)
    glyph('down', xs[i + 1] - 9, 188, 9, white)
  })
  data.forEach((values, i) => {
    const y = 197 + 19 * i
    if (i < 7) box(258, y + 2, (64 * costs[i]) / 112, 15, '#a9dccb')
    values.forEach((v, j) =>
      text(
        v,
        j ? xs[j + 1] - 6 : 29,
        y + 10,
        10.5,
        j === 3 ? green : ink,
        i === 7 ? 630 : 450,
        j ? 'right' : 'left',
        j ? mono : sans,
      ),
    )
  })
  box(xs[col], 140 + row * 19, xs[col + 1] - xs[col], 19, null, 0, green, 2)
  box(xs[col + 1] - 2, 156 + row * 19, 5, 5, green, 0, white, 0.6)
  box(29, 359, 360, 167, white, 2, '#cbd2d5')
  text(tr('售价敏感度', 'Price sensitivity'), 41, 377, 12, ink, 600)
  box(211, 373, 9, 8, '#29987c')
  text(tr('毛利额', 'Profit'), 226, 377, 10, ink)
  line(287, 377, 298, 377, '#e38531', 2)
  text(tr('毛利率', 'Margin'), 305, 377, 10, ink)
  for (let i = 0; i < 5; i++) {
    const y = 397 + 25 * i
    line(71, y, 350, y, grey, 0.7)
    text(400 - i * 100, 62, y, 9, muted, 450, 'right', mono)
    text(60 - i * 15 + '%', 357, y, 9, muted, 450, 'left', mono)
  }
  let prev
  for (let i = 0; i < 7; i++) {
    const x = 93 + 39 * i,
      v = 379 + i * 40,
      h = (v - sum) / 4,
      y = 497 - ((1 - sum / v) * 100) / 0.6
    box(x - 11, 497 - h, 22, h, i === 3 ? green : '#52aa93')
    text('$' + v, x, 510, 9, muted, 450, 'center', mono)
    if (prev) line(...prev, x, y, '#e38531', 2)
    box(x - 3, y - 3, 6, 6, '#e38531', 4, '#fff')
    prev = [x, y]
  }
  box(0, 533, 396, 51, '#f4f5f5')
  glyph('next', 23, 545, 14, ink)
  box(45, 533, 79, 24, white)
  line(46, 556, 123, 556, green, 2)
  text('BOM', 85, 545, 11, green, 640, 'center')
  text(tr('敏感度分析        采购计划        +', 'Sensitivity          Orders          +'), 145, 546, 10, ink)
  text(tr('就绪', 'Ready'), 9, 572, 10, muted)
  text('−       ────      +      100%', 384, 572, 10, muted, 450, 'right')
}
