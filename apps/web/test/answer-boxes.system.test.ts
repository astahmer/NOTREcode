import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  desktop,
  fill,
  notreCli,
  openSession,
  openSettings,
  pairedTools,
  phone,
  platform,
  press,
  pressKey,
  seeAttached,
  seeText,
  seeVisible,
  settingsTab,
  webmcpBrowser,
} from '@notrecode/web-testing'
import { clickOn, door, isTouchTarget, openOnPhone, openThreadId } from './fixtures/boxes.ts'
import { panelsOf, stateOf } from './all-kinds-session.ts'

/**
 * The sizes and colours of views whose content is checked in the test process (`page-actions`, `fleet-hosts-manage`,
 * `focus panel`, `web-fork-sync` and the launcher's `badges`): only a real browser lays them out. The review card's boxes
 * stay inside the card at 1280 and 390 px, the launcher's count keeps its light digits, a layout menu at the bottom edge
 * stays inside the window, Focus panel's exit is a 44 px target, and on a phone Forget is one too and the fork card fits the screen.
 */

/** A turn that writes a file, held for approval, then for review. */
const reviewScript = [{ toolCalls: [{ name: 'demo_write', params: { text: 'Notes' } }] }, { text: ['Wrote the notes.'] }]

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
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-answer-boxes-' })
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

/** The open layout menu's box against the window, once its popover placed it. */
const placedMenu = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('[data-wb-menu-popover] [role="menu"]').first().waitFor({ timeout: 10_000 })
    // The kit's `data-side` on the positioner says it placed the popup; then the box must hold over two frames.
    return page.evaluate(
      () =>
        new Promise<{ top: number; bottom: number; height: number }>(resolve => {
          const menu = () => document.querySelector('[data-wb-menu-popover] [role="menu"]')
          const read = () => {
            const box = menu()?.getBoundingClientRect()
            return { top: box?.top ?? -1, bottom: box?.bottom ?? Infinity, height: window.innerHeight }
          }
          let frames = 0
          const settle = (last: { top: number; bottom: number }) => {
            const now = read()
            frames += 1
            if ((now.top === last.top && now.bottom === last.bottom) || frames > 600) return resolve(now)
            requestAnimationFrame(() => settle(now))
          }
          const whenPlaced = () => {
            frames += 1
            if (menu()?.closest('[data-side]')?.hasAttribute('data-side') === true) return requestAnimationFrame(() => settle(read()))
            if (frames > 600) return resolve(read())
            requestAnimationFrame(whenPlaced)
          }
          whenPlaced()
        }),
    )
  })

/** Focus panel from the palette, its one way out measured, then left by it. */
const focusExitIsATarget = (page: Page, where: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, 'ControlOrMeta+k')
    yield* fill(page, '#palette-input', 'Focus panel')
    yield* seeText(page, where === 'phone' ? '#palette-list' : '#palette', 'Focus panel')
    yield* press(page, '#palette-input', 'Enter')
    yield* seeVisible(page, '[data-wb-focus-exit]')
    const exit = yield* Effect.promise(() => page.locator('[data-wb-focus-exit]').boundingBox())
    assert.isAtLeast(Math.round(exit?.width ?? 0), 44, `${where}: the focus exit is 44 px wide`)
    assert.isAtLeast(Math.round(exit?.height ?? 0), 44, `${where}: the focus exit is 44 px high`)
    yield* clickOn(page, '[data-wb-focus-exit]')
    yield* Effect.promise(() => page.locator('[data-wb-focus]').waitFor({ state: 'detached', timeout: 5000 }))
  })

const card = '[data-review-card]'

