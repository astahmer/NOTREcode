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
})
