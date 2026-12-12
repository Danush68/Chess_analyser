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


# Evaluations are capped at +/-10 pawns. Beyond that the game is decided, and
# mate scores (stored as +/-100000) would otherwise wreck the averages.
EVAL_CAP = 1000


def clamp_cp(cp):
    return max(-EVAL_CAP, min(EVAL_CAP, cp))


def win_percent(cp):
    """White's winning chance (0-100) for an eval in centipawns (Lichess model)."""
    cp = clamp_cp(cp)
    return 50 + 50 * (2 / (1 + math.exp(-0.00368208 * cp)) - 1)


def move_accuracy(win_before, win_after):
    """Accuracy (0-100) of one move, from the mover's winning chance before/after."""
    drop = max(0.0, win_before - win_after)
    acc = 103.1668100711649 * math.exp(-0.04354415386753951 * drop) - 3.166924740191411
    return max(0.0, min(100.0, acc + 1))  # +1 = Lichess's engine-uncertainty bonus


def _std_dev(xs):
    m = sum(xs) / len(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs))


def game_accuracies(positions):
    """
    Lichess-style game accuracy for each side.

    Each move gets an accuracy from how much winning chance it gave away.
    The game score is the average of (a) a mean weighted by how sharp the
    position was around that move and (b) the harmonic mean, which makes a
    few big blunders count properly.
    """
    wins = [win_percent(p["cp"]) for p in positions]
    n_moves = len(wins) - 1
    if n_moves < 1:
        return {}

    window = max(2, min(8, n_moves // 10))
    window = min(window, len(wins))
    windows = [wins[:window]] * (window - 2) + [
        wins[i:i + window] for i in range(len(wins) - window + 1)
    ]
    weights = [max(0.5, min(12.0, _std_dev(w))) for w in windows]

    per_side = {"White": [], "Black": []}
    for i in range(n_moves):
        white_moved = positions[i + 1]["color"] == "White"
        before, after = wins[i], wins[i + 1]
        if not white_moved:
            before, after = 100 - before, 100 - after
        weight = weights[i] if i < len(weights) else weights[-1]
        per_side["White" if white_moved else "Black"].append(
            (move_accuracy(before, after), weight))

    result = {}
    for color, items in per_side.items():
        if not items:
            continue
        weighted = sum(a * w for a, w in items) / sum(w for _, w in items)
        harmonic = len(items) / sum(1 / max(a, 1.0) for a, _ in items)
        result[color] = (weighted + harmonic) / 2
    return result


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

        before, after = clamp_cp(prev["cp"]), clamp_cp(curr["cp"])
        if mover_white:
            cp_loss = max(0, before - after)
        else:
            cp_loss = max(0, after - before)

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
    accuracies = game_accuracies(positions)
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
            "accuracy": round(accuracies.get(color, 0.0), 1),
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


def generate_html_report(positions, game, output_path="game_review.html", username=None):
    """Writes a self-contained HTML file with a clickable move-by-move board viewer.

    If `username` is given and that player had the black pieces, the board is
    drawn from Black's side so your own pieces are always at the bottom.
    """
    summary = summarise(positions)
    headers = game.headers
    black_name = headers.get("Black", "")
    flip = bool(username) and black_name.strip().lower() == username.strip().lower()

    data = {
        "white": headers.get("White", "White"),
        "black": headers.get("Black", "Black"),
        "result": headers.get("Result", "*"),
        "event": headers.get("Event", ""),
        "date": headers.get("Date", ""),
        "positions": positions,
        "summary": summary,
        "colors": CLASS_COLORS,
        "flip": flip,
    }

    html = _HTML_TEMPLATE.replace("__DATA__", json.dumps(data))
    html = html.replace("__PIECE_DEFS__", _PIECE_DEFS)

    with open(output_path, "w", encoding="utf-8") as f:
        f.write(html)

    return output_path


# Hand-drawn vector piece set (viewBox 0 0 45 45) with glossy gradient shading,
# styled to sit on a Chess.com-style green board (ivory pieces with a warm
# outline, charcoal pieces with a light rim, soft drop shadow under each base).
_GRADIENTS = (
    '<linearGradient id="wGrad" x1="0" y1="0" x2="0.15" y2="1">'
    '<stop offset="0%" stop-color="#ffffff"/>'
    '<stop offset="55%" stop-color="#f0ebe0"/>'
    '<stop offset="100%" stop-color="#d3cbb8"/>'
    '</linearGradient>'
    '<linearGradient id="bGrad" x1="0" y1="0" x2="0.15" y2="1">'
    '<stop offset="0%" stop-color="#6e6e6e"/>'
    '<stop offset="55%" stop-color="#3d3d3d"/>'
    '<stop offset="100%" stop-color="#1a1a1a"/>'
    '</linearGradient>'
    '<radialGradient id="shadowGrad" cx="50%" cy="50%" r="50%">'
    '<stop offset="0%" stop-color="#000000" stop-opacity="0.35"/>'
    '<stop offset="100%" stop-color="#000000" stop-opacity="0"/>'
    '</radialGradient>'
)

_PAWN = ('<ellipse cx="22.5" cy="40.5" rx="11" ry="2.2" fill="url(#shadowGrad)" stroke="none"/>'
         '<circle cx="22.5" cy="12.5" r="6.3"/>'
         '<path d="M17 19.5 C17 16.3 19 14.7 22.5 14.7 C26 14.7 28 16.3 28 19.5 L29.7 27 C30.2 29 29 30.5 27 30.5 '
         'L18 30.5 C16 30.5 14.8 29 15.3 27 Z"/>'
         '<path d="M13.5 34 C13.5 31.3 15.7 30.3 18 30.3 L27 30.3 C29.3 30.3 31.5 31.3 31.5 34 L32.7 37.3 L12.3 37.3 Z"/>'
         '<rect x="10.5" y="37.3" width="24" height="3.8" rx="1.6"/>')

_ROOK = ('<ellipse cx="22.5" cy="36" rx="12" ry="2.2" fill="url(#shadowGrad)" stroke="none"/>'
         '<path d="M12.5,18 L12.5,10.5 L17,10.5 L17,13.7 L20.2,13.7 L20.2,10.5 L24.8,10.5 L24.8,13.7 '
         'L28,13.7 L28,10.5 L32.5,10.5 L32.5,18 Z"/>'
         '<path d="M13.5,18 L31.5,18 L33,32.5 L12,32.5 Z"/>'
         '<rect x="10.5" y="32.5" width="24" height="4" rx="1.6"/>')

_KNIGHT = ('<ellipse cx="22" cy="36" rx="13" ry="2.2" fill="url(#shadowGrad)" stroke="none"/>'
           '<path d="M8.5,29 C7.5,24.5 9,20.3 12,17 C14,14.8 16.3,13 19,11.7 '
           'C18.6,10.3 19,8.8 20.3,7.8 C21.8,6.7 23.5,7.2 24.3,8.7 '
           'C27,8 29.8,8.8 32,11 C34,13 35.2,15.8 34.8,18.7 '
           'C36.3,20 36.5,22.2 35,23.7 C36,25 35.3,27 33.3,27.3 '
           'C32.3,25.8 30.3,25.7 29.2,27 C28.5,27.8 28.5,29 29.2,30 '
           'C26,30.8 22,30.8 18.7,30.2 L13.5,29 C11.3,28.6 9.7,28.8 8.5,29 Z"/>'
           '<path d="M13.5 34.3 C13.5 31.6 16 30.6 19 30.6 L28 30.6 C31.3 30.6 33.5 31.6 33.5 34.3 '
           'L34.7 37.3 L11.3 37.3 Z"/>'
           '<rect x="9.5" y="37.3" width="26" height="3.8" rx="1.6"/>')

_BISHOP = ('<ellipse cx="22.5" cy="34" rx="11.5" ry="2.2" fill="url(#shadowGrad)" stroke="none"/>'
           '<circle cx="22.5" cy="8.5" r="2.6"/>'
           '<ellipse cx="22.5" cy="13.3" rx="4.5" ry="1.6"/>'
           '<path d="M18,30.3 C15.7,25.8 15.7,19.5 19,15.3 C20.2,13.7 21.3,12.6 22.5,11.1 '
           'C23.7,12.6 24.8,13.7 26,15.3 C29.3,19.5 29.3,25.8 27,30.3 Z"/>'
           '<path d="M13.5 34 C13.5 31.3 15.7 30.3 18 30.3 L27 30.3 C29.3 30.3 31.5 31.3 31.5 34 L32.7 37.3 L12.3 37.3 Z"/>'
           '<rect x="10.5" y="37.3" width="24" height="3.8" rx="1.6"/>'
           '<path d="M18,20 L27,25.5" stroke-width="1.4" fill="none"/>')

_QUEEN = ('<ellipse cx="22.5" cy="36" rx="12" ry="2.2" fill="url(#shadowGrad)" stroke="none"/>'
          '<circle cx="12.7" cy="12.8" r="2.1"/><circle cx="18.3" cy="8.8" r="2.1"/>'
          '<circle cx="22.5" cy="7.2" r="2.1"/><circle cx="26.7" cy="8.8" r="2.1"/>'
          '<circle cx="32.3" cy="12.8" r="2.1"/>'
          '<path d="M14,16 L31,16 L28.7,21 C29.3,24.7 28.7,28.3 27,31.3 L18,31.3 '
          'C16.3,28.3 15.7,24.7 16.3,21 Z"/>'
          '<path d="M13.5 34 C13.5 31.3 15.7 30.3 18 30.3 L27 30.3 C29.3 30.3 31.5 31.3 31.5 34 L32.7 37.3 L12.3 37.3 Z"/>'
          '<rect x="10.5" y="37.3" width="24" height="3.8" rx="1.6"/>')

_KING = ('<ellipse cx="22.5" cy="36" rx="12" ry="2.2" fill="url(#shadowGrad)" stroke="none"/>'
         '<rect x="21.2" y="4.8" width="2.6" height="7.5" rx="1"/>'
         '<rect x="18.2" y="7.8" width="8.6" height="2.5" rx="1"/>'
         '<path d="M17,19.5 C17,16 18.9,14.3 22.5,14.3 C26.1,14.3 28,16 28,19.5 '
         'C30.2,23.2 30.2,27.3 27.8,31.3 L17.2,31.3 C14.8,27.3 14.8,23.2 17,19.5 Z"/>'
         '<path d="M16.2,23.5 L28.8,23.5" stroke-width="1.3" fill="none"/>'
         '<path d="M13.5 34 C13.5 31.3 15.7 30.3 18 30.3 L27 30.3 C29.3 30.3 31.5 31.3 31.5 34 L32.7 37.3 L12.3 37.3 Z"/>'
         '<rect x="10.5" y="37.3" width="24" height="3.8" rx="1.6"/>')

_KNIGHT_EYE = '<circle cx="16" cy="18.5" r="1.3" fill="#eee2c8"/>'

_PIECE_SHAPES = {"p": _PAWN, "r": _ROOK, "n": _KNIGHT, "b": _BISHOP, "q": _QUEEN, "k": _KING}

_WHITE_STYLE = 'fill="url(#wGrad)" stroke="#8c8468" stroke-width="0.9"'
_BLACK_STYLE = 'fill="url(#bGrad)" stroke="#0f0f0f" stroke-width="0.7"'


def _build_piece_defs():
    parts = [_GRADIENTS]
    for letter, shape in _PIECE_SHAPES.items():
        eye = _KNIGHT_EYE if letter == "n" else ""
        parts.append(
            f'<symbol id="w{letter}" viewBox="0 0 45 45">'
            f'<g {_WHITE_STYLE} stroke-linejoin="round" stroke-linecap="round">{shape}{eye}</g>'
            f'</symbol>'
        )
        parts.append(
            f'<symbol id="b{letter}" viewBox="0 0 45 45">'
            f'<g {_BLACK_STYLE} stroke-linejoin="round" stroke-linecap="round">{shape}{eye}</g>'
            f'</symbol>'
        )
    return "\n".join(parts)


_PIECE_DEFS = _build_piece_defs()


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
    --light-sq: #eeeed2;
    --dark-sq: #769656;
    --lastmove: rgba(255, 255, 51, 0.5);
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
    height: 532px;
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
    font-size: 9px;
    font-weight: 700;
    letter-spacing: -0.4px;
    white-space: nowrap;
    color: #333;
    z-index: 2;
  }
  .board {
    display: grid;
    grid-template-columns: repeat(8, 64px);
    grid-template-rows: repeat(8, 64px);
    width: 532px;
    height: 532px;
    border: 10px solid #1e1c19;
    border-radius: 6px;
    overflow: hidden;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.4);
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
  .piece-svg {
    width: 78%;
    height: 78%;
    z-index: 1;
    filter: drop-shadow(0 2px 1px rgba(0, 0, 0, 0.35));
    pointer-events: none;
  }
  .coord {
    position: absolute;
    font-size: 10px;
    font-weight: 700;
    z-index: 1;
  }
  .sq.light .coord { color: var(--dark-sq); }
  .sq.dark .coord { color: var(--light-sq); }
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
    line-height: 1.4;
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
    min-height: 1.4em;   /* keeps this line's space even when it's empty */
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

<svg width="0" height="0" style="position:absolute" aria-hidden="true">
<defs>
__PIECE_DEFS__
</defs>
</svg>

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
const SVG_NS = 'http://www.w3.org/2000/svg';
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

// When FLIP is true the board is shown from Black's side (Black at the bottom).
const FLIP = !!DATA.flip;

function renderBoard(pos) {
  const board = fenToBoard(pos.fen);
  const boardEl = document.getElementById('board');
  boardEl.innerHTML = '';
  const lastFromRC = pos.from_sq ? squareToRC(pos.from_sq) : null;
  const lastToRC = pos.to_sq ? squareToRC(pos.to_sq) : null;

  for (let vr = 0; vr < 8; vr++) {
    for (let vc = 0; vc < 8; vc++) {
      // vr/vc = position on screen; r/c = actual board square shown there
      const r = FLIP ? 7 - vr : vr;
      const c = FLIP ? 7 - vc : vc;
      const sq = document.createElement('div');
      const isLight = (r + c) % 2 === 0;
      sq.className = 'sq ' + (isLight ? 'light' : 'dark');
      if ((lastFromRC && r === lastFromRC[0] && c === lastFromRC[1]) ||
          (lastToRC && r === lastToRC[0] && c === lastToRC[1])) {
        sq.classList.add('lastmove');
      }
      const piece = board[r][c];
      if (piece) {
        const symId = (piece === piece.toUpperCase() ? 'w' : 'b') + piece.toLowerCase();
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('viewBox', '0 0 45 45');
        svg.setAttribute('class', 'piece-svg');
        const use = document.createElementNS(SVG_NS, 'use');
        use.setAttribute('href', '#' + symId);
        svg.appendChild(use);
        sq.appendChild(svg);
      }
      if (lastToRC && r === lastToRC[0] && c === lastToRC[1] && pos.label) {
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
  const pct = 50 + 50 * Math.tanh(pos.cp / 350);
  const whitePct = Math.max(2, Math.min(98, pct));
  const fill = document.getElementById('evalFill');
  fill.style.height = whitePct + '%';
  if (FLIP) {
    // White's share grows from the top when Black is at the bottom
    fill.style.top = '0';
    fill.style.bottom = 'auto';
  }

  // Put the number at the end of the bar belonging to the side that's ahead,
  // in a colour that shows up there: dark text on White's light fill,
  // light text on Black's dark background.
  const whiteAhead = pos.cp >= 0;
  const whiteEndAtBottom = !FLIP;
  const atBottom = whiteAhead ? whiteEndAtBottom : !whiteEndAtBottom;
  const lbl = document.getElementById('evalLabel');
  lbl.style.top = atBottom ? 'auto' : '2px';
  lbl.style.bottom = atBottom ? '2px' : 'auto';
  lbl.style.color = whiteAhead ? '#333' : '#f5f5f5';
  // Short form so it fits the narrow bar: "Mate in 3" -> "M3", "+1.35" -> "1.4"
  const m = /Mate in (-?\d+)/.exec(pos.display);
  lbl.textContent = m ? 'M' + Math.abs(m[1]) : Math.abs(pos.cp / 100).toFixed(1);
  lbl.title = pos.display;
}

function renderCaption(pos) {
  const cap = document.getElementById('caption');
  if (pos.ply === 0) {
    cap.innerHTML = '<strong>Starting position</strong><div class="alt"></div>';
    return;
  }
  const dot = pos.color === 'White' ? (pos.move_number + '.') : (pos.move_number + '...');
  let html = '<strong>' + dot + ' ' + pos.san + '</strong>';
  if (pos.label) {
    const color = DATA.colors[pos.label] || '#888';
    html += '<span class="badge" style="background:' + color + '">' + pos.label + '</span>';
  }
  // Always add the second line (empty when there's no better move) so the
  // box keeps the same height and nothing below it jumps.
  html += '<div class="alt">' + (pos.best_alt ? 'Best was ' + pos.best_alt : '') + '</div>';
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