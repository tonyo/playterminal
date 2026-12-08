// Restore the Snapshot out/config.mjs names in node and check the launcher protocol over serial0 only:
//  1. ttyS0 is quiet after the restore;
//  2. "24 80 sh -c ..." runs at that size, without echoing the line, then prints END;
//  3. the launcher is READY again and runs "24 80 robots", which draws its board;
//  4. Ctrl-C ends robots with END, the launcher is READY again (once), and runs the
//     next line;
//  5. every Game's Command in ../games/*.toml is installed, and so are hunt and huntd; hunt
//     alone reaches a game against its own huntd with no keys pressed;
//  6. tetris keeps drawing with no input: its drop timer fires, so the pieces fall;
//  7. Ctrl-D does not make adventure loop on end of input;
//  8. every Playground's Command in ../playgrounds/*.toml starts a shell that runs a line
//     and exits on `exit`, with terminfo for its TERM;
//  9. a Playground with network = "fetch", restored with v86's fetch backend and the HTTPS
//     interceptor (tls.mjs), gets an address over DHCP, and its HTTP and HTTPS requests reach
//     fetch() (stubbed: no internet; its HTTPS response body comes in two pieces), while its
//     two background HTTPS warm-up requests are answered by the interceptor; its apk
//     repositories are the main and community ones, over HTTPS (the apk proxy, ../../proxy/).
// Exits non-zero on failure.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import url from "node:url";
import { V86 } from "v86";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const out = `${path.join(here, "../out")}/`;
const { v86Options, snapshotUrl, libv86Url, tlsFiles, READY, END } = await import(
  path.join(out, "config.mjs")
);

const TIMEOUT_MS = 30_000;
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(2)} s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// node boots the v86 package; the page loads the libv86.js that config.mjs names instead.
if (!existsSync(libv86Url(out))) {
  console.error(`FAIL: config.mjs names ${libv86Url(out)}, which is missing`);
  process.exit(1);
}

// What site/src/scripts/terminal-window.js passes for network = "fetch".
const FETCH_NETWORK = { net_device: { type: "ne2k", relay_url: "fetch" } };

let emulator;
let serial = "";
async function restore(extra = {}) {
  emulator = new V86({ ...v86Options(out), initial_state: { url: snapshotUrl(out) }, ...extra });
  serial = "";
  emulator.add_listener("serial0-output-byte", (b) => {
    serial += String.fromCharCode(b);
  });
  await new Promise((r) => emulator.add_listener("emulator-ready", r));
}

function fail(msg) {
  console.error(`FAIL: ${msg}. ttyS0 so far:`, JSON.stringify(serial));
  process.exit(1);
}
async function until(cond, what) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > TIMEOUT_MS) fail(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
// Send a launch line; resolve with everything up to END once the launcher is READY again.
async function launch(line, during) {
  const mark = serial.length;
  emulator.serial0_send(`${line}\n`);
  if (during) await during(mark);
  await until(
    () => serial.slice(mark).includes(END + READY),
    `END and READY after ${JSON.stringify(line)}`,
  );
  const s = serial.slice(mark);
  return s.slice(0, s.indexOf(END));
}

await restore();
console.log(`Snapshot restored, emulator ready at ${secs()}`);
await sleep(500);
if (serial !== "") fail("ttyS0 not quiet after restore");
console.log("ttyS0 quiet after restore: ok");

const probe = await launch("24 80 stty size; echo TERM=$TERM");
console.log(`probe -> ${JSON.stringify(probe)} at ${secs()}`);
if (probe.includes("stty size")) fail("the launch line was echoed");
if (!probe.endsWith("24 80\r\nTERM=vt100\r\n")) fail("unexpected size or TERM");

const drawn = await launch("24 80 robots", async (mark) => {
  await until(() => {
    const s = serial.slice(mark);
    return s.includes("\x1b[") && s.includes("@") && s.includes("+") && s.length > 500;
  }, "robots to draw");
  await sleep(500);
  console.log(`robots drew ${serial.length - mark} bytes at ${secs()}`);
  console.log("robots output (head):", JSON.stringify(serial.slice(mark, mark + 300)));
  emulator.serial0_send("\x03");
});
console.log(`Ctrl-C ended robots with END, launcher READY again at ${secs()}`);
if (drawn.includes("localhost")) fail("a login prompt or motd reached ttyS0");

// The page starts the next Game on READY, so Ctrl-C must leave exactly one, and the
// launcher must still read the next line.
await sleep(500);
const afterEnd = serial.slice(serial.lastIndexOf(END));
if (afterEnd !== END + READY)
  fail(`expected one READY after Ctrl-C, got ${JSON.stringify(afterEnd)}`);
const again = await launch("24 80 echo again");
if (!again.endsWith("again\r\n")) fail("the launcher did not run the next line after Ctrl-C");
console.log(`one READY after Ctrl-C, next line runs: ok at ${secs()}`);

// The program each Command runs: its first word, after any stty setup. The Game files are
// plain enough that the command line can be read without a TOML parser.
const library = path.join(here, "../../games");
const programs = readdirSync(library)
  .filter((name) => name.endsWith(".toml"))
  .map((name) => {
    const m = readFileSync(path.join(library, name), "utf8").match(
      /^command = "(?:stty [^;"]*; )?([^\s";]+)[^"]*"/m,
    );
    if (!m) fail(`no command line in games/${name}`);
    return m[1];
  });
