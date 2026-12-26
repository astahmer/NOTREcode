import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { contributeUi, type UiDeclaration } from '../src/ui.ts'
import { uiContributions } from '../src/ui-contribution.ts'
import { uiHostPlugin } from '../src/ui-host.ts'

const drawnByThePage: UiDeclaration = {
  _tag: 'StatusItem',
  plugin: 'demo',
  id: 'queue',
  title: 'Queue',
  query: { operation: 'demo.queue' },
  label: ['{count}'],
}
const card: UiDeclaration = {
  _tag: 'ContextCard',
  plugin: 'demo',
  id: 'goal',
  title: 'Goal',
  query: { operation: 'demo.goal', input: { threadId: '{threadId}' } },
  summary: ['{goal.title}'],
}
const band: UiDeclaration = {
  _tag: 'ThreadBand',
  plugin: 'demo',
  id: 'goal',
  title: 'Goal',
  rank: 100,
  query: { operation: 'demo.goal', input: { threadId: '{threadId}' } },
  counts: [{ text: ['1 goal'] }],
}

/** The server answers cards and bands drawn (`ui.contextCards`, `ui.threadBands`): their declarations were 15 kB of every cold page start. */
describe('ui.contributions without the entries the server evaluates', () => {
  it.effect('leaves out only the cards and bands, and sends them to a caller that does not say', () =>
    Effect.gen(function* () {
      const entries = [card, drawnByThePage, band]
      const demo = definePlugin({ id: 'demo', version: '1.0.0', setup: Effect.succeed([contributeUi({ plugin: 'demo', entries })]) })
      const kernel = yield* makeKernel([uiHostPlugin(), demo])

      assert.deepStrictEqual(yield* kernel.invoke(uiContributions, {}), entries)
      assert.deepStrictEqual(yield* kernel.invoke(uiContributions, { evaluated: false }), [drawnByThePage])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
