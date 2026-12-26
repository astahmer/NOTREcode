// @vitest-environment happy-dom
import { Command, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Layer, Option, Schema } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { showThread, ThreadPanelMessage, ThreadPanelModel, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { appeared } from './fixtures/appeared.ts'
import { providePageViews } from './fixtures/page-views.ts'

providePageViews()

/**
 * QA 2026-12-11 row 4: while a turn ran, a PNG was pasted and Queue pressed before its thumbnail arrived. The text went
 * without the picture, and the deferred `@Image1` plus the image landed in the next draft.
 *
 * The read here is deliberately slow: the pasted `File`'s stream does not end until the test releases it, so pressing
 * Queue really does catch the composer mid-read. The press must wait (the seat says it is preparing) and then travel with
 * the picture — one `agent.queue.add` carrying the text and the attachment, never a text-only call first.
 */

const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='), byte =>
  byte.charCodeAt(0),
)

/** The gate the pasted picture's read waits on: `release` lets its bytes through. */
const held = { release: Promise.withResolvers<void>() }

class SlowImage extends File {
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    return new ReadableStream({
      start: async controller => {
        await held.release.promise
        controller.enqueue(png)
        controller.close()
      },
    })
  }
}

const pasted = new SlowImage([png], 'qa-swatch.png', { type: 'image/png' })

/** The run `runs.list` answers with: a turn is working, so the seat queues instead of sending. */
const run = {
  runId: 'run-1',
  kind: 'agent.turn',
  threadId: 't1',
  state: 'running',
  reason: null,
  pendingApproval: null,
  pendingWait: null,
  createdAt: 1_796_490_000_000,
  updatedAt: 1_796_490_060_000,
}

/** The artifact `artifacts.put` answers with: the page stores the picture before the queue call carries it. */
const artifact = {
  id: `sha256:${'0'.repeat(64)}`,
  uri: `artifact:sha256:${'0'.repeat(64)}`,
  mediaType: 'image/png',
  size: png.length,
  name: 'qa-swatch.png',
  createdAt: 1_796_490_000_000,
  createdBy: { id: 'local', kind: 'human' },
  thread: 't1',
  pinned: true,
  expiresAt: null,
}

const fixtures = [
  { operation: 'runs.list', reply: { ok: true as const, output: [run] } },
  { operation: 'artifacts.put', reply: { ok: true as const, output: artifact } },
]

/** What the queue call carries: the words, and the attachments the page stored first. */
const QueuedCall = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(Schema.Struct({ imageRef: Schema.optionalKey(Schema.String) })),
})

const panel = 'p-slow'

const HostMessage = UiSchema.TaggedEnum({
  Panel: { message: ThreadPanelMessage },
  Showed: { threadId: Schema.String, title: Schema.String },
})

const toHost = <C extends Command.Command<ThreadPanelMessage, unknown>>(command: C) => Command.map(command, message => HostMessage.Panel({ message }))

/** The thread panel drawn by a tiny host, as `thread-panel-part.effect.test.ts` draws it: the composer bar's seat included. */
const Host = Html.component({ name: 'SlowImageHost', model: ThreadPanelModel, message: HostMessage }).make({
  init: $ => {
    const step = ThreadPanelPart.init()
    return $.set(showThread(step.model, { threadId: 't1', title: 'Pictures', choice: undefined, runId: '' })).run(...step.commands.map(toHost))
  },
  update: ($, message) => {
    if (message._tag === 'Showed') return $.set(showThread($.model, { threadId: message.threadId, title: message.title, choice: undefined, runId: '' }))
    const step = ThreadPanelPart.update($.model, message.message)
    return $.set(step.model).run(...step.commands.map(toHost))
  },
  subscriptions: $ => ThreadPanelPart.subscriptions($.model, message => HostMessage.Panel({ message }), `${panel}/`),
  view: (h, model) =>
    ThreadPanelPart.view(h, model, {
      trail: () => h.span.attr('data-trail', ''),
      launchers: () => null,
      context: () => null,
      contextColumn: 'column',
      label: null,
      shared: () => null,
      contextWidth: 320,
      popover: () => null,
      headerSlot: () => null,
      headerLead: () => null,
      onboarding: () => null,
      landing: () => null,
      region: (name, core) =>
        h.div.attr('data-ui-region', name).children(Object.entries(core).map(([id, draw]) => h.div.key(id).attr('data-ui-item', id).children(draw()))),
      panel,
      // The shell hands the bar the listed title and whether this page is a phone's; this test draws neither door.
      phone: false,
      title: model.threadView.title,
      wrap: message => HostMessage.Panel({ message }),
    }),
})

const typed = (element: Element, text: string) =>
  Effect.sync(() => {
    const field = element.querySelector('#message-draft')
    if (!(field instanceof HTMLElement)) throw new Error('no composer field')
    // The field's own path: its value, then the `input` event a paste or a keystroke fires.
    Reflect.set(field, 'value', text)
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
  })

