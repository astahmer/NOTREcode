import { Array, Clock, Duration, Effect, Fiber, FileSystem, Option, Path, Ref } from 'effect'
import type { CheckoutMove } from './landing-checkout.ts'
import { LedgerFormat, LedgerWait, type HostLedger } from './landing-ledger.ts'
import type { SharedLeases } from './landing-ledger-shared.ts'
import { LaneBoard, type Lanes, makeFileQueueState } from './landing-queue-state.ts'

/**
 * The consumer (integration-queue-step2 S9b), decision for decision as `landq.sh run`: the consumer lease (one owner, a
 * heartbeat beside the landing, a dead owner's running lines requeued on take-over), then the loop. Each turn imports
 * legacy intake, expires held excuses, reaps the lanes that finished, gives the first lane the queue's FIFO batch on the
 * lander the choice picks (the refusing lander first for a batch of one), and admits a second lane only beside a first
 * lane on main's land-git.sh, on another idle lander, for a batch whose files miss the running batch's. It ends when no
 * lane runs and nothing is queued, when no lander could take the first lane's batch, or when its own checkout moved to
 * main@origin (`handover`: the CLI starts a fresh consumer on the new code). A gate that still runs then is handed over
 * the way a crash leaves one, except that the lease says who left it: the fresh consumer takes it over and follows it.
 *
 * Everything host-facing is a port, so the loop itself is the scheduling and nothing else: the CLI binds each port to
 * the module that implements it (`landing-host-steps.ts`), and no shell function stands behind them.
 */

type Ledger = HostLedger

interface BatchLine {
  readonly seq: number
  readonly branch: string
}

type GateMode = 'selected' | 'alone'

export interface ConsumerPorts {
  /**
   * `next_batch_filtered`: the batch text, `alone <why>` / `selected` then `<seq>:<branch>` lines; empty for none. With
   * `onTopOf`, a `clash <branch> <other>` line for each queued line that conflicts with a line of the running batch.
   */
  readonly next: (
    lander: Option.Option<string>,
    /** `files`: the shared list itself, when it was kept in memory instead of `file` (`fleet.state: storage`). */
    exclude: Option.Option<{
      readonly file: string
      readonly host: string
      readonly files?: ReadonlyArray<string> | undefined
      /** The running batch's branches when the picked lines can gate on top of it: one that shares files with it may go. */
      readonly onTopOf?: ReadonlyArray<string> | undefined
      /** The files other hosts' batches change: no gate here stands on those, so one that shares them waits all the same. */
      readonly elsewhere?: ReadonlyArray<string> | undefined
    }>,
    /** The landers the lanes gate on now: a line handed back for one of them waits for it, and the others go first. */
    held: ReadonlyArray<string>,
  ) => Effect.Effect<string>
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
  /** A lane that starts now would gate on top of another lane's batch (`lane-candidates.ts`). */
  readonly stackable: (lane: number) => Effect.Effect<boolean>
  /** `line_files`: the files a line changes, from that lander's clone; none when it cannot say. */
  readonly lineFiles: (host: string, branch: string) => Effect.Effect<Option.Option<string>>
  /** `probe_bad`: the host's last probe said it cannot land. */
  readonly probeBad: (host: string) => Effect.Effect<boolean>
  /** `owner_alive`: the lease's owner runs and its heartbeat is fresh. */
  readonly ownerAlive: (owner: string) => Effect.Effect<boolean>
  /**
   * Before a take-over: stop the gates the old owner (`<pid> <host> …`) still runs, so two gates never share a lander;
   * the landers in `keep` run a gate this consumer re-attaches to, and are left alone.
   */
  readonly stopOwner: (owner: string, keep: ReadonlyArray<string>) => Effect.Effect<void>
  /** What a lander says of the detached gate a token started (`unknown`: it did not answer). */
  readonly probeGate: (lander: string, token: string) => Effect.Effect<'running' | 'ended' | 'gone' | 'unknown'>
  /** `lane_land` on a gate a previous consumer started: followed to its end, then verified, pushed and recorded. */
  readonly attach: (lane: number, lander: string, lines: ReadonlyArray<BatchLine>, gate: OrphanGate) => Effect.Effect<void>
  readonly importLegacy: Effect.Effect<void>
  readonly expire: Effect.Effect<void>
  /** Once per turn: main's reds, its static record, the files gates left out and the lines still open. */
  readonly tick: Effect.Effect<void>
  /** The lander a gate handed this entry back for, until it runs there. */
  readonly waitsFor: (seq: number) => Effect.Effect<Option.Option<string>>
  /** The lander whose gate last refused this branch for its own reds (R5b), when affinity is on. */
  readonly affinity: (branch: string) => Effect.Effect<Option.Option<string>>
  /** One line to `<fleet>/land-queue.log`. */
  readonly log: (text: string) => Effect.Effect<void>
}

