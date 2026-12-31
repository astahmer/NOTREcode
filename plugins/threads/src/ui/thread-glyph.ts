import type { Html } from '@effect/ui/html'
import { crossGlyph, diamondGlyph, dotGlyph, tickGlyph } from '@notrecode/web-plugin/status-glyph'
import { css } from '@notrecode/design/css'

/**
 * The row's state glyph: an amber dot with a halo while a run waits on the person, a still accent dot while a turn
 * works (owner 2026-12-16: no spinner anywhere), the same accent as a ring while only its subagents work, a grey hollow ring once the last turn finished, a green check once the thread is
 * done or settled, a red cross when it failed. Its words stay for a screen reader.
 */
const style = css.class({
  flex: 'none',
  display: 'grid',
  placeItems: 'center',
  // The design's status column: 8 px, the dots fill it and the check and cross spill over it.
  width: '8px',
  height: '14px',
  overflow: 'visible',
  color: 'success-ink',
  lineHeight: 'none',
  // The mark is drawn, the words are the element's text: a screen reader reads them, the eye reads the mark.
  fontSize: 0,
  '&::before': { content: 'attr(data-mark)', fontWeight: 'semibold', fontSize: 'xs' },
  '&[data-state="running"]::before, &[data-state="working"]::before': {
    content: '""',
    width: '8px',
    height: '8px',
    borderRadius: 'full',
    backgroundColor: 'accent',
  },
  // At work through its subagents alone: the running dot's blue, hollow, so the solid dots are the turns that run.
  '&[data-state="subagents"]::before': {
    content: '""',
    width: '8px',
    height: '8px',
    boxSizing: 'border-box',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'full',
  },
  // A run waiting on the person: the one mark that asks for something, so it alone wears a halo.
  '&[data-state="waiting"]::before': {
    content: '""',
    width: '8px',
    height: '8px',
    borderRadius: 'full',
    backgroundColor: 'warning',
    $raw: { boxShadow: '0 0 0 3px color-mix(in srgb, var(--notre-color-warning) 16%, transparent)' },
  },
  // Waiting on background CLI jobs: a hollow amber ring, neither the accent of work in progress nor the halo of a wait on the person.
  '&[data-state="background"]::before': {
    content: '""',
    width: '8px',
    height: '8px',
    boxSizing: 'border-box',
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: 'warning',
    borderRadius: 'full',
  },
  // A finished turn is not a done thread: a hollow ring, so the check means done alone (user report 2026-12-21: an idle
  // thread's check read as done). Grey and thinner than the background commands' amber ring.
  '&[data-state="idle"]::before': {
    content: '""',
    width: '8px',
    height: '8px',
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'fg-muted',
    boxSizing: 'border-box',
  },
  // Not checked yet: the finished ring's size in four dashes, where the state comes, so nothing moves when it does. The gaps
  // stand on the diagonals: dashes there read as the corners of a crop mark.
  '&[data-state="unchecked"]::before': {
    content: '""',
    width: '8px',
    height: '8px',
    borderRadius: 'full',
    $raw: {
      background: 'repeating-conic-gradient(from -30deg, var(--notre-color-fg-muted) 0 60deg, transparent 60deg 90deg)',
      mask: 'radial-gradient(circle closest-side, transparent calc(100% - 1.75px), black calc(100% - 1.25px))',
    },
  },
  '&[data-state="failed"]': { color: 'danger-ink' },
  // A phone's row is read at arm's length: a larger mark, in the desktop's colours (a waiting thread is amber on both).
  phone: {
    width: '18px',
    height: '18px',
    '&::before': { fontSize: 'base' },
    '&[data-state="waiting"]::before': { content: '""', width: '10px', height: '10px', borderRadius: 'full' },
  },
})

/** Each state's mark and the words a screen reader reads for it. */
const marks = {
  failed: ['✕', 'The last turn failed'],
  working: ['', 'A turn is running'],
  subagents: ['', 'Its subagents are running'],
  waiting: ['', 'Waiting for you'],
  done: ['✓', 'Done'],
  idle: ['', 'Finished'],
} as const

/** What a row's state shape says, without colour. */
export type ThreadShape = 'waiting' | 'working' | 'failed' | 'finished'

const shapeGlyphs = { waiting: diamondGlyph, working: dotGlyph, failed: crossGlyph, finished: tickGlyph } as const

/** The quiet row's state shape: a diamond waits on the person, a dot works, a cross failed, a check finished. */
export const shapeGlyph = <M>(h: Html.H<M>, shape: ThreadShape) => shapeGlyphs[shape](h).attr('data-part', 'row-glyph').attr('data-shape', shape)

/** The thread state glyph the thread list and the header's breadcrumb share. */
export class ThreadGlyph {
  static readonly style = style
  static readonly marks = marks
}
