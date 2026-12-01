const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const WebSocket = require('ws');
const worlds = require('../server/worlds.json');

const skin = { headwear: 'none', expression: 'happy', style: 'none', casing: '#f0534a' };
const hello = (type, name, room) => ({ type, version: 2, name, skin, ...(room ? { room } : {}) });
const messageType = type => message => message.type === type;
const joinError = code => message => message.type === 'error' && message.code === code;
const findPlayer = (snapshot, id) => snapshot.players.find(player => player.id === id);
const withPlayers = predicate => message => message.type === 'snapshot' && predicate(message);
const botUpdate = (...updates) => ({ type: 'bots', updates });
const pose = (slot, overrides = {}) => {
  const state = [(slot - 3.5) * 1.72, 0, -3.6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, null];
  for (const [index, value] of Object.entries(overrides)) state[index] = value;
  return { type: 'pose', pose: state };
};

async function startServer(t, options = {}) {
  const child = spawn(process.execPath, [
    require.resolve('../server/server.js'),
    ...(options.launcher ? ['--launcher'] : []),
  ], {
    env: {
      ...process.env, HOST: options.onlineOrigins ? '127.0.0.1' : '0.0.0.0',
      PORT: '0', LAN_ADDRESS: '', ONLINE_ORIGINS: options.onlineOrigins ?? '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const ready = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }).then(([line]) => JSON.parse(line)),
    exited.then(([code]) => { throw new Error(`Server exited with code ${code}: ${stderr}`); }),
  ]);
  assert.ok(Number.isInteger(ready.port) && ready.port > 0);
  const origin = `http://127.0.0.1:${ready.port}`;
  return { child, exited, origin, key: ready.key, url: `ws://127.0.0.1:${ready.port}/multiplayer` };
}

function connect(t, server, origin = server.origin, options = {}) {
  const socket = new WebSocket(server.url, { origin, ...options });
  const opened = once(socket, 'open');
  const events = new EventEmitter();
  const received = [];
  socket.on('error', () => {});
  socket.on('message', data => {
    received.push(JSON.parse(data));
    events.emit('message');
  });
  const closed = new Promise(resolve => {
    socket.once('close', (code, reason) => {
      events.emit('closed', code);
      resolve({ code, reason: reason.toString() });
    });
  });
  t.after(() => socket.terminate());

  async function take(predicate) {
    const match = received.findIndex(predicate);
    if (match >= 0) return received.splice(match, 1)[0];
    return new Promise((resolve, reject) => {
      function finish(action, result) {
        clearTimeout(timeout);
        events.off('message', check);
        events.off('closed', onClose);
        action(result);
      }
      function onClose(code) {
        finish(reject, new Error(`Socket closed with code ${code} before the expected message.`));
      }
      function check() {
        const index = received.findIndex(predicate);
        if (index >= 0) finish(resolve, received.splice(index, 1)[0]);
      }
      const timeout = setTimeout(() => {
        finish(reject, new Error(`Timed out waiting for a message. Received: ${JSON.stringify(received.slice(-3))}`));
      }, 3500);
      events.on('message', check);
      events.once('closed', onClose);
      if (socket.readyState === WebSocket.CLOSED) onClose('closed');
    });
  }

  return {
    opened, closed, take, received,
    send: data => socket.send(JSON.stringify(data)),
    raw: data => socket.send(data),
    terminate: () => socket.terminate(),
  };
}

async function welcome(t, server, request, origin) {
  const client = connect(t, server, origin);
  await client.opened;
  client.send(request);
  return { client, ...(await client.take(messageType('welcome'))) };
}

test('LAN discovery lists active local rooms and excludes rooms after the host leaves', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, { type: 'create', version: 2, name: 'LAN host', skin, world: 'neon', bots: false });
  async function discover() {
    const probe = connect(t, server);
    await probe.opened;
    probe.send({ type: 'discover' });
    return probe.take(message => message.type === 'lobbies');
  }
  const { rooms } = await discover();
  assert.deepEqual(rooms.find(lobby => lobby.room === host.room), {
    room: host.room, name: 'LAN host', world: 'neon', players: 1, full: false, bots: false, waiting: false, local: true
  });
  host.client.send({ type: 'leave' });
  await host.client.closed;
  assert.ok(!(await discover()).rooms.some(lobby => lobby.room === host.room));
});

