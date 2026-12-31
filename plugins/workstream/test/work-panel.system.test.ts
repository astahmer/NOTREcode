import { assert, describe, it } from '@effect/vitest'
import { expect, type Page } from '@playwright/test'
import { jj } from '@notrecode/kernel-test/child'
import { Clock, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  builtCli,
  fill,
  openSession,
  openStatus,
  platform,
  pressKey,
  seeAttached,
  seeText,
  type Viewport,
  waitStep,
  writeScreenshotReported,
} from '@notrecode/web-plugin/testing'

/**
 * The Workstreams panel and the thread's Workstream card on the real dev app, at 1280 and 390 px
 * (plugins/workstream/README.md), over a scratch jj repository whose trunk landed two items and an ask with
 * `Work-Done` and `Changelog:` trailers, with one built commit off trunk, a decision waiting for the person, two threads
 * working on it, and the sample worklist (`**NOT STARTED** what — where` lines) so the list
 * is as long and as worded as the owner's.
 *
 * Before any thread exists the fresh installation already offers it: `workstream` ships on, and the plugin declares the
 * palette's "Open Workstreams" row next to the panel it opens (daily-driver report 2026-12-08, H2). After, the list
 * groups the rows by stage with each row's status in its own column and its title clean, a row opens its peek over the
 * list without narrowing it, j/k walk the rows and Escape closes the peek, Needs you narrows to the ask the person
 * owes, the board draws a column per stage on a desktop, the changelog lists the landed lines, and the thread's card
 * shows its plan's items with their stage.
 *
 * Evidence: `plugins/workstream/artifacts/`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const notre = (options: { readonly home: string; readonly cwd: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cli = yield* builtCli
    const [code, stdout, stderr] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, ...options.args], {
            cwd: options.cwd,
            env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.cwd, NOTRECODE_OPEN: '0' },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        return yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${Number(code)}: ${stderr}`))

    return stdout
  })

const git = (args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { stdin: 'ignore' }))
      const code = Number(yield* handle.exitCode)
      if (code !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${code}`))
    }),
  )

const front = (lines: ReadonlyArray<string>) => ['---', ...lines, '---', ''].join('\n')

/** The workstream the sample worklist (`worklist.md`) belongs to. */
const roadmap = `${front(['work: workstream', 'id: rcjhw814'])}# NOTREcode workstream\n`

const asksFile = (landedRev: string) =>
  [
    front(['work: workstream', 'id: ws000003']),
    '# Asks',
    '',
    `- [ ] Please implement this. ^ak000001 state:landed seen:#3 rev:${landedRev} reason:"Context: Reveal a file in Finder from its row"`,
    '- [ ] Diffs: a folder tree or a flat list ^ak000002 state:decided seen:#7 answer:#9 owner:person',
    '- [ ] Thread titles are too long on a phone ^ak000003 state:answered seen:#4 answer:#5 owner:person',
    '- [ ] Dark mode for diagrams ^ak000004 state:open seen:#11',
    '',
  ].join('\n')

const ThreadCreated = Schema.Struct({ id: Schema.String })
const decodeThread = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadCreated))

/** A jj repository whose `main` is trunk: two items and an ask landed with trailers, one item built off trunk. */
const seedRepository = (project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const work = path.join(project, 'plans', 'work')
    yield* fs.makeDirectory(work, { recursive: true })
    yield* fs.writeFileString(path.join(work, 'roadmap.md'), roadmap)
    yield* fs.copyFile(path.join(import.meta.dirname, 'worklist.md'), path.join(work, 'worklist.md'))
    const run = (args: ReadonlyArray<string>) => jj({ args: [...args], cwd: project })
    yield* run(['git', 'init'])
    yield* fs.writeFileString(path.join(work, 'files.md'), `${front(['work: workstream', 'id: ws000001'])}# Files panel\n`)
    yield* fs.writeFileString(
      path.join(work, 'files-highlight.md'),
      `${front(['work: plan', 'id: pn000001', 'workstream: ws000001'])}# Highlighting\n\n- [ ] Highlighted lines stay lit while you scroll ^tm000001\n- [ ] Wrap long lines ^tm000002\n- [ ] A minimap beside the scrollbar ^tm000003\n- [ ] Sticky scroll headers ^tm000004\n`,
    )
    yield* fs.writeFileString(
      path.join(work, 'terminal.md'),
      `${front(['work: workstream', 'id: ws000002'])}# Terminal\n\n- [ ] Split panes ^tm000005\n- [ ] Copy a selection without a menu ^tm000006\n`,
    )
    yield* fs.writeFileString(path.join(work, 'asks.md'), asksFile('0000000'))
    yield* run(['commit', '-m', 'docs(plans): seed the work files'])
    yield* fs.writeFileString(path.join(project, 'highlight.txt'), 'lit\n')
    yield* run(['commit', '-m', 'feat(files): keep highlighted lines lit\n\nWork-Done: tm000001\nChangelog: Highlighted lines stay lit while you scroll'])
    yield* fs.writeFileString(path.join(project, 'terminal.txt'), 'copy\n')
    yield* run(['commit', '-m', 'feat(terminal): copy a selection without a menu\n\nWork-Item: tm000006\nChangelog: Selecting text in the terminal copies it'])
    yield* fs.writeFileString(path.join(project, 'finder.txt'), 'reveal\n')
    yield* run(['commit', '-m', "feat(files): reveal a file in Finder\n\nChangelog: Reveal a file in Finder from its row\nChangelog: Copy a file's path"])
    const landed = (yield* run(['log', '--no-graph', '-r', '@-', '-T', 'commit_id.short(12)'])).trim()
    yield* fs.writeFileString(path.join(work, 'asks.md'), asksFile(landed))
    yield* run(['commit', '-m', 'docs(work): record the landed ask\n\nChangelog: none'])
    yield* run(['bookmark', 'create', 'main', '-r', '@-'])
    // trunk() is `main@origin`: a bare remote holds the landed line, as a real repository's origin does.
    const remote = path.join(project, '..', 'origin.git')
    yield* git(['init', '--bare', '-q', remote])
    yield* run(['git', 'remote', 'add', 'origin', remote])
    yield* run(['git', 'push', '-b', 'main'])
    yield* fs.writeFileString(path.join(project, 'wrap.txt'), 'wrap\n')
    yield* run(['describe', '-m', 'feat(files): wrap long lines\n\nWork-Done: tm000002'])
    yield* run(['new', 'main'])
  })

