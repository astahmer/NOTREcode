import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { Duration, Effect, Option, Schema } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { Note, ProposedChange } from './contracts.ts'
import { Review } from './review.ts'
import { Utf8 } from './utf8.ts'

/**
 * A repository-relative file path as notes write it: folders, a file name with an extension, optionally `:line`. A path
 * starting with `/`, `~` or a URL scheme is not this repository's, so the match must start the text or follow a space,
 * quote, backtick or parenthesis.
 */
const pathPattern = /(?<=^|[\s`'"(])(?:[\w@-][\w.@-]*\/)+[\w@-][\w.@-]*\.[A-Za-z0-9]+(?![\w/])/gu

const namedPaths = (text: string): ReadonlyArray<string> => [...new Set(text.match(pathPattern) ?? [])]

/** Inline code spans on one line: how notes name paths, symbols and commands. */
const inlineCode = (text: string): ReadonlyArray<string> => [...text.matchAll(/`([^`\n]+)`/gu)].map(match => match[1]?.trim() ?? '').filter(span => span !== '')

const identifierPattern = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u
const commandPattern = /^(?:node\s+--run|pnpm\s+run)\s+([^\s-]\S*)(?:\s.*)?$/u

/** The script an inline command span runs, or `undefined` when the span is not one of the checked commands. */
const commandScript = (span: string): string | undefined => {
  const match = commandPattern.exec(span)
  return match?.[1]
}

/** Inline identifiers of four characters or more, with the last dotted segment `git grep` checks. */
const namedSymbols = (text: string): ReadonlyArray<{ readonly symbol: string; readonly name: string }> =>
  [...new Set(inlineCode(text))]
    .filter(
      span => span.length >= 4 && identifierPattern.test(span) && !(span.match(pathPattern)?.includes(span) ?? false) && commandScript(span) === undefined,
    )
    .map(symbol => ({ symbol, name: symbol.split('.').at(-1) ?? symbol }))

/** Script names the note runs with `node --run` or `pnpm run`: a bare `pnpm <word>` may be a pnpm command, not a script. */
const namedCommands = (text: string): ReadonlyArray<string> => [
  ...new Set(
    inlineCode(text).flatMap(span => {
      const script = commandScript(span)
      return script === undefined ? [] : [script]
    }),
  ),
]

/** Root package.json read at the commit: only `scripts` matters to purify. */
const PackageManifest = Schema.fromJsonString(Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }))

/**
 * The repository a project folder belongs to: a thread workspace (`<parent>/<name>-threads/thread-<id>`, the workspace
 * plugin's default) is a workspace of `<parent>/<name>`. Read from the path alone, since a finished thread's folder is gone.
 */
const repositoryOf = (project: string): string => {
  const parts = project.replace(/\/+$/u, '').split('/')
  const folder = parts.at(-1) ?? ''
  const threads = /^(.+)-threads$/u.exec(parts.at(-2) ?? '')
  if (!folder.startsWith('thread-') || threads === null) return project
  return [...parts.slice(0, -2), threads[1]].join('/')
}

/** What the default branch holds, read for the paths, symbols and scripts the notes name. */
interface RepositoryState {
  /** The commit the check ran against: the reason quotes it, so a reviewer can look. */
  readonly commit: string
  /** The repository's top-level entries: a path under another folder belongs to another repository and is not judged. */
  readonly top: ReadonlySet<string>
  /** The named paths (and their rename targets) the commit still has. */
  readonly present: ReadonlySet<string>
  /** Old path → new path, from the renames in the commit's history. */
  readonly renames: ReadonlyMap<string, string>
  /** Symbols the notes name whose last dotted segment `git grep -w` did not find in the commit. */
  readonly missingSymbols: ReadonlySet<string>
  /** Scripts the notes run that the commit's root package.json does not list. */
  readonly missingScripts: ReadonlySet<string>
  /** sha256 (hex) of each named path's blob content at the commit. */
  readonly hashes: ReadonlyMap<string, string>
}

const renameHops = 16

/** Every path a rename chain passes through after `path`, oldest first. */
const chain = (path: string, renames: ReadonlyMap<string, string>): ReadonlyArray<string> => {
  const seen: Array<string> = []
  let next = renames.get(path)
  while (next !== undefined && seen.length < renameHops && !seen.includes(next)) {
    seen.push(next)
    next = renames.get(next)
  }
  return seen
}

/** Where a path lives now: itself, the first later name the commit holds, or `undefined` when it no longer has it. */
const resolved = (path: string, state: RepositoryState): string | undefined =>
  [path, ...chain(path, state.renames)].find(candidate => state.present.has(candidate))

