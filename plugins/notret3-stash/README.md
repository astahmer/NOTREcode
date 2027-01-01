# @notrecode/notret3-stash

Prompt stash: `Mod+S` (the t3code keymap's `composer.stash` binding) stashes the focused composer's draft text and
attachments as the newest saved draft and clears the message box; in an empty message box the same command puts the
newest stashed draft back. Up and Down in an empty message box walk the thread's sent prompts (the composer's existing
prompt recall). Nothing is ever sent and no run starts.

Off by default: the NOTREt3 pack turns it on (`plugins.builtin.notret3-stash.enabled: true`). With the plugin off there
is no stash command, no composer item and no stored drafts. It is not the `prompt-stash` plugin, which is a snippet
library (`prompts.*`); the two do not overlap.

Why its own plugin, rather than an operation on `drafts`: `drafts` owns shared CRDT drafts and the kept draft and is
turned off by the NOTREt3 pack (t3code has no shared co-editing composer), while the stash is a per-person stack that
must work with the pack's configuration alone. It follows the same privacy rules as the kept draft: only its person
may push or take it, an agent is refused, and its text never appears in errors, logs or spans.

## What it provides

| Entry                            | Exports                                                                                                    |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `@notrecode/notret3-stash`       | `makeStashPlugin`                                                                                          |
| `@notrecode/notret3-stash/contracts` | `composerStash.push`, `composerStash.take`, `StashEntry`, `StashAttachment`, errors, `operations`     |
| `@notrecode/notret3-stash/settings`  | `StashOptions`, `stashDefaults`                                                                        |
| `@notrecode/notret3-stash/ui-metadata` | the `thread.composer.lead` item and the `page.notret3stash.stash` typed web command                 |
| `@notrecode/notret3-stash/ui/stash`  | the hidden composer island                                                                             |

| Operation             | Kind     | Notes                                                                                                                                                            |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `composerStash.push`  | mutation | Stores `text` and `attachments` (data URLs) as the newest stashed draft for the calling person. `attachments` and `text` must not both be empty. Returns `entry` and `count`. |
| `composerStash.take`  | mutation | Removes and returns the newest stashed draft (`entry: null` when none). Returns the remaining `count`.                                                              |

Both are confidential and `personOnly`: only the person calls them, never an agent; they are exposed to the page
(`ui`, `guest`) and as generated CLI commands (`notre draft-stash push`, `notre draft-stash take`) for the person, with
the agent and MCP channels deliberately omitted.

## How it works

1. The plugin contributes a hidden island to `thread.composer.lead` (drawn on a new thread too) and a typed page command
   `page.notret3stash.stash`. The t3code keymap preset binds `mod+s` to that command; the command sends the
   `notre:notret3stash.stash` page event carrying the focused panel id.
2. The island of that panel reads the composer's facts (`composerChannels`): when the message box has text or attached
   files it calls `composerStash.push`, then emits `page.composer.restore` with an empty draft and no files, which
   replaces the composer card's draft and attachments at once. When the box is empty it calls `composerStash.take` and
   emits `page.composer.restore` with the taken draft's text and attachments, keeping each picture's `@ImageN` token.
3. Nothing is sent by the island or by the operations. `page.composer.restore` only replaces the message box state.
4. Stashed drafts live in `notret3_stash_entries` (SQLite, migrated by this plugin), keyed by the caller's participant
   id and installation, newest by id. Pushing past `maxEntries` drops the oldest. A failed store write or read is a
   `ComposerStashStorageFailure` with a next step; an over-limit draft is a `ComposerStashInvalid` saying which limit
   and setting to change. Neither error quotes the draft text or attachment bytes.

## Settings

| Key                                         | Default   | Meaning                                                                       |
| ------------------------------------------- | --------- | ----------------------------------------------------------------------------- |
| `notret3-stash.enabled`                     | `false`   | Load the plugin. The NOTREt3 pack turns it on.                                |
| `notret3-stash.maxEntries`                  | `20`      | Stashed drafts one person keeps; stashing past it drops the oldest.           |
| `notret3-stash.maxTextCharacters`           | `200000`  | Longest draft text one stashed draft holds.                                   |
| `notret3-stash.maxAttachmentCharacters`     | `2700000` | Most attachment data-URL characters one stashed draft holds (t3code's bound). |
| `notret3-stash.maxAttachments`              | `16`      | Most files one stashed draft holds (the composer's own attachment bound).     |

## Use

```sh
# with the plugin enabled:
notre draft-stash push --text "Finish the report"
notre draft-stash take
```

In the web page with the `t3code` keymap active, `Mod+S` runs the same flow in the focused message box.

## Tests

`pnpm exec vitest run plugins/notret3-stash`

The per-person limit, entry eviction, newest-first taking, person-only refusal and quiet errors are in
`test/stash.test.ts`; the composer island's page-command event, clear/restore emissions and toasts are in
`test/ui.effect.test.ts`. The thread view's recall of sent prompts and its new `RestoredDraft` message are in
`plugins/threads/test/thread-view-part.test.ts`.
