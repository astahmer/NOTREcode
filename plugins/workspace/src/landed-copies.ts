import { GeneratedPaths } from '@notrecode/runtime-contracts/generated-paths'
import { Effect, Option, Schema } from 'effect'
import type { Jj } from './jj.ts'

/** One revision a landed-copy read asks about: its commit id (a prefix is enough) and its first description line. */
export interface LandedCopyCandidate {
  readonly commitId: string
  readonly subject: string
}

/** One file a revision changed, as jj records it: both rename endpoints and the object ids before and after. */
const ChangedFile = Schema.Struct({
  path: Schema.String,
  source: Schema.String,
  target: Schema.String,
  sourcePath: Schema.String,
})
type ChangedFile = typeof ChangedFile.Type
const ChangedFiles = Schema.fromJsonString(Schema.Array(ChangedFile))
const decodeChangedFiles = Schema.decodeUnknownOption(ChangedFiles)

const jjEscapedQuote = String.fromCharCode(92, 34)
const diffTemplate =
  String.raw`"[" ++ self.diff().files().map(|f| "{§path§:" ++ json(f.path()) ++ ",§source§:§" ++ f.source().normal_value() ++ "§,§target§:§" ++ f.target().normal_value() ++ "§,§sourcePath§:" ++ json(if(f.status() == "renamed" || f.status() == "copied", f.source().path(), "")) ++ "}").join(",") ++ "]"`.replaceAll(
    '§',
    jjEscapedQuote,
  )

const filesOf = (diff: string): ReadonlyArray<ChangedFile> => Option.match(decodeChangedFiles(diff), { onNone: () => [], onSome: files => files })

interface ChangeRow {
  readonly commitId: string
  readonly diff: string
  readonly files: ReadonlyArray<ChangedFile>
}

const rowsOf = (output: string): ReadonlyArray<readonly [commitId: string, rest: string]> =>
  output.split('\n').flatMap(line => {
    const tab = line.indexOf('\t')
    return tab === -1 ? [] : [[line.slice(0, tab), line.slice(tab + 1)] as const]
  })

/**
 * A few hundred changes, or every title of a long history, pass jj's default 64 KB bound many times over, and a cut
 * answer reads as "not a copy": these two reads keep all of it.
 */
const wholeAnswerBytes = 64 * 1024 * 1024

/** What `base` holds: its head commits, and the commits under each first description line. */
export interface BaseTitles {
  readonly heads: ReadonlySet<string>
  readonly commitsByTitle: ReadonlyMap<string, ReadonlyArray<string>>
}

/** Bases whose titles stay in memory: a few repositories open at once. */
const titlesKept = 4

/** Commits one read names: Linux refuses a single argument over 128 KB, and a commit id takes 43 bytes of it. */
const changesPerRead = 1_000

/**
 * Every first description line `base` holds, read again only when a head moved. Every workspace of a repository has the
 * same heads, so they share one entry (keyed by folder, serve held one 1.35 MB copy per workspace the panel opened). One
 * read of all titles costs less than asking jj for a few hundred of them by name.
 */
export const makeBaseTitles = (jj: Jj) => {
  const byHeads = new Map<string, BaseTitles>()

  return Effect.fn('jj base titles')(function* (options: { readonly cwd: string; readonly base: string }) {
    const run = { cwd: options.cwd, ignoreWorkingCopy: true }
    const heads = (yield* jj.text(['log', '--no-graph', '-r', options.base, '-T', String.raw`commit_id ++ "\n"`], run))
      .split('\n')
      .filter(line => line !== '')
      .toSorted()
    const key = heads.join(' ')
    const known = byHeads.get(key)
    if (known !== undefined || heads.length === 0) return known ?? { heads: new Set<string>(), commitsByTitle: new Map() }

    const output = yield* jj.text(
      ['log', '--no-graph', '-r', `::(${heads.join(' | ')})`, '-T', String.raw`commit_id ++ "\t" ++ description.first_line() ++ "\n"`],
      {
        ...run,
        maxOutputBytes: wholeAnswerBytes,
      },
    )
    const commitsByTitle = new Map<string, Array<string>>()
    for (const [commitId, line] of rowsOf(output)) {
      const title = line.trim()
      const commits = commitsByTitle.get(title)
      if (commits === undefined) commitsByTitle.set(title, [commitId])
      else commits.push(commitId)
    }
    const titles: BaseTitles = { heads: new Set(heads), commitsByTitle }
    byHeads.set(key, titles)
    const oldest = byHeads.keys().next()
    if (byHeads.size > titlesKept && oldest.done !== true) byHeads.delete(oldest.value)

    return titles
  })
}

/** A repository-relative path as a jj fileset naming exactly that file, whatever characters it holds. */
const exactFile = (file: string) => `root-file:${JSON.stringify(file)}`

/** The paths a candidate changed in its own source, with a rename's two endpoints, ignoring generated and derived paths. */
const sourcePathsOf = (files: ReadonlyArray<ChangedFile>): ReadonlyArray<string> => {
  const paths = new Set<string>()
  for (const file of files) {
    if (!GeneratedPaths.isGeneratedPath(file.path)) paths.add(file.path)
    if (file.sourcePath !== '' && !GeneratedPaths.isGeneratedPath(file.sourcePath)) paths.add(file.sourcePath)
  }
  return [...paths]
}

