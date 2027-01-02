// Chess Analyser — browser version.
// Everything runs on the visitor's device: games are fetched from the public
// Chess.com / Lichess APIs and analysed with Stockfish.js in a Web Worker.

import { Chess } from './vendor/chess.js';
import { setupPlay } from './play.js';
import { playSound, soundForSan, soundsOn, setSoundsOn } from './sounds.js';
import { renderPlayerBar } from './captured.js';
import { icon, LABEL_MARKS, END_MARKS } from './icons.js';
import { setupShowcase } from './showcase.js';
import { setupLabelChart } from './labels.js';
import { isSacrifice } from './sacrifice.js';
import { gameRating } from './rating.js';
import { hasSeat } from './online.js';
import { openingOf, reasonName, loadHistory, renderStats } from './stats.js';

const ENGINE_PATH = 'engine/stockfish-19-lite-single.js';
const GAME_LIST_LIMIT = 20;   // games fetched per page ("Load more" gets the next page)

// ---------------------------------------------------------------------------
// Move classification and accuracy (same rules as report.py)
// ---------------------------------------------------------------------------

// Move labels, in the order they're listed in the summary
const LABEL_ORDER = ['Brilliant', 'Great', 'Book', 'Best', 'Excellent', 'Good', 'Tricky', 'Inaccuracy', 'Mistake', 'Miss', 'Blunder'];
// What people see. 'Excellent' stays the internal name (saved reviews use it), but it reads
// as better than 'Best', so it's shown as 'Very good': Best > Very good > Good.
const LABEL_NAMES = { Excellent: 'Very good' };
const labelName = (l) => LABEL_NAMES[l] || l;
const CLASS_COLORS = {
  Brilliant: '#45e0ee', Tricky: '#cbaaff', Great: '#7ab8f5', Book: '#d6b083', Best: '#a5d65f', Excellent: '#5fd3b8', Good: '#a9cfe6',
  Inaccuracy: '#f6d64f', Mistake: '#ffa64d', Miss: '#ff94b4', Blunder: '#ff7a6e',
};
const MATE_SCORE = 100000;
const EVAL_CAP = 1000; // evals capped at +/-10 pawns; mates would wreck averages

// Expected-points cut-offs, as published by Chess.com: how much of a point
// (1 = sure win, 0.5 = even, 0 = sure loss) a move gives away.
const EP_LIMITS = [[0.02, 'Excellent'], [0.05, 'Good'], [0.10, 'Inaccuracy'], [0.20, 'Mistake'], [Infinity, 'Blunder']];
const BRILLIANT_MAX = 0.02;  // a sacrifice that is the best move or very nearly
const TRICKY_MAX = 0.10;     // a sacrifice that is still a Good move or an Inaccuracy
const GREAT_GAP = 0.15;   // "only move": the 2nd-best move would lose at least this much
const GREAT_FLOOR = 0.30; // no Great, Brilliant or Tricky when still clearly losing after the move
const WON_ANYWAY = 0.90;  // no Brilliant or Tricky when this well off without the move
const MISS_SETUP = 0.10;  // opponent's previous move gave away at least this much...
const MISS_EDGE = 0.60;   // ...and left you clearly better (60%+ expected points)

// Expected points for the side that moved (0..1), from White's eval in centipawns
function expectedPoints(cp, moverWhite) {
  const w = winPercent(cp) / 100;
  return moverWhite ? w : 1 - w;
}

/*
 * Label one move. `parent` is the position before it (with the engine's best
 * move `bm` and the 2nd-best line's eval `second`), `child` the position after.
 * info: { moverWhite, uci, prevLoss, inBook, recapture }
 */
function labelMove(parent, child, info) {
  const before = expectedPoints(parent.cp, info.moverWhite);
  const after = expectedPoints(child.cp, info.moverWhite);
  const loss = Math.max(0, before - after);
  let label;
  if (info.inBook) {
    label = 'Book';
  } else if (parent.bm && info.uci === parent.bm) {
    label = 'Best';
    // Great = the only good move: everything else would have cost a lot
    if (parent.second != null && !info.recapture && after >= GREAT_FLOOR &&
        before - expectedPoints(parent.second, info.moverWhite) >= GREAT_GAP) label = 'Great';
  } else {
    label = EP_LIMITS.find(([limit]) => loss <= limit)[1];
  }
  // Brilliant and Tricky = a sacrifice, in a game that isn't decided already
  const without = parent.bm === info.uci && parent.second != null
    ? expectedPoints(parent.second, info.moverWhite) : before;
  if (!info.inBook && loss <= TRICKY_MAX && after >= GREAT_FLOOR && without < WON_ANYWAY &&
      isSacrifice(parent.fen, info.uci)) {
    if (loss <= BRILLIANT_MAX) label = 'Brilliant';
    else if (!info.recapture && parent.bm && !isSacrifice(parent.fen, parent.bm)) label = 'Tricky';
  }
  // Miss = the opponent just went wrong, you were clearly better, and you let it slip
  if ((label === 'Mistake' || label === 'Blunder') && info.prevLoss >= MISS_SETUP && before >= MISS_EDGE) {
    label = 'Miss';
  }
  return { label, loss };
}

const clampCp = (cp) => Math.max(-EVAL_CAP, Math.min(EVAL_CAP, cp));

function winPercent(cp) {
  cp = clampCp(cp);
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

function moveAccuracy(before, after) {
  const drop = Math.max(0, before - after);
  const acc = 103.1668100711649 * Math.exp(-0.04354415386753951 * drop) - 3.166924740191411;
  return Math.max(0, Math.min(100, acc + 1));
}

function stdDev(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length);
}

// Lichess-style game accuracy: mean of a volatility-weighted mean and the
// harmonic mean of per-move accuracies.
function gameAccuracies(positions) {
  const wins = positions.map((p) => winPercent(p.cp));
  const nMoves = wins.length - 1;
  if (nMoves < 1) return {};
  let win = Math.max(2, Math.min(8, Math.floor(nMoves / 10)));
  win = Math.min(win, wins.length);
  const windows = [];
  for (let i = 0; i < win - 2; i++) windows.push(wins.slice(0, win));
  for (let i = 0; i + win <= wins.length; i++) windows.push(wins.slice(i, i + win));
  const weights = windows.map((w) => Math.max(0.5, Math.min(12, stdDev(w))));

  const perSide = { White: [], Black: [] };
  for (let i = 0; i < nMoves; i++) {
    if (positions[i + 1].label === 'Book') continue;   // opening theory isn't scored
    const whiteMoved = positions[i + 1].color === 'White';
    let before = wins[i], after = wins[i + 1];
    if (!whiteMoved) { before = 100 - before; after = 100 - after; }
    const weight = i < weights.length ? weights[i] : weights[weights.length - 1];
    perSide[whiteMoved ? 'White' : 'Black'].push([moveAccuracy(before, after), weight]);
  }
  const result = {};
  for (const [color, items] of Object.entries(perSide)) {
    if (!items.length) continue;
    const weighted = items.reduce((a, [acc, w]) => a + acc * w, 0) / items.reduce((a, [, w]) => a + w, 0);
    const harmonic = items.length / items.reduce((a, [acc]) => a + 1 / Math.max(acc, 1), 0);
    result[color] = (weighted + harmonic) / 2;
  }
  return result;
}

