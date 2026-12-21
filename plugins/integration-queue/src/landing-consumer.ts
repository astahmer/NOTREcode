import { Array, Clock, Duration, Effect, FileSystem, Option, Path, Ref } from 'effect'
import type { CheckoutMove } from './landing-checkout.ts'
import { LedgerFormat, type makeLandingLedger } from './landing-ledger.ts'

/**
 * The consumer (integration-queue-step2 S9b), decision for decision as `landq.sh run`: the consumer lease (one owner, a
 * heartbeat beside the landing, a dead owner's running lines requeued on take-over), then the loop. Each turn imports
 * legacy intake, expires held excuses, reaps the lanes that finished, gives the first lane the queue's FIFO batch on the
 * lander the choice picks (the refusing lander first for a batch of one), and admits a second lane only beside a first
 * lane on main's land-git.sh, on another idle lander, for a batch whose files miss the running batch's. It ends when no
 * lane runs and nothing is queued, when no lander could take the first lane's batch, or when its own checkout moved to
 * main@origin between batches (`handover`: the CLI starts a fresh consumer on the new code).
 *
 * Everything host-facing is a port, so the loop itself is the scheduling and nothing else: the CLI binds each port to
 * the module that implements it (`landing-host-steps.ts`), and no shell function stands behind them.
 */

type Ledger = Effect.Success<ReturnType<typeof makeLandingLedger>>

interface BatchLine {
  readonly seq: number
  readonly branch: string
}

type GateMode = 'selected' | 'alone'

export interface ConsumerPorts {
  /** `next_batch_filtered`: the batch text, `alone <why>` / `selected` then `<seq>:<branch>` lines; empty for none. */
  readonly next: (lander: Option.Option<string>, exclude: Option.Option<{ readonly file: string; readonly host: string }>) => Effect.Effect<string>
  /** `queued_lines`: the queued lines in order, held excuses aside, as `<seq>:<branch>`. */
  readonly queued: Effect.Effect<ReadonlyArray<string>>
  /**
   * `choose_lander`: the first lane's lander and whether it runs main's land-git.sh, never one of `exclude` (the landers
   * the other lanes still gate on); writes `lander`/`lander.skipped`.
   */
  readonly chooseFirst: (
    seq: number,
    branch: string,
    affinity: Option.Option<string>,
    exclude: ReadonlyArray<string>,
  ) => Effect.Effect<Option.Option<{ readonly lander: string; readonly driftOk: boolean }>>
  /** `choose_lane_lander`: a lander for a lane past the first, never one of `exclude` (the running lanes'), idle and on main's land-git.sh; writes `lander2`. */
  readonly chooseSecond: (seq: number, branch: string, exclude: ReadonlyArray<string>) => Effect.Effect<Option.Option<string>>
  /** `lane_land`: the batch on that lane, its verdicts and post-record steps included. */
  readonly lane: (lane: number, lander: string, mode: GateMode, lines: ReadonlyArray<BatchLine>) => Effect.Effect<void>
  /** `sync_state_to`: a failover lander starts from the mirror. */
  readonly syncTo: (lander: string) => Effect.Effect<void>
  /** `line_files`: the files a line changes, from that lander's clone; none when it cannot say. */
  readonly lineFiles: (host: string, branch: string) => Effect.Effect<Option.Option<string>>
  /** `probe_bad`: the host's last probe said it cannot land. */
  readonly probeBad: (host: string) => Effect.Effect<boolean>
  /** `owner_alive`: the lease's owner runs and its heartbeat is fresh. */
  readonly ownerAlive: (owner: string) => Effect.Effect<boolean>
  /** Before a take-over: stop the gates the old owner (`<pid> <host> …`) still runs, so two gates never share a lander. */
  readonly stopOwner: (owner: string) => Effect.Effect<void>
  readonly importLegacy: Effect.Effect<void>
  readonly expire: Effect.Effect<void>
  /** Once per turn: the periodic main-check, so a direct push refreshes the test map without waiting on a landing. */
  readonly tick: Effect.Effect<void>
  /** The lander whose gate last refused this branch for its own reds (R5b), when affinity is on. */
  readonly affinity: (branch: string) => Effect.Effect<Option.Option<string>>
  /** One line to `<fleet>/land-queue.log`. */
  readonly log: (text: string) => Effect.Effect<void>
}

