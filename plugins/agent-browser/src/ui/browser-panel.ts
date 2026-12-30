import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Autocomplete, Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ColumnHandle } from '@notrecode/web-plugin/column-handle'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { inlineError, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu } from '@notrecode/web-plugin/menu'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { viewer as reader } from '@notrecode/web-plugin/viewer'
import { Clock, Effect, Latch, Layer, Match, Queue, Random, Schema, Semaphore, Stream } from 'effect'
import { typedAddress } from '../address.ts'
import {
  BrowserEngine,
  BrowserRefused,
  BrowserSearch,
  browserClose,
  browserDevTools,
  browserDevToolsSend,
  browserDrawn,
  browserEngines,
  browserForget,
  browserHistory,
  browserHold,
  browserInput,
  browserNavigate,
  browserOffMessage,
  browserSuggestions,
  browserTab,
  browserView,
  browserViewport,
  viewportLimits,
  VisitedPage,
} from '../contracts.ts'
import { devToolsFailure, devToolsPage } from '../devtools-window.ts'
import { type BrowserInputEvent, BrowserPlace, BrowserStep } from '../protocol.ts'
import { Suggestions } from '../suggestions.ts'
import { WordSearch } from '../word-search.ts'
import { AddressList } from './address-list.ts'
import { makePace } from '../pace.ts'
import { PageInput } from './page-input.ts'

/**
 * The Browser panel: the thread's own browser, live and in the person's hands. It runs on the server's machine, so
 * `localhost:5173` is the dev server there, wherever this page is read from; the agent of the thread and the person see
 * and use the same page.
 *
 * The bar and its order are a browser's, as Cursor's in-app browser keeps them: back, forward, reload, the address as
 * plain text with its host first, then who drives, the device and DevTools switches, and a menu for the rest. The device
 * bar under it (a preset, the page's width and height, turn, zoom) is the one of Chrome's DevTools. The empty state offers the dev servers that run, as VS Code's port view does. The picture and the hand-over follow Browserbase's live
 * view; pi-roam-browser is where the idea of a streamed Chromium in the harness comes from. Under the address, while a
 * person types, is what Cursor and Chrome show there: the pages they saw that fit, then a search. Enter does what is
 * typed, never what the list guesses, and nothing typed leaves the panel before that.
 *
 * DevTools is Chrome's own, docked under the page as Chrome docks it, in a frame with an origin of its own: what it shows
 * was written by the page.
 *
 * Three things a panel must not do. It never starts a browser because it was opened: `browser.view` only watches, and
 * the first address does. It never decides what is open: the bar shows what the browser says (`State`), so an agent's
 * move and a person's look the same. And it never keeps the page to itself: closing the panel leaves the browser to the
 * agent, closing the browser is its own button and asks first.
 */

/** A dev server that runs on the server's machine: one named port of a process NOTREcode started. */
const Server = Schema.Struct({ process: Schema.String, name: Schema.String, port: Schema.Int, own: Schema.Boolean })

/** What the panel reads of `processes.list`, by id: without the processes plugin it offers no server. */
const Processes = Schema.Array(
  Schema.Struct({ name: Schema.String, status: Schema.String, thread: Schema.NullOr(Schema.String), ports: Schema.Record(Schema.String, Schema.Int) }),
)

/** How large the page is drawn: scaled down to fit the panel, or this part of its own size, with scroll bars. */
const Zoom = Schema.Literals(['fit', '100', '75', '50'])

const Size = Schema.Struct({ width: Schema.Int, height: Schema.Int })
type Size = typeof Size.Type

/** What a press asks of the browser. */
const Act = Schema.Union([
  Schema.TaggedStruct('Go', { url: Schema.String, engine: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('Step', { step: BrowserStep }),
  Schema.TaggedStruct('Tab', { action: Schema.Literals(['new', 'select', 'close']), tab: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('Hold', { held: Schema.Boolean }),
  Schema.TaggedStruct('Close', {}),
  /** The browser ended on its own: what is left of it is closed, and its page opened in a new one. */
  Schema.TaggedStruct('Reopen', { url: Schema.String, engine: Schema.optionalKey(Schema.String) }),
])
type Act = typeof Act.Type

export const BrowserPanelMessage = UiSchema.TaggedEnum({
  /** The thread the panel opened on. `follows`: it was given none, so it shows the focused one's, as the focus moves. */
  Attached: { threadId: Schema.String, follows: Schema.Boolean },
  /** The page's focused thread, now and on each change. */
  FollowedThread: { threadId: Schema.String },
  /** What `browser.view` says of the browser, at the start and on each change. */
  Seen: {
    open: Schema.Boolean,
    held: Schema.Boolean,
    engine: Schema.optionalKey(Schema.String),
    place: Schema.optionalKey(BrowserPlace),
    problem: Schema.optionalKey(Schema.String),
  },
  /** The first picture of an open browser is on the screen. */
  Drawn: {},
  /** The room the page has in the panel. */
  Measured: { width: Schema.Int, height: Schema.Int },
  /** The live view ended. `off`: the plugin is turned off, which is a state with a switch, not an error. */
  Lost: { message: Schema.String, off: Schema.Boolean },
  Watched: {},
  ChoicesLoaded: { defaultEngine: Schema.String, engines: Schema.Array(BrowserEngine), servers: Schema.Array(Server) },
  SuggestionsLoaded: { search: Schema.NullOr(BrowserSearch), pages: Schema.Array(VisitedPage) },
  Typed: { value: Schema.String },
  LeftAddress: {},
  /** Escape with no list open: the field shows the page's address again. */
  ResetAddress: {},
  Submitted: {},
  ToggledSuggestions: { open: Schema.Boolean },
  PickedSuggestion: { url: Schema.String },
  PickedServer: { port: Schema.Int },
  PickedEngine: { engine: Schema.String },
  /** The device bar: off, the page is as large as the panel; on, it has a size of its own. */
  ToggledDevice: {},
  PickedDevice: { value: Schema.String },
  TypedSize: { side: Schema.Literals(['width', 'height']), value: Schema.String },
  SetSize: {},
  Turned: {},
  PickedZoom: { value: Schema.String },
  ToggledDevTools: {},
  /** DevTools drew itself. */
  DevToolsShown: {},
  /** It could not be opened, or lost the page. */
  DevToolsLost: { message: Schema.String },
  RetriedDevTools: {},
  /** How tall DevTools is, `null` for half of the room. */
  SizedDevTools: { height: Schema.NullOr(Schema.Number) },
  ToggledMenu: { open: Schema.Boolean },
  PickedMore: { value: Schema.String },
  Pressed: { act: Act },
  /** The browser did what was asked. */
  Did: { act: Act },
  /** `threadId`: whose browser refused. A panel that follows the focus may show another one by then. */
  Refused: { threadId: Schema.String, act: Schema.NullOr(Act), message: Schema.String, off: Schema.Boolean },
  Resized: {},
  /** The person kept what a confirmation was about: the browser, or the list of visited pages. */
  Kept: {},
  ConfirmedForget: {},
  /** Why they could not be deleted; empty once they are gone. */
  Forgot: { problem: Schema.String },
  DismissedError: {},
})
type BrowserPanelMessage = typeof BrowserPanelMessage.Type

const isOff = (error: unknown) => Schema.is(BrowserRefused)(error) && error.message === browserOffMessage

/** The panel's thread, from the params the shell mounted it with, else the page's focused one (`''` for none). */
export class ReadThread extends Command.Service<ReadThread>()('browser-panel/ReadThread', { args: {}, success: BrowserPanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const focused = yield* FocusedThread
      const own = params['threadId'] ?? ''

      return () => Effect.sync(() => BrowserPanelMessage.Attached({ threadId: own === '' ? focused.current() : own, follows: own === '' }))
    }),
  )
}

/** What the empty state offers: the browsers a page can open in and the dev servers that run, this thread's first. */
export class LoadChoices extends Command.Service<LoadChoices>()('browser-panel/LoadChoices', {
  args: { threadId: Schema.String },
  success: BrowserPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        Effect.gen(function* () {
          const { listed, processes } = yield* Effect.all(
            {
              listed: client.invoke(browserEngines, {}),
              processes: client.invokeById('processes.list', {}).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Processes)),
                Effect.orElseSucceed(() => []),
              ),
            },
            { concurrency: 'unbounded' },
          )
          const servers = processes
            .filter(process => process.status === 'running')
            .flatMap(process => Object.entries(process.ports).map(([name, port]) => ({ process: process.name, name, port, own: process.thread === threadId })))
            .toSorted((left, right) => Number(right.own) - Number(left.own) || left.port - right.port)

          return BrowserPanelMessage.ChoicesLoaded({ defaultEngine: listed.default, engines: listed.engines, servers })
        }).pipe(Effect.catch(error => Effect.succeed(BrowserPanelMessage.Refused({ threadId, act: null, message: describeError(error), off: isOff(error) }))))
    }),
  )
}

