/**
 * What a frame of the built web page costs during the everyday interactions: typing in the composer, scrolling a long
 * thread, opening the palette and switching threads.
 *
 *   node verification/bench/web-frame/frame.ts [--messages 2000] [--rounds 3] [--profile <dir>] [--minify] [--paste-only] [--send-only] [--live] [--draft 0,1000000] [--annotation 1000,1000000]
 *
 * Builds the page (production mode, unminified unless `--minify`, so a CPU profile names its functions), seeds a scratch
 * home in `/tmp` over the SDK with one long thread and one short one, starts `notre serve` from source on that home with
 * `NOTRECODE_WEB_DIST` naming the build, signs the owner in with a `web.signIn` link and drives Chromium with Playwright (the
 * browser the web tests use).
 *
 * Per interaction it reports, from the Chrome DevTools Protocol, the main thread's task, script, style and layout time
 * divided by the number of actions (one keystroke, one wheel event, one palette open, one switch), the longest animation
 * frame and the `long-animation-frame` entries over 50 ms. `--profile <dir>` also writes one `.cpuprofile` per
 * interaction (open it in Chrome DevTools › Performance) and prints the top self-time functions. JSON lines, no timing
 * assertion.
 */
import { testOwnerEnv } from '@notrecode/host'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Option, Path, type Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { connectLocal } from '../../../packages/sdk/src/index.ts'
import { buildWeb } from '../../../apps/web/src/build.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

interface Keyboard {
  readonly type: (text: string, options: { readonly delay: number }) => Promise<void>
  readonly press: (key: string) => Promise<void>
}
interface CdpSession {
  send(method: 'Performance.getMetrics'): Promise<{ readonly metrics: ReadonlyArray<Metric> }>
  send(method: 'Profiler.stop'): Promise<{ readonly profile: CpuProfile }>
  send(method: 'Performance.enable' | 'Profiler.enable' | 'Profiler.start'): Promise<void>
  send(method: 'Profiler.setSamplingInterval', params: { readonly interval: number }): Promise<void>
}
interface PageLike {
  readonly goto: (url: string) => Promise<void>
  readonly reload: () => Promise<void>
  readonly waitForSelector: (selector: string, options: { readonly state: 'attached' | 'visible' | 'hidden'; readonly timeout: number }) => Promise<void>
  readonly evaluate: <A, I>(fn: (input: I) => A | Promise<A>, input: I) => Promise<A>
  readonly click: (selector: string) => Promise<void>
  readonly addInitScript: (fn: () => void) => Promise<void>
  readonly keyboard: Keyboard
  readonly mouse: { readonly wheel: (deltaX: number, deltaY: number) => Promise<void>; readonly move: (x: number, y: number) => Promise<void> }
  readonly context: () => { readonly newCDPSession: (page: PageLike) => Promise<CdpSession> }
}
interface BrowserLike {
  readonly newPage: (options: { readonly viewport: { readonly width: number; readonly height: number } }) => Promise<PageLike>
  readonly close: () => Promise<void>
}
interface ChromiumModule {
  readonly chromium: { readonly launch: () => Promise<BrowserLike> }
}
interface Metric {
  readonly name: string
  readonly value: number
}
interface ProfileNode {
  readonly id: number
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }
}
interface CpuProfile {
  readonly nodes: ReadonlyArray<ProfileNode>
  readonly samples: ReadonlyArray<number>
  readonly timeDeltas: ReadonlyArray<number>
}
interface Frames {
  readonly count: number
  readonly maxMs: number
  readonly blockingMs: number
  readonly scripts: ReadonlyArray<string>
  readonly slowInputs: number
  readonly worstInputMs: number
}
interface Counts {
  readonly frames: number
  readonly events: number
}

const round = (value: number) => Math.round(value * 10) / 10
const flag = (name: string) => {
  const args = globalThis.process?.argv ?? []
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : (args[at + 1] ?? '')
}
const has = (name: string) => (globalThis.process?.argv ?? []).includes(`--${name}`)

