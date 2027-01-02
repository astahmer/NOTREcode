import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { jj } from '@notrecode/kernel-test/child'
import { openMenu, openSession, platform, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'

/**
 * The joined Workstreams list on the real dev app, at 1280 and 390 px: work files and asks of a scratch repository, the
 * backlog's items and their shared tasks in one list by state. The rail's button opens it, a backlog row opens the Board on
 * that item, a drag puts a row elsewhere in its own order and a reload keeps it, and with the backlog switched off its rows go while the work files' stay.
 *
 * Evidence: `plugins/workstream/artifacts/work-joined-*`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const front = (lines: ReadonlyArray<string>) => ['---', ...lines, '---', ''].join('\n')

const seedRepository = (project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const work = path.join(project, 'plans', 'work')
    yield* fs.makeDirectory(work, { recursive: true })
    yield* jj({ args: ['git', 'init'], cwd: project })
    yield* fs.writeFileString(
      path.join(work, 'payments.md'),
      `${front(['work: workstream', 'id: ws000001'])}# Payments\n\n- [ ] Partial refunds ^tm000001\n- [ ] Move the retry settings out of the code ^tm000002\n- [ ] Split the chart library out of the dashboard ^tm000003\n`,
    )
    yield* fs.writeFileString(
      path.join(work, 'asks.md'),
      `${front(['work: workstream', 'id: ws000002'])}# Asks\n\n- [ ] Should a refused card be tried again the next day? ^ak000001 state:open owner:person\n- [ ] Which currency comes first on a receipt? ^ak000002 state:closed-by-owner owner:person\n`,
    )
    yield* jj({ args: ['commit', '-m', 'docs(plans): seed the work files'], cwd: project })
    yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@-'], cwd: project })
    yield* fs.writeFileString(path.join(project, 'chart.txt'), 'chart\n')
    yield* jj({ args: ['describe', '-m', 'refactor(dashboard): split the chart library out\n\nWork-Done: tm000003'], cwd: project })
    yield* jj({ args: ['new', 'main'], cwd: project })
  })

const Created = Schema.Struct({ id: Schema.String })
const Ranked = Schema.Struct({ items: Schema.Array(Schema.Struct({ title: Schema.String, rank: Schema.Number })) })

const items = [
  { title: 'Refunds fail when an order has two payments', status: 'doing', assignee: { id: 'Mona', kind: 'human' } },
  { title: 'Slow order search for shops with many orders', status: 'doing', assignee: { id: 'Sam', kind: 'human' } },
  { title: 'Email the customer when a refund lands', status: 'review', assignee: { id: 'Mona', kind: 'human' } },
  { title: 'Export orders as a spreadsheet', status: 'todo' },
  { title: 'Keyboard moves in the order table', status: 'inbox' },
  { title: 'Show the shipping cost before checkout', status: 'done', assignee: { id: 'Sam', kind: 'human' } },
]

const rowNamed = (page: Page, title: string) => page.locator('[data-work-joined-row]', { hasText: title })

/** The titles of `among` in the order To do draws them. */
const orderOf = (page: Page, among: ReadonlyArray<string>) =>
  Effect.map(
    Effect.promise(() => page.locator('[data-work-state="to-do"] [data-work-text]').allTextContents()),
    drawn => drawn.filter(title => among.includes(title)),
  )

const seeOrder = (page: Page, titles: ReadonlyArray<string>) =>
  Effect.promise(() =>
    page.waitForFunction(
      wanted => {
        const drawn = [...document.querySelectorAll('[data-work-state="to-do"] [data-work-text]')].map(row => row.textContent ?? '')
        return drawn.filter(title => wanted.includes(title)).join('|') === wanted.join('|')
      },
      titles,
      { timeout: 30_000 },
    ),
  )

/** The list shows a drop before its write is through: read what is kept until it holds the new order. */
const kept = <E, R>(what: string, read: Effect.Effect<boolean, E, R>) =>
  read.pipe(
    Effect.repeat({ until: holds => holds, schedule: Schedule.spaced('50 millis') }),
    Effect.timeoutOrElse({ duration: '20 seconds', orElse: () => Effect.die(new Error(`${what} never held the new order`)) }),
  )

/** A pointer drag as a person does it: hover for the grip, press it, move onto the upper half of `target`, look, release. */
const dragAbove = <E, R>(page: Page, input: { readonly moved: string; readonly target: string; readonly held: Effect.Effect<unknown, E, R> }) =>
  Effect.gen(function* () {
    const row = page.locator('[data-work-drag]', { hasText: input.moved })
    const onto = page.locator('[data-work-drag]', { hasText: input.target })
    assert.isFalse(yield* Effect.promise(() => row.locator('[data-work-grip]').isVisible()), 'the list at rest shows no grip')
    yield* Effect.promise(async () => {
      await row.hover()
      const grip = await row.locator('[data-work-grip]').boundingBox()
      const end = await onto.boundingBox()
      if (grip === null || end === null) throw new Error('a row or its grip is not drawn')
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
      await page.mouse.down()
      await page.mouse.move(grip.x + 8, grip.y + 12, { steps: 4 })
      await page.mouse.move(end.x + 60, end.y + 6, { steps: 12 })
      await page.locator('[data-work-drag][data-drop-edge="before"]', { hasText: input.target }).waitFor({ state: 'attached', timeout: 10_000 })
    })
    yield* input.held
    yield* Effect.promise(() => page.mouse.up())
  })

describe('web: the joined Workstreams list', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the backlog’s items and shared tasks among the work files’, opens each in its own place, and lives on without them',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-work-joined-' }), 'orders')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* seedRepository(project)
          const { open, invoke, paths, pageErrors } = yield* openSession('[]', {
            devArgs: ['--project', project],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })

          yield* invoke('plugins.enable', { id: 'backlog' })
          yield* invoke('plugins.enable', { id: 'task-collab' })
          const create = (item: (typeof items)[number]) =>
            Effect.map(Effect.flatMap(invoke('backlog.create', item), Schema.decodeUnknownEffect(Created)), made => made.id)
          const ids = yield* Effect.forEach(items, create)
          const idOf = (index: number) => ids[index] ?? ''
          const verification = { _tag: 'Command', command: 'true' }
          yield* invoke('tasks.publish', { item: idOf(0), verification, maxContributors: 3 })
          yield* invoke('tasks.claim', { task: idOf(0) })
          yield* invoke('tasks.publish', { item: idOf(3), verification })
          yield* invoke('backlog.update', { id: idOf(2), attention: 'review' })

          const page = yield* open(desktop, { navigationTimeout: 120_000 })
          yield* seeAttached(page, '[data-plugins="loaded"] [data-rail-foot] #open-workstreams')
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-workstreams').click())
          yield* seeText(page, '[data-work-state="active"] [data-work-joined-row]', 'Refunds fail when an order has two payments')
          yield* seeText(page, '[data-work-state="active"] [data-work-line]', 'Shared task · 1 of 3 agents')
          yield* seeText(page, '[data-work-state="to-do"] [data-work-joined-row]', 'Partial refunds')
          yield* seeText(page, '[data-work-state="review"] [data-work-joined-row]', 'Split the chart library out of the dashboard')
          yield* seeText(page, '[data-work-state="to-do"] [data-work-line]', 'Shared task · open, nobody has it yet')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-notes]').count()), 0, 'every source answered')
          yield* seeText(page, '[data-work-needs-filter] [data-work-needs-count]', '2')
          const ends = yield* Effect.promise(() =>
            page.evaluate(() =>
              ['[data-select-field="work-source"]', '[data-work-body="list"]'].map(at => document.querySelector(at)?.getBoundingClientRect().right ?? -1),
            ),
          )
          assert.approximately(ends[0] ?? -1, ends[1] ?? -2, 1, 'the filters end where the list ends')
          yield* seeVisible(page, '[data-work-fold="done"][aria-expanded="false"] [data-work-group-count="2"]')
          yield* paths.shoot(page, 'work-joined-desktop-01-list.png')
          // Done is folded until someone looks for it.
          yield* Effect.promise(() => page.locator('[data-work-fold="done"]').click())
          yield* seeText(page, '[data-work-state="done"] [data-work-joined-row]', 'Show the shipping cost before checkout')
          yield* paths.shoot(page, 'work-joined-desktop-03-done.png')
          yield* Effect.promise(() => page.locator('[data-work-fold="done"]').click())

          // A work file's row dropped on another of its plan writes the file; a backlog item, the board's own order.
          const refunds = 'Partial refunds'
          const retry = 'Move the retry settings out of the code'
          assert.deepStrictEqual(yield* orderOf(page, [refunds, retry]), [refunds, retry], 'the order of the file')
          yield* dragAbove(page, { moved: retry, target: refunds, held: paths.shoot(page, 'work-joined-desktop-04-drag.png') })
          yield* seeOrder(page, [retry, refunds])
          const file = path.join(project, 'plans', 'work', 'payments.md')
          yield* kept(
            'the work file',
            Effect.map(fs.readFileString(file), text => /tm000002[\s\S]*tm000001/u.test(text)),
          )
          const spreadsheet = 'Export orders as a spreadsheet'
          const weekly = 'Weekly sales by shop'
          yield* create({ title: weekly, status: 'todo' })
          yield* seeText(page, '[data-work-state="to-do"]', weekly)
          const before = yield* orderOf(page, [spreadsheet, weekly])
          const [first = '', last = ''] = before
          yield* dragAbove(page, { moved: last, target: first, held: Effect.void })
          yield* seeOrder(page, [last, first])
          yield* kept(
            'the board',
            Effect.map(Effect.flatMap(invoke('backlog.list', {}), Schema.decodeUnknownEffect(Ranked)), board => {
              const rankOf = (title: string) => board.items.find(item => item.title === title)?.rank ?? Number.NaN
              return rankOf(last) < rankOf(first)
            }),
          )
          yield* Effect.promise(() => page.reload())
          yield* seeText(page, '[data-work-state="to-do"]', weekly)
          yield* seeOrder(page, [retry, refunds])
          yield* seeOrder(page, [last, first])

          // A work file's row opens the sheet here; a backlog item opens on the Board.
          yield* Effect.promise(() => rowNamed(page, 'Partial refunds').click())
          yield* seeVisible(page, '[data-work-detail]')
          yield* paths.shoot(page, 'work-joined-desktop-02-sheet.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => rowNamed(page, 'Export orders as a spreadsheet').click())
          yield* seeText(page, '#backlog-sheet', 'Export orders as a spreadsheet')
          yield* Effect.promise(() => page.close())

          const small = yield* open(phone)
          yield* openMenu(small, phone)
          yield* Effect.promise(() => small.locator('#search-screen #open-workstreams').click())
          yield* seeText(small, '[data-work-state="active"] [data-work-joined-row]', 'Refunds fail when an order has two payments')
          yield* seeText(small, '[data-work-state="to-do"] [data-work-joined-row]', 'Partial refunds')
          const heights = yield* Effect.promise(() =>
            small.locator('[data-work-joined-row]').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height)),
          )
          assert.isAtLeast(Math.min(...heights), 44, 'every row is a 44 px target')
          const overflow = yield* Effect.promise(() => small.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
          assert.strictEqual(overflow, 0, 'nothing runs off a phone')
          yield* paths.shoot(small, 'work-joined-phone-01-list.png')
          const field = yield* Effect.promise(() =>
            small.locator('[data-work-search]').evaluate(input => {
              const style = getComputedStyle(input)
              const pen = document.createElement('canvas').getContext('2d')
              if (pen !== null) pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
              const word = pen?.measureText('Filter').width ?? Number.POSITIVE_INFINITY
              const edges = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]
              return { room: edges.reduce((left, edge) => left - parseFloat(edge), input.getBoundingClientRect().width), word }
            }),
          )
          assert.isAtMost(field.word, field.room, `the word Filter fits its field: ${JSON.stringify(field)}`)

          // The backlog goes off under the open page, and shared tasks with it: their rows leave, the work files' stay.
          yield* invoke('plugins.disable', { id: 'backlog', withDependents: true })
          yield* Effect.promise(() => rowNamed(small, 'Refunds fail when an order has two payments').waitFor({ state: 'detached', timeout: 30_000 }))
          yield* seeText(small, '[data-work-body="list"]', 'Partial refunds')
          yield* Effect.promise(() => small.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and two Chromium pages. Its first load waits out a cold dev server.
      240_000,
    )
  })
})
