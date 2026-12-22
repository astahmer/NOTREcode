import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { threadsCreate } from '@notrecode/threads/contracts'
import type { UiCaller, UiController } from '@notrecode/ui-control'
import { Deferred, Effect } from 'effect'
import * as Terminal from 'effect/Terminal'
import { FeatureRegistry } from '../src/app/features/index.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome } from './harness.ts'

/**
 * The mode chip and its context read belong to the plugin that owns the agent loop, so the terminal has to boot without
 * it: the row is declaration data, opening a thread asks it, and the missing operation marks the feature unavailable
 * instead of printing a failure. No chip, no banner, nothing to read.
 */
describe('the terminal with no context plugin', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'boots, draws no mode chip and raises no banner when the agent loop is off',
      () =>
        Effect.gen(function* () {
          // The installation turns the agent loop off, which is the plugin that declares the context read.
          const home = yield* scratchHome({ plugins: { builtin: { 'agent-loop': { enabled: false } } } })
          const connection = localConnection({ home, project: null, pluginLoad: 'off', capabilities: ['models'], offlineModel: true })
          yield* Effect.addFinalizer(() => connection.close)
          const thread = yield* connection.invoke(threadsCreate, { title: 'a thread with no context' })

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          const control = yield* Deferred.make<UiController>()
          yield* runTui({
            connection,
            color: 'none',
            onFrame: frames.onFrame,
            onControl: made => Deferred.succeed(control, made).pipe(Effect.asVoid),
          }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          assert.deepStrictEqual(
            FeatureRegistry.ofKind('context-source').map(entry => entry.feature),
            ['context'],
          )

          yield* frames.until(seen => seen.model.threads.some(listed => listed.id === thread.id))
          const made = yield* Deferred.await(control)
          const agent: UiCaller = { _tag: 'agent', name: 'tui-mcp' }
          yield* made.run('tui.thread.select', { thread: thread.id }, agent)

          const seen = yield* frames.until(frame => frame.model.unavailable.includes('context'))
          assert.strictEqual(seen.model.context, null, 'no context was read')
          assert.notInclude(seen.text, ' plan ', 'the status line draws no mode chip')
          // The read hides its feature instead of printing a failure. The agent-events watch is still assembled by the
          // runtime (a subscription a feature will declare later), so the one banner left never names this read.
          assert.notInclude(seen.model.error, 'context')
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
