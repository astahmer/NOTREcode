import { contribute } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { projectsBrowse } from '@notrecode/threads/projects'
import { invoke, isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Deferred, Duration, Effect, FileSystem, Glob, Option, Path, Predicate, Semaphore, Stream } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { Base64, Hex } from 'effect/encoding'
import {
  type AnyEntry,
  BinaryFile,
  EditFailed,
  FileExists,
  FileNotFound,
  FileNotRead,
  FileTooLarge,
  FsFailure,
  fsApplyPatch,
  fsCheckImages,
  fsDownload,
  fsDownloadBytes,
  FsDownloadExpired,
  fsDownloadRoute,
  fsBrowseRoots,
  fsEdit,
  fsGlob,
  type FsEntry,
  fsGrep,
  fsList,
  fsMentions,
  fsOpen,
  fsRead,
  fsReadImage,
  fsReadText,
  fsWatch,
  fsWrite,
  type ImageMediaType,
  InvalidPattern,
  FsPathRefused,
  NotAFile,
  NotAnImage,
  type PatchChange,
  PatchFailed,
  PathOutsideWorkspace,
  workspaceFileAt,
  workspaceRoot,
} from './contracts.ts'
import { applyEdits, editHint } from './edits.ts'
import { Fuzzy } from './fuzzy.ts'
import type { GrepChild } from './grep-child.ts'
import { GrepSearch } from './grep-search.ts'
import { isBinary, splitLines, type ToolLimits } from './limits.ts'
import { applyChunks, parsePatch } from './patch.ts'
import { contentHash, type ReadLedger } from './read-ledger.ts'
import { isNotFound, toFsFailure } from './fs-errors.ts'
import { isDependencyDirectory, isIgnored, makeWorkspaceWalk, vcsDirectories } from './walk.ts'
import { Workspace, insideRoot, isClosedRelative, type Resolved, type Resolver } from './workspace.ts'

type Step = { readonly _tag: 'Write'; readonly target: Resolved; readonly content: string } | { readonly _tag: 'Remove'; readonly target: Resolved }

interface Plan {
  readonly steps: ReadonlyArray<Step>
  readonly change: PatchChange
}

const writeStep = (target: Resolved, content: string): Step => ({ _tag: 'Write', target, content })
const removeStep = (target: Resolved): Step => ({ _tag: 'Remove', target })
const plan = (steps: ReadonlyArray<Step>, change: PatchChange): Plan => ({ steps, change })

/** The image types `fs.readImage` serves, by extension; anything else is refused before it is read. */
const imageTypes = new Map<string, typeof ImageMediaType.Type>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

const decoder = new TextDecoder()
const encoder = new TextEncoder()

/** A pattern without `/` matches a file name at any depth, as in .gitignore and most tool UIs. */
const compileGlob = (pattern: string) => Glob.make(pattern.includes('/') ? pattern : `**/${pattern}`, { dot: true })

const kindOf = (type: string): FsEntry['kind'] => {
  switch (type) {
    case 'File':
      return 'file'
    case 'Directory':
      return 'directory'
    case 'SymbolicLink':
      return 'symlink'
    default:
      return 'other'
  }
}

/** A tree's order: folders first, then files, each by name as a person reads it (`file2` before `file10`). */
const treeOrder = (left: FsEntry, right: FsEntry) =>
  (left.kind === 'directory' ? 0 : 1) - (right.kind === 'directory' ? 0 : 1) ||
  left.name.localeCompare(right.name, 'en', { numeric: true, sensitivity: 'base' }) ||
  (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)

/** How long a download link opens its file: long enough to click it, short enough that a copied link soon opens nothing. */
const downloadLifetimeMillis = 5 * 60_000

/** A `.env` file, which no link carries off the machine, wherever it sits. */
const envFile = /^\.env(?:\..*)?$/u

/** A file name as one URL path segment the stream route accepts: no separator, no NUL. The anchor's `download` keeps the real name. */
const urlSafeName = (name: string) => name.replace(/[\\/\0]/gu, '_')

