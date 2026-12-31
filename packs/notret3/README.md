# NOTREt3

NOTREt3 is a distribution pack for NOTREcode: a configuration that makes a
NOTREcode installation work and look as close as possible to t3code. It turns
on the plugins t3code has an equivalent of and leaves their behaviour to
NOTREcode; it is configuration, never a fork.

> **Unofficial.** NOTREt3 is not affiliated with, sponsored by or endorsed by
> T3 Tools Inc. It is derived from the behaviour of t3code, whose code is
> MIT-licensed; that licence covers the code, not its marks or trade dress. The
> pack uses no T3 logos, app icons or wordmarks, and does not use the names
> "T3 Code" or "T3 Chat".

## What it changes

It enables these built-in plugins:

- `threads`, `projects`, `inbox`
- `agent-loop`, `agent-runtimes`, `workspace`, `checkpoints`
- `reviews`, `code-viewer`, `terminal`
- `delegation`, `goals`, `usage`, `mcp`, `skills`, `project-scripts`
- `notret3-themes`: the five t3code palettes as NOTREcode themes
- `notret3-prompt-links`: links that open a new thread with a drafted prompt,
  never sent on their own
- `notret3-stash`: Mod+S stashes the composer draft and its attachments and
  clears the box; in an empty box it restores the newest stashed draft

It sets `project-scripts` to read a project's `t3.json` actions next to its
NOTREcode scripts, sets `threads.snoozePresets` to t3code's Snooze options (in
an hour, in 3 hours, later today, tomorrow, next week), paints the web UI with
the Chat theme (`web.theme`), and picks the t3code layout (`web.layoutPreset`)
and key bindings (`web.keymapActive`). Removing the pack puts each of these
settings back as it was.

It turns off the NOTREcode plugins t3code has no equivalent of: the multi-user
and federation plugins (`multiplayer`, `presence`, `team`, `federation`…), the
fleet and compute plugins, the chat bridges, the planning and memory extras
(`plans`, `backlog`, `memory`, `spaces`…) and
NOTREcode's developer tools (`watchtower`, `evals`, `ui-kit`…).
`notre packs preview packs/notret3` lists every plugin it changes. Turn any of
them back on with `notre plugins enable <id>`.

## Preview, install and leave

From a NOTREcode checkout, run:

    notre packs preview packs/notret3
    notre packs install packs/notret3
    notre packs remove notret3

`notre packs install` shows the plan and asks before changing anything; pass
`--yes` to skip the question in a script. `notre packs remove` undoes every
item the pack changed and puts the previous settings back; pass `--yes` to
skip the question.
