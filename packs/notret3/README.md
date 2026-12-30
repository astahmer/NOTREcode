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

It disables no plugin yet; the NOTREcode-only plugins the pack turns off come
from the gap audit.

## Preview, install and leave

From a NOTREcode checkout, run:

    notre packs preview packs/notret3
    notre packs install packs/notret3
    notre packs remove notret3

`notre packs install` shows the plan and asks before changing anything; pass
`--yes` to skip the question in a script. `notre packs remove` undoes every
item the pack changed and puts the previous settings back; pass `--yes` to
skip the question.
