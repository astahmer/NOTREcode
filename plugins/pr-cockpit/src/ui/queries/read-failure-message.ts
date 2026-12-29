import { Match } from 'effect'
import type { PullRequestActivityOutput } from '../../contracts/pull-request-activity-contract.ts'

export const readFailureMessage = (answer: Exclude<PullRequestActivityOutput, { readonly _tag: 'Found' }>): string =>
  Match.valueTags(answer, {
    SignInRequired: signIn => `${signIn.message} ${signIn.hint}`,
    NotFound: notFound => notFound.message,
    UnsupportedHost: unsupported => unsupported.message,
    ForgeRequestFailed: failed => `${failed.forgeName} could not be read: ${failed.message}`,
  })
