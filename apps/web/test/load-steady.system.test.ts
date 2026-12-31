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
  firstIslandHeight?: number
  readonly shifts: Array<{
    readonly value: number
    readonly at: number
    readonly sources: ReadonlyArray<string>
    readonly around?: string
    readonly above?: string
    readonly drawn?: string
    /** The timeline island and its rows by height, when a load painted it taller for a moment. */
    readonly island?: string
  }>
  readonly frames: Array<{ readonly at: number; readonly background: string; readonly scheme: string }>
  /** The first frame's page: the body's computed margin, how many stylesheets had applied, what `#app` held, the boxes
   * the frame was laid out as, and the document's scroll. */
  boot?: {
    readonly at: number
    readonly margin: string
    readonly sheets: number
    readonly app: number
    readonly html: string
    readonly body: string
    readonly scroll: string
    readonly documentHeight: number
    readonly viewportHeight: number
    readonly placed: string
    readonly around: string
    readonly above: string
    readonly chain: string
  }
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
  // A shifted node named so the failure says which one moved: its own tag, its classes and its data attributes, the
  // marked ancestor the layout knows it by, and its parent's tag with the height it holds.
  const nameOf = (node: Node | null) => {
    if (!(node instanceof Element)) return node?.nodeName ?? 'gone'
    const marked = node.closest('[id], [data-part], [data-wb-tab], [data-wb-rail], [data-wb-body], [data-wb-group]') ?? node
    const marks = [...marked.attributes].filter(attribute => attribute.name === 'id' || attribute.name.startsWith('data-')).slice(0, 2)
    const own = [
      node.localName,
      ...[...node.classList].slice(0, 3).map(name => `.${name}`),
      ...[...node.attributes]
        .filter(attribute => attribute.name.startsWith('data-'))
        .slice(0, 4)
        .map(attribute => `[${attribute.name}=${attribute.value}]`),
    ].join('')
    const parent = node.parentElement
    const holds = parent === null ? '' : ` (parent ${parent.localName} ${Math.round(parent.getBoundingClientRect().height)}px)`
    // `self` when the node is the marked box itself, `inside` when it is a row in it: the two mean different fixes.
    const where = node === marked ? 'self' : 'inside'
    return `${where} ${own} in ${marks.map(attribute => `${attribute.name}=${attribute.value}`).join(' ')}${holds}`
  }
  const box = (rect: DOMRectReadOnly) => `${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}×${Math.round(rect.height)}`
  /** A box named by what the layout knows it by: its tag, its id or `data-` attribute, its box, and how it flexes. */
  const describes = (element: Element) => {
    const named = [...element.attributes].find(attribute => attribute.name === 'id' || attribute.name.startsWith('data-'))
    const style = getComputedStyle(element)
    return `${element.localName}${named === undefined ? '' : `[${named.name}=${named.value}]`} ${box(element.getBoundingClientRect())} f${style.flexGrow}/${style.flexShrink}/${style.flexBasis}`
  }
  /** The children of the box that holds the conversation: which one takes the room at that instant, and how it flexes. */
  const childrenOf = (element: Element | null) => (element === null ? 'none' : [...element.children].map(describes).join(' | '))
  /**
   * The timeline island and the rows under it, by height alone: a reload paints the island short and then fills it, and
   * the child that takes the difference (44 to 212 to 191 on a phone) is what the fix has to hold or leave out.
   */
  const islandOf = () => {
    const island = document.querySelector('[data-timeline-island]')
    if (island === null) return 'none'
    const tall = (element: Element) => Math.round(element.getBoundingClientRect().height)
    const rows = (element: Element | null) =>
      element === null ? 'none' : [...element.children].map(child => `${describes(child).split(' ')[0]} ${tall(child)}`).join(' | ')
    const messages = island.querySelector('#messages')
    const row = messages === null ? null : ([...messages.children].find(child => child.id.startsWith('turn-')) ?? null)
    return `island ${tall(island)}: ${rows(island)} :: messages ${messages === null ? 0 : tall(messages)}: ${rows(messages)} :: row ${row === null ? 0 : tall(row)}: ${rows(row)}`
  }
  /** What a body child is laid out in, one first-child step at a time: the margin that a box cannot show is here. */
  const chainOf = (element: Element | null, depth = 0): ReadonlyArray<string> => {
    if (element === null || depth > 4) return []
    const style = getComputedStyle(element)
    const own = `${describes(element)} m${style.marginTop} p${style.paddingTop} b${style.borderTopWidth} ${style.display}`
    // A box with padding, a border or a formatting context of its own keeps its child's margin inside.
    const holds = style.paddingTop !== '0px' || style.borderTopWidth !== '0px' || /^(flex|grid|flow-root|inline-block|table|contents)/u.test(style.display)
    return holds ? [own] : [own, ...chainOf(element.firstElementChild, depth + 1)]
  }
  /** The conversation and the boxes it hangs in, up to the page's body: the one that decides how tall it may be. */
  const aboveOf = () => {
    const rows: Array<string> = []
    let current: Element | null = document.querySelector('[data-part="conversation"]')
    for (let step = 0; step < 5 && current !== null; step += 1) {
      rows.push(describes(current))
      current = current.parentElement
    }
    return rows.length === 0 ? 'none' : rows.join(' < ')
  }
  /** What the page holds at this instant: whether the panel was drawn at all when a box moved. */
  const drawnNow = () =>
    `${document.getElementById('app')?.childElementCount ?? 0} app children, ${document.querySelectorAll('[data-wb-root]').length} drawn roots, ${document.querySelectorAll('[data-part="conversation"]').length} conversations, ${document.querySelectorAll('[data-wb-body]').length} panel bodies`
  const bodyChain = () =>
    document.body === null
      ? 'none'
      : [...document.body.children].map(child => `${describes(child)} mt${getComputedStyle(child).marginTop} :: ${chainOf(child).join(' > ')}`).join(' || ')
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (!('value' in entry) || typeof entry.value !== 'number') continue
      if ('hadRecentInput' in entry && entry.hadRecentInput === true) continue
      const sources: ReadonlyArray<ShiftSource> = 'sources' in entry && Array.isArray(entry.sources) ? entry.sources : []
      record.shifts.push({
        value: entry.value,
        at: Math.round(entry.startTime),
        sources: sources.map(source => `${nameOf(source.node)} ${box(source.previousRect)} → ${box(source.currentRect)}`),
        around: childrenOf(document.querySelector('[data-part="conversation"]')),
        above: aboveOf(),
        drawn: drawnNow(),
        island: islandOf(),
      })
    }
  }).observe({ type: 'layout-shift', buffered: true })
  const p = () => [...document.body.querySelectorAll('[data-start-empty]')]
  let first = true
  const frame = () => {
    if (record.stop) return
    const body = document.body
    if (body !== null) {
      // Sample the first visible restored panel, including a frame before its body region mounts.
      if (record.firstIslandHeight === undefined) {
        const column = document.querySelector('[data-thread-panel]:not([data-thread-panel=""]) [data-reload-column]')
        if (column && column.getBoundingClientRect().width > 0) {
          const island = column.querySelector('[data-timeline-island]')
          record.firstIslandHeight = island?.getBoundingClientRect().height ?? (Number.parseFloat(getComputedStyle(column, '::before').minHeight) || 0)
        }
      }
      // The first frame as the recorder found it: what the page was laid out as before anything it waits for arrived.
      if (first) {
        first = false
        const style = getComputedStyle(body)
        const root = getComputedStyle(document.documentElement)
        // The page's start line, when it is drawn: its box and the margin that places it.
        const start = p()[0]
        record.boot = {
          at: Math.round(performance.now()),
          margin: `body ${style.marginTop} ${style.marginRight} ${style.marginBottom} ${style.marginLeft} pad ${style.paddingTop} border ${style.borderTopWidth}`,
          sheets: document.styleSheets.length,
          app: document.getElementById('app')?.childElementCount ?? 0,
          html: `pad ${root.paddingTop} border ${root.borderTopWidth} ${box(document.documentElement.getBoundingClientRect())}`,
          body: `offsetTop ${body.offsetTop} ${box(body.getBoundingClientRect())}`,
          scroll: `${document.scrollingElement?.scrollTop ?? 0}/${document.scrollingElement?.scrollHeight ?? 0} ${document.compatMode} ${body.previousElementSibling?.localName ?? 'none'}`,
          documentHeight: document.scrollingElement?.scrollHeight ?? 0,
          viewportHeight: innerHeight,
          placed: `${style.position} ${style.top} ${style.transform} head ${getComputedStyle(document.head).display} start ${start === undefined ? 'none' : `${box(start.getBoundingClientRect())} ${getComputedStyle(start).marginTop}`}`,
          around: childrenOf(document.querySelector('[data-part="conversation"]')),
          above: aboveOf(),
          chain: bodyChain(),
        }
      }
      record.frames.push({
        at: Math.round(performance.now()),
        background: getComputedStyle(body).backgroundColor,
        scheme: document.documentElement.dataset['scheme'] ?? '',
      })
    }
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

/** Thirty more frames after the settle signal, then the record: a late jump still lands inside the window. */
const settledRecord = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      for (let index = 0; index < 30; index += 1) await new Promise(resolve => requestAnimationFrame(resolve))
      const record: LoadRecord = window.__notreLoad ?? { shifts: [], frames: [], stop: true }
      record.stop = true
      // An absent `boot` stays absent: the record's type takes no explicit undefined.
      return {
        firstIslandHeight: record.firstIslandHeight,
        shifts: record.shifts,
        frames: record.frames,
        ...(record.boot === undefined ? {} : { boot: record.boot }),
        settled: getComputedStyle(document.body).backgroundColor,
      }
    }),
  )

