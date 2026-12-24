import { Host } from '@notrecode/host'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { agentExternalHandover, runsHandedOver, runsHandover, runsTakeOver } from '@notrecode/runtime-contracts/run-handover'
import { type Cause, Deferred, Effect, FileSystem, Option, Path, Ref, Schedule, Schema, type Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { reach } from '../reach.ts'
import { served } from '../served.ts'
import { sharedServerSlots } from './attach.ts'
import { buildKey, relationOf } from './build-id.ts'
import type { ServerFile, SlotPaths } from './slot.ts'

/**
 * An older shared server hands its runs to the `notre serve` that replaced its build (plans/03-harness.md "Progressive
 * takeover"). The newer server asks (`server.handover`, held until there is something to say) and the older one lets go:
 * a CLI turn moves at once, its CLI staying under its keeper; any other run finishes the step it is in. Each run keeps its
 * row and its key and only its lease moves, so a run is driven by one server at a time and no message starts twice. The
 * older server names every run once its lease is free, and the newer one drives exactly those (`runs.takeOver`). A run
 * that depends on a plugin the newer server does not load (a project's own), or whose project has settings that server
 * does not apply, stays and ends where it is.
 *
 * The older server decides who may ask: only the live holder of this home's serve lock, with a strictly newer build. A
 * source checkout has no build time, so it takes nothing. When that server is gone the older one drives its runs again.
 */

/** The asking server: its pid, its plugins as `id@version`, and the run kinds it continues although a plugin is gone. */
const Taker = Schema.Struct({ pid: Schema.Int, plugins: Schema.Array(Schema.String), repins: Schema.Array(Schema.String) })
type Taker = typeof Taker.Type

const sameTaker = Schema.toEquivalence(Taker)

export const HandOverInput = Schema.Struct({ after: Schema.Int, taker: Taker })
type HandOverInput = typeof HandOverInput.Type

/** The runs let go of past `after`, and the `after` of the next call. */
export const HandOverAnswer = Schema.Struct({ runIds: Schema.Array(Schema.String), next: Schema.Int })
type HandOverAnswer = typeof HandOverAnswer.Type

class HandOverRefused extends Schema.TaggedError<HandOverRefused>()('HandOverRefused', {
  message: Schema.String,
  hint: Schema.String,
  /** The home's server is still starting, so who it is is not known yet: the same request may be accepted in a moment. */
  booting: Schema.Boolean,
}) {}

/** One hosted project, as far as a hand-over needs it. */
export interface HostedKernel {
  readonly project: string
  readonly kernel: KernelShape
  readonly scope: Scope.Scope
}

/** What it takes to learn who holds the home: its lock file, and the process table for the pid in it. */
type HolderServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

export interface HandOver {
  /** `server.handover`: starts handing over when a newer server asks, then answers the runs let go of past `after`. */
  readonly ask: (input: HandOverInput) => Effect.Effect<HandOverAnswer, HandOverRefused, HolderServices>
  /** The daemon's maintenance tick: hands over what started since, or takes everything back once the newer server is gone. */
  readonly tick: Effect.Effect<void, never, HolderServices>
  /** Answers every held call, so a call that waits for a run never holds the daemon's exit. */
  readonly end: Effect.Effect<void>
}

/** How long one read of a project's list is held: a held call keeps its kernel generation loaded, so it is made again. */
const heldFor = '30 seconds'

type Phase =
  | { readonly _tag: 'Off' }
  /** `over` ends with this hand-over, and every call held for it with it. */
  | { readonly _tag: 'Handing'; readonly over: Deferred.Deferred<void>; readonly taker: Taker }
  /** The newer server is gone, and a turn told to detach before that has not closed yet. */
  | { readonly _tag: 'TakingBack' }

export const makeHandOver = Effect.fn('shared server hand-over make')(function* (options: {
  readonly home: string
  readonly build: string
  readonly hosted: Effect.Effect<ReadonlyArray<HostedKernel>>
}) {
  const phase = yield* Ref.make<Phase>({ _tag: 'Off' })
  /** One at a time: a newer server that asks while this one takes its runs back starts a hand-over of its own after it. */
  const lock = yield* Semaphore.make(1)
  const asked = yield* Ref.make(false)
  const ended = yield* Deferred.make<void>()
  /** Every run let go of, in order: a caller's position in it is the version it has seen. */
  const letGo = yield* SubscriptionRef.make<ReadonlyArray<string>>([])
  /** Runs to drive here again: taken back or let go of after that, asked for on each tick until their lease is free. */
  const wanted = yield* Ref.make<ReadonlySet<string>>(new Set())
  /** The projects whose list is being followed, and how far each was read: a list whose read failed goes on from there. */
  const following = new WeakSet<KernelShape>()
  const readTo = new WeakMap<KernelShape, number>()
  /** The kernel that drove each run: its project's plugins drive it again when it comes back. */
  const droveBy = new Map<string, KernelShape>()

  /** Who holds the home: a server that may take the runs, one that may not, or nobody. */
  const holder = Effect.gen(function* () {
    if (!(yield* served.heldLive(options.home))) return 'nobody' as const
    const pid = yield* served.holder(options.home)
    const record = yield* served.recorded(options.home)
    // A server that is still booting holds the lock before it writes its record.
    if (Option.isNone(pid) || Option.isNone(record) || record.value.pid !== pid.value) return 'booting' as const
    const newer = !record.value.safe && relationOf({ mine: options.build, theirs: record.value.build }) === 'newer'

    return newer ? ('newer' as const) : ('other' as const)
  }).pipe(Effect.orElseSucceed(() => 'booting' as const))

  const failed = (what: string, project: string) =>
    Effect.catchCause((cause: Parameters<typeof Effect.logWarning>[0]) =>
      Effect.logWarning(`shared server: could not ${what} in ${project}; its runs stay with this server until its next try`, cause),
    )

  /** Follows one project's list for as long as the project is loaded; a read that fails is tried again on the next tick. */
  const follow = (entry: HostedKernel) =>
    Effect.gen(function* () {
      while (true) {
        const read = yield* entry.kernel.invoke(runsHandedOver, { after: readTo.get(entry.kernel) ?? 0 }).pipe(Effect.timeoutOption(heldFor))
        if (Option.isNone(read)) continue
        readTo.set(entry.kernel, read.value.next)
        for (const runId of read.value.runIds) droveBy.set(runId, entry.kernel)
        yield* SubscriptionRef.update(letGo, all => [...all, ...read.value.runIds])
        // A step that ended after the newer server was gone: nobody else is told of its run, so this server drives it.
        if ((yield* Ref.get(phase))._tag !== 'Handing') yield* Ref.update(wanted, runs => new Set([...runs, ...read.value.runIds]))
      }
    }).pipe(failed('read the runs it let go of', entry.project), Effect.ensuring(Effect.sync(() => following.delete(entry.kernel))))

  /** Follows every hosted project that is not followed yet, or whose read failed since. */
  const followAll = Effect.gen(function* () {
    const hosted = yield* options.hosted
    yield* Effect.forEach(
      hosted.filter(({ kernel }) => !following.has(kernel)),
      entry =>
        Effect.suspend(() => {
          following.add(entry.kernel)
          return Effect.forkIn(follow(entry), entry.scope)
        }),
      { discard: true },
    )
  })

  /** Every hosted project lets go of its runs; asked again on each tick, which finds what started or loaded since. */
  const handAll = Effect.fn('shared server hand all')(function* (taker: Taker) {
    yield* followAll
    const hosted = yield* options.hosted
    // The CLI turns first: a drive that ends while its keeper is not marked stops the CLI.
    const detached = new Set<string>()
    for (const { kernel } of hosted) {
      const marked = yield* kernel
        .invoke(agentExternalHandover, {})
        .pipe(Effect.orElseSucceed((): typeof agentExternalHandover.output.Type => ({ runIds: [] })))
      for (const runId of marked.runIds) detached.add(runId)
    }
    yield* Effect.forEach(
      hosted,
      ({ kernel, project }) =>
        Effect.gen(function* () {
          const { staying } = yield* kernel.invoke(runsHandover, { detached: [...detached], taker })
          if (staying.length === 0) return
          // Marked with the others above, but this server goes on with them: stopping one must stop its CLI.
          yield* kernel.invoke(agentExternalHandover, { takeBack: true, runIds: staying }).pipe(Effect.ignore)
        }).pipe(failed('hand the runs over', project)),
      { discard: true },
    )
  })

  /**
   * The newer server is gone: what it was given is driven here again, once the lease it may still hold lapsed. The runs
   * stop leaving first. The CLI marks go last, once every turn told to detach has closed: one that closes unmarked stops
   * its CLI. Until then each tick comes back here.
   */
  const takeBack = Effect.gen(function* () {
    const before = yield* Ref.getAndSet(phase, { _tag: 'TakingBack' })
    if (before._tag === 'Handing') {
      yield* Deferred.succeed(before.over, undefined)
      yield* Ref.update(wanted, runs => new Set([...runs, ...SubscriptionRef.getUnsafe(letGo)]))
      yield* Effect.logInfo('shared server: the newer server is gone; this one drives its runs again')
    }
    const hosted = yield* options.hosted
    const closed = yield* Effect.forEach(hosted, ({ kernel, project }) =>
      kernel.invoke(runsHandover, { takeBack: true }).pipe(
        Effect.map(answer => answer.runIds.length === 0),
        // No runs plugin, no runs.
        Effect.catchTag('ResolutionError', () => Effect.succeed(true)),
        Effect.catchCause(cause =>
          Effect.as(Effect.logWarning(`shared server: could not take the runs back in ${project}; it tries again on its next check`, cause), false),
        ),
      ),
    )
    if (closed.includes(false)) return
    yield* Effect.forEach(hosted, ({ kernel }) => kernel.invoke(agentExternalHandover, { takeBack: true }).pipe(Effect.ignore), { discard: true })
    yield* Ref.set(phase, { _tag: 'Off' })
  })

  const retake = Effect.gen(function* () {
    const runIds = [...(yield* Ref.getAndSet(wanted, new Set()))]
    if (runIds.length === 0) return
    const hosted = yield* options.hosted
    // A run whose project unloaded since is the next server's to recover, like any run of a project nobody has open.
    const left = yield* Effect.forEach(hosted, ({ kernel, project }) => {
      const mine = runIds.filter(runId => droveBy.get(runId) === kernel)

      return kernel.invoke(runsTakeOver, { runIds: mine }).pipe(
        Effect.map(answer => answer.leased),
        Effect.catchCause(cause =>
          Effect.as(Effect.logWarning(`shared server: could not drive the runs it took back in ${project}; it tries again`, cause), mine),
        ),
      )
    })
    yield* Ref.update(wanted, runs => new Set([...runs, ...left.flat()]))
  })

  const tick = Effect.gen(function* () {
    // Once asked, for good: a step that began before the newer server went may still end long after.
    if (yield* Ref.get(asked)) yield* followAll
    const at = yield* Ref.get(phase)
    if (at._tag === 'Handing') {
      const now = yield* holder
      if (now === 'newer') return yield* handAll(at.taker)
      // A server that boots in its place asks for itself, or is refused once it is known.
      if (now === 'booting') return
    }
    if (at._tag !== 'Off') yield* takeBack
    yield* retake
  }).pipe(lock.withPermit)

  /** Starts a hand-over, or joins the one under way; answers what ends it. */
  const begin = (taker: Taker) =>
    Effect.gen(function* () {
      const now = yield* holder
      if (now !== 'newer')
        return yield* new HandOverRefused({
          message: 'this shared server hands its runs only to the `notre serve` of this home, on a newer build',
          hint:
            now === 'booting'
              ? 'The server of this home is still starting; ask again in a moment.'
              : 'Run `notre serve --restart` with the newer build; it asks for the runs itself.',
          booting: now === 'booting',
        })
      const at = yield* Ref.get(phase)
      // A server that loads something else than the last one that asked can drive other runs.
      if (at._tag === 'Handing' && sameTaker(at.taker, taker)) return at.over
      const over = at._tag === 'Handing' ? at.over : yield* Deferred.make<void>()
      yield* Ref.set(phase, { _tag: 'Handing', over, taker })
      if (at._tag !== 'Handing') {
        yield* Ref.set(asked, true)
        yield* Ref.set(wanted, new Set())
        yield* Effect.logInfo('shared server: handing its runs to the newer server')
      }
      yield* handAll(taker)

      return over
    }).pipe(lock.withPermit)

  const ask = ({ after, taker }: HandOverInput) =>
    Effect.gen(function* () {
      const over = yield* begin(taker)
      const grown = SubscriptionRef.changes(letGo).pipe(
        Stream.filter(all => all.length > after),
        Stream.runHead,
      )
      const nothingMore = Effect.raceFirst(Deferred.await(ended), Deferred.await(over))
      const all = Option.getOrElse(yield* Effect.raceFirst(grown, Effect.as(nothingMore, Option.none())), (): ReadonlyArray<string> => [])

      return { runIds: all.slice(after), next: Math.max(after, all.length) }
    })

  return { ask, tick, end: Effect.asVoid(Deferred.succeed(ended, undefined)) } satisfies HandOver
})

/** This server, and what it loads as a run's plan names it: read for each request, since a reload changes it. */
const takerOf = (options: { readonly kernel: KernelShape; readonly pid: number }) =>
  Effect.gen(function* () {
    const { kernel, pid } = options
    const pin = yield* Effect.acquireRelease(kernel.pin, held => held.release)
    const { repins = [] } = yield* kernel.invoke(runsTakeOver, { runIds: [] })

    return { pid, plugins: pin.plugins, repins } satisfies Taker
  }).pipe(Effect.scoped)

/**
 * Follows one older shared server until it is gone or refuses: each run it names is driven here from then on. Anything
 * else is asked again from the same place, because the older server goes on letting go of runs: a server that is still
 * booting, an answer that did not arrive, a list of its own it could not read, or runs that could not be taken this time.
 */
export const takeFrom = (options: {
  readonly kernel: KernelShape
  readonly paths: SlotPaths
  readonly server: ServerFile
  readonly draining: Ref.Ref<boolean>
}) =>
  Effect.gen(function* () {
    const host = yield* Host
    const token = yield* sharedServerSlots.tokenOf(options.paths)
    if (Option.isNone(token)) return
    const target = { url: options.server.url, token: token.value }
    let after = 0
    let warned = false
    const missed = (cause: Cause.Cause<unknown>) =>
      Effect.suspend(() => {
        if (warned) return Effect.void
        warned = true
        return Effect.logWarning(`serve: could not take runs from the older shared server (pid ${String(options.server.pid)}); it keeps trying`, cause)
      })
    const take = (named: HandOverAnswer) =>
      Effect.gen(function* () {
        // A server that handed its own port over takes nothing; its successor asks from the start and is told the same runs.
        yield* Ref.get(options.draining).pipe(Effect.repeat({ until: handedOff => !handedOff, schedule: Schedule.spaced('200 millis') }))
        yield* options.kernel.invoke(runsTakeOver, { runIds: named.runIds })
        const grew = named.next > after
        after = named.next
        warned = false

        return grew
      }).pipe(Effect.catchCause(cause => Effect.as(missed(cause), false)))
    while (true) {
      const taker = yield* takerOf({ kernel: options.kernel, pid: host.pid }).pipe(
        Effect.map(Option.some),
        Effect.catchCause(cause => Effect.as(missed(cause), Option.none<Taker>())),
      )
      if (Option.isNone(taker)) {
        if (!(yield* host.isAlive(options.server.pid))) return
        yield* Effect.sleep('1 second')
        continue
      }
      const answered = yield* sharedServerSlots.daemonCall({ target, operation: 'server.handover', input: { after, taker: taker.value } })
      if (answered.status === 0) {
        if (!(yield* host.isAlive(options.server.pid))) return
        // What answers there cannot show that it is that server, now or later: a build older than the proof, or another program.
        if ((yield* reach.state(target.url, target.token)) === 'unproven') return
      }
      // Refused for good, or a build that knows no hand-over: its runs are the recovery's, once their leases lapse.
      if (answered.status >= 400 && answered.status < 500) return
      const named = answered.status === 200 ? Schema.decodeUnknownOption(HandOverAnswer)(answered.body) : Option.none<HandOverAnswer>()
      if (Option.isSome(named) && (yield* take(named.value))) continue
      yield* Effect.sleep('1 second')
    }
  }).pipe(
    Effect.catchCause(cause =>
      Effect.logWarning(
        `serve: stopped taking runs from the older shared server (pid ${String(options.server.pid)}); the ones it lets go of are recovered later`,
        cause,
      ),
    ),
  )

/** The newer server's side: asks every older shared server of this home for its runs. Nothing without the runs plugin. */
export const takeFromOlderServers = (options: { readonly home: string; readonly kernel: KernelShape; readonly draining: Ref.Ref<boolean> }) =>
  Effect.gen(function* () {
    // Asked with no run first: a server that cannot drive runs must not make another one let go of them.
    const able = yield* options.kernel.invoke(runsTakeOver, { runIds: [] }).pipe(Effect.option)
    if (Option.isNone(able)) return
    const build = yield* buildKey
    const slots = yield* sharedServerSlots.allSlots(options.home)
    yield* Effect.forEach(
      slots.filter(({ server }) => relationOf({ mine: build, theirs: server.build }) === 'older'),
      ({ paths, server }) => takeFrom({ kernel: options.kernel, paths, server, draining: options.draining }),
      { concurrency: 'unbounded', discard: true },
    )
  }).pipe(Effect.withSpan('serve take runs over'))
