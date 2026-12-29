import { makeSharedReads } from '@notrecode/kernel/shared-reads'
import { Effect } from 'effect'

export interface BoardSourceInput {
  readonly root: string
  readonly jj: boolean
  readonly since: number
  readonly changelog: boolean
  /**
   * Each history counts its own refreshes. Only a read after a wait carries these marks, so initial reads stay shared.
   */
  readonly asked?: { readonly commits: number; readonly bookmarks: number } | undefined
}

export const makeBoardSource = Effect.fn('workstream board source make')(function* <A, R>(load: (input: BoardSourceInput) => Effect.Effect<A, never, R>) {
  const reads = yield* makeSharedReads<A, never>()

  return (input: BoardSourceInput) => {
    const key = JSON.stringify([input.root, input.jj, input.changelog ? input.since : null, input.asked ?? null])

    return reads.same(key, load(input))
  }
})
