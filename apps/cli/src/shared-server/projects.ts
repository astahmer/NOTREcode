import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Runtime, type RuntimeShape } from '@notrecode/runtime'
import { layerStaticTokens, makeTransportApp } from '@notrecode/transport'
import type { MountedApp } from '@notrecode/transport/http-mount'
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stdio,
  Stream,
  type SubscriptionRef,
  Terminal,
} from 'effect'
import { type PlatformServices, cliRuntimeLayer } from '../profile.ts'
import { databaseHold } from '../database-hold.ts'
import { served } from '../served.ts'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { loadScriptedModel } from '@notrecode/runtime/scripted'
import { SharedServerEnvironment, type SessionRegistryShape } from './sessions.ts'
import type { HostedKernel } from './handover.ts'
import { type ProjectRuntimeInfo, type SharedServerHost, SharedServerRefused, sharedServerExposure, sharedServerPlugin } from './server-plugin.ts'

/** Why the daemon will not boot a project: over its cap, or the runtime failed to boot (with the reason to show). */
export class ProjectRefused extends Schema.TaggedError<ProjectRefused>()('ProjectRefused', {
  reason: Schema.Literals(['over-cap', 'boot-failed', 'not-hosted', 'invalid-project']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A file a project runtime read at boot, with the stat that says it changed since. */
interface ConfigStamp {
  readonly file: string
  readonly stamp: string
}

/** One booted project: its own kernel, generations, plugin host, trust and SQLite connection, and the app that serves them. */
interface Entry {
  readonly project: string
  readonly scope: Scope.Closeable
  readonly kernel: KernelShape
  readonly runtime: RuntimeShape
  readonly app: MountedApp
  /** When the runtime booted, so `notre server status` shows it and a config changed since is attributable. */
  readonly loadedAt: number
  /** The config files it read at boot (home config, project config, `NOTRECODE_SCRIPTED_MODEL`), stamped. */
  readonly config: ReadonlyArray<ConfigStamp>
  /** Requests and connections using this entry right now: a reloaded entry closes only once this reaches zero. */
  readonly inFlight: Ref.Ref<number>
  readonly retired: Ref.Ref<boolean>
  /** Completed when the last of them ends, so a reload retires the old entry after it stopped serving. */
  readonly drained: Deferred.Deferred<void>
}

/**
 * `path:mtime:size`, or `path:-` when absent: the same stamp `exposedManifest` uses, so both agree what "changed" means.
 * An unreadable file is expected absence, which `Effect.option` answers; a defect while stamping is not, and surfaces.
 */
const stampOf = Effect.fn('stamp of')(function* (file: string): Effect.fn.Return<string, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(file).pipe(Effect.option)

  if (Option.isNone(info)) return `${file}:-`
  const at = Option.getOrElse(
    Option.map(info.value.mtime, date => date.getTime()),
    () => 0,
  )
  return `${file}:${at}:${String(info.value.size)}`
})

/** The files one project runtime reads at boot and would pick up on a reload, stamped. */
const configStamps = Effect.fn('config stamps')(function* (options: {
  readonly home: string
  readonly project: string
  readonly scriptedModelFile: string | undefined
}) {
  const path = yield* Path.Path
  const files = [
    path.join(options.home, 'config.json'),
    path.join(options.project, '.notrecode', 'config.json'),
    ...(options.scriptedModelFile === undefined ? [] : [options.scriptedModelFile]),
  ]
  const stamps = yield* Effect.forEach(files, file => Effect.map(stampOf(file), stamp => ({ file, stamp })), { concurrency: 4 })

  return stamps.filter((entry, index) => files.indexOf(entry.file) === index)
})

/** A project a caller may now use: `release` when the connection that acquired it ends. */
interface ProjectRuntimeHandle {
  readonly project: string
  readonly kernel: KernelShape
  readonly runtime: RuntimeShape
  readonly app: MountedApp
  /** The entry behind the handle: a reload retires it only after every handle it handed out was released. */
  readonly inFlight: Ref.Ref<number>
  readonly retired: Ref.Ref<boolean>
  readonly drained: Deferred.Deferred<void>
}

interface Usage {
  readonly connections: number
  readonly lastUsedAt: number
}

/** What booting a project runtime needs: the platform services the runtime layer builds with. */
export type ProjectRuntimeServices = PlatformServices | Stdio.Stdio | Terminal.Terminal

export interface ProjectRuntimesShape {
  /** Boots the project on first use, one boot under concurrent asks; the caller must `release` when its connection ends. */
  readonly acquire: (project: string) => Effect.Effect<ProjectRuntimeHandle, ProjectRefused, ProjectRuntimeServices>
  readonly release: (handle: ProjectRuntimeHandle) => Effect.Effect<void>
  readonly list: Effect.Effect<ReadonlyArray<ProjectRuntimeInfo>>
  /** The projects this daemon hosts, plus the ones it is booting right now (a boot in flight is work it must not abandon). */
  readonly loaded: Effect.Effect<ReadonlyArray<string>>
  /** The kernels this daemon hosts now, each with the scope that ends when its project unloads. */
  readonly hosted: Effect.Effect<ReadonlyArray<HostedKernel>>
  /** Closes one project runtime; the next attach boots it again. */
  readonly unload: (project: string) => Effect.Effect<void, ProjectRefused, ProjectRuntimeServices>
  /** Closes and boots it again from disk, after the project went idle (or at once with `now`: it interrupts its runs). */
  readonly reload: (project: string, options: { readonly now: boolean }) => Effect.Effect<void, ProjectRefused, ProjectRuntimeServices>
  /** Closes every project that is idle and drives no run; called by the daemon's maintenance tick. */
  readonly unloadIdle: Effect.Effect<void, never, ProjectRuntimeServices>
}

export interface ProjectRuntimesOptions {
  readonly pid: number
  readonly build: string
  /** The slot token every project runtime accepts; it speaks for the installation's participant, scoped to that project. */
  readonly token: string
  readonly maxProjects: number
  readonly projectIdleMs: number
  readonly graceMs: number
  readonly draining: SubscriptionRef.SubscriptionRef<boolean>
  readonly sessions: SessionRegistryShape
  /** The installation home, so each project's config file can be watched for changes since it loaded. */
  readonly home: string
  /** `NOTRECODE_SCRIPTED_MODEL` from the daemon's environment: read again on every project boot, so a reload applies an edit. */
  readonly scriptedModelFile: string | undefined
  /** Stops the daemon taking new sessions (writes the slot's `draining` file): `server.drain`. */
  readonly drain: Effect.Effect<void>
}

/** What `runs.driving` answers: the runs this runtime holds a live lease on. */
const DrivingRuns = Schema.Struct({ runIds: Schema.Array(Schema.String) })

/** What `runs.list` answers, as far as the daemon asks: whether one is there. */
const ListedRuns = Schema.Array(Schema.Unknown)

/**
 * The runs plugin's two reads, by id. The daemon decides whether a project may unload, and it must not import the runs
 * plugin to ask: `@notrecode/runtime` depends on every plugin, so a plugin specifier here closes a cycle and a daemon
 * shipped without `runs` could not boot. A shape this module does not know is a failed read, which counts as busy.
 */
const readRuns = <A>(options: {
  readonly kernel: KernelShape
  readonly operationId: string
  readonly input: unknown
  readonly output: Schema.Codec<A, unknown>
}) => options.kernel.invokeEncoded(options.operationId, options.input).pipe(Effect.flatMap(output => Schema.decodeUnknownEffect(options.output)(output)))

/**
 * Why a project must stay loaded although idle (`undefined` when it may unload): a run this runtime drives right now, or
 * one of its runs waiting for an approval or a question. Reads that fail count as busy: an unreadable journal is no proof
 * that nothing runs. The approval read is scoped to the project, so another project's wait does not hold this one.
 */
export const blockingReason = Effect.fn('blocking reason')(function* (options: {
  readonly kernel: KernelShape
  readonly project: string
}): Effect.fn.Return<string | undefined> {
  const driving = yield* Effect.result(readRuns({ kernel: options.kernel, operationId: 'runs.driving', input: {}, output: DrivingRuns }))
  if (driving._tag === 'Failure') return 'its driving runs cannot be read'
  if (driving.success.runIds.length > 0) return `it drives run ${driving.success.runIds[0]}`
  const waiting = yield* Effect.result(
    readRuns({
      kernel: options.kernel,
      operationId: 'runs.list',
      input: { states: ['waitingApproval'], project: options.project, limit: 1 },
      output: ListedRuns,
    }),
  )

  if (waiting._tag === 'Failure') return 'its waiting permission requests cannot be read'
  return waiting.success.length === 0 ? undefined : 'a run waits for a permission request'
})

const idlePollInterval = '200 millis'

/**
 * The daemon's project registry: one runtime per project in this process, booted lazily on first attach, unloaded when
 * idle. Two connections that ask for the same project at once share one boot (`Semaphore` per project, looked up or
 * created atomically); a project is never unloaded while it drives a run, waits on an approval or holds a session
 * (plans/03-harness.md "Shared kernel for terminal sessions", opencode `:1177`).
 */
export const makeProjectRuntimes = Effect.fn('project runtimes make')(function* (
  options: ProjectRuntimesOptions,
): Effect.fn.Return<ProjectRuntimesShape, never, Scope.Scope | ProjectRuntimeServices> {
  const entries = yield* Ref.make<ReadonlyMap<string, Entry>>(new Map())
  /**
   * The projects whose first boot is in flight. A boot registers its entry only when it succeeds, so without this set
   * the daemon reads itself as empty while it boots the project the attach asked for, and its idle window can end the
   * process under that attach (a slow machine made the boot longer than the window: a `1001` on the terminal).
   */
  const booting = yield* Ref.make<ReadonlySet<string>>(new Set())
  const usage = yield* Ref.make<ReadonlyMap<string, Usage>>(new Map())
  const bootLocks = yield* Ref.make<ReadonlyMap<string, Semaphore.Semaphore>>(new Map())
  // Register the project group before the HTTP server. On slot loss the server must close attached
  // requests and release their handles before any project they booted loses its runtime.
  const daemonScope = yield* Scope.fork(yield* Effect.scope)
  /** The daemon's own services, so the plugin (built without requirements) can reload and unload through them. */
  const daemonServices = yield* Effect.context<ProjectRuntimeServices>()
  const inDaemon = <A, E>(effect: Effect.Effect<A, E, ProjectRuntimeServices>) => Effect.provideContext(effect, daemonServices)

  const lockFor = (project: string) =>
    Effect.gen(function* () {
      const candidate = yield* Semaphore.make(1)
      const locks = yield* Ref.modify(bootLocks, current => {
        const existing = current.get(project)
        if (existing !== undefined) return [existing, current] as const
        const next = new Map(current).set(project, candidate)
        return [candidate, next] as const
      })

      return locks
    })

  const touch = (project: string) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      yield* Ref.update(usage, current => new Map(current).set(project, { connections: (current.get(project)?.connections ?? 0) + 1, lastUsedAt: at }))
    })

  const forget = (project: string) =>
    Effect.gen(function* () {
      yield* Ref.update(entries, current => {
        const next = new Map(current)
        next.delete(project)
        return next
      })
      yield* Ref.update(usage, current => {
        const next = new Map(current)
        next.delete(project)
        return next
      })
    })

  const closeEntry = (entry: Entry) =>
    Effect.gen(function* () {
      yield* forget(entry.project)
      yield* Scope.close(entry.scope, Exit.void)
      yield* Effect.logInfo(`shared server: unloaded ${entry.project}`)
    })

  /**
   * Whether the project runs work the daemon must not cut: a live run lease (`runs.driving`), or one of its runs
   * waiting for an approval (it parked, so it holds no lease). Reads that fail count as busy: an unreadable journal is
   * no proof that nothing runs.
   */
  const busyWith = (project: string) =>
    Effect.gen(function* () {
      const entry = (yield* Ref.get(entries)).get(project)
      if (entry === undefined) return undefined
      return yield* blockingReason({ kernel: entry.kernel, project })
    })

  /**
   * Nothing to interrupt: no session and no run. A reload caller holds its own connection to the project it reloads,
   * so connections do not count here the way they do for an idle unload.
   */
  const isInterruptible = (project: string) =>
    Effect.gen(function* () {
      if (options.sessions.count(project) > 0) return false
      return (yield* busyWith(project)) === undefined
    })

  const isIdle = (project: string) =>
    Effect.gen(function* () {
      const used = (yield* Ref.get(usage)).get(project)
      if (used === undefined || used.connections > 0) return false
      return yield* isInterruptible(project)
    })

  const waitIdle = (project: string) =>
    Stream.tick(idlePollInterval).pipe(
      Stream.mapEffect(() => isInterruptible(project)),
      Stream.takeUntil(idle => idle),
      Stream.runDrain,
    )

  const boot = (project: string): Effect.Effect<Entry, ProjectRefused, PlatformServices | Stdio.Stdio | Terminal.Terminal> =>
    Effect.gen(function* () {
      const plugin = sharedServerPlugin({ project, sessions: options.sessions, host })
      const scope = yield* Scope.fork(daemonScope)
      // Read per boot, not at daemon start: `notre server reload <project>` is the one action that applies an edited script.
      const scripted = yield* loadScriptedModel.pipe(
        Effect.catchTag('ScriptedModelInvalid', error =>
          Effect.andThen(Effect.logWarning(`shared server: ${error.message} (${error.hint}); booting ${project} without a script`), Effect.succeed(undefined)),
        ),
      )
      const serveIsLive = served.heldLive(options.home)
      const runtimeLayer = yield* cliRuntimeLayer({
        project,
        pluginLoad: 'config',
        mode: 'local',
        // The daemon is not `notre serve`: behind a live one it would adopt that server's runs on its own plugin set.
        recoverRuns: !(yield* serveIsLive),
        // The project's own kernel answers `shell.environment` per thread (the tools plugin reads the sessions this boot
        // provides below): the daemon serves many terminals at once.
        plugins: [plugin],
        scripted,
      })
      const layer = runtimeLayer.pipe(
        Layer.provideMerge(
          Layer.succeed(SharedServerEnvironment, {
            envFor: options.sessions.envFor,
            projectEnv: options.sessions.projectEnv,
          }),
        ),
        // A server: short commands on this home leave their runs to it. The database's log is `notre serve`'s to copy while one runs.
        Layer.provide(
          Layer.succeed(HostLifetime, { takesRuns: true, besideServer: Effect.provideContext(serveIsLive, yield* Effect.context<PlatformServices>()) }),
        ),
      )
      // The daemon is no `notre serve` either: beside a live one it leaves the database's shape alone.
      const held = yield* databaseHold.beside(project)
      const context = yield* Layer.buildWithScope(layer, scope).pipe(
        databaseHold.under(held),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
      yield* databaseHold.refuse(held).pipe(Effect.onError(() => Scope.close(scope, Exit.void)))
      const kernel = Context.get(context, Kernel)
      const runtime = Context.get(context, Runtime)
      // Serve only once boot recovery finished: a client that attaches first would read pre-recovery runs as stranded.
      yield* runtime.recovery.pipe(
        Effect.catchCause(cause =>
          Effect.logWarning(`shared server: boot recovery of ${project} failed; runs it left stay stranded until the next boot`, cause),
        ),
      )
      // The slot token is the person at this keyboard: minted per daemon boot into the home's slot (mode 0600) and handed
      // only to terminals here, so its calls carry the owner's standing, as a call in the terminal's own process does. Without
      // it the transport roots the caller at a session that is not the owner, and every owner-only unit refuses it.
      const tokens = new Map([[options.token, { participant: runtime.config.participant, scope: { project } as const, owner: true }]])
      const app = yield* makeTransportApp({ expose: sharedServerExposure, health: false }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(tokens)),
      )
      // One line per boot: a concurrent first attach must produce exactly one (single-flight), and it is what a
      // terminal's `server.log` explains when a project takes long to come up.
      const generation = yield* kernel.generation
      yield* Effect.logInfo(`shared server: booted ${project} (generation ${generation.id})`)

      return {
        project,
        scope,
        kernel,
        runtime,
        app,
        loadedAt: yield* Clock.currentTimeMillis,
        config: yield* configStamps({ home: options.home, project, scriptedModelFile: options.scriptedModelFile }),
        inFlight: yield* Ref.make(0),
        retired: yield* Ref.make(false),
        drained: yield* Deferred.make<void>(),
      } satisfies Entry
    }).pipe(
      Effect.catchCause(cause =>
        Effect.fail(
          new ProjectRefused({
            reason: 'boot-failed',
            message: `the shared server could not boot ${project}: ${String(cause)}`,
            hint: `Run \`notre\` in ${project} to see the configuration error, or set cli.sharedServer off to run in-process.`,
          }),
        ),
      ),
    )

  /** `boot`, marked in flight for as long as it runs, whatever it ends with. */
  const bootTracked = (project: string) =>
    Ref.update(booting, current => new Set(current).add(project)).pipe(
      Effect.andThen(boot(project)),
      Effect.ensuring(
        Ref.update(booting, current => {
          const next = new Set(current)
          next.delete(project)
          return next
        }),
      ),
    )

  /**
   * One more request or connection on this entry. A reloaded entry keeps serving until the last of them ends, so a
   * terminal that was attached when the reload started never sees its project disappear.
   */
  const inUse = (entry: ProjectRuntimeHandle) => Effect.asVoid(Ref.update(entry.inFlight, count => count + 1))

  /** One fewer; the drain resolves at zero, which is what retires an entry a reload replaced. */
  const ended = (handle: ProjectRuntimeHandle) =>
    Effect.gen(function* () {
      const left = yield* Ref.updateAndGet(handle.inFlight, count => Math.max(0, count - 1))
      if (left === 0 && (yield* Ref.get(handle.retired))) yield* Deferred.succeed(handle.drained, undefined)
    })

  const acquire = (project: string) =>
    Effect.gen(function* () {
      const lock = yield* lockFor(project)
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const again = (yield* Ref.get(entries)).get(project)
          if (again !== undefined) {
            yield* touch(project)
            yield* inUse(again)
            return again satisfies ProjectRuntimeHandle
          }
          const loaded = yield* Ref.get(entries)
          if (loaded.size >= options.maxProjects)
            return yield* new ProjectRefused({
              reason: 'over-cap',
              message: `the shared server already hosts ${loaded.size} projects, its limit`,
              hint: `Unload one with \`notre server unload <path>\`, or raise cli.sharedServerMaxProjects.`,
            })
          const entry = yield* bootTracked(project)
          yield* Ref.update(entries, current => new Map(current).set(project, entry))
          yield* touch(project)
          yield* inUse(entry)

          return entry satisfies ProjectRuntimeHandle
        }),
      )
    })

  const release = (handle: ProjectRuntimeHandle) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      yield* Ref.update(usage, current =>
        Option.match(Option.fromUndefinedOr(current.get(handle.project)), {
          onNone: () => current,
          onSome: used => new Map(current).set(handle.project, { connections: Math.max(0, used.connections - 1), lastUsedAt: at }),
        }),
      )
      yield* ended(handle)
    })

  const describe = (entry: Entry) =>
    Effect.gen(function* () {
      const used = (yield* Ref.get(usage)).get(entry.project)
      const info = yield* entry.runtime.info
      const generation = yield* entry.kernel.generation
      const driving = yield* Effect.result(readRuns({ kernel: entry.kernel, operationId: 'runs.driving', input: {}, output: DrivingRuns }))
      // Only stats: what changed since the boot is a hint, and a failed stat counts as "may have changed" for its file.
      const current = yield* configStamps({ home: options.home, project: entry.project, scriptedModelFile: options.scriptedModelFile })

      const changed = entry.config.filter(before => !current.some(now => now.file === before.file && now.stamp === before.stamp)).map(before => before.file)
      return {
        project: entry.project,
        connections: used?.connections ?? 0,
        sessions: options.sessions.count(entry.project),
        driving: driving._tag === 'Success' ? driving.success.runIds : [],
        generation: generation.id,
        pendingRestart: info.pendingRestart.map(pending => pending.key),
        loadedAt: entry.loadedAt,
        changedConfig: changed,
        lastUsedAt: used?.lastUsedAt ?? 0,
      } satisfies ProjectRuntimeInfo
    })

  // The daemon's own services: `describe` stats the config files, so its caller never has to supply FileSystem/Path.
  const list = Effect.flatMap(Ref.get(entries), current => inDaemon(Effect.forEach([...current.values()], describe, { concurrency: 'unbounded' })))
  // A project being booted counts: the daemon must not read itself as empty while it answers an attach.
  const loaded = Effect.gen(function* () {
    const hosted = yield* Ref.get(entries)
    const inFlight = yield* Ref.get(booting)

    return [...new Set([...hosted.keys(), ...inFlight])]
  })

  const hosted = Effect.map(Ref.get(entries), current => [...current.values()])

  const unload = (project: string) =>
    Effect.gen(function* () {
      const entry = (yield* Ref.get(entries)).get(project)
      if (entry === undefined)
        return yield* new ProjectRefused({
          reason: 'not-hosted',
          message: `the shared server does not host ${project}`,
          hint: 'Attach to it first, from that folder.',
        })
      yield* closeEntry(entry)
    })

  /**
   * Closes an entry once nothing uses it any more: `notre server reload` replaces the map first and drains what the old
   * entry still serves, so a request or terminal that was attached when the reload started is never left without a
   * runtime (AGENTS.md architecture rule 6: make before break).
   */
  const retire = (entry: Entry) =>
    Effect.gen(function* () {
      yield* Deferred.await(entry.drained)
      yield* Scope.close(entry.scope, Exit.void)
      yield* Effect.logInfo(`shared server: retired ${entry.project} after its last request ended`)
    })

  const reload = (project: string, options2: { readonly now: boolean }) =>
    Effect.gen(function* () {
      const lock = yield* lockFor(project)
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const entry = (yield* Ref.get(entries)).get(project)
          if (entry === undefined)
            return yield* new ProjectRefused({
              reason: 'not-hosted',
              message: `the shared server does not host ${project}`,
              hint: 'Attach to it first, from that folder.',
            })
          if (!options2.now) yield* waitIdle(project)
          // Make before break: the new generation boots from disk while the old one keeps serving, so a configuration that
          // no longer boots leaves the running project serving and reports the error here instead of taking it down.
          const rebuilt = yield* bootTracked(project)
          const at = yield* Clock.currentTimeMillis
          yield* Ref.update(entries, current => new Map(current).set(project, rebuilt))
          yield* Ref.update(usage, current => new Map(current).set(project, { connections: current.get(project)?.connections ?? 0, lastUsedAt: at }))
          yield* Effect.forkIn(retire(entry), daemonScope)
          yield* Ref.set(entry.retired, true)
          // Nothing is using it (no session, no request in flight): nothing to drain, so let the retirement fiber close it.
          const left = yield* Ref.get(entry.inFlight)
          if (left === 0) yield* Deferred.succeed(entry.drained, undefined)
        }),
      )
    })

  const unloadIdle: Effect.Effect<void> = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis
    const loadedNow = yield* Ref.get(entries)
    const usedNow = yield* Ref.get(usage)
    yield* Effect.forEach(
      [...loadedNow.values()],
      entry =>
        Effect.gen(function* () {
          const used = usedNow.get(entry.project)
          if (used === undefined || used.connections > 0) return
          if (at - used.lastUsedAt < options.projectIdleMs) return
          if (!(yield* isIdle(entry.project))) return yield* Effect.logDebug(`shared server: keeping ${entry.project} loaded: it holds a session or a run`)
          yield* closeEntry(entry)
        }),
      { discard: true },
    )
  })

  const host: SharedServerHost = {
    pid: options.pid,
    build: options.build,
    draining: options.draining,
    projects: list,
    drain: options.drain,
    afterGrace: end => Effect.asVoid(Effect.forkIn(Effect.delay(end, Duration.millis(options.graceMs)), daemonScope)),
    reload: input =>
      inDaemon(reload(input.project, { now: input.now })).pipe(Effect.mapError(error => new SharedServerRefused({ message: error.message, hint: error.hint }))),
    unload: project => inDaemon(unload(project)).pipe(Effect.mapError(error => new SharedServerRefused({ message: error.message, hint: error.hint }))),
  }

  return { acquire, release, list, loaded, hosted, unload, reload, unloadIdle } satisfies ProjectRuntimesShape
})
