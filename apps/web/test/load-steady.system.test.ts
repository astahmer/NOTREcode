import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type Page } from '@playwright/test'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { mintOwnerLink, openThreads, platform, servedBundle, startServe } from '@notrecode/web-testing'

/**
 * A page refresh paints the app once, in its final theme, and nothing moves after (owner 2026-12-04: "ensure there's no
 * FOUC/layout shift on page refresh"). Measured on the real `notre serve` build, where the stylesheet is the built one: a
 * Vite dev page injects its CSS from JavaScript and would prove nothing about what ships.
 *
 * Every reload records, from before the document's first byte (an init script): the `layout-shift` entries the browser
 * reports (CLS) and, on each animation frame, the body's background and the `<html>` scheme. A reload fails on CLS above
 * 0.01, on a frame painted without the stylesheet (a transparent body), or on a frame whose background is not the one
 * the page settles on (the stored theme painted late). Reloads cover warm and cold cache, desktop and phone, the
 * system/light theme and a stored dark theme over a light OS, with a restored thread, a Settings tab and a plugin panel.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/load-r13/<viewport>-<step>.png`.
 */

const viewports = [
  { name: 'desktop', width: 1280, height: 800, touch: false },
  { name: 'phone', width: 390, height: 844, touch: true },
] as const

const repoRoot = `${import.meta.dirname}/../../..`

/** What the init script keeps on `window` from the document's start; read once the page settled. */
interface LoadRecord {
  readonly shifts: Array<{ readonly value: number; readonly at: number; readonly sources: ReadonlyArray<string> }>
  readonly frames: Array<{ readonly at: number; readonly background: string; readonly scheme: string }>
  stop: boolean
}

declare global {
  interface Window {
    __notreLoad?: LoadRecord
  }
}

/** One `layout-shift` source as the browser reports it; the DOM lib has no type for the entry yet. */
interface ShiftSource {
  readonly node: Node | null
  readonly previousRect: DOMRectReadOnly
  readonly currentRect: DOMRectReadOnly
}

/** Runs in every document before its own scripts: the recorder the reload's verdict reads. */
const recorder = () => {
  const record: LoadRecord = { shifts: [], frames: [], stop: false }
  window.__notreLoad = record
  const nameOf = (node: Node | null) => {
    if (!(node instanceof Element)) return node?.nodeName ?? 'gone'
    const marked = node.closest('[id], [data-part], [data-wb-tab], [data-wb-rail], [data-wb-body], [data-wb-group]') ?? node
    const marks = [...marked.attributes].filter(attribute => attribute.name === 'id' || attribute.name.startsWith('data-')).slice(0, 2)
    return `${node.localName} in ${marks.map(attribute => `${attribute.name}=${attribute.value}`).join(' ')}`
  }
  const box = (rect: DOMRectReadOnly) => `${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}×${Math.round(rect.height)}`
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (!('value' in entry) || typeof entry.value !== 'number') continue
      if ('hadRecentInput' in entry && entry.hadRecentInput === true) continue
      const sources: ReadonlyArray<ShiftSource> = 'sources' in entry && Array.isArray(entry.sources) ? entry.sources : []
      record.shifts.push({
        value: entry.value,
        at: Math.round(entry.startTime),
        sources: sources.map(source => `${nameOf(source.node)} ${box(source.previousRect)} → ${box(source.currentRect)}`),
      })
    }
  }).observe({ type: 'layout-shift', buffered: true })
  const frame = () => {
    if (record.stop) return
    const body = document.body
    if (body !== null)
      record.frames.push({
        at: Math.round(performance.now()),
        background: getComputedStyle(body).backgroundColor,
        scheme: document.documentElement.dataset['scheme'] ?? '',
      })
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

/** Thirty more frames after the settle signal, then the record: a late jump still lands inside the window. */
const settledRecord = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      for (let index = 0; index < 30; index += 1) await new Promise(resolve => requestAnimationFrame(resolve))
      const record = window.__notreLoad ?? { shifts: [], frames: [], stop: true }
      record.stop = true
      return { shifts: record.shifts, frames: record.frames, settled: getComputedStyle(document.body).backgroundColor }
    }),
  )

