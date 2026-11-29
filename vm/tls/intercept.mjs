// HTTPS for a VM on v86's fetch backend, which by itself only turns HTTP on port 80 into
// fetch(). tls.wasm (main.go) terminates the guest's TLS connections to port 443 with
// certificates from a CA it makes, and hands each decrypted request to the same fetch() the
// backend uses; so CORS decides what the guest can read, as for HTTP. It runs in a Worker
// (worker.mjs); this module, in the page, passes it the guest's bytes and does its fetch()
// calls, streaming the bodies back.
//
//   const tls = await loadTls(tlsFiles(base));         // once per page
//   emulator.add_listener("emulator-ready", async () => {
//     await tls.attach(emulator);                      // before the guest opens connections
//   });
//
// In node, pass the module's bytes too: loadTls(files, bytes). The browser Worker fetches it.
// attach() also wraps emulator.network_adapter.fetch to drop the guest's User-Agent; replace that
// function (a stub, say) before attach(), not after. It writes the CA certificate to CA_FILE in the guest; the guest must add it to its
// trust store (/etc/ssl/certs/ca-certificates.crt) before it makes HTTPS requests, and can then
// warm OpenSSL up with requests to WARM_UP_URL, which never reach fetch().

export const CA_FILE = "/etc/ssl/certs/playterminal-ca.pem";
export const WARM_UP_URL = "https://192.168.86.1/";

let loaded;

export function loadTls(files, wasm) {
  loaded ??= start(files, wasm);
  return loaded;
}

// A Worker running `url`, as { post(message, transfer), listen(handler), failed(handler) }.
async function spawn(url) {
  if (typeof Worker !== "undefined") {
    const worker = new Worker(url, { type: "module" });
    return {
      post: (message, transfer = []) => worker.postMessage(message, transfer),
      listen: (handler) => worker.addEventListener("message", (e) => handler(e.data)),
      failed: (handler) => worker.addEventListener("error", (e) => handler(e.message)),
    };
  }
  const { Worker: NodeWorker } = await import("node:worker_threads");
  const worker = new NodeWorker(url);
  worker.unref(); // don't keep node running
  return {
    post: (message, transfer = []) => worker.postMessage(message, transfer),
    listen: (handler) => worker.on("message", handler),
    failed: (handler) => worker.on("error", (err) => handler(String(err?.stack ?? err))),
  };
}

// `bytes`, or a copy of them, that owns its whole ArrayBuffer and so can be transferred: the
// data may be a view of a larger buffer (a stream's, node's Buffer pool), from another realm.
const own = (bytes) =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : new Uint8Array(bytes);

async function start(files, wasm) {
  const worker = await spawn(files.worker);
  const conns = new Map(); // id -> { conn, emulator }
  let nextId = 0;
  let warmUps = 0;

  // fetch() through the connection's emulator, streaming the body to the Worker.
  async function fetchFor(m) {
    const { emulator } = conns.get(m.id) ?? {};
    try {
      if (!emulator) throw new Error("the connection is closed");
      const opts = { method: m.method, headers: m.headers, body: m.body ?? undefined };
      const response = await emulator.network_adapter.fetch(m.url, opts);
      worker.post({
        type: "head",
        req: m.req,
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers],
      });
      const reader = response.body?.getReader();
      for (;;) {
        const { done, value } = reader ? await reader.read() : { done: true };
        if (done) break;
        const bytes = own(value);
        worker.post({ type: "chunk", req: m.req, bytes }, [bytes.buffer]);
      }
      worker.post({ type: "end", req: m.req });
    } catch (err) {
      worker.post({ type: "error", req: m.req, message: String(err) });
    }
  }

  const ready = new Promise((resolve, reject) => {
    worker.failed((message) => reject(new Error(`TLS worker: ${message}`)));
    worker.listen((m) => {
      switch (m.type) {
        case "ready":
          resolve(m.ca);
          break;
        case "failed":
          reject(new Error(`TLS worker: ${m.message}`));
          break;
        case "write":
          conns.get(m.id)?.conn.write(m.bytes);
          break;
        case "close":
          if (m.warmUp) warmUps++;
          conns.get(m.id)?.conn.close();
          conns.delete(m.id);
          break;
        case "fetch":
          fetchFor(m);
          break;
      }
    });
  });
  const bytes = wasm && own(wasm);
  worker.post(
    { type: "init", goRuntime: files.goRuntime, wasm: bytes ?? files.wasm },
    bytes ? [bytes.buffer] : [],
  );
  const ca = await ready;

  function attach(emulator) {
    // Drop the guest's User-Agent (HTTP and HTTPS both go through this fetch()): it isn't a
    // CORS-safelisted header, so Firefox, which lets pages set it, would send a preflight that
    // servers such as ifconfig.me answer with 405. Chromium drops it by itself.
    const adapter = emulator.network_adapter;
    const fetch = adapter.fetch.bind(adapter);
    adapter.fetch = (url, opts = {}) => {
      const headers = new Headers(opts.headers);
      headers.delete("user-agent");
      return fetch(url, { ...opts, headers });
    };
    emulator.bus.register("tcp-connection", (conn) => {
      if (conn.sport !== 443) return;
      const id = ++nextId;
      conns.set(id, { conn, emulator });
      worker.post({ type: "open", id });
      conn.on("data", (data) => {
        const bytes = new Uint8Array(data); // a copy: data may be a view of the card's buffer
        worker.post({ type: "data", id, bytes }, [bytes.buffer]);
      });
      conn.on("shutdown", () => worker.post({ type: "eof", id }));
      conn.on("close", () => worker.post({ type: "eof", id }));
      conn.accept();
    });
    return emulator.create_file(CA_FILE, new TextEncoder().encode(ca));
  }

  return { ca, attach, warmUps: () => warmUps }; // warm-up requests answered
}
