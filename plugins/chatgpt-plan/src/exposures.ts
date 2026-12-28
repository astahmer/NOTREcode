import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { planCancelSignIn, planCompleteSignIn, planSignIn, planSignOut, planStatus } from './contracts.ts'

const settingsOnly = 'a person does this in Settings › ChatGPT plan: it needs a browser signed in at OpenAI, and an agent is refused'

/** Nothing here is a tool: the settings page and the composer's line are the only callers. */
export const planExposures: ReadonlyArray<Exposure> = [
  { _tag: 'View', operation: planStatus.id, reason: 'the settings page and the composer line read it; models.list says which plan models can be used' },
  { _tag: 'View', operation: planSignIn.id, reason: settingsOnly },
  { _tag: 'View', operation: planCompleteSignIn.id, reason: settingsOnly },
  { _tag: 'View', operation: planCancelSignIn.id, reason: settingsOnly },
  { _tag: 'View', operation: planSignOut.id, reason: settingsOnly },
]
