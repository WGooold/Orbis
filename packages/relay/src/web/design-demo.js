const tr = (zh, en) => (typeof document !== 'undefined' && document.documentElement?.lang === 'en' ? en : zh);

// A finite local dispatch. Approval only selects an ending for this example.
const workers = [
  { name: 'Claude Code', image: 'lobe-claudecode-color', task: '导出面板', taskEn: 'Export UI', file: 'Export.tsx',
    old: 'save(photo)', change: 'exportAlbum(selection)',
    note: '导出面板改为读取当前选中的照片。', noteEn: 'Reads the current photo selection from the export sheet.' },
  { name: 'Codex', image: 'lobe-codex-color', task: '图像编码', taskEn: 'Encoder', file: 'encode.ts',
    old: 'encode(image)', change: 'encode(image, { quality: .85 })',
    note: '采用 85% 的编码质量，减小导出文件的体积。', noteEn: 'Encodes exports at 85% quality to cut file size.' },
  { name: 'DeepSeek', image: 'deepseek', task: '交叉审查', taskEn: 'Review', file: 'encode.ts',
    old: 'encode(image, { quality: .85 })', change: 'encode(image, { quality })',
    note: '固定压缩会丢掉原片细节。建议把画质选择交给用户。', noteEn: 'Fixed compression drops fine detail—expose quality as a user option.' },
];

const phases = [
  { title: '准备派工', titleEn: 'Ready', steps: ['待开始', '待开始', '待开始'], stepsEn: ['Queued', 'Queued', 'Queued'], done: [false, false, false] },
  { title: '并行开发', titleEn: 'Running in parallel', steps: ['修改中', '编码中', '等待中'], stepsEn: ['Editing', 'Coding', 'Waiting'], done: [false, false, false] },
  { title: '并行开发', titleEn: 'Running in parallel', steps: ['已完成', '测试中', '等待中'], stepsEn: ['Done', 'Testing', 'Waiting'], done: [true, false, false] },
  { title: '交叉审查', titleEn: 'Cross-review', steps: ['已完成', '已完成', '审查中'], stepsEn: ['Done', 'Done', 'Reviewing'], done: [true, true, false] },
  { title: '等待决策', titleEn: 'Needs your call', steps: ['已完成', '已完成', '已审查'], stepsEn: ['Done', 'Done', 'Reviewed'], done: [true, true, true] },
  { title: '已完成', titleEn: 'Completed', steps: ['已完成', '已完成', '已审查'], stepsEn: ['Done', 'Done', 'Reviewed'], done: [true, true, true] },
];