/** A jj repository whose `main` is trunk: six landed days of `Changelog:` lines, so the changelog scrolls under its rail. */
const seedDays = (project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const now = yield* Clock.currentTimeMillis
    const work = path.join(project, 'plans', 'work')
    yield* fs.makeDirectory(work, { recursive: true })
    yield* fs.writeFileString(path.join(work, 'roadmap.md'), roadmap)
    yield* fs.copyFile(path.join(import.meta.dirname, 'worklist.md'), path.join(work, 'worklist.md'))
    const run = (args: ReadonlyArray<string>, env?: Record<string, string>) => jj({ args: [...args], cwd: project, ...(env === undefined ? {} : { env }) })
    yield* run(['git', 'init'])
    yield* fs.writeFileString(path.join(work, 'files.md'), `${front(['work: workstream', 'id: ws000001'])}# Files panel\n`)
    yield* run(['commit', '-m', 'docs(plans): seed the work files'])
    for (let day = 0; day < 6; day += 1) {
      yield* fs.writeFileString(path.join(project, `day-${String(day)}.txt`), `day ${String(day)}\n`)
      const lines = Array.from({ length: 6 }, (_, line) => `Changelog: Area ${String(day)} change ${String(line + 1)}`).join('\n')
      // The board reads a commit's committer time, so each day lands its own day: today at day 5, five days back at day 0.
      yield* run(['commit', '-m', `feat(area${String(day)}): day ${String(day)}\n\n${lines}`], {
        JJ_TIMESTAMP: new Date(now - (5 - day) * 86_400_000).toISOString(),
      })
    }
    yield* run(['bookmark', 'create', 'main', '-r', '@-'])
    // trunk() is `main@origin`: a bare remote holds the landed days, as a real repository's origin does.
    const remote = path.join(project, '..', 'origin.git')
    yield* git(['init', '--bare', '-q', remote])
    yield* run(['git', 'remote', 'add', 'origin', remote])
    yield* run(['git', 'push', '-b', 'main'])
  })

const openWork = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open Workstreams')
    // One palette row whose words are the panel's own; its key follows the shell's action scheme.
    const row = page.locator('#palette-list [role="option"]', { hasText: 'Open Workstreams' }).first()
    yield* Effect.promise(() => row.waitFor({ timeout: 15_000 }))
    yield* Effect.promise(() => row.click())
    yield* seeAttached(page, '[id^="work-panel"] [data-work-list]')
  })

const shoot = (options: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly directory: string }) => (page: Page, name: string) =>
  Effect.gen(function* () {
    if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return
    yield* options.fs.makeDirectory(options.directory, { recursive: true })
    // The pointer rests off the content, so no row shows a hover it was never given.
    yield* Effect.promise(() => page.mouse.move(0, 0))
    // No focus ring at rest: the capture shows the screen as it reads, then the focus goes back for the next key.
    yield* Effect.promise(() =>
      page.evaluate(() => {
        const active = document.activeElement
        if (!(active instanceof HTMLElement) || active.closest('[role="dialog"], [role="menu"]') !== null) return
        active.setAttribute('data-work-refocus', '')
        active.blur()
      }),
    )
    const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled', style: '#foldkit-devtools { display: none }' }))
    yield* Effect.promise(() =>
      page.evaluate(() => {
        const held = document.querySelector('[data-work-refocus]')
        held?.removeAttribute('data-work-refocus')
        if (held instanceof HTMLElement) held.focus({ preventScroll: true })
      }),
    )
    yield* writeScreenshotReported({ file: options.path.join(options.directory, name), bytes })
  })

/** A row's own box and the list's width: the sheet must not move or narrow them when it opens. */
const rowGeometry = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const list = document.querySelector('[data-work-list]')
      const row = document.querySelector('[data-work-row]')
      return list === null || row === null
        ? null
        : {
            list: Math.round(list.getBoundingClientRect().width),
            left: Math.round(row.getBoundingClientRect().left),
            width: Math.round(row.getBoundingClientRect().width),
          }
    }),
  )

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** A filter or view control: in the toolbar on a desktop, behind the Filters bottom sheet on a phone, which closes after. */
const pick = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const phone = (page.viewportSize()?.width ?? 1280) < 768
    if (!phone) return yield* click(page, selector)
    // The view switch stays in a phone's toolbar; only the filters wait in the sheet (council round 12).
    if (selector.startsWith('[data-work-view=')) return yield* click(page, selector)
    if ((yield* Effect.promise(() => page.locator('[data-work-filters-layer]').count())) === 0) yield* click(page, '[data-work-filters]')
    yield* click(page, `[data-work-filters-sheet="true"] ${selector}`)
    yield* click(page, '[data-work-filters-sheet="true"] [data-work-filters-done]')
  })

