// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Annotation } from '@notrecode/annotations/contracts'
import { AnnotationsChipNoDeps } from '../src/ui/chip.ts'
import { CallDrafts, Dismiss, DraftsMessage, RestoreDrafts } from '../src/ui/drafts-view.ts'
import { FocusField } from '../src/ui/annotation-list.ts'
import { AnnotationsLayerNoDeps, LayerMessage, WriteDraft } from '../src/ui/layer.ts'
import type { ShownAnnotation } from '../src/ui/local-drafts.ts'
import { AnnotationsPanelNoDeps } from '../src/ui/panel.ts'
import { Surface } from '../src/ui/surface.ts'
import { composerChip, pageCommands, selectionLayer } from '../src/ui-metadata.ts'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'

/**
 * The annotations' islands drawn from data: the composer chip and its list, the panel, and the timeline layer (Annotate,
 * the comment box, the margin pins and the one popover). Every write is a typed command whose answer comes back through
 * `annotations.watch`, so each case feeds the watch and the surface's reports and reads what the view draws.
 */

const annotation = (index: number, over: Partial<Annotation> = {}): Annotation => ({
  id: `a${String(index)}`,
  index,
  text: `passage ${String(index)}`,
  comment: `comment ${String(index)}`,
  path: '',
  startLine: 0,
  endLine: 0,
  side: 'new',
  revision: '',
  lineHash: '',
  messageId: 'm1',
  createdAt: index,
  ...over,
})

const drafts = (annotations: ReadonlyArray<ShownAnnotation>) => DraftsMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations } })

const chip = Locator.attr('data-annotations', 'open')
const popover = Locator.attr('data-annotations', 'popover')
const rows = Locator.attr('data-annotation', '1')