function summarise(positions) {
  const acc = gameAccuracies(positions);
  const summary = {};
  for (const color of ['White', 'Black']) {
    const moves = positions.filter((p) => p.color === color);
    if (!moves.length) continue;
    const acpl = moves.reduce((a, p) => a + p.cp_loss, 0) / moves.length;
    const counts = Object.fromEntries(LABEL_ORDER.map((l) => [l, 0]));
    for (const p of moves) if (p.label in counts) counts[p.label]++;
    summary[color] = {
      accuracy: Math.round((acc[color] || 0) * 10) / 10,
      acpl: Math.round(acpl * 10) / 10,
      counts,
    };
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Stockfish in a Web Worker (UCI protocol over postMessage)
// ---------------------------------------------------------------------------

// Turn a UCI "info ... score cp 35 ..." line into White's-view centipawns
function parseScore(line, sign) {
  const sc = line && / score (cp|mate) (-?\d+)/.exec(line);
  if (!sc) return null;
  const v = parseInt(sc[2], 10);
  if (sc[1] === 'mate') {
    if (v === 0) return { cp: -sign * MATE_SCORE, display: 'Checkmate' };   // side to move is mated
    const whiteMate = v * sign;
    return { cp: whiteMate > 0 ? MATE_SCORE : -MATE_SCORE, display: 'Mate in ' + whiteMate };
  }
  const cp = v * sign;
  return { cp, display: (cp >= 0 ? '+' : '') + (cp / 100).toFixed(2) };
}

class Engine {
  constructor(path) {
    this.worker = new Worker(path);
    this.listeners = [];
    this.worker.onmessage = (e) => {
      const line = typeof e.data === 'string' ? e.data : String(e.data);
      for (const fn of [...this.listeners]) fn(line);
    };
  }

  waitFor(predicate, commands = []) {
    return new Promise((resolve) => {
      const fn = (line) => {
        if (predicate(line)) {
          this.listeners = this.listeners.filter((x) => x !== fn);
          resolve(line);
        }
      };
      this.listeners.push(fn);
      for (const c of [].concat(commands)) this.worker.postMessage(c);
    });
  }

  async init() {
    await this.waitFor((l) => l === 'uciok', 'uci');
    await this.waitFor((l) => l === 'readyok', ['ucinewgame', 'isready']);
  }

  // Returns { bestMove (uci or null), cp, display } — evals from White's view.
  // `onlyMoves` limits the search to those moves (used to find the best *other* move).
  async analyse(fen, depth, onlyMoves = null) {
    const lastByLine = {};
    const onInfo = (line) => {
      if (!line.startsWith('info') || !/ score /.test(line) || / (upper|lower)bound/.test(line)) return;
      const n = / multipv (\d+)/.exec(line);
      lastByLine[n ? n[1] : '1'] = line;
    };
    this.listeners.push(onInfo);
    const done = await this.waitFor((l) => l.startsWith('bestmove'),
      ['position fen ' + fen, 'go depth ' + depth + (onlyMoves ? ' searchmoves ' + onlyMoves.join(' ') : '')]);
    this.listeners = this.listeners.filter((x) => x !== onInfo);

    const bm = /^bestmove (\S+)/.exec(done);
    const bestMove = bm && bm[1] !== '(none)' ? bm[1] : null;
    const sign = fen.split(' ')[1] === 'w' ? 1 : -1; // engine scores are side-to-move
    const main = parseScore(lastByLine['1'], sign) || { cp: 0, display: '0.00' };
    return { bestMove, cp: main.cp, display: main.display };
  }

  // The engine's top `n` moves: [{ uci, cp, display }] best first (evals from White's view)
  async analyseLines(fen, depth, n) {
    const lastByLine = {};
    const onInfo = (line) => {
      if (!line.startsWith('info') || !/ score /.test(line) || !/ pv /.test(line) || / (upper|lower)bound/.test(line)) return;
      const m = / multipv (\d+)/.exec(line);
      lastByLine[m ? m[1] : '1'] = line;
    };
    this.listeners.push(onInfo);
    await this.waitFor((l) => l.startsWith('bestmove'),
      ['setoption name MultiPV value ' + n, 'position fen ' + fen, 'go depth ' + depth]);
    this.listeners = this.listeners.filter((x) => x !== onInfo);
    this.worker.postMessage('setoption name MultiPV value 1');
    const sign = fen.split(' ')[1] === 'w' ? 1 : -1;
    const lines = [];
    for (let i = 1; i <= n; i++) {
      const l = lastByLine[String(i)];
      const sc = parseScore(l, sign);
      const pv = l && / pv (\S+)/.exec(l);
      if (sc && pv) lines.push({ uci: pv[1], cp: sc.cp, display: sc.display });
    }
    return lines;
  }

  stop() { this.worker.terminate(); }
}

let engine = null;
let engineChain = Promise.resolve();

// Runs engine jobs one at a time (game analysis, then any moves you try)
function queueEval(fen, depth, onlyMoves = null) {
  const job = engineChain.then(async () => (await getEngine()).analyse(fen, depth, onlyMoves));
  engineChain = job.catch(() => {});
  return job;
}

function queueLines(fen, depth, n) {
  const job = engineChain.then(async () => (await getEngine()).analyseLines(fen, depth, n));
  engineChain = job.catch(() => {});
  return job;
}

// Eval (White's view) of the best move *other than* `bestUci`, searched a bit less deeply.
// Only needed to spot "Great" moves, so it runs only after you played the engine's top move.
async function secondBestEval(fen, bestUci, depth) {
  let others;
  try {
    others = new Chess(fen).moves({ verbose: true })
      .map((m) => m.from + m.to + (m.promotion || '')).filter((u) => u !== bestUci);
  } catch { return null; }
  if (!others.length) return null;          // only one legal move: not a "Great" find
  const res = await queueEval(fen, Math.max(6, depth - 4), others);
  return res.cp;
}

async function getEngine() {
  if (!engine) {
    engine = new Engine(ENGINE_PATH);
    await engine.init();
  }
  return engine;
}

// ---------------------------------------------------------------------------
// Analysing a whole game
// ---------------------------------------------------------------------------

// Opening book (Lichess chess-openings, public domain): position hash -> name index
let openingsPromise = null;
function loadOpenings() {
  if (!openingsPromise) {
    openingsPromise = fetch('openings.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  return openingsPromise;
}

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(s)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(16);
}

// Returns undefined if the position isn't in the book, else a name index (-1 = no name)
function bookLookup(book, fen) {
  if (!book) return undefined;
  return book.pos[fnv1a(fen.split(' ').slice(0, 3).join(' '))];
}

function uciToSan(fen, uci) {
  if (!uci) return null;
  try {
    const b = new Chess(fen);
    return b.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san;
  } catch { return null; }
}

async function analyseGame(pgn, depth, onProgress) {
  const game = new Chess();
  try {
    game.loadPgn(pgn);
  } catch (e) {
    throw new Error('Could not read that PGN: ' + e.message);
  }
  const headers = game.getHeaders();
  const moves = game.history({ verbose: true });
  if (!moves.length) throw new Error('That game has no moves.');

  const book = await loadOpenings();
  const startFen = moves[0].before;
  let prev = await queueEval(startFen, depth);
  const positions = [{
    ply: 0, move_number: 0, color: null, san: null, fen: startFen,
    from_sq: null, to_sq: null, cp: prev.cp, display: prev.display,
    cp_loss: 0, ep_loss: 0, label: null, best_alt: null, bm: prev.bestMove,
    in_book: !headers.FEN || bookLookup(book, startFen) !== undefined,
  }];
  let opening = '';
  onProgress(0, moves.length);

  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const parent = positions[i];
    const moverWhite = m.color === 'w';
    const curr = await queueEval(m.after, depth);
    const before = clampCp(prev.cp), after = clampCp(curr.cp);
    const cpLoss = Math.max(0, moverWhite ? before - after : after - before);
    const uci = m.from + m.to + (m.promotion || '');
    const notTop = !!prev.bestMove && prev.bestMove !== uci;
    const bestSan = notTop ? uciToSan(m.before, prev.bestMove) : null;

    const bookIdx = parent.in_book ? bookLookup(book, m.after) : undefined;
    if (bookIdx !== undefined && bookIdx >= 0) opening = book.names[bookIdx];
    if (bookIdx === undefined && prev.bestMove && !notTop && parent.second === undefined) {
      parent.second = await secondBestEval(parent.fen, prev.bestMove, depth);
    }
    const { label, loss } = labelMove(parent, { cp: curr.cp }, {
      moverWhite, uci, prevLoss: parent.ep_loss || 0,
      inBook: bookIdx !== undefined,
      recapture: !!(m.captured && parent.captured && parent.to_sq === m.to),
    });

    positions.push({
      ply: i + 1,
      move_number: parseInt(m.before.split(' ')[5], 10),
      color: moverWhite ? 'White' : 'Black',
      san: m.san,
      fen: m.after,
      from_sq: m.from,
      to_sq: m.to,
      uci,
      captured: !!m.captured,
      cp: curr.cp,
      display: curr.display,
      cp_loss: cpLoss,
      ep_loss: loss,
      label,
      best_alt: bestSan,
      best_uci: notTop ? prev.bestMove : null,
      bm: curr.bestMove,   // engine's best move from this position
      in_book: bookIdx !== undefined,
    });
    prev = curr;
    onProgress(i + 1, moves.length);
  }

  return {
    white: headers.White || 'White',
    black: headers.Black || 'Black',
    whiteElo: headers.WhiteElo && headers.WhiteElo !== '?' ? headers.WhiteElo : '',
    blackElo: headers.BlackElo && headers.BlackElo !== '?' ? headers.BlackElo : '',
    result: headers.Result || '*',
    termination: headers.Termination || '',
    event: headers.Event || '',
    date: headers.Date || '',
    opening,
    positions,
    summary: summarise(positions),
  };
}

// ---------------------------------------------------------------------------
// Fetching games
// ---------------------------------------------------------------------------

const CHESSCOM_RESULTS = {
  win: 'Won', checkmated: 'Lost', resigned: 'Lost', timeout: 'Lost', abandoned: 'Lost',
  agreed: 'Draw', repetition: 'Draw', stalemate: 'Draw', insufficient: 'Draw',
  '50move': 'Draw', timevsinsufficient: 'Draw',
};

async function getJson(url) {
  let resp;
  try {
    resp = await fetch(url);
  } catch {
    throw new Error('Network error. Check your connection and try again.');
  }
  if (resp.status === 404) throw new Error('User not found. Check the username.');
  if (!resp.ok) throw new Error('The server returned an error (' + resp.status + ').');
  return resp.json();
}

// --- Chess.com -------------------------------------------------------------

async function fetchChessComStats(u) {
  try {
    const s = await getJson(`https://api.chess.com/pub/player/${u}/stats`);
    const pick = (key, name) => {
      const x = s[key];
      if (!x?.last?.rating) return null;
      const r = x.record || {};
      return { name, rating: x.last.rating, best: x.best?.rating, games: (r.win || 0) + (r.loss || 0) + (r.draw || 0) };
    };
    const list = [pick('chess_rapid', 'Rapid'), pick('chess_blitz', 'Blitz'), pick('chess_bullet', 'Bullet'),
                  pick('chess_daily', 'Daily')].filter(Boolean);
    return { list, total: list.reduce((n, r) => n + r.games, 0) };
  } catch { return { list: [], total: 0 }; } // ratings are a bonus: never fail the game list over them
}

function chessComGame(g, username) {
  const isWhite = (g.white?.username || '').toLowerCase() === username.toLowerCase();
  const me = isWhite ? g.white : g.black;
  const opp = isWhite ? g.black : g.white;
  return {
    pgn: g.pgn,
    color: isWhite ? 'White' : 'Black',
    opponent: opp?.username || '?',
    me: me?.username || username,
    result: CHESSCOM_RESULTS[me?.result] || me?.result || '?',
    date: g.end_time ? new Date(g.end_time * 1000).toISOString().slice(0, 10) : '?',
    timeClass: g.time_class || '',
    rated: g.rated !== false,
    url: g.url || '',
    endTime: g.end_time || 0,
    myRating: me?.rating || '',   // Chess.com gives the rating AFTER the game
    myDiff: null,                 // filled in by the pager from your previous game
    oppRating: opp?.rating || '',
    // Chess.com's own accuracy, only present if the game was reviewed there
    siteAccuracy: g.accuracies ? { White: g.accuracies.white, Black: g.accuracies.black } : null,
    opening: openingOf(g.pgn || ''),
    // how it ended: a loss or draw says it on your side, a win on your opponent's
    endReason: reasonName(me?.result === 'win' ? opp?.result : me?.result),
  };
}

// Chess.com keeps games in monthly archives; this walks them newest-first, a page at a time
async function chessComPager(username) {
  const u = encodeURIComponent(username.toLowerCase());
  const statsPromise = fetchChessComStats(u);
  const { archives = [] } = await getJson(`https://api.chess.com/pub/player/${u}/games/archives`);
  const months = archives.slice().reverse();
  let monthIdx = 0;
  let buffer = [];   // games from the current month not shown yet
  let skipped = 0;   // Chess960 / other variants: not analysable, so not listed
  // Chess.com has no rating change per game, but your rating before a game is your rating
  // after the previous rated game of the same time control. Games come newest-first, so
  // each game fixes the change of the newer one seen before it (also across months).
  const newer = {};  // time class -> the oldest game seen so far
  function linkRatings(games) {
    for (const g of games) {
      if (!g.rated || !g.myRating) continue;
      const n = newer[g.timeClass];
      if (n) n.myDiff = n.myRating - g.myRating;
      newer[g.timeClass] = g;
    }
  }
  return {
    site: 'Chess.com',
    stats: statsPromise,
    skipped: () => skipped,
    hasMore: () => buffer.length > 0 || monthIdx < months.length,
    async next(n) {
      const out = [];
      while (out.length < n && (buffer.length || monthIdx < months.length)) {
        if (!buffer.length) {
          const data = await getJson(months[monthIdx++]);
          const all = data.games || [];
          buffer = all
            .filter((g) => g.pgn && (g.rules || 'chess') === 'chess')
            .sort((x, y) => (y.end_time || 0) - (x.end_time || 0))
            .map((g) => chessComGame(g, username));
          skipped += all.length - buffer.length;
          linkRatings(buffer);
        }
        out.push(...buffer.splice(0, n - out.length));
      }
      return out;
    },
  };
}

// --- Lichess ---------------------------------------------------------------

async function fetchLichessStats(u) {
  try {
    const user = await getJson(`https://lichess.org/api/user/${u}`);
    const p = user.perfs || {};
    const list = [['rapid', 'Rapid'], ['blitz', 'Blitz'], ['bullet', 'Bullet'], ['classical', 'Classical'],
                  ['correspondence', 'Correspondence']]
      .filter(([k]) => p[k]?.games > 0)
      .map(([k, name]) => ({ name, rating: p[k].rating + (p[k].prov ? '?' : ''), games: p[k].games }));
    return { list, total: user.count?.all ?? list.reduce((n, r) => n + r.games, 0) };
  } catch { return { list: [], total: 0 }; }
}

// Lichess pages by time: each request asks for games older than the last one shown
async function lichessPager(username) {
  const u = encodeURIComponent(username);
  const statsPromise = fetchLichessStats(u);
  let until = null;
  let done = false;
  let skipped = 0;
  const name = (p) => p?.user?.name || (p?.aiLevel ? 'Stockfish level ' + p.aiLevel : '?');

  async function page(n) {
    let resp;
    const url = `https://lichess.org/api/games/user/${u}?max=${n}&pgnInJson=true&clocks=true&evals=false` +
      (until ? `&until=${until}` : '');
    try {
      resp = await fetch(url, { headers: { Accept: 'application/x-ndjson' } });
    } catch {
      throw new Error('Network error. Check your connection and try again.');
    }
    if (resp.status === 404) throw new Error('User not found. Check the username.');
    if (resp.status === 429) throw new Error('Lichess is rate-limiting requests. Wait a minute and try again.');
    if (!resp.ok) throw new Error('Lichess returned an error (' + resp.status + ').');
    const raw = (await resp.text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    if (raw.length < n) done = true;
    if (raw.length) until = raw[raw.length - 1].createdAt - 1;
    const keep = (g) => g.variant === 'standard' && g.pgn && !['aborted', 'noStart'].includes(g.status);
    skipped += raw.filter((g) => !keep(g)).length;
    return raw
      .filter(keep)
      .map((g) => {
        const isWhite = name(g.players.white).toLowerCase() === username.toLowerCase();
        const myColor = isWhite ? 'white' : 'black';
        // Lichess gives the rating BEFORE the game plus the change: show the rating after, like Chess.com
        const after = (p) => (p?.rating ? p.rating + (p.ratingDiff || 0) : '');
        return {
          pgn: g.pgn,
          color: isWhite ? 'White' : 'Black',
          opponent: name(isWhite ? g.players.black : g.players.white),
          result: !g.winner ? 'Draw' : (g.winner === myColor ? 'Won' : 'Lost'),
          date: new Date(g.createdAt).toISOString().slice(0, 10),
          timeClass: g.speed || '',
          myRating: after(isWhite ? g.players.white : g.players.black),
          oppRating: after(isWhite ? g.players.black : g.players.white),
          myDiff: (isWhite ? g.players.white : g.players.black).ratingDiff ?? null,
          siteAccuracy: null,
          rated: g.rated !== false,
          endTime: Math.round((g.lastMoveAt || g.createdAt) / 1000),
          opening: g.opening?.name ? openingOf(`[Opening "${g.opening.name}"]`) : openingOf(g.pgn),
          endReason: reasonName(g.status),
        };
      });
  }

  // first request also tells us whether the user exists
  const first = await page(GAME_LIST_LIMIT);
  let pending = first;
  return {
    site: 'Lichess',
    stats: statsPromise,
    skipped: () => skipped,
    hasMore: () => pending.length > 0 || !done,
    async next(n) {
      // skipped games (variants, aborted) can make a page short: fetch more, keep the extras for later
      while (pending.length < n && !done) pending.push(...(await page(n)));
      return pending.splice(0, n);
    },
  };
}

// ---------------------------------------------------------------------------
// Page: picking a game
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
// The phone view is switched on by the script in index.html's <head>
const isPhone = () => document.documentElement.classList.contains('phone');
let source = 'chesscom';
let busy = false;

function store(key, value) { try { localStorage.setItem(key, value); } catch {} }
function recall(key) { try { return localStorage.getItem(key) || ''; } catch { return ''; } }

function setStatus(text, isError = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', isError);
}

function setBusy(on) {
  busy = on;
  for (const el of document.querySelectorAll('#setup button, #setup input, #setup select, #setup textarea, .hero-card')) {
    el.disabled = on;
  }
}

// The three start-page cards are the menu: games (Chess.com/Lichess), pgn, play
const modeOf = (src) => {
  if (src === 'chesscom' || src === 'lichess') return 'games';
  if (src === 'play') return $('playMode').value === 'friend' ? 'friend' : 'play';
  return src;
};
function highlightCard() {
  for (const c of document.querySelectorAll('.hero-card')) {
    const on = c.dataset.mode === modeOf(source);
    c.classList.toggle('active', on);
    c.setAttribute('aria-pressed', on);
  }
}

// ---------------------------------------------------------------------------
// Smooth panel changes: glide to the new height and fade the new content in,
// instead of snapping (which makes everything below the panel jump)
// ---------------------------------------------------------------------------

const reduceMotion = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
const RESIZE_MS = 300;

function smoothChange(panel, change, fadeTarget = null) {
  if (reduceMotion() || panel.hidden) { change(); return; }
  const from = panel.getBoundingClientRect().height;
  // finish any running animation first
  panel.style.transition = 'none';
  panel.style.height = '';
  change();
  const to = panel.getBoundingClientRect().height;
  if (fadeTarget && !fadeTarget.hidden) {
    fadeTarget.classList.remove('fade-in');
    void fadeTarget.offsetWidth;            // restart the fade animation
    fadeTarget.classList.add('fade-in');
  }
  if (Math.abs(from - to) < 1) return;
  panel.style.overflow = 'hidden';
  panel.style.height = from + 'px';
  void panel.offsetHeight;                  // apply the start height before animating
  panel.style.transition = `height ${RESIZE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
  panel.style.height = to + 'px';
  clearTimeout(panel._smoothTimer);
  panel._smoothTimer = setTimeout(() => {
    panel.style.transition = '';
    panel.style.height = '';
    panel.style.overflow = '';
  }, RESIZE_MS + 30);
}

function selectSource(src) {
  parkGames();   // keep the loaded list for when you come back to this site
  source = src;
  for (const t of document.querySelectorAll('.site-switch .tab')) t.classList.toggle('active', t.dataset.src === src);
  highlightCard();
  if (modeOf(src) === 'games') store('lastSite', src);
  // cross-fade between the sections (they share one space, so nothing below moves)
  $('srcUser').classList.toggle('on', src !== 'pgn' && src !== 'play');
  $('srcPgn').classList.toggle('on', src === 'pgn');
  $('srcPlay').classList.toggle('on', src === 'play');
  $('analysisOptions').classList.toggle('off', src === 'play');
  if (src === 'play' && play) play.refreshResume();
  if (src !== 'play') $('username').value = recall('user-' + src);
  setStatus('');
  unparkGames();
}

// Each site's loaded games, kept while another card or the other site is showing
const parkedGames = {};   // chesscom / lichess -> search
function parkGames() {
  const list = $('games');
  moreObserver.disconnect();
  if (search) {
    search.scrollTop = list.scrollTop;
    search.parked = document.createDocumentFragment();
    search.parked.append(...list.childNodes);
    parkedGames[source] = search;
  }
  search = null;
  list.innerHTML = '';
  $('ratings').hidden = true;
  $('listBar').hidden = true;
}
function unparkGames() {
  const back = parkedGames[source];
  if (!back) return;
  delete parkedGames[source];
  search = back;
  $('games').appendChild(back.parked);
  back.parked = null;
  $('username').value = back.username;
  showRatings(back.username, back.stats);
  setStatus(PICK_GAME);
  renderMoreButton();
  renderTcTabs();
  $('games').scrollTop = back.scrollTop;
  fillFilteredList();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const fmt = (n) => Number(n).toLocaleString('en');

function showRatings(username, stats) {
  const el = $('ratings');
  if (!stats.list.length) { el.hidden = true; return; }
  el.innerHTML = `<span class="who">${escapeHtml(username)}</span>` + stats.list.map((r) =>
    `<span class="rating" title="${r.best ? 'Best: ' + escapeHtml(r.best) : ''}">` +
    `<span class="muted">${escapeHtml(r.name)}</span> <strong>${escapeHtml(r.rating)}</strong>` +
    (r.games ? ` <span class="muted">· ${fmt(r.games)} games</span>` : '') + '</span>').join('') +
    (stats.total ? `<span class="rating total"><span class="muted">Total</span> <strong>${fmt(stats.total)}</strong> <span class="muted">games</span></span>` : '');
  el.hidden = false;
}

let search = null;   // { pager, shown, loading, ... } for the current username search
const PICK_GAME = 'Pick a game to analyse:';

// Clock times: Chess.com and Lichess PGNs carry {[%clk 0:09:58.1]} after each move
function parseClocks(pgn) {
  const times = [...String(pgn).matchAll(/\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/g)]
    .map((m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  if (!times.length) return null;
  const tc = (/\[TimeControl\s+"(\d+)(?:\+(\d+(?:\.\d+)?))?"\]/.exec(pgn) || []);
  return { times, base: tc[1] ? Number(tc[1]) : null, inc: tc[2] ? Number(tc[2]) : 0 };
}

function fmtClock(sec) {
  if (sec == null || isNaN(sec)) return '';
  sec = Math.max(0, sec);
  if (sec < 20) return (Math.floor(sec * 10) / 10).toFixed(1);   // 0:07.4 style close to zero
  const t = Math.floor(sec), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, x = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
}
function fmtSpent(sec) {
  if (sec == null || isNaN(sec)) return '';
  sec = Math.max(0, sec);
  return sec < 60 ? (sec < 10 ? sec.toFixed(1) : Math.round(sec)) + 's' : fmtClock(sec);
}

// Clock of one side after `ply` half-moves of the main line (null if the PGN has no clocks)
function clockAt(color, ply) {
  const c = DATA.siteInfo?.clocks;
  if (!c || c.times.length < positions.length - 1) return null;
  const C = color === 'w' ? 'White' : 'Black';
  for (let j = ply; j >= 1; j--) if (positions[j].color === C) return c.times[j - 1];
  return c.base;
}
// Time a move took: the mover's clock before it, plus the increment, minus the clock after it
function timeSpent(i) {
  const c = DATA.siteInfo?.clocks;
  if (!c || c.times.length < positions.length - 1) return null;
  const C = positions[i].color;
  let before = c.base;
  for (let j = i - 1; j >= 1; j--) if (positions[j].color === C) { before = c.times[j - 1]; break; }
  return before == null ? null : before + (c.inc || 0) - c.times[i - 1];
}

// A pasted Chess.com PGN has each player's rating after the game but not the change:
// look both up in their archives (the Link header has the game id). Also brings the clocks.
function chessComPgnLookups(pgn) {
  const h = (k) => (new RegExp('\\[' + k + '\\s+"([^"]*)"\\]').exec(pgn) || [])[1] || '';
  if (!/chess\.com/i.test(h('Site'))) return null;
  const id = (h('Link').match(/(\d{6,})/) || [])[1];
  const date = (h('EndDate') || h('UTCDate') || h('Date')).replace(/\./g, '-');
  if (!id || !/^\d{4}-\d\d-\d\d$/.test(date)) return null;
  const endTime = Date.parse(date + 'T' + (h('EndTime') || '12:00:00') + 'Z') / 1000;
  const one = (C) => h(C) && /^\d+$/.test(h(C + 'Elo'))
    ? { opponent: h(C), url: h('Link'), id, endTime, timeClass: null, color: C, rating: Number(h(C + 'Elo')) }
    : null;
  return { white: one('White'), black: one('Black') };
}

// Lichess PGNs carry the change in headers (and then WhiteElo is the rating BEFORE the game)
function pgnRatingDiffs(pgn) {
  const get = (side) => {
    const m = pgn.match(new RegExp('\\[' + side + 'RatingDiff "([+-]?\\d+)"\\]'));
    return m ? Number(m[1]) : null;
  };
  const w = get('White'), b = get('Black');
  return w == null && b == null ? null : { White: w, Black: b };
}

// Rating shown for a side in the review. Like Chess.com: during the game the rating before it,
// and on the final position the new rating plus the change (993 +8). If the change is unknown
// (e.g. your opponent on Chess.com) the rating the site gave is shown throughout.
function ratingOf(color, atEnd) {
  const C = color === 'w' ? 'White' : 'Black';
  const elo = color === 'w' ? DATA.whiteElo : DATA.blackElo;
  const d = DATA.siteInfo?.ratingDiff?.[C];
  if (!elo || d == null || isNaN(Number(elo))) return { elo, diff: null };
  const after = DATA.siteInfo.eloBefore ? Number(elo) + d : Number(elo);
  return atEnd ? { elo: String(after), diff: d } : { elo: String(after - d), diff: null };
}

function gameRow(g, site, tc = 'all') {
  const btn = document.createElement('button');
  btn.className = 'game-row';
  btn.dataset.tc = (g.timeClass || '').toLowerCase();
  if (tc !== 'all' && btn.dataset.tc !== tc) btn.hidden = true;
  const opp = escapeHtml(g.opponent) + (g.oppRating ? ` <span class="muted">(${escapeHtml(g.oppRating)})</span>` : '');
  btn.innerHTML =
    `<span class="muted">${escapeHtml(g.date)}</span>` +
    `<span><span class="dot ${g.color === 'White' ? 'w' : 'b'}"></span>vs ${opp}</span>` +
    `<span class="muted" title="Your rating after this game">${g.myRating ? 'You ' + escapeHtml(g.myRating) : ''}</span>` +
    `<span class="res-${escapeHtml(g.result)}">${escapeHtml(g.result)}</span>` +
    `<span class="muted tc">${escapeHtml(g.timeClass)}</span>`;
  // read at click time: the change of the oldest game on a page is known once older games load
  btn.onclick = () => startAnalysis(g.pgn, g.color === 'Black', {
    site,
    accuracy: g.siteAccuracy,
    ratingDiff: g.myDiff != null ? { [g.color]: g.myDiff } : null,
    // Chess.com: enough to look up your opponent's change from their own archive
    oppLookup: site === 'Chess.com' && g.rated && g.url && g.oppRating ? {
      opponent: g.opponent, url: g.url, endTime: g.endTime, timeClass: g.timeClass,
      color: g.color === 'White' ? 'Black' : 'White', rating: g.oppRating,
    } : null,
    // your own change, when your previous game of this kind isn't among the loaded games
    myLookup: site === 'Chess.com' && g.rated && g.url && g.myRating && g.myDiff == null ? {
      opponent: g.me || '', url: g.url, endTime: g.endTime, timeClass: g.timeClass,
      color: g.color, rating: g.myRating,
    } : null,
  });
  return btn;
}

function renderMoreButton() {
  $('loadMore')?.remove();
  const list = $('games');
  const more = document.createElement('div');
  more.id = 'loadMore';
  more.className = 'load-more';
  if (search.pager.hasMore()) {
    more.innerHTML = `<button class="btn" id="btnLoadMore">${search.loading ? 'Loading…' : 'Load more games'}</button>` +
      `<span class="muted">Showing ${fmt(search.shown)}</span>`;
    list.appendChild(more);
    updateShownCount();
    $('btnLoadMore').disabled = search.loading;
    $('btnLoadMore').onclick = loadMoreGames;
    moreObserver.disconnect();
    moreObserver.observe(more);
  } else {
    const skipped = search.pager.skipped();
    // Chess.com's stats can include games its archive hasn't published yet (up to ~12 h behind)
    const behind = search.pager.site === 'Chess.com' ? search.statsTotal - search.shown - skipped : 0;
    more.innerHTML = `<span class="muted">All ${fmt(search.shown)} games shown` +
      (skipped ? ` · ${fmt(skipped)} not listed (Chess960, other variants or aborted games can't be analysed)` : '') +
      (behind > 0 ? `<br>${fmt(behind)} recent game${behind > 1 ? 's are' : ' is'} not in Chess.com's archive. ` +
        'Chess.com publishes games with a delay of up to about 12 hours.' : '') +
      '</span>';
    list.appendChild(more);
  }
}

async function loadMoreGames() {
  if (!search || search.loading || !search.pager.hasMore()) return;
  const current = search;
  current.loading = true;
  renderMoreButton();
  try {
    const games = await current.pager.next(GAME_LIST_LIMIT);
    // you may have switched to another card meanwhile: then add them to the list kept for later
    const list = current === search ? $('games') : current.parked;
    if (!list) return;   // a new search started meanwhile
    for (const g of games) list.querySelector('#loadMore').before(gameRow(g, current.pager.site, current.tc));
    current.shown += games.length;
    for (const g of games) current.tcSeen.add((g.timeClass || '').toLowerCase());
  } catch (err) {
    if (current === search) setStatus(err.message, true);
  } finally {
    current.loading = false;
    if (current === search) { renderMoreButton(); renderTcTabs(); fillFilteredList(); }
  }
}

// --- Time control tabs over the game list (All / Rapid / Blitz / ...) ---------------
const TC_LABEL = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical', daily: 'Daily', correspondence: 'Correspondence' };
const TC_SORT = ['rapid', 'blitz', 'bullet', 'classical', 'daily', 'correspondence'];
function renderTcTabs() {
  if (!search) return;
  const el = $('tcTabs');
  // the site's own per-time-control counts when we have them, else what has loaded so far
  const known = new Map((search.statsList || []).map((r) => [r.name.toLowerCase(), r.games]));
  for (const tc of search.tcSeen) if (tc && !known.has(tc)) known.set(tc, null);
  const tcs = [...known.keys()].sort((a, b) => ((TC_SORT.indexOf(a) + 99) % 99) - ((TC_SORT.indexOf(b) + 99) % 99));
  el.innerHTML = [['all', 'All', search.statsTotal || null], ...tcs.map((tc) => [tc, TC_LABEL[tc] || tc, known.get(tc)])]
    .map(([tc, label, n]) => `<button type="button" data-tc="${escapeHtml(tc)}" class="${search.tc === tc ? 'on' : ''}">${escapeHtml(label)}` +
      (n ? ` <span>${fmt(n)}</span>` : '') + '</button>').join('');
  for (const b of el.querySelectorAll('button')) b.onclick = () => setTcFilter(b.dataset.tc);
  $('listBar').hidden = false;
}
function setTcFilter(tc) {
  if (!search) return;
  search.tc = tc;
  for (const row of $('games').querySelectorAll('.game-row')) row.hidden = tc !== 'all' && row.dataset.tc !== tc;
  renderTcTabs();
  $('games').scrollTop = 0;
  fillFilteredList();
}
// a filtered list with only a few rows loads more pages by itself (up to 10 at a time)
async function fillFilteredList(pages = 10) {
  const current = search;
  if (!current || current.tc === 'all' || current.filling) return;
  current.filling = true;
  try {
    while (pages-- > 0 && current === search && current.pager.hasMore() &&
           $('games').querySelectorAll('.game-row:not([hidden])').length < 20) {
      await loadMoreGames();
      while (current.loading) await new Promise((r) => setTimeout(r, 50));
    }
  } finally { current.filling = false; }
  updateShownCount();
}
function updateShownCount() {
  const span = $('loadMore')?.querySelector('.muted');
  if (!span || !search || search.tc === 'all' || !search.pager.hasMore()) return;
  const n = $('games').querySelectorAll('.game-row:not([hidden])').length;
  span.textContent = `Showing ${fmt(n)} ${TC_LABEL[search.tc] || search.tc} games`;
}

// --- Stats page ---------------------------------------------------------------------
let statsRun = 0;
async function openStats() {
  if (!search) return;
  const username = $('username').value.trim();
  const src = source;
  const run = ++statsRun;
  $('setup').hidden = true;
  $('hero').hidden = true;
  $('statsView').hidden = false;
  $('btnNew').hidden = false;
  $('btnNew').innerHTML = icon('arrow-left') + '<span>Back<span class="long"> to games</span></span>';
  const root = $('statsView');
  root.querySelector('.st-head').innerHTML = `<h2>${escapeHtml(username)}</h2>`;
  root.querySelector('.st-body').innerHTML = '<p class="muted st-loading">Loading your games…</p>';
  window.scrollTo({ top: 0 });
  try {
    const hist = await loadHistory(
      () => (src === 'chesscom' ? chessComPager(username) : lichessPager(username)),
      (n) => { if (run === statsRun) root.querySelector('.st-loading') && (root.querySelector('.st-loading').textContent = `Loading your games… ${fmt(n)}`); },
    );
    if (run !== statsRun || $('statsView').hidden) return;
    renderStats(root, { username, ...hist });
  } catch (err) {
    if (run === statsRun) root.querySelector('.st-body').innerHTML = `<p class="net-error">${escapeHtml(err.message)}</p>`;
  }
}
function closeStats() {
  statsRun++;
  $('statsView').hidden = true;
  $('setup').hidden = false;
  $('hero').hidden = false;
  $('btnNew').hidden = true;
}
$('btnStats').onclick = openStats;

// Load the next page by itself when "Load more" scrolls into view inside the list
const moreObserver = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) loadMoreGames();
}, { root: document.getElementById('games'), rootMargin: '80px' });

