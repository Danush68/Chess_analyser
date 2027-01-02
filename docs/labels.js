// The move label chart (the "Move label chart" button at the bottom of the page):
// how this site decides each label, beside Chess.com's published rules.

// Chess.com's own numbers and rules, as published in its help article (checked 2027-01-02)
const CHESSCOM_RULES = 'https://support.chess.com/en/articles/8572705-how-are-moves-classified-what-is-a-blunder-or-brilliant-and-etc';
const CHESSCOM_LOSS = {
  Best: [0, 0], Excellent: [0, 0.02], Good: [0.02, 0.05], Inaccuracy: [0.05, 0.10], Mistake: [0.10, 0.20], Blunder: [0.20, 1],
};
const CHESSCOM_TEXT = {
  Brilliant: 'The best or nearly best move, and it sacrifices a piece',
  Great: 'The only good move, or one that turns the game around',
  Tricky: 'A Good move or Inaccuracy that sets a hard problem with a sacrifice or threat',
  Miss: 'An error goes unpunished and a won position is equal or worse',
  Book: 'No published rule',
};

const num = (x) => x.toFixed(2);
const range = ([from, to]) => `<span class="loss">${num(from)}${to > from ? ' to ' + num(to) : ''}</span>`;

// `limits` is EP_LIMITS and `rules` the other cut-offs from app.js, so the chart always
// shows what the site really uses. `pawnsFor(loss)`: that loss from an equal position, in pawns.
export function setupLabelChart({ $, limits, rules, colors, marks, labelName, pawnsFor }) {
  const ours = {
    Brilliant: `A sacrifice that loses ${num(rules.brilliantMax)} or less, when you weren't winning anyway (${num(rules.wonAnyway)} or more)`,
    Tricky: `A sacrifice that loses ${num(rules.brilliantMax)} to ${num(rules.trickyMax)}, when the best move wasn't one`,
    Great: `Top move, not a recapture, and the second best loses ${num(rules.greatGap)} or more`,
    Best: 'Stockfish\'s top move',
    Miss: `A Mistake or Blunder right after the opponent lost ${num(rules.missSetup)} or more, when you stood at ${num(rules.missEdge)} or better`,
    Book: 'The position is in the opening book',
  };
  let from = 0;
  for (const [limit, label] of limits) {
    const to = Math.min(limit, 1);
    ours[label] = range([from, to]);
    from = to;
  }
  const row = (l) => {
    const mark = `<span class="mark" style="background:${colors[l]}">${marks[l]}</span>`;
    return `<tr><th scope="row"><span class="name">${mark}${labelName(l)}</span></th>` +
      `<td>${ours[l]}</td>` +
      `<td>${CHESSCOM_LOSS[l] ? range(CHESSCOM_LOSS[l]) : CHESSCOM_TEXT[l]}</td></tr>`;
  };
  const rows = (list) => list.map(row).join('');
  const pawns = limits.filter(([l]) => l < 1).map(([l]) => `<li><b>${num(l)}</b> is about ${pawnsFor(l).toFixed(1)} pawns</li>`).join('');

  $('labelChartBody').innerHTML =
    '<p>Each number is the share of a point a move gives away. A sure win is worth 1.00, an even position 0.50 and a sure loss 0.00.</p>' +
    '<table><thead><tr><th scope="col">Label</th><th scope="col">This site</th><th scope="col">Chess.com</th></tr></thead>' +
    `<tbody>${rows(['Best', 'Excellent', 'Good', 'Inaccuracy', 'Mistake', 'Blunder'])}</tbody>` +
    `<tbody>${rows(['Brilliant', 'Great', 'Tricky', 'Miss', 'Book'])}</tbody></table>` +
    `<h4>On the eval bar, starting from 0.00</h4><ul class="pawns">${pawns}</ul>` +
    '<p>When one side is already far ahead, it takes a bigger eval swing to lose the same share of a point.</p>' +
    '<p>Chess.com also adjusts for the player\'s rating and calls Very good "Excellent". ' +
    `<a href="${CHESSCOM_RULES}" target="_blank" rel="noopener">Chess.com's rules</a></p>`;

  const dlg = $('labelChart');
  $('btnLabelChart').onclick = () => { dlg.showModal(); dlg.scrollTop = 0; };
  $('btnLabelChartClose').onclick = () => dlg.close();
  dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); };   // a click outside the chart
  // the board's shortcuts (arrows, V, Esc) stay quiet while the chart is open
  dlg.onkeydown = (e) => e.stopPropagation();
}
