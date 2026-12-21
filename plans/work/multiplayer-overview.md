# Multiplayer: what it is, what is done, what is left (2026-12-21)

The owner's ask `5g06ym7j`: one page that says what multiplayer is for, what already works and what is left. The
detail lives in [multiplayer](multiplayer.md) (slices M1–M52, decisions D1–D131),
[04-federation-multiplayer](../04-federation-multiplayer.md) (identity, teams, transport),
[solo-and-team](solo-and-team.md) (profiles) and VISION §6 (items 1–34, the source of the statuses below).

## 1. Product description

NOTREcode threads are shared rooms where people and agents work on the same code. You invite a teammate to a thread
or a team. They see who is there and what the agents are doing, live. They comment for each other without feeding the
agent and type in the same composer as you. Each person approves only what their role allows, and everyone reads who
answered. Each person's inbox holds only what needs them. Every action names the person at the root of its
delegation chain, so a landed commit still says whose thread it came from.

Alone, it should cost nothing: multiplayer is a profile you switch on with your first Share, not a tax on solo work.

## 2. Done

| Area                    | What works                                                                                                                                                                                                                                                       | VISION §6       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| Participants and audit  | People, local and remote agents, bots, automations and MCP callers are named participants. Every call records who acted, on whose behalf and through which delegation chain.                                                                                    | 1, 3            |
| Live shared threads     | Several people and agents work in one thread live. Presence shows who is watching (people, devices, peers, running agents). Authors show a name, colour, kind badge and avatar.                                                                                  | 2, 6, 14        |
| Access                  | Private and shared threads with read, queue, steer and approve rights. Live views end on revoke. Expiring browser invites, the Invite sheet, sign-in-page access requests with a match code, and time-boxed steer requests. A phone paired through the relay from a person invitation is that invitation's guest: one phone per invitation, at most 7 days, cut by Revoke, and it says so when its access ends (M48).                                       | 7, 16, 20, 22, 26 |
| Teams                   | A signed roster of installations on one repository: join by code, join link or request, see and steer teammates' threads as granted. The Team panel shows roster, feed and comments. A landed commit carries a `Notrecode-Thread` trailer. One person in several teams picks one with a switcher on the web, `/team 2` in the TUI or `notre team pick`, and every team is recorded as an organization (M39). | 17, 18, 25, 27  |
| Approvals               | An approval is bound to its exact request (a changed request is refused). It reaches only eligible deciders, everyone reads who answered, and it clears for all once answered.                                                                                   | M5, M6, M10     |
| Comments                | Discussions on any message, a person's as well as an agent's, with replies, Resolve and Reopen, @mentions and replies to the inbox, each author's profile picture (M31), in Review line discussions and Team feed comments too (M37). Anchors on diff lines and tool calls with an Outdated mark (M13), a commenter's line comments go to people (M15). Edit and quote a comment (M28). A commenter role comments without sending to the agent. Share lists access with Remove, one guest of a link at a time (M29). | 30              |
| Seeing each other       | Coloured avatars and presence on thread rows (M11), and Present: one person leads, the others follow across threads, with a Stop in sight (M12).                                                                                                                | 2, 6            |
| View-only access        | Signed out on a thread link, a person asks to View, Comment or get Full access. The owner approves what was asked or less; an approved viewer's page opens that one thread live, with no composer (M32). A viewer outside the team reads that one thread and its files and nothing else, proven in two browsers (C8, M40). A guest reads names and pictures only of the people in its thread; anyone else is "Someone" (M43). | 16, 17, 20, 22 (part) |
| Agent identity          | Each agent is `agent:<handle>@<installation did>`, unique across installations (M33), and wears one square face (its glyph in its colour) in the timeline, thread rows, presence and the `@` chip; a swarm subagent wears its lead's face "via" its name (M35). Follow and `@mention` bind to the agent, not one run; its square shows in Share; a delegated subagent reads "via" its coordinator (M38). | 32, 33          |
| Solo by default         | A fresh installation that nobody shares loads no members, invitations or comments, and the first Share turns them on live, from a thread header or the palette's "Share this thread" (M34, M36). One sentence says solo or shared and why, in Settings › People & sharing, `notre status` and `notre sharing status`; a people command on a solo home names `notre sharing start` (M36). An installation that already shares keeps every plugin. `notre sharing start --team` turns the team profile on; `notre sharing stop`, Switch back to solo and the TUI's `/sharing` go back, refused with each reason while anything is shared (M42). The palette's "Join with a code" turns sharing and the team on, then joins (M39). Only comments other people wrote keep a home shared, and the team profile never turns back on a plugin the person switched off; the TUI has a solo / shared / team chip (hidden by default) and Share this thread in its palette (M44). | 31              |
| Shared composer         | Named carets, one send per draft revision, Queue for the named agent, an inline steer guard. A co-typed send reads "Sam · with Lee", and nobody can credit a third person (M41, M43). A phone keyboard (keys, autocorrect, input-method words) co-edits with a desktop, carets kept (M47). Two installations co-edit a shared thread's composer: the host keeps the only draft, and carets, typing, the queue move and one Send go through it; a read-only share gets nothing (M49).                                                                                                                       | 12, 21          |
| Inbox and notifications | For you / Needs action / Agents tabs. A neutral notification contract with typed actions re-checked at click time. Mention and reply rows lead with the writer's picture, in the bell popover too. A new picture shows at once everywhere: timeline, rows, Here now, reading marks (M37, M41, M44). Phones that installed the web app get push with a per-device switch, quiet hours and rules per device on the web and in the TUI, and an opt-in email channel (M46): Settings › Notifications › Email sets the relay and your own address, Send test mails you one, a mail refused for good is not retried, and nobody else's address is shown (M51). Per-category channels and sounds, quiet hours on the account, desktop, terminal and web push. An hourly auto-archive pass that deletes nothing. | 4, 5, 13, 23, 29 |
| Agents talking          | Agents message an agent, thread, run, person or another installation's shared agent, with delivery states, a loop guard and a rate limit.                                                                                                                       | 9               |
| Chat bridges            | A Discord thread bridged to a notrecode thread can admit its posters as guests (`bridge:discord:<id>`, comment or queue, off by default), and the agent answers in the same Discord thread. With `chat-bridge.routing routed`, several servers share one bot with no lock, and an offline server's messages wait with one line in Discord. A links verdict can draft a plan in `plans/inbox/`. A guests switch sits in the thread card and in Settings, guests read by their Discord names, and a conversation whose server never comes back moves to another (M50). Proven against a fake Discord only (M45, M50). | 24, 28, 34 (part) |
| Settings and the CLI    | Settings › Members lists an organization's invitations, projects and roles, proven in a browser at desktop and phone widths (M47). A one-shot `notre chat` hands its turn to this home's `notre serve`, so it survives the command; Ctrl-C detaches (M47). `notre -p`, `runs retry` and `runs resume` hand off the same way, and custom roles are created, edited and deleted in Settings › Members (M52). | 8, 10 (part)    |
| Connected clients       | Who is connected, how they proved themselves, what each is doing, and one inbox item the first time a new machine connects.                                                                                                                                    | 15              |

