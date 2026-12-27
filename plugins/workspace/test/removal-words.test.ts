import { assert, describe, it } from '@effect/vitest'
import { removalFailureWords } from '../src/removal-words.ts'

/**
 * What the board's row and the page's notice say for a removal that failed: a run keeps its reason as `<ErrorTag>: …` for
 * the machines, and a person reads what happened and the one step out instead (`landing.ts`, `ui/workspaces.ts`).
 */
describe('removalFailureWords', () => {
  it('says what the folder step could not do, and the next step, without the error tag or the file system code', () => {
    const said = removalFailureWords(
      "WorkspaceIoFailure: EBUSY: resource busy or locked, rmdir '/w/thread-t1' — Check that no process holds a file open inside the folder, then ask for the removal again.",
    )
    assert.strictEqual(
      said,
      "Could not delete the folder: resource busy or locked, rmdir '/w/thread-t1'. Check that no process holds a file open inside the folder, then ask for the removal again.",
    )
    assert.notInclude(said, 'WorkspaceIoFailure')
    assert.notInclude(said, 'EBUSY')
  })

  it('names the workspace a check kept, which has no message of its own, and keeps its way out', () => {
    // A tagged error without a `message` field: the run's reason carries the tag and the hint alone.
    assert.strictEqual(
      removalFailureWords('WorkspaceHasIgnoredFiles:  — Move what you need out of it first, or pass `force: true` to delete the folder with everything in it.'),
      'The workspace was kept: its folder holds files no commit carries. Move what you need out of it first, or pass `force: true` to delete the folder with everything in it.',
    )
  })

  it('answers a reason it knows nothing about with the next step alone, never with the tag', () => {
    assert.strictEqual(removalFailureWords('SomeError: the run stopped — Send it again.'), 'The removal stopped: the run stopped. Send it again.')
    assert.strictEqual(removalFailureWords(''), 'The removal did not finish. Choose Remove again once that is fixed.')
  })
})
