// node --test: the Worker's and the Room's rules, with the Workers runtime faked (no network):
// Durable Object storage and hibernating WebSockets, WebSocketPair, the rate limiters, fetch()
// to Cloudflare's TURN API, and the clock.
import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, beforeEach, mock, test } from "node:test";
import {
  CODE_ALPHABET,
  EMPTY_MS,
  LEAVE,
  MAX_MESSAGE,
  MESSAGES_PER_MINUTE,
  newCode,
  RESUME_MS,
  ROOM_MS,
} from "../rules.mjs";

// worker.mjs imports `cloudflare:workers`, which only the Workers runtime has; this hands it
// a DurableObject base class that keeps ctx and env, as the real one does.
register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, next) {
      if (specifier !== "cloudflare:workers") return next(specifier, context);
      const source = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    }`)}`,
);
const { default: worker, Room } = await import("../worker.mjs");

const SITE = "https://playtermin.al";
const BASE = "https://rooms.example.workers.dev";
const TURN = "https://rtc.live.cloudflare.com/v1/turn/keys/key-id";

// --- the fake runtime ----------------------------------------------------------------------

// Node's Response refuses status 101; the Workers runtime allows it with a webSocket.
const RealResponse = Response;
globalThis.Response = class extends RealResponse {
  constructor(body, init) {
    const upgrade = init?.status === 101;
    super(upgrade ? null : body, upgrade ? undefined : init);
    if (upgrade) {
      Object.defineProperty(this, "status", { value: 101 });
      this.webSocket = init.webSocket;
    }
  }
};

// One end of a WebSocketPair: `server` is the Worker's side, `client` the page's. What the
// server sends lands in client.received; client.send() goes to the Room's webSocketMessage.
class FakeSocket {
  received = [];
  closed = null;
  attachment = null;
  send(text) {
    if (this.closed) throw new Error("closed");
    this.peer.received.push(JSON.parse(text));
  }
  close(code, reason) {
    this.closed ??= { code, reason };
    this.peer.closed ??= { code, reason };
  }
  accept() {}
  serializeAttachment(v) {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment() {
    return structuredClone(this.attachment);
  }
}
globalThis.WebSocketPair = class {
  constructor() {
    const client = new FakeSocket();
    const server = new FakeSocket();
    client.peer = server;
    server.peer = client;
    this[0] = client;
    this[1] = server;
  }
};

class FakeCtx {
  data = new Map();
  alarmAt = null;
  sockets = []; // [ws, tags]
  storage = {
    get: async (k) => structuredClone(this.data.get(k)),
    put: async (k, v) => void this.data.set(k, structuredClone(v)),
    deleteAll: async () => void this.data.clear(),
    setAlarm: async (t) => {
      this.alarmAt = t;
    },
    deleteAlarm: async () => {
      this.alarmAt = null;
    },
  };
  acceptWebSocket(ws, tags) {
    this.sockets.push([ws, tags]);
  }
  getWebSockets(tag) {
    return this.sockets
      .filter(([ws, t]) => !ws.closed && (!tag || t.includes(tag)))
      .map(([ws]) => ws);
  }
  blockConcurrencyWhile(fn) {
    return fn();
  }
}

let env;
let rooms; // code -> {room, ctx}
let limits; // binding name -> allowed count left
let turnCalls;
let turnFails;

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T12:00:00Z") });
  rooms = new Map();
  limits = { CREATE_LIMIT: Infinity, JOIN_LIMIT: Infinity };
  turnCalls = [];
  turnFails = false;
  let next = 0;
  const limiter = (name) => ({
    limit: async ({ key }) => {
      assert.equal(key, "203.0.113.7");
      return { success: limits[name]-- > 0 };
    },
  });
  env = {
    TURN_KEY_ID: "key-id",
    TURN_KEY_API_TOKEN: "secret",
    CREATE_LIMIT: limiter("CREATE_LIMIT"),
    JOIN_LIMIT: limiter("JOIN_LIMIT"),
    ROOMS: {
      idFromName: (name) => name,
      get: (name) => {
        if (!rooms.has(name)) {
          const ctx = new FakeCtx();
          rooms.set(name, { ctx, room: new Room(ctx, env) });
        }
        const { room } = rooms.get(name);
        return { fetch: (input, init) => room.fetch(new Request(input, init)) };
      },
    },
  };
  globalThis.fetch = async (url, init) => {
    turnCalls.push({ url, init });
    assert.equal(init.headers.Authorization, "Bearer secret");
    if (turnFails) return new RealResponse("no", { status: 500 });
    if (url.endsWith("/generate-ice-servers")) {
      const username = `user${++next}`;
      return RealResponse.json(
        {
          iceServers: [
            { urls: ["stun:stun.cloudflare.com:3478"] },
            { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username, credential: "pw" },
          ],
        },
        { status: 201 },
      );
    }
    return new RealResponse(null, { status: 204 });
  };
});
afterEach(() => mock.timers.reset());

