/**
 * Transport-Agnostic Authoritative Room & Matchmaking Manager
 *
 * Powers both Socket.IO (/socket.io) and native WebSocket (/ws) simultaneously
 * with automatic Timer / Non-Timer matchmaking queues, 30s search timeout,
 * server-authoritative chess clocks, and full move validation.
 */

import crypto from 'crypto';
import {
  createInitialState,
  otherColor,
  positionKey,
  toFEN,
  validateAndApplyMove,
} from './chessEngine.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 10 * 60 * 1000);
const DEFAULT_MAX_ROOMS = Number(process.env.MAX_ROOMS || 500);
const DEFAULT_MATCH_TIMEOUT_MS = Number(process.env.MATCH_TIMEOUT_MS || 30 * 1000);
const DEFAULT_TIMED_MS = Number(process.env.DEFAULT_TIMED_MS || 5 * 60 * 1000); // 5:00 per side

function sanitizeName(raw) {
  if (typeof raw !== 'string') return 'Player';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
  return cleaned || 'Player';
}

function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

export class ChessRoomManager {
  constructor(options = {}) {
    this.roomTtlMs = options.roomTtlMs || DEFAULT_ROOM_TTL_MS;
    this.maxRooms = options.maxRooms || DEFAULT_MAX_ROOMS;
    this.matchTimeoutMs = options.matchTimeoutMs || DEFAULT_MATCH_TIMEOUT_MS;
    this.defaultTimedMs = options.defaultTimedMs || DEFAULT_TIMED_MS;
    this.rooms = new Map();
    this.connectionIndex = new Map(); // connId -> { roomCode, color }
    this.matchQueues = { timed: [], untimed: [] };
    this.queueIndex = new Map(); // connId -> entry
    this.metrics = {
      startedAt: Date.now(),
      totalRoomsCreated: 0,
      totalMatchesFound: 0,
      totalMovesValidated: 0,
      totalMovesRejected: 0,
      totalGamesCompleted: 0,
    };
    this.listeners = new Set();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emitChange(event) {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // Ignore observer errors
      }
    }
  }

  generateRoomCode() {
    for (let attempt = 0; attempt < 100; attempt++) {
      let code = '';
      for (let i = 0; i < 5; i++) {
        code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return crypto.randomBytes(3).toString('hex').toUpperCase();
  }

  createClock(timed, initialTimeMs = this.defaultTimedMs, active = null) {
    if (!timed) {
      return {
        enabled: false,
        initialMs: null,
        w: null,
        b: null,
        active: null,
        updatedAt: Date.now(),
      };
    }
    return {
      enabled: true,
      initialMs: initialTimeMs,
      w: initialTimeMs,
      b: initialTimeMs,
      active,
      updatedAt: Date.now(),
    };
  }

  getClockSnapshot(room) {
    const now = Date.now();
    if (!room.clock || !room.clock.enabled) {
      return {
        enabled: false,
        initialMs: null,
        w: null,
        b: null,
        active: null,
        serverNow: now,
      };
    }
    let w = room.clock.w;
    let b = room.clock.b;
    if (room.status === 'playing' && room.clock.active) {
      const elapsed = Math.max(0, now - room.clock.updatedAt);
      if (room.clock.active === 'w') w = Math.max(0, w - elapsed);
      else if (room.clock.active === 'b') b = Math.max(0, b - elapsed);
    }
    return {
      enabled: true,
      initialMs: room.clock.initialMs,
      w,
      b,
      active: room.status === 'playing' ? room.clock.active : null,
      serverNow: now,
    };
  }

  clearClockTimer(room) {
    if (room.clockTimer) {
      clearTimeout(room.clockTimer);
      room.clockTimer = null;
    }
  }

  scheduleClockTimer(room) {
    this.clearClockTimer(room);
    if (!room.timed || room.status !== 'playing' || !room.clock || !room.clock.enabled || !room.clock.active) {
      return;
    }
    const active = room.clock.active;
    const elapsed = Math.max(0, Date.now() - room.clock.updatedAt);
    const remaining = Math.max(0, room.clock[active] - elapsed);
    room.clockTimer = setTimeout(() => {
      this.handleClockExpiry(room.code);
    }, remaining + 25);
  }

  handleClockExpiry(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room || room.status !== 'playing' || !room.timed || !room.clock?.enabled || !room.clock.active) {
      return;
    }
    const loser = room.clock.active;
    const now = Date.now();
    const elapsed = Math.max(0, now - room.clock.updatedAt);
    room.clock[loser] = Math.max(0, room.clock[loser] - elapsed);
    room.clock.updatedAt = now;

    if (room.clock[loser] > 0) {
      this.scheduleClockTimer(room);
      return;
    }

    const winner = otherColor(loser);
    room.clock.active = null;
    room.status = 'finished';
    room.outcome = 'timeout';
    room.winner = winner;
    room.drawOfferBy = null;
    room.updatedAt = now;
    this.clearClockTimer(room);
    this.metrics.totalGamesCompleted++;

    const clockSnap = this.getClockSnapshot(room);
    const stateSnap = this.getDetailedState(room);

    for (const c of ['w', 'b']) {
      const seat = room.seats[c];
      if (seat && seat.conn) {
        seat.conn.send('timeout', {
          room: room.code,
          loser,
          winner,
          clock: clockSnap,
          state: stateSnap,
        });
      }
    }

    this.emitChange({ type: 'game_timeout', room: room.code, loser, winner });
  }

  createFreshGame(timed = false, initialTimeMs = this.defaultTimedMs, activeClock = null) {
    const state = createInitialState();
    const reps = { [positionKey(state)]: 1 };
    return {
      state,
      reps,
      fen: toFEN(state),
      moves: [], // array of { fr, fc, r, c, promo, from, to, san }
      drawOfferBy: null,
      rematch: { w: false, b: false },
      status: 'waiting', // waiting | playing | finished
      outcome: null, // checkmate | stalemate | draw_agreed | resign | timeout | insufficient_material | fifty_move_rule | threefold_repetition
      winner: null, // 'w' | 'b' | null
      timed: !!timed,
      initialTimeMs: timed ? initialTimeMs : null,
      clock: this.createClock(!!timed, initialTimeMs, activeClock),
    };
  }

  getWireMoves(room) {
    return room.moves.map(({ fr, fc, r, c, promo }) => ({ fr, fc, r, c, promo: promo || null }));
  }

  getDetailedState(room) {
    return {
      room: room.code,
      status: room.status,
      turn: room.state.turn,
      fen: room.fen,
      ply: room.moves.length,
      moves: this.getWireMoves(room),
      history: room.moves,
      outcome: room.outcome,
      winner: room.winner,
      drawOfferBy: room.drawOfferBy,
      timed: !!room.timed,
      clock: this.getClockSnapshot(room),
      players: {
        w: room.seats.w
          ? { name: room.seats.w.name, online: !!room.seats.w.conn, transport: room.seats.w.transport }
          : null,
        b: room.seats.b
          ? { name: room.seats.b.name, online: !!room.seats.b.conn, transport: room.seats.b.transport }
          : null,
      },
    };
  }

  scheduleCleanupIfEmpty(room) {
    clearTimeout(room.cleanupTimer);
    const whiteOnline = !!(room.seats.w && room.seats.w.conn);
    const blackOnline = !!(room.seats.b && room.seats.b.conn);

    if (!whiteOnline && !blackOnline) {
      room.cleanupTimer = setTimeout(() => {
        const current = this.rooms.get(room.code);
        if (!current) return;
        const stillEmpty = !(current.seats.w && current.seats.w.conn) && !(current.seats.b && current.seats.b.conn);
        if (stillEmpty) {
          this.clearClockTimer(current);
          this.rooms.delete(room.code);
          this.emitChange({ type: 'room_expired', room: room.code });
        }
      }, this.roomTtlMs);
    }
  }

  cancelMatchmaking(connId) {
    const entry = this.queueIndex.get(connId);
    if (!entry) return { ok: false };
    this.queueIndex.delete(connId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const queue = this.matchQueues[entry.queueKey];
    if (queue) {
      const idx = queue.indexOf(entry);
      if (idx !== -1) queue.splice(idx, 1);
    }
    this.emitChange({ type: 'matchmaking_cancelled', queue: entry.queueKey });
    return { ok: true };
  }

  detachConnection(connId) {
    // Always remove from matchmaking queues if waiting
    this.cancelMatchmaking(connId);

    const binding = this.connectionIndex.get(connId);
    if (!binding) return;
    this.connectionIndex.delete(connId);

    const room = this.rooms.get(binding.roomCode);
    if (!room) return;
    const seat = room.seats[binding.color];
    if (seat && seat.conn && seat.conn.id === connId) {
      seat.conn = null;
      seat.lastDisconnectedAt = Date.now();
      const opp = room.seats[otherColor(binding.color)];
      if (opp && opp.conn) {
        opp.conn.send('opponent_left', {
          room: room.code,
          color: binding.color,
          name: seat.name,
        });
      }
      this.scheduleCleanupIfEmpty(room);
      this.emitChange({ type: 'player_disconnected', room: room.code, color: binding.color });
    }
  }

  bindConnection(conn, roomCode, color) {
    if (this.connectionIndex.has(conn.id)) {
      this.detachConnection(conn.id);
    } else {
      this.cancelMatchmaking(conn.id);
    }
    this.connectionIndex.set(conn.id, { roomCode, color });
  }

  /**
   * Automatic matchmaking for Timer vs Non-Timer queues.
   * Pairs two players clicking Play in the same mode immediately into one room,
   * or sends 'no_players' after 30 seconds if no opponent joins.
   */
  findMatch(conn, { name, timed } = {}) {
    if (this.rooms.size >= this.maxRooms) {
      return { ok: false, error: 'Server capacity reached. Please try again shortly.' };
    }

    // Leave any previous queue or active seat for this connection
    this.cancelMatchmaking(conn.id);
    if (this.connectionIndex.has(conn.id)) {
      this.detachConnection(conn.id);
    }

    const cleanName = sanitizeName(name);
    const isTimed = !!timed;
    const queueKey = isTimed ? 'timed' : 'untimed';
    const queue = this.matchQueues[queueKey];

    // Prune any stale/closed entries before matching
    while (queue.length > 0) {
      const candidate = queue[0];
      const alive = typeof candidate.conn.isOpen === 'function' ? candidate.conn.isOpen() : true;
      if (!alive || candidate.conn.id === conn.id) {
        queue.shift();
        this.queueIndex.delete(candidate.conn.id);
        if (candidate.timer) clearTimeout(candidate.timer);
      } else {
        break;
      }
    }

    // Match found immediately!
    if (queue.length > 0) {
      const waiter = queue.shift();
      this.queueIndex.delete(waiter.conn.id);
      if (waiter.timer) {
        clearTimeout(waiter.timer);
        waiter.timer = null;
      }

      const code = this.generateRoomCode();
      const waiterColor = crypto.randomInt(2) === 0 ? 'w' : 'b';
      const joinerColor = otherColor(waiterColor);
      const waiterToken = generateToken();
      const joinerToken = generateToken();
      const now = Date.now();
      const game = this.createFreshGame(isTimed, this.defaultTimedMs, isTimed ? 'w' : null);
      game.status = 'playing';

      const room = {
        code,
        createdAt: now,
        updatedAt: now,
        cleanupTimer: null,
        clockTimer: null,
        seats: { w: null, b: null },
        ...game,
      };

      room.seats[waiterColor] = {
        name: waiter.name,
        token: waiterToken,
        conn: waiter.conn,
        transport: waiter.conn.transport,
        joinedAt: now,
        lastDisconnectedAt: null,
      };

      room.seats[joinerColor] = {
        name: cleanName,
        token: joinerToken,
        conn,
        transport: conn.transport,
        joinedAt: now,
        lastDisconnectedAt: null,
      };

      this.rooms.set(code, room);
      this.connectionIndex.set(waiter.conn.id, { roomCode: code, color: waiterColor });
      this.connectionIndex.set(conn.id, { roomCode: code, color: joinerColor });
      this.metrics.totalRoomsCreated++;
      this.metrics.totalMatchesFound++;

      if (isTimed) {
        this.scheduleClockTimer(room);
      }

      const clockSnap = this.getClockSnapshot(room);
      const stateSnap = this.getDetailedState(room);

      // Notify waiting player that a match was found
      waiter.conn.send('matched', {
        room: code,
        token: waiterToken,
        color: waiterColor,
        opponent: cleanName,
        opponent_online: true,
        timed: isTimed,
        clock: clockSnap,
        moves: [],
        status: room.status,
        state: stateSnap,
      });

      this.emitChange({ type: 'match_found', room: code, timed: isTimed });

      return {
        ok: true,
        matched: true,
        room: code,
        token: joinerToken,
        color: joinerColor,
        opponent: waiter.name,
        opponent_online: true,
        timed: isTimed,
        clock: clockSnap,
        moves: [],
        status: room.status,
        state: stateSnap,
      };
    }

    // No opponent waiting yet -> enqueue with 30-second search timeout
    if (queue.length >= 200) {
      return { ok: false, error: 'Matchmaking queue is busy. Please try again.' };
    }

    const entry = {
      conn,
      name: cleanName,
      timed: isTimed,
      queueKey,
      joinedAt: Date.now(),
      timer: null,
    };

    entry.timer = setTimeout(() => {
      if (this.queueIndex.get(conn.id) !== entry) return;
      this.queueIndex.delete(conn.id);
      const idx = queue.indexOf(entry);
      if (idx !== -1) queue.splice(idx, 1);
      entry.timer = null;
      conn.send('no_players', {
        timed: isTimed,
        message: 'No players found. Please try again.',
      });
      this.emitChange({ type: 'matchmaking_timeout', queue: queueKey });
    }, this.matchTimeoutMs);

    queue.push(entry);
    this.queueIndex.set(conn.id, entry);
    this.emitChange({ type: 'matchmaking_queued', queue: queueKey });

    return {
      ok: true,
      searching: true,
      timed: isTimed,
      timeoutSec: Math.round(this.matchTimeoutMs / 1000),
    };
  }

  createRoom(conn, { name, color, timed } = {}) {
    if (this.rooms.size >= this.maxRooms) {
      return { ok: false, error: 'Server room capacity reached. Please try again shortly.' };
    }

    const chosenColor =
      color === 'w' || color === 'b' ? color : crypto.randomInt(2) === 0 ? 'w' : 'b';
    const code = this.generateRoomCode();
    const token = generateToken();
    const cleanName = sanitizeName(name);
    const isTimed = !!timed;
    const game = this.createFreshGame(isTimed, this.defaultTimedMs, null);

    const room = {
      code,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      cleanupTimer: null,
      clockTimer: null,
      seats: {
        w: null,
        b: null,
      },
      ...game,
    };

    room.seats[chosenColor] = {
      name: cleanName,
      token,
      conn,
      transport: conn.transport,
      joinedAt: Date.now(),
      lastDisconnectedAt: null,
    };

    this.rooms.set(code, room);
    this.bindConnection(conn, code, chosenColor);
    this.metrics.totalRoomsCreated++;
    this.emitChange({ type: 'room_created', room: code, color: chosenColor });

    return {
      ok: true,
      room: code,
      token,
      color: chosenColor,
      timed: isTimed,
      clock: this.getClockSnapshot(room),
      state: this.getDetailedState(room),
    };
  }

  joinRoom(conn, { room: rawCode, name } = {}) {
    const code = normalizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) {
      return { ok: false, error: 'Room not found.' };
    }

    const freeColor = ['w', 'b'].find((c) => !room.seats[c]);
    if (!freeColor) {
      return { ok: false, error: 'Room is full.' };
    }

    const token = generateToken();
    const cleanName = sanitizeName(name);
    const hostColor = otherColor(freeColor);
    const host = room.seats[hostColor];

    room.seats[freeColor] = {
      name: cleanName,
      token,
      conn,
      transport: conn.transport,
      joinedAt: Date.now(),
      lastDisconnectedAt: null,
    };

    clearTimeout(room.cleanupTimer);
    if (room.status === 'waiting') {
      room.status = 'playing';
      if (room.timed && room.clock?.enabled) {
        room.clock.active = room.state.turn;
        room.clock.updatedAt = Date.now();
        this.scheduleClockTimer(room);
      }
    }
    room.updatedAt = Date.now();
    this.bindConnection(conn, code, freeColor);

    const clockSnap = this.getClockSnapshot(room);
    const stateSnap = this.getDetailedState(room);

    if (host && host.conn) {
      host.conn.send('opponent_joined', {
        room: code,
        name: cleanName,
        color: freeColor,
        timed: !!room.timed,
        clock: clockSnap,
        state: stateSnap,
      });
    }

    this.emitChange({ type: 'player_joined', room: code, color: freeColor });

    return {
      ok: true,
      room: code,
      token,
      color: freeColor,
      opponent: host ? host.name : null,
      opponent_online: !!(host && host.conn),
      timed: !!room.timed,
      clock: clockSnap,
      moves: this.getWireMoves(room),
      state: stateSnap,
    };
  }

  rejoinRoom(conn, { room: rawCode, token, name } = {}) {
    const code = normalizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) {
      return { ok: false, fatal: true, error: 'Room no longer exists.' };
    }
    if (typeof token !== 'string' || !token) {
      return { ok: false, fatal: true, error: 'Missing reconnection token.' };
    }

    const color = ['w', 'b'].find((c) => room.seats[c] && room.seats[c].token === token);
    if (!color) {
      return { ok: false, fatal: true, error: 'Invalid reconnection token for this room.' };
    }

    const seat = room.seats[color];
    if (seat.conn && seat.conn.id !== conn.id) {
      this.connectionIndex.delete(seat.conn.id);
    }

    seat.conn = conn;
    seat.transport = conn.transport;
    seat.lastDisconnectedAt = null;
    if (name) {
      seat.name = sanitizeName(name);
    }

    clearTimeout(room.cleanupTimer);
    room.updatedAt = Date.now();
    this.bindConnection(conn, code, color);

    const opp = room.seats[otherColor(color)];
    if (opp && opp.conn) {
      opp.conn.send('opponent_back', {
        room: code,
        name: seat.name,
        color,
      });
    }

    this.emitChange({ type: 'player_rejoined', room: code, color });

    return {
      ok: true,
      room: code,
      token,
      color,
      opponent: opp ? opp.name : null,
      opponent_online: !!(opp && opp.conn),
      timed: !!room.timed,
      clock: this.getClockSnapshot(room),
      moves: this.getWireMoves(room),
      state: this.getDetailedState(room),
    };
  }

  getSeatForConnection(connId, rawCode) {
    const binding = this.connectionIndex.get(connId);
    if (!binding) return null;
    const expectedCode = rawCode ? normalizeRoomCode(rawCode) : binding.roomCode;
    if (expectedCode && expectedCode !== binding.roomCode) return null;
    const room = this.rooms.get(binding.roomCode);
    if (!room) return null;
    const seat = room.seats[binding.color];
    if (!seat || !seat.conn || seat.conn.id !== connId) return null;
    return { room, color: binding.color, seat };
  }

  handleMove(conn, { room: rawCode, ply, move } = {}) {
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) {
      return { ok: false, error: 'You are not seated in this room.' };
    }

    const { room, color } = ctx;

    if (!room.seats.w || !room.seats.b) {
      this.metrics.totalMovesRejected++;
      return {
        ok: false,
        sync: true,
        moves: this.getWireMoves(room),
        state: this.getDetailedState(room),
        error: 'Waiting for opponent to join before moves can be played.',
      };
    }

    if (room.status === 'finished') {
      this.metrics.totalMovesRejected++;
      return {
        ok: false,
        sync: true,
        moves: this.getWireMoves(room),
        state: this.getDetailedState(room),
        error: 'Game is already over.',
      };
    }

    if (room.state.turn !== color) {
      this.metrics.totalMovesRejected++;
      return {
        ok: false,
        sync: true,
        moves: this.getWireMoves(room),
        state: this.getDetailedState(room),
        error: 'Not your turn.',
      };
    }

    // Deduct elapsed time & check timeout BEFORE applying move
    if (room.timed && room.clock?.enabled && room.clock.active === color) {
      const now = Date.now();
      const elapsed = Math.max(0, now - room.clock.updatedAt);
      room.clock[color] = Math.max(0, room.clock[color] - elapsed);
      room.clock.updatedAt = now;
      if (room.clock[color] <= 0) {
        this.handleClockExpiry(room.code);
        return {
          ok: false,
          sync: true,
          moves: this.getWireMoves(room),
          state: this.getDetailedState(room),
          error: 'Time expired.',
        };
      }
    }

    if (ply !== undefined && ply !== null && ply !== room.moves.length + 1) {
      this.metrics.totalMovesRejected++;
      return {
        ok: false,
        sync: true,
        moves: this.getWireMoves(room),
        state: this.getDetailedState(room),
        error: 'Move sequence out of sync.',
      };
    }

    const result = validateAndApplyMove(room.state, room.reps, move);
    if (!result.ok) {
      this.metrics.totalMovesRejected++;
      return {
        ok: false,
        sync: true,
        moves: this.getWireMoves(room),
        state: this.getDetailedState(room),
        error: result.reason,
      };
    }

    room.state = result.state;
    room.reps = result.reps;
    room.fen = result.fen;
    room.moves.push(result.move);
    room.drawOfferBy = null;
    room.status = result.evaluation.status;
    room.outcome = result.evaluation.outcome;
    room.winner = result.evaluation.winner;
    room.updatedAt = Date.now();

    if (room.timed && room.clock?.enabled) {
      if (room.status === 'playing') {
        room.clock.active = room.state.turn;
        room.clock.updatedAt = Date.now();
        this.scheduleClockTimer(room);
      } else {
        room.clock.active = null;
        this.clearClockTimer(room);
      }
    }

    this.metrics.totalMovesValidated++;
    if (room.status === 'finished') {
      this.metrics.totalGamesCompleted++;
    }

    const opp = room.seats[otherColor(color)];
    const wireMove = {
      fr: result.move.fr,
      fc: result.move.fc,
      r: result.move.r,
      c: result.move.c,
      promo: result.move.promo,
    };

    const clockSnap = this.getClockSnapshot(room);
    const stateSnapshot = this.getDetailedState(room);

    if (opp && opp.conn) {
      opp.conn.send('move', {
        room: room.code,
        move: wireMove,
        detailedMove: result.move,
        ply: room.moves.length,
        clock: clockSnap,
        state: stateSnapshot,
      });
    }

    // Keep mover's clock tightly synchronized with authoritative server time
    if (room.timed && ctx.seat.conn) {
      ctx.seat.conn.send('clock', {
        room: room.code,
        clock: clockSnap,
      });
    }

    this.emitChange({
      type: 'move_played',
      room: room.code,
      color,
      san: result.move.san,
      ply: room.moves.length,
    });

    return {
      ok: true,
      room: room.code,
      move: wireMove,
      detailedMove: result.move,
      ply: room.moves.length,
      clock: clockSnap,
      state: stateSnapshot,
    };
  }

  handleSync(conn, { room: rawCode } = {}) {
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) {
      return { ok: false, error: 'Not seated in room.' };
    }
    return {
      ok: true,
      moves: this.getWireMoves(ctx.room),
      timed: !!ctx.room.timed,
      clock: this.getClockSnapshot(ctx.room),
      state: this.getDetailedState(ctx.room),
    };
  }

  handleResign(conn, { room: rawCode } = {}) {
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) return { ok: false, error: 'Not seated in room.' };
    const { room, color } = ctx;
    if (room.status === 'finished') {
      return { ok: false, error: 'Game is already over.' };
    }

    room.status = 'finished';
    room.outcome = 'resign';
    room.winner = otherColor(color);
    room.drawOfferBy = null;
    if (room.clock) room.clock.active = null;
    this.clearClockTimer(room);
    room.updatedAt = Date.now();
    this.metrics.totalGamesCompleted++;

    const opp = room.seats[otherColor(color)];
    if (opp && opp.conn) {
      opp.conn.send('resign', {
        room: room.code,
        by: color,
        winner: room.winner,
        state: this.getDetailedState(room),
      });
    }

    this.emitChange({ type: 'game_resigned', room: room.code, by: color });
    return { ok: true, winner: room.winner, state: this.getDetailedState(room) };
  }

  handleDrawOffer(conn, { room: rawCode } = {}) {
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) return { ok: false, error: 'Not seated in room.' };
    const { room, color } = ctx;
    if (room.status !== 'playing') {
      return { ok: false, error: 'Draw can only be offered during an active game.' };
    }
    if (room.drawOfferBy === color) {
      return { ok: false, error: 'Draw offer already pending.' };
    }

    room.drawOfferBy = color;
    room.updatedAt = Date.now();
    const opp = room.seats[otherColor(color)];
    if (opp && opp.conn) {
      opp.conn.send('draw_offer', { room: room.code, by: color });
    }
    this.emitChange({ type: 'draw_offered', room: room.code, by: color });
    return { ok: true };
  }

  handleDrawAccept(conn, { room: rawCode } = {}) {
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) return { ok: false, error: 'Not seated in room.' };
    const { room, color } = ctx;
    if (room.status !== 'playing') {
      return { ok: false, error: 'Game is not active.' };
    }
    if (!room.drawOfferBy || room.drawOfferBy === color) {
      return { ok: false, error: 'No opponent draw offer to accept.' };
    }

    room.status = 'finished';
    room.outcome = 'draw_agreed';
    room.winner = null;
    room.drawOfferBy = null;
    if (room.clock) room.clock.active = null;
    this.clearClockTimer(room);
    room.updatedAt = Date.now();
    this.metrics.totalGamesCompleted++;

    const opp = room.seats[otherColor(color)];
    if (opp && opp.conn) {
      opp.conn.send('draw_accept', { room: room.code, state: this.getDetailedState(room) });
    }
    this.emitChange({ type: 'draw_accepted', room: room.code });
    return { ok: true, state: this.getDetailedState(room) };
  }

  handleDrawDecline(conn, { room: rawCode } = {}) {
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) return { ok: false, error: 'Not seated in room.' };
    const { room, color } = ctx;
    if (!room.drawOfferBy || room.drawOfferBy === color) {
      return { ok: false, error: 'No opponent draw offer to decline.' };
    }

    room.drawOfferBy = null;
    room.updatedAt = Date.now();
    const opp = room.seats[otherColor(color)];
    if (opp && opp.conn) {
      opp.conn.send('draw_decline', { room: room.code });
    }
    this.emitChange({ type: 'draw_declined', room: room.code });
    return { ok: true };
  }

  handleRematch(conn, { room: rawCode } = {}) {
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) return { ok: false, error: 'Not seated in room.' };
    const { room, color } = ctx;

    if (!room.seats.w || !room.seats.b) {
      return { ok: false, error: 'Both players must be present for a rematch.' };
    }

    room.rematch[color] = true;
    room.updatedAt = Date.now();

    if (!(room.rematch.w && room.rematch.b)) {
      const opp = room.seats[otherColor(color)];
      if (opp && opp.conn) {
        opp.conn.send('rematch_request', { room: room.code, by: color });
      }
      return { ok: true, pending: true };
    }

    // Both players agreed: swap colors, reset board & clocks, restart timer if timed
    this.clearClockTimer(room);
    const fresh = this.createFreshGame(
      !!room.timed,
      room.initialTimeMs || this.defaultTimedMs,
      room.timed ? 'w' : null
    );
    fresh.status = 'playing';
    Object.assign(room, fresh);

    const prevW = room.seats.w;
    const prevB = room.seats.b;
    room.seats.w = prevB;
    room.seats.b = prevW;

    for (const c of ['w', 'b']) {
      const seat = room.seats[c];
      if (seat && seat.conn) {
        this.connectionIndex.set(seat.conn.id, { roomCode: room.code, color: c });
      }
    }

    if (room.timed) {
      this.scheduleClockTimer(room);
    }

    const clockSnap = this.getClockSnapshot(room);
    const stateSnapshot = this.getDetailedState(room);
    for (const c of ['w', 'b']) {
      const seat = room.seats[c];
      if (seat && seat.conn) {
        seat.conn.send('rematch', {
          room: room.code,
          color: c,
          timed: !!room.timed,
          clock: clockSnap,
          state: stateSnapshot,
        });
      }
    }

    this.emitChange({ type: 'rematch_started', room: room.code });
    return { ok: true, started: true, state: stateSnapshot };
  }

  handleLeave(conn, { room: rawCode } = {}) {
    this.cancelMatchmaking(conn.id);
    const ctx = this.getSeatForConnection(conn.id, rawCode);
    if (!ctx) return { ok: false };
    const { room, color } = ctx;

    this.connectionIndex.delete(conn.id);
    const leavingName = room.seats[color]?.name;
    room.seats[color] = null;
    room.rematch[color] = false;
    room.updatedAt = Date.now();

    const opp = room.seats[otherColor(color)];
    if (opp && opp.conn) {
      opp.conn.send('opponent_left', {
        room: room.code,
        color,
        name: leavingName,
        permanent: true,
      });
    }

    if (!room.seats.w && !room.seats.b) {
      clearTimeout(room.cleanupTimer);
      this.clearClockTimer(room);
      this.rooms.delete(room.code);
    } else {
      this.scheduleCleanupIfEmpty(room);
    }

    this.emitChange({ type: 'player_left', room: room.code, color });
    return { ok: true };
  }

  getPublicRoomList() {
    const list = [];
    for (const room of this.rooms.values()) {
      list.push({
        code: room.code,
        status: room.status,
        turn: room.state.turn,
        ply: room.moves.length,
        fen: room.fen,
        timed: !!room.timed,
        outcome: room.outcome,
        winner: room.winner,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
        players: {
          w: room.seats.w
            ? { name: room.seats.w.name, online: !!room.seats.w.conn, transport: room.seats.w.transport }
            : null,
          b: room.seats.b
            ? { name: room.seats.b.name, online: !!room.seats.b.conn, transport: room.seats.b.transport }
            : null,
        },
        openSeat: !room.seats.w || !room.seats.b,
      });
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getPublicRoom(rawCode) {
    const code = normalizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) return null;
    return this.getDetailedState(room);
  }

  getStats() {
    let onlinePlayers = 0;
    let activeGames = 0;
    let waitingRooms = 0;
    for (const room of this.rooms.values()) {
      if (room.seats.w?.conn) onlinePlayers++;
      if (room.seats.b?.conn) onlinePlayers++;
      if (room.status === 'playing') activeGames++;
      if (room.status === 'waiting') waitingRooms++;
    }
    return {
      activeRooms: this.rooms.size,
      waitingRooms,
      activeGames,
      onlinePlayers,
      queuedTimed: this.matchQueues.timed.length,
      queuedUntimed: this.matchQueues.untimed.length,
      uptimeSeconds: Math.floor((Date.now() - this.metrics.startedAt) / 1000),
      totalRoomsCreated: this.metrics.totalRoomsCreated,
      totalMatchesFound: this.metrics.totalMatchesFound,
      totalMovesValidated: this.metrics.totalMovesValidated,
      totalMovesRejected: this.metrics.totalMovesRejected,
      totalGamesCompleted: this.metrics.totalGamesCompleted,
      roomTtlSeconds: Math.floor(this.roomTtlMs / 1000),
      maxRooms: this.maxRooms,
    };
  }
}
