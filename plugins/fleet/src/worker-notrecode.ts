import { Host } from '@notrecode/host'
import { Process } from '@notrecode/processes/contracts'
import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Deferred, Duration, Effect, FileSystem, Option, Path, Redacted, Schedule, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { ChildProcess } from 'effect/process'
import type { NotrecodeCaller } from './protocol.ts'
import { makeStagedFile } from './staged-file.ts'
import type { makeWorkerProcesses } from './worker-processes.ts'

/**
 * The worker's side of a person choosing this machine under "Runs on": it starts `notre serve` here, or finds the one
 * that already runs, and mints the one-time code that pairs it. This side repeats every refusal the coordinator makes,
 * because the machine that would be started on is the one that has to be sure.
 */

/** Why nothing was started, and the one next step. Never carries a code, a link or a line of a log. */
export class NotrecodeRefusal extends Schema.TaggedError<NotrecodeRefusal>()('NotrecodeRefusal', { message: Schema.String, hint: Schema.String }) {}

/** How this worker starts NOTREcode. Absent on a worker that has no `notre` beside it, which does not offer it. */
export interface NotrecodeCommand {
  /** The program and the arguments that come before the subcommand: `['node', '/…/notre.js']`, or the binary alone. */
  readonly argv: readonly [string, ...ReadonlyArray<string>]
  /** Added to this process's own environment: a test points HOME and NOTRECODE_HOME at a scratch installation. */
  readonly env?: Readonly<Record<string, string>> | undefined
  /** How long a server may take to answer. Default two minutes. */
  readonly readyWithinMs?: number | undefined
}

interface StartRequest {
  readonly requestId: string
  readonly caller: NotrecodeCaller
  readonly origin: string
  readonly stopAt: number | null
}

interface OpenStart {
  readonly requestId: string
  /** Completed by a cancel that comes while the server is still starting. */
  readonly abort: Deferred.Deferred<void>
  /** Completed once this start is kept, or undone to the end. */
  readonly closed: Deferred.Deferred<void>
  /** Whether this click started the server, rather than found one. */
  started: boolean
  answered: boolean
}

/** The server a click started here: kept or not yet, and when this machine's allowed hours end next. */
const StartRecord = Schema.fromJsonString(Schema.Struct({ settled: Schema.Boolean, stopAt: Schema.NullOr(Schema.Number) }))

/** `served.json` also holds the server's password: only these two fields are ever decoded. */
const Served = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, url: Schema.String }))