/** Opens the pending review's diff and a line comment, then holds both text boxes against the card's content edges. */
const reviewBoxesStayInside = (page: Page, where: string) =>
  Effect.gen(function* () {
    yield* seeAttached(page, `${card}[data-status="pending"]`)
    yield* clickOn(page, `${card} [data-review-part="toggle"]`)
    yield* clickOn(page, `${card} [data-review-part="diff-toggle"]`)
    yield* clickOn(page, `${card} [data-review-part="diff"] [data-line] button`)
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

describe('web: the boxes of the review card, focus and the panels', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the review card holds its boxes, the launcher count its digit colour, a layout menu the window, and a phone fits them',
      () =>
        Effect.gen(function* () {
          const checkout = yield* makeFork
          const { open, home, pageErrors } = yield* openSession(JSON.stringify(reviewScript), {
            devArgs: ['--review-mode', 'human'],
            env: { NOTRECODE_WEB_ENABLE: 'fleet', NOTRECODE_WEB_OWNER: '1' },
            browserArgs: webmcpBrowser,
          })
          yield* notreCli(home, ['config', 'set', 'fork-sync.checkout', checkout])
          const page = yield* open(desktop)
          const call = yield* door(page)

          // A turn whose write waits for its review.
          yield* fill(page, '#message-draft:visible', 'Write the notes')
          yield* press(page, '#message-draft:visible', 'Enter')
          yield* clickOn(page, '#approve:visible')
          yield* reviewBoxesStayInside(page, 'desktop')
          const reviewed = yield* openThreadId(page)

          // The waiting review is one notice: its count on the launcher keeps light digits on the pill.
          yield* pressKey(page, 'ControlOrMeta+k')
          yield* fill(page, '#palette-input', 'Open New tab')
          yield* seeVisible(page, '#palette-list [data-value="action:panel.open:launcher"]')
          yield* clickOn(page, '#palette-list [data-value="action:panel.open:launcher"]')
          const pill = '[data-launcher-count="notification-inbox"]'
          yield* seeVisible(page, pill)
          assert.strictEqual(yield* Effect.promise(() => page.locator(pill).evaluate(element => getComputedStyle(element).color)), 'rgb(254, 252, 250)')

          yield* focusExitIsATarget(page, 'desktop')
          // A layout menu opened at the window's bottom edge opens upwards, whole.
          const wide = yield* pairedTools(page, desktop)
          const below = yield* wide.call('page.layout.open', { kind: 'traces', to: { _tag: 'Bottom', index: 0 } })
          assert.isFalse(below.isError, below.content[0]?.text ?? '')
          yield* clickOn(page, '[data-wb-bottom] [data-wb-menu]')
          const menu = yield* placedMenu(page)
          assert.isAtLeast(menu.top, 0, 'the menu starts above the window')
          assert.isAtMost(menu.bottom, menu.height, 'the menu runs past the window’s bottom edge')
          yield* pressKey(page, 'Escape')

          const small = yield* open(phone)
          yield* focusExitIsATarget(small, 'phone')
          yield* openOnPhone(small, reviewed)
          yield* reviewBoxesStayInside(small, 'phone')

          yield* call('fleet.hostSet', { host: 'wsl-box', name: 'WSL Windows box' })
          const tools = yield* pairedTools(small, phone)
          const opened = yield* tools.call('page.layout.open', { kind: 'fleet.machines' })
          assert.isFalse(opened.isError, opened.content[0]?.text ?? '')
          const panel = panelsOf(stateOf(opened)).find(each => each.kind === 'fleet.machines')
          yield* tools.call('page.layout.activate', { panel: panel?.id ?? '' })
          yield* clickOn(small, '[data-fleet-host="wsl-box"] button[aria-expanded="false"]')
          // Forget is an entry of the row's ⋯ menu: open that first.
          yield* clickOn(small, '[data-fleet-more="wsl-box"]')
          yield* clickOn(small, '[data-fleet-forget="forget"]')
          yield* isTouchTarget(small, '[data-fleet-forget-confirm="wsl-box"]', 'Forget')

          yield* openSettings(small, phone)
          yield* settingsTab(small, 'Fork')
          yield* seeText(small, '#fork-sync [data-fork="headline"]', '0 revisions ahead of, 1 behind upstream/main')
          const fits = yield* Effect.promise(() => small.locator('#fork-sync').evaluate(node => node.scrollWidth <= node.clientWidth + 1))
          assert.isTrue(fits, 'the fork card fits a phone without scrolling sideways')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Six views at two sizes in one real browser session, with a turn and its review.
      180_000,
    )
  })
})
