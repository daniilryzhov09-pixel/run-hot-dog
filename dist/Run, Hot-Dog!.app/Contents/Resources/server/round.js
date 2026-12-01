'use strict';

const FALL_HEIGHT = -6;
const ARENA_LIMIT = 45;
const RACE_LIMIT = 300;
const botId = slot => `bot-${slot}`;

function openRound(room, slots) {
  room.round = {
    entries: new Map([
      ...[...room.players.values()].map(player =>
        [player.id, { id: player.id, name: player.name, slot: player.slot }]),
      ...slots.map(slot => [botId(slot), { id: botId(slot), slot, bot: true }])
    ]),
    winner: null, done: false, finished: 0, eliminated: 0
  };
}

function place(room, entry, time, status) {
  const round = room.round;
  const rank = room.map.finish ? ++round.finished : round.entries.size - round.eliminated++;
  Object.assign(entry, { rank, time, status });
  if (status === 'finished' && rank === 1) round.winner = entry.id;
  room.dirty = true;
}

function recordOutcome(room, id, pose, time, touchesDeck) {
  const entry = room.round?.entries.get(id);
  if (!entry || entry.rank) return;
  if (room.map.finish) {
    if ((pose[13] & 1) && !(pose[13] & 4) && touchesDeck(room.map.finish, pose)) {
      place(room, entry, time, 'finished');
    }
  } else if (pose[1] < FALL_HEIGHT) {
    place(room, entry, time, 'fallen');
  }
}

function resolveRound(room, time) {
  const round = room.round;
  if (!round || round.done) return;
  const active = [...round.entries.values()].filter(entry => !entry.status);
  const available = ({ id, bot }) => bot || room.players.has(id);
  if (room.map.finish) {
    const hasRacers = active.some(entry => !entry.bot && available(entry));
    for (const entry of active) if (time >= RACE_LIMIT || !hasRacers || !available(entry)) {
      Object.assign(entry, {time, status: 'dnf'});
      room.dirty = true;
    }
    if (active.every(entry => entry.status)) {
      round.done = room.dirty = true;
    }
    return;
  }
  for (const entry of active) if (!available(entry)) place(room, entry, time, 'dnf');
  const remaining = active.filter(entry => !entry.rank);
  const expired = time >= ARENA_LIMIT;
  if (!expired && (remaining.length > 1 || remaining.length === 1 && round.entries.size === 1)) return;
  if (expired && remaining.length > 1) {
    // Break ties on tiles by distance to the centre, the only tiebreaker in Spinner.
    const position = entry => (entry.bot ? room.bots.get(entry.slot) : room.players.get(entry.id))?.pose;
    const distance = pose => Math.hypot(pose[0], pose[2]);
    remaining.sort((a, b) => {
      const first = position(a), second = position(b);
      if (!first || !second) return Number(Boolean(first)) - Number(Boolean(second));
      const height = room.world === 'spinner' ? 0 : first[1] - second[1];
      return height || distance(second) - distance(first) || b.slot - a.slot;
    });
  }
  for (const entry of remaining) place(room, entry, time, 'finished');
  round.done = room.dirty = true;
}

function standings(room) {
  const { round, roundNumber } = room;
  if (!round) return null;
  return {
    number: roundNumber, total: round.entries.size, winner: round.winner, done: round.done,
    results: [...round.entries.values()].filter(entry => entry.status)
  };
}

module.exports = { openRound, recordOutcome, resolveRound, standings, botId };
