import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { ApprovalRequired, OperationDenied } from '@notrecode/kernel/errors'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, Option, Redacted, Schema, Stream, SubscriptionRef } from 'effect'
import { createServer, type Plugin } from 'vite'
import {
  BrowserRefused,
  browserClose,
  browserEngineOpen,
  browserEngines,
  browserHistory,
  browserHold,
  browserInput,
  browserNavigate,
  browserScreenshot,
  browserSnapshot,
  browserStatus,
  browserTab,
  browserDrawn,
  browserView,
  browserViewport,
} from '../src/contracts.ts'
import { browserPlugin } from '../src/plugin.ts'

/**
 * The claim these tests make: a person sees and uses a thread's browser from the panel's own operations: pictures of the
 * page, the tabs it has, their clicks and keys on the real page, while an agent that shares it is kept out for as long as
 * they hold it. The page is served by Vite on an ephemeral port and the browser is the real Chromium.
 */

const pad = `<!doctype html><title>Pad</title><style>html,body{margin:0}button,a,input{position:absolute;left:0;width:200px;height:50px;box-sizing:border-box}</style>
<button style="top:0" onclick="document.title='pressed '+event.detail">Press</button>
<input style="top:60px" oninput="document.title=this.value">
<a style="top:120px" target="_blank" href="/other">Other</a>
<a style="top:180px" href="/away">Away</a>`

const bodies = new Map([
  ['/pad', pad],
  ['/other', '<!doctype html><title>Other page</title><h1>Other</h1>'],
  // Says how many pixels its screen has per CSS pixel, and goes on moving for a moment after a wheel turn.
  [
    '/long',
    '<!doctype html><script>document.title=devicePixelRatio;addEventListener("wheel",()=>scrollBy({top:900,behavior:"smooth"}))</script><h1>Long</h1><div style="height:9000px;background:linear-gradient(red,blue)">',
  ],
])

/** A page that answers no turn of the wheel before the test lets it, and says in its title how far they went in all. */
const slow = Promise.withResolvers<void>()
bodies.set(
  '/slow',
  `<!doctype html><title>Slow</title><body style="margin:0"><button style="width:200px;height:50px" onclick="document.title=way">Way</button><script>
let way=0;addEventListener("wheel",event=>{way+=event.deltaY;const held=new XMLHttpRequest();held.open("GET","/held",false);held.send()},{passive:false})</script>`,
)

const pages: Plugin = {
  name: 'live-view-pages',
  configureServer: server => {
    server.middlewares.use((request, response, next) => {
      if (request.url === '/away') {
        response.writeHead(302, { location: `http://elsewhere.localhost:${request.headers.host?.split(':')[1]}/other` })
        response.end()
        return
      }
      if (request.url === '/held') {
        void slow.promise.then(() => response.end())
        return
      }
      const body = bodies.get(request.url ?? '')
      if (body === undefined) return next()
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end(body)
    })
  },
}

const site = Effect.acquireRelease(
  Effect.promise(async () => {
    const server = await createServer({
      root: `${import.meta.dirname}/fixture`,
      configFile: false,
      logLevel: 'silent',
      plugins: [pages],
      server: { host: '127.0.0.1', port: 0 },
    })
    await server.listen()
    const url = server.resolvedUrls?.local[0]
    if (url === undefined) throw new Error('the fixture server did not report a URL')
    return { server, origin: new URL(url).origin }
  }),
  ({ server }) => Effect.promise(() => server.close()),
)

const person = withInvocation(human('owner', { channel: 'web' }))
const byAgent = withInvocation(agent('agent:default'))
const at = (y: number) => ({ x: 20, y })
const clickAt = (y: number) => [
  { _tag: 'Down' as const, ...at(y), button: 'left' as const, clicks: 1 },
  { _tag: 'Up' as const, ...at(y), button: 'left' as const, clicks: 1 },
]

type Seen = typeof browserView.output.Type
type State = Extract<Seen, { readonly _tag: 'State' }>
type Frame = Extract<Seen, { readonly _tag: 'Picture' }>
const place = (state: State) => (state.open ? state.place : undefined)

/** How many pixels a JPEG has across, and whether it was made light: its first table divides by more, the lower the quality. */
const pictureOf = ({ data }: Frame) => {
  const bytes = Buffer.from(data, 'base64')
  const { 0xdb: table = 0, 0xc0: header = 0 } = markersOf(bytes)
  return { across: bytes.readUInt16BE(header + 7), isLight: (bytes[table + 5] ?? 0) > 40 }
}