test('LAN launcher serves the game and exits when the launcher process closes stdin', async t => {
  const server = await startServer(t, { launcher: true });
  const response = await fetch(server.origin + '/');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Run, Hot-Dog!/);
  const preview = await fetch(server.origin + '/assets/world-previews.js');
  assert.equal(preview.status, 200);
  await preview.body.cancel();
  const privateSource = await fetch(server.origin + '/server/server.js');
  assert.equal(privateSource.status, 404);
  await privateSource.body.cancel();
  await assert.rejects(connect(t, server, 'null').opened, /403/);
  const trusted = { ...server, url: server.url + '?key=' + server.key };
  const launched = await welcome(t, trusted, hello('create', 'Native host'), 'null');
  assert.match(launched.room, /^[A-F0-9]{8}$/);
  server.child.stdin.end();
  assert.deepEqual(await server.exited, [0, null]);
});

test('lobby waits for the host and shares a single countdown with all players', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, { ...hello('create', 'Host'), lobby: true, bots: false });
  const guest = await welcome(t, server, hello('join', 'Guest', host.room));
  assert.equal(host.startAt, null);
  assert.equal(guest.startAt, null);
  const waiting = await guest.client.take(withPlayers(snapshot => snapshot.players.length === 2));
  assert.equal(waiting.startAt, null);

  guest.client.send({ type: 'start' });
  await guest.client.take(joinError('bad-message'));
  const stillWaiting = await guest.client.take(withPlayers(snapshot => snapshot.time > waiting.time));
  assert.equal(stillWaiting.startAt, null);

  host.client.send({ type: 'start' });
  const countdown = snapshot => typeof snapshot.startAt === 'number';
  const [hostStart, guestStart] = await Promise.all([
    host.client.take(withPlayers(countdown)),
    guest.client.take(withPlayers(countdown))
  ]);
  assert.equal(guestStart.startAt, hostStart.startAt);
  assert.ok(hostStart.startAt - hostStart.time > 2.75 && hostStart.startAt - hostStart.time <= 3);

  host.client.send({ type: 'start' });
  const late = await welcome(t, server, hello('join', 'Late guest', host.room));
  assert.equal(late.startAt, hostStart.startAt);
  assert.ok(late.time < late.startAt);
  host.client.send({ type: 'leave' });
  const migrated = await guest.client.take(withPlayers(snapshot => snapshot.host === guest.id));
  assert.equal(migrated.startAt, hostStart.startAt);
  const running = await late.client.take(withPlayers(snapshot => snapshot.time >= late.startAt));
  assert.equal(running.startAt, late.startAt);
});

test('lobby assigns unique starting slots and replaces bots as humans join', async t => {
  const server = await startServer(t);
  for (const bots of [true, false]) {
    const host = await welcome(t, server, { ...hello('create', 'Host'), lobby: true, bots });
    const slots = new Set([host.slot]);
    for (let count = 1; count <= 8; count++) {
      const snapshot = await host.client.take(withPlayers(state => state.players.length === count));
      assert.ok([...slots, ...snapshot.botSlots].every(slot => Number.isInteger(slot) && slot >= 0 && slot < 8));
      assert.equal(slots.size, count);
      assert.equal(snapshot.botSlots.length, bots ? Math.max(0, 7 - count) : 0);
      assert.equal(new Set([...slots, ...snapshot.botSlots]).size, count + snapshot.botSlots.length);
      assert.deepEqual(new Set(snapshot.players.map(player => player.slot)), slots);
      if (count < 8) {
        const guest = await welcome(t, server, hello('join', `Guest ${count}`, host.room));
        slots.add(guest.slot);
      }
    }
  }
});

