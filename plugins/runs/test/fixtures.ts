import * as NodeServices from '@effect/platform-node/NodeServices'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { invoke, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Clock, Effect, FileSystem, Layer, Path, Ref, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { activity, awaitApproval, runKind } from '../src/authoring.ts'
import { type ApprovalDecision, runsPlugin } from '../src/index.ts'

const AppendResult = Schema.Struct({ idempotencyKey: Schema.String, outcome: Schema.Literals(['appended', 'reconciled']) })

export const fixtureAppend = defineOperation({
  id: 'fixture.append',
  kind: 'mutation',
  description: 'Appends one line to a file, reconciling on its idempotency key. Runs only when the user asked.',
  input: Schema.Struct({ path: Schema.String, line: Schema.String, idempotencyKey: Schema.String }),
  output: AppendResult,
})

export const LinesInput = Schema.Struct({ path: Schema.String, lines: Schema.Array(Schema.String) })

/**
 * A side effect that can tell it already happened: each line carries its idempotency key, so a re-execution after a
 * crash between the append and its journal commit reconciles instead of duplicating.
 */
const appendOnce = (fs: FileSystem.FileSystem) => (input: typeof fixtureAppend.input.Type) =>
  Effect.gen(function* () {
    const already =
      (yield* fs.exists(input.path)) && (yield* fs.readFileString(input.path)).split('\n').some(line => line.startsWith(`${input.idempotencyKey}\t`))
    if (already) return { idempotencyKey: input.idempotencyKey, outcome: 'reconciled' as const }
    yield* fs.writeFileString(input.path, `${input.idempotencyKey}\t${input.line}\n`, { flag: 'a' })

    return { idempotencyKey: input.idempotencyKey, outcome: 'appended' as const }
  }).pipe(Effect.orDie)

/** Registers run kind `fixture.lines`: one journaled append per line; a line starting with `deploy` needs an approval first. */
export const linesPlugin = (options: { readonly version?: string } = {}) =>
  definePlugin({
    id: 'fixture-lines',
    version: options.version ?? '1.0.0',
    operations: [fixtureAppend],
    setup: Effect.map(Effect.service(FileSystem.FileSystem), fs => [
      contribute(fixtureAppend).impl({ name: 'append', run: appendOnce(fs) }),
      ...runKind({
        kind: 'fixture.lines',
        description: 'Appends lines to a file, one activity per line.',
        input: LinesInput,
        output: Schema.Struct({ appended: Schema.Number }),
        run: input =>
          Effect.gen(function* () {
            let appended = 0
            for (const line of input.lines) {
              if (line.startsWith('deploy')) yield* awaitApproval(`${line} needs a human`)
              const result = yield* activity(`line:${line}`, ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line, idempotencyKey }), {
                output: AppendResult,
              })
              if (result.outcome === 'appended') appended++
            }

            return { appended }
          }),
      }),
    ]),
  })

export type Emit = (event: { readonly type: string; readonly key?: string; readonly outcome?: string }) => Effect.Effect<void>

const ApprovalOutput = Schema.Struct({
  decision: Schema.Literals(['approved', 'rejected']),
  by: Schema.String,
  reason: Schema.optionalKey(Schema.String),
})
type ApprovalOutput = typeof ApprovalOutput.Type

const decisionOutput = (decision: ApprovalDecision): ApprovalOutput =>
  decision._tag === 'Approved'
    ? { decision: 'approved', by: decision.by }
    : decision.reason === undefined
      ? { decision: 'rejected', by: decision.by }
      : { decision: 'rejected', by: decision.by, reason: decision.reason }

/**
 * Registers `fixture.approval`: one soft approval wait whose journaled decision the body returns, so a rejection
 * resumes the run instead of failing it. `fixture.approval-retry` dies after the wait `failAfterRejection` times, so a
 * test can fail the run after the decision and check that `runs.retry` replays the rejection instead of asking again.
 */
