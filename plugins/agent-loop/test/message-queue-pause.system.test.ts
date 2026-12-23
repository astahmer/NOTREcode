import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, liveTimeout, openLiveSession, openStatus, platform, press, seeAttached, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Pausing a thread's queue from its card header on the real dev app: while paused a completed turn sends nothing, the
 * pause survives a reload and the header says so, resume sends the waiting message as the next turn, and the queue card
 * empties. `NOTRECODE_SCREENSHOTS=1` writes `artifacts/queue/{desktop,phone}-06-paused.webp` and `-07-resumed.webp`.
 */

type Page = Parameters<typeof seeText>[0]

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const script = JSON.stringify([
  { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
  { text: ['Saved.'] },
  { text: ['Queued one answered.'] },
])

const Listed = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
  paused: Schema.Boolean,
})

/** The queue as the kernel stores it, read through the page's own door: the operation, not its drawing. */
const storedQueue = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    const threadId = yield* Effect.promise(() => page.locator('[data-thread-panel]').first().getAttribute('data-thread-panel'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    assert.isNotNull(threadId, 'the panel names its thread')
    const body = yield* invokeOperation({ server, token, operation: 'agent.queue.list', input: { threadId } })
    const listed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))(body)

    return { texts: listed.messages.map(message => message.text), paused: listed.paused }
  })

describe('web: pause and resume a thread’s queue from its card header', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of [desktop, phone])
      it.effect(
        `pauses at ${viewport.width} px: a completed turn sends nothing, the pause survives a reload, resume sends the next message`,
        () =>
          Effect.gen(function* () {
            const { open, pageErrors, paths } = yield* openLiveSession(script)
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(paths.artifacts, 'queue'), { recursive: true })
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `queue/${viewport.name}-${name}.png`)
            yield* fill(page, '#message-draft', 'Write a note')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')

            yield* openStatus(page)
            yield* fill(page, '#message-draft', 'alpha')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeVisible(page, '[data-queued]:has-text("alpha")', 10_000)

            // The header's pause button pauses the queue: the card says so and the store agrees.
            yield* Effect.promise(() => page.locator('[data-queue-action="pause"]').click())
            yield* seeText(page, '[data-part="queue-header"]', 'paused')
            assert.isTrue((yield* storedQueue(page)).paused, 'the pause is stored')
            yield* shoot('06-paused')

            // The turn completes; the paused queue leaves alpha alone, still drawn above the composer.
            yield* Effect.promise(() => page.locator('#approval #approve').first().click())
            yield* seeText(page, '#messages', 'Saved.')
            yield* seeVisible(page, '[data-queued]:has-text("alpha")', 10_000)
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#messages', { hasText: 'alpha' }).count()),
              0,
              'a paused queue sends nothing after the turn completes',
            )

            // The pause is persisted: a reload draws the paused header and still holds alpha.
            yield* Effect.promise(() => page.reload())
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* openStatus(page)
            yield* seeText(page, '[data-part="queue-header"]', 'paused')
            yield* seeVisible(page, '[data-queued]:has-text("alpha")', 10_000)

            // Resume sends alpha as the next turn, then the queue card empties.
            yield* Effect.promise(() => page.locator('[data-queue-action="resume"]').click())
            yield* seeText(page, '#messages', 'alpha')
            yield* seeText(page, '#messages', 'Queued one answered.')
            yield* seeGone(page, '[data-queued]')
            yield* seeGone(page, '[data-part="queue-header"]')
            const resumed = yield* storedQueue(page)
            assert.deepStrictEqual(resumed, { texts: [], paused: false }, 'the queue is empty and no longer paused')
            yield* shoot('07-resumed')
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        liveTimeout,
      )
  })
})