## 3. Left, most important first

1. **Owner decisions.** D84–D131 are `PROPOSED` in [multiplayer](multiplayer.md#10-decisions-2026-12-06), from comment
   edit and quote (D84) to the CLI hand-off and custom roles (D130–D131).
2. **A real Discord run** (VISION 24, 34): M45 and M50 are proven against a fake; a test Discord account and a
   deployed Worker are needed. Still missing: Discord avatars, routed mode for the Gateway transport, the old
   history on the server that takes over, Slack and other adapters.
3. **Push to a phone paired through the relay** (VISION 5, D123): the relay cannot wake a closed page, so the phone
   must subscribe to Web Push from the relay app page. Not built.
4. **Review leftovers**:
   - inviting a relay phone is a command (`notre devices pair --invite`), not a Share button;
   - a guest's scope does not name people known only through federation, and co-editing has no test with two real
     `notre serve` processes;
   - the email form has no generated evidence scene, and an address saved in a profile before M51 is still readable
     there;
   - the web's open-invitation filter ignores expiry, so Delete on a role stays off until the invitation is revoked.
5. **A physical phone keyboard test** (VISION 21): the browser proof uses emulated input.
6. **External assistants** (VISION 11). Connectors for named assistants. Nothing is built, and no owner ask ranks it
   above the items above.

Not doing ([multiplayer §7](multiplayer.md#7-not-doing)):
- screen or video sharing;
- merge dialogs;
- mirroring another person's layout;
- a Delta mirror (VISION 19, rejected).