interface ConsumerSettings {
  readonly directory: string
  readonly ledger: Ledger
  /** The shared queue's leases (S5): this host gates only the lines it claimed. None while the queue is this host's own. */
  readonly leases?: Option.Option<SharedLeases> | undefined
  readonly ports: ConsumerPorts
  /** Where the lanes are kept (R3b-3): the `lane<n>` files when absent, plugin storage with the files as export otherwise. */
  readonly board?: Lanes | undefined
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
  /**
   * Read each turn: once true, no new batch starts and the run ends as soon as no lane runs, keeping its lease until then.
   * The server's consumer drains this way when its plugin generation is replaced (make-before-break): the next
   * generation's consumer takes the lease the moment the old one's lanes are done, and no gate is cut off.
   */
  readonly drain?: Effect.Effect<boolean> | undefined
  /** This consumer, as the lease names it (`<pid> <host>`). */
  readonly pid: string
  readonly hostname: string
  /**
   * What owns the lease, written into it so a take-over never infers it from a pid: `landq run` (the default) is a
   * consumer process a take-over may stop; `notre serve` is a server it never signals (it stops by itself once its lease
   * reads foreign).
   */
  readonly kind?: 'landq run' | 'notre serve' | undefined
  /**
   * The consumer's own checkout, read every `every` seconds, also while nothing waits: read only while a line waited, that
   * line paid for all of it (21 of its 29 s on 2026-12-23). Behind main@origin it moves when both lanes are idle, and the
   * run ends. A move that drains lets no new batch start until then, and waits for the first lane only while at most
   * `gates` others still run: their gates are handed over, except on a shared queue. Any other move drains once it waited
   * `limit` seconds. None in tests and when turned off.
   */
  readonly selfUpdate: Option.Option<{
    readonly every: number
    readonly limit: number
    readonly gates: number
    readonly behind: Effect.Effect<Option.Option<CheckoutMove>>
    /** Why the checkout stayed where it was; none once it moved. */
    readonly moveTo: (move: CheckoutMove) => Effect.Effect<Option.Option<string>>
  }>
}

/** A gate a dead consumer left on a lander: its token (`push.lane<n>.lock`) and when it started. */
interface OrphanGate {
  readonly token: string
  readonly startedAt: number
}

interface Orphan {
  readonly lane: number
  readonly lander: string
  readonly lines: ReadonlyArray<BatchLine>
  readonly gate: OrphanGate
}

interface RunningLane {
  readonly lander: string
  readonly lines: ReadonlyArray<BatchLine>
  readonly driftOk: boolean
  readonly done: Ref.Ref<boolean>
  readonly fiber: Fiber.Fiber<void>
}

/** The consumer's text rules. */
class ConsumerRules {
  static updating = 'the queue updates itself: '

  /** The waiting note while no new batch starts: the lanes whose gates the update waits for. */
  static updateNote(lanes: ReadonlyArray<number>) {
    return `${ConsumerRules.updating}waits for ${lanes.length === 1 ? 'lane' : 'lanes'} ${lanes.join(', ')}`
  }

  /**
   * The lease of a consumer that ended while a gate runs: no process is called that, so it reads as a dead owner and no
   * one holds the right to push until a consumer takes it over.
   */
  static handed(input: { readonly owner: string; readonly move: Option.Option<CheckoutMove> }) {
    const versions = Option.match(input.move, { onNone: () => '', onSome: move => ` ${move.from.slice(0, 12)}..${move.to.slice(0, 12)}` })

    return `handed:${input.owner}${versions}`
  }

  static isHanded(owner: string) {
    return owner.startsWith('handed:')
  }

  /** Who left a re-attached gate, and which version of the queue follows it from here. */
  static leftBy(owner: string, pid: string) {
    const handed = /^handed:(?<by>\S+) (?<host>\S+) .*?(?: (?<from>[0-9a-f]{12})\.\.(?<to>[0-9a-f]{12}))?$/u.exec(owner)?.groups
    if (handed === undefined) return `consumer ${owner.split(' ').slice(0, 2).join(' ')} gone`
    const { by = '', host = '', from, to } = handed
    if (from === undefined || to === undefined) return `consumer ${by} ${host} stopped`

    return by === pid ? `the new code ${to} did not start, ${from} keeps it` : `started by ${from}, followed by ${to}`
  }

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

  /** The `clash <branch> <other>` lines of a batch text: the line of the running batch each queued branch conflicts with. */
  static clashes(text: string): ReadonlyMap<string, string> {
    return new Map(
      Array.flatMap(text.split('\n'), line => {
        const [word, branch, other] = line.split(' ')

        return word === 'clash' && branch !== undefined && other !== undefined ? [[branch, other] as const] : []
      }),
    )
  }

