/**
 * One player's view of a multiplayer Game's room: what the page shows, as a pure reducer.
 * The page (room-page.js) feeds it the player's clicks, the rooms Worker's messages
 * (rooms/README.md) and the links' states (lan.js), and renders the result; it does the side
 * effects (the WebSocket, the TerminalWindow) itself.
 *
 * Drop in: there's no Start button. The player's VM starts as soon as the Worker's welcome
 * arrives, and other players appear whenever they arrive.
 *
 * Screens:
 *   start    the name field; "Create a room" (or "Join" when the URL names a room) and
 *            "Play alone"; the IP notice
 *   joining  waiting for the Worker
 *   room     the room code, the 4 rows, Leave room; the VM runs
 *   problem  an error, with its ways out (PROBLEMS)
 *   solo     the Game alone, with no room and no network
 */

export const MAX_PLAYERS = 4;
// The rooms Worker's display names (rooms/rules.mjs) and room codes.
export const NAME = /^[A-Za-z0-9_-]{1,12}$/;
export const CODE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;

// What each link state (lan.js) reads as in a player's row.
export const LINK_TEXT = {
  connecting: 'connecting…',
  direct: 'connected directly',
  relay: 'connected through the relay',
  reconnecting: 'reconnecting…',
  failed: "can't connect",
};

// Each error, with its ways out: 'create' (a new room), 'join' (this room again), 'solo'.
export const PROBLEMS = {
  full: {
    text: `This room is full: it takes ${MAX_PLAYERS} players.`,
    actions: ['create', 'solo'],
  },
  'no-room': {
    text: 'This room has ended, or the link is wrong. Rooms end 10 minutes after everyone leaves.',
    actions: ['create', 'solo'],
  },
  'room-ended': {
    text: 'This room has ended: rooms last 6 hours.',
    actions: ['create', 'solo'],
  },
  unavailable: {
    text: 'Multiplayer is unavailable right now. Try again later, or play alone.',
    actions: ['solo'],
  },
  'resume-expired': {
    text: 'You were disconnected for more than a minute, so you left the room. Your VM is closed.',
    actions: ['join', 'solo'],
  },
  replaced: {
    text: 'You joined this room again from another tab or window, so this one left it.',
    actions: ['create', 'solo'],
  },
  'rate-limited': {
    text: 'Too many rooms or joins from your network. Wait a minute and try again.',
    actions: ['retry', 'solo'],
  },
  vm: {
    text: 'Something went wrong. Try again in a few minutes.',
    actions: ['retry', 'solo'],
  },
};
// Anything else the Worker may say (bad-name, bad-message: the page's own bugs).
const OTHER_PROBLEM = {
  text: 'Something went wrong with the room. Try a new one.',
  actions: ['create', 'solo'],
};

export const problemOf = (code) => PROBLEMS[code] ?? OTHER_PROBLEM;

