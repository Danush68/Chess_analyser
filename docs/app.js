// Chess Analyser — browser version.
// Everything runs on the visitor's device: games are fetched from the public
// Chess.com / Lichess APIs and analysed with Stockfish.js in a Web Worker.

import { Chess } from './vendor/chess.js';
import { setupPlay } from './play.js';

const ENGINE_PATH = 'engine/stockfish-19-lite-single.js';
const GAME_LIST_LIMIT = 20;

// ---------------------------------------------------------------------------
// Move classification and accuracy (same rules as report.py)
// ---------------------------------------------------------------------------

// Move labels, in the order they're listed in the summary
const LABEL_ORDER = ['Great', 'Book', 'Best', 'Excellent', 'Good', 'Inaccuracy', 'Mistake', 'Miss', 'Blunder'];
const CLASS_COLORS = {
  Great: '#5c8bb0', Book: '#a3825f', Best: '#6f9a3d', Excellent: '#4f9a94', Good: '#6ba5c9',
  Inaccuracy: '#e0c04a', Mistake: '#e0912f', Miss: '#e0607a', Blunder: '#d64545',
};
const MATE_SCORE = 100000;
const EVAL_CAP = 1000; // evals capped at +/-10 pawns; mates would wreck averages

// Expected-points cut-offs, as published by Chess.com: how much of a point
// (1 = sure win, 0.5 = even, 0 = sure loss) a move gives away.
const EP_LIMITS = [[0.02, 'Excellent'], [0.05, 'Good'], [0.10, 'Inaccuracy'], [0.20, 'Mistake'], [Infinity, 'Blunder']];
const GREAT_GAP = 0.15;   // "only move": the 2nd-best move would lose at least this much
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
    if (parent.second != null && !info.recapture && after >= 0.3 &&
        before - expectedPoints(parent.second, info.moverWhite) >= GREAT_GAP) label = 'Great';
  } else {
    label = EP_LIMITS.find(([limit]) => loss <= limit)[1];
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
    // two lines per position: the 2nd-best line tells us when a move was the only good one
    await this.waitFor((l) => l === 'readyok', ['setoption name MultiPV value 2', 'ucinewgame', 'isready']);
  }

  // Returns { bestMove (uci or null), cp, display, second } — evals from White's view;
  // `second` is the 2nd-best line's eval (null if there's only one legal move)
  async analyse(fen, depth) {
    const lastByLine = {};
    const onInfo = (line) => {
      if (!line.startsWith('info') || !/ score /.test(line) || / (upper|lower)bound/.test(line)) return;
      const n = / multipv (\d+)/.exec(line);
      lastByLine[n ? n[1] : '1'] = line;
    };
    this.listeners.push(onInfo);
    const done = await this.waitFor((l) => l.startsWith('bestmove'),
      ['position fen ' + fen, 'go depth ' + depth]);
    this.listeners = this.listeners.filter((x) => x !== onInfo);

    const bm = /^bestmove (\S+)/.exec(done);
    const bestMove = bm && bm[1] !== '(none)' ? bm[1] : null;
    const sign = fen.split(' ')[1] === 'w' ? 1 : -1; // engine scores are side-to-move
    const main = parseScore(lastByLine['1'], sign) || { cp: 0, display: '0.00' };
    const second = parseScore(lastByLine['2'], sign);
    return { bestMove, cp: main.cp, display: main.display, second: second ? second.cp : null };
  }

  stop() { this.worker.terminate(); }
}

let engine = null;
let engineChain = Promise.resolve();

// Runs engine jobs one at a time (game analysis, then any moves you try)
function queueEval(fen, depth) {
  const job = engineChain.then(async () => (await getEngine()).analyse(fen, depth));
  engineChain = job.catch(() => {});
  return job;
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
    cp_loss: 0, ep_loss: 0, label: null, best_alt: null, bm: prev.bestMove, second: prev.second,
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
      second: curr.second,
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
    throw new Error('Network error — check your connection and try again.');
  }
  if (resp.status === 404) throw new Error('User not found. Check the username.');
  if (!resp.ok) throw new Error('The server returned an error (' + resp.status + ').');
  return resp.json();
}

