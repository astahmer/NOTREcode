import { Schema } from 'effect'
import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { TextKit } from '@notrecode/runtime-contracts/text'

const DiffLine = Schema.Struct({
  kind: Schema.Literals(['context', 'add', 'delete']),
  text: Schema.String,
  oldLine: Schema.NullOr(Schema.Int),
  newLine: Schema.NullOr(Schema.Int),
})

const DiffHunk = Schema.Struct({
  header: Schema.String,
  lines: Schema.Array(DiffLine),
})

const DiffFile = Schema.Struct({
  path: Schema.String,
  oldPath: Schema.NullOr(Schema.String),
  status: Schema.Literals(['added', 'modified', 'deleted', 'renamed']),
  additions: Schema.Int,
  deletions: Schema.Int,
  binary: Schema.Boolean,
  hunks: Schema.Array(DiffHunk),
})

const ThreadDiff = Schema.Struct({
  threadId: Schema.String,
  base: Schema.String,
  source: Schema.Literals(['jj', 'none']),
  files: Schema.Array(DiffFile),
  stats: Schema.Struct({ files: Schema.Int, additions: Schema.Int, deletions: Schema.Int, binary: Schema.Int }),
  repos: Schema.Array(Schema.Struct({ name: Schema.String, base: Schema.String })),
  truncated: Schema.Boolean,
  note: Schema.NullOr(Schema.String),
})

const RowKey = Schema.Struct({ threadId: Schema.String })

const threadOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).threadId

/** The letter a diff reader scans for first: what happened to the file. */
const letter = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } as const

const directoryOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.')

/** The lines of one file as a unified patch: its two paths, then each hunk with its sign kept. */
const filePatch = (file: Schema.Schema.Type<typeof DiffFile>) => [
  `--- a/${file.oldPath ?? file.path}`,
  `+++ b/${file.path}`,
  ...file.hunks.flatMap(hunk => [hunk.header, ...hunk.lines.map(line => `${line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '}${line.text}`)]),
]

/** The base a clean workspace matches, as the short form the read prints. */
const baseOf = (base: string) => (base === '' ? '' : ` ${base.slice(0, 12)}`)

/** The command that reads this thread's change set with a bound of its own: the CLI's own spelling of the same read. */
const readWhole = (threadId: string) => `\`notre threads changes ${threadId} --max-bytes <bytes>\``

/**
 * Why an empty change set has no file, as the row says it: a workspace matching its base, or a patch bound that dropped
 * the first file whole. The row's label states the fact, so the detail carries the next step, which is what a narrow
 * terminal keeps.
 */
const emptyRow = (diff: Schema.Schema.Type<typeof ThreadDiff>) =>
  diff.truncated ? `${readWhole(diff.threadId)} reads it, with a larger bound` : `the workspace matches its base${baseOf(diff.base)}`

/** The same fact as the `d` read prints it: the reason, the way to read the change set anyway, and the base it was read at. */
const emptyRead = (diff: Schema.Schema.Type<typeof ThreadDiff>) =>
  diff.truncated
    ? [
        'the patch was omitted: not one whole file fits the byte bound',
        `${readWhole(diff.threadId)} reads it, with a larger bound`,
        ...(diff.base === '' ? [] : [`base ${diff.base.slice(0, 12)}`]),
      ]
    : [`no changed files: the workspace matches its base${baseOf(diff.base)}`]

/** A thread's whole change set: the totals, then every file's patch. */
const diffText = (output: Schema.Json): string => {
  const diff = ScreenSpecs.decode(ThreadDiff, output)
  if (diff.source === 'none') return ['no workspace', ...(diff.note === null ? [] : [diff.note])].join('\n')
  // No file to count: `0 files, +0 −0` would leave the truncation that emptied it unsaid.
  if (diff.files.length === 0) return emptyRead(diff).join('\n')
  const lines = [
    `${TextKit.plural({ count: diff.stats.files, one: 'file' })}, +${diff.stats.additions} −${diff.stats.deletions}${diff.stats.binary === 0 ? '' : ` · ${diff.stats.binary} binary`}${diff.truncated ? ' · truncated' : ''}`,
    ...(diff.base === '' ? [] : [`base ${diff.base.slice(0, 12)}`]),
    '',
    ...diff.files.flatMap(filePatch),
  ]
  return lines.join('\n')
}

/** Every changed file of the thread's workspace, grouped by directory; `d` opens the whole change set in the pager. */
const reviewScreen: ScreenSpec = {
  id: 'review',
  title: 'Changes',
  slash: 'review',
  load: { operation: 'reviews.threadDiff', input: context => ({ threadId: context.thread ?? '' }) },
  rows: output => {
    const diff = ScreenSpecs.decode(ThreadDiff, output)
    if (diff.source === 'none') return [{ key: 'none', label: 'no workspace', detail: diff.note ?? '', section: 'thread', data: { threadId: diff.threadId } }]
    // An empty change set is a fact of its own, not the list's generic `nothing yet`: the workspace matches its base, or the
    // patch bound dropped every file. `d` stays on both rows and reads the same fact again.
    if (diff.files.length === 0)
      return [
        {
          key: diff.truncated ? 'omitted' : 'unchanged',
          label: diff.truncated ? '○ patch omitted' : '○ no changed files',
          detail: emptyRow(diff),
          section: 'thread',
          data: { threadId: diff.threadId },
        },
      ]
    return diff.files.map(file => ({
      key: file.path,
      label: `${letter[file.status]} ${file.path}`,
      detail: [`+${file.additions} −${file.deletions}`, ...(file.binary ? ['binary'] : []), ...(file.oldPath === null ? [] : [`from ${file.oldPath}`])].join(
        ' · ',
      ),
      section: directoryOf(file.path),
      data: { threadId: diff.threadId },
    }))
  },
  actions: [
    {
      key: 'd',
      label: 'Changes',
      operation: 'reviews.threadDiff',
      input: row => ({ threadId: threadOf(row) }),
      confirm: false,
      after: 'result',
      format: diffText,
      patch: true,
    },
  ],
}

export default reviewScreen
