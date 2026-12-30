# NOTREcodex

NOTREcodex is a distribution pack for NOTREcode: a configuration that makes a
NOTREcode installation work and look as close as possible to Codex. It turns
on the plugins Codex has an equivalent of and leaves their behaviour to
NOTREcode; it is configuration, never a fork.

> **Unofficial.** NOTREcodex is not affiliated with, sponsored by or endorsed
> by OpenAI. Its behaviour is modelled on openai/codex under Apache-2.0; no OpenAI or Codex logos,
> app icons or wordmarks are used. That licence covers the code, not its marks or trade dress.

## What it changes

It enables these built-in plugins:

- `cli-repl`, `cli-headless`
- `threads`, `sessions`, `agent-loop`, `agent-runtimes`, `ai-accounts`
- `models`, `policies`
- `workspace`, `checkpoints`, `reviews`, `code-viewer`
- `processes`, `delegation`, `side-chat`, `agent-plan`, `goals`
- `instructions`, `skills`, `external-hooks`, `mcp`, `memory`, `usage`

It sets `cli.defaultInterface` to `tui`, so bare `notre` opens the terminal
chat on the current folder like `codex`. It disables no plugin yet; the
NOTREcode-only plugins the pack turns off come from the gap audit. The Codex
CLI is the intended default runtime through `agent-runtimes`; no setting names
a default runtime yet, so the pack sets no model route.

## Preview, install and leave

From a NOTREcode checkout, run:

    notre packs preview packs/notrecodex
    notre packs install packs/notrecodex
    notre packs remove notrecodex

`notre packs install` shows the plan and asks before changing anything; pass
`--yes` to skip the question in a script. `notre packs remove` undoes every
item the pack changed and puts the previous settings back; pass `--yes` to
skip the question.
