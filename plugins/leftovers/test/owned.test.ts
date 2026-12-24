import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Clock, Effect, FileSystem, type PlatformError, Path, Schema, Stream } from 'effect'
import { leftoversList, leftoversOwn, leftoversRemove, OwnedRecord } from '../src/contracts.ts'
import { leftoversPlugin } from '../src/index.ts'

/**
 * The ownership ledger and its `owned` kind, against a real filesystem and real pids: a record is listed only once the
 * owner that asked for it is gone, and removal takes the proof the record carries. No fake writes or kills what a fake
 * Host would, which is the claim under test — a record must never end a process or a folder it cannot prove it started.
 */

const sleeper = 'setInterval(() => {}, 1000)\n'

/** A temporary installation home plus one long-running child of this test, outside any supervisor. */
const fixture = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectory({ prefix: 'notrecode-leftovers-owned-' })
    const home = path.join(dir, 'home')
    yield* fs.makeDirectory(home, { recursive: true })
    const script = path.join(dir, 'sleeper.mjs')
    yield* fs.writeFileString(script, sleeper)

    return { dir, home, script, fs, path }
  })

/** The command line the operating system reports for `pid`: what a record has to match before it signals anything. */
const commandOf = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const text = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-p', String(pid), '-o', 'command='], { stdin: 'ignore' }))
        return yield* Stream.mkString(Stream.decodeText(handle.stdout))
      }),
    )

    return text.trim()
  })

/** Waits until the operating system no longer lists the pid: the signal itself says it is gone. */
const waitDead = (pid: number) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + 5_000
    const loop = (): Effect.Effect<void, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner> =>
      Effect.gen(function* () {
        if ((yield* commandOf(pid)) === '') return
        if ((yield* Clock.currentTimeMillis) >= deadline) return
        return yield* loop()
      })
    return yield* loop()
  })

/** A detached child this test owns; the caller stops it in a finalizer. */
const child = (script: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, [script], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }),
    )

    return Number(handle.pid)
  })

const kernelWith = (home: string) => makeKernel([leftoversPlugin({ home, olderThanDays: 0 })]).pipe(Effect.provide(NodeServices.layer))

/** A test owner: the pid of the process that started the thing, so a dead pid is a provably gone owner. */
const testOwner = (pid: number) => ({ thread: null, by: { id: 'leftovers-test', kind: 'human' }, test: true, pid, since: 0 })

const ownSleeper = (input: { readonly home: string; readonly pid: number; readonly script: string; readonly command: string }) =>
  Effect.gen(function* () {
    const kernel = yield* kernelWith(input.home)
    yield* kernel.invoke(leftoversOwn, {
      kind: 'server',
      key: 'dev-server',
      title: 'dev server',
      detail: 'a dev server this test started',
      owner: testOwner(process.pid),
      pid: input.pid,
      command: input.command,
    })

    return kernel
  })