const call = (path, { origin = SITE, method = "GET", headers = {} } = {}) =>
  worker.fetch(
    new Request(BASE + path, {
      method,
      headers: {
        ...(origin ? { Origin: origin } : {}),
        "CF-Connecting-IP": "203.0.113.7",
        ...headers,
      },
    }),
    env,
  );

const create = async () => {
  const res = await call("/rooms", { method: "POST" });
  assert.equal(res.status, 201);
  return (await res.json()).code;
};

// A player's page: join, then read what the Worker sent and talk to the Room.
async function join(code, name = "alice", resume) {
  const q = new URLSearchParams({ name, ...(resume ? { resume } : {}) });
  const res = await call(`/rooms/${code}?${q}`, { headers: { Upgrade: "websocket" } });
  assert.equal(res.status, 101);
  const ws = res.webSocket;
  const entry = rooms.get(code);
  return {
    ws,
    get msgs() {
      return ws.received;
    },
    last: () => ws.received.at(-1),
    welcome: ws.received[0],
    say: (msg) =>
      entry.room.webSocketMessage(ws.peer, typeof msg === "string" ? msg : JSON.stringify(msg)),
    drop: (closeCode = 1006) => {
      ws.peer.closed = { code: closeCode };
      return entry.room.webSocketClose(ws.peer, closeCode);
    },
  };
}

// The Worker logs the failures some tests cause on purpose: keep them out of the test output,
// and return the mock so the test can check what was logged.
const quiet = (t) => t.mock.method(console, "error", () => {});

const ctxOf = (code) => rooms.get(code).ctx;
// Moves the clock and runs the Room's alarm if it is due.
async function wait(code, ms) {
  mock.timers.tick(ms);
  const { ctx, room } = rooms.get(code);
  if (ctx.alarmAt != null && Date.now() >= ctx.alarmAt) await room.alarm();
}

// --- creating ------------------------------------------------------------------------------

test("creates a room with a 6-character code from the alphabet", async () => {
  const code = await create();
  assert.match(code, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
  assert.equal(CODE_ALPHABET.length, 31);
  for (const c of "01ILO") assert.ok(!CODE_ALPHABET.includes(c));
  const seen = new Set();
  for (let i = 0; i < 2000; i++) for (const c of newCode()) seen.add(c);
  assert.equal(seen.size, 31);
});

test("draws another code when one is taken", async () => {
  const code = await create();
  const real = crypto.getRandomValues.bind(crypto);
  let first = true;
  // The first draw repeats the existing code's bytes.
  crypto.getRandomValues = (a) => {
    if (first && a.length === 8) {
      first = false;
      for (const [i, c] of [...code].entries()) a[i] = CODE_ALPHABET.indexOf(c);
      a[6] = a[7] = 255;
      return a;
    }
    return real(a);
  };
  try {
    const other = await create();
    assert.notEqual(other, code);
  } finally {
    crypto.getRandomValues = real;
  }
});

test("answers the preflight for POST /rooms, and refuses other methods", async () => {
  const pre = await call("/rooms", { method: "OPTIONS" });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.equal((await call("/rooms")).status, 405);
  assert.equal((await call("/elsewhere")).status, 404);
  assert.equal((await call("/rooms/ABCDEF")).status, 426); // not a WebSocket
});

test("says unavailable when the Durable Object can't be reached (out of quota)", async (t) => {
  const logged = quiet(t);
  env.ROOMS.get = () => ({
    fetch: async () => {
      throw new Error("Exceeded allowed volume of requests in Durable Objects free tier.");
    },
  });
  const res = await call("/rooms", { method: "POST" });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "unavailable" });
  const ws = (await call("/rooms/ABCDEF?name=a", { headers: { Upgrade: "websocket" } })).webSocket;
  assert.deepEqual(ws.received, [{ type: "error", code: "unavailable" }]);
  assert.equal(ws.closed.code, 4503);
  assert.deepEqual(
    logged.mock.calls.map((c) => c.arguments[0]),
    ["create:", "join:"],
  );
});

