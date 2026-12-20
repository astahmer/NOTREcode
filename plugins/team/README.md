# @notrecode/team

A team is a **signed peer roster** of installations working on the same repositories. There is no central server and no
account: the installation that creates a team owns the roster, signs every version of it with its Ed25519 installation
key, and mints single-use invite codes. A teammate joins with a code, verifies the signed roster itself and keeps it. The
roster also names who may join without a code (`joinPolicy`) and the person each installation acts for, so one person's
two machines read as one person.

Off by default: the runtime registers the plugin with `enabledByDefault: false`, and every `team.*` operation starts in
`@admin` (it reveals teammates, their URLs and their thread titles). `team.peer.*` is in no exposure group: only the
federation allowlist reaches it.

## Repository identity

`repoKey(url)` turns any form git accepts for a remote into one key teammates share:

| remote                                       | key                                                                |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `git@github.com:Astahmer/dshfiles.git`       | `github.com/astahmer/dshfiles`                                     |
| `https://github.com/astahmer/dshfiles`       | `github.com/astahmer/dshfiles`                                     |
| `ssh://git@github.com/Astahmer/dshfiles.git` | `github.com/astahmer/dshfiles`                                     |
| `https://gitea.local/A/B`                    | `gitea.local/A/B` (path case kept: the host may be case-sensitive) |
| `file:///x`                                  | none: a local path is not a shared identity                        |

The user part, the `.git` suffix and trailing slashes are dropped; an scp-style remote becomes `host/path`; the host is
lowercased, and so is the path on github.com, gitlab.com and bitbucket.org. The remote is `origin`, else `upstream`, else
the first one, read with `jj git remote list` and falling back to `git remote -v`. A project without a remote cannot join
a team (`TeamFailure reason: 'no-remote'`).

## Roster v2: several repositories, a join policy, people

A roster names every repository the team shares, the first one as `repoKey` (`Roster.reposOf`), so a team covering an app
and its API is one roster instead of two. `team.repos {team, add}` takes a project path (its remote is normalised into the
key) or a key as `team list` shows it, and `{team, remove}` the same in reverse; the last repository cannot be removed,
because a team is keyed by at least one. `team.visibility {team, project}` accepts a clone of **any** shared repository: a
project whose remote normalises to a key the roster does not name is refused, with the command that shares it.

`team.policy {team, joinPolicy}` names who may join: `invite` (only a minted code, what a roster written before this
version reads as), `request` (a signed request an admin answers — the default a new team is signed with) or `open`
(anyone holding the link). The policy travels inside the signed roster, so every member reads the same one from the owner.
`team.join {link}` takes the link `team.link` prints alone on an `open` team; any other team still needs a minted code.

Each member carries a `person` (`Roster.personOf`): the participant did the installation acts for, which is why one
person's laptop and server are two installations and one person. `team.join {url, code, person?}` declares it, and
`team.list` answers `people` — the roster's members grouped by person, people in did order. `person` is self-declared like
`name`: it groups a roster and grants nothing, so a forged one changes a list, never an access.

In the Team panel a member row shows that member's profile picture over its initial when the row maps cleanly to a
participant (`memberPerson`, M31): on a team this installation owns, the owner row is the local person; any other row is
the peer profile of the member's installation. This installation's own row on a joined team, and the feed's comments
(a bare author id), keep their initial (plans/work/multiplayer.md D90).

### A roster written before v2 keeps verifying

`repos`, `joinPolicy` and a member's `person` are optional in the contract and `NULL` in the table, and `team.list` reads
them back only when the row has them. That is deliberate: a signature covers canonical JSON, where a key present with
`undefined` is dropped but a key present with `null` is not, and adding a defaulted `joinPolicy` to a v1 payload would make
every old roster stop verifying. So a v1 roster verifies untouched and reads as `invite` over the one repository it names,
and the **first** change (`team.repos`, `team.policy`, a role or a member) writes the whole roster as v2 with a new version
and a new signature. Nothing re-signs an older version behind a person's back.

## Operations

