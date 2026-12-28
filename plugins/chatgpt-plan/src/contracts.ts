import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PlanError } from './shared.ts'

/** What went wrong with the last sign-in, in words written here: never an address, a code or a token. */
const PlanProblem = Schema.Struct({ message: Schema.String, hint: Schema.String })

/**
 * `waiting`: a sign-in is open in a browser. `not-granted`: signed in, but this app may not use the plan. `unknown`: the
 * kept sign-in could not be read, and `problem` says why.
 */
const PlanState = Schema.Literals(['signed-out', 'waiting', 'signed-in', 'not-granted', 'unknown'])

export const PlanStatus = Schema.Struct({
  state: PlanState,
  /** Shown to the owner alone; null for every other caller. */
  email: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(PlanProblem),
  /** Where the person sees and changes what this app may use of the plan. */
  usage: Schema.String,
})
export type PlanStatus = typeof PlanStatus.Type

export const planStatus = defineOperation({
  id: 'chatgptPlan.status',
  kind: 'query',
  exposure: ['ui'],
  description: 'Whether the ChatGPT plan is signed in here, and where its usage is managed. Never a token. Read-only.',
  input: Schema.Struct({}),
  output: PlanStatus,
})

export const planSignIn = defineOperation({
  id: 'chatgptPlan.signIn',
  kind: 'mutation',
  exposure: ['admin'],
  ownerOnly: true,
  personOnly: 'sign in to ChatGPT in the settings',
  confidential: true,
  description:
    'Starts a ChatGPT sign-in and answers the OpenAI address to open in a browser. It waits ten minutes, on this machine only; a sign-in already waiting ends. Runs only when a person asks for it in the settings.',
  input: Schema.Struct({
    differentAccount: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Sign in with another ChatGPT account than the kept one. The kept sign-in stays until the new one is complete.',
    }),
  }),
  output: Schema.Struct({ address: Schema.String }),
  error: PlanError,
})

export const planCompleteSignIn = defineOperation({
  id: 'chatgptPlan.completeSignIn',
  kind: 'mutation',
  exposure: ['admin'],
  ownerOnly: true,
  personOnly: 'finish the ChatGPT sign-in in the settings',
  confidential: true,
  description:
    'Finishes a waiting ChatGPT sign-in with the address a browser on another machine ended on. That address holds a one-time code: it is never kept or shown. Runs only when a person asks for it in the settings.',
  input: Schema.Struct({ address: Schema.RedactedFromValue(Schema.String) }),
  output: PlanStatus,
  error: PlanError,
})

export const planCancelSignIn = defineOperation({
  id: 'chatgptPlan.cancelSignIn',
  kind: 'mutation',
  exposure: ['admin'],
  ownerOnly: true,
  personOnly: 'cancel the ChatGPT sign-in in the settings',
  description: 'Ends a waiting ChatGPT sign-in and closes its listener; a kept sign-in stays. Runs only when a person asks for it in the settings.',
  input: Schema.Struct({}),
  output: PlanStatus,
})

export const planSignOut = defineOperation({
  id: 'chatgptPlan.signOut',
  kind: 'mutation',
  exposure: ['admin'],
  ownerOnly: true,
  personOnly: 'sign out of ChatGPT in the settings',
  description: 'Withdraws the ChatGPT sign-in at OpenAI and removes it here. Runs only when a person asks for it in the settings.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    /** `unconfirmed`: removed here, but OpenAI did not confirm; the person can disconnect the app in ChatGPT. */
    outcome: Schema.Literals(['withdrawn', 'unconfirmed', 'nothing-held']),
    status: PlanStatus,
  }),
  error: PlanError,
})

export const operations = [planStatus, planSignIn, planCompleteSignIn, planCancelSignIn, planSignOut] as const
