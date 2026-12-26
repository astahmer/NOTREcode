import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList, runsRecover } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Path, Schedule, type Scope } from 'effect'
import { type LargeOutput, OutputGuard } from '../src/output-guard.ts'
import { makeTracker } from '../src/process.ts'
import { SessionLines } from '../src/session-lines.ts'
import { WarmSpool } from '../src/warm-unposted.ts'
import { messagesOf, scratch, type Scratch, session, textOf } from './harness.ts'

/** A `cat` of its own output file filled a disk in minutes, and nothing said so (2026-12-26). Sizes here are a few bytes. */

const owner = { threadId: 'thread-1', user: { id: 'user:local', kind: 'human' as const } }
const limits = { size: 100, suspect: 20, free: 1_000 }

const started = (taskId: string, more: { readonly owned_by_subagent?: boolean; readonly task_type?: string } = {}) =>
  JSON.stringify({ type: 'system', subtype: 'task_started', task_id: taskId, description: 'Print the log', ...more })
const writesTo = (taskId: string, file: string, more: { readonly parent_tool_use_id?: string } = {}) =>
  JSON.stringify({
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          content: `Command running in background with ID: ${taskId}. Output is being written to: ${file}. You will be notified when it completes.`,
        },
      ],
    },
    ...more,
  })
const ended = (taskId: string) => JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: taskId })

/** A guard that reads lines, with a count of what each check read and told. */
const watched = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-output-guard-' })
  const guard = new OutputGuard()
  const seen = { stats: 0, frees: 0, free: 1_000_000, told: new Array<LargeOutput>(), refuse: false }
  const counting: FileSystem.FileSystem = {
    ...fs,
    stat: file =>
      Effect.andThen(
        Effect.sync(() => (seen.stats += 1)),
        fs.stat(file),
      ),
  }

  return {
    seen,
    file: path.join(directory, 'task-1.output'),
    write: (file: string, size: number) => fs.writeFileString(file, 'x'.repeat(size)),
    remove: (file: string) => fs.remove(file),
    read: (...lines: ReadonlyArray<string>) => {
      for (const line of lines) Option.map(SessionLines.decode(line), said => guard.read(owner, said))
    },
    guard,
    check: guard
      .check({
        limits,
        quietMs: 60_000,
        freeBytes: () => Effect.sync(() => ((seen.frees += 1), seen.free)),
        tell: output => (seen.refuse ? Effect.fail('refused') : Effect.sync(() => void seen.told.push(output))),
      })
      .pipe(Effect.provideService(FileSystem.FileSystem, counting)),
  }
})

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 30_000)

describe('the output file of a background command', () => {
  live('is told once when it grows past the limit, and never below it', () =>
    Effect.gen(function* () {
      const { seen, file, write, read, check } = yield* watched
      read(started('task-1'), writesTo('task-1', file))
      yield* write(file, 100)
      yield* check
      assert.lengthOf(seen.told, 0)
      yield* write(file, 101)
      yield* check
      yield* write(file, 5_000)
      yield* check
      assert.deepStrictEqual(seen.told, [{ owner, taskId: 'task-1', name: 'Print the log', file, size: 101, free: undefined }])
    }),
  )

  live('is read only while its command runs and once its place is known', () =>
    Effect.gen(function* () {
      const { seen, file, write, remove, read, check } = yield* watched
      yield* write(file, 5)
      yield* check
      read(started('task-1'))
      yield* check
      assert.strictEqual(seen.stats, 0)
      read(writesTo('task-1', file))
      yield* check
      assert.strictEqual(seen.stats, 1)
      read(ended('task-1'))
      yield* write(file, 5_000)
      yield* check
      assert.strictEqual(seen.stats, 1, 'no command runs')
      read(started('task-2'), writesTo('task-2', file))
      yield* remove(file)
      yield* check
      yield* check
      assert.strictEqual(seen.stats, 2, 'a file that is gone is looked for once')
      assert.lengthOf(seen.told, 0)
    }),
  )

  live('is told earlier on a full disk, whose free space is read only for a suspect file', () =>
    Effect.gen(function* () {
      const { seen, file, write, read, check } = yield* watched
      seen.free = 999
      read(started('task-1'), writesTo('task-1', file))
      yield* write(file, 20)
      yield* check
      assert.strictEqual(seen.frees, 0)
      seen.free = 1_000
      yield* write(file, 21)
      yield* check
      assert.strictEqual(seen.frees, 1)
      assert.lengthOf(seen.told, 0)
      seen.free = 999
      yield* check
      yield* check
      assert.strictEqual(seen.frees, 2, 'not read again once told')
      assert.deepStrictEqual(
        seen.told.map(({ size, free }) => ({ size, free })),
        [{ size: 21, free: 999 }],
      )
    }),
  )

  live('is followed for a command a subagent started', () =>
    Effect.gen(function* () {
      const { seen, file, write, check, guard } = yield* watched
      const tracker = yield* makeTracker([], false, line => guard.read(owner, line))
      yield* tracker.observe(started('task-1', { owned_by_subagent: true, task_type: 'local_bash' }))
      yield* tracker.observe(writesTo('task-1', file, { parent_tool_use_id: 'toolu-sub' }))
      assert.deepStrictEqual(tracker.running(), [], 'the session itself does not wait for it')
      yield* write(file, 101)
      yield* check
      assert.lengthOf(seen.told, 1)
    }),
  )

  live('is told again later when the message was refused', () =>
    Effect.gen(function* () {
      const { seen, file, write, read, check } = yield* watched
      seen.refuse = true
      read(writesTo('task-1', file))
      yield* write(file, 101)
      yield* check
      seen.refuse = false
      yield* check
      assert.lengthOf(seen.told, 0, 'not at every check')
    }),
  )
})

