# @notrecode/members

Multiplayer permissions as a plugin: organizations, projects, members, roles, invitations and private or shared threads, enforced by `admit` guards and stream wrappers on the thread, message, agent and run operations. Closes VT3/VT4 (M10/M11) in [plans/14-gap-audit.md](../../plans/14-gap-audit.md).

## What it does

1. **Zero config changes nothing.** With no organization every non-guest call is allowed, as before. The runtime built-in is on by default (invite-collab lead decision, 2026-11-26) and inert: the tables are created on the first guarded call, not at boot, so a single user pays nothing. The first `orgs.create` turns membership on; `plugins.builtin.members.enabled: false` turns the plugin off.
2. **Everyone is a participant id.** A member is the participant id the kernel sees for a caller: the configured local participant, a `server.tokens` participant, a paired relay device's did, a federation peer's did or an agent. `source` records which; `members.candidates` lists the identities this installation knows (configured participant, tokens, `devices.list`, `shares.list` grantees).
3. **Installation owners** (`owners`, plus the configured `participant` and the kernel's `local` default) are allowed everything, also before any organization exists. Only they, or an owner of an existing organization, create organizations.
4. **Roles** are `owner`, `admin`, `member`, `commenter`, `viewer` and custom roles. A custom role is a set of operation patterns (`messages.list`, `runs.*`, `*`) set with `orgs.roles.set`. A viewer reads; a commenter reads and comments (`comments.add`, `comments.resolve`, and drafts line comments with `annotations.*`, which a viewer may not; sending them to the agent, `annotations.send`, needs `queue`); a member reads, sends, steers and approves, and shares or unshares only threads it created; owners and admins do everything, including membership changes. Only an owner grants or takes `owner`; the sole owner cannot be removed or demoted.
5. **Projects** belong to one organization (`orgs.projects.add`); a thread follows the organization of its `project`, else the default (oldest) organization. A membership may be scoped to a project; it overrides the organization role there.
6. **Threads are shared by default** (`defaultVisibility: 'private'` flips it). `threads.unshare` makes one private: only its creator, owners, admins and explicit grants keep access. `threads.share --with <participant> --rights read --rights queue` grants rights to one participant; the only pattern it accepts is an invitation's guests (`guest:<inviteId>:*`, every other `*` is refused as `invalid`). Rights: `read`, `queue` (send), `steer` (run, steer, stop agents and runs), `approve` (approve or reject), `manage` (rename, archive, share).
7. **Agents act with the person's rights.** A caller with `onBehalfOf` is decided as the root of that chain, so an agent never has more rights than the person it runs for. A hop another installation vouches for (`installation` set) stops the walk: only the signed leaf's key was verified, so a federation peer's chain can never claim a local owner's rights — it is decided as that peer participant itself.
8. **Invitations** (`members.invite`) are single-use codes stored as SHA-256 hashes, shown once, with an expiry (default 7 days); `members.accept` makes the caller a member as the participant it calls as. A browser joiner is not a member and gets no code: the invites plugin mints it as `guest:<inviteId>:<n>` and grants its invitation's pattern on one thread.
9. **Guests are a reserved principal, always enforced.** A subject whose id starts with `guest:` is decided before anything else, with or without an organization: it is allowed exactly what a grant matching its invitation holds on the thread the call names (read for `drafts.get`, queue for `messages.send`, …), and a call that names no thread — another thread, `threads.create`, a draft linked to none — is refused. A plain `guest:` id never arrives from input; only `web.guestLogin` mints one, and only `guest:<inviteId>:*` may be a grant pattern.
10. **Reporting lines.** An organization-wide membership may name who it reports to (`notre members update <org> <participant> --role <role> --reports-to <member>`; `reportsTo: null` clears it). The manager must be an organization-wide member of the same organization; a line to oneself, on a project-scoped row, or one that closes a cycle is refused with the loop named. Removing a member clears the lines that pointed at them. `members.list` and `orgs.get` show it.
11. **Hiring approvals.** `notre orgs hiring set <org> approval` (owners only; default `open`) makes an admin's `notre members hire <org> <agent> --role <role>` a pending `hire` request that only an owner answers with `notre members decide <id> --allow --yes`; an owner, or any admin under `open`, hires at once. Under `approval` an admin's `members.add --source agent` is refused with that command. `members.requests` lists hire requests to admins and to whoever filed them.

## Enforcement

| Where                                                                                                                                                             | How                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every operation in `defaultOperationRights` (`threads.get`, `messages.send`, `agent.run`, `agent.steer`, `runs.approve`, the `drafts.*` family, …, 49 operations) | `admit` guard (`members/admit-<id>`): finds the thread from `thread`, `threadId`, `runId` (via `runs.get`) or `draftId` (via `drafts.get`, its `thread`; `null` when it has none) and decides the right needed |
| `messages.watch`, `runs.watch { runId }`, `agent.events { threadId }`, `drafts.watch { draftId }`                                                                 | `around` (`members/watch-<id>`): the stream fails with `OperationDenied` as soon as a change takes the right away                                                                                              |
| `runs.watch`, `agent.events`, `runs.list` without a thread                                                                                                        | elements and rows the caller cannot read are left out                                                                                                                                                          |
| `threads.list`, `threads.search`                                                                                                                                  | `finalize` filters the page                                                                                                                                                                                    |
| `threads.watch`                                                                                                                                                   | `around` filters the snapshot and upserts, and emits `Removed` for a thread the caller loses                                                                                                                   |

Changes publish `members.changes` on the event bus: every process sharing the bus re-reads at once; others re-read after `cacheMillis` (default 1000). A guard that cannot read its state refuses (fail closed) with a recovery hint.

## Notification audiences

Membership wraps `notifications.audience` (an `around` on the runtime's seam) to answer who a notification event reaches when membership decides: `Owner` (the installation owners plus each organization's owner), `Thread` (its creator, every `read` grant, the members of its organization and the installation owners, minus `except` and minus browser guests, which have no inbox) and one named or calling person. A share revoked before an event leaves its reader out; nothing is guessed when the answer is empty, too wide (over 200) or names a thread this installation does not hold — each is a typed `NotificationAudienceUnsupported` with its recovery path. `Team` belongs to the team plugin, which owns the signed roster, so membership passes it on instead of inventing members.

The operation is in-process only (`Internal`): a transport caller — a paired device, an MCP session — is refused, because who an event reaches is not its own business. A producer never imports this module: the routing and inbox adapters ask it through the neutral `notify.route` / `notify.publish` seams.

## Channels

One `exposeTools` declaration gives every operation as an agent tool, an MCP tool, a generated `notre` command and a palette action: `notre orgs create|list|get|remove`, `notre orgs projects add|remove`, `notre orgs roles list|set|remove`, `notre orgs hiring get|set`, `notre members list|add|hire|update|remove|invite|invitations|uninvite|accept|me|candidates`, `notre threads access|share|unshare`. Recorded session: [plugins/members/artifacts/members-session.txt](../../plugins/members/artifacts/members-session.txt). Remote clients get the reads and member writes in `@default` (refused by role in the plugin) and `orgs.create`/`orgs.remove` in `@admin`.

The web settings section is a Settings island in this plugin (`src/ui/members.ts`): it reads and writes `orgs.*` / `members.*` on the page's connection with the app's shared buttons, and shows the empty state that creates the first organization.

## Config (`plugins.builtin.members.config`)

| Key                 | Default  | Meaning                                                              |
| ------------------- | -------- | -------------------------------------------------------------------- |
| `owners`            | `[]`     | Extra installation owners (the configured participant always is one) |
| `defaultVisibility` | `shared` | What a thread is before anyone shares or unshares it                 |
| `cacheMillis`       | `1000`   | How long a process trusts its membership snapshot without a change   |
| `invitationTtlMs`   | 7 days   | Invitation lifetime when `members.invite` names none                 |

## Decisions

1. **Build, not port.** No reference harness has per-thread rights over a plugin kernel; the policy is ~150 lines of pure functions (`src/policy.ts`) with unit tests.
2. **Off by default, open until the first organization.** A single-user installation pays nothing; enabling the plugin alone changes no decision.
3. **Rights per thread, roles per operation pattern.** Built-in roles are fixed; a custom role is data. The operation → right table is a plugin option (`operationRights`), not hard-coded in the guards.
4. **Fail closed** when the membership store or a thread lookup fails; allow-through only when the named thread or run does not exist, so the operation's own not-found error answers.
5. **The sole owner is protected by the write itself.** Demoting or deleting the last organization-wide owner is refused inside one conditional SQL statement (`store.ts`), so two processes on one home cannot both pass; the plugin turns a refused write into `last-owner`.
6. **Federation is decided like any caller.** A peer's request reaches the kernel as the peer's did, so the same guards apply; `notre://<owner>/thread/<id>` resource ids are decided on the local thread, and `capabilities.grant` needs `manage` on the thread (a member hands out capabilities only on threads it created).
7. **Guard lookups run as an in-process sentinel participant** recognized by object identity, so `threads.get` or `drafts.get` inside a guard does not recurse and cannot be forged by a token.
8. **A guest is decided by its invitation, never by the installation's defaults.** The no-organization "everyone may do everything" behavior is for people with an identity this installation already trusts; a browser joiner holds one grant on one thread, so it is checked first and everywhere, and a lookup that cannot answer refuses instead of opening (fail closed). Members never imports the drafts package: a draft's thread crosses the wire, decoded by a local Schema.
9. **Publishing a public page is sharing.** `shareLinks.create`, `shareLinks.summarize` and `shareLinks.download` need `manage` on the thread and follow the creator rule, so a viewer, a commenter or another member cannot hand the thread to anyone holding a link; `shareLinks.preview` only reads. share-links' `publicPages` narrows it further (M23, D60).

## Design: presence, follow and approvals

Who is here is an avatar stack in each person's colour (Figma, Zed, Google Docs); an agent is named by the thread's
agent, never a run kind or id. Following starts from an avatar (Zed), shows as a border and a Stop at the top (tldraw,
Figma) and ends on any input of your own. The approval card says who started the turn and why it asks, in plain words
("Lee started this turn. This thread asks before anyone else's agent changes files.").

## Open items

1. Cross-process revocation of a live subscription needs the `sqlite` event-bus backend (the runtime default on a file home, proven by `test/cross-process.test.ts`); with an in-process bus another process sees changes only through `cacheMillis`.

## Progress

1. 2026-11-27: notification audiences — membership resolves `Owner`, `Thread`, `Participant` and `Caller` for the routing and inbox adapters, refuses `Team` to the team plugin, never guesses an empty audience and refuses a transport caller (`test/notification-audience.test.ts`, 10 tests).
2. 2026-11-26: guests (`guest:<inviteId>:<n>`) are enforced with or without an organization, decided only by their invitation's pattern grant on the named thread; the `drafts.*` family is guarded per draft thread; `threads.share` accepts no wildcard but `guest:<inviteId>:*`; 36 tests.
3. 2026-11-25 (second round): atomic sole-owner write across processes, federation peers and `capabilities.grant` under membership, viewer token refused over a real `notre serve`; 25 tests.
4. 2026-11-25: contracts, policy, store, guards, stream revocation, exposures, settings frame, runtime built-in, exposure groups, CLI recording; 20 tests (`pnpm exec vitest run plugins/members`, `apps/cli/test/members.test.ts`).
