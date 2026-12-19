import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { railOfferedKey } from '@notrecode/web-plugin/rail-offers'
import { openSession, platform, seeAttached, seeText, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * The chrome around the thread's context column, on the real dev app with a scratch JJ thread that has changes:
 *
 * 1. the Changes card's places menu (the chevron beside Review) opens in the top layer, every row whole inside the window
 *    and drawn on top: the card and the column clipped its left half while it hung off the chevron in place;
 * 2. folding and showing the column keeps the header's diff stat and Share mounted: the slot's `context` param moved into
 *    the islands' params, so every toggle mounted them again and the diff stat drew nothing until its read answered.
 *
 * Screenshots under `apps/web/artifacts/context-chrome/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const title = 'Context chrome scratch thread'

const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-context-chrome-' })
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* fs.writeFileString(path.join(project, 'app.ts'), 'export const app = 1\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

const Created = Schema.Struct({ id: Schema.String })
const CreatedWorkspace = Schema.Struct({ path: Schema.String })

const fixture = (page: Page, project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server)
    assert.isNotNull(token)
    if (server === null || token === null) return ''
    const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
    const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)
    const thread = (yield* decode(Created, yield* call('threads.create', { title, project }))).id
    yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: title }] })
    const workspace = (yield* decode(CreatedWorkspace, yield* call('workspaces.create', { thread, project }))).path
    yield* fs.writeFileString(path.join(workspace, 'app.ts'), 'export const app = 2\nexport const ready = true\n')
    yield* jj({ args: ['describe', '-m', 'feat: the app is ready'], cwd: workspace })
    yield* jj({ args: ['new'], cwd: workspace })
    yield* fs.writeFileString(path.join(workspace, 'notes.md'), '# Notes\n')

    return thread
  })

const openThread = (page: Page, viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.reload())
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* Effect.promise(() =>
      page.waitForFunction(key => (globalThis.localStorage.getItem(key) ?? '').includes('"vcs-history"'), railOfferedKey, { timeout: 45_000 }),
    )
    if (viewport.width < 768) {
      const shown = page.locator(`[data-thread-panel="${thread}"] #thread-title`, { hasText: title })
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
    const threadsTab = page.locator('[data-wb-rail="left"] [data-wb-rail-item]', { hasText: 'Threads' }).first()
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

const placesMenu = '[role="menu"][aria-label="Open Review in"]'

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

/**
 * Marks the header's diff stat and Share, then records every time either leaves the page or the diff stat goes back to
 * loading: a remount does both.
 */
const watchHeader = (page: Page, thread: string) =>
  Effect.promise(() =>
    page.evaluateHandle(scope => {
      const header = document.querySelector(`[data-thread-panel="${scope}"] header`)
      const diff = header?.querySelector('#diff-stat') ?? null
      const share = header?.querySelector('[data-share="open"]') ?? null
      const events: Array<string> = []
      const observer = new MutationObserver(() => {
        if (diff !== null && !diff.isConnected) events.push('diff-stat left')
        if (share !== null && !share.isConnected) events.push('share left')
        if (header?.querySelector('[data-diff-stat="loading"]') != null) events.push('diff-stat loading')
      })
      if (header !== null) observer.observe(header, { childList: true, subtree: true, attributes: true })
      return { events, diff, share, observer }
    }, thread),
  )

const headerEvents = (watched: Effect.Success<ReturnType<typeof watchHeader>>, thread: string) =>
  Effect.promise(() =>
    watched.evaluate((watch, scope) => {
      const header = document.querySelector(`[data-thread-panel="${scope}"] header`)
      watch.observer.disconnect()
      return {
        events: [...new Set<string>(watch.events)],
        sameDiff: header?.querySelector('#diff-stat') === watch.diff,
        sameShare: header?.querySelector('[data-share="open"]') === watch.share,
      }
    }, thread),
  )

describe("web: the context column's chrome", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the places menu shows whole, and folding the column keeps the header chips mounted',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([]), { devArgs: ['--project', project], env: { NOTRECODE_WEB_OWNER: '1' } })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'context-chrome'), { recursive: true })

          const page = yield* open(desktop)
          const thread = yield* fixture(page, project)
          yield* openThread(page, desktop, thread)
          const changes = `[data-thread-panel="${thread}"] [data-part="context-column"] [data-context-card="workspace.changes"]`
          yield* seeAttached(page, `${changes} [data-context-place="review"]`)
          yield* seeAttached(page, `[data-thread-panel="${thread}"] header #diff-stat`)
          yield* seeAttached(page, `[data-thread-panel="${thread}"] header [data-share="open"]`)

          // 1. The places menu beside Review, the card's first action: it opens towards the conversation, whole. A card nobody
          // opened stays on its one line, its actions with it (`ContextCardFolds`): the person opens Changes first.
          yield* Effect.promise(() => page.locator(`${changes} [data-part="context-card-head"][aria-expanded="false"]`).click())
          yield* Effect.promise(() => page.locator(`${changes} [data-context-place="review"]`).click())
          yield* assertPlaceRows(page, desktop)
          yield* paths.shoot(page, 'context-chrome/desktop-01-places-menu.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* waitStep({ page, step: 'the places menu closes', locator: page.locator(placesMenu), state: 'detached' })

          // 2. Fold the column and show it again: the header's chips stay the same elements and never go back to loading.
          const watched = yield* watchHeader(page, thread)
          const found = yield* Effect.promise(() => watched.evaluate(watch => ({ diff: watch.diff !== null, share: watch.share !== null })))
          assert.deepStrictEqual(found, { diff: true, share: true })
          yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-part="context-fold"]`).click())
          // Folded, the column cannot show Land: the header's own "to land" is the signal the header drew the new place.
          yield* seeAttached(page, `[data-thread-panel="${thread}"] header [data-land]`)
          yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-part="context-open"]`).click())
          yield* waitStep({
            page,
            step: 'the column takes Land back',
            locator: page.locator(`[data-thread-panel="${thread}"] header [data-land]`),
            state: 'detached',
          })
          const after = yield* headerEvents(watched, thread)
          assert.deepStrictEqual(after, { events: [], sameDiff: true, sameShare: true }, 'the diff stat and Share stay mounted')
          yield* Effect.promise(() => page.close())

          // 1 on a phone: the sheet's footer holds the card's actions; its menu shows whole above the chevron.
          const small = yield* open(phone)
          yield* openThread(small, phone, thread)
          yield* Effect.promise(() => small.locator(`[data-thread-panel="${thread}"] [data-context-strip]`).click())
          yield* Effect.promise(() => small.locator('[data-part="context-sheet"] [data-context-place="review"]').click())
          yield* assertPlaceRows(small, phone)
          yield* paths.shoot(small, 'context-chrome/phone-01-places-menu.png')
          yield* Effect.promise(() => small.close())

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process on a scratch jj repository, Chromium, two viewports.
      180_000,
    )
  })
})
