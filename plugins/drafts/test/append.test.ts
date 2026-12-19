import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Result } from 'effect'
import { draftsAppend } from '../src/contracts.ts'
import { draftsPlugin } from '../src/index.ts'
import { clientFrom, database, getDraft, openComposer, push } from './harness.ts'
import { Doc } from 'yjs'
import { Base64 } from 'effect/encoding'
import * as Y from 'yjs'

/** `drafts.append`: how a plugin adds to a draft without a CRDT of its own (a queued message moved into a composer). */
describe('drafts.append', () => {
  it.effect('joins the text after a blank line and keeps what a person already typed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const opened = yield* openComposer(kernel, 'thread-1')
      const editor = clientFrom(opened.state)
      editor.append('typed by hand')
      yield* push(kernel, opened.draft.id, editor)
      editor.close()

      const appended = yield* kernel.invoke(draftsAppend, { draftId: opened.draft.id, text: 'moved message' })
      assert.strictEqual((yield* getDraft(kernel, opened.draft.id)).text, 'typed by hand\n\nmoved message')
      assert.isAbove(appended.seq, 1)

      const empty = yield* openComposer(kernel, 'thread-2')
      yield* kernel.invoke(draftsAppend, { draftId: empty.draft.id, text: 'first words' })
      assert.strictEqual((yield* getDraft(kernel, empty.draft.id)).text, 'first words', 'an empty body gets no blank line')
    }).pipe(Effect.provide(database)),
  )

  it.effect('adds items to the JSON array under a meta key, after the ones already there', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const opened = yield* openComposer(kernel, 'thread-1')
      yield* kernel.invoke(draftsAppend, { draftId: opened.draft.id, metaKey: 'parts', items: [{ kind: 'a' }] })
      yield* kernel.invoke(draftsAppend, { draftId: opened.draft.id, text: 'and text', metaKey: 'parts', items: [{ kind: 'b' }] })

      const read = yield* getDraft(kernel, opened.draft.id)
      const doc = new Doc()
      const bytes = Base64.decode(read.state)
      assert.isTrue(Result.isSuccess(bytes))
      if (Result.isSuccess(bytes)) Y.applyUpdate(doc, bytes.success)
      assert.deepStrictEqual(JSON.parse(String(doc.getMap('meta').get('parts'))), [{ kind: 'a' }, { kind: 'b' }])
      assert.strictEqual(read.text, 'and text')
    }).pipe(Effect.provide(database)),
  )

  it.effect('refuses the title as a list to add to', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const opened = yield* openComposer(kernel, 'thread-1')
      const refused = yield* kernel.invoke(draftsAppend, { draftId: opened.draft.id, metaKey: 'title', items: ['x'] }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'DraftInputInvalid')
    }).pipe(Effect.provide(database)),
  )
})
