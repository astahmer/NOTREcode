import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Schedule } from 'effect'
import { liveTimeout, openSession, openThreads, platform, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A subagent that only waits for its CLI's background job says which job, in the real app at 1280 and 390 px. In its own
 * file because `row-subagents.system.test.ts` is quarantined as a whole, and a quarantined file gates nothing.
 *
 * Screenshots under `plugins/delegation/artifacts/row-subagents/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const Created = Schema.Struct({ id: Schema.String })
const Card = Schema.Struct({
  waiting: Schema.Number,
  finished: Schema.Number,
  rows: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, openThreadId: Schema.NullOr(Schema.String) })),
})

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: a waiting subagent names its background job', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    // Owner 2026-12-24: "Its background work still runs" beside "36h 57m" said neither which job nor since when.
    it.effect(
      "a subagent waiting on its CLI's background job names that job, in the list, in its hover card and under the turn",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-row-subagents-job-' })
          const [shims, login, gate] = [path.join(scratch, 'bin'), path.join(scratch, 'login', '.claude'), path.join(scratch, 'job.done')]
          for (const directory of [shims, login]) yield* fs.makeDirectory(directory, { recursive: true })
          const job = 'Fleet tests of the thread list'
          const fake = path.resolve(import.meta.dirname, '..', '..', 'agent-runtimes', 'test', 'fixtures', 'fake-claude-warm.mjs')
          yield* fs.writeFileString(
            path.join(shims, 'claude'),
            `#!/bin/sh\n[ "$1" = "--version" ] && { echo '2.1.332 (Claude Code)'; exit 0; }\n[ "$1" = "auth" ] && { echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; }\nFAKE_WARM_TASK_NAME='${job}' FAKE_WARM_TASK_GATE='${gate}' exec '${process.execPath}' '${fake}' "$@"\n`,
          )
          yield* fs.chmod(path.join(shims, 'claude'), 0o755)
          const titles = ['Fix the red checks', 'Read the landing plan', 'Count the waits']
          const answers = ['Two of the three are fixed.', 'It lands in three steps, the web part last.', '14 waits, 3 of them with no wake behind them.']
          const script = JSON.stringify([
            ...titles.map(() => ({ match: '^"Question: Did this subagent finish', text: ['{"verdict":"pass"}'] })),
            {
              match: 'Lead the fixes',
              toolCalls: [{ name: 'agent_delegate', params: { tasks: titles.map(title => ({ task: `Quick: ${title}`, agent: 'worker', title })) } }],
            },
            ...Array.from({ length: 6 }, () => ({ match: 'Lead the fixes', text: ['All delegated.'] })),
            ...titles.map((title, index) => ({ match: `Quick: ${title}`, text: [answers[index] ?? ''] })),
          ])
          yield* fs.makeDirectory(path.resolve(import.meta.dirname, '..', 'artifacts', 'row-subagents'), { recursive: true })
          const { open, paths, pageErrors, invoke } = yield* openSession(script, {
            devArgs: ['--project', path.resolve(import.meta.dirname, '..')],
            env: {
              HOME: path.dirname(login),
              CLAUDE_CONFIG_DIR: login,
              PATH: `${shims}:${process.env.PATH ?? ''}`,
              NOTRECODE_WEB_ENABLE: 'agent-runtimes',
              NOTRECODE_WEB_OWNER: '1',
            },
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['agent.delegate'], model: 'scripted/default' },
              { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
            ],
          })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          const { id: lead } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Orchestrator' }))
          yield* invoke('messages.send', { thread: lead, parts: [{ _tag: 'Text', text: 'Lead the fixes' }] })
          yield* invoke('agent.run', { threadId: lead, agent: 'default', wait: true })
          const read = Effect.map(invoke('delegation.threadSubagents', { threadId: lead }), Schema.decodeUnknownSync(Card))
          // The fake job and the session keeper that holds its CLI run until the gate opens. Opened here rather than at the
          // end, so a red check leaves neither behind: the job reports, then the server closes and the idle CLI ends with it.
          yield* Effect.addFinalizer(() =>
            fs
              .writeFileString(gate, '')
              .pipe(
                Effect.andThen(read.pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: card => card.waiting === 0 }))),
                Effect.timeout('10 seconds'),
                Effect.exit,
              ),
          )
          const settled = yield* read.pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.finished === titles.length }),
            Effect.timeout('30 seconds'),
          )
          const parked = settled.rows.find(row => row.name === titles[0])?.openThreadId ?? ''
          yield* invoke('messages.send', { thread: parked, parts: [{ _tag: 'Text', text: 'BACKGROUND run the checks again' }] })
          yield* invoke('agent.run', { threadId: parked, agent: 'claude-code' })
          yield* read.pipe(Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.waiting === 1 }), Effect.timeout('30 seconds'))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openThreads(page, viewport)
            yield* Effect.promise(() => page.locator(`[data-row-children="${lead}"]`).click())
            yield* Effect.promise(() => page.locator(`[data-row-children-waiting="${lead}"]`).click())
            yield* seeText(page, '#threads', job)
            // A job names no time it goes on: the line only counts it.
            assert.notInclude(yield* Effect.promise(() => page.locator('#threads').innerText()), 'by itself')
            yield* paths.shoot(page, `row-subagents/${viewport.name}-06-names-its-job.png`)
            if (viewport.touch !== true) {
              const line = (yield* read).rows.find(row => row.openThreadId === parked)?.id
              yield* Effect.promise(() => page.locator(`#threads [data-thread="${parked}"], #threads [data-row-subagent="${line}"]`).first().hover())
              yield* seeText(page, '[data-row-card]', job)
              yield* paths.shoot(page, `row-subagents/${viewport.name}-07-hover-card.png`)
            }
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(lead)}`))
            const folded = page.locator('[data-turn-subagents-run] [data-part="summary"][aria-expanded="false"]').first()
            yield* Effect.promise(() => folded.click())
            yield* seeText(page, '[data-turn-subagents-run]', job)
            // A job proves no wake: the heading says only that it waits.
            assert.notInclude(yield* Effect.promise(() => page.locator('[data-turn-subagents-run]').first().innerText()), 'by itself')
            // The lead's thread is in the side panel here, narrow on a wide page: name, model and words each keep their own place.
            const waiting = page.locator('[data-turn-subagents-run] [data-turn-subagent]').filter({ hasText: job }).first()
            // The picture shows the group's heading whole, with no row under the pointer.
            yield* Effect.promise(() =>
              page
                .locator('[data-turn-subagents-run]')
                .first()
                .evaluate(list => list.scrollIntoView({ block: 'center' })),
            )
            yield* Effect.promise(() => page.mouse.move(0, 0))
            const boxes = yield* Effect.promise(() =>
              waiting.evaluate(line => {
                const boxOf = (name: string) => line.querySelector(`[data-part="${name}"]`)?.getBoundingClientRect() ?? new DOMRect()
                const [name, model, outcome] = [boxOf('name'), boxOf('model'), boxOf('outcome')]
                return {
                  name: name.width,
                  indent: Math.round(outcome.left - name.left),
                  clock: boxOf('duration').top < name.bottom && boxOf('duration').left > name.right,
                  cut: [...line.querySelectorAll('[data-part="outcome"]')].some(
                    words => words.scrollWidth > words.clientWidth || words.scrollHeight > words.clientHeight + 1,
                  ),
                  overlaps: outcome.top < model.bottom && model.top < outcome.bottom && outcome.left < model.right && model.left < outcome.right,
                }
              }),
            )
            assert.isAbove(boxes.name, 40)
            assert.isFalse(boxes.overlaps)
            assert.strictEqual(boxes.indent, 0, 'what it waits for starts under the name')
            assert.isTrue(boxes.clock, 'the time ends the first line')
            assert.isFalse(boxes.cut, "the job's name reads whole")
            yield* paths.shoot(page, `row-subagents/${viewport.name}-08-under-the-turn.png`)
            yield* Effect.promise(() => page.close())
          }
          // In a wide main panel the row is one line: name, words, model and time side by side.
          const wide = yield* open({ name: 'wide', width: 1720, height: 900 })
          yield* Effect.promise(() => wide.goto(`${wide.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(lead)}`))
          yield* Effect.promise(() => wide.locator('[data-turn-subagents-run] [data-part="summary"][aria-expanded="false"]').first().click())
          const line = wide.locator('[data-turn-subagents-run] [data-turn-subagent]').filter({ hasText: job }).first()
          yield* Effect.promise(() => line.scrollIntoViewIfNeeded())
          yield* paths.shoot(wide, 'row-subagents/wide-08-under-the-turn.png')
          assert.isTrue(yield* Effect.promise(() => line.locator('[data-part="model"]').isVisible()), 'a wide row keeps its model')
          // The context column's card: the row waits, names the job and says since when (it read "Running", or no time, before).
          yield* Effect.promise(() => wide.locator('[data-context-card="delegation.subagents"] [data-part="context-card-head"][aria-expanded="false"]').click())
          const carded = wide.locator('[data-part="subagents-card"] [data-part="subagent-row"][data-state="waiting"]').filter({ hasText: job })
          yield* Effect.promise(() => carded.waitFor())
          assert.match(yield* Effect.promise(() => carded.locator('[data-part="subagent-time"]').innerText()), /^\d+[smh]/)
          yield* Effect.promise(() => carded.scrollIntoViewIfNeeded())
          yield* paths.shoot(wide, 'row-subagents/wide-09-subagents-card.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
