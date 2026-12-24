import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'

import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { draftsAppend, draftsGet, draftsList, draftsRemove } from '../src/contracts.ts'
import { draftsPlugin } from '../src/index.ts'
import { alice, bob, clientFrom, createDraft, database, getDraft, push, removeDraft, takeUntil, watchDraft } from './harness.ts'

describe('shared drafts', () => {
  it.effect('creates a draft with a derived title, its references and its CRDT state', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(5_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, {
        text: 'Review the diff.\nCheck the edges.',
        thread: 'thread-1',
        message: 'message-9',
      })

      assert.strictEqual(created.draft.title, 'Review the diff.', 'a draft without a title is labelled from its first line')
      assert.strictEqual(created.draft.thread, 'thread-1', 'the thread is a reference field, stored by id')
      assert.strictEqual(created.draft.message, 'message-9', 'the message is a reference field, stored by id')
      assert.strictEqual(created.draft.createdBy, 'alice')
      assert.strictEqual(created.draft.characters, 'Review the diff.\nCheck the edges.'.length)
      assert.strictEqual(created.seq, 0)
      assert.strictEqual(created.text, 'Review the diff.\nCheck the edges.')

      // The state a channel returns is a real Yjs document: a client opens it and reads the body and the title.
      const client = clientFrom(created.state)
      assert.strictEqual(client.text(), 'Review the diff.\nCheck the edges.')
      assert.strictEqual(client.title(), 'Review the diff.')
      client.close()

      const read = yield* getDraft(kernel, created.draft.id)
      assert.deepStrictEqual(read.draft, created.draft)
      assert.strictEqual(read.text, created.text)
      yield* TestClock.setTime(6_000)
      const late = yield* getDraft(kernel, created.draft.id)
      assert.strictEqual(late.draft.updatedAt, 5_000, 'reading a draft does not move its timestamp')
    }).pipe(Effect.provide(database)),
  )

  it.effect('labels an empty draft and lists drafts newest first, by thread and by search', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const first = yield* createDraft(kernel, { text: 'Shared release plan', thread: 'thread-1' })
      yield* TestClock.setTime(2_000)
      const second = yield* createDraft(kernel, { title: 'Deploy checklist', text: 'Run the smoke tests.', thread: 'thread-2' })

      const all = yield* kernel.invoke(draftsList, {})
      assert.deepStrictEqual(
        all.drafts.map(draft => draft.id),
        [second.draft.id, first.draft.id],
        'most recently edited first',
      )

      const byThread = yield* kernel.invoke(draftsList, { thread: 'thread-2' })
      assert.deepStrictEqual(
        byThread.drafts.map(draft => draft.title),
        ['Deploy checklist'],
      )

      const found = yield* kernel.invoke(draftsList, { search: 'checklist' })
      assert.deepStrictEqual(
        found.drafts.map(draft => draft.id),
        [second.draft.id],
        'search matches the title',
      )
      const none = yield* kernel.invoke(draftsList, { search: 'nothing matches this' })
      assert.deepStrictEqual(none.drafts, [])

      const empty = yield* createDraft(kernel, {})
      assert.strictEqual(empty.draft.title, 'Shared draft')
    }).pipe(Effect.provide(database)),
  )

  it.effect('removes a draft, after which it is not found', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'Throwaway' })
      const removed = yield* removeDraft(kernel, created.draft.id)
      assert.strictEqual(removed.removed.id, created.draft.id)

      const after = yield* kernel.invoke(draftsGet, { draftId: created.draft.id }).pipe(Effect.flip)
      assert.strictEqual(after._tag, 'DraftNotFound')
      const listed = yield* kernel.invoke(draftsList, {})
      assert.deepStrictEqual(listed.drafts, [])
      // A removal is explicit: the contract refuses anything but `confirm: true`.
      const unconfirmed = yield* kernel.invokeEncoded(draftsRemove.id, { draftId: created.draft.id, confirm: false }).pipe(Effect.flip)
      assert.strictEqual(unconfirmed._tag, 'InvalidInput', 'a removal without confirm is refused by the contract')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a draft holds any size: a very large text is created, edited, joined and read whole', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const large = 'A line of a very long plan.\n'.repeat(80_000)
      const created = yield* createDraft(kernel, { text: large })
      assert.strictEqual(created.draft.characters, large.length)

      const client = clientFrom(created.state)
      client.append(large)
      yield* push(kernel, created.draft.id, client)
      yield* kernel.invoke(draftsAppend, { draftId: created.draft.id, text: large }).pipe(withInvocation(alice))
      client.close()

      const read = yield* getDraft(kernel, created.draft.id)
      const whole = `${large}${large}\n\n${large}`
      assert.isTrue(read.text === whole, `the whole text is kept: ${read.text.length} of ${whole.length} characters`)
      assert.strictEqual(read.draft.characters, whole.length)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a watcher of a large draft receives the edit, never the text again', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const large = 'x'.repeat(1_000_000)
      const created = yield* createDraft(kernel, { text: large })
      const watch = yield* watchDraft(kernel, { draftId: created.draft.id })
      const client = clientFrom(created.state)
      client.append('!')
      yield* push(kernel, created.draft.id, client)
      const updated = yield* takeUntil(watch.next, event => event._tag === 'Updated')
      assert.isBelow(JSON.stringify(updated).length, 1_000, 'one key press is a small event at any size of the draft')
      assert.strictEqual(updated._tag === 'Updated' ? updated.characters : -1, large.length + 1)
      client.close()
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('renames through the CRDT, so a co-editor sees the new title', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'Draft body' })
      const editor = clientFrom(created.state)
      editor.rename('Better title')
      yield* push(kernel, created.draft.id, editor, bob)

      const read = yield* getDraft(kernel, created.draft.id)
      assert.strictEqual(read.draft.title, 'Better title', 'the title travels as a CRDT value, in the same update stream')
      const listed = yield* kernel.invoke(draftsList, { search: 'better' })
      assert.deepStrictEqual(
        listed.drafts.map(draft => draft.id),
        [created.draft.id],
        'the mirrored column follows the CRDT title',
      )
      editor.close()
      assert.strictEqual(alice.participant.id, 'alice')
    }).pipe(Effect.provide(database)),
  )
})
