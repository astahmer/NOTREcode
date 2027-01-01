import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { BrowserConsoleEntry, BrowserFrame, BrowserInputEvent, BrowserNetworkEntry, BrowserNode, BrowserPlace, BrowserStep, VideoCodec } from './protocol.ts'

/**
 * A worker browser that is not there, or that refused: every refusal names the next step, never a dead end. A browser is
 * a process this machine chooses to run, so "unavailable" is a normal answer (off, no capable worker, wrong profile).
 */
export class BrowserRefused extends Schema.TaggedError<BrowserRefused>()('BrowserRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The refusal every operation answers while the plugin is off: the panel draws it as its off state, not as a failure. */
export const browserOffMessage = 'the thread browser is off'

const BrowserThread = Schema.Struct({ threadId: Schema.NonEmptyString })
const BrowserNavigateInput = Schema.Struct({
  threadId: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  engine: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'Which browser opens the thread, one of `browser.engines`. Without it: the one the thread has, or the default.',
  }),
})
const BrowserReferenceInput = Schema.Struct({ threadId: Schema.NonEmptyString, ref: Schema.NonEmptyString })
const BrowserFillInput = Schema.Struct({ threadId: Schema.NonEmptyString, ref: Schema.NonEmptyString, value: Schema.String })

/** A ref names one element of exactly one snapshot: a later snapshot mints new refs and the old ones go stale. */
const BrowserSnapshot = Schema.Struct({
  generation: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  nodes: Schema.Array(BrowserNode),
})
const BrowserDone = Schema.Struct({ threadId: Schema.String })
const BrowserConsole = Schema.Struct({ entries: Schema.Array(BrowserConsoleEntry) })
const BrowserNetwork = Schema.Struct({ entries: Schema.Array(BrowserNetworkEntry) })
const BrowserScreenshot = Schema.Struct({ base64: Schema.String })
/** Whether the thread has a browser running now: answered from the supervisor's registry, never by starting one. */
const BrowserStatus = Schema.Struct({ open: Schema.Boolean })

/** One browser a thread can be opened in, and what is missing when it cannot. */
export const BrowserEngine = Schema.Struct({
  engine: Schema.String,
  label: Schema.String,
  description: Schema.String,
  ready: Schema.Boolean,
  hint: Schema.optionalKey(Schema.String),
})
export type BrowserEngine = typeof BrowserEngine.Type
const BrowserEngines = Schema.Struct({ default: Schema.String, engines: Schema.Array(BrowserEngine) })

/** A page a person had in front of them in the Browser panel. */
export const VisitedPage = Schema.Struct({ url: Schema.String, title: Schema.String })
export type VisitedPage = typeof VisitedPage.Type

/** The search engine of the address bar: `%s` in its address stands for the words. */
export const BrowserSearch = Schema.Struct({ name: Schema.String, url: Schema.String })

/** `BrowserTarget` of the wire, with the address redacted: it can hold a token, and whoever has it drives that browser. */
export const BrowserEngineTarget = Schema.Union([
  Schema.TaggedStruct('Launch', {}),
  Schema.TaggedStruct('Connect', { endpoint: Schema.Redacted(Schema.String), fresh: Schema.Boolean }),
])
export type BrowserEngineTarget = typeof BrowserEngineTarget.Type

/**
 * The live view: how the thread's browser stands, once at the start and on each change, and its pictures in between.
 * `held` says a person drives it themselves, `problem` that the browser ended on its own.
 */
export const BrowserView = Schema.Union([
  Schema.TaggedStruct('State', {
    open: Schema.Boolean,
    held: Schema.Boolean,
    engine: Schema.optionalKey(Schema.String),
    place: Schema.optionalKey(BrowserPlace),
    problem: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Picture', {
    ...BrowserFrame.fields,
    /** Counts the pictures this viewer was sent. */
    number: Schema.Int,
    /** When it was sent, by the server's clock. */
    sentAt: Schema.Number,
  }),
])

/** Page sizes from the narrowest phone to a large screen. */
export const viewportLimits = { width: { minimum: 320, maximum: 2560 }, height: { minimum: 320, maximum: 2000 } }

