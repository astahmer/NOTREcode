# Multiplayer: what it is, what is done, what is left (2026-12-20)

The owner's ask `5g06ym7j`: one page that says what multiplayer is for, what already works and what is left. The
detail lives in [multiplayer](multiplayer.md) (slices M1–M37, decisions D1–D101),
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
| Access                  | Private and shared threads with read, queue, steer and approve rights. Live views end on revoke. Expiring browser invites, the Invite sheet, sign-in-page access requests with a match code, and time-boxed steer requests.                                       | 7, 16, 20, 22, 26 |
| Teams                   | A signed roster of installations on one repository: join by code, join link or request, see and steer teammates' threads as granted. The Team panel shows roster, feed and comments. A landed commit carries a `Notrecode-Thread` trailer.                         | 17, 18, 25      |
| Approvals               | An approval is bound to its exact request (a changed request is refused). It reaches only eligible deciders, everyone reads who answered, and it clears for all once answered.                                                                                   | M5, M6, M10     |
| Comments                | Discussions on any message, a person's as well as an agent's, with replies, Resolve and Reopen, @mentions and replies to the inbox, each author's profile picture (M31), in Review line discussions and Team feed comments too (M37). Anchors on diff lines and tool calls with an Outdated mark (M13), a commenter's line comments go to people (M15). Edit and quote a comment (M28). A commenter role comments without sending to the agent. Share lists access with Remove, one guest of a link at a time (M29). | 30              |
| Seeing each other       | Coloured avatars and presence on thread rows (M11), and Present: one person leads, the others follow across threads, with a Stop in sight (M12).                                                                                                                | 2, 6            |
| View-only access        | Signed out on a thread link, a person asks to View, Comment or get Full access. The owner approves what was asked or less; an approved viewer's page opens that one thread live, with no composer (M32).                                                         | 16, 20, 22 (part) |
| Agent identity          | Each agent is `agent:<handle>@<installation did>`, unique across installations (M33), and wears one square face (its glyph in its colour) in the timeline, thread rows, presence and the `@` chip; a swarm subagent wears its lead's face "via" its name (M35). | 32, 33 (part)   |
| Solo by default         | A fresh installation that nobody shares loads no members, invitations or comments, and the first Share turns them on live, from a thread header or the palette's "Share this thread" (M34, M36). One sentence says solo or shared and why, in Settings › People & sharing, `notre status` and `notre sharing status`; a people command on a solo home names `notre sharing start` (M36). An installation that already shares keeps every plugin. | 31 (part)       |
| Shared composer         | Named carets, one send per draft revision, Queue for the named agent, an inline steer guard.                                                                                                                                                                    | 12, 21 (part)   |
| Inbox and notifications | For you / Needs action / Agents tabs. A neutral notification contract with typed actions re-checked at click time. Mention and reply rows lead with the writer's picture (M37). Per-category channels and sounds, quiet hours on the account, desktop, terminal and web push. An hourly auto-archive pass that deletes nothing. | 4, 5, 13, 23, 29 |
| Agents talking          | Agents message an agent, thread, run, person or another installation's shared agent, with delivery states, a loop guard and a rate limit.                                                                                                                       | 9               |
| Connected clients       | Who is connected, how they proved themselves, what each is doing, and one inbox item the first time a new machine connects.                                                                                                                                    | 15              |

## 3. Left, most important first

1. **Owner decisions.** D84–D101 are `PROPOSED` in [multiplayer](multiplayer.md#10-decisions-2026-12-06): comment edit and quote,
   removing one guest, Settings grouping, comment faces, view-only requests, agent identity, solo by default, one face per
   agent and its follow design (D97–D98), how solo is said and the palette's Share (D99–D100), and faces by installation (D101).
2. **Finish solo** (VISION 31, [solo-and-team](solo-and-team.md) M3–M5):
   - the team profile and profile-owned plugin sets;
   - a switch back to solo from the indicator, and the TUI's indicator and Share;
   - Join with a code from the palette (it needs the team plugin, D100).
3. **Agent identity everywhere** (VISION 32, 33):
   - the square in Share;
   - follow and mention bound to the agent rather than its run (designed in D98, not built);
   - a delegated subagent's lineage in presence (swarm subagents are done).
4. **Viewers beyond one thread** (VISION 16, 20, 22): relay browser invitations and pairing, viewers from outside the
   team, and the two-browser invite proof (C8).
5. **Chat bridges** (VISION 24, 28, 34). Discord first, opt-in:
   - scoped guest admission and same-thread replies;
   - several servers sharing one bot without a lock;
   - drafting a plan from a links verdict.
6. **Several teams per person** (VISION 27). A team switcher on the web and in the TUI, and one join path through
   organizations.
7. **Delivery and proofs**:
   - phone push and email (VISION 5);
   - per-device quiet hours on the web and in the TUI (VISION 29);
   - "with Lee" on a co-typed send, a real phone-keyboard proof and federated co-editing (VISION 12, 21);
   - faces in the bell popover and for a peer's grant row, and a profile change stream so a new picture shows at once;
   - the settings browser proof (VISION 8);
   - runs that outlive a one-shot CLI command (VISION 10).
8. **External assistants** (VISION 11). Connectors for named assistants. Nothing is built, and no owner ask ranks it
   above the items above.

Not doing ([multiplayer §7](multiplayer.md#7-not-doing)):
- screen or video sharing;
- merge dialogs;
- mirroring another person's layout;
- a Delta mirror (VISION 19, rejected).
