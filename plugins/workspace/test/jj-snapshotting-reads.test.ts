import { assert, describe, it } from '@effect/vitest'
import { readsOnly } from '../src/jj.ts'

/**
 * `log`, `diff`, `status` and `show` are not pure reads in jj: without `--ignore-working-copy` they snapshot the working
 * copy and import git refs before they answer, so a killed one leaves the repository half-written exactly as a fetch does.
 * They count as reads only when the snapshot is skipped; everything else runs to its end under its own deadline.
 */
describe('which jj commands only read', () => {
  it('a log, a diff, a status or a show that takes the snapshot writes, so it runs to its own end', () => {
    assert.isFalse(readsOnly(['log', '--no-graph', '-r', '@']))
    assert.isFalse(readsOnly(['status']))
    assert.isFalse(readsOnly(['diff', '--summary']))
    assert.isFalse(readsOnly(['show', '-r', '@', '-T', 'commit_id']))
  })

  it('the same read told to skip the snapshot only reads, and stays the caller’s to cut', () => {
    assert.isTrue(readsOnly(['log', '--no-graph', '--ignore-working-copy', '-r', '@']))
    assert.isTrue(readsOnly(['log', '--no-graph', '-r', '@'], { ignoreWorkingCopy: true }))
    assert.isTrue(readsOnly(['status'], { ignoreWorkingCopy: true }))
    assert.isTrue(readsOnly(['cat', 'a.txt', '-r', '@']))
  })
})
