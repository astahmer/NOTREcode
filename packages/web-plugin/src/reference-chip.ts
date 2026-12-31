import { css } from '@notrecode/design/css'

/**
 * An inline reference in running text, as DSH draws one (`@dshfiles/rich-composer`'s `ReferenceChip`, MIT): a mention's
 * chip, a run's. Shared so every plugin's reference reads alike without depending on the threads plugin.
 */
export const chipStyles = {
  /**
   * DSH's inline reference: accent text in the line's own metrics, a 4 px inset and a tint only on hover, so the text
   * around it never moves. The label cuts with an ellipsis past 240 px. The 240 px sits on the label, not here: a percentage
   * cap counts as none while a bubble sizes to its content, so a long title pushed a phone's bubble past its edge.
   */
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: 0.5,
    maxWidth: '100%',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'xs',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    lineHeight: 'inherit',
    verticalAlign: 'baseline',
    textAlign: 'left',
    cursor: 'pointer',
    userSelect: 'none',
    boxDecorationBreak: 'clone',
    _hover: { backgroundColor: 'accent-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minWidth: 'tap', minHeight: 'tap', alignItems: 'center' },
    // The composer's reference an arrow picked (`composer-editor.ts`): the focus ring a sent message's button shows.
    '[data-picked] > &': { backgroundColor: 'accent-subtle', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&[data-state="pending"]': { color: 'fg-muted' },
    '&[data-state="gone"]': { color: 'danger-ink', textDecorationLine: 'line-through', opacity: 0.7 },
  }),
  /** The icon and label, as one part the hover card copies for its head. */
  face: css.class({ display: 'contents' }),
  icon: css.class({ flex: 'none', alignSelf: 'center', width: '14px', height: '14px' }),
  prefix: css.class({ flex: 'none', fontWeight: 'medium' }),
  label: css.class({ minWidth: 0, maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
}
