import { Effect, Option, Schema } from 'effect'

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const name = Schema.String.check(Schema.isPattern(/^[\w.$-]{0,80}$/u))
const report = Schema.Struct({
  at: count,
  samples: Schema.Array(
    Schema.Struct({
      build: name,
      command: name,
      view: name,
      panels: count,
      actions: count,
      frame: Schema.NullOr(Schema.Struct({ ms: count, script: name, fn: name })),
    }),
  ).check(Schema.isMaxLength(6)),
})
const decode = Schema.decodeUnknownOption(report)

/** Read only the fields the worker saves. The local notice does not depend on server delivery. */
export const stallDetails = (value: Schema.Json | undefined) => {
  const decoded = decode(value)
  if (Option.isNone(decoded)) return null
  const { at, samples } = decoded.value
  const last = samples.at(-1)
  if (!last || !Number.isFinite(new Date(at).getTime())) return null
  const longest = samples.map(sample => sample.frame).sort((a, b) => (b?.ms ?? 0) - (a?.ms ?? 0))[0]
  const actions = [...new Set(samples.map(sample => sample.command).filter(Boolean))]
  const lines = [
    new Date(at).toLocaleString() + ' · Build ' + (last.build || 'unknown'),
    'View ' + (last.view || 'unknown') + ' · Panels ' + String(last.panels) + ' · Actions ' + String(last.actions),
    actions.length ? 'Recent commands: ' + actions.join(', ') : 'No recent command recorded.',
    longest
      ? 'Longest recorded frame: ' + String(longest.ms) + ' ms' + (longest.script ? ' · ' + longest.script : '') + (longest.fn ? ' · ' + longest.fn : '')
      : 'No long frame recorded.',
  ]
  return { at, text: lines.join('\n') }
}

/** One read/write transaction lets only one of several tabs claim a report, without deleting it. */
export const takeStallNotice = Effect.callback<string | null>(resume => {
  const finish = (text: string | null) => resume(Effect.succeed(text))
  try {
    const open = indexedDB.open('notrecode.page-errors', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('stalls')
    open.onerror = () => finish(null)
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('stalls', 'readwrite')
        const store = tx.objectStore('stalls')
        const latest = store.get('latest')
        const seen = store.get('seenAt')
        let text: string | null = null
        seen.onsuccess = () => {
          const details = stallDetails(latest.result)
          if (details && details.at !== seen.result) {
            store.put(details.at, 'seenAt')
            text = details.text
          }
        }
        tx.oncomplete = () => finish(text)
        tx.onabort = () => finish(null)
      } catch {
        finish(null)
      } finally {
        db.close()
      }
    }
  } catch {
    finish(null)
  }
})
