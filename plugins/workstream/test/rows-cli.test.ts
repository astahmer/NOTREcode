import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Effect, FileSystem, Path } from 'effect'

/** A work file with one open item and one ticked item, so the list has rows to show. */
const workFile = [
  '---',
  'work: workstream',
  'id: ws700001',
  '---',
  '# Sample work',
  '',
  '- [ ] Write the parser notes ^aaaa0001',
  '- [x] Review the sample checklist ^bbbb0002',
  '',
].join('\n')

/**
 * `notre workstream rows` through the generated command on a scratch home and project: the one list of every source's
 * work. The scratch project holds one work file, so the list has rows. With `NOTRECODE_SCREENSHOTS=1` the output is
 * recorded under plugins/workstream/artifacts/ (the joined list's CLI evidence); a normal run only checks the output.
 */
describe('notre workstream rows', () => {
  it.live(
    'lists the work of every source through the generated command, and records it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(path.join(dirs.project, 'plans', 'work'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.project, 'plans', 'work', 'sample.md'), workFile)
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['workstream', 'rows'] })
        assert.isTrue(result.success, `${result.output}${result.failure?.message ?? ''}`)
        assert.include(result.output, 'Write the parser notes')
        assert.include(result.output, 'Review the sample checklist')
        assert.include(result.output, 'to-do')
        assert.notInclude(result.output, 'no work')
        yield* recordOutput({
          directory: 'plugins/workstream/artifacts',
          name: 'workstream-rows',
          command: 'notre workstream rows',
          text: result.output,
          replace: [[dirs.root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
