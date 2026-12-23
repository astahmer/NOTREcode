import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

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
    yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
    yield* jj(['describe', '-m', 'base'], root)
    yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
    yield* jj(['new'], root)
  })

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

interface ExportedThread {
  readonly messages: ReadonlyArray<{ readonly id: string; readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }>
}

const messageWith = (document: ExportedThread, text: string) =>
  document.messages.find(message => message.parts.some(part => part._tag === 'Text' && part.text === text))

describe.concurrent('checkpoints CLI', () => {
  live(
    'notre checkpoints diff --since-message / --since-turn show a turn from the checkpoint it started (recorded session)',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* initRepo(dirs.project)
        const run = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        // Two real turns of the scripted agent loop, each writing the same file in the thread workspace. The second reads
        // first: `fs.write` refuses to change a file the turn never read.
        const writeScript = (name: string, turns: ReadonlyArray<unknown>) =>
          Effect.gen(function* () {
            const file = path.join(dirs.root, name)
            yield* fs.writeFileString(file, JSON.stringify(turns))

            return file
          })
        const firstScript = yield* writeScript('turn-one.json', [
          { toolCalls: [{ name: 'fs_write', params: { path: 'work.txt', content: 'turn one\n' } }] },
          { text: ['Done.'] },
        ])
        const first = yield* run(['chat', 'new', 'write the file', '--workspace', '--yes'], { NOTRECODE_SCRIPTED_MODEL: firstScript })
        assert.isTrue(first.success, first.output)

        const listed = yield* run(['threads', 'list', '--json'])
        assert.isTrue(listed.success, listed.output)
        // SAFETY: threads.list's encoded output is `{ threads, next }`, which `--json` prints verbatim.
        const [thread] = (JSON.parse(listed.stdout) as { readonly threads: ReadonlyArray<{ readonly id: string }> }).threads
        if (thread === undefined) return yield* Effect.die('no thread created')
        // The CLI's human render of a generated command drops the ids: replace them in the recorded artifact below.
        const secondScript = yield* writeScript('turn-two.json', [
          { toolCalls: [{ name: 'fs_read', params: { path: 'work.txt' } }] },
          { toolCalls: [{ name: 'fs_write', params: { path: 'work.txt', content: 'turn two\n' } }] },
          { text: ['Done.'] },
        ])
        const second = yield* run(['chat', thread.id, 'edit it again', '--yes'], { NOTRECODE_SCRIPTED_MODEL: secondScript })
        assert.isTrue(second.success, second.output)
        const turnTwo = /run ([0-9a-zA-Z-]+): completed/u.exec(second.output)?.[1] ?? ''
        assert.isNotEmpty(turnTwo, second.output)

        const exported = yield* run(['threads', 'export', thread.id, '--json'])
        assert.isTrue(exported.success, exported.output)
        // SAFETY: threads.export's output is the versioned export document, which `--json` prints verbatim; only `messages` is read.
        const document = JSON.parse(exported.stdout) as ExportedThread
        const firstRequest = messageWith(document, 'write the file')
        const secondRequest = messageWith(document, 'edit it again')
        if (firstRequest === undefined || secondRequest === undefined) return yield* Effect.die('missing messages')

        // The message names the checkpoint of the turn it started: only the second turn's edit.
        const sinceMessage = yield* run(['checkpoints', 'diff', thread.id, '--since-message', secondRequest.id])
        assert.isTrue(sinceMessage.success, sinceMessage.output)
        assert.include(sinceMessage.stdout, 'work.txt')
        assert.include(sinceMessage.stdout, '+1')
        assert.include(sinceMessage.stdout, '-1')
        assert.include(sinceMessage.stdout, '+turn two')
        assert.include(sinceMessage.stdout, '-turn one')
        assert.include(sinceMessage.stdout, 'diff --git a/work.txt b/work.txt')

        // The turn names the same baseline.
        const sinceTurn = yield* run(['checkpoints', 'diff', thread.id, '--since-turn', turnTwo])
        assert.isTrue(sinceTurn.success, sinceTurn.output)
        assert.include(sinceTurn.stdout, '+turn two')

        // The first message reaches back to the first turn: both turns are in the patch.
        const sinceFirst = yield* run(['checkpoints', 'diff', thread.id, '--since-message', firstRequest.id])
        assert.isTrue(sinceFirst.success, sinceFirst.output)
        assert.include(sinceFirst.stdout, 'added')
        assert.include(sinceFirst.stdout, '+turn two')

        yield* recordOutput({
          directory: 'plugins/checkpoints/artifacts',
          name: 'checkpoints-diff',
          command: 'notre checkpoints diff <thread> --since-message <message>',
          text: `${sinceMessage.stdout.trimEnd()}\n\n$ notre checkpoints diff <thread> --since-turn <turn>\n${sinceTurn.stdout.trimEnd()}\n`,
          replace: [
            [thread.id, '<thread>'],
            [turnTwo, '<turn>'],
            [secondRequest.id, '<message>'],
            [firstRequest.id, '<first-message>'],
          ],
        })

        // A rewind ends a chain of edits: the fork it lands in is where the work continues, so the CLI names it. The
        // newest checkpoint is the one the second turn started from, whose workspace still held the first turn's file.
        const recorded = yield* run(['checkpoints', 'list', thread.id, '--json'])
        assert.isTrue(recorded.success, recorded.output)
        // SAFETY: checkpoints.list's output is the checkpoint array, which `--json` prints verbatim; only `id` is read.
        const [newest] = JSON.parse(recorded.stdout) as ReadonlyArray<{ readonly id: string }>
        if (newest === undefined) return yield* Effect.die('no checkpoint recorded')
        const workspacePath = (yield* run(['workspaces', 'path', thread.id])).stdout.trim()

        const rewound = yield* run(['checkpoints', 'rewind', newest.id, '--yes'])
        assert.isTrue(rewound.success, rewound.output)
        assert.match(rewound.stdout, new RegExp(`^files restored in ${workspacePath}: \\d+ put back, \\d+ removed`, 'mu'))
        assert.include(rewound.stdout, 'conversation forked at seq')
        // Never a dead end: the fork's thread id is a command a person can paste.
        const forked = /continue in thread ([0-9a-zA-Z-]+)/u.exec(rewound.stdout)?.[1] ?? ''
        assert.isNotEmpty(forked, rewound.stdout)
        assert.include(rewound.stderr, `notre chat ${forked}`)
        assert.strictEqual(yield* fs.readFileString(path.join(workspacePath, 'work.txt')), 'turn one\n')
      }),
    180_000,
  )
})
