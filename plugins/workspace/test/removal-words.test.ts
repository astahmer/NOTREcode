import { assert, describe, it } from '@effect/vitest'
import { removalFailureWords } from '../src/removal-words.ts'

/**
 * What the board's row and the page's notice say for a removal that failed: a run keeps its reason as `<ErrorTag>: …` for
 * the machines, with the commands and backticks an error's way out is written with, and a person reads what happened and
 * the one step out instead (`landing.ts`, `ui/workspaces.ts`).
 */
describe('removalFailureWords', () => {
  it('says what the folder step could not do first, then the next step, naming the dialog button', () => {
    assert.strictEqual(
      removalFailureWords(
        "WorkspaceIoFailure: EBUSY: resource busy or locked, rmdir '/w/thread-t1' — Check that no process holds a file open inside the folder, then ask for the removal again.",
      ),
      'Could not delete the folder: resource busy or locked. Close what still uses it, then choose Remove again.',
    )
  })

  it('keeps to two sentences: the call that names the folder and the error tag never reach the row', () => {
    const said = removalFailureWords(
      "WorkspaceIoFailure: ENOTEMPTY: directory not empty, rmdir '/w/thread-t1' — Check that no process holds a file open inside the folder, then ask for the removal again.",
    )
    assert.strictEqual(said, 'Could not delete the folder: directory not empty. Close what still uses it, then choose Remove again.')
    assert.notInclude(said, 'WorkspaceIoFailure')
    assert.notInclude(said, 'rmdir')
    assert.notInclude(said, 'EBUSY')
    assert.notInclude(said, '/w/thread-t1')
  })

  it('names the workspace a check kept, which has no message of its own, and the button that finishes it', () => {
    // A tagged error without a `message` field: the run's reason carries the tag and the hint alone.
    assert.strictEqual(
      removalFailureWords('WorkspaceHasIgnoredFiles:  — Move what you need out of it first, or pass `force: true` to delete the folder with everything in it.'),
      'The workspace was kept: its folder holds files no commit carries. Move the files you need out of the folder, then choose Remove again.',
    )
  })

  it('leaves a detail too long for the row out, and keeps the way out', () => {
    assert.strictEqual(
      removalFailureWords(`SomeError: ${'a detail that no narrow column could hold and a person would not read either'} — Send it again.`),
      'The removal stopped. Choose Remove again once that is fixed.',
    )
  })

  it('says nothing but the next step when it knows neither the error nor a detail, and every sentence is ended', () => {
    assert.strictEqual(removalFailureWords(''), 'The removal did not finish. Choose Remove again once that is fixed.')
    for (const reason of ['JjCommandFailed:  — Run `jj git fetch`, then retry.', 'WorkspaceInUse:  — Wait for the run to settle.'])
      for (const said of [removalFailureWords(reason)]) {
        assert.notInclude(said, '`', `no backtick reaches the row: ${said}`)
        for (const sentence of said.split(/(?<=\.)\s/u)) assert.match(sentence, /\.$/u, `every sentence ends: ${said}`)
      }
  })
})