const transparent = 'rgba(0, 0, 0, 0)'

/**
 * What stood around a shift, as its own lines so none is cut short: the conversation's children at the first frame and
 * at each shift (only the ones whose box changed, so the line that took the room shows), and what each body child is
 * laid out in, one first-child step at a time.
 */
const probe = (record: Pick<LoadRecord, 'shifts' | 'boot'>): ReadonlyArray<string> => {
  const lines: Array<string> = []
  if (record.boot !== undefined) {
    for (const child of record.boot.around.split(' | ')) lines.push(`at the first frame, conversation: ${child}`)
    for (const child of record.boot.chain.split(' || ')) lines.push(`at the first frame, body: ${child}`)
  }
  lines.push(`at the first frame, above the conversation: ${record.boot?.above ?? 'none'}`)
  let above = record.boot?.above
  let before = new Map<string, string>()
  for (const shift of record.shifts) {
    if (shift.around === undefined) continue
    const now = new Map(
      shift.around.split(' | ').map(child => {
        const [name, ...rest] = child.split(' ')
        return [name ?? child, rest.join(' ')] as const
      }),
    )
    if (shift.drawn !== undefined) lines.push(`at ${shift.at} ms, drawn: ${shift.drawn}`)
    // The island's own growth is the phone's biggest move: its rows by height say which child takes the difference.
    if (shift.island !== undefined && shift.sources.some(source => source.includes('data-timeline-island')))
      lines.push(`at ${shift.at} ms, island: ${shift.island}`)
    if (shift.above !== undefined && shift.above !== above) {
      above = shift.above
      lines.push(`at ${shift.at} ms, above the conversation: ${shift.above}`)
    }
    for (const [name, box] of now) {
      const was = before.get(name)
      if (was === box) continue
      lines.push(`at ${shift.at} ms, conversation: ${name} ${was === undefined ? '' : `was ${was}, `}${box}`)
    }
    before = now
  }
  return lines
}