// The Worker's rule for names; anything else becomes "player".
export function cleanName(name) {
  const clean = String(name ?? '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 12);
  return clean || 'player';
}

export function initial({ name = 'player', code = null } = {}) {
  return {
    screen: 'start',
    name: cleanName(name),
    code: CODE.test(code ?? '') ? code : null,
    slot: null,
    me: null, // the name in the Game: the display name, made unique in the room
    players: [], // the others: { slot, name, link }
    signaling: 'online', // or 'reconnecting', while the WebSocket to the Worker is down
    problem: null,
    retry: null, // what 'retry' does: 'create' or 'join'
    message: null, // the last thing that happened, for the player
  };
}

const sorted = (players) => [...players].sort((a, b) => a.slot - b.slot);

export function reduce(state, action) {
  const s = { ...state, players: state.players.map((p) => ({ ...p })), message: null };
  const other = (slot) => s.players.find((p) => p.slot === slot);
  switch (action.type) {
    // the player
    case 'name':
      if (s.screen !== 'start' && s.screen !== 'problem') return state;
      s.name = cleanName(action.name);
      return s;
    case 'open': // a link to a room, opened while not in one
      if (s.screen !== 'start' && s.screen !== 'problem') return state;
      return { ...initial({ name: s.name, code: action.code }) };
    case 'create':
      if (s.screen !== 'start' && s.screen !== 'problem') return state;
      return {
        ...initial({ name: s.name }),
        screen: 'joining',
        retry: 'create',
        message: 'Creating a room…',
      };
    case 'created':
      if (s.screen !== 'joining' || s.code) return state;
      s.code = action.code;
      return s;
    case 'join':
      if ((s.screen !== 'start' && s.screen !== 'problem') || !s.code) return state;
      return {
        ...initial({ name: s.name, code: s.code }),
        screen: 'joining',
        retry: 'join',
        message: `Joining room ${s.code}…`,
      };
    case 'solo':
      if (s.screen !== 'start' && s.screen !== 'problem') return state;
      return { ...initial({ name: s.name }), screen: 'solo' };
    case 'solo-closed':
      if (s.screen !== 'solo') return state;
      return initial({ name: s.name });
    case 'leave':
      if (s.screen !== 'room') return state;
      return { ...initial({ name: s.name }), message: 'You left the room. Your VM is closed.' };

    // the rooms Worker
    case 'welcome': {
      const others = action.players.filter((p) => p.slot !== action.slot);
      if (s.screen === 'joining') {
        s.screen = 'room';
        s.slot = action.slot;
        // The Worker doesn't make names unique; the Game needs them to be.
        s.me = others.some((p) => p.name === s.name) ? `${s.name}-${action.slot}` : s.name;
        s.players = sorted(others.map((p) => ({ slot: p.slot, name: p.name, link: 'connecting' })));
        s.message = others.length
          ? `You're in, as player ${action.slot}.`
          : "You're in. Share the link: others can join any time.";
        return s;
      }
      if (s.screen === 'room' && s.signaling === 'reconnecting') {
        // Back after a drop, with the same slot: catch up on who came and went meanwhile.
        s.signaling = 'online';
        s.players = sorted(
          others.map((p) => ({
            slot: p.slot,
            name: p.name,
            link: other(p.slot)?.link ?? 'connecting',
          })),
        );
        s.message = 'Reconnected to the room.';
        return s;
      }
      return state;
    }
    case 'joined': {
      if (s.screen !== 'room' || action.slot === s.slot) return state;
      const known = other(action.slot);
      s.players = sorted([
        ...s.players.filter((p) => p.slot !== action.slot),
        { slot: action.slot, name: action.name, link: 'connecting' },
      ]);
      s.message = known || action.resumed ? `${action.name} is back.` : `${action.name} joined.`;
      return s;
    }
    case 'left': {
      const p = other(action.slot);
      if (s.screen !== 'room' || !p) return state;
      s.players = s.players.filter((q) => q.slot !== action.slot);
      s.message = `${p.name} left.`;
      return s;
    }
    case 'dropped': // the WebSocket to the Worker closed; the page is reconnecting
      if (s.screen !== 'room') return state;
      s.signaling = 'reconnecting';
      s.message =
        'Lost the connection to the room. Reconnecting (your place is kept for a minute)… Players already connected keep playing.';
      return s;
    case 'error':
      if (s.screen !== 'joining' && s.screen !== 'room') return state;
      return {
        ...initial({ name: s.name, code: s.code }),
        screen: 'problem',
        problem: action.code,
        retry: s.retry ?? 'join',
      };

    // the links to the other players (lan.js)
    case 'link': {
      const p = other(action.slot);
      if (s.screen !== 'room' || !p || !action.state || p.link === action.state) return state;
      p.link = action.state;
      if (action.state === 'failed')
        s.message = `Can't connect to ${p.name}, even through the relay. You can play on with the others.`;
      return s;
    }
  }
  return state;
}

// The room's 4 rows, by slot: you, the others, and empty places.
export function rows(state) {
  const out = [];
  for (let slot = 1; slot <= MAX_PLAYERS; slot++) {
    if (slot === state.slot) out.push({ slot, name: state.name, you: true, status: 'you' });
    else {
      const p = state.players.find((q) => q.slot === slot);
      out.push(p ? { slot, name: p.name, status: LINK_TEXT[p.link] } : { slot, empty: true });
    }
  }
  return out;
}

// Somebody else is in the room: leaving asks first.
export const othersPresent = (state) => state.screen === 'room' && state.players.length > 0;
