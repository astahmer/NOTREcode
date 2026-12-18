import { Component } from '@effect/ui'
import { TestHost } from '@effect/ui/testing'
import { Console, Effect, Schema } from 'effect'

/**
 * The child that answers what a running page cannot ask itself: once a lazily loaded component is unmounted, can the
 * collector reach it?
 *
 * Each round mounts a fresh root around a fresh `Component.lazy`, waits for the module to settle (Effect UI mounts the
 * loaded component outside any render, through its kernel's `settle`), then closes the root. A `FinalizationRegistry`
 * watches the component each round loaded; only collection proves nothing still holds the round's records and nodes.
 *
 * Run: `node --expose-gc apps/web/test/fixtures/ui-settle-collect.ts [--rounds 40]`. It prints one JSON line.
 */

const roundsFlag = process.argv.indexOf('--rounds')
const rounds = roundsFlag === -1 ? 40 : Number(process.argv[roundsFlag + 1])

const collected = new Set<number>()
const registry = new FinalizationRegistry<number>(round => collected.add(round))

const mountRound = (round: number) =>
  Effect.gen(function* () {
    const Page = Component.define({ name: 'Page', model: Schema.Null, message: Schema.Never }).make({
      init: () => null,
      update: $ => $.model,
      view: h => h.text(`page ${round}`),
    })
    registry.register(Page, round)
    const LazyPage = Component.lazy('LazyPage', () => Promise.resolve(Page))
    const App = Component.define({ name: 'App', model: Schema.Null, message: Schema.Never }).make({
      init: () => null,
      update: $ => $.model,
      view: h => h.el('p', LazyPage(h, { props: {}, fallback: () => h.text('loading') })),
    })
    const root = yield* TestHost.mount(App, {})
    yield* TestHost.settle

    return root.text()
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()))

const collect = Effect.promise(async () => {
  const gc = globalThis.gc
  if (gc === undefined) return false
  for (let pass = 0; pass < 6; pass++) {
    gc()
    // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- a zero-delay macrotask, not a wait: no Effect primitive yields to the task queue
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  return true
})

const main = Effect.gen(function* () {
  const shown: Array<string> = []
  for (let round = 0; round < rounds; round++) shown.push(yield* mountRound(round))
  const forced = yield* collect
  if (!forced) {
    yield* Console.log(JSON.stringify({ failed: 'gc is not exposed', hint: 'Run the child with node --expose-gc' }))
    return
  }
  yield* Console.log(JSON.stringify({ rounds, settled: shown.filter(text => text.startsWith('page ')).length, collected: collected.size }))
})

Effect.runPromise(main).catch(error => {
  console.log(JSON.stringify({ failed: String(error), hint: 'Run the child by hand: node --expose-gc apps/web/test/fixtures/ui-settle-collect.ts' }))
})
