import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import { ownedByTestAuthor } from '@notrecode/kernel-test/ready-folder'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Schedule } from 'effect'
import { railOfferedKey } from '@notrecode/web-plugin/rail-offers'
import { fill, openSession, openStatus, platform, press, seeAttached, seeText, type Viewport, waitStep } from '@notrecode/web-plugin/testing'

/**
 * DSH's top bar over a working thread (owner round 5, r5-img6), on the real dev app with real data: a scratch JJ project,
 * a thread with its own workspace holding two revisions with changes, a three-step plan one step in, and two running
 * processes of the thread on named ports. Each chip is its owning plugin's slot item:
 *
 * 1. the bar (owner round 44, one home per fact): the title, who is here, the model, reviews' "+N −M" while there are
 *    changes, Share and the ⋯; workspace's "↑ 2 to land" only while the context column cannot show its Changes card
 *    (folded, a narrow pane, a phone);
 * 2. the ⋯: processes' "2 ports", Open in editor, Run a script and Replay (`placement: 'menu'`), above the thread's own
 *    entries. Where the thread works is the column's Where and Changes cards'; the meter line under the composer is the
 *    meter only.
 *
 * Every value comes from the operations the chips read (`todos.get`, `processes.list`, `reviews.threadDiff`,
 * `workspaces.status`); the fixture writes through the same door the page uses (`workspaces.create`, `todos.write`,
 * `processes.start` with the thread named). Screenshots under `plugins/host-open/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const viewports: ReadonlyArray<Viewport> = [desktop, { name: 'phone', width: 390, height: 844, touch: true }]

const title = 'Top bar scratch thread'

/** A real JJ repository with `main` on its base and an empty working copy above it. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-top-bar-chips-' })
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* ownedByTestAuthor(path.join(project, '.git', 'config'))
  yield* fs.writeFileString(path.join(project, 'app.ts'), 'export const app = 1\nexport const name = "app"\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

const Created = Schema.Struct({ id: Schema.String })
const CreatedWorkspace = Schema.Struct({ path: Schema.String })

/**
 * The entries `integrations.list` holds for a thread, read through the app's own door: one call, for the assertions that
 * nothing was queued, and a bounded wait on the queue's record for the ones that expect an entry.
 */
const entries = (page: Page, thread: string) =>
  Effect.gen(function* () {
    const call = yield* door(page)
    const rows = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ thread: Schema.String, status: Schema.String }))))(
      yield* call('integrations.list', { thread }),
    )
    if (rows.length === 0) return yield* Effect.fail(new Error('the queue holds no entry for the thread yet'))

    return rows
  })

/** The dev server's door, as the page's own connection calls it. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/**
 * The working thread, through the app's own operations: its workspace with one described revision and edits in the
 * working copy (two revisions to land), a plan one step in, and two processes of the thread on named ports.
 */
const fixture = (page: Page, project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const call = yield* door(page)
    const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)
    const thread = (yield* decode(Created, yield* call('threads.create', { title, project }))).id
    yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: title }] })
    const workspace = (yield* decode(CreatedWorkspace, yield* call('workspaces.create', { thread, project }))).path
    yield* fs.writeFileString(path.join(workspace, 'app.ts'), 'export const app = 2\nexport const name = "app"\nexport const ready = true\n')
    yield* jj({ args: ['describe', '-m', 'feat: the app is ready'], cwd: workspace })
    yield* jj({ args: ['new'], cwd: workspace })
    yield* fs.writeFileString(path.join(workspace, 'notes.md'), '# Notes\n\nOne.\nTwo.\n')
    yield* call('todos.write', {
      threadId: thread,
      todos: [
        { content: 'Read the bug', status: 'completed' },
        { content: 'Fix the bug', status: 'in_progress' },
        { content: 'Prove it', status: 'pending' },
      ],
    })
    // Nothing outlives the test: the thread's processes stop, and the supervisor with them, before the dev server goes.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        for (const name of ['web', 'api']) yield* call('processes.stop', { name: `top-bar-${name}` }).pipe(Effect.ignore)
        yield* call('processes.shutdown', { confirm: true }).pipe(Effect.ignore)
      }),
    )
    for (const [name, port] of [
      ['web', 41_730],
      ['api', 41_731],
    ] as const)
      yield* call('processes.start', { name: `top-bar-${name}`, command: 'sleep 600', cwd: workspace, ports: { [name]: port }, thread })

    return { thread, workspace }
  })

