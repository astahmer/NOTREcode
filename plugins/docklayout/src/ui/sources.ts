import { Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design'
import { defineOperation } from '@notrecode/kernel/operation'
import { type IslandModule, IslandParams } from '@notrecode/web-plugin'
import type { FrameState, FrameStateAt } from '@notrecode/web-plugin/frame-state'
import type { PageStatePort } from '@notrecode/web-plugin/sandboxed-page'
import type { PluginModuleEffectUi } from '@notrecode/web-plugin/module'
import { PluginUrl } from '@notrecode/web-plugin/url'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import type { DialogBusy, DialogDecision, DialogHost, DialogRequest } from '@notrecode/ui-control/dialog'
import { Effect, Layer, Match, Option, Queue, Schema, type Scope, Stream, Struct } from 'effect'
import { settingControls } from '@notrecode/runtime-contracts/setting-controls'
import { type UiContribution, uiModule, UiModuleUnavailable, type UiSource } from '@notrecode/runtime-contracts/ui'
import type { Invoke } from '../store.ts'
import { type Body, type PanelKind, type Registry, type SlotItem, settingsSectionSlot } from './body.ts'
import { decodeFrameRequest, encodeFrameReply, type FrameReply, type FrameTheme } from './frame-protocol.ts'

/**
 * How plugin UI reaches the layout (`plans/30-effect-ui.md` §6): a `Module` is read with `ui.module` and imported, an `Island` comes from
 * the page's generated loader, and a `Frame` is a sandboxed iframe that reaches the kernel only through `postMessage`.
 * Every one becomes a `Body` the layout draws as a child component; a slot item's `Command` loads nothing and stays data.
 */

/** What `api.toast` shows: one line the page keeps on screen for a few seconds (one toast at a time). */
interface PluginToastInput {
  readonly message: string
}

/**
 * The page has no dialog to ask in (an older page, or a host that gave the bridge none). Recovery: update the web app.
 */
export class DialogUnavailable extends Schema.TaggedError<DialogUnavailable>()('DialogUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A question as a plugin writes it: the page fills in `plugin` with the asking plugin's own id. */
type PluginQuestion = Omit<DialogRequest, 'plugin'>

/** What a plugin asks a person with: the page dialog, in its own plugin's name (never one it names itself). */
interface PluginDialogApi {
  readonly ask: (request: PluginQuestion) => Effect.Effect<DialogDecision, DialogBusy | DialogUnavailable>
  readonly confirm: (input: {
    readonly title: string
    readonly body?: string
    readonly confirmLabel: string
    readonly tone: 'primary' | 'danger'
    readonly decidedBy?: DialogRequest['decidedBy']
  }) => Effect.Effect<boolean, DialogBusy | DialogUnavailable>
}

const unavailable = Effect.fail(
  new DialogUnavailable({ message: 'this page has no dialog for plugins to ask in', hint: 'Update the web app, then reload the page.' }),
)

/** The page reaches the kernel without a transport that streams (an older page, or a host that gave the bridge none). */
export class StreamUnavailable extends Schema.TaggedError<StreamUnavailable>()('StreamUnavailable', {
  operation: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The dialog API bound to one plugin: `plugin` is the entry's, whatever the module or frame put in the request. */
const dialogApi = (plugin: string, dialogs: DialogHost | undefined): PluginDialogApi => ({
  ask: request => (dialogs === undefined ? unavailable : dialogs.ask({ ...request, plugin })),
  confirm: input => (dialogs === undefined ? unavailable : dialogs.confirm({ ...input, plugin })),
})

/**
 * The `Stream` combinators a module follows a subscription with. A curated set rather than the namespace: handing over
 * the whole module keeps every export in the page's first load (measured +13.6 kB gzip), while these few are ones the
 * shell's own code loads anyway. `api.Schema` is whole, so it comes with the module's namespaces, from a file of its own.
 */
const moduleStream = {
  map: Stream.map,
  filter: Stream.filter,
  mapEffect: Stream.mapEffect,
  catch: Stream.catch,
  unwrap: Stream.unwrap,
  make: Stream.make,
  empty: Stream.empty,
} satisfies Partial<typeof Stream>

/** What every plugin UI module's factory and frame call reaches the kernel with. */
export interface PluginSharedApi {
  readonly Effect: typeof Effect
  readonly Option: typeof Option
  /** Calls a kernel operation by id; the server decodes the input and checks exposure and grants as for any client. */
  readonly invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json, unknown>
  readonly Stream: typeof moduleStream
  /**
   * Follows a kernel subscription by id: each element as the server encoded it, decoded as JSON on the page's own stream
   * channel (resumed across reconnects, shared with identical followers). A body follows it from a subscription and
   * decodes each element with its own Schema; it ends when the subscription is dropped.
   */
  readonly stream: (operation: string, input: Schema.Json) => Stream.Stream<Schema.Json, unknown>
  /** Says something happened, without opening a panel: the shell's one toast (`role=status`, five seconds). */
  readonly toast: (input: PluginToastInput) => void
  /** Asks a person a question in the page dialog, as this plugin (`api.dialog.confirm` for a yes/no). */
  readonly dialog: PluginDialogApi
}

/** What a `Module` body receives: the shared API and the Effect UI namespaces it draws with. */
type PluginUiApi = PluginSharedApi & PluginModuleEffectUi

/** The page's half of the plugin UI API: Effect UI's namespaces for a module, loaded on first use. */
export interface PluginEffectUi {
  readonly load: () => Promise<PluginModuleEffectUi>
}

/** A call by operation id with encoded JSON: what plugin code holding no contract module uses. */
type InvokeById = (operation: string, input: Schema.Json) => Effect.Effect<unknown, unknown>

/** A subscription by operation id with encoded JSON: the transport's stream of a contract it does not hold. */
type StreamById = (operation: string, input: Schema.Json) => Stream.Stream<unknown, unknown>

const decodeJson = Schema.decodeUnknownEffect(Schema.Json)

/**
 * A kernel call by operation id. Over a transport pass its `invokeById` (the server decodes and checks the call); an
 * in-process kernel can take a Json-typed stand-in contract, which a remote server would refuse as drifted.
 */
const invokeById = (invoke: Invoke, byId?: InvokeById) => (operation: string, input: Schema.Json) =>
  byId === undefined
    ? invoke(defineOperation({ id: operation, kind: 'query', input: Schema.Json, output: Schema.Json }), input)
    : Effect.flatMap(byId(operation, input), decodeJson)

/** A subscription by operation id, decoded as JSON; a page that gave no `streamById` refuses it naming the update. */
const streamById = (byId?: StreamById) => (operation: string, input: Schema.Json) =>
  byId === undefined
    ? Stream.fail(new StreamUnavailable({ operation, message: `this page cannot follow ${operation}`, hint: 'Update the web app, then reload the page.' }))
    : byId(operation, input).pipe(Stream.mapEffect(element => decodeJson(element)))

const sharedApi = (options: {
  readonly invoke: Invoke
  readonly invokeById?: InvokeById
  readonly streamById?: StreamById | undefined
  readonly toast?: (input: PluginToastInput) => void
  /** The plugin this API answers for: its dialog questions carry this id. */
  readonly plugin: string
  readonly dialogs?: DialogHost | undefined
}): PluginSharedApi => ({
  Effect,
  Option,
  invoke: invokeById(options.invoke, options.invokeById),
  Stream: moduleStream,
  stream: streamById(options.streamById),
  toast: options.toast ?? (() => undefined),
  dialog: dialogApi(options.plugin, options.dialogs),
})

/**
 * What a module answers with: an Effect UI component and the events it emits. A module imported from a `data:` URL
 * holds no service tag of its own, so the only one it can ask for is the page's `IslandParams` (`api.params`).
 */
const isIslandModule = (value: unknown): value is IslandModule<unknown, IslandParams> =>
  typeof value === 'object' &&
  value !== null &&
  'component' in value &&
  'events' in value &&
  typeof value.component === 'function' &&
  Schema.isSchema(value.events)

const toBase64 = (text: string) => {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const pageSearch = () => (typeof globalThis.location === 'undefined' ? '' : globalThis.location.search)

/**
 * An island as a body. The URL parameters it declares (`IslandModule.urlParams`) are read once, as it loads, under its
 * plugin's names (`p.<plugin>.<name>`, never the panel kind's id), and reach it through `IslandParams` under its panel params, which win.
 */
const islandBody = <R>(options: {
  readonly plugin: string
  readonly island: IslandModule<unknown, R>
  readonly search: () => string
}): Body<R | IslandParams> => {
  const declared = options.island.urlParams
  if (declared === undefined) return { component: options.island.component, events: options.island.events }
  const carried = PluginUrl.read({ plugin: options.plugin, params: declared, search: options.search() })
  const withUrl = Layer.effect(
    IslandParams,
    Effect.gen(function* () {
      const params = yield* IslandParams

      return IslandParams.of({ ...carried, ...params })
    }),
  )
  return { component: options.island.component.pipe(Component.provide([withUrl])), events: options.island.events }
}

/** Why a module's default export gave no body, and what its author changes. */
const moduleRefusal = (options: { readonly plugin: string; readonly name: string }) =>
  `The plugin ${options.plugin}'s UI module ${options.name} did not load: its default export must be a function that returns { component, events } (an Effect UI component and its events schema), see docs/guide/plugin-author.md §4b; then rebuild the plugin.`

/** Imports a plugin module from its source text: its default export's `{ component, events }` is the body. */
const importModuleBody = async (options: {
  readonly source: string
  readonly plugin: string
  readonly name: string
  readonly api: PluginUiApi
}): Promise<Body<IslandParams>> => {
  const module: unknown = await import(/* @vite-ignore */ `data:text/javascript;base64,${toBase64(options.source)}`)
  if (typeof module !== 'object' || module === null || !('default' in module) || typeof module.default !== 'function')
    throw new UiModuleUnavailable({
      message: `${options.name} has no default export`,
      hint: 'Export a default function that takes the plugin UI API and returns { component, events }, then rebuild the plugin.',
    })
  const refusal = moduleRefusal(options)
  try {
    const answer: unknown = module.default(options.api)
    if (isIslandModule(answer)) return answer
  } catch (cause) {
    throw new Error(refusal, { cause })
  }
  throw new Error(refusal)
}

/** The page's one `<style>` per prebuilt island stylesheet, replaced when a new build of the island loads. */
const adoptIslandStyle = (name: string, sheet: string) => {
  if (typeof document === 'undefined') return
  const found = Array.from(document.head.querySelectorAll('style[data-notre-island-style]')).find(node => node.getAttribute('data-notre-island-style') === name)
  const node = found ?? document.head.appendChild(document.createElement('style'))
  node.setAttribute('data-notre-island-style', name)
  if (node.textContent !== sheet) node.textContent = sheet
}

/**
 * Imports a prebuilt island from its source text (`Island.path`): built with `@notrecode/web/island-build`, it reads the
 * page's lent modules at load time, and its default export is an `IslandModule`, like a bundled island's.
 */
const importPrebuiltIsland = async <R>(options: {
  readonly plugin: string
  readonly name: string
  readonly source: string
  readonly style: string | undefined
}): Promise<IslandModule<unknown, R | IslandParams>> => {
  if (options.style !== undefined) adoptIslandStyle(options.name, options.style)
  const module: unknown = await import(/* @vite-ignore */ `data:text/javascript;base64,${toBase64(options.source)}`)
  const island = typeof module === 'object' && module !== null && 'default' in module ? module.default : undefined
  if (isIslandModule(island)) return island
  throw new UiModuleUnavailable({
    message: `the island ${options.name} of plugin ${options.plugin} has no default export { component, events }`,
    hint: "Default-export the island module (an Effect UI component and its events schema), rebuild it with the plugin's island build, then reload the panel.",
  })
}

/** Whether a frame may call `operation`: an exact id or a `prefix.*` grant. */
const granted = (allowed: ReadonlyArray<string>, operation: string) =>
  allowed.some(grant => grant === operation || (grant.endsWith('.*') && operation.startsWith(grant.slice(0, -1))))

/**
 * What each plugin's sandboxed frame may call: the operations it serves plus the cross-plugin ones it declared
 * (`plugins.list` → `exposes` and `calls`). A plugin that only serves its own operations grants nothing extra.
 */
const grantTable = (plugins: ReadonlyArray<{ readonly id: string; readonly exposes: ReadonlyArray<string>; readonly calls: ReadonlyArray<string> }>) =>
  Object.fromEntries(plugins.map(plugin => [plugin.id, [...new Set([...plugin.exposes, ...plugin.calls])]]))

let tokenNames: ReadonlyArray<string> | undefined

/** Every `--notre-*` custom property the page's stylesheets declare (the plugin styling contract), read once. */
const declaredTokens = (): ReadonlyArray<string> => {
  if (tokenNames !== undefined) return tokenNames
  const names = new Set<string>()
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule) for (const name of Array.from(rule.style)) if (name.startsWith('--notre-')) names.add(name)
      if (rule instanceof CSSGroupingRule) walk(rule.cssRules)
    }
  }
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      walk(sheet.cssRules)
    } catch {
      // A cross-origin sheet cannot be read; the page's own tokens are in its own sheet.
    }
  }
  tokenNames = [...names].sort()
  return tokenNames
}

