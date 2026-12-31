import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { fill, openSession, openThreads, platform, press, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread list row's hover card shows the machine, model, account, turn, usage and project of the row under the
 * pointer, or of the row the keyboard focuses. One message is sent per viewport on the real app; desktop rests the
 * pointer on the row and shots the card, phone taps a row and never shows one.
 *
 * Screenshots under `plugins/threads/artifacts/thread-row-card/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const Subagents = Schema.Struct({
  waiting: Schema.Number,
  finished: Schema.Number,
  rows: Schema.Array(Schema.Struct({ id: Schema.String, openThreadId: Schema.NullOr(Schema.String) })),
})

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: a thread list row shows a hover card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'desktop hovering a row shows its card; a phone tap never does',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const script = JSON.stringify(
            viewports.map(viewport => ({
              match: `Show the card ${viewport.name}`,
              text: [`Answered on ${viewport.name}.`],
            })),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'thread-row-card'), { recursive: true })
          const { open, paths, pageErrors } = yield* openSession(script, { devArgs: ['--project', project], artifacts: path.join(project, 'artifacts') })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Show the card ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '[data-wb-body]', `Answered on ${viewport.name}.`)
            yield* openThreads(page, viewport)
            const row = page.locator('#threads li[data-thread]', { hasText: `Show the card ${viewport.name}` })
            yield* Effect.promise(() => row.waitFor({ state: 'attached', timeout: 30_000 }))
            if (viewport.touch === true) {
              yield* Effect.promise(() => row.click())
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-row-card]').count()), 0, 'a touch tap shows no row card')
              yield* paths.shoot(page, `thread-row-card/${viewport.name}-01-no-card.png`)
            } else {
              yield* Effect.promise(() => row.hover())
              yield* Effect.promise(() => page.locator('[data-row-card]').waitFor({ state: 'visible', timeout: 30_000 }))
              yield* paths.shoot(page, `thread-row-card/${viewport.name}-01-card.png`)
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: the dev server and Chromium boot once, then each viewport waits for its scripted answer and the list.
      240_000,
    )
    it.effect(
      "a row that waits on a watched command says it in words, and only the card's tip has the command",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'thread-row-card'), { recursive: true })
          const script = [
            { match: '^"Question: Did this subagent finish', text: ['{"verdict":"pass"}'] },
            {
              match: 'Lead the clean-up',
              toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Watch the landing', agent: 'worker', title: 'Clean-up dialog' }] } }],
            },
            ...Array.from({ length: 3 }, () => ({ match: 'Lead the clean-up', text: ['Delegated.'] })),
            { match: 'Watch the landing', text: ['I wake when it lands.'] },
          ]
          const { open, paths, pageErrors, invoke } = yield* openSession(JSON.stringify(script), {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['agent.delegate'], model: 'scripted/default' },
              { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
            ],
          })
          const { id: lead } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
            yield* invoke('threads.create', { title: 'Orchestrator', project }),
          )
          yield* invoke('messages.send', { thread: lead, parts: [{ _tag: 'Text', text: 'Lead the clean-up' }] })
          yield* invoke('agent.run', { threadId: lead, agent: 'default', wait: true })
          const read = Effect.map(invoke('delegation.threadSubagents', { threadId: lead }), Schema.decodeUnknownSync(Subagents))
          const settled = yield* read.pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.finished === 1 }),
            Effect.timeout('30 seconds'),
          )
          const child = settled.rows[0]?.openThreadId ?? ''
          // Only a subagent waits on its wake: a person's own thread with one armed stays where it was.
          yield* invoke('wake.me', {
            threadId: child,
            on: 'poll',
            target: "printf 'clean-up-dialog waiting' | grep -c landed",
            every: '1h',
            once: true,
            message: 'The clean-up dialog is on main. Check it on a scratch home, then mail the lead.',
          })
          const waiting = yield* read.pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: card => card.waiting === 1 }),
            Effect.timeout('30 seconds'),
          )
          const line = `#threads [data-thread="${child}"], #threads [data-row-subagent="${waiting.rows[0]?.id}"]`
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openThreads(page, viewport)
            const row = page.locator(line)
            yield* Effect.promise(async () => {
              const count = `[data-row-children="${lead}"]`
              const group = `[data-row-children-waiting="${lead}"]`
              const initial = await page.locator(count).getAttribute('aria-expanded')
              try {
                // A count press toggles the parent. Exercise opening even when it started open.
                if (initial === 'true') await page.locator(`${count}[aria-expanded="true"]`).click()
                await page.locator(`${count}[aria-expanded="false"]`).click()
                await page.locator(`${count}[aria-expanded="true"]`).waitFor({ state: 'visible' })
                await page.locator(group).click()
                await row.waitFor({ state: 'visible', timeout: 30_000 })
              } catch (cause) {
                const controls = await page
                  .locator(`${count}, ${group}, [data-row-children-loading="${lead}"], [data-row-children-failed="${lead}"]`)
                  .evaluateAll(nodes => nodes.map(node => ({ text: node.textContent, expanded: node.getAttribute('aria-expanded') })))
                throw new Error(`Waiting child: ${JSON.stringify({ viewport: viewport.name, lead, child, initial, waiting: waiting.waiting, controls })}`, {
                  cause,
                })
              }
            })
            assert.notInclude(yield* Effect.promise(() => row.innerText()), 'grep')
            if (viewport.touch !== true) {
              yield* Effect.promise(() => row.hover())
              const state = page.locator('[data-row-card] [data-tip*="grep -c landed"]')
              yield* Effect.promise(() => state.waitFor({ state: 'visible', timeout: 30_000 }))
              assert.include(yield* Effect.promise(() => state.innerText()), 'Waiting for: “The clean-up dialog is on main”')
              yield* paths.shoot(page, `thread-row-card/${viewport.name}-02-watched-command.png`)
            }
            // The parent's own list says it on a phone too, where no card opens.
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(lead)}`))
            yield* Effect.promise(() => page.locator('[data-turn-subagents-run] [data-part="summary"][aria-expanded="false"]').first().click())
            const words = page
              .locator('[data-turn-subagents-run] [data-turn-subagent] [data-part="outcome"]')
              .filter({ hasText: 'Waiting for: “The clean-up dialog is on main”' })
              .first()
            yield* Effect.promise(() => words.waitFor({ state: 'visible', timeout: 30_000 }))
            yield* Effect.promise(() => words.evaluate(shown => shown.scrollIntoView({ block: 'center' })))
            assert.isFalse(yield* Effect.promise(() => words.evaluate(shown => shown.scrollWidth > shown.clientWidth)), 'the words read whole')
            assert.notInclude(yield* Effect.promise(() => page.locator('[data-turn-subagents-run]').first().innerText()), 'grep')
            yield* Effect.promise(() => page.mouse.move(0, 0))
            yield* paths.shoot(page, `thread-row-card/${viewport.name}-03-watched-command-under-the-turn.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: the dev server and Chromium boot once and one scripted turn runs.
      120_000,
    )
    it.effect(
      'a card closes once the mouse moves off it, when its row moved away under the pointer or took keyboard focus',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['First answer.'] }]))
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* fill(page, '#message-draft', 'Moves away')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '[data-wb-body]', 'First answer.')
          const row = page.locator('#threads li[data-thread]', { hasText: 'Moves away' })
          const card = page.locator('[data-row-card]')
          const cardOpens = Effect.promise(() => card.waitFor({ state: 'visible', timeout: 30_000 }))
          const mouseMovesOff = Effect.gen(function* () {
            yield* Effect.promise(() => page.mouse.move(900, 400, { steps: 3 }))
            yield* Effect.promise(() => card.waitFor({ state: 'detached', timeout: 3_000 }))
          })

          // The list re-sorts: the row leaves the pointer's place and no other row takes it. Chromium sends no `mouseleave`.
          yield* Effect.promise(() => row.hover())
          yield* cardOpens
          yield* Effect.promise(() =>
            row.evaluate(element => {
              const gap = document.createElement('li')
              gap.style.height = '120px'
              element.before(gap)
              gap.after(element)
            }),
          )
          yield* mouseMovesOff

          // A closing dialog hands focus back to the row after a key press: the pointer was never on it.
          yield* Effect.promise(() => page.keyboard.press('Shift'))
          yield* Effect.promise(() => row.locator('button[id^="select-"]').focus())
          yield* cardOpens
          yield* mouseMovesOff
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: the dev server and Chromium boot once and one scripted turn runs.
      120_000,
    )
  })
})
