import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ModelRequest } from '@notrecode/models/contracts'
import { scriptedModels } from '@notrecode/models'
import { runsGet, runsWatch } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { historyHint } from '@notrecode/threads/history-hint'
import { Deferred, Effect, FileSystem, Option, type Scope, Schema, Stream } from 'effect'
import { Conversation } from '../src/history.ts'
import { resolveSettings } from '../src/settings.ts'
import { agentContext, agentRun, contextCompact } from '../src/index.ts'
import { fixtureTools, scratch, session } from './harness.ts'

const model = 'scripted/default'

const PrunedResult = Schema.Struct({ pruned: Schema.String, head: Schema.String, tail: Schema.String })
const prunedFrom = (output: Schema.Json) => Option.getOrThrow(Schema.decodeUnknownOption(PrunedResult)(output))

const skillsGet = defineOperation({
  id: 'skills.get',
  kind: 'query',
  description: 'Loads a skill.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ instructions: Schema.String }),
})

const fixtureSkills = definePlugin({
  id: 'fixture-skills',
  version: '1.0.0',
  operations: [skillsGet],
  setup: Effect.succeed([contribute(skillsGet).impl({ name: 'load', run: () => Effect.succeed({ instructions: 'y'.repeat(2_400) }) })]),
})

/**
 * Every test here boots the local runtime profile on a temp home (SQLite, every built-in) and drives scripted turns: 0.06
 * to 0.35 s on a quiet machine, up to 0.9 s under CPU contention, and 2.17 s for the pruning test on the 2-core CI runner
 * (run 46122832294), so the budget covers that boot rather than vitest's 2000 ms default.
 */
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

const say = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

// 1000-token window, compaction above 500 estimated tokens (about 2000 characters), the last user turn kept verbatim.
const compaction = { contextWindow: 1_000, threshold: 0.5, keepRecentTurns: 1, pruneMinChars: 200 }

// Each summary request is bounded by the summarizer's own window (f238a4e0d) and a head past it is summarized in chunks,
// which compaction-chunks.test.ts proves. A summarizer with room for the whole head keeps these tests on one request.
const summarizer = { model: 'scripted/summarizer', contextWindows: { 'scripted/summarizer': 1_000_000 } }