export const browserNavigate = defineOperation({
  id: 'browser.navigate',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Open a URL in the thread worker browser. Runs only when the person asked.',
  input: BrowserNavigateInput,
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserStatus = defineOperation({
  id: 'browser.status',
  kind: 'query',
  description: 'Tell whether the thread has a browser open now, without starting one.',
  input: BrowserThread,
  output: BrowserStatus,
  error: BrowserRefused,
})
export const browserSnapshot = defineOperation({
  id: 'browser.snapshot',
  kind: 'query',
  description: 'Read the thread browser page as role, name and a ref per element.',
  input: BrowserThread,
  output: BrowserSnapshot,
  error: BrowserRefused,
})
export const browserClick = defineOperation({
  id: 'browser.click',
  kind: 'mutation',
  description: 'Click an element of the latest snapshot. Runs only when the person asked.',
  input: BrowserReferenceInput,
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserFill = defineOperation({
  id: 'browser.fill',
  kind: 'mutation',
  description: 'Fill an element of the latest snapshot. Runs only when the person asked.',
  input: BrowserFillInput,
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserScreenshot = defineOperation({
  id: 'browser.screenshot',
  kind: 'query',
  description: 'Capture the thread browser page as a PNG.',
  input: BrowserThread,
  output: BrowserScreenshot,
  error: BrowserRefused,
})
export const browserConsole = defineOperation({
  id: 'browser.console',
  kind: 'query',
  description: 'Read the bounded console messages of the thread browser.',
  input: BrowserThread,
  output: BrowserConsole,
  error: BrowserRefused,
})
export const browserNetwork = defineOperation({
  id: 'browser.network',
  kind: 'query',
  description: 'Read the bounded request metadata of the thread browser, never a body.',
  input: BrowserThread,
  output: BrowserNetwork,
  error: BrowserRefused,
})
export const browserClose = defineOperation({
  id: 'browser.close',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Close the thread browser and its isolated profile. Runs only when the person asked.',
  input: BrowserThread,
  output: BrowserDone,
  error: BrowserRefused,
})

export const browserHistory = defineOperation({
  id: 'browser.history',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Go back or forward in the thread browser, or load its page again. Runs only when the person asked.',
  input: Schema.Struct({ threadId: Schema.NonEmptyString, step: BrowserStep }),
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserTab = defineOperation({
  id: 'browser.tab',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Open an empty tab in the thread browser, or show or close one of its tabs. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    action: Schema.Literals(['new', 'select', 'close']),
    tab: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The tab to show or close, as `browser.tabs` names it.' }),
  }),
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserTabs = defineOperation({
  id: 'browser.tabs',
  kind: 'query',
  description: 'List the tabs of the thread browser, which one is in front and the size of its page, without starting a browser.',
  input: BrowserThread,
  output: BrowserPlace,
  error: BrowserRefused,
})
export const browserViewport = defineOperation({
  id: 'browser.viewport',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Lay the pages of the thread browser out in another size, 390 by 844 for a phone. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    width: Schema.Int.check(Schema.isBetween(viewportLimits.width)),
    height: Schema.Int.check(Schema.isBetween(viewportLimits.height)),
  }),
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserView = defineOperation({
  id: 'browser.view',
  kind: 'subscription',
  exposure: ['ui'],
  confidential: true,
  description: 'Follows the thread browser as a person sees it: whether it is open, its tabs, and a picture each time its page changes. Never starts one.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    viewer: Schema.NonEmptyString.annotate({ description: 'A name the viewer makes up, to say with `browser.drawn` how far it is.' }),
    codecs: Schema.optionalKey(Schema.Array(VideoCodec)).annotate({
      description: 'The video codecs this viewer can show. Without one its pictures come as JPEG, which are less sharp while the page moves.',
    }),
  }),
  output: BrowserView,
  error: BrowserRefused,
  onGenerationChange: 'restart',
})
export const browserDrawn = defineOperation({
  id: 'browser.drawn',
  kind: 'mutation',
  exposure: ['ui'],
  confidential: true,
  idempotent: true,
  description:
    'Says which picture of `browser.view` a viewer drew last and how many may be on their way to it at once, so a slow link shows the page as it is instead of a line of old pictures. A `size` of 0 stops the pictures until the next call. Runs only when a viewer shows the page.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    viewer: Schema.NonEmptyString,
    number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 32 })),
    sharp: Schema.Boolean.annotate({
      description: 'Whether the viewer’s screen shows more than one pixel per CSS pixel: a page that stands still then comes in twice its size.',
    }),
  }),
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserInput = defineOperation({
  id: 'browser.input',
  kind: 'mutation',
  exposure: ['ui'],
  confidential: true,
  personOnly: {
    step: 'click and type in the Browser panel of that thread',
    undo: 'nothing to undo in NOTREcode: look at the Browser panel of that thread',
  },
  description: 'Passes a person’s own pointer and keyboard on to the page of the thread browser. Runs only when that person uses the live view.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    viewer: Schema.NonEmptyString.annotate({ description: 'The name this viewer gave `browser.view`.' }),
    number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: 'Counts this viewer’s calls: they are made without waiting for each other’s answers, and reach the page in this order.',
    }),
    events: Schema.Array(BrowserInputEvent).check(Schema.isMaxLength(64)),
  }),
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserDevTools = defineOperation({
  id: 'browser.devtools',
  kind: 'subscription',
  exposure: ['ui'],
  confidential: true,
  personOnly: {
    step: 'press “DevTools” in the Browser panel of that thread',
    undo: 'nothing to undo in NOTREcode: look at the Browser panel of that thread',
  },
  description:
    'Opens Chrome’s own DevTools on a tab of the thread browser, for as long as it is followed: which copy of its files to load, then what the page says to it. Runs only when the person opens them.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    tab: Schema.NonEmptyString,
    window: Schema.NonEmptyString.annotate({ description: 'A name the DevTools window makes up, to speak with `browser.devtools.send`.' }),
  }),
  output: Schema.Union([Schema.TaggedStruct('Opened', { version: Schema.String }), Schema.TaggedStruct('Said', { text: Schema.String })]),
  error: BrowserRefused,
  onGenerationChange: 'restart',
})
export const browserDevToolsSend = defineOperation({
  id: 'browser.devtools.send',
  kind: 'mutation',
  exposure: ['ui'],
  confidential: true,
  personOnly: {
    step: 'use DevTools in the Browser panel of that thread',
    undo: 'nothing to undo in NOTREcode: look at the Browser panel of that thread',
  },
  description: 'Passes what a person’s DevTools window says on to the page it inspects, in order. Runs only when that person uses DevTools.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    window: Schema.NonEmptyString,
    messages: Schema.Array(Schema.String).check(Schema.isMaxLength(256)),
  }),
  output: BrowserDone,
  error: BrowserRefused,
})
/** Chromium's own files, the same for everyone who installs it: what the plugin's HTTP route answers with. */
export const browserDevToolsFile = defineOperation({
  id: 'browser.devtools.file',
  kind: 'query',
  description: 'Reads one file of Chrome’s DevTools, as copied from the installed Chromium.',
  input: Schema.Struct({ path: Schema.String }),
  output: Schema.Struct({ bytes: Schema.Uint8Array }),
  error: BrowserRefused,
})
export const browserHold = defineOperation({
  id: 'browser.hold',
  kind: 'mutation',
  exposure: ['ui'],
  personOnly: {
    step: 'press “Take over” or “Give back” in the Browser panel of that thread',
    undo: 'press “Give back” in the Browser panel',
  },
  description:
    'Takes the thread browser over from the agent, or gives it back: while a person holds it, agents can neither read nor drive it. Runs only when that person asked.',
  input: Schema.Struct({ threadId: Schema.NonEmptyString, held: Schema.Boolean }),
  output: BrowserDone,
  error: BrowserRefused,
})
export const browserEngines = defineOperation({
  id: 'browser.engines',
  kind: 'query',
  exposure: ['ui'],
  description: 'List the browsers a thread can be opened in, which one is the default, and what is missing for the others.',
  input: Schema.Struct({}),
  output: BrowserEngines,
  error: BrowserRefused,
})

