import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host, ProcessStanding } from '@notrecode/host'
import { Effect, FileSystem, Path } from 'effect'
import { serveControl } from '../src/commands/serve-control.ts'

/**
 * `notre serve status` and `notre serve stop` read the home's record and lock without starting anything, and a stop
 * signals only a pid both of them name: a recorded pid that the OS recycled for another program must never get SIGTERM.
 */

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-control-' })
  yield* fs.makeDirectory(path.join(home, 'servers'), { recursive: true })
  const writeRecord = (input: { readonly pid: number; readonly unit?: string }) =>
    fs.writeFileString(
      path.join(home, 'servers', 'served.json'),
      JSON.stringify({
        schema: 3,
        pid: input.pid,
        url: 'http://127.0.0.1:9',
        startedAt: 1,
        safe: false,
        safeHint: null,
        build: 'b1',
        version: '0.0.0-test',
        ...(input.unit === undefined ? {} : { unit: input.unit }),
      }),
    )
  const writeLock = (pid: number) => fs.writeFileString(path.join(home, 'servers', 'serve.lock'), JSON.stringify({ pid }))

  return { home, writeRecord, writeLock }
})

const live = (name: string, test: () => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path | import('effect').Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie))

/** A pid no process holds: far above any pid_max this suite runs on. */
const deadPid = 2_000_000_000

describe('serve status', () => {
  live('a home with no record serves nothing', () =>
    Effect.gen(function* () {
      const { home } = yield* scratch
      const state = yield* serveControl.inspect(home)
      assert.strictEqual(state._tag, 'Stopped')
    }),
  )

  live('a record whose pid is gone is a stopped server, not a running one', () =>
    Effect.gen(function* () {
      const { home, writeRecord, writeLock } = yield* scratch
      yield* writeRecord({ pid: deadPid })
      yield* writeLock(deadPid)
      const state = yield* serveControl.inspect(home)
      assert.strictEqual(state._tag, 'Stopped')
    }),
  )

  live('a live pid that both the record and the lock name is the serving server', () =>
    Effect.gen(function* () {
      const { home, writeRecord, writeLock } = yield* scratch
      const host = yield* Host
      yield* writeRecord({ pid: host.pid, unit: 'notrecode-serve.service' })
      yield* writeLock(host.pid)
      const state = yield* serveControl.inspect(home)
      assert.deepStrictEqual(state, {
        _tag: 'Serving',
        pid: host.pid,
        ...(yield* ProcessStanding.of(host.pid)),
        url: 'http://127.0.0.1:9',
        build: 'b1',
        version: '0.0.0-test',
        unit: 'notrecode-serve.service',
        startedBy: undefined,
        answers: false,
      })
    }),
  )

  live('a live recorded pid the lock does not name is unverified', () =>
    Effect.gen(function* () {
      const { home, writeRecord, writeLock } = yield* scratch
      const host = yield* Host
      yield* writeRecord({ pid: host.pid })
      yield* writeLock(deadPid)
      const state = yield* serveControl.inspect(home)
      assert.strictEqual(state._tag, 'Unverified')
    }),
  )
})

describe('serve stop', () => {
  const serving = {
    _tag: 'Serving',
    pid: 42,
    niceness: 0,
    idleClass: false,
    url: 'http://127.0.0.1:7340',
    build: 'b1',
    version: 'v',
    unit: undefined,
    startedBy: undefined,
    answers: true,
  } as const

  it('stops a terminal server at once with SIGTERM, as Ctrl-C does', () => {
    assert.deepStrictEqual(serveControl.planStop({ state: serving, drain: false }), { _tag: 'Signal', pid: 42, signal: 'SIGTERM', unit: undefined })
  })

  it('drains with SIGUSR2: runs finish their step before the server exits', () => {
    assert.deepStrictEqual(serveControl.planStop({ state: serving, drain: true }), { _tag: 'Signal', pid: 42, signal: 'SIGUSR2', unit: undefined })
  })

  it('stops a service through systemd, so it does not start the server again', () => {
    const plan = serveControl.planStop({ state: { ...serving, unit: 'notrecode-serve.service' }, drain: false })
    assert.deepStrictEqual(plan, { _tag: 'Unit', pid: 42, argv: ['systemctl', '--user', 'stop', 'notrecode-serve.service'] })
  })

  it('drains a systemd unit first, then stops the unit', () => {
    const plan = serveControl.planStop({ state: { ...serving, unit: 'notrecode-serve.service' }, drain: true })
    assert.deepStrictEqual(plan, { _tag: 'Signal', pid: 42, signal: 'SIGUSR2', unit: ['systemctl', '--user', 'stop', 'notrecode-serve.service'] })
  })

  it('signals nothing when no server runs or the pid is not verified', () => {
    assert.strictEqual(serveControl.planStop({ state: { _tag: 'Stopped' }, drain: false })._tag, 'Nothing')
    assert.strictEqual(serveControl.planStop({ state: { _tag: 'Unverified', pid: 42, lockPid: undefined }, drain: false })._tag, 'Refused')
  })
})