describe('context compaction', () => {
  live('summarizes older turns through a model call and keeps the recent turn verbatim', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const summaryRequests: Array<ModelRequest> = []
      const answered: Array<ModelRequest> = []
      const first = `FIRST-TURN ${'a'.repeat(2_400)}`
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: [] }], compaction: { ...compaction, ...summarizer } },
          turns: [
            { text: ['answer one'] },
            request => {
              summaryRequests.push(request)
              return { text: ['SUMMARY-ONE'] }
            },
            request => {
              answered.push(request)
              return { text: ['answer two'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'long' })
          yield* say(thread.id, first)
          assert.strictEqual(
            (yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state,
            'completed',
            'one turn cannot be compacted: nothing older to summarize',
          )
          yield* say(thread.id, 'second question')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')

          const transcript = summaryRequests[0]?.messages[0]
          assert.include(transcript?.role === 'user' ? transcript.content : '', 'FIRST-TURN')
          assert.include(transcript?.role === 'user' ? transcript.content : '', 'Assistant: answer one')
          assert.deepStrictEqual(answered[0]?.messages, [
            { role: 'user', content: 'Summary of the earlier conversation (older messages were compacted):\n\nSUMMARY-ONE\n\nsecond question' },
          ])

          const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
          assert.deepStrictEqual(context.messages.at(-1), { role: 'assistant', content: [{ _tag: 'Text', text: 'answer two' }] })
          assert.isBelow(context.estimatedTokens, 500)
          // The web's meter asks for the figures only: the prompt text stays on the server (an 878 kB answer per read).
          const summary = yield* kernel.invoke(agentContext, { threadId: thread.id, summary: true })
          assert.deepStrictEqual([summary.system, summary.messages, summary.tools], ['', [], []])
          assert.deepStrictEqual([summary.estimatedTokens, summary.window], [context.estimatedTokens, context.window])

          const stored = yield* kernel.invoke(messagesList, { thread: thread.id })
          assert.strictEqual(
            stored.messages[0]?.parts[0]?._tag === 'Text' ? stored.messages[0].parts[0].text : '',
            first,
            'the thread itself is never rewritten',
          )

          const again = yield* kernel.invoke(contextCompact, { threadId: thread.id })
          assert.deepInclude(again, { compacted: false, markerSeq: null }, 'below the threshold nothing happens without force')
        }),
      )
    }),
  )

  live('under a summary, an agent with the thread tools is told how to find what it left out, and how to open tool output', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const answered: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          // The two tool descriptions alone pass the 1 000-token window the other tests use.
          agentLoop: {
            agents: [{ id: 'default', model, tools: ['threads.search', 'messages.list'] }],
            compaction: { ...compaction, contextWindow: 10_000, ...summarizer },
          },
          turns: [
            { text: ['answer one'] },
            { text: ['SUMMARY-ONE'] },
            request => {
              answered.push(request)
              return { text: ['answer two'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'long' })
          yield* say(thread.id, `FIRST-TURN ${'a'.repeat(24_000)}`)
          yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          yield* say(thread.id, 'second question')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          assert.deepStrictEqual(answered[0]?.messages, [
            {
              role: 'user',
              content: `Summary of the earlier conversation (older messages were compacted):\n\nSUMMARY-ONE\n\n${historyHint(thread.id)}\n\nsecond question`,
            },
          ])
          assert.include(historyHint(thread.id), 'Tool calls and their output are found too when no message holds the words')
        }),
      )
    }),
  )

  live('prunes large old tool results first and skips the summary when that is enough', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const answered: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.big'] }], compaction: { ...compaction, keepRecentTurns: 2 } },
          // The workstream paragraph takes about a quarter of this window, and only pruning is under test here.
          without: ['workstream'],
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ id: 'big-1', name: 'fixture_big', params: { size: 3_000 } }] },
            { text: ['got it'] },
            { text: ['still here'] },
            request => {
              answered.push(request)
              return { text: ['next done'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'tools' })
          yield* say(thread.id, 'fetch the big thing')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'keep this turn')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'next')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'completed')

          // What a page watching the turn reads to name the wait and time it.
          const journal = yield* kernel.stream(runsWatch, { runId: run.runId }).pipe(
            Stream.takeUntil(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
            Stream.runCollect,
          )
          const compactions = [...journal].flatMap(({ event }) => (event._tag === 'Progress' && event.key.startsWith('context.compact:') ? [event] : []))
          assert.deepStrictEqual(
            compactions.map(event => [event.label, event.phase]),
            [
              ['context.compact', 'started'],
              [null, 'succeeded'],
            ],
          )

          const messages = answered[0]?.messages ?? []
          assert.deepStrictEqual(
            messages.map(message => message.role),
            ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'user'],
          )
          assert.deepStrictEqual(messages[0], { role: 'user', content: 'fetch the big thing' }, 'no summary: older turns stay verbatim')
          const result = messages[2]?.role === 'tool' ? messages[2].content[0] : undefined
          assert.deepInclude(result, { id: 'big-1', result: { pruned: 'Output removed to save context; call the tool again if you need it.' } })
        }),
      )
    }),
  )

  live('pruning keeps the head and tail of a large old result', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const answered: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: {
            agents: [{ id: 'default', model, tools: ['fixture.big'] }],
            compaction: { ...compaction, keepRecentTurns: 2, pruneHeadChars: 100, pruneTailChars: 50 },
          },
          // The workstream paragraph takes about a quarter of this window, and only pruning is under test here.
          without: ['workstream'],
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ id: 'big-1', name: 'fixture_big', params: { size: 3_000 } }] },
            { text: ['got it'] },
            { text: ['still here'] },
            request => {
              answered.push(request)
              return { text: ['next done'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'tools' })
          yield* say(thread.id, 'fetch the big thing')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'keep this turn')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'next')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')

          const output = JSON.stringify({ text: 'x'.repeat(3_000) })
          const messages = answered[0]?.messages ?? []
          const part = messages[2]?.role === 'tool' ? messages[2].content[0] : undefined
          const pruned = prunedFrom(part?.result ?? null)
          assert.strictEqual(pruned.pruned, `${output.length - 150} characters removed from the middle to save context; call the tool again if you need them.`)
          assert.strictEqual(pruned.head.length, 100)
          assert.isTrue(pruned.head.startsWith('{"text":"xxx'))
          assert.strictEqual(pruned.tail.length, 50)
          assert.isTrue(pruned.tail.endsWith('xxx"}'))
        }),
      )
    }),
  )

  live('the same prompt compacts on a model the catalog does not name, at the 200 000 default', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const long = `LONG-TURN ${'a'.repeat(120_000)}`
      const summarised: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: [] }], compaction: { keepRecentTurns: 1, threshold: 0.05, ...summarizer } },
          turns: [
            { text: ['answer one'] },
            request => {
              summarised.push(request)
              return { text: ['SUMMARY-WINDOW'] }
            },
            { text: ['answer two'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'narrow window' })
          yield* say(thread.id, long)
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'next')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          assert.strictEqual(summarised.length, 1, 'the 200 000 default puts this prompt over the threshold')
          const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
          assert.strictEqual(context.window.size, 200_000)
        }),
      )
    }),
  )

  live('keeps a five-kilobyte old tool result: the default pruning floor is 8 KB, so it is summarized, never pruned', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const summaryRequests: Array<ModelRequest> = []
      const answered: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          // No `pruneMinChars`: the defaults decide, and a 2 KB floor would prune the 5 000-character result instead.
          agentLoop: {
            agents: [{ id: 'default', model, tools: ['fixture.big'] }],
            compaction: { contextWindow: 1_000, threshold: 0.5, keepRecentTurns: 1, ...summarizer },
          },
          // The workstream paragraphs take a good part of this window, and only the pruning floor is under test here.
          without: ['workstream'],
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ id: 'big-1', name: 'fixture_big', params: { size: 5_000 } }] },
            { text: ['got it'] },
            request => {
              summaryRequests.push(request)
              return { text: ['SUMMARY-KEEP'] }
            },
            request => {
              answered.push(request)
              return { text: ['next done'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'floor' })
          yield* say(thread.id, 'fetch the big thing')
          yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          yield* say(thread.id, 'next')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')

          assert.strictEqual(summaryRequests.length, 1, 'pruning alone was not enough, so the older turn was summarized')
          const transcript = summaryRequests[0]?.messages[0]
          const text = transcript?.role === 'user' ? transcript.content : ''
          assert.include(text, 'x'.repeat(1_000), 'the tool result reached the summarizer instead of being replaced by the pruned marker')
          assert.notInclude(text, 'Output removed to save context; call the tool again if you need it.')
          assert.isAtLeast(text.length, 4_000)
          assert.deepStrictEqual(answered[0]?.messages, [
            { role: 'user', content: 'Summary of the earlier conversation (older messages were compacted):\n\nSUMMARY-KEEP\n\nnext' },
          ])
        }),
      )
    }),
  )

  live('compaction sizes the prompt by the catalog context window, not by the 200 000 default', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // 120 000 characters is about 30 000 tokens: over 200 000 × 0.05 = 10 000, under 1 000 000 × 0.05 = 50 000.
      const long = `LONG-TURN ${'a'.repeat(120_000)}`
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model: 'opencode-go/deepseek-v4.1-flash', tools: [] }], compaction: { keepRecentTurns: 1, threshold: 0.05 } },
          // The snapshot knows opencode-go/deepseek-v4.1-flash as a 1 000 000-token model; no `contextWindows` setting.
          plugins: [scriptedModels({ provider: 'opencode-go', models: ['deepseek-v4.1-flash'], turns: [{ text: ['answer one'] }, { text: ['answer two'] }] })],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wide window' })
          yield* say(thread.id, long)
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'next')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')

          const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
          assert.strictEqual(context.window.size, 1_000_000, 'the window comes from the model catalog')
          assert.isFalse(context.compaction.wouldRun, '30 000 tokens fit a 1 000 000-token window')
        }),
      )
    }),
  )

  // The DSH loop of 2026-11-28: the part of the prompt a summary never replaces (system prompt, tool specs, kept turns)
  // already passes the threshold, so every compaction is a model call that cannot bring the prompt under it.
  live('does not spend a summary when the part a summary keeps already passes the threshold', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const summaryRequests: Array<ModelRequest> = []
      const answer = (request: ModelRequest) => {
        if (request.system?.startsWith('You summarize') === true) {
          summaryRequests.push(request)
          return { text: ['DOOMED-SUMMARY'] }
        }
        return { text: ['answer'] }
      }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          // About 600 tokens of system prompt against a 500-token threshold: no history is left to blame.
          agentLoop: { agents: [{ id: 'default', model, tools: [], systemPrompt: `FIXED ${'s'.repeat(2_400)}` }], compaction },
          turns: Array.from({ length: 8 }, () => answer),
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'fixed overhead' })
          for (const text of ['one', 'two', 'three', 'four']) {
            yield* say(thread.id, text)
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          }
          assert.strictEqual(summaryRequests.length, 0, 'no summary can bring the prompt under the threshold, so none is requested')

          const refused = yield* kernel.invoke(contextCompact, { threadId: thread.id })
          assert.deepInclude(refused, { compacted: false, markerSeq: null })
          assert.include(refused.refusal ?? '', 'cannot bring')
          assert.include(refused.refusal ?? '', 'larger context window')
        }),
      )
    }),
  )

  live('fails the turn with a recovery hint when the part a summary keeps passes the whole window', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          // About 1 250 tokens of system prompt in a 1 000-token window: no provider accepts the request.
          agentLoop: { agents: [{ id: 'default', model, tools: [], systemPrompt: `HUGE ${'s'.repeat(5_000)}` }], compaction },
          turns: Array.from({ length: 4 }, () => (request: ModelRequest) => {
            requests.push(request)
            return { text: ['should not run'] }
          }),
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'over the window' })
          yield* say(thread.id, 'hi')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'failed')
          assert.strictEqual(requests.length, 0, 'neither a summary nor a doomed turn reaches the model')
          const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
          assert.include(detail.reason ?? '', 'larger context window')
        }),
      )
    }),
  )

  live('a summary keeps the names of the skills loaded in the summarized turns', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const answered: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: {
            agents: [{ id: 'default', model, tools: ['skills.get'] }],
            compaction: { ...compaction, ...summarizer, pruneMinChars: 100_000 },
          },
          plugins: [fixtureSkills],
          // The runtime's own `skills` builtin defines skills.get; the fixture supplies it here.
          without: ['skills'],
          turns: [
            { toolCalls: [{ id: 's1', name: 'skills_get', params: { name: 'tdd' } }] },
            { text: ['loaded'] },
            { text: ['SUM'] },
            request => {
              answered.push(request)
              return { text: ['next done'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'skills' })
          yield* say(thread.id, 'use tdd')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'next')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')

          const first = answered[0]?.messages[0]
          const content = first?.role === 'user' ? first.content : ''
          assert.include(content, 'SUM')
          assert.include(content, 'tdd')

          const stored = yield* kernel.invoke(messagesList, { thread: thread.id })
          const markers = stored.messages.flatMap(message => {
            const marker = Conversation.markerOf(message)
            return marker === undefined ? [] : [marker]
          })
          assert.deepStrictEqual(markers.at(-1)?.skills, ['tdd'])
        }),
      )
    }),
  )

  live('compacts a thread whose mentioned file and attached artifact were both deleted', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* dirs.write('notes.txt', 'mentioned content\n')
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: {
            agents: [{ id: 'default', model, tools: [] }],
            compaction: { ...compaction, ...summarizer, keepRecentTurns: 1, pruneMinChars: 100_000 },
          },
          turns: [{ text: ['answer one'] }, { text: ['SUM'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'deleted references' })
          const artifact = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, uri: Schema.String }))(
            yield* kernel.invokeEncoded('artifacts.put', { text: 'attached bytes', name: 'attached.txt', thread: thread.id }),
          )
          yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [
              { _tag: 'Text', text: `first ${'a'.repeat(2_400)} @file:notes.txt` },
              { _tag: 'AttachmentRef', uri: artifact.uri, mediaType: 'text/plain', name: 'attached.txt' },
            ],
          })
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'second')
          yield* fs.remove(dirs.file('notes.txt'))
          yield* kernel.invokeEncoded('artifacts.remove', { id: artifact.id, confirm: true })

          const compacted = yield* kernel.invoke(contextCompact, {
            threadId: thread.id,
            agent: 'default',
            model,
            force: true,
            idempotencyKey: 'compact-deleted',
          })
          assert.isTrue(compacted.compacted, 'compaction survives a deleted mentioned file and artifact')
          const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
          assert.isAtLeast(context.messages.length, 1)
        }),
      )
    }),
  )

  live('compacts on the provider-reported input tokens of the previous step instead of the chars/4 estimate', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.write('a.txt', 'alpha\n')
      const summaryRequests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: {
            agents: [{ id: 'default', model, tools: ['fs.read'] }],
            compaction: { ...compaction, ...summarizer, keepRecentTurns: 1, pruneMinChars: 100_000 },
          },
          turns: [
            { text: ['answer one'] },
            { toolCalls: [{ name: 'fs_read', params: { path: 'a.txt' } }], usage: { inputTokens: 600, outputTokens: 5 } },
            request => {
              summaryRequests.push(request)
              return { text: ['SUM'] }
            },
            { text: ['done'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'measured tokens' })
          yield* say(thread.id, 'first')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* say(thread.id, 'second')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'completed')
          assert.lengthOf(summaryRequests, 1, 'the reported 600 input tokens pass the 500-token threshold though the text is tiny')
          const summarized = summaryRequests[0]?.messages[0]
          assert.include(summarized?.role === 'user' ? summarized.content : '', 'first')
        }),
      )
    }),
  )

  live('drops superseded memory reminders from the transcript and tells the summarizer only the latest counts', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const summaryRequests: Array<ModelRequest> = []
      const reminder = (thread: string, label: string, text: string) =>
        Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel
            .invoke(messagesSend, {
              thread,
              parts: [
                { _tag: 'Text' as const, text: `<system-reminder>\n${label}\n${text}\n</system-reminder>` },
                {
                  _tag: 'Extension' as const,
                  kind: 'agent-loop.context-injection',
                  data: { agent: 'agent:default', changed: [{ kind: 'memory', key: 'digest', text, source: 'agent-loop/memory' }], removed: [] },
                },
              ],
            })
            .pipe(
              withInvocation({ participant: { id: 'agent-loop/context-injection', kind: 'service' }, scope: { thread }, correlationId: `reminder-${label}` }),
            ),
        )
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: [] }], compaction: { ...compaction, ...summarizer, keepRecentTurns: 1 } },
          turns: [
            { text: ['answer one'] },
            request => {
              summaryRequests.push(request)
              return { text: ['SUM'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'memory reminders' })
          yield* say(thread.id, `first ${'a'.repeat(2_400)}`)
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
          yield* reminder(thread.id, 'OLD-MEMORY', 'old memory digest')
          yield* say(thread.id, 'second')
          yield* reminder(thread.id, 'NEW-MEMORY', 'new memory digest')

          const compacted = yield* kernel.invoke(contextCompact, {
            threadId: thread.id,
            agent: 'default',
            model,
            force: true,
            idempotencyKey: 'compact-memory',
          })
          assert.isTrue(compacted.compacted)
          const content = summaryRequests[0]?.messages[0]
          const text = content?.role === 'user' ? content.content : ''
          assert.notInclude(text, 'old memory digest', 'a superseded memory snapshot is not summarized')
          assert.notInclude(text, 'OLD-MEMORY')
          assert.include(text, 'latest version of each memory', 'the summarizer is told only the latest memory counts')
          const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
          const prompt = JSON.stringify(context.messages)
          assert.include(prompt, 'new memory digest', 'the latest memory version survives compaction')
          assert.notInclude(prompt, 'old memory digest')
        }),
      )
    }),
  )
})

