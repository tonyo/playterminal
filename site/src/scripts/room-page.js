// A multiplayer Game's page (a Game with `players`): the room flow. room-state.js decides what
// the page shows; this file does the rest: the rooms Worker (room-client.js), the
// TerminalWindow with its Lan, and the page's elements (TerminalPage.astro).
//
// - The name is remembered in localStorage; the room's resume token in sessionStorage, so a
//   reload gets the same player number back (the Worker keeps it for 60 s).
// - The room code lives in the URL fragment: /game/hunt/#K7QF2M.
// - Leave room and the window's ✖ leave the room (WebSocket close code 4000), and ask first
//   when others are in it. Closing or reloading the tab doesn't: that's a drop, kept 60 s.
import { createRoom, RoomClient } from './room-client.js';
import { CODE, initial, othersPresent, problemOf, reduce, rows } from './room-state.js';
import { TerminalWindow } from './terminal-window.js';

const NAME_KEY = 'playterminal.name';
const tokenKey = (code) => `playterminal.room.${code}`;

function storage(kind) {
  try {
    return window[kind];
  } catch {
    return null; // privacy settings: nothing is remembered
  }
}
const get = (kind, key) => storage(kind)?.getItem(key) ?? null;
function put(kind, key, value) {
  try {
    if (value == null) storage(kind)?.removeItem(key);
    else storage(kind)?.setItem(key, value);
  } catch {}
}

const LINK_CLASS = {
  you: 'room-tag-ok',
  'connected directly': 'room-tag-ok',
  'connected through the relay': 'room-tag-relay',
  "can't connect": 'room-tag-warn',
  'reconnecting…': 'room-tag-warn',
};
const ACTION_TEXT = {
  create: 'Create a new room',
  join: 'Join again',
  retry: 'Try again',
  solo: 'Play alone',
};

