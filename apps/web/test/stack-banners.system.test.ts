import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openSession, openStatus, pairedTools, platform, seeAttached, seeText, seeVisible, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import { bannerFixture, runBannerAlignment, withBannerTurns } from './banner-alignment-cases.ts'

/**
 * DSH's process and subagent rows in the stack above the composer (owner round 6, r6-img4/5), on the real dev app with
 * real data: a thread that started a background process (`processes.start` with the thread named, a loop that prints a
 * line a second) and delegated one task (`agent.delegate`) whose child is held in a tool call by the scratch plugin
 * `fixtures/g2-held-tool.ts` until the test opens its gate, so the child keeps working for as long as the test looks.
 * Each row is its owning plugin's slot item of `thread.composer.dock`:
 *
 * 1. processes' row: its title, the command line, a duration that grows; unfolded, the output as it is written, Started by
 *    this thread, and Stop, which stops the process;
 * 2. no delegation line while the child runs (owner 2026-12-17: one place per running thing; the child is its turn's
 *    subagent list and the Subagents card).
 *
 * Screenshots under `apps/web/artifacts/stack-banners/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'phone', width: 390, height: 844, touch: true },
  { name: 'desktop', width: 1280, height: 800 },
]

const title = 'Stack banners scratch thread'
const childTitle = 'Tab + button and tab menu'
const latest = 'Now tab-menu.ts: title field view + focus command; hide Edit title in docks.'
const processName = 'stack-banner-loop'

/** The scratch plugin that holds a tool call until a file exists: the child's call is out while the test looks. */
const fixture = `${import.meta.dirname}/fixtures/g2-held-tool.ts`

/** The child's two steps, matched by its task: one held call with its message, then its answer once released. */
const script = JSON.stringify([
  { match: 'Tab \\+ button', text: [latest], toolCalls: [{ name: 'g2_hold', params: {} }] },
  { match: 'Tab \\+ button', text: ['Done.'] },
  { match: 'Composer row', toolCalls: [{ name: 'g2_hold', params: {} }] },
])

const cliMain = `${import.meta.dirname}/../../cli/src/main.ts`

/** One `notre` command on the session's home that must work: anything else is the environment, not the behavior. */
const notre = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [code, output] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cliMain, ...options.args], {
            cwd: options.home,
            env: { HOME: options.home, NOTRECODE_HOME: options.home },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        return yield* Effect.all([handle.exitCode, Stream.merge(handle.stdout, handle.stderr).pipe(Stream.decodeText, Stream.mkString)], {
          concurrency: 'unbounded',
        })
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${code}: ${output}`))
  })

const Created = Schema.Struct({ id: Schema.String })
const Delegated = Schema.Struct({ children: Schema.Array(Schema.Struct({ threadId: Schema.String, runId: Schema.String })) })
const Listed = Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String }))
const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

/** The dev server's door, as the page's own connection calls it. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/** The working thread, through the app's own operations: one running process of the thread and one held child. */
const makeFixture = (page: Page, cwd: string) =>
  Effect.gen(function* () {
    const call = yield* door(page)
    const thread = (yield* decode(Created, yield* call('threads.create', { title }))).id
    yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: title }] })
    // Nothing outlives the test: the process stops, and the supervisor with it, before the dev server goes.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* call('processes.stop', { name: processName }).pipe(Effect.ignore)
        yield* call('processes.shutdown', { confirm: true }).pipe(Effect.ignore)
      }),
    )
    yield* call('processes.start', {
      name: processName,
      command: 'i=0; while [ $i -lt 600 ]; do i=$((i+1)); echo "line $i of the loop"; sleep 1; done',
      cwd,
      thread,
    })
    const delegated = yield* decode(
      Delegated,
      yield* call('agent.delegate', { threadId: thread, tasks: [{ task: 'Tab + button and tab menu: add the + and its menu.', title: childTitle }] }),
    )
    const child = delegated.children[0]
    if (child === undefined) return yield* Effect.die(new Error('agent.delegate answered no child'))

    return { thread, child, call }
  })

/**
 * Opens the fixture's thread: on a phone from the Threads list's row, as a person does; on a desktop through the page's own
 * `page.thread.open` command (the desktop list groups a thread with no project apart).
 */
const openThread = (page: Page, viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    yield* seeAttached(page, '#connection[data-status="connected"]')
    const shown = page.locator(`[data-thread-panel="${thread}"] #thread-title`, { hasText: title })
    if (viewport.touch !== true) {
      const { call } = yield* pairedTools(page, viewport)
      const opened = yield* call('page.thread.open', { threadId: thread })
      assert.isFalse(opened.isError, opened.content[0]?.text)
      yield* Effect.promise(() => shown.waitFor({ timeout: 20_000 }))
      return
    }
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
  })

