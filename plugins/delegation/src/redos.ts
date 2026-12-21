/** One delegation as the redo match reads it: who delegated it, under what title, when, and where it runs. */
interface Delegated {
  readonly parent_thread: string
  readonly title: string
  readonly created_at: number
  readonly run_id: string
  readonly child_thread: string
}

/**
 * A coordinator whose subagent failed or never started delegates the same task again under the same title, often with
 * its wording touched up: each delegation's redo is the newest later delegation of its coordinator thread under that
 * title, in any of its turns. Keyed by run id; a delegation nobody redid is absent.
 */
const of = (rows: ReadonlyArray<Delegated>): ReadonlyMap<string, { readonly id: string; readonly threadId: string }> => {
  const newest = new Map<string, Delegated>()
  for (const row of rows) {
    const key = `${row.parent_thread}\u0000${row.title}`
    const seen = newest.get(key)
    if (seen === undefined || row.created_at > seen.created_at) newest.set(key, row)
  }
  return new Map(
    rows.flatMap(row => {
      const redo = newest.get(`${row.parent_thread}\u0000${row.title}`)
      return redo === undefined || redo.created_at <= row.created_at ? [] : [[row.run_id, { id: redo.run_id, threadId: redo.child_thread }] as const]
    }),
  )
}

export class Redos {
  static readonly of = of
}
