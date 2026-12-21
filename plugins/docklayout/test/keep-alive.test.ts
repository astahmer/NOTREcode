// @vitest-environment happy-dom
import { describe, expect, it } from '@effect/vitest'
import { BrowserHost, Html } from '@effect/ui/html'
import { IslandParams } from '@notrecode/web-plugin'
import { Effect, Layer } from 'effect'
import { documentVersion, emptyLayout, type Layout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { layoutCommands, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { appeared, memoryStore, registerDemoKinds } from './ui-host.ts'

/**
 * A panel's view stays alive while it moves between a sidebar and the main area, and while it waits behind another tab:
 * the layout keeps each hosted body alive (Effect UI's `h.keepAlive`) instead of mounting it again, so what someone typed
 * and did not save is still there. Hidden views are kept up to a cap, least recently shown first out (VS Code keeps an
 * editor's view state per group; a browser keeps a few background tabs alive).
 */

/** The layout part in a root whose buttons send the messages a test names: a move, a tab shown. */
const mountWith = (layout: Layout, controls: Readonly<Record<string, LayoutMessage>>) =>
  Effect.gen(function* () {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    const part = makeLayoutPart({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
    const view = makeLayoutView(registry)
    const Host = Html.component({ name: 'KeepAliveHost', model: LayoutModel, message: LayoutMessage }).make({
      init: $ => {
        const started = part.layoutInit()
        return $.set(started.model).run(...started.commands)
      },
      update: ($, message) => {
        const next = part.layoutUpdate($.model, message)
        return $.set(next.model).run(...next.commands)
      },
      subscriptions: $ => part.layoutSubscriptions($.model, message => message),
      view: (h, model) =>
        h.div.children(
          Object.entries(controls).map(([name, message]) => h.button.attr('data-control', name).on('click', message).children(name)),
          view(h, model, { wrap: message => message }),
        ),
    })
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const created = document.createElement('div')
        document.body.append(created)
        return created
      }),
      created => Effect.sync(() => created.remove()),
    )
    yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(memoryStore))))

    return element
  })

const press = (element: Element, control: string) => element.querySelector<HTMLButtonElement>(`[data-control="${control}"]`)?.click()

/** Types into a panel's notes as a person does, once its body is drawn, and waits for the body to show it. */
const type = (element: Element, panel: string, text: string) =>
  Effect.gen(function* () {
    const field = yield* appeared(element, `[data-wb-body="${panel}"] [data-notes]`)
    if (!(field instanceof HTMLTextAreaElement)) return expect.fail('a notes field')
    field.value = text
    field.dispatchEvent(new Event('input', { bubbles: true }))
    yield* appeared(element, `[data-wb-body="${panel}"] [data-notes-text]`, text)
  })

const notesOf = (element: Element, panel: string) => appeared(element, `[data-wb-body="${panel}"] [data-notes-text]`)

describe('a panel view kept alive', () => {
  it.effect('keeps what was typed when the panel moves to the sidebar and back to the main area', () =>
    Effect.gen(function* () {
      const layout = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'counter' }), { kind: 'notes' })
      const [counter, notes] = Object.keys(layout.panels)
      const main = Object.keys(layout.groups)[0] ?? ''
      if (counter === undefined || notes === undefined) return expect.fail('two panels')
      const element = yield* mountWith(layout, {
        sidebar: LayoutMessage.MovedPanel({ panel: notes, to: { _tag: 'Dock', side: 'left', index: 0 } }),
        main: LayoutMessage.MovedPanel({ panel: notes, to: { _tag: 'Center', group: main } }),
      })
      yield* type(element, notes, 'an unsaved draft')
      press(element, 'sidebar')
      yield* appeared(element, `[data-wb-dock="left"] [data-wb-body="${notes}"] [data-notes-text]`, 'an unsaved draft')
      press(element, 'main')
      yield* appeared(element, `[data-wb-center] [data-wb-body="${notes}"] [data-notes-text]`, 'an unsaved draft')
    }).pipe(Effect.scoped),
  )

  it.effect('keeps the eight most recently shown hidden views and mounts an older one again', () =>
    Effect.gen(function* () {
      const layout = Array.from({ length: 10 }).reduce<Layout>(opened => Layouts.openPanel(opened, { kind: 'notes' }), emptyLayout)
      const panels = Object.keys(layout.panels)
      expect(panels).toHaveLength(10)
      const element = yield* mountWith(layout, Object.fromEntries(panels.map(panel => [panel, LayoutMessage.ActivatedTab({ panel })])))
      for (const panel of panels) {
        press(element, panel)
        yield* type(element, panel, `notes of ${panel}`)
      }
      // Shown last to first: the newest hidden ones are the last nine typed in; the first one fell out of the eight.
      const [oldest, second] = panels
      if (oldest === undefined || second === undefined) return expect.fail('ten panels')
      press(element, second)
      expect((yield* notesOf(element, second)).textContent).toBe(`notes of ${second}`)
      press(element, oldest)
      yield* appeared(element, `[data-wb-body="${oldest}"] [data-notes]`)
      expect((yield* notesOf(element, oldest)).textContent).toBe('')
    }).pipe(Effect.scoped),
  )
})