| operation                                        | what it does                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `team.create {project, name?}`                   | reads the project's remote, signs roster v1; this installation owns it                                 |
| `team.invite {team, ttlMs?}`                     | mints a single-use code (7 days by default), stored hashed — here, or through the owner when joined    |
| `team.join {link\|url+code, name?, person?}`     | calls `team.peer.join` on the owner, verifies and stores the signed roster                             |
| `team.link {team}`                               | the `notre://<owner key>/team/<uuid>?at=<url>` link a teammate pastes; an `open` team takes it alone   |
| `team.list {}`                                   | every team here, with whether its signature verifies, and its members grouped by person                |
| `team.leave {team}`                              | forgets a joined team; the owner ends its own once it is the only member                               |
| `team.remove {team, member, confirm: true}`      | drops a member, bumps the version, re-signs (here, or through the owner)                               |
| `team.promote` / `team.demote {team, member}`    | several admins; the last admin cannot be demoted (here, or through the owner)                          |
| `team.repos {team, add\|remove}`                 | shares one more repository (or stops sharing one); the last one cannot be removed                      |
| `team.policy {team, joinPolicy}`                 | `invite`, `request` (the default of a new team) or `open`                                              |
| `team.visibility {team, project\|thread, level}` | `private` (default), `team` or `steerable` on a shared repo or a thread; reconciles the grants         |
| `team.feed {team?}`                              | one signed call per teammate: the threads the caller may see, plus its invitations                     |
| `team.comment {thread, text}`                    | a comment stored with the thread's owner, never a message the agent reads                              |
| `team.comments {thread}`                         | the comments on one thread, read from its owner where they are stored                                  |
| `team.peer.feed {team}`                          | served to peers: the visible threads of this installation and the caller's invitations                 |
| `team.peer.join {code, url, participant, name}`  | served to peers: checks the code, adds the member, answers the signed roster                           |
| `team.peer.roster {team}`                        | served to peers: the signed roster, to member installations only                                       |
| `team.peer.admin {team, action, input}`          | served to peers: an admin of a joined team changes the roster, the owner applies it                    |
| `team.resolve {ref, project?}`                   | a commit or a thread link → `{thread, access, title, hint}`; backs `notre thread-of`                   |
| `notifications.audience {audience, …}` (around)  | a `Team` audience → its signed roster's members (one role if asked); other audiences pass on; Internal |

## Commit links

Every commit a thread workspace lands through `workspaces.snapshot` or `workspaces.integrate` carries one Git trailer:

```
Notrecode-Thread: notre://<installation key>/thread/<id>
```

The owner-keyed id survives a thread move (the host records resolve it), so a pushed commit names the thread that made
it with no server involved. The team plugin only fills the `trailers` input `@notrecode/workspace` already takes, and
`withTrailers` replaces a line with the same key, so a second integrate rewrites nothing.

`team.commitTrailers` decides: on by default, switchable per installation, project and thread
(`notre config set team.commitTrailers false --project`), and `NOTRECODE_NO_TRAILERS=1` turns it off for one shell. Off means
no trailer at all: the plugin adds none, and it never strips a trailer already in a description.

`team.resolve` reads them back: `notre thread-of <commit>` runs `jj log -r <ref> -T description` (falling back to
`git log -1 --format=%B`), parses the trailer, and answers `{thread, access: 'local'|'held'|'none', title, hint}`; a
`notre://…/thread/…` link (or the served UI URL that carries it) resolves the same way with no project. An unknown commit,
a commit without the trailer and a malformed trailer each get their own refusal with the command that fixes it.

## Visibility, the feed and comments

A thread is `private` until someone says otherwise, and the setting is per project and per thread: a thread's own row
wins over its project's row, and a scope with no row is `private`.

| level       | what a teammate gets                                                                       |
| ----------- | ------------------------------------------------------------------------------------------ |
| `private`   | nothing: the thread never appears in a feed, and no share exists                           |
| `team`      | sees it in `team.feed`, reads it (`messages.list`, `messages.watch`) and comments on it    |
| `steerable` | the same, plus `messages.send`: a prompt goes through directly, gated by the owner's roles |

Approving a run is never part of a level: `peers.thread.approve` needs its own grant, so the owner keeps it.

