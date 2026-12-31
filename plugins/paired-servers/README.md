# Paired servers

The servers this installation signs into: paired with a one-time code (Settings › Servers › Add a machine…, or `notre
servers add`), opened by name, and their threads listed beside this server's own.

- `web.servers` / `web.open <name>`: the servers this installation signs into (`plugins.builtin.paired-servers.config.servers`),
  and a fresh link minted by asking that server (`notre web open worker-a`), for the owner alone: it signs a browser in as
  them. A stored token stays server-side.
- `web.serverInvoke` / `web.serverStart`: the new-thread page's start bar reads a paired server's folders and start
  options, and starts a thread there, with the token this installation keeps for it. The owner gets the link that opens it
  signed in; a thread an agent starts is the agent's there, and it gets the plain address. A project an agent adds or
  clones there carries the agent's name too, and a server whose version cannot show that name refuses it.
- Fleet threads: `threads.list` adds each paired server's threads as `server:<name>/<id>` rows, and `threads.facts`
  reads their row facts there with `host` set to the server's name. Only a caller rooted at the owner gets them. One
  WebSocket per paired server is dialed on first use and redials by itself; a server that misses the 1.5 s budget keeps
  its last-known rows, and `web.servers` says how each link stands. A forwarded list asks `localOnly`, so two servers
  paired both ways never loop. A paired server is the owner's fleet: no share step, and no thread is copied here. The
  list merges each link's `threads.watch`, so a thread started there appears without a reload, and `web.serverTurns`
  (each link's `agent.events` without deltas), so its row moves to Working or Waiting for you as there; a thread on a machine
  that is off keeps its last screen and its composer says `<machine> is offline · last answered …`. A list opened while a
  machine is off dials it again every 2 s and reads its rows once it answers. Opening such a row
  routes `threads.get`, `threads.access`, `messages.list|watch|send`, `runs.list|get|watch|approve|reject` and
  `agent.run|steer|interrupt|events|context|mode`, `agent.plan.approve`, `questions.get|batch|pending|list|board|watch`,
  `questions.answer|answerMany`, `approvals.getMode|setMode`, `usage.threadRoutes`, `presence.list` and `machine.where` (no
  editor offered here) to that server over the same link, ids read back as `server:<name>/<id>`. Only a person answers,
  approves, rejects, stops, runs a plan or changes the approval mode there, from the thread's page; an answer sent there
  takes words and choices, no file kept here; streams
  resume from their cursor after a drop, a read gives up after 15 s, a write is never resent. Its model picker lists
  that machine's agents, models and accounts through `web.serverInvoke`, never this server's. The `members` and `presence` contracts it imports are a soft dependency, not in `requires`: only server-owned ids reach them (`routeBy` in `server-thread-routes.ts`). Verify with
  `pnpm exec vitest run --project unit plugins/paired-servers/test/server-threads.test.ts plugins/paired-servers/test/sync-divergence-paired.property.test.ts apps/web/test/fleet-catalog.test.ts`.
- A message from an agent shows the agent's name on a paired machine too: a person's message or run arrives there as the
  person's, an agent's as the agent's (`agent:helper@paired`). The server there has to know such names and be paired as its
  owner; otherwise nothing is sent, and the agent is told to update or pair that machine again, or to leave it to a person.
  Verify with `pnpm exec vitest run --project unit plugins/paired-servers/test/server-agent-writes.test.ts`.

## Configuration

`plugins.builtin.paired-servers.config`:

| Field           | Default | Meaning                                                                                                    |
| --------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `servers`       | `[]`    | `{ name, url, token: "secret:ALIAS" }`, up to 32: the servers Settings › Servers and `notre web open` use. |
| `serverThreads` | on      | List the paired servers' threads beside this server's own; `false` dials nothing.                          |

## Operations

| Operation          | Kind     | Exposure        | Purpose                                                                                                                                                                 |
| ------------------ | -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web.servers`      | query    | `@admin`        | The configured servers: names, URLs and how each link stands.                                                                                                           |
| `web.open`         | mutation | `@admin`        | A fresh login link from a configured server, for the owner alone.                                                                                                       |
| `web.serverInvoke` | mutation | none (Internal) | One allowlisted read on a paired server, or the set-up of a project there under the caller's name: the start bar, Settings › Secrets and a fleet thread's model picker. |
| `web.serverStart`  | mutation | `@admin`        | Start a thread on a paired server and return the link that opens it.                                                                                                    |
