import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread list's board (ask00060, b:v8fn) as pictures: the Threads panel moved to the main area so its five columns
 * stand side by side, every column holding cards — Needs you (a run waiting for the person), Pinned, Running, Waiting (a
 * subagent parked on its wake) and Earlier — at a desktop width and on a phone, light and dark, with Display open on its
 * Layout row, and with a shorter and a longer list.
 *
 * The list itself is what main draws: the same file takes the before pictures there (no `Display › Layout` row, so no
 * board). The states come from the app's own runs, never from written rows: a scripted turn that parks on an approval
 * (Needs you), one whose command never returns (Running), one that ends (Earlier), a pin (`threads.mark`) and a subagent
 * that arms a wake (Waiting). Fifty more threads are written once the board stands, so the last picture is of a board with
 * more threads than one page: its foot is where the rest is reached.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `thread-board/<n>-<view>-<density>-<viewport>-<scheme>.png`.
 */

const Created = Schema.Struct({ id: Schema.String })

/** The scripted model: what each thread's turn does. Tool names in a script are the operation ids with dots as underscores. */
const script = JSON.stringify([
  {
    match: 'Ship the store release',
    toolCalls: [{ name: 'shell_run', params: { command: 'jj log -r @' } }],
  },
  { match: 'Ship the store release', text: ['Asked.'] },
  {
    match: 'Review the pricing copy',
    toolCalls: [{ name: 'shell_run', params: { command: 'jj diff --stat' } }],
  },
  { match: 'Review the pricing copy', text: ['Asked.'] },
  {
    match: 'Fleet tests of the board',
    toolCalls: [{ name: 'shell_run', params: { command: 'sleep 120' } }],
  },
  { match: 'Fleet tests of the board', text: ['Testing.'] },
  {
    match: 'Rewrite the queue worker',
    toolCalls: [{ name: 'shell_run', params: { command: 'sleep 120' } }],
  },
  { match: 'Rewrite the queue worker', text: ['Rewriting.'] },
  { match: 'Take the meeting notes', text: ['Noted.'] },
  { match: 'Draft the migration guide', text: ['Drafted.'] },
  { match: 'Audit the flaky tests', text: ['Audited.'] },
  { match: 'Sort the support inbox', text: ['Sorted.'] },
  { match: 'Plan the next round', toolCalls: [{ name: 'wake_me', params: { on: 'timer', target: '30m' } }] },
  { match: 'Plan the next round', text: ['Parked for 30 minutes.'] },
  { match: 'Draft the API notes', toolCalls: [{ name: 'wake_me', params: { on: 'timer', target: '30m' } }] },
  { match: 'Draft the API notes', text: ['Parked for 30 minutes.'] },
  { match: 'Lead the design round', text: ['Leading.'] },
  { match: 'Lead the release round', text: ['Leading.'] },
  { match: 'Lead the docs round', text: ['Leading.'] },
  { match: 'Check the release notes', text: ['Checked.'] },
])

const desktop: Viewport = { name: 'desktop', width: 1920, height: 1080 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const schemes = ['light', 'dark'] as const

/** Every row's section, as the list filed it. */
const sections = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#thread-list [data-thread]')
      .evaluateAll(rows =>
        Object.fromEntries(rows.map(row => [row.getAttribute('data-thread') ?? '', row.closest('[data-section]')?.getAttribute('data-section') ?? ''])),
      ),
  )

/** The rows are filed by the facts a page read brings: the footer stops saying it still reads them. */
const settled = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('#thread-list [data-thread]').first().waitFor({ timeout: 90_000 })
    await page
      .locator('[data-part="list-checking"]')
      .waitFor({ state: 'detached', timeout: 90_000 })
      .catch(() => undefined)
  })

/** The sidebar's own menu, Move to main area (Linear's Open in a new tab for a sidebar): the list then has the window. */
const toMainArea = (page: Page) =>
  Effect.promise(async () => {
    const docked = await page.evaluate(() => document.querySelector('[data-wb-group][data-wb-dock="left"]')?.getAttribute('data-wb-group') ?? '')
    assert.notStrictEqual(docked, '', 'the thread list stands in the left sidebar')
    await page.locator(`[data-wb-menu="${docked}"]`).first().click()
    await page.locator('[data-wb-action="toMain"]').first().click()
    // The list now stands beside the thread tab (p1): its own tab, p2, brings it in front before the group takes the window.
    await page.locator('[data-wb-center] [data-wb-tab="p2"]').first().click()
    await page.locator('#thread-list').waitFor({ timeout: 30_000 })
  })

