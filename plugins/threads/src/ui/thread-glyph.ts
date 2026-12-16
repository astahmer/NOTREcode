import { css } from '@notrecode/design/css'

/**
 * The row's state glyph (DSH's): a ring that pulses while a turn works, a half ring while it waits, a cross when it
 * failed, a check when done, an empty ring when idle. Its words stay for a screen reader.
 */
const style = css.class({
  flex: 'none',
  display: 'grid',
  placeItems: 'center',
  width: '14px',
  height: '14px',
  color: 'fg-subtle',
  lineHeight: 'none',
  // The mark is drawn, the words are the element's text: a screen reader reads them, the eye reads the mark.
  fontSize: 0,
  '&::before': { content: 'attr(data-mark)', fontSize: 'sm' },
  // A working turn spins, as DSH's and Linear's working rows do: a pulsing dotted ring read as idle (owner 2026-12-11).
  '&[data-state="running"]::before, &[data-state="working"]::before': {
    content: '""',
    boxSizing: 'border-box',
    width: '11px',
    height: '11px',
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderTopColor: 'accent',
    borderRadius: 'full',
    animation: 'spin 0.9s linear infinite',
  },
  '&[data-state="waiting"]': { color: 'warning-ink' },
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
  working: ['◌', 'A turn is running'],
  waiting: ['◔', 'Waiting for you'],
  done: ['✓', 'Done'],
  idle: ['○', 'Idle'],
} as const

/** The thread state glyph the thread list and the header's breadcrumb share. */
export class ThreadGlyph {
  static readonly style = style
  static readonly marks = marks
}
