import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import type { Message } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { BackgroundJobs, finishedLingerMs } from '../src/background-jobs.ts'
import { backgroundJobsCard } from '../src/ui-metadata.ts'

/**
 * Owner 2026-12-14: the agent said it started a background job and nothing on the page showed it. The context column lists
 * the thread's background commands, read from the calls that started them and the notification that ends each.
 */
const agent = { kind: 'agent', id: 'agent:claude-code', installation: null } as const
const message = (seq: number, at: number, parts: Message['parts']): Message => ({
  id: `m${String(seq)}`,
  thread: 't1',
  seq,
  author: agent,
  parts,
  onBehalfOf: null,
  correlationId: `c${String(seq)}`,
  at,
})

const thread: ReadonlyArray<Message> = [
  message(1, 1_000, [
    {
      _tag: 'ToolCall',
      callId: 'land',
      tool: 'Bash',
      input: { command: 'tooling/land-line/land-line.sh abc thread-1', description: 'Land the stack', run_in_background: true },
    },
    { _tag: 'ToolResult', callId: 'land', output: 'Command running in background with ID: b1', isError: false },
  ]),
  message(2, 2_000, [
    { _tag: 'ToolCall', callId: 'fg', tool: 'Bash', input: { command: 'pnpm typecheck' } },
    { _tag: 'ToolResult', callId: 'fg', output: 'ok', isError: false },
  ]),
  message(3, 3_000, [
    { _tag: 'ToolCall', callId: 'check', tool: 'Bash', input: { command: 'node --run check', run_in_background: true } },
    { _tag: 'ToolResult', callId: 'check', output: 'Command running in background with ID: b2', isError: false },
  ]),
  message(4, 9_000, [{ _tag: 'ToolResult', callId: 'check', output: { status: 'completed', summary: 'check: 3 red' }, isError: false }]),
]

