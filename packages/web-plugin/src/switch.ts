import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'

const switchStyles = {
  target: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _disabled: { cursor: 'default', opacity: 0.6 },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: '44px', minWidth: '44px' },
    touch: { minHeight: '44px', minWidth: '44px' },
  }),
  track: css.class({
    position: 'relative',
    flex: 'none',
    width: '32px',
    height: '18px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '2px',
      left: '2px',
      width: '14px',
      height: '14px',
      borderRadius: 'round',
      backgroundColor: 'bg-raised',
      boxShadow: 'control',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
      transitionTimingFunction: 'out',
    },
    '[aria-checked="true"] > &': { backgroundColor: 'control-on', '&::after': { transform: 'translateX(14px)' } },
  }),
  // A card header's switch: a 26 × 14 track in a 24 px row, still a 44 px target under a finger. Whole classes, not
  // overrides: two atomic classes setting one property do not say which wins.
  smallTarget: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    minHeight: '24px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    _disabled: { cursor: 'default', opacity: 0.6 },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: '44px', minWidth: '44px', justifyContent: 'center' },
    touch: { minHeight: '44px', minWidth: '44px', justifyContent: 'center' },
  }),
  smallTrack: css.class({
    position: 'relative',
    flex: 'none',
    width: '26px',
    height: '14px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '2px',
      left: '2px',
      width: '10px',
      height: '10px',
      borderRadius: 'round',
      backgroundColor: 'bg-raised',
      boxShadow: 'control',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
      transitionTimingFunction: 'out',
    },
    '[aria-checked="true"] > &': { backgroundColor: 'control-on', '&::after': { transform: 'translateX(12px)' } },
  }),
  // The 32 × 18 track with a mouse, 44 × 26 under a finger: a list whose switch stands beside other thumb-sized buttons.
  touchTrack: css.class({
    position: 'relative',
    flex: 'none',
    width: '32px',
    height: '18px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    phone: { width: '44px', height: '26px' },
    touch: { width: '44px', height: '26px' },
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '2px',
      left: '2px',
      width: '14px',
      height: '14px',
      borderRadius: 'round',
      backgroundColor: 'bg-raised',
      boxShadow: 'control',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
      transitionTimingFunction: 'out',
      phone: { width: '22px', height: '22px' },
      touch: { width: '22px', height: '22px' },
    },
    '[aria-checked="true"] > &': {
      backgroundColor: 'control-on',
      '&::after': { transform: 'translateX(14px)', phone: { transform: 'translateX(18px)' }, touch: { transform: 'translateX(18px)' } },
    },
  }),
}

const trackOf = (size: 'small' | 'touch' | undefined) => {
  if (size === 'small') return switchStyles.smallTrack

  return size === 'touch' ? switchStyles.touchTrack : switchStyles.track
}

/** The 32 × 18 track alone, for a row that is itself the switch, as a menu's account row. */
export const switchTrack = switchStyles.track

/**
 * DSH's settings switch (a 32 × 18 track), with its words before it when `showLabel`: the AI accounts' "Show this
 * account" and the MCP servers' on/off share it (golden rule 15). A 44 px target on a phone and a touch screen.
 */
export const switchControl = <M>(
  h: Html.Tags<M>,
  input: {
    readonly id: string
    readonly label: string
    readonly checked: boolean
    readonly onToggle: M
    readonly disabled?: boolean
    readonly showLabel: boolean
    /** The words after the track, as DSH's quota card writes "Enable account". */
    readonly labelAfter?: boolean
    /** The words beside the track when they are not its label, as a settings form's `On` and `Off`. */
    readonly text?: string
    /** `small`: the 26 × 14 track a card header carries beside its name. `touch`: a 44 × 26 track under a finger. */
    readonly size?: 'small' | 'touch'
  },
) =>
  h.button
    .attr('type', 'button')
    .attr('role', 'switch')
    .attr('id', input.id)
    .attr('aria-checked', String(input.checked))
    .attr('aria-label', input.label)
    .attr('disabled', input.disabled === true ? '' : undefined)
    .class(input.size === 'small' ? switchStyles.smallTarget : switchStyles.target)
    .on('click', input.onToggle)
    .children(
      ...(input.showLabel && input.labelAfter !== true ? [input.text ?? input.label] : []),
      h.span.class(trackOf(input.size)).attr('aria-hidden', 'true'),
      ...(input.showLabel && input.labelAfter === true ? [input.text ?? input.label] : []),
    )