describe('web: the Workstreams panel and the thread Workstream card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'reads a numbered compact changelog on desktop and phone',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-changelog-' })
          const project = path.join(scratch, 'workbench')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* seedRepository(project)
          const { open, pageErrors } = yield* openSession('[]', { devArgs: ['--project', project] })
          const workShot = shoot({ fs, path, directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openWork(page)
            yield* pick(page, '[data-work-view="changelog"]')
            yield* seeText(page, 'ol [data-work-area="Files"]', 'Highlighted lines stay lit while you scroll')
            yield* seeText(page, 'ol [data-work-area="Files"] ol', "Copy a file's path")
            yield* seeText(page, 'ol [data-work-area="Terminal"]', 'Selecting text in the terminal copies it')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-body="compact-changelog"]').evaluate(node => getComputedStyle(node).borderTopWidth)),
              '0px',
            )
            yield* workShot(page, `work-${viewport.name}-compact-changelog.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      120_000,
    )

    it.effect(
      'the changelog day rail jumps to a day and marks the day in view, with Jump to day on a phone',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-changelog-days-' })
          const project = path.join(scratch, 'days')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* seedDays(project)
          const { open, pageErrors } = yield* openSession('[]', { devArgs: ['--project', project] })
          const workShot = shoot({ fs, path, directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const active = (page: Page, day: string | null) =>
            Effect.promise(() =>
              page.waitForFunction(
                expected => expected !== null && document.querySelector(`[data-work-day-mark="${expected}"]`)?.getAttribute('aria-current') === 'true',
                day,
                { timeout: 5_000 },
              ),
            )

          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* openWork(page)
          yield* pick(page, '[data-work-view="changelog"]')
          const rail = page.locator('[data-work-day-rail]')
          yield* waitStep({ page, step: 'the changelog day rail', locator: rail })
          const marks = rail.locator('[data-work-day-mark]')
          assert.strictEqual(yield* Effect.promise(() => marks.count()), 6, 'one mark per landed day')
          // A press jumps to that day, and the mark follows.
          yield* Effect.promise(() => marks.nth(2).click())
          const third = yield* Effect.promise(() => marks.nth(2).getAttribute('data-work-day-mark'))
          yield* active(page, third)
          // Scrolled to the end, the last day is the one in view.
          yield* Effect.promise(() =>
            page.locator('[data-work-changelog-scroller]').evaluate(scroller => {
              scroller.scrollTop = scroller.scrollHeight
            }),
          )
          const oldest = yield* Effect.promise(() => marks.last().getAttribute('data-work-day-mark'))
          yield* active(page, oldest)
          yield* workShot(page, 'work-desktop-12-day-rail.png')
          yield* Effect.promise(() => page.close())

          const phone = yield* open({ name: 'phone', width: 390, height: 844, touch: true })
          yield* openWork(phone)
          yield* pick(phone, '[data-work-view="changelog"]')
          const jump = phone.locator('[data-work-day-jump]')
          yield* waitStep({ page: phone, step: 'Jump to day on a phone', locator: jump })
          assert.isFalse(yield* Effect.promise(() => phone.locator('[data-work-day-rail]').isVisible()), 'the rail hides on a phone')
          yield* Effect.promise(() => jump.locator('[data-select-field]').click())
          yield* Effect.promise(() => phone.locator(`[data-select-option^="work-day-jump"][data-value="${oldest ?? ''}"]`).click())
          // The oldest day is the last section: the scroller stops at its end with that section in view, and the hidden
          // rail still follows the select.
          yield* Effect.promise(() =>
            phone.waitForFunction(
              expected => {
                const scroller = document.querySelector('[data-work-changelog-scroller]')
                const section = document.querySelector(`[data-work-day="${expected ?? ''}"]`)
                if (scroller === null || section === null) return false
                const box = scroller.getBoundingClientRect()
                const rect = section.getBoundingClientRect()
                return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1
              },
              oldest,
              { timeout: 5_000 },
            ),
          )
          const shown = yield* Effect.promise(() =>
            phone.evaluate(day => {
              const scroller = document.querySelector('[data-work-changelog-scroller]')
              const section = document.querySelector(`[data-work-day="${day ?? ''}"]`)
              const mark = document.querySelector(`[data-work-day-mark="${day ?? ''}"]`)
              const box = scroller?.getBoundingClientRect()
              const rect = section?.getBoundingClientRect()
              return {
                scrollerTop: box?.top ?? Number.NaN,
                scrollerBottom: box?.bottom ?? Number.NaN,
                top: rect?.top ?? Number.NaN,
                bottom: rect?.bottom ?? Number.NaN,
                current: mark?.getAttribute('aria-current') ?? null,
              }
            }, oldest),
          )
          assert.ok(
            shown.top >= shown.scrollerTop - 1 && shown.bottom <= shown.scrollerBottom + 1,
            `the chosen day's section sits in view (${String(shown.top)}..${String(shown.bottom)} in ${String(shown.scrollerTop)}..${String(shown.scrollerBottom)})`,
          )
          assert.strictEqual(shown.current, 'true', 'the hidden rail follows Jump to day on a phone')
          yield* workShot(phone, 'work-phone-12-day-jump.png')
          yield* Effect.promise(() => phone.close())
          assert.deepStrictEqual(pageErrors, [])
        }),
      120_000,
    )

    it.effect(
      'shows every item and ask by stage, the person’s asks, the board, the changelog and the thread’s card',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // A copy made without VCS metadata (a lander's, or a system gate's) has no jj repository to read, so the page
          // opens on a scratch project instead of on whatever repository the checkout happens to be.
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-work-panel-' })
          const project = path.join(scratch, 'project')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* seedRepository(project)
          const { open, pageErrors, home } = yield* openSession('[]', { devArgs: ['--project', project] })
          const at = { home, cwd: project }
          const workShot = shoot({ fs, path, directory: path.resolve(import.meta.dirname, '..', 'artifacts') })

          // A fresh installation: the panel is already there, one action away, before any thread or work file exists.
          const fresh = yield* open(viewports[0] ?? { name: 'desktop', width: 1280, height: 800 })
          yield* waitStep({ page: fresh, step: 'the plugins loaded', locator: fresh.locator('[data-plugins="loaded"]') })
          yield* pressKey(fresh, `${modKey}+k`)
          yield* fill(fresh, '#palette-input', 'Open Workstreams')
          const freshRow = fresh.locator('#palette-list [role="option"]', { hasText: 'Open Workstreams' }).first()
          yield* waitStep({ page: fresh, step: 'Open Workstreams on a fresh installation', locator: freshRow })
          yield* workShot(fresh, 'work-desktop-00-open-work.png')
          yield* pressKey(fresh, 'Escape')
          yield* Effect.promise(() => fresh.close())

          // A page wider than the old 880 px lane: the list follows the page's column, not a cap inside it.
          const wide = yield* open({ name: 'wide', width: 1600, height: 900 })
          yield* openWork(wide)
          const wideWidths = yield* Effect.promise(() =>
            wide.evaluate(() => {
              const list = document.querySelector('[data-work-body="list"]')
              const pageElement = list?.closest('[data-panel-page]')
              if (!(list instanceof HTMLElement) || !(pageElement instanceof HTMLElement)) return { list: 0, inner: 0 }
              const style = getComputedStyle(pageElement)
              return {
                list: list.getBoundingClientRect().width,
                inner: pageElement.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
              }
            }),
          )
          assert.ok(wideWidths.inner > 880, `the wide page's column passes the old cap (${String(wideWidths.inner)} px)`)
          assert.ok(
            Math.abs(wideWidths.list - wideWidths.inner) <= 1,
            `the list follows a wide page column (${String(wideWidths.list)} of ${String(wideWidths.inner)} px)`,
          )
          yield* Effect.promise(() => wide.close())

          const sticky = (yield* decodeThread(yield* notre({ ...at, args: ['threads', 'new', 'Sticky scroll headers', '--json'] }))).id
          const highlight = (yield* decodeThread(yield* notre({ ...at, args: ['threads', 'new', 'Highlighting pass', '--json'] }))).id
          const wrap = (yield* decodeThread(yield* notre({ ...at, args: ['threads', 'new', 'Wrap long lines', '--json'] }))).id
          yield* notre({ ...at, args: ['workstream', 'link', '--thread', sticky, '--nodes', '["tm000004"]', '--root', project] })
          yield* notre({ ...at, args: ['workstream', 'link', '--thread', highlight, '--nodes', '["pn000001"]', '--root', project] })
          // A second item with a thread, so a sheet's Related rows can show the way into one (council round 8).
          yield* notre({ ...at, args: ['workstream', 'link', '--thread', wrap, '--nodes', '["tm000002"]', '--root', project] })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openWork(page)
            yield* seeText(page, '[data-work-group="landed"]', 'Landed')
            // The marked `You` sits in the rail's owner slot on every viewport (council round 20).
            yield* seeText(page, '[data-work-meta-owner] [data-work-needs="decide"]', 'You')
            // The plan most rows share is named once in the page header; a group that mixes sources names every row's source
            // in a fixed slot, an ask included, and the ask then draws no bare Ask chip (council round 18).
            if (viewport.width >= 768) {
              yield* seeText(page, '[data-panel-header]', 'Worklist, 2026-12-07')
              yield* seeText(page, '[data-work-row="tm000003"] [data-work-source]', 'Highlighting')
              yield* seeText(page, '[data-work-row="ak000004"] [data-work-source]', 'Asks')
              assert.strictEqual(
                yield* Effect.promise(() => page.locator('[data-work-row="ak000004"] [data-work-kind]').count()),
                0,
                'an ask row never shows both its Ask chip and the Asks source',
              )
              // The rail's slots are fixed: the source slot starts on one line down the group.
              const sourceStarts = yield* Effect.promise(() =>
                page
                  .locator('[data-work-group="queued"] [data-work-meta-source]')
                  .evaluateAll(cells => [...new Set(cells.map(cell => Math.round(cell.getBoundingClientRect().left)))]),
              )
              assert.strictEqual(sourceStarts.length, 1, `the source column lines up (${sourceStarts.join(', ')})`)
              // Status leads, then the id, the title and its chips packed after it (council round 20).
              const gaps = yield* Effect.promise(() =>
                page.locator('[data-work-row="ak000004"]').evaluate(row => {
                  const status = row.querySelector('[data-work-row-id]')?.getBoundingClientRect()
                  const title = row.querySelector('[data-work-text]')?.getBoundingClientRect()
                  const chips = row.querySelector('[data-work-row-chips]')?.getBoundingClientRect()
                  return status === undefined || title === undefined || chips === undefined ? [-1, -1] : [title.left - status.right, chips.left - title.right]
                }),
              )
              assert.ok(
                gaps.every(gap => gap >= 0 && gap <= 24),
                `glyph, title and chips follow each other (${gaps.join(', ')} px apart)`,
              )
              // The id column is one mono key per row, every one starting on one edge.
              const idStarts = yield* Effect.promise(() =>
                page.locator('[data-work-row-id]').evaluateAll(nodes => [...new Set(nodes.map(node => Math.round(node.getBoundingClientRect().left)))]),
              )
              assert.strictEqual(idStarts.length, 1, `every id starts on one edge (${idStarts.join(', ')})`)
              // Every title starts on one line, past the glyph.
              const titleStarts = yield* Effect.promise(() =>
                page
                  .locator('[data-work-row] [data-work-text]')
                  .evaluateAll(nodes => [...new Set(nodes.map(node => Math.round(node.getBoundingClientRect().left)).filter(left => left > 0))]),
              )
              assert.strictEqual(titleStarts.length, 1, `every title starts on one edge (${titleStarts.join(', ')})`)
              // The rail is one fixed width on every row (council round 20); an empty slot stays empty, no tile, no dash.
              const metaWidths = yield* Effect.promise(() =>
                page
                  .locator('[data-work-group]')
                  .evaluateAll(groups =>
                    groups.map(
                      group =>
                        [...group.querySelectorAll('[data-work-row-meta]')].reduce(
                          (widths, node) => widths.add(Math.round(node.getBoundingClientRect().width)),
                          new Set<number>(),
                        ).size,
                    ),
                  ),
              )
              assert.ok(
                metaWidths.every(count => count <= 1),
                `every group's meta column is one width (${metaWidths.join(', ')})`,
              )
              const railWidths = yield* Effect.promise(() =>
                page.locator('[data-work-row-meta]').evaluateAll(nodes => [...new Set(nodes.map(node => Math.round(node.getBoundingClientRect().width)))]),
              )
              assert.strictEqual(railWidths.length, 1, `every row's rail is one width (${railWidths.join(', ')})`)
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-owner-empty]').count()), 0, 'no row draws an empty owner tile')
              // The group header is flat (council round 19): an opaque surface for sticky, muted text no heavier than its rows.
              const head = yield* Effect.promise(() =>
                page.locator('[data-work-group-head="queued"]').evaluate(node => {
                  const style = getComputedStyle(node)
                  const rowStyle = getComputedStyle(document.querySelector('[data-work-row] [data-work-text]') ?? node)
                  return {
                    surface: style.backgroundColor,
                    weight: Number(style.fontWeight),
                    rowWeight: Number(rowStyle.fontWeight),
                    color: style.color,
                    rowColor: rowStyle.color,
                  }
                }),
              )
              assert.notStrictEqual(head.surface, 'rgba(0, 0, 0, 0)', 'the sticky group header is opaque')
              assert.ok(head.weight <= head.rowWeight, `the header is no heavier than its rows (${String(head.weight)} vs ${String(head.rowWeight)})`)
              assert.notStrictEqual(head.color, head.rowColor, 'the header text is muted against its rows')
              // The list fills the page's column: the one width handle owns the page width, so no inner lane cap
              // narrows the rows behind it (the page column is the only limit).
              const listWidths = yield* Effect.promise(() =>
                page.evaluate(() => {
                  const list = document.querySelector('[data-work-body="list"]')
                  const pageElement = list?.closest('[data-panel-page]')
                  if (!(list instanceof HTMLElement) || !(pageElement instanceof HTMLElement)) return { list: 0, inner: 0 }
                  const style = getComputedStyle(pageElement)
                  return {
                    list: list.getBoundingClientRect().width,
                    inner: pageElement.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
                  }
                }),
              )
              assert.ok(
                Math.abs(listWidths.list - listWidths.inner) <= 1,
                `the list fills the page column (${String(listWidths.list)} of ${String(listWidths.inner)} px)`,
              )
              // Every row's meta column (owner, age) ends on one right edge: one scan line down the list.
              const metaEdges = yield* Effect.promise(() =>
                page
                  .locator('[data-work-row-meta]')
                  .evaluateAll(nodes => [...new Set(nodes.map(node => Math.round(node.getBoundingClientRect().right)).filter(right => right > 0))]),
              )
              assert.strictEqual(metaEdges.length, 1, `every meta column ends on one edge (${metaEdges.join(', ')})`)
              // The thread holding a row is its owner: its mark and its name in the owner column (council round 11).
              yield* seeAttached(page, '[data-work-row="tm000004"] [data-work-owner] [data-work-avatar]')
            }
            // A landed row carries its commit's age; the seed's commits are minutes old at most, however slow the host.
            yield* seeAttached(page, '[data-work-row="tm000001"] [data-work-age]')
            const landedAge = yield* Effect.promise(() => page.locator('[data-work-row="tm000001"] [data-work-age]').innerText())
            assert.match(landedAge, /^(now|\d+m)$/u, `a landed row says its commit's age (${landedAge})`)
            // A rank shows only in a group whose rows all count in one plan, so no bare `#4` repeats (council round 19).
            const places = yield* Effect.promise(() =>
              page.locator('[data-work-group="queued"] [data-work-place]').evaluateAll(nodes => nodes.map(node => node.textContent ?? '')),
            )
            assert.strictEqual(new Set(places).size, places.length, `no queued rank repeats (${places.join(', ')})`)
            // Every row is one height on every viewport, a phone's 44 px target included (council round 20).
            const rowHeights = yield* Effect.promise(() =>
              page.locator('[data-work-row]').evaluateAll(nodes => [...new Set(nodes.map(node => Math.round(node.getBoundingClientRect().height)))]),
            )
            assert.deepStrictEqual(rowHeights, [viewport.width >= 768 ? 36 : 44], `every row is one height (${rowHeights.join(', ')})`)
            if (viewport.width < 768) {
              // A phone cuts a title only where something stands in its way: a filled rail slot, or the row's own end.
              const unused = yield* Effect.promise(() =>
                page.locator('[data-work-row]').evaluateAll(rows =>
                  rows.flatMap(row => {
                    const text = row.querySelector('[data-work-text]')
                    if (text === null || text.scrollWidth <= text.clientWidth) return []
                    const end = row.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(row).paddingRight)
                    const filled = [...row.querySelectorAll('[data-work-row-meta] > :not(:empty)')].map(slot => slot.getBoundingClientRect())
                    const next = Math.min(end, ...filled.filter(slot => slot.width > 0).map(slot => slot.left))
                    return [Math.round(next - text.getBoundingClientRect().right)]
                  }),
                ),
              )
              assert.isAbove(unused.length, 0, 'the seed has titles longer than a phone row')
              assert.isAtMost(Math.max(...unused), 24, `a cut title uses its row's free width (${unused.join(', ')} px left)`)
            }
            const rankEdges = yield* Effect.promise(() =>
              page.locator('[data-work-group="queued"] [data-work-row]').evaluateAll(rows =>
                rows.map(row => {
                  const cell = row.querySelector('[data-work-meta-age]')?.getBoundingClientRect().right ?? 0
                  return Math.round(row.getBoundingClientRect().right - cell)
                }),
              ),
            )
            assert.strictEqual(new Set(rankEdges).size, 1, `the rank column lines up down the group (${[...new Set(rankEdges)].join(', ')})`)
            // The group ends on its Show N more as its last row, inside the group's list (council round 16).
            yield* seeText(page, '[data-work-group="queued"] ul > li:last-child [data-work-more="queued"]', 'more')
            // The Filter field is as tall as the control beside it: the view switch on a desktop, the Filters button on a phone.
            const heights = yield* Effect.promise(() =>
              page.evaluate(phone => {
                const search = document.querySelector('[data-work-search]')
                const beside = phone ? document.querySelector('[data-work-filters]') : document.querySelector('[data-work-view="list"]')?.parentElement
                return [search?.getBoundingClientRect().height ?? 0, beside?.getBoundingClientRect().height ?? -1]
              }, viewport.width < 768),
            )
            assert.strictEqual(heights[0], heights[1], `the Filter field matches the control beside it (${heights.join(' vs ')})`)
            if (viewport.width < 768) {
              // A phone keeps its controls on one row: the Filter field and the Filters button (council round 10).
              const rows = yield* Effect.promise(() =>
                page.evaluate(() => {
                  const search = document.querySelector('[data-work-search]')?.getBoundingClientRect()
                  const button = document.querySelector('[data-work-filters]')?.getBoundingClientRect()
                  return search === undefined || button === undefined ? -1 : Math.abs(search.top - button.top)
                }),
              )
              assert.strictEqual(rows, 0, 'the Filter field and the Filters button share one row')
            }
            yield* seeAttached(page, '[data-work-row="tm000002"][data-work-stage="built"]')
            yield* seeAttached(page, '[data-work-row="tm000004"][data-work-stage="in-progress"]')
            // A ledger line reads `**PARTIAL** Images reach … (B2) — queue C; no workspace — …`: the row shows its words
            // and never the author's status beside the stage; its `(B2)` tag is a chip in the rail (council round 20).
            yield* seeText(page, '[data-work-row="n3khr430"] [data-work-text]', 'Images reach Claude Code and Codex turns')
            yield* seeText(page, '[data-work-row="n3khr430"] [data-work-meta-tag] [data-work-tag="B2"]', 'B2')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-row="n3khr430"] [data-work-status]').innerText()),
              '',
              'no row repeats the author status',
            )
            const raw = yield* Effect.promise(() => page.locator('[data-work-list]').innerText())
            assert.notInclude(raw, '**', 'no row shows the Markdown it was written in')
            assert.notInclude(raw, 'Not started', 'no row repeats the author status')
            yield* workShot(page, `work-${viewport.name}-01-list.png`)

            // The sheet overlays the list: the rows keep their x and width, so opening an item moves nothing under it.
            const beforeSheet = yield* rowGeometry(page)
            yield* click(page, '[data-work-row="n3khr430"]')
            yield* seeAttached(page, '[data-work-detail="n3khr430"]')
            // The sheet keeps only the properties that have a value, and its note drops the title it repeats.
            yield* seeText(page, '[data-work-detail="n3khr430"] [data-work-fact="stage"]', 'Queued')
            // The plumbing folds under Details at the sheet's end (council round 19); open it to read it.
            // Activity fills in above Details once its own read answers and pushes Details down: a click aimed before that lands on Activity.
            yield* seeAttached(page, '[data-work-detail="n3khr430"] [data-work-activity-section][aria-busy="false"]')
            yield* click(page, '[data-work-detail="n3khr430"] [data-work-section-toggle="details"]')
            yield* seeAttached(page, '[data-work-detail="n3khr430"] [data-work-details]')
            // The page header already names the plan, so the sheet does not repeat it as a row.
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-detail="n3khr430"] [data-work-fact="plan"]').count()),
              0,
              'no Plan row when the header names the plan',
            )
            // The id is a copyable property in the strip, never the header (council round 18); the kind's glyph heads the title.
            yield* seeText(page, '[data-work-detail="n3khr430"] [data-work-fact="id"]', 'n3khr430')
            yield* seeAttached(page, '[data-work-detail="n3khr430"] [data-work-detail-kind="item"]')
            yield* seeAttached(page, '[data-work-detail="n3khr430"] [data-work-props] [data-work-fact="stage"]')
            // An unheld, undated item leaves Owner and Age out of its strip: no dash, no clock (council round 16).
            assert.strictEqual(
              yield* Effect.promise(() =>
                page.locator('[data-work-detail="n3khr430"] [data-work-fact="owner"], [data-work-detail="n3khr430"] [data-work-fact="age"]').count(),
              ),
              0,
            )
            // The properties are one aligned label and value list: every value starts on one line (council round 18).
            const valueStarts = yield* Effect.promise(() =>
              page
                .locator('[data-work-detail="n3khr430"] [data-work-details] [data-work-fact]')
                .evaluateAll(nodes => new Set(nodes.map(node => Math.round(node.getBoundingClientRect().left))).size),
            )
            assert.strictEqual(valueStarts, 1, `the property values align (${String(valueStarts)} starts)`)
            // The title is one step larger than before (xl, 22 px).
            const titleSize = yield* Effect.promise(() =>
              page.locator('[data-work-detail-title]').evaluate(node => parseFloat(getComputedStyle(node).fontSize)),
            )
            assert.strictEqual(titleSize, 22, 'the sheet title is the xl step')
            // Related rows fill the sheet with the plan it belongs to, at most three, each title given the row's full width
            // (council round 8: a 370 px sheet cut every title) and a way into the item's thread when it has one.
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-detail="n3khr430"] [data-work-related]').count()),
              3,
              'three related rows of the same plan',
            )
            // A Related title wraps to two lines at most, never cut mid-word (council round 17), under a head that counts it.
            const tall = yield* Effect.promise(() =>
              page
                .locator('[data-work-detail="n3khr430"] [data-work-related-title]')
                .evaluateAll(nodes => nodes.filter(node => node.getBoundingClientRect().height > 44).length),
            )
            assert.strictEqual(tall, 0, 'every related title keeps to two lines')
            yield* seeText(page, '[data-work-detail="n3khr430"] [data-work-section-toggle="related"]', 'Related3')
            // The sheet is a docked pane the body's full height, never a card that stops partway (council round 13).
            const sheetGap = yield* Effect.promise(() =>
              page.locator('[data-work-sheet="true"]').evaluate(sheet => {
                const body = sheet.parentElement?.parentElement?.getBoundingClientRect()
                return body === undefined ? -1 : Math.round(body.bottom - sheet.getBoundingClientRect().bottom)
              }),
            )
            assert.ok(sheetGap >= 0 && sheetGap <= 1, `the sheet runs to the body's foot (${String(sheetGap)} px short)`)
            // No property value is cut (council round 12): each is whole, wrapping when long, after its icon.
            const cutProps = yield* Effect.promise(() =>
              page
                .locator('[data-work-detail="n3khr430"] [data-work-props] [data-work-fact-text]')
                .evaluateAll(nodes =>
                  nodes
                    .filter(node => getComputedStyle(node).textOverflow === 'ellipsis' || node.scrollWidth > node.clientWidth + 1)
                    .map(node => node.textContent),
                ),
            )
            assert.deepStrictEqual(cutProps, [], 'no property value is truncated')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-detail="n3khr430"] [data-work-fact="source"] [data-work-fact-text]').innerText()),
              'Worklist, 2026-12-07',
              'the source is its whole title',
            )
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-detail="n3khr430"] [data-work-fact="commits"]').count()),
              0,
              'no em dash row for a property the item lacks',
            )
            // The ledger line's own words without its title: past the shorthand's 80 characters they are prose, so they read as
            // the description and not as a quiet Ledger property.
            yield* seeText(page, '[data-work-detail="n3khr430"] [data-work-detail-body]', 'queue C; no workspace')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-detail="n3khr430"] [data-work-fact="ledger"]').count()),
              0,
              'a long line is not a Ledger property',
            )
            if (viewport.width >= 768) {
              // Opening the sheet never pushes or narrows the rows: the same box before and after.
              const afterSheet = yield* rowGeometry(page)
              assert.deepStrictEqual(afterSheet, beforeSheet, 'the rows keep their x and width under the open sheet')
              // The Stage property reads on one 32 px line of the label and value list (council round 18).
              const stageHeight = yield* Effect.promise(() =>
                page.locator('[data-work-detail="n3khr430"] [data-work-prop="stage"]').evaluate(node => Math.round(node.getBoundingClientRect().height)),
              )
              assert.ok(stageHeight <= 34, `Stage reads on one line (${String(stageHeight)} px)`)
            }
            // The capture shows the sheet as a person first sees it: Details folded at its end.
            yield* click(page, '[data-work-detail="n3khr430"] [data-work-section-toggle="details"]')
            yield* waitStep({ page, step: 'Details folded', locator: page.locator('[data-work-details]'), state: 'detached' })
            yield* workShot(page, `work-${viewport.name}-02-peek.png`)
            yield* pressKey(page, 'j')
            yield* seeAttached(page, '[data-work-detail="p5b6ng1z"]')
            // j hands the focus to the row it stepped to; Escape is that row's key, so it waits for the focus to land.
            yield* waitStep({ page, step: 'j focused the next row', locator: page.locator('[data-work-row="p5b6ng1z"]:focus') })
            yield* pressKey(page, 'Escape')
            yield* waitStep({ page, step: 'the peek closed', locator: page.locator('[data-work-row="p5b6ng1z"][data-caret="true"]') })
            yield* waitStep({ page, step: 'the sheet left', locator: page.locator('[data-work-detail]'), state: 'detached' })

            // A Related row whose item has a thread offers the way into it, beside the stage it sits at.
            yield* click(page, '[data-work-row="tm000004"]')
            yield* seeAttached(page, '[data-work-detail="tm000004"] [data-work-related-thread]')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-work-detail="tm000004"] [data-work-related-thread]').first().getAttribute('data-tip')),
              'Open in thread',
            )
            yield* pressKey(page, 'Escape')
            yield* waitStep({ page, step: 'the related sheet closed', locator: page.locator('[data-work-detail]'), state: 'detached' })

            if (viewport.width < 768) {
              // The list reads from its top behind the scrim: Queued's rows show under its header.
              yield* Effect.promise(() => page.locator('[data-work-list]').evaluate(list => list.parentElement?.scrollTo({ top: 0 })))
              // The Filters row is no taller than the view switch beside it (council round 14).
              const toolbar = yield* Effect.promise(() =>
                page.evaluate(() => [
                  document.querySelector('[data-work-filters]')?.getBoundingClientRect().height ?? 999,
                  document.querySelector('[data-work-views]')?.getBoundingClientRect().height ?? 0,
                ]),
              )
              assert.ok((toolbar[0] ?? 999) <= (toolbar[1] ?? 0), `Filters is no taller than the view switch (${toolbar.join(' vs ')})`)
              // One filter control (council round 16): the filter button sits inside the Filter field's end, no second button.
              const inside = yield* Effect.promise(() =>
                page.evaluate(() => {
                  const field = document.querySelector('[data-work-search]')?.getBoundingClientRect()
                  const buttons = [...document.querySelectorAll('[data-work-filters]')].filter(node => node.getBoundingClientRect().width > 0)
                  const button = buttons[0]?.getBoundingClientRect()
                  return field === undefined || button === undefined
                    ? { count: buttons.length, within: false }
                    : {
                        count: buttons.length,
                        within:
                          button.left >= field.left && button.right <= field.right + 1 && button.top >= field.top - 1 && button.bottom <= field.bottom + 1,
                      }
                }),
              )
              assert.deepStrictEqual(inside, { count: 1, within: true }, 'one filter button, inside the Filter field')
              yield* click(page, '[data-work-filters]')
              // The sheet is a native dialog, put in the page first and shown after: until then its rows measure 0 px.
              yield* waitStep({ page, step: 'the Filters sheet is shown', locator: page.locator('[data-work-needs-row]') })
              // The whole Needs you row is the switch's target.
              const needsRow = yield* Effect.promise(() => page.locator('[data-work-needs-row]').evaluate(node => node.getBoundingClientRect().height))
              assert.ok(needsRow >= 44, `the Needs you row is a 44 px target (${String(needsRow)} px)`)
              // Refresh is a verb, not a filter (council round 15): the sheet holds none.
              assert.strictEqual(
                yield* Effect.promise(() => page.locator('[data-work-filters-sheet="true"]', { hasText: 'Refresh' }).count()),
                0,
                'the Filters sheet has no Refresh',
              )
              // Done is a quiet text button, not a filled primary one (council round 16).
              const doneFill = yield* Effect.promise(() => page.locator('[data-work-filters-done]').evaluate(node => getComputedStyle(node).backgroundColor))
              assert.strictEqual(doneFill, 'rgba(0, 0, 0, 0)', 'Done has no fill')
              yield* workShot(page, `work-${viewport.name}-07-filters.png`)
              yield* click(page, '[data-work-filters-done]')
              // The phone header's `…` holds Refresh.
              yield* click(page, '[data-work-header-more]')
              yield* seeText(page, '[data-work-header-menu] [data-work-menu-action="refresh"]', 'Refresh')
              yield* workShot(page, `work-${viewport.name}-11-header-menu.png`)
              yield* click(page, '[data-work-header-menu] [data-work-menu-action="refresh"]')
              yield* waitStep({ page, step: 'the header menu closed', locator: page.locator('[data-work-header-menu]'), state: 'detached' })
              yield* waitStep({ page, step: 'the list read again', locator: page.locator('[id^="work-panel"][aria-busy="false"]'), state: 'attached' })
              yield* click(page, '[data-work-filters]')
              yield* seeAttached(page, '[data-work-filters-sheet="true"] [data-work-needs-filter]')
            }
            yield* pick(page, '[data-work-needs-filter]')
            // A decided ask waits on its build and a landed ask is done: Needs you keeps the answered ask the person owns.
            yield* waitStep({ page, step: 'the decided ask left Needs you', locator: page.locator('[data-work-row="ak000002"]'), state: 'detached' })
            yield* waitStep({ page, step: 'the landed ask left Needs you', locator: page.locator('[data-work-row="ak000001"]'), state: 'detached' })
            yield* seeAttached(page, '[data-work-row="ak000003"]')
            // An active filter: the Needs you toggle pressed on a desktop, the Filters button's count on a phone.
            if (viewport.width < 768) yield* seeText(page, '[data-work-filters-count]', '1')
            yield* workShot(page, `work-${viewport.name}-09-filtered.png`)
            yield* pick(page, '[data-work-needs-filter]')
            // A landed ask keeps its Close in its peek, outside Needs you.
            yield* click(page, '[data-work-row="ak000001"]')
            yield* seeAttached(page, '[data-work-detail="ak000001"] [data-work-footer-action="close-ask"]')
            yield* seeText(page, '[data-work-detail="ak000001"] [data-work-on-trunk="true"]', 'on trunk')
            // The header never repeats the footer's verbs (council round 11): Close and Decline are words in the footer only.
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-detail="ak000001"] [data-work-action="close-ask"]').count()), 0)
            assert.isTrue(yield* Effect.promise(() => page.locator('[data-work-actions="footer"] [data-work-footer-action="close-ask"]').isVisible()))
            // Close ask and Decline share the footer's width: full-width targets.
            const footerWidths = yield* Effect.promise(() =>
              page
                .locator('[data-work-actions="footer"] [data-work-footer-action]')
                .evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width))),
            )
            assert.ok(Math.abs((footerWidths[0] ?? 0) - (footerWidths[1] ?? -9)) <= 1, `the footer's verbs share its width (${footerWidths.join(', ')})`)
            // Each verb takes the tap over its whole width: the shell's New button never lies over the last one.
            const covered = yield* Effect.promise(() =>
              page.locator('[data-work-actions="footer"] [data-work-footer-action]').evaluateAll(nodes =>
                nodes.flatMap(node => {
                  const box = node.getBoundingClientRect()
                  const hit = document.elementFromPoint(box.right - 6, box.top + box.height / 2)
                  return hit !== null && node.contains(hit) ? [] : [`${node.textContent ?? ''} under ${hit?.id ?? 'nothing'}`]
                }),
              ),
            )
            assert.deepStrictEqual(covered, [], "nothing covers the footer's verbs")
            // The sheet is one scrolling surface (council round 14): scrolled to its end, the last section ends above the
            // sticky footer, never under it.
            const underFooter = yield* Effect.promise(() =>
              page.locator('[data-work-detail="ak000001"]').evaluate(sheet => {
                sheet.scrollTop = sheet.scrollHeight
                const footer = sheet.querySelector('[data-work-actions="footer"]')?.getBoundingClientRect()
                const last = sheet.querySelector('[data-work-activity-section]')?.getBoundingClientRect()
                return footer === undefined || last === undefined ? 999 : last.bottom - footer.top
              }),
            )
            assert.ok(underFooter <= 0, `the last section ends above the footer (${String(underFooter)} px under it)`)
            yield* Effect.promise(() => page.locator('[data-work-detail="ak000001"]').evaluate(sheet => sheet.scrollTo({ top: 0 })))
            yield* workShot(page, `work-${viewport.name}-03-needs-you.png`)
            // A phone's peek leaves by its labelled Back; a desktop's by its ×.
            yield* click(page, viewport.width >= 768 ? '[data-work-action="close-detail"] button' : '[data-work-action="back"]')
            if (viewport.width < 768) yield* waitStep({ page, step: 'New is back once the sheet closed', locator: page.locator('#phone-nav-new') })

            if (viewport.width >= 768) {
              yield* click(page, '[data-work-view="board"]')
              yield* seeAttached(page, '[data-work-column="built"] [data-work-card="tm000002"]')
              // Lanes sit on the page: the board's body draws no frame of its own (council round 14).
              const frame = yield* Effect.promise(() =>
                page.locator('[data-work-board]').evaluate(board => {
                  const body = board.closest('[data-work-board]')?.parentElement?.parentElement?.parentElement
                  return body === null || body === undefined ? 'missing' : getComputedStyle(body).borderTopWidth
                }),
              )
              assert.strictEqual(frame, '0px', 'the board body has no border around its lanes')
              // A lane says what it waits on in one muted line under its name, and in its menu's tip.
              yield* seeText(page, '[data-work-lane-sub="built"]', 'waits on the land')
              assert.strictEqual(
                yield* Effect.promise(() => page.locator('[data-work-lane-menu-button="built"]').getAttribute('data-tip')),
                'waits on the land',
              )
              // A card's state is folded into its kind chip, the list's own language (council round 11).
              yield* seeText(page, '[data-work-card="ak000002"] [data-work-kind]', 'decided')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-card="tm000002"] [data-work-kind]').count()), 0)
              // The owner slot holds a real identity tile, or nothing.
              const blankOwners = yield* Effect.promise(() =>
                page.locator('[data-work-card-owner]').evaluateAll(nodes => nodes.filter(node => node.childElementCount === 0).length),
              )
              assert.strictEqual(blankOwners, 0, 'no card draws an empty owner slot')
              // A lane scrolls: no in-lane Show N more, and a long lane says how many cards wait below (council round 19).
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-board] [data-work-more]').count()), 0)
              yield* seeText(page, '[data-work-column="queued"] > [data-work-lane-rest]', 'more below')
              // Card titles keep to two lines (council round 19).
              const tallTitles = yield* Effect.promise(() =>
                page
                  .locator('[data-work-card] [data-work-text]')
                  .evaluateAll(nodes => nodes.filter(node => node.scrollHeight > node.clientHeight + 2 && node.getBoundingClientRect().height > 48).length),
              )
              assert.strictEqual(tallTitles, 0, 'no card title runs past two lines')
              // A lane the right edge cuts fades out over 24 px, instead of ending as a clipped card.
              yield* seeAttached(page, '[data-work-board-fade]')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-board-fade]').evaluate(node => getComputedStyle(node).width)), '24px')
              // One card anatomy in one order, top line, title, then a chip row only when the card has a chip, so a
              // card's height follows its content (council round 13).
              const anatomy = yield* Effect.promise(() =>
                page
                  .locator('[data-work-card]')
                  .evaluateAll(nodes =>
                    nodes
                      .map(node =>
                        [...node.children]
                          .map(child =>
                            child.hasAttribute('data-work-card-top')
                              ? child.querySelector('[data-work-card-id]') === null
                                ? 'top-no-id'
                                : 'top'
                              : child.hasAttribute('data-work-text')
                                ? 'title'
                                : child.hasAttribute('data-work-card-meta')
                                  ? 'chips'
                                  : '?',
                          )
                          .join(' '),
                      )
                      .filter(order => order !== 'top title chips' && order !== 'top title'),
                  ),
              )
              assert.deepStrictEqual(anatomy, [], 'every card reads its id and source, its title, then its chips')
              // The title is the card's heaviest line.
              const weights = yield* Effect.promise(() =>
                page
                  .locator('[data-work-card]')
                  .first()
                  .evaluate(card => [
                    Number(getComputedStyle(card.querySelector('[data-work-text]') ?? card).fontWeight),
                    Number(getComputedStyle(card.querySelector('[data-work-card-source]') ?? card).fontWeight),
                  ]),
              )
              assert.ok((weights[0] ?? 0) > (weights[1] ?? 0), `the title outweighs the meta line (${weights.join(' vs ')})`)
              const emptyChipRows = yield* Effect.promise(() =>
                page.locator('[data-work-card-meta]').evaluateAll(nodes => nodes.filter(node => node.childElementCount === 0).length),
              )
              assert.strictEqual(emptyChipRows, 0, 'no card draws an empty chip row')
              // The last lane (Closed's strip) ends clear of the 24 px edge fade once the board is scrolled to its end.
              const closedClear = yield* Effect.promise(() =>
                page.locator('[data-work-board]').evaluate(board => {
                  board.scrollLeft = board.scrollWidth
                  const closed = board.querySelector('[data-work-column="closed"]')?.getBoundingClientRect()
                  const frame = board.getBoundingClientRect()
                  return closed === undefined ? -1 : Math.round(frame.right - closed.right)
                }),
              )
              assert.ok(closedClear >= 16, `the Closed strip ends clear of the edge fade (${String(closedClear)} px)`)
              yield* Effect.promise(() => page.locator('[data-work-board]').evaluate(board => board.scrollTo({ left: 0 })))
              // A card's source is its short name, whole, with the full title in its tip, as quiet neutral text: colour is
              // for state chips only (council round 18). The queued card's rank sits on the meta line.
              const sources = yield* Effect.promise(() =>
                page.locator('[data-work-card-source]').evaluateAll(nodes =>
                  nodes.map(node => ({
                    cut: node.scrollWidth > node.clientWidth + 1,
                    title: node.getAttribute('data-tip') ?? '',
                    color: getComputedStyle(node).color,
                  })),
                ),
              )
              assert.deepStrictEqual(
                sources.filter(each => each.cut).map(each => each.title),
                [],
                'no source label is cut',
              )
              assert.strictEqual(new Set(sources.map(each => each.color)).size, 1, 'every source reads in one quiet neutral tone')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-card] [data-work-place]').count()), 0, 'no rank on a card')
              // A lane with no item folds to a narrow header strip that keeps its name and count.
              yield* seeAttached(page, '[data-work-column="closed"][data-work-column-empty="true"]')
              yield* workShot(page, `work-${viewport.name}-04-board.png`)
              // A lane's menu holds what the lane waits on and its verbs.
              yield* click(page, '[data-work-lane-menu-button="built"]')
              yield* seeText(page, '[data-work-lane-hint="built"]', 'waits on the land')
              yield* workShot(page, `work-${viewport.name}-10-lane-menu.png`)
              yield* pressKey(page, 'Escape')
              yield* waitStep({ page, step: 'the lane menu closed', locator: page.locator('[data-work-lane-menu]'), state: 'detached' })
              // The lane's end: the Queued lane's cards scrolled to their last one; the hint and the fade go there.
              const laneRest = page.locator('[data-work-column="queued"] > [data-work-lane-rest]')
              const scrolled = yield* Effect.promise(() =>
                page.locator('[data-work-column="queued"] [data-work-cards]').evaluate(cards => {
                  cards.scrollTop = cards.scrollHeight
                  return cards.scrollTop
                }),
              )
              assert.ok(scrolled > 0, `the Queued lane scrolls to its end (${String(scrolled)} px)`)
              const lastCard = page.locator('[data-work-column="queued"] [data-work-card]').last()
              yield* waitStep({ page, step: 'the lane shows its last card', locator: lastCard })
              yield* waitStep({ page, step: 'the lane end drops its hint', locator: laneRest, state: 'detached' })
              yield* workShot(page, `work-${viewport.name}-08-board-lane-end.png`)
            } else {
              // A phone reaches the board too, as lanes that scroll sideways.
              yield* pick(page, '[data-work-view="board"]')
              yield* seeAttached(page, '[data-work-column="queued"]')
              yield* seeAttached(page, '[data-work-board-fade]')
              // A lane snaps to the viewport, so the first one is whole on screen and no card's state is cut.
              const overflow = yield* Effect.promise(() =>
                page.locator('[data-work-column="queued"]').evaluate(node => node.getBoundingClientRect().right - window.innerWidth),
              )
              assert.ok(overflow <= 0, `the first lane fits the phone (${String(overflow)} px past the edge)`)
              // The lane says where it sits (its name and dots), and more of the next lane shows past it.
              assert.isTrue(yield* Effect.promise(() => page.locator('[data-work-column="queued"] [data-work-lane-dots="1"]').isVisible()))
              const nextShown = yield* Effect.promise(() =>
                page.locator('[data-work-column="in-progress"]').evaluate(node => window.innerWidth - node.getBoundingClientRect().left),
              )
              assert.ok(nextShown >= 96, `the next lane shows ${String(nextShown)} px, enough for its name`)
              // The next lane's name reads whole: never ellipsized, and clear of the 24 px edge fade (council round 16).
              const nextName = yield* Effect.promise(() =>
                page.locator('[data-work-column="in-progress"] h2 > span:nth-child(2)').evaluate(node => ({
                  cut: node.scrollWidth > node.clientWidth + 1,
                  clear: Math.round(window.innerWidth - 24 - node.getBoundingClientRect().right),
                })),
              )
              assert.isFalse(nextName.cut, 'the peeking lane’s name is not ellipsized')
              assert.ok(nextName.clear >= 0, `the peeking lane's name clears the fade (${String(nextName.clear)} px)`)
              // Each lane dot is a 44 px tall target that scrolls to its lane.
              const dotHeights = yield* Effect.promise(() =>
                page
                  .locator('[data-work-column="queued"] [data-work-lane-dot]')
                  .evaluateAll(nodes => [...new Set(nodes.map(node => Math.round(node.getBoundingClientRect().height)))]),
              )
              assert.deepStrictEqual(dotHeights, [44], 'every lane dot is a 44 px target')
              yield* workShot(page, `work-${viewport.name}-04-board.png`)
              yield* pick(page, '[data-work-view="list"]')
            }

            yield* pick(page, '[data-work-view="changelog"]')
            yield* seeText(page, '[data-work-changelog]', 'Highlighted lines stay lit while you scroll')
            yield* seeText(page, '[data-work-changelog]', "Copy a file's path")
            // The revision lines are off by default: the numbered list groups landed lines by area.
            yield* seeAttached(page, '[data-work-changelog-revs="false"]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-entry]').count()), 0, 'the compact changelog draws no revision entry')
            yield* pick(page, '[data-work-revs]')
            yield* Effect.promise(() => page.locator('[data-work-entry]').first().waitFor({ state: 'attached', timeout: 15_000 }))
            yield* workShot(page, `work-${viewport.name}-05-changelog.png`)
            yield* pick(page, '[data-work-view="list"]')

            // Both threads are drafts (nothing sent yet), folded in the list: the palette finds a thread by its title.
            yield* pressKey(page, `${modKey}+k`)
            yield* fill(page, '#palette-input', 'Highlighting pass')
            const threadRow = page.locator('#palette-list [role="option"]', { hasText: 'Highlighting pass' }).first()
            yield* waitStep({ page, step: 'the thread in the palette', locator: threadRow })
            yield* Effect.promise(() => threadRow.click())
            yield* seeText(page, '#thread-title', 'Highlighting pass')
            const panel = `[data-thread-panel="${highlight}"]`
            const phone = viewport.width < 768
            if (phone) {
              yield* workShot(page, `work-${viewport.name}-06-thread.png`)
              yield* openStatus(page, panel)
              yield* click(page, `${panel} [data-part="context-strip"] button`)
            }
            const context = phone ? '[data-part="context-sheet"]' : `${panel} [data-part="context-column"]`
            const card = page.locator(`${context} [data-context-card="workstream.work"]`)
            yield* waitStep({ page, step: 'the Work card', locator: card, state: 'visible' })
            yield* Effect.promise(async () => {
              const head = card.locator('[data-part="context-card-head"]')
              if ((await head.getAttribute('aria-expanded')) === 'false') await head.click()
              const row = card.locator('[data-part="context-row"]', { hasText: 'Sticky scroll headers' })
              await expect(row).toBeVisible()
              await row.scrollIntoViewIfNeeded()
              await expect(row).toBeInViewport({ ratio: 0.95 })
            })
            yield* workShot(page, `work-${viewport.name}-06-card.png`)
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      300_000,
    )
  })
})
