import { assert, describe, it } from '@effect/vitest'
import { anchorExists, parseGitPatch } from '../src/index.ts'

const patch = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,3 @@ export const x',
  ' keep',
  '-old',
  '+new',
  ' tail',
  '\\ No newline at end of file',
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/old.md b/new.md',
  'similarity index 100%',
  'rename from old.md',
  'rename to new.md',
  'diff --git a/logo.png b/logo.png',
  'new file mode 100644',
  'Binary files /dev/null and b/logo.png differ',
].join('\n')

describe('parseGitPatch', () => {
  // Screenshots are named like this, and a binary change names its file nowhere but in the header.
  it('names a binary file whose path holds spaces, accents or quotes, changed or renamed', () => {
    const files = parseGitPatch(
      [
        'diff --git a/art/Screenshot 12 at 9.41.png b/art/Screenshot 12 at 9.41.png',
        'index 1111111..2222222 100644',
        'Binary files a/art/Screenshot 12 at 9.41.png and b/art/Screenshot 12 at 9.41.png differ',
        String.raw`diff --git "a/\303\251t\303\251 1.png" "b/\303\251t\303\251 1.png"`,
        String.raw`Binary files "a/\303\251t\303\251 1.png" and "b/\303\251t\303\251 1.png" differ`,
        String.raw`diff --git "a/\303\251t\303\251.png" "b/\303\251t\303\251.png"`,
        String.raw`Binary files "a/\303\251t\303\251.png" and "b/\303\251t\303\251.png" differ`,
        String.raw`diff --git "a/caf\303\251.png" b/plain name.png`,
        'similarity index 100%',
        String.raw`rename from "caf\303\251.png"`,
        'rename to plain name.png',
      ].join('\n'),
    )
    assert.deepStrictEqual(
      files.map(file => [file.path, file.oldPath, file.status, file.binary]),
      [
        ['art/Screenshot 12 at 9.41.png', null, 'modified', true],
        ['été 1.png', null, 'modified', true],
        ['été.png', null, 'modified', true],
        ['plain name.png', 'café.png', 'renamed', false],
      ],
    )
  })

  it('reads modified, deleted, renamed and binary files with numbered lines', () => {
    const files = parseGitPatch(patch)
    assert.deepStrictEqual(
      files.map(file => [file.path, file.oldPath, file.status, file.additions, file.deletions, file.binary]),
      [
        ['src/a.ts', null, 'modified', 1, 1, false],
        ['gone.txt', null, 'deleted', 0, 1, false],
        ['new.md', 'old.md', 'renamed', 0, 0, false],
        ['logo.png', null, 'added', 0, 0, true],
      ],
    )
    const [modified] = files
    assert.deepStrictEqual(
      modified?.hunks[0]?.lines.map(line => [line.kind, line.oldLine, line.newLine]),
      [
        ['context', 1, 1],
        ['delete', 2, null],
        ['add', null, 2],
        ['context', 3, 3],
      ],
    )
    if (modified === undefined) return
    assert.isTrue(anchorExists(modified, 2, 'new'))
    assert.isTrue(anchorExists(modified, 2, 'old'))
    assert.isFalse(anchorExists(modified, 4, 'new'))
  })
})
