// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { type PageStatePort, SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { Effect, Option, Schema } from 'effect'
import { renderCardSlot } from '../src/ui-metadata.ts'
import renderCardIsland, {
  ArtifactRenderCard,
  AskEdit,
  composerText,
  LoadCard,
  RenderCardEvents,
  RenderCardMessage,
  RenderCardNoDeps,
  TakePrepared,
  TellAgent,
} from '../src/ui/render-card.ts'

/**
 * The page and diagram card under an `artifacts.put` tool row: a stored page in a sandboxed, no-network frame, a diagram
 * through the diagrams plugin's `markdown.code:mermaid` item (its source while no plugin draws it), nothing for any other
 * artifact. Two cards are two tool calls: opening one full screen leaves the other inline (writing plugins, rule 7).
 */

/** The inline page frame fits its page, up to 360 px. */
const inlineFrame = (html: string) => SandboxedPage.drawn({ label: 'plan.html', html, fit: { min: 48, max: 360 } })
/** Full screen, the frame fills the box it is given. */
const fullFrame = (html: string) => SandboxedPage.drawn({ label: 'plan.html', html })

const page = (source: string) => RenderCardMessage.Loaded({ card: { kind: 'html', title: 'plan.html', source, truncated: false } })
const diagram = RenderCardMessage.Loaded({ card: { kind: 'mermaid', title: 'Diagram', source: 'graph TD; A-->B', truncated: false } })