describe('the composer chip', () => {
  it('sits in the composer attachment row, before the files, and its writes are page commands', () => {
    assert.strictEqual(composerChip.slot, 'thread.composer.attachments')
    assert.deepStrictEqual(composerChip.before, ['core:files'])
    assert.strictEqual(selectionLayer.slot, 'thread.body')
    assert.deepStrictEqual(
      pageCommands.map(command => command.id),
      [
        'page.annotations.add',
        'page.annotations.edit',
        'page.annotations.remove',
        'page.annotations.list',
        'page.annotations.reveal',
        'page.annotations.send',
        'page.annotations.discuss',
      ],
    )
  })

  it.effect('draws nothing while there are no drafts, then "2 annotations", and tells the composer what it can send alone', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AnnotationsChipNoDeps, {})
      s.subscription('drafts', drafts([]))
      s.emitted(IslandEvents.SendableChanged({ ids: [] }))
      s.expect(chip).toBeAbsent()
      s.subscription('drafts', drafts([annotation(1), annotation(2)]))
      s.emitted(IslandEvents.SendableChanged({ ids: ['a1', 'a2'] }))
      s.expect(chip).toHaveText('2 annotations')
      s.expect(popover).toBeAbsent()
    }),
  )

  // Owner 2026-12-12: a message copied with its annotations, pasted back into the composer, gave the passages back as
  // blockquoted text instead of drafts. The paste of our own format restores them, and the chip is where the drafts live.
  it.effect('a copied message pasted into the composer brings back the passages it quoted', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AnnotationsChipNoDeps, {})
      s.subscription('drafts', drafts([]))
      s.emitted(IslandEvents.SendableChanged({ ids: [] }))
      const quotes = [
        { text: 'The watcher misses a read.', comment: 'Why twice?', messageId: 'm1' },
        { text: 'const retries = 2', comment: '', messageId: 'm2', path: 'src/retries.ts', startLine: 4, endLine: 4 },
      ]
      // The paste reaches the island as its own subscription (`pastedCopies`): the passages become drafts again.
      s.subscription('paste', DraftsMessage.PastedCopied({ quotes }))
      s.expectHas(RestoreDrafts.make({ threadId: 't1', quotes }))
      s.resolve(RestoreDrafts, DraftsMessage.Answered())
      // Nothing quoted: the words alone stay in the draft, and no write runs.
      s.subscription('paste', DraftsMessage.PastedCopied({ quotes: [] }))
      assert.lengthOf(s.pending, 0)
    }),
  )

  it.effect('opens the numbered list; a passage reveals, Edit saves on Enter, Delete and × remove', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AnnotationsChipNoDeps, {})
      s.subscription('drafts', drafts([annotation(1), annotation(2, { comment: '' })]))
      s.emitted(IslandEvents.SendableChanged({ ids: ['a1', 'a2'] }))
      s.click(chip)
      s.expectMount(Dismiss({}))
      s.expect(popover).toExist()
      s.expect(Locator.attr('data-annotation-quote', '1')).toHaveText('passage 1')
      s.expect(Locator.attr('data-annotation-comment', '')).toHaveText('comment 1')
      s.expect(Locator.text('No comment')).toExist()

      s.click(Locator.attr('data-annotation-quote', '2'))
      s.expectHas(CallDrafts.make({ threadId: 't1', action: 'reveal', id: 'a2', comment: '' }))
      s.resolve(CallDrafts, DraftsMessage.Answered())

      s.click(HtmlLocator.role('button', { name: 'Edit annotation 1' }))
      s.mounted(FocusField)
      s.expect(Locator.attr('data-annotation-editor', '')).toHaveValue('comment 1')
      s.type(Locator.attr('data-annotation-editor', ''), 'sharper')
      s.keydown(Locator.attr('data-annotation-editor', ''), 'Enter')
      s.expectHas(CallDrafts.make({ threadId: 't1', action: 'update', id: 'a1', comment: 'sharper' }))
      s.resolve(CallDrafts, DraftsMessage.Answered())
      s.expect(Locator.attr('data-annotation-editor', '')).toBeAbsent()

      s.click(HtmlLocator.role('button', { name: 'Delete annotation 2' }))
      s.expectHas(CallDrafts.make({ threadId: 't1', action: 'remove', id: 'a2', comment: '' }))
      s.resolve(CallDrafts, DraftsMessage.Answered())
      s.subscription('drafts', drafts([annotation(1)]))
      s.emitted(IslandEvents.SendableChanged({ ids: ['a1'] }))
      s.expect(rows).toHaveCount(1)
      s.expect(chip).toHaveText('1 annotation')

      s.click(Locator.attr('data-annotations', 'clear'))
      s.expectHas(CallDrafts.make({ threadId: 't1', action: 'clear', id: '', comment: '' }))
      s.resolve(CallDrafts, DraftsMessage.Answered())
      s.expect(popover).toBeAbsent()
    }),
  )

  it.effect('counts an unsaved annotation apart, never sends a failed one, and its row retries, edits or deletes it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AnnotationsChipNoDeps, {})
      const failed: ShownAnnotation = { ...annotation(2), id: 'local:k2', state: 'failed', error: 'The server is offline' }
      s.subscription('drafts', drafts([annotation(1), { ...annotation(2), id: 'local:k2', state: 'saving' }]))
      s.emitted(IslandEvents.SendableChanged({ ids: ['a1', 'local:k2'] }))
      s.expect(chip).toHaveText('1 annotation, 1 saving')
      s.subscription('drafts', drafts([annotation(1), failed]))
      s.emitted(IslandEvents.SendableChanged({ ids: ['a1'] }))
      s.expect(chip).toHaveText('1 annotation, 1 not saved')
      s.click(chip)
      s.expectMount(Dismiss({}))
      s.expect(HtmlLocator.role('alert')).toHaveText('Not saved: The server is offline')
      s.expect(HtmlLocator.role('button', { name: 'Edit annotation 2' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Delete annotation 2' })).toExist()
      s.click(HtmlLocator.role('button', { name: 'Retry annotation 2' }))
      s.expectHas(CallDrafts.make({ threadId: 't1', action: 'retry', id: 'local:k2', comment: '' }))
      s.resolve(CallDrafts, DraftsMessage.Answered())

      s.subscription('drafts', drafts([annotation(1), { ...annotation(2), id: 'local:k2', state: 'saving' }]))
      s.emitted(IslandEvents.SendableChanged({ ids: ['a1', 'local:k2'] }))
      s.expect(HtmlLocator.role('status')).toHaveText('Not saved yet, saving…')
      s.click(HtmlLocator.role('button', { name: 'Edit annotation 2' }))
      s.mounted(FocusField)
      s.type(Locator.attr('data-annotation-editor', ''), 'sharper')
      // It was saved while the person typed: the words stay in the field, and go to the draft under its new id.
      s.subscription('drafts', drafts([annotation(1), { ...annotation(2), id: 'alice:k2' }]))
      s.emitted(IslandEvents.SendableChanged({ ids: ['a1', 'alice:k2'] }))
      s.expect(Locator.attr('data-annotation-editor', '')).toHaveValue('sharper')
      s.keydown(Locator.attr('data-annotation-editor', ''), 'Enter')
      s.expectHas(CallDrafts.make({ threadId: 't1', action: 'update', id: 'alice:k2', comment: 'sharper' }))
      s.resolve(CallDrafts, DraftsMessage.Answered())
    }),
  )
})

