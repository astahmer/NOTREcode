import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { Host } from '@notrecode/host'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test'
import { Console, Duration, Effect, FileSystem, Option, Path, Schedule, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { Socket } from 'effect/socket'
import { WebTraffic } from '../../src/traffic/analyze.ts'

/**
 * `run`: one side of the web sync engine's before/after table. It builds the checkout's shipped bundle
 * (`apps/cli/build.ts --no-binaries`) and seeds a home once with that bundle's own CLI (the same commands and scripted
 * replies on both sides). Every run starts from a copy of that seed with its own `notre serve` and its own Chromium, so no
 * run sees what an earlier one wrote. The browser reaches the server through a TCP proxy that counts the bytes on the wire
 * (HTTP and WebSocket, compressed as shipped) and cuts the connection for the reconnect scenario. `--only <run>` repeats one
 * run, for example one that overlapped a landing gate, and replaces it in `results.json`. `table`: the two sides' medians
 * and spreads, raw numbers first.
 *
 * Only counts, sizes and timings are written: no header, cookie, body or login link.
 */

const usage = `usage:
  node verification/bench/web-traffic/compare.ts run --checkout <dir> --label <name> --out <dir> [--runs 3] [--idle-minutes 5] [--long 60] [--only <run>] [--scenarios <name,…>]
  node verification/bench/web-traffic/compare.ts table <before results.json> <after results.json>`

const scenarios = ['cold', 'warm-reload', 'open-long-thread', 'switch-5-threads', 'stream-turn', 'reconnect', 'idle', 'idle-thread'] as const
const ScenarioName = Schema.Literals(scenarios)
type ScenarioName = typeof ScenarioName.Type

const Metrics = Schema.Struct({
  wireKbReceived: Schema.Number,
  wireKbSent: Schema.Number,
  httpRequests: Schema.Number,
  httpKbReceived: Schema.Number,
  httpKbSent: Schema.Number,
  wsCalls: Schema.Number,
  wsMessagesSent: Schema.Number,
  wsMessagesReceived: Schema.Number,
  wsKbSent: Schema.Number,
  wsKbReceived: Schema.Number,
  visibleMs: Schema.NullOr(Schema.Number),
  windowMs: Schema.Number,
})
type Metrics = typeof Metrics.Type

const ScenarioRun = Schema.Struct({
  scenario: ScenarioName,
  run: Schema.Number,
  metrics: Metrics,
  /** Calls per operation, to tell which path a run that differs from its siblings took. */
  operations: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /** Every HTTP request by path, to name what a run fetched that the other side did not. */
  requests: Schema.optional(Schema.Array(Schema.Struct({ path: Schema.String, kb: Schema.Number }))),
  pageErrors: Schema.Number,
})
type ScenarioRun = typeof ScenarioRun.Type

/** The 1-minute load around one run: times on a loaded host are noisy, counts and bytes are not. */
const RunHost = Schema.Struct({ run: Schema.Number, startedAt: Schema.String, endedAt: Schema.String, loadStart: Schema.Number, loadEnd: Schema.Number })
type RunHost = typeof RunHost.Type

const Results = Schema.Struct({
  label: Schema.String,
  commit: Schema.String,
  host: Schema.String,
  node: Schema.String,
  chromium: Schema.String,
  startedAt: Schema.String,
  seed: Schema.Struct({ longThreadSends: Schema.Number, otherThreads: Schema.Number, seedMs: Schema.Number }),
  wsExtensions: Schema.Array(Schema.String),
  hosts: Schema.Array(RunHost),
  runs: Schema.Array(ScenarioRun),
})
type Results = typeof Results.Type

const decodeResults = Schema.decodeUnknownEffect(Schema.fromJsonString(Results))

const settleMs = 5_000
const replyMarker = 'bench-done'
const scriptedTurns = Array.from({ length: 400 }, () => ({
  text: [...Array.from({ length: 24 }, (_, chunk) => `Chunk ${String(chunk + 1)} of a scripted benchmark reply, streamed as its own delta. `), replyMarker],
}))

const kb = (bytes: number) => Math.round(bytes / 102.4) / 10

const flagsOf = (argv: ReadonlyArray<string>) => {
  const flags = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]
    const value = argv[index + 1]
    if (name?.startsWith('--') === true && value !== undefined) flags.set(name, value)
  }
  return flags
}

