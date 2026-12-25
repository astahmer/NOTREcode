import { Effect } from 'effect'
import { type Ignored, ignoredNames } from './ignored.ts'
import type { Installed } from './installed.ts'
import type { Tree } from './inputs.ts'
import { type Closure, type KeyView, Passes } from './passes.ts'

/** One look at the checkout: what a key is made from, with the ignored paths its listings hold. */
interface Look extends KeyView {
  readonly ignored: Ignored
}

/** The first line only one of two looks has. */
const firstOnlyInOne = (one: ReadonlyArray<string>, other: ReadonlyArray<string>) => {
  const [before, after] = [new Set(one), new Set(other)]

  return other.find(line => !before.has(line)) ?? one.find(line => !after.has(line))
}

/** The first path another id, or none, stands at. */
const movedPath = (one: Tree, other: Tree) => [...other].find(([path, id]) => one.get(path) !== id)?.[0] ?? [...one.keys()].find(path => !other.has(path))

/** The tracked paths a listing of `folder` speaks of: the names directly in it, or every path below it. */
const trackedNames = (tree: Tree, folder: string, below: boolean) => {
  const prefix = folder === '.' ? '' : `${folder}/`
  const names = [...tree.keys()].filter(path => path.startsWith(prefix))

  return below ? names : names.map(path => `${prefix}${path.slice(prefix.length).split('/', 1).join('')}`)
}

const listingLine = /^(listed|names) (.+) \S+$/u
/** What a line of a key says is at its path: a mode and an id, one digest, or a word. */
const stateOfLine = / (?:\d{6} [0-9a-f]+|(?:file |folder )?[0-9a-f]{64}|missing|present|absent|folder|unreadable)$/u

const namesOf = (look: { readonly tree: Tree; readonly ignored: Ignored; readonly installed: Installed }, folder: string, below: boolean) =>
  Effect.map(ignoredNames({ ignored: look.ignored, installed: look.installed, tree: look.tree, folder, depth: below ? 'below' : 'names' }), ignored => [
    ...trackedNames(look.tree, folder, below),
    ...ignored,
  ])

/**
 * The first input that is not the same in two looks at the checkout, for the note of a pass that was not kept: "an input
 * changed" alone left 22 guards of one gate without a cause (2026-12-25). A listing is one digest in the key, so the name
 * that moved in it is looked for again.
 */
export const movedInput = Effect.fn('cache moved input')(function* (input: {
  readonly file: string
  readonly closure: Closure
  readonly before: Look
  readonly after: Look
}) {
  const { after, before, closure, file } = input
  const [one, other] = yield* Effect.all([Passes.inputsOf({ ...before, file, closure }), Passes.inputsOf({ ...after, file, closure })])
  const line = firstOnlyInOne(one, other)
  // Only the scope is left: what every pass of the checkout hangs on.
  if (line === undefined) return 'the toolchain, the compiler options or the installed packages'
  // The one line without a space is the digest of every tracked file.
  if (!line.includes(' ')) return movedPath(before.tree, after.tree) ?? 'a tracked file'
  const listing = listingLine.exec(line)
  const [, depth, folder] = listing ?? []
  if (folder === undefined) return line.replace(stateOfLine, '')
  const below = depth === 'listed'
  const moved = firstOnlyInOne(yield* namesOf(before, folder, below), yield* namesOf(after, folder, below))

  return moved === undefined ? `the names in ${folder}` : `${moved.replace(stateOfLine, '')}, in its listing of ${folder}`
})
