// Play mode: practise against Stockfish, a friend on the same device, or a friend online
// (through a link; the moves go through our own server, see online.js and src/index.js).
// Nothing here talks to Chess.com or Lichess, so these games never affect a rating.

import { renderPlayerBar } from './captured.js';
import { icon, END_MARKS } from './icons.js';
import { createRoom, connectRoom } from './online.js';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

// Computer levels: Stockfish "Skill Level" (0-20) plus a search-depth limit.
// The weakest levels also think for less time, so they miss more.
const LEVELS = [
  { name: 'Beginner', skill: 0, depth: 1 },
  { name: 'Novice', skill: 1, depth: 2 },
  { name: 'Casual', skill: 3, depth: 3 },
  { name: 'Intermediate', skill: 6, depth: 5 },
  { name: 'Club player', skill: 9, depth: 8 },
  { name: 'Strong club', skill: 13, depth: 10 },
  { name: 'Expert', skill: 17, depth: 12 },
  { name: 'Maximum', skill: 20, depth: 15 },
];

// How long the computer "thinks" before moving (random within the range, in ms)
const SPEEDS = {
  fast: [300, 600],
  normal: [900, 2000],
  slow: [2000, 4000],
};
const SLIDE_MS = 220;   // how long a piece takes to slide to its new square
const AUTO_FLIP_DELAY = 600;   // friend games: pause after a move before turning the board

const DRAW_COLORS = { default: '#f0a030', shift: '#3d8fd6', ctrl: '#e04848' };

