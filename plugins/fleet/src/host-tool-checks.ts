import type { Kernel } from '@notrecode/kernel/kernel-service'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Effect, FileSystem, Option, Schema, Semaphore } from 'effect'
import { HostToolStep, type HostToolsAnswer, type HostToolsReport, type HostToolsWaiting, ToolReading } from './contracts.ts'
import type { Coordinator } from './coordinator.ts'
import { HostTools } from './host-tools.ts'
import { makeStagedFile } from './staged-file.ts'

/**
 * The last known tools of each fleet machine, and when they are read again: when it joins, when a person opens it, and
 * every `fleet.toolCheckMinutes`. The readings are kept as they came and judged when they are shown, so an upgrade of this
 * machine turns the others "older than here" without asking them. Kept in `<stateDirectory>/fleet/host-tools.json` when
 * the coordinator has a state directory, in memory otherwise.
 */

const KeptTools = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  tools: Schema.Array(ToolReading),
  steps: Schema.Array(HostToolStep),
  freeDiskBytes: Schema.NullOr(Schema.Number),
})
type KeptTools = typeof KeptTools.Type

const OwnTools = Schema.Struct({ at: Schema.Number, tools: Schema.Array(ToolReading), steps: Schema.Array(HostToolStep) })
type OwnTools = typeof OwnTools.Type

/** `own` is this machine's: kept beside the others, so a restart still says which of them are older. */
const ToolsFile = Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(1), own: Schema.NullOr(OwnTools), hosts: Schema.Array(KeptTools) }))
const encodeToolsFile = Schema.encodeSync(ToolsFile)
const decodeToolsFile = Schema.decodeUnknownOption(ToolsFile)

/** A reading older than this is read again when somebody looks; so are this machine's own versions. */
const staleAfterMs = 10 * 60_000
/** A machine that could not be asked is not asked again by a look within this long: an open page would ask on every poll. */
const retryAfterMs = 60_000
/** Each `--version` has five seconds, four at a time; past this the machine is not answering. */
const answerWithin = '60 seconds'

/** What asks for a check. Only a person's own press goes to a paused machine; nothing goes to one that is at work. */
type CheckReason = 'person' | 'look' | 'automatic'

const waitingFor = (cause: HostToolsWaiting['cause'], sentence: string, step?: { readonly next: string; readonly command?: string }): HostToolsWaiting => ({
  cause,
  sentence,
  next: step?.next ?? null,
  command: step?.command ?? null,
})

const later = 'Its tools are read once it is free.'