/**
 * The page's design tokens as they resolve now, in the shape `FrameTheme` describes: the scheme and theme are the page's
 * own when it picked them (`data-scheme`, `data-theme` on `<html>`), else the system's. Sent with `notre.init` and again as
 * `notre.theme` whenever either changes.
 */
const pageTheme = (): FrameTheme => {
  const root = document.documentElement
  const style = getComputedStyle(root)
  const tokens = Object.fromEntries(declaredTokens().map(name => [name, style.getPropertyValue(name).trim()]))
  const scheme = root.dataset['scheme'] ?? (globalThis.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  return { scheme, name: root.dataset['theme'] ?? 'default', tokens }
}

const describe = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)

/** The frame route's URL for one plugin file (`ui/tasks.html` -> `/ui/frame/task-collab/tasks.html`), segment-encoded. */
const frameSrc = (plugin: string, path: string): string =>
  `/ui/frame/${encodeURIComponent(plugin)}/${path
    .replace(/^ui\//u, '')
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')}`

/** The frame fills its slot like any view; its page draws its own content. */
// A panel's frame fills its pane (owner round 28: the Operations list stopped at 420 px and the rest of the pane stayed
// blank); the frame scrolls its own document. Elsewhere it keeps its 420 px floor.
const frameClass = css.class({
  display: 'block',
  width: '100%',
  minHeight: '420px',
  border: '0',
  colorScheme: 'normal',
  // Until it is loaded and themed (`data-wb-frame-ready`), the pane's own background shows through.
  visibility: 'hidden',
  '&[data-wb-frame-ready]': { visibility: 'visible' },
  '[data-wb-body] &': { position: 'absolute', inset: 0, height: '100%', minHeight: 0 },
})

