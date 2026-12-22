import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { threadsPlugin } from '@notrecode/threads'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { workspacesCreate } from '../src/contracts.ts'
import { workspacePlugin } from '../src/index.ts'
import { initRepo, services } from './harness.ts'

/**
 * A crashed git or jj leaves `packed-refs.lock` in the shared repository, and every `jj` command in every workspace then
 * fails until someone deletes it: the lead ran a `while true` reaper for it (plans/work/lead-tools-in-repo.md S6). The
 * `git-lock` kind lists that lock once it is older than the grace period and no process holds it, and removes it only then.
 */

const environment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

/** A fixed whole-second time long past the grace period, so the file system keeps it exactly. */
const longAgo = 1_700_000_000

/** The doctor with no check of its own: the report the workspace plugin appends its `git-lock` finding to. */
const doctorFixture = definePlugin({
  id: 'doctor-fixture',
  version: '0.0.0',
  operations: [installationDoctor],
  setup: Effect.succeed([contribute(installationDoctor).impl({ name: 'fixture', run: () => Effect.succeed({ worst: 'ok' as const, findings: [] }) })]),
})

const kernelWith = Effect.gen(function* () {
  const { jj, root } = yield* initRepo
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    workspacePlugin({ environment }),
    toolsCorePlugin(),
    leftoversPlugin({ kinds: ['git-lock'] }),
    doctorFixture,
  ])
  // The kind scans only the projects this installation knows: record one thread workspace in the repository.
  yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
  const gitDir = (yield* jj.text(['git', 'root'], { cwd: root })).trim()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return { kernel, fs, lock: path.join(gitDir, 'packed-refs.lock') }
})

describe.concurrent('leftovers kind git-lock', () => {
  it.live(
    'lists an old packed-refs.lock nobody holds and removes it, while a fresh one is not listed',
    () =>
      Effect.gen(function* () {
        const { kernel, fs, lock } = yield* kernelWith
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['git-lock'] })).items, [])

        yield* fs.writeFileString(lock, '')
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['git-lock'] })).items, [], 'a fresh lock may belong to a running git')

        yield* fs.utimes(lock, longAgo, longAgo)
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['git-lock'] })
        assert.deepStrictEqual(
          listed.items.map(item => [item.kind, item.path, item.removable]),
          [['git-lock', lock, true]],
        )

        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(item => item.id), confirm: true })
        assert.deepStrictEqual(
          removed.outcomes.map(outcome => outcome.removed),
          [true],
        )
        assert.isFalse(yield* fs.exists(lock))
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )

  it.live(
    'an old lock a process still holds is listed with a blocker and survives a removal',
    () =>
      Effect.gen(function* () {
        const { kernel, fs, lock } = yield* kernelWith
        yield* fs.writeFileString(lock, '')
        yield* fs.utimes(lock, longAgo, longAgo)
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        // The holder opens the lock on fd 3 and prints once it does, so the scan never races its open.
        const holder = yield* spawner.spawn(ChildProcess.make('/bin/sh', ['-c', 'exec 3<"$1"; echo held; exec sleep 30', 'holder', lock], { stdin: 'ignore' }))
        yield* holder.stdout.pipe(Stream.take(1), Stream.runDrain)
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['git-lock'] })
        assert.deepStrictEqual(
          listed.items.map(item => item.removable),
          [false],
        )
        assert.include(listed.items[0]?.blocker ?? '', 'holds it')

        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(item => item.id), confirm: true })
        assert.deepStrictEqual(
          removed.outcomes.map(outcome => outcome.removed),
          [false],
        )
        assert.isTrue(yield* fs.exists(lock), 'a held lock is never removed')
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )

  it.live(
    'notre doctor warns about a stale packed-refs.lock and points at the leftover that removes it',
    () =>
      Effect.gen(function* () {
        const { kernel, fs, lock } = yield* kernelWith
        const gitLockFinding = kernel.invoke(installationDoctor, {}).pipe(Effect.map(report => report.findings.find(finding => finding.check === 'git-lock')))
        assert.strictEqual((yield* gitLockFinding)?.status, 'ok')

        yield* fs.writeFileString(lock, '')
        yield* fs.utimes(lock, longAgo, longAgo)
        const stale = yield* gitLockFinding
        assert.strictEqual(stale?.status, 'warn')
        assert.include(stale?.summary ?? '', lock)
        assert.include(stale?.hint ?? '', 'leftovers.list')
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )
})