async function loadGames(e) {
  e.preventDefault();
  if (busy) return;
  const username = $('username').value.trim();
  if (!username) { setStatus('Enter a username first.', true); return; }
  store('user-' + source, username);
  moreObserver.disconnect();
  search = null;
  $('games').innerHTML = '';
  $('ratings').hidden = true;
  $('listBar').hidden = true;
  setStatus('Fetching recent games…');
  setBusy(true);
  try {
    const pager = source === 'chesscom' ? await chessComPager(username) : await lichessPager(username);
    const games = await pager.next(GAME_LIST_LIMIT);
    const stats = await pager.stats;
    showRatings(username, stats);
    if (!games.length) { setStatus('No games found for that user.', true); return; }
    setStatus(PICK_GAME);
    search = { username, stats, pager, shown: games.length, loading: false, statsTotal: stats.total || 0,
               statsList: stats.list || [], tc: 'all', tcSeen: new Set(games.map((g) => (g.timeClass || '').toLowerCase())) };
    renderTcTabs();
    smoothChange($('setup'), () => {
      for (const g of games) $('games').appendChild(gameRow(g, pager.site));
      $('games').scrollTop = 0;   // a new list starts at the top (don't auto-load page 2)
      renderMoreButton();
    }, $('games'));
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    setBusy(false);
  }
}

