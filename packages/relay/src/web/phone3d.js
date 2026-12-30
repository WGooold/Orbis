// Keep the same physical dimensions as the Stage handset. Only the status artwork is shared.
export function mountPhones() {
  const resize = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) {
      target.style.setProperty('--fit', contentRect.width / 420);
    }
  });
  for (const container of document.querySelectorAll('.handset')) {
    const shell = document.createElement('div');
    shell.className = 'phone';
    shell.innerHTML = `<i class="side"></i><i class="side"></i><i class="side"></i><i class="side"></i>
      <div class="glass"><div class="screen"><div class="status" aria-hidden="true"></div><div class="indicator"></div></div></div>`;
    const status = document.querySelector('#stage #status');
    shell.querySelector('.status').append(...status.cloneNode(true).childNodes);
    shell.querySelector('.indicator').before(...container.childNodes);
    container.append(shell);
    resize.observe(container);
  }
}
