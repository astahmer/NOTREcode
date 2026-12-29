/* oxlint-disable antislop/no-export-bag -- one remote-answer seam: the setup model builds these answers and reads their latest value together, and a namespace class would only add a level between a query and its state. */
import { Schema } from 'effect'

/** One remote read's state: not read yet and possibly waiting, the latest answer, or the latest failure beside the last value it had. */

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

export const readingAnswer = <A, E>(answer: RemoteAnswer<A, E>): RemoteAnswer<A, E> => ({ ...answer, waiting: true })

export const answeredWith = <A>(value: A): RemoteAnswer<A, never> => ({ _tag: 'Success', value, waiting: false })

export const latestValueOf = <A, E>(answer: RemoteAnswer<A, E>): A | null => {
  if (answer._tag === 'Initial') {
    return null
  }
  return answer._tag === 'Success' ? answer.value : answer.previous
}

export const failedWith = <A, E>(answer: RemoteAnswer<A, E>, failure: E): RemoteAnswer<A, E> => ({
  _tag: 'Failure',
  failure,
  previous: latestValueOf(answer),
  waiting: false,
})
