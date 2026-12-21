import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { childrenBrief } from '../src/children-brief.ts'

const lines = (output: ReadonlyArray<Record<string, string | number | boolean | null>>) =>
  (renderOutput({ spec: childrenBrief, output, now: 10 * 60_000 })?.lines ?? []).map(line => line.text)

describe('agent children --brief', () => {
  it('prints one line per child: states, route, last answer age and its first line', () => {
    const child = {
      threadId: 'aaaaaaaa-1111',
      runId: 'run-1',
      agent: 'worker',
      title: 'count the apples',
      depth: 1,
      parentThreadId: 'parent',
      task: 'Task: count apples',
      state: 'completed',
      reported: true,
      result: 'apples: 3\nthe rest of the report',
      triggerId: null,
      runState: 'running',
      account: 'claude-lm',
      model: 'claude-code/opus',
      lastMessageAt: 5 * 60_000,
    }
    const [routed, unrouted] = lines([
      child,
      { ...child, threadId: 'bbbbbbbb-2222', runState: null, account: null, model: null, lastMessageAt: null, result: null },
    ])
    assert.match(routed ?? '', /^aaaaaaaa count the apples\s+completed running\s+claude-lm claude-code\/opus 5m ago · apples: 3$/u)
    assert.match(unrouted ?? '', /^bbbbbbbb count the apples\s+completed -\s+- - - · -$/u)
    assert.deepStrictEqual(lines([]), ['no subagent on this thread'])
  })
})
