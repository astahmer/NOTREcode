import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { HoverIntent, hoverIntent } from '@notrecode/web-plugin/hover-intent'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { HotUpdate, type HotChange } from '@notrecode/runtime-contracts/serve-restart'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Schema, Stream } from 'effect'

/**
 * `notre serve --hot`'s bolt beside the connection dot (`chrome.ts`): muted while idle, pulsing while a save rebuilds,
 * red once one failed. Resting on it opens the shared hover card with the last hot change the server recorded — when it
 * happened, the plugin or file it was, and what the server did with it.
 */

const glyph = { display: 'inline-flex', flex: 'none' } as const
const styles = {
  host: css.class({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }),
  idle: css.class(glyph, { color: 'fg-muted' }),
  updating: css.class(glyph, { color: 'warning-ink', animation: 'pulse 1.2s ease-in-out infinite' }),
  failed: css.class(glyph, { color: 'danger-ink' }),
  headGlyph: css.class({ width: '14px', height: '14px', color: 'fg-muted' }),
  empty: css.class({ margin: 0, paddingInline: 1, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'xs' }),
  wrapValue: css.class({ display: 'block', overflowWrap: 'anywhere' }),
  danger: css.class({ color: 'danger-ink' }),
}

const phases = { idle: styles.idle, updating: styles.updating, failed: styles.failed } as const

const phaseLabel = (hot: HotUpdate): string => (hot.phase === 'failed' ? 'Hot update failed' : hot.phase === 'updating' ? 'Hot update…' : 'Hot reload')

const pad = (value: number) => String(value).padStart(2, '0')

/** When the last hot change happened: the local clock time, then how long ago, in the least words that say it. */
const elapsedLabel = (elapsed: number): string => {
  if (elapsed < 60_000) return 'just now'
  if (elapsed < 3_600_000) return `${String(Math.floor(elapsed / 60_000))} min ago`
  if (elapsed < 86_400_000) return `${String(Math.floor(elapsed / 3_600_000))} h ago`
  return `${String(Math.floor(elapsed / 86_400_000))} d ago`
}

export const hotChangeWhen = (at: number, now: number): string => {
  const date = new Date(at)
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const elapsed = Math.max(0, now - at)
  return `${time} · ${elapsedLabel(elapsed)}`
}

/** A timed change's detail: `120 ms` under a second, seconds with one decimal (`17.7 s`) from there. */
const durationDetail = (detail: string): string => {
  const match = /^(\d+(?:\.\d+)?) ms$/u.exec(detail)
  if (match === null) return detail
  const millis = Number(match[1])
  return millis < 1_000 ? `${match[1]} ms` : `${(millis / 1_000).toFixed(1)} s`
}

/** What the server did with the change, in a sentence the card's Result row shows. */
export const hotChangeResult = (change: HotChange): string => {
  switch (change.result) {
    case 'reloaded':
      return change.detail === null ? 'Reloaded' : `Reloaded in ${durationDetail(change.detail)}`
    case 'built':
      return change.detail === null ? 'Built' : `Built in ${durationDetail(change.detail)}`
    case 'handed-over':
      return 'Handed over to a fresh server'
    case 'restart-needed':
      return 'Applies after notre serve --restart'
    case 'failed':
      return change.detail === null ? 'Failed' : `Failed: ${change.detail}`
  }
}

const cardId = 'hot'
const HotIndicatorProps = Schema.Struct({ hot: HotUpdate })
export const HotIndicatorMessage = UiSchema.TaggedEnum({
  Pointed: {},
  Left: {},
  Rested: {},
  ClosedCard: {},
  Focused: {},
  Pressed: {},
  Loaded: {},
})
const HotIndicatorDef = Html.component({
  name: 'HotIndicator',
  props: HotIndicatorProps,
  model: Schema.Struct({ card: HoverIntent, loaded: Schema.Boolean }),
  message: HotIndicatorMessage,
})

const fact = <M>(h: Html.H<M>, input: { readonly label: string; readonly value: string; readonly danger?: boolean; readonly wrap?: boolean }) =>
  h.div
    .class(hoverCard.fact)
    .attr('data-hot-fact', input.label.toLowerCase())
    .attr('data-tone', input.danger === true ? 'danger' : undefined)
    .children(
      h.span.class(hoverCard.factLabel).children(input.label),
      h.span
        .class(classes(hoverCard.factValue, truncate, input.wrap === true && styles.wrapValue, input.danger === true && styles.danger))
        .attr('data-hot-value', input.label.toLowerCase())
        .children(input.value),
    )