/** The candidate's change on `paths`, compared per path by the blobs before and after. */
const changeOnPaths = (files: ReadonlyArray<ChangedFile>, paths: ReadonlySet<string>): string =>
  files
    .filter(file => paths.has(file.path) || (file.sourcePath !== '' && paths.has(file.sourcePath)))
    .map(file => `${file.sourcePath}>${file.path}:${file.source}>${file.target}`)
    .sort()
    .join('\n')

/**
 * The rule Land's count and the History view's Hide landed share: a revision is a copy `base` already holds when a
 * revision of `::base` carries its first description line and the same change on every source path the candidate
 * changed. A rename keeps both endpoints and a deletion its path; generated and derived paths (regenerated files,
 * evidence, captures, screenshots, size budgets) are ignored, and so are paths only the copy changed (a folded
 * regeneration or a copy-only edit). A generated-only candidate requires the whole change to match, never an empty
 * source-path set. A title alone never counts: work that only shares a title stays to land.
 *
 * Commit ids name content, so an answer about a copy and a candidate holds for good: the last `answersKept` of them are
 * remembered, and a base that moved on costs its titles and the changes of the pairs it added.
 */
export const makeLandedCopies = (jj: Jj, titlesOf = makeBaseTitles(jj), answersKept = 10_000) => {
  /** Whether a copy holds a candidate's change, by both commit ids; the least recently asked first. */
  const answers = new Map<string, boolean>()
  const pairKey = (copy: string, candidate: string) => `${copy}>${candidate}`
  const recall = (key: string) => {
    const answer = answers.get(key)
    if (answer === undefined) return undefined
    answers.delete(key)
    answers.set(key, answer)
    return answer
  }
  const remember = (key: string, answer: boolean) => {
    answers.set(key, answer)
    const oldest = answers.keys().next()
    if (answers.size > answersKept && oldest.done !== true) answers.delete(oldest.value)
  }

  const holdsChange = (cwd: string, copy: ChangeRow, candidate: ChangeRow) => {
    if (copy.diff === candidate.diff) return Effect.succeed(true)
    const paths = sourcePathsOf(candidate.files)
    const pathSet = new Set(paths)
    if (paths.length > 0 && changeOnPaths(copy.files, pathSet) === changeOnPaths(candidate.files, pathSet)) return Effect.succeed(true)

    return jj
      .text(['interdiff', '--summary', '--from', copy.commitId, '--to', candidate.commitId, ...paths.map(exactFile)], { cwd, ignoreWorkingCopy: true })
      .pipe(Effect.map(output => output.length === 0))
  }

  /** The commit ids, as given, of the `candidates` that `base` holds as copies; `titles` when the caller just read them. */
  return Effect.fn('jj landed copies')(function* (options: {
    readonly cwd: string
    readonly base: string
    readonly candidates: ReadonlyArray<LandedCopyCandidate>
    readonly titles?: BaseTitles
  }) {
    const candidates = options.candidates.filter(candidate => candidate.subject.trim() !== '')
    const landed = new Set<string>()
    if (candidates.length === 0) return landed
    const titles = options.titles ?? (yield* titlesOf(options))
    const unanswered: Array<{ readonly candidate: string; readonly copies: ReadonlyArray<string> }> = []
    for (const { commitId, subject } of candidates) {
      const pairs = (titles.commitsByTitle.get(subject.trim()) ?? []).map(copy => ({ copy, answer: recall(pairKey(copy, commitId)) }))
      if (pairs.some(pair => pair.answer === true)) landed.add(commitId)
      else {
        const copies = pairs.flatMap(pair => (pair.answer === undefined ? [pair.copy] : []))
        if (copies.length > 0) unanswered.push({ candidate: commitId, copies })
      }
    }
    if (unanswered.length === 0) return landed

    const asked = [...new Set(unanswered.flatMap(({ candidate, copies }) => [candidate, ...copies]))]
    const batches = Array.from({ length: Math.ceil(asked.length / changesPerRead) }, (_, index) =>
      asked.slice(index * changesPerRead, (index + 1) * changesPerRead),
    )
    const outputs = yield* Effect.forEach(batches, batch =>
      jj.text(['log', '--no-graph', '-r', batch.join(' | '), '-T', String.raw`commit_id ++ "\t" ++ ${diffTemplate} ++ "\n"`], {
        cwd: options.cwd,
        ignoreWorkingCopy: true,
        maxOutputBytes: wholeAnswerBytes,
      }),
    )
    const changes = outputs.flatMap(rowsOf).map(([commitId, diff]): ChangeRow => ({ commitId, diff, files: filesOf(diff) }))
    const changeOf = new Map(changes.map(change => [change.commitId, change]))

    yield* Effect.forEach(
      unanswered,
      ({ candidate, copies }) =>
        Effect.gen(function* () {
          const change = changeOf.get(candidate) ?? changes.find(row => row.commitId.startsWith(candidate))
          if (change === undefined) return
          for (const commitId of copies) {
            const copy = changeOf.get(commitId)
            if (copy === undefined) continue
            // A comparison jj could not make says nothing: the candidate stays to land, and the next read asks again.
            const answer = yield* Effect.option(holdsChange(options.cwd, copy, change))
            if (Option.isNone(answer)) continue
            remember(pairKey(commitId, candidate), answer.value)
            if (!answer.value) continue
            landed.add(candidate)
            return
          }
        }),
      { concurrency: 4, discard: true },
    )

    return landed
  })
}
