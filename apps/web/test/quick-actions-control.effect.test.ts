// @vitest-environment happy-dom
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { assert, describe, it } from '@effect/vitest'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { Effect, Layer } from 'effect'
import { mountIsland } from '../src/web/effect-ui/island.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { quickActionsControl } from '../src/web/views/quick-actions-control.ts'
import { appeared } from './fixtures/appeared.ts'

/**
 * The Phone › Quick actions setting control (`quick-actions-control.ts`): the shell's default `SettingControl` for an
 * `x-kind: 'command'` list. It draws the bound actions in order, marks one whose command no longer resolves (its
 * plugin is off) by its id and dimmed, moves and removes with `IslandEvents.SettingChanged`, keeps the last action,
 * and disables Add at four.
 */

const params = (value: ReadonlyArray<string>) => ({
  id: 'setting-web-quickActions',
  setting: 'web.quickActions',
  label: 'web.quickActions',
  kind: 'command',
  value: JSON.stringify(value),
  requires: '[]',
  optional: 'false',
  invalid: 'false',
})

const settled = (holds: () => boolean) => Effect.yieldNow.pipe(Effect.repeat({ until: holds }))

const mountControl = (element: Element, value: ReadonlyArray<string>, events: Array<typeof IslandEvents.Type>, client: Layer.Layer<KernelClient>) =>
  mountIsland({
    component: quickActionsControl.component,
    events: IslandEvents,
    props: {},
    element,
    layer: Layer.merge(client, Layer.succeed(IslandParams, IslandParams.of(params(value)))),
    onEvent: event => events.push(event),
  })

/** A press, a move or a release of the one pointer the list sees. */
const pointer = (target: EventTarget, type: 'pointerdown' | 'pointermove' | 'pointerup', init: PointerEventInit = {}) =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1, button: 0, ...init }))

const escape = () => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })

const rowOf = (element: HTMLElement, id: string) => element.querySelector<HTMLElement>(`[data-quick-action-row="${id}"]`)

/** The rows' boxes, 40 px high at `index * 40`: the landing reads them, and happy-dom measures none. */
const boxed = (element: HTMLElement) => {
  for (const [index, row] of [...element.querySelectorAll<HTMLElement>('[data-quick-action-row]')].entries()) {
    row.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: index * 40, width: 240, height: 40 })
  }
}

/** The handle of the action `id`, ready to take the pointer: happy-dom has no pointer capture. */
const gripOf = (element: HTMLElement, id: string) => {
  const grip = element.querySelector<HTMLElement>(`[data-quick-action-grip="${id}"]`)
  if (grip !== null && typeof grip.setPointerCapture !== 'function') grip.setPointerCapture = () => undefined
  return grip
}

