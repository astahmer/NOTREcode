import { Array, Clock, Effect, FileSystem, Option } from 'effect'
import { type HostRed, LanderTriage } from './lander-triage.ts'
import { LedgerFormat } from './landing-ledger.ts'

/**
 * A test that fails alone on one lander and passes on the next: the gate passes the line and prints
 * `HOST_RED <red on> <passes on> <id>` (`lander-triage.ts`). The queue names it in the line's ledger row and, once per test
 * and day, in the `main_check_notify` log, so somebody fixes it for that host.
 */
const detailColumns = 300
const idColumns = 100

export class HostRedRules {
  static of(output: string): ReadonlyArray<HostRed> {
    return Array.dedupeWith(LanderTriage.saidHostReds(output), (a, b) => a.id === b.id)
  }

  /** A pushed row's detail with its host reds at the end, inside the same 300 characters: the timings before it are cut. */
  static detail(detail: string, reds: ReadonlyArray<HostRed>) {
    const first = reds[0]
    if (first === undefined) return detail
    const note = `; HOST RED ${String(reds.length)} fails alone on ${first.redOn}, passes on ${first.passesOn}: ${first.id.slice(0, idColumns)}`

    return `${detail.slice(0, detailColumns - note.length)}${note}`
  }

  /** The rows `log` does not have yet for this day. */
  static rows(input: { readonly reds: ReadonlyArray<HostRed>; readonly log: string; readonly day: string; readonly time: string }) {
    const told = input.log.split('\n')

    return input.reds
      .map(red => ({ test: `MAIN-RED (machine ${red.redOn}) ${red.id} passes on `, passesOn: red.passesOn }))
      .filter(({ test }) => !told.some(row => row.includes(test) && row.endsWith(`, ${input.day}`)))
      .map(({ test, passesOn }) => `${input.time} ${test}${passesOn}, ${input.day}\n`)
  }
}

/** Adds a gate's host reds to the notify log; without that log the ledger row alone names them. */
export const tellHostReds = Effect.fn('landing host reds')(function* (input: { readonly output: string; readonly notify: Option.Option<string> }) {
  const reds = HostRedRules.of(input.output)
  if (reds.length === 0 || Option.isNone(input.notify)) return
  const fs = yield* FileSystem.FileSystem
  const log = yield* fs.readFileString(input.notify.value).pipe(Effect.orElseSucceed(() => ''))
  const [day = '', clock = ''] = LedgerFormat.time(yield* Clock.currentTimeMillis).split(' ')
  const rows = HostRedRules.rows({ reds, log, day, time: clock.slice(0, 5) })
  if (rows.length > 0) yield* fs.writeFileString(input.notify.value, rows.join(''), { flag: 'a' })
})
