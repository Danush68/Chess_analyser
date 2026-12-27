// Captured pieces and material balance, worked out from a position (FEN).
// Shown in a bar above and below the board for each player.

const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const START = { p: 8, n: 2, b: 2, r: 2, q: 1 };
const ORDER = ['p', 'n', 'b', 'r', 'q'];   // how captured pieces are listed: cheapest first

// { capturedBy: { w: ['p','p','n'], b: [...] }, diff: white material minus black material }
export function materialInfo(fen) {
  const count = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
  for (const ch of fen.split(' ')[0]) {
    const t = ch.toLowerCase();
    if (!(t in VALUES)) continue;                  // digits, slashes and kings
    count[ch === t ? 'b' : 'w'][t]++;
  }
  const capturedBy = { w: [], b: [] };
  let diff = 0;
  for (const t of ORDER) {
    // a side "captured" the opponent's pieces that are missing from the board
    // (after a promotion the extra piece simply counts as material)
    for (let i = 0; i < Math.max(0, START[t] - count.b[t]); i++) capturedBy.w.push(t);
    for (let i = 0; i < Math.max(0, START[t] - count.w[t]); i++) capturedBy.b.push(t);
    diff += (count.w[t] - count.b[t]) * VALUES[t];
  }
  return { capturedBy, diff };
}

const diffSpan = (d) => (d == null ? '' :
  ` <span class="rdiff ${d > 0 ? 'up' : d < 0 ? 'down' : ''}">${d > 0 ? '+' : ''}${d}</span>`);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/*
 * Fill one player bar.
 * opts: { name, elo, eloDiff (rating change from this game, or null), color: 'w' | 'b', fen, pieceSet, toMove }
 */
export function renderPlayerBar(el, { name, elo, eloDiff = null, color, fen, pieceSet, toMove = false, clock = null }) {
  const { capturedBy, diff } = materialInfo(fen);
  const opp = color === 'w' ? 'b' : 'w';
  // group identical pieces so they overlap a little, like a stack
  let pieces = '';
  let prev = null;
  for (const t of capturedBy[color]) {
    pieces += `<img class="cap-piece${t === prev ? ' stacked' : ''}" alt="${t}" ` +
      `src="pieces/${pieceSet}/${opp}${t.toUpperCase()}.svg">`;
    prev = t;
  }
  const lead = color === 'w' ? diff : -diff;
  el.innerHTML =
    `<span class="cap-dot ${color}"></span>` +
    `<span class="cap-name${toMove ? ' to-move' : ''}">${esc(name)}${elo ? ` <span class="cap-elo">(${esc(elo)}${diffSpan(eloDiff)})</span>` : ''}</span>` +
    `<span class="cap-pieces">${pieces}</span>` +
    (lead > 0 ? `<span class="cap-diff">+${lead}</span>` : '') +
    (clock ? `<span class="cap-clock${clock.active ? ' on' : ''}${clock.low ? ' low' : ''}">${esc(clock.text)}</span>` : '');
}
