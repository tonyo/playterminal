// HTTPS for a VM on v86's fetch backend, which by itself only turns HTTP on port 80 into
// fetch(). tls.wasm (main.go) terminates the guest's TLS connections to port 443 with
// certificates from a CA it makes, and hands each decrypted request to the same fetch() the
// backend uses; so CORS decides what the guest can read, as for HTTP.
//
//   const tls = await loadTls(tlsFiles(base), wasm);   // once per page
//   emulator.add_listener("emulator-ready", async () => {
//     await tls.attach(emulator);                      // before the guest opens connections
//   });
//
// `wasm` is a fetch() Response (or a promise of one) in a browser, the file's bytes in node.
// attach() writes the CA certificate to CA_FILE in the guest; the guest must add it to its
// trust store (/etc/ssl/certs/ca-certificates.crt) before it makes HTTPS requests, and can then
// warm OpenSSL up with requests to WARM_UP_URL, which never reach fetch().

export const CA_FILE = "/etc/ssl/certs/playterminal-ca.pem";
export const WARM_UP_URL = "https://192.168.86.1/";

let loaded;

export function loadTls(files, wasm) {
  loaded ??= (async () => {
    // Go's runtime support, wasm_exec.js: a plain script that defines globalThis.Go. It also
    // defines a stand-in globalThis.process when there is none, so don't load it into the
    // realm libv86.js runs in (libv86 would take the page for node).
    await import(/* @vite-ignore */ files.goRuntime);
    const go = new globalThis.Go();
    const source = await wasm;
    const { instance } =
      typeof Response !== "undefined" && source instanceof Response
        ? await WebAssembly.instantiateStreaming(source, go.importObject)
        : await WebAssembly.instantiate(source, go.importObject);
    go.run(instance); // returns when the module exits, which it doesn't
    return globalThis.playterminalTls;
  })();
  return loaded.then((api) => ({
    ca: api.ca(),
    attach: (emulator) => attach(api, emulator),
    warmUps: () => api.warmUps(), // warm-up requests answered (see main.go)
  }));
}

async function attach(api, emulator) {
  emulator.bus.register("tcp-connection", (conn) => {
    if (conn.sport !== 443) return;
    const id = api.open(
      (bytes) => conn.write(bytes),
      () => conn.close(),
      (url, method, headers, body) =>
        emulator.network_adapter.fetch(url, { method, headers, body: body ?? undefined }),
    );
    // Copy: the data may be a view of the card's buffer, from another realm.
    conn.on("data", (data) => api.data(id, new Uint8Array(data)));
    conn.on("shutdown", () => api.eof(id));
    conn.on("close", () => api.eof(id));
    conn.accept();
  });
  await emulator.create_file(CA_FILE, new TextEncoder().encode(api.ca()));
}
