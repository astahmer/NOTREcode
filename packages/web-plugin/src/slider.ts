import type { Html } from '@effect/ui/html'
import { Slider } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'

/**
 * The band a person sets with two numbers, and the words it reads as when one of them is not a number at all: the
 * running agents' floor and ceiling (owner: "at least N and at most M"), and any other pair a form carries.
 *
 * It is the kit's headless `Slider` (`@effect/ui-kit#Slider`) with two thumbs, drawn once here (golden rule 16). Three
 * rules live in this file rather than in each view:
 *
 * - **A move is drawn, a release is written.** `Moved` reaches `onMove`, which the caller keeps as a draft and draws;
 *   `Committed` — the pointer let go, and each key — reaches `onCommit`, and only it writes. A settings write is thus one
 *   per finished gesture, never a burst for the pixels passed through, and the thumb follows the pointer because the
 *   caller hands the draft back in `values`.
 * - **No limit is its own last position**, one step past the highest honest number, so a stored ceiling of 20 on a 0–20
 *   track stays 20 while the floor moves, and the track grows to hold a stored ceiling above its default.
 * - **Only the number that changed is written**, so moving one thumb never rewrites the other setting.
 *
 * Keyboard, focus and the accessible names come from the kit's own range inputs: Tab moves between the two thumbs and
 * one arrow key moves one of them by `step`. Each thumb reads its words — "Off", "No limit", else the number — as its
 * `aria-valuetext`, so a screen reader says what the eye sees.
 */

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, width: '100%', minWidth: 0 }),
  words: css.class({ display: 'flex', justifyContent: 'space-between', gap: 1, fontSize: 'sm', fontWeight: 'medium' }),
  control: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    minWidth: 0,
    touchAction: 'none',
  }),
  single: css.class({
    height: '24px',
    phone: { height: '44px' },
    touch: { height: '44px' },
  }),
  track: css.class({
    position: 'absolute',
    left: 0,
    right: 0,
    height: '4px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
  }),
  indicator: css.class({
    position: 'absolute',
    height: '4px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    left: 'var(--slider-indicator-start)',
    width: 'var(--slider-indicator-size)',
  }),
  muted: css.class({ opacity: 0.25 }),
  // The two native inputs stay in tab order even when their targets coincide.
  thumb: css.class({
    position: 'absolute',
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 'round',
    _focusWithin: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    width: '18px',
    height: '18px',
    left: 'var(--slider-thumb-position)',
    transform: 'translateX(-50%)',
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
  dot: css.class({
    width: '14px',
    height: '14px',
    phone: { width: '18px', height: '18px' },
    touch: { width: '18px', height: '18px' },
    borderRadius: 'round',
    backgroundColor: 'bg-raised',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent',
    boxShadow: 'control',
  }),
}

/** What a finished gesture writes: only the numbers that changed. */
export interface BandWrite {
  readonly low?: number
  readonly high?: number | null
}

const off = 'Off'
const noLimit = 'No limit'

export class Band {
  /** The pair as words: a floor of 0 is off, and a `null` ceiling is no limit, never a number we made up. */
  static readonly words = (values: readonly [number, number | null]): readonly [string, string] => [
    values[0] === 0 ? off : String(values[0]),
    values[1] === null ? noLimit : String(values[1]),
  ]

  /** The top of the track: the default, or a stored number above it, so a real limit is never folded into no limit. */
  static readonly top = (values: readonly [number, number | null], top: number): number => Math.max(top, values[0], values[1] ?? 0)

  /**
   * What a release writes, from the pair on screen and the pair the kit reports: the floor clamped to the honest numbers,
   * the ceiling at no limit when it sits past the top and at least `highAtLeast` otherwise, and nothing at all for a value
   * that did not change.
   */
  static readonly commit = (input: {
    /** What is saved today: a release is measured against this, never against the draft the caller draws. */
    readonly stored: readonly [number, number | null]
    readonly next: readonly [number, number]
    readonly top: number
    readonly lowAtLeast: number
    readonly highAtLeast: number
  }): BandWrite => {
    const low = Math.min(Math.max(input.next[0], input.lowAtLeast), input.top)
    const high = input.next[1] > input.top ? null : Math.max(input.next[1], input.highAtLeast)
    return { ...(low === input.stored[0] ? {} : { low }), ...(high === input.stored[1] ? {} : { high }) }
  }
}

/** What the kit reports as the pair: a position past the top is no limit. */
const pairOf = (positions: readonly number[], top: number): readonly [number, number | null] => [
  Math.min(positions[0] ?? 0, top),
  (positions[1] ?? top) > top ? null : (positions[1] ?? top),
]

export const bandSlider = <M>(
  h: Html.H<M>,
  input: {
    /** Unique in its view: the kit keeps the dragged and the focused thumb under this name. */
    readonly key: string
    /** What to draw: the caller's draft while a thumb is dragged, else the stored pair. */
    readonly values: readonly [number, number | null]
    /** What is saved today. Required, so no view can forget it and silently write nothing. */
    readonly stored: readonly [number, number | null]
    /** The bottom of the track; the floor never goes below it. */
    readonly min?: number
    /** The highest honest number; a ceiling of `null` sits one step past it. */
    readonly top?: number
    readonly step?: number
    /** The least the ceiling may be, since a maximum of 0 is not a maximum: 1 by default. */
    readonly highAtLeast?: number
    /** The names of the two thumbs, as a screen reader reads them: `Minimum`, `Maximum`. */
    readonly labels?: readonly [string, string]
    /** What is drawn beside them, and read for each thumb: `Off`, `No limit`. */
    readonly words?: { readonly off?: string; readonly noLimit?: string }
    readonly disabled?: boolean
    /** Each pair the user drags or keys to: the caller keeps it as a draft and draws it; nothing is written. */
    readonly onMove: (values: readonly [number, number | null]) => M
    /** A finished gesture: only the numbers that changed. */
    readonly onCommit: (write: BandWrite) => M
  },
) => {
  const min = input.min ?? 0
  const stored = input.stored
  // The track's scale comes from what is saved, never from the draft: a dragged ceiling must not shrink the track under
  // the pointer.
  const top = Band.top(stored, input.top ?? 20)
  const step = input.step ?? 1
  const highAtLeast = input.highAtLeast ?? 1
  const labels = input.labels ?? ['Minimum', 'Maximum']
  const words = Band.words(input.values)
  const drawn: readonly [number, number] = [Math.min(input.values[0], top), input.values[1] === null ? top + step : input.values[1]]

  const coincident = drawn[0] === drawn[1]
  return Slider(h, {
    key: input.key,
    props: {
      value: drawn,
      min,
      max: top + step,
      step,
      minStepsBetweenValues: 0,
      // The kit swaps the dragged index on crossing. Only a gesture starting on a
      // shared ring may choose either side. Keys still address their own input.
      thumbCollisionBehavior: stored[0] === stored[1] ? 'swap' : 'none',
      disabled: input.disabled ?? false,
    },
    onEmit: {
      Moved: ({ value }) => input.onMove(pairOf(Array.isArray(value) ? [...value] : [value, drawn[1]], top)),
      Committed: ({ value }) =>
        input.onCommit(
          Band.commit({
            stored,
            next: Array.isArray(value) ? [value[0] ?? drawn[0], value[1] ?? drawn[1]] : [value, drawn[1]],
            top,
            lowAtLeast: min,
            highAtLeast,
          }),
        ),
    },
    view: slider =>
      slider.root(h.div.class(styles.root).attr('data-key', input.key)).children(
        slider.control(h.div.class(styles.control, styles.single)).children(
          slider
            .track(h.div.class(styles.track))
            .children(slider.indicator(h.div.class(styles.indicator, input.values[0] === min && input.values[1] === null ? styles.muted : ''))),
          slider
            .thumb({
              element: h.div.class(styles.thumb),
              input: h.input.attr('aria-label', labels[0]).attr('aria-valuetext', input.values[0] === 0 ? (input.words?.off ?? off) : words[0]),
              index: 0,
            })
            .children(!coincident && h.span.class(styles.dot).attr('aria-hidden', 'true')),
          slider
            .thumb({
              element: h.div.class(styles.thumb),
              input: h.input.attr('aria-label', labels[1]).attr('aria-valuetext', input.values[1] === null ? (input.words?.noLimit ?? noLimit) : words[1]),
              index: 1,
            })
            .children(h.span.class(styles.dot).attr('aria-hidden', 'true')),
        ),
      ),
  })
}

/** The two numbers as words, above the control: `Off · No limit`, `4 · 10`. */
export const bandSliderWords = <M>(
  h: Html.H<M>,
  input: { readonly values: readonly [number, number | null]; readonly off?: string; readonly noLimit?: string },
) => {
  const words = Band.words(input.values)
  return h.div
    .class(styles.words)
    .children(
      h.span.attr('data-band', 'minimum').children(input.values[0] === 0 ? (input.off ?? off) : words[0]),
      h.span.attr('data-band', 'maximum').children(input.values[1] === null ? (input.noLimit ?? noLimit) : words[1]),
    )
}
