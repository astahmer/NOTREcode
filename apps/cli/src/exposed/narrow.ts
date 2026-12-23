import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Option } from 'effect'
import type { CliFailure } from '../errors.ts'
import type { CliEnvironment, CliRequirements, CliRuntimeOptions } from '../runtime.ts'
import type { Contributors, ExposedOperation } from './manifest-file.ts'
import { narrowWatch, onNarrowed } from './watched-kernel.ts'
import { settleNarrowed } from './widened.ts'

/**
 * The built-in entries a one-shot call boots, or `None` for every enabled one: what the current manifest recorded for the
 * operation (`builtins`). Only in a bundle: from sources a plugin's own edit does not change the
 * manifest key, so the recorded plan could be stale.
 */
export const narrowedBuiltins = (options: { readonly exposed: ExposedOperation; readonly bundled: boolean }) =>
  options.bundled ? Option.fromNullishOr(options.exposed.builtins) : Option.none()

/**
 * Runs `use` on a runtime that boots only `only` (and what it requires). When the call reaches an entry left out before
 * any write began, or the narrowed generation does not boot, the command runs once more on the full runtime; a write that
 * began is never run twice (`./widened.ts`). A failure the call met on its own (a missing thread, a refused guard) stays
 * a failure.
 */
export const withNarrowedRuntime = <A>(options: {
  readonly only: ReadonlyArray<string>
  readonly runtime: CliRuntimeOptions
  readonly command: string
  readonly operations: ReadonlyArray<string>
  readonly contributors: Contributors
  readonly use: (kernel: KernelShape) => Effect.Effect<A, CliFailure, CliEnvironment>
}): Effect.Effect<A, CliFailure, CliRequirements> =>
  Effect.gen(function* () {
    const { withCliRuntime } = yield* Effect.promise(() => import('../runtime.ts'))
    const watch = yield* narrowWatch
    const exit = yield* Effect.exit(
      withCliRuntime(
        ({ kernel }) => onNarrowed({ kernel, watch, operations: options.operations, only: options.only, contributors: options.contributors, use: options.use }),
        {
          ...options.runtime,
          onlyBuiltins: options.only,
        },
      ),
    )
    return yield* settleNarrowed({
      exit,
      watch,
      command: options.command,
      operations: options.operations,
      full: withCliRuntime(({ kernel }) => options.use(kernel), options.runtime),
    })
  }).pipe(Effect.withSpan('cli call narrowed', { attributes: { builtins: options.only.length } }))
