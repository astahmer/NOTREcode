import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type ShellRunResult, shellRun } from '../src/contracts.ts'
import { workspace } from './harness.ts'

/**
 * Real bubblewrap, real writes, real network namespaces: this file is the proof that the Linux sandbox holds, so nothing
 * here is simulated. Each case spawns one or two shells; the deadline only bounds a hung run, and `NodeServices` is
 * provided for the temporary trees the cases build.
 */
const spawns = (count: number) => 20_000 + count * 4_000

/**
 * The three paths `sandbox.ts` probes. A machine without one has no mechanism to prove, so the cases that need a real
 * sandbox skip there and say so, while the two that must hold everywhere (a missing binary refuses, `mode: off` runs
 * unsandboxed) still run on a Linux box without bubblewrap.
 */
const bwrap = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    for (const candidate of ['/usr/bin/bwrap', '/bin/bwrap', '/run/current-system/sw/bin/bwrap']) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }

    return undefined
  }).pipe(Effect.provide(NodeServices.layer)),
)

/** Every interface a `/proc/net/dev` lists: the sandbox's own when its network namespace is private. */
const interfacesOf = (netDev: string) =>
  netDev.split('\n').flatMap(line => {
    const index = line.indexOf(':')
    const name = index <= 0 ? '' : line.slice(0, index).trim()
    return name === '' || name === 'Inter-|' || name === 'face' ? [] : [name]
  })

/** The one variant these tests read: a command that ran to completion, not a background job. */
const output = (result: ShellRunResult) => {
  if (result._tag !== 'Completed') throw new Error('expected the command to finish, got a background job')
  return result
}

/**
 * A workspace root and one directory outside it, both fresh: what the sandbox keeps read-only unless granted. They live
 * under `/var/tmp` because the sandbox mounts a private `/tmp`, so a `/tmp` path would simply not exist inside it.
 */
const roots = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'shell-sandbox-', directory: '/var/tmp' })
  const root = path.join(base, 'workspace')
  const outside = path.join(base, 'outside')
  yield* fs.makeDirectory(root, { recursive: true })
  yield* fs.makeDirectory(outside, { recursive: true })

  return { fs, path, root, outside }
})

