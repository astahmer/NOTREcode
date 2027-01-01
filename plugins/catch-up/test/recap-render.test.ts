import { assert, describe, it } from '@effect/vitest'
import { type Recap, recapRender } from '@notrecode/catch-up/contracts'
import { renderOutput } from '@notrecode/runtime-contracts/render'

/** The recap as `/recap` and `notre catch-up recap` print it: every count is a number, never an empty gap. */

const recap: Recap = {
  threadId: 'thread-1',
  after: 0,
  messages: 0,
  turns: 1,
  toolCalls: 1,
  changedFiles: ['notes.txt', 'README.md'],
  status: 'done',
  runId: 'run-1',
  subagentsRunning: 0,
  lastAnswer: 'Created notes.txt with one line.',
  since: 0,
  complete: true,
}

describe('catch-up recap rendering', () => {
  it('prints how many files changed and the last answer', () => {
    const lines = renderOutput({ spec: recapRender, output: recap, now: 0 })?.lines.map(line => line.text)
    assert.deepStrictEqual(lines, ['since seq 0: 1 turns · 1 tool calls · 2 files · done', 'Created notes.txt with one line.'])
  })

  it('says 0 files when the turns edited none', () => {
    const lines = renderOutput({ spec: recapRender, output: { ...recap, changedFiles: [] }, now: 0 })?.lines.map(line => line.text)
    assert.strictEqual(lines?.[0], 'since seq 0: 1 turns · 1 tool calls · 0 files · done')
  })
})
