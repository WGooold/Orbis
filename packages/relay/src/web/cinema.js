import { mountPhones } from './phone3d.js';
import { setupBot } from './design-demo.js';
import { setupMcp } from './mcp-section.js';

const tr = (zh, en) => (typeof document !== 'undefined' && document.documentElement?.lang === 'en' ? en : zh);

// Local examples only. Each agent owns a separate conversation and test run.
const agents = [
  { name: 'Claude Code', image: 'lobe-claudecode-color.svg', file: 'cover.css',
    request: '封面别用黑白了，保留胶片的暖色。', requestEn: 'Keep the warm film tones on the cover.',
    answer: '恢复了原片的色彩，稍微加了点暖调。拖动分隔线，看看和原来有什么不同。',
    answerEn: 'Restored original color with subtle warmth. Drag the slider to compare.',
    before: 'grayscale(1)', after: 'sepia(.28) saturate(1.3)' },
  { name: 'Codex', image: 'lobe-codex-color.svg', file: 'gallery.css',
    request: '相册里的暗部太重了。', requestEn: 'Shadows in the gallery feel crushed.',
    answer: '把缩略图的亮度调回正常值。笔尖下面的阴影清楚多了。',
    answerEn: 'Lifted thumbnail brightness so shadow detail under the nib reads clearly.',
    before: 'brightness(.55)', after: 'brightness(1.05)' },
  { name: 'Codex Desktop', image: 'codex.svg', file: 'focus.css',
    request: '照片打开后还是糊的。', requestEn: 'Full-res photos still look blurry.',
    answer: '移除了高清图上的占位模糊效果。现在可以看清笔尖的细节了。',
    answerEn: 'Cleared the leftover placeholder blur. Fine nib details are sharp now.',
    before: 'blur(5px)', after: 'none' },
  { name: 'DeepSeek', image: 'deepseek.svg', file: 'paper.css',
    request: '纸张看起来有点灰。', requestEn: 'The paper stock looks a bit flat.',
    answer: '增强了纸张和背景的对比度，保留了桌面的反光。',
    answerEn: 'Boosted contrast between the sheet and desk while keeping surface glare.',
    before: 'contrast(.55)', after: 'contrast(1.2)' },
  { name: 'Antigravity', image: 'antigravity.svg', file: 'palette.css',
    request: '去掉照片上的紫色偏光。', requestEn: 'Remove the purple cast on the shots.',
    answer: '移除了相册里多余的色相旋转，恢复原来的青色。',
    answerEn: 'Dropped the stray hue rotation and brought back the natural cyan tone.',
    before: 'hue-rotate(90deg)', after: 'none' },
  { name: 'Kimi Code', image: 'kimi-code.svg', file: 'print.css',
    request: '试试黑白印刷的效果。', requestEn: 'Preview this in monochrome print.',
    answer: '在打印预览中去掉颜色，只保留明暗层次。原图没有改动。',
    answerEn: 'Switched print preview to grayscale tonal range without touching originals.',
    before: 'none', after: 'grayscale(1)' },
  { name: 'OpenCode', image: 'opencode-light.svg', file: 'color.css',
    request: '蓝色太艳，收一点。', requestEn: 'Dial back the oversaturated blues.',
    answer: '降低了饱和度，衬衫的颜色柔和了些。',
    answerEn: 'Pulled saturation down so the blue fabric sits much softer in the frame.',
    before: 'saturate(2.1)', after: 'saturate(.65)' },
  { name: 'Pi', image: 'pi.svg', file: 'proof.css',
    request: '预览里的纸面过曝了。', requestEn: 'The paper highlights are blown out.',
    answer: '降低了曝光，纸面上的线条又能看清了。',
    answerEn: 'Lowered exposure slightly so the ruled lines on the page come back.',
    before: 'brightness(1.6)', after: 'brightness(.98)' },
  { name: 'Hermes', image: 'lobe-hermesagent.svg', file: 'archive.css',
    request: '给归档照片加一点旧相纸的感觉。', requestEn: 'Give archive shots an aged-paper look.',
    answer: '加了褐色调，稍微降低对比度，模拟旧相纸的质感。',
    answerEn: 'Added warm sepia toning with softer contrast for a vintage print feel.',
    before: 'none', after: 'sepia(.85) contrast(.85)' },
  { name: 'OpenClaw', image: 'lobe-openclaw-color.svg', file: 'scan.css',
    request: '底片预览的颜色反了。', requestEn: 'Negative preview colors are inverted.',
    answer: '移除了重复的反色处理，预览和扫描件现在一致了。',
    answerEn: 'Removed the double inversion so previews match the scanned film.',
    before: 'invert(1)', after: 'none' },
];

function mark(agent) {
  return `<img src="assets/promo/agents/${agent.image}" alt="">` + (agent.name === 'OpenCode'
    ? '<img src="assets/promo/agents/opencode-dark.svg" alt="">' : '');
}

