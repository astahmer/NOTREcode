import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { closeStatus, openSession, openStatus, platform, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Everything that used to stack above the composer, at once, in a real browser (owner, 2026-12-24: "the one line banner
 * strip is not there"): a working turn, its subagents, a paused goal, two automations, three queued messages and what came
 * while the reader was away. They are one line, and one list when it is opened. The button back to the newest message is
 * whole at every point of it, over the open list too, in a full and in a low window.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/thread-line-all/{desktop,phone}-0N-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const long = (title: string) => [title, ...Array.from({ length: 18 }, (_, line) => `${title}, line ${String(line + 1)}.`)].join('\n\n')
const subagents = ['Count apples', 'Count pears']
const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

const line = '[data-part="thread-line"]'
const status = '[data-part="thread-status"][data-open]'
const back = '[data-part="thread-edge"] button[aria-label$="back to the newest message"]'

/** Each band's row in the opened list, by what a person calls it. */
const rows = {
  Working: `${status} [data-ui-item="agent-loop.live-work"], ${status} [data-slot-item="agent-loop.live-work"]`,
  Subagents: `${status} [data-ui-item="delegation.subagents"] [data-part="summary"]`,
  Goal: `${status} [data-goal-row]`,
  Automations: `${status} [data-part="reminders"]`,
  Queue: `${status} [data-part="queue-header"]`,
  'Since you left': `${status} [data-catch-up="bar"]`,
}

/** The points of a button that something else covers, or that lie outside the window: a grid over its whole face. */
const covered = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(wanted => {
      const button = [...document.querySelectorAll<HTMLElement>(wanted)].find(element => element.checkVisibility())
      if (button === undefined) return ['the button is not drawn']
      const box = button.getBoundingClientRect()
      const inset = 3
      const at = (from: number, size: number, part: number) => from + inset + ((size - 2 * inset) * part) / 4
      return [0, 1, 2, 3, 4].flatMap(row =>
        [0, 1, 2, 3, 4].flatMap(column => {
          const [x, y] = [at(box.left, box.width, column), at(box.top, box.height, row)]
          const hit = document.elementFromPoint(x, y)
          if (hit !== null && button.contains(hit)) return []
          return [`${Math.round(x)},${Math.round(y)}: ${hit?.closest('[data-part]')?.getAttribute('data-part') ?? hit?.tagName ?? 'outside the window'}`]
        }),
      )
    }, selector),
  )

/** Waits until every point of the button answers, then names those that do not. */
const seeWhole = (page: Page, when: string) =>
  Effect.gen(function* () {
    yield* seeVisible(page, back, 10_000)
    // A box that opens moves over a few frames: its last one counts.
    yield* Effect.promise(() => page.evaluate(() => Promise.allSettled(document.getAnimations().map(animation => animation.finished))))
    assert.deepStrictEqual(yield* covered(page, back), [], `the button is whole ${when}`)
  })

describe('web: all six bands of a thread are one line', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(viewports)(
      '$name: one line, one list, and the way back to the newest message never covered',
      viewport =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-thread-line-all-' })
          const gate = path.join(gates, 'open')
          const held = {
            name: 'shell_run',
            params: { command: `while [ ! -e ${gate} ] && [ -d ${path.dirname(gate)} ]; do sleep 0.05; done; echo released` },
          }
          const script = JSON.stringify([
            // The thread's own turns, in order: a `match` reads a conversation's first message.
            ...['The plan', 'The first note', 'The second note'].map(title => ({ match: 'Plan the count', text: [long(title)] })),
            {
              match: 'Plan the count',
              toolCalls: [{ name: 'agent_delegate', params: { tasks: subagents.map(name => ({ task: name, agent: 'worker', title: name })) } }],
            },
            { match: 'Plan the count', toolCalls: [held] },
            ...subagents.flatMap(name => [
              { match: name, toolCalls: [held] },
              { match: name, text: ['Counted.'] },
            ]),
            ...Array.from({ length: 12 }, () => ({ text: ['Done.'] })),
          ])
          const { open, pageErrors, paths } = yield* openSession(script, {
            devArgs: ['--project', path.resolve(import.meta.dirname, '..')],
            artifacts: `${import.meta.dirname}/../artifacts`,
          })
          // Whatever fails, the held commands end before the server goes.
          yield* Effect.addFinalizer(() => fs.writeFileString(gate, '').pipe(Effect.ignore))
          yield* fs.makeDirectory(path.join(paths.artifacts, 'thread-line-all'), { recursive: true })
          const page = yield* open(viewport)
          const shoot = (name: string) => paths.shoot(page, `thread-line-all/${viewport.name}-${name}.png`)
          const meta = (name: string) => Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content'))
          const server = yield* meta('notrecode-server')
          const token = yield* meta('notrecode-token')
          if (server === null || token === null) return assert.fail('the page names its server and token')
          const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
          const created = (operation: string, input: Schema.Json) => Effect.flatMap(call(operation, input), Schema.decodeUnknownEffect(Created))

          yield* call('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['shell.run', 'agent.delegate'], model: 'scripted/default' },
              { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
            ],
          })
          yield* call('config.set', { key: 'approvals.mode', value: 'full-access' })
          const { id: threadId } = yield* created('threads.create', { title: 'Count the fruit' })
          const turn = (text: string, wait: boolean) =>
            call('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text }] }).pipe(Effect.andThen(call('agent.run', { threadId, wait })))
          yield* turn('Plan the count', true)
          yield* call('threads.see', { thread: threadId, seq: 2 })
          yield* turn('Write the first note', true)
          yield* turn('Write the second note', true)
          // Paused, so it starts no round of its own.
          const goal = yield* created('goals.create', { threadId, objective: 'Every fruit is counted', maxRounds: 5, start: false })
          yield* call('goals.pause', { id: goal.id })
          yield* call('wake.me', { threadId, on: 'timer', every: '30m', message: 'Check the count' })
          yield* call('wake.me', { threadId, on: 'timer', every: '2h', message: 'Weigh the fruit' })
          yield* turn('Lead the count', false)
          for (const text of ['Then count the plums', 'Write the total', 'Post it']) yield* call('agent.queue.add', { threadId, text })

          // The thread opens where the reader left it, back in the messages.
          yield* Effect.promise(() => page.goto(new URL(`/?panel=p1&view=thread&thread=${threadId}`, page.url()).href))
          yield* seeVisible(page, '[data-part="since"]', 30_000)
          yield* seeWhole(page, 'over the messages')
          yield* shoot('01-back-in-the-messages')

          yield* openStatus(page, '', rows.Subagents)
          for (const [name, row] of Object.entries(rows))
            yield* Effect.promise(() => page.locator(row).filter({ visible: true }).first().waitFor({ timeout: 20_000 })).pipe(
              Effect.withSpan(`the row ${name} is in the list`),
            )
          yield* seeWhole(page, 'over the open list')
          yield* shoot('02-list-over-the-messages')
          yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: 520 }))
          yield* seeWhole(page, 'over the open list in a low window')
          yield* shoot('03-list-in-a-low-window')
          yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))

          // Down at the newest message: one line says it all.
          yield* Effect.promise(() => page.locator(back).filter({ visible: true }).click())
          yield* seeGone(page, '[data-part="thread-edge"][data-away]')
          yield* seeVisible(page, status)
          yield* shoot('04-list')
          if (viewport.touch === true) yield* closeStatus(page)
          else yield* Effect.promise(() => page.locator(line).filter({ visible: true }).first().click())
          yield* seeGone(page, status)
          const said = viewport.touch === true ? ['Working', '3 queued'] : ['Working', '2 subagents running', '1 goal paused', '2 triggers', '3 queued']
          for (const words of said)
            yield* Effect.promise(() => page.locator(line).getByText(words, { exact: false }).filter({ visible: true }).first().waitFor({ timeout: 20_000 }))
          const box = yield* Effect.promise(() => page.locator(line).boundingBox())
          assert.isNotNull(box, 'the line is drawn')
          assert.isAtMost(box.height, 48, `one line (${String(box.height)} px)`)
          for (const row of Object.values(rows).slice(1))
            assert.strictEqual(yield* Effect.promise(() => page.locator(row).filter({ visible: true }).count()), 0, `${row} is folded into the line`)
          yield* shoot('05-one-line')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, four scripted turns and two subagents.
      180_000,
    )
  })
})
