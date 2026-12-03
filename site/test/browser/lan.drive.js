// The LAN module (src/scripts/lan.js) in a real browser: two pages of one browser, each with
// a TerminalWindow on a multiplayer VM, joined over real RTCPeerConnections. A
// BroadcastChannel stands in for the rooms Worker (`to` addressing, `from` added, `joined`).
//
// Not part of `node --test` (the repo has no browser runner): start `mise run site:dev`
// (it serves src/ through Vite and the VM files from vm/out at /v86/), then run this
// function with the Playwright MCP's browser_run_code. It checks:
//   1. the two VMs ping each other, after the network setup and the wait for the link;
//   2. a closed connection comes back (the higher slot opens a new one);
//   3. a rejoined slot (a new page in slot 2) replaces the old connection.
// It returns { ok, steps }; ok is false if any check failed.
async (page) => {
  const BASE = 'http://localhost:4321';
  const ctx = page.context();
  for (const p of ctx.pages()) if (p !== page) await p.close();
  const room = `lan-test-${Date.now()}`;
  const steps = [];
  const sleep = (ms) => page.waitForTimeout(ms);

  async function player(p, slot, peers) {
    await p.goto(`${BASE}/game/robots/`);
    await p.evaluate(
      async ({ slot, peers, room }) => {
        const { TerminalWindow } = await import('/src/scripts/terminal-window.js');
        const bc = new BroadcastChannel(room);
        const signaling = { send: (m) => bc.postMessage({ ...m, from: slot }) };
        bc.onmessage = ({ data: m }) => {
          if (m.to === slot || (m.type === 'joined' && m.slot !== slot)) signaling.onmessage?.(m);
        };
        window.links = {};
        window.serial = '';
        window.tw = new TerminalWindow({
          base: '/v86/',
          name: `player ${slot}`,
          command: 'sh',
          lan: {
            slot,
            signaling,
            peers,
            iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
            onLink: (s, state) => {
              window.links[s] = state;
            },
          },
          onOpen() {
            window.tw.emulator.add_listener('serial0-output-byte', (b) => {
              window.serial += String.fromCharCode(b);
            });
          },
        });
        bc.postMessage({ type: 'joined', slot, from: slot });
      },
      { slot, peers, room },
    );
  }

  // Runs ping in the page's shell; true if all 3 replies came back.
  async function ping(p, ip) {
    // The shell is up once the setup ran and the Command started.
    await p.waitForFunction(() => window.serial.includes('# '), null, { timeout: 120000 });
    // The shell asks the terminal for the cursor position as it starts; typing before that
    // settles loses the start of the line.
    await p.waitForTimeout(1000);
    const mark = await p.evaluate(() => window.serial.length);
    await p.evaluate((ip) => window.tw.emulator.serial0_send(`ping -c 3 -W 2 ${ip}\n`), ip);
    try {
      await p.waitForFunction((m) => /packet loss/.test(window.serial.slice(m)), mark, {
        timeout: 30000,
      });
    } catch {}
    const out = await p.evaluate((m) => window.serial.slice(m), mark);
    return {
      ok: /3 packets received/.test(out),
      out: out.match(/.*packet loss.*/)?.[0] ?? out.slice(-200),
    };
  }

  const check = (name, ok, detail) => steps.push({ name, ok, ...detail });

  const a = page;
  const b = await ctx.newPage();
  await player(a, 1, []);
  await player(b, 2, [1]);
  let pa = await ping(a, '10.0.0.2');
  const pb = await ping(b, '10.0.0.1');
  check('1. the VMs ping each other', pa.ok && pb.ok, {
    a: pa.out,
    b: pb.out,
    links: [await a.evaluate(() => window.links), await b.evaluate(() => window.links)],
  });

  // 2. Player 1 drops its connection; player 2, the offerer, sees its channel close.
  await a.evaluate(() => window.tw.lan.links.get(2).pc.close());
  await sleep(4000);
  pa = await ping(a, '10.0.0.2');
  check('2. a closed connection comes back', pa.ok, {
    a: pa.out,
    offers: await b.evaluate(() => window.tw.lan.links.get(1).cid),
    links: [await a.evaluate(() => window.links), await b.evaluate(() => window.links)],
  });

  // 3. Slot 2 joins again from a new page (a reload): it replaces the old connection.
  const oldCid = await a.evaluate(() => window.tw.lan.links.get(2).cid);
  await b.close();
  const c = await ctx.newPage();
  await player(c, 2, [1]);
  const pc = await ping(c, '10.0.0.1'); // waits for the new VM's shell
  pa = await ping(a, '10.0.0.2');
  const newCid = await a.evaluate(() => window.tw.lan.links.get(2).cid);
  check('3. a rejoined slot replaces its old connection', pa.ok && pc.ok && newCid !== oldCid, {
    a: pa.out,
    c: pc.out,
    oldCid,
    newCid,
  });

  return { ok: steps.every((s) => s.ok), steps };
}
