import { freeDiskBytes } from '@notrecode/storage/free-disk'
import { Effect, FileSystem, Option, Path } from 'effect'
import { ThreadProjectUnavailable } from './contracts.ts'
import { makeMessageArchive } from './message-archive.ts'
import { makePortableThreadsPlugin, type ThreadsOptions } from './portable.ts'

// Validate the real directory, but keep the named path so an editor's symlinked cwd still identifies the project.
const checkProject = Effect.fn('project check')(function* (project: string | undefined) {
  if (project === undefined) return undefined
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  if (Option.isNone(fs) || Option.isNone(path) || !path.value.isAbsolute(project)) return project
  const real = yield* fs.value.realPath(project).pipe(Effect.option)
  const info = Option.isNone(real) ? Option.none() : yield* fs.value.stat(real.value).pipe(Effect.option)
  if (Option.isNone(info))
    return yield* new ThreadProjectUnavailable({
      project,
      message: `${project} does not exist on the machine that records this thread`,
      hint: 'Pass --project with an existing directory on the server, or omit it to use the server’s own project.',
    })
  if (info.value.type !== 'Directory')
    return yield* new ThreadProjectUnavailable({
      project,
      message: `${project} is not a directory`,
      hint: 'Pass --project with the directory a thread’s tools and workspace resolve against.',
    })

  return project
})

export const makeThreadsPlugin = (options: ThreadsOptions = {}) =>
  makePortableThreadsPlugin({
    freeDiskBytes,
    ...options,
    checkProject,
    localFolders: true,
    messageArchive: options.messageArchive ?? makeMessageArchive(),
  })

/** Threads with the default options (FTS5 when the SQLite build has it). */
export const threadsPlugin = makeThreadsPlugin()
