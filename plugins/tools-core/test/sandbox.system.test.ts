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
    'a command cannot connect to Docker, the system or desktop bus or the Nix daemon, with or without the network',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const connect = context.path.join(context.root, 'connect.py')
        // One line per socket. Only the connection is tried, nothing is asked of the service behind it. A machine without
        // one of these services still tells a closed sandbox (EPERM) from an open one (ENOENT).
        yield* context.fs.writeFileString(
          connect,
          [
            'import os, socket',
            'for path in ["/run/docker.sock", "/run/dbus/system_bus_socket", f"/run/user/{os.getuid()}/bus", "/nix/var/nix/daemon-socket/socket"]:',
            '    try:',
            '        socket.socket(socket.AF_UNIX).connect(path)',
            '        print("connected")',
            '    except OSError as error:',
            '        print(error.strerror)',
          ].join('\n'),
        )
        for (const network of [false, true]) {
          const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce', network } } })
          const tried = output(yield* bound.kernel.invoke(shellRun, { command: `python3 -I ${connect}` }))
          assert.strictEqual(tried.stdout, 'Operation not permitted\n'.repeat(4), `network: ${network}`)
        }
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce' } } })
        const failed = output(
          yield* bound.kernel.invoke(shellRun, { command: `python3 -I -c 'import socket; socket.socket(socket.AF_UNIX).connect("/run/docker.sock")'` }),
        )
        assert.notStrictEqual(failed.exitCode, 0)
        assert.include(failed.stderr, 'the sandbox closes local sockets')
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(3),
  )

  it.live.skipIf(bwrap === undefined)(
    'git, Python, pipes, heredocs and an exit code work under the socket filter',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce' } } })
        const run = (command: string) => Effect.map(bound.kernel.invoke(shellRun, { command }), output)
        const commit = 'git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m first'
        assert.strictEqual((yield* run(`git init -q . && ${commit} && git log --format=%s`)).stdout, 'first\n')
        const child = 'import subprocess, socket; a, b = socket.socketpair(); print(subprocess.check_output(["echo", "child"]).decode(), end="")'
        assert.strictEqual((yield* run(`python3 -I -c '${child}'`)).stdout, 'child\n')
        assert.strictEqual((yield* run('printf "b\\na\\n" | sort | head -n 1')).stdout, 'a\n')
        assert.strictEqual((yield* run('cat <<END\nfrom a heredoc\nEND')).stdout, 'from a heredoc\n')
        assert.strictEqual((yield* run('exit 7')).exitCode, 7)
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(5),
  )

  it.live.skipIf(bwrap === undefined)(
    'a filter the kernel does not load refuses the command with the reason, and nothing runs',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        // The real bubblewrap and the real kernel, handed eight bytes that are no instruction.
        const broken = context.path.join(context.outside, 'bwrap')
        yield* context.fs.writeFileString(context.path.join(context.outside, 'filter'), '\u007f'.repeat(8))
        yield* context.fs.writeFileString(broken, `#!/bin/sh\nexec ${bwrap} "$@" 9<${context.path.join(context.outside, 'filter')}\n`, { mode: 0o755 })
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce', bwrap: broken } } })
        const error = yield* Effect.flip(bound.kernel.invoke(shellRun, { command: 'printf ran > ran.txt' }))
        assert.strictEqual(error._tag, 'ShellFailure')
        if (error._tag !== 'ShellFailure') return
        assert.include(error.message, 'did not load the filter for local sockets; the command did not run')
        assert.include(error.hint, `notre config set tools.sandbox '{"mode":"off"}'`)
        assert.isFalse(yield* context.fs.exists(context.path.join(context.root, 'ran.txt')))
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(1),
  )

  it.live.skipIf(bwrap === undefined)(
    'a sandboxed command past its timeout is stopped with everything it started',
    () =>
      Effect.gen(function* () {
        const context = yield* roots
        const bound = yield* workspace({ root: context.root, tools: { sandbox: { mode: 'enforce' } } })
        // The lock lives as long as a process of the command does, whatever namespace its pid is in.
        const stopped = output(
          yield* bound.kernel.invoke(shellRun, { command: 'exec 8>lock; flock 8; echo started; sleep 60 & wait', timeoutMs: 2_500, onTimeout: 'kill' }),
        )
        assert.deepInclude(stopped, { status: 'timedOut', stdout: 'started\n' })
        assert.strictEqual(output(yield* bound.kernel.invoke(shellRun, { command: 'flock -w 5 lock echo free' })).stdout, 'free\n')
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns(2) + 2_500,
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
