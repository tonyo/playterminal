# rooms

A Cloudflare Worker (`worker.mjs`), `playterminal-rooms`, that lets up to 4 players of a
multiplayer Game find each other. Each player's page runs its own VM; the pages join the VMs'
network cards over WebRTC, and this Worker only helps them open those connections: it relays
the set-up messages (offer, answer, ICE candidate) and hands out TURN credentials. It never
carries game traffic, and it knows nothing about games.

## API

- `POST /rooms` → `201 {"code": "K7QF2M"}`: a new room. Codes are 6 characters from
  `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (no look-alikes) and only the Worker makes them. The page
  puts the code in the URL fragment (`/game/hunt#K7QF2M`), so it never reaches the site's server.
  Errors: `429 {"error": "rate-limited"}`, `503 {"error": "unavailable"}`.
- `GET /rooms/<code>?name=<name>[&resume=<token>]`, a WebSocket that stays open for the whole
  session. `name` is the display name: 1–12 characters from `[A-Za-z0-9_-]`. The Worker doesn't
  make names unique; the page does.

Messages are JSON. From the Worker:

- `{"type": "welcome", slot, token, players: [{slot, name}], iceServers}`: you have `slot` (1–4,
  the lowest free one; the VM's MAC address and IP come from it), `token` gets the slot back
  after a drop, `iceServers` goes straight into `RTCPeerConnection`.
- `{"type": "joined", slot, name, resumed}`: someone joined. `resumed` is true when a dropped
  player came back to their slot; their page may be a new one (a reload).
- `{"type": "left", slot}`: someone left, and their slot is free.
- `{"type": "error", code}`, then the Worker closes the WebSocket:

  | code | close | when |
  | --- | --- | --- |
  | `no-room` | 4404 | nobody created that code, or the room ended |
  | `full` | 4409 | 4 players are in the room |
  | `bad-name` | 4400 | the name isn't 1–12 of `[A-Za-z0-9_-]` |
  | `resume-expired` | 4410 | the token's slot was freed |
  | `replaced` | 4411 | the same slot joined again with its token, from elsewhere |
  | `bad-message` | 4400 | see below |
  | `rate-limited` | 4429 | too many joins from this IP, or messages on this connection |
  | `room-ended` | 4410 | the room's 6 hours are up |
  | `unavailable` | 4503 | the free plan's daily limits ran out ("multiplayer is unavailable right now") |

From a player: only `offer`, `answer` and `candidate`, each with `to` (another slot). The
Worker adds `from` (the sender's slot, whatever the sender wrote) and passes the message on to
that slot alone; to an empty or disconnected slot it's dropped. Anything else (another type,
no valid `to`, not JSON, binary, over 16 KiB, or more than 300 messages a minute) gets
`bad-message` or `rate-limited`. The text `ping` is answered `pong` without waking the room:
pages send it to keep the WebSocket open.

The page closes its WebSocket with code **4000** when the player leaves on purpose; their
slot is freed at once. Any other close (a reload, a network drop) keeps the slot for 60 s:
the others don't see `left` unless the player is still gone after that, because a new slot
would change their VM's MAC address and IP mid-game.

## Rooms

One Durable Object (`Room`) per code, SQLite-backed, with hibernating WebSockets: an idle room
costs nothing. A room ends 10 minutes after it empties (or after it's created, if nobody joins),
or 6 hours after it was created, whichever comes first; its players get `room-ended`.

TURN credentials come from Cloudflare's TURN API on join, last 6 hours (the room's limit), and
are revoked when the player's slot is freed or the room ends. Without the TURN secrets (as in
`rooms:dev`), or when that API fails, players get Cloudflare's STUN server only: they still
connect wherever a direct connection works.

## Lock-down

- Only the PlayTerminal origins, as in [`proxy/`](../proxy/README.md): `https://playtermin.al`
  and, for development, `localhost`, `127.0.0.1` and `192.168.*.*` over HTTP. Anything else
  gets 403. Non-browser clients can fake `Origin`, so this keeps other sites out, not people.
- Per IP (the Workers rate-limit binding, counted per Cloudflare location): 10 room creations
  and 30 joins a minute.
- Per connection: 300 messages a minute, 16 KiB each, and only the three relay messages.

`test/worker.test.mjs` checks these rules.

## Tasks

- `mise run rooms:test`: the rules, with the Workers runtime faked (no network).
- `mise run rooms:dev`: the Worker on http://localhost:8788, STUN only.
- `mise run rooms:deploy`: deploy to Cloudflare as `playterminal-rooms`, at
  `https://playterminal-rooms.<account subdomain>.workers.dev`.

Before the first deploy:

1. Log in: `npx wrangler login` in `rooms/`.
2. In the Cloudflare dashboard, Realtime → TURN Server → Create: note the key's ID and its
   API token (shown once).
3. In `rooms/`: `npx wrangler secret put TURN_KEY_ID`, then
   `npx wrangler secret put TURN_KEY_API_TOKEN`. (Secrets can only be set once the Worker
   exists: if `secret put` offers to create it, say yes.)

## Limits (free plan)

Durable Objects: 100,000 requests and 13,000 GB-s a day. Opening a WebSocket counts as one
request and every 20 incoming messages as one more; outgoing messages are free. A 4-player
room costs about 25. When a daily limit runs out, creating and joining get `unavailable` until
00:00 UTC (and when the Worker's own 100,000 requests run out, Cloudflare answers with error
1027). TURN traffic is billed separately, $0.05/GB after 1,000 GB a month: watch it in the
dashboard.
