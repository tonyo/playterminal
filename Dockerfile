# syntax=docker/dockerfile:1
# PlayTerminal as one nginx image: the static site (site/, built by Astro) and the VM files
# under /v86/ (the VM Image and the Snapshot, built from vm/ and verified in this build).
#
# Build with `docker buildx bake` (docker-bake.hcl): it supplies the `guest` context, the
# i386 VM Image built from vm/image/Dockerfile. A failed vm-verify or site test fails the
# image. The site and VM stages don't depend on each other, so BuildKit builds them in
# parallel, and editing a Game's or Playground's TOML only re-runs the checks and the site,
# not the Snapshot.
#
# Every stage but the last runs on the build machine's platform ($BUILDPLATFORM): their output
# is the same files for any platform. Only nginx is per platform, so CI's amd64 and arm64
# images share one build, and the arm64 one needs no emulation (its stage runs nothing).

ARG NODE_IMAGE=node:24.22.3-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ARG PYTHON_IMAGE=python:3.14.10-slim@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b
ARG GO_IMAGE=golang:1.27.4-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280
ARG NGINX_IMAGE=nginx:1.30.7-alpine@sha256:caf4e1e032a20f9c3c5e28fc7f25ffd768ad8677b4975c54193075997b3a97e3

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS node

# ---- VM Image and Snapshot (vm/) ----

# v86 (the tonyo/v86 fork's release, see vm/package.json): the emulator files, and the
# node API that boots and checks the Snapshot.
FROM node AS vm-npm
WORKDIR /src/vm
COPY vm/package.json vm/package-lock.json ./
RUN npm ci --no-fund --no-audit

# Python for v86's image tools, node for the Snapshot scripts.
FROM --platform=$BUILDPLATFORM ${PYTHON_IMAGE} AS vm-tools
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN pip install --no-cache-dir --root-user-action=ignore zstandard==0.25.0
# The BIOS files and image tools (BSD-2-Clause) from the tonyo/v86 commit that the v86
# release in vm/package.json was built from (keep in step with V86_COMMIT in
# vm/scripts/third-party.py). The fork doesn't change them: same files as copy/v86 3d290f2.
ARG V86_RAW=https://raw.githubusercontent.com/tonyo/v86/6360eba76db7e5439559c2a0babc113248b96d56
ADD --chmod=644 --checksum=sha256:73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98 \
    ${V86_RAW}/bios/seabios.bin /src/vm/upstream/
ADD --chmod=644 --checksum=sha256:a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880 \
    ${V86_RAW}/bios/vgabios.bin /src/vm/upstream/
ADD --chmod=644 --checksum=sha256:546b0ce7d0b172fa855587209318a8d473bce6de23fa327ceeb5b6c115fda23f \
    ${V86_RAW}/tools/fs2json.py /src/vm/upstream/
ADD --chmod=644 --checksum=sha256:7bfb94736afbb9753b6deea922184eec2f9b205be0214bc5f9866cf990bfa77c \
    ${V86_RAW}/tools/copy-to-sha256.py /src/vm/upstream/
COPY --from=vm-npm /src/vm/node_modules /src/vm/node_modules
WORKDIR /src/vm

# The guest's files → out/fs.json, out/rootfs-flat/, out/THIRD-PARTY.txt. A bind mount keeps
# owners and modes; convert-image.sh checks that every tar entry reached fs.json.
FROM vm-tools AS vm-image
COPY vm/scripts/convert-image.sh vm/scripts/third-party.py scripts/
RUN --mount=type=bind,from=guest,target=/guest \
    tar -C /guest --numeric-owner -cf /tmp/rootfs.tar $(ls -A /guest) \
    && scripts/convert-image.sh /tmp/rootfs.tar upstream node_modules/v86/LICENSE out \
    && rm /tmp/rootfs.tar

# Cold-boot in node (about 2 minutes) and save the Snapshot.
FROM vm-image AS vm-state
COPY vm/config.mjs ./
COPY vm/scripts/build-state.mjs scripts/
RUN cp node_modules/v86/build/libv86.js node_modules/v86/build/v86.wasm \
       upstream/seabios.bin upstream/vgabios.bin config.mjs out/ \
    && node scripts/build-state.mjs

