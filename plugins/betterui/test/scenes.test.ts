// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { evaluateProgram } from '../src/lang/evaluate.ts'
import { parseProgram } from '../src/lang/parse.ts'
import card from '../src/ui/card.ts'
import saved from '../src/ui/saved.ts'
import scenes, { paramsOf, programs } from '../ui/scenes.ts'

/**
 * The card's scenes (`plugins/betterui/ui/scenes.ts`): every scene's comment holds a real program, and the real card island
 * mounted on each scene's fake kernel draws what the scene's label promises, with no call the scene leaves unanswered.
 */

const sceneOf = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  if (found === undefined) throw new Error(`scene ${id} is not declared`)
  return found
}

/** Mounts the card as the viewer does: the scene's comment, thread `t1`, the scene's fake kernel as the page's connection. */
const mountScene = (id: string, island: 'card' | 'saved' = 'card', asked: Array<string> = []) =>
  Effect.gen(function* () {
    const kernel = yield* SceneKernel.make({
      scene: id,
      fixtures: sceneOf(id).fixtures,
      park: operation => {
        asked.push(operation)
        return sceneOf(id).state === 'loading' && !sceneOf(id).fixtures.some(fixture => fixture.operation === operation)
      },
    })
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement('div'))),
      created => Effect.sync(() => created.remove()),
    )
    const params = IslandParams.of({ threadId: 't1', ...paramsOf(id) })
    const client = KernelClient.of(kernel.client)
    // Each island is mounted on its own: a union of the two components would not type as one mountable component.
    if (island === 'card')
      yield* BrowserHost.mountEffect(card.component.pipe(Component.provide([Layer.succeed(IslandParams, params)])), {}, element, { head: false }).pipe(
        Effect.provideService(KernelClient, client),
      )
    else yield* BrowserHost.mountEffect(saved.component, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))

    return { element, kernel }
  })

/** Resolves once `predicate` holds: the island's reads answer on their own fibers. */
const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  }).pipe(Effect.timeout('3 seconds'))

const busy = (element: Element) => element.querySelector('[data-betterui-card-island]')?.getAttribute('aria-busy')

const loaded = (id: string) =>
  Effect.gen(function* () {
    const mounted = yield* mountScene(id)
    yield* settled(mounted.element, () => busy(mounted.element) === 'false')
    assert.deepStrictEqual(mounted.kernel.refusedCalls(), [])

    return mounted.element
  })

describe('the betterui scenes', () => {
  it('declares the entry states, the wizard and answered checkpoints, and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/betterui/ui/scenes.ts', scenes }]), [
      'betterui-building',
      'betterui-empty',
      'betterui-error',
      'betterui-loading',
      'betterui-phone',
      'betterui-phone-answered',
      'betterui-populated',
      'betterui-populated-answered',
      'betterui-populated-wizard',
      'betterui-saved',
      'betterui-saved-phone',
    ])
    const cardScenes = scenes.scenes.map(scene => scene.id).filter(id => !id.startsWith('betterui-saved'))
    assert.deepStrictEqual(Object.keys(programs).sort(), cardScenes.sort())
  })

  it('hands every scene but the empty and error ones a program with no line left out', () => {
    for (const [id, source] of Object.entries(programs)) {
      const evaluation = evaluateProgram(parseProgram(source), { card: { vars: {}, initials: {} }, shared: { vars: {}, initials: {} } })
      if (id === 'betterui-error') assert.isAbove(evaluation.diagnostics.length, 0, id)
      else assert.deepStrictEqual(evaluation.diagnostics, [], id)
    }
  })

  it.live('loading: the card draws its starting values, busy and locked, while the read is parked', () =>
    Effect.gen(function* () {
      const { element } = yield* mountScene('betterui-loading')
      yield* settled(element, () => element.textContent?.includes('Weekly revenue') === true)
      assert.strictEqual(busy(element), 'true')
      const suggestion = [...element.querySelectorAll('button')].find(button => button.textContent?.includes('Why did Friday spike?'))
      assert.isTrue(suggestion?.disabled)
    }).pipe(Effect.scoped),
  )

  it.live('building: a comment still streaming draws the placeholder and reads nothing', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const { element } = yield* mountScene('betterui-building', 'card', asked)
      yield* settled(element, () => element.querySelector('[data-betterui-building]') !== null)
      assert.include(element.textContent, 'Building view…')
      assert.strictEqual(element.querySelector('[data-betterui-building]')?.getAttribute('role'), 'status')
      assert.isNotNull(element.querySelector('[data-betterui-building] [data-shimmer]'))
      assert.isNull(element.querySelector('[data-betterui-actions]'))
      assert.deepStrictEqual(asked, [])
    }).pipe(Effect.scoped),
  )

  it.live('empty: an empty comment shows its program instead of a blank space', () =>
    Effect.gen(function* () {
      const element = yield* loaded('betterui-empty')
      assert.isNotNull(element.querySelector('[data-betterui-fallback]'))
    }).pipe(Effect.scoped),
  )

  it.live('error: the card draws what parses and folds the lines left out', () =>
    Effect.gen(function* () {
      const element = yield* loaded('betterui-error')
      assert.include(element.textContent, 'Release checklist')
      assert.isNotNull(element.querySelector('[data-betterui-diagnostics]'))
    }).pipe(Effect.scoped),
  )

  it.live('populated: the dashboard draws its metrics, its chart with a title and its table', () =>
    Effect.gen(function* () {
      const element = yield* loaded('betterui-populated')
      assert.include(element.textContent, 'Revenue')
      assert.include(element.textContent, '$48,210')
      assert.isNotNull(element.querySelector('svg title'))
      assert.isNotNull(element.querySelector('table'))
      assert.strictEqual(element.querySelector('[data-betterui-card-island]')?.getAttribute('data-betterui-locked'), 'false')
    }).pipe(Effect.scoped),
  )

  it.live('wizard: the first step shows its fields and a Next button', () =>
    Effect.gen(function* () {
      const element = yield* loaded('betterui-populated-wizard')
      assert.include(element.textContent, 'People')
      assert.notInclude(element.textContent, 'Allergies')
      assert.isDefined([...element.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Next'))
    }).pipe(Effect.scoped),
  )

  it.live('answered: the choice is locked, its pick named in the strip, and Change is offered', () =>
    Effect.gen(function* () {
      const element = yield* loaded('betterui-populated-answered')
      assert.strictEqual(element.querySelector('[data-betterui-card-island]')?.getAttribute('data-betterui-locked'), 'true')
      const buttons = [...element.querySelectorAll('button')]
      assert.isTrue(buttons.find(button => button.textContent?.includes('Blue-green'))?.disabled)
      const change = buttons.find(button => button.textContent?.trim() === 'Change')
      assert.isDefined(change)
      assert.isFalse(change?.disabled)
      assert.include(element.textContent, 'Canary')
    }).pipe(Effect.scoped),
  )

  it.live('saved: the panel lists the pinned and imported cards, each with its actions', () =>
    Effect.gen(function* () {
      const { element, kernel } = yield* mountScene('betterui-saved', 'saved')
      yield* settled(element, () => element.querySelectorAll('[data-betterui-saved-list] > li').length === 3)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
      for (const title of ['Weekly revenue', 'Deploy strategy', 'Release checklist']) assert.include(element.textContent, title)
    }).pipe(Effect.scoped),
  )
})
