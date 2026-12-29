import { assert, describe, it } from '@effect/vitest'
import { desktop, notreCli, openSession, phone, platform, seeAttached, seeCount, seeVisible, type Viewport } from '@notrecode/web-testing'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'

/**
 * Visual reviews a delegated thread asked, which reached the person in the thread at the top of its delegation, and
 * which the person sent from there (the owner, 29 December: "it used to be shown as if i was sending message […] now i
 * couldnt see that"). The answers record goes to the thread that asked; the thread the person answered in draws one
 * line per sent review on their side, naming the asking thread, the lines of a row grouped, each one opening its review.
 *
 * Every name and text is invented. Screenshots under `plugins/agent-loop/artifacts/review-sent-relay/` with
 * `NOTRECODE_SCREENSHOTS=1`; each is taken before the checks of its screen, so a run on the old code keeps its pictures.
 */

const viewports: ReadonlyArray<Viewport> = [desktop, phone]
// Two flat pictures whose stored ids are known before the session starts.
const pictures = {
  before: {
    id: 'sha256:935da7b190fcf1a9993edf11d8b081526bdec6fb953a6b346bfe97f3f0fa5df2',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAOklEQVR42u3PMQ0AAAwDoPoXWw3VsHMJOCB9LgICAgICAgICAgICAgICAgICAgICAgICAgICAgICFwOTpuWWRPd9vQAAAABJRU5ErkJggg==',
  },
  after: {
    id: 'sha256:cf936c9b5d3975b64dc0ae87bdf97c1d315da7299ed9b3be6578f0a42b3a4683',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAPElEQVR42u3PQQkAAAgEsItvSbNoBp/CYAWW6XotAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIXCwSY6Voty018AAAAAElFTkSuQmCC',
  },
}
const review = (question: string, title: string) => ({ question, review: { changes: [{ title, before: pictures.before.id, after: pictures.after.id }] } })
const asks = [review('Is the new guide page good?', 'The guide card'), review('Is the footer good?', 'The footer')] as const
const verdicts = [
  { verdict: 'change', words: 'Less padding under the links' },
  { verdict: 'good', words: '' },
] as const

// The child's turn asks both reviews and ends; its last lines answer the wakes the answers records give.
const task = 'Redo the guide page'
const script = JSON.stringify([
  ...asks.map(ask => ({ match: task, toolCalls: [{ name: 'questions_ask', params: { questions: [ask], wait: false } }] })),
  { match: task, text: ['Asked. I go on with the rest.'] },
  { match: task, text: ['Thanks, I take less padding.'] },
  { match: task, text: ['Thanks, the footer stays.'] },
])

const Created = Schema.Struct({ id: Schema.String })
const Listed = Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String, threadId: Schema.NullOr(Schema.String), status: Schema.String }))
const Relayed = Schema.Struct({ relayThreadId: Schema.optional(Schema.String) })
const Shown = Schema.Struct({ review: Schema.Struct({ changes: Schema.Array(Schema.Struct({ after: Schema.String, before: Schema.NullOr(Schema.String) })) }) })
const Marked = Schema.Struct({ review: Schema.Struct({ changes: Schema.Array(Schema.Struct({ mark: Schema.Struct({ at: Schema.Number }) })) }) })

const line = '[data-review-sent]'