/** What the address bar offers under itself. Without it the bar still opens addresses, so a failure is said only to a search. */
export class LoadSuggestions extends Command.Service<LoadSuggestions>()('browser-panel/LoadSuggestions', {
  args: {},
  success: BrowserPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(browserSuggestions, {}).pipe(
          Effect.match({
            onSuccess: found => BrowserPanelMessage.SuggestionsLoaded(found),
            onFailure: () => BrowserPanelMessage.SuggestionsLoaded({ search: null, pages: [] }),
          }),
        )
    }),
  )
}

export class ForgetPages extends Command.Service<ForgetPages>()('browser-panel/ForgetPages', {
  args: {},
  success: BrowserPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(browserForget, { all: true }).pipe(
          Effect.match({
            onSuccess: () => BrowserPanelMessage.Forgot({ problem: '' }),
            onFailure: error => BrowserPanelMessage.Forgot({ problem: describeError(error) }),
          }),
        )
    }),
  )
}

/** One press, as the operation it stands for. They run side by side: Close must not wait for a page that hangs. */
export class Drive extends Command.Service<Drive>()('browser-panel/Drive', { args: { threadId: Schema.String, act: Act }, success: BrowserPanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const go = (threadId: string, { url, engine }: { readonly url: string; readonly engine?: string }) =>
        client.invoke(browserNavigate, { threadId, url, ...(engine === undefined ? {} : { engine }) })
      const run = (threadId: string, act: Act) =>
        Match.valueTags(act, {
          Go: page => go(threadId, page),
          Step: ({ step }) => client.invoke(browserHistory, { threadId, step }),
          Tab: ({ action, tab }) => client.invoke(browserTab, { threadId, action, ...(tab === undefined ? {} : { tab }) }),
          Hold: ({ held }) => client.invoke(browserHold, { threadId, held }),
          Close: () => client.invoke(browserClose, { threadId }),
          Reopen: page => Effect.andThen(client.invoke(browserClose, { threadId }), go(threadId, page)),
        })

      return ({ threadId, act }) =>
        run(threadId, act).pipe(
          Effect.match({
            onSuccess: () => BrowserPanelMessage.Did({ act }),
            onFailure: error => BrowserPanelMessage.Refused({ threadId, act, message: describeError(error), off: isOff(error) }),
          }),
        )
    }),
  )
}

/** Lays the page out in another size. Of the sizes a drag of the panel's edge goes through, only the last one counts. */
export class Resize extends Command.Service<Resize>()('browser-panel/Resize', {
  args: { threadId: Schema.String, size: Size },
  success: BrowserPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, size }) =>
        client.invoke(browserViewport, { threadId, ...size }).pipe(
          Effect.match({
            onSuccess: () => BrowserPanelMessage.Resized(),
            onFailure: error => BrowserPanelMessage.Refused({ threadId, act: null, message: describeError(error), off: false }),
          }),
        )
    }),
  )
}

/** Input calls on the way at once. None waits for the one before it, or a far server would take one step per round trip. */
const INPUT_CALLS = 16
/** Events are gathered for one frame of a screen before they are sent. */
const INPUT_GAP = '16 millis'
/** The most messages one `browser.devtools.send` call carries (`contracts.ts`). */
const DEVTOOLS_BATCH = 256
/** The server hears about the pictures that were drawn at most this often. */
const TELL_GAP = '50 millis'
const TELL_AGAIN = '1 second'

type Picture = Extract<typeof browserView.output.Type, { readonly _tag: 'Picture' }>

/**
 * The live view on the panel's stage, for as long as the panel shows this thread: `browser.view` says how the browser
 * stands and brings its pictures, `browser.drawn` how many of them the link carries, and `browser.input` takes the
 * person's pointer and keys in order.
 */
export const WatchPage = Mount.makeStream('BrowserWatch', { args: { threadId: Schema.String, run: Schema.Int } }, (node: HTMLElement, { threadId }) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const messages = yield* Queue.unbounded<BrowserPanelMessage>()
      const input = yield* Queue.unbounded<BrowserInputEvent>()
      const sizes = yield* Queue.sliding<Size>(1)
      /** Told each time the server may send more or fewer pictures. */
      const changes = yield* Queue.sliding<void>(1)
      const viewer = `${yield* Random.nextInt}:${yield* Random.nextInt}`
      let isShown = !node.ownerDocument.hidden
      const { attach, shownCodecs } = yield* pageCode(() => import('./live-page.ts'))
      const clock = yield* Clock.Clock
      const pace = makePace()
      let codecs = yield* Effect.promise(shownCodecs)
      /** Opened when the video cannot be shown after all. */
      const unreadable = yield* Latch.make(false)
      let drawn = false
      let onScreen = 0
      const page = yield* Effect.acquireRelease(
        Effect.sync(() =>
          attach<Picture>(node, {
            onInput: events => {
              for (const event of events) Queue.offerUnsafe(input, event)
            },
            onSize: size => Queue.offerUnsafe(sizes, size),
            onShown: shown => {
              isShown = shown
              Queue.offerUnsafe(changes, undefined)
            },
            onReady: picture => {
              onScreen = picture.number
              pace.came({ ...picture, shownAt: clock.currentTimeMillisUnsafe(), letters: picture.data.length })
              Queue.offerUnsafe(changes, undefined)
              if (drawn) return
              drawn = true
              Queue.offerUnsafe(messages, BrowserPanelMessage.Drawn())
            },
            onUnreadable: () => {
              codecs = []
              unreadable.openUnsafe()
            },
          }),
        ),
        attached => Effect.sync(() => attached.dispose()),
      )

      const calls = yield* Semaphore.make(INPUT_CALLS)
      let sent = 0
      const send = (events: ReadonlyArray<BrowserInputEvent>) =>
        client.invoke(browserInput, { threadId, viewer, number: (sent += 1), events }).pipe(
          Effect.asVoid,
          // A page that just closed takes no more input, and the view says so by itself. Any other refusal is shown: a
          // click that does nothing and says nothing looks like a broken page.
          Effect.catch(error =>
            Schema.is(BrowserRefused)(error)
              ? Effect.void
              : Effect.asVoid(Queue.offer(messages, BrowserPanelMessage.Refused({ threadId, act: null, message: describeError(error), off: false }))),
          ),
        )
      const using = Effect.forever(
        Effect.gen(function* () {
          for (const events of PageInput.calls(yield* Queue.takeAll(input))) {
            yield* calls.take(1)
            yield* Effect.forkScoped(Effect.ensuring(send(events), calls.release(1)))
          }
          yield* Effect.sleep(INPUT_GAP)
        }),
      )
      // Each call is recorded as a span, so one speaks for all the pictures of a moment. The next one does not wait for
      // its answer: that would leave a far server silent for a round trip.
      const telling = Effect.forever(
        Effect.gen(function* () {
          yield* Queue.take(changes)
          const said = client.invoke(browserDrawn, { threadId, viewer, number: onScreen, size: isShown ? pace.size() : 0, sharp: page.isSharp() })
          // One that is lost is made up for by the next. With none on the way that would be never, so it goes out again.
          yield* Effect.forkScoped(Effect.catch(said, () => Effect.andThen(Effect.sleep(TELL_AGAIN), Queue.offer(changes, undefined))))
          yield* Effect.sleep(TELL_GAP)
        }),
      )
      const measuring = Stream.fromQueue(sizes).pipe(
        Stream.debounce('150 millis'),
        Stream.runForEach(size => Queue.offer(messages, BrowserPanelMessage.Measured(size))),
      )
      const watchingOnce = Stream.suspend(() => client.stream(browserView, { threadId, viewer, codecs })).pipe(
        Stream.runForEach(event =>
          Match.valueTags(event, {
            Picture: picture => Effect.sync(() => page.draw(picture)),
            State: ({ open, held, engine, place, problem }) =>
              Effect.gen(function* () {
                if (!open) {
                  drawn = false
                  page.clear()
                }
                yield* Queue.offer(
                  messages,
                  BrowserPanelMessage.Seen({
                    open,
                    held,
                    ...(engine === undefined ? {} : { engine }),
                    ...(place === undefined ? {} : { place }),
                    ...(problem === undefined ? {} : { problem }),
                  }),
                )
              }),
          }),
        ),
        Effect.catch(error => Queue.offer(messages, BrowserPanelMessage.Lost({ message: describeError(error), off: isOff(error) }))),
      )
      const watching = Effect.flatMap(Effect.raceFirst(Effect.as(watchingOnce, false), Effect.as(unreadable.await, true)), again =>
        again ? watchingOnce : Effect.void,
      )
      yield* Effect.forkScoped(using)
      yield* Effect.forkScoped(telling)
      yield* Effect.forkScoped(measuring)
      yield* Effect.forkScoped(watching)
      yield* Queue.offer(messages, BrowserPanelMessage.Measured(page.size()))

      return Stream.fromQueue(messages)
    }),
  ),
)

