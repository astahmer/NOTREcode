import type * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe } from '@effect/vitest'
import { agentInterrupt, agentMode, agentOnlyReads, agentPlanApprove, agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs'
import { messagesSend, threadsFork, threadsLink } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { KeeperClient } from '../src/keeper/client.ts'
import { live, messagesOf, scratch, type Scratch, session, spawns, textOf, threadWith } from './harness.ts'

/** Real keepers and real processes around fake CLIs: whether a turn of a thread that only reads starts, and in which process. */

/** What `threads.side.open` answers, as far as these cases read it; the plugin is a built-in, not a dependency. */
const OpenedSideChat = Schema.Struct({ sideChat: Schema.Struct({ threadId: Schema.String }) })

const hold = (threadId: string, value: boolean) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invokeEncoded('config.set', { key: 'approvals.onlyReads', value, scope: 'thread', thread: threadId }))

const mode = (threadId: string, to: 'plan' | 'build') => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentMode, { threadId, mode: to }))

const say = (thread: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }))

const run = (threadId: string, agent = 'claude-code') =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const started = yield* kernel.invoke(agentRun, { threadId, agent, wait: true })

    return yield* kernel.invoke(runsGet, { runId: started.runId })
  })

/** The warm fake Claude, with a file of the command lines it was started with. */
const warmClaude = (dirs: Scratch, environment: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const beside = (name: string) => path.join(path.dirname(dirs.home), name)
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
    const exports = Object.entries({ FAKE_CLI_SPAWNS: beside('spawns.log'), ...environment }).map(([name, value]) => `${name}='${value}' `)
    yield* fs.writeFileString(beside('claude'), `#!/bin/sh\nexec env ${exports.join('')}'${process.execPath}' '${script}' "$@"\n`)
    yield* fs.chmod(beside('claude'), 0o755)

    return {
      binary: beside('claude'),
      started: Effect.map(
        fs.readFileString(beside('spawns.log')).pipe(Effect.orElseSucceed(() => '')),
        // The settings hold line breaks: only a line that starts with a pid is a start.
        text => text.split(/\n(?=\d+ )/u).filter(line => line !== ''),
      ),
    }
  })

/** Who can still change files, as the thread's page reads it, once `until` holds. */
const reportOnce = (threadId: string, until: (report: typeof agentOnlyReads.output.Type) => boolean) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentOnlyReads, { threadId })).pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), until }),
    Effect.timeout('15 seconds'),
  )

const keepers = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* fs.readDirectory(path.join(home, 'agent-runtimes', 'keepers')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

    return names.filter(name => name.startsWith('session-') && name.endsWith('.json')).map(name => name.slice(0, -'.json'.length))
  })

/** Golden rule 13: a warm session waits out its idle time after the test unless it is stopped. */
const reapedAtEnd = (home: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const runId of yield* keepers(home)) {
        const record = yield* KeeperClient.find({ home, runId })
        if (Option.isNone(record)) continue
        yield* KeeperClient.stop(record.value).pipe(Effect.timeout('15 seconds'), Effect.ignore)
        yield* KeeperClient.waitLeft(record.value)
      }
    }).pipe(Effect.orDie),
  )

const warm = (dirs: Scratch, claudeBinary: string, use: Effect.Effect<void, unknown, Kernel | NodeServices.NodeServices>) =>
  session({ ...dirs, mode: 'claude', keepers: true, tools: true, claudeBinary, runtimeOptions: { claudeSessions: true } }, use)

const gated = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) => live(name, test, spawns(5))

