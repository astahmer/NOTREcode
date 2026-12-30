import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Autocomplete, AutocompleteEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { BrowserView } from '../src/contracts.ts'
import { browserPlugin } from '../src/plugin.ts'
import {
  BrowserPanelMessage,
  BrowserPanelNoDeps,
  Drive,
  ForgetPages,
  LoadChoices,
  LoadSuggestions,
  RunDevTools,
  ReadThread,
  Resize,
  SelectAddress,
  WatchPage,
} from '../src/ui/browser-panel.ts'
import Island from '../src/ui/browser-panel.ts'
import scenes from '../ui/scenes.ts'

/**
 * The Browser panel's own decisions, on the component itself: what a press sends, what the bar shows of what the browser
 * says, and when a page takes the panel's size. `live-view.system.test.ts` proves the operations behind it on a real
 * Chromium, and `thread-browser-panel.system.test.ts` the picture, the pointer and the keys in the running app.
 */

const threadId = '6b1d0f2a-1c3e-4f5a-8b7c-9d0e1f2a3b4c'

type Message = typeof BrowserPanelMessage.Type
type Seen = Extract<Message, { readonly _tag: 'Seen' }>

const tab = (id: string, url: string, title: string) => ({ id, url, title })
const placeOf = (over: Partial<NonNullable<Seen['place']>> = {}): NonNullable<Seen['place']> => ({
  tabs: [tab('1', 'http://localhost:5173/settings', 'Settings')],
  active: '1',
  loading: false,
  width: 1280,
  height: 800,
  ...over,
})
const none = BrowserPanelMessage.Seen({ open: false, held: false })
const open = (over: Partial<Omit<Seen, '_tag'>> = {}) => BrowserPanelMessage.Seen({ open: true, held: false, engine: 'chromium', place: placeOf(), ...over })

const chromium = { engine: 'chromium', label: 'Chromium', description: 'A fresh Chromium on the server.', ready: true }
const cdp = { engine: 'cdp', label: 'Chrome over CDP', description: 'Your Chrome.', ready: false, hint: 'Start Chrome with its debug port.' }
const web = { process: 'web', name: 'app', port: 5173, own: true }
const choices = (engines = [chromium], servers = [web]) => BrowserPanelMessage.ChoicesLoaded({ defaultEngine: 'chromium', engines, servers })

const google = { name: 'Google', url: 'https://www.google.com/search?q=%s' }
const seenPages = [
  { url: 'http://localhost:5173/settings', title: 'Settings' },
  { url: 'https://docs.example.com/guide', title: 'The guide' },
  { url: 'http://localhost:4321/', title: '' },
]
const suggestions = BrowserPanelMessage.SuggestionsLoaded({ search: google, pages: seenPages })

const state = (word: string) => Locator.attr('data-browser-state', word)
const action = (name: string) => Locator.attr('data-browser-action', name)
const address = Locator.attr('id', 'browser-address')
const form = Locator.attr('aria-label', 'Browser')
const deviceBar = Locator.attr('aria-label', 'Device')
/** Close and New tab are in the More menu. */
const more = (value: string) => BrowserPanelMessage.PickedMore({ value })

/** The panel of one thread, its reads answered and its live view showing `first`. */
const opened = (
  first: Message,
  {
    answered = choices(),
    offered = suggestions,
    id = threadId,
    follows = false,
  }: { readonly answered?: Message; readonly offered?: Message; readonly id?: string; readonly follows?: boolean } = {},
) =>
  Effect.gen(function* () {
    const title = first._tag === 'Seen' ? first.place?.tabs[0]?.title : undefined
    const s = yield* HtmlScene.make(BrowserPanelNoDeps, {})

    s.resolve(ReadThread, BrowserPanelMessage.Attached({ threadId: id, follows }))
      .resolve(LoadSuggestions, offered)
      .resolve(LoadChoices, answered)
      .expectMount(SelectAddress({}))
      .expectMount(WatchPage({ threadId: id, run: 0 }))
      .mounted(WatchPage, first)
    // The panel's tab takes the name of the page a browser is on.
    return title === undefined ? s : s.emitted(IslandEvents.TitleChanged({ title }))
  })
