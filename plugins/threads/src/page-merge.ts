/**
 * Merging the local `threads.list` page with threads another installation holds (federation's shared threads, a paired
 * server's). Pure, no Effect: the contribution fetches, this decides what one page contains.
 *
 * The cursor is the local store's own keyset (`${updatedAt}:${id}`, split at the first colon), so a cursor ending in a
 * remote id (`notre://…`, `server:…`) round-trips into the local store unchanged.
 */
export interface ThreadRow {
  readonly id: string
  readonly updatedAt: number
  readonly archivedAt: number | null
}

interface ThreadCursor {
  readonly updatedAt: number
  readonly id: string
}

/** One page as `threads.list` answers it. */
export interface ThreadPage<T extends ThreadRow> {
  readonly threads: ReadonlyArray<T>
  readonly next: string | null
  /** The page's threads nothing was ever sent in: the list groups them as drafts. A capability carries no count. */
  readonly empty: ReadonlyArray<string>
}

/** `undefined` when the cursor is absent or malformed: the store treats those as a first page. */
const parseCursor = (raw: string | undefined): ThreadCursor | undefined => {
  if (raw === undefined) return undefined
  const separator = raw.indexOf(':')
  if (separator <= 0) return undefined
  const updatedAt = Number(raw.slice(0, separator))
  const id = raw.slice(separator + 1)
  if (!Number.isSafeInteger(updatedAt) || id.length === 0) return undefined
  return { updatedAt, id }
}

const after = (row: ThreadRow, cursor: ThreadCursor | undefined): boolean =>
  cursor === undefined || row.updatedAt < cursor.updatedAt || (row.updatedAt === cursor.updatedAt && row.id < cursor.id)

/** Newest first, ties broken by id descending — the order `threads.list` documents. */
const newestFirst = (left: ThreadRow, right: ThreadRow): number => right.updatedAt - left.updatedAt || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)

/**
 * One page of local threads plus the remote ones, as if one store held both: the remote rows after the cursor
 * (and non-archived unless asked), merged, sorted, cut at `limit`. `next` is set only when a row follows the page (or a
 * remote source says one may), and it names the page's last row, local or remote.
 */
const mergeThreadPages = <T extends ThreadRow>(options: {
  readonly local: ThreadPage<T>
  readonly remote: ReadonlyArray<T>
  readonly limit: number
  readonly cursor: string | undefined
  readonly includeArchived: boolean
  /** A source of `remote` cut its own page short (a paired server's `next`): rows may follow even when the merge fits. */
  readonly remoteMore?: boolean | undefined
}): ThreadPage<T> => {
  const cursor = parseCursor(options.cursor)
  const remote = options.remote.filter(row => (options.includeArchived || row.archivedAt === null) && after(row, cursor))
  const merged = [...options.local.threads, ...remote].sort(newestFirst)
  const page = merged.slice(0, options.limit)
  const last = page.at(-1)
  return {
    threads: page,
    next:
      (options.local.next !== null || options.remoteMore === true || merged.length > options.limit) && last !== undefined
        ? `${last.updatedAt}:${last.id}`
        : null,
    // Only the local store knows which of its rows are empty: a held remote thread arrives without a message count, so
    // it stays out of the drafts rather than being moved into them once its facts happen to land.
    empty: page.flatMap(row => (options.local.empty.includes(row.id) ? [row.id] : [])),
  }
}

/** The keyset `threads.list` pages by, and the one merge every source of remote rows uses. */
export class ThreadPages {
  static readonly parseCursor = parseCursor
  static readonly newestFirst = newestFirst
  static readonly merge = mergeThreadPages
}
