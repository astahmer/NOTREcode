import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { inlineError } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { Context, Effect, Layer, Option, Schema, Scope, Stream } from 'effect'
import { artifactsGet } from '../contracts.ts'
import { type PageStatePort, PageStatePortSchema, SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { openPagePort } from './page-port.ts'

/**
 * The page and diagram card under an `artifacts.put` tool row (`timeline.card:artifacts.put`), reimplementing
 * `@dshfiles/html-render`'s sandboxed page card and `@dshfiles/mermaid-diagrams` (MIT, React). An agent shows a page or a
 * diagram by storing it with `artifacts.put` (`text` with `mediaType: "text/html"` or `"text/vnd.mermaid"`); any other
 * artifact draws nothing here.
 *
 * A page draws in the sandboxed frame Deliverables uses (`@notrecode/web-plugin/sandboxed-page`): no network, no reach into the page. A
 * diagram draws through the `markdown.code:mermaid` slot, the diagrams plugin's local renderer, so the card fetches no
 * script from anywhere; with that plugin off the card shows the diagram's source.
 *
 * A page with `<meta name="notre-page">` in its head keeps what people set on it: `notre.state` in its frame is connected
 * to the values everybody in the thread shares (`page-port.ts`). When they are not saved, a line under the page says why,
 * with the button for a step the line names.
 *
 * The slot hands the tool call's result as `output` (`IslandParams`), so two cards read two calls.
 */

/** How much of a stored page the card reads: a page, not a download through the connection. */
const maxChars = 200_000

const CardKind = Schema.Literals(['html', 'mermaid'])
type CardKind = typeof CardKind.Type

const RenderCard = Schema.Struct({
  kind: CardKind,
  title: Schema.String,
  source: Schema.String,
  truncated: Schema.Boolean,
  state: Schema.optionalKey(PageStatePortSchema),
})
type RenderCard = typeof RenderCard.Type

/** What `artifacts.put` answered in the tool result: the stored artifact's id, type and name. */
const Stored = Schema.Struct({ id: Schema.String, mediaType: Schema.String, name: Schema.NullOr(Schema.String) })
const decodeStoredJson = Schema.decodeUnknownOption(Schema.fromJsonString(Stored))

/** A page or a diagram, by its media type or its file name; null for anything this card does not draw. */
const kindOf = (stored: typeof Stored.Type): CardKind | null => {
  const type = (stored.mediaType.split(';')[0] ?? '').trim().toLowerCase()
  const name = (stored.name ?? '').toLowerCase()
  if (type === 'text/html' || name.endsWith('.html')) return 'html'
  if (type === 'text/vnd.mermaid' || name.endsWith('.mmd') || name.endsWith('.mermaid')) return 'mermaid'
  return null
}

export const RenderCardMessage = UiSchema.TaggedEnum({
  /** The stored page or diagram, or `null` when this tool call stored something the card does not draw. */
  Loaded: { card: Schema.NullOr(RenderCard) },
  Failed: { message: Schema.String },
  Fullscreen: { open: Schema.Boolean },
  /** The line under a page that keeps what people set, or `null` for none. */
  Noticed: { notice: Schema.NullOr(Schema.String) },
  /** Plugin UI registered after the first frame: the diagram's slot item may have arrived. */
  RegistryChanged: { version: Schema.Int },
})

/** What the finished call stored; none while it has no result, or failed. */
const storedOf = (params: typeof IslandParams.Service) => {
  const output = params['output'] ?? ''
  return output === '' || params['isError'] === 'true' ? Option.none() : decodeStoredJson(output)
}

/**
 * Whether a page asks to keep what people set on it, as the browser parses it: no script runs and nothing loads. The name
 * is compared here, as the server does it, because not every DOM knows the `i` flag of an attribute selector.
 */
const keepsState = (html: string) =>
  /notre-page/iu.test(html) &&
  Array.from(new DOMParser().parseFromString(html, 'text/html').head.querySelectorAll('meta')).some(
    meta => meta.getAttribute('name')?.toLowerCase() === 'notre-page',
  )

/** The port of this card's page. It lives as long as the card, so full screen, a notice and a second load find the same one. */
class CardPage extends Context.Service<
  CardPage,
  {
    /** Opens it the first time; undefined where there is no thread to keep anything in. */
    readonly port: Effect.Effect<PageStatePort | undefined>
    readonly notices: Stream.Stream<string | null>
  }
>()('artifacts/ui/CardPage') {
  static readonly layer = Layer.effect(
    CardPage,
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const scope = yield* Effect.scope

      // The thread this card is drawn in, never one the stored page or the call names.
      const thread = params['threadId'] ?? ''
      const stored = storedOf(params)
      if (thread === '' || Option.isNone(stored)) return { port: Effect.succeed(undefined), notices: Stream.empty }
      // Not interruptible: a load that is replaced meanwhile would leave a half opened one in the card's scope.
      const opened = yield* openPagePort({ thread, artifact: stored.value.id }).pipe(
        Effect.provideService(KernelClient, client),
        Scope.provide(scope),
        Effect.uninterruptible,
        Effect.cached,
      )

      return { port: Effect.map(opened, ({ port }) => port), notices: Stream.unwrap(Effect.map(opened, ({ notice }) => notice)) }
    }),
  )
}

