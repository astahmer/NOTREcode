import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  desktop,
  fill,
  listOption,
  notreCli,
  openRowMenu,
  openSession,
  openSettings,
  openThreads,
  pairedTools,
  phone,
  platform,
  press,
  pressKey,
  seeAttached,
  seeText,
  seeVisible,
  settingsTab,
  type Viewport,
  waitStep,
  webmcpBrowser,
} from '@notrecode/web-testing'
import { panelsOf, stateOf } from './all-kinds-session.ts'

/**
 * The sizes and colours of views whose content is checked in the test process (`turn-land`, `page-actions`,
 * `thread-row-purge`, `fleet-hosts-manage`, `zen`, `dock-r33`, `web-fork-sync` and the launcher's `badges`): only a real
 * browser lays them out. One session holds them all: the review card's boxes stay inside the card at 1280 and 390 px, the
 * launcher's count keeps its light digits, a layout menu at the bottom edge stays inside the window, zen's exit is a 44 px
 * target, and on a phone the turn's Land, the purge question and Forget are 44 px targets inside the screen and the fork
 * card fits it. A width shows the thread's context column or its one-line strip, never both, a fact's label sits on its
 * value's baseline, and a card's places menu opens in the top layer, every row whole and on top: the card and the column
 * clipped its left half while it hung off the chevron in place. The Landing card is the one whose action still has places.
 */

const landScript = [{ text: ['Hi.'] }, { text: ['Done: the app is ready.'] }]

/** A turn that writes a file, held for approval, then for review. */
const reviewScript = [{ toolCalls: [{ name: 'demo_write', params: { text: 'Notes' } }] }, { text: ['Wrote the notes.'] }]

/** A real JJ repository with `main` on its base and an empty working copy above it. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-view-boxes-' })
  // A thread workspace defaults to the sibling `<project>-threads`, outside this scoped directory.
  yield* Effect.addFinalizer(() => fs.remove(`${project}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* fs.writeFileString(path.join(project, 'README.md'), 'base\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const identity = ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgsign=false']
    const code = yield* spawner.exitCode(ChildProcess.make('git', [...identity, ...args], { cwd, stdin: 'ignore' }))
    assert.strictEqual(Number(code), 0, `git ${args.join(' ')}`)
  })

/** A checkout one long-titled revision behind its upstream: what the Fork card draws on a phone. */
const makeFork = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-view-boxes-fork-' })
  const upstream = path.join(root, 'upstream')
  const checkout = path.join(root, 'notrecode')
  yield* fs.makeDirectory(upstream)
  yield* git(upstream, 'init', '--quiet', '--initial-branch=main')
  yield* git(upstream, 'commit', '--quiet', '--allow-empty', '-m', 'chore: first revision')
  yield* git(root, 'clone', '--quiet', '--bare', upstream, path.join(root, 'fork.git'))
  yield* git(root, 'clone', '--quiet', path.join(root, 'fork.git'), checkout)
  yield* git(upstream, 'commit', '--quiet', '--allow-empty', '-m', 'feat(web): tab hovercards under the tab, only when the title is cut')
  yield* git(checkout, 'remote', 'add', 'upstream', upstream)
  yield* git(checkout, 'fetch', '--quiet', 'upstream', 'main')

  return checkout
})

/** The dev server's door, as the page's own connection calls it. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const meta = (name: string) => Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content'))
    const server = (yield* meta('notrecode-server')) ?? ''
    const token = (yield* meta('notrecode-token')) ?? ''

    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

const openThreadId = (page: Page) =>
  Effect.promise(() => page.locator('[data-thread-panel]:visible').first().getAttribute('data-thread-panel')).pipe(Effect.map(id => id ?? ''))

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** Opens a thread from the phone's Threads list. */
const openOnPhone = (page: Page, thread: string) => Effect.andThen(openThreads(page, phone), click(page, `#threads li[data-thread="${thread}"] button`))