describe('the Phone quick actions setting control', () => {
  it.effect('draws the bound list, dimming an unresolved command, and emits a new order on move and a shorter list on remove', () =>
    Effect.gen(function* () {
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const events: Array<typeof IslandEvents.Type> = []
      const scene = yield* SceneKernel.make({ scene: 'quick-actions-control-move', fixtures: [] })
      yield* mountControl(element, ['new-thread', 'page.gone.command'], events, Layer.succeed(KernelClient, KernelClient.of(scene.client)))

      const first = yield* appeared(element, '[data-quick-action-row="new-thread"]', /New thread/u)
      assert.strictEqual(first.getAttribute('data-unresolved'), 'false')
      const gone = yield* appeared(element, '[data-quick-action-row="page.gone.command"]', /page\.gone\.command/u)
      assert.strictEqual(gone.getAttribute('data-unresolved'), 'true', 'a command whose plugin is off keeps its row, dimmed')
      assert.strictEqual(element.querySelector('[data-quick-action-add="setting-web-quickActions"]')?.getAttribute('disabled'), null)
      assert.isDefined(
        [...element.querySelectorAll('span')].find(span => span.textContent === '2 of 4 bound'),
        'under four bound, the counter names how many are bound',
      )

      const up = element.querySelector<HTMLElement>('[data-quick-action-up="page.gone.command"]')
      assert.isNotNull(up)
      up?.click()
      yield* settled(() => events.length >= 1)
      assert.deepStrictEqual(events[0], IslandEvents.SettingChanged({ value: ['page.gone.command', 'new-thread'] }))

      const remove = element.querySelector<HTMLElement>('[data-quick-action-remove="new-thread"]')
      assert.isNotNull(remove)
      remove?.click()
      yield* settled(() => events.length >= 2)
      assert.deepStrictEqual(events[1], IslandEvents.SettingChanged({ value: ['page.gone.command'] }))
      yield* settled(() => element.querySelector<HTMLButtonElement>('[data-quick-action-remove="page.gone.command"]')?.disabled === true)
      assert.isTrue(
        element.querySelector<HTMLButtonElement>('[data-quick-action-remove="page.gone.command"]')?.disabled === true,
        'the last bound action cannot be removed',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('disables Add once four actions are bound, with the ends’ move buttons disabled', () =>
    Effect.gen(function* () {
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const events: Array<typeof IslandEvents.Type> = []
      const scene = yield* SceneKernel.make({ scene: 'quick-actions-control-full', fixtures: [] })
      yield* mountControl(element, ['new-thread', 'search', 'inbox', 'settings'], events, Layer.succeed(KernelClient, KernelClient.of(scene.client)))

      const rows = yield* appeared(element, '[data-quick-action-row="settings"]')
      assert.isNotNull(rows)
      assert.strictEqual(element.querySelectorAll('[data-quick-action-row]').length, 4)
      const add = element.querySelector<HTMLButtonElement>('[data-quick-action-add="setting-web-quickActions"]')
      assert.isNotNull(add)
      assert.isTrue(add?.disabled === true, 'Add is disabled at four bound actions')
      assert.isDefined(
        [...element.querySelectorAll('span')].find(span => span.textContent === 'Full: remove one to add'),
        'at four bound the counter says how to make room',
      )
      assert.isTrue(element.querySelector<HTMLButtonElement>('[data-quick-action-up="new-thread"]')?.disabled === true)
      assert.isTrue(element.querySelector<HTMLButtonElement>('[data-quick-action-down="settings"]')?.disabled === true)
    }).pipe(Effect.scoped),
  )
  // Owner 2026-12-27: a person orders the phone's actions by hand, so a handle carries a row where two button presses
  // per place did. A mouse, a pen and a finger drag the same one.
  it.effect('drags the first action below the last: the line goes under it, and the release writes the new order once', () =>
    Effect.gen(function* () {
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const events: Array<typeof IslandEvents.Type> = []
      const scene = yield* SceneKernel.make({ scene: 'quick-actions-control-drag', fixtures: [] })
      yield* mountControl(element, ['new-thread', 'search', 'inbox'], events, Layer.succeed(KernelClient, KernelClient.of(scene.client)))
      yield* appeared(element, '[data-quick-action-row="inbox"]', /Inbox/u)
      boxed(element)

      const grip = gripOf(element, 'new-thread')
      assert.isNotNull(grip, 'each row has a handle to drag')
      pointer(grip, 'pointerdown', { clientY: 10 })
      // Past the middle of the last row: the row would land after it, and that is where the line goes.
      pointer(window, 'pointermove', { clientY: 130 })
      yield* settled(() => rowOf(element, 'inbox')?.getAttribute('data-drop-edge') === 'after')
      assert.strictEqual(rowOf(element, 'inbox')?.getAttribute('data-drop-edge'), 'after')
      assert.strictEqual(rowOf(element, 'new-thread')?.getAttribute('data-dragging'), '', 'the carried row fades')
      assert.deepStrictEqual(events, [], 'a line drawn writes nothing')

      pointer(window, 'pointerup', { clientY: 130 })
      yield* settled(() => events.length >= 1)
      assert.deepStrictEqual(events, [IslandEvents.SettingChanged({ value: ['search', 'inbox', 'new-thread'] })], 'one write, of the new order')
      assert.deepStrictEqual(
        [...element.querySelectorAll('[data-quick-action-row]')].map(row => row.getAttribute('data-quick-action-row')),
        ['search', 'inbox', 'new-thread'],
        'the list draws the order it wrote',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('Escape puts the carried row back: no line, the same order and nothing written', () =>
    Effect.gen(function* () {
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const events: Array<typeof IslandEvents.Type> = []
      const scene = yield* SceneKernel.make({ scene: 'quick-actions-control-drag-escape', fixtures: [] })
      yield* mountControl(element, ['new-thread', 'search', 'inbox'], events, Layer.succeed(KernelClient, KernelClient.of(scene.client)))
      yield* appeared(element, '[data-quick-action-row="inbox"]', /Inbox/u)
      boxed(element)

      const grip = gripOf(element, 'new-thread')
      assert.isNotNull(grip)
      pointer(grip, 'pointerdown', { clientY: 10 })
      pointer(window, 'pointermove', { clientY: 130 })
      yield* settled(() => rowOf(element, 'inbox')?.getAttribute('data-drop-edge') === 'after')

      const pressed = escape()
      window.dispatchEvent(pressed)
      yield* settled(() => element.querySelector('[data-quick-action-row][data-drop-edge]') === null)
      assert.isTrue(pressed.defaultPrevented, 'the drag takes the Escape, so the dialog around it stays open')
      assert.strictEqual(rowOf(element, 'new-thread')?.getAttribute('data-dragging'), null, 'the row is drawn where it was')
      // The release after a cancelled drag reports nothing at all.
      pointer(window, 'pointerup', { clientY: 130 })
      yield* settled(() => element.querySelector('[data-quick-action-row][data-drop-edge]') === null)
      assert.deepStrictEqual(events, [], 'Escape writes nothing')
      assert.deepStrictEqual(
        [...element.querySelectorAll('[data-quick-action-row]')].map(row => row.getAttribute('data-quick-action-row')),
        ['new-thread', 'search', 'inbox'],
        'the order stays as it was',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('one bound action has no handle: there is nothing to reorder', () =>
    Effect.gen(function* () {
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const events: Array<typeof IslandEvents.Type> = []
      const scene = yield* SceneKernel.make({ scene: 'quick-actions-control-single', fixtures: [] })
      yield* mountControl(element, ['new-thread'], events, Layer.succeed(KernelClient, KernelClient.of(scene.client)))
      yield* appeared(element, '[data-quick-action-row="new-thread"]', /New thread/u)
      assert.strictEqual(element.querySelectorAll('[data-quick-action-row]').length, 1)
      assert.isNull(element.querySelector('[data-quick-action-grip]'), 'one action has no order to change')
    }).pipe(Effect.scoped),
  )
})
