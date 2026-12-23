import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import {
  desktop,
  fill,
  notreCli,
  openSession,
  pairedTools,
  paletteRow,
  phone,
  platform,
  press,
  seeAttached,
  seeText,
  shootInto,
  webmcpBrowser,
} from '@notrecode/web-testing'

/**
 * The sizes and places of cards and panels whose content is checked in the test process (`checks-card`, `question-card`,
 * `workflow-card`, `deliverables-panel`, `prompts-panel`, `add-machine-suggestions`, `spaces-panel`, `best-of-panel` and
 * `pinned-step`): only a real browser lays them out, runs a frame's script or presses beside a popover. One session holds
 * them all. On a desk: the Add a machine… popover sits on its chip and a press outside keeps the draft, a check's output
 * and a workflow row stay inside the column, and a stored page runs its script in its frame. On a phone: every control
 * named below is a 44 px target, nothing scrolls sideways, attempts stack, and the plan's step has its chip.
 *
 * Screenshots of the phone's chip under `plugins/agent-plan/artifacts/pinned-step/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const report = [
  ' FAIL  src/cart/pricing.test.ts > applyCoupon > applies a coupon only once',
  `AssertionError: ${'expected 840 to be 420, '.repeat(12)}`,
  '',
].join('\n')

/** One check whose output is wider than any column. */
const checks = [{ id: 'test', label: 'Tests', command: 'sh', args: ['-c', 'printf "%s" "$1"; exit 1', 'sh', report] }]

const choices = (question: string, ...labels: ReadonlyArray<string>) => ({
  question,
  options: labels.map(label => ({ label, preview: `<p id="v">${label}</p>` })),
  allowCustom: true,
})

const script = JSON.stringify([
  { match: 'Run the checks', toolCalls: [{ name: 'checks_run', params: {} }] },
  { match: 'Run the checks', text: ['The tests fail.'] },
  {
    match: 'Ask me',
    toolCalls: [
      {
        name: 'questions_ask',
        params: {
          questions: [choices('Which database?', 'SQLite', 'Postgres'), choices('Which runtime?', 'Node', 'Bun'), choices('Which cache?', 'Memory', 'Redis')],
        },
      },
    ],
  },
  { match: 'Ask me', text: ['Noted.'] },
  ...Array.from({ length: 6 }, () => ({ text: ['done'] })),
])

const pageSource = '<h1>Release plan</h1><p id="drawn">not drawn</p><script>document.getElementById("drawn").textContent="drawn by the page"</script>'

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const CreatedSpace = Schema.fromJsonString(Schema.Struct({ space: Schema.Struct({ slug: Schema.String }) }))
const StartedBatch = Schema.fromJsonString(Schema.Struct({ batch: Schema.Struct({ id: Schema.String }) }))

/** A scratch JJ project with `main` on its base: every attempt branches from it. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-card-boxes-' })
  // A thread workspace defaults to the sibling `<project>-threads`, outside this scoped directory.
  yield* Effect.addFinalizer(() => fs.remove(`${project}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* fs.writeFileString(path.join(project, 'README.md'), 'base\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

/** The dev server's door, as the page's own connection calls it. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const meta = (name: string) => Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content'))
    const server = (yield* meta('notrecode-server')) ?? ''
    const token = (yield* meta('notrecode-token')) ?? ''

    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/** Waits for the first element of `selector` to be drawn: a cold dev server compiles a panel on its first open. */
const seeVisible = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ timeout: 30_000 }))

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const openThreadId = (page: Page) =>
  Effect.promise(() => page.locator('[data-thread-panel]:visible').first().getAttribute('data-thread-panel')).pipe(Effect.map(id => id ?? ''))

const showThread = (page: Page, thread: string) =>
  Effect.gen(function* () {
    const here = yield* Effect.sync(() => page.url())
    yield* Effect.promise(() => page.goto(`${here.split('?')[0] ?? here}?thread=${encodeURIComponent(thread)}`))
    yield* seeAttached(page, '#connection[data-status="connected"]')
  })

const boxOf = (page: Page, selector: string) =>
  Effect.gen(function* () {
    yield* seeVisible(page, selector)
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())

    return box ?? (yield* Effect.die(new Error(`${selector} has no box`)))
  })

