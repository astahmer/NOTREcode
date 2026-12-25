import { assert, describe, it } from '@effect/vitest'
import { RunningWork } from '../src/ui/running-work.ts'

const threadId = 't1'
const runId = 'run-1'

const input = {
  threadId,
  runId,
  since: 2_000,
  now: 66_000,
  processes: [
    { name: 'web', command: 'pnpm dev', status: 'running', startedAt: 1_000, terminal: false, pid: 100 },
    { name: 'done', command: 'true', status: 'exited', startedAt: 900, terminal: false, pid: 101 },
    { name: 'terminal:t1:p1', command: '/bin/sh', status: 'running', startedAt: 950, terminal: true, pid: 102 },
  ],
  hostProcesses: [
    { pid: 100, ppid: 1, name: 'node', command: 'pnpm dev', owner: { kind: 'supervised', label: 'web', thread: threadId } },
    { pid: 200, ppid: 100, name: 'vitest', command: 'node vitest run', owner: { kind: 'test', label: 'vitest', thread: threadId } },
    { pid: 201, ppid: 200, name: 'node', command: 'node vitest worker', owner: { kind: 'test', label: 'vitest', thread: threadId } },
    { pid: 300, ppid: 1, name: 'claude', command: 'claude', owner: { kind: 'harness', label: 'claude', thread: threadId } },
    { pid: 400, ppid: 1, name: 'jest', command: 'jest', owner: { kind: 'test', label: 'jest', thread: 't2' } },
    { pid: 500, ppid: 1, name: 'zsh', command: 'zsh', owner: null },
  ],
  subagents: [
    {
      id: 'r1',
      name: 'suite',
      task: 'Run the tests',
      state: 'running',
      current: 'Bash vitest',
      startedAt: 4_000,
      threadId: 'child-1',
      callId: null,
      turnRunId: runId,
    },
    {
      id: 'r2',
      name: 'cli child',
      task: 'Map the files',
      state: 'running',
      current: null,
      startedAt: 4_500,
      threadId: null,
      callId: 'call-2',
      turnRunId: runId,
    },
    {
      id: 'r3',
      name: 'finished',
      task: 'Done',
      state: 'finished',
      current: null,
      startedAt: 3_000,
      threadId: 'child-3',
      callId: null,
      turnRunId: runId,
    },
  ],
  backgroundJobs: [
    { id: 'job-1', callId: 'job-1', name: 'watch', command: 'node --watch src', mark: 'running', startedAt: 3_000, since: null },
    { id: 'job-2', callId: 'job-2', name: 'old', command: 'true', mark: 'passed', startedAt: 1_000, since: null },
    { id: 'job-3', callId: null, name: 'pnpm dev', command: '', mark: 'running', startedAt: 4_000, since: null },
  ],
  runs: [
    { runId: 'tests-1', kind: 'tests.run', state: 'running', createdAt: 5_000 },
    { runId, kind: 'agent.turn', state: 'running', createdAt: 1_000 },
    { runId: 'tests-0', kind: 'tests.run', state: 'completed', createdAt: 500 },
  ],
}

describe('what a thread waits on', () => {
  it('names its test runners, the CLI work and remote test runs, each with a start and a place to open', () => {
    const items = RunningWork.of(input)
    assert.deepStrictEqual(
      items.map(item => [item.id, item.kind, item.name, item.startedAt]),
      [
        ['host:test:vitest', 'test', 'vitest', 1_000],
        ['job:job-1', 'command', 'watch', 3_000],
        ['job:job-3', 'command', 'pnpm dev', 4_000],
        ['run:tests-1', 'run', 'Tests', 5_000],
      ],
    )
    assert.deepInclude(
      items.find(item => item.id === 'host:test:vitest'),
      { open: { _tag: 'Panel', kind: 'host', params: {} } },
    )
    assert.deepInclude(
      items.find(item => item.id === 'job:job-1'),
      {
        detail: 'node --watch src',
        open: { _tag: 'Command', command: 'timeline.tool.reveal', input: { callId: 'job-1' } },
      },
    )
    // Our own agent's job names no call of the thread: it is named, and opens nothing.
    assert.isNull(items.find(item => item.id === 'job:job-3')?.open)
    assert.deepInclude(
      items.find(item => item.id === 'run:tests-1'),
      {
        open: { _tag: 'Panel', kind: 'runs', params: { runId: 'tests-1' } },
      },
    )
  })

  // Owner 2026-12-17: one place per running thing. The processes plugin's card names a supervised process and the harness
  // CLI is the turn itself ("claude-code 2m01s ↗" opened the Host panel).
  it('leaves supervised processes and the harness CLI to their own places', () => {
    const ids = RunningWork.of(input).map(item => item.id)
    assert.notInclude(ids, 'process:web')
    assert.notInclude(ids, 'host:harness:claude')
  })

  // Owner 2026-12-17: a loose "Shell polish … 17m 17s ↗" row stood in for the sticky subagents banner. A running subagent,
  // delegated in a turn or outside one, under a turn or a mirrored thread, is the delegation banner's, never a row here.
  it('names no running subagent, whatever started it', () => {
    const outsideTurn = input.subagents.map(({ turnRunId: _turn, ...row }) => row)
    for (const each of [input, { ...input, subagents: outsideTurn }, { ...input, runId: '' }, { ...input, runId: '', subagents: outsideTurn }])
      assert.deepStrictEqual(
        RunningWork.of(each).map(item => item.id),
        ['host:test:vitest', 'job:job-1', 'job:job-3', 'run:tests-1'],
      )
  })

  it('drops a host test runner a thread’s own process already names', () => {
    const supervised = RunningWork.of({
      ...input,
      processes: [{ name: 'vitest', command: 'pnpm exec vitest', status: 'running', startedAt: 1_000, terminal: false, pid: 100 }],
    })
    assert.isFalse(supervised.some(item => item.kind === 'test'))
  })

  it('counts each running thing in whole seconds from its own start, and falls back to the thread’s working start for a CLI child', () => {
    const orphan = { pid: 600, ppid: 1, name: 'vitest', command: 'vitest', owner: { kind: 'test', label: 'vitest', thread: threadId } }
    const items = RunningWork.of({ ...input, hostProcesses: [orphan] })
    const vitest = items.find(item => item.id === 'host:test:vitest')
    assert.isDefined(vitest)
    if (vitest === undefined) return
    assert.strictEqual(RunningWork.elapsed(vitest, 66_000), '1m 04s')
    assert.strictEqual(RunningWork.elapsed(vitest, 2_500), '0s')
  })
})
