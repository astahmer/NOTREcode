import type { Html } from '@effect/ui/html'
import { PreviewCard } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { classes, idText, truncate } from './design.ts'
import { hoverCard } from './hover-card.ts'
import { chipStyles } from './reference-chip.ts'

/**
 * A resolved id in running text (a land, an ask, a trigger) as GitHub keeps `#123` and Linear `ENG-42`: a state glyph and
 * the id as it was written, so the text neither reflows nor changes what a copy holds. Resting on it or focusing it opens
 * the shared hover card (a head, then label/value facts); a click or Enter opens the panel that owns it.
 */

export interface RefFact {
  readonly label: string
  readonly value: string
  /** A fact that reads as trouble (a gate's first red). */
  readonly danger?: boolean
}

const styles = {
  glyph: css.class({ flex: 'none' }),
  danger: css.class({ color: 'danger-ink' }),
  head: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
}

export const refCardChip = <M>(
  h: Html.H<M>,
  input: {
    readonly key: string
    readonly open: boolean
    /** The chip's data attribute (`data-ask-chip`), set to `id`; the card gets the same name with `-card`. */
    readonly attr: string
    readonly id: string
    readonly state: string
    readonly glyph: string
    readonly glyphClass?: string
    readonly ariaLabel: string
    readonly title: string
    readonly facts: ReadonlyArray<RefFact>
    readonly clicked: M
    readonly requestedOpen: M
    readonly requestedClose: M
  },
) =>
  PreviewCard(h, {
    key: input.key,
    props: { open: input.open, side: 'top', align: 'start', sideOffset: 6, collisionPadding: 8 },
    onEmit: { RequestedOpen: () => input.requestedOpen, RequestedClose: () => input.requestedClose, Settled: () => undefined },
    view: card =>
      h.span.children(
        card
          .trigger({ element: h.a })
          .attr('role', 'link')
          .attr('tabindex', '0')
          .attr(input.attr, input.id)
          .attr('data-ref-state', input.state)
          .attr('aria-label', input.ariaLabel)
          .class(chipStyles.chip)
          .on('click', input.clicked)
          .on('keydown', ({ key }) => (key === 'Enter' ? input.clicked : undefined))
          .children(
            h.span
              .class(classes(styles.glyph, input.glyphClass ?? false))
              .attr('aria-hidden', 'true')
              .children(input.glyph),
            h.span.class(classes(chipStyles.label, idText)).children(input.id),
          ),
        card.portal(h.div)?.children(
          card.positioner(h.div.class(hoverCard.positioner)).children(
            card
              .popup(h.div.class(hoverCard.popup))
              .attr(`${input.attr}-card`, input.id)
              .children(
                h.div.class(hoverCard.head).children(h.span.class(classes(hoverCard.title, styles.head)).children(input.title)),
                ...input.facts.map(fact =>
                  h.div
                    .class(hoverCard.fact)
                    .attr('data-ref-fact', fact.label)
                    .children(
                      h.span.class(hoverCard.factLabel).children(fact.label),
                      h.span
                        .class(classes(hoverCard.factValue, truncate, fact.danger === true && styles.danger))
                        .attr('data-tip', fact.value)
                        .children(fact.value),
                    ),
                ),
              ),
          ),
        ),
      ),
  })