/** What one reload did wrong, in words: the empty list is a steady load. */
const verdict = (record: Pick<LoadRecord, 'shifts' | 'frames' | 'boot'> & { readonly settled: string }) => {
  const problems: Array<string> = []
  const cls = record.shifts.reduce((sum, shift) => sum + shift.value, 0)
  const boot =
    record.boot === undefined
      ? ''
      : `first frame: body margin ${record.boot.margin}, ${record.boot.sheets} stylesheet(s), #app ${record.boot.app}, html ${record.boot.html}, body ${record.boot.body}, scroll ${record.boot.scroll}, ${record.boot.placed}; `
  if (cls > 0.01) problems.push(`${boot}CLS ${cls.toFixed(4)}: ${record.shifts.map(shift => `${shift.value.toFixed(4)} at ${shift.at} ms`).join(' | ')}`)
  // One line per moved box, so a long name or a deep parent is never cut off by the log's width.
  for (const shift of record.shifts) for (const source of shift.sources) if (shift.value > 0.0005) problems.push(`at ${shift.at} ms, moved: ${source}`)
  if (cls > 0.01) problems.push(...probe(record))
  // A first frame laid out taller than the window means a margin escaped the body: the page then moves up by that much
  // when the box that carried it goes (`0,8 -> 0,0` was `#app:empty`'s own 8 px, `base.css`).
  const grown = record.boot === undefined ? 0 : record.boot.documentHeight - record.boot.viewportHeight
  if (grown > 0)
    problems.push(
      `the first frame is ${grown}px taller than the window (${record.boot?.documentHeight} over ${record.boot?.viewportHeight}): a margin escaped the body`,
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
const reload = (options: { readonly page: Page; readonly label: string; readonly cold: boolean; readonly settle: string; readonly thread?: boolean }) =>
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
    const island = page.locator('[data-timeline-island]:has([data-message-id])').first()
    const before = options.thread ? yield* Effect.promise(() => island.evaluate(node => node.getBoundingClientRect().height)) : undefined
    yield* Effect.promise(() => page.reload())
    yield* seen(page, '#connection[data-status="connected"]')
    yield* seen(page, options.settle)
    const record = yield* settledRecord(page)

    const problems = verdict(record)
    if (before !== undefined) {
      if (record.firstIslandHeight === undefined || Math.abs(record.firstIslandHeight - before) > 1)
        problems.push(`first panel frame held ${record.firstIslandHeight ?? 'no'} px of the previous ${before}px island`)
      const released = yield* Effect.promise(() => island.evaluate(node => getComputedStyle(node).minHeight))
      if (released === `${before}px`) problems.push('the loaded island still holds the reload height')
    }

    return problems.map(problem => `${options.label}${options.cold ? ' (cold)' : ' (warm)'}: ${problem}`)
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
            for (const cold of [false, true])
              problems.push(...(yield* reload({ page, label: `${viewport.name} thread, system light`, cold, settle: thread, thread: true })))
            yield* shoot(page, `${viewport.name}-01-thread-light.png`)

            // A stored dark theme over a light OS: the page must paint dark from the first frame, not after its script.
            yield* switchTheme(page, viewport, ['light', 'dark'])
            for (const cold of [false, true])
              problems.push(...(yield* reload({ page, label: `${viewport.name} thread, stored dark`, cold, settle: thread, thread: true })))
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