/**
 * The artifact this card's tool call stored, from the result the slot hands it (`output`), then its text
 * (`artifacts.get`). A call with no result yet draws nothing: when it lands, the slot draws the card again with `output`.
 */
export class LoadCard extends Command.Service<LoadCard>()('artifact-card/Load', { args: {}, success: RenderCardMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const page = yield* CardPage

      // No thread read: a page holding a long thread mounts one card per stored page, and its tail was up to 4.5 MB each.
      const stored = storedOf(params)
      return () =>
        Effect.gen(function* () {
          if (Option.isNone(stored)) return RenderCardMessage.Loaded({ card: null })
          const kind = kindOf(stored.value)
          if (kind === null) return RenderCardMessage.Loaded({ card: null })
          const read = yield* client.invoke(artifactsGet, { id: stored.value.id, include: 'text', maxChars })

          if (read.text === null) return RenderCardMessage.Loaded({ card: null })

          const state = kind === 'html' && keepsState(read.text) ? yield* page.port : undefined

          return RenderCardMessage.Loaded({
            card: {
              kind,
              title: stored.value.name ?? (kind === 'html' ? 'Page' : 'Diagram'),
              source: read.text,
              truncated: read.truncated,
              ...(state === undefined ? {} : { state }),
            },
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => RenderCardMessage.Failed({ message: `${describeError(error)}. Reload the thread to retry.` }),
          }),
        )
    }),
  )
}

