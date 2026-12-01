'use strict';

const { randomBytes, randomInt } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const worlds = require('./worlds.json');
const { confirmContact, resetContacts, resolveContacts } = require('./playerContacts');
const { openRound, recordOutcome, resolveRound, standings, botId } = require('./round');

const VERSION = 2;
const DEFAULT_WORLD = 'spiral';
const DEFAULT_SEED = 193;
const MAX_PLAYERS = 8;
const MAX_BOTS = 6;
const RECONNECT_MS = 20_000;
const ROOM_ID = /^[A-F0-9]{8}$/;
const TOKEN = /^[a-f0-9]{48}$/;
const SKIN_ID = /^[a-zA-Z0-9]{1,32}$/;
const now = () => performance.now();
const elapsed = (room, at = now()) => (at - room.started) / 1000;
const hex = bytes => randomBytes(bytes).toString('hex');
const number = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function arenaDecks({ spacing, width, floors }) {
  const decks = [];
  for (const [radius, y] of floors) {
    const limit = Math.floor(radius);
    for (let j = -limit; j <= limit; j++) {
      for (let i = -limit; i <= limit; i++) {
        if (Math.hypot(i, j) <= radius) decks.push([i * spacing, y, j * spacing, 1, 0, width, width, 'tile']);
      }
    }
  }
  return decks;
}

const decksByWorld = new Map(Object.entries(worlds).map(([id, { tileGrid, decks }]) =>
  [id, tileGrid ? arenaDecks(tileGrid) : decks ?? {}]));

function validSkin(skin) {
  return object(skin) && Object.keys(skin).length === 4 &&
    ['headwear', 'expression', 'style'].every(key => typeof skin[key] === 'string' && SKIN_ID.test(skin[key])) &&
    typeof skin.casing === 'string' && /^#[a-fA-F0-9]{6}$/.test(skin.casing);
}

function validPose(world, pose) {
  if (!Array.isArray(pose) || pose.length !== 16) return false;
  const [x, y, z, vx, vy, vz, yaw, step, squash, bendX, bendZ, sway, lift, flags, life, body] = pose;
  const [minX, maxX, minY, maxY, minZ, maxZ] = world.bounds;
  return number(x, minX - 20, maxX + 20) && number(y, minY - 14, maxY + 14) && number(z, minZ - 20, maxZ + 20) &&
    [vx, vy, vz].every(v => number(v, -90, 90)) && number(yaw, -3.142, 3.142) &&
    number(step, 0, 6.284) && number(squash, 0, 1) && Math.hypot(bendX, bendZ) <= .561 &&
    [bendX, bendZ, sway, lift].every(v => number(v, -2, 2)) &&
    Number.isInteger(flags) && number(flags, 0, 31) && Number.isSafeInteger(life) && life >= 0 &&
    (body === null || Array.isArray(body) && body.length === 33 && body.every(v => number(v, -4, 4)));
}

function nearStart(world, [x, y, z]) {
  const [sx, sy, sz] = world.spawn;
  if (Math.abs(y - sy) > 1.5) return false;
  if (world.spawnRadius) {
    const [min, max] = world.spawnRadius;
    return number(Math.hypot(x - sx, z - sz), min, max);
  }
  return Math.abs(x - sx) <= 9 && Math.abs(z - sz) <= 6;
}

function touchesDeck(deck, [x, y, z]) {
  const [dx, dy, dz, c, s, w, d] = deck;
  const u = c * (x - dx) + s * (z - dz);
  const v = c * (z - dz) - s * (x - dx);
  return Math.abs(y - dy) <= 1.2 && Math.abs(u) <= w / 2 + .7 && Math.abs(v) <= d / 2 + .7;
}

function validMovement(world, actor, pose, stamp) {
  const previous = actor?.pose;
  if (previous && pose[14] === previous[14]) {
    const dt = Math.min(1.5, (stamp - actor.updated) / 1000);
    return Math.hypot(pose[0] - previous[0], pose[1] - previous[1], pose[2] - previous[2]) <= 4 + dt * 90;
  }
  return nearStart(world, pose) && (!previous || pose[14] > previous[14]);
}