/** A card nobody opened stays on its one line, its facts and places with it: this opens it, unless the device kept it open. */
const openCard = (page: Page, card: string) =>
  Effect.gen(function* () {
    const head = page.locator(`${card} [data-part="context-card-head"]`)
    yield* waitStep({ page, step: `${card} is drawn`, locator: head, state: 'visible' })
    if ((yield* Effect.promise(() => head.getAttribute('aria-expanded'))) === 'false') yield* Effect.promise(() => head.click())
  })

const isTouchTarget = (page: Page, selector: string, what: string) =>
  Effect.gen(function* () {
    yield* seeVisible(page, selector)
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isAtLeast(Math.round(box?.height ?? 0), 44, `${what} is a 44 px target on a phone`)
  })

/** The open layout menu's box against the window, once its popover placed it. */
const placedMenu = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('[data-wb-menu-popover] [role="menu"]').first().waitFor({ timeout: 10_000 })
    return page.evaluate(() => {
      const menu = document.querySelector('[data-wb-menu-popover] [role="menu"]')
      const box = menu?.getBoundingClientRect()
      return {
        top: box?.top ?? -1,
        bottom: box?.bottom ?? Infinity,
        height: window.innerHeight,
      }
    })
  })

/** Zen mode from the palette, its one way out measured, then left by it. */
const zenExitIsATarget = (page: Page, where: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, 'ControlOrMeta+k')
    yield* fill(page, '#palette-input', 'Zen mode')
    yield* seeText(page, '#palette', 'Zen mode')
    yield* press(page, '#palette-input', 'Enter')
    yield* seeVisible(page, '[data-wb-zen-exit]')
    const exit = yield* Effect.promise(() => page.locator('[data-wb-zen-exit]').boundingBox())
    assert.isAtLeast(Math.round(exit?.width ?? 0), 44, `${where}: the zen exit is 44 px wide`)
    assert.isAtLeast(Math.round(exit?.height ?? 0), 44, `${where}: the zen exit is 44 px high`)
    yield* click(page, '[data-wb-zen-exit]')
    yield* Effect.promise(() => page.locator('[data-wb-zen]').waitFor({ state: 'detached', timeout: 5000 }))
  })

const card = '[data-review-card]'

/** Opens the pending review's diff and a line comment, then holds both text boxes against the card's content edges. */
const reviewBoxesStayInside = (page: Page, where: string) =>
  Effect.gen(function* () {
    yield* seeAttached(page, `${card}[data-status="pending"]`)
    yield* click(page, `${card} [data-review-part="toggle"]`)
    yield* click(page, `${card} [data-review-part="diff-toggle"]`)
    yield* click(page, `${card} [data-review-part="diff"] [data-line] button`)
    yield* seeAttached(page, `${card} [data-review-part="comment-draft"]`)
    for (const part of ['changes', 'comment-draft'] as const) {
      const box = yield* Effect.promise(() =>
        page
          .locator(`${card} [data-review-part="${part}"]`)
          .first()
          .evaluate(element => {
            const outer = element.closest('[data-review-card]') ?? element
            const edge = outer.getBoundingClientRect()
            const style = getComputedStyle(outer)
            const own = element.getBoundingClientRect()
            return {
              left: own.left - (edge.left + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.paddingLeft)),
              right: edge.right - Number.parseFloat(style.borderRightWidth) - Number.parseFloat(style.paddingRight) - own.right,
              width: own.width,
            }
          }),
      )
      assert.isAbove(box.width, 0, `${where}: the ${part} box is drawn`)
      assert.isAtLeast(box.left, -0.5, `${where}: the ${part} box stays inside the card's left content edge`)
      assert.isAtLeast(box.right, -0.5, `${where}: the ${part} box stays inside the card's right content edge`)
    }
  })

const placesMenu = '[role="menu"][aria-label="Open Landing queue in"]'

/**
 * Each row of the places menu: whole inside the window, and what the page draws at its corners and centre is the row
 * itself (an ancestor that clips it, or a card drawn over it, answers something else there).
 */