/** A frame that shares its values: the frame above, the one line about them below, filling the pane together. */
const sharedClass = css.class({
  display: 'flex',
  flexDirection: 'column',
  minHeight: '420px',
  '[data-wb-body] &': { position: 'absolute', inset: 0, minHeight: 0 },
})
const sharedFrameClass = css.class({
  display: 'block',
  flex: '1 1 auto',
  width: '100%',
  minHeight: 0,
  border: '0',
  colorScheme: 'normal',
  visibility: 'hidden',
  '&[data-wb-frame-ready]': { visibility: 'visible' },
})
const noticeClass = css.class({ margin: 0, paddingBlock: 0.5, paddingInline: 1, fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' })

/** A frame's `notre.state` messages: answered by the shared panel's port, never by the frame's other requests. */
const decodeTyped = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }))
const stateMessageType = (event: MessageEvent) =>
  Option.filter(
    Option.map(decodeTyped(event.data), message => message.type),
    type => type.startsWith('notre.state-'),
  )

/** The operations a frame never calls itself: it changes shared values only through the panel its source declares. */
const sharedPanelsOperation = (operation: string) => operation.startsWith('sharedPanels.')

const OpenRequest = { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String), beside: Schema.optionalKey(Schema.Boolean) }
const FrameMessage = UiSchema.TaggedEnum({ AskedOpen: OpenRequest, Noticed: { notice: Schema.NullOr(Schema.String) } })
/** The island event the layout already opens a panel for (`IslandEvents.OpenPanel`). */
const FrameEvents = UiSchema.TaggedEnum({ OpenPanel: OpenRequest })

