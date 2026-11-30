'use strict';

const DIAMETER = .93;
const MAX_HEIGHT_GAP = .91;
const STALE_MOVING = .23;
const STALE_IDLE = 1;
const MAX_EXTRAPOLATION = .04;
const LOOKAHEAD = .025;
const MAX_SPEED = 17;
const MAX_CORRECTION = .22;
const HIDDEN_OR_GHOST = 4 | 16;

function contactSample(player, stamp) {
  if (player.socket?.readyState !== 1 || !player.socket.contacts || player.contact || !player.pose) return null;
  const [x, y, z, vx, vy, vz, , , , , , , , flags, life] = player.pose;
  const speed = Math.hypot(vx, vy, vz);
  const age = (stamp - player.contactStamp) / 1000;
  if (flags & HIDDEN_OR_GHOST || !Number.isFinite(age) || age < 0 ||
      age > (speed > .6 ? STALE_MOVING : STALE_IDLE)) return null;
  const scale = Math.min(1, MAX_SPEED / (speed || 1));
  const projection = Math.min(age, MAX_EXTRAPOLATION) * scale;
  return {
    player, life, x: x + vx * projection, y: y + vy * projection, z: z + vz * projection,
    vx: vx * scale, vz: vz * scale
  };
}

function contactBetween(a, b, impulseLimit) {
  if (Math.abs(a.y - b.y) > MAX_HEIGHT_GAP) return null;
  const x = b.x - a.x;
  const z = b.z - a.z;
  const vx = b.vx - a.vx;
  const vz = b.vz - a.vz;
  const distance = Math.hypot(x, z);
  const speed = Math.hypot(vx, vz);
  const toward = -(x * vx + z * vz);
  // Look ahead for part of a tick to catch two runners closing fast. Receding
  // runners only get separation when their bodies still overlap.
  const approach = toward > 0 ? Math.min(LOOKAHEAD, toward / (speed * speed)) : 0;
  if (Math.hypot(x + vx * approach, z + vz * approach) >= DIAMETER) return null;
  const nx = distance > .001 ? x / distance : speed > .001 ? -vx / speed : 1;
  const nz = distance > .001 ? z / distance : speed > .001 ? -vz / speed : 0;
  const correction = Math.min(MAX_CORRECTION, Math.max(0, (DIAMETER - distance) * .5));
  const impulse = Math.min(impulseLimit, Math.max(0, -(vx * nx + vz * nz) * .65));
  return { nx, nz, correction, impulse, distance };
}

function confirmContact(player, life, id) {
  const contact = player.contact;
  if (contact && (contact.life !== life || id === contact.id)) player.contact = null;
}

function resetContacts(player) {
  player.contact = null;
  player.contactId = 0;
  // Wait for a fresh sample on the replacement socket before treating a
  // visible runner as a solid body again.
  player.contactStamp = -Infinity;
}

function resolveContacts(room, stamp, time, send) {
  const runners = [...room.players.values()].map(player => contactSample(player, stamp)).filter(Boolean);
  const pairs = [];
  for (let i = 0; i < runners.length; i++) {
    for (let j = i + 1; j < runners.length; j++) {
      const a = runners[i], b = runners[j];
      const hit = contactBetween(a, b, room.world === 'spinner' ? 7.2 : 5.4);
      if (hit) pairs.push({ a, b, ...hit });
    }
  }
  pairs.sort((a, b) => a.distance - b.distance);
  for (const { a, b, nx, nz, correction, impulse } of pairs) {
    if (a.player.contact || b.player.contact) continue;
    const first = a.player, second = b.player;
    first.contact = { id: ++first.contactId, life: a.life };
    second.contact = { id: ++second.contactId, life: b.life };
    function push(sample, direction) {
      const { player, life, x, y, z } = sample;
      send(player.socket, {
        type: 'push', id: player.contact.id, life, time, x, y, z,
        dx: direction * nx * correction, dz: direction * nz * correction,
        vx: direction * nx * impulse, vz: direction * nz * impulse
      });
    }
    push(a, -1);
    push(b, 1);
  }
}

module.exports = { confirmContact, resetContacts, resolveContacts };
