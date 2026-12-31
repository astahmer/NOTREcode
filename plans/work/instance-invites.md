---
work: plan
id: fr3nd7vx
workstream: rcjhw814
short: Invites
audience: internal
---

# Invite a friend onto the whole installation

Owner, 2026-12-30 (asks `rjp0k459`, `gcrhdd5q`, `dm7j5sz5`, `xzwwjhnz`): "we should make it super easy to invite a friend
on our instance (not a specific thread); without being limited by a 10min link. when giving links (how do we even give
access links btw?) we should be able to set a number of usage / time expiry and/or require a OTP. we should also let the
friend come in by giving them some kind of password (think wifi password) or QR code. lets plan this with the council
first". Status tags as in [plans/README.md](../README.md).

**Resume here** — council rounds 1–2 done (below). S1 is being built (supervisor, 2026-12-30: "Start S1 now"), with
friend agents off and no owner account lent until Q1 and Q3 are answered (IF14). Q2 is decided: passphrase and card in S2.

## How access is given today

| Way in | Who the browser becomes | Reach | Limits |
| --- | --- | --- | --- |
| `web.signIn` link (`#login=`), Pair a phone, Ask to edit | **the owner** (the participant who minted it) | everything | 10 min, single use (`loginTtlSeconds` 30–3600) |
| `invites` (Share › Invite) | `guest:<invite>:<n>` | one thread | 1–10 uses, 5 min – 7 days, match-word approval, 6-char `/join` code (15 min) |
| `members.invite` | the caller of `members.accept` | an organization | single use, 7 days, no browser flow |
| `share-links` | nobody (public page) | one snapshot | passphrase, expiry |

So no way in today makes a friend a separate person on the whole installation: the only installation-wide link hands
over the owner.

## Council

Rounds kept in `.tmp/instance-invites/2026-12-30/` and `~/.notrecode/councils/instance-invites` (`council:check record`).
Seats: Claude Opus 5.6 and DeepSeek v4.1 Flash. GPT Astra and Gemini Hydrogen were not seated: no Codex or Copilot
account is signed in.

| Seat | Round 1 (today / proposal) | Round 2 (folded draft) |
| --- | --- | --- |
| Claude Opus | 3 / 8.5 | 7 (8.5 with the fixes below) |
| DeepSeek Flash | 2 / 8 | 6.5 |

Verified on main: `web.signIn` signs in as the minter (`plugins/web-auth/README.md:12`); with no organization every
non-guest call is allowed (`plugins/members/src/policy.ts:614`); a member is allowed everything on a thread it created
before its role is read (`policy.ts:621`) and is never asked for approval there (`policy.ts:670`); `members.accept` joins
the caller (`plugins/members/src/plugin.ts:1111`); the shell sandbox is off by default
(`plugins/tools-core/src/builtin.ts:11`); `/join` code limits key on the remote address
(`plugins/web-auth/src/route.ts:111`); `invites` keeps the link in clear for Copy again (`plugins/invites/src/store.ts:46`);
budgets already scope to a participant (`plugins/budgets/README.md:3`).

## Decisions

