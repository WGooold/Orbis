import { root, $, icon, apps, url, clamp, tr, two, loadImages } from './draw.js'
import { figma, pickLayer } from './figma.js'
import { blender } from './blender.js'
import { premiere, alignedIn, originalIn, clipCenter, moveClip, onClip } from './premiere.js'
import { excel, cellAt } from './excel.js'
import { editor } from './editor.js'
import { panel, toolbar, fanHit } from './panels.js'

const params = new URLSearchParams(location.search),
  qa = params.get('qa') === '1'
const screen = $('.screen'),
  desktop = $('#desktop')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const syncStageLang = () => {
  root.lang = window.orbisLang ? window.orbisLang.current() : (params.get('lang') === 'en' ? 'en' : 'zh-CN')
}
syncStageLang()
root.classList.toggle('qa', qa)

const fit = () => $('.phone').style.setProperty('--fit', $('.device-frame').getBoundingClientRect().width / 420)
new ResizeObserver(fit).observe($('.device-frame'))
fit()
const scenes = [
  [
    '一窗一屏',
    'Reflow',
    '原生模式 · 一窗一屏',
    'One window fills the screen',
    '不用再对着整张桌面放大找按钮。试试拖动画布、双指缩放，或点选 Figma 图层，查看右侧的尺寸变化。',
    'Instead of zooming in on a whole desktop, drag or pinch the Figma canvas. Select a layer to inspect its dimensions.',
  ],
  [
    '单手轮盘',
    'Dial',
    '一根拇指，转动三维视角',
    'Orbit a model with one thumb',
    '按住底栏键盘键，滑向中键转动 Blender 视角。滑向右键，就能打开物体菜单，切换金属表面的质感。',
    'Hold the keyboard key and slide to Middle to orbit in Blender. Slide to Right to change the surface finish.',
  ],
  [
    '多轨剪辑',
    'Edit',
    '把特写剪到前面',
    'Move the close-up earlier',
    '把 V2 的黄框片段向左拖到蓝色播放头下。画面切到旋钮特写，两条音轨留在原位。',
    'Drag the yellow V2 clip left under the blue playhead. The monitor cuts to the close-up while both audio tracks stay in place.',
  ],
  [
    '切窗粘贴',
    'Paste',
    '上滑切窗口，报价直接粘入',
    'Switch windows and paste a quote',
    '从底部上滑切到 Excel。按住键盘键，滑到「手机粘入」，新报价会让成本和毛利图一起更新。',
    'Swipe up to switch to Excel. Hold the keyboard key and slide to Paste from phone to recalculate costs and margins.',
  ],
  [
    '语音编程',
    'Dictate',
    '按住说话，把改动交给电脑',
    'Dictate a code change',
    '点开电脑发来的构建通知，按住底栏麦克风说出修改。看 Cursor 应用补丁，再到终端确认测试结果。',
    'Open the build notification and hold the mic to dictate a fix. Watch Cursor apply the patch and check the tests in the terminal.',
  ],
  [
    '文件往返',
    'Files',
    '核对单还缺一张实拍图',
    'One photo is missing',
    '电脑上的样件核对单还空着一格。点底栏的文件夹，选「拍照上传」，用手机拍下手边的样件。',
    'The review sheet on your computer needs a photo. Tap the folder, choose Take photo and capture the sample.',
  ],
]
const compareText = [
  '整张桌面，挤进一条窄屏',
  'A desktop squeezed into a strip',
  '传统远控把所有窗口一起缩小。切到原生模式，只让当前窗口铺满手机。',
  'Traditional remote access shrinks every window at once. Switch to native mode to fill your screen with the active window.',
]
const playbackText = [
  '回放刚剪好的片段',
  'Watch the new cut',
  '点预览下的播放键，看画面从手稿切到旋钮，再切到样件。拖动蓝色播放头，能反复检查两个切点。',
  'Play the sequence from the sketch to the dial to the sample. Drag the blue playhead to check both cuts.',
]
const downloadText = [
  '带着核对单去现场',
  'Take the sheet with you',
  '把刚上传的照片放进空格，再把带照片的 PDF 存到手机。到现场就能对着实物核对颜色和表面处理。',
  'Insert the uploaded photo and save the completed PDF to your phone to check the finish against the sample on site.',
]
const fileTimes = { files: 1.5, photo: 4.5, sending: 6.5, uploaded: 8, workspace: 10.5, receiving: 13.5, saved: 15 }
const durations = [8, 9, 12, 9, 9, fileTimes.saved]
// Stable checkpoints in seconds. Manual and automatic playback use the same scene graph.
const marks = {
  stage: [4.2, 1, 1.5, 8.4, 8.6, fileTimes.saved],
  a: [0.5, 3.1, 3.3, 1.4, 0.85, 3],
  b: [6.5, 6.3, 8, 6, 4.2, 12],
}
const states = [
  { x: 0, y: 0, zoom: 1, layer: 2, tool: 0 },
  { yaw: 0.52, pitch: 0.68, metal: 0.92, rough: 0.18, mode: 3, size: 1, samples: 96 },
  { time: 0.4375, start: originalIn },
  { quote: 102, cell: [3, 7] },
  { voice: 1, patch: true, tests: 4, ts: false },
]
const renderers = [figma, blender, premiere, excel, editor]
const draw = (c, i) => renderers[i](c, states[i])
let step = 0,
  app = 0,
  t = 0,
  view = '',
  selection = '',
  playing = false,
  finished = false