function setupSessions() {
  const root = document.querySelector('#agents');
  const feed = root.querySelector('#agent-feed');
  const picker = root.querySelector('#sessions');
  const send = root.querySelector('#agent-send');
  const views = root.querySelectorAll('[data-view]');
  const sessions = agents.map(agent => ({ ...agent, view: 'preview', split: 42, run: 0 }));
  let current = sessions[0];
  picker.innerHTML = agents.map(agent => `<button aria-label="${agent.name}">${mark(agent)}<span>${agent.name}</span></button>`).join('');

  function preview() {
    return `<div class="comparison">
      <div class="old-photo"></div><div class="new-photo"></div>
      <span class="split-grip"><svg viewBox="0 0 24 24"><path d="m9 8-4 4 4 4m6-8 4 4-4 4"/></svg></span>
      <input type="range" min="5" max="95" value="${current.split}" aria-label="${tr('拖动对比修改前后的照片', 'Drag to compare before and after')}">
      <div class="captions"><span>${tr('修改前', 'Before')}</span><span>${tr('修改后', 'After')}</span></div>
    </div>`;
  }

  function terminal() {
    const lines = [
      '$ git status --short', ` M src/${current.file}`, '$ npm test -- gallery',
      '  RUN  gallery.test.ts',
      tr('  ✓ 封面样式', '  ✓ cover styles'),
      tr('  ✓ 移动端裁切', '  ✓ mobile crop'),
      tr('  ✓ 文件导出', '  ✓ export pipeline'),
      '  3 passed  /  3 tests',
    ];
    const count = current.run ? current.run + 3 : 2;
    return `<pre class="console-output">${lines.slice(0, count).join('\n')}<i></i></pre>`;
  }

  function updateRunStatus() {
    const { run } = current;
    const running = run > 0 && run < 5;
    feed.querySelector('.reply span').textContent = run === 5
      ? tr('测试通过', 'Passed')
      : running ? tr('运行中', 'Running') : tr('已修改', 'Updated');
    send.disabled = running;
    const label = running
      ? tr('正在运行测试…', 'Running tests…')
      : run ? tr('再跑一次测试', 'Run tests again') : tr('帮我跑一下相册测试', 'Run the gallery tests');
    send.innerHTML = `${label}<i class="ico i-arrow-up"></i>`;
  }

  function render() {
    const { file, before, after, view } = current;
    const diff = `<pre class="code-diff">  .cover img {\n<del>−   filter: ${before};</del><ins>+   filter: ${after};</ins>  }</pre>`;
    feed.innerHTML = `<p class="request">${tr(current.request, current.requestEn)}</p>
      <div class="reply">${mark(current)}<b>${current.name}</b><span></span></div>
      <p class="answer">${tr(current.answer, current.answerEn)}</p>
      <div class="file-label"><i class="ico i-doc"></i>${view === 'terminal' ? 'forma / main' : file}<span>+1</span><span>−1</span></div>
      ${view === 'preview' ? preview() : view === 'diff' ? diff : terminal()}`;
    feed.style.setProperty('--old', before);
    feed.style.setProperty('--new', after);
    feed.style.setProperty('--split', `${current.split}%`);
    for (const button of views) button.setAttribute('aria-pressed', button.dataset.view === view);
    updateRunStatus();
  }

  function select(session) {
    current = session;
    root.querySelector('#agent-name').textContent = session.name;
    root.querySelector('#agent-identity').innerHTML = `${mark(session)}${session.name}`;
    [...picker.children].forEach((button, i) => button.setAttribute('aria-pressed', sessions[i] === session));
    render();
  }
  [...picker.children].forEach((button, i) => button.addEventListener('click', () => select(sessions[i])));
  for (const button of views) button.addEventListener('click', () => {
    current.view = button.dataset.view;
    render();
  });
  feed.addEventListener('input', event => {
    current.split = event.target.valueAsNumber;
    feed.style.setProperty('--split', `${current.split}%`);
  });
  send.addEventListener('click', () => {
    const session = current;
    session.view = 'terminal';
    session.run = 1;
    render();
    const timer = setInterval(() => {
      session.run++;
      if (session.run === 5) clearInterval(timer);
      if (session === current) {
        if (session.view === 'terminal') feed.querySelector('.console-output').outerHTML = terminal();
        if (session.run === 5) updateRunStatus();
      }
    }, 340);
  });
  if (typeof window !== 'undefined') window.orbisLang?.subscribe(render);
  select(current);
  // Demonstrate the draggable comparison once. A real gesture takes precedence.
  const hint = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    hint.disconnect();
    const input = feed.querySelector('input');
    if (!input || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const start = performance.now();
    function sweep(now) {
      if (!input.isConnected || input.matches(':focus, :active')) return;
      const t = Math.min(1, (now - start) / 1600);
      const offset = 27 * Math.sin(t * Math.PI) ** 2;
      feed.style.setProperty('--split', `${current.split + offset}%`);
      if (t < 1) requestAnimationFrame(sweep);
    }
    requestAnimationFrame(sweep);
  }, {threshold: .7});
  hint.observe(feed);
}

mountPhones();
setupSessions();
setupBot();
setupMcp();
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) entry.target.classList.toggle('on-screen', entry.isIntersecting);
});
document.querySelectorAll('.story').forEach(section => observer.observe(section));
