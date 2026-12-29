import { assert, describe, it } from '@effect/vitest'
import { openSession, openStatus, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'

/**
 * Status says what waits for the person's answer (owner, 2026-12-29: "shouldnt the stuff to answer be there too?"): the
 * thread's own questions, and apart how many wait in other threads, each part a press that opens the Questions panel.
 * What only a browser shows: the row is one line inside the box at 1280 and 390 px, beside the other rows of Status.
 *
 * Screenshots under `plugins/agent-loop/artifacts/question-waiting/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const ask = (question: string) => ({ question, options: [{ label: 'Yes', recommended: true }, { label: 'No' }] })

const script = JSON.stringify([
  {
    match: 'Plan the tabs',
    toolCalls: [{ name: 'questions_ask', params: { questions: [ask('Should a closed tab come back?'), ask('Should Cmd+W close a tab?')], wait: false } }],
  },
  { match: 'Plan the tabs', text: ['Asked. I go on with the menu.'] },
  { match: 'Check the release notes', toolCalls: [{ name: 'questions_ask', params: { questions: [ask('Is the release on Monday?')], wait: false } }] },
  { match: 'Check the release notes', text: ['Asked.'] },
])

const Created = Schema.Struct({ id: Schema.String })
const Listed = Schema.Array(Schema.Struct({ id: Schema.String }))

describe('web: what waits for your answer, in Status', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'counts this thread’s questions and, apart, the ones of other threads, on one line at both widths',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, invoke, paths } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'question-waiting'), { recursive: true })
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['questions.ask'] }] })
          const thread = (title: string) => Effect.map(invoke('threads.create', { title }), made => Schema.decodeUnknownSync(Created)(made).id)
          const turn = (id: string, text: string) =>
            Effect.andThen(
              invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text }] }),
              invoke('agent.run', { threadId: id, agent: 'default', wait: true }),
            )

          const here = yield* thread('Tabs')
          const other = yield* thread('Release')
          // A paused goal, so Status holds a row before anything waits too.
          const goal = yield* Effect.flatMap(
            invoke('goals.create', { threadId: here, objective: 'Ship the tab shortcuts', maxRounds: 5, start: false }),
            Schema.decodeUnknownEffect(Created),
          )
          yield* invoke('goals.pause', { id: goal.id })
          yield* turn(here, 'Plan the tabs')
          yield* turn(other, 'Check the release notes')
          yield* Effect.map(invoke('questions.list', {}), listed => Schema.decodeUnknownSync(Listed)(listed)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: found => found.length === 3 }),
            Effect.timeout('30 seconds'),
          )

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(here)}`))
            yield* seeAttached(page, '#connection[data-status="connected"]')
            // Folded, the thread's one line says what waits in the other thread beside this thread's own questions; a phone's
            // narrow line keeps this thread's own count first and has no room for the other threads'.
            const band = '[data-part="thread-line"] [data-band="agent-loop.waiting"]'
            if (viewport.touch === true) yield* seeAttached(page, band)
            else yield* seeText(page, band, '1 to answer in 1 other thread')
            yield* paths.shoot(page, `question-waiting/${viewport.name}-line.png`)
            yield* openStatus(page)
            yield* seeText(page, '[data-part="thread-status"][data-open] [data-goal-row]', 'Ship the tab shortcuts')
            yield* seeText(page, '[data-question-waiting="questions"]', '2 questions')
            yield* seeText(page, '[data-question-waiting="elsewhere"]', '1 in another thread')
            const row = yield* Effect.promise(() =>
              page.locator('[data-question-waiting="text"]').evaluate(text => {
                const box = text.getBoundingClientRect()
                const edge = text.closest('[data-part="thread-status"]')?.getBoundingClientRect()
                // A phone pads the line so each part takes a finger: count the lines its parts stand on, not its height.
                const middles = [...text.children].map(part => {
                  const rect = part.getBoundingClientRect()
                  return rect.top + rect.height / 2
                })
                const spread = Math.max(...middles) - Math.min(...middles)
                return { lines: spread < Number.parseFloat(getComputedStyle(text).fontSize) ? 1 : 2, inside: edge !== undefined && box.right <= edge.right + 1 }
              }),
            )
            assert.deepStrictEqual(row, { lines: 1, inside: true }, `${viewport.name}: one line inside Status`)
            yield* paths.shoot(page, `question-waiting/${viewport.name}-status.png`)
            yield* Effect.promise(() => page.locator('[data-question-waiting="elsewhere"]').click())
            // A phone opens the panel as the whole page, named in its address; a desktop beside the thread.
            if (viewport.touch === true) yield* Effect.promise(() => page.waitForURL(/view=questions\.questions/u))
            else yield* seeAttached(page, '[data-wb-kind="questions.questions"]')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, two scripted turns that ask, and the page at two widths.
      120_000,
    )
  })
})
