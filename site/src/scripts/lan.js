/**
 * Lan: the network between the players' VMs in a multiplayer Game.
 *
 * Each player's page runs its own VM. Lan carries the guest's Ethernet frames (v86's
 * net0-send and net0-receive) to the other players' pages over WebRTC: one data channel
 * per peer, unordered and with no retransmits, like a cable that may drop frames. The
 * guests' TCP retransmits on its own.
 *
 * Switching needs no learning: player n's VM always has the MAC address
 * 02:00:00:00:00:0n and the IP address 10.0.0.n (setupLine, run in the guest before the
 * Command). Broadcasts and multicasts (ARP, hunt looking for a game) go to every peer
 * whose channel is open; a frame for a player goes to that player's channel; anything else
 * is dropped, as is any frame for a channel that isn't open or has over 1 MiB waiting.
 * Coming in, a frame from player n's channel must have n's MAC address as its source, so
 * no player can pass their frames off as another's; any other frame is dropped.
 *
 * The connections are set up over `signaling`, in the rooms Worker's messages
 * (rooms/README.md): Lan sends offer, answer and candidate (with `to`) and reads them (with
 * `from`), and reads joined and left. The higher slot of each pair offers, so two pages
 * never offer to each other at once. Every offer is a new connection, tagged with a
 * connection id (`cid`) so a late message for an old one is ignored; there's no ICE restart.
 * When a connection fails, its channel closes, or it isn't open CONNECT_MS after it began (an
 * offer or answer lost on the way, say), the higher slot opens a new one after 1 s, once; if
 * that fails too, the link stays "failed" until one side joins again. A `joined`
 * for a slot (a new player, or one back with their resume token, maybe on a new page)
 * replaces that slot's connection.
 *
 * Each link's state goes to onLink(slot, state), and null when the player leaves:
 *   connecting    the connection is being set up
 *   direct        the channel is open, peer to peer
 *   relay         the channel is open, through the TURN server
 *   reconnecting  the connection was lost; a new one is on its way
 *   failed        no connection ("can't connect")
 */

export const MAX_BUFFERED = 1024 * 1024;
export const RETRY_MS = 1000;
// A connection that isn't open this long after it began counts as failed.
export const CONNECT_MS = 20000;
const OPEN = new Set(['direct', 'relay']);
const SETTLED = new Set(['direct', 'relay', 'failed']);

export const macOf = (slot) => `02:00:00:00:00:0${slot}`;

// The guest's network for player `slot`, as one launcher line: loopback up (hunt talks to
// its own huntd over it), the slot's MAC and IP addresses, and a host name that resolves.
export function setupLine(slot) {
  return [
    'ip link set lo up',
    `hostname p${slot}`,
    `echo 10.0.0.${slot} p${slot} >> /etc/hosts`,
    'ip link set eth0 down',
    `ip link set eth0 address ${macOf(slot)}`,
    'ip addr flush dev eth0',
    `ip addr add 10.0.0.${slot}/24 brd + dev eth0`,
    'ip link set eth0 up',
  ].join('; ');
}

// The player a unicast frame is for, by its destination MAC address, or 0.
export function slotOf(frame) {
  const [a, b, c, d, e, n] = frame;
  return a === 2 && b === 0 && c === 0 && d === 0 && e === 0 && n >= 1 && n <= 4 ? n : 0;
}

const newCid = () => Math.random().toString(36).slice(2, 10);

export class Lan {
  /**
   * options:
   *   slot         this player's slot, 1–4
   *   emulator     the V86 instance
   *   signaling    { send(msg) }; Lan sets its onmessage(msg) to receive
   *   iceServers   from the Worker's welcome
   *   peers        the other players' slots already in the room
   *   onLink       (slot, state) on every change of a link's state
   *   RTCPeerConnection  the class to use (tests pass a fake)
   */
  constructor({
    slot,
    emulator,
    signaling,
    iceServers = [],
    peers = [],
    onLink = () => {},
    RTCPeerConnection = globalThis.RTCPeerConnection,
  }) {
    Object.assign(this, { slot, emulator, signaling, iceServers, onLink, RTC: RTCPeerConnection });
    this.links = new Map(); // slot -> { slot, state, pc, dc, cid, retried, timer, deadline }
    this.stats = {
      sent: 0,
      received: 0,
      unknown: 0,
      notOpen: 0,
      overBuffered: 0,
      wrongSender: 0,
    };
    this.waiters = new Set();
    this.closed = false;
    this.onFrame = (frame) => this.send(frame);
    emulator.add_listener('net0-send', this.onFrame);
    signaling.onmessage = (msg) => this.handle(msg);
    for (const peer of peers) this.add(peer);
  }