async function fetchChessComStats(u) {
  try {
    const s = await getJson(`https://api.chess.com/pub/player/${u}/stats`);
    const pick = (key, name) => s[key]?.last?.rating ? { name, rating: s[key].last.rating, best: s[key].best?.rating } : null;
    return [pick('chess_rapid', 'Rapid'), pick('chess_blitz', 'Blitz'), pick('chess_bullet', 'Bullet'),
            pick('chess_daily', 'Daily')].filter(Boolean);
  } catch { return []; } // ratings are a bonus: never fail the game list over them
}

async function fetchChessCom(username) {
  const u = encodeURIComponent(username.toLowerCase());
  const statsPromise = fetchChessComStats(u);
  const { archives = [] } = await getJson(`https://api.chess.com/pub/player/${u}/games/archives`);
  const games = [];
  for (const url of archives.slice().reverse()) {
    const data = await getJson(url);
    const month = (data.games || [])
      .filter((g) => g.pgn && (g.rules || 'chess') === 'chess')
      .sort((a, b) => (b.end_time || 0) - (a.end_time || 0));
    for (const g of month) {
      const isWhite = (g.white?.username || '').toLowerCase() === username.toLowerCase();
      const me = isWhite ? g.white : g.black;
      const opp = isWhite ? g.black : g.white;
      games.push({
        pgn: g.pgn,
        color: isWhite ? 'White' : 'Black',
        opponent: opp?.username || '?',
        result: CHESSCOM_RESULTS[me?.result] || me?.result || '?',
        date: g.end_time ? new Date(g.end_time * 1000).toISOString().slice(0, 10) : '?',
        timeClass: g.time_class || '',
        myRating: me?.rating || '',
        oppRating: opp?.rating || '',
        // Chess.com's own accuracy, only present if the game was reviewed there
        siteAccuracy: g.accuracies ? { White: g.accuracies.white, Black: g.accuracies.black } : null,
      });
    }
    if (games.length >= GAME_LIST_LIMIT) break;
  }
  return { games: games.slice(0, GAME_LIST_LIMIT), ratings: await statsPromise, site: 'Chess.com' };
}

async function fetchLichessStats(u) {
  try {
    const p = (await getJson(`https://lichess.org/api/user/${u}`)).perfs || {};
    return [['rapid', 'Rapid'], ['blitz', 'Blitz'], ['bullet', 'Bullet'], ['classical', 'Classical'],
            ['correspondence', 'Correspondence']]
      .filter(([k]) => p[k]?.games > 0)
      .map(([k, name]) => ({ name, rating: p[k].rating + (p[k].prov ? '?' : '') }));
  } catch { return []; }
}

async function fetchLichess(username) {
  const u = encodeURIComponent(username);
  const statsPromise = fetchLichessStats(u);
  let resp;
  try {
    resp = await fetch(`https://lichess.org/api/games/user/${u}?max=${GAME_LIST_LIMIT}&pgnInJson=true&clocks=false&evals=false`,
      { headers: { Accept: 'application/x-ndjson' } });
  } catch {
    throw new Error('Network error — check your connection and try again.');
  }
  if (resp.status === 404) throw new Error('User not found. Check the username.');
  if (resp.status === 429) throw new Error('Lichess is rate-limiting requests. Wait a minute and try again.');
  if (!resp.ok) throw new Error('Lichess returned an error (' + resp.status + ').');
  const lines = (await resp.text()).split('\n').filter((l) => l.trim());
  const name = (p) => p?.user?.name || (p?.aiLevel ? 'Stockfish level ' + p.aiLevel : '?');

  const games = lines.map((l) => JSON.parse(l))
    .filter((g) => g.variant === 'standard' && g.pgn && !['aborted', 'noStart'].includes(g.status))
    .map((g) => {
      const isWhite = name(g.players.white).toLowerCase() === username.toLowerCase();
      const myColor = isWhite ? 'white' : 'black';
      return {
        pgn: g.pgn,
        color: isWhite ? 'White' : 'Black',
        opponent: name(isWhite ? g.players.black : g.players.white),
        result: !g.winner ? 'Draw' : (g.winner === myColor ? 'Won' : 'Lost'),
        date: new Date(g.createdAt).toISOString().slice(0, 10),
        timeClass: g.speed || '',
        myRating: (isWhite ? g.players.white : g.players.black).rating || '',
        oppRating: (isWhite ? g.players.black : g.players.white).rating || '',
        siteAccuracy: null,
      };
    });
  return { games, ratings: await statsPromise, site: 'Lichess' };
}

