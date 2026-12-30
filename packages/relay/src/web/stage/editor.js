import { paint, images, url, tr, mono, sans } from './draw.js'
import { swift, ts } from './source.js'
import { hero } from './metal.js'

export function editor(canvas, s) {
  const { c, box, line, text, glyph } = paint(canvas)
  const muted = '#a0a5b3',
    pale = '#eeeeee',
    blue = '#6ab5fa',
    green = '#8dd7a3'
  const code = (str, x, y, color = pale, size = 10) => text(str, x, y, size, color, 450, 'left', mono)
  const dir = tr('项目', 'Project')
  box(0, 0, 396, 584, '#1d1e23')
  box(0, 0, 396, 31, '#323338')
  box(0, 31, 103, 435, '#25262b')
  glyph('split', 47, 16, 16)
  glyph('play', 77, 16, 13, pale, true)
  glyph('section', 101, 16, 11, pale, true)
  c.drawImage(images[url(4)], 134, 6, 20, 20)
  text('Orbis Host   ›   My Mac', 157, 16, 10.5, pale, 550)
  glyph('undo', 322, 16)
  glyph('more', 347, 16)
  glyph('split', 374, 16, 16)
  box(0, 31, 396, 28, '#292a30')
  glyph('folder', 15, 44, 15, blue)
  glyph('search', 43, 44, 13)
  glyph('layers', 70, 44, 14)
  line(103, 31, 103, 464, '#111')
  box(s.ts ? 270 : 104, 31, s.ts ? 126 : 166, 28, '#1d1e23')
  glyph('dev', 118, 45, 13, '#ff8956')
  text('StageWindowManager.swift', 130, 45, 10.2, s.ts ? muted : pale, 500)
  code('TS', 277, 45, blue, 9)
  text('stage-controller.ts', 293, 45, 10, s.ts ? pale : muted)
  const tree = [
    'Orbis',
    'macOS',
    'Stage',
    'Manager.swift',
    'Display.swift',
    'Menu.swift',
    'Input.swift',
    'Host',
    'stage',
    'controller.ts',
    'ledger.ts',
    'Tests',
    'StageTests',
    'Package.swift',
  ]
  tree.forEach((v, i) => {
    const y = 78 + i * 20,
      folder = [0, 1, 2, 7, 8, 11].includes(i),
      x = 11 + (i === 0 ? 0 : folder ? 7 : 13)
    if (i === (s.ts ? 9 : 3)) box(4, y - 9, 95, 18, '#344e6b', 4)
    if (folder) {
      glyph('down', x - 6, y, 9)
      glyph('folder', x + 8, y, 12, blue)
    } else glyph('dev', x + 1, y, 11, i > 7 && i < 11 ? blue : '#ff975a')
    text(v, x + (folder ? 17 : 10), y, 9.4, pale, 480, 'left', sans, 64)
  })
  box(104, 59, 292, 25, '#212228')
  text(
    `Orbis  ›  ${s.ts ? 'host' : 'macOS'}  ›  Stage  ›  ${s.ts ? 'StageOwner' : 'StageRuntime'}`,
    113,
    72,
    10,
    muted,
  )
  const rows = (s.ts ? ts : swift)
    .trimEnd()
    .split('\n')
    .map((str, i) => ({ str, n: i + (s.ts ? 67 : 301) }))
  if (s.patch && !s.ts) {
    rows.splice(14, 0, { str: '    defer { lock.unlock() }', type: '+' })
    rows[16].type = '−'
  }
  rows.slice(0, 18).forEach(({ str, n, type }, i) => {
    const y = 97 + i * 14.6
    if (type) {
      box(104, y - 7, 292, 14.6, type === '+' ? '#204631' : '#552830')
      code(type, 130, y, type === '+' ? green : '#ff9093')
    }
    code(n || '', 108, y, '#787e89', 9)
    let x = 139
    const size = Math.min(9.9, 415 / str.length)
    for (const t of str.split(/(\w+|\s+|[^\w\s])/).filter(Boolean)) {
      const color = /^(func|let|var|return|defer|export|interface)$/.test(t)
        ? '#fc83c6'
        : /^[A-Z]|^(string|number|boolean|undefined)$/.test(t)
          ? '#7fd9dc'
          : /^[0-9]/.test(t)
            ? '#f0d285'
            : /^[a-z]/.test(t)
              ? '#c2acfa'
              : pale
      code(t, x, y, color, size)
      x += t.length * size * 0.602
    }
  })
  box(9, 405, 85, 21, '#33343a', 4)
  glyph('search', 20, 416, 11, muted)
  text(dir, 34, 416, 10, muted)
  box(108, 362, 281, 93, '#292b32', 8, '#515563')
  c.drawImage(images[url(5)], 118, 371, 16, 16)
  text('Cursor   /   Composer', 141, 380, 10.5, pale, 550)
  const msg = tr(
    '把 updateTarget 的解锁移到 defer 里，跑一遍测试。',
    'Move unlock into defer in updateTarget, then run the tests.',
  )
  const shown = msg.slice(0, Math.round(s.voice * msg.length)),
    split = tr(26, 39)
  text(shown.slice(0, split), 118, 404, 11.5, pale)
  text(shown.slice(split), 118, 421, 11.5, pale)
  text(
    s.patch
      ? tr('已应用   +1  −1', 'Applied   +1  −1')
      : s.voice
        ? tr('正在转写…', 'Transcribing…')
        : tr('按住麦克风，口述修改', 'Hold the mic to dictate a change'),
    118,
    442,
    10,
    s.patch ? green : muted,
  )
  glyph('up', 370, 442, 15, blue)
  box(0, 462, 396, 122, '#151619')
  line(0, 462, 396, 462, '#464749')
  glyph('dev', 16, 477, 15)
  text(tr('终端    zsh     /    Orbis', 'Terminal    zsh     /    Orbis'), 29, 478, 10.5)
  glyph('more', 373, 478)
  code('>  Orbis  git:(stage)  swift test --filter Stage', 10, 498, blue, 10.5)
  const log = [
    'Building for debugging…',
    '[14/14] Linking OrbisTests',
    'Build complete (0.74s)',
    'Test Suite Passed (14/14)',
  ]
  log.slice(0, s.tests).forEach((a, i) => code(a, 11, 515 + i * 16, i === 3 ? green : pale, 10.5))
}
export function proof(canvas, filled) {
  const { c, box, line, text, glyph } = paint(canvas)
  box(0, 0, 340, 438, '#fff')
  text('Orbis', 21, 31, 20, '#13161c', 700)
  text('CMF    /    01', 318, 31, 11, '#56606c', 500, 'right', mono)
  line(21, 53, 319, 53, '#222')
  text(tr('Studio 01   样件核对单', 'Studio 01   /   Sample review'), 20, 78, 18, '#14181b', 620)
  box(21, 100, 298, 158, '#ecece9')
  c.drawImage(hero(), 64, 77, 212, 190.8)
  text(tr('表面处理    /    样件核对', 'Finish    /    Sample review'), 21, 282, 12, '#181818', 600)
  if (filled) c.drawImage(images['studio-cmf-shot.jpg'], 24, 297, 134, 100.5)
  else {
    c.setLineDash([4, 3])
    box(24, 297, 134, 100.5, '#f1f6ff', 5, '#6995db', 1.2)
    c.setLineDash([])
    glyph('cam', 91, 333, 26, '#3264ac')
    text(tr('待补实拍图', 'Photo needed'), 91, 365, 12, '#3264ac', 600, 'center')
  }
  ;['TI–01   Silver', 'TI–02   Titanium', 'TI–03   Obsidian'].forEach((a, i) => {
    box(171, 306 + i * 22, 12, 12, ['#dadcdf', '#8893a6', '#343442'][i], 2)
    text(a, 191, 312 + i * 22, 10, '#27323a', 500, 'left', mono)
  })
  if (filled) text('CMF-Review.jpg', 171, 386, 11, '#137659', 600, 'left', mono)
  line(21, 410, 319, 410, '#a3a4aa', 0.7)
  text('ORBIS    /    STUDIO 01', 21, 424, 8, '#545454', 500, 'left', mono)
  text('1   /   1', 318, 424, 8, '#545454', 500, 'right', mono)
}