// --- joining -------------------------------------------------------------------------------

test("gives slots 1 to 4 in order, with TURN servers, and a fifth player 'room full'", async () => {
  const code = await create();
  const a = await join(code, "alice");
  assert.equal(a.welcome.type, "welcome");
  assert.equal(a.welcome.slot, 1);
  assert.match(a.welcome.token, /^[0-9a-f]{32}$/);
  assert.deepEqual(a.welcome.players, [{ slot: 1, name: "alice" }]);
  assert.equal(a.welcome.iceServers[1].username, "user1");
  assert.deepEqual(JSON.parse(turnCalls[0].init.body), { ttl: 21600 });
  assert.equal(turnCalls[0].url, `${TURN}/credentials/generate-ice-servers`);

  const b = await join(code, "bob");
  assert.equal(b.welcome.slot, 2);
  assert.deepEqual(b.welcome.players, [
    { slot: 1, name: "alice" },
    { slot: 2, name: "bob" },
  ]);
  assert.deepEqual(a.last(), { type: "joined", slot: 2, name: "bob", resumed: false });
  assert.equal((await join(code, "carol")).welcome.slot, 3);
  assert.equal((await join(code, "alice")).welcome.slot, 4); // names needn't be unique

  const e = await join(code, "eve");
  assert.deepEqual(e.msgs, [{ type: "error", code: "full" }]);
  assert.equal(e.ws.closed.code, 4409);
  assert.equal(turnCalls.length, 4);
});

test("gives a freed slot to the next player, lowest first", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  await join(code, "carol");
  await b.drop(LEAVE);
  assert.deepEqual(a.last(), { type: "left", slot: 2 });
  assert.equal((await join(code, "dave")).welcome.slot, 2);
});

test("refuses an unknown room, a bad code and a bad name", async () => {
  const unknown = await join("ABCDEF");
  assert.deepEqual(unknown.msgs, [{ type: "error", code: "no-room" }]);
  assert.equal(unknown.ws.closed.code, 4404);
  const res = await call("/rooms/abc?name=alice", { headers: { Upgrade: "websocket" } });
  assert.deepEqual(res.webSocket.received, [{ type: "error", code: "no-room" }]);

  const code = await create();
  for (const name of ["", "thirteen_char", "with space", "élan", "a/b"]) {
    const r = await call(`/rooms/${code}?name=${encodeURIComponent(name)}`, {
      headers: { Upgrade: "websocket" },
    });
    assert.deepEqual(r.webSocket.received, [{ type: "error", code: "bad-name" }], name);
  }
  assert.equal(turnCalls.length, 0);
});

test("falls back to STUN only without TURN secrets, or when the TURN API fails", async (t) => {
  const logged = quiet(t);
  const code = await create();
  turnFails = true;
  const a = await join(code, "alice");
  assert.deepEqual(a.welcome.iceServers, [{ urls: "stun:stun.cloudflare.com:3478" }]);
  delete env.TURN_KEY_ID;
  const b = await join(code, "bob");
  assert.deepEqual(b.welcome.iceServers, [{ urls: "stun:stun.cloudflare.com:3478" }]);
  assert.equal(turnCalls.length, 1);
  assert.deepEqual(
    logged.mock.calls.map((c) => c.arguments[0]),
    ["TURN credentials:"],
  );
});

// --- relaying ------------------------------------------------------------------------------

test("relays offer, answer and candidate to the slot named in `to`, adding `from`", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  const c = await join(code, "carol");
  await c.say({ type: "offer", to: 1, sdp: { type: "offer", sdp: "v=0" } });
  assert.deepEqual(a.last(), { type: "offer", to: 1, sdp: { type: "offer", sdp: "v=0" }, from: 3 });
  // A sender can't pretend to be someone else.
  await a.say({ type: "answer", to: 3, from: 2, sdp: { type: "answer", sdp: "v=0" } });
  assert.equal(c.last().from, 1);
  await b.say({ type: "candidate", to: 1, candidate: { candidate: "c" } });
  assert.deepEqual(a.last(), { type: "candidate", to: 1, candidate: { candidate: "c" }, from: 2 });
  // Nobody else sees them.
  assert.equal(b.msgs.filter((m) => m.type === "offer" || m.type === "answer").length, 0);
  // To an empty slot: dropped, the connection stays.
  await a.say({ type: "offer", to: 4, sdp: {} });
  assert.equal(a.ws.closed, null);
});

