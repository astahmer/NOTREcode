import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { Effect, Schedule, Schema } from 'effect'
import { fill, platform, press, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * DSH's "Since you left": the page reports where the reader read a thread (`threads.see`); a turn that runs while no
 * page shows the thread leaves its answer below a "Since you left" line the next time the thread opens, and a thread
 * read to its end draws none.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const Seen = Schema.Struct({ seq: Schema.Number })

const script = JSON.stringify([{ text: ['First answer.'] }, { text: ['Answered while you were away.'] }])

describe('web: since you left', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'marks what a turn wrote while the thread was closed, and nothing once it was read',
      () =>
        Effect.gen(function* () {
          const { open, openAt, pageErrors, paths } = yield* openLiveSession(script)
          const first = yield* open(desktop)
          yield* fill(first, '#message-draft', 'First question')
          yield* press(first, '#message-draft', 'Enter')
          yield* seeText(first, '#messages', 'First answer.')
          const server = yield* Effect.promise(() => first.locator('meta[name="notrecode-server"]').getAttribute('content'))
          const token = yield* Effect.promise(() => first.locator('meta[name="notrecode-token"]').getAttribute('content'))
          const thread = new URL(first.url()).searchParams.get('thread') ?? ''
          assert.notStrictEqual(thread, '')
          if (server === null || token === null) return assert.fail('the page carries its transport URL and token')
          const invoke = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
          // The page reported the answer it showed before it closed: wait for its report, not for a time.
          const seen = invoke('threads.seen', { thread }).pipe(Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Seen))(body)))
          yield* seen.pipe(Effect.repeat({ until: place => place.seq > 1, schedule: Schedule.spaced('100 millis') }), Effect.timeout('10 seconds'))
          yield* Effect.promise(() => first.close())

          // A turn runs with no page open.
          yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Keep going' }] })
          yield* invoke('agent.run', { threadId: thread, wait: true })

          const back = yield* openAt(desktop, `/?panel=p1&view=thread&thread=${thread}`)
          yield* seeText(back, '#messages', 'Answered while you were away.')
          yield* seeText(back, '[data-part="since"]', 'Since you left')
          const order = yield* Effect.promise(() =>
            back.locator('#messages').evaluate(root => {
              const since = root.querySelector('[data-part="since"]')
              const answer = [...root.querySelectorAll('*')].find(node => node.textContent === 'Answered while you were away.')
              const old = [...root.querySelectorAll('*')].find(node => node.textContent === 'First answer.')
              if (since === null || answer === undefined || old === undefined) return 'missing'
              const after = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
              return after(old, since) && after(since, answer) ? 'between' : 'misplaced'
            }),
          )
          assert.strictEqual(order, 'between', 'the line sits between what was read and what is new')
          yield* paths.shoot(back, 'web-thread-ux/since-you-left-desktop.png')
          yield* Effect.promise(() => back.close())

          // Read to its end: the next open draws no line.
          const again = yield* openAt(desktop, `/?panel=p1&view=thread&thread=${thread}`)
          yield* seeText(again, '#messages', 'Answered while you were away.')
          yield* Effect.promise(() => again.locator('[id^="thread-scroll"][data-seen="read"]').waitFor({ state: 'attached', timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => again.locator('[data-part="since"]').count()), 0)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
