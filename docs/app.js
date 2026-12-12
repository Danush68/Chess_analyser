// Chess Analyser — browser version.
// Everything runs on the visitor's device: games are fetched from the public
// Chess.com / Lichess APIs and analysed with Stockfish.js in a Web Worker.

import { Chess } from './vendor/chess.js';

const ENGINE_PATH = 'engine/stockfish-19-lite-single.js';
const GAME_LIST_LIMIT = 20;

// ---------------------------------------------------------------------------
// Move classification and accuracy (same rules as report.py)
// ---------------------------------------------------------------------------

const CLASSIFICATIONS = [
  [10, 'Best', '#6f9a3d'],
  [25, 'Excellent', '#4f9a94'],
  [50, 'Good', '#6ba5c9'],
  [100, 'Inaccuracy', '#e0c04a'],
  [200, 'Mistake', '#e0912f'],
  [Infinity, 'Blunder', '#d64545'],
];
const CLASS_COLORS = Object.fromEntries(CLASSIFICATIONS.map(([, l, c]) => [l, c]));
const MATE_SCORE = 100000;
const EVAL_CAP = 1000; // evals capped at +/-10 pawns; mates would wreck averages

function classify(cpLoss) {
  for (const [t, label] of CLASSIFICATIONS) if (cpLoss <= t) return label;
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
    const counts = {};
    for (const p of moves) counts[p.label] = (counts[p.label] || 0) + 1;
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

  // Returns { bestMove (uci or null), cp (White's view), display }
  async analyse(fen, depth) {
    let last = null;
    const onInfo = (line) => {
      if (line.startsWith('info') && / score /.test(line) &&
          !/ multipv [2-9]/.test(line) && !/ (upper|lower)bound/.test(line)) last = line;
    };
    this.listeners.push(onInfo);
    const done = await this.waitFor((l) => l.startsWith('bestmove'),
      ['position fen ' + fen, 'go depth ' + depth]);
    this.listeners = this.listeners.filter((x) => x !== onInfo);

    const bm = /^bestmove (\S+)/.exec(done);
    const bestMove = bm && bm[1] !== '(none)' ? bm[1] : null;
    const sign = fen.split(' ')[1] === 'w' ? 1 : -1; // engine scores are side-to-move
    const sc = last && / score (cp|mate) (-?\d+)/.exec(last);

    if (!sc) return { bestMove, cp: 0, display: '0.00' };
    const v = parseInt(sc[2], 10);
    if (sc[1] === 'mate') {
      if (v === 0) { // side to move has been checkmated
        return { bestMove, cp: -sign * MATE_SCORE, display: 'Checkmate' };
      }
      const whiteMate = v * sign;
      return { bestMove, cp: whiteMate > 0 ? MATE_SCORE : -MATE_SCORE, display: 'Mate in ' + whiteMate };
    }
    const cp = v * sign;
    return { bestMove, cp, display: (cp >= 0 ? '+' : '') + (cp / 100).toFixed(2) };
  }

  stop() { this.worker.terminate(); }
}

