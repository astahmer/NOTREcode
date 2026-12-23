import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { notre, parityRecorder, remoteParity } from './parity.ts'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * Batch B2 of the remote work: the thread, workspace, checkpoint, process and tool commands. Each baseline under
 * `artifacts/render-parity/` was recorded from the hand-written command (`NOTRECODE_RENDER_BASELINE=1`) before its code
 * changed; a command that became a generated exposure command must print the same text, and every command must print it
 * whether it runs here or with `--remote-url` (the `remote` describe below).
 */

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

/** Runs `jj` in a directory; the child inherits PATH so the test uses the installed `jj`. */
const jj = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('jj', [...args], { cwd, env: jjEnvironment, extendEnv: true }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )
        if (exitCode !== 0) return yield* Effect.fail(new Error(`jj ${args.join(' ')} failed in ${cwd}: ${stderr}`))

        return stdout
      }),
    )
  })

/** A real JJ repository with a `main` bookmark on its base revision and an empty working copy on top. */
const initRepo = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(root, { recursive: true })
    yield* jj(['git', 'init'], root)
    yield* fs.writeFileString(path.join(root, 'notes.txt'), 'hello world\n')
    yield* jj(['describe', '-m', 'base'], root)
    yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
    yield* jj(['new'], root)
  })

/**
 * One command prints a value another process assigns, which differs in every run: `processes start` the supervisor's pid.
 * No baseline can pin it, so these cases mask that column and compare the rest like `parityRecorder` does. Same capture
 * switch and artifact directory, so `NOTRECODE_RENDER_BASELINE=1` records them with the others.
 */
const volatileColumns = (text: string) => text.replace(/\t\d+\t/gu, '\t<pid>\t')

/** The placeholders `parity.ts` substitutes, plus the column above and the `--remote-url` address. */
const recorded = (text: string, dirs: Scratch, url: string | undefined) =>
  volatileColumns(text)
    .replaceAll(url ?? '\u0000', '<url>')
    .replaceAll(dirs.root, '<root>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')

