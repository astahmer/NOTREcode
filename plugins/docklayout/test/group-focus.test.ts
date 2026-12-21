// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents, type IslandParams } from '@notrecode/web-plugin'
import { Effect, Layer, Schema } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { layoutCommands, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { appeared, memoryStore } from './ui-host.ts'

/**
 * A press inside a group's body focuses that group (VS Code's editor groups), even when the body handles presses itself:
 * Effect UI hands a press only to the innermost element with a handler, so a thread's timeline used to swallow it and the
 * views that follow the focused thread kept showing the other one.
 */

const PressMessage = UiSchema.TaggedEnum({ Pressed: {} })

const pressedBody = {
  component: Html.component({ name: 'PressedBody', model: Schema.Null, message: PressMessage, events: IslandEvents }).make({
    init: () => null,
    update: { Pressed: $ => $.set(null) },
    view: h => h.div.attr('data-pressable', '').on('pointerdown', PressMessage.Pressed()).children('timeline'),
  }),
  events: IslandEvents,
}

const OpenMessage = UiSchema.TaggedEnum({ Clicked: {} })

/** A sidebar row that opens a tab of its own on click, as a thread list row does. */
const openingBody = {
  component: Html.component({ name: 'OpeningBody', model: Schema.Null, message: OpenMessage, events: IslandEvents }).make({
    init: () => null,
    update: { Clicked: $ => $.emit(IslandEvents.OpenPanel({ kind: 'pressable', params: { opened: 'yes' } })) },
    view: h => h.button.attr('data-opens', '').on('click', OpenMessage.Clicked()).children('open'),
  }),
  events: IslandEvents,
}

describe('group focus', () => {
  it.effect('focuses the group a press lands in when its body handles the press', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registry.registerKind({ id: 'pressable', title: 'Pressable', body: () => Promise.resolve(pressedBody) })
      const opened = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'pressable' }), { kind: 'pressable' })
      const [first, second] = Object.keys(opened.panels)
      if (first === undefined || second === undefined) return expect.fail('two panels')
      const left = opened.active ?? ''
      const layout = Layouts.movePanel(opened, { panel: second, to: { _tag: 'Edge', group: left, edge: 'right' } })
      const part = makeLayoutPart({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      const view = makeLayoutView(registry)
      const Host = Html.component({ name: 'GroupFocusHost', model: LayoutModel, message: LayoutMessage }).make({
        init: $ => {
          const started = part.layoutInit()
          return $.set(started.model).run(...started.commands)
        },
        update: ($, message) => {
          const next = part.layoutUpdate($.model, message)
          return $.set(next.model).run(...next.commands)
        },
        subscriptions: $ => part.layoutSubscriptions($.model, message => message),
        view: (h, model) => view(h, model, { wrap: message => message }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(memoryStore))))

      const inactive = yield* appeared(element, `[data-wb-group][data-active-group="false"]`)
      const group = inactive.getAttribute('data-wb-group') ?? ''
      const body = yield* appeared(element, `[data-wb-group="${group}"] [data-pressable]`)
      body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))

      const focused = yield* appeared(element, `[data-wb-group="${group}"][data-active-group="true"]`)
      expect(focused.getAttribute('data-wb-group')).toBe(group)
    }),
  )

  it.effect('shows the tab a press opens, though the press landed in another group', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registry.registerKind({ id: 'pressable', title: 'Pressable', body: () => Promise.resolve(pressedBody) })
      registry.registerKind({ id: 'opening', title: 'Opening', body: () => Promise.resolve(openingBody) })
      const opened = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'pressable' }), { kind: 'opening' })
      const [, second] = Object.keys(opened.panels)
      if (second === undefined) return expect.fail('two panels')
      const left = opened.active ?? ''
      const moved = Layouts.movePanel(opened, { panel: second, to: { _tag: 'Edge', group: left, edge: 'right' } })
      const layout = Layouts.focusGroup(moved, { group: left })
      const part = makeLayoutPart({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
      const view = makeLayoutView(registry)
      // The press's focus comes in after the open its click made: the model it leaves is the answer.
      let pressed: (model: LayoutModel) => void = () => undefined
      const afterPress = new Promise<LayoutModel>(resolve => (pressed = resolve))
      const Host = Html.component({ name: 'GroupOpenHost', model: LayoutModel, message: LayoutMessage }).make({
        init: $ => {
          const started = part.layoutInit()
          return $.set(started.model).run(...started.commands)
        },
        update: ($, message) => {
          const next = part.layoutUpdate($.model, message)
          if (message._tag === 'PressedGroup' || message._tag === 'FocusedGroup') pressed(next.model)
          return $.set(next.model).run(...next.commands)
        },
        subscriptions: $ => part.layoutSubscriptions($.model, message => message),
        view: (h, model) => view(h, model, { wrap: message => message }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(memoryStore))))

      // A browser hands the press and its click over before the press's focus is read: both land in one task here.
      const button = yield* appeared(element, `[data-wb-group][data-active-group="false"] [data-opens]`)
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))

      const model = yield* Effect.promise(() => afterPress)
      const added = Object.keys(model.layout.panels).find(panel => layout.panels[panel] === undefined) ?? ''
      expect(model.layout.active).toBe(Layouts.groupOf(model.layout, added)?.id)
    }),
  )
})
