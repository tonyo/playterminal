// The LAN module (src/scripts/lan.js): switching on hand-built frames, and the links'
// life cycle over a fake RTCPeerConnection. The real WebRTC runs in test/browser/lan.drive.js.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import {
  CONNECT_MS,
  Lan,
  MAX_BUFFERED,
  macOf,
  RETRY_MS,
  setupLine,
  slotOf,
} from '../src/scripts/lan.js';

// --- fakes -----------------------------------------------------------------------------

class FakeChannel {
  readyState = 'connecting';
  bufferedAmount = 0;
  sent = [];
  send(frame) {
    this.sent.push(frame);
  }
  open() {
    this.readyState = 'open';
    this.onopen?.();
  }
  close() {
    this.readyState = 'closed';
    this.onclose?.();
  }
}

let pcs;
class FakePC {
  connectionState = 'new';
  remote = null;
  candidates = [];
  closed = false;
  relay = false;
  constructor(config) {
    this.config = config;
    pcs.push(this);
  }
  createDataChannel(label, options) {
    this.channel = Object.assign(new FakeChannel(), { label, options });
    return this.channel;
  }
  async setLocalDescription() {
    const type = this.remote ? 'answer' : 'offer';
    this.localDescription = { toJSON: () => ({ type, sdp: `${type}-sdp` }) };
  }
  async setRemoteDescription(sdp) {
    this.remote = sdp;
  }
  async addIceCandidate(c) {
    this.candidates.push(c);
  }
  async getStats() {
    const type = this.relay ? 'relay' : 'host';
    return new Map([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
      ['l', { type: 'local-candidate', candidateType: type }],
      ['r', { type: 'remote-candidate', candidateType: 'srflx' }],
    ]);
  }
  fail() {
    this.connectionState = 'failed';
    this.onconnectionstatechange?.();
  }
  close() {
    this.closed = true;
    this.channel.readyState = 'closed';
  }
}

function fakeEmulator() {
  const listeners = {};
  return {
    received: [],
    add_listener: (name, fn) => {
      listeners[name] = fn;
    },
    remove_listener: (name, fn) => {
      if (listeners[name] === fn) delete listeners[name];
    },
    listeners,
    bus: {
      send(name, data) {
        this.owner.received.push([name, data]);
      },
    },
  };
}

let signaled;
let states;
let made = []; // every test's Lans, closed after it (their connection deadlines are timers)
function makeLan(slot, peers = [], options = {}) {
  const emulator = fakeEmulator();
  emulator.bus.owner = emulator;
  const signaling = { send: (msg) => signaled.push(msg) };
  const lan = new Lan({
    slot,
    emulator,
    signaling,
    peers,
    iceServers: [{ urls: 'stun:example' }],
    onLink: (s, state) => states.push([s, state]),
    RTCPeerConnection: FakePC,
    ...options,
  });
  made.push(lan);
  return { lan, emulator, signaling };
}

const tick = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  pcs = [];
  signaled = [];
  states = [];
});

afterEach(() => {
  for (const lan of made) lan.close();
  made = [];
});

// A frame to `dst` (bytes or a slot), from slot 1.
const frame = (dst, len = 60) => {
  const f = new Uint8Array(len);
  f.set(typeof dst === 'number' ? [2, 0, 0, 0, 0, dst] : dst);
  f.set([2, 0, 0, 0, 0, 1], 6);
  return f;
};
const BROADCAST = [255, 255, 255, 255, 255, 255];
const MULTICAST = [0x01, 0x00, 0x5e, 0x00, 0x00, 0xfb];

// Player 3 with open links to 1 and 2 (it offered to both), and 4 still connecting.
async function connected() {
  const t = makeLan(3, [1, 2, 4]);
  await tick();
  for (const pc of pcs.slice(0, 2)) pc.channel.open();
  await tick();
  return t;
}

// --- the guest's side ------------------------------------------------------------------

test('slot n has MAC 02:00:00:00:00:0n and IP 10.0.0.n', () => {
  assert.equal(macOf(3), '02:00:00:00:00:03');
  const line = setupLine(3);
  assert.match(line, /ip link set eth0 address 02:00:00:00:00:03/);
  assert.match(line, /ip addr add 10\.0\.0\.3\/24 brd \+ dev eth0/);
  assert.match(line, /ip link set lo up/);
  assert.match(line, /hostname p3; echo 10\.0\.0\.3 p3 >> \/etc\/hosts/);
  assert.ok(!line.includes('\n'));
});