export const approvalPlugin = (options: { readonly failAfterRejection?: number } = {}) =>
  definePlugin({
    id: 'fixture-approval',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const failures = yield* Ref.make(options.failAfterRejection ?? 0)

      return [
        ...runKind({
          kind: 'fixture.approval',
          description: 'Waits for an approval that may be rejected without failing the run.',
          input: Schema.Struct({}),
          output: ApprovalOutput,
          run: () => Effect.map(awaitApproval('soft approval', { onReject: 'return' }), decisionOutput),
        }),
        ...runKind({
          kind: 'fixture.approval-retry',
          description: 'Soft approval wait, then a body that can fail once so runs.retry replays the decision.',
          input: Schema.Struct({}),
          output: ApprovalOutput,
          run: () =>
            Effect.gen(function* () {
              const decision = yield* awaitApproval('soft approval', { onReject: 'return' })
              const left = yield* Ref.getAndUpdate(failures, count => Math.max(0, count - 1))
              if (left > 0) yield* Effect.die('failed after the rejection')

              return decisionOutput(decision)
            }),
        }),
      ]
    }),
  })

/** A crash point parks the run until the test kills the process: nothing resumes it, on purpose. */
const hang = Effect.never

/**
 * Test seam added as a plugin, so the run under test is unchanged: reports each append and can block before or after
 * a given line, so a test can kill the process (or interrupt the kernel) at an exact point.
 */
export const crashPoints = (options: { readonly emit: Emit; readonly pauseBefore?: string | undefined; readonly pauseAfter?: string | undefined }) =>
  definePlugin({
    id: 'crash-points',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(fixtureAppend).around({
        name: 'pause',
        band: 'outermost',
        wrap: next => input =>
          Effect.gen(function* () {
            if (input.line === options.pauseBefore) {
              yield* options.emit({ type: 'paused', key: input.line })
              return yield* hang
            }
            const result = yield* next(input)
            yield* options.emit({ type: 'appended', key: input.line, outcome: result.outcome })
            if (input.line === options.pauseAfter) {
              yield* options.emit({ type: 'paused', key: input.line })
              return yield* hang
            }

            return result
          }),
      }),
    ]),
  })

export type Services = FileSystem.FileSystem | Path.Path | SqlClient.SqlClient

/** A kernel on `db` with the runs engine and the fixture kind; one per simulated process. The connection lives as long as the kernel's scope. */
export const bootKernel = (options: {
  readonly db: string
  readonly version?: string
  readonly runs?: Parameters<typeof runsPlugin>[0]
  readonly plugins?: ReadonlyArray<Plugin<Services>>
}) =>
  Effect.flatMap(Layer.build(SqlitePlatform.node({ filename: options.db })), services =>
    makeKernel([runsPlugin(options.runs), linesPlugin(options.version === undefined ? {} : { version: options.version }), ...(options.plugins ?? [])]).pipe(
      Effect.provideContext(services),
    ),
  )

/**
 * One simulated process lifetime: a new kernel, plugins and sqlite connection on the same file. `appended` lists the
 * appends this lifetime made, as `line:outcome`.
 */
export const restart = <A, E, R>(options: {
  readonly db: string
  readonly version?: string
  readonly runs?: Parameters<typeof runsPlugin>[0]
  readonly plugins?: ReadonlyArray<Plugin<Services>>
  readonly use: (session: { readonly kernel: KernelShape; readonly appended: () => ReadonlyArray<string> }) => Effect.Effect<A, E, R>
}) =>
  Effect.gen(function* () {
    const events: Array<string> = []
    const record = crashPoints({ emit: event => Effect.sync(() => events.push(`${event.key}:${event.outcome}`)) })
    const kernel = yield* bootKernel({ ...options, plugins: [record, ...(options.plugins ?? [])] })
    return yield* options.use({ kernel, appended: () => [...events] })
  }).pipe(Effect.scoped)

export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-runs-' })

  return { db: path.join(dir, 'runs.sqlite'), file: path.join(dir, 'out.txt') }
})

export const fileLines = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(path))) return []

    return (yield* fs.readFileString(path)).split('\n').filter(line => line.length > 0)
  })

export const platform = NodeServices.layer

/** The current clock moved `millis` ahead: what another process sees once a crashed driver's lease lapsed, without waiting. */
export const clockAhead = (millis: number) =>
  Effect.map(Clock.Clock, (base): Clock.Clock => ({
    currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + millis,
    currentTimeMillis: Effect.sync(() => base.currentTimeMillisUnsafe() + millis),
    currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => base.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: duration => base.sleep(duration),
  }))
