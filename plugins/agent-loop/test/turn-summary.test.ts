import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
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
})
