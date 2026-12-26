import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { fill, notreCli, openSession, platform, press, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The row under the message box on a phone, in plan mode, as full as it gets: idle, while a turn runs a tool, and with a
 * draft beside that turn (Stop, Steer and Queue side by side). The control that sends or stops is always whole, 44 px and
 * inside the box; names and words give way first, then Approve and the chip's × fold into ⋯, and nothing lies over
 * anything else. The turn is a shell call held open by a gate file.
 *
 * A desktop pane beside other panes holds the same row: there "+" stays round and Approve whole, and the model's name
 * gives way, down to a pane as narrow as a phone.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/agent-loop/artifacts/plan-row/phone-{390,360}-{idle,running,draft}.webp`
 * and `desktop-running.webp`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'phone-390', width: 390, height: 844, touch: true },
  { name: 'phone-360', width: 360, height: 780, touch: true },
]
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
/** The pane as the window gives it, then dragged narrower. */
const paneWidths = [null, 520, 480, 440, 400, 360]

const bar = '[data-part="composer-bar"]'
const Created = Schema.Struct({ id: Schema.String })

/** What is wrong with the row now, in words: a control cut by the box, under `least` px, nameless, cut, or over another one. */
const faults = ({ selector, least }: { readonly selector: string; readonly least: number }) => {
  const row = document.querySelector(selector)
  const card = row?.closest('[data-part="composer-card"]')
  if (row === null || card === null || card === undefined) return ['no message box']
  const edge = card.getBoundingClientRect()
  const controls = [...row.querySelectorAll<HTMLElement>('button, [data-running-tool]')]
    .filter(element => element.checkVisibility({ visibilityProperty: true }) && element.closest('[popover], [role="menu"]') === null)
    .map(element => ({
      name: element.getAttribute('aria-label') ?? element.textContent.trim(),
      button: element.tagName === 'BUTTON',
      box: element.getBoundingClientRect(),
    }))
  const found = controls.flatMap(({ name, button, box }) => [
    ...(name === '' ? ['a control has no name'] : []),
    ...(box.left < edge.left || box.right > Math.min(edge.right, innerWidth)
      ? [`${name} leaves the box: ${Math.round(box.left)} to ${Math.round(box.right)} of ${Math.round(edge.left)} to ${Math.round(edge.right)}`]
      : []),
    ...(button && (box.width < least || box.height < least) ? [`${name} is ${Math.round(box.width)} × ${Math.round(box.height)}`] : []),
  ])
  const inLine = controls.toSorted((a, b) => a.box.left - b.box.left)
  const over = inLine.flatMap(({ name, box }, index) => {
    const next = inLine[index + 1]
    return next !== undefined && next.box.left < box.right - 0.5 ? [`${name} lies under ${next.name}`] : []
  })
  // A box that hides what does not fit, one pixel wide words for screen readers aside. A name may end in … while 40 px of it show.
  const cut = [row, ...row.querySelectorAll<HTMLElement>('*')]
    .filter(element => element.checkVisibility() && element.closest('[popover], [role="menu"]') === null)
    .filter(element => element.clientWidth > 1 && element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== 'visible')
    .filter(element => getComputedStyle(element).textOverflow !== 'ellipsis' || element.clientWidth < 40)
    .map(element => `${element.textContent.trim().slice(0, 40)} is cut: ${element.scrollWidth} px in ${element.clientWidth}`)
  // The plan chip's glyph stays inside the chip where the chip is drawn.
  const glyph = row.querySelector<HTMLElement>('[data-mode="plan"] [aria-hidden="true"]')
  const chip = glyph?.parentElement
  const squeezed =
    glyph?.checkVisibility() === true && chip !== null && chip !== undefined && glyph.getBoundingClientRect().right > chip.getBoundingClientRect().right
      ? ['the plan chip is narrower than its glyph']
      : []
  return [...found, ...over, ...cut, ...squeezed]
}

describe('web: the message box row on a phone in plan mode', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the send and stop controls whole at 390 and 360 px, and folds the rest into the menu',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-plan-row-' })
          const gate = (viewport: Viewport, call: 'first' | 'held') => path.join(gates, `${viewport.name}-${call}`)
          const release = (viewport: Viewport, call: 'first' | 'held') => fs.writeFileString(gate(viewport, call), '')
          yield* Effect.addFinalizer(() =>
            Effect.ignore(Effect.forEach([...viewports, desktop], viewport => Effect.andThen(release(viewport, 'first'), release(viewport, 'held')))),
          )
          /** Starts the turn. The page hears a call only once it listens, so the first one waits until Stop shows and the held one follows it. */
          const holdTurn = (page: Page, viewport: Viewport) =>
            Effect.gen(function* () {
              yield* fill(page, '#message-draft', `Plan on ${viewport.name}`)
              yield* press(page, '#message-draft', 'Enter')
              yield* seeVisible(page, '#interrupt', 30_000)
              yield* release(viewport, 'first')
              yield* Effect.promise(() => page.locator(`[data-running-tool="${viewport.name}-held"]`).waitFor({ state: 'attached', timeout: 30_000 }))
            })
          const script = JSON.stringify(
            [...viewports, desktop].flatMap(viewport => [
              ...(['first', 'held'] as const).map(call => ({
                match: `Plan on ${viewport.name}`,
                toolCalls: [
                  { id: `${viewport.name}-${call}`, name: 'shell_run', params: { command: `while [ ! -e ${gate(viewport, call)} ]; do sleep 0.05; done` } },
                ],
              })),
              { match: `Plan on ${viewport.name}`, text: ['Done.'] },
            ]),
          )
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'plan-row'), { recursive: true })
          const { home, invoke, open, pageErrors, paths } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])],
            ['config', 'set', 'approvals.mode', 'full-access'],
            // The command stays in the turn however slow the host is: by default it leaves it after 30 s.
            ['config', 'set', 'tools.shellDetachAfterMs', '0'],
          ])
            yield* notreCli(home, args)

          const found: Array<string> = []
          for (const viewport of viewports) {
            const thread = yield* Effect.flatMap(invoke('threads.create', { title: `Row at ${viewport.width}` }), Schema.decodeUnknownEffect(Created))
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread.id)}`))
            yield* seeVisible(page, `${bar} [data-part="composer-seat"] button`, 30_000)
            const look = (state: string) =>
              Effect.gen(function* () {
                yield* paths.shoot(page, `plan-row/${viewport.name}-${state}.png`)
                const wrong = yield* Effect.promise(() => page.evaluate(faults, { selector: bar, least: 44 }))
                found.push(...wrong.map(fault => `${viewport.width} px, ${state}: ${fault}`))
              })

            /** The menu's Plan mode entry, on or off: what a person presses, and what leaves plan mode once the × is folded. */
            const pressPlanMode = (then: 'attached' | 'detached') =>
              Effect.gen(function* () {
                yield* Effect.promise(() => page.locator('#composer-more').click())
                yield* Effect.promise(() => page.locator('[data-more-entry="agent-loop.plan"]').click())
                yield* Effect.promise(() => page.locator(`${bar} [data-mode="plan"]`).waitFor({ state: then, timeout: 30_000 }))
              })

            // The turn starts in build mode, where the shell may run, and the person plans in the middle of it.
            yield* holdTurn(page, viewport)
            yield* pressPlanMode('attached')
            yield* look('running')

            yield* fill(page, '#message-draft', 'One more thing')
            yield* Effect.promise(() => page.locator(`${bar}[data-every-send]`).waitFor({ timeout: 10_000 }))
            yield* look('draft')

            // What left the row is in the menu: Approve, and the entry that leaves plan mode.
            if (found.length === 0) {
              yield* Effect.promise(() => page.locator('#composer-more').click())
              yield* seeVisible(page, '[data-more-entry="page:approve-plan"]')
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* pressPlanMode('detached')
              yield* pressPlanMode('attached')
            }

            yield* fill(page, '#message-draft', '')
            yield* release(viewport, 'held')
            yield* seeGone(page, '#interrupt')
            yield* look('idle')
            yield* Effect.promise(() => page.close())
          }

          // The same row on a desktop, where the thread shares the window with the list and the context column.
          const thread = yield* Effect.flatMap(invoke('threads.create', { title: 'Row on a desktop' }), Schema.decodeUnknownEffect(Created))
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread.id)}`))
          yield* seeVisible(page, `${bar} [data-part="composer-seat"] button`, 30_000)
          yield* holdTurn(page, desktop)
          yield* Effect.promise(() => page.locator('#composer-more').click())
          yield* Effect.promise(() => page.locator('[data-more-entry="agent-loop.plan"]').click())
          yield* seeVisible(page, `${bar} [data-plan-approve]`, 30_000)
          for (const draft of ['', 'One more thing']) {
            yield* fill(page, '#message-draft', draft)
            yield* Effect.promise(() => page.locator(draft === '' ? `${bar}:not([data-every-send])` : `${bar}[data-every-send]`).waitFor({ timeout: 10_000 }))
            for (const width of paneWidths) {
              yield* Effect.promise(() =>
                page.evaluate(wide => {
                  const panel = document.querySelector('[data-thread-panel]')
                  if (panel instanceof HTMLElement) panel.style.width = wide === null ? '' : `${String(wide)}px`
                }, width),
              )
              if (width === null && draft === '') yield* paths.shoot(page, 'plan-row/desktop-running.png')
              // The chip's × is the smallest control a mouse gets here.
              const wrong = yield* Effect.promise(() => page.evaluate(faults, { selector: bar, least: 24 }))
              found.push(...wrong.map(fault => `desktop pane ${width ?? 'as it opens'}${draft === '' ? '' : ', with a draft'}: ${fault}`))
            }
          }
          yield* release(desktop, 'held')
          yield* seeGone(page, '#interrupt')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(found, [])
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, then three pages that each start a turn, hold it and let it end.
      180_000,
    )
  })
})
