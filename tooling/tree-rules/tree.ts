import { Array, Effect, FileSystem, Path } from 'effect'
import { Tree } from '../composition/tree.ts'
import type { TreeFile, TreeRule } from './rule.ts'
import { diskFloor, watchTail } from './rules/calls.ts'
import { clickable } from './rules/clickable.ts'
import {
  appLiterals,
  builtinIds,
  commentBlocks,
  coreExposure,
  directPictures,
  frameSources,
  operationIds,
  packageLiterals,
  pluginIds,
  systemBoots,
} from './rules/composition.ts'
import { copy } from './rules/copy.ts'
import { followedWatches } from './rules/followed-watches.ts'
import { glyphs, maskNames } from './rules/glyphs.ts'
import { godPlugins } from './rules/god-plugins.ts'
import { oneHighlighter } from './rules/highlighter.ts'
import { errorHints, handEdits } from './rules/hints.ts'
import { edges, imports } from './rules/imports.ts'
import { islandParams } from './rules/island-params.ts'
import { migrations } from './rules/migrations.ts'
import { nodeImports } from './rules/node-imports.ts'
import { notices } from './rules/notices.ts'
import { oldProductName } from './rules/old-product-name.ts'
import { ownerNames } from './rules/owner-names.ts'
import { pathClimbs } from './rules/path-climbs.ts'
import { conflictMarkers, jjSpawns, shellPolls } from './rules/scripts.ts'
import { scrollWrites } from './rules/scroll-writes.ts'
import { pagePolls } from './rules/page-polls.ts'
import { serveOwner } from './rules/serve-owner.ts'
import { askingGuards } from './rules/asking-guards.ts'
import { setupLoops } from './rules/setup-loops.ts'
import { signalWatches } from './rules/signal-watches.ts'
import { hoverRules, paneRecipes } from './rules/styles.ts'
import { threadReads } from './rules/thread-reads.ts'
import { readMarks } from './rules/read-marks.ts'
import { urlState } from './rules/url-state.ts'
import { cssBindings, labels, nativeTitles } from './rules/web.ts'

const rules: ReadonlyArray<TreeRule> = [
  appLiterals,
  commentBlocks,
  coreExposure,
  directPictures,
  frameSources,
  operationIds,
  packageLiterals,
  pluginIds,
  builtinIds,
  systemBoots,
  errorHints,
  handEdits,
  edges,
  followedWatches,
  imports,
  islandParams,
  cssBindings,
  labels,
  nativeTitles,
  glyphs,
  godPlugins,
  maskNames,
  hoverRules,
  migrations,
  notices,
  oldProductName,
  ownerNames,
  pagePolls,
  paneRecipes,
  readMarks,
  scrollWrites,
  pathClimbs,
  serveOwner,
  askingGuards,
  setupLoops,
  urlState,
  clickable,
  conflictMarkers,
  copy,
  diskFloor,
  jjSpawns,
  nodeImports,
  oneHighlighter,
  shellPolls,
  signalWatches,
  threadReads,
  watchTail,
]

/**
 * The dot directories that hold run-time state, by name or by path. The list is closed on purpose: a dot directory
 * somebody adds to the repository is read until it is named here, never silently missed.
 */
const runtimeState: ReadonlySet<string> = new Set([
  '.git',
  '.jj',
  '.tmp',
  '.tmp-land-merge',
  '.runtime',
  '.turbo',
  '.alchemy',
  '.cache',
  '.notrecode/burst',
  '.notrecode/preflight',
])

const hidden = (directory: string) => !runtimeState.has(directory) && !runtimeState.has(directory.slice(directory.lastIndexOf('/') + 1))

/** How many files' texts are held at once: a rule keeps a fact, never the text. */
const batch = 512

/** The tree one run read: every rule's facts, by path. */
export interface TreeReading {
  /** Every file read, sorted. One that disappeared between the listing and its read is no longer part of the tree, so it is not here. */
  readonly files: ReadonlyArray<string>
  /** The files that could not be read and the directories that could not be listed: no rule judged them, so `reach` refuses each one. */
  readonly unreadable: ReadonlyArray<string>
  /** The files one rule reads, sorted: a scan that read nothing would pass whatever the tree holds. */
  readonly readBy: (rule: Pick<TreeRule, 'reads'>) => ReadonlyArray<string>
  /** One rule's facts by path, in path order. */
  readonly factsOf: <Fact>(rule: TreeRule<Fact>) => ReadonlyMap<string, Fact>
}

/**
 * Reads the tree under `root` once and hands each file to every rule that reads it: one walk, one read and one parse per
 * file (`parse.ts`), where each guard used to do its own. Nothing is kept between runs or between test files: Vitest's
 * record of what a test read is what decides whether its verdict may be reused, and a remembered reading would hide it.
 */
const read = Effect.fn('tree rules read')(function* (root: string, only: ReadonlyArray<TreeRule> = rules) {
  const keep = (path: string) => only.some(rule => rule.reads(path))
  const unreadable: globalThis.Array<string> = []
  const unlisted = (directory: string) => void unreadable.push(directory)
  const listed = yield* Tree.files({ root, directory: '', keep, hidden, unlisted })
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const gone = new Set<string>()
  const facts = new Map(only.map(rule => [rule.id, new Map<string, unknown>()]))
  const judge = (file: TreeFile) => {
    for (const rule of only) {
      if (!rule.reads(file.path)) continue
      const fact = rule.scan(file)
      if (fact !== undefined) facts.get(rule.id)?.set(file.path, fact)
    }
  }
  for (const names of Array.chunksOf(listed, batch)) {
    const texts = yield* Effect.forEach(names, name => Effect.result(fs.readFileString(path.join(root, name))), { concurrency: 16 })
    for (const [index, name] of names.entries()) {
      const text = texts[index]
      if (text?._tag === 'Success') judge({ path: name, text: text.success })
      else if (text?.failure.reason._tag === 'NotFound') gone.add(name)
      else unreadable.push(name)
    }
  }
  const files = listed.filter(name => !gone.has(name))

  const reading: TreeReading = {
    files,
    unreadable: unreadable.toSorted(),
    readBy: rule => files.filter(rule.reads),
    factsOf: <Fact>(rule: TreeRule<Fact>) => {
      const found = facts.get(rule.id)
      if (found === undefined) throw new Error(`the tree was read without the rule ${rule.id}`)
      // SAFETY: a map is filled only by the `scan` of the rule its id names, and ids are unique.
      return found as ReadonlyMap<string, Fact>
    },
  }
  return reading
})

/** The rules over the tree, and the one pass that reads it for all of them. */
export class TreeRules {
  static readonly all = rules
  static readonly read = read
}