/** Closes the thread tab beside the list: the list then has the main area, so five columns stand side by side. */
const closeThreadTab = (page: Page) =>
  Effect.promise(async () => {
    const beside = await page.evaluate(
      () => document.querySelector('[data-wb-center] [data-wb-tab]:not([data-wb-tab="p2"])')?.getAttribute('data-wb-tab') ?? '',
    )
    if (beside !== '') await page.locator(`[data-wb-center] [data-wb-close="${beside}"]`).first().click()
    await page.waitForTimeout(400)
  })

/** Display › Layout: Board, by the presses a person makes, then the focus ring is taken off the button for the picture. */
const pickBoard = (page: Page) =>
  Effect.promise(async () => {
    await settled(page)
    await page.locator('#thread-display').click()
    await page.locator('[data-list-option="view:layout"]').click()
    await page.locator('[data-list-option="layout:board"]').click()
    await page.keyboard.press('Escape')
    await page.locator('#thread-board').waitFor({ timeout: 15_000 })
    // Escape hands focus back to Display, whose ring would be in every picture: a person's screen shows it only while the
    // keyboard has it.
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
  })

/** Display open on the Layout row, for the picture of the option itself. */
const openDisplay = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('#thread-display').click()
    await page.locator('[data-list-option="view:layout"]').click()
    await page.locator('[data-list-option="layout:board"]').waitFor({ timeout: 10_000 })
  })