const maskedCheck = (options: {
  readonly dirs: Scratch
  readonly name: string
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
  /** Run it on the running server: a mutation can be proven once, so its remote run is compared to the baseline. */
  readonly remoteUrl?: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const capture = Option.getOrElse(
      yield* Config.option(Config.String('NOTRECODE_RENDER_BASELINE')).pipe(Effect.orElseSucceed(() => Option.none<string>())),
      () => '',
    )
    const args = options.remoteUrl === undefined ? options.args : [...options.args, '--remote-url', options.remoteUrl]
    const result: CliResult = yield* runCliIn({ home: options.dirs.home, project: options.dirs.project, args, env: options.env })
    const text = recorded(
      [
        // The shown line names the command the baseline recorded: `--remote-url <url>` is how the call left, not what it did,
        // and `--yes` is the generated command's confirmation (a hand-written one asked, so it never printed it).
        `$ notre ${options.args
          .filter(arg => arg !== '--yes')
          .map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg))
          .join(' ')}`,
        result.output,
        result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`,
      ].join('\n'),
      options.dirs,
      options.remoteUrl,
    )
    const file = path.resolve(import.meta.dirname, '..', 'artifacts', 'render-parity', `${options.name}.txt`)
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    if (capture === '1' || capture.split(',').includes(options.name)) yield* writeRecording({ file, text })
    else {
      const baseline = yield* fs.readFileString(file)
      if (baseline !== text) return yield* Effect.fail(new Error(`${options.name}\n--- baseline\n${baseline}\n--- now\n${text}`))
    }

    return result
  })

const Created = Schema.fromJsonString(Schema.Struct({ threadId: Schema.String, runId: Schema.String }))
const CheckpointList = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String })))

describe.concurrent('batch B2 commands print their recorded baseline', () => {
  it.live(
    'threads, workspaces, checkpoints, processes and tools',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([{ toolCalls: [{ name: 'fs_write', params: { path: 'written.txt', content: 'from the turn\n' } }] }, { text: ['Done.'] }]),
        )
        const env = { NOTRECODE_SCRIPTED_MODEL: script, ...jjEnvironment }
        const parity = yield* parityRecorder(dirs, env)
        const check = parity.check
        // `processes start` leaves this home's supervisor behind: stop it before the temporary home goes away.
        yield* Effect.addFinalizer(() => Effect.ignore(notre(dirs, ['ops', 'run', 'processes.shutdown', '{"confirm":true}'])))

        const created = yield* check('b2-threads-new', ['threads', 'new', 'parity thread'])
        const thread = created.stdout.split('\n')[0] ?? ''
        yield* notre(dirs, ['threads', 'send', thread, 'hello parity'], env)
        yield* check('b2-threads-messages', ['threads', 'messages', thread])
        yield* check('b2-threads-messages-missing', ['threads', 'messages', 'no-such-thread'])
        // Federation is off in a fresh home: the hand-written command refuses before calling anything.
        yield* check('b2-threads-remote-list', ['threads', 'remote', 'list'])

        const bare = (yield* notre(dirs, ['threads', 'new', 'workspace thread'], env)).stdout.split('\n')[0] ?? ''
        yield* check('b2-workspaces-create', ['workspaces', 'create', bare])
        yield* check('b2-workspaces-create-exists', ['workspaces', 'create', bare])
        yield* check('b2-workspaces-recipe', ['workspaces', 'recipe'])
        yield* check('b2-workspaces-recipe-thread', ['workspaces', 'recipe', bare])
        // Not parity: `workspaces remove` became the generated command, whose refusal (nobody to ask, no --yes) is worded
        // by the generator. Recorded after the switch.
        yield* check('b2-workspaces-remove-unconfirmed', ['workspaces', 'remove', bare])
        yield* check('b2-workspaces-remove', ['workspaces', 'remove', bare, '--yes'])
        yield* check('b2-workspaces-remove-missing', ['workspaces', 'remove', bare, '--yes'])

        // A scripted turn writing inside its own workspace: the revision the checkpoint `checkpoints rewind` returns to.
        const turn = Schema.decodeUnknownSync(Created)((yield* notre(dirs, ['chat', 'new', 'write a file', '--workspace', '--yes', '--json'], env)).stdout)
        const checkpoints = Schema.decodeUnknownSync(CheckpointList)((yield* notre(dirs, ['checkpoints', 'list', turn.threadId, '--json'], env)).stdout)
        yield* check('b2-checkpoints-rewind', ['checkpoints', 'rewind', checkpoints[0]?.id ?? '<none>', '--yes'])

        yield* maskedCheck({ dirs, name: 'b2-processes-start', args: ['processes', 'start', 'parity', 'sleep 30'], env })
        // Two ids, not the whole exposed list: `tools` prints every operation the loaded plugins expose, so its baseline
        // moved whenever an unrelated built-in exposed one more tool. These two prove the row format and the resource
        // rows that follow the operations.
        yield* check('b2-tools', ['tools', '--operations', 'threads.list', '--operations', 'messages.list'])

        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About twenty in-process boots of the full CLI profile, two scripted turns and a jj repository: over 2 s at load 30.
    120_000,
  )
})

describe.concurrent('batch B2 commands print the same text locally and over --remote-url', () => {
  it.live(
    'threads, workspaces, checkpoints, processes and tools',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([{ toolCalls: [{ name: 'fs_write', params: { path: 'written.txt', content: 'from the turn\n' } }] }, { text: ['Done.'] }]),
        )
        // `NOTRECODE_SECRET_ME` is the token the parity server accepts (`server.tokens` names it); the local run of a
        // command that reaches `--remote-url` needs it too, to resolve the same alias.
        const env = { NOTRECODE_SCRIPTED_MODEL: script, NOTRECODE_SECRET_ME: 'me-token', ...jjEnvironment }
        // Every operation these commands call, and nothing else: a 403 here is a command asking for something this
        // installation would not serve a token, not a parity failure.
        const parity = yield* remoteParity(dirs, {
          // `tools.ids` is what `notre tools` reads since the compact listing (`l-cmd-tools-fast`): the parity server serves
          // every operation these commands call, and nothing else.
          expose: ['@default', '@admin', 'workspaces.recipe', 'checkpoints.list', 'tools.list', 'tools.ids', 'capabilities.list'],
          env,
        })
        const check = parity.check
        yield* Effect.addFinalizer(() => Effect.ignore(notre(dirs, ['ops', 'run', 'processes.shutdown', '{"confirm":true}'], env)))

        // A remote thread filed under the server's own project says which one it used (QA remote #3): a line the local
        // run, which files under the directory it runs in, has no reason to print, so it is the one stated difference.
        const created = yield* check('b2-threads-new', ['threads', 'new', 'remote parity thread'], {}, /^project .*\n/mu)
        const thread = created.local.stdout.split('\n')[0] ?? ''
        yield* check('b2-threads-messages', ['threads', 'messages', thread])
        yield* check('b2-threads-messages-missing', ['threads', 'messages', 'no-such-thread'])
        yield* check('b2-threads-remote-list', ['threads', 'remote', 'list'])

        // A workspace already there: creating it again refuses identically both ways, and the read-only commands answer
        // from the same state (`notre workspaces create` itself lands its workspace once, so its success is compared below).
        yield* notre(dirs, ['workspaces', 'create', thread], env)
        yield* check('b2-workspaces-create-exists', ['workspaces', 'create', thread])
        yield* check('b2-workspaces-recipe', ['workspaces', 'recipe'])
        yield* check('b2-workspaces-recipe-thread', ['workspaces', 'recipe', thread])
        yield* notre(dirs, ['workspaces', 'remove', thread, '--yes'], env)
        yield* check('b2-workspaces-remove-missing', ['workspaces', 'remove', thread, '--yes'])
        // The two mutations: local and remote cannot both run one creation/removal (the first changes what the second
        // sees), so each remote run prints the transcript the hand-written command recorded above.
        const fresh = (yield* notre(dirs, ['threads', 'new', 'remote workspace thread'], env)).stdout.split('\n')[0] ?? ''
        yield* maskedCheck({ dirs, name: 'b2-workspaces-create', args: ['workspaces', 'create', fresh], env, remoteUrl: parity.url })

        // A scripted turn writing inside its own workspace: the revision the checkpoint `checkpoints rewind` returns to.
        const turn = Schema.decodeUnknownSync(Created)((yield* notre(dirs, ['chat', 'new', 'write a file', '--workspace', '--yes', '--json'], env)).stdout)
        const checkpoints = Schema.decodeUnknownSync(CheckpointList)((yield* notre(dirs, ['checkpoints', 'list', turn.threadId, '--json'], env)).stdout)
        yield* maskedCheck({
          dirs,
          name: 'b2-checkpoints-rewind',
          args: ['checkpoints', 'rewind', checkpoints[0]?.id ?? '<none>', '--yes'],
          env,
          remoteUrl: parity.url,
        })
        // The conversation half repeats, so it needs no recorded transcript: both calls fork the same seq.
        yield* check('b2-checkpoints-rewind-conversation', ['checkpoints', 'rewind', checkpoints[0]?.id ?? '<none>', '--conversation', '--yes'])
        yield* maskedCheck({
          dirs,
          name: 'b2-workspaces-remove',
          args: ['workspaces', 'remove', turn.threadId, '--yes'],
          env,
          remoteUrl: parity.url,
        })

        yield* check('b2-processes-start', ['processes', 'start', 'parity', 'sleep 30'])
        // The full list is every exposed operation; two ids keep this case readable and still print both block kinds.
        yield* check('b2-tools', ['tools', '--operations', 'threads.list', '--operations', 'messages.list'])

        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One `notre serve`, a scripted turn and two boots per case (local and `--remote-url`): over 2 s at load 30.
    120_000,
  )
})
