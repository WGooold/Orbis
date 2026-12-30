import { $, asset, apps, icon, url, tr, paint, surface, images } from './draw.js'
import { proof } from './editor.js'

const file = 'Studio-01-Review.pdf'
const folder = 'Mac Studio  /  Studio 01  /  CMF'
const img = (i) => `<img src="${url(i)}" alt="">`
const button = (id, key, title) =>
  `<button data-op="${id}" class="cap" aria-label="${title}" title="${title}">${icon(key)}</button>`
export function toolbar(app) {
  const name = ['Figma', 'Blender', 'Premiere Pro', 'Excel', 'Xcode'][app]
  $('#tools').innerHTML =
    `<button data-op="launch" class="grip" aria-label="${tr('上滑切换窗口', 'Swipe up to switch windows')}"></button>
    <div class="row bar">
      <button class="current cap" data-op="launch">${img(app)}${name}${icon('up')}</button>
      ${button('menu', 'menu', tr('应用菜单', 'App menu'))}
      ${button('keyboard', 'keyboard', tr('点按输入，按住呼出轮盘', 'Tap to type or hold for shortcuts'))}
      ${button('files', 'folder', tr('文件与工作区', 'Files & workspace'))}
      ${button('voice', 'mic', tr('按住说话', 'Hold to dictate'))}
      ${button('more', 'more', tr('更多', 'More'))}
    </div>`
  $('#menu').innerHTML = icon('menu')
  $('#menu').dataset.op = 'menu'
  $('#menu').ariaLabel = tr('电脑菜单', 'Desktop menu')
}
const actions = ['undo', 'copy', 'paste', 'right', 'middle', 'upload']
const sectors = actions.map((id, i) => ({
  id,
  angle: i === 5 ? -90 : -150 + i * 30,
  half: i === 5 ? 35 : 15,
  inner: i === 5 ? 126 : 36,
  outer: i === 5 ? 174 : 122,
}))
export function fanHit(x, y) {
  const r = Math.hypot(x - 226, y - 665),
    a = (Math.atan2(y - 665, x - 226) * 180) / Math.PI
  return sectors.find((v) => r >= v.inner && r <= v.outer && Math.abs(a - v.angle) <= v.half)?.id
}
const polar = (a, r) => [226 + r * Math.cos((a * Math.PI) / 180), 205 + r * Math.sin((a * Math.PI) / 180)]
function fan() {
  // Tangent fillets on both arcs of a key, separated by 3.2 degrees.
  function path({ inner: r, outer: R, angle, half }) {
    const a = angle - half + 1.6,
      b = angle + half - 1.6,
      k = 6,
      u = (360 / Math.PI / r) * 2.4,
      v = (360 / Math.PI / R) * 3
    return `M${polar(a, r + k)} Q${polar(a, r)} ${polar(a + u, r)} A${r} ${r} 0 0 1 ${polar(b - u, r)} Q${polar(b, r)} ${polar(b, r + k)} L${polar(b, R - k)} Q${polar(b, R)} ${polar(b - v, R)} A${R} ${R} 0 0 0 ${polar(a + v, R)} Q${polar(a, R)} ${polar(a, R - k)} Z`
  }
  const names = tr(
    ['撤销', '复制', '粘贴', '右键', '中键', '手机粘入'],
    ['Undo', 'Copy', 'Paste', 'Right', 'Middle', 'Paste from phone'],
  )
  return `<div class="fan"><svg viewBox="0 0 396 244">${sectors.map((v) => `<path class="chassis" d="${path(v)}"/>`).join('')}
    ${sectors.map((v) => `<path d="${path(v)}" data-op="${v.id}"/>`).join('')}</svg>
    ${sectors
      .map((v, i) => {
        return `<span data-fan="${v.id}">${icon(v.id)}${i < 3 ? `<small>⌘${'ZCV'[i]}</small>` : ''}<br>${names[i]}</span>`
      })
      .join('')}${button('close', 'keyboard', tr('收起', 'Dismiss'))}</div>`
}
const sheet = (title, content) =>
  `<div class="scrim" data-op="close"><div class="sheet"><button data-op="close" class="grip" aria-label="${tr('收起', 'Dismiss')}"></button><div class="sheet-head">${title}${button('close', 'close', tr('关闭', 'Close'))}</div>${content}</div></div>`
const tile = (id, key, name, sub = '') =>
  `<button data-op="${id}" class="tile">${icon(key)}<span>${name}${sub ? `<small>${sub}</small>` : ''}</span>${icon('next')}</button>`
