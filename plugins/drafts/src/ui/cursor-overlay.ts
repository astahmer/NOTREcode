import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Schema } from 'effect'
import { css } from '@notrecode/design/css'
import type { Caret, CursorProfile } from './composer-cursors.ts'
import type { DraftField } from './draft-field.ts'
import { makePerfectCursor, type PerfectCursor, type PerfectCursorOptions } from './perfect-cursor.ts'

/**
 * The carets of a shared draft, drawn over its field (plan invite-collab C7). The overlay is plain DOM: the composer
 * binder (`composer-binder.ts`) mounts it on its own `[data-part="composer-cursors"]` div, and a test mounts it
 * standalone on a real field.
 *
 * A caret's position comes from the field's own layout: a hidden copy of the textarea holds the text before the caret
 * and one marker character, so its font, padding, border and wrapping are the textarea's. The overlay itself is fixed, so
 * a host's layout cannot move the carets. Names and colors come from `participants.resolve`; until it answers, a caret is
 * labelled with presence's name or with the participant id, so a caret never disappears because a profile is missing.
 */

/** Where a caret sits: viewport coordinates, and the line height it is drawn with. */
export interface CaretPoint {
  readonly left: number
  readonly top: number
  readonly height: number
}

const overlayStyle = css.class({ position: 'fixed', inset: 0, zIndex: 30, pointerEvents: 'none' })

const caretStyle = css.class({ position: 'fixed', width: '2px', borderRadius: 'full' })

const labelStyle = css.class({
  position: 'absolute',
  bottom: '100%',
  left: 0,
  paddingInline: 0.5,
  borderRadius: 'xs',
  fontSize: '3xs',
  lineHeight: 1.2,
  whiteSpace: 'nowrap',
})

const tintOf = {
  cobalt: {
    caret: css.class({ backgroundColor: 'accent' }),
    label: css.class({ backgroundColor: 'accent', color: 'accent-ink' }),
  },
  green: {
    caret: css.class({ backgroundColor: 'success' }),
    label: css.class({ backgroundColor: 'success', color: 'success-ink' }),
  },
  ink: {
    caret: css.class({ backgroundColor: 'fg' }),
    label: css.class({ backgroundColor: 'fg', color: 'bg' }),
  },
} satisfies Record<CursorProfile['color'], { readonly caret: string; readonly label: string }>

const mirrorProperties = [
  'boxSizing',
  'width',
  'height',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'fontVariant',
  'lineHeight',
  'letterSpacing',
  'wordSpacing',
  'textTransform',
  'textIndent',
  'tabSize',
] as const

