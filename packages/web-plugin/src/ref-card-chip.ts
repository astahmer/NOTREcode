import type { Html } from '@effect/ui/html'
import { PreviewCard } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { classes, idText, truncate } from './design.ts'
import { hoverCard } from './hover-card.ts'
import { chipStyles } from './reference-chip.ts'

/**
 * A resolved id in running text (a land, an ask, a trigger) as Linear draws an issue mention: a state glyph and its name
 * (`label`), the id moving to the hover card, as the run and thread chips do. Without a `label` the chip keeps the id as
 * written, as GitHub keeps `#123`. Resting on it or focusing it opens the shared hover card (a head, then label/value
 * facts); a click or Enter opens the panel that owns it.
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
  id: css.class({ paddingInline: 1, paddingBottom: 0.5, fontSize: 'xs', color: 'fg-muted' }),
}

export const refCardChip = <M>(
  h: Html.H<M>,
  input: {
    readonly key: string
    readonly open: boolean
    /** The chip's data attribute (`data-ask-chip`), set to `id`; the card gets the same name with `-card`. */
    readonly attr: string
    readonly id: string
    /** What the chip reads (the trigger's name, the ask's title); the id then heads the hover card. Defaults to the id. */
    readonly label?: string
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
            input.label === undefined
              ? h.span.class(classes(chipStyles.label, idText)).children(input.id)
              : h.span.class(chipStyles.label).children(input.label),
          ),
        card.portal(h.div)?.children(
          card.positioner(h.div.class(hoverCard.positioner)).children(
            card
              .popup(h.div.class(hoverCard.popup))
              .attr(`${input.attr}-card`, input.id)
              .children(
                h.div.class(hoverCard.head).children(h.span.class(classes(hoverCard.title, styles.head)).children(input.title)),
                input.label !== undefined && h.div.class(classes(styles.id, idText)).attr('data-ref-id', '').children(input.id),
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
