import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema, Stream } from 'effect'
import { browserStatus } from '../src/contracts.ts'
import { browserPlugin } from '../src/plugin.ts'
import { BrowserPanelMessage, BrowserPanelNoDeps, CaptureScreen, CloseBrowser, LoadFrame, readFrame } from '../src/ui/browser-panel.ts'
import Island from '../src/ui/browser-panel.ts'
import scenes from '../ui/scenes.ts'

/**
 * The thread browser panel (work order Q33): the browser an agent drives for UI work, drawn beside the thread it belongs
 * to — the URL and title the page is on, the frame `browser.screenshot` captures, the hand-off that gives a person the
 * input and takes it back, and the close that leaves no Chromium behind. It reads through the page's connection, so
 * these scenes drive the component itself; `sidecar.system.test.ts` proves what the operations do behind it.
 *
 * What the panel must never get wrong, and what these tests pin: the plugin contributes the panel kind as an island (so
 * the page carries none of it until the panel draws), a frame is one capture per read and never a claim about a page it
 * has not seen, taking over stops the captures and names the person's own way in, giving it back captures the state the
 * agent inherits, closing asks first and calls `browser.close` once, a panel opened without a thread says how to open it
 * beside one, and two panels keep their own holder (writing plugins, rule 7).
 */

/** The moment the frame was captured, fixed: the caption prints a clock time, so the scenes read the same every run. */
const capturedAt = 1_767_225_600_000

/** A PNG the sidecar answered with, short on purpose: the panel draws what it was given, base64 and all. */
const shot = 'iVBORw0KGgoAAAANSUhEUg=='

const threadId = '6b1d0f2a-1c3e-4f5a-8b7c-9d0e1f2a3b4c'

/** The one message the panel's first read answers with, so a scene starts from the frame the sidecar captured. */
type LoadedMessage = Extract<typeof BrowserPanelMessage.Type, { _tag: 'Loaded' }>

const loaded = (over: Partial<Omit<LoadedMessage, '_tag'>> = {}): LoadedMessage =>
  BrowserPanelMessage.Loaded({
    threadId,
    threadTitle: 'Fix the settings form',
    url: 'http://127.0.0.1:5173/settings',
    title: 'Settings · notrecode',
    shot,
    capturedAt,
    ...over,
  })

const panel = Locator.attr('id', 'browser-panel')
const frame = Locator.attr('data-browser-frame')
const takeOver = Locator.attr('data-browser-action', 'take-over')
const giveBack = Locator.attr('data-browser-action', 'give-back')
const openInTab = Locator.attr('data-browser-open')

/** `ui.contributions` with no entries: the base the layout plugin answers, which the panel's declaration adds to. */
const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** The panel as it opens, with the frame its `init` read gets: one capture, settled before a scene drives. */
const opened = (answered: typeof BrowserPanelMessage.Type = loaded()) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(BrowserPanelNoDeps, {})

    return s.resolve(LoadFrame, answered)
  })

