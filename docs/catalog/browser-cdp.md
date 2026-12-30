---
readme: plugins/browser-cdp/README.md
---

Opens thread pages in a Chrome that already runs, over the Chrome DevTools Protocol: the one on your own computer through a tunnel, one in a container, or a hosted one. It adds that Chrome to the Browser panel, next to the default Chromium. Pages open in a private window without your sign-ins, unless you choose otherwise.

## Use cases

1. **Use the Chrome of your computer**: start it with `--remote-debugging-port=9222 --user-data-dir=<a new folder>`, bring the port to the server with `ssh -R 9222:127.0.0.1:9222`, and give the address to the plugin.
2. **Use a hosted browser**: store its `wss://` address with `notre secrets set` and set the endpoint to `secret:ALIAS`.
3. **Work signed in**: set the profile to `own`, and the pages open among your tabs. Agents can then act on every site in your name.

## Key settings

1. `browser-cdp.endpoint`: where the browser answers. Its port has no password, so keep it on `127.0.0.1`.
2. `browser-cdp.profile`: `fresh` (default) for a private window, `own` for the sign-ins of that Chrome.
