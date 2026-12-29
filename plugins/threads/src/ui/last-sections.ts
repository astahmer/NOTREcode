import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Effect, Option, Schema, Stream } from 'effect'

/**
 * Where the thread list last drew each thread on this device: its section, or `child` for a subagent, which its parent
 * draws. It places the rows until their facts are read, marked as last known, never as what a thread does now.
 */
export const LastSections = Schema.Record(
  Schema.String,
  Schema.Literals(['needs-you', 'pinned', 'active', 'waiting', 'failed', 'idle', 'done', 'archived', 'child']),
)
export type LastSections = typeof LastSections.Type

/** The most threads kept: several pages of the list, the ones drawn latest. */
const kept = 300

const store = deviceStore('notrecode.thread-list.last-sections', LastSections, {})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(LastSections))

export const readLastSections = (): LastSections => store.read()

/** Keeps `sections` (JSON) over what was kept before, newest last; `''` (nothing read yet) keeps what is there. */
export const rememberLastSections = (sections: string) =>
  Stream.fromEffectDrain(
    Effect.sync(() => {
      const now = Option.getOrElse(decode(sections), (): LastSections => ({}))
      const before = Object.entries(store.read()).filter(([thread]) => now[thread] === undefined)
      const entries = [...before, ...Object.entries(now)]
      if (Object.keys(now).length > 0) store.write(Object.fromEntries(entries.slice(-kept)))
    }),
  )

/**
 * How many threads were archived when this device last read the counts: a phone's foot draws its Archived line only when
 * there are some, and a line that came with the counts pushed the search and the filters up after a reload.
 */
const archivedStore = deviceStore('notrecode.thread-list.last-archived', Schema.NullOr(Schema.Int), null)

export class LastArchived {
  static readonly read = (): number | null => archivedStore.read()

  /** Keeps `archived` for the next reload; `null` (nothing read yet) keeps what is there. */
  static readonly remember = (archived: number | null) =>
    Stream.fromEffectDrain(
      Effect.sync(() => {
        if (archived !== null) archivedStore.write(archived)
      }),
    )
}