/** How long DevTools may take to its first word: from its page being there, and from an error nothing in it caught. */
const DEVTOOLS_START = { loaded: '15 seconds', failed: '3 seconds' } as const
const isDevToolsFailure = Schema.is(devToolsFailure)

const relayOnly = 'DevTools need a direct connection to the server, and this page is connected through a relay. Open NOTREcode at the server’s own address.'

/**
 * Chrome's DevTools in the frame it is mounted on, for as long as the frame is there. The page's side is `browser.devtools`;
 * what the frame says goes to `browser.devtools.send`, in order, gathered while the last call is on its way.
 */
export const RunDevTools = Mount.makeStream(
  'BrowserDevTools',
  { args: { threadId: Schema.String, tab: Schema.String, run: Schema.Int } },
  (frame: HTMLElement, { threadId, tab }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const base = reader.artifactBase
        if (base === null || !(frame instanceof HTMLIFrameElement)) return Stream.succeed(BrowserPanelMessage.DevToolsLost({ message: relayOnly }))
        const client = yield* KernelClient
        const messages = yield* Queue.unbounded<BrowserPanelMessage>()
        const said = yield* Queue.unbounded<string>()
        const window = `${yield* Random.nextInt}:${yield* Random.nextInt}`
        const page = frame.ownerDocument
        const loaded = yield* Latch.make()
        const failed = yield* Latch.make()
        const started = yield* Latch.make()
        let isStarted = false
        let failure = ''
        const listen = ({ source, data }: MessageEvent<unknown>) => {
          if (source === null || source !== frame.contentWindow) return
          if (isDevToolsFailure(data)) {
            failure ||= data.failed
            failed.openUnsafe()
          }
          if (typeof data !== 'string') return
          Queue.offerUnsafe(said, data)
          if (isStarted) return
          // Its page being there says little: only a DevTools that runs speaks.
          isStarted = true
          started.openUnsafe()
          Queue.offerUnsafe(messages, BrowserPanelMessage.DevToolsShown())
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => page.defaultView?.addEventListener('message', listen)),
          () => Effect.sync(() => page.defaultView?.removeEventListener('message', listen)),
        )
        const lost = (message: string) => Queue.offer(messages, BrowserPanelMessage.DevToolsLost({ message }))
        const load = (version: string) => {
          const scheme = page.documentElement.dataset['scheme'] === 'dark' ? 'dark' : 'light'
          frame.addEventListener(
            'load',
            () => {
              loaded.openUnsafe()
              // Before DevTools runs: it puts the caret in its console by itself, which a frame without the focus may not.
              frame.focus()
            },
            { once: true },
          )
          // `ws` makes DevTools open its socket, which is this panel whatever the address says.
          frame.src = `${base}/browser-devtools/${version}/${devToolsPage}?ws=panel&panel=console&theme=${scheme}`
        }
        const sending = Effect.forever(
          Effect.gen(function* () {
            const waiting = yield* Queue.takeAll(said)
            for (let at = 0; at < waiting.length; at += DEVTOOLS_BATCH)
              yield* client.invoke(browserDevToolsSend, { threadId, window, messages: waiting.slice(at, at + DEVTOOLS_BATCH) })
          }),
        ).pipe(Effect.catch(error => lost(describeError(error))))
        const watching = client.stream(browserDevTools, { threadId, tab, window }).pipe(
          Stream.runForEach(event =>
            Effect.sync(() =>
              Match.valueTags(event, {
                Opened: ({ version }) => load(version),
                // An origin of its own cannot be named, so the frame takes messages from its parent alone, whoever that is.
                Said: ({ text }) => frame.contentWindow?.postMessage(text, '*'),
              }),
            ),
          ),
          Effect.andThen(lost('DevTools lost the page: its tab or its browser is gone.')),
          Effect.catch(error => lost(describeError(error))),
        )
        const tooLate = Effect.raceFirst(
          Effect.andThen(loaded.await, Effect.sleep(DEVTOOLS_START.loaded)),
          Effect.andThen(failed.await, Effect.sleep(DEVTOOLS_START.failed)),
        )
        const starting = Effect.raceFirst(
          started.await,
          Effect.andThen(
            tooLate,
            Effect.suspend(() =>
              lost(`DevTools did not start in this browser${failure === '' ? '' : ` (${failure})`}. Try again, or open NOTREcode in Chrome.`),
            ),
          ),
        )
        yield* Effect.forkScoped(sending)
        yield* Effect.forkScoped(watching)
        yield* Effect.forkScoped(starting)

        return Stream.fromQueue(messages)
      }),
    ),
)

/** A press on the address selects all of it, as a browser's does: what is typed next replaces it. */
export const SelectAddress = Mount.make('BrowserAddressSelect', { args: {} }, (node: Element) =>
  Effect.sync(() => {
    if (!(node instanceof HTMLInputElement)) return
    let fresh = false
    let pressedOn = ''
    node.addEventListener('focus', () => {
      fresh = true
      node.select()
    })
    // The press that brought the focus puts the caret down after it, unless it selected a part itself. The field keeps the
    // focus after Enter, so the first press on the next page's address counts as one too.
    node.addEventListener('click', () => {
      const here = node.dataset['browserUrl'] ?? ''
      if ((fresh || here !== pressedOn) && node.selectionStart === node.selectionEnd) node.select()
      fresh = false
      pressedOn = here
    })
  }).pipe(Effect.as(Component.noop)),
)

