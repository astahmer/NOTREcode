// @vitest-environment happy-dom
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { appeared, registerDemoKinds } from './ui-host.ts'

/**
 * The lead's review of round 33: closing a terminal whose shell runs a process asks first, as VS Code's and iTerm's
 * terminals do; a plain shell closes silently. The layout knows nothing of terminals: a view says what closing it would
 * cost (`IslandEvents.ClosePrompt`, `null` once it costs nothing), and every close of that view (its tab's ×, Ctrl+Alt+W,
 * Close group, Close others) asks that question first.
 */
const question = '“npm” is still running in this terminal. Close it and end it?'

const setup = () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const one = Layouts.openPanel(emptyLayout, { kind: 'notes' })
  const layout = Layouts.openPanel(one, { kind: 'notes' })
  const part = makeLayoutPart({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const send = (message: LayoutMessage) => {
    model = part.layoutUpdate(model, message).model
    return model
  }
  const [busy, plain] = Object.keys(model.layout.panels)
  assert.isDefined(busy)
  assert.isDefined(plain)
  const prompt = (text: string | null) => send(LayoutMessage.BodyEmitted({ instance: busy, body: 'notes', event: { _tag: 'ClosePrompt', question: text } }))
  return { registry, part, send, current: () => model, busy, plain, prompt }
}

describe('closing a view that would cost something', () => {
  it('asks before closing a view that says what closing costs, and closes a plain one silently', () => {
    const { send, current, busy, plain, prompt } = setup()
    prompt(question)
    send(LayoutMessage.ClosedTab({ panel: plain }))
    expect(current().layout.panels[plain]).toBeUndefined()
    expect(current().closing).toBeNull()
    send(LayoutMessage.ClosedTab({ panel: busy }))
    expect(current().layout.panels[busy]).toBeDefined()
    expect(current().closing).toEqual({ panels: [busy], question })
    send(LayoutMessage.CancelledClose())
    expect(current().closing).toBeNull()
    expect(current().layout.panels[busy]).toBeDefined()
    send(LayoutMessage.ClosedTab({ panel: busy }))
    send(LayoutMessage.ConfirmedClose())
    expect(current().layout.panels[busy]).toBeUndefined()
    expect(current().closing).toBeNull()
  })

  it('closes silently once the view says closing costs nothing again', () => {
    const { send, current, busy, prompt } = setup()
    prompt(question)
    prompt(null)
    send(LayoutMessage.ClosedTab({ panel: busy }))
    expect(current().layout.panels[busy]).toBeUndefined()
  })

  it('asks on Ctrl+Alt+W, Close group and Close others too', () => {
    const { send, current, busy, plain, prompt } = setup()
    prompt(question)
    send(LayoutMessage.ActivatedTab({ panel: busy }))
    send(LayoutMessage.Pressed({ command: 'closeTab' }))
    expect(current().closing?.panels).toEqual([busy])
    send(LayoutMessage.CancelledClose())
    send(LayoutMessage.ClosedTabs({ panel: plain, which: 'others' }))
    expect(current().closing?.panels).toEqual([busy])
    send(LayoutMessage.CancelledClose())
    const group = current().layout.active
    assert.isNotNull(group)
    send(LayoutMessage.ChoseGroupAction({ group, action: 'close' }))
    expect(current().closing?.panels).toEqual([busy, plain])
    send(LayoutMessage.ConfirmedClose())
    expect(Object.keys(current().layout.panels)).toEqual([])
  })

  it.effect('draws the question as a dialog with Close and Cancel', () =>
    Effect.gen(function* () {
      const { registry, send, current, busy, prompt, part } = setup()
      prompt(question)
      send(LayoutMessage.ClosedTab({ panel: busy }))
      const view = makeLayoutView(registry)
      const model = current()
      const heard: Array<LayoutMessage> = []
      // The question draws from its own chunk: the host applies the layout's messages (its load included).
      const Host = Html.component({ name: 'CloseHost', model: LayoutModel, message: LayoutMessage }).make({
        init: $ => $.set(model),
        update: ($, message) => {
          heard.push(message)
          return message._tag === 'LoadedBody' ? $.set(part.layoutUpdate($.model, message).model) : $
        },
        view: (h, each) => view(h, each, { wrap: message => message }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false })
      const dialog = yield* appeared(element, '[role="alertdialog"][data-wb-close-prompt]')
      expect(dialog.textContent).toContain(question)
      dialog.querySelector('[data-wb-close-confirm]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      dialog.querySelector('[data-wb-close-cancel]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(heard.map(message => message._tag).filter(tag => tag.endsWith('Close'))).toEqual(['ConfirmedClose', 'CancelledClose'])
    }).pipe(Effect.scoped),
  )
})