function normalizeChoice(raw) {
  if (raw === '保留原图' || raw === 'original') return 'original';
  if (raw === '压缩导出' || raw === 'compress') return 'compress';
  return raw;
}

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
  const taskLabel = worker => tr(worker.task, worker.taskEn);

  list.innerHTML = workers.map((worker, i) => `<button data-worker="${i}">${icon(worker)}
    <span><b>${worker.name}</b><small>${taskLabel(worker)}</small></span><output></output><i class="ico i-next"></i></button>`).join('');
  pipeline.insertAdjacentHTML('beforeend', workers.map((worker, i) => `<button data-worker="${i}" aria-label="${worker.name} ${taskLabel(worker)}">${icon(worker)}<span>${taskLabel(worker)}</span></button>`).join(''));

  function renderPhase() {
    if (!sheet.hidden && opener) updateSheet();
    const spec = phases[phase];
    const title = tr(spec.title, spec.titleEn);
    const steps = tr(spec.steps, spec.stepsEn);
    root.querySelector('#bot-state').textContent = title;
    list.querySelectorAll('output').forEach((output, i) => {
      output.textContent = steps[i];
      output.classList.toggle('done', spec.done[i]);
    });
    if (phase === 0) {
      decision.innerHTML = `<p>${tr('两名工人分别开发界面和编码器，完成后交给 DeepSeek 复核。', 'Two workers build the UI and encoder in parallel, then DeepSeek reviews both.')}</p><button class="confirm" data-dispatch>${tr('并行派工', 'Dispatch in parallel')}</button>`;
    } else if (phase < 4) {
      const notes = tr(
        ['已在两个独立工作树中开始开发。', '导出面板已完成，正在验证图像编码。', '两份变更已交给 DeepSeek 交叉审查。'],
        ['Building in two isolated Git worktrees.', 'Export UI is done; running encoder checks.', 'DeepSeek is cross-reviewing both diffs.'],
      );
      decision.innerHTML = `<b>${title}</b><p>${notes[phase - 1]}</p><div class="runway"></div>`;
    } else if (phase === 4) {
      const compressChoice = tr('压缩导出', 'compress');
      const originalChoice = tr('保留原图', 'original');
      decision.innerHTML = `<b><i class="ico i-branch"></i>${tr('需要你决定', 'Your decision')}</b><p>${tr('压缩会损失照片细节。默认导出原图，还是优先减小文件体积？', 'Compression softens fine grain. Keep originals by default, or optimize file size?')}</p>
        <div><button data-choice="${compressChoice}">${tr('压缩导出', 'Smaller files')}</button><button class="confirm" data-choice="${originalChoice}">${tr('保留原图', 'Keep originals')}</button></div>`;
    } else {
      const isOriginal = normalizeChoice(choice) === 'original';
      const chosenLabelZh = isOriginal ? '保留原图' : choice === 'compress' ? '压缩导出' : choice;
      const chosenLabelEn = isOriginal ? 'Keep originals' : 'Smaller files';
      const detail = isOriginal
        ? tr('默认导出原始文件，压缩作为可选项。', 'Originals export by default, with compression optional. ')
        : tr('默认以 85% 画质导出，原片不变。', 'Exports default to 85% quality while originals stay untouched. ');
      decision.innerHTML = `<b><i class="ico i-check"></i>${tr(`已采用「${chosenLabelZh}」`, `Applied: ${chosenLabelEn}`)}</b><p>${detail}${tr('两项任务已完成。', 'Both tasks merged.')}</p>`;
    }
  }

  function advance(next) {
    clearTimeout(timer);
    phase = next;
    root.dataset.phase = phase;
    renderPhase();
    if (next > 0 && next < 4) {
      timer = setTimeout(() => advance(next + 1), 1050);
    }
  }

  function updateSheet() {
    const index = Number(opener.dataset.worker);
    const worker = workers[index];
    const ready = phase >= [2, 3, 4][index];
    sheet.querySelector('div').innerHTML = `<h3>${icon(worker)}${worker.name}</h3><p>${taskLabel(worker)} / ${worker.file}</p>
      ${ready ? `<pre class="code-diff"><del>− ${worker.old}</del><ins>+ ${worker.change}</ins></pre><p>${tr(worker.note, worker.noteEn)}</p>` : `<p>${tr('变更尚未就绪，任务完成后可查看。', 'Diff not ready yet—check back once this worker finishes.')}</p>`}`;
  }

  function refreshLocale() {
    list.querySelectorAll('small')?.forEach((el, i) => { el.textContent = taskLabel(workers[i]); });
    pipeline.querySelectorAll?.('button[data-worker]')?.forEach((btn, i) => {
      btn.setAttribute('aria-label', `${workers[i].name} ${taskLabel(workers[i])}`);
      const span = btn.querySelector('span');
      if (span) span.textContent = taskLabel(workers[i]);
    });
    renderPhase();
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
  if (typeof window !== 'undefined') window.orbisLang?.subscribe(refreshLocale);
  advance(0);
  // Play once, never overwrite manual dispatch, and leave the decision to the visitor.
  const entry = new IntersectionObserver(entries => {
    if (!entries.some(item => item.isIntersecting)) return;
    entry.disconnect();
    if (!phase) advance(matchMedia('(prefers-reduced-motion: reduce)').matches ? 4 : 1);
  }, {threshold: .4});
  entry.observe(list);
}
