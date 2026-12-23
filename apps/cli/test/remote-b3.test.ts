import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { parityRecorder } from './parity.ts'
import { seed } from './remote-b3.fixtures.ts'

/**
 * Batch B3 of the remote-command plan (VISION §10.5): the budgets, review, envelope, skill and trigger commands. Two
 * recordings per case: the transcript the hand-written commands printed before the migration (`remote-b3.test.ts` with
 * `NOTRECODE_RENDER_BASELINE=1`, kept under `artifacts/render-parity/`), and the same command run locally and with
 * `--remote-url` against one `notre serve`, which must print the same thing.
 */

describe('the budgets, review, envelope, skill and trigger commands print their recorded baseline', () => {
  it.live(
    'every migrated command prints what the hand-written one printed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const parity = yield* parityRecorder(dirs, seeded.env)
        const check = parity.check

        yield* check('budgets-override', ['budgets', 'override', 'counted'])
        yield* check('budgets-list', ['budgets', 'list'])
        yield* check('budgets-show', ['budgets', 'show', 'counted'])
        yield* check('budgets-show-missing', ['budgets', 'show', 'nope'])
        yield* check('budgets-status', ['budgets', 'status'])
        yield* check('budgets-status-id', ['budgets', 'status', '--id', 'counted'])
        yield* check('budgets-status-thread', ['budgets', 'status', '--thread', seeded.thread])
        yield* check('budgets', ['budgets'])
        yield* check('budgets-remove-unconfirmed', ['budgets', 'remove', 'temp'])
        yield* check('budgets-remove', ['budgets', 'remove', 'temp', '--confirm'])

        yield* check('review-list', ['review', 'list'])
        yield* check('review-list-all', ['review', 'list', '--all'])
        yield* check('review-list-thread', ['review', 'list', '--thread', seeded.reviewThread])

        yield* check('envelopes-list', ['envelopes', 'list'])
        yield* check('envelopes-list-all', ['envelopes', 'list', '--all'])
        yield* check('envelopes-create', ['envelopes', 'create', '--thread', seeded.thread, '--op', 'fs.write', '--path', 'src/**', '--max-calls', '3'])

        yield* check('skills-show', ['skills', 'show', 'parity-skill'])
        yield* check('skills-show-files', ['skills', 'show', 'parity-skill', '--files'])

        yield* check('triggers-remove-missing', ['triggers', 'remove', 'trg_missing', '--yes'])
        yield* check('triggers-remove', ['triggers', 'remove', seeded.trigger, '--yes'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About twenty in-process boots of the CLI profile, a gated turn and a counted one: over 2 s at load 30.
    120_000,
  )
})
