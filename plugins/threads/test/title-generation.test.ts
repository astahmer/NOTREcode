import { assert, describe, it } from '@effect/vitest'
import { OperationFailed } from '@notrecode/kernel/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { generatingTitles } from '@notrecode/web-plugin/shell-channel'
import { Effect, Schema, Stream } from 'effect'
import { generateThreadTitle, titleOutcomeToast } from '../src/ui/title-generation.ts'

const clientOf = (invokeById: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json, OperationFailed>) =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: () => Effect.die(new Error('this test only calls by id')),
    invokeById,
    stream: () => Stream.die(new Error('this test opens no stream')),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const renamed: Schema.Json = { thread: 't1', title: 'Plan the launch', previousTitle: 'Hello', outcome: 'renamed', model: 'scripted/titler' }

describe('generating a thread title', () => {
  it('turns each outcome into the page toast: Undo, the fit, the server reason, and no action for busy', () => {
    assert.deepStrictEqual(titleOutcomeToast({ _tag: 'Renamed', threadId: 't1', title: 'Plan the launch', previousTitle: 'Hello' }), {
      message: 'Renamed thread to “Plan the launch”',
      action: { label: 'Undo', command: 'thread.rename', input: { threadId: 't1', title: 'Hello', expectedTitle: 'Plan the launch' } },
    })
    assert.deepStrictEqual(titleOutcomeToast({ _tag: 'Unchanged', threadId: 't1' }), { message: 'The title still fits' })
    assert.deepStrictEqual(titleOutcomeToast({ _tag: 'Failed', threadId: 't1', reason: 'the model refused', modelNotChosen: false }), {
      message: 'Could not generate a title: the model refused',
    })
    assert.deepStrictEqual(titleOutcomeToast({ _tag: 'Failed', threadId: 't1', reason: 'no title model is chosen', modelNotChosen: true }), {
      message: 'Could not generate a title: no title model is chosen',
      action: { label: 'Open settings', command: 'settings.section', input: { section: 'config:thread-titles' } },
    })
    assert.isNull(titleOutcomeToast({ _tag: 'Busy', threadId: 't1' }))
  })

  it.effect('calls threads.generateTitle once, shows the thread generating while it runs and clears the mark on success', () =>
    Effect.gen(function* () {
      let during: ReadonlyArray<string> = []
      const calls: Array<[string, Schema.Json]> = []
      const client = clientOf((operation, input) =>
        Effect.sync(() => {
          calls.push([operation, input])
          during = generatingTitles.current()

          return renamed
        }),
      )
      const outcome = yield* generateThreadTitle({ client, threadId: 't1' })
      assert.deepStrictEqual(outcome, { _tag: 'Renamed', threadId: 't1', title: 'Plan the launch', previousTitle: 'Hello' })
      assert.deepStrictEqual(calls, [['threads.generateTitle', { thread: 't1' }]])
      assert.deepStrictEqual(during, ['t1'])
      assert.deepStrictEqual(generatingTitles.current(), [])
    }),
  )

  it.effect('keeps both the server’s message and its next step in the toast for every refusal, including a limit’s reset time', () =>
    Effect.gen(function* () {
      const failures = [
        {
          tag: 'ThreadTitleRefused',
          message: 'the title model scripted/default answered a text too long for a title (121 characters)',
          hint: 'Retry once; if it happens again, name another model in Settings › Plugins › Generated titles.',
        },
        {
          tag: 'ThreadTitleUnavailable',
          message: 'the title model claude-code/haiku could not answer: account limit reached; resets at 2026-12-27T00:00:00.000Z',
          hint: 'Choose another account or model in Settings › Plugins › Generated titles, or wait for the limit to reset.',
        },
        {
          tag: 'ThreadTitleRenamedMeanwhile',
          message: 'thread t1 is titled “A title typed meanwhile” now, not “Hello”: the title generated meanwhile was not written',
          hint: 'The thread keeps the title it has now; ask for a new title again if you still want one.',
        },
      ] as const
      for (const failure of failures) {
        const outcome = yield* generateThreadTitle({
          client: clientOf(() =>
            Effect.fail(
              new OperationFailed({
                operationId: 'threads.generateTitle',
                error: { _tag: failure.tag, message: failure.message, hint: failure.hint },
                hint: failure.hint,
              }),
            ),
          ),
          threadId: 't1',
        })
        assert.deepStrictEqual(outcome, {
          _tag: 'Failed',
          threadId: 't1',
          reason: `${failure.message} — ${failure.hint}`,
          modelNotChosen: false,
        })
        assert.deepStrictEqual(titleOutcomeToast(outcome), {
          message: `Could not generate a title: ${failure.message} — ${failure.hint}`,
        })
      }
      assert.deepStrictEqual(generatingTitles.current(), [])
    }),
  )

  it.effect('a second call while one runs is Busy and calls no model, and a failure clears the busy mark', () =>
    Effect.gen(function* () {
      generatingTitles.publish(['t1'])
      let calls = 0
      const busy = yield* generateThreadTitle({
        client: clientOf(() => {
          calls += 1
          return Effect.succeed(renamed)
        }),
        threadId: 't1',
      })
      assert.deepStrictEqual(busy, { _tag: 'Busy', threadId: 't1' })
      assert.strictEqual(calls, 0)
      generatingTitles.publish([])
      const failed = yield* generateThreadTitle({
        client: clientOf(() =>
          Effect.fail(
            new OperationFailed({
              operationId: 'threads.generateTitle',
              error: { _tag: 'ThreadTitleModelNotChosen', message: 'no title model is chosen for thread t1', hint: 'Choose one.' },
              hint: 'Choose one.',
            }),
          ),
        ),
        threadId: 't1',
      })
      assert.strictEqual(failed._tag, 'Failed')
      assert.isTrue(failed._tag === 'Failed' && failed.modelNotChosen)
      assert.include(failed._tag === 'Failed' ? failed.reason : '', 'no title model is chosen')
      assert.deepStrictEqual(generatingTitles.current(), [])
    }),
  )
})