describe('the ownership ledger', () => {
  it.live(
    'records a started thing, lists it only once its owner is gone, and forgets it after removal',
    () =>
      Effect.gen(function* () {
        const { home, script, dir, fs } = yield* fixture()
        const sleeperPid = yield* child(script)
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const command = yield* commandOf(sleeperPid)
            const kernel = yield* ownSleeper({ home, pid: sleeperPid, script, command })

            // The owner is this test process, still alive: nothing to reap, so nothing is listed.
            assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items, [])

            // The thing it started dies while its owner stays: the record is still owned, not a leftover.
            yield* Effect.sync(() => process.kill(sleeperPid, 'SIGKILL'))
            yield* waitDead(sleeperPid)
            assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items, [])

            // A record whose pid is dead and whose owner pid is dead is the leftover nobody will come back for.
            const orphanKernel = yield* kernelWith(home)
            yield* orphanKernel.invoke(leftoversOwn, {
              kind: 'daemon',
              key: 'watcher',
              title: 'watcher',
              detail: 'a watcher a test started',
              owner: { thread: null, by: null, test: true, pid: 999_999, since: 0 },
              pid: 999_998,
              command: 'watch something',
            })
            const listed = yield* orphanKernel.invoke(leftoversList, { kinds: ['owned'] })
            assert.deepStrictEqual(
              listed.items.map(entry => [entry.id, entry.ownerGone]),
              [['owned:daemon/watcher', true]],
            )
            assert.include(listed.items[0]?.detail ?? '', 'a test run')

            const removed = yield* orphanKernel.invoke(leftoversRemove, { ids: ['owned:daemon/watcher'], confirm: true })
            assert.deepStrictEqual(removed.outcomes, [{ id: 'owned:daemon/watcher', removed: true, message: 'Pid 999998 already exited.' }])
            assert.deepStrictEqual((yield* orphanKernel.invoke(leftoversList, { kinds: ['owned'] })).items, [])
          }),
          Effect.gen(function* () {
            yield* Effect.sync(() => {
              try {
                process.kill(sleeperPid, 'SIGKILL')
              } catch {
                // already gone
              }
            })
            yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    // A real child, a real `ps` and a real ledger: 2–6 s on a loaded machine.
    20_000,
  )

  it.live(
    'refuses a pid whose command line no longer matches the record, and leaves it running',
    () =>
      Effect.gen(function* () {
        const { home, script, dir, fs } = yield* fixture()
        const sleeperPid = yield* child(script)
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const kernel = yield* ownSleeper({ home, pid: sleeperPid, script, command: 'next dev --port 3000' })
            // Its owner is gone, so the record is listed: the proof is what removal checks, not the listing.
            yield* kernel.invoke(leftoversOwn, {
              kind: 'process',
              key: 'dev',
              title: 'dev',
              detail: 'a dev server',
              owner: { thread: null, by: null, test: true, pid: 999_997, since: 0 },
              pid: sleeperPid,
              command: 'next dev --port 3000',
            })
            const listed = yield* kernel.invoke(leftoversList, { kinds: ['owned'] })
            assert.deepStrictEqual(
              listed.items.map(entry => entry.id),
              ['owned:process/dev'],
            )

            const removed = yield* kernel.invoke(leftoversRemove, { ids: ['owned:process/dev'], confirm: true })
            assert.strictEqual(removed.outcomes[0]?.removed, false)
            assert.include(removed.outcomes[0]?.message ?? '', 'the pid was reused, so nothing was signalled')
            assert.isTrue((yield* commandOf(sleeperPid)).length > 0, 'the child still runs')
            // The record stays: nothing was removed, so the preview still holds it.
            assert.deepStrictEqual(
              (yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items.map(entry => entry.id),
              ['owned:process/dev'],
            )
          }),
          Effect.gen(function* () {
            yield* Effect.sync(() => {
              try {
                process.kill(sleeperPid, 'SIGKILL')
              } catch {
                // already gone
              }
            })
            yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'deletes a marked folder and refuses one without the marker',
    () =>
      Effect.gen(function* () {
        const { home, dir, fs, path } = yield* fixture()
        const marked = path.join(dir, 'scratch-marked')
        const unmarked = path.join(dir, 'scratch-unmarked')
        yield* fs.makeDirectory(marked, { recursive: true })
        yield* fs.makeDirectory(unmarked, { recursive: true })
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const kernel = yield* kernelWith(home)
            const record = {
              kind: 'scratch' as const,
              title: 'scratch home',
              detail: 'a scratch verification home',
              owner: { thread: null, by: null, test: true, pid: 999_996, since: 0 },
            }
            yield* kernel.invoke(leftoversOwn, { ...record, key: marked, path: marked, marker: path.join(marked, '.notrecode-owned') })
            yield* kernel.invoke(leftoversOwn, { ...record, key: unmarked, path: unmarked, marker: path.join(unmarked, '.notrecode-owned') })
            assert.strictEqual((yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items.length, 2)

            // No marker yet: the doubt keeps both folders.
            const refused = yield* kernel.invoke(leftoversRemove, {
              ids: [`owned:scratch/${unmarked}`],
              confirm: true,
            })
            assert.strictEqual(refused.outcomes[0]?.removed, false)
            assert.include(refused.outcomes[0]?.message ?? '', 'does not carry the marker')
            assert.isTrue(yield* fs.exists(unmarked))

            // With the marker naming the record, the folder is this record's own and goes.
            const marker = path.join(marked, '.notrecode-owned')
            yield* fs.writeFileString(marker, `owned:scratch/${marked}\n`)
            const removed = yield* kernel.invoke(leftoversRemove, { ids: [`owned:scratch/${marked}`], confirm: true })
            assert.deepStrictEqual(removed.outcomes, [{ id: `owned:scratch/${marked}`, removed: true, message: 'Deleted.' }])
            assert.isFalse(yield* fs.exists(marked))
            assert.deepStrictEqual(
              (yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items.map(entry => entry.id),
              [`owned:scratch/${unmarked}`],
            )
          }),
          fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'never deletes a folder that holds a picture, and says which one',
    () =>
      Effect.gen(function* () {
        const { home, dir, fs, path } = yield* fixture()
        const kernel = yield* kernelWith(home)
        const folder = (name: string, copies?: boolean) =>
          Effect.gen(function* () {
            const root = path.join(dir, name)
            const marker = path.join(root, '.notrecode-owned')
            yield* fs.makeDirectory(path.join(root, 'deep', 'shots'), { recursive: true })
            const { id } = yield* kernel.invoke(leftoversOwn, {
              kind: 'scratch',
              key: root,
              title: name,
              detail: 'a scratch folder',
              owner: { thread: null, by: null, test: true, pid: 999_996, since: 0 },
              path: root,
              marker,
              ...(copies === undefined ? {} : { copies }),
            })
            yield* fs.writeFileString(marker, `${id}\n`)

            return { id, root, shot: path.join(root, 'deep', 'shots', 'phone.webp') }
          })
        const remove = (id: string) => Effect.map(kernel.invoke(leftoversRemove, { ids: [id], confirm: true }), result => result.outcomes[0])
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const pictured = yield* folder('pictured')
            yield* fs.writeFileString(pictured.shot, 'a picture')
            const [listed] = (yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items
            assert.deepStrictEqual([listed?.removable, listed?.pictures, listed?.reasons], [false, 1, ['pictures']])
            assert.include(listed?.blocker ?? '', path.join('deep', 'shots', 'phone.webp'))
            const refused = yield* remove(pictured.id)
            assert.strictEqual(refused?.removed, false)
            assert.include(refused?.message ?? '', 'No clean-up deletes pictures')
            assert.isTrue(yield* fs.exists(pictured.shot))

            // A commit's export holds only what the commit keeps, so its pictures are not lost with it.
            const exported = yield* folder('exported', true)
            yield* fs.writeFileString(exported.shot, 'a committed picture')
            assert.deepStrictEqual(yield* remove(exported.id), { id: exported.id, removed: true, message: 'Deleted.' })

            // An installed package's icon is not work waiting for a look.
            const installed = yield* folder('installed')
            yield* fs.makeDirectory(path.join(installed.root, 'node_modules', 'icons'), { recursive: true })
            yield* fs.writeFileString(path.join(installed.root, 'node_modules', 'icons', 'logo.png'), 'an icon')
            assert.deepStrictEqual(yield* remove(installed.id), { id: installed.id, removed: true, message: 'Deleted.' })
          }),
          fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.effect('an owner nobody can judge is never listed: a thread owner without the threads plugin stays a doubt', () =>
    Effect.gen(function* () {
      const { home, dir, fs } = yield* fixture()
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const kernel = yield* kernelWith(home)
          yield* kernel.invoke(leftoversOwn, {
            kind: 'job',
            key: 'shell-1',
            title: 'shell job',
            detail: 'a background job',
            owner: { thread: 'thread-with-no-record', by: { id: 'agent', kind: 'agent' }, test: false, pid: null, since: 0 },
          })
          assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items, [])
          const removed = yield* kernel.invoke(leftoversRemove, { ids: ['owned:job/shell-1'], confirm: true })
          assert.deepStrictEqual(removed.outcomes, [
            {
              id: 'owned:job/shell-1',
              removed: false,
              message: 'Not a current leftover: run leftovers.list again.',
            },
          ])
        }),
        fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('preview marks an unproved leftover blocked, and removal refuses it', () =>
    Effect.gen(function* () {
      const { home, dir, fs } = yield* fixture()
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const kernel = yield* kernelWith(home)
          // The owner of both records: a test run whose pid is dead, so both are leftovers nobody will come back for.
          const owner = { thread: null, by: null, test: true, pid: 999_995, since: 0 }
          // Positive control: a record that kept the command line it started is what removal can act on.
          yield* kernel.invoke(leftoversOwn, {
            kind: 'server',
            key: 'dev-server',
            title: 'dev server',
            detail: 'a dev server this test started',
            owner,
            pid: 999_994,
            command: 'next dev --port 3000',
          })
          // A job is recorded by name only: no pid, no marked folder, so nothing proves what removing it would end.
          yield* kernel.invoke(leftoversOwn, {
            kind: 'job',
            key: 'shell-1',
            title: 'shell job',
            detail: 'a background job this test started',
            owner,
          })

          const listed = yield* kernel.invoke(leftoversList, { kinds: ['owned'] })
          assert.deepStrictEqual(
            listed.items.map(entry => [entry.id, entry.removable, entry.blocker]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
            [
              ['owned:job/shell-1', false, 'This record has neither a pid nor a marked folder: it cannot prove what to remove. Delete the leftover yourself.'],
              ['owned:server/dev-server', true, null],
            ],
          )

          const removed = yield* kernel.invoke(leftoversRemove, { ids: ['owned:job/shell-1'], confirm: true })
          assert.deepStrictEqual(removed.outcomes, [
            {
              id: 'owned:job/shell-1',
              removed: false,
              // The receipt carries the owner's blocker line; removal changes nothing and says why.
              message: 'This record has neither a pid nor a marked folder: it cannot prove what to remove. Delete the leftover yourself.',
            },
          ])
          // Nothing was removed, so the preview still holds both rows.
          assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['owned'] })).items.map(entry => entry.id).sort(), [
            'owned:job/shell-1',
            'owned:server/dev-server',
          ])
        }),
        fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a ledger the preview cannot read fails that kind instead of reading as empty', () =>
    Effect.gen(function* () {
      const { home, dir, fs, path } = yield* fixture()
      yield* Effect.ensuring(
        Effect.gen(function* () {
          // A directory where the ledger file belongs: readable as "nothing recorded" would hide an orphan.
          yield* fs.makeDirectory(path.join(home, 'leftovers', 'owners.json'), { recursive: true })
          const kernel = yield* kernelWith(home)
          const listed = yield* kernel.invoke(leftoversList, { kinds: ['owned'] })
          assert.deepStrictEqual(
            listed.kinds.map(kind => [kind.kind, kind.state]),
            [['owned', 'failed']],
          )
          assert.include(listed.kinds[0]?.message ?? '', 'Reading owned leftovers failed')
        }),
        fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps the first start time and one row when the same thing is recorded twice', () =>
    Effect.gen(function* () {
      const { home, dir, fs } = yield* fixture()
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const kernel = yield* kernelWith(home)
          const before = yield* Clock.currentTimeMillis
          const input = {
            kind: 'process' as const,
            key: 'web',
            title: 'web',
            detail: 'a web server',
            owner: testOwner(process.pid),
          }
          const first = yield* kernel.invoke(leftoversOwn, input)
          const second = yield* kernel.invoke(leftoversOwn, { ...input, title: 'web again' })
          assert.strictEqual(first.id, 'owned:process/web')
          assert.isAtLeast(first.startedAt, before)
          assert.strictEqual(second.startedAt, first.startedAt)
          const ledger = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(OwnedRecord)))(yield* fs.readFileString(`${home}/leftovers/owners.json`))
          assert.strictEqual(ledger.length, 1)
          assert.deepStrictEqual(ledger[0]?.title, 'web again')
        }),
        fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
