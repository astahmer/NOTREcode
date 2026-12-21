import { Option, Schema } from 'effect'
import { FieldPath, fieldOf } from './ui.ts'

/**
 * Rows a plugin offers on the new-thread draft, above the composer, as data (golden rule 16): the starters plugin's
 * three tasks for the project, any other plugin's prompts. A pick writes the row's `insert` text into the empty draft and
 * never sends; the TUI presses rows with ctrl+1..3 and a click, the web with a click. Each client reads `query` itself
 * (no thread is open yet), so a plugin that is off, or an answer without rows, leaves the draft with no suggestions.
 */

const JsonObject = Schema.Record(Schema.String, Schema.Json)

export const DraftSuggestion = Schema.TaggedStruct('DraftSuggestion', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  /** The block's heading above its rows ("starter tasks"). */
  title: Schema.NonEmptyString,
  query: Schema.Struct({ operation: Schema.NonEmptyString, input: Schema.optionalKey(JsonObject) }),
  /** Where the rows sit in the answer (default: the answer itself). */
  list: Schema.optionalKey(FieldPath),
  /** Each row's fields: its stable id, the words it shows, and the text a pick writes into the draft. */
  row: Schema.Struct({ id: FieldPath, label: FieldPath, insert: FieldPath }),
})
export type DraftSuggestion = typeof DraftSuggestion.Type

/** One row as a client draws it: `source` is the declaring `plugin.id`, `title` its block's heading. */
export interface DraftSuggestionRow {
  readonly source: string
  readonly title: string
  readonly id: string
  readonly label: string
  readonly insert: string
}

const at = (value: Schema.Json | undefined, path: string): Schema.Json | undefined => path.split('.').reduce<Schema.Json | undefined>(fieldOf, value)

const textAt = (value: Schema.Json, path: string): string => {
  const found = at(value, path)
  return typeof found === 'string' ? found : typeof found === 'number' ? String(found) : ''
}

const decode = Schema.decodeUnknownOption(DraftSuggestion)

/** The draft suggestions among `ui.contributions`' entries, decoded; every other entry is left out. */
const of = (entries: ReadonlyArray<unknown>): ReadonlyArray<DraftSuggestion> => entries.flatMap(entry => Option.toArray(decode(entry)))

/** The rows one suggestion's answer holds, in order; a row missing its id, label or text is left out. */
const rows = (options: { readonly suggestion: DraftSuggestion; readonly answer: Schema.Json }): ReadonlyArray<DraftSuggestionRow> => {
  const { suggestion } = options
  const listed = suggestion.list === undefined ? options.answer : at(options.answer, suggestion.list)
  if (!Array.isArray(listed)) return []
  return listed.flatMap(row => {
    const id = textAt(row, suggestion.row.id)
    const label = textAt(row, suggestion.row.label)
    const insert = textAt(row, suggestion.row.insert)
    return id === '' || label === '' || insert === '' ? [] : [{ source: `${suggestion.plugin}.${suggestion.id}`, title: suggestion.title, id, label, insert }]
  })
}

/** How a client reads a `DraftSuggestion`: decode the declarations, then turn each query's answer into rows. */
export class DraftSuggestions {
  static readonly of = of
  static readonly rows = rows
}
