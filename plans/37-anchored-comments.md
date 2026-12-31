# 37 — Comments that attach to anything

Status: building (owner, 2026-12-30: "Yes, in that order"; orchestrator, 2026-12-31: first slices in parallel). Building block 2 of 5. Audit rows D3, D4 in
[plan 34](34-duplicate-systems.md).

Resume here: C1 (anchor kinds declared as data) and C2 (change pypzmstm: comments on a project or the installation,
installation ones for its owners only) C3 and C4 are with the landing lead, unverified (owner's order 416mw5f0). C6 (comments forwarded to the
thing's host) is being built on C4. C5 waits on plan 39 T1 on main and the web; C7 (`^c7wnrhk2`) comes after C2 lands.

## 1. The question

How does any plugin let people comment on one of its things (a board shape, a page field, a card, a backlog item, a
diff line) without a comments table of its own, and how does the comment find its place again after the thing changed?

## 2. What exists

`plugins/comments` anchors to a message, a tool call or a file line (`anchor_kind`, `anchor_id`, `excerpt`,
`plugins/comments/src/store.ts:18-31`), with replies (`parent`), resolve, edits (`comment_edits`). Every comment needs a
thread (`thread TEXT NOT NULL`), so a project-level page or board cannot be commented. Two other stores repeat the
job (backlog, team; see plan 34 D3); reviews' line comments are already annotation drafts.

## 3. The design

1. **Anchor kinds are declared as data** by the plugin that owns the thing: `commentAnchor({ kind, schema, label,
   resolve })`. `schema` decodes the anchor (`{ board, shape }`, `{ kind, panel, key }`, `{ item }`, `{ file, line,
   revision }`); `resolve` answers where it is now, or `gone`. An undeclared kind still stores and lists, drawn
   generically (golden rule 16).
2. **Owner scope, not only a thread**: a comment belongs to `(scope, owner)` like a synced document (thread, project,
   installation). Read and write rights are those of the owner (`threads.access` for a thread).
3. **Metadata** on a comment thread (JSON, filterable), as Liveblocks threads have.
4. **Anchors that move**: an anchor inside shared text keeps a Yjs relative position (plan 39); a file line keeps the
   revision it was made on and re-resolves through the owning plugin; a deleted target shows "the item is gone" with the
   last excerpt.
5. **Who reads it**: an agent lists comments through the `comments` tools with its caller's read rights. An anchor
   kind may say `toAgent: true`; then a new comment of that kind is also pushed into the running agent's context by the
   owning plugin.
6. **Mentions and notices** go through `notifications.send` (inbox), never a channel of their own.
7. **Across installations** a comment is stored with the owner of the thing and read from there (the `team.comments`
   pattern), through federation's thread forwarding.

## 4. Decisions

| Id  | Decision                                                                                                                                                                                                                                                                                              | Status      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| AC1 | One comments store; plugins declare anchor kinds instead of tables                                                                                                                                                                                                                                    | `CANDIDATE` |
| AC2 | A comment belongs to an owner scope (thread, project, installation); `thread` becomes optional                                                                                                                                                                                                        | `CANDIDATE` |
| AC3 | Comments are agent tools already (`plugins/comments/src/exposures.ts:20`): an agent lists them through the tool with its caller's read rights. `toAgent` decides only whether a new comment of that kind is pushed into a running agent's context. Review line comments are annotations, not comments | `CANDIDATE` |
| AC4 | Annotations stay separate (plan 34 D4)                                                                                                                                                                                                                                                                | `CANDIDATE` |
| AC5 | A comment on a moved or deleted thing is kept and shown with its last excerpt (rule 17)                                                                                                                                                                                                               | `CANDIDATE` |

## 5. Slices

| Slice | What                                                                                                   | Proof                                                                                                                                                                                                                                                               |
| ----- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1    | Anchor-kind registry; message, tool call and file line re-declared through it                          | existing comments tests green; a unit test declares a new kind from a test plugin and adds, lists and resolves a comment on it; a comment on a kind without `toAgent` is never pushed into a run, and the list tool refuses an agent whose caller has no read right |
| C2    | Owner scope: comments on project and installation owners, rights from the owner                        | unit: a project member comments on a project board shape; a stranger is refused; a forged owner in the call is refused; a member removed mid-session can no longer list; a thread comment works as before                                                           |
| C3    | Metadata and filter; a unique index on a kind's declared key field (backlog's `(source, external_id)`) | unit: list by metadata field returns only matching threads; a second comment with the same declared key is refused                                                                                                                                                  |
| C4    | Moved and gone anchors (text anchors after plan 39 T1, as relative positions)                          | unit: the target is deleted, the comment lists as gone with its excerpt; a file line re-resolves after an edit above it                                                                                                                                             |
| C5    | Anchor kinds for shared values (`panel`, board shape, card) and the kit's comment pin                  | web-testing: pin on a board shape, reply, resolve; desktop and 390 px screenshots; two panels of one kind keep their own open pin                                                                                                                                   |
| C6    | Owner-hosted comments across installations                                                             | system test on a fleet host: a guest comments on a host thing; the row lives on the host                                                                                                                                                                            |

Moving backlog and team comments onto this is plan 41 R4 and R6 (reviews has none left).

- [ ] C7: owner kinds of comments are declared as data through an owner-target hook, so `plugins/members/src/access.ts` stops naming `comments.*` operations; members reads the declaration. Starts after C2 lands (landing lead, 2026-12-31: "please record a work line for the declared owner-target hook")
      ^c7wnrhk2
- [ ] C8: an author hides their own comment (`comments.delete`: a preview unless `confirm: true`; the words are hidden, replies and history kept). Built alongside C6 without a plan row; it goes to the landing lead only after the hide-or-delete decision goes through ask-rephrased, replicate-best and a council (AGENTS.md baseline rule 10)
      ^c8hdcmtz

## 6. Out of scope

Comment reactions and emoji; email digests; comments inside rich text formatting (plan 39 has plain text only).

## 7. References studied

| Reference                                 | What we take                                                                           | Source                                                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Liveblocks Comments (leader)              | Threads with metadata, filter by metadata, resolve, mentions, notifications by webhook | read: liveblocks.io/docs/products/comments and the React API reference (2026-12-30) |
| Figma comments (leader)                   | A pin on a node that follows it; resolved threads hidden by default                    | _(recall)_                                                                          |
| GitHub review comments (leader)           | A comment on a line of a revision, "outdated" when the line changed                    | _(recall)_                                                                          |
| Our `comments` plugin (open source, ours) | Anchor kind + id + excerpt, replies, resolve, edits                                    | `plugins/comments/src/store.ts:18-60`                                               |

## Council

Seats Claude Opus 5.6 and GPT 6.3 Astra, read-only, invented data only; rounds kept in `.tmp/council/2026-12-30/r1` and
`r2` of the planning workspace (`council:check` passed both). Two seats: the DeepSeek Flash seat was skipped by the
orchestrator's decision (2026-12-30), and the owner read the plans on these two.

| Round                 | Opus | Astra | Median |
| --------------------- | ---- | ----- | ------ |
| 1 (first draft)       | 7    | 7     | 7      |
| 2 (round 1 folded in) | 7    | 7     | 7      |

Every round-2 finding was checked against the code and folded in this revision. Open: anchor kinds for text (C4) wait on plan 39 T1; the unique key of C3 is the only new constraint.
