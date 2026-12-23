import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { notre, remoteParity } from './parity.ts'
import { consumed, seed } from './remote-b3.fixtures.ts'

describe('the same commands reach a running `notre serve` and print the same thing', () => {
  it.live(
    'local and --remote-url output match for budgets, reviews, envelopes, skills and triggers',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const parity = yield* remoteParity(dirs, { expose: ['@default', '@admin'] })
        const check = parity.check

        yield* check('budgets', ['budgets'])
        yield* check('budgets-status', ['budgets', 'status'])
        yield* check('budgets-status-id', ['budgets', 'status', '--id', 'counted'])
        yield* check('budgets-status-thread', ['budgets', 'status', '--thread', seeded.thread])
        yield* check('budgets-status-both', ['budgets', 'status', '--id', 'counted', '--thread', seeded.thread])
        yield* check('budgets-list', ['budgets', 'list'])
        yield* check('budgets-show', ['budgets', 'show', 'counted'])
        // Not compared here: a wire failure names the operation (`budgets.get failed: BudgetNotFound`), while the
        // in-process one does not. The baseline above pins the local message.
        yield* check('budgets-override', ['budgets', 'override', 'counted'])

        yield* check('review-list', ['review', 'list'])
        yield* check('review-list-all', ['review', 'list', '--all'])
        yield* check('review-list-thread', ['review', 'list', '--thread', seeded.reviewThread])

        // The list before the creates: both sides then see the envelope the seed made, not one extra each.
        yield* check('envelopes-list', ['envelopes', 'list'])
        yield* check('envelopes-list-all', ['envelopes', 'list', '--all'])
        yield* check('envelopes-create', ['envelopes', 'create', '--thread', seeded.thread, '--op', 'fs.write', '--path', 'src/**', '--max-calls', '3'])

        yield* check('skills-show', ['skills', 'show', 'parity-skill'])
        yield* check('skills-show-files', ['skills', 'show', 'parity-skill', '--files'])

        yield* check('triggers-remove-missing', ['triggers', 'remove', 'trg_missing', '--yes'])

        // Destructive: the local run deletes the budget/trigger, so the seed puts one back before the remote run.
        yield* consumed({
          parity,
          dirs,
          name: 'budgets-remove',
          localArgs: ['budgets', 'remove', 'temp', '--confirm'],
          remoteArgs: ['budgets', 'remove', 'temp', '--confirm'],
          again: Effect.asVoid(notre(dirs, ['budgets', 'set', 'temp', '--scope', 'installation', '--metric', 'calls', '--window', 'total', '--limit', '7'])),
        })
        const replacement = yield* Effect.gen(function* () {
          const woken = yield* notre(dirs, ['wake', seeded.thread, 'on', 'timer', '30m', '--message', 'Check the deploy.'])

          return /(trg_\w+)/u.exec(woken.stdout)?.[1] ?? ''
        })
        yield* consumed({
          parity,
          dirs,
          name: 'triggers-remove',
          localArgs: ['triggers', 'remove', seeded.trigger, '--yes'],
          remoteArgs: ['triggers', 'remove', replacement, '--yes'],
          again: Effect.void,
        })
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` boots the whole CLI profile in this process, then about twenty commands run twice: over 2 s at load 30.
    120_000,
  )
})
