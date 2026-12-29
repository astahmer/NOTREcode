import { Schema } from 'effect'
import type { ChecksState } from './pull-request.ts'

export const CheckOutcome = Schema.Literals(['success', 'failure', 'cancelled', 'pending', 'action-required', 'neutral', 'skipped'])
export type CheckOutcome = typeof CheckOutcome.Type

export const rollupChecksState = (outcomes: ReadonlyArray<CheckOutcome>): ChecksState => {
  if (outcomes.some(outcome => outcome === 'failure' || outcome === 'cancelled')) {
    return 'failing'
  }
  if (outcomes.some(outcome => outcome === 'pending' || outcome === 'action-required')) {
    return 'pending'
  }
  return outcomes.includes('success') ? 'passing' : 'none'
}
