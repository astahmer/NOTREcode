# @notrecode/prompt-stash

Saved prompt snippets over SQLite, migrated from [`@dshfiles/prompt-stash`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/prompt-stash) (MIT, plugin `0.1.0`): the shared prompt library that plugin kept on the Host, now behind three kernel operations. A fourth reads the person's own past prompts back from the threads.

## What it provides

| Entry                               | Exports                                                                                                                                                                       |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/prompt-stash`           | `promptStashPlugin(options?)` (setup needs `SqlClient`), `PromptStashOptions`, operation contracts and Schemas                                                                |
| `@notrecode/prompt-stash/contracts` | The same contracts (`SavedPrompt`, `PromptLibrary`, `PromptMutation`, limits, `PromptInputInvalid`, `PromptStorageFailure`), for callers that never import the implementation |

| Operation         | Kind     | Notes                                                                                                                                                                                                       |
| ----------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompts.list`    | query    | Newest edit first, with the library `revision`. `search` keeps prompts whose id, title and body hold every character of the query in order (case-insensitive); `limit` 1–50                                 |
| `prompts.save`    | mutation | Creates (`expectedRevision: null`) or updates at `expectedRevision`. A stale revision returns `conflict`, a bound returns `limit`; both change nothing and return the library                               |
| `prompts.remove`  | mutation | Deletes only at the revision the caller saw; anything else returns `conflict`                                                                                                                               |
| `prompts.history` | query    | What the person wrote before, across threads, newest first, each text once per page. `search` keeps the prompts holding every word; `limit` 1–100, `cursor` for the next page. The page's own, never a tool |

The DSH plugin exposed these as Host API methods (`state`, `save`, `remove`) for its React client. Here they are operations, so the CLI, the web UI and agents call the same behavior; an agent gets them as tools when its `tools` allowlist names them (`prompts_list`, `prompts_save`, `prompts_remove` through `toolNameOf`).

`prompts.save`/`prompts.remove` return the whole library, as the Host methods did, so a caller does not need a second read; the list is bounded by the library bounds.

## Prompt history

"Prompt history…" in the composer's ⋯ menu, beside "Saved prompts…", and `/prompt-history` open a searchable list above the message box. Choosing a prompt puts it after what the box already holds; nothing is sent.

`prompts.history` keeps nothing: it walks `threads.list` and `messages.list` as the caller, so every guard of those reads applies to it.

- **Who.** A person, for themselves. An agent is refused, also one working for that person.
- **What.** Messages that person wrote on this installation. Left out: another person's, an agent's, one sent on somebody's behalf, one a trigger or a task report sent, one without words, one over 100 000 characters.
- **Where.** Every thread `threads.list` names to the person, archived ones included. A thread they lost access to is skipped, whatever the cursor says. Side chats and temporary threads are not listed there, so they are not read, nor are threads of paired servers.
- **Bounds.** One call reads at most 20 threads, so a page can hold few prompts and still have a `next`.
- **Known limits.** A thread that gets a message between two pages moves above the cursor: if it was not listed yet, its prompts are missing until the history is opened again. Approving a plan sends the plan as the person's own message, so it is listed as one of their prompts (the ↑ recall of the composer does the same).

## Use

```ts
import { makeKernel } from '@notrecode/kernel/kernel'
import { promptsSave, promptsList } from '@notrecode/prompt-stash/contracts'
import { promptStashPlugin } from '@notrecode/prompt-stash'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect } from 'effect'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([promptStashPlugin()])
  const saved = yield* kernel.invoke(promptsSave, { text: 'Review the diff before merging.', expectedRevision: null })
  const prompt = saved.prompts[0]
  yield* kernel.invoke(promptsSave, { id: prompt.id, text: 'Review the diff and its tests.', expectedRevision: prompt.revision })
  return yield* kernel.invoke(promptsList, { search: 'diff' })
})

program.pipe(Effect.provide(SqlitePlatform.node({ filename: 'notrecode.sqlite' })), Effect.scoped)
```

## Design

1. **Operations, not API methods.** `state`/`save`/`remove` became `prompts.list`/`prompts.save`/`prompts.remove`. `prompts.list` reads the same search semantics the composer used, so a CLI or agent filters prompts the way the UI did; `prompts.watch` is not added because the library is small and mutations return the new snapshot in the same response.
2. **Storage.** `setup` takes `SqlClient` and runs `migrate({ plugin: 'prompt-stash' })` from `@notrecode/storage`, so the plugin runs on Node, Bun and Durable Objects. Tables: `prompt_stash_prompts` (one row per prompt) and `prompt_stash_library` (the persisted library revision).
3. **Revisions.** Each prompt carries a revision minted on every applied write; a caller that read one writes only at that revision, exactly like the DSH plugin's `writeIfCurrent`/`removeIfCurrent`. The library revision is monotone: it starts at the newest of the stored revision, the newest stored edit and the current clock, and every applied write increments it. **Delta from upstream:** the revision is persisted; the DSH plugin derived it from stored edits and the process start time, so a restart could serve a revision a reader had already seen.
4. **Bounds.** At most 50 prompts, 20 000 characters per body, 100 per title, 450 000 title + body characters in total. The first two are contract checks (`InvalidInput` over the wire, `PromptInputInvalid` for a direct call); the library bounds return `limit` instead of dropping a stored prompt. The count and total can be narrowed by installation config; the per-field limits stay in the contract.
5. **Titles.** A title is trimmed at the boundary. Omitted on a create, it becomes the first line of the body, cut to 100 characters with `…`; omitted on an update, the stored title is kept. The body is stored raw: markup and whitespace are never interpreted.
6. **Errors say what to do.** `PromptInputInvalid` names the title/body limits; `PromptStorageFailure` says to check that the database file is writable and unlocked, and that nothing was changed.
7. **Calls are serialized.** Writes hold one permit, a refused write leaves the table and the in-memory snapshot untouched, and the row and its library revision are written in one SQL transaction.

## Not migrated

1. **The prompt history's index** (`prompt_history_search` over `@dshfiles/session-search`): `prompts.history` reads the message store instead, so there is no copy to keep in step.
2. **Client halves** (composer actions, the saved-prompt dialog, the local-library fallback and its migration machine, draft attachment retention): the NOTREcode web UI is an Effect UI plugin whose views are components. The operations are the whole data path a future component needs.
3. **Settings** (`promptHistory`, `historyRetention`, `historyMaxChars`) configured that index's reads. Only the library bounds are configuration (`PromptStashOptions`).

## Tests

`pnpm exec vitest run plugins/prompt-stash`
