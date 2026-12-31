---
work: plan
id: fabrp7an
workstream: rcjhw814
short: Fabric
audience: internal
---

# Fabric: what it does better, and what NOTREcode takes from it

Source: the owner's message of 2026-12-27 00:43 ("and i also found out about fabric so i got this other handoff"), with a
handoff attached: find out what [Fabric](https://stevekrouse.com/fabric) by Steve Krouse does better than NOTREcode, prove
the useful part small, then bring it in through the plugin system we have. Order (the orchestrator, the owner may veto):
a proof in [`poc/worker-plugin-host`](../../poc/worker-plugin-host/README.md), then slice A; the others wait as written.

No licence was found for Fabric's source, so none of its code, names or comments is copied.

- [ ] Find out what Fabric does better than NOTREcode, prove the useful part small, then bring it in through our plugins. Since 2026-12-27 this means the ideas, not compatibility (the owner, ask gyqgb17b): one design for them and for plugins that ship as source, led by thread e6bb9066. Closes when slice A is on main and that design has its own work lines (the owner, 2026-12-27 00:43) ^fabrc4sk
- [x] Slice A: the [`fabric`](../../plugins/fabric/README.md) plugin, off by default, only reads: finds a Fabric app from its address, lists its files, copies its source and shared data into a new folder, never runs any of it. Proof: `plugins/fabric/test`, red without its checks and green with them. Not yet tried on someone else's app (from fabrc4sk) ^fabrread
- [x] `fabric.copy` asks before it writes, like `fs.write`, in the approval mode `ask` and in a shared thread: one press for the whole copy, and the question says "changes files". The operation declares it (`changesFiles`) and both rules read that. The two other operations of the plugin only read. Proof: a test per rule and one with the real copy, red before (5fec490af05eee50) (orchestrator, mail cc49e0c4) ^fabrask7
- [x] Decided 2026-12-27, not built: Slice B, an optional plugin host on Workers as a part of `deploy/`. The ideas matter more than compatibility (the owner, ask gyqgb17b). What was found stays in "Slice B: why not now" below (from fabrc4sk) ^fabrh0st
- [x] Decided 2026-12-27, not built: the check on real data without `facets.clone`, which only slice B needed. What was found stays in "Fabric: a way back without `facets.clone`" below (from fabrc4sk) ^fabrw4yb
- [x] Decided 2026-12-27, not built: refusing old code on a newer database, as a part of slice B. The new design may need it for going back to an older plugin; what our storage already holds is in "Database steps" below (from fabrc4sk) ^fabrstep
- [x] Decided 2026-12-27, not built: Slice C, sending a change or a question to someone else's Fabric app. Offering a change to a plugin's author is part of the new design instead (the owner, ask gyqgb17b) (from fabrc4sk) ^fabrsend
- [x] Decided 2026-12-27, not built: Slice D, publishing a small app so it works while the laptop is off, as compatibility work. It may come back with the new design; the first test is in "A first test on a real account" below (the owner, ask gyqgb17b) (from fabrc4sk) ^fabrpvb4
- [x] Decided 2026-12-27, not built: answering `/_fabric` ourselves, because it only serves compatibility (the owner, ask gyqgb17b) (from fabrc4sk) ^fabrserv
- [ ] Services outside no longer get the ids of our own traces from any plugin; the list is in "Trace ids sent outside" below. Kept out of the Fabric line because it changes every one of these plugins; starts when the orchestrator gives it to someone (from fabrc4sk) ^fabrtrc3

## Slice B: why not now

1. The check on real data has no documented base yet.
2. Callers wait while the copy is made: about half a second to a second at 200 MB.
3. Nothing protects the other plugins in the same host.

It also needs a paid Workers plan, for [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/pricing/). Still missing
before it starts again: a documented way to check on real data, a measurement on a real account of what a neighbour plugin feels
during a copy, the ids of each plugin's database steps published with it, and the owner's yes for the first deployment, signed in
through Cloudflare's own CLI.

## A first test on a real account

Not started and not planned. It would show that [`poc/worker-plugin-host`](../../poc/worker-plugin-host/README.md) works on a real
Cloudflare account: load a small app, update it, go back, keep its data.

1. Write the deploy file and the script, and test both locally.
2. The account's owner signs in with `wrangler login --use-keyring`, which encrypts the sign-in it keeps.
3. Deploy one Worker with a random name and a password made for this test.
4. Add a few invented issues, update, go back and measure, in a few hundred requests.
5. Delete the Worker the same day, check that its database is gone, and sign out with `wrangler logout`.

Cost: it needs a [paid Workers plan](https://developers.cloudflare.com/workers/platform/pricing/) and should add nothing to it: 10
million requests and [1,000 Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/pricing/) a month are included, then
$0.002 per Dynamic Worker per day. Public until it is deleted: one workers.dev address, which holds the account's workers.dev
name, and the empty page of the small app. It would not answer the check on real data, nor what a neighbour plugin feels during a
copy.

## Fabric: a way back without `facets.clone`

Read on 2026-12-27 in Cloudflare's own pages. Nothing here was built or run.

| Way | What the pages say | For a facet |
| --- | ------------------ | ----------- |
| [Point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api), as the way back | A SQLite Durable Object goes back to any point of the last 30 days, in place, and that can be undone. Writes made after that point are gone. Not supported in local development, so only a real account can prove it | Not stated. The [facets page](https://developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/) says a facet uses the standard storage APIs on its own database, and names neither recovery nor how a facet restarts for it |
| Row copy through the host, for the check | No page describes it as a feature. Its parts are documented: SQL reads and writes, RPC to a facet, one database per facet name, `delete` for the copy | Not stated as a whole. The host cannot read a facet's database, so the class around the plugin has to hand the rows out and take them in. Every row is billed as read once and written once |
| `abort`, then `get` with another class | The facets page gives this as the way to update code; the storage stays | Stated |

Recovery restores one database; it cannot make a copy to check on. So the two do different jobs: the row copy checks, recovery goes back.

## Database steps

`migrate` in [`packages/storage/src/index.ts`](../../packages/storage/src/index.ts) already has both halves in one place: the
steps applied (`_migrations`) and the plugin's own list (`options.migrations`). It compares them only to find what is still to
run, and says nothing when the database holds a step the list does not know.

Smallest change: `migrate` remembers, per database, the ids each plugin handed it, and one function returns the applied steps
of those plugins that nobody handed in. The plugins themselves change nothing. It has to look after all plugins are set up,
because a plugin may migrate in several lists; a list that runs only on first use would still look unknown, and so would a
step we deleted from the code on purpose. Neither case was counted yet.

## Trace ids sent outside

Effect's HTTP client adds `b3` and `traceparent` to every request. `web.fetch` and `web.request` turn that off. These still send them (read in the code on 2026-12-27, not run):

- web-tools: the search providers
- ai-accounts: Mistral billing, OpenCode Go usage, version lookup
- artifacts: S3 and sources
- backlog: Linear
- chat-discord, chat-slack, compute-hetzner, tweet-context, watchtower
- decide: jev
- inbox: web push
- mcp: sign-in and forwarding
- models: the catalog and OpenAI-compatible providers
- plugin-manager: the plugin index
- workspace: GitHub and GitLab

Our own servers and the trace exporter keep them. One default for outside addresses is better than a line in each plugin.

## Open work from the December 7 list

- [x] The other direction of a portal had no bound: a viewer's upload (`Body` records) and its WebSocket frames queued on the owner when the local app read slowly. The viewer now starts each stream with one 1 MiB window and the owner returns `Window` credit as the local app reads; a viewer that writes past it gets its stream reset, and an upload waiting for credit stops when the stream ends. Proof: `plugins/portals/test/mux.test.ts` "an upload the local app does not read stops the viewer near one window" and "WebSocket frames the local app does not read stop the viewer near one window", red before (4 MiB written past the window both ways), green after ^hy4ge29h
- [x] Over `notre portals attach`, one WebSocket frame above 16 KiB from the dev server closed the socket with code 1011 (measured 2026-12-24 with a 20,000-byte frame). A frame larger than one record now travels as `wsTextPart`/`wsBinaryPart` pieces and a last plain record, both ways, text cut between characters; a frame above one 1 MiB window is refused with 1009 and the reason instead of stalling. Proof: `plugins/portals/test/mux.test.ts` "carries a WebSocket frame larger than one record both ways" timed out before the change and passes after, with the two refusal tests next to it ^kzkgdrns
