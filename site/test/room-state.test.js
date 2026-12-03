// The room flow's reducer (src/scripts/room-state.js), through the walkthroughs of the
// mock-up it was settled on (.scratch/multiplayer/proto/room-flow.html), plus the cases the
// rooms Worker added.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cleanName,
  initial,
  othersPresent,
  PROBLEMS,
  problemOf,
  reduce,
  rows,
} from '../src/scripts/room-state.js';

const run = (start, ...actions) => actions.reduce(reduce, start);
const welcome = (slot, players = []) => ({
  type: 'welcome',
  slot,
  token: 't',
  players: [...players, { slot, name: 'me' }],
  iceServers: [],
});
const status = (s) => rows(s).map((r) => (r.empty ? null : `${r.name}: ${r.status}`));

test('happy path: create, welcome into an empty room, bob joins and connects directly', () => {
  let s = run(initial({ name: 'alice' }), { type: 'create' });
  assert.equal(s.screen, 'joining');
  assert.equal(s.message, 'Creating a room…');
  s = run(s, { type: 'created', code: 'K7QF2M' }, welcome(1));
  assert.equal(s.screen, 'room');
  assert.equal(s.code, 'K7QF2M');
  assert.equal(s.slot, 1);
  assert.equal(s.me, 'alice');
  assert.match(s.message, /Share the link/);
  s = run(s, { type: 'joined', slot: 2, name: 'bob', resumed: false });
  assert.equal(s.message, 'bob joined.');
  s = run(s, { type: 'link', slot: 2, state: 'direct' });
  assert.deepEqual(status(s), ['alice: you', 'bob: connected directly', null, null]);
  assert.ok(othersPresent(s));
});

test('late joiner: a link to a room with two players goes straight in, no lobby', () => {
  let s = initial({ name: 'carol', code: 'ABC234' });
  assert.equal(s.screen, 'start');
  assert.equal(s.code, 'ABC234'); // the page shows Join instead of Create
  s = run(
    s,
    { type: 'join' },
    welcome(3, [
      { slot: 1, name: 'alice' },
      { slot: 2, name: 'bob' },
    ]),
  );
  assert.equal(s.screen, 'room');
  assert.equal(s.message, "You're in, as player 3.");
  s = run(s, { type: 'link', slot: 1, state: 'direct' }, { type: 'link', slot: 2, state: 'relay' });
  assert.deepEqual(status(s), [
    'alice: connected directly',
    'bob: connected through the relay',
    'carol: you',
    null,
  ]);
});

test('room full: an error before any VM, with a new room or play alone as the way out', () => {
  const s = run(initial({ code: 'ABC234' }), { type: 'join' }, { type: 'error', code: 'full' });
  assert.equal(s.screen, 'problem');
  assert.equal(s.problem, 'full');
  assert.deepEqual(problemOf(s.problem).actions, ['create', 'solo']);
  assert.equal(run(s, { type: 'create' }).screen, 'joining');
});

