# The Games

One file per Game: `<slug>.toml`, where the slug is the page URL (`/game/<slug>/`).

```toml
name = "Robots"                # the title on the games page and the Game's page
command = "robots"             # the shell command that starts the Game in the VM Image
displayed = true               # listed on the games page (optional, default false)
genre = "strategy"             # the kind of game, on the games page (needed if displayed)
summary = "Lure the robots into each other before they catch you."
                               # one line on the games page (needed if displayed)
refresh_code = 12              # a key code sent after each launch to redraw (optional)
players = 4                    # a multiplayer Game, for up to this many (optional, 2–4)
description = """
Markdown, shown on the Game's page. Raw HTML is escaped.
"""
```

A Game with `players` is multiplayer. Its page offers "Create a room" and "Play alone".
Each player in a room runs their own VM, and the page joins the VMs' network cards over
WebRTC: player n's VM has the IP address 10.0.0.n and the host name pN. The page sets that up
before the Command, which finds the others itself. `{name}` in the Command becomes the
player's name (letters, digits, `-` and `_`, unique in the room): `command = "hunt -n {name}"`.
Alone, the Command runs with only loopback up.

A Game's page shows it in play: `site/src/assets/screenshots/<slug>.png`, a picture of the
terminal. `site/test/browser/screenshots.drive.js` plays each Game in a browser and takes it.

The games page lists the displayed Games by name: each with a small screenshot, its genre (and
"up to N players" for a multiplayer Game) and its summary. `vm/image/Dockerfile` installs the
programs, and `vm/scripts/verify.mjs` checks that every Command is in the VM Image.
