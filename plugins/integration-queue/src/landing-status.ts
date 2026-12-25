import { Array, Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { FleetVersionRules } from './fleet-versions.ts'
import { GateOutput } from './gate-output.ts'
import { LandingQueueFiles } from './landing-fleet.ts'
import { LedgerFormat, type LedgerRow } from './landing-ledger.ts'
import { OpenLinesRules, readOpenLines } from './open-lines.ts'

/**
 * The landing consumer's lock read from TypeScript, and `landq.sh status` / `unlock` (integration-queue-step2 S3b).
 * The lock is the shell's: `<state>/consumer.lock/owner` holds `<pid> <host> <start epoch> <command>`, `heartbeat` holds
 * the epoch of the last beat. An owner is alive while its pid runs (asked over ssh when it is another host), its beat is
 * younger than the stale limit and none of the batches it runs is past its budget by more than that limit.
 */

export interface ConsumerOwner {
  readonly pid: string
  readonly host: string
  readonly started: number
  readonly beat: number
}

/** How the status reaches the processes it names: injected, so a test answers without a process table or ssh. */
interface OwnerProbes {
  readonly localHost: string
  /** 0 exit of `kill -0 <pid>` on that host (this one, or over ssh). */
  readonly alive: (host: string, pid: string) => Effect.Effect<boolean>
}

interface StatusLimits {
  readonly heartbeatStaleSeconds: number
  readonly maxSelectedSeconds: number
  readonly repairSeconds: number
}

export interface StatusInput {
  readonly directory: string
  readonly landers: string
  readonly lanes: number
  readonly limits: StatusLimits
  readonly probes: OwnerProbes
}

/** The part of a gate record (`gates.jsonl`) a refused entry carries in `status --json`: its repro and kept tail. */
const GateRepro = Schema.Struct({
  lines: Schema.Array(Schema.String),
  repro: Schema.optionalKey(Schema.NullOr(Schema.Struct({ sha: Schema.String, run: Schema.String }))),
  tail: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeGateRepro = Schema.decodeUnknownOption(Schema.fromJsonString(GateRepro))

const epochOf = (time: string) => {
  const parsed = Date.parse(time.replace(' ', 'T'))
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000)
}

/** The shell's text and JSON renderings of one status read, as data. */
export class LandingStatusView {
  /** The entries `status` shows: every queued or running one, the last ten, or all with `--all`. */
  static shown(latest: ReadonlyArray<LedgerRow>, all: boolean) {
    return Array.filter(latest, (row, index) => all || row.state === 'queued' || row.state === 'running' || index >= latest.length - 10)
  }

  /** One entry line, as the shell's `printf "%5s  %-11s %-28s %s  %s"` prints it. */
  static row(row: LedgerRow, lost = 0) {
    const pushes = lost === 0 ? '' : `lost its push ${String(lost)}x; `

    return `${String(row.seq).padStart(5)}  ${row.at.padEnd(11)} ${row.branch.padEnd(28)} ${row.state}  ${pushes}${row.detail.slice(0, 110)}`
  }

  /**
   * How often each entry was green and then lost its push to another lane's: such a loss gates the line again and never
   * refuses it, so this count is what shows a line that keeps losing. Both rows a loss leaves count: the re-gate in place
   * and the requeue (`landing-lane.ts`).
   */
  static lostPushes(rows: ReadonlyArray<LedgerRow>): ReadonlyMap<number, number> {
    const lost = new Map<number, number>()
    for (const row of rows) {
      const moved = row.state === 'running' ? row.detail.startsWith('re-gating on new main') : row.detail.includes('verified commit not pushed: main-moved')
      if (moved) lost.set(row.seq, (lost.get(row.seq) ?? 0) + 1)
    }

    return lost
  }

  /** One sentence: whether anything drains the queue, and the one recovery command when nothing does. */
  static consumer(input: {
    readonly owner: Option.Option<ConsumerOwner>
    readonly alive: boolean
    readonly pending: number
    readonly now: number
    /** Seconds the oldest running batch has run, when past its budget plus the stale limit: a split batch, still the owner's work. */
    readonly busy: Option.Option<number>
  }) {
    if (Option.isSome(input.owner) && input.alive) {
      const age = Math.max(0, input.now - input.owner.value.beat)
      const where = `pid ${input.owner.value.pid} on ${input.owner.value.host}`
      if (Option.isSome(input.busy)) {
        return `busy (${where}, heartbeat ${String(age)}s old, a batch running ${String(input.busy.value)}s, ${String(input.pending)} lines pending)`
      }
      return `alive (${where}, lease ${String(age)}s old, ${String(input.pending)} lines pending)`
    }
    const stale = Option.map(input.owner, owner => ({
      idle: `; a stale lock is left by pid ${owner.pid} on ${owner.host} — bash landq.sh unlock clears it`,
      dead: ` (stale lock from pid ${owner.pid} on ${owner.host})`,
    }))
    if (input.pending === 0) return `idle (no pending lines${Option.match(stale, { onNone: () => '', onSome: s => s.idle })})`

    return `DEAD — ${String(input.pending)} lines pending${Option.match(stale, { onNone: () => '', onSome: s => s.dead })}, run: nohup bash landq.sh run >> landq/consumer.log 2>&1 &`
  }

  /** The per-lane file the consumer writes: `<lander>\t<start epoch>\t<seq:branch…>`, or `idle`. */
  static laneOf(text: string) {
    const [lander = '', start = '', seqs = ''] = (text.split('\n')[0] ?? '').split('\t')
    return { lander, start, seqs, idle: lander === '' || lander === 'idle' }
  }

  /**
   * How far a batch split: for each `BATCH_FAILED` line the gate printed, every red step with its first finding, or with
   * its count of new reds and the first of them.
   */
  static splits(output: string) {
    return output
      .split('\n')
      .filter(line => line.startsWith('BATCH_FAILED'))
      .map(line => {
        const reds = line.replace(/^BATCH_FAILED gate=/u, '').replace(/; (?:bisecting \d+ into \d+\+\d+|gating \d+ again without \d+ withdrawn)$/u, '')

        return reds
          .split(' | also red ')
          .map(red => {
            const [, step = red, found = ''] = /^(\w+):? (.*)$/u.exec(red) ?? []
            const count = /\breds new=(\d+)/u.exec(found)?.[1]
            const first = count === undefined ? found.split('; static-diff ')[0] : /; first new: ([^;]+)/u.exec(found)?.[1]
            const named = [count === undefined ? '' : `new reds ${count}`, first ?? ''].filter(text => text !== '').join(', ')

            return named === '' ? step : `${step}: ${named.slice(0, 160)}`
          })
          .join(' | ')
      })
  }

  /** Whether the running gate repairs generated files, so nobody reads it as stuck, or how long that took. */
  static repair(input: { readonly output: string; readonly now: number; readonly repairSeconds: number }) {
    return Option.match(GateOutput.repair(input.output), {
      onNone: () => '',
      onSome: ({ started, ended }) =>
        Option.match(ended, {
          onNone: () => ` — repairs generated files (${String(Math.max(0, input.now - started))}s of ${String(input.repairSeconds)}s)`,
          onSome: end => ` — generated files repaired in ${String(end - started)}s`,
        }),
    })
  }

  /** `lane <n>: idle` or `lane <n>: <lander> (<elapsed>s) <seq:branch…>`, the splits when its batch went red, and its repair. */
  static lane(input: { readonly n: number; readonly text: string; readonly now: number; readonly output: string; readonly repairSeconds: number }) {
    const lane = LandingStatusView.laneOf(input.text)
    if (lane.idle) return `lane ${String(input.n)}: idle`
    const elapsed = /^\d+$/u.test(lane.start) ? input.now - Number(lane.start) : 0
    const reds = LandingStatusView.splits(input.output)
    const split = reds.length === 0 ? '' : ` — red ${String(reds.length)}x, bisecting (${reds.join(', then ')}), gate ${String(reds.length + 1)}`

    return `lane ${String(input.n)}: ${lane.lander} (${String(elapsed)}s) ${lane.seqs}${split}${LandingStatusView.repair(input)}`
  }
}

export const makeLandingStatus = Effect.fnUntraced(function* (input: StatusInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lock = path.join(input.directory, 'consumer.lock')
  const read = (file: string) => fs.readFileString(path.join(input.directory, file)).pipe(Effect.option)
  const nowSeconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))

  const owner = Effect.gen(function* () {
    const text = yield* read('consumer.lock/owner')
    if (Option.isNone(text)) return Option.none<ConsumerOwner>()
    const [pid = '', host = '', startedText = '0'] = text.value.trim().split(/\s+/u)
    const started = Number(startedText) || 0
    const beatText = Option.getOrElse(yield* read('consumer.lock/heartbeat'), () => '').trim()
    const beat = /^\d+$/u.test(beatText) ? Number(beatText) : started

    return Option.some<ConsumerOwner>({ pid, host, started, beat })
  })

  const events = Effect.map(read('ledger.tsv'), text => LedgerFormat.rows(Option.getOrElse(text, () => '')))

  /**
   * The shell's `owner_alive`: its pid runs and its heartbeat is fresh. A batch's age never makes it dead: a batch that
   * splits runs one gate per half, and each lane kills its own gate past the budget (2026-12-21: a 1300 s split batch
   * read as DEAD, a second consumer took the lease and requeued a line that had just gone READY).
   */
  const alive = Effect.fn('landing consumer alive')(function* (candidate: Option.Option<ConsumerOwner>) {
    if (Option.isNone(candidate)) return false
    const current = candidate.value
    if (!(yield* input.probes.alive(current.host, current.pid))) return false

    return (yield* nowSeconds) - current.beat <= input.limits.heartbeatStaleSeconds
  })

  /** The oldest running batch's age when it is past the budget plus the stale limit. */
  const busy = (rows: ReadonlyArray<LedgerRow>, now: number) => {
    const ages = Array.map(
      Array.filter(rows, row => row.state === 'running'),
      row => now - epochOf(row.at),
    )
    const oldest = Math.max(0, ...ages)

    return oldest > input.limits.maxSelectedSeconds + input.limits.heartbeatStaleSeconds ? Option.some(oldest) : Option.none<number>()
  }

  /** The gate output of the lane's current batch: `.out.lane<n>.<start millis>`, written as the batch starts. */
  const laneOutput = Effect.fn('landing lane output')(function* (n: number, start: string) {
    const prefix = `.out.lane${String(n)}.${start}`
    const names = yield* fs.readDirectory(input.directory).pipe(Effect.orElseSucceed(() => []))
    const name = Array.findLast(names, found => start !== '' && found.startsWith(prefix))
    if (Option.isNone(name)) return ''

    return Option.getOrElse(yield* read(name.value), () => '')
  })

  const snapshot = Effect.fn('landing status read')(function* () {
    const ledger = yield* events
    const rows = LedgerFormat.latest(ledger)
    const lost = LandingStatusView.lostPushes(ledger)
    const current = yield* owner
    const pending = Array.filter(rows, row => row.state === 'queued').length
    const now = yield* nowSeconds
    const consumer = LandingStatusView.consumer({ owner: current, alive: yield* alive(current), pending, now, busy: busy(rows, now) })
    const lander = Option.getOrElse(yield* read('lander'), () => 'none\n').trim() || 'none'
    const skipped = Option.getOrElse(yield* read('lander.skipped'), () => '').trim()
    const lanes: Array<string> = []
    for (let n = 1; n <= input.lanes; n++) {
      const text = yield* read(`lane${String(n)}`)
      if (Option.isNone(text)) continue
      const output = yield* laneOutput(n, LandingStatusView.laneOf(text.value).start)
      lanes.push(LandingStatusView.lane({ n, text: text.value, now, output, repairSeconds: input.limits.repairSeconds }))
    }

    const versions = Option.getOrElse(yield* read(FleetVersionRules.file), () => '')
    const fleet = FleetVersionRules.line(
      versions,
      input.landers.split(' ').filter(host => host !== ''),
    )

    const found = yield* readOpenLines(input.directory)
    const open =
      Option.isNone(found) || found.value.lines.length === 0
        ? []
        : OpenLinesRules.standing(found.value.lines, OpenLinesRules.drops(LandingQueueFiles.notes(Option.getOrElse(yield* read('ledger.tsv'), () => ''))))

    return { rows, lost, consumer, pending, lander, skipped, lanes, fleet, open }
  })

  /** `landq.sh status [--all]`, line for line. */
  const text = Effect.fn('landing status text')(function* (all: boolean) {
    const s = yield* snapshot()

    return [
      `consumer: ${s.consumer}`,
      `lander: ${s.lander} (candidates: ${input.landers}${s.skipped === '' ? '' : `; skipped: ${s.skipped}`})`,
      ...Option.toArray(s.fleet),
      ...s.lanes,
      ...Array.map(LandingStatusView.shown(s.rows, all), row => LandingStatusView.row(row, s.lost.get(row.seq))),
      ...OpenLinesRules.text(s.open),
    ].join('\n')
  })

  /** `landq.sh status --json [--all]`: the same fields, as JSON; a refused entry carries its last gate record's repro and tail. */
  const json = Effect.fn('landing status json')(function* (all: boolean) {
    const s = yield* snapshot()
    const repro = new Map<string, { readonly repro: { readonly sha: string; readonly run: string } | null; readonly tail: string | null }>()
    for (const line of Option.getOrElse(yield* read('gates.jsonl'), () => '').split('\n')) {
      const record = decodeGateRepro(line)
      if (Option.isNone(record) || record.value.repro === undefined || record.value.repro === null) continue
      for (const branch of record.value.lines) repro.set(branch, { repro: record.value.repro, tail: record.value.tail ?? null })
    }

    return JSON.stringify({
      consumer: s.consumer,
      pending: s.pending,
      lander: s.lander,
      landers: input.landers,
      skipped: s.skipped,
      fleet: Option.getOrNull(s.fleet),
      entries: Array.map(LandingStatusView.shown(s.rows, all), row => {
        const kept = row.state === 'refused' ? repro.get(row.branch) : undefined
        return {
          seq: row.seq,
          time: row.at,
          branch: row.branch,
          state: row.state,
          detail: row.detail,
          // JSON.stringify leaves out an undefined field: an entry that lost no push and has no gate record keeps its five.
          lostPushes: s.lost.get(row.seq),
          repro: kept?.repro,
          tail: kept?.tail,
        }
      }),
      open: s.open,
    })
  })

  /** `landq.sh unlock`: remove a lock whose owner is gone, never a live one. */
  const unlock = Effect.fn('landing consumer unlock')(function* () {
    const current = yield* owner
    if (yield* alive(current)) {
      const raw = Option.getOrElse(yield* read('consumer.lock/owner'), () => '').trim()
      return { _tag: 'Alive', owner: raw } as const
    }
    yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)

    return { _tag: 'Unlocked' } as const
  })

  return { owner, alive, text, json, unlock }
})
