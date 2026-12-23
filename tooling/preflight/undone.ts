/**
 * What a line would undo on main: the files it deletes, and the files it puts back to a version main had lately. A line
 * restacked by hand can hold the right parent and an old tree, which git merges without a conflict and which reverts
 * what landed in between (2026-12-23). Either can be meant, so these are notices, never reds.
 *
 * A file that is both stale and edited by the line is not named; the rest of an old tree is.
 */

interface Undone {
  readonly deleted: ReadonlyArray<string>
  /** Each file that goes back, with the subjects of the commits that undoes, newest first. */
  readonly back: ReadonlyArray<{ readonly path: string; readonly undoes: ReadonlyArray<string> }>
}

const noBlob = /^0+$/u

/** One `--raw --no-abbrev` row: the blob before, the blob after and the path. */
const rowOf = (line: string) => {
  const [facts = '', path] = line.split('\t')
  const [, , before = '', after = ''] = facts.split(' ')
  return !line.startsWith(':') || path === undefined ? undefined : { path, before, after }
}

/** The `git diff` of main against the merged tree. */
const diffArgs = (input: { readonly main: string; readonly tree: string }): ReadonlyArray<string> => [
  '-c',
  'core.quotePath=false',
  'diff',
  '--raw',
  '--no-renames',
  '--no-abbrev',
  input.main,
  input.tree,
]

/** The `git log` of what main gained in the two days before its tip. */
const logArgs = (input: { readonly main: string; readonly tipSeconds: number }): ReadonlyArray<string> => [
  '-c',
  'core.quotePath=false',
  'log',
  `--since=${input.tipSeconds - 2 * 24 * 60 * 60}`,
  '--raw',
  '--no-renames',
  '--no-abbrev',
  '--format=commit %s',
  input.main,
]

const undoneOf = (input: { readonly diff: string; readonly log: string }): Undone => {
  const history = new Map<string, Array<{ readonly before: string; readonly subject: string }>>()
  let subject = ''
  for (const line of input.log.split('\n')) {
    if (line.startsWith('commit ')) subject = line.slice('commit '.length)
    const row = rowOf(line)
    if (row !== undefined) history.set(row.path, [...(history.get(row.path) ?? []), { before: row.before, subject }])
  }
  const rows = input.diff.split('\n').flatMap(line => rowOf(line) ?? [])

  return {
    deleted: rows.filter(row => noBlob.test(row.after)).map(row => row.path),
    back: rows.flatMap(row => {
      if (noBlob.test(row.after)) return []
      const moves = history.get(row.path) ?? []
      const at = moves.findIndex(move => move.before === row.after)
      return at === -1 ? [] : [{ path: row.path, undoes: moves.slice(0, at + 1).map(move => move.subject) }]
    }),
  }
}

/** One `notice: ` line per kind and undone commit; nothing for a line that undoes nothing. */
const noticesOf = (undone: Undone): ReadonlyArray<string> => {
  const files = (paths: ReadonlyArray<string>) => `${paths.length} ${paths.length === 1 ? 'file' : 'files'}`
  const bySubjects = new Map<string, Array<string>>()
  for (const { path, undoes } of undone.back) {
    const key = undoes.map(each => `"${each}"`).join(', ')
    bySubjects.set(key, [...(bySubjects.get(key) ?? []), path])
  }
  return [
    ...(undone.deleted.length === 0 ? [] : [`notice: the line deletes ${files(undone.deleted)}: ${undone.deleted.join(', ')}`]),
    ...[...bySubjects].map(([subjects, paths]) => `notice: the line undoes ${subjects} in ${files(paths)}: ${paths.join(', ')}`),
  ]
}

export const LineUndoes = { diffArgs, logArgs, of: undoneOf, notices: noticesOf }
