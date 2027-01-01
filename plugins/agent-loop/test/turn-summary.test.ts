import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentRun, turnsSummary, turnsTiming } from '../src/index.ts'
import { TurnFold } from '../src/turn-summary.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'

describe('turn summary and tool timing', () => {
  it('folds tool calls into one line: commands and failures, files edited and read, searches', () => {
    const call = (tool: string, input: Readonly<Record<string, string>>, isError: boolean | null = false) => ({
      callId: tool,
      tool,
      step: 1,
      index: 0,
      input,
      isError,
    })
    const counts = TurnFold.countsOf([
      call('shell.run', { command: 'pnpm test' }, true),
      call('shell.run', { command: 'pnpm lint' }),
      call('fs.edit', { path: 'src/a.ts' }),
      call('fs.applyPatch', { patch: '*** Begin Patch\n*** Update File: src/b.ts\n@@\n*** Add File: src/c.ts\n*** End Patch' }),
      call('fs.read', { path: 'src/a.ts' }),
      call('fs.grep', { pattern: 'x' }),
      call('goals.get', {}),
    ])
    assert.deepStrictEqual(counts, {
      commands: 2,
      failedCommands: 1,
      edited: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      read: ['src/a.ts'],
      searches: 1,
      otherCalls: 1,
      failedCalls: 1,
    })
    assert.strictEqual(TurnFold.lineOf(counts, 61_000), 'ran 2 commands (1 failed) · edited 3 files · read 1 file · 1 search · 1 other tool call · 1m 01s')
    assert.strictEqual(TurnFold.lineOf(TurnFold.countsOf([]), 4_000), '4s')
  })

  it('says only how long a turn ran, after its mark, when the line is set to time', () => {
    assert.strictEqual(TurnFold.timeLineOf('✻', 134_000), '✻ 2m 14s')
    assert.strictEqual(TurnFold.timeLineOf(undefined, 4_000), '4s')
    assert.strictEqual(TurnFold.timeLineOf('✻', null), '✻')
    assert.strictEqual(TurnFold.timeLineOf('✻', 734), '✻ 1s')
    assert.strictEqual(TurnFold.timeLineOf('✻', 134_600), '✻ 2m 15s')
  })

  it('adds the tokens the model wrote to a time line once the turn ended', () => {
    assert.strictEqual(TurnFold.timeLineOf('✻', 134_000, 18_640), '✻ 2m 14s · ↓ 18.6k tokens')
    assert.strictEqual(TurnFold.timeLineOf('✻', 4_000, 312), '✻ 4s · ↓ 312 tokens')
    assert.strictEqual(TurnFold.timeLineOf('✻', 4_000, 0), '✻ 4s')
    assert.strictEqual(TurnFold.timeLineOf('✻', null, 900), '✻')
  })

  it('counts no file as edited when its change failed', () => {
    const patch = '*** Begin Patch\n*** Update File: src/b.ts\n*** End Patch'
    const calls = [
      { callId: '1', tool: 'fs.write', step: 1, index: 0, input: { path: 'src/a.ts' }, isError: true },
      { callId: '2', tool: 'fs.applyPatch', step: 1, index: 1, input: { patch }, isError: true },
      { callId: '3', tool: 'fs.edit', step: 1, index: 2, input: { path: 'src/c.ts' }, isError: false },
    ]
    const counts = TurnFold.countsOf(calls)
    assert.deepStrictEqual([counts.edited, counts.otherCalls, counts.failedCalls], [['src/c.ts'], 0, 2])
  })

  it.live(
    'reads each turn of a thread back from its messages and journal: the line, and when each tool call started and how long it took',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello\n')
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model, turnSummary: { model } },
            turns: [
              () => ({
                toolCalls: [
                  { name: 'fs_read', params: { path: 'notes.txt' } },
                  { name: 'fs_read', params: { path: 'missing.txt' } },
                ],
              }),
              () => ({ toolCalls: [{ name: 'shell_run', params: { command: 'echo hi' } }] }),
              () => ({ text: ['Done.'] }),
              // The summary model's answer for the finished turn.
              () => ({ text: ['Read the notes and ran echo'] }),
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'read notes.txt then echo' }] })
            const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
            assert.deepInclude(run, { state: 'completed' })

            const { calls } = yield* kernel.invoke(turnsTiming, { threadId: thread.id })
            const page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 100 })
            const callIds = page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolCall' ? [part.callId] : [])))
            assert.deepStrictEqual(
              calls.map(call => call.callId),
              callIds,
              'one timing per tool call, in order',
            )
            assert.deepStrictEqual(
              calls.map(call => [call.tool, call.step, call.isError]),
              [
                ['fs.read', 1, false],
                ['fs.read', 1, true],
                ['shell.run', 2, false],
              ],
            )
            for (const call of calls) {
              assert.isNotNull(call.startedAt)
              assert.isAtLeast(call.endedAt ?? -1, call.startedAt ?? 0)
              assert.strictEqual(call.durationMs, (call.endedAt ?? 0) - (call.startedAt ?? 0))
            }

            const { turns } = yield* kernel.invoke(turnsSummary, { threadId: thread.id })
            assert.strictEqual(turns.length, 1)
            const [turn] = turns
            assert.deepStrictEqual(
              [turn?.source, turn?.counts.commands, turn?.counts.read, turn?.counts.failedCalls],
              ['model', 1, ['notes.txt', 'missing.txt'], 1],
            )
            assert.match(turn?.line ?? '', /^Read the notes and ran echo · (?:\d+ms|\d+(?:\.\d)?s)$/)
            const again = yield* kernel.invoke(turnsSummary, { threadId: thread.id, runId: turn?.runId ?? '' })
            assert.strictEqual(again.turns[0]?.source, 'model', 'the line is cached: the script has no answer left for a second model call')
            const asked = yield* kernel.invoke(turnsSummary, { threadId: thread.id, runIds: [turn?.runId ?? '', 'no-such-run'] })
            assert.deepStrictEqual(
              asked.turns.map(each => each.runId),
              [turn?.runId],
              'a page of turns is one read; a run it does not hold is left out',
            )
            assert.deepStrictEqual(yield* kernel.invoke(turnsSummary, { threadId: 'no-such-thread' }), { turns: [] })

            // The two web views are Effect UI islands, drawn in test/turn-footer.effect.test.ts and test/tool-meta.effect.test.ts.
            const views = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry.id.startsWith('turn-summary.'))
            assert.deepStrictEqual(
              views.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
              [
                ['turn-summary.footer', { _tag: 'Island', module: '@notrecode/agent-loop/ui/turn-footer' }],
                ['turn-summary.tool-meta', { _tag: 'Island', module: '@notrecode/agent-loop/ui/tool-meta' }],
              ],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime profile and runs four scripted model calls.
    10_000,
  )

  // 2026-12-24: every drawn turn read the newest 500 messages and 200 runs of its thread. A turn behind those got
  // "answered without tools", or no line at all.
  it.live(
    'reads the turns it was asked for, however old, and only their own messages, in one read',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello\n')
        const pages: Array<number> = []
        const opened = yield* Deferred.make<SqlClient.SqlClient>()
        const counted = definePlugin({
          id: 'fixture-count-messages',
          version: '1.0.0',
          setup: Effect.gen(function* () {
            yield* Deferred.succeed(opened, yield* SqlClient.SqlClient)

            return [
              contribute(messagesList).finalize({
                name: 'count',
                map: page =>
                  Effect.sync(() => {
                    pages.push(page.messages.length)
                    return page
                  }),
              }),
            ]
          }),
        })
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            plugins: [counted],
            turns: [
              () => ({ toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] }),
              () => ({ text: ['Read.'] }),
              () => ({ toolCalls: [{ name: 'shell_run', params: { command: 'echo hi' } }] }),
              () => ({ text: ['Ran.'] }),
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const sql = yield* Deferred.await(opened)
            const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
            const turn = (text: string) =>
              Effect.andThen(
                kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }),
                kernel.invoke(agentRun, { threadId: thread.id, wait: true }),
              )
            const read = yield* turn('read notes.txt')
            const ran = yield* turn('run echo')
            const lines = (runIds: ReadonlyArray<string>) =>
              Effect.map(kernel.invoke(turnsSummary, { threadId: thread.id, runIds }), ({ turns }) =>
                Object.fromEntries(turns.map(each => [each.runId, [each.counts.read, each.counts.commands]])),
              )
            const expected = { [read.runId]: [['notes.txt'], 0], [ran.runId]: [[], 1] }
            assert.deepStrictEqual(yield* lines([read.runId, ran.runId]), expected)

            yield* sql`WITH RECURSIVE later(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM later WHERE n < 600)
              INSERT INTO messages (id, thread_id, seq, parts, author, chain, correlation_id, at)
              SELECT 'later-' || n, thread_id, 1000 + n, '[{"_tag":"Text","text":"later"}]', author, chain, 'later-' || n, at
              FROM later, (SELECT * FROM messages WHERE thread_id = ${thread.id} ORDER BY seq LIMIT 1)`
            pages.length = 0
            assert.deepStrictEqual(yield* lines([read.runId, ran.runId]), expected, 'behind 600 newer messages')
            assert.deepStrictEqual(pages, [6], 'one read for both turns: two answers of the model and one tool result each')

            yield* sql`WITH RECURSIVE later(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM later WHERE n < 250)
              INSERT INTO runs (run_id, kind, thread_id, input, snapshot, state, pin_identity, pin_plugins, created_at, updated_at)
              SELECT 'later-' || n, kind, thread_id, input, snapshot, state, pin_identity, pin_plugins, created_at + n, updated_at + 1000 + n
              FROM later, (SELECT * FROM runs WHERE run_id = ${read.runId})`
            assert.deepStrictEqual(yield* lines([read.runId, ran.runId]), expected, 'behind 250 newer turns')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime profile and runs four scripted model calls.
    10_000,
  )
})
