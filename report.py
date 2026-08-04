import json
import math

import chess

# (max centipawn loss for this label, label, colour used in the GUI)
CLASSIFICATIONS = [
    (10, "Best", "#6f9a3d"),
    (25, "Excellent", "#4f9a94"),
    (50, "Good", "#6ba5c9"),
    (100, "Inaccuracy", "#e0c04a"),
    (200, "Mistake", "#e0912f"),
    (float("inf"), "Blunder", "#d64545"),
]

CLASS_COLORS = {label: color for _, label, color in CLASSIFICATIONS}


def classify(cp_loss):
    for threshold, label, _ in CLASSIFICATIONS:
        if cp_loss <= threshold:
            return label


def accuracy_from_acpl(acpl):
    """Rough accuracy % estimate from average centipawn loss."""
    return max(0.0, min(100.0, 103.1668 * math.exp(-0.04354 * acpl) - 3.1669))


def analyse_game(engine, game, depth=15, verbose=True):
    """
    Walks the game move by move, evaluating every resulting position.

    Returns a list of position dicts:
        index 0     -> starting position
        index i > 0 -> position after the i-th ply
    """
    board = game.board()
    positions = []

    prev = engine.analyse_position(board, depth=depth)
    positions.append({
        "ply": 0,
        "move_number": 0,
        "color": None,
        "san": None,
        "fen": board.fen(),
        "from_sq": None,
        "to_sq": None,
        "cp": prev["cp"],
        "display": prev["display"],
        "cp_loss": 0,
        "label": None,
        "best_alt": None,
    })

    for ply, move in enumerate(game.mainline_moves(), start=1):
        mover_white = board.turn == chess.WHITE
        move_number = board.fullmove_number
        san_played = board.san(move)
        best_san = board.san(prev["best_move"]) if prev["best_move"] else None
        from_sq = chess.square_name(move.from_square)
        to_sq = chess.square_name(move.to_square)

        board.push(move)
        curr = engine.analyse_position(board, depth=depth)

        if mover_white:
            cp_loss = max(0, prev["cp"] - curr["cp"])
        else:
            cp_loss = max(0, curr["cp"] - prev["cp"])

        label = classify(cp_loss)
        best_alt = best_san if best_san != san_played else None

        positions.append({
            "ply": ply,
            "move_number": move_number,
            "color": "White" if mover_white else "Black",
            "san": san_played,
            "fen": board.fen(),
            "from_sq": from_sq,
            "to_sq": to_sq,
            "cp": curr["cp"],
            "display": curr["display"],
            "cp_loss": cp_loss,
            "label": label,
            "best_alt": best_alt,
        })

        if verbose:
            print(f"  Move {move_number} ({'White' if mover_white else 'Black'}): "
                  f"{san_played:<8} eval {curr['display']:>8}  [{label}]")

        prev = curr

    return positions


def summarise(positions):
    summary = {}
    for color in ("White", "Black"):
        moves = [p for p in positions if p["color"] == color]
        if not moves:
            continue
        acpl = sum(p["cp_loss"] for p in moves) / len(moves)
        counts = {}
        for p in moves:
            counts[p["label"]] = counts.get(p["label"], 0) + 1
        summary[color] = {
            "accuracy": round(accuracy_from_acpl(acpl), 1),
            "acpl": round(acpl, 1),
            "counts": counts,
        }
    return summary


def print_console_report(positions):
    summary = summarise(positions)

    print("\n" + "=" * 60)
    print("GAME REPORT")
    print("=" * 60)

    for color, stats in summary.items():
        print(f"\n{color}")
        print(f"  Accuracy (est.):      {stats['accuracy']}%")
        print(f"  Avg centipawn loss:   {stats['acpl']}")
        for _, label, _ in CLASSIFICATIONS:
            if label in stats["counts"]:
                print(f"  {label:<12} {stats['counts'][label]}")

    blunders = sorted(
        [p for p in positions if p.get("label") in ("Mistake", "Blunder")],
        key=lambda p: p["cp_loss"],
        reverse=True,
    )

    if blunders:
        print("\nNotable mistakes / blunders:")
        for p in blunders[:10]:
            best = f" (best: {p['best_alt']})" if p["best_alt"] else ""
            print(f"  Move {p['move_number']} ({p['color']}): {p['san']}{best} "
                  f"— lost {p['cp_loss']} cp [{p['label']}]")