interface ConsumerSettings {
  readonly directory: string
  readonly ledger: Ledger
  readonly ports: ConsumerPorts
  readonly landers: ReadonlyArray<string>
  readonly lanes: number
  readonly laneMinPending: number
  readonly laneTrySeconds: number
  readonly pollMillis: number
  readonly heartbeatSeconds: number
  /**
   * End the run when no lane runs and nothing is queued (`LANDQ_STOP_WHEN_EMPTY=1`, tests). The queue host's consumer
   * idles instead: a line enqueued while it slept was landing with no consumer running at all (R2 wake).
   */
  readonly stopWhenEmpty: boolean
  /** This consumer, as the lease names it (`<pid> <host>`). */
  readonly pid: string
  readonly hostname: string
  /**
   * The consumer's own checkout, read every `every` seconds while work waits: once it is behind main@origin no new batch
   * starts, and when both lanes are idle the checkout moves and the run ends. None in tests and when turned off.
   */
  readonly selfUpdate: Option.Option<{
    readonly every: number
    readonly behind: Effect.Effect<Option.Option<CheckoutMove>>
    /** Why the checkout stayed where it was; none once it moved. */
    readonly moveTo: (move: CheckoutMove) => Effect.Effect<Option.Option<string>>
  }>
}

interface RunningLane {
  readonly lander: string
  readonly lines: ReadonlyArray<BatchLine>
  readonly driftOk: boolean
  readonly done: Ref.Ref<boolean>
}

/** The consumer's text rules. */
class ConsumerRules {
  /** A batch text: its mode, the heavy reason the shell appends to the running event, and its lines. */
  static batch(text: string) {
    const [head = '', ...rest] = Array.filter(text.split('\n'), line => line !== '')
    const mode: GateMode = head.startsWith('alone') ? 'alone' : 'selected'
    const heavy = head.includes(' ') ? ` (heavy: ${head.slice(head.indexOf(' ') + 1)})` : ''
    const lines = Array.flatMap(rest, line => {
      const at = line.indexOf(':')
      const seq = Number(line.slice(0, at))
      return at > 0 && Number.isInteger(seq) ? [{ seq, branch: line.slice(at + 1) }] : []
    })

    return { mode, heavy, lines }
  }

  /** `<seq>:<branch>` items joined as the shell's lane files and `LANE_SEQS` carry them. */
  static items(lines: ReadonlyArray<BatchLine>) {
    return lines.map(line => `${String(line.seq)}:${line.branch}`)
  }

  /** The waiting note for a line whose changed files (one per line) meet the running lanes': the first shared file and how many more. */
  static sharedNote(shared: ReadonlySet<string>, files: string, lanes: ReadonlyArray<number>) {
    const met = Array.filter(files.split('\n'), name => name !== '' && shared.has(name))
    const more = met.length > 1 ? ` and ${String(met.length - 1)} more` : ''
    const held = lanes.length === 1 ? `lane ${String(lanes[0])}` : `lanes ${lanes.join(', ')}`

    return Array.head(met).pipe(Option.map(name => `waits for ${held}: shares ${name}${more} with ${lanes.length === 1 ? 'its batch' : 'their batches'}`))
  }
}