const measureRows = (menu: string) => {
  const rows = [...document.querySelectorAll(`${menu} [role="menuitem"]`)]
  return rows.map(row => {
    const box = row.getBoundingClientRect()
    const inset = 3
    const points = [
      [box.left + inset, box.top + box.height / 2],
      [box.left + box.width / 2, box.top + box.height / 2],
      [box.right - inset, box.top + box.height / 2],
    ] as const
    return {
      label: row.textContent?.trim() ?? '',
      height: box.height,
      inside: box.width > 0 && box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight,
      covered: points.flatMap(([x, y]) => {
        const hit = document.elementFromPoint(x, y)
        return hit !== null && (hit === row || row.contains(hit))
          ? []
          : [
              `${Math.round(x)},${Math.round(y)} box ${JSON.stringify(box)}: ${document
                .elementsFromPoint(x, y)
                .slice(0, 5)
                .map(
                  each =>
                    `${each.tagName} ${[...each.attributes]
                      .map(a => `${a.name}=${a.value.slice(0, 40)}`)
                      .join(' ')
                      .slice(0, 200)} pe=${getComputedStyle(each).pointerEvents}`,
                )
                .join(' | ')}`,
            ]
      }),
    }
  })
}

/** The rows once the menu settled where it goes (it is placed a frame after it opens), or as they stand after 5 s. */
const placeRows = (page: Page) =>
  Effect.promise(async () => {
    // The same measure as an expression the page evaluates each frame: Playwright sends a function's source, not its closure.
    const settled = `((rows) => rows.length > 0 && rows.every(row => row.inside && row.covered.length === 0))((${measureRows.toString()})(${JSON.stringify(placesMenu)}))`
    await page.waitForFunction(settled, undefined, { timeout: 5_000 }).catch(() => undefined)
    return page.evaluate(measureRows, placesMenu)
  })

const assertPlaceRows = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* waitStep({ page, step: 'the places menu opens', locator: page.locator(`${placesMenu} [role="menuitem"]`).last(), state: 'visible' })
    const rows = yield* placeRows(page)
    assert.isAtLeast(rows.length, 5, 'every place and the reset row')
    for (const row of rows) {
      assert.isTrue(row.inside, `${viewport.name}: "${row.label}" sits inside the window`)
      assert.deepStrictEqual(row.covered, [], `${viewport.name}: "${row.label}" is drawn whole, not clipped or covered`)
      if (viewport.touch === true) assert.isAtLeast(Math.round(row.height), 44, `${viewport.name}: "${row.label}" is a 44 px target`)
    }
  })

const visible = (page: Page, selector: string) =>
  Effect.promise(() => page.evaluate(query => [...document.querySelectorAll(query)].some(element => element.getClientRects().length > 0), selector))

/** How far each fact's value words sit below its label's baseline, in CSS pixels. */
const factBaselineGaps = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(query => {
      const baselineOf = (node: Element) => {
        const probe = document.createElement('span')
        probe.style.cssText = 'display:inline-block;width:0;height:0'
        node.append(probe)
        const at = probe.getBoundingClientRect().top
        probe.remove()
        return at
      }
      return [...document.querySelectorAll(`${query} [data-context-fact]`)].map(fact => {
        const label = fact.firstElementChild
        const words = fact.querySelector('[data-context-fact-value] > span:last-child')
        return label === null || words === null ? Number.NaN : baselineOf(words) - baselineOf(label)
      })
    }, selector),
  )

