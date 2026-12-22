import { css } from '@notrecode/design/css'

/**
 * The row's state glyph: an amber dot with a halo while a run waits on the person, a still accent dot while a turn
 * works (owner 2026-12-16: no spinner anywhere), a grey hollow ring once the last turn finished, a green check once the thread is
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
  '&::before': { content: 'attr(data-mark)', fontWeight: 'semibold', $raw: { fontSize: '12px' } },
  '&[data-state="running"]::before, &[data-state="working"]::before': {
    content: '""',
    width: '8px',
    height: '8px',
    borderRadius: 'full',
    backgroundColor: 'accent',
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
  // thread's check read as done). Grey and thinner than the background jobs' amber ring.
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
  '&[data-state="failed"]': { color: 'danger-ink' },
  // A phone's row is read at arm's length: a larger mark, and a waiting thread as a filled dot in the accent, the colour
  // of the unread count too: one colour says "look here" (visual council rounds 2 and 3).
  phone: {
    width: '18px',
    height: '18px',
    '&::before': { fontSize: 'base' },
    '&[data-state="waiting"]::before': { content: '""', width: '10px', height: '10px', borderRadius: 'full', backgroundColor: 'accent' },
  },
})

/** Each state's mark and the words a screen reader reads for it. */
const marks = {
  failed: ['✕', 'The last turn failed'],
  working: ['', 'A turn is running'],
  waiting: ['', 'Waiting for you'],
  done: ['✓', 'Done'],
  idle: ['', 'Finished'],
} as const

/** The thread state glyph the thread list and the header's breadcrumb share. */
export class ThreadGlyph {
  static readonly style = style
  static readonly marks = marks
}
