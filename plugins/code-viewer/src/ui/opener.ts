import { Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Schema, Stream } from 'effect'
import { ViewerOpenCommandInput, ViewerRequest, viewerWatch } from '../contracts.ts'
import { decodeSourceText, encodeSource } from '../source-param.ts'
import { viewerOpenEvent } from '../ui-metadata.ts'
import { viewerPanelKind } from '../link.ts'

/**
 * The viewer's opener (`shell.overlays`, drawing nothing): while a page is open it watches `viewer.watch` as the page's
 * opener, so `viewer.open` from an agent or the CLI with no viewer open opens a new viewer panel here. One opener per
 * page; when several pages are open, the first to answer opens it. It also hears `page.codeviewer.open` (a menu's "Open
 * in viewer", the palette), which shows the source in this page: the viewer already showing it takes focus.
 */

const OpenerMessage = UiSchema.TaggedEnum({
  Listening: {},
  Requested: { request: ViewerRequest },
})

const opener = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient

    return Stream.concat(
      Stream.succeed(OpenerMessage.Listening()),
      client.stream(viewerWatch, { panel: null, location: null }).pipe(
        Stream.map(request => OpenerMessage.Requested({ request })),
        // Without the plugin's server side this page opens nothing; panels still open from links and menus.
        Stream.catch(() => Stream.empty),
      ),
    )
  }),
)

const decodeOpen = Schema.decodeUnknownOption(ViewerOpenCommandInput)

/** The location a `page.codeviewer.open` names: its `source`, else its short text; nothing when it names neither. */
const locationOf = ({ source, sourceText, ...place }: typeof ViewerOpenCommandInput.Type) =>
  (source === undefined ? (sourceText === undefined ? Option.none() : decodeSourceText(sourceText)) : Option.some(source)).pipe(
    Option.map(found => ({ ...place, source: found })),
  )

const openHeard = HtmlSubscription.onCustomEvent(viewerOpenEvent, ({ detail }) =>
  decodeOpen(detail).pipe(
    Option.flatMap(locationOf),
    Option.map(location => OpenerMessage.Requested({ request: { _tag: 'Open', panel: null, location } })),
    Option.getOrUndefined,
  ),
)

const Opener = Html.component({
  name: 'CodeViewerOpener',
  model: Schema.Struct({ listening: Schema.Boolean, opened: Schema.Int }),
  message: OpenerMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set({ listening: false, opened: 0 }),
  subscriptions: () => [Subscription.make('opener', opener), openHeard],
  update: {
    Listening: $ => $.evolve({ listening: true }),
    Requested: ($, { request }) => {
      if (request._tag !== 'Open') return $
      const location = request.location
      return $.evolve({ opened: $.model.opened + 1 }).emit(
        IslandEvents.OpenPanel({
          kind: viewerPanelKind,
          params: {
            source: encodeSource(location.source),
            ...(location.path === undefined ? {} : { path: location.path }),
            ...(location.side === undefined ? {} : { side: location.side }),
            ...(location.line === undefined ? {} : { line: String(location.line) }),
          },
        }),
      )
    },
  },
  view: (h, model) =>
    h.span
      .attr('hidden', '')
      .attr('data-part', 'code-viewer-opener')
      .attr('data-listening', model.listening ? 'true' : 'false')
      .attr('data-opened', String(model.opened)),
})

export default { component: Opener, events: IslandEvents } satisfies IslandModule
