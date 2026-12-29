import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, type Scope } from 'effect'
import {
  claimStoppedNotice,
  countEvent,
  defaultTrialMinimumCuts,
  defaultTrialReadShare,
  fullTextsNamedIn,
  markFirstRead,
  readCounts,
  trialStopped,
} from '../src/output-cap-counts.ts'
import { scratch } from './harness.ts'

/** A file round trip on the real disk: the counts are the letters appended, nothing else. */
const timeout = 10_000
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const defaults = { minimumCuts: defaultTrialMinimumCuts, readShare: defaultTrialReadShare }

describe('the output cap trial stops on its two settings', () => {
  it('needs the minimum of cuts first, then more than the read share of them read again', () => {
    assert.isFalse(trialStopped({ cuts: defaults.minimumCuts - 1, reads: defaults.minimumCuts - 1 }, defaults))
    assert.isFalse(trialStopped({ cuts: 100, reads: 35 }, defaults), 'exactly the share is not more than the share')
    assert.isTrue(trialStopped({ cuts: 100, reads: 36 }, defaults))
    assert.isFalse(trialStopped({ cuts: 200, reads: 0 }, defaults))
  })

  it('takes both numbers from the settings, not from the defaults', () => {
    assert.isTrue(trialStopped({ cuts: 10, reads: 6 }, { minimumCuts: 10, readShare: 50 }))
    assert.isFalse(trialStopped({ cuts: 9, reads: 9 }, { minimumCuts: 10, readShare: 50 }))
  })
})

describe('the full texts a tool input names', () => {
  it('names each saved file under the folder once, and nothing outside it', () => {
    const folder = '/home/x/output-cap'
    const input = JSON.stringify({ command: `sed -n 1,80p ${folder}/t1/a.txt; grep x ${folder}/t1/a.txt ${folder}/t2/b.txt /tmp/c.txt` })
    assert.deepStrictEqual(fullTextsNamedIn(input, folder), [`${folder}/t1/a.txt`, `${folder}/t2/b.txt`])
  })
})

live('counts the cuts and the re-reads appended to the file, and nothing else', () =>
  Effect.gen(function* () {
    const { home } = yield* scratch
    assert.deepStrictEqual(yield* readCounts(home), { cuts: 0, reads: 0 }, 'no file yet: zero')
    yield* countEvent(home, 'c')
    yield* countEvent(home, 'c')
    yield* countEvent(home, 'r')
    assert.deepStrictEqual(yield* readCounts(home), { cuts: 2, reads: 1 })
  }),
)

live('a saved full text is counted as re-read once, however many calls read it', () =>
  Effect.gen(function* () {
    const { home } = yield* scratch
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(`${home}/output-cap/t1`, { recursive: true })
    const file = `${home}/output-cap/t1/0001.txt`
    assert.isTrue(yield* markFirstRead(file), 'the first read is new')
    assert.isFalse(yield* markFirstRead(file), 'a second read of the same file is not new')
    assert.isTrue(yield* markFirstRead(`${home}/output-cap/t1/0002.txt`), 'another file is new (its folder exists)')
  }),
)

live('the trial notice is claimed once per installation', () =>
  Effect.gen(function* () {
    const { home } = yield* scratch
    assert.isTrue(yield* claimStoppedNotice(home), 'the first claim posts it')
    assert.isFalse(yield* claimStoppedNotice(home), 'every later claim does not')
  }),
)