/** The files a note's text names that still exist at the checked commit, each with its blob's sha256; a deleted path has no entry. */
const evidenceOf = (input: {
  readonly texts: ReadonlyArray<string>
  readonly state: RepositoryState
}): ReadonlyArray<{ readonly path: string; readonly sha256: string }> => {
  const found = new Map<string, string>()
  for (const text of input.texts)
    for (const path of namedPaths(text)) {
      if (!input.state.top.has(path.split('/')[0] ?? '')) continue
      const now = resolved(path, input.state)
      if (now === undefined) continue
      const sha256 = input.state.hashes.get(now)
      if (sha256 !== undefined && !found.has(now)) found.set(now, sha256)
    }

  return [...found].map(([path, sha256]) => ({ path, sha256 }))
}

/**
 * The deterministic pre-pass behind `memory.purify`: a note naming a path the default branch deleted is proposed for
 * archive, one naming a renamed path for a rewrite to the new path. A note whose path check proposes nothing and that
 * names a vanished symbol or a missing package script is proposed for archive. Two notes of one scope and kind that
 * clean's 55% rule calls duplicates are proposed for merge. Pinned notes and notes in a pending item (`busy`) are left
 * alone, each note lands in one item at most, and items come oldest note first. A proposal, never a write.
 */
const purifyChanges = (input: {
  readonly notes: ReadonlyArray<Note>
  readonly busy: ReadonlySet<string>
  readonly state: RepositoryState
}): ReadonlyArray<ProposedChange> => {
  const commit = input.state.commit.slice(0, 12)
  const taken = new Set([...input.busy, ...input.notes.filter(note => note.pinned === true).map(note => note.id)])
  const changes: Array<ProposedChange> = []
  for (const note of input.notes) {
    if (taken.has(note.id)) continue
    const judged = namedPaths(note.text).filter(path => input.state.top.has(path.split('/')[0] ?? ''))
    const moves = judged.map(path => ({ path, now: resolved(path, input.state) }))
    const gone = moves.filter(move => move.now === undefined).map(move => move.path)
    if (gone.length > 0) {
      taken.add(note.id)
      changes.push({ action: 'archive', notes: [note.id], reason: Utf8.clip(`Names ${gone.join(', ')}, gone at ${commit}.`, 300) })
      continue
    }
    const renamed = moves.flatMap(move => (move.now === undefined || move.now === move.path ? [] : [{ path: move.path, now: move.now }]))
    if (renamed.length > 0) {
      taken.add(note.id)
      const text = renamed.reduce((sum, move) => sum.replaceAll(move.path, move.now), note.text)
      const reason = Utf8.clip(`${renamed.map(move => `${move.path} is now ${move.now}`).join('; ')} at ${commit}.`, 300)
      changes.push({ action: 'rewrite', notes: [note.id], text, reason })
      continue
    }
    const symbol = namedSymbols(note.text).find(candidate => input.state.missingSymbols.has(candidate.name))
    if (symbol !== undefined) {
      taken.add(note.id)
      changes.push({
        action: 'archive',
        notes: [note.id],
        reason: Utf8.clip(`names ${symbol.symbol}, which is no longer in the repository at ${commit}`, 300),
      })
      continue
    }
    const script = namedCommands(note.text).find(name => input.state.missingScripts.has(name))
    if (script === undefined) continue
    taken.add(note.id)
    changes.push({
      action: 'archive',
      notes: [note.id],
      reason: Utf8.clip(`runs ${script}, which package.json no longer has at ${commit}`, 300),
    })
  }
  changes.push(...Review.mergeChanges({ notes: input.notes, taken }))
  const byId = new Map(input.notes.map(note => [note.id, note] as const))
  const oldest = (change: ProposedChange): number => Math.min(...change.notes.map(id => byId.get(id)?.createdAt ?? Number.POSITIVE_INFINITY))
  const withEvidence = changes.map(change => ({
    ...change,
    evidence: evidenceOf({
      texts: change.notes.flatMap(id => {
        const note = byId.get(id)
        return note === undefined ? [] : [note.text]
      }),
      state: input.state,
    }),
  }))

  return withEvidence.sort((left, right) => oldest(left) - oldest(right))
}

/** Renames in this many commits of history are followed; older ones read as deletions. */
const renameHistory = 5_000

const output = boundedOutput({ maxBytes: 4 * 1024 * 1024 })

/**
 * Reads the default branch (`origin/HEAD`, else `HEAD`) of the repository at `root` with the installed `git`, never a
 * shell: the commit, its top-level entries, which of `paths` it holds, its renames, the symbols `git grep -w` cannot
 * find and the root package scripts that are absent. `None` when `root` is not a git working tree or git fails, so
 * purify proposes nothing rather than calling every path deleted.
 */
