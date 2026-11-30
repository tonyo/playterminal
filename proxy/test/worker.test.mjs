// node --test: the Worker's rules, with fetch() stubbed (no network).
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker from "../worker.mjs";

const UPSTREAM = "https://dl-cdn.alpinelinux.org";

const SITE = "https://playtermin.al";
const BASE = "https://apk.example.workers.dev";
const INDEX = "/alpine/v3.21/main/x86/APKINDEX.tar.gz";
const PACKAGE = "/alpine/v3.21/community/x86/libstdc++-14.2.0-r4.apk";

let calls;
beforeEach(() => {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response("body", {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": "4",
        "Last-Modified": "Wed, 27 Nov 2026 10:00:00 GMT",
        "Set-Cookie": "a=b",
        Server: "upstream",
      },
    });
  };
});

const get = (path, { origin = SITE, method = "GET", headers = {} } = {}) =>
  worker.fetch(
    new Request(BASE + path, {
      method,
      headers: origin ? { Origin: origin, ...headers } : headers,
    }),
  );

test("serves a package from dl-cdn with CORS headers and a long cache lifetime", async () => {
  const res = await get(PACKAGE);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "body");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.equal(res.headers.get("Vary"), "Origin");
  assert.match(res.headers.get("Cache-Control"), /immutable/);
  assert.equal(res.headers.get("Last-Modified"), "Wed, 27 Nov 2026 10:00:00 GMT");
  assert.equal(res.headers.get("Set-Cookie"), null);
  assert.equal(res.headers.get("Server"), null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, UPSTREAM + PACKAGE);
});

test("caches APKINDEX for minutes, and forwards only If-Modified-Since and Range", async () => {
  const res = await get(INDEX, {
    headers: {
      "If-Modified-Since": "Wed, 27 Nov 2026 10:00:00 GMT",
      "Cache-Control": "no-cache",
      Cookie: "c=d",
      Range: "bytes=10-",
    },
  });
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=600");
  assert.deepEqual(calls[0].init.headers, {
    "If-Modified-Since": "Wed, 27 Nov 2026 10:00:00 GMT",
    Range: "bytes=10-",
  });
});

test("passes HEAD and 304 through", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 304 });
  };
  const res = await get(INDEX, { method: "HEAD" });
  assert.equal(res.status, 304);
  assert.equal(calls[0].init.method, "HEAD");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), SITE);
});

test("answers the preflight without going upstream", async () => {
  const res = await get(INDEX, { method: "OPTIONS" });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.match(res.headers.get("Access-Control-Allow-Headers"), /If-Modified-Since/);
  assert.equal(calls.length, 0);
});

test("allows the development origins", async () => {
  for (const origin of [
    "http://localhost:8090",
    "http://127.0.0.1:4321",
    "http://192.168.1.242:8091",
  ]) {
    assert.equal((await get(PACKAGE, { origin })).status, 200, origin);
  }
});

test("refuses other origins, and requests without one", async () => {
  for (const origin of [
    null,
    "null",
    "https://evil.example",
    "https://playtermin.al.evil.example",
    "http://playtermin.al",
    "http://localhost.evil.example",
    "http://192.168.1.2.evil.example",
  ]) {
    const res = await get(PACKAGE, { origin });
    assert.equal(res.status, 403, String(origin));
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
  }
  assert.equal(calls.length, 0);
});

test("refuses other methods", async () => {
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await get(PACKAGE, { method });
    assert.equal(res.status, 405, method);
  }
  assert.equal(calls.length, 0);
});

test("refuses paths outside the v3.21 x86 repositories, and never leaves dl-cdn", async () => {
  for (const path of [
    "/",
    "/alpine/v3.21/main/x86/",
    "/alpine/v3.21/main/x86_64/APKINDEX.tar.gz",
    "/alpine/v3.20/main/x86/APKINDEX.tar.gz",
    "/alpine/edge/main/x86/APKINDEX.tar.gz",
    "/alpine/v3.21/testing/x86/APKINDEX.tar.gz",
    "/alpine/v3.21/main/x86/sub/file.apk",
    "/alpine/v3.21/main/x86/../../../../etc/passwd",
    "/alpine/v3.21/main/x86/%2e%2e/%2e%2e/v3.20/main/x86/APKINDEX.tar.gz",
    "/alpine/v3.21/main/x86/%2fetc%2fpasswd",
    "/alpine/v3.21/main/x86/.hidden",
    "//evil.example/alpine/v3.21/main/x86/APKINDEX.tar.gz",
    "/alpine/v3.21/main/x86/@evil.example",
    "/alpine/v3.21/main/x86/a%40evil.example",
  ]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
  }
  // `..` that resolves back into an allowed path is fine: it still goes to dl-cdn.
  const res = await get("/alpine/v3.21/main/x86/../x86/APKINDEX.tar.gz");
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, UPSTREAM + INDEX);
});

test("ignores the query string", async () => {
  await get(`${INDEX}?url=https://evil.example/`);
  assert.equal(calls[0].url, UPSTREAM + INDEX);
});
