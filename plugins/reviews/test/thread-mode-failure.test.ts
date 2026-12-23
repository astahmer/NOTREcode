import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { configResolve, ConfigResolveFailed } from '@notrecode/runtime-contracts/config-resolve'
import { Cause, Effect, Exit, Option } from 'effect'
import { configThreadMode } from '../src/reviews-plugin.ts'

/**
 * The thread mode a review gate reads comes from `config.resolve`, which belongs to another plugin. Its absence is a
 * normal installation (no thread settings); a failure it reports is a setting that could not be read; a defect is a bug
 * in that plugin. Only the first two may become "no thread mode": a gate that silently falls back to the default mode
 * when the config plugin dies reviews with the wrong rules, and says nothing.
 */

const configPlugin = (id: string, run: () => Effect.Effect<never, ConfigResolveFailed>): Plugin<never> =>
  definePlugin({
    id,
    version: '1.0.0',
    operations: [configResolve],
    setup: Effect.succeed([contribute(configResolve).impl({ name: id, run })]),
  })

/** A `config.resolve` that dies: not an answer, a bug in the plugin that owns it. */
const configThatDies = definePlugin({
  id: 'config-dies',
  version: '1.0.0',
  operations: [configResolve],
  setup: Effect.succeed([contribute(configResolve).impl({ name: 'dies', run: () => Effect.die(new Error('the config store is corrupt')) })]),
})

/** A `config.resolve` that reports a typed failure: the setting exists and cannot be read. */
const configThatFails = configPlugin('config-fails', () =>
  Effect.fail(
    new ConfigResolveFailed({ key: 'reviews.mode', message: 'the config store is unreadable', hint: 'Check that the data directory is writable, then retry.' }),
  ),
)

const threadModeOf = (config: Plugin<never> | undefined) =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* makeKernel(config === undefined ? [] : [config])
      return yield* Effect.exit(configThreadMode('thread-1').pipe(Effect.provideService(Kernel, kernel)))
    }),
  )

describe('a review gate reading the thread mode', () => {
  it.effect('does not fall back to the default mode when config.resolve dies', () =>
    Effect.map(threadModeOf(configThatDies), exit => {
      assert.isTrue(Exit.isFailure(exit), 'a dying config.resolve must not answer "no thread mode"')
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause), 'the defect stays a defect')
    }),
  )

  it.effect('answers no thread mode when config.resolve is not loaded', () =>
    Effect.map(threadModeOf(undefined), exit => {
      assert.isTrue(Exit.isSuccess(exit))
      assert.isTrue(Exit.isSuccess(exit) && Option.isNone(exit.value))
    }),
  )

  it.effect('answers no thread mode when config.resolve reports a failure, not a defect', () =>
    Effect.map(threadModeOf(configThatFails), exit => {
      assert.isTrue(Exit.isSuccess(exit), 'a typed failure is not a defect: the thread simply has no mode of its own')
      assert.isTrue(Exit.isSuccess(exit) && Option.isNone(exit.value))
    }),
  )
})
