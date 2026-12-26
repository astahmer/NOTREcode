import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, liveTimeout, openLiveSession, platform, press, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * DSH's process groups and subagent notices in the real app (owner round 11, r11-img3 and r11-img4), at 1280 and 390 px.
 * A scripted turn runs three real shell commands side by side: once the turn ended and its fold is opened, the three
 * calls read as one "Ran 3 commands" row; open, one line per command; a line opens that call's whole row in its place,
 * its body open. Then the thread delegates one task (`agent.delegate`) to a scripted child: its report
 * reaches the thread as one "1 subagent reported back <time>" line, and wakes the thread. The lines' 44 px targets and the guide
 * beside them are checked in a browser (`apps/web/test/thread-boxes.system.test.ts`).
 *
 * Screenshots under `apps/web/artifacts/timeline-groups/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'phone', width: 390, height: 844, touch: true },
  { name: 'desktop', width: 1280, height: 900 },
]

const commands = ['echo parser', 'echo lexer', 'echo printer']
const closing = 'The parser is done.\n\n## SHOWCASE\n1. Parser handles nested groups\n2. Tests: 12 passed'

/** Each viewport's own conversation, routed by what it says: the coordinator's turn, its child, and its wake-up. */
const script = JSON.stringify(
  viewports.flatMap(viewport => [
    {
      match: `Run the checks on ${viewport.name}`,
      // Words beside the calls: a turn that holds one group and nothing else draws its lines with no "Ran 3 commands" row
      // (owner 2026-12-16, `timeline.effect.test.ts`).
      text: ['Running the three checks.'],
      toolCalls: commands.map((command, index) => ({ id: `${viewport.name}-${index}`, name: 'shell_run', params: { command } })),
    },
    { match: `Run the checks on ${viewport.name}`, text: ['All three ran.'] },
    { match: `Task: summarize the parser on ${viewport.name}`, text: [closing] },
    { match: `Run the checks on ${viewport.name}`, text: ['Noted the report.'] },
  ]),
)

const Delegated = Schema.Struct({ children: Schema.Array(Schema.Struct({ threadId: Schema.String, runId: Schema.String })) })

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

describe('web: groups of tool calls and subagent notices in the timeline', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'three shell calls read "Ran 3 commands", a line reveals its call, and a subagent report reads "1 subagent reported back"',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const project = path.resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web')
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(path.join(path.resolve(import.meta.dirname, '..', 'artifacts'), 'timeline-groups'), { recursive: true })
          const { open, paths, pageErrors, invoke } = yield* openLiveSession(script, {
            devArgs: ['--project', project],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          // The dev agent may run commands, unasked: the turn is about how its calls read, not about approving them.
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['shell.run'] }] })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (when: string) => paths.shoot(page, `timeline-groups/${viewport.name}-${when}.png`)

            yield* fill(page, '#message-draft', `Run the checks on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'All three ran.')
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            yield* clickOn(page, '[data-part="fold"][aria-expanded="false"]')

            // Three settled commands side by side: one quiet row, closed.
            const head = '[data-part="calls-head"]'
            yield* seeText(page, head, 'Ran 3 commands')
            assert.strictEqual(yield* Effect.promise(() => page.locator(head).getAttribute('aria-expanded')), 'false')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="tool"]').count()), 0, 'no row of its own while the group is closed')
            yield* shoot('01-group')

            // Open, one line per command, in the order they ran.
            yield* clickOn(page, head)
            const lines = page.locator('[data-part="call-line"]')
            yield* Effect.promise(() => lines.nth(2).waitFor())
            assert.deepStrictEqual(yield* Effect.promise(() => page.locator('[data-part="call-text"]').allInnerTexts()), commands)
            yield* shoot('02-lines')

            // A line opens that call's whole row where it was: its body shows what the command printed.
            yield* clickOn(page, `[data-call-line="${viewport.name}-1"]`)
            const row = `[data-call="${viewport.name}-1"]`
            yield* seeVisible(page, `${row} [data-part="tool-body"]`, 30_000)
            yield* seeText(page, row, 'lexer')
            assert.strictEqual(yield* Effect.promise(() => lines.count()), 2, 'the revealed call is its row now, the others stay lines')
            yield* shoot('03-revealed')

            // One task delegated from this thread: the scripted child answers, and its report wakes the thread.
            const threadId = yield* Effect.promise(() => page.locator('[data-thread-panel]').first().getAttribute('data-thread-panel'))
            assert.isString(threadId)
            const delegated = Schema.decodeUnknownSync(Delegated)(
              yield* invoke('agent.delegate', {
                threadId: threadId ?? '',
                tasks: [{ task: `Task: summarize the parser on ${viewport.name}`, title: 'Summarize the parser' }],
              }),
            )
            const child = delegated.children[0]
            assert.isDefined(child)
            // The notice is one line (884554443518): the child's own row, outcome and closing message live in the
            // turn's subagent list, so the report reads only that it came back, and when.
            const notice = '[data-part="subagent-reported"]'
            yield* seeVisible(page, notice, 90_000)
            yield* seeText(page, notice, '1 subagent reported back')
            yield* seeText(page, '#messages', 'Noted the report.')
            const transcript = yield* Effect.promise(() => page.locator('#messages').innerText())
            assert.notInclude(transcript, 'Subagent result (1 reported)', 'the notice stands for the report, whose text is left out')
            assert.notInclude(transcript, 'Parser handles nested groups', 'the child’s closing message is not quoted in the coordinator’s thread')
            yield* shoot('04-subagent')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the server, then per viewport one turn of three shell calls and one delegated child.
      liveTimeout,
    )
  })
})