export function startRoomPage(game) {
  const $ = (id) => document.getElementById(id);
  const el = {
    message: $('room-message'),
    start: $('room-start'),
    name: $('room-name'),
    create: document.querySelector('[data-action="create"]'),
    join: document.querySelector('[data-action="join"]'),
    problem: $('room-problem'),
    problemText: $('room-problem-text'),
    problemActions: $('room-problem-actions'),
    inRoom: $('room-in'),
    code: $('room-code'),
    link: $('room-link'),
    copy: document.querySelector('[data-action="copy"]'),
    signaling: $('room-signaling'),
    rows: $('room-rows'),
    notice: $('room-notice'),
    status: $('status-message'),
  };
  const roomsUrl = game.roomsUrl.replace('{host}', location.hostname);
  const codeInUrl = () => {
    const code = location.hash.slice(1).toUpperCase();
    return CODE.test(code) ? code : null;
  };

  let state = initial({ name: get('localStorage', NAME_KEY) ?? undefined, code: codeInUrl() });
  let shown = null; // the message on show: the last one, until the screen changes
  let client = null;
  let win = null;

  function dispatch(action) {
    const before = state;
    state = reduce(state, action);
    if (state.message) shown = state.message;
    else if (state.screen !== before.screen) shown = null;
    render();
  }

  // --- the page's elements -------------------------------------------------------------

  function render() {
    const s = state;
    el.start.hidden = s.screen !== 'start';
    el.create.hidden = !!s.code;
    el.join.hidden = !s.code;
    el.join.textContent = s.code ? `Join room ${s.code}` : '';
    if (document.activeElement !== el.name) el.name.value = s.name;

    el.problem.hidden = s.screen !== 'problem';
    if (s.screen === 'problem') {
      const problem = problemOf(s.problem);
      el.problemText.textContent = problem.text;
      el.problemActions.replaceChildren(
        ...problem.actions.map((action) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = action === 'solo' ? 'button button-plain' : 'button';
          b.dataset.action = action;
          b.textContent = ACTION_TEXT[action];
          return b;
        }),
      );
    }

    el.inRoom.hidden = s.screen !== 'room';
    if (s.screen === 'room') {
      el.code.textContent = s.code;
      el.link.textContent = shareLink(s.code);
      el.signaling.hidden = s.signaling !== 'reconnecting';
      el.rows.replaceChildren(
        ...rows(s).map((r) => {
          const li = document.createElement('li');
          const who = document.createElement('span');
          if (r.empty) {
            li.className = 'empty';
            who.textContent = `player ${r.slot}: empty`;
            li.append(who);
            return li;
          }
          who.textContent = `player ${r.slot}: ${r.name}${r.you ? ' (you)' : ''}`;
          const tag = document.createElement('span');
          tag.className = `room-tag ${LINK_CLASS[r.status] ?? ''}`;
          tag.textContent = r.status;
          li.append(who, tag);
          return li;
        }),
      );
    }

    // Shown before Create or Join, because WebRTC shares addresses as soon as it starts.
    el.notice.hidden = !['start', 'joining', 'room'].includes(s.screen);
    el.message.hidden = !shown;
    el.message.textContent = shown ?? '';
  }

  function showStatus(text, kind) {
    el.status.classList.remove('alert-info', 'alert-danger');
    el.status.classList.add(`alert-${kind}`);
    el.status.textContent = text;
    el.status.hidden = false;
  }

  const shareLink = (code) => `${location.origin}${location.pathname}#${code}`;
  function setHash(code) {
    history.replaceState(null, '', code ? `#${code}` : location.pathname + location.search);
  }

  // --- the room ------------------------------------------------------------------------

  function connect(code) {
    put('localStorage', NAME_KEY, state.name);
    client = new RoomClient({
      url: roomsUrl,
      code,
      name: state.name,
      token: get('sessionStorage', tokenKey(code)),
      onEvent,
    });
  }

  async function create() {
    dispatch({ type: 'create' });
    put('localStorage', NAME_KEY, state.name);
    try {
      const code = await createRoom(roomsUrl);
      if (state.screen !== 'joining' || state.code) return;
      dispatch({ type: 'created', code });
      setHash(code);
      connect(code);
    } catch (err) {
      dispatch({ type: 'error', code: err.message });
    }
  }

  function join() {
    if (!state.code) return;
    dispatch({ type: 'join' });
    connect(state.code);
  }

  function onEvent(msg) {
    const lan = win?.lan;
    switch (msg.type) {
      case 'welcome': {
        put('sessionStorage', tokenKey(state.code), msg.token);
        const first = state.screen === 'joining';
        dispatch(msg);
        if (first) openRoomWindow(msg);
        else if (lan) {
          // Back after a drop: links for whoever came, none for whoever went meanwhile.
          const others = msg.players.map((p) => p.slot).filter((n) => n !== msg.slot);
          for (const n of others) if (!lan.links.has(n)) lan.add(n);
          for (const n of [...lan.links.keys()]) if (!others.includes(n)) lan.remove(n);
        }
        break;
      }
      case 'joined':
      case 'left':
        dispatch(msg);
        client?.signaling.onmessage?.(msg);
        break;
      case 'offer':
      case 'answer':
      case 'candidate':
        client?.signaling.onmessage?.(msg);
        break;
      case 'dropped':
        dispatch(msg);
        break;
      case 'error':
        if (msg.code !== 'rate-limited' && msg.code !== 'unavailable')
          put('sessionStorage', tokenKey(state.code), null);
        endRoom(false);
        dispatch(msg);
        break;
    }
  }

  function openRoomWindow(welcome) {
    const peers = welcome.players.map((p) => p.slot).filter((n) => n !== welcome.slot);
    showStatus('Loading…', 'info');
    const w = new TerminalWindow({
      base: game.v86Base,
      name: `${game.name} · ${state.me} · player ${welcome.slot}`,
      command: game.command.replaceAll('{name}', state.me),
      refreshCode: game.refreshCode,
      lan: {
        slot: welcome.slot,
        signaling: client.signaling,
        iceServers: welcome.iceServers,
        peers,
        onLink: (slot, link) => dispatch({ type: 'link', slot, state: link }),
      },
      // Under the room's rows, which stay in sight.
      below: document.getElementById('room'),
      onProgress,
      onOpen() {
        el.status.hidden = true;
      },
      onError() {
        el.status.hidden = true;
        if (win !== w) return;
        win = null;
        endRoom(true);
        dispatch({ type: 'error', code: 'vm' });
      },
      beforeClose: () => confirmLeave(),
      onClose() {
        if (win === w) leave(false); // ✖, already confirmed
      },
    });
    win = w;
  }

  function onProgress(e) {
    if (e.lengthComputable && e.total) {
      showStatus(`Loading… ${Math.floor((100 * e.loaded) / e.total)}%`, 'info');
    }
  }

  function confirmLeave() {
    return (
      !othersPresent(state) ||
      window.confirm('Leave the room? Your VM closes and your place goes to someone else.')
    );
  }

  // Leave room, or the window's ✖.
  function leave(ask = true) {
    if (state.screen !== 'room' || (ask && !confirmLeave())) return;
    put('sessionStorage', tokenKey(state.code), null);
    endRoom(true);
    setHash(null);
    dispatch({ type: 'leave' });
  }

  // Close the WebSocket (with 4000 when leaving on purpose) and the VM.
  function endRoom(leaving) {
    if (leaving) client?.leave();
    else client?.finish();
    client = null;
    const w = win;
    win = null;
    w?.close();
    el.status.hidden = true;
  }

  // --- alone ---------------------------------------------------------------------------

  function solo() {
    if (state.code) setHash(null);
    dispatch({ type: 'solo' });
    put('localStorage', NAME_KEY, state.name);
    showStatus('Loading…', 'info');
    const w = new TerminalWindow({
      base: game.v86Base,
      name: game.name,
      // No network: the Game's own server listens on loopback.
      command: `ip link set lo up; ${game.command.replaceAll('{name}', state.name)}`,
      refreshCode: game.refreshCode,
      onProgress,
      onOpen() {
        el.status.hidden = true;
      },
      onError() {
        showStatus('Something went wrong. Try again in a few minutes.', 'danger');
      },
      onClose() {
        if (win === w) win = null;
        dispatch({ type: 'solo-closed' });
      },
    });
    win = w;
  }

  // --- events --------------------------------------------------------------------------

  document.getElementById('room').addEventListener('click', (e) => {
    const action = e.target.closest('button[data-action]')?.dataset.action;
    if (action === 'create') create();
    else if (action === 'join') join();
    else if (action === 'solo') solo();
    else if (action === 'leave') leave();
    else if (action === 'retry') (state.retry === 'create' ? create : join)();
    else if (action === 'copy') copyLink();
  });

  el.name.addEventListener('input', () => {
    const clean = el.name.value.replace(/[^A-Za-z0-9_-]/g, '');
    if (clean !== el.name.value) el.name.value = clean;
  });
  el.name.addEventListener('change', () => dispatch({ type: 'name', name: el.name.value }));
  el.name.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    dispatch({ type: 'name', name: el.name.value });
    (state.code ? join : create)();
  });

  async function copyLink() {
    const link = shareLink(state.code);
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // No clipboard API (a page over plain HTTP): copy a selection the old way, and if
      // that fails too, leave the link selected for Ctrl-C.
      getSelection().selectAllChildren(el.link);
      if (!document.execCommand('copy')) return;
      getSelection().removeAllRanges();
    }
    el.copy.textContent = 'Copied';
    setTimeout(() => {
      el.copy.textContent = 'Copy link';
    }, 1500);
  }

  // A room link pasted into this tab while not in a room.
  window.addEventListener('hashchange', () => {
    const code = codeInUrl();
    if (code && code !== state.code && (state.screen === 'start' || state.screen === 'problem')) {
      dispatch({ type: 'open', code });
      if (get('sessionStorage', tokenKey(code))) join();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (othersPresent(state)) e.preventDefault();
  });

  render();
  // A reload in a room: back in with the resume token, without asking again.
  if (state.code && get('sessionStorage', tokenKey(state.code))) join();
}
