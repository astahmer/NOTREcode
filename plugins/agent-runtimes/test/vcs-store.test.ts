import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Ref } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { codexProtocol } from '../src/index.ts'
import { runExternalProcess } from '../src/process.ts'
import { vcsStoreDirs } from '../src/vcs-store.ts'
import { live, scratch, spawns } from './harness.ts'

/** The text the fake CLI answers with, and its argv the case reads: the fake echoes it on one line (`--fake-echo-argv`). */
const textsOf = (events: ReadonlyArray<ExternalEvent>) => events.flatMap(event => (event._tag === 'Text' ? [event.text] : [])).join('\n')

/**
 * The layout jj writes: a main checkout holding `.jj/repo`, and a secondary workspace whose `.jj/repo` is a file holding
 * the relative path to that store. Answers the store's absolute path.
 */
const secondaryWorkspace = (base: string, checkout: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const store = path.join(base, 'main', '.jj', 'repo')
    yield* fs.makeDirectory(store, { recursive: true })
    const pointerAt = path.join(checkout, '.jj')
    yield* fs.makeDirectory(pointerAt, { recursive: true })
    yield* fs.writeFileString(path.join(pointerAt, 'repo'), path.relative(pointerAt, store))

    return store
  })

/**
 * Owner r119: `notre chat --agent codex --yes --permission-mode full-access` in a jj workspace whose store lives outside the
 * checkout could not commit: Codex's sandbox refused the store's lock and asked to escalate, which a headless turn cannot
 * answer. The argv builder and the store resolver are tested apart; here the process is the proof that they are wired.
 */
describe('the version-control store a workspace keeps outside its checkout', () => {
  it.effect('names a jj secondary workspace’s store beside the checkout, and nothing when the store is inside', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const base = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-vcs-store-' })
      const main = path.join(base, 'main')
      yield* fs.makeDirectory(path.join(main, '.jj', 'repo'), { recursive: true })
      const secondary = path.join(base, 'thread')
      const store = yield* secondaryWorkspace(base, secondary)
      assert.deepStrictEqual([...(yield* vcsStoreDirs(secondary))], [store], 'the store beside the checkout is named')
      // The main checkout holds its store inside `.jj`: the sandbox already allows it, and naming it would be noise.
      assert.deepStrictEqual([...(yield* vcsStoreDirs(main))], [])
      // A folder with no repository: nothing to name, and no failure.
      assert.deepStrictEqual([...(yield* vcsStoreDirs(base))], [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('names where a git worktree keeps its git dir, from the `.git` pointer file', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const base = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-vcs-git-' })
      const gitDir = path.join(base, 'main', '.git', 'worktrees', 'thread')
      yield* fs.makeDirectory(gitDir, { recursive: true })
      const worktree = path.join(base, 'thread')
      yield* fs.makeDirectory(worktree, { recursive: true })
      yield* fs.writeFileString(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`)
      assert.deepStrictEqual([...(yield* vcsStoreDirs(worktree))], [gitDir])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  live(
    'starts an auto-edit codex turn in a writable sandbox that includes the store, and one with no sandbox on full access',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const dirs = yield* scratch
        const store = yield* secondaryWorkspace(dirs.home, dirs.workspace)
        const seen = yield* Ref.make<ReadonlyArray<ExternalEvent>>([])
        const turn = (approvalMode: 'ask' | 'full-access') =>
          runExternalProcess(spawner, {
            binary: process.execPath,
            extraArgs: [dirs.fakeCli, '--fake-codex', '--fake-echo-argv'],
            cwd: dirs.workspace,
            environment: {},
            protocol: codexProtocol,
            prompt: 'ping',
            sessionId: null,
            model: null,
            exportDir: null,
            approvalMode,
            editsAllowed: true,
            register: () => {},
            unregister: () => {},
            onEvents: events => Ref.update(seen, all => [...all, ...events]),
          })
        const editable = yield* turn('ask')
        assert.strictEqual(editable.exitCode, 0, `the CLI exited ${editable.exitCode}: ${editable.stderr}`)
        assert.include(textsOf(yield* Ref.get(seen)), `--sandbox workspace-write --add-dir ${store} -c project_doc_max_bytes=131072 ping]`)
        yield* Ref.set(seen, [])
        const full = yield* turn('full-access')
        assert.strictEqual(full.exitCode, 0, `the CLI exited ${full.exitCode}: ${full.stderr}`)
        // Full access names no sandbox at all: Codex's escalations could not be answered here (owner r119).
        assert.include(textsOf(yield* Ref.get(seen)), '--dangerously-bypass-approvals-and-sandbox -c project_doc_max_bytes=131072 ping]')
      }),
    spawns(2),
  )
})
