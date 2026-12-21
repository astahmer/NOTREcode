import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { leftoversDeclare, leftoversList, leftoversOwnerGone, leftoversPreview, leftoversRemove } from '../src/contracts.ts'
import { leftoversPlugin } from '../src/index.ts'

/**
 * A thread's declared refs, against real git repositories and a real bare remote: once the thread is archived, a
 * bookmark or a pushed branch is released only while it still points at the declared revision and its commits are on
 * main (by patch-id, or because merging it changes nothing). Anything else stays, with the reason in the preview.
 */

const archived = 'thread-archived'

const threadsFixture = definePlugin({
  id: 'branch-release-threads',
  version: '0.0.0',
  operations: [],
  setup: Effect.succeed([
    contribute(leftoversOwnerGone).impl({
      name: 'threads',
      match: { keys: ['thread'] },
      run: owner => Effect.succeed({ state: 'gone' as const, reason: `thread ${owner.thread} is archived`, since: 0 }),
    }),
  ]),
})

const run = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...isolated, ...args], { cwd, stdin: 'ignore', stderr: 'ignore' }))
      const [code, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
      if (Number(code) !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${String(code)} in ${cwd}`))

      return text.trim()
    }),
  )

const isolated = [
  '-c',
  'user.name=leftovers-test',
  '-c',
  'user.email=leftovers-test@example.invalid',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.hooksPath=/dev/null',
]

const git = (cwd: string, ...args: ReadonlyArray<string>) => run(cwd, args)

/** A work clone of a bare `origin` whose `main` holds one commit, and a kernel whose ledger lives beside them. */
const fixtureWith = (options: { readonly branchBudget?: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-branch-release-' })
    const remote = path.join(dir, 'origin.git')
    const work = path.join(dir, 'work')
    yield* git(dir, 'init', '--quiet', '--bare', '-b', 'main', remote)
    yield* git(dir, 'init', '--quiet', '-b', 'main', work)
    yield* git(work, 'remote', 'add', 'origin', remote)
    const write = (file: string, text: string) => fs.writeFileString(path.join(work, file), text)
    const commit = (message: string) => Effect.andThen(git(work, 'add', '-A'), git(work, 'commit', '--quiet', '-m', message))
    yield* write('readme.md', 'base\n')
    yield* commit('base')
    yield* git(work, 'push', '--quiet', 'origin', 'main')
    const kernel = yield* makeKernel([leftoversPlugin({ ...options, home: path.join(dir, 'home'), kinds: ['owned'] }), threadsFixture])

    return { kernel, remote, work, write, commit }
  })

const fixture = fixtureWith({})

type Fixture = Effect.Success<typeof fixture>

const agentIn = withInvocation({ participant: { id: 'agent:claude', kind: 'agent' }, scope: { thread: archived }, correlationId: 'branch-release-test' })
const person = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'branch-release-test' })

/** Pushes `name` from the work clone and declares it as the archived thread's remote branch at its current tip. */
const pushAndDeclare = (repo: Fixture, name: string) =>
  Effect.gen(function* () {
    yield* git(repo.work, 'push', '--quiet', 'origin', name)
    const revision = yield* git(repo.work, 'rev-parse', name)

    return yield* repo.kernel
      .invoke(leftoversDeclare, { kind: 'remote-branch', key: `origin/${name}`, title: name, detail: 'a pushed line', revision, path: repo.work })
      .pipe(agentIn)
  })

const landOnMain = (repo: Fixture, ...picks: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* git(repo.work, 'switch', '--quiet', 'main')
    yield* repo.write('other.md', `main moved past ${picks.join(' ')}\n`)
    yield* repo.commit('chore: main moved')
    for (const pick of picks) yield* git(repo.work, 'cherry-pick', pick)
    yield* git(repo.work, 'push', '--quiet', 'origin', 'main')
    yield* git(repo.work, 'fetch', '--quiet', 'origin')
  })

const cleanup = (repo: Fixture, id: string) =>
  Effect.gen(function* () {
    const receipt = yield* repo.kernel.invoke(leftoversPreview, { action: 'remove', ids: [id], thread: archived })
    const result = yield* repo.kernel.invoke(leftoversRemove, { ids: [id], confirm: true, expectedToken: receipt.token, thread: archived }).pipe(person)

    return result.outcomes[0]
  })

const rowOf = (repo: Fixture, id: string) =>
  Effect.map(repo.kernel.invoke(leftoversList, { thread: archived, refresh: true }), list => list.items.find(item => item.id === id))

const remoteHas = (repo: Fixture, name: string) => Effect.map(git(repo.remote, 'branch', '--list', name), text => text !== '')

describe('thread cleanup: declared refs', () => {
  it.effect('a pushed branch whose commits landed by patch-id is deleted on the remote, and its row forgotten', () =>
    Effect.gen(function* () {
      const repo = yield* fixture
      yield* git(repo.work, 'switch', '--quiet', '-c', 'l-feature')
      yield* repo.write('feature.md', 'feature\n')
      yield* repo.commit('feat: a feature')
      const declared = yield* pushAndDeclare(repo, 'l-feature')
      yield* landOnMain(repo, 'l-feature')

      const row = yield* rowOf(repo, declared.id)
      assert.isTrue(row?.removable, row?.blocker ?? '')
      assert.include(row?.detail ?? '', 'by patch-id')
      const outcome = yield* cleanup(repo, declared.id)
      assert.isTrue(outcome?.removed, outcome?.message)
      assert.isFalse(yield* remoteHas(repo, 'l-feature'))
      assert.isUndefined(yield* rowOf(repo, declared.id), 'a released row leaves the ledger')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a squashed landing whose patch-ids differ is proven by the empty interdiff', () =>
    Effect.gen(function* () {
      const repo = yield* fixture
      yield* git(repo.work, 'switch', '--quiet', '-c', 'l-split')
      yield* repo.write('a.md', 'a\n')
      yield* repo.commit('feat: a')
      yield* repo.write('b.md', 'b\n')
      yield* repo.commit('feat: b')
      const declared = yield* pushAndDeclare(repo, 'l-split')
      yield* git(repo.work, 'switch', '--quiet', 'main')
      yield* git(repo.work, 'merge', '--quiet', '--squash', 'l-split')
      yield* repo.commit('feat: a and b together')
      yield* git(repo.work, 'push', '--quiet', 'origin', 'main')
      yield* git(repo.work, 'fetch', '--quiet', 'origin')

      const row = yield* rowOf(repo, declared.id)
      assert.include(row?.detail ?? '', 'empty interdiff')
      const outcome = yield* cleanup(repo, declared.id)
      assert.isTrue(outcome?.removed, outcome?.message)
      assert.isFalse(yield* remoteHas(repo, 'l-split'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a branch holding a commit main never got is kept, blocked with the reason', () =>
    Effect.gen(function* () {
      const repo = yield* fixture
      yield* git(repo.work, 'switch', '--quiet', '-c', 'l-partial')
      yield* repo.write('done.md', 'done\n')
      yield* repo.commit('feat: done part')
      yield* repo.write('wip.md', 'wip\n')
      yield* repo.commit('feat: still in progress')
      const declared = yield* pushAndDeclare(repo, 'l-partial')
      yield* landOnMain(repo, 'l-partial~1')

      const row = yield* rowOf(repo, declared.id)
      assert.isFalse(row?.removable)
      assert.include(row?.blocker ?? '', '1 of 2 commits')
      const outcome = yield* cleanup(repo, declared.id)
      assert.isFalse(outcome?.removed)
      assert.isTrue(yield* remoteHas(repo, 'l-partial'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a branch moved since it was declared is kept, even once the declared commit landed', () =>
    Effect.gen(function* () {
      const repo = yield* fixture
      yield* git(repo.work, 'switch', '--quiet', '-c', 'l-moved')
      yield* repo.write('first.md', 'first\n')
      yield* repo.commit('feat: first')
      const declared = yield* pushAndDeclare(repo, 'l-moved')
      yield* repo.write('second.md', 'second\n')
      yield* repo.commit('feat: second')
      yield* git(repo.work, 'push', '--quiet', 'origin', 'l-moved')
      yield* landOnMain(repo, 'l-moved~1', 'l-moved')

      const row = yield* rowOf(repo, declared.id)
      assert.include(row?.blocker ?? '', 'moved since it was declared')
      assert.isTrue(yield* remoteHas(repo, 'l-moved'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a landed bookmark is deleted locally only while it points at the declared revision', () =>
    Effect.gen(function* () {
      const repo = yield* fixture
      yield* git(repo.work, 'switch', '--quiet', '-c', 'feat/local')
      yield* repo.write('local.md', 'local\n')
      yield* repo.commit('feat: local')
      const revision = yield* git(repo.work, 'rev-parse', 'feat/local')
      const declared = yield* repo.kernel
        .invoke(leftoversDeclare, { kind: 'bookmark', key: 'feat/local', title: 'feat/local', detail: 'a jj bookmark', revision, path: repo.work })
        .pipe(agentIn)
      yield* landOnMain(repo, 'feat/local')

      const outcome = yield* cleanup(repo, declared.id)
      assert.isTrue(outcome?.removed, outcome?.message)
      assert.strictEqual(yield* git(repo.work, 'branch', '--list', 'feat/local'), '')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a ref declared with a marker is refused: its path is only the repository', () =>
    Effect.gen(function* () {
      const repo = yield* fixture
      const refused = yield* repo.kernel
        .invoke(leftoversDeclare, {
          kind: 'remote-branch',
          key: 'origin/l-x',
          title: 'l-x',
          detail: 'a line',
          revision: 'abc',
          path: repo.work,
          marker: `${repo.work}/.owner`,
        })
        .pipe(agentIn, Effect.flip)
      assert.include(refused.message, 'repository as path')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a remote a declared branch lives on warns once its fetched branches pass the budget', () =>
    Effect.gen(function* () {
      const repo = yield* fixtureWith({ branchBudget: 3 })
      const overBudget = Effect.map(repo.kernel.invoke(leftoversList, { thread: archived, refresh: true }), list => list.overBudget)
      yield* git(repo.work, 'branch', 'l-one')
      yield* git(repo.work, 'branch', 'l-two')
      yield* pushAndDeclare(repo, 'l-one')
      yield* git(repo.work, 'push', '--quiet', 'origin', 'l-two')
      assert.deepStrictEqual(yield* overBudget, [], 'main and two lines are within a budget of 3')

      // Made on origin itself: a push from this clone would write the tracking ref as a fetch does.
      yield* git(repo.remote, 'branch', 'l-three', 'main')
      assert.deepStrictEqual(yield* overBudget, [], 'a branch this machine never fetched is not counted')
      yield* git(repo.work, 'fetch', '--quiet', 'origin')
      assert.deepStrictEqual(yield* overBudget, [{ gitDir: repo.work, remote: 'origin', branches: 4, budget: 3 }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
