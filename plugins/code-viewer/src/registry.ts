import { Duration, Effect, Match, Option, PubSub, Stream } from 'effect'
import {
  ViewerNoPage,
  ViewerPanelAmbiguous,
  ViewerPanelNotFound,
  ViewerSourceInvalid,
  sourceTextForms,
  type ViewerLocation,
  type ViewerRequest,
  type viewerGoto,
  type viewerOpen,
} from './contracts.ts'
import { viewerLink, viewerPanelKind } from './link.ts'
import { decodeSourceText, encodeSource } from './source-param.ts'

/**
 * Which viewer panels are open, as the live `viewer.watch` subscriptions say, and where `viewer.open` and `viewer.goto`
 * send their requests. A panel counts as open exactly while its subscription lives; a page that can open new panels
 * keeps one subscription with `panel: null` (the opener). Nothing is stored: a restart forgets every panel, and each
 * page subscribes again as it reconnects.
 */

/** Where a request goes, decided from the open panels alone (pure, so the rules are tested apart from the streams). */
export type Route =
  | { readonly _tag: 'Panel'; readonly panel: string }
  | { readonly _tag: 'Opener' }
  | { readonly _tag: 'NotFound'; readonly panel: string }
  | { readonly _tag: 'Ambiguous'; readonly panels: ReadonlyArray<string> }
  | { readonly _tag: 'NoPage' }

/**
 * The routing rules (plans/work/code-viewer.md, slice 3): a named panel must be open; with none named, the one panel
 * already showing the source is reused, then the one open panel, none open opens one through the page's opener, and
 * several open with none showing the source opens another (one source per panel, the panel kind's `instanceKey`).
 * Several showing the source, or several open for a `viewer.goto`, is ambiguous. `newPanel` skips reuse; `mayOpen` is
 * false for `viewer.goto`, which never opens a panel.
 */
export const route = (input: {
  readonly panels: ReadonlyArray<string>
  /** The open panels already showing the requested source. */
  readonly showing?: ReadonlyArray<string> | undefined
  readonly openers: number
  readonly panel: string | undefined
  readonly newPanel: boolean
  readonly mayOpen: boolean
}): Route => {
  if (input.panel !== undefined) return input.panels.includes(input.panel) ? { _tag: 'Panel', panel: input.panel } : { _tag: 'NotFound', panel: input.panel }
  const showing = input.showing ?? []
  const opener: Route = input.openers > 0 ? { _tag: 'Opener' } : { _tag: 'NoPage' }
  if (input.mayOpen && input.newPanel) return opener
  const [shown] = showing
  if (showing.length === 1 && shown !== undefined) return { _tag: 'Panel', panel: shown }
  if (showing.length > 1) return { _tag: 'Ambiguous', panels: [...showing].sort() }
  if (input.mayOpen && input.panels.length !== 1) return opener
  const [only] = input.panels
  if (input.panels.length === 1 && only !== undefined) return { _tag: 'Panel', panel: only }
  return input.panels.length === 0 ? { _tag: 'NoPage' } : { _tag: 'Ambiguous', panels: [...input.panels].sort() }
}

type OpenInput = typeof viewerOpen.input.Type
type GotoInput = typeof viewerGoto.input.Type

interface Live {
  readonly pubsub: PubSub.PubSub<ViewerRequest>
  readonly location: ViewerLocation | null
  /** Which subscription holds the id now: a page reloading re-subscribes under the same id before the old one ends. */
  readonly token: number
}

export interface RegistryOptions {
  /** How long `viewer.open` waits for the panel it asked a page to open to subscribe. */
  readonly openWait: Duration.Input
}

const notFound = (panel: string) =>
  new ViewerPanelNotFound({
    panel,
    message: `No viewer panel ${panel} is open.`,
    hint: 'Leave out panel to use the open viewer panel, or open one with notre viewer open.',
  })

const ambiguous = (panels: ReadonlyArray<string>) =>
  new ViewerPanelAmbiguous({
    panels,
    message: `${panels.length} viewer panels are open: ${panels.join(', ')}.`,
    hint: 'Name one with panel, or pass newPanel to open another.',
  })

const noPage = (link: string) =>
  new ViewerNoPage({
    link,
    message: 'No page is open to show the viewer in.',
    hint: `Open ${link} on the server's address in a browser.`,
  })

/** The source `viewer.open` shows: `source`, else `sourceText` read as its short form (`notre viewer open rev:main`). */
const sourceOf = (input: OpenInput) => {
  if (input.source !== undefined) return Effect.succeed(input.source)
  const text = input.sourceText ?? ''
  return Option.match(decodeSourceText(text), {
    onSome: source => Effect.succeed(source),
    onNone: () =>
      Effect.fail(
        new ViewerSourceInvalid({
          text,
          message: text === '' ? 'Name the source to open.' : `${text} is not a source the viewer reads.`,
          hint: `Pass it as ${sourceTextForms}, for example notre viewer open rev:main.`,
        }),
      ),
  })
}

