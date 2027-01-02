// The board on the start page: plays through Morphy's Opera Game with the marks this site gives it.
// The marks and evals below are this site's own review of that game (depth 14), not hand-written.
import { icon, LABEL_MARKS } from './icons.js';

export const OPERA_PGN = `[Event "Paris Opera"]
[Site "Paris"]
[Date "1858.11.02"]
[White "Paul Morphy"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5
10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`;

// one per half-move: [mark, White's share of the eval bar in %, better move]
const REVIEW = [
  ['Book', 53], ['Book', 54], ['Book', 53], ['Book', 58], ['Book', 58], ['Book', 62], ['Book', 63],
  ['Inaccuracy', 71, 'Nd7'], ['Best', 71], ['Best', 72], ['Good', 66, 'Qb3'], ['Mistake', 81, 'Qf6'],
  ['Best', 79], ['Inaccuracy', 85, 'Bc5'], ['Inaccuracy', 75, 'Qxb7'], ['Best', 76], ['Best', 78],
  ['Mistake', 92, 'Qc7'], ['Brilliant', 92], ['Good', 95, 'Qb4+'], ['Best', 96], ['Good', 98, 'Kd8'],
  ['Great', 98], ['Excellent', 98, 'Qc5'], ['Best', 98], ['Best', 98], ['Great', 98], ['Good', 98, 'Qb4'],
  ['Best', 88], ['Best', 98], ['Brilliant', 98], ['Best', 98], ['Great', 100],
];
const FIRST_SHOWN = 14;     // the page opens in the middle of the game, where it gets interesting
const STEP_MS = 1500;

export function setupShowcase({ Chess, $, colors, labelName, pieceSet, still, onReview }) {
  const game = new Chess();
  game.loadPgn(OPERA_PGN);
  const moves = game.history({ verbose: true });
  const board = $('showBoard');
  const xy = (sq) => [sq.charCodeAt(0) - 97, 8 - Number(sq[1])];
  const put = (el, sq) => { const [x, y] = xy(sq); el.style.transform = `translate(${x * 100}%, ${y * 100}%)`; };
  const add = (cls) => { const el = document.createElement('div'); el.className = cls; board.appendChild(el); return el; };
  const marks = [add('show-last'), add('show-last')];
  const badge = add('show-badge');
  let at = 0, timer = null, pieces = {};

  function start() {
    for (const p of board.querySelectorAll('img')) p.remove();
    pieces = {};
    for (const row of new Chess().board()) {
      for (const p of row) {
        if (!p) continue;
        const img = document.createElement('img');
        img.src = `pieces/${pieceSet}/${p.color}${p.type.toUpperCase()}.svg`;
        img.alt = '';
        img.draggable = false;
        put(img, p.square);
        board.appendChild(img);
        pieces[p.square] = img;
      }
    }
    at = 0;
  }

  function move(from, to) {
    pieces[to]?.remove();
    pieces[to] = pieces[from];
    delete pieces[from];
    put(pieces[to], to);
  }

  function forward() {
    const m = moves[at++];
    move(m.from, m.to);
    const row = m.from[1];
    if (m.san.startsWith('O-O-O')) move('a' + row, 'd' + row);
    else if (m.san.startsWith('O-O')) move('h' + row, 'f' + row);
  }

  function caption() {
    const m = moves[at - 1];
    const [label, white, better] = at ? REVIEW[at - 1] : [null, 50];
    $('showEval').style.transform = `scaleY(${white / 100})`;
    for (const el of [...marks, badge]) el.hidden = !at;
    if (!at) { $('showCaption').innerHTML = '<strong>Starting position</strong>'; return; }
    put(marks[0], m.from);
    put(marks[1], m.to);
    put(badge, m.to);
    badge.innerHTML = `<span style="background:${colors[label]}">${LABEL_MARKS[label]}</span>`;
    $('showCaption').innerHTML = `<strong>${Math.ceil(at / 2)}${at % 2 ? '.' : '...'} ${m.san}</strong>` +
      `<span class="badge" style="background:${colors[label]}">${labelName(label)}</span>` +
      `<span class="better">${at === moves.length ? 'Checkmate' : better ? 'Best was ' + better : ''}</span>`;
  }

  function button() {
    const done = at === moves.length;
    $('btnShowPlay').innerHTML = timer ? icon('pause') + 'Pause' : done ? icon('rotate-ccw') + 'Replay' : icon('play') + 'Play';
  }
  function stop() { clearInterval(timer); timer = null; button(); }
  function play() {
    clearInterval(timer);
    timer = setInterval(() => {
      if (document.hidden || !board.offsetParent) return;      // nobody is looking: wait
      forward();
      caption();
      if (at === moves.length) stop();
    }, STEP_MS);
    button();
  }

  start();
  board.classList.add('instant');
  while (at < (still ? moves.length : FIRST_SHOWN)) forward();
  caption();
  void board.offsetWidth;
  board.classList.remove('instant');
  $('btnShowPlay').onclick = () => {
    if (timer) { stop(); return; }
    if (at === moves.length) { start(); caption(); }
    play();
  };
  $('btnShowReview').onclick = () => { stop(); onReview(OPERA_PGN); };
  if (still) button(); else play();
}