A level is a preset of member rights — `team` is `read`, `steerable` is `read`, `queue` and `steer` — and the team hands
them out through `threads.share` of `@notrecode/members`, which also signs the federation capability a teammate's calls
carry. Team rows are a signed roster, never a second copy of the grants.

Shares are reconciled, never hand-issued. Whenever visibility, membership or a level changes, and every time a feed of a
team this installation owns is served, the plugin compares what the rows want (each visible thread × each roster member
but this installation) with the shares it already signed (`shares.list`): it shares what is missing, renews a share
inside its last 7 days and takes back what is no longer wanted with `threads.unshare`, which revokes the capability
behind it. A downgrade or a removal revokes first, so the wider capability never outlives the decision; the teammate
accepts the replacement itself through `peers.discover` on its next feed.

`team.feed` calls every member once, signed as this installation, and first discovers the offers each of them shares
with the caller so the invitations behind their threads are accepted here. Each answer holds only the threads the caller
may see (the rows carry the owner-keyed thread id, the redacted title, the shared repository key, the level and the run going on).
A member that does not answer is an entry with its reason and the next step, never a silently short list. `private`
threads are absent, and no transcript is included.

A row is built from enumerated fields, never copied from a thread: `team`, `thread`, `title`, `project`, `owner`,
`level`, `updatedAt`, `run`, `watchers`, `attended`. The title is free text someone typed, so it goes through the federation redactor
(`makeRedactor`) in `feed.ts` — a credential shape or a home path in a title comes back as `[redacted:…]`/`~` on both
sides, and the projection does that itself rather than trusting the wire, so it holds whether the owner runs federation
redaction or not. `project` is the normalised repository key, never the owner's local path, and `run` is an id and a
state, never an input or an output. `Feed.rows` takes the installation's own redactor when a caller has one; the default
is federation's built-in rules.

Comments live in the owner's own table and never become thread messages, so the agent loop, which reads messages, never
sees one. They travel over federation with the grant a `team` level issues, keyed by the owner-keyed thread id.

## Never shared

A team answers with a projection, never with the store it projects. These never travel, in any direction, at any level:

| what                                        | why it stays home                                                         | where it is cut off                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| credentials, and `secret:ALIAS` references  | a credential that left is a credential to rotate                          | `feed.ts` title redaction; federation redaction on every peer answer and input     |
| composer drafts and `drafts` documents      | an unfinished draft is the most private writing there is                  | `drafts.*` is in no exposure group and on no peer allowlist: no grant issues one   |
| the owner's local paths                     | a path names a machine, a user and a layout; the repository key is enough | `feed.ts` sends the repo key; `repo-key.ts` returns none for a `file:///` remote   |
| personal memory notes                       | what the owner remembers about itself and its user is not team property   | `memory.*` is not federated; the audience resolver only answers a `Team` audience  |
| `private` threads, and their titles         | private is the default; a title alone can name a client or a plan         | `Visibility.resolve` drops them before a row exists, so no grant is minted         |
| tool output, before redaction               | a command's stdout is where a secret actually shows up                    | federation redaction on the answer; a transcript is never a feed row               |
| approval prompts and the payload they carry | approving is the owner's alone, so the question is too                    | `peers.thread.approve` needs its own grant; no level and no `team.*` op carries it |
| environment variables and process lists     | both describe the machine, not the work                                   | no `team.*` operation reads them into an answer                                    |

The test that pins this is `test/privacy.test.ts`: it seeds a title and a tool output with a credential-shaped value, a
private sibling thread and the local project path, then asserts none of them appears in `team.feed`, the raw
`team.peer.feed` answer, `team.comments` or `messages.list` through the grant — including against an owner with
federation redaction switched off.

## Admins act through the owner

The installation that created a team holds and signs its roster, so a roster write never happens anywhere else. An
`admin` of a team this installation _joined_ (its role in the roster it holds) still runs `team.invite`, `team.remove`,
`team.promote` and `team.demote`: each forwards the action to the owner as `team.peer.admin {team, action, input}`, signed
by this installation, and answers what the owner signed.

