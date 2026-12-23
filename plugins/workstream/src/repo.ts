import { GitRemote } from '@notrecode/runtime-contracts/git-remote'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { WorkstreamFailure } from './contracts.ts'
import type { LandedRevision } from './recap.ts'

/**
 * What the workstream plugin reads from a jj repository: the markdown under the work roots, at a revision or in the
 * working copy, and the descriptions of landed revisions. `vcs.log` and `vcs.show` give first lines and changed paths,
 * not whole descriptions of many revisions nor file contents at a revision, so this reads jj itself, read-only.
 */

const fieldSeparator = '\u001f'
const recordSeparator = '\u001e'

const jj = (input: { readonly root: string; readonly args: ReadonlyArray<string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make('jj', ['--no-pager', '--color=never', '--ignore-working-copy', ...input.args], {
          cwd: input.root,
          stdin: 'ignore',
          forceKillAfter: '1 second',
        }),
      )
      // Drain both pipes before the exit code: a full pipe would block the child.
      const [stdout, stderr] = yield* Effect.all(
        [Stream.decodeText(handle.stdout).pipe(Stream.mkString), Stream.decodeText(handle.stderr).pipe(Stream.mkString)],
        {
          concurrency: 2,
        },
      )
      const exitCode = Number(yield* handle.exitCode)
      if (exitCode !== 0)
        return yield* new WorkstreamFailure({
          message: `jj ${input.args[0] ?? ''} failed: ${stderr.trim().split('\n')[0] ?? ''}`,
          hint: hintFor(input.root),
        })

      return stdout
    }),
  ).pipe(
    Effect.catchTag('PlatformError', error => Effect.fail(new WorkstreamFailure({ message: `jj could not run: ${error.message}`, hint: hintFor(input.root) }))),
    Effect.withSpan('workstream jj', { attributes: { command: input.args[0] ?? '' } }),
  )

const hintFor = (root: string) => `Check that \`jj\` is installed and that ${root} is inside a jj repository (\`jj root\`), or pass --root <repository>.`

/**
 * A bare date or date-time (`2026-12-19`, `2026-12-20T00:50:00Z`, `2026-12-20 00:50:00`), which `jj` does not take as a
 * revision: a recap asked for a day works, and the same text is what `committer_date`'s `before:` takes.
 */
const datePattern = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u