const readRepository = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly root: string
  readonly paths: ReadonlyArray<string>
  readonly symbols: ReadonlyArray<string>
  readonly scripts: ReadonlyArray<string>
  readonly sha256: (text: string) => Effect.Effect<string>
}): Effect.Effect<Option.Option<RepositoryState>> => {
  const run = (args: ReadonlyArray<string>): Effect.Effect<Option.Option<{ readonly exitCode: number; readonly stdout: string }>> =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* input.spawner.spawn(
          ChildProcess.make('git', args, { cwd: input.root, extendEnv: true, stdin: 'ignore', forceKillAfter: '1 second' }),
        )
        const [exitCode, stdout] = yield* Effect.all([handle.exitCode, output.capture(handle.stdout)], { concurrency: 'unbounded' })

        return { exitCode: Number(exitCode), stdout }
      }),
    ).pipe(
      Effect.timeoutOption(Duration.seconds(30)),
      Effect.orElseSucceed(() => Option.none<{ readonly exitCode: number; readonly stdout: string }>()),
      Effect.withSpan('memory purify git', { attributes: { command: args[0] ?? 'git' } }),
    )
  const git = (args: ReadonlyArray<string>): Effect.Effect<Option.Option<string>> =>
    run(args).pipe(Effect.map(result => (Option.isSome(result) && result.value.exitCode === 0 ? Option.some(result.value.stdout) : Option.none<string>())))
  const fields = (text: string) => text.split('\u0000').filter(field => field !== '')

  return Effect.gen(function* () {
    const fromRemote = yield* git(['rev-parse', '--verify', '--quiet', 'origin/HEAD^{commit}'])
    const head = Option.isSome(fromRemote) ? fromRemote : yield* git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
    if (Option.isNone(head)) return Option.none()
    const commit = head.value.trim()
    const top = yield* git(['ls-tree', '-z', '--name-only', commit])
    const log = yield* git(['log', '-z', '-M', '--diff-filter=R', '--name-status', '--format=', `--max-count=${renameHistory}`, commit])
    if (Option.isNone(top) || Option.isNone(log)) return Option.none()
    // -z rename records are `R<score>`, old path, new path; the log runs newest first, so the first rename of a path wins.
    const renames = new Map<string, string>()
    const records = fields(log.value)
    for (let index = 0; index + 2 < records.length; index += 3) {
      const [, from, to] = records.slice(index, index + 3)
      if (from !== undefined && to !== undefined && !renames.has(from)) renames.set(from, to)
    }
    const asked = [...new Set([...input.paths, ...input.paths.flatMap(path => chain(path, renames))])]
    const present = asked.length === 0 ? Option.some('') : yield* git(['ls-tree', '-z', '-r', '--name-only', commit, '--', ...asked])
    if (Option.isNone(present)) return Option.none()
    const hashes = new Map<string, string>()
    const hashed = yield* Effect.forEach(
      [...new Set(fields(present.value))],
      path =>
        Effect.gen(function* () {
          const blob = yield* run(['cat-file', 'blob', `${commit}:${path}`])
          if (Option.isNone(blob) || blob.value.exitCode !== 0) return undefined
          const sha256 = yield* input.sha256(blob.value.stdout)

          return { path, sha256 }
        }),
      { concurrency: 1 },
    )
    for (const entry of hashed) if (entry !== undefined) hashes.set(entry.path, entry.sha256)

    const askedSymbols = [...new Set(input.symbols)]
    const missingSymbols = new Set<string>()
    if (askedSymbols.length > 0) {
      const greps = yield* Effect.forEach(askedSymbols, name => run(['grep', '-w', '-q', '-e', name, commit]).pipe(Effect.map(result => ({ name, result }))))
      for (const { name, result } of greps) {
        if (Option.isSome(result) && result.value.exitCode === 1) missingSymbols.add(name)
      }
    }
    const askedScripts = [...new Set(input.scripts)]
    const missingScripts = new Set<string>()
    if (askedScripts.length > 0) {
      const manifest = yield* git(['show', `${commit}:package.json`])
      const decoded = Option.isSome(manifest) ? Schema.decodeUnknownOption(PackageManifest)(manifest.value) : Option.none()
      if (Option.isSome(decoded)) {
        const presentScripts = new Set(Object.keys(decoded.value.scripts ?? {}))
        for (const script of askedScripts) {
          if (!presentScripts.has(script)) missingScripts.add(script)
        }
      }
    }

    return Option.some({
      commit,
      top: new Set(fields(top.value)),
      present: new Set(fields(present.value)),
      renames,
      missingSymbols,
      missingScripts,
      hashes,
    })
  })
}

/** The `memory.purify` pre-pass: the paths, symbols and commands a note names, what the repository holds, and the changes they propose. */
export class Purify {
  static readonly namedPaths = namedPaths
  static readonly namedSymbols = namedSymbols
  static readonly namedCommands = namedCommands
  static readonly repositoryOf = repositoryOf
  static readonly changes = purifyChanges
  static readonly readRepository = readRepository
}
