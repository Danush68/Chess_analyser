# Chess Analyser

**Free Stockfish analysis of your Chess.com & Lichess games — right in your browser.**

**Live site: [danushchess.de](https://danushchess.de)**

![Chess Analyser](docs/og-image.jpg)

## Features

- **Game review** for Chess.com and Lichess games (by username) or any pasted PGN
  - Accuracy, best moves and labels for every move: Brilliant, Great, Book, Best, Very good, Good,
    Tricky, Inaccuracy, Mistake, Miss, Blunder
  - Game rating: an estimate of how strongly each player played in that game (`docs/rating.js` explains the formula)
  - Opening names from the Lichess opening database
  - Eval bar, best-move arrow, "Best was …" hints
- **Stats page** — your whole history split by Bullet / Blitz / Rapid / Daily: rating chart, results as White and
  Black, how games end, openings, and whether long sessions or losing streaks hurt your results
- **Clocks** on the board and the time spent on every move (Chess.com and Lichess games)
- **Try your own lines** — move pieces on the board and the engine evaluates them live
- **Practise vs the computer** — 8 levels, hints, undo
- **Play a friend** — online by creating a game link or entering one to join (moves appear instantly, rematch, draw offers,
  reconnects after a refresh), or on the same device
  (games here never affect your Chess.com/Lichess rating)
- **Phone view and PC view** — phones get an edge-to-edge board with the buttons at the bottom of the screen
  (and a side-by-side layout when held sideways); the site picks the view by itself
- Ratings and game counts, paged game list ("Load more"), arrows & highlights (right-click),
  board flipping, move sounds
- Analysis runs in your browser: no sign-up, no tracking. Only online games use a small server part

## How it works

| Part | What it does |
|---|---|
| `docs/` | The website (plain HTML/CSS/JavaScript, no build step) |
| `docs/engine/` | [Stockfish.js](https://github.com/nmrugg/stockfish.js) (WebAssembly), runs in a Web Worker |
| `docs/vendor/chess.js` | [chess.js](https://github.com/jhlywa/chess.js) for move rules and PGN parsing |
| `docs/icons.js` | The icons: [Lucide](https://lucide.dev) line icons (no emojis on the site) |
| `docs/showcase.js` | The example game playing on the start page |
| `docs/fonts/` | Gabarito and Figtree (SIL Open Font License) |
| `docs/openings.json` | Opening positions from [lichess-org/chess-openings](https://github.com/lichess-org/chess-openings) |
| `src/index.js` | Server part for online games: one Cloudflare Durable Object per game passes the moves between the players |
| `wrangler.jsonc` | Cloudflare settings: publishes `docs/` and the server part |

Games come from the public [Chess.com Published-Data API](https://www.chess.com/news/view/published-data-api)
and the [Lichess API](https://lichess.org/api). Chess.com publishes finished games with a delay of up to ~12 hours.

### Run the website locally

```
python -m http.server --directory docs
```
Then open <http://localhost:8000>. (Opening `index.html` directly from disk doesn't work —
browsers block the engine on `file://` pages.) Online games need the server part too; to test those
locally run `npx wrangler dev` in the repo folder and open <http://localhost:8787>.

### Deployment

The site is hosted on Cloudflare Workers (static assets plus a small Worker for online games).
Every push to `main` is published automatically, using `wrangler.jsonc`.

## Desktop / Python version

The original version: a Python script that analyses a game with a local Stockfish and
writes a `game_review.html` report.

| File | Purpose |
|---|---|
| `main.py` | Entry point: `python main.py <chess.com username>` or `python main.py <username> --pgn game.pgn` |
| `chesscom.py` | Fetches your latest Chess.com game |
| `pgn_reader.py` | Loads a game from a PGN file |
| `engine.py` | Runs Stockfish on every position |
| `report.py` | Builds the HTML report |
| `config.py` | Remembers your Stockfish path in `config.json` (asked once on first run) |
| `build.bat`, `ChessAnalyser.spec` | Build a standalone `ChessAnalyser.exe` with PyInstaller |

```
pip install -r requirements.txt
python main.py YourChessComName
```

You need a Stockfish binary from [stockfishchess.org](https://stockfishchess.org/download/).

## Credits & licences

- **Stockfish / Stockfish.js** — GPLv3 (`docs/engine/COPYING-stockfish.txt`)
- **chess.js** — BSD-2-Clause (`docs/vendor/LICENSE-chess.js.txt`)
- **Pieces:** the classic "cburnett" set by Colin M.L. Burnett, from Lichess (GPLv2+), see `docs/pieces/LICENSES.md`
- **Opening data** — lichess-org/chess-openings (CC0)
- This project's own code is licensed under **GPLv3** (see `LICENSE`).

## Support

If you enjoy it: [paypal.me/DanushVenkatesh](https://paypal.me/DanushVenkatesh)
