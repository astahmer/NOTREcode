import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { type ActivityOptions, activity, RunScope } from '../src/authoring.ts'
import type { RunScopeShape } from '../src/run-scope.ts'

/**
 * Compile-time proof that a run's error seams name their errors. A compensation, a replay check and a registered undo
 * all cross the journal, where only the tag (`_tag`, which `describe` writes) survives, so a bare string is not an
 * error the engine can carry. Each `@ts-expect-error` must be an error: if a seam widened back to `unknown`,
 * `node --run typecheck` fails with "Unused '@ts-expect-error' directive" right here.
 */

class UndoFailed extends Schema.TaggedError<UndoFailed>()('UndoFailed', { message: Schema.String }) {}

const compensationOf = (compensate: NonNullable<ActivityOptions<void>['compensate']>) => compensate
const replayCheckOf = (replayCheck: NonNullable<ActivityOptions<void>['replayCheck']>) => replayCheck
const undoOf = (compensation: Parameters<RunScopeShape['registerCompensation']>[1]) => compensation

describe('run scope: error seams are tagged', () => {
  it('a compensation that fails with a bare string does not compile', () => {
    // @ts-expect-error -- a compensation's failure is journaled by tag, so an untagged string is not an error
    void (() => compensationOf(() => Effect.fail('undo failed')))
    void (() => compensationOf(() => Effect.fail(new UndoFailed({ message: 'undo failed' }))))
    assert.ok(true)
  })

  it('a replay check that fails with a bare value does not compile', () => {
    // @ts-expect-error -- a replay check's failure is journaled by tag, so an untagged value is not an error
    void (() => replayCheckOf(() => Effect.fail({ what: 'the prompt' })))
    void (() => replayCheckOf(() => Effect.fail(new UndoFailed({ message: 'the prompt' }))))
    assert.ok(true)
  })

  it('a registered undo that fails with a bare string does not compile', () => {
    // @ts-expect-error -- the saga journals the undo's failure as a step, so an untagged string is not an error
    void (() => undoOf(() => Effect.fail('undo failed')))
    void (() => undoOf(() => Effect.fail(new UndoFailed({ message: 'undo failed' }))))
    assert.ok(true)
  })

  it('an activity accepts a tagged compensation and keeps the seam on the interface', () => {
    const effect = activity('undo', Effect.succeed(1), {
      output: Schema.Number,
      compensate: () => Effect.fail(new UndoFailed({ message: 'undo failed' })),
    })
    assert.ok(Effect.isEffect(effect))
    assert.strictEqual(typeof RunScope, 'function')
  })
})
