// PROTOTYPE, delete me: time the containerd Playground in node.
import path from "node:path";
import url from "node:url";
import { V86 } from "v86";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const out = `${path.join(here, "../out")}/`;
const { v86Options, snapshotUrl } = await import(path.join(out, "config.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emulator = new V86({ ...v86Options(out), initial_state: { url: snapshotUrl(out) } });
let serial = "";
emulator.add_listener("serial0-output-byte", (b) => {
  serial += String.fromCharCode(b);
});
await new Promise((r) => emulator.add_listener("emulator-ready", r));
await sleep(300);
const prompt = (s) => s.endsWith("# ") || s.endsWith("# \x1b[6n");
async function waitPrompt(mark, ms = 300_000) {
  const t = Date.now();
  while (!prompt(serial.slice(mark))) {
    if (Date.now() - t > ms) throw new Error(`timeout: ${JSON.stringify(serial.slice(mark))}`);
    await sleep(20);
  }
  return (Date.now() - t) / 1000;
}
let mark = serial.length;
emulator.serial0_send(`24 80 ${process.env.START ?? "playterminal-containerd"}\n`);
console.log(`start -> prompt: ${(await waitPrompt(mark)).toFixed(1)} s`);
async function run(cmd) {
  mark = serial.length;
  emulator.serial0_send(`${cmd}\n`);
  const s = await waitPrompt(mark);
  const o = serial
    .slice(mark)
    .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[a-zA-Z]`, "g"), "")
    .trim();
  console.log(`[${s.toFixed(1)} s] ${cmd}\n  ${o.split("\r\n").slice(1, -1).join("\n  ")}`);
}
for (const c of (process.argv[2] ?? "").split(";;").filter(Boolean)) await run(c);
process.exit(0);
