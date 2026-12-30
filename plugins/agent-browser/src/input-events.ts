import type { BrowserInputEvent } from './protocol.ts'

/**
 * Events that wait together, as the page needs them: of moves in a row only the last one counts, and wheel turns in a row
 * add up, so a slow link or a slow page skips steps instead of falling behind the hand.
 */
export const merged = (waiting: ReadonlyArray<BrowserInputEvent>): ReadonlyArray<BrowserInputEvent> => {
  const kept: Array<BrowserInputEvent> = []
  for (const event of waiting) {
    const last = kept.at(-1)
    if (event._tag === 'Move' && last?._tag === 'Move') kept[kept.length - 1] = event
    else if (event._tag === 'Wheel' && last?._tag === 'Wheel') kept[kept.length - 1] = { ...event, dx: last.dx + event.dx, dy: last.dy + event.dy }
    else kept.push(event)
  }

  return kept
}
