# What should a thread list row's hover card say, and how densely?

Owner 2026-12-17: the row card (title; Steps / Tokens / Cost / Project in a label column; "F2 to rename") "rly sucks".
Asked for: denser, better structured, running children, last activity, cache share, state; no helper line.

## References

1. **t3code** — `apps/web/src/components/sidebar/SidebarThreadRow.tsx` (`SidebarThreadTooltip`), read from source.
   1. Anatomy: the title as the head, then one line per fact, each led by a 12 px glyph (project favicon, machine,
      branch, worktree, provider mark + model, terminal processes, last error), `gap-2`, values truncated or
      middle-truncated. No label column. Pull requests sit in a footer under a hairline.
   2. States: an error line takes the error tone; a line with nothing to say is left out.
2. **dshfiles** — `plugins/@dshfiles/workspace-nav/src/native/rows/Rows.tsx` and `Rows.module.css`, plus the
   `sidebar.session.row.hover` seat (`schedule/SessionScheduleHover.tsx`), read from source.
   1. Anatomy: title 14/20, secondary lines 12/16 in the card's secondary label colour, 8 px between groups. The
      session card carries title, relative time and a trailing status line; plugins add sections in between
      (scheduled tasks, at most two, then "N more").
   2. No hint or shortcut text in the card; shortcuts live in tooltips of the buttons.
3. **Linear** issue hover preview _(recall)_: identifier + title head, then status, assignee, priority, labels as
   glyph-led chips; the status reads first; nothing explains how to use the card.

## Element → best → notrecode before → verdict

| Element | Best | Before | Verdict |
| --- | --- | --- | --- |
| Fact rows | t3code: glyph + value, no labels | 72 px label column | Copy: 16 px glyph column |
| First fact | Linear/dshfiles: state first | Model first, turn third | Copy: state and last activity lead |
| Model | t3code: maker mark + model | Model and Account on two lines | Copy: mark + model · account, one line |
| Usage | t3code: one footer under a hairline | Steps, Tokens, Cost on three lines | Adapt: one footer line, turns · steps · cost · tokens · cached share, last |
| State tone | Linear: status glyph in the status colour | grey glyph | Copy: running accent, waiting warning, failed danger, done success |
| Children | dshfiles: plugin section in the middle | absent | Adapt: subagents · jobs running line, left out at zero |
| Where | t3code: project + machine lines | Project, Machine apart | Adapt: one line, project · machine |
| Hint | none of them | "F2 to rename" | Skip: dropped (F2 stays the row's own tip) |

## What none of them do that notrecode needs

The usage is read lazily once the card opens, so its line says "Reading usage…" until it answers, and a paired row
says its usage lives on that machine.
