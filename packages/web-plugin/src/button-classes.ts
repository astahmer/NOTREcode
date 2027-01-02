import { css } from '@notrecode/design/css'

/**
 * The button as YumCSS classes (DESIGN.md, "Components"): one plain class string per variant and size, which an Effect UI
 * component uses as its `class` (`class: buttonClasses.primarySm`).
 *
 * Sizes are the size tokens control-sm 28 / control-md 32 (DSH's one control height, `--dshx-control-h`, shared with the text field, the select
 * trigger and the segmented track), and both a phone's width and a pointer that cannot hover lift every one to the 44 px
 * target: a finger presses a tablet or a touch laptop as it presses a phone. The press itself is the preset's fill shift on
 * every button (DESIGN.md, "Motion"), so the classes pull no framework into a component's chunk.
 */
const touchTarget = { minHeight: 'tap', minWidth: 'tap' } as const

const press = {
  transitionProperty: 'background-color, color, border-color, opacity',
  transitionDuration: 'fast',
  transitionTimingFunction: 'out',
  phone: touchTarget,
  touch: touchTarget,
} as const

const base = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'transparent',
  // A native button paints the platform's button face under a fill of its own: on the Linux runner that is #6b6b6b, so a
  // dark-mode `×` measured 2.07:1 against it (redesign.system.test.ts, contrast check). The recipe resets it the same
  // way; the variants below that carry a fill override it.
  backgroundColor: 'transparent',
  borderRadius: 'md',
  // A button does not inherit the page's font, so name it: the views' sans, medium weight, one line.
  fontFamily: 'sans',
  fontWeight: 'medium',
  lineHeight: 'none',
  textAlign: 'center',
  textDecoration: 'none',
  whiteSpace: 'nowrap',
  verticalAlign: 'middle',
  cursor: 'pointer',
  _disabled: { opacity: 0.5, cursor: 'not-allowed' },
} as const

const sizeSm = { minHeight: 'control-sm', paddingInline: 1.25, gap: 0.5, fontSize: 'sm' } as const
const sizeMd = { minHeight: 'control-md', paddingInline: 1.5, gap: 1, fontSize: 'md' } as const

/** The icon forms hide their words past the box; the accessible name stays on the control (`aria-label`). */
const squareMd = { width: 'control-md', minWidth: 'control-md', height: 'control-md', padding: 0, gap: 0, $raw: { fontSize: '0' } } as const
const squareSm = { width: 'control-sm', minWidth: 'control-sm', height: 'control-sm', padding: 0, gap: 0, $raw: { fontSize: '0' } } as const
/** A header's dense square: 30 px under a hovering pointer, a 44 px target where a finger presses it. */
const squareHeader = {
  width: '30px',
  minWidth: '30px',
  height: '30px',
  minHeight: '30px',
  padding: 0,
  gap: 0,
  $raw: { fontSize: '0' },
  touch: { minWidth: 'tap', minHeight: 'tap' },
} as const

/**
 * A filled button's hover moves its fill away from the page: the inverse fill (the page's ink, inverted) blends toward
 * the surface, the accent blends toward the ink. Tokens only — the preset has no `accent-hover` fill yet.
 */
const primaryHover = { $raw: { backgroundColor: 'color-mix(in oklab, var(--notre-color-fg) 85%, var(--notre-color-bg))' } } as const
const accentHover = { $raw: { backgroundColor: 'color-mix(in oklab, var(--notre-color-accent) 90%, var(--notre-color-fg))' } } as const
/**
 * A filled button's press: its fill a step deeper than at rest and its raised edge gone, as a macOS push button sinks,
 * without the preset's ink wash, which shows nothing on an ink fill (the raised and ghost variants keep the wash). A
 * lighter fill read as disabled (visual council). Declared under the hover too, so a pointer's press outranks its own
 * hover; a finger, which has no hover, gets the plain one.
 */
const primaryPress = {
  backgroundImage: 'none',
  boxShadow: 'none',
  $raw: { backgroundColor: 'color-mix(in oklab, var(--notre-color-fg) 78%, black)' },
} as const
const accentPress = {
  backgroundImage: 'none',
  boxShadow: 'none',
  $raw: { backgroundColor: 'color-mix(in oklab, var(--notre-color-accent) 78%, black)' },
} as const

/** The raised edge a filled or outlined button carries (DESIGN.md, "Radius and elevation": elevation `control`). */
const raisedEdge = { boxShadow: 'control' } as const

