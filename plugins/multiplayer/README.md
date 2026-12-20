# multiplayer

One place to answer "who can reach what right now", and to take it back. Sharing lives in several plugins, each owning
its own data and rights; this plugin owns none of it. It reads each owning plugin, lists what they expose in one
inventory, and sends every revoke back to the plugin that owns the row.

**Off by default** (`enabled: false` in `packages/runtime/distribution.json`; decision D75, `PROPOSED` in
[plans/work/multiplayer.md](../../plans/work/multiplayer.md) §10). A team turns it on with
`notre plugins enable multiplayer`. Nothing runs at setup: no timer, no fiber, no subscription; every read happens when
someone opens Settings › Multiplayer, draws a thread header, or runs `notre multiplayer`.

## The options, and who owns each

Settings › Multiplayer is the one place for the sharing options. Each is written to the plugin that owns it
(`config.set`, or `config.unset` for Default), so the owning plugin's own schema and default still apply:

| Option                                    | Owned by                                          | Key                             |
| ----------------------------------------- | ------------------------------------------------- | ------------------------------- |
| Public pages: on, admins only, off        | [`share-links`](../share-links)                   | `share-links.publicPages`       |
| How long a public page lives              | [`share-links`](../share-links)                   | `share-links.defaultExpiryDays` |
| How long an invitation link lives         | [`invites`](../invites)                           | `invites.ttlSeconds`            |
| How many browsers a link for anyone signs | [`invites`](../invites)                           | `invites.maxUses`               |
| Who sees a thread nobody shared           | [`members`](../members)                           | `members.defaultVisibility`     |
| Whose agent changes wait for the owner    | [`members`](../members)                           | `members.defaultApprovals`      |
| Turning public pages on at all            | the plugin manager (`plugins.enable share-links`) | `plugins.builtin.share-links`   |

An option whose plugin is not loaded says so ("It is off") and cannot be set; a plugin missing a key (share-links
before `publicPages` exists) is tolerated the same way. Only the installation owner changes options; anyone else reads
them.

## Active exposure

`multiplayer.exposure` lists, one row each, with the thread's title, who shared it, who it reaches, the role, and when
it was created, expires and was last opened:

| Kind          | Read from                                                     | Revoked through                                                                                                      |
| ------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `public-page` | `shareLinks.list`                                             | `shareLinks.revoke`                                                                                                  |
| `invitation`  | `invites.list` (every live invitation, no thread needed, D77) | `invites.revoke`                                                                                                     |
| `guest`       | the invitation's joined browsers                              | `invites.removeGuest` on a link for anyone (that guest alone, D86); `invites.revoke` on a named one (the invitation) |
| `grant`       | `threads.access` of each thread                               | `threads.unshare`                                                                                                    |
| `rule`        | `orgs.rules.list` (`{org, project, role}`)                    | `orgs.rules.remove`                                                                                                  |
| `tunnel`      | `web.publicOrigin` and the tunnel                             | `tunnel.stop`                                                                                                        |

The installation owner (`members.me.installationOwner`, D76) sees everyone's rows; anyone else sees only the rows they
shared; a guest is refused. A source that is off is listed under `unavailable` with the reason, never as "nothing
shared". No row carries a code, a token, or a guest's address.

An invitation stays listed after its link expires while a guest it let in is still signed in: expiry ends the link, not
the sessions, and Revoke all signs those guests out. Person shares come from `threads.access` of the threads already in
the list, or of the one thread asked for: no operation lists every share, so a share on a thread with no page,
invitation or guest is found from that thread (`notre multiplayer exposure --thread <id>`, or its Share sheet).

`multiplayer.revoke {kind, id}` dispatches to the owning plugin's revoke, whose own rights decide.
`multiplayer.revokeAll {scope}` takes back `mine` (default) or, for the owner, `everything`: without `confirm: true` it
only lists what it would revoke; with it, it revokes each row and returns what it revoked and what failed. Project
rules are team policy and stay (D78): remove one with `multiplayer.revoke`.

## The header chip

`multiplayer.summary {thread}` is one cheap line for the thread header, drawn just before Share and opening Share when
pressed: `Private`, `Organization`, `1 person · 1 guest · 1 public page`, or `Reachable from the internet`. The last one
appears only when a running public URL (a tunnel) serves a live page or invitation; the address the owner set in
`web-auth.publicUrl` (a tailnet name, a LAN host) reads "Links open on <origin>" instead (D79). It reads facts already
kept and never probes a tunnel. A guest, or a thread the caller may not read, draws no chip.

## CLI

```text
notre multiplayer                      # status: plugins on, every option and its owner, counts, the public address
notre multiplayer exposure             # Active exposure, one row each
notre multiplayer summary <thread>     # the header chip's line
notre multiplayer revoke <kind> <id> --yes
notre multiplayer revoke-all           # lists what would be revoked, changes nothing
notre multiplayer revoke-all --yes     # revokes it (--scope everything: the installation owner)
```

A recorded session: [`artifacts/multiplayer-session.txt`](artifacts/multiplayer-session.txt).

## Operations

All five are `@ui` only: never `@guest`, never `@default` (`packages/runtime/test/guest-exposure.test.ts`,
`apps/cli/test/exposure-audiences.snapshot.json`).

| Operation               | Kind     | What it does                                                                  |
| ----------------------- | -------- | ----------------------------------------------------------------------------- |
| `multiplayer.status`    | query    | Which sharing plugins are on, each option with its owner, counts, the address |
| `multiplayer.exposure`  | query    | Every shared thing, one row each, filtered by caller                          |
| `multiplayer.revoke`    | mutation | One row, through its owning plugin; needs `confirm: true`                     |
| `multiplayer.revokeAll` | mutation | `mine` or `everything`; previews without `confirm: true`                      |
| `multiplayer.summary`   | query    | The header chip's line for one thread                                         |

## Proof

- `test/multiplayer.test.ts`: the inventory filters by caller, the owner sees everything, revoke dispatch, revokeAll
  scope (rules stay), the summary's cases.
- `test/settings.effect.test.ts`, `test/header-chip.effect.test.ts`: Settings › Multiplayer and the chip.
- `test/multiplayer.system.test.ts`: on a real `notre serve`, Sam at 1280 px sees the invitation he made for Bea and Bea as
  a guest in Active exposure, and revokes all; Bea's page at 390 px drops to the sign-in screen. Screenshots in `artifacts/`.
