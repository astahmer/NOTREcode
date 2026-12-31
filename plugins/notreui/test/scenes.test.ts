// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { evaluateProgram } from '../src/lang/evaluate.ts'
import { parseProgram } from '../src/lang/parse.ts'
import card from '../src/ui/card.ts'
import saved from '../src/ui/saved.ts'
import scenes, { programs, propsOf } from '../ui/scenes.ts'

/**
 * The card's scenes (`plugins/notreui/ui/scenes.ts`): every scene's comment holds a real program, and the real card island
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
    const params = IslandParams.of({ threadId: 't1', name: 'notreui' })
    const client = KernelClient.of(kernel.client)
    // Each island is mounted on its own: a union of the two components would not type as one mountable component.
    if (island === 'card')
      yield* BrowserHost.mountEffect(card.component.pipe(Component.provide([Layer.succeed(IslandParams, params)])), propsOf(id), element, { head: false }).pipe(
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

const busy = (element: Element) => element.querySelector('[data-notreui-card-island]')?.getAttribute('aria-busy')

const loaded = (id: string) =>
  Effect.gen(function* () {
    const mounted = yield* mountScene(id)
    yield* settled(mounted.element, () => busy(mounted.element) === 'false')
    assert.deepStrictEqual(mounted.kernel.refusedCalls(), [])

    return mounted.element
  })

describe('the notreui scenes', () => {
  it('declares the entry states, the answered checkpoint, and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/notreui/ui/scenes.ts', scenes }]), [
      'notreui-building',
      'notreui-building-partial',
      'notreui-building-partial-phone',
      'notreui-empty',
      'notreui-error',
      'notreui-loading',
      'notreui-look-only',
      'notreui-look-only-phone',
      'notreui-phone',
      'notreui-phone-answered',
      'notreui-populated',
      'notreui-populated-answered',
      'notreui-saved',
      'notreui-saved-phone',
    ])
    const cardScenes = scenes.scenes.map(scene => scene.id).filter(id => !id.startsWith('notreui-saved'))
    assert.deepStrictEqual(Object.keys(programs).sort(), cardScenes.sort())
  })

  it('hands every scene but the empty, building and error ones a program with no line left out', () => {
    for (const [id, source] of Object.entries(programs)) {
      const evaluation = evaluateProgram(parseProgram(source), { card: { vars: {}, initials: {} }, shared: { vars: {}, initials: {} } })
      // Cut in the middle of a line on purpose; the test below reads what it draws.
      if (id.startsWith('notreui-building')) continue
      if (id === 'notreui-error') assert.isAbove(evaluation.diagnostics.length, 0, id)
      else assert.deepStrictEqual(evaluation.diagnostics, [], id)
    }
  })

  it.live('loading: the card draws its starting values, busy and locked, while the read is parked', () =>
    Effect.gen(function* () {
      const { element } = yield* mountScene('notreui-loading')
      yield* settled(element, () => element.textContent?.includes('Weekly revenue') === true)
      assert.strictEqual(busy(element), 'true')
      const suggestion = [...element.querySelectorAll('button')].find(button => button.textContent?.includes('Why did Friday spike?'))
      assert.isTrue(suggestion?.disabled)
    }).pipe(Effect.scoped),
  )

  it.live('building: a comment still streaming draws the placeholder and reads nothing', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const { element } = yield* mountScene('notreui-building', 'card', asked)
      yield* settled(element, () => element.querySelector('[data-notreui-building]') !== null)
      assert.include(element.textContent, 'Building card…')
      assert.strictEqual(element.querySelector('[data-notreui-building]')?.getAttribute('role'), 'status')
      assert.isNotNull(element.querySelector('[data-notreui-building] [data-shimmer]'))
      assert.isNull(element.querySelector('[data-notreui-actions]'))
      assert.deepStrictEqual(asked, [])
    }).pipe(Effect.scoped),
  )

  it.live('building-partial: the parts that have arrived draw, locked, with nothing left out named and nothing read', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const { element } = yield* mountScene('notreui-building-partial', 'card', asked)
      yield* settled(element, () => element.querySelector('[data-notreui-building]') !== null)
      for (const drawn of ['Weekly revenue', '$48,210', 'Headphones', 'Building card…']) assert.include(element.textContent, drawn)
      assert.isNotNull(element.querySelector('svg title'))
      assert.strictEqual(element.querySelectorAll('tbody tr').length > 0, true)
      assert.notInclude(element.textContent, '13,400')
      assert.strictEqual(busy(element), 'true')
      for (const absent of ['[data-notreui-actions]', '[data-notreui-diagnostics]', '[data-notreui-fallback]']) assert.isNull(element.querySelector(absent))
      assert.deepStrictEqual(asked, [])
    }).pipe(Effect.scoped),
  )

  it.live('empty: an empty comment shows its program instead of a blank space', () =>
    Effect.gen(function* () {
      const element = yield* loaded('notreui-empty')
      assert.isNotNull(element.querySelector('[data-notreui-fallback]'))
    }).pipe(Effect.scoped),
  )

  it.live('error: the card draws what parses and folds the lines left out', () =>
    Effect.gen(function* () {
      const element = yield* loaded('notreui-error')
      assert.include(element.textContent, 'Release checklist')
      assert.isNotNull(element.querySelector('[data-notreui-diagnostics]'))
    }).pipe(Effect.scoped),
  )

  it.live('populated: the dashboard draws its metrics, its chart with a title and its table', () =>
    Effect.gen(function* () {
      const element = yield* loaded('notreui-populated')
      assert.include(element.textContent, 'Revenue')
      assert.include(element.textContent, '$48,210')
      assert.isNotNull(element.querySelector('svg title'))
      assert.isNotNull(element.querySelector('table'))
      assert.strictEqual(element.querySelector('[data-notreui-card-island]')?.getAttribute('data-notreui-locked'), 'false')
    }).pipe(Effect.scoped),
  )

  it.live('answered: the card is locked, the pressed button named in the strip, and Change is offered', () =>
    Effect.gen(function* () {
      const element = yield* loaded('notreui-populated-answered')
      assert.strictEqual(element.querySelector('[data-notreui-card-island]')?.getAttribute('data-notreui-locked'), 'true')
      const buttons = [...element.querySelectorAll('button')]
      assert.isTrue(buttons.find(button => button.textContent?.includes('Roll back'))?.disabled)
      const change = buttons.find(button => button.textContent?.trim() === 'Change')
      assert.isDefined(change)
      assert.isFalse(change?.disabled)
      assert.include(element.querySelector('[data-notreui-answered]')?.getAttribute('data-notreui-answered'), 'Promote to 100%')
    }).pipe(Effect.scoped),
  )

  it.live('saved: the panel lists the pinned and imported cards, each with its actions', () =>
    Effect.gen(function* () {
      const { element, kernel } = yield* mountScene('notreui-saved', 'saved')
      yield* settled(element, () => element.querySelectorAll('[data-notreui-saved-list] > li').length === 3)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
      for (const title of ['Weekly revenue', 'Canary deploy', 'Release checklist']) assert.include(element.textContent, title)
    }).pipe(Effect.scoped),
  )
})