const runCommand = Effect.fn('compare command')(function* (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(ChildProcess.make(options.command, [...options.args], { cwd: options.cwd, env: options.env, extendEnv: false }))
  const [out, err] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], { concurrency: 2 })
  const code = yield* child.exitCode
  if (code !== 0)
    return yield* Effect.fail(
      new Error(`${options.args.slice(1, 4).join(' ')} exited ${String(code)}: ${err.slice(-600).replaceAll(/#login=\S+/gu, '#login=…')}`),
    )

  return out
}, Effect.scoped)

const threadIdOf = (output: string) => {
  const found = /"(?:threadId|id)"\s*:\s*"([^"]+)"/u.exec(output)?.[1]
  return found === undefined ? Effect.fail(new Error(`no thread id in: ${output.slice(0, 200)}`)) : Effect.succeed(found)
}

const Seeded = Schema.Struct({
  longId: Schema.String,
  longLast: Schema.String,
  others: Schema.Array(Schema.Struct({ id: Schema.String, last: Schema.String })),
  streamId: Schema.String,
  seedMs: Schema.Number,
})
type Seeded = typeof Seeded.Type

const decodeSeeded = Schema.decodeUnknownEffect(Schema.fromJsonString(Seeded))

/** The same threads on both sides, written by that side's own CLI: one long thread, five short ones, one with a single exchange for the streamed turn. */
const seed = Effect.fn('compare seed')(function* (options: {
  readonly cli: string
  readonly project: string
  readonly env: Readonly<Record<string, string>>
  readonly long: number
}) {
  const started = performance.now()
  const thisProcess = yield* Host
  const notre = (args: ReadonlyArray<string>) =>
    runCommand({ command: thisProcess.execPath, args: [options.cli, ...args], cwd: options.project, env: options.env })
  const create = (title: string) => Effect.flatMap(notre(['threads', 'new', title, '--json']), threadIdOf)
  const longId = yield* create('Bench long thread')
  for (let index = 1; index <= options.long; index++) yield* notre(['threads', 'send', longId, `Bench long question ${String(index)}`])
  const others: Array<{ readonly id: string; readonly last: string }> = []
  for (let index = 1; index <= 5; index++) {
    const id = yield* create(`Bench thread ${String(index)}`)
    for (let send = 1; send <= 2; send++) yield* notre(['threads', 'send', id, `Bench thread ${String(index)} question ${String(send)}`])
    others.push({ id, last: `Bench thread ${String(index)} question 2` })
  }
  const streamId = yield* create('Bench stream thread')
  // A thread with no message is not listed, and the scenario opens it from its row.
  yield* notre(['threads', 'send', streamId, 'Bench stream question 0'])

  return { longId, longLast: `Bench long question ${String(options.long)}`, others, streamId, seedMs: Math.round(performance.now() - started) } satisfies Seeded
})

