import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { maxLibraryCharacters, maxPrompts, promptsHistory, promptsList, promptsRemove, promptsSave, PromptStashOptions } from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { readHistory } from './history.ts'
import { makeLibrary } from './library.ts'
import { migrations } from './store.ts'
import { promptHistoryCommand, promptHistoryPopover, promptsPanel, savedPromptsCommand } from './ui-metadata.ts'

/**
 * Saved prompts over SQLite, migrated from `@dshfiles/prompt-stash` (MIT). Setup needs the `SqlClient` the entry point
 * provides and applies this plugin's migrations; the library snapshot lives in the setup scope, so a reload rebuilds it
 * from the table.
 */
export const promptStashPlugin = (options: PromptStashOptions = {}) =>
  definePlugin({
    id: 'prompt-stash',
    version: '0.1.0',
    operations: [promptsList, promptsSave, promptsRemove, promptsHistory],
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(PromptStashOptions)(options)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'prompt-stash', migrations })
      const library = yield* makeLibrary({
        sql,
        bounds: {
          maxPrompts: settings.maxPrompts ?? maxPrompts,
          maxLibraryCharacters: settings.maxLibraryCharacters ?? maxLibraryCharacters,
        },
      })

      return [
        whenLoaded(exposeTools({ name: 'prompt-stash-catalog', defaults: true, entries: catalogRows })),
        contribute(promptsList).impl({ name: 'sqlite', strength: 'default', run: input => library.list(input) }),
        contribute(promptsSave).impl({ name: 'sqlite', strength: 'default', run: input => library.save(input) }),
        contribute(promptsRemove).impl({ name: 'sqlite', strength: 'default', run: input => library.remove(input) }),
        contribute(promptsHistory).impl({ name: 'threads', strength: 'default', run: readHistory }),
        // Everything a person wrote, at once: theirs to look through. An agent working for them reads a thread instead.
        contribute(promptsHistory).admit({
          name: 'person-only',
          guard: () =>
            Effect.map(callerIsPerson, person =>
              person ? Verdict.allow : Verdict.deny('only a person reads their own prompt history: read one thread with messages.list instead'),
            ),
        }),
        // Its panel, commands and popover: selected by id, not through `@notrecode/docklayout/contracts`, so a kernel without the layout plugin
        // keeps this entry and the plugin never depends on the layout package.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-prompts',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(
                input.slot === undefined
                  ? [...entries, promptsPanel, savedPromptsCommand, promptHistoryCommand, promptHistoryPopover]
                  : input.slot === promptHistoryPopover.slot
                    ? [...entries, promptHistoryPopover]
                    : entries,
              ),
          }),
        }),
      ]
    }),
  })
