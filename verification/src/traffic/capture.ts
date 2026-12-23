import { framesOf } from '@notrecode/transport/frames'
import { modKey } from '@notrecode/web-testing'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test'
import { Console, Effect, FileSystem, Path, Runtime, Schema } from 'effect'
import { HarDocument, WebTraffic, type TrafficAnalysis, type TrafficCapture, type TrafficFrame, type TrafficHandshake, type TrafficHttp } from './analyze.ts'

/** A traffic recording could not run: the page never connected, Chromium did not start, or the artifact could not be written. */
class TrafficFailure extends Schema.TaggedError<TrafficFailure>()('TrafficFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false
}

export interface RecordTrafficOptions {
  /** The web app's address: a scratch instance's URL or a running `notre serve`'s page. */
  readonly url: string
  /** How long the open session is recorded after its tabs settle. */
  readonly seconds: number
  /** Extra browser tabs, each open on one thread, beside the main tab (thread list + Host panel). */
  readonly threadTabs: number
  /** Leave the Host panel closed, so the recording shows what an idle page reads without it. */
  readonly hostPanelClosed?: boolean | undefined
  /** Where the artifact directory goes. */
  readonly out: string
  /** Optional: click a thread row on the main tab this often while recording, exercising a real switch. */
  readonly switchEveryMs?: number | undefined
}

export interface RecordedTraffic {
  readonly out: string
  readonly files: ReadonlyArray<string>
  readonly analysis: TrafficAnalysis
  readonly capture: TrafficCapture
}

interface CapturedSession {
  readonly rawHar: string
  readonly observedMs: number
  readonly frames: ReadonlyArray<TrafficFrame>
  readonly handshakes: ReadonlyArray<TrafficHandshake>
  readonly http: ReadonlyArray<TrafficHttp>
  readonly pageErrors: number
  readonly hostPanelOpened: boolean
  readonly pagesOpened: number
  readonly threadTabsOpened: number
  readonly startedAt: string
}

const header = (headers: Record<string, string> | undefined, name: string): string | undefined => {
  if (headers === undefined) return undefined
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return value
  return undefined
}

const pathOf = (url: string): string | undefined => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:' ? parsed.pathname : undefined
  } catch {
    return undefined
  }
}

const instrument = async (options: {
  readonly page: Page
  readonly pageIndex: number
  readonly context: { readonly frames: TrafficFrame[]; readonly http: TrafficHttp[]; readonly handshakes: Map<string, TrafficHandshake> }
  readonly clock: { readonly at: (timestamp: number) => number }
}) => {
  const cdp: CDPSession = await options.page.context().newCDPSession(options.page)
  await cdp.send('Network.enable')
  const requestStarts = new Map<
    string,
    { page: number; method: string; path: string; atMs: number; status: number; mimeType: string; encoding: string; failed: boolean }
  >()
  cdp.on('Network.requestWillBeSent', event => {
    const path = pathOf(event.request.url)
    if (path === undefined) return
    requestStarts.set(event.requestId, {
      page: options.pageIndex,
      method: event.request.method,
      path,
      atMs: options.clock.at(event.timestamp),
      status: 0,
      mimeType: '',
      encoding: 'identity',
      failed: false,
    })
  })
  cdp.on('Network.responseReceived', event => {
    const entry = requestStarts.get(event.requestId)
    if (entry === undefined) return
    entry.status = event.response.status
    entry.mimeType = event.response.mimeType ?? ''
    entry.encoding = header(event.response.headers, 'content-encoding') ?? 'identity'
  })
  const finish = (requestId: string, wireBytes: number, failed: boolean) => {
    const entry = requestStarts.get(requestId)
    if (entry === undefined) return
    requestStarts.delete(requestId)
    options.context.http.push({ ...entry, wireBytes, failed: entry.failed || failed })
  }
  cdp.on('Network.loadingFinished', event => finish(event.requestId, event.encodedDataLength, false))
  cdp.on('Network.loadingFailed', event => {
    const entry = requestStarts.get(event.requestId)
    if (entry !== undefined) entry.failed = true
    finish(event.requestId, 0, true)
  })
  cdp.on('Network.webSocketCreated', event => {
    const path = pathOf(event.url) ?? ''
    const found = options.context.handshakes.get(event.requestId)
    if (found === undefined) options.context.handshakes.set(event.requestId, { page: options.pageIndex, path, status: 0, offered: null, negotiated: null })
    else options.context.handshakes.set(event.requestId, { ...found, path })
  })
  cdp.on('Network.webSocketWillSendHandshakeRequest', event => {
    const found = options.context.handshakes.get(event.requestId) ?? { page: options.pageIndex, path: '', status: 0, offered: null, negotiated: null }
    const offered = header(event.request.headers, 'sec-websocket-extensions') ?? null
    options.context.handshakes.set(event.requestId, { ...found, offered })
  })
  cdp.on('Network.webSocketHandshakeResponseReceived', event => {
    const found = options.context.handshakes.get(event.requestId) ?? { page: options.pageIndex, path: '', status: 0, offered: null, negotiated: null }
    const negotiated = header(event.response.headers, 'sec-websocket-extensions') ?? null
    options.context.handshakes.set(event.requestId, { ...found, status: event.response.status, negotiated })
  })
  const pushFrame =
    (direction: 'sent' | 'received') =>
    (event: { readonly timestamp: number; readonly response: { readonly opcode: number; readonly payloadData: string } }) => {
      const { opcode, payloadData } = event.response
      const atMs = options.clock.at(event.timestamp)
      // The server joins frames sent close together into one text message; the summary counts each frame.
      for (const payload of opcode === 1 ? framesOf(payloadData) : [payloadData])
        options.context.frames.push(WebTraffic.classifyFrame({ atMs, direction, opcode, payload, page: options.pageIndex }))
    }
  cdp.on('Network.webSocketFrameSent', pushFrame('sent'))
  cdp.on('Network.webSocketFrameReceived', pushFrame('received'))
}

