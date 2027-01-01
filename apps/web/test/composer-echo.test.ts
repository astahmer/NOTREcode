// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { type ComposerFacts, composerChannels, drawComposerFacts } from '@notrecode/threads/web/composer-facts'
import { openThread, ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/**
 * A composer keystroke already lives in the field: the thread view records the draft for the page's commands, but its
 * facts render is the same composer, so it does not publish the draft straight back (one less render per key).
 */
describe('composer keystroke facts', () => {
  it('marks a composer-originated draft as local and clears it on the next update', () => {
    const opened = { ...openThread(ThreadViewPart.init().model, 't1', 'One', undefined), turnKnown: true }
    const typed = ThreadViewPart.update(opened, ThreadViewMessage.ComposerTyped({ value: 'ab' }))
    assert.strictEqual(typed.model.draft, 'ab')
    assert.isTrue(typed.model.composerTyped)
    const command = ThreadViewPart.update(typed.model, ThreadViewMessage.UpdatedDraft({ value: 'from a command' }))
    assert.strictEqual(command.model.draft, 'from a command')
    assert.isFalse(command.model.composerTyped)
    const other = ThreadViewPart.update(typed.model, ThreadViewMessage.GotAnswering({ as: '' }))
    assert.isFalse(other.model.composerTyped, 'another update draws the composer facts again')
  })

  it('marks a send or command as replacing the draft, never the field’s own typing', () => {
    const opened = { ...openThread(ThreadViewPart.init().model, 't1', 'One', undefined), turnKnown: true }
    const typed = ThreadViewPart.update(opened, ThreadViewMessage.ComposerTyped({ value: 'hello' }))
    assert.strictEqual(typed.model.draftReplaces, 0, 'a keystroke is not a replacement')
    const sent = ThreadViewPart.update(typed.model, ThreadViewMessage.Submitted({}))
    assert.strictEqual(sent.model.draftReplaces, 1, 'the send cleared the draft')
    const command = ThreadViewPart.update(sent.model, ThreadViewMessage.UpdatedDraft({ value: 'from a command' }))
    assert.strictEqual(command.model.draftReplaces, 2)
    assert.deepStrictEqual([typed.model.taken, sent.model.taken, command.model.taken], [null, 'hello', null], 'only a send takes the draft')
    const again = ThreadViewPart.update(sent.model, ThreadViewMessage.ComposerTyped({ value: 'and this' }))
    const queued = ThreadViewPart.update(again.model, ThreadViewMessage.Submitted({}))
    assert.deepInclude(queued.model, { draft: '', draftReplaces: 2, taken: 'and this' }, 'a press before the answer queues the draft')
    const cleared = ThreadViewPart.update(again.model, ThreadViewMessage.UpdatedDraft({ value: '' }))
    assert.deepInclude(cleared.model, { draft: '', draftReplaces: 2, taken: null }, 'a command that empties the field sends nothing')
  })

  it.effect('keeps a keystroke for the next reader without drawing the composer again; any other fact draws', () =>
    Effect.gen(function* () {
      const base: ComposerFacts = {
        scope: '',
        threadId: 't1',
        opened: 0,
        draft: 'a',
        draftReplaces: 0,
        taken: null,
        recalling: false,
        busy: false,
        sideChat: false,
        subagentWorking: false,
        answerWait: false,
        runId: '',
        pending: [],
        preparing: 0,
        arriving: [],
        inLine: false,
        sendsQueued: 0,
        busyEnter: 'queue',
      }
      const channel = composerChannels.of('p-echo')
      const drawn: Array<string> = []
      drawComposerFacts({ panel: 'p-echo', facts: base, typed: false })
      yield* channel.changes.pipe(
        Stream.runForEach(facts => Effect.sync(() => drawn.push(facts.draft))),
        Effect.forkScoped,
      )
      yield* Effect.yieldNow
      drawComposerFacts({ panel: 'p-echo', facts: { ...base, draft: 'ab' }, typed: true })
      yield* Effect.yieldNow
      assert.deepStrictEqual(drawn, ['a'], 'the keystroke is not drawn back')
      assert.strictEqual(channel.current().draft, 'ab', 'a composer drawn again reads it')
      drawComposerFacts({ panel: 'p-echo', facts: { ...base, draft: 'ab', busy: true }, typed: true })
      yield* Effect.yieldNow
      assert.deepStrictEqual(drawn, ['a', 'ab'], 'another fact draws the composer')
    }).pipe(Effect.scoped),
  )

  // An open thread's box reads `web.replyPlaceholder` from these facts: a change of that setting alone must reach a box
  // already drawn, as a change of `web.composerPlaceholder` does.
  it.effect('a change of web.replyPlaceholder alone reaches an open message box', () =>
    Effect.gen(function* () {
      const base: ComposerFacts = {
        scope: '',
        threadId: 't1',
        opened: 0,
        draft: '',
        draftReplaces: 0,
        taken: null,
        recalling: false,
        busy: false,
        sideChat: false,
        subagentWorking: false,
        answerWait: false,
        runId: '',
        pending: [],
        preparing: 0,
        arriving: [],
        inLine: false,
        sendsQueued: 0,
        busyEnter: 'queue',
        replyPlaceholder: 'Ask for follow-up changes',
      }
      const channel = composerChannels.of('p-reply-words')
      const drawn: Array<string | undefined> = []
      drawComposerFacts({ panel: 'p-reply-words', facts: base, typed: false })
      yield* channel.changes.pipe(
        Stream.runForEach(facts => Effect.sync(() => drawn.push(facts.replyPlaceholder))),
        Effect.forkScoped,
      )
      yield* Effect.yieldNow
      drawComposerFacts({ panel: 'p-reply-words', facts: { ...base, replyPlaceholder: 'Ask anything' }, typed: false })
      yield* Effect.yieldNow
      assert.deepStrictEqual(drawn, ['Ask for follow-up changes', 'Ask anything'], 'the box draws the new words')
    }).pipe(Effect.scoped),
  )
})