test('slotOf reads a player slot from a destination MAC address', () => {
  assert.equal(slotOf(frame(1)), 1);
  assert.equal(slotOf(frame(4)), 4);
  assert.equal(slotOf(frame(5)), 0);
  assert.equal(slotOf(frame(0)), 0);
  assert.equal(slotOf(frame([2, 0, 0, 0, 1, 1])), 0);
  assert.equal(slotOf(frame([0x52, 0x54, 0, 0x12, 0x34, 0x56])), 0);
});

// --- switching -------------------------------------------------------------------------

test('a broadcast or multicast goes to every open link', async () => {
  const { lan, emulator } = await connected();
  emulator.listeners['net0-send'](frame(BROADCAST));
  emulator.listeners['net0-send'](frame(MULTICAST));
  assert.equal(pcs[0].channel.sent.length, 2);
  assert.equal(pcs[1].channel.sent.length, 2);
  assert.equal(lan.stats.sent, 4);
  assert.equal(lan.stats.notOpen, 2); // player 4's link, twice
});

test("a frame for a player goes to that player's link only", async () => {
  const { lan } = await connected();
  const f = frame(2);
  lan.send(f);
  assert.deepEqual(pcs[1].channel.sent, [f]);
  assert.equal(pcs[0].channel.sent.length, 0);
});

test('a frame for its own slot, or an unknown address, is dropped', async () => {
  const { lan } = await connected();
  lan.send(frame(3));
  lan.send(frame([0x52, 0x54, 0, 0x12, 0x34, 0x56]));
  lan.send(frame(5));
  assert.equal(lan.stats.unknown, 3);
  assert.equal(lan.stats.sent, 0);
});

test("a frame for a link that isn't open is dropped, not queued", async () => {
  const { lan } = await connected();
  lan.send(frame(4));
  assert.equal(lan.stats.notOpen, 1);
  assert.equal(pcs.length, 2); // 3 waits for 4's offer
  lan.handle({ type: 'offer', from: 4, cid: 'x', sdp: { type: 'offer' } });
  await tick();
  pcs[2].channel.open();
  await tick();
  assert.equal(pcs[2].channel.sent.length, 0); // nothing queued from before
  lan.send(frame(4));
  assert.equal(pcs[2].channel.sent.length, 1);
});

test('a frame is dropped while over 1 MiB waits on the link', async () => {
  const { lan } = await connected();
  pcs[0].channel.bufferedAmount = MAX_BUFFERED;
  lan.send(frame(1));
  assert.equal(pcs[0].channel.sent.length, 1);
  pcs[0].channel.bufferedAmount = MAX_BUFFERED + 1;
  lan.send(frame(1));
  assert.equal(pcs[0].channel.sent.length, 1);
  assert.equal(lan.stats.overBuffered, 1);
});

test("a frame from a peer goes to the guest's network card", async () => {
  const { emulator } = await connected();
  const data = frame(3).buffer;
  pcs[0].channel.onmessage({ data });
  assert.equal(emulator.received.length, 1);
  assert.equal(emulator.received[0][0], 'net0-receive');
  assert.deepEqual(emulator.received[0][1], new Uint8Array(data));
});

test("a frame without its sender's MAC address as the source is dropped", async () => {
  const { lan, emulator } = await connected();
  const from = (src, dst = 3) => {
    const f = frame(dst);
    f.set(src, 6);
    return f.buffer;
  };
  // On player 1's channel: from 1, to 3 or to everyone, goes in.
  pcs[0].channel.onmessage({ data: from([2, 0, 0, 0, 0, 1]) });
  pcs[0].channel.onmessage({ data: from([2, 0, 0, 0, 0, 1], BROADCAST) });
  // Passing as player 2, as the guest's own address, as an outside card, or too short: not.
  pcs[0].channel.onmessage({ data: from([2, 0, 0, 0, 0, 2]) });
  pcs[0].channel.onmessage({ data: from([2, 0, 0, 0, 0, 3]) });
  pcs[0].channel.onmessage({ data: from([0x52, 0x54, 0, 0x12, 0x34, 0x56]) });
  pcs[0].channel.onmessage({ data: new Uint8Array([2, 0, 0, 0, 0, 3, 2, 0, 0, 0, 0, 1]).buffer });
  // Player 2's own frames, on player 2's channel, go in.
  pcs[1].channel.onmessage({ data: from([2, 0, 0, 0, 0, 2]) });
  assert.equal(emulator.received.length, 3);
  assert.equal(lan.stats.received, 3);
  assert.equal(lan.stats.wrongSender, 4);
});

// --- links -----------------------------------------------------------------------------