/** `notre serve` on its own port for the scope's life, and the one-use login link it prints; the link never leaves this process. */
const serve = Effect.fn('compare serve')(function* (options: {
  readonly cli: string
  readonly project: string
  readonly env: Readonly<Record<string, string>>
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const thisProcess = yield* Host
  const child = yield* spawner.spawn(
    ChildProcess.make(thisProcess.execPath, [options.cli, 'serve', '--no-hot', '--port', '0'], {
      cwd: options.project,
      env: options.env,
      extendEnv: false,
      killSignal: 'SIGTERM',
    }),
  )
  yield* Effect.forkScoped(Stream.runDrain(child.stderr))
  const link = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map(line => /https?:\/\/\S+#login=\S+/u.exec(line)?.[0] ?? ''),
    Stream.filter(link => link !== ''),
    Stream.runHead,
    Effect.timeout(Duration.seconds(120)),
  )
  if (Option.isNone(link)) return yield* Effect.fail(new Error('notre serve exited before its login link'))

  return new URL(link.value)
})

interface WireProxy {
  readonly origin: string
  readonly bytes: () => { readonly sent: number; readonly received: number }
  /** Destroys every open connection, as a network drop would: the page sees its socket fail, not a clean close. */
  readonly drop: () => void
}

/** A TCP proxy on its own port in front of the server, for the scope's life: what crosses it is what the browser sent and received. */
const wireProxy = Effect.fn('compare wire proxy')(function* (target: URL) {
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
  if (server.address._tag === 'UnixPathAddress') return yield* Effect.fail(new Error('the wire proxy bound a path, not a port'))
  const bytes = { sent: 0, received: 0 }
  const droppers = new Set<() => void>()
  const encoder = new TextEncoder()
  const forward = (options: { readonly from: Socket.Socket; readonly to: Socket.Socket; readonly count: (size: number) => void }) =>
    Effect.gen(function* () {
      const reader = yield* options.from.reader
      const writer = yield* options.to.writer
      while (true) {
        for (const chunk of yield* reader.pull) {
          const data = typeof chunk === 'string' ? encoder.encode(chunk) : chunk
          options.count(data.length)
          yield* writer.write(data)
        }
      }
    })
  // Either side ending, or a drop, closes the connection's scope and with it both sockets: the page sees its socket fail.
  const dropped = Effect.callback<void>(resume => {
    const drop = () => resume(Effect.void)
    droppers.add(drop)
    return Effect.sync(() => droppers.delete(drop))
  })
  const connection = (client: Socket.Socket) =>
    Effect.gen(function* () {
      const upstream = yield* NodeSocket.makeNet({ host: target.hostname, port: Number(target.port) })
      yield* Effect.raceAllFirst([
        forward({ from: client, to: upstream, count: size => (bytes.sent += size) }),
        forward({ from: upstream, to: client, count: size => (bytes.received += size) }),
        dropped,
      ])
    }).pipe(Effect.scoped, Effect.ignore)
  yield* Effect.forkScoped(server.run(connection))
  const port = server.address.port
  const proxy: WireProxy = {
    origin: `http://127.0.0.1:${String(port)}`,
    bytes: () => ({ ...bytes }),
    drop: () => {
      for (const drop of droppers) drop()
    },
  }

  return proxy
})

/** Counts what one page sends and receives, from DevTools: HTTP on the wire (`encodedDataLength`), WebSocket frames as payload bytes. */
const collector = async (page: Page, extensions: Set<string>, proxy: WireProxy) => {
  const cdp: CDPSession = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const zero = () => ({
    httpRequests: 0,
    httpBytesReceived: 0,
    httpBytesSent: 0,
    wsCalls: 0,
    wsSent: 0,
    wsReceived: 0,
    wsBytesSent: 0,
    wsBytesReceived: 0,
    errors: 0,
    operations: new Map<string, number>(),
    requests: new Map<string, { readonly path: string; bytes: number }>(),
  })
  let counts = zero()
  page.on('pageerror', () => {
    counts.errors += 1
  })
  cdp.on('Network.requestWillBeSent', event => {
    if (event.request.url.startsWith('data:')) return
    counts.httpRequests += 1
    counts.requests.set(event.requestId, { path: new URL(event.request.url).pathname, bytes: 0 })
    counts.httpBytesSent += event.request.url.length + JSON.stringify(event.request.headers).length + (event.request.postData?.length ?? 0)
  })
  cdp.on('Network.loadingFinished', event => {
    counts.httpBytesReceived += event.encodedDataLength
    const request = counts.requests.get(event.requestId)
    if (request !== undefined) request.bytes += event.encodedDataLength
  })
  cdp.on('Network.webSocketHandshakeResponseReceived', event => {
    extensions.add(Object.entries(event.response.headers).find(([name]) => name.toLowerCase() === 'sec-websocket-extensions')?.[1] ?? 'none')
  })
  const frame = (direction: 'sent' | 'received') => (event: { readonly response: { readonly opcode: number; readonly payloadData: string } }) => {
    const classified = WebTraffic.classifyFrame({ atMs: 0, direction, opcode: event.response.opcode, payload: event.response.payloadData, page: 0 })
    if (direction === 'received') {
      counts.wsReceived += 1
      counts.wsBytesReceived += classified.bytes
      return
    }
    counts.wsSent += 1
    counts.wsBytesSent += classified.bytes
    if (classified.tag !== 'Invoke' && classified.tag !== 'Stream') return
    counts.wsCalls += 1
    const operation = classified.operation ?? 'unknown'
    counts.operations.set(operation, (counts.operations.get(operation) ?? 0) + 1)
  }
  cdp.on('Network.webSocketFrameSent', frame('sent'))
  cdp.on('Network.webSocketFrameReceived', frame('received'))
  let since = performance.now()
  let wireStart = proxy.bytes()
  return {
    reset: () => {
      counts = zero()
      since = performance.now()
      wireStart = proxy.bytes()
    },
    take: (visibleMs: number | null) => ({
      metrics: {
        wireKbReceived: kb(proxy.bytes().received - wireStart.received),
        wireKbSent: kb(proxy.bytes().sent - wireStart.sent),
        httpRequests: counts.httpRequests,
        httpKbReceived: kb(counts.httpBytesReceived),
        httpKbSent: kb(counts.httpBytesSent),
        wsCalls: counts.wsCalls,
        wsMessagesSent: counts.wsSent,
        wsMessagesReceived: counts.wsReceived,
        wsKbSent: kb(counts.wsBytesSent),
        wsKbReceived: kb(counts.wsBytesReceived),
        visibleMs: visibleMs === null ? null : Math.round(visibleMs),
        windowMs: Math.round(performance.now() - since),
      } satisfies Metrics,
      operations: Object.fromEntries(counts.operations),
      requests: [...counts.requests.values()].map(request => ({ path: request.path, kb: kb(request.bytes) })),
      pageErrors: counts.errors,
    }),
  }
}

const connected = async (page: Page) => {
  await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 })
  await page.locator('[data-plugins="loaded"]').waitFor({ state: 'attached', timeout: 60_000 })
}

