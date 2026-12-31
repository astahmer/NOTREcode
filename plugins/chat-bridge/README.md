# chat-bridge

Mirror one notrecode thread into one Discord thread, both ways. Off by default.

1. `chatBridge.bind { thread, name?, channel?, guild? }` opens a public thread in the configured channel (or the one
   named, on any server the bot is in) and posts a header. One installation can mirror into several channels and servers;
   `chatBridge.move { thread, channel, guild?, confirm }` moves a mirror, leaving a pointer line in the old thread. From then on,
   every text message of the NOTREcode thread (the owner's, the agent's answers) is posted there with mentions disabled,
   cut at Discord's 2,000 characters. Tool calls, reasoning and attachments are not posted.
2. What a person types in that Discord thread is added to the NOTREcode thread as a `chat-bridge` bot message
   (`<name> (Discord): <text>` plus a `chat-bridge.inbound` extension part with the Discord ids). The rules below decide
   whether it also starts a turn. Bots, webhooks, system notifications, other channels and other servers are dropped.
3. Prompting from Discord: `chat-bridge.prompters` says who may start a turn: `owner` (default, the Discord account
   that owns the bot, read from Discord), `all`, or a list of Discord user ids; `chat-bridge.promptChannels` says where:
   `all` bound channels (default) or a list. Their message in a mirrored thread is added the same way, then starts a turn (`agent.run`, as the `chat-bridge` bot)
   on the thread's route; the answer is mirrored back. Anyone else's message stays a plain message. A
   top-level post by someone allowed, in a bound channel (the configured one or any channel a mirror lives in), opens a
   new notrecode thread on this server, starts its Discord thread from that post and runs the turn. The route is set by
   `chatBridge.route { thread, model?, effort?, agent? }` or, in the Discord thread, by `/model`, `/effort` and
   `/profile` (registered on the server when the listener connects, read over the Gateway, answered privately, with
   suggestions from `models.list` and `agents.list`). Only someone allowed to prompt there changes it.
   Without a `/profile` override, `chat-bridge.profile` selects `didi` (the native coding profile on
   `opencode-go/deepseek-v4.1-flash`). Connect an OpenCode Go account or set `notre config set chat-bridge.profile default`
   to use the standard agent's route instead.
4. `chatBridge.unbind { thread, confirm: true }` stops both directions and posts a closing line; the Discord thread keeps its
   history. Without `confirm` it previews.
5. `chatBridge.status` names the connection state (`connecting`, `ready`, `refused`, `unconfigured`), the bot, the configured
   server and channel, and the repair when it is not ready. `chatBridge.bindings` lists the mirrors.
6. `chatBridge.pause { thread? | channel?, for? }` pauses the bot's answers for one mirror, every mirror in a channel, or
   everything (neither), until `chatBridge.resume` with the same target or for a while (`--for "1 hour"`, `30m`, `2d`;
   a timer in `notre serve` ends it). While paused, people's messages are still added to the NOTREcode thread but start no
   turn, nothing notrecode writes is posted, and a paused channel opens no new mirror; each mirror gets one line saying who
   paused it, and one when it answers again. A wider pause still holds after a narrower one ends. `chatBridge.status`
   lists what is paused and until when. References: Slack's and Discord's bot snooze, PagerDuty maintenance windows,
   GitHub's disable workflow.
7. On resume and whenever the Gateway connects, the bridge reads Discord history after each mirror's saved message id.
   Recovered messages start no turns. Messages from allowed authors collect into one offer per notrecode thread; Run starts
   one turn using the saved thread, and Dismiss leaves the messages without a turn. CLI: `notre chat-bridge thread --thread <id>`
   then `notre chat-bridge catch-up --thread <id> --through <offer token> --action run` (or `dismiss`). Set `chat-bridge.catchUp`
   to `off` to keep importing without offering a turn (default: `offer`).
8. `chatBridge.serve` (internal) holds the Discord Gateway connection; `notre serve` runs it, so a one-shot CLI call never opens
   a second connection.