describe("the context column's Background commands card", () => {
  it.effect('lists the commands run in the background, running first, with their live time or how they ended', () =>
    Effect.sync(() => {
      const rows = BackgroundJobs.of(thread, 10_000, true)
      assert.deepStrictEqual(
        rows.map(row => [row.callId, row.name, row.command, row.mark, row.since, row.result, row.outcome]),
        [
          ['land', 'Land the stack', 'tooling/land-line/land-line.sh abc thread-1', 'running', 1_000, '', ''],
          ['check', 'node --run check', '', 'passed', null, 'check: 3 red', '6s'],
        ],
      )
      const answer = { rows: rows.map(row => ({ ...row })), ...BackgroundJobs.counted(rows) }
      const card = ContextCards.view({ now: 10_000, card: backgroundJobsCard, answer, threadId: 't1' })
      assert.strictEqual(card?.summary, '1 of 2 running')
      assert.strictEqual(card?.rows[0]?.label, 'Land the stack')
      assert.strictEqual(card?.rows[0]?.detail, 'tooling/land-line/land-line.sh abc thread-1')
      assert.isNull(card?.rows[1]?.detail)
      assert.strictEqual(card?.rows[1]?.value, '6s')
      assert.deepStrictEqual(
        card?.rows.map(row => (row.actions ?? []).map(action => [action.title, action.busy, action.command, action.input])),
        [[['Stop', 'Stopping…', 'page.delegation.stopbackgroundcommand', { threadId: 't1', id: 'land' }]], []],
      )
    }),
  )

  it('the heading counts what runs, or what ended once none runs, and never calls a command nobody reports an end for ended', () => {
    const heading = (now: number, followed: boolean, messages: ReadonlyArray<Message>) => {
      const rows = BackgroundJobs.of(messages, now, followed)

      return ContextCards.view({
        now,
        card: backgroundJobsCard,
        answer: { rows: rows.map(row => ({ ...row })), ...BackgroundJobs.counted(rows) },
        threadId: 't1',
      })?.summary
    }
    const landed = message(5, 9_500, [{ _tag: 'ToolResult', callId: 'land', output: { status: 'completed', summary: '' }, isError: false }])
    assert.strictEqual(heading(4_000, true, thread.slice(0, 3)), '2 running')
    assert.strictEqual(heading(10_000, true, thread), '1 of 2 running')
    assert.strictEqual(heading(10_000, true, [...thread, landed]), '2 ended')
    assert.strictEqual(heading(10_000, false, thread), '1 of 2 ended')
    assert.strictEqual(heading(4_000, false, thread.slice(0, 3)), '2 unknown')
  })

  it.effect('lists a foreground command the CLI moved to the background, and not one whose output only quotes that line', () =>
    Effect.sync(() => {
      const moved = 'Command did not complete within its 120s timeout and was moved to the background (ID: b5). Output is being written to: /x/b5.output.'
      const held: ReadonlyArray<Message> = [
        message(1, 1_000, [
          { _tag: 'ToolCall', callId: 'merge', tool: 'Bash', input: { command: 'jj rebase -d main', description: 'Merge the line' } },
          { _tag: 'ToolResult', callId: 'merge', output: { text: `Rebased 3 commits\n${moved}` }, isError: false },
        ]),
        message(2, 2_000, [
          { _tag: 'ToolCall', callId: 'docs', tool: 'Bash', input: { command: 'cat notes.md' } },
          { _tag: 'ToolResult', callId: 'docs', output: { content: [{ type: 'text', text: `The result reads: ${moved}` }] }, isError: false },
        ]),
      ]
      assert.deepStrictEqual(
        BackgroundJobs.of(held, 3_000, true).map(row => [row.callId, row.name, row.mark, row.since]),
        [['merge', 'Merge the line', 'running', 1_000]],
      )
      const ended = [
        ...held,
        message(3, 61_000, [{ _tag: 'ToolResult', callId: 'merge', output: { status: 'completed', summary: 'done (exit code 0)' }, isError: false }]),
      ]
      assert.deepStrictEqual(
        BackgroundJobs.of(ended, 61_000, true).map(row => [row.callId, row.mark]),
        [['merge', 'passed']],
      )
    }),
  )

  it.effect('lists both commands of a recorded turn: the one the CLI moved, and the one a person’s message moved', () =>
    Effect.sync(() => {
      const moved = (callId: string, name: string, at: number, line: string): Message =>
        message(at, at, [
          { _tag: 'ToolCall', callId, tool: 'Bash', input: { command: 'sleep 60', description: name } },
          { _tag: 'ToolResult', callId, output: { text: `${line} Output is being written to: /x/tasks/b.output.` }, isError: false },
        ])
      const turn = [
        moved('own', 'Moved by the CLI', 1_000, 'Command was moved to the background (ID: bmvpz7kwh) after running for 30s.'),
        moved('asked', 'Moved by a message', 2_000, 'Command was manually backgrounded by user with ID: b9jd8f0sm.'),
      ]
      assert.deepStrictEqual(
        BackgroundJobs.of(turn, 3_000, true).map(row => [row.callId, row.name, row.mark]),
        [
          ['asked', 'Moved by a message', 'running'],
          ['own', 'Moved by the CLI', 'running'],
        ],
      )
    }),
  )

  it.effect('drops a command that ended long ago, and hides the card for a thread without any', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        BackgroundJobs.of(thread, 9_000 + finishedLingerMs + 1, true).map(row => row.callId),
        ['land'],
      )
      assert.isNull(ContextCards.view({ now: 0, card: backgroundJobsCard, answer: { rows: [], ...BackgroundJobs.counted([]) }, threadId: 't1' }))
    }),
  )

  it.effect('a job nobody reports an end for stops running: it reads No end reported and leaves on the linger', () =>
    Effect.sync(() => {
      const rows = BackgroundJobs.of(thread, 10_000, false)
      assert.deepStrictEqual(
        rows.map(row => [row.callId, row.mark, row.since, row.outcome]),
        [
          ['check', 'passed', null, '6s'],
          ['land', 'unknown', null, 'No end reported'],
        ],
      )
      assert.deepStrictEqual(
        BackgroundJobs.of(thread, 9_000 + finishedLingerMs + 1, false).map(row => row.callId),
        [],
      )
    }),
  )

  it.effect('a stopped job reads stopped, not failed, with its time, and a later second end does not change it', () =>
    Effect.sync(() => {
      const stopped: ReadonlyArray<Message> = [
        message(1, 1_000, [
          { _tag: 'ToolCall', callId: 'watch', tool: 'Monitor', input: { command: 'tail -f log', description: 'Watch the log' } },
          { _tag: 'ToolResult', callId: 'watch', output: 'Command running in background with ID: b4', isError: false },
        ]),
        message(2, 13_000, [{ _tag: 'ToolResult', callId: 'watch', output: { status: 'stopped', summary: 'stopped by the person' }, isError: false }]),
        message(3, 14_000, [{ _tag: 'ToolResult', callId: 'watch', output: { status: 'failed', summary: 'read again' }, isError: false }]),
      ]
      const rows = BackgroundJobs.of(stopped, 13_000, true)
      assert.deepStrictEqual(
        rows.map(row => [row.mark, row.outcome]),
        [['stopped', 'stopped · 12s']],
      )
    }),
  )

  it.effect('a completed summary with an exit code reads exit N and its time', () =>
    Effect.sync(() => {
      const ended: ReadonlyArray<Message> = [
        message(1, 1_000, [
          {
            _tag: 'ToolCall',
            callId: 'wake',
            tool: 'Bash',
            input: { command: 'until s=$(notre runs list)', description: 'Wake when any executor run finishes', run_in_background: true },
          },
          { _tag: 'ToolResult', callId: 'wake', output: 'Command running in background with ID: b3', isError: false },
        ]),
        message(2, 251_000, [
          { _tag: 'ToolResult', callId: 'wake', output: { status: 'completed', summary: 'Background command "x" completed (exit code 0)' }, isError: false },
        ]),
      ]
      const rows = BackgroundJobs.of(ended, 251_000, true)
      assert.strictEqual(rows[0]?.mark, 'passed')
      assert.isTrue(rows[0]?.outcome.startsWith('exit 0 · '))
      const answer = { rows: rows.map(row => ({ ...row })), ...BackgroundJobs.counted(rows) }
      const card = ContextCards.view({ now: 251_000, card: backgroundJobsCard, answer, threadId: 't1' })
      assert.strictEqual(card?.rows[0]?.detail, 'until s=$(notre runs list)')
      assert.strictEqual(card?.rows[0]?.value, rows[0]?.outcome)
    }),
  )

  it('lists the commands of our own agent with how each ended, running first, and drops one that ended long ago', () => {
    const ended = (jobId: string, status: 'exited' | 'killed' | 'timedOut', exitCode: number | null, endedAt = 9_000) => ({
      jobId,
      name: jobId,
      startedAt: 1_000,
      startedBy: 'agent:default',
      endedAt,
      status,
      exitCode,
    })
    const now = 10_000 + finishedLingerMs
    const rows = BackgroundJobs.sorted(
      BackgroundJobs.ofShell(
        {
          own: [{ warning: 'Taking longer than usual', jobId: 'job-1', name: 'pnpm dev', startedAt: 500, startedBy: 'agent:default' }],
          ended: [
            ended('ok', 'exited', 0, 11_000),
            ended('red', 'exited', 2, 11_000),
            ended('stopped', 'killed', null, 11_000),
            ended('late', 'timedOut', null, 11_000),
            ended('old', 'exited', 0),
          ],
        },
        now,
      ),
    )
    assert.strictEqual(rows[0]?.command, 'Taking longer than usual')
    assert.deepStrictEqual(
      rows.map(row => [row.id, row.callId, row.name, row.mark, row.since, row.outcome]),
      [
        ['job-1', null, 'pnpm dev', 'running', 500, ''],
        ['ok', null, 'ok', 'passed', null, 'exit 0 · 10s'],
        ['red', null, 'red', 'failed', null, 'exit 2 · 10s'],
        ['stopped', null, 'stopped', 'stopped', null, 'stopped · 10s'],
        ['late', null, 'late', 'failed', null, 'time limit reached · 10s'],
      ],
    )
  })
})
