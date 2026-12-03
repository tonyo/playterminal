// The rooms Worker (README.md): lets up to 4 players of a multiplayer Game find each other and
// open WebRTC connections between their pages. It relays the connection set-up messages (offer,
// answer, candidate) and hands out TURN credentials; it never carries game traffic, and it
// knows nothing about games.
//
//   POST /rooms               -> {code}: a new room, 6 characters from CODE_ALPHABET
//   GET  /rooms/<code>?name=… (WebSocket; &resume=<token> to get a dropped slot back)
//
// One Durable Object per room (Room, below) holds the players' hibernating WebSockets.
// Locked down like the apk proxy: the PlayTerminal origins only, rate limits per IP, and in
// the room only the three relay messages, each at most 16 KiB, 300 a minute.

import { DurableObject } from "cloudflare:workers";
import {
  CODE,
  EMPTY_MS,
  LEAVE,
  MAX_MESSAGE,
  MAX_PLAYERS,
  MESSAGES_PER_MINUTE,
  NAME,
  newCode,
  RESUME_MS,
  ROOM_MS,
} from "./rules.mjs";

const TURN_TTL = ROOM_MS / 1000;
const TURN_API = "https://rtc.live.cloudflare.com/v1/turn/keys";
// Without TURN secrets (rooms:dev) or when Cloudflare's TURN API fails, players get STUN only.
const STUN_ONLY = [{ urls: "stun:stun.cloudflare.com:3478" }];
const RELAYED = new Set(["offer", "answer", "candidate"]);

// The Worker's close codes, each sent with an `error` message of the same name just before the
// close. (The page's own, LEAVE, is in rules.mjs.)
const CLOSE = {
  "bad-message": 4400,
  "bad-name": 4400,
  "no-room": 4404,
  full: 4409,
  "resume-expired": 4410,
  "room-ended": 4410,
  replaced: 4411,
  "rate-limited": 4429,
  unavailable: 4503,
};

// The site, and the local container and dev servers, as in proxy/worker.mjs.
const ORIGINS = [
  /^https:\/\/playtermin\.al$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
  /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/,
];

const cors = (origin) => ({ "Access-Control-Allow-Origin": origin, Vary: "Origin" });
const json = (status, body, origin) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors(origin) },
  });

const token = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

// A WebSocket that only says why it can't join: a browser can't read an HTTP error status of
// a failed WebSocket, but it can read this.
function refuseSocket(code) {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.send(JSON.stringify({ type: "error", code }));
  server.close(CLOSE[code], code);
  return new Response(null, { status: 101, webSocket: client });
}

const isUpgrade = (request) => request.headers.get("Upgrade")?.toLowerCase() === "websocket";

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") ?? "";
    if (!ORIGINS.some((o) => o.test(origin))) {
      return new Response("Forbidden origin\n", { status: 403 });
    }
    const url = new URL(request.url);
    const ip = request.headers.get("CF-Connecting-IP") ?? "";

    if (url.pathname === "/rooms") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { ...cors(origin), "Access-Control-Allow-Methods": "POST" },
        });
      }
      if (request.method !== "POST") return json(405, { error: "method" }, origin);
      if (!(await env.CREATE_LIMIT.limit({ key: ip })).success) {
        return json(429, { error: "rate-limited" }, origin);
      }
      try {
        // A code that is already taken (1 in 887 million per live room) just draws again.
        for (let i = 0; i < 5; i++) {
          const code = newCode();
          const res = await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch("https://room/create", {
            method: "POST",
          });
          if (res.status === 201) return json(201, { code }, origin);
        }
      } catch (e) {
        // Mostly the free plan's daily Durable Object limits.
        console.error("create:", e);
      }
      return json(503, { error: "unavailable" }, origin);
    }

    const m = url.pathname.match(/^\/rooms\/([^/]+)$/);
    if (!m) return json(404, { error: "not-found" }, origin);
    if (!isUpgrade(request)) return json(426, { error: "websocket-only" }, origin);
    if (!CODE.test(m[1])) return refuseSocket("no-room");
    if (!NAME.test(url.searchParams.get("name") ?? "")) return refuseSocket("bad-name");
    if (!(await env.JOIN_LIMIT.limit({ key: ip })).success) return refuseSocket("rate-limited");
    try {
      return await env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(request);
    } catch (e) {
      console.error("join:", e);
      return refuseSocket("unavailable");
    }
  },
};

