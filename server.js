'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 16;
const MIN_PLAYERS = 4;
const ROOM_IDLE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_CHAT_HISTORY = 150;

const BOT_NAMES = [
  'Виктор', 'Алина', 'Марк', 'Елена', 'Артур', 'Вероника',
  'Роман', 'София', 'Дмитрий', 'Кира', 'Лев', 'Диана',
  'Глеб', 'Мила', 'Олег', 'Ника'
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp'
};

/** @type {Map<string, object>} */
const rooms = new Map();

function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ROOM_ALPHABET[crypto.randomInt(0, ROOM_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return randomId(3).toUpperCase();
}

function sanitizeText(str, maxLen = 200) {
  if (typeof str !== 'string') return '';
  return str.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeName(str) {
  const cleaned = sanitizeText(str, 20);
  return cleaned || '';
}

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function getDefaultMafiaCount(playerCount) {
  if (playerCount <= 5) return 1;
  if (playerCount <= 8) return 2;
  if (playerCount <= 11) return 3;
  return 4;
}

function normalizeSettings(raw, playerCount) {
  const maxMafia = Math.max(1, Math.floor((Math.max(playerCount, MIN_PLAYERS) - 1) / 2));
  const rawMafia = raw && Number.isFinite(Number(raw.mafiaCount)) ? Math.round(Number(raw.mafiaCount)) : 0;
  const mafiaCount = rawMafia > 0 ? Math.min(maxMafia, Math.max(1, rawMafia)) : 0; // 0 = auto

  const clampSec = (v, fallback, min, max) => {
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
    nightTime: clampSec(raw?.nightTime, 30, 15, 120),
    dayTime: clampSec(raw?.dayTime, 60, 20, 240),
    voteTime: clampSec(raw?.voteTime, 30, 15, 120)
  };
}

function getEffectiveMafiaCount(room) {
  const count = room.players.length;
  const maxMafia = Math.max(1, Math.floor((Math.max(count, MIN_PLAYERS) - 1) / 2));
  if (room.settings.mafiaCount > 0) {
    return Math.min(maxMafia, Math.max(1, room.settings.mafiaCount));
  }
  return getDefaultMafiaCount(count);
}

function isMafiaRole(role) {
  return role === 'mafia' || role === 'don';
}

function roleLabel(role) {
  switch (role) {
    case 'don': return 'Дон мафии';
    case 'mafia': return 'Мафия';
    case 'doctor': return 'Доктор';
    case 'sheriff': return 'Шериф';
    case 'citizen': return 'Мирный житель';
    default: return 'Неизвестно';
  }
}

function createRoom(hostName) {
  const code = generateRoomCode();
  const hostId = randomId(6);
  const hostToken = randomId(16);

  const host = {
    id: hostId,
    token: hostToken,
    name: hostName,
    isBot: false,
    isHost: true,
    connected: false,
    alive: true,
    role: null,
    deathReason: null,
    joinedAt: Date.now()
  };

  const room = {
    code,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    phase: 'lobby', // lobby | role_reveal | night | morning | day | voting | game_over
    round: 0,
    phaseEndsAt: null,
    phaseTimer: null,
    resolveTimer: null,
    botTimers: [],
    settings: normalizeSettings({}, MIN_PLAYERS),
    players: [host],
    messages: [], // { id, channel: 'all'|'mafia'|'dead'|'system', authorId, authorName, text, ts }
    privateLogs: new Map(), // playerId -> [{ id, text, ts, kind }]
    nightActions: null,
    lastDoctorTarget: null,
    morningSummary: null,
    votes: new Map(), // voterId -> targetId | 'skip'
    skipToVoteRequests: new Set(),
    lastVoteSummary: null,
    winner: null, // 'peace' | 'mafia' | null
    winReason: null,
    winReasonKey: null,
    sseClients: new Map() // playerId -> Set<res>
  };

  addSystemMessage(room, `Комната ${code} создана. Поделитесь кодом с друзьями, чтобы начать игру.`, 'room_created', { code });
  rooms.set(code, room);
  return { room, player: host };
}

function touchRoom(room) {
  room.lastActivity = Date.now();
}

function clearTimers(room) {
  if (room.phaseTimer) {
    clearTimeout(room.phaseTimer);
    room.phaseTimer = null;
  }
  if (room.resolveTimer) {
    clearTimeout(room.resolveTimer);
    room.resolveTimer = null;
  }
  while (room.botTimers.length > 0) {
    clearTimeout(room.botTimers.pop());
  }
}

function pushMessage(room, msg) {
  room.messages.push(msg);
  if (room.messages.length > MAX_CHAT_HISTORY) {
    room.messages.splice(0, room.messages.length - MAX_CHAT_HISTORY);
  }
}

function addSystemMessage(room, text, key = null, params = null) {
  pushMessage(room, {
    id: randomId(4),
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
    id: randomId(4),
    channel,
    authorId: player.id,
    authorName: player.name,
    text,
    ts: Date.now()
  });
}

function addPrivateLog(room, playerId, text, kind = 'info', key = null, params = null) {
  if (!room.privateLogs.has(playerId)) {
    room.privateLogs.set(playerId, []);
  }
  const list = room.privateLogs.get(playerId);
  list.push({ id: randomId(4), text, kind, key, params, ts: Date.now() });
  if (list.length > 40) list.shift();
}

function findPlayerByToken(room, token) {
  if (!token) return null;
  return room.players.find((p) => p.token === token) || null;
}

function findPlayerById(room, id) {
  return room.players.find((p) => p.id === id) || null;
}

function ensureHost(room) {
  const currentHost = room.players.find((p) => p.isHost && !p.isBot && !p.left);
  if (currentHost) return;
  for (const p of room.players) p.isHost = false;
  const connectedHuman = room.players.find((p) => !p.isBot && !p.left && p.connected);
  const anyHuman = room.players.find((p) => !p.isBot && !p.left);
  if (connectedHuman) {
    connectedHuman.isHost = true;
    addSystemMessage(room, `${connectedHuman.name} теперь ведущий комнаты.`, 'new_host', { name: connectedHuman.name });
  } else if (anyHuman) {
    anyHuman.isHost = true;
  }
}

function getAlivePlayers(room) {
  return room.players.filter((p) => p.alive);
}

function getAliveMafia(room) {
  return room.players.filter((p) => p.alive && isMafiaRole(p.role));
}

function getAlivePeace(room) {
  return room.players.filter((p) => p.alive && !isMafiaRole(p.role));
}

function computeNightActionTargets(room) {
  if (!room.nightActions) return { mafiaTop: null, mafiaVotesObj: {} };
  const tally = new Map();
  const mafiaVotesObj = {};
  for (const [voterId, targetId] of room.nightActions.mafiaVotes.entries()) {
    mafiaVotesObj[voterId] = targetId;
    tally.set(targetId, (tally.get(targetId) || 0) + 1);
  }
  let topTargets = [];
  let maxVotes = 0;
  for (const [targetId, count] of tally.entries()) {
    if (count > maxVotes) {
      maxVotes = count;
      topTargets = [targetId];
    } else if (count === maxVotes) {
      topTargets.push(targetId);
    }
  }
  let mafiaTop = null;
  if (topTargets.length === 1) {
    mafiaTop = topTargets[0];
  } else if (topTargets.length > 1) {
    // Don's vote breaks tie if present
    const don = room.players.find((p) => p.alive && p.role === 'don');
    if (don && room.nightActions.mafiaVotes.has(don.id)) {
      const donPick = room.nightActions.mafiaVotes.get(don.id);
      if (topTargets.includes(donPick)) mafiaTop = donPick;
    }
  }
  return { mafiaTop, mafiaVotesObj, topTargets };
}

function serializeStateForPlayer(room, viewer) {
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

  // Personalized messages
  const visibleMessages = room.messages.filter((m) => {
    if (revealAll) return true;
    if (m.channel === 'all' || m.channel === 'system') return true;
    if (m.channel === 'mafia') return viewerIsMafia;
    if (m.channel === 'dead') return !viewer.alive;
    return false;
  });

  // Personalized night state
  let nightState = null;
  if (room.phase === 'night' && room.nightActions) {
    const mafiaVotes = {};
    let donCheckTarget = null;
    let doctorTarget = null;
    let sheriffTarget = null;

    if (viewer.alive && viewerIsMafia) {
      for (const [vid, tid] of room.nightActions.mafiaVotes.entries()) {
        mafiaVotes[vid] = tid;
      }
    }
    if (viewer.alive && viewer.role === 'don') {
      donCheckTarget = room.nightActions.donCheckTarget;
    }
    if (viewer.alive && viewer.role === 'doctor') {
      doctorTarget = room.nightActions.doctorTarget;
    }
    if (viewer.alive && viewer.role === 'sheriff') {
      sheriffTarget = room.nightActions.sheriffTarget;
    }

    const doneCount = countCompletedNightActors(room);
    nightState = {
      myMafiaVote: viewer.alive && viewerIsMafia ? room.nightActions.mafiaVotes.get(viewer.id) || null : null,
      mafiaVotes,
      donCheckTarget,
      doctorTarget,
      lastDoctorTarget: viewer.role === 'doctor' ? room.lastDoctorTarget : null,
      sheriffTarget,
      progress: doneCount
    };
  }

  // Voting state
  const votesObj = {};
  const voteCounts = {};
  if (room.phase === 'voting') {
    for (const [vid, tid] of room.votes.entries()) {
      votesObj[vid] = tid;
      voteCounts[tid] = (voteCounts[tid] || 0) + 1;
    }
  }

  const effectiveMafia = getEffectiveMafiaCount(room);

  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    phaseEndsAt: room.phaseEndsAt,
    serverTime: Date.now(),
    settings: {
      ...room.settings,
      effectiveMafiaCount: effectiveMafia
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
          totalVoters: getAlivePlayers(room).length,
          votedCount: room.votes.size
        }
      : null,
    skipToVote: {
      count: room.skipToVoteRequests.size,
      needed: Math.floor(getAlivePlayers(room).length / 2) + 1,
      requested: room.skipToVoteRequests.has(viewer.id)
    },
    lastVoteSummary: room.lastVoteSummary,
    winner: room.winner,
    winReason: room.winReason,
    winReasonKey: room.winReasonKey
  };
}

function broadcastRoom(room) {
  for (const [playerId, clients] of room.sseClients.entries()) {
    const player = findPlayerById(room, playerId);
    if (!player) continue;
    const payload = JSON.stringify(serializeStateForPlayer(room, player));
    const chunk = `event: state\ndata: ${payload}\n\n`;
    for (const res of clients) {
      try {
        res.write(chunk);
      } catch {
        // Ignore broken sockets; close handler cleans them up.
      }
    }
  }
}

function countCompletedNightActors(room) {
  if (!room.nightActions) return { done: 0, total: 0 };
  let total = 0;
  let done = 0;
  for (const p of getAlivePlayers(room)) {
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

function isNightComplete(room) {
  const { done, total } = countCompletedNightActors(room);
  return total > 0 && done >= total;
}

function checkWinCondition(room) {
  const mafiaAlive = getAliveMafia(room).length;
  const peaceAlive = getAlivePeace(room).length;

  if (mafiaAlive === 0) {
    finishGame(room, 'peace', 'Вся мафия разоблачена и обезврежена. Город спасён!', 'win_peace');
    return true;
  }
  if (mafiaAlive >= peaceAlive) {
    finishGame(room, 'mafia', 'Мафия захватила контроль над городом. Число мафии сравнялось с мирными.', 'win_mafia');
    return true;
  }
  return false;
}

function finishGame(room, winner, reason, reasonKey = null) {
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
  broadcastRoom(room);
}

function schedulePhase(room, durationSec, onEnd) {
  if (room.phaseTimer) clearTimeout(room.phaseTimer);
  room.phaseEndsAt = Date.now() + durationSec * 1000;
  room.phaseTimer = setTimeout(() => {
    room.phaseTimer = null;
    onEnd();
  }, durationSec * 1000);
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

  const shuffledRoles = shuffle(deck);
  room.players.forEach((p, idx) => {
    p.role = shuffledRoles[idx];
    p.alive = true;
    p.deathReason = null;
  });
}

function startGame(room) {
  if (room.players.length < MIN_PLAYERS) {
    return { error: `Нужно минимум ${MIN_PLAYERS} игрока, чтобы начать игру.` };
  }
  clearTimers(room);
  room.round = 0;
  room.winner = null;
  room.winReason = null;
  room.lastDoctorTarget = null;
  room.morningSummary = null;
  room.lastVoteSummary = null;
  room.votes.clear();
  room.skipToVoteRequests.clear();
  room.privateLogs.clear();
  room.messages = [];

  assignRoles(room);

  // Give mafia team initial private info
  const mafiaTeam = room.players.filter((p) => isMafiaRole(p.role));
  if (mafiaTeam.length > 1) {
    const names = mafiaTeam.map((m) => `${m.name} (${roleLabel(m.role)})`).join(', ');
    const teamPayload = mafiaTeam.map((m) => ({ name: m.name, role: m.role }));
    for (const m of mafiaTeam) {
      addPrivateLog(room, m.id, `Ваш синдикат: ${names}`, 'mafia', 'log_mafia_team', { team: teamPayload });
    }
  } else if (mafiaTeam.length === 1) {
    addPrivateLog(room, mafiaTeam[0].id, 'Вы действуете в одиночку. Устраняйте мирных каждую ночь.', 'mafia', 'log_mafia_solo');
  }

  for (const p of room.players) {
    if (p.role === 'doctor') {
      addPrivateLog(room, p.id, 'Вы Доктор. Каждую ночь вы можете спасти одного игрока (нельзя лечить одного и того же дважды подряд).', 'info', 'log_doctor_intro');
    } else if (p.role === 'sheriff') {
      addPrivateLog(room, p.id, 'Вы Шериф. Каждую ночь проверяйте одного игрока, чтобы узнать, связан ли он с мафией.', 'info', 'log_sheriff_intro');
    } else if (p.role === 'don') {
      addPrivateLog(room, p.id, 'Вы Дон мафии. Кроме выстрела, вы можете каждую ночь искать Шерифа.', 'mafia', 'log_don_intro');
    }
  }

  room.phase = 'role_reveal';
  addSystemMessage(room, 'Роли розданы! Запомните свою карту — скоро наступит первая ночь.', 'roles_dealt');
  schedulePhase(room, 8, () => beginNight(room));
  broadcastRoom(room);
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

  addSystemMessage(room, `Ночь ${room.round}. Город засыпает. Просыпаются мафия и особые роли.`, 'night_start', { round: room.round });
  schedulePhase(room, room.settings.nightTime, () => resolveNight(room));
  scheduleBotNightActions(room);
  broadcastRoom(room);
}

function scheduleBotNightActions(room) {
  const bots = getAlivePlayers(room).filter((p) => p.isBot);
  if (bots.length === 0) return;

  for (const bot of bots) {
    const delay = 1400 + crypto.randomInt(0, 2600);
    const t = setTimeout(() => {
      if (room.phase !== 'night' || !bot.alive || !room.nightActions) return;
      const alive = getAlivePlayers(room);

      if (isMafiaRole(bot.role)) {
        const targets = alive.filter((p) => !isMafiaRole(p.role));
        if (targets.length > 0 && !room.nightActions.mafiaVotes.has(bot.id)) {
          const pick = targets[crypto.randomInt(0, targets.length)];
          room.nightActions.mafiaVotes.set(bot.id, pick.id);
        }
        if (bot.role === 'don' && targets.length > 0 && !room.nightActions.donCheckTarget) {
          const pick = targets[crypto.randomInt(0, targets.length)];
          room.nightActions.donCheckTarget = pick.id;
        }
      } else if (bot.role === 'doctor') {
        const targets = alive.filter((p) => p.id !== room.lastDoctorTarget);
        if (targets.length > 0 && !room.nightActions.doctorTarget) {
          const pick = targets[crypto.randomInt(0, targets.length)];
          room.nightActions.doctorTarget = pick.id;
        }
      } else if (bot.role === 'sheriff') {
        const targets = alive.filter((p) => p.id !== bot.id);
        if (targets.length > 0 && !room.nightActions.sheriffTarget) {
          const pick = targets[crypto.randomInt(0, targets.length)];
          room.nightActions.sheriffTarget = pick.id;
        }
      }

      broadcastRoom(room);
      maybeFinishNightEarly(room);
    }, delay);
    room.botTimers.push(t);
  }
}

function maybeFinishNightEarly(room) {
  if (room.phase !== 'night') return;
  if (isNightComplete(room) && !room.resolveTimer) {
    room.resolveTimer = setTimeout(() => {
      room.resolveTimer = null;
      resolveNight(room);
    }, 900);
  }
}

function resolveNight(room) {
  if (room.phase !== 'night' || !room.nightActions) return;
  clearTimers(room);

  const { mafiaTop, topTargets } = computeNightActionTargets(room);
  let targetId = mafiaTop;
  if (!targetId && topTargets && topTargets.length > 1) {
    targetId = topTargets[crypto.randomInt(0, topTargets.length)];
  }

  const doctorTarget = room.nightActions.doctorTarget || null;
  room.lastDoctorTarget = doctorTarget;

  // Sheriff private result
  const sheriff = room.players.find((p) => p.alive && p.role === 'sheriff');
  if (sheriff && room.nightActions.sheriffTarget) {
    const inspected = findPlayerById(room, room.nightActions.sheriffTarget);
    if (inspected) {
      const guilty = isMafiaRole(inspected.role);
      addPrivateLog(
        room,
        sheriff.id,
        guilty
          ? `Ночь ${room.round} — Проверка: ${inspected.name} — МАФИЯ!`
          : `Ночь ${room.round} — Проверка: ${inspected.name} — мирный житель.`,
        guilty ? 'alert' : 'safe',
        guilty ? 'log_sheriff_mafia' : 'log_sheriff_peace',
        { round: room.round, name: inspected.name }
      );
    }
  }

  // Don private result
  const don = room.players.find((p) => p.alive && p.role === 'don');
  if (don && room.nightActions.donCheckTarget) {
    const checked = findPlayerById(room, room.nightActions.donCheckTarget);
    if (checked) {
      const isSher = checked.role === 'sheriff';
      addPrivateLog(
        room,
        don.id,
        isSher
          ? `Ночь ${room.round} — Разведка: ${checked.name} — это ШЕРИФ!`
          : `Ночь ${room.round} — Разведка: ${checked.name} — не Шериф.`,
        isSher ? 'alert' : 'info',
        isSher ? 'log_don_found' : 'log_don_miss',
        { round: room.round, name: checked.name }
      );
    }
  }

  let killedPlayer = null;
  let saved = false;

  if (targetId) {
    const victim = findPlayerById(room, targetId);
    if (victim && victim.alive) {
      if (doctorTarget && doctorTarget === victim.id) {
        saved = true;
      } else {
        victim.alive = false;
        victim.deathReason = 'night';
        killedPlayer = victim;
      }
    }
  }

  room.nightActions = null;
  room.morningSummary = {
    round: room.round,
    killed: killedPlayer
      ? {
          id: killedPlayer.id,
          name: killedPlayer.name,
          role: room.settings.revealRolesOnDeath ? killedPlayer.role : null,
          roleLabel: room.settings.revealRolesOnDeath ? roleLabel(killedPlayer.role) : null
        }
      : null,
    saved
  };

  if (killedPlayer) {
    const roleSuffix = room.settings.revealRolesOnDeath ? ` (${roleLabel(killedPlayer.role)})` : '';
    addSystemMessage(room, `Утро ${room.round}. Этой ночью убит ${killedPlayer.name}${roleSuffix}.`, 'morning_killed', {
      round: room.round,
      name: killedPlayer.name,
      role: room.settings.revealRolesOnDeath ? killedPlayer.role : null
    });
  } else if (saved) {
    addSystemMessage(room, `Утро ${room.round}. Мафия стреляла, но Доктор спас жертву! Никто не погиб.`, 'morning_saved', { round: room.round });
  } else {
    addSystemMessage(room, `Утро ${room.round}. Город проснулся спокойно — этой ночью никто не погиб.`, 'morning_calm', { round: room.round });
  }

  room.phase = 'morning';
  if (checkWinCondition(room)) return;

  schedulePhase(room, 6, () => beginDay(room));
  broadcastRoom(room);
}

function beginDay(room) {
  if (room.phase === 'game_over' || room.phase === 'lobby') return;
  clearTimers(room);
  room.phase = 'day';
  room.skipToVoteRequests.clear();
  addSystemMessage(room, `День ${room.round}. Обсудите события ночи и решите, кого вы подозреваете.`, 'day_start', { round: room.round });
  schedulePhase(room, room.settings.dayTime, () => beginVoting(room));
  broadcastRoom(room);
}

function beginVoting(room) {
  if (room.phase === 'game_over' || room.phase === 'lobby') return;
  clearTimers(room);
  room.phase = 'voting';
  room.votes.clear();
  room.skipToVoteRequests.clear();
  addSystemMessage(room, 'Начинается голосование! Выберите подозреваемого или пропустите ход.', 'voting_start');
  schedulePhase(room, room.settings.voteTime, () => resolveVoting(room));
  scheduleBotVotes(room);
  broadcastRoom(room);
}

function scheduleBotVotes(room) {
  const bots = getAlivePlayers(room).filter((p) => p.isBot);
  for (const bot of bots) {
    const delay = 1500 + crypto.randomInt(0, 3200);
    const t = setTimeout(() => {
      if (room.phase !== 'voting' || !bot.alive || room.votes.has(bot.id)) return;
      const aliveOthers = getAlivePlayers(room).filter((p) => p.id !== bot.id);
      if (isMafiaRole(bot.role)) {
        const nonMafia = aliveOthers.filter((p) => !isMafiaRole(p.role));
        const pool = nonMafia.length > 0 ? nonMafia : aliveOthers;
        if (pool.length > 0) {
          room.votes.set(bot.id, pool[crypto.randomInt(0, pool.length)].id);
        } else {
          room.votes.set(bot.id, 'skip');
        }
      } else {
        // 20% chance skip, otherwise pick a suspect
        if (crypto.randomInt(0, 5) === 0 || aliveOthers.length === 0) {
          room.votes.set(bot.id, 'skip');
        } else {
          room.votes.set(bot.id, aliveOthers[crypto.randomInt(0, aliveOthers.length)].id);
        }
      }
      broadcastRoom(room);
      maybeFinishVotingEarly(room);
    }, delay);
    room.botTimers.push(t);
  }
}

function maybeFinishVotingEarly(room) {
  if (room.phase !== 'voting') return;
  const aliveCount = getAlivePlayers(room).length;
  if (room.votes.size >= aliveCount && !room.resolveTimer) {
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
  for (const targetId of room.votes.values()) {
    tally.set(targetId, (tally.get(targetId) || 0) + 1);
  }

  let top = [];
  let maxVotes = 0;
  for (const [targetId, count] of tally.entries()) {
    if (count > maxVotes) {
      maxVotes = count;
      top = [targetId];
    } else if (count === maxVotes) {
      top.push(targetId);
    }
  }

  let eliminated = null;
  let resultText = '';
  let resultKey = null;
  let resultParams = null;

  if (top.length === 1 && top[0] !== 'skip') {
    const victim = findPlayerById(room, top[0]);
    if (victim && victim.alive) {
      victim.alive = false;
      victim.deathReason = 'vote';
      eliminated = {
        id: victim.id,
        name: victim.name,
        role: room.settings.revealRolesOnDeath ? victim.role : null,
        roleLabel: room.settings.revealRolesOnDeath ? roleLabel(victim.role) : null,
        votes: maxVotes
      };
      const roleSuffix = room.settings.revealRolesOnDeath ? ` (${roleLabel(victim.role)})` : '';
      resultText = `Решением города казнён ${victim.name}${roleSuffix} — голосов: ${maxVotes}.`;
      resultKey = 'vote_killed';
      resultParams = {
        name: victim.name,
        role: room.settings.revealRolesOnDeath ? victim.role : null,
        votes: maxVotes
      };
    }
  } else if (top.length === 1 && top[0] === 'skip') {
    resultText = `Город решил воздержаться от казни (пропуск: ${maxVotes}).`;
    resultKey = 'vote_skip';
    resultParams = { votes: maxVotes };
  } else if (top.length > 1) {
    resultText = 'Голоса разделились поровну — никто не покинул город.';
    resultKey = 'vote_tie';
  } else {
    resultText = 'Никто не проголосовал — город сохранил всех жителей.';
    resultKey = 'vote_none';
  }

  room.lastVoteSummary = {
    round: room.round,
    eliminated,
    text: resultText,
    key: resultKey,
    params: resultParams
  };

  addSystemMessage(room, resultText, resultKey, resultParams);
  if (checkWinCondition(room)) return;

  room.phase = 'morning';
  room.morningSummary = {
    round: room.round,
    fromVote: true,
    killed: eliminated,
    saved: false,
    text: resultText,
    key: resultKey,
    params: resultParams
  };
  schedulePhase(room, 5, () => beginNight(room));
  broadcastRoom(room);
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
  for (const p of room.players) {
    p.alive = true;
    p.role = null;
    p.deathReason = null;
  }
  addSystemMessage(room, 'Новая партия открыта! Ведущий может изменить настройки и начать игру.', 'restart_lobby');
  broadcastRoom(room);
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 32 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin === 'null' || (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function serveStatic(reqPath, res) {
  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA fallback to index.html for unknown non-api paths
      filePath = path.join(PUBLIC_DIR, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache'
      });
      res.end(content);
    });
  });
}

function handleApi(req, res, url) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const pathname = url.pathname;

  // Health check
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, rooms: rooms.size });
  }

  // Create room
  if (req.method === 'POST' && pathname === '/api/rooms') {
    return parseJsonBody(req)
      .then((body) => {
        const name = sanitizeName(body.name);
        if (!name) return sendJson(res, 400, { error: 'Введите ваше имя (никнейм).' });
        const { room, player } = createRoom(name);
        return sendJson(res, 201, {
          code: room.code,
          token: player.token,
          playerId: player.id,
          state: serializeStateForPlayer(room, player)
        });
      })
      .catch(() => sendJson(res, 400, { error: 'Некорректный запрос.' }));
  }

  // Join room
  const joinMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)\/join$/);
  if (req.method === 'POST' && joinMatch) {
    const code = joinMatch[1].toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: `Комната ${code} не найдена.` });

    return parseJsonBody(req)
      .then((body) => {
        // Reconnect by existing token
        if (body.token) {
          const existing = findPlayerByToken(room, body.token);
          if (existing) {
            touchRoom(room);
            return sendJson(res, 200, {
              code: room.code,
              token: existing.token,
              playerId: existing.id,
              state: serializeStateForPlayer(room, existing)
            });
          }
        }

        if (room.phase !== 'lobby') {
          return sendJson(res, 409, { error: 'Игра в этой комнате уже началась. Дождитесь следующей партии.' });
        }
        if (room.players.length >= MAX_PLAYERS) {
          return sendJson(res, 409, { error: `Комната заполнена (макс. ${MAX_PLAYERS} игроков).` });
        }
        const name = sanitizeName(body.name);
        if (!name) return sendJson(res, 400, { error: 'Введите ваше имя (никнейм).' });

        // Ensure unique display name within room
        let finalName = name;
        let suffix = 2;
        while (room.players.some((p) => p.name.toLowerCase() === finalName.toLowerCase())) {
          finalName = `${name.slice(0, 17)} ${suffix++}`;
        }

        const player = {
          id: randomId(6),
          token: randomId(16),
          name: finalName,
          isBot: false,
          isHost: false,
          connected: false,
          alive: true,
          role: null,
          deathReason: null,
          joinedAt: Date.now()
        };
        room.players.push(player);
        ensureHost(room);
        touchRoom(room);
        addSystemMessage(room, `${player.name} присоединился к комнате.`, 'player_joined', { name: player.name });
        broadcastRoom(room);

        return sendJson(res, 200, {
          code: room.code,
          token: player.token,
          playerId: player.id,
          state: serializeStateForPlayer(room, player)
        });
      })
      .catch(() => sendJson(res, 400, { error: 'Некорректный запрос.' }));
  }

  // Room state check (GET)
  const infoMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)$/);
  if (req.method === 'GET' && infoMatch) {
    const code = infoMatch[1].toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: `Комната ${code} не найдена.` });
    const token = url.searchParams.get('token');
    if (token) {
      const player = findPlayerByToken(room, token);
      if (player) {
        return sendJson(res, 200, { state: serializeStateForPlayer(room, player) });
      }
    }
    return sendJson(res, 200, {
      code: room.code,
      phase: room.phase,
      playerCount: room.players.length,
      maxPlayers: MAX_PLAYERS
    });
  }

  // SSE stream
  const eventsMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)\/events$/);
  if (req.method === 'GET' && eventsMatch) {
    const code = eventsMatch[1].toUpperCase();
    const room = rooms.get(code);
    const token = url.searchParams.get('token');
    if (!room) return sendJson(res, 404, { error: 'Комната не найдена.' });
    const player = findPlayerByToken(room, token);
    if (!player) return sendJson(res, 401, { error: 'Недействительный токен игрока.' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');

    if (!room.sseClients.has(player.id)) {
      room.sseClients.set(player.id, new Set());
    }
    room.sseClients.get(player.id).add(res);
    player.connected = true;
    touchRoom(room);

    // Send initial personalized state immediately
    res.write(`event: state\ndata: ${JSON.stringify(serializeStateForPlayer(room, player))}\n\n`);
    broadcastRoom(room);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      const set = room.sseClients.get(player.id);
      if (set) {
        set.delete(res);
        if (set.size === 0) {
          room.sseClients.delete(player.id);
          player.connected = false;
          ensureHost(room);
          broadcastRoom(room);
        }
      }
    });
    return;
  }

  // Room actions (POST)
  const actionMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)\/action$/);
  if (req.method === 'POST' && actionMatch) {
    const code = actionMatch[1].toUpperCase();
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: 'Комната не найдена.' });

    return parseJsonBody(req)
      .then((body) => {
        const player = findPlayerByToken(room, body.token);
        if (!player) return sendJson(res, 401, { error: 'Доступ запрещён.' });
        touchRoom(room);

        const type = body.type;

        if (type === 'settings') {
          if (!player.isHost) return sendJson(res, 403, { error: 'Только ведущий может менять настройки.' });
          if (room.phase !== 'lobby') return sendJson(res, 409, { error: 'Настройки доступны только в лобби.' });
          room.settings = normalizeSettings(body.settings, room.players.length);
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'add_bot') {
          if (!player.isHost) return sendJson(res, 403, { error: 'Только ведущий может добавлять ботов.' });
          if (room.phase !== 'lobby') return sendJson(res, 409, { error: 'Ботов можно добавлять только в лобби.' });
          if (room.players.length >= MAX_PLAYERS) return sendJson(res, 409, { error: 'Комната заполнена.' });

          const usedNames = new Set(room.players.map((p) => p.name.toLowerCase()));
          let botName = BOT_NAMES.find((n) => !usedNames.has(n.toLowerCase())) || `Бот ${room.players.length + 1}`;
          if (usedNames.has(botName.toLowerCase())) botName = `Бот ${randomId(2).toUpperCase()}`;

          const bot = {
            id: randomId(6),
            token: `bot-${randomId(10)}`,
            name: botName,
            isBot: true,
            isHost: false,
            connected: true,
            alive: true,
            role: null,
            deathReason: null,
            joinedAt: Date.now()
          };
          room.players.push(bot);
          addSystemMessage(room, `В комнату добавлен бот ${bot.name}.`, 'bot_added', { name: bot.name });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'kick') {
          if (!player.isHost) return sendJson(res, 403, { error: 'Только ведущий может удалять игроков.' });
          if (room.phase !== 'lobby') return sendJson(res, 409, { error: 'Удалять игроков можно только в лобби.' });
          const targetId = body.targetId;
          if (targetId === player.id) return sendJson(res, 400, { error: 'Нельзя удалить самого себя.' });
          const idx = room.players.findIndex((p) => p.id === targetId);
          if (idx === -1) return sendJson(res, 404, { error: 'Игрок не найден.' });
          const [removed] = room.players.splice(idx, 1);

          // Notify removed player's SSE connections
          const sockets = room.sseClients.get(removed.id);
          if (sockets) {
            for (const s of sockets) {
              try {
                s.write(`event: kicked\ndata: ${JSON.stringify({ reason: 'Ведущий исключил вас из комнаты.' })}\n\n`);
                s.end();
              } catch {}
            }
            room.sseClients.delete(removed.id);
          }

          addSystemMessage(room, `${removed.name} был исключён из комнаты.`, 'player_kicked', { name: removed.name });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'leave') {
          const idx = room.players.findIndex((p) => p.id === player.id);
          if (idx !== -1) {
            if (room.phase === 'lobby') {
              room.players.splice(idx, 1);
              addSystemMessage(room, `${player.name} покинул комнату.`, 'player_left', { name: player.name });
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
          const sockets = room.sseClients.get(player.id);
          if (sockets) {
            for (const s of sockets) {
              try { s.end(); } catch {}
            }
            room.sseClients.delete(player.id);
          }
          ensureHost(room);
          const hasHumans = room.players.some((p) => !p.isBot && !p.left);
          if (!hasHumans) {
            clearTimers(room);
            rooms.delete(room.code);
          } else {
            if (room.phase !== 'lobby' && room.phase !== 'game_over') {
              checkWinCondition(room);
            }
            broadcastRoom(room);
          }
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'start') {
          if (!player.isHost) return sendJson(res, 403, { error: 'Только ведущий может начать игру.' });
          if (room.phase !== 'lobby') return sendJson(res, 409, { error: 'Игра уже идёт.' });
          const resStart = startGame(room);
          if (resStart.error) return sendJson(res, 400, resStart);
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'skip_phase') {
          if (!player.isHost) return sendJson(res, 403, { error: 'Только ведущий может пропустить фазу.' });
          if (room.phase === 'role_reveal') {
            beginNight(room);
          } else if (room.phase === 'morning') {
            if (room.morningSummary && room.morningSummary.fromVote) {
              beginNight(room);
            } else {
              beginDay(room);
            }
          } else if (room.phase === 'day') {
            beginVoting(room);
          }
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'request_vote') {
          if (room.phase !== 'day') return sendJson(res, 409, { error: 'Сейчас не фаза обсуждения.' });
          if (!player.alive) return sendJson(res, 403, { error: 'Выбывшие не могут голосовать.' });
          if (room.skipToVoteRequests.has(player.id)) {
            room.skipToVoteRequests.delete(player.id);
          } else {
            room.skipToVoteRequests.add(player.id);
          }
          const needed = Math.floor(getAlivePlayers(room).length / 2) + 1;
          if (room.skipToVoteRequests.size >= needed) {
            beginVoting(room);
          } else {
            broadcastRoom(room);
          }
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'night_action') {
          if (room.phase !== 'night' || !room.nightActions) {
            return sendJson(res, 409, { error: 'Сейчас не ночь.' });
          }
          if (!player.alive) {
            return sendJson(res, 403, { error: 'Вы выбыли из игры.' });
          }
          const target = findPlayerById(room, body.targetId);
          if (!target || !target.alive) {
            return sendJson(res, 400, { error: 'Выберите живого игрока.' });
          }

          const subAction = body.action; // 'mafia_kill' | 'don_check' | 'doctor_heal' | 'sheriff_check'

          if (subAction === 'mafia_kill') {
            if (!isMafiaRole(player.role)) return sendJson(res, 403, { error: 'Действие доступно только мафии.' });
            if (isMafiaRole(target.role)) return sendJson(res, 400, { error: 'Нельзя выбирать союзника по мафии.' });
            room.nightActions.mafiaVotes.set(player.id, target.id);
          } else if (subAction === 'don_check') {
            if (player.role !== 'don') return sendJson(res, 403, { error: 'Доступно только Дону.' });
            if (target.id === player.id) return sendJson(res, 400, { error: 'Нельзя проверить себя.' });
            if (room.nightActions.donCheckTarget) {
              return sendJson(res, 409, { error: 'Вы уже выбрали цель для разведки этой ночью.' });
            }
            room.nightActions.donCheckTarget = target.id;
          } else if (subAction === 'doctor_heal') {
            if (player.role !== 'doctor') return sendJson(res, 403, { error: 'Доступно только Доктору.' });
            if (room.lastDoctorTarget === target.id) {
              return sendJson(res, 400, { error: 'Нельзя лечить одного и того же игрока две ночи подряд.' });
            }
            room.nightActions.doctorTarget = target.id;
          } else if (subAction === 'sheriff_check') {
            if (player.role !== 'sheriff') return sendJson(res, 403, { error: 'Доступно только Шерифу.' });
            if (target.id === player.id) return sendJson(res, 400, { error: 'Нельзя проверить самого себя.' });
            if (room.nightActions.sheriffTarget) {
              return sendJson(res, 409, { error: 'Вы уже выбрали цель для проверки этой ночью.' });
            }
            room.nightActions.sheriffTarget = target.id;
          } else {
            return sendJson(res, 400, { error: 'Неизвестное ночное действие.' });
          }

          broadcastRoom(room);
          maybeFinishNightEarly(room);
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'vote') {
          if (room.phase !== 'voting') return sendJson(res, 409, { error: 'Сейчас не голосование.' });
          if (!player.alive) return sendJson(res, 403, { error: 'Вы выбыли и не можете голосовать.' });
          const targetId = body.targetId;
          if (targetId === 'skip') {
            room.votes.set(player.id, 'skip');
          } else {
            const target = findPlayerById(room, targetId);
            if (!target || !target.alive) return sendJson(res, 400, { error: 'Выберите живого игрока.' });
            if (target.id === player.id) return sendJson(res, 400, { error: 'Нельзя голосовать против себя.' });
            room.votes.set(player.id, target.id);
          }
          broadcastRoom(room);
          maybeFinishVotingEarly(room);
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'chat') {
          const text = sanitizeText(body.text, 300);
          if (!text) return sendJson(res, 400, { error: 'Пустое сообщение.' });
          let channel = body.channel || 'all';

          if (channel === 'mafia') {
            if (!isMafiaRole(player.role)) return sendJson(res, 403, { error: 'Чат мафии недоступен.' });
            if (!player.alive && room.phase !== 'game_over') channel = 'dead';
          } else if (!player.alive && room.phase !== 'lobby' && room.phase !== 'game_over') {
            channel = 'dead';
          } else {
            if (room.phase === 'night') {
              return sendJson(res, 403, { error: 'Ночью общий чат закрыт — город спит.' });
            }
            channel = 'all';
          }

          addChatMessage(room, channel, player, text);
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true });
        }

        if (type === 'restart') {
          if (!player.isHost) return sendJson(res, 403, { error: 'Только ведущий может перезапустить комнату.' });
          resetToLobby(room);
          return sendJson(res, 200, { ok: true });
        }

        return sendJson(res, 400, { error: 'Неизвестная команда.' });
      })
      .catch(() => sendJson(res, 400, { error: 'Некорректный JSON.' }));
  }

  return sendJson(res, 404, { error: 'API endpoint not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    return handleApi(req, res, url);
  }
  return serveStatic(url.pathname, res);
});

// Cleanup inactive rooms every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.lastActivity > ROOM_IDLE_TTL_MS && room.sseClients.size === 0) {
      clearTimers(room);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000).unref();

function getLocalLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return null;
}

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLocalLanIp();
  console.log('==============================================');
  console.log('  МАФИЯ ОНЛАЙН — сервер запущен');
  console.log(`  Локально:  http://localhost:${PORT}`);
  if (lanIp) {
    console.log(`  По сети:   http://${lanIp}:${PORT}`);
  }
  console.log('==============================================');
});