type Panel = Effect.Success<ReturnType<typeof opened>>
const says = (s: Panel, message: Message, title?: string) => {
  s.mounted(WatchPage, message)
  return title === undefined ? s : s.emitted(IslandEvents.TitleChanged({ title }))
}
const drive = (act: Parameters<typeof Drive.make>[0]['act']) => Drive.make({ threadId, act })

const suggestion = (kind: 'page' | 'search') => Locator.attr('data-browser-suggestion', kind)
/** Types in the address and presses a row of the list under it: the kit's own events, for the field is its. */
const retypes = (s: Panel, value: string) => s.childEmit(Autocomplete, 'browser-address', AutocompleteEvents.Updated({ value, reason: 'input-change' }))
/** The first letters open the list, which asks for the pages seen since: `retypes` is for one that is open already. */
const types = (s: Panel, value: string, offered: Message = suggestions) =>
  retypes(s, value)
    .childEmit(Autocomplete, 'browser-address', AutocompleteEvents.RequestedOpen({ reason: 'input-change' }))
    .resolve(LoadSuggestions, offered)
const pick = (s: Panel, url: string) => s.childEmit(Autocomplete, 'browser-address', AutocompleteEvents.Updated({ value: url, reason: 'item-press' }))

/** `ui.contributions` with no entries: the base the layout plugin answers, which the panel's declaration adds to. */
const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('the Browser panel', () => {
  it.effect('is contributed by the browser plugin as an island, one panel per thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, browserPlugin()], {})
      const kinds = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry.plugin === 'agent-browser' && entry._tag === 'PanelKind')
      assert.deepStrictEqual(
        kinds.map(kind => (kind._tag === 'PanelKind' ? [kind.id, kind.title, kind.multiple, kind.source] : [])),
        [['agent-browser', 'Browser', true, { _tag: 'Island', module: '@notrecode/agent-browser/ui/browser-panel' }]],
      )
      // The button at the foot of the rail opens it on no thread of its own, so it follows the focused one.
      const button = (yield* kernel.invoke(uiContributions, {})).find(entry => entry._tag === 'SlotItem' && entry.id === 'open-browser')
      assert.deepStrictEqual(button?._tag === 'SlotItem' ? [button.slot, button.source] : [], [
        'shell.rail-foot',
        { _tag: 'Command', command: 'page.panel.open', input: { kind: 'agent-browser' } },
      ])
      assert.isDefined(Island.component)
      assert.isDefined(Island.events)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('starts no browser by being opened, and opens the dev server a person presses at the size of the panel', () =>
    Effect.gen(function* () {
      const s = yield* opened(none)
      // The scene fails on a command nobody expects: watching and listing is all that opening the panel does.
      s.expect(state('blank')).toExist()
      s.expect(action('more')).toBeAbsent()
      says(s, BrowserPanelMessage.Measured({ width: 700, height: 500 }))
      s.click(Locator.attr('data-browser-server', '5173'))
        .expectExact(drive({ _tag: 'Go', url: 'http://localhost:5173/', engine: 'chromium' }))
        .expect(state('opening'))
        .toExist()
      says(s, open(), 'Settings')
      s.resolve(Drive, BrowserPanelMessage.Did({ act: { _tag: 'Go', url: 'http://localhost:5173/', engine: 'chromium' } }))
        .expectExact(Resize.make({ threadId, size: { width: 700, height: 500 } }))
        .resolve(Resize, BrowserPanelMessage.Resized())
      says(s, open({ place: placeOf({ width: 700, height: 500 }) }))
      says(s, BrowserPanelMessage.Drawn())
      s.expect(state('live')).toExist()
      // It follows the panel from then on.
      says(s, BrowserPanelMessage.Measured({ width: 420, height: 100 }))
      s.expectExact(Resize.make({ threadId, size: { width: 420, height: 320 } })).resolve(Resize, BrowserPanelMessage.Resized())
    }),
  )

  it.effect('keeps the size of the panel when the browser says late that it was not open yet', () =>
    Effect.gen(function* () {
      const s = yield* opened(none)
      says(s, BrowserPanelMessage.Measured({ width: 700, height: 500 }))
      s.click(Locator.attr('data-browser-server', '5173'))
      s.resolve(Drive, BrowserPanelMessage.Did({ act: { _tag: 'Go', url: 'http://localhost:5173/', engine: 'chromium' } }))
        .expectExact(Resize.make({ threadId, size: { width: 700, height: 500 } }))
        .resolve(Resize, BrowserPanelMessage.Resized())
      // The answer and the live view come on their own ways: this was said before the page opened.
      says(s, none)
      says(s, open({ place: placeOf({ width: 700, height: 500 }) }), 'Settings')
      s.expect(action('turn')).toBeAbsent()
    }),
  )

  it.effect('reads an address as a browser does, and says what is wrong with one it cannot open', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      s.expect(address).toHaveValue('http://localhost:5173/settings')
      types(s, 'file:///etc/passwd').submit(form)
      s.expect(Locator.attr('id', 'browser-panel-error')).toHaveText(
        /file:\/\/\/etc\/passwd is not an address this browser opens\. Type one such as localhost:5173/,
      )
      types(s, ':8080/docs')
        .submit(form)
        .expectExact(drive({ _tag: 'Go', url: 'http://localhost:8080/docs' }))
        .resolve(
          Drive,
          BrowserPanelMessage.Refused({ threadId, act: { _tag: 'Go', url: 'http://localhost:8080/docs' }, message: 'nothing answers there', off: false }),
        )
        .expect(Locator.attr('id', 'browser-panel-error'))
        .toHaveText(/nothing answers there/)
        .expect(address)
        .toHaveValue('http://localhost:5173/settings')
    }),
  )

  it.effect('offers the pages this person saw while they type, and a search on a line of its own', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      s.expect(address).toHaveAttribute('aria-expanded', 'false')
      types(s, 'GUI').expect(address).toHaveAttribute('aria-expanded', 'true')
      s.expect(suggestion('page')).toHaveCount(1)
      s.expect(suggestion('page')).toHaveText(/The guide.*docs\.example\.com\/guide/)
      s.expect(suggestion('search')).toHaveText(/Search Google for: GUI/)
      // The page in front is where they are already.
      retypes(s, 'localhost').expect(suggestion('page')).toHaveCount(1)
      s.expect(suggestion('page')).toHaveText('localhost:4321')
      // An address without its scheme could still be words, so the search stays offered; a whole address is nothing to look up.
      retypes(s, 'localhost:9').expect(suggestion('search')).toExist()
      retypes(s, 'http://localhost:9').expect(suggestion('search')).toBeAbsent()
      retypes(s, 'guide')
      pick(s, 'https://docs.example.com/guide')
        .expectExact(drive({ _tag: 'Go', url: 'https://docs.example.com/guide' }))
        .resolve(Drive, BrowserPanelMessage.Did({ act: { _tag: 'Go', url: 'https://docs.example.com/guide' } }))
        .expect(address)
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('offers a page seen since the last search, though the field never lost the focus', () =>
    Effect.gen(function* () {
      const s = yield* opened(open(), { offered: BrowserPanelMessage.SuggestionsLoaded({ search: null, pages: [] }) })
      types(s, 'guide').expect(suggestion('page')).toHaveCount(1)
    }),
  )

  it.effect('looks up words that are no address, once Enter is pressed', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      const url = 'https://www.google.com/search?q=flat%20white%20%26%20cake'
      // The scene fails on a command nobody expects: typing alone asks nothing of the browser.
      types(s, 'flat white & cake')
        .submit(form)
        .expectExact(drive({ _tag: 'Go', url }))
        .resolve(Drive, BrowserPanelMessage.Did({ act: { _tag: 'Go', url } }))
    }),
  )

  it.effect('says a search is not ready, and asks for it again', () =>
    Effect.gen(function* () {
      const unanswered = BrowserPanelMessage.SuggestionsLoaded({ search: null, pages: [] })
      const s = yield* opened(open(), { offered: unanswered })
      types(s, 'coffee', unanswered).submit(form)
      s.expect(Locator.attr('id', 'browser-panel-error')).toHaveText(/The search is not ready yet\. Press Enter again/)
      s.resolve(LoadSuggestions, suggestions)
        .submit(form)
        .expectExact(drive({ _tag: 'Go', url: 'https://www.google.com/search?q=coffee' }))
        .resolve(Drive, BrowserPanelMessage.Did({ act: { _tag: 'Go', url: 'https://www.google.com/search?q=coffee' } }))
    }),
  )

  it.effect('forgets the visited pages once the person confirms it', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      says(s, more('forget')).click(action('keep')).expect(Locator.attr('data-browser-confirm', 'forget')).toBeAbsent()
      says(s, more('forget')).click(action('confirm-forget')).expectExact(ForgetPages.make())
      // The person types before the server has deleted them, and is answered with what was there before.
      s.keepPending(ForgetPages)
      types(s, 'guide').expect(suggestion('page')).toBeAbsent()
      s.expect(suggestion('search')).toExist()
      s.resolve(ForgetPages, BrowserPanelMessage.Forgot({ problem: '' })).resolve(
        LoadSuggestions,
        BrowserPanelMessage.SuggestionsLoaded({ search: google, pages: [] }),
      )
      s.expect(suggestion('page')).toBeAbsent()
    }),
  )

  it.effect('says why the visited pages could not be deleted, and offers them again: they are still there', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      says(s, more('forget')).click(action('confirm-forget'))
      s.resolve(ForgetPages, BrowserPanelMessage.Forgot({ problem: 'They are all still there. Try again.' })).resolve(LoadSuggestions, suggestions)
      s.expect(Locator.attr('id', 'browser-panel-error')).toHaveText(/They are all still there/)
      types(s, 'guide').expect(suggestion('page')).toHaveCount(1)
    }),
  )

  it.effect('keeps the size of a browser an agent opened until a person picks another', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      says(s, BrowserPanelMessage.Drawn())
      // No resize is sent here: the agent's layout does not change because someone looks at it.
      says(s, BrowserPanelMessage.Measured({ width: 700, height: 500 }))
      s.expect(state('live')).toExist()
    }),
  )

  it.effect('drives the page from its bar: history, tabs, and who holds the browser', () =>
    Effect.gen(function* () {
      const s = yield* opened(open({ place: placeOf({ tabs: [tab('1', 'http://localhost:5173/', 'App'), tab('2', 'about:blank', '')] }) }))
      const did = (act: Parameters<typeof Drive.make>[0]['act']) => s.expectExact(drive(act)).resolve(Drive, BrowserPanelMessage.Did({ act }))
      s.click(action('back'))
      did({ _tag: 'Step', step: 'back' })
      s.click(HtmlLocator.role('button', { name: 'New tab' }))
      did({ _tag: 'Tab', action: 'select', tab: '2' })
      says(s, more('new-tab'))
      did({ _tag: 'Tab', action: 'new' })
      s.click(action('take-over'))
      did({ _tag: 'Hold', held: true })
      // Who holds it is the browser's word, not the press's.
      s.expect(Locator.attr('data-browser-holder', 'agent')).toExist()
      says(s, open({ held: true }), 'Settings')
      s.expect(Locator.attr('data-browser-holder', 'person')).toExist()
      s.expect(action('give-back')).toExist()
    }),
  )

  it.effect('gives the page the size of a device, typed or picked, and the size of the panel again', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      const width = Locator.attr('id', 'browser-width')
      const height = Locator.attr('id', 'browser-height')
      const sized = (to: { readonly width: number; readonly height: number }) => {
        s.expectExact(Resize.make({ threadId, size: to })).resolve(Resize, BrowserPanelMessage.Resized())
        says(s, open({ place: placeOf(to) }))
      }
      // An agent's browser has a size of its own, so the bar shows it.
      s.expect(deviceBar).toExist()
      s.expect(width).toHaveValue('1280')
      says(s, BrowserPanelMessage.Measured({ width: 700, height: 500 }))
      s.click(action('device'))
      sized({ width: 700, height: 500 })
      s.expect(deviceBar).toBeAbsent()
      // On again, it takes the size it had last.
      s.click(action('device'))
      sized({ width: 390, height: 844 })
      s.type(width, '412').type(height, 'tall').submit(deviceBar)
      sized({ width: 412, height: 844 })
      s.expect(height).toHaveValue('844')
      s.type(width, '9').submit(deviceBar)
      sized({ width: 320, height: 844 })
      s.click(action('turn'))
      sized({ width: 844, height: 320 })
      says(s, BrowserPanelMessage.PickedZoom({ value: '50' }))
      s.expect(Locator.attr('data-browser-zoom', '50')).toExist()
      // A device keeps its size when the panel is dragged.
      says(s, BrowserPanelMessage.Measured({ width: 500, height: 500 }))
    }),
  )

  it.effect('docks DevTools under the page, on the tab in front', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      const dock = (state: string) => Locator.attr('data-browser-devtools', state)
      const frame = { threadId, tab: '1' }
      says(s, BrowserPanelMessage.Measured({ width: 500, height: 600 }))
      s.click(action('devtools')).expectMount(RunDevTools({ ...frame, run: 0 }))
      s.expect(dock('opening')).toExist()
      s.mounted(RunDevTools, BrowserPanelMessage.DevToolsShown())
      s.expect(dock('open')).toExist()
      s.mounted(RunDevTools, BrowserPanelMessage.DevToolsLost({ message: 'DevTools lost the page' }))
      s.expect(Locator.attr('id', 'browser-devtools-lost')).toHaveText(/lost the page/)
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectMount(RunDevTools({ ...frame, run: 1 }))
      s.click(action('devtools')).expect(Locator.attr('id', 'browser-devtools')).toBeAbsent()
    }),
  )

  it.effect('asks before it closes the browser, and closes it once', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      says(s, more('close')).click(action('keep')).expect(Locator.attr('data-browser-confirm', 'close')).toBeAbsent()
      says(s, more('close'))
        .click(action('confirm-close'))
        .expectExact(drive({ _tag: 'Close' }))
        .resolve(Drive, BrowserPanelMessage.Did({ act: { _tag: 'Close' } }))
      says(s, none, '')
      // The dev servers are read again: the ones it opened with may be gone.
      s.resolve(LoadChoices, choices([chromium], []))
        .expect(state('blank'))
        .toExist()
      s.expect(Locator.attr('data-browser-server', '5173')).toBeAbsent()
    }),
  )

  it.effect('opens the page again after the browser ended on its own', () =>
    Effect.gen(function* () {
      const s = yield* opened(open({ problem: 'The browser of this thread stopped.' }))
      s.expect(state('ended')).toExist()
      s.expect(Locator.attr('id', 'browser-panel-ended')).toHaveText(/stopped/)
      s.click(HtmlLocator.role('button', { name: 'Open it again' }))
        .expectExact(drive({ _tag: 'Reopen', url: 'http://localhost:5173/settings', engine: 'chromium' }))
        .resolve(Drive, BrowserPanelMessage.Did({ act: { _tag: 'Reopen', url: 'http://localhost:5173/settings', engine: 'chromium' } }))
    }),
  )

  it.effect('offers the other browsers before one is open, with what is missing for the picked one', () =>
    Effect.gen(function* () {
      const one = yield* opened(none)
      one.expect(Locator.attr('id', 'browser-engine')).toBeAbsent()
      const s = yield* opened(none, {
        answered: BrowserPanelMessage.ChoicesLoaded({ defaultEngine: 'cdp', engines: [chromium, cdp], servers: [web] }),
      })
      s.expect(Locator.attr('data-browser-engine-note', '')).toHaveText('Start Chrome with its debug port.')
      s.click(Locator.attr('data-browser-server', '5173'))
        .expectExact(drive({ _tag: 'Go', url: 'http://localhost:5173/', engine: 'cdp' }))
        .resolve(Drive, BrowserPanelMessage.Refused({ threadId, act: { _tag: 'Go', url: 'http://localhost:5173/' }, message: 'no Chrome there', off: false }))
        .expect(state('blank'))
        .toExist()
    }),
  )

  it.effect('says how to turn the browser on when it is off, and offers Retry when the live view is lost', () =>
    Effect.gen(function* () {
      const off = yield* opened(BrowserPanelMessage.Lost({ message: '', off: true }))
      off.expect(state('off')).toExist()
      off.expect(Locator.text('notre plugins enable agent-browser', { exact: false })).toExist()
      off.expect(Locator.attr('role', 'alert')).toBeAbsent()
      const lost = yield* opened(BrowserPanelMessage.Lost({ message: 'the connection ended', off: false }))
      lost.expect(Locator.attr('id', 'browser-panel-lost')).toHaveText(/the connection ended/)
      lost
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .resolve(LoadChoices, choices())
        .expectMount(WatchPage({ threadId, run: 1 }))
      says(lost, open(), 'Settings')
      lost.expect(action('take-over')).toExist()
    }),
  )

  it.effect('follows the focused thread when it was opened on none, and keeps nothing of the last one', () =>
    Effect.gen(function* () {
      const other = 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88'
      const follow = (s: Panel, id: string) => s.subscription('browserFocusedThread', BrowserPanelMessage.FollowedThread({ threadId: id }))
      const s = yield* opened(open(), { follows: true })
      follow(s, threadId).expect(address).toHaveValue('http://localhost:5173/settings')
      types(s, 'localhost:9')
      says(s, more('close')).expect(Locator.attr('data-browser-confirm', 'close')).toExist()
      follow(s, other)
        .emitted(IslandEvents.TitleChanged({ title: '' }))
        .expectExact(LoadChoices.make({ threadId: other }))
        .resolve(LoadChoices, choices())
        .expectMount(WatchPage({ threadId: other, run: 1 }))
      // The Close half confirmed and the address half typed were about the other thread's browser.
      s.expect(Locator.attr('data-browser-confirm', 'close')).toBeAbsent()
      s.expect(address).toHaveValue('')
      // So is an answer that comes back late.
      says(s, BrowserPanelMessage.Refused({ threadId, act: null, message: 'nothing answers there', off: false }))
      s.expect(Locator.attr('id', 'browser-panel-error')).toBeAbsent()
      says(s, none)
      s.click(Locator.attr('data-browser-server', '5173'))
        .expectExact(Drive.make({ threadId: other, act: { _tag: 'Go', url: 'http://localhost:5173/', engine: 'chromium' } }))
        .resolve(Drive, BrowserPanelMessage.Refused({ threadId: other, act: null, message: 'nothing answers there', off: false }))
        .expect(Locator.attr('id', 'browser-panel-error'))
        .toExist()
      follow(s, '').expect(state('unattached')).toExist().expect(address).toBeAbsent()
    }),
  )

  it.effect('stays on the thread it was opened on when the focus moves', () =>
    Effect.gen(function* () {
      const s = yield* opened(open())
      s.subscription('browserFocusedThread', BrowserPanelMessage.FollowedThread({ threadId: 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88' }))
      s.expect(address).toHaveValue('http://localhost:5173/settings')
    }),
  )

  it.effect('two panels keep their own browser: closing in one asks nothing in the other', () =>
    Effect.gen(function* () {
      const one = yield* opened(open())
      const two = yield* opened(open({ place: placeOf({ tabs: [tab('1', 'http://localhost:5174/', 'Other')] }) }), {
        id: 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88',
      })
      says(one, more('close')).expect(Locator.attr('data-browser-confirm', 'close')).toExist()
      two.expect(Locator.attr('data-browser-confirm', 'close')).toBeAbsent()
      two.expect(address).toHaveValue('http://localhost:5174/')
      types(one, 'guide').expect(address).toHaveAttribute('aria-expanded', 'true')
      two.expect(address).toHaveAttribute('aria-expanded', 'false').expect(suggestion('page')).toHaveCount(seenPages.length)
      one.click(action('devtools')).expectMount(RunDevTools({ threadId, tab: '1', run: 0 }))
      one.expect(Locator.attr('id', 'browser-devtools')).toExist()
      two.expect(Locator.attr('id', 'browser-devtools')).toBeAbsent()
    }),
  )

  /** The scenes the viewer photographs answer through the same operations: a drifted fixture fails here, not in a picture. */
  it('scene fixtures say what the live view says', () => {
    const decode = Schema.decodeUnknownSync(BrowserView)
    const sent = scenes.scenes.map(scene => {
      const reply = scene.fixtures.find(each => each.operation === 'browser.view')?.reply
      return [scene.state, reply?.ok === true ? [reply.output, ...(reply.followedBy ?? [])].map(each => decode(each)._tag) : []]
    })
    assert.deepStrictEqual(sent, [
      ['empty', ['State']],
      ['loading', []],
      ['error', ['State']],
      ['populated', ['State', 'Picture']],
      ['phone', ['State', 'Picture']],
    ])
  })
})
