# The Playgrounds

In-browser VMs that aren't Games: one file per Playground, `<slug>.toml`, where the slug
is the page URL (`/playground/<slug>/`). They run on the same VM Image and Snapshot as
the Games.

```toml
name = "Alpine Linux"     # the title on the playgrounds page and the Playground's page
command = "sh -l"         # the shell command that starts it in the VM Image
network = "fetch"         # connect the VM's network card to v86's fetch backend (optional)
summary = "A root shell with BusyBox."   # one line on the playgrounds page
sample = """
localhost:~# cat /etc/alpine-release
3.21.0
"""                       # a few lines of a real session, on the playgrounds page
description = """
Markdown, shown on the Playground's page. Raw HTML is escaped.
"""
```

Without `network` the VM has no network. With `network = "fetch"` it gets v86's fake
router (DHCP at 192.168.86.1, DNS), and HTTP requests to port 80 become `fetch()` calls
from the page: HTTPS when the page is HTTPS, and readable only from sites that allow CORS.
HTTPS requests to port 443 do too, through the VM's TLS interceptor (`vm/tls/`): the page
writes the CA certificate it signs with to `/etc/ssl/certs/playterminal-ca.pem` in the VM.
The Command does the rest itself: `ip link set eth0 up` (udhcpc loops forever on a down
link), then `udhcpc`, then it adds that certificate to
`/etc/ssl/certs/ca-certificates.crt` (once: it deletes the file after), and last makes two
HTTPS requests to `https://192.168.86.1/` in the background, which the interceptor answers
itself: the VM's first HTTPS requests are slow while OpenSSL warms up (about 4 s, then 2 s),
so the user's first one then takes about 1 s. Alpine Linux with HTTP also points
`/etc/apk/repositories` at the apk proxy (`../proxy/`, a Cloudflare Worker), since the Alpine
mirrors don't allow CORS.

The playgrounds page lists every Playground by name, with its sample session, what its network
does, and its summary. When its Command exits, the page
starts it again. `vm/scripts/verify.mjs` checks that every Command starts a shell that
runs a line of input.
