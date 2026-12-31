import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type Exposure, exposeTools } from '@notrecode/runtime-contracts/exposure'
import { CurrentRunScope } from '@notrecode/runs/scope'
import { threadsArchive, threadsDelete } from '@notrecode/threads/contracts'
import { Duration, Effect, Redacted, Schema, Stream } from 'effect'
import { webHostOf } from './address.ts'
import {
  BrowserRefused,
  browserClick,
  browserOffMessage,
  browserClose,
  browserConsole,
  browserDevTools,
  browserDevToolsFile,
  browserDevToolsSend,
  type BrowserEngine,
  browserEngineOpen,
  browserEngines,
  browserFill,
  browserForget,
  browserHistory,
  browserHold,
  browserInput,
  browserNavigate,
  browserNetwork,
  browserDrawn,
  browserScreenshot,
  browserSnapshot,
  browserStatus,
  browserSuggestions,
  browserTab,
  browserTabs,
  BrowserView,
  browserView,
  browserViewport,
  operations,
} from './contracts.ts'
import { makeSidecarDriver } from './driver.ts'
import { chromiumEngine } from './supervisor.ts'
import { browserPanelUi } from './ui-metadata.ts'
import { makeVisited, pageToKeep } from './visited.ts'
import { WordSearch } from './word-search.ts'

/**
 * A worker-local browser per thread: a Playwright sidecar process this machine starts for a thread, in a profile it
 * makes, that agents inspect (snapshot, screenshot, console, network) and drive (navigate, click, fill) through typed
 * operations, that a person watches and uses live in the Browser panel, and that closes with the thread. Another plugin
 * adds a browser of its own as an engine (`src/engine.ts`): one that already runs, on this machine or elsewhere.
 *
 * Off by default, because it spends a browser process and machine time, and because no test yet proves the isolation the
 * plan owes (OS sandbox, egress and portal grants). Enabled, it never falls back to the person's signed-in browser:
 * a browser it cannot start is a refusal that names the fix.
 *
 * The installation reaches it through the `agent-browser` built-in entry (`src/builtin.ts`), which owns the switch a
 * person flips (`notre plugins enable agent-browser`). The plugin exposes its operations on every channel from one
 * declaration and closes a thread's browser when that thread is archived or purged. It keeps its own `enabled` option
 * for an embedder that loads it directly.
 */
export const BrowserOptions = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  adapter: Schema.optionalKey(Schema.Literal('playwright')),
  profileRoot: Schema.optionalKey(Schema.String),
  engine: Schema.optionalKey(Schema.NonEmptyString),
  idleMinutes: Schema.optionalKey(Schema.Int),
  searchUrl: Schema.optionalKey(Schema.String),
  video: Schema.optionalKey(Schema.Boolean),
  gpu: Schema.optionalKey(Schema.Boolean),
})
export type BrowserOptions = typeof BrowserOptions.Type

/** A thread id positional that falls back to the thread of the agent turn the command runs in. */
const threadArgument = { field: 'threadId', env: 'NOTRE_THREAD_ID' }

/**
 * The browser operations on every channel from one declaration: agent tool, MCP tool, generated `notre browser …`
 * command with flags from the Schemas, and a web palette action. A snapshot prints the page title and its URL, so an
 * agent reads what it is looking at before it clicks a ref.
 */
const browserExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'browser.navigate',
    cli: { capabilities: [], path: ['browser', 'navigate'], positional: [threadArgument, 'url'] },
    render: { _tag: 'Text', lines: ['opened {threadId}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.status',
    cli: { capabilities: [], path: ['browser', 'status'], positional: [threadArgument] },
    render: { _tag: 'Text', lines: ['browser open: {open}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.snapshot',
    cli: { capabilities: [], path: ['browser', 'snapshot'], positional: [threadArgument] },
    render: {
      _tag: 'Text',
      lines: ['{url}', { each: 'nodes', lines: ['{ref}  {role}  {name|head:80}'] }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'browser.click',
    cli: { capabilities: [], path: ['browser', 'click'], positional: [threadArgument, 'ref'] },
    render: { _tag: 'Text', lines: ['clicked {ref} in {threadId}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.fill',
    cli: { capabilities: [], path: ['browser', 'fill'], positional: [threadArgument, 'ref', 'value'] },
    render: { _tag: 'Text', lines: ['filled {ref} in {threadId}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.screenshot',
    cli: { capabilities: [], path: ['browser', 'screenshot'], positional: [threadArgument] },
    render: { _tag: 'Text', lines: ['{base64|head:40}… (PNG, base64)'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.console',
    cli: { capabilities: [], path: ['browser', 'console'], positional: [threadArgument] },
    render: { _tag: 'Text', lines: [{ each: 'entries', lines: ['{kind}  {text|firstLine|head:120}'], empty: 'the page logged nothing' }] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.network',
    cli: { capabilities: [], path: ['browser', 'network'], positional: [threadArgument] },
    render: { _tag: 'Text', lines: [{ each: 'entries', lines: ['{method}  {status}  {url|head:120}'], empty: 'the page requested nothing' }] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.close',
    cli: { capabilities: [], path: ['browser', 'close'], positional: [threadArgument] },
    render: { _tag: 'Text', lines: ['closed the browser of {threadId}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.history',
    cli: { capabilities: [], path: ['browser', 'history'], positional: [threadArgument, 'step'] },
    render: { _tag: 'Text', lines: ['moved the browser of {threadId}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.tabs',
    cli: { capabilities: [], path: ['browser', 'tabs'], positional: [threadArgument] },
    render: {
      _tag: 'Text',
      lines: ['in front: {active}  {width}×{height}', { each: 'tabs', lines: ['{id}  {url|head:120}  {title|head:60}'], empty: 'no tab' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'browser.tab',
    cli: { capabilities: [], path: ['browser', 'tab'], positional: [threadArgument, 'action', 'tab'] },
    render: { _tag: 'Text', lines: ['changed the tabs of {threadId}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.viewport',
    cli: { capabilities: [], path: ['browser', 'viewport'], positional: [threadArgument, 'width', 'height'] },
    render: { _tag: 'Text', lines: ['resized the page of {threadId}'] },
  },
  {
    _tag: 'Tool',
    operation: 'browser.engines',
    cli: { capabilities: [], path: ['browser', 'engines'], positional: [] },
    render: { _tag: 'Text', lines: ['default: {default}', { each: 'engines', lines: ['{engine}  ready: {ready}  {description|head:120}'] }] },
  },
  { _tag: 'View', operation: 'browser.view', reason: 'the live picture of the Browser panel; an agent reads browser.snapshot and browser.screenshot' },
  { _tag: 'View', operation: 'browser.drawn', reason: 'how far the Browser panel is with the pictures it draws' },
  {
    _tag: 'View',
    operation: 'browser.input',
    reason: 'a person’s own pointer and keyboard in the Browser panel; an agent uses browser.click and browser.fill',
  },
  {
    _tag: 'View',
    operation: 'browser.devtools',
    reason: 'Chrome’s DevTools in the Browser panel; an agent reads browser.console, browser.network and browser.snapshot',
  },
  { _tag: 'View', operation: 'browser.devtools.send', reason: 'what a person does in the DevTools of the Browser panel' },
  { _tag: 'Internal', operation: 'browser.devtools.file', reason: 'the bytes behind the plugin’s `/browser-devtools/` route' },
  { _tag: 'View', operation: 'browser.hold', reason: 'the Browser panel’s Take over and Give back, which only a person decides' },
  { _tag: 'View', operation: 'browser.suggestions', reason: 'the pages a person saw, for the address bar of their Browser panel' },
  { _tag: 'View', operation: 'browser.forget', reason: 'the Browser panel’s “Forget visited pages…”, which only that person decides' },
  { _tag: 'Internal', operation: 'browser.engine.open', reason: 'engine seam, asked when a thread browser opens' },
]

const closeOn = Effect.fn('on close')(function* (threadId: string) {
  const kernel = yield* Kernel
  // A thread with no browser has nothing to close, and an archived thread must still archive: a refusal is the answer.
  yield* kernel.invokeEncoded('browser.close', { threadId }).pipe(Effect.ignore)
})

/**
 * What the plugin adds beside its operations, on or off: the exposure, and the thread's browser closing with the thread
 * (archiving or purging it leaves no Chromium and no profile behind). Each binds to another plugin's operation, so each
 * is skipped in a generation without that plugin.
 */
const channels = [
  whenLoaded(exposeTools({ name: 'agent-browser', entries: browserExposures })),
  whenLoaded(
    contribute(threadsArchive).observe({
      name: 'close-thread-browser',
      tap: event => (event._tag === 'Succeeded' ? closeOn(event.output.id) : Effect.void),
    }),
  ),
  whenLoaded(
    contribute(threadsDelete).observe({
      name: 'close-purged-thread-browsers',
      tap: event => (event._tag === 'Succeeded' ? Effect.forEach(event.output.purged, closeOn, { discard: true }) : Effect.void),
    }),
  ),
]

const off = () =>
  Effect.fail(
    new BrowserRefused({
      message: browserOffMessage,
      hint: 'Enable it where a browser may run: `notre plugins enable agent-browser` (an embedder passing `agent-browser.enabled` does the same). It starts its own Chromium in a fresh profile and never opens the browser you are signed into.',
    }),
  )

/** A person at the page itself, not a command line, a plan or an automation that runs as them: what they do there is their own act. */
const personAtPanel = Effect.gen(function* () {
  const { channel } = yield* CurrentInvocation

  return channel === 'web' && (yield* callerIsPerson) && (yield* CurrentRunScope) === undefined
})

const ownEngine: BrowserEngine = {
  engine: chromiumEngine,
  label: 'Chromium',
  description: 'A Chromium this machine starts for the thread, in a fresh profile that goes with it.',
  ready: true,
}

/** Asks the plugin that owns an engine where its browser is. */
const targetOf = Effect.fn('browser engine target')(function* (engine: string) {
  const kernel = yield* Kernel
  const target = yield* kernel.invoke(browserEngineOpen, { engine }).pipe(
    Effect.mapError(error =>
      error instanceof BrowserRefused
        ? error
        : new BrowserRefused({
            message: `the browser "${engine}" cannot be opened: ${error.message}`,
            hint: 'Name one that `notre browser engines` lists, or enable the plugin that adds it.',
          }),
    ),
  )

  return { engine, target: target._tag === 'Connect' ? { ...target, endpoint: Redacted.value(target.endpoint) } : target }
})

/** A browser takes some hundred megabytes: one nobody looks at is closed after this many minutes. */
const defaultIdleMinutes = 30

const hostName = (address: string) => (webHostOf(address)?.name ?? address).replace(/^www\./u, '')

/** Keeps the page a person has in front of them. One that cannot be kept is only logged: the live view goes on. */
const remember = (visited: Effect.Success<typeof makeVisited>, person: string, seen: typeof BrowserView.Type) => {
  const page = seen._tag === 'State' ? pageToKeep(seen.place) : undefined

  return page === undefined ? Effect.void : Effect.catchCause(visited.keep(person, page), cause => Effect.logWarning('a visited page could not be kept', cause))
}

const tabNeeded = new BrowserRefused({ message: 'no tab is named', hint: 'Name the tab to show or close: `notre browser tabs <thread>` lists them.' })

export const browserPlugin = (options: BrowserOptions = {}) =>
  definePlugin({
    id: 'agent-browser',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(BrowserOptions)(options)
      if (settings.enabled !== true) {
        const own = { name: 'off', strength: 'default', run: off } as const
        return [
          contribute(browserNavigate).impl(own),
          contribute(browserStatus).impl(own),
          contribute(browserSnapshot).impl(own),
          contribute(browserClick).impl(own),
          contribute(browserFill).impl(own),
          contribute(browserScreenshot).impl(own),
          contribute(browserConsole).impl(own),
          contribute(browserNetwork).impl(own),
          contribute(browserClose).impl(own),
          contribute(browserHistory).impl(own),
          contribute(browserTab).impl(own),
          contribute(browserTabs).impl(own),
          contribute(browserViewport).impl(own),
          contribute(browserDrawn).impl({ name: 'off', strength: 'default', run: off }),
          contribute(browserInput).impl(own),
          contribute(browserDevTools).impl({ name: 'off', strength: 'default', run: () => Stream.unwrap(off()) }),
          contribute(browserDevToolsSend).impl(own),
          contribute(browserDevToolsFile).impl(own),
          contribute(browserHold).impl(own),
          contribute(browserEngines).impl(own),
          contribute(browserSuggestions).impl(own),
          contribute(browserForget).impl(own),
          contribute(browserEngineOpen).impl(own),
          contribute(browserView).impl({ name: 'off', strength: 'default', run: () => Stream.unwrap(off()) }),
          // Its panel either way: opened while the browser is off, it names the switch instead of showing nothing.
          browserPanelUi,
          ...channels,
        ]
      }
      const defaultEngine = settings.engine ?? chromiumEngine
      const idleMinutes = settings.idleMinutes ?? defaultIdleMinutes
      const driver = yield* makeSidecarDriver({
        profileRoot: settings.profileRoot,
        engineOf: engine => targetOf(engine ?? defaultEngine),
        idleTimeout: idleMinutes === 0 ? undefined : Duration.minutes(idleMinutes),
        video: settings.video,
        gpu: settings.gpu,
      })
      yield* Effect.addFinalizer(() => driver.closeAll)
      const visited = yield* makeVisited
      const searchUrl = settings.searchUrl ?? WordSearch.google
      const search = { name: searchUrl === WordSearch.google ? 'Google' : hostName(searchUrl), url: searchUrl }
      const own = { name: 'sidecar', strength: 'default' } as const
      const notWhileHeld = {
        name: 'held-by-a-person',
        guard: (input: { readonly threadId: string }) =>
          Effect.gen(function* () {
            if (!(yield* driver.isHeld(input.threadId)) || (yield* callerIsPerson)) return Verdict.allow

            return Verdict.deny(
              'A person is using this thread’s browser themselves. Go on without it, or ask them to press “Give back” in the Browser panel when they are done.',
            )
          }),
      }
      const done = <E, R>(threadId: string, act: Effect.Effect<unknown, E, R>) => Effect.as(act, { threadId })

      return [
        contribute(browserNavigate).impl({
          ...own,
          run: input =>
            done(
              input.threadId,
              Effect.flatMap(personAtPanel, person => driver.navigate({ ...input, person })),
            ),
        }),
        contribute(browserStatus).impl({ ...own, run: input => Effect.map(driver.isOpen(input.threadId), open => ({ open })) }),
        contribute(browserSnapshot).impl({ ...own, run: input => driver.snapshot(input.threadId) }),
        contribute(browserClick).impl({ ...own, run: input => done(input.threadId, driver.click(input)) }),
        contribute(browserFill).impl({ ...own, run: input => done(input.threadId, driver.fill(input)) }),
        contribute(browserScreenshot).impl({ ...own, run: input => Effect.map(driver.screenshot(input.threadId), base64 => ({ base64 })) }),
        contribute(browserConsole).impl({ ...own, run: input => Effect.map(driver.console(input.threadId), entries => ({ entries })) }),
        contribute(browserNetwork).impl({ ...own, run: input => Effect.map(driver.network(input.threadId), entries => ({ entries })) }),
        contribute(browserClose).impl({ ...own, run: input => done(input.threadId, driver.close(input.threadId)) }),
        contribute(browserHistory).impl({
          ...own,
          run: input =>
            done(
              input.threadId,
              Effect.flatMap(personAtPanel, person => driver.history({ ...input, person })),
            ),
        }),
        contribute(browserTab).impl({
          ...own,
          run: ({ threadId, action, tab }) => {
            if (action === 'new') return done(threadId, driver.newTab(threadId))
            if (tab === undefined) return Effect.fail(tabNeeded)
            return done(threadId, action === 'select' ? driver.selectTab(threadId, tab) : driver.closeTab(threadId, tab))
          },
        }),
        contribute(browserTabs).impl({
          ...own,
          run: ({ threadId }) =>
            Effect.flatMap(driver.place(threadId), place =>
              place === undefined
                ? Effect.fail(new BrowserRefused({ message: `thread ${threadId} has no browser open`, hint: 'Open a page with `browser.navigate` first.' }))
                : Effect.succeed(place),
            ),
        }),
        contribute(browserViewport).impl({ ...own, run: input => done(input.threadId, driver.viewport(input)) }),
        contribute(browserView).impl({
          ...own,
          run: input => {
            const view = driver.view(input)

            return Stream.unwrap(
              Effect.map(Effect.all([CurrentInvocation, callerIsPerson]), ([{ participant }, person]) =>
                person ? view.pipe(Stream.tap(seen => remember(visited, participant.id, seen))) : view,
              ),
            )
          },
        }),
        contribute(browserDrawn).impl({ ...own, run: input => done(input.threadId, driver.drawn(input)) }),
        contribute(browserInput).impl({ ...own, run: input => done(input.threadId, driver.input(input)) }),
        contribute(browserDevTools).impl({ ...own, run: input => driver.inspect(input) }),
        contribute(browserDevToolsSend).impl({ ...own, run: input => done(input.threadId, driver.inspecting(input)) }),
        contribute(browserDevToolsFile).impl({ ...own, run: ({ path }) => driver.devToolsFile(path) }),
        contribute(browserHold).impl({ ...own, run: input => done(input.threadId, driver.hold(input.threadId, input.held)) }),
        contribute(browserEngines).impl({ ...own, run: () => Effect.succeed({ default: defaultEngine, engines: [ownEngine] }) }),
        contribute(browserSuggestions).impl({
          ...own,
          run: () =>
            Effect.gen(function* () {
              const { participant } = yield* CurrentInvocation
              // Without the list, the bar still opens addresses and searches.
              const pages = yield* visited.latest(participant.id).pipe(
                Effect.tapCause(cause => Effect.logWarning('the visited pages could not be read', cause)),
                Effect.orElseSucceed(() => []),
              )

              return { search, pages }
            }),
        }),
        contribute(browserForget).impl({
          ...own,
          run: () =>
            Effect.gen(function* () {
              const { participant } = yield* CurrentInvocation
              yield* visited.forget(participant.id).pipe(
                Effect.mapError(
                  error =>
                    new BrowserRefused({
                      message: `the visited pages could not be deleted: ${error.message}`,
                      hint: 'They are all still there. Try again; `notre doctor` checks the database.',
                    }),
                ),
              )

              return { forgotten: true }
            }),
        }),
        contribute(browserEngineOpen).impl({
          ...own,
          match: { keys: [chromiumEngine] },
          run: () => Effect.succeed({ _tag: 'Launch' }),
        }),
        // Its panel: the live page beside the thread, its address and tabs, and the hand-off (`src/ui/browser-panel.ts`).
        browserPanelUi,
        // Leaving loopback is leaving this machine: a person decides that once, on the call that does it, and has decided
        // when they typed the address in the panel. The sidecar checks again where the page ends up (`src/sidecar.ts`).
        contribute(browserNavigate).admit({
          name: 'egress-approval',
          guard: input =>
            Effect.gen(function* () {
              const host = webHostOf(input.url)
              if (host === undefined)
                return Verdict.deny(`this browser opens web addresses only, not ${input.url}: give one that starts with http:// or https://`)
              if (host.local || (yield* personAtPanel)) return Verdict.allow

              return Verdict.ask(`navigating thread ${input.threadId} to ${input.url} leaves this machine; a person must approve`)
            }),
        }),
        // While a person holds a thread's browser, an agent neither reads nor drives its page: they may be typing a password.
        contribute(browserNavigate).admit(notWhileHeld),
        contribute(browserSnapshot).admit(notWhileHeld),
        contribute(browserClick).admit(notWhileHeld),
        contribute(browserFill).admit(notWhileHeld),
        contribute(browserScreenshot).admit(notWhileHeld),
        contribute(browserConsole).admit(notWhileHeld),
        contribute(browserNetwork).admit(notWhileHeld),
        contribute(browserHistory).admit(notWhileHeld),
        contribute(browserTab).admit(notWhileHeld),
        contribute(browserTabs).admit(notWhileHeld),
        contribute(browserViewport).admit(notWhileHeld),
        ...channels,
      ]
    }),
  })
