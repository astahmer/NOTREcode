/**
 * A project's two initials, the hue its name picks and the square they sit in: one rule for every surface that draws a
 * project without its picture — the thread list's mark, a tab's mark in the strip, a bubble's project chip. One hash is
 * what keeps a project one colour on every surface and across reloads (Linear's team badges, Discord's servers), one set
 * of letters keeps its square and its tab from naming the same folder two ways, and one box keeps them the same size.
 */

import { css } from '@notrecode/design/css'

/** Eight hues far enough apart to tell neighbours apart: orange, blue, amber, violet, teal, green, pink, cyan. */
const hues = [25, 255, 75, 300, 180, 145, 345, 215] as const

/** The hue a name picks, one of `hues`: a hash of the name's letters, so a project keeps its colour everywhere. */
export const projectHueOf = (name: string): number => {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 9973
  return hues[hash % hues.length] ?? hues[0]
}

/** The first two letters or digits of the name (`web-app` → `WE`), as the design's badges read; `?` for a name with none. */
export const projectInitialsOf = (name: string): string =>
  name
    .replace(/[^\p{L}\p{N}]/gu, '')
    .slice(0, 2)
    .toUpperCase() || '?'

/**
 * The mark a project's initials sit in, wherever a project is named: a surface joins these with its own class that sets
 * only where the mark goes. It is as wide as its letters take plus 2 px of air on each side, and never narrower than it
 * is tall — two capitals at 12 px are wider than 16 px (`WW` and `MW` the widest), and a fixed square cut their edges
 * (`NO` read as `NC`). A tab or a row gives up a few pixels of width rather than a letter.
 */
export const projectMarkClass = {
  box: css.class({
    flex: 'none',
    display: 'inline-grid',
    placeItems: 'center',
    placeContent: 'center',
    boxSizing: 'border-box',
    overflow: 'hidden',
    borderRadius: 'sm',
    paddingInline: 0.5,
    fontSize: '2xs',
    fontWeight: 'semibold',
    lineHeight: 'none',
    whiteSpace: 'nowrap',
  }),
  /** Exclusive sizes: two classes that set one property resolve by sheet order, not by the order they are given in. */
  regular: css.class({ height: '18px', minWidth: '18px' }),
  /** A row's line, beside its state glyph or in a tab: a step smaller than a header's. */
  small: css.class({ height: '16px', minWidth: '16px' }),
  /** The hue's own ink, pulled toward the text colour so it reads on both schemes; its wash stays faint. */
  wash: css.class({
    $raw: {
      color: 'color-mix(in oklch, oklch(0.72 0.14 var(--project-hue)) 72%, var(--notre-color-fg))',
      backgroundColor: 'oklch(0.72 0.14 var(--project-hue) / 0.18)',
    },
  }),
} as const
