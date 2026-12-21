import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Cause, Config, Effect, FileSystem, Path, Queue, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { bootstrap, bootstrapInput } from '../bootstrap.ts'

/**
 * The worker bootstrap ends with its sender. A stub `node` stands in for the fleet worker: it prints `started`, then
 * either runs until something stops it (a worker nobody drains) or exits on its own (a drained one). The test keeps the
 * script's stdin in a queue, so closing it is the sender going away — no sleep, each step waits on the line before it.
 */

const stubNode = [
  '#!/bin/sh',
  'while [ $# -gt 0 ]; do if [ "$1" = --home ]; then echo "home=$2"; fi; shift; done',
  'if [ "$STUB_WORKER" = drain ]; then echo started; exit 0; fi',
  'sh -c \'trap "" HUP TERM; exec sleep 300\' &',
  'child=$!',
  'echo "child=$child"',
  'echo started',
  'wait',
  '',
].join('\n')

const isAlive = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  })

const runBootstrap = (input: { readonly mode: 'run' | 'drain'; readonly closeStdin: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-bootstrap-' })
    const bin = path.join(root, 'bin')
    yield* fs.makeDirectory(bin)
    yield* fs.writeFileString(path.join(bin, 'node'), stubNode)
    yield* fs.writeFileString(path.join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n')
    yield* fs.chmod(path.join(bin, 'node'), 0o755)
    yield* fs.chmod(path.join(bin, 'pnpm'), 0o755)
    const home = path.join(root, 'home')
    const searchPath = yield* Config.String('PATH')

    const stdin = yield* Queue.unbounded<Uint8Array, Cause.Done>()
    for (const chunk of bootstrapInput({ token: 'scratch-token', source: new TextEncoder().encode('// the worker bundle\n') })) yield* Queue.offer(stdin, chunk)
    const script = yield* spawner.spawn(
      ChildProcess.make('bash', ['-c', bootstrap({ port: '1', workerId: 'scratch' })], {
        env: {
          HOME: home,
          XDG_CACHE_HOME: path.join(home, '.cache'),
          XDG_STATE_HOME: path.join(home, '.local', 'state'),
          PATH: `${bin}:${searchPath}`,
          STUB_WORKER: input.mode,
        },
        extendEnv: true,
        stdin: Stream.fromQueue(stdin),
      }),
    )
    const greeting = yield* script.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.takeUntil(line => line === 'started'),
      Stream.runCollect,
    )
    const workerHome = greeting.find(line => line.startsWith('home='))?.slice('home='.length) ?? ''
    const childPid = Number(greeting.find(line => line.startsWith('child='))?.slice('child='.length) ?? 0)
    if (input.closeStdin) yield* Queue.end(stdin)
    const exitCode = Number(yield* script.exitCode)
    const runs = yield* fs.readDirectory(path.join(home, '.notrecode-test-remote', 'runs'))

    return { exitCode, runs, workerHome: path.relative(home, workerHome), childPid }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the worker bootstrap', () => {
  it.live('stops the worker and removes its run folder when the sender goes away', () =>
    Effect.gen(function* () {
      const ended = yield* runBootstrap({ mode: 'run', closeStdin: true })
      assert.notStrictEqual(ended.exitCode, 0, 'a worker stopped by its lost sender is not a clean drain')
      assert.deepEqual(ended.runs, [])
      assert.isAbove(ended.childPid, 0, 'the stub worker started a child process')
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* isAlive(ended.childPid).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: alive => !alive }),
            Effect.timeoutOption('2 seconds'),
          )
          assert.isFalse(yield* isAlive(ended.childPid), "the worker's child process is reaped with it")
        }),
        Effect.sync(() => {
          try {
            process.kill(ended.childPid, 'SIGKILL')
          } catch {}
        }),
      )
    }),
  )

  it.live('ends with a drained worker while the sender still holds stdin open', () =>
    Effect.gen(function* () {
      const ended = yield* runBootstrap({ mode: 'drain', closeStdin: false })
      assert.strictEqual(ended.exitCode, 0)
      assert.deepEqual(ended.runs, [])
    }),
  )

  // oxlint obeys every .gitignore above the checkout, also outside a git repository, and a home .gitignore commonly lists
  // `/.cache` and `*.local`: a checkout under either lints no file at all (2026-12-13, one fleet host).
  it.live('runs the worker in a folder of its own under the home, outside ~/.cache and ~/.local', () =>
    Effect.gen(function* () {
      const ended = yield* runBootstrap({ mode: 'drain', closeStdin: false })
      assert.match(ended.workerHome, /^\.notrecode-test-remote\/runs\/run\.[A-Za-z0-9]{8}$/u)
    }),
  )

  // The run drains the worker itself when it ends; the fleet's "enroll this machine again" advice made that look like host
  // state someone had to fix (2026-12-14).
  it('starts the worker as a one-shot, so its drain reads as the run ending', () => {
    assert.include(bootstrap({ port: '1', workerId: 'scratch' }), '--one-shot')
  })
})
