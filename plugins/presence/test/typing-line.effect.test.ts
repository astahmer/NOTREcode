import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { RowWatcher } from '../src/contracts.ts'
import { typingBeat, typingLine } from '../src/ui-metadata.ts'
import { firstBeat, nextBeat } from '../src/ui/typing-beat.ts'
import { Configure, ResolveColors, TypingLineMessage, TypingLineNoDeps } from '../src/ui/typing-line.ts'
import { typingSentence } from '../src/ui/typing-words.ts'

/**
 * Who is typing, above the thread composer (plan §8.1): "Lee is typing…", "Lee and Bea are typing…", "3 people are
 * typing…", with their faces; and the composer's side, which says it types on a keystroke and stops on send. The
 * server side (the flag, its lapse, the hidden person, the agent, the caller) is proved in `typing.test.ts`.
 */

const typist = (participant: string, name: string): RowWatcher => ({ participant, kind: 'human', name, agent: null, typing: true })
const lee = typist('lee', 'Lee Park')
const bea = typist('bea', 'Bea')
const cy = typist('cy', 'Cy Young')

const line = Locator.attr('data-presence', 'typing')
const words = Locator.attr('data-part', 'typing-words')
const face = (participant: string) => Locator.attr('data-typist', participant)

/** The thread's typists, from the page's shared `presence.overview`. */
const overview = Subscription.keyOf('presence-typing', 't1')

describe('the composer typing line', () => {
  it('is a thread.composer.dock item that needs the overview, and the beat a binder item that needs presence.typing', () => {
    assert.deepStrictEqual(typingLine, {
      _tag: 'SlotItem',
      plugin: 'presence',
      slot: 'thread.composer.dock',
      id: 'presence.typing-line',
      rank: 900,
      title: 'Who is typing',
      requires: ['presence.overview'],
      source: { _tag: 'Island', module: '@notrecode/presence/ui/typing-line' },
    })
    assert.strictEqual(typingBeat.slot, 'thread.composer.binder')
    assert.deepStrictEqual(typingBeat.requires, ['presence.typing'])
  })

  it.effect('says who types by first name, with their faces, and goes when they stop', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TypingLineNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, TypingLineMessage.Configured({ threadId: 't1' }))
      s.expect(line).toBeAbsent()

      s.subscription(overview, TypingLineMessage.Received({ typing: { count: 1, typists: [lee] } }))
      s.expect(words).toHaveText('Lee is typing…')
      s.expect(face('lee')).toHaveText('LP')
      s.expectHas(ResolveColors.make({ ids: ['lee'] })).resolve(ResolveColors, TypingLineMessage.Colored({ colors: { lee: 'green' } }))
      s.expect(face('lee')).toHaveAttribute('data-color', 'green')

      s.subscription(overview, TypingLineMessage.Received({ typing: { count: 2, typists: [bea, lee] } }))
      s.expect(words).toHaveText('Bea and Lee are typing…')
      s.expectHas(ResolveColors.make({ ids: ['bea'] })).resolve(ResolveColors, TypingLineMessage.Colored({ colors: {} }))

      s.subscription(overview, TypingLineMessage.Received({ typing: { count: 4, typists: [bea, lee, cy] } }))
      s.expect(words).toHaveText('4 people are typing…')
      s.expect(line).toHaveAttribute('data-count', '4')
      s.expectHas(ResolveColors.make({ ids: ['cy'] })).resolve(ResolveColors, TypingLineMessage.Colored({ colors: {} }))

      // The last keystroke lapsed, or they sent: the line goes.
      s.subscription(overview, TypingLineMessage.Received({ typing: null }))
      s.expect(line).toBeAbsent()
    }),
  )
})

describe('the typing words', () => {
  it('keeps a whole name when the first word would not tell the typists apart', () => {
    // Guests are numbered, not named: "Guest 2" is not "Guest".
    assert.strictEqual(typingSentence([typist('g2', 'Guest 2')], 1), 'Guest 2 is typing…')
    assert.strictEqual(typingSentence([typist('g2', 'Guest 2'), typist('g3', 'Guest 3')], 2), 'Guest 2 and Guest 3 are typing…')
    // Two people who share a first name are told apart by their whole names.
    assert.strictEqual(typingSentence([lee, typist('lee-2', 'Lee Marvin')], 2), 'Lee Park and Lee Marvin are typing…')
    assert.strictEqual(typingSentence([lee, bea], 2), 'Lee and Bea are typing…')
  })
})

describe('the composer typing beat', () => {
  it('starts on the first edit, renews only after half the window, and stops once on send or an emptied field', () => {
    const started = nextBeat(firstBeat, 'edit', 1_000)
    assert.deepStrictEqual(started.send, true)
    const quiet = nextBeat({ ...started.beat, renewMillis: 2_000 }, 'edit', 2_500)
    assert.strictEqual(quiet.send, null, 'a keystroke within the half window sends nothing')
    const renewed = nextBeat(quiet.beat, 'edit', 3_000)
    assert.strictEqual(renewed.send, true)
    const sent = nextBeat(renewed.beat, 'send', 3_100)
    assert.strictEqual(sent.send, false, 'a send ends it at once')
    assert.strictEqual(nextBeat(sent.beat, 'send', 3_200).send, null, 'and only once')
    assert.strictEqual(nextBeat(nextBeat(firstBeat, 'edit', 0).beat, 'empty', 10).send, false, 'an emptied field stops it')
    assert.strictEqual(nextBeat({ ...firstBeat, muted: true }, 'edit', 0).send, null, 'a refused composer says nothing more')
  })
})