const kebab = (property: string): string => property.replace(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`)

/** The height of one line in this field: the marker's own box, else the style's line height, else the font size. */
const lineHeightOf = (marker: CaretPoint, style: CSSStyleDeclaration): number => {
  if (marker.height > 0) return marker.height
  const lineHeight = Number.parseFloat(style.lineHeight)
  if (lineHeight > 0) return lineHeight
  const fontSize = Number.parseFloat(style.fontSize)
  if (fontSize > 0) return fontSize * 1.2
  return 16
}

/**
 * Where the caret sits when it is at `index` of the field's text, measured from the field itself: a hidden copy of the
 * field holds the text before the caret and one marker character, so wrapping, padding, border and font are the
 * textarea's own. The copy is fixed over the field, so a page scroll or a parent transform does not skew the answer.
 */
const caretPoint = (field: DraftField, index: number): CaretPoint => {
  // The composer's editor measures its own caret: its references are narrower than the tokens they stand for.
  if (field.caretRect !== undefined) {
    const caret = field.caretRect(index)
    return { left: caret.left, top: caret.top, height: lineHeightOf({ left: 0, top: 0, height: caret.height }, globalThis.getComputedStyle(field)) }
  }
  const rect = field.getBoundingClientRect()
  const style = globalThis.getComputedStyle(field)
  const mirror = document.createElement('div')
  for (const property of mirrorProperties) mirror.style.setProperty(kebab(property), style.getPropertyValue(kebab(property)))
  mirror.style.position = 'fixed'
  mirror.style.left = `${rect.left}px`
  mirror.style.top = `${rect.top}px`
  mirror.style.visibility = 'hidden'
  mirror.style.pointerEvents = 'none'
  mirror.style.overflow = 'hidden'
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.wordWrap = 'break-word'
  mirror.textContent = field.value.slice(0, index)
  const marker = document.createElement('span')
  marker.textContent = field.value.slice(index, index + 1) || '\u200b'
  mirror.append(marker)
  document.body.append(mirror)
  const markerRect = marker.getBoundingClientRect()
  mirror.remove()
  return {
    left: markerRect.left - field.scrollLeft,
    top: markerRect.top - field.scrollTop,
    height: lineHeightOf({ left: 0, top: 0, height: markerRect.height }, style),
  }
}

const CursorProfileAnswer = Schema.Struct({
  profiles: Schema.Array(
    Schema.Struct({
      participant: Schema.String,
      name: Schema.String,
      color: Schema.String,
    }),
  ),
})

const colorOf = (color: string): CursorProfile['color'] => (color === 'green' || color === 'ink' ? color : 'cobalt')

/**
 * Names and colors for the participants of the carets on screen, read from `participants.resolve` by id. The profile
 * package is the plugin's, not the web app's, so the answer is decoded here (the same shape `participant-chip.ts`
 * documents), and a server without the plugin leaves a caret labelled with its participant id.
 */
const resolveProfiles = (options: {
  readonly invokeById: TransportClient['invokeById']
  readonly ids: ReadonlyArray<string>
}): Effect.Effect<ReadonlyMap<string, CursorProfile>, unknown> =>
  options.invokeById('participants.resolve', { ids: options.ids }).pipe(
    Effect.flatMap(answer => Schema.decodeUnknownEffect(CursorProfileAnswer)(answer)),
    Effect.map(answer => new Map(answer.profiles.map(profile => [profile.participant, { name: profile.name, color: colorOf(profile.color) }]))),
  )

/** A cache of resolved profiles: `learn` asks for the participants it does not know yet, `changed` redraws once they arrive. */
const makeProfiles = (options: {
  readonly resolve: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, CursorProfile>, unknown>
  readonly changed: () => void
}) => {
  const known = new Map<string, CursorProfile>()
  const pending = new Set<string>()
  return {
    profileOf: (participant: string): CursorProfile | undefined => known.get(participant),
    learn: (carets: ReadonlyArray<Caret>): void => {
      const missing = [...new Set(carets.map(caret => caret.participant.id))].filter(id => id !== '' && !known.has(id) && !pending.has(id))
      if (missing.length === 0) return
      for (const id of missing) pending.add(id)
      Effect.runFork(
        options.resolve(missing).pipe(
          Effect.match({
            // A caret never disappears because its name could not be read: it keeps the participant id as its label.
            onFailure: () => Effect.sync(() => missing.forEach(id => pending.delete(id))),
            onSuccess: profiles =>
              Effect.sync(() => {
                missing.forEach(id => pending.delete(id))
                for (const [id, profile] of profiles) known.set(id, profile)
                options.changed()
              }),
          }),
        ),
      )
    },
  }
}

/**
 * The clock and frames a caret glides on (`perfect-cursor.ts`): a remote caret is heard every ~120 ms, and drawn where
 * each update lands it would hop letter by letter; a move onto another line is drawn at once. `reduce` (the system's
 * reduced-motion setting) draws every move at once.
 */
type CaretMotion = Omit<PerfectCursorOptions, 'draw'> & { readonly reduce: boolean }

const pageMotion = (): CaretMotion => ({
  now: () => globalThis.performance.now(),
  frame: step => globalThis.requestAnimationFrame(step),
  cancelFrame: id => globalThis.cancelAnimationFrame(id),
  reduce: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
})

export interface CursorOverlayOptions {
  readonly field: DraftField
  /** The element the shell draws for the overlay (the composer's `[data-part="composer-cursors"]`); one is created when omitted. */
  readonly container?: HTMLElement | null | undefined
  readonly profileOf?: (participant: string) => CursorProfile | undefined
  /** The page's own clock and frames unless a test passes its own. */
  readonly motion?: CaretMotion
}

export interface CursorOverlay {
  /** Draws exactly these carets: one element per participant and session, updated in place. */
  readonly render: (carets: ReadonlyArray<Caret>) => void
  /** Redraws with the carets it last rendered, after a profile arrived. */
  readonly redraw: () => void
  readonly destroy: () => void
}

const caretKeyOf = (caret: Caret): string => `${caret.participant.id}\u0000${caret.session}`

/**
 * The caret layer over one field. Carets are keyed by participant and session and drawn in the fixed overlay, so the
 * host's layout does not move them; each one carries `[data-cursor-participant]` and a `[data-cursor-label]` naming the
 * person, and its color is the participant's own palette entry.
 */
export const createCursorOverlay = (options: CursorOverlayOptions): CursorOverlay => {
  const created = options.container === undefined || options.container === null
  const container = options.container ?? document.createElement('div')
  container.className = container.className === '' ? overlayStyle : `${container.className} ${overlayStyle}`
  if (container.dataset.part === undefined) container.dataset.part = 'composer-cursors'
  if (created) document.body.append(container)

  const motion = options.motion ?? pageMotion()
  const carets = new Map<string, HTMLElement>()
  const glides = new Map<string, PerfectCursor>()
  let shown: ReadonlyArray<Caret> = []

  /**
   * `left` and `top` are always where the caret is (what a test or the accessibility tree reads); the glide is a
   * `transform` offset from there back to where it is drawn on the way, so a frame moves the compositor's layer only.
   */
  const position = (element: HTMLElement, caret: Caret): void => {
    if (caret.index === null) return
    const point = caretPoint(options.field, caret.index)
    element.style.left = `${point.left}px`
    element.style.top = `${point.top}px`
    element.style.height = `${point.height}px`
    if (motion.reduce) return
    const key = caretKeyOf(caret)
    const glide =
      glides.get(key) ??
      makePerfectCursor({
        ...motion,
        draw: at => {
          const dx = at.x - Number.parseFloat(element.style.left)
          const dy = at.y - Number.parseFloat(element.style.top)
          element.style.transform = Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 ? '' : `translate(${dx}px, ${dy}px)`
        },
        // A caret onto another line jumps there, as Google Docs' and Figma's remote carets do: a glide would sweep it
        // across the text in between.
        teleports: (from, to) => Math.abs(from.y - to.y) >= Number.parseFloat(element.style.height) / 2,
      })
    glides.set(key, glide)
    glide.addPoint({ x: point.left, y: point.top })
  }

  const forget = (key: string): void => {
    glides.get(key)?.dispose()
    glides.delete(key)
  }

  const paint = (caret: Caret): HTMLElement => {
    const key = caretKeyOf(caret)
    const profile = options.profileOf?.(caret.participant.id)
    const color = profile?.color ?? 'cobalt'
    const label = profile?.name ?? caret.participant.id
    const existing = carets.get(key)
    if (existing !== undefined) {
      existing.className = `${caretStyle} ${tintOf[color].caret}`
      const text = existing.querySelector<HTMLElement>('[data-cursor-label]')
      if (text !== null) {
        text.className = `${labelStyle} ${tintOf[color].label}`
        text.textContent = label
      }
      position(existing, caret)
      return existing
    }
    const element = document.createElement('span')
    element.dataset.cursorParticipant = caret.participant.id
    element.className = `${caretStyle} ${tintOf[color].caret}`
    const text = document.createElement('span')
    text.dataset.cursorLabel = ''
    text.className = `${labelStyle} ${tintOf[color].label}`
    text.textContent = label
    element.append(text)
    position(element, caret)
    carets.set(key, element)
    container.append(element)
    return element
  }

  const render = (next: ReadonlyArray<Caret>): void => {
    shown = next
    const present = new Set<string>()
    for (const caret of next) {
      if (caret.index === null) continue
      present.add(caretKeyOf(caret))
      paint(caret)
    }
    for (const [key, element] of carets) {
      if (present.has(key)) continue
      element.remove()
      carets.delete(key)
      forget(key)
    }
  }

  return {
    render,
    redraw: () => render(shown),
    destroy: () => {
      for (const element of carets.values()) element.remove()
      carets.clear()
      for (const key of glides.keys()) forget(key)
      if (created) container.remove()
    },
  }
}

/**
 * The overlay as a composer or the draft panel uses it: the profile cache resolves names and colors through
 * `participants.resolve`, `nameOf` answers from presence until then, and `render` is what `bindDraft` calls.
 */
export const mountCursorOverlay = (options: {
  readonly field: DraftField
  readonly container?: HTMLElement | null | undefined
  readonly invokeById: TransportClient['invokeById']
  readonly nameOf?: (participant: string) => string | undefined
}): CursorOverlay => {
  const overlay = createCursorOverlay({
    field: options.field,
    container: options.container,
    profileOf: participant => {
      const profile = profiles.profileOf(participant)
      if (profile !== undefined) return profile
      const name = options.nameOf?.(participant)
      return name === undefined ? undefined : { name, color: 'ink' }
    },
  })
  const profiles = makeProfiles({
    resolve: ids => resolveProfiles({ invokeById: options.invokeById, ids }),
    changed: () => overlay.redraw(),
  })
  return {
    render: carets => {
      profiles.learn(carets)
      overlay.render(carets)
    },
    redraw: () => overlay.redraw(),
    destroy: () => overlay.destroy(),
  }
}
