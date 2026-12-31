/**
 * What one browser tab holds after a reader scrolls a very long thread up to its first message and comes back to the end,
 * and what a streaming turn then costs it.
 *
 *   node verification/bench/tab-memory/tab.ts [--messages 6000] [--width 1280] [--runs 1] [--dist <dir>]
 *     [--profile <dir>] [--snapshot <dir>] [--shots <dir>] [--reading 20] [--speed 2000]
 *
 * Builds the page (unminified, so a profile and a heap snapshot name their functions), imports a generated thread of agent
 * work into a scratch home (turns of 40 steps with prose, tool calls and a picture every 25 messages), starts `notre serve`
 * from source on an ephemeral port with an offline model, and drives Chromium. `--dist` keeps the built page in a folder
 * and reuses it: remove the folder after a source change. `--runs` repeats the reading, each in a browser of its own, on the
 * one server and thread. One JSON line per stage:
 *
 * - `open`: the thread as it opens. `open-streaming`: 5 s of a streaming answer over it.
 * - `top`: after scrolling to the first message. `back`: after returning to the newest one.
 * - `back-streaming`: the same 5 s of streaming, after the whole thread was scrolled.
 *
 * `--reading <agents>` measures a tab that is read, not filled, instead: that many other threads answer without a pause.
 *
 * - `idle`: 10 s nobody touches the page. `up`: 20 s scrolling up at `--speed` px a second (2,000; a fling is 8,000 and
 *   more). `holeMs` is how long the pane showed any of the space kept for messages not read yet, `holeMaxMs` the longest
 *   stretch of it, `scrolled` the distance made.
 * - `frames` and `kb` are what the server sent meanwhile, `byOperation` the same per operation that asked for it,
 *   `animations` what still moves, `causes` the processor time under each entry point (with `--profile`).
 *
 * `heapMb`, `nodes` and `listeners` are read after a forced collection. `rssMb` is the renderer process's resident memory
 * (`ps`), which keeps freed pages for a while. `cpuPct` is the renderer's own processor time over the stage's wall time.
 * Only the counts are repeatable on a busy machine: `drawn` (messages in the document) and `heapMb`.
 */
import { Host, testOwnerEnv } from '@notrecode/host'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Option, Path, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { callsOf } from '@notrecode/web-testing'
import { buildWeb } from '../../../apps/web/src/build.ts'
import { localConnection } from '../../../packages/sdk/src/local.ts'
import { startMockLlm } from '../memory/mock-llm.ts'

interface Metric {
  readonly name: string
  readonly value: number
}
interface ProcessInfo {
  readonly type: string
  readonly id: number
  readonly cpuTime: number
}
interface CpuProfile {
  readonly nodes: ReadonlyArray<{
    readonly id: number
    readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }
    readonly children?: ReadonlyArray<number>
  }>
  readonly samples: ReadonlyArray<number>
  readonly timeDeltas: ReadonlyArray<number>
}
interface CdpSession {
  send(method: 'Performance.getMetrics'): Promise<{ readonly metrics: ReadonlyArray<Metric> }>
  send(method: 'SystemInfo.getProcessInfo'): Promise<{ readonly processInfo: ReadonlyArray<ProcessInfo> }>
  send(method: 'Profiler.stop'): Promise<{ readonly profile: CpuProfile }>
  send(
    method:
      | 'Performance.enable'
      | 'Network.enable'
      | 'Profiler.enable'
      | 'Profiler.start'
      | 'HeapProfiler.enable'
      | 'HeapProfiler.collectGarbage'
      | 'HeapProfiler.takeHeapSnapshot',
  ): Promise<void>
  on(event: 'HeapProfiler.addHeapSnapshotChunk', listener: (chunk: { readonly chunk: string }) => void): void
  on(
    event: 'Network.webSocketFrameReceived' | 'Network.webSocketFrameSent',
    listener: (frame: { readonly response: { readonly payloadData: string } }) => void,
  ): void
  on(event: 'Network.dataReceived', listener: (data: { readonly dataLength: number }) => void): void
}
interface PageLike {
  readonly goto: (url: string) => Promise<void>
  readonly waitForSelector: (selector: string, options: { readonly state: 'attached' | 'visible'; readonly timeout: number }) => Promise<void>
  readonly evaluate: <A, I>(fn: (input: I) => A | Promise<A>, input: I) => Promise<A>
  readonly screenshot: (options: { readonly path: string }) => Promise<void>
  readonly mouse: { readonly wheel: (deltaX: number, deltaY: number) => Promise<void>; readonly move: (x: number, y: number) => Promise<void> }
  readonly context: () => { readonly newCDPSession: (page: PageLike) => Promise<CdpSession> }
}
interface BrowserLike {
  readonly newPage: (options: { readonly viewport: { readonly width: number; readonly height: number } }) => Promise<PageLike>
  readonly newBrowserCDPSession: () => Promise<CdpSession>
  readonly close: () => Promise<void>
}
interface ChromiumModule {
  readonly chromium: { readonly launch: () => Promise<BrowserLike> }
}