const transparent = 'rgba(0, 0, 0, 0)'

/** What one reload did wrong, in words: the empty list is a steady load. */
const verdict = (record: Pick<LoadRecord, 'shifts' | 'frames'> & { readonly settled: string }) => {
  const problems: Array<string> = []
  const cls = record.shifts.reduce((sum, shift) => sum + shift.value, 0)
  if (cls > 0.01)
    problems.push(
      `CLS ${cls.toFixed(4)}: ${record.shifts.map(shift => `${shift.value.toFixed(4)} at ${shift.at} ms [${shift.sources.join('; ')}]`).join(' | ')}`,
    )
  const unstyled = record.frames.filter(frame => frame.background === transparent)
  if (unstyled.length > 0) problems.push(`${unstyled.length} unstyled frame(s), first at ${unstyled[0]?.at} ms`)
  const wrong = record.frames.filter(frame => frame.background !== transparent && frame.background !== record.settled)
  if (wrong.length > 0)
    problems.push(`${wrong.length} frame(s) in ${wrong[0]?.background} (scheme "${wrong[0]?.scheme}") before ${record.settled}, first at ${wrong[0]?.at} ms`)
  if (record.frames.length === 0) problems.push('no frame was recorded')
  return problems
}

const spawnNotre = (options: { readonly bundle: string; readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [options.bundle, ...options.args], {
            cwd: repoRoot,
            env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0' },
            extendEnv: false,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          }),
        )
        const [stdout, stderr, exit] = yield* Effect.all(
          [child.stdout.pipe(Stream.decodeText, Stream.mkString), child.stderr.pipe(Stream.decodeText, Stream.mkString), child.exitCode],
          { concurrency: 'unbounded' },
        )
        if (Number(exit) !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${exit}: ${stderr}`))

        return stdout
      }),
    )
  })

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts', 'load-r13')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), animations: 'disabled' }))
  })

const seen = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout: 30_000 })
      .catch(async (error: unknown) => {
        const state = await page.evaluate(() => `${location.href} ${document.body.innerText.replace(/\s+/gu, ' ').slice(0, 400)}`).catch(String)
        throw new Error(`${selector} never came; the page: ${state}`, { cause: error })
      }),
  )

const openPage = (browser: Browser, viewport: (typeof viewports)[number]) =>
  Effect.promise(async () => {
    const page = await browser.newPage({
      viewport: { width: viewport.width, height: viewport.height },
      reducedMotion: 'reduce',
      colorScheme: 'light',
      hasTouch: viewport.touch,
      isMobile: viewport.touch,
    })
    await page.addInitScript(recorder)
    return page
  })

/** The theme switch pressed once per mode it steps through (system → light → dark → system), each choice saved. */
const switchTheme = (page: Page, viewport: (typeof viewports)[number], modes: ReadonlyArray<'system' | 'light' | 'dark'>) =>
  Effect.promise(async () => {
    const scope = viewport.touch ? '[data-sidebar="open"] ' : ''
    if (viewport.touch) await page.locator('#open-sidebar').click()
    for (const mode of modes) {
      await page.locator(`${scope}#theme-switch`).click()
      await page.locator(`${scope}#theme-switch[data-theme-mode="${mode}"][data-theme-saved="true"]`).waitFor({ state: 'attached', timeout: 10_000 })
    }
    if (viewport.touch) await page.keyboard.press('Escape')
  })

/**
 * One refresh, warm (the browser's cache as the last load left it) or cold (cache cleared first), recorded until the
 * page is connected and `settle` is drawn. Returns its problems, labelled.
 */