function recordPose(room, actor, pose, deckIndex, stamp, sampleTime) {
  const time = elapsed(room, stamp);
  actor.sampleTime = Math.max(actor.sampleTime ?? 0,
    sampleTime === undefined ? time : Math.max(time - .5, Math.min(time, sampleTime)));
  const previous = actor.pose;
  const bodyChanged = pose[15] && previous?.[15] && pose[15].some((value, i) => value !== previous[15][i]);
  if (!previous || bodyChanged || Boolean(pose[15]) !== Boolean(previous[15]) ||
      pose.slice(0, 15).some((value, i) => value !== previous[i])) {
    actor.pose = pose;
    actor.poseTime = actor.sampleTime;
    room.dirty = true;
  }
  actor.updated = stamp;
  const deck = deckIndex !== undefined && room.decks[deckIndex];
  if (deck && !(pose[13] & 4) && touchesDeck(deck, pose) &&
      (room.platforms.get(deckIndex)?.[1] ?? 0) <= time) {
    const kind = deck[7];
    if (kind === 'crumble') room.platforms.set(deckIndex, [time + .55, time + 3.15]);
    else if (kind === 'spring') room.platforms.set(deckIndex, [time, time + .29]);
    else if (kind === 'tile') room.platforms.set(deckIndex, [time, time + 7]);
    room.dirty = true;
  }
}

function sendPacket(socket, packet) {
  if (socket.readyState !== 1) return;
  if (socket.bufferedAmount > 64 * 1024) socket.terminate();
  else socket.send(packet);
}

function send(socket, message) { sendPacket(socket, JSON.stringify(message)); }

