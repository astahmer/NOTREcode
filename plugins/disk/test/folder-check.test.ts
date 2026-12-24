import { assert, describe, it } from '@effect/vitest'
import type { Leftover } from '@notrecode/leftovers/contracts'
import { FolderCheck } from '../src/folder-check.ts'

const now = 1_766_000_000_000
const day = 86_400_000

const item = (over: Partial<Leftover>): Leftover => ({
  id: 'workspace:t1',
  kind: 'workspace',
  title: 'copy t1',
  detail: 'detail',
  since: now,
  removable: true,
  blocker: null,
  owner: { thread: 't1', by: null, test: false, pid: null, since: now },
  ownerGone: true,
  ...over,
})

describe('what a Storage row says was checked', () => {
  it('names the process or the last write, never a verdict', () => {
    const words = (over: Partial<Parameters<typeof FolderCheck.activity>[0]>) =>
      FolderCheck.activity({ running: null, lastWriteAt: now - 11 * 60_000, recent: false, now, ...over })
    assert.strictEqual(words({}), 'no file written for 11 minutes')
    assert.strictEqual(words({ lastWriteAt: now - 3 * day }), 'no file written for 3 days')
    assert.strictEqual(words({ lastWriteAt: now - 3_600_000 }), 'no file written for 1 hour')
    assert.strictEqual(words({ lastWriteAt: now - 5_000, recent: true }), 'written 1 minute ago')
    assert.strictEqual(words({ lastWriteAt: null }), 'last write unknown')
    assert.strictEqual(words({ running: 'node' }), 'node is running in this workspace')
  })

  it('says nothing would be lost only when both the commits and the ignored files were read', () => {
    assert.strictEqual(FolderCheck.holds(item({ commits: 0, ignoredFiles: 0 })), 'no unlanded change, no uncommitted file')
    assert.strictEqual(FolderCheck.holds(undefined), 'changes and files not checked')
    assert.strictEqual(FolderCheck.holds(item({})), 'changes and files not checked')
    assert.strictEqual(FolderCheck.holds(item({ commits: 0 })), 'changes and files not checked')
    assert.strictEqual(FolderCheck.holds(item({ removable: false, blocker: 'Its revisions could not be read.' })), 'changes and files could not be read')
  })

  it('counts what a delete would lose', () => {
    assert.strictEqual(
      FolderCheck.holds(item({ removable: false, blocker: 'Land first.', commits: 2, ignoredFiles: 1 })),
      '2 unlanded changes, 1 uncommitted file',
    )
  })
})
