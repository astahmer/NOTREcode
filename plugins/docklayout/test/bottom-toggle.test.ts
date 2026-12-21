// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, expect, it } from '@effect/vitest'
import { IslandEvents, type IslandParams } from '@notrecode/web-plugin'
import { Effect, Layer, Schema } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { layoutCommands, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { appeared, layoutHost, memoryStore, registerDemoKinds } from './ui-host.ts'

/**
 * The lead's review of round 33: the bottom panel hides and maximizes as VS Code's Panel does, instead of a minimised
 * tab-strip state. Hide takes it away whole (strip included) and the same toggle brings it back as it was, height and
 * maximized state included; hidden, its views stay mounted, so a terminal keeps its process and its scroll. Opening a
 * drawer view reveals it. A status bar item counts its views and flashes a dot when a hidden one reports a failure.
 */
const AlertMessage = UiSchema.TaggedEnum({ Pressed: {} })
const alertBody = {
  component: Html.component({ name: 'AlertBody', model: Schema.Null, message: AlertMessage, events: IslandEvents }).make({
    init: () => null,
    update: { Pressed: $ => $.emit(IslandEvents.Alerted({ message: 'The shell exited with code 1.' })) },
    view: h => h.button.attr('data-alert-body', '').on('click', AlertMessage.Pressed()).children('fail'),
  }),
  events: IslandEvents,
}

const registryWithBottom = () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  registry.registerKind({ id: 'shell', title: 'Shell', opensIn: 'bottom', body: () => Promise.resolve(alertBody) })
  return registry
}

const withBottom = () => {
  const thread = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' }, title: 'One' })
  return Layouts.openPanel(thread, { kind: 'notes', to: { _tag: 'Bottom', index: 0 } })
}

const pure = () => {
  const registry = registryWithBottom()
  const part = makeLayoutPart({ registry, defaultDocument: () => ({ version: documentVersion, layout: withBottom(), states: {} }) })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const send = (message: LayoutMessage) => {
    model = part.layoutUpdate(model, message).model
    return model
  }
  return { send, current: () => model }
}

const click = (element: Element) => element.dispatchEvent(new MouseEvent('click', { bubbles: true }))

const mountLayout = (registry: ReturnType<typeof registryWithBottom>) =>
  Effect.gen(function* () {
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement('div'))),
      created => Effect.sync(() => created.remove()),
    )
    const layout = layoutHost({ registry, defaultDocument: () => ({ version: documentVersion, layout: withBottom(), states: {} }) })
    yield* BrowserHost.mountEffect(layout.Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(memoryStore))))

    return element
  })

