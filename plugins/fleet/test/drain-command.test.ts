import { assert, describe, it } from '@effect/vitest'
import {
  Caller,
  type CallerShape,
  CliFailure,
  Confirm,
  type ConfirmOptions,
  failure,
  Output,
  type OutputShape,
  Server,
  type ServerShape,
  type ServerTarget,
} from '@notrecode/cli-plugin'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { Config, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { fleetDrainCommand } from '../src/cli/drain.ts'
import { fleetDrain, fleetWorkers } from '../src/contracts.ts'
import { fleetOperationIds } from '../src/plugin.ts'
import { live, startCluster } from './cluster.ts'

/**
 * `fleet.drain` disconnects a worker and stops placing work on it, so it takes an explicit confirmation no default can
 * fill, and every channel that serves it says so: the kernel refuses the call at the boundary, and `notre fleet drain`
 * refuses without `--confirm` before it reaches a server at all.
 */

/** One call the command made on the server, in the order it made them. */
interface ServerCall {
  readonly operation: string
  readonly input: unknown
  readonly target: ServerTarget | undefined
}

/** A failure's own `message`, for whatever a call failed with: the operation's error or the kernel's own. */
const textOf = (error: unknown) =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)

/**
 * The `Server` service a command reaches `notre serve` through. The CLI's own one speaks HTTP to a running server, which a
 * unit test cannot own; this one forwards every call to the cluster's real kernel, so what the command sends (its input
 * and the address it aims at) is still the command's own.
 */
const recordingServer = (options: { readonly kernel: KernelShape; readonly calls: Array<ServerCall> }): ServerShape => ({
  invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: I, target?: ServerTarget) =>
    Effect.gen(function* () {
      options.calls.push({ operation: operation.id, input, target })
      return yield* options.kernel
        .invoke(operation, input)
        .pipe(Effect.mapError(error => failure(textOf(error), 'Read the failure above, then run `notre fleet workers`.')))
    }),
})

/** A `Caller` that refuses: `fleet.drain` is served by the coordinator a server hosts, never by a local kernel. */
const neverLocal: CallerShape = {
  remote: false,
  invoke: () => Effect.fail(failure('notre fleet drain calls operations on the server, not through Caller', 'Run `notre fleet workers` to see the fleet.')),
  invokeTyped: () =>
    Effect.fail(failure('notre fleet drain calls operations on the server, not through Caller', 'Run `notre fleet workers` to see the fleet.')),
  invokeEncoded: () =>
    Effect.fail(failure('notre fleet drain calls operations on the server, not through Caller', 'Run `notre fleet workers` to see the fleet.')),
  stream: () => Stream.fail(failure('notre fleet drain streams nothing', 'Run `notre fleet workers` to see the fleet.')),
  streamEncoded: () => Stream.fail(failure('notre fleet drain streams nothing', 'Run `notre fleet workers` to see the fleet.')),
}

/** What the command wrote: stdout and stderr kept apart, as a transcript marks the second with `! ` (artifacts/README). */
interface Recorded {
  readonly stdout: Array<string>
  readonly stderr: Array<string>
}

const recordingOutput = (recorded: Recorded): OutputShape => ({
  write: text => Effect.sync(() => void recorded.stdout.push(text)),
  line: text => Effect.sync(() => void recorded.stdout.push(text ?? '')),
  status: text => Effect.sync(() => void recorded.stderr.push(text ?? '')),
  diagnostic: text => Effect.sync(() => void recorded.stderr.push(text)),
})

/** Nobody is asked anything: `--confirm` is a flag, and a refusal must not turn into a question. */
const neverAsked: (options: ConfirmOptions) => Effect.Effect<boolean, CliFailure> = () =>
  Effect.fail(failure('notre fleet drain confirms with --confirm, never by asking', 'Run it again with --confirm.'))

/** The refusal a command rendered, decoded from the `unknown` its `run` signature leaves. */
const rendered = Schema.decodeUnknownSync(CliFailure)

describe('fleet.drain needs an explicit confirm', () => {
  // 15 s: a real worker over a loopback WebSocket, as the other cluster tests take.
  it.live(
    'a call without confirm is refused at the boundary, and confirm: true drains the worker',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })

          // What a CLI, MCP client or peer sends: the input as JSON, decoded by the operation's own schema. No confirm
          // means the worker is never disconnected, so the refusal costs nothing.
          const refused = yield* Effect.flip(cluster.kernel.invokeEncoded('fleet.drain', { workerId: 'worker-1', timeoutMs: 0 }))
          assert.strictEqual(refused._tag, 'InvalidInput')
          if (refused._tag !== 'InvalidInput') return
          assert.strictEqual(refused.by, 'boundary')
          assert.include(refused.message, 'confirm')
          assert.deepStrictEqual(
            (yield* cluster.kernel.invoke(fleetWorkers, {})).map(worker => worker.id),
            ['worker-1'],
            'a refused drain leaves the worker connected',
          )

          // The same call with the confirmation: the worker is drained, and the coordinator places nothing on it.
          assert.deepStrictEqual(yield* cluster.kernel.invoke(fleetDrain, { workerId: 'worker-1', confirm: true }), {
            workerId: 'worker-1',
            outstanding: 0,
          })
          assert.deepStrictEqual(yield* cluster.kernel.invoke(fleetWorkers, {}), [])
        }),
      ),
    15_000,
  )

  it.effect('a runtime serves fleet.drain to its clients, so a person can drain a worker', () =>
    Effect.sync(() => assert.include(fleetOperationIds, fleetDrain.id)),
  )
})