const paste = (element: Element) =>
  Effect.sync(() => {
    const field = element.querySelector('#message-draft')
    if (!(field instanceof HTMLElement)) throw new Error('no composer field')
    const transfer = new DataTransfer()
    transfer.items.add(pasted)
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  })

const click = (element: Element, selector: string) =>
  Effect.sync(() => {
    const target = element.querySelector(selector)
    if (!(target instanceof HTMLElement)) throw new Error(`nothing to press at ${selector}`)
    target.click()
  })

/**
 * One DOM wait, named. The whole test gets 30 s and the recorded flakes were that timeout alone, which named no wait; so
 * every wait carries its own bound and, when it is the one that did not arrive, says what it waited for and for how long.
 * No budget is added: the same 30 s, spent per wait and reported by name.
 */
const waited = (element: Element, forWhat: string, selector: string, text?: string | RegExp) => {
  const looking = text === undefined ? selector : `${selector} showing ${String(text)}`
  return Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis
    const found = yield* appeared(element, selector, text).pipe(Effect.timeoutOption('10 seconds'))
    if (Option.isSome(found)) return found.value
    return yield* Effect.fail(new Error(`${forWhat}: waited ${(yield* Clock.currentTimeMillis) - startedAt} ms for ${looking}`))
  })
}

describe('a picture pasted while its read is slow', () => {
  it.live(
    'Queue waits for the read and then sends the words and the picture in one call',
    () =>
      Effect.gen(function* () {
        const scene = yield* SceneKernel.make({ scene: 'composer-slow-image', fixtures })
        const kernel = Layer.succeed(KernelClient, KernelClient.of(scene.client))
        const element = document.createElement('div')
        document.body.append(element)
        // The paste listener lives in the view's subscriptions, which start after the DOM renders: wait until it is registered
        // before dispatching the paste, instead of losing it to the mount race.
        const pasteListening = yield* Deferred.make<void>()
        const original = document.addEventListener
        const add = document.addEventListener.bind(document)
        Reflect.set(document, 'addEventListener', (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
          add(type, listener, options)
          if (type === 'paste') Deferred.doneUnsafe(pasteListening, Effect.void)
        })
        yield* Effect.addFinalizer(() => Effect.sync(() => Reflect.set(document, 'addEventListener', original)))
        yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(Layer.provideMerge(ThreadPanelPart.layer, kernel)))

        yield* waited(element, "the thread panel's composer", '[data-thread-panel="t1"] [data-part="composer"] #message-draft')
        // The turn `runs.list` reports makes the seat a Queue; an empty draft leaves Stop there instead.
        yield* waited(element, "the seat's Stop while the turn runs", '#interrupt')

        yield* typed(element, 'What colour is the swatch?')
        yield* waited(element, "the seat's Queue for a draft with words", '[data-part="composer-seat"] #send[aria-label^="Queue for"]')

        yield* Deferred.await(pasteListening)
        yield* paste(element)
        // The seat says it is reading, and the press is taken: what was asked for waits for the picture. The field's own
        // `aria-busy` is the signal that the read is in flight (it trails the seat by a frame, as the composer's facts
        // reach it): waiting on that answers the question the test used to ask its own held promise, which only the page
        // could settle.
        yield* waited(element, 'the seat saying it is preparing the picture', '[data-part="composer-seat"] #send[aria-label="Preparing your files…"]')
        yield* waited(element, 'the field saying it is preparing the picture it reads', '#message-draft[aria-busy="true"]')
        // Owner 2026-12-24: a paste felt slow on a busy machine. The picture shows from the paste on, not once it is read.
        yield* waited(element, 'the pasted picture, before its read ends', '[data-part="pending-file"][aria-busy="true"] img[src^="blob:"]')
        yield* click(element, '#send')
        assert.lengthOf(
          scene.refusedCalls().filter(call => call.operation === 'agent.queue.add'),
          0,
          'nothing is queued while the picture is still being read',
        )

        held.release.resolve()
        // Not sent: the queue call fails in this scene, and its words name the call whose payload carries the picture.
        yield* waited(element, 'the refusal the failed queue call prints', '[role="alert"]', /Could not queue it/)
        const queued = scene.refusedCalls().filter(call => call.operation === 'agent.queue.add')
        assert.lengthOf(queued, 1, 'the held press queues once, after the read')
        const sent = Option.getOrThrow(Schema.decodeUnknownOption(QueuedCall)(queued[0]?.input))
        assert.strictEqual(sent.text, 'What colour is the swatch? @Image1', 'the words and the picture name travel together')
        assert.lengthOf(sent.attachments, 1, 'the picture is in the same queue call, not the next draft')
        assert.strictEqual(sent.attachments[0]?.imageRef, '@Image1')
        element.remove()
      }).pipe(Effect.scoped),
    // A mount that waits on real DOM signals with a real (not test) clock: a loaded host gets 30 s.
    30_000,
  )
})
