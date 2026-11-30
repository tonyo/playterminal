# apk proxy

A Cloudflare Worker (`worker.mjs`) that lets `apk` work in the Alpine Linux with HTTP
Playground. v86's fetch backend turns the VM's HTTP and HTTPS requests into `fetch()` calls
from the page, so the browser only lets the VM read responses from servers that allow CORS.
Of the official Alpine mirrors only one does (in China, and it rejects preflights); the
default, `dl-cdn.alpinelinux.org`, doesn't. This Worker serves dl-cdn's files with CORS
headers. The Playground's Command points `/etc/apk/repositories` at it.

What it serves, and nothing else:

- `GET` and `HEAD` for `/alpine/v3.21/{main,community}/x86/<file>`, fetched from
  `https://dl-cdn.alpinelinux.org` (fixed: no request can send it anywhere else), passing on
  only `If-Modified-Since` and `Range`. The body is streamed through, never read: the free
  plan allows 10 ms of CPU per request.
- `OPTIONS` (the CORS preflight) for the same paths, answered by the Worker. `apk update`
  sends `Cache-Control: no-cache`, which isn't CORS-safelisted; `Access-Control-Max-Age`
  lets the browser reuse the answer. Package downloads send no such header (the page drops
  the VM's `User-Agent`), so they need no preflight.
- Only for the site's origin (`https://playtermin.al`) and, for development, `localhost`,
  `127.0.0.1` and `192.168.*.*` over HTTP; anything else gets 403. Non-browser clients can
  fake `Origin`, so this keeps other sites from using the Worker, not people.

It is locked down on purpose: Cloudflare's terms forbid running "proxy services" on it, and
an open CORS proxy would be abused. `test/worker.test.mjs` checks the rules.

Caching: the upstream `fetch()` asks Cloudflare to cache packages for 30 days (a package file
never changes under the same name) and `APKINDEX.tar.gz` for 10 minutes; it may have no
effect on a `workers.dev`-only Worker. Not Workers Cache: on a cache hit the Worker wouldn't
run, so the Origin check would be skipped. apk checks the index's signature and every
package's checksum itself, so the proxy can't change a package unnoticed.

## Tasks

- `mise run proxy:test`: the rules, with `fetch()` stubbed.
- `mise run proxy:dev`: the Worker on http://localhost:8787, in front of the real dl-cdn.
  `curl -H 'Origin: http://localhost:8090' http://localhost:8787/alpine/v3.21/main/x86/APKINDEX.tar.gz -o /dev/null -D -`
- `mise run proxy:deploy`: deploy to Cloudflare as `playterminal-apk`, at
  `https://playterminal-apk.<account subdomain>.workers.dev`. Log in first with
  `npx wrangler login` in `proxy/`.

## Limits (free plan)

100,000 requests a day, preflights included; after that Cloudflare answers with error 1027
until 00:00 UTC. A fresh `apk update && apk add jq` makes 4 requests and 2 preflights.
Cloudflare can rename `workers.dev` subdomains with about a week's notice; a custom domain
would avoid that. `workers.dev` also runs Browser Integrity Check, which turns away some
library `User-Agent`s: one more reason the page drops the VM's.
