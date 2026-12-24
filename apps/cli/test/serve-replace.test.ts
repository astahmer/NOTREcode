import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { bufferedOutput } from '@notrecode/cli-plugin'
import { Host } from '@notrecode/host'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Ref, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { makeNodeHttpServer } from '@notrecode/transport'
import { HealthProof } from '@notrecode/transport/health'
import { replaceServe } from '../src/commands/serve-replace.ts'
import { type LiveServer, served } from '../src/served.ts'
import { CliSettings, settingsFromArgs } from '../src/settings.ts'

/**
 * `notre serve --restart` on a systemd host asks the running server to start its own successor, which takes a token. A
 * server that cannot prove itself (a build older than the proof) gets none, so the restart must reach systemd instead:
 * refusing would leave the update waiting for a person.
 */

const unit = 'notrecode-scratch.service'
const password = 'password-of-the-next-server'

const exited = (code: number, stderr: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(4321),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: 'Exited', code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.make(new TextEncoder().encode(stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  })

/** `notre serve --restart` against an unproven server of `unit`; `systemctl` answers with what `restarted` does. */
const restart = (restarted: (home: string) => Effect.Effect<ReturnType<typeof exited>, never, FileSystem.FileSystem | Path.Path>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-replace-' })
    const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const ran = yield* Ref.make<ReadonlyArray<string>>([])
    const spawner = ChildProcessSpawner.make(command => {
      // `ps` only reads who asked for the restart, for the log (`restart-record.ts`): it restarts nothing.
      if (command._tag === 'StandardCommand' && command.command === 'ps') return Effect.succeed(exited(1, ''))

      return Ref.update(ran, seen => [...seen, command._tag === 'StandardCommand' ? [command.command, ...command.args.map(String)].join(' ') : '<piped>']).pipe(
        Effect.andThen(restarted(home)),
        Effect.provide(platform),
      )
    })
    const output = yield* bufferedOutput
    const live: LiveServer = {
      // Above the highest pid Linux and macOS hand out: the server that serves next is another one.
      pid: 2_147_483_646,
      url: 'http://127.0.0.1:1',
      build: 'older',
      hot: false,
      version: '0.0.0-older',
      unit,
      explicitHost: undefined,
      startedBy: undefined,
      answered: true,
      provenPassword: undefined,
    }
    const exit = yield* replaceServe({
      live,
      restart: true,
      open: false,
      opener: () => Effect.die(new Error('no browser was asked for')),
      ownerPipe: false,
      hot: false,
      profile: undefined,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Host, { ...(yield* Host), platform: 'linux' }),
      Effect.provide(
        Layer.mergeAll(
          output.layer,
          Layer.succeed(CliSettings, settingsFromArgs([], { stdoutIsTerminal: false, noColor: true, dumbTerminal: false })),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home, NOTRECODE_HOME: home, NOTRECODE_PROJECT: path.join(home, 'project') } })),
        ),
      ),
      Effect.result,
    )

    return { exit, ran: yield* Ref.get(ran), stdout: yield* output.stdout }
  })

describe('a restart of a systemd unit whose server cannot prove itself', () => {
  it.live('restarts the unit, sends that server nothing, and waits for the next one', () =>
    Effect.gen(function* () {
      const next = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
      yield* next.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest

          return HttpServerResponse.text(JSON.stringify({ status: 'ok', proof: yield* HealthProof.answer(password, request.url) }))
        }),
      )
      const url = HttpServer.formatAddress(next.address)
      const { exit, ran, stdout } = yield* restart(home => Effect.as(served.record({ home, url, password }), exited(0, '')))
      assert.strictEqual(exit._tag, 'Success', JSON.stringify(exit))
      assert.deepStrictEqual(ran, [`systemctl --user --no-block restart ${unit}`])
      assert.include(stdout, `serves it now, under ${unit}`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('says where to read why when systemd refuses', () =>
    Effect.gen(function* () {
      const { exit } = yield* restart(() => Effect.succeed(exited(5, 'Unit not found.')))
      assert.strictEqual(exit._tag, 'Failure')
      if (exit._tag !== 'Failure') return
      const { failure } = exit
      if (!('hint' in failure)) return assert.fail(`no next step: ${failure.message}`)
      assert.include(failure.message, 'Unit not found.')
      assert.include(failure.hint, `journalctl --user -u ${unit}`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