/** A frame source's `url` declaration: each field's allowed words, the first its default. */
type FrameUrlDeclaration = Readonly<Record<string, readonly [string, ...Array<string>]>>

/**
 * A frame's declared view state as the page keeps it: the panel's `PanelUrl` under the frame's plugin, and the Schema a
 * `notre.url` request's values must pass (only declared fields, only their words; any other field refuses the request).
 */
const frameUrl = (plugin: string, declared: FrameUrlDeclaration) => {
  const words = Object.entries(declared)
  const url = PanelUrl.make({
    plugin,
    fields: Object.fromEntries(words.map(([name, allowed]) => [name, Schema.Literals(allowed)])),
    defaults: Object.fromEntries(words.map(([name, allowed]) => [name, allowed[0]])),
  })
  const decode = Schema.decodeUnknownOption(
    Schema.Struct(Object.fromEntries(words.map(([name, allowed]) => [name, Schema.optionalKey(Schema.Literals(allowed))]))),
    {
      onExcessProperty: 'error',
    },
  )
  return { url, decode }
}

/**
 * A sandboxed iframe has an opaque origin (`allow-scripts` without `allow-same-origin`): its messages say `null`. A
 * message from this panel's own frame window with any other origin is the frame navigated away, and is not its own.
 */
const sandboxOrigin = 'null'

const stateUnavailable = 'Changes here are not saved: this page cannot keep a plugin panel’s values. Update the web app.'

/**
 * A sandboxed iframe as a body. The frame gets `{ type: 'notre.init', input, theme }` once loaded (its input is the
 * panel's params or the slot's input) and answers its own `notre.invoke` requests with `notre.result`; a call outside its
 * grants is refused in the page, before any network. A source declaring `url` gets that panel's view values with
 * `notre.init` (and again on Back or Forward, as `notre.url`), and its `notre.url` requests keep them in the address bar.
 */
