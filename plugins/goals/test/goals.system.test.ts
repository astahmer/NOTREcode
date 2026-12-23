import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openSession, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  // A phone has a finger, not a mouse: the row's unfold answers a finger's focus (`hover: none`), never a mouse press.
  { name: 'phone', width: 390, height: 844, touch: true },
]

/**
 * Per conversation (matched on its first message): the agent creates a goal and ends its turn; rounds 1–4 say the same
 * thing, so the goal pauses as stalled. The goals plugin's Ongoing Goal row above the composer (DSH's stack) edits the
 * objective in place (`goals.update`), shows a cut objective whole (hover on a wide screen, a tap on a phone), asks before it stops the goal (a Cancel keeps it), and once the person resumes it, round 5
 * completes it with evidence.
 */
const script = JSON.stringify(
  viewports.flatMap(viewport => {
    const match = `\\(${viewport.name}\\)`
    return [
      { match, toolCalls: [{ name: 'goals_create', params: { objective: 'Ship the release notes.', maxRounds: 5 } }] },
      { match, text: ['Goal set; I will keep going in rounds.'] },
      ...Array.from({ length: 4 }, () => ({ match, text: ['Still drafting the release notes.'] })),
      { match, toolCalls: [{ name: 'goals_complete', params: { evidence: 'release notes drafted, reviewed and every link checked' } }] },
      { match, text: ['Goal complete.'] },
    ]
  }),
)

const row = '[data-goal-row]'
const objective = '[data-goal-part="objective"]'
const long =
  'Ship the release notes and the changelog for 0.4: every plugin that changed since 0.3, the migration notes for the renamed settings, and a checked link for each landed change'

describe('web: the goal row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the stack’s goal row shows the goal’s rounds and phase, edits its objective, reads a cut objective whole, asks before stopping it, and resumes it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, open, pageErrors } = yield* openSession(script, {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.makeDirectory(paths.artifacts, { recursive: true })))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-${name}.png`)

            yield* fill(page, '#message-draft', `Keep working on the release notes (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeAttached(page, `${row}[data-phase="paused"]`)
            yield* seeText(page, row, '4/5')
            yield* shoot('01-paused')
            // The actions live in the body the row opens, on a phone as on a wide screen.
            yield* Effect.promise(() => page.locator('[data-goal-action="fold"]').click())
            yield* seeAttached(page, '[data-goal-part="body"]')
            yield* seeAttached(page, '[data-goal-action="resume"]')

            // The pencil edits the objective in place; Enter saves it through goals.update.
            yield* Effect.promise(() => page.locator('[data-goal-action="edit"]').click())
            yield* fill(page, '[data-goal-part="field"]', long)
            yield* press(page, '[data-goal-part="field"]', 'Enter')
            yield* seeText(page, objective, long)
            // Cut to one line, the objective still reads whole: a pointer's tip on a wide screen, a tap on a phone.
            if (viewport.name === 'desktop') {
              yield* Effect.promise(() => page.locator(objective).hover())
              yield* seeText(page, '[data-shell-tip]', long)
              yield* shoot('02-hover')
              yield* Effect.promise(() => page.mouse.move(0, 0))
            } else {
              // A phone keeps every action the row offers, each a 44 px target.
              for (const action of ['edit', 'stop', 'resume']) {
                const target = yield* Effect.promise(() => page.locator(`[data-goal-action="${action}"]`).boundingBox())
                assert.isAtLeast(target?.width ?? 0, 44, `${action} is a 44 px target on a phone`)
                assert.isAtLeast(target?.height ?? 0, 44, `${action} is a 44 px target on a phone`)
              }
              const folded = yield* Effect.promise(() => page.locator(objective).evaluate(element => element.getBoundingClientRect().height))
              // A phone cuts the objective to one line; a tap focuses it, which unfolds it in place and reads it whole.
              const cut = yield* Effect.promise(() => page.locator(objective).evaluate(element => element.scrollWidth > element.clientWidth + 1))
              assert.isTrue(cut, 'a phone cuts the objective to one line')
              yield* Effect.promise(() => page.locator(objective).click())
              const unfolded = yield* Effect.promise(() =>
                page
                  .locator(objective)
                  .evaluate(element => ({ height: element.getBoundingClientRect().height, cut: element.scrollWidth > element.clientWidth + 1 })),
              )
              assert.isAbove(unfolded.height, folded, 'a tap unfolds the objective in place')
              assert.isFalse(unfolded.cut, 'the tap reads the objective whole')
              yield* shoot('02-tapped')
              yield* Effect.promise(() => page.locator('#message-draft').focus())
            }
            // The trash asks first; Cancel keeps the goal as it was.
            yield* Effect.promise(() => page.locator('[data-goal-action="stop"]').click())
            yield* seeText(page, '#page-dialog', 'Stop this goal?')
            yield* shoot('03-stop')
            yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
            yield* Effect.promise(() => page.locator('#page-dialog').waitFor({ state: 'detached', timeout: 10_000 }))
            yield* seeAttached(page, `${row}[data-phase="paused"]`)

            yield* Effect.promise(() => page.locator('[data-goal-action="resume"]').click())
            yield* seeAttached(page, `${row}[data-phase="complete"]`)
            yield* seeText(page, row, '5/5')
            yield* seeText(page, '#messages', 'Goal complete.')
            // A complete goal offers no way to change it: the fold stays, the four actions do not.
            const offered = yield* Effect.promise(() =>
              page.locator('[data-goal-action="edit"], [data-goal-action="stop"], [data-goal-action="pause"], [data-goal-action="resume"]').count(),
            )
            assert.strictEqual(offered, 0, 'a complete goal has no action')
            yield* seeAttached(page, '[data-goal-action="fold"]')
            yield* shoot('04-complete')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports of goal rounds and clicks.
      90_000,
    )
  })
})