export const makeRegistry = Effect.fn('viewer registry make')(function* (options: RegistryOptions) {
  const panels = new Map<string, Live>()
  const openers: Array<{ readonly token: number; readonly pubsub: PubSub.PubSub<ViewerRequest> }> = []
  /** Each panel id as it subscribes (`null`: an opener), for an open waiting on the panel it asked for. */
  const registered = yield* PubSub.unbounded<string | null>()
  let tokens = 0

  const snapshot = () => ({ panels: [...panels.keys()], openers: openers.length })
  /** The open panels whose shown source is `source`, compared by its compact text. */
  const showing = (source: ViewerLocation['source']) => {
    const text = encodeSource(source)
    return [...panels].flatMap(([id, live]) => (live.location !== null && encodeSource(live.location.source) === text ? [id] : []))
  }

  /** Sends a request to a panel, or opens one and answers with the id it subscribed under. */
  const deliver = (target: Route, link: string, toPanel: (panel: string) => ViewerRequest, location: ViewerLocation | null) =>
    Match.valueTags(target, {
      NotFound: each => Effect.fail(notFound(each.panel)),
      Ambiguous: each => Effect.fail(ambiguous(each.panels)),
      NoPage: () => Effect.fail(noPage(link)),
      Panel: each =>
        Effect.gen(function* () {
          const live = panels.get(each.panel)
          if (live === undefined) return yield* Effect.fail(notFound(each.panel))
          // The panel now shows this source, so a later goto's link reopens it.
          if (location !== null) panels.set(each.panel, { ...live, location })
          yield* PubSub.publish(live.pubsub, toPanel(each.panel))

          return { panel: each.panel, opened: false, link }
        }),
      Opener: () =>
        Effect.gen(function* () {
          const opener = openers.at(-1)
          if (opener === undefined || location === null) return yield* Effect.fail(noPage(link))
          const answered = yield* Effect.scoped(
            Effect.gen(function* () {
              const next = yield* PubSub.subscribe(registered)
              const before = new Set(panels.keys())
              yield* PubSub.publish(opener.pubsub, { _tag: 'Open', panel: null, location })

              return yield* Stream.fromSubscription(next).pipe(
                Stream.filter((panel): panel is string => panel !== null && !before.has(panel)),
                Stream.runHead,
                Effect.timeoutOption(options.openWait),
                Effect.map(Option.flatten),
              )
            }),
          )

          return yield* Option.match(answered, {
            onNone: () => Effect.fail(noPage(link)),
            onSome: panel => Effect.succeed({ panel, opened: true, link }),
          })
        }),
    })

  const open = Effect.fnUntraced(function* (input: OpenInput) {
    const source = yield* sourceOf(input)
    const location: ViewerLocation = {
      source,
      ...(input.path === undefined ? {} : { path: input.path }),
      ...(input.side === undefined ? {} : { side: input.side }),
      ...(input.line === undefined ? {} : { line: input.line }),
      ...(input.col === undefined ? {} : { col: input.col }),
    }
    const target = route({ ...snapshot(), showing: showing(source), panel: input.panel, newPanel: input.newPanel === true, mayOpen: true })
    return yield* deliver(target, viewerLink(location), panel => ({ _tag: 'Open', panel, location }), location)
  })

  const goto = (input: GotoInput) => {
    const target = route({ ...snapshot(), panel: input.panel, newPanel: false, mayOpen: false })
    const shown = target._tag === 'Panel' ? (panels.get(target.panel)?.location ?? null) : null
    // A goto names no source: its link reopens the panel's own source when it is known, else the bare view.
    const link = shown === null ? `/?view=${viewerPanelKind}` : viewerLink({ ...shown, path: input.path })
    const request = (panel: string): ViewerRequest => ({
      _tag: 'Goto',
      panel,
      path: input.path,
      side: input.side ?? 'head',
      line: input.line ?? null,
      col: input.col ?? null,
    })
    return deliver(target, link, request, null)
  }

  /** One page's or panel's requests, for as long as it listens; the panel is open exactly that long. */
  const watch = (input: { readonly panel: string | null; readonly location: ViewerLocation | null }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<ViewerRequest>(), PubSub.shutdown)
        const subscription = yield* PubSub.subscribe(pubsub)
        const token = ++tokens
        const panel = input.panel
        if (panel === null) {
          yield* Effect.acquireRelease(Effect.sync(() => openers.push({ token, pubsub })).pipe(Effect.andThen(PubSub.publish(registered, null))), () =>
            Effect.sync(() => {
              const at = openers.findIndex(opener => opener.token === token)
              if (at !== -1) openers.splice(at, 1)
            }),
          )
        } else {
          yield* Effect.acquireRelease(
            Effect.sync(() => panels.set(panel, { pubsub, location: input.location, token })),
            () =>
              Effect.sync(() => {
                if (panels.get(panel)?.token === token) panels.delete(panel)
              }),
          )
          yield* PubSub.publish(registered, panel)
        }

        return Stream.fromSubscription(subscription)
      }),
    )

  return {
    open,
    goto,
    watch,
    openPanels: () => [...panels.keys()].sort(),
    /** Each panel id as its watch starts (`null`: an opener's), from the moment the scope subscribes. */
    registrations: PubSub.subscribe(registered),
  }
})

export type Registry = Effect.Success<ReturnType<typeof makeRegistry>>
