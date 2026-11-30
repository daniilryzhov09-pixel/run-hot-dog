'use strict';

const { createSocket } = require('node:dgram');
const { networkInterfaces } = require('node:os');
const { performance } = require('node:perf_hooks');
const worlds = require('./worlds.json');

const DISCOVERY_PORT = 43834;
const ANNOUNCEMENT = 'run-hot-dog-lan/1';
const INTERVAL = 2000;
const EXPIRY = 6500;
const MAX_PEERS = 192;
const ipv4Number = address => address.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0) >>> 0;
const ipv4String = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');

function subnets() {
  return Object.values(networkInterfaces()).flatMap(entries => entries
    .filter(entry => entry.family === 'IPv4' && !entry.internal && entry.netmask !== '255.255.255.255')
    .map(entry => {
      const address = ipv4Number(entry.address);
      const mask = ipv4Number(entry.netmask);
      return { address, mask, network: address & mask, broadcast: ipv4String((address & mask) | ~mask) };
    }));
}

function validLobby(lobby) {
  return lobby && typeof lobby.room === 'string' && /^[0-9A-F]{8}$/.test(lobby.room) &&
    typeof lobby.world === 'string' && Object.hasOwn(worlds, lobby.world) &&
    typeof lobby.name === 'string' && lobby.name.length > 0 && lobby.name.length <= 24 &&
    !/[\p{Cc}\p{Cf}]/u.test(lobby.name) && Number.isInteger(lobby.players) && lobby.players >= 1 && lobby.players <= 8 &&
    typeof lobby.full === 'boolean' && typeof lobby.bots === 'boolean';
}

function startLanDiscovery(port, localLobbies) {
  const socket = createSocket({ type: 'udp4', reuseAddr: true });
  const peers = new Map();
  let interval;
  function prune() {
    const now = performance.now();
    for (const [key, peer] of peers) if (peer.expires <= now) peers.delete(key);
  }
  function announce() {
    prune();
    const destinations = new Set(subnets().map(network => network.broadcast));
    for (const lobby of localLobbies()) {
      const packet = Buffer.from(JSON.stringify({ type: ANNOUNCEMENT, port, lobby }));
      for (const address of destinations) socket.send(packet, DISCOVERY_PORT, address, () => {});
    }
  }
  socket.on('error', error => {
    console.error('LAN discovery:', error.message);
    clearInterval(interval);
    try { socket.close(); } catch {}
  });
  socket.on('message', (data, remote) => {
    if (remote.port !== DISCOVERY_PORT || data.length > 512) return;
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message?.type !== ANNOUNCEMENT || !Number.isInteger(message.port) ||
        message.port < 1 || message.port > 65535 || !validLobby(message.lobby)) return;
    const address = ipv4Number(remote.address);
    const networks = subnets();
    if (!networks.some(net => (address & net.mask) === net.network) ||
        (message.port === port && networks.some(net => net.address === address))) return;
    const { room, name, world, players, full, bots, waiting } = message.lobby;
    const key = `${remote.address}:${message.port}/${room}`;
    if (!peers.has(key) && peers.size >= MAX_PEERS) return;
    const url = `http://${remote.address}:${message.port}/?room=${room}`;
    peers.set(key, { expires: performance.now() + EXPIRY,
      lobby: { room, name, world, players, full, bots, waiting: waiting === true, url } });
  });
  socket.bind(DISCOVERY_PORT, '0.0.0.0', () => {
    try { socket.setBroadcast(true); } catch (error) {
      socket.emit('error', error);
      return;
    }
    announce();
    interval = setInterval(announce, INTERVAL);
    interval.unref();
  });
  socket.unref();
  return () => {
    prune();
    return [...peers.values()].map(peer => peer.lobby);
  };
}

module.exports = { startLanDiscovery };
