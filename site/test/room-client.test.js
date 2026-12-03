// The page's side of the rooms Worker (src/scripts/room-client.js), with a fake WebSocket.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoom, LEAVE, PING_MS, RESUME_MS, RoomClient } from '../src/scripts/room-client.js';

class FakeSocket {
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    this.closed = null;
    FakeSocket.all.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close(code, reason) {
    this.closed = { code, reason };
  }
  // the Worker's side
  receive(msg) {
    this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
}

function client(options = {}) {
  FakeSocket.all = [];
  const events = [];
  const c = new RoomClient({
    url: 'https://rooms.example',
    code: 'K7QF2M',
    name: 'alice',
    onEvent: (msg) => events.push(msg),
    WebSocket: FakeSocket,
    ...options,
  });
  return { c, events, ws: () => FakeSocket.all.at(-1) };
}
const WELCOME = { type: 'welcome', slot: 1, token: 'tok', players: [], iceServers: [] };

test('createRoom: the code, or rate-limited or unavailable', async () => {
  const reply = (status, body) => async () => ({ status, json: async () => body });
  assert.equal(await createRoom('https://r', reply(201, { code: 'K7QF2M' })), 'K7QF2M');
  await assert.rejects(createRoom('https://r', reply(429, {})), /rate-limited/);
  await assert.rejects(createRoom('https://r', reply(503, {})), /unavailable/);
  await assert.rejects(
    createRoom('https://r', async () => {
      throw new TypeError('offline');
    }),
    /unavailable/,
  );
});

test('joins over wss with the name, and the resume token when there is one', () => {
  assert.equal(client().ws().url, 'wss://rooms.example/rooms/K7QF2M?name=alice');
  assert.equal(
    client({ url: 'http://localhost:8788', token: 'abc' }).ws().url,
    'ws://localhost:8788/rooms/K7QF2M?name=alice&resume=abc',
  );
});

test("passes the Worker's messages on, and sends Lan's through signaling", () => {
  const { c, events, ws } = client();
  ws().receive(WELCOME);
  ws().receive({ type: 'joined', slot: 2, name: 'bob', resumed: false });
  ws().receive('pong');
  ws().receive('not json');
  assert.deepEqual(
    events.map((e) => e.type),
    ['welcome', 'joined'],
  );
  c.signaling.send({ type: 'offer', to: 2, cid: 'x', sdp: {} });
  assert.deepEqual(JSON.parse(ws().sent[0]), { type: 'offer', to: 2, cid: 'x', sdp: {} });
  c.finish(); // stops the ping timer
});

test('pings every 30 s to keep the WebSocket open', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { c, ws } = client();
  ws().receive(WELCOME);
  t.mock.timers.tick(PING_MS * 2);
  assert.deepEqual(ws().sent, ['ping', 'ping']);
  c.leave();
  t.mock.timers.tick(PING_MS);
  assert.deepEqual(ws().sent, ['ping', 'ping']);
});

test('leaving closes with 4000, and nothing comes after', () => {
  const { c, events, ws } = client();
  ws().receive(WELCOME);
  const socket = ws();
  c.leave();
  assert.deepEqual(socket.closed, { code: LEAVE, reason: 'leave' });
  socket.receive({ type: 'joined', slot: 2, name: 'bob' });
  assert.equal(events.length, 1);
});

test('a close before any welcome is unavailable, with no retry', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { events, ws } = client();
  ws().drop();
  t.mock.timers.tick(RESUME_MS);
  assert.deepEqual(events, [{ type: 'error', code: 'unavailable' }]);
  assert.equal(FakeSocket.all.length, 1);
});

test("the Worker's error ends the client: no reconnect after its close", (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { events, ws } = client();
  ws().receive({ type: 'error', code: 'full' });
  ws().drop();
  t.mock.timers.tick(RESUME_MS);
  assert.deepEqual(events, [{ type: 'error', code: 'full' }]);
  assert.equal(FakeSocket.all.length, 1);
});

test('a drop after the welcome: dropped, then back in with the resume token', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const { c, events, ws } = client();
  ws().receive(WELCOME);
  ws().drop();
  assert.equal(events.at(-1).type, 'dropped');
  c.signaling.send({ type: 'candidate', to: 2 }); // lost, not thrown
  t.mock.timers.tick(1000);
  assert.equal(ws().url, 'wss://rooms.example/rooms/K7QF2M?name=alice&resume=tok');
  ws().drop(); // the first try fails too: one 'dropped' only
  t.mock.timers.tick(2000);
  assert.equal(FakeSocket.all.length, 3);
  ws().receive({ ...WELCOME, token: 'tok' });
  assert.deepEqual(
    events.map((e) => e.type),
    ['welcome', 'dropped', 'welcome'],
  );
  // A later drop starts over: dropped again, and the retries from 1 s.
  ws().drop();
  t.mock.timers.tick(1000);
  assert.equal(FakeSocket.all.length, 4);
});

test('no way back within 60 s: resume-expired', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const { events, ws } = client();
  ws().receive(WELCOME);
  ws().drop();
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(15_000);
    ws().drop();
  }
  assert.deepEqual(events.at(-1), { type: 'error', code: 'resume-expired' });
  assert.equal(events.filter((e) => e.type === 'error').length, 1);
  const tries = FakeSocket.all.length;
  t.mock.timers.tick(RESUME_MS);
  assert.equal(FakeSocket.all.length, tries);
});

test('the resume refused (the slot was freed): its error, no more tries', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const { events, ws } = client();
  ws().receive(WELCOME);
  ws().drop();
  t.mock.timers.tick(1000);
  ws().receive({ type: 'error', code: 'resume-expired' });
  ws().drop();
  t.mock.timers.tick(RESUME_MS);
  assert.deepEqual(events.at(-1), { type: 'error', code: 'resume-expired' });
  assert.equal(FakeSocket.all.length, 2);
});
