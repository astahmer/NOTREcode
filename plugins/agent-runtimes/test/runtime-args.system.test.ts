import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { projectsAdd } from '@notrecode/threads/projects'
import { Effect, FileSystem, Path, Ref } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { claudeCodeProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import { claudeCodeProtocol } from '../src/index.ts'
import { runExternalProcess } from '../src/process.ts'
import { live, messagesOf, scratch, session, spawns, textOf, threadWith } from './harness.ts'

/**
 * C7: a runtime's own `args` (a plugin file's `claudeCodeRuntime({ args })`, a distribution's `Claude permission flags`)
 * reach the CLI, ahead of the protocol's flags — the protocol appends `--resume` and the prompt last, so a flag a
 * runtime adds can never be read as one of the protocol's own values. The fake CLI echoes the argv it received
 * (`--fake-echo-argv`), which is what both cases read.
 */
const argvIn = (text: string) => {
  const start = text.indexOf('argv:[')
  assert.isAbove(start, -1, `the fake CLI did not echo its argv: ${text}`)
  return text.slice(start + 'argv:['.length, text.indexOf(']', start)).split(' ')
}

const textsOf = (events: ReadonlyArray<ExternalEvent>) => events.flatMap(event => (event._tag === 'Text' ? [event.text] : [])).join('\n')

/** What the runtime asked for, as argv: its own flags first, then the protocol's. */
const runtimeArgs = ['--fake-echo-argv', '--permission-mode', 'acceptEdits']

/** The flags `claudeCodeProtocol` adds; `--resume` follows them when the thread has a session to resume. */
const protocolFlags = ['-p', '--output-format', 'stream-json']

describe.concurrent('a runtime passes its own args to the CLI', () => {
  live(
    'the spawn puts the runtime args before the protocol flags',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const dirs = yield* scratch
        const seen = yield* Ref.make<ReadonlyArray<ExternalEvent>>([])
        const ran = yield* runExternalProcess(spawner, {
          binary: process.execPath,
          extraArgs: [dirs.fakeCli, ...runtimeArgs],
          cwd: dirs.workspace,
          environment: {},
          protocol: claudeCodeProtocol,
          prompt: 'read the readme',
          sessionId: null,
          model: null,
          exportDir: null,
          approvalMode: 'ask',
          register: () => {},
          unregister: () => {},
          onEvents: events => Ref.update(seen, all => [...all, ...events]),
        })
        assert.strictEqual(ran.exitCode, 0, `the CLI exited ${ran.exitCode}: ${ran.stderr}`)
        const argv = argvIn(textsOf(yield* Ref.get(seen)))
        assert.deepStrictEqual(argv.slice(0, runtimeArgs.length), runtimeArgs)
        assert.deepStrictEqual(argv.slice(runtimeArgs.length, runtimeArgs.length + protocolFlags.length), protocolFlags)
      }),
    spawns(1),
  )

  live(
    'a kept turn on a subscription profile starts: a variable the profile removes (null) never reaches the keeper as a value',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const dirs = yield* scratch
        const seen = yield* Ref.make<ReadonlyArray<ExternalEvent>>([])
        // Every Claude subscription account removes ANTHROPIC_API_KEY; the keeper's spec took it as undefined and failed
        // every turn with "Expected string at env.ANTHROPIC_API_KEY" (owner, 2026-12-07).
        const ran = yield* runExternalProcess(spawner, {
          binary: process.execPath,
          extraArgs: [dirs.fakeCli],
          cwd: dirs.workspace,
          environment: { ANTHROPIC_API_KEY: null, CLAUDE_CONFIG_DIR: `${dirs.workspace}/profile` },
          protocol: claudeCodeProtocol,
          prompt: 'read the readme',
          sessionId: null,
          model: null,
          exportDir: null,
          approvalMode: 'ask',
          register: () => {},
          unregister: () => {},
          onEvents: events => Ref.update(seen, all => [...all, ...events]),
          keeper: { home: dirs.workspace, runId: 'kept-null-variable', account: 'claude-default', cleanup: [], attachTimeoutMs: 10_000 },
        })
        assert.strictEqual(ran.exitCode, 0, `the CLI exited ${ran.exitCode}: ${ran.stderr}`)
        assert.include(textsOf(yield* Ref.get(seen)), `profile:${dirs.workspace}/profile`)
      }),
    spawns(2),
  )

  live(
    "a runtime's `args` reach the CLI: the permission flag is on the process the turn starts",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            ...dirs,
            mode: 'protocols',
            providers: [
              {
                definition: {
                  id: 'claude-code',
                  description: 'Claude Code through `claude -p`, with the permission mode this runtime adds.',
                  protocol: claudeCodeProtocolId,
                  binary: process.execPath,
                  args: [dirs.fakeCli, ...runtimeArgs],
                },
                protocols: [claudeCodeProtocol],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('read the readme')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(run.state, 'completed')
            const argv = argvIn(textOf(yield* messagesOf(threadId)))
            assert.deepStrictEqual(argv.slice(0, runtimeArgs.length), runtimeArgs)
            assert.deepStrictEqual(argv.slice(runtimeArgs.length, runtimeArgs.length + protocolFlags.length), protocolFlags)
          }),
        )
      }),
    spawns(1),
  )

  live(
    'a claude turn reaches the projects a person added, and never repeats the thread’s own workspace',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        // A sibling project the person added to NOTREcode, while the thread itself runs in `workspace`: a CLI's tools start
        // confined to their working directory, so without `--add-dir` a read there was refused (daily-drive 2026-12-06).
        const other = path.join(path.dirname(dirs.workspace), 'discord-status')
        yield* fs.makeDirectory(other, { recursive: true })
        yield* session(
          {
            ...dirs,
            mode: 'protocols',
            providers: [
              {
                definition: {
                  id: 'claude-code',
                  description: 'Claude Code through `claude -p`, with the permission mode this runtime adds.',
                  protocol: claudeCodeProtocolId,
                  binary: process.execPath,
                  args: [dirs.fakeCli, ...runtimeArgs],
                },
                protocols: [claudeCodeProtocol],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(projectsAdd, { path: other })
            const threadId = yield* threadWith('read the readme')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(run.state, 'completed')
            const argv = argvIn(textOf(yield* messagesOf(threadId)))
            const at = argv.indexOf('--add-dir')
            assert.isAbove(at, -1, `the CLI was started without the added project: ${argv.join(' ')}`)
            assert.deepStrictEqual(argv.slice(at, at + 2), ['--add-dir', other])
            // The thread's own workspace is the CLI's working directory already, so it is never named again.
            assert.notInclude(argv, dirs.workspace)
            // The runtime applies Claude Code's default token diet to the protocol it resolved.
            const disallowed = argv.indexOf('--disallowedTools')
            assert.isAbove(disallowed, -1, `the CLI started without its disallowed tools: ${argv.join(' ')}`)
            assert.strictEqual(argv[disallowed + 1], 'Agent,Task,ScheduleWakeup,CronCreate,CronDelete,CronList,ReportFindings')
          }),
        )
      }),
    spawns(1),
  )
})