describe.skipIf(globalThis.process.platform !== 'linux')('shell.run inside the OS sandbox', () => {
  it.live.skipIf(bwrap === undefined)(
    'mode enforce makes the rest of the disk read-only, and the output names the setting that grants a path',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce' } } })
        const refusedPath = context.path.join(context.outside, 'refused')
        const refused = output(yield* bound.kernel.invoke(shellRun, { command: `touch ${refusedPath}` }))
        assert.notStrictEqual(refused.exitCode, 0)
        assert.match(refused.stderr, /Read-only file system/u)
        assert.include(refused.stderr, 'shell-sandbox:')
        assert.include(refused.stderr, 'sandbox.allowWrite')
        assert.isFalse(yield* context.fs.exists(refusedPath), 'nothing was written outside the workspace')
        // The workspace itself stays writable, so an ordinary command still works inside the sandbox.
        const inside = output(yield* bound.kernel.invoke(shellRun, { command: 'printf sandboxed > inside.txt && cat inside.txt' }))
        assert.strictEqual(inside.stdout, 'sandboxed')
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(2),
  )

  it.live.skipIf(bwrap === undefined)(
    'a command keeps the choice of what happens at its time limit inside the sandbox',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce' } } })
        const kept = yield* bound.kernel.invoke(shellRun, { command: 'exec sleep 30', timeoutMs: 1_500, onTimeout: 'background' })
        assert.deepInclude(kept, { _tag: 'Backgrounded', status: 'running' })
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    spawns(1),
  )

  it.live.skipIf(bwrap === undefined)(
    'a path named in allowWrite is writable, and the rest of the disk still is not',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const target = context.path.join(context.outside, 'granted')
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce', allowWrite: [context.outside] } } })
        const granted = output(yield* bound.kernel.invoke(shellRun, { command: `printf granted > ${target} && cat ${target}` }))
        assert.strictEqual(granted.stdout, 'granted')
        assert.strictEqual(yield* context.fs.readFileString(target), 'granted')
        const elsewhere = output(yield* bound.kernel.invoke(shellRun, { command: 'touch /sandbox-should-refuse' }))
        assert.match(elsewhere.stderr, /Read-only file system/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(2),
  )

  it.live.skipIf(bwrap === undefined)(
    'the network is refused unless it is granted: a private network namespace sees its downed loopback only',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const host = interfacesOf(yield* context.fs.readFileString('/proc/net/dev'))
        const denied = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce' } } })
        const closed = output(yield* denied.kernel.invoke(shellRun, { command: 'cat /proc/net/dev' }))
        assert.deepStrictEqual(interfacesOf(closed.stdout), ['lo'], 'only the sandbox loopback exists')
        const granted = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce', network: true } } })
        const shared = output(yield* granted.kernel.invoke(shellRun, { command: 'cat /proc/net/dev' }))
        assert.deepStrictEqual(interfacesOf(shared.stdout).toSorted(), host.toSorted(), 'the host network stack is reachable when it is granted')
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(2),
  )

  it.live.skipIf(bwrap === undefined)(
    'a configured cap is enforced: a write past the file-size limit fails, and the file stops at the cap',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce', fileSizeMb: 1 } } })
        const capped = output(yield* bound.kernel.invoke(shellRun, { command: 'head -c 4000000 /dev/zero > big.bin' }))
        assert.notStrictEqual(capped.exitCode, 0)
        const size = Number((yield* context.fs.stat(context.path.join(context.root, 'big.bin'))).size)
        assert.isAbove(size, 0)
        assert.isAtMost(size, 1_048_576)
        const limits = output(yield* bound.kernel.invoke(shellRun, { command: 'grep "Max file size" /proc/self/limits' }))
        assert.include(limits.stdout, '1048576')
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(2),
  )

  it.live(
    'mode enforce refuses to run anything when the sandbox binary is missing, instead of falling back',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const marker = context.path.join(context.root, 'ran.txt')
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce', bwrap: '/nonexistent/bwrap' } } })
        const error = yield* Effect.flip(bound.kernel.invoke(shellRun, { command: `printf ran > ${marker}` }))
        assert.strictEqual(error._tag, 'ShellFailure')
        if (error._tag !== 'ShellFailure') return
        assert.include(error.message, 'did not run')
        assert.include(error.hint, `notre config set tools.sandbox '{"mode":"off"}'`)
        assert.isFalse(yield* context.fs.exists(marker), 'the command never ran unsandboxed')
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(1),
  )

  it.live.skipIf(bwrap === undefined)(
    'an allowWrite path that does not exist refuses the call before anything runs',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const missing = context.path.join(context.outside, 'nowhere')
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce', allowWrite: [missing] } } })
        const error = yield* Effect.flip(bound.kernel.invoke(shellRun, { command: 'printf ran > ran.txt' }))
        assert.strictEqual(error._tag, 'ShellFailure')
        if (error._tag !== 'ShellFailure') return
        assert.include(error.message, missing)
        assert.include(error.hint, 'sandbox.allowWrite')
        assert.isFalse(yield* context.fs.exists(context.path.join(context.root, 'ran.txt')))
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(1),
  )

  it.live(
    'mode off is the only unsandboxed run, and it behaves exactly as before',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const target = context.path.join(context.outside, 'unsandboxed')
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'off' } } })
        const result = output(yield* bound.kernel.invoke(shellRun, { command: `printf off > ${target} && cat ${target}` }))
        assert.strictEqual(result.stdout, 'off')
        assert.strictEqual(yield* context.fs.readFileString(target), 'off')
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(1),
  )
})