const flagOf = (args: ReadonlyArray<string>) => (name: string) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : (args[at + 1] ?? '')
}
const round = (value: number) => Math.round(value * 10) / 10

const turnSteps = 40
const imageEvery = 25
const streamMs = 10_000
const streamChunks = 100

/** A small PNG no other index draws: flat bands, so it compresses to a few kilobytes and still decodes to its full size. */
const picture = async (index: number) => {
  const width = 800
  const height = 500
  const raw = new Uint8Array((width * 3 + 1) * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3
      raw[at] = (index * 37 + (y >> 4) * 11) & 255
      raw[at + 1] = (index * 91 + (x >> 5) * 7) & 255
      raw[at + 2] = (index * 13) & 255
    }
  const packed = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())
  const crc = (bytes: Uint8Array) => {
    let value = ~0
    for (const byte of bytes) {
      value ^= byte
      for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
    }
    return ~value >>> 0
  }
  const chunk = (name: string, data: Uint8Array) => {
    const out = new Uint8Array(data.length + 12)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    out.set(new TextEncoder().encode(name), 4)
    out.set(data, 8)
    view.setUint32(data.length + 8, crc(out.subarray(4, data.length + 8)))
    return out
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 2, 0, 0, 0], 8)
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', packed), chunk('IEND', new Uint8Array())]
  const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** One message of the generated thread: a person's question, then an agent's steps, the last one a report. */
const partsOf = (index: number, uri: string | undefined) => {
  const step = index % (turnSteps + 1)
  const attachment = uri === undefined ? [] : [{ _tag: 'AttachmentRef', uri, mediaType: 'image/png', name: `shot-${index}.png`, width: 800, height: 500 }]
  if (step === 0) return [{ _tag: 'Text', text: `Message ${index}. Please look at module ${index} and tell me what changed since yesterday.` }, ...attachment]
  const stamp = { _tag: 'Extension', kind: 'agent.step', data: { runId: `run-${Math.floor(index / (turnSteps + 1))}`, step } }
  if (step === turnSteps)
    return [
      {
        _tag: 'Text',
        text: `Message ${index}.\n\n## Report ${index}\n\n${'The module reads its input once and hands the rows on, so nothing is asked for twice. '.repeat(4)}\n\n- the first point of ${index}\n- the second point\n\n\`\`\`ts\nexport const step${index} = (rows: ReadonlyArray<string>) => rows.length\n\`\`\``,
      },
      ...attachment,
      stamp,
    ]
  return [
    ...(step % 2 === 0 ? [{ _tag: 'Text', text: `Message ${index}.\n\nReading module ${index} next: ${'the caller passes the rows down. '.repeat(5)}` }] : []),
    { _tag: 'ToolCall', callId: `call-${index}`, tool: 'fs.read', input: { path: `/src/module-${index}.ts` } },
    { _tag: 'ToolResult', callId: `call-${index}`, output: `${'export const value = 1\n'.repeat(160)}// result ${index}\n`, isError: false },
    ...attachment,
    stamp,
  ]
}