// ---------------------------------------------------------------------------
// Page: picking a game
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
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
  for (const el of document.querySelectorAll('#setup button, #setup input, #setup select, #setup textarea')) {
    el.disabled = on;
  }
}

function selectSource(src) {
  source = src;
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.src === src);
  $('srcUser').hidden = src === 'pgn' || src === 'play';
  $('srcPgn').hidden = src !== 'pgn';
  $('srcPlay').hidden = src !== 'play';
  $('analysisOptions').hidden = src === 'play';
  if (src === 'play' && play) play.refreshResume();
  $('games').innerHTML = '';
  $('ratings').hidden = true;
  if (src !== 'play') $('username').value = recall('user-' + src);
  setStatus('');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function showRatings(username, ratings) {
  const el = $('ratings');
  if (!ratings.length) { el.hidden = true; return; }
  el.innerHTML = `<span class="who">${escapeHtml(username)}</span>` + ratings.map((r) =>
    `<span class="rating" title="${r.best ? 'Best: ' + escapeHtml(r.best) : ''}">` +
    `<span class="muted">${escapeHtml(r.name)}</span> <strong>${escapeHtml(r.rating)}</strong></span>`).join('');
  el.hidden = false;
}

async function loadGames(e) {
  e.preventDefault();
  if (busy) return;
  const username = $('username').value.trim();
  if (!username) { setStatus('Enter a username first.', true); return; }
  store('user-' + source, username);
  $('games').innerHTML = '';
  $('ratings').hidden = true;
  setStatus('Fetching recent games…');
  setBusy(true);
  try {
    const { games, ratings, site } = source === 'chesscom' ? await fetchChessCom(username) : await fetchLichess(username);
    showRatings(username, ratings);
    if (!games.length) { setStatus('No games found for that user.', true); return; }
    setStatus('Pick a game to analyse:');
    for (const g of games) {
      const btn = document.createElement('button');
      btn.className = 'game-row';
      const opp = escapeHtml(g.opponent) + (g.oppRating ? ` <span class="muted">(${escapeHtml(g.oppRating)})</span>` : '');
      btn.innerHTML =
        `<span class="muted">${escapeHtml(g.date)}</span>` +
        `<span><span class="dot ${g.color === 'White' ? 'w' : 'b'}"></span>vs ${opp}</span>` +
        `<span class="muted" title="Your rating in this game">${g.myRating ? 'You ' + escapeHtml(g.myRating) : ''}</span>` +
        `<span class="res-${escapeHtml(g.result)}">${escapeHtml(g.result)}</span>` +
        `<span class="muted tc">${escapeHtml(g.timeClass)}</span>`;
      btn.onclick = () => startAnalysis(g.pgn, g.color === 'Black',
        g.siteAccuracy ? { site, accuracy: g.siteAccuracy } : null);
      $('games').appendChild(btn);
    }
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

async function startAnalysis(pgn, flip, siteInfo = null) {
  if (busy) return;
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
    data.siteInfo = siteInfo;
    showReview(data, flip);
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
const PIECE_SETS = ['maestro', 'staunty', 'cardinal', 'california', 'cburnett'];
let pieceSet = 'maestro';
const LABEL_SYMBOLS = {
  Great: '!', Book: '≡', Best: '★', Excellent: '✓', Good: '✓',
  Inaccuracy: '?!', Mistake: '?', Miss: '✕', Blunder: '??',
};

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
  $('play').hidden = true;
  $('viewer').hidden = false;
  $('btnNew').hidden = false;
  $('btnNew').innerHTML = '&#8592; Analyse another game';
  store('activeView', 'review');
  buildHeader();
  buildMoveList();
  buildSummary();
  renderVariation();
  update();
  window.scrollTo(0, 0);
}

function backToSetup() {
  $('viewer').hidden = true;
  $('play').hidden = true;
  if (play) play.stopThinking();
  $('setup').hidden = false;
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

const END_SYMBOLS = { checkmate: '#', resignation: '⚑', abandonment: '⚑', time: '◔' };

function resultBadge(end, kingColor) {
  const b = document.createElement('span');
  if (end.winner === null) {
    b.className = 'result-badge draw';
    b.textContent = '½';
    b.title = end.text;
  } else if (end.winner === kingColor) {
    b.className = 'result-badge win';
    b.textContent = '♚';
    b.title = 'Winner';
  } else {
    b.className = 'result-badge loss';
    b.textContent = END_SYMBOLS[end.how] || '⚑';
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
        badge.textContent = LABEL_SYMBOLS[pos.label] || '';
        badge.title = pos.label;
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
  if (pos.ply === 0) {
    cap.innerHTML = '<strong>Starting position</strong><div class="alt"></div>';
    return;
  }
  const dot = pos.color === 'White' ? pos.move_number + '.' : pos.move_number + '...';
  let html = '<strong>' + dot + ' ' + escapeHtml(pos.san) + '</strong>';
  if (pos.label) {
    html += '<span class="badge" style="background:' + (CLASS_COLORS[pos.label] || '#888') + '">' + pos.label + '</span>';
  }
  // Always add the second line (empty when not needed) so the box keeps its height
  const end = gameEnd(pos);
  const alt = pos.pending ? 'Analysing…'
    : end ? `<span class="end-text ${end.winner ? 'decisive' : ''}">${escapeHtml(DATA.result)} · ${escapeHtml(end.text)}</span>`
    : pos.best_alt && pos.label !== 'Book' ? 'Best was ' + escapeHtml(pos.best_alt) : '';
  html += '<div class="alt">' + alt + '</div>';
  cap.innerHTML = html;
}

function highlightMove() {
  const prev = document.querySelector('.movesan.active');
  if (prev) prev.classList.remove('active');
  const el = document.querySelector('.movesan[data-idx="' + idx + '"]');
  if (el) {
    el.classList.add('active');
    // scroll only the move list, never the whole page
    const list = $('moveList');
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
  if (showBestArrow && pos && pos.best_uci && pos.label !== 'Book') {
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
  showBestArrow = on;
  store('bestArrow', on ? '1' : '0');
  $('btnBestArrow').classList.toggle('on', on);
  if (DATA) renderDrawings();
}

function update() {
  const pos = current();
  renderBoard(pos);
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
  if (next !== idx || variation) resetBoardExtras();
  if (variation) { variation = null; renderVariation(); }
  idx = next;
  update();
}

function setVarAt(at) {
  at = Math.max(0, Math.min(variation.moves.length, at));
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
  pos.second = res.second;
  const before = clampCp(parent.cp), after = clampCp(res.cp);
  pos.cp_loss = Math.max(0, pos.color === 'White' ? before - after : after - before);
  pos.in_book = !!parent.in_book && bookLookup(book, pos.fen) !== undefined;
  const notTop = !!parent.bm && parent.bm !== pos.uci;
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
    html += `<span class="movesan${active}" data-var="${i + 1}"${color} title="${p.label || 'analysing…'}">${escapeHtml(p.san)}</span>`;
  });
  html += '</div>';
  box.innerHTML = html;
  $('btnExitVar').onclick = exitVariation;
  for (const el of box.querySelectorAll('[data-var]')) el.onclick = () => setVarAt(parseInt(el.dataset.var, 10));
}

// --- promotion picker ---
function showPromotion(from, to) {
  pendingPromo = { from, to };
  const color = current().fen.split(' ')[1];
  const box = $('promo');
  box.innerHTML = ['q', 'r', 'b', 'n'].map((p) =>
    `<button data-p="${p}" title="${{ q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' }[p]}">` +
    `<img src="pieces/${pieceSet}/${color}${p.toUpperCase()}.svg" alt="${p}"></button>`).join('') +
    '<button class="cancel" data-p="" title="Cancel (Esc)">✕</button>';
  for (const b of box.querySelectorAll('button')) {
    b.onclick = (e) => {
      e.stopPropagation();
      const p = b.dataset.p;
      const mv = pendingPromo;
      hidePromotion();
      if (p && mv) playMove(mv.from, mv.to, p);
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
      if (target && target !== drag.from && tryMove(drag.from, target)) return;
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
    span.title = p.label || '';
    span.onclick = () => goTo(i);
    row.appendChild(span);
  }
}

function buildSummary() {
  const el = $('summary');
  const site = DATA.siteInfo;
  const sides = ['White', 'Black'].filter((c) => DATA.summary[c]);
  let html = '<table class="summary-table"><thead><tr><th></th>' +
    sides.map((c) => `<th>${escapeHtml(c === 'White' ? DATA.white : DATA.black)}</th>`).join('') + '</tr></thead><tbody>';
  html += '<tr class="acc-row"><td>Accuracy</td>' + sides.map((c) =>
    `<td><span class="acc-box ${c === 'White' ? 'w' : 'b'}">${DATA.summary[c].accuracy}</span></td>`).join('') + '</tr>';
  if (site) {
    html += `<tr class="sub-row"><td>${escapeHtml(site.site)}</td>` + sides.map((c) =>
      `<td>${site.accuracy[c] != null ? Number(site.accuracy[c]).toFixed(1) : '–'}</td>`).join('') + '</tr>';
  }
  html += '<tr class="sub-row"><td>ACPL</td>' + sides.map((c) => `<td>${DATA.summary[c].acpl}</td>`).join('') + '</tr>';
  for (const label of LABEL_ORDER) {
    const color = CLASS_COLORS[label];
    html += `<tr><td><span class="sym" style="background:${color}">${LABEL_SYMBOLS[label]}</span>${label}</td>` +
      sides.map((c) => {
        const n = (DATA.summary[c].counts || {})[label] || 0;
        return `<td style="color:${n ? color : 'var(--muted)'}">${n}</td>`;
      }).join('') + '</tr>';
  }
  el.innerHTML = html + '</tbody></table>';
}

function buildHeader() {
  // PGNs without these headers use '?', '????.??.??' and '*' as placeholders: hide them
  const meta = [DATA.event, DATA.date, DATA.result]
    .filter((x) => x && !/^[?.*]+$/.test(x)).map(escapeHtml).join(' &middot; ');
  const elo = (e) => (e ? ' <span class="vs">(' + escapeHtml(e) + ')</span>' : '');
  $('headerInfo').innerHTML = '<strong>' + escapeHtml(DATA.white) + '</strong>' + elo(DATA.whiteElo) +
    ' <span class="vs">vs</span> <strong>' + escapeHtml(DATA.black) + '</strong>' + elo(DATA.blackElo) + '<br><span class="vs">' + meta + '</span>' +
    (DATA.opening ? '<br><span class="vs opening">' + escapeHtml(DATA.opening) + '</span>' : '');
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

for (const t of document.querySelectorAll('.tab')) t.onclick = () => !busy && selectSource(t.dataset.src);
$('userForm').onsubmit = loadGames;
$('btnPgn').onclick = analysePastedPgn;
$('btnNew').onclick = backToSetup;
$('btnFirst').onclick = navFirst;
$('btnPrev').onclick = () => navStep(-1);
$('btnNext').onclick = () => navStep(1);
$('btnLast').onclick = navLast;
$('pieceSet').onchange = () => {
  pieceSet = $('pieceSet').value;
  store('pieceSet', pieceSet);
  if (DATA) update();
  if (play) play.rerender();
};
{
  const saved = recall('pieceSet');
  if (PIECE_SETS.includes(saved)) pieceSet = saved;
  $('pieceSet').value = pieceSet;
}
setupDrawing();
setupMoving();
$('btnBestArrow').onclick = () => setBestArrow(!showBestArrow);
setBestArrow(recall('bestArrow') !== '0');
$('btnFlip').onclick = () => { FLIP = !FLIP; update(); };

document.addEventListener('keydown', (e) => {
  if (!DATA || $('viewer').hidden || e.target.matches('input, textarea, select')) return;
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
  if (e.key === 'b' || e.key === 'B') setBestArrow(!showBestArrow);
});

// Play mode (practice games against Stockfish or a friend)
const play = setupPlay({
  Chess, $, store, recall, escapeHtml,
  createEngine: () => new Engine(ENGINE_PATH),
  pieceSet: () => pieceSet,
  onShow() {
    $('setup').hidden = true;
    $('viewer').hidden = true;
    $('play').hidden = false;
    $('btnNew').hidden = false;
    $('btnNew').innerHTML = '&#8592; Back';
    window.scrollTo(0, 0);
  },
  onAnalyse(pgn, flip) {
    $('play').hidden = true;
    $('setup').hidden = false;
    $('btnNew').hidden = true;
    startAnalysis(pgn, flip);
  },
});

selectSource(recall('activeView') === 'play' ? 'play' : 'chesscom');
const lastView = recall('activeView');
if (lastView === 'play') play.resume();
else if (lastView !== 'setup') restoreLastReview();
window.__appStarted = true;