function makeRoomManager(inviteFor) {
  const rooms = new Map();

  function botSlots(room) {
    if (!room.botsEnabled) return [];
    if (room.round) return [...room.round.entries.values()].filter(entry => entry.bot).map(entry => entry.slot);
    if (!room.lobby) return Array.from({ length: MAX_BOTS }, (_, i) => i);
    const occupied = new Set([...room.players.values()].map(player => player.slot));
    return room.spawnOrder.filter(slot => !occupied.has(slot)).slice(0, Math.max(0, MAX_BOTS + 1 - occupied.size));
  }

  function lobbies() {
    return [...rooms.values()].flatMap(room => {
      const host = room.players.get(room.host);
      if (!host?.socket) return [];
      return [{
        room: room.id, world: room.world, name: host.name,
        players: [...room.players.values()].filter(player => player.socket).length,
        full: room.players.size >= MAX_PLAYERS || Boolean(room.round && !room.round.done),
        bots: room.botsEnabled, waiting: room.startAt === null
      }];
    });
  }

  function rosterChanged(room) {
    const host = room.players.get(room.host)?.socket
      ? room.host : [...room.players.values()].find(p => p.socket)?.id ?? null;
    if (host !== room.host) {
      room.host = host;
      room.botEpoch++;
      room.bots.clear();
    }
    if (!room.players.size) rooms.delete(room.id);
    room.dirty = true;
  }

  function detach(socket, leaving) {
    const { room, player } = socket;
    if (!player || player.socket !== socket) return;
    socket.room = socket.player = null;
    player.socket = null;
    resetContacts(player);
    player.expires = now() + RECONNECT_MS;
    if (leaving) room.players.delete(player.id);
    rosterChanged(room);
  }

  function enter(socket, room, player, contacts) {
    resetContacts(player);
    player.socket = socket;
    socket.room = room;
    socket.player = player;
    socket.contacts = contacts === true;
    rosterChanged(room);
    const time = elapsed(room);
    send(socket, { type: 'welcome', room: room.id, id: player.id, token: player.token,
      slot: player.slot, host: room.host, world: room.world, seed: room.map.seed ?? DEFAULT_SEED,
      startAt: room.startAt, roundNumber: room.roundNumber, lobby: room.lobby,
      botsEnabled: room.botsEnabled, botEpoch: room.botEpoch, time, invite: inviteFor(socket.request, room.id) });
    send(socket, snapshot(room, time));
  }

  function prepareRound(room, time) {
    if (!room.lobby || room.round || room.startAt === null || time < room.startAt) return;
    openRound(room, botSlots(room));
    room.dirty = true;
  }

  function scheduleRound(room) {
    room.round = null;
    room.roundNumber++;
    room.startAt = elapsed(room) + 3;
    room.bots.clear();
    room.platforms.clear();
    for (const player of room.players.values()) {
      player.pose = player.poseTime = player.sampleTime = undefined;
      resetContacts(player);
    }
    room.dirty = true;
  }

  function handle(socket, message) {
    const error = code => send(socket, { type: 'error', code });
    if (!object(message) || typeof message.type !== 'string') return error('bad-message');
    const { type, room: id, name, skin, token, pose, deck, version, sent, bots, updates, world = DEFAULT_WORLD } = message;
    if (type === 'ping') {
      if (!number(sent, 0, Number.MAX_SAFE_INTEGER)) return error('bad-message');
      send(socket, { type: 'pong', sent, time: socket.room ? elapsed(socket.room) : 0 });
      return;
    }
    if (type === 'start' || type === 'rematch') {
      const { room, player } = socket;
      if (!player || player.socket !== socket || room.host !== player.id) return error('bad-message');
      if (type === 'start' ? room.startAt === null : room.round?.done) scheduleRound(room);
      return;
    }
    if (type === 'leave') {
      detach(socket, true);
      socket.close(1000);
      return;
    }
    if (type === 'pose') {
      const { room, player } = socket;
      const { pushAck, sampleTime } = message;
      if (!player || player.socket !== socket || !validPose(room.map, pose) ||
          (deck !== undefined && !Number.isInteger(deck)) ||
          (pushAck !== undefined && (!Number.isSafeInteger(pushAck) || pushAck < 0)) ||
          (sampleTime !== undefined && (!Number.isFinite(sampleTime) || sampleTime < 0))) {
        return error('bad-message');
      }
      const stamp = now();
      const time = elapsed(room, stamp);
      if (room.startAt === null || (room.lobby && message.round !== room.roundNumber)) return;
      if (time < room.startAt && !nearStart(room.map, pose)) return;
      prepareRound(room, time);
      if (room.round && (room.round.done || room.round.entries.get(player.id)?.status || !room.round.entries.has(player.id))) return;
      if (validMovement(room.map, player, pose, stamp)) {
        confirmContact(player, pose[14], pushAck);
        recordPose(room, player, pose, time >= room.startAt ? deck : undefined, stamp, sampleTime);
        player.contactStamp = room.started + player.sampleTime * 1000;
        if (room.round) {
          recordOutcome(room, player.id, pose, time - room.startAt, touchesDeck);
          if (room.round.entries.get(player.id).status) resetContacts(player);
          resolveRound(room, time - room.startAt);
        }
      }
      return;
    }
    if (type === 'bots') {
      const { room, player } = socket;
      if (!player || player.socket !== socket || room.host !== player.id || !room.botsEnabled ||
          !Array.isArray(updates) || updates.length < 1 || updates.length > MAX_BOTS) return error('bad-message');
      const stamp = now();
      const time = elapsed(room, stamp);
      const { sampleTime } = message;
      if (room.startAt === null || (room.lobby && message.round !== room.roundNumber) || room.round?.done) return;
      prepareRound(room, time);
      const slots = botSlots(room);
      const visited = new Set();
      for (const update of updates) {
        if (!Array.isArray(update) || update.length < 2 || update.length > 3) return error('bad-message');
        const [index, nextPose, nextDeck] = update;
        if (!slots.includes(index) || visited.has(index) ||
            (update.length === 3 && !Number.isInteger(nextDeck)) || (!room.lobby && !validPose(room.map, nextPose))) {
          return error('bad-message');
        }
        visited.add(index);
      }
      for (const [index, nextPose, nextDeck] of updates) {
        const entry = room.round?.entries.get(botId(index));
        if (entry?.status || room.round?.done || (room.lobby && !validPose(room.map, nextPose))) continue;
        const bot = room.bots.get(index) ?? {};
        if (time < room.startAt && !nearStart(room.map, nextPose)) continue;
        if (!validMovement(room.map, bot, nextPose, stamp)) {
          if (!room.lobby) return error('bad-message');
          continue;
        }
        recordPose(room, bot, nextPose, time >= room.startAt ? nextDeck : undefined, stamp,
          number(sampleTime, 0, Number.MAX_SAFE_INTEGER) ? sampleTime : undefined);
        room.bots.set(index, bot);
        if (room.round) {
          recordOutcome(room, botId(index), nextPose, time - room.startAt, touchesDeck);
          resolveRound(room, time - room.startAt);
        }
      }
      return;
    }
    if (!['create', 'join', 'resume'].includes(type) || socket.player) return error('bad-message');
    if (version !== VERSION) return error('version');
    if (type !== 'create' && (typeof id !== 'string' || !ROOM_ID.test(id))) return error('bad-room');

    let room = rooms.get(id);
    if (type !== 'create' && !room) return error('missing-room');
    if (type === 'resume') {
      if (typeof token !== 'string' || !TOKEN.test(token)) return error('bad-message');
      const player = [...room.players.values()].find(p => p.token === token && (p.socket || p.expires > now()));
      if (!player) return error('expired');
      if (player.socket) player.socket.close(4001, 'Resumed elsewhere');
      enter(socket, room, player, message.contacts);
      return;
    }
    if (typeof name !== 'string' || name !== name.trim() || name.length > 24 || !name ||
        /[\p{Cc}\p{Cf}]/u.test(name) || !validSkin(skin)) return error('bad-message');
    if (type === 'create') {
      if (bots !== undefined && typeof bots !== 'boolean') return error('bad-message');
      if (typeof world !== 'string' || !Object.hasOwn(worlds, world)) return error('bad-world');
      if (rooms.size >= 64) return error('server-full');
      let roomId;
      do { roomId = hex(4).toUpperCase(); } while (rooms.has(roomId));
      const map = worlds[world];
      const decks = decksByWorld.get(map.decksFrom ?? world);
      const lobby = message.lobby === true;
      const spawnOrder = Array.from({ length: MAX_PLAYERS }, (_, i) => i);
      if (lobby) for (let i = spawnOrder.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [spawnOrder[i], spawnOrder[j]] = [spawnOrder[j], spawnOrder[i]];
      }
      room = { id: roomId, world, map, decks, players: new Map(), platforms: new Map(), bots: new Map(), botsEnabled: bots ?? true, botEpoch: 0,
        lobby, spawnOrder, startAt: lobby ? null : 0, roundNumber: 0, round: null,
        started: now(), lastSnapshot: -1, host: null };
      rooms.set(roomId, room);
    }
    prepareRound(room, elapsed(room));
    if (room.round && !room.round.done) return error('round-started');
    if (room.players.size >= MAX_PLAYERS) return error('room-full');
    const slots = new Set([...room.players.values()].map(p => p.slot));
    const slot = room.spawnOrder.find(i => !slots.has(i));
    if (room.lobby && !room.round) room.bots.delete(slot);
    const player = { id: hex(8), token: hex(24), slot, name, skin, pose: null };
    room.players.set(player.id, player);
    enter(socket, room, player, message.contacts);
  }

  function snapshot(room, time) {
    const availableBots = botSlots(room);
    for (const slot of room.bots.keys()) if (!availableBots.includes(slot)) room.bots.delete(slot);
    return {
      type: 'snapshot', time, host: room.host, world: room.world, botsEnabled: room.botsEnabled, botEpoch: room.botEpoch,
      startAt: room.startAt, roundNumber: room.roundNumber, standings: standings(room), botSlots: availableBots,
      players: [...room.players.values()].filter(p => p.socket).map(({ id, name, skin, slot, pose, poseTime }) => (
        { id, name, skin, slot, pose: pose ?? null, poseTime }
      )),
      bots: [...room.bots].map(([index, bot]) => [index, bot.pose, bot.poseTime]),
      platforms: [...room.platforms].map(([index, [breakAt, returnAt]]) => [index, breakAt, returnAt])
    };
  }

  function tick() {
    const stamp = now();
    for (const room of rooms.values()) {
      for (const [id, p] of room.players) {
        if (!p.socket && p.expires <= stamp) room.players.delete(id);
      }
      if (!room.players.size) {
        rooms.delete(room.id);
        continue;
      }
      const time = elapsed(room, stamp);
      prepareRound(room, time);
      if (room.round) resolveRound(room, time - room.startAt);
      if (room.startAt !== null && time >= room.startAt && !room.round?.done) resolveContacts(room, stamp, time, send);
      for (const [deck, [, returnAt]] of room.platforms) {
        if (returnAt <= time) {
          room.platforms.delete(deck);
          room.dirty = true;
        }
      }
      if (!room.dirty && time - room.lastSnapshot < .25) continue;
      room.lastSnapshot = time;
      room.dirty = false;
      const packet = JSON.stringify(snapshot(room, time));
      for (const player of room.players.values()) {
        if (player.socket) sendPacket(player.socket, packet);
      }
    }
  }

  return { handle, detach, tick, lobbies };
}

module.exports = { makeRoomManager };
