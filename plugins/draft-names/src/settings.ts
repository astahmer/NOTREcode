import { Schema } from 'effect'

/**
 * What the names question asks: `files` (the default) asks about files by itself and offers the threads on a press of
 * Check names; `all` asks about files and threads by itself; `press` only answers a press of Check names.
 */
const DraftNamesAsk = Schema.Union([
  Schema.Literal('files').annotate({ title: 'Files by itself, threads when I press' }),
  Schema.Literal('all').annotate({ title: 'Files and threads by itself' }),
  Schema.Literal('press').annotate({ title: 'Only when I press' }),
])

/** The plugin configuration (`draft-names`), schema-only so the runtime reads it without loading the plugin. */
export const DraftNamesOptions = Schema.Struct({
  ask: Schema.optionalKey(DraftNamesAsk).annotate({
    description:
      'When the drawer above the message box asks about a name in the draft. `files` (default): files ask by themselves, threads appear as a quiet Check names button that asks on press. `all`: files and threads ask by themselves. `press`: nothing asks until Check names is pressed. The matching is done on this page without a model; Enter sends the message as written unless you confirm a name.',
    default: 'files',
  }),
})
export type DraftNamesOptions = typeof DraftNamesOptions.Type
