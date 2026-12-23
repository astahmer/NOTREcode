import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Stdio } from 'effect'
import { type Browser, chromium } from '@playwright/test'
import { productionServer } from '../tti/production.ts'

/**
 * What a person sees while the served page reloads a restored layout: navigation start → the shell's first frame, the
 * kernel socket, the plugins' UI registered, every rail item and tab wearing its final title and the shown panel's body
 * drawn. The page records each frame's tab titles and states itself (`probe`), so a title that changes after the first
 * frame (a raw kind id replaced by the kind's title) and a "No plugin provides" alert that later goes away are counted,
 * not guessed from a screenshot.
 */

interface Frame {
  readonly at: number
  readonly tabs: string
  readonly plugins: string | null
  readonly gone: number
  readonly loading: number
}

interface RefreshProbe {
  readonly frames: Array<Frame>
  socketAt: number | undefined
  firstMessageAt: number | undefined
  messages: number
  /** Each call the page sent on the socket: its operation, when it left and when its first answer came. */
  readonly calls: Record<string, { readonly operation: string; readonly sent: number; answered: number | undefined }>
  readonly longTasks: Array<{ readonly start: number; readonly duration: number }>
}

declare global {
  var __refresh: RefreshProbe | undefined
}

/** Runs before the page's scripts: one record per frame whose tabs, plugin state or placeholders changed. */
const probe = () => {
  const state: RefreshProbe = { frames: [], socketAt: undefined, firstMessageAt: undefined, messages: 0, calls: {}, longTasks: [] }
  globalThis.__refresh = state
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) state.longTasks.push({ start: Math.round(entry.startTime), duration: Math.round(entry.duration) })
  }).observe({ type: 'longtask', buffered: true })
  // oxlint-disable-next-line antislop/no-passthrough-variable -- the page's own socket class, taken before the wrapper replaces it.
  const Native = WebSocket
  globalThis.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | Array<string>) {
      super(url, protocols)
      this.addEventListener('open', () => {
        state.socketAt ??= performance.now()
      })
      this.addEventListener('message', event => {
        state.firstMessageAt ??= performance.now()
        state.messages += 1
        // One line per frame: the server joins frames it sends close together.
        for (const frame of typeof event.data === 'string' ? event.data.split('\n') : []) {
          const id = /"id":"([^"]+)"/u.exec(frame)?.[1]
          const call = id === undefined ? undefined : state.calls[id]
          if (call !== undefined) call.answered ??= performance.now()
        }
      })
    }
    override send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
      if (typeof data === 'string') {
        const match =
          /"_tag":"(?:Invoke|Stream)".*?"id":"([^"]+)".*?"operation":"([^"]+)"|"_tag":"(?:Invoke|Stream)".*?"operation":"([^"]+)".*?"id":"([^"]+)"/u.exec(data)
        const id = match?.[1] ?? match?.[4]
        const operation = match?.[2] ?? match?.[3]
        if (id !== undefined && operation !== undefined) state.calls[id] = { operation, sent: performance.now(), answered: undefined }
      }
      super.send(data)
    }
  }
  let last = ''
  const sample = () => {
    const tabs = [...document.querySelectorAll('[data-wb-tab]')].map(tab => `${tab.getAttribute('data-wb-tab')}=${(tab.textContent ?? '').trim()}`).join('|')
    const plugins = document.querySelector('[data-plugins]')?.getAttribute('data-plugins') ?? null
    const gone = [...document.querySelectorAll('[role="alert"]')].filter(node => (node.textContent ?? '').includes('No plugin provides')).length
    const loading =
      [...document.querySelectorAll('[data-wb-panel-loading], [data-wb-loading]')].length +
      [...document.querySelectorAll('main p, main div, main span')].filter(
        node => node.childElementCount === 0 && (node.textContent ?? '').trim().startsWith('Loading'),
      ).length
    const key = `${tabs}#${plugins}#${gone}#${loading}`
    if (key !== last) {
      last = key
      state.frames.push({ at: performance.now(), tabs, plugins, gone, loading })
    }
    if (performance.now() < 30_000) requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
}