const box = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().boundingBox())
const innerText = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().innerText())

/** Waits until an element's text is no longer what it was: a duration that grows, output that arrives. */
const seeChange = (page: Page, selector: string, before: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ({ selector, before }) => {
        const text = document.querySelector(selector)?.textContent ?? ''
        return text !== '' && text !== before
      },
      { selector, before },
      { timeout: 15_000 },
    ),
  )

interface Box {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly right: number
  readonly bottom: number
}
const intersects = (left: Box, right: Box) =>
  left.x < right.right - 0.5 && right.x < left.right - 0.5 && left.y < right.bottom - 0.5 && right.y < left.bottom - 0.5

interface Item {
  readonly key: string
  readonly own: Box
  readonly bounds: Box
}
interface RowGeometry {
  readonly contentWidth: number
  readonly content: Box
  readonly items: ReadonlyArray<Item>
}

/** The composer's control row: every visible control's painted box and the composer's own content box. */
const rowGeometry = (page: Page, panel: string) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const root = document.querySelector(selector)
      const card = root?.querySelector('[data-part="composer-card"]')
      const bar = root?.querySelector('[data-part="composer-bar"]')
      if (root === null || card === null || bar === null || root === undefined || card === undefined || bar === undefined) return null
      const box = (element: Element): Box => {
        const rect = element.getBoundingClientRect()
        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height, right: rect.right, bottom: rect.bottom }
      }
      const visible = (element: Element) => {
        if (element instanceof HTMLElement && !element.checkVisibility({ visibilityProperty: true })) return false
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return rect.width > 1 && rect.height > 1 && style.display !== 'none' && style.visibility !== 'hidden'
      }
      const union = (boxes: ReadonlyArray<Box>): Box => {
        const left = Math.min(...boxes.map(each => each.x))
        const top = Math.min(...boxes.map(each => each.y))
        const right = Math.max(...boxes.map(each => each.right))
        const bottom = Math.max(...boxes.map(each => each.bottom))
        return { x: left, y: top, w: right - left, h: bottom - top, right, bottom }
      }
      const style = getComputedStyle(card)
      const cardRect = box(card)
      const contentX = cardRect.x + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)
      const contentY = cardRect.y + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop)
      const contentRight = cardRect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight)
      const contentBottom = cardRect.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom)
      const content: Box = {
        x: contentX,
        y: contentY,
        w: contentRight - contentX,
        h: contentBottom - contentY,
        right: contentRight,
        bottom: contentBottom,
      }
      const items: Item[] = []
      for (const element of bar.querySelectorAll('button, [data-running-tool], [data-meter-toggle]')) {
        if (!visible(element)) continue
        const own = box(element)
        const boxes = [own, ...[...element.querySelectorAll('*')].filter(visible).map(box)]
        items.push({
          key: element.closest('[data-ui-item]')?.getAttribute('data-ui-item') ?? element.getAttribute('data-part') ?? element.id,
          own,
          bounds: union(boxes),
        })
      }
      return { contentWidth: content.w, content, items } satisfies RowGeometry
    }, panel),
  )

const assertComposerRow = (label: string, measured: RowGeometry | null, phone: boolean) => {
  assert.isNotNull(measured, `${label}: the composer bar is drawn`)
  if (measured === null) return
  const { items, content } = measured
  for (let index = 0; index < items.length; index += 1) {
    for (let other = index + 1; other < items.length; other += 1) {
      const left = items[index]
      const right = items[other]
      if (left === undefined || right === undefined) continue
      assert.isFalse(
        intersects(left.bounds, right.bounds),
        `${label}: ${left.key} and ${right.key} do not intersect: ${JSON.stringify(left.bounds)} / ${JSON.stringify(right.bounds)}`,
      )
    }
  }
  for (const item of items) {
    assert.isAtLeast(item.bounds.x, content.x - 0.5, `${label}: ${item.key} starts inside the composer's content box`)
    assert.isAtMost(item.bounds.right, content.right + 0.5, `${label}: ${item.key} ends inside the composer's content box`)
  }
  const rightmost = items.reduce<Item | null>((found, item) => (found === null || item.bounds.right > found.bounds.right ? item : found), null)
  assert.isNotNull(rightmost, `${label}: the row has controls`)
  assert.isAtMost(rightmost?.bounds.right ?? 0, content.right + 0.5, `${label}: the last control stays inside the composer's content box`)
  for (const key of ['core:send', 'core:more']) {
    const item = items.find(each => each.key === key)
    assert.isDefined(item, `${label}: ${key} is drawn`)
    if (item === undefined) continue
    assert.isAtLeast(item.own.w, phone ? 44 : 30, `${label}: ${key} keeps its whole size`)
    assert.isAtMost(Math.abs(item.bounds.w - item.own.w), 1, `${label}: ${key} keeps its whole content inside its box`)
    assert.isAtLeast(item.own.x, content.x - 0.5, `${label}: ${key} starts inside the composer`)
    assert.isAtMost(item.own.right, content.right + 0.5, `${label}: ${key} ends inside the composer`)
  }
}

