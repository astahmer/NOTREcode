import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { TreeRules } from '../../tree-rules/tree.ts'
import { CompositionGuards } from '../guards.ts'

/**
 * One composition guard against its frozen list: a new offender fails, and so does a frozen one that offends less than
 * frozen, so the list only shrinks. A scan that read nothing fails too: every frozen entry turns stale.
 */
export const expectFrozen = (id: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = path.resolve(import.meta.dirname, '..', '..', '..')
    const tree = TreeRules.read(root)
    const guard = CompositionGuards.byId(id)
    const verdict = yield* CompositionGuards.judge({ root, tree, guard })
    assert.deepStrictEqual(verdict.grown, [], `${guard.row}: ${guard.rule}`)
    assert.deepStrictEqual(
      verdict.stale,
      [],
      `${guard.row}: these frozen entries offend less now: shrink the list with \`${CompositionGuards.regenerate(guard)}\``,
    )
  }).pipe(Effect.provide(NodeServices.layer))
