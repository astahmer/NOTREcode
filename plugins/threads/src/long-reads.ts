const keyOf = (thread: string, order: string, cursor: number) => `${thread}\u0000${order}\u0000${cursor}`

/**
 * Finds a caller that walks a long thread page by page: each page starts where the previous one ended, so the pages of
 * one walk add up under the cursor they hand over. A first page that is also the last touches nothing.
 */
const make = (options: { readonly rows: number; readonly kept?: number }) => {
  const kept = options.kept ?? 256
  const walks = new Map<string, number>()

  return {
    /** Notes one page; answers the messages the walk has read, once, when they pass the bound. */
    page: (page: {
      readonly thread: string
      readonly order: 'asc' | 'desc'
      readonly cursor: number | undefined
      readonly next: number | null
      readonly rows: number
    }): number | undefined => {
      let before = 0
      if (page.cursor !== undefined) {
        const key = keyOf(page.thread, page.order, page.cursor)
        before = walks.get(key) ?? 0
        walks.delete(key)
      }
      const rows = before + page.rows
      if (page.next !== null) {
        walks.set(keyOf(page.thread, page.order, page.next), rows)
        const [oldest] = walks.keys()
        if (walks.size > kept && oldest !== undefined) walks.delete(oldest)
      }

      return before <= options.rows && rows > options.rows ? rows : undefined
    },
  }
}

export const LongReads = { make }