export const fsContributions = Effect.fn('fs contributions')(function* (options: {
  readonly resolve: Resolver
  readonly ledger: ReadLedger
  readonly limits: ToolLimits
  /**
   * The server's home folder, where `fs.open`'s `~` and the hidden-top rule start. Absent (a page booting the `/fs`
   * entry, which has no machine of its own to open), `fs.open` and `fs.browseRoots` get no implementation here.
   */
  readonly home?: Effect.Effect<string>
  /**
   * Runs one search in a process of its own. Absent (a page, a host that starts no process), every pattern is searched
   * here, and one that runs away holds this thread.
   */
  readonly grepChild?: GrepChild | undefined
  /**
   * How often a watched file or folder is stamped beside its platform events (`plans/17` CW1: the platform can report
   * late or never). One second, by default: the config store checks its documents on the same beat (5922edcdd799), so
   * a change the platform misses shows within a second, and a stat of one entry per tick stays cheap for a folder.
   */
  readonly watchLookEvery?: Duration.Input | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const workspaceWalk = yield* makeWorkspaceWalk({ home: options.home })
  const walkFiles = workspaceWalk.walk
  const ignoreRules = workspaceWalk.ignoreRules
  const { resolve, ledger, limits } = options
  const pathLocks = new Map<string, Semaphore.Semaphore>()
  const lockOf = (absolute: string) => {
    const lock = pathLocks.get(absolute) ?? Semaphore.makeUnsafe(1)
    pathLocks.set(absolute, lock)
    return lock
  }
  /** One receipt check and write per path at a time, so a concurrent change cannot slip between them. */
  const withPathLock = <A, E, R>(absolute: string, effect: Effect.Effect<A, E, R>) => Effect.suspend(() => lockOf(absolute).withPermit(effect))

  const resolveIn = Workspace.clientResolver(resolve)

  /**
   * A picture's path in the thread a page names. The page draws pictures of any thread, also of one that has no folder or
   * whose folder was deleted since: the first is refused in words (`workspace.root` has no error of its own and dies), and
   * in the second the picture is gone with its folder.
   */
  const resolvePicture = (input: string, thread: string | undefined, locate = false, access: 'read' | 'write' = 'read') =>
    resolveIn(input, thread, access, locate).pipe(
      Effect.catchDefect(defect =>
        Predicate.isTagged(defect, 'WorkspaceRootMissing')
          ? Effect.fail(
              new FsFailure({
                path: input,
                message: 'this thread has no project folder, so its files cannot be found',
                hint: 'choose a folder for the thread, then open this again',
              }),
            )
          : Effect.die(defect),
      ),
      Effect.catchTag('FsFailure', failure =>
        Effect.gen(function* () {
          const folderGone = path.isAbsolute(failure.path) && !(yield* fs.exists(failure.path).pipe(Effect.orElseSucceed(() => true)))
          return yield* folderGone ? new FileNotFound({ path: input, hint: failure.hint }) : failure
        }),
      ),
    )

  const statOf = (target: Resolved) =>
    fs.stat(target.absolute).pipe(
      Effect.map(Option.some),
      Effect.catchIf(isNotFound, () => Effect.succeed(Option.none())),
      Effect.mapError(toFsFailure(target.relative)),
    )

  const notFound = (target: Resolved, verb: string) =>
    new FileNotFound({
      path: target.relative,
      hint: `Nothing exists at ${target.relative}. Find the right path with fs.glob (pattern "${path.basename(target.relative)}") ${verb}.`,
    })

  const notAFile = (target: Resolved) =>
    new NotAFile({ path: target.relative, hint: `${target.relative} is a directory: list it with fs.glob (path "${target.relative}", pattern "*").` })

  /** Stat, size and type checks shared by every tool that reads a whole existing file. */
  const existingFile = (target: Resolved, verb: string) =>
    Effect.gen(function* () {
      const info = yield* statOf(target)
      if (Option.isNone(info)) return yield* notFound(target, verb)
      if (info.value.type === 'Directory') return yield* notAFile(target)
      const bytes = Number(info.value.size)
      if (bytes > limits.fileBytes)
        return yield* new FileTooLarge({
          path: target.relative,
          bytes,
          limit: limits.fileBytes,
          hint: 'Find the lines you need with fs.grep, or inspect it with shell.run (head, tail, sed -n).',
        })

      return info.value
    })

  const readText = (target: Resolved) =>
    Effect.gen(function* () {
      const bytes = yield* fs.readFile(target.absolute).pipe(Effect.mapError(toFsFailure(target.relative)))
      if (isBinary(bytes))
        return yield* new BinaryFile({
          path: target.relative,
          hint: 'This is a binary file; inspect it with shell.run (file, xxd, or a format-specific tool).',
        })

      return { text: decoder.decode(bytes), sha256: yield* contentHash(bytes) }
    })

  /** The server's home folder: where `~` starts, and the root whose hidden folders stay closed. */
  const homeFolder = options.home ?? Effect.succeed('/')

  interface BrowseFolderRoot {
    readonly name: string
    readonly path: string
  }

  /** One folder's subfolders as browse roots; a missing folder is no root, never an error. */
  const subfolders = (folder: string): Effect.Effect<ReadonlyArray<BrowseFolderRoot>> =>
    Effect.gen(function* () {
      const info = yield* fs.stat(folder).pipe(Effect.option)
      if (Option.isNone(info) || info.value.type !== 'Directory') return []
      const entries = yield* fs.readDirectoryEntries(folder).pipe(Effect.orElseSucceed(() => []))

      return entries
        .filter(entry => entry.type === 'Directory' && !entry.name.startsWith('.'))
        .slice(0, 20)
        .map(entry => ({ name: entry.name, path: path.join(folder, entry.name) }))
    })

  /**
   * Every mounted volume a person can browse: /Volumes on macOS, /media, /mnt and /run/media on Linux. A user folder
   * holding no volume is itself one, as a desktop mounts it directly for a single user.
   */
  const volumesOf = Effect.gen(function* () {
    const direct = yield* Effect.forEach(['/Volumes', '/mnt'], subfolders, { concurrency: 'unbounded' })
    const users = yield* Effect.forEach(['/media', '/run/media'], subfolders, { concurrency: 'unbounded' })
    const expanded = yield* Effect.forEach(users.flat(), user => Effect.map(subfolders(user.path), inner => (inner.length === 0 ? [user] : inner)), {
      concurrency: 'unbounded',
    })

    const seen = new Set<string>()
    return [...direct.flat(), ...expanded.flat()]
      .filter(volume => (seen.has(volume.path) ? false : (seen.add(volume.path), true)))
      .sort((left, right) => left.name.localeCompare(right.name))
      .slice(0, 12)
  })

  /** The tools' guard for one absolute path: which root holds it decides where the hidden top folder sits. */
  const closedAnywhere = (roots: ReadonlyArray<string>) => (absolute: string) => {
    for (const root of roots) {
      const relative = insideRoot(path, root, absolute)
      if (relative !== undefined) return isClosedRelative(path, relative)
    }
    return isClosedRelative(path, path.relative('/', absolute))
  }

  /** The owner's own read: a guest, a share link or a paired device never reaches the machine's files. */
  const requireOwner = (typed: string) =>
    Effect.gen(function* () {
      if (yield* callerRootedAtOwner) return
      return yield* new FsPathRefused({
        path: typed,
        reason: 'not-owner',
        hint: "Open it from the owner's own session on this server: a guest, a share link or a paired device never reaches the machine's files.",
      })
    })

  /** The workspace root of the thread a client names, to tell a file inside it from one outside. */
  const rootOf = (thread: string | undefined) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (thread === undefined || invocation.scope.thread !== undefined) return (yield* invoke(workspaceRoot, {})).root

      return (yield* invoke(workspaceRoot, {}).pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread } }))).root
    })

  /**
   * One path anywhere on the machine, for the owner: `~` expands against the server's home, and the tools' guard keeps
   * .env files and the hidden folders at the top of home or a volume closed, where the path is typed and where a link
   * really leads. `absolute` is what was typed, made absolute; `real` is where it leads, the place to read.
   */
  const anywhere = (typed: string) =>
    Effect.gen(function* () {
      yield* requireOwner(typed)
      const home = yield* homeFolder
      const volumes = yield* volumesOf
      // A home or volume reached through a link (/home → /var/home) is judged where it really leads as well.
      const roots = yield* Effect.forEach([home, ...volumes.map(volume => volume.path)], root =>
        fs.realPath(root).pipe(
          Effect.map(real => (real === root ? [root] : [root, real])),
          Effect.orElseSucceed(() => [root]),
        ),
      )
      const closed = closedAnywhere(roots.flat())
      const trimmed = typed.trim()
      const named = trimmed === '~' ? home : trimmed.startsWith('~/') ? path.join(home.trim(), trimmed.slice(2)) : trimmed
      if (!path.isAbsolute(named))
        return yield* new FsPathRefused({
          path: typed,
          reason: 'not-absolute',
          hint: 'Type an absolute path starting with /, or a home path starting with ~/; a bare name is searched in the workspace only.',
        })
      const absolute = path.normalize(named.length > 1 && named.endsWith('/') ? named.slice(0, -1) : named)
      if (closed(absolute))
        return yield* new FsPathRefused({
          path: absolute,
          reason: 'secret',
          hint: 'The file tools keep .env files and the hidden folders at the top of home or of a volume closed. Open it on the machine itself, or move it out of there.',
        })
      const info = yield* statOf({ root: absolute === '/' ? '/' : path.dirname(absolute), absolute, relative: absolute })
      if (Option.isNone(info))
        return yield* new FileNotFound({ path: absolute, hint: `Nothing exists at ${absolute}. Check the spelling, or browse its folder from ~.` })
      // A symbolic link must not become a way around the guard: judge where it really leads, and read there. Only
      // the reported path stays what the person typed, so the panel can show it back.
      const real = yield* fs.realPath(absolute).pipe(
        Effect.mapError(toFsFailure(absolute)),
        Effect.orElseSucceed(() => absolute),
      )
      if (real !== absolute && closed(real))
        return yield* new FsPathRefused({
          path: absolute,
          reason: 'secret',
          hint: `${absolute} leads to ${real}, which the file tools keep closed. Open it on the machine itself, or move it out of there.`,
        })

      return { home, closed, absolute, real, info: info.value }
    })

  /**
   * Open any path on the machine (owner, 2026-12-11): `~` expands against the server's home, a folder answers its
   * entries one level deep, a file its text or image, and the tools' guard keeps .env files and the hidden folders at
   * the top of home or a volume closed. Read-only, owner-only, one span per read.
   */
  const openAnywhere = contribute(fsOpen).impl({
    name: 'open-anywhere',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const { home, closed, absolute, real, info } = yield* anywhere(input.path)
        const root = yield* rootOf(input.thread)
        const base = {
          path: absolute,
          insideWorkspace: insideRoot(path, root, real) !== undefined,
          home,
          parent: absolute === '/' ? null : path.dirname(absolute),
          bytes: Number(info.size),
          modifiedAt: Option.getOrNull(info.mtime)?.getTime() ?? null,
        }
        const target: Resolved = { root: real === '/' ? '/' : path.dirname(real), absolute: real, relative: real }
        if (info.type === 'Directory') {
          const read = yield* fs.readDirectoryEntries(real).pipe(Effect.mapError(toFsFailure(absolute)))
          const entries: Array<AnyEntry> = read
            .filter(entry => !(entry.type === 'Directory' && vcsDirectories.has(entry.name)))
            .map(entry => {
              const full = path.join(absolute, entry.name)
              return { name: entry.name, path: full, kind: kindOf(entry.type), closed: closed(full) }
            })
            .toSorted(
              (left, right) =>
                (left.kind === 'directory' ? 0 : 1) - (right.kind === 'directory' ? 0 : 1) ||
                left.name.localeCompare(right.name, 'en', { numeric: true, sensitivity: 'base' }),
            )
          return {
            ...base,
            kind: 'directory' as const,
            entries: entries.slice(0, limits.listEntries),
            truncated: entries.length > limits.listEntries,
            text: null,
            mediaType: null,
            base64: null,
          }
        }
        if (info.type !== 'File') return yield* new FileNotFound({ path: absolute, hint: `${absolute} is not a file the panel can open.` })
        if (base.bytes > limits.fileBytes)
          return yield* new FileTooLarge({
            path: absolute,
            bytes: base.bytes,
            limit: limits.fileBytes,
            hint: 'Open a smaller file, or raise tools.limits.fileBytes for this installation.',
          })
        const mediaType = imageTypes.get(path.extname(absolute).toLowerCase())
        if (mediaType !== undefined) {
          const bytes = yield* fs.readFile(real).pipe(Effect.mapError(toFsFailure(absolute)))
          return { ...base, kind: 'image' as const, entries: [], truncated: false, text: null, mediaType, base64: Base64.encode(bytes) }
        }
        const read = yield* readText(target).pipe(
          Effect.map(({ text }) => ({ kind: 'text' as const, text })),
          Effect.catchTag('BinaryFile', () => Effect.succeed({ kind: 'binary' as const, text: null })),
        )

        return { ...base, kind: read.kind, entries: [], truncated: false, text: read.text, mediaType: null, base64: null }
      }).pipe(Effect.withSpan('file open')),
  })

  /**
   * The links `fs.download` handed out, by ticket: in memory only, so a restart closes every one. A link lives a few
   * minutes and opens the file it was made for, read where it really led when it was made.
   */
  const downloads = new Map<string, { readonly real: string; readonly expiresAt: number }>()

  /**
   * A short-lived link that downloads one file (VS Code's explorer Download…, GitHub's Download raw file): a workspace
   * path by the file tools' read rules, any other absolute or `~/…` path by `fs.open`'s, owner only. A directory is
   * refused, so an archive the agent made is what travels. The ticket is 32 random bytes, the link's only credential.
   */
  const download = contribute(fsDownload).impl({
    name: 'download',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const typed = input.path.trim()
        const fromHome = typed === '~' || typed.startsWith('~/')
        const fromMachine = Effect.map(anywhere(typed), found => ({ shown: found.absolute, real: found.real, info: found.info }))
        // `~/…` is never a workspace path; an absolute one is the workspace's while it lies inside it.
        const inWorkspace = resolveIn(typed, input.thread, 'read').pipe(
          Effect.flatMap(target =>
            Effect.gen(function* () {
              const info = yield* statOf(target)
              if (Option.isNone(info)) return yield* notFound(target, 'and download it again')
              const real = yield* fs.realPath(target.absolute).pipe(Effect.mapError(toFsFailure(target.relative)))

              return { shown: target.relative, real, info: info.value }
            }),
          ),
          Effect.catchTag('PathOutsideWorkspace', outside =>
            Effect.gen(function* () {
              if (!path.isAbsolute(typed)) return yield* outside
              return yield* fromMachine
            }),
          ),
        )
        const found = yield* fromHome ? fromMachine : inWorkspace
        if (found.info.type === 'Directory')
          return yield* new NotAFile({
            path: found.shown,
            hint: `${found.shown} is a folder: ask for an archive of it (zip -r or tar czf), then download that file.`,
          })
        if (found.info.type !== 'File') return yield* new FileNotFound({ path: found.shown, hint: `${found.shown} is not a file a browser can download.` })
        if (envFile.test(path.basename(found.real)) || envFile.test(path.basename(found.shown)))
          return yield* new FsPathRefused({
            path: found.shown,
            reason: 'secret',
            hint: 'The file tools keep .env files closed, and a link would carry one off the machine. Copy what you need from it on the machine itself.',
          })
        const now = yield* Clock.currentTimeMillis
        for (const [ticket, held] of downloads) if (held.expiresAt <= now) downloads.delete(ticket)
        const ticket = Hex.encode(yield* Effect.sync(() => SecureRandom.randomBytesUnsafe(32)))
        const expiresAt = now + downloadLifetimeMillis
        downloads.set(ticket, { real: found.real, expiresAt })
        const name = path.basename(found.shown)

        return {
          name,
          path: found.real,
          bytes: Number(found.info.size),
          url: `/plugins/${fsDownloadRoute.plugin}/${fsDownloadRoute.path}/${encodeURIComponent(urlSafeName(name))}?ticket=${ticket}`,
          expiresAt,
        }
      }).pipe(Effect.withSpan('file download link')),
  })

  /** The bytes behind a link, streamed in chunks: a ticket that expired, or that this server never handed out, opens nothing. */
  const downloadBytes = contribute(fsDownloadBytes).impl({
    name: 'download-bytes',
    strength: 'default',
    run: input =>
      Stream.unwrap(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const held = downloads.get(input.ticket)
          if (held === undefined || held.expiresAt <= now) {
            downloads.delete(input.ticket)
            return yield* new FsDownloadExpired({
              message: 'this download link expired, or the server restarted since it was made',
              hint: 'Click the file again in NOTREcode for a fresh link.',
            })
          }
          const info = yield* fs.stat(held.real).pipe(Effect.option)
          // The rules judged this very path when the link was made: one that now leads elsewhere is another file.
          const leads = yield* fs.realPath(held.real).pipe(Effect.option)
          if (Option.isNone(info) || info.value.type !== 'File' || !Option.contains(leads, held.real))
            return yield* new FileNotFound({
              path: path.basename(held.real),
              hint: 'The file was moved, replaced or deleted since the link was made. Click it again in NOTREcode for a fresh link.',
            })

          return fs.stream(held.real).pipe(Stream.mapError(toFsFailure(path.basename(held.real))))
        }),
      ).pipe(Stream.withSpan('file download')),
  })

  /** Where 'Browse…' starts on the machine: the home folder and every mounted volume. */
  const browseRoots = contribute(fsBrowseRoots).impl({
    name: 'browse-roots',
    strength: 'default',
    run: () =>
      Effect.gen(function* () {
        yield* requireOwner('~')

        return { home: yield* homeFolder, volumes: [...(yield* volumesOf)] }
      }).pipe(Effect.withSpan('file browse roots', { attributes: { caller: 'owner' } })),
  })

  /** Writes, then records the new state as read: the writer has seen what it wrote. */
  const writeAndRecord = (target: Resolved, content: string) =>
    Effect.gen(function* () {
      const bytes = encoder.encode(content)
      const sha256 = yield* contentHash(bytes)
      yield* fs.makeDirectory(path.dirname(target.absolute), { recursive: true })
      yield* fs.writeFileString(target.absolute, content)
      yield* ledger.record(target.absolute, yield* fs.stat(target.absolute), sha256)
    }).pipe(Effect.mapError(toFsFailure(target.relative)))

  const requireReceipt = (target: Resolved, info: FileSystem.File.Info, sha256: string) =>
    Effect.gen(function* () {
      const reason = yield* ledger.check(target.absolute, info, sha256)
      if (reason === undefined) return
      return yield* new FileNotRead({
        path: target.relative,
        reason,
        hint:
          reason === 'never-read'
            ? `Read ${target.relative} with fs.read first, so the change starts from its current content.`
            : `${target.relative} changed since this thread read it. Read it again with fs.read and redo the change on the new content.`,
      })
    })

  const read = contribute(fsRead).impl({
    name: 'read',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const target = yield* resolve(input.path, 'read')
        const info = yield* existingFile(target, 'and read it')
        const whole = yield* readText(target)
        const lines = splitLines(whole.text)
        yield* ledger.record(target.absolute, info, whole.sha256)

        const total = lines.length
        const offset = input.offset ?? 1
        const limit = Math.min(input.limit ?? (offset < 0 ? -offset : limits.readLines), limits.readLines)
        const start = offset < 0 ? Math.max(1, total + offset + 1) : Math.max(1, offset)
        if (total === 0 || start > total) {
          return {
            path: target.relative,
            content: '',
            startLine: 0,
            endLine: 0,
            totalLines: total,
            note:
              total === 0
                ? 'The file is empty.'
                : `Line ${start} is past the end: the file has ${total} lines. Use offset between 1 and ${total}, or -50 for the last lines.`,
          }
        }
        const shown: Array<string> = []
        let bytes = 0
        let shortenedLines = 0
        for (let line = start; line <= Math.min(total, start + limit - 1); line++) {
          const text = lines[line - 1] ?? ''
          const shortened = text.length > limits.lineChars
          if (shortened) shortenedLines++
          const rendered = `${line}: ${shortened ? `${text.slice(0, limits.lineChars)}… (${text.length - limits.lineChars} more characters)` : text}`
          bytes += encoder.encode(rendered).length + 1
          if (bytes > limits.readBytes && shown.length > 0) break
          shown.push(rendered)
        }
        const end = start + shown.length - 1
        const notes = [
          end < total ? `Showing lines ${start}-${end} of ${total}; continue with offset ${end + 1}.` : undefined,
          shortenedLines > 0 ? `${shortenedLines} long line(s) were shortened; use fs.grep or shell.run to see them whole.` : undefined,
        ].filter(note => note !== undefined)
        return {
          path: target.relative,
          content: shown.join('\n'),
          startLine: start,
          endLine: end,
          totalLines: total,
          note: notes.length > 0 ? notes.join(' ') : null,
        }
      }),
  })

  const write = contribute(fsWrite).impl({
    name: 'write',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const target = yield* resolveIn(input.path, input.thread)
        return yield* withPathLock(
          target.absolute,
          Effect.gen(function* () {
            const info = yield* statOf(target)
            if (Option.isSome(info)) {
              if (info.value.type === 'Directory') return yield* notAFile(target)
              const bytes = yield* fs.readFile(target.absolute).pipe(Effect.mapError(toFsFailure(target.relative)))
              yield* requireReceipt(target, info.value, yield* contentHash(bytes))
            }
            yield* writeAndRecord(target, input.content)

            return { path: target.relative, bytes: encoder.encode(input.content).length, created: Option.isNone(info) }
          }),
        )
      }),
  })

  const edit = contribute(fsEdit).impl({
    name: 'edit',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const target = yield* resolve(input.path)
        return yield* withPathLock(
          target.absolute,
          Effect.gen(function* () {
            const info = yield* existingFile(target, 'and edit it, or create it with fs.write')
            const whole = yield* readText(target)
            yield* requireReceipt(target, info, whole.sha256)
            const result = applyEdits(whole.text, input.edits)
            if (!result.ok) return yield* new EditFailed({ path: target.relative, ...result.error, hint: editHint(result.error) })
            yield* writeAndRecord(target, result.value.content)

            return { path: target.relative, exact: result.value.exact, fuzzy: result.value.fuzzy }
          }),
        )
      }),
  })

  const applyPatch = contribute(fsApplyPatch).impl({
    name: 'apply-patch',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const parsed = parsePatch(input.patch)
        if (parsed._tag === 'PatchSyntaxError') {
          return yield* new PatchFailed({
            path: parsed.path ?? null,
            message: parsed.message,
            hint: 'Fix the patch syntax: it starts with "*** Begin Patch", ends with "*** End Patch", and every chunk line starts with " ", "-" or "+".',
          })
        }
        const absent = (target: Resolved) =>
          Effect.gen(function* () {
            if (Option.isSome(yield* statOf(target)))
              return yield* new FileExists({
                path: target.relative,
                hint: `${target.relative} exists: change it with "*** Update File", or delete it first.`,
              })
          })
        // Planned in order and checked whole before the first write, so a failing hunk leaves the workspace untouched.
        const planned = yield* Effect.forEach(parsed.hunks, hunk =>
          Effect.gen(function* () {
            const target = yield* resolve(hunk.path)
            if (hunk._tag === 'Add') {
              yield* absent(target)
              return plan([writeStep(target, hunk.content)], { path: target.relative, action: 'add', movedTo: null })
            }
            if (hunk._tag === 'Delete') {
              if (input.allowDelete !== true)
                return yield* new PatchFailed({
                  path: target.relative,
                  message: 'the patch deletes a file',
                  hint: 'Deleting needs allowDelete: true. Confirm the user wants the file gone, then retry with it.',
                })
              yield* existingFile(target, 'before deleting it')
              return plan([removeStep(target)], { path: target.relative, action: 'delete', movedTo: null })
            }
            yield* existingFile(target, 'and update it, or create it with "*** Add File"')
            const updated = applyChunks(yield* fs.readFileString(target.absolute).pipe(Effect.mapError(toFsFailure(target.relative))), hunk.chunks)
            if (!updated.ok)
              return yield* new PatchFailed({
                path: target.relative,
                message: updated.message,
                hint: `Re-read ${target.relative} with fs.read and copy the context and removed lines exactly.`,
              })
            if (hunk.moveTo === undefined) return plan([writeStep(target, updated.content)], { path: target.relative, action: 'update', movedTo: null })
            const destination = yield* resolve(hunk.moveTo)
            yield* absent(destination)

            return plan([writeStep(destination, updated.content), removeStep(target)], {
              path: target.relative,
              action: 'update',
              movedTo: destination.relative,
            })
          }),
        )
        const steps = planned.flatMap(plan => plan.steps)
        yield* Effect.forEach(steps, step =>
          step._tag === 'Write'
            ? writeAndRecord(step.target, step.content)
            : fs.remove(step.target.absolute).pipe(Effect.mapError(toFsFailure(step.target.relative))),
        )

        return { changes: planned.map(plan => plan.change) }
      }),
  })

  /** The directory a search covers, as a root-relative base for the walker. */
  const searchBase = (input: string | undefined, thread?: string) =>
    Effect.gen(function* () {
      const target = yield* resolveIn(input ?? '.', thread)
      const info = yield* statOf(target)
      if (Option.isNone(info)) return yield* notFound(target, 'and search there')

      return { target, directory: info.value.type === 'Directory', base: target.relative === '.' ? '' : target.relative }
    })

  const relativeTo = (base: string, file: string) => (base === '' ? file : file.slice(base.length + 1))

  const walkIn = (scope: { readonly target: { readonly root: string; readonly relative: string }; readonly base: string }) =>
    walkFiles({ root: scope.target.root, base: scope.base, maxFiles: limits.walkFiles }).pipe(Effect.mapError(toFsFailure(scope.target.relative)))

  const glob = contribute(fsGlob).impl({
    name: 'glob',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const matcher = compileGlob(input.pattern)
        const scope = yield* searchBase(input.path)
        if (!scope.directory) return yield* notFound(scope.target, 'as a directory')
        const walked = yield* walkIn(scope)

        const matched = walked.files.filter(file => Glob.match(matcher, relativeTo(scope.base, file)))
        const limit = input.limit ?? limits.globResults
        return { paths: matched.slice(0, limit), total: matched.length, truncated: matched.length > limit || !walked.complete }
      }),
  })

  // Check access with the folder picker on this machine. A missing plugin, denied folder or
  // mixed scope must never fall back to the installation directory.
  const emptyWalk = { files: [], complete: true }
  const projectFiles = Effect.fn('draft project files')(function* (project: string) {
    const { scope, participant } = yield* CurrentInvocation
    const kernel = yield* Kernel
    if (
      scope.thread !== undefined ||
      participant.kind === 'agent' ||
      !(project.startsWith('/') || project.startsWith('~/')) ||
      !(yield* isLoaded(kernel, projectsBrowse.id))
    )
      return emptyWalk
    const listed = yield* kernel.invoke(projectsBrowse, { path: project.replace(/\/+$/u, '') + '/' })
    const root = yield* fs.realPath(listed.directory)

    return yield* walkFiles({ root, base: '', maxFiles: limits.walkFiles })
  })

  const mentionFiles = Effect.fn('mention files')(function* (input: typeof fsMentions.input.Type) {
    if (input.project !== undefined) {
      if (input.thread !== undefined) return emptyWalk

      return yield* projectFiles(input.project).pipe(Effect.orElseSucceed(() => emptyWalk))
    }
    const scope = yield* searchBase(undefined, input.thread)
    if (!scope.directory) return yield* notFound(scope.target, 'as a directory')

    return yield* walkIn(scope)
  })

  /**
   * The composer's \`@\` completion: the same walk as fs.glob (so .gitignore, nested rules, VCS and dependency
   * directories are honoured once), then the fuzzy ranking every palette uses. The whole filtered list is counted
   * before the cap, so a client can say what it left out.
   */
  const mentions = contribute(fsMentions).impl({
    name: 'mentions',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const walked = yield* mentionFiles(input)
        const ranked = Fuzzy.rank(walked.files, input.query ?? '')
        const limit = input.limit ?? limits.mentionResults

        return { paths: ranked.slice(0, limit), total: ranked.length, truncated: ranked.length > limit || !walked.complete }
      }),
  })

  const grep = contribute(fsGrep).impl({
    name: 'grep',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const ignoreCase = input.ignoreCase === true
        yield* Effect.try({
          try: () => GrepSearch.compile({ pattern: input.pattern, ignoreCase }),
          catch: error =>
            new InvalidPattern({
              pattern: input.pattern,
              message: String(error),
              hint: 'Fix the regular expression (JavaScript syntax); escape literal characters such as ( [ . * with a backslash.',
            }),
        })
        const include = input.include === undefined ? undefined : compileGlob(input.include)
        const scope = yield* searchBase(input.path)
        const walked = scope.directory ? yield* walkIn(scope) : { files: [scope.target.relative], complete: true }
        const files = walked.files.filter(file => !scope.directory || include === undefined || Glob.match(include, relativeTo(scope.base, file)))
        const limit = input.limit ?? limits.grepMatches
        const request = {
          root: scope.target.root,
          files,
          pattern: input.pattern,
          ignoreCase,
          limit,
          lineChars: limits.lineChars,
          fileBytes: limits.grepFileBytes,
        }
        const { grepChild } = options
        const { matches, total } =
          grepChild === undefined || !GrepSearch.canRunAway(input.pattern)
            ? yield* GrepSearch.run(request).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
            : yield* grepChild({ request, timeoutMs: limits.grepMs }).pipe(
                Effect.mapError(stopped =>
                  stopped.timedOut
                    ? new InvalidPattern({
                        pattern: input.pattern,
                        message: `${stopped.message}: this pattern takes too long on these files`,
                        hint: 'Search fewer files with path or include, or simplify the pattern: a repeat inside a repeated group, such as (a+)+, can take hours on one line; a+ finds the same lines.',
                      })
                    : new FsFailure({
                        path: scope.target.relative,
                        message: `the search process failed: ${stopped.message}`,
                        hint: 'Run the search again. A pattern without repeats or groups (plain text) is searched without that process.',
                      }),
                ),
              )

        return { matches, total, truncated: total > limit || !walked.complete }
      }),
  })

  /** One image as base64, for a client to draw, in the thread it names (`resolveIn`). */
  const readImage = contribute(fsReadImage).impl({
    name: 'read-image',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        // The past is read in the workspace alone, as a write is: a read root's history is another repository's.
        const target = yield* resolvePicture(input.path, input.thread, true, input.revision === undefined ? 'read' : 'write')
        const mediaType = imageTypes.get(path.extname(target.relative).toLowerCase())
        if (mediaType === undefined)
          return yield* new NotAnImage({ path: target.relative, hint: 'Only PNG, JPEG, WebP and GIF files are drawn; open other files with fs.read.' })
        if (input.revision !== undefined) {
          const held = yield* invoke(workspaceFileAt, { root: target.root, path: target.relative, revision: input.revision, maxBytes: limits.fileBytes })
          return { path: target.relative, mediaType, bytes: held.bytes, base64: held.base64 }
        }
        const info = yield* existingFile(target, 'and read it')
        const bytes = yield* fs.readFile(target.absolute).pipe(Effect.mapError(toFsFailure(target.relative)))

        return { path: target.relative, mediaType, bytes: Number(info.size), base64: Base64.encode(bytes) }
      }),
  })

  /** Nothing here keeps a history: a plugin that does (the workspace's git and jj) answers instead. */
  const fileAt = contribute(workspaceFileAt).impl({
    name: 'no-history',
    strength: 'default',
    run: ({ path: file }) =>
      Effect.fail(
        new FsFailure({
          path: file,
          message: 'no version history is available here',
          hint: 'Turn on the workspace plugin, which reads git and jj repositories.',
        }),
      ),
  })

  /** Many images at once, for a page marking its broken links: `readImage`'s checks, its refusal per path, no bytes read. */
  const checkImages = contribute(fsCheckImages).impl({
    name: 'check-images',
    strength: 'default',
    run: input =>
      Effect.forEach(
        input.paths,
        imagePath => {
          const refused = (problem: PathOutsideWorkspace | FileNotFound | NotAFile | NotAnImage | FileTooLarge | FsFailure) =>
            Effect.succeed({ path: imagePath, problem })
          return Effect.gen(function* () {
            const target = yield* resolvePicture(imagePath, input.thread)
            if (!imageTypes.has(path.extname(target.relative).toLowerCase()))
              return yield* new NotAnImage({ path: target.relative, hint: 'Only PNG, JPEG, WebP and GIF files are drawn; open other files with fs.read.' })
            yield* existingFile(target, 'and read it')

            return { path: imagePath, problem: null }
          }).pipe(
            Effect.catchTags({
              PathOutsideWorkspace: refused,
              FileNotFound: refused,
              NotAFile: refused,
              NotAnImage: refused,
              FileTooLarge: refused,
              FsFailure: refused,
            }),
          )
        },
        { concurrency: 8 },
      ).pipe(Effect.map(images => ({ images }))),
  })

  /** One folder of a file tree: its entries one level deep, ignored ones marked rather than hidden (VS Code dims them). */
  const list = contribute(fsList).impl({
    name: 'list',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const target = yield* resolveIn(input.path ?? '.', input.thread, 'read')
        const info = yield* statOf(target)
        if (Option.isNone(info)) return yield* notFound(target, 'and list it')
        if (info.value.type !== 'Directory')
          return yield* new NotAFile({ path: target.relative, hint: `${target.relative} is a file, not a folder: open it with fs.readText or fs.read.` })
        const base = target.relative === '.' ? '' : target.relative
        const rules = yield* ignoreRules({ root: target.root, base }).pipe(Effect.mapError(toFsFailure(target.relative)))
        const read = yield* fs.readDirectoryEntries(target.absolute).pipe(Effect.mapError(toFsFailure(target.relative)))

        const entries = read
          .filter(entry => !(entry.type === 'Directory' && vcsDirectories.has(entry.name)))
          .map((entry): FsEntry => {
            const directory = entry.type === 'Directory'
            const relative = base === '' ? entry.name : `${base}/${entry.name}`
            return {
              name: entry.name,
              kind: kindOf(entry.type),
              ignored: (directory && isDependencyDirectory(entry.name)) || isIgnored(rules, relative, directory),
            }
          })
          .toSorted(treeOrder)
        const offset = input.offset ?? 0
        const end = offset + limits.listEntries
        return { path: target.relative, entries: entries.slice(offset, end), total: entries.length, truncated: entries.length > end }
      }),
  })

  /** One whole text file for a client's viewer, recording the caller's receipt so its save checks for a change since. */
  const readWhole = contribute(fsReadText).impl({
    name: 'read-text',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const target = yield* resolveIn(input.path, input.thread, 'read', true)
        const info = yield* existingFile(target, 'and open it')
        const { text, sha256 } = yield* readText(target)
        yield* ledger.record(target.absolute, info, sha256)

        return { path: target.relative, text, bytes: Number(info.size), modifiedAt: Option.getOrNull(info.mtime)?.getTime() ?? null }
      }),
  })

  /** One entry's change stamp, from the platform `stat` a watcher compares beside its events. */
  interface WatchStamp {
    readonly type: FileSystem.File.Type
    readonly size: number
    readonly modified: number | null
    readonly inode: bigint | null
  }

  const watchStampOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(info =>
        Option.some<WatchStamp>({
          type: info.type,
          size: Number(info.size),
          modified: Option.getOrNull(Option.map(info.mtime, date => date.getTime())),
          inode: Option.getOrNull(info.ino),
        }),
      ),
      Effect.catchIf(isNotFound, () => Effect.succeed(Option.none<WatchStamp>())),
      Effect.orElseSucceed(() => Option.none<WatchStamp>()),
    )

  const sameWatchStamp = (left: Option.Option<WatchStamp>, right: Option.Option<WatchStamp>) => {
    if (Option.isNone(left)) return Option.isNone(right)
    if (Option.isNone(right)) return false
    const a = left.value
    const b = right.value
    return a.type === b.type && a.size === b.size && a.modified === b.modified && a.inode === b.inode
  }

  const listWatched = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.map(names => Option.some<ReadonlyArray<string>>(names)),
      Effect.catchIf(isNotFound, () => Effect.succeed(Option.none<ReadonlyArray<string>>())),
      Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()),
    )

  /** How often a watcher compares stamps beside its events, from `options.watchLookEvery`. */
  const watchLookEvery = options.watchLookEvery ?? '1 second'

  /**
   * One file or one folder, followed for a client that shows it. A file is watched through its folder and its events
   * matched by name: an editor that saves by writing a temporary file and renaming it over replaces the inode a file
   * watcher would hold. `Ready` waits on the watcher's own installed signal, so a change after it always reports.
   *
   * The platform watcher is the fast path: beside its events a stamp check once a second publishes a change the
   * watcher missed, as the config store does for its documents.
   */
  const watch = contribute(fsWatch).impl({
    name: 'watch',
    strength: 'default',
    run: input =>
      Stream.unwrap(
        Effect.gen(function* () {
          const target = yield* resolveIn(input.path ?? '.', input.thread)
          const info = yield* statOf(target)
          if (Option.isNone(info)) return yield* notFound(target, 'and watch it')
          const folder = info.value.type === 'Directory'
          const watched = folder ? target.absolute : path.dirname(target.absolute)
          const name = path.basename(target.absolute)
          const installed = yield* Deferred.make<void>()

          let fileSeen = yield* watchStampOf(target.absolute)
          // Entries of the watched folder: `null` is one that was there when the watcher started and is not stamped yet.
          let entries = new Map<string, Option.Option<WatchStamp> | null>()
          let present = folder
          let turn = 0
          if (folder) {
            const names = yield* listWatched(watched)
            for (const entry of Option.getOrElse(names, () => [])) entries.set(entry, null)
          }

          const observeFile = watchStampOf(target.absolute).pipe(
            Effect.map(now => {
              if (sameWatchStamp(fileSeen, now)) return false
              fileSeen = now
              return true
            }),
          )
          /** Lists what the folder holds now and stamps one entry: a forced event's entry, or the next one in turn. */
          const observeFolder = (forced: string | undefined, rotate: boolean) =>
            Effect.gen(function* () {
              let moved = false
              const listed = yield* listWatched(watched)
              if (Option.isNone(listed)) {
                if (present || entries.size > 0) moved = true
                present = false
                entries = new Map()
                return moved
              }
              if (!present) {
                present = true
                moved = true
              }
              const names = listed.value
              const listedNames = new Set(names)
              for (const known of entries.keys()) {
                if (listedNames.has(known)) continue
                entries.delete(known)
                moved = true
              }
              const added = names.filter(entry => !entries.has(entry))
              if (added.length > 0) {
                const stamps = yield* Effect.forEach(added, entry => watchStampOf(path.join(watched, entry)))
                for (const [index, entry] of added.entries()) entries.set(entry, stamps[index] ?? Option.none())
                moved = true
              }
              const forcedName = forced === undefined ? undefined : path.basename(forced)
              if (forcedName !== undefined && entries.has(forcedName)) {
                const before = entries.get(forcedName) ?? null
                const after = yield* watchStampOf(path.join(watched, forcedName))
                if (before !== null && !sameWatchStamp(before, after)) moved = true
                entries.set(forcedName, after)
              } else if (!moved && rotate && entries.size > 0) {
                const known = [...entries.keys()]
                const chosen = known[turn % known.length]
                turn = (turn + 1) % known.length
                if (chosen !== undefined) {
                  const before = entries.get(chosen) ?? null
                  const after = yield* watchStampOf(path.join(watched, chosen))
                  if (before !== null && !sameWatchStamp(before, after)) moved = true
                  entries.set(chosen, after)
                }
              }

              return moved
            })

          const triggers = Stream.merge(
            fs.watch(watched, { onReady: () => Deferred.doneUnsafe(installed, Effect.void) }).pipe(
              Stream.filter(event => folder || event.path === watched || path.basename(event.path) === name),
              Stream.map(event => ({ _tag: 'Event' as const, path: event.path })),
              Stream.mapError(toFsFailure(target.relative)),
            ),
            Stream.tick(watchLookEvery).pipe(Stream.map(() => ({ _tag: 'Look' as const, path: '' }))),
          )
          const changes = triggers.pipe(
            Stream.mapEffect(trigger =>
              Effect.map(
                trigger._tag === 'Event'
                  ? folder
                    ? observeFolder(trigger.path, false)
                    : observeFile.pipe(Effect.as(true))
                  : folder
                    ? observeFolder(undefined, true)
                    : observeFile,
                moved => (trigger._tag === 'Event' || moved ? [{ _tag: 'Changed' as const }] : []),
              ),
            ),
            Stream.flatMap(Stream.fromIterable),
          )
          return Stream.merge(Stream.fromEffect(Deferred.await(installed)).pipe(Stream.map(() => ({ _tag: 'Ready' as const }))), changes)
        }),
      ),
  })

  return [
    read,
    readImage,
    checkImages,
    fileAt,
    readWhole,
    write,
    edit,
    applyPatch,
    glob,
    mentions,
    grep,
    list,
    watch,
    ...(options.home === undefined ? [] : [openAnywhere, browseRoots, download, downloadBytes]),
  ]
})