const firstRow = (page: Page) => page.locator('#threads li[data-thread]').first().waitFor({ state: 'visible', timeout: 60_000 })

const panelText = (page: Page, threadId: string, text: string) =>
  page.locator(`[data-thread-panel="${threadId}"]`).getByText(text, { exact: false }).last().waitFor({ state: 'visible', timeout: 60_000 })

const openRow = (page: Page, threadId: string) =>
  page
    .locator(`#threads li[data-thread="${threadId}"]`)
    .first()
    .click({ position: { x: 30, y: 10 }, timeout: 15_000 })

const timed = async (action: () => Promise<void>) => {
  const started = performance.now()
  await action()
  return performance.now() - started
}

/** Runs in the page, so it carries everything it uses: the leaf elements under `selector` whose text holds `marker`. */
const repliesIn = (options: { readonly selector: string; readonly marker: string }) =>
  [...document.querySelectorAll(options.selector)].filter(node => node.children.length === 0 && node.textContent?.includes(options.marker) === true).length

/** Runs in the page: whether more replies than `count` are drawn. */
const moreRepliesThan = (options: { readonly selector: string; readonly marker: string; readonly count: number }) =>
  [...document.querySelectorAll(options.selector)].filter(node => node.children.length === 0 && node.textContent?.includes(options.marker) === true).length >
  options.count

/**
 * One pass over every scenario, each tab in its own context and only one open at a time, since the proxy counts every
 * tab: cold and warm on a list-only tab, the list-only idle before any thread was opened, the thread scenarios on a
 * third tab, then the idle with the streamed thread open. The page restores the last open thread on load, so the
 * list-only idle runs before a thread is opened and the thread idle opens the last one explicitly.
 */
