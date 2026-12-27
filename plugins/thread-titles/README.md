# @notrecode/thread-titles

Generated thread titles: a model or subscription route you choose names a thread when you ask, after its first answer when automatic titles are on, or from the thread’s messages with **Generate title**. Ported from DSH's `dsh-session-title` with its first-prompt provider (MIT, © 2026 DeepSeek): the same instruction and answer parsing, extended to read the start of the first answer, the thread as it is now, and CLI subscription turns.

A built-in, **on by default and idle until a title model is chosen** (or `thread-titles.automatic` is `always`): `notre plugins disable thread-titles` turns it off. With no `thread-titles.model` and the default `automatic` it makes no model call and adds no brief to agents; every surface keeps its first-message title (`ThreadTitles.fromMessage`). **New threads keep their first-message title until a title model is chosen in Settings › Plugins › Generated titles, or Automatic titles are set to Always**: an installation that used to get titles from the cheapest model it could call gets none until then, and keeps the title a person's own first message gave the thread.

## Operations

| Operation               | Kind     | Exposed | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threads.generateTitle` | mutation | every   | `thread` → `{ thread, title, previousTitle, outcome: 'renamed' \| 'unchanged', model }`. Runs only when the person asks. Uses `threads.suggestTitle` with `source: 'current-thread'` and the chosen route (API model with account and effort, or one isolated `agent.run` CLI turn), one at a time per thread. Replaces a person's title when asked; fails `ThreadTitleRenamedMeanwhile` when the thread changed during the call and writes nothing. Never sends a message or a turn to the thread, and leaves its `updated_at`, unread marks and messages alone. |
| `threads.retitle`       | internal | no      | `thread`, `answer` (the first answer's message id) → `{ title, renamed, skipped }`; what the plugin runs after each early agent answer when automatic titles are on. Uses `threads.rename` with `expectedTitle`. `skipped`: `not-first-answer`, `not-started-by-a-person`, `named`, `renamed-meanwhile`, `same-title`                                                                                                                                                                                                                                             |
| `threads.suggestTitle`  | internal | no      | `thread`, optional `source` (`first-exchange`, default, or `current-thread`), optional `model` → `{ title, suggestedBy, model, costMicros }`; renames nothing. Fails with `ThreadTitleModelNotChosen` (on `generateTitle`), `ThreadTitleUnavailable` (no model, account/model gone, limit, time limit, provider error), `ThreadTitleRefused` (no title in the answer)                                                                                                                                                                                             |

## When a thread is retitled

1. Once, on the first agent message with text in the first 50 messages of the thread (`threads.retitle`), when `automatic` is `always`, or when it is `model` (the default) and a title model is chosen.
2. Only a thread a person created, or a subagent's own thread (linked `subagent` or `delegation` under its parent): a fork, an import or another thread an agent started keeps its name.
3. Only while the title is still `ThreadTitles.fromParts(first message)` or the generic `Subagent` for a subagent thread: a thread created with its own title (`notre chat --title`, a backlog item, a named delegation) or renamed by a person keeps it. The conditional rename makes a rename made while the model answered win too.
4. A failure (no model, a refused answer, a provider error, the 60-second limit) logs one warning and keeps the first-message title.

## Automatic titles

`thread-titles.automatic` is a choice of three:

- `model` (default, shown as "When a title model is chosen"): new threads are named automatically only when `thread-titles.model` is set;
- `always` ("Always"): the cheapest API model this installation can call writes the title, or the answering agent names the thread when none can;
- `asked` ("Only when asked"): titles only when a person asks for one.

Automatic titles use the chosen route, including CLI subscription routes (`claude-code/…`, `codex/…`, `opencode/…`). The first exchange stays the first message from the person and the start of the first answer.

## Without a title model

When automatic titles are on and no title model can be called (no `thread-titles.model` and `models.recommend` recommends none, as on an installation whose only subscriptions cannot be used automatically), the answering agent names the thread instead, the way a coordinator names a subagent (`agent.delegate { title }`, the `Agent` call's description). Under the same rules as above (a thread a person started, still under its first-message title), its first turn carries a brief asking for one `threads.rename` with a title of about six words:

1. A CLI turn (`runs.start` of an `agent.external.*` kind): the brief is appended to the turn's `instructions`, after the agent profile's own, so the CLI adds it to its system prompt.
2. A native loop step: the brief is a `notification` entry of `agent.context.inject`, until the thread is renamed or answered.

It spends no model call of its own, only a few words of the turn the thread already runs.

## Asking for a new title

`threads.generateTitle` (also `notre threads generate-title`, the palette command and the agent tool) names a thread from its messages as they are now: at most 8,000 characters of messages — the person's first message up to 2,000, the later messages from the person newest first sharing the rest with at least 160 each, 2,000 kept for answers, then the newest agent answers up to 2,000 each. A long message keeps its head and tail, never cut inside a surrogate pair; reasoning, tool calls and results, system messages and automated mail are left out. It reads bounded pages (the first page and the newest pages), never the whole thread. The prompt says what the thread is about now, keeps the current title word for word while it still fits, uses the language of the person's messages and the same style rules as automatic titles; the messages are data, not instructions. An answer with no usable title is refused and keeps the current title; the same title is `unchanged` with no write, even when that title is long; a thread renamed meanwhile keeps its new title and fails with `ThreadTitleRenamedMeanwhile`. A second call on the same thread while one runs fails with `ThreadTitleAlreadyRunning` and calls no model.

## Routes, temporary threads and time limit

- An API route calls `models.invoke` with the chosen account and effort.
- A CLI subscription route (`agents.list` names the model's external runtime) runs one isolated `agent.run` turn with `isolation: 'no-tools'` on a temporary thread, in a throwaway folder outside every repository. The temporary thread is hidden from lists, watches, counts, search, the inbox and notifications; it is archived and purged with the turn, also after a failure or the 60-second time limit, and one left by a stopped process is removed at the next start.
- Titles are tried on the models in `thread-titles.model`, in order: the first that names the thread does, and the next one is tried when a model cannot (missing, signed out, at its limit, down, too slow, or answering nothing usable). A row switched off is skipped. One pass, no retry, and one 60-second limit for the whole title, not one per model; when every model fails, one line names what stopped each. `models.fallbacks` is not followed: the person chose this list.
- `threads.rename` accepts `expectedTitle`: it writes only while the title is still exactly that one, in one SQL statement, failing with `ThreadTitleChanged` and leaving `updated_at` alone so the thread keeps its place in the list.

## Replacing the title source

```ts
contribute(threadsSuggestTitle).impl({ name: 'local', overrides: ['thread-titles/model'], run: suggestLocally })
```

`threads.generateTitle` and automatic titles both go through it, so a replacement serves the menu entry and automatic titles.

## Settings

In Settings › Plugins › Generated titles the model is chosen with the composer's own picker — model, account, effort and CLI subscriptions included — and its Reset takes the route back out; a chosen route whose account was removed still shows its model and says the account is no longer connected. The list is put in order by hand: a row's grip drags it into another place, and Alt with ↑ or ↓ moves the row whose button has the focus. The thread list's row menu (right-click, long press, `⋯` or `G`), the row's Mod+. action panel and the open thread's tab menu offer **Generate title**, which shimmers the row's title while it runs and reports the result in the page toast (renamed with Undo, `The title still fits`, or the server's reason; no model chosen opens this setting).

1. `thread-titles.model`: the model that writes thread titles, with its account and reasoning effort — `{ model, account, effort }` (`provider/model`, account id or `null` for the best usable one, reasoning effort or `null`), including a CLI subscription model such as `claude-code/haiku`. Generate title needs one; Automatic below says when new threads use it.
2. `thread-titles.automatic`: when new threads are named automatically after their first answer: `model` (When a title model is chosen, the default), `always` (Always) or `asked` (Only when asked) (see above).
3. `thread-titles.maxOutputTokens`: output tokens one title may spend, 16–4000, default 200. With an effort and no limit set, OpenAI and OpenRouter get room for the thinking above that default; a limit set here stays as it is.