const Model = Schema.Struct({
  /** `null` until the params are read, `''` while a panel that follows the focus has no thread to show. */
  threadId: Schema.NullOr(Schema.String),
  /** It shows the focused thread's browser, whichever that is. */
  follows: Schema.Boolean,
  /** How the browser stands; `null` until the live view answered. */
  seen: Schema.NullOr(Schema.Struct({ open: Schema.Boolean, held: Schema.Boolean, engine: Schema.String, problem: Schema.String })),
  place: Schema.NullOr(BrowserPlace),
  drawn: Schema.Boolean,
  room: Size,
  /** The page takes the panel's own size, and follows it. */
  fits: Schema.Boolean,
  /** What the address bar holds while the person types in it; `null` shows the page's address. */
  draft: Schema.NullOr(Schema.String),
  /** The list under the address is asked for; it shows when there is something in it. */
  suggesting: Schema.Boolean,
  /** Where words are looked up; `null` until the server said it. */
  searchEngine: Schema.NullOr(BrowserSearch),
  /** The pages this person saw, the latest first. */
  pages: Schema.Array(VisitedPage),
  /** They are being deleted: a list that was read before is not shown. */
  forgetting: Schema.Boolean,
  engine: Schema.String,
  engines: Schema.Array(BrowserEngine),
  servers: Schema.NullOr(Schema.Array(Server)),
  /** The address on its way, before the browser says it is there. */
  going: Schema.String,
  off: Schema.Boolean,
  lost: Schema.String,
  /** A width or a height half typed; `null` shows the page's own. */
  typedSize: Schema.Struct({ width: Schema.NullOr(Schema.String), height: Schema.NullOr(Schema.String) }),
  /** The size the device bar goes back to. */
  device: Size,
  zoom: Zoom,
  /** DevTools under the page: its height, whether it drew itself, why it could not, and `run`, bumped by Retry. */
  devTools: Schema.NullOr(Schema.Struct({ height: Schema.Number, shown: Schema.Boolean, lost: Schema.String, run: Schema.Int })),
  menuOpen: Schema.Boolean,
  /** The question that is asked in place, before something goes for good. */
  asking: Schema.NullOr(Schema.Literals(['close', 'forget'])),
  error: Schema.String,
  /** Bumped by Retry, so the live view starts again. */
  run: Schema.Int,
})
type Model = typeof Model.Type

const presets = [
  { value: 'desktop', label: 'Desktop', width: 1280, height: 800 },
  { value: 'tablet', label: 'Tablet', width: 820, height: 1180 },
  { value: 'large-phone', label: 'Large phone', width: 412, height: 915 },
  { value: 'phone', label: 'Phone', width: 390, height: 844 },
] as const

const zooms = [
  { value: 'fit', label: 'Fit' },
  { value: '100', label: '100 %' },
  { value: '75', label: '75 %' },
  { value: '50', label: '50 %' },
] as const

const unsized = { width: null, height: null }

const clamp = (value: number, limits: { readonly minimum: number; readonly maximum: number }) =>
  Math.min(Math.max(Math.round(value), limits.minimum), limits.maximum)

/** The page size that fills the panel. */
const fitting = (room: Size): Size => ({ width: clamp(room.width, viewportLimits.width), height: clamp(room.height, viewportLimits.height) })

/** The least the page and DevTools each keep of the panel's height. */
const leastHeight = 120

/** How tall DevTools may be: `room` is what it left to the page. */
const devToolsHeights = ({ room, devTools }: Pick<Model, 'room' | 'devTools'>) => {
  const whole = room.height + (devTools?.height ?? 0)
  return { half: Math.max(leastHeight, Math.round(whole / 2)), most: Math.max(leastHeight, whole - leastHeight) }
}

const isBlank = (url: string) => url === '' || url === 'about:blank'

const frontTab = (place: BrowserPlace | null) => place?.tabs.find(tab => tab.id === place.active)

/** An address as it is read: the host stands out, the rest follows, and `https://` goes without saying. */
const spoken = (url: string) => {
  if (!URL.canParse(url)) return { before: '', host: url, after: '' }
  const { protocol, host, pathname, search, hash } = new URL(url)
  const rest = `${pathname}${search}${hash}`
  return { before: protocol === 'http:' || protocol === 'https:' ? '' : `${protocol}//`, host, after: rest === '/' ? '' : rest }
}

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url)

const tabName = (tab: { readonly url: string; readonly title: string }) => {
  if (tab.title !== '') return tab.title
  return isBlank(tab.url) ? 'New tab' : hostOf(tab.url)
}