const sideRun = async (options: {
  readonly browser: Browser
  readonly proxy: WireProxy
  readonly storage: Awaited<ReturnType<BrowserContext['storageState']>>
  readonly seeded: Seeded
  readonly run: number
  readonly label: string
  readonly idleMs: number
  readonly extensions: Set<string>
  readonly scenarios: ReadonlySet<ScenarioName>
}): Promise<ReadonlyArray<ScenarioRun>> => {
  const results: Array<ScenarioRun> = []
  const wants = (...names: ReadonlyArray<ScenarioName>) => names.some(name => options.scenarios.has(name))
  const record = (scenario: ScenarioName, taken: { readonly metrics: Metrics; readonly pageErrors: number }) => {
    if (!wants(scenario)) return
    results.push({ scenario, run: options.run, ...taken })
    console.error(`${options.label} run ${String(options.run + 1)} ${scenario}: ${JSON.stringify(taken.metrics)}`)
  }
  const inTab = async (walk: (tab: { readonly page: Page; readonly counts: Awaited<ReturnType<typeof collector>> }) => Promise<void>) => {
    const context = await options.browser.newContext({ viewport: { width: 1280, height: 800 }, storageState: options.storage })
    try {
      const page = await context.newPage()
      await walk({ page, counts: await collector(page, options.extensions, options.proxy) })
    } finally {
      await context.close()
    }
  }
  const load = async (page: Page) => {
    await page.goto(`${options.proxy.origin}/`, { waitUntil: 'commit', timeout: 60_000 })
    await firstRow(page)
  }
  const idleFor = async (tab: { readonly page: Page; readonly counts: Awaited<ReturnType<typeof collector>> }, scenario: ScenarioName) => {
    await tab.page.waitForTimeout(10_000)
    tab.counts.reset()
    await tab.page.waitForTimeout(options.idleMs)
    record(scenario, tab.counts.take(null))
  }
  const streamPanel = `[data-thread-panel="${options.seeded.streamId}"]`
  const openStream = async (page: Page) => {
    await openRow(page, options.seeded.streamId)
    await page.locator(streamPanel).first().waitFor({ state: 'visible', timeout: 30_000 })
  }

  if (wants('cold', 'warm-reload'))
    await inTab(async tab => {
      const visibleCold = await timed(() => load(tab.page))
      await connected(tab.page)
      await tab.page.waitForTimeout(settleMs)
      record('cold', tab.counts.take(visibleCold))

      tab.counts.reset()
      const visibleWarm = await timed(async () => {
        await tab.page.reload({ waitUntil: 'commit', timeout: 60_000 })
        await firstRow(tab.page)
      })
      await connected(tab.page)
      await tab.page.waitForTimeout(settleMs)
      record('warm-reload', tab.counts.take(visibleWarm))
    })

  if (wants('idle'))
    await inTab(async tab => {
      await load(tab.page)
      await connected(tab.page)
      await idleFor(tab, 'idle')
    })

  if (wants('open-long-thread', 'switch-5-threads', 'stream-turn', 'reconnect'))
    await inTab(async tab => {
      const page = tab.page
      await load(page)
      await connected(page)
      await page.waitForTimeout(settleMs)

      tab.counts.reset()
      const visibleLong = await timed(async () => {
        await openRow(page, options.seeded.longId)
        await panelText(page, options.seeded.longId, options.seeded.longLast)
      })
      await page.waitForTimeout(settleMs)
      record('open-long-thread', tab.counts.take(visibleLong))

      tab.counts.reset()
      const visibleSwitch = await timed(async () => {
        for (const thread of options.seeded.others) {
          await openRow(page, thread.id)
          await panelText(page, thread.id, thread.last)
        }
      })
      await page.waitForTimeout(settleMs)
      record('switch-5-threads', tab.counts.take(visibleSwitch))
      if (!wants('stream-turn', 'reconnect')) return

      await openStream(page)
      await page.waitForTimeout(settleMs)
      const before = await page.evaluate(repliesIn, { selector: `${streamPanel} *`, marker: replyMarker })
      const composer = page.getByRole('combobox', { name: 'Message' })
      await composer.fill(`Bench stream ${options.label} run ${String(options.run + 1)}`)
      tab.counts.reset()
      const visibleStream = await timed(async () => {
        await composer.press('Enter')
        await page.waitForFunction(moreRepliesThan, { selector: `${streamPanel} *`, marker: replyMarker, count: before }, { timeout: 60_000 })
      })
      await page.waitForTimeout(settleMs)
      record('stream-turn', tab.counts.take(visibleStream))

      tab.counts.reset()
      const visibleReconnect = await timed(async () => {
        options.proxy.drop()
        await page.locator('#connection:not([data-status="connected"])').waitFor({ state: 'attached', timeout: 15_000 })
        await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 })
      })
      await page.waitForTimeout(settleMs)
      record('reconnect', tab.counts.take(visibleReconnect))
    })

  if (wants('idle-thread'))
    await inTab(async tab => {
      await load(tab.page)
      await connected(tab.page)
      await openStream(tab.page)
      await idleFor(tab, 'idle-thread')
    })
  return results
}