test("can't connect: the player stays in the list as can't connect, with a message", () => {
  const s = run(
    initial({ name: 'alice' }),
    { type: 'create' },
    { type: 'created', code: 'K7QF2M' },
    welcome(1),
    { type: 'joined', slot: 2, name: 'carol' },
    { type: 'joined', slot: 3, name: 'dave' },
    { type: 'link', slot: 2, state: 'relay' },
    { type: 'link', slot: 3, state: 'failed' },
  );
  assert.deepEqual(status(s), [
    'alice: you',
    'carol: connected through the relay',
    "dave: can't connect",
    null,
  ]);
  assert.match(s.message, /Can't connect to dave/);
});

test('host leaves: only "alice left."; the page knows nothing of hosts', () => {
  const s = run(
    initial({ name: 'bob', code: 'ABC234' }),
    { type: 'join' },
    welcome(2, [{ slot: 1, name: 'alice' }]),
    { type: 'link', slot: 1, state: 'direct' },
    { type: 'left', slot: 1 },
  );
  assert.equal(s.message, 'alice left.');
  assert.deepEqual(status(s), [null, 'bob: you', null, null]);
  assert.ok(!othersPresent(s));
});

test('Wi-Fi hiccup: reconnecting, then the same slot back, caught up on who came and went', () => {
  let s = run(
    initial({ name: 'alice' }),
    { type: 'create' },
    { type: 'created', code: 'K7QF2M' },
    welcome(1),
    { type: 'joined', slot: 2, name: 'bob' },
    { type: 'link', slot: 2, state: 'direct' },
    { type: 'dropped' },
  );
  assert.equal(s.signaling, 'reconnecting');
  assert.match(s.message, /Reconnecting/);
  // Meanwhile bob left and erin joined; the welcome on the resume has the room as it is.
  s = run(s, welcome(1, [{ slot: 3, name: 'erin' }]));
  assert.equal(s.signaling, 'online');
  assert.equal(s.slot, 1);
  assert.deepEqual(status(s), ['alice: you', null, 'erin: connecting…', null]);
  // A link that stayed up through the drop keeps its state.
  s = run(s, { type: 'link', slot: 3, state: 'direct' }, { type: 'dropped' });
  s = run(s, welcome(1, [{ slot: 3, name: 'erin' }]));
  assert.deepEqual(status(s), ['alice: you', null, 'erin: connected directly', null]);
});

test('away for more than a minute: resume-expired, then Join again or Play alone', () => {
  let s = run(
    initial({ name: 'alice', code: 'K7QF2M' }),
    { type: 'join' },
    welcome(1),
    { type: 'dropped' },
    { type: 'error', code: 'resume-expired' },
  );
  assert.equal(s.screen, 'problem');
  assert.deepEqual(problemOf(s.problem).actions, ['join', 'solo']);
  s = run(s, { type: 'join' });
  assert.equal(s.screen, 'joining');
  assert.equal(s.code, 'K7QF2M');
});

test('old link or outage: no-room, then Play alone works without the Worker', () => {
  let s = run(initial({ code: 'ABC234' }), { type: 'join' }, { type: 'error', code: 'no-room' });
  assert.deepEqual(problemOf(s.problem).actions, ['create', 'solo']);
  s = run(s, { type: 'solo' });
  assert.equal(s.screen, 'solo');
  assert.equal(s.code, null);
  assert.equal(run(s, { type: 'solo-closed' }).screen, 'start');
});

test('every error the Worker or the page can give has a way out', () => {
  assert.deepEqual(PROBLEMS.unavailable.actions, ['solo']);
  for (const code of ['full', 'no-room', 'room-ended', 'replaced', 'bad-name', 'bad-message']) {
    assert.ok(problemOf(code).actions.includes('solo'), code);
    assert.ok(problemOf(code).actions.includes('create'), code);
  }
  for (const code of ['rate-limited', 'vm']) {
    assert.deepEqual(problemOf(code).actions, ['retry', 'solo'], code);
  }
  // Try again repeats what failed.
  const created = run(initial(), { type: 'create' }, { type: 'error', code: 'rate-limited' });
  assert.equal(created.retry, 'create');
  const joined = run(
    initial({ code: 'ABC234' }),
    { type: 'join' },
    { type: 'error', code: 'rate-limited' },
  );
  assert.equal(joined.retry, 'join');
});

test('leaving goes back to the start screen, with no room', () => {
  const s = run(initial({ name: 'alice', code: 'K7QF2M' }), { type: 'join' }, welcome(1), {
    type: 'leave',
  });
  assert.equal(s.screen, 'start');
  assert.equal(s.code, null);
  assert.equal(s.name, 'alice');
  assert.match(s.message, /You left the room/);
});

test("the name in the Game is unique in the room: a taken name gets the player's number", () => {
  const s = run(
    initial({ name: 'bob', code: 'ABC234' }),
    { type: 'join' },
    welcome(3, [{ slot: 1, name: 'bob' }]),
  );
  assert.equal(s.me, 'bob-3');
  assert.equal(rows(s)[2].name, 'bob'); // the display name stays
});

test("names follow the Worker's rule; codes must be room codes", () => {
  assert.equal(cleanName('ali ce!'), 'alice');
  assert.equal(cleanName('a'.repeat(20)), 'a'.repeat(12));
  assert.equal(cleanName(''), 'player');
  assert.equal(initial({ code: 'abc' }).code, null);
  assert.equal(initial({ code: 'K7QF2M' }).code, 'K7QF2M');
  assert.equal(reduce(initial(), { type: 'name', name: 'x y' }).name, 'xy');
});

test('events out of place change nothing', () => {
  const start = initial();
  for (const action of [
    welcome(1),
    { type: 'joined', slot: 2, name: 'bob' },
    { type: 'left', slot: 2 },
    { type: 'link', slot: 2, state: 'direct' },
    { type: 'dropped' },
    { type: 'leave' },
    { type: 'error', code: 'full' },
    { type: 'join' }, // no code to join
  ]) {
    assert.equal(reduce(start, action), start, action.type);
  }
  const room = run(initial({ code: 'K7QF2M' }), { type: 'join' }, welcome(1));
  assert.equal(reduce(room, { type: 'create' }), room);
  assert.equal(reduce(room, { type: 'solo' }), room);
  assert.equal(reduce(room, welcome(2)), room); // a second welcome without a drop
  assert.equal(reduce(room, { type: 'joined', slot: 1, name: 'me' }), room); // our own join
  assert.equal(reduce(room, { type: 'link', slot: 1, state: null }), room);
});