describe('web: a visual review a delegated thread asked, sent from the thread above it', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is one line per review on your side of the thread you answered in, naming the asking thread, and opens it',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { home, open, pageErrors, invoke, paths } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'review-sent-relay'), { recursive: true })
          for (const [name, picture] of Object.entries(pictures))
            assert.strictEqual(
              Schema.decodeUnknownSync(Created)(yield* invoke('artifacts.put', { base64: picture.base64, name: `${name}.png` })).id,
              picture.id,
            )

          const parent = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Site redesign' })).id
          const child = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Guide for new users' })).id
          // No page may link threads (`threads.link` is a delegation's own write): the command line does.
          yield* notreCli(home, ['ops', 'run', 'threads.link', JSON.stringify({ threadId: child, parentId: parent, kind: 'delegation' })])
          yield* invoke('messages.send', { thread: parent, parts: [{ _tag: 'Text', text: 'Redo the site' }] })
          yield* invoke('messages.send', { thread: child, parts: [{ _tag: 'Text', text: task }] })
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['questions.ask'] }] })
          yield* invoke('agent.run', { threadId: child, agent: 'default', wait: true })
          const asked = yield* invoke('questions.list', { threadId: child }).pipe(
            Effect.map(Schema.decodeUnknownSync(Listed)),
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: found => found.length === asks.length }),
            Effect.timeout('60 seconds'),
          )
          for (const [index, ask] of asks.entries()) {
            const id = asked.find(each => each.question === ask.question)?.id ?? ''
            const relayed = Schema.decodeUnknownSync(Relayed)(yield* invoke('questions.get', { id }))
            assert.strictEqual(relayed.relayThreadId, parent, 'the review is relayed to the thread at the top')
            const shown = Schema.decodeUnknownSync(Shown)(yield* invoke('questions.get', { id })).review.changes[0]
            const { verdict, words } = verdicts[index] ?? verdicts[0]
            yield* invoke('questions.mark', { id, change: 0, verdict, words, after: shown?.after ?? '', before: shown?.before ?? null, seen: null })
            const mark = Schema.decodeUnknownSync(Marked)(yield* invoke('questions.get', { id }))
            yield* invoke('questions.sendReview', { id, seen: mark.review.changes.map(change => change.mark.at) })
          }

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const origin = new URL(page.url()).origin
            yield* Effect.promise(() => page.goto(`${origin}/?thread=${encodeURIComponent(parent)}`))
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* Effect.promise(() => page.locator('#messages').getByText('Redo the site').first().waitFor({ state: 'visible', timeout: 30_000 }))
            // The relayed reviews are drawn after the person's message: give them a moment to arrive before the picture.
            yield* Effect.promise(() =>
              page
                .locator(line)
                .first()
                .waitFor({ state: 'visible', timeout: 10_000 })
                .catch(() => undefined),
            )
            // The picture waits for the rest of the page too: the header names the sub-thread and the status is known.
            if (viewport.touch !== true) {
              yield* Effect.promise(() => page.getByText('1 sub-thread').first().waitFor({ state: 'visible', timeout: 30_000 }))
              yield* Effect.promise(() => page.getByText('Checking status…').waitFor({ state: 'hidden', timeout: 30_000 }))
            }
            yield* Effect.promise(() => page.locator('#messages').evaluate(list => list.scrollTo({ top: list.scrollHeight })))
            yield* paths.shoot(page, `review-sent-relay/thread-${viewport.width}.png`)
            yield* seeCount(page, line, asks.length)
            const tops = yield* Effect.promise(() =>
              page.locator(line).evaluateAll(all =>
                all.map(each => {
                  const box = each.getBoundingClientRect()
                  return [box.top, box.bottom]
                }),
              ),
            )
            const [first, second] = tops
            assert.isTrue(
              first !== undefined && second !== undefined && Math.abs((second[0] ?? 0) - (first[1] ?? 0)) <= 1,
              `${viewport.name}: the two lines read as one block (${JSON.stringify(tops)})`,
            )
            const texts = yield* Effect.promise(() => page.locator(line).allInnerTexts())
            assert.include(texts[0] ?? '', '1 to change', `${viewport.name}: the first line says what to change`)
            assert.include(texts[0] ?? '', 'Less padding under the links', `${viewport.name}: with the person's words`)
            assert.include(texts[1] ?? '', 'Good', `${viewport.name}: the second line says it was good`)
            for (const text of texts) assert.include(text, 'Guide for new users', `${viewport.name}: each line names the thread that asked`)
            const boxes = yield* Effect.promise(() => page.locator(line).evaluateAll(all => all.map(each => each.getBoundingClientRect().right)))
            for (const right of boxes) assert.isTrue(right >= viewport.width / 2, `${viewport.name}: on the person's side`)
            yield* Effect.promise(() => page.locator(line).first().click())
            yield* seeVisible(page, '[data-review-tools]', 15_000)
            yield* paths.shoot(page, `review-sent-relay/opened-${viewport.width}.png`)
            yield* Effect.promise(() => page.close())
          }
          // The asking thread keeps its answers record.
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${encodeURIComponent(child)}`))
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeVisible(page, '[data-kind="agent-loop.answers"]', 30_000)
          yield* seeCount(page, line, 0)
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Two threads, two sent reviews and a served page at two widths: a cold dev server on a loaded host.
      240_000,
    )
  })
})