The owner takes the caller's installation did from the signed request and checks that installation's role in the roster
it holds _now_: a `member` is `forbidden`, and an admin it demoted is refused on its next call even though the caller's
own copy still says admin. The action then runs with the same rules as a local call (a single-use code, the last admin
cannot be demoted, the owner cannot remove itself), the roster is re-signed and answered, and the calling installation
keeps that version, so the next call starts from the current roster.

Nothing is queued: an owner that does not answer is `unreachable` with the next step, and the admin retries later.

## Authorization

1. `team.create`, `team.invite`, `team.join`, `team.leave`, `team.remove`, `team.promote` and `team.demote` are refused
   when the call arrives through federation (`FederatedRequest`): a roster changes only on the installation that owns it.
   An admin of a team this installation _joined_ acts through the owner instead (see "Admins act through the owner").
2. A roster write on the owner side requires this installation to be the creator (`own`). A joined installation can read,
   leave and ask the owner to act, never edit.
3. `team.resolve` is a read: it reveals which thread a commit names and whether this installation holds it, never a
   transcript.
4. `team.peer.join` needs a valid, unexpired, unused code. Reuse is `forbidden`, expiry is `expired`, an unknown code is
   `invalid`.
5. `team.peer.roster` needs the caller installation's did in the roster; a non-member gets `forbidden`.
6. `team.peer.admin` needs the caller installation's did in the roster **as an `admin` there**: a member is `forbidden`,
   and a demoted admin is refused on its next call, whatever roster copy its own installation still holds.
7. A roster always has at least one admin: demoting or removing the last one is `invalid`.
8. `team.visibility` and `team.feed` read and change this installation's own threads, so a peer request is refused
   (`forbidden`) and neither is on the peer allowlist. Only `team.peer.feed` and `team.peer.admin` are, and both need the
   caller installation in the roster.
9. `team.comment` and `team.comments` need the grant a `team` level issued: a caller without it is refused on the host,
   and so is the next call after a downgrade, a hiding or a removal.
10. `team.visibility` on a project reads its remote: a clone of a repository the roster does not share is `invalid`, so one
    team's threads never become visible under another repository's key. `team.repos` and `team.policy` are roster writes
    like the rest: the installation that owns the roster runs them, a federated call is refused, and `team.repos remove`
    only stops new visibility rows — one already set on a clone of that repository keeps its level until it is changed.

The caller's installation did comes from the signed federation request, never from the payload of `team.peer.join`.

## What leaks

1. The roster: member names, DIDs and URLs, to every member of that team.
2. The redacted title, repository key, level, updated time and run state of every thread at `team` or `steerable`, to
   every member of that team, including a teammate that stopped being able to read it (what it already copied, it
   keeps). Redaction removes credential shapes and home paths, not the meaning of a title: a title that names a client
   still names it.
3. Comments to every grant holder, stored on the thread's owner.
4. Transcripts only to grant holders, after federation redaction.
5. Commit trailers carry the owner key and the thread id into git history that may be pushed publicly; they name the
   thread, not its content.
6. Revocation cannot erase what a member already copied.
7. A steerer's prompt runs with the owner's tools and credentials, as with any multiplayer harness; the owner's member
   guards and approval policy still decide.

## Storage

Five tables, created by the first call: `teams` (roster metadata plus the signature over the current version, `repos` as a
JSON array and `join_policy`), `team_members` (one row per member, ordered by `joined_at`, with the `person` it acts for),
`team_invites` (`code_hash`, `team`, `expires_at`, `used_at`), `team_visibility` (one level per
`(team, project|thread, key)`) and `team_comments` (one row per comment, keyed by the owner-keyed thread id). A level is a
preset of the rights `threads.share` grants, so the grants themselves live in the federation store, not here: migration
`003-team-shares` drops the `team_grants` copy nothing read. The three roster v2 columns are added by
migration `004-team-roster-v2` as nullable: a row written before it keeps `NULL`, which reads as `[repoKey]`, `invite` and
the member's own participant. A member rebuilds the roster from its rows, so a signature that does not verify is a refusal, never a silent
rewrite.
