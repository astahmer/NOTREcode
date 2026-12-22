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
 * The question card is a plugin's, so the terminal has to boot without the plugin that declares it. With the agent loop
 * off the row is still declaration data (the shell knows a `choice-card` exists), opening a thread asks it anyway, and the
 * operation it needs is not there: the shell records the feature as unavailable, draws no card and raises no banner.
 */
describe('the terminal with no question plugin', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'boots, draws no card and raises no banner when the agent loop is off',
      () =>
        Effect.gen(function* () {
          // The installation turns the agent loop off, which is the plugin that declares the question card.
          const home = yield* scratchHome({ plugins: { builtin: { 'agent-loop': { enabled: false } } } })
          const connection = localConnection({ home, project: null, pluginLoad: 'off', capabilities: ['models'], offlineModel: true })
          yield* Effect.addFinalizer(() => connection.close)
          const thread = yield* connection.invoke(threadsCreate, { title: 'a thread with no cards' })

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          const control = yield* Deferred.make<UiController>()
          yield* runTui({
            connection,
            color: 'none',
            onFrame: frames.onFrame,
            onControl: made => Deferred.succeed(control, made).pipe(Effect.asVoid),
          }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          // The card is a declared kind, so the row is there before the plugin that implements it is loaded.
          assert.deepStrictEqual(
            FeatureRegistry.ofKind('choice-card').map(entry => entry.feature),
            ['questions'],
          )

          // Opening the thread is what asks the feature; the sidebar lists it first, so the call is allowed.
          yield* frames.until(seen => seen.model.threads.some(listed => listed.id === thread.id))
          const made = yield* Deferred.await(control)
          const agent: UiCaller = { _tag: 'agent', name: 'tui-mcp' }
          yield* made.run('tui.thread.select', { thread: thread.id }, agent)

          const opened = yield* frames.until(frame => frame.model.selected === thread.id)
          assert.strictEqual(opened.model.selected, thread.id, 'the thread opened')
          const seen = yield* frames.until(frame => frame.model.unavailable.includes('questions'))
          assert.strictEqual(seen.model.question, null, 'no card is drawn')
          assert.notInclude(seen.text, 'Agent asks', 'nothing asks to be answered')
          // The question read hides its feature instead of printing a failure. The context read still belongs to the
          // shell (slice 4 moves it), so the one banner a missing agent loop can leave never names a question.
          assert.notInclude(seen.model.error, 'question')
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