/**
 * A stub `zed` in front of the real PATH: `machine.editors` finds it (and only it, for Zed), and picking Zed writes the argv
 * it was given to a file the test reads — proving the launch reached the editor command with the thread's workspace.
 */
const stubEditor = (project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = path.join(project, 'bin')
    const argv = path.join(project, 'zed-argv.txt')
    yield* fs.makeDirectory(bin, { recursive: true })
    yield* fs.writeFileString(path.join(bin, 'zed'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argv}"\nexit 0\n`)
    yield* fs.chmod(path.join(bin, 'zed'), 0o755)

    return { bin, argv }
  })

/**
 * A project in JJ gives the VCS graph kind its rail tab once per device, without showing it (53b4eb75a), and the offer
 * puts back the tab the rail showed (cecadf345). The device's record is the signal the offer settled, not the tab: an
 * offer made before a reload is not made again, and the reloaded layout may not hold its tab.
 */
const railOffered = (page: Page) =>
  Effect.promise(() => page.waitForFunction(key => (globalThis.localStorage.getItem(key) ?? '').includes('"vcs-history"'), railOfferedKey, { timeout: 45_000 }))

/**
 * Opens the fixture's thread from the list into the main area, as a person does: a reload lists the thread the fixture
 * made, and the left rail shows the list (the project's Version control tab may hold the dock first).
 */
const openThread = (page: Page, viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    if (viewport.width < 768) {
      // A phone shows one panel: the Threads list's row (bottom bar) opens the thread in it.
      yield* Effect.promise(() => page.reload())
      yield* seeAttached(page, '#connection[data-status="connected"]')
      // The thread opens after the rail offer, so the offer cannot move the page while the thread opens.
      yield* railOffered(page)
      const shown = page.locator(`[data-thread-panel="${thread}"] #thread-title`, { hasText: title })
      // The list's row arrives with its first page; a press before it lands is pressed again.
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
        yield* Effect.promise(() => page.locator(`#threads li[data-thread="${thread}"] button`).first().click())
        const opened = yield* Effect.promise(() =>
          shown.waitFor({ timeout: 10_000 }).then(
            () => true,
            () => false,
          ),
        )
        if (opened) return
      }
      yield* seeText(page, `[data-thread-panel="${thread}"] #thread-title`, title)
      return
    }
    yield* Effect.promise(() => page.reload())
    yield* seeAttached(page, '#connection[data-status="connected"]')
    // Read the rail after the offer settled.
    yield* railOffered(page)
    // The rail's Threads tab shows the list; pressed while it is already shown, it would fold the sidebar instead.
    const threadsTab = page.locator('[data-wb-rail="left"] [data-wb-rail-item]', { hasText: 'Threads' }).first()
    // The rail may still be putting its tab back when read: press until the list is shown, waiting on it after each press.
    yield* Effect.promise(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const shown = await page
          .locator('#threads')
          .waitFor({ state: 'attached', timeout: attempt === 0 ? 1_000 : 5_000 })
          .then(
            () => true,
            () => false,
          )
        if (shown) return
        await threadsTab.click()
      }
    })
    yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: title }).first().click())
    yield* seeAttached(page, `[data-thread-panel="${thread}"] #thread-title`)
  })