if (programs.length === 0) fail("no Games found in games/");
const found = await launch(
  `24 80 for p in ${programs.join(" ")}; do command -v $p >/dev/null || echo MISSING $p; done`,
);
if (found.includes("MISSING")) fail(`Commands not in the VM Image: ${JSON.stringify(found)}`);
console.log(`every Game's Command is installed (${programs.join(", ")}): ok at ${secs()}`);

// hunt, for the multiplayer Game (image/hunt-*.patch): with loopback up and no other VM, it
// starts its own huntd and reaches the maze with no keys pressed (no team prompt, no menu).
const huntd = await launch(
  "24 80 test -x /usr/bin/hunt && test -x /usr/sbin/huntd && echo HAS-HUNT",
);
if (!huntd.includes("HAS-HUNT")) fail("hunt or huntd is not in the VM Image");
await launch("24 80 ip link set lo up; hunt -n verify", async (mark) => {
  await until(() => serial.slice(mark).includes("verify"), "hunt to reach the maze");
  await sleep(500);
  const s = serial.slice(mark);
  if (/team|Pick one/i.test(s)) fail(`hunt asked something: ${JSON.stringify(s.slice(-300))}`);
  // Ctrl-C asks "Really quit?"
  emulator.serial0_send("\x03");
  await until(() => serial.slice(mark).includes("Really quit"), "hunt to ask about quitting");
  emulator.serial0_send("y");
});
console.log(`hunt and huntd are installed, and hunt reaches a game alone: ok at ${secs()}`);

// Micro Tetris drops pieces from a SIGALRM timer (see image/micro-tetris-timer.patch).
await launch("24 80 tetris", async (mark) => {
  await until(() => serial.slice(mark).includes("quit"), "tetris to draw");
  await sleep(500);
  const drawn = serial.length;
  await until(() => serial.length > drawn + 50, "a tetris piece to fall with no input");
  emulator.serial0_send("\x03");
});
console.log(`tetris pieces fall on their own: ok at ${secs()}`);

// At end of input adventure loops forever, so its Command makes Ctrl-D an ordinary key.
const adventure = readFileSync(path.join(library, "adventure.toml"), "utf8");
await launch(`24 80 ${adventure.match(/^command = "([^"]*)"/m)[1]}`, async (mark) => {
  await until(() => serial.slice(mark).includes("down a gully"), "adventure to start");
  await sleep(500);
  const started = serial.length;
  emulator.serial0_send("\x04");
  await sleep(2000);
  if (serial.length - started > 200) fail("adventure loops after Ctrl-D");
  emulator.serial0_send("\x03");
});
console.log(`Ctrl-D does not make adventure loop: ok at ${secs()}`);