9. `chatBridge.channels.available | add | remove | list | set` (`notre chat-bridge channels …`, Settings › Chat bridge):
   the channels the bot listens in for new posts. `available` reads what the bot can view and post in across its servers;
   `add` takes several ids at once (all or none) and listens in their servers at once; `set` gives a channel its agent
   profile (default `chat-bridge.profile`, `didi`; a binding's `/profile` still wins), its mode and its project.
10. Links mode (`notre chat-bridge channels set --channel <id> --mode links --project <repo>`): every link in an allowed
    person's post is written first as `docs/inbox/links/<date>-<slug>.md` (`○ idea`, pending), then the channel's agent
    is asked to research and debate each one and record `chatBridge.links.verdict` (`○ idea`, `◐ planned`, `✓ adopted`,
    `✗ rejected`, always with a reason). `chatBridge.links.list` reads them back. Files only: nothing is committed or pushed.

11. Approve from chat: a chat-started turn that parks on a permission request posts its line (`notre runs approve <run>`, the web
    app, and what it asks) with **Approve** and **Deny** buttons. A press by someone allowed to prompt in that channel
    (`chat-bridge.prompters`) runs `runs.approve` / `runs.reject` as that person (`chat:discord:<user id>`), and the
    message is rewritten for everyone as `✅ Approved by @sam` (or `❌ Denied by`) with its buttons gone, the way
    GitHub's and CircleCI's Slack deploy approvals settle in place. Anyone else is told privately and nothing changes;
    a press on a wait already answered says so. Each button names its run and wait, so it never answers a later one.

12. Who may start the agent is said once per channel, in its first mirror; later mirrors there open with
    `Mirroring the NOTREcode thread “<title>”.` only.

Each relayed message is claimed once in `chat_relays`, so a Gateway replay or a second observer relays it once.

The platform sits behind `ChatAdapter` (`src/contracts.ts`); [`@notrecode/chat-discord`](../chat-discord) is the Discord one
(Gateway over `effect/socket`, REST over `effect/http`, intents: guilds, guild messages, message content). The pure
`identity`, `policy`, `budget` and `approvals` modules are the CB2/CB3 drafts for guest turns from chat
([plans/work/chat-bots.md](../../plans/work/chat-bots.md)); nothing loads them yet.

## Enable it

The bot needs View Channels, Send Messages, Send Messages in Threads, Create Public Threads and Read Message History on
the channel, and the Message Content intent enabled in the developer portal (Bot → Privileged Gateway Intents).

```sh
notre secrets set DISCORD_BOT_TOKEN                               # masked prompt; never a flag
notre plugins enable chat-bridge
notre config set chat-bridge.discordGuild <server id>
notre config set chat-bridge.discordChannel <channel id>
notre config set chat-bridge.prompters all                         # optional: default is the bot's owner only
# restart `notre serve`: the Gateway listener starts with the server
notre chat-bridge status --remote                                      # discord: ready as <bot>
notre chat-bridge bind --thread <thread id> --name "<name>" --remote   # prints the Discord thread link
```

### On Slack (M57, D140 PROPOSED)

`chat-bridge.platform slack` puts the same bridge on a Slack channel instead ([`@notrecode/chat-slack`](../chat-slack)):
a mirror is a Slack thread under a root post named after the NOTREcode thread, answers go into that thread, and guests
are `bridge:slack:<member id>` under the same guests switch (off, comment, queue). Slack pushes events to an HTTPS
Request URL rather than holding a socket, so the server must be reachable from Slack (a public machine or a tunnel); each
delivery is checked against the app's signing secret (HMAC-SHA256 over `v0:<timestamp>:<body>`, five minutes at most)
before anything is read.

Permission requests (M59, D144 PROPOSED): a turn waiting in a Slack mirror posts Approve and Deny as Block Kit buttons. A press
arrives signed on the same Request URL and is decided by the Discord rule: a bridge guest never answers, a prompter
answers as that person, and the message is rewritten to say who (`✅ Approved by <name>`); a refusal is shown only to
the person who pressed. `/notre` answers privately in the channel: `bridge [title]` opens a new NOTREcode thread
mirrored here (prompters only; it starts no turn), `status` says whether the bridge listens here, who may start a turn
and which profile answers, `profile [id]` shows or (prompters only) sets the channel's agent profile.

In the Slack app: bot scopes `chat:write`, `channels:history`, `groups:history`, `channels:read`, `groups:read`,
`users:read`, `commands`; Event Subscriptions on, Request URL `https://<server>/chat-bridge/events/slack`, bot events
`message.channels` and `message.groups`; Interactivity on with the same Request URL; a slash command `/notre` with the
same Request URL; install it, then `/invite @<bot>` in the channel.

Both at once (M59, D145 PROPOSED): `notre config set chat-bridge.platforms '["discord","slack"]'` with both platforms
set up runs one bridge over both. Each mirror and listed channel keeps its platform, so each platform reads and posts
only its own mirrors; a bind opens on the first platform listed unless it names another
(`chatBridge.bind {thread, platform: "slack"}`), and `notre chat-bridge status` shows both connections.

```sh
notre secrets set SLACK_BOT_TOKEN                                 # the Bot User OAuth Token (xoxb-…)
notre secrets set SLACK_SIGNING_SECRET                            # Basic Information › Signing Secret
notre plugins enable chat-bridge
notre config set chat-bridge.platform slack
notre config set chat-bridge.slackChannel <channel id>            # C… or G…
notre config set chat-bridge.prompters <member id>                # Slack names no bot owner: list who may prompt
# restart `notre serve`, then paste the Request URL in Slack: it answers the handshake once signed
notre chat-bridge status --remote                                 # slack: ready as <bot>
```

A guest's Slack display name and uploaded picture land on their profile (`participants.setFor`, retried on their next
post when it failed); Slack's generated default picture is left out. The picture is read only from Slack's image hosts,
never with the bot token.