const reload = (options: { readonly page: Page; readonly label: string; readonly cold: boolean; readonly settle: string }) =>
  Effect.gen(function* () {
    const page = options.page
    // The layout this reload restores is the one saved: a refresh inside the save's debounce restores the one before.
    yield* seen(page, '[data-wb-root][data-wb-saved="true"]')
    if (options.cold)
      yield* Effect.promise(async () => {
        const session = await page.context().newCDPSession(page)
        await session.send('Network.clearBrowserCache')
        await session.detach()
      })
    yield* Effect.promise(() => page.reload())
    yield* seen(page, '#connection[data-status="connected"]')
    yield* seen(page, options.settle)
    const record = yield* settledRecord(page)

    return verdict(record).map(problem => `${options.label}${options.cold ? ' (cold)' : ' (warm)'}: ${problem}`)
  })

describe('web: a refresh paints once and holds still', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'no unstyled or wrong-theme frame and CLS ≤ 0.01 across reloads at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-load-steady-' })
          const home = path.join(scratch, 'home')
          const outside = path.join(scratch, 'outside')
          for (const directory of [home, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const serve = yield* Effect.acquireRelease(startServe({ bundle, home, cwd: outside, env: {} }), ({ child }) => child.kill().pipe(Effect.ignore))
          // Settings opens as a tab here, the default a person gets: a tab is part of the restored layout.
          yield* spawnNotre({ bundle, home, args: ['config', 'set', 'web.settingsOpensIn', 'tab'] })
          const title = 'A thread to reload'
          const created = yield* spawnNotre({ bundle, home, args: ['threads', 'new', title] })
          const threadId = created.split('\n')[0]?.trim() ?? ''
          yield* spawnNotre({ bundle, home, args: ['threads', 'send', threadId, 'Plan the release.'] })

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const problems: Array<string> = []
          for (const viewport of viewports) {
            const page = yield* openPage(browser, viewport)
            const link = yield* mintOwnerLink({ url: serve.url, home })
            yield* Effect.promise(() => page.goto(link))
            yield* seen(page, '#connection[data-status="connected"]')

            // A restored thread: open it once, then every reload brings it back from the kept layout.
            yield* openThreads(page, viewport)
            yield* Effect.promise(() => page.locator('#threads li[data-thread]', { hasText: title }).first().click())
            const thread = '#thread-view [data-wb-root]:not([data-wb-loading]) [data-part="composer-card"]'
            yield* seen(page, thread)
            for (const cold of [false, true]) problems.push(...(yield* reload({ page, label: `${viewport.name} thread, system light`, cold, settle: thread })))
            yield* shoot(page, `${viewport.name}-01-thread-light.png`)

            // A stored dark theme over a light OS: the page must paint dark from the first frame, not after its script.
            yield* switchTheme(page, viewport, ['light', 'dark'])
            for (const cold of [false, true]) problems.push(...(yield* reload({ page, label: `${viewport.name} thread, stored dark`, cold, settle: thread })))
            yield* shoot(page, `${viewport.name}-02-thread-dark.png`)
            yield* switchTheme(page, viewport, ['system'])

            if (!viewport.touch) {
              // A Settings tab beside the thread, and a plugin's panel in the left sidebar (Usage, from the rail).
              yield* Effect.promise(() => page.locator('#open-settings[data-opens-in="tab"]').click())
              const settings = '[data-settings-panel] [role="tab"]'
              yield* seen(page, settings)
              for (const cold of [false, true]) problems.push(...(yield* reload({ page, label: `${viewport.name} Settings tab`, cold, settle: settings })))
              yield* shoot(page, `${viewport.name}-03-settings-tab.png`)
              yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item]', { hasText: 'Usage' }).click())
              const usage = '[data-wb-rail="left"] [data-wb-rail-item][aria-selected="true"]'
              yield* seen(page, usage)
              for (const cold of [false, true]) problems.push(...(yield* reload({ page, label: `${viewport.name} Usage panel`, cold, settle: usage })))
              yield* shoot(page, `${viewport.name}-04-plugin-panel.png`)
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(problems, [], 'every refresh paints once, styled, in its final theme, and holds still')
        }).pipe(Effect.scoped),
      // Justified: one served bundle (shared per run), a `notre serve`, three CLI commands and eight recorded reloads.
      240_000,
    )
  })
})
