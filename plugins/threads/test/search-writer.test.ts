import { assert, describe, it } from '@effect/vitest'
import { ListUrl } from '../src/ui/list-url.ts'
import { UrlSearch, type Timers } from '../src/ui/search-writer.ts'

/** A clock a test advances by hand: the debounce's timer is the only thing that waits. */
const fakeTimers = () => {
  const pending = new Map<number, { readonly at: number; readonly run: () => void }>()
  let at = 0
  let seq = 0
  const timers: Timers<number> = {
    set: (millis, run) => {
      seq += 1
      pending.set(seq, { at: at + millis, run })
      return seq
    },
    clear: handle => {
      pending.delete(handle)
    },
  }
  return {
    timers,
    advance: (millis: number) => {
      at += millis
      for (const [id, entry] of [...pending].sort((left, right) => left[1].at - right[1].at)) {
        if (entry.at > at) continue
        pending.delete(id)
        entry.run()
      }
    },
  }
}

describe('the thread list’s own URL state', () => {
  it('reads its defaults where there is no address bar, so a test or a replay page can mount it', () => {
    assert.deepStrictEqual(ListUrl.read(), { q: '', sort: 'recent', filter: '', group: 'state', project: '', by: '' })
    ListUrl.write({ q: '' })
  })
})

describe('the debounced search writer', () => {
  it('runs once with the last value, after the typing stops', () => {
    const clock = fakeTimers()
    const written: string[] = []
    const search = UrlSearch.debounced(300, (value: string) => written.push(value), clock.timers)
    search.schedule('a')
    clock.advance(100)
    search.schedule('ab')
    clock.advance(100)
    search.schedule('abc')
    clock.advance(299)
    assert.deepStrictEqual(written, [])
    clock.advance(1)
    assert.deepStrictEqual(written, ['abc'])
  })

  it('cancels the run it replaced, so a closed list writes nothing', () => {
    const clock = fakeTimers()
    const written: string[] = []
    const search = UrlSearch.debounced(300, (value: string) => written.push(value), clock.timers)
    search.schedule('a')
    search.cancel()
    clock.advance(400)
    assert.deepStrictEqual(written, [])
  })
})
