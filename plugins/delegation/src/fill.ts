/** What one `delegation.fill` would start, and why it starts nothing when it cannot. */
export interface FillPlan {
  readonly start: number
  readonly refused: 'none' | 'atTarget' | 'load' | 'loadUnknown' | 'emptyQueue'
}

/**
 * How many ready items a fill starts: the gap to `target`, capped by the ready queue and `max`, never negative. A load
 * at or past `loadBelow` or unknown starts nothing; a full band or an empty queue starts nothing and says so.
 */
export const planFill = (input: {
  readonly active: number
  readonly target: number
  readonly load: number | null
  readonly loadBelow: number
  readonly ready: number
  readonly max: number
}): FillPlan => {
  if (input.load === null) return { start: 0, refused: 'loadUnknown' }
  if (input.load >= input.loadBelow) return { start: 0, refused: 'load' }
  const deficit = input.target - input.active
  if (deficit <= 0) return { start: 0, refused: 'atTarget' }
  if (input.ready <= 0) return { start: 0, refused: 'emptyQueue' }

  return { start: Math.max(0, Math.min(deficit, input.ready, input.max)), refused: 'none' }
}
