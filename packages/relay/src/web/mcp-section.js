import { hero } from './stage/metal.js';

// These fixtures update only the illustrated laptop. No MCP endpoint or OS permissions are used.
const photos = [
  ['camera-desk', 'Studio Notes'], [null, 'Fine Tuning'],
  ['studio-cmf-shot', 'Materials'], [null, 'Studio 01'],
];
const prompts = [
  { tool: 'read_file', label: '读代码', request: '看看封面标题用了多大的字。' },
  { tool: 'edit_file', label: '改文件', request: '切换一下封面标题的字号。' },
  { tool: 'run_command', label: '跑测试', request: '在本机跑一遍相册测试。' },
  { tool: 'desktop_mouse', label: '点下一张', request: '帮我点开下一张照片。' },
  { tool: 'desktop_screenshot', label: '截屏', request: '截一张当前页面给我看。' },
];

export function setupMcp() {
  const root = document.querySelector('#mcp');
  const chat = root.querySelector('#exchange');
  const panel = root.querySelector('.tool-output');
  const title = root.querySelector('#window-title');
  const access = root.querySelector('#connection');
  const admin = root.querySelector('#admin-mode');
  const revoke = root.querySelector('#revoke');
  const options = root.querySelector('#prompts');
  const strip = root.querySelector('.film-strip');
  const gallery = root.querySelector('.photo-site');
  let photo = 0;
  let large = false;
  let online = true;
  let elevated = false;
  let pending;

  // Two different crops of the Stage product camera, without a duplicate image download.
  function productShot(canvas, index) {
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#d1cdc4';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const crop = index === 1 ? [300, 220, 435, 180] : [0, 148, 800, 330];
    ctx.drawImage(hero(), ...crop, 0, 0, canvas.width, canvas.height);
  }
  function displayPhoto(index) {
    photo = index;
    const [file, name] = photos[photo];
    const canvas = gallery.querySelector('canvas');
    canvas.hidden = Boolean(file);
    if (file) gallery.style.setProperty('--photo', `url(stage/assets/${file}.jpg)`);
    else productShot(canvas, index);
    gallery.querySelector('.photo-cover span').textContent = name;
    [...strip.children].forEach((button, i) => button.setAttribute('aria-pressed', i === index));
    panel.hidden = true;
    title.textContent = 'localhost:5173 / forma';
  }
  for (const [i, [file, name]] of photos.entries()) {
    const button = document.createElement('button');
    button.setAttribute('aria-label', name);
    if (file) button.innerHTML = `<img src="assets/stage/assets/${file}.jpg" alt="">`;
    else {
      const canvas = document.createElement('canvas');
      productShot(canvas, i);
      button.append(canvas);
    }
    button.addEventListener('click', () => displayPhoto(i));
    strip.append(button);
  }

  panel.querySelector('button').addEventListener('click', () => displayPhoto(photo));

  function result(tool) {
    const size = () => large ? 64 : 42;
    if (tool === 'read_file') {
      title.textContent = 'forma / src / cover.css';
      panel.querySelector('div').innerHTML = `<pre><span>01</span>  .cover h1 {\n<span>02</span>    font-family: Georgia;\n<span>03</span>    <b>font-size: ${size()}px;</b>\n<span>04</span>    color: white;\n<span>05</span>  }</pre>`;
      panel.hidden = false;
      return `在 cover.css 第 3 行，标题字号是 ${size()}px。`;
    }
    if (tool === 'run_command') {
      title.textContent = 'Terminal / forma';
      panel.querySelector('div').innerHTML = '<pre>$ npm test -- gallery\n\n<b>✓</b> gallery.test.ts (3 tests)\n\nTests    <b>3 passed</b>\nDuration  284 ms</pre>';
      panel.hidden = false;
      return `以${elevated ? '管理员' : '普通用户'}身份运行，3 项测试全部通过。`;
    }
    if (tool === 'desktop_screenshot') return '这是当前电脑画面。';
    displayPhoto(tool === 'desktop_mouse' ? (photo + 1) % photos.length : photo);
    if (tool === 'edit_file') {
      large = !large;
      gallery.classList.toggle('large', large);
      return `已把 cover.css 中的字号改为 ${size()}px，预览已刷新。`;
    }
    return `已点开第 ${photo + 1} 张「${photos[photo][1]}」。`;
  }

  function respond(index, initial = false) {
    if (!online) return;
    clearTimeout(pending);
    const {tool, request} = prompts[index];
    [...options.children].forEach((button, i) => button.setAttribute('aria-pressed', i === index));
    chat.innerHTML = `<p class="request">${request}</p><div class="tool-line"><i class="ico i-desktop"></i><code>${tool}</code><span>执行中</span></div>`;
    const next = (photo + 1) % photos.length;
    gallery.parentElement.style.setProperty('--target', `${26 + next * 16}%`);
    root.dataset.tool = tool;
    function finish() {
      delete root.dataset.tool;
      const text = result(tool);
      chat.querySelector('.tool-line span').textContent = '已完成';
      const reply = document.createElement('div');
      reply.className = 'result';
      reply.textContent = text;
      if (tool === 'desktop_screenshot') {
        const preview = (panel.hidden ? gallery : panel).cloneNode(true);
        const sources = gallery.querySelectorAll('canvas');
        preview.querySelectorAll('canvas').forEach((canvas, i) => canvas.getContext('2d').drawImage(sources[i], 0, 0));
        preview.inert = true;
        preview.setAttribute('aria-hidden', 'true');
        reply.append(preview);
      }
      chat.append(reply);
    }
    if (initial) finish();
    else pending = setTimeout(finish, 800);
  }
  prompts.forEach(({label}, i) => {
    const button = document.createElement('button');
    button.textContent = label;
    button.addEventListener('click', () => respond(i));
    options.append(button);
  });
  function permissions() {
    access.innerHTML = online ? `<i class="ico i-lock"></i>TLS / ${elevated ? '管理员' : '普通用户'}` : '设备已撤销';
    admin.setAttribute('aria-pressed', elevated);
    admin.textContent = elevated ? '收回权限' : '本会话提权';
    admin.disabled = !online;
    revoke.textContent = online ? '撤销连接' : '重新连接';
    for (const button of options.children) button.disabled = !online;
  }
  admin.addEventListener('click', () => {
    elevated = !elevated;
    permissions();
  });
  revoke.addEventListener('click', () => {
    online = !online;
    elevated = false;
    permissions();
    if (online) respond(4);
    else {
      clearTimeout(pending);
      delete root.dataset.tool;
      chat.textContent = '已断开连接并收回本次会话权限。Gemini 无法再调用本机工具。';
    }
  });
  displayPhoto(0);
  permissions();
  respond(4, true);
}
