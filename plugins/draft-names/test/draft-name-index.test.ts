import { describe, expect, it } from '@effect/vitest'
import { DraftNameIndex } from '../src/ui/draft-name-index.ts'

/**
 * The names of one project, fed to `DraftNames` without ever holding the page up: nothing at open, one short step at a
 * time, nothing at all when the setting is off, and never a request once it is loaded.
 */

/** What a feed was asked for, so a test can say that typing asked for nothing. */
interface Counted {
  readonly files: number
  readonly pulled: number
  readonly threads: number
}

const paths = (count: number): ReadonlyArray<string> => Array.from({ length: count }, (_, at) => `src/f${at}/totals-${at}.ts`)

/** A source as a caller wires it: both lists already local, and a counter of what was read of them. */
const feed = (files: ReadonlyArray<string>, threads: ReadonlyArray<{ readonly id: string; readonly title: string }> = []) => {
  const counts = { files: 0, pulled: 0, threads: 0 }
  const source = {
    threads: () => {
      counts.threads++
      return threads
    },
    files: () =>
      (function* () {
        counts.files++
        for (const path of files) {
          counts.pulled++
          yield path
        }
      })(),
  }
  return { source, counts: (): Counted => ({ ...counts }) }
}

const totals = [{ id: 't1', title: 'postgres migration' }]
const billing = ['src/billing/totals.ts']

const read = (index: DraftNameIndex, text: string) =>
  index.read(text).map(mark => (mark.kind === 'value' ? `${mark.property}:${mark.numbers.join(' ')}` : (mark.options[0]?.id ?? '')))

describe('the names of a project, loaded when the message box is used', () => {
  it('loads nothing while the page only opens', () => {
    const fed = feed(billing, totals)
    const index = new DraftNameIndex(fed.source)

    expect(index.read('look at totals.ts')).toEqual([])
    expect(index.indexed).toBe(0)
    expect(index.pending).toBe(false)
    expect(fed.counts()).toEqual({ files: 0, pulled: 0, threads: 0 })
  })

  it('reads the names once, at the first use', async () => {
    const fed = feed(billing, totals)
    const index = new DraftNameIndex(fed.source)

    index.use()
    index.use()
    await index.filled

    expect(fed.counts()).toEqual({ files: 1, pulled: 1, threads: 1 })
    expect(index.indexed).toBe(1)
    expect(index.pending).toBe(false)
    expect(read(index, 'look at totals.ts')).toEqual(['src/billing/totals.ts'])
  })

  it('names a thread it read, and nothing before that', async () => {
    const index = new DraftNameIndex(feed(billing, totals).source)
    expect(index.read('continue the postgres migration thread')).toEqual([])

    index.use()
    await index.filled

    const [mark] = index.read('continue the postgres migration thread')
    expect(mark?.kind).toBe('thread')
    expect(mark?.kind === 'thread' ? mark.options[0]?.id : undefined).toBe('t1')
  })

  it('makes no request and calls no model while letters arrive', async () => {
    const fed = feed(billing, totals)
    const index = new DraftNameIndex(fed.source)
    index.use()
    await index.filled
    const loaded = fed.counts()

    const draft = 'look at totals.ts, then continue the postgres migration thread and make the side panel 24px wide'
    for (let length = 1; length <= draft.length; length++) index.read(draft.slice(0, length))

    expect(fed.counts()).toEqual(loaded)
    expect(index.pending).toBe(false)
  })

  it('takes twenty thousand files in short steps, a thousand at a time', async () => {
    const fed = feed(paths(20_000), totals)
    const atStep: Array<number> = []
    const index = new DraftNameIndex({
      ...fed.source,
      later: async () => {
        atStep.push(index.indexed)
      },
    })

    index.use()
    await index.filled

    expect(index.indexed).toBe(20_000)
    expect(atStep.length).toBe(20)
    expect(atStep.at(-1)).toBe(20_000)
    expect(Math.max(...atStep.map((count, at) => count - (atStep[at - 1] ?? 0)))).toBe(1_000)
    expect(fed.counts()).toEqual({ files: 1, pulled: 20_000, threads: 1 })
  })

  it('takes a smaller step when the page asks for one', async () => {
    const atStep: Array<number> = []
    const index = new DraftNameIndex({
      ...feed(paths(10)).source,
      batch: 3,
      later: async () => {
        atStep.push(index.indexed)
      },
    })

    index.use()
    await index.filled

    // The last path lands in the step that finds the end, which waits for nothing after it.
    expect(atStep).toEqual([3, 6, 9])
    expect(index.indexed).toBe(10)
  })

  it('takes a path offered twice without asking which one was meant', async () => {
    const index = new DraftNameIndex(feed(['src/a/totals.ts', 'src/a/totals.ts'], totals).source)
    index.use()
    await index.filled

    const [mark] = index.read('look at totals.ts')
    expect(mark?.kind === 'file' && mark.sure).toBe(true)
    expect(index.indexed).toBe(1)
  })

  it('reads nothing before its first use on a press-only mode', async () => {
    const fed = feed(billing, totals)
    const index = new DraftNameIndex({ ...fed.source, mode: 'press' })
    expect(index.read('look at totals.ts')).toEqual([])
    expect(fed.counts()).toEqual({ files: 0, pulled: 0, threads: 0 })
  })

  it('waits for a press when the setting says it only asks when I press', async () => {
    const fed = feed(billing, totals)
    const index = new DraftNameIndex({ ...fed.source, mode: 'press' })

    index.use()
    await index.filled
    expect(fed.counts()).toEqual({ files: 0, pulled: 0, threads: 0 })
    expect(index.read('look at totals.ts')).toEqual([])

    index.press()
    await index.filled
    expect(fed.counts()).toEqual({ files: 1, pulled: 1, threads: 1 })
    expect(index.read('look at totals.ts')).toHaveLength(1)
  })

  it('throws away what it indexed on forget, and loads it again on the next use', async () => {
    const fed = feed(paths(4), totals)
    const index = new DraftNameIndex({ ...fed.source, batch: 2 })
    index.use()
    await index.filled
    const offered = fed.counts()

    index.forget()
    expect(index.read('look at totals.ts')).toEqual([])
    expect(index.indexed).toBe(0)
    expect(index.pending).toBe(false)
    expect(fed.counts()).toEqual(offered)

    index.use()
    await index.filled
    expect(fed.counts()).toEqual({ files: 2, pulled: 8, threads: 2 })
    expect(index.indexed).toBe(4)
  })

  it('names the parts and files of one sentence once the files are in', async () => {
    const index = new DraftNameIndex({
      ...feed(['src/billing/totals.ts']).source,
      parts: [{ id: 'RightPanel', label: 'Right Panel' }],
    })
    index.use()
    await index.filled

    expect(read(index, 'make the side panel have 24px padding, then open totals.ts')).toEqual(['RightPanel', 'padding:24', 'src/billing/totals.ts'])
  })

  it('drops renamed titles without reloading files', async () => {
    const rows = [...totals]
    const fed = feed(billing, rows)
    const index = new DraftNameIndex(fed.source)
    index.use()
    await index.filled
    const text = 'continue the postgres migration thread'
    expect(read(index, text)).toContain('t1')
    rows.length = 0
    index.refreshThreads()
    expect(read(index, text)).toEqual([])
    expect(fed.counts().files).toBe(1)
  })

  it('ignores a file list that finishes after forget', async () => {
    const index = new DraftNameIndex(feed(billing).source)
    index.use()
    const pending = index.filled
    index.forget()
    await pending
    expect(index.indexed).toBe(0)
    expect(index.read('look at totals.ts')).toEqual([])
  })
})