/** Every element of `selector` is at least 44 px high (half a pixel of rounding), and there are at least `least` of them. */
const areTouchTargets = (page: Page, selector: string, least = 1) =>
  Effect.gen(function* () {
    yield* seeVisible(page, selector)
    const heights = yield* Effect.promise(() => page.locator(selector).evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height)))
    assert.isAtLeast(heights.length, least, `${selector} is drawn`)
    for (const height of heights) assert.isAtLeast(height, 43.5, `${selector} is a 44 px target on a phone`)
  })

/** An icon button, whose width is a target too. */
const isSquareTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    yield* areTouchTargets(page, selector)
    assert.isAtLeast((yield* boxOf(page, selector)).width, 43.5, `${selector} is 44 px wide on a phone`)
  })

/** How far the conversation or the page reaches past its width. */
const staysInside = (page: Page, what: string) =>
  Effect.gen(function* () {
    const past = yield* Effect.promise(() =>
      page.evaluate(() => {
        const root = document.documentElement
        const messages = document.querySelector('#messages')
        return Math.max(root.scrollWidth - root.clientWidth, messages === null ? 0 : messages.scrollWidth - messages.clientWidth)
      }),
    )
    assert.isAtMost(past, 1, `${what} scrolls nothing sideways`)
  })

const showChecks = (page: Page, thread: string) =>
  Effect.gen(function* () {
    yield* showThread(page, thread)
    yield* seeVisible(page, '[data-part="tool-head"]')
    yield* clickOn(page, '[data-part="tool-head"]')
    yield* seeVisible(page, '[data-checks-output="test"]')
  })

const workflowRow = '[data-workflow] button[aria-label^="Open thread: navigation"]'

/** A transcript whose turn ran a workflow of two steps, one failed. */
const workflowThread = (member: string) => {
  const at = Date.UTC(2026, 11, 12, 14, 0)
  const human = { id: 'local', kind: 'human', installation: null }
  const agent = { id: 'agent', kind: 'agent', installation: null }
  const steps = [
    { id: 'navigation', state: 'done', thread: member, answer: 'All links work.', reason: null },
    { id: 'mobile-layout', state: 'failed', thread: member, answer: null, reason: 'Inspect the mobile layout thread.' },
  ]
  const message = { thread: 'review', onBehalfOf: null }
  return {
    format: 'notrecode.threads.export',
    version: 1,
    exportedAt: at + 2000,
    thread: {
      id: 'review',
      title: 'Release checks',
      project: null,
      createdBy: human,
      createdAt: at,
      updatedAt: at + 2000,
      archivedAt: null,
      forkedFrom: null,
      importedFrom: null,
    },
    messages: [
      { ...message, id: 'q', seq: 1, parts: [{ _tag: 'Text', text: 'Check the release.' }], author: human, correlationId: 'q', at },
      {
        ...message,
        id: 'a',
        seq: 2,
        author: agent,
        correlationId: 'a',
        at: at + 1000,
        parts: [
          {
            _tag: 'ToolCall',
            tool: 'workflows.run',
            callId: 'checks',
            input: { steps: steps.map(step => ({ id: step.id, prompt: `Release checks: review ${step.id}` })) },
          },
          { _tag: 'ToolResult', callId: 'checks', output: { steps }, isError: false },
          { _tag: 'Text', text: 'The mobile check failed.' },
        ],
      },
    ],
  }
}

