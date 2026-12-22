// Server part of danushchess.de: online games against a friend.
//
// Everything else on the site is static files in docs/ (served by Cloudflare directly).
// Only requests to /api/... reach this code:
//   POST /api/new             create a game room, returns { id, token }
//   GET  /api/room/<id>       WebSocket connection to a game room
//
// Each game room is a Durable Object: one small instance per game that keeps the moves,
// checks they're legal and passes them to both players.

import { DurableObject } from 'cloudflare:workers';
import { Chess } from '../docs/vendor/chess.js';

const ROOM_ID = /^[a-z0-9]{8}$/;
const KEEP_ROOMS_FOR = 7 * 24 * 60 * 60 * 1000;   // a room is deleted a week after its last move

function randomId(length = 8) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const room = (id) => env.ROOMS.get(env.ROOMS.idFromName(id));

    if (url.pathname === '/api/new') {
      if (request.method !== 'POST') return json({ error: 'Use POST' }, 405);
      let body = {};
      try { body = await request.json(); } catch { /* defaults */ }
      const id = randomId();
      const res = await room(id).fetch('https://room/init', {
        method: 'POST',
        body: JSON.stringify({ id, color: body.color, name: body.name }),
      });
      return json({ id, ...(await res.json()) });
    }

    const m = url.pathname.match(/^\/api\/room\/([^/]+)$/);
    if (m) {
      if (!ROOM_ID.test(m[1])) return json({ error: 'Unknown game' }, 404);
      if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'Expected a WebSocket' }, 426);
      return room(m[1]).fetch(request);
    }

    // anything else: the static site (404 page for unknown paths)
    return env.ASSETS.fetch(request);
  },
};

