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
| `config.py` | Remembers your Stockfish path in a `config.json` next to the app (asks once, on first run). |
| `requirements.txt` | Python dependencies. |
| `build.bat` | One-command script to package the app into a standalone Windows `.exe`. |

## Setup

1. Install dependencies:
   ```
   pip install -r requirements.txt
   ```
2. Download Stockfish (stockfishchess.org/download) — you don't need to put it anywhere specific, or edit any file. The first time you run the app it'll ask for the path once and remember it.
3. (Optional) Adjust `DEPTH` in `main.py` — higher is more accurate but slower. Default is 15.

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

## Building a standalone .exe

You can package this into a single `ChessAnalyser.exe` that runs without Python installed, using [PyInstaller](https://pyinstaller.org/). This has to be built on Windows — PyInstaller doesn't cross-compile, so a `.exe` can't be produced from a non-Windows machine.

1. Make sure `requirements.txt` is installed.
2. **(Optional, for a fully standalone exe)** Copy your Stockfish executable into this project folder and rename it to exactly `stockfish.exe`. `build.bat` will detect it and embed it directly into `ChessAnalyser.exe` — no separate download or setup needed on whatever machine runs it afterward.
3. Run `build.bat` (double-click it, or run it from a terminal in this folder).
4. It installs PyInstaller, builds the exe, and drops it at `dist\ChessAnalyser.exe`.

Copy `ChessAnalyser.exe` anywhere you like — Desktop, a USB stick, wherever. Double-click it (or run `ChessAnalyser.exe your_username` from a terminal).

- If you embedded `stockfish.exe` in step 2, it just works immediately — nothing to configure.
- If you didn't, the first run asks for your Stockfish path once and saves it to a `config.json` it creates next to itself; every run after that just works. (Or drop a `stockfish.exe` next to `ChessAnalyser.exe` instead — it's picked up automatically without a rebuild.)

`game_review.html` is written to the same folder as the exe.

Note: Stockfish is licensed under GPLv3. Embedding your own copy for personal use is fine; if you ever hand the exe to someone else, keep Stockfish's license text/attribution with it (see [stockfishchess.org](https://stockfishchess.org/) for details).

## Known Limitation

The accuracy % is a rough estimate derived from average centipawn loss. Because centipawn values near forced mates can spike very high, a single mate-related swing can disproportionately drag a game's accuracy down. This hasn't been fixed yet — treat the accuracy number as a rough signal, not a precise score.

## Website version (`docs/`)

The `docs/` folder is a browser-only version of the analyser: no Python, no
server. Games come from the public Chess.com / Lichess APIs (or a pasted PGN)
and are analysed by [Stockfish.js](https://github.com/nmrugg/stockfish.js)
running in the visitor's browser.

**Publish it with GitHub Pages:** push the `docs/` folder, then on GitHub go to
*Settings → Pages → Build and deployment*, choose *Deploy from a branch*,
branch `main`, folder `/docs`, and save. After a minute the site is live at
`https://<your-username>.github.io/Chess_analyser/`.

**Try it locally:** `python -m http.server --directory docs` and open
http://localhost:8000 (opening `index.html` directly from disk won't work,
because browsers block the engine's Web Worker on `file://` pages).

Stockfish.js is GPLv3 (see `docs/engine/COPYING-stockfish.txt`);
chess.js is BSD-2-Clause (see `docs/vendor/LICENSE-chess.js.txt`).
