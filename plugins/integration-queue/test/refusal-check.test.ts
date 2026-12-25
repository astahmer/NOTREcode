import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { landingHistory, landingQueue } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { answeredPrograms } from './answered-programs.ts'

/** Two refusals and one landed line, as `landq.sh` appends them. */
const ledgerText = [
  '1\t2026-12-24 09:00:00\tl-alpha\tqueued\tby=lead',
  '1\t2026-12-24 09:04:00\tl-alpha\trefused\tNOT_PUSHED gate=tests reds=tests',
  '2\t2026-12-24 09:05:00\tl-beta\tqueued\tby=lead',
  '2\t2026-12-24 09:09:00\tl-beta\trefused\tNOT_PUSHED gate=tests reds=tests',
  '3\t2026-12-24 09:10:00\tl-gamma\tqueued\tby=lead',
  '3\t2026-12-24 09:14:00\tl-gamma\tpushed\t(git batch of 1) 8f3a2c1d gate 3m12s',
  '',
].join('\n')

describe('the landing queue while git does not answer', () => {
  // 2026-12-24: after a restart 24 landing waits each started the same git check within 25 s and waited up to 60 s for it.
  it.live('answers its rows all the same, and callers that come together start one check, not one each', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-refusal-check-' })
      const ledger = path.join(directory, 'ledger.tsv')
      const queue = path.join(directory, 'land-queue.txt')
      yield* fs.writeFileString(ledger, ledgerText)
      yield* fs.writeFileString(queue, '')
      const started: Array<string> = []
      const silent = yield* answeredPrograms({
        jj: () =>
          Effect.suspend(() => {
            started.push('jj')

            return Effect.never
          }),
      })
      const kernel = yield* makeKernel([runsPlugin(), integrationQueuePlugin({ paused: true, fleet: { queue, ledger, repo: directory } })]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, silent),
        Effect.provide(yield* Layer.build(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') }))),
      )
      const history = (bookmark: string) => kernel.invoke(landingHistory, { bookmark }).pipe(withInvocation(human('alice', { correlationId: 'test' })))
      const [alpha, beta, gamma, lines] = yield* Effect.all(
        [
          history('l-alpha'),
          history('l-beta'),
          history('l-gamma'),
          kernel.invoke(landingQueue, {}).pipe(withInvocation(human('alice', { correlationId: 'test' }))),
        ],
        { concurrency: 'unbounded' },
      )
      assert.deepStrictEqual(
        [alpha, beta, gamma].map(answer => answer.rows.map(row => row.verdict)),
        [['refused'], ['refused'], ['pushed']],
      )
      assert.isArray(lines.entries)
      assert.deepStrictEqual(alpha.landed, [], 'what git has not said is not claimed')
      assert.deepStrictEqual(started, ['jj'], 'one check, still waiting for its first program')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