  // --- switching ---------------------------------------------------------------------

  send(frame) {
    if (frame[0] & 1) {
      for (const link of this.links.values()) this.deliver(link, frame);
      return;
    }
    const link = this.links.get(slotOf(frame));
    if (link) this.deliver(link, frame);
    else this.stats.unknown++;
  }

  deliver(link, frame) {
    const dc = link.dc;
    if (!OPEN.has(link.state) || dc?.readyState !== 'open') this.stats.notOpen++;
    else if (dc.bufferedAmount > MAX_BUFFERED) this.stats.overBuffered++;
    else {
      dc.send(frame);
      this.stats.sent++;
    }
  }

  // A frame from `link`'s channel: only with that player's MAC address as its source (bytes
  // 6–11), which also rules out anything too short to be an Ethernet frame.
  receive(link, data) {
    const frame = new Uint8Array(data);
    if (frame.length < 14 || slotOf(frame.subarray(6, 12)) !== link.slot) {
      this.stats.wrongSender++;
      return;
    }
    this.stats.received++;
    this.emulator.bus.send('net0-receive', frame);
  }

  // --- links -------------------------------------------------------------------------

  handle(msg) {
    if (this.closed) return;
    if (msg.type === 'joined') this.add(msg.slot);
    else if (msg.type === 'left') this.remove(msg.slot);
    else if (msg.type === 'offer') this.answer(msg);
    else if (msg.type === 'answer' || msg.type === 'candidate') {
      const link = this.links.get(msg.from);
      if (!link?.pc || link.cid !== msg.cid) return; // for an old connection
      if (msg.type === 'answer')
        link.pc.setRemoteDescription(msg.sdp).catch((e) => this.warn(link, e));
      else link.pc.addIceCandidate(msg.candidate).catch((e) => this.warn(link, e));
    }
  }

  // A player is in the room: a new link, replacing any old one. The higher slot offers;
  // the lower one waits for the offer.
  add(slot) {
    if (slot === this.slot) return;
    this.remove(slot, false);
    const link = {
      slot,
      state: null,
      pc: null,
      dc: null,
      cid: null,
      retried: false,
      timer: 0,
      deadline: 0,
    };
    this.links.set(slot, link);
    this.setState(link, 'connecting');
    if (this.slot > slot) this.offer(link);
  }

  remove(slot, gone = true) {
    const link = this.links.get(slot);
    if (!link) return;
    this.links.delete(slot);
    clearTimeout(link.timer);
    clearTimeout(link.deadline);
    link.pc?.close();
    if (gone) {
      this.onLink(slot, null);
      this.checkSettled();
    }
  }

  connection(link, cid) {
    link.pc?.close();
    const pc = new this.RTC({ iceServers: this.iceServers });
    // Negotiated: both sides make the same channel, so neither waits for ondatachannel.
    const dc = pc.createDataChannel('eth', {
      negotiated: true,
      id: 0,
      ordered: false,
      maxRetransmits: 0,
    });
    dc.binaryType = 'arraybuffer';
    Object.assign(link, { pc, dc, cid });
    const current = () => !this.closed && this.links.get(link.slot) === link && link.pc === pc;
    dc.onopen = () => current() && this.opened(link, pc);
    dc.onclose = () => current() && this.lost(link);
    dc.onmessage = (e) => current() && this.receive(link, e.data);
    pc.onicecandidate = (e) => {
      if (e.candidate && current()) {
        this.signal({ type: 'candidate', to: link.slot, cid, candidate: e.candidate.toJSON() });
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && current()) this.lost(link, true);
    };
    clearTimeout(link.deadline);
    link.deadline = setTimeout(() => {
      if (current() && !OPEN.has(link.state)) this.lost(link, true);
    }, CONNECT_MS);
    return pc;
  }

