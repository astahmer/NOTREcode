import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { iconMasks } from './icons.ts'

/**
 * A padded heading's whole height, its hairline included, and so the scroll margin of the rows under it. `phoneStatus`
 * is the phone's 53 px plus the 44 px title of its Status sheet. Whole strings, because YumCSS folds no template string.
 */
const paddedHeight = { desktop: '41px', phone: '53px', phoneStatus: '97px' } as const

/**
 * One group's heading over its rows, shared by every list a person folds: the Workstream line's stages and the
 * Subagents list's states. A chevron that turns, the group's word, its count, and — the whole line — the press target,
 * with Enter and Space doing what a press does. It stays at the top of what scrolls while its rows pass under it, so it
 * is opaque and draws its own hairline. A folded group that holds a failure says so in its count's tone and stays
 * folded: a list that opened itself would move rows a person had put away.
 *
 * Linear's group header, taken from the Workstreams panel's own header, which draws the same line.
 */
export const groupHeading = {
  /** The line above a group's rows: sticky, opaque, one hairline under it. */
  head: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    minHeight: '32px',
    margin: 0,
    paddingInline: 0.5,
    backgroundColor: 'bg',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    // In the thread's open Status box the heading takes its rows' inset, so their words share one column.
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { paddingInlineStart: '40px' },
    // A phone's Status is a raised sheet whose own 44 px title stays at its top.
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { backgroundColor: 'bg-raised' },
    phone: { backgroundColor: 'bg' },
  }),
  /** The whole line folds its group: a chevron that turns, the word, the count. */
  toggle: css.class({
    display: 'flex',
    flex: 1,
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '&[aria-expanded="false"] > [data-group-chevron]': { transform: 'rotate(-90deg)' },
    phone: { minHeight: '44px' },
  }),
  chevron: css.class({
    width: '14px',
    height: '14px',
    flex: 'none',
    color: 'fg-subtle',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
  }),
  word: css.class({ fontWeight: 'medium' }),
  /**
   * A group's count: plain muted text after its word, tabular so two groups' counts line up. A folded group whose rows
   * hold a failure says so here, in the danger ink.
   */
  count: css.class({
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'normal',
    fontVariantNumeric: 'tabular-nums',
    '&[data-tone="danger"]': { color: 'danger-ink' },
  }),
  note: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  /**
   * A heading that is padded to its whole height (the turn's Subagents): the line is centred by `head`, its hairline is
   * inside that height. The rows' scroll margin (`rows`) reads the same constant, so the two cannot drift apart.
   */
  padded: css.class({
    boxSizing: 'border-box',
    height: paddedHeight.desktop,
    phone: { height: paddedHeight.phone },
  }),
  /**
   * The rows under a heading: a row reached from the keyboard stops below the heading, not under it. The margin is the
   * heading's whole height; a phone's Status adds its 44 px sheet title above.
   */
  rows: css.class({
    '& button': { scrollMarginTop: paddedHeight.desktop },
    phone: { '& button': { scrollMarginTop: paddedHeight.phone } },
    '[data-phone] [data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': {
      '& button': { scrollMarginTop: paddedHeight.phoneStatus },
    },
  }),
}

/** One group's heading: its words, how many rows it holds, and whether it is open. */
export interface GroupHeadingOptions<Msg> {
  /** The list the group sits in and the group's own key: together they name it for its rows (`aria-labelledby`). */
  readonly listId: string
  readonly group: string
  readonly label: string
  readonly count: number
  readonly open: boolean
  /** Sent when a press, Enter or Space folds or unfolds the group. */
  readonly onToggle: Msg
  /** A folded group that holds a failure says so in its count. */
  readonly failed?: boolean
  /** What the count cannot say, after it. */
  readonly note?: string
}

/** The heading's press target: what a caller puts in its own heading element, which keeps its own place. */
export const groupHeadingToggle = <Msg>(h: Html.H<Msg>, options: GroupHeadingOptions<Msg>) =>
  h.button
    .attr('type', 'button')
    .attr('id', `${options.listId}-${options.group}`)
    .attr('data-group-toggle', '')
    .attr('data-group', options.group)
    .attr('aria-expanded', options.open ? 'true' : 'false')
    .class(groupHeading.toggle)
    .on('click', options.onToggle)
    .children(
      h.span.attr('aria-hidden', 'true').attr('data-group-chevron', '').class(`${iconMasks.chevronDown} ${groupHeading.chevron}`),
      h.span.class(groupHeading.word).children(options.label),
      ' ',
      h.span
        .attr('data-group-count', String(options.count))
        .attr('data-tone', options.failed === true ? 'danger' : undefined)
        .class(groupHeading.count)
        .children(String(options.count)),
      options.note !== undefined && options.note !== '' && h.span.class(groupHeading.note).children(options.note),
    )