/** A revset string, quotes and backslashes escaped: `:` or `..` inside it stays text and is never an operator. */
const quoteRevset = (text: string) => `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

/** `trunk()`, the default tip's own name: an alias, which quoting would turn into a revision nobody has. */
const trunk = 'trunk()'

/**
 * A name a bookmark, tag, commit or change id can have, and `..` left out because it is an operator, not a name. jj
 * looks one up as a symbol: `main`, `cli-v0.1.0`, `docs/notes`, `main@origin`, `main@` (that workspace's working copy).
 */
const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u
const isName = (text: string) => namePattern.test(text) && !text.includes('..')

/**
 * One tip as revset text. A bare date becomes the commits before it (`committer_date(before:"…")`), since jj has no
 * revision by that name; `tipsOf` keeps the last one on the line. `@` and the `trunk()` alias go through as they are,
 * because quoting erases them. `name@remote` and `name@` quote only the name: jj resolves `"main"@origin` and refuses
 * `"main@origin"`, whose `@origin` it then reads as text. Anything else is a symbol quoted whole, so its text is a name and never an expression.
 */
const revsetOf = (input: { readonly revision: string }): string | WorkstreamFailure => {
  const revision = input.revision.trim()
  const refusal = (message: string) =>
    new WorkstreamFailure({
      message,
      hint: 'Pass a revision, a tag or an ISO date (`notre workstream recap --from 2026-12-19`).',
    })
  if (revision === '') return refusal('the window start is empty')
  if (revision.includes('\n')) return refusal('the window start holds a line break')
  if (datePattern.test(revision)) return `committer_date(before:${quoteRevset(revision)})`
  if (revision === '@' || revision === trunk) return revision
  const at = revision.indexOf('@')
  if (at > 0) {
    const name = revision.slice(0, at)
    const tail = revision.slice(at + 1)
    if (isName(name) && (tail === '' || isName(tail))) return `${quoteRevset(name)}@${tail}`
  }

  return quoteRevset(revision)
}

const isMarkdownUnder = (roots: ReadonlyArray<string>) => (path: string) =>
  path.endsWith('.md') && roots.some(root => path === root || path.startsWith(`${root}/`))

/** The markdown files under `roots` at a revision, sorted by path. */
const filesAt = Effect.fn('workstream files read')(function* (input: {
  readonly root: string
  readonly revision: string
  readonly roots: ReadonlyArray<string>
}) {
  const listed = yield* jj({ root: input.root, args: ['file', 'list', '-r', input.revision, ...input.roots.map(each => `root:${JSON.stringify(each)}`)] })
  const paths = listed.split('\n').filter(isMarkdownUnder(input.roots)).sort()
  return yield* Effect.forEach(
    paths,
    path => Effect.map(jj({ root: input.root, args: ['file', 'show', '-r', input.revision, `root-file:${JSON.stringify(path)}`] }), text => ({ path, text })),
    {
      concurrency: 4,
    },
  )
})

/** The markdown files under `roots` as the working copy holds them, sorted by path (what `plans:check` reads). */
const workingFiles = Effect.fn('workstream working files read')(
  function* (input: { readonly root: string; readonly roots: ReadonlyArray<string> }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found: Array<string> = []
    for (const each of input.roots) {
      const directory = path.join(input.root, each)
      if (!(yield* fs.exists(directory))) continue
      for (const entry of yield* fs.readDirectory(directory, { recursive: true })) {
        const relative = path.join(each, entry).split(path.sep).join('/')
        if (relative.endsWith('.md')) found.push(relative)
      }
    }

    // Side by side: on a busy server each read waits for its turn, and a hundred turns one after another are seconds.
    return yield* Effect.forEach(found.sort(), relative => Effect.map(fs.readFileString(path.join(input.root, relative)), text => ({ path: relative, text })), {
      concurrency: 16,
    })
  },
  (effect, input) =>
    Effect.mapError(effect, error => new WorkstreamFailure({ message: `the work files could not be read: ${error.message}`, hint: hintFor(input.root) })),
)

const revisionsOf = (output: string, window: ReadonlySet<string>): ReadonlyArray<LandedRevision> =>
  output
    .split(recordSeparator)
    .filter(record => record.trim().length > 0)
    .map(record => {
      const [change = '', commit = '', ...description] = record.replace(/^\n/u, '').split(fieldSeparator)
      return { change, commit, description: description.join(fieldSeparator), inWindow: window.has(commit) }
    })

const template = `change_id ++ "\\x1f" ++ commit_id ++ "\\x1f" ++ description ++ "\\x1e"`

/**
 * The revisions a recap folds, oldest first: every revision reachable from `to` that carries a link or a revert line,
 * plus every revision in `from..to` (the window, where an unlinked one is reported unattributed). Both tips are commits
 * `tipsOf` resolved; each is still quoted, so no text reaches the revset as an expression.
 */
const history = Effect.fn('workstream history read')(function* (input: { readonly root: string; readonly from: string; readonly to: string }) {
  const from = revsetOf({ revision: input.from })
  const to = revsetOf({ revision: input.to })
  if (from instanceof WorkstreamFailure) return yield* from
  if (to instanceof WorkstreamFailure) return yield* to
  const ancestor = yield* jj({ root: input.root, args: ['log', '--no-graph', '-r', `${from} & ::(${to})`, '-T', 'commit_id ++ "\\n"'] })
  if (ancestor.trim().length === 0)
    return yield* new WorkstreamFailure({
      message: `${input.from} is not an ancestor of ${input.to}`,
      hint: 'Pass a `from` revision on the line of `to` (an older tag, main commit or ISO date).',
    })
  const windowed = yield* jj({ root: input.root, args: ['log', '--no-graph', '-r', `(${from})..(${to})`, '-T', 'commit_id ++ "\\n"'] })
  const window = new Set(windowed.split('\n').filter(line => line.length > 0))
  const linked = `(::(${to}) & (description(substring:"Work-") | description(substring:"This reverts commit"))) | ((${from})..(${to}))`
  const output = yield* jj({ root: input.root, args: ['log', '--no-graph', '--reversed', '-r', linked, '-T', template] })

  return revisionsOf(output, window)
})

/** The descriptions of the revisions between `base` and the working copy: what a landing would add. */
const pending = (input: { readonly root: string; readonly revset: string }) =>
  Effect.map(jj({ root: input.root, args: ['log', '--no-graph', '--reversed', '-r', input.revset, '-T', template] }), output =>
    revisionsOf(output, new Set()).map(each => ({ commit: each.commit, description: each.description })),
  )

/**
 * The commits a revset names, with their committer time: a tip is then picked by time rather than by jj's own log order,
 * which is not a promise about a set of roots.
 */
const namedCommits = (input: { readonly root: string; readonly revset: string }) =>
  Effect.map(
    jj({
      root: input.root,
      args: ['log', '--no-graph', '-r', input.revset, '-T', `commit_id ++ "${fieldSeparator}" ++ committer.timestamp().format("%s") ++ "${recordSeparator}"`],
    }),
    output =>
      output
        .split(recordSeparator)
        .map(record => record.replace(/^\n/u, '').trim())
        .filter(record => record.length > 0)
        .map(record => {
          const [commit = '', seconds = '0'] = record.split(fieldSeparator)
          return { commit, seconds: Number(seconds) }
        }),
  )

interface NamedCommit {
  readonly commit: string
  readonly seconds: number
}

/** The commit with the greatest or the least committer time, so which tip a set answers does not rest on log order. */
const newestOf = (commits: ReadonlyArray<NamedCommit>) =>
  commits.reduce<NamedCommit | undefined>((best, each) => (best === undefined || each.seconds > best.seconds ? each : best), undefined)
const oldestOf = (commits: ReadonlyArray<NamedCommit>) =>
  commits.reduce<NamedCommit | undefined>((best, each) => (best === undefined || each.seconds < best.seconds ? each : best), undefined)

/**
 * The two tips as commits: what a recap or a sync reads its window between, so a stored recap says exactly which tips it
 * read. A date names the last commit landed before it on a line: `trunk()`'s for `to`, `to`'s for `from`. The window
 * `from..to` then holds every commit landed after the date, and never starts at the working copy, at a commit of another
 * head or at the root commit.
 */
const tipsOf = Effect.fn('workstream tips read')(function* (input: { readonly root: string; readonly from: string; readonly to: string }) {
  const from = revsetOf({ revision: input.from })
  const to = revsetOf({ revision: input.to })
  if (from instanceof WorkstreamFailure) return yield* from
  if (to instanceof WorkstreamFailure) return yield* to
  const onLine = (tip: { readonly revision: string; readonly revset: string; readonly line: string }) =>
    datePattern.test(tip.revision.trim()) ? `${tip.revset} & ::${tip.line} & ~root()` : tip.revset
  const head = newestOf(yield* namedCommits({ root: input.root, revset: onLine({ revision: input.to, revset: to, line: trunk }) }))
  if (head === undefined)
    return yield* new WorkstreamFailure({
      message: datePattern.test(input.to.trim()) ? `no commit of trunk() landed before ${input.to.trim()}` : `nothing matches ${input.to.trim()}`,
      hint: 'Pass a revision, a tag or an ISO date (`notre workstream recap --from 2026-12-19`).',
    })
  const starts = yield* namedCommits({ root: input.root, revset: onLine({ revision: input.from, revset: from, line: quoteRevset(head.commit) }) })
  const start = datePattern.test(input.from.trim()) ? newestOf(starts) : oldestOf(starts)
  if (start === undefined)
    return yield* new WorkstreamFailure({
      message: `no commit of ${input.to.trim()} landed before ${input.from.trim()}`,
      hint: 'Pass a later ISO date, or a revision on the line of `to` (an older tag or main commit).',
    })

  return { from: start.commit, to: head.commit }
})

/**
 * Which of these revisions are ancestors of `trunk()`: the proof a `landed` ask claims. A rebased or reverted commit
 * drops out, so the next check says so instead of trusting the line.
 */
const ancestors = Effect.fn('workstream ancestors read')(function* (input: { readonly root: string; readonly revisions: ReadonlyArray<string> }) {
  const revisions = [...new Set(input.revisions)]
  if (revisions.length === 0) return new Set<string>()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const present = yield* fs
    .exists(path.join(input.root, '.jj'))
    .pipe(Effect.mapError(error => new WorkstreamFailure({ message: `the repository could not be read: ${error.message}`, hint: hintFor(input.root) })))
  if (!present) return new Set<string>()
  const output = yield* jj({
    root: input.root,
    args: ['log', '--no-graph', '-r', `::trunk() & (${revisions.join(' | ')})`, '-T', 'commit_id ++ "\\n"'],
  })

  const commits = output.split('\n').filter(line => line.length > 0)
  return new Set(revisions.filter(rev => commits.some(commit => commit.startsWith(rev))))
})

/** The commit time of each revision, in ms: what makes an ask's `built` or `landed` age measurable. */
const commitTimes = Effect.fn('workstream commit times read')(function* (input: { readonly root: string; readonly revisions: ReadonlyArray<string> }) {
  const revisions = [...new Set(input.revisions)]
  if (revisions.length === 0) return []
  const output = yield* jj({
    root: input.root,
    args: ['log', '--no-graph', '-r', `(${revisions.join(' | ')})`, '-T', `commit_id ++ "\\x1f" ++ committer.timestamp().format("%s") ++ "\\x1e"`],
  })

  return output
    .split(recordSeparator)
    .filter(record => record.trim().length > 0)
    .flatMap(record => {
      const [commit = '', seconds = ''] = record.split(fieldSeparator)
      const full = revisions.find(rev => commit.startsWith(rev))
      return full === undefined ? [] : [{ id: full, at: Number(seconds) * 1000 }]
    })
})

/**
 * The folder whose working copy holds the repository's work files: a secondary jj workspace (`.jj/repo` is a file naming
 * the store) resolves to the workspace that owns the store, so many thread workspaces of one repository read as one
 * project. A folder without `.jj` stays itself and `jj` is null.
 */
const canonicalRoot = Effect.fn('workstream root canonical')(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const pointer = path.join(root, '.jj', 'repo')
    if (!(yield* fs.exists(pointer))) return { root, jj: false }
    if ((yield* fs.stat(pointer)).type === 'Directory') return { root, jj: true }
    const store = path.resolve(path.join(root, '.jj'), (yield* fs.readFileString(pointer)).trim())

    return { root: path.dirname(path.dirname(store)), jj: true }
  },
  (effect, root) =>
    Effect.mapError(effect, error => new WorkstreamFailure({ message: `the repository could not be read: ${error.message}`, hint: hintFor(root) })),
)

/**
 * The repository a project publishes to, as its remote names it (`owner/name`): `origin`, else the first remote. Read
 * from git's own `config` file, so naming a project runs no process; null when there is none to read.
 */
const repositoryOf = Effect.fn('workstream repository name read')(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // An added workspace's `.jj/repo` is a file holding the path of the one it shares.
    const own = path.join(root, '.jj', 'repo')
    const shared = Option.getOrUndefined(yield* Effect.option(fs.readFileString(own)))
    const store = path.join(shared === undefined ? own : path.resolve(root, '.jj', shared.trim()), 'store')
    const target = path.join(store, 'git_target')
    const git = (yield* fs.exists(target)) ? path.resolve(store, (yield* fs.readFileString(target)).trim()) : path.join(root, '.git')
    const remotes = GitRemote.inConfig(yield* fs.readFileString(path.join(git, 'config')))
    const remote = remotes.find(each => each.name === 'origin') ?? remotes[0]

    return remote === undefined ? null : (GitRemote.parse(remote.url)?.path ?? null)
  },
  effect => Effect.map(Effect.option(effect), Option.getOrNull),
)

/**
 * Every revision the board stages from, in one `jj log`: commits on trunk naming work, commits off trunk naming work
 * (built, not landed), the window's landed commits with a `Changelog:` line, and the asks' `rev:` commits that exist.
 */
/** The template and parser of one board revision row: every board read prints and reads the same fields. */
const boardRevisionTemplate = `change_id ++ "\\x1f" ++ commit_id ++ "\\x1f" ++ if(self.contained_in("::trunk()"), "1", "0") ++ "\\x1f" ++ committer.timestamp().format("%s") ++ "\\x1f" ++ description ++ "\\x1e"`

const boardRevisionRows = (output: string) =>
  output
    .split(recordSeparator)
    .filter(record => record.trim().length > 0)
    .map(record => {
      const [change = '', commit = '', trunk = '', seconds = '', ...description] = record.replace(/^\n/u, '').split(fieldSeparator)
      return { change, commit, onTrunk: trunk === '1', at: Number(seconds) * 1000, description: description.join(fieldSeparator) }
    })

/** The window's `Changelog:` commits, as one more part of a board revset; a read that wants no changelog walks none of them. */
const changelogPart = (since: number | null) =>
  since === null
    ? ''
    : ` | (::trunk() & committer_date(after:"${new Date(since).toISOString().replace(/\.\d{3}Z$/u, 'Z')}") & description(substring:"Changelog:"))`

const boardRevisions = Effect.fn('workstream board revisions read')(function* (input: {
  readonly root: string
  readonly revs: ReadonlyArray<string>
  /** The changelog window's start; null reads no changelog. */
  readonly since: number | null
}) {
  const revs = [...new Set(input.revs)].map(rev => ` | present(${rev})`).join('')
  const revset = `(::trunk() & description(substring:"Work-")) | ((::visible_heads() ~ ::trunk()) & description(substring:"Work-"))${changelogPart(input.since)}${revs}`
  const output = yield* jj({ root: input.root, args: ['log', '--no-graph', '-r', revset, '-T', boardRevisionTemplate] })

  return boardRevisionRows(output)
})

/**
 * The board rows that follow the call rather than the repository's life, so a cached read always asks for them fresh: the
 * window's `Changelog:` commits (they follow `since`), the work commits off trunk (a thread's in-flight work) and the
 * revisions the asks name. Together with the cached trunk `Work-` rows they are the rows the full read answers with.
 */
const boardBounded = Effect.fn('workstream board bounded revisions read')(function* (input: {
  readonly root: string
  readonly revs: ReadonlyArray<string>
  /** The changelog window's start; null reads no changelog. */
  readonly since: number | null
}) {
  const revs = [...new Set(input.revs)].map(rev => ` | present(${rev})`).join('')
  const revset = `((::visible_heads() ~ ::trunk()) & description(substring:"Work-"))${changelogPart(input.since)}${revs}`
  const output = yield* jj({ root: input.root, args: ['log', '--no-graph', '-r', revset, '-T', boardRevisionTemplate] })

  return boardRevisionRows(output)
})

/** The commit `trunk()` names right now: one small read, and the point a cached board is up to date at. */
const boardTrunkHead = Effect.fn('workstream board trunk head read')(function* (input: { readonly root: string }) {
  const output = yield* jj({ root: input.root, args: ['log', '--no-graph', '-r', 'trunk()', '-T', 'commit_id'] })

  return output.trim()
})

/**
 * The bookmark right below each workspace's working copy, by workspace name, for every workspace of the repository in one
 * read; null when there is none or more than one. It is the bookmark `workspaces.forgeInspection` names, which starts three
 * jj processes for each workspace and takes the repository's lock (1,669 of them in an hour, 2026-12-24).
 */
const workspaceBookmarks = Effect.fn('workstream workspace bookmarks read')(function* (input: { readonly root: string }) {
  const bookmarks = 'parents.map(|parent| parent.local_bookmarks().map(|bookmark| bookmark.name()).join("\\x1f")).join("\\x1f")'
  const output = yield* jj({
    root: input.root,
    args: ['log', '--no-graph', '-r', 'working_copies()', '-T', `working_copies.map(|copy| copy.name()).join(" ") ++ "\\x1e" ++ ${bookmarks} ++ "\\n"`],
  })
  const found = new Map<string, string | null>()
  for (const line of output.split('\n')) {
    const [names = '', below = ''] = line.split(recordSeparator)
    const on = [...new Set(below.split(fieldSeparator).filter(name => name !== ''))]
    for (const name of names.split(' ').filter(each => each !== '')) found.set(name, on.length === 1 ? (on[0] ?? null) : null)
  }

  return found
})

/** A line's `^id` when it has one, so a line whose state changed since the revision still finds its time; else its text. */
const lineKeyOf = (line: string) => line.split(/\s+/u).find(word => word.length > 1 && word.startsWith('^')) ?? line

/**
 * When each line of a work file was last written at `revision`, in ms, keyed by `lineKeyOf`: what dates an ask that
 * names no commit, thread or stall. A file the revision does not hold reads as empty.
 */
const lineTimes = Effect.fn('workstream line times read')(function* (input: { readonly root: string; readonly revision: string; readonly path: string }) {
  const template = `commit.committer().timestamp().format("%s") ++ "\\x1f" ++ content`
  const output = yield* jj({ root: input.root, args: ['file', 'annotate', '-r', input.revision, '-T', template, input.path] }).pipe(
    Effect.orElseSucceed(() => ''),
  )
  const times = new Map<string, number>()
  for (const line of output.split('\n')) {
    const [seconds = '', ...content] = line.split(fieldSeparator)
    const key = lineKeyOf(content.join(fieldSeparator))
    if (content.length > 0 && !times.has(key)) times.set(key, Number(seconds) * 1000)
  }

  return times
})

/** The trunk commits since `since` that touched the work files, newest first and at most `limit`, with their authors. */
const workCommits = Effect.fn('workstream work commits read')(function* (input: {
  readonly root: string
  readonly roots: ReadonlyArray<string>
  readonly since: number
  readonly limit: number
}) {
  const after = new Date(input.since).toISOString().replace(/\.\d{3}Z$/u, 'Z')
  const files = input.roots.map(each => `root:${JSON.stringify(each)}`).join(' | ')
  const output = yield* jj({
    root: input.root,
    args: [
      'log',
      '--no-graph',
      // `--limit` on a newest-first revset, not `latest(…, N)`: jj stops walking as soon as the page is full, where
      // `latest` evaluates the whole revset first (`files()` is the expensive part: 95 ms against 350 ms here).
      '--limit',
      String(input.limit),
      '-r',
      `::trunk() & files(${files}) & committer_date(after:"${after}")`,
      '-T',
      `commit_id ++ "\\x1f" ++ committer.timestamp().format("%s") ++ "\\x1f" ++ author.name() ++ "\\x1f" ++ author.email() ++ "\\x1f" ++ description.first_line() ++ "\\x1e"`,
    ],
  })

  return output
    .split(recordSeparator)
    .filter(record => record.trim().length > 0)
    .map(record => {
      const [commit = '', seconds = '', name = '', email = '', title = ''] = record.replace(/^\n/u, '').split(fieldSeparator)
      return { commit, at: Number(seconds) * 1000, name, email, title }
    })
})

/** One commit's removed and added lines of one work file, read from its git diff. */
interface FileDiff {
  readonly path: string
  readonly removed: Array<string>
  readonly added: Array<string>
}

const commitMark = '\u001d'

/** One commit's changed work files, from the lines of its diff (a chunk of `--git` output without its header). */
const filesOf = (lines: ReadonlyArray<string>): ReadonlyArray<FileDiff> => {
  const files: Array<FileDiff> = []
  let current: FileDiff | undefined
  for (const line of lines) {
    const file = /^diff --git a\/(.+) b\/(.+)$/u.exec(line)
    if (file !== null) {
      current = { path: file[2] ?? '', removed: [], added: [] }
      files.push(current)
      continue
    }
    if (current === undefined || line.startsWith('--- ') || line.startsWith('+++ ')) continue
    if (line.startsWith('-')) current.removed.push(line.slice(1))
    else if (line.startsWith('+')) current.added.push(line.slice(1))
  }
  return files
}

/** Splits `jj log --git` output into each commit's changed lines per file, keyed by commit id. */
const diffsOf = (output: string): ReadonlyMap<string, ReadonlyArray<FileDiff>> => {
  const byCommit = new Map<string, ReadonlyArray<FileDiff>>()
  for (const chunk of output.split(commitMark)) {
    const [head = '', ...lines] = chunk.split('\n')
    const commit = head.trim()
    if (commit === '') continue
    byCommit.set(commit, filesOf(lines))
  }
  return byCommit
}

/** The changed lines of the work files in each of these commits, in one `jj log --git`: one process, not one per file. */
const workDiffs = Effect.fn('workstream work diffs read')(function* (input: {
  readonly root: string
  readonly roots: ReadonlyArray<string>
  readonly commits: ReadonlyArray<string>
}) {
  if (input.commits.length === 0) return new Map<string, ReadonlyArray<FileDiff>>()
  const output = yield* jj({
    root: input.root,
    args: [
      'log',
      '--no-graph',
      '-r',
      input.commits.join(' | '),
      '-T',
      `"\\x1d" ++ commit_id ++ "\\n"`,
      '--git',
      ...input.roots.map(each => `root:${JSON.stringify(each)}`),
    ],
  })

  return diffsOf(output)
})

export const WorkstreamRepo = {
  workspaceBookmarks,
  filesAt,
  workingFiles,
  history,
  pending,
  tipsOf,
  ancestors,
  commitTimes,
  canonicalRoot,
  repositoryOf,
  boardRevisions,
  boardBounded,
  boardTrunkHead,
  lineKeyOf,
  lineTimes,
  workCommits,
  workDiffs,
  revsetOf,
}
