import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { hotSinceVariable } from '@notrecode/runtime-contracts/serve-restart'
import { makeNodeListener } from '@notrecode/transport/node-server'
import { Effect, FileSystem, Option, Path, Schedule } from 'effect'
import { dropTurn, holdStarter, startedBy, startSuccessor, takeHotSince, takeServeSocket, unattended } from '../src/serve-successor.ts'

/** The variable set to `value` for one test, and put back as it was. */
const withVariable = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = globalThis.process.env[name]
      globalThis.process.env[name] = value
      return before
    }),
    before =>
      Effect.sync(() => {
        if (before === undefined) delete globalThis.process.env[name]
        else globalThis.process.env[name] = before
      }),
  )
const withHotSince = (value: string) => withVariable(hotSinceVariable, value)

/**
 * A successor kept `NOTRECODE_HOT_SINCE` in its environment for life, so every agent it started inherited it, and a
 * scratch `notre serve --hot` an agent ran replayed saves from hours before. Planted fault: drop the `delete` in
 * `takeHotSince`, and the child process below still lists the variable.
 */
describe('serve successor: the time a --hot server handed over', () => {
  it.live('is read once and never inherited by what the successor starts', () =>
    Effect.gen(function* () {
      yield* withHotSince('1798050572168')
      assert.strictEqual(yield* takeHotSince, 1_798_050_572_168)
      const child = yield* captureProcess({ command: 'env', timeout: '10 seconds', maxBytes: 1 << 20 })
      assert.isFalse(
        child.stdout.split('\n').some(line => line.startsWith(`${hotSinceVariable}=`)),
        'a process the successor starts must not see when it took over',
      )
      assert.isUndefined(yield* takeHotSince, 'a second read has nothing left')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('that is not a time counts as none, and is taken out all the same', () =>
    Effect.gen(function* () {
      yield* withHotSince('soon')
      assert.isUndefined(yield* takeHotSince)
      assert.isUndefined(globalThis.process.env[hotSinceVariable])
    }).pipe(Effect.scoped),
  )
})

describe('a server started from an agent turn', () => {
  it.live('hands nothing it starts the name of that turn, so a terminal in the page is the person', () =>
    Effect.gen(function* () {
      const names = ['NOTRE_THREAD_ID', 'NOTRE_AGENT_ID', 'NOTRE_RUN_ID', 'NOTRE_HOME']
      yield* Effect.forEach(names, name => withVariable(name, 'from-the-turn'))
      yield* dropTurn
      const child = yield* captureProcess({ command: 'env', timeout: '10 seconds', maxBytes: 1 << 20 })
      assert.notInclude(child.stdout, 'from-the-turn')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('a server the guard started', () => {
  it.effect('knows that no person did, so it prints no login link into its log, and tells nothing it starts', () =>
    Effect.gen(function* () {
      assert.isFalse(yield* unattended)
      yield* withVariable('NOTRECODE_SERVE_STARTED_BY', 'guard')
      yield* holdStarter
      assert.isTrue(yield* unattended)
      assert.strictEqual(yield* startedBy, 'guard')
      assert.isUndefined(globalThis.process.env['NOTRECODE_SERVE_STARTED_BY'])
    }).pipe(Effect.scoped),
  )
})

/** Inherited further, it would make a `notre serve` that an agent starts listen on whatever its own descriptor 3 is. */
describe('serve successor: the listening socket it inherits', () => {
  const variable = 'NOTRECODE_SERVE_SOCKET'

  it.effect('is read once, with the address it listens on', () =>
    Effect.gen(function* () {
      yield* withVariable(variable, '{"host":"::1","port":7340}')
      assert.deepStrictEqual(yield* takeServeSocket, { descriptor: 3, host: '::1', port: 7340 })
      assert.isUndefined(globalThis.process.env[variable])
      assert.isUndefined(yield* takeServeSocket, 'a second read has nothing left')
    }).pipe(Effect.scoped),
  )

  it.effect('that names no address counts as none, and is taken out all the same', () =>
    Effect.gen(function* () {
      yield* withVariable(variable, '3')
      assert.isUndefined(yield* takeServeSocket)
      assert.isUndefined(globalThis.process.env[variable])
    }).pipe(Effect.scoped),
  )

  /**
   * Who holds the socket can answer in the server's place, so it goes to the next server the old one starts itself and to
   * nothing else. Planted fault: put the variable in this process's environment instead of the successor's, and the
   * ordinary child below reads it.
   */
  it.live('goes to the successor alone, never to another process the server starts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-socket-' })
      const listener = yield* makeNodeListener({ port: 0, host: '127.0.0.1' })
      const descriptor = Option.getOrThrow(yield* listener.descriptor)
      const seen = `[ -S /dev/fd/3 ] && echo "holds a socket"; env | grep '^${variable}='`
      // A server's entry that says what it was given and ends, in the place of the next `notre serve`.
      const entry = path.join(home, 'entry.sh')
      yield* fs.writeFileString(entry, `#!/bin/sh\n${seen}\necho "said $1 $2"\n`, { mode: 0o755 })
      const start = (name: string, socket: { readonly descriptor: number; readonly host: string; readonly port: number } | undefined) =>
        Effect.gen(function* () {
          const options = { home: path.join(home, name), url: 'http://127.0.0.1:7340', host: undefined, previousPid: host.pid, ownerPipe: false, hot: false }
          const receipt = yield* startSuccessor({ ...options, socket }).pipe(Effect.provideService(Host, { ...host, execPath: entry, script: undefined }))
          const said = yield* fs.readFileString(receipt.log).pipe(
            Effect.orElseSucceed(() => ''),
            Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: text => text.includes('said serve --successor') }),
          )

          return { receipt, said }
        })

      const { receipt, said } = yield* start('handed', { descriptor, host: '127.0.0.1', port: 7340 })
      assert.strictEqual(said, `holds a socket\n${variable}={"host":"127.0.0.1","port":7340}\nsaid serve --successor\n`)
      assert.sameMembers(Object.keys(receipt), ['previousPid', 'nextPid', 'url', 'log'], 'the caller of a restart is not told about the socket')

      const ordinary = yield* captureProcess({
        command: '/bin/sh',
        args: ['-c', `${seen}; [ -e /dev/fd/${String(descriptor)} ] && echo "holds the listener"; echo done`],
        timeout: '10 seconds',
        maxBytes: 1 << 20,
      })
      assert.strictEqual(ordinary.stdout, 'done\n', 'an agent, a tool or a shell the server starts gets neither')
      assert.strictEqual((yield* start('not-handed', undefined)).said, 'said serve --successor\n', 'a successor that was handed none finds none')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
