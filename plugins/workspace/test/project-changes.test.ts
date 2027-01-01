import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { workspacesProjectChanges } from '../src/contracts.ts'
import { initGitRepo, initRepo, services, workspaceKernel } from './harness.ts'

/**
 * `workspaces.projectChanges`: the New page's details card reads a registered project's own checkout before any thread
 * exists, as t3code shows branch and changes there. Only a registered folder is read, and nothing is recorded.
 */

/** The projects list as a fixture: what the resolver reads of it, naming the given folders. */
const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  description: 'The folders threads run in.',
  input: Schema.Struct({ images: Schema.optionalKey(Schema.Boolean), includeArchived: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) }),
})
const listing = (paths: ReadonlyArray<string>) =>
  definePlugin({
    id: 'projects-fixture',
    version: '0.0.0',
    operations: [projectsList],
    setup: Effect.succeed([contribute(projectsList).impl({ name: 'fixture', run: () => Effect.succeed({ projects: paths.map(path => ({ path })) }) })]),
  })

describe('workspaces.projectChanges', () => {
  // On the test clock the caller waits for the fresh answer, which the real programs give: it carries the time it was read.
  it.effect("reads a git project's branch, its changed files with the working tree, and its committed lines against main", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-project-changes-' })
      const { root, git } = yield* initGitRepo(path.join(scratch, 'app'))
      yield* git.text(['checkout', '-b', 'feature'], { cwd: root })
      yield* fs.writeFileString(path.join(root, 'a.ts'), 'one\ntwo\n')
      yield* git.text(['add', '-A'], { cwd: root })
      yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'a'], { cwd: root })
      yield* fs.writeFileString(path.join(root, 'README.md'), 'changed\n')
      const kernel = yield* workspaceKernel({ plugins: [listing([root])] })

      const changes = yield* kernel.invoke(workspacesProjectChanges, { project: root })
      assert.deepStrictEqual(changes, {
        project: root,
        state: 'known',
        checkedAt: 0,
        changes: { branch: 'feature', base: 'main', files: 2, added: 2, removed: 0 },
      })
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.effect("reads a jj project's bookmark and work above main without recording its working copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { root, jj } = yield* initRepo
      yield* fs.writeFileString(path.join(root, 'b.ts'), 'b\n')
      yield* jj.text(['describe', '-m', 'b'], { cwd: root })
      yield* jj.text(['bookmark', 'create', 'feat', '-r', '@'], { cwd: root })
      yield* jj.text(['new'], { cwd: root })
      const recorded = yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: root, ignoreWorkingCopy: true })
      // An edit nobody recorded yet: the read leaves it unrecorded, so the person's checkout is untouched.
      yield* fs.writeFileString(path.join(root, 'unrecorded.ts'), 'x\n')
      const kernel = yield* workspaceKernel({ plugins: [listing([root])] })

      const changes = yield* kernel.invoke(workspacesProjectChanges, { project: root })
      assert.deepStrictEqual(changes, {
        project: root,
        state: 'known',
        checkedAt: 0,
        changes: { branch: 'feat', base: 'main', files: 1, added: 1, removed: 0 },
      })
      assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: root, ignoreWorkingCopy: true }), recorded)
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('refuses a folder that is not a registered project', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-project-stranger-' })
      const { root } = yield* initGitRepo(path.join(scratch, 'stranger'))
      const kernel = yield* workspaceKernel({ plugins: [listing([])] })

      const refused = yield* kernel.invoke(workspacesProjectChanges, { project: root }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'ThreadOrProjectInvalid')
      assert.strictEqual(refused._tag === 'ThreadOrProjectInvalid' ? refused.reason : null, 'unregistered')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})
