/**
 * The page's side of the rooms Worker (rooms/README.md): creating a room, and the WebSocket
 * that stays open for the whole session.
 *
 * Every message from the Worker goes to onEvent(msg): welcome, joined, left, offer, answer,
 * candidate and error (then the Worker closes). The client adds two of its own:
 *   { type: 'dropped' }   the WebSocket closed after the welcome without an error: the client
 *                         reconnects with the resume token, for up to RESUME_MS
 *   { type: 'error', code: 'resume-expired' }  it couldn't get back in time
 *   { type: 'error', code: 'unavailable' }     the Worker couldn't be reached before a welcome
 *
 * `signaling` is what Lan (lan.js) talks through: send(msg), and onmessage, which the page
 * calls with the relayed messages.
 */

export const LEAVE = 4000; // the close code for leaving on purpose: the slot is freed at once
export const PING_MS = 30_000;
export const RESUME_MS = 60_000;
export const RETRY_MS = [1000, 2000, 4000, 8000, 15_000];

// POST /rooms: resolves to a room code, or throws an Error whose message is the problem code
// (rate-limited, unavailable).
export async function createRoom(url, fetchFn = globalThis.fetch) {
  let res;
  try {
    res = await fetchFn(`${url}/rooms`, { method: 'POST' });
  } catch {
    throw new Error('unavailable');
  }
  if (res.status === 201) return (await res.json()).code;
  throw new Error(res.status === 429 ? 'rate-limited' : 'unavailable');
}

export class RoomClient {
  /**
   * options:
   *   url        the Worker's base URL (http or https)
   *   code       the room code
   *   name       the display name
   *   token      a resume token for this room, or null
   *   onEvent    (msg) for every message and event above
   *   WebSocket  the class to use (tests pass a fake)
   */
  constructor({ url, code, name, token = null, onEvent, WebSocket = globalThis.WebSocket }) {
    Object.assign(this, { url, code, name, token, onEvent, WS: WebSocket });
    this.ws = null;
    this.welcomed = false; // a welcome came on some connection: drops are resumed
    this.droppedAt = null; // when the current outage began
    this.attempt = 0;
    this.timer = 0;
    this.pinger = 0;
    this.done = false;
    this.signaling = { send: (msg) => this.send(msg), onmessage: null };
    this.connect();
  }

  socketUrl() {
    const base = this.url.replace(/^http/, 'ws');
    const q = new URLSearchParams({ name: this.name });
    if (this.token) q.set('resume', this.token);
    return `${base}/rooms/${this.code}?${q}`;
  }

  connect() {
    const ws = new this.WS(this.socketUrl());
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws !== ws || this.done || typeof e.data !== 'string' || e.data === 'pong') return;
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.welcomed = true;
        this.token = msg.token;
        this.droppedAt = null;
        this.attempt = 0;
        clearInterval(this.pinger);
        this.pinger = setInterval(() => this.send('ping'), PING_MS);
      } else if (msg.type === 'error') {
        this.finish(); // the Worker closes next, and that's final
      }
      this.onEvent(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.done) return;
      clearInterval(this.pinger);
      if (!this.welcomed) {
        this.finish();
        this.onEvent({ type: 'error', code: 'unavailable' });
        return;
      }
      if (this.droppedAt == null) {
        this.droppedAt = Date.now();
        this.onEvent({ type: 'dropped' });
      }
      this.retry();
    };
  }

  // Try again with the resume token, until RESUME_MS after the drop.
  retry() {
    const delay = RETRY_MS[Math.min(this.attempt++, RETRY_MS.length - 1)];
    if (Date.now() + delay - this.droppedAt > RESUME_MS) {
      this.finish();
      this.onEvent({ type: 'error', code: 'resume-expired' });
      return;
    }
    this.timer = setTimeout(() => this.done || this.connect(), delay);
  }

  send(msg) {
    if (this.done || this.ws?.readyState !== 1) return; // lost while reconnecting
    this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  // Leave on purpose: the slot is freed at once.
  leave() {
    const ws = this.ws;
    this.finish();
    try {
      ws?.close(LEAVE, 'leave');
    } catch {}
  }

  // Stop without closing (the Worker already closed, or the page is going away).
  finish() {
    this.done = true;
    clearTimeout(this.timer);
    clearInterval(this.pinger);
    if (this.ws) this.ws.onmessage = this.ws.onclose = null;
  }
}
