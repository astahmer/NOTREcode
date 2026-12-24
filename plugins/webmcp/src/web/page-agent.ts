import { pageCode } from '@notrecode/web-plugin/page-part'
import { toolsSurface } from '@notrecode/mcp/contracts/tools'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Duration, Effect, Queue, Schema, Stream } from 'effect'
import { type PageCall, WebMcpBridge } from '../bridge.ts'
import { type PageAction, type PageTool, polyfillKey, type TabDispatch, type TabResult, webmcpOffers, webmcpPage, webmcpTab } from '../contracts.ts'
import { PagePick } from '../pick.ts'
import { PageReads } from '../reads.ts'

/** The pairing a tab holds, as its strip shows it. */
export interface TabPairing {
  readonly id: string
  readonly origin: string
  readonly participant: string
}

/** The page as a controller over the glue's own dispatch: what an agent reads and the command runner a click takes too. */
export interface PageController<Message> {
  /** The page actions an agent may run now; `command` is the typed command one stands for. */
  readonly actions: () => ReadonlyArray<PageAction<Message> & { readonly command?: string }>
  /**
   * `page.state` at `renderRevision`: what the user sees (never drafts, tokens or message bodies) and the typed frame the
   * controller last published.
   */
  readonly state: (renderRevision: number) => Schema.Json
  /** Runs a catalogue command as the agent `webmcp`, failing with the refusal's message and hint. */
  readonly run: (options: { readonly id: string; readonly input: Schema.Json }) => Effect.Effect<void, string>
}

/**
 * What the page lends the WebMCP glue: the shell builds it, so this module reads no shell type and the page's entry
 * carries none of it. `Message` and `Model` are the page's own types, which the glue only hands back or compares.
 */
export interface PageAgentHost<Message, Model> {
  /** The page's Model now, compared by identity only: each new one is one render. */
  readonly model: () => Model
  /** Whether this tab still holds `pairing` on a live connection. */
  readonly holds: (pairing: string) => boolean
  /** The tab pairs itself on load (`webmcp.autoPair`). */
  readonly autoPairing: () => boolean
  /** The panel kinds the layout shows: the view `tools.surface` lists operations for. */
  readonly openKinds: () => ReadonlyArray<string>
  /**
   * The page's actions and controller, built on the tab's first agent request: a tab that pairs itself on load
   * (`webmcp.autoPair`) loads neither until an agent asks for its tools.
   */
  readonly controller: (dispatch: (messages: ReadonlyArray<Message>) => Effect.Effect<void>) => Effect.Effect<PageController<Message>>
  readonly paired: (pairing: TabPairing) => Message
  readonly ended: (error: string) => Message
}

/**
 * One render frame: the browser's paint clock is the event completion waits on, never a guessed sleep. A runtime
 * without animation frames (a test) falls back on Effect's clock, which the TestClock can drive.
 */
const nextFrame = (): Effect.Effect<void> =>
  'requestAnimationFrame' in globalThis
    ? Effect.promise(() => new Promise<void>(resolve => globalThis.requestAnimationFrame(() => resolve())))
    : Effect.sleep(Duration.millis(16))

/**
 * The page has applied a dispatch once its Model changed and the browser painted the new tree. A dispatch that changes
 * nothing (closing a closed palette) settles after thirty frames, half a second.
 */
const applied = Effect.fn('webmcp applied')(function* <Model>(options: { readonly model: () => Model; readonly before: Model }) {
  let changed = false
  for (let frame = 0; frame < 30 && !changed; frame++) {
    yield* nextFrame()
    changed = options.model() !== options.before
  }
  if (changed) {
    yield* nextFrame()
    yield* nextFrame()
  }
})

const diagnosticContext = Effect.gen(function* () {
  if (globalThis.localStorage?.getItem(polyfillKey) !== 'mcp-b') return undefined
  const native = WebMcpBridge.findModelContext()
  if (native !== undefined) return native
  yield* pageCode(() => import('../polyfill.ts').then(module => module.installPolyfill()))

  return WebMcpBridge.findModelContext()
})

/** `PageTool` with its optional fields writable, so the summary is filled in a step at a time. */
type MutablePageTool = { -readonly [K in keyof PageTool]: PageTool[K] }

