import { Host, OwnEntry } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  type Cause,
  Clock,
  Config,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Queue,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect'
import { bounded } from './bounded.ts'
import { type browserInput, BrowserRefused, type browserView } from './contracts.ts'
import { type Drawn, type LiveView, makeLiveViews } from './live.ts'
import { type BrowserPlace, type BrowserTarget, type SidecarBody, SidecarEvent, SidecarInspect, SidecarReply } from './protocol.ts'
import { makeProfiles } from './profiles.ts'

/**
 * One sidecar process per thread, started on the first call that needs it and closed with that thread: the supervisor
 * owns the process, the isolated Chromium profile it was given, the stdin/stdout framing and the answers. What the sidecar
 * says unasked, its pictures and its tabs, goes to the thread's live view (`src/live.ts`).
 *
 * The profile is always a directory this installation made — system temp by default — and a configured root that points
 * into a signed-in browser is refused rather than opened. A browser context is not an OS sandbox: network egress, host
 * filesystem access and portal grants are separate problems the plan still owes.
 */

/** The user-data directories of the browsers people sign in to. None of them may become a worker profile. */
const signedInProfiles = [
  '/Library/Application Support/Google/Chrome',
  '/Library/Application Support/Chromium',
  '/Library/Application Support/Microsoft Edge',
  '/Library/Application Support/BraveSoftware',
  '/.config/google-chrome',
  '/.config/chromium',
  '/.config/microsoft-edge',
  '/AppData/Local/Google/Chrome',
  '/AppData/Local/Microsoft/Edge',
]

export interface BrowserSessionInfo {
  readonly threadId: string
  readonly pid: number
  readonly profileDir: string
}

interface CallInput {
  readonly threadId: string
  readonly body: SidecarBody
  /** Which browser to open the thread in. Without it: the one it has, or this installation's default. */
  readonly engine?: string | undefined
  /** A person's own call: it does not wait for the ones an agent has running. */
  readonly person?: boolean | undefined
  /** Runs once the request is on its way, which is before its answer. */
  readonly sent?: Effect.Effect<void> | undefined
}

export interface BrowserSupervisor<R = never> {
  /** One request to the thread's sidecar, opening it on first use. An agent's calls run one after the other. */
  readonly call: (input: CallInput) => Effect.Effect<unknown, BrowserRefused, R>
  readonly session: (threadId: string) => Effect.Effect<BrowserSessionInfo, BrowserRefused, R>
  /** Whether the thread's sidecar is running, read from the registry: never opens one. */
  readonly isOpen: (threadId: string) => Effect.Effect<boolean>
  /** What the thread's browser shows; `undefined` when none is open. */
  readonly place: (threadId: string) => Effect.Effect<BrowserPlace | undefined>
  /** The thread's browser as a person watches it, before it opens, while it runs and after it closes. */
  readonly view: (input: typeof browserView.input.Type) => Stream.Stream<LiveView>
  /** Which picture a viewer drew last, and how many may be on their way to it. */
  readonly drawn: (input: Drawn) => Effect.Effect<void>
  /** What a viewer did with the pointer and the keys, in the order of their calls. */
  readonly input: (input: typeof browserInput.input.Type) => Effect.Effect<void, BrowserRefused, R>
  /** Whether a person drives the thread's browser themselves; `hold` changes it, and closing the browser ends it. */
  readonly isHeld: (threadId: string) => Effect.Effect<boolean>
  readonly hold: (threadId: string, held: boolean) => Effect.Effect<void, BrowserRefused>
  /** Chrome's DevTools on one tab, for as long as the stream runs: first which copy of its files to load, then what the page says. */
  readonly inspect: (input: InspectInput) => Stream.Stream<Inspected, BrowserRefused>
  /** What a DevTools window says to its page, in order. One that is closed by now has nothing to say. */
  readonly inspecting: (input: {
    readonly threadId: string
    readonly window: string
    readonly messages: ReadonlyArray<string>
  }) => Effect.Effect<void, BrowserRefused>
  /** One file of the copies `inspect` made, by its path under them. */
  readonly devToolsFile: (path: string) => Effect.Effect<{ readonly bytes: Uint8Array }, BrowserRefused>
  readonly close: (threadId: string) => Effect.Effect<void>
  readonly closeAll: Effect.Effect<void>
}

