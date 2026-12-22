import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { local, type Runtime, runtimeInfo } from '@notrecode/runtime'
import { DoctorReport } from '@notrecode/runtime-contracts/doctor'
import { Effect, Layer, Option, Schema } from 'effect'
import { environment, platform, scratch, toolchainOnPath } from './harness.ts'

/** One local runtime limited to the named built-ins, on a scratch home and project. */
const inOnly = <A, E>(options: { readonly builtins: ReadonlyArray<string>; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    return yield* options.use.pipe(
      Effect.provide(
        local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: options.builtins }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
      ),
    )
  })

const bootTimeout = 30_000

describe('toolchain as its own built-in', () => {
  it.live(
    'loads alone, without the doctor, and serves its operations',
    () =>
      inOnly({
        builtins: ['toolchain'],
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepStrictEqual((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, ['toolchain'])
          for (const id of ['toolchain.requirements', 'toolchain.plan', 'toolchain.upgrade'])
            assert.isTrue(Option.isSome(yield* Effect.option(kernel.operation(id))), `${id} is served`)
        }),
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'turn it off and the doctor still runs its checks, with no toolchain operation served',
    () =>
      Effect.gen(function* () {
        yield* toolchainOnPath
        yield* inOnly({
          builtins: ['doctor'],
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.deepStrictEqual((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, ['doctor'])
            assert.isTrue(Option.isNone(yield* Effect.option(kernel.operation('toolchain.plan'))), 'the doctor loads no toolchain plugin')
            const report = Schema.decodeUnknownSync(DoctorReport)(yield* kernel.invokeEncoded('installation.doctor', {}))
            const tools = report.findings.find(finding => finding.check === 'tools')
            assert.isDefined(tools, 'the tools check is still reported')
            assert.strictEqual(tools?.status, 'ok')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )
})