test('the higher slot offers, on a negotiated unordered channel without retransmits', async () => {
  makeLan(3, [1, 4]);
  await tick();
  assert.equal(pcs.length, 1); // to 1; 4 offers to 3
  assert.deepEqual(pcs[0].config, { iceServers: [{ urls: 'stun:example' }] });
  assert.deepEqual(pcs[0].channel.options, {
    negotiated: true,
    id: 0,
    ordered: false,
    maxRetransmits: 0,
  });
  assert.equal(pcs[0].channel.binaryType, 'arraybuffer');
  assert.equal(signaled.length, 1);
  assert.equal(signaled[0].type, 'offer');
  assert.equal(signaled[0].to, 1);
  assert.match(signaled[0].cid, /^\w+$/);
  assert.deepEqual(states, [
    [1, 'connecting'],
    [4, 'connecting'],
  ]);
});

test('the lower slot answers an offer, and candidates go both ways with the cid', async () => {
  const { lan } = makeLan(1, [3]);
  lan.handle({ type: 'offer', from: 3, cid: 'c1', sdp: { type: 'offer', sdp: 'o' } });
  await tick();
  assert.deepEqual(pcs[0].remote, { type: 'offer', sdp: 'o' });
  assert.deepEqual(signaled, [
    { type: 'answer', to: 3, cid: 'c1', sdp: { type: 'answer', sdp: 'answer-sdp' } },
  ]);
  pcs[0].onicecandidate({ candidate: { toJSON: () => ({ candidate: 'mine' }) } });
  assert.deepEqual(signaled[1], {
    type: 'candidate',
    to: 3,
    cid: 'c1',
    candidate: { candidate: 'mine' },
  });
  lan.handle({ type: 'candidate', from: 3, cid: 'c1', candidate: { candidate: 'theirs' } });
  lan.handle({ type: 'candidate', from: 3, cid: 'old', candidate: { candidate: 'stale' } });
  await tick();
  assert.deepEqual(pcs[0].candidates, [{ candidate: 'theirs' }]);
});

test('the offerer applies the answer for its current connection only', async () => {
  const { lan } = makeLan(2, [1]);
  await tick();
  const cid = signaled[0].cid;
  lan.handle({ type: 'answer', from: 1, cid: 'old', sdp: { type: 'answer', sdp: 'x' } });
  await tick();
  assert.equal(pcs[0].remote, null);
  lan.handle({ type: 'answer', from: 1, cid, sdp: { type: 'answer', sdp: 'a' } });
  await tick();
  assert.deepEqual(pcs[0].remote, { type: 'answer', sdp: 'a' });
});

test('an open link reports direct or relay, from the selected candidate pair', async () => {
  makeLan(2, [1]);
  await tick();
  pcs[0].channel.open();
  await tick();
  assert.deepEqual(states.at(-1), [1, 'direct']);
  const t = makeLan(3, [1]);
  await tick();
  pcs[1].relay = true;
  pcs[1].channel.open();
  await tick();
  assert.deepEqual(states.at(-1), [1, 'relay']);
  t.lan.close();
});

test('settled once every link is open or failed; whenSettled also gives up after a timeout', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { lan } = makeLan(4, [1, 2]);
    await tick();
    assert.equal(lan.settled(), false);
    let done = false;
    lan.whenSettled(15000).then(() => {
      done = true;
    });
    pcs[0].channel.open();
    await tick();
    assert.equal(done, false);
    pcs[1].fail(); // reconnecting after 1 s
    mock.timers.tick(RETRY_MS);
    await tick();
    pcs[2].fail(); // the one retry failed too
    await tick();
    assert.deepEqual(states.at(-1), [2, 'failed']);
    assert.equal(done, true);

    const other = makeLan(4, [3]);
    await tick();
    let gaveUp = false;
    other.lan.whenSettled(15000).then(() => {
      gaveUp = true;
    });
    mock.timers.tick(14999);
    await tick();
    assert.equal(gaveUp, false);
    mock.timers.tick(1);
    await tick();
    assert.equal(gaveUp, true);
    assert.equal(makeLan(1).lan.settled(), true); // alone in the room
  } finally {
    mock.timers.reset();
  }
});

