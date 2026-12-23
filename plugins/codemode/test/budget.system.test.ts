import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { layer } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path, Ref } from 'effect'
import { budgetsPlugin } from '@notrecode/budgets'
import { codeRun } from '../src/contracts.ts'
import { approvals, codemode, fixtures, makeLedger, type Ledger } from './harness.ts'

/**
 * plans/17-verification-debt.md (BU3), code-mode half: `plugins/budgets/src/plugin.ts` lists `codemode.run` in
 * `defaultGuardedOperations`, so budgets refuses a program before the sandbox starts while every other operation keeps
 * running. Nothing exercised that for code mode, and a program that starts anyway costs a `node --permission` child plus
 * whatever the program's `api` calls spend.
 */

/** Each program is a fresh `node --permission` process (~150 ms), plus whatever the wrapper adds. */
const processTimeout = 20_000

/** The codemode kernel of the shared harness, with budgets on its default guarded ids (`codemode.run` included). */
const kernelWith = (options: { readonly ledger: Ledger; readonly wrapper: string }) =>
  layer([codemode({ wrapper: [options.wrapper] }), fixtures(options.ledger), budgetsPlugin({ budgets: [spentBudget] })], {
    approvalIssuer: approvals,
    approvalIssuers: ['codemode'],
  }).pipe(Layer.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)), Layer.orDie)

/** Nothing was ever spent, and the limit is zero: the budget is spent before the first program runs. */
const spentBudget = { id: 'spent-budget', scope: 'installation' as const, metric: 'calls' as const, window: 'day' as const, limit: 0 }

describe('codemode.run under a spent budget', () => {
  it.live(
    'a spent budget refuses the program with the budget reason, and the sandbox child never starts',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codemode-budget-' })
        const marker = path.join(root, 'child-started.txt')
        const wrapper = path.join(root, 'wrapper.sh')
        // Records that the sandbox child started, then runs it: the only way a refused program could leave a mark.
        yield* fs.writeFileString(wrapper, `#!/bin/sh\nprintf 'started\\n' > ${marker}\nexec "$@"\n`)
        yield* fs.chmod(wrapper, 0o755)

        const ledger = yield* makeLedger
        const refused = yield* Effect.result(
          Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(codeRun, { code: 'return { sum: (await api.math.add({ a: 2, b: 3 })).sum }' })).pipe(
            Effect.provide(kernelWith({ ledger, wrapper })),
          ),
        )

        assert.isFalse(yield* fs.exists(marker), 'the sandbox child never started')
        assert.strictEqual(refused._tag, 'Failure', 'a spent budget refuses codemode.run')
        const failure = refused._tag === 'Failure' ? refused.failure : undefined
        assert.strictEqual(failure?._tag, 'OperationDenied')
        const reason = failure !== undefined && 'reason' in failure ? failure.reason : ''
        assert.include(reason, 'budget spent-budget (installation)', 'the refusal names the budget that stopped it')
        assert.include(reason, 'Raise it with', 'the refusal says how to recover')
        assert.strictEqual(yield* Ref.get(ledger.bumps), 0, 'the program never ran, so no operation was called')
      }).pipe(Effect.provide(NodeServices.layer)),
    processTimeout,
  )
})