let panelKey,
  barKey,
  guideKey,
  lastTime,
  frameID,
  manual = null,
  previousView,
  paintKey
const mod = new Set()
const isCompare = () => view === 'contrast'
function navigation() {
  $('#lang').ariaLabel = tr('切换为英文', 'Switch to Chinese')
  $('#lang').innerHTML = tr('中<i>/</i><span>EN</span>', '<span>中</span><i>/</i>EN')
  $('h1').innerHTML = tr('彻底打通<span>手机与电脑的界限</span>', 'Your phone and PC. <span>One workspace.</span>')
  $('.intro p').textContent = tr(
    '用一只手，在手机上操作电脑里的专业软件。',
    'Use your desktop apps on your phone, with one hand.',
  )
  $('#steps').ariaLabel = tr('演示步骤', 'Demo steps')
  $('#apps').ariaLabel = tr('切换软件', 'Switch apps')
  $('#steps').innerHTML = scenes
    .map(([zh, en], i) => `<button data-step="${i}"><b>${two(i + 1)}</b>${tr(zh, en)}</button>`)
    .join('')
  $('#apps').innerHTML = apps
    .map((name, i) => `<button data-index="${i}"><img src="${url(i)}" alt="">${name}</button>`)
    .join('')
  $('#again').innerHTML = icon('replay') + tr('重播本步', 'Replay step')
  guideKey = panelKey = barKey = null
}
function controls() {
  const label = playing
    ? tr('暂停演示', 'Pause')
    : finished
      ? tr('重新连播', 'Play again')
      : tr('继续连播', 'Resume')
  $('#play').innerHTML = icon(playing ? 'pause' : 'play') + label
  $('#compare').innerHTML =
    icon('compare') + (isCompare() ? tr('原生一窗一屏', 'Native mode') : tr('对比传统 16:9', 'Compare 16:9'))
  $('#compare').setAttribute('aria-pressed', isCompare())
}
function guide() {
  const hasPhoto = step === 5 && ['uploaded', 'workspace', 'receiving', 'saved'].includes(view)
  const playback = step === 2 && !states[2].moving && states[2].start === alignedIn
  const key = [step, app, playback, view, playing, finished].join('-')
  if (guideKey !== key) {
    let content = scenes[step].slice(2)
    if (playback) content = playbackText
    if (hasPhoto) content = downloadText
    if (isCompare()) content = compareText
    const [title, titleEn, copy, copyEn] = content
    $('h2').textContent = tr(title, titleEn)
    $('#explain').textContent = tr(copy, copyEn)
    $('output').innerHTML = `<b>${two(step + 1)}</b> / 06`
    ;[...$('#steps').children].forEach((el, i) => el.setAttribute('aria-current', i === step))
    ;[...$('#apps').children].forEach((el, i) => el.setAttribute('aria-current', i === app))
    controls()
    guideKey = key
  }
  ;[...$('#steps').children].forEach((el, i) =>
    el.style.setProperty('--done', clamp(step - i + t / durations[step])),
  )
  if (!reduced.matches)
    root
      .querySelectorAll('.pulse i')
      .forEach((el, i) => (el.style.transform = `scaleY(${0.8 + 0.2 * Math.sin(8 * t + i)})`))
}
// Show where a thumb lands during the guided run. No overlay is placed
// outside the phone and the hint is never a gesture target.
const touches = [
  [
    [1.14, 'connect'],
    [2.74, 'native'],
    [5.3, 42, 321],
  ],
  [
    [1.58, 'keyboard'],
    [3.4, 295, 622],
    [5.8, 266, 595],
    [7.35, 'smooth'],
  ],
  [[5.38, 263, 296]],
  [
    [0.5, 198, 636],
    [2.15, 'app3'],
    [2.98, 'keyboard'],
    [3.86, 266, 596],
    [6.6, 226, 516],
  ],
  [
    [1.75, 'ide'],
    [2.55, 'voice'],
  ],
  [
    [fileTimes.files, 'files'],
    [fileTimes.photo, 'photo'],
    [fileTimes.sending, 'snap'],
    [fileTimes.workspace, 'workspace'],
    [fileTimes.receiving, 'pdf'],
  ],
]
function touchHint() {
  const show = playing && !qa && !reduced.matches
  const hit = show && touches[step].find(([time]) => t < time && time - t < 0.34)
  const moving = show && step === 2 && states[2].moving
  let hint = $('.touch')
  if (!hit && !moving) {
    hint?.remove()
    return
  }
  if (!hint) {
    hint = document.createElement('i')
    hint.className = 'touch'
    $('#overlay').append(hint)
  }
  if (moving) {
    hint.style.left = clipCenter(states[2].start) + 'px'
    hint.style.top = '387px'
    hint.style.opacity = 1
    return
  }
  let [, x, y] = hit
  if (typeof x === 'string') {
    const target = $(`[data-op="${x}"]`)
    if (!target) return hint.remove()
    const rect = target.getBoundingClientRect()
    ;({ x, y } = point({ clientX: rect.x + rect.width * 0.5, clientY: rect.y + rect.height * 0.5 }))
  }
  hint.style.left = x + 'px'
  hint.style.top = y - 42 + 'px'
  hint.style.opacity = Math.sin(((hit[0] - t) * Math.PI) / 0.34)
}
function render() {
  guide()
  if (barKey !== app) {
    toolbar(app)
    barKey = app
  }
  const key = [view, step, app].join('-')
  if (panelKey !== key) {
    if (panelKey?.startsWith('contrast') && !isCompare() && !qa && !reduced.matches) {
      desktop.animate(
        [
          { transform: 'scaleY(.38)', opacity: 0.3 },
          { transform: 'scaleY(1)', opacity: 1 },
        ],
        { duration: 390, easing: 'cubic-bezier(.2,.8,.2,1)' },
      )
    }
    screen.className = `screen is-${view} ${['photo', 'sending'].includes(view) ? 'camera' : ''}`
    screen.dataset.step = step + 1
    screen.dataset.app = app
    screen.dataset.view = view || 'stage'
    const height = app === 2 && view === 'keyboard' ? 409 : 584
    desktop.style.height = `${height}px`
    desktop.height = height * 2
    desktop.title = ''
    desktop.ariaLabel = apps[app]
    desktop.style.cursor = ['grab', 'grab', 'ew-resize', 'cell', 'default'][app]
    panel(view, app, draw)
    panelKey = key
    paintKey = null
  }
  if (view === 'fan')
    root
      .querySelectorAll('.fan [data-op],.fan [data-fan]')
      .forEach((el) => el.classList.toggle('active', (el.dataset.fan || el.dataset.op) === selection))
  if (view === 'voice')
    root
      .querySelectorAll('.wave i')
      .forEach((el, i) => (el.style.height = 4 + Math.abs(Math.sin(i * 3.94 + t * 8)) * 16 + 'px'))
  if ($('.transfer')) {
    const end = view === 'sending' ? fileTimes.uploaded : fileTimes.saved
    const p = clamp((t - fileTimes[view]) / (end - fileTimes[view]))
    $('progress').value = p
    $('.transfer b').textContent = Math.round(p * 100) + '%'
  }
  if (view === 'keyboard')
    root
      .querySelectorAll('.modifiers button')
      .forEach((el) => el.classList.toggle('on', mod.has(el.textContent)))
  touchHint()
  const current = JSON.stringify(states[app])
  if (paintKey !== current && !['home', 'contrast', 'photo', 'sending'].includes(view)) {
    draw(desktop, app)
    paintKey = current
  }
  if (view === 'launch' && playing) {
    const [, , clip] = $('.windows').querySelectorAll('canvas')
    premiere(clip, { ...states[2], time: (states[2].time + t / 9) % 1 })
  }
}
function shot(...cues) {
  return cues.find(([end]) => t < end)?.[1] || ''
}
function script() {
  const [fig, model, video, sheet, ide] = states
  const progress = (start, end) => clamp((t - start) / (end - start))
  app = Math.min(step, 4)
  selection = ''
  view = ''
  mod.clear()
  switch (step) {
    case 0:
      view = shot([1.15, 'home'], [2.75, 'contrast'])
      fig.zoom = 1 + 0.13 * Math.sin(Math.PI * progress(4.6, 7.7))
      fig.x = 0
      fig.y = -23 * Math.sin(Math.PI * progress(4.6, 7.7))
      fig.layer = t > 5.3 && t < 7.3 ? 4 : 2
      fig.tool = 0
      break
    case 1:
      view = shot([1.6, ''], [4.6, 'fan'], [5, ''], [5.9, 'fan'], [7.4, 'context'])
      selection = t < 2.1 ? '' : t < 5 ? 'middle' : 'right'
      model.yaw = 0.48 + 1.4 * progress(2, 4.7) - 1.3 * progress(4.7, 8.6)
      model.pitch = 0.69 + 0.23 * Math.sin(Math.PI * progress(2, 6))
      model.rough = t < 7.4 ? 0.18 : 0.36
      model.mode = t < 7.4 ? 3 : 2
      model.size = 1
      model.metal = 0.92
      model.samples = t < 2 ? 96 : Math.round(24 + 104 * progress(4.7, 8.5))
      break
    case 2: {
      // Park the head while moving only V2. Rewind, then play at 24 fps.
      const drag = progress(1.9, 3.7)
      video.moving = t >= 1.6 && t < 4
      video.from = originalIn
      const offset = clipCenter(alignedIn) - clipCenter(originalIn)
      video.start = moveClip(originalIn, offset * drag * drag * (3 - 2 * drag))
      video.cut = null
      video.preview = t >= 5.4 && t < 11.65
      const scrub = progress(0, 1.4) - progress(4.5, 5)
      video.time = (24 + 60 * scrub + 150 * progress(5.4, 11.65)) / 192
      break
    }
    case 3:
      if (t < 2.2) app = 2
      view = shot([0.55, ''], [2.2, 'launch'], [3, ''], [3.9, 'fan'], [5.1, 'context'], [6.65, 'fan'])
      selection = t < 4 ? 'right' : 'upload'
      sheet.quote = 102 - 54 * progress(6.65, 7.6)
      sheet.cell = [3, t > 7.8 ? 10 : 7]
      break
    case 4:
      if (t < 1.8) app = 3
      view = shot([1.8, 'notice'], [2.6, ''], [5.8, 'voice'])
      ide.voice = progress(2.6, 5.8)
      ide.ts = false
      ide.patch = t >= 5.8
      ide.tests = Math.floor(4 * progress(5.8, 8))
      break
    case 5:
      for (const [name, start] of Object.entries(fileTimes)) {
        if (t >= start) view = name
      }
      break
  }
}
let visible = qa
function schedule() {
  cancelAnimationFrame(frameID)
  if (visible && !document.hidden && (playing || manual)) frameID = requestAnimationFrame(tick)
}
function tick(now) {
  if (lastTime != null && now - lastTime < 1000 / 40) {
    schedule()
    return
  }
  const dt = lastTime == null ? 0 : Math.min(0.15, (now - lastTime) / 1000)
  lastTime = now
  if (manual) {
    manual.fraction = clamp(manual.fraction + dt / manual.seconds)
    manual.update(manual.fraction)
    if (manual.fraction === 1) {
      const done = manual.done
      manual = null
      done()
    }
  } else if (playing) {
    t += dt
    if (t >= durations[step]) {
      if (step === 5) {
        t = durations[step]
        playing = false
        finished = true
      } else {
        step++
        t = 0
      }
    }
    script()
  }
  render()
  schedule()
}
function pause() {
  states[2].preview = false
  states[2].moving = false
  playing = false
  manual = null
  cancelAnimationFrame(frameID)
  $('.touch')?.remove()
  if (app === 2) render()
  else guide()
}
function animate(seconds, update, done) {
  if (qa || reduced.matches) {
    update(1)
    done()
    render()
    return
  }
  manual = { seconds, update, done, fraction: 0 }
  lastTime = null
  schedule()
}
function go(i, time = 0, run = !qa) {
  clearTimeout(holdTimer)
  fingers.clear()
  gesture = null
  step = i
  t = time
  manual = null
  finished = i === 5 && time === fileTimes.saved
  lastTime = null
  playing = run
  previousView = null
  script()
  render()
  schedule()
}
function direct(i) {
  go(i, [4.2, 1, marks.stage[2], 2.6, 2.1][i], false)
}
function play() {
  if (playing) {
    pause()
    return
  }
  if (finished) {
    go(0, 0, true)
    return
  }
  playing = true
  manual = null
  lastTime = null
  guide()
  schedule()
}
function compare() {
  pause()
  if (isCompare()) {
    view = previousView || ''
    previousView = null
    if (step === 0 && t < 2.75) t = 4.2
  } else {
    previousView = ['home', 'menu', 'more'].includes(view) ? '' : view
    view = 'contrast'
  }
  render()
}
$('#lang').onclick = () => {
  if (window.orbisLang) {
    window.orbisLang.toggle()
  } else {
    root.lang = tr('en', 'zh-CN')
    navigation()
    render()
  }
}
window.orbisLang?.subscribe(() => {
  syncStageLang()
  navigation()
  render()
})
$('#play').onclick = play
$('#again').onclick = () => go(step, 0, !qa)
$('#compare').onclick = compare
$('#steps').onclick = (e) => {
  const b = e.target.closest('button')
  if (b) go(+b.dataset.step, qa ? marks.stage[+b.dataset.step] : 0)
}
$('#apps').onclick = (e) => {
  const b = e.target.closest('button')
  if (b) direct(+b.dataset.index)
}
function resumeIfVisible() {
  lastTime = null
  schedule()
}
document.addEventListener('visibilitychange', resumeIfVisible)
new IntersectionObserver(([entry]) => {
  root.toggleAttribute('data-in-view', entry.isIntersecting)
  if (qa) return
  visible = entry.isIntersecting
  resumeIfVisible()
}).observe(root)

