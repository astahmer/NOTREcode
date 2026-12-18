import { css } from '@notrecode/design/css'

/**
 * The shared hover card surface: a quiet raised box beside the trigger with a head, label/value fact rows and an optional
 * hint line. The context column's folded strip and the thread list's row card draw the same box, so they cannot drift.
 */
export const hoverCard = {
  /** The card's box: the context column's peek, without where it sits or how it animates in. */
  popup: css.class({
    width: '300px',
    maxHeight: '60vh',
    overflowY: 'auto',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    textAlign: 'left',
  }),
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingInline: 1,
    paddingBottom: 0.5,
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  title: css.class({ color: 'fg' }),
  fact: css.class({
    display: 'grid',
    gridTemplateColumns: '72px minmax(0, 1fr)',
    alignItems: 'center',
    gap: 1,
    minHeight: '24px',
    paddingInline: 1,
    fontSize: 'sm',
  }),
  factLabel: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  factValue: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, color: 'fg' }),
  /** A fact led by a glyph instead of a label (the thread row card): denser, as Linear's and t3code's previews are. */
  line: css.class({
    display: 'grid',
    gridTemplateColumns: '16px minmax(0, 1fr)',
    alignItems: 'center',
    gap: 1,
    minHeight: '22px',
    paddingInline: 1,
    fontSize: 'xs',
    color: 'fg-muted',
    '&[data-row-card-line="state"]': { color: 'fg', fontSize: 'sm' },
    // The state glyph in the row's own state colours, so the card reads at a glance.
    '&[data-tone="running"] [data-line-glyph]': { color: 'accent' },
    '&[data-tone="waiting"] [data-line-glyph]': { color: 'warning-ink' },
    '&[data-tone="failed"]': { color: 'danger-ink' },
    '&[data-tone="failed"] [data-line-glyph]': { color: 'danger-ink' },
    '&[data-tone="done"] [data-line-glyph]': { color: 'success-ink' },
  }),
  /** The figures under the facts (t3code's footer): one line past a hairline, digits that do not shift as they change. */
  foot: css.class({
    marginTop: 0.5,
    paddingTop: 0.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    fontVariantNumeric: 'tabular-nums',
  }),
  lineGlyph: css.class({ color: 'fg-subtle' }),
  hint: css.class({ color: 'fg-subtle', fontSize: '2xs', paddingInline: 1, paddingTop: 0.5 }),
}