/** Each chip's box, the ⋯ and the bar, measured where the page drew them. */
const measure = (page: Page, thread: string) =>
  Effect.promise(() =>
    page.evaluate(scope => {
      const panel = document.querySelector(`[data-thread-panel="${scope}"]`)
      const box = (selector: string) => {
        const element = panel?.querySelector(selector) ?? null
        if (element === null) return null
        const rect = element.getBoundingClientRect()
        return { left: rect.left, right: rect.right, top: rect.top, height: rect.height, visible: rect.width > 0 && rect.height > 0 }
      }
      return {
        plan: box('#plan-progress'),
        ports: box('header #ports-chip'),
        open: box('header #open-in-editor'),
        diff: box('header #diff-stat'),
        land: box('header [data-land]'),
        replay: box('header [id$="thread-replay"]'),
        menu: box('#thread-menu'),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }
    }, thread),
  )

const text = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().innerText())

/** The phone header's one line: its height, the title's box, the ⋯ buttons it draws and the chips still in it. */
const phoneHeader = (page: Page, thread: string) =>
  Effect.promise(() =>
    page.evaluate(scope => {
      const header = document.querySelector(`[data-thread-panel="${scope}"] header`)
      const drawn = (element: Element) => element.getClientRects().length > 0
      const rect = (element: Element | null | undefined) => {
        const box = element?.getBoundingClientRect()
        return box === undefined ? null : { top: box.top, bottom: box.bottom, width: box.width }
      }
      return {
        height: header?.getBoundingClientRect().height ?? 0,
        title: rect(header?.querySelector('[id$="thread-title"]')),
        menu: rect(header?.querySelector('[aria-label="Thread actions"]')),
        mores: [...(header?.querySelectorAll('[aria-label="Thread actions"], [aria-label="More thread actions"]') ?? [])].filter(drawn).length,
        chips: [...(header?.querySelectorAll('#plan-progress, #ports-chip, #diff-stat, [data-land]') ?? [])].filter(drawn).length,
      }
    }, thread),
  )

/** Each chip's box inside the thread's ⋯ menu. */
const menuChips = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() =>
      ['#ports-chip', '#diff-stat', '[data-land]'].map(selector => {
        const element = document.querySelector(`[data-tab-menu-chips] ${selector}`)
        return { selector, height: element?.getBoundingClientRect().height ?? 0 }
      }),
    ),
  )

