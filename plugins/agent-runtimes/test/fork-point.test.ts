import { assert, describe, it } from '@effect/vitest'
import type { Message, Thread } from '@notrecode/threads/contracts'
import { ExternalThreadHistory } from '../src/history.ts'

/** Where a copy of a CLI session may be cut for a copied thread, and whose session a stored marker names. */
const message = (seq: number, author: Message['author'], parts: Message['parts']): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  author,
  parts,
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: 0,
})
const prompt = (seq: number) => message(seq, { kind: 'human', id: 'owner', installation: null }, [{ _tag: 'Text', text: 'prompt' }])
const step = (seq: number, promptThrough: number, reached?: string) =>
  message(seq, { kind: 'agent', id: 'agent:claude-code', installation: null }, [
    { _tag: 'Text', text: 'answer' },
    { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r', step: 1, promptThrough, ...(reached === undefined ? {} : { reached }) } },
  ])
const pointOf = (messages: ReadonlyArray<Message>, marker = 0) => ExternalThreadHistory.forkPoint(messages, { agent: 'claude-code', marker })

describe('where a copy of a session is cut', () => {
  it('is the last step that left no tool call open', () => {
    assert.strictEqual(pointOf([prompt(1), step(2, 1, 'a'), step(3, 1, 'b')]), 'b')
    assert.strictEqual(pointOf([prompt(1), step(2, 1, 'a'), step(3, 1)]), 'a', 'parallel calls still run, or were cancelled')
  })

  it('is none when the agent went on to a later prompt, or named no message since its session opened', () => {
    assert.isNull(pointOf([prompt(1), step(2, 1, 'a'), prompt(3), step(4, 3)]))
    assert.isNull(pointOf([prompt(1), step(2, 1)]))
    assert.isNull(pointOf([prompt(1), step(2, 1, 'a'), prompt(3)], 2), 'the step is of an earlier session')
  })
})

describe('whose session a marker names', () => {
  const thread = (over: Partial<Pick<Thread, 'createdAt' | 'forkedFrom' | 'importedFrom'>>) => ({
    id: 't1',
    createdAt: 1,
    forkedFrom: null,
    importedFrom: null,
    ...over,
  })
  const marker = (thread: string | null, seq = 2, at = 5) => ({ thread, seq, at })

  it('reads the thread the marker names', () => {
    assert.isTrue(ExternalThreadHistory.isInherited(marker('parent'), thread({})))
    assert.isFalse(ExternalThreadHistory.isInherited(marker('t1'), thread({ forkedFrom: { threadId: 'parent', seq: 9 } })))
  })

  it('places a marker older than that field by the copy it came with', () => {
    const forked = thread({ forkedFrom: { threadId: 'parent', seq: 3 } })
    assert.isTrue(ExternalThreadHistory.isInherited(marker(null, 3), forked))
    assert.isFalse(ExternalThreadHistory.isInherited(marker(null, 4), forked))
    const imported = thread({ importedFrom: { threadId: 'parent', exportedAt: 10 } })
    assert.isTrue(ExternalThreadHistory.isInherited(marker(null, 2, 10), imported))
    assert.isFalse(ExternalThreadHistory.isInherited(marker(null, 2, 11), imported))
    assert.isFalse(ExternalThreadHistory.isInherited(marker(null), thread({})))
  })

  it('takes a marker older than the thread itself for a copied one, also when nothing says any more where the thread came from', () => {
    assert.isTrue(ExternalThreadHistory.isInherited(marker(null, 2, 5), thread({ createdAt: 6 })))
    assert.isFalse(ExternalThreadHistory.isInherited(marker(null, 2, 6), thread({ createdAt: 6 })))
  })
})