const json = Schema.is(Schema.Json)
const summarize = (tool: ReturnType<typeof WebMcpBridge.stateTool>): PageTool => {
  const summary: MutablePageTool = {
    name: tool.name,
    description: tool.description,
    readOnly: tool.annotations?.readOnlyHint === true,
    consequential: tool.annotations?.consequentialHint === true,
  }
  if (tool.title !== undefined) summary.title = tool.title
  if (json(tool.inputSchema)) summary.inputSchema = tool.inputSchema
  return summary
}

/**
 * The page half of WebMCP for one pairing: opens it, answers the requests the server pushes with the page's tools, and ends it when
 * the stream is interrupted. The shell runs it while the tab asked for a pairing and hands its messages to its update.
 */
export const pageAgent = <Message, Model>(host: PageAgentHost<Message, Model>): Stream.Stream<Message, never, KernelClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const origin = globalThis.location.origin
      const opened = yield* client.invoke(webmcpTab, { _tag: 'Open', origin, auto: host.autoPairing() })
      if (opened._tag !== 'Opened') return Stream.make(host.ended('Could not pair this tab. Try again.'))
      const pairing = opened.pairing
      yield* Effect.addFinalizer(() => client.invoke(webmcpTab, { _tag: 'Close', pairing }).pipe(Effect.timeout('2 seconds'), Effect.result, Effect.asVoid))
      const context = yield* diagnosticContext
      const diagnostics = context === undefined ? undefined : WebMcpBridge.makeRegistry(context)
      if (diagnostics !== undefined) yield* Effect.addFinalizer(() => diagnostics.clear)
      const dispatched = yield* Queue.unbounded<Message>()
      const current = () => host.holds(pairing)
      let renderRevision = 0
      /** What `page.wait` calls wait on: each gate opens on the first render past its own `after`. */
      const pending = new Set<{ readonly after: number; readonly gate: Deferred.Deferred<void> }>()
      /**
       * The render revision: every Model change — a page action, a server push, a kernel answer — counts once. The
       * watcher below calls this on each frame, and a dispatch calls it before answering, so an answer's render
       * revision already includes the update it caused and `page.wait` can catch what lands later.
       */
      let seen = host.model()
      const note = Effect.gen(function* () {
        const now = host.model()
        if (now === seen) return
        seen = now
        renderRevision += 1
        yield* Effect.forEach([...pending], entry => (renderRevision > entry.after ? Deferred.succeed(entry.gate, undefined) : Effect.void), {
          discard: true,
        })
      })
      /**
       * `page.wait`: resolves on the render past `after`, or when Effect's bounded clock passes with none. The
       * gate and the bound are Effect's own, so a canceled pairing cancels the wait.
       */
      const wait = (input: { readonly after: number; readonly timeoutMs: number }) =>
        // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the page controller answers the WebMCP draft's Promise callback, the browser boundary where the program must run
        Effect.runPromise(
          Effect.gen(function* () {
            if (renderRevision > input.after) return { waited: true, renderRevision }
            const gate = yield* Deferred.make<void>()
            const entry = { after: input.after, gate }
            pending.add(entry)
            yield* Deferred.await(gate).pipe(
              Effect.timeoutOption(Duration.millis(input.timeoutMs)),
              Effect.ensuring(Effect.sync(() => void pending.delete(entry))),
            )

            return { waited: renderRevision > input.after, renderRevision }
          }),
        )
      const dispatch = (messages: ReadonlyArray<Message>) =>
        Effect.suspend(() => {
          if (!current()) return Effect.void
          const before = host.model()
          return Queue.offerAll(dispatched, messages).pipe(Effect.andThen(applied({ model: host.model, before })), Effect.andThen(note))
        })
      /** What the tab registers, built with the controller on the first agent request and kept for the pairing. */
      const tools = yield* Effect.cached(
        Effect.map(host.controller(dispatch), controller => {
          const state = () => controller.state(renderRevision)
          /** The page as a controller: an agent's `page.<name>` call and a person's click take the same path through it. */
          const page: PageCall<Message> = { dispatch, state, command: controller.run }
          const reads = { document: () => globalThis.document, state, renderRevision: () => renderRevision, wait }
          /**
           * The page's tools as they stand now: `page.state`, then every shell action and plugin page command an agent may
           * run (a typed command, called through the controller), then the layout's own actions, which run their Messages.
           */
          const inspect = client.inspect
          const actionTools = () => [
            WebMcpBridge.stateTool(page.state),
            ...(inspect === undefined ? [] : [WebMcpBridge.syncTool(inspect)]),
            ...controller.actions().map(action => {
              const command = action.command
              return WebMcpBridge.pageTool(command === undefined ? { action, page } : { action, page, command })
            }),
          ]
          const pageReads = PageReads.readTools(reads)
          // Point at UI: waits on the person's click, so a page action (the click is their consent), not a read.
          const pick = PagePick.tool(reads)
          /** Page actions and `page.state` under the page actions policy, the reads under their own. */
          return (access: { readonly pageActions: boolean; readonly reads: boolean }) => [
            ...(access.pageActions ? [...actionTools(), pick] : []),
            ...(access.reads ? pageReads : []),
          ]
        }),
      )
      const refusal = (message: string): TabResult => ({ _tag: 'Refused', message })
      const run = (dispatch: TabDispatch): Effect.Effect<TabResult, unknown> =>
        Effect.gen(function* () {
          if (!current()) return refusal('The browser session changed or the user revoked pairing.')
          const access = yield* client.invoke(webmcpPage, { origin })
          if (!current() || !access.allowed) return refusal('Pairing is no longer authorized. Pair the tab again.')
          if (dispatch._tag === 'Check') return access.operations ? { _tag: 'Checked' } : refusal('Kernel operations are off for this tab.')
          if (dispatch._tag === 'List') {
            const view = [...new Set(host.openKinds())]
            const listed = access.operations ? (yield* client.invoke(toolsSurface, { channel: 'webmcp', surface: access.surface, view })).tools : []
            const local = (yield* tools)(access)
            const catalog = listed.map(tool =>
              WebMcpBridge.operationTool({ tool, kernel: { invoke: () => Effect.die('Diagnostic WebMCP callbacks cannot invoke the kernel') } }),
            )
            if (diagnostics !== undefined) yield* diagnostics.sync([...local, ...catalog])
            return {
              _tag: 'Listed',
              tools: [...local, ...catalog]
                .slice(0, 512)
                .map(summarize)
                .filter(tool => JSON.stringify(tool).length < 16_384),
            }
          }
          if (!access.pageActions && !access.reads) return refusal('Page actions and page reads are off for this tab.')
          const tool = (yield* tools)(access).find(tool => tool.name === dispatch.tool)
          if (tool === undefined) return refusal('This action is not available to automation. Use its in-page control, or list the paired tools again.')
          const answer = yield* Effect.promise(() => tool.execute(dispatch.input))

          if (!current()) return refusal('Pairing ended while the page was responding.')
          const text = answer.content.map(part => part.text).join('\n')
          if (answer.isError === true) return refusal(text.slice(0, 2048))
          if (text.length > 65_536) return refusal('The page output exceeds the WebMCP response limit.')
          if (answer.structuredContent === undefined) return { _tag: 'Called', text }
          return { _tag: 'Called', text, structuredContent: answer.structuredContent }
        })
      const answer = (ticket: string) =>
        Effect.gen(function* () {
          const claim = yield* client.invoke(webmcpTab, { _tag: 'Claim', pairing, ticket })
          if (claim._tag !== 'Claimed') return
          const result = yield* run(claim.dispatch)
          yield* client.invoke(webmcpTab, { _tag: 'Finish', pairing, ticket, result })
        })
      // The follow is the pairing's heartbeat: while it is open the server holds the pairing and pushes each request, so
      // an idle tab sends nothing. It ends when the pairing is revoked or abandoned, and the strip then says so.
      const work = client.stream(webmcpOffers, { pairing }).pipe(
        Stream.mapEffect(offer => answer(offer.ticket)),
        Stream.drain,
        Stream.concat(Stream.make(host.ended('Tab pairing ended. Pair again to reconnect.'))),
      )
      /** The render clock: a Model change bumps the render revision whether a page action, a server push or a reply caused it. */
      const watchRenders = Effect.forever(nextFrame().pipe(Effect.andThen(note), Effect.ignore))
      return Stream.concat(
        Stream.make(host.paired({ id: pairing, origin, participant: opened.participant })),
        // The follow ending ends the pairing: the render clock and the dispatches stop with it.
        Stream.merge(Stream.merge(Stream.fromQueue(dispatched), Stream.fromEffect(watchRenders).pipe(Stream.drain)), work, { haltStrategy: 'right' }),
      )
    }).pipe(Effect.catch(() => Effect.succeed(Stream.make(host.ended('Could not pair this tab. Check WebMCP permissions and try again.'))))),
  ).pipe(Stream.catch(() => Stream.make(host.ended('Tab pairing ended. Pair again to reconnect.'))))
