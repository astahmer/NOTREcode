// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Deferred, Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { type Body, createRegistry } from '../src/ui/body.ts'
import { appeared, labelBody, mounted } from './ui-host.ts'

/**
 * Make-before-break (AGENTS.md architecture rule 6, plans/30-effect-ui.md "Make-before-break reload"): a
 * plugin reload registers its kind again with the next body, and the panel keeps the body it draws until the next one
 * has loaded; a next body that fails to load keeps the previous one on the page and says so.
 */

describe('a plugin reload swaps a panel body make-before-break', () => {
  it.effect('keeps the previous body until the next one loaded, and keeps it when the next one fails', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registry.registerKind({ id: 'probe', title: 'Probe', body: () => Promise.resolve(labelBody('old')) })
      const layout = Layouts.openPanel(emptyLayout, { kind: 'probe' })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(element, '[data-label]', 'old')

      const next = Promise.withResolvers<Body<IslandParams>>()
      const asked = yield* Deferred.make<void>()
      registry.registerKind({
        id: 'probe',
        title: 'Probe',
        body: () => {
          Deferred.doneUnsafe(asked, Effect.void)
          return next.promise
        },
      })
      // The layout asked for the next body: whatever it drew on the way is on the page now.
      yield* Deferred.await(asked)
      assert.strictEqual(element.querySelector('[data-label]')?.textContent, 'old', 'the previous body stays while the next one loads')

      next.resolve(labelBody('new'))
      yield* appeared(element, '[data-label]', 'new')

      registry.registerKind({ id: 'probe', title: 'Probe', body: () => Promise.reject(new Error('the build is broken')) })
      const failure = yield* appeared(element, '[data-wb-reload-failed="probe"]')
      assert.include(failure.textContent, 'the build is broken')
      assert.strictEqual(element.querySelector('[data-label]')?.textContent, 'new', 'a next body that fails keeps the previous one')
    }),
  )

  it.effect('reload asks the same registration for its body again: a new build of its code, swapped make-before-break', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      let build = 'first build'
      registry.registerKind({ id: 'probe', title: 'Probe', body: () => Promise.resolve(labelBody(build)) })
      const layout = Layouts.openPanel(emptyLayout, { kind: 'probe' })
      const element = yield* mounted({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      yield* appeared(element, '[data-label]', 'first build')
      const before = registry.version()
      build = 'second build'
      registry.reload('probe')
      assert.isAbove(registry.version(), before, 'a reload is a registration change the layout follows')
      yield* appeared(element, '[data-label]', 'second build')
      assert.isFalse(registry.stale('probe'))
      registry.reload('nothing-registered')
      assert.isUndefined(registry.loaded('nothing-registered'), 'reloading a key nothing drew does nothing')
    }),
  )

  it('shares one load between callers, retries a failed one, and starts the next registration rather than joining the replaced load', async () => {
    const registry = createRegistry<IslandParams>()
    let calls = 0
    const first = Promise.withResolvers<Body<IslandParams>>()
    registry.registerKind({ id: 'probe', title: 'Probe', body: () => (calls++ === 0 ? first.promise : Promise.resolve(labelBody('second'))) })
    const [one, two] = [registry.load('probe'), registry.load('probe')]
    assert.strictEqual(one, two, 'concurrent callers share one load')
    first.reject(new Error('offline'))
    await one.catch(() => undefined)
    assert.isUndefined(registry.loaded('probe'))
    assert.strictEqual(await registry.load('probe').then(body => body !== undefined), true, 'a failed load is retried')

    const pending = Promise.withResolvers<Body<IslandParams>>()
    registry.registerKind({ id: 'probe', title: 'Probe', body: () => pending.promise })
    const replacedLoad = registry.load('probe')
    const latest = labelBody('latest')
    registry.registerKind({ id: 'probe', title: 'Probe', body: () => Promise.resolve(latest) })
    assert.strictEqual(await registry.load('probe'), latest, 'the latest registration loads, not the replaced one')
    pending.resolve(labelBody('replaced'))
    await replacedLoad
    assert.strictEqual(registry.loaded('probe'), latest, 'a replaced load that ends late changes nothing')
    assert.isFalse(registry.stale('probe'))
  })
})