export function setupPlay(api) {
  const { Chess, $, store, recall, escapeHtml, createEngine, pieceSet, onAnalyse, onShow, playSound, soundForSan, openDemo, isPhone, centreInStrip } = api;

  let game = null;          // chess.js game being played
  let settings = null;      // { mode: 'computer' | 'friend', youWhite, level }
  let over = null;          // null, or { result: '1-0' | '0-1' | '1/2-1/2', reason, winner: 'w'|'b'|null }
  let flip = false;
  let selected = null;
  let drag = null;
  let promo = null;
  let hint = null;          // { from, to } squares to highlight
  let engine = null;
  let engineChain = Promise.resolve();
  let thinkToken = 0;
  let thinking = false;
  let viewPly = null;       // null = live position; otherwise how many moves are shown
  let slide = null;         // { from, to } to animate on the next render
  let drawings = { arrows: [], marks: [] };
  let drawFrom = null;      // right-button drag start square
  let drawPreview = null;
  let flipTimer = null;
  // online games: { room, conn, status, state (last from server), you ('w'|'b'|'spectator'),
  //                 error, fatal, resignArmed }
  let net = null;
  const online = () => !!settings && settings.mode === 'online';

  // ---------------- engine (its own copy, so it never disturbs analysis) ----------------
  function engineJob(fn) {
    const job = engineChain.then(async () => {
      if (!engine) {
        engine = createEngine();
        await engine.init();
        engine.worker.postMessage('setoption name MultiPV value 1');
      }
      return fn(engine);
    });
    engineChain = job.catch(() => {});
    return job;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function computerMove() {
    if (!game || over || settings.mode !== 'computer' || isYourTurn()) return;
    const token = ++thinkToken;
    thinking = true;
    renderPanel();          // leave the board alone so your move can finish sliding
    const level = LEVELS[settings.level];
    const fen = game.fen();
    const started = performance.now();
    let res;
    try {
      res = await engineJob((eng) => {
        eng.worker.postMessage('setoption name Skill Level value ' + level.skill);
        return eng.analyse(fen, level.depth);
      });
    } catch { res = null; }
    const [lo, hi] = SPEEDS[settings.speed] || SPEEDS.normal;
    const wait = lo + Math.random() * (hi - lo) - (performance.now() - started);  // feel like a person
    if (wait > 0) await sleep(wait);
    if (token !== thinkToken || !game || game.fen() !== fen) return;  // game changed meanwhile
    thinking = false;
    let played = null;
    if (res && res.bestMove) {
      const m = res.bestMove;
      played = game.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
    } else {
      // engine gave nothing (shouldn't happen): play any legal move
      const moves = game.moves();
      if (moves.length) played = game.move(moves[Math.floor(Math.random() * moves.length)]);
    }
    if (played) slide = { from: played.from, to: played.to };
    afterMove();
  }

  async function showHint() {
    if (!game || over || thinking || !isYourTurn()) return;
    const fen = game.fen();
    $('playStatus').innerHTML = '<strong>Thinking about a hint…</strong>';
    const res = await engineJob((eng) => {
      eng.worker.postMessage('setoption name Skill Level value 20');
      return eng.analyse(fen, 12);
    }).catch(() => null);
    if (!game || game.fen() !== fen) return;
    hint = res && res.bestMove ? { from: res.bestMove.slice(0, 2), to: res.bestMove.slice(2, 4) } : null;
    render();
  }

  // ---------------- auto-flip (friend games) ----------------
  const autoFlipOn = () => !!settings && settings.mode === 'friend' && settings.autoFlip !== false;

  // Turn the board so the player whose turn it is sits at the bottom
  function faceSideToMove(delay = 0) {
    clearTimeout(flipTimer);
    if (!autoFlipOn() || !game) return;
    const apply = () => {
      const want = game.turn() === 'b';
      if (flip !== want && viewPly === null) {
        flip = want;
        drawings = { arrows: [], marks: [] };
        renderBoard();
      }
    };
    if (delay) flipTimer = setTimeout(apply, delay); else apply();
  }

  // ---------------- game state ----------------
  function isYourTurn() {
    if (!game) return false;
    if (settings.mode === 'friend') return true;
    if (online()) {
      const s = net && net.state;
      return !!s && net.status === 'connected' && !net.fatal && s.players.w.joined && s.players.b.joined &&
        net.you === game.turn();
    }
    return (game.turn() === 'w') === settings.youWhite;
  }

  function names() {
    const me = recall('user-chesscom') || recall('user-lichess') || 'You';
    if (settings.mode === 'friend') return { w: 'White', b: 'Black' };
    if (online()) {
      const pl = net && net.state && net.state.players;
      const nm = (c, fallback) => (!pl ? fallback : !pl[c].joined ? 'Waiting for friend…' : pl[c].name || fallback);
      return { w: nm('w', 'White'), b: nm('b', 'Black') };
    }
    const cpu = `Stockfish (${LEVELS[settings.level].name})`;
    return settings.youWhite ? { w: me, b: cpu } : { w: cpu, b: me };
  }

  function checkOver() {
    if (over || !game.isGameOver()) return;
    if (game.isCheckmate()) {
      const winner = game.turn() === 'w' ? 'b' : 'w';
      over = { result: winner === 'w' ? '1-0' : '0-1', winner, reason: 'checkmate' };
    } else {
      const reason = game.isStalemate() ? 'stalemate'
        : game.isThreefoldRepetition() ? 'repetition'
        : game.isInsufficientMaterial() ? 'insufficient material'
        : game.isDrawByFiftyMoves() ? '50-move rule' : 'draw';
      over = { result: '1/2-1/2', winner: null, reason };
    }
  }

  function endText() {
    if (!over) return '';
    if (!over.winner) return 'Draw by ' + over.reason;
    return `${names()[over.winner]} won by ${over.reason}`;
  }

  function save() {
    if (!game || online()) return;     // online games live on the server
    store('playGame', JSON.stringify({ settings, moves: game.history(), over }));
  }

  function afterMove() {
    selected = null;
    hint = null;
    viewPly = null;
    drawings = { arrows: [], marks: [] };
    const hist = game.history();
    if (online()) {
      // send it; the server checks it and tells both players
      const m = game.history({ verbose: true }).pop();
      net.conn.send({ t: 'move', uci: m.from + m.to + (m.promotion || ''), ply: hist.length - 1 });
      checkOver();
      playSound(over ? 'end' : soundForSan(hist[hist.length - 1]));
      render();
      return;
    }
    checkOver();
    playSound(over ? 'end' : soundForSan(hist[hist.length - 1]));
    save();
    render();
    if (!over) {
      computerMove();
      faceSideToMove(AUTO_FLIP_DELAY);
    }
  }

  function start(newSettings, moves = [], savedOver = null) {
    leaveOnline();
    thinkToken++;
    thinking = false;
    settings = newSettings;
    game = new Chess();
    for (const san of moves) {
      try { game.move(san); } catch { break; }
    }
    over = savedOver;
    checkOver();
    clearTimeout(flipTimer);
    flip = settings.mode === 'computer' ? !settings.youWhite : (autoFlipOn() && game.turn() === 'b');
    selected = null; hint = null; promo = null; viewPly = null; slide = null;
    drawings = { arrows: [], marks: [] };
    store('activeView', 'play');
    save();
    onShow();
    render();
    $('playSpeedLive').value = settings.speed || 'normal';
    $('playSpeedLiveRow').hidden = settings.mode !== 'computer';
    if (!over) computerMove();
  }

  function undo() {
    if (!game || !game.history().length) return;
    thinkToken++;                         // ignore any reply still being calculated
    thinking = false;
    if (engine) engine.worker.postMessage('stop');
    over = null;
    viewPly = null;
    drawings = { arrows: [], marks: [] };
    game.undo();
    // against the computer, go back to your own turn
    if (settings.mode === 'computer' && !isYourTurn() && game.history().length) game.undo();
    selected = null; hint = null;
    clearTimeout(flipTimer);
    if (autoFlipOn()) flip = game.turn() === 'b';
    save();
    render();
    computerMove();                       // if it's the computer's turn (you play Black, start)
  }

  function resign() {
    if (!game || over) return;
    if (online()) {
      // two clicks, so a slip of the finger doesn't end a game against a friend
      if (!net.resignArmed) {
        net.resignArmed = true;
        renderPanel();
        setTimeout(() => { if (net) { net.resignArmed = false; renderPanel(); } }, 3000);
        return;
      }
      net.resignArmed = false;
      net.conn.send({ t: 'resign' });
      return;
    }
    thinkToken++;
    thinking = false;
    const loser = settings.mode === 'computer' ? (settings.youWhite ? 'w' : 'b') : game.turn();
    const winner = loser === 'w' ? 'b' : 'w';
    over = { result: winner === 'w' ? '1-0' : '0-1', winner, reason: 'resignation' };
    playSound('end');
    save();
    render();
  }

  function agreeDraw() {
    if (online()) { if (!over) net.conn.send({ t: 'draw' }); return; }
    if (!game || over || settings.mode !== 'friend') return;
    over = { result: '1/2-1/2', winner: null, reason: 'agreement' };
    save();
    render();
  }

  function analyse() {
    if (!game || !game.history().length) return;
    const n = names();
    const pgnGame = new Chess();
    for (const san of game.history()) pgnGame.move(san);
    const d = new Date();
    pgnGame.setHeader('Event', settings.mode === 'computer' ? `Practice vs ${n[settings.youWhite ? 'b' : 'w']}`
      : online() ? 'Online game on danushchess.de' : 'Practice game');
    pgnGame.setHeader('Date', `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`);
    pgnGame.setHeader('White', n.w);
    pgnGame.setHeader('Black', n.b);
    pgnGame.setHeader('Result', over ? over.result : '*');
    if (over) {
      pgnGame.setHeader('Termination', over.winner ? `${n[over.winner]} won by ${over.reason}` : `Game drawn by ${over.reason}`);
    }
    onAnalyse(pgnGame.pgn(), flip);
  }

  // ---------------- online games ----------------
  const uciOf = (m) => m.from + m.to + (m.promotion || '');
  const moveOf = (u) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined });
  const myName = () => (recall('playName') || recall('user-chesscom') || recall('user-lichess') || '').slice(0, 24);
  const gameLink = (room) => `${location.origin}${location.pathname}?game=${room}`;

  // The game id in what a friend sent: the link, a message with the link in it, or just the id
  function roomFromLink(text) {
    const m = /[?&]game=([a-z0-9]{8})(?![a-z0-9])/i.exec(text) || /^\s*([a-z0-9]{8})\s*$/i.exec(text);
    return m ? m[1].toLowerCase() : null;
  }

  function joinFromLink() {
    const room = roomFromLink($('playLink').value);
    if (!room) {
      $('playOnlineError').textContent = $('playLink').value.trim()
        ? "That doesn't look like a game link. It should look like " + gameLink('ab12cd34')
        : 'Paste the link your friend sent you first.';
      $('playLink').focus();
      return;
    }
    $('playLink').value = '';
    joinOnline(room);
  }

  function setUrl(room) {
    const url = room ? `${location.pathname}?game=${room}` : location.pathname;
    try { history.replaceState(null, '', url); } catch { /* file:// etc. */ }
  }

  function leaveOnline() {
    if (!net) return;
    net.conn.close();
    net = null;
    setUrl(null);
  }

  // Start (or rejoin) an online game; the room must already exist on the server
  function joinOnline(room) {
    leaveOnline();
    thinkToken++;
    thinking = false;
    settings = { mode: 'online', room };
    game = new Chess();
    over = null;
    flip = false;
    selected = null; hint = null; promo = null; viewPly = null; slide = null;
    drawings = { arrows: [], marks: [] };
    net = { room, status: 'connecting', state: null, you: null, error: '', fatal: '', resignArmed: false };
    net.conn = connectRoom(room, myName(), {
      onStatus(st) { if (net && net.room === room) { net.status = st; renderPanel(); } },
      onMessage(msg) { if (net && net.room === room) onNetMessage(msg); },
    });
    setUrl(room);
    store('activeView', 'play');
    onShow();
    render();
    $('playSpeedLiveRow').hidden = true;
  }

  async function createOnline(color) {
    $('btnPlayStart').disabled = true;
    try {
      const { id } = await createRoom(color, myName());
      joinOnline(id);
    } catch (err) {
      $('playOnlineError').textContent = err.message + ' Please try again.';
    } finally {
      $('btnPlayStart').disabled = false;
    }
  }

  function onNetMessage(msg) {
    if (msg.t === 'welcome') {
      net.you = msg.seat;
      flip = msg.seat === 'b';
      render();
    } else if (msg.t === 'state') {
      applyState(msg);
    } else if (msg.t === 'error') {
      if (msg.code === 'notfound') net.fatal = msg.msg;
      else {
        net.error = msg.msg;
        setTimeout(() => { if (net && net.error === msg.msg) { net.error = ''; renderPanel(); } }, 4000);
      }
      renderPanel();
    } else if (msg.t === 'replaced') {
      net.fatal = 'This game is now open in another tab or device.';
      renderPanel();
    }
  }

  function rebuild(moves) {
    game = new Chess();
    for (const u of moves) {
      try { game.move(moveOf(u)); } catch { break; }
    }
  }

  function applyState(s) {
    const prev = net.state;
    const wasOver = !!over;
    net.state = s;
    net.you = s.you;
    const local = game.history({ verbose: true }).map(uciOf);
    const same = (n) => local.slice(0, n).every((u, i) => u === s.moves[i]);
    if (!prev || prev.game !== s.game) {
      // first state, or a rematch started: set the board up from scratch, your side at the bottom
      rebuild(s.moves);
      flip = s.you === 'b';
      viewPly = null; selected = null; hint = null;
      drawings = { arrows: [], marks: [] };
      if (prev) playSound('move');
    } else if (s.moves.length === local.length + 1 && same(local.length)) {
      // your friend moved: slide it in
      const m = game.move(moveOf(s.moves[s.moves.length - 1]));
      if (viewPly === null) slide = { from: m.from, to: m.to };
      selected = null;
      playSound(s.result ? 'end' : soundForSan(m.san));
    } else if (s.moves.length !== local.length || !same(local.length)) {
      rebuild(s.moves);   // out of step (e.g. a move that didn't arrive): take the server's game
      viewPly = null;
    }
    over = s.result ? { ...s.result } : null;
    if (over && !wasOver && s.moves.length === local.length) playSound('end');   // resign / draw
    if (over) net.resignArmed = false;
    render();
  }

  function onlineStatus() {
    const s = net.state;
    const link = gameLink(net.room);
    const shareBox = `<div class="share-link"><input id="onlineLink" readonly value="${escapeHtml(link)}">` +
      '<button class="btn" id="btnCopyLink">Copy link</button>' +
      (navigator.share ? '<button class="btn" id="btnShareLink">Share</button>' : '') + '</div>';
    if (net.fatal) return `<strong>${escapeHtml(net.fatal)}</strong><div class="alt">Press Back to start a new game.</div>`;
    if (!s || net.status !== 'connected') {
      return `<strong>${net.status === 'reconnecting' ? 'Connection lost, reconnecting…' : 'Connecting…'}</strong><div class="alt"></div>`;
    }
    const other = net.you === 'w' ? 'b' : 'w';
    const err = net.error ? `<span class="net-error">${escapeHtml(net.error)}</span>` : '';
    if (net.you === 'spectator') {
      return `<strong>You are watching this game</strong><div class="alt">${over ? escapeHtml(endText()) : ''}</div>`;
    }
    if (!s.players[other].joined) {
      return '<strong>Waiting for your friend to join…</strong>' +
        `<div class="alt">Send them this link. The game starts as soon as they open it.</div>${shareBox}`;
    }
    const friend = escapeHtml(s.players[other].name || 'Your friend');
    const away = s.players[other].online ? '' : `<div class="alt">${friend} is offline. They can come back with the same link.</div>`;
    if (over) {
      const rem = s.rematch[net.you] ? 'Rematch requested, waiting for ' + friend + '…'
        : s.rematch[other] ? friend + ' wants a rematch!' : '';
      return `<strong>${escapeHtml(over.result)}</strong><div class="alt"><span class="end-text">${escapeHtml(endText())}</span>` +
        `${rem ? '<br>' + rem : ''}</div>${away}`;
    }
    let alt = game.inCheck() ? 'Check!' : '';
    if (s.drawOffer === other) alt = `${friend} offers a draw. Press Accept draw, or just make a move to decline.`;
    else if (s.drawOffer === net.you) alt = 'Draw offered, waiting for an answer…';
    const head = isYourTurn() ? 'Your move' : `${friend} is thinking…`;
    return `<strong>${head}</strong><div class="alt">${err || escapeHtml(alt)}</div>${away}`;
  }

  function wireShare() {
    const copy = $('btnCopyLink');
    if (copy) {
      copy.onclick = async () => {
        const link = $('onlineLink').value;
        try { await navigator.clipboard.writeText(link); } catch { $('onlineLink').select(); document.execCommand('copy'); }
        copy.textContent = 'Copied!';
        setTimeout(() => { if ($('btnCopyLink')) $('btnCopyLink').textContent = 'Copy link'; }, 1500);
      };
    }
    const share = $('btnShareLink');
    if (share) share.onclick = () => navigator.share({ title: 'Play chess with me', url: $('onlineLink').value }).catch(() => {});
    const input = $('onlineLink');
    if (input) input.onclick = () => input.select();
  }

  // ---------------- moving pieces ----------------
  function legalFrom(sq) {
    try { return game.moves({ square: sq, verbose: true }); } catch { return []; }
  }

  function canMove(sq) {
    if (!game || over || thinking || !isYourTurn() || viewPly !== null) return false;
    const p = game.get(sq);
    return !!p && p.color === game.turn();
  }

  function tryMove(from, to, dragged = false) {
    const legal = legalFrom(from).filter((m) => m.to === to);
    if (!legal.length) return false;
    if (legal.some((m) => m.promotion)) showPromotion(from, to);
    else {
      game.move({ from, to });
      if (!dragged) slide = { from, to };   // a dragged piece is already on its square
      afterMove();
    }
    return true;
  }

  function showPromotion(from, to) {
    promo = { from, to };
    const color = game.turn();
    const box = $('playPromo');
    box.innerHTML = ['q', 'r', 'b', 'n'].map((p) =>
      `<button data-p="${p}"><img src="pieces/${pieceSet()}/${color}${p.toUpperCase()}.svg" alt="${p}"></button>`).join('') +
      '<button class="cancel" data-p="" aria-label="Cancel">' + icon('x') + '</button>';
    for (const b of box.querySelectorAll('button')) {
      b.onclick = (e) => {
        e.stopPropagation();
        const mv = promo;
        promo = null;
        box.hidden = true;
        if (b.dataset.p && mv) { game.move({ from: mv.from, to: mv.to, promotion: b.dataset.p }); afterMove(); }
        else render();
      };
    }
    box.hidden = false;
  }

  function squareAt(x, y) {
    const r = $('playDraw').getBoundingClientRect();   // exactly the 8x8 squares, without the board's border
    const vc = Math.floor(((x - r.left) / r.width) * 8);
    const vr = Math.floor(((y - r.top) / r.height) * 8);
    if (vc < 0 || vc > 7 || vr < 0 || vr > 7) return null;
    const c = flip ? 7 - vc : vc;
    const row = flip ? 7 - vr : vr;
    return FILES[c] + (8 - row);
  }

  function setupPointer() {
    const holder = $('playHolder');
    holder.addEventListener('contextmenu', (e) => e.preventDefault());
    holder.addEventListener('pointerdown', (e) => {
      if (!game || e.button !== 0 || promo) return;
      if (drawings.arrows.length || drawings.marks.length) { drawings = { arrows: [], marks: [] }; renderDrawings(); }
      const sq = squareAt(e.clientX, e.clientY);
      if (!sq) return;
      if (selected && selected !== sq && tryMove(selected, sq)) return;
      if (canMove(sq)) {
        drag = { from: sq, ghost: null, wasSelected: selected === sq, x: e.clientX, y: e.clientY };
        selected = sq;
        try { holder.setPointerCapture(e.pointerId); } catch {}
        e.preventDefault();
      } else {
        selected = null;
      }
      renderBoard();
    });
    holder.addEventListener('pointermove', (e) => {
      if (!drag) return;
      if (!drag.ghost) {
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
        const p = game.get(drag.from);
        const ghost = document.createElement('img');
        ghost.className = 'drag-ghost';
        ghost.src = `pieces/${pieceSet()}/${p.color}${p.type.toUpperCase()}.svg`;
        const size = $('playDraw').getBoundingClientRect().width / 8;
        ghost.style.width = ghost.style.height = size + 'px';
        document.body.appendChild(ghost);
        drag.ghost = ghost;
        renderBoard();
      }
      drag.ghost.style.left = e.clientX + 'px';
      drag.ghost.style.top = e.clientY + 'px';
    });
    const end = (e) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (d.ghost) {
        d.ghost.remove();
        const target = e.type === 'pointerup' ? squareAt(e.clientX, e.clientY) : null;
        if (target && target !== d.from && tryMove(d.from, target, true)) return;
      } else if (d.wasSelected) {
        selected = null;
      }
      renderBoard();
    };
    holder.addEventListener('pointerup', end);
    holder.addEventListener('pointercancel', end);
  }

  // ---------------- looking back through the game ----------------
  const plies = () => game.history().length;
  const shownPly = () => (viewPly === null ? plies() : viewPly);

  function goToPly(n) {
    if (!game) return;
    n = Math.max(0, Math.min(plies(), n));
    const next = n === plies() ? null : n;
    if (next === viewPly) return;
    // slide the piece when stepping one move forward
    if (n === shownPly() + 1) {
      const m = game.history({ verbose: true })[n - 1];
      slide = { from: m.from, to: m.to };
      playSound(soundForSan(m.san));
    }
    viewPly = next;
    selected = null;
    drawings = { arrows: [], marks: [] };
    if (viewPly === null && autoFlipOn()) flip = game.turn() === 'b';
    render();
  }

  // ---------------- arrows and circles (right-click), like in the review ----------------
  function centre(sq) {
    const c = FILES.indexOf(sq[0]);
    const row = 8 - parseInt(sq[1], 10);
    return [(flip ? 7 - c : c) + 0.5, (flip ? 7 - row : row) + 0.5];
  }

  function arrowSvg(from, to, color, opacity) {
    const [x1, y1] = centre(from), [x2, y2] = centre(to);
    const len = Math.hypot(x2 - x1, y2 - y1);
    const ux = (x2 - x1) / len, uy = (y2 - y1) / len, px = -uy, py = ux;
    const shaft = 0.08, head = 0.24, headLen = 0.4;
    const sx = x1 + ux * 0.18, sy = y1 + uy * 0.18, bx = x2 - ux * headLen, by = y2 - uy * headLen;
    const pts = [[sx + px * shaft, sy + py * shaft], [bx + px * shaft, by + py * shaft], [bx + px * head, by + py * head],
      [x2, y2], [bx - px * head, by - py * head], [bx - px * shaft, by - py * shaft], [sx - px * shaft, sy - py * shaft]]
      .map((p) => p.map((v) => v.toFixed(3)).join(',')).join(' ');
    return `<polygon points="${pts}" fill="${color}" fill-opacity="${opacity}"/>`;
  }

  function renderDrawings() {
    let svg = '';
    for (const m of drawings.marks) {
      const [cx, cy] = centre(m.sq);
      svg += `<circle cx="${cx}" cy="${cy}" r="0.44" fill="none" stroke="${m.color}" stroke-width="0.07" stroke-opacity="0.9"/>`;
    }
    for (const ar of drawings.arrows) svg += arrowSvg(ar.from, ar.to, ar.color, 0.8);
    if (drawFrom && drawPreview && drawPreview.sq !== drawFrom) svg += arrowSvg(drawFrom, drawPreview.sq, drawPreview.color, 0.5);
    $('playDraw').innerHTML = svg;
  }

  const drawColor = (e) => (e.ctrlKey || e.metaKey ? DRAW_COLORS.ctrl : e.shiftKey ? DRAW_COLORS.shift : DRAW_COLORS.default);

  function toggle(list, match, item) {
    const i = list.findIndex(match);
    if (i >= 0) {
      const same = list[i].color === item.color;
      list.splice(i, 1);
      if (same) return;
    }
    list.push(item);
  }

  function setupDrawing() {
    const holder = $('playHolder');
    holder.addEventListener('mousedown', (e) => {
      if (!game || e.button !== 2) return;
      drawFrom = squareAt(e.clientX, e.clientY);
      drawPreview = null;
    });
    window.addEventListener('mousemove', (e) => {
      if (!drawFrom) return;
      const sq = squareAt(e.clientX, e.clientY);
      if (sq !== drawPreview?.sq) { drawPreview = sq ? { sq, color: drawColor(e) } : null; renderDrawings(); }
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 2 || !drawFrom) return;
      const to = squareAt(e.clientX, e.clientY);
      const color = drawColor(e);
      const from = drawFrom;
      if (to === from) toggle(drawings.marks, (m) => m.sq === to, { sq: to, color });
      else if (to) toggle(drawings.arrows, (x) => x.from === from && x.to === to, { from, to, color });
      drawFrom = null;
      drawPreview = null;
      renderDrawings();
    });
  }

  // Slide the moved piece from its old square (runs right after the board is drawn)
  function animateSlide() {
    if (!slide) return;
    const { from, to } = slide;
    slide = null;
    const img = $('playBoard').querySelector(`[data-sq="${to}"] .piece-svg`);
    if (!img) return;
    const [x1, y1] = centre(from), [x2, y2] = centre(to);
    const size = $('playDraw').getBoundingClientRect().width / 8;
    img.style.transition = 'none';
    img.style.transform = `translate(${(x1 - x2) * size}px, ${(y1 - y2) * size}px)`;
    img.style.zIndex = '6';
    img.getBoundingClientRect();                    // apply the start position before animating
    img.style.transition = `transform ${SLIDE_MS}ms ease-out`;
    img.style.transform = '';
    setTimeout(() => { img.style.zIndex = ''; }, SLIDE_MS);
  }

  // ---------------- drawing ----------------
  function renderBoard() {
    const el = $('playBoard');
    el.innerHTML = '';
    const histAll = game.history({ verbose: true });
    const n = shownPly();
    const hist = histAll.slice(0, n);
    const fen = n === histAll.length ? game.fen() : (n === 0 ? histAll[0].before : hist[n - 1].after);
    const board = new Chess(fen).board();       // [rank 8 .. rank 1][file a .. h]
    const live = viewPly === null;
    const last = hist[hist.length - 1];
    const targets = new Set(selected ? legalFrom(selected).map((m) => m.to) : []);
    for (let vr = 0; vr < 8; vr++) {
      for (let vc = 0; vc < 8; vc++) {
        const r = flip ? 7 - vr : vr;
        const c = flip ? 7 - vc : vc;
        const name = FILES[c] + (8 - r);
        const sq = document.createElement('div');
        sq.className = 'sq ' + ((r + c) % 2 === 0 ? 'light' : 'dark');
        sq.dataset.sq = name;
        if (last && (last.from === name || last.to === name)) sq.classList.add('lastmove');
        if (name === selected) sq.classList.add('selected');
        if (hint && (hint.from === name || hint.to === name)) sq.classList.add('hinted');
        const p = board[r][c];
        if (p) {
          const img = document.createElement('img');
          img.className = 'piece-svg';
          img.draggable = false;
          img.alt = '';
          img.src = `pieces/${pieceSet()}/${p.color}${p.type.toUpperCase()}.svg`;
          if (drag && drag.ghost && drag.from === name) img.classList.add('drag-src');
          sq.appendChild(img);
          if (over && live && p.type === 'k') {
            const b = document.createElement('span');
            if (!over.winner) { b.className = 'result-badge draw'; b.textContent = '½'; }
            else if (over.winner === p.color) { b.className = 'result-badge win'; b.innerHTML = icon('crown'); }
            else {
              b.className = 'result-badge loss';
              b.innerHTML = END_MARKS[over.reason] || icon('flag');
            }
            b.title = endText();
            sq.appendChild(b);
          }
        }
        if (targets.has(name)) {
          const h = document.createElement('span');
          h.className = p ? 'capture-hint' : 'move-hint';
          sq.appendChild(h);
        }
        if (vc === 0) {
          const l = document.createElement('span');
          l.className = 'coord rank-label';
          l.textContent = 8 - r;
          sq.appendChild(l);
        }
        if (vr === 7) {
          const l = document.createElement('span');
          l.className = 'coord file-label';
          l.textContent = FILES[c];
          sq.appendChild(l);
        }
        el.appendChild(sq);
      }
    }
    renderDrawings();
    animateSlide();
    // player bars: names, captured pieces and material lead for the position shown
    const who = names();
    const bottom = flip ? 'b' : 'w';
    for (const [id, color] of [['playBarBottom', bottom], ['playBarTop', bottom === 'w' ? 'b' : 'w']]) {
      renderPlayerBar($(id), {
        name: who[color], color, fen, pieceSet: pieceSet(),
        toMove: live && !over && game.turn() === color,
      });
    }
  }

  function render() {
    if (!game) return;
    renderBoard();
    renderPanel();
  }

  function renderPanel() {
    if (!game) return;
    const n = names();
    const level = settings.mode === 'computer' ? ` <span class="vs">· level ${settings.level + 1}</span>` : '';
    const dot = (c) => {
      if (!online() || !net.state || !net.state.players[c].joined) return '';
      const on = net.state.players[c].online;
      return ` <span class="online-dot${on ? ' on' : ''}" title="${on ? 'Online' : 'Offline'}"></span>`;
    };
    $('playInfo').innerHTML = `<strong>${escapeHtml(n.w)}</strong>${dot('w')} <span class="vs">vs</span> <strong>${escapeHtml(n.b)}</strong>${dot('b')}${level}` +
      `<br><span class="vs">${online() ? 'Online game with a friend, not rated anywhere' : 'Practice game, not rated anywhere'}</span>`;

    let status;
    if (viewPly !== null) {
      const hist = game.history();
      const what = viewPly === 0 ? 'Starting position'
        : `${Math.ceil(viewPly / 2)}${viewPly % 2 ? '.' : '...'} ${escapeHtml(hist[viewPly - 1])}`;
      status = `<strong>Looking back: ${what}</strong>` +
        `<div class="alt">Press ${icon('chevrons-right')}<span class="long"> or End</span> to return to the game</div>`;
    } else if (online()) status = onlineStatus();
    else if (over) status = `<strong>${escapeHtml(over.result)}</strong><div class="alt"><span class="end-text">${escapeHtml(endText())}</span></div>`;
    else if (thinking) status = '<strong>Computer is thinking…</strong><div class="alt"></div>';
    else {
      const side = game.turn() === 'w' ? 'White' : 'Black';
      const who = settings.mode === 'friend' ? `${side} to move` : 'Your move';
      const hintText = hint ? `Hint: ${escapeHtml(hint.from)} to ${escapeHtml(hint.to)}` : (game.inCheck() ? 'Check!' : '');
      status = `<strong>${who}</strong><div class="alt">${hintText}</div>`;
    }
    $('playStatus').innerHTML = status;
    if (online()) wireShare();

    // move list
    const hist = game.history();
    const at = shownPly();
    const san = (i) => `<span class="movesan${i + 1 === at ? ' active' : ''}" data-ply="${i + 1}">${escapeHtml(hist[i])}</span>`;
    let html = '';
    for (let i = 0; i < hist.length; i += 2) {
      html += `<div class="movepair"><span class="movenum">${i / 2 + 1}.</span>${san(i)}${hist[i + 1] ? san(i + 1) : ''}</div>`;
    }
    const list = $('playMoves');
    list.innerHTML = html || '<span class="vs">No moves yet</span>';
    for (const elm of list.querySelectorAll('[data-ply]')) elm.onclick = () => goToPly(parseInt(elm.dataset.ply, 10));
    $('play').classList.toggle('over', !!over);
    // full screen hides the panel, except when there is something you have to know or answer
    const other = online() && (net.you === 'w' ? 'b' : 'w');
    const offer = online() && !over && !!net.state && net.state.drawOffer === other && net.you !== 'spectator';
    const notice = viewPly !== null || offer || (online() && (!!net.fatal || !!net.error || net.status !== 'connected' ||
      !net.state || !net.state.players[other].joined || !net.state.players[other].online));
    $('play').classList.toggle('offer', offer);
    $('play').classList.toggle('notice', notice);
    if (isPhone()) {
      const active = list.querySelector('.active');
      if (active) centreInStrip(list, active); else list.scrollLeft = 0;
    } else if (viewPly === null) list.scrollTop = list.scrollHeight;
    else list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    for (const id of ['btnPlayFirst', 'btnPlayPrev']) $(id).disabled = at === 0;
    for (const id of ['btnPlayNext', 'btnPlayLast']) $(id).disabled = viewPly === null;

    $('btnPlayUndo').disabled = !hist.length;
    $('btnPlayUndo').hidden = online();               // no take-backs against a friend online
    $('btnPlayHint').disabled = !!over || thinking || !isYourTurn() || settings.mode !== 'computer' || viewPly !== null;
    $('btnPlayHint').hidden = settings.mode !== 'computer';
    $('btnPlayResign').disabled = !!over;
    $('btnPlayDraw').hidden = settings.mode === 'computer';
    $('btnPlayAutoFlip').hidden = settings.mode !== 'friend';
    $('btnPlayAutoFlip').classList.toggle('on', autoFlipOn());
    $('btnPlayAutoFlip').innerHTML = icon('refresh-cw') + 'Auto-flip ' + (autoFlipOn() ? 'on' : 'off');
    $('btnPlayDraw').disabled = !!over;
    $('btnPlayAnalyse').disabled = !hist.length || thinking;
    $('btnPlayAnalyse').textContent = over ? 'Analyse this game' : 'Analyse so far';
    $('btnPlayNew').textContent = 'New game';
    $('btnPlayDraw').innerHTML = icon('handshake') + 'Draw';
    $('btnPlayResign').innerHTML = icon('flag') + 'Resign';
    if (online()) {
      const s = net.state;
      const playing = !!s && (net.you === 'w' || net.you === 'b') && s.players.w.joined && s.players.b.joined;
      const other = net.you === 'w' ? 'b' : 'w';
      const live = playing && net.status === 'connected' && !net.fatal;
      $('btnPlayResign').disabled = !live || !!over;
      $('btnPlayDraw').disabled = !live || !!over || (s && s.drawOffer === net.you);
      if (s && s.drawOffer === other) $('btnPlayDraw').innerHTML = icon('handshake') + 'Accept draw';
      else if (s && s.drawOffer === net.you) $('btnPlayDraw').innerHTML = icon('handshake') + 'Draw offered';
      else $('btnPlayDraw').innerHTML = icon('handshake') + 'Offer draw';
      if (net.resignArmed) $('btnPlayResign').innerHTML = icon('flag') + 'Click again to resign';
      $('btnPlayNew').textContent = s && s.rematch && s.rematch[other] ? 'Accept rematch' : 'Rematch';
      $('btnPlayNew').disabled = !live || !over || (s && s.rematch[net.you]);
    } else $('btnPlayNew').disabled = false;
  }

  // ---------------- setup panel ----------------
  function readSettings() {
    const mode = $('playMode').value === 'friend' && $('playWhere').value === 'online' ? 'online' : $('playMode').value;
    let colour = $('playColour').value;
    if (colour === 'random') colour = Math.random() < 0.5 ? 'white' : 'black';
    return { mode, youWhite: colour === 'white', level: parseInt($('playLevel').value, 10) || 0,
      speed: $('playSpeed').value, autoFlip: $('playAutoFlip').checked };
  }

  function savedGame() {
    try {
      const s = JSON.parse(recall('playGame') || 'null');
      return s && s.settings && Array.isArray(s.moves) ? s : null;
    } catch { return null; }
  }

  function refreshResume() {
    const s = savedGame();
    const btn = $('btnPlayResume');
    btn.hidden = !(s && s.moves.length && !s.over);
  }

  function syncModeOptions() {
    const computer = $('playMode').value === 'computer';
    const onlineChosen = !computer && $('playWhere').value === 'online';
    const joining = onlineChosen && $('playOnlineDo').value === 'join';
    const demoChosen = !computer && $('playWhere').value === 'demo';
    for (const id of ['playLevelRow', 'playLevel', 'playSpeedRow', 'playSpeed']) $(id).hidden = !computer;
    for (const id of ['playColourRow', 'playColourSeg']) $(id).hidden = joining || (!computer && !onlineChosen);
    $('playWhereChoice').hidden = computer;
    // show which card / colour is picked
    for (const b of document.querySelectorAll('#playWhereChoice .choice')) {
      const on = b.dataset.where === $('playWhere').value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on);
    }
    for (const b of document.querySelectorAll('#playColourSeg button')) {
      const on = b.dataset.colour === $('playColour').value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on);
    }
    $('playOnlineSeg').hidden = !onlineChosen;
    for (const b of document.querySelectorAll('#playOnlineSeg button')) {
      const on = b.dataset.do === $('playOnlineDo').value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on);
    }
    for (const id of ['playNameRow', 'playName']) $(id).hidden = !onlineChosen;
    for (const id of ['playLinkRow', 'playLink']) $(id).hidden = !joining;
    $('btnPlayStart').textContent = joining ? 'Join game' : onlineChosen ? 'Create game link' : demoChosen ? 'Open demo board' : 'Start game';
    $('btnPlayResume').classList.toggle('force-hidden', onlineChosen || demoChosen);
    $('playOnlineError').textContent = '';
    store('playWhere', $('playWhere').value);
    store('playName', $('playName').value.trim());
    store('playSpeed', $('playSpeed').value);
    $('playAutoFlipRow').hidden = computer || onlineChosen || demoChosen;
    store('playAutoFlip', $('playAutoFlip').checked ? '1' : '0');
    store('playMode', $('playMode').value);
    store('playLevel', $('playLevel').value);
    store('playColour', $('playColour').value);
  }

  $('playLevel').innerHTML = LEVELS.map((l, i) => `<option value="${i}">${i + 1} · ${l.name}</option>`).join('');
  $('playMode').value = recall('playMode') || 'computer';
  $('playLevel').value = recall('playLevel') || '2';
  $('playColour').value = recall('playColour') || 'white';
  $('playSpeed').value = recall('playSpeed') || 'normal';
  $('playAutoFlip').checked = recall('playAutoFlip') !== '0';
  $('playWhere').value = recall('playWhere') || 'online';
  $('playName').value = recall('playName') || recall('user-chesscom') || recall('user-lichess') || '';
  syncModeOptions();
  for (const id of ['playMode', 'playLevel', 'playColour', 'playSpeed', 'playAutoFlip', 'playWhere', 'playName']) $(id).onchange = syncModeOptions;
  // the cards and colour buttons just set the hidden selects
  for (const b of document.querySelectorAll('#playWhereChoice .choice')) {
    b.onclick = () => { $('playWhere').value = b.dataset.where; syncModeOptions(); };
  }
  for (const b of document.querySelectorAll('#playColourSeg button')) {
    b.onclick = () => { $('playColour').value = b.dataset.colour; syncModeOptions(); };
  }
  for (const b of document.querySelectorAll('#playOnlineSeg button')) {
    b.onclick = () => {
      $('playOnlineDo').value = b.dataset.do;
      syncModeOptions();
      // ready to paste (not on touch screens, where this would pop up the keyboard)
      if (b.dataset.do === 'join' && matchMedia('(pointer: fine)').matches) $('playLink').focus();
    };
  }
  $('playLink').oninput = () => { $('playOnlineError').textContent = ''; };
  $('playLink').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); joinFromLink(); } };
  // speed can also be changed during a game
  $('playSpeedLive').onchange = () => {
    if (settings) { settings.speed = $('playSpeedLive').value; save(); }
    $('playSpeed').value = $('playSpeedLive').value;
    store('playSpeed', $('playSpeedLive').value);
  };

  $('btnPlayStart').onclick = () => {
    if ($('playMode').value === 'friend' && $('playWhere').value === 'demo') { openDemo?.(); return; }
    const s = readSettings();
    if (s.mode === 'online' && $('playOnlineDo').value === 'join') joinFromLink();
    else if (s.mode === 'online') createOnline($('playColour').value === 'random' ? 'random' : s.youWhite ? 'w' : 'b');
    else start(s);
  };
  $('btnPlayResume').onclick = () => {
    const s = savedGame();
    if (s) start(s.settings, s.moves, s.over);
  };
  $('btnPlayUndo').onclick = undo;
  $('btnPlayHint').onclick = showHint;
  $('btnPlayFlip').onclick = () => { flip = !flip; renderBoard(); };
  $('btnPlayAutoFlip').onclick = () => {
    if (!settings || settings.mode !== 'friend') return;
    settings.autoFlip = !autoFlipOn();
    $('playAutoFlip').checked = settings.autoFlip;
    store('playAutoFlip', settings.autoFlip ? '1' : '0');
    save();
    faceSideToMove();
    renderPanel();
  };
  $('btnPlayFirst').onclick = () => goToPly(0);
  $('btnPlayPrev').onclick = () => goToPly(shownPly() - 1);
  $('btnPlayNext').onclick = () => goToPly(shownPly() + 1);
  $('btnPlayLast').onclick = () => goToPly(plies());
  document.addEventListener('keydown', (e) => {
    if (!game || $('play').hidden || e.target.matches('input, textarea, select')) return;
    const keys = {
      ArrowLeft: () => goToPly(shownPly() - 1), ArrowRight: () => goToPly(shownPly() + 1),
      Home: () => goToPly(0), End: () => goToPly(plies()),
      f: () => { flip = !flip; renderBoard(); }, F: () => { flip = !flip; renderBoard(); },
      Escape: () => { selected = null; drawings = { arrows: [], marks: [] }; renderBoard(); },
    };
    if (keys[e.key]) { keys[e.key](); e.preventDefault(); }
  });
  setupDrawing();
  $('btnPlayResign').onclick = resign;
  $('btnPlayDraw').onclick = agreeDraw;
  $('btnPlayAnalyse').onclick = analyse;
  $('btnPlayNew').onclick = () => {
    if (online()) { if (over) net.conn.send({ t: 'rematch' }); return; }
    start(settings && settings.mode !== 'online' ? settings : readSettings());
  };
  setupPointer();

  return {
    refreshResume,
    // called after a page refresh if a game was in progress
    resume() {
      const s = savedGame();
      if (!s) return false;
      start(s.settings, s.moves, s.over);
      return true;
    },
    rerender() { if (game) render(); },
    toLive() { if (game) goToPly(plies()); },
    stopThinking() { thinkToken++; thinking = false; },
    joinOnline,
    // leaving the Play screen: close the online connection (the link still works later)
    leave() {
      if (online()) { leaveOnline(); game = null; settings = null; }
    },
    isActive: () => !!game,
  };
}
