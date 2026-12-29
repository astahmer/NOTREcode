import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import type { BandWrite } from '@notrecode/web-plugin/slider'
import { Schema, Stream } from 'effect'

const low = 'runs.minRunningTurns'
const high = 'runs.maxRunningTurns'
export class PoolRange {
  static readonly setting = (write: BandWrite) => {
    if (write.low !== undefined) return { key: low, value: write.low }
    if (write.high !== undefined) return { key: high, value: write.high }
    return undefined
  }

  static readonly read = (saved: { readonly minimum?: number; readonly maximum?: number | null }, draft: readonly [number, number | null] | null) => {
    const stored = [saved.minimum ?? 0, saved.maximum ?? null] as const
    return {
      stored,
      values: draft ?? stored,
      idleLabel: saved.minimum === undefined && saved.maximum === undefined ? null : '0 running',
    }
  }

  static readonly summary = ([low, high]: readonly [number, number | null]) => {
    if (high === null) return low === 0 ? 'No limits' : 'At least ' + low
    if (low === 0) return 'At most ' + high
    return low === high ? 'Exactly ' + low : low + ' – ' + high
  }
}

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    settings: Schema.Array(Schema.Struct({ key: Schema.String, modified: Schema.Boolean, value: Schema.NullOr(Schema.Number) })),
  }),
)
export const bounds = queryAnswers({
  operation: 'config.get',
  input: { keys: [low, high], project: null },
  watch: 'config.changes',
  watchSnapshot: false,
}).pipe(
  Stream.map(answer => {
    const read = decode(answer)
    if (read._tag === 'None') return null
    const entries = read.value.settings.filter(entry => entry.modified)
    const minimum = entries.find(entry => entry.key === low)?.value
    const maximum = entries.find(entry => entry.key === high)?.value
    return { ...(minimum == null ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) }
  }),
)