export const makeLandingConsumer = Effect.fnUntraced(function* (input: ConsumerSettings) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { ledger, ports } = input
  const lock = path.join(input.directory, 'consumer.lock')
  /** Set when another consumer takes the lease: this run stops at its next turn and leaves that owner's lock alone. */
  const lost = yield* Ref.make(false)
  /** Set when this run ended because its checkout moved to main@origin: a fresh consumer runs the new code. */
  const handover = yield* Ref.make(Option.none<CheckoutMove>())
  /** The queued line the handover row went to: the successor's row goes there too. */
  const handoverLine = yield* Ref.make(Option.none<BatchLine>())
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const file = (name: string) => path.join(input.directory, name)
  const write = (name: string, text: string) => fs.writeFileString(file(name), text).pipe(Effect.ignore)
  const read = (name: string) => fs.readFileString(file(name)).pipe(Effect.orElseSucceed(() => ''))

  // A held line (main red on what it touches) is still pending: the consumer stays up to wake it when main recovers.
  const pending = Effect.map(ledger.latest, rows => Array.filter(rows, row => row.state === 'queued' || row.state === 'held').length)

  /** `take_lock`: the lease, or the owner that holds it. */
  const take = Effect.fnUntraced(function* () {
    const made = yield* fs.makeDirectory(lock).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (!made) {
      const owner = (yield* read('consumer.lock/owner')).trim()
      if (yield* ports.ownerAlive(owner)) return Option.some(owner)
      // Taken over: whatever the dead owner left running did not finish, so it goes back to the queue.
      const gone = owner.split(' ').slice(0, 2).join(' ')
      yield* ports.stopOwner(owner)
      yield* Effect.forEach(
        Array.filter(yield* ledger.latest, row => row.state === 'running'),
        row => ledger.append(row.seq, row.branch, 'queued', `requeued: consumer ${gone} gone`).pipe(Effect.ignore),
        { discard: true },
      )
      // Its lane files still name the batches it ran: the picker reads them as running and skips those lines with no note
      // (2026-12-21: 2889 sat at the queue front while a new batch took the four lines behind it).
      yield* Effect.forEach(Array.range(1, Math.max(input.lanes, 1)), n => write(`lane${String(n)}`, 'idle\n'), { discard: true })
      yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)
      const again = yield* fs.makeDirectory(lock).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      if (!again) return Option.some(owner)
    }
    yield* write('consumer.lock/owner', `${input.pid} ${input.hostname} ${String(yield* seconds)} landq run\n`)
    yield* write('consumer.lock/heartbeat', `${String(yield* seconds)}\n`)

    return Option.none<string>()
  })

  /** The heartbeat beside the landing: it keeps the lease, and re-takes it when consumer.lock went missing. */
  const heartbeat = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.seconds(input.heartbeatSeconds))
      if ((yield* assertLease()) === 'foreign') return
      yield* write('consumer.lock/heartbeat', `${String(yield* seconds)}\n`)
    }
  })

  /**
   * `own` while consumer.lock/owner names this consumer, `foreign` once another one does. No owner file means the lease
   * vanished under a consumer that still runs (an exiting consumer removes the lock it thinks is its own): the lease is
   * re-taken, so `status` and the push locks see an owner again instead of reading a live consumer as dead.
   */
  const assertLease = Effect.fnUntraced(function* () {
    const pid = (yield* read('consumer.lock/owner')).trim().split(' ')[0] ?? ''
    if (pid === input.pid) return 'own' as const
    if (pid !== '') {
      yield* Ref.set(lost, true)
      return 'foreign' as const
    }
    yield* fs.makeDirectory(lock).pipe(Effect.ignore)
    yield* write('consumer.lock/owner', `${input.pid} ${input.hostname} ${String(yield* seconds)} landq run\n`)
    yield* write('consumer.lock/heartbeat', `${String(yield* seconds)}\n`)
    yield* ports.log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} consumer.lock was missing: pid ${input.pid} re-took its lease`)

    return 'own' as const
  })

  /** The lease ends with the run, but only this consumer's own lock is removed: a newer owner keeps its lease. */
  const release = Effect.gen(function* () {
    if ((yield* read('consumer.lock/owner')).trim().split(' ')[0] !== input.pid) return
    yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)
  })

  /** What a dead consumer may have left: down marks, cached line files, mirror and push locks, verify counters. */
  const cleanup = Effect.gen(function* () {
    for (const name of ['down', 'lanefiles', '.mirror.lock', 'push.mutex']) yield* fs.remove(file(name), { recursive: true }).pipe(Effect.ignore)
    const names = yield* fs.readDirectory(input.directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    yield* Effect.forEach(
      Array.filter(names, name => name.startsWith('.verify-fails.') || /^push\.lane\d+\.lock$/u.test(name)),
      name => fs.remove(file(name)).pipe(Effect.ignore),
      { discard: true },
    )
  })

  const events = (lines: ReadonlyArray<BatchLine>, state: 'queued' | 'running', detail: string) =>
    Effect.forEach(lines, line => ledger.append(line.seq, line.branch, state, detail).pipe(Effect.ignore), { discard: true })

  /**
   * Why a queued line lane 2 passed over waits: a `queued` row naming a file it shares with lane 1's batch, written once
   * per reason. Only the lines ahead of lane 2's last pick (all of them when it took none): a later line was never asked.
   */
  const noteShared = Effect.fnUntraced(function* (options: {
    readonly host: string
    readonly shared: string
    readonly taken: ReadonlyArray<BatchLine>
    readonly lanes: ReadonlyArray<number>
  }) {
    const shared = new Set(Array.filter(options.shared.split('\n'), name => name !== ''))
    const taken = new Set(Array.map(options.taken, line => line.seq))
    const queued = ConsumerRules.batch(`selected\n${(yield* ports.queued).join('\n')}`).lines
    const last = queued.findLastIndex(line => taken.has(line.seq))
    const passed = Array.filter(last === -1 ? queued : queued.slice(0, last), line => !taken.has(line.seq))
    if (Array.isReadonlyArrayEmpty(passed)) return
    const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one cached files read per passed line, in queue order
    for (const line of passed) {
      const files = yield* ports.lineFiles(options.host, line.branch)
      const note = Option.flatMap(files, text => ConsumerRules.sharedNote(shared, text, options.lanes))
      if (Option.isNone(note) || latest.find(row => row.seq === line.seq)?.detail === note.value) continue
      yield* ledger.append(line.seq, line.branch, 'queued', note.value).pipe(Effect.ignore)
    }
  })

  /** One lane's batch in the background; `done` flips when its verdicts and post-record steps are in. */
  const start = Effect.fnUntraced(function* (lane: number, lander: string, mode: GateMode, lines: ReadonlyArray<BatchLine>, driftOk: boolean) {
    const done = yield* Ref.make(false)
    yield* ports.syncTo(lander)
    yield* Effect.forkDetach(ports.lane(lane, lander, mode, lines).pipe(Effect.ensuring(Ref.set(done, true))))
    yield* write(`lane${String(lane)}`, `${lander}\t${String(yield* seconds)}\t${ConsumerRules.items(lines).join(' ')}\n`)

    return { lander, lines, driftOk, done } satisfies RunningLane
  })

  const loop = Effect.gen(function* () {
    const lanes: Array<RunningLane | undefined> = Array.makeBy(Math.max(input.lanes, 1) + 1, () => undefined)
    const extraLanes = input.lanes >= 2 ? Array.range(2, input.lanes) : []
    // The files every running lane's batch changes, as a lander answered them, for the running lines they were read for.
    let held = { key: '', files: Option.none<ReadonlyArray<string>>() }
    let stalled = false
    let lastTry = 0
    let lastLander = Option.none<string>()
    let lastSelfRead = 0
    let draining = Option.none<CheckoutMove>()
    // A main sha the checkout could not move to is not drained for again; the next main sha is.
    let skipped = ''
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the consumer's turns: each reads the ledger and lanes the previous one changed
    while (true) {
      if (yield* Ref.get(lost)) return
      if ((yield* assertLease()) === 'foreign') return
      yield* ports.importLegacy
      yield* ports.expire
      yield* ports.tick
      for (const n of [1, ...extraLanes]) {
        const running = lanes[n]
        if (running === undefined || !(yield* Ref.get(running.done))) continue
        lanes[n] = undefined
        yield* write(`lane${String(n)}`, 'idle\n')
      }
      if (Option.isSome(input.selfUpdate) && lanes[1] === undefined) {
        const self = input.selfUpdate.value
        if (Option.isNone(draining) && (yield* seconds) - lastSelfRead >= self.every && (yield* pending) > 0) {
          lastSelfRead = yield* seconds
          draining = Option.filter(yield* self.behind, move => move.to !== skipped)
          if (Option.isSome(draining)) {
            yield* ports.log(
              `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} self-update: the consumer's checkout ${draining.value.from.slice(0, 12)} is behind main@origin ${draining.value.to.slice(0, 12)}; no new batch until both lanes are idle`,
            )
          }
        }
        if (Option.isSome(draining) && Array.every(extraLanes, n => lanes[n] === undefined)) {
          const move = draining.value
          draining = Option.none()
          const failed = yield* self.moveTo(move)
          if (Option.isNone(failed)) {
            const detail = `consumer re-exec: its checkout moved ${move.from.slice(0, 12)} -> ${move.to.slice(0, 12)} (main@origin); a fresh consumer takes the lease`
            const next = ConsumerRules.batch(`selected\n${(yield* ports.queued)[0] ?? ''}`).lines[0]
            if (next !== undefined) yield* ledger.note({ seq: next.seq, branch: next.branch, detail }).pipe(Effect.ignore)
            yield* Ref.set(handoverLine, Option.fromNullishOr(next))
            yield* ports.log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} ${detail}`)
            yield* Ref.set(handover, Option.some(move))
            return
          }
          skipped = move.to
          yield* ports.log(`WARNING self-update to ${move.to.slice(0, 12)} skipped: ${failed.value}`)
        }
      }
      // First lane: the queue's FIFO batch on a drift-checked lander, none while the consumer drains for its self-update.
      if (lanes[1] === undefined && Option.isNone(draining)) {
        stalled = false
        lastTry = 0
        const batch = ConsumerRules.batch(yield* ports.next(lastLander, Option.none()))
        const head = batch.lines[0]
        if (head !== undefined) {
          const affinity = batch.lines.length === 1 ? yield* ports.affinity(head.branch) : Option.none<string>()
          if (Option.isSome(affinity)) {
            yield* ports.log(
              `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} affinity: ${head.branch} goes to ${affinity.value} first (its last refusal gated there)`,
            )
          }
          // A second lane can outlive the first: its lander is still gating, so the next first-lane batch goes elsewhere.
          const held = Array.flatMap(lanes.slice(2), running => (running === undefined ? [] : [running.lander]))
          const chosen = yield* ports.chooseFirst(head.seq, head.branch, affinity, held)
          if (Option.isSome(chosen)) {
            lastLander = Option.some(chosen.value.lander)
            yield* events(batch.lines, 'running', `batch of ${String(batch.lines.length)} on ${chosen.value.lander} (lane 1) mode=${batch.mode}${batch.heavy}`)
            lanes[1] = yield* start(1, chosen.value.lander, batch.mode, batch.lines, chosen.value.driftOk)
          } else {
            stalled = true
            lastLander = Option.none()
            yield* events(batch.lines, 'queued', `no lander can land it (${input.landers.join(' ')}: ${(yield* read('lander.skipped')).trim()})`)
          }
        }
      }
      // Lanes past the first: the first must be gating on main's land-git.sh, a lander no lane holds must have answered its last probe.
      const first = lanes[1]
      const free = Array.findFirst(extraLanes, n => lanes[n] === undefined)
      const running = Array.flatMap([1, ...extraLanes], n => {
        const lane = lanes[n]
        return lane === undefined ? [] : [{ n, lane }]
      })
      const holding = running.map(entry => entry.lane.lander)
      let other = false
      if (Option.isSome(free) && first !== undefined && first.driftOk) {
        for (const host of input.landers) if (!holding.includes(host) && !(yield* ports.probeBad(host))) other = true
      }
      if (other && Option.isSome(free) && (yield* pending) >= input.laneMinPending && (yield* seconds) - lastTry >= input.laneTrySeconds) {
        lastTry = yield* seconds
        const candidate = ConsumerRules.batch(`selected\n${(yield* ports.queued)[0] ?? ''}`).lines[0]
        const chosen = candidate === undefined ? Option.none<string>() : yield* ports.chooseSecond(candidate.seq, candidate.branch, holding)
        if (candidate !== undefined) lastLander = chosen
        if (Option.isSome(chosen)) {
          const host = chosen.value
          const lines = running.flatMap(entry => entry.lane.lines)
          const key = `${host} ${ConsumerRules.items(lines).join(' ')}`
          if (held.key !== key) {
            const answers = yield* Effect.forEach(lines, line => ports.lineFiles(host, line.branch))
            const files = Array.dedupe(Array.flatMap(Array.getSomes(answers), text => Array.filter(text.split('\n'), name => name !== ''))).sort()
            held = { key, files: Array.some(answers, Option.isNone) ? Option.none() : Option.some(files) }
          }
          const shared = Option.getOrElse(held.files, () => [])
          if (Option.isSome(held.files) && !Array.isReadonlyArrayEmpty(shared)) {
            yield* write('lanes.files', `${shared.join('\n')}\n`)
            const batch = ConsumerRules.batch(yield* ports.next(lastLander, Option.some({ file: file('lanes.files'), host })))
            yield* noteShared({ host, shared: shared.join('\n'), taken: [...lines, ...batch.lines], lanes: running.map(entry => entry.n) })
            if (!Array.isReadonlyArrayEmpty(batch.lines)) {
              const lane = free.value
              yield* events(batch.lines, 'running', `batch of ${String(batch.lines.length)} on ${host} (lane ${String(lane)}) mode=${batch.mode}${batch.heavy}`)
              lanes[lane] = yield* start(lane, host, batch.mode, batch.lines, true)
            }
          }
        }
      }
      // Done when no lane runs and nothing is left; a stalled queue (no lander) ends the consumer as it always did.
      // A lane is alive until a turn reaps it (the shell's `kill -0` answers for an unreaped child too), so its lane file
      // reads idle before the consumer ends.
      const alive = Array.some(lanes, lane => lane !== undefined)
      // A stalled queue keeps ending the consumer (no lander can land it), an empty one does not: the next enqueue may
      // arrive a second later, and a queued line with no consumer waits for nobody.
      if (!alive && stalled) return
      if (!alive && input.stopWhenEmpty && (yield* pending) === 0) return
      yield* Effect.sleep(Duration.millis(input.pollMillis))
    }
  })

  /** `run`: the lease, then the loop; the lease ends with the run. The owner when another consumer holds it. */
  const run = Effect.fn('landing consumer run')(function* () {
    const holder = yield* take()
    if (Option.isSome(holder)) return holder
    yield* Effect.gen(function* () {
      yield* Effect.forkScoped(heartbeat)
      yield* cleanup
      yield* loop
    }).pipe(Effect.scoped, Effect.ensuring(release))

    return Option.none<string>()
  })

  /**
   * After a handover started a fresh consumer: the pid that took the lease, and whether it still runs `watchSeconds`
   * after the launch, as a fleet log line and a row on the handover's line (in that line's current state). A successor
   * that dies unstarted or soon after was silent before: the queue just stopped landing.
   */
  const watchSuccessor = Effect.fn('landing consumer watch successor')(function* (watchSeconds: number) {
    const start = yield* seconds
    const ownerNow = Effect.map(read('consumer.lock/owner'), text => text.trim())
    let owner = yield* ownerNow
    while ((owner === '' || owner.split(' ')[0] === input.pid) && (yield* seconds) - start < watchSeconds) {
      yield* Effect.sleep(Duration.millis(Math.min(input.pollMillis, 1000)))
      owner = yield* ownerNow
    }
    const successor = owner === '' || owner.split(' ')[0] === input.pid ? Option.none<string>() : Option.some(owner.split(' ')[0] ?? '')
    const tookAfter = (yield* seconds) - start
    const left = watchSeconds - tookAfter
    if (left > 0) yield* Effect.sleep(Duration.seconds(left))
    const ownerAtEnd = yield* ownerNow
    const pidAtEnd = ownerAtEnd.split(' ')[0] ?? ''
    // A successor that re-execs again (main moved twice in a row) hands the lease on: a live later holder is a success.
    const holderAtEnd = Option.isSome(successor) && pidAtEnd !== '' && pidAtEnd !== input.pid ? Option.some(pidAtEnd) : Option.none<string>()
    const alive = Option.isSome(holderAtEnd) && (yield* ports.ownerAlive(ownerAtEnd))
    const at = `+${String(watchSeconds)} s`
    const where = Option.match(holderAtEnd, {
      onNone: () => '',
      onSome: holder => (Option.contains(successor, holder) ? '' : `handed it on to pid ${holder}, `),
    })
    const detail = Option.match(successor, {
      onNone: () => `WARNING consumer handover: no successor took the lease within ${at}; start one with bash landq.sh run`,
      onSome: pid =>
        alive
          ? `consumer handover: successor pid ${pid} took the lease after ${String(tookAfter)} s; ${where}alive at ${at}`
          : `WARNING consumer handover: successor pid ${pid} took the lease after ${String(tookAfter)} s; gone at ${at}; start one with bash landq.sh run`,
    })
    const line = yield* Ref.get(handoverLine)
    if (Option.isSome(line)) yield* ledger.note({ seq: line.value.seq, branch: line.value.branch, detail }).pipe(Effect.ignore)
    yield* ports.log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} ${detail}`)

    return { successor, alive }
  })

  return { run, handover: Ref.get(handover), watchSuccessor }
})

type LandingConsumer = Effect.Success<ReturnType<typeof makeLandingConsumer>>

/**
 * `landq.sh run`: a consumer, and after its handover the successor watch. A launch that left no live successor keeps
 * this process consuming (a fresh lease on the code it runs) instead of leaving the queue with nobody to land it.
 */
export const runConsumer = Effect.fnUntraced(function* <E, R, L>(input: {
  readonly make: Effect.Effect<LandingConsumer, E, R>
  readonly launch: Effect.Effect<void, never, L>
  readonly watchSeconds: number
  readonly say: (text: string) => Effect.Effect<void>
}) {
  while (true) {
    const consumer = yield* input.make
    const holder = yield* consumer.run()
    if (Option.isSome(holder)) return yield* input.say(`landq: consumer already running (${holder.value})`)
    const moved = yield* consumer.handover
    if (Option.isNone(moved)) return
    yield* input.say(`landq: checkout moved to ${moved.value.to.slice(0, 12)}; starting a fresh consumer on it`)
    yield* input.launch
    if ((yield* consumer.watchSuccessor(input.watchSeconds)).alive) return
    yield* input.say('landq: no live consumer took over; this one keeps consuming')
  }
})