const frameBody = (options: {
  readonly src: string
  readonly title: string
  readonly allowed: ReadonlyArray<string>
  readonly invoke: Invoke
  readonly invokeById?: InvokeById | undefined
  /** The plugin the frame belongs to: its questions are asked in this plugin's name. */
  readonly plugin: string
  readonly dialogs?: DialogHost | undefined
  readonly url?: FrameUrlDeclaration | undefined
  /** The source's `shared`: the frame keeps its values in this kind's panel of its thread, through `notre.state`. */
  readonly shared?: { readonly kind: string; readonly id?: string | undefined } | undefined
  /** Opens that panel (the shell's `openFrameState`); absent, a shared frame keeps nothing and its line says so. */
  readonly frameState?: ((at: FrameStateAt) => Effect.Effect<FrameState, never, Scope.Scope>) | undefined
}): Body<IslandParams> => {
  const call = invokeById(options.invoke, options.invokeById)
  const dialog = dialogApi(options.plugin, options.dialogs)
  const kept = options.url === undefined ? undefined : frameUrl(options.plugin, options.url)
  const Bridge = Mount.makeStream('LayoutFrameBridge', { args: {} }, (frame: HTMLIFrameElement) =>
    Stream.callback<typeof FrameMessage.Type, never, IslandParams>(queue =>
      Effect.gen(function* () {
        const input = yield* IslandParams
        // The mount's own services, so a call the frame made runs where the page mounts its views (its tracer, its
        // clock) rather than on the default runtime a bare `runFork` would use.
        const services = yield* Effect.context<never>()
        const reply = (data: FrameReply) => frame.contentWindow?.postMessage(encodeFrameReply(data), '*')
        const thread = input['threadId'] === undefined || input['threadId'] === '' ? undefined : input['threadId']
        const shared = options.shared
        // Named by the declaration and the panel's params alone: what the frame sends never chooses a thread or a panel.
        const state: FrameState | undefined =
          shared === undefined
            ? undefined
            : options.frameState === undefined
              ? {
                  port: { attach: () => ({ receive: () => undefined, detach: () => undefined }), withoutScripts: () => undefined },
                  notice: Stream.succeed(stateUnavailable),
                }
              : yield* options.frameState({
                  thread,
                  kind: shared.kind,
                  id: shared.id === undefined ? shared.kind : (input[shared.id] ?? ''),
                  plugin: options.plugin,
                })
        if (state !== undefined)
          yield* state.notice.pipe(
            Stream.runForEach(notice => Effect.sync(() => Queue.offerUnsafe(queue, FrameMessage.Noticed({ notice })))),
            Effect.forkScoped,
          )
        // The frame's one attachment; a frame that loads again says `state-on` again and starts over.
        let attached: ReturnType<PageStatePort['attach']> | undefined
        yield* Effect.addFinalizer(() => Effect.sync(() => attached?.detach()))
        // What a reload or a link left for this panel, read (and claimed from a panel-less link) as it opens.
        let values: Readonly<Record<string, string>> | undefined = kept === undefined ? undefined : yield* kept.url.open
        const init = (): FrameReply =>
          values === undefined ? { type: 'notre.init', input, theme: pageTheme() } : { type: 'notre.init', input, theme: pageTheme(), url: values }
        if (kept !== undefined)
          yield* kept.url.changes.pipe(
            Stream.runForEach(next =>
              Effect.sync(() => {
                values = next
                reply({ type: 'notre.url', values: next })
              }),
            ),
            Effect.forkScoped,
          )
        // Shown two frames after the theme went out: the frame's message handler repaints it with the page's tokens first.
        const ready = () => frame.setAttribute('data-wb-frame-ready', '')
        let reveal = 0
        const shown = () => {
          reveal = requestAnimationFrame(() => {
            reveal = requestAnimationFrame(ready)
          })
        }
        const onMessage = (event: MessageEvent) => {
          if (event.source !== frame.contentWindow) return
          const stateType = stateMessageType(event)
          if (Option.isSome(stateType)) {
            if (state === undefined || event.origin !== sandboxOrigin) return
            if (stateType.value === 'notre.state-on') {
              attached?.detach()
              attached = state.port.attach(values => frame.contentWindow?.postMessage(values, '*'))
            }
            attached?.receive(event.data)
            return
          }
          const message = decodeFrameRequest(event.data)
          if (Option.isNone(message)) return
          // A frame that loaded before this listener asks for its input instead of waiting for a load event.
          if (message.value.type === 'notre.ready') {
            reply(init())
            return shown()
          }
          if (message.value.type === 'notre.url') {
            const asked = kept === undefined || event.origin !== sandboxOrigin ? Option.none() : kept.decode(message.value.values)
            if (kept === undefined || Option.isNone(asked)) return
            // The values a later `notre.ready` hands back are the address bar's, read after the write.
            Effect.runForkWith(services)(
              kept.url.write(asked.value, 'push').pipe(
                Effect.andThen(kept.url.read),
                Effect.map(next => {
                  values = next
                }),
              ),
            )
            return
          }
          // A question needs no operation grant: it runs nothing, and the answer is a person's (or the host's refusal).
          if (message.value.type === 'notre.ask') {
            const { id, request } = message.value
            const { plugin: _named, ...question } = request
            Effect.runForkWith(services)(
              dialog.ask(question).pipe(
                Effect.match({
                  onSuccess: decision => reply({ type: 'notre.answer', id, decision }),
                  onFailure: error => reply({ type: 'notre.answer', id, error: { _tag: error._tag, message: error.message, hint: error.hint } }),
                }),
              ),
            )
            return
          }
          if (message.value.type === 'notre.open') {
            const { type: _type, ...request } = message.value
            // A shared frame opens panels of its own thread only: one naming another is dropped, one naming none gets it.
            if (shared !== undefined) {
              const named = request.params['threadId']
              if (named !== undefined && named !== thread) return
              if (thread !== undefined) {
                Queue.offerUnsafe(queue, FrameMessage.AskedOpen({ ...request, params: { ...request.params, threadId: thread } }))
                return
              }
            }
            Queue.offerUnsafe(queue, FrameMessage.AskedOpen(request))
            return
          }
          const { id, operation } = message.value
          if (sharedPanelsOperation(operation)) {
            reply({
              type: 'notre.result',
              id,
              ok: false,
              error: {
                message: `${operation} is not called from a plugin's frame`,
                hint: 'Declare `shared` on the frame source and keep the values with notre.state; the page saves them in that panel.',
              },
            })
            return
          }
          if (!granted(options.allowed, operation)) {
            reply({
              type: 'notre.result',
              id,
              ok: false,
              error: {
                message: `${operation} is not granted to this panel`,
                hint: 'Grant the operation to the plugin in its settings, or ask the plugin author to request it.',
              },
            })
            return
          }
          // The DOM callback is the boundary: the call leaves Effect here, on the services the mount runs with.
          Effect.runForkWith(services)(
            call(operation, message.value.input).pipe(
              Effect.match({
                onSuccess: output => reply({ type: 'notre.result', id, ok: true, output }),
                onFailure: error => reply({ type: 'notre.result', id, ok: false, error: { message: describe(error) } }),
              }),
            ),
          )
        }
        const onLoad = () => {
          reply(init())
          shown()
        }
        const scheme = globalThis.matchMedia('(prefers-color-scheme: dark)')
        const onScheme = () => reply({ type: 'notre.theme', theme: pageTheme() })
        // The shell repaints by setting `data-scheme` / `data-theme`: the frame follows once the page has.
        const painted = new MutationObserver(onScheme)
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            window.addEventListener('message', onMessage)
            frame.addEventListener('load', onLoad)
            scheme.addEventListener('change', onScheme)
            painted.observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme', 'data-theme'] })
          }),
          () =>
            Effect.sync(() => {
              window.removeEventListener('message', onMessage)
              frame.removeEventListener('load', onLoad)
              scheme.removeEventListener('change', onScheme)
              painted.disconnect()
              cancelAnimationFrame(reveal)
            }),
        )
        // A frame can finish loading before the mount runs: send the input now too (a frame still loading drops it), and
        // show it after a second all the same, since neither its load nor its `notre.ready` reached this listener then.
        reply(init())
        yield* Effect.sleep('1 second').pipe(Effect.andThen(Effect.sync(ready)), Effect.forkScoped)
        return yield* Effect.never
      }),
    ),
  )
  const component = Html.component({ name: 'LayoutFrame', model: Schema.NullOr(Schema.String), message: FrameMessage, events: FrameEvents }).make({
    init: () => null,
    update: {
      AskedOpen: ($, request) => $.emit(FrameEvents.OpenPanel(request)),
      Noticed: ($, { notice }) => $.set(notice),
    },
    view: (h, notice) => {
      const iframe = h.iframe
        .attr('sandbox', 'allow-scripts')
        .attr('src', options.src)
        .attr('aria-label', options.title)
        .attr('data-wb-frame', options.title)
        .class(options.shared === undefined ? frameClass : sharedFrameClass)
        .onMount(Bridge({}))
      if (options.shared === undefined) return iframe
      // The host draws the line, as text: a frame cannot write into it, nor hide it.
      return h.div
        .class(sharedClass)
        .attr('data-wb-frame-shared', options.shared.kind)
        .children(iframe, notice !== null && h.p.class(noticeClass).attr('role', 'status').attr('data-wb-frame-notice', '').children(notice))
    },
  })
  return { component, events: FrameEvents }
}

