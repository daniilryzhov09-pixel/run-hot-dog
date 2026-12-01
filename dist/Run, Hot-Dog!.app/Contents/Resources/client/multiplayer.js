(() => {
  'use strict';

  const VERSION = 2;
  const ROOM_ID = /^[0-9a-f]{8}$/i;
  const LAN_IP = /^(?:\d{1,3}\.){3}\d{1,3}$/;
  const SECOND = 1000;
  const clock = () => performance.now() / SECOND;
  const native = window.webkit?.messageHandlers?.hotDogMultiplayer;

  function lanURL(input) {
    const url = new URL(input.includes('://') ? input : 'http://' + input);
    if (url.protocol !== 'http:' || url.username || url.password || url.hash ||
        !LAN_IP.test(url.hostname) || !['/', '/run-hot-dog.html'].includes(url.pathname)) throw Error('bad-address');
    return url;
  }

  function onlineURL(input) {
    const url = new URL(input.includes('://') ? input : 'wss://' + input);
    if (url.protocol === 'https:') url.protocol = 'wss:';
    if (!input || url.protocol !== 'wss:' || url.username || url.password || url.hash || url.search ||
        !['/', '/multiplayer'].includes(url.pathname)) throw Error('bad-address');
    url.pathname = '/multiplayer';
    return url;
  }

  const messages = {
    'bad-address': ['Проверьте адрес сервера или ссылку.', 'Check the server address or invite link.'],
    'bad-room': ['Введите ссылку или код из 8 символов.', 'Enter an invite link or an 8-character code.'],
    'bad-world': ['Эта карта недоступна. Выберите другую.', 'This map is unavailable. Choose another.'],
    'bad-message': ['Проверьте имя и версию игры.', 'Check your player name and game version.'],
    'missing-room': ['Комната больше недоступна. Попросите новое приглашение.', 'Room not found. Ask for a new invite.'],
    'room-full': ['В комнате уже заняты все 8 мест.', 'All 8 spots in the room are taken.'],
    'round-started': ['Раунд уже идёт. Войдите после его окончания.', 'The round is in progress. Join after it ends.'],
    'server-full': ['Сервер заполнен. Попробуйте позже.', 'The server is full. Try again later.'],
    version: ['Версии игры и сервера различаются. Обновите страницу.', 'Game and server versions differ. Update the page.'],
    expired: ['Время восстановления истекло. Войдите в комнату снова.', 'Reconnect window expired. Join the room again.'],
    offline: ['LAN-сервер недоступен. Запустите игру через npm start или откройте приглашение хоста.', 'LAN server unavailable. Start the game with npm start or open the host’s invite.'],
    'online-unavailable': ['ONLINE-сервер недоступен. Проверьте WSS-адрес и разрешённый адрес сайта на сервере.', 'ONLINE server unavailable. Check the WSS address and the allowed site origin on the server.'],
    'online-address': ['Введите WSS-адрес работающего ONLINE-сервера. Для игры по Wi-Fi откройте LAN-приглашение хоста.', 'Enter the WSS address of a running ONLINE server. To play over Wi-Fi, open the host’s LAN invite.'],
    'missing-node': ['Установите Node.js 22+ и снова нажмите «Создать комнату».', 'Install Node.js 22+ and press Create Room again.'],
    failed: ['Не удалось запустить LAN-сервер. Проверьте установку Node.js 22+.', 'LAN server failed to start. Check your Node.js 22+ installation.'],
    'lan-address': ['Укажите LAN IPv4 и порт сервера или откройте приглашение.', 'Enter the server LAN IPv4 and port or open an invite.'],
    'invite-address': ['LAN IPv4 не найден. Введите адрес этого компьютера для ссылки.', 'LAN IPv4 unavailable. Enter this computer’s address for the invite.'],
    'online-page': ['Для ONLINE откройте игру на HTTPS-странице.', 'For ONLINE, open the game on an HTTPS page.'],
    opening: ['Игра откроется в браузере по адресу сервера.', 'The game will open in your browser at the server address.'],
    connecting: ['Подключение к серверу…', 'Connecting to server…'],
    reconnecting: ['Связь потеряна. Переподключаемся…', 'Connection lost. Reconnecting…'],
    lost: ['Связь не восстановлена. Войдите в комнату снова.', 'Could not reconnect. Join the room again.'],
    replaced: ['Профиль комнаты уже открыт в другом окне.', 'This room session was opened in another window.'],
    copied: ['Ссылка скопирована.', 'Invite link copied.'],
    'copy-manual': ['Ссылка выделена. Скопируйте её вручную.', 'The link is selected. Copy it manually.']
  };

  window.bindHotDogMultiplayer = ({ $, tr, start, end, clearControls, skin, editSkin, worlds,
    pose, sync, botUpdates, clearBotDecks, resetBots, solo }) => {
    const ui = Object.fromEntries([...document.querySelectorAll('[data-multi]')].map(node => [node.dataset.multi, node]));
    let opened = false, session, endpoint, socket, request;
    let gameStarted = false, botCount = 0, pushAck = 0, pendingPush;
    let pending = false, retryAt = 0, retryDelay = 0, attemptTimeout;
    let lastHeard = 0, lastPing = -Infinity, clockOffset = 0, bestRtt = Infinity;
    let previousPose = '', lastPose = -Infinity, lastSnapshot = -Infinity, snapshotJitter = 0;
    let lastRenderTime = -Infinity, standings;
    let previousBots = '', lastBots = -Infinity, botEpoch;
    let nativeWaiter, nativeRequest, lastStatus = '';
    let search, probe, searchTimer, displayedLobbies;
    let players = [];
    let invited = ROOM_ID.test(new URLSearchParams(location.search).get('room') ?? '');
    const offlineCode = () => endpoint?.protocol === 'wss:' ? 'online-unavailable' : 'offline';
    const waiting = () => Boolean(session && session.startAt === null);
    const roomClock = () => clock() + clockOffset;
    const startDelay = () => (session?.startAt ?? roomClock()) - roomClock();
    const gameTime = () => Math.max(0,-startDelay());

    function status(code = '') {
      lastStatus = code;
      ui.status.textContent = messages[code] ? tr(...messages[code]) : '';
      const lost = code === 'reconnecting';
      ui.roomState.textContent = lost ? ui.status.textContent : roomLine();
    }

    function roomLine() {
      if (!session) return '';
      const host = session.host === session.id ? tr('Хост', 'Host') : '';
      const bots = botCount ? tr(`Боты: ${botCount}`, `Bots: ${botCount}`) : '';
      return [session.room, `${players.length}/8`, bots, host].filter(Boolean).join(' · ');
    }

    function updateInvite() {
      if (!session) return;
      let link = session.invite;
      if (endpoint.protocol === 'wss:') {
        const page = new URL(location.href);
        page.search = '';
        page.hash = '';
        page.searchParams.set('room', session.room);
        page.searchParams.set('server', endpoint.href);
        link = page.href;
      } else if (ui.inviteHost.value.trim()) {
        try {
          const address = lanURL(ui.inviteHost.value.trim());
          if (address.hostname.startsWith('127.') || address.hostname === '0.0.0.0') throw Error();
          const override = new URL(session.invite || `http://${address.hostname}:${endpoint.port || 80}/`);
          override.hostname = address.hostname;
          override.searchParams.set('room', session.room);
          link = override.href;
        } catch { link = ''; }
      }
      ui.invite.value = link;
      ui.copy.disabled = !link;
      ui.share.hidden = typeof navigator.share !== 'function';
      ui.share.disabled = !link;
      if (!link && lastStatus !== 'reconnecting') status('invite-address');
      else if (lastStatus === 'invite-address') status();
    }

    function updateUI() {
      const inRoom = Boolean(session);
      ui.screen.hidden = !opened;
      ui.roomBar.hidden = !gameStarted;
      ui.form.hidden = inRoom;
      ui.session.hidden = !inRoom;
      ui.create.disabled = ui.join.disabled = ui.skin.disabled = pending;
      ui.worldSettings.hidden = invited;
      const online = ui.mode.value === 'online';
      ui.findLobbies.hidden = online;
      ui.findLobbies.disabled = pending;
      ui.lanField.hidden = online;
      ui.onlineField.hidden = !online;
      ui.inviteHostField.hidden = endpoint?.protocol === 'wss:';
      ui.back.textContent = inRoom ? tr('В игру', 'Back to Game') : tr('Назад', 'Back');
      ui.back.hidden = waiting();
      ui.startGame.hidden = !waiting() || session.host !== session.id;
      ui.startGame.disabled = Boolean(retryAt);
      ui.lobbyInfo.hidden = ui.roster.hidden = !waiting();
      ui.solo.hidden = !retryAt;
      if (waiting()) {
        ui.lobbyInfo.textContent = session.host === session.id
          ? tr('Пригласите игроков и запустите общий отсчёт.', 'Invite players and start the shared countdown.')
          : tr('Ждём, пока хост начнёт игру.', 'Waiting for the host to start.');
        ui.roster.replaceChildren(...players.map(player => {
          const item = document.createElement('li');
          const role = player.id === session.host ? tr('Хост', 'Host') : '';
          item.textContent = role ? `${player.name} · ${role}` : player.name;
          return item;
        }));
      }
      ui.roomTitle.textContent = roomLine();
      ui.roomWorld.textContent = session ? worldName(session.world) : '';
      ui.roomState.textContent = lastStatus === 'reconnecting' ? ui.status.textContent : roomLine();
      updateInvite();
    }

    function worldName(world) {
      for (const mode of worlds()) {
        const map = mode.maps.find(map => map.id === world);
        if (map) return mode.name === map.name ? map.name : `${mode.name} · ${map.name}`;
      }
      return '';
    }

    function populateMaps() {
      const mode = worlds().find(mode => mode.id === ui.gameMode.value);
      const previous = ui.map.value;
      ui.map.replaceChildren(...mode.maps.map(({name,id}) => new Option(name,id)));
      if (mode.maps.some(map => map.id === previous)) ui.map.value = previous;
      ui.mapField.hidden = mode.maps.length === 1;
    }

    function localizeWorlds() {
      const previous = ui.gameMode.value;
      ui.gameMode.replaceChildren(...worlds().map(({name,id}) => new Option(name,id)));
      if (previous) ui.gameMode.value = previous;
      populateMaps();
    }

    function show(code = '') {
      clearControls();
      opened = true;
      $('intro').hidden = true;
      status(code);
      if (!session) localizeWorlds();
      updateUI();
      (waiting() ? ui.copy : session ? ui.back : ui.name).focus({preventScroll:true});
    }

    function hide() {
      if (ui.lanDialog.open) {
        ui.lanDialog.close();
        return;
      }
      if (waiting()) return;
      opened = false;
      if (!session) {
        invited = false;
        disconnect();
        $('intro').hidden = false;
        $('multi-open').focus({preventScroll:true});
      } else document.activeElement?.blur();
      updateUI();
    }

    function transmit(message) {
      if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 16_384) return false;
      socket.send(JSON.stringify(message));
      return true;
    }

    function sendPose(stamp, deck) {
      if (stamp - lastPose < .05) return false;
      const values = pose();
      const current = JSON.stringify(values);
      if (current === previousPose && deck === undefined && stamp-lastPose < .45) return false;
      if (!transmit({type:'pose', pose:values, deck, pushAck, sampleTime:roomClock(), round:session.roundNumber})) return false;
      previousPose = current;
      lastPose = stamp;
      return true;
    }

    function sendBots(stamp) {
      if (!hostsBots() || botEpoch !== session.botEpoch || stamp - lastBots < .085) return;
      const updates = botUpdates();
      if (!updates.length) return;
      const current = JSON.stringify(updates);
      if (current === previousBots && stamp-lastBots < .45) return;
      if (!transmit({type:'bots', updates, sampleTime:roomClock(), round:session.roundNumber})) return;
      previousBots = current;
      lastBots = stamp;
      clearBotDecks();
    }

    const hostsBots = () => Boolean(session?.botsEnabled && session.host === session.id);

    function startIfScheduled() {
      if (gameStarted || waiting()) return;
      gameStarted = true;
      lastPose = lastBots = lastRenderTime = -Infinity;
      previousPose = previousBots = '';
      pushAck = 0;
      pendingPush = undefined;
      if (session.lobby) opened = false;
      start(session.slot, gameTime(), session.world, session.seed, Math.max(0,startDelay()));
    }

    function disconnect(leaving = false) {
      if (leaving) transmit({ type: 'leave' });
      const old = socket;
      socket = undefined;
      old?.close();
      pending = false;
      request = undefined;
      clearTimeout(attemptTimeout);
      retryAt = 0;
    }

    function leave(code = '', leaving = true) {
      disconnect(leaving);
      const wasInGame = gameStarted;
      session = undefined;
      gameStarted = false;
      botCount = 0;
      pendingPush = undefined;
      standings = undefined;
      players = [];
      if (wasInGame) end();
      ui.inviteHost.value = '';
      show(code);
    }

    function recover() {
      if (!session) {
        disconnect();
        status(offlineCode());
        updateUI();
        return;
      }
      clearControls();
      if (!retryAt) {
        retryAt = clock() + 18;
        retryDelay = .3;
      }
      if (clock() >= retryAt) {
        leave('lost', false);
        return;
      }
      status('reconnecting');
      updateUI();
      const interrupted = session;
      setTimeout(() => {
        if (session === interrupted && retryAt && !socket) connect();
      }, retryDelay * SECOND);
      retryDelay = Math.min(retryDelay * 1.7, 2.5);
    }

    function connect() {
      let connection;
      try { connection = new WebSocket(endpoint.href); } catch { recover(); return; }
      socket = connection;
      attemptTimeout = setTimeout(() => {
        if (socket !== connection) return;
        socket = undefined;
        connection.close();
        recover();
      }, 4500);
      connection.onopen = () => {
        if (socket !== connection) return;
        transmit(session ? { type:'resume', version:VERSION, room:session.room, token:session.token, contacts:true } : request);
      };
      connection.onmessage = ({ data }) => {
        if (socket !== connection) return;
        let message;
        try { message = JSON.parse(data); } catch { return; }
        if (!message || typeof message !== 'object') return;
        lastHeard = clock();
        if (message.type === 'error') {
          if (session && !retryAt) return;
          leave(message.code || 'offline', false);
        } else if (message.type === 'welcome') {
          clearTimeout(attemptTimeout);
          pending = false;
          retryAt = 0;
          const resumed = Boolean(session);
          if (resumed && session.roundNumber !== message.roundNumber) gameStarted = false;
          session = message;
          if (session.startAt === undefined) session.startAt = 0;
          pushAck = 0;
          pendingPush = undefined;
          if (!resumed) botEpoch = message.botEpoch;
          players = [];
          bestRtt = Infinity;
          lastSnapshot = -Infinity;
          snapshotJitter = 0;
          lastPing = lastPose = -Infinity;
          previousPose = '';
          lastBots = -Infinity;
          previousBots = '';
          clockOffset = message.time - lastHeard;
          if (!resumed) opened = waiting() || request.type === 'create';
          status();
          clearControls();
          startIfScheduled();
          if (endpoint.protocol === 'wss:') {
            try { localStorage.setItem('hotdog-online-server', endpoint.href); } catch {}
          }
          if (gameStarted) sendPose(lastHeard);
          updateUI();
          if (opened && !resumed) ui.copy.focus({preventScroll:true});
        } else if (message.type === 'snapshot' && session) {
          if (!Array.isArray(message.players) || !Array.isArray(message.platforms)) return;
          const changed = players.length !== message.players.length || session.host !== message.host ||
            session.startAt !== message.startAt || botCount !== (message.botSlots?.length ?? 0) ||
            standings?.done !== message.standings?.done;
          if (message.roundNumber !== session.roundNumber) gameStarted = false;
          if (botEpoch !== message.botEpoch) {
            botEpoch = message.botEpoch;
            previousBots = '';
            resetBots();
          }
          players = message.players;
          botCount = message.botSlots?.length ?? 0;
          session.host = message.host;
          session.botEpoch = message.botEpoch;
          session.startAt = message.startAt;
          session.roundNumber = message.roundNumber;
          standings = message.standings;
          const delay = Math.max(0, roomClock() - message.time);
          const interval = lastHeard - lastSnapshot;
          if (interval < .65) {
            const jitter = Math.min(.25, Math.max(delay, interval - .05));
            snapshotJitter += (jitter - snapshotJitter) * (jitter > snapshotJitter ? .4 : .12);
          }
          lastSnapshot = lastHeard;
          startIfScheduled();
          if (gameStarted) sync({
            ...message, time:Math.max(0,message.time-session.startAt), startAt:session.startAt,
            platforms:message.platforms.map(([id,start,end])=>[id,start-session.startAt,end-session.startAt])
          });
          if (changed || waiting()) updateUI();
        } else if (message.type === 'push' && gameStarted) {
          if (Number.isSafeInteger(message.id) && message.id > (pendingPush?.id ?? pushAck) &&
              [message.time,message.x,message.y,message.z,message.dx,message.dz,message.vx,message.vz].every(Number.isFinite)) {
            pendingPush = message;
          }
        } else if (message.type === 'pong' && session) {
          const rtt = lastHeard - message.sent;
          if (rtt < bestRtt * 1.5 + .015) {
            const offset = message.time - lastHeard + rtt / 2;
            clockOffset = bestRtt === Infinity ? offset : clockOffset + (offset - clockOffset) * .25;
            bestRtt = Math.min(bestRtt, rtt);
          }
        }
      };
      connection.onerror = () => { if (socket === connection) connection.close(); };
      connection.onclose = event => {
        if (socket !== connection) return;
        clearTimeout(attemptTimeout);
        socket = undefined;
        if (event.code === 4001) leave('replaced', false);
        else recover();
      };
    }

    function openElsewhere(url) {
      if (native) {
        native.postMessage({type:'open', url:url.href});
        status('opening');
      } else location.assign(url.href);
    }

    function nativeEndpoint() {
      if (!nativeRequest) nativeRequest = new Promise((resolve, reject) => {
        const timer = setTimeout(() => nativeWaiter({status:'failed'}), 4200);
        nativeWaiter = state => {
          clearTimeout(timer);
          nativeRequest = nativeWaiter = undefined;
          if (state.status !== 'ready') {
            reject(Error(state.status));
            return;
          }
          const url = new URL(`ws://127.0.0.1:${state.port}/multiplayer`);
          url.searchParams.set('key', state.key);
          resolve(url);
        };
        native.postMessage({type:'start'});
      });
      return nativeRequest;
    }

    function renderLobbies(rooms) {
      const current = JSON.stringify(rooms);
      if (displayedLobbies === current) return;
      displayedLobbies = current;
      ui.lobbyStatus.textContent = rooms.length ? '' : tr('Пока нет открытых комнат. Поиск продолжается…', 'No open rooms yet. Searching…');
      ui.lobbies.replaceChildren();
      for (const lobby of rooms) {
        if (!ROOM_ID.test(lobby.room)) continue;
        const item = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = [lobby.name, worldName(lobby.world), `${lobby.players}/8`,
          lobby.bots ? tr('Боты', 'Bots') : '', lobby.waiting ? tr('Ожидание', 'Waiting') : ''].filter(Boolean).join(' · ');
        const button = document.createElement('button');
        button.className = 'menu-audio';
        button.type = 'button';
        button.disabled = lobby.full;
        button.textContent = lobby.full ? tr('Заполнено', 'Full') : lobby.local ? tr('Войти', 'Join') : tr('Открыть', 'Open');
        button.onclick = () => {
          ui.lanDialog.close();
          ui.joinInput.value = lobby.local ? lobby.room : lobby.url;
          begin('join', lobby.local);
        };
        item.append(label, button);
        ui.lobbies.append(item);
      }
    }

    async function findLobbies(token) {
      try {
        if (!native && location.protocol !== 'http:') throw Error('lan-address');
        const url = native ? await nativeEndpoint() : new URL('/multiplayer', location.href);
        if (search !== token) return;
        url.protocol = 'ws:';
        const rooms = await new Promise((resolve, reject) => {
          const connection = probe = new WebSocket(url);
          const timer = setTimeout(() => connection.close(), 4000);
          connection.onopen = () => connection.send(JSON.stringify({type:'discover'}));
          connection.onmessage = ({data}) => {
            try {
              const message = JSON.parse(data);
              if (message.type === 'lobbies' && Array.isArray(message.rooms)) resolve(message.rooms);
              else reject(Error('offline'));
            } catch (error) { reject(error); }
            connection.close();
          };
          connection.onclose = () => {
            clearTimeout(timer);
            reject(Error('offline'));
          };
        });
        if (search === token) renderLobbies(rooms);
      } catch (error) {
        if (search !== token) return;
        displayedLobbies = undefined;
        ui.lobbies.replaceChildren();
        ui.lobbyStatus.textContent = tr(...(messages[error.message] ?? messages.offline));
      }
      if (search === token) searchTimer = setTimeout(() => findLobbies(token), 2000);
    }

    async function begin(type, localLobby = false) {
      if (pending || session) return;
      const name = ui.name.value.trim() || tr('Игрок', 'Player');
      if (name.length > 24 || /[\p{Cc}\p{Cf}]/u.test(name)) {
        status('bad-message');
        ui.name.focus();
        return;
      }
      pending = true;
      status('connecting');
      updateUI();
      try {
        let room = type === 'join' ? ui.joinInput.value.trim() : '';
        let online = ui.mode.value === 'online';
        let target;
        if (room && !ROOM_ID.test(room)) {
          let invite;
          try { invite = new URL(room); } catch { throw Error('bad-room'); }
          room = invite.searchParams.get('room') ?? '';
          const onlineServer = invite.searchParams.get('server');
          if (!ROOM_ID.test(room)) throw Error('bad-room');
          if (invite.protocol === 'https:' && onlineServer) {
            ui.mode.value = 'online';
            ui.online.value = onlineServer;
            online = true;
          } else {
            target = lanURL(invite.href);
            ui.mode.value = 'lan';
            online = false;
          }
        }
        if (type === 'join' && !ROOM_ID.test(room)) throw Error('bad-room');
        try { localStorage.setItem('hotdog-multiplayer-name', name); } catch {}
        if (online) {
          if (location.protocol !== 'https:') throw Error('online-page');
          const address = ui.online.value.trim();
          if (!address) throw Error('online-address');
          endpoint = onlineURL(address);
        } else {
          if (!localLobby && !target && ui.lan.value.trim()) target = lanURL(ui.lan.value.trim());
          if (target && target.origin !== location.origin) {
            target.search = '';
            if (room) target.searchParams.set('room', room.toUpperCase());
            else target.searchParams.set('lan', '1');
            openElsewhere(target);
            pending = false;
            updateUI();
            return;
          }
          if (location.protocol === 'http:') endpoint = new URL('/multiplayer', location.href);
          else if (native) {
            const attempt = {};
            request = attempt;
            const url = await nativeEndpoint();
            if (request !== attempt) return;
            endpoint = url;
          } else if (location.protocol === 'file:') throw Error('offline');
          else throw Error('lan-address');
          endpoint.protocol = 'ws:';
        }
        request = { type, version:VERSION, name, room:room.toUpperCase(), skin:skin(), contacts:true };
        if (type === 'create') Object.assign(request,{bots:ui.addBots.checked,world:ui.map.value,lobby:true});
        connect();
      } catch (error) {
        pending = false;
        status(messages[error.message] ? error.message : 'bad-address');
        updateUI();
      }
    }

    if (native) {
      window.runHotDogNetwork = state => {
        if (state.status !== 'starting' && nativeWaiter) {
          const waiter = nativeWaiter;
          nativeWaiter = undefined;
          waiter(state);
        }
      };
      window.runHotDogCopied = copied => {
        if (copied) status('copied');
        else selectInvite();
      };
    }

    function selectInvite() {
      ui.invite.focus();
      ui.invite.select();
      status('copy-manual');
    }

    async function copy() {
      const link = ui.invite.value;
      if (!link) return;
      if (native) {
        native.postMessage({type:'copy', text:link});
        return;
      }
      try {
        await navigator.clipboard.writeText(link);
        status('copied');
      } catch {
        ui.invite.focus();
        ui.invite.select();
        if (document.execCommand('copy')) status('copied');
        else selectInvite();
      }
    }

    $('multi-open').onclick = () => show();
    ui.roomBar.querySelector('button').onclick = () => show(lastStatus === 'reconnecting' ? lastStatus : '');
    ui.back.onclick = hide;
    ui.leave.onclick = () => leave();
    ui.solo.onclick = () => {
      leave('',false);
      hide();
      solo();
    };
    ui.startGame.onclick = () => {
      if (waiting() && session.host === session.id) transmit({type:'start'});
    };
    ui.form.onsubmit = event => {
      event.preventDefault();
      begin('join');
    };
    ui.create.onclick = () => begin('create');
    ui.gameMode.onchange = populateMaps;
    ui.skin.onclick = () => {
      opened = false;
      updateUI();
      editSkin(() => { show(); ui.skin.focus({preventScroll:true}); });
    };
    ui.mode.onchange = () => { status(); updateUI(); };
    ui.findLobbies.onclick = () => {
      if (!native && ui.lan.value.trim()) {
        try {
          const address = lanURL(ui.lan.value.trim());
          if (address.origin !== location.origin) {
            address.search = '?lan=1&discover=1';
            openElsewhere(address);
            return;
          }
        } catch {
          status('bad-address');
          return;
        }
      }
      displayedLobbies = undefined;
      ui.lobbies.replaceChildren();
      ui.lobbyStatus.textContent = tr('Ищем лобби…', 'Searching for lobbies…');
      ui.lanDialog.showModal();
      search = {};
      findLobbies(search);
    };
    ui.closeLobbies.onclick = () => ui.lanDialog.close();
    ui.lanDialog.onclose = () => {
      search = undefined;
      clearTimeout(searchTimer);
      probe?.close();
      probe = undefined;
    };
    ui.inviteHost.oninput = updateInvite;
    ui.copy.onclick = copy;
    ui.share.onclick = async () => {
      try { await navigator.share({url:ui.invite.value}); } catch (error) { if (error.name !== 'AbortError') await copy(); }
    };
    let savedServer;
    try {
      ui.name.value = localStorage.getItem('hotdog-multiplayer-name') ?? '';
      savedServer = localStorage.getItem('hotdog-online-server');
    } catch {}
    const query = new URLSearchParams(location.search);
    const fromInvite = query.get('room');
    if (ROOM_ID.test(fromInvite ?? '')) ui.joinInput.value = fromInvite.toUpperCase();
    ui.online.value = query.get('server') || savedServer ||
      document.querySelector('meta[name="hotdog-online-server"]')?.content || '';
    if (query.has('server') || location.protocol === 'https:' && !query.has('lan')) ui.mode.value = 'online';
    if (!native && location.protocol === 'file:') ui.lan.value = '127.0.0.1:3000';
    if (fromInvite || query.has('lan') || query.has('server')) show();
    else updateUI();
    if (opened && query.has('discover') && ui.mode.value === 'lan') ui.findLobbies.click();

    return {
      get active() { return Boolean(session); },
      get id() { return session?.id; },
      get hostsBots() { return hostsBots(); },
      get opened() { return opened; },
      get connected() { return Boolean(session && !retryAt); },
      get time() { return gameTime(); },
      get roomTime() { return roomClock(); },
      get startDelay() { return startDelay(); },
      get lobby() { return session?.lobby; },
      get push() { return pendingPush; },
      get size() { return players.length; },
      get canRematch() { return Boolean(standings?.done && session?.host === session?.id && !retryAt); },
      renderTime() {
        const delay = Math.min(.36, .14 + snapshotJitter * 1.5 + (Number.isFinite(bestRtt) ? bestRtt * .25 : 0));
        lastRenderTime = Math.max(lastRenderTime, gameTime() - delay);
        return lastRenderTime;
      },
      rematch() {
        if (this.canRematch) transmit({type:'rematch'});
      },
      show() { show(lastStatus === 'reconnecting' ? lastStatus : ''); },
      hide,
      confirmPush(id) {
        if (pendingPush?.id !== id) return;
        pendingPush = undefined;
        pushAck = id;
        previousPose = '';
      },
      frame(deck) {
        if (!session || retryAt || !socket) return;
        const stamp = clock();
        if (stamp - lastHeard > 7) {
          const lost = socket;
          socket = undefined;
          lost.close();
          recover();
          return;
        }
        if (stamp - lastPing >= 2 && transmit({type:'ping', sent:stamp})) lastPing = stamp;
        if (!gameStarted || standings?.done) return;
        sendBots(stamp);
        if (standings?.results.some(entry=>entry.id===session.id)) return;
        return sendPose(stamp, deck);
      }
    };
  };
})();
