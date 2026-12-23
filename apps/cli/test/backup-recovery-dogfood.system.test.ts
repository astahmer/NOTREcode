import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, PlatformError, Schema, Stream, type Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { builtCli } from '@notrecode/cli-testing/served'

/**
 * Dogfood J28 (plans/17 T11): an agent asked to recover a scratch installation into a second scratch home, the way a
 * person with one home they no longer trust and one empty directory would ask it.
 *
 * The agent is a real turn on the real CLI (`notre -p … --yes`, the scripted model, no tokens spent): its tools are the
 * commands below, and what it read back is stored on the thread as the tool results this test compares against the
 * homes themselves. The claims are the operator's, not the model's — an installation copied to a second home keeps its
 * thread and its setting, `backup preview` writes nothing into the target, and only `backup restore --yes`, run
 * explicitly, changes it. Swapping the apply for a second preview (the mutation recorded in the dogfood report) leaves
 * the target empty and the last assertion fails.
 *
 * What this does not prove: a home of hundreds of MB (T11's own claim), a live migration of a running server, or any
 * judgement the scripted model would have made; the commands are the ones this repository's dogfood run found.
 */

/** `notre` as the agent reaches it: a real process, so a nested command inherits the home the turn runs in. */
const notre = (options: { readonly entry: string; readonly args: ReadonlyArray<string> }) => `node ${options.entry} ${options.args.join(' ')}`

/** The command a `shell.run` call carries, with the home a restored installation is reopened in. */
const inHome = (options: { readonly home: string; readonly entry: string; readonly args: ReadonlyArray<string> }) =>
  `NOTRECODE_HOME=${options.home} ${notre(options)}`

interface Spawned {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/** Runs the built `notre …` as a real process: a nested `shell.run` inherits this process's environment. */
const spawnNotre = (options: {
  readonly root: string
  readonly entry: string
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
}): Effect.Effect<Spawned, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make('node', [options.entry, ...options.args], {
        cwd: options.root,
        env: options.env,
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
      { concurrency: 'unbounded' },
    )

    return { stdout, stderr, exitCode: Number(exitCode) }
  })

/** One line of `--output-format stream-json`. */
const Line = Schema.Struct({
  type: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  operationId: Schema.optionalKey(Schema.String),
  is_error: Schema.optionalKey(Schema.Boolean),
  state: Schema.optionalKey(Schema.String),
})
const parseLines = (stdout: string) =>
  stdout
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => Schema.decodeUnknownSync(Schema.fromJsonString(Line))(line))

/** A thread as `messages.list` and `threads.list` store it: the parts, of which the tool results are the agent's own. */
const Messages = Schema.fromJsonString(
  Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        seq: Schema.Int,
        parts: Schema.Array(Schema.Struct({ _tag: Schema.String, output: Schema.optionalKey(Schema.Unknown) })),
      }),
    ),
  }),
)
const ShellOutput = Schema.Struct({ exitCode: Schema.Int, stdout: Schema.String })

/** What the agent's shell tool answered, in order: the transcript the report is written from. */
const toolOutputs = (stdout: string) =>
  Schema.decodeUnknownSync(Messages)(stdout).messages.flatMap(message =>
    message.parts.flatMap(part => (part._tag === 'ToolResult' && part.output !== undefined ? [part.output] : [])),
  )

