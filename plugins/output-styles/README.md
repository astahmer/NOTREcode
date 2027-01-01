# @notrecode/output-styles

Output styles, the way Claude Code users know them: a named block of system-prompt text that changes how the agent writes. Choose one with the `style` setting; its body joins the agent’s system prompt on every turn. Off by default: the NOTREclaude pack turns it on.

## Provides

1. Operations (contracts in `@notrecode/output-styles/contracts`, re-exported from `.`):
   1. `outputStyles.list` (query): `{ project?, query? }` → `{ styles, diagnostics }`. Each style is `{ name, description, origin, path }`, where `origin` is `builtin`, `user` or `project` and `path` is the Markdown file (null for a built-in). `diagnostics` notes a project whose styles were skipped because it is not trusted, a broken or empty style file, and a configured style that was not found.
   2. `outputStyles.get` (query): `{ name, project? }` → `{ name, description, origin, path, content }`, where `content` is the Markdown body without its front matter. `OutputStyleNotFound { name, message, hint }` when no style has that name.
2. Plugin: `outputStylesPlugin(options?)`, implementing both operations, the `instructions.resolve` contribution that carries the picked style, and the tool exposures.
3. Setting `output-styles.style` (`plugins.builtin.output-styles.config.style`): the style name to apply. Empty, `none` or `default` applies no style (the default). `notre output-styles list` shows the names; `notre config set output-styles.style concise` picks one.
4. Built-in styles, written for NOTREcode (nothing is copied from Claude Code, whose text is all rights reserved): `concise`, `explanatory`, `learning`, `proactive`. A style of the same name in `~/.claude/output-styles` or the project’s `.claude/output-styles` replaces the built-in one.

## Where styles come from

| Origin    | Location                               | Loaded                                     |
| --------- | -------------------------------------- | ------------------------------------------ |
| `builtin` | shipped with this plugin               | always                                     |
| `user`    | `<claude home>/output-styles/*.md`     | always; `~/.claude` or `CLAUDE_CONFIG_DIR` |
| `project` | `<project>/.claude/output-styles/*.md` | only when the runtime trusts the project   |

A later origin wins a name: project over user over built-in. Inside one folder the first file (sorted by name) wins a duplicate name and the other is noted in `diagnostics`. Each `.md` file holds front matter with `name` and `description`; the body is the style’s text. Without front matter the file name becomes the name and the first body line the description. A file over 64 KiB or with an empty body is skipped with a note.

Project trust comes from the runtime’s own `trust.status`, the same floor a project’s `.notrecode/` and external instruction imports use: untrusted, changed since the grant, an unreadable store, or a kernel with no trust model at all reads no project styles. The note names `notre trust` in the project. The person’s own `~/.claude/output-styles` needs no trust.

## How the style reaches the agent

The picked style is added as one `Contributed` document (`notrecode:output-style:<name>`) through `contributeEach` on `instructions.resolve`’s `finalize` phase, the seam the instructions plugin already fills for its environment block. The agent loop reads `instructions.resolve` into the system prompt, so the style sits with the project’s instructions, keeps its bytes across turns for the provider cache, and the plugin needs no operation or code in `agent-loop`. With no style picked (or an unknown name) the contribution is not registered at all, so the prompt is byte for byte what it was.

## Usage

```sh
notre plugins enable instructions   # the style joins the prompt through instructions.resolve
notre plugins enable output-styles
notre config set plugins.builtin.output-styles.config.style concise
notre output-styles list
notre output-styles get concise
```

`~/.claude/output-styles/review.md`:

```md
---
name: review
description: Review with a checklist.
---

Walk the checklist and name each file.
```

## Tests

`pnpm exec vitest run plugins/output-styles/test` — a scratch home and project prove the precedence, the trust gate, the `instructions.resolve` document, the `none`/`default`/unknown-style handling, the fallback front matter and the tool exposures. The plugin’s `features.json` lists each test by name.

## Open

1. Built-in style text is our own, not Claude Code’s; a user who wants Claude Code’s exact wording can add it as a user style file.
2. A style is a plain block of text; there is no `keep-coding-instructions` toggle or per-style tool list yet.
3. No `/output-style` slash command in the REPL or TUI yet: pick it with `notre config set plugins.builtin.output-styles.config.style <name>` or the Settings page.