/** Where the recording lives: beside the other CLI transcripts, which are the evidence for a user-visible feature. */
const artifactOf = new URL('../../../apps/cli/artifacts/fleet-drain.txt', import.meta.url)

/** One command and what it printed: stdout, its `! ` status lines, and the `error:`/`hint:` pair when it refused. */
const recordingOf = (options: { readonly command: string; readonly recorded: Recorded; readonly failure?: CliFailure | undefined }) =>
  [
    `$ ${options.command}`,
    ...options.recorded.stdout,
    ...options.recorded.stderr.map(line => `! ${line}`),
    ...(options.failure === undefined ? [] : [`error: ${options.failure.message}`, `hint: ${options.failure.hint}`]),
  ].join('\n')

/** The transcript: one recording per command, a blank line between them, as every other file here is shaped. */
const transcript = (recordings: ReadonlyArray<Parameters<typeof recordingOf>[0]>) => recordings.map(recordingOf).join('\n\n')

/**
 * Keeps the recording true the way `@notrecode/cli-testing/recording` keeps the CLI's own: `NOTRECODE_SCREENSHOTS=1` rewrites it, a
 * normal run compares it, so a change to what the command prints goes red instead of leaving stale evidence behind.
 */
const keepRecording = (text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(artifactOf)
    const screenshots = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
    if (screenshots === '1') return yield* fs.writeFileString(file, `${text}\n`)
    const committed = yield* fs.readFileString(file)
    assert.strictEqual(
      committed.trimEnd(),
      text.trimEnd(),
      'apps/cli/artifacts/fleet-drain.txt drifted; refresh it with NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run plugins/fleet/test/drain-command.test.ts',
    )
  })

describe('notre fleet drain', () => {
  // 15 s: a real worker over a loopback WebSocket, as the other cluster tests take.
  it.live(
    'refuses without --confirm, and with it drains the worker on the server',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const calls: Array<ServerCall> = []
          const refusal: Recorded = { stdout: [], stderr: [] }
          const drained: Recorded = { stdout: [], stderr: [] }
          const run = (recorded: Recorded, flags: { readonly confirm?: boolean; readonly timeout?: number }) =>
            fleetDrainCommand
              .run({ args: { worker: 'worker-1' }, flags, prepared: undefined, usage: 'notre fleet drain worker-1' })
              .pipe(
                Effect.provideService(Caller, neverLocal),
                Effect.provideService(Output, recordingOutput(recorded)),
                Effect.provideService(Confirm, neverAsked),
                Effect.provideService(Server, recordingServer({ kernel: cluster.kernel, calls })),
              )

          // Without --confirm nothing reaches the server: the refusal says what the flag does and how to see the worker.
          const refused = rendered(yield* Effect.flip(run(refusal, {})))
          assert.include(refused.message, 'worker-1')
          assert.include(refused.hint, '--confirm')
          assert.include(refused.hint, 'notre fleet workers')
          assert.deepStrictEqual(calls, [])
          assert.deepStrictEqual(
            (yield* cluster.kernel.invoke(fleetWorkers, {})).map(worker => worker.id),
            ['worker-1'],
            'a refusal never disconnects a worker',
          )

          // With it, one call on the server, carrying the confirmation the operation requires and the drain it asks for.
          yield* run(drained, { confirm: true })
          assert.deepStrictEqual(
            calls.map(call => call.operation),
            ['fleet.drain'],
          )
          assert.deepStrictEqual(calls[0]?.input, { workerId: 'worker-1', confirm: true })
          assert.deepStrictEqual(yield* cluster.kernel.invoke(fleetWorkers, {}), [])
          assert.include(drained.stdout.join('\n'), 'drained worker-1')

          // What a person reads, kept as the recording golden rule 9 asks for (artifacts/README: `! ` for stderr).
          yield* keepRecording(
            transcript([
              { command: 'notre fleet drain worker-1', recorded: refusal, failure: refused },
              { command: 'notre fleet drain worker-1 --confirm', recorded: drained },
            ]),
          )
        }),
      ),
    15_000,
  )
})