describe('the page and diagram card on Effect UI', () => {
  it.effect('is a slot item under each artifacts.put tool row whose code is its own island', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(renderCardSlot, {
        _tag: 'SlotItem',
        plugin: 'artifacts',
        slot: 'timeline.card:artifacts.put',
        id: 'artifacts.render-card',
        title: 'Page or diagram',
        source: { _tag: 'Island', module: '@notrecode/artifacts/ui/render-card' },
      })
      assert.strictEqual(renderCardIsland.component, ArtifactRenderCard)
      assert.strictEqual(renderCardIsland.events, RenderCardEvents)
      assert.strictEqual(RenderCardEvents, IslandEvents)
    }),
  )

  it.effect('a page draws in a sandboxed frame, never in the document of the card', () =>
    Effect.gen(function* () {
      const source = '<h1>Release notes</h1><script>fetch("https://example.com")</script>'
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.expect(Locator.attr('data-artifact-card', 'loading'))
        .toExist()
        .resolve(LoadCard, page(source))
        .expectMount(inlineFrame(source))
        .expect(Locator.attr('data-artifact-card', 'html'))
        .toExist()
        .expect(Locator.text('plan.html'))
        .toExist()
        .expect(Locator.attr('sandbox'))
        .toHaveAttribute('sandbox', 'allow-scripts')
        // The stored page never enters the card's own document.
        .expect(Locator.text('Release notes'))
        .toBeAbsent()
    }),
  )

  it.effect('a diagram shows its source while no plugin draws markdown.code:mermaid, and no frame fetches a script', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, diagram)
        .expect(Locator.attr('data-artifact-card', 'mermaid'))
        .toExist()
        .expect(Locator.attr('data-artifact-diagram-source'))
        .toHaveText('graph TD; A-->B')
        .expect(Locator.attr('sandbox'))
        .toBeAbsent()
    }),
  )

  it.effect('a diagram draws through the diagrams item when one is registered', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'markdown.code:mermaid' ? [{ id: 'diagrams.mermaid' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, diagram)
        .expect(Locator.attr('data-slot-item', 'diagrams.mermaid'))
        .toExist()
        .expect(Locator.attr('data-artifact-diagram-source'))
        .toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('another artifact draws nothing, and a refused read says how to retry', () =>
    Effect.gen(function* () {
      const none = yield* HtmlScene.make(RenderCardNoDeps, {})
      none
        .resolve(LoadCard, RenderCardMessage.Loaded({ card: null }))
        .expect(Locator.attr('data-artifact-card', 'none'))
        .toExist()
      const failed = yield* HtmlScene.make(RenderCardNoDeps, {})
      failed
        .resolve(LoadCard, RenderCardMessage.Failed({ message: 'ArtifactNotFound: no artifact a-1. Reload the thread to retry.' }))
        .expect(Locator.attr('data-artifact-card', 'failed'))
        .toHaveText(/Reload the thread to retry/)
    }),
  )

  it.effect('two cards keep their own state: one opened full screen leaves the other inline', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(RenderCardNoDeps, {})
      const two = yield* HtmlScene.make(RenderCardNoDeps, {})
      one.resolve(LoadCard, page('<h1>One</h1>')).expectMount(inlineFrame('<h1>One</h1>'))
      two.resolve(LoadCard, page('<h1>Two</h1>')).expectMount(inlineFrame('<h1>Two</h1>'))
      one
        .click(Locator.attr('data-artifact-open-fullscreen'))
        .expectMount(fullFrame('<h1>One</h1>'))
        .expect(Locator.attr('data-artifact-fullscreen'))
        .toExist()
        .expect(Locator.attr('aria-modal'))
        .toHaveAttribute('aria-modal', 'true')
      two.expect(Locator.attr('data-artifact-fullscreen')).toBeAbsent()
      one
        .click(Locator.attr('data-artifact-close-fullscreen'))
        .expectMount(inlineFrame('<h1>One</h1>'))
        .expect(Locator.attr('data-artifact-fullscreen'))
        .toBeAbsent()
    }),
  )

  it.effect('a page that keeps what people set has one port, inline and in full screen, and its notice below the frame', () =>
    Effect.gen(function* () {
      const source = '<head><meta name="notre-page" content="trip"></head><p>Checklist</p>'
      const port: PageStatePort = { attach: () => ({ receive: () => undefined, detach: () => undefined }), withoutScripts: () => undefined }
      const shown = { label: 'plan.html', html: source, state: port }
      const notice = Locator.attr('data-artifact-notice')
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, RenderCardMessage.Loaded({ card: { kind: 'html', title: 'plan.html', source, truncated: false, state: port } }))
        .expectMount(SandboxedPage.drawn({ ...shown, fit: { min: 48, max: 360 } }))
        .expect(notice)
        .toBeAbsent()
      s.subscription('notice', RenderCardMessage.Noticed({ notice: 'Changes here are not saved.' }))
        .expect(notice)
        .toHaveText('Changes here are not saved.')
        .expect(notice)
        .toHaveAttribute('role', 'status')
      s.click(Locator.attr('data-artifact-open-fullscreen'))
        .expectMount(SandboxedPage.drawn(shown))
        .expect(Locator.inside(Locator.attr('data-artifact-fullscreen'), notice))
        .toHaveText('Changes here are not saved.')
      s.subscription('notice', RenderCardMessage.Noticed({ notice: null }))
        .expect(notice)
        .toBeAbsent()
    }),
  )

  it.effect('a page the person may only look at draws no notice in the thread, and Ask to edit on its line in full screen, which only a press sends', () =>
    Effect.gen(function* () {
      const source = '<head><meta name="notre-page" content="trip"></head><p>Checklist</p>'
      const port: PageStatePort = { attach: () => ({ receive: () => undefined, detach: () => undefined }), withoutScripts: () => undefined }
      const notice = Locator.attr('data-artifact-notice')
      const ask = Locator.attr('data-notice-action', 'Ask to edit')
      const readOnly = 'Changes here are not saved: you can read this thread, but not write in it.'
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, RenderCardMessage.Loaded({ card: { kind: 'html', title: 'plan.html', source, truncated: false, state: port } })).expectMount(
        SandboxedPage.drawn({ label: 'plan.html', html: source, state: port, fit: { min: 48, max: 360 } }),
      )
      s.subscription('notice', RenderCardMessage.Noticed({ notice: readOnly }))
        .expect(ask)
        .toBeAbsent()
      s.subscription('look-only', RenderCardMessage.LookOnly({ lookOnly: true }))
        // In the thread the one Ask to edit line above the composer says it for every card and page.
        .expect(notice)
        .toBeAbsent()
        .expect(ask)
        .toBeAbsent()
      // Full screen hides that line, so the page says it there.
      s.click(Locator.attr('data-artifact-open-fullscreen'))
        .expectMount(SandboxedPage.drawn({ label: 'plan.html', html: source, state: port }))
        .expect(ask)
        .toHaveText('Ask to edit')
        // One line in the quiet tone, the kit's own piece the board and the card draw too.
        .expect(Locator.attr('data-notice', 'artifact-look-only'))
        .toHaveAttribute('data-notice-layout', 'line')
        .expect(Locator.attr('data-notice', 'artifact-look-only'))
        .toHaveAttribute('data-notice-tone', 'warning')
      s.click(ask).expect(ask).toHaveText('Asking…')
      s.resolve(AskEdit, RenderCardMessage.AskedEdit({ error: 'You can ask again from 2026-12-31 09:00 UTC.' }))
        .expect(Locator.attr('data-artifact-ask-error'))
        .toHaveText('You can ask again from 2026-12-31 09:00 UTC.')
        .expect(ask)
        .toHaveText('Ask to edit')
      s.click(ask)
      s.resolve(AskEdit, RenderCardMessage.AskedEdit({ error: '' }))
        .expect(notice)
        .toHaveText('Asked to edit. Those who may share this thread are told.')
        .expect(ask)
        .toBeAbsent()
        .expect(Locator.attr('data-artifact-ask-error'))
        .toBeAbsent()
    }),
  )

  it.effect('what the page reported is one line with Tell the agent, which only a press runs; a new count asks again', () =>
    Effect.gen(function* () {
      const source = '<head><meta name="notre-page" content="trip"></head><p>Checklist</p>'
      const port: PageStatePort = { attach: () => ({ receive: () => undefined, detach: () => undefined }), withoutScripts: () => undefined }
      const shown = { label: 'plan.html', html: source, state: port }
      const line = Locator.attr('data-artifact-errors')
      const tell = Locator.attr('data-artifact-tell-agent')
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, RenderCardMessage.Loaded({ card: { kind: 'html', title: 'plan.html', source, truncated: false, state: port } }))
        .expectMount(SandboxedPage.drawn({ ...shown, fit: { min: 48, max: 360 } }))
        .expect(line)
        .toBeAbsent()
      s.subscription('errors', RenderCardMessage.ErrorsCounted({ count: 3 }))
        .expect(Locator.inside(line, Locator.attr('role', 'status')))
        .toHaveText('The page reported 3 errors today.')
        .expect(tell)
        .toHaveText('Tell the agent')
      s.click(tell).expect(tell).toHaveText('Telling the agent…')
      s.resolve(TellAgent, RenderCardMessage.Told({ error: '' }))
        .expect(Locator.inside(line, Locator.attr('role', 'status')))
        .toHaveText('The page reported 3 errors today. The agent was told.')
        .expect(tell)
        .toBeAbsent()
      s.subscription('errors', RenderCardMessage.ErrorsCounted({ count: 4 }))
        .expect(tell)
        .toHaveText('Tell the agent')
      s.click(tell)
      s.resolve(TellAgent, RenderCardMessage.Told({ error: 'You may not post in this thread.' }))
        .expect(Locator.inside(line, Locator.attr('role', 'alert')))
        .toHaveText('You may not post in this thread.')
        .expect(tell)
        .toHaveText('Tell the agent')
    }),
  )

  it.effect("a message the page prepared waits under the card, and only Put in the composer puts it in this thread's box", () =>
    Effect.gen(function* () {
      const source = '<head><meta name="notre-page" content="trip"></head><p>Checklist</p>'
      const port: PageStatePort = { attach: () => ({ receive: () => undefined, detach: () => undefined }), withoutScripts: () => undefined }
      const prepared = Locator.attr('data-artifact-prepared')
      const put = Locator.attr('data-artifact-put-in-composer')
      const dismiss = Locator.attr('data-artifact-dismiss-prepared')
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, RenderCardMessage.Loaded({ card: { kind: 'html', title: 'plan.html', source, truncated: false, state: port } }))
        .expectMount(SandboxedPage.drawn({ label: 'plan.html', html: source, state: port, fit: { min: 48, max: 360 } }))
        .expect(prepared)
        .toBeAbsent()
      s.subscription('prepared', RenderCardMessage.Prepared({ text: 'Book the ferry for 4 people', thread: 't1' }))
        .expect(Locator.attr('data-artifact-prepared-text'))
        .toHaveText('Book the ferry for 4 people')
        .expect(put)
        .toHaveText('Put in the composer')
      s.click(put).emitted(
        IslandEvents.RunCommand({
          command: 'composer.type',
          input: { text: 'From the page "plan.html":\nBook the ferry for 4 people', append: true, paragraph: true, thread: 't1' },
        }),
      )
      s.expect(prepared).toBeAbsent()
      s.resolve(TakePrepared, RenderCardMessage.PreparedTaken())
      // Dismiss forgets it and writes nothing.
      s.subscription('prepared', RenderCardMessage.Prepared({ text: 'Another one', thread: 't1' }))
      s.click(dismiss).expect(prepared).toBeAbsent()
      s.resolve(TakePrepared, RenderCardMessage.PreparedTaken())
      s.expectNone()
      assert.strictEqual(composerText('trip.html', 'hi'), 'From the page "trip.html":\nhi')
    }),
  )

  it('the page title the agent chose is cleaned like the text, on one line, before it goes in the composer', () => {
    // A mention, a line break that would start a line of its own and a direction mark that would turn the words around.
    assert.strictEqual(composerText('@ana trip\n/send now\u202E.html', 'hi'), 'From the page "\uFF20ana trip /send now.html":\nhi')
    assert.strictEqual(composerText('\u200B\n', 'hi'), 'From the page "untitled":\nhi', 'a title with nothing left is named untitled')
  })

  it.effect('a line that names a command has its button, inline and in full screen, and a line that names none has no button', () =>
    Effect.gen(function* () {
      const source = '<head><meta name="notre-page" content="trip"></head><p>Checklist</p>'
      const port: PageStatePort = { attach: () => ({ receive: () => undefined, detach: () => undefined }), withoutScripts: () => undefined }
      const shown = { label: 'plan.html', html: source, state: port }
      const button = Locator.attr('data-hint-action')
      const forOwner = 'The plugin that saves them is off. Enable it with `notre plugins enable shared-panels`.'
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, RenderCardMessage.Loaded({ card: { kind: 'html', title: 'plan.html', source, truncated: false, state: port } }))
        .expectMount(SandboxedPage.drawn({ ...shown, fit: { min: 48, max: 360 } }))
        .expect(button)
        .toBeAbsent()
      s.subscription('notice', RenderCardMessage.Noticed({ notice: forOwner }))
        .expect(Locator.attr('data-artifact-notice'))
        .toHaveText('The plugin that saves them is off. Enable it with notre plugins enable shared-panels.')
        .expect(Locator.inside(Locator.attr('data-artifact-notice'), Locator.tag('code')))
        .toHaveText('notre plugins enable shared-panels')
        .expect(button)
        .toHaveText('Enable shared-panels')
      s.click(Locator.attr('data-artifact-open-fullscreen'))
        .expectMount(SandboxedPage.drawn(shown))
        .expect(Locator.inside(Locator.attr('data-artifact-fullscreen'), button))
        .toHaveText('Enable shared-panels')
      s.subscription('notice', RenderCardMessage.Noticed({ notice: 'Not saved now. Ask its owner to turn on the plugin `shared-panels`.' }))
        .expect(button)
        .toBeAbsent()
    }),
  )

  it.effect('a new build of the card starts it again rather than hand it the port of a session that has ended', () =>
    Effect.sync(() => {
      const port: PageStatePort = { attach: () => ({ receive: () => undefined, detach: () => undefined }), withoutScripts: () => undefined }
      const card = { kind: 'html', title: 'plan.html', source: '<p>Checklist</p>', truncated: false } as const
      const rest = {
        loading: false,
        error: '',
        fullScreen: false,
        registry: 0,
        notice: null,
        lookOnly: false,
        given: false,
        asked: 'no',
        askError: '',
        errors: 0,
        told: 'no',
        toldError: '',
        prepared: null,
        thread: '',
      } as const
      // How `notre serve --hot` and the dev server both keep a card's state: written as JSON, or not kept at all.
      const kept = Schema.encodeOption(Schema.toCodecJson(RenderCardNoDeps.model))
      assert.isTrue(Option.isSome(kept({ ...rest, card })))
      assert.isTrue(Option.isNone(kept({ ...rest, card: { ...card, state: port } })))
    }),
  )
})