test("closes the connection on a bad type, a bad `to`, bad JSON or binary", async () => {
  const code = await create();
  await join(code, "alice");
  for (const msg of [
    { type: "joined", to: 2 },
    { type: "welcome", to: 2 },
    { type: "chat", to: 2, text: "hi" },
    { type: "offer" },
    { type: "offer", to: "2" },
    { type: "offer", to: 2 }, // to itself (bob is slot 2)
    "not json",
    "null",
  ]) {
    const b = await join(code, "bob");
    await b.say(msg);
    assert.deepEqual(b.last(), { type: "error", code: "bad-message" }, JSON.stringify(msg));
    assert.equal(b.ws.closed.code, 4400);
    await b.drop(LEAVE);
  }
  const b = await join(code, "bob");
  await rooms.get(code).room.webSocketMessage(b.ws.peer, new ArrayBuffer(8));
  assert.equal(b.ws.closed.code, 4400);
});

test("closes the connection on a message over 16 KiB", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  const base = JSON.stringify({ type: "candidate", to: 1, pad: "" });
  await b.say(
    JSON.stringify({ type: "candidate", to: 1, pad: "x".repeat(MAX_MESSAGE - base.length) }),
  );
  assert.equal(a.last().type, "candidate");
  assert.equal(b.ws.closed, null);
  await b.say(
    JSON.stringify({ type: "candidate", to: 1, pad: "x".repeat(MAX_MESSAGE - base.length + 1) }),
  );
  assert.deepEqual(b.last(), { type: "error", code: "bad-message" });
  assert.equal(b.ws.closed.code, 4400);
});

test("closes a connection that sends more than 300 messages a minute", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  for (let i = 0; i < MESSAGES_PER_MINUTE; i++) await b.say({ type: "candidate", to: 1 });
  mock.timers.tick(61 * 1000);
  for (let i = 0; i < MESSAGES_PER_MINUTE; i++) await b.say({ type: "candidate", to: 1 });
  assert.equal(b.ws.closed, null);
  await b.say({ type: "candidate", to: 1 });
  assert.deepEqual(b.last(), { type: "error", code: "rate-limited" });
  assert.equal(b.ws.closed.code, 4429);
  assert.equal(a.msgs.filter((m) => m.type === "candidate").length, 2 * MESSAGES_PER_MINUTE);
});

// --- reconnecting --------------------------------------------------------------------------

test("a dropped player gets their slot back with the token within 60 s, unseen by the others", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  await b.drop();
  await wait(code, RESUME_MS - 1000);
  assert.ok(!a.msgs.some((m) => m.type === "left"));
  // Taken slots stay taken meanwhile.
  assert.equal((await join(code, "carol")).welcome.slot, 3);

  const b2 = await join(code, "bob", b.welcome.token);
  assert.equal(b2.welcome.slot, 2);
  assert.equal(b2.welcome.token, b.welcome.token);
  assert.deepEqual(b2.welcome.iceServers, b.welcome.iceServers); // no new TURN credentials
  assert.deepEqual(a.last(), { type: "joined", slot: 2, name: "bob", resumed: true });
  await wait(code, 10 * 1000);
  assert.ok(!a.msgs.some((m) => m.type === "left"));
  await a.say({ type: "offer", to: 2, sdp: {} });
  assert.equal(b2.last().from, 1);
  assert.equal(turnCalls.length, 3);
});

test("after 60 s the slot is freed: the others see `left`, the token stops working, TURN is revoked", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  await b.drop();
  await wait(code, RESUME_MS);
  assert.deepEqual(a.last(), { type: "left", slot: 2 });
  assert.equal(turnCalls.at(-1).url, `${TURN}/credentials/user2/revoke`);
  const late = await join(code, "bob", b.welcome.token);
  assert.deepEqual(late.msgs, [{ type: "error", code: "resume-expired" }]);
  assert.equal(late.ws.closed.code, 4410);
});