  /**
   * The waiting note for a line whose changed files (one per line) meet the running lanes': the first shared file and how
   * many more, and the line of that batch it conflicts with, when it was tried on top of it.
   */
  static sharedNote(shared: ReadonlySet<string>, files: string, lanes: ReadonlyArray<number>, clash?: string) {
    const met = Array.filter(files.split('\n'), name => name !== '' && shared.has(name))
    const more = met.length > 1 ? ` and ${String(met.length - 1)} more` : ''
    const held = lanes.length === 1 ? `lane ${String(lanes[0])}` : `lanes ${lanes.join(', ')}`

    const conflict = clash === undefined ? '' : `; merge conflict with ${clash}`

    return Array.head(met).pipe(
      Option.map(name => `waits for ${held}: shares ${name}${more} with ${lanes.length === 1 ? 'its batch' : 'their batches'}${conflict}`),
    )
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
  const kind = input.kind ?? 'landq run'
  const file = (name: string) => path.join(input.directory, name)
  const write = (name: string, text: string) => fs.writeFileString(file(name), text).pipe(Effect.ignore)
  const read = (name: string) => fs.readFileString(file(name)).pipe(Effect.orElseSucceed(() => ''))
  const board = input.board ?? LaneBoard.of(yield* makeFileQueueState({ directory: input.directory }), { lanes: input.lanes, stored: false })

  // A held line (main red on what it touches) is still pending: the consumer stays up to wake it when main recovers.
  const pending = Effect.map(ledger.latest, rows => Array.filter(rows, row => row.state === 'queued' || row.state === 'held').length)

  const laneNumbers = Array.range(1, Math.max(input.lanes, 1))

  /** The shared queue's leases (S5); undefined while this queue is one host's own. */
  const leases = Option.getOrUndefined(input.leases ?? Option.none())
  /** The seqs of the leases a former consumer of this host left; none when the store does not answer: they end by themselves. */
  const recovered = Effect.fnUntraced(function* (shared: SharedLeases) {
    return yield* shared.recover.pipe(
      Effect.catch(error =>
        Effect.map(ports.log(`WARNING landq: the shared store did not answer for this machine's leases: ${error.message}`), (): ReadonlyArray<number> => []),
      ),
    )
  })

  /** The gates a take-over re-attaches to, consumed by the loop's first turn. */
  const orphans = yield* Ref.make<ReadonlyArray<Orphan>>([])

  /**
   * A dead owner's lane whose gate is still the lander's: the lane file names the lander and lines, its push lock the
   * gate's token and start. None when the lane was idle, its lock is gone or names another lander, or the lander says the
   * gate is gone; a lander that did not answer keeps the gate (requeue only on the lander's word).
   */
  const orphanOf = Effect.fnUntraced(function* (lane: number) {
    const [lander = '', , items = ''] = (yield* board.read(lane)).trim().split('\t')
    if (lander === '' || lander === 'idle') return Option.none<Orphan & { readonly state: string }>()
    const [token = '', lockLander = '', , at = ''] = (yield* read(`push.lane${String(lane)}.lock`)).trim().split('\t')
    const startedAt = Number(at)
    if (token === '' || lockLander !== lander || !Number.isInteger(startedAt)) return Option.none()
    const lines = ConsumerRules.batch(`selected\n${items.split(' ').join('\n')}`).lines
    if (Array.isReadonlyArrayEmpty(lines)) return Option.none()
    const state = yield* ports.probeGate(lander, token)
    if (state === 'gone') return Option.none()

    return Option.some({ lane, lander, lines, gate: { token, startedAt }, state })
  })

  const claim = Effect.gen(function* () {
    yield* write('consumer.lock/owner', `${input.pid} ${input.hostname} ${String(yield* seconds)} ${kind}\n`)
    yield* write('consumer.lock/heartbeat', `${String(yield* seconds)}\n`)
  })

  /**
   * A dead owner's lease, taken over. A gate the dead owner started runs detached on its lander: this consumer re-attaches
   * to it, and only the lines whose gate the lander says is gone (or that never reached one) go back to the queue. Runs
   * under `consumer.takeover`, so two servers that found the same dead owner never both take it over.
   */
  const takeOver = Effect.fnUntraced(function* (owner: string) {
    // Another taker finished first: its lease is the one to respect.
    const now = (yield* read('consumer.lock/owner')).trim()
    if (now !== owner) return Option.some(now)
    // The owner is dead and its lock still keeps every other consumer out, so no one else writes a lane until this taker
    // re-makes the lock: the lanes it last wrote are reconciled before its orphans are read from them.
    yield* board.reconcile
    const gone = owner
      .replace(/^handed:/u, '')
      .split(' ')
      .slice(0, 2)
      .join(' ')
    const running = Array.getSomes(yield* Effect.forEach(laneNumbers, orphanOf))
    // A gate whose lease ended meanwhile may not push, and its lines may gate on another host already: it is stopped.
    const leased = leases === undefined ? undefined : new Set(yield* recovered(leases))
    const found = leased === undefined ? running : running.filter(orphan => orphan.lines.every(line => leased.has(line.seq)))
    yield* ports.stopOwner(
      owner,
      found.map(orphan => orphan.lander),
    )
    const kept = new Set(found.flatMap(orphan => orphan.lines.map(line => line.seq)))
    // On a shared queue the end of their lease puts the lines back, and other hosts' running lines are not this one's.
    if (leases !== undefined) yield* leases.giveBack([...kept])
    yield* Effect.forEach(
      leases === undefined ? Array.filter(yield* ledger.latest, row => row.state === 'running' && !kept.has(row.seq)) : [],
      row => ledger.append(row.seq, row.branch, 'queued', `requeued: consumer ${gone} gone`).pipe(Effect.ignore),
      { discard: true },
    )
    // Its lane files still name the batches it ran: the picker reads them as running and skips those lines with no note
    // (2026-12-21: 2889 sat at the queue front while a new batch took the four lines behind it).
    const adopted = new Set(found.map(orphan => orphan.lane))
    yield* Effect.forEach(
      Array.filter(laneNumbers, n => !adopted.has(n)),
      n => board.write(n, 'idle\n'),
      { discard: true },
    )
    yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)
    const again = yield* fs.makeDirectory(lock).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (!again) return Option.some(owner)
    yield* claim
    yield* Ref.set(orphans, found)
    yield* Effect.forEach(
      found,
      orphan =>
        events(
          orphan.lines,
          'running',
          `re-attached to its gate on ${orphan.lander} (lane ${String(orphan.lane)}): ${ConsumerRules.leftBy(owner, input.pid)}, the gate still ${orphan.state}`,
        ),
      { discard: true },
    )

    return Option.none<string>()
  })

