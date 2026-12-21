import { assert, describe, it } from '@effect/vitest'
import type { Message } from '@notrecode/threads/contracts'
import { openThread, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { Schema } from 'effect'

/**
 * A redialed socket resumes the thread's watch from its cursor (`messages.watch` with `cursor` and `tail`): its snapshot
 * holds only what came after the cursor, and its `earlier` speaks of those messages alone. The page before the cached
 * rows is still unread, so the loaded window keeps its own cursor (owner 2026-12-15: after a tab came back, the timeline
 * ended a few rows above "Since you left" until a reload).
 */

const decode = Schema.decodeUnknownSync(ThreadViewMessage)

const message = (seq: number): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text: `#${seq}` }],
  author: { id: seq % 2 === 0 ? 'agent:default' : 'alice', kind: seq % 2 === 0 ? 'agent' : 'human', installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: seq * 1_000,
})

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => message(from + index))

const snapshot = (messages: ReadonlyArray<Message>, earlier: number | null) =>
  decode({ _tag: 'ReceivedMessages', event: { _tag: 'Snapshot', thread: 't1', messages, cursor: messages.at(-1)?.seq ?? 0, earlier } })

const send = (model: ThreadViewModel, next: ThreadViewMessage) => ThreadViewPart.update(model, next)

/** The open's newest page of a 240-message thread: 161 to 240, with 160 messages before it. */
const opened = () => send(openThread(ThreadViewPart.init().model, 't1', 'Thread', undefined), snapshot(range(161, 240), 161)).model

describe('a resumed watch keeps the page cursor of the rows it adds to', () => {
  it('pages on from the oldest cached row after a resume brings two new messages', () => {
    const resumed = send(opened(), snapshot(range(241, 242), null)).model
    assert.strictEqual(resumed.earlier, 161)
    assert.deepStrictEqual(
      resumed.messages.map(item => item.seq),
      range(161, 242).map(item => item.seq),
    )
  })

  it('pages on from the oldest cached row after a resume that brought nothing', () => {
    assert.strictEqual(send(opened(), snapshot([], null)).model.earlier, 161)
  })

  it('takes the snapshot cursor when its page starts past the cached rows', () => {
    const jumped = send(opened(), snapshot(range(331, 410), 331)).model
    assert.strictEqual(jumped.earlier, 331)
    assert.strictEqual(jumped.messages[0]?.seq, 331)
  })
})

describe('a reopened thread keeps the page cursor of the rows it remembered', () => {
  it('pages on from the oldest remembered row when its newest page lands on them', () => {
    // Leave t1 for t2, then come back: the panel draws t1's remembered rows (161 to 240) at once, and the new watch's
    // newest page (163 to 242) lands on them. The 160 messages before 161 are still unread, so the first one, the
    // person's own ask, must stay reachable by scrolling up (owner 2026-12-21: a 348-message thread showed only agent answers).
    const away = openThread(opened(), 't2', 'Other', undefined)
    const back = send(openThread(away, 't1', 'Thread', undefined), snapshot(range(163, 242), 163)).model
    assert.strictEqual(back.earlier, 161)
    assert.strictEqual(back.messages[0]?.seq, 161)
  })
})
