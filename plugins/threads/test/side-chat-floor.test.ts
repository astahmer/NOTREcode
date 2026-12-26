import { assert, describe, it } from '@effect/vitest'
import type { Message } from '@notrecode/threads/contracts'
import { timelinePage } from '@notrecode/threads/timeline'
import { openThread, Recording, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/**
 * A side chat starts under the messages it shares with the thread it was made from (`after`): it draws, counts and pages
 * back to its own only, until the person asks for the shared ones. Any other thread has none (`after: 0`).
 */

const message = (seq: number): Message => ({
  id: `m${seq}`,
  thread: 's1',
  seq,
  parts: [{ _tag: 'Text', text: `#${seq}` }],
  author: { id: 'alice', kind: 'human', installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: seq,
})
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => message(from + index))
const send = (model: ThreadViewModel, sent: ThreadViewMessage) => ThreadViewPart.update(model, sent)

/** A side chat sharing `after` messages, with `messages` loaded and `earlier` naming the page before them. */
const sideChat = (after: number, messages: ReadonlyArray<Message>, earlier: number | null = null): ThreadViewModel => ({
  ...openThread(ThreadViewPart.init().model, 's1', 'A question', undefined),
  messages,
  earlier,
  after,
  shares: after,
})
const drawn = (model: ThreadViewModel) => JSON.stringify(Recording.timeline(model).items)

describe('a side chat over the messages it shares', () => {
  it('draws its own messages, and the shared ones above them once asked', () => {
    const own = sideChat(4, range(1, 6))
    assert.notInclude(drawn(own), '#4')
    assert.include(drawn(own), '#5')
    assert.deepInclude(Recording.timeline(own), { above: 0, earlier: false })

    const whole = send(own, ThreadViewMessage.SharedHistory({ after: 0 })).model
    assert.include(drawn(whole), '#1')
    assert.include(drawn(whole), '#6')
    assert.notInclude(drawn(send(whole, ThreadViewMessage.SharedHistory({ after: 4 })).model), '#4')
  })

  it('says where its own messages start, once, only under shared ones', () => {
    const tags = (model: ThreadViewModel) => Recording.timeline(model).items.map(item => item._tag)
    const whole = (messages: ReadonlyArray<Message>) => send(sideChat(4, messages), ThreadViewMessage.SharedHistory({ after: 0 })).model
    assert.notInclude(tags(sideChat(4, range(1, 6))), 'SideStart', 'nothing is above it')
    const both = Recording.timeline(whole(range(1, 6))).items
    const at = both.findIndex(item => item._tag === 'SideStart')
    assert.include(JSON.stringify(both.slice(0, at)), '#4')
    assert.notInclude(JSON.stringify(both.slice(0, at)), '#5')
    assert.strictEqual(both[at + 1]?._tag, 'User', 'no divider under the rule')
    assert.strictEqual(tags(whole(range(1, 6))).filter(tag => tag === 'SideStart').length, 1)
    assert.strictEqual(tags(whole(range(1, 4))).at(-1), 'SideStart', 'nothing asked yet: the next one is its own')
    assert.notInclude(tags(whole(range(5, 6))), 'SideStart', 'the shared ones are not read yet')
    assert.notInclude(tags({ ...sideChat(0, range(1, 6)), after: 0 }), 'SideStart', 'any other thread')
  })

  it('says its first time once: the line above already names it, a later day gets its divider', () => {
    const divided = (sharesUntil: number) => Recording.timeline({ ...sideChat(4, range(5, 6)), sharesUntil }).items.some(item => item._tag === 'Divider')
    assert.isFalse(divided(4), 'asked right after it was made')
    assert.isTrue(divided(5 - 86_400_000 * 2), 'asked two days later')
  })

  it('reads no page that holds shared messages only, and counts its own alone', () => {
    const atFloor = sideChat(40, range(41, 60), 41)
    assert.deepStrictEqual(send(atFloor, ThreadViewMessage.ShowedEarlier()).commands, [])
    assert.deepInclude(Recording.timeline(atFloor), { above: 0, earlier: false })

    const long = sideChat(10, range(101, 100 + timelinePage), 101)
    assert.strictEqual(Recording.timeline(long).above, 90, 'messages 11 to 100 are its own')
    assert.include(
      send(long, ThreadViewMessage.ShowedEarlier()).commands.map(command => command.name),
      'LoadEarlier',
    )
  })

  it('finds words in its own messages, and in the shared ones once they are drawn', () => {
    const found = (model: ThreadViewModel) => {
      const typed = send(send(model, ThreadViewMessage.FindOpened({})).model, ThreadViewMessage.FindTyped({ value: '#' }))
      return typed.model.find.matches.length
    }
    const own = sideChat(4, range(1, 6))
    assert.strictEqual(found(own), 2)
    assert.strictEqual(found(send(own, ThreadViewMessage.SharedHistory({ after: 0 })).model), 6)
  })

  it('a shared message asked for by name draws the shared ones instead of missing it', () => {
    const own = sideChat(4, range(1, 6))
    const sought = send(own, ThreadViewMessage.RevealedMessage({ messageId: 'm2', root: 'thread-scroll' })).model
    assert.strictEqual(sought.after, 0)
    assert.include(drawn(sought), '#2')
    assert.strictEqual(send(own, ThreadViewMessage.RevealedMessage({ messageId: 'm6', root: 'thread-scroll' })).model.after, 4)
  })

  it('another thread opened in its place starts with no floor', () => {
    assert.strictEqual(openThread(sideChat(4, range(1, 6)), 't2', 'Other', undefined).after, 0)
  })
})