describe('the thread list, as pictures', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the list and its board on a wide panel, five columns full, at 1728 and 390 px, light and dark',
      () =>
        Effect.gen(function* () {
          const { paths, open, invoke, pageErrors } = yield* openSession(script, { env: { NOTRECODE_WEB_OWNER: '1' } })
          // The guards open first: a saved agent list is a guard change of its own, and its own write must not re-tighten.
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['shell.run', 'questions.ask'], model: 'scripted/default' },
              { id: 'asked', tools: ['shell.run', 'questions.ask'], model: 'scripted/default', approvalMode: 'ask' },
              { id: 'worker', tools: ['wake.me'], model: 'scripted/default' },
            ],
          })
          yield* invoke('config.set', { key: 'threads.waitingAfterMinutes', value: 0 })
          const start = (title: string, text: string, agent: string, wait: boolean) =>
            Effect.gen(function* () {
              const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title }))
              yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text }] })
              yield* invoke('agent.run', { threadId: id, agent, wait })

              return id
            })
          const mark = (thread: string, input: { readonly pinned?: boolean; readonly done?: boolean }) =>
            invoke('threads.mark', { thread, ...input }).pipe(Effect.asVoid)

          // A few threads first: one in each column a run does not set, and Needs you from a turn that parks on its approval.
          yield* start('Take the meeting notes', 'Take the meeting notes', 'default', true)
          const guide = yield* start('Draft the migration guide', 'Draft the migration guide', 'default', true)
          yield* mark(guide, { pinned: true })
          const audit = yield* start('Audit the flaky tests', 'Audit the flaky tests', 'default', true)
          yield* mark(audit, { done: true })
          yield* start('Ship the store release', 'Ship the store release', 'asked', false)
          // Many more: every column holding several cards, and the Waiting column from a subagent parked on its wake.
          const inbox = yield* start('Sort the support inbox', 'Sort the support inbox', 'default', true)
          yield* mark(inbox, { pinned: true })
          const release = yield* start('Check the release notes', 'Check the release notes', 'default', true)
          yield* mark(release, { pinned: true })
          yield* start('Review the pricing copy', 'Review the pricing copy', 'asked', false)
          // Waiting is a run that only waits: a subagent parked on an armed wake, under a lead whose own turn ended.
          const parkedUnder = (title: string, task: string) =>
            Effect.gen(function* () {
              const lead = yield* start(title, title, 'default', true)
              const child = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: task, parent: lead }))
              yield* invoke('messages.send', { thread: child.id, parts: [{ _tag: 'Text', text: task }] })
              yield* invoke('agent.run', { threadId: child.id, agent: 'worker', wait: true })

              return { lead, child: child.id }
            })
          yield* parkedUnder('Lead the design round', 'Plan the next round')
          yield* parkedUnder('Lead the docs round', 'Draft the API notes')
          // Running is a run at work, which needs a folder to work in: a thread made in one runs its shell, and a command
          // that does not return keeps it there while the pictures are taken.
          const atWork = (title: string) =>
            Effect.gen(function* () {
              const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title, project: paths.root }))
              yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: title }] })
              yield* invoke('agent.run', { threadId: id, agent: 'default', wait: false })

              return id
            })
          yield* atWork('Fleet tests of the board')
          yield* atWork('Rewrite the queue worker')
          const backlog = [
            'Tidy the changelog',
            'Triage the support inbox',
            'Refresh the onboarding copy',
            'Draft the pricing page',
            'Retire the old banner',
            'Check the docs links',
            'Sort the design notes',
            'Name the release train',
            'Trim the build log',
            'Review the error copy',
            'File the migration notes',
            'Prune the feature flags',
            'Line up the demo',
            'Answer the survey',
            'Rebuild the search index',
            'Fold the weekly report',
            'Watch the p95 latency',
            'Read the support digest',
            'Split the billing job',
            'Tag the screenshots',
            'Widen the narrow layout',
            'Collect the quotes',
            'Rename the sample files',
            'Clear the stale branches',
            'Summarise the retro',
            'Plan the offsite',
            'Sweep the open issues',
            'Number the release steps',
            'Trim the test suite',
            'Copy the staging data',
            'Label the export files',
            'Draft the incident note',
            'Rewrite the empty states',
            'Trace the slow endpoint',
            'Move the cron jobs',
            'Pin the dockerfile',
            'Check the font weights',
            'Settle the icon set',
            'Merge the two tables',
            'Tighten the row heights',
            'Log the follow-ups',
            'Sketch the new flow',
            'Measure the cold start',
            'Clean the temp folders',
            'Answer the design review',
            'Retire the duplicate route',
            'Name the saved views',
            'Write the runbook',
            'Confirm the migration plan',
          ]
          const page = yield* open(desktop, { navigationTimeout: 240_000 })
          yield* settled(page)
          // The runs reach their states in a moment: what each row is filed under is the evidence the pictures rest on.
          yield* Effect.promise(() => page.waitForTimeout(10_000))
          // What each column holds: two waiting for the person, three pinned, two at work, two only waiting, two earlier.
          const filed = yield* sections(page)
          const counted = new Map<string, number>()
          for (const section of Object.values(filed)) counted.set(section, (counted.get(section) ?? 0) + 1)
          assert.deepStrictEqual(Object.fromEntries(counted), { 'needs-you': 2, pinned: 3, running: 2, waiting: 2, earlier: 2 })
          // A subagent's lead is its child's group, not a row of its own: what is drawn is each thread the pictures show.
          assert.isAtLeast(Object.keys(filed).length, 11, `every thread is drawn: ${JSON.stringify(filed)}`)

          // The board, alone in the main area: the five columns side by side, then the same on a phone.
          yield* toMainArea(page)
          yield* closeThreadTab(page)
          yield* settled(page)
          yield* paths.shoot(page, 'thread-board/1-list-few-desktop-light.png').pipe(Effect.asVoid)
          const shootSchemes = (name: string) =>
            Effect.gen(function* () {
              for (const scheme of schemes) {
                yield* Effect.promise(() => page.emulateMedia({ colorScheme: scheme }))
                yield* paths.shoot(page, `thread-board/${name}-${scheme}.png`)
              }
            })
          yield* Effect.promise(() => page.emulateMedia({ colorScheme: 'light' }))
          yield* pickBoard(page)
          const board = yield* Effect.promise(() =>
            page.locator('#thread-board').evaluate(lane => {
              const style = getComputedStyle(lane)
              const inner = lane.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)
              return {
                inner,
                columns: [...lane.querySelectorAll('[data-column]')].map(column => ({
                  key: column.getAttribute('data-column') ?? '',
                  cards: column.querySelectorAll('[data-board-card]').length,
                  width: column.getBoundingClientRect().width,
                  right: column.getBoundingClientRect().right,
                  laneRight: lane.getBoundingClientRect().right,
                })),
              }
            }),
          )
          assert.isAtLeast(board.inner, 1100, 'the board has at least 1100 px: the pictures are of a panel, not a sidebar')
          for (const column of board.columns) {
            // Running takes no drop (a run sets it); the two cards there are runs at work, and it holds them like any column.
            assert.isAtLeast(column.cards, 2, `the ${column.key} column holds cards`)
            // A window this wide holds all five; the lane's own inline padding and its scrollbar are the few pixels of
            // slack, and a narrower window scrolls the last column into view instead.
            assert.isAtMost(column.right, column.laneRight + 24, `the ${column.key} column fits the lane`)
          }
          yield* shootSchemes('2-board-five-desktop')
          // More threads than one page (`pageSize` is 30) arrive while the board stands: the board reads the first page and
          // its foot is where the rest is reached — one read, every column fed.
          yield* Effect.promise(() => page.mouse.move(0, 0))
          const created: string[] = []
          for (const title of backlog) {
            const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title }))
            created.push(id)
            yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: title }] })
          }
          yield* Effect.promise(async () => {
            try {
              await page.waitForFunction(
                () => {
                  const cards = document.querySelectorAll('#thread-board [data-board-card][data-thread]')
                  return new Set([...cards].map(card => card.getAttribute('data-thread'))).size >= 40
                },
                undefined,
                { timeout: 90_000 },
              )
            } catch (cause) {
              const evidence = await page.evaluate(ids => {
                const cards = document.querySelectorAll('#thread-board [data-board-card][data-thread]')
                const drawn = new Set([...cards].map(card => card.getAttribute('data-thread')))
                return {
                  cards: drawn.size,
                  rows: document.querySelectorAll('#thread-list [data-thread]').length,
                  missing: ids.filter(id => !drawn.has(id)),
                  hovering: document.querySelector('#thread-list:hover') !== null,
                  checking: document.querySelector('[data-part="list-checking"]') !== null,
                  olderBusy: document.querySelector('#threads-older')?.getAttribute('aria-busy') ?? 'absent',
                }
              }, created)
              throw new Error(`Waiting for 40 distinct board cards: ${JSON.stringify(evidence)}`, { cause })
            }
          })
          // The foot under the columns, in the window, with the list's own Show older.
          yield* Effect.promise(() =>
            page.locator('#thread-board').evaluate(lane => {
              lane.scrollLeft = lane.scrollWidth
            }),
          )
          // Every page the app's own reads bring is on the board: 51 under Earlier, its count higher than the cards on screen.
          // The Show older line the foot draws (one `pageTail`, `thread-board.effect.test.ts`) is absent here only because
          // nothing is left to read: the scene's threads all arrived.
          const grown = yield* sections(page)
          assert.isAtLeast(Object.keys(grown).length, 40, `the board holds more threads than one page: ${Object.keys(grown).length}`)
          yield* shootSchemes('5-board-older-desktop')
          yield* Effect.promise(() =>
            page.locator('#thread-board').evaluate(lane => {
              lane.scrollLeft = 0
            }),
          )
          // Display open on its Layout row: the option the board is chosen by.
          yield* openDisplay(page)
          for (const scheme of schemes) {
            yield* Effect.promise(() => page.emulateMedia({ colorScheme: scheme }))
            yield* paths.shoot(page, `thread-board/3-display-${scheme}.png`)
          }
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          // The phone: one column at a time, the list panel and its board.
          yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: phone.height }))
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor({ timeout: 60_000 }))
          yield* pickBoard(page)
          yield* shootSchemes('4-board-five-phone')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server, Chromium, eleven threads through the app's own runs and fifty more written, two viewports,
      // eleven pictures.
      360_000,
    )
  })
})
