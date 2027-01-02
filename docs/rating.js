// Game rating: an estimate of how strongly someone played in this one game.
//
// Chess.com shows one too but doesn't publish its formula, only the idea: compare the quality of
// your moves with what is expected at your rating, so that over many games it averages out near
// your real rating. This does the same with our own accuracy and ACPL:
//
//   change = SWING * (how unusual the game was - BASELINE) * (less for short games)
//   game rating = your rating + change, levelling off for extreme games
//
// "How unusual" is measured in standard deviations, the average of accuracy and ACPL, both on a
// log scale (half the usual errors counts as much as twice the usual errors).

// What is normal at a rating: [rating, ACPL, accuracy].
// ACPL: Chess.com rapid 10+0, from chessstats.gg/stats/rating-guide (read 2027-01-02).
// Accuracy: median Lichess accuracy (the formula this site uses) per rating, from about 2 million
// player-games (chess.com/forum/view/general/whats-a-good-accuracy-for-your-rating-i-checked-2-million-games),
// moved by eye to Chess.com's rating scale, which runs lower than Lichess's.
const NORMAL = [
  [100, 118, 78], [500, 84.1, 80.7], [1000, 66.2, 83.5], [1500, 55.9, 85.2], [2000, 46.1, 87.5], [2500, 30.4, 90],
];

// Fitted to Chess.com's own game ratings for one game so far (30 Dec 2026, Woldemariam21 vs
// Daaanush: 954 -> 800 and 975 -> 1750). More games with known game ratings should refine these.
const SWING = 980;          // rating points per standard deviation
const BASELINE = 0.47;      // Chess.com expects somewhat better play than the table says

// Our own guesses, not fitted:
const MOST_UP = 1200;       // the most a great game can add...
const MOST_DOWN = 0.6;      // ...and the most a bad one can cost, as a share of the rating
const SPREAD_ACPL = 0.6;    // how much ln(ACPL) varies from game to game
const SPREAD_ERROR = 0.75;  // the same for ln(100 - accuracy)
const SHORT_GAME = 10;      // at this many scored moves, a game counts half
const MIN_MOVES = 5;        // fewer scored (non-book) moves than this: no estimate
const MIN_ACPL = 5, MIN_ERROR = 2;   // a perfect game shouldn't be infinitely good
const LOWEST = 100, HIGHEST = 3200, ROUND_TO = 50;

function normalAt(rating) {
  const r = Math.max(NORMAL[0][0], Math.min(NORMAL.at(-1)[0], rating));
  const i = Math.max(1, NORMAL.findIndex(([x]) => r <= x));
  const [a, b] = [NORMAL[i - 1], NORMAL[i]];
  const t = (r - a[0]) / (b[0] - a[0]);
  return { acpl: a[1] + t * (b[1] - a[1]), accuracy: a[2] + t * (b[2] - a[2]) };
}

// `rating`: the player's rating in this game. `side`: their entry in the review's summary.
// Returns null without a rating (nothing to compare with) or when there are too few moves.
export function gameRating(rating, side) {
  const own = parseInt(rating, 10);
  const moves = Object.entries(side.counts || {}).reduce((n, [label, k]) => n + (label === 'Book' ? 0 : k), 0);
  if (!(own > 0) || moves < MIN_MOVES) return null;
  const normal = normalAt(own);
  const byAcpl = Math.log(normal.acpl / Math.max(MIN_ACPL, side.acpl)) / SPREAD_ACPL;
  const byAccuracy = Math.log((100 - normal.accuracy) / Math.max(MIN_ERROR, 100 - side.accuracy)) / SPREAD_ERROR;
  const change = SWING * ((byAcpl + byAccuracy) / 2 - BASELINE) * (moves / (moves + SHORT_GAME));
  const most = change > 0 ? MOST_UP : MOST_DOWN * own;
  const estimate = own + most * Math.tanh(change / most);
  return Math.max(LOWEST, Math.min(HIGHEST, Math.round(estimate / ROUND_TO) * ROUND_TO));
}
