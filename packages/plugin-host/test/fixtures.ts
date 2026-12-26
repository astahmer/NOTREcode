import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Latch, Schema, Stream } from 'effect'

export const greet = defineOperation({
  id: 'demo.greet',
  kind: 'query',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.String,
})

export const ticker = defineOperation({
  id: 'demo.ticker',
  kind: 'subscription',
  input: Schema.Struct({}),
  output: Schema.String,
  onGenerationChange: 'restart',
})

/** Answers with a value fixed when its module was imported, so a test can tell a reused module from a re-imported one. */
export const born = defineOperation({
  id: 'demo.born',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Number,
})

export const explode = defineOperation({
  id: 'demo.explode',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.String,
})

/** Its default implementation is a bug that throws before it returns an Effect: a defect from a plugin that never reloads. */
export const crash = defineOperation({
  id: 'demo.crash',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.String,
})

/** Stable base: contracts and defaults never reload, so operation identity survives every generation. */
export const basePlugin = definePlugin({
  id: 'base',
  version: '1.0.0',
  operations: [greet, ticker, born, explode, crash],
  setup: Effect.succeed([
    contribute(greet).impl({ name: 'default', strength: 'default', run: input => Effect.succeed(`hello ${input.name}`) }),
    // One element plus a never-ending tail: the kernel completes a restart subscription whose stream ends, so a live one is needed to test the restart.
    contribute(ticker).impl({ name: 'default', strength: 'default', run: () => Stream.concat(Stream.make('tick'), Stream.never) }),
    contribute(born).impl({ name: 'default', strength: 'default', run: () => Effect.succeed(0) }),
    contribute(explode).impl({ name: 'default', strength: 'default', run: () => Effect.succeed('calm') }),
    contribute(crash).impl({
      name: 'default',
      strength: 'default',
      run: () => {
        throw new Error('base bug')
      },
    }),
  ]),
})

/** Lets a test hold a plugin's `check` export open: the check signals `started`, then waits for `open`. */
export const gates = new Map<string, { readonly started: Deferred.Deferred<void>; readonly open: Latch.Latch }>()

/**
 * The gated check's body, called by name from the plugin source the test writes to disk (`greeter.plugin.ts`), so no
 * module imports it and the unused-code gate cannot see the reference.
 * @public
 */
export const gate = (name: string) =>
  Effect.suspend(() => {
    const found = gates.get(name)
    return found ? Effect.andThen(Deferred.succeed(found.started, undefined), found.open.await) : Effect.void
  })

export const exposedTools = defineOperation({
  id: 'tools.exposed',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ _tag: Schema.Literal('Tool'), operation: Schema.String })),
})

export const uiEntries = defineOperation({
  id: 'ui.contributions',
  kind: 'query',
  input: Schema.Struct({ slot: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Schema.Struct({ _tag: Schema.Literal('SlotItem'), plugin: Schema.String, slot: Schema.String, id: Schema.String })),
})

export const catalogPlugin = definePlugin({
  id: 'catalog',
  version: '1.0.0',
  operations: [exposedTools, uiEntries],
  setup: Effect.succeed([
    contribute(exposedTools).impl({ name: 'default', strength: 'default', run: () => Effect.succeed([]) }),
    contribute(uiEntries).impl({ name: 'default', strength: 'default', run: () => Effect.succeed([]) }),
  ]),
})
