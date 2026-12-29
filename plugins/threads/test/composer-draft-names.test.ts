// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, Stream } from 'effect'
import { type ComposerFacts, composerChannels, drawComposerFacts } from '@notrecode/threads/web/composer-facts'
import { openThread, ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/** The facts of a plain thread tab: only the fields this suite moves are spelled out per case. */
const base: ComposerFacts = {
  scope: '',
  threadId: 't1',
  sideChat: false,
  opened: 0,
  draft: 'a',
  draftReplaces: 0,
  taken: null,
  draftCaret: null,
  draftEdits: null,
  recalling: false,
  busy: false,
  subagentWorking: false,
  answerWait: false,
  inLine: false,
  runId: '',
  pending: [],
  preparing: 0,
  arriving: [],
  busyEnter: 'queue',
  sendsQueued: 0,
  draftNames: 'auto',
}

const send = (model: ReturnType<typeof ThreadViewPart.init>['model'], message: ThreadViewMessage) => ThreadViewPart.update(model, message)

describe('the composer’s `web.draftNames`', () => {
  it('stays off on a composer drawn before the setting is read', () => {
    assert.strictEqual(composerChannels.of('p-draft-names-untouched').current().draftNames, 'off')
  })

  it.effect('draws the composer again when only that setting changed, even while a person types', () =>
    Effect.gen(function* () {
      const panel = 'p-draft-names'
      const channel = composerChannels.of(panel)
      const drawn: Array<string> = []
      drawComposerFacts({ panel, facts: base, typed: false })
      yield* channel.changes.pipe(
        Stream.runForEach(facts => Effect.sync(() => drawn.push(facts.draftNames))),
        Effect.forkScoped,
      )
      yield* Effect.yieldNow
      drawComposerFacts({ panel, facts: { ...base, draft: 'ab', draftNames: 'auto' }, typed: true })
      yield* Effect.yieldNow
      assert.deepStrictEqual(drawn, ['auto'], 'the same setting is not a reason to draw the composer again')
      drawComposerFacts({ panel, facts: { ...base, draft: 'ab', draftNames: 'off' }, typed: true })
      yield* Effect.yieldNow
      assert.deepStrictEqual(drawn, ['auto', 'off'], 'a setting changed by any client reaches the composer mid-keystroke')
      assert.strictEqual(channel.current().draftNames, 'off')
    }).pipe(Effect.scoped),
  )

  it('reads `web.draftNames` as off unless it says auto or press', () => {
    const read = (draftNames: Schema.Json | undefined) =>
      ThreadViewPart.preferencesOf({ toolCalls: undefined, busyEnter: undefined, fontSize: undefined, draftNames }).draftNames
    assert.deepStrictEqual(['auto', 'press', 'off', undefined, 'always', true, null].map(read), ['auto', 'press', 'off', 'off', 'off', 'off', 'off'])
    assert.strictEqual(ThreadViewPart.init().model.draftNames, 'off', 'the default before the setting is read')
  })

  it('keeps the setting read when another thread opens in the same tab', () => {
    const read = send(
      openThread(ThreadViewPart.init().model, 't1', 'Fix login', undefined),
      ThreadViewPart.preferencesOf({ toolCalls: undefined, busyEnter: undefined, fontSize: undefined, draftNames: 'press' }),
    ).model
    assert.strictEqual(read.draftNames, 'press')
    assert.strictEqual(openThread(read, 't2', 'Add an index', undefined).draftNames, 'press')
  })
})