### One server per bot

Discord lets any number of Gateway sessions identify with one bot token and sends each the same events (sharding splits
servers between sessions, it does not elect one; no API lists a bot's live sessions), so two NOTREcode servers on one bot
both answer every message. On 2026-12-05 a crashed helper's scratch server did exactly that to the owner. The bridge
therefore keeps a lease in Discord, where every machine sees it: one pinned message the bot writes in the configured
channel (`🔒 notrecode chat-bridge lock · held by <host> (<home>) · … until <time>`, the time a Discord timestamp each
reader sees in their own clock). The server that holds it listens and renews it every 30 s by editing that message, so
renewals, restarts and clean stops notify nobody; any other server on the same bot stays out of the Gateway and reports
`standby` in `notre chat-bridge status`, naming the holder's machine and home. A lock not renewed for 90 s (its holder
crashed) is free, a clean stop ends the lease in the same message, and when two servers start together the older lock
wins. A new message is posted only when the holder changes (`🔒 The notrecode chat-bridge now listens from …, not …`).
To move the listener on purpose, a person runs, on the server that should listen:

```sh
notre chat-bridge takeover            # preview: who holds the bot
notre chat-bridge takeover --confirm  # this server listens now; the old holder stops at its next renewal (≤ 30 s)
```

The lock is found through the channel's pins however far the channel scrolled; `notre config set
chat-bridge.lockChannel <quiet channel id>` keeps it out of a busy mirror channel. An agent is refused (`person-only`).
The lock needs Read Message History in its channel (without it the bridge does not listen and its status names the
permission) and Pin Messages (without it the lock still works, unpinned, and the server logs the missing permission).

### On notre-live (cascade)

The owner's live install (`notre serve :7351`, `~/fleet/notre-live`), on cascade:

```sh
notre-live secrets set DISCORD_BOT_TOKEN
notre-live plugins enable chat-bridge
notre-live config set chat-bridge.discordGuild 123456789012345678
notre-live config set chat-bridge.discordChannel 1578827168488628244
# restart notre-live's `notre serve` so the listener starts, then:
notre-live chat-bridge status --remote
notre-live chat-bridge bind --thread <thread id> --remote
```

## Design

1. **Approve from the chat, in one press.** After GitHub's and CircleCI's Slack approvals: Approve and Deny buttons
   under the run's own permission request line; only someone `chat-bridge.prompters` allows may press (anyone else gets a
   private line and the run keeps waiting); the same message is rewritten in place to `✅ Approved by @alan` and loses
   its buttons. A button is bound to one permission request wait (`notre:run:<run>:approve:<wait key>`), so a stale press never
   approves a later call of the same run; it rewrites the message as answered instead (slack-approval's timeout).
2. **Several servers on one bot need no lock on the relay transport.** The relay's Durable Object can keep
   `thread → { server, epoch }`, send a mirrored thread's events only to its owner and give a new post to one eligible
   server (the channel's pinned server, else the highest priority). The Gateway transport keeps the lock, because
   Discord sends every Gateway event to every session. Until that routed protocol is deployed (owner table, per-owner
   delivery, provisional binding of a new post, then skipping the lock), the lock stays
   ([plans/work/chat-bots.md](../../plans/work/chat-bots.md)).

## Proof

1. `plugins/chat-bridge/test/bridge.test.ts`: bind once, owner message and agent answer mirrored in order, inbound added
   once with no turn and no echo, unbind preview and end; the listener opens only under `chatBridge.serve`.
2. `plugins/chat-discord/test/{gateway,rest,adapter}.test.ts`: identify intents, heartbeat, human-only filter, reconnect
   versus refused (4014 → portal repair), mentions disabled, 429 wait, 403 repair, no token in errors. In-memory Gateway
   and loopback REST, no network.
3. `plugins/chat-bridge/test/prompting.test.ts` and `plugins/chat-discord/test/interactions-gateway.test.ts`: owner
   turns, stranger refused, route from slash commands and the typed operation, suggestions, Gateway interactions answered
   through the callback.
4. `plugins/chat-bridge/test/pause.test.ts`: a paused thread records but runs and posts nothing until resumed; channel
   and everything pauses, a timed pause ending on its own while a channel pause holds, refusals with their repair.
5. Live, 2026-12-05, scratch home and scripted model against the owner's server: [artifacts](artifacts/).
6. `plugins/chat-discord/test/single-listener.test.ts` and `plugins/chat-bridge/test/takeover.test.ts`: two servers on
   one bot share one fake channel; the second waits in standby naming the holder and `notre chat-bridge takeover`, a
   takeover moves the listener, rewrites the one pinned lock and posts one notification, an expired lease is reclaimed, a
   clean stop and a restart reuse the same message, a lock scrolled out of the last 100 messages is found through the
   pins, and an agent's takeover is refused.
7. `plugins/chat-bridge/test/approve-buttons.test.ts`: a waiting chat turn posts Approve and Deny for its permission request, a
   stranger's press changes nothing, a prompter's press approves (or denies) as that person and rewrites the message,
   the resumed turn answers in the mirror, a second press says it was answered. `plugins/chat-discord/test/{rest,relay,
   interactions-gateway}.test.ts`: the action row, the press over the relay and over the Gateway (`UPDATE_MESSAGE`).
8. `plugins/chat-bridge/test/channels-list.test.ts`, `plugins/chat-discord/test/channels.test.ts`: the picker's list
   from roles and overwrites, add all-or-none with the repair, remove preview, per-channel profile.
9. `plugins/chat-bridge/test/links.test.ts`: entries written before the turn, verdicts rewrite them (also a rejection),
   pending entries kept when the agent records nothing, a verdict on an untracked entry refused.
10. `plugins/chat-slack/test/adapter.test.ts` and `plugins/chat-slack/test/bridge.test.ts` (M57): against a fake Slack on a
    loopback socket, an unsigned, forged, stale or tampered delivery is refused with 401, the Request URL handshake is
    answered only once signed, bots, edits and other workspaces are dropped, a thread opens under a root post and its
    replies are read after a cursor; end to end, a signed post by a stranger with guests on `queue` is authored by
    `bridge:slack:U0ADA`, named and pictured from `users.info`, and the agent answers in the same Slack thread.
11. `plugins/chat-slack/test/interactions.test.ts`, `plugins/chat-slack/test/bridge-actions.test.ts` and
    `plugins/chat-slack/test/both-platforms.test.ts` (M59): Block Kit buttons, unsigned presses and commands refused, a
    guest's press answered privately and the run left waiting, a prompter's press approving as Ada and rewriting the
    message, `/notre status|profile|bridge` answered ephemerally with their rights, a slow command answered at its
    `response_url`; Discord and Slack together, each mirror read and answered only on its own platform.
12. `plugins/chat-bridge/test/guests-avatar.test.ts`, `plugins/chat-discord/test/avatar.test.ts` (M57): a guest's
    Discord avatar hash reaches the bridge, the picture is fetched from the CDN once and saved as `image/png`, a new hash
    replaces it, and a refused `participants.setFor` is retried on the next post.
