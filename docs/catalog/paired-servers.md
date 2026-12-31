---
readme: plugins/paired-servers/README.md
---

The servers this installation signs into: pair another machine's `notre serve` with the one-time code it prints, open it by
name, and follow its threads beside this server's own. The stored token stays server-side and never reaches the browser.

## Use cases

1. **Pair another machine**: Settings › Servers › Add a machine… (or `notre servers add`) redeems the code from that
   machine's `notre web sign-in` and keeps the token in the secret store.
2. **Sign into another machine**: list the paired servers (`notre web servers`) and mint a link from the remote one
   (`notre web open worker-a`); the link is for you, so an agent is told to ask you for it.
3. **One thread list for the fleet**: each paired server's threads appear as `server:<name>/<id>` rows, open there, and
   start there from the new-thread page.

## Key settings

1. `paired-servers.servers`: `{ name, url, token: "secret:ALIAS" }` entries for the servers `notre web open <name>` reaches.
2. `paired-servers.serverThreads`: list the paired servers' threads beside this server's own; `false` dials nothing.
