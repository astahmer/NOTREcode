import { Array, Effect, FileSystem, Option, Path, Schema } from 'effect'
import type { LedgerRow } from './landing-ledger.ts'

/**
 * `landq.sh log <seq>`: a refused row keeps only the first 300 characters of its reds, so executors guessed at the rest
 * and reran preflight. The lander's gate logs are mirrored to `<state>/gate-logs/<ts>-<branch>`; this finds the folder
 * of the entry's last gate (a member of its batch started it no earlier than the batch, no later than the verdict) and
 * prints every red step's log in full, a task record's escaped `detail` as plain text.
 */

const TaskRecord = Schema.Struct({
  task: Schema.String,
  ok: Schema.optionalKey(Schema.Boolean),
  millis: Schema.optionalKey(Schema.Number),
  detail: Schema.optionalKey(Schema.String),
})
const decodeTaskRecord = Schema.decodeUnknownOption(Schema.fromJsonString(TaskRecord))

const stampOf = (at: string) => at.replaceAll('-', '').replace(' ', '-').replaceAll(':', '')
const redsOf = (detail: string) => (/(?:^|\s)reds=([A-Za-z0-9_,-]+)/u.exec(detail)?.[1] ?? '').split(',').filter(red => red !== '')
const verdictStates = new Set(['refused', 'host-failed'])
const colourCodes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'gu')

class RedLogRules {
  /** The entry's last refusal or host failure, and the batch it ran in (the members of its last `running` row). */
  static verdict(rows: ReadonlyArray<LedgerRow>, seq: number) {
    return Option.map(
      Array.findLast(rows, row => row.seq === seq && verdictStates.has(row.state)),
      verdict => {
        const before = rows.slice(0, rows.indexOf(verdict))
        const running = Array.findLast(before, row => row.seq === seq && row.state === 'running')
        const members = Option.match(running, {
          onNone: () => [verdict.branch],
          onSome: start =>
            Array.dedupe([
              verdict.branch,
              ...rows.filter(row => row.state === 'running' && row.at === start.at && row.detail === start.detail).map(row => row.branch),
            ]),
        })
        return { verdict, members, from: Option.map(running, start => stampOf(start.at)) }
      },
    )
  }

  /**
   * The newest gate folder of a member between the batch's start and its verdict: `<ts>-<member>` of a refusal, else
   * `<ts>-<member>-host` of a gate the queue stopped at its budget. A `/` of a branch is a `-` in its folder's name.
   */
  static gateFolder(input: {
    readonly names: ReadonlyArray<string>
    readonly members: ReadonlyArray<string>
    readonly from: Option.Option<string>
    readonly to: string
  }) {
    const members = input.members.map(member => member.replaceAll('/', '-'))
    const inTime = [...input.names].sort().filter(name => {
      const stamp = name.slice(0, 15)

      return /^\d{8}-\d{6}$/u.test(stamp) && stamp <= input.to && !(Option.isSome(input.from) && stamp < input.from.value)
    })

    return Option.orElse(
      Array.findLast(inTime, name => members.includes(name.slice(16))),
      () => Array.findLast(inTime, name => members.some(member => name.slice(16) === `${member}-host`)),
    )
  }

  /** The steps a kept `steps.tsv` (`<step>\t<seconds>\t<rc|running>`) shows without a green end; a triage row is no step. */
  static notGreen(steps: string) {
    return steps.split('\n').flatMap(line => {
      const [step = '', , end = ''] = line.split('\t')

      return step === '' || end === '' || end === '0' || step.startsWith('triage-') ? [] : [step]
    })
  }

  /** A log's text with each task record line written out: `[lint red 13.6 s]` and its detail unescaped. */
  static readable(text: string) {
    return text
      .replace(colourCodes, '')
      .split('\n')
      .map(line =>
        Option.match(decodeTaskRecord(line), {
          onNone: () => line,
          onSome: record =>
            [
              `[${record.task} ${record.ok === true ? 'green' : 'red'}${record.millis === undefined ? '' : ` ${(record.millis / 1000).toFixed(1)} s`}]`,
              record.detail ?? '',
            ].join('\n'),
        }),
      )
      .join('\n')
  }
}

/** The text `landq.sh log <seq>` prints, or none when the ledger has no refusal or host failure for the entry. */
export const readRedLog = Effect.fn('landing red log read')(function* (input: {
  readonly rows: ReadonlyArray<LedgerRow>
  readonly seq: number
  readonly state: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found = RedLogRules.verdict(input.rows, input.seq)
  if (Option.isNone(found)) return Option.none<string>()
  const { verdict, members, from } = found.value
  const logs = path.join(input.state, 'gate-logs')
  const names = yield* fs.readDirectory(logs).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const folder = Option.map(RedLogRules.gateFolder({ names, members, from, to: stampOf(verdict.at) }), name => path.join(logs, name))
  const reds = redsOf(verdict.detail)
  const header = [
    `${String(verdict.seq)} ${verdict.branch} ${verdict.state} ${verdict.at}`,
    verdict.detail,
    `reds: ${reds.length === 0 ? 'none named' : reds.join(', ')}`,
  ]
  if (Option.isNone(folder)) return Option.some([...header, `gate log: none mirrored under ${logs} for this run`].join('\n'))
  const files = yield* fs.readDirectory(folder.value).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  // A gate stopped at its budget names no `reds=`: its kept list of steps says which had no green end.
  const steps =
    reds.length > 0 ? reds : RedLogRules.notGreen(yield* fs.readFileString(path.join(folder.value, 'steps.tsv')).pipe(Effect.orElseSucceed(() => '')))
  const wanted = steps.length === 0 ? ['tail-40.log'] : steps.flatMap(red => [`${red}.log`, `${red}.m3.log`])
  const sections = yield* Effect.forEach(
    wanted.filter(name => files.includes(name)),
    name =>
      Effect.map(
        fs.readFileString(path.join(folder.value, name)).pipe(Effect.orElseSucceed(() => '')),
        text => `== ${name}\n${RedLogRules.readable(text).trimEnd()}`,
      ),
  )

  return Option.some([...header, `gate log: ${folder.value}`, ...sections].join('\n'))
})