  async offer(link) {
    const pc = this.connection(link, newCid());
    try {
      await pc.setLocalDescription();
      if (link.pc !== pc) return;
      this.signal({
        type: 'offer',
        to: link.slot,
        cid: link.cid,
        sdp: pc.localDescription.toJSON(),
      });
    } catch (e) {
      this.warn(link, e);
    }
  }

  async answer(msg) {
    let link = this.links.get(msg.from);
    if (!link) {
      // An offer before its `joined` (it can't, with the Worker's ordering, but cheap to allow).
      this.add(msg.from);
      link = this.links.get(msg.from);
    }
    clearTimeout(link.timer);
    const pc = this.connection(link, msg.cid);
    this.setState(link, link.state === 'reconnecting' ? 'reconnecting' : 'connecting');
    try {
      await pc.setRemoteDescription(msg.sdp);
      await pc.setLocalDescription();
      if (link.pc !== pc) return;
      this.signal({
        type: 'answer',
        to: link.slot,
        cid: msg.cid,
        sdp: pc.localDescription.toJSON(),
      });
    } catch (e) {
      this.warn(link, e);
    }
  }

  async opened(link, pc) {
    clearTimeout(link.deadline);
    link.retried = false;
    this.setState(link, 'direct');
    const route = await this.route(pc);
    if (link.pc === pc && OPEN.has(link.state)) this.setState(link, route);
  }

  // The connection failed (or timed out), or its channel closed. The higher slot tries one
  // new connection; the lower one waits for it.
  lost(link, failed = false) {
    const pc = link.pc;
    if (link.lostPc === pc) return; // the channel closing and the connection failing
    link.lostPc = pc;
    clearTimeout(link.deadline);
    if (this.slot < link.slot) {
      this.setState(link, failed ? 'failed' : 'reconnecting');
      return;
    }
    if (link.retried) {
      pc.close();
      this.setState(link, 'failed');
      return;
    }
    link.retried = true;
    this.setState(link, 'reconnecting');
    link.timer = setTimeout(() => {
      if (!this.closed && this.links.get(link.slot) === link && link.pc === pc) this.offer(link);
    }, RETRY_MS);
  }

  // 'relay' if the connection goes through TURN, else 'direct'.
  async route(pc) {
    try {
      const stats = await pc.getStats();
      let pair = null;
      for (const r of stats.values()) {
        if (r.type === 'transport' && r.selectedCandidatePairId) {
          pair = stats.get(r.selectedCandidatePairId);
        }
      }
      // Firefox has no selectedCandidatePairId.
      pair ??= [...stats.values()].find(
        (r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded',
      );
      const types = [pair?.localCandidateId, pair?.remoteCandidateId].map(
        (id) => stats.get(id)?.candidateType,
      );
      return types.includes('relay') ? 'relay' : 'direct';
    } catch {
      return 'direct';
    }
  }

  setState(link, state) {
    if (link.state === state) return;
    link.state = state;
    this.onLink(link.slot, state);
    this.checkSettled();
  }

  // Every link is open or failed: the Command can start without missing a player.
  settled() {
    return [...this.links.values()].every((l) => SETTLED.has(l.state));
  }

  // Resolves when settled() is true, or after timeoutMs, whichever comes first.
  whenSettled(timeoutMs) {
    if (this.settled()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }

  checkSettled() {
    if (this.settled()) for (const done of [...this.waiters]) done();
  }

  signal(msg) {
    if (!this.closed) this.signaling.send(msg);
  }

  warn(link, err) {
    console.log(`Lan: player ${link.slot}:`, err);
  }

  close() {
    if (this.closed) return;
    for (const slot of [...this.links.keys()]) this.remove(slot, false);
    this.closed = true;
    this.emulator.remove_listener('net0-send', this.onFrame);
    this.signaling.onmessage = null;
    for (const done of [...this.waiters]) done();
  }
}
