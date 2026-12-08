# v86 VM Image

Builds the files PlayTerminal needs to run Games in the visitor's browser with the
[v86](https://github.com/copy/v86) emulator: one i386 Alpine Linux VM Image holding the
Games, and a Snapshot of it booted to a root shell on the serial console (ttyS0). The page
restores the Snapshot and drives the Game over v86's `serial0`.

This directory came from the playterminal-images repo. Like the rest of PlayTerminal, it is
under the MIT license ([LICENSE](../LICENSE)).

## Build

Needs [mise](https://mise.jdx.dev) and Docker with buildx; the tasks are in the root
`mise.toml` and run from anywhere in the repository. The build runs in Docker: the
`vm-*` stages of the root [`Dockerfile`](../Dockerfile), wired up by
[`docker-bake.hcl`](../docker-bake.hcl). The same stages go into the site's image, so the
image always carries a verified VM build.

```sh
mise run vm:build     # build and verify in Docker, then write the result to out/
mise run vm:verify    # restore out/'s Snapshot in node; check the launcher, `robots`,
                      # that every Command in ../games/*.toml is installed and that
                      # every ../playgrounds/*.toml starts a shell, with
                      # HTTP and HTTPS for network = "fetch"; then hunt across
                      # three VMs on a network like the page's
```

The stages, in order:

| Stage | What |
|---|---|
| `guest` (`image/Dockerfile`, linux/386) | the VM Image: Alpine, the Games, the launcher |
| `vm-image` | tars the guest's files and runs `scripts/convert-image.sh`: `fs.json`, `rootfs-flat/`, `THIRD-PARTY.txt` |
| `vm-state` | `scripts/build-state.mjs` cold-boots it in node and saves the Snapshot |
| `vm-tls` (Go) | builds `tls/` to `tls.wasm`, the HTTPS interceptor (below) |
| `vm-stamped` | adds the HTTPS files; `scripts/stamp.mjs` names files by hash |
| `vm-verify-multiplayer` | `scripts/verify-multiplayer.mjs`: hunt across three VMs, in parallel with `vm-verify` |
| `vm-verify` | `scripts/verify.mjs`, then waits for `vm-verify-multiplayer` (both: `mise run vm:verify`) |

Only the two checks read the Games and Playgrounds (and `vm-verify-multiplayer` reads
`../site/src/scripts/lan.js`, for the three VMs' network setup), and only `vm-tls` and `vm-stamped` read
`tls/`, so editing them doesn't rebuild the Snapshot. CI builds the whole image on every
push, with the stages cached.

## HTTPS (`tls/`)

v86's fetch backend turns the guest's HTTP requests on port 80 into `fetch()` calls from the
page, but can't read HTTPS: the guest encrypts it. `tls/main.go`, built with Go to
WebAssembly, terminates the guest's TLS connections to port 443 in the page instead. A CA
made when it starts signs a certificate for each host name the guest asks for, and each
decrypted request goes to the same `fetch()`, its response body streamed back to the guest
as it arrives. It runs in a Worker (`tls/worker.mjs`, served as `tls-worker-<hash>.mjs`),
off the page's main thread; `tls/intercept.mjs` (served as `tls-<hash>.mjs`) starts it,
claims the connections on v86's bus and makes the `fetch()` calls. Its `attach(emulator)`
also writes the CA certificate into the guest, which must then trust it (see
`../playgrounds/README.md`). The same approach as container2wasm's fetch networking.

Requests to `https://192.168.86.1/` (`WARM_UP_URL`, v86's fake router) get 204 No Content from
the interceptor itself, with no `fetch()`: the Playground's Command makes two in the
background so that OpenSSL in the guest is warm (its first handshake takes about 4 s, the
third under 1 s) by the time the user makes a request.

## Output (`out/`)

| File | What |
|---|---|
| `libv86-<hash>.js`, `v86-<hash>.wasm` | emulator, from [tonyo/v86](https://github.com/tonyo/v86) release `0.5.494-tonyo.1`: copy/v86 at `3d290f2` (npm `v86@0.5.494`) plus fixes, branch `main-my` |
| `seabios-<hash>.bin`, `vgabios-<hash>.bin` | BIOS files |
| `fs-<hash>.json`, `rootfs-flat/` | the VM Image as v86 9p-over-HTTP (index + sha256-named zstd blobs, fetched on demand) |
| `state-<hash>.bin.zst` | the Snapshot |
| `tls-<hash>.mjs`, `tls-worker-<hash>.mjs`, `tls-<hash>.wasm`, `wasm_exec-<hash>.js` | the HTTPS interceptor (page glue, Worker, module), and Go's script that runs it |
| `THIRD-PARTY.txt` | licenses and source pointers for the emulator, BIOS files, Go and every Alpine package in the VM Image (`scripts/third-party.py`, from the image's apk database) |
| `config.mjs` | `v86Options(base)`, `snapshotUrl(base)`, `libv86Url(base)` and `tlsFiles(base)`, which name the files above; the page must use these exact options or the Snapshot won't restore |

Serve `out/` as static files and, in the page, load the script at `libv86Url("./out/")`
(it defines `V86`), then:

```js
import { v86Options, snapshotUrl } from "./out/config.mjs";
const emulator = new V86({ ...v86Options("./out/"), initial_state: { url: snapshotUrl("./out/") } });
```

## Sources

- `image/Dockerfile`: v86's `tools/docker/alpine/Dockerfile` with the games instead of nodejs
  (Alpine's `bsd-games`, `nethack` and `words-en`, plus Greed 4.5 built from
  [source](https://gitlab.com/esr/greed) and Micro Tetris 1.4.0 built from
  [source](https://github.com/troglobit/tetris) with `image/micro-tetris-timer.patch`, each in
  its own stage), and a launcher on ttyS0 (`image/playterminal-launcher`) in place of a login
  shell.
- The BIOS files and v86's `fs2json.py` / `copy-to-sha256.py` are downloaded from
  [tonyo/v86](https://github.com/tonyo/v86) (BSD-2-Clause) at the commit the emulator release
  was built from (the same files as copy/v86 `3d290f2`), and checked against pinned sha256
  sums (`ADD --checksum` in the root `Dockerfile`).