function analysePastedPgn() {
  const pgn = $('pgnText').value.trim();
  if (!pgn) { setStatus('Paste a PGN first.', true); return; }
  const me = $('pgnName').value.trim().toLowerCase();
  const black = (/\[Black\s+"([^"]*)"\]/.exec(pgn) || [])[1] || '';
  startAnalysis(pgn, !!me && black.toLowerCase() === me);
}

// Finished analyses are kept on this device, so opening the same game again is instant
const CACHE_MAX = 15;
const ANALYSIS_VERSION = 3;   // bump when labels/accuracy rules change, so old cached results are redone
function cacheKey(pgn, depth) {
  let moves = pgn;
  try {
    const g = new Chess(); g.loadPgn(pgn);
    moves = JSON.stringify(g.getHeaders()) + g.history().join(' ');
  } catch {}
  return 'analysis:' + fnv1a(moves + '|' + depth + '|v' + ANALYSIS_VERSION);
}
function cacheGet(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}
function cachePut(key, data) {
  try {
    const keys = JSON.parse(localStorage.getItem('analysisKeys') || '[]').filter((k) => k !== key);
    keys.push(key);
    while (keys.length > CACHE_MAX) localStorage.removeItem(keys.shift());
    localStorage.setItem(key, JSON.stringify(data));
    localStorage.setItem('analysisKeys', JSON.stringify(keys));
  } catch { /* storage full: just skip caching */ }
}

// Chess.com doesn't say how much your opponent's rating changed. Their rating before the game is
// their rating after their previous rated game of the same time control, so look that up in their
// own monthly archives (in the background: the review opens straight away and updates when known).
const oppDiffCache = new Map();   // game url + player -> change
async function fillOpponentDiff(data) {
  // the opponent's change, and yours if it wasn't known from the game list
  for (const L of [data.siteInfo?.oppLookup, data.siteInfo?.myLookup, ...(data.siteInfo?.pgnLookups || [])]) {
    if (L && L.opponent) await fillOneDiff(data, L);
  }
}

const gameId = (url) => (String(url || '').match(/(\d{6,})/) || [])[1] || '';

async function fillOneDiff(data, L) {
  const needClocks = () => !data.siteInfo.clocks;
  if (data.siteInfo.ratingDiff?.[L.color] != null && !needClocks()) return;
  const id = L.id || gameId(L.url);
  const key = id + '|' + L.opponent.toLowerCase();
  let diff = oppDiffCache.get(key);
  if (diff == null || needClocks()) {
    try {
      const u = encodeURIComponent(L.opponent.toLowerCase());
      const ofPlayer = (g) => [g.white, g.black].find((p) => (p?.username || '').toLowerCase() === L.opponent.toLowerCase());
      const d = new Date(L.endTime * 1000);
      const month = `https://api.chess.com/pub/player/${u}/games/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const all = (await getJson(month)).games || [];
      const game = all.find((g) => gameId(g.url) === id);
      if (!game) { console.info(`Rating change (${L.opponent}): game not in the archive yet`); return; }
      // a pasted PGN without clock times: take them from the archive's copy of the same game
      if (needClocks()) {
        const c = parseClocks(game.pgn);
        if (c) { data.siteInfo.clocks = c; refreshReview(data, true); }
      }
      if (data.siteInfo.ratingDiff?.[L.color] != null) return;
      if (diff == null) {
        if (game.rated === false) return;
        const timeClass = L.timeClass || game.time_class;
        const rating = L.rating || ofPlayer(game)?.rating;   // the rating shown in the review
        const sameKind = (g) => (g.rules || 'chess') === 'chess' && g.time_class === timeClass && g.rated !== false;
        const newestFirst = (games) => games.filter(sameKind).sort((x, y) => (y.end_time || 0) - (x.end_time || 0));
        const games = newestFirst(all);
        const at = games.findIndex((g) => gameId(g.url) === id);
        let prev = games[at + 1];
        if (!prev) {
          // the previous game of this kind is in an earlier month: look back up to 12 months
          const { archives = [] } = await getJson(`https://api.chess.com/pub/player/${u}/games/archives`);
          const earlier = archives.filter((x) => x < month).slice(-12).reverse();
          for (const m of earlier) {
            prev = newestFirst((await getJson(m)).games || [])[0];
            if (prev) break;
          }
        }
        const before = prev && ofPlayer(prev)?.rating;
        if (!before) { console.info(`Rating change (${L.opponent}): no earlier rated game found`); return; }
        diff = Number(rating) - before;
        oppDiffCache.set(key, diff);
      }
    } catch (err) {                             // a bonus: never break the review over it
      console.info(`Rating change lookup (${L.opponent}) failed:`, err.message);
      return;
    }
  }
  data.siteInfo.ratingDiff = { ...(data.siteInfo.ratingDiff || {}), [L.color]: diff };
  refreshReview(data, false);
}

// Something arrived in the background (rating change, clocks): save it and redraw what shows it
function refreshReview(data, moveList) {
  if (DATA !== data) return;
  store('lastReview', JSON.stringify(data));
  buildHeader();
  if (moveList) { buildMoveList(); highlightMove(); }
  renderPlayerBars(current());   // only the bars: don't disturb the board
}

