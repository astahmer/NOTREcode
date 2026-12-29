import { Schema } from 'effect'

/** The answer a remote read shows: not asked yet, its value, or a failure that keeps the last value while waiting. */

export type RemoteAnswer<A, E> =
  | { readonly _tag: 'Initial'; readonly waiting: boolean }
  | { readonly _tag: 'Success'; readonly value: A; readonly waiting: boolean }
  | { readonly _tag: 'Failure'; readonly failure: E; readonly previous: A | null; readonly waiting: boolean }

export const RemoteAnswer = <Value extends Schema.Constraint, Failure extends Schema.Constraint>(value: Value, failure: Failure) =>
  Schema.Union([
    Schema.TaggedStruct('Initial', { waiting: Schema.Boolean }),
    Schema.TaggedStruct('Success', { value, waiting: Schema.Boolean }),
    Schema.TaggedStruct('Failure', { failure, previous: Schema.NullOr(value), waiting: Schema.Boolean }),
  ])

export const notAskedAnswer: RemoteAnswer<never, never> = { _tag: 'Initial', waiting: false }

// oxlint-disable-next-line antislop/no-export-bag -- the remote answer seam: loaded diffs, the detail panel and view, handoff state and list tests share the answer union, construction and latest value helpers
export const readingAnswer = <A, E>(answer: RemoteAnswer<A, E>): RemoteAnswer<A, E> => ({ ...answer, waiting: true })

export const answeredWith = <A>(value: A): RemoteAnswer<A, never> => ({ _tag: 'Success', value, waiting: false })

export const latestValueOf = <A, E>(answer: RemoteAnswer<A, E>): A | null => {
  if (answer._tag === 'Initial') {
    return null
  }
  if (answer._tag === 'Success') {
    return answer.value
  }
  return answer.previous
}

export const failedWith = <A, E>(answer: RemoteAnswer<A, E>, failure: E): RemoteAnswer<A, E> => ({
  _tag: 'Failure',
  failure,
  previous: latestValueOf(answer),
  waiting: false,
})
