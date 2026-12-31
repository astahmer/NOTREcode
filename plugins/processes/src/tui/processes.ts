import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

const Process = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  status: Schema.Literals(['running', 'exited', 'failed', 'stopped', 'orphaned', 'lost', 'unknown']),
  pid: Schema.NullOr(Schema.Int),
  restarts: Schema.Int,
  note: Schema.NullOr(Schema.String),
})

const Logs = Schema.Struct({
  process: Process,
  text: Schema.String,
  cursor: Schema.Int,
  truncated: Schema.Boolean,
})

const RowKey = Schema.Struct({ name: Schema.String, command: Schema.String, cwd: Schema.String })

/** How a status reads at a glance: a filled dot runs, a hollow one ended, a cross failed. */
const glyphs = { running: '●', failed: '✗', stopped: '■', orphaned: '◌', exited: '○', lost: '?', unknown: '?' } satisfies Record<
  Schema.Schema.Type<typeof Process>['status'],
  string
>

/** A process that printed nothing says which empty the log is: it has not written yet, or it ended without a line. */
const silent = {
  running: 'No output yet.',
  exited: 'Exited without output.',
  failed: 'Failed without output.',
  stopped: 'Stopped without output.',
  orphaned: 'Leftover without output.',
  lost: 'Lost without output.',
  unknown: 'Its machine does not answer.',
} satisfies Record<Schema.Schema.Type<typeof Process>['status'], string>

/** One read of a log, then another every second while it stays open: the last 200 lines and how to keep following them. */
const logsText = (output: Schema.Json): string => {
  const logs = ScreenSpecs.decode(Logs, output)
  const pid = logs.process.pid === null ? '' : ` · pid ${logs.process.pid}`
  return [
    `${logs.process.name} · ${logs.process.status}${pid} · ${logs.truncated ? 'the last lines of the log' : 'the log'}${logs.process.note === null ? '' : ` · ${logs.process.note}`}`,
    '',
    ...(logs.text === '' ? [silent[logs.process.status]] : logs.text.split('\n')),
  ].join('\n')
}

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Schema.Array(Process), output).map(entry => {
    const pid = entry.pid === null ? '' : ` · pid ${entry.pid}`
    return {
      key: entry.name,
      label: `${glyphs[entry.status]} ${entry.name}`,
      detail: `${entry.status}${pid}${entry.restarts === 0 ? '' : ` · restarted ${entry.restarts}×`} · ${entry.command}`,
      section: entry.status,
      data: { name: entry.name, command: entry.command, cwd: entry.cwd },
    }
  })

const rowOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** The long-running commands this installation started: start, stop or restart one, and read its log as it grows. */
const processesScreen: ScreenSpec = {
  id: 'processes',
  title: 'Processes',
  slash: 'processes',
  load: { operation: 'processes.list', input: () => ({}) },
  rows,
  actions: [
    {
      key: 's',
      label: 'Start',
      operation: 'processes.start',
      // A stopped process keeps the command and directory it ran with, so starting it again asks for nothing.
      input: row => {
        const entry = rowOf(row)
        return { name: entry.name, command: entry.command, cwd: entry.cwd }
      },
      confirm: false,
      after: 'reload',
    },
    {
      key: 'x',
      label: 'Stop',
      operation: 'processes.stop',
      input: row => ({ name: rowOf(row).name }),
      confirm: true,
      after: 'reload',
    },
    {
      key: 'R',
      label: 'Restart',
      operation: 'processes.restart',
      input: row => ({ name: rowOf(row).name }),
      confirm: true,
      after: 'reload',
    },
    {
      key: 'l',
      label: 'Logs',
      operation: 'processes.logs',
      input: row => ({ name: rowOf(row).name, tail: 200 }),
      confirm: false,
      after: 'result',
      format: logsText,
      // `processes.follow` is a stream and is not exposed, so the view re-reads the log instead.
      pollMs: 1000,
    },
  ],
}

export default processesScreen