describe('a thread that only reads, on a wrapped CLI', () => {
  gated('its next turn leaves the claude that could write, and every later one, a fork’s too, starts held', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* warmClaude(dirs)
      yield* warm(
        dirs,
        claude.binary,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* threadWith('first')
          assert.strictEqual((yield* run(thread)).state, 'completed')
          yield* hold(thread, true)
          for (const text of ['second', 'third']) {
            yield* say(thread, text)
            const turn = yield* run(thread)
            assert.strictEqual(turn.state, 'completed', turn.reason ?? '')
          }
          const fork = yield* kernel.invoke(threadsFork, { threadId: thread })
          yield* say(fork.id, 'aside')
          const aside = yield* run(fork.id)
          assert.strictEqual(aside.state, 'completed', aside.reason ?? '')
        }),
      )
      const [free, held, fork, ...more] = yield* claude.started
      assert.lengthOf(more, 0, 'the held claude answers the turns after it')
      assert.notInclude(free ?? '', 'CLAUDE_CODE_SHELL')
      assert.include(fork ?? '', '--fork-session')
      for (const line of [held, fork]) {
        assert.include(line ?? '', '--resume warm-1')
        assert.include(line ?? '', 'CLAUDE_CODE_SHELL')
        assert.include(line ?? '', 'bypassPermissions', 'the thread keeps its mode, and with it the parent’s cached context')
      }
    }),
  )

  gated('a side chat of a thread that may write: its first turn starts held, and the thread itself stays free', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* warmClaude(dirs)
      yield* warm(
        dirs,
        claude.binary,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* threadWith('first')
          assert.strictEqual((yield* run(thread)).state, 'completed')
          const opened = yield* kernel.invokeEncoded('threads.side.open', { thread }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(OpenedSideChat)))
          const side = opened.sideChat.threadId
          yield* say(side, 'aside')
          const aside = yield* run(side)
          assert.strictEqual(aside.state, 'completed', aside.reason ?? '')
          assert.strictEqual((yield* kernel.invoke(agentOnlyReads, { threadId: side })).state, 'on')
          assert.strictEqual((yield* kernel.invoke(agentOnlyReads, { threadId: thread })).state, 'off')
        }),
      )
      const [free, held, ...more] = yield* claude.started
      assert.lengthOf(more, 0)
      assert.notInclude(free ?? '', 'CLAUDE_CODE_SHELL')
      for (const part of ['--fork-session', '--resume warm-1', 'CLAUDE_CODE_SHELL']) assert.include(held ?? '', part)
    }),
  )

  gated('a subagent’s next turn leaves the claude that could write once the thread above it only reads', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* warmClaude(dirs)
      yield* warm(
        dirs,
        claude.binary,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const lead = yield* threadWith('lead')
          const middle = yield* threadWith('middle')
          const below = yield* threadWith('first')
          yield* kernel.invoke(threadsLink, { threadId: middle, parentId: lead, kind: 'delegation' })
          yield* kernel.invoke(threadsLink, { threadId: below, parentId: middle, kind: 'delegation' })
          for (const [text, onlyReads] of [
            ['second', true],
            ['third', false],
          ] as const) {
            const before = yield* run(below)
            assert.strictEqual(before.state, 'completed', before.reason ?? '')
            yield* hold(lead, onlyReads)
            yield* say(below, text)
          }
          const last = yield* run(below)
          assert.strictEqual(last.state, 'completed', last.reason ?? '')
        }),
      )
      const [free, held] = yield* claude.started
      assert.notInclude(free ?? '', 'CLAUDE_CODE_SHELL')
      assert.include(held ?? '', '--resume warm-1')
      assert.include(held ?? '', 'CLAUDE_CODE_SHELL')
    }),
  )

  gated('a command started before the switch still runs: the turn is refused until it ends, and says so', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gate = path.join(path.dirname(dirs.home), 'task-gate')
      const claude = yield* warmClaude(dirs, { FAKE_WARM_TASK_GATE: gate })
      yield* warm(
        dirs,
        claude.binary,
        Effect.gen(function* () {
          const thread = yield* threadWith('BACKGROUND start it')
          assert.strictEqual((yield* run(thread)).state, 'completed')
          yield* hold(thread, true)
          yield* say(thread, 'second')
          const refused = yield* run(thread)
          assert.strictEqual(refused.state, 'failed')
          assert.include(refused.reason ?? '', 'a command started before that still runs')
          assert.lengthOf(yield* claude.started, 1, 'nothing was started, and the command was not cut')
          const pending = yield* reportOnce(thread, report => report.writers.length > 0)
          assert.deepStrictEqual([pending.state, pending.writers.map(each => each.kind)], ['pending', ['background']])
          yield* fs.writeFileString(gate, '')
          const held = yield* run(thread).pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: turn => turn.state === 'completed' }),
            Effect.timeout('15 seconds'),
          )
          assert.strictEqual(held.state, 'completed')
          assert.include((yield* claude.started)[1] ?? '', 'CLAUDE_CODE_SHELL')
          assert.strictEqual((yield* reportOnce(thread, report => report.writers.length === 0)).state, 'on')
        }),
      )
    }),
  )

  gated('a turn that runs since before the switch is listed until it was stopped, and one started after it never is', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gate = path.join(path.dirname(dirs.home), 'turn-gate')
      const claude = yield* warmClaude(dirs, { FAKE_WARM_GATE: gate })
      const startedOnce = (count: number) =>
        claude.started.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: lines => lines.length >= count }), Effect.timeout('15 seconds'))
      yield* warm(
        dirs,
        claude.binary,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const lead = yield* threadWith('lead')
          const thread = yield* threadWith('first')
          yield* kernel.invoke(threadsLink, { threadId: thread, parentId: lead, kind: 'delegation' })
          const free = yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code' })
          yield* startedOnce(1)
          yield* hold(lead, true)
          for (const place of [thread, lead]) {
            const pending = yield* reportOnce(place, report => report.writers.length > 0)
            assert.deepStrictEqual([pending.state, pending.by, pending.writers.map(each => each.runId)], ['pending', lead, [free.runId]])
          }
          yield* kernel.invoke(agentInterrupt, { runId: free.runId })
          assert.strictEqual((yield* reportOnce(lead, report => report.writers.length === 0)).state, 'on')
          yield* say(thread, 'second')
          const held = yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code' })
          assert.include((yield* startedOnce(2))[1] ?? '', 'CLAUDE_CODE_SHELL')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'running')
          assert.deepInclude(yield* kernel.invoke(agentOnlyReads, { threadId: lead }), { state: 'on', writers: [] })
          yield* fs.writeFileString(gate, '')
          const ended = yield* kernel
            .invoke(runsGet, { runId: held.runId })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: turn => turn.state !== 'running' }), Effect.timeout('15 seconds'))
          assert.strictEqual(ended.state, 'completed', ended.reason ?? '')
        }),
      )
    }),
  )

  gated('in plan mode its turns start held and are told to plan; the approved plan is built by a claude that may write', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* warmClaude(dirs)
      yield* warm(
        dirs,
        claude.binary,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* threadWith('first')
          yield* mode(thread, 'plan')
          const planned = yield* run(thread)
          assert.strictEqual(planned.state, 'completed', planned.reason ?? '')
          assert.include(textOf(yield* messagesOf(thread)), 'This turn is in plan mode')
          const approved = yield* kernel.invoke(agentPlanApprove, { threadId: thread })
          assert.strictEqual(approved.mode, 'build')
          const built = yield* kernel
            .invoke(runsGet, { runId: approved.runId ?? '' })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: turn => turn.state === 'completed' }), Effect.timeout('15 seconds'))
          assert.strictEqual(built.kind, 'agent.external.claude-code')
          const instruction = (yield* messagesOf(thread)).find(message => message.seq === approved.messageSeq)
          assert.include(textOf(instruction === undefined ? [] : [instruction]), 'echo: first')
          yield* say(thread, 'third')
          assert.strictEqual((yield* run(thread)).state, 'completed')
          const later = (yield* messagesOf(thread)).filter(message => textOf([message]).startsWith('echo: third'))
          assert.lengthOf(later, 1)
          assert.notInclude(textOf(later), 'This turn is in plan mode')
        }),
      )
      const [held, free, ...more] = yield* claude.started
      assert.lengthOf(more, 0)
      assert.include(held ?? '', 'CLAUDE_CODE_SHELL')
      assert.include(free ?? '', '--resume warm-1')
      assert.notInclude(free ?? '', 'CLAUDE_CODE_SHELL')
    }),
  )

  gated('a turn that runs since before plan mode is listed until it was stopped', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const claude = yield* warmClaude(dirs, { FAKE_WARM_GATE: path.join(path.dirname(dirs.home), 'turn-gate') })
      yield* warm(
        dirs,
        claude.binary,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* threadWith('first')
          const free = yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code' })
          yield* claude.started.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: lines => lines.length > 0 }), Effect.timeout('15 seconds'))
          yield* mode(thread, 'plan')
          const pending = yield* reportOnce(thread, report => report.writers.length > 0)
          assert.deepStrictEqual([pending.state, pending.why, pending.writers.map(each => each.runId)], ['pending', 'plan', [free.runId]])
          const early = yield* Effect.flip(kernel.invoke(agentPlanApprove, { threadId: thread }))
          assert.strictEqual(early._tag, 'TurnActive')
          yield* kernel.invoke(agentInterrupt, { runId: free.runId })
          assert.strictEqual((yield* reportOnce(thread, report => report.writers.length === 0)).state, 'on')
        }),
      )
    }),
  )

  gated('a CLI NOTREcode cannot hold is never started, and the thread that may write runs it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { ...dirs, mode: 'pi', tools: true },
        Effect.gen(function* () {
          const thread = yield* threadWith('ping')
          yield* hold(thread, true)
          const refused = yield* run(thread, 'pi')
          assert.strictEqual(refused.state, 'failed')
          assert.include(refused.reason ?? '', 'this thread only reads')
          yield* hold(thread, false)
          yield* mode(thread, 'plan')
          const planning = yield* run(thread, 'pi')
          assert.strictEqual(planning.state, 'failed')
          assert.include(planning.reason ?? '', 'this thread is in plan mode')
          yield* mode(thread, 'build')
          const turn = yield* run(thread, 'pi')
          assert.strictEqual(turn.state, 'completed', turn.reason ?? '')
        }),
      )
    }),
  )
})