const waitConnected = async (page: Page, timeout: number) => {
  await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout })
  await page.locator('[data-plugins="loaded"]').waitFor({ state: 'attached', timeout })
}

const captureSession = async (options: RecordTrafficOptions & { readonly rawHar: string }): Promise<CapturedSession> => {
  const startedAt = new Date().toISOString()
  const frames: TrafficFrame[] = []
  const http: TrafficHttp[] = []
  const handshakes = new Map<string, TrafficHandshake>()
  const contextState = { frames, http, handshakes }
  let origin: number | undefined
  const clock = {
    at(timestamp: number) {
      if (origin === undefined) origin = timestamp

      return Math.max(0, Math.round((timestamp - origin) * 1000))
    },
  }
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  try {
    browser = await chromium.launch({ headless: true })
    const browserContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      recordHar: { path: options.rawHar, content: 'embed' },
    })
    context = browserContext
    let pageErrors = 0
    const baseUrl = options.url.replace(/\/+$/u, '')
    const open = async (page: Page, pageIndex: number, url: string) => {
      page.on('pageerror', () => {
        pageErrors += 1
      })
      await instrument({ page, pageIndex, context: contextState, clock })
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await waitConnected(page, 60_000)
    }

    const mainPage = await browserContext.newPage()
    await open(mainPage, 0, `${baseUrl}/`)
    const rows = mainPage.locator('#threads li[data-thread]')
    await rows
      .first()
      .waitFor({ state: 'attached', timeout: 30_000 })
      .catch(() => undefined)
    const threadIds = await rows.evaluateAll(elements =>
      elements.map(element => element.getAttribute('data-thread')).filter((id): id is string => id !== null && id !== ''),
    )

    let hostPanelOpened = false
    if (options.hostPanelClosed !== true)
      try {
        await mainPage.keyboard.press(`${modKey}+k`)
        await mainPage.locator('#palette-input').waitFor({ state: 'visible', timeout: 10_000 })
        await mainPage.locator('#palette-input').fill('Host')
        await mainPage.locator('#palette-list [data-value="action:panel.open:host"]').first().click({ timeout: 15_000 })
        await mainPage.locator('[data-host-tiles], [data-host-loading], [data-host-unreadable]').first().waitFor({ state: 'attached', timeout: 15_000 })
        hostPanelOpened = true
      } catch {
        hostPanelOpened = false
      }

    const wanted = Math.max(0, Math.min(options.threadTabs, threadIds.length))
    for (let index = 0; index < wanted; index++) {
      const id = threadIds[index]
      if (id === undefined) continue
      const page = await browserContext.newPage()
      await open(page, index + 1, `${baseUrl}/?thread=${encodeURIComponent(id)}`)
      await page
        .locator(`[data-thread-panel="${id}"]`)
        .first()
        .waitFor({ state: 'attached', timeout: 30_000 })
        .catch(() => undefined)
    }

    const started = performance.now()
    const waitMs = Math.max(0, Math.round(options.seconds * 1000))
    const switchEvery = options.switchEveryMs ?? 0
    if (switchEvery > 0 && threadIds.length > 0) {
      let index = 0
      let elapsed = 0
      while (elapsed < waitMs) {
        const step = Math.min(switchEvery, waitMs - elapsed)
        await mainPage.waitForTimeout(step)
        elapsed += step
        if (elapsed >= waitMs) break
        const id = threadIds[index % threadIds.length]
        if (id === undefined) continue
        index += 1
        await mainPage
          .locator(`#threads li[data-thread="${id}"]`)
          .first()
          .click({ position: { x: 30, y: 10 }, timeout: 5_000 })
          .catch(() => undefined)
      }
    } else {
      await mainPage.waitForTimeout(waitMs)
    }
    const observedMs = Math.max(waitMs, performance.now() - started)
    await browserContext.close()
    context = undefined
    return {
      rawHar: options.rawHar,
      observedMs,
      frames: contextState.frames.sort((left, right) => left.atMs - right.atMs),
      handshakes: [...contextState.handshakes.values()],
      http: contextState.http.sort((left, right) => left.atMs - right.atMs),
      pageErrors,
      hostPanelOpened,
      pagesOpened: 1 + wanted,
      threadTabsOpened: wanted,
      startedAt,
    }
  } catch (error) {
    throw new TrafficFailure({
      message: `traffic capture of ${options.url} failed: ${error instanceof Error ? error.message : String(error)}`,
      hint: 'Check the URL answers the app page and the instance is reachable; for a scratch instance run `node verification/src/scratch/main.ts up` first, or pass --url to a served `notre serve`.',
    })
  } finally {
    if (context !== undefined) await context.close().catch(() => undefined)
    if (browser !== undefined) await browser.close().catch(() => undefined)
  }
}

