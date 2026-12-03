<div align="center">

<img src="site/src/assets/play_logo.png" alt="PlayTerminal logo" width="150">

# PlayTerminal

**Old-school console games, no terminal required.**

[**Play now at playtermin.al →**](https://playtermin.al)

[![CI](https://github.com/tonyo/playterminal/actions/workflows/ci.yml/badge.svg)](https://github.com/tonyo/playterminal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

</div>

PlayTerminal is an attempt to bring console gaming back to life: a library of terminal games
that you can run right in your browser. Each game runs on an Alpine Linux VM inside the
[v86](https://github.com/copy/v86) emulator, on your own machine. No server runs your game.

## What you can play

| Game | What it is |
|---|---|
| [Adventure](https://playtermin.al/game/adventure/) | Colossal Cave, the original text adventure |
| [Greed](https://playtermin.al/game/greed/) | Eat as much of the board as you can before you get stuck |
| [Hangman](https://playtermin.al/game/hangman/) | Guess the word, letter by letter |
| [Hunt](https://playtermin.al/game/hunt/) | A maze shoot-out for up to 4 players |
| [NetHack](https://playtermin.al/game/nethack/) | The classic roguelike |
| [Robots](https://playtermin.al/game/robots/) | Trick the robots into crashing into each other |
| [Tetris](https://playtermin.al/game/tetris/) | Falling blocks |

There are also two **playgrounds**, if you just want a shell:

- [Alpine Linux](https://playtermin.al/playground/linux/): a root shell, without a network.
- [Alpine Linux with HTTP](https://playtermin.al/playground/linux-http/): the same, with
  HTTP(S) access to sites that allow CORS, and a working `apk add`.

## How it works

The site is static. The browser downloads the emulator, a VM image and a snapshot of the
booted VM, then starts the game's command.

In multiplayer games each player runs their own VM, and the VMs' network cards are connected
to each other over WebRTC.

| Directory | What's inside |
|---|---|
| [`site/`](site/README.md) | The website, built with Astro |
| [`vm/`](vm/README.md) | The VM image, its snapshot and the HTTPS interceptor |
| [`games/`](games/README.md) | One TOML file per game |
| [`playgrounds/`](playgrounds/README.md) | One TOML file per playground |
| [`proxy/`](proxy/README.md) | Cloudflare Worker that makes `apk` work in the browser |
| [`rooms/`](rooms/README.md) | Cloudflare Worker that helps multiplayer players find each other |
| `nginx/`, `Dockerfile` | Packaging: the whole site ships as one nginx image |

## Development

You need [Docker](https://docs.docker.com/get-docker/) (with buildx) and
[mise](https://mise.jdx.dev).

### Quick start

```sh
mise install && mise run setup   # tools, npm dependencies, git hooks
mise run up                      # build the image, serve it on http://localhost:8090
```

The first build takes a few minutes. Later builds reuse the Docker cache.

### Working on the pages

```sh
mise run vm:build   # once: build the VM files into vm/out/
mise run site:dev   # live reload on http://localhost:4321
```

### Common tasks

| Command | What it does |
|---|---|
| `mise run test` | Build and test the site, test both Workers |
| `mise run lint` | Run all pre-commit hooks on all files |
| `mise run smoke` | Check the running container over HTTP |
| `mise run down` | Stop the local container |
| `mise tasks` | List every task |

### Adding a game

1. Install the program in [`vm/image/Dockerfile`](vm/image/Dockerfile).
2. Add `games/<slug>.toml` (the [format](games/README.md) is short). Set `displayed = true`
   to list it on the games page.
3. Run `mise run vm:build`, which also checks that the game's command is in the VM image.

## Deployment

**Site.** CI publishes every `master` commit that passes as
`ghcr.io/tonyo/playterminal:latest` and `:sha-<commit>`, for amd64 and arm64. The server runs
it with [`docker-compose.yaml`](docker-compose.yaml). To build the image locally (as
`tonyo/playterminal`), run `mise run image`.

**Workers.** These are deployed separately:

```sh
mise run proxy:deploy
mise run rooms:deploy   # first time: see rooms/README.md
```

## Dependency updates

npm and mise only install releases that are at least 7 days old (`min-release-age` in
`.npmrc`, `minimum_release_age` in `mise.toml`). Base images in `Dockerfile` are pinned by
digest.

## License

[MIT](LICENSE). The software inside the VM image and the emulator keep their own licenses,
listed on the site's [licenses page](https://playtermin.al/licenses/).
