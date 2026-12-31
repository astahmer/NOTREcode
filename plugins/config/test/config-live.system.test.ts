import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { configResolve, runtimeInfo } from '@notrecode/runtime'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Clock, Deferred, Effect, FileSystem, Layer, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkout } from '@notrecode/cli-testing/checkout'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { builtCli, runNotre } from '@notrecode/cli-testing/served'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** One command from another process against `home`, as another shell runs it. */
const notreIn = Effect.fn('notre in home')(function* (home: string, args: ReadonlyArray<string>) {
  return yield* runNotre({ bundle: yield* builtCli, home, cwd: home, env: { NOTRECODE_PROJECT: home }, args })
})

/**
 * Proof for live configuration: a running `notre serve` (its own process) applies what a separate one-shot
 * `notre config set` writes, without a restart, and says which settings wait for one.
 */
describe('notre config against a running notre serve', () => {
  it.live(
    'a set applies to the running server live: approvals, a built-in switch, a thread value; a restart-only key is reported',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const paths = yield* checkout
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const home = path.join(paths.cli, '.runtime', `${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          // `config.json` exposes `config.set` to the token, so the `--remote-url` write below is served over HTTP, not refused.
          JSON.stringify({
            server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }], expose: ['@default', 'config.set'] },
          }),
        )
        const child = yield* spawner.spawn(
          ChildProcess.make('node', [yield* builtCli, 'serve', '--no-hot', '--port', '0'], {
            env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' },
            extendEnv: true,
            killSignal: 'SIGKILL',
          }),
        )
        const wsUrl = yield* Deferred.make<string>()
        yield* Effect.forkScoped(
          child.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('ws://') ? Deferred.succeed(wsUrl, line) : Effect.void)),
          ),
        )
        const client = yield* connect(yield* Deferred.await(wsUrl), { token: 'token' })
        const transcript: Array<string> = []
        const note = (text: string) => transcript.push(`# ${text}`)
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* notreIn(home, args)
            const output = `${result.stdout}${result.stderr}`

            transcript.push(`$ notre ${args.join(' ')}\n${output.trimEnd()}`)
            assert.strictEqual(result.code, 0, output)
            return result
          })
        /** Waits for the server's next generation (the watcher applied the edit), then reads its info. */
        const nextGeneration = (after: number) =>
          client.generations.pipe(
            Stream.filter(info => info.id > after),
            Stream.runHead,
            Effect.timeout('10 seconds'),
            Effect.map(Option.getOrThrow),
          )
        const generationNow = Effect.map(Stream.runHead(client.generations), Option.getOrThrow)
        const show = (info: typeof runtimeInfo.output.Type) =>
          `server: approvals=${info.approvals} builtins=[${info.plugins.builtin.join(',')}] pendingRestart=[${info.pendingRestart.map(each => each.key).join(',')}]`

        const before = yield* client.invoke(runtimeInfo, {})
        note(`notre serve is running (pid ${child.pid}); every check below asks that same process over its WebSocket.`)
        transcript.push(show(before))
        assert.strictEqual(before.approvals, 'ask')
        assert.include(before.plugins.builtin, 'inbox')

        let generation = (yield* generationNow).id
        // CW2: the server can apply the write before the CLI exits. Time observations, not the file watcher itself.
        const started = yield* Clock.currentTimeMillis
        yield* notre(['config', 'set', 'approvals.mode', 'auto-edit'])
        const exited = yield* Clock.currentTimeMillis
        const write = `approvals.mode ask → auto-edit from generation ${generation}, CLI exited at +${exited - started} ms`
        generation = (yield* nextGeneration(generation).pipe(Effect.mapError(cause => new Error(`${write}, waiting for a newer generation failed`, { cause }))))
          .id
        const observed = yield* Clock.currentTimeMillis
        const approvals = yield* client.invoke(runtimeInfo, {})
        transcript.push(`${show(approvals)}  (generation ${generation}, no restart)`)
        assert.strictEqual(
          approvals.approvals,
          'auto-edit',
          `${write}, observed generation ${generation} at +${observed - started} ms, server reported ${approvals.approvals}`,
        )

        // A `--remote` write is applied by the server that answers, so its line says the change is live. The address is
        // `serve` prints its `ws://host:port`; `--remote-url` takes the same host and port as `http://` (`remote.ts`), so the
        // scheme is the one thing that changes. The token secret is this process's environment.
        const url = (yield* Deferred.await(wsUrl)).replace(/^ws:/, 'http:')
        const remote = yield* runNotre({
          bundle: yield* builtCli,
          home,
          cwd: home,
          env: { NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' },
          args: ['config', 'set', 'runs.pollIntervalMillis', '250', '--remote-url', url],
        })
        transcript.push(
          `$ notre config set runs.pollIntervalMillis 250 --remote-url <the address notre serve printed>\n${remote.stdout}${remote.stderr}`.trimEnd(),
        )
        assert.strictEqual(remote.code, 0, remote.stderr)
        assert.include(remote.stderr, 'Live now.')
        assert.notInclude(remote.stderr, 'picks it up')
        generation = (yield* generationNow).id

        yield* notre(['config', 'set', 'inbox.enabled', 'false'])
        generation = (yield* nextGeneration(generation)).id
        const disabled = yield* client.invoke(runtimeInfo, {})
        transcript.push(`${show(disabled)}  (generation ${generation})`)
        assert.notInclude(disabled.plugins.builtin, 'inbox')

        yield* notre(['config', 'set', 'sqlite', 'elsewhere.sqlite'])
        generation = (yield* nextGeneration(generation)).id
        const pending = yield* client.invoke(runtimeInfo, {})
        transcript.push(`${show(pending)}\n  ${pending.pendingRestart.map(each => `${each.key}: ${each.reason}. ${each.hint}`).join('\n  ')}`)
        assert.deepStrictEqual(
          pending.pendingRestart.map(each => each.key),
          ['sqlite'],
        )
        assert.strictEqual(pending.sqlite, before.sqlite, 'the running database is untouched')

        const thread = yield* client.invoke(threadsCreate, { title: 'yolo' })
        const other = yield* client.invoke(threadsCreate, { title: 'careful' })
        yield* notre(['config', 'set', 'approvals.mode', 'full-access', '--thread', thread.id])
        const own = yield* client.invoke(configResolve, { key: 'approvals.mode', threadId: thread.id })
        const elsewhere = yield* client.invoke(configResolve, { key: 'approvals.mode', threadId: other.id })
        transcript.push(
          `server: config.resolve approvals.mode thread=yolo → ${own.value} (${own.source}); thread=careful → ${elsewhere.value} (${elsewhere.source})`,
        )
        assert.deepInclude(own, { value: 'full-access', source: 'thread' })
        assert.deepInclude(elsewhere, { value: 'auto-edit', source: 'installation' })
        note(`still pid ${child.pid}: nothing restarted`)

        yield* recordOutput({
          directory: 'plugins/config/artifacts',
          name: 'config-live',
          command: 'notre serve --port 0 (running) while another shell runs notre config set …',
          text: transcript.join('\n'),
          replace: [
            [home, '<home>'],
            [thread.id, '<yolo-thread>'],
            [String(child.pid), '<pid>'],
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // One built CLI server process, four one-shot commands and three watched reloads.
    30_000,
  )

  it.live(
    'a profile file edited by hand applies to the running server like config.json',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profile-live-' })
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        const profileFile = path.join(home, 'profiles', 'live.json')
        const writeProfile = (builtins: Readonly<Record<string, { readonly enabled: boolean }>>) =>
          fs.writeFileString(
            profileFile,
            JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'live', config: { plugins: { builtin: builtins } } }, null, 2),
          )
        yield* writeProfile({})
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({
            profile: { default: 'live' },
            server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }] },
          }),
        )
        const child = yield* spawner.spawn(
          ChildProcess.make('node', [yield* builtCli, 'serve', '--no-hot', '--port', '0'], {
            env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' },
            extendEnv: true,
            killSignal: 'SIGKILL',
          }),
        )
        const wsUrl = yield* Deferred.make<string>()
        yield* Effect.forkScoped(
          child.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('ws://') ? Deferred.succeed(wsUrl, line) : Effect.void)),
          ),
        )
        const client = yield* connect(yield* Deferred.await(wsUrl), { token: 'token' })
        const generationNow = Effect.map(Stream.runHead(client.generations), Option.getOrThrow)
        const transcript: Array<string> = ['# notre serve boots with ~/.notrecode/profiles/live.json: no backlog.']
        const before = yield* client.invoke(runtimeInfo, {})
        const baseline = (yield* generationNow).id
        transcript.push(`server: builtins=[${before.plugins.builtin.join(',')}] (generation ${baseline})`)
        assert.notInclude(before.plugins.builtin, 'backlog')

        // The edit below is a plain file write, never a `config.set` or `profiles.*` call through notrecode.
        yield* writeProfile({ backlog: { enabled: true } })
        transcript.push("$ printf '…backlog.enabled=true…' > ~/.notrecode/profiles/live.json  # an editor's save")
        // CFL1: distinguish a silent stream, a replay of the baseline and a reload without the requested plugin.
        const observed: Array<number> = []
        const context = () => `live.json enabled backlog at baseline ${baseline}, observed generations [${observed.join(', ')}]`
        const applied = yield* client.generations.pipe(
          Stream.tap(info =>
            Effect.sync(() => {
              observed.push(info.id)
            }),
          ),
          Stream.filter(info => info.id > baseline),
          Stream.runHead,
          Effect.timeout('10 seconds'),
          Effect.mapError(cause => new Error(`${context()}, waiting for a newer generation failed`, { cause })),
          Effect.map(result => Option.getOrThrowWith(result, () => new Error(`${context()}, generation stream ended`))),
        )
        const after = yield* client.invoke(runtimeInfo, {})
        transcript.push(`server: builtins now include backlog (generation ${applied.id})`)
        assert.include(after.plugins.builtin, 'backlog', `${context()}, server builtins [${after.plugins.builtin.join(', ')}]`)

        yield* recordOutput({
          directory: 'plugins/config/artifacts',
          name: 'profile-live',
          command: 'notre serve --port 0 (running) while a profile file is edited by hand',
          text: transcript.join('\n'),
          replace: [
            [home, '<home>'],
            [String(child.pid), '<pid>'],
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // One built CLI server process, one watched profile edit at a real file-system event.
    30_000,
  )

  it.live(
    'notre profile use switches the running server live, and a thread open on it keeps its messages',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profile-live-' })
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'profiles', 'mine.json'),
          JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'mine', config: { plugins: { builtin: { backlog: { enabled: true } } } } }),
        )
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }] } }),
        )
        const child = yield* spawner.spawn(
          ChildProcess.make('node', [yield* builtCli, 'serve', '--no-hot', '--port', '0'], {
            env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' },
            extendEnv: true,
            killSignal: 'SIGKILL',
          }),
        )
        const wsUrl = yield* Deferred.make<string>()
        yield* Effect.forkScoped(
          child.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('ws://') ? Deferred.succeed(wsUrl, line) : Effect.void)),
          ),
        )
        const client = yield* connect(yield* Deferred.await(wsUrl), { token: 'token' })
        const generationNow = Effect.map(Stream.runHead(client.generations), Option.getOrThrow)
        const transcript: Array<string> = ['# notre serve boots on the defaults; a thread is opened and written to first.']
        const before = yield* client.invoke(runtimeInfo, {})
        const baseline = (yield* generationNow).id
        transcript.push(`server: builtins=[${before.plugins.builtin.join(',')}] (generation ${baseline}, pid ${child.pid})`)
        assert.notInclude(before.plugins.builtin, 'backlog', 'no profile was selected yet')

        // A thread with a message on it before the switch: it must still be there afterwards, on the same process.
        const thread = yield* client.invoke(threadsCreate, { title: 'open through the switch' })
        yield* client.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'keep me' }] })
        const written = yield* client.invoke(messagesList, { thread: thread.id })

        // The switch is another process writing profile.default, exactly as `notre profile use mine` does.
        const used = yield* notreIn(home, ['profile', 'use', 'mine'])
        assert.strictEqual(used.code, 0, `${used.stdout}${used.stderr}`)
        transcript.push(`$ notre profile use mine\n${used.stdout.trimEnd()}`)
        assert.include(used.stdout, 'profile.default = mine')

        const applied = yield* client.generations.pipe(
          Stream.filter(info => info.id > baseline),
          Stream.runHead,
          Effect.timeout('10 seconds'),
          Effect.map(Option.getOrThrow),
        )
        const after = yield* client.invoke(runtimeInfo, {})
        transcript.push(`server: builtins=[${after.plugins.builtin.join(',')}] (generation ${applied.id}, still pid ${child.pid})`)
        assert.include(after.plugins.builtin, 'backlog', 'the profile switched a built-in on in the running server')
        assert.strictEqual(after.home, before.home, 'the same installation, no restart')

        // The open thread, and the message on it, outlive the generation swap that applied the profile.
        const kept = yield* client.invoke(messagesList, { thread: thread.id })
        const textOf = (message: (typeof kept.messages)[number]) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')
        transcript.push(`server: thread "${thread.title}" still lists ${kept.messages.length} message(s): "${kept.messages.map(textOf).join(' · ')}"`)
        assert.deepStrictEqual(
          kept.messages.map(message => message.id),
          written.messages.map(message => message.id),
          'the open thread kept its messages through the switch',
        )

        // The same installation now names mine, from either channel.
        const listed = yield* notreIn(home, ['profile', 'list'])
        assert.strictEqual(listed.code, 0, `${listed.stdout}${listed.stderr}`)
        assert.include(listed.stdout, 'active: mine (installation, home)')
        transcript.push(`$ notre profile list\n${listed.stdout.split('\n').slice(0, 2).join('\n')}`)

        yield* recordOutput({
          directory: 'plugins/config/artifacts',
          name: 'profile-switch-live',
          command: 'notre serve --port 0 (running, a thread open) while another shell runs notre profile use mine',
          text: transcript.join('\n'),
          replace: [
            [home, '<home>'],
            [thread.id, '<thread>'],
            [String(child.pid), '<pid>'],
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // One built CLI server process, two one-shot commands, one watched reload.
    30_000,
  )
})