describe('the bottom panel hides and maximizes', () => {
  it('hides whole and comes back as it was, height and maximized included', () => {
    const { send, current } = pure()
    send(LayoutMessage.ResizedBottom({ height: 400 }))
    send(LayoutMessage.MaximizedBottom())
    expect(Layouts.bottomOf(current().layout)).toMatchObject({ collapsed: false, maximized: true, height: 400 })
    send(LayoutMessage.ToggledBottom())
    expect(Layouts.bottomOf(current().layout)).toMatchObject({ collapsed: true, maximized: true, height: 400 })
    send(LayoutMessage.Pressed({ command: 'toggleBottom' }))
    expect(Layouts.bottomOf(current().layout)).toMatchObject({ collapsed: false, maximized: true, height: 400 })
    send(LayoutMessage.MaximizedBottom())
    expect(Layouts.bottomOf(current().layout).maximized).toBe(false)
  })

  it('reveals itself when a drawer view opens, and gives the stage back when a main-area view is shown', () => {
    const { send, current } = pure()
    send(LayoutMessage.ToggledBottom())
    send(LayoutMessage.OpenedPanel({ kind: 'shell', params: {} }))
    expect(Layouts.bottomOf(current().layout).collapsed).toBe(false)
    send(LayoutMessage.MaximizedBottom())
    const thread = Object.values(current().layout.panels).find(panel => panel.kind === 'thread')
    assert.isDefined(thread)
    send(LayoutMessage.ActivatedTab({ panel: thread.id }))
    expect(Layouts.bottomOf(current().layout).maximized).toBe(false)
  })

  it.effect('draws Hide and Maximize, keeps its views mounted while hidden, and the toggle restores it', () =>
    Effect.gen(function* () {
      const registry = registryWithBottom()
      const element = yield* mountLayout(registry)
      const notes = yield* appeared(element, '[data-wb-bottom] [data-notes]')
      if (!(notes instanceof HTMLTextAreaElement)) return assert.fail('the Notes body draws a textarea')
      notes.value = 'kept'
      notes.dispatchEvent(new Event('input', { bubbles: true }))
      yield* appeared(element, '[data-wb-bottom] [data-notes-text]', 'kept')
      expect(element.querySelector('[data-wb-bottom-toggle]')).toBeNull()
      expect(element.querySelector('[data-wb-bottom-maximize]')?.getAttribute('aria-label')).toBe('Maximize the bottom panel')
      click(yield* appeared(element, '[data-wb-bottom-hide]'))
      yield* appeared(element, '[data-wb-bottom][data-collapsed="true"]')
      // Hidden, not unmounted: the body keeps its own state (a terminal its process and scroll).
      expect(element.querySelector('[data-wb-bottom] [data-notes-text]')?.textContent).toBe('kept')
      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ', key: 'j', ctrlKey: true, altKey: true, bubbles: true }))
      yield* appeared(element, '[data-wb-bottom][data-collapsed="false"]')
      expect(element.querySelector('[data-wb-bottom] [data-notes-text]')?.textContent).toBe('kept')
      click(yield* appeared(element, '[data-wb-bottom-maximize]'))
      yield* appeared(element, '[data-wb-center][data-bottom-maximized]')
      expect(element.querySelector('[data-wb-bottom-maximize]')?.getAttribute('aria-label')).toBe('Restore the bottom panel')
    }).pipe(Effect.scoped),
  )

  it('counts its views on a status bar item and marks a hidden view’s failure until it is shown', () => {
    const { send, current } = pure()
    send(LayoutMessage.OpenedPanel({ kind: 'shell', params: {} }))
    const shell = Object.values(current().layout.panels).find(panel => panel.kind === 'shell')
    assert.isDefined(shell)
    // A failure while the panel shows needs no mark: the person sees it.
    send(LayoutMessage.BodyEmitted({ instance: shell.id, body: 'shell', event: { _tag: 'Alerted', message: 'exit 1' } }))
    expect(current().alerts).toEqual([])
    send(LayoutMessage.ToggledBottom())
    send(LayoutMessage.BodyEmitted({ instance: shell.id, body: 'shell', event: { _tag: 'Alerted', message: 'exit 1' } }))
    expect(current().alerts).toEqual([shell.id])
    send(LayoutMessage.ToggledBottom())
    expect(current().alerts).toEqual([])
  })

  it.effect('draws the status bar item: the count, the dot and the toggle', () =>
    Effect.gen(function* () {
      const { send, current } = pure()
      send(LayoutMessage.OpenedPanel({ kind: 'shell', params: {} }))
      send(LayoutMessage.ToggledBottom())
      const shell = Object.values(current().layout.panels).find(panel => panel.kind === 'shell')
      send(LayoutMessage.BodyEmitted({ instance: shell?.id ?? '', body: 'shell', event: { _tag: 'Alerted', message: 'exit 1' } }))
      const registry = registryWithBottom()
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const model = current()
      const view = makeLayoutView(registry)
      const heard: Array<LayoutMessage> = []
      const Host = Html.component({ name: 'StatusHost', model: LayoutModel, message: LayoutMessage }).make({
        init: $ => $.set(model),
        update: ($, message) => {
          heard.push(message)
          return $
        },
        view: (h, each) => view(h, each, { wrap: message => message, part: 'status' }),
      })
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false })
      const chip = yield* appeared(element, '[data-wb-bottom-chip]')
      expect(chip.textContent).toContain('2')
      expect(chip.getAttribute('aria-pressed')).toBe('false')
      expect(chip.getAttribute('data-alert')).toBe('')
      click(chip)
      expect(heard.map(message => message._tag)).toContain('ToggledBottom')
    }).pipe(Effect.scoped),
  )
})
