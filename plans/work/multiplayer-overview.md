# Multiplayer: what it is, what is done, what is left (2026-12-19)

The owner's ask `5g06ym7j`: one page that says what multiplayer is for, what already works and what is left. The
detail lives in [multiplayer](multiplayer.md) (slices M1–M16, decisions D1–D51),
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
| Comments                | Discussions on a message with replies, Resolve and Reopen, and @mentions to the inbox. A commenter role comments without sending to the agent. Share lists access with Remove.                                                                                  | 30 (part)       |
| Shared composer         | Named carets, one send per draft revision, Queue for the named agent, an inline steer guard.                                                                                                                                                                    | 12, 21 (part)   |
| Inbox and notifications | For you / Needs action / Agents tabs. A neutral notification contract with typed actions re-checked at click time. Per-category channels and sounds, quiet hours on the account, desktop, terminal and web push. An hourly auto-archive pass that deletes nothing. | 4, 5, 13, 23, 29 |
| Agents talking          | Agents message an agent, thread, run, person or another installation's shared agent, with delivery states, a loop guard and a rate limit.                                                                                                                       | 9               |
| Connected clients       | Who is connected, how they proved themselves, what each is doing, and one inbox item the first time a new machine connects.                                                                                                                                    | 15              |

## 3. Left, most important first

1. **Solo by default** (VISION 31, [solo-and-team](solo-and-team.md)). Today the multiplayer plugins are on by default
   and the composer checks for company even when you are alone. The goal is a measured `minimal` profile with them off,
   switched on at the first Share.
2. **A read-only viewer role** (VISION 16, 20, 22; roadmap row 18). Asking for view-only access is refused today. Viewer
   sessions and outside-team viewers come with it, along with the two-browser invite proof (C8).
3. **Agent identity** (VISION 32, 33). Every agent needs a stable name and glyph across turns and threads, shown as a
   square beside people's circles. Follow and mention should bind to the agent rather than its run, with an id that is
   unique across installations.
4. **Comment depth** (VISION 30, M13–M16):
   - anchors on diff lines and tool calls, with an Outdated mark;
   - notifications for replies;
   - editing a comment and quoting one into your own message (built as M27, D84–D85 proposed);
   - annotating any message, not only an agent reply;
   - removing one guest of a link without revoking it for the others.
5. **Seeing each other across threads** (M11, M12). Coloured avatars and presence on thread rows, and Present
   (spotlight), where one person follows another across threads.
6. **Chat bridges** (VISION 24, 28, 34). Discord first, opt-in:
   - scoped guest admission and same-thread replies;
   - several servers sharing one bot without a lock;
   - drafting a plan from a links verdict.
7. **Several teams per person** (VISION 27). A team switcher on the web and in the TUI, and one join path through
   organizations.
8. **Delivery and proofs**:
   - phone push and email (VISION 5);
   - per-device quiet hours on the web and in the TUI (VISION 29);
   - "with Lee" on a co-typed send, a real phone-keyboard proof and federated co-editing (VISION 12, 21);
   - the settings browser proof (VISION 8);
   - runs that outlive a one-shot CLI command (VISION 10).
9. **External assistants** (VISION 11). Connectors for named assistants. Nothing is built, and no owner ask ranks it
   above the items above.

Not doing ([multiplayer §7](multiplayer.md#7-not-doing)):
- screen or video sharing;
- merge dialogs;
- mirroring another person's layout;
- a Delta mirror (VISION 19, rejected).
