// A finite local dispatch. Approval only selects an ending for this example.
const workers = [
  { name: 'Claude Code', image: 'lobe-claudecode-color', task: '导出面板', file: 'Export.tsx',
    old: 'save(photo)', change: 'exportAlbum(selection)', note: '导出面板改为读取当前选中的照片。' },
  { name: 'Codex', image: 'lobe-codex-color', task: '图像编码', file: 'encode.ts',
    old: 'encode(image)', change: 'encode(image, { quality: .85 })', note: '采用 85% 的编码质量，减小导出文件的体积。' },
  { name: 'DeepSeek', image: 'deepseek', task: '交叉审查', file: 'encode.ts',
    old: 'encode(image, { quality: .85 })', change: 'encode(image, { quality })', note: '固定压缩会丢掉原片细节。建议把画质选择交给用户。' },
];

const phases = [
  { title: '准备派工', steps: ['待开始', '待开始', '待开始'] },
  { title: '并行开发', steps: ['修改中', '编码中', '等待中'] },
  { title: '并行开发', steps: ['已完成', '测试中', '等待中'] },
  { title: '交叉审查', steps: ['已完成', '已完成', '审查中'] },
  { title: '等待决策', steps: ['已完成', '已完成', '已审查'] },
  { title: '已完成', steps: ['已完成', '已完成', '已审查'] },
];

export function setupBot() {
  const root = document.querySelector('#bot');
  const pipeline = root.querySelector('#pipeline');
  const list = root.querySelector('#workers');
  const decision = root.querySelector('#decision');
  const sheet = root.querySelector('.changes-sheet');
  let phase = 0;
  let timer;
  let opener;
  let choice = '';
  const icon = worker => `<img src="assets/promo/agents/${worker.image}.svg" alt="">`;
  list.innerHTML = workers.map((worker, i) => `<button data-worker="${i}">${icon(worker)}
    <span><b>${worker.name}</b><small>${worker.task}</small></span><output></output><i class="ico i-next"></i></button>`).join('');
  pipeline.insertAdjacentHTML('beforeend', workers.map((worker, i) => `<button data-worker="${i}" aria-label="${worker.name} ${worker.task}">${icon(worker)}<span>${worker.task}</span></button>`).join(''));

  function advance(next) {
    clearTimeout(timer);
    phase = next;
    root.dataset.phase = phase;
    if (!sheet.hidden) updateSheet();
    const {title, steps} = phases[phase];
    root.querySelector('#bot-state').textContent = title;
    list.querySelectorAll('output').forEach((output, i) => {
      output.textContent = steps[i];
      output.classList.toggle('done', steps[i].startsWith('已'));
    });
    if (next === 0) {
      decision.innerHTML = '<p>两名工人分别开发界面和编码器，完成后交给 DeepSeek 复核。</p><button class="confirm" data-dispatch>并行派工</button>';
    } else if (next < 4) {
      const notes = ['已在两个独立工作树中开始开发。', '导出面板已完成，正在验证图像编码。', '两份变更已交给 DeepSeek 交叉审查。'];
      decision.innerHTML = `<b>${title}</b><p>${notes[next - 1]}</p><div class="runway"></div>`;
      timer = setTimeout(() => advance(next + 1), 1050);
    } else if (next === 4) {
      decision.innerHTML = `<b><i class="ico i-branch"></i>需要你决定</b><p>压缩会损失照片细节。默认导出原图，还是优先减小文件体积？</p>
        <div><button data-choice="压缩导出">压缩导出</button><button class="confirm" data-choice="保留原图">保留原图</button></div>`;
    } else {
      decision.innerHTML = `<b><i class="ico i-check"></i>已采用「${choice}」</b><p>${choice === '保留原图' ? '默认导出原始文件，压缩作为可选项。' : '默认以 85% 画质导出，原片不变。'}两项任务已完成。</p>`;
    }
  }

  function updateSheet() {
    const index = Number(opener.dataset.worker);
    const worker = workers[index];
    const ready = phase >= [2, 3, 4][index];
    sheet.querySelector('div').innerHTML = `<h3>${icon(worker)}${worker.name}</h3><p>${worker.task} / ${worker.file}</p>
      ${ready ? `<pre class="code-diff"><del>− ${worker.old}</del><ins>+ ${worker.change}</ins></pre><p>${worker.note}</p>` : '<p>变更尚未就绪，任务完成后可查看。</p>'}`;
  }

  function closeSheet() {
    sheet.hidden = true;
    opener?.focus({preventScroll: true});
  }
  sheet.querySelector('button').addEventListener('click', closeSheet);
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !sheet.hidden) closeSheet();
  });
  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.id === 'bot-reset') {
      sheet.hidden = true;
      advance(0);
    } else if (button.hasAttribute('data-dispatch')) {
      advance(1);
    } else if (button.dataset.choice && phase === 4) {
      choice = button.dataset.choice;
      advance(5);
    } else if (button.hasAttribute('data-worker')) {
      opener = button;
      updateSheet();
      sheet.hidden = false;
      sheet.querySelector('button').focus({preventScroll: true});
    }
  });
  advance(0);
  // Play once, never overwrite manual dispatch, and leave the decision to the visitor.
  const entry = new IntersectionObserver(entries => {
    if (!entries.some(item => item.isIntersecting)) return;
    entry.disconnect();
    if (!phase) advance(matchMedia('(prefers-reduced-motion: reduce)').matches ? 4 : 1);
  }, {threshold: .4});
  entry.observe(list);
}
