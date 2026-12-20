import { Ports, Process, ProcessesError, ProcessName, ProcessStartFailed, RestartPolicy, TerminalSize } from '@notrecode/processes/contracts'
import { readLogFrom, readLogTail } from '@notrecode/processes/log'
import { makeSupervisorClient, portEnvironment } from '@notrecode/processes/supervisor/client'
import { Effect, FileSystem, Path, Schema } from 'effect'
import type { ProcessCallOp } from './protocol.ts'

/**
 * A start as the host sends it: the caller's `processes.start` input with the host's defaults applied. `cwd` is a path on
 * the worker; absent means the worker home, the one directory every worker has.
 */
export const RemoteStart = Schema.Struct({
  name: ProcessName,
  command: Schema.String,
  cwd: Schema.optionalKey(Schema.String),
  thread: Schema.NullOr(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
  ports: Ports,
  restart: RestartPolicy,
  terminal: Schema.NullOr(TerminalSize),
})
export type RemoteStart = typeof RemoteStart.Type

/** A window of a remote log: the tail when `from` is absent, else what was appended after it (empty when nothing was). */
const RemoteRead = Schema.Struct({
  name: ProcessName,
  tail: Schema.optionalKey(Schema.Int),
  from: Schema.optionalKey(Schema.Int),
})

export const RemoteLog = Schema.Struct({ process: Process, text: Schema.String, cursor: Schema.Int, truncated: Schema.Boolean })

const ByName = Schema.Struct({ name: ProcessName })
const StopInput = Schema.Struct({ name: ProcessName, timeoutMs: Schema.Int })

/** One `ProcessCall` frame's body: the wire op and its still undecoded input. */
interface ProcessCallRequest {
  readonly op: ProcessCallOp
  readonly input: unknown
}

/** What one `ProcessCall` answered: its output, or the typed `ProcessesError` encoded for the wire. */
type ProcessCallResult = { readonly _tag: 'Output'; readonly output: unknown } | { readonly _tag: 'Failed'; readonly error: unknown }

/** A start waits for the child's pid, longer than a plain control request (the same bound `processes.start` uses). */
const startTimeoutMs = 30_000

const encodeError = Schema.encodeUnknownSync(ProcessesError)

/**
 * The worker's side of `processes.start { placement }`: the same detached supervisor `@notrecode/processes` runs, homed
 * in this worker's home (`<home>/processes`). It outlives the worker session, so a dev server keeps running when the turn
 * that started it ends, or when the worker reconnects; the host reaches it again by name.
 */
export const makeWorkerProcesses = Effect.fn('worker processes make')(function* (options: { readonly homeDirectory: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const client = yield* makeSupervisorClient({ home: options.homeDirectory })
  const get = (name: string) => client.call({ op: 'get', input: { name }, output: Process })

  const start = (request: RemoteStart) =>
    Effect.gen(function* () {
      const cwd = path.resolve(request.cwd ?? options.homeDirectory)
      const info = yield* fs.stat(cwd).pipe(Effect.option)
      if (info._tag === 'None' || info.value.type !== 'Directory')
        return yield* new ProcessStartFailed({
          name: request.name,
          command: request.command,
          message: `the working directory ${cwd} does not exist on this worker`,
          hint: "Pass `cwd` as a directory on the worker (a checkout it holds), or omit it to start in the worker's home.",
        })
      return yield* client.call({
        op: 'start',
        input: { ...request, cwd, env: { ...request.env, ...portEnvironment(request.ports) } },
        output: Process,
        timeoutMs: startTimeoutMs,
        spawns: true,
      })
    })

  const read = (input: typeof RemoteRead.Type) =>
    Effect.gen(function* () {
      const record = yield* get(input.name)
      if (input.from === undefined) return { process: record, ...(yield* readLogTail(fs, record.log, input.tail ?? 200)) }
      const chunk = yield* readLogFrom(fs, record.log, input.from)

      return { process: record, text: chunk?.text ?? '', cursor: chunk?.cursor ?? input.from, truncated: false }
    })

  const decode = <A>(schema: Schema.Codec<A, unknown>, input: unknown) =>
    Schema.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError(
        error =>
          new ProcessStartFailed({
            name: '',
            command: '',
            message: `malformed request: ${error.message}`,
            hint: 'Upgrade the host and this worker together (notre upgrade).',
          }),
      ),
    )

  /** One call as the coordinator sent it: `input` is decoded here, against the schema its `op` names. */
  const run = ({ op, input }: ProcessCallRequest): Effect.Effect<unknown, typeof ProcessesError.Type> => {
    switch (op) {
      case 'start':
        return Effect.flatMap(decode(RemoteStart, input), start)
      case 'get':
        return Effect.flatMap(decode(ByName, input), request => get(request.name))
      case 'list':
        return client.call({ op: 'list', input: {}, output: Schema.Array(Process) })
      case 'stop':
        return Effect.flatMap(decode(StopInput, input), request => client.call({ op: 'stop', input: request, output: Process, timeoutMs: startTimeoutMs }))
      case 'restart':
        return Effect.flatMap(decode(StopInput, input), request =>
          client.call({ op: 'restart', input: request, output: Process, timeoutMs: startTimeoutMs, spawns: true }),
        )
      case 'read':
        return Effect.flatMap(decode(RemoteRead, input), read)
    }
  }

  return {
    call: (request: ProcessCallRequest): Effect.Effect<ProcessCallResult> =>
      run(request).pipe(
        Effect.match({
          onSuccess: output => ({ _tag: 'Output' as const, output }),
          onFailure: error => ({ _tag: 'Failed' as const, error: encodeError(error) }),
        }),
      ),
  }
})