export const buttonClasses = {
  // DSH's round `+`: 32 px, quiet until hovered.
  composerPlus: css.class({
    // A narrow row takes the room from the chips beside it.
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    // Round in every pane: a full row takes its room from the model's name.
    flex: 'none',
    width: 'control-md',
    height: 'control-md',
    padding: 0,
    border: 0,
    borderRadius: 'full',
    backgroundColor: 'bg-hover',
    color: 'fg',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-active' },
    '&[data-popup-open]': { backgroundColor: 'bg-active' },
    phone: { width: 'tap', height: 'tap' },
    touch: { width: 'tap', height: 'tap' },
    // Under either phone setting the plus is bare: no fill, no border, a 20 px glyph in its 44 px target.
    // `web.composerStart: clip`: a bare paperclip, like the phone's plus.
    ':is([data-phone-header="project"], [data-new-page-choosers], [data-composer-start="clip"]) &': {
      backgroundColor: 'transparent',
      color: 'fg-muted',
      '& > span': { width: '20px', height: '20px' },
    },
    // On a wide screen the paperclip is a small square button with an 8 px corner and a 16 px glyph (t3code's).
    '[data-composer-start="clip"] &': {
      '&:not([data-phone] *)': {
        width: '28px',
        height: '28px',
        $raw: { borderRadius: '8px' },
        _hover: { backgroundColor: 'bg-hover', color: 'fg' },
        '& > span': { width: '16px', height: '16px' },
        touch: { width: 'tap', height: 'tap' },
      },
    },
  }),
  /** The main action: the page's ink as the fill, the page as the text. */
  primary: css.class(base, press, sizeMd, raisedEdge, {
    backgroundColor: 'fg',
    color: 'bg',
    _hover: { ...primaryHover, _active: primaryPress },
    _active: primaryPress,
  }),
  primarySm: css.class(base, press, sizeSm, raisedEdge, {
    backgroundColor: 'fg',
    color: 'bg',
    _hover: { ...primaryHover, _active: primaryPress },
    _active: primaryPress,
  }),
  accent: css.class(base, press, sizeMd, raisedEdge, {
    backgroundColor: 'accent',
    color: 'bg',
    _hover: { ...accentHover, _active: accentPress },
    _active: accentPress,
  }),
  accentSm: css.class(base, press, sizeSm, raisedEdge, {
    backgroundColor: 'accent',
    color: 'bg',
    _hover: { ...accentHover, _active: accentPress },
    _active: accentPress,
  }),
  /** The secondary action: a raised surface with a hairline. */
  secondary: css.class(base, press, sizeMd, raisedEdge, {
    backgroundColor: 'bg-raised',
    color: 'fg',
    borderColor: 'border-strong',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  secondarySm: css.class(base, press, sizeSm, raisedEdge, {
    backgroundColor: 'bg-raised',
    color: 'fg',
    borderColor: 'border-strong',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  /**
   * A choice that answers a question in one press, on the run card and in the inbox alike: a strong secondary, its label
   * over its hint (`choiceHint`), bordered at rest, filled under the pointer, the accent edge once pressed.
   */
  choice: css.class(base, press, sizeMd, raisedEdge, {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 0.25,
    paddingBlock: 0.5,
    lineHeight: 'snug',
    textAlign: 'start',
    whiteSpace: 'normal',
    backgroundColor: 'bg-raised',
    color: 'fg',
    borderColor: 'border-strong',
    _hover: { backgroundColor: 'bg-hover', borderColor: 'fg-subtle' },
    '&[aria-pressed="true"]': { borderColor: 'accent' },
  }),
  /** A choice's hint under its label: the muted ink, which keeps 4.5:1 on the choice's rest and hover fills. */
  choiceHint: css.class({ color: 'fg-muted', fontSize: '2xs', fontWeight: 'normal' }),
  /** Text on the page: toolbars, rows, the dialog's dismissive action. */
  ghost: css.class(base, press, sizeMd, { color: 'fg', _hover: { backgroundColor: 'bg-hover' } }),
  ghostSm: css.class(base, press, sizeSm, {
    // Compact's 28 px control is md. Phones and touch screens keep the larger tap target.
    densityCompact: { wide: { hoverable: { minHeight: 'control-md' } } },
    color: 'fg',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  /** A destructive action states its tone at rest, not only under the pointer. */
  danger: css.class(base, press, sizeSm, { color: 'danger-ink', borderColor: 'danger', _hover: { backgroundColor: 'danger-subtle' } }),
  dangerGhost: css.class(base, press, sizeSm, { color: 'danger-ink', _hover: { backgroundColor: 'danger-subtle' } }),
  /** An icon alone in a transparent square; the words stay the accessible name, so pass `aria-label`. */
  icon: css.class(base, press, squareMd, { color: 'fg-muted', _hover: { backgroundColor: 'bg-hover', color: 'fg' } }),
  iconSm: css.class(base, press, squareSm, { color: 'fg-muted', _hover: { backgroundColor: 'bg-hover', color: 'fg' } }),
  iconHeader: css.class(base, press, squareHeader, { color: 'fg-muted', _hover: { backgroundColor: 'bg-hover', color: 'fg' } }),
  /** A square with a face, for a toolbar's icon button that must show its edge. */
  iconSquare: css.class(base, press, squareMd, raisedEdge, {
    backgroundColor: 'bg-raised',
    color: 'fg',
    borderColor: 'border-strong',
    _hover: { backgroundColor: 'bg-hover' },
  }),
} as const