/** What the panel's tab is called: its page, or `''` for the panel's own name. */
const titleOf = (place: BrowserPlace | null) => {
  const front = frontTab(place)
  return front === undefined || isBlank(front.url) ? '' : tabName(front)
}

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0, minWidth: 0, color: 'fg' }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg',
    // Two rows where one has no room for an address: the browser's own controls, then what the panel adds.
    paneNarrow: { flexWrap: 'wrap' },
    phone: { flexWrap: 'wrap' },
  }),
  address: css.class({ position: 'relative', flex: '1 1 0', minWidth: '96px' }),
  field: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: 'control-sm',
    paddingInline: 1,
    fontSize: 'sm',
    color: 'fg',
    backgroundColor: 'transparent',
    border: 0,
    borderRadius: 'sm',
    textOverflow: 'ellipsis',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: 'tap', fontSize: 'base' },
  }),
  // Lies over the field until it is used, and lets every press through to it.
  spoken: css.class({
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    minWidth: 0,
    paddingInline: 1,
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    backgroundColor: 'bg',
    pointerEvents: 'none',
    'input:focus + &': { display: 'none' },
    phone: { fontSize: 'base' },
  }),
  host: css.class({ flex: '0 0 auto', maxWidth: '100%', color: 'fg' }),
  path: css.class({ flex: '0 1 auto', minWidth: 0 }),
  divider: css.class({ flex: 'none', width: '1px', height: '16px', marginInline: 0.5, backgroundColor: 'border' }),
  size: css.class({
    boxSizing: 'border-box',
    width: '52px',
    height: 'control-sm',
    paddingInline: 0.5,
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'center',
    color: 'fg',
    backgroundColor: 'bg-muted',
    border: 0,
    borderRadius: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: 'tap', fontSize: 'base' },
  }),
  times: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'sm' }),
  last: css.class({ marginInlineStart: 'auto' }),
  devTools: css.class({
    position: 'relative',
    flex: 'none',
    boxSizing: 'border-box',
    minHeight: 0,
    // A panel that got shorter keeps a part of the page in view.
    maxHeight: '75%',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg',
  }),
  devToolsFrame: css.class({ display: 'block', width: '100%', height: '100%', border: 0 }),
  devToolsHandle: css.class({ position: 'absolute', insetInline: 0, top: '-4px', height: '8px', zIndex: 2, phone: { top: '-12px', height: '24px' } }),
  tools: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    minWidth: 0,
    paneNarrow: { flex: '1 1 100%' },
    phone: { flex: '1 1 100%' },
  }),
  tabs: css.class({
    display: 'flex',
    alignItems: 'stretch',
    flex: 'none',
    minWidth: 0,
    overflowX: 'auto',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg',
  }),
  tab: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '0 1 200px',
    minWidth: '96px',
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: 'border',
    color: 'fg-muted',
    '&[data-front="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  }),
  tabName: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    height: 'control-sm',
    paddingInline: 1,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  strip: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    paddingBlock: 1,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  message: css.class({ flex: '1 1 200px', minWidth: 0, margin: 0, overflowWrap: 'anywhere' }),
  stage: css.class({ position: 'relative', flex: '1 1 0px', minHeight: 0, minWidth: 0, backgroundColor: 'bg-muted' }),
  // Centred across, at the top: a short page starts under the bar, as in a browser.
  page: css.class({
    position: 'absolute',
    inset: 0,
    textAlign: 'center',
    overflow: 'hidden',
    '&[data-browser-zoom]': { overflow: 'auto', textAlign: 'start' },
    '&:has(textarea:focus-visible)': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  loading: css.class({ position: 'absolute', insetInline: 0, top: 0, zIndex: 1, height: '2px', backgroundColor: 'accent' }),
  cover: css.class({
    position: 'absolute',
    inset: 0,
    zIndex: 1,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1.5,
    padding: 3,
    overflowY: 'auto',
    backgroundColor: 'bg',
  }),
  choices: css.class({ display: 'flex', flexDirection: 'column', gap: 1, width: '100%', maxWidth: '420px' }),
  servers: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  server: css.class({ justifyContent: 'flex-start', gap: 1, width: '100%' }),
  port: css.class({ flex: 'none', fontFamily: 'mono', fontSize: 'sm' }),
  owner: css.class({ minWidth: 0, color: 'fg-muted', fontSize: 'sm' }),
  engine: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
}

const Def = Html.component({ name: 'BrowserPanel', model: Model, message: BrowserPanelMessage, events: IslandEvents })
type Step = Component.Step<Model, BrowserPanelMessage, typeof IslandEvents.Type, any, any>

const drive = ($: Step, act: Act): Step => {
  const { threadId } = $.model
  return threadId === null || threadId === '' ? $ : $.run(Drive.make({ threadId, act }))
}

const resize = ($: Step, size: Size): Step => {
  const { threadId, place } = $.model
  if (threadId === null || (place?.width === size.width && place.height === size.height)) return $
  return $.run(Resize.make({ threadId, size }))
}

/** Gives the page a size of its own, which the device bar keeps. */
const sizeTo = ($: Step, size: Size): Step => {
  const device = { width: clamp(size.width, viewportLimits.width), height: clamp(size.height, viewportLimits.height) }
  return resize($.evolve({ fits: false, device, typedSize: unsized }), device)
}

const reopening = (engine: string, url: string): Act => ({ _tag: 'Reopen', url, ...(engine === '' ? {} : { engine }) })

/** Opens an address: in the browser the thread has, or in a new one of the picked engine. */
const open = ($: Step, url: string): Step => {
  const { engine, seen, fits } = $.model
  const isOpen = seen?.open === true
  const act: Act = isOpen && seen.problem !== '' ? reopening(seen.engine, url) : { _tag: 'Go', url, ...(isOpen || engine === '' ? {} : { engine }) }

  // A browser this person opens is theirs to look at: it takes the panel's size. One an agent opened keeps its own.
  return drive($.evolve({ going: url, draft: null, suggesting: false, error: '', asking: null, fits: fits || !isOpen }), act)
}

/** A panel that knows nothing yet of the thread it shows. */
const blank: Model = {
  threadId: null,
  follows: false,
  seen: null,
  place: null,
  drawn: false,
  room: { width: 0, height: 0 },
  fits: false,
  draft: null,
  suggesting: false,
  searchEngine: null,
  pages: [],
  forgetting: false,
  engine: '',
  engines: [],
  servers: null,
  going: '',
  off: false,
  lost: '',
  typedSize: unsized,
  device: { width: 390, height: 844 },
  zoom: 'fit',
  devTools: null,
  menuOpen: false,
  asking: null,
  error: '',
  run: 0,
}

export const BrowserPanelNoDeps = Def.make({
  init: $ => $.set(blank).run(ReadThread.make()),
  update: {
    Attached: ($, { threadId, follows }) => {
      const attached = $.evolve({ threadId, follows }).run(LoadSuggestions.make())
      return threadId === '' ? attached : attached.run(LoadChoices.make({ threadId }))
    },
    // Nothing of one thread's browser is kept for the next: an address half typed or a Close half confirmed was about that one.
    FollowedThread: ($, { threadId }) => {
      const before = $.model
      if (!before.follows || threadId === before.threadId) return $
      const moved = $.set({
        ...blank,
        threadId,
        follows: true,
        searchEngine: before.searchEngine,
        pages: before.pages,
        forgetting: before.forgetting,
        run: before.run + 1,
      })
      const titled = titleOf(before.place) === '' ? moved : moved.emit(IslandEvents.TitleChanged({ title: '' }))
      return threadId === '' ? titled : titled.run(LoadChoices.make({ threadId }))
    },
    Seen: ($, { open: isOpen, held, engine = '', place, problem = '' }) => {
      const before = $.model
      // "Not open" can come after the answer that the page opened: only a browser that was open has closed.
      const closed = before.seen?.open === true && !isOpen
      const now = $.evolve({
        seen: { open: isOpen, held, engine, problem },
        place: place ?? null,
        off: false,
        lost: '',
        ...(isOpen ? {} : { drawn: false, asking: null, fits: before.fits && (before.going !== '' || !closed) }),
      })
      const title = titleOf(place ?? null)
      const titled = title === titleOf(before.place) ? now : now.emit(IslandEvents.TitleChanged({ title }))
      // The servers that ran when the panel opened may be gone by the time its browser closes.
      return closed && before.threadId !== null ? titled.run(LoadChoices.make({ threadId: before.threadId })) : titled
    },
    Drawn: $ => $.evolve({ drawn: true }),
    Measured: ($, room) => {
      const measured = $.evolve({ room })
      return $.model.fits && $.model.seen?.open === true && room.width > 0 ? resize(measured, fitting(room)) : measured
    },
    Lost: ($, { message, off }) => $.evolve({ off, lost: off ? '' : message, drawn: false }),
    Watched: $ => {
      const again = $.evolve({ lost: '', off: false, error: '', seen: null, run: $.model.run + 1 })
      return $.model.threadId === null ? again : again.run(LoadChoices.make({ threadId: $.model.threadId }))
    },
    ChoicesLoaded: ($, { defaultEngine, engines, servers }) =>
      $.evolve({ engines, servers, engine: engines.some(each => each.engine === $.model.engine) ? $.model.engine : defaultEngine }),
    Typed: ($, { value }) => $.evolve({ draft: value, error: '' }),
    SuggestionsLoaded: ($, { search, pages }) => $.evolve({ searchEngine: search ?? $.model.searchEngine, pages: $.model.forgetting ? [] : pages }),
    // Leaving the field without Enter gives the page's address back, as a browser's does on Escape.
    LeftAddress: $ => ($.model.seen?.open === true ? $.evolve({ draft: null }) : $),
    ResetAddress: $ => $.evolve({ draft: null, error: '' }),
    Submitted: $ => {
      const typed = $.model.draft ?? frontTab($.model.place)?.url ?? ''
      const url = typedAddress(typed)
      if (url !== undefined) return open($, url)
      const { searchEngine } = $.model
      const refused = $.evolve({ suggesting: false })
      if (searchEngine === null && typed.trim() !== '')
        return refused
          .evolve({ error: 'The search is not ready yet. Press Enter again, or type an address such as localhost:5173.' })
          .run(LoadSuggestions.make())
      const found = searchEngine === null ? undefined : WordSearch.addressOf(typed, searchEngine.url)
      if (found !== undefined) return open($, found)
      return refused.evolve({
        error: `${typed.trim() === '' ? 'An empty address' : typed.trim()} is not an address this browser opens. Type one such as localhost:5173, or words to search for.`,
      })
    },
    // Each time the list opens: the pages seen since the last time, in this panel or another.
    ToggledSuggestions: ($, { open: suggesting }) => {
      const toggled = $.evolve({ suggesting })
      return suggesting && !$.model.suggesting ? toggled.run(LoadSuggestions.make()) : toggled
    },
    PickedSuggestion: ($, { url }) => open($, url),
    PickedServer: ($, { port }) => open($, `http://localhost:${port}/`),
    PickedEngine: ($, { engine }) => $.evolve({ engine }),
    ToggledDevice: $ => ($.model.fits ? sizeTo($, $.model.device) : resize($.evolve({ fits: true, zoom: 'fit', typedSize: unsized }), fitting($.model.room))),
    PickedDevice: ($, { value }) => {
      const preset = presets.find(each => each.value === value)
      return preset === undefined ? $ : sizeTo($, preset)
    },
    TypedSize: ($, { side, value }) => $.evolve({ typedSize: { ...$.model.typedSize, [side]: value } }),
    SetSize: $ => {
      const { place, typedSize } = $.model
      if (place === null || (typedSize.width === null && typedSize.height === null)) return $
      const read = (typed: string | null, now: number) => (typed !== null && /^\d+$/u.test(typed.trim()) ? Number(typed) : now)
      return sizeTo($, { width: read(typedSize.width, place.width), height: read(typedSize.height, place.height) })
    },
    Turned: $ => {
      const { place } = $.model
      return place === null ? $ : sizeTo($, { width: place.height, height: place.width })
    },
    PickedZoom: ($, { value }) => (Schema.is(Zoom)(value) ? $.evolve({ zoom: value }) : $),
    ToggledDevTools: $ => $.evolve({ devTools: $.model.devTools === null ? { height: devToolsHeights($.model).half, shown: false, lost: '', run: 0 } : null }),
    DevToolsShown: $ => ($.model.devTools === null ? $ : $.evolve({ devTools: { ...$.model.devTools, shown: true, lost: '' } })),
    DevToolsLost: ($, { message }) => ($.model.devTools === null ? $ : $.evolve({ devTools: { ...$.model.devTools, lost: message } })),
    RetriedDevTools: $ => {
      const { devTools } = $.model
      return devTools === null ? $ : $.evolve({ devTools: { ...devTools, shown: false, lost: '', run: devTools.run + 1 } })
    },
    SizedDevTools: ($, { height }) => {
      const { devTools } = $.model
      if (devTools === null) return $
      const { half, most } = devToolsHeights($.model)
      return $.evolve({ devTools: { ...devTools, height: height === null ? half : clamp(height, { minimum: leastHeight, maximum: most }) } })
    },
    ToggledMenu: ($, { open: menuOpen }) => $.evolve({ menuOpen }),
    PickedMore: ($, { value }) => {
      const picked = $.evolve({ menuOpen: false, error: '' })
      if (value === 'new-tab') return drive(picked, { _tag: 'Tab', action: 'new' })
      return value === 'close' || value === 'forget' ? picked.evolve({ asking: value }) : picked
    },
    Pressed: ($, { act }) => drive($.evolve({ error: '', asking: null, ...(act._tag === 'Reopen' ? { going: act.url } : {}) }), act),
    Did: ($, { act }) => {
      if (act._tag !== 'Go' && act._tag !== 'Reopen') return $
      const arrived = $.evolve({ going: $.model.going === act.url ? '' : $.model.going })
      return $.model.fits && $.model.room.width > 0 ? resize(arrived, fitting($.model.room)) : arrived
    },
    Refused: ($, { threadId, act, message, off }) => {
      if (threadId !== $.model.threadId) return $
      const refused = $.evolve({ off: off || $.model.off, error: off ? '' : message })
      if (act?._tag !== 'Go' && act?._tag !== 'Reopen') return refused
      return refused.evolve({ going: '', fits: $.model.fits && $.model.seen?.open === true })
    },
    Resized: $ => $,
    Kept: $ => $.evolve({ asking: null }),
    // Gone from the list at once: the person may type before the server has deleted them.
    ConfirmedForget: $ => $.evolve({ asking: null, error: '', pages: [], forgetting: true }).run(ForgetPages.make()),
    // Read again, which also drops an answer from before that is still on its way.
    Forgot: ($, { problem }) => $.evolve({ forgetting: false, error: problem === '' ? $.model.error : problem }).run(LoadSuggestions.make()),
    DismissedError: $ => $.evolve({ error: '' }),
  },
  view: (h, model) => {
    const { seen, place } = model
    const isOpen = seen?.open === true
    const ended = isOpen && seen.problem !== ''
    const live = isOpen && !ended
    const front = frontTab(place)
    const here = front === undefined || isBlank(front.url) ? '' : front.url
    const state = stateOf(model)

    const iconButton = (options: {
      readonly label: string
      readonly icon: string
      readonly action: string
      readonly disabled?: boolean
      readonly press: BrowserPanelMessage
      readonly pressed?: boolean
      readonly look?: string
    }) =>
      Button(h, { props: { type: 'button', disabled: options.disabled ?? false }, onPress: options.press })
        .attr('aria-label', options.label)
        .attr('data-tip', options.label)
        .attr('data-browser-action', options.action)
        .attr('aria-pressed', options.pressed === undefined ? undefined : String(options.pressed))
        .class(buttonClasses.iconSm, options.look ?? '')
        .children(h.span.class(options.icon).attr('aria-hidden', 'true'))
    const step = (to: typeof BrowserStep.Type, label: string, icon: string) =>
      iconButton({ label, icon, action: to, disabled: !live, press: BrowserPanelMessage.Pressed({ act: { _tag: 'Step', step: to } }) })

    const shownAddress = model.draft ?? (model.going === '' ? here : model.going)
    const { before, host, after } = spoken(shownAddress)
    const typed = model.draft ?? ''
    const found = model.searchEngine === null ? undefined : WordSearch.addressOf(typed, model.searchEngine.url)
    const pages = Suggestions.fitting(model.pages, typed, [here, found])
    const rows = [
      ...pages.map(page => ({ url: page.url, kind: 'page', children: AddressList.page(h, page, typed) })),
      ...(model.searchEngine === null || found === undefined
        ? []
        : [{ url: found, kind: 'search', children: AddressList.search(h, model.searchEngine.name, typed) }]),
    ]
    const items = rows.map(({ url }) => ({ value: url, label: url }))
    const address = Autocomplete(h, {
      key: 'browser-address',
      props: {
        open: model.suggesting && rows.length > 0,
        value: shownAddress,
        items,
        filteredItems: items,
        // On a page, a press selects its address: a list over the page would only be in the way.
        openOnInputClick: shownAddress === '',
        id: 'browser-address',
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
      },
      onEmit: {
        Updated: ({ value, reason }) => {
          if (reason === 'item-press') return BrowserPanelMessage.PickedSuggestion({ url: value })
          return reason === 'escape-key' ? BrowserPanelMessage.ResetAddress() : BrowserPanelMessage.Typed({ value })
        },
        RequestedOpen: () => BrowserPanelMessage.ToggledSuggestions({ open: true }),
        RequestedClose: () => BrowserPanelMessage.ToggledSuggestions({ open: false }),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: list =>
        h.div.class(styles.address).children(
          list
            .input(h.input)
            .attr('id', 'browser-address')
            .attr('type', 'text')
            .attr('inputmode', 'url')
            .attr('enterkeyhint', 'go')
            .attr('aria-label', 'Address')
            .attr('placeholder', 'Search or type an address')
            .attr('data-browser-url', here)
            .class(styles.field)
            .on('blur', () => BrowserPanelMessage.LeftAddress())
            .onMount(SelectAddress({})),
          shownAddress === ''
            ? []
            : h.div
                .attr('aria-hidden', 'true')
                .class(styles.spoken)
                .children(h.span.children(before), h.span.class(styles.host, truncate).children(host), h.span.class(styles.path, truncate).children(after)),
          list.positioner(h.div.class(AddressList.classes.positioner)).children(
            list.popup(h.div.class(AddressList.classes.popup)).children(
              list
                .list(h.div)
                .attr('aria-label', 'Suggestions')
                .children(
                  ...rows.map(({ url, kind, children }) =>
                    list
                      .item({ element: h.div, value: url })
                      .attr('data-browser-suggestion', kind)
                      .class(AddressList.classes.row)
                      .children(...children),
                  ),
                ),
            ),
          ),
        ),
    })

    const more = () => {
      const items = [
        { value: 'new-tab', label: 'New tab' },
        { value: 'forget', label: 'Forget visited pages…' },
        { value: 'close', label: 'Close the browser…' },
      ]
      return Menu(h, {
        key: 'browser-more',
        props: { open: model.menuOpen, id: 'browser-more', items, side: 'bottom', align: 'end' },
        onEmit: {
          Picked: ({ value }) => BrowserPanelMessage.PickedMore({ value }),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => BrowserPanelMessage.ToggledMenu({ open: true }),
          RequestedClose: () => BrowserPanelMessage.ToggledMenu({ open: false }),
        },
        view: menu =>
          h.span.children(
            menu
              .trigger({ element: h.button })
              .attr('type', 'button')
              .attr('aria-label', 'More')
              .attr('data-tip', 'More')
              .attr('data-browser-action', 'more')
              .class(buttonClasses.iconSm)
              .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
            menu.positioner(h.div.class(headerChip.positioner)).children(
              menu
                .popup(h.div.class(headerChip.popup))
                .attr('aria-label', 'More')
                .children(
                  ...items.map(item =>
                    menu
                      .item({ element: h.div.key(item.value), value: item.value })
                      .attr('data-browser-action', item.value)
                      .class(headerChip.entry)
                      .children(item.label),
                  ),
                ),
            ),
          ),
      })
    }

    const sizeInput = (side: 'width' | 'height', now: number) =>
      h.input
        .attr('id', `browser-${side}`)
        .attr('type', 'text')
        .attr('inputmode', 'numeric')
        .attr('autocomplete', 'off')
        .attr('aria-label', side === 'width' ? 'Page width' : 'Page height')
        .class(styles.size)
        .value(model.typedSize[side] ?? String(now))
        .on('input', ({ value }) => BrowserPanelMessage.TypedSize({ side, value }))
        .on('blur', () => BrowserPanelMessage.SetSize())

    /** Apart from the address's form: Enter in a size sets the size. */
    const deviceBar = ({ width, height }: Size) => {
      const preset = presets.find(each => each.width === width && each.height === height)
      return h.form
        .key('device')
        .attr('role', 'toolbar')
        .attr('aria-label', 'Device')
        .class(styles.bar)
        .on('submit', () => BrowserPanelMessage.SetSize(), { preventDefault: true })
        .children(
          SelectField(h, {
            key: 'browser-device',
            props: {
              id: 'browser-device',
              label: 'Device',
              value: preset?.value ?? 'responsive',
              options: [
                ...(preset === undefined ? [{ value: 'responsive', label: 'Responsive' }] : []),
                ...presets.map(each => ({ value: each.value, label: each.label, title: `${each.width} × ${each.height}` })),
              ],
            },
            onEmit: ({ value }) => BrowserPanelMessage.PickedDevice({ value }),
          }),
          sizeInput('width', width),
          h.span.attr('aria-hidden', 'true').class(styles.times).children('×'),
          sizeInput('height', height),
          iconButton({ label: 'Turn the page', icon: iconMasks.turn, action: 'turn', press: BrowserPanelMessage.Turned() }),
          // Without a button that submits, a form of two fields does nothing on Enter.
          h.button.attr('type', 'submit').attr('hidden', ''),
          h.div.class(styles.last).children(
            SelectField(h, {
              key: 'browser-zoom',
              props: { id: 'browser-zoom', label: 'Zoom', value: model.zoom, options: [...zooms] },
              onEmit: ({ value }) => BrowserPanelMessage.PickedZoom({ value }),
            }),
          ),
        )
    }

    const devToolsDock = (threadId: string, tab: string, devTools: NonNullable<Model['devTools']>) =>
      h.div
        .key('devtools')
        .attr('id', 'browser-devtools')
        .attr('data-browser-devtools', devTools.lost === '' ? (devTools.shown ? 'open' : 'opening') : 'lost')
        .class(styles.devTools)
        .style({ height: `${devTools.height}px` })
        .children(
          h.iframe
            .key(`${threadId}:${tab}#${devTools.run}`)
            .attr('aria-label', 'DevTools')
            .attr('sandbox', 'allow-scripts')
            .attr('allow', 'clipboard-write')
            .class(styles.devToolsFrame)
            .onMount(RunDevTools({ threadId, tab, run: devTools.run })),
          devTools.shown && devTools.lost === ''
            ? []
            : h.div
                .key('cover')
                .class(styles.cover)
                .children(
                  ...(devTools.lost === ''
                    ? [PanelParts.loading(h, { label: 'Opening DevTools' })]
                    : [
                        PanelParts.error(h, {
                          message: devTools.lost,
                          id: 'browser-devtools-lost',
                          action: { label: 'Retry', onPress: BrowserPanelMessage.RetriedDevTools() },
                        }),
                        HintActions.buttons(h, devTools.lost),
                      ]),
                ),
          h.div.class(styles.devToolsHandle).children(
            ColumnHandle(h, {
              key: 'browser-devtools-handle',
              props: {
                id: 'browser-devtools-handle',
                width: devTools.height,
                min: leastHeight,
                max: devToolsHeights(model).most,
                scope: '#browser-panel',
                track: null,
                anchor: 'bottom',
                label: 'DevTools height',
                tip: 'Drag to make DevTools taller or shorter; double-click to reset',
              },
              onEmit: ({ width }) => BrowserPanelMessage.SizedDevTools({ height: width }),
            }),
          ),
        )

    const bar = h.form
      .attr('role', 'toolbar')
      .attr('aria-label', 'Browser')
      .class(styles.bar)
      .on('submit', () => BrowserPanelMessage.Submitted(), { preventDefault: true })
      .children(
        step('back', 'Back', iconMasks.arrowLeft),
        step('forward', 'Forward', iconMasks.arrowRight),
        step('reload', 'Reload', iconMasks.refresh),
        address,
        live
          ? h.div
              .key('tools')
              .class(styles.tools)
              .children(
                Button(h, { props: { type: 'button' }, onPress: BrowserPanelMessage.Pressed({ act: { _tag: 'Hold', held: !seen.held } }) })
                  .attr('data-browser-action', seen.held ? 'give-back' : 'take-over')
                  .attr('data-tip', seen.held ? 'Let the agent use this browser again' : 'Keep the agent out of this browser while you use it')
                  .class(seen.held ? buttonClasses.primarySm : buttonClasses.ghostSm)
                  .children(seen.held ? 'Give back' : 'Take over'),
                h.span.attr('aria-hidden', 'true').class(styles.divider),
                iconButton({
                  label: 'Device size',
                  icon: iconMasks.phone,
                  action: 'device',
                  pressed: !model.fits,
                  press: BrowserPanelMessage.ToggledDevice(),
                }),
                iconButton({
                  label: 'DevTools',
                  icon: iconMasks.terminal,
                  action: 'devtools',
                  pressed: model.devTools !== null,
                  press: BrowserPanelMessage.ToggledDevTools(),
                }),
                more(),
              )
          : [],
      )

    const tabs = () =>
      place === null || place.tabs.length < 2
        ? []
        : h.div
            .attr('role', 'group')
            .attr('aria-label', 'Tabs')
            .class(styles.tabs)
            .children(
              ...place.tabs.map(tab =>
                h.div
                  .key(tab.id)
                  .attr('data-browser-tab', tab.id)
                  .attr('data-front', String(tab.id === place.active))
                  .class(styles.tab)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('aria-pressed', String(tab.id === place.active))
                      .attr('data-tip', tab.url)
                      .class(styles.tabName, truncate)
                      .on('click', () => BrowserPanelMessage.Pressed({ act: { _tag: 'Tab', action: 'select', tab: tab.id } }))
                      .children(tabName(tab)),
                    iconButton({
                      label: `Close ${tabName(tab)}`,
                      icon: iconMasks.close,
                      action: 'close-tab',
                      press: BrowserPanelMessage.Pressed({ act: { _tag: 'Tab', action: 'close', tab: tab.id } }),
                    }),
                  ),
              ),
            )

    /** What goes for good is asked about in place, over the page it is about. */
    const questions = {
      close: {
        label: 'Close the browser',
        text: 'Close the browser? Its tabs and logins are removed, for the agent too.',
        yes: BrowserPanelMessage.Pressed({ act: { _tag: 'Close' } }),
        no: 'Keep it open',
      },
      forget: {
        label: 'Forget visited pages',
        text: 'Forget the pages you saw in this panel, in every thread? The address bar no longer offers them.',
        yes: BrowserPanelMessage.ConfirmedForget(),
        no: 'Keep them',
      },
    }
    const confirm = (asked: keyof typeof questions) => {
      const { label, text, yes, no } = questions[asked]
      return h.div
        .key(`confirm-${asked}`)
        .attr('data-browser-confirm', asked)
        .attr('role', 'group')
        .attr('aria-label', label)
        .class(styles.strip)
        .children(
          h.p.class(panelClasses.note, styles.message).children(text),
          Button(h, { props: { type: 'button' }, onPress: yes })
            .attr('data-browser-action', `confirm-${asked}`)
            .class(buttonClasses.danger)
            .children(label),
          Button(h, { props: { type: 'button' }, onPress: BrowserPanelMessage.Kept() })
            .attr('data-browser-action', 'keep')
            .class(buttonClasses.ghostSm)
            .children(no),
        )
    }

    const refusal = () =>
      h.div
        .attr('id', 'browser-panel-error')
        .attr('role', 'alert')
        .class(styles.strip)
        .children(
          h.p.class(inlineError, styles.message).children(model.error),
          iconButton({ label: 'Dismiss', icon: iconMasks.close, action: 'dismiss', press: BrowserPanelMessage.DismissedError() }),
        )

    const empty = (kind: string, title: string, text: string) =>
      h.div.attr('data-browser-empty', kind).children(PanelParts.empty(h, { icon: panelIcons.box, title, text }), HintActions.buttons(h, text))

    /** The dev servers that run, one press each, and the browser they open in when there is a choice. */
    const choices = () => {
      const servers = model.servers ?? []
      const picked = model.engines.find(each => each.engine === model.engine)
      return h.div.class(styles.choices).children(
        servers.length === 0
          ? []
          : h.ul
              .attr('aria-label', 'Dev servers')
              .class(styles.servers)
              .children(
                ...servers.map(server =>
                  h.li.key(`${server.process}:${server.name}`).children(
                    Button(h, { props: { type: 'button' }, onPress: BrowserPanelMessage.PickedServer({ port: server.port }) })
                      .attr('data-browser-server', String(server.port))
                      .class(buttonClasses.ghostSm, styles.server)
                      .children(
                        h.span.class(styles.port).children(`localhost:${server.port}`),
                        h.span.class(styles.owner, truncate).children(`${server.name} · ${server.process}`),
                      ),
                  ),
                ),
              ),
        model.engines.length < 2
          ? []
          : h.div.class(styles.engine).children(
              h.span.class(panelClasses.note).children('Open in'),
              SelectField(h, {
                key: 'browser-engine',
                props: {
                  id: 'browser-engine',
                  label: 'Open in',
                  value: model.engine,
                  options: model.engines.map(each => ({ value: each.engine, label: each.ready ? each.label : `${each.label} (not ready)` })),
                },
                onEmit: ({ value }) => BrowserPanelMessage.PickedEngine({ engine: value }),
              }),
              h.p
                .attr('data-browser-engine-note', '')
                .class(panelClasses.note)
                .children(picked === undefined ? '' : picked.ready ? picked.description : (picked.hint ?? picked.description)),
            ),
      )
    }

    const cover = () => {
      switch (state) {
        case 'unattached':
          return empty('unattached', 'No thread is open', 'Each thread has its own browser: open a thread, and its browser shows here.')
        case 'off':
          return empty(
            'off',
            'The browser is off',
            'Turn it on with `notre plugins enable agent-browser`: it runs a Chromium of its own on the server, without your logins.',
          )
        case 'lost':
          return PanelParts.error(h, {
            message: model.lost,
            id: 'browser-panel-lost',
            recovery: 'The browser itself may still run: Retry looks again.',
            action: { label: 'Retry', onPress: BrowserPanelMessage.Watched() },
          })
        case 'ended':
          return PanelParts.error(h, {
            message: seen?.problem ?? '',
            id: 'browser-panel-ended',
            recovery: 'Its tabs are gone. Open it again to go back to the page it showed.',
            action: {
              label: here === '' ? 'Close it' : 'Open it again',
              onPress: BrowserPanelMessage.Pressed({
                act: here === '' ? { _tag: 'Close' } : reopening(seen?.engine ?? '', here),
              }),
            },
          })
        case 'reading':
          return PanelParts.loading(h, { label: 'Looking for the thread’s browser' })
        case 'opening':
          return PanelParts.loading(h, { label: model.going === '' ? 'Opening the page' : `Opening ${hostOf(model.going)}` })
        case 'blank':
          return [
            empty(
              'blank',
              isOpen ? 'New tab' : 'Open a page of the server',
              (model.servers ?? []).length > 0
                ? 'Pick a dev server, or type an address above. localhost is the machine NOTREcode runs on.'
                : 'Type an address above, such as localhost:5173. localhost is the machine NOTREcode runs on.',
            ),
            choices(),
          ]
        default:
          return undefined
      }
    }
    const covered = cover()

    return h.section
      .attr('id', 'browser-panel')
      .attr('data-browser-state', state)
      .attr('data-browser-holder', live ? (seen.held ? 'person' : 'agent') : 'nobody')
      .class(styles.root, phoneTargets)
      .children(
        state === 'unattached' || state === 'off' ? [] : bar,
        live && !model.fits && place !== null ? deviceBar(place) : [],
        live ? tabs() : [],
        model.asking === null ? [] : confirm(model.asking),
        model.error === '' ? [] : refusal(),
        h.div
          .key('stage')
          .class(styles.stage)
          .children(
            place?.loading === true || model.going !== ''
              ? h.div.key('loading').attr('data-browser-loading', '').attr('aria-hidden', 'true').class(styles.loading)
              : [],
            model.threadId === null || model.threadId === ''
              ? []
              : h.div
                  .key(`page#${model.run}`)
                  .attr('data-browser-page', '')
                  .attr('data-browser-zoom', model.fits || model.zoom === 'fit' ? undefined : model.zoom)
                  .attr('role', 'group')
                  .attr('aria-label', here === '' ? 'Page' : `Page at ${here}`)
                  .class(styles.page)
                  .onMount(WatchPage({ threadId: model.threadId, run: model.run })),
            covered === undefined ? [] : h.div.key('cover').class(styles.cover).children(covered),
          ),
        live && model.devTools !== null && model.threadId !== null && front !== undefined ? devToolsDock(model.threadId, front.id, model.devTools) : [],
      )
  },
  subscriptions: () => [
    Subscription.make(
      'browserFocusedThread',
      Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.changes))).pipe(
        Stream.map(threadId => BrowserPanelMessage.FollowedThread({ threadId })),
      ),
    ),
  ],
})

/** The panel's state as one word, for the shell and the tests. */
const stateOf = (model: Model) => {
  if (model.threadId === '') return 'unattached'
  if (model.off) return 'off'
  if (model.lost !== '') return 'lost'
  if (model.seen === null) return 'reading'
  if (!model.seen.open) return model.going === '' ? 'blank' : 'opening'
  if (model.seen.problem !== '') return 'ended'
  if (isBlank(frontTab(model.place)?.url ?? '')) return model.going === '' ? 'blank' : 'opening'
  return model.drawn ? 'live' : 'opening'
}

/** The panel on Effect UI: its reads and writes take this instance's thread and the page's own connection. */
export const BrowserPanel = BrowserPanelNoDeps.pipe(
  Component.provide(
    [
      ReadThread.layer.pipe(Layer.provide(FocusedThread.layer)),
      LoadChoices.layer,
      LoadSuggestions.layer,
      ForgetPages.layer,
      Drive.layer,
      Resize.layer,
      FocusedThread.layer,
    ],
    {
      local: true,
    },
  ),
)

export default { component: BrowserPanel, events: IslandEvents } satisfies IslandModule