const loadNow = Effect.fn('compare load')(function* (options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> }) {
  const uptime = yield* runCommand({ command: 'uptime', args: [], cwd: options.cwd, env: options.env })

  return Number(/load averages?:\s*([\d.]+)/u.exec(uptime)?.[1] ?? Number.NaN)
})

/** One run from a fresh copy of the seed: its own server, proxy and browser, all gone when the run ends. */
const oneRun = Effect.fn('compare one run')(function* (options: {
  readonly side: {
    readonly cli: string
    readonly out: string
    readonly home: string
    readonly project: string
    readonly env: Readonly<Record<string, string>>
    readonly hostEnv: Readonly<Record<string, string>>
  }
  readonly seeded: Seeded
  readonly run: number
  readonly label: string
  readonly idleMs: number
  readonly extensions: Set<string>
  readonly scenarios: ReadonlySet<ScenarioName>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const side = options.side
  for (const directory of [side.home, side.project]) {
    // The last run's server can still be flushing its compile cache for a moment after it exits.
    yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.retry({ schedule: Schedule.spaced(Duration.seconds(2)), times: 10 }))
    yield* fs.copy(path.join(side.out, 'seed', path.basename(directory)), directory)
  }
  const startedAt = new Date().toISOString()
  const loadStart = yield* loadNow({ cwd: side.out, env: side.hostEnv })
  const link = yield* serve({ cli: side.cli, project: side.project, env: side.env })
  const proxy = yield* wireProxy(link)
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ headless: true })),
    opened => Effect.promise(() => opened.close()),
  )
  const scenarioRuns = yield* Effect.tryPromise(async () => {
    const login = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const loginPage = await login.newPage()
    await loginPage.goto(new URL(`${link.pathname}${link.search}${link.hash}`, proxy.origin).href, { timeout: 60_000 })
    await loginPage.getByRole('combobox', { name: 'Message' }).waitFor({ state: 'visible', timeout: 60_000 })
    const storage = await login.storageState()
    await login.close()
    return sideRun({
      browser,
      proxy,
      storage,
      seeded: options.seeded,
      run: options.run,
      label: options.label,
      idleMs: options.idleMs,
      extensions: options.extensions,
      scenarios: options.scenarios,
    })
  })
  const loadEnd = yield* loadNow({ cwd: side.out, env: side.hostEnv })
  const host: RunHost = { run: options.run, startedAt, endedAt: new Date().toISOString(), loadStart, loadEnd }
  yield* Console.error(`${options.label} run ${String(options.run + 1)}: load ${String(loadStart)} → ${String(loadEnd)}`)

  return { scenarioRuns, host, chromium: browser.version() }
}, Effect.scoped)

