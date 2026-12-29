import type { backlogUpdate, FieldChange, Item } from './contracts.ts'

/**
 * The versions of a board item (plans/work/backlog-versions.md, ask00043): the fields a write changed, old and new, kept
 * on the activity row that write already appends. One implementation of the shape — the fields, how a value reads as
 * one string and reads back, and the line difference a long text shows — so the service that records a version and the
 * view that draws one can never disagree.
 */

/**
 * The item fields a version follows: the ones a person reads and would want back. Anything else a write touches — its
 * revision, a claim, a link, its attention — is that activity's own line, never a version.
 */
const versionedFields = ['title', 'body', 'status', 'priority', 'tags', 'assignee', 'parent', 'project', 'estimate', 'dueOn'] as const

/**
 * What the panel calls each field: one word for the row, the operation's own words and the success line, so the screen
 * never says `body` where it says Description (`apps/web/DESIGN.md`, Linear's names).
 */
const label = (field: string): string => {
  switch (field) {
    case 'title':
      return 'Title'
    case 'body':
      return 'Description'
    case 'status':
      return 'Status'
    case 'priority':
      return 'Priority'
    case 'tags':
      return 'Labels'
    case 'assignee':
      return 'Assignee'
    case 'parent':
      return 'Parent'
    case 'project':
      return 'Project'
    case 'estimate':
      return 'Estimate'
    case 'dueOn':
      return 'Due date'
    default:
      return field
  }
}

/**
 * How many characters of one value travel with a read of the item: past it, `backlog.get` sends the size and
 * `backlog.version` reads the text when a person asks to see it. Fifty description edits of ten thousand characters are
 * then a few kilobytes on every read rather than a megabyte.
 */
const inlineLimit = 300

/**
 * One stored change as `backlog.get` sends it: a value inside the limit as it is, a longer one as its size. Both sides of
 * a long change are left out, so a difference is drawn from what `backlog.version` reads and never from half a pair.
 */
const sent = (change: FieldChange): FieldChange => {
  const size = (value: string | null) => (value === null ? null : value.length)
  if ((change.before?.length ?? 0) <= inlineLimit && (change.after?.length ?? 0) <= inlineLimit) return change

  return { field: change.field, before: null, after: null, long: { before: size(change.before), after: size(change.after) } }
}

const priorities: ReadonlyArray<string> = ['none', 'urgent', 'high', 'medium', 'low']
const isPriority = (text: string): text is Item['priority'] => priorities.includes(text)
const dueDay = /^\d{4}-\d{2}-\d{2}$/u

/** A tag list as one line (`web, safari`); a tag holds no comma, so it reads back exactly. */
const tagText = (tags: ReadonlyArray<string>) => (tags.length === 0 ? null : [...tags].join(', '))

/** One field of an item as the one string a version holds, or `null` when it is unset or not a field a version follows. */
const asText = (field: string, item: Item): string | null => {
  switch (field) {
    case 'title':
      return item.title
    case 'body':
      return item.body
    case 'status':
      return item.status
    case 'priority':
      return item.priority
    case 'tags':
      return tagText(item.tags)
    case 'assignee':
      // The kind travels with the id: `agent:ada` says nothing about the kind, and a restore must put back the same one.
      return item.assignee === null ? null : `${item.assignee.kind}:${item.assignee.id}`
    case 'parent':
      return item.parent
    case 'project':
      return item.project
    case 'estimate':
      return item.estimate === null ? null : String(item.estimate)
    case 'dueOn':
      return item.dueOn
    default:
      return null
  }
}

/**
 * What one write changed, in field order: nothing for a creation (an item is no one's earlier version) and nothing when
 * no versioned field moved, so a write that changed nothing records no version at all.
 */
const between = (before: Item | undefined, after: Item): ReadonlyArray<FieldChange> =>
  before === undefined
    ? []
    : versionedFields.flatMap((field): ReadonlyArray<FieldChange> => {
        const from = asText(field, before)
        const to = asText(field, after)

        return from === to ? [] : [{ field, before: from, after: to }]
      })