/** The Add a machine… step opens on its chip, or at a phone's bottom edge, and a press outside keeps what was typed. */
const machineStepIsPlaced = (page: Page, viewport: typeof desktop) =>
  Effect.gen(function* () {
    const { call } = yield* pairedTools(page, viewport)
    const opened = yield* call('page.composer.machine.add')
    assert.isFalse(opened.isError, opened.content[0]?.text ?? '')
    yield* fill(page, '[data-machine-address]', 'http://box-b.example:7340')
    const step = yield* boxOf(page, '[data-machine-step]')
    if (viewport.touch === true) assert.approximately(step.y + step.height, viewport.height, 1, 'a phone draws the step as a bottom sheet')
    else {
      const chip = yield* boxOf(page, '[data-start-host]')
      assert.isAtMost(step.y + step.height, chip.y + 1, 'the popover sits on the chip, not in the middle of the page')
    }
    yield* Effect.promise(() => page.mouse.click(viewport.width - 8, 120))
    yield* Effect.promise(() => page.locator('[data-add-machine-dialog]').waitFor({ state: 'detached', timeout: 10_000 }))
    assert.isFalse((yield* call('page.composer.machine.add')).isError)
    yield* seeAttached(page, '[data-machine-address]')
    assert.strictEqual(yield* Effect.promise(() => page.locator('[data-machine-address]').inputValue()), 'http://box-b.example:7340')
    yield* press(page, '[data-machine-address]', 'Escape')
    yield* Effect.promise(() => page.locator('[data-add-machine-dialog]').waitFor({ state: 'detached', timeout: 10_000 }))
  })