test('fresh runners exchange opposing pushes and wait for both acknowledgments', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, { ...hello('create', 'Host'), contacts: true, bots: false });
  const guest = await welcome(t, server, { ...hello('join', 'Guest', host.room), contacts: true });
  assert.equal(host.startAt, 0);
  const spawnA = pose(host.slot);
  const spawnB = pose(guest.slot);
  host.client.send(spawnA);
  guest.client.send(spawnB);
  await host.client.take(withPlayers(snapshot => snapshot.players.length === 2 && snapshot.players.every(player => player.pose)));

  const center = (spawnA.pose[0] + spawnB.pose[0]) / 2;
  const left = pose(host.slot, { 0: center - .25, 3: 2 });
  const right = pose(guest.slot, { 0: center + .25, 3: -2 });
  const airborne = pose(guest.slot, { 0: center + .25, 1: 1.3, 3: -2, 13: 2 });
  const noPushes = () => {
    assert.ok(!host.client.received.some(messageType('push')));
    assert.ok(!guest.client.received.some(messageType('push')));
  };

  host.client.send(left);
  guest.client.send(airborne);
  const separated = await host.client.take(withPlayers(snapshot =>
    findPlayer(snapshot, guest.id)?.pose?.[1] === 1.3 && findPlayer(snapshot, host.id)?.pose?.[0] === left.pose[0]));
  noPushes();

  // The moving host sample has aged out even though the next guest sample overlaps it.
  await delay(300);
  guest.client.send(right);
  await host.client.take(withPlayers(snapshot => snapshot.time > separated.time && findPlayer(snapshot, guest.id)?.pose?.[0] === right.pose[0] &&
    findPlayer(snapshot, guest.id)?.pose?.[1] === 0));
  noPushes();

  host.client.send(left);
  const [pushA, pushB] = await Promise.all([
    host.client.take(messageType('push')), guest.client.take(messageType('push'))
  ]);
  assert.equal(pushA.time, pushB.time);
  assert.ok(Number.isSafeInteger(pushA.id) && Number.isSafeInteger(pushB.id));
  assert.equal(pushA.life, 0);
  assert.equal(pushB.life, 0);
  assert.ok(pushA.dx < 0 && pushB.dx > 0);
  assert.ok(pushA.vx < 0 && pushB.vx > 0);
  assert.ok(Math.abs(pushA.dx + pushB.dx) < 1e-6 && Math.abs(pushA.vx + pushB.vx) < 1e-6);
  assert.ok(Math.abs(pushA.dx) <= .22 && Math.abs(pushA.vx) <= 5.4);
  assert.ok(Math.abs(pushA.dz) < 1e-6 && Math.abs(pushB.dz) < 1e-6);

  for (let i = 0; i < 4; i++) {
    await delay(80);
    host.client.send(left);
    guest.client.send(right);
  }
  await delay(70);
  noPushes();
  host.client.send({ ...left, pushAck: pushA.id });
  guest.client.send(right);
  await delay(80);
  noPushes();

  guest.client.send({ ...right, pushAck: pushB.id });
  const again = await Promise.all([host.client.take(messageType('push')), guest.client.take(messageType('push'))]);
  assert.ok(again[0].id > pushA.id && again[1].id > pushB.id);
});

