import { assert, describe, it } from '@effect/vitest'
import { runsPlugin } from '@notrecode/runs'
import { Effect, FileSystem, Path } from 'effect'
import { integrationsList, landingEnqueue } from '@notrecode/integration-queue/contracts'
import { integrationQueuePlugin } from '@notrecode/integration-queue'
import {
  workspacesAutoLand,
  workspacesCreate,
  workspacesIntegrate,
  workspacesLandAll,
  workspacesLanding,
  workspacesLandReady,
  workspacesRevision,
  workspacesSnapshot,
} from '../src/contracts.ts'
import { initRepo, overLimitJj, services, workspaceKernel } from './harness.ts'

/**
 * The landing board on real jj workspaces (owner round 50, after DSH's Workspaces page): one project section with its
 * counts, one state per workspace, how far main moved past each, and a project's Land all — which queues nothing until
 * it is confirmed, then takes every ready workspace and no other. This kernel runs without the landing queue, so the
 * confirmed call answers each ready thread with the one step that turns the queue on and nothing moves.
 */
describe('workspaces.landing and workspaces.landAll', () => {
  it.live(
    'groups a project’s workspaces by state, counts them, and Land all touches only the ready ones once confirmed',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const work = (thread: string, file: string, message?: string) =>
          Effect.gen(function* () {
            const workspace = yield* kernel.invoke(workspacesCreate, { thread, project: root })
            if (file !== '') yield* fs.writeFileString(path.join(workspace.path, file), `${thread}\n`)
            // The board reads what jj last recorded; the agent's own next jj command records an edit.
            if (message === undefined) yield* jj.text(['status'], { cwd: workspace.path })
            else yield* kernel.invoke(workspacesSnapshot, { thread, message })
          })
        yield* work('alpha', 'alpha.txt', 'feat: alpha')
        yield* work('delta', 'delta.txt', 'feat: delta')
        yield* work('bravo', 'bravo.txt')
        yield* work('charlie', '')

        const before = yield* kernel.invoke(workspacesLanding, {})
        assert.strictEqual(before.activity, 'unknown', 'no runs or questions plugin: a working thread could read as ready')
        assert.strictEqual(before.projects.length, 1)
        const [project] = before.projects
        assert.strictEqual(project?.name, path.basename(root))
        assert.deepStrictEqual(project?.counts, { needsYou: 1, ready: 2, blocked: 0, stale: 0, clean: 1 })
        // Needs you first, nothing to land last; the two ready ones may share a committer second, so their order is free.
        const rows = project?.rows.map(row => [row.thread, row.state, row.pending, row.behind]) ?? []
        assert.deepStrictEqual(rows[0], ['bravo', 'needs-you', 1, 0])
        assert.deepStrictEqual(rows.slice(1, 3).toSorted(), [
          ['alpha', 'ready', 1, 0],
          ['delta', 'ready', 1, 0],
        ])
        assert.deepStrictEqual(rows[3], ['charlie', 'clean', 0, 0])
        assert.strictEqual(project?.rows.find(row => row.thread === 'bravo')?.reason, '1 revision needs a description')

        const plan = yield* kernel.invoke(workspacesLandAll, { project: root })
        assert.deepStrictEqual(plan.outcomes.map(outcome => [outcome.thread, outcome.outcome]).toSorted(), [
          ['alpha', 'planned'],
          ['delta', 'planned'],
        ])
        assert.strictEqual((yield* kernel.invoke(workspacesLanding, {})).projects[0]?.counts.ready, 2, 'a plan lands nothing')

        // Confirmed without the landing queue loaded: each ready thread is answered with the one step that turns it on,
        // and nothing moves — Land all never rebases or advances a base itself any more.
        const queued = yield* kernel.invoke(workspacesLandAll, { project: root, confirm: true })
        assert.deepStrictEqual(queued.outcomes.map(outcome => [outcome.thread, outcome.outcome]).toSorted(), [
          ['alpha', 'failed'],
          ['delta', 'failed'],
        ])
        for (const outcome of queued.outcomes)
          assert.strictEqual(outcome.note, 'The landing queue is off. Turn on integration-queue in Settings to land.', outcome.thread)
        const after = (yield* kernel.invoke(workspacesLanding, {})).projects[0]
        assert.deepStrictEqual(after?.counts, { needsYou: 1, ready: 2, blocked: 0, stale: 0, clean: 1 }, 'nothing landed')
        assert.strictEqual(after?.rows.find(row => row.thread === 'bravo')?.behind, 0, 'main stayed where it was')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'an answer longer than a read keeps never lands work, hides a conflict, or reads as nothing to land',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const long = yield* overLimitJj
        const kernel = yield* workspaceKernel({ command: long.command })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const main = jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root, ignoreWorkingCopy: true })
        const alpha = yield* kernel.invoke(workspacesCreate, { thread: 'alpha', project: root })
        yield* fs.writeFileString(path.join(alpha.path, 'alpha.txt'), 'alpha\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'alpha', message: 'feat: alpha' })
        const clash = yield* kernel.invoke(workspacesCreate, { thread: 'clash', project: root })
        yield* fs.writeFileString(path.join(clash.path, 'README.md'), 'their side\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'clash', message: 'feat: clash' })

        // The board: unknown, with the way on, and Land all leaves it out.
        yield* long.arm('committer.timestamp()')
        const [unread] = (yield* kernel.invoke(workspacesLanding, {})).projects
        assert.deepStrictEqual(unread?.rows.map(row => [row.thread, row.state, row.pending]).toSorted(), [
          ['alpha', 'blocked', null],
          ['clash', 'blocked', null],
        ])
        assert.include(unread?.rows[0]?.reason, 'could not be read, so what it holds is unknown')
        assert.deepStrictEqual((yield* kernel.invoke(workspacesLandAll, { project: root })).outcomes, [])

        // The revisions to land.
        const base = yield* main
        yield* long.arm(' log --no-graph -r (main)..(')
        const refused = yield* Effect.flip(kernel.invoke(workspacesIntegrate, { thread: 'alpha' }))
        assert.include(JSON.stringify(refused), 'printed more than')
        assert.strictEqual(yield* main, base, 'a cut revision list lands nothing')

        // The conflicts the rebase left: the one conflict is the line a cut answer would lose.
        yield* jj.text(['new', 'main'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'README.md'), 'our side\n')
        yield* jj.text(['describe', '-m', 'feat: ours'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const moved = yield* main
        yield* long.arm('conflicts() & (')
        assert.include(JSON.stringify(yield* Effect.flip(kernel.invoke(workspacesIntegrate, { thread: 'clash' }))), 'printed more than')
        assert.strictEqual(yield* main, moved, 'a cut conflict list lands nothing')

        // Read whole again, the other thread's work lands.
        yield* long.arm('')
        assert.isTrue((yield* kernel.invoke(workspacesIntegrate, { thread: 'alpha' })).baseAdvanced)
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  /**
   * Owner r70 #2: the Workspaces panel never left its skeleton on the live install (127 workspaces). The trace showed
   * every row's `jj log` snapshotting that workspace's working copy: a read that wrote one jj operation per workspace,
   * each waiting on the repository's lock while any one busy working copy was scanned. A board read changes nothing.
   */
  it.live(
    'reading the board never snapshots a working copy, so it writes no jj operation',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'busy', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'mid-turn.txt'), 'an edit no jj command recorded yet\n')
        const operations = jj.text(['op', 'log', '--no-graph', '--ignore-working-copy', '-T', 'id ++ "\\n"'], { cwd: root })
        const before = yield* operations
        const board = yield* kernel.invoke(workspacesLanding, {})
        assert.strictEqual(board.projects[0]?.rows[0]?.thread, 'busy')
        assert.strictEqual(yield* operations, before)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'Auto queues a ready workspace for landing only when its project has Auto on and the passed checks covered its current commit',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel({ plugins: [runsPlugin(), integrationQueuePlugin({ paused: true })] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const ready = yield* kernel.invoke(workspacesCreate, { thread: 'ready', project: root })
        yield* fs.writeFileString(path.join(ready.path, 'ready.txt'), 'ready\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'ready', message: 'feat: ready' })
        const wip = yield* kernel.invoke(workspacesCreate, { thread: 'wip', project: root })
        yield* fs.writeFileString(path.join(wip.path, 'wip.txt'), 'wip\n')
        const commitOf = (thread: string) => Effect.map(kernel.invoke(workspacesRevision, { thread }), revision => revision.commitId)

        const off = yield* kernel.invoke(workspacesLandReady, { thread: 'ready', checkedCommit: yield* commitOf('ready') })
        assert.deepStrictEqual(off.outcome, 'skipped', 'Auto is off by default')
        assert.isFalse((yield* kernel.invoke(workspacesLanding, {})).projects[0]?.autoLand)

        yield* kernel.invoke(workspacesAutoLand, { project: root, enabled: true })
        assert.isTrue((yield* kernel.invoke(workspacesLanding, {})).projects[0]?.autoLand)
        const stale = yield* kernel.invoke(workspacesLandReady, { thread: 'ready', checkedCommit: 'not-the-current-commit' })
        assert.strictEqual(stale.outcome, 'skipped', 'checks that covered another commit never land it')
        const undescribed = yield* kernel.invoke(workspacesLandReady, { thread: 'wip', checkedCommit: yield* commitOf('wip') })
        assert.deepStrictEqual(undescribed, { outcome: 'skipped', note: '1 revision needs a description' })

        const landed = yield* kernel.invoke(workspacesLandReady, { thread: 'ready', checkedCommit: yield* commitOf('ready') })
        assert.strictEqual(landed.outcome, 'queued', landed.note)
        const entries = yield* kernel.invoke(integrationsList, { thread: 'ready' })
        assert.lengthOf(entries, 1)
        assert.strictEqual(entries[0]?.status, 'queued')

        yield* kernel.invoke(workspacesAutoLand, { project: root, enabled: false })
        assert.isFalse((yield* kernel.invoke(workspacesLanding, {})).projects[0]?.autoLand)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  /**
   * Land all with the landing queue loaded: every ready workspace goes through `landing.enqueue` (nothing rebases or
   * moves here any more), one entry each, and a workspace the queue refuses is reported with its own reason while the
   * others still queue.
   */
  it.live(
    'Land all queues each ready workspace, and reports the one the queue refuses while the rest still queue',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel({ plugins: [runsPlugin(), integrationQueuePlugin({ paused: true })] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const ready = (thread: string) =>
          Effect.gen(function* () {
            const workspace = yield* kernel.invoke(workspacesCreate, { thread, project: root })
            yield* fs.writeFileString(path.join(workspace.path, `${thread}.txt`), `${thread}\n`)
            yield* kernel.invoke(workspacesSnapshot, { thread, message: `feat: ${thread}` })
          })
        yield* ready('alpha')
        yield* ready('delta')
        yield* ready('echo')

        // echo already has an entry pinned to the commit a review covered: Land all names no pin, so the queue refuses it.
        const reviewed = yield* kernel.invoke(workspacesRevision, { thread: 'echo' })
        const pinned = yield* kernel.invoke(landingEnqueue, { source: 'thread', thread: 'echo', expectedSourceCommit: reviewed.commitId })
        assert.isNotNull(pinned.integration)

        const queued = yield* kernel.invoke(workspacesLandAll, { project: root, confirm: true })
        assert.deepStrictEqual(queued.outcomes.map(outcome => [outcome.thread, outcome.outcome] as const).toSorted(), [
          ['alpha', 'queued'],
          ['delta', 'queued'],
          ['echo', 'failed'],
        ])
        // The refusal reports the queue's own next step — cancel the pinned entry, then enqueue again — never the
        // sentence that sends a person to Settings, which is for a queue that is off.
        const refused = queued.outcomes.find(outcome => outcome.thread === 'echo')?.note ?? ''
        assert.include(refused, 'notre integrations cancel')
        assert.notInclude(refused, 'landing queue is off')

        // Two threads queued, one entry each, as `notre integrations list` reads them.
        const alpha = yield* kernel.invoke(integrationsList, { thread: 'alpha' })
        const delta = yield* kernel.invoke(integrationsList, { thread: 'delta' })
        assert.lengthOf(alpha, 1)
        assert.lengthOf(delta, 1)
        assert.strictEqual(alpha[0]?.status, 'queued')
        assert.strictEqual(delta[0]?.status, 'queued')
        // The refused thread keeps the one entry it had: a refusal queues nothing of its own.
        assert.lengthOf(yield* kernel.invoke(integrationsList, { thread: 'echo' }), 1)

        // Nothing moved: Land all only queues, and every workspace still holds its revision above the base.
        const after = (yield* kernel.invoke(workspacesLanding, {})).projects[0]
        assert.strictEqual(after?.counts.ready, 3)
        assert.strictEqual(after?.rows.find(row => row.thread === 'alpha')?.behind, 0)
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