describe("web: DSH's top bar chips", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the ports lead the bar, the diff stat and the workspace end it, each from its own plugin',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const editor = yield* stubEditor(project)
          const { open, paths, pageErrors } = yield* openSession(
            // One real turn, so the header's model chip and the meter line read what a working thread shows (no "Unknown").
            JSON.stringify([{ text: ['On it: the plan and the changes are in the column.'], usage: { inputTokens: 18_400, outputTokens: 1_250 } }]),
            {
              devArgs: ['--project', project],
              // The page is the owner's, as `notre serve` on loopback makes it: only the owner may open a window here.
              // The landing queue is off by default: Land queues through it once it is enabled.
              env: { PATH: `${editor.bin}:${globalThis.process?.env.PATH ?? ''}`, NOTRECODE_WEB_OWNER: '1', NOTRECODE_WEB_ENABLE: 'integration-queue' },
              artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
            },
          )
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(paths.artifacts, { recursive: true })
          let thread = ''

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            if (thread === '') {
              const made = yield* fixture(page, project)
              thread = made.thread
            }
            yield* openThread(page, viewport, thread)
            if (viewport.name === 'desktop' && !(yield* Effect.promise(() => page.locator('#messages').innerText())).includes('in the column')) {
              // One real turn from the composer, so the model chip and the meter line read a working thread (no "Unknown").
              yield* fill(page, '#message-draft', 'Where are we?')
              yield* press(page, '#message-draft', 'Enter')
              yield* seeText(page, '#messages', 'the plan and the changes are in the column.')
            }
            if (viewport.name === 'phone') {
              // DSH's phone top bar: one line, the drawer, the whole title, the pinned marks and one ⋯; every chip folds
              // into that menu, the diff stat first (the title keeps its room, owner round 38).
              const threadMenu = page.locator(`[data-thread-panel="${thread}"] [aria-label="Thread actions"]`)
              yield* Effect.promise(() => threadMenu.click())
              yield* seeAttached(page, '[data-tab-menu-chips] #diff-stat')
              yield* seeAttached(page, '[data-tab-menu-chips] [data-land="2"]')
              yield* seeAttached(page, '[data-tab-menu-item="pin"]')
              // Replay's button leaves the phone's line for the ⋯, so the title keeps its room.
              yield* seeAttached(page, '[data-tab-menu-item="replay"]')
              // Each chip's code is loaded now: one still drawn in the header would show there.
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* waitStep({ page, step: 'the ⋯ menu closes', locator: page.locator('[data-tab-menu]'), state: 'detached' })
              // The context strip ("2 to land" on a phone) is a row of Status, a sheet there, and shows whole, even under two Working
              // rows and the plan's step: nothing scrolls it out (owner round 44) and nothing lies over it.
              const inPanel = `[data-thread-panel="${thread}"]`
              yield* openStatus(page, inPanel)
              yield* waitStep({ page, step: 'the strip shows in Status', locator: page.locator(`${inPanel} [data-context-strip]`) })
              const strip = yield* Effect.promise(() =>
                page.evaluate(scope => {
                  const panel = document.querySelector(`[data-thread-panel="${scope}"]`)
                  const box = (selector: string) => panel?.querySelector(selector)?.getBoundingClientRect() ?? null
                  const strip = panel?.querySelector('[data-context-strip]') ?? null
                  const at = strip?.getBoundingClientRect()
                  const front = at === undefined ? null : document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2)
                  return { strip: box('[data-context-strip]'), status: box('[data-part="thread-status"]'), inFront: strip?.contains(front) ?? false }
                }, thread),
              )
              assert.isNotNull(strip.strip)
              assert.isNotNull(strip.status)
              if (strip.strip === null || strip.status === null) return
              assert.isTrue(strip.inFront, 'nothing lies over the strip')
              assert.isAtMost(Math.round(strip.strip.bottom), Math.round(strip.status.bottom), 'the strip is not scrolled out of Status')
              assert.isAtLeast(Math.round(strip.strip.top), Math.round(strip.status.top), 'the strip shows whole')
              // Folded again: the rest reads the thread as it opens.
              yield* Effect.promise(() => page.locator(`${inPanel} [data-ui-item="core:status"] button`).dispatchEvent('click'))
              yield* waitStep({ page, step: 'Status folds', locator: page.locator(`${inPanel} [data-part="thread-status"][data-open]`), state: 'detached' })
              const header = yield* phoneHeader(page, thread)
              // The ⋯ keeps the focus Escape gave back; its tooltip is not part of the header.
              yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
              yield* paths.shoot(page, 'phone-00-header.png')
              assert.strictEqual(header.chips, 0, 'no chip stays in the phone header')
              assert.strictEqual(header.mores, 1, 'one ⋯ for the thread')
              assert.isAtMost(Math.round(header.height), 53, `the header is one line (${Math.round(header.height)} px)`)
              assert.isNotNull(header.title)
              assert.isNotNull(header.menu)
              if (header.title === null || header.menu === null) return
              // 160, as `thread-header.system.test.ts` holds it: Share and the model chip stay pinned on a phone (owner's call).
              assert.isAtLeast(Math.round(header.title.width), 160, `the title reads (${Math.round(header.title.width)} px)`)
              assert.isBelow(Math.abs(header.title.top - header.menu.top), 12, 'the title and the ⋯ share the line')
              yield* Effect.promise(() => threadMenu.click())
              // The keyboard reaches the chips: Tab goes to the first, the menu stays open, Shift+Tab comes back round.
              yield* seeAttached(page, '[data-tab-menu-chips] #diff-stat')
              yield* Effect.promise(() => page.keyboard.press('Tab'))
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.activeElement?.closest('[data-tab-menu-chips]') !== null, undefined, { timeout: 5_000 }),
              )
              yield* seeAttached(page, '[data-tab-menu-item="pin"]')
              yield* Effect.promise(() => page.keyboard.press('Shift+Tab'))
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.activeElement?.closest('[data-tab-menu]') !== null, undefined, { timeout: 5_000 }),
              )
            }

            // Every chip from its own plugin's read, with the fixture's numbers.
            yield* seeAttached(page, '#diff-stat')
            assert.match(yield* text(page, '#diff-stat'), /^\+\d+ −\d+$/u)
            assert.match((yield* Effect.promise(() => page.locator('#diff-stat').getAttribute('data-tip'))) ?? '', /^2 files changed against main/u)
            // The meter line is the meter only: nothing under the composer names the workspace.
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="meter-line"]').getByText('Own workspace').count()), 0)

            const bar = yield* measure(page, thread)
            assert.isAtMost(bar.overflow, 0, `the page never pans sideways (${bar.overflow} px)`)
            if (viewport.name === 'desktop') {
              // Beside the conversation the column's Changes card has Land: the bar keeps none, nor the workspace.
              yield* seeAttached(page, `[data-thread-panel="${thread}"] [data-context-card="workspace.changes"] [data-context-action="land"]`)
              yield* paths.shoot(page, 'desktop-01-chips.png')
              assert.isNull(bar.plan, 'the plan step left the header for the context column')
              assert.isNull(bar.land, 'the Changes card is Land’s home while the column shows')
              assert.isNull(bar.ports, 'the ports wait in the ⋯')
              assert.isNull(bar.open, 'Open in editor waits in the ⋯')
              assert.isNull(bar.replay, 'Replay waits in the ⋯')
              assert.isNotNull(bar.diff)
              assert.isNotNull(bar.menu)
              if (bar.diff === null || bar.menu === null) return
              assert.isBelow(bar.diff.right, bar.menu.left + 1, 'the diff stat sits before the ⋯')
              assert.strictEqual(Math.round(bar.diff.height), 28, 'a quiet 28 px chip')

              // ⋯ holds what a person reaches now and then: the ports, Open in editor, Replay, then the thread's own entries.
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [aria-label="Thread actions"]`).click())
              yield* seeText(page, '[data-tab-menu-chips] #ports-chip', '2 ports')
              yield* seeAttached(page, '[data-tab-menu-item="replay"]')
              // ⋯ › Open · ⌄: picking an editor starts it on the thread's workspace folder (the stub records the argv).
              yield* seeAttached(page, '[data-tab-menu-chips] #open-in-editor')
              yield* Effect.promise(() => page.locator('[data-tab-menu-chips] #open-in-editor-menu-trigger').click())
              yield* seeAttached(page, '[role="menuitem"]:has-text("Zed")')
              yield* paths.shoot(page, 'desktop-05-open-menu.png')
              yield* Effect.promise(() => page.locator('[role="menuitem"]:has-text("Zed")').first().click())
              // The stub writes its argv as it starts: a bounded wait on that file, the signal the launch reached it.
              const argv = yield* fs.readFileString(editor.argv).pipe(
                Effect.retry({ schedule: Schedule.spaced('100 millis'), times: 50 }),
                Effect.catch(() =>
                  Effect.promise(() => page.locator('#open-in-editor').getAttribute('data-tip')).pipe(
                    Effect.flatMap(tip => Effect.die(new Error(`the stub editor never started; the Open button says: ${tip ?? '(nothing)'}`))),
                  ),
                ),
              )
              assert.include(argv, 'thread-', 'the editor was told to open the thread workspace')
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* waitStep({ page, step: 'the ⋯ menu closes', locator: page.locator('[data-tab-menu]'), state: 'detached' })

              // The ports, from the ⋯, open their Open links.
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [aria-label="Thread actions"]`).click())
              yield* Effect.promise(() => page.locator('[data-tab-menu-chips] #ports-chip').click())
              yield* seeAttached(page, '[data-port="41730"][target="_blank"]')
              assert.match((yield* Effect.promise(() => page.locator('[data-port="41731"]').getAttribute('href'))) ?? '', /:41731$/u)
              yield* paths.shoot(page, 'desktop-03-ports.png')
              // The first Escape closes the ports' list, the second the ⋯ it opened from.
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* waitStep({ page, step: 'the ports close', locator: page.locator('[aria-label="Ports"]'), state: 'hidden' })
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* waitStep({ page, step: 'the ⋯ menu closes', locator: page.locator('[data-tab-menu]'), state: 'detached' })

              // Folded, the column cannot show Land: one compact "2 to land" comes back to the bar, before the ⋯.
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-part="context-fold"]`).click())
              yield* seeAttached(page, 'header [data-land="2"]')
              assert.strictEqual(yield* Effect.promise(() => page.locator('header [data-land]').count()), 1, 'one Land in the bar')
              assert.strictEqual((yield* text(page, 'header [data-land="2"]')).replace(/\s+/gu, ' ').trim(), '2 to land')
              assert.strictEqual(yield* Effect.promise(() => page.locator('header [data-land="2"]').getAttribute('aria-label')), 'Land 2 revisions into main')
              const folded = yield* measure(page, thread)
              assert.isNotNull(folded.land)
              assert.isNotNull(folded.menu)
              if (folded.land === null || folded.menu === null) return
              assert.isBelow(folded.land.right, folded.menu.left + 1, 'Land sits before the ⋯')
              assert.strictEqual(Math.round(folded.land.height), 28, 'a quiet 28 px chip')
              yield* Effect.promise(() => page.mouse.move(0, 400))
              yield* paths.shoot(page, 'desktop-02-folded.png')

              // Shown again, the column takes Land back; a pane too narrow for it (here 960 px with the sidebar) shows the
              // strip above the composer instead, and Land comes back to the bar.
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-part="context-open"]`).click())
              yield* waitStep({ page, step: 'the column takes Land back', locator: page.locator('header [data-land]'), state: 'detached' })
              yield* Effect.promise(() => page.setViewportSize({ width: 960, height: 800 }))
              yield* seeAttached(page, 'header [data-land="2"]')
              yield* seeAttached(page, `[data-thread-panel="${thread}"] [data-context-strip]`)
              yield* paths.shoot(page, 'desktop-07-narrow.png')
              yield* Effect.promise(() => page.setViewportSize({ width: desktop.width, height: desktop.height }))

              // The diff stat opens the Review panel on the thread's change set.
              yield* Effect.promise(() => page.locator('header #diff-stat').click())
              yield* seeText(page, '[data-review-panel]', 'notes.md')
              yield* paths.shoot(page, 'desktop-04-review.png')
            } else {
              // A phone keeps every chip in the ⋯ a 44 px target, above the thread's own entries (each read again as it opens).
              yield* seeAttached(page, '[data-tab-menu-chips] [data-land="2"]')
              for (const chip of yield* menuChips(page)) assert.isAtLeast(chip.height, 44, `${chip.selector} is a 44 px target in the menu`)
              yield* paths.shoot(page, 'phone-01-chips.png')
              // A chip in the menu works as it does in the bar: the diff stat opens the Review panel. Read before Land,
              // because a host whose landing queue runs lands this scratch thread within the test, and a landed thread
              // has no change set left to review (the bar keeps no Land: it would find the thread already queued).
              yield* Effect.promise(() => page.locator('[data-tab-menu-chips] #diff-stat').click())
              yield* seeText(page, '[data-review-panel]', 'notes.md')
              // A phone shows one panel at a time, and the review took the thread's place: the list's row brings it back,
              // as it opened it at the top of this case.
              yield* openThread(page, viewport, thread)
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [aria-label="Thread actions"]`).click())
              yield* seeAttached(page, '[data-tab-menu-chips] [data-land="2"]')
              // A chip in the ⋯ does what it does in the bar: the page asks its question and runs the enqueue, so the
              // answer outlives the menu that closes under it (r6 round 4: the chip asked there and the menu unmounted
              // it, leaving the question unanswerable). Cancel first: it queues nothing at all.
              yield* Effect.promise(() => page.locator('[data-tab-menu-chips] [data-land="2"]').click())
              yield* waitStep({ page, step: 'the ⋯ closes for the question', locator: page.locator('[data-tab-menu]'), state: 'detached' })
              yield* seeText(page, '#page-dialog', 'Queues it for main: rebased, checked, then landed.')
              yield* paths.shoot(page, 'phone-02-land-ask.png')
              yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
              yield* waitStep({ page, step: 'the question closes', locator: page.locator('#page-dialog'), state: 'hidden' })
              assert.isTrue(Option.isNone(yield* Effect.option(entries(page, thread))), 'Cancel queued nothing')
              // Confirmed, the queue holds it once — and the person reads it in the page's toast, the chip's menu gone.
              const actions = page.locator(`[data-thread-panel="${thread}"] [aria-label="Thread actions"]`)
              yield* Effect.promise(() => actions.click())
              yield* seeAttached(page, '[data-tab-menu-chips] [data-land="2"]')
              yield* Effect.promise(() => page.locator('[data-tab-menu-chips] [data-land="2"]').click())
              yield* seeText(page, '#page-dialog', 'Queues it for main: rebased, checked, then landed.')
              yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
              // The person reads the answer at once: the page's one toast is the shell's now, so a phone with its drawer
              // closed draws it (`shell-toast.ts`), in the work area's last row. Read before the queue is, because a toast
              // keeps its five seconds and a read of the queue can take longer than that.
              yield* seeText(page, '#toast', 'Queued')
              // Resting on it holds it (WCAG 2.2.1), so the boxes below are read from the same toast, not a later one.
              yield* Effect.promise(() => page.locator('#toast').hover())
              const listed = yield* entries(page, thread).pipe(Effect.retry({ schedule: Schedule.spaced('100 millis'), times: 40 }))
              assert.lengthOf(listed, 1, 'the ⋯ Land queued the thread once')
              const said = yield* Effect.promise(() => page.locator('#toast').boundingBox())
              if (said === null) return assert.fail('the toast is drawn')
              // Above the bottom bar, past the composer card: it covers neither the words being typed nor the send button.
              const composerBox = yield* Effect.promise(() => page.locator('[data-part="composer-card"]').first().boundingBox())
              const bar = yield* Effect.promise(() => page.locator('#phone-nav').boundingBox())
              const send = yield* Effect.promise(() => page.locator('#send').boundingBox())
              if (composerBox === null || bar === null || send === null) return assert.fail('the composer, the toast and the bar are drawn')
              assert.isAtLeast(said.y, composerBox.y + composerBox.height - 1, 'the toast starts where the composer card ends')
              assert.isAtMost(said.y + said.height, bar.y + 1, 'the toast ends above the bottom bar')
              assert.isAtMost(send.y + send.height, said.y, 'the toast covers no send button')
              assert.isAtLeast(said.x, 0)
              assert.isAtMost(said.x + said.width, viewport.width, 'the toast stays inside the 390 px line')
              for (const control of ['#toast-dismiss', '#toast-undo'])
                if ((yield* Effect.promise(() => page.locator(control).count())) > 0) {
                  const box = yield* Effect.promise(() => page.locator(control).boundingBox())
                  assert.isAtLeast(box?.height ?? 0, 44, `${control} is a 44 px target on the phone`)
                  assert.isAtLeast(box?.width ?? 0, 44, `${control} is a 44 px target on the phone`)
                }
              yield* paths.shoot(page, 'phone-03-land-queued.png')
              yield* Effect.promise(() => page.mouse.move(0, 400))
            }
            yield* Effect.promise(() => page.close())
          }

          // Land itself is proved from the phone's ⋯ above, on the one scratch thread this file has: a bar Land here
          // would find it already queued, and the queue lands it by then, so the bar has nothing left to offer.
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process on a scratch jj repository, Chromium, two viewports and two supervised processes.
      240_000,
    )
  })
})
