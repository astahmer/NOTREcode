import type { BoardRow } from '@notrecode/workstream/contracts'
import { Effect, Schema } from 'effect'
import { PublicItems, SharedWorkFailure } from './contracts.ts'

const excluded =
  /\b(?:security|secrets?|tokens?|credentials?|passwords?|keys?|accounts?|usage|machines?|sign[ -]?in|login|authentication|servers?|hosts?|owner said)\b|https?:\/\/|secret:/iu
const invalid = () =>
  new SharedWorkFailure({ message: 'This selection cannot be shared.', hint: 'Pick unique open tasks with safe Public title and Public text lines.' })

/** The board's row fields this review reads: an item's `text` and `body` are the words the work file parser gave them. */
export type PreviewRow = Pick<BoardRow, 'id' | 'kind' | 'state' | 'text'> & { readonly body?: string }

/**
 * The public text of the open tasks named by `ids`, read from the board's rows of one project. A task is open when the
 * board's state is `open`: unticked and not advanced on trunk. An ask, a duplicate id, an unknown id or an item with no
 * `Public title:` or `Public text:` line is refused, and so is a task whose text or description holds an excluded word.
 */
export const previewItems = Effect.fn('shared work preview')(function* (rows: ReadonlyArray<PreviewRow>, ids: ReadonlyArray<string>) {
  const selected = new Set(ids)
  if (selected.size !== ids.length) return yield* invalid()
  const matched = rows.filter(row => selected.has(row.id))
  if (matched.length !== ids.length || new Set(matched.map(row => row.id)).size !== matched.length || matched.some(row => row.kind !== 'item'))
    return yield* invalid()
  const byId = new Map(matched.map(row => [row.id, row]))
  const values = ids.map(id => {
    const row = byId.get(id)
    if (!row || row.state !== 'open' || !row.body || excluded.test(row.text + ' ' + row.body)) return undefined
    const lines = row.body.split('\n')
    const field = (prefix: string) => {
      const found = lines.filter(line => line.startsWith(prefix))
      return found.length === 1 ? found[0]?.slice(prefix.length).trim() : undefined
    }
    return { id, title: field('Public title:'), text: field('Public text:') }
  })
  return yield* Schema.decodeUnknownEffect(PublicItems)(values).pipe(Effect.mapError(invalid))
})
