import { Effect, FileSystem, Path, type PlatformError, Semaphore } from 'effect'
import { LandingWriteFailed } from './contracts.ts'

const sharedFiles = new Set(['known-reds.txt', 'flakes.txt', 'gates.jsonl'])

/** One per consumer, shared by its lanes. Remote transfers use private staging trees, never the live mirror. */
export const makeLandingMirror = Effect.fnUntraced(function* ({ state }: { readonly state: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lanes = yield* Semaphore.make(1)

  const directory = Effect.fnUntraced(function* (target: string) {
    yield* fs.makeDirectory(target, { recursive: true })
    if ((yield* fs.lstat(target)).type !== 'Directory') {
      return yield* new LandingWriteFailed({
        message: 'A landing mirror folder is a link or a non-folder.',
        hint: 'Use a private state folder without symbolic links, then retry the transfer.',
      })
    }
  })

  const replace = Effect.fnUntraced(function* (source: string, target: string) {
    const scratch = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(target), prefix: '.mirror-' })
    const next = path.join(scratch, 'next')
    yield* fs.copyFile(source, next)
    yield* fs.rename(next, target)
  }, Effect.scoped)

  const transfer = Effect.fn('landing mirror transfer')(function* (direction: 'pull' | 'seed', staging: string) {
    const source = direction === 'pull' ? staging : state
    const target = direction === 'pull' ? state : staging
    if (!(yield* fs.exists(source))) return
    if ((yield* fs.lstat(source)).type !== 'Directory') return
    const visit = Effect.fnUntraced(function* (relative: string): Effect.fn.Return<void, LandingWriteFailed | PlatformError.PlatformError> {
      const from = path.join(source, relative)
      const to = path.join(target, relative)
      yield* directory(to)
      yield* Effect.forEach(
        yield* fs.readDirectoryEntries(from),
        entry => {
          if (entry.type === 'Directory' && (relative !== '' || entry.name === 'test-map' || (direction === 'pull' && entry.name === 'gate-logs'))) {
            return visit(path.join(relative, entry.name))
          }
          if (entry.type === 'File' && (relative !== '' || sharedFiles.has(entry.name))) {
            return replace(path.join(from, entry.name), path.join(to, entry.name))
          }
          return Effect.void
        },
        { discard: true },
      )
    })
    yield* visit('')
  }, lanes.withPermit)

  return { pull: (runner: string) => transfer('pull', runner), seed: (standby: string) => transfer('seed', standby) }
})