const styles = {
  card: css.class({
    marginBlock: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    overflow: 'hidden',
  }),
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, paddingBlock: 0.5, paddingInline: 1 }),
  caption: css.class({ minWidth: 0, fontSize: 'xs', color: 'fg-muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  frame: css.class({ display: 'block', width: '100%', height: '360px', borderWidth: 0, backgroundColor: 'bg' }),
  notice: css.class({ display: 'grid', gap: 0.5, paddingBlock: 0.5, paddingInline: 1 }),
  noticeText: css.class({ margin: 0, fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  diagram: css.class({ display: 'block', width: '100%' }),
  source: css.class({
    margin: 0,
    paddingBlock: 1.5,
    paddingInline: 1.5,
    maxHeight: '320px',
    overflow: 'auto',
    fontFamily: 'mono',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    backgroundColor: 'bg-code',
  }),
  overlay: css.class({
    position: 'fixed',
    inset: 0,
    zIndex: 100,
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1,
    backgroundColor: 'bg',
    color: 'fg',
  }),
  overlayHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  fullFrame: css.class({
    display: 'block',
    flex: '1 1 auto',
    minHeight: 0,
    width: '100%',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
  }),
}

const RenderCardModel = Schema.Struct({
  card: Schema.NullOr(RenderCard),
  /** No read has answered yet: the card draws nothing rather than claiming there is no page. */
  loading: Schema.Boolean,
  error: Schema.String,
  fullScreen: Schema.Boolean,
  registry: Schema.Int,
  notice: Schema.NullOr(Schema.String),
})
type RenderCardModel = typeof RenderCardModel.Type

const RenderCardDef = Html.component({ name: 'ArtifactCard', model: RenderCardModel, message: RenderCardMessage, events: IslandEvents })

const caption = (card: RenderCard): string => `${card.title}${card.truncated ? ` (shortened to ${maxChars.toLocaleString('en')} characters)` : ''}`

/** The stored page in its sandboxed frame: scripts run on an opaque origin, and its document allows no network. */
const pageFrame = RenderCardDef.fragment((h, card: RenderCard, full: boolean) => {
  const shown = { label: card.title, html: card.source, ...(card.state === undefined ? {} : { state: card.state }) }
  return full ? SandboxedPage.frame(h, shown).class(styles.fullFrame) : SandboxedPage.frame(h, { ...shown, fit: { min: 48, max: 360 } }).class(styles.frame)
})

/** The diagram through the diagrams plugin's `markdown.code:mermaid` item, or its source when no plugin draws it. */
const diagram = RenderCardDef.fragment((h, card: RenderCard, key: string) => {
  const drawn = slotItems(h, { slot: 'markdown.code:mermaid', params: { threadId: '', language: 'mermaid', text: card.source }, key })
  return drawn.length === 0
    ? h.pre.attr('data-artifact-diagram-source', '').class(styles.source).children(card.source)
    : h.div
        .attr('data-artifact-diagram', '')
        .class(styles.diagram)
        .children(...drawn)
})

const body = RenderCardDef.fragment((h, card: RenderCard, full: boolean) =>
  card.kind === 'html' ? pageFrame(h, card, full) : diagram(h, card, `artifact-card:${full ? 'full' : 'inline'}:${card.title}`),
)

/**
 * Drawn after the frame, so the frame keeps its place and its page when the line comes or goes. Below the line is a button
 * for each command it names, which the app runs.
 */
const noticeLine = RenderCardDef.fragment((h, notice: string | null) =>
  notice === null
    ? []
    : h.div.class(styles.notice).children(
        h.p
          .attr('role', 'status')
          .attr('data-artifact-notice', '')
          .class(styles.noticeText)
          .children(...PanelParts.inlineCode(h, notice)),
        HintActions.buttons(h, notice),
      ),
)

export const RenderCardNoDeps = RenderCardDef.make({
  init: $ => $.set({ card: null, loading: true, error: '', fullScreen: false, registry: 0, notice: null }).run(LoadCard.make()),
  update: {
    Loaded: ($, { card }) => $.evolve({ card, loading: false, error: '', fullScreen: false }),
    Failed: ($, { message }) => $.evolve({ loading: false, error: message }),
    Fullscreen: ($, { open }) => $.evolve({ fullScreen: open }),
    Noticed: ($, { notice }) => $.evolve({ notice }),
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
  },
  subscriptions: ({ model }) => [
    model.card?.kind === 'mermaid'
      ? Subscription.make('registry', registryVersions.pipe(Stream.map(version => RenderCardMessage.RegistryChanged({ version }))))
      : false,
    model.card?.state === undefined
      ? false
      : Subscription.make(
          'notice',
          Stream.unwrap(Effect.map(CardPage, page => page.notices)).pipe(Stream.map(notice => RenderCardMessage.Noticed({ notice }))),
        ),
  ],
  view: (h, model: RenderCardModel) => {
    const card = model.card
    if (card === null)
      return model.error === ''
        ? h.span.attr('data-artifact-card', model.loading ? 'loading' : 'none')
        : h.p.attr('role', 'alert').attr('data-artifact-card', 'failed').class(inlineError).children(model.error)
    return h.div.children(
      h.figure
        .attr('data-artifact-card', card.kind)
        .class(styles.card)
        .children(
          h.div.class(styles.head).children(
            h.figcaption.class(styles.caption).children(caption(card)),
            Button(h, { props: { type: 'button' }, onPress: RenderCardMessage.Fullscreen({ open: true }) })
              .attr('data-artifact-open-fullscreen', '')
              .class(buttonClasses.secondarySm)
              .children('Open full screen'),
          ),
          model.fullScreen ? [] : body(h, card, false),
          model.fullScreen ? [] : noticeLine(h, model.notice),
        ),
      model.fullScreen
        ? h.div
            .attr('data-artifact-fullscreen', '')
            .attr('role', 'dialog')
            .attr('aria-modal', 'true')
            .attr('aria-label', card.title)
            .class(styles.overlay)
            .on('keydown', ({ key }) => (key === 'Escape' ? RenderCardMessage.Fullscreen({ open: false }) : undefined))
            .children(
              h.div.class(styles.overlayHead).children(
                h.span.class(styles.caption).children(caption(card)),
                Button(h, { props: { type: 'button' }, onPress: RenderCardMessage.Fullscreen({ open: false }) })
                  .attr('data-artifact-close-fullscreen', '')
                  .class(buttonClasses.secondarySm)
                  .children('Close full screen'),
              ),
              body(h, card, true),
              noticeLine(h, model.notice),
            )
        : [],
    )
  },
})

/** What the card tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const RenderCardEvents = IslandEvents

/** Per instance: each card reads its own tool call's params (a shared layer would read the first card's for all). */
export const ArtifactRenderCard = RenderCardNoDeps.pipe(Component.provide([LoadCard.layer.pipe(Layer.provideMerge(CardPage.layer))], { local: true }))

export default { component: ArtifactRenderCard, events: RenderCardEvents } satisfies IslandModule