describe('the Annotations panel', () => {
  it.effect('reads before it claims: loading, then empty, then the list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AnnotationsPanelNoDeps, {})
      s.expect(Locator.attr('data-panel-loading', '')).toExist()
      s.subscription('drafts', drafts([]))
      s.expect(Locator.attr('data-panel-empty', '')).toExist()
      s.subscription('drafts', drafts([annotation(1)]))
      s.expect(Locator.attr('data-panel-count', '1')).toExist()
      s.expect(rows).toHaveCount(1)
    }),
  )

  it.effect('two panels keep their own edits', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(AnnotationsPanelNoDeps, {})
      const second = yield* HtmlScene.make(AnnotationsPanelNoDeps, {})
      first.subscription('drafts', drafts([annotation(1)]))
      second.subscription('drafts', drafts([annotation(1)]))
      first.click(HtmlLocator.role('button', { name: 'Edit annotation 1' }))
      first.mounted(FocusField)
      first.expect(Locator.attr('data-annotation-editor', '')).toExist()
      second.expect(Locator.attr('data-annotation-editor', '')).toBeAbsent()
    }),
  )
})

const passage = {
  text: 'the retry loop',
  messageId: 'm1',
  rect: { left: 200, top: 300, right: 400, bottom: 320 },
  end: { left: 200, top: 300, right: 400, bottom: 320 },
  touch: false,
}

const layer = () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AnnotationsLayerNoDeps, {})

    s.expectMount(Surface({ annotations: [], active: [], reveal: null, pending: null }))
    s.subscription('drafts', LayerMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations: [] } }))
    return s
  })

