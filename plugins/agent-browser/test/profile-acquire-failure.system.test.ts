import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Deferred, Effect, Fiber, FileSystem, Path, Ref, Scope, Stream } from 'effect'
import { BrowserRefused } from '../src/contracts.ts'
import { makeBrowserSupervisor } from '../src/supervisor.ts'
import playwright from 'playwright-core/package.json' with { type: 'json' }

/**
 * The claim these tests make: an open that never becomes a session leaves nothing on disk. A launch that is refused
 * and a launch that is interrupted before the registry takes it both remove the Chromium profile they allocated, and a
 * session that does open still removes exactly its own profile.
 *
 * Nothing is mocked: the profile root is a real directory this test made and seals, the spawner is the real one with
 * one spawn held at the boundary, and the sidecar for the lifecycle cases is a harmless shell stand-in, so no Chromium
 * is installed, borrowed or lent here.
 */

const profileMarker = 'notrecode-browser-'

/** A directory this test owns and removes on the way out: the profile root a caller would configure. */
const scratchDirectory = (prefix: string): Effect.Effect<string, never, FileSystem.FileSystem | Scope.Scope> =>
  Effect.acquireRelease(
    Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectory({ prefix }).pipe(Effect.orDie)),
    directory => Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie)),
  )

/** Everything in the profile root: zero means the failed open left no profile behind. */
const profileEntries = (root: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(root))

/** Whether the OS still has this pid: `ps -p` exits non-zero for a pid that is gone. */
const alive = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-p', String(pid)]))
    const [code, out] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

    return Number(code) === 0 && out.includes(String(pid))
  })

/**
 * A sidecar stand-in: it takes the arguments the supervisor gives it as noise, waits for the one line a closing
 * session writes and exits with it, so a lifecycle case needs no browser.
 */
const sidecarStandIn = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const executable = path.join(directory, 'sidecar')
    yield* fs.writeFileString(executable, '#!/bin/sh\n# stands in for the Playwright sidecar: exits on the line a closing session sends.\nIFS= read -r line\n')
    yield* fs.chmod(executable, 0o755)

    return executable
  })

interface Hold {
  /** True until the held spawn has been seen: a later spawn in the same test is never held. */
  readonly first: Ref.Ref<boolean>
  readonly started: Deferred.Deferred<number>
  readonly gate: Deferred.Deferred<void>
}

/**
 * The real spawner with one spawn held at the boundary the supervisor publishes a session at: the child is running and
 * the profile exists, and the open has not yet entered the registry.
 */
const holdingSpawner = (hold: Hold) =>
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, real =>
    ChildProcessSpawner.make(command =>
      Effect.flatMap(real.spawn(command), handle =>
        Effect.flatMap(Ref.getAndSet(hold.first, false), first =>
          Effect.gen(function* () {
            if (!first) return handle
            yield* Deferred.succeed(hold.started, Number(handle.pid))
            yield* Deferred.await(hold.gate)

            return handle
          }),
        ),
      ),
    ),
  )

