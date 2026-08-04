# Chess Analyser

A small tool that pulls a game straight from your Chess.com account, runs it through Stockfish move by move, and produces a console report plus an interactive, chess.com-style HTML review board. No more manually downloading/uploading PGN files.

## Features

- Fetches your recent games directly from Chess.com (via their public API) given just your username — pick one from a numbered list, or grab the most recent automatically.
- Can still analyse a local `.pgn` file if you pass `--pgn path/to/file.pgn`.
- Analyses every position with Stockfish (configurable search depth).
- Classifies each move as Best / Excellent / Good / Inaccuracy / Mistake / Blunder based on centipawn loss.
- Prints a console summary: accuracy estimate, average centipawn loss, move-quality counts, and the worst mistakes/blunders per side.
- Generates a self-contained `game_review.html` file — no server needed, just opens in your browser automatically. It includes:
  - A board with an eval bar and last-move highlighting.
  - A colored badge on the moved piece's square (✓ good, ?! inaccuracy, ? mistake, ?? blunder).
  - A clickable, color-coded move list.
  - First / Previous / Next / Last controls, plus arrow-key navigation.
  - A caption showing the engine's suggested best move when you played something else.
  - Per-side accuracy and move-count summary cards.

## Requirements

- Python 3.9+
- [python-chess](https://pypi.org/project/chess/) (`pip install chess`)
- [requests](https://pypi.org/project/requests/) (`pip install requests`)
- A local [Stockfish](https://stockfishchess.org/download/) executable

## Project Structure

| File | Purpose |
|---|---|
| `main.py` | Entry point — fetches the game, wires everything together, runs the analysis. |
| `chesscom.py` | Client for the Chess.com public API — lists your recent games and returns their PGN. |
| `engine.py` | Thin wrapper around Stockfish (UCI) via `python-chess`. Returns best move, evaluation, and a display string per position. |
| `pgn_reader.py` | Loads a game from a `.pgn` file, or parses one from a raw PGN string (used for games fetched from Chess.com). |
| `report.py` | Move classification, console report, and the HTML viewer generator/template. |

## Setup

1. Install dependencies:
   ```
   pip install chess requests
   ```
2. Download Stockfish and note the path to the executable.
3. Open `main.py` and set:
   ```python
   STOCKFISH_PATH = r"C:\path\to\stockfish.exe"
   ```
4. (Optional) Adjust `DEPTH` in `main.py` — higher is more accurate but slower. Default is 15.

## Usage

**Analyse a game from Chess.com:**
```
python main.py your_chesscom_username
```
(or just run `python main.py` and it'll prompt you for a username)

You'll see a numbered list of your recent games — pick one, or hit Enter to grab the most recent.

**Analyse a local PGN file instead:**
```
python main.py --pgn path/to/game.pgn
```

Either way, this will:
1. Print move-by-move analysis and a summary report to the console.
2. Write `game_review.html` next to the script.
3. Open that file automatically in your default browser.

## Move Classification Thresholds

| Label | Centipawn loss |
|---|---|
| Best | 0–10 |
| Excellent | 11–25 |
| Good | 26–50 |
| Inaccuracy | 51–100 |
| Mistake | 101–200 |
| Blunder | 200+ |

## Known Limitation

The accuracy % is a rough estimate derived from average centipawn loss. Because centipawn values near forced mates can spike very high, a single mate-related swing can disproportionately drag a game's accuracy down. This hasn't been fixed yet — treat the accuracy number as a rough signal, not a precise score.