/** The top self-time functions of a CPU profile, as `ms function url:line`. */
const topSelf = (profile: CpuProfile, limit: number) => {
  const byId = new Map(profile.nodes.map(node => [node.id, node]))
  const self = new Map<string, number>()
  profile.samples.forEach((id, index) => {
    const node = byId.get(id)
    if (node === undefined) return
    const frame = node.callFrame
    if (frame.functionName === '(idle)' || frame.functionName === '(program)') return
    const file = frame.url.split('/').at(-1) ?? ''
    const key = `${frame.functionName || '(anonymous)'} ${file}:${frame.lineNumber + 1}`
    self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[index] ?? 0) / 1000)
  })
  return [...self.entries()]
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([key, ms]) => `${round(ms)} ${key}`)
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const messages = Number(flag('messages') ?? '2000')
  const rounds = Number(flag('rounds') ?? '3')
  const profileDir = flag('profile')
  const here = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))
  const repo = path.resolve(here, '../../..')
  const scratch = path.join('/tmp/notre-web-frame', `frame-${WallClock.currentTimeMillis()}`)
  const home = path.join(scratch, 'home')
  // Kept beside the profiles, so a profile's `file:line` can be read in the chunk it names.
  const dist = profileDir === undefined ? path.join(scratch, 'dist') : path.join(profileDir, 'dist')
  yield* fs.makeDirectory(home, { recursive: true })
  // `notre serve` refuses to start in the home folder itself: it needs a project directory.
  const project = path.join(scratch, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(scratch, { recursive: true })))

  yield* buildWeb({ write: true, outDir: dist, minify: has('minify') })

  const seedingFrom = performance.now()
  const seeded = yield* Effect.promise(async () => {
    const notrecode = connectLocal({ home, project: null })
    try {
      const seed = async (title: string, count: number) => {
        const thread = await notrecode.threads.create({ title })
        const send = (index: number) =>
          notrecode.messages.send({
            thread: thread.id,
            parts:
              index % 3 === 0
                ? [
                    {
                      _tag: 'Text',
                      text: `Paragraph ${index}: the timeline draws a window, not the history, and this sentence is long enough to wrap on a narrow screen.`,
                    },
                    { _tag: 'ToolCall', callId: `call-${index}`, tool: 'read_file', input: { path: `apps/web/src/web/step-${index}.ts` } },
                    { _tag: 'ToolResult', callId: `call-${index}`, output: `export const step = ${index}\n`, isError: false },
                  ]
                : [{ _tag: 'Text', text: `Message ${index} of the frame bench.` }],
          })
        // The start goes in side by side, so a long thread is ready soon; the end keeps its order.
        const last = Math.max(0, count - 100)
        for (let from = 1; from <= last; from += 32)
          await Promise.all(Array.from({ length: Math.min(32, last - from + 1) }, (_, offset) => send(from + offset)))
        for (let index = last + 1; index <= count; index++) await send(index)
        return thread.id
      }
      return { long: await seed('Frame bench: long thread', messages), short: await seed('Frame bench: short thread', 30) }
    } finally {
      await notrecode.close()
    }
  })

  yield* Console.log(JSON.stringify({ interaction: 'seed', messages, ms: Math.round(performance.now() - seedingFrom) }))
  // Every turn `--send-only` starts answers at once: the bench times the way to the turn, not a model.
  const turns = path.join(scratch, 'turns.json')
  yield* fs.writeFileString(turns, JSON.stringify(Array.from({ length: 1000 }, (_, index) => ({ text: [`Bench answer ${index + 1}.`] }))))
  const env = {
    NOTRECODE_HOME: home,
    HOME: home,
    NOTRECODE_OPEN: '0',
    NOTRECODE_WEB_DIST: dist,
    NODE_NO_WARNINGS: '1',
    ...(has('send-only') ? { NOTRECODE_SCRIPTED_MODEL: turns } : {}),
  }
  const cli = path.join(repo, 'apps/cli/src/main.ts')
  for (const [key, value] of [
    ['web.setupOpens', 'never'],
    ['web.settingsOpensIn', 'overlay'],
  ] as const) {
    const set = yield* spawner.spawn(ChildProcess.make(globalThis.process.execPath, [cli, 'config', 'set', key, value], { cwd: project, env, extendEnv: true }))
    yield* Effect.forkScoped(Stream.runDrain(set.stdout))
    yield* Effect.forkScoped(Stream.runDrain(set.stderr))
    yield* set.exitCode
  }
  const server = yield* spawner.spawn(
    ChildProcess.make(globalThis.process.execPath, [cli, 'serve', '--no-hot', '--port', '0'], {
      cwd: project,
      env: { ...env, ...(yield* testOwnerEnv) },
      extendEnv: true,
    }),
  )
  yield* Effect.addFinalizer(() => Effect.ignore(server.kill({ killSignal: 'SIGTERM' })))
  const said: Array<string> = []
  yield* Effect.forkScoped(
    server.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(line => Effect.sync(() => said.push(line))),
    ),
  )
  const address = yield* server.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter(line => line.startsWith('http://')),
    Stream.runHead,
    Effect.timeoutOption('120 seconds'),
    Effect.map(Option.flatten),
  )
  if (address._tag === 'None') return yield* Effect.die(new Error(`notre serve never printed its address; it said:\n${said.slice(-20).join('\n')}`))
  const url = address.value.trim()
  const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
  const link = yield* Effect.promise(async () => {
    const response = await fetch(`${url}/invoke/web.signIn`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    // SAFETY: `web.signIn` answers `{ link }` to the owner credential; a missing link fails the navigation below.
    return ((await response.json()) as { readonly link: string }).link
  })

  const playwrightHref = import.meta.resolve('../../../apps/web/node_modules/@playwright/test/index.mjs')
  // SAFETY: `playwrightHref` resolves the Playwright build the web tests use, whose only export this needs is `chromium`.
  const { chromium } = (yield* Effect.promise(() => import(playwrightHref))) as ChromiumModule
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch()),
    candidate => Effect.promise(() => candidate.close()),
  )
  const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
  yield* Effect.promise(() =>
    page.addInitScript(() => {
      const frames: Array<{ duration: number; blockingDuration: number; scripts: Array<string> }> = []
      const events: Array<{ interactionId: number; duration: number }> = []
      Object.assign(globalThis, { __frames: frames, __events: events })
      // `durationThreshold` (Event Timing) is not in the DOM library's `PerformanceObserverInit` yet.
      const eventTiming = { type: 'event', buffered: true, durationThreshold: 16 }
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          // SAFETY: an `event` entry is a `PerformanceEventTiming`, which carries `interactionId` in Chromium.
          const timing = entry as PerformanceEntry & { readonly interactionId: number }
          if (timing.interactionId > 0) events.push({ interactionId: timing.interactionId, duration: timing.duration })
        }
      }).observe(eventTiming)
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          // SAFETY: a `long-animation-frame` entry carries these fields in Chromium 123+.
          const frame = entry as PerformanceEntry & {
            readonly blockingDuration: number
            readonly scripts: ReadonlyArray<{
              readonly duration: number
              readonly invoker: string
              readonly sourceFunctionName: string
              readonly sourceURL: string
            }>
          }
          frames.push({
            duration: frame.duration,
            blockingDuration: frame.blockingDuration,
            scripts: frame.scripts.map(
              script => `${Math.round(script.duration)}ms ${script.invoker} ${script.sourceFunctionName} ${script.sourceURL.split('/').at(-1) ?? ''}`,
            ),
          })
        }
      }).observe({ type: 'long-animation-frame', buffered: true })
    }),
  )
  if (has('send-only'))
    yield* Effect.promise(() =>
      page.addInitScript(() => {
        // When each call left the page and when its answer came, by operation: what a send waits for, in order.
        const calls: Array<{ operation: string; id: string; sentAt: number; answeredAt: number }> = []
        Object.assign(globalThis, { __calls: calls })
        const heard = new WeakSet<WebSocket>()
        const send = WebSocket.prototype.send
        WebSocket.prototype.send = function (this: WebSocket, data) {
          if (!heard.has(this)) {
            heard.add(this)
            this.addEventListener('message', event => {
              if (typeof event.data !== 'string') return
              // One line per frame: the server joins frames it sends close together.
              for (const frame of event.data.split('\n')) {
                const id = /^\{"_tag":"(?:Result|Failure)","id":"([^"]+)"/u.exec(frame)?.[1]
                const call = calls.find(entry => entry.id === id)
                if (call !== undefined) call.answeredAt = performance.now()
              }
            })
          }
          if (typeof data === 'string') {
            const message: { _tag: string; id?: string; operation?: string; calls?: ReadonlyArray<{ _tag: string; id?: string; operation?: string }> } =
              JSON.parse(data)
            for (const { _tag, id = '', operation = '' } of message.calls ?? [message])
              if (_tag === 'Invoke') calls.push({ operation, id, sentAt: performance.now(), answeredAt: 0 })
          }
          send.call(this, data)
        }
      }),
    )
  const cdp = yield* Effect.promise(() => page.context().newCDPSession(page))
  yield* Effect.promise(() => cdp.send('Performance.enable'))
  yield* Effect.promise(() => cdp.send('Profiler.enable'))
  yield* Effect.promise(() => cdp.send('Profiler.setSamplingInterval', { interval: 200 }))
  yield* Effect.promise(() => page.goto(link))
  yield* Effect.promise(() => page.waitForSelector(`#select-${seeded.long}`, { state: 'attached', timeout: 120_000 }))

  const metrics = () =>
    Effect.promise(async () => {
      const answer = await cdp.send('Performance.getMetrics')
      return new Map(answer.metrics.map(metric => [metric.name, metric.value]))
    })
  /** Two frames and an idle period: what the interaction scheduled has run. */
  const settle = () =>
    Effect.promise(() =>
      page.evaluate(
        () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(() => resolve(), { timeout: 2000 })))),
        undefined,
      ),
    )
  /** What the observers above saw since `from`: the long animation frames and the inputs that took 16 ms or more to paint. */
  const framesSince = (from: Counts) =>
    Effect.promise(() =>
      page.evaluate((start: Counts): Frames => {
        // SAFETY: the init script above put `__frames` and `__events` on the page.
        const seen = globalThis as unknown as {
          readonly __frames: ReadonlyArray<{ duration: number; blockingDuration: number; scripts: ReadonlyArray<string> }>
          readonly __events: ReadonlyArray<{ interactionId: number; duration: number }>
        }
        const all = seen.__frames.slice(start.frames)
        const inputs = new Map<number, number>()
        for (const event of seen.__events.slice(start.events)) inputs.set(event.interactionId, Math.max(inputs.get(event.interactionId) ?? 0, event.duration))
        return {
          count: all.length,
          maxMs: Math.round(Math.max(0, ...all.map(frame => frame.duration))),
          blockingMs: Math.round(all.reduce((sum, frame) => sum + frame.blockingDuration, 0)),
          scripts: all.flatMap(frame => frame.scripts).slice(0, 6),
          slowInputs: inputs.size,
          worstInputMs: Math.round(Math.max(0, ...inputs.values())),
        }
      }, from),
    )
  const counts = () =>
    Effect.promise(() =>
      page.evaluate((): Counts => {
        // SAFETY: the init script above put `__frames` and `__events` on the page.
        const seen = globalThis as unknown as { readonly __frames: ReadonlyArray<unknown>; readonly __events: ReadonlyArray<unknown> }
        return { frames: seen.__frames.length, events: seen.__events.length }
      }, undefined),
    )

  const measure = <A>(name: string, actions: number, interaction: Effect.Effect<A>) =>
    Effect.gen(function* () {
      yield* settle()
      const frameStart = yield* counts()
      const before = yield* metrics()
      if (profileDir !== undefined) yield* Effect.promise(() => cdp.send('Profiler.start'))
      const wallStart = performance.now()
      yield* interaction
      yield* settle()
      const wallMs = performance.now() - wallStart
      const after = yield* metrics()
      const delta = (metric: string) => ((after.get(metric) ?? 0) - (before.get(metric) ?? 0)) * 1000
      const frames = yield* framesSince(frameStart)
      const top = yield* Effect.gen(function* () {
        if (profileDir === undefined) return []
        const stopped = yield* Effect.promise(() => cdp.send('Profiler.stop'))
        yield* fs.makeDirectory(profileDir, { recursive: true })
        yield* fs.writeFileString(path.join(profileDir, `${name}.cpuprofile`), JSON.stringify(stopped.profile))

        return topSelf(stopped.profile, 12)
      })
      const per = (metric: string) => round(delta(metric) / actions)
      const line = {
        interaction: name,
        messages,
        actions,
        wallMs: Math.round(wallMs),
        taskMsPerAction: per('TaskDuration'),
        scriptMsPerAction: per('ScriptDuration'),
        styleMsPerAction: per('RecalcStyleDuration'),
        layoutMsPerAction: per('LayoutDuration'),
        slowInputs: frames.slowInputs,
        worstInputMs: frames.worstInputMs,
        longFrames: frames.count,
        longestFrameMs: frames.maxMs,
        blockingMs: frames.blockingMs,
        longFrameScripts: frames.scripts,
        topSelfMs: top,
      }
      yield* Console.log(JSON.stringify(line))

      return line
    })

  const visible = (selector: string) => Effect.promise(() => page.waitForSelector(selector, { state: 'visible', timeout: 30_000 }))
  /** The long thread's end is drawn: its last seeded message, or one that arrived since (`--live`). */
  const longRows = () =>
    Effect.promise(() =>
      page.evaluate(
        (marker: string) =>
          new Promise<void>(resolve => {
            const drawn = () => {
              const text = document.querySelector('#messages')?.textContent ?? ''
              return text.includes(marker) || text.includes('A step of the turn that runs')
            }
            const check = () => (drawn() ? resolve() : requestAnimationFrame(check))
            check()
          }),
        `Message ${messages - (messages % 3 === 0 ? 1 : 0)} of the frame bench.`,
      ),
    )
  const shortRows = () =>
    Effect.promise(() =>
      page.evaluate(
        () =>
          new Promise<void>(resolve => {
            const check = () =>
              document.querySelector('#messages')?.textContent?.includes('Message 29 of the frame bench.') === true ? resolve() : requestAnimationFrame(check)
            check()
          }),
        undefined,
      ),
    )

  /** With `--live`, a message lands in the open thread every 250 ms, as while an agent works in it. */
  const live = { on: false }
  const arrivals = Effect.promise(async () => {
    if (!live.on) return
    await fetch(`${url}/invoke/messages.send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        thread: seeded.long,
        parts: [{ _tag: 'Text', text: 'A step of the turn that runs, `with code` and a [link](https://example.com).' }],
      }),
    }).catch(() => undefined)
  }).pipe(Effect.andThen(Effect.sleep('250 millis')), Effect.forever)

  /**
   * From a paste event until what was pasted is on screen: a long text's file tile, a picture's drawn pixels, or the last
   * line of a text short enough to stay in the box. `readyMs` is when a file is read and can be sent. `frozen` stops the
   * server's process meanwhile, which is a server too busy to answer. A paste that never shows ends after 10 s, so the
   * server always goes on.
   */
  const paste = (name: string, kind: 'text' | 'image' | 'inline', frozen: boolean, first: boolean) =>
    Effect.gen(function* () {
      const signal = (value: 'SIGSTOP' | 'SIGCONT') => Effect.sync(() => globalThis.process.kill(server.pid, value))
      if (frozen) yield* signal('SIGSTOP')
      const shown = yield* Effect.promise(() =>
        page.evaluate(async kind => {
          const transfer = new DataTransfer()
          if (kind === 'text') transfer.setData('text/plain', 'a line of a pasted log, 32 bytes\n'.repeat(2048))
          else if (kind === 'inline')
            transfer.setData('text/plain', `${'a long line of a pasted text, `code` and @names in it. '.repeat(5)}\n`.repeat(90) + 'the last line')
          else {
            // Noise, which PNG cannot shrink: about 3 MB, as a screenshot of a large screen.
            const canvas = new OffscreenCanvas(1000, 1000)
            const context = canvas.getContext('2d')
            const pixels = new ImageData(1000, 1000)
            for (let at = 0; at < pixels.data.length; at += 65_536) crypto.getRandomValues(pixels.data.subarray(at, at + 65_536))
            for (let at = 3; at < pixels.data.length; at += 4) pixels.data[at] = 255
            context?.putImageData(pixels, 0, 0)
            transfer.items.add(new File([await canvas.convertToBlob({ type: 'image/png' })], 'shot.png', { type: 'image/png' }))
          }
          const draft = document.querySelector<HTMLElement>('#message-draft')
          draft?.focus()
          const visible = () => {
            if (kind === 'inline') return draft?.textContent?.includes('the last line') === true
            const tile = document.querySelector('[data-part="pending-file"]')
            const image = tile?.querySelector('img')
            return kind === 'text' ? tile !== null : image?.complete === true && image.naturalWidth > 0
          }
          const ready = () => (kind === 'inline' ? visible() : document.querySelector('[data-part="tray-remove"]') !== null)
          const from = performance.now()
          const until = (done: () => boolean) =>
            new Promise<number>(resolve => {
              const check = () => (!done() && performance.now() - from < 10_000 ? requestAnimationFrame(check) : resolve(performance.now() - from))
              requestAnimationFrame(check)
            })
          draft?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
          const [visibleMs, readyMs] = await Promise.all([until(visible), until(ready)])
          return { visibleMs, readyMs }
        }, kind),
      ).pipe(Effect.ensuring(frozen ? signal('SIGCONT') : Effect.void))
      yield* Console.log(
        JSON.stringify({
          interaction: name,
          messages,
          live: live.on,
          server: frozen ? 'frozen' : 'idle',
          first,
          visibleMs: Math.round(shown.visibleMs),
          readyMs: Math.round(shown.readyMs),
        }),
      )
      if (kind === 'inline') {
        yield* Effect.promise(() => page.click('#message-draft'))
        yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+a'))
        yield* Effect.promise(() => page.keyboard.press('Backspace'))
      } else yield* Effect.promise(() => page.click('[data-part="tray-remove"]'))
      yield* settle()
    })

  /** `notre`'s own door, as another client would call it. */
  const invoke = (operation: string, input: Schema.Json) =>
    Effect.promise(() =>
      fetch(`${url}/invoke/${operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }).then(response => response.text()),
    )

  /**
   * From Enter until each thing the reader sees and each answer the send waits for, in ms after the key: the text, the
   * annotations and the picture leave the composer, the message shows, its "Sending…" goes, and per operation when the
   * call left and when its answer came. `slowed` stops the server's process for 400 ms of every 500 ms meanwhile: a
   * server whose event loop is busy. Ends after 30 s.
   */
  const sendMessage = (
    name: string,
    carries: { readonly annotations: number; readonly picture: boolean; readonly atOnce?: boolean; readonly early?: boolean },
    slowed: boolean,
    at: number,
  ) =>
    Effect.gen(function* () {
      const text = `Bench send ${at} ${name} ${slowed ? 'slowed' : 'idle'} ${carries.early === false ? 'with' : 'early'}`
      if (carries.early !== undefined) yield* invoke('config.set', { key: 'artifacts.uploadEarly', value: carries.early })
      for (let index = 1; index <= carries.annotations; index++)
        yield* invoke('annotations.add', { threadId: seeded.long, text: 'of the frame bench', comment: `note ${index}` })
      if (carries.annotations > 0) yield* visible('[data-annotations="chip"]')
      yield* Effect.promise(() => page.click('#message-draft'))
      yield* Effect.promise(() => page.keyboard.type(text, { delay: 5 }))
      if (carries.picture) {
        yield* Effect.promise(() =>
          page.evaluate(async () => {
            const canvas = new OffscreenCanvas(600, 600)
            const context = canvas.getContext('2d')
            const pixels = new ImageData(600, 600)
            for (let from = 0; from < pixels.data.length; from += 65_536) crypto.getRandomValues(pixels.data.subarray(from, from + 65_536))
            context?.putImageData(pixels, 0, 0)
            const transfer = new DataTransfer()
            transfer.items.add(new File([await canvas.convertToBlob({ type: 'image/png' })], 'shot.png', { type: 'image/png' }))
            document
              .querySelector<HTMLElement>('#message-draft')
              ?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
          }, undefined),
        )
        yield* visible('[data-part="tray-remove"]')
      }
      // The rest of the message, about 2 s of typing: a picture is pasted while a message is written, not after its last word.
      if (carries.picture && carries.atOnce !== true) yield* Effect.promise(() => page.keyboard.type(' and here is what I mean by all of that', { delay: 50 }))
      if (carries.atOnce !== true) yield* settle()
      yield* Effect.promise(() =>
        page.evaluate((words: string) => {
          const seen: Record<string, number> = {}
          const state = { from: 0, seen }
          Object.assign(globalThis, { __send: state })
          const draft = () => document.querySelector('#message-draft')?.textContent ?? ''
          const posted = () => document.querySelector('#messages')?.textContent?.includes(words) === true
          const sending = () => document.querySelector('#messages [data-part="message-sending"]') !== null
          const marks = {
            textGoneMs: () => !draft().includes(words),
            chipGoneMs: () => document.querySelector('[data-annotations="chip"]') === null,
            pictureGoneMs: () => document.querySelector('[data-part="pending-file"]') === null,
            shownMs: posted,
            sendingGoneMs: () => posted() && !sending(),
          }
          const look = () => {
            const now = performance.now() - state.from
            for (const [mark, reached] of Object.entries(marks)) if (seen[mark] === undefined && reached()) seen[mark] = Math.round(now)
            if (Object.keys(seen).length < Object.keys(marks).length && now < 30_000) requestAnimationFrame(look)
          }
          document.addEventListener(
            'keydown',
            event => {
              if (event.key !== 'Enter') return
              state.from = performance.now()
              requestAnimationFrame(look)
            },
            { capture: true, once: true },
          )
        }, text),
      )
      const signal = (value: 'SIGSTOP' | 'SIGCONT') => Effect.sync(() => globalThis.process.kill(server.pid, value))
      const busy = signal('SIGSTOP').pipe(
        Effect.andThen(Effect.sleep('400 millis')),
        Effect.andThen(signal('SIGCONT')),
        Effect.andThen(Effect.sleep('100 millis')),
        Effect.forever,
        Effect.ensuring(signal('SIGCONT')),
      )
      const pressed = Effect.gen(function* () {
        yield* Effect.promise(() => page.keyboard.press('Enter'))
        return yield* Effect.promise(() =>
          page.evaluate(async () => {
            // SAFETY: the evaluate above and the init script put `__send` and `__calls` on the page.
            const page = globalThis as unknown as {
              readonly __send: { readonly from: number; readonly seen: Readonly<Record<string, number>> }
              readonly __calls: ReadonlyArray<{ operation: string; sentAt: number; answeredAt: number }>
            }
            const { from, seen } = page.__send
            const mine = () => page.__calls.filter(call => call.sentAt >= from)
            const done = () => Object.keys(seen).length === 5 && mine().some(call => /\.(?:run|pageRun)$/u.test(call.operation) && call.answeredAt > 0)
            await new Promise<void>(resolve => {
              const check = () => (done() || performance.now() - from > 30_000 ? resolve() : setTimeout(check, 20))
              check()
            })
            return {
              seen: { ...seen },
              calls: mine()
                .filter(call => call.answeredAt === 0 || call.answeredAt - from < 30_000)
                .slice(0, 12)
                .map(call => `${call.operation} ${Math.round(call.sentAt - from)}-${call.answeredAt === 0 ? '?' : Math.round(call.answeredAt - from)}`),
            }
          }, undefined),
        )
      })
      const result = slowed
        ? yield* Effect.scoped(Effect.forkScoped(busy).pipe(Effect.andThen(Effect.sleep('50 millis')), Effect.andThen(pressed)))
        : yield* pressed
      yield* Console.log(
        JSON.stringify({
          interaction: name,
          messages,
          server: slowed ? 'slowed' : 'idle',
          ...(carries.early === undefined ? {} : { early: carries.early }),
          round: at,
          ...result.seen,
          calls: result.calls,
        }),
      )
      // The turn this send started has answered, so the next press starts one of its own again.
      yield* Effect.promise(() =>
        page.evaluate(
          () =>
            new Promise<void>(resolve => {
              const from = performance.now()
              const quiet = () => document.querySelector('#stop, [data-part="working"]') === null
              const check = () => (quiet() || performance.now() - from > 15_000 ? setTimeout(resolve, 1_000) : setTimeout(check, 100))
              setTimeout(check, 500)
            }),
          undefined,
        ),
      )
    })

  yield* measure('open-long-thread', 1, Effect.promise(() => page.click(`#select-${seeded.long}`)).pipe(Effect.andThen(longRows())))
  yield* Effect.forkScoped(arrivals)
  if (has('send-only')) {
    yield* visible('#message-draft')
    for (let round = 1; round <= rounds; round++)
      for (const slowed of [false, true]) {
        yield* sendMessage('send-text', { annotations: 0, picture: false }, slowed, round)
        // The picture goes while the message is written, or with the message: the setting's two values, in turn.
        for (const early of round % 2 === 0 ? [true, false] : [false, true]) {
          yield* sendMessage('send-annotated', { annotations: 3, picture: true, early }, slowed, round)
          yield* sendMessage('send-picture-at-once', { annotations: 0, picture: true, atOnce: true, early }, slowed, round)
        }
      }
    return
  }
  /** Typing at the end of a draft that already holds `size` characters, kept in the browser as an earlier page left it. */
  const draftSizes = (flag('draft') ?? '')
    .split(',')
    .filter(size => size !== '')
    .map(Number)
  const typeInDraft = (size: number) =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        page.evaluate(
          async ({ key, characters }) => {
            // The draft typed before is kept at its pause; written after it, this one is what the reload reads.
            await new Promise(resolve => setTimeout(resolve, 1000))
            const line = 'A line of a long draft, as somebody pastes a log into it.\n'
            const draft = line.repeat(Math.ceil(characters / line.length)).slice(0, characters)
            localStorage.setItem(key, JSON.stringify({ draft, pending: [] }))
          },
          { key: `notrecode.draft.${seeded.long}`, characters: size },
        ),
      )
      yield* Effect.promise(() => page.reload())
      yield* longRows()
      yield* visible('notre-composer-editor')
      yield* settle()
      yield* Effect.promise(() => page.click('notre-composer-editor'))
      yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+End'))
      yield* measure(
        `type-in-draft-${String(size)}`,
        20,
        Effect.promise(() => page.keyboard.type('twenty more letters.', { delay: 40 })),
      )
    })

  const annotationSizes = (flag('annotation') ?? '')
    .split(',')
    .filter(size => size !== '')
    .map(Number)
  /** The answer of a call the bench builds on; a refusal ends the run with what the server said. */
  const answerOf = (operation: string, input: Schema.Json) =>
    invoke(operation, input).pipe(
      // SAFETY: the three operations this calls answer an object with an `id` or an `annotations` list; the tap below ends a run without either.
      Effect.map(text => JSON.parse(text) as { readonly id?: string; readonly annotations?: ReadonlyArray<{ readonly id: string }> }),
      Effect.tap(answer =>
        answer.id === undefined && answer.annotations === undefined
          ? Effect.die(new Error(`${operation} refused: ${JSON.stringify(answer).slice(0, 300)}`))
          : Effect.void,
      ),
      Effect.map(({ id = '', annotations = [] }) => ({ id, annotations })),
    )
  /** A thread whose one message is `size` characters: typing beside it, then with all of it annotated, then with that sent. */
  const typeWithAnnotation = (size: number) =>
    Effect.gen(function* () {
      const line = 'A line of a long passage, as somebody marks a whole log. '
      const passage = line
        .repeat(Math.ceil(size / line.length))
        .slice(0, size)
        .trim()
      const thread = yield* answerOf('threads.create', { title: `Annotation of ${String(size)}` })
      const message = yield* answerOf('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: passage }] })
      const type = (name: string) =>
        measure(
          `${name}-${String(size)}`,
          20,
          Effect.promise(() => page.keyboard.type('twenty more letters.', { delay: 40 })),
        )
      yield* visible(`#select-${thread.id}`)
      yield* measure(
        `open-with-passage-${String(size)}`,
        1,
        Effect.promise(() => page.click(`#select-${thread.id}`)).pipe(Effect.andThen(visible(`[id$="msg-${message.id}"]`))),
      )
      yield* Effect.promise(() => page.click('notre-composer-editor'))
      yield* type('type-before-annotation')
      const held = yield* answerOf('annotations.add', { threadId: thread.id, text: passage, comment: passage, messageId: message.id })
      yield* visible('[data-annotations="chip"]')
      yield* type('type-with-annotation')
      yield* answerOf('messages.send', {
        thread: thread.id,
        parts: [{ _tag: 'Text', text: 'See my note' }],
        annotations: held.annotations.map(draft => draft.id),
      })
      yield* visible('[data-part="message-quote"]')
      yield* type('type-after-sent-annotation')
    })

  for (let round = 0; round < rounds; round++) {
    if (annotationSizes.length > 0) {
      for (const size of annotationSizes) yield* typeWithAnnotation(size)
      continue
    }
    if (draftSizes.length > 0) {
      for (const size of draftSizes) yield* typeInDraft(size)
      continue
    }
    for (const frozen of [false, true]) {
      for (const [name, kind] of [
        ['paste-text', 'text'],
        ['paste-image', 'image'],
        ['paste-inline', 'inline'],
      ] as const) {
        // The page keeps the server's answers until it reloads, so only the paste after a reload asks for the limit.
        yield* Effect.promise(() => page.reload())
        yield* longRows()
        yield* visible('#message-draft')
        yield* settle()
        live.on = has('live')
        yield* paste(name, kind, frozen, true)
        yield* paste(name, kind, frozen, false)
        live.on = false
      }
    }
    if (has('paste-only')) continue
    yield* measure(
      'type-in-composer',
      82,
      Effect.promise(async () => {
        await page.click('notre-composer-editor')
        await page.keyboard.type('the quick brown fox jumps over the lazy d', { delay: 40 })
        for (let index = 0; index < 41; index++) await page.keyboard.press('Backspace')
      }).pipe(Effect.andThen(Effect.void)),
    )
    yield* measure(
      'scroll-long-thread',
      40,
      Effect.promise(async () => {
        const box = await page.evaluate(() => {
          const rect = document.querySelector('#messages')?.getBoundingClientRect()
          return rect === undefined ? null : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        }, undefined)
        if (box === null) return
        await page.mouse.move(box.x, box.y)
        for (let step = 0; step < 20; step++) {
          await page.mouse.wheel(0, -800)
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())), undefined)
        }
        for (let step = 0; step < 20; step++) {
          await page.mouse.wheel(0, 800)
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())), undefined)
        }
      }),
    )
    yield* measure('open-palette', 1, Effect.promise(() => page.keyboard.press('ControlOrMeta+k')).pipe(Effect.andThen(visible('#palette-input'))))
    yield* measure(
      'type-in-palette',
      5,
      Effect.promise(() => page.keyboard.type('runs ', { delay: 40 })),
    )
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* Effect.promise(() => page.waitForSelector('#palette-input', { state: 'hidden', timeout: 30_000 }))
    yield* measure(
      'switch-thread',
      2,
      Effect.promise(() => page.click(`#select-${seeded.short}`)).pipe(
        Effect.andThen(shortRows()),
        Effect.andThen(Effect.promise(() => page.click(`#select-${seeded.long}`))),
        Effect.andThen(longRows()),
      ),
    )
  }
})

program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise).catch(error => {
  console.error(error)
  globalThis.process.exitCode = 1
})
