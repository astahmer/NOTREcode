import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Layer, Schema } from 'effect'
import { desktop, DevSession, fill, phone, platform, press, seeAttached, seeText, seeVisible, SessionLayer } from '@notrecode/web-testing'

/**
 * The sizes and places of a thread's rows whose content is checked in the test process (`rate-limit-wait`,
 * `timeline-groups`, `subagent-tool-rows`): only a real browser lays them out. On a phone Retry now, a group's lines and
 * a subagent's notice are 44 px targets; the line beside a group runs past the calls it holds; a subagent call's name
 * gives way to the meta beside it.
 */

const field = '#message-draft'
const commands = ['echo parser', 'echo lexer', 'echo printer']

const script = JSON.stringify([
  { match: 'Summarize', fail: 'rate-limited' },
  {
    match: 'Run the checks',
    text: ['Running the three checks.'],
    toolCalls: commands.map((command, index) => ({ id: `call-${index}`, name: 'shell_run', params: { command } })),
  },
  { match: 'Run the checks', text: ['All three ran.'] },
  { match: 'Task: summarize the parser', text: ['The parser is done.'] },
  { match: 'Run the checks', text: ['Noted the report.'] },
])

/** The top and bottom edge of an element on the glass. */
const edges = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(node => {
        const box = node.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom }
      }),
  )

/**
 * A phone keeps a 44 px touch target: the control's box, or its hit area past it (a 24 px process line reaches 44 px
 * through `::after`, owner round 52, DSH's TurnProcessNodeView).
 */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(selector).first().waitFor({ state: 'visible', timeout: 90_000 }))
    const hit = yield* Effect.promise(() =>
      page
        .locator(selector)
        .first()
        .evaluate(element => {
          const after = getComputedStyle(element, '::after')
          const reach = after.content === 'none' || after.content === 'normal' ? 0 : -(Number.parseFloat(after.top) + Number.parseFloat(after.bottom))
          return element.getBoundingClientRect().height + reach
        }),
    )
    assert.isAtLeast(hit, 44, `${selector} keeps a 44 px target on a phone (hit area ${hit})`)
  })

const openThread = (page: Page) =>
  Effect.promise(() => page.locator('[data-thread-panel]').first().getAttribute('data-thread-panel')).pipe(Effect.map(id => id ?? ''))

const decodeThread = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

/** A thread as Claude Code leaves it after it launched the subagent whose own thread is `child`. */
const subagentLaunch = (child: string) => {
  const at = 1_700_000_000_000
  const human = { id: 'local', kind: 'human', installation: null }
  const agent = { id: 'agent:default', kind: 'agent', installation: null }
  const thread = 'coordinator'
  const message = (seq: number, author: typeof human, parts: ReadonlyArray<Schema.Json>) => {
    const id = `${thread}-${String(seq)}`
    return { id, thread, seq, parts, author, onBehalfOf: null, correlationId: id, at: at + seq * 1_000 }
  }
  const activity = { _tag: 'Started', background: true, name: null, task: null, model: null, agentId: 'a37375830eac894ae' }

  return {
    format: 'notrecode.threads.export',
    version: 1,
    exportedAt: at,
    thread: {
      id: thread,
      title: 'Coordinate',
      project: null,
      createdBy: human,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      forkedFrom: null,
      importedFrom: null,
    },
    messages: [
      message(1, human, [{ _tag: 'Text', text: 'Land the refusal slices.' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'ended', step: 1, model: { provider: 'claude-code', model: 'claude-opus-5-5' } } },
        // Longer than a phone's row, so the name has to give way.
        { _tag: 'ToolCall', callId: 'land', tool: 'Agent', input: { description: 'Refusal slice X1 post-merge backstop', run_in_background: true } },
        { _tag: 'Extension', kind: 'agent.subagent', data: { parent: 'land', activity } },
        { _tag: 'Extension', kind: 'agent.subagent-thread', data: { parent: 'land', threadId: child } },
      ]),
    ],
  }
}

/** One dev process and Chromium for the file. Claude Code's tool views come with the runtimes plugin, which a scratch page leaves off. */
const session = SessionLayer({ script, env: { NOTRECODE_WEB_ENABLE: 'agent-runtimes' } }).pipe(Layer.provide(platform))

