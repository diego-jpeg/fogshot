'use strict';
/*
 * Fogshot server
 * - Serves index.html (the only file it serves)
 * - Holds the whole game on the server. Each player is only ever sent what
 *   they are allowed to know: the opponent's position is never included
 *   unless the rules reveal it (a shot, standing still twice) or the game is over.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const INDEX = path.join(__dirname, 'index.html');
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;

/* ---------- the map ----------
 * Coordinates are [x, y]: x = 0..7 is column A..H, y = 0..7 is rank 1..8.
 * Player 1 starts at E1, Player 2 at D8. The layout is symmetric under a
 * 180-degree rotation, so neither side has an advantage.
 */
const W = 8, H = 8;
const OBSTACLES = [[2, 6], [1, 5], [2, 5], [6, 5], [4, 4], [3, 3], [1, 2], [5, 2], [6, 2], [5, 1]];
const SPAWN = { 1: [4, 0], 2: [3, 7] };
const DIRS = [[0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1]]; // N NE E SE S SW W NW
const obstacleSet = new Set(OBSTACLES.map(([x, y]) => x + ',' + y));
const isObstacle = (x, y) => obstacleSet.has(x + ',' + y);
const inBounds = (x, y) => x >= 0 && y >= 0 && x < W && y < H;
const other = (p) => (p === 1 ? 2 : 1);
const rid = () => crypto.randomBytes(12).toString('base64url');

/* ---------- http ---------- */
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname !== '/' && pathname !== '/index.html') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  fs.readFile(INDEX, (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('index.html is missing. Put it in the same folder as server.js.');
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  });
});

/* ---------- game logic ---------- */
const rooms = new Map();

function resetBoard(room) {
  room.pos = { 1: [...SPAWN[1]], 2: [...SPAWN[2]] };
  room.still = { 1: 0, 2: 0 };
  room.turn = 1;
  room.log = [];
  room.winner = null;
  room.reason = null;
}

function createRoom() {
  const room = {
    id: rid(),
    game: 1,
    tokens: { 1: null, 2: null },
    socks: { 1: null, 2: null },
    rematch: new Set(),
    touched: Date.now(),
  };
  resetBoard(room);
  rooms.set(room.id, room);
  return room;
}

/** Follow a beam from `from` in direction d. Stops before an obstacle/edge, or on a player. */
function trace(from, d, opp) {
  const path = [];
  let [x, y] = from;
  let hit = false;
  for (;;) {
    x += DIRS[d][0];
    y += DIRS[d][1];
    if (!inBounds(x, y) || isObstacle(x, y)) break;
    path.push([x, y]);
    if (opp && x === opp[0] && y === opp[1]) {
      hit = true;
      break;
    }
  }
  return { path, hit };
}

/** Apply one action. Returns an error string, or null on success. */
function act(room, p, msg) {
  if (room.winner) return 'The game is over.';
  if (!room.tokens[1] || !room.tokens[2]) return 'Waiting for your opponent to join.';
  if (room.turn !== p) return "It's not your turn.";
  const q = other(p);
  const me = room.pos[p];
  const opp = room.pos[q];
  const entry = {
    n: room.log.length,
    round: Math.floor(room.log.length / 2) + 1,
    player: p,
    action: null,
    revealed: null,
    priv: {},
  };

  switch (msg.type) {
    case 'move': {
      const { x, y } = msg;
      if (!Number.isInteger(x) || !Number.isInteger(y) || !inBounds(x, y)) return 'Invalid tile.';
      if (Math.max(Math.abs(x - me[0]), Math.abs(y - me[1])) !== 1) return 'You can only move to an adjacent tile.';
      if (isObstacle(x, y)) return 'That tile is blocked by an obstacle.';
      if (x === opp[0] && y === opp[1]) {
        // Bumping into the hidden opponent: you stay put, the turn is spent,
        // and it counts as standing still.
        entry.action = 'blocked';
        entry.priv.bumpedAt = [x, y];
        room.still[p]++;
        if (room.still[p] >= 2) entry.revealed = [...me];
      } else {
        room.pos[p] = [x, y];
        room.still[p] = 0;
        entry.action = 'move';
      }
      break;
    }
    case 'shoot': {
      const d = msg.dir;
      if (!Number.isInteger(d) || d < 0 || d > 7) return 'Invalid direction.';
      const { path, hit } = trace(me, d, opp);
      entry.action = 'shoot';
      entry.dir = d;
      entry.revealed = [...me];
      entry.path = path;
      entry.hit = hit;
      room.still[p] = 0;
      if (hit) {
        room.winner = p;
        room.reason = 'hit';
      }
      break;
    }
    case 'stay':
      entry.action = 'stay';
      room.still[p]++;
      if (room.still[p] >= 2) entry.revealed = [...me];
      break;
    default:
      return 'Unknown action.';
  }

  entry.priv.at = [...room.pos[p]];
  room.log.push(entry);
  if (!room.winner) room.turn = q;
  return null;
}

/* ---------- what each player may see ---------- */
function viewLog(room, viewer) {
  return room.log.map((e) => {
    const o = { n: e.n, round: e.round, player: e.player, action: e.action, revealed: e.revealed };
    if (e.action === 'shoot') {
      o.dir = e.dir;
      o.path = e.path;
      o.hit = e.hit;
    }
    if (e.player === viewer) Object.assign(o, e.priv); // your own position and bump info
    return o;
  });
}