/**
 * The `backlog.update` fields that write one stored value back, or `undefined` when the field is not one an update
 * writes (a column moves through `backlog.move`) or the stored text is not a value that field takes.
 */
const writeOf = (field: string, text: string | null): Partial<typeof backlogUpdate.input.Type> | undefined => {
  switch (field) {
    case 'title':
      return text === null || text.trim() === '' ? undefined : { title: text }
    case 'body':
      return text === null ? undefined : { body: text }
    case 'priority':
      return text !== null && isPriority(text) ? { priority: text } : undefined
    case 'tags':
      return { tags: text === null ? [] : text.split(', ').filter(tag => tag !== '') }
    case 'assignee': {
      if (text === null) return { assignee: null }
      const at = text.indexOf(':')
      const principal = at === -1 ? { kind: 'human', id: text } : { kind: text.slice(0, at), id: text.slice(at + 1) }

      return principal.id === '' ? undefined : { assignee: principal }
    }
    case 'parent':
      return { parent: text }
    case 'project':
      return { project: text }
    case 'estimate': {
      if (text === null) return { estimate: null }
      const points = Number(text)

      return Number.isInteger(points) ? { estimate: points } : undefined
    }
    case 'dueOn':
      return text === null || dueDay.test(text) ? { dueOn: text } : undefined
    default:
      return undefined
  }
}

/** One line of a text's difference: unchanged, gone from the earlier version, or new in this one. */
interface LineChange {
  readonly kind: 'same' | 'removed' | 'added'
  readonly text: string
}

/**
 * The lines that changed between two texts, in order: the longest common subsequence of lines stays `same`, so one word
 * edited inside a twenty-line description is one removed and one added line, not twenty (GitHub's inline difference,
 * Notion's page history). Past a size where no reader compares lines any more, the two texts read whole, removed then
 * added, which is bounded work on a 20,000-character body.
 */
const diffLines = (before: string, after: string): ReadonlyArray<LineChange> => {
  const left = before.split('\n')
  const right = after.split('\n')
  // A removed and an added line are the same answer as one `removed`/`added` pair here, at 4 bytes a cell.
  if (left.length * right.length > 40_000)
    return [...left.map((text): LineChange => ({ kind: 'removed', text })), ...right.map((text): LineChange => ({ kind: 'added', text }))]

  const width = right.length + 1
  const common = new Uint32Array((left.length + 1) * width)
  for (let column = left.length - 1; column >= 0; column -= 1)
    for (let row = right.length - 1; row >= 0; row -= 1)
      common[column * width + row] =
        left[column] === right[row]
          ? (common[(column + 1) * width + row + 1] ?? 0) + 1
          : Math.max(common[(column + 1) * width + row] ?? 0, common[column * width + row + 1] ?? 0)

  const lines: Array<LineChange> = []
  let column = 0
  let row = 0
  while (column < left.length && row < right.length) {
    const text = left[column] ?? ''
    if (text === right[row]) {
      lines.push({ kind: 'same', text })
      column += 1
      row += 1
    } else if ((common[(column + 1) * width + row] ?? 0) >= (common[column * width + row + 1] ?? 0)) {
      lines.push({ kind: 'removed', text })
      column += 1
    } else {
      lines.push({ kind: 'added', text: right[row] ?? '' })
      row += 1
    }
  }
  for (; column < left.length; column += 1) lines.push({ kind: 'removed', text: left[column] ?? '' })
  for (; row < right.length; row += 1) lines.push({ kind: 'added', text: right[row] ?? '' })

  return lines
}

/**
 * The version shape, one place: what a write changed (the `FieldChange` rows an activity entry holds), how a field reads
 * as the one string a row prints and a restore reads back, and the line difference a long text shows. Grouped in one
 * class (the repository's `no-export-bag` rule), so the service that records a version and the view that draws one
 * import one thing and can never disagree.
 */
export class ItemVersions {
  static readonly fields = versionedFields
  static readonly label = label
  static readonly inlineLimit = inlineLimit
  static readonly asText = asText
  static readonly between = between
  static readonly writeOf = writeOf
  static readonly sent = sent
  static readonly diffLines = diffLines
}