describe('browser profile acquisition', () => {
  it.effect(
    'a sidecar that ends before it answers refuses the call with its last words, long before the call would time out',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* Host
          const root = yield* scratchDirectory('notrecode-profile-root-')
          const executable = path.join(yield* scratchDirectory('notrecode-sidecar-stand-in-'), 'sidecar')
          yield* fs.writeFileString(executable, '#!/bin/sh\necho "no such entry" >&2\nexit 3\n')
          yield* fs.chmod(executable, 0o755)
          // The clock is the test's: the bound of a call never passes here, so only the ended process can refuse it.
          const supervisor = yield* makeBrowserSupervisor({ profileRoot: root }).pipe(Effect.provideService(Host, { ...host, execPath: executable }))
          const refused = yield* supervisor.call({ threadId: 'thread-ended', body: { method: 'snapshot' } }).pipe(Effect.flip)
          assert.include(refused.message, 'ended with code 3: no such entry')
          assert.include(refused.hint, 'browser.navigate')
          yield* supervisor.close('thread-ended')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.effect(
    'a machine without the browser program answers with the one step that installs it, not with "take a new snapshot"',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* scratchDirectory('notrecode-profile-root-')
          const empty = yield* scratchDirectory('notrecode-no-browsers-')
          const real = yield* ChildProcessSpawner.ChildProcessSpawner
          // The real sidecar and the real Playwright, which look for their browser in an empty folder.
          const spawner = ChildProcessSpawner.make(command =>
            real.spawn(
              command._tag === 'StandardCommand'
                ? ChildProcess.make(command.command, command.args, {
                    ...command.options,
                    env: { ...command.options.env, PLAYWRIGHT_BROWSERS_PATH: empty },
                  })
                : command,
            ),
          )
          const supervisor = yield* makeBrowserSupervisor({ profileRoot: root }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
          const refused = yield* supervisor.call({ threadId: 'thread-bare', body: { method: 'navigate', url: 'http://127.0.0.1:1/' } }).pipe(Effect.flip)
          yield* supervisor.closeAll
          assert.include(refused.hint, `npx --yes playwright-core@${playwright.version} install --no-remove chromium`)
          assert.notInclude(refused.hint, 'snapshot')
          assert.include(refused.message, empty, 'the message says where it looked')
          assert.notInclude(refused.message, '\n', 'without the box Playwright draws around its own, different command')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.effect(
    'a sidecar that cannot start is refused and leaves no profile behind',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* Host
          const root = yield* scratchDirectory('notrecode-profile-root-')
          // No executable at all: the sidecar this machine would start is not there, which is the refusal a person gets
          // on a host that never installed Playwright's Chromium.
          const supervisor = yield* makeBrowserSupervisor({ profileRoot: root }).pipe(
            Effect.provideService(Host, { ...host, execPath: path.join(root, 'no-such-sidecar-runtime') }),
          )
          try {
            const refused = yield* supervisor.session('thread-refused').pipe(Effect.flip)
            assert.instanceOf(refused, BrowserRefused)
            assert.include(refused.message, 'could not start', 'the refusal names what could not start')
            assert.include(refused.hint, 'notre upgrade', 'the hint repairs the program that is missing: this one is not the browser')
            assert.deepStrictEqual(yield* profileEntries(root), [], 'a browser that never started leaves no profile')
          } finally {
            yield* supervisor.closeAll
          }
          assert.deepStrictEqual(yield* profileEntries(root), [], 'closing a supervisor that never opened removes nothing else')
          assert.isTrue(yield* fs.exists(root), 'the profile root itself belongs to the caller')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.effect(
    'an open interrupted before publication leaves no process, no profile and no registry entry',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* Host
          const root = yield* scratchDirectory('notrecode-profile-root-')
          const fixture = yield* scratchDirectory('notrecode-sidecar-stand-in-')
          const executable = yield* sidecarStandIn(fixture)
          const hold: Hold = {
            first: yield* Ref.make(true),
            started: yield* Deferred.make<number>(),
            gate: yield* Deferred.make<void>(),
          }
          const spawner = yield* holdingSpawner(hold)
          const supervisor = yield* makeBrowserSupervisor({ profileRoot: root }).pipe(
            Effect.provideService(Host, { ...host, execPath: executable }),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )
          try {
            const opening = yield* supervisor.session('thread-held').pipe(Effect.forkScoped)
            const heldPid = yield* Deferred.await(hold.started)
            assert.isTrue(yield* alive(heldPid), 'the sidecar runs while its open is held before publication')
            const acquired = yield* profileEntries(root)
            assert.lengthOf(acquired, 1, 'the open allocated its profile before the sidecar started')
            assert.isTrue(acquired[0]?.startsWith(profileMarker) === true, `the profile is one this installation made: ${acquired.join(', ')}`)

            yield* Fiber.interrupt(opening)

            assert.isFalse(yield* alive(heldPid), 'an interrupted open leaves no sidecar process behind')
            assert.deepStrictEqual(yield* profileEntries(root), [], 'an interrupted open leaves no profile behind')

            // Nothing was published, so asking again starts a new sidecar instead of handing back the interrupted one.
            const reopened = yield* supervisor.session('thread-held')
            assert.notEqual(reopened.pid, heldPid, 'the interrupted open never entered the registry')
            assert.isTrue(yield* alive(reopened.pid), 'the session that did open runs')
            assert.lengthOf(yield* profileEntries(root), 1, 'the session that did open owns exactly one profile')

            yield* supervisor.close('thread-held')
            assert.isFalse(yield* alive(reopened.pid), 'closing the session stops its sidecar')
            assert.deepStrictEqual(yield* profileEntries(root), [], 'closing the session removes its profile')
          } finally {
            yield* supervisor.closeAll
          }
          assert.isTrue(yield* fs.exists(root), 'the profile root itself belongs to the caller')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.effect(
    'a session that opens removes exactly its own profile when it closes',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* Host
          const root = yield* scratchDirectory('notrecode-profile-root-')
          const fixture = yield* scratchDirectory('notrecode-sidecar-stand-in-')
          const executable = yield* sidecarStandIn(fixture)
          const supervisor = yield* makeBrowserSupervisor({ profileRoot: root }).pipe(Effect.provideService(Host, { ...host, execPath: executable }))
          try {
            const first = yield* supervisor.session('thread-a')
            const second = yield* supervisor.session('thread-b')
            assert.notEqual(first.profileDir, second.profileDir, 'each thread owns its own profile')
            assert.lengthOf(yield* profileEntries(root), 2, 'each open profile is a directory of the root')

            yield* supervisor.close('thread-a')
            assert.isFalse(yield* alive(first.pid), 'closing a session stops its sidecar')
            const remaining = yield* profileEntries(root)
            assert.deepStrictEqual(
              remaining,
              [second.profileDir.slice(second.profileDir.lastIndexOf('/') + 1)],
              'closing one session removes its own profile and nobody else',
            )

            yield* supervisor.closeAll
            assert.isFalse(yield* alive(second.pid), 'closing every session stops every sidecar')
            assert.deepStrictEqual(yield* profileEntries(root), [], 'closing every session removes every profile')
          } finally {
            yield* supervisor.closeAll
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )
})