describe('the thread browser panel kind', () => {
  it.effect('is contributed by the browser plugin as an island, one panel per thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, browserPlugin()], {})
      const entries = yield* kernel.invoke(uiContributions, {})
      const panels = entries.flatMap(entry =>
        entry.plugin === 'agent-browser' && (entry._tag === 'PanelKind' || entry._tag === 'SlotItem')
          ? [
              [
                entry.id,
                entry._tag === 'PanelKind' ? entry.title : '',
                entry._tag === 'PanelKind' && (entry.multiple ?? false),
                entry.source._tag,
                entry.source._tag === 'Island' ? entry.source.module : '',
              ],
            ]
          : [],
      )
      assert.deepStrictEqual(panels, [['agent-browser', 'Thread browser', true, 'Island', '@notrecode/agent-browser/ui/browser-panel']])
      // The contributed module is this package's own `./ui/browser-panel` export: a mountable component and its events.
      assert.isDefined(Island.component)
      assert.isDefined(Island.events)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('opening the thread browser panel', () => {
  // The profile root is a signed-in browser's, so any launch is refused before a process starts: the panel's read
  // answering an empty page proves it asked `browser.status` and never had the supervisor open a Chromium.
  it.effect('reads whether a browser is open and never starts one: a thread with none shows the no-page state', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([browserPlugin({ enabled: true, profileRoot: '/Users/someone/Library/Application Support/Google/Chrome' })])
      // The page's connection, answered in process by the real plugin: every read the panel makes reaches its operations.
      const client: KernelClient['Service'] = {
        participant: { id: 'alice', kind: 'human' },
        invoke: (operation, input) => kernel.invoke(operation, input),
        invokeById: operation => Effect.die(new Error(`${operation} is not a read the frame makes`)),
        stream: () => Stream.empty,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      }
      const read = yield* readFrame(client)(threadId)
      assert.deepStrictEqual([read.url, read.title, read.shot], ['', '', ''])
      assert.deepStrictEqual(yield* kernel.invoke(browserStatus, { threadId }), { open: false })
      // Drawn, that read is the no-page state, never a frame.
      const s = yield* opened(loaded({ url: read.url, title: read.title, shot: read.shot }))
      s.expect(Locator.attr('data-browser-empty', 'blank')).toExist()
      s.expect(frame).toBeAbsent()
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('the thread browser panel on Effect UI', () => {
  it.effect('scene: the thread by its title, the page as a tab and an address bar, and the frame it captured', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(panel).toExist()
      // The thread is named the way the rail names it, never by its id.
      s.expect(Locator.attr('data-panel-title', '')).toHaveText('Fix the settings form')
      s.expect(Locator.text(threadId.slice(0, 8))).toBeAbsent()
      s.expect(Locator.attr('data-browser-title', '')).toHaveText('Settings · notrecode')
      s.expect(Locator.attr('data-browser-url', '')).toHaveText('http://127.0.0.1:5173/settings')
      // The frame is the PNG the sidecar answered, drawn from the panel's own state and never re-requested.
      s.expect(frame).toHaveAttribute('src', `data:image/png;base64,${shot}`)
      s.expect(Locator.attr('data-browser-captured', String(capturedAt))).toHaveText(/^Captured \d{2}:\d{2}:\d{2}$/)
      s.expect(Locator.attr('data-browser-holder', 'agent')).toExist()
      s.expect(takeOver).toExist()
      s.expect(giveBack).toBeAbsent()
    }),
  )

  it.effect('scene: taking over stops the captures and names the person their own way in, and giving it back captures once', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      // Taking over sends nothing: the agent's frames stop, and the person gets the URL as a link to press.
      s.click(takeOver)
        .expect(Locator.attr('data-browser-holder', 'person'))
        .toExist()
        .expect(openInTab)
        .toHaveAttribute('href', 'http://127.0.0.1:5173/settings')
        .expect(Locator.attr('data-browser-notice', ''))
        .toHaveText(/^The browser is yours: captures paused/)
        .expect(takeOver)
        .toBeAbsent()
        .expect(giveBack)
        .toExist()
      // Giving it back is one capture of the state the agent inherits, with the refs it can act on next.
      s.click(giveBack)
        .expectExact(CaptureScreen.make())
        .resolve(
          CaptureScreen,
          BrowserPanelMessage.Captured({
            url: 'http://127.0.0.1:5173/settings?tab=billing',
            title: 'Billing · notrecode',
            shot,
            capturedAt: capturedAt + 60_000,
          }),
        )
        .expect(Locator.attr('data-browser-holder', 'agent'))
        .toExist()
        .expect(Locator.attr('data-browser-url', ''))
        .toHaveText('http://127.0.0.1:5173/settings?tab=billing')
        .expect(openInTab)
        .toBeAbsent()
    }),
  )

  it.effect('scene: closing asks first, sends nothing until the second press, and then calls browser.close once', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-browser-confirm', 'close')).toBeAbsent().click(Locator.attr('data-browser-action', 'close'))
      // Asking: the confirmation is drawn, and nothing was sent — no `expectExact` step here is the point.
      s.expect(Locator.attr('data-browser-confirm', 'close'))
        .toExist()
        .expect(Locator.attr('data-browser-action', 'confirm-close'))
        .toHaveText('Close the browser')
      // Keeping it puts the panel back without a call: the page and its profile are untouched.
      s.click(Locator.attr('data-browser-action', 'keep-open'))
        .expect(Locator.attr('data-browser-confirm', 'close'))
        .toBeAbsent()
        .expect(Locator.attr('data-browser-notice', ''))
        .toHaveText('Kept open: the page and its profile are as they were.')
        .click(Locator.attr('data-browser-action', 'close'))
        .click(Locator.attr('data-browser-action', 'confirm-close'))
        .expectExact(CloseBrowser.make())
        .resolve(CloseBrowser, BrowserPanelMessage.Closed())
        // Closed is a record: no frame, no controls, and the line saying the thread takes it with it.
        .expect(Locator.attr('data-browser-state', 'closed'))
        .toExist()
        .expect(frame)
        .toBeAbsent()
        .expect(Locator.attr('data-browser-action', 'refresh'))
        .toBeAbsent()
        .expect(Locator.attr('data-browser-empty', 'closed'))
        .toExist()
    }),
  )

  it.effect('scene: a browser that never opened a page is an empty state naming the tool that opens one, not a blank frame', () =>
    Effect.gen(function* () {
      const s = yield* opened(loaded({ url: 'about:blank', title: '' }))
      s.expect(Locator.attr('data-browser-empty', 'blank')).toExist()
      s.expect(Locator.text('No page open yet')).toExist()
      s.expect(Locator.text('browser.navigate', { exact: false })).toExist()
      s.expect(frame).toBeAbsent()
      s.expect(Locator.text('about:blank')).toBeAbsent()
      s.expect(takeOver).toBeAbsent()
    }),
  )

  it.effect('scene: a browser that is off is an empty state with the command that turns it on, not a raw refusal', () =>
    Effect.gen(function* () {
      const s = yield* opened(BrowserPanelMessage.Failed({ message: 'BrowserRefused: the thread browser is off — Turn it on', off: true }))
      s.expect(Locator.attr('data-browser-empty', 'off')).toExist()
      s.expect(Locator.text('The thread browser is off')).toExist()
      s.expect(Locator.text('notre plugins enable agent-browser', { exact: false })).toExist()
      s.expect(Locator.attr('role', 'alert')).toBeAbsent()
      s.expect(Locator.text('BrowserRefused', { exact: false })).toBeAbsent()
    }),
  )

  it.effect('scene: another refused read says why with a Retry, and draws no frame that claims a page it never saw', () =>
    Effect.gen(function* () {
      const s = yield* opened(BrowserPanelMessage.Failed({ message: 'the browser for thread 6b1d did not answer within 30 seconds', off: false }))
      s.expect(Locator.attr('id', 'browser-panel-error')).toHaveAttribute('role', 'alert')
      s.expect(Locator.attr('id', 'browser-panel-error')).toHaveText(/did not answer within 30 seconds/)
      s.expect(frame).toBeAbsent()
      // The panel is still the way back in: Retry asks the same operation again.
      s.click(Locator.inside(Locator.attr('id', 'browser-panel-error'), HtmlLocator.role('button', { name: 'Retry' })))
        .expectExact(LoadFrame.make())
        .resolve(LoadFrame, loaded())
    }),
  )

  it.effect('scene: a panel opened without a thread says how to open it beside one, and offers no capture', () =>
    Effect.gen(function* () {
      const s = yield* opened(BrowserPanelMessage.Unattached())
      s.expect(Locator.attr('data-browser-state', 'unattached')).toExist()
      s.expect(Locator.attr('data-browser-empty', 'unattached')).toExist()
      s.expect(Locator.attr('data-browser-action', 'refresh')).toBeAbsent()
      s.expect(Locator.attr('data-browser-action', 'close')).toBeAbsent()
    }),
  )

  it.effect('scene: two panels keep their own holder, so one hands over without touching the other (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* opened()
      const two = yield* opened(loaded({ threadId: 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88', url: 'http://127.0.0.1:5174/', title: 'Preview' }))
      one.click(takeOver)
      one.expect(Locator.attr('data-browser-holder', 'person')).toExist()
      // The other thread's panel still shows its own page, held by the agent, with its own controls.
      two.expect(Locator.attr('data-browser-holder', 'agent')).toExist()
      two.expect(Locator.attr('data-browser-url', '')).toHaveText('http://127.0.0.1:5174/')
      two.expect(takeOver).toExist()
      two.expect(openInTab).toBeAbsent()
    }),
  )

  /** The scenes the viewer photographs answer through the same messages: a drifted fixture fails here, not in a picture. */
  it.effect('scene fixtures: the populated scene draws its frame, and the empty one draws the no-page state', () =>
    Effect.gen(function* () {
      const output = (scene: string, operation: string) => {
        const reply = scenes.scenes.find(each => each.id === scene)?.fixtures.find(each => each.operation === operation)?.reply
        assert.isTrue(reply?.ok === true, `${operation} answers in ${scene}`)
        return reply?.ok === true ? reply.output : undefined
      }
      const page = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String, title: Schema.String }))(output('agent-browser-populated', 'browser.snapshot'))
      const shotOf = Schema.decodeUnknownSync(Schema.Struct({ base64: Schema.String }))(output('agent-browser-populated', 'browser.screenshot'))
      const s = yield* opened(loaded({ url: page.url, title: page.title, shot: shotOf.base64 }))
      s.expect(frame).toHaveAttribute('src', `data:image/png;base64,${shotOf.base64}`)
      const status = Schema.decodeUnknownSync(Schema.Struct({ open: Schema.Boolean }))(output('agent-browser-empty', 'browser.status'))
      assert.isFalse(status.open, 'the empty scene is a thread with no browser running')
      const empty = yield* opened(loaded({ url: '', title: '', shot: '' }))
      empty.expect(Locator.attr('data-browser-empty', 'blank')).toExist()
    }),
  )
})
