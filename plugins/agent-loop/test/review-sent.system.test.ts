import { assert, describe, it } from '@effect/vitest'
import { desktop, openSession, phone, platform, seeAttached, seeCount, type Viewport } from '@notrecode/web-testing'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'

/**
 * A visual review the person sent, in the thread that asked it, on the served page at 1280 and 390 px (the owner, 29
 * December: their answers had become invisible). Asked by a turn that has ended, by a turn somebody stopped, and from
 * outside with no turn: each thread gets one answers record on the person's side, with what they said.
 *
 * Every name and text is invented. Screenshots under `plugins/agent-loop/artifacts/review-sent/` with
 * `NOTRECODE_SCREENSHOTS=1`; each is taken before the checks of its screen, so a run on the old code keeps its pictures.
 */

const viewports: ReadonlyArray<Viewport> = [desktop, phone]
// Two flat pictures whose stored ids are known before the session starts, for the scripted turns to ask with.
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

const cases = [
  { name: 'ended', title: 'Guide for new users', task: 'Redo the guide page', ask: review('Is the new guide page good?', 'The guide card') },
  { name: 'stopped', title: 'Site footer', task: 'Redo the footer', ask: review('Is the footer good?', 'The footer') },
  { name: 'outside', title: 'Store listing', task: 'Check the store listing', ask: review('Is the store listing good?', 'The listing') },
] as const
const [ended, stopped, outside] = cases
const waiting = { question: 'Which colour for the links?', options: [{ label: 'Blue' }, { label: 'Grey' }] }

// A conversation's turns are found by its first message. The ended turn asks and finishes; the stopped one asks, then
// waits on a second question until it is stopped; each thread's last line answers the wake its answers record gives.
const script = JSON.stringify([
  { match: ended.task, toolCalls: [{ name: 'questions_ask', params: { questions: [ended.ask], wait: false } }] },
  { match: ended.task, text: ['Asked. I go on with the rest.'] },
  { match: ended.task, text: ['Thanks, I keep the page as it is.'] },
  { match: stopped.task, toolCalls: [{ name: 'questions_ask', params: { questions: [stopped.ask], wait: false } }] },
  { match: stopped.task, toolCalls: [{ name: 'questions_ask', params: { questions: [waiting] } }] },
  { match: stopped.task, text: ['Thanks, I take less padding.'] },
  { match: outside.task, text: ['Thanks, I fix the listing.'] },
])

const Created = Schema.Struct({ id: Schema.String })
const Started = Schema.Struct({ runId: Schema.String })
const Listed = Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String, threadId: Schema.NullOr(Schema.String), status: Schema.String }))
const Shown = Schema.Struct({ review: Schema.Struct({ changes: Schema.Array(Schema.Struct({ after: Schema.String, before: Schema.NullOr(Schema.String) })) }) })
const Marked = Schema.Struct({ review: Schema.Struct({ changes: Schema.Array(Schema.Struct({ mark: Schema.Struct({ at: Schema.Number }) })) }) })

const record = '[data-kind="agent-loop.answers"]'

describe('web: a visual review you sent', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is one answers record on your side of the thread that asked it, whether its turn ended, was stopped or never was',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, invoke, paths } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'review-sent'), { recursive: true })
          for (const [name, picture] of Object.entries(pictures))
            assert.strictEqual(
              Schema.decodeUnknownSync(Created)(yield* invoke('artifacts.put', { base64: picture.base64, name: `${name}.png` })).id,
              picture.id,
            )
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['questions.ask'] }] })

          const threads = new Map<string, string>()
          for (const each of cases) {
            const thread = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: each.title })).id
            threads.set(each.name, thread)
            yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: each.task }] })
          }
          const listed = (thread: string) => Effect.map(invoke('questions.list', { threadId: thread }), Schema.decodeUnknownSync(Listed))
          const reviewIn = (thread: string, question: string) =>
            listed(thread).pipe(
              Effect.map(found => found.find(each => each.question === question)),
              Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: found => found !== undefined }),
              Effect.timeout('60 seconds'),
              Effect.map(found => found?.id ?? ''),
            )

          // Ended: the turn asked, went on and finished.
          const endedThread = threads.get(ended.name) ?? ''
          yield* invoke('agent.run', { threadId: endedThread, agent: 'default', wait: true })
          const endedId = yield* reviewIn(endedThread, ended.ask.question)
          // Stopped: the turn asked, then waits on another question until somebody stops it.
          const stoppedThread = threads.get(stopped.name) ?? ''
          const { runId } = Schema.decodeUnknownSync(Started)(yield* invoke('agent.run', { threadId: stoppedThread, agent: 'default' }))
          const stoppedId = yield* reviewIn(stoppedThread, stopped.ask.question)
          yield* reviewIn(stoppedThread, waiting.question)
          yield* invoke('runs.cancel', { runId, force: true })
          // Outside: asked straight through the API, by no turn of this thread.
          const outsideThread = threads.get(outside.name) ?? ''
          yield* invoke('questions.ask', { threadId: outsideThread, wait: false, questions: [outside.ask] })
          const outsideId = yield* reviewIn(outsideThread, outside.ask.question)

          for (const questionId of [endedId, stoppedId, outsideId]) {
            const shown = Schema.decodeUnknownSync(Shown)(yield* invoke('questions.get', { id: questionId })).review.changes[0]
            yield* invoke('questions.mark', {
              id: questionId,
              change: 0,
              verdict: 'change',
              words: 'Less padding under the links',
              after: shown?.after ?? '',
              before: shown?.before ?? null,
              seen: null,
            })
            const mark = Schema.decodeUnknownSync(Marked)(yield* invoke('questions.get', { id: questionId }))
            yield* invoke('questions.sendReview', { id: questionId, seen: mark.review.changes.map(change => change.mark.at) })
          }

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            for (const each of cases) {
              const thread = threads.get(each.name) ?? ''
              yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${encodeURIComponent(thread)}`))
              yield* seeAttached(page, '#connection[data-status="connected"]')
              yield* Effect.promise(() => page.locator(record).first().waitFor({ state: 'visible', timeout: 30_000 }))
              yield* Effect.promise(() => page.locator(record).first().scrollIntoViewIfNeeded())
              yield* paths.shoot(page, `review-sent/${each.name}-${viewport.width}.png`)
              yield* seeCount(page, record, 1)
              const text = yield* Effect.promise(() => page.locator(record).innerText())
              assert.include(text, each.ask.question, `${viewport.name}, ${each.name}: the record names the review`)
              assert.include(text, 'Less padding under the links', `${viewport.name}, ${each.name}: with the person's words`)
              const box = yield* Effect.promise(() => page.locator(record).boundingBox())
              assert.isTrue(box !== null && box.x + box.width >= viewport.width / 2, `${viewport.name}, ${each.name}: on the person's side`)
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Three scripted threads and a served page at two widths: a cold dev server on a loaded host.
      240_000,
    )
  })
})
