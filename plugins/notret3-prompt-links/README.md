# @notrecode/notret3-prompt-links

Prompt links: a URL such as `/?prompt=…&repo=…&provider=…&model=…` opens a **new-thread draft** with that prompt, project
and model filled in and **never sends it**. The draft waits in the composer for the person to read and press Send; the
plugin also builds links from draft fields, so a CLI, agent or script can share one.

Off by default: the NOTREt3 pack turns it on (`plugins.builtin.notret3-prompt-links.enabled: true`).

## What it provides

| Operation          | Kind  | Notes                                                                                                                                  |
| ------------------ | ----- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `promptLinks.open` | query | URL parameters `prompt`, `repo`, `provider`, `model`, `pr` → draft fields (`prompt`, `project`, `model`, `notes`, `hiddenCharacters`). |
| `promptLinks.make` | query | Draft fields → a link (`?prompt=…&repo=…&provider=…&model=…`), on the public origin, a given origin or root-relative.                  |

Both are read-only and exposed on every channel: `notre prompt-links open`, `notre prompt-links make`, MCP/agent tools
and palette actions. The prompt is capped at `notret3-prompt-links.maxPromptLength` (default 8,000 characters).
Invisible formatting characters (zero-width and hidden tag characters) are removed from the prompt, with a note counting
them.

## How a link opens

1. On the page, the `shell.notices` island reads the link’s parameters once, removes them from the address bar and calls
   `promptLinks.open`. A malformed link shows its error and hint in a notice and opens nothing.
2. A resolved draft is offered to the new-thread composer and a new-thread page opens there (in the project’s folder when
   `repo` matched one). The `thread.composer.start` island fills the message box through `page.composer.type` and applies
   the model through the composer’s picker report (`picker.applied`) — no message is sent, no run is started and no
   branch, worktree or permission mode changes.
3. The notice stays above the page until dismissed: it says to read the draft before sending and lists every note.
   Unknown projects, unknown or unconfigured models, removed invisible characters and pull request links each keep the
   draft open with the next step in words.

### Parameters

| Parameter  | Meaning                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `prompt`   | Draft text, up to `maxPromptLength` characters (default 8,000). Required unless `pr` is set.                  |
| `repo`     | `owner/name` (GitHub) or a repository URL; matched against the known projects’ git remotes.                   |
| `provider` | Provider id (`anthropic`, `scripted`, or a CLI runtime such as `codex`). Applied when configured.             |
| `model`    | Model id or name for that provider. Applied when configured; otherwise the default model is used with a note. |
| `pr`       | `owner/name/123` or a pull request URL. Accepted and noted; a draft does not check out a branch or worktree.  |

## Settings

| Key                                    | Default | Meaning                                                                 |
| -------------------------------------- | ------- | ----------------------------------------------------------------------- |
| `notret3-prompt-links.enabled`         | `false` | Load the plugin. The NOTREt3 pack turns it on.                          |
| `notret3-prompt-links.maxPromptLength` | `8000`  | Longest prompt a link carries; longer ones fail with a hint to shorten. |

## Tests

`pnpm exec vitest run plugins/notret3-prompt-links`

`node --run test:system -- plugins/notret3-prompt-links/test/prompt-links.system.test.ts` (served app, desktop and
phone; `NOTRECODE_SCREENSHOTS=1` refreshes the pictures in `artifacts/`).
