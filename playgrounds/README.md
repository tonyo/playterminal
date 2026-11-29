# The Playgrounds

In-browser VMs that aren't Games: one file per Playground, `<slug>.toml`, where the slug
is the page URL (`/playground/<slug>/`). They run on the same VM Image and Snapshot as
the Games.

```toml
name = "Linux"            # the title on the playgrounds page and the Playground's page
command = "sh -l"         # the shell command that starts it in the VM Image
description = """
Markdown, shown on the Playground's page. Raw HTML is escaped.
"""
```

The playgrounds page lists every Playground by name. When its Command exits, the page
starts it again. `vm/scripts/verify.mjs` checks that every Command starts a shell that
runs a line of input.
