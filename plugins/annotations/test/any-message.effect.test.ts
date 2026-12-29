// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import type { Item } from '@notrecode/threads/timeline'
import { Timeline } from '@notrecode/threads/web/timeline-component'
import { type TimelineFacts, timelineChannels } from '@notrecode/threads/web/timeline-facts'
import { ThreadAccess, type ThreadRights } from '@notrecode/threads/web/thread-rights'
import { QuoteMarks } from '@notrecode/web-plugin/quote-marks'
import { Effect } from 'effect'
import { selectionLayer } from '../src/ui-metadata.ts'

/**
 * Multiplayer M16 (plans/work/multiplayer.md section 9, D53): words of a person's message are annotated as an agent's
 * reply is, and the quote keeps that message's id. The real timeline is drawn in a page, words of each row are selected
 * as a pointer does, and the selection reads what the layer's Annotate quotes. A viewer is offered no Annotate: the
 * layer draws only where the thread hands a reader who may comment or send.
 */

const items: ReadonlyArray<Item> = [
  {
    _tag: 'User',
    key: 'm1:0',
    messageId: 'm1',
    author: 'local',
    authorName: undefined,
    text: 'Please make the retry loop configurable',
    steer: undefined,
    files: [],
    quotes: [],
    at: 0,
  },
  {
    _tag: 'Prose',
    key: 'm2:0',
    messageId: 'm2',
    author: undefined,
    authorName: undefined,
    text: 'The retry loop now reads its limit from the config.',
    live: false,
    at: 0,
    media: {},
    unshown: {},
    sizes: {},
  },
]

const facts: TimelineFacts = {
  scope: '',
  threadId: 't1',
  items,
  earlier: false,
  later: null,
  landing: false,
  jumpedTo: '',
  newestAsked: false,
  opened: 1,
  late: null,
  above: 0,
  below: 0,
  expanded: [],
  thumbs: {},
  unreadable: {},
  files: {},
}

/** Resolves once `predicate` holds: the timeline draws on its own fiber. */
const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

/** Selects `words` inside the row of `turn`, as a pointer dragged across them. */
const select = (page: Element, turn: 'user' | 'agent', words: string): Selection => {
  const row = page.querySelector(`[data-turn="${turn}"][data-message-id]`)
  assert.instanceOf(row, HTMLElement, `a ${turn} row carries its message id`)
  const range = QuoteMarks.locate({ root: page, text: words, messageId: row.getAttribute('data-message-id') ?? '' })
  assert.isDefined(range, `the ${turn} row holds "${words}"`)
  const selection = window.getSelection()
  assert.isNotNull(selection)
  selection.removeAllRanges()
  selection.addRange(range)
  return selection
}

describe('annotating any message', () => {
  it.live("selecting words of a person's message quotes them with that message's id, as on an agent reply", () =>
    Effect.gen(function* () {
      const page = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const panel = document.body.appendChild(document.createElement('div'))
          panel.setAttribute('data-thread-panel', '')
          return panel
        }),
        created => Effect.sync(() => created.remove()),
      )
      timelineChannels.of('m16').publish(facts)
      yield* BrowserHost.mountEffect(Timeline, { panel: 'm16' }, page, { head: false })
      yield* settled(
        page,
        () =>
          page.querySelector('[data-turn="user"][data-message-id="m1"]') !== null && page.querySelector('[data-turn="agent"][data-message-id="m2"]') !== null,
      )

      const person = QuoteMarks.selected({ root: page, selection: select(page, 'user', 'retry loop configurable') })
      assert.deepStrictEqual({ text: person?.text, messageId: person?.messageId }, { text: 'retry loop configurable', messageId: 'm1' })

      const agent = QuoteMarks.selected({ root: page, selection: select(page, 'agent', 'reads its limit') })
      assert.deepStrictEqual({ text: agent?.text, messageId: agent?.messageId }, { text: 'reads its limit', messageId: 'm2' })

      // The saved quote is found again in the person's message, so its mark paints and a reveal scrolls to it.
      const found = QuoteMarks.locate({ root: page, text: 'retry loop configurable', messageId: 'm1' })
      assert.strictEqual(found?.toString(), 'retry loop configurable')
      window.getSelection()?.removeAllRanges()
    }),
  )

  it('offers Annotate to whoever may comment or send, and never to a viewer', () => {
    // The rights `threads.access` names, read into the `reader` param the shell hands every thread region.
    const draws = (rights: ThreadRights) => slotWhenHolds({ when: selectionLayer.when, params: { threadId: 't1', reader: ThreadAccess.readerOf(rights) } })
    assert.isTrue(draws(['read', 'comment', 'queue', 'steer', 'approve']), 'a member, approver or owner annotates')
    assert.isTrue(draws(['read', 'comment']), 'a commenter annotates')
    assert.isTrue(draws(null), 'unknown rights (a server without members) draw it: the server decides')
    assert.isFalse(draws(['read']), 'a viewer only reads')
  })
})