test('rooms isolate poses, resume a dropped player, and transfer hosting', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, hello('create', 'Хост'));
  const guestSkin = { headwear: 'winterBeanie', expression: 'starlight', style: 'rainbow', casing: '#ab4600' };
  const guest = await welcome(t, server, { ...hello('join', 'Друг', host.room), skin: guestSkin });
  const other = await welcome(t, server, hello('create', 'Другая комната'));

  assert.match(host.room, /^[A-Z0-9]{8}$/);
  assert.match(host.token, /^[\w-]{16,}$/);
  assert.notEqual(host.id, guest.id);
  assert.notEqual(host.slot, guest.slot);
  assert.notEqual(host.room, other.room);
  assert.equal(host.host, host.id);
  assert.equal(guest.host, host.id);
  if (host.invite) {
    const invite = new URL(host.invite);
    assert.equal(invite.protocol, 'http:');
    assert.equal(invite.searchParams.get('room'), host.room);
    assert.notEqual(invite.hostname, 'localhost');
    assert.notEqual(invite.hostname, '127.0.0.1');
  }

  host.client.send(pose(host.slot));
  guest.client.send(pose(guest.slot));
  const seesGuest = await host.client.take(withPlayers(snapshot => Boolean(findPlayer(snapshot, guest.id)?.pose)));
  assert.equal(findPlayer(seesGuest, guest.id).name, 'Друг');
  assert.deepEqual(findPlayer(seesGuest, guest.id).skin, guestSkin);
  await guest.client.take(withPlayers(snapshot => Boolean(findPlayer(snapshot, host.id)?.pose)));
  const alone = await other.client.take(withPlayers(snapshot => snapshot.players.length === 1));
  assert.equal(alone.players[0].id, other.id);

  await delay(80);
  const moving = pose(host.slot, { 2: 1.35, 5: -4, 6: 0.42, 7: 0.6 });
  host.client.send(moving);
  const seesMotion = await guest.client.take(withPlayers(snapshot => findPlayer(snapshot, host.id)?.pose?.[7] === 0.6));
  assert.deepEqual(findPlayer(seesMotion, host.id).pose, moving.pose);

  const jumped = pose(guest.slot, { 1: 0.8, 2: 1.1, 4: 9.5, 5: -5, 6: -0.75, 13: 2 });
  guest.client.send(jumped);
  const seesJump = await host.client.take(withPlayers(snapshot => findPlayer(snapshot, guest.id)?.pose?.[13] === 2));
  assert.deepEqual(findPlayer(seesJump, guest.id).pose, jumped.pose);
  assert.ok(seesJump.time > host.time);

  guest.client.send({ type: 'ping', sent: 123 });
  assert.equal((await guest.client.take(messageType('pong'))).sent, 123);
  guest.client.terminate();
  await host.client.take(withPlayers(snapshot =>
    snapshot.time > seesJump.time && snapshot.players.length === 1 && snapshot.host === host.id));

  const resumed = await welcome(t, server, { type: 'resume', version: 2, room: guest.room, token: guest.token });
  assert.equal(resumed.id, guest.id);
  assert.equal(resumed.slot, guest.slot);
  assert.equal(resumed.host, host.id);
  await host.client.take(withPlayers(snapshot => snapshot.players.length === 2));
  host.client.send({ type: 'leave' });
  await resumed.client.take(withPlayers(snapshot => snapshot.players.length === 1 && snapshot.host === guest.id));
  resumed.client.send({ type: 'leave' });
  await resumed.client.closed;

  const late = connect(t, server);
  await late.opened;
  late.send(hello('join', 'Поздний игрок', host.room));
  await late.take(joinError('missing-room'));
});

test('room capacity and invalid request validation', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, hello('create', 'Host'));
  const overflow = await Promise.all(Array.from({ length: 7 }, (_, index) => {
    return welcome(t, server, hello('join', `Guest ${index}`, host.room));
  }));
  assert.equal(new Set([host.slot, ...overflow.map(player => player.slot)]).size, 8);
  await host.client.take(withPlayers(snapshot => snapshot.players.length === 8));

  const full = connect(t, server);
  await full.opened;
  full.send(hello('join', 'Overflow', host.room));
  await full.take(joinError('room-full'));

  const malformed = connect(t, server);
  await malformed.opened;
  malformed.send({ type: 'unknown' });
  await malformed.take(joinError('bad-message'));
  malformed.raw('{broken');
  assert.equal((await malformed.closed).code, 1007);

  const oversized = connect(t, server);
  await oversized.opened;
  oversized.raw('x'.repeat(4097));
  assert.equal((await oversized.closed).code, 1009);

  const excessive = connect(t, server);
  await excessive.opened;
  for (let i = 0; i < 100; i++) excessive.send({ type: 'ping', sent: i });
  assert.equal((await excessive.closed).code, 1008);
});

test('invalid coordinates and impossible displacement are not broadcast', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, hello('create', 'Host'));
  const guest = await welcome(t, server, hello('join', 'Guest', host.room));
  host.client.send(pose(host.slot));
  await guest.client.take(withPlayers(snapshot => Boolean(findPlayer(snapshot, host.id)?.pose)));

  host.client.send(pose(host.slot, { 0: 90000 }));
  const distantZ = worlds.spiral.bounds[4] + 1;
  host.client.send(pose(host.slot, { 2: distantZ }));
  await delay(80);
  host.client.send(pose(host.slot, { 2: 1.4, 7: 0.5 }));
  const moving = await guest.client.take(withPlayers(snapshot => findPlayer(snapshot, host.id)?.pose?.[7] === 0.5));
  assert.equal(findPlayer(moving, host.id).pose[2], 1.4);
  for (const snapshot of guest.client.received.filter(messageType('snapshot'))) {
    const coords = findPlayer(snapshot, host.id)?.pose;
    assert.ok(!coords || (coords[0] !== 90000 && coords[2] !== distantZ));
  }
});

