import { Command, Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { IslandEvents, IslandInstance, IslandParams } from '@notrecode/web-plugin'
import '@notrecode/web-plugin/testing-popover-api'
import { Effect, Layer, Option, Schema } from 'effect'
import { documentVersion, emptyLayout, type LayoutDocument } from '@notrecode/runtime-contracts/layout'
import { LayoutStore } from '../src/store.ts'
import type { Body, Registry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { layoutCommands, makeLayoutPart, type LayoutPartOptions } from '../src/ui/update.ts'
import { type LayoutViewInputs, makeLayoutView } from '../src/ui/view.ts'

/**
 * The layout part placed in the smallest root a test can mount or scene: its Model is the layout's, its update the
 * part's, its view the part's with `wrap` the identity. Two bodies stand in for plugin panels.
 */

export const emptyDocument = (): LayoutDocument => ({ version: documentVersion, layout: emptyLayout, states: {} })

export const layoutHost = <R>(
  options: LayoutPartOptions<R>,
  inputs: Omit<LayoutViewInputs<LayoutMessage>, 'wrap'> = {},
  heard: (message: LayoutMessage) => void = () => undefined,
) => {
  const part = makeLayoutPart(options)
  const view = makeLayoutView(options.registry)
  const Host = Html.component({ name: 'LayoutHost', model: LayoutModel, message: LayoutMessage }).make({
    init: $ => {
      const started = part.layoutInit()
      return $.set(started.model).run(...started.commands)
    },
    update: ($, message) => {
      heard(message)
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    subscriptions: $ => part.layoutSubscriptions($.model, message => message),
    view: (h, model) => view(h, model, { ...inputs, wrap: message => message }),
  })
  return { part, Host }
}

/** A device whose layout store holds nothing yet and keeps what is saved, in memory. */
export const memoryStore = Layer.succeed(LayoutStore, {
  load: Effect.succeed(null),
  save: () => Effect.void,
})

/** Mounts a layout host into a fresh element for the test's Scope, with the store Commands over `memoryStore`. */
/** `heard` sees every message the layout gets, as the shell does: a body's events arrive as `BodyEmitted`. */
export const mounted = <R>(
  options: LayoutPartOptions<R>,
  heard?: (message: LayoutMessage) => void,
  inputs: Omit<LayoutViewInputs<LayoutMessage>, 'wrap'> = {},
) =>
  Effect.gen(function* () {
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const created = document.createElement('div')
        document.body.append(created)
        return created
      }),
      created => Effect.sync(() => created.remove()),
    )
    const { Host } = layoutHost(options, inputs, heard)
    yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(memoryStore))))

    return element
  })

/**
 * Resolves once `element` holds a node matching `selector` (and showing `text`, when given): the layout's Commands
 * answer on their own fiber, so a test waits on the DOM change itself rather than on a timer.
 */
export const appeared = (element: Element, selector: string, text?: string) =>
  Effect.callback<Element>(resume => {
    const find = () => [...element.querySelectorAll(selector)].find(node => text === undefined || node.textContent === text) ?? null
    const found = find()
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const match = find()
      if (match === null) return
      observer.disconnect()
      resume(Effect.succeed(match))
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const NotesMessage = UiSchema.TaggedEnum({ Edited: { text: Schema.String } })

/** A Notes panel: its text is its own state, so two instances keep two texts. */
const Notes = Html.component({ name: 'NotesBody', model: Schema.String, message: NotesMessage, events: IslandEvents }).make({
  init: () => '',
  update: { Edited: ($, { text }) => $.set(text) },
  view: (h, text) =>
    h.div.children(
      h.textarea
        .attr('data-notes', '')
        .value(text)
        .on('input', ({ value }) => NotesMessage.Edited({ text: value })),
      h.p.attr('data-notes-text', '').children(text),
    ),
})

const notesBody: Body<IslandParams> = { component: Notes, events: IslandEvents }

const LabelMessage = UiSchema.TaggedEnum({ Pressed: {} })

/** A body that draws one fixed text and, pressed, asks the layout to open a thread. */
export const labelBody = (text: string): Body<IslandParams> => ({
  component: Html.component({ name: 'LabelBody', model: Schema.Null, message: LabelMessage, events: IslandEvents }).make({
    init: () => null,
    update: { Pressed: $ => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'from-body' } })) },
    view: h => h.button.attr('data-label', '').on('click', LabelMessage.Pressed()).children(text),
  }),
  events: IslandEvents,
})

const InstanceMessage = UiSchema.TaggedEnum({ Read: { id: Schema.String } })

class ReadInstance extends Command.Service<ReadInstance>()('test/ReadInstance', { args: {}, success: InstanceMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.serviceOption(IslandInstance),
      instance => () => Effect.succeed(InstanceMessage.Read({ id: Option.match(instance, { onNone: () => '(none)', onSome: found => found.id }) })),
    ),
  )
}

/** A body that draws which instance the layout says it is (`IslandInstance`). */
export const instanceBody: Body<IslandParams> = {
  component: Html.component({ name: 'InstanceBody', model: Schema.String, message: InstanceMessage, events: IslandEvents })
    .make({
      init: $ => $.set('').run(ReadInstance.make()),
      update: { Read: ($, { id }) => $.set(id) },
      view: (h, id) => h.p.attr('data-instance', id).children(id),
    })
    .pipe(Component.provide([ReadInstance.layer], { local: true })),
  events: IslandEvents,
}

/** Registers the kinds the Foldkit tests used: Notes (hosted), Counter (hosted, single), Thread (shell-drawn, keyed). */
export const registerDemoKinds = (registry: Registry<IslandParams>) => {
  registry.registerKind({ id: 'notes', title: 'Notes', body: () => Promise.resolve(notesBody) })
  registry.registerKind({ id: 'counter', title: 'Counter', multiple: false, body: () => Promise.resolve(labelBody('0')) })
  registry.registerKind({ id: 'thread', title: 'Thread', instanceKey: 'threadId' })
}