const composerWidths = [
  { width: 1280, target: 490 },
  { width: 1400, target: 600 },
  { width: 1600, target: 720 },
] as const

describe("web: DSH's process and subagent rows above the composer", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the thread’s process row comes from its plugin (fold, duration, output, Stop), and a running child adds no line of its own',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-stack-banners-' })
          const gate = path.join(scratch, 'released')
          const { open, paths, pageErrors, home } = yield* openSession(withBannerTurns(script), {
            env: {
              NOTRECODE_WEB_PLUGINS: `${fixture},${bannerFixture}`,
              NOTRECODE_G2_GATE: gate,
              NOTRECODE_G2_GATE_TIMEOUT_MS: '600000',
              NOTRECODE_BANNER_READY: path.join(scratch, 'banner-ready'),
              NOTRECODE_BANNER_GATE: path.join(scratch, 'banner-released'),
              NOTRECODE_BANNER_GATE_TIMEOUT_MS: '600000',
            },
            browserArgs: webmcpBrowser,
          })
          // The default agent may call the held tools: the child and the banner threads run them.
          yield* notre({
            home,
            args: ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['g2.hold', 'banner.pause', 'banner.hold'] }])],
          })
          // The child is released last, so its turn ends before the dev server goes.
          yield* Effect.addFinalizer(() => fs.writeFileString(gate, 'released').pipe(Effect.ignore))
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* Effect.forEach(['stack-banners', 'banner-align'], name => fs.makeDirectory(path.join(paths.artifacts, name), { recursive: true }))
          yield* runBannerAlignment({ open, paths, scratch })
          const setup = yield* open(viewports[1]!)
          const { thread, call } = yield* makeFixture(setup, scratch)
          yield* Effect.promise(() => setup.close())

          const pages = new Map<string, Page>()
          // The desktop pairs its WebMCP tab before the phone page opens: pairing is per page, and the phone's page
          // arriving first left the desktop's pairing id bound to the other tab.
          for (const viewport of [viewports[1]!, viewports[0]!]) {
            const page = yield* open(viewport)
            yield* openThread(page, viewport, thread)
            const panel = `[data-thread-panel="${thread}"]`
            yield* openStatus(page, panel)
            yield* seeVisible(page, `${panel} [data-process-row="${processName}"]`, 30_000)
            yield* seeVisible(page, `${panel} [data-part="composer-bar"]`, 30_000)
            pages.set(viewport.name, page)
          }
          const phone = pages.get('phone')
          const desktop = pages.get('desktop')
          assert.isDefined(phone, 'the phone page is open')
          assert.isDefined(desktop, 'the desktop page is open')
          if (phone === undefined || desktop === undefined) return
          const panel = `[data-thread-panel="${thread}"]`
          yield* seeVisible(desktop, `${panel} [data-context-slot="column"]`, 30_000)

          // The composer's control row stays inside the card: idle at the phone and at the desktop widths.
          assertComposerRow('phone idle', yield* rowGeometry(phone, panel), true)
          for (const width of composerWidths) {
            yield* Effect.promise(() => desktop.setViewportSize({ width: width.width, height: 800 }))
            const measured: RowGeometry | null = yield* rowGeometry(desktop, panel)
            assert.isNotNull(measured, `desktop idle ${width.width}: the composer bar is drawn`)
            if (measured !== null)
              assert.isAtMost(
                Math.abs(measured.contentWidth - width.target),
                25,
                `desktop idle ${width.width}: the composer is about ${width.target} px wide (got ${measured.contentWidth})`,
              )
            assertComposerRow(`desktop idle ${width.width}`, measured, false)
          }
          yield* Effect.promise(() => desktop.setViewportSize({ width: 1280, height: 800 }))

          // A parent turn held in the same tool: the row runs Stop while both pages watch, and the desktop's shows the
          // running tool's clock. A phone's row has no room for the clock.
          yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Composer row' }] })
          yield* call('agent.run', { threadId: thread })
          yield* seeVisible(desktop, `${panel} [data-running-tool]`, 30_000)
          yield* seeAttached(phone, `${panel} [data-running-tool]`)
          assertComposerRow('phone running', yield* rowGeometry(phone, panel), true)
          for (const width of composerWidths) {
            yield* Effect.promise(() => desktop.setViewportSize({ width: width.width, height: 800 }))
            assertComposerRow(`desktop running ${width.width}`, yield* rowGeometry(desktop, panel), false)
          }
          yield* Effect.promise(() => desktop.setViewportSize({ width: 1280, height: 800 }))

          for (const viewport of viewports) {
            const page = pages.get(viewport.name)
            if (page === undefined) continue
            const processRow = `${panel} [data-process-row="${processName}"]`

            // The running child is listed under the thread's line, so the line is high: the open box sits right on it and
            // covers neither the line nor the child. A phone's is a sheet from the foot of the screen, over the message box.
            const placed = yield* Effect.promise(() =>
              page.evaluate(
                async ({ panel, sheet }) => {
                  const read = () => {
                    const edges = (selector: string) => {
                      const box = document.querySelector(`${panel} ${selector}`)?.getBoundingClientRect()
                      return box === undefined ? null : { top: Math.round(box.top), bottom: Math.round(box.bottom) }
                    }
                    const status = edges('[data-part="thread-status"][data-open]')
                    const line = edges('[data-part="working"] [data-part="thread-line"]')
                    const gap = status === null || line === null ? null : line.top - status.bottom
                    const composer = edges('[data-part="composer-card"]')
                    const onLine = gap !== null && gap >= 0 && gap <= 8
                    const overComposer = status !== null && composer !== null && status.bottom >= composer.bottom
                    return { ok: sheet ? overComposer : onLine, gap, status, line, composer }
                  }
                  // The box follows on the next frames: a reading that fits ends the wait, the last one says what is wrong.
                  const until = performance.now() + 5_000
                  while (!read().ok && performance.now() < until) await new Promise(resolve => requestAnimationFrame(resolve))
                  return read()
                },
                { panel, sheet: viewport.touch === true },
              ),
            )
            assert.isTrue(placed.ok, `${viewport.name}: Status is in its place: ${JSON.stringify(placed)}`)

            // Folded: the command line and a duration that grows.
            assert.match(yield* innerText(page, `${processRow} [data-process-row-part="command"]`), /^i=0; while/u)
            const before = yield* innerText(page, `${processRow} [data-process-row-part="duration"]`)
            yield* seeChange(page, `${processRow} [data-process-row-part="duration"]`, before)
            // One place per running thing (owner 2026-12-17): the child is its turn's list and the Subagents card, never
            // a dock line of its own.
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${panel} [data-subagent-rows]`).count()), 0)

            const processBox = yield* box(page, processRow)
            assert.isNotNull(processBox)
            if (processBox === null) return
            const panelBox = yield* box(page, panel)
            assert.isNotNull(panelBox)
            assert.isAtMost(
              processBox.x + processBox.width,
              (panelBox?.x ?? 0) + (panelBox?.width ?? 0) + 1,
              'the row fits its thread panel: its line is cut, never wider',
            )

            if (viewport.touch === true) {
              // A phone: the page never pans sideways, one line per row, and every control a 44 px target.
              const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
              assert.isAtMost(overflow, 0, `the page never pans sideways (${overflow} px)`)
              assert.isAtMost(processBox.height, 48, `the folded process row is one line (${processBox.height} px)`)
              for (const control of [`${processRow} [data-process-row-action="toggle"]`, `${processRow} [data-process-row-action="open"]`]) {
                const target = yield* box(page, control)
                assert.isAtLeast(target?.height ?? 0, 44, `${control} is a 44 px target`)
                assert.isAtLeast(target?.width ?? 0, 44, `${control} is a 44 px target`)
              }
              yield* paths.shoot(page, 'stack-banners/phone-01-folded.png')
              yield* Effect.promise(() => page.close())
              continue
            }

            yield* paths.shoot(page, 'stack-banners/desktop-01-folded.png')

            // Unfolded: the process's output as it is written.
            yield* Effect.promise(() => page.locator(`${processRow} [data-process-row-action="toggle"]`).click())
            yield* seeText(page, `${processRow} [data-process-row-part="output"]`, 'of the loop')
            const output = yield* innerText(page, `${processRow} [data-process-row-part="output"]`)
            yield* seeChange(page, `${processRow} [data-process-row-part="output"]`, output)
            yield* seeText(page, processRow, 'Started by this thread')
            yield* paths.shoot(page, 'stack-banners/desktop-02-open.png')

            // Stop stops the process: its row leaves the stack and the record says stopped.
            yield* Effect.promise(() => page.locator(`${processRow} [data-process-row-action="stop"]`).click())
            yield* Effect.promise(() => page.locator(processRow).waitFor({ state: 'detached', timeout: 20_000 }))
            const listed = yield* decode(Listed, yield* call('processes.list', { thread }))
            assert.strictEqual(listed.find(each => each.name === processName)?.status, 'stopped')

            yield* fs.writeFileString(gate, 'released')
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium at two viewports, a supervised process, a held child and a held parent turn.
      300_000,
    )
  })
})