test('rooms publish a crumble deadline after deck contact', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, hello('create', 'Host'));
  const guest = await welcome(t, server, hello('join', 'Guest', host.room));
  const [index, [x, y, z]] = Object.entries(worlds.spiral.decks)[0];
  const deck = Number(index);
  const spawn = pose(host.slot).pose;
  host.client.send({ ...pose(host.slot), deck });
  const outOfReach = await guest.client.take(withPlayers(snapshot => Boolean(findPlayer(snapshot, host.id)?.pose)));
  assert.deepEqual(outOfReach.platforms, []);

  // Walk the protocol pose toward the deck in small increments before claiming contact.
  const distance = Math.hypot(x - spawn[0], y - spawn[1], z - spawn[2]);
  const steps = Math.ceil(distance / 3);
  for (let i = 1; i < steps; i++) {
    await delay(45);
    host.client.send(pose(host.slot, {
      0: spawn[0] + (x - spawn[0]) * i / steps,
      1: y * i / steps,
      2: spawn[2] + (z - spawn[2]) * i / steps,
    }));
  }
  await delay(45);
  host.client.send({ ...pose(host.slot, { 0: x, 1: y, 2: z }), deck });
  const collapsing = await guest.client.take(withPlayers(snapshot => snapshot.platforms.some(([key]) => key === deck)));
  const [, breaksAt, returnsAt] = collapsing.platforms.find(([key]) => key === deck);
  assert.ok(breaksAt > collapsing.time);
  assert.ok(returnsAt > breaksAt);
});

test('room creator can disable bots and bot state stays inside the room', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, hello('create', 'Host'));
  const guest = await welcome(t, server, hello('join', 'Guest', host.room));
  const emptyHost = await welcome(t, server, { ...hello('create', 'Players only'), bots: false });
  const emptyGuest = await welcome(t, server, hello('join', 'Guest', emptyHost.room));
  assert.equal(host.botsEnabled, true);
  assert.equal(guest.botsEnabled, true);
  assert.equal(emptyHost.botsEnabled, false);
  assert.equal(emptyGuest.botsEnabled, false);

  const updates = Array.from({ length: 6 }, (_, index) => [index, pose(index, { 2: 0.4 }).pose]);
  const disabled = await emptyGuest.client.take(messageType('snapshot'));
  assert.equal(disabled.botsEnabled, false);
  assert.deepEqual(disabled.bots, []);
  emptyHost.client.send(botUpdate(...updates));
  await emptyHost.client.take(joinError('bad-message'));
  guest.client.send(botUpdate(...updates));
  await guest.client.take(joinError('bad-message'));

  host.client.send(botUpdate(...updates));
  const visible = await guest.client.take(withPlayers(snapshot => snapshot.bots.length === updates.length));
  assert.equal(visible.botsEnabled, true);
  assert.deepEqual(visible.bots.map(([slot, state]) => [slot, state]).sort(([a], [b]) => a - b), updates);
  const isolated = await emptyGuest.client.take(withPlayers(snapshot => snapshot.time > disabled.time));
  assert.deepEqual(isolated.bots, []);

  const invalid = connect(t, server);
  await invalid.opened;
  invalid.send({ ...hello('create', 'Wrong setting'), bots: 'true' });
  await invalid.take(joinError('bad-message'));
});

test('bot batches validate slots, schema, spawn and movement before broadcasting', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, { ...hello('create', 'Host'), bots: true });
  const guest = await welcome(t, server, hello('join', 'Guest', host.room));
  const initial = pose(0, { 2: 0.4 }).pose;
  const impossible = pose(0, { 2: worlds.spiral.bounds[4] + 1 }).pose;
  const invalid = pose(1, { 0: 90000 }).pose;
  for (const update of [
    botUpdate(),
    botUpdate([6, initial]),
    botUpdate([0, initial], [0, initial]),
    botUpdate([0, initial], [1, invalid]),
    botUpdate([0, impossible]),
    botUpdate([0, initial, 'invalid deck']),
  ]) {
    host.client.send(update);
    await host.client.take(joinError('bad-message'));
  }
  const blank = await guest.client.take(withPlayers(snapshot => snapshot.time > 0.3));
  assert.deepEqual(blank.bots, []);

  host.client.send(botUpdate([0, initial]));
  const joined = await guest.client.take(withPlayers(snapshot => snapshot.bots.length === 1));
  assert.deepEqual(joined.bots.map(([slot, state]) => [slot, state]), [[0, initial]]);
  host.client.send(botUpdate([0, impossible]));
  await host.client.take(joinError('bad-message'));
  const moving = pose(0, { 1: 0.2, 2: 0.15, 4: 2, 5: -3, 6: 0.4, 7: 0.3, 13: 2 }).pose;
  host.client.send(botUpdate([0, moving]));
  const updated = await guest.client.take(withPlayers(snapshot => snapshot.bots[0]?.[1][7] === 0.3));
  assert.deepEqual(updated.bots.map(([slot, state]) => [slot, state]), [[0, moving]]);
});