/** Where each kind of block of a JPEG starts the first time, up to its frame header. */
const markersOf = (bytes: Buffer) => {
  const found: Record<number, number> = {}
  for (let at = 2; found[0xc0] === undefined && at < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) found[bytes[at + 1] ?? 0] ??= at
  return found
}

/** The panel's subscription, read until it shows what the test waits for: each wait ends on the browser's own word. */
const watching = (
  kernel: Effect.Success<ReturnType<typeof makeKernel>>,
  threadId: string,
  { sharp = false, codecs = [], viewer = 'panel' }: { sharp?: boolean; codecs?: ReadonlyArray<'av1' | 'vp9'>; viewer?: string } = {},
) =>
  Effect.gen(function* () {
    let calls = 0
    const states = yield* SubscriptionRef.make<State | undefined>(undefined)
    const frames = yield* SubscriptionRef.make<Frame | undefined>(undefined)
    yield* kernel.stream(browserView, { threadId, viewer, codecs }).pipe(
      Stream.runForEach(each =>
        each._tag === 'State'
          ? SubscriptionRef.set(states, each)
          : Effect.andThen(SubscriptionRef.set(frames, each), kernel.invoke(browserDrawn, { threadId, viewer, number: each.number, size: 4, sharp })),
      ),
      person,
      Effect.forkScoped,
    )
    const first = <A>(ref: SubscriptionRef.SubscriptionRef<A | undefined>, wanted: (each: A) => boolean) =>
      SubscriptionRef.changes(ref).pipe(
        Stream.filter(each => each !== undefined),
        Stream.filter(wanted),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      )

    return {
      state: (wanted: (state: State) => boolean) => first(states, wanted),
      frame: (wanted: (frame: Frame) => boolean) => first(frames, wanted),
      /** Looks from now on, for a picture the next one can replace before what makes it come has returned. */
      soon: (wanted: (frame: Frame) => boolean) => Effect.forkScoped(first(frames, wanted), { startImmediately: true }),
      act: (events: (typeof browserInput.input.Type)['events']) => kernel.invoke(browserInput, { threadId, viewer, number: (calls += 1), events }).pipe(person),
    }
  })