interface InspectInput {
  readonly threadId: string
  readonly tab: string
  /** The name the DevTools window made up for itself. */
  readonly window: string
}
type Inspected = { readonly _tag: 'Opened'; readonly version: string } | { readonly _tag: 'Said'; readonly text: string }

/** What a page may say before its DevTools window has read any of it: past this the window is let go, not the server's memory. */
const INSPECT_BACKLOG = 20_000

type Inspector = Queue.Queue<string, BrowserRefused | Cause.Done>

interface Session {
  readonly info: BrowserSessionInfo
  readonly engine: string
  readonly target: BrowserTarget
  readonly scope: Scope.Closeable
  readonly outbox: Queue.Queue<string>
  /** The calls that wait for an answer, by request id. An answer nobody waits for any more finds no entry and is dropped. */
  readonly pending: Map<number, Deferred.Deferred<SidecarReply, BrowserRefused>>
  /** Set once the session is closing: what its browser still says is not the thread's view any more. */
  readonly over: Ref.Ref<boolean>
  /** The DevTools windows open on this browser, by name. */
  readonly inspectors: Map<string, Inspector>
  /** Fails once the process has ended, with its last words: a call waiting on it is refused then, not at its bound. */
  readonly ended: Effect.Effect<never, BrowserRefused>
  readonly lock: Semaphore.Semaphore
  readonly nextId: Ref.Ref<number>
  /** Held by the first call while the browser itself opens; `opened` is set once it has. */
  readonly openLock: Semaphore.Semaphore
  readonly opened: Ref.Ref<boolean>
  /** When something last used this browser, on the server's clock. */
  readonly usedAt: Ref.Ref<number>
}

type Wire = Pick<Session, 'pending' | 'over' | 'inspectors' | 'usedAt'>

const refused = (message: string, hint: string) => Effect.fail(new BrowserRefused({ message, hint }))

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([SidecarReply, SidecarEvent])))

const readHint = 'Take a new snapshot: refs belong to the page as one snapshot saw it.'

/** The calls that make sense in a new browser; the others are about a page, and one that ended with its browser is not there. */
const opensPage: ReadonlySet<SidecarBody['method']> = new Set(['navigate', 'visit', 'newTab'])

/** The browser NOTREcode starts itself, there without any other plugin. */
export const chromiumEngine = 'chromium'

interface ChosenBrowser {
  readonly engine: string
  readonly target: BrowserTarget
}
const ownChromium: ChosenBrowser = { engine: chromiumEngine, target: { _tag: 'Launch' } }

export interface BrowserSupervisorOptions<R = never> {
  /** Where the browser of a thread comes from, asked when it opens: the engine named, else the default one. */
  readonly engineOf?: ((engine: string | undefined) => Effect.Effect<ChosenBrowser, BrowserRefused, R>) | undefined
  readonly profileRoot?: string | undefined
  /**
   * How long one call waits for the sidecar's answer before it is refused: a page stuck on load answers nothing, so
   * the bound is what keeps a tool call from hanging for the turn. A caller that drives slow pages raises it.
   */
  readonly callTimeout?: Duration.Input | undefined
  /** Closes a browser nobody used, watched or held for this long. Without it, only its thread or a person closes one. */
  readonly idleTimeout?: Duration.Input | undefined
  /** Sends the live view as video to viewers that can show one; on unless this is `false`. */
  readonly video?: boolean | undefined
  /** Lets a graphics card this account may use draw the pages; on unless this is `false`. */
  readonly gpu?: boolean | undefined
}

/**
 * How this build starts the sidecar, before the profile directory: the source file in a checkout, else the running bundle or
 * binary re-entered by its hidden command. `undefined` when it can do neither.
 */
const sidecarCommand = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const source = yield* path.fromFileUrl(new URL('./sidecar.ts', import.meta.url)).pipe(Effect.option)
  if (Option.isSome(source) && (yield* fs.exists(source.value).pipe(Effect.orElseSucceed(() => false))))
    return [host.execPath, '--no-warnings', source.value] as const

  return OwnEntry.reenter({ execPath: host.execPath, script: yield* OwnEntry.of(host.script), args: ['__browser-sidecar'] })
})

/** The folder a single-file `notre` loads the browser driver from, in this installation's home: it cannot carry the package. */
const packagesFolder = Effect.gen(function* () {
  const path = yield* Path.Path
  const home = yield* Config.option(Config.NonEmptyString('NOTRECODE_HOME'))
  if (Option.isSome(home)) return path.resolve(home.value, 'agent-browser')
  const user = yield* Config.String('HOME')

  return path.join(user, '.notrecode', 'agent-browser')
}).pipe(Effect.option)

