// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { SteerWait } from '@notrecode/threads/timeline'
import { SteerWaitWords } from '@notrecode/threads/web/timeline-component'

/**
 * The words beside a queued steering message (owner 2026-12-22: a steer sat "queued for the next step" for an hour beside
 * a long command, and nothing said which, nor for how long). The rows carry the call the turn is in; these are the words
 * and the gate, read against a fixed clock.
 */
const now = 1_000_000
const title = () => 'Clean up bookmarks'
const call = (since: number, state: SteerWait['state'] = 'running'): SteerWait => ({
  tool: 'bash',
  input: { command: 'Clean up bookmarks' },
  since,
  state,
})
const words = (wait: ReturnType<typeof call>, at = now) => SteerWaitWords.of({ wait, at, now, title })

describe('what a queued steering message waits for', () => {
  it('names the call it waits on once that call has run 10 s, with the call’s own clock', () => {
    assert.deepStrictEqual(words(call(now - 12 * 60_000)), { state: 'running', words: 'Waiting for: Clean up bookmarks, 12m 00s' })
  })

  it('keeps the words it always had under 10 s', () => {
    assert.strictEqual(words(call(now - 9_999)), null)
    assert.deepStrictEqual(words(call(now - 10_000)), { state: 'running', words: 'Waiting for: Clean up bookmarks, 10s' })
  })

  it('reads the message’s own post when this page never saw the call start', () => {
    assert.strictEqual(words(call(0), now - 2_000), null)
    assert.deepStrictEqual(words(call(0), now - 60_000)?.words, 'Waiting for: Clean up bookmarks, 1m 00s')
  })

  it('says a person is what the turn waits on, and no clock', () => {
    assert.deepStrictEqual(words(call(now - 12 * 60_000, 'approval')), { state: 'approval', words: 'Waiting for your approval' })
    assert.deepStrictEqual(words(call(now - 12 * 60_000, 'question')), { state: 'question', words: 'Waiting for your answer' })
  })

  it('says nothing before this page knows the call', () => {
    assert.strictEqual(SteerWaitWords.of({ wait: null, at: now, now, title }), null)
    assert.strictEqual(SteerWaitWords.of({ wait: undefined, at: now, now, title }), null)
    assert.strictEqual(words(call(0), 0), null)
  })
})