const path = `<div class="row path">${icon('folder')}${folder}</div>`
function files(view) {
  const take = tr('拍照上传', 'Take photo')
  const preview = `<canvas class="preview" width="680" height="876" aria-label="${tr('样件核对单', 'Sample review sheet')}"></canvas>`
  const sending = view === 'sending'
  const direction = sending ? tr('照片上传到电脑', 'Photo to computer') : tr('PDF 存到手机', 'PDF to phone')
  const transfer = `<div class="transfer">${icon(sending ? 'upload' : 'download')}${direction}<b></b><progress></progress></div>`
  switch (view) {
    case 'files':
      return sheet(
        tr('电脑工作区', 'Computer workspace'),
        path + preview + tile('photo', 'cam', take, tr('为核对单补拍样件', 'Add the missing sample photo')),
      )
    case 'photo':
    case 'sending':
      return `<div class="camera-box"><b>${tr('Studio 01 · 样件实拍', 'Studio 01 · Sample photo')}</b><img src="${asset('studio-cmf-shot.jpg')}" alt="CMF"><i class="focus"></i>${sending ? transfer : ''}<button class="shutter" data-op="snap" aria-label="${take}"></button><button data-op="files">${tr('取消', 'Cancel')}</button></div>`
    case 'uploaded':
      return sheet(
        tr('照片已上传到电脑', 'Photo uploaded to computer'),
        path +
          `<img class="uploaded" src="${asset('studio-cmf-shot.jpg')}" alt="CMF"><div class="row saved">${icon('check')} CMF-Review.jpg</div>` +
          tile('workspace', 'file', tr('填入样件核对单', 'Insert into review sheet'), 'Studio 01  ·  CMF'),
      )
    case 'workspace':
    case 'receiving':
    case 'saved': {
      let action = tile('pdf', 'download', tr('把 PDF 存到手机', 'Save PDF to phone'), '2.4 MB')
      if (view === 'receiving') action = transfer
      if (view === 'saved') action = `<div class="row saved">${icon('check')}${tr('已存到手机', 'Saved to phone')}</div>`
      return sheet(file, preview + `<div class="pdf-action">${action}</div>`)
    }
  }
}
function keys() {
  const key = (a, op = 'key', cl = '') => `<button data-op="${op}" class="key ${cl}">${a}</button>`
  return (
    `<div class="modifiers">${['Esc', 'Tab', 'Ctrl', '⌥', '⌘', '⇧', '←', '→'].map((v) => key(v, 'modifier')).join('')}${key(icon('down'), 'close')}</div>` +
    `<div class="keys">${['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'].map((row) => `<div class="row">${[...row].map((v) => key(v)).join('')}</div>`).join('')}<div class="row">${key('⌫')}${key(tr('空格', 'Space'), 'key', 'space')}${key('↵', 'close')}</div></div>`
  )
}
function appMenu(view, app) {
  const title = tr('文件', 'File'),
    exportTitle = tr('导出', 'Export')
  const item = (a, op, shortcut = '', sel = false) =>
    `<button data-op="${op}" class="menu-item ${sel ? 'selected' : ''}">${a}<span>${shortcut || icon('next')}</span></button>`
  if (view === 'media')
    return sheet(
      `${title}  ›  ${exportTitle}`,
      item(tr('媒体…', 'Media…'), 'render', '⌘M', true) +
        item('ProRes 422 HQ', 'render', '4K') +
        item('H.264', 'render', '1080p'),
    )
  if (view === 'export')
    return sheet(
      `${apps[app]}   ›   ${title}`,
      item(tr('保存', 'Save'), 'close', '⌘S') +
        item(tr('另存为…', 'Save As…'), 'close', '⇧⌘S') +
        item(exportTitle, 'media', '', true),
    )
  return sheet(
    apps[app],
    item(title, 'export', '', true) + item(tr('编辑', 'Edit'), 'keyboard') + item(tr('窗口', 'Window'), 'launch'),
  )
}
function contrast(canvas, draw, app) {
  const { c, box, text, gradient } = paint(canvas, 4)
  box(0, 0, 396, 223, gradient(0, 0, 396, 223, '#e7adb2', '#695389', '#183878', '#17193c'))
  for (let i = 0; i < 12; i++) {
    c.beginPath()
    c.moveTo(0, 65 + i * 6)
    c.bezierCurveTo(120, 180 + i * 6, 220, 4 + i * 4, 396, 45 + i * 6)
    c.lineTo(396, 223)
    c.lineTo(0, 223)
    c.fillStyle = '#212c6e28'
    c.fill()
  }
  box(0, 0, 396, 10, '#18152780')
  text(
    tr('Orbis     文件    编辑    窗口    帮助', 'Orbis     File    Edit    Window    Help'),
    12,
    5,
    5,
    '#fff',
    550,
  )
  text('9:41', 377, 5, 5, 'white')
  const thumb = surface()
  ;[
    [(app + 3) % 5, 9, 17, 180],
    [(app + 1) % 5, 210, 24, 175],
    [app, 71, 40, 252],
  ].forEach(([id, x, y, w]) => {
    draw(thumb, id)
    c.save()
    c.shadowColor = '#10101a9c'
    c.shadowBlur = 27
    c.shadowOffsetY = 9
    box(x, y, w, 148, '#333', 4)
    c.restore()
    c.drawImage(thumb, 0, 0, 792, (792 * 140) / w, x, y + 8, w, 140)
    ;['#ff675a', '#ffcc47', '#50c454'].forEach((v, i) => box(x + 4 + i * 5, y + 2, 3, 3, v, 2))
    text(apps[id], x + w / 2, y + 4, 4, '#ddd', 400, 'center')
  })
  box(137, 196, 122, 23, '#fffd', 6)
  apps.forEach((_, i) => c.drawImage(images[url(i)], 141 + i * 24, 199, 17, 17))
}
export function panel(view, app, draw) {
  const root = $('#overlay')
  let html = ''
  switch (view) {
    case 'home':
      html = `<div class="homepage"><div class="row"><div class="row"><img src="${asset('orbis-icon.png')}" alt="">Orbis</div>${icon('more')}</div><div class="computer"><canvas width="1584" height="892"></canvas></div><strong>Mac Studio · M3 Max</strong><div class="online row">${tr('在线', 'Online')} · P2P</div><button class="cap" data-op="connect">${icon('screen')}${tr('进入远程桌面', 'Enter remote desktop')}</button></div>`
      break
    case 'contrast':
      html = `<div class="compare-view"><span>Mac Studio · M3 Max</span><canvas width="1584" height="892"></canvas><button data-op="native">${icon('split')}${tr('原生模式 · 一窗一屏', 'Native mode · One window per screen')}</button></div>`
      break
    case 'fan':
      html = fan()
      break
    case 'launch':
      html = sheet(
        tr('应用与窗口', 'Apps & windows'),
        `<div class="windows">${apps.map((a, i) => `<button class="${app === i ? 'selected' : ''}" data-op="app${i}"><canvas width="792" height="1168"></canvas><div class="row">${img(i)}${a}</div></button>`).join('')}</div><div class="dock">${apps.map((a, i) => `<button data-op="app${i}" aria-label="${a}">${img(i)}</button>`).join('')}</div>`,
      )
      break
    case 'notice':
      html = `<button class="notice" data-op="ide">${img(4)}<span><b>StageWindowManager.swift</b>${tr('构建校验待确认', 'Build review pending')}</span><small>${tr('现在', 'now')}</small></button>`
      break
    case 'voice': {
      const wave = `<span class="wave">${'<i></i>'.repeat(11)}</span>`
      html = `<div class="voice">${wave}${tr('正在聆听…', 'Listening…')}${wave}</div>`
      break
    }
    case 'menu':
    case 'export':
    case 'media':
      html = appMenu(view, app)
      break
    case 'keyboard':
      html = keys()
      break
    case 'more':
      html = sheet(
        tr('更多', 'More'),
        tile('launch', 'layers', tr('应用与窗口', 'Apps & windows')) +
          tile('fan', 'keyboard', tr('单手轮盘', 'Radial shortcuts')) +
          tile('contrast', 'compare', tr('传统远控', 'Full desktop')),
      )
      break
    case 'context': {
      const model = app === 1,
        excel = app === 3
      const labels = model
        ? tr(['自动光滑着色', '设置原点', '镜像'], ['Shade Auto Smooth', 'Set Origin', 'Mirror'])
        : tr(['复制', '粘贴', '手机粘入'], ['Copy', 'Paste', 'Paste from phone'])
      const ops = model ? ['smooth', 'origin', 'mirror'] : ['copy', 'paste', 'upload']
      html = `<div class="context ${excel ? 'white' : ''}"><b>${model ? tr('物体上下文菜单', 'Object Context Menu') : excel ? tr('单元格', 'Cell') : apps[app]}</b>${labels.map((v, i) => `<button data-op="${ops[i]}" class="${i === 0 ? 'selected' : ''}">${icon(model ? ['world', 'axes', 'cube'][i] : ops[i])}${v}</button>`).join('')}</div>`
      break
    }
    case 'render':
      html = sheet(
        tr('导出完成', 'Export complete'),
        tile('close', 'check', 'Studio_01.mov', 'ProRes 422 HQ  ·  4K'),
      )
      break
    default:
      html = files(view) || ''
  }
  root.innerHTML = html
  // Relay disallows inline style attributes in markup.
  root.querySelectorAll('[data-fan]').forEach((label, i) => {
    const [x, y] = polar(sectors[i].angle, i === 5 ? 150 : 82)
    label.style.left = `${x}px`
    label.style.top = `${y}px`
  })
  root.querySelectorAll('.windows button').forEach((el, i) => el.style.setProperty('--i', i))
  const preview = root.querySelector('.preview')
  if (preview) proof(preview, view !== 'files')
  if (view === 'contrast' || view === 'home') contrast($('#overlay canvas'), draw, app)
  if (view === 'launch') root.querySelectorAll('canvas').forEach((el, i) => draw(el, i))
}