/**
 * Registers what `ui.contributions` listed: each entry's body loads on first show, from a plugin module, an island or a
 * sandboxed frame. Returns a function that unregisters them all (a plugin was disabled).
 */
const registerContributions = <R>(options: {
  readonly registry: Registry<R | IslandParams>
  readonly entries: ReadonlyArray<UiContribution>
  /** The plugin components the page bundles (its generated loader), by module specifier. */
  readonly island?: (entry: {
    readonly id: string
    readonly module: string
    readonly panel: boolean
    /** The slot a slot item is drawn in; a panel kind has none. */
    readonly slot?: string | undefined
    /** The slot item's own `folds` and `asks`: whether its reads may wait for the thread's messages. */
    readonly folds?: boolean | undefined
    readonly asks?: boolean | undefined
    /** A prebuilt island already imported from the plugin's folder (`Island.path`); absent, the page's bundle answers. */
    readonly prebuilt?: IslandModule<unknown, R | IslandParams> | undefined
  }) => Promise<IslandModule<unknown, R | IslandParams>>
  /**
   * Lends the page's own modules to a prebuilt island (`@notrecode/web-plugin/shared-modules`): resolves once
   * `globalThis.__notrecodeWebApi` answers them. Absent, a prebuilt island is refused, naming the update.
   */
  readonly lend?: () => Promise<void>
  /** Effect UI's namespaces; absent on a page without them. */
  readonly effectUi?: PluginEffectUi
  readonly invoke: Invoke
  /** Calls by id over the transport, for plugin modules and frames (see `invokeById`). */
  readonly invokeById?: InvokeById
  /** Subscriptions by id over the transport, for plugin modules (`api.stream`); absent refuses `StreamUnavailable`. */
  readonly streamById?: StreamById | undefined
  /** The mask class drawing an entry's `icon` (the shell's `iconMasks`); omitted draws none. */
  readonly icons?: (name: string) => string | undefined
  /** Operation grants per plugin, for frames (`grantTable` over `plugins.list`). Default: none. */
  readonly grants?: Readonly<Record<string, ReadonlyArray<string>>>
  /** Where `api.toast` goes (the page's one toast); a page without a toast sink drops it. */
  readonly toast?: (input: PluginToastInput) => void
  /** The page's address bar query, for the URL parameters an island declares. Default `location.search`. */
  readonly search?: () => string
  /** The page dialog plugin modules and frames ask through (`api.dialog`, `notre.ask`); absent refuses `DialogUnavailable`. */
  readonly dialogs?: DialogHost
  /** Opens the shared panel a frame source declares (`shared`); absent, such a frame keeps nothing and says so. */
  readonly frameState?: ((at: FrameStateAt) => Effect.Effect<FrameState, never, Scope.Scope>) | undefined
}): (() => void) => {
  const search = options.search ?? pageSearch
  const read = (plugin: string, path: string) =>
    // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the registry's loaders are Promises: the kernel call leaves Effect here.
    Effect.runPromise(options.invoke(uiModule, { plugin, path }).pipe(Effect.map(file => file.source)))
  const loader = (entry: Extract<UiContribution, { readonly _tag: 'PanelKind' | 'SlotItem' }>, source: UiSource) => (): Promise<Body<R | IslandParams>> => {
    return Match.typeTags<UiSource, Promise<Body<R | IslandParams>>>()({
      Island: source => {
        const host = options.island
        if (host === undefined) return Promise.reject(new Error(`this page cannot host island ${source.module}; update the web app`))
        const request = {
          id: entry.id,
          module: source.module,
          panel: entry._tag === 'PanelKind',
          ...(entry._tag === 'SlotItem' ? { slot: entry.slot, folds: entry.folds, asks: entry.asks } : {}),
        }
        const { path, style } = source
        if (path === undefined) return host(request).then(module => islandBody({ plugin: entry.plugin, island: module, search }))
        const lend = options.lend
        if (lend === undefined) return Promise.reject(new Error(`this page cannot host the prebuilt island ${entry.plugin}/${path}; update the web app`))
        return Promise.all([read(entry.plugin, path), style === undefined ? Promise.resolve(undefined) : read(entry.plugin, style), lend()])
          .then(([code, sheet]) => importPrebuiltIsland<R>({ plugin: entry.plugin, name: `${entry.plugin}/${path}`, source: code, style: sheet }))
          .then(prebuilt => host({ ...request, prebuilt }))
          .then(module => islandBody({ plugin: entry.plugin, island: module, search }))
      },
      Module: source => {
        const name = `${entry.plugin}/${source.path}`
        const effectUi = options.effectUi
        // Reading the file on a page without Effect UI would only report it as a broken body: refuse here, naming the
        // entry and the upgrade.
        if (effectUi === undefined) return Promise.reject(new Error(`this page cannot host the module ${name}: update the web app`))
        return Promise.all([read(entry.plugin, source.path), effectUi.load()]).then(([text, namespaces]) =>
          importModuleBody({ source: text, plugin: entry.plugin, name, api: { ...sharedApi({ ...options, plugin: entry.plugin }), ...namespaces } }).then(
            island => islandBody({ plugin: entry.plugin, island, search }),
          ),
        )
      },
      Frame: source => {
        // The document is served from its own route (`/ui/frame/<plugin>/<file>`) with a frame policy: a `srcdoc` frame
        // inherits the page's CSP, which refuses the script every frame needs. Reading it here keeps a missing file an
        // error the panel reports, rather than a blank 404 document.
        return read(entry.plugin, source.path).then(() =>
          frameBody({
            src: frameSrc(entry.plugin, source.path),
            title: entry.title ?? entry.id,
            allowed: options.grants?.[entry.plugin] ?? [],
            invoke: options.invoke,
            invokeById: options.invokeById,
            plugin: entry.plugin,
            dialogs: options.dialogs,
            url: source.url,
            shared: source.shared,
            frameState: options.frameState,
          }),
        )
      },
    })(source)
  }
  const iconOf = (name: string | undefined) => (name === undefined ? undefined : options.icons?.(name))
  /**
   * A registration is the contribution itself: its tag says which one it is and its `source` says where the body loads
   * from, so both are replaced by the loader. Every other field is carried as the contract has it, which is why a field
   * added to `UiContribution` reaches the layout without an edit here.
   */
  const kindOf = (entry: Extract<UiContribution, { readonly _tag: 'PanelKind' }>): PanelKind<R | IslandParams> => {
    const { _tag, source: _source, icon, ...carried } = entry
    const kind: PanelKind<R | IslandParams> = { ...carried, body: loader(entry, entry.source) }
    const mask = iconOf(icon)
    return mask === undefined ? kind : { ...kind, icon: mask }
  }
  const itemOf = (entry: Extract<UiContribution, { readonly _tag: 'SlotItem' }>): SlotItem<R | IslandParams> => {
    const { _tag, source, icon, ...carried } = entry
    // A command item loads nothing: the host draws its control and runs the command it names.
    const item: SlotItem<R | IslandParams> =
      source._tag === 'Command' ? { ...carried, command: { command: source.command, input: source.input } } : { ...carried, body: loader(entry, source) }
    const mask = iconOf(icon)
    return mask === undefined ? item : { ...item, icon: mask }
  }
  const disposers = options.entries.flatMap(entry => {
    if (entry._tag === 'PanelKind') return [options.registry.registerKind(kindOf(entry))]
    if (entry._tag === 'ToolView') return [options.registry.registerToolView(entry)]
    if (entry._tag === 'SlotItem') return [options.registry.registerSlotItem(itemOf(entry))]
    if (entry._tag === 'PageCommand') return [options.registry.registerPageCommand(entry)]
    // The composer's menus read their rows from `ui.contributions` themselves; a sent `/<slash> <words>` finds its command here.
    if (entry._tag === 'ComposerCommand') return [options.registry.registerComposerCommand(entry)]
    if (entry._tag === 'MenuItem') return [options.registry.registerMenuItem(entry)]
    if (entry._tag === 'Walkthrough') return [options.registry.registerWalkthrough(entry)]
    if (entry._tag === 'PathOpener') return [options.registry.registerPathOpener(entry)]
    if (entry._tag === 'CodeBlockAction') return [options.registry.registerCodeBlockAction(entry)]
    if (entry._tag === 'ApprovalView') return [options.registry.registerApprovalView(entry)]
    // A status item ships no code: its chip is the page's one generic island, built from the item's data and loaded with
    // the first item a status bar draws.
    if (entry._tag === 'StatusItem') {
      if (entry.drawnBy !== undefined) return []
      const { _tag, query: _query, label: _label, tone: _tone, command: _command, drawnBy: _drawnBy, rows, id, icon, ...carried } = entry
      const item: SlotItem<R | IslandParams> = {
        ...carried,
        slot: 'statusbar.items',
        id: `${entry.plugin}.${id}`,
        body: () =>
          // An item that lists rows draws them in a popover, a module only such an item loads.
          (rows === undefined
            ? import('@notrecode/web-plugin/status-item').then(module => module.statusItemIsland(entry))
            : import('@notrecode/web-plugin/status-rows').then(module => module.statusRowsIsland({ ...entry, rows }))
          ).then(island => islandBody({ plugin: entry.plugin, island, search })),
      }
      const mask = iconOf(icon)
      return [options.registry.registerSlotItem(mask === undefined ? item : { ...item, icon: mask })]
    }
    if (entry._tag === 'SettingControl')
      return [
        options.registry.registerSlotItem(
          itemOf({
            _tag: 'SlotItem',
            plugin: entry.plugin,
            slot: settingControls.slot(entry.kind),
            id: entry.id,
            title: entry.title ?? entry.id,
            ...Struct.pick(entry, ['before', 'after', 'rank', 'replace', 'requires', 'fallback']),
            source: entry.source,
          }),
        ),
      ]
    if (entry._tag === 'RowKind') return [options.registry.registerRowKind(entry)]
    if (entry._tag === 'SettingsSection') {
      const { _tag, source, ...section } = entry
      // A row that only opens a panel draws nothing in Settings.
      if (source === undefined) return [options.registry.registerSettingsSection(section)]
      const item = itemOf({ _tag: 'SlotItem', plugin: entry.plugin, slot: settingsSectionSlot, id: entry.id, title: entry.title, source })
      return [options.registry.registerSlotItem(item), options.registry.registerSettingsSection(section)]
    }
    return []
  })
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/** What each registry has registered from `ui.contributions`, kept across generations (`syncContributions`). */
const registeredBy = new WeakMap<object, Map<string, () => void>>()

/**
 * What besides the entry itself decides how its body loads: the plugin's version for code loaded from the plugin's folder
 * (a module, a frame, a prebuilt island), which a new version may change, and the grants a frame's calls are filtered by. A
 * bundled Island ships with the page, so neither a version nor the grants moving for another reason (an MCP server added
 * gives mcp a new version and new operations) remounts it and loses its state.
 */
const loadInputs = (input: { readonly entry: UiContribution; readonly version: string; readonly grants: ReadonlyArray<string> }) => {
  const source = 'source' in input.entry ? input.entry.source : undefined
  if (source?._tag === 'Frame') return [input.version, input.grants]
  return source?._tag === 'Module' || (source?._tag === 'Island' && source.path !== undefined) ? [input.version, []] : ['', []]
}

/**
 * Brings `registry` to what `ui.contributions` lists now, keyed by each entry as listed and what its body loads with
 * (`loadInputs`). An entry a generation left as it was keeps its registration, so its drawn island stays mounted: registering
 * every enretry gave each a new body and remounted the rail's bell and the composer's tool chip on every live
 * setting (owner round 13). A changed entry registers its replacement before the old one goes (make-before-break), so
 * a drawn panel keeps its body until the next one loaded. The page hears of the whole generation once (`Registry.batch`).
 */
const syncContributions = <R>(
  options: Parameters<typeof registerContributions<R>>[0] & {
    /** The generation's plugins: an entry of a plugin whose version moved registers again. */
    readonly versions: ReadonlyArray<{ readonly id: string; readonly version: string }>
  },
): void => {
  const registered = registeredBy.get(options.registry) ?? new Map<string, () => void>()
  registeredBy.set(options.registry, registered)
  const versions = new Map(options.versions.map(plugin => [plugin.id, plugin.version]))
  const keyed = options.entries.map(entry => ({
    entry,
    key: JSON.stringify([entry, ...loadInputs({ entry, version: versions.get(entry.plugin) ?? '', grants: options.grants?.[entry.plugin] ?? [] })]),
  }))
  const current = new Set(keyed.map(({ key }) => key))
  options.registry.batch(() => {
    for (const { entry, key } of keyed) if (!registered.has(key)) registered.set(key, registerContributions({ ...options, entries: [entry] }))
    for (const [key, unregister] of registered) {
      if (current.has(key)) continue
      unregister()
      registered.delete(key)
    }
  })
}

/** Plugin UI sources on the Effect UI registry: module, island and frame bodies, grants, registration from `ui.contributions`. */
export const PluginUi = { importModuleBody, importPrebuiltIsland, sharedApi, granted, grantTable, frameBody, registerContributions, syncContributions }