// The room. Its state lives in storage under "room", so it survives hibernation:
//   {created, emptySince, slots: {<n>: {name, token, conn, turn, dropped}}}
// conn ties a slot to its current WebSocket (the socket's attachment carries the same conn);
// dropped is when that socket closed, null while connected; turn is the TURN username.
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // A page may send "ping" to keep its WebSocket open; answered without waking the room.
    if (typeof WebSocketRequestResponsePair === "function") {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  load() {
    return this.ctx.storage.get("room");
  }

  async save(room) {
    await this.ctx.storage.put("room", room);
    await this.schedule(room);
  }

  // One alarm, at the earliest of: the room's 6 hours, its 10 empty minutes, a dropped slot's 60 s.
  async schedule(room) {
    const times = [room.created + ROOM_MS];
    if (room.emptySince != null) times.push(room.emptySince + EMPTY_MS);
    for (const s of Object.values(room.slots))
      if (s.dropped != null) times.push(s.dropped + RESUME_MS);
    await this.ctx.storage.setAlarm(Math.min(...times));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/create") {
      if (await this.load()) return new Response(null, { status: 409 });
      const now = Date.now();
      // Nobody has joined yet: the room ends in 10 minutes unless someone does.
      await this.save({ created: now, emptySince: now, slots: {} });
      return new Response(null, { status: 201 });
    }
    // Joins one at a time: a join waits for the TURN API, and two joins mustn't pick one slot.
    return this.ctx.blockConcurrencyWhile(() => this.join(url));
  }

  async join(url) {
    const room = await this.load();
    if (!room) return refuseSocket("no-room");
    const name = url.searchParams.get("name");
    const resume = url.searchParams.get("resume");
    let n;
    let resumed = false;
    if (resume) {
      n = Object.keys(room.slots).find((k) => room.slots[k].token === resume);
      if (!n) return refuseSocket("resume-expired");
      n = Number(n);
      resumed = true;
      const old = this.socket(room, n);
      if (old) this.refuse(old, "replaced");
      room.slots[n].name = name;
    } else {
      for (let i = 1; i <= MAX_PLAYERS && !n; i++) if (!room.slots[i]) n = i;
      if (!n) return refuseSocket("full");
      const { iceServers, turn } = await this.turnCredentials();
      room.slots[n] = { name, token: token(), turn, iceServers };
    }
    const slot = room.slots[n];
    slot.conn = token();
    slot.dropped = null;
    room.emptySince = null;

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [`slot:${n}`]);
    server.serializeAttachment({ slot: n, conn: slot.conn, minute: Date.now(), count: 0 });
    server.send(
      JSON.stringify({
        type: "welcome",
        slot: n,
        token: slot.token,
        players: this.players(room),
        iceServers: slot.iceServers,
      }),
    );
    // Also on a resume: the page may be a new one (a reload) whose links must be rebuilt.
    this.broadcast(room, { type: "joined", slot: n, name, resumed }, n);
    await this.save(room);
    return new Response(null, { status: 101, webSocket: client });
  }

  async turnCredentials() {
    const { TURN_KEY_ID: id, TURN_KEY_API_TOKEN: key } = this.env;
    if (!id || !key) return { iceServers: STUN_ONLY, turn: null };
    try {
      const res = await fetch(`${TURN_API}/${id}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: TURN_TTL }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { iceServers } = await res.json();
      return { iceServers, turn: iceServers.find((s) => s.username)?.username ?? null };
    } catch (e) {
      console.error("TURN credentials:", e);
      return { iceServers: STUN_ONLY, turn: null };
    }
  }

  async revoke(username) {
    const { TURN_KEY_ID: id, TURN_KEY_API_TOKEN: key } = this.env;
    if (!username || !id || !key) return;
    try {
      const res = await fetch(
        `${TURN_API}/${id}/credentials/${encodeURIComponent(username)}/revoke`,
        { method: "POST", headers: { Authorization: `Bearer ${key}` } },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      console.error("TURN revoke:", e); // they expire with the room anyway
    }
  }

  players(room) {
    return Object.entries(room.slots).map(([n, s]) => ({ slot: Number(n), name: s.name }));
  }

  // The slot's current WebSocket, if it is connected.
  socket(room, n) {
    const conn = room.slots[n]?.conn;
    return this.ctx
      .getWebSockets(`slot:${n}`)
      .find((ws) => ws.deserializeAttachment()?.conn === conn && room.slots[n].dropped == null);
  }

  broadcast(room, msg, except) {
    const text = JSON.stringify(msg);
    for (const n of Object.keys(room.slots)) {
      if (Number(n) !== except) this.socket(room, n)?.send(text);
    }
  }

  refuse(ws, code) {
    try {
      ws.send(JSON.stringify({ type: "error", code }));
      ws.close(CLOSE[code], code);
    } catch {} // already closed
  }

  async webSocketMessage(ws, data) {
    const at = ws.deserializeAttachment();
    const size = typeof data === "string" ? new TextEncoder().encode(data).length : data.byteLength;
    if (size > MAX_MESSAGE || typeof data !== "string") return this.refuse(ws, "bad-message");
    const now = Date.now();
    if (now - at.minute >= 60 * 1000) Object.assign(at, { minute: now, count: 0 });
    if (++at.count > MESSAGES_PER_MINUTE) return this.refuse(ws, "rate-limited");
    ws.serializeAttachment(at);

    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return this.refuse(ws, "bad-message");
    }
    if (!msg || !RELAYED.has(msg.type) || !Number.isInteger(msg.to) || msg.to === at.slot) {
      return this.refuse(ws, "bad-message");
    }
    const room = await this.load();
    if (!room || room.slots[at.slot]?.conn !== at.conn) return this.refuse(ws, "replaced");
    // A player who isn't connected right now misses it; their page sets up again on rejoin.
    this.socket(room, msg.to)?.send(JSON.stringify({ ...msg, from: at.slot }));
  }

  async webSocketClose(ws, code) {
    await this.closed(ws, code === LEAVE);
  }

  async webSocketError(ws) {
    await this.closed(ws, false);
  }

  async closed(ws, left) {
    const at = ws.deserializeAttachment();
    const room = await this.load();
    const slot = room?.slots[at?.slot];
    if (!slot || slot.conn !== at.conn || slot.dropped != null) return; // replaced, or gone
    if (left) await this.free(room, at.slot);
    else slot.dropped = Date.now();
    await this.save(room);
  }

  async free(room, n) {
    const { turn } = room.slots[n];
    delete room.slots[n];
    this.broadcast(room, { type: "left", slot: n });
    if (Object.keys(room.slots).length === 0) room.emptySince = Date.now();
    await this.revoke(turn);
  }

  async alarm() {
    const room = await this.load();
    if (!room) return;
    const now = Date.now();
    for (const [n, s] of Object.entries(room.slots)) {
      if (s.dropped != null && now >= s.dropped + RESUME_MS) await this.free(room, Number(n));
    }
    const ended =
      now >= room.created + ROOM_MS ||
      (room.emptySince != null && now >= room.emptySince + EMPTY_MS);
    if (!ended) return this.save(room);
    for (const ws of this.ctx.getWebSockets()) this.refuse(ws, "room-ended");
    for (const s of Object.values(room.slots)) await this.revoke(s.turn);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
