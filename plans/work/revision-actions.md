# Revision actions: hover, and one verb on several revisions

Status: built and checked, 2026-12-27 (`cfb43f98ae175bf5` scenes, `cd63a1e181d36ee7` real jj, `c6bc16d29274ca96` browser,
pictures `64ffbe4512403e82`/`ca53716f1d5ca133`, red first `f017f7f98e64dc57`; ask `ask00082`, "Hover and batch actions on
revisions, as in jj-view", `b:jmbm`).

## What exists

- One row is one `button[role=option]` (`ui/vcs-history.ts`): lanes, chips, description, age, change id; a click opens it.
- The right-click menu (`rowMenuEntries`) is the only path to a write: Show full diff, Focus history leading here,
  Describe…, Edit, New change here, Duplicate, Revert onto @, Rebase branch onto…, Set bookmark…/tag…, Copy revision ID,
  Abandon…. Each is an existing `vcs.*` operation (`vcs-contracts.ts`).
- Guards existed around a rewrite that moves history (the inline card under the row, `RewriteConfirm.preview`) and Abandon
  (the danger tone, `vcs.undo`): the menu dimmed Describe/Edit/Rebase/Abandon on an immutable revision only, with no reason
  printed, and nothing knew about a workspace; selection was one revision.

## What is missing

1. No affordance: a person must know the menu exists, and the phone has no right click.
2. No multi-select, no count, no action that takes several revisions.
3. No reason on a refused verb, and nothing stopped a rewrite of a revision another workspace has checked out.

## What to take

- jj-view (its `ScmResourceItem` row and PRs [#361](https://github.com/brychanrobot/jj-view/pull/361),
  [#746](https://github.com/brychanrobot/jj-view/pull/746), read through those): Describe, Edit, New child and Abandon sit
  on the row and appear on hover, as icon buttons inside the row, which keeps its height. Copy: a short hover bar whose
  tooltip and accessible name are the verb, revealed by `:hover`/`:focus-within`, absolutely placed so nothing reflows
  (the settings row's `⋯` rule, `plugins/config/src/ui/settings-sections-component.ts:160`). Departure: no squash, and New
  child stays offered on an immutable revision, the one verb jj allows there.
- Linear ([Select issues](https://linear.app/docs/select-issues), read): Shift+Click selects a range off the last pick, Cmd/Ctrl
  toggles one, Shift+↓ extends, Escape clears, and a bar states the count and only the verbs the whole selection allows. Copy
  all of it. Departure: our plain click already opens the revision's files, so a plain click clears the marks.

## The smallest useful slice

- Hover/focus on a row shows Describe…, New change here and Abandon… (the three most used of the menu's list); a phone
  keeps the menu as the way in, at 44 px.
- Shift/Cmd+Click or Shift+↑/↓ mark revisions; the anchor is the row the last mark press named (Linear's rule), a marked
  row is `aria-selected` and the open one `aria-current`, and a bar says "N revisions" and offers Abandon only when every
  marked revision may be abandoned, saying why not otherwise, in words, up to 20 marks.
- One guard, in one place (`rewriteRefusal` in `vcs-contracts.ts`, used by the row, the bar, the menu and both
  operations): the trunk holds a revision, or a workspace has it checked out, so the menu dims those verbs and prints the
  same reason the bar does, and `vcs.abandon` alone refuses with the same words.
- One new operation, `vcs.abandon.set`: it resolves each entry by itself (a stale id costs only its own answer, two
  entries naming one revision count once), checks every revision before touching anything, then runs ONE `jj abandon` over
  the ones that may go, so one `vcs.undo` brings them all back. A refusal stays in `failed` with its reason; if that one
  command fails, nothing left and jj's words say why. The view only draws it.
- The set is its own door: `vcs.abandon.set` sits beside `vcs.abandon` in `plugins/members/src/access.ts` and `policy.ts`
  (`steer`), so a plugin guarding `vcs.abandon` keeps its gate on the single verb and never sees the set's revisions one by
  one: a guard speaks about an operation, not a revision list.
- Both confirmation cards name the workspaces that build on a revision they move ("web-ux builds on this and will be
  moved"), for one and for several; two panels keep their own marks, proven with a test.

## Left for later

- [x] Multi-select on a phone: ⋯ Select revisions starts select mode, where a plain press (a tap) marks or unmarks a
  row instead of opening it; the bar shows on a phone too, with 44 px verbs, says "Tap the revisions to change." until
  one is marked, and its Clear reads Done and leaves the mode. Decided 2026-12-31 by copying our own thread list's Select
  mode (owner-decided, `#thread-select-start`), iOS Mail/Photos' Select…Done and Linear's bulk bar, rather than a
  long-press nobody can discover; desktop keeps Shift and Cmd and gains the same entry only on a phone (`phoneEntry`).
  The full council was not run: a small, reversible label-and-mode choice copied from an existing screen. Proof: the
  scene "⋯ Select revisions lets a plain press mark rows…" (red before: no `select` entry) and
  `vcs-history-panel.system.test.ts` on the phone (taps two rows, asserts 2 marks and 44 px verbs, pictures
  `phone-15-select-mode.png`, `phone-14-describe-set.png`). ^a7kd3m2p
- [x] A second verb in the bar: Describe N… opens a form in the bar (prefilled with the one description when one
  revision is marked, empty for several) and runs `vcs.describe.set`, written the way `vcs.abandon.set` is: each entry
  resolved by itself, the same `rewriteRefusal` guard ("kept its description"), then ONE `jj describe` over the ones that
  may change, so one `vcs.undo` brings every old description back; the marks stay for the next verb. Its own door in
  `access.ts`/`policy.ts` (`steer`). Proof: `vcs-history.system.test.ts` "vcs.describe.set: one press gives the revisions
  that may be rewritten one description…" (real jj, held workspace, stale id, duplicate, undo) and the scene "the bar's
  Describe… opens a form, runs vcs.describe.set with the typed words, and keeps the marks", both green 2026-12-31.
  Rebase onto one target stays the next verb. ^q7fm2bhd
- [ ] A third verb in the bar: Rebase the marked revisions onto one target, through a `vcs.rebase.set` written the way
  `vcs.describe.set` is. Starts when someone picks it up from this file (drain slice d07 put it off). ^rb7xn3kq