const Login = Schema.fromJsonString(Schema.Struct({ link: Schema.String.check(Schema.isPattern(/#login=./u)) }))

const processName = 'notrecode'
const stopWithinMs = 10_000
const codeLivesSeconds = 60

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const refusalOf = (caller: NotrecodeCaller): NotrecodeRefusal | undefined =>
  caller.owner && caller.kind === 'human' && caller.onBehalfOf === undefined && caller.installation === undefined && !isGuestSubject(caller.id)
    ? undefined
    : new NotrecodeRefusal({
        message: 'only the person whose machines these are can start NOTREcode on one, by choosing it under “Runs on”',
        hint: 'Ask them to choose that machine in a new thread.',
      })

export const makeWorkerNotrecode = Effect.fn('worker notrecode make')(function* (options: {
  readonly homeDirectory: string
  readonly command: NotrecodeCommand
  readonly processes: Effect.Success<ReturnType<typeof makeWorkerProcesses>>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const scope = yield* Effect.scope
  const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
  const extra = options.command.env ?? {}
  const inherited = yield* host.env
  const env = { ...inherited, ...extra }
  const installation = installationHomeOf({ env, path })
  const userHome = env['HOME'] ?? options.homeDirectory
  const recordFile = path.join(options.homeDirectory, 'notrecode-start.json')
  const write = yield* makeStagedFile({ file: recordFile })

  const record = fs.readFileString(recordFile).pipe(Effect.flatMap(Schema.decodeUnknownEffect(StartRecord)), Effect.option)
  const forget = fs.remove(recordFile, { force: true }).pipe(Effect.ignore)

  const call = (op: 'start' | 'get' | 'stop', input: Schema.Json) =>
    Effect.flatMap(options.processes.call({ op, input }), result =>
      result._tag === 'Output' ? Effect.option(Schema.decodeUnknownEffect(Process)(result.output)) : Effect.succeed(Option.none<Process>()),
    )
  /**
   * Stops the server a click started here; one someone else started runs outside this name and is never reached. The
   * record stays while the program does, so a stop that failed is tried again by the next session.
   */
  const stop = Effect.gen(function* () {
    yield* call('stop', { name: processName, timeoutMs: stopWithinMs })
    const program = yield* call('get', { name: processName })
    if (Option.isNone(program) || program.value.status !== 'running') yield* forget
  })

  /** The port of this installation's own server once it answers on loopback, where the tunnel reaches it. */
  const served = Effect.gen(function* () {
    if (installation === undefined) return Option.none<{ readonly port: number; readonly ready: boolean }>()
    const found = yield* fs
      .readFileString(path.join(installation, 'servers', 'served.json'))
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Served)), Effect.option)
    if (Option.isNone(found) || !(yield* host.isAlive(found.value.pid))) return Option.none()
    const port = Number(URL.parse(found.value.url)?.port ?? '')
    if (!Number.isInteger(port) || port === 0) return Option.none()
    const ready = yield* client.get(`http://127.0.0.1:${port}/health`).pipe(
      Effect.map(response => response.status === 200),
      Effect.timeout('2 seconds'),
      Effect.orElseSucceed(() => false),
    )

    return Option.some({ port, ready })
  })

  const readyWithinMs = options.command.readyWithinMs ?? 120_000
  const failedStart = (message: string) => new NotrecodeRefusal({ message, hint: 'If it fails again, run `notre serve` there: it prints what is wrong.' })
  const didNotStart = failedStart('the server there could not be started')

  /** Waits for the server to answer; a program that ended first ends the wait. */
  const answering = (own: boolean) =>
    Effect.gen(function* () {
      const found = yield* served
      if (Option.isSome(found) && found.value.ready) return Option.some(found.value.port)
      if (own) {
        const program = yield* call('get', { name: processName })
        if (Option.isNone(program) || program.value.status !== 'running') return yield* failedStart('the server there stopped before it was ready')
      }

      return Option.none<number>()
    }).pipe(
      Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced('100 millis') }),
      Effect.timeoutOption(readyWithinMs),
      Effect.flatMap(found => {
        if (Option.isSome(found) && Option.isSome(found.value)) return Effect.succeed(found.value.value)
        return Effect.fail(
          own
            ? failedStart(`the server there did not answer within ${Math.round(readyWithinMs / 1_000)} s`)
            : new NotrecodeRefusal({
                message: 'NOTREcode already runs, but does not answer on its local address',
                hint: 'On that machine, run `notre serve --restart`, then retry.',
              }),
        )
      }),
    )

  /**
   * The one-time code, minted by the server's own CLI. Its output is read here and nowhere else: a failure says that no
   * code came back, never what was printed.
   */
  const mint = (origin: string) =>
    Effect.gen(function* () {
      const [program, ...before] = options.command.argv
      const handle = yield* ChildProcess.make(
        program,
        [...before, 'web', 'sign-in', '--ttl', String(codeLivesSeconds), '--origin', origin, '--json'],
        // The supervised server drops the same name: an enrollment token is this worker's, not a child's.
        { cwd: userHome, env: { ...extra, NOTRECODE_ENROLLMENT_TOKEN: undefined }, extendEnv: true, stdin: 'ignore', stderr: 'ignore' },
      )
      const printed = yield* Stream.mkString(Stream.decodeText(handle.stdout))
      const { link } = yield* Schema.decodeUnknownEffect(Login)(printed)

      return Redacted.make(link.split('#login=')[1] ?? '')
    }).pipe(
      Effect.scoped,
      Effect.timeout('30 seconds'),
      Effect.mapError(
        () =>
          new NotrecodeRefusal({
            message: 'NOTREcode runs, but gave no one-time code',
            hint: 'Retry. If it fails again, update NOTREcode there with `notre upgrade`.',
          }),
      ),
    )

  /** The one start nobody has settled yet. A second click is refused, so cancelling one never stops the other's server. */
  let open: OpenStart | undefined

  const begin = (request: StartRequest, entry: OpenStart) =>
    Effect.gen(function* () {
      const running = yield* served
      if (Option.isNone(running)) {
        const command = ['exec', 'env', '-u', 'NOTRECODE_ENROLLMENT_TOKEN', ...options.command.argv.map(quote)]
        // `--json` prints the address and never a sign-in link, so none reaches the log this machine keeps.
        const serve = ['serve', '--no-hot', '--json', '--host', '127.0.0.1', '--port', '0']
        yield* Schema.encodeEffect(StartRecord)({ settled: false, stopAt: request.stopAt }).pipe(
          Effect.flatMap(write),
          Effect.mapError(() => didNotStart),
        )
        entry.started = true
        const program = yield* call('start', {
          name: processName,
          command: [...command, ...serve].join(' '),
          cwd: userHome,
          env: { ...extra, NOTRECODE_OPEN: '0' },
          thread: null,
          ports: {},
          restart: { policy: 'never', maxRestarts: 0 },
          terminal: null,
        })
        if (Option.isNone(program)) return yield* didNotStart
      }
      const port = yield* answering(entry.started)

      return { port, code: yield* mint(request.origin), started: entry.started }
    })

  const close = (entry: OpenStart) =>
    Effect.andThen(
      Effect.sync(() => {
        if (open === entry) open = undefined
      }),
      Deferred.succeed(entry.closed, undefined),
    )
  const undo = (entry: OpenStart) => Effect.ensuring(entry.started ? stop : Effect.void, close(entry))

  /** Starts or finds the server and answers its port and code. It stays unsettled, and is undone, until `settle` keeps it. */
  const start = Effect.fn('worker notrecode start')(function* (request: StartRequest) {
    const refused = refusalOf(request.caller)
    if (refused !== undefined) return yield* refused
    if (request.stopAt !== null && request.stopAt <= WallClock.currentTimeMillis())
      return yield* new NotrecodeRefusal({ message: 'its allowed hours ended during the start', hint: 'Choose it again to start it anyway.' })
    if (open !== undefined)
      return yield* new NotrecodeRefusal({ message: 'NOTREcode is already starting', hint: 'Wait until it is ready, then choose it again.' })
    const entry: OpenStart = {
      requestId: request.requestId,
      abort: yield* Deferred.make<void>(),
      closed: yield* Deferred.make<void>(),
      started: false,
      answered: false,
    }
    open = entry
    const cancelled = Effect.andThen(
      Deferred.await(entry.abort),
      Effect.fail(new NotrecodeRefusal({ message: 'the start was stopped', hint: 'Choose the machine again to start it.' })),
    )

    return yield* Effect.raceFirst(begin(request, entry), cancelled).pipe(
      Effect.tap(() => Effect.sync(() => (entry.answered = true))),
      Effect.onError(() => undo(entry)),
    )
  })

  /** At the end of the allowed hours the server a click started stops; one that ran before is not touched. */
  const stopAt = (at: number | null) =>
    at === null
      ? Effect.void
      : Effect.sleep(Duration.millis(Math.max(0, at - WallClock.currentTimeMillis()))).pipe(
          Effect.andThen(record),
          // A later click may have moved the end: only the timer that matches the record acts.
          Effect.flatMap(kept => (Option.isSome(kept) && kept.value.stopAt === at ? stop : Effect.void)),
          Effect.forkIn(scope),
          Effect.asVoid,
        )

  /** The coordinator's last word on a start: paired, so keep it, or not, so leave nothing of it. */
  const settle = Effect.fn('worker notrecode settle')(function* (input: { readonly start: string; readonly keep: boolean; readonly stopAt: number | null }) {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: closing or undoing the start clears `open`.
    const entry = open
    if (entry === undefined || entry.requestId !== input.start) return
    if (!input.keep) {
      // A start that already answered is undone here; one still under way undoes itself.
      if (entry.answered) return yield* undo(entry)
      yield* Deferred.succeed(entry.abort, undefined)
      return yield* Deferred.await(entry.closed)
    }
    const kept = yield* record
    // No record means the server ran before the click: it has no end of ours.
    if (Option.isSome(kept)) {
      yield* write(yield* Schema.encodeEffect(StartRecord)({ settled: true, stopAt: input.stopAt }).pipe(Effect.orDie)).pipe(Effect.ignore)
      yield* stopAt(input.stopAt)
    }
    yield* close(entry)
  })

  // What an earlier session left: a start nobody settled, or a server whose hours ended while this worker was away.
  const left = yield* record
  if (Option.isSome(left)) {
    const ended = left.value.stopAt !== null && left.value.stopAt <= WallClock.currentTimeMillis()
    yield* !left.value.settled || ended ? stop : stopAt(left.value.stopAt)
  }
  // A session that ends with a start still open takes it down: nobody is left to say it paired.
  yield* Effect.addFinalizer(() => Effect.suspend(() => (open === undefined ? Effect.void : undo(open))))

  return {
    start,
    settle,
    port: Effect.map(
      served,
      Option.flatMap(found => (found.ready ? Option.some(found.port) : Option.none())),
    ),
  }
})