const make = Effect.fn('fleet host tool checks load')(function* (options: {
  readonly file: string | undefined
  readonly coordinator: Pick<Coordinator, 'liveWorkers' | 'hosts' | 'readHost'>
  /** This machine's own tools, read the same way. */
  readonly here: Effect.Effect<HostToolsAnswer>
  /** What people call this machine, in the sentences that compare another one with it. */
  readonly hereName: string
  /** The hosts a landing gate runs on now, by id or by name. */
  readonly landingOn: Effect.Effect<ReadonlySet<string>, never, Kernel>
}) {
  const fs = yield* FileSystem.FileSystem
  const { coordinator, file } = options
  const kept = new Map<string, KeptTools>()
  const waiting = new Map<string, { readonly at: number; readonly why: HostToolsWaiting }>()
  const checking = new Set<string>()
  let own: OwnTools | null = null
  /** One machine at a time, this one included: a check is never a burst over the fleet. */
  const turn = yield* Semaphore.make(1)

  if (file !== undefined) {
    const decoded = Option.flatMap(yield* fs.readFileString(file).pipe(Effect.option), decodeToolsFile)
    // An unreadable file loses nothing a person wrote: the next check fills it again.
    if (Option.isSome(decoded)) {
      own = decoded.value.own
      for (const host of decoded.value.hosts) kept.set(host.id, host)
    }
  }
  const write = file === undefined ? undefined : yield* makeStagedFile({ file })
  const keep = Effect.suspend(() =>
    write === undefined
      ? Effect.void
      : write(encodeToolsFile({ version: 1, own, hosts: [...kept.values()] })).pipe(
          Effect.catch(error =>
            Effect.logWarning(`fleet: could not write the machines' tools to ${file} (${error.reason._tag}); they last until this server stops`),
          ),
        ),
  )

  const readOwn = Effect.gen(function* () {
    const now = WallClock.currentTimeMillis()
    if (own !== null && now - own.at < staleAfterMs) return own.tools
    const answer = yield* options.here
    // Work running here keeps the versions this machine had before; it is not a reason to know none.
    if (answer.busy === null) own = { at: now, tools: answer.tools, steps: answer.steps }

    return own?.tools ?? []
  })

  const liveWorker = (id: string) => Effect.map(coordinator.liveWorkers, workers => workers.find(worker => worker.id === id))

  /** Why `id` is not asked now; `undefined` when it may be. */
  const refusal = Effect.fn('fleet host tools refusal')(function* (id: string, reason: CheckReason) {
    const worker = yield* liveWorker(id)
    if (worker === undefined) return waitingFor('offline', 'It is not connected. Its tools are read when it joins.')
    if (worker.capabilities.readsTools !== true)
      return waitingFor('outdated', 'Its NOTREcode is too old to say which tools it has.', {
        next: 'Update NOTREcode on that machine, then start its worker again:',
        command: 'notre update',
      })
    if (worker.outstanding > 0 || worker.draining) return waitingFor('fleet-work', `It is running fleet work. ${later}`)
    const policy = coordinator.hosts.policy(id, WallClock.currentTimeMillis())
    if (policy.leftMs === 0) return waitingFor('hours', 'It is outside its allowed hours. Its tools are read when they start.')
    if (policy.updating && reason !== 'person') return waitingFor('update', 'Its tools are being updated. They are read again after that.')
    if (policy.paused && reason !== 'person') return waitingFor('paused', 'It is paused, so it is not checked on its own.')
    const names = new Set([id, ...(yield* coordinator.hosts.list).filter(record => record.id === id && record.name !== '').map(record => record.name)])
    const lanes = yield* options.landingOn

    return [...names].some(name => lanes.has(name)) ? waitingFor('landing', `A landing is running on it. ${later}`) : undefined
  })

  const ask = Effect.fn('fleet host tools ask')(function* (id: string, reason: CheckReason) {
    yield* Effect.annotateCurrentSpan({ host: id, reason })
    const refused = yield* refusal(id, reason)
    if (refused !== undefined) return refused
    const here = (yield* readOwn).flatMap(({ tool, version }) => (version === null ? [] : [{ tool, version }]))
    const outcome = yield* coordinator.readHost({ workerId: id, ask: { _tag: 'Tools', here } }).pipe(Effect.timeoutOption(answerWithin), Effect.result)
    const again = { next: 'Check that its worker still runs, then check again.' }
    if (outcome._tag === 'Failure')
      return waitingFor(
        'failed',
        outcome.failure._tag === 'LeaseExpired' ? 'It stopped answering during the check.' : `The check failed: ${outcome.failure.message}.`,
        again,
      )
    if (Option.isNone(outcome.success) || outcome.success.value._tag !== 'Tools') return waitingFor('failed', 'It did not answer within a minute.', again)
    const answer = outcome.success.value
    if (answer.busy === 'update') return waitingFor('update', 'An update of its tools still runs on it. They are read again after that.')
    if (answer.busy === 'landing') return waitingFor('landing', `A landing is running on it. ${later}`)
    if (answer.busy === 'tests') return waitingFor('tests', `A test run is using it. ${later}`)
    const worker = yield* liveWorker(id)
    kept.set(id, { id, at: WallClock.currentTimeMillis(), tools: answer.tools, steps: answer.steps, freeDiskBytes: worker?.reading?.freeDiskBytes ?? null })
    yield* keep

    return undefined
  })

  /** Reads one machine's tools when it may be asked, and answers why not otherwise. Two callers at once share the reading the first one brings back. */
  const check = (id: string, reason: CheckReason) =>
    Effect.gen(function* () {
      const askedAt = WallClock.currentTimeMillis()
      checking.add(id)
      return yield* turn
        .withPermit(
          Effect.gen(function* () {
            if ((kept.get(id)?.at ?? Number.NEGATIVE_INFINITY) > askedAt) return undefined
            const why = yield* ask(id, reason)
            if (why === undefined) waiting.delete(id)
            else waiting.set(id, { at: WallClock.currentTimeMillis(), why })

            return why
          }),
        )
        .pipe(Effect.ensuring(Effect.sync(() => checking.delete(id))))
    })

  const due = (id: string, afterMs: number) => {
    const now = WallClock.currentTimeMillis()
    return !checking.has(id) && now - (kept.get(id)?.at ?? 0) >= afterMs && now - (waiting.get(id)?.at ?? 0) >= Math.min(retryAfterMs, afterMs)
  }

  return {
    check,
    /** Why a person's check of this machine would not run now; undefined when it would. */
    refusal: (id: string) => refusal(id, 'person'),
    /** The last answer of one machine as it came, with its free disk now when it is connected. */
    known: (id: string) =>
      Effect.map(liveWorker(id), (worker): KeptTools | undefined => {
        const known = kept.get(id)
        return known === undefined ? undefined : { ...known, freeDiskBytes: worker?.reading?.freeDiskBytes ?? known.freeDiskBytes }
      }),
    /** The versions this machine has, which a step on another one raises a tool to. */
    hereVersions: Effect.map(readOwn, tools => tools.flatMap(({ tool, version }) => (version === null ? [] : [{ tool, version }]))),
    /** Reads this machine again when its own reading is old. */
    checkHere: turn.withPermit(readOwn),
    /** This machine held against the oldest versions that work, as last read; undefined before that. Its disk is the Host panel's. */
    reportHere: () => {
      if (own === null) return undefined
      const steps = own.steps.map((step): HostToolStep =>
        step.by === 'person' ? step : { ...step, by: 'person', note: 'NOTREcode does not update the machine it runs on. Run this there:' },
      )
      const tools = HostTools.judged({ readings: own.tools, here: own.tools, hereName: options.hereName, steps, freeDiskBytes: null })

      return {
        host: 'local',
        name: options.hereName,
        checkedAt: own.at,
        checking: false,
        waiting: null,
        tools: tools.filter(tool => tool.tool !== HostTools.disk),
      } satisfies HostToolsReport
    },
    /** Whether a look at this machine should read it again. */
    isStale: (id: string) => due(id, staleAfterMs),
    /** One pass of the clock: each connected machine whose reading is older than `everyMs`, one after the other. */
    pass: (everyMs: number) =>
      Effect.gen(function* () {
        for (const worker of yield* coordinator.liveWorkers) if (due(worker.id, everyMs)) yield* check(worker.id, 'automatic')
      }),
    joined: (id: string) => Effect.suspend(() => (due(id, staleAfterMs) ? Effect.asVoid(check(id, 'automatic')) : Effect.void)),
    forget: (id: string) =>
      Effect.suspend(() => {
        waiting.delete(id)
        return kept.delete(id) ? keep : Effect.void
      }),
    report: Effect.fn('fleet host tools report')(function* (hosts: ReadonlyArray<{ readonly id: string; readonly name: string }>) {
      const live = new Map((yield* coordinator.liveWorkers).map(worker => [worker.id, worker]))

      return hosts.map(({ id, name }): HostToolsReport => {
        const known = kept.get(id)
        const worker = live.get(id)
        const why = worker === undefined ? waitingFor('offline', 'It is not connected. Its tools are read when it joins.') : (waiting.get(id)?.why ?? null)
        return {
          host: id,
          name,
          checkedAt: known?.at ?? null,
          checking: checking.has(id),
          // An offline machine's old reason is not why it waits now, and a machine back online waits for nothing until asked.
          waiting: worker !== undefined && why?.cause === 'offline' ? null : why,
          tools:
            known === undefined
              ? []
              : HostTools.judged({
                  readings: known.tools,
                  here: own?.tools ?? [],
                  hereName: options.hereName,
                  steps: known.steps,
                  freeDiskBytes: worker?.reading?.freeDiskBytes ?? known.freeDiskBytes,
                }),
        }
      })
    }),
  }
})

export const HostToolChecks = { make, staleAfterMs }
