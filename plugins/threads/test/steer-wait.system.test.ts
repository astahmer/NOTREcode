import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Console, Effect, FileSystem, Path } from 'effect'
import { fill, notreCli, openSession, platform, press, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A queued steering message says what it waits for, and one press beside it takes it now (owner 2026-12-22: a steer sat
 * "queued for the next step" for an hour beside a command, and the page said nothing about either). Two turns in the real
 * app at 1280 and 390 px: one parked on an approval, whose steer's line reads `Waiting for your approval` at once, and one
 * in a command held open by a gate file, whose steer's line says which command it waits for and for how long once the
 * call has run a while. The press beside each line is the one press, at least 44 px high on a phone, and the speaker's own
 * row stays where it is while the clock moves under it.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/steer-wait/{approval,command}-{desktop,phone}.png`.
 */

const artifacts = `${import.meta.dirname}/../artifacts`

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** What the wait line says, which call it names, and where the bubble holding it sits. */
interface WaitReading {
  readonly words: string
  readonly state: string | null
  readonly top: number
}

const readWait = (page: Page) =>
  Effect.promise(() =>
    page.evaluate((): WaitReading => {
      const wait = document.querySelector<HTMLElement>('[data-part="steer-wait"]')
      const row = wait?.closest<HTMLElement>('[data-turn="user"]') ?? null
      return {
        words: (wait?.textContent ?? '').trim(),
        state: wait?.getAttribute('data-wait') ?? null,
        top: row === null ? Number.NaN : Math.round(row.getBoundingClientRect().top),
      }
    }),
  )

/** The press beside the wait line, and its box: a phone's finger needs 44 px of it. */
const readPress = (page: Page) =>
  Effect.promise(async () => {
    const button = page.locator('[data-part="steer-send-now"]').first()
    const box = await button.boundingBox()
    return { count: await button.count(), height: box?.height ?? 0, label: await button.getAttribute('aria-label') }
  })

/** Waits for the wait line's own words to move on, as they do when its clock ticks (no fixed sleep). */
const seeWaitMove = (page: Page, from: string) =>
  Effect.promise(() =>
    page.waitForFunction(previous => (document.querySelector('[data-part="steer-wait"]')?.textContent ?? '').trim() !== previous, from, { timeout: 20_000 }),
  )

describe('web: a queued steer says what it waits for', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'names the approval a turn is parked on, names the command a turn is in with its clock, and keeps one press of 44 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '../../..', 'apps', 'web')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'steer-wait-' })
          // The command holds until the test writes this file, so a turn can sit in it as long as the reading needs.
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.gate`)
          const script = JSON.stringify(
            viewports.flatMap(viewport => [
              {
                match: `Parked on ${viewport.name}`,
                text: ['Waiting for you.'],
                toolCalls: [{ name: 'demo_write', params: { text: `${viewport.name} note` } }],
              },
              { match: `Parked on ${viewport.name}`, text: ['Wrote it.'] },
              {
                match: `Long on ${viewport.name}`,
                toolCalls: [
                  { id: `${viewport.name}-command`, name: 'shell_run', params: { command: `while [ ! -e ${gate(viewport)} ]; do sleep 0.05; done` } },
                ],
              },
              { match: `Long on ${viewport.name}`, text: ['The command finished.'] },
            ]),
          )
          yield* fs.makeDirectory(path.join(artifacts, 'steer-wait'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openSession(script, { artifacts, devArgs: ['--project', project] })
          // The demo tool's `ask` guard is the approval card; the turn's command is the one this app's shell runs.
          for (const args of [['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['demo.write', 'shell.run'] }])]])
            yield* notreCli(home, args)

          for (const viewport of viewports) {
            // A turn parked on a person: the steer beside it says so at once, with nothing to count.
            const parked = yield* open(viewport)
            yield* fill(parked, '#message-draft', `Parked on ${viewport.name}`)
            yield* press(parked, '#message-draft', 'Enter')
            yield* seeVisible(parked, '#approval', 30_000)
            yield* fill(parked, '#message-draft', 'Take the note while you wait')
            // Alt+Enter steers the running turn instead of queueing a message for after it.
            yield* press(parked, '#message-draft', 'Alt+Enter')
            yield* seeVisible(parked, '[data-part="steer-wait"][data-wait="approval"]', 20_000)
            const waiting = yield* readWait(parked)
            yield* Console.log(`steer-wait parked ${viewport.name}: ${waiting.words}`)
            assert.strictEqual(waiting.words, 'Waiting for your approval', 'a turn parked on a person says which person it waits for')
            const approvalPress = yield* readPress(parked)
            assert.strictEqual(approvalPress.count, 1, 'one press beside the wait line')
            assert.match(approvalPress.label ?? '', /^Send this message now/u, 'the press says what it does')
            if (viewport.touch === true)
              assert.isAtLeast(approvalPress.height, 44, `the press keeps a 44 px target on a phone (${String(approvalPress.height)} px)`)
            yield* paths.shoot(parked, `steer-wait/approval-${viewport.name}.png`)
            // The approval answers: the turn goes on and reads the message it was waiting for.
            yield* Effect.promise(() => parked.getByRole('button', { name: 'Allow once', exact: true }).click())
            yield* seeVisible(parked, '#messages [data-turn="agent"]:has-text("Wrote it.")', 30_000)
            yield* Effect.promise(() => parked.close())

            // A turn in a command: the approval of `shell.run` first, then the command holds until the gate opens.
            const running = yield* open(viewport)
            yield* fill(running, '#message-draft', `Long on ${viewport.name}`)
            yield* press(running, '#message-draft', 'Enter')
            yield* seeVisible(running, '#approval', 30_000)
            // The approval answered, the command runs: its row is the group's own, with no head of its own to read.
            yield* Effect.promise(() => running.getByRole('button', { name: 'Allow once', exact: true }).click())
            yield* seeGone(running, '#approval')
            yield* fill(running, '#message-draft', 'Take it while the command runs')
            yield* press(running, '#message-draft', 'Alt+Enter')
            // The line appears once the call has run a while (10 s), and its clock moves after that.
            yield* seeVisible(running, '[data-part="steer-wait"][data-wait="running"]', 40_000)
            const inCommand = yield* readWait(running)
            yield* Console.log(`steer-wait command ${viewport.name}: ${inCommand.words}`)
            assert.isTrue(inCommand.words.startsWith('Waiting for: while [ ! -e '), `the line names the command the turn is in (${inCommand.words})`)
            assert.match(inCommand.words, /, \d+s$/u, 'and how long it has run')
            const commandPress = yield* readPress(running)
            assert.strictEqual(commandPress.count, 1, 'one press beside the line')
            if (viewport.touch === true)
              assert.isAtLeast(commandPress.height, 44, `the press keeps a 44 px target on a phone (${String(commandPress.height)} px)`)
            yield* paths.shoot(running, `steer-wait/command-${viewport.name}.png`)
            // The row the message is on stays where it is while the clock under it moves: the words change, the layout not.
            yield* seeWaitMove(running, inCommand.words)
            const ticked = yield* readWait(running)
            yield* Console.log(`steer-wait command ${viewport.name}: ${ticked.words}`)
            assert.notStrictEqual(ticked.words, inCommand.words, 'the clock moved on')
            assert.isAtMost(
              Math.abs(ticked.top - inCommand.top),
              1,
              `the bubble holds its place while its clock ticks (${String(inCommand.top)} → ${String(ticked.top)})`,
            )
            // The command ends and the turn reads the message it waited with: one message, no copy.
            yield* fs.writeFileString(gate(viewport), '')
            yield* seeVisible(running, '#messages [data-turn="agent"]:has-text("The command finished.")', 40_000)
            assert.strictEqual(
              yield* Effect.promise(() => running.locator('#messages [data-turn="user"]:has-text("Take it while the command runs")').count()),
              1,
              'the steer is one message, posted once',
            )
            yield* Effect.promise(() => running.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, then four pages — two parked turns and two held commands across two widths.
      240_000,
    )
  })
})