describe('web: the boxes of views checked in process', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the review card holds its boxes, the launcher count its digit colour, a places menu shows whole, and a phone gets 44 px answers inside the screen',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const checkout = yield* makeFork
          const { open, home, pageErrors } = yield* openSession(JSON.stringify([...landScript, ...reviewScript]), {
            devArgs: ['--project', project, '--review-mode', 'human'],
            env: { NOTRECODE_WEB_ENABLE: 'integration-queue,fleet', NOTRECODE_WEB_OWNER: '1' },
            browserArgs: webmcpBrowser,
          })
          yield* notreCli(home, ['config', 'set', 'fork-sync.checkout', checkout])
          // The queue holds what this test asks it to land: the Landing card stays, and nothing runs.
          yield* notreCli(home, ['config', 'set', 'integration-queue.paused', 'true'])
          const page = yield* open(desktop)
          const call = yield* door(page)

          // A thread with two revisions to land.
          yield* fill(page, '#message-draft', 'Make the app ready')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')
          const landing = yield* openThreadId(page)
          const workspace = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ path: Schema.String })))(
            yield* call('workspaces.create', { thread: landing, project }),
          )
          yield* fs.writeFileString(path.join(workspace.path, 'app.ts'), 'export const ready = true\n')
          yield* jj({ args: ['describe', '-m', 'feat: the app is ready'], cwd: workspace.path })
          yield* jj({ args: ['new'], cwd: workspace.path })
          yield* fs.writeFileString(path.join(workspace.path, 'notes.md'), '# Notes\n')
          yield* fill(page, '#message-draft', 'Ship it')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Done: the app is ready.')

          const contextOf = (part: string) => `[data-thread-panel="${landing}"] [data-part="${part}"]`
          const changes = `${contextOf('context-column')} [data-context-card="workspace.changes"]`
          yield* openCard(page, changes)
          yield* waitStep({ page, step: 'the Changes card draws its facts', locator: page.locator(`${changes} [data-context-fact]`).first(), state: 'visible' })
          const gaps = yield* factBaselineGaps(page, changes)
          assert.isAbove(gaps.length, 0, 'the Changes card draws its facts')
          for (const gap of gaps) assert.isBelow(Math.abs(gap), 0.05, 'a fact’s label sits on its value’s baseline')
          assert.isFalse(yield* visible(page, `${contextOf('context-strip')} button`), 'no strip beside the column')

          // A second thread whose write waits for its review.
          yield* click(page, '#sidebar-new-thread')
          yield* seeText(page, '[data-wb-center] [role="tab"][aria-selected="true"]', 'New thread')
          yield* fill(page, '#message-draft:visible', 'Write the notes')
          yield* press(page, '#message-draft:visible', 'Enter')
          yield* click(page, '#approve:visible')
          yield* reviewBoxesStayInside(page, 'desktop')
          const reviewed = yield* openThreadId(page)
          assert.notStrictEqual(reviewed, landing)

          // The waiting review is one notice: its count on the launcher keeps light digits on the pill.
          yield* pressKey(page, 'ControlOrMeta+k')
          yield* fill(page, '#palette-input', 'Open New tab')
          yield* seeVisible(page, '#palette-list [data-value="action:panel.open:launcher"]')
          yield* click(page, '#palette-list [data-value="action:panel.open:launcher"]')
          const pill = '[data-launcher-count="notification-inbox"]'
          yield* seeVisible(page, pill)
          assert.strictEqual(yield* Effect.promise(() => page.locator(pill).evaluate(element => getComputedStyle(element).color)), 'rgb(254, 252, 250)')

          yield* zenExitIsATarget(page, 'desktop')
          // A layout menu opened at the window's bottom edge opens upwards, whole.
          const wide = yield* pairedTools(page, desktop)
          const below = yield* wide.call('page.layout.open', { kind: 'traces', to: { _tag: 'Bottom', index: 0 } })
          assert.isFalse(below.isError, below.content[0]?.text ?? '')
          yield* click(page, '[data-wb-bottom] [data-wb-menu]')
          const menu = yield* placedMenu(page)
          assert.isAtLeast(menu.top, 0, 'the menu starts above the window')
          assert.isAtMost(menu.bottom, menu.height, 'the menu runs past the window’s bottom edge')
          yield* pressKey(page, 'Escape')

          const small = yield* open(phone)
          yield* zenExitIsATarget(small, 'phone')
          yield* openOnPhone(small, reviewed)
          yield* reviewBoxesStayInside(small, 'phone')

          yield* openOnPhone(small, landing)
          const offer = '[data-part="turn-footer"] [data-turn-land="offer"]'
          yield* seeText(small, `${offer} [data-turn-land-summary]`, '2 revisions to land into main')
          yield* isTouchTarget(small, `${offer} [data-turn-land-button]`, 'Land')
          yield* isTouchTarget(small, `${offer} [data-turn-land-summary]`, 'the list toggle')
          assert.isTrue(yield* visible(small, `${contextOf('context-strip')} button`), 'the strip shows above the composer')
          assert.isFalse(yield* visible(small, contextOf('context-column')), 'no column on a phone')

          // Queued, the thread gets its Landing card: its places menu shows whole from the phone's sheet and from the column.
          yield* call('landing.enqueue', { source: 'thread', thread: landing })
          const landingCard = '[data-context-card="integration-queue.landing"]'
          const places = `${landingCard} [data-context-place="queue"]`
          yield* click(small, `[data-thread-panel="${landing}"] [data-context-strip]`)
          yield* openCard(small, `[data-part="context-sheet"] ${landingCard}`)
          yield* click(small, `[data-part="context-sheet"] ${places}`)
          yield* assertPlaceRows(small, phone)
          yield* pressKey(small, 'Escape')
          yield* waitStep({ page: small, step: 'the places menu closes', locator: small.locator(placesMenu), state: 'detached' })
          yield* click(small, '[data-part="context-sheet-close"]')

          yield* openThreads(page, desktop)
          yield* click(page, `#threads li[data-thread="${landing}"] button`)
          yield* openCard(page, `${contextOf('context-column')} ${landingCard}`)
          yield* click(page, `${contextOf('context-column')} ${places}`)
          yield* assertPlaceRows(page, desktop)
          yield* pressKey(page, 'Escape')

          // An archived thread's purge question is a sheet inside the 390 px screen.
          yield* call('threads.archive', { thread: landing })
          yield* openThreads(small, phone)
          yield* listOption(small, 'filter:archived')
          yield* openRowMenu(small, small.locator(`#threads [data-thread="${landing}"]`))
          yield* Effect.promise(() => small.getByRole('menuitem', { name: 'Purge…', exact: true }).click())
          yield* seeVisible(small, '#page-dialog')
          const right = yield* Effect.promise(() =>
            small.locator('#page-dialog').evaluate(dialog => dialog.parentElement?.getBoundingClientRect().right ?? Number.POSITIVE_INFINITY),
          )
          assert.isAtMost(Math.round(right), 390, 'the sheet fits the phone')
          yield* isTouchTarget(small, '#page-dialog-cancel', 'Cancel')
          yield* isTouchTarget(small, '#page-dialog-confirm', 'Purge for good')
          yield* click(small, '#page-dialog-cancel')

          yield* call('fleet.hostSet', { host: 'wsl-box', name: 'WSL Windows box' })
          const tools = yield* pairedTools(small, phone)
          const opened = yield* tools.call('page.layout.open', { kind: 'fleet.hosts' })
          assert.isFalse(opened.isError, opened.content[0]?.text ?? '')
          const panel = panelsOf(stateOf(opened)).find(each => each.kind === 'fleet.hosts')
          yield* tools.call('page.layout.activate', { panel: panel?.id ?? '' })
          yield* click(small, '[data-fleet-host="wsl-box"] button[aria-expanded="false"]')
          yield* click(small, '[data-fleet-forget="wsl-box"]')
          yield* isTouchTarget(small, '[data-fleet-forget-confirm="wsl-box"]', 'Forget')

          yield* openSettings(small, phone)
          yield* settingsTab(small, 'Fork')
          yield* seeText(small, '#fork-sync [data-fork="headline"]', '0 revisions ahead of, 1 behind upstream/main')
          const fits = yield* Effect.promise(() => small.locator('#fork-sync').evaluate(node => node.scrollWidth <= node.clientWidth + 1))
          assert.isTrue(fits, 'the fork card fits a phone without scrolling sideways')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Ten views in one real browser session, with two turns, a workspace and a review; the parts alone took 15 to 40 s each.
      180_000,
    )
  })
})