let engine = null;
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

  const eng = await getEngine();
  eng.worker.postMessage('ucinewgame');

  const startFen = moves[0].before;
  let prev = await eng.analyse(startFen, depth);
  const positions = [{
    ply: 0, move_number: 0, color: null, san: null, fen: startFen,
    from_sq: null, to_sq: null, cp: prev.cp, display: prev.display,
    cp_loss: 0, label: null, best_alt: null,
  }];
  onProgress(0, moves.length);

  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const moverWhite = m.color === 'w';
    const curr = await eng.analyse(m.after, depth);
    const before = clampCp(prev.cp), after = clampCp(curr.cp);
    const cpLoss = Math.max(0, moverWhite ? before - after : after - before);
    const bestSan = uciToSan(m.before, prev.bestMove);

    positions.push({
      ply: i + 1,
      move_number: parseInt(m.before.split(' ')[5], 10),
      color: moverWhite ? 'White' : 'Black',
      san: m.san,
      fen: m.after,
      from_sq: m.from,
      to_sq: m.to,
      cp: curr.cp,
      display: curr.display,
      cp_loss: cpLoss,
      label: classify(cpLoss),
      best_alt: bestSan && bestSan !== m.san ? bestSan : null,
      best_uci: bestSan && bestSan !== m.san ? prev.bestMove : null,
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
    event: headers.Event || '',
    date: headers.Date || '',
    positions,
    summary: summarise(positions),
    colors: CLASS_COLORS,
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
  $('srcUser').hidden = src === 'pgn';
  $('srcPgn').hidden = src !== 'pgn';
  $('games').innerHTML = '';
  $('ratings').hidden = true;
  $('username').value = recall('user-' + src);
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
const LABEL_SYMBOLS = { Best: '✓', Excellent: '✓', Good: '✓', Inaccuracy: '?!', Mistake: '?', Blunder: '??' };

let DATA = null;
let positions = [];
let idx = 0;
let FLIP = false;

function showReview(data, flip) {
  DATA = data;
  positions = data.positions;
  FLIP = flip;
  idx = 0;
  drawings = { arrows: [], marks: [] };
  $('setup').hidden = true;
  $('viewer').hidden = false;
  $('btnNew').hidden = false;
  buildHeader();
  buildMoveList();
  buildSummary();
  update();
  window.scrollTo(0, 0);
}

function backToSetup() {
  $('viewer').hidden = true;
  $('setup').hidden = false;
  $('btnNew').hidden = true;
  DATA = null;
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

function renderBoard(pos) {
  const board = fenToBoard(pos.fen);
  const boardEl = $('board');
  boardEl.innerHTML = '';
  const fromRC = pos.from_sq ? squareToRC(pos.from_sq) : null;
  const toRC = pos.to_sq ? squareToRC(pos.to_sq) : null;

  for (let vr = 0; vr < 8; vr++) {
    for (let vc = 0; vc < 8; vc++) {
      // vr/vc = position on screen; r/c = actual board square shown there
      const r = FLIP ? 7 - vr : vr;
      const c = FLIP ? 7 - vc : vc;
      const sq = document.createElement('div');
      sq.className = 'sq ' + ((r + c) % 2 === 0 ? 'light' : 'dark');
      const isTo = toRC && r === toRC[0] && c === toRC[1];
      if ((fromRC && r === fromRC[0] && c === fromRC[1]) || isTo) sq.classList.add('lastmove');

      const piece = board[r][c];
      if (piece) {
        const img = document.createElement('img');
        img.className = 'piece-svg';
        img.draggable = false;
        img.alt = '';
        img.src = `pieces/${pieceSet}/${piece === piece.toUpperCase() ? 'w' : 'b'}${piece.toUpperCase()}.svg`;
        sq.appendChild(img);
      }
      if (isTo && pos.label) {
        const badge = document.createElement('span');
        badge.className = 'move-badge';
        badge.style.background = DATA.colors[pos.label] || '#888';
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
    html += '<span class="badge" style="background:' + (DATA.colors[pos.label] || '#888') + '">' + pos.label + '</span>';
  }
  // Always add the second line (empty when not needed) so the box keeps its height
  html += '<div class="alt">' + (pos.best_alt ? 'Best was ' + escapeHtml(pos.best_alt) : '') + '</div>';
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
  const pos = positions[idx];
  let svg = '';
  if (showBestArrow && pos && pos.best_uci) {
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
    if (!DATA) return;
    if (e.button === 0) {                         // left click clears
      if (drawings.arrows.length || drawings.marks.length) {
        drawings = { arrows: [], marks: [] };
        renderDrawings();
      }
      return;
    }
    if (e.button !== 2) return;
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
  const pos = positions[idx];
  renderBoard(pos);
  renderDrawings();
  renderEval(pos);
  renderCaption(pos);
  highlightMove();
}

function goTo(i) {
  const next = Math.max(0, Math.min(positions.length - 1, i));
  if (next !== idx) drawings = { arrows: [], marks: [] };
  idx = next;
  update();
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
    if (p.label && p.label !== 'Best') span.style.color = DATA.colors[p.label];
    span.title = p.label || '';
    span.onclick = () => goTo(i);
    row.appendChild(span);
  }
}

function buildSummary() {
  const el = $('summary');
  el.innerHTML = '';
  for (const color of ['White', 'Black']) {
    const s = DATA.summary[color];
    if (!s) continue;
    const card = document.createElement('div');
    card.className = 'summary-card';
    let counts = '';
    for (const label in s.counts) {
      counts += '<div class="count-row"><span style="color:' + (DATA.colors[label] || '#ccc') + '">' +
        label + '</span><span>' + s.counts[label] + '</span></div>';
    }
    const site = DATA.siteInfo;
    const siteAcc = site && site.accuracy[color] != null
      ? '<div class="acpl">' + escapeHtml(site.site) + ': ' + Number(site.accuracy[color]).toFixed(1) + '%</div>' : '';
    card.innerHTML = '<h3>' + color + '</h3><div class="accuracy">' + s.accuracy +
      '% accuracy</div>' + siteAcc + '<div class="acpl">ACPL ' + s.acpl + '</div>' + counts;
    el.appendChild(card);
  }
}

function buildHeader() {
  // PGNs without these headers use '?', '????.??.??' and '*' as placeholders: hide them
  const meta = [DATA.event, DATA.date, DATA.result]
    .filter((x) => x && !/^[?.*]+$/.test(x)).map(escapeHtml).join(' &middot; ');
  const elo = (e) => (e ? ' <span class="vs">(' + escapeHtml(e) + ')</span>' : '');
  $('headerInfo').innerHTML = '<strong>' + escapeHtml(DATA.white) + '</strong>' + elo(DATA.whiteElo) +
    ' <span class="vs">vs</span> <strong>' + escapeHtml(DATA.black) + '</strong>' + elo(DATA.blackElo) + '<br><span class="vs">' + meta + '</span>';
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

for (const t of document.querySelectorAll('.tab')) t.onclick = () => !busy && selectSource(t.dataset.src);
$('userForm').onsubmit = loadGames;
$('btnPgn').onclick = analysePastedPgn;
$('btnNew').onclick = backToSetup;
$('btnFirst').onclick = () => goTo(0);
$('btnPrev').onclick = () => goTo(idx - 1);
$('btnNext').onclick = () => goTo(idx + 1);
$('btnLast').onclick = () => goTo(positions.length - 1);
$('pieceSet').onchange = () => {
  pieceSet = $('pieceSet').value;
  store('pieceSet', pieceSet);
  if (DATA) update();
};
{
  const saved = recall('pieceSet');
  if (PIECE_SETS.includes(saved)) pieceSet = saved;
  $('pieceSet').value = pieceSet;
}
setupDrawing();
$('btnBestArrow').onclick = () => setBestArrow(!showBestArrow);
setBestArrow(recall('bestArrow') !== '0');
$('btnFlip').onclick = () => { FLIP = !FLIP; update(); };

document.addEventListener('keydown', (e) => {
  if (!DATA || e.target.matches('input, textarea, select')) return;
  if (e.key === 'ArrowLeft') { goTo(idx - 1); e.preventDefault(); }
  if (e.key === 'ArrowRight') { goTo(idx + 1); e.preventDefault(); }
  if (e.key === 'Home') { goTo(0); e.preventDefault(); }
  if (e.key === 'End') { goTo(positions.length - 1); e.preventDefault(); }
  if (e.key === 'f' || e.key === 'F') { FLIP = !FLIP; update(); }
  if (e.key === 'b' || e.key === 'B') setBestArrow(!showBestArrow);
});

selectSource('chesscom');
window.__appStarted = true;