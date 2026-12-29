import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { Deferred, Effect, Fiber, FileSystem, Layer, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { workspacesChanges, workspacesCreate, workspacesSnapshot, workspacesStatus } from '../src/contracts.ts'
import { changesCard } from '../src/ui-metadata.ts'
import { initRepo, services, workspaceKernel } from './harness.ts'

/** The real spawner, whose `jj` commands that record a folder wait at `gate` once `hold` is set. */
const heldRecordings = Effect.gen(function* () {
  const state = { hold: false, resumed: 0 }
  const gate = yield* Deferred.make<void>()
  const started = yield* Deferred.make<void>()
  const layer = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, spawner =>
      ChildProcessSpawner.make(command => {
        const records = command._tag === 'StandardCommand' && command.command.endsWith('jj') && !command.args.includes('--ignore-working-copy')
        if (!state.hold || !records) return spawner.spawn(command)

        return Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(Effect.sync(() => (state.resumed += 1))),
          Effect.andThen(spawner.spawn(command)),
        )
      }),
    ),
  )

  return { state, gate, started, layer }
})

/**
 * `workspaces.changes`: the context column's Changes card (owner round 39). The figures a person reads beside the thread
 * (what the workspace has to land, how many files it changed) come from the real repository, and Land is offered only
 * while there is something to land.
 */
describe('workspaces.changes', () => {
  it.live(
    'counts the revisions to land and the files changed, and offers Land only with something to land',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'c1', project: root })
        const fresh = yield* kernel.invoke(workspacesChanges, { thread: 'c1' })
        assert.deepStrictEqual(
          { ...fresh, branch: null },
          {
            workspace: 'thread-c1',
            base: 'main',
            branch: null,
            ahead: 0,
            files: 0,
            conflicted: false,
          },
        )
        const idle = ContextCards.view({ now: 0, card: changesCard, answer: fresh, threadId: 'c1' })
        assert.deepStrictEqual(
          idle?.actions.map(action => action.id),
          ['graph'],
          'nothing to land or review',
        )
        // Owner 2026-12-17: "To land 0 into main" said nothing; a workspace with nothing to land says it is up to date.
        assert.deepStrictEqual(
          idle?.facts.filter(fact => fact.label !== 'Branch').map(fact => [fact.label, fact.value]),
          [['To land', 'Up to date with main']],
        )

        yield* fs.writeFileString(path.join(workspace.path, 'a.txt'), 'a\n')
        yield* fs.writeFileString(path.join(workspace.path, 'b.txt'), 'b\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'c1', message: 'two files' })
        const busy = yield* kernel.invoke(workspacesChanges, { thread: 'c1' })
        assert.strictEqual(busy.ahead, 1)
        assert.strictEqual(busy.files, 2)
        const card = ContextCards.view({ now: 0, card: changesCard, answer: busy, threadId: 'c1' })
        assert.deepStrictEqual(
          card?.actions.map(action => [action.id, action.input]),
          [
            ['land', {}],
            ['review', { kind: 'review', params: { threadId: 'c1' } }],
            ['graph', { kind: 'vcs-history', params: { threadId: 'c1' } }],
          ],
        )
        assert.strictEqual(card?.needs, null)
        assert.include(card?.summary ?? '', '1 to land')
        // Owner round 44, one home per fact: where the thread works is the Where card's Folder, so Changes names no workspace
        // (it printed the raw `thread-<id>`), and what lands says where it lands.
        assert.deepStrictEqual(
          card?.facts.filter(fact => fact.label !== 'Branch').map(fact => [fact.label, fact.value]),
          [
            ['To land', '1 revision into main'],
            ['Files', '2 files changed'],
          ],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'counts the revisions the base gained since the workspace left it, and says nothing while there are none',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'b1', project: root })
        assert.notProperty(yield* kernel.invoke(workspacesChanges, { thread: 'b1' }), 'behind')
        assert.notProperty(yield* kernel.invoke(workspacesStatus, { thread: 'b1' }), 'behind')

        for (const name of ['one', 'two']) {
          yield* jj.text(['new', 'main', '-m', `feat: ${name}`], { cwd: root })
          yield* fs.writeFileString(path.join(root, `${name}.txt`), `${name}\n`)
          yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        }
        const behind = yield* kernel.invoke(workspacesChanges, { thread: 'b1' })
        assert.deepStrictEqual([behind.ahead, behind.behind, behind.files], [0, 2, 0])

        yield* fs.writeFileString(path.join(workspace.path, 'a.txt'), 'a\n')
        const both = yield* kernel.invoke(workspacesChanges, { thread: 'b1' })
        assert.deepStrictEqual([both.ahead, both.behind, both.files], [1, 2, 1])
        const status = yield* kernel.invoke(workspacesStatus, { thread: 'b1' })
        assert.strictEqual(status.behind, 2)
        assert.lengthOf(status.revisions, 1, 'the base’s own revisions are not the workspace’s')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.effect(
    'answers from the last recording after a second when jj is busy, says so, and leaves the recording running',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const held = yield* heldRecordings
        const kernel = yield* workspaceKernel().pipe(Effect.provide(held.layer))
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'busy', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'a.txt'), 'a\n')
        const before = yield* kernel.invoke(workspacesChanges, { thread: 'busy' })
        assert.strictEqual(before.files, 1)
        assert.isUndefined(before.late, 'an answer in time says nothing about its age')

        yield* TestClock.adjust('90 seconds')
        yield* fs.writeFileString(path.join(workspace.path, 'b.txt'), 'b\n')
        held.state.hold = true
        const asked = yield* Effect.forkChild(kernel.invoke(workspacesChanges, { thread: 'busy' }))
        yield* Deferred.await(held.started)
        yield* TestClock.adjust('1 second')
        const busy = yield* Fiber.join(asked)
        assert.strictEqual(busy.files, 1, 'the edit jj has not recorded is not counted')
        assert.deepStrictEqual(busy.late, { minutes: 2, age: '2m old' }, 'and the answer says how old it can be')

        yield* Deferred.succeed(held.gate, undefined)
        const after = yield* kernel.invoke(workspacesChanges, { thread: 'busy' })
        assert.strictEqual(after.files, 2)
        assert.isUndefined(after.late)
        assert.isAtLeast(held.state.resumed, 1, 'the recording it stopped waiting for went on')
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