// ---------------------------------------------------------------------------
// One game room
// ---------------------------------------------------------------------------
//
// Stored state:
//   { id, game, white: { token, name }, black: { token, name }, moves: [uci...],
//     result: null | { result, winner, reason }, drawOffer: null | 'w' | 'b', rematch: { w, b } }
//
// Players are recognised by a random token kept in their browser, so a refresh or a lost
// connection puts them back in their seat. Anyone else who opens the link watches.

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // keep-alive pings are answered without waking the room up
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async load() { return (await this.ctx.storage.get('room')) || null; }

  async save(room) {
    await this.ctx.storage.put('room', room);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_ROOMS_FOR);
  }

  // old, finished rooms are removed so storage doesn't grow forever
  async alarm() {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1000, 'Game expired'); } catch { /* already closed */ }
    }
    await this.ctx.storage.deleteAll();
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/init') {
      const { id, color, name } = await request.json();
      const token = crypto.randomUUID();
      const seat = color === 'b' ? 'b' : color === 'w' ? 'w' : (Math.random() < 0.5 ? 'w' : 'b');
      const creator = { token, name: cleanName(name) || 'Player 1' };
      const empty = { token: null, name: '' };
      await this.save({
        id, game: 1, moves: [], result: null, drawOffer: null, rematch: { w: false, b: false },
        white: seat === 'w' ? creator : empty,
        black: seat === 'b' ? creator : { ...empty },
      });
      return json({ token, color: seat });
    }

    // WebSocket join
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    const room = await this.load();
    if (!room) {
      server.send(JSON.stringify({ t: 'error', code: 'notfound', msg: 'This game link is not valid or has expired.' }));
      server.close(4004, 'Unknown game');
      return new Response(null, { status: 101, webSocket: client });
    }

    let token = url.searchParams.get('player') || '';
    const fresh = url.searchParams.get('fresh') === '1';   // token from an earlier visit, not this tab
    const name = cleanName(url.searchParams.get('name'));
    let seat = room.white.token && room.white.token === token ? 'w'
      : room.black.token && room.black.token === token ? 'b' : null;

    // The same player opening the game in a second tab while the first is still connected:
    // that tab just watches (it must never take the seat that is waiting for the friend)
    let secondTab = false;
    if (seat && fresh && this.online(seat)) { seat = 'spectator'; secondTab = true; }

    if (secondTab) {
      // nothing to change in the room
    } else if (seat) {
      // same player again (refresh, reconnect): the old connection, if any, is replaced
      for (const ws of this.sockets(seat)) {
        if (this.info(ws).token === token) {
          try { ws.send(JSON.stringify({ t: 'replaced' })); ws.close(4001, 'Opened elsewhere'); } catch { /* gone */ }
        }
      }
    } else {
      token = crypto.randomUUID();
      if (!room.white.token) seat = 'w';
      else if (!room.black.token) seat = 'b';
      if (seat) {
        const p = seat === 'w' ? room.white : room.black;
        p.token = token;
        p.name = name || 'Player 2';
      } else seat = 'spectator';
    }
    if (seat !== 'spectator' && name) (seat === 'w' ? room.white : room.black).name = name;
    await this.save(room);

    server.serializeAttachment({ token, seat });
    server.send(JSON.stringify({ t: 'welcome', token, seat }));
    this.broadcast(room);
    return new Response(null, { status: 101, webSocket: client });
  }

  info(ws) { return ws.deserializeAttachment() || {}; }

  sockets(seat, except = null) {
    return this.ctx.getWebSockets().filter((ws) => ws !== except && ws.readyState === 1 && this.info(ws).seat === seat);
  }

  online(seat, except = null) { return this.sockets(seat, except).length > 0; }

  stateFor(room, you, closing = null) {
    return {
      t: 'state',
      id: room.id,
      you,
      game: room.game,
      moves: room.moves,
      result: room.result,
      drawOffer: room.drawOffer,
      rematch: room.rematch,
      players: {
        w: { name: room.white.name, joined: !!room.white.token, online: this.online('w', closing) },
        b: { name: room.black.name, joined: !!room.black.token, online: this.online('b', closing) },
      },
    };
  }

  broadcast(room, closing = null) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === closing || ws.readyState !== 1) continue;
      try { ws.send(JSON.stringify(this.stateFor(room, this.info(ws).seat, closing))); } catch { /* gone */ }
    }
  }

  async webSocketMessage(ws, data) {
    let msg;
    try { msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    const room = await this.load();
    if (!room) return;
    const { seat } = this.info(ws);
    const error = (text) => ws.send(JSON.stringify({ t: 'error', msg: text }));
    if (seat !== 'w' && seat !== 'b') return error('You are watching this game.');
    const other = seat === 'w' ? 'b' : 'w';

    switch (msg.t) {
      case 'move': {
        if (room.result) return error('The game is over.');
        if (!room.white.token || !room.black.token) return error('Waiting for your friend to join.');
        if (msg.ply !== room.moves.length) { this.broadcast(room); return; }   // out of date: resend state
        const chess = new Chess();
        for (const u of room.moves) chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
        if (chess.turn() !== seat) return error("It's not your turn.");
        const u = String(msg.uci || '');
        try {
          chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined });
        } catch { this.broadcast(room); return error('Illegal move.'); }
        room.moves.push(u.slice(0, 5));
        room.drawOffer = null;          // a move declines a draw offer
        room.result = gameResult(chess);
        break;
      }
      case 'resign':
        if (room.result || !room.white.token || !room.black.token) return;
        room.result = { result: other === 'w' ? '1-0' : '0-1', winner: other, reason: 'resignation' };
        room.drawOffer = null;
        break;
      case 'draw':
        if (room.result) return;
        if (room.drawOffer === other) {
          room.result = { result: '1/2-1/2', winner: null, reason: 'agreement' };
          room.drawOffer = null;
        } else room.drawOffer = seat;
        break;
      case 'rematch': {
        if (!room.result) return;
        room.rematch[seat] = true;
        if (room.rematch.w && room.rematch.b) {
          // new game with colours swapped
          [room.white, room.black] = [room.black, room.white];
          room.game += 1;
          room.moves = [];
          room.result = null;
          room.drawOffer = null;
          room.rematch = { w: false, b: false };
          for (const s of this.ctx.getWebSockets()) {
            const i = this.info(s);
            if (i.seat === 'w' || i.seat === 'b') s.serializeAttachment({ ...i, seat: i.seat === 'w' ? 'b' : 'w' });
          }
        }
        break;
      }
      default:
        return;
    }
    await this.save(room);
    this.broadcast(room);
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'Closed'); } catch { /* already closed */ }
    const room = await this.load();
    if (room) this.broadcast(room, ws);     // tell the other player who is offline now
  }

  async webSocketError(ws) {
    const room = await this.load();
    if (room) this.broadcast(room, ws);
  }
}

function gameResult(chess) {
  if (!chess.isGameOver()) return null;
  if (chess.isCheckmate()) {
    const winner = chess.turn() === 'w' ? 'b' : 'w';
    return { result: winner === 'w' ? '1-0' : '0-1', winner, reason: 'checkmate' };
  }
  const reason = chess.isStalemate() ? 'stalemate'
    : chess.isThreefoldRepetition() ? 'repetition'
    : chess.isInsufficientMaterial() ? 'insufficient material'
    : chess.isDrawByFiftyMoves() ? '50-move rule' : 'draw';
  return { result: '1/2-1/2', winner: null, reason };
}
