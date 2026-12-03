// Restore out/config.mjs's Snapshot in three VMs in one node process and check that hunt, the
// multiplayer Game, works over a network like the page's. A switch stands in for
// site/src/scripts/lan.js's WebRTC links: it sends broadcasts to every VM, and unicast frames
// to the VM whose slot MAC they're for (lan.js's slotOf). Each VM is set up with lan.js's
// setupLine, then runs games/hunt.toml's Command:
//  1. all three start hunt at once, press no keys, reach the game (no team prompt, no menu:
//     image/hunt-no-prompts.patch), and each sees the other two: one game;
//  2. the host (player 1: every hunt joins the lowest address) quits hunt, its VM stays: the
//     other two play on;
//  3. the host's VM vanishes: the others' Commands end within about 10 s (TCP keepalive and
//     user timeout, same patch), and when relaunched they meet in one new game.
// Exits non-zero on failure.
import { readFileSync } from "node:fs";
import path from "node:path";
import url from "node:url";
import { V86 } from "v86";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const out = `${path.join(here, "../out")}/`;
const { v86Options, snapshotUrl, READY, END } = await import(path.join(out, "config.mjs"));
const { setupLine, slotOf } = await import(path.join(here, "../../site/src/scripts/lan.js"));

const TIMEOUT_MS = 30_000;
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(2)} s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const command = readFileSync(path.join(here, "../../games/hunt.toml"), "utf8").match(
  /^command = "([^"]*)"/m,
)?.[1];

const vms = new Map(); // slot -> { slot, emulator, serial, alive }

function fail(msg) {
  console.error(`FAIL: ${msg}. ttyS0 tails:`);
  for (const o of vms.values())
    console.error(`  player ${o.slot}:`, JSON.stringify(o.serial.slice(-400)));
  process.exit(1);
}
if (!command?.includes("{name}")) fail("no command line with {name} in games/hunt.toml");

async function until(cond, what, ms = TIMEOUT_MS) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) fail(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

async function restore(slot) {
  const emulator = new V86({ ...v86Options(out), initial_state: { url: snapshotUrl(out) } });
  const o = { slot, emulator, serial: "", alive: true };
  emulator.add_listener("serial0-output-byte", (b) => {
    o.serial += String.fromCharCode(b);
  });
  await new Promise((r) => emulator.add_listener("emulator-ready", r));
  emulator.bus.register("net0-send", (frame) => {
    if (!o.alive) return;
    const copy = new Uint8Array(frame);
    const to = copy[0] & 1 ? [...vms.values()].filter((v) => v !== o) : [vms.get(slotOf(copy))];
    for (const v of to) if (v?.alive) v.emulator.bus.send("net0-receive", copy);
  });
  vms.set(slot, o);
  return o;
}

// Run a launch line on one VM and return its output up to END.
async function run(o, line) {
  const mark = o.serial.length;
  o.emulator.serial0_send(`24 80 ${line}\n`);
  await until(
    () => o.serial.slice(mark).includes(END + READY),
    `player ${o.slot}: END after ${line}`,
  );
  const s = o.serial.slice(mark);
  return s.slice(0, s.indexOf(END));
}

const nameOf = (o) => `p${o.slot}`;
// Start hunt on every VM in `list` at once; return each one's serial mark.
function hunt(list) {
  const marks = new Map();
  for (const o of list) {
    marks.set(o.slot, o.serial.length);
    o.emulator.serial0_send(`24 80 ${command.replaceAll("{name}", nameOf(o))}\n`);
  }
  return marks;
}
const since = (o, marks) => o.serial.slice(marks.get(o.slot));
// Every player in `list` sees every other one's name, with no keys pressed.
const oneGame = (list, marks) =>
  until(
    () => list.every((o) => list.every((p) => p === o || since(o, marks).includes(nameOf(p)))),
    `${list.map(nameOf).join(", ")} to see each other in one game`,
  );

const [A, B, C] = [await restore(1), await restore(2), await restore(3)];
console.log(`three Snapshots restored at ${secs()}`);
for (const o of [A, B, C]) await run(o, setupLine(o.slot));
const ping = await run(C, "ping -c 2 -W 5 10.0.0.1 >/dev/null && echo PING-OK");
if (!ping.includes("PING-OK")) fail("player 3 can't ping player 1 after setupLine");
console.log(`networks set up, player 3 pings player 1: ok at ${secs()}`);

// 1.
let marks = hunt([A, B, C]);
await until(
  () => [A, B, C].every((o) => since(o, marks).includes("Ammo:")),
  "hunt to draw on every VM",
);
for (const o of [A, B, C])
  if (/team|Pick one/i.test(since(o, marks))) fail(`player ${o.slot}'s hunt asked something`);
await oneGame([A, B, C], marks);
console.log(`three hunts started at once reach one game with no keys: ok at ${secs()}`);

// 2. Ctrl-C asks "Really quit?"
A.emulator.serial0_send("\x03");
await until(() => since(A, marks).includes("Really quit"), "player 1's hunt to ask about quitting");
A.emulator.serial0_send("y");
await until(() => since(A, marks).includes(END + READY), "player 1's hunt to end");
await sleep(3000);
for (const o of [B, C]) {
  const before = o.serial.length;
  o.emulator.serial0_send("f"); // fire
  await until(() => o.serial.length > before, `player ${o.slot}'s hunt to answer a key`, 3000);
  if (since(o, marks).includes(END)) fail(`player ${o.slot}'s hunt ended with the host's`);
}
console.log(`the host quits hunt, the others play on: ok at ${secs()}`);

// 3.
A.alive = false;
A.emulator.destroy();
vms.delete(1);
const gone = Date.now();
await until(
  () => [B, C].every((o) => since(o, marks).includes(END + READY)),
  "the others' Commands to end after the host's VM vanished",
  12_000,
);
console.log(
  `the host's VM vanishes, the others' Commands end after ${(Date.now() - gone) / 1000} s: ok`,
);
marks = hunt([B, C]);
await oneGame([B, C], marks);
console.log(`relaunched, they meet in one new game: ok at ${secs()}`);

console.log("PASS");
for (const o of vms.values()) o.emulator.destroy();
process.exit(0);