def generate_html_report(positions, game, output_path="game_review.html"):
    """Writes a self-contained HTML file with a clickable move-by-move board viewer."""
    summary = summarise(positions)
    headers = game.headers

    data = {
        "white": headers.get("White", "White"),
        "black": headers.get("Black", "Black"),
        "result": headers.get("Result", "*"),
        "event": headers.get("Event", ""),
        "date": headers.get("Date", ""),
        "positions": positions,
        "summary": summary,
        "colors": CLASS_COLORS,
    }

    html = _HTML_TEMPLATE.replace("__DATA__", json.dumps(data))

    with open(output_path, "w", encoding="utf-8") as f:
        f.write(html)

    return output_path


_HTML_TEMPLATE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Game Review</title>
<style>
  :root {
    --bg: #262421;
    --panel: #302e2b;
    --panel-light: #3c3a36;
    --text: #e8e6e3;
    --muted: #9b9895;
    --accent: #81b64c;
    --light-sq: #f0d9b5;
    --dark-sq: #b58863;
    --lastmove: rgba(255, 255, 0, 0.35);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, Segoe UI, Roboto, Arial, sans-serif;
    display: flex;
    justify-content: center;
    padding: 24px;
  }
  .app {
    display: flex;
    gap: 20px;
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .board-wrap {
    display: flex;
    gap: 8px;
  }
  .eval-bar {
    width: 22px;
    height: 512px;
    background: #1a1a1a;
    border-radius: 3px;
    position: relative;
    overflow: hidden;
    border: 1px solid #000;
  }
  .eval-fill {
    position: absolute;
    bottom: 0;
    left: 0;
    width: 100%;
    background: #f5f5f5;
    transition: height 0.2s ease;
  }
  .eval-label {
    position: absolute;
    bottom: 2px;
    left: 0;
    width: 100%;
    text-align: center;
    font-size: 10px;
    font-weight: 700;
    color: #333;
    z-index: 2;
  }
  .board {
    display: grid;
    grid-template-columns: repeat(8, 64px);
    grid-template-rows: repeat(8, 64px);
    width: 512px;
    height: 512px;
    border: 2px solid #1a1a1a;
    border-radius: 3px;
    overflow: hidden;
  }
  .sq {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .sq.light { background: var(--light-sq); }
  .sq.dark { background: var(--dark-sq); }
  .sq.lastmove::before {
    content: "";
    position: absolute;
    inset: 0;
    background: var(--lastmove);
  }
  .piece {
    font-size: 46px;
    line-height: 1;
    z-index: 1;
    user-select: none;
  }
  .white-piece { color: #fbfbfb; text-shadow: 0 0 1px #000, 0 0 2px #000; }
  .black-piece { color: #1a1a1a; text-shadow: 0 0 1px #999; }
  .coord {
    position: absolute;
    font-size: 10px;
    font-weight: 700;
    color: rgba(0,0,0,0.35);
    z-index: 1;
  }
  .rank-label { top: 2px; left: 3px; }
  .file-label { bottom: 2px; right: 3px; }
  .move-badge {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 800;
    color: #111;
    border: 2px solid #1e1e1e;
    z-index: 3;
    box-shadow: 0 1px 3px rgba(0,0,0,0.6);
  }

  .side-panel {
    width: 320px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .header-info {
    background: var(--panel);
    border-radius: 6px;
    padding: 10px 14px;
    font-size: 14px;
  }
  .header-info .vs { color: var(--muted); }
  .caption {
    background: var(--panel);
    border-radius: 6px;
    padding: 12px 14px;
    min-height: 50px;
    font-size: 15px;
  }
  .caption .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 700;
    color: #111;
    margin-left: 6px;
  }
  .caption .alt {
    margin-top: 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .controls {
    display: flex;
    gap: 8px;
    justify-content: center;
  }
  .controls button {
    flex: 1;
    background: var(--panel-light);
    color: var(--text);
    border: none;
    border-radius: 6px;
    padding: 10px 0;
    font-size: 16px;
    cursor: pointer;
  }
  .controls button:hover { background: var(--accent); color: #111; }
  .movelist {
    background: var(--panel);
    border-radius: 6px;
    padding: 8px;
    height: 260px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .movepair {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 4px;
    border-radius: 4px;
  }
  .movenum { color: var(--muted); font-size: 13px; width: 26px; }
  .movesan {
    cursor: pointer;
    padding: 2px 8px;
    border-radius: 4px;
    font-size: 14px;
  }
  .movesan:hover { background: var(--panel-light); }
  .movesan.active { background: var(--accent); color: #111; font-weight: 700; }
  .summary {
    display: flex;
    gap: 10px;
  }
  .summary-card {
    flex: 1;
    background: var(--panel);
    border-radius: 6px;
    padding: 10px 12px;
  }
  .summary-card h3 { margin: 0 0 6px; font-size: 14px; }
  .summary-card .accuracy { font-size: 20px; font-weight: 700; color: var(--accent); }
  .summary-card .acpl { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .count-row { display: flex; justify-content: space-between; font-size: 12px; padding: 1px 0; }
</style>
</head>
<body>

<div class="app">
  <div class="board-wrap">
    <div class="eval-bar">
      <div class="eval-fill" id="evalFill"></div>
      <div class="eval-label" id="evalLabel">0.0</div>
    </div>
    <div class="board" id="board"></div>
  </div>

  <div class="side-panel">
    <div class="header-info" id="headerInfo"></div>
    <div class="caption" id="caption"></div>
    <div class="controls">
      <button id="btnFirst" title="First (Home)">&#171;</button>
      <button id="btnPrev" title="Previous (&larr;)">&#8249;</button>
      <button id="btnNext" title="Next (&rarr;)">&#8250;</button>
      <button id="btnLast" title="Last (End)">&#187;</button>
    </div>
    <div class="movelist" id="moveList"></div>
    <div class="summary" id="summary"></div>
  </div>
</div>

<script>
const DATA = __DATA__;
const positions = DATA.positions;
const FILES = ['a','b','c','d','e','f','g','h'];
const PIECES = { p: '♟', r: '♜', n: '♞', b: '♝', q: '♛', k: '♚' };
const LABEL_SYMBOLS = {
  'Best': '✓',
  'Excellent': '✓',
  'Good': '✓',
  'Inaccuracy': '?!',
  'Mistake': '?',
  'Blunder': '??'
};

let idx = 0;

function fenToBoard(fen) {
  const rows = fen.split(' ')[0].split('/');
  const board = [];
  for (const row of rows) {
    const cells = [];
    for (const ch of row) {
      if (/\d/.test(ch)) {
        for (let i = 0; i < parseInt(ch, 10); i++) cells.push(null);
      } else {
        cells.push(ch);
      }
    }
    board.push(cells);
  }
  return board;
}

function squareToRC(sq) {
  const file = FILES.indexOf(sq[0]);
  const rank = parseInt(sq[1], 10);
  return [8 - rank, file];
}

function renderBoard(pos) {
  const board = fenToBoard(pos.fen);
  const boardEl = document.getElementById('board');
  boardEl.innerHTML = '';
  const lastFromRC = pos.from_sq ? squareToRC(pos.from_sq) : null;
  const lastToRC = pos.to_sq ? squareToRC(pos.to_sq) : null;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const sq = document.createElement('div');
      const isLight = (r + c) % 2 === 0;
      sq.className = 'sq ' + (isLight ? 'light' : 'dark');
      if ((lastFromRC && r === lastFromRC[0] && c === lastFromRC[1]) ||
          (lastToRC && r === lastToRC[0] && c === lastToRC[1])) {
        sq.classList.add('lastmove');
      }
      const piece = board[r][c];
      if (piece) {
        const span = document.createElement('span');
        span.className = 'piece ' + (piece === piece.toUpperCase() ? 'white-piece' : 'black-piece');
        span.textContent = PIECES[piece.toLowerCase()];
        sq.appendChild(span);
      }
      if (lastToRC && r === lastToRC[0] && c === lastToRC[1] && pos.label) {
        const badge = document.createElement('span');
        badge.className = 'move-badge';
        badge.style.background = DATA.colors[pos.label] || '#888';
        badge.textContent = LABEL_SYMBOLS[pos.label] || '';
        badge.title = pos.label;
        sq.appendChild(badge);
      }
      if (c === 0) {
        const lbl = document.createElement('span');
        lbl.className = 'coord rank-label';
        lbl.textContent = 8 - r;
        sq.appendChild(lbl);
      }
      if (r === 7) {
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
  const pct = 50 + 50 * Math.tanh(pos.cp / 350);
  const whitePct = Math.max(2, Math.min(98, pct));
  document.getElementById('evalFill').style.height = whitePct + '%';
  document.getElementById('evalLabel').textContent = pos.display;
}

function renderCaption(pos) {
  const cap = document.getElementById('caption');
  if (pos.ply === 0) {
    cap.innerHTML = '<strong>Starting position</strong>';
    return;
  }
  const dot = pos.color === 'White' ? (pos.move_number + '.') : (pos.move_number + '...');
  let html = '<strong>' + dot + ' ' + pos.san + '</strong>';
  if (pos.label) {
    const color = DATA.colors[pos.label] || '#888';
    html += '<span class="badge" style="background:' + color + '">' + pos.label + '</span>';
  }
  if (pos.best_alt) {
    html += '<div class="alt">Best was ' + pos.best_alt + '</div>';
  }
  cap.innerHTML = html;
}

function highlightMove() {
  const prevActive = document.querySelector('.movesan.active');
  if (prevActive) prevActive.classList.remove('active');
  const el = document.querySelector('.movesan[data-idx="' + idx + '"]');
  if (el) {
    el.classList.add('active');
    el.scrollIntoView({ block: 'nearest' });
  }
}

function update() {
  const pos = positions[idx];
  renderBoard(pos);
  renderEval(pos);
  renderCaption(pos);
  highlightMove();
}

function goTo(i) {
  idx = Math.max(0, Math.min(positions.length - 1, i));
  update();
}

function buildMoveList() {
  const el = document.getElementById('moveList');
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
    if (p.label && p.label !== 'Best') {
      span.style.color = DATA.colors[p.label];
    }
    span.title = p.label || '';
    span.onclick = () => goTo(i);
    row.appendChild(span);
  }
}

function buildSummary() {
  const el = document.getElementById('summary');
  el.innerHTML = '';
  ['White', 'Black'].forEach((color) => {
    const s = DATA.summary[color];
    if (!s) return;
    const card = document.createElement('div');
    card.className = 'summary-card';
    let counts = '';
    for (const label in s.counts) {
      counts += '<div class="count-row"><span style="color:' + (DATA.colors[label] || '#ccc') + '">' +
        label + '</span><span>' + s.counts[label] + '</span></div>';
    }
    card.innerHTML = '<h3>' + color + '</h3><div class="accuracy">' + s.accuracy +
      '% accuracy</div><div class="acpl">ACPL ' + s.acpl + '</div>' + counts;
    el.appendChild(card);
  });
}

function buildHeader() {
  const el = document.getElementById('headerInfo');
  el.innerHTML = '<strong>' + DATA.white + '</strong> <span class="vs">vs</span> <strong>' +
    DATA.black + '</strong><br><span class="vs">' + (DATA.event || '') + ' ' +
    (DATA.date || '') + ' &middot; ' + DATA.result + '</span>';
}

document.getElementById('btnFirst').onclick = () => goTo(0);
document.getElementById('btnPrev').onclick = () => goTo(idx - 1);
document.getElementById('btnNext').onclick = () => goTo(idx + 1);
document.getElementById('btnLast').onclick = () => goTo(positions.length - 1);

document.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') goTo(idx - 1);
  if (e.key === 'ArrowRight') goTo(idx + 1);
  if (e.key === 'Home') goTo(0);
  if (e.key === 'End') goTo(positions.length - 1);
});

buildHeader();
buildMoveList();
buildSummary();
update();
</script>
</body>
</html>
"""
