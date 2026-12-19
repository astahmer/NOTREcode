import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet } from '@notrecode/runs'
import { skillsLoaded } from '@notrecode/skills/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Path, Queue, type Scope } from 'effect'
import { KeeperClient } from '../src/keeper/client.ts'
import { scratch, session, type Scratch } from './harness.ts'

/**
 * A skill a Claude Code subagent loads counts like one its parent loads: the subagent's `Skill` call reaches the
 * subagent's own thread through `messages.send`, where `skills.loaded` records it as an agent's load. The capture is
 * subagent-own-command-late.ndjson with one `Skill` call added to the subagent's last step.
 */

const timeout = 40_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const reapedAtEnd = (home: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const names = yield* fs.readDirectory(path.join(home, 'agent-runtimes', 'keepers')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      yield* Effect.forEach(
        names.filter(name => name.startsWith('session-') && name.endsWith('.json')).map(name => name.slice(0, -'.json'.length)),
        runId => Effect.flatMap(KeeperClient.find({ home, runId }), record => (Option.isSome(record) ? KeeperClient.reap(record.value) : Effect.void)),
        { discard: true },
      )
    }).pipe(Effect.ignore),
  )

const subagentStep = '"content":[{"type":"text","text":"subagent finished its task"}]'

/** The recorded capture with the subagent's last step also calling `Skill`, written next to the scratch home. */
const captureWithSkill = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const recorded = yield* fs.readFileString(yield* path.fromFileUrl(new URL('./fixtures/claude-live/subagent-own-command-late.ndjson', import.meta.url)))
    assert.include(recorded, subagentStep)
    const file = path.join(path.dirname(dirs.home), 'subagent-skill.ndjson')
    yield* fs.writeFileString(
      file,
      recorded.replace(
        subagentStep,
        '"content":[{"type":"text","text":"subagent finished its task"},{"type":"tool_use","id":"toolu_sub_skill_1","name":"Skill","input":{"skill":"release-notes"}}]',
      ),
    )

    return file
  })

const shim = (dirs: Scratch, capture: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const script = yield* path.fromFileUrl(new URL('./fixtures/claude-live/fake-claude.mjs', import.meta.url))
    const file = path.join(path.dirname(dirs.home), 'claude')
    yield* fs.writeFileString(file, `#!/bin/sh\nexec env FAKE_CLAUDE_CAPTURE='${capture}' '${process.execPath}' '${script}' "$@"\n`)
    yield* fs.chmod(file, 0o755)

    return file
  })

describe("a CLI subagent's skill loads", () => {
  live('counts a skill the subagent loads as an agent load', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* shim(dirs, yield* captureWithSkill(dirs))
      const loads = yield* Queue.unbounded<string>()
      const recorder = definePlugin({
        id: 'loads-recorder',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(skillsLoaded).observe({
            name: 'collect',
            tap: event => (event._tag === 'Succeeded' ? Queue.offer(loads, `${event.input.by}:${event.input.name}`) : Effect.void),
          }),
        ]),
      })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [recorder] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'subagent skill' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'BG-AGENT start the background task' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          const done = yield* kernel.invoke(runsGet, { runId: run.runId })
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          // The subagent's step arrives after the turn settled: its own thread gets it when the warm session prints it.
          assert.strictEqual(yield* Queue.take(loads).pipe(Effect.timeout('20 seconds')), 'agent:release-notes')
        }),
      )
    }),
  )
})
