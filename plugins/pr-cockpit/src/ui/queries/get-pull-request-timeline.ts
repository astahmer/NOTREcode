import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitPullRequestsTimeline, PullRequestTimelineOutput } from '../../contracts/pull-request-timeline-contract.ts'
import type { PullRequestTimelineInput } from '../../contracts/pull-request-timeline-contract.ts'

export const PullRequestTimelinePage = Schema.Struct({
  answer: PullRequestTimelineOutput,
  receivedAtMillis: Schema.Int,
})
export type PullRequestTimelinePage = typeof PullRequestTimelinePage.Type

export class PullRequestTimelineUnreadable extends Schema.TaggedError<PullRequestTimelineUnreadable, { readonly brand: unique symbol }>()(
  'PullRequestTimelineUnreadable',
  {
    message: Schema.String,
    hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
  },
) {}

export const readPullRequestTimeline = Effect.fn('pull request timeline read')(function* (input: PullRequestTimelineInput) {
  const client = yield* KernelClient
  const answer = yield* client
    .invoke(prCockpitPullRequestsTimeline, input)
    .pipe(Effect.mapError(error => new PullRequestTimelineUnreadable({ message: explainError(error).text })))
  const receivedAtMillis = yield* Effect.clockWith(clock => clock.currentTimeMillis)

  return { answer, receivedAtMillis } satisfies PullRequestTimelinePage
})