const cardBody = <M>(h: Html.H<M>, hot: HotUpdate) => {
  const last = hot.last
  const head = h.div
    .class(hoverCard.head)
    .children(
      h.span.class(classes(iconMasks.bolt, styles.headGlyph)).attr('aria-hidden', 'true'),
      h.span.class(hoverCard.title).children(hot.phase === 'updating' ? 'Hot update…' : hot.phase === 'failed' ? 'Hot update failed' : 'Hot reload'),
    )
  const problem =
    hot.phase === 'failed' && hot.problem !== null && last?.detail !== hot.problem
      ? [fact(h, { label: 'Problem', value: hot.problem, danger: true, wrap: true })]
      : []
  if (last === null) return [head, ...problem, h.p.class(styles.empty).attr('data-hot-empty', '').children('No hot change yet')]

  return [
    head,
    ...problem,
    fact(h, { label: 'When', value: hotChangeWhen(last.at, WallClock.currentTimeMillis()) }),
    fact(h, { label: 'Change', value: last.what, wrap: true }),
    ...(last.file === null ? [] : [fact(h, { label: 'File', value: last.file, wrap: true })]),
    fact(h, { label: 'Result', value: hotChangeResult(last), danger: last.result === 'failed', wrap: true }),
  ]
}

export const HotIndicator = HotIndicatorDef.make({
  init: $ => $.set({ card: hoverIntent.idle, loaded: false }),
  subscriptions: $ => [
    ...hoverIntent.subscriptions({
      key: 'hot',
      state: $.model.card,
      rested: () => HotIndicatorMessage.Rested(),
      closed: () => HotIndicatorMessage.ClosedCard(),
    }),
    // The card opens from a press or keyboard focus too, neither of which waited for the hover rest that loads ui-kit's
    // PreviewCard chunk: load it with the bolt and rerender when it has arrived.
    Subscription.make('hot-card-chunk', hoverIntent.previewCard() === undefined, () =>
      Stream.fromEffect(hoverIntent.loadPreviewCard).pipe(Stream.map(() => HotIndicatorMessage.Loaded())),
    ),
  ],
  update: {
    Pointed: $ => $.evolve({ card: card => hoverIntent.pointed(card, cardId) }),
    Left: $ => $.evolve({ card: card => hoverIntent.left(card, cardId) }),
    Rested: $ => $.evolve({ card: card => hoverIntent.rested(card, cardId) }),
    ClosedCard: $ => $.evolve({ card: () => hoverIntent.closed() }),
    Focused: $ => $.evolve({ card: () => hoverIntent.focused(cardId) }),
    Pressed: $ => $.evolve({ card: () => hoverIntent.focused(cardId) }),
    Loaded: $ => $.evolve({ loaded: true }),
  },
  view: (h, model) => {
    const hot = h.props.hot
    const active = model.card.open === cardId
    const PreviewCard = hoverIntent.previewCard()
    const card =
      PreviewCard === undefined
        ? null
        : PreviewCard(h, {
            key: 'hot-card',
            props: {
              open: active,
              triggerId: 'hot',
              side: 'right',
              align: 'start',
              sideOffset: 6,
              collisionPadding: 8,
              positionMethod: 'fixed',
            },
            onEmit: {
              RequestedOpen: () => undefined,
              RequestedClose: () => HotIndicatorMessage.ClosedCard(),
              Settled: () => undefined,
            },
            view: preview =>
              h.div.children(
                preview.portal(h.div)?.children(
                  preview.positioner(h.div.class(hoverCard.positioner)).children(
                    preview
                      .popup(h.div.class(hoverCard.popup))
                      .attr('data-hot-card', '')
                      .on('mouseenter', HotIndicatorMessage.Pointed())
                      .on('mouseleave', HotIndicatorMessage.Left())
                      .children(...cardBody(h, hot)),
                  ),
                ),
              ),
          })
    return h.span.class(styles.host).children(
      h.span
        .attr('id', 'hot')
        .attr('tabindex', '0')
        .class(phases[hot.phase])
        .attr('data-phase', hot.phase)
        .attr('role', 'status')
        .attr('aria-label', phaseLabel(hot))
        .on('mouseenter', HotIndicatorMessage.Pointed())
        .on('mouseleave', HotIndicatorMessage.Left())
        .on('focus', () => HotIndicatorMessage.Focused())
        .on('blur', () => HotIndicatorMessage.Left())
        .on('click', HotIndicatorMessage.Pressed())
        .on('keydown', ({ key }) =>
          key === 'Escape' ? HotIndicatorMessage.ClosedCard() : key === 'Enter' || key === ' ' ? HotIndicatorMessage.Pressed() : undefined,
        )
        .children(h.span.class(iconMasks.bolt).attr('aria-hidden', 'true')),
      card,
    )
  },
})
