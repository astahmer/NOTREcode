import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Schema, Stdio } from 'effect'
import { type Page, chromium } from '@playwright/test'

/**
 * The phone quick actions fan under a phone-like CPU (owner, 2026-12-21: the button's animation felt laggy). Drives an
 * already running page at 390 × 844 with the CPU slowed `slowdown`×, holds the corner button, sweeps the finger over
 * every bubble and back, then releases off the bubbles. `hoverMs` is the pointer move to the bubble marked hovered;
 * `hoverGrownMs` to the bubble drawn at 95 % of its hovered size. One JSON line, medians over runs; no timing assertion.
 */

const metricNames = ['ScriptDuration', 'RecalcStyleDuration', 'LayoutDuration', 'TaskDuration'] as const

/** Frame gaps, long tasks and, per hovered bubble, the time from the pointer move to the bubble marked hovered. */
const watch = (page: Page) =>
  page.evaluate(() => {
    const frames: Array<number> = []
    const longTasks: Array<number> = []
    const hover: Array<number> = []
    const settle: Array<number> = []
    const state = { frames, longTasks, hover, settle, moveAt: 0, opened: 0, down: 0 }
    // A `fan-read` event writes the numbers on the body as JSON, which the bench decodes.
    document.addEventListener('fan-read', () => void (document.body.dataset['quickFan'] = JSON.stringify(state)))
    let last = performance.now()
    const tick = (now: number) => {
      state.frames.push(now - last)
      last = now
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) state.longTasks.push(entry.duration)
    }).observe({ type: 'longtask' })
    document.addEventListener('pointerdown', () => void (state.down = performance.now()), { capture: true })
    document.addEventListener('pointermove', () => void (state.moveAt = performance.now()), { capture: true })
    new MutationObserver(records => {
      for (const record of records) {
        const target = record.target
        if (!(target instanceof HTMLElement)) continue
        if (record.attributeName === 'data-hovered' && target.dataset['hovered'] === 'true') {
          const movedAt = state.moveAt
          state.hover.push(performance.now() - movedAt)
          // Until the hovered bubble has visibly grown: its rendered width past 95 % of the hovered scale's growth.
          const rest = 44
          const grown = rest + (rest * 1.18 - rest) * 0.95
          const settle = () => {
            if (target.dataset['hovered'] !== 'true') return
            if (target.getBoundingClientRect().width >= grown) state.settle.push(performance.now() - movedAt)
            else requestAnimationFrame(settle)
          }
          requestAnimationFrame(settle)
        }
        if (record.attributeName === 'data-open' && target.dataset['open'] === 'true' && state.opened === 0) state.opened = performance.now() - state.down
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-hovered', 'data-open'] })
  })

const Gaps = Schema.Array(Schema.Number)
const FanRead = Schema.Struct({ frames: Gaps, longTasks: Gaps, hover: Gaps, settle: Gaps, opened: Schema.Number })

const run = async (page: Page, url: string, slowdown: number) => {
  await page.goto(url)
  await page.locator('#phone-nav-threads').click()
  const button = page.locator('#phone-nav-new')
  await button.waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForTimeout(1_500)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: slowdown })
  await watch(page)
  const read = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics')
    return Object.fromEntries(metricNames.map(name => [name, (metrics.find(metric => metric.name === name)?.value ?? 0) * 1000]))
  }
  const before = await read()
  const box = await button.boundingBox()
  if (box === null) throw new Error('no corner button')
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.move(centre.x, centre.y)
  await page.mouse.down()
  await page.locator('#phone-quick-menu[data-open="true"]').waitFor({ timeout: 10_000 })
  await page.waitForTimeout(400)
  const bubbles = await page.locator('#phone-quick-menu [data-quick-index]').evaluateAll(nodes =>
    nodes.map(node => {
      const rect = node.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }),
  )
  for (const target of [...bubbles, ...bubbles.toReversed()]) {
    await page.mouse.move(target.x, target.y, { steps: 6 })
    await page.waitForTimeout(120)
  }
  await page.mouse.move(centre.x, centre.y, { steps: 4 })
  await page.mouse.up()
  await page.waitForTimeout(400)
  const after = await read()
  const fan = Schema.decodeUnknownSync(FanRead)(
    JSON.parse(
      await page.evaluate(() => {
        document.dispatchEvent(new Event('fan-read'))
        return document.body.dataset['quickFan'] ?? ''
      }),
    ),
  )
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  const frames = fan.frames.slice(1).toSorted((a, b) => a - b)
  return {
    holdToOpenMs: fan.opened,
    hoverMs: median(fan.hover),
    hoverWorstMs: Math.max(0, ...fan.hover),
    hoverGrownMs: median(fan.settle),
    hoverGrownWorstMs: Math.max(0, ...fan.settle),
    frameP95Ms: frames[Math.floor(frames.length * 0.95)] ?? Number.NaN,
    framesOver33: frames.filter(gap => gap > 33.4).length,
    longestTaskMs: Math.max(0, ...fan.longTasks),
    scriptMs: after['ScriptDuration']! - before['ScriptDuration']!,
    styleMs: after['RecalcStyleDuration']! - before['RecalcStyleDuration']!,
    layoutMs: after['LayoutDuration']! - before['LayoutDuration']!,
  }
}

const median = (values: ReadonlyArray<number>) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN
const round = (value: number) => Math.round(value * 10) / 10

const measure = async (url: string, runs: number, slowdown: number) => {
  const browser = await chromium.launch()
  try {
    const samples: Array<Awaited<ReturnType<typeof run>>> = []
    for (let index = 0; index < runs; index += 1) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true })
      try {
        samples.push(await run(await context.newPage(), url, slowdown))
      } finally {
        await context.close()
      }
    }
    const first = samples[0]
    if (first === undefined) return {}
    const fields = Object.keys(first).filter((key): key is keyof typeof first => key in first)
    return Object.fromEntries(fields.map(key => [key, round(median(samples.map(sample => sample[key])))]))
  } finally {
    await browser.close()
  }
}

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const url = args[0]
  if (url === undefined) return yield* Effect.fail(new Error('Usage: node verification/bench/quick-actions-fan/fan.ts <page url> [runs=5] [slowdown=4]'))
  const runs = Number(args[1] ?? 5)
  const slowdown = Number(args[2] ?? 4)
  const results = yield* Effect.tryPromise(() => measure(url, runs, slowdown))
  yield* Effect.sync(() => console.log(JSON.stringify({ unit: 'ms (median over runs)', runs, slowdown, ...results })))
})

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