  /** `take_lock`: the lease, or the owner that holds it. */
  const take = Effect.fnUntraced(function* () {
    const made = yield* fs.makeDirectory(lock).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (made) {
      yield* claim
      yield* board.reconcile
      // No consumer ran here, so no gate of this host is anyone's: what its last one still leased waits for a host again.
      if (leases !== undefined && !Array.isReadonlyArrayEmpty(yield* recovered(leases))) yield* leases.giveBack([])
      return Option.none<string>()
    }
    const owner = (yield* read('consumer.lock/owner')).trim()
    if (yield* ports.ownerAlive(owner)) return Option.some(owner)
    const mutex = file('consumer.takeover')
    const mine = yield* fs.makeDirectory(mutex).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (!mine) {
      // A taker that died half-way leaves its folder: once it is older than two heartbeats, the next try clears it.
      const info = yield* fs.stat(mutex).pipe(Effect.option)
      const stamp = Option.flatMap(info, found => found.mtime)
      const stale = Option.isSome(stamp) && (yield* Clock.currentTimeMillis) - stamp.value.getTime() > 2000 * input.heartbeatSeconds
      if (stale) yield* fs.remove(mutex, { recursive: true }).pipe(Effect.ignore)
      return Option.some(owner)
    }

    return yield* takeOver(owner).pipe(Effect.ensuring(fs.remove(mutex, { recursive: true }).pipe(Effect.ignore)))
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
    yield* write('consumer.lock/owner', `${input.pid} ${input.hostname} ${String(yield* seconds)} ${kind}\n`)
    yield* write('consumer.lock/heartbeat', `${String(yield* seconds)}\n`)
    yield* board.reconcile
    yield* ports.log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} consumer.lock was missing: pid ${input.pid} re-took its lease`)

    return 'own' as const
  })

  /**
   * The lease ends with the run, but only this consumer's own lock is removed: a newer owner keeps its lease. While a lane
   * still names a batch the lock stays, handed over: without it the next consumer would find a free queue and never look
   * for the gate.
   */
  const release = Effect.gen(function* () {
    const owner = (yield* read('consumer.lock/owner')).trim()
    if (owner.split(' ')[0] !== input.pid) return
    const left = yield* Effect.forEach(laneNumbers, n => Effect.map(board.read(n), text => !['', 'idle'].includes(text.trim())))
    if (left.includes(true)) return yield* write('consumer.lock/owner', `${ConsumerRules.handed({ owner, move: yield* Ref.get(handover) })}\n`)
    yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)
  })

  /** What a dead consumer may have left: down marks, cached line files, mirror and push locks, verify counters. */
  const cleanup = Effect.gen(function* () {
    for (const name of ['down', 'lanefiles', '.mirror.lock', 'push.mutex']) yield* fs.remove(file(name), { recursive: true }).pipe(Effect.ignore)
    const names = yield* fs.readDirectory(input.directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    // A re-attached gate's push lock holds its token: the lane verifies the gate's output against it.
    const keep = new Set((yield* Ref.get(orphans)).map(orphan => `push.lane${String(orphan.lane)}.lock`))
    yield* Effect.forEach(
      Array.filter(names, name => !keep.has(name) && (name.startsWith('.verify-fails.') || /^push\.lane\d+\.lock$/u.test(name))),
      name => fs.remove(file(name)).pipe(Effect.ignore),
      { discard: true },
    )
  })

  const events = (lines: ReadonlyArray<BatchLine>, state: 'queued' | 'running', detail: string) =>
    Effect.forEach(lines, line => ledger.append(line.seq, line.branch, state, detail).pipe(Effect.ignore), { discard: true })

  /** What was last said of a line on a shared queue: a word about this host's landers is its log's, not every host's row. */
  const said = new Map<number, string>()
  /** Why a line waits here: its own `queued` row, or one log line per reason on a shared queue. */
  const waits = Effect.fnUntraced(function* (line: BatchLine, why: string) {
    if (leases === undefined) return yield* ledger.append(line.seq, line.branch, 'queued', why).pipe(Effect.ignore)
    if (said.get(line.seq) === why) return
    said.set(line.seq, why)
    yield* ports.log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} ${String(line.seq)} ${line.branch}: ${why}`)
  })

  /**
   * The lines of a picked batch this host may gate, marked running: on a shared queue those its claim was granted. The
   * batch was picked before its lander answered, so the ledger is read again under the lock a cancel takes: a line
   * withdrawn in between stays withdrawn. With the ledger unreadable or locked nothing starts, and the next turn picks again.
   */
  const grantedOf = Effect.fnUntraced(function* (lines: ReadonlyArray<BatchLine>, lander: string, detail: (count: number) => string) {
    const mark = (mine: ReadonlyArray<BatchLine>) => Effect.as(events(mine, 'running', detail(mine.length)), mine)
    if (leases !== undefined) return yield* mark(yield* leases.claim(lines, lander))
    const queued = Effect.map(ledger.latest, rows => new Set(Array.filter(rows, row => row.state === 'queued').map(row => row.seq)))

    return yield* ledger
      .withSeqLock(Effect.flatMap(queued, still => mark(Array.filter(lines, line => still.has(line.seq)))))
      .pipe(
        Effect.catch(error =>
          ports.log(`=== no batch started on ${lander}: the ledger could not be read again (${error.message})`).pipe(Effect.as<ReadonlyArray<BatchLine>>([])),
        ),
      )
  })

  /** The files these lines change, as `host` answers them; none for a line it cannot say. */
  const filesOf = (host: string, lines: ReadonlyArray<BatchLine>) =>
    Effect.forEach(lines, line =>
      Effect.map(
        ports.lineFiles(host, line.branch),
        Option.map(text => Array.filter(text.split('\n'), name => name !== '')),
      ),
    )

  /** The picker's `exclude`: a line that changes one of these files is passed over. */
  const excluding = Effect.fnUntraced(function* (host: string, files: ReadonlyArray<string>) {
    if (!board.stored) yield* write('lanes.files', `${files.join('\n')}\n`)

    return { file: file('lanes.files'), host, files: board.stored ? files : undefined }
  })

  /**
   * The files of the batches other hosts gate now: a batch that shares one would gate again once theirs landed, or
   * conflict. One this host cannot read is let through: a gate again costs less than a host that stands still.
   */
  const filesElsewhere = Effect.fnUntraced(function* (host: string) {
    if (leases === undefined) return []
    const answers = yield* filesOf(host, yield* leases.elsewhere)

    return Array.dedupe(Array.flatten(Array.getSomes(answers))).sort()
  })

  /** One lane's gate; on a shared queue its lease lives while it runs and ends with its verdicts. */
  const leasing = (lane: number, lines: ReadonlyArray<BatchLine>, gate: Effect.Effect<void>) =>
    leases === undefined
      ? gate
      : leases.during({ lane, lines, gate, mine: Effect.map(read('consumer.lock/owner'), owner => owner.trim().split(' ')[0] === input.pid) })

  const sharedWaits = new Map<number, { readonly lanes: ReadonlyArray<number>; readonly detail: string }>()

  /** Retire only our own wait, under the cancel lock so a withdrawn line cannot come back. */
  const releaseWaits = Effect.fnUntraced(function* (lane: number) {
    const ended = new Map([...sharedWaits].filter(([, wait]) => wait.lanes.includes(lane)))
    if (ended.size === 0) return
    yield* ledger
      .withSeqLock(
        Effect.gen(function* () {
          const waiting = Array.filter(yield* ledger.latest, row => row.state === 'queued' && ended.get(row.seq)?.detail === row.detail)
          yield* events(waiting, 'queued', 'waits its turn')
          for (const seq of ended.keys()) sharedWaits.delete(seq)
        }),
      )
      .pipe(Effect.catch(error => ports.log(`Could not clear the lane wait: ${error.message}`)))
  })

  /**
   * Why a queued line lane 2 passed over waits: a `queued` row naming a file it shares with lane 1's batch, written once
   * per reason. Only the lines ahead of lane 2's last pick (all of them when it took none): a later line was never asked.
   */
  const noteShared = Effect.fnUntraced(function* (options: {
    readonly host: string
    readonly shared: string
    readonly taken: ReadonlyArray<BatchLine>
    readonly lanes: ReadonlyArray<number>
    readonly clashes: ReadonlyMap<string, string>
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
      const note = Option.flatMap(files, text => ConsumerRules.sharedNote(shared, text, options.lanes, options.clashes.get(line.branch)))
      if (Option.isNone(note)) continue
      if (leases === undefined) sharedWaits.set(line.seq, { lanes: options.lanes, detail: note.value })
      if (latest.find(row => row.seq === line.seq)?.detail === note.value) continue
      yield* waits(line, note.value)
    }
  })

  /**
   * What every queued line waits for while the queue updates itself; none once that is over, on the lines that still say so.
   * On a shared queue another host may take those lines meanwhile: the update stays in this host's log.
   */
  const noteUpdate = Effect.fnUntraced(function* (note: Option.Option<string>) {
    if (leases !== undefined) return
    const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
    const queued = ConsumerRules.batch(`selected\n${(yield* ports.queued).join('\n')}`).lines
    const wrong = Array.filter(queued, line => {
      const detail = latest.find(row => row.seq === line.seq)?.detail ?? ''

      return Option.match(note, { onNone: () => detail.startsWith(ConsumerRules.updating), onSome: said => detail !== said })
    })
    yield* events(
      wrong,
      'queued',
      Option.getOrElse(note, () => 'waits its turn'),
    )
  })

  /** One lane's batch in the background; `done` flips when its verdicts and post-record steps are in. */
  const start = Effect.fnUntraced(function* (lane: number, lander: string, mode: GateMode, lines: ReadonlyArray<BatchLine>, driftOk: boolean) {
    const done = yield* Ref.make(false)
    yield* ports.syncTo(lander)
    const fiber = yield* Effect.forkDetach(leasing(lane, lines, ports.lane(lane, lander, mode, lines)).pipe(Effect.ensuring(Ref.set(done, true))))
    yield* board.write(lane, `${lander}\t${String(yield* seconds)}\t${ConsumerRules.items(lines).join(' ')}\n`)

    return { lander, lines, driftOk, done, fiber } satisfies RunningLane
  })

  /** A re-attached gate on its lane: no sync, no launch; its lane file stays as the dead owner wrote it. */
  const resume = Effect.fnUntraced(function* (orphan: Orphan) {
    const done = yield* Ref.make(false)
    const gate = ports.attach(orphan.lane, orphan.lander, orphan.lines, orphan.gate)
    const fiber = yield* Effect.forkDetach(leasing(orphan.lane, orphan.lines, gate).pipe(Effect.ensuring(Ref.set(done, true))))
    yield* ports.log(
      `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} take-over: re-attached lane ${String(orphan.lane)} to gate ${orphan.gate.token} on ${orphan.lander}`,
    )

    return { lander: orphan.lander, lines: orphan.lines, driftOk: false, done, fiber } satisfies RunningLane
  })

  /**
   * Stops following a lane's gate and answers what is left to follow; none when the lane ended by itself meanwhile. A lane
   * that is launching or pushing finishes that first, so its commit is pushed by this consumer or by the next one, never
   * by both. A line whose gate is gone goes back to the queue.
   */
  const park = Effect.fnUntraced(function* (n: number, lane: RunningLane) {
    yield* Fiber.interrupt(lane.fiber)
    const orphan = yield* orphanOf(n)
    if (Option.isSome(orphan)) {
      yield* ports.log(
        `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} self-update: lane ${String(n)} parked, its gate ${orphan.value.gate.token} runs on at ${lane.lander}`,
      )

      return Option.some<Orphan>(orphan.value)
    }
    yield* board.write(n, 'idle\n')
    const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
    yield* events(
      Array.filter(lane.lines, line => latest.some(row => row.seq === line.seq && row.state === 'running')),
      'queued',
      `requeued: its gate on ${lane.lander} was gone when the queue updated itself`,
    )

    return Option.none<Orphan>()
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
    // A move no lane waits for, and since when the checkout is behind.
    let offered = Option.none<{ readonly move: CheckoutMove; readonly since: number }>()
    // The update that ended the consumer before this one is over.
    yield* noteUpdate(Option.none())
    // A main sha the checkout could not move to is not drained for again; the next main sha is.
    let skipped = ''
    /** What starts the next turn before its poll: a row in the ledger, or a lane that finished. */
    const look = Effect.gen(function* () {
      if (leases !== undefined) yield* leases.refresh
      const done = yield* Effect.forEach(lanes, lane => (lane === undefined ? Effect.succeed(false) : Ref.get(lane.done)))

      return `${yield* LedgerWait.size(fs, ledger.file)} ${done.join(' ')}`
    })
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the consumer's turns: each reads the ledger and lanes the previous one changed
    while (true) {
      if (yield* Ref.get(lost)) return
      if ((yield* assertLease()) === 'foreign') return
      if (leases !== undefined) yield* leases.refresh
      const size = yield* LedgerWait.size(fs, ledger.file)
      const stopping = input.drain === undefined ? false : yield* input.drain
      // The take-over's re-attached gates, on the first turn this consumer holds the lease.
      for (const orphan of yield* Ref.getAndSet(orphans, [])) lanes[orphan.lane] = yield* resume(orphan)
      yield* ports.importLegacy
      yield* ports.expire
      yield* ports.tick
      for (const n of [1, ...extraLanes]) {
        const running = lanes[n]
        if (running === undefined || !(yield* Ref.get(running.done))) continue
        lanes[n] = undefined
        yield* releaseWaits(n)
        yield* board.write(n, 'idle\n')
      }
      if (Option.isSome(input.selfUpdate) && lanes[1] === undefined && !stopping) {
        const self = input.selfUpdate.value
        // A lease of the shared queue ends with the lane that holds it: parked, its lines could gate on another host too.
        const handing = leases === undefined ? self.gates : 0
        if (Option.isNone(draining) && (yield* seconds) - lastSelfRead >= self.every) {
          lastSelfRead = yield* seconds
          const read = Option.filter(yield* self.behind, move => move.to !== skipped)
          const since = Option.match(offered, { onNone: () => lastSelfRead, onSome: open => open.since })
          // A read that failed answers none: the move found before stays open.
          if (Option.isSome(read)) offered = Option.some({ move: read.value, since })
          if (Option.isSome(offered) && (offered.value.move.drain || lastSelfRead - since >= self.limit)) {
            draining = Option.some(offered.value.move)
            const { from, to, changed } = offered.value.move
            yield* ports.log(
              `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} self-update: the consumer's checkout ${from.slice(0, 12)} is behind main@origin ${to.slice(0, 12)} (${changed}); no new batch until ${handing > 0 ? 'lane 1 is idle, a gate that still runs is handed over' : 'both lanes are idle'}`,
            )
          }
        }
        const gating = Array.filter(extraLanes, n => lanes[n] !== undefined)
        const parked = Array.getSomes(
          yield* Effect.forEach(Option.isSome(draining) && gating.length <= handing ? gating : [], n => {
            const lane = lanes[n]
            lanes[n] = undefined

            return lane === undefined ? Effect.succeedNone : park(n, lane)
          }),
        )
        const busy = Array.filter(extraLanes, n => lanes[n] !== undefined)
        if (Option.isSome(draining) && busy.length > 0) yield* noteUpdate(Option.some(ConsumerRules.updateNote(busy)))
        const open = Option.orElse(draining, () => Option.map(offered, found => found.move))
        if (Option.isSome(open) && busy.length === 0) {
          const move = open.value
          draining = Option.none()
          offered = Option.none()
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
          for (const orphan of parked) lanes[orphan.lane] = yield* resume(orphan)
          yield* noteUpdate(Option.none())
          yield* ports.log(`WARNING self-update to ${move.to.slice(0, 12)} skipped: ${failed.value}`)
        }
      }
      // First lane: the queue's FIFO batch on a drift-checked lander, none while the consumer drains for its self-update.
      if (lanes[1] === undefined && Option.isNone(draining) && !stopping) {
        stalled = false
        lastTry = 0
        const reader = Option.getOrElse(lastLander, () => input.landers[0] ?? '')
        const elsewhere = yield* filesElsewhere(reader)
        const exclude = Array.isReadonlyArrayEmpty(elsewhere) ? Option.none() : Option.some(yield* excluding(reader, elsewhere))
        // A second lane can outlive the first: its lander is still gating, so the next first-lane batch goes elsewhere.
        const held = Array.flatMap(lanes.slice(2), running => (running === undefined ? [] : [running.lander]))
        const batch = ConsumerRules.batch(yield* ports.next(lastLander, exclude, held))
        const head = batch.lines[0]
        if (head !== undefined) {
          const waited = yield* ports.waitsFor(head.seq)
          const affinity = Option.isSome(waited) ? waited : batch.lines.length === 1 ? yield* ports.affinity(head.branch) : Option.none<string>()
          if (Option.isSome(affinity) && Option.isNone(waited)) {
            yield* ports.log(
              `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} affinity: ${head.branch} goes to ${affinity.value} first (its last refusal gated there)`,
            )
          }
          const chosen = yield* ports.chooseFirst(head.seq, head.branch, affinity, held)
          if (Option.isSome(chosen)) {
            lastLander = Option.some(chosen.value.lander)
            const { lander, driftOk } = chosen.value
            const mine = yield* grantedOf(batch.lines, lander, count => `batch of ${String(count)} on ${lander} (lane 1) mode=${batch.mode}${batch.heavy}`)
            if (!Array.isReadonlyArrayEmpty(mine)) lanes[1] = yield* start(1, lander, batch.mode, mine, driftOk)
          } else {
            stalled = true
            lastLander = Option.none()
            const why = `no lander can land it (${input.landers.join(' ')}: ${(yield* read('lander.skipped')).trim()})`
            yield* Effect.forEach(batch.lines, line => waits(line, why), { discard: true })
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
      if (other && !stopping && Option.isSome(free) && (yield* pending) >= input.laneMinPending && (yield* seconds) - lastTry >= input.laneTrySeconds) {
        lastTry = yield* seconds
        const candidate = ConsumerRules.batch(`selected\n${(yield* ports.queued)[0] ?? ''}`).lines[0]
        const chosen = candidate === undefined ? Option.none<string>() : yield* ports.chooseSecond(candidate.seq, candidate.branch, holding)
        if (candidate !== undefined) lastLander = chosen
        if (Option.isSome(chosen)) {
          const host = chosen.value
          const lines = running.flatMap(entry => entry.lane.lines)
          const key = `${host} ${ConsumerRules.items(lines).join(' ')}`
          if (held.key !== key) {
            const answers = yield* filesOf(host, lines)
            const files = Array.dedupe(Array.flatten(Array.getSomes(answers))).sort()
            held = { key, files: Array.some(answers, Option.isNone) ? Option.none() : Option.some(files) }
          }
          const shared = Option.getOrElse(held.files, () => [])
          if (Option.isSome(held.files) && !Array.isReadonlyArrayEmpty(shared)) {
            // On top of one batch only: with two lanes running, the other one's files still keep a line out.
            const onTop = running.length === 1 && (yield* ports.stackable(free.value))
            const elsewhere = yield* filesElsewhere(host)
            const exclude = {
              ...(yield* excluding(host, Array.dedupe([...shared, ...elsewhere]).sort())),
              onTopOf: onTop ? lines.map(line => line.branch) : undefined,
              elsewhere,
            }
            const text = yield* ports.next(lastLander, Option.some(exclude), holding)
            const batch = ConsumerRules.batch(text)
            yield* noteShared({
              host,
              shared: shared.join('\n'),
              taken: [...lines, ...batch.lines],
              lanes: running.map(entry => entry.n),
              clashes: ConsumerRules.clashes(text),
            })
            if (!Array.isReadonlyArrayEmpty(batch.lines)) {
              const lane = free.value
              const mine = yield* grantedOf(
                batch.lines,
                host,
                count => `batch of ${String(count)} on ${host} (lane ${String(lane)}) mode=${batch.mode}${batch.heavy}`,
              )
              if (!Array.isReadonlyArrayEmpty(mine)) lanes[lane] = yield* start(lane, host, batch.mode, mine, true)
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
      if (!alive && stopping) return
      if (!alive && input.stopWhenEmpty && (yield* pending) === 0) return
      // The size as this turn began: a line enqueued while it ran starts the next one. No lane it leaves running is done.
      // A turn with no lander for the first lane wrote so: from its end, or that row would start a turn each second.
      const seen = stalled ? yield* LedgerWait.size(fs, ledger.file) : size
      yield* LedgerWait.change({ look, seen: `${seen} ${lanes.map(() => 'false').join(' ')}`, pollMillis: input.pollMillis })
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
    // A lease this consumer handed over is still nobody's.
    const ownerNow = Effect.map(read('consumer.lock/owner'), text => (ConsumerRules.isHanded(text) ? '' : text.trim()))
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
