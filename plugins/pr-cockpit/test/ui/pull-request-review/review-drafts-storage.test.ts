import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { vi } from 'vitest'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import type { KeptComment, ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewDrafts, shownDraftsAfter } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { keepReviewDrafts, readReviewDrafts, reviewDraftsChanges, reviewDraftsStorageKey } from '../../../src/ui/pull-request-review/review-drafts-storage.ts'

const target = makePullRequestTarget(7)
const key = reviewDraftsStorageKey(target)

const commentOn = (line: number, body: string): KeptComment => ({
  anchor: { path: 'src/queue.ts', start: null, end: { side: 'new', line } },
  quote: { before: null, lines: ['const open = true'], after: null },
  body,
})
const first = commentOn(2, 'Why open?')
const second = commentOn(9, 'Why here?')
const drafts: ReviewDrafts = { ...noReviewDrafts, comments: [first], texts: [{ field: { _tag: 'Reply', threadId: 'thread-1' }, text: 'Because' }] }
const withComments = (...comments: ReadonlyArray<KeptComment>): ReviewDrafts => ({ ...noReviewDrafts, comments })

const keptDrafts = Effect.map(readReviewDrafts(target), kept => kept.drafts)

const heardDuring = (doing: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const listening = yield* reviewDraftsChanges(target).pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
    yield* Effect.yieldNow
    yield* doing

    return [...(yield* Fiber.join(listening))]
  })

const storedIn = (before: string | null, after: string | null) => Object.assign(new Event('storage'), { key, oldValue: before, newValue: after })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('review drafts storage', () => {
  it.effect('gives back what was kept for a pull request, and nothing for another', () =>
    Effect.gen(function* () {
      useBrowserPage()
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: drafts })
      expect(yield* readReviewDrafts(target)).toEqual({ drafts, setAsideAs: null })
      expect((yield* readReviewDrafts(makePullRequestTarget(8))).drafts).toEqual(noReviewDrafts)
    }),
  )

  it.effect('keeps no edit nor blank text, and leaves nothing behind once all is sent', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      const { change } = yield* keepReviewDrafts(target, {
        before: noReviewDrafts,
        after: {
          ...drafts,
          texts: [
            ...drafts.texts,
            { field: { _tag: 'Edit', commentId: 'c', place: 'thread' }, text: 'mine', started: 'mine' },
            { field: { _tag: 'Comment' }, text: ' ' },
          ],
        },
      })
      expect(change.after).toEqual(drafts)
      expect(yield* keptDrafts).toEqual(drafts)
      yield* keepReviewDrafts(target, { before: drafts, after: noReviewDrafts })
      expect(held.size).toBe(0)
    }),
  )

  it.effect('keeps what each of two panels adds, and brings back nothing the other one sent', () =>
    Effect.gen(function* () {
      useBrowserPage()
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: withComments(first) })
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: withComments(second) })
      expect(yield* keptDrafts).toEqual(withComments(first, second))

      yield* keepReviewDrafts(target, { before: withComments(first), after: noReviewDrafts })
      const reworded = commentOn(9, 'Why right here?')
      yield* keepReviewDrafts(target, { before: withComments(first, second), after: withComments(first, reworded) })
      expect(yield* keptDrafts).toEqual(withComments(reworded))
    }),
  )

  it.effect('stores one comment per place when two panels write at the same one', () =>
    Effect.gen(function* () {
      useBrowserPage()
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: withComments(first, second) })
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: withComments({ ...first, body: 'Why now?' }) })
      expect(yield* keptDrafts).toEqual(withComments({ ...first, body: 'Why now?' }, second))
    }),
  )

  it.effect('leaves a draft another panel reworded when the older wording is removed', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const reworded = commentOn(2, 'Why open by default?')
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: withComments(reworded) })
      yield* keepReviewDrafts(target, { before: withComments(first), after: noReviewDrafts })
      expect(yield* keptDrafts).toEqual(withComments(reworded))
    }),
  )

  it.effect('tells the other panels of the page, and hears the other windows', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const change = { before: noReviewDrafts, after: withComments(first) }
      expect(yield* heardDuring(keepReviewDrafts(target, change))).toEqual([change])

      const stored = globalThis.localStorage.getItem(key)
      const elsewhere = Effect.sync(() => globalThis.window.dispatchEvent(storedIn(stored, null)))
      expect(yield* heardDuring(elsewhere)).toEqual([{ before: withComments(first), after: noReviewDrafts }])
    }),
  )

  it.effect('sets drafts nobody can read aside before anything is written, each under a key of its own', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      globalThis.localStorage.setItem(key, '{"comments":1}')
      expect(yield* readReviewDrafts(target)).toEqual({ drafts: noReviewDrafts, setAsideAs: `${key}:unreadable:1` })

      globalThis.localStorage.setItem(key, 'not json')
      expect(yield* keepReviewDrafts(target, { before: noReviewDrafts, after: drafts })).toMatchObject({ setAsideAs: `${key}:unreadable:2` })
      expect(held.get(`${key}:unreadable:1`)).toBe('{"comments":1}')
      expect(held.get(`${key}:unreadable:2`)).toBe('not json')
      expect(yield* keptDrafts).toEqual(drafts)
    }),
  )

  it.effect('writes over no unreadable drafts it cannot set aside', () =>
    Effect.gen(function* () {
      let full = false
      const held = useBrowserPage(() => full)
      globalThis.localStorage.setItem(key, 'not json')
      full = true
      const refused = yield* Effect.flip(keepReviewDrafts(target, { before: noReviewDrafts, after: drafts }))
      expect(refused._tag).toBe('ReviewDraftsStorageRefused')
      expect(held.get(key)).toBe('not json')
    }),
  )

  it.effect('says when the browser refuses to keep a draft', () =>
    Effect.gen(function* () {
      useBrowserPage(() => true)
      const refused = yield* Effect.flip(keepReviewDrafts(target, { before: noReviewDrafts, after: drafts }))
      expect(refused._tag).toBe('ReviewDraftsStorageRefused')

      vi.stubGlobal('localStorage', undefined)
      expect((yield* Effect.flip(readReviewDrafts(target)))._tag).toBe('ReviewDraftsStorageRefused')
    }),
  )

  it.effect('reads the drafts of the first version, whose quotes were one line', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const { anchor, body } = first
      globalThis.localStorage.setItem(key, JSON.stringify({ comments: [{ anchor, body, quote: 'const open = true' }], texts: [] }))
      expect(yield* readReviewDrafts(target)).toEqual({ drafts: withComments({ ...first, quote: 'const open = true' }), setAsideAs: null })
    }),
  )
})

describe('shownDraftsAfter', () => {
  it('takes what another panel added, reworded or sent', () => {
    const reworded = commentOn(2, 'Why open by default?')
    expect(shownDraftsAfter(withComments(first), { before: withComments(first), after: withComments(reworded, second) })).toEqual(
      withComments(reworded, second),
    )
    expect(shownDraftsAfter(withComments(first, second), { before: withComments(first), after: noReviewDrafts })).toEqual(withComments(second))
  })

  it('leaves what this panel wrote differently', () => {
    const mine = commentOn(2, 'Mine')
    expect(shownDraftsAfter(withComments(mine), { before: withComments(first), after: noReviewDrafts })).toEqual(withComments(mine))
  })
})
