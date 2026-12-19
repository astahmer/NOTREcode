import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog's guard rows. */
export const guardExposures: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'guards.list' },
  { _tag: 'Tool', operation: 'guards.get' },
  { _tag: 'Tool', operation: 'guards.eval' },
  { _tag: 'Tool', operation: 'guards.create' },
  { _tag: 'Tool', operation: 'guards.revise' },
]