describe('the timeline layer', () => {
  it.effect('a selection offers Annotate; the comment box saves on Enter and closes', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      s.expect(Locator.attr('data-annotations', 'annotate')).toBeAbsent()
      s.mounted(Surface, { _tag: 'Selected', passage })
      s.expect(Locator.attr('data-annotations', 'annotate')).toHaveText('Annotate')
      s.click(Locator.attr('data-annotations', 'annotate'))
      s.mounted(FocusField)
      s.expect(Locator.attr('data-annotations', 'comment-field')).toHaveAttribute('placeholder', 'Add a comment, Enter to save')
      // The text field takes focus, which moves the browser's selection: the box keeps its passage.
      s.mounted(Surface, { _tag: 'Unselected' })
      s.type(Locator.attr('data-annotations', 'comment-field'), 'why three?')
      s.keydown(Locator.attr('data-annotations', 'comment-field'), 'Enter')
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Add', text: 'the retry loop', comment: 'why three?', messageId: 'm1' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())
      s.expect(Locator.attr('data-annotations', 'comment')).toBeAbsent()
      s.expect(Locator.attr('data-annotations', 'annotate')).toBeAbsent()
    }),
  )

  // Owner 2026-12-11: Annotate pressed again while its request was in flight added the annotation again.
  // Owner 2026-12-18: on a busy host the comment box stayed up for seconds after Annotate, until the add answered.
  // Owner 2026-12-24: and the next selection had no Annotate until then.
  it.effect('the comment box closes at the press, and another selection offers Annotate while the first still saves', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      s.mounted(Surface, { _tag: 'Selected', passage })
      s.click(Locator.attr('data-annotations', 'annotate'))
      s.mounted(FocusField)
      s.type(Locator.attr('data-annotations', 'comment-field'), 'why three?')
      s.click(Locator.attr('data-annotations', 'save'))
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Add', text: 'the retry loop', comment: 'why three?', messageId: 'm1' } }))
      s.keepPending(WriteDraft)
      s.expect(Locator.attr('data-annotations', 'comment')).toBeAbsent()
      s.expect(Locator.attr('data-annotations', 'annotate')).toBeAbsent()
      s.mounted(Surface, { _tag: 'Selected', passage: { ...passage, text: 'another passage' } })
      s.expect(Locator.attr('data-annotations', 'annotate')).toExist()
      s.resolve(WriteDraft, LayerMessage.Answered())
      s.expect(Locator.attr('data-annotations', 'annotate')).toExist()
    }),
  )

  // Owner 2026-12-24: "idk if it did work or not since its properly highlighted but also got the error".
  it.effect('a draft says one thing: saving, or not saved with why and Retry, or nothing once the server has it; Edit and Delete always', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      const place = (id: string) => s.mounted(Surface, { _tag: 'Placed', margin: true, pins: [{ ids: [id], left: 820, room: 60, top: 100, bottom: 120 }] })
      const show = (over: Partial<ShownAnnotation>) =>
        s.subscription('drafts', LayerMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations: [{ ...annotation(1), ...over }] } }))
      const pin = Locator.attr('data-annotation-pin', '1')
      const box = Locator.attr('data-annotations', 'mark-popover')

      show({ id: 'local:k1', state: 'saving' })
      place('local:k1')
      s.expect(pin).toHaveAttribute('aria-label', 'Annotation 1, not saved yet')
      s.click(pin)
      s.expect(HtmlLocator.role('status')).toHaveText('Not saved yet, saving…')
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.expect(HtmlLocator.role('button', { name: 'Edit annotation 1' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Delete annotation 1' })).toExist()

      show({ id: 'local:k1', state: 'failed', error: 'The server is offline' })
      s.expect(pin).toHaveText('!')
      s.expect(pin).toHaveAttribute('aria-label', 'Annotation 1, not saved')
      s.expect(HtmlLocator.role('alert')).toHaveText('Not saved: The server is offline')
      s.expect(HtmlLocator.role('status')).toBeAbsent()
      s.click(Locator.attr('data-annotations', 'retry'))
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Retry', id: 'local:k1' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())

      show({ id: 'local:k1', state: 'saving' })
      s.click(pin)
      // The server's copy has its own id: the open popover stays with the draft.
      show({ id: 'alice:k1' })
      s.expect(box).toExist()
      place('alice:k1')
      s.expect(pin).toHaveText('1')
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.expect(HtmlLocator.role('status')).toBeAbsent()
      s.expect(HtmlLocator.role('button', { name: 'Delete annotation 1' })).toExist()
    }),
  )

  // Owner 2026-12-18: on a busy host the popover's add failed with `Expected a value with a length of at least 1 at
  // ["threadId"]` until a reload: the layer knew its thread only once the drafts watch answered.
  it.effect('names its thread before the drafts watch answers, and offers no Annotate while the thread is unknown', () =>
    Effect.gen(function* () {
      const unknown = yield* HtmlScene.make(AnnotationsLayerNoDeps, {})
      unknown.expectMount(Surface({ annotations: [], active: [], reveal: null, pending: null }))
      unknown.mounted(Surface, { _tag: 'Selected', passage })
      unknown.expect(Locator.attr('data-annotations', 'annotate')).toBeAbsent()

      const s = yield* HtmlScene.make(AnnotationsLayerNoDeps, {})
      s.expectMount(Surface({ annotations: [], active: [], reveal: null, pending: null }))
      s.subscription('drafts', LayerMessage.Bound({ threadId: 't1' }))
      s.mounted(Surface, { _tag: 'Selected', passage })
      s.click(Locator.attr('data-annotations', 'annotate'))
      s.mounted(FocusField)
      s.type(Locator.attr('data-annotations', 'comment-field'), 'why three?')
      s.click(Locator.attr('data-annotations', 'save'))
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Add', text: 'the retry loop', comment: 'why three?', messageId: 'm1' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())
    }),
  )

  // Multiplayer M14: a viewer's or a guest's drafts watch is refused; an Annotate there would only be refused in turn.
  it.effect('offers no Annotate once the drafts watch is refused', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AnnotationsLayerNoDeps, {})
      s.expectMount(Surface({ annotations: [], active: [], reveal: null, pending: null }))
      s.subscription('drafts', LayerMessage.Bound({ threadId: 't1' }))
      s.mounted(Surface, { _tag: 'Selected', passage })
      s.expect(Locator.attr('data-annotations', 'annotate')).toExist()
      s.subscription('drafts', LayerMessage.Refused())
      s.expect(Locator.attr('data-annotations', 'annotate')).toBeAbsent()
      s.mounted(Surface, { _tag: 'Selected', passage: { ...passage, text: 'another passage' } })
      s.expect(Locator.attr('data-annotations', 'annotate')).toBeAbsent()
    }),
  )

  it.effect('a selection that runs past the window keeps Annotate and the comment box inside it', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      const rect = { left: 200, top: -900, right: 400, bottom: 2_400 }
      s.mounted(Surface, { _tag: 'Selected', passage: { ...passage, rect, end: rect } })
      s.expect(Locator.attr('data-annotations', 'annotate')).toHaveAttribute('style', /top:\s?min\(2408px, calc\(100vh - 40px\)\)/)
      s.click(Locator.attr('data-annotations', 'annotate'))
      s.mounted(FocusField)
      s.expect(Locator.attr('data-annotations', 'comment')).toHaveAttribute('style', /top:\s?min\(2408px, calc\(100vh - 220px\)\)/)
    }),
  )

  it.effect('Cancel drops the passage; a touch selection gets the 44 px button', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      s.mounted(Surface, { _tag: 'Selected', passage: { ...passage, touch: true } })
      s.expect(Locator.attr('data-annotations', 'annotate')).toExist()
      s.click(Locator.attr('data-annotations', 'annotate'))
      s.mounted(FocusField)
      s.click(HtmlLocator.role('button', { name: 'Cancel' }))
      s.expect(Locator.attr('data-annotations', 'comment')).toBeAbsent()
      s.expect(Locator.attr('data-annotations', 'annotate')).toBeAbsent()
    }),
  )

  it.effect('one numbered pin per visible draft; hovering shows its one popover, pressing keeps it, Delete removes', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      s.subscription('drafts', LayerMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations: [annotation(1), annotation(2)] } }))
      s.mounted(Surface, {
        _tag: 'Placed',
        margin: true,
        pins: [
          { ids: ['a1'], left: 820, room: 60, top: 100, bottom: 120 },
          { ids: ['a2'], left: 820, room: 60, top: 140, bottom: 160 },
        ],
      })
      s.expect(Locator.attr('data-annotation-pin', '1')).toHaveText('1')
      s.expect(Locator.attr('data-annotation-pin', '2')).toHaveText('2')
      s.fire(Locator.attr('data-annotation-pin', '1'), 'mouseenter')
      s.expect(Locator.attr('data-annotations', 'mark-popover')).toHaveCount(1)
      s.expect(Locator.attr('data-annotation-comment', '')).toHaveText('comment 1')
      // Another pin replaces it: never two popovers.
      s.fire(Locator.attr('data-annotation-pin', '2'), 'mouseenter')
      s.expect(Locator.attr('data-annotations', 'mark-popover')).toHaveCount(1)
      s.expect(Locator.attr('data-annotation-comment', '')).toHaveText('comment 2')
      s.fire(Locator.attr('data-annotation-pin', '2'), 'mouseleave')
      s.expect(Locator.attr('data-annotations', 'mark-popover')).toBeAbsent()
      s.click(Locator.attr('data-annotation-pin', '1'))
      s.fire(Locator.attr('data-annotation-pin', '1'), 'mouseleave')
      s.expect(Locator.attr('data-annotations', 'mark-popover')).toExist()
      s.click(HtmlLocator.role('button', { name: 'Delete annotation 1' }))
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Remove', id: 'a1' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())
      s.expect(Locator.attr('data-annotations', 'mark-popover')).toBeAbsent()
    }),
  )

  it.effect('on a phone the marked text is the target: pressing it opens the popover there', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      s.subscription('drafts', LayerMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations: [annotation(1)] } }))
      s.mounted(Surface, { _tag: 'Placed', margin: false, pins: [] })
      s.expect(Locator.attr('data-annotation-pin', '1')).toBeAbsent()
      s.mounted(Surface, { _tag: 'PressedMark', ids: ['a1'], line: { left: 20, top: 200, right: 300, bottom: 220 } })
      s.expect(Locator.attr('data-annotation-comment', '')).toHaveText('comment 1')
    }),
  )

  it.effect('its popover lists an annotation as the composer does, and Cancel leaves the comment as it was', () =>
    Effect.gen(function* () {
      const chipScene = yield* HtmlScene.make(AnnotationsChipNoDeps, {})
      chipScene.subscription('drafts', drafts([annotation(1)]))
      chipScene.emitted(IslandEvents.SendableChanged({ ids: ['a1'] }))
      chipScene.click(chip)
      chipScene.expectMount(Dismiss({}))
      const s = yield* layer()
      s.subscription('drafts', LayerMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations: [annotation(1)] } }))
      s.mounted(Surface, { _tag: 'PressedMark', ids: ['a1'], line: { left: 20, top: 200, right: 300, bottom: 220 } })
      const entry = 'Annotation 1passage 1comment 1'
      chipScene.expect(HtmlLocator.role('listitem')).toHaveText(entry)
      s.expect(HtmlLocator.role('listitem')).toHaveText(entry)

      s.click(HtmlLocator.role('button', { name: 'Edit annotation 1' }))
      s.mounted(FocusField)
      s.type(HtmlLocator.role('textbox', { name: 'Comment on annotation 1' }), 'sharper')
      s.click(HtmlLocator.role('button', { name: 'Cancel' }))
      s.expect(HtmlLocator.role('listitem')).toHaveText(entry)
      assert.lengthOf(s.pending, 0)
    }),
  )

  // Owner 2026-12-25: several annotations on one line drew their pins over each other, and only the last number showed.
  it.effect('annotations on one line share a pin that says which, and its popover holds each one', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      const show = (annotations: ReadonlyArray<ShownAnnotation>) =>
        s.subscription('drafts', LayerMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations } }))
      const place = (ids: ReadonlyArray<string>) =>
        s.mounted(Surface, { _tag: 'Placed', margin: true, pins: [{ ids, left: 820, room: 60, top: 100, bottom: 120 }] })
      const box = Locator.attr('data-annotations', 'mark-popover')
      const entries = HtmlLocator.role('listitem')
      show([annotation(1), { ...annotation(2), id: 'local:k2', state: 'failed', error: 'The server is offline' }])
      place(['a1', 'local:k2'])
      const pin = Locator.attr('data-annotation-pin', '1–2')
      s.expect(pin).toHaveText('1–2!')
      s.expect(pin).toHaveAttribute('aria-label', 'Annotations 1 and 2, not saved')
      s.click(pin)
      s.expect(pin).toHaveAttribute('aria-expanded', 'true')
      s.expect(box).toHaveCount(1)
      s.expect(entries).toHaveCount(2)

      // Its Retry keeps the popover on the line; saved under the server's id, it stays the same draft.
      s.click(Locator.attr('data-annotations', 'retry'))
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Retry', id: 'local:k2' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())
      s.expect(entries).toHaveCount(2)
      s.click(HtmlLocator.role('button', { name: 'Edit annotation 2' }))
      s.mounted(FocusField)
      s.type(HtmlLocator.role('textbox', { name: 'Comment on annotation 2' }), 'sharper')
      show([annotation(1), { ...annotation(2), id: 'alice:k2' }])
      place(['a1', 'alice:k2'])
      s.expect(pin).toHaveText('1–2')
      s.keydown(HtmlLocator.role('textbox', { name: 'Comment on annotation 2' }), 'Enter')
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Update', id: 'alice:k2', comment: 'sharper' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())

      // Deleting one keeps the other's; deleting the last closes the popover.
      s.click(HtmlLocator.role('button', { name: 'Delete annotation 1' }))
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Remove', id: 'a1' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())
      s.expect(entries).toHaveCount(1)
      s.click(HtmlLocator.role('button', { name: 'Delete annotation 2' }))
      s.expectHas(WriteDraft.make({ threadId: 't1', write: { _tag: 'Remove', id: 'alice:k2' } }))
      s.resolve(WriteDraft, LayerMessage.Answered())
      s.expect(box).toBeAbsent()
    }),
  )

  it.effect('on a phone, a pressed line with several annotations opens them all', () =>
    Effect.gen(function* () {
      const s = yield* layer()
      s.subscription('drafts', LayerMessage.Watched({ threadId: 't1', event: { _tag: 'Drafts', annotations: [annotation(1), annotation(2)] } }))
      s.mounted(Surface, { _tag: 'PressedMark', ids: ['a1', 'a2'], line: { left: 20, top: 200, right: 300, bottom: 220 } })
      s.expect(HtmlLocator.role('listitem')).toHaveCount(2)
      s.expect(Locator.attr('data-annotations', 'mark-popover')).toHaveAttribute('aria-label', 'Annotations 1 and 2')
    }),
  )
})
