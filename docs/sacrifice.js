// Spots sacrifices, for the Brilliant and Tricky labels: does this move leave a piece
// that can be taken for clearly less than it is worth?
import { Chess } from './vendor/chess.js';

// Pawns count as nothing: a knight for two pawns is still a knight sacrifice
const VALUE = { p: 0, n: 3, b: 3, r: 5, q: 9, k: 100 };
const PIECE = 3;       // a knight or bishop
const GIVEN_UP = 2;    // at least the exchange (rook for knight) has to go

const after = (fen, m) => { const g = new Chess(fen); g.move({ from: m.from, to: m.to, promotion: m.promotion }); return g.fen(); };
const captures = (fen) => new Chess(fen).moves({ verbose: true }).filter((m) => m.captured);
const cheapest = (list) => list.reduce((a, m) => (!a || VALUE[m.piece] < VALUE[a.piece] ? m : a), null);

// What the side to move wins by taking on `sq`, if both sides keep taking there while it pays
function wonOn(fen, sq, list = captures(fen)) {
  const m = cheapest(list.filter((c) => c.to === sq));
  return m ? Math.max(0, VALUE[m.captured] - wonOn(after(fen, m), sq)) : 0;
}

function mostWon(fen, except) {
  const list = captures(fen).filter((m) => m.to !== except);
  return Math.max(0, ...[...new Set(list.map((m) => m.to))].map((sq) => wonOn(fen, sq, list)));
}

// How much the mover leaves for the taking with this move
function offered(move) {
  const list = captures(move.after);
  const gained = (move.captured ? VALUE[move.captured] : 0) + (move.promotion ? VALUE[move.promotion] : 0);
  let most = 0;
  for (const sq of new Set(list.filter((m) => m.captured !== 'p').map((m) => m.to))) {
    const won = wonOn(move.after, sq, list) - gained;
    if (won < GIVEN_UP || won <= most) continue;
    // a piece won straight back elsewhere is a trade or a counter-threat, not a sacrifice
    const back = mostWon(after(move.after, cheapest(list.filter((m) => m.to === sq))), sq);
    if (back < PIECE) most = won;
  }
  return most;
}

// Is `uci` a sacrifice? Not if the material was lost anyway, whatever was played.
export function isSacrifice(fen, uci) {
  try {
    const all = new Chess(fen).moves({ verbose: true });
    const move = all.find((m) => m.from + m.to + (m.promotion || '') === uci);
    const given = move ? offered(move) : 0;
    return given >= GIVEN_UP && all.some((m) => m !== move && offered(m) <= given - GIVEN_UP);
  } catch { return false; }
}