describe('live view', () => {
  it.live(
    'shows the page a person opens, takes their clicks and keys, follows its tabs, and keeps an agent out while they hold it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const kernel = yield* makeKernel([browserPlugin({ enabled: true })])
          const threadId = 'thread-live'
          const seen = yield* watching(kernel, threadId)
          assert.deepStrictEqual(yield* seen.state(() => true), { _tag: 'State', open: false, held: false }, 'a view of a thread without a browser starts none')
          assert.isFalse((yield* kernel.invoke(browserStatus, { threadId })).open)

          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/pad` }).pipe(person)
          const picture = yield* seen.frame(() => true)
          assert.isTrue(picture.codec === 'jpeg' && picture.data.startsWith('/9j/') && picture.width === 1280, 'the picture is a JPEG of the page')
          yield* seen.state(each => place(each)?.tabs[0]?.title === 'Pad')

          const title = Effect.map(kernel.invoke(browserSnapshot, { threadId }), read => read.title)
          yield* seen.act(clickAt(10))
          assert.strictEqual(yield* title, 'pressed 1')
          yield* seen.state(each => place(each)?.tabs[0]?.title === 'pressed 1')
          yield* seen.act([
            ...clickAt(80),
            { _tag: 'KeyDown', key: 'a' },
            { _tag: 'KeyUp', key: 'a' },
            { _tag: 'KeyDown', key: 'é' },
            { _tag: 'KeyUp', key: 'é' },
            { _tag: 'Text', text: ' 漢字' },
            { _tag: 'KeyDown', key: 'Backspace' },
            { _tag: 'KeyUp', key: 'Backspace' },
          ])
          assert.strictEqual(yield* title, 'aé 漢')

          yield* seen.act(clickAt(140))
          const two = place(yield* seen.state(each => place(each)?.tabs.length === 2 && place(each)?.active === 't2'))
          assert.isTrue(two?.tabs[1]?.url.endsWith('/other') === true || two?.tabs[1]?.url === 'about:blank', JSON.stringify(two))
          yield* kernel.invoke(browserTab, { threadId, action: 'close', tab: 't2' }).pipe(person)
          yield* seen.state(each => place(each)?.tabs.length === 1 && place(each)?.active === 't1')

          yield* kernel.invoke(browserViewport, { threadId, width: 390, height: 844 }).pipe(person)
          const phone = yield* seen.frame(each => each.width === 390)
          assert.isTrue(phone.height === 844, 'the picture follows the size of the page')

          yield* kernel.invoke(browserHold, { threadId, held: true }).pipe(person)
          yield* seen.state(each => each.held)
          const refused = yield* Effect.flip(kernel.invoke(browserSnapshot, { threadId }).pipe(byAgent))
          assert.include(Schema.is(OperationDenied)(refused) ? refused.reason : refused.message, 'A person is using this thread’s browser')
          assert.strictEqual(yield* title, 'aé 漢', 'the person still reads it')
          yield* kernel.invoke(browserHold, { threadId, held: false }).pipe(person)
          assert.strictEqual((yield* kernel.invoke(browserSnapshot, { threadId }).pipe(byAgent)).title, 'aé 漢')

          yield* kernel.invoke(browserClose, { threadId }).pipe(person)
          yield* seen.state(each => !each.open)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live(
    'gives the page the next turns of the wheel before it answered the first, all of them before a click',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const kernel = yield* makeKernel([browserPlugin({ enabled: true })])
          const threadId = 'thread-wheel'
          const seen = yield* watching(kernel, threadId)
          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/slow` }).pipe(person)
          yield* seen.state(each => place(each)?.tabs[0]?.title === 'Slow')
          for (const dy of [1, 20, 300]) yield* seen.act([{ _tag: 'Wheel', x: 20, y: 200, dx: 0, dy }])
          const clicked = yield* Effect.forkScoped(seen.act(clickAt(10)))
          slow.resolve()
          yield* Fiber.join(clicked)
          yield* seen.state(each => place(each)?.tabs[0]?.title === '321')
          yield* kernel.invoke(browserClose, { threadId })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live(
    'sends sharp pictures to a sharp screen, light ones while a person acts, and keeps an agent’s screenshot at the size of the page',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const kernel = yield* makeKernel([browserPlugin({ enabled: true })])
          const threadId = 'thread-sharp'
          const seen = yield* watching(kernel, threadId, { sharp: true })
          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/long` }).pipe(person)
          const still = yield* seen.frame(each => pictureOf(each).across === 2560)
          assert.strictEqual(still.width, 1280, 'its size is still the page’s own')
          yield* seen.state(each => place(each)?.tabs[0]?.title === '2')

          const light = yield* seen.soon(each => pictureOf(each).isLight)
          yield* seen.act([{ _tag: 'Wheel', x: 20, y: 200, dx: 0, dy: 300 }])
          const busy = yield* Fiber.join(light)
          assert.strictEqual(pictureOf(busy).across, 2560, 'a light picture is as sharp as a full one')
          yield* seen.frame(each => !pictureOf(each).isLight)

          const shot = yield* kernel.invoke(browserScreenshot, { threadId }).pipe(byAgent)
          assert.strictEqual(Buffer.from(shot.base64, 'base64').readUInt32BE(16), 1280)
          yield* kernel.invoke(browserClose, { threadId })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live(
    'sends a video to a viewer who can show one, of pictures that build on each other, and JPEG to both once one comes who cannot',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const kernel = yield* makeKernel([browserPlugin({ enabled: true })])
          const threadId = 'thread-video'
          const seen = yield* watching(kernel, threadId, { sharp: true, codecs: ['vp9', 'av1'] })
          const video = yield* seen.soon(each => each.codec !== 'jpeg')
          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/long` }).pipe(person)
          const first = yield* Fiber.join(video)
          assert.deepInclude(first, { codec: 'av1', key: true, width: 1280 }, 'the first picture needs none before it')
          yield* seen.act([{ _tag: 'Wheel', x: 20, y: 200, dx: 0, dy: 300 }])
          const next = yield* seen.frame(each => !each.key)
          assert.strictEqual(next.codec, 'av1')

          const old = yield* watching(kernel, threadId, { viewer: 'old' })
          yield* old.frame(each => each.codec === 'jpeg')
          yield* seen.frame(each => each.codec === 'jpeg')
          yield* kernel.invoke(browserClose, { threadId })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live(
    'shows a page to who starts to look while it moves to another site',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const kernel = yield* makeKernel([browserPlugin({ enabled: true })])
          const threadId = 'thread-moving'
          const other = origin.replace('127.0.0.1', 'elsewhere.localhost')
          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/pad` }).pipe(person)
          // Chromium refuses about every second capture that starts in between.
          for (let turn = 0; turn < 12; turn += 1) {
            const viewer = `panel-${turn}`
            const look = Effect.flatMap(watching(kernel, threadId, { viewer, codecs: turn % 4 < 2 ? [] : ['av1'] }), seen => seen.frame(() => true))
            const move = kernel.invoke(browserNavigate, { threadId, url: `${turn % 2 === 0 ? other : origin}/other` }).pipe(person)
            yield* Effect.scoped(Effect.all([look, move], { concurrency: 'unbounded' }))
          }
          yield* kernel.invoke(browserClose, { threadId })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live(
    'keeps to JPEG where the video is switched off',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const kernel = yield* makeKernel([browserPlugin({ enabled: true, video: false })])
          const threadId = 'thread-no-video'
          const seen = yield* watching(kernel, threadId, { sharp: true, codecs: ['av1'] })
          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/long` }).pipe(person)
          const light = yield* seen.soon(each => each.codec !== 'jpeg' || pictureOf(each).isLight)
          yield* seen.act([{ _tag: 'Wheel', x: 20, y: 200, dx: 0, dy: 300 }])
          assert.strictEqual((yield* Fiber.join(light)).codec, 'jpeg')
          yield* kernel.invoke(browserClose, { threadId })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live(
    'lets a person leave this machine by their own click or address, and still asks for an agent',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const kernel = yield* makeKernel([browserPlugin({ enabled: true })])
          const threadId = 'thread-away'
          const away = `${origin.replace('127.0.0.1', 'elsewhere.localhost')}/other`
          const asked = yield* Effect.flip(kernel.invoke(browserNavigate, { threadId, url: away }).pipe(byAgent))
          assert.include(Schema.is(ApprovalRequired)(asked) ? asked.reason : asked.message, 'a person must approve')

          const seen = yield* watching(kernel, threadId)
          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/pad` }).pipe(person)
          yield* seen.act(clickAt(200))
          yield* seen.state(each => place(each)?.tabs[0]?.title === 'Other page')
          assert.strictEqual((yield* kernel.invoke(browserSnapshot, { threadId }).pipe(byAgent)).url, away, 'the host they went to is one they approved')

          yield* kernel.invoke(browserHistory, { threadId, step: 'back' }).pipe(person)
          yield* seen.state(each => place(each)?.tabs[0]?.title === 'Pad')
          yield* kernel.invoke(browserNavigate, { threadId, url: away }).pipe(person)
          yield* seen.state(each => place(each)?.tabs[0]?.title === 'Other page')
          yield* kernel.invoke(browserClose, { threadId })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )

  it.live(
    'opens a thread in the browser another plugin adds, and keeps it in the one it opened in',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { origin } = yield* site
          const added = definePlugin({
            id: 'test-engines',
            version: '0.0.0',
            setup: Effect.succeed([
              contribute(browserEngineOpen).impl({
                name: 'gone',
                match: { keys: ['gone'] },
                run: () => Effect.succeed({ _tag: 'Connect', endpoint: Redacted.make('ws://127.0.0.1:1/devtools?token=hidden'), fresh: true }),
              }),
            ]),
          })
          const kernel = yield* makeKernel([browserPlugin({ enabled: true }), added])
          assert.strictEqual((yield* kernel.invoke(browserEngines, {})).default, 'chromium')

          const gone = yield* Effect.flip(kernel.invoke(browserNavigate, { threadId: 'thread-gone', url: `${origin}/pad`, engine: 'gone' }))
          assert.isTrue(Schema.is(BrowserRefused)(gone) && gone.message.includes('127.0.0.1:1') && !gone.message.includes('hidden'), gone.message)
          assert.isFalse((yield* kernel.invoke(browserStatus, { threadId: 'thread-gone' })).open, 'a browser that did not open is not left half open')
          const unknown = yield* Effect.flip(kernel.invoke(browserNavigate, { threadId: 'thread-gone', url: `${origin}/pad`, engine: 'nope' }))
          assert.isTrue(Schema.is(BrowserRefused)(unknown) && unknown.hint.includes('browser engines'), unknown.message)

          const threadId = 'thread-own'
          yield* kernel.invoke(browserNavigate, { threadId, url: `${origin}/pad` })
          const other = yield* Effect.flip(kernel.invoke(browserNavigate, { threadId, url: `${origin}/pad`, engine: 'gone' }))
          assert.include(other.message, 'already has a browser open in "chromium"')
          yield* kernel.invoke(browserClose, { threadId })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  )
})
