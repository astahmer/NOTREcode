/* oxlint-disable antislop/no-export-bag -- one placement seam: the tooltip host and the walkthrough host share these geometry types and the one placement function. */
/**
 * Where a small floating card goes beside the control it belongs to: the tooltip (`tips.ts`) and a walkthrough's card
 * share the same rule. It prefers its side, flips to the opposite side when its own has no room, hangs from the control's
 * leading edge (`align: 'start'`) or centres on it, and is clamped inside the window.
 */
export type Side = 'right' | 'left' | 'top' | 'bottom'
export type Align = 'center' | 'start'
export type Box = {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}
export type Size = { readonly width: number; readonly height: number }

/** The gap between the control and the bubble or card, and to the window's edge, unless a caller names its own. */
const placementGap = 6

const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } satisfies Readonly<Record<Side, Side>>

const clamp = (input: { readonly at: number; readonly size: number; readonly room: number; readonly gap: number }) =>
  Math.min(Math.max(input.gap, input.at), input.room - input.size - input.gap)

/** Where a floating box goes beside its anchor: preferred side, flipped when it has no room, kept inside the window. */
export const placeBeside = (input: {
  readonly anchor: Box
  readonly tip: Size
  readonly side: Side
  readonly align: Align
  readonly viewport: Size
  readonly gap?: number
}) => {
  const gap = input.gap ?? placementGap
  const { anchor, tip, viewport } = input
  const room = {
    top: anchor.top - gap - tip.height >= gap,
    bottom: anchor.bottom + gap + tip.height <= viewport.height - gap,
    left: anchor.left - gap - tip.width >= gap,
    right: anchor.right + gap + tip.width <= viewport.width - gap,
  } satisfies Readonly<Record<Side, boolean>>
  const side = room[input.side] || !room[opposite[input.side]] ? input.side : opposite[input.side]
  const across = input.align === 'start' ? anchor.left : anchor.left + anchor.width / 2 - tip.width / 2
  const down = input.align === 'start' ? anchor.top : anchor.top + anchor.height / 2 - tip.height / 2
  const at = {
    right: { left: anchor.right + gap, top: down },
    left: { left: anchor.left - gap - tip.width, top: down },
    top: { left: across, top: anchor.top - gap - tip.height },
    bottom: { left: across, top: anchor.bottom + gap },
  } satisfies Readonly<Record<Side, { readonly left: number; readonly top: number }>>
  return {
    left: clamp({ at: at[side].left, size: tip.width, room: viewport.width, gap }),
    top: clamp({ at: at[side].top, size: tip.height, room: viewport.height, gap }),
  }
}
