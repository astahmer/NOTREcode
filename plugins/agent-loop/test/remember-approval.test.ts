import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsApprove, runsGet, runsReject } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, type Scope } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session } from './harness.ts'

/**
 * "Allow for this thread" on the approval card (owner round 38): an approval given with `remember: 'thread'` lets the
 * same tool run unasked for the rest of that thread's turns started by the same person, as Claude Code's "Yes, and
 * don't ask again" and Codex's "Yes, always for this session". Another tool, or another thread, still asks.
 */

const model = 'scripted/default'

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)))

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: text })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

describe('allow for this thread', () => {
  live('a remembered approval lets the same tool run unasked in that thread; another tool and another thread still ask', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'careful', model, approvalMode: 'ask' }] },
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'one' } }] },
            { toolCalls: [{ name: 'fs_write', params: { path: 'b.txt', content: 'two' } }] },
            { toolCalls: [{ name: 'fs_edit', params: { path: 'b.txt', edits: [{ old: 'two', new: 'three' }] } }] },
            { text: ['done'] },
            { toolCalls: [{ name: 'fs_write', params: { path: 'c.txt', content: 'elsewhere' } }] },
            { text: ['done'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write two files')
          const parked = yield* kernel.invoke(agentRun, { threadId, agent: 'careful', wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')
          const asked = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          const approved = yield* kernel.invoke(runsApprove, { runId: parked.runId, approval: asked?.key ?? '', remember: 'thread' })
          // The second write runs unasked; the edit is another tool, so the run parks on it.
          assert.strictEqual(approved.run.state, 'waitingApproval')
          assert.strictEqual(yield* dirs.read('b.txt'), 'two', 'the remembered tool ran without asking')
          const edit = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          assert.include(edit?.request?.tool ?? '', 'fs.edit')
          const finished = yield* kernel.invoke(runsApprove, { runId: parked.runId, approval: edit?.key ?? '' })
          assert.strictEqual(finished.run.state, 'completed')

          const other = yield* startThread('write elsewhere')
          const elsewhere = yield* kernel.invoke(agentRun, { threadId: other, agent: 'careful', wait: true })
          assert.strictEqual(elsewhere.state, 'waitingApproval', 'another thread still asks')
        }),
      )
    }),
  )
})

describe("don't ask again for commands that start with", () => {
  live('a prefix answer lets a command that starts with the same words run unasked in that thread; another command still asks', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'careful', model, approvalMode: 'ask' }] },
          turns: [
            { toolCalls: [{ name: 'shell_run', params: { command: 'printf one > a.txt', description: 'Write a.txt' } }] },
            { toolCalls: [{ name: 'shell_run', params: { command: 'printf one > a.txt && printf two > b.txt' } }] },
            { toolCalls: [{ name: 'shell_run', params: { command: 'printf three > c.txt' } }] },
            { text: ['done'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write the files')
          const parked = yield* kernel.invoke(agentRun, { threadId, agent: 'careful', wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')
          const asked = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          const approved = yield* kernel.invoke(runsApprove, { runId: parked.runId, approval: asked?.key ?? '', remember: 'prefix' })
          // The second command starts with the first one's words, so it runs unasked; the third does not, so the run parks.
          assert.strictEqual(approved.run.state, 'waitingApproval')
          assert.strictEqual(yield* dirs.read('b.txt'), 'two', 'the command that starts with the kept one ran without asking')
          const third = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          assert.strictEqual(third?.request?.tool, 'shell.run')
          assert.isFalse(yield* dirs.exists('c.txt'), 'a command that starts otherwise waits for its own answer')
          const finished = yield* kernel.invoke(runsApprove, { runId: parked.runId, approval: third?.key ?? '' })
          assert.strictEqual(finished.run.state, 'completed')
          assert.strictEqual(yield* dirs.read('c.txt'), 'three')
        }),
      )
    }),
  )
})

describe('one card for the calls of one step', () => {
  const three = {
    toolCalls: [
      { name: 'fs_write', params: { path: 'a.txt', content: 'one' } },
      { name: 'fs_write', params: { path: 'b.txt', content: 'two' } },
      { name: 'fs_edit', params: { path: 'a.txt', edits: [{ old: 'one', new: 'three' }] } },
      { name: 'fs_write', params: { path: 'c.txt', content: 'four' } },
    ],
  }

  live('names the calls of the same tool, runs exactly those after a yes, and asks for another tool on its own card', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'careful', model, approvalMode: 'ask' }] },
          turns: [three, { toolCalls: [{ name: 'fs_write', params: { path: 'd.txt', content: 'later' } }] }, { text: ['done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write three files')
          const parked = yield* kernel.invoke(agentRun, { threadId, agent: 'careful', wait: true })
          const asked = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          assert.strictEqual(asked?.request?.alike?.length, 2, 'the two other writes are on the card')
          assert.include(asked?.reason ?? '', 'one answer for 3 calls')
          assert.notInclude(JSON.stringify(asked), 'b.txt', 'the wait names the calls, not what they were given')

          yield* kernel.invoke(runsApprove, { runId: parked.runId, approval: asked?.key ?? '', request: asked?.request?.digest ?? '' })
          assert.strictEqual(yield* dirs.read('b.txt'), 'two')
          const edit = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          assert.strictEqual(edit?.request?.tool, 'fs.edit')
          assert.isUndefined(edit?.request?.alike)

          yield* kernel.invoke(runsApprove, { runId: parked.runId, approval: edit?.key ?? '' })
          assert.strictEqual(yield* dirs.read('c.txt'), 'four', 'a listed call runs in its own place, after the edit')
          const next = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          assert.strictEqual(next?.request?.tool, 'fs.write', 'a write of the next step was not on the card, so it asks')
        }),
      )
    }),
  )

  live('a no refuses every call it names, and asks nothing more about them', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'careful', model, approvalMode: 'ask' }] },
          turns: [{ toolCalls: three.toolCalls.filter(call => call.name === 'fs_write') }, { text: ['done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write three files')
          const parked = yield* kernel.invoke(agentRun, { threadId, agent: 'careful', wait: true })
          const asked = (yield* kernel.invoke(runsGet, { runId: parked.runId })).pendingApproval
          const refused = yield* kernel.invoke(runsReject, { runId: parked.runId, approval: asked?.key ?? '', reason: 'not now' })
          assert.strictEqual(refused.run.state, 'completed')
          const { messages } = yield* kernel.invoke(messagesList, { thread: threadId })
          const results = messages.flatMap(message => message.parts.filter(part => part._tag === 'ToolResult'))
          assert.lengthOf(results, 3)
          for (const result of results) assert.include(JSON.stringify(result), 'the person rejected fs.write: not now')
        }),
      )
    }),
  )
})
