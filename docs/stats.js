// Stats page: your whole game history, split by time control (Bullet / Blitz / Rapid / Daily).
// Everything is computed in the browser from the public Chess.com / Lichess game lists.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n).toLocaleString('en-US');
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

const TC_ORDER = ['bullet', 'blitz', 'rapid', 'classical', 'daily', 'correspondence'];
const TC_NAME = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical', daily: 'Daily', correspondence: 'Correspondence' };
const TC_COLOR = { bullet: '#e0a84f', blitz: '#5b9bd5', rapid: '#81b64c', classical: '#b07fd6', daily: '#d6807f', correspondence: '#d6807f' };
const tcName = (tc) => TC_NAME[tc] || (tc ? tc[0].toUpperCase() + tc.slice(1) : 'Other');

const MAX_GAMES = 3000;          // enough history for good stats, without hammering the sites
const SESSION_GAP = 30 * 60;     // a break longer than 30 minutes starts a new session

// --- Turning a game from the list into the few fields the stats need ----------

// Opening family from the PGN: Chess.com has an ECOUrl, Lichess an Opening header
export function openingOf(pgn) {
  const h = (k) => (new RegExp('\\[' + k + '\\s+"([^"]*)"\\]').exec(pgn) || [])[1] || '';
  let name = h('Opening');
  if (!name) {
    const url = h('ECOUrl');
    const slug = decodeURIComponent((url.split('/openings/')[1] || '').split(/[?#]/)[0]);
    name = slug.replace(/-\d.*$/, '').replace(/-/g, ' ');
  }
  name = name.split(':')[0].trim();
  if (!name) return '';
  // keep the family: "Sicilian Defense Alapin Variation" -> "Sicilian Defense"
  const words = name.split(/\s+/);
  const end = words.findIndex((w) => /^(Opening|Defense|Defence|Game|Gambit|Attack|System)$/i.test(w));
  if (end >= 0) name = words.slice(0, end + 1).join(' ');
  return name.replace(/\b(Queen|King|Bishop|Alekhine|Petrov|Owen|Bird|Larsen|Philidor|Pirc|Robatsch)s\b/g, "$1's");
}

const REASON = {
  checkmated: 'Checkmate', mate: 'Checkmate',
  resigned: 'Resignation', resign: 'Resignation',
  timeout: 'Time', outoftime: 'Time',
  abandoned: 'Abandoned',
  stalemate: 'Draw', agreed: 'Draw', repetition: 'Draw', insufficient: 'Draw', '50move': 'Draw',
  timevsinsufficient: 'Draw', draw: 'Draw',
};
export const reasonName = (code) => REASON[code] || (code ? 'Other' : '');

// --- Loading the whole history --------------------------------------------------

export async function loadHistory(makePager, onProgress) {
  const pager = await makePager();
  const games = [];
  while (pager.hasMore() && games.length < MAX_GAMES) {
    const page = await pager.next(200);
    if (!page.length) break;
    games.push(...page);
    onProgress?.(games.length);
  }
  return { games, capped: pager.hasMore(), site: pager.site };
}

// --- The numbers ----------------------------------------------------------------

function wdl(games) {
  const r = { n: games.length, w: 0, d: 0, l: 0 };
  for (const g of games) g.result === 'Won' ? r.w++ : g.result === 'Lost' ? r.l++ : r.d++;
  return r;
}

// games must be oldest first
function addSessions(games) {
  let num = 0, prevEnd = 0, lossRun = 0;
  for (const g of games) {
    if (!prevEnd || g.endTime - prevEnd > SESSION_GAP) { num = 0; lossRun = 0; }
    g._inSession = ++num;
    g._lossesBefore = lossRun;
    lossRun = g.result === 'Lost' ? lossRun + 1 : 0;
    prevEnd = g.endTime;
  }
}

function bucketed(games, buckets, keyOf) {
  return buckets.map(([label, test]) => {
    const r = wdl(games.filter((g) => test(keyOf(g))));
    return { label, ...r, winPct: pct(r.w, r.n) };
  });
}

export function computeStats(all) {
  const games = all.slice().sort((a, b) => a.endTime - b.endTime);
  addSessions(games);
  const total = wdl(games);

  const rated = games.filter((g) => g.rated !== false && Number(g.myRating) > 0);
  const series = {};
  for (const g of rated) (series[g.timeClass] ||= []).push({ t: g.endTime, r: Number(g.myRating) });

  const byColor = ['White', 'Black'].map((c) => ({ color: c, ...wdl(games.filter((g) => g.color === c)) }));

  const openings = {};
  for (const g of games) {
    if (!g.opening) continue;
    const k = g.color + '|' + g.opening;
    (openings[k] ||= []).push(g);
  }
  const openingRows = Object.entries(openings)
    .map(([k, gs]) => ({ color: k.split('|')[0], name: k.split('|')[1], ...wdl(gs) }))
    .sort((a, b) => b.n - a.n).slice(0, 10);

  const sessionBuckets = bucketed(games, [
    ['Games 1–3', (n) => n <= 3], ['Games 4–6', (n) => n >= 4 && n <= 6], ['Games 7–10', (n) => n >= 7 && n <= 10],
    ['Games 11–20', (n) => n >= 11 && n <= 20], ['Game 21+', (n) => n >= 21],
  ], (g) => g._inSession);
  const lossBuckets = bucketed(games, [
    ['After a win or draw', (n) => n === 0], ['After 1 loss', (n) => n === 1], ['After 2+ losses in a row', (n) => n >= 2],
  ], (g) => g._lossesBefore);
  const hourBuckets = bucketed(games, [
    ['Morning (6–12)', (h) => h >= 6 && h < 12], ['Afternoon (12–18)', (h) => h >= 12 && h < 18],
    ['Evening (18–22)', (h) => h >= 18 && h < 22], ['Night (22–6)', (h) => h >= 22 || h < 6],
  ], (g) => new Date(g.endTime * 1000).getHours());

  const perDay = {};
  for (const g of games) {
    const d = new Date(g.endTime * 1000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    perDay[key] = (perDay[key] || 0) + 1;
  }
  const days = Object.entries(perDay);
  const busiest = days.sort((a, b) => b[1] - a[1])[0] || null;

  let streak = { w: 0, l: 0 }, cur = { w: 0, l: 0 };
  for (const g of games) {
    cur.w = g.result === 'Won' ? cur.w + 1 : 0;
    cur.l = g.result === 'Lost' ? cur.l + 1 : 0;
    streak.w = Math.max(streak.w, cur.w);
    streak.l = Math.max(streak.l, cur.l);
  }

  const reasons = (res) => {
    const m = {};
    for (const g of games) if (g.result === res && g.endReason) m[g.endReason] = (m[g.endReason] || 0) + 1;
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  };

  return {
    games, total, series, byColor, openingRows, sessionBuckets, lossBuckets, hourBuckets,
    days: days.length, busiest, streak, winReasons: reasons('Won'), lossReasons: reasons('Lost'),
  };
}

// --- Drawing --------------------------------------------------------------------

function niceStep(range, target) {
  const raw = range / target, mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
}
const shortDate = (t) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const longDate = (t) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

// Rating over time, one line per time control
function ratingChart(series, tcs, W = 720, H = 260) {
  const lines = tcs.filter((tc) => series[tc]?.length >= 2);
  if (!lines.length) return '<p class="muted">Not enough rated games to draw a rating chart yet.</p>';
  const pts = lines.flatMap((tc) => series[tc]);
  const L = 46, R = 14, T = 14, B = 28;
  const t0 = Math.min(...pts.map((p) => p.t)), t1 = Math.max(...pts.map((p) => p.t));
  let lo = Math.min(...pts.map((p) => p.r)), hi = Math.max(...pts.map((p) => p.r));
  const step = niceStep(Math.max(hi - lo, 40), 4);
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const x = (t) => L + ((t - t0) / Math.max(t1 - t0, 1)) * (W - L - R);
  const y = (r) => T + ((hi - r) / (hi - lo)) * (H - T - B);
  let svg = '';
  for (let v = lo; v <= hi; v += step) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/>` +
      `<text x="${L - 8}" y="${y(v) + 4}" class="ylab">${v}</text>`;
  }
  const ticks = W < 500 ? 3 : 5;
  for (let i = 0; i <= ticks; i++) {
    const t = t0 + ((t1 - t0) * i) / ticks;
    svg += `<text x="${x(t)}" y="${H - 8}" class="xlab" text-anchor="${i === 0 ? 'start' : i === ticks ? 'end' : 'middle'}">${shortDate(t)}</text>`;
  }
  for (const tc of lines) {
    const d = series[tc].map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.r).toFixed(1)}`).join('');
    svg += `<path d="${d}" fill="none" stroke="${TC_COLOR[tc] || '#ccc'}" stroke-width="2.2" stroke-linejoin="round"/>`;
  }
  const legend = lines.length > 1
    ? `<div class="st-legend">${lines.map((tc) => `<span><i style="background:${TC_COLOR[tc] || '#ccc'}"></i>${tcName(tc)}</span>`).join('')}</div>` : '';
  const data = JSON.stringify({ lines: lines.map((tc) => ({ tc: tcName(tc), color: TC_COLOR[tc] || '#ccc', pts: series[tc] })), t0, t1, lo, hi, W, H, L, R, T, B });
  return `${legend}<div class="st-chart" data-chart='${esc(data)}'><svg viewBox="0 0 ${W} ${H}" style="height:${H}px">${svg}` +
    `<line class="hover-line" x1="0" x2="0" y1="${T}" y2="${H - B}" style="display:none"/></svg><div class="st-tip" hidden></div></div>`;
}

function wireChart(root) {
  for (const box of root.querySelectorAll('.st-chart')) {
    const c = JSON.parse(box.dataset.chart);
    const svg = box.querySelector('svg'), line = box.querySelector('.hover-line'), tip = box.querySelector('.st-tip');
    const toT = (px) => c.t0 + ((px - c.L) / (c.W - c.L - c.R)) * Math.max(c.t1 - c.t0, 1);
    const move = (ev) => {
      const rect = svg.getBoundingClientRect();
      const px = ((ev.clientX - rect.left) / rect.width) * c.W;
      if (px < c.L || px > c.W - c.R) { leave(); return; }
      const t = toT(px);
      const rows = c.lines.map((l) => {
        let best = l.pts[0];
        for (const p of l.pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
        return { ...l, p: best };
      });
      const tx = c.L + ((rows[0].p.t - c.t0) / Math.max(c.t1 - c.t0, 1)) * (c.W - c.L - c.R);
      line.setAttribute('x1', tx); line.setAttribute('x2', tx); line.style.display = '';
      tip.innerHTML = `<b>${longDate(rows[0].p.t)}</b>` + rows.map((r) => `<div><i style="background:${r.color}"></i>${esc(r.tc)} <b>${r.p.r}</b></div>`).join('');
      tip.hidden = false;
      const left = ((tx / c.W) * rect.width);
      tip.style.left = Math.min(Math.max(left, 70), rect.width - 70) + 'px';
    };
    const leave = () => { line.style.display = 'none'; tip.hidden = true; };
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerleave', leave);
  }
}

// One win/draw/loss bar (the three parts add up to the whole)
function wdlBar(r) {
  if (!r.n) return '<span class="muted">No games</span>';
  const seg = (k, v) => (v ? `<span class="${k}" style="flex:${v}" title="${v}">${pct(v, r.n) >= 9 ? pct(v, r.n) + '%' : ''}</span>` : '');
  return `<div class="wdl">${seg('w', r.w)}${seg('d', r.d)}${seg('l', r.l)}</div>`;
}

// Win % per bucket, with how many games each bar is based on
function winBars(rows) {
  const max = 100;
  return `<div class="st-bars">${rows.map((r) => `
    <div class="st-bar-row${r.n < 5 ? ' few' : ''}">
      <span class="lab">${esc(r.label)}</span>
      <span class="track"><span class="fill" style="width:${r.n ? (r.winPct / max) * 100 : 0}%"></span></span>
      <span class="val">${r.n ? r.winPct + '%' : '–'}</span>
      <span class="muted cnt">${fmt(r.n)} games</span>
    </div>`).join('')}</div>`;
}

function insight(rows, good, bad, what) {
  const a = rows[good], b = rows[bad];
  if (!a || !b || a.n < 10 || b.n < 10 || a.winPct - b.winPct < 5) return '';
  return `<p class="st-insight">You win <b>${a.winPct}%</b> ${what[0]}, but only <b>${b.winPct}%</b> ${what[1]}.</p>`;
}

function reasonList(rows, total) {
  if (!rows.length) return '<p class="muted">–</p>';
  return `<div class="st-reasons">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><span class="track"><span class="fill" style="width:${pct(v, total)}%"></span></span><b>${pct(v, total)}%</b></div>`).join('')}</div>`;
}

// --- The page -------------------------------------------------------------------

export function renderStats(root, { username, site, games, capped }) {
  const tcs = [...new Set(games.map((g) => g.timeClass || 'other'))]
    .sort((a, b) => (TC_ORDER.indexOf(a) + 99) % 99 - (TC_ORDER.indexOf(b) + 99) % 99);
  const count = (tc) => games.filter((g) => (g.timeClass || 'other') === tc).length;
  const mostPlayed = tcs.slice().sort((a, b) => count(b) - count(a))[0];
  const state = { tc: mostPlayed, days: 0 };
  const now = Date.now() / 1000;

  function draw() {
    const inTc = state.tc === 'all' ? games : games.filter((g) => (g.timeClass || 'other') === state.tc);
    const shown = state.days ? inTc.filter((g) => g.endTime >= now - state.days * 86400) : inTc;
    const s = computeStats(shown);
    const chartTcs = state.tc === 'all' ? tcs : [state.tc];
    // drawn at the real width, so the labels keep their size on phones
    const cw = Math.max(280, Math.round((root.querySelector('.st-body').clientWidth || 720) - 12));
    const ch = cw < 500 ? 200 : 260;
    const single = state.tc !== 'all' && s.series[state.tc];
    const first = single?.[0]?.r, last = single?.[single.length - 1]?.r;
    const change = single && single.length >= 2 ? last - first : null;
    const tile = (label, value, sub = '') => `<div class="st-tile"><span class="muted">${label}</span><strong>${value}</strong>${sub ? `<span class="muted sub">${sub}</span>` : ''}</div>`;

    root.querySelector('.st-body').innerHTML = !shown.length ? '<p class="muted st-empty">No games in this period.</p>' : `
      <div class="st-tiles">
        ${tile('Games', fmt(s.total.n), `${s.days} day${s.days === 1 ? '' : 's'} played`)}
        ${tile('Won · Drawn · Lost', `${s.total.w} · ${s.total.d} · ${s.total.l}`, `${pct(s.total.w, s.total.n)}% wins`)}
        ${single ? tile('Rating now', last, change == null ? '' : `<span class="${change >= 0 ? 'up' : 'down'}">${change >= 0 ? '+' : ''}${change}</span> in this period`) : ''}
        ${single ? tile('Peak · Lowest', `${Math.max(...single.map((p) => p.r))} · ${Math.min(...single.map((p) => p.r))}`) : ''}
        ${tile('Most games in a day', s.busiest ? s.busiest[1] : '–', s.busiest ? new Date(s.busiest[0]).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '')}
        ${tile('Longest streak', `${s.streak.w} W · ${s.streak.l} L`)}
      </div>

      <h3>Rating</h3>
      ${ratingChart(s.series, chartTcs, cw, ch)}

      <div class="st-grid">
        <div>
          <h3>As White and Black</h3>
          ${s.byColor.map((c) => `<div class="st-color"><span><span class="dot ${c.color === 'White' ? 'w' : 'b'}"></span>${c.color} <span class="muted">${fmt(c.n)}</span></span>${wdlBar(c)}</div>`).join('')}
          <div class="st-legend wdl-key"><span><i class="w"></i>Win</span><span><i class="d"></i>Draw</span><span><i class="l"></i>Loss</span></div>
        </div>
        <div>
          <h3>How games end</h3>
          <div class="st-two">
            <div><span class="muted">You win by</span>${reasonList(s.winReasons, s.total.w)}</div>
            <div><span class="muted">You lose by</span>${reasonList(s.lossReasons, s.total.l)}</div>
          </div>
        </div>
      </div>

      <h3>Sessions: does playing more hurt?</h3>
      <p class="muted st-note">A session is a run of games with less than 30 minutes between them.</p>
      ${insight(s.sessionBuckets, 0, s.sessionBuckets[4].n >= 10 ? 4 : 3, ['in your first 3 games of a session', s.sessionBuckets[4].n >= 10 ? 'from game 21 on' : 'in games 11–20'])}
      ${winBars(s.sessionBuckets)}

      <h3>After losing</h3>
      ${insight(s.lossBuckets, 0, 2, ['after a win or draw', 'after two or more losses in a row'])}
      ${winBars(s.lossBuckets)}

      <h3>Time of day</h3>
      ${winBars(s.hourBuckets)}

      <h3>Openings</h3>
      ${s.openingRows.length ? `<table class="st-table"><thead><tr><th>Opening</th><th>As</th><th>Games</th><th>Win %</th><th class="wdl-col">Results</th></tr></thead><tbody>
        ${s.openingRows.map((o) => `<tr><td>${esc(o.name)}</td><td class="muted"><span class="dot ${o.color === 'White' ? 'w' : 'b'}"></span>${o.color}</td><td>${fmt(o.n)}</td><td>${pct(o.w, o.n)}%</td><td class="wdl-col">${wdlBar(o)}</td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No opening names in these games.</p>'}
    `;
    wireChart(root);
    for (const b of root.querySelectorAll('[data-tc]')) b.classList.toggle('on', b.dataset.tc === state.tc);
    for (const b of root.querySelectorAll('[data-days]')) b.classList.toggle('on', Number(b.dataset.days) === state.days);
  }

  const first = games.length ? Math.min(...games.map((g) => g.endTime)) : 0;
  root.querySelector('.st-head').innerHTML = `
    <h2>${esc(username)} <span class="muted">on ${esc(site)}</span></h2>
    <p class="muted">${fmt(games.length)} games${first ? ` since ${longDate(first)}` : ''}${capped ? ` (the most recent ${fmt(games.length)})` : ''}</p>
    <div class="st-filters">
      <div class="tc-tabs">
        <button type="button" data-tc="all">All <span>${fmt(games.length)}</span></button>
        ${tcs.map((tc) => `<button type="button" data-tc="${esc(tc)}">${tcName(tc)} <span>${fmt(count(tc))}</span></button>`).join('')}
      </div>
      <div class="tc-tabs small">
        ${[[0, 'All time'], [90, '90 days'], [30, '30 days'], [7, '7 days']].map(([d, l]) => `<button type="button" data-days="${d}">${l}</button>`).join('')}
      </div>
    </div>`;
  for (const b of root.querySelectorAll('[data-tc]')) b.onclick = () => { state.tc = b.dataset.tc; draw(); };
  for (const b of root.querySelectorAll('[data-days]')) b.onclick = () => { state.days = Number(b.dataset.days); draw(); };
  draw();
  let lastW = root.clientWidth, timer = null;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!root.hidden && Math.abs(root.clientWidth - lastW) > 40) { lastW = root.clientWidth; draw(); } }, 200);
  });
}
