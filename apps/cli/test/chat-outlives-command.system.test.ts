import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { eventually } from './shared-server.ts'

const main = new URL('../src/main.ts', import.meta.url)

const RunList = Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String })))

/**
 * VISION §6 item 10, across real processes: `notre serve` and a one-shot `notre chat` are two OS processes on one home.
 * The chat hands its turn to the serve, Ctrl-C (a real SIGINT) ends the chat process with a line saying where to follow
 * the turn, and the turn still completes on the serve after the process that started it is gone. The signal's first line
 * says `detaching…`, since the turn is not being stopped (M52).
 */
describe('a turn a one-shot `notre chat` started outlives it', () => {
  it.live(
    'SIGINT detaches: the process exits, says where to follow, and the serve finishes the turn',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const entry = yield* path.fromFileUrl(main)
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-m47-' })
        const project = path.join(home, 'project')
        yield* fs.makeDirectory(project)
        const gate = path.join(home, 'gate')
        // Tools run unasked, so the scripted turn reaches the shell command that waits on the gate this test opens.
        yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const script = path.join(home, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([
            { match: 'outlive-me', toolCalls: [{ name: 'shell_run', params: { command: `until [ -f '${gate}' ]; do sleep 0.1; done; echo released` } }] },
            { match: 'outlive-me', text: ['Outlived the command.'] },
          ]),
        )
        const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project, NOTRECODE_SCRIPTED_MODEL: script }
        const notre = (args: ReadonlyArray<string>) =>
          spawner.spawn(ChildProcess.make(process.execPath, [entry, ...args], { cwd: project, env, extendEnv: true, killSignal: 'SIGKILL' }))
        const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
          Effect.gen(function* () {
            const text = yield* Ref.make('')
            yield* Effect.forkScoped(
              stream.pipe(
                Stream.decodeText,
                Stream.runForEach(chunk => Ref.update(text, all => all + chunk)),
              ),
            )

            return Ref.get(text)
          })
        const output = (args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const child = yield* notre(args)
              const [stdout] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })

              return stdout
            }),
          )

        const serve = yield* notre(['serve', '--no-hot', '--port', '0'])
        const url = yield* Deferred.make<string>()
        yield* Effect.forkScoped(
          serve.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('http') ? Deferred.succeed(url, line.trim()) : Effect.void)),
          ),
        )
        const origin = yield* Deferred.await(url)

        const chat = yield* notre(['chat', 'outlive-me'])
        const stderr = yield* collect(chat.stderr)
        const threadId = yield* eventually(
          Effect.map(stderr, text => /\[handed to notre serve at \S+: thread (\S+)/u.exec(text)?.[1]),
          'the one-shot chat never said it handed the turn to the serve',
          '60 seconds',
        )
        const runs = output(['runs', 'list', '--thread', threadId, '--json']).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RunList)),
          Effect.orElseSucceed(() => []),
        )
        yield* eventually(
          Effect.map(runs, all => (all.some(run => run.state === 'running') ? true : undefined)),
          'the handed turn never started running on the serve',
          '60 seconds',
        )

        // Ctrl-C, as a terminal sends it: the command leaves, and only the command.
        yield* chat.kill({ killSignal: 'SIGINT' })
        const exited = yield* chat.exitCode.pipe(Effect.timeout('20 seconds'))
        const said = yield* stderr
        assert.notStrictEqual(Number(exited), 0, `an interrupted chat exits as interrupted: ${said}`)
        assert.match(said, /\[detached: run \S+ keeps running on notre serve at /u, said)
        // M52: the signal's own first line says the command detaches, not that the turn is being interrupted.
        assert.include(said, 'detaching… (Ctrl-C again to quit now)', said)
        assert.notInclude(said, 'interrupting…', said)
        assert.include(said, `notre chat ${threadId} --follow`)
        assert.include(said, `${origin}/?thread=${threadId}`)

        yield* fs.writeFileString(gate, '')
        const done = yield* eventually(
          Effect.map(runs, all => all.find(run => run.state === 'completed')),
          'the turn never completed on the serve after the command that started it exited',
          '60 seconds',
        )
        assert.strictEqual(done.state, 'completed')
        const messages = yield* output(['threads', 'messages', threadId])
        assert.include(messages, 'Outlived the command.')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A serve and four short CLI processes from sources, one turn held by a gate until the chat process is gone.
    180_000,
  )
})
