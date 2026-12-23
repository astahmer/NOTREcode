import { treeRule } from '../rule.ts'

/** One path a file writes that climbs out of its directory twice or more, resolved to a repository-relative target. */
export interface PathClimb {
  /** Repository-relative, with no trailing slash; `''` is the repository root. */
  readonly target: string
}

/** `plugins/runs` for `plugins/runs/test/x.ts`. */
export const ownDirectory = (path: string): string => path.split('/').slice(0, 2).join('/')

/** `'../../x'` in one string, and `'..', '..', 'x'` as the arguments of a path join. */
const inOneString = /(['"`])(\.\.(?:\/\.\.)*(?:\/[^'"`\n$]*)?)(?:\1|\$)/gu
const inArguments = /(?:(['"])\.\.(?:\/\.\.)*\/?\1\s*,\s*)+(?:(['"])([^'"\n]*)\2)?/gu

/** A path resolved against the file's directory, or nothing when it climbs above the repository. */
const resolve = (from: string, climb: string): string | undefined => {
  const base = from.split('/').slice(0, -1)
  for (const segment of climb.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') base.push(segment)
    else if (base.pop() === undefined) return undefined
  }
  return base.join('/')
}

/**
 * Every written path that leaves the file's plugin: a relative import, a `new URL('../../../', import.meta.url)` and a
 * `path.join(import.meta.dirname, '..', '..', '..')` alike. Read from the text, because each is a string whatever calls it.
 */
const climbsIn = (file: { readonly path: string; readonly text: string }): ReadonlyArray<PathClimb> => {
  if (!file.text.includes('..')) return []
  const own = ownDirectory(file.path)
  const written = [
    ...[...file.text.matchAll(inOneString)].map(match => match[2] ?? ''),
    ...[...file.text.matchAll(inArguments)].map(match => [...match[0].matchAll(/['"]([^'"\n]*)['"]/gu)].map(part => part[1] ?? '').join('/')),
  ]
  const targets = written.flatMap(climb => resolve(file.path, climb) ?? [])
  return [...new Set(targets)].filter(target => target !== own && !target.startsWith(`${own}/`)).map(target => ({ target }))
}

export const pathClimbs = treeRule({
  id: 'path-climbs',
  reads: path => /^plugins\/[^/]+\/.*\.tsx?$/u.test(path) && !path.endsWith('.d.ts'),
  scan: file => {
    const found = climbsIn(file)
    return found.length === 0 ? undefined : found
  },
})

export class PathClimbs {
  static readonly of = climbsIn
}
