'use strict';

const { randomBytes } = require('node:crypto');
const http = require('node:http');
const { networkInterfaces } = require('node:os');
const { isIPv4 } = require('node:net');
const { execFileSync } = require('node:child_process');
const { createReadStream, readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const { WebSocketServer } = require('ws');
const { makeRoomManager } = require('./roomManager');
const { startLanDiscovery } = require('./lanDiscovery');

const launcher = process.argv.includes('--launcher');
const launcherKey = launcher ? randomBytes(24).toString('hex') : '';
const origins = new Set(launcher ? [] : (process.env.ONLINE_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean));
for (const origin of origins) {
  if (origin !== new URL(origin).origin || !origin.startsWith('https://')) {
    throw new Error('ONLINE_ORIGINS must contain HTTPS origins without paths');
  }
}
const online = origins.size > 0;
const host = launcher ? '0.0.0.0' : process.env.HOST ?? (online ? '127.0.0.1' : '0.0.0.0');
const port = Number(launcher ? 0 : process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
const root = join(__dirname, '..');
const game = 'run-hot-dog.html';
const paths = new Map([
  ['/', game], ['/' + game, game],
  ['/client/multiplayer.js', 'client/multiplayer.js'],
  ['/client/multiplayer.css', 'client/multiplayer.css'],
  ['/assets/world-previews.js', 'assets/world-previews.js']
]);
for (const name of readdirSync(join(root, 'assets/pass'))) {
  if (/^[a-z0-9-]+\.webp$/.test(name)) paths.set('/assets/pass/' + name, 'assets/pass/' + name);
}
const contentTypes = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', webp: 'image/webp' };

function interfaces() {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    entries.filter(value => value.family === 'IPv4' && !value.internal).map(({ address }) => ({ name, address })));
}

function preferredAddress() {
  const addresses = interfaces();
  const configured = process.env.LAN_ADDRESS;
  if (configured && addresses.some(entry => entry.address === configured)) return configured;
  let primary;
  if (process.platform === 'darwin') {
    try {
      const route = execFileSync('/sbin/route', ['-n', 'get', 'default'], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] });
      primary = route.match(/interface:\s+(\S+)/)?.[1];
    } catch {}
  }
  const privateAddress = ({ address }) => /^(10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address);
  const physical = ({ name }) => /^(?:en|eth|wlan|wl|Wi-Fi|Ethernet)/i.test(name);
  return (addresses.find(entry => entry.name === primary && physical(entry)) ??
    addresses.find(entry => physical(entry) && privateAddress(entry)) ??
    addresses.find(physical) ?? addresses.find(privateAddress) ?? addresses[0])?.address ?? '';
}

function lanHostAllowed(request) {
  const hostname = request.headers.host?.split(':')[0];
  return hostname === 'localhost' || hostname === '127.0.0.1' ||
    (isIPv4(hostname ?? '') && interfaces().some(entry => entry.address === hostname));
}

const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
  const file = paths.get(request.url.split('?')[0]);
  if (online || !lanHostAllowed(request) || !file || !['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(404).end();
    return;
  }
  const path = join(root, file);
  const size = statSync(path, { throwIfNoEntry: false })?.size;
  if (size === undefined) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    'Content-Type': contentTypes[file.split('.').at(-1)],
    'Content-Length': size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache'
  });
  if (request.method === 'HEAD') response.end();
  else {
    const stream = createReadStream(path);
    stream.on('error', () => response.destroy());
    response.on('close', () => stream.destroy());
    stream.pipe(response);
  }
});

const sockets = new WebSocketServer({
  noServer: true, maxPayload: 4096, maxFragments: 16, maxBufferedChunks: 64, perMessageDeflate: false
});
const managers = makeRoomManager((request, id) => {
  if (online) return '';
  const local = request.socket.localAddress;
  const address = local && local !== '127.0.0.1' ? local : preferredAddress();
  return isIPv4(address) ? `http://${address}:${server.address().port}/?room=${id}` : '';
});
let nearbyLobbies = () => [];

server.on('upgrade', (request, socket, head) => {
  const { origin, host: authority } = request.headers;
  const loopback = request.socket.remoteAddress === '127.0.0.1';
  const fromPage = origin === `http://${authority}`;
  const fromApp = launcher && loopback && ['null', 'file://'].includes(origin) &&
    request.url === '/multiplayer?key=' + launcherKey;
  const allowed = online ? origins.has(origin) && request.url === '/multiplayer'
    : lanHostAllowed(request) && (fromApp || fromPage && request.url === '/multiplayer');
  if (!allowed || sockets.clients.size >= 192) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  sockets.handleUpgrade(request, socket, head, connection => sockets.emit('connection', connection, request));
});

sockets.on('connection', (socket, request) => {
  socket.request = request;
  socket.alive = true;
  const idle = setTimeout(() => { if (!socket.player) socket.terminate(); }, 6000);
  let previous = performance.now(), allowance = 55;
  socket.on('error', () => socket.terminate());
  socket.on('pong', () => { socket.alive = true; });
  socket.on('close', () => {
    clearTimeout(idle);
    managers.detach(socket, false);
  });
  socket.on('message', (data, binary) => {
    const stamp = performance.now();
    allowance = Math.min(55, allowance + (stamp - previous) * .035) - 1;
    previous = stamp;
    if (allowance < 0 || binary) {
      socket.close(1008, 'Unsupported message or rate');
      return;
    }
    let message;
    try { message = JSON.parse(data.toString()); } catch {
      socket.close(1007, 'Invalid JSON');
      return;
    }
    if (message?.type === 'discover' && !online && !socket.player) {
      socket.send(JSON.stringify({ type: 'lobbies', rooms: [
        ...managers.lobbies().map(lobby => ({ ...lobby, local: true })), ...nearbyLobbies()
      ] }));
      socket.close(1000);
      return;
    }
    managers.handle(socket, message);
  });
});
setInterval(managers.tick, 50).unref();
setInterval(() => {
  for (const socket of sockets.clients) {
    if (!socket.alive) socket.terminate();
    else if (socket.readyState === 1) {
      socket.alive = false;
      socket.ping();
    }
  }
}, 5000).unref();
server.on('error', error => {
  console.error(error.message);
  process.exit(1);
});
server.listen(port, host, () => {
  const listeningPort = server.address().port;
  if (!online && host !== '127.0.0.1') nearbyLobbies = startLanDiscovery(listeningPort, managers.lobbies);
  console.log(JSON.stringify({
    port: listeningPort, address: online ? '' : preferredAddress(), key: launcherKey || undefined
  }));
});
if (launcher) {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}
