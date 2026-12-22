// Connection to an online game room (see src/index.js on the server side).
// Reconnects by itself if the connection drops, and keeps it alive with small pings.

// Who you are in a room: a random token. Kept per tab (survives a refresh) and per browser
// (so you can reopen the link later and get your seat back).
function tokenFor(room) {
  try {
    const tab = sessionStorage.getItem('online-' + room);
    if (tab) return { token: tab, fresh: false };
    const saved = JSON.parse(localStorage.getItem('onlineTokens') || '{}')[room];
    if (saved) return { token: saved, fresh: true };
  } catch { /* storage blocked */ }
  return { token: '', fresh: false };
}

// Has this browser been in this game before (as its creator or a player)?
export const hasSeat = (room) => !!tokenFor(room).token;

export function rememberToken(room, token) {
  try {
    sessionStorage.setItem('online-' + room, token);
    const all = JSON.parse(localStorage.getItem('onlineTokens') || '{}');
    all[room] = token;
    // keep only the 20 most recent rooms
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 20))) delete all[k];
    localStorage.setItem('onlineTokens', JSON.stringify(all));
  } catch { /* storage blocked */ }
}

export async function createRoom(color, name) {
  const res = await fetch('/api/new', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ color, name }),
  });
  if (!res.ok) throw new Error('Could not create the game (' + res.status + ').');
  const data = await res.json();
  rememberToken(data.id, data.token);
  return data;   // { id, token, color }
}

/*
 * handlers: { onMessage(msg), onStatus('connecting' | 'connected' | 'reconnecting' | 'closed') }
 * returns { send(obj) -> bool, close() }
 */
export function connectRoom(room, name, handlers) {
  let ws = null;
  let closed = false;
  let retry = 0;
  let pinger = null;
  let retryTimer = null;

  function open() {
    const { token, fresh } = tokenFor(room);
    const q = new URLSearchParams({ player: token, name: name || '' });
    if (fresh) q.set('fresh', '1');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    handlers.onStatus(retry ? 'reconnecting' : 'connecting');
    ws = new WebSocket(`${proto}//${location.host}/api/room/${room}?${q}`);
    ws.onopen = () => {
      retry = 0;
      handlers.onStatus('connected');
      clearInterval(pinger);
      pinger = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25000);
    };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.t === 'welcome') rememberToken(room, msg.token);
      if (msg.t === 'replaced' || msg.code === 'notfound') closed = true;   // don't fight the other tab
      handlers.onMessage(msg);
    };
    ws.onclose = () => {
      clearInterval(pinger);
      if (closed) { handlers.onStatus('closed'); return; }
      handlers.onStatus('reconnecting');
      retryTimer = setTimeout(open, Math.min(8000, 500 * 2 ** retry++));
    };
  }

  // coming back to the tab (e.g. phone unlocked): reconnect straight away
  const wake = () => {
    if (!closed && document.visibilityState === 'visible' && ws && ws.readyState > 1) {
      clearTimeout(retryTimer);
      open();
    }
  };
  document.addEventListener('visibilitychange', wake);

  open();
  return {
    send(obj) {
      if (!ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify(obj));
      return true;
    },
    close() {
      closed = true;
      clearInterval(pinger);
      clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', wake);
      if (ws) try { ws.close(1000, 'Left'); } catch { /* already closed */ }
    },
  };
}