/**
 * `record`: opens one scratch or served page with its thread list and Host panel plus N thread tabs, records N seconds
 * with Playwright's redacted HAR and DevTools WebSocket frames into `out`, and writes `traffic.json`, `network.har`,
 * `summary.md` and `summary.json`. Nothing from a header, cookie, input or response body reaches the artifact.
 */
export const recordTraffic = Effect.fn('traffic record')(function* (options: RecordTrafficOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = yield* fs.makeTempDirectory({ prefix: 'notrecode-traffic-' })
  const rawHar = path.join(scratch, 'raw.har')
  const cleanup = fs.remove(scratch, { recursive: true, force: true }).pipe(Effect.ignore)
  return yield* Effect.gen(function* () {
    const session = yield* Effect.tryPromise({
      try: () => captureSession({ ...options, rawHar }),
      catch: error =>
        error instanceof TrafficFailure
          ? error
          : new TrafficFailure({
              message: `traffic capture failed: ${error instanceof Error ? error.message : String(error)}`,
              hint: 'Check the --url and that Chromium is installed (`pnpm exec playwright install chromium`).',
            }),
    })
    const rawText = yield* fs.readFileString(session.rawHar).pipe(Effect.orElseSucceed(() => '{"log":{"version":"1.2","entries":[]}}'))
    const decodedHar = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(HarDocument))(rawText).pipe(
      Effect.orElseSucceed(() => ({ log: { version: '1.2', entries: [] } })),
    )
    const redacted = WebTraffic.redactHar(decodedHar)
    const capture: TrafficCapture = {
      version: 1,
      startedAt: session.startedAt,
      observedMs: session.observedMs,
      pages: session.pagesOpened,
      threadTabs: session.threadTabsOpened,
      hostPanel: session.hostPanelOpened,
      handshakes: session.handshakes,
      frames: session.frames,
      http: session.http,
      pageErrors: session.pageErrors,
    }
    const analysis = WebTraffic.analyze(capture)
    yield* fs.makeDirectory(options.out, { recursive: true })
    const files = {
      capture: path.join(options.out, 'traffic.json'),
      har: path.join(options.out, 'network.har'),
      summary: path.join(options.out, 'summary.md'),
      summaryJson: path.join(options.out, 'summary.json'),
    }
    yield* fs.writeFileString(files.capture, `${JSON.stringify(capture, null, 2)}\n`)
    yield* fs.writeFileString(files.har, `${JSON.stringify(redacted, null, 2)}\n`)
    yield* fs.writeFileString(files.summary, WebTraffic.renderSummary(analysis, capture))
    yield* fs.writeFileString(files.summaryJson, WebTraffic.summaryJson(analysis))

    return { out: options.out, files: Object.values(files), analysis, capture } satisfies RecordedTraffic
  }).pipe(Effect.ensuring(cleanup))
})

/** The artifact summary and its path, printed by the CLI command. */
export const printRecordedTraffic = Effect.fn('traffic print')(function* (recorded: RecordedTraffic) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(recorded.files.find(file => file.endsWith('summary.md')) ?? recorded.out).pipe(Effect.orElseSucceed(() => ''))
  yield* Console.log(`${text}\nartifact: ${recorded.out}`)
})