const read = () => {
  const state = globalThis.__refresh ?? { frames: [], socketAt: undefined, firstMessageAt: undefined, messages: 0, calls: {}, longTasks: [] }
  const navigation = performance.getEntriesByType('navigation').find(entry => entry instanceof PerformanceNavigationTiming)
  const paint = performance.getEntriesByName('first-contentful-paint')[0]?.startTime
  const resources = performance
    .getEntriesByType('resource')
    .filter(entry => entry instanceof PerformanceResourceTiming)
    .map(entry => ({
      name: new URL(entry.name).pathname,
      start: Math.round(entry.startTime),
      end: Math.round(entry.responseEnd),
      kb: (entry.transferSize / 1024) | 0,
    }))
  return {
    frames: state.frames,
    socketAt: state.socketAt,
    firstMessageAt: state.firstMessageAt,
    messages: state.messages,
    longTasks: state.longTasks,
    calls: Object.values(state.calls)
      .map(call => ({ operation: call.operation, sent: Math.round(call.sent), answered: call.answered === undefined ? null : Math.round(call.answered) }))
      .toSorted((a, b) => a.sent - b.sent),
    responseStart: navigation?.responseStart,
    domContentLoaded: navigation?.domContentLoadedEventEnd,
    fcp: paint,
    resources,
  }
}

type Reading = ReturnType<typeof read>

/** One reload's timeline, from the frames: when each milestone first held and how long a wrong state lasted. */
const timeline = (reading: Reading) => {
  const frames = reading.frames
  const final = frames.at(-1)
  const firstAt = (test: (frame: Frame) => boolean) => frames.find(test)?.at
  const settledFrom = (test: (frame: Frame) => boolean) => {
    const index = frames.findLastIndex(frame => !test(frame))
    return frames[index + 1]?.at
  }
  const round = (value: number | undefined) => (value === undefined ? null : Math.round(value))
  return {
    fcp: round(reading.fcp),
    domContentLoaded: round(reading.domContentLoaded),
    firstTabs: round(firstAt(frame => frame.tabs !== '')),
    socket: round(reading.socketAt),
    firstMessage: round(reading.firstMessageAt),
    pluginsLoaded: round(firstAt(frame => frame.plugins === 'loaded')),
    titlesFinal: round(settledFrom(frame => frame.tabs === final?.tabs)),
    bodyReady: round(settledFrom(frame => frame.loading === 0)),
    goneFrames: frames.filter(frame => frame.gone > 0).length,
    wrongTitleFrames: frames.filter(frame => frame.tabs !== '' && frame.tabs !== final?.tabs).length,
    firstTitles: frames.find(frame => frame.tabs !== '')?.tabs ?? '',
    finalTitles: final?.tabs ?? '',
    messages: reading.messages,
    longTasks: reading.longTasks.filter(task => task.start < 1500),
    calls: reading.calls.filter(call => call.sent < 1500),
    resources: reading.resources.filter(entry => entry.start < 1500).toSorted((a, b) => a.start - b.start),
  }
}

const measure = async (url: string, runs: number, path: string) => {
  const browser: Browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.goto(url)
    await page.getByRole('combobox', { name: 'Message' }).waitFor({ state: 'visible', timeout: 60_000 })
    await page.goto(new URL(path, url).toString())
    await page.locator('[data-plugins="loaded"]').waitFor({ timeout: 60_000 })
    await context.addInitScript(probe)
    const samples = []
    for (let index = 0; index < runs; index++) {
      await page.reload({ waitUntil: 'commit' })
      await page.locator('[data-plugins="loaded"]').waitFor({ timeout: 60_000 })
      await page.waitForTimeout(3000)
      samples.push(timeline(await page.evaluate(read)))
    }
    return samples
  } finally {
    await browser.close()
  }
}

const median = (values: ReadonlyArray<number | null>) => {
  const sorted = values.filter(value => value !== null).toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? null
}

const program = Effect.scoped(
  Effect.gen(function* () {
    const args = yield* (yield* Stdio.Stdio).args
    const entry = args[0]
    if (entry === undefined)
      return yield* Effect.fail(new Error('Usage: node verification/bench/web-refresh/refresh.ts <absolute built notre.mjs path> [runs=5] [path=/?view=usage]'))
    const runs = Number(args[1] ?? 5)
    const path = args[2] ?? '/?view=usage'
    const state = yield* productionServer(entry)
    const samples = yield* Effect.tryPromise(() => measure(state.url, runs, path))
    const keys = ['fcp', 'domContentLoaded', 'firstTabs', 'socket', 'firstMessage', 'pluginsLoaded', 'titlesFinal', 'bodyReady'] as const
    const medians = Object.fromEntries(keys.map(key => [key, median(samples.map(sample => sample[key]))]))
    yield* Effect.sync(() => console.log(JSON.stringify({ unit: 'ms from navigation start, medians over reloads', runs, path, medians, samples }, null, 2)))
  }),
)

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