# HTTPS for network = "fetch" (vm/tls/): the TLS interceptor as WebAssembly, Go's
# wasm_exec.js to run it, and Go's license for THIRD-PARTY.txt.
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS vm-tls
WORKDIR /src/tls
COPY vm/tls/go.mod vm/tls/main.go ./
ENV GOOS=js GOARCH=wasm CGO_ENABLED=0
RUN test -z "$(gofmt -l .)" || { gofmt -d .; exit 1; } \
    && go vet . \
    && go build -trimpath -buildvcs=false -ldflags='-s -w' -o /out/tls.wasm . \
    && cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" /out/ \
    && { printf '\n\n6. HTTPS for the network (tls.wasm, wasm_exec.js)\n'; \
         printf -- '--------------------------------------------------\n\n'; \
         printf 'tls.wasm is built from vm/tls/ in the repository above (MIT) with %s,\n' "$(go version | cut -d' ' -f3)"; \
         printf 'and holds the Go runtime and standard library; wasm_exec.js is from Go.\n'; \
         printf 'Source: https://go.dev/dl/\nLicense: BSD-3-Clause\n\n'; \
         cat "$(go env GOROOT)/LICENSE"; } > /out/THIRD-PARTY.txt

# Add the HTTPS files and name the files config.mjs names by content hash.
FROM vm-state AS vm-stamped
COPY --from=vm-tls /out/tls.wasm /out/wasm_exec.js out/
COPY vm/tls/intercept.mjs out/tls.mjs
COPY vm/tls/worker.mjs out/tls-worker.mjs
RUN --mount=type=bind,from=vm-tls,source=/out/THIRD-PARTY.txt,target=/tmp/go-third-party.txt \
    cat /tmp/go-third-party.txt >> out/THIRD-PARTY.txt
COPY vm/scripts/stamp.mjs scripts/
RUN node scripts/stamp.mjs

# hunt across three VMs, set up the way the page's LAN (site/src/scripts/lan.js) sets them up.
# In parallel with vm-verify, and re-run only when hunt's Game, lan.js or the check change.
FROM vm-stamped AS vm-verify-multiplayer
COPY games/hunt.toml /src/games/
COPY site/src/scripts/lan.js /src/site/src/scripts/
COPY vm/scripts/verify-multiplayer.mjs scripts/
RUN node scripts/verify-multiplayer.mjs && touch /verified

# Restore the Snapshot and check the launcher, robots, every Game's Command and every
# Playground, HTTPS included. The last step waits for vm-verify-multiplayer, so whatever uses
# vm-verify's files has passed both checks.
FROM vm-stamped AS vm-verify
COPY games/*.toml /src/games/
COPY playgrounds/*.toml /src/playgrounds/
COPY vm/scripts/verify.mjs scripts/
RUN node scripts/verify.mjs
RUN --mount=type=bind,from=vm-verify-multiplayer,source=/verified,target=/tmp/verified true

# The verified VM files alone: `docker buildx bake vm-out` (`mise run vm:build`).
FROM scratch AS vm-out
COPY --from=vm-verify /src/vm/out/ /

# ---- Static site (site/) ----

FROM node AS site
ENV ASTRO_TELEMETRY_DISABLED=1
WORKDIR /src/site
COPY site/package.json site/package-lock.json site/.npmrc ./
RUN npm ci --no-fund --no-audit
COPY games/*.toml /src/games/
COPY playgrounds/*.toml /src/playgrounds/
COPY site/ ./
RUN npx astro build && node --test

# ---- Served files ----

# gzip the text files next to the originals, for nginx's gzip_static. The Snapshot and
# rootfs-flat/ are zstd already. The VM files and the site are gzipped and copied apart, so
# each is its own layer of the image: a site change leaves the VM layer (about 80 MB) as it is.
FROM node AS compress-vm
COPY --from=vm-verify /src/vm/out/ /srv/playterminal/v86/
RUN find /srv/playterminal -path /srv/playterminal/v86/rootfs-flat -prune -o -type f \
      \( -name '*.html' -o -name '*.css' -o -name '*.js' -o -name '*.mjs' -o -name '*.json' \
         -o -name '*.svg' -o -name '*.txt' -o -name '*.wasm' -o -name '*.bin' \) -exec gzip -9 -k -n {} +

FROM node AS compress-site
COPY --from=site /src/site/dist/ /srv/playterminal/
RUN find /srv/playterminal -type f \
      \( -name '*.html' -o -name '*.css' -o -name '*.js' -o -name '*.mjs' -o -name '*.json' \
         -o -name '*.svg' -o -name '*.txt' -o -name '*.wasm' -o -name '*.bin' \) -exec gzip -9 -k -n {} +

FROM ${NGINX_IMAGE}
COPY nginx/site.conf /etc/nginx/conf.d/default.conf
COPY --link --from=compress-vm /srv/playterminal/ /srv/playterminal/
COPY --link --from=compress-site /srv/playterminal/ /srv/playterminal/