const Threads = Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) }))
const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Setting = Schema.fromJsonString(Schema.Struct({ value: Schema.String, source: Schema.String }))

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('an agent recovers a scratch installation from its own backup', () => {
  live(
    'the preview writes nothing, the explicit restore keeps the thread and the setting, and reopening the second home proves it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const root = yield* path.fromFileUrl(new URL('../../../', import.meta.url))
        const entry = yield* builtCli
        const archive = path.join(dirs.root, 'backup.tar.gz')
        const target = path.join(dirs.root, 'recovered')
        const source = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const reopened = (args: ReadonlyArray<string>) => runCliIn({ home: target, project: dirs.project, args })

        // The source home: one thread to keep and one harmless setting that differs from its default.
        const created = yield* source(['threads', 'new', 'kept by the recovery', '--json'])
        assert.isTrue(created.success, created.output)
        const thread = Schema.decodeUnknownSync(Created)(created.stdout).id
        const setting = yield* source(['config', 'set', 'secret-stores.writeTo', 'file'])
        assert.isTrue(setting.success, setting.output)
        assert.isFalse(yield* fs.exists(target), 'the second home starts as a directory that does not exist')

        // The commands the turn runs, in order: back up, read the preview (and prove it wrote nothing), apply, reopen.
        const command = (args: ReadonlyArray<string>) => notre({ entry, args })
        const turns = [
          { text: ['Backing the source home up.'], toolCalls: [{ name: 'shell_run', params: { command: command(['backup', 'create', '--out', archive]) } }] },
          {
            text: ['Reading what restoring it into the second home would do.'],
            toolCalls: [
              {
                name: 'shell_run',
                params: {
                  command: `${command(['backup', 'preview', archive, '--home', target])}; test ! -e ${target} && echo "the target is still absent"`,
                },
              },
            ],
          },
          {
            text: ['Applying it there.'],
            toolCalls: [{ name: 'shell_run', params: { command: command(['backup', 'restore', archive, '--home', target, '--yes']) } }],
          },
          {
            text: ['Reopening the recovered home.'],
            toolCalls: [{ name: 'shell_run', params: { command: inHome({ home: target, entry, args: ['threads', 'list', '--json'] }) } }],
          },
          { text: ['Recovered the thread and the setting into the second home.'] },
        ]
        const script = dirs.file('recovery.json')
        yield* fs.writeFileString(script, JSON.stringify(turns))

        const ran = yield* spawnNotre({
          entry,
          root,
          args: ['-p', 'Copy my thread and my setting into the second home, check the preview, then apply it', '--yes', '--output-format', 'stream-json'],
          env: {
            NOTRECODE_HOME: dirs.home,
            NOTRECODE_PROJECT: dirs.project,
            NOTRECODE_SHARED_SERVER: 'off',
            NOTRECODE_SCRIPTED_MODEL: script,
          },
        })
        assert.strictEqual(ran.exitCode, 0, ran.stderr)
        assert.strictEqual(ran.stderr, '', 'a headless turn writes nothing on stderr')

        const lines = parseLines(ran.stdout)
        const run = lines.find(line => line.type === 'result' || (line.type === 'run' && line.state === 'completed'))
        assert.isDefined(run, `the turn reported a result:\n${ran.stdout.slice(-800)}`)
        assert.deepStrictEqual(
          lines.filter(line => line.type === 'tool_call').map(line => line.operationId),
          Array.from({ length: 4 }, () => 'shell.run'),
          'the agent ran the four commands as shell tools',
        )
        assert.isTrue(
          lines.filter(line => line.type === 'tool_result').every(line => line.is_error === false),
          'every tool call answered without an error',
        )
        assert.strictEqual(lines.find(line => line.type === 'run' && line.state === 'completed')?.state, 'completed')
        const turn = lines.find(line => line.type === 'system')?.threadId
        assert.isDefined(turn, 'the turn names its thread, where the tool results are stored')

        // What the agent itself read: its own tool results, compared against the homes below.
        const stored = yield* source(['ops', 'run', 'messages.list', JSON.stringify({ thread: turn }), '--json'])
        assert.isTrue(stored.success, stored.output)
        const outputs = toolOutputs(stored.stdout).map(output => Schema.decodeUnknownSync(ShellOutput)(output))
        assert.strictEqual(outputs.length, 4, `one tool result per command:\n${stored.stdout.slice(0, 800)}`)
        for (const output of outputs) assert.strictEqual(output.exitCode, 0, output.stdout)
        /** What the nth command answered; `outputs.length` is the four commands, checked above. */
        const answered = (index: number) => outputs[index]?.stdout ?? ''
        // The homes themselves, reopened before the agent's report is read: the state on disk is the claim.
        const recovered = yield* reopened(['threads', 'list', '--json'])
        assert.isTrue(recovered.success, recovered.output)
        // The seeded thread, plus the turn's own thread: the backup ran inside the home it copied, so it carried the
        // conversation that asked for it. The dogfood report says so; the recovery claim is about the seeded one.
        assert.deepInclude(Schema.decodeUnknownSync(Threads)(recovered.stdout).threads, { id: thread, title: 'kept by the recovery' })
        const kept = yield* reopened(['config', 'get', 'secret-stores.writeTo', '--json'])
        assert.isTrue(kept.success, kept.output)
        assert.deepInclude(Schema.decodeUnknownSync(Setting)(kept.stdout), { value: 'file', source: 'installation' })

        // What the agent reported, now measured against those homes: the commands' own words.
        assert.match(answered(0), /^✓ backed up to .*backup\.tar\.gz\n {2}size {6}\d+ bytes$/mu)
        assert.match(answered(0), /^ {2}sha256 {4}[0-9a-f]{64}$/mu)
        assert.include(answered(0), 'left out  ai-accounts')
        assert.include(answered(1), '(fresh home) · checksums verified')
        assert.include(answered(1), 'the target is still absent', 'a preview writes nothing into the target home')
        assert.include(answered(2), `restored ${archive} into ${target}`)
        assert.include(answered(3), thread)

        const replace: ReadonlyArray<readonly [string, string]> = [
          [dirs.root, '<tmp>'],
          [`node ${entry}`, 'notre'],
          [entry, 'notre'],
          [thread, '<thread>'],
        ]
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'backup-recovery-dogfood',
          command:
            'notre -p "Copy my thread and my setting into the second home, check the preview, then apply it" --yes (one turn: create, preview, restore, reopen)',
          text: [
            `# the turn's tools, in order (Scripted model, no tokens spent)\n${turns
              .flatMap(turn => (turn.toolCalls ?? []).map(call => `$ ${call.params.command}`))
              .join('\n')}`,
            outputs.map(output => output.stdout).join('\n'),
            `$ NOTRECODE_HOME=<tmp>/recovered notre threads list --json\n${recovered.stdout}`,
            `$ NOTRECODE_HOME=<tmp>/recovered notre config get secret-stores.writeTo --json\n${kept.stdout}`,
          ]
            .join('\n\n')
            .replaceAll(/(sha256\s+)[0-9a-f]{64}/gu, '$1<sha256>')
            .replaceAll(/"createdAt":\s*\d+/gu, '"createdAt": <ms>')
            .replaceAll(/"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/gu, '"<id>"')
            .replaceAll(/\d+ bytes/gu, '<n> bytes')
            .replaceAll(/\b\d{13}\b/gu, '<ms>'),
          replace,
        })
      }),
    // One `notre -p` process whose four tools each boot a runtime on a real SQLite file, then a fifth boot to reopen.
    180_000,
  )
})