const runSide = Effect.fn('compare run')(function* (flags: Map<string, string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const checkoutFlag = flags.get('--checkout')
  const label = flags.get('--label')
  const outFlag = flags.get('--out')
  if (checkoutFlag === undefined || label === undefined || outFlag === undefined) return yield* Effect.fail(new Error(usage))
  const checkout = path.resolve(checkoutFlag)
  const out = path.resolve(outFlag)
  const onlyFlag = flags.get('--only')
  const only = onlyFlag === undefined ? undefined : Number(onlyFlag) - 1
  const runs = Number(flags.get('--runs') ?? 3)
  const idleMs = Number(flags.get('--idle-minutes') ?? 5) * 60_000
  const long = Number(flags.get('--long') ?? 60)
  const scenarioNames = yield* Schema.decodeUnknownEffect(Schema.Array(ScenarioName))(flags.get('--scenarios')?.split(',') ?? scenarios)
  const chosen = new Set(scenarioNames)
  const build = path.join(out, 'build')
  const cli = path.join(build, 'notre.mjs')
  const thisProcess = yield* Host
  const ownEnv = yield* thisProcess.env
  const hostEnv = { PATH: ownEnv.PATH ?? '/usr/bin:/bin', HOME: ownEnv.HOME ?? out }
  const home = path.join(out, 'home')
  const project = path.join(out, 'project')
  const turns = path.join(out, 'turns.json')
  const env = {
    PATH: hostEnv.PATH,
    LANG: 'C.UTF-8',
    HOME: home,
    NOTRECODE_HOME: home,
    NOTRECODE_SCRIPTED_MODEL: turns,
    NOTRECODE_TEST_OWNER_PID: String(thisProcess.pid),
  }
  const side = { cli, out, home, project, env, hostEnv }
  if (!(yield* fs.exists(cli)))
    yield* runCommand({
      command: thisProcess.execPath,
      args: [path.join(checkout, 'apps', 'cli', 'build.ts'), '--out-dir', build, '--no-binaries'],
      cwd: checkout,
      env: hostEnv,
    })
  yield* fs.writeFileString(turns, JSON.stringify(scriptedTurns))
  const seededFile = path.join(out, 'seed', 'seeded.json')
  const seeded = (yield* fs.exists(seededFile))
    ? yield* decodeSeeded(yield* fs.readFileString(seededFile))
    : yield* Effect.gen(function* () {
        for (const directory of [home, project]) {
          yield* fs.remove(directory, { recursive: true, force: true })
          yield* fs.makeDirectory(directory, { recursive: true })
        }
        const fresh = yield* seed({ cli, project, env, long })
        for (const directory of [home, project]) yield* fs.copy(directory, path.join(out, 'seed', path.basename(directory)))
        yield* fs.writeFileString(seededFile, JSON.stringify(fresh))
        yield* Console.error(`${label}: seeded in ${String(fresh.seedMs)} ms`)

        return fresh
      })
  const extensions = new Set<string>()
  const file = path.join(out, 'results.json')
  const previous = only === undefined || !(yield* fs.exists(file)) ? undefined : yield* decodeResults(yield* fs.readFileString(file))
  const indexes = only === undefined ? Array.from({ length: runs }, (_, index) => index) : [only]
  const commit = (yield* runCommand({ command: 'git', args: ['rev-parse', 'HEAD'], cwd: checkout, env: hostEnv })).trim()
  const host = (yield* runCommand({ command: 'hostname', args: [], cwd: out, env: hostEnv })).trim()
  const done: Array<{ readonly scenarioRuns: ReadonlyArray<ScenarioRun>; readonly host: RunHost; readonly chromium: string }> = []
  const kept = <Entry extends { readonly run: number }>(entries: ReadonlyArray<Entry>) => entries.filter(entry => !indexes.includes(entry.run))
  const byRun = (left: { readonly run: number }, right: { readonly run: number }) => left.run - right.run
  // Written after every run, so a failure late in the side keeps the runs already taken.
  for (const run of indexes) {
    done.push(yield* oneRun({ side, seeded, run, label, idleMs, extensions, scenarios: chosen }))
    const results: Results = {
      label,
      commit,
      host,
      node: thisProcess.nodeVersion ?? '',
      chromium: done.at(-1)?.chromium ?? previous?.chromium ?? '',
      startedAt: previous?.startedAt ?? done[0]?.host.startedAt ?? '',
      seed: { longThreadSends: long, otherThreads: seeded.others.length, seedMs: seeded.seedMs },
      wsExtensions: [...new Set([...(previous?.wsExtensions ?? []), ...extensions])],
      hosts: [...kept(previous?.hosts ?? []), ...done.map(entry => entry.host)].sort(byRun),
      runs: [...kept(previous?.runs ?? []), ...done.flatMap(entry => entry.scenarioRuns)].sort(byRun),
    }
    yield* fs.writeFileString(file, `${JSON.stringify(results, null, 2)}\n`)
  }
  yield* Console.log(file)
})