describe('a thread a CLI runtime answers', () => {
  live("meters the CLI's own context, which the CLI compacts, instead of the mirrored history that only grows", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model, tools: [] }], compaction }, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'claude-code' })
          // ae2be877: the mirror of a CLI thread folds into one ever-growing message, far past this 1000-token window.
          yield* say(thread.id, `MIRRORED ${'m'.repeat(8_000)}`)
          yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [
              {
                _tag: 'Extension',
                kind: 'agent.step',
                data: { runId: 'cli-run', step: 1, promptThrough: 1, context: { tokens: 300, window: 1_000, compactAt: 670 } },
              },
              { _tag: 'Text', text: 'cli answer' },
            ],
          })

          const context = yield* kernel.invoke(agentContext, { threadId: thread.id })
          assert.deepStrictEqual(context.window, { size: 1_000, used: 300, percent: 30, compactAt: 670 })
          assert.isFalse(context.compaction.wouldRun, 'the CLI compacts its own context; nothing here would run')

          yield* say(thread.id, 'next question')
          yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [
              { _tag: 'Extension', kind: 'agent.step', data: { runId: 'native-run', step: 1, promptThrough: 3 } },
              { _tag: 'Text', text: 'native answer' },
            ],
          })
          const native = yield* kernel.invoke(agentContext, { threadId: thread.id })
          assert.isAbove(native.window.used, 1_000, 'a native step after it meters the loop’s own prompt again')
          assert.isTrue(native.compaction.wouldRun)
        }),
      )
    }),
  )
})

describe('per-model compaction thresholds', () => {
  it("uses a model's own threshold and falls back to the single threshold for other models", () => {
    const settings = resolveSettings({ compaction: { threshold: 0.6, thresholds: { 'provider/small': 0.3, 'provider/large': 0.9 } } })
    assert.strictEqual(settings.compaction.thresholdOf('provider/small'), 0.3)
    assert.strictEqual(settings.compaction.thresholdOf('provider/large'), 0.9)
    assert.strictEqual(settings.compaction.thresholdOf('provider/other'), 0.6)
    // A thread's own compaction replaces the plugin's whole, thresholds map included.
    const thread = settings.compactionOf({ thresholds: { 'provider/small': 0.5 } })
    assert.strictEqual(thread.thresholdOf('provider/small'), 0.5)
    assert.strictEqual(thread.thresholdOf('provider/other'), 0.8)
  })
})
