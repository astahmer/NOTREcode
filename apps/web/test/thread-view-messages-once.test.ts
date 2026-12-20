import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { openThread, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/**
 * A thread's pages are read once, not on every render: the live server measured 1 513 `messages.list` calls and 693 MB in
 * five minutes, every view of one thread walking the same page again (plans/work/web-sync-engine.md, sync slice C's
 * biggest finding). The call site asks the client to keep its pages (`keep`) and drops them when that thread's own
 * message events land, so a render, a seek or a second view never reads a page the client already holds. The transport
 * half is proved in `packages/transport/test/client-coalesce.test.ts`.
 */

const decode = Schema.decodeUnknownSync(ThreadViewMessage)

const message = (seq: number) => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text' as const, text: `#${seq}` }],
  author: { id: 'agent:default', kind: 'agent' as const, installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: seq * 60_000,
})

const opened = (): ThreadViewModel => openThread(ThreadViewPart.init().model, 't1', 'Thread', undefined)

describe('a thread view asks for a page once', () => {
  it('drops the pages it holds when the thread says it changed, and only then', () => {
    const view = opened()
    const elsewhere = ThreadViewPart.update(view, ThreadViewMessage.ReceivedPlace({ thread: 't1', seq: 2 }))
    assert.notInclude(
      elsewhere.commands.map(command => command.name),
      'InvalidateMessages',
      'nothing else drops them: a place read, a render or a seek never reads a page again',
    )
    const messages = [1, 2, 3].map(message)
    const step = ThreadViewPart.update(view, decode({ _tag: 'ReceivedMessages', event: { _tag: 'Snapshot', thread: 't1', messages, cursor: 3, earlier: 1 } }))
    const dropped = step.commands.find(command => command.name === 'InvalidateMessages')
    assert.isDefined(dropped, 'a message event drops the pages the thread held')
    assert.include(JSON.stringify(dropped), 't1', 'the thread that changed, not every page on the page')
  })

  // Every new message in a busy thread dropped all of its older pages too, so scrolling back waited on a stalled server
  // for history the client already held. Messages are only appended: a page ending below the new seq cannot change.
  it('drops only the pages that could hold the new messages: from the lowest seq the event carries', () => {
    const view = opened()
    const delta = ThreadViewPart.update(view, decode({ _tag: 'ReceivedMessages', event: { _tag: 'Delta', message: message(90), cursor: 90 } }))
    const dropped = delta.commands.find(command => command.name === 'InvalidateMessages')
    assert.include(JSON.stringify(dropped), '"from":90', 'a delta keeps every page that ends below its own seq')
    const snapshot = ThreadViewPart.update(
      view,
      decode({ _tag: 'ReceivedMessages', event: { _tag: 'Snapshot', thread: 't1', messages: [41, 42].map(message), cursor: 42, earlier: 40 } }),
    )
    assert.include(JSON.stringify(snapshot.commands.find(command => command.name === 'InvalidateMessages')), '"from":41', 'a snapshot from its oldest message')
  })
})