async function startAnalysis(pgn, flip, info = null) {
  if (busy) return;
  // site details shown with the review: the site's accuracy and the rating changes
  const fromPgn = pgnRatingDiffs(pgn);
  const siteInfo = {
    site: info?.site || '',
    accuracy: info?.accuracy || null,
    ratingDiff: fromPgn || info?.ratingDiff || null,
    eloBefore: !!fromPgn,   // Lichess style: Elo headers are before the game
    oppLookup: fromPgn ? null : info?.oppLookup || null,
    myLookup: fromPgn ? null : info?.myLookup || null,
    clocks: parseClocks(pgn),
  };
  // a pasted Chess.com PGN: look up both players' rating changes (and the clocks if missing)
  if (!fromPgn && !info) {
    const L = chessComPgnLookups(pgn);
    if (L) {
      siteInfo.site = 'Chess.com';
      siteInfo.pgnLookups = [L.white, L.black].filter(Boolean);
    }
  }
  const key = cacheKey(pgn, $('depth').value);
  const cached = cacheGet(key);
  if (cached && Array.isArray(cached.positions)) {
    cached.siteInfo = siteInfo;
    setStatus('');
    showReview(cached, flip);
    fillOpponentDiff(cached);
    return;
  }
  setBusy(true);
  const depth = parseInt($('depth').value, 10);
  $('progress').hidden = false;
  $('progressBar').style.width = '0%';
  setStatus('Starting the engine…');
  const t0 = performance.now();
  try {
    const data = await analyseGame(pgn, depth, (done, total) => {
      $('progressBar').style.width = (100 * done / total) + '%';
      setStatus(`Analysing move ${done} of ${total}…`);
    });
    console.log(`Analysis took ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    setStatus('');
    cachePut(key, data);
    data.siteInfo = siteInfo;
    showReview(data, flip);
    fillOpponentDiff(data);
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    $('progress').hidden = true;
    setBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Page: the review (board, eval bar, move list, summary)
// ---------------------------------------------------------------------------

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
// One piece set: the classic Lichess "cburnett" pieces (GPLv2+, free for any use)
const pieceSet = 'cburnett';

let DATA = null;
let positions = [];
let idx = 0;
let FLIP = false;

function showReview(data, flip, view = null) {
  DATA = data;
  positions = data.positions;
  FLIP = flip;
  idx = 0;
  variation = null;
  selected = null;
  drawings = { arrows: [], marks: [] };
  if (view) {
    // restoring after a page refresh
    idx = Math.max(0, Math.min(positions.length - 1, view.idx | 0));
    const v = view.variation;
    if (v && Array.isArray(v.moves) && v.moves.length && v.base >= 0 && v.base < positions.length) {
      variation = { base: v.base, moves: v.moves, at: Math.max(0, Math.min(v.moves.length, v.at | 0)) };
      idx = v.base;
      // finish any moves that were still being analysed when the page closed
      variation.moves.forEach((p, i) => p.pending &&
        evaluateVariationMove(i === 0 ? positions[v.base] : variation.moves[i - 1], p));
    }
  } else {
    store('lastReview', JSON.stringify(data));
  }
  $('setup').hidden = true;
  $('hero').hidden = true;
  $('play').hidden = true;
  $('viewer').hidden = false;
  $('btnNew').hidden = false;
  // a reviewed game goes back to pick another; the demo board isn't a game, so it's just Home
  $('btnNew').innerHTML = DATA.demo ? icon('arrow-left') + 'Home' : icon('arrow-left') + '<span class="long">Analyse another game</span><span class="short">Back</span>';
  syncArrowButtons();   // the demo board has its own arrow setting
  store('activeView', 'review');
  if (recall('videoMode') === '1' && !isPhone()) setVideoMode(true);   // stays on while you record game after game
  buildHeader();
  buildMoveList();
  buildSummary();
  renderVariation();
  update();
  window.scrollTo(0, 0);
}

function backToSetup() {
  setFullScreen(false);
  if (document.body.classList.contains('video-mode')) setVideoMode(false);
  $('viewer').hidden = true;
  $('play').hidden = true;
  if (play) { play.stopThinking(); play.leave(); }
  $('setup').hidden = false;
  $('hero').hidden = false;
  $('btnNew').hidden = true;
  store('activeView', 'setup');
  if (source === 'play' && play) play.refreshResume();
  DATA = null;
  variation = null;
  try { localStorage.removeItem('lastReview'); localStorage.removeItem('lastReviewView'); } catch {}
}

// Remember where you are, so a refresh brings you back to the same spot
function saveView() {
  if (!DATA) return;
  store('lastReviewView', JSON.stringify({ idx, flip: FLIP, variation }));
}

function restoreLastReview() {
  try {
    const data = JSON.parse(recall('lastReview') || 'null');
    if (!data || !Array.isArray(data.positions) || !data.positions.length) return;
    const view = JSON.parse(recall('lastReviewView') || '{}');
    showReview(data, !!view.flip, view);
    if (data.demo) data.positions.forEach((p) => p.pending && analyseDemoPos(p));
    else fillOpponentDiff(data);   // in case it wasn't found before the page was closed
  } catch { /* saved data unreadable: just show the start page */ }
}

function fenToBoard(fen) {
  return fen.split(' ')[0].split('/').map((row) => {
    const cells = [];
    for (const ch of row) {
      if (/\d/.test(ch)) for (let i = 0; i < parseInt(ch, 10); i++) cells.push(null);
      else cells.push(ch);
    }
    return cells;
  });
}

function squareToRC(sq) {
  return [8 - parseInt(sq[1], 10), FILES.indexOf(sq[0])];
}

// How the game ended, shown on the final position of the game (not in a variation).
// Returns null, or { winner: 'w' | 'b' | null, how, text }
function gameEnd(pos) {
  if (!DATA || variation || pos !== positions[positions.length - 1]) return null;
  const result = DATA.result;
  if (!['1-0', '0-1', '1/2-1/2'].includes(result)) return null;
  const t = (DATA.termination || '').toLowerCase();
  let board = null;
  try { board = new Chess(pos.fen); } catch {}

  if (result === '1/2-1/2') {
    const how = board?.isStalemate() ? 'stalemate'
      : /repetition/.test(t) || board?.isThreefoldRepetition() ? 'repetition'
      : /insufficient/.test(t) || board?.isInsufficientMaterial() ? 'insufficient material'
      : /50|fifty/.test(t) ? '50-move rule'
      : /agree/.test(t) ? 'agreement'
      : /time/.test(t) ? 'timeout vs insufficient material' : '';
    return { winner: null, how: 'draw', text: 'Draw' + (how ? ' by ' + how : '') };
  }
  const winner = result === '1-0' ? 'w' : 'b';
  const how = board?.isCheckmate() || /checkmate/.test(t) ? 'checkmate'
    : /time|forfeit/.test(t) ? 'time'
    : /abandon/.test(t) ? 'abandonment'
    : 'resignation';   // e.g. "won by resignation", or Lichess's "Normal" without mate
  const name = winner === 'w' ? DATA.white : DATA.black;
  return { winner, how, text: `${name} won by ${how === 'time' ? 'timeout' : how}` };
}

function resultBadge(end, kingColor) {
  const b = document.createElement('span');
  if (end.winner === null) {
    b.className = 'result-badge draw';
    b.textContent = '½';
    b.title = end.text;
  } else if (end.winner === kingColor) {
    b.className = 'result-badge win';
    b.innerHTML = icon('crown');
    b.title = 'Winner';
  } else {
    b.className = 'result-badge loss';
    b.innerHTML = END_MARKS[end.how] || icon('flag');
    b.title = end.text;
  }
  return b;
}

function renderBoard(pos) {
  const end = gameEnd(pos);
  const board = fenToBoard(pos.fen);
  const boardEl = $('board');
  boardEl.innerHTML = '';
  const fromRC = pos.from_sq ? squareToRC(pos.from_sq) : null;
  const toRC = pos.to_sq ? squareToRC(pos.to_sq) : null;
  const targets = new Set(selected ? legalMovesFrom(selected).map((m) => m.to) : []);

  for (let vr = 0; vr < 8; vr++) {
    for (let vc = 0; vc < 8; vc++) {
      // vr/vc = position on screen; r/c = actual board square shown there
      const r = FLIP ? 7 - vr : vr;
      const c = FLIP ? 7 - vc : vc;
      const name = FILES[c] + (8 - r);
      const sq = document.createElement('div');
      sq.className = 'sq ' + ((r + c) % 2 === 0 ? 'light' : 'dark');
      sq.dataset.sq = name;
      if (name === selected) sq.classList.add('selected');
      const isTo = toRC && r === toRC[0] && c === toRC[1];
      if ((fromRC && r === fromRC[0] && c === fromRC[1]) || isTo) sq.classList.add('lastmove');

      const piece = board[r][c];
      if (piece) {
        const img = document.createElement('img');
        img.className = 'piece-svg';
        img.draggable = false;
        img.alt = '';
        img.src = `pieces/${pieceSet}/${piece === piece.toUpperCase() ? 'w' : 'b'}${piece.toUpperCase()}.svg`;
        if (pieceDrag && pieceDrag.ghost && pieceDrag.from === name) img.classList.add('drag-src');
        sq.appendChild(img);
      }
      const kingColor = piece === 'K' ? 'w' : piece === 'k' ? 'b' : null;
      if (end && kingColor) sq.appendChild(resultBadge(end, kingColor));
      if (isTo && pos.label && !(end && kingColor)) {
        const badge = document.createElement('span');
        badge.className = 'move-badge';
        badge.style.background = CLASS_COLORS[pos.label] || '#888';
        badge.innerHTML = LABEL_MARKS[pos.label] || '';
        badge.title = labelName(pos.label);
        sq.appendChild(badge);
      }
      if (vc === 0) {
        const lbl = document.createElement('span');
        lbl.className = 'coord rank-label';
        lbl.textContent = 8 - r;
        sq.appendChild(lbl);
      }
      if (vr === 7) {
        const lbl = document.createElement('span');
        lbl.className = 'coord file-label';
        lbl.textContent = FILES[c];
        sq.appendChild(lbl);
      }
      if (targets.has(name)) {
        const hint = document.createElement('span');
        hint.className = piece ? 'capture-hint' : 'move-hint';
        sq.appendChild(hint);
      }
      boardEl.appendChild(sq);
    }
  }
}

function renderEval(pos) {
  const whitePct = Math.max(2, Math.min(98, 50 + 50 * Math.tanh(pos.cp / 350)));
  const fill = $('evalFill');
  fill.style.height = whitePct + '%';
  // White's share grows from White's end of the bar
  fill.style.top = FLIP ? '0' : 'auto';
  fill.style.bottom = FLIP ? 'auto' : '0';

  // Number sits at the end of the side that's ahead, in a colour that shows up there
  const whiteAhead = pos.cp >= 0;
  const atBottom = whiteAhead !== FLIP;
  const lbl = $('evalLabel');
  lbl.style.top = atBottom ? 'auto' : '2px';
  lbl.style.bottom = atBottom ? '2px' : 'auto';
  lbl.style.color = whiteAhead ? '#333' : '#f5f5f5';
  const m = /Mate in (-?\d+)/.exec(pos.display);
  lbl.textContent = pos.display === 'Checkmate' ? '#' : m ? 'M' + Math.abs(m[1]) : Math.abs(pos.cp / 100).toFixed(1);
  lbl.title = pos.display;
}

function renderCaption(pos) {
  const cap = $('caption');
  if (DATA.demo) return renderDemoCaption(cap, pos);
  if (pos.ply === 0) {
    cap.innerHTML = '<strong>Starting position</strong><div class="alt"></div>';
    return;
  }
  const dot = pos.color === 'White' ? pos.move_number + '.' : pos.move_number + '...';
  let html = '<strong>' + dot + ' ' + escapeHtml(pos.san) + '</strong>';
  if (pos.label) {
    html += '<span class="badge" style="background:' + (CLASS_COLORS[pos.label] || '#888') + '">' + labelName(pos.label) + '</span>';
  }
  // Always add the second line (empty when not needed) so the box keeps its height
  const end = gameEnd(pos);
  const alt = pos.pending ? 'Analysing…'
    : end ? `<span class="end-text ${end.winner ? 'decisive' : ''}">${escapeHtml(DATA.result)} · ${escapeHtml(end.text)}</span>`
    : pos.best_alt && pos.label !== 'Book' ? 'Best was ' + escapeHtml(pos.best_alt) : '';
  html += '<div class="alt">' + alt + '</div>';
  // video mode shows how the eval moved on a marked move
  const i = DATA.positions.indexOf(pos);
  const before = i > 0 ? DATA.positions[i - 1].display : null;
  const showEval = before && pos.display && !pos.pending && ['Mistake', 'Blunder', 'Miss', 'Inaccuracy', 'Brilliant', 'Great', 'Tricky'].includes(pos.label);
  html += '<div class="vm-eval">' + (showEval ? 'Eval ' + escapeHtml(before) + ' to ' + escapeHtml(pos.display) : '') + '</div>';
  cap.innerHTML = html;
}

// Phone view: the move list is one line, keep the current move in the middle of it
function centreInStrip(list, el) {
  const l = list.getBoundingClientRect(), r = el.getBoundingClientRect();
  list.scrollLeft += r.left + r.width / 2 - (l.left + l.width / 2);
}

function highlightMove() {
  const prev = document.querySelector('.movesan.active');
  if (prev) prev.classList.remove('active');
  const el = document.querySelector('.movesan[data-idx="' + idx + '"]');
  if (!el && isPhone()) $('moveList').scrollLeft = 0;
  if (el) {
    el.classList.add('active');
    // scroll only the move list, never the whole page
    const list = $('moveList');
    if (isPhone()) { centreInStrip(list, el); return; }
    const top = el.offsetTop - list.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top - 4;
    else if (top + el.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + el.offsetHeight - list.clientHeight + 4;
    }
  }
}

// ---------------------------------------------------------------------------
// Arrows and square marks (right-click), plus the best-move arrow
// ---------------------------------------------------------------------------

const DRAW_COLORS = { default: '#f0a030', shift: '#3d8fd6', ctrl: '#e04848', best: '#6fbf3f' };
let drawings = { arrows: [], marks: [] };   // squares stored as names, e.g. 'e2'
let showBestArrow = true;
// the demo board remembers its own arrow setting (on unless switched off)
let showDemoArrows = recall('demoArrows') !== '0';
let dragFrom = null;      // square where the right-button drag started
let dragPreview = null;   // square under the mouse while dragging

function drawColor(e) {
  return e.ctrlKey || e.metaKey ? DRAW_COLORS.ctrl : e.shiftKey ? DRAW_COLORS.shift : DRAW_COLORS.default;
}

// Screen point -> board square name (respects board flip)
function squareAt(clientX, clientY) {
  const r = $('drawLayer').getBoundingClientRect();
  const vc = Math.floor(((clientX - r.left) / r.width) * 8);
  const vr = Math.floor(((clientY - r.top) / r.height) * 8);
  if (vc < 0 || vc > 7 || vr < 0 || vr > 7) return null;
  const c = FLIP ? 7 - vc : vc;
  const row = FLIP ? 7 - vr : vr;
  return FILES[c] + (8 - row);
}

// Square name -> centre in the 8x8 draw-layer coordinates
function squareCentre(sq) {
  const c = FILES.indexOf(sq[0]);
  const row = 8 - parseInt(sq[1], 10);
  const vc = FLIP ? 7 - c : c;
  const vr = FLIP ? 7 - row : row;
  return [vc + 0.5, vr + 0.5];
}

function arrowSvg(from, to, color, opacity) {
  const [x1, y1] = squareCentre(from);
  const [x2, y2] = squareCentre(to);
  const dx = x2 - x1, dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  const ux = dx / len, uy = dy / len;       // direction
  const px = -uy, py = ux;                  // perpendicular
  const shaft = 0.08, head = 0.24, headLen = 0.4;
  const sx = x1 + ux * 0.18, sy = y1 + uy * 0.18;        // start a little off-centre
  const bx = x2 - ux * headLen, by = y2 - uy * headLen;  // where the head starts
  const pts = [
    [sx + px * shaft, sy + py * shaft], [bx + px * shaft, by + py * shaft],
    [bx + px * head, by + py * head], [x2, y2],
    [bx - px * head, by - py * head], [bx - px * shaft, by - py * shaft],
    [sx - px * shaft, sy - py * shaft],
  ].map((p) => p.map((v) => v.toFixed(3)).join(',')).join(' ');
  return `<polygon points="${pts}" fill="${color}" fill-opacity="${opacity}"/>`;
}

function markSvg(sq, color) {
  const [cx, cy] = squareCentre(sq);
  return `<circle cx="${cx}" cy="${cy}" r="0.44" fill="none" stroke="${color}" stroke-width="0.07" stroke-opacity="0.9"/>`;
}

function renderDrawings() {
  const pos = current();
  let svg = '';
  if (DATA?.demo) {
    // demo board: Stockfish's top moves from here, the best one strong and the others faint
    if (showDemoArrows && pos?.lines && !pos.pending) {
      pos.lines.slice(0, 3).reverse().forEach((l, i, arr) => {
        const best = i === arr.length - 1;
        svg += arrowSvg(l.uci.slice(0, 2), l.uci.slice(2, 4), DRAW_COLORS.best, best ? 0.8 : 0.3);
      });
    }
  } else if (showBestArrow && pos && pos.best_uci && pos.label !== 'Book') {
    svg += arrowSvg(pos.best_uci.slice(0, 2), pos.best_uci.slice(2, 4), DRAW_COLORS.best, 0.75);
  }
  for (const m of drawings.marks) svg += markSvg(m.sq, m.color);
  for (const a of drawings.arrows) svg += arrowSvg(a.from, a.to, a.color, 0.8);
  if (dragFrom && dragPreview && dragPreview.sq !== dragFrom) {
    svg += arrowSvg(dragFrom, dragPreview.sq, dragPreview.color, 0.5);
  }
  $('drawLayer').innerHTML = svg;
}

function toggleItem(list, match, item) {
  const i = list.findIndex(match);
  if (i >= 0) {
    const same = list[i].color === item.color;
    list.splice(i, 1);
    if (same) return;          // same colour again = remove it
  }
  list.push(item);             // new, or recolour
}

function setupDrawing() {
  const holder = $('boardHolder');
  holder.addEventListener('contextmenu', (e) => e.preventDefault());
  holder.addEventListener('mousedown', (e) => {
    if (!DATA || e.button !== 2) return;   // left button is handled by setupMoving()
    dragFrom = squareAt(e.clientX, e.clientY);
    dragPreview = null;
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragFrom) return;
    const sq = squareAt(e.clientX, e.clientY);
    if (sq !== dragPreview?.sq) {
      dragPreview = sq ? { sq, color: drawColor(e) } : null;
      renderDrawings();
    }
  });
  window.addEventListener('mouseup', (e) => {
    if (e.button !== 2 || !dragFrom) return;
    const to = squareAt(e.clientX, e.clientY);
    const color = drawColor(e);
    if (to === dragFrom) {
      toggleItem(drawings.marks, (m) => m.sq === to, { sq: to, color });
    } else if (to) {
      const from = dragFrom;
      toggleItem(drawings.arrows, (a) => a.from === from && a.to === to, { from, to, color });
    }
    dragFrom = null;
    dragPreview = null;
    renderDrawings();
  });
}

function setBestArrow(on) {
  if (DATA?.demo) { showDemoArrows = on; store('demoArrows', on ? '1' : '0'); }
  else { showBestArrow = on; store('bestArrow', on ? '1' : '0'); }
  syncArrowButtons();
  if (DATA) renderDrawings();
}
const arrowsOn = () => (DATA?.demo ? showDemoArrows : showBestArrow);
function syncArrowButtons() {
  const on = arrowsOn();
  for (const id of ['btnBestArrow', 'vmArrowBtn']) {
    $(id).classList.toggle('on', on);
    $(id).setAttribute('aria-pressed', String(on));
  }
}
const toggleArrows = () => setBestArrow(!arrowsOn());

// ---------------------------------------------------------------------------
// Sliding pieces + sounds when stepping forward or playing a move
// ---------------------------------------------------------------------------

const SLIDE_MS = 200;
let slide = null;          // { from, to } to animate on the next render
let movingByDrag = false;  // a dragged piece is already where it belongs: don't slide it

// Called whenever the board steps one move forward
function announce(pos) {
  if (!pos || !pos.from_sq) return;
  if (!movingByDrag) slide = { from: pos.from_sq, to: pos.to_sq };
  playSound(soundForSan(pos.san));
}

function animateSlide() {
  if (!slide) return;
  const { from, to } = slide;
  slide = null;
  const img = $('board').querySelector(`[data-sq="${to}"] .piece-svg`);
  if (!img) return;
  const [x1, y1] = squareCentre(from), [x2, y2] = squareCentre(to);
  const size = $('drawLayer').getBoundingClientRect().width / 8;
  img.style.transition = 'none';
  img.style.transform = `translate(${(x1 - x2) * size}px, ${(y1 - y2) * size}px)`;
  img.style.zIndex = '6';
  img.getBoundingClientRect();                    // apply the start position first
  img.style.transition = `transform ${SLIDE_MS}ms ease-out`;
  img.style.transform = '';
  setTimeout(() => { img.style.zIndex = ''; }, SLIDE_MS);
}

// Player bars: the side at the bottom of the board gets the bottom bar
function renderPlayerBars(pos) {
  const bottom = FLIP ? 'b' : 'w';
  const toMove = pos.fen.split(' ')[1];
  const atEnd = pos === DATA.positions[DATA.positions.length - 1];   // final position of the game itself
  // clocks: in a try-a-move line they stay as they were where it left the game
  const ply = positions[variation ? variation.base : idx]?.ply || 0;
  for (const [id, color] of [['barBottom', bottom], ['barTop', bottom === 'w' ? 'b' : 'w']]) {
    const t = clockAt(color, ply);
    renderPlayerBar($(id), {
      name: color === 'w' ? DATA.white : DATA.black,
      elo: ratingOf(color, atEnd).elo,
      eloDiff: ratingOf(color, atEnd).diff,
      color, fen: pos.fen, pieceSet, toMove: toMove === color,
      clock: t == null ? null : { text: fmtClock(t), active: toMove === color && !atEnd && !variation, low: t < 30 },
    });
  }
}

function update() {
  const pos = current();
  renderBoard(pos);
  renderPlayerBars(pos);
  animateSlide();
  renderDrawings();
  renderEval(pos);
  renderCaption(pos);
  highlightMove();
  saveView();
}

function resetBoardExtras() {
  drawings = { arrows: [], marks: [] };
  selected = null;
  hidePromotion();
}

// Jump to a move of the real game (leaves any variation you were trying)
function goTo(i) {
  const next = Math.max(0, Math.min(positions.length - 1, i));
  const fromHere = variation ? variation.base : idx;
  if (next === fromHere + 1 && (!variation || variation.at === 0)) announce(positions[next]);
  if (next !== idx || variation) resetBoardExtras();
  if (variation) { variation = null; renderVariation(); }
  idx = next;
  update();
}

function setVarAt(at) {
  at = Math.max(0, Math.min(variation.moves.length, at));
  if (at === variation.at + 1) announce(variation.moves[at - 1]);
  if (at !== variation.at) resetBoardExtras();
  variation.at = at;
  renderVariation();
  update();
}

function navStep(delta) {
  if (!variation) return goTo(idx + delta);
  if (delta < 0 && variation.at === 0) return goTo(variation.base - 1);
  setVarAt(variation.at + delta);
}
const navFirst = () => (variation ? setVarAt(0) : goTo(0));
const navLast = () => (variation ? setVarAt(variation.moves.length) : goTo(positions.length - 1));
const exitVariation = () => variation && goTo(variation.base);

// ---------------------------------------------------------------------------
// Trying your own moves (one variation at a time)
// ---------------------------------------------------------------------------

let variation = null;   // { base: index in the game, moves: [positions], at: 0..moves.length }
let selected = null;    // square of the piece you picked up, e.g. 'g1'
let pieceDrag = null;   // { from, ghost, wasSelected, x, y } while dragging a piece
let pendingPromo = null;

// The position on the board right now (game or variation)
function current() {
  if (variation && variation.at > 0) return variation.moves[variation.at - 1];
  return positions[variation ? variation.base : idx];
}

function legalMovesFrom(sq) {
  try { return new Chess(current().fen).moves({ square: sq, verbose: true }); } catch { return []; }
}

function canMovePiece(sq) {
  try {
    const b = new Chess(current().fen);
    const p = b.get(sq);
    return !!p && p.color === b.turn() && !b.isGameOver();
  } catch { return false; }
}

// Returns true if from->to is legal (move made, or promotion picker shown)
function tryMove(from, to) {
  const legal = legalMovesFrom(from).filter((m) => m.to === to);
  if (!legal.length) return false;
  if (legal.some((m) => m.promotion)) showPromotion(from, to);
  else playMove(from, to);
  return true;
}

function playMove(from, to, promotion) {
  const parent = current();
  let m;
  try { m = new Chess(parent.fen).move({ from, to, promotion }); } catch { return; }
  resetBoardExtras();
  if (DATA.demo) return demoMove(parent, m);

  // Same move as your line, or as the game? Then just step forward.
  if (variation && variation.moves[variation.at] && variation.moves[variation.at].san === m.san) {
    return setVarAt(variation.at + 1);
  }
  if (!variation || variation.at === 0) {
    const base = variation ? variation.base : idx;
    if (positions[base + 1] && positions[base + 1].san === m.san) return goTo(base + 1);
    if (!variation) variation = { base: idx, moves: [], at: 0 };
  }

  // A new move: anything after this point in the old variation is replaced
  variation.moves = variation.moves.slice(0, variation.at);
  const pos = {
    ply: parent.ply + 1,
    move_number: parseInt(m.before.split(' ')[5], 10),
    color: m.color === 'w' ? 'White' : 'Black',
    san: m.san, fen: m.after, from_sq: m.from, to_sq: m.to,
    uci: m.from + m.to + (m.promotion || ''),
    captured: !!m.captured,
    cp: parent.cp, display: '…', cp_loss: 0, ep_loss: 0, label: null,
    best_alt: null, best_uci: null, bm: null, pending: true,
  };
  variation.moves.push(pos);
  variation.at = variation.moves.length;
  announce(pos);
  renderVariation();
  update();
  evaluateVariationMove(parent, pos);
}

async function evaluateVariationMove(parent, pos) {
  const depth = parseInt($('depth').value, 10) || 14;
  let res;
  try { res = await queueEval(pos.fen, depth); } catch { return; }
  const book = parent.in_book ? await loadOpenings() : null;
  pos.cp = res.cp;
  pos.display = res.display;
  pos.bm = res.bestMove;
  const before = clampCp(parent.cp), after = clampCp(res.cp);
  pos.cp_loss = Math.max(0, pos.color === 'White' ? before - after : after - before);
  pos.in_book = !!parent.in_book && bookLookup(book, pos.fen) !== undefined;
  const notTop = !!parent.bm && parent.bm !== pos.uci;
  if (!pos.in_book && !notTop && parent.bm && parent.second === undefined) {
    parent.second = await secondBestEval(parent.fen, parent.bm, depth);
  }
  const { label, loss } = labelMove(parent, pos, {
    moverWhite: pos.color === 'White', uci: pos.uci, prevLoss: parent.ep_loss || 0,
    inBook: pos.in_book, recapture: !!(pos.captured && parent.captured && parent.to_sq === pos.to_sq),
  });
  pos.label = label;
  pos.ep_loss = loss;
  if (notTop) {
    pos.best_uci = parent.bm;
    pos.best_alt = uciToSan(parent.fen, parent.bm);
  }
  pos.pending = false;
  if (!DATA || !variation || !variation.moves.includes(pos)) return;  // left that line meanwhile
  renderVariation();
  if (current() === pos) update(); else saveView();
}

function renderVariation() {
  const box = $('varBox');
  if (!variation) { box.hidden = true; return; }
  box.hidden = false;
  let html = '<div class="var-head"><span>Your line</span>' +
    '<button class="btn small" id="btnExitVar" title="Back to the game (Esc)">Back to game</button></div><div class="var-moves">';
  variation.moves.forEach((p, i) => {
    if (p.color === 'White') html += `<span class="movenum">${p.move_number}.</span>`;
    else if (i === 0) html += `<span class="movenum">${p.move_number}...</span>`;
    const color = p.label && p.label !== 'Best' ? ` style="color:${CLASS_COLORS[p.label]}"` : '';
    const active = i + 1 === variation.at ? ' active' : '';
    html += `<span class="movesan${active}" data-var="${i + 1}"${color} title="${p.label ? labelName(p.label) : 'analysing…'}">${escapeHtml(p.san)}</span>`;
  });
  html += '</div>';
  box.innerHTML = html;
  $('btnExitVar').onclick = exitVariation;
  for (const el of box.querySelectorAll('[data-var]')) el.onclick = () => setVarAt(parseInt(el.dataset.var, 10));
}

// --- promotion picker ---
function showPromotion(from, to) {
  pendingPromo = { from, to, dragged: movingByDrag };
  const color = current().fen.split(' ')[1];
  const box = $('promo');
  box.innerHTML = ['q', 'r', 'b', 'n'].map((p) =>
    `<button data-p="${p}" title="${{ q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' }[p]}">` +
    `<img src="pieces/${pieceSet}/${color}${p.toUpperCase()}.svg" alt="${p}"></button>`).join('') +
    '<button class="cancel" data-p="" title="Cancel (Esc)" aria-label="Cancel">' + icon('x') + '</button>';
  for (const b of box.querySelectorAll('button')) {
    b.onclick = (e) => {
      e.stopPropagation();
      const p = b.dataset.p;
      const mv = pendingPromo;
      hidePromotion();
      if (p && mv) { movingByDrag = !!mv.dragged; playMove(mv.from, mv.to, p); movingByDrag = false; }
      else update();
    };
  }
  box.hidden = false;
}

function hidePromotion() {
  pendingPromo = null;
  const box = $('promo');
  if (box) box.hidden = true;
}

// --- click-to-move and drag-and-drop (mouse, pen and touch) ---
function pieceImageAt(sq) {
  const b = new Chess(current().fen).get(sq);
  return b ? `pieces/${pieceSet}/${b.color}${b.type.toUpperCase()}.svg` : null;
}

function setupMoving() {
  const holder = $('boardHolder');

  holder.addEventListener('pointerdown', (e) => {
    if (!DATA || e.button !== 0 || pendingPromo) return;
    if (drawings.arrows.length || drawings.marks.length) {   // left click clears drawings
      drawings = { arrows: [], marks: [] };
      renderDrawings();
    }
    const sq = squareAt(e.clientX, e.clientY);
    if (!sq) return;
    if (selected && selected !== sq && tryMove(selected, sq)) return;
    if (canMovePiece(sq)) {
      pieceDrag = { from: sq, ghost: null, wasSelected: selected === sq, x: e.clientX, y: e.clientY };
      selected = sq;
      try { holder.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
    } else {
      selected = null;
    }
    renderBoard(current());
  });

  holder.addEventListener('pointermove', (e) => {
    if (!pieceDrag) return;
    if (!pieceDrag.ghost) {
      if (Math.hypot(e.clientX - pieceDrag.x, e.clientY - pieceDrag.y) < 5) return;
      const ghost = document.createElement('img');
      ghost.className = 'drag-ghost';
      ghost.src = pieceImageAt(pieceDrag.from);
      const size = $('drawLayer').getBoundingClientRect().width / 8;
      ghost.style.width = ghost.style.height = size + 'px';
      document.body.appendChild(ghost);
      pieceDrag.ghost = ghost;
      renderBoard(current());   // fade the piece left behind
    }
    pieceDrag.ghost.style.left = e.clientX + 'px';
    pieceDrag.ghost.style.top = e.clientY + 'px';
  });

  const endDrag = (e) => {
    if (!pieceDrag) return;
    const drag = pieceDrag;
    pieceDrag = null;
    if (drag.ghost) {
      drag.ghost.remove();
      const target = e.type === 'pointerup' ? squareAt(e.clientX, e.clientY) : null;
      movingByDrag = true;
      const moved = target && target !== drag.from && tryMove(drag.from, target);
      movingByDrag = false;
      if (moved) return;
    } else if (drag.wasSelected) {
      selected = null;   // clicking the selected piece again puts it down
    }
    renderBoard(current());
  };
  holder.addEventListener('pointerup', endDrag);
  holder.addEventListener('pointercancel', endDrag);
}



function buildMoveList() {
  const el = $('moveList');
  el.innerHTML = '';
  let row = null;
  for (let i = 1; i < positions.length; i++) {
    const p = positions[i];
    if (p.color === 'White' || !row) {
      row = document.createElement('div');
      row.className = 'movepair';
      const num = document.createElement('span');
      num.className = 'movenum';
      num.textContent = p.move_number + '.';
      row.appendChild(num);
      el.appendChild(row);
    }
    const span = document.createElement('span');
    span.className = 'movesan';
    span.dataset.idx = i;
    span.textContent = p.san;
    if (p.label && p.label !== 'Best') span.style.color = CLASS_COLORS[p.label];
    span.title = p.label ? labelName(p.label) : '';
    span.onclick = () => goTo(i);
    // each move in its own cell, with the time it took next to it (when the PGN has clocks)
    const cell = document.createElement('span');
    cell.className = 'mcell';
    cell.appendChild(span);
    const spent = timeSpent(i);
    if (spent != null) {
      const t = document.createElement('span');
      t.className = 'mtime';
      t.textContent = fmtSpent(spent);
      t.title = 'Time spent on ' + p.san;
      cell.appendChild(t);
    }
    row.appendChild(cell);
  }
}

function buildSummary() {
  const el = $('summary');
  if (DATA.demo) { el.innerHTML = ''; return; }
  const site = DATA.siteInfo;
  const sides = ['White', 'Black'].filter((c) => DATA.summary[c]);
  let html = '<table class="summary-table"><thead><tr><th></th>' +
    sides.map((c) => `<th>${escapeHtml(c === 'White' ? DATA.white : DATA.black)}</th>`).join('') + '</tr></thead><tbody>';
  html += '<tr class="acc-row"><td>Accuracy</td>' + sides.map((c) =>
    `<td><span class="acc-box ${c === 'White' ? 'w' : 'b'}">${DATA.summary[c].accuracy}</span></td>`).join('') + '</tr>';
  if (site?.accuracy) {
    html += `<tr class="sub-row"><td>${escapeHtml(site.site)}</td>` + sides.map((c) =>
      `<td>${site.accuracy[c] != null ? Number(site.accuracy[c]).toFixed(1) : '–'}</td>`).join('') + '</tr>';
  }
  html += '<tr class="sub-row"><td>ACPL</td>' + sides.map((c) => `<td>${DATA.summary[c].acpl}</td>`).join('') + '</tr>';
  const played = sides.map((c) => gameRating(c === 'White' ? DATA.whiteElo : DATA.blackElo, DATA.summary[c]));
  if (played.some((r) => r != null)) {
    html += '<tr class="acc-row rating-row" title="How strongly each side played in this game, estimated from accuracy, ACPL and their rating">' +
      '<td>Game rating<small>estimate</small></td>' + sides.map((c, i) =>
      `<td><span class="acc-box ${c === 'White' ? 'w' : 'b'}">${played[i] ?? '–'}</span></td>`).join('') + '</tr>';
  }
  for (const label of LABEL_ORDER) {
    const color = CLASS_COLORS[label];
    html += `<tr><td><span class="sym" style="background:${color}">${LABEL_MARKS[label]}</span>${labelName(label)}</td>` +
      sides.map((c) => {
        const n = (DATA.summary[c].counts || {})[label] || 0;
        return `<td style="color:${n ? color : 'var(--muted)'}">${n}</td>`;
      }).join('') + '</tr>';
  }
  el.innerHTML = html + '</tbody></table>';
}

function buildHeader() {
  if (DATA.demo) {
    $('headerInfo').innerHTML = '<strong>Demo board</strong> <span class="vs">· move both sides, Stockfish labels every move</span>' +
      '<div class="demo-tools"><button class="btn small" id="btnDemoSetup">' + icon('pencil') + 'Set up position</button>' +
      '<button class="btn small" id="btnDemoReset">Start position</button>' +
      '<button class="btn small" id="btnDemoFen" title="Copy the position as FEN">Copy FEN</button>' +
      '<button class="btn small" id="btnDemoPgn" title="Copy the moves as PGN">Copy PGN</button></div>';
    $('btnDemoSetup').onclick = () => openSetupDialog(current().fen);
    $('btnDemoReset').onclick = () => openDemo();
    $('btnDemoFen').onclick = (e) => copyText(current().fen, e.currentTarget);
    $('btnDemoPgn').onclick = (e) => copyText(demoPgn(), e.currentTarget);
    return;
  }
  // PGNs without these headers use '?', '????.??.??' and '*' as placeholders: hide them
  const meta = [DATA.event, DATA.date, DATA.result]
    .filter((x) => x && !/^[?.*]+$/.test(x)).map(escapeHtml).join(' &middot; ');
  const elo = (c) => {
    const r = ratingOf(c, false);   // the rating going into the game
    return r.elo ? ' <span class="vs">(' + escapeHtml(r.elo) + ')</span>' : '';
  };
  $('headerInfo').innerHTML = '<strong>' + escapeHtml(DATA.white) + '</strong>' + elo('w') +
    ' <span class="vs">vs</span> <strong>' + escapeHtml(DATA.black) + '</strong>' + elo('b') + '<br><span class="vs">' + meta + '</span>' +
    (DATA.opening ? '<br><span class="vs opening">' + escapeHtml(DATA.opening) + '</span>' : '');
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

for (const t of document.querySelectorAll('.tab')) {
  t.onclick = () => !busy && t.dataset.src !== source && selectSource(t.dataset.src);
}
$('userForm').onsubmit = loadGames;
$('btnPgn').onclick = analysePastedPgn;

// Upload or drop a .pgn file: its text goes into the paste box. A file with several games
// (e.g. a Chess.com or Lichess download) gets a list to pick the game from.
function splitPgnGames(text) {
  return text.replace(/\r\n?/g, '\n').split(/\n(?=[ \t]*\[Event\s)/).map((g) => g.trim()).filter((g) => /\d\./.test(g));
}
function pgnLabel(g, i) {
  const h = (k) => (new RegExp('\\[' + k + '\\s+"([^"]*)"\\]').exec(g) || [])[1] || '?';
  return `${i + 1}. ${h('White')} vs ${h('Black')} · ${h('Result')} · ${h('Date')}`;
}
function loadPgnText(text, fileName) {
  const games = splitPgnGames(text);
  const pick = $('pgnPick');
  $('pgnFileName').textContent = fileName || '';
  if (!games.length) { setStatus('No game found in that file.', true); return; }
  setStatus('');
  $('pgnText').value = games[0];
  pick.hidden = games.length < 2;
  if (games.length > 1) {
    pick.innerHTML = games.map((g, i) => `<option value="${i}">${escapeHtml(pgnLabel(g, i))}</option>`).join('');
    pick.onchange = () => { $('pgnText').value = games[Number(pick.value)]; };
  }
}
function readPgnFile(file) {
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) { setStatus('That file is too big for a PGN.', true); return; }
  const r = new FileReader();
  r.onload = () => loadPgnText(String(r.result || ''), file.name);
  r.onerror = () => setStatus('Could not read that file.', true);
  r.readAsText(file);
}
$('pgnFile').onchange = (e) => { readPgnFile(e.target.files[0]); e.target.value = ''; };
{
  const drop = $('pgnDrop');
  const on = (e) => { e.preventDefault(); drop.classList.add('over'); };
  const off = () => drop.classList.remove('over');
  drop.addEventListener('dragenter', on);
  drop.addEventListener('dragover', on);
  drop.addEventListener('dragleave', (e) => { if (!drop.contains(e.relatedTarget)) off(); });
  drop.addEventListener('drop', (e) => {
    off();
    const file = e.dataTransfer?.files?.[0];
    if (file) { e.preventDefault(); readPgnFile(file); }   // dropped text is pasted as usual
  });
}
// typing or pasting by hand: the file name and game list no longer apply
$('pgnText').addEventListener('input', () => { $('pgnFileName').textContent = ''; $('pgnPick').hidden = true; });
$('btnNew').onclick = () => ($('statsView').hidden ? backToSetup() : closeStats());
$('btnFirst').onclick = navFirst;
$('btnPrev').onclick = () => navStep(-1);
$('btnNext').onclick = () => navStep(1);
$('btnLast').onclick = navLast;
setupDrawing();
setupMoving();

// Sound on/off (top bar)
function renderSoundButton() {
  $('btnSound').innerHTML = icon(soundsOn() ? 'volume-2' : 'volume-x');
  $('btnSound').title = soundsOn() ? 'Sounds on (click to mute)' : 'Sounds off (click to turn on)';
}
$('btnSound').onclick = () => { setSoundsOn(!soundsOn()); renderSoundButton(); if (soundsOn()) playSound('move'); };
renderSoundButton();

// Start page: the three cards choose what the panel below shows
for (const card of document.querySelectorAll('.hero-card')) {
  card.onclick = () => {
    if (busy) return;
    const mode = card.dataset.mode;
    if (card.classList.contains('active')) return;          // already showing
    const src = mode === 'games' ? (recall('lastSite') || 'chesscom') : mode === 'friend' ? 'play' : mode;
    if (mode === 'play' || mode === 'friend') {
      // both cards open the Play panel, with the opponent already chosen
      $('playMode').value = mode === 'friend' ? 'friend' : 'computer';
      $('playMode').dispatchEvent(new Event('change'));
    }
    selectSource(src);
    const focus = mode === 'pgn' ? 'pgnText' : mode === 'play' || mode === 'friend' ? 'btnPlayStart' : 'username';
    if (!isPhone()) $(focus).focus({ preventScroll: true });   // on a phone this would pop up the keyboard
    // on small screens the panel may be below the fold
    const r = $('setup').getBoundingClientRect();
    if (r.top > window.innerHeight * 0.6) $('setup').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
}
$('btnBestArrow').onclick = toggleArrows;
$('vmArrowBtn').onclick = (e) => { toggleArrows(); e.currentTarget.blur(); };
setBestArrow(recall('bestArrow') !== '0');
$('btnFlip').onclick = () => { FLIP = !FLIP; update(); };

// --- Demo board: move both sides freely, Stockfish shows its top moves ------------
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const DEMO_LINES = 3;

function demoRoot(fen) {
  const b = new Chess(fen);
  const parts = fen.split(' ');
  return {
    ply: 0, move_number: parseInt(parts[5], 10) || 1, color: parts[1] === 'w' ? 'Black' : 'White',
    san: '', fen: b.fen(), cp: 0, display: '…', label: null, pending: true, lines: null,
  };
}

function openDemo(fen = START_FEN) {
  const root = demoRoot(fen);
  const data = {
    demo: true, white: 'White', black: 'Black', result: '*', event: '', date: '', termination: '',
    positions: [root], summary: {}, siteInfo: {}, startFen: root.fen,
  };
  store('lastReview', JSON.stringify(data));
  showReview(data, false);
  analyseDemoPos(root);
}

function demoMove(parent, m) {
  // a new move from an earlier position replaces what came after it
  positions.splice(idx + 1);
  const pos = {
    ply: parent.ply + 1,
    move_number: parseInt(m.before.split(' ')[5], 10),
    color: m.color === 'w' ? 'White' : 'Black',
    san: m.san, fen: m.after, from_sq: m.from, to_sq: m.to,
    uci: m.from + m.to + (m.promotion || ''), captured: !!m.captured,
    cp: parent.cp, display: '…', label: null, pending: true, lines: null,
  };
  positions.push(pos);
  idx = positions.length - 1;
  announce(pos);
  buildMoveList();
  update();
  saveDemo();
  analyseDemoPos(pos);
}

async function analyseDemoPos(pos) {
  const depth = Math.min(18, parseInt($('depth').value, 10) || 16);
  let lines = [];
  try {
    const b = new Chess(pos.fen);
    if (!b.isGameOver()) lines = await queueLines(pos.fen, depth, DEMO_LINES);
    else {
      pos.display = b.isCheckmate() ? 'Checkmate' : 'Draw';
      pos.cp = b.isCheckmate() ? (b.turn() === 'w' ? -MATE_SCORE : MATE_SCORE) : 0;
    }
  } catch { /* engine stopped: leave it */ }
  if (lines.length) { pos.lines = lines; pos.cp = lines[0].cp; pos.display = lines[0].display; pos.bm = lines[0].uci; }
  const book = await loadOpenings();
  const n = bookLookup(book, pos.fen);
  const parent = positions[positions.indexOf(pos) - 1];
  if (!parent) pos.in_book = pos.fen === START_FEN || n !== undefined;   // a game review starts in book too
  else {
    // the same labels as in a game review, measured against the position before the move
    pos.in_book = !!parent.in_book && n !== undefined;
    const notTop = !!parent.bm && parent.bm !== pos.uci;
    if (!pos.in_book && !notTop && parent.bm && parent.second === undefined) {
      try { parent.second = await secondBestEval(parent.fen, parent.bm, Math.min(18, parseInt($('depth').value, 10) || 16)); } catch {}
    }
    const before = clampCp(parent.cp), after = clampCp(pos.cp);
    pos.cp_loss = Math.max(0, pos.color === 'White' ? before - after : after - before);
    const { label, loss } = labelMove(parent, pos, {
      moverWhite: pos.color === 'White', uci: pos.uci, prevLoss: parent.ep_loss || 0,
      inBook: pos.in_book, recapture: !!(pos.captured && parent.captured && parent.to_sq === pos.to_sq),
    });
    pos.label = label;
    pos.ep_loss = loss;
    pos.best_uci = notTop ? parent.bm : null;
    pos.best_alt = notTop ? uciToSan(parent.fen, parent.bm) : null;
  }
  if (n !== undefined && n >= 0) pos.opening = book.names[n].replace(/^[A-E]\d\d /, '');
  else if (pos.ply > 0) pos.opening = positions[positions.indexOf(pos) - 1]?.opening || '';
  pos.pending = false;
  if (!DATA?.demo || !positions.includes(pos)) return;
  saveDemo();
  buildMoveList(); highlightMove();          // the move list shows the label colours
  if (current() === pos) update();
}

function saveDemo() { if (DATA?.demo) store('lastReview', JSON.stringify(DATA)); }

function renderDemoCaption(cap, pos) {
  const b = new Chess(pos.fen);
  const head = pos.ply === 0 ? (pos.fen === START_FEN ? 'Starting position' : 'Your position')
    : (pos.color === 'White' ? pos.move_number + '.' : pos.move_number + '...') + ' ' + pos.san;
  let html = '<strong>' + escapeHtml(head) + '</strong>';
  if (pos.label) html += '<span class="badge" style="background:' + (CLASS_COLORS[pos.label] || '#888') + '">' + labelName(pos.label) + '</span>';
  if (pos.opening) html += ' <span class="demo-opening">' + escapeHtml(pos.opening) + '</span>';
  let line;
  if (b.isCheckmate()) line = 'Checkmate';
  else if (b.isGameOver()) line = 'Draw';
  else if (pos.pending) line = 'Analysing…';
  else if (pos.best_alt && pos.label !== 'Book' && pos.label !== 'Best') line = 'Best was ' + escapeHtml(pos.best_alt) + ' · Eval ' + escapeHtml(pos.display);
  else line = 'Eval ' + escapeHtml(pos.display || '');
  // video mode: how the eval moved on a marked move
  const i = positions.indexOf(pos);
  const before = i > 0 ? positions[i - 1].display : null;
  const marked = ['Mistake', 'Blunder', 'Miss', 'Inaccuracy', 'Brilliant', 'Great', 'Tricky'].includes(pos.label);
  const third = !pos.pending && marked && before ? 'Eval ' + escapeHtml(before) + ' to ' + escapeHtml(pos.display)
    : (b.turn() === 'w' ? 'White' : 'Black') + ' to move';
  html += '<div class="alt">' + line + '</div><div class="vm-eval">' + third + '</div>';
  cap.innerHTML = html;
}

function demoPgn() {
  const start = positions[0].fen;
  const head = start === START_FEN ? '' : `[SetUp "1"]\n[FEN "${start}"]\n\n`;
  let out = '';
  positions.slice(1).forEach((p, i) => {
    if (p.color === 'White') out += p.move_number + '. ';
    else if (i === 0) out += p.move_number + '... ';
    out += p.san + ' ';
  });
  return head + out.trim();
}

async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); } catch {
    const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select();
    try { document.execCommand('copy'); } catch {} t.remove();
  }
  const old = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = old; }, 1200);
}

// --- Position editor -------------------------------------------------------------
let setupBoard = null, setupPiece = 'wP', setupTurn = 'w';
function openSetupDialog(fen) {
  setupBoard = fenToBoard(fen);
  setupTurn = fen.split(' ')[1] || 'w';
  $('setupError').textContent = '';
  renderSetup();
  $('setupDialog').showModal();
}
function setupFen() {
  const rows = setupBoard.map((row) => {
    let out = '', empty = 0;
    for (const c of row) { if (!c) empty++; else { if (empty) out += empty; empty = 0; out += c; } }
    return out + (empty || '');
  }).join('/');
  // castling only where king and rook still stand on their home squares
  const at = (sq) => setupBoard[8 - Number(sq[1])][FILES.indexOf(sq[0])];
  let castle = '';
  if (at('e1') === 'K') { if (at('h1') === 'R') castle += 'K'; if (at('a1') === 'R') castle += 'Q'; }
  if (at('e8') === 'k') { if (at('h8') === 'r') castle += 'k'; if (at('a8') === 'r') castle += 'q'; }
  return `${rows} ${setupTurn} ${castle || '-'} - 0 1`;
}
function renderSetup() {
  const boardEl = $('setupBoardEl');
  let html = '';
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const c = setupBoard[r][f];
    const img = c ? `<img src="pieces/${pieceSet}/${c === c.toUpperCase() ? 'w' : 'b'}${c.toUpperCase()}.svg" alt="">` : '';
    html += `<div class="sq ${(r + f) % 2 ? 'dark' : 'light'}" data-r="${r}" data-f="${f}">${img}</div>`;
  }
  boardEl.innerHTML = html;
  for (const b of document.querySelectorAll('#setupPalette button')) b.classList.toggle('on', b.dataset.p === setupPiece);
  for (const b of document.querySelectorAll('#setupTurn button')) b.classList.toggle('on', b.dataset.turn === setupTurn);
  $('setupFenInput').value = setupFen();
}
{
  const pal = $('setupPalette');
  pal.innerHTML = ['w', 'b'].map((c) => ['K', 'Q', 'R', 'B', 'N', 'P'].map((p) =>
    `<button type="button" data-p="${c}${p}" title="${c === 'w' ? 'White' : 'Black'} ${{ K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight', P: 'pawn' }[p]}">` +
    `<img src="pieces/${pieceSet}/${c}${p}.svg" alt=""></button>`).join('')).join('') +
    '<button type="button" data-p="x" title="Eraser" class="eraser" aria-label="Eraser">' + icon('eraser') + '</button>';
  pal.onclick = (e) => { const b = e.target.closest('button'); if (b) { setupPiece = b.dataset.p; renderSetup(); } };
  const place = (e, erase) => {
    const sq = e.target.closest('.sq'); if (!sq) return;
    const r = +sq.dataset.r, f = +sq.dataset.f;
    const ch = setupPiece === 'x' ? null : (setupPiece[0] === 'w' ? setupPiece[1] : setupPiece[1].toLowerCase());
    // clicking the same piece again removes it; right-click always removes
    setupBoard[r][f] = erase || setupBoard[r][f] === ch ? null : ch;
    $('setupError').textContent = '';
    renderSetup();
  };
  $('setupBoardEl').onclick = (e) => place(e, false);
  $('setupBoardEl').oncontextmenu = (e) => { e.preventDefault(); place(e, true); };
  $('setupTurn').onclick = (e) => { const b = e.target.closest('button'); if (b) { setupTurn = b.dataset.turn; renderSetup(); } };
  $('btnSetupStart').onclick = () => { setupBoard = fenToBoard(START_FEN); setupTurn = 'w'; renderSetup(); };
  $('btnSetupClear').onclick = () => { setupBoard = fenToBoard('8/8/8/8/8/8/8/8 w - - 0 1'); renderSetup(); };
  // a pasted FEN is read straight away: pieces and whose turn it is
  function applySetupFen() {
    const fen = $('setupFenInput').value.trim();
    if (!fen) return false;
    try {
      new Chess(fen.split(' ').length >= 2 ? fen : fen + ' w - - 0 1');
      setupBoard = fenToBoard(fen.split(' ').length >= 2 ? fen : fen + ' w - - 0 1');
      setupTurn = fen.split(' ')[1] === 'b' ? 'b' : 'w';
      $('setupError').textContent = '';
      renderSetup();
      return true;
    } catch (err) { $('setupError').textContent = 'That FEN is not valid: ' + err.message; return false; }
  }
  $('setupFenInput').onchange = applySetupFen;
  $('setupFenInput').addEventListener('paste', () => setTimeout(applySetupFen, 0));
  $('btnSetupCancel').onclick = () => $('setupDialog').close();
  $('btnSetupUse').onclick = () => {
    // a FEN pasted a moment ago counts even if the field hasn't lost focus yet
    if ($('setupFenInput').value.trim() !== setupFen() && !applySetupFen()) return;
    const fen = setupFen();
    const placement = fen.split(' ')[0];   // only the pieces: the castling part "KQkq" has K's too
    const kings = (placement.match(/K/g) || []).length === 1 && (placement.match(/k/g) || []).length === 1;
    if (!kings) { $('setupError').textContent = 'Each side needs exactly one king.'; return; }
    if (/^[^/]*[Pp]|[Pp][^/]*$/.test(fen.split(' ')[0])) { $('setupError').textContent = 'Pawns can\'t stand on the first or last row.'; return; }
    let b;
    try { b = new Chess(fen); } catch (err) { $('setupError').textContent = 'Not a legal position: ' + err.message; return; }
    const other = new Chess(fen.replace(/ [wb] /, setupTurn === 'w' ? ' b ' : ' w '));
    if (other.inCheck()) { $('setupError').textContent = `The side not to move is in check: switch whose turn it is.`; return; }
    $('setupDialog').close();
    openDemo(b.fen());
  };
}

// --- Video mode: a clean 16:9 frame for recording ---------------------------------
var vmTipTimer = null;   // var: the review can open (on refresh) before this line runs
function setVideoMode(on) {
  document.body.classList.toggle('video-mode', on);
  $('btnVideo').classList.toggle('on', on);
  window.updateViewMode();
  store('videoMode', on ? '1' : '');
  const tip = $('vmTip');
  clearTimeout(vmTipTimer);
  tip.hidden = !on;
  tip.classList.remove('fade');
  // the hint fades away by itself, so it isn't in the recording
  if (on) vmTipTimer = setTimeout(() => { tip.classList.add('fade'); vmTipTimer = setTimeout(() => { tip.hidden = true; }, 450); }, 3500);
  highlightMove();
}
$('btnVideo').onclick = () => setVideoMode(!document.body.classList.contains('video-mode'));

document.addEventListener('keydown', (e) => {
  if (!DATA || $('viewer').hidden || e.target.matches('input, textarea, select')) return;
  if (e.key === 'v' || e.key === 'V') { setVideoMode(!document.body.classList.contains('video-mode')); return; }
  if (e.key === 'Escape' && document.body.classList.contains('video-mode') && !pendingPromo && !selected && !variation) {
    setVideoMode(false); return;
  }
  if (e.key === 'ArrowLeft') { navStep(-1); e.preventDefault(); }
  if (e.key === 'ArrowRight') { navStep(1); e.preventDefault(); }
  if (e.key === 'Home') { navFirst(); e.preventDefault(); }
  if (e.key === 'End') { navLast(); e.preventDefault(); }
  if (e.key === 'Escape') {
    if (pendingPromo) { hidePromotion(); update(); }
    else if (selected) { selected = null; renderBoard(current()); }
    else exitVariation();
  }
  if (e.key === 'f' || e.key === 'F') { FLIP = !FLIP; update(); }
  if (e.key === 'b' || e.key === 'B') toggleArrows();
});

// Play mode (practice games against Stockfish or a friend)
$('playMode').addEventListener('change', highlightCard);
const play = setupPlay({
  Chess, $, store, recall, escapeHtml,
  createEngine: () => new Engine(ENGINE_PATH),
  playSound, soundForSan,
  openDemo: () => openDemo(),
  pieceSet: () => pieceSet,
  isPhone, centreInStrip,
  onShow() {
    $('setup').hidden = true;
    $('hero').hidden = true;
    $('viewer').hidden = true;
    $('play').hidden = false;
    $('btnNew').hidden = false;
    $('btnNew').innerHTML = icon('arrow-left') + 'Back';
    window.scrollTo(0, 0);
  },
  onAnalyse(pgn, flip) {
    setFullScreen(false);
    $('play').hidden = true;
    $('setup').hidden = false;
    $('hero').hidden = false;
    $('btnNew').hidden = true;
    startAnalysis(pgn, flip);
  },
});

// Full screen on phones: only the board, the players and their clocks (see index.html's styles).
// Safari on iPhones can't hide its own bars for a web page, so there the page fills what is left,
// and a tip says how to get rid of the bars: open the site from the Home Screen.
const fullTipNeeded = () => /iPhone|iPod/.test(navigator.userAgent) && !document.documentElement.requestFullscreen &&
  !navigator.standalone && recall('fullTipSeen') !== '1';

function setFullScreen(on) {
  const root = document.documentElement;
  if (root.classList.contains('full') === on) return;
  root.classList.toggle('full', on);
  if (on) {
    play.toLive();   // the buttons to step through a game being played are hidden
    $('fullTip').hidden = !fullTipNeeded();
    root.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});   // refused: the page still fills the window
  } else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  window.dispatchEvent(new Event('viewmode'));
}
$('btnFull').onclick = () => setFullScreen(true);
$('btnFullExit').onclick = () => setFullScreen(false);
$('btnFullPrev').onclick = () => navStep(-1);
$('btnFullNext').onclick = () => navStep(1);
$('btnFullTip').onclick = () => { store('fullTipSeen', '1'); $('fullTip').hidden = true; };
// left with the phone's own back button or gesture
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) setFullScreen(false); });

selectSource(recall('activeView') === 'play' ? 'play' : (recall('lastSite') || 'chesscom'));

// Keep room for the tallest Play settings (computer has more rows than friend),
// so switching between "Practise vs computer" and "Play a friend" doesn't move anything
function reservePlayHeight() {
  const sel = $('playMode');
  const where = $('playWhere');
  const prev = sel.value, prevWhere = where.value;
  let tallest = 0;
  // measure every variant of the play settings (computer, friend online, friend on this device)
  for (const [v, w] of [['computer', prevWhere], ['friend', 'online'], ['friend', 'local']]) {
    sel.value = v;
    where.value = w;
    sel.dispatchEvent(new Event('change'));
    tallest = Math.max(tallest, $('srcPlay').getBoundingClientRect().height);
  }
  sel.value = prev;
  where.value = prevWhere;
  sel.dispatchEvent(new Event('change'));
  $('modes').style.minHeight = Math.ceil(tallest) + 'px';
}
reservePlayHeight();
// turning the phone or resizing into the other view
window.addEventListener('viewmode', () => {
  if (DATA && !$('viewer').hidden) highlightMove();
  else if (!$('play').hidden) play.rerender();
});
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (isPhone()) return; $('modes').style.minHeight = ''; reservePlayHeight(); }, 150);
});
// Someone opening a friend's game link for the first time: ask their name, then join
function askNameThenJoin(room) {
  const dlg = $('joinDialog');
  const input = $('joinName');
  input.value = recall('playName') || recall('user-chesscom') || recall('user-lichess') || '';
  let joined = false;
  const join = () => {
    if (joined) return;
    joined = true;
    const name = input.value.trim().slice(0, 24);
    if (name) {
      store('playName', name);
      $('playName').value = name;
    }
    if (dlg.open) dlg.close();
    play.joinOnline(room);
  };
  $('joinForm').onsubmit = (e) => { e.preventDefault(); join(); };
  dlg.addEventListener('close', join, { once: true });   // Esc also joins, just without a new name
  if (typeof dlg.showModal === 'function') {
    dlg.showModal();
    input.focus();
    input.select();
  } else join();   // very old browser: no pop-up, join straight away
}

const lastView = recall('activeView');
// a link to an online game (danushchess.de/?game=...) opens that game straight away
const linkedGame = new URLSearchParams(location.search).get('game');
if (linkedGame && /^[a-z0-9]{8}$/.test(linkedGame)) {
  $('playMode').value = 'friend';
  $('playMode').dispatchEvent(new Event('change'));
  selectSource('play');
  if (hasSeat(linkedGame)) play.joinOnline(linkedGame);   // your own game, or coming back: straight in
  else askNameThenJoin(linkedGame);
} else if (lastView === 'play') play.resume();
else if (lastView !== 'setup') restoreLastReview();

// Start page: what each mark means, and the example game beside the form
$('marks').innerHTML = '<h3>What every move gets marked as</h3><ul>' + LABEL_ORDER.map((l) =>
  `<li><span class="mark" style="background:${CLASS_COLORS[l]}">${LABEL_MARKS[l]}</span>${labelName(l)}</li>`).join('') + '</ul>';
setupShowcase({
  Chess, $, pieceSet, labelName, colors: CLASS_COLORS, still: reduceMotion(),
  onReview: (pgn) => { if (!busy) startAnalysis(pgn, false); },
});
setupLabelChart({
  $, limits: EP_LIMITS, colors: CLASS_COLORS, marks: LABEL_MARKS, labelName,
  rules: { brilliantMax: BRILLIANT_MAX, trickyMax: TRICKY_MAX, wonAnyway: WON_ANYWAY, greatGap: GREAT_GAP, missSetup: MISS_SETUP, missEdge: MISS_EDGE },
  pawnsFor: (loss) => Math.log((0.5 + loss) / (0.5 - loss)) / 0.368208,   // winPercent() turned around
});
window.__appStarted = true;