describe('web: the boxes of a thread, in a browser', () => {
  // Each test opens pages of its own.
  it.layer(session, { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'on a phone Retry now, the lines of a group and a subagent notice are 44 px targets, and the guide runs past the calls it marks',
      () =>
        Effect.gen(function* () {
          const { invoke, open, pageErrors } = yield* DevSession
          yield* invoke('config.set', { key: 'models.retry', value: { retries: 0 } })
          yield* invoke('config.set', { key: 'agent-loop.modelRetry', value: { maxAttempts: 2, baseDelaySeconds: 90 } })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['shell.run'] },
              { id: 'planner', name: 'Planner' },
            ],
          })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })

          const waiting = yield* open(phone)
          yield* fill(waiting, field, 'Summarize')
          yield* press(waiting, field, 'Enter')
          yield* seeTouchTarget(waiting, '#run-retry-now')
          yield* Effect.promise(() => waiting.close())

          const page = yield* open(phone)
          yield* fill(page, field, 'Run the checks')
          yield* press(page, field, 'Enter')
          yield* seeText(page, '#messages', 'All three ran.')
          yield* seeAttached(page, '#run-state[data-state="completed"]')
          yield* Effect.promise(() => page.locator('[data-part="fold"][aria-expanded="false"]').first().click())
          yield* Effect.promise(() => page.locator('[data-part="calls-head"]').first().click())
          yield* seeTouchTarget(page, '[data-part="calls-head"]')
          yield* seeTouchTarget(page, '[data-part="call-line"]')
          // The turn's line (GitHub's review-thread line) runs down past the calls it holds, so the lines read as one group.
          const line = yield* Effect.promise(() =>
            page.locator('[data-part="fold-guide"]').evaluate(element => ({
              height: element.getBoundingClientRect().height,
              rows: element.parentElement?.querySelector('[data-part="calls-body"]')?.getBoundingClientRect().height ?? 0,
            })),
          )
          assert.isAbove(line.rows, 0, 'the calls are drawn')
          assert.isAtLeast(line.height, line.rows, 'the line runs past the calls it marks')
          // A line opens that call's whole row where it was, on the glass.
          yield* press(page, '[data-call-line="call-1"]', 'Enter')
          yield* seeVisible(page, '[data-call="call-1"] [data-part="tool-body"]')
          const revealed = yield* edges(page, '[data-call="call-1"]')
          assert.isTrue(revealed.top < phone.height && revealed.bottom > 0, `the revealed row is in view (${revealed.top} to ${revealed.bottom})`)

          yield* invoke('agent.delegate', {
            threadId: yield* openThread(page),
            tasks: [{ task: 'Task: summarize the parser', title: 'Summarize the parser' }],
          })
          yield* seeTouchTarget(page, '[data-part="subagent-reported"]')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }),
      // Justified: a real browser, one turn of three shell calls and one delegated child.
      120_000,
    )

    it.effect(
      'the name of a subagent call gives way to the meta beside it, at both widths',
      () =>
        Effect.gen(function* () {
          const { invoke, openAt, pageErrors } = yield* DevSession
          const child = decodeThread(yield* invoke('threads.create', { title: 'Refusal slice X1' })).id
          const thread = decodeThread(yield* invoke('threads.import', { document: subagentLaunch(child), asNew: true })).id
          for (const viewport of [desktop, phone]) {
            const page = yield* openAt(viewport, `/?thread=${thread}`)
            yield* seeVisible(page, '[data-part="fold"]', 30_000)
            yield* Effect.promise(async () => {
              await page.locator('[data-part="fold"][aria-expanded="false"]').first().click()
              await page.locator('[data-part="fold"][aria-expanded="true"]').first().waitFor({ timeout: 10_000 })
              const meta = page.locator('[data-call-subagent="land"]').first()
              await meta.waitFor({ state: 'visible', timeout: 30_000 })
              const line = page.locator('[data-call-line="land"]')
              if ((await line.count()) > 0) await line.click()
            })
            const opener = page.locator('button[data-call-subagent="land"]')
            yield* Effect.promise(() => opener.waitFor({ state: 'visible', timeout: 30_000 }))
            const [title, meta] = yield* Effect.promise(() =>
              Promise.all([page.locator('[data-call="land"] [data-part="tool-title"]').boundingBox(), opener.boundingBox()]),
            )
            if (title === null || meta === null) return assert.fail('the opened launch draws no title or no meta')
            assert.isAtMost(title.x + title.width, meta.x, `a press on the meta reaches it (${viewport.name})`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      // Justified: two pages of a real browser on one imported thread.
      60_000,
    )
  })
})
