import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * No Markdown file holds a conflict marker line. A plan or doc is merged by hand, so a rebase that conflicts on it can
 * land the markers as text: on 2026-12-09 main carried jj's `<<<<<<<` / `|||||||` / `> > > > > > >` lines in
 * plans/17-verification-debt.md, with the whole Q table duplicated under them, and nothing went red.
 *
 * Git's diff3 lines and jj's (whose closing line is `> > > > > > >` once oxfmt reads `>>>>>>>` as a quote) all count.
 * `=======` is left out: it is also a setext heading underline.
 */
const conflictMarker = /^(?:<{7} |>{7} |(?:> ){7}|\|{7} )/u

const markdownFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
  const files = yield* fs.glob(['**/*.md', '!**/node_modules', '!**/dist', '!.jj', '!.git', '!**/.turbo', '!**/coverage'], { root })

  assert.isAbove(files.length, 300, 'the scan reached the plans, the docs and the plugin READMEs')
  return { root, files }
})

describe('markdown conflict markers', () => {
  it('the marker pattern matches git and jj marker lines and nothing else', () => {
    for (const line of [
      '<<<<<<< trlvpxkw 2bc83937 "fix(cli): …" (rebase destination)',
      '||||||| wolrsopw 8b2c0f0f "fix(cli): …" (parents of rebased revision)',
      '> > > > > > > zwlwtvvw e25767d6 "chore(checks): …" (rebased revision)',
      '>>>>>>> zwlwtvvw e25767d6',
    ])
      assert.isTrue(conflictMarker.test(line), line)
    for (const line of ['=======', '> a quote', '| ID  | Claim |', '<<<< not seven']) assert.isFalse(conflictMarker.test(line), line)
  })

  it.live(
    'no Markdown file in the tree holds a conflict marker line',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, files } = yield* markdownFiles
        const offenders: Array<string> = []
        for (const file of files) {
          const lines = (yield* fs.readFileString(path.join(root, file))).split('\n')
          lines.forEach((line, index) => {
            if (conflictMarker.test(line)) offenders.push(`${file}:${index + 1}`)
          })
        }
        assert.deepStrictEqual(offenders, [], 'resolve these conflict markers: keep one side and delete the marker lines')
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
