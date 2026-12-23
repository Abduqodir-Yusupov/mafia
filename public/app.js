(() => {
  'use strict';

  const i18n = window.MafiaI18n;
  const t = (key, params) => i18n.t(key, params);
  const roleInfo = (role) => i18n.roleInfo(role);
  const sysText = (key, params, fallback) => i18n.sysText(key, params, fallback);

  const STORAGE_NAME_KEY = 'mafia_player_name';
  const SESSION_ROOM_KEY = 'mafia_session_room';
  const SESSION_TOKEN_KEY = 'mafia_session_token';

  const state = {
    mode: 'detecting', // 'server' | 'p2p'
    apiBase: window.location.protocol === 'file:' ? 'http://localhost:3000' : '',
    serverOnline: false,
    roomCode: null,
    token: null,
    data: null,
    sse: null,
    serverOffsetMs: 0,
    phaseTotalSec: 30,
    lastPhaseKey: null,
    activeChatChannel: 'all',
    donMode: 'mafia_kill', // 'mafia_kill' | 'don_check'
    timerInterval: null,
    lastLobbyMsgCount: 0,
    lastGameMsgCount: 0,
    invitedRoom: ''
  };

  // ==================== ROLE SVGS ====================
  const ROLE_SVG = {
    mafia: `<svg viewBox="0 0 64 64" fill="none">
      <path d="M12 40H52" stroke="#FFFFFF" stroke-width="3.5" stroke-linecap="square"/>
      <path d="M20 40L25 18L32 23L39 18L44 40" fill="#D61F2C" stroke="#D61F2C" stroke-width="2" stroke-linejoin="round"/>
      <rect x="22" y="34" width="20" height="4" fill="#0B0B0B"/>
      <circle cx="32" cy="49" r="3" fill="#D61F2C"/>
    </svg>`,
    don: `<svg viewBox="0 0 64 64" fill="none">
      <path d="M14 26L22 32L32 16L42 32L50 26L46 46H18L14 26Z" fill="#D61F2C" stroke="#FFFFFF" stroke-width="2.5" stroke-linejoin="round"/>
      <circle cx="32" cy="14" r="3" fill="#FFFFFF"/>
      <path d="M18 52H46" stroke="#D61F2C" stroke-width="3.5"/>
    </svg>`,
    doctor: `<svg viewBox="0 0 64 64" fill="none">
      <circle cx="32" cy="32" r="24" stroke="#FFFFFF" stroke-width="3" fill="#121212"/>
      <path d="M32 18V46M18 32H46" stroke="#D61F2C" stroke-width="7" stroke-linecap="square"/>
    </svg>`,
    sheriff: `<svg viewBox="0 0 64 64" fill="none">
      <polygon points="32,8 38.5,22 54,23.5 42,33.5 45.5,49 32,41 18.5,49 22,33.5 10,23.5 25.5,22" fill="#FFFFFF" stroke="#D61F2C" stroke-width="2.5" stroke-linejoin="round"/>
      <circle cx="32" cy="32" r="5" fill="#D61F2C"/>
    </svg>`,
    citizen: `<svg viewBox="0 0 64 64" fill="none">
      <circle cx="32" cy="22" r="10" stroke="#FFFFFF" stroke-width="3"/>
      <path d="M14 50C14 40 22 34 32 34C42 34 50 40 50 50" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round"/>
      <line x1="32" y1="34" x2="32" y2="50" stroke="#D61F2C" stroke-width="3"/>
    </svg>`
  };

  function isMafiaRole(role) {
    return role === 'mafia' || role === 'don';
  }

  // ==================== DOM HELPERS ====================
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(ts) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.ceil(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function showToast(text, kind = 'info') {
    const stack = $('toastStack');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = text;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateX(14px)';
      el.style.transition = 'all 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 3200);
  }

  async function copyToClipboard(text, successMsg) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast(successMsg, 'success');
    } catch {
      showToast(t('toastCopyFail'), 'error');
    }
  }

  // ==================== API & SSE ====================
  function apiUrl(path) {
    return `${state.apiBase}${path}`;
  }

  async function checkServerConnection() {
    const candidates = window.location.protocol === 'file:'
      ? ['http://localhost:3000']
      : [''];

    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/api/health`, { method: 'GET', cache: 'no-store' });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && ct.includes('application/json')) {
          const json = await res.json().catch(() => ({}));
          if (json && json.ok === true) {
            state.apiBase = base;
            state.serverOnline = true;
            state.mode = 'server';
            $('serverAlert').classList.add('hidden');
            return true;
          }
        }
      } catch {}
    }
    // Automatically fall back to serverless P2P WebRTC mode (works on Netlify, GitHub Pages, Vercel, file://!)
    state.serverOnline = false;
    state.mode = 'p2p';
    $('serverAlert').classList.add('hidden');
    return false;
  }

  async function api(path, options = {}) {
    let res;
    try {
      res = await fetch(apiUrl(path), {
        method: options.method || 'GET',
        headers: { 'Content-Type': 'application/json' },
        body: options.body ? JSON.stringify(options.body) : undefined
      });
    } catch {
      state.serverOnline = false;
      state.mode = 'p2p';
      throw new Error(t('toastNoServer'));
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.error || `Error (${res.status})`);
    }
    return json;
  }

  async function sendAction(payload) {
    if (!state.roomCode || !state.token) return;
    if (state.mode === 'p2p' && window.MafiaP2P) {
      window.MafiaP2P.sendAction(payload);
      return;
    }
    try {
      await api(`/api/rooms/${encodeURIComponent(state.roomCode)}/action`, {
        method: 'POST',
        body: { token: state.token, ...payload }
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function saveSession(code, token) {
    state.roomCode = code;
    state.token = token;
    sessionStorage.setItem(SESSION_ROOM_KEY, code);
    sessionStorage.setItem(SESSION_TOKEN_KEY, token);
  }

  function clearSession() {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    if (window.MafiaP2P) {
      window.MafiaP2P.destroy();
    }
    state.roomCode = null;
    state.token = null;
    state.data = null;
    state.lastPhaseKey = null;
    sessionStorage.removeItem(SESSION_ROOM_KEY);
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    document.body.className = 'phase-landing';
    $('viewLanding').classList.remove('hidden');
    $('viewLobby').classList.add('hidden');
    $('viewGame').classList.add('hidden');
    $('topbarRoomPill').classList.add('hidden');
    $('btnLeaveRoom').classList.add('hidden');
    hideAllGameOverlays();
    updateUrlRoom(null);
    updateInviteHint();
  }

  function updateUrlRoom(code) {
    if (window.location.protocol === 'file:') return;
    const url = new URL(window.location.href);
    if (code) {
      url.searchParams.set('room', code);
    } else {
      url.searchParams.delete('room');
    }
    window.history.replaceState({}, '', url.toString());
  }

  function updateInviteHint() {
    const hintEl = $('inviteLinkHint');
    if (state.invitedRoom) {
      hintEl.textContent = t('inviteLinkHint', { code: state.invitedRoom });
      hintEl.classList.add('highlight');
    } else {
      hintEl.textContent = t('codeHint');
      hintEl.classList.remove('highlight');
    }
  }

  function connectSSE() {
    if (state.sse) state.sse.close();
    const url = apiUrl(`/api/rooms/${encodeURIComponent(state.roomCode)}/events?token=${encodeURIComponent(state.token)}`);
    const es = new EventSource(url);
    state.sse = es;

    es.addEventListener('state', (e) => {
      try {
        const next = JSON.parse(e.data);
        applyServerState(next);
      } catch {}
    });

    es.addEventListener('kicked', (e) => {
      let reason = t('toastKicked');
      try {
        const parsed = JSON.parse(e.data);
        if (parsed.reason) reason = t('toastKicked');
      } catch {}
      showToast(reason, 'error');
      clearSession();
    });
  }

  function applyServerState(data) {
    state.data = data;
    if (data.serverTime) {
      state.serverOffsetMs = data.serverTime - Date.now();
    }

    const phaseKey = `${data.phase}-${data.round}-${data.phaseEndsAt || 0}`;
    if (phaseKey !== state.lastPhaseKey) {
      state.lastPhaseKey = phaseKey;
      if (data.phaseEndsAt) {
        const remaining = Math.max(1, Math.round((data.phaseEndsAt - (Date.now() + state.serverOffsetMs)) / 1000));
        state.phaseTotalSec = remaining;
      }
      if (data.phase === 'night') {
        state.donMode = 'mafia_kill';
      }
      if (data.phase === 'night' && data.me.alive && data.me.isMafia) {
        state.activeChatChannel = 'mafia';
      } else if (data.phase === 'day' && state.activeChatChannel === 'mafia') {
        state.activeChatChannel = 'all';
      } else if (!data.me.alive && data.phase !== 'lobby' && data.phase !== 'game_over' && state.activeChatChannel === 'all') {
        state.activeChatChannel = 'dead';
      }
    }

    updateUrlRoom(data.code);
    $('topbarRoomPill').classList.remove('hidden');
    $('topbarRoomCode').textContent = data.code;
    $('btnLeaveRoom').classList.remove('hidden');

    if (data.phase === 'lobby') {
      document.body.className = 'phase-lobby';
      $('viewLanding').classList.add('hidden');
      $('viewLobby').classList.remove('hidden');
      $('viewGame').classList.add('hidden');
      hideAllGameOverlays();
      renderLobby(data);
    } else {
      document.body.className = `phase-${data.phase}`;
      $('viewLanding').classList.add('hidden');
      $('viewLobby').classList.add('hidden');
      $('viewGame').classList.remove('hidden');
      renderGame(data);
    }

    updateTimers();
  }

  function hideAllGameOverlays() {
    $('overlayRoleReveal').classList.add('hidden');
    $('overlayBulletin').classList.add('hidden');
    $('overlayGameOver').classList.add('hidden');
  }

  // ==================== RENDER LOBBY ====================
  function renderLobby(data) {
    const isHost = data.me.isHost;
    $('lobbyCodeDisplay').textContent = data.code;
    $('lobbyPlayerCount').textContent = `${data.players.length}/16`;

    $('btnAddBot').classList.toggle('hidden', !isHost || data.players.length >= 16);
    $('btnStartGame').classList.toggle('hidden', !isHost);
    $('waitingHostNote').classList.toggle('hidden', isHost);

    const missing = Math.max(0, 4 - data.players.length);
    if (isHost) {
      $('btnStartGame').disabled = missing > 0;
      $('startRequirementHint').textContent = missing > 0
        ? t('startNeedMore', { n: missing })
        : t('startReady', { n: data.settings.effectiveMafiaCount });
    } else {
      $('startRequirementHint').textContent = t('startGuestCount', { n: data.players.length });
    }

    const listEl = $('lobbyPlayersList');
    listEl.innerHTML = data.players.map((p) => {
      const initial = (p.name[0] || '?').toUpperCase();
      const classes = ['lobby-player-item'];
      if (p.id === data.me.id) classes.push('is-me');
      if (!p.connected) classes.push('offline');

      const avatarCls = ['avatar-circle'];
      if (p.isHost) avatarCls.push('host');
      if (p.isBot) avatarCls.push('bot');

      const tags = [];
      if (p.isHost) tags.push(`<span class="tag red">${escapeHtml(t('tagHost'))}</span>`);
      if (p.id === data.me.id) tags.push(`<span class="tag white">${escapeHtml(t('tagYou'))}</span>`);
      if (p.isBot) tags.push(`<span class="tag">${escapeHtml(t('tagBot'))}</span>`);
      if (!p.connected) tags.push(`<span class="tag">${escapeHtml(t('tagOffline'))}</span>`);

      const kickBtn = isHost && p.id !== data.me.id
        ? `<button class="icon-btn" type="button" data-kick-id="${escapeHtml(p.id)}" title="${escapeHtml(t('removePlayerTitle'))}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>`
        : '';

      return `<div class="${classes.join(' ')}">
        <div class="player-identity">
          <div class="${avatarCls.join(' ')}">${escapeHtml(initial)}</div>
          <div class="player-meta">
            <div class="player-name">${escapeHtml(p.name)}</div>
            <div class="player-tags">${tags.join('')}</div>
          </div>
        </div>
        ${kickBtn}
      </div>`;
    }).join('');

    listEl.querySelectorAll('[data-kick-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sendAction({ type: 'kick', targetId: btn.getAttribute('data-kick-id') });
      });
    });

    const modeTag = $('settingsModeTag');
    modeTag.textContent = isHost ? t('modeHost') : t('modeView');
    modeTag.classList.toggle('host', isHost);

    const s = data.settings;
    [
      $('setMafiaCount'),
      $('setUseDoctor'),
      $('setUseSheriff'),
      $('setUseDon'),
      $('setRevealRoles'),
      $('setNightTime'),
      $('setDayTime'),
      $('setVoteTime')
    ].forEach((el) => { el.disabled = !isHost; });

    if (document.activeElement !== $('setMafiaCount')) $('setMafiaCount').value = String(s.mafiaCount || 0);
    $('setUseDoctor').checked = !!s.useDoctor;
    $('setUseSheriff').checked = !!s.useSheriff;
    $('setUseDon').checked = !!s.useDon;
    $('setRevealRoles').checked = !!s.revealRolesOnDeath;
    if (document.activeElement !== $('setNightTime')) $('setNightTime').value = s.nightTime;
    if (document.activeElement !== $('setDayTime')) $('setDayTime').value = s.dayTime;
    if (document.activeElement !== $('setVoteTime')) $('setVoteTime').value = s.voteTime;

    renderChatMessages($('lobbyChatMessages'), data.messages, data.me.id, 'lobby');
  }

  // ==================== RENDER GAME ====================
  function renderGame(data) {
    const phaseLabels = {
      role_reveal: t('phaseRoleReveal'),
      night: t('phaseNight'),
      morning: t('phaseMorning'),
      day: t('phaseDay'),
      voting: t('phaseVoting'),
      game_over: t('phaseGameOver')
    };
    $('phaseBadge').textContent = phaseLabels[data.phase] || data.phase.toUpperCase();
    $('phaseRound').textContent = data.round > 0 ? t('roundLabel', { n: data.round }) : t('roundPrep');

    let progressInfo = '';
    if (data.phase === 'night' && data.nightState?.progress) {
      progressInfo = t('nightProgress', data.nightState.progress);
    } else if (data.phase === 'voting' && data.voting) {
      progressInfo = t('voteProgress', { done: data.voting.votedCount, total: data.voting.totalVoters });
    } else {
      const aliveCount = data.players.filter((p) => p.alive).length;
      progressInfo = t('aliveProgress', { alive: aliveCount, total: data.players.length });
    }
    $('phaseProgressInfo').textContent = progressInfo;

    const canRequestVote = data.phase === 'day' && data.me.alive;
    $('btnRequestVote').classList.toggle('hidden', !canRequestVote);
    if (canRequestVote) {
      $('skipVoteCounter').textContent = `${data.skipToVote.count}/${data.skipToVote.needed}`;
      $('btnRequestVote').classList.toggle('btn-outline-red', data.skipToVote.requested);
    }

    const canSkip = data.me.isHost && (data.phase === 'day' || data.phase === 'morning' || data.phase === 'role_reveal');
    $('btnSkipPhase').classList.toggle('hidden', !canSkip);
    if (canSkip) {
      $('btnSkipPhase').textContent = data.phase === 'day' ? t('startVotingBtn') : t('nextBtn');
    }

    const rInfo = roleInfo(data.me.role);
    const rSvg = ROLE_SVG[data.me.role] || ROLE_SVG.citizen;
    const strip = $('myRoleStrip');
    strip.classList.toggle('mafia-strip', !!data.me.isMafia && data.me.alive);
    strip.classList.toggle('dead-strip', !data.me.alive);
    $('myRoleIcon').innerHTML = rSvg;
    $('myRoleName').textContent = data.me.alive ? rInfo.name : `${rInfo.name} ${t('roleOutSuffix')}`;
    $('myRoleInstruction').textContent = getRoleInstruction(data);

    const showDonSwitch = data.phase === 'night' && data.me.alive && data.me.role === 'don';
    $('donModeSwitch').classList.toggle('hidden', !showDonSwitch);
    if (showDonSwitch) {
      document.querySelectorAll('[data-don-mode]').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-don-mode') === state.donMode);
      });
    }

    if (data.phase === 'night') {
      $('arenaHeading').textContent = getNightHeading(data);
    } else if (data.phase === 'voting') {
      $('arenaHeading').textContent = t('arenaVotingTitle');
    } else {
      $('arenaHeading').textContent = t('arenaTitle');
    }

    const showSkipVoteBtn = data.phase === 'voting' && data.me.alive;
    $('btnVoteSkip').classList.toggle('hidden', !showSkipVoteBtn);
    if (showSkipVoteBtn) {
      const skipCount = data.voting?.counts?.skip || 0;
      const mySkip = data.voting?.myVote === 'skip';
      $('btnVoteSkip').textContent = mySkip
        ? t('voteSkipDone', { n: skipCount })
        : (skipCount ? t('voteSkipBtnCount', { n: skipCount }) : t('voteSkipBtn'));
      $('btnVoteSkip').classList.toggle('btn-primary', mySkip);
    }

    renderPlayersArena(data);
    renderPrivateLogs(data);
    renderGameChat(data);
    renderOverlays(data);
  }

  function getNightHeading(data) {
    if (!data.me.alive) return t('nightHeadDead');
    if (data.me.role === 'don') {
      return state.donMode === 'don_check' ? t('nightHeadDonCheck') : t('nightHeadMafia');
    }
    if (data.me.role === 'mafia') return t('nightHeadMafia');
    if (data.me.role === 'doctor') return t('nightHeadDoctor');
    if (data.me.role === 'sheriff') return t('nightHeadSheriff');
    return t('nightHeadCitizen');
  }

  function getRoleInstruction(data) {
    if (!data.me.alive) return t('instDead');
    if (data.phase === 'night') {
      const ns = data.nightState;
      if (data.me.role === 'mafia') return ns?.myMafiaVote ? t('instMafiaPicked') : t('instMafiaPick');
      if (data.me.role === 'don') {
        if (state.donMode === 'don_check') return ns?.donCheckTarget ? t('instDonCheckPicked') : t('instDonCheckPick');
        return ns?.myMafiaVote ? t('instDonKillPicked') : t('instDonKillPick');
      }
      if (data.me.role === 'doctor') return ns?.doctorTarget ? t('instDoctorPicked') : t('instDoctorPick');
      if (data.me.role === 'sheriff') return ns?.sheriffTarget ? t('instSheriffPicked') : t('instSheriffPick');
      return t('instCitizenNight');
    }
    if (data.phase === 'voting') return data.voting?.myVote ? t('instVotePicked') : t('instVotePick');
    if (data.phase === 'day') return t('instDay');
    return roleInfo(data.me.role).desc;
  }

  function canTargetPlayer(data, p) {
    if (!data.me.alive || !p.alive) return { clickable: false, reason: '' };

    if (data.phase === 'voting') {
      if (p.id === data.me.id) return { clickable: false, reason: t('cantSelfVote') };
      return { clickable: true, action: 'vote' };
    }

    if (data.phase === 'night' && data.nightState) {
      const ns = data.nightState;
      if (data.me.role === 'mafia' || (data.me.role === 'don' && state.donMode === 'mafia_kill')) {
        if (p.isMafiaAlly || p.id === data.me.id) return { clickable: false, reason: t('allyLabel') };
        return { clickable: true, action: 'mafia_kill' };
      }
      if (data.me.role === 'don' && state.donMode === 'don_check') {
        if (p.id === data.me.id) return { clickable: false, reason: '' };
        if (ns.donCheckTarget) return { clickable: false, reason: t('checkAlreadyPicked') };
        return { clickable: true, action: 'don_check' };
      }
      if (data.me.role === 'doctor') {
        if (ns.lastDoctorTarget === p.id) return { clickable: false, reason: t('healedLastNight') };
        return { clickable: true, action: 'doctor_heal' };
      }
      if (data.me.role === 'sheriff') {
        if (p.id === data.me.id) return { clickable: false, reason: '' };
        if (ns.sheriffTarget) return { clickable: false, reason: t('checkAlreadyPicked') };
        return { clickable: true, action: 'sheriff_check' };
      }
    }

    return { clickable: false, reason: '' };
  }

  function renderPlayersArena(data) {
    const grid = $('gamePlayersGrid');
    const ns = data.nightState;
    const voting = data.voting;

    grid.innerHTML = data.players.map((p) => {
      const cls = ['player-card'];
      if (p.id === data.me.id) cls.push('is-me');
      if (!p.alive) cls.push('dead');
      if (p.isMafiaAlly) cls.push('mafia-ally');

      const targetInfo = canTargetPlayer(data, p);
      if (targetInfo.clickable) cls.push('clickable');
      if (targetInfo.reason && p.alive) cls.push('disabled-target');

      let subText = targetInfo.reason || '';
      let subCls = 'pcard-sub';

      if (data.phase === 'night' && ns && data.me.alive) {
        if (ns.myMafiaVote === p.id) {
          cls.push('selected-target');
          subText = t('yourShot');
          subCls += ' red';
        }
        if (data.me.isMafia) {
          const allyVoters = Object.entries(ns.mafiaVotes || {})
            .filter(([vid, tid]) => tid === p.id && vid !== data.me.id)
            .map(([vid]) => data.players.find((x) => x.id === vid)?.name)
            .filter(Boolean);
          if (allyVoters.length > 0 && !subText) {
            subText = t('allyTarget', { names: allyVoters.join(', ') });
            subCls += ' red';
          }
        }
        if (ns.donCheckTarget === p.id) {
          cls.push('selected-safe');
          subText = t('sheriffCheckTag');
          subCls += ' white';
        }
        if (ns.doctorTarget === p.id) {
          cls.push('selected-safe');
          subText = t('protectedTag');
          subCls += ' white';
        }
        if (ns.sheriffTarget === p.id) {
          cls.push('selected-safe');
          subText = t('inspectingTag');
          subCls += ' white';
        }
      }

      if (data.phase === 'voting' && voting && voting.myVote === p.id) {
        cls.push('selected-target');
        subText = t('yourVote');
        subCls += ' red';
      }

      const voteCount = data.phase === 'voting' && voting?.counts?.[p.id] ? voting.counts[p.id] : 0;
      const votePill = voteCount > 0 ? `<span class="vote-pill">${voteCount}</span>` : '';

      const badges = [];
      if (p.id === data.me.id) badges.push(`<span class="tag white">${escapeHtml(t('tagYou'))}</span>`);
      if (p.isMafiaAlly) badges.push(`<span class="tag red">${escapeHtml(roleInfo(p.role || 'mafia').name)}</span>`);
      else if (!p.alive && p.role) badges.push(`<span class="tag ${isMafiaRole(p.role) ? 'red' : ''}">${escapeHtml(roleInfo(p.role).name)}</span>`);
      if (p.isBot) badges.push(`<span class="tag">${escapeHtml(t('tagBot'))}</span>`);

      const initial = (p.name[0] || '?').toUpperCase();
      return `<button
        type="button"
        class="${cls.join(' ')}"
        data-player-id="${escapeHtml(p.id)}"
        data-action="${targetInfo.action || ''}"
        data-dead-label="${escapeHtml(t('tagDead'))}"
        ${targetInfo.clickable ? '' : 'tabindex="-1"'}
      >
        ${votePill}
        <div class="pcard-avatar">${escapeHtml(initial)}</div>
        <div class="pcard-name">${escapeHtml(p.name)}</div>
        <div class="${subCls}">${escapeHtml(subText)}</div>
        <div class="pcard-badges">${badges.join('')}</div>
      </button>`;
    }).join('');

    grid.querySelectorAll('.player-card.clickable').forEach((card) => {
      card.addEventListener('click', () => {
        const targetId = card.getAttribute('data-player-id');
        const action = card.getAttribute('data-action');
        if (!targetId || !action) return;
        if (action === 'vote') sendAction({ type: 'vote', targetId });
        else sendAction({ type: 'night_action', action, targetId });
      });
    });
  }

  function renderPrivateLogs(data) {
    const logs = data.privateLogs || [];
    const card = $('privateLogCard');
    card.classList.toggle('hidden', logs.length === 0);
    if (logs.length === 0) return;
    $('privateLogList').innerHTML = [...logs].reverse().map((l) => {
      const text = l.key ? sysText(l.key, l.params, l.text) : l.text;
      return `<li class="${escapeHtml(l.kind || 'info')}">${escapeHtml(text)}</li>`;
    }).join('');
  }

  function renderGameChat(data) {
    const showMafia = data.me.isMafia;
    const showDead = !data.me.alive || data.phase === 'game_over';

    $('tabMafiaChat').classList.toggle('hidden', !showMafia);
    $('tabDeadChat').classList.toggle('hidden', !showDead);

    if (state.activeChatChannel === 'mafia' && !showMafia) state.activeChatChannel = 'all';
    if (state.activeChatChannel === 'dead' && !showDead) state.activeChatChannel = 'all';

    document.querySelectorAll('#gameChatTabs .chat-tab').forEach((tab) => {
      tab.classList.toggle('active', tab.getAttribute('data-channel') === state.activeChatChannel);
    });

    const filtered = data.messages.filter((m) => {
      if (state.activeChatChannel === 'all') return m.channel === 'all' || m.channel === 'system';
      if (state.activeChatChannel === 'mafia') return m.channel === 'mafia';
      if (state.activeChatChannel === 'dead') return m.channel === 'dead';
      return true;
    });

    renderChatMessages($('gameChatMessages'), filtered, data.me.id, 'game');

    const input = $('gameChatInput');
    const sendBtn = $('gameChatSend');
    let locked = false;
    let placeholder = t('chatPlaceholder');

    if (state.activeChatChannel === 'all') {
      if (data.phase === 'night') {
        locked = true;
        placeholder = t('chatNightLocked');
      } else if (!data.me.alive && data.phase !== 'game_over') {
        locked = true;
        placeholder = t('chatDeadLocked');
      }
    } else if (state.activeChatChannel === 'mafia') {
      placeholder = t('chatMafiaPlaceholder');
      if (!data.me.alive && data.phase !== 'game_over') {
        locked = true;
        placeholder = t('chatMafiaDeadLocked');
      }
    } else if (state.activeChatChannel === 'dead') {
      placeholder = t('chatDeadPlaceholder');
    }

    input.disabled = locked;
    sendBtn.disabled = locked;
    input.placeholder = placeholder;
  }

  function renderChatMessages(container, messages, myId, kind) {
    const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 90;
    const prevCount = kind === 'lobby' ? state.lastLobbyMsgCount : state.lastGameMsgCount;

    container.innerHTML = messages.map((m) => {
      const cls = ['chat-msg', m.channel];
      if (m.authorId === myId) cls.push('mine');
      const author = m.channel === 'system' ? t('narratorName') : m.authorName;
      const bodyText = m.key ? sysText(m.key, m.params, m.text) : m.text;
      return `<div class="${cls.join(' ')}">
        <span class="chat-time">${formatTime(m.ts)}</span>
        <span class="chat-author">${escapeHtml(author)}:</span>
        <span>${escapeHtml(bodyText)}</span>
      </div>`;
    }).join('');

    if (messages.length !== prevCount || isNearBottom) {
      container.scrollTop = container.scrollHeight;
    }
    if (kind === 'lobby') state.lastLobbyMsgCount = messages.length;
    else state.lastGameMsgCount = messages.length;
  }

  function renderOverlays(data) {
    const showReveal = data.phase === 'role_reveal';
    $('overlayRoleReveal').classList.toggle('hidden', !showReveal);
    if (showReveal) {
      const info = roleInfo(data.me.role);
      const maf = isMafiaRole(data.me.role);
      $('revealCard').classList.toggle('mafia', maf);
      $('revealEmblem').innerHTML = ROLE_SVG[data.me.role] || ROLE_SVG.citizen;
      $('revealRoleName').textContent = info.name;
      $('revealFaction').textContent = info.faction;
      $('revealDesc').textContent = info.desc;

      const allies = data.players.filter((p) => p.isMafiaAlly);
      const alliesEl = $('revealAllies');
      if (maf && allies.length > 0) {
        alliesEl.classList.remove('hidden');
        const list = allies.map((a) => `${a.name} (${roleInfo(a.role).name})`).join(', ');
        alliesEl.textContent = t('revealAllies', { list });
      } else {
        alliesEl.classList.add('hidden');
      }
      $('btnRevealSkip').classList.toggle('hidden', !data.me.isHost);
    }

    const showBulletin = data.phase === 'morning' && !!data.morningSummary;
    $('overlayBulletin').classList.toggle('hidden', !showBulletin);
    if (showBulletin) {
      const ms = data.morningSummary;
      if (ms.fromVote) {
        $('bulletinStamp').textContent = t('bulletinVoteStamp');
        $('bulletinTitle').textContent = ms.killed
          ? t('bulletinVoteKilled', { name: ms.killed.name })
          : t('bulletinVoteNone');
        $('bulletinSubtitle').textContent = ms.key ? sysText(ms.key, ms.params, ms.text) : (ms.text || '');
      } else {
        $('bulletinStamp').textContent = t('bulletinMorningStamp', { n: ms.round });
        if (ms.killed) {
          $('bulletinTitle').textContent = t('bulletinKilledTitle', { name: ms.killed.name });
          $('bulletinSubtitle').textContent = ms.killed.role
            ? t('bulletinKilledRole', { role: roleInfo(ms.killed.role).name })
            : t('bulletinKilledHidden');
        } else if (ms.saved) {
          $('bulletinTitle').textContent = t('bulletinSavedTitle');
          $('bulletinSubtitle').textContent = t('bulletinSavedSub');
        } else {
          $('bulletinTitle').textContent = t('bulletinCalmTitle');
          $('bulletinSubtitle').textContent = t('bulletinCalmSub');
        }
      }
      $('btnBulletinSkip').classList.toggle('hidden', !data.me.isHost);
    }

    const showGameOver = data.phase === 'game_over';
    $('overlayGameOver').classList.toggle('hidden', !showGameOver);
    if (showGameOver) {
      const mafiaWin = data.winner === 'mafia';
      $('gameOverCard').classList.toggle('mafia-win', mafiaWin);
      $('gameOverTitle').textContent = mafiaWin ? t('mafiaWinTitle') : t('peaceWinTitle');
      $('gameOverReason').textContent = data.winReasonKey
        ? sysText(data.winReasonKey, null, data.winReason)
        : (data.winReason || '');

      $('gameOverRoster').innerHTML = data.players.map((p) => {
        const maf = isMafiaRole(p.role);
        return `<div class="roster-item ${maf ? 'mafia' : ''}">
          <div>
            <div class="roster-name">${escapeHtml(p.name)}</div>
            <div class="roster-status">${escapeHtml(p.alive ? t('statusAlive') : t('statusDead'))}</div>
          </div>
          <div class="roster-role">${escapeHtml(p.role ? roleInfo(p.role).name : '')}</div>
        </div>`;
      }).join('');

      $('btnRestartGame').classList.toggle('hidden', !data.me.isHost);
    }
  }

  // ==================== TIMERS ====================
  function updateTimers() {
    const data = state.data;
    if (!data || !data.phaseEndsAt) {
      $('phaseTimerNum').textContent = '--:--';
      $('phaseTimerFill').style.width = '0%';
      return;
    }
    const now = Date.now() + state.serverOffsetMs;
    const leftSec = Math.max(0, (data.phaseEndsAt - now) / 1000);
    const pct = Math.max(0, Math.min(100, (leftSec / Math.max(1, state.phaseTotalSec)) * 100));

    $('phaseTimerNum').textContent = formatCountdown(leftSec);
    $('phaseTimerNum').classList.toggle('urgent', leftSec <= 7 && leftSec > 0);
    $('phaseTimerFill').style.width = `${pct}%`;

    if (data.phase === 'role_reveal') {
      $('revealCountdown').textContent = t('revealCountdown', { n: Math.ceil(leftSec) });
    }
    if (data.phase === 'morning') {
      $('bulletinCountdown').textContent = data.morningSummary?.fromVote
        ? t('bulletinNextNight', { n: Math.ceil(leftSec) })
        : t('bulletinNextDay', { n: Math.ceil(leftSec) });
    }
  }

  // ==================== EVENT HANDLERS ====================
  function getEnteredName() {
    const raw = $('inputName').value.trim();
    if (raw) localStorage.setItem(STORAGE_NAME_KEY, raw);
    return raw;
  }

  async function handleCreateRoom() {
    const name = getEnteredName();
    if (!name) {
      showToast(t('toastEnterName'), 'error');
      $('inputName').focus();
      return;
    }
    $('btnCreateRoom').disabled = true;
    try {
      if (state.mode === 'detecting') await checkServerConnection();

      if (state.mode === 'server') {
        const res = await api('/api/rooms', { method: 'POST', body: { name } });
        saveSession(res.code, res.token);
        applyServerState(res.state);
        connectSSE();
        showToast(t('toastRoomCreated', { code: res.code }), 'success');
      } else {
        showToast(t('toastP2pCreating'), 'info');
        const res = await window.MafiaP2P.createRoom(name, {
          onState: (next) => applyServerState(next)
        });
        saveSession(res.code, res.token);
        applyServerState(res.state);
        showToast(t('toastRoomCreated', { code: res.code }), 'success');
      }
    } catch (err) {
      showToast(err?.message || t('toastP2pError'), 'error');
    } finally {
      $('btnCreateRoom').disabled = false;
    }
  }

  async function handleJoinRoom(existingCode, existingToken) {
    const code = (existingCode || $('inputRoomCode').value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!code || code.length < 4) {
      showToast(t('toastInvalidCode'), 'error');
      $('inputRoomCode').focus();
      return;
    }

    const name = existingToken ? '' : getEnteredName();
    if (!existingToken && !name) {
      showToast(t('toastEnterName'), 'error');
      $('inputName').focus();
      return;
    }

    $('btnJoinRoom').disabled = true;
    try {
      if (state.mode === 'detecting') await checkServerConnection();

      if (state.mode === 'server') {
        const res = await api(`/api/rooms/${encodeURIComponent(code)}/join`, {
          method: 'POST',
          body: { name, token: existingToken || undefined }
        });
        saveSession(res.code, res.token);
        applyServerState(res.state);
        connectSSE();
        if (!existingToken) showToast(t('toastRoomJoined', { code: res.code }), 'success');
      } else {
        if (!existingToken) showToast(t('toastP2pConnecting'), 'info');
        const res = await window.MafiaP2P.joinRoom(code, name, existingToken, {
          onState: (next) => applyServerState(next),
          onKicked: () => {
            showToast(t('toastKicked'), 'error');
            clearSession();
          },
          onHostClosed: () => {
            showToast(t('toastHostClosed'), 'error');
            clearSession();
          }
        });
        saveSession(res.code, res.token);
        applyServerState(res.state);
        if (!existingToken) showToast(t('toastRoomJoined', { code: res.code }), 'success');
      }
    } catch (err) {
      if (existingToken) clearSession();
      else showToast(err?.message || t('toastP2pError'), 'error');
    } finally {
      $('btnJoinRoom').disabled = false;
    }
  }

  function pushSettingsUpdate() {
    if (!state.data || !state.data.me.isHost || state.data.phase !== 'lobby') return;
    sendAction({
      type: 'settings',
      settings: {
        mafiaCount: Number($('setMafiaCount').value) || 0,
        useDoctor: $('setUseDoctor').checked,
        useSheriff: $('setUseSheriff').checked,
        useDon: $('setUseDon').checked,
        revealRolesOnDeath: $('setRevealRoles').checked,
        nightTime: Number($('setNightTime').value) || 30,
        dayTime: Number($('setDayTime').value) || 60,
        voteTime: Number($('setVoteTime').value) || 30
      }
    });
  }

  function rerenderActiveView() {
    i18n.applyDomTranslations();
    updateInviteHint();
    if (state.data) {
      if (state.data.phase === 'lobby') renderLobby(state.data);
      else renderGame(state.data);
      updateTimers();
    }
  }

  function bindEvents() {
    $('langSelect').addEventListener('change', (e) => {
      i18n.setLang(e.target.value);
      rerenderActiveView();
    });

    $('btnCreateRoom').addEventListener('click', handleCreateRoom);
    $('btnJoinRoom').addEventListener('click', () => handleJoinRoom());
    $('inputRoomCode').addEventListener('input', (e) => {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    });
    $('inputRoomCode').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleJoinRoom();
    });
    $('inputName').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if ($('inputRoomCode').value.trim().length >= 4) handleJoinRoom();
        else handleCreateRoom();
      }
    });

    $('btnHomeBrand').addEventListener('click', () => {
      if (!state.roomCode) return;
      if (confirm(t('confirmLeaveHome'))) sendAction({ type: 'leave' }).finally(clearSession);
    });
    $('btnLeaveRoom').addEventListener('click', () => {
      if (confirm(t('confirmLeave'))) sendAction({ type: 'leave' }).finally(clearSession);
    });
    $('btnTopCopyCode').addEventListener('click', () => {
      if (state.roomCode) copyToClipboard(state.roomCode, t('toastCodeCopied', { code: state.roomCode }));
    });
    $('btnOpenRules').addEventListener('click', () => $('overlayRules').classList.remove('hidden'));
    $('btnCloseRules').addEventListener('click', () => $('overlayRules').classList.add('hidden'));
    $('overlayRules').addEventListener('click', (e) => {
      if (e.target === $('overlayRules')) $('overlayRules').classList.add('hidden');
    });

    $('btnCopyCode').addEventListener('click', () => {
      if (state.roomCode) copyToClipboard(state.roomCode, t('toastCodeCopied', { code: state.roomCode }));
    });
    $('btnCopyLink').addEventListener('click', () => {
      if (!state.roomCode) return;
      const base = window.location.protocol === 'file:'
        ? (state.mode === 'server' && state.apiBase ? state.apiBase : window.location.href.split('?')[0])
        : window.location.origin;
      const sep = base.includes('?') ? '&' : '/?';
      const url = window.location.protocol === 'file:'
        ? `${base}?room=${encodeURIComponent(state.roomCode)}`
        : `${base}${sep}room=${encodeURIComponent(state.roomCode)}`;
      copyToClipboard(url, t('toastLinkCopied'));
    });
    $('btnRetryServer').addEventListener('click', async () => {
      const ok = await checkServerConnection();
      showToast(ok ? t('toastServerOk') : t('toastServerDown'), ok ? 'success' : 'error');
    });
    $('btnAddBot').addEventListener('click', () => sendAction({ type: 'add_bot' }));
    $('btnStartGame').addEventListener('click', () => sendAction({ type: 'start' }));

    [
      'setMafiaCount', 'setUseDoctor', 'setUseSheriff', 'setUseDon',
      'setRevealRoles', 'setNightTime', 'setDayTime', 'setVoteTime'
    ].forEach((id) => $(id).addEventListener('change', pushSettingsUpdate));

    $('lobbyChatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = $('lobbyChatInput').value.trim();
      if (!text) return;
      $('lobbyChatInput').value = '';
      sendAction({ type: 'chat', channel: 'all', text });
    });

    $('gameChatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = $('gameChatInput').value.trim();
      if (!text) return;
      $('gameChatInput').value = '';
      sendAction({ type: 'chat', channel: state.activeChatChannel, text });
    });

    document.querySelectorAll('#gameChatTabs .chat-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.activeChatChannel = tab.getAttribute('data-channel');
        if (state.data) renderGameChat(state.data);
      });
    });

    $('btnSkipPhase').addEventListener('click', () => sendAction({ type: 'skip_phase' }));
    $('btnRevealSkip').addEventListener('click', () => sendAction({ type: 'skip_phase' }));
    $('btnBulletinSkip').addEventListener('click', () => sendAction({ type: 'skip_phase' }));
    $('btnRequestVote').addEventListener('click', () => sendAction({ type: 'request_vote' }));
    $('btnVoteSkip').addEventListener('click', () => sendAction({ type: 'vote', targetId: 'skip' }));

    document.querySelectorAll('[data-don-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.donMode = btn.getAttribute('data-don-mode');
        if (state.data) renderGame(state.data);
      });
    });

    $('btnRestartGame').addEventListener('click', () => sendAction({ type: 'restart' }));
    $('btnGameOverLeave').addEventListener('click', () => sendAction({ type: 'leave' }).finally(clearSession));
  }

  function init() {
    i18n.applyDomTranslations();
    bindEvents();

    const savedName = localStorage.getItem(STORAGE_NAME_KEY);
    if (savedName) $('inputName').value = savedName;

    const params = new URLSearchParams(window.location.search);
    const invitedRoom = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (invitedRoom) {
      state.invitedRoom = invitedRoom;
      $('inputRoomCode').value = invitedRoom;
    }
    updateInviteHint();

    checkServerConnection().then((hasServer) => {
      const sessRoom = sessionStorage.getItem(SESSION_ROOM_KEY);
      const sessToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (hasServer && sessRoom && sessToken && (!invitedRoom || invitedRoom === sessRoom)) {
        handleJoinRoom(sessRoom, sessToken);
      }
    });

    state.timerInterval = setInterval(updateTimers, 250);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