const Id = Schema.Struct({ id: Schema.String })
const Uri = Schema.Struct({ uri: Schema.String })
/** What the bench reads of a frame of the wire protocol, sent or received. */
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ _tag: Schema.String, id: Schema.optionalKey(Schema.String), operation: Schema.optionalKey(Schema.String) })),
)

/** The top self-time functions of a CPU profile, as `ms function file:line`. */
const topSelf = (profile: CpuProfile) => {
  const byId = new Map(profile.nodes.map(node => [node.id, node.callFrame]))
  const self = new Map<string, number>()
  for (const [index, id] of profile.samples.entries()) {
    const frame = byId.get(id)
    if (frame === undefined || frame.functionName === '(idle)') continue
    const key = `${frame.functionName || '(anonymous)'} ${frame.url.split('/').at(-1) ?? ''}:${frame.lineNumber + 1}`
    self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[index] ?? 0) / 1000)
  }
  return [...self]
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, 25)
    .map(([key, ms]) => `${round(ms)} ${key}`)
}

/** Processor time under each function the browser itself called: what woke the page, with everything it led to. */
const causesOf = (profile: CpuProfile) => {
  const byId = new Map(profile.nodes.map(node => [node.id, node]))
  const parent = new Map(profile.nodes.flatMap(node => (node.children ?? []).map(child => [child, node.id] as const)))
  const total = new Map<string, number>()
  for (const [index, id] of profile.samples.entries()) {
    const path: Array<string> = []
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
      const frame = byId.get(at)?.callFrame
      if (frame !== undefined && frame.functionName !== '(root)') path.push(`${frame.functionName || '(anonymous)'}:${frame.lineNumber + 1}`)
    }
    const cause = path.toReversed().slice(0, 3).join(' > ')
    if (cause === '(idle)') continue
    total.set(cause, (total.get(cause) ?? 0) + (profile.timeDeltas[index] ?? 0) / 1000)
  }
  return [...total]
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, 25)
    .map(([key, ms]) => `${round(ms)} ${key}`)
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const flag = flagOf(yield* (yield* Stdio.Stdio).args)
  const messages = Number(flag('messages') ?? '6000')
  const width = Number(flag('width') ?? '1280')
  const runs = Number(flag('runs') ?? '1')
  const writers = flag('reading')
  const speed = Number(flag('speed') ?? '2000')
  const profileDir = flag('profile')
  const snapshotDir = flag('snapshot')
  const shotsDir = flag('shots')
  const repo = path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '../../..')
  const scratch = path.join('/tmp/notre-tab-memory', `tab-${WallClock.currentTimeMillis()}`)
  const home = path.join(scratch, 'home')
  const kept = flag('dist')
  const dist = kept ?? path.join(scratch, 'dist')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(scratch, { recursive: true })))
  for (const dir of [profileDir, snapshotDir, shotsDir]) if (dir !== undefined) yield* fs.makeDirectory(dir, { recursive: true })

  if (kept === undefined || !(yield* fs.exists(path.join(kept, 'index.html')))) yield* buildWeb({ write: true, outDir: dist, minify: false })
  const mock = yield* startMockLlm({ turnMs: streamMs, chunks: streamChunks })
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    JSON.stringify({
      plugins: {
        builtin: {
          models: { config: { accounts: [{ id: 'mock', provider: 'mock', apiKey: 'secret:MOCK', baseUrl: `${mock.url}/v1` }] } },
          web: { config: { setupOpens: 'never' } },
        },
      },
    }),
  )

  const threadId = yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = localConnection({ home, project: null })
      yield* Effect.addFinalizer(() => Effect.ignore(connection.close))
      const uris = new Map<number, string>()
      for (let index = imageEvery; index < messages; index += imageEvery) {
        const base64 = yield* Effect.promise(() => picture(index))
        const stored = yield* connection.invokeEncoded('artifacts.put', { base64, name: `shot-${index}.png`, mediaType: 'image/png' })
        const uri = Schema.decodeUnknownSync(Schema.Union([Uri, Schema.Struct({ artifact: Uri })]))(stored)
        uris.set(index, 'uri' in uri ? uri.uri : uri.artifact.uri)
      }
      const now = WallClock.currentTimeMillis()
      // Fifteen hours of work, evenly spread.
      const spacing = Math.floor((15 * 3_600_000) / messages)
      const imported = yield* connection.invokeEncoded('threads.import', {
        asNew: true,
        document: {
          format: 'notrecode.threads.export',
          version: 1,
          exportedAt: now,
          thread: {
            id: 'tab-memory',
            title: 'Tab memory bench',
            project: null,
            createdBy: human,
            createdAt: now - messages * spacing,
            updatedAt: now,
            archivedAt: null,
            forkedFrom: null,
            importedFrom: null,
          },
          messages: Array.from({ length: messages }, (_, index) => ({
            id: `m${index}`,
            thread: 'tab-memory',
            seq: index + 1,
            parts: partsOf(index, uris.get(index)),
            author: index % (turnSteps + 1) === 0 ? human : agent,
            onBehalfOf: null,
            correlationId: `m${index}`,
            at: now - (messages - index) * spacing,
          })),
        },
      })

      return Schema.decodeUnknownSync(Id)(imported).id
    }),
  )

  const server = yield* spawner.spawn(
    ChildProcess.make(host.execPath, [path.join(repo, 'apps/cli/src/main.ts'), 'serve', '--no-hot', '--port', '0'], {
      cwd: home,
      env: {
        NOTRECODE_HOME: home,
        HOME: home,
        NOTRECODE_OPEN: '0',
        NOTRECODE_WEB_DIST: dist,
        NOTRECODE_SECRET_MOCK: 'mock',
        NODE_NO_WARNINGS: '1',
        ...(yield* testOwnerEnv),
      },
      extendEnv: true,
    }),
  )
  yield* Effect.addFinalizer(() => Effect.ignore(server.kill({ killSignal: 'SIGTERM' })))
  yield* Effect.forkScoped(Stream.runDrain(server.stderr))
  const address = yield* server.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter(line => line.startsWith('http://')),
    Stream.runHead,
    Effect.timeoutOption('120 seconds'),
    Effect.map(Option.flatten),
  )
  if (address._tag === 'None') return yield* Effect.die(new Error('notre serve never printed its address'))
  const url = address.value.trim()
  const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
  const invoke = (operation: string, body: Schema.Json) =>
    Effect.promise(async () => {
      const response = await fetch(`${url}/invoke/${operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error(`${operation} answered ${response.status}: ${await response.text()}`)
      const answer: unknown = await response.json()
      return answer
    })

  const playwrightHref = import.meta.resolve('../../../apps/web/node_modules/@playwright/test/index.mjs')
  // SAFETY: `playwrightHref` resolves the Playwright build the web tests use, whose only export this needs is `chromium`.
  const { chromium } = (yield* Effect.promise(() => import(playwrightHref))) as ChromiumModule
  let turns = 0
  /** One reader in a browser of their own: opens the thread, scrolls to its first message and back, with a turn streaming before and after. */
  const reader = Effect.fnUntraced(function* (run: number) {
    const { link } = Schema.decodeUnknownSync(Schema.Struct({ link: Schema.String }))(yield* invoke('web.signIn', {}))
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch()),
      candidate => Effect.promise(() => candidate.close()),
    )
    const page = yield* Effect.promise(() => browser.newPage({ viewport: { width, height: 800 } }))
    const cdp = yield* Effect.promise(() => page.context().newCDPSession(page))
    const system = yield* Effect.promise(() => browser.newBrowserCDPSession())
    for (const method of ['Performance.enable', 'Profiler.enable', 'HeapProfiler.enable', 'Network.enable'] as const)
      yield* Effect.promise(() => cdp.send(method))
    yield* Effect.promise(() => page.goto(link))
    yield* Effect.promise(() => page.waitForSelector('#messages, [id^="select-"]', { state: 'attached', timeout: 60_000 }))
    yield* Effect.promise(() => page.goto(`${url}/?panel=p1&view=thread&thread=${encodeURIComponent(threadId)}`))
    yield* Effect.promise(() => page.waitForSelector('#messages [data-turn]', { state: 'visible', timeout: 60_000 }))

    const sent = { frames: 0, bytes: 0 }
    const received = (bytes: number) => {
      sent.frames += 1
      sent.bytes += bytes
    }
    /** What each request on the socket asked for, and what its answers cost: a frame names its request by id. */
    const asked = new Map<string, string>()
    let answers = new Map<string, { frames: number; bytes: number }>()
    const framesIn = (payload: string) => Option.toArray(Option.map(decodeFrame(payload), frame => ({ ...frame, bytes: payload.length })))
    cdp.on('Network.webSocketFrameSent', ({ response }) => {
      for (const { id, operation } of callsOf(response.payloadData).flatMap(framesIn)) if (id !== undefined && operation !== undefined) asked.set(id, operation)
    })
    cdp.on('Network.webSocketFrameReceived', ({ response }) => {
      received(response.payloadData.length)
      for (const { id, _tag, bytes } of framesIn(response.payloadData)) {
        const operation = asked.get(id ?? '') ?? _tag
        const sum = answers.get(operation) ?? { frames: 0, bytes: 0 }
        answers.set(operation, { frames: sum.frames + 1, bytes: sum.bytes + bytes })
      }
    })
    cdp.on('Network.dataReceived', ({ dataLength }) => received(dataLength))

    /** The renderer holding the page: the one that spent the most processor time. */
    const renderer = Effect.promise(async () => {
      const { processInfo } = await system.send('SystemInfo.getProcessInfo')
      return processInfo.filter(info => info.type === 'renderer').toSorted((left, right) => right.cpuTime - left.cpuTime)[0]
    })
    const rss = (pid: number) =>
      Effect.gen(function* () {
        const ps = yield* spawner.spawn(ChildProcess.make('ps', ['-o', 'rss=', '-p', String(pid)]))
        const kilobytes = yield* ps.stdout.pipe(Stream.decodeText(), Stream.mkString)

        return Number(kilobytes.trim()) / 1024
      }).pipe(Effect.scoped)

    const measured = (stage: string, act: Effect.Effect<Readonly<Record<string, number>> | void>) =>
      Effect.gen(function* () {
        const read = () => Effect.promise(async () => new Map((await cdp.send('Performance.getMetrics')).metrics.map(metric => [metric.name, metric.value])))
        const before = yield* read()
        const cpuBefore = (yield* renderer)?.cpuTime ?? 0
        const sentBefore = { ...sent }
        answers = new Map()
        const started = performance.now()
        if (profileDir !== undefined) yield* Effect.promise(() => cdp.send('Profiler.start'))
        const found = yield* act
        const profile = profileDir === undefined ? undefined : (yield* Effect.promise(() => cdp.send('Profiler.stop'))).profile
        const wallMs = performance.now() - started
        const sentHere = { frames: sent.frames - sentBefore.frames, kb: Math.round((sent.bytes - sentBefore.bytes) / 1024) }
        const byOperation = Object.fromEntries(
          [...answers]
            .toSorted(([, left], [, right]) => right.bytes - left.bytes)
            .slice(0, 12)
            .map(([operation, { frames, bytes }]) => [operation, { frames, kb: round(bytes / 1024) }]),
        )
        const process = yield* renderer
        const after = yield* read()
        yield* Effect.promise(() => cdp.send('HeapProfiler.collectGarbage'))
        yield* Effect.promise(() => cdp.send('HeapProfiler.collectGarbage'))
        const settled = yield* read()
        const drawn = yield* Effect.promise(() =>
          page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
            return {
              drawn: document.querySelectorAll('#messages [data-message-id]').length,
              images: document.querySelectorAll('#messages img').length,
              scrollTop: Math.round(scroller?.scrollTop ?? 0),
              scrollHeight: scroller?.scrollHeight ?? 0,
              animations: document
                .getAnimations()
                .filter(animation => animation.playState === 'running')
                .map(animation => (animation.effect instanceof KeyframeEffect ? (animation.effect.target?.outerHTML ?? '').slice(0, 90) : '')),
            }
          }, undefined),
        )
        yield* Console.log(
          JSON.stringify({
            run,
            stage,
            messages,
            width,
            wallMs: Math.round(wallMs),
            heapMb: round((settled.get('JSHeapUsedSize') ?? 0) / 1_048_576),
            rssMb: Math.round(yield* rss(process?.id ?? 0)),
            nodes: settled.get('Nodes'),
            listeners: settled.get('JSEventListeners'),
            cpuPct: Math.round((((process?.cpuTime ?? 0) - cpuBefore) * 100_000) / wallMs),
            scriptPct: Math.round((((after.get('ScriptDuration') ?? 0) - (before.get('ScriptDuration') ?? 0)) * 100_000) / wallMs),
            stylePct: Math.round((((after.get('RecalcStyleDuration') ?? 0) - (before.get('RecalcStyleDuration') ?? 0)) * 100_000) / wallMs),
            layoutPct: Math.round((((after.get('LayoutDuration') ?? 0) - (before.get('LayoutDuration') ?? 0)) * 100_000) / wallMs),
            styles: (after.get('RecalcStyleCount') ?? 0) - (before.get('RecalcStyleCount') ?? 0),
            layouts: (after.get('LayoutCount') ?? 0) - (before.get('LayoutCount') ?? 0),
            ...sentHere,
            byOperation,
            ...drawn,
            ...found,
            ...(profile === undefined ? {} : { causes: causesOf(profile), topSelfMs: topSelf(profile) }),
          }),
        )
        if (profile !== undefined && profileDir !== undefined) yield* fs.writeFileString(path.join(profileDir, `${stage}.cpuprofile`), JSON.stringify(profile))
        if (shotsDir !== undefined) yield* Effect.promise(() => page.screenshot({ path: path.join(shotsDir, `${stage}-${width}.png`) }))
        if (snapshotDir !== undefined && (stage === 'open' || stage === 'top' || stage === 'back')) {
          const chunks: Array<string> = []
          cdp.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => chunks.push(chunk))
          yield* Effect.promise(() => cdp.send('HeapProfiler.takeHeapSnapshot'))
          yield* Stream.fromIterable(chunks.splice(0)).pipe(Stream.encodeText, Stream.run(fs.sink(path.join(snapshotDir, `${stage}.heapsnapshot`))))
        }
      })

    /** Whether `text` is drawn `times` times, asked once per frame until it is. */
    const seen = (text: string, times: number) =>
      Effect.promise(() =>
        page.evaluate(
          ({ text, times }) =>
            new Promise<void>((resolve, reject) => {
              const from = performance.now()
              const check = () => {
                if ((document.getElementById('messages')?.textContent ?? '').split(text).length > times) resolve()
                else if (performance.now() - from > 90_000) reject(new Error(`never drew ${text} ${times} times`))
                else setTimeout(check, 250)
              }
              check()
            }),
          { text, times },
        ),
      )
    /** Wheels one way until the reader is at that end of the thread. */
    const wheel = (direction: -1 | 1) =>
      Effect.promise(async () => {
        await page.mouse.move(width / 2, 300)
        for (let still = 0, index = 0; still < 20 && index < 6000; index++) {
          await page.mouse.wheel(0, direction * 2400)
          const ended = await page.evaluate(
            up =>
              new Promise<boolean>(resolve =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                    if (scroller === null) return resolve(false)
                    if (!up) return resolve(scroller.scrollTop >= -1)
                    resolve((document.getElementById('messages')?.textContent ?? '').includes('Message 0.'))
                  }),
                ),
              ),
            direction === -1,
          )
          still = ended ? still + 1 : 0
        }
      })
    /** Five seconds in the middle of a streaming answer. */
    const streaming = (stage: string) =>
      Effect.gen(function* () {
        yield* invoke('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text: 'Say something long.' }] })
        yield* invoke('agent.run', { threadId, model: 'mock/mock', wait: false })
        yield* seen('token10 ', turns + 1)
        yield* measured(stage, Effect.sleep('5 seconds'))
        turns += 1
        yield* seen(`token${streamChunks - 1}`, turns)
      })

    /** Scrolls up at a steady speed and says how much of the time the pane showed the space of messages not read yet. */
    const up = Effect.promise(() =>
      page.evaluate(
        ({ speed, lasts }) =>
          new Promise<Record<string, number>>(resolve => {
            const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
            const from = performance.now()
            let [last, holeMs, stretch, holeMaxMs, longestFrameMs, scrolled] = [from, 0, 0, 0, 0, 0]
            const step = (now: number) => {
              if (scroller === null || now - from > lasts) return resolve({ holeMs, holeMaxMs, longestFrameMs, scrolled })
              const passed = Math.max(0, now - last)
              last = now
              const reserve = document.querySelector('[data-part="timeline-history-reserve"]')?.getBoundingClientRect()
              const pane = scroller.getBoundingClientRect()
              const hole = reserve !== undefined && reserve.height > 0 && reserve.bottom > pane.top + 1 && reserve.top < pane.bottom
              stretch = hole ? stretch + passed : 0
              holeMs = Math.round(holeMs + (hole ? passed : 0))
              holeMaxMs = Math.round(Math.max(holeMaxMs, stretch))
              longestFrameMs = Math.round(Math.max(longestFrameMs, passed))
              const before = scroller.scrollTop
              scroller.scrollTop = before - (speed * passed) / 1000
              scrolled = Math.round(scrolled + before - scroller.scrollTop)
              requestAnimationFrame(step)
            }
            requestAnimationFrame(step)
          }),
        { speed, lasts: 20_000 },
      ),
    )
    if (writers !== undefined) {
      yield* measured('idle-alone', Effect.sleep('10 seconds'))
      yield* measured('up-alone', up)
      yield* Effect.promise(() => page.goto(`${url}/?panel=p1&view=thread&thread=${encodeURIComponent(threadId)}`))
      yield* Effect.promise(() => page.waitForSelector('#messages [data-turn]', { state: 'visible', timeout: 60_000 }))
      for (let writer = 0; writer < Number(writers); writer++) {
        const { id: thread } = Schema.decodeUnknownSync(Id)(yield* invoke('threads.create', { title: `Writer ${writer}` }))
        const turn = Effect.gen(function* () {
          yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Say something long.' }] })
          yield* invoke('agent.run', { threadId: thread, model: 'mock/mock', wait: true })
        })
        yield* Effect.forkScoped(Effect.forever(turn))
      }
      yield* Effect.sleep('5 seconds')
      yield* measured('idle', Effect.sleep('10 seconds'))
      yield* measured('up', up)
      return
    }
    yield* measured('open', Effect.sleep('2 seconds'))
    yield* streaming('open-streaming')
    yield* measured('top', wheel(-1))
    yield* measured('back', wheel(1).pipe(Effect.andThen(Effect.sleep('2 seconds'))))
    yield* streaming('back-streaming')
  })
  for (let run = 1; run <= runs; run++) yield* Effect.scoped(reader(run))
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
