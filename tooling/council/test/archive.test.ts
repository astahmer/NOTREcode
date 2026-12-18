import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { CouncilArchive } from '../archive.ts'

/**
 * A council's rounds are kept under the private installation home, never the public repository: recall shows earlier
 * answers before a new council is paid for, each finding keeps its fate, and seat stats count unique findings per
 * participation instead of trusting a decision round's score.
 */

const answer = (score: string) => `${'The read plan covers the objective; the residual is the open items. '.repeat(6)}\nMEDIAN ${score}\n`

const roundFolder = (options: {
  readonly question: string
  readonly findings: ReadonlyArray<{ readonly id: string; readonly text: string; readonly seats: ReadonlyArray<string>; readonly fate: string }>
  readonly empty?: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'council-folder-' })
    yield* fs.writeFileString(path.join(folder, 'prompt.md'), options.question)
    for (const [name, score] of [
      ['opus', '8'],
      ['astra', '9'],
      ['flash', '7'],
    ] as const)
      yield* fs.writeFileString(path.join(folder, `${name}.out`), name === options.empty ? 'OUGABOUGA.' : answer(score))
    yield* fs.writeFileString(
      path.join(folder, 'round.json'),
      JSON.stringify({
        kind: 'decision',
        question: options.question,
        seats: [
          { name: 'opus', provider: 'claude', images: [], answer: 'opus.out' },
          { name: 'astra', provider: 'codex', images: [], answer: 'astra.out' },
          { name: 'flash', provider: 'opencode', images: [], answer: 'flash.out' },
        ],
        findings: options.findings,
      }),
    )

    return folder
  })

const guardsQuestion = {
  question: 'Do compiled guards need an escape hatch for objectives no operation reads?',
  findings: [
    { id: 'f1', text: 'Put the escape hatch in the read, not the predicate', seats: ['opus', 'astra'], fate: 'adopted' },
    { id: 'f2', text: 'A fetched read needs a person to approve its host', seats: ['flash'], fate: 'adopted' },
    { id: 'f3', text: 'Generate an XState machine per objective', seats: ['opus'], fate: 'rejected' },
  ],
}

describe('council archive', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('records rounds under the home, numbered per council, with the check verdict beside the answers', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'council-home-' })
        const first = yield* CouncilArchive.record({ home, folder: yield* roundFolder(guardsQuestion), council: 'guards-escape-hatch', now: 1 })
        const second = yield* CouncilArchive.record({ home, folder: yield* roundFolder(guardsQuestion), council: 'guards-escape-hatch', now: 2 })
        assert.strictEqual(first.round, 1)
        assert.strictEqual(second.round, 2)
        assert.strictEqual(second.directory, path.join(home, 'councils', 'guards-escape-hatch', 'round-2'))
        assert.isTrue(yield* fs.exists(path.join(second.directory, 'opus.out')))
        assert.isTrue(yield* fs.exists(path.join(second.directory, 'prompt.md')))
        assert.deepStrictEqual(second.verdict.refusals, [])
        assert.strictEqual(second.verdict.median, 8)
        assert.strictEqual((yield* fs.stat(path.join(home, 'councils'))).mode & 0o077, 0)
      }).pipe(Effect.scoped),
    )

    it.effect('a refused round is still kept, with its refusals, so a failed seat counts against its record', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'council-home-' })
        const kept = yield* CouncilArchive.record({
          home,
          folder: yield* roundFolder({ ...guardsQuestion, empty: 'flash' }),
          council: 'guards-escape-hatch',
          now: 1,
        })
        assert.deepStrictEqual(kept.verdict.refusals, ['flash: flash.out is 10 bytes, a preamble or nothing: retry the seat once, then record it as failed'])
        const stats = yield* CouncilArchive.stats({ home })
        assert.deepStrictEqual(
          stats.find(row => row.seat === 'flash'),
          { seat: 'flash', provider: 'opencode', rounds: 1, failed: 1, medianScore: undefined, findings: 1, unique: 1, uniqueAdopted: 1 },
        )
      }).pipe(Effect.scoped),
    )

    it.effect('a finding that names a seat the round did not seat is refused at record', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'council-home-' })
        const refused = yield* CouncilArchive.record({
          home,
          folder: yield* roundFolder({ ...guardsQuestion, findings: [{ id: 'f1', text: 'x', seats: ['sol'], fate: 'open' }] }),
          council: 'guards-escape-hatch',
          now: 1,
        }).pipe(Effect.flip)
        assert.strictEqual(refused.message, 'finding f1 names sol, who did not sit in this round')
      }).pipe(Effect.scoped),
    )

    it.effect('recall finds an earlier council by the words of its question, with each finding and its fate', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'council-home-' })
        yield* CouncilArchive.record({ home, folder: yield* roundFolder(guardsQuestion), council: 'guards-escape-hatch', now: 1 })
        yield* CouncilArchive.record({
          home,
          folder: yield* roundFolder({ question: 'Should councils be persisted?', findings: [] }),
          council: 'persist-councils',
          now: 2,
        })
        const hits = yield* CouncilArchive.recall({ home, words: ['ESCAPE', 'operation'] })
        assert.deepStrictEqual(
          hits.map(hit => [hit.council, hit.rounds, hit.findings.map(finding => `${finding.id}:${finding.fate}`)]),
          [['guards-escape-hatch', 1, ['f1:adopted', 'f2:adopted', 'f3:rejected']]],
        )
        assert.deepStrictEqual(yield* CouncilArchive.recall({ home, words: ['kubernetes'] }), [])
        assert.deepStrictEqual(
          (yield* CouncilArchive.list({ home })).map(row => row.council),
          ['persist-councils', 'guards-escape-hatch'],
        )
      }).pipe(Effect.scoped),
    )

    it.effect('resolve sets a finding fate on the newest round that holds it, and stats count unique findings per seat', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'council-home-' })
        yield* CouncilArchive.record({
          home,
          folder: yield* roundFolder({ ...guardsQuestion, findings: guardsQuestion.findings.map(finding => ({ ...finding, fate: 'open' })) }),
          council: 'guards-escape-hatch',
          now: 1,
        })
        yield* CouncilArchive.resolve({ home, council: 'guards-escape-hatch', finding: 'f2', fate: 'adopted', revision: 'abc123' })
        const hits = yield* CouncilArchive.recall({ home, words: ['escape'] })
        assert.deepStrictEqual(
          hits[0]?.findings.find(finding => finding.id === 'f2'),
          {
            id: 'f2',
            text: 'A fetched read needs a person to approve its host',
            seats: ['flash'],
            fate: 'adopted',
            revision: 'abc123',
          },
        )
        const missing = yield* CouncilArchive.resolve({ home, council: 'guards-escape-hatch', finding: 'f9', fate: 'adopted' }).pipe(Effect.flip)
        assert.strictEqual(missing.message, 'guards-escape-hatch has no finding f9')
        const stats = yield* CouncilArchive.stats({ home })
        assert.deepStrictEqual(
          stats.map(row => [row.seat, row.rounds, row.failed, row.medianScore, row.findings, row.unique, row.uniqueAdopted]),
          [
            ['opus', 1, 0, 8, 2, 1, 0],
            ['astra', 1, 0, 9, 1, 0, 0],
            ['flash', 1, 0, 7, 1, 1, 1],
          ],
        )
      }).pipe(Effect.scoped),
    )
  })
})