export const browserSuggestions = defineOperation({
  id: 'browser.suggestions',
  kind: 'query',
  exposure: ['ui'],
  confidential: true,
  personOnly: {
    step: 'type in the address bar of the Browser panel',
    undo: 'nothing to undo in NOTREcode: look at the Browser panel of that thread',
  },
  description:
    'Lists what the address bar of the Browser panel offers its person: the pages they saw there, the latest first, and where it looks up words that are no address.',
  input: Schema.Struct({}),
  output: Schema.Struct({ search: BrowserSearch, pages: Schema.Array(VisitedPage) }),
  error: BrowserRefused,
})
export const browserForget = defineOperation({
  id: 'browser.forget',
  kind: 'mutation',
  exposure: ['ui'],
  idempotent: true,
  personOnly: {
    step: 'choose “Forget visited pages…” in the Browser panel',
    undo: 'nothing to undo: the visited pages are gone',
  },
  description: 'Deletes the list of pages a person saw in the Browser panel, for good. Runs only when that person asked.',
  input: Schema.Struct({ all: PlainOptIn.annotate({ description: 'Says that the whole list goes. There is no way back.' }) }),
  output: Schema.Struct({ forgotten: Schema.Boolean }),
  error: BrowserRefused,
})

/** Engine seam: where the browser of an engine is. One impl per engine, matched on its name; `browser.engines` lists it. */
export const browserEngineOpen = defineOperation({
  id: 'browser.engine.open',
  kind: 'query',
  seam: true,
  confidential: true,
  description: 'Engine seam: says which browser to launch or attach to for an engine. Called only when a thread browser opens.',
  input: Schema.Struct({ engine: Schema.String }),
  output: BrowserEngineTarget,
  error: BrowserRefused,
  matchKey: input => input.engine,
})

export const operations = [
  browserNavigate,
  browserStatus,
  browserSnapshot,
  browserClick,
  browserFill,
  browserScreenshot,
  browserConsole,
  browserNetwork,
  browserClose,
  browserHistory,
  browserTab,
  browserTabs,
  browserViewport,
  browserView,
  browserDrawn,
  browserInput,
  browserDevTools,
  browserDevToolsSend,
  browserDevToolsFile,
  browserHold,
  browserEngines,
  browserSuggestions,
  browserForget,
  browserEngineOpen,
] as const
