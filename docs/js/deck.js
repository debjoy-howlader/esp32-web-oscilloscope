// Home page screenshot carousel. The arrow buttons, a click on the screenshot that peeks out, or the arrow keys change it.
(function () {
  const deck = document.querySelector('.deck'); if (!deck) return;
  const cards = [...deck.querySelectorAll('.shotcard')], n = cards.length;
  const cap = deck.querySelector('.cap'), count = deck.querySelector('.count');
  let front = 0;
  function show(i) {
    front = (i + n) % n;
    cards.forEach((c, k) => { const pos = (k - front + n) % n; c.dataset.pos = pos === n - 1 && n > 2 ? 'last' : pos; c.setAttribute('aria-hidden', pos ? 'true' : 'false'); });
    cap.textContent = cards[front].dataset.cap;
    count.textContent = (front + 1) + ' / ' + n;
  }
  deck.querySelector('.next').addEventListener('click', () => show(front + 1));
  deck.querySelector('.prev').addEventListener('click', () => show(front - 1));
  cards.forEach(c => c.addEventListener('click', () => {
    if (c.dataset.pos === '1') show(front + 1);
  }));
  deck.tabIndex = 0;
  deck.addEventListener('keydown', e => {
    if (e.key === 'ArrowRight') { e.preventDefault(); show(front + 1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); show(front - 1); }
  });
  show(0);
})();