test('when an open channel closes, the higher slot opens a new connection after 1 s', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { lan } = makeLan(2, [1]);
    await tick();
    pcs[0].channel.open();
    await tick();
    pcs[0].channel.close();
    assert.deepEqual(states.at(-1), [1, 'reconnecting']);
    mock.timers.tick(RETRY_MS - 1);
    assert.equal(pcs.length, 1);
    mock.timers.tick(1);
    await tick();
    assert.equal(pcs.length, 2);
    assert.ok(pcs[0].closed);
    const offers = signaled.filter((m) => m.type === 'offer');
    assert.equal(offers.length, 2);
    assert.notEqual(offers[0].cid, offers[1].cid);
    // It opens: the retry budget is back, so a later close retries again.
    pcs[1].channel.open();
    await tick();
    assert.deepEqual(states.at(-1), [1, 'direct']);
    pcs[1].channel.close();
    mock.timers.tick(RETRY_MS);
    await tick();
    assert.equal(pcs.length, 3);
    assert.equal(lan.links.get(1).state, 'reconnecting');
  } finally {
    mock.timers.reset();
  }
});

test("a connection that doesn't open in time counts as failed: the higher slot retries once", async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { lan } = makeLan(2, [1]);
    await tick();
    // The answer never comes.
    mock.timers.tick(CONNECT_MS - 1);
    assert.equal(lan.links.get(1).state, 'connecting');
    mock.timers.tick(1);
    assert.deepEqual(states.at(-1), [1, 'reconnecting']);
    mock.timers.tick(RETRY_MS);
    await tick();
    assert.equal(pcs.length, 2);
    assert.equal(signaled.filter((m) => m.type === 'offer').length, 2);
    // The retry doesn't open either: failed, and nothing more.
    mock.timers.tick(CONNECT_MS);
    assert.deepEqual(states.at(-1), [1, 'failed']);
    assert.ok(pcs[1].closed);
    mock.timers.tick(CONNECT_MS + RETRY_MS);
    await tick();
    assert.equal(pcs.length, 2);
    assert.equal(lan.settled(), true);
  } finally {
    mock.timers.reset();
  }
});

test('the lower slot shows failed when its answered connection never opens, until a new offer', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { lan } = makeLan(1, [2]);
    lan.handle({ type: 'offer', from: 2, cid: 'a', sdp: {} });
    await tick();
    mock.timers.tick(CONNECT_MS);
    assert.deepEqual(states.at(-1), [2, 'failed']);
    lan.handle({ type: 'offer', from: 2, cid: 'b', sdp: {} });
    await tick();
    assert.deepEqual(states.at(-1), [2, 'connecting']);
    pcs[1].channel.open();
    await tick();
    assert.deepEqual(states.at(-1), [2, 'direct']);
  } finally {
    mock.timers.reset();
  }
});

test('an open connection never times out', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { lan } = makeLan(2, [1]);
    await tick();
    pcs[0].channel.open();
    await tick();
    mock.timers.tick(CONNECT_MS * 3);
    await tick();
    assert.equal(lan.links.get(1).state, 'direct');
    assert.equal(pcs.length, 1);
    lan.close();
  } finally {
    mock.timers.reset();
  }
});

test('the lower slot waits for the new offer after a close, and shows failed on a failure', async () => {
  const { lan } = makeLan(1, [2]);
  lan.handle({ type: 'offer', from: 2, cid: 'a', sdp: {} });
  await tick();
  pcs[0].channel.open();
  await tick();
  pcs[0].channel.close();
  assert.deepEqual(states.at(-1), [2, 'reconnecting']);
  lan.handle({ type: 'offer', from: 2, cid: 'b', sdp: {} });
  await tick();
  assert.equal(pcs.length, 2);
  assert.ok(pcs[0].closed);
  pcs[1].fail();
  assert.deepEqual(states.at(-1), [2, 'failed']);
});

test("a joined slot replaces that slot's connection, and left removes it", async () => {
  const { lan } = await connected();
  const old = pcs[0];
  lan.handle({ type: 'joined', slot: 1, name: 'alice', resumed: true });
  await tick();
  assert.ok(old.closed);
  assert.equal(pcs.length, 3); // player 4 has none yet: it offers to 3
  assert.equal(lan.links.get(1).pc, pcs[2]);
  assert.deepEqual(states.at(-1), [1, 'connecting']);
  // The old connection's late events change nothing.
  old.channel.onclose();
  assert.deepEqual(states.at(-1), [1, 'connecting']);

  lan.handle({ type: 'left', slot: 2 });
  assert.ok(pcs[1].closed);
  assert.deepEqual(states.at(-1), [2, null]);
  assert.equal(lan.links.has(2), false);
  lan.send(frame(2));
  assert.equal(lan.stats.unknown, 1);
});

test('close() closes every connection and stops listening', async () => {
  const { lan, emulator, signaling } = await connected();
  lan.close();
  assert.ok(pcs.every((pc) => pc.closed));
  assert.equal(emulator.listeners['net0-send'], undefined);
  assert.equal(signaling.onmessage, null);
  assert.equal(lan.links.size, 0);
});
