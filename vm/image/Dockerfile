# Based on v86's tools/docker/alpine/Dockerfile (at commit 3d290f2, the source of
# npm v86@0.5.494). Changes: games instead of nodejs, no networking script,
# a launcher instead of a login shell on ttyS0.

ARG ALPINE_IMAGE=docker.io/i386/alpine:3.21.0@sha256:7b0f18085272db228a5b32fd67f4de1e9690bfae60990971bdb0a324347e2401

# Greed is not packaged for Alpine: build ESR's last C release, 4.5 (5.x is a Rust
# rewrite), in its own stage and copy only the binary into the VM Image.
FROM ${ALPINE_IMAGE} AS greed
ARG GREED_COMMIT=79799d1ba4b1bbc30c13d2b6725ab5ce5dbc5c32
RUN apk add --no-cache build-base ncurses-dev git
RUN git clone --depth 1 --branch 4.5 https://gitlab.com/esr/greed.git /src \
    && test "$(git -C /src rev-parse HEAD)" = "$GREED_COMMIT" \
    && make -C /src greed

# Alpine's micro-tetris package has a timer bug on i386 (see micro-tetris-timer.patch):
# build the same release, 1.4.0, with the fix in its own stage.
FROM ${ALPINE_IMAGE} AS tetris
ARG TETRIS_SHA512=034e85028ab71e050de14775da2538ed6f2e27db9ae095c32982d5d32effdf17643f68cb43d72ef176855c909f264e45b9b6ae05c39bfd240ae08277f4523c78
RUN apk add --no-cache build-base
COPY micro-tetris-timer.patch /
RUN wget -O /tetris.tar.gz https://github.com/troglobit/tetris/archive/1.4.0.tar.gz \
    && echo "$TETRIS_SHA512  /tetris.tar.gz" | sha512sum -c \
    && mkdir /src && tar -xzf /tetris.tar.gz -C /src --strip-components=1 \
    && patch -d /src -p1 < /micro-tetris-timer.patch \
    && make -C /src tetris

# hunt, the multiplayer maze game: Alpine's bsd-games (3.3) dropped it. Build it from the
# bsd-games 2.17 Linux port with Debian's patches (Debian still ships it as bsdgames), plus
# hunt-redraw.patch and hunt-no-prompts.patch. Its otto bot (-DOTTO) needs sigblock and
# sigsetmask, which musl lacks.
FROM ${ALPINE_IMAGE} AS hunt
ARG BSDGAMES_SHA256=066f924aef6c1c5ea946f588e36f303021f5dfc093944738f025d8edbc6fff60
ARG BSDGAMES_DEBIAN_SHA256=80be130b0a12b69e53f6dbc15b0dad7ffc4ffd2e7e2944aecd7f35bd64899c54
RUN apk add --no-cache build-base ncurses-dev bsd-compat-headers flex bison
COPY hunt-redraw.patch hunt-no-prompts.patch /
RUN url=http://deb.debian.org/debian/pool/main/b/bsdgames \
    && wget -O /src.tar.gz $url/bsdgames_2.17.orig.tar.gz \
    && wget -O /debian.tar.xz $url/bsdgames_2.17-35.debian.tar.xz \
    && echo "$BSDGAMES_SHA256  /src.tar.gz" | sha256sum -c \
    && echo "$BSDGAMES_DEBIAN_SHA256  /debian.tar.xz" | sha256sum -c \
    && mkdir /src && tar -xzf /src.tar.gz -C /src --strip-components=1 \
    && tar -xJf /debian.tar.xz -C /src \
    && cd /src \
    && for p in $(grep -v '^#' debian/patches/series); do patch -s -p1 < debian/patches/$p; done \
    && patch -p1 < /hunt-redraw.patch \
    && patch -p1 < /hunt-no-prompts.patch \
    && sed -i 's/ -DOTTO//' hunt/Makeconfig \
    && printf '%s\n' \
        'bsd_games_cfg_non_interactive=y' \
        'bsd_games_cfg_build_dirs="hunt"' \
        'bsd_games_cfg_gamesdir=/usr/bin' \
        'bsd_games_cfg_sbindir=/usr/sbin' \
        'bsd_games_cfg_do_chown=n' \
        'bsd_games_cfg_other_cflags="-O2 -w -D__dead="' > config.params \
    && ./configure > /dev/null && make > /dev/null \
    && strip hunt/hunt/hunt hunt/huntd/huntd \
    && sed -n '2,30s/^ \* \{0,1\}//p' hunt/hunt/hunt.c > LICENSE

# The containerd Playground's one container image: BusyBox 1.37.0 for linux/386 (the VM
# can't pull images: registries don't allow CORS), as an OCI archive that `ctr images
# import` reads. Pinned by the linux/386 manifest's digest.
FROM ${ALPINE_IMAGE} AS busybox-image
ARG BUSYBOX_IMAGE=docker.io/library/busybox@sha256:a88c21a22c5ddc9dada27459a93cfa69dd1d155578f8e8664d451854accb3e79
RUN apk add --no-cache skopeo
RUN skopeo copy docker://$BUSYBOX_IMAGE oci-archive:/busybox.tar:docker.io/library/busybox:1.37.0

FROM ${ALPINE_IMAGE}

ENV KERNEL=virt
# bsd-games: adventure, robots and hangman; words-en: hangman's word list; containerd and
# ctr (and runc) and crun for the containerd Playground.
ENV ADDPKGS="bsd-games nethack words-en ncurses-libs ncurses-terminfo-base containerd containerd-ctr crun"

RUN apk add --no-cache openrc alpine-base agetty alpine-conf linux-$KERNEL linux-firmware-none $ADDPKGS
COPY --from=greed /src/greed /usr/bin/greed
COPY --from=greed /src/COPYING /usr/share/licenses/greed/COPYING
COPY --from=tetris /src/tetris /usr/bin/tetris
COPY --from=tetris /src/LICENSE /usr/share/licenses/micro-tetris/LICENSE
COPY --from=hunt /src/hunt/hunt/hunt /usr/bin/hunt
COPY --from=hunt /src/hunt/huntd/huntd /usr/sbin/huntd
COPY --from=hunt /src/LICENSE /usr/share/licenses/hunt/LICENSE
# Its high score list (Alpine's package ships it the same way).
RUN install -D -m 0664 /dev/null /var/games/tetris.scores
COPY --from=busybox-image /busybox.tar /usr/share/playterminal/busybox.tar
COPY --chmod=755 playterminal-containerd /usr/local/bin/playterminal-containerd
COPY containerd-config.toml /etc/containerd/config.toml

RUN sed -i 's/getty 38400 tty1/agetty --autologin root tty1 linux/' /etc/inittab
# ttyS0 carries the Games: the launcher reads "<rows> <cols> <command>" lines.
COPY --chmod=755 playterminal-launcher /usr/local/bin/playterminal-launcher
RUN echo 'ttyS0::respawn:/usr/local/bin/playterminal-launcher' >> /etc/inittab
RUN echo "root:" | chpasswd

RUN setup-hostname localhost

# https://wiki.alpinelinux.org/wiki/Alpine_Linux_in_a_chroot#Preparing_init_services
RUN for i in devfs dmesg mdev hwdrivers; do rc-update add $i sysinit; done
RUN for i in hwclock modules sysctl hostname syslog bootmisc; do rc-update add $i boot; done
RUN rc-update add killprocs shutdown

# Generate initramfs with 9p modules
RUN mkinitfs -F "base virtio 9p" $(cat /usr/share/kernel/$KERNEL/kernel.release)
