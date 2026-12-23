import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { fill, liveTimeout, openLiveSession, openStatus, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Moving a queued message to another thread on the real dev app: while a turn waits on approval, a queued message's row
 * opens the Move to thread… dialog (`[data-queue-action="transfer"]`), typing narrows the threads, a pick moves the row
 * (`agent.queue.transfer`), the source queue keeps the other message and the target thread receives it. At 1280 and 390
 * px; `NOTRECODE_SCREENSHOTS=1` writes `artifacts/queue/{desktop,phone}-05-moved.png`.
 */

type Page = Parameters<typeof seeText>[0]

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const script = JSON.stringify([
  { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
  { text: ['Saved.'] },
  { text: ['Other answered.'] },
  { text: ['Spare.'] },
])

const Created = Schema.Struct({ id: Schema.String })
const Drafted = Schema.Struct({ text: Schema.String })
const Listed = Schema.Struct({ messages: Schema.Array(Schema.Struct({ parts: Schema.Array(Schema.Json) })) })
type Listed = typeof Listed.Type

/** The text a thread's messages carry, joined per message. */
const textOf = (message: Listed['messages'][number]) =>
  message.parts.flatMap(part => (typeof part === 'object' && part !== null && '_tag' in part && part._tag === 'Text' ? [String(part.text)] : [])).join('\n')

/** The queue rows' texts, top first, as drawn. */
const seeQueue = (page: Page, order: ReadonlyArray<string>) =>
  Effect.promise(() =>
    page.waitForFunction(
      expected => Array.from(document.querySelectorAll('[data-queued]'), row => (row.textContent ?? '').trim()).join('|') === expected,
      order.join('|'),
      { timeout: 10_000 },
    ),
  )

const row = (page: Page, text: string) => page.locator('[data-queued]', { hasText: text })

const messagesOf = (target: { readonly server: string; readonly token: string; readonly thread: string }) =>
  invokeOperation({
    server: target.server,
    token: target.token,
    operation: 'messages.list',
    input: { thread: target.thread, limit: 100 },
  }).pipe(
    Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))(body)),
    Effect.map(listed => listed.messages.map(textOf)),
  )

describe('web: moving a queued message to another thread', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of [desktop, phone])
      it.effect(
        `moves a queued message to another thread from its row at ${viewport.width} px`,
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
            for (const text of ['alpha', 'beta']) {
              yield* fill(page, '#message-draft', text)
              yield* press(page, '#message-draft', 'Enter')
              yield* seeVisible(page, `[data-queued]:has-text("${text}")`, 10_000)
            }
            yield* seeText(page, '[data-part="queue-header"]', '2 queued')

            const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(server, 'the page carries its transport URL')
            assert.isNotNull(token, 'the page carries its token')
            const other = yield* invokeOperation({ server, token, operation: 'threads.create', input: { title: 'Other thread' } }).pipe(
              Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(body)),
            )

            yield* Effect.promise(() => row(page, 'beta').locator('[data-queue-action="transfer"]').click())
            yield* seeVisible(page, '[role="dialog"][aria-label="Move to thread"]', 10_000)
            yield* fill(page, '[role="dialog"][aria-label="Move to thread"] input[aria-label="Search threads"]', 'Other')
            yield* Effect.promise(() =>
              page.locator('[role="dialog"][aria-label="Move to thread"] [data-thread-option]', { hasText: 'Other thread' }).first().click(),
            )
            yield* seeQueue(page, ['alpha'])
            const drafted = yield* invokeOperation({
              server,
              token,
              operation: 'drafts.open',
              input: { thread: other.id, purpose: 'composer' },
            }).pipe(
              Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Drafted))(body)),
              Effect.map(draft => draft.text),
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('beta') }),
              Effect.timeout('10 seconds'),
            )
            assert.include(drafted, 'beta', 'the idle target’s composer draft holds the moved message')
            const sentToOther = yield* messagesOf({ server, token, thread: other.id })
            assert.isFalse(
              sentToOther.some(text => text.includes('beta')),
              'the idle target sent nothing',
            )
            yield* shoot('05-moved')
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        liveTimeout,
      )
  })
})