// A Playground's Command starts an interactive shell, with a TERM the VM Image has terminfo
// for. The arithmetic shows the shell ran the line: its echo has "6*7", not "42".
const playgrounds = path.join(here, "../../playgrounds");
const shells = readdirSync(playgrounds).filter((name) => name.endsWith(".toml"));
if (shells.length === 0) fail("no Playgrounds found in playgrounds/");
// Start a Playground's Command, type `line` at its prompt, and return its output.
function shell(command, line, what) {
  return launch(`24 80 ${command}`, async (mark) => {
    // BusyBox ash asks the terminal for the cursor position (ESC[6n) after the prompt; xterm.js
    // answers in the page, and ash carries on without an answer.
    await until(() => {
      const s = serial.slice(mark);
      return s.endsWith("# ") || s.endsWith("# \x1b[6n");
    }, `the prompt of ${what}`);
    emulator.serial0_send(`${line}\n`);
  });
}
const networked = [];
for (const name of shells) {
  const toml = readFileSync(path.join(playgrounds, name), "utf8");
  const m = toml.match(/^command = "([^"]*)"/m);
  if (!m) fail(`no command line in playgrounds/${name}`);
  if (/^network = "fetch"$/m.test(toml)) networked.push({ name, command: m[1] });
  const session = await shell(
    m[1],
    "echo $((6*7)); ls /etc/terminfo/?/$TERM /usr/share/terminfo/?/$TERM 2>/dev/null | grep -q . && echo has-terminfo; exit",
    `playgrounds/${name}`,
  );
  if (!/\r\n42\r\nhas-terminfo\r\n/.test(session))
    fail(`playgrounds/${name} did not run the line: ${JSON.stringify(session)}`);
}
console.log(`every Playground starts a shell (${shells.join(", ")}): ok at ${secs()}`);

// The fetch backend: v86's fake router answers DHCP and DNS, and turns HTTP on port 80 into
// fetch(); tls.mjs does the same for HTTPS on port 443, once the Command has added its CA to
// the guest's trust store. fetch() is stubbed here to echo the method and URL, before attach()
// wraps it to drop the guest's User-Agent.
const files = tlsFiles(out);
const { loadTls } = await import(files.glue);
const tls = await loadTls(files, readFileSync(files.wasm));
for (const { name, command } of networked) {
  emulator.destroy();
  await restore(FETCH_NETWORK);
  const fetched = [];
  const agents = [];
  emulator.network_adapter.fetch = async (url, { method, headers }) => {
    fetched.push(`${method} ${url}`);
    if (headers.has("user-agent")) agents.push(`${method} ${url}`);
    // The body in two pieces, the second later: the interceptor streams it.
    const pieces = [`fetched ${method} `, `${url}\n`].map((s) => new TextEncoder().encode(s));
    const body = new ReadableStream({
      async pull(controller) {
        if (pieces.length === 1) await sleep(200);
        if (pieces.length > 0) controller.enqueue(pieces.shift());
        else controller.close();
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/plain" } });
  };
  await tls.attach(emulator);
  const warmed = tls.warmUps();
  await sleep(500);
  const session = await shell(
    command,
    "ip -4 addr show eth0 | grep -o 'inet [0-9.]*'; wget -qO- http://example.com/x; " +
      "wget -qO- --post-data=a=1 https://example.com/y; cat /etc/apk/repositories; exit",
    `playgrounds/${name} with the fetch backend`,
  );
  if (!session.includes("inet 192.168.86.100"))
    fail(`playgrounds/${name} got no address over DHCP: ${JSON.stringify(session)}`);
  if (!session.includes("fetched GET http://example.com/x"))
    fail(`playgrounds/${name}: HTTP did not reach fetch(): ${JSON.stringify(session)}`);
  if (!session.includes("fetched POST https://example.com/y"))
    fail(`playgrounds/${name}: HTTPS did not reach fetch(): ${JSON.stringify(session)}`);
  // The image's default repositories are dl-cdn's, which don't allow CORS.
  const proxy = command.match(/\br=(https:\/\/[^;\s]+\/alpine\/v3\.21);/)?.[1];
  if (!proxy) fail(`playgrounds/${name}: no apk proxy URL (r=...) in its Command`);
  if (!session.includes(`\r\n${proxy}/main\r\n${proxy}/community\r\n`))
    fail(`playgrounds/${name}: apk repositories not set to ${proxy}: ${JSON.stringify(session)}`);
  await until(() => tls.warmUps() - warmed === 2, `playgrounds/${name}: two warm-up requests`);
  if (fetched.length !== 2) fail(`expected 2 fetch() calls, got ${JSON.stringify(fetched)}`);
  if (agents.length > 0) fail(`the guest's User-Agent reached fetch(): ${JSON.stringify(agents)}`);
}
console.log(
  `networked Playgrounds get DHCP, HTTP and HTTPS via fetch() without User-Agent, warm HTTPS up, and set apk's repositories: ok at ${secs()}`,
);

console.log("PASS");
emulator.destroy();
process.exit(0);