| #   | Topic | Status | Direction |
| --- | ----- | ------ | --------- |
| IF1 | Owner of the feature | `PREFERRED` (council, both seats) | `members.invite` becomes the one installation invite; `web-auth` adds an internal `web.memberSignIn` beside `web.guestSignIn`; `invites` stays the one-thread guest invite. One Invite sheet whose first choice is "This thread" / "Whole installation", one operation behind CLI, MCP, palette and agent tool. No third invite system. |
| IF2 | What the friend becomes | `PREFERRED` (council) | A real participant `person:<id>` minted by the join route itself (never the caller of `members.accept`), its own sessions, never `guest:` and never the owner. Use, membership and session commit together or not at all. |
| IF3 | First invite turns membership on | `PREFERRED` (council) | It creates the installation organization with the owner as owner, after a preview of every `members.candidates` identity (tokens, paired devices, share grantees) that would lose access, with "add them" offered; nothing changes until confirmed. |
| IF4 | Role `friend` | `PREFERRED` (council) | Member minus `approve`, minus admin, minus the creator powers (share, unshare, approval policy, share links, capabilities, chat bridge, export) even on threads it created: a ceiling checked before the creator rule. The sheet says in words what it allows ("reads N threads, starts agents, spends …"). |
| IF5 | What the friend sees | `PREFERRED` (council, both seats) | Only the projects the invite names; none preselected, the owner picks at least one, and the sheet counts the existing threads that become readable. "Whole installation" means one identity on the installation, not every thread. |
| IF6 | Invite knobs | `PREFERRED` (council) | Uses 1 (1–10 in slice 1, more later), invite expiry 7 days (1 h – 30 days), owner approval with two match words on. Unlimited uses or no expiry, when they come, force approval on. |
| IF7 | Friend's access expiry | `PREFERRED` (Opus; Flash wanted 30 days) | Never by default; optional 1 / 7 / 30 days, stored on the membership and checked on every call, so a recovered passkey or a running agent does not outlive it. Browser session 30 days sliding, passkey recovery after. |
| IF8 | "Require an OTP" | `PREFERRED` (council, both seats) | Two labelled choices: "I approve each person" (match words, default) or "Ask for a one-time code" (the existing 6-char `/join` code, single use, 15 min, sent another way). No TOTP: the friend has nothing enrolled yet. |
| IF9 | Link, QR, card, passphrase | `PREFERRED` (council) | One invite, shown as a link `<origin>/#join=<256-bit code>` (fragment, stored hashed), a QR of that same link (an https URL, not the Wi-Fi `WIFI:` format), a printable card (installation name + passphrase, like a Wi-Fi card) and a passphrase typed at `<origin>/join`. Shown once; Copy again rotates (and the same fix lands for `invites`' stored link). |
| IF10 | Passphrase safety | `PREFERRED` (council, both seats) | Off by default; server-generated, 5 words from a 7,776-word list (~64 bits), slow salted hash, looked up by the invite's public name. Typing it only **asks** to join: owner approval is always required. Per-invite, per-address and installation-wide throttles that never burn the invite; a `trustedProxies` setting so the address is the client's; rotating it cancels pending requests and keeps existing members. |
| IF11 | Revoke | `PREFERRED` (council) | "Stop new joins" or "Also remove the people who joined": signs them out, revokes passkeys, and stops their runs, triggers and processes. |
| IF12 | Machine access | `OPEN` (owner) | Friend threads never get full access and their agents stay in workspaces. Nothing confines a per-person shell today (sandbox off, full-access runtimes bypass permissions). See question Q3. |
| IF13 | Subscriptions | `DECIDED` (owner, 2026-12-31, question f2c6d472) | The owner lends picked accounts: a per-person account allowlist in S3. The owner's words: "option 2 "i lend picked accounts" tho the "friend" rly is just me from another network/device (like when im visiting my parents etc) so ofc its going to be my accs". So the usual friend is the owner on another device, using their own accounts. Lending to another person is still not checked against the providers' terms (golden rule 7), so S3 records that source before an account is lent to someone else. |
| IF14 | S1 before Q1/Q3 | `DECIDED` (supervisor for the owner, 2026-12-30) | S1 ships with one setting, `members.friendAgents`, off by default: a friend reads and comments but cannot start runs, and no owner account is used on a friend's behalf. The owner's answers to Q1 and Q3 flip it in S3. |
| IF15 | Passphrase timing | `DECIDED` (supervisor for the owner, 2026-12-30) | Passphrase and printable card come right after link + QR, in S2. Question Q2 withdrawn. |

## Waiting on the owner

- ~~Q1 Subscriptions~~: decided, the owner lends picked accounts (IF13, f2c6d472).
- ~~Q2 Passphrase and card in slice 1 vs slice 2~~: decided, S2 (IF15).
- Q3 (question 82e28774, skipped by the owner on 2026-12-31, so it stays open and `members.friendAgents` stays off) Machine wall for friend agents: "trusted friends only, no sandbox, owner approves every change" in slice 1 vs
  require `tools.sandbox: enforce` for friend threads before shipping.

## Slices

- [ ] **S1** link + QR, uses/expiry, match-word approval, `friend` role ceiling before the creator rule, named projects, atomic org bootstrap with preview, `web.memberSignIn`, both revokes, access expiry, `members.friendAgents` off (IF14); built on `keep/instance-invites-s1`, lands as pull request 208 from the rls606 fork (owner, fafcfa44); waits on the owner's merge (plans/17 MB2). ^fs1kq7vd
  Lines 1–3 are scoped tests green. The owner answered a1bef01d and afd92890 "Good". On de673f21 the owner asked for a more compact link section, a better project picker and a calmer phone layout; the owner answered the round 5 rework (1b463cb8) "Good" (council 6.125, 6.5, 6.5, 6.625: plans/17 MB2).
- [ ] Owner notification when a browser waits on a members invitation link: line 3 lists the waiting browsers under Settings › Members › Invite a friend with Check again, but nothing tells the owner to look; needs an inbox item or push from `web.memberSignIn`'s join request, starts with S2 or when the owner asks. Asked in rjp0k459. ^mj5wq8rt
- [ ] Members link uses `#login=<code>` (the existing guest fragment) instead of IF9's `#join=`; S1 line 2 reused the login route to avoid a second redeem path. Decide in S2 when `/join` and the passphrase land: rename both or amend IF9. Asked in gcrhdd5q. ^mj7fr3kn
- [ ] Share sheet entry "This thread / Whole installation" (IF1): line 3 puts the friend invitation in Settings › Members only; the share sheet still invites to one thread. Waits on S1 landing; starts with S2's invite surface. Asked in rjp0k459. ^sh8thw2k
- [ ] **S2** passphrase, printable card, one-time-code choice, `trustedProxies`, installation-wide hash throttle; starts when S1 lands (IF15). ^fs2pw4mc
- [ ] **S3** per-person account allowlist (Q1 decided: the owner lends picked accounts, IF13) and the machine wall from Q3, which the owner skipped (82e28774); the allowlist can start after S1 lands, the wall waits on a new answer to Q3. ^fs3ac9wz