const keeperId = 'session-0123456789abcdef'
const mebibyte = 1024 * 1024

const optionsOf = (dirs: Scratch, notice: { readonly backgroundOutputNotice?: boolean; readonly backgroundOutputLowDiskMb?: number }) => ({
  ...dirs,
  mode: 'claude' as const,
  keepers: true,
  runtimeOptions: { backgroundOutputLimitMb: 1, backgroundOutputCheckMs: 25, claudeWakeCheckMs: 50, ...notice },
})

/** The wake a server left for a command that still runs: this test's own process stands for it. */
const leaveWake = Effect.fn(function* (dirs: Scratch, threadId: string, output: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(dirs.home, 'agent-runtimes', 'keepers')
  yield* fs.makeDirectory(directory, { recursive: true })
  const place = { keeperId, cli: 9_999_999, after: 3 }
  const turn = { threadId, agent: 'claude-code', user: owner.user, after: 0, through: 0, sessionId: 'cli-session' }
  yield* fs.writeFileString(
    path.join(directory, WarmSpool.wakeFileOf(place)),
    JSON.stringify({
      turn,
      ...place,
      taskIds: ['task-1'],
      names: ['Print the log'],
      outputs: { 'task-1': output },
      groups: [process.pid],
      armedPid: 9_999_999,
    }),
  )
})

const noticesOf = (threadId: string) =>
  Effect.map(messagesOf(threadId), messages => messages.filter(message => message.author.id === 'agent-runtimes' && textOf([message]).includes('has written')))

/** Waits for that many ended turns of a thread: the notice gives an ended turn a new one, which outlives a server that stops first. */
const turnsEnded = (threadId: string, count: number) =>
  Effect.flatMap(Kernel, kernel => kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId })).pipe(
    Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: runs => runs.filter(run => run.state === 'completed').length >= count }),
    Effect.timeout('10 seconds'),
  )

const recover = Effect.flatMap(Kernel, kernel => kernel.invoke(runsRecover, {}))

/** A thread whose turn is over, below the thread that delegated to it, with a command that wrote 2 MB still running. */
const delegated = Effect.fn(function* (dirs: Scratch, output: string) {
  const kernel = yield* Kernel
  const fs = yield* FileSystem.FileSystem
  const lead = (yield* kernel.invoke(threadsCreate, { title: 'the lead' })).id
  const worker = (yield* kernel.invoke(threadsCreate, { title: 'the worker' })).id
  yield* kernel.invoke(threadsLink, { threadId: worker, parentId: lead, kind: 'delegation' })
  yield* kernel.invoke(messagesSend, { thread: worker, parts: [{ _tag: 'Text', text: 'print it' }] })
  yield* kernel.invoke(agentRun, { threadId: worker, agent: 'claude-code', wait: true })
  yield* fs.writeFileString(output, 'secret'.repeat(Math.ceil((2 * mebibyte) / 6)))
  yield* leaveWake(dirs, worker, output)
  yield* recover

  return { lead, worker }
})

describe('the notice of a large background output', () => {
  live('reaches the thread and the one that delegated to it once, over a restart too, and shows none of the output', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      const output = path.join(dirs.home, 'task-1.output')
      const { lead, worker } = yield* session(
        optionsOf(dirs, {}),
        Effect.gen(function* () {
          const threads = yield* delegated(dirs, output)
          for (const thread of [threads.worker, threads.lead])
            yield* noticesOf(thread).pipe(
              Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: notices => notices.length > 0 }),
              Effect.timeout('10 seconds'),
            )
          yield* turnsEnded(threads.worker, 2)

          return threads
        }),
      )
      yield* session(
        optionsOf(dirs, {}),
        Effect.gen(function* () {
          yield* recover
          // The second server has looked at the file and told nobody again once this other command of the thread is told.
          const other = path.join(dirs.home, 'task-2.output')
          const fs = yield* FileSystem.FileSystem
          yield* fs.writeFileString(other, 'x'.repeat(2 * mebibyte))
          OutputGuard.of(dirs.home).follow({ threadId: worker, user: owner.user }, { taskId: 'task-2', name: 'Another', file: other })
          yield* noticesOf(worker).pipe(
            Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: notices => textOf(notices).includes('"Another"') }),
            Effect.timeout('10 seconds'),
          )
          assert.lengthOf(yield* turnsEnded(worker, 3), 3, 'one turn for each notice')
          for (const thread of [worker, lead]) {
            const first = (yield* noticesOf(thread)).filter(message => textOf([message]).includes('"Print the log"'))
            assert.lengthOf(first, 1)
            const text = textOf(first)
            for (const part of ['"the worker"', `thread:${worker}`, '2.0 MiB', `\`${output}\``, 'stop the command first', 'empty the file'])
              assert.include(text, part)
            assert.notInclude(text, 'secret')
          }
        }),
      )
    }),
  )

  live('is not given with the setting off', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      yield* session(
        optionsOf(dirs, { backgroundOutputNotice: false }),
        Effect.gen(function* () {
          const { worker } = yield* delegated(dirs, path.join(dirs.home, 'task-1.output'))
          const kernel = yield* Kernel
          yield* kernel.invoke(messagesSend, { thread: worker, parts: [{ _tag: 'Text', text: 'and again' }] })
          yield* kernel.invoke(agentRun, { threadId: worker, agent: 'claude-code', wait: true })
          assert.lengthOf(yield* noticesOf(worker), 0)
        }),
      )
    }),
  )
})
