---
readme: plugins/web-app/README.md
---

A server serves the whole NOTREcode web UI itself: `notre serve` answers `/` with the build it carries, and the page talks to
the same server over the same port, with the same exposure as any other client. Signing a browser in is `web-auth`; the servers it signs into are `paired-servers`.

## Use cases

1. **Use the web UI on the machine that runs the agent**: start `notre serve` and open the address it prints.
2. **Check on agents from your phone**: open the address `notre serve` prints from the phone on the same network, sign it in once, and follow the threads from the couch.
3. **Hand this server to an agent or another machine**: the rail's Copy URL puts the server's address on the clipboard,
   ready to paste where it is needed.

