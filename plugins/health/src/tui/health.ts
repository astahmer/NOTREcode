import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

const HealthEntry = Schema.Struct({
  key: Schema.String,
  source: Schema.String,
  problem: Schema.String,
  hint: Schema.String,
  state: Schema.Literals(['failing', 'unconfirmed', 'recovered']),
  count: Schema.Int,
})

const HealthOutput = Schema.Struct({ entries: Schema.Array(HealthEntry) })
const RowKey = Schema.Struct({ key: Schema.String })

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(HealthOutput, output).entries.map(entry => ({
    key: entry.key,
    label: `${entry.state === 'failing' ? '✗' : entry.state === 'unconfirmed' ? '?' : '✓'} ${entry.source}${entry.count > 1 ? ` · ${entry.count}×` : ''}`,
    detail: entry.hint === '' ? entry.problem : `${entry.hint} — ${entry.problem}`,
    section: entry.state === 'unconfirmed' ? 'Not seen since restart' : entry.state,
    data: { key: entry.key },
  }))

/** The background failures `health.list` keeps, with `d` to dismiss one once its cause is fixed. */
const healthScreen: ScreenSpec = {
  id: 'health',
  title: 'Health',
  slash: 'health',
  load: { operation: 'health.list', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'd',
      label: 'Dismiss',
      operation: 'health.dismiss',
      input: row => ({ key: ScreenSpecs.decode(RowKey, row.data).key }),
      confirm: true,
      after: 'reload',
    },
  ],
}

export default healthScreen
