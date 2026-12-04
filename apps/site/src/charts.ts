// Hover tooltips for the benchmark bars (the bars themselves are static HTML from build.mjs).
const tip = document.createElement('div');
tip.className = 'tip';
document.body.appendChild(tip);
for (const el of document.querySelectorAll<HTMLElement>('[data-tip]')) {
  el.addEventListener('pointermove', (e) => {
    tip.innerHTML = '';
    const b = document.createElement('b');
    b.textContent = el.dataset.tipTitle ?? '';
    tip.append(b, el.dataset.tip ?? '');
    tip.style.display = 'block';
    tip.style.left = `${Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)}px`;
    tip.style.top = `${e.clientY + 14}px`;
  });
  el.addEventListener('pointerleave', () => (tip.style.display = 'none'));
}
