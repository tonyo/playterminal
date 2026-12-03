# playterminal

PlayTerminal is an attempt to bring old-school console gaming back to life. The idea is to create a library of games you can play in a terminal and give an opportunity to run them, ehmm, without a terminal, i.e. right in your browser.

Deployed instance: https://playtermin.al

Games run in the visitor's browser, in the [v86](https://github.com/copy/v86) emulator
on an Alpine Linux VM Image built in [`vm/`](vm/README.md).


### Getting started

Dependencies: Docker (with buildx) and [mise](https://mise.jdx.dev).
`mise tasks` lists the tasks.

The site is static: [`site/`](site/README.md) is an Astro project that
renders every page at build time from the Games, one TOML file per Game in
[`games/`](games/README.md), and the Playgrounds (VMs that aren't Games, such
as a Linux shell), one TOML file each in [`playgrounds/`](playgrounds/README.md).
Play (Start, for a Playground) runs the Command in v86 inside the browser:
nothing runs on the server. The whole site ships as one nginx image,
`tonyo/playterminal`, built by `Dockerfile` and `docker-bake.hcl`: the VM
Image and Snapshot (built from `vm/` and verified in the build), the site
(built and tested in the build), and the nginx config in `nginx/site.conf`.
Two things run elsewhere, as Cloudflare Workers: [`proxy/`](proxy/README.md) serves
Alpine's package repositories with CORS headers, so `apk` works in the Alpine Linux with
HTTP Playground; [`rooms/`](rooms/README.md) lets the players of a multiplayer Game find
each other. Deploy them with `mise run proxy:deploy` and `mise run rooms:deploy`.

1. Run `mise install && mise run setup`: it installs the tools, the npm
   dependencies and the git pre-commit hooks (Biome for the JS and CSS in
   `biome.jsonc`, ruff, file checks).

2. Build the image and serve it on http://localhost:8090: `mise run up`
   (the first build takes a few minutes; later ones reuse the Docker cache).
   `mise run smoke` checks it over HTTP, `mise run down` stops it.

3. Work on the pages with live reload: `mise run site:dev`. It serves the
   VM files from `vm/out/`; build them once with `mise run vm:build`.

4. Run the tests: `mise run test`. Run every pre-commit hook on all files:
   `mise run lint`.

Deploy: CI publishes every master commit that passes as
`ghcr.io/tonyo/playterminal:latest` and `:sha-<commit>`, for amd64 and arm64; the server
runs it with `docker-compose.yaml`. `docker buildx bake` builds it locally as
`tonyo/playterminal`.

Dependency updates: npm (`site/`, `vm/`, `proxy/`, `rooms/`) only installs releases at least 7
days old (`min-release-age` in `.npmrc`), and so does mise
(`minimum_release_age`). The base images in `Dockerfile` are pinned by
digest.