test("leaving on purpose (close code 4000) frees the slot at once and revokes TURN", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  await b.drop(LEAVE);
  assert.deepEqual(a.last(), { type: "left", slot: 2 });
  assert.equal(turnCalls.at(-1).url, `${TURN}/credentials/user2/revoke`);
});

test("a resume while the old connection is still open replaces it", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  const b2 = await join(code, "bob", b.welcome.token);
  assert.deepEqual(b.last(), { type: "error", code: "replaced" });
  assert.equal(b.ws.closed.code, 4411);
  // The old socket's close doesn't drop the slot.
  await rooms.get(code).room.webSocketClose(b.ws.peer, 4411);
  await wait(code, RESUME_MS + 1000);
  assert.ok(!a.msgs.some((m) => m.type === "left"));
  await a.say({ type: "offer", to: 2, sdp: {} });
  assert.equal(b2.last().type, "offer");
  assert.equal(b.msgs.filter((m) => m.type === "offer").length, 0);
});

// --- lifetime ------------------------------------------------------------------------------

test("a room nobody joins ends after 10 minutes", async () => {
  const code = await create();
  await wait(code, EMPTY_MS - 1000);
  assert.equal((await join(code, "alice")).welcome.slot, 1);
  const code2 = await create();
  await wait(code2, EMPTY_MS);
  assert.deepEqual((await join(code2, "alice")).msgs, [{ type: "error", code: "no-room" }]);
});

test("a room ends 10 minutes after it empties", async () => {
  const code = await create();
  const a = await join(code, "alice");
  await wait(code, 30 * 60 * 1000); // occupied: lives on
  await a.drop();
  await wait(code, RESUME_MS); // the slot is freed, the room is empty
  await wait(code, EMPTY_MS - RESUME_MS);
  assert.ok(ctxOf(code).data.has("room"));
  await wait(code, RESUME_MS);
  assert.ok(!ctxOf(code).data.has("room"));
  assert.equal(ctxOf(code).alarmAt, null);
  assert.deepEqual((await join(code, "alice")).msgs, [{ type: "error", code: "no-room" }]);
});

test("a room ends after 6 hours, even with players in it, and revokes their TURN credentials", async () => {
  const code = await create();
  const a = await join(code, "alice");
  const b = await join(code, "bob");
  await wait(code, ROOM_MS - 1000);
  assert.equal(a.ws.closed, null);
  await wait(code, 1000);
  for (const p of [a, b]) {
    assert.deepEqual(p.last(), { type: "error", code: "room-ended" });
    assert.equal(p.ws.closed.code, 4410);
  }
  const revoked = turnCalls.filter((c) => c.url.endsWith("/revoke")).map((c) => c.url);
  assert.deepEqual(revoked.sort(), [
    `${TURN}/credentials/user1/revoke`,
    `${TURN}/credentials/user2/revoke`,
  ]);
  assert.ok(!ctxOf(code).data.has("room"));
});

// --- lock-down -----------------------------------------------------------------------------

test("allows the development origins", async () => {
  for (const origin of [
    "http://localhost:4321",
    "http://127.0.0.1:8090",
    "http://192.168.1.242:8799",
  ]) {
    assert.equal((await call("/rooms", { method: "POST", origin })).status, 201, origin);
  }
});

test("refuses other origins, and requests without one", async () => {
  for (const origin of [
    null,
    "null",
    "https://evil.example",
    "https://playtermin.al.evil.example",
    "http://playtermin.al",
    "http://localhost.evil.example",
  ]) {
    assert.equal((await call("/rooms", { method: "POST", origin })).status, 403, String(origin));
    const ws = await call("/rooms/ABCDEF?name=a", { origin, headers: { Upgrade: "websocket" } });
    assert.equal(ws.status, 403, String(origin));
    assert.equal(ws.headers.get("Access-Control-Allow-Origin"), null);
  }
  assert.equal(rooms.size, 0);
});

test("rate-limits room creation and joins per IP", async () => {
  limits.CREATE_LIMIT = 1;
  const code = await create();
  const res = await call("/rooms", { method: "POST" });
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { error: "rate-limited" });
  assert.equal(rooms.size, 1);

  limits.JOIN_LIMIT = 1;
  await join(code, "alice");
  const b = await join(code, "bob");
  assert.deepEqual(b.msgs, [{ type: "error", code: "rate-limited" }]);
  assert.equal(b.ws.closed.code, 4429);
  assert.equal(turnCalls.length, 1);
});