test('an elected host can republish bots and the resumed player cannot take over', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, hello('create', 'Host'));
  const guest = await welcome(t, server, hello('join', 'Guest', host.room));
  const initial = pose(0, { 2: 0.4 }).pose;
  host.client.send(botUpdate([0, initial]));
  const before = await guest.client.take(withPlayers(snapshot => snapshot.bots.length === 1));

  host.client.terminate();
  const migrated = await guest.client.take(withPlayers(snapshot => snapshot.host === guest.id));
  assert.ok(migrated.time > before.time);
  assert.equal(migrated.botsEnabled, true);
  assert.deepEqual(migrated.bots, []);

  const resumed = await welcome(t, server, { type: 'resume', version: 2, room: host.room, token: host.token });
  assert.equal(resumed.id, host.id);
  assert.equal(resumed.host, guest.id);
  assert.equal(resumed.botsEnabled, true);
  resumed.client.send(botUpdate([0, initial]));
  await resumed.client.take(joinError('bad-message'));

  guest.client.send(botUpdate([0, initial]));
  const seesNewHost = await resumed.client.take(withPlayers(snapshot => snapshot.bots.length === 1));
  assert.equal(seesNewHost.host, guest.id);
  assert.deepEqual(seesNewHost.bots.map(([slot, state]) => [slot, state]), [[0, initial]]);
});

test('room creation rejects unrecognized world identifiers', async t => {
  const server = await startServer(t);
  const client = connect(t, server);
  await client.opened;
  for (const world of ['future-world', '__proto__', 7, null]) {
    client.send({ ...hello('create', 'Host'), world });
    await client.take(joinError('bad-world'));
  }
});

test('selected worlds stay separate and Neon tiles survive host migration', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, { ...hello('create', 'Neon host'), world: 'neon' });
  const guest = await welcome(t, server, { ...hello('join', 'Neon guest', host.room), world: 'spinner' });
  const other = await welcome(t, server, { ...hello('create', 'Spinner host'), world: 'spinner' });
  assert.notEqual(host.room, other.room);
  assert.equal(host.world, 'neon');
  assert.equal(guest.world, host.world);
  assert.equal(host.seed, 193);
  assert.equal(guest.seed, host.seed);
  assert.equal(other.world, 'spinner');

  // The Neon room inherits the classic tile grid. Look up a top-floor tile
  // through the same floor, row and column order as the world's course.
  const { tileGrid } = worlds[worlds.neon.decksFrom];
  const { spacing, floors: [[radius, y]] } = tileGrid;
  assert.equal(y, worlds.neon.spawn[1]);
  const top = [];
  const limit = Math.floor(radius);
  for (let j = -limit; j <= limit; j++) {
    for (let i = -limit; i <= limit; i++) {
      if (Math.hypot(i, j) <= radius) top.push([i * spacing, j * spacing]);
    }
  }
  const tile = top.findIndex(([x, z]) => x === spacing * 3 && z === spacing * 2);
  assert.ok(tile > 0);
  const [x, z] = top[tile];
  host.client.send({ ...pose(host.slot, { 0: x, 1: y, 2: z }), deck: tile });
  const shared = await guest.client.take(withPlayers(snapshot => snapshot.platforms.some(([key]) => key === tile)));
  assert.equal(shared.world, 'neon');
  const deadline = shared.platforms.find(([key]) => key === tile);
  assert.ok(deadline[1] <= shared.time);
  assert.ok(Math.abs(deadline[2] - deadline[1] - 7) < 1e-6);

  other.client.send(pose(other.slot));
  const isolated = await other.client.take(withPlayers(snapshot => Boolean(findPlayer(snapshot, other.id)?.pose)));
  assert.equal(isolated.world, 'spinner');
  assert.deepEqual(isolated.platforms, []);

  host.client.terminate();
  const migrated = await guest.client.take(withPlayers(snapshot => snapshot.host === guest.id));
  assert.equal(migrated.world, 'neon');
  assert.deepEqual(migrated.platforms, [deadline]);
  const resumed = await welcome(t, server, { type: 'resume', version: 2, room: host.room, token: host.token });
  assert.equal(resumed.host, guest.id);
  assert.equal(resumed.world, 'neon');
  assert.equal(resumed.seed, host.seed);
});

