(() => {
  'use strict';

  const PEERJS_CDNS = [
    'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
    'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js'
  ];

  const PEER_PREFIX = 'mafia-noir-room-';
  const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const MAX_PLAYERS = 16;
  const MIN_PLAYERS = 4;
  const MAX_CHAT_HISTORY = 150;

  const BOT_NAMES = [
    'Виктор', 'Алина', 'Марк', 'Елена', 'Артур', 'Вероника',
    'Роман', 'София', 'Дмитрий', 'Кира', 'Лев', 'Диана',
    'Глеб', 'Мила', 'Олег', 'Ника'
  ];

  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' }
  ];

  let peerLoadPromise = null;

  function loadPeerJS() {
    if (window.Peer) return Promise.resolve(window.Peer);
    if (peerLoadPromise) return peerLoadPromise;

    peerLoadPromise = new Promise((resolve, reject) => {
      let idx = 0;
      const tryNext = () => {
        if (idx >= PEERJS_CDNS.length) {
          peerLoadPromise = null;
          reject(new Error('PeerJS CDN unavailable'));
          return;
        }
        const script = document.createElement('script');
        script.src = PEERJS_CDNS[idx++];
        script.async = true;
        script.onload = () => {
          if (window.Peer) resolve(window.Peer);
          else tryNext();
        };
        script.onerror = () => {
          script.remove();
          tryNext();
        };
        document.head.appendChild(script);
      };
      tryNext();
    });

    return peerLoadPromise;
  }

  function randomHex(bytes = 8) {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function randomInt(min, max) {
    const range = max - min;
    if (range <= 0) return min;
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return min + (arr[0] % range);
  }

  function generateCode() {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ROOM_ALPHABET[randomInt(0, ROOM_ALPHABET.length)];
    }
    return code;
  }

  function sanitizeText(str, maxLen = 200) {
    if (typeof str !== 'string') return '';
    return str.replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }

  function shuffle(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = randomInt(0, i + 1);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function isMafiaRole(role) {
    return role === 'mafia' || role === 'don';
  }

  function getDefaultMafiaCount(count) {
    if (count <= 5) return 1;
    if (count <= 8) return 2;
    if (count <= 11) return 3;
    return 4;
  }

  function normalizeSettings(raw, playerCount) {
    const maxMafia = Math.max(1, Math.floor((Math.max(playerCount, MIN_PLAYERS) - 1) / 2));
    const rawMafia = raw && Number.isFinite(Number(raw.mafiaCount)) ? Math.round(Number(raw.mafiaCount)) : 0;
    const mafiaCount = rawMafia > 0 ? Math.min(maxMafia, Math.max(1, rawMafia)) : 0;

    const clamp = (v, fallback, min, max) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(max, Math.max(min, Math.round(n)));
    };

    return {
      mafiaCount,
      useDoctor: raw && typeof raw.useDoctor === 'boolean' ? raw.useDoctor : true,
      useSheriff: raw && typeof raw.useSheriff === 'boolean' ? raw.useSheriff : true,
      useDon: raw && typeof raw.useDon === 'boolean' ? raw.useDon : true,
      revealRolesOnDeath: raw && typeof raw.revealRolesOnDeath === 'boolean' ? raw.revealRolesOnDeath : true,
      nightTime: clamp(raw?.nightTime, 30, 15, 120),
      dayTime: clamp(raw?.dayTime, 60, 20, 240),
      voteTime: clamp(raw?.voteTime, 30, 15, 120)
    };
  }

  function roleLabel(role) {
    switch (role) {
      case 'don': return 'Дон мафии';
      case 'mafia': return 'Мафия';
      case 'doctor': return 'Доктор';
      case 'sheriff': return 'Шериф';
      case 'citizen': return 'Мирный житель';
      default: return '';
    }
  }

  // ==================== AUTHORITATIVE HOST ENGINE ====================
  function createHostRoom(code, hostName) {
    const host = {
      id: randomHex(6),
      token: randomHex(12),
      name: hostName,
      isBot: false,
      isHost: true,
      connected: true,
      alive: true,
      role: null,
      deathReason: null,
      left: false
    };

    const room = {
      code,
      phase: 'lobby',
      round: 0,
      phaseEndsAt: null,
      phaseTimer: null,
      resolveTimer: null,
      botTimers: [],
      settings: normalizeSettings({}, MIN_PLAYERS),
      players: [host],
      messages: [],
      privateLogs: new Map(),
      nightActions: null,
      lastDoctorTarget: null,
      morningSummary: null,
      votes: new Map(),
      skipToVoteRequests: new Set(),
      lastVoteSummary: null,
      winner: null,
      winReason: null,
      winReasonKey: null,
      conns: new Map(), // playerId -> DataConnection
      onHostState: null
    };

    addSystemMessage(room, `Комната ${code} создана.`, 'room_created', { code });
    return { room, host };
  }

  function clearTimers(room) {
    if (room.phaseTimer) { clearTimeout(room.phaseTimer); room.phaseTimer = null; }
    if (room.resolveTimer) { clearTimeout(room.resolveTimer); room.resolveTimer = null; }
    while (room.botTimers.length > 0) clearTimeout(room.botTimers.pop());
  }

  function pushMessage(room, msg) {
    room.messages.push(msg);
    if (room.messages.length > MAX_CHAT_HISTORY) {
      room.messages.splice(0, room.messages.length - MAX_CHAT_HISTORY);
    }
  }

  function addSystemMessage(room, text, key = null, params = null) {
    pushMessage(room, {
      id: randomHex(4),
      channel: 'system',
      authorId: null,
      authorName: 'Ведущий',
      text,
      key,
      params,
      ts: Date.now()
    });
  }

  function addChatMessage(room, channel, player, text) {
    pushMessage(room, {
      id: randomHex(4),
      channel,
      authorId: player.id,
      authorName: player.name,
      text,
      ts: Date.now()
    });
  }

  function addPrivateLog(room, playerId, text, kind = 'info', key = null, params = null) {
    if (!room.privateLogs.has(playerId)) room.privateLogs.set(playerId, []);
    const list = room.privateLogs.get(playerId);
    list.push({ id: randomHex(4), text, kind, key, params, ts: Date.now() });
    if (list.length > 40) list.shift();
  }

  function getAlive(room) { return room.players.filter((p) => p.alive); }
  function getAliveMafia(room) { return room.players.filter((p) => p.alive && isMafiaRole(p.role)); }
  function getAlivePeace(room) { return room.players.filter((p) => p.alive && !isMafiaRole(p.role)); }
  function findById(room, id) { return room.players.find((p) => p.id === id) || null; }
  function findByToken(room, token) { return token ? (room.players.find((p) => p.token === token) || null) : null; }

  function getEffectiveMafiaCount(room) {
    const count = room.players.length;
    const maxMafia = Math.max(1, Math.floor((Math.max(count, MIN_PLAYERS) - 1) / 2));
    if (room.settings.mafiaCount > 0) return Math.min(maxMafia, Math.max(1, room.settings.mafiaCount));
    return getDefaultMafiaCount(count);
  }

  function countNightDone(room) {
    if (!room.nightActions) return { done: 0, total: 0 };
    let total = 0;
    let done = 0;
    for (const p of getAlive(room)) {
      if (isMafiaRole(p.role)) {
        total++;
        if (room.nightActions.mafiaVotes.has(p.id)) done++;
        if (p.role === 'don') {
          total++;
          if (room.nightActions.donCheckTarget) done++;
        }
      } else if (p.role === 'doctor') {
        total++;
        if (room.nightActions.doctorTarget) done++;
      } else if (p.role === 'sheriff') {
        total++;
        if (room.nightActions.sheriffTarget) done++;
      }
    }
    return { done, total };
  }

  function serializeFor(room, viewer) {
    const revealAll = room.phase === 'game_over';
    const viewerIsMafia = isMafiaRole(viewer.role);

    const players = room.players.map((p) => {
      const canSeeRole =
        revealAll ||
        p.id === viewer.id ||
        (viewerIsMafia && isMafiaRole(p.role)) ||
        (!p.alive && room.settings.revealRolesOnDeath && room.phase !== 'lobby');

      return {
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        isHost: p.isHost,
        connected: p.isBot ? true : p.connected,
        alive: p.alive,
        deathReason: p.deathReason,
        role: canSeeRole ? p.role : null,
        roleLabel: canSeeRole && p.role ? roleLabel(p.role) : null,
        isMafiaAlly: !revealAll && viewerIsMafia && isMafiaRole(p.role) && p.id !== viewer.id
      };
    });

    const visibleMessages = room.messages.filter((m) => {
      if (revealAll) return true;
      if (m.channel === 'all' || m.channel === 'system') return true;
      if (m.channel === 'mafia') return viewerIsMafia;
      if (m.channel === 'dead') return !viewer.alive;
      return false;
    });

    let nightState = null;
    if (room.phase === 'night' && room.nightActions) {
      const mafiaVotes = {};
      if (viewer.alive && viewerIsMafia) {
        for (const [vid, tid] of room.nightActions.mafiaVotes.entries()) mafiaVotes[vid] = tid;
      }
      nightState = {
        myMafiaVote: viewer.alive && viewerIsMafia ? room.nightActions.mafiaVotes.get(viewer.id) || null : null,
        mafiaVotes,
        donCheckTarget: viewer.alive && viewer.role === 'don' ? room.nightActions.donCheckTarget : null,
        doctorTarget: viewer.alive && viewer.role === 'doctor' ? room.nightActions.doctorTarget : null,
        lastDoctorTarget: viewer.role === 'doctor' ? room.lastDoctorTarget : null,
        sheriffTarget: viewer.alive && viewer.role === 'sheriff' ? room.nightActions.sheriffTarget : null,
        progress: countNightDone(room)
      };
    }

    const votesObj = {};
    const voteCounts = {};
    if (room.phase === 'voting') {
      for (const [vid, tid] of room.votes.entries()) {
        votesObj[vid] = tid;
        voteCounts[tid] = (voteCounts[tid] || 0) + 1;
      }
    }

    return {
      code: room.code,
      mode: 'p2p',
      phase: room.phase,
      round: room.round,
      phaseEndsAt: room.phaseEndsAt,
      serverTime: Date.now(),
      settings: {
        ...room.settings,
        effectiveMafiaCount: getEffectiveMafiaCount(room)
      },
      me: {
        id: viewer.id,
        name: viewer.name,
        isHost: viewer.isHost,
        alive: viewer.alive,
        role: viewer.role,
        roleLabel: viewer.role ? roleLabel(viewer.role) : null,
        isMafia: viewerIsMafia
      },
      players,
      messages: visibleMessages,
      privateLogs: room.privateLogs.get(viewer.id) || [],
      nightState,
      morningSummary: room.morningSummary,
      voting: room.phase === 'voting'
        ? {
            votes: votesObj,
            counts: voteCounts,
            myVote: room.votes.get(viewer.id) || null,
            totalVoters: getAlive(room).length,
            votedCount: room.votes.size
          }
        : null,
      skipToVote: {
        count: room.skipToVoteRequests.size,
        needed: Math.floor(getAlive(room).length / 2) + 1,
        requested: room.skipToVoteRequests.has(viewer.id)
      },
      lastVoteSummary: room.lastVoteSummary,
      winner: room.winner,
      winReason: room.winReason,
      winReasonKey: room.winReasonKey
    };
  }

  function broadcast(room) {
    for (const p of room.players) {
      if (p.isBot || p.left) continue;
      if (p.isHost) {
        if (room.onHostState) room.onHostState(serializeFor(room, p));
      } else {
        const conn = room.conns.get(p.id);
        if (conn && conn.open) {
          try {
            conn.send({ type: 'state', state: serializeFor(room, p) });
          } catch {}
        }
      }
    }
  }

  function schedulePhase(room, sec, fn) {
    if (room.phaseTimer) clearTimeout(room.phaseTimer);
    room.phaseEndsAt = Date.now() + sec * 1000;
    room.phaseTimer = setTimeout(() => {
      room.phaseTimer = null;
      fn();
    }, sec * 1000);
  }

  function finishGame(room, winner, reason, reasonKey) {
    clearTimers(room);
    room.phase = 'game_over';
    room.phaseEndsAt = null;
    room.winner = winner;
    room.winReason = reason;
    room.winReasonKey = reasonKey;
    addSystemMessage(
      room,
      winner === 'peace' ? `ПОБЕДА МИРНЫХ! ${reason}` : `ПОБЕДА МАФИИ! ${reason}`,
      winner === 'peace' ? 'win_peace_msg' : 'win_mafia_msg'
    );
    broadcast(room);
  }

  function checkWin(room) {
    const maf = getAliveMafia(room).length;
    const pea = getAlivePeace(room).length;
    if (maf === 0) {
      finishGame(room, 'peace', 'Вся мафия разоблачена и обезврежена. Город спасён!', 'win_peace');
      return true;
    }
    if (maf >= pea) {
      finishGame(room, 'mafia', 'Мафия захватила контроль над городом.', 'win_mafia');
      return true;
    }
    return false;
  }

  function assignRoles(room) {
    const count = room.players.length;
    const mafiaCount = getEffectiveMafiaCount(room);
    const deck = [];
    if (room.settings.useDon && mafiaCount >= 2) {
      deck.push('don');
      for (let i = 1; i < mafiaCount; i++) deck.push('mafia');
    } else {
      for (let i = 0; i < mafiaCount; i++) deck.push('mafia');
    }
    if (room.settings.useDoctor && deck.length < count) deck.push('doctor');
    if (room.settings.useSheriff && deck.length < count) deck.push('sheriff');
    while (deck.length < count) deck.push('citizen');

    const shuffled = shuffle(deck);
    room.players.forEach((p, idx) => {
      p.role = shuffled[idx];
      p.alive = true;
      p.deathReason = null;
    });
  }

  function startGame(room) {
    if (room.players.length < MIN_PLAYERS) return { error: `Min ${MIN_PLAYERS} players required.` };
    clearTimers(room);
    room.round = 0;
    room.winner = null;
    room.winReason = null;
    room.winReasonKey = null;
    room.lastDoctorTarget = null;
    room.morningSummary = null;
    room.lastVoteSummary = null;
    room.votes.clear();
    room.skipToVoteRequests.clear();
    room.privateLogs.clear();
    room.messages = [];

    assignRoles(room);

    const mafiaTeam = room.players.filter((p) => isMafiaRole(p.role));
    if (mafiaTeam.length > 1) {
      const teamPayload = mafiaTeam.map((m) => ({ name: m.name, role: m.role }));
      const names = mafiaTeam.map((m) => `${m.name} (${roleLabel(m.role)})`).join(', ');
      for (const m of mafiaTeam) {
        addPrivateLog(room, m.id, `Ваш синдикат: ${names}`, 'mafia', 'log_mafia_team', { team: teamPayload });
      }
    } else if (mafiaTeam.length === 1) {
      addPrivateLog(room, mafiaTeam[0].id, 'Вы действуете в одиночку.', 'mafia', 'log_mafia_solo');
    }

    for (const p of room.players) {
      if (p.role === 'doctor') addPrivateLog(room, p.id, 'Вы Доктор.', 'info', 'log_doctor_intro');
      else if (p.role === 'sheriff') addPrivateLog(room, p.id, 'Вы Шериф.', 'info', 'log_sheriff_intro');
      else if (p.role === 'don') addPrivateLog(room, p.id, 'Вы Дон мафии.', 'mafia', 'log_don_intro');
    }

    room.phase = 'role_reveal';
    addSystemMessage(room, 'Роли розданы!', 'roles_dealt');
    schedulePhase(room, 8, () => beginNight(room));
    broadcast(room);
    return { ok: true };
  }

  function beginNight(room) {
    if (room.phase === 'game_over' || room.phase === 'lobby') return;
    clearTimers(room);
    room.round += 1;
    room.phase = 'night';
    room.morningSummary = null;
    room.votes.clear();
    room.skipToVoteRequests.clear();
    room.nightActions = {
      mafiaVotes: new Map(),
      donCheckTarget: null,
      doctorTarget: null,
      sheriffTarget: null
    };
    addSystemMessage(room, `Ночь ${room.round}.`, 'night_start', { round: room.round });
    schedulePhase(room, room.settings.nightTime, () => resolveNight(room));
    scheduleBotNight(room);
    broadcast(room);
  }

  function scheduleBotNight(room) {
    const bots = getAlive(room).filter((p) => p.isBot);
    for (const bot of bots) {
      const t = setTimeout(() => {
        if (room.phase !== 'night' || !bot.alive || !room.nightActions) return;
        const alive = getAlive(room);
        if (isMafiaRole(bot.role)) {
          const targets = alive.filter((p) => !isMafiaRole(p.role));
          if (targets.length && !room.nightActions.mafiaVotes.has(bot.id)) {
            room.nightActions.mafiaVotes.set(bot.id, targets[randomInt(0, targets.length)].id);
          }
          if (bot.role === 'don' && targets.length && !room.nightActions.donCheckTarget) {
            room.nightActions.donCheckTarget = targets[randomInt(0, targets.length)].id;
          }
        } else if (bot.role === 'doctor') {
          const targets = alive.filter((p) => p.id !== room.lastDoctorTarget);
          if (targets.length && !room.nightActions.doctorTarget) {
            room.nightActions.doctorTarget = targets[randomInt(0, targets.length)].id;
          }
        } else if (bot.role === 'sheriff') {
          const targets = alive.filter((p) => p.id !== bot.id);
          if (targets.length && !room.nightActions.sheriffTarget) {
            room.nightActions.sheriffTarget = targets[randomInt(0, targets.length)].id;
          }
        }
        broadcast(room);
        maybeFinishNight(room);
      }, 1300 + randomInt(0, 2400));
      room.botTimers.push(t);
    }
  }

  function maybeFinishNight(room) {
    const { done, total } = countNightDone(room);
    if (total > 0 && done >= total && !room.resolveTimer) {
      room.resolveTimer = setTimeout(() => {
        room.resolveTimer = null;
        resolveNight(room);
      }, 900);
    }
  }

  function resolveNight(room) {
    if (room.phase !== 'night' || !room.nightActions) return;
    clearTimers(room);

    const tally = new Map();
    for (const tid of room.nightActions.mafiaVotes.values()) {
      tally.set(tid, (tally.get(tid) || 0) + 1);
    }
    let top = [];
    let maxV = 0;
    for (const [tid, c] of tally.entries()) {
      if (c > maxV) { maxV = c; top = [tid]; }
      else if (c === maxV) top.push(tid);
    }
    let targetId = top.length === 1 ? top[0] : null;
    if (!targetId && top.length > 1) {
      const don = room.players.find((p) => p.alive && p.role === 'don');
      if (don && room.nightActions.mafiaVotes.has(don.id) && top.includes(room.nightActions.mafiaVotes.get(don.id))) {
        targetId = room.nightActions.mafiaVotes.get(don.id);
      } else {
        targetId = top[randomInt(0, top.length)];
      }
    }

    const docTarget = room.nightActions.doctorTarget || null;
    room.lastDoctorTarget = docTarget;

    const sheriff = room.players.find((p) => p.alive && p.role === 'sheriff');
    if (sheriff && room.nightActions.sheriffTarget) {
      const insp = findById(room, room.nightActions.sheriffTarget);
      if (insp) {
        const guilty = isMafiaRole(insp.role);
        addPrivateLog(
          room,
          sheriff.id,
          guilty ? `${insp.name} — MAFIA!` : `${insp.name} — peaceful.`,
          guilty ? 'alert' : 'safe',
          guilty ? 'log_sheriff_mafia' : 'log_sheriff_peace',
          { round: room.round, name: insp.name }
        );
      }
    }

    const don = room.players.find((p) => p.alive && p.role === 'don');
    if (don && room.nightActions.donCheckTarget) {
      const chk = findById(room, room.nightActions.donCheckTarget);
      if (chk) {
        const isSher = chk.role === 'sheriff';
        addPrivateLog(
          room,
          don.id,
          isSher ? `${chk.name} — SHERIFF!` : `${chk.name} — not Sheriff.`,
          isSher ? 'alert' : 'info',
          isSher ? 'log_don_found' : 'log_don_miss',
          { round: room.round, name: chk.name }
        );
      }
    }

    let killed = null;
    let saved = false;
    if (targetId) {
      const victim = findById(room, targetId);
      if (victim && victim.alive) {
        if (docTarget === victim.id) saved = true;
        else {
          victim.alive = false;
          victim.deathReason = 'night';
          killed = victim;
        }
      }
    }

    room.nightActions = null;
    room.morningSummary = {
      round: room.round,
      killed: killed
        ? {
            id: killed.id,
            name: killed.name,
            role: room.settings.revealRolesOnDeath ? killed.role : null,
            roleLabel: room.settings.revealRolesOnDeath ? roleLabel(killed.role) : null
          }
        : null,
      saved
    };

    if (killed) {
      addSystemMessage(room, `Утро ${room.round}. Убит ${killed.name}.`, 'morning_killed', {
        round: room.round,
        name: killed.name,
        role: room.settings.revealRolesOnDeath ? killed.role : null
      });
    } else if (saved) {
      addSystemMessage(room, `Утро ${room.round}. Доктор спас жертву!`, 'morning_saved', { round: room.round });
    } else {
      addSystemMessage(room, `Утро ${room.round}. Никто не погиб.`, 'morning_calm', { round: room.round });
    }

    room.phase = 'morning';
    if (checkWin(room)) return;
    schedulePhase(room, 6, () => beginDay(room));
    broadcast(room);
  }

  function beginDay(room) {
    if (room.phase === 'game_over' || room.phase === 'lobby') return;
    clearTimers(room);
    room.phase = 'day';
    room.skipToVoteRequests.clear();
    addSystemMessage(room, `День ${room.round}.`, 'day_start', { round: room.round });
    schedulePhase(room, room.settings.dayTime, () => beginVoting(room));
    broadcast(room);
  }

  function beginVoting(room) {
    if (room.phase === 'game_over' || room.phase === 'lobby') return;
    clearTimers(room);
    room.phase = 'voting';
    room.votes.clear();
    room.skipToVoteRequests.clear();
    addSystemMessage(room, 'Голосование!', 'voting_start');
    schedulePhase(room, room.settings.voteTime, () => resolveVoting(room));
    scheduleBotVotes(room);
    broadcast(room);
  }

  function scheduleBotVotes(room) {
    const bots = getAlive(room).filter((p) => p.isBot);
    for (const bot of bots) {
      const t = setTimeout(() => {
        if (room.phase !== 'voting' || !bot.alive || room.votes.has(bot.id)) return;
        const others = getAlive(room).filter((p) => p.id !== bot.id);
        if (isMafiaRole(bot.role)) {
          const nonMaf = others.filter((p) => !isMafiaRole(p.role));
          const pool = nonMaf.length ? nonMaf : others;
          room.votes.set(bot.id, pool.length ? pool[randomInt(0, pool.length)].id : 'skip');
        } else {
          room.votes.set(bot.id, (randomInt(0, 5) === 0 || !others.length) ? 'skip' : others[randomInt(0, others.length)].id);
        }
        broadcast(room);
        maybeFinishVoting(room);
      }, 1400 + randomInt(0, 2800));
      room.botTimers.push(t);
    }
  }

  function maybeFinishVoting(room) {
    if (room.phase !== 'voting') return;
    if (room.votes.size >= getAlive(room).length && !room.resolveTimer) {
      room.resolveTimer = setTimeout(() => {
        room.resolveTimer = null;
        resolveVoting(room);
      }, 900);
    }
  }

  function resolveVoting(room) {
    if (room.phase !== 'voting') return;
    clearTimers(room);

    const tally = new Map();
    for (const tid of room.votes.values()) tally.set(tid, (tally.get(tid) || 0) + 1);
    let top = [];
    let maxV = 0;
    for (const [tid, c] of tally.entries()) {
      if (c > maxV) { maxV = c; top = [tid]; }
      else if (c === maxV) top.push(tid);
    }

    let eliminated = null;
    let key = 'vote_none';
    let params = null;
    let text = 'Никто не проголосовал.';

    if (top.length === 1 && top[0] !== 'skip') {
      const victim = findById(room, top[0]);
      if (victim && victim.alive) {
        victim.alive = false;
        victim.deathReason = 'vote';
        eliminated = {
          id: victim.id,
          name: victim.name,
          role: room.settings.revealRolesOnDeath ? victim.role : null,
          roleLabel: room.settings.revealRolesOnDeath ? roleLabel(victim.role) : null,
          votes: maxV
        };
        key = 'vote_killed';
        params = { name: victim.name, role: room.settings.revealRolesOnDeath ? victim.role : null, votes: maxV };
        text = `Казнён ${victim.name}.`;
      }
    } else if (top.length === 1 && top[0] === 'skip') {
      key = 'vote_skip';
      params = { votes: maxV };
      text = `Пропуск (${maxV}).`;
    } else if (top.length > 1) {
      key = 'vote_tie';
      text = 'Ничья.';
    }

    room.lastVoteSummary = { round: room.round, eliminated, text, key, params };
    addSystemMessage(room, text, key, params);
    if (checkWin(room)) return;

    room.phase = 'morning';
    room.morningSummary = { round: room.round, fromVote: true, killed: eliminated, saved: false, text, key, params };
    schedulePhase(room, 5, () => beginNight(room));
    broadcast(room);
  }

  function resetToLobby(room) {
    clearTimers(room);
    room.phase = 'lobby';
    room.round = 0;
    room.phaseEndsAt = null;
    room.nightActions = null;
    room.lastDoctorTarget = null;
    room.morningSummary = null;
    room.lastVoteSummary = null;
    room.votes.clear();
    room.skipToVoteRequests.clear();
    room.privateLogs.clear();
    room.winner = null;
    room.winReason = null;
    room.winReasonKey = null;
    for (const p of room.players) {
      p.alive = true;
      p.role = null;
      p.deathReason = null;
    }
    addSystemMessage(room, 'Новая партия открыта!', 'restart_lobby');
    broadcast(room);
  }

  function processAction(room, player, payload) {
    const type = payload.type;

    if (type === 'settings') {
      if (!player.isHost || room.phase !== 'lobby') return;
      room.settings = normalizeSettings(payload.settings, room.players.length);
      broadcast(room);
      return;
    }

    if (type === 'add_bot') {
      if (!player.isHost || room.phase !== 'lobby' || room.players.length >= MAX_PLAYERS) return;
      const used = new Set(room.players.map((p) => p.name.toLowerCase()));
      let botName = BOT_NAMES.find((n) => !used.has(n.toLowerCase())) || `Bot ${room.players.length + 1}`;
      if (used.has(botName.toLowerCase())) botName = `Bot ${randomHex(2).toUpperCase()}`;
      room.players.push({
        id: randomHex(6),
        token: `bot-${randomHex(8)}`,
        name: botName,
        isBot: true,
        isHost: false,
        connected: true,
        alive: true,
        role: null,
        deathReason: null,
        left: false
      });
      addSystemMessage(room, `Добавлен бот ${botName}.`, 'bot_added', { name: botName });
      broadcast(room);
      return;
    }

    if (type === 'kick') {
      if (!player.isHost || room.phase !== 'lobby') return;
      const idx = room.players.findIndex((p) => p.id === payload.targetId && p.id !== player.id);
      if (idx === -1) return;
      const [removed] = room.players.splice(idx, 1);
      const conn = room.conns.get(removed.id);
      if (conn && conn.open) {
        try { conn.send({ type: 'kicked' }); conn.close(); } catch {}
      }
      room.conns.delete(removed.id);
      addSystemMessage(room, `${removed.name} исключён.`, 'player_kicked', { name: removed.name });
      broadcast(room);
      return;
    }

    if (type === 'leave') {
      const idx = room.players.findIndex((p) => p.id === player.id);
      if (idx !== -1) {
        if (room.phase === 'lobby') {
          room.players.splice(idx, 1);
          addSystemMessage(room, `${player.name} вышел.`, 'player_left', { name: player.name });
        } else {
          player.connected = false;
          player.left = true;
          if (player.alive) {
            player.alive = false;
            player.deathReason = 'left';
            addSystemMessage(room, `${player.name} покинул игру.`, 'player_left_game', { name: player.name });
          }
        }
      }
      room.conns.delete(player.id);
      if (room.phase !== 'lobby' && room.phase !== 'game_over') checkWin(room);
      broadcast(room);
      return;
    }

    if (type === 'start') {
      if (!player.isHost || room.phase !== 'lobby') return;
      startGame(room);
      return;
    }

    if (type === 'skip_phase') {
      if (!player.isHost) return;
      if (room.phase === 'role_reveal') beginNight(room);
      else if (room.phase === 'morning') {
        if (room.morningSummary?.fromVote) beginNight(room);
        else beginDay(room);
      } else if (room.phase === 'day') beginVoting(room);
      return;
    }

    if (type === 'request_vote') {
      if (room.phase !== 'day' || !player.alive) return;
      if (room.skipToVoteRequests.has(player.id)) room.skipToVoteRequests.delete(player.id);
      else room.skipToVoteRequests.add(player.id);
      const needed = Math.floor(getAlive(room).length / 2) + 1;
      if (room.skipToVoteRequests.size >= needed) beginVoting(room);
      else broadcast(room);
      return;
    }

    if (type === 'night_action') {
      if (room.phase !== 'night' || !room.nightActions || !player.alive) return;
      const target = findById(room, payload.targetId);
      if (!target || !target.alive) return;
      const act = payload.action;
      if (act === 'mafia_kill' && isMafiaRole(player.role) && !isMafiaRole(target.role)) {
        room.nightActions.mafiaVotes.set(player.id, target.id);
      } else if (act === 'don_check' && player.role === 'don' && target.id !== player.id && !room.nightActions.donCheckTarget) {
        room.nightActions.donCheckTarget = target.id;
      } else if (act === 'doctor_heal' && player.role === 'doctor' && room.lastDoctorTarget !== target.id) {
        room.nightActions.doctorTarget = target.id;
      } else if (act === 'sheriff_check' && player.role === 'sheriff' && target.id !== player.id && !room.nightActions.sheriffTarget) {
        room.nightActions.sheriffTarget = target.id;
      } else {
        return;
      }
      broadcast(room);
      maybeFinishNight(room);
      return;
    }

    if (type === 'vote') {
      if (room.phase !== 'voting' || !player.alive) return;
      if (payload.targetId === 'skip') {
        room.votes.set(player.id, 'skip');
      } else {
        const target = findById(room, payload.targetId);
        if (!target || !target.alive || target.id === player.id) return;
        room.votes.set(player.id, target.id);
      }
      broadcast(room);
      maybeFinishVoting(room);
      return;
    }

    if (type === 'chat') {
      const text = sanitizeText(payload.text, 300);
      if (!text) return;
      let channel = payload.channel || 'all';
      if (channel === 'mafia') {
        if (!isMafiaRole(player.role)) return;
        if (!player.alive && room.phase !== 'game_over') channel = 'dead';
      } else if (!player.alive && room.phase !== 'lobby' && room.phase !== 'game_over') {
        channel = 'dead';
      } else {
        if (room.phase === 'night') return;
        channel = 'all';
      }
      addChatMessage(room, channel, player, text);
      broadcast(room);
      return;
    }

    if (type === 'restart') {
      if (!player.isHost) return;
      resetToLobby(room);
    }
  }

  // ==================== PUBLIC P2P ADAPTER ====================
  let activePeer = null;
  let activeHostRoom = null;
  let activeGuestConn = null;
  let activeHostPlayer = null;
  let guestToken = null;

  function destroy() {
    if (activeHostRoom) {
      clearTimers(activeHostRoom);
      for (const conn of activeHostRoom.conns.values()) {
        try { conn.send({ type: 'host_closed' }); conn.close(); } catch {}
      }
      activeHostRoom = null;
    }
    if (activeGuestConn) {
      try { activeGuestConn.close(); } catch {}
      activeGuestConn = null;
    }
    if (activePeer) {
      try { activePeer.destroy(); } catch {}
      activePeer = null;
    }
    activeHostPlayer = null;
    guestToken = null;
  }

  async function createRoom(name, callbacks) {
    destroy();
    const Peer = await loadPeerJS();

    return new Promise((resolve, reject) => {
      let tries = 0;

      const tryCreate = () => {
        if (tries >= 5) {
          reject(new Error('Could not allocate room code. Please try again.'));
          return;
        }
        tries++;
        const code = generateCode();
        const peer = new Peer(PEER_PREFIX + code, {
          debug: 0,
          config: { iceServers: ICE_SERVERS }
        });

        let settled = false;

        peer.on('open', () => {
          settled = true;
          activePeer = peer;
          const { room, host } = createHostRoom(code, sanitizeText(name, 20));
          activeHostRoom = room;
          activeHostPlayer = host;
          room.onHostState = callbacks.onState;

          peer.on('connection', (conn) => {
            let boundPlayerId = null;

            conn.on('data', (msg) => {
              if (!msg || typeof msg !== 'object') return;

              if (msg.type === 'join') {
                if (msg.token) {
                  const existing = findByToken(room, msg.token);
                  if (existing && !existing.isBot) {
                    existing.connected = true;
                    existing.left = false;
                    boundPlayerId = existing.id;
                    room.conns.set(existing.id, conn);
                    conn.send({
                      type: 'joined',
                      code: room.code,
                      token: existing.token,
                      playerId: existing.id,
                      state: serializeFor(room, existing)
                    });
                    broadcast(room);
                    return;
                  }
                }

                if (room.phase !== 'lobby') {
                  conn.send({ type: 'join_error', error: 'Game already started.' });
                  return;
                }
                if (room.players.length >= MAX_PLAYERS) {
                  conn.send({ type: 'join_error', error: 'Room is full.' });
                  return;
                }
                const rawName = sanitizeText(msg.name, 20);
                if (!rawName) {
                  conn.send({ type: 'join_error', error: 'Name required.' });
                  return;
                }
                let finalName = rawName;
                let suffix = 2;
                while (room.players.some((p) => p.name.toLowerCase() === finalName.toLowerCase())) {
                  finalName = `${rawName.slice(0, 17)} ${suffix++}`;
                }
                const newPlayer = {
                  id: randomHex(6),
                  token: randomHex(12),
                  name: finalName,
                  isBot: false,
                  isHost: false,
                  connected: true,
                  alive: true,
                  role: null,
                  deathReason: null,
                  left: false
                };
                room.players.push(newPlayer);
                boundPlayerId = newPlayer.id;
                room.conns.set(newPlayer.id, conn);
                addSystemMessage(room, `${newPlayer.name} присоединился.`, 'player_joined', { name: newPlayer.name });
                conn.send({
                  type: 'joined',
                  code: room.code,
                  token: newPlayer.token,
                  playerId: newPlayer.id,
                  state: serializeFor(room, newPlayer)
                });
                broadcast(room);
                return;
              }

              if (msg.type === 'action') {
                const p = findByToken(room, msg.token) || (boundPlayerId ? findById(room, boundPlayerId) : null);
                if (p) processAction(room, p, msg.payload || {});
              }
            });

            conn.on('close', () => {
              if (!boundPlayerId) return;
              const p = findById(room, boundPlayerId);
              if (p && !p.left) {
                p.connected = false;
                room.conns.delete(p.id);
                broadcast(room);
              }
            });
          });

          resolve({
            code: room.code,
            token: host.token,
            playerId: host.id,
            state: serializeFor(room, host)
          });
        });

        peer.on('error', (err) => {
          if (!settled) {
            try { peer.destroy(); } catch {}
            if (err && err.type === 'unavailable-id') {
              tryCreate();
            } else {
              reject(err || new Error('P2P connection error'));
            }
          }
        });
      };

      tryCreate();
    });
  }

  async function joinRoom(code, name, existingToken, callbacks) {
    destroy();
    const Peer = await loadPeerJS();
    const cleanCode = code.trim().toUpperCase();

    return new Promise((resolve, reject) => {
      const peer = new Peer({
        debug: 0,
        config: { iceServers: ICE_SERVERS }
      });

      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { peer.destroy(); } catch {}
          reject(new Error(`Room ${cleanCode} not found or unreachable.`));
        }
      }, 15000);

      peer.on('open', () => {
        activePeer = peer;
        const conn = peer.connect(PEER_PREFIX + cleanCode, { reliable: true });
        activeGuestConn = conn;

        conn.on('open', () => {
          conn.send({ type: 'join', name, token: existingToken || undefined });
        });

        conn.on('data', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'joined') {
            clearTimeout(timeout);
            settled = true;
            guestToken = msg.token;
            resolve({
              code: msg.code,
              token: msg.token,
              playerId: msg.playerId,
              state: msg.state
            });
          } else if (msg.type === 'join_error') {
            clearTimeout(timeout);
            settled = true;
            destroy();
            reject(new Error(msg.error || 'Could not join room.'));
          } else if (msg.type === 'state') {
            if (callbacks.onState) callbacks.onState(msg.state);
          } else if (msg.type === 'kicked') {
            if (callbacks.onKicked) callbacks.onKicked();
            destroy();
          } else if (msg.type === 'host_closed') {
            if (callbacks.onHostClosed) callbacks.onHostClosed();
            destroy();
          }
        });

        conn.on('close', () => {
          if (settled && callbacks.onHostClosed) callbacks.onHostClosed();
        });
      });

      peer.on('error', (err) => {
        clearTimeout(timeout);
        if (!settled) {
          settled = true;
          try { peer.destroy(); } catch {}
          reject(err && err.type === 'peer-unavailable'
            ? new Error(`Room ${cleanCode} not found.`)
            : new Error('P2P connection failed.'));
        }
      });
    });
  }

  function sendAction(payload) {
    if (activeHostRoom && activeHostPlayer) {
      processAction(activeHostRoom, activeHostPlayer, payload);
      if (payload.type === 'leave') destroy();
      return;
    }
    if (activeGuestConn && activeGuestConn.open) {
      try {
        activeGuestConn.send({ type: 'action', token: guestToken, payload });
      } catch {}
      if (payload.type === 'leave') destroy();
    }
  }

  window.MafiaP2P = {
    createRoom,
    joinRoom,
    sendAction,
    destroy,
    loadPeerJS
  };
})();
