// The Worker that runs tls.wasm (main.go), off the page's main thread: served as
// tls-worker-<hash>.mjs and started by intercept.mjs, which owns the guest's connections and
// does the fetch() calls (v86's fetch backend is in the page). A module Worker in a browser,
// a worker_threads Worker in node.
//
// Messages from intercept.mjs:
//   {type: "init", goRuntime, wasm}       wasm: the module's URL, or its bytes
//   {type: "open", id}                    a guest connection to port 443
//   {type: "data", id, bytes}             bytes from the guest
//   {type: "eof", id}                     the guest closed its side
//   {type: "head", req, status, statusText, headers}  fetch() answered request `req`
//   {type: "chunk", req, bytes}           the next piece of its body
//   {type: "end", req}                    the end of its body
//   {type: "error", req, message}         fetch() or reading its body failed
// Messages to intercept.mjs:
//   {type: "ready", ca} or {type: "failed", message}
//   {type: "write", id, bytes}            bytes to send to the guest
//   {type: "close", id, warmUp}           close the connection; warmUp: it was a warm-up
//   {type: "fetch", req, id, url, method, headers, body}

let post;
let listen;
if (typeof WorkerGlobalScope !== "undefined") {
  // Listen before any await, so that no message is missed.
  post = (message, transfer = []) => self.postMessage(message, transfer);
  listen = (handler) => self.addEventListener("message", (e) => handler(e.data));
} else {
  const { parentPort } = await import("node:worker_threads"); // queues messages until on()
  post = (message, transfer = []) => parentPort.postMessage(message, transfer);
  listen = (handler) => parentPort.on("message", handler);
}

let api; // globalThis.playterminalTls, once the module runs
const conns = new Map(); // intercept.mjs's connection id -> the module's
const requests = new Map(); // request id -> handlers for its head, body and failure
let nextRequest = 0;

async function init({ goRuntime, wasm }) {
  // Go's wasm_exec.js: a plain script that defines globalThis.Go.
  await import(/* @vite-ignore */ goRuntime);
  const go = new globalThis.Go();
  const { instance } =
    typeof wasm === "string"
      ? await WebAssembly.instantiateStreaming(fetch(wasm), go.importObject)
      : await WebAssembly.instantiate(wasm, go.importObject);
  go.run(instance); // returns when the module exits, which it doesn't
  api = globalThis.playterminalTls;
  post({ type: "ready", ca: api.ca() });
}

// The module's fetch(): ask intercept.mjs, and hand the module a body it reads piece by piece.
function fetchFor(id) {
  return (url, method, headers, body) =>
    new Promise((resolve, reject) => {
      const req = ++nextRequest;
      const pieces = [];
      let ended = false;
      let failure = null;
      let wake = null;
      const settle = () => {
        wake?.();
        wake = null;
      };
      const read = async () => {
        if (pieces.length === 0 && !ended && !failure) await new Promise((r) => (wake = r));
        if (pieces.length > 0) return pieces.shift();
        if (failure) throw failure;
        return null;
      };
      requests.set(req, {
        head: (m) =>
          resolve({ status: m.status, statusText: m.statusText, headers: m.headers, read }),
        chunk: (m) => {
          pieces.push(m.bytes);
          settle();
        },
        end: () => {
          ended = true;
          requests.delete(req);
          settle();
        },
        error: (m) => {
          failure = new Error(m.message);
          requests.delete(req);
          reject(failure); // before head: the module answers 502
          settle();
        },
      });
      post({ type: "fetch", req, id, url, method, headers, body }, body ? [body.buffer] : []);
    });
}

listen((m) => {
  switch (m.type) {
    case "init":
      init(m).catch((err) => post({ type: "failed", message: String(err?.stack ?? err) }));
      break;
    case "open": {
      const write = (bytes) => post({ type: "write", id: m.id, bytes }, [bytes.buffer]);
      const close = (warmUp) => {
        conns.delete(m.id);
        post({ type: "close", id: m.id, warmUp });
      };
      conns.set(m.id, api.open(write, close, fetchFor(m.id)));
      break;
    }
    case "data":
      if (conns.has(m.id)) api.data(conns.get(m.id), m.bytes);
      break;
    case "eof":
      if (conns.has(m.id)) api.eof(conns.get(m.id));
      break;
    default:
      requests.get(m.req)?.[m.type](m);
  }
});
