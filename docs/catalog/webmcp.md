---
readme: plugins/webmcp/README.md
screenshots: plugins/webmcp/artifacts/page-actions-desktop-01-palette.png, plugins/webmcp/artifacts/page-actions-desktop-06-polyfill-switch.png, plugins/webmcp/artifacts/page-actions-desktop-07-pairing.png, plugins/webmcp/artifacts/page-actions-phone-01-palette.png
recordings: plugins/webmcp/artifacts/page-cli.txt, plugins/webmcp/artifacts/page-cli-refusal.txt
---

WebMCP: you pair a browser tab with its own random id, and an agent — Chrome's, an extension, `notre page tools` / `notre page call`, the `page.tools` / `page.call` operations — calls that tab's exposed operations and the web UI's own actions (open, split or close a panel, open a thread, settings or the palette, type into the composer) as its tools. Every call re-checks the authenticated session, the exposure and the credential ceiling; permission requests, reviews and the send stay human. On by default; a browser without WebMCP pays one check.

## Use cases

1. **Let an agent drive your tab**: click Pair WebMCP in the tab you mean, then `notre page tools --remote --pairing <id>` lists what it registered and `notre page call page.layout.open …` changes it, through the same exposure, guards and permission requests as a click.
2. **Reading and arranging, not deciding**: an agent opens the thread you mean, arranges panels, types a draft or reads `page.state`; answering a permission request, sending the draft and accepting a review stay with you, and a model-supplied `confirm` is refused.
3. **Test the real app through tools instead of selectors**: a browser test calls `page.layout.open`, `page.palette.open` or `threads.create` with `@notrecode/webmcp/driver` and reads `page.state`, so a redesign does not break it.
4. **A page this installation serves needs no setup**: loopback and every origin this installation itself serves (`notre serve`'s address, a wildcard bind's LAN addresses, `federation.publicUrl`) pair; another origin is added to `webmcp.origins`.

## Key settings

1. `webmcp.origins`: the origins whose page may pair, each `scheme://host[:port]` (`:*` for any port). It replaces the defaults, so include the loopback entries a local UI still needs.
2. `webmcp.operations`, `webmcp.pageActions`: withhold the exposed operations or the page actions (and `page.state`) from the paired tab's tool list.