describe('web: the boxes of cards checked in process', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'cards stay inside their column, a step hangs from its chip, a frame runs its page, and a phone gets 44 px targets',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const project = yield* makeProject
          const { open, home, pageErrors } = yield* openSession(script, {
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_ENABLE: 'project-checks,prompt-stash,spaces,drafts,best-of' },
            browserArgs: webmcpBrowser,
          })
          yield* notreCli(home, ['config', 'set', 'project-checks.checks', JSON.stringify(checks)])
          yield* notreCli(home, ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['checks.run', 'questions.ask'] }])])

          const page = yield* open(desktop)
          const call = yield* door(page)
          const created = (operation: string, input: Schema.Json) =>
            call(operation, input).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Created)),
              Effect.map(answer => answer.id),
            )
          yield* machineStepIsPlaced(page, desktop)

          // Two turns: one leaves a failed check, the other waits on three questions.
          yield* fill(page, '#message-draft', 'Run the checks')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'The tests fail.')
          const checked = yield* openThreadId(page)
          yield* clickOn(page, '#sidebar-new-thread')
          yield* seeText(page, '[data-wb-center] [role="tab"][aria-selected="true"]', 'New thread')
          yield* fill(page, '#message-draft:visible', 'Ask me first')
          yield* press(page, '#message-draft:visible', 'Enter')
          yield* seeVisible(page, '[data-question="open"]')
          const asking = yield* openThreadId(page)
          assert.notStrictEqual(asking, checked)
          yield* Effect.promise(() => page.frameLocator('[data-question] [aria-label="Choices"] iframe').first().locator('#v').waitFor({ timeout: 10_000 }))

          yield* showChecks(page, checked)
          yield* staysInside(page, 'a check’s output')

          const member = yield* created('threads.create', { title: 'Review navigation' })
          const workflow = yield* created('threads.import', { document: workflowThread(member), asNew: true })
          yield* showThread(page, workflow)
          const wide = yield* boxOf(page, workflowRow)
          assert.isAtLeast(wide.height, 28, 'a step’s button is 28 px high on a desk')
          assert.isAtMost(wide.x + wide.width, desktop.width, 'and ends inside the window')

          yield* call('artifacts.put', { text: pageSource, mediaType: 'text/html', name: 'plan.html' })
          yield* paletteRow({ page, query: 'Open Deliverables', value: 'action:panel.open:deliverables' })
          yield* seeVisible(page, '[data-artifact] [data-deliverable-open]')
          yield* clickOn(page, '[data-artifact] [data-deliverable-open]')
          const drawn = page.frameLocator('[data-deliverables-frame]').locator('#drawn')
          yield* Effect.promise(() => drawn.waitFor({ timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => drawn.innerText()), 'drawn by the page', 'the frame ran its own script, sandboxed')

          const planned = yield* created('threads.create', { title: 'Plan proof' })
          yield* call('todos.write', {
            threadId: planned,
            todos: [
              { content: 'Read the rounding bug', status: 'completed' },
              { content: 'Fix the rounding bug', status: 'in_progress' },
              { content: 'Prove it', status: 'pending' },
            ],
          })
          yield* call('prompts.save', { title: 'Release notes', text: 'Summarize the changes since the last tag.', expectedRevision: null })
          const { space } = yield* Schema.decodeUnknownEffect(CreatedSpace)(yield* call('spaces.create', { title: 'Launch', scope: { kind: 'team' } }))
          yield* call('spaces.page.create', { space: space.slug, title: 'Plan', text: 'Ship the launch.\n' })
          const coordinator = yield* created('threads.create', { title: 'Best of', project })
          const { batch } = yield* Schema.decodeUnknownEffect(StartedBatch)(
            yield* call('bestof.start', {
              threadId: coordinator,
              project,
              task: 'Fix the failing test in the parser.',
              candidates: [{ label: 'fast' }, { label: 'careful' }],
              stagger: { enabled: false },
            }),
          )

          const small = yield* open(phone)
          yield* machineStepIsPlaced(small, phone)

          yield* showChecks(small, checked)
          yield* staysInside(small, 'a check’s output')
          yield* areTouchTargets(small, '[data-check-toggle]')
          yield* areTouchTargets(small, '[data-checks-action]')

          yield* showThread(small, asking)
          yield* seeVisible(small, '[data-question="open"]')
          // Two choices and a skip for each question at least.
          yield* areTouchTargets(small, '[data-question] button', 9)

          yield* showThread(small, workflow)
          const row = yield* boxOf(small, workflowRow)
          assert.isAtLeast(row.height, 32, 'a step’s button is 32 px high on a phone')
          assert.isAtMost(row.x + row.width, phone.width, 'and ends inside the screen')
          const title = yield* boxOf(small, '[data-workflow] :text-is("Release checks: review navigation")')
          const status = yield* boxOf(small, '[data-workflow] :text-is("Failed 1 of 2")')
          assert.isAbove(status.y, title.y + title.height, 'a phone puts the outcome under the title')

          // No column beside the conversation on a phone, so the step's chip is there without folding one.
          yield* showThread(small, planned)
          const chip = '[data-agent-plan="pinned"] button'
          yield* seeText(small, chip, 'Fix the rounding bug')
          yield* areTouchTargets(small, chip)
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'agent-plan', 'artifacts', 'pinned-step') })
          yield* shoot(small, 'phone-light-01-chip.png')
          yield* clickOn(small, chip)
          yield* areTouchTargets(small, 'ol[aria-label="Plan steps"] li', 3)
          yield* staysInside(small, 'the open plan')
          yield* shoot(small, 'phone-light-02-steps.png')

          yield* paletteRow({ page: small, query: 'Open Prompts', value: 'action:panel.open:prompts' })
          yield* seeVisible(small, '#prompts-list [data-prompt] [data-prompt-action="open"]')
          yield* clickOn(small, '#prompts-list [data-prompt] [data-prompt-action="open"]')
          yield* isSquareTarget(small, '[data-prompt-action="copy"]')
          yield* isSquareTarget(small, '[data-prompt-action="remove"]')

          yield* paletteRow({ page: small, query: 'Open Spaces', value: 'action:panel.open:spaces' })
          yield* seeVisible(small, `[data-page-open="${space.slug}/plan"]`)
          yield* clickOn(small, `[data-page-open="${space.slug}/plan"]`)
          yield* areTouchTargets(small, '[data-page-save]')
          yield* areTouchTargets(small, '[data-page-history-open]')

          yield* paletteRow({ page: small, query: 'Open Best of', value: 'action:panel.open:best-of' })
          const open0 = `#best-of-list [data-batch="${batch.id}"] [data-best-of-action="open"]`
          yield* seeVisible(small, open0)
          yield* clickOn(small, open0)
          const first = yield* boxOf(small, `[data-best-of-detail="${batch.id}"] [data-candidate="0"]`)
          const second = yield* boxOf(small, `[data-best-of-detail="${batch.id}"] [data-candidate="1"]`)
          assert.isAtLeast(second.y, first.y + first.height - 1, 'on a phone the second attempt sits under the first')
          yield* isSquareTarget(small, '[data-best-of-keep-one="0"]')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Nine views at two sizes in one real browser session, with two turns and a two-attempt batch.
      180_000,
    )
  })
})
