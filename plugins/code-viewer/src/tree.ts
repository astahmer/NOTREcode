/**
 * The file tree beside the code, as GitHub's "Files changed" and VS Code's explorer draw it: folders first, then files,
 * each sorted by name; a folder whose only child is one folder is drawn as one row (`src/ui`), and every folder row
 * counts the files under it. The rows are flat, depth-tagged, so the view draws them without recursion and a folded
 * folder hides its rows.
 */

export interface TreeRow {
  readonly kind: 'dir' | 'file'
  /** The full path: a folder's without the trailing `/`. */
  readonly path: string
  /** What the row reads: a file's name, a folder's name or compacted chain (`src/ui`). */
  readonly name: string
  readonly depth: number
  /** Files under a folder; 1 for a file. */
  readonly count: number
}

interface Folder {
  readonly dirs: Map<string, Folder>
  readonly files: Array<string>
}

const folder = (): Folder => ({ dirs: new Map(), files: [] })

const countOf = (node: Folder): number => node.files.length + [...node.dirs.values()].reduce((sum, dir) => sum + countOf(dir), 0)

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The rows of a tree over `paths`; the folders in `folded` show their row but not what is under it. */
export const treeRows = (paths: ReadonlyArray<string>, folded: ReadonlyArray<string> = []): ReadonlyArray<TreeRow> => {
  const root = folder()
  for (const path of paths) {
    const parts = path.split('/')
    const name = parts.pop() ?? path
    let at = root
    for (const part of parts) {
      const next = at.dirs.get(part) ?? folder()
      at.dirs.set(part, next)
      at = next
    }
    at.files.push(name)
  }
  const hidden = new Set(folded)
  const rows: Array<TreeRow> = []
  const walk = (node: Folder, prefix: string, depth: number) => {
    for (const [first, start] of [...node.dirs.entries()].sort(([a], [b]) => byName(a, b))) {
      let name = first
      let dir = start
      // A chain of folders holding only the next folder reads as one row.
      while (dir.files.length === 0 && dir.dirs.size === 1) {
        const [only] = [...dir.dirs.entries()]
        if (only === undefined) break
        name = `${name}/${only[0]}`
        dir = only[1]
      }
      const path = prefix === '' ? name : `${prefix}/${name}`
      rows.push({ kind: 'dir', path, name, depth, count: countOf(dir) })
      if (!hidden.has(path)) walk(dir, path, depth + 1)
    }
    for (const name of [...node.files].sort(byName)) rows.push({ kind: 'file', path: prefix === '' ? name : `${prefix}/${name}`, name, depth, count: 1 })
  }
  walk(root, '', 0)
  return rows
}

/** The files in tree order: what `j` and `k` step through, so the keys follow what the eye reads. */
export const treeOrder = (paths: ReadonlyArray<string>): ReadonlyArray<string> => treeRows(paths).flatMap(row => (row.kind === 'file' ? [row.path] : []))
