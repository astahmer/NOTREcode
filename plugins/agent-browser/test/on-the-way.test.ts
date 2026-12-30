import { assert, describe, it } from '@effect/vitest'
import { makeOnTheWay } from '../src/on-the-way.ts'

/** Acts that end when the test says so, and which of them began. */
const page = () => {
  const begun: Array<number> = []
  const ends = new Map<number, PromiseWithResolvers<void>>()
  const act = (number: number) => () => {
    const end = Promise.withResolvers<void>()
    ends.set(number, end)
    begun.push(number)
    return end.promise
  }

  return { begun, act, end: (number: number) => ends.get(number)?.resolve(), fail: (number: number) => ends.get(number)?.reject(new Error('gone')) }
}

describe('acts on the way to a page', () => {
  it('gives the next one before the first is answered, and holds back the one that is too many', async () => {
    const { begun, act, end } = page()
    const line = makeOnTheWay(2)
    await line.give(act(1))
    await line.give(act(2))
    const third = line.give(act(3))
    assert.deepStrictEqual(begun, [1, 2])
    end(2)
    await third
    assert.deepStrictEqual(begun, [1, 2, 3])
  })

  it('says when all are answered, and goes on after one that failed', async () => {
    const { begun, act, end, fail } = page()
    const line = makeOnTheWay(2)
    await line.give(act(1))
    await line.give(act(2))
    let done = false
    const answered = line.answered().then(() => {
      done = true
    })
    fail(1)
    await line.give(act(3))
    assert.deepStrictEqual([begun, done], [[1, 2, 3], false])
    end(2)
    end(3)
    await answered
    await line.answered()
  })
})
