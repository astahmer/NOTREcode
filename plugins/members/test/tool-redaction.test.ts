import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { activity, runKind, runsPlugin, runsStart, runsTimeline } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import {
  type MessagePart,
  messagesList,
  messagesSend,
  messagesWatch,
  PromptRead,
  redactedArguments,
  redactedResult,
  threadsExport,
  threadsFork,
  threadsSearch,
} from '@notrecode/threads/contracts'
import { Effect, Schema, Stream } from 'effect'
import { membersAdd, orgsCreate, type Right, threadsShare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, bob, createThread, database, root } from './harness.ts'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** Two browser sessions of two invitations: one may only read, the other may approve. */
const viewer = as('guest:inv_v:1')
const approver = as('guest:inv_p:1')

const planted = 'sk-PLANTED-0123456789abcdef'
const parts: ReadonlyArray<MessagePart> = [
  { _tag: 'Text', text: 'running the deploy' },
  { _tag: 'ToolCall', callId: 'c1', tool: 'shell.run', input: { command: `curl -H "Authorization: Bearer ${planted}" https://example.test` } },
  { _tag: 'ToolResult', callId: 'c1', output: { stdout: `token ${planted} accepted` }, isError: false },
]

const share = (kernel: KernelShape, thread: string, rights: ReadonlyArray<Right>, with_: string) =>
  kernel.invoke(threadsShare, { thread, with: with_, rights }).pipe(withInvocation(root))

/** A run whose tool step fails with what the tool answered, so its timeline carries that text. */
const failingTool = definePlugin({
  id: 'fixture-failing-tool',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.failing-tool',
      description: 'One tool step that fails with its output.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      // An agent turn hands a failed call back to the model as its result; the run goes on.
      run: () =>
        activity('step:1:tool:0:shell.run', Effect.fail(new Error(`401 for token ${planted}`)), { output: Schema.Struct({}) }).pipe(
          Effect.catchIf(
            error => error instanceof Error,
            () => Effect.succeed({}),
          ),
        ),
    }),
  ),
})

const setUp = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), failingTool, makeMembersPlugin({ owners: ['root'] })])
  const thread = yield* createThread(kernel, root, 'Deploy')
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(root))
  yield* share(kernel, thread.id, ['read'], 'guest:inv_v:*')
  yield* share(kernel, thread.id, ['read', 'approve'], 'guest:inv_p:*')

  return { kernel, thread: thread.id }
})

const toolParts = (messages: ReadonlyArray<{ readonly parts: ReadonlyArray<MessagePart> }>) =>
  messages.flatMap(message => message.parts.filter(part => part._tag === 'ToolCall' || part._tag === 'ToolResult'))

describe('tool arguments and results for a reader who cannot approve (multiplayer D24)', () => {
  it.effect('a search finds tool output only for those who may approve, and does not say that it matched', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      const search = (query: string, reader: Invocation) => kernel.invoke(threadsSearch, { thread, query }).pipe(withInvocation(reader))
      const found = yield* search('accepted', approver)
      assert.strictEqual(found.hits[0]?.outputs?.length, 1)
      const hidden = yield* search('accepted', viewer)
      assert.deepStrictEqual(hidden, yield* search('never-printed', viewer), 'a word that matched and one that did not answer the same')
      assert.deepStrictEqual(hidden.notSearched, ['tool calls and their output, which only someone who may approve them reads'])
      const both = yield* search('running accepted', viewer)
      assert.deepStrictEqual([both.hits[0]?.messages?.length, both.hits[0]?.outputs], [1, undefined])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a viewer who forks a thread gets the copy it could read, never the arguments', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] })])
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))
      const thread = yield* createThread(kernel, alice, 'Deploy')
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(alice))
      const fork = yield* kernel.invoke(threadsFork, { threadId: thread.id }).pipe(withInvocation(bob))
      const copied = yield* kernel.invoke(messagesList, { thread: fork.id }).pipe(withInvocation(bob))
      assert.lengthOf(copied.messages, 1, 'the fork has the message')
      assert.notInclude(JSON.stringify(copied), planted, 'the copy holds the redacted call')
      const own = yield* kernel.invoke(threadsFork, { threadId: thread.id }).pipe(withInvocation(alice))
      assert.include(JSON.stringify(yield* kernel.invoke(messagesList, { thread: own.id }).pipe(withInvocation(alice))), planted, 'its creator forks it whole')
    }).pipe(Effect.provide(database)),
  )

  it.effect('messages.list, messages.watch and threads.export redact them for a viewer, never for the owner or an approver', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp

      const seen = yield* kernel.invoke(messagesList, { thread }).pipe(withInvocation(viewer))
      assert.notInclude(JSON.stringify(seen), planted)
      assert.deepStrictEqual(toolParts(seen.messages), [
        { _tag: 'ToolCall', callId: 'c1', tool: 'shell.run', input: redactedArguments },
        { _tag: 'ToolResult', callId: 'c1', output: redactedResult, isError: false },
      ])
      assert.include(JSON.stringify(seen), 'running the deploy', 'the text stays')

      const watched = yield* kernel.stream(messagesWatch, { thread }).pipe(Stream.take(1), Stream.runCollect, withInvocation(viewer))
      assert.notInclude(JSON.stringify(watched), planted)

      const exported = yield* kernel.invoke(threadsExport, { threadId: thread }).pipe(withInvocation(viewer))
      assert.notInclude(JSON.stringify(exported), planted)

      const run = yield* kernel.invoke(runsStart, { kind: 'fixture.failing-tool', input: {}, threadId: thread }).pipe(withInvocation(root))
      const timeline = yield* kernel.invoke(runsTimeline, { runId: run.runId }).pipe(withInvocation(viewer))
      assert.notInclude(JSON.stringify(timeline), planted, 'a failed tool step keeps its status, not its output')
      assert.include(JSON.stringify(yield* kernel.invoke(runsTimeline, { runId: run.runId }).pipe(withInvocation(approver))), planted)

      // An agent acting for the viewer reads what the viewer reads; only a turn's own prompt read (in-process) is whole.
      const viewersAgent: Invocation = { participant: { id: 'agent:default', kind: 'agent', onBehalfOf: viewer.participant }, scope: {}, correlationId: 'turn' }
      assert.notInclude(JSON.stringify(yield* kernel.invoke(messagesList, { thread }).pipe(withInvocation(viewersAgent))), planted)
      const prompt = yield* kernel.invoke(messagesList, { thread }).pipe(withInvocation(viewer), Effect.provideService(PromptRead, true))
      assert.include(JSON.stringify(prompt), planted, 'a turn the viewer started gives its model the thread as stored')

      for (const reader of [root, approver]) {
        const full = yield* kernel.invoke(messagesList, { thread }).pipe(withInvocation(reader))
        assert.include(JSON.stringify(full), planted, `${reader.participant.id} reads the arguments`)
      }
    }).pipe(Effect.provide(database)),
  )
})
