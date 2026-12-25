import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Intake } from '../src/intake.ts'

/** 5 MB of changed files: more than the intake reads of one answer. */
const longList = 'process.stdout.write("plans/work/some-file.md\\n".repeat(220 * 1024))'

describe('the workstream intake and a jj answer too long to read', () => {
  it.live('takes a cut list of changed files as a workspace with changes, and writes nothing over it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'intake-long-list-' })
      const text = '---\nstatus: open\n---\n# Files\n'
      yield* fs.writeFileString(`${root}/files.md`, text)
      const error = yield* Effect.flip(
        Intake.intakeProposals({
          root,
          states: [
            {
              backend: 'memory',
              state: {
                proposals: Effect.succeed([
                  {
                    id: 'p1',
                    localId: 'files',
                    remoteId: 'r1',
                    field: 'title',
                    from: 'Files',
                    to: 'Files and search',
                    remoteVersion: '1',
                    state: 'open',
                    generation: 1,
                    decidedBy: null,
                  },
                ]),
              },
            },
          ],
          now: 0,
          paths: () => 'files.md',
        }).pipe(
          // Every `jj` the intake starts is a real process that prints the long list.
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => spawner.spawn(ChildProcess.make(globalThis.process.execPath, ['-e', longList], { stdin: 'ignore' }))),
          ),
        ),
      )
      assert.strictEqual(error.message, 'the intake needs a clean workspace: the working copy has changes of its own')
      assert.strictEqual(yield* fs.readFileString(`${root}/files.md`), text)
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )
})