const strangeWire = new BrowserRefused({
  message: 'the browser sidecar answered something that is not a reply',
  hint: 'Update the agent-browser plugin and restart it: a sidecar from another version talks a different wire.',
})

const noSuchFile = (file: string) =>
  new BrowserRefused({ message: `DevTools has no file ${file}`, hint: 'Close DevTools in the Browser panel and open them again: that copies its files anew.' })

const fellBehind = new BrowserRefused({
  message: 'the page says more than this connection carries, so its DevTools were closed',
  hint: 'Open them again; a page that logs without a pause has to be stopped first.',
})

/**
 * The supervisor. It captures the platform services once, so a caller never threads them through: the plugin setup is
 * the only place that provides them.
 */
export const makeBrowserSupervisor = Effect.fn('browser supervisor make')(function* <R = never>(options: BrowserSupervisorOptions<R> = {}) {
  const callTimeout = Duration.fromInputUnsafe(options.callTimeout ?? '60 seconds')
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const profiles = yield* makeProfiles(options.profileRoot)
  const idleTimeout = options.idleTimeout === undefined ? undefined : Duration.toMillis(options.idleTimeout)
  const sidecar = yield* sidecarCommand
  const packages = yield* packagesFolder
  const sessions = yield* Ref.make<ReadonlyMap<string, Session>>(new Map())
  const opening = yield* Semaphore.make(1)
  const supervised = yield* Effect.scope

  const views = makeLiveViews({ video: options.video ?? true })
  // Beside the start, never in its way: what an earlier server left is ended while this one already answers.
  yield* Effect.forkScoped(profiles.sweep)

  const toInspector = (inspector: Inspector | undefined, text: string | null) => {
    if (inspector === undefined) return Effect.void
    if (text === null) return Effect.asVoid(Queue.end(inspector))
    return Effect.flatMap(Queue.offer(inspector, text), kept => (kept ? Effect.void : Effect.asVoid(Queue.fail(inspector, fellBehind))))
  }

  /**
   * One line of the sidecar. An answer goes to the call that asked for it; one that call gave up on goes nowhere, or each
   * later call would read the answer before its own. A line that is no answer to anything refuses every call that waits.
   */
  const receive = (threadId: string, { pending, over, inspectors }: Wire, line: string) =>
    Effect.gen(function* () {
      const said = Option.getOrUndefined(decodeLine(line))
      if (said !== undefined && 'event' in said) {
        if (said.event === 'devtools') return yield* toInspector(inspectors.get(said.window), said.text)
        if (said.event === 'videoOff') return yield* Effect.logWarning(`the pictures of thread ${threadId}'s browser go as JPEG: ${said.why}`)
        if (!(yield* Ref.get(over))) yield* views.tell(threadId, said, tellWatched(threadId))
        return
      }
      if (said === undefined || said.id === 0) {
        for (const waiting of pending.values()) yield* Deferred.fail(waiting, strangeWire)
        return
      }
      const waiting = pending.get(said.id)
      if (waiting !== undefined) yield* Deferred.succeed(waiting, said)
    })

  const spawnSession = (threadId: string, engine: string | undefined) =>
    Effect.gen(function* () {
      if (options.profileRoot !== undefined && signedInProfiles.some(entry => options.profileRoot?.includes(entry) === true))
        return yield* refused(
          `the browser profile root "${options.profileRoot}" is a browser people sign in to`,
          'Leave agent-browser.profileRoot unset (the system temp directory is used), or name a directory of its own: a worker browser never borrows your profile.',
        )
      if (sidecar === undefined) return yield* refused('this installation has no browser sidecar to start', 'Run `notre upgrade`, then restart the server.')
      const chosen = options.engineOf === undefined ? ownChromium : yield* options.engineOf(engine)
      const wire: Wire = {
        pending: new Map(),
        over: yield* Ref.make(false),
        inspectors: new Map(),
        usedAt: yield* Ref.make(yield* Clock.currentTimeMillis),
      }
      // The profile belongs to the session's own scope from the moment it exists, so a launch that fails or is
      // interrupted before the registry takes the session removes it instead of leaving it for nobody to own.
      const scope = yield* Scope.make()
      const started = yield* Effect.gen(function* () {
        const profileDir = yield* profiles.make.pipe(
          Effect.mapError(
            error =>
              new BrowserRefused({
                message: `the browser profile directory could not be created: ${describe(error)}`,
                hint: 'Point agent-browser.profileRoot at a writable directory, or leave it unset to use the system temp directory.',
              }),
          ),
        )
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(sidecar[0], [...sidecar.slice(1), profileDir], {
              env: Option.isSome(packages) ? { NOTRECODE_BROWSER_PACKAGES: packages.value } : {},
              extendEnv: true,
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
              forceKillAfter: '1 second',
            }),
          )
          .pipe(
            Effect.mapError(
              error =>
                new BrowserRefused({
                  message: `the browser sidecar (${sidecar.join(' ')}) could not start: ${describe(error)}`,
                  hint: 'Run `notre upgrade`, then restart the server.',
                }),
            ),
          )
        // Read to its end, so a sidecar that writes to stderr never blocks on a full pipe; its last line explains an early exit.
        const lastWords = yield* handle.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runFold(
            () => '',
            (last, line) => (line.trim() === '' ? last : line.trim().slice(0, 300)),
          ),
          Effect.orElseSucceed(() => ''),
          Effect.forkScoped,
        )
        const ended = Effect.gen(function* () {
          const code = yield* handle.exitCode.pipe(Effect.option)
          const words = yield* Fiber.join(lastWords)

          return yield* refused(
            `the browser sidecar for thread ${threadId} ended${Option.isSome(code) ? ` with code ${code.value}` : ''}${words === '' ? '' : `: ${words}`}`,
            'Open the page again with `browser.navigate`: it starts a new browser. If that one ends too, run `notre upgrade`.',
          )
        })
        const outbox = yield* Queue.unbounded<string>()
        yield* Stream.fromQueue(outbox).pipe(
          Stream.map(line => `${line}\n`),
          Stream.encodeText,
          Stream.run(handle.stdin),
          Effect.ignore,
          Effect.forkScoped,
        )
        yield* handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(line => receive(threadId, wire, line)),
          Effect.ignore,
          Effect.forkScoped,
        )
        // Registered last so it runs first when the scope closes, while the writer fiber can still send `close` and
        // let Chromium shut itself down; a browser that ignores it is killed, and the profile's own finalizer — added
        // before this one, so it runs after — then removes the directory of a process that is gone either way.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Queue.offer(outbox, JSON.stringify({ id: 0, body: { method: 'close' } }))
            const code = Option.flatten(yield* bounded(Effect.option(handle.exitCode), '5 seconds'))
            // Zero says that it took its browser down. A sidecar that hangs or was killed did not: a frozen Chromium outlives it.
            if (Option.isSome(code) && Number(code.value) === 0) return
            yield* handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)
            yield* profiles.endBrowser(profileDir)
          }),
        )

        return {
          info: { threadId, pid: Number(handle.pid), profileDir } satisfies BrowserSessionInfo,
          ...chosen,
          outbox,
          ...wire,
          ended,
          lock: yield* Semaphore.make(1),
          nextId: yield* Ref.make(0),
          openLock: yield* Semaphore.make(1),
          opened: yield* Ref.make(false),
        }
      }).pipe(
        Scope.provide(scope),
        // The rollback stays registered until `get` publishes the session: a launch that fails, dies or is
        // interrupted closes the scope it was building, and with it the profile and the process it started.
        Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
      )

      const session: Session = { ...started, scope }
      return session
    })

  const get = (threadId: string, engine?: string) =>
    Effect.gen(function* () {
      const known = (yield* Ref.get(sessions)).get(threadId)
      if (known !== undefined) return known
      return yield* opening.withPermits(1)(
        // The launch is the only part that blocks, so it is the only part an interrupt may cut: it rolls its own
        // scope back, and the registry then takes ownership in the same uninterruptible step. An open that returns is
        // always one a `close` can reach; an open that never returns leaves nothing behind.
        Effect.uninterruptibleMask(restore =>
          Effect.gen(function* () {
            const again = (yield* Ref.get(sessions)).get(threadId)
            if (again !== undefined) return again
            const opened = yield* restore(spawnSession(threadId, engine))
            yield* Ref.update(sessions, map => new Map(map).set(threadId, opened))

            return opened
          }),
        ),
      )
    })

  /** Takes a session out of the registry and ends it: its processes, then its profile. Whoever takes it out ends it, once. */
  const release = (threadId: string, session: Session, shown: Effect.Effect<void>) =>
    Effect.gen(function* () {
      const mine = yield* Ref.modify(sessions, map => {
        if (map.get(threadId) !== session) return [false, map]
        const next = new Map(map)
        next.delete(threadId)
        return [true, next]
      })
      if (!mine) return
      yield* Ref.set(session.over, true)
      for (const inspector of session.inspectors.values()) yield* Queue.end(inspector)
      yield* shown
      yield* Scope.close(session.scope, Exit.void)
    }).pipe(Effect.uninterruptible)

  const close = (threadId: string) =>
    Effect.gen(function* () {
      const known = (yield* Ref.get(sessions)).get(threadId)
      // One that ended on its own is still shown as ended until somebody closes it.
      yield* known === undefined ? views.closed(threadId) : release(threadId, known, views.closed(threadId))
    })

  /** Waits until nobody used, watched or held the browser for the idle time. */
  const unused = (threadId: string, session: Session, limit: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (views.isWatched(threadId) || views.isHeld(threadId) || session.pending.size > 0) yield* Ref.set(session.usedAt, now)
      const left = (yield* Ref.get(session.usedAt)) + limit - now
      if (left <= 0) return
      yield* Effect.sleep(left)
      yield* unused(threadId, session, limit)
    })

  /** Ends a session nobody closed: its browser stopped, or was left unused. What it showed last stays, with the reason. */
  const endAlone = (threadId: string, session: Session) =>
    Effect.gen(function* () {
      const stopped = session.ended.pipe(Effect.catch(error => Effect.succeed(error.message)))
      const idle =
        idleTimeout === undefined
          ? Effect.never
          : Effect.as(
              unused(threadId, session, idleTimeout),
              `the browser was closed because nobody used it for ${Duration.format(Duration.millis(idleTimeout))}`,
            )
      const why = yield* Effect.raceFirst(stopped, idle)
      yield* release(threadId, session, views.broken(threadId, why))
    })

  /** One request and its answer, bounded in time. */
  const request = (threadId: string, session: Session, body: SidecarBody, sent: Effect.Effect<void> = Effect.void) =>
    Effect.gen(function* () {
      const id = yield* Ref.updateAndGet(session.nextId, current => current + 1)
      yield* Ref.set(session.usedAt, yield* Clock.currentTimeMillis)
      const reply = yield* Deferred.make<SidecarReply, BrowserRefused>()
      session.pending.set(id, reply)
      yield* Queue.offer(session.outbox, JSON.stringify({ id, body }))
      yield* sent
      const answered = yield* Deferred.await(reply).pipe(
        Effect.raceFirst(session.ended),
        Effect.timeoutOption(callTimeout),
        Effect.ensuring(Effect.sync(() => session.pending.delete(id))),
      )
      if (Option.isNone(answered))
        return yield* refused(
          `the browser for thread ${threadId} did not answer within ${Duration.format(callTimeout)}`,
          "Close this thread's browser with `browser.close` and navigate again: a page stuck on load is the usual cause.",
        )
      if (!answered.value.ok) return yield* refused(answered.value.error, answered.value.hint ?? readHint)

      return answered.value.value
    })

  /** One message the sidecar needs no answer waited for: it reads them in order. */
  const post = (session: Session, body: SidecarBody) =>
    Effect.gen(function* () {
      const id = yield* Ref.updateAndGet(session.nextId, current => current + 1)
      yield* Effect.sync(() => Queue.offerUnsafe(session.outbox, JSON.stringify({ id, body })))
    })

  /** Pictures cost a capture, so the sidecar takes them only while somebody looks. Its answer says nothing: nobody waits for it. */
  const tellWatched = (threadId: string) =>
    Effect.gen(function* () {
      const session = (yield* Ref.get(sessions)).get(threadId)
      if (session === undefined || !(yield* Ref.get(session.opened))) return
      yield* post(session, { method: 'watch', ...views.looking(threadId) })
    })

  /** Opens the browser itself once per session. One that did not open is closed again: the next call starts over. */
  const ready = (threadId: string, session: Session) =>
    session.openLock.withPermits(1)(
      Effect.gen(function* () {
        if (yield* Ref.get(session.opened)) return
        const wanted = { video: options.video ?? true, gpu: options.gpu ?? true }
        yield* request(threadId, session, { method: 'open', target: session.target, ...wanted }).pipe(Effect.onError(() => close(threadId)))
        yield* Ref.set(session.opened, true)
        yield* views.opened(threadId, session.engine)
        yield* tellWatched(threadId)
        // Not in the session's scope, which it closes.
        yield* Effect.forkIn(endAlone(threadId, session), supervised)
      }),
    )

  const call: BrowserSupervisor<R>['call'] = input =>
    Effect.gen(function* () {
      const problem = views.problem(input.threadId)
      if (problem !== undefined && !opensPage.has(input.body.method))
        return yield* refused(problem, 'Its page is gone. Open it again with `browser.navigate`: it starts a new browser.')
      const session = yield* get(input.threadId, input.engine)
      if (input.engine !== undefined && input.engine !== session.engine)
        return yield* refused(
          `thread ${input.threadId} already has a browser open in "${session.engine}", not in "${input.engine}"`,
          'Close it with `browser.close`, then navigate again: a thread has one browser at a time.',
        )
      yield* ready(input.threadId, session)
      const asked = request(input.threadId, session, input.body, input.sent)

      return yield* input.person === true ? asked : session.lock.withPermits(1)(asked)
    })

  const supervisor: BrowserSupervisor<R> = {
    call,
    session: threadId => Effect.map(get(threadId), opened => opened.info),
    isOpen: threadId => Effect.map(Ref.get(sessions), map => map.has(threadId)),
    place: threadId => Effect.sync(() => views.place(threadId)),
    view: ({ threadId, viewer, codecs = [] }) => views.view(threadId, { name: viewer, codecs }, tellWatched(threadId)),
    drawn: ({ threadId, viewer, number, size, sharp }) => views.drawn(threadId, { name: viewer, number, size, sharp }, tellWatched(threadId)),
    input: ({ threadId, viewer, number, events }) =>
      views.inTurn(threadId, viewer, number, sent => Effect.asVoid(call({ threadId, person: true, sent, body: { method: 'input', events } }))),
    isHeld: threadId => Effect.sync(() => views.isHeld(threadId)),
    hold: (threadId, held) =>
      Effect.gen(function* () {
        if (held && !(yield* Ref.get(sessions)).has(threadId))
          return yield* refused(`thread ${threadId} has no browser open to take over`, 'Open a page first, with `browser.navigate` or in the Browser panel.')
        yield* views.hold(threadId, held)
      }),
    inspect: ({ threadId, tab, window }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const session = (yield* Ref.get(sessions)).get(threadId)
          // It looks at a page that is there, and never starts a browser to have one.
          if (session === undefined || !(yield* Ref.get(session.opened)))
            return yield* refused(`thread ${threadId} has no browser open to inspect`, 'Open a page first, in the Browser panel.')
          const said: Inspector = yield* Queue.dropping<string, BrowserRefused | Cause.Done>(INSPECT_BACKLOG)
          yield* Effect.acquireRelease(
            Effect.sync(() => session.inspectors.set(window, said)),
            () =>
              Effect.suspend(() => {
                session.inspectors.delete(window)
                return post(session, { method: 'inspected', window })
              }),
          )
          const answer = Schema.decodeUnknownOption(SidecarInspect)(yield* request(threadId, session, { method: 'inspect', window, tab }))
          if (Option.isNone(answer)) return yield* strangeWire

          return Stream.concat(
            Stream.succeed<Inspected>({ _tag: 'Opened', version: answer.value.version }),
            Stream.map(Stream.fromQueue(said), (text): Inspected => ({ _tag: 'Said', text })),
          )
        }),
      ),
    inspecting: ({ threadId, window, messages }) =>
      Effect.gen(function* () {
        const session = (yield* Ref.get(sessions)).get(threadId)
        if (session?.inspectors.has(window) === true) yield* request(threadId, session, { method: 'inspecting', window, messages })
      }),
    devToolsFile: file =>
      Option.isSome(packages) && /^\d+\.\d+\.\d+-\d+(?:\/[\w@-][\w@.-]*)+$/u.test(file)
        ? fs.readFile(path.join(packages.value, 'devtools', file)).pipe(
            Effect.map(bytes => ({ bytes })),
            Effect.mapError(() => noSuchFile(file)),
          )
        : Effect.fail(noSuchFile(file)),
    close,
    closeAll: Effect.gen(function* () {
      for (const threadId of (yield* Ref.get(sessions)).keys()) yield* close(threadId)
    }),
  }
  return supervisor
})