const metricNames: ReadonlyArray<{ readonly key: keyof Metrics; readonly label: string }> = [
  { key: 'wsCalls', label: 'RPC calls' },
  { key: 'httpRequests', label: 'HTTP requests' },
  { key: 'wireKbReceived', label: 'kB received (wire, HTTP+WS)' },
  { key: 'wireKbSent', label: 'kB sent (wire, HTTP+WS)' },
  { key: 'wsKbReceived', label: 'WS kB received (uncompressed)' },
  { key: 'wsMessagesReceived', label: 'WS messages received' },
  { key: 'wsMessagesSent', label: 'WS messages sent' },
  { key: 'visibleMs', label: 'time (ms)' },
]

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const rounded = (value: number) => String(Math.round(value * 10) / 10)

const cell = (values: ReadonlyArray<number>) =>
  values.length === 0 ? '—' : `${rounded(median(values))} (${rounded(Math.min(...values))}–${rounded(Math.max(...values))})`

const valuesOf = (results: Results, scenario: ScenarioName, key: keyof Metrics) =>
  results.runs.flatMap(entry => {
    const value = entry.scenario === scenario ? entry.metrics[key] : null
    return value === null ? [] : [value]
  })

const loads = (results: Results) => results.hosts.map(entry => `${String(entry.loadStart)} → ${String(entry.loadEnd)}`).join(', ')

const table = Effect.fn('compare table')(function* (files: { readonly before: string; readonly after: string }) {
  const fs = yield* FileSystem.FileSystem
  const before = yield* decodeResults(yield* fs.readFileString(files.before))
  const after = yield* decodeResults(yield* fs.readFileString(files.after))
  const lines = [
    `before \`${before.commit.slice(0, 12)}\` on ${before.host}, after \`${after.commit.slice(0, 12)}\` on ${after.host}; ${String(before.runs.length / scenarios.length)} / ${String(after.runs.length / scenarios.length)} runs; median (min–max).`,
    `1-min load per run (start → end): before ${loads(before)}; after ${loads(after)}`,
    `WebSocket extensions: before ${before.wsExtensions.join(', ')}, after ${after.wsExtensions.join(', ')}. Wire kB is what crossed the proxy; WS kB is frame payload after inflating.`,
    '',
    '| scenario | metric | before median (min–max) | after median (min–max) | change |',
    '| --- | --- | --- | --- | --- |',
  ]
  const notBetter: Array<string> = []
  for (const scenario of scenarios)
    for (const metric of metricNames) {
      const was = valuesOf(before, scenario, metric.key)
      const now = valuesOf(after, scenario, metric.key)
      if (was.length === 0 && now.length === 0) continue
      const delta = median(now) - median(was)
      const sign = delta > 0 ? '+' : ''
      const percent = median(was) === 0 ? '' : ` (${sign}${String(Math.round((delta / median(was)) * 100))} %)`
      lines.push(`| ${scenario} | ${metric.label} | ${cell(was)} | ${cell(now)} | ${sign}${rounded(delta)}${percent} |`)
      if (delta >= 0 && metric.key !== 'wsMessagesSent' && metric.key !== 'wsMessagesReceived')
        notBetter.push(`${scenario} ${metric.label}: ${rounded(median(was))} → ${rounded(median(now))}${delta === 0 ? ' (no change)' : ' (worse)'}`)
    }
  lines.push('', 'Worse or unchanged:', ...notBetter.map(entry => `- ${entry}`))
  yield* Console.log(lines.join('\n'))
})

const program = Effect.gen(function* () {
  const [command, ...rest] = yield* (yield* Stdio.Stdio).args
  if (command === 'run') return yield* runSide(flagsOf(rest))
  const [before, after] = rest
  if (command === 'table' && before !== undefined && after !== undefined) return yield* table({ before, after })
  yield* Console.error(usage)
  yield* (yield* Host).setExitCode(2)
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