function stateFor(room, p) {
  const q = other(p);
  const seated = !!(room.tokens[1] && room.tokens[2]);
  const myTurn = seated && !room.winner && room.turn === p;
  const me = room.pos[p];
  const moves = [];
  if (myTurn) {
    // Every in-bounds, non-obstacle neighbour. The opponent's tile is NOT excluded,
    // otherwise the list would give them away.
    for (const [dx, dy] of DIRS) {
      const x = me[0] + dx, y = me[1] + dy;
      if (inBounds(x, y) && !isObstacle(x, y)) moves.push([x, y]);
    }
  }
  return {
    type: 'state',
    room: room.id,
    game: room.game,
    you: p,
    map: { w: W, h: H, obstacles: OBSTACLES, spawns: SPAWN },
    phase: !seated ? 'waiting' : room.winner ? 'over' : 'playing',
    turn: room.turn,
    round: Math.floor(room.log.length / 2) + 1,
    me: { pos: me, still: room.still[p] },
    moves,
    log: viewLog(room, p),
    winner: room.winner,
    reason: room.reason,
    final: room.winner ? { 1: room.pos[1], 2: room.pos[2] } : null,
    opponentSeated: !!room.tokens[q],
    opponentOnline: !!room.socks[q],
    rematchVote: room.rematch.has(p),
    rematchOpp: room.rematch.has(q),
  };
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room) {
  room.touched = Date.now();
  for (const p of [1, 2]) {
    const ws = room.socks[p];
    if (ws) send(ws, stateFor(room, p));
  }
}

function attach(ws, room, p) {
  const old = room.socks[p];
  if (old && old !== ws) {
    old.room = null;
    old.close(4000, 'replaced');
  }
  ws.room = room;
  ws.player = p;
  room.socks[p] = ws;
}

function startRematch(room) {
  resetBoard(room);
  room.game++;
  room.rematch.clear();
  // swap who is Player 1 (moves first)
  [room.tokens[1], room.tokens[2]] = [room.tokens[2], room.tokens[1]];
  [room.socks[1], room.socks[2]] = [room.socks[2], room.socks[1]];
  for (const p of [1, 2]) if (room.socks[p]) room.socks[p].player = p;
}

/* ---------- websocket ---------- */
const wss = new WebSocketServer({ server, maxPayload: 2048 });

wss.on('connection', (ws) => {
  ws.room = null;
  ws.player = null;
  ws.msgCount = 0;
  const rate = setInterval(() => (ws.msgCount = 0), 1000);

  ws.on('message', (raw) => {
    if (++ws.msgCount > 20) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'create') {
      const room = createRoom();
      const p = msg.player === 1 || msg.player === 2 ? msg.player : Math.random() < 0.5 ? 1 : 2;
      const token = rid();
      room.tokens[p] = token;
      attach(ws, room, p);
      send(ws, { type: 'joined', room: room.id, token, player: p });
      return broadcast(room);
    }

    if (msg.type === 'join') {
      const room = typeof msg.room === 'string' ? rooms.get(msg.room) : null;
      if (!room) return send(ws, { type: 'error', code: 'no_room', message: 'This game does not exist. It may have ended or expired.' });
      let p = null;
      if (typeof msg.token === 'string') {
        if (room.tokens[1] === msg.token) p = 1;
        else if (room.tokens[2] === msg.token) p = 2;
      }
      let token = msg.token;
      if (!p) {
        p = !room.tokens[1] ? 1 : !room.tokens[2] ? 2 : null;
        if (!p) return send(ws, { type: 'error', code: 'full', message: 'This game already has two players.' });
        token = rid();
        room.tokens[p] = token;
      }
      attach(ws, room, p);
      send(ws, { type: 'joined', room: room.id, token, player: p });
      return broadcast(room);
    }

    const room = ws.room;
    const p = ws.player;
    if (!room || !p) return;
    let err = null;

    if (msg.type === 'move' || msg.type === 'shoot' || msg.type === 'stay') {
      err = act(room, p, msg);
    } else if (msg.type === 'resign') {
      if (!room.winner && room.tokens[1] && room.tokens[2]) {
        room.winner = other(p);
        room.reason = 'resignation';
      }
    } else if (msg.type === 'rematch') {
      if (room.winner) {
        room.rematch.add(p);
        if (room.rematch.size === 2) startRematch(room);
      }
    } else {
      return;
    }
    if (err) send(ws, { type: 'error', code: 'action', message: err });
    broadcast(room);
  });

  ws.on('close', () => {
    clearInterval(rate);
    const room = ws.room;
    if (room && room.socks[ws.player] === ws) {
      room.socks[ws.player] = null;
      broadcast(room);
    }
  });
  ws.on('error', () => {});
});

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) if (now - room.touched > ROOM_TTL_MS) rooms.delete(id);
}, 10 * 60 * 1000).unref();

module.exports = { createRoom, act, stateFor, trace, rooms, SPAWN, OBSTACLES };

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`\n  Fogshot is running at http://localhost:${PORT}\n`);
  });
}
