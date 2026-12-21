import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { RowWatcher } from '../src/contracts/views.ts'
import { typingBeat, typingLine } from '../src/ui-metadata.ts'
import { firstBeat, nextBeat } from '../src/ui/typing-beat.ts'
import { Configure, ResolveColors, seatOf, TypingLineMessage, TypingLineNoDeps, type TypingSeat } from '../src/ui/typing-line.ts'
import { typingSentence } from '../src/ui/typing-words.ts'

/**
 * Who is typing, in a fixed line above the thread composer (plan §8.1): "Lee is typing…", "Lee and Bea are typing…",
 * "Several people are typing…", with 16 px faces; and the composer's side, which says it types on a keystroke and stops
 * on send or blur. The server side (the flag, its lapse, the hidden person, the agent, the caller) is proved in
 * `typing.test.ts`.
 */

const typist = (participant: string, name: string): RowWatcher => ({ participant, kind: 'human', name, agent: null, typing: true })
const lee = typist('lee', 'Lee Park')
const bea = typist('bea', 'Bea')
const cy = typist('cy', 'Cy Young')

const line = Locator.attr('data-presence', 'typing')
const held = (typing: TypingSeat['typing']): TypingSeat => ({ held: true, typing })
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

  it.effect('says who types by first name, with one-initial faces, and empties its held line when they stop', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TypingLineNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, TypingLineMessage.Configured({ threadId: 't1' }))
      s.expect(line).toBeAbsent()

      s.subscription(overview, TypingLineMessage.Received({ seat: held({ count: 1, typists: [lee] }) }))
      s.expect(words).toHaveText('Lee is typing…')
      s.expect(line).toHaveAttribute('data-typing', 'on')
      // A 16 px face holds one initial: "LP" spilled out of it.
      s.expect(face('lee')).toHaveText('L')
      s.expectHas(ResolveColors.make({ ids: ['lee'] })).resolve(ResolveColors, TypingLineMessage.Colored({ colors: { lee: 'green' } }))
      s.expect(face('lee')).toHaveAttribute('data-color', 'green')

      s.subscription(overview, TypingLineMessage.Received({ seat: held({ count: 2, typists: [bea, lee] }) }))
      s.expect(words).toHaveText('Bea and Lee are typing…')
      s.expectHas(ResolveColors.make({ ids: ['bea'] })).resolve(ResolveColors, TypingLineMessage.Colored({ colors: {} }))

      s.subscription(overview, TypingLineMessage.Received({ seat: held({ count: 4, typists: [bea, lee, cy] }) }))
      s.expect(words).toHaveText('Several people are typing…')
      s.expect(line).toHaveAttribute('data-count', '4')
      s.expectHas(ResolveColors.make({ ids: ['cy'] })).resolve(ResolveColors, TypingLineMessage.Colored({ colors: {} }))

      // The last keystroke lapsed, or they sent: the words go, the line keeps its place so the composer does not move.
      s.subscription(overview, TypingLineMessage.Received({ seat: held(null) }))
      s.expect(line).toHaveAttribute('data-typing', 'off')
      s.expect(line).toHaveAttribute('role', 'status')
      s.expect(words).toBeAbsent()

      // Everyone else left: alone, the line takes no room.
      s.subscription(overview, TypingLineMessage.Received({ seat: { held: false, typing: null } }))
      s.expect(line).toBeAbsent()
    }),
  )

  it('holds the line while another person is on the thread, never for agents alone', () => {
    const person = { participant: 'bea', kind: 'human', name: 'Bea', agent: null } as const
    const agent = { participant: 'run:r1', kind: 'agent', name: null, agent: null } as const
    assert.deepStrictEqual(seatOf(undefined), { held: false, typing: null }, 'alone on the thread')
    assert.deepStrictEqual(seatOf({ thread: 't1', watching: 1, watchers: [person] }), { held: true, typing: null })
    assert.deepStrictEqual(seatOf({ thread: 't1', watching: 1, watchers: [agent] }), { held: false, typing: null }, 'an agent never types')
    // A fourth face past the row's three may be a person.
    assert.strictEqual(seatOf({ thread: 't1', watching: 4, watchers: [agent, agent, agent] }).held, true)
    assert.deepStrictEqual(seatOf({ thread: 't1', watching: 1, watchers: [lee], typing: 1 }), { held: true, typing: { count: 1, typists: [lee] } })
  })
})

describe('the typing words', () => {
  it('keeps a whole name when the first word would not tell the typists apart', () => {
    // Guests are numbered, not named: "Guest 2" is not "Guest".
    assert.strictEqual(typingSentence([typist('g2', 'Guest 2')], 1), 'Guest 2 is typing…')
    assert.strictEqual(typingSentence([typist('g2', 'Guest 2'), typist('g3', 'Guest 3')], 2), 'Guest 2 and Guest 3 are typing…')
    // Two people who share a first name are told apart by their whole names.
    assert.strictEqual(typingSentence([lee, typist('lee-2', 'Lee Marvin')], 2), 'Lee Park and Lee Marvin are typing…')
    assert.strictEqual(typingSentence([lee, bea], 2), 'Lee and Bea are typing…')
    // Past two, names stop helping.
    assert.strictEqual(typingSentence([lee, bea, cy], 3), 'Several people are typing…')
  })
})

describe('the composer typing beat', () => {
  it('starts on the first edit, renews only after half the window, and stops once on send, an emptied field or a blur', () => {
    const started = nextBeat(firstBeat, 'edit', 1_000)
    assert.deepStrictEqual(started.send, true)
    const quiet = nextBeat({ ...started.beat, renewMillis: 2_000 }, 'edit', 2_500)
    assert.strictEqual(quiet.send, null, 'a keystroke within the half window sends nothing')
    const renewed = nextBeat(quiet.beat, 'edit', 3_000)
    assert.strictEqual(renewed.send, true)
    const sent = nextBeat(renewed.beat, 'empty', 3_100)
    assert.strictEqual(sent.send, false, 'a send empties the field and ends it at once')
    assert.strictEqual(nextBeat(sent.beat, 'empty', 3_200).send, null, 'and only once')
    const blurred = nextBeat(nextBeat(firstBeat, 'edit', 0).beat, 'blur', 10)
    assert.strictEqual(blurred.send, false, 'focus leaving the field ends it at once')
    assert.strictEqual(nextBeat(blurred.beat, 'edit', 20).send, true, 'and the next keystroke starts it again')
    assert.strictEqual(nextBeat({ ...firstBeat, muted: true }, 'edit', 0).send, null, 'a refused composer says nothing more')
    assert.strictEqual(firstBeat.renewMillis, 2_500, 'a heartbeat at most every 2.5 s before the server names its window')
  })
})