let clipboard,
  previous = 102
function paste(quote) {
  const sheet = states[3]
  previous = sheet.quote
  sheet.cell = [3, 7]
  animate(
    0.65,
    (f) => {
      sheet.quote = previous + (quote - previous) * f
    },
    () => {
      sheet.cell = [3, 10]
    },
  )
}
function command(id) {
  const [fig, model, video, sheet, ide] = states
  const old = view
  if (playing || manual) pause()
  view = ''
  selection = ''
  if (id.startsWith('app')) return direct(+id.slice(3))
  switch (id) {
    case 'connect':
      go(0, 1.15, !qa)
      return
    case 'native':
      if (step === 0) t = 4.2
      previousView = null
      break
    case 'ide':
      go(4, 2.1, !qa)
      return
    case 'voice':
      direct(4)
      view = 'voice'
      ide.voice = 0.3
      break
    case 'more':
    case 'launch':
    case 'menu':
    case 'export':
    case 'media':
    case 'render':
    case 'keyboard':
    case 'fan':
    case 'context':
    case 'contrast':
      view = id
      break
    case 'modifier':
    case 'key':
      view = old
      break
    case 'right':
      view = 'context'
      break
    case 'middle':
      if (app === 1) model.yaw += 0.38
      break
    case 'smooth':
      model.rough = model.rough === 0.18 ? 0.42 : 0.18
      model.mode = model.rough === 0.18 ? 3 : 2
      break
    case 'mirror':
      model.yaw = -model.yaw
      break
    case 'origin':
      model.yaw = 0
      model.pitch = 0.84
      break
    case 'copy':
      clipboard = app === 3 ? sheet.quote : fig.layer
      break
    case 'paste':
    case 'upload':
      if (app === 3) paste(id === 'upload' ? 48 : (clipboard ?? 48))
      else if (app === 0) fig.layer = clamp(clipboard ?? 4, 0, 7)
      break
    case 'undo':
      if (app === 3) paste(previous)
      else if (app === 1) model.yaw = 0.52
      else if (app === 0) Object.assign(fig, { zoom: 1, x: 0, y: 0, layer: 2 })
      else if (app === 2) {
        if (video.cut != null) video.cut = null
        else video.start = video.from ?? originalIn
      }
      break
    case 'files':
    case 'photo':
    case 'workspace':
      step = 5
      finished = false
      view = id
      t = fileTimes[id]
      break
    case 'snap':
    case 'pdf': {
      view = id === 'snap' ? 'sending' : 'receiving'
      const next = id === 'snap' ? 'uploaded' : 'saved'
      const start = fileTimes[view],
        seconds = fileTimes[next] - start
      t = start
      animate(
        seconds,
        (f) => {
          t = start + f * seconds
        },
        () => {
          view = next
          finished = next === 'saved'
        },
      )
      break
    }
  }
  render()
}
screen.addEventListener('click', (e) => {
  const b = e.target.closest('[data-op]')
  if (!b || (b.classList.contains('scrim') && b !== e.target)) return
  const op = b.dataset.op
  if (op === 'keyboard' || op === 'voice' || op === 'launch') {
    if (e.detail > 0) return
  }
  if (op === 'modifier') {
    const key = b.textContent
    if (key === 'Esc') {
      command('close')
      return
    }
    if (mod.has(key)) mod.delete(key)
    else mod.add(key)
    if (app === 2 && ['←', '→'].includes(key)) states[2].time = clamp(states[2].time + (key === '←' ? -1 : 1) / 192)
  }
  if (op === 'key' && app === 2) {
    if (b.textContent === 'M' && mod.has('⌘')) {
      command('media')
      return
    }
    if (b.textContent === 'C') states[2].cut = states[2].time
  }
  command(op)
})
const fingers = new Map()
let gesture, holdTimer
function point(e) {
  const r = screen.getBoundingClientRect(),
    scale = 396 / r.width
  return { x: (e.clientX - r.x) * scale, y: (e.clientY - r.y) * scale }
}
function pinch() {
  const [a, b] = fingers.values()
  return Math.hypot(a.x - b.x, a.y - b.y)
}
function startFan() {
  view = 'fan'
  gesture.dial = true
  selection = ''
  render()
}
const onPlay = (x, y) => view !== 'keyboard' && Math.abs(y - 254) < 12 && Math.abs(x - 263) < 15
function canvasTap(x, y, wasPreviewing) {
  const [fig, model, video, sheet, ide] = states
  switch (app) {
    case 0: {
      if (y >= 527 && x >= 66 && x < 330) {
        fig.tool = clamp(Math.round((x - 90) / 36), 0, 6)
        break
      }
      const hit = pickLayer(x, y, fig)
      if (hit >= 0) fig.layer = hit
      if (x > 350 && y < 35) fig.zoom = fig.zoom > 1 ? 1 : 1.25
      break
    }
    case 1:
      if (y < 58 && x > 293) model.mode = clamp(Math.floor((x - 293) / 23), 0, 3)
      break
    case 2:
      if (y < 35 && x > 151 && x < 211) view = 'media'
      else if (onPlay(x, y)) {
        if (wasPreviewing) break
        if (qa || reduced.matches) {
          video.time = video.start
          break
        }
        video.time = 0
        video.preview = true
        animate(
          8,
          (f) => {
            video.time = f
          },
          () => {
            video.preview = false
          },
        )
      } else if (y > 266 && y < 300) video.cut = video.time
      break
    case 3: {
      const cell = cellAt(x, y)
      if (cell) sheet.cell = cell
      break
    }
    case 4:
      if (y < 60 || x < 103) ide.ts = x > 270 || (x < 103 && y > 228)
      break
  }
}
function drag(g, x, y) {
  const [fig, model, video] = states
  if (app === 0 && g.x > 84 && g.x < 297 && g.v > 35 && g.v < 527) {
    fig.x = clamp(g.state.x + x - g.x, -192, 192)
    fig.y = clamp(g.state.y + y - g.v, -245, 162)
  }
  if (app === 1) {
    if (g.v > 490 && g.v < 538 && g.x >= 255) {
      model[g.v > 515 ? 'rough' : 'metal'] = clamp((x - 257) / 121, 0.05, 1)
    } else if (g.v > 55 && g.v < 414) {
      model.yaw = g.state.yaw + (x - g.x) * 0.016
      model.pitch = clamp(g.state.pitch + (g.v - y) * 0.009, 0.19, 1.45)
    }
  }
  if (app === 2) {
    const timeline = desktop.height === 818 ? 230 : 300
    if (g.clip) {
      if (g.moved) video.start = moveClip(g.state.start, x - g.x)
    } else if (g.v >= timeline) video.time = clamp((x - 85) / 304)
    else if (Math.abs(g.v - 235) < 12 && !onPlay(g.x, g.v)) video.time = clamp((x - 141) / 248)
  }
}
function zoom(value) {
  if (app === 0) states[0].zoom = clamp(value, 0.55, 3)
  if (app === 1) states[1].size = clamp(value, 0.5, 1.5)
}
screen.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  const { x, y } = point(e),
    op = e.target.closest('[data-op]')?.dataset.op
  const action = op || (y > 680 && !view ? 'launch' : e.target === desktop ? 'draw' : null)
  if (!['launch', 'draw', 'keyboard', 'voice'].includes(action)) return
  const wasPreviewing = app === 2 && states[2].preview
  pause()
  screen.setPointerCapture(e.pointerId)
  fingers.set(e.pointerId, { x, y })
  if (fingers.size === 2) {
    clearTimeout(holdTimer)
    gesture.pinch = pinch()
    gesture.moved = true
    return
  }
  if (fingers.size > 2) return
  const v = y - 42 + (app === 4 && view === 'keyboard' ? 139 : 0)
  gesture = { action, x, y, v, wasPreviewing, state: { ...states[app] } }
  if (action === 'keyboard') holdTimer = setTimeout(startFan, 245)
  if (action === 'voice') {
    step = app = 4
    view = 'voice'
    finished = false
    t = 2.6
    Object.assign(states[4], { voice: 0.08, ts: false, patch: false, tests: 0 })
    render()
    if (!qa)
      animate(
        2.3,
        (f) => {
          states[4].voice = 0.08 + 0.92 * f
          t = 2.6 + 3 * f
        },
        () => {},
      )
  }
  if (action === 'draw') {
    if (['fan', 'context'].includes(view)) {
      gesture.action = 'dismiss'
      view = ''
      render()
      return
    }
    if (app === 2) {
      const video = states[2]
      gesture.clip = onClip(x, v, video.start, view === 'keyboard')
      video.moving = gesture.clip
      if (gesture.clip) video.from = video.start
      drag(gesture, x, v)
    }
    render()
  }
})
screen.addEventListener('pointermove', (e) => {
  if (!gesture || !fingers.has(e.pointerId)) return
  const { x, y } = point(e),
    g = gesture
  fingers.set(e.pointerId, { x, y })
  if (g.pinch) {
    if (fingers.size >= 2) {
      zoom(((g.state.zoom || g.state.size) * pinch()) / g.pinch)
      render()
    }
    return
  }
  if (Math.hypot(x - g.x, y - g.y) > 4) g.moved = true
  if (g.action === 'keyboard' && g.moved) {
    clearTimeout(holdTimer)
    if (!g.dial) startFan()
    selection = fanHit(x, y)
    if (selection === 'middle' && app === 1) states[1].yaw = g.state.yaw + (x - 226) * 0.026
    render()
  } else if (g.action === 'draw' && g.moved) {
    drag(g, x, y - 42)
    render()
  }
})
function release(e) {
  if (!gesture || !fingers.delete(e.pointerId) || fingers.size) return
  clearTimeout(holdTimer)
  const g = gesture
  gesture = null
  if (g.clip) {
    states[2].moving = false
    if (e.type === 'pointercancel' || !g.moved) Object.assign(states[2], g.state)
    else render()
  }
  if (e.type === 'pointercancel') {
    command('close')
    return
  }
  if (g.action === 'draw' && !g.moved) {
    canvasTap(g.x, g.v, g.wasPreviewing)
    render()
  }
  if (g.action === 'launch') command('launch')
  if (g.action === 'keyboard') command(g.dial ? selection || 'close' : 'keyboard')
  if (g.action === 'voice') go(4, qa ? 8.6 : 5.8, !qa)
}
screen.addEventListener('pointerup', release)
screen.addEventListener('pointercancel', release)
screen.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  if (e.target === desktop) command('context')
})
desktop.addEventListener(
  'wheel',
  (e) => {
    if (app > 1) return
    e.preventDefault()
    pause()
    zoom((states[app].zoom || states[app].size) * Math.exp(-e.deltaY * 0.002))
    render()
  },
  { passive: false },
)
desktop.addEventListener('pointermove', (e) => {
  if (gesture) return
  const { x, y } = point(e)
  let hint = ''
  if (app === 0 && y >= 569 && y <= 613 && x >= 66 && x < 330) {
    const tools = tr(
      ['移动 V', '画框 F', '分区 S', '钢笔 P', '文字 T', '资源', '开发模式'],
      ['Move V', 'Frame F', 'Section S', 'Pen P', 'Text T', 'Resources', 'Dev Mode'],
    )
    hint = tools[clamp(Math.round((x - 90) / 36), 0, 6)]
  }
  if (app === 2) {
    const clip = onClip(x, y - 42, states[2].start, view === 'keyboard')
    const play = onPlay(x, y - 42)
    desktop.style.cursor = clip ? 'grab' : play ? 'pointer' : 'ew-resize'
    if (clip) hint = tr('拖动特写片段', 'Drag the close-up')
  }
  if (app === 1 && x >= 293 && x < 385 && y >= 74 && y < 95) {
    const modes = tr(
      ['线框', '实体', '材质预览', 'Cycles 渲染'],
      ['Wireframe', 'Solid', 'Material Preview', 'Cycles Rendered'],
    )
    hint = modes[Math.floor((x - 293) / 23)]
  }
  if (app === 1 && x >= 154 && x <= 180 && y > 484 && y < 621) {
    const props = tr(
      ['渲染', '输出', '世界', '物体', '修改器', '材质'],
      ['Render', 'Output', 'World', 'Object', 'Modifiers', 'Material'],
    )
    hint = props[Math.floor((y - 484) / 23)]
  }
  desktop.title = hint
})
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing || document.hidden) return
  if (document.activeElement !== document.body && !root.contains(document.activeElement)) return
  const bounds = root.getBoundingClientRect()
  if (bounds.bottom <= 0 || bounds.top >= innerHeight) return
  if (e.key === 'Escape') command('close')
  if (app !== 0 || view || e.metaKey || e.ctrlKey || e.altKey) return
  const index = ['v', 'f', 's', 'p', 't'].indexOf(e.key.toLowerCase())
  if (index >= 0) {
    pause()
    states[0].tool = index
    render()
  }
})

function syncAppearance() {
  const theme = document.documentElement.dataset.ob
  if (!theme || theme === root.dataset.ob) return
  root.dataset.ob = theme
  root.classList.toggle('dark', theme.endsWith('dark'))
  if (root.dataset.ready) {
    paintKey = null
    render()
  }
}
syncAppearance()
window.orbisAppearance.subscribe(syncAppearance)
new MutationObserver(syncAppearance).observe(document.documentElement, { attributeFilter: ['data-ob'] })
navigation()
await loadImages()
const initial = clamp(Number.parseInt(params.get('step'), 10) || 1, 1, 6) - 1,
  sub = params.get('sub')
const checkpoint = Object.hasOwn(marks, sub) ? marks[sub] : marks.stage
go(initial, qa || sub ? checkpoint[initial] : 0, !qa && !reduced.matches)
if (sub === 'contrast') compare()

root.dataset.ready = 'true'
