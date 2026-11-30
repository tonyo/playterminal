// A Cloudflare Worker that lets the Alpine Linux with HTTP Playground run apk: v86's fetch backend
// turns the guest's requests into the page's fetch(), so the package mirror must allow CORS, and
// dl-cdn.alpinelinux.org doesn't. This serves its v3.21 x86 repositories with CORS headers.
//
// Locked down on purpose (see README.md): the upstream is fixed, only GET, HEAD and OPTIONS on
// the repository files below are served, and only to the PlayTerminal pages. The client never
// picks where a request goes.

const UPSTREAM = "https://dl-cdn.alpinelinux.org";

// /alpine/v3.21/<repository>/x86/<file>; a file name has no slash and starts with a letter or digit.
const PATH = /^\/alpine\/v3\.21\/(main|community)\/x86\/[A-Za-z0-9][A-Za-z0-9._+-]*$/;

// The site, and the local container and dev servers (mise run up, site:dev) for development.
const ORIGINS = [
  /^https:\/\/playtermin\.al$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
  /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/,
];

// What apk may send that isn't CORS-safelisted, for the preflight; the page drops User-Agent.
const ALLOW_HEADERS = "If-Modified-Since, Cache-Control, Range";
// Upstream headers worth passing on.
const KEEP = [
  "Content-Type",
  "Content-Length",
  "Content-Range",
  "Accept-Ranges",
  "Last-Modified",
  "ETag",
];

// A package's file name never gets new contents (Alpine bumps pkgrel), so packages can be
// cached for long; APKINDEX changes every few days.
const isIndex = (path) => path.endsWith("/APKINDEX.tar.gz");
const ttl = (path) => (isIndex(path) ? 600 : 30 * 24 * 3600);

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Last-Modified, ETag",
    Vary: "Origin",
  };
}

const refuse = (status, text, extra = {}) =>
  new Response(`${text}\n`, { status, headers: { "Content-Type": "text/plain", ...extra } });

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") ?? "";
    if (!ORIGINS.some((o) => o.test(origin))) return refuse(403, "Forbidden origin");
    const { pathname } = new URL(request.url); // `..` and `%2e%2e` are resolved by now
    if (!PATH.test(pathname)) return refuse(404, "Not found", cors(origin));

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors(origin),
          "Access-Control-Allow-Methods": "GET, HEAD",
          "Access-Control-Allow-Headers": ALLOW_HEADERS,
          "Access-Control-Max-Age": "86400",
        },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return refuse(405, "Method not allowed", { ...cors(origin), Allow: "GET, HEAD, OPTIONS" });
    }

    const headers = {};
    for (const name of ["If-Modified-Since", "Range"]) {
      const value = request.headers.get(name);
      if (value) headers[name] = value;
    }
    // The Worker runs on every request, cache hit or not, so the Origin check always applies;
    // Cloudflare caches the upstream response (where it can: a workers.dev-only Worker may not).
    const upstream = await fetch(UPSTREAM + pathname, {
      method: request.method,
      headers,
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": ttl(pathname), 404: 60 } },
    });

    const out = new Headers(cors(origin));
    for (const name of KEEP) {
      const value = upstream.headers.get(name);
      if (value) out.set(name, value);
    }
    if (upstream.ok) {
      out.set(
        "Cache-Control",
        isIndex(pathname)
          ? `public, max-age=${ttl(pathname)}`
          : `public, max-age=${ttl(pathname)}, immutable`,
      );
    }
    // Streamed through, never read here: the free plan allows 10 ms of CPU per request.
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
