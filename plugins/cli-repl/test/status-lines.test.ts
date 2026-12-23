import { describe, expectTypeOf, it } from 'vitest'
import type { RuntimeInfo } from '@notrecode/runtime/runtime-operations'
import { statusLines } from '../src/repl-loop.ts'

/**
 * The CLI's hand-written commands call operations by their contract, not by operation id and a local shape: a field a
 * contract renames then breaks this repository at typecheck, where a local `Schema.Struct` (or `Schema.Unknown`) accepted
 * any answer and left the disagreement to a person reading a status line. Each assertion below names one command whose
 * answer it used to guess.
 */
describe('a hand-written command reads its operation by contract', () => {
  it('the REPL `/status` renders fields every `runtime.info` answer has', () => {
    // `runtime.info` answers `RuntimeInfo` (packages/runtime/src/runtime-plugin.ts). The REPL reads it by id (the runtime
    // depends on cli-repl, not back), so this pins the fields it prints to the contract: renaming or narrowing
    // `approvals`, `home` or `project` there fails here at typecheck.
    expectTypeOf<RuntimeInfo>().toExtend<Parameters<typeof statusLines>[0]>()
    expectTypeOf(statusLines).returns.toEqualTypeOf<ReadonlyArray<string>>()
  })
})