test('Spinner gives both players the same winner and starts a clean rematch', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, { ...hello('create', 'Host'), world: 'spinner', lobby: true, bots: false });
  const guest = await welcome(t, server, hello('join', 'Guest', host.room));
  host.client.send({ type: 'start' });
  const started = await host.client.take(withPlayers(snapshot => Boolean(snapshot.standings)));
  const { roundNumber: round } = started;
  assert.equal(started.standings.total, 2);
  for (const { client, slot } of [host, guest]) client.send({ ...pose(slot), round });
  await host.client.take(withPlayers(snapshot => snapshot.players.every(player => player.pose)));
  for (const y of [-3.2, -6.4]) {
    host.client.send({ ...pose(host.slot, { 1: y, 4: -10, 13: 0 }), round });
    await delay(50);
  }
  const [winner, loser] = await Promise.all([guest, host].map(({ client }) =>
    client.take(withPlayers(snapshot => snapshot.standings?.done))));
  assert.deepEqual(winner.standings, loser.standings);
  assert.equal(winner.standings.winner, guest.id);
  assert.deepEqual(winner.standings.results.map(({ id, rank, status }) => [id, rank, status]),
    [[host.id, 2, 'fallen'], [guest.id, 1, 'finished']]);

  guest.client.send({ type: 'rematch' });
  await guest.client.take(joinError('bad-message'));
  host.client.send({ type: 'rematch' });
  const reset = await guest.client.take(withPlayers(snapshot => snapshot.roundNumber === round + 1));
  assert.equal(reset.standings, null);
  assert.ok(reset.players.every(player => player.pose === null));
  assert.deepEqual(reset.platforms, []);
});

test('Classic publishes server-confirmed finishing places only once', async t => {
  const server = await startServer(t);
  const host = await welcome(t, server, { ...hello('create', 'First'), lobby: true, bots: false });
  const guest = await welcome(t, server, hello('join', 'Second', host.room));
  host.client.send({ type: 'start' });
  const started = await host.client.take(withPlayers(snapshot => Boolean(snapshot.standings)));
  const { roundNumber: round } = started;
  async function crossFinish({ slot, client }) {
    const [x, y, z] = worlds.spiral.finish;
    const [sx, sy, sz] = pose(slot).pose;
    const steps = Math.ceil(Math.hypot(x - sx, y - sy, z - sz) / 3);
    for (let i = 0; i <= steps; i++) {
      const progress = i / steps;
      client.send({ ...pose(slot, { 0: sx + (x - sx) * progress, 1: sy + (y - sy) * progress,
        2: sz + (z - sz) * progress, 13: i === 0 || i === steps ? 1 : 0 }), round });
      await delay(12);
    }
    client.send({ ...pose(slot, { 0: x, 1: y, 2: z }), round });
  }
  await crossFinish(host);
  const first = await guest.client.take(withPlayers(snapshot => snapshot.standings?.winner === host.id));
  assert.equal(first.standings.done, false);
  await crossFinish(guest);
  const final = await host.client.take(withPlayers(snapshot => snapshot.standings?.done));
  assert.equal(final.standings.winner, host.id);
  assert.deepEqual(final.standings.results.map(({ id, rank }) => [id, rank]), [[host.id, 1], [guest.id, 2]]);
});

test('online browser connections require an allowed HTTPS origin', async t => {
  const allowed = 'https://example.github.io';
  const server = await startServer(t, { onlineOrigins: allowed });
  const denied = connect(t, server, 'https://unapproved.example');
  await assert.rejects(denied.opened, /Unexpected server response: 403/);
  const host = await welcome(t, server, hello('create', 'Online host'), allowed);
  assert.equal(host.host, host.id);
});
