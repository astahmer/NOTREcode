import { Effect, FileSystem } from 'effect'
import type { ProgramPaths } from './programs.ts'

/**
 * Whose key it is. The approver key belongs to the person's home, so every installation on this Mac sees the same one,
 * a scratch installation too. The one that made it writes its data folder beside the key, and only that one removes it.
 */
export type KeyOwner =
  /** There is no key and no pinned machine. */
  | { readonly _tag: 'none' }
  | { readonly _tag: 'this' }
  | { readonly _tag: 'other'; readonly data: string }
  /** The key is there, but no installation is recorded for it. */
  | { readonly _tag: 'unknown' }

const present = (file: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(file).pipe(Effect.orElseSucceed(() => false)))

const recorded = Effect.fn('approved-command recorded installation')(function* (paths: ProgramPaths) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(paths.owner).pipe(Effect.orElseSucceed(() => ''))

  return text.trim() === '' ? undefined : text.trim()
})

/** The public key and its code, which only the installation that made the key was given. */
const holdsPublicKey = (paths: ProgramPaths) =>
  Effect.all([present(paths.approverKey), present(paths.approverCode)]).pipe(Effect.map(all => all.every(Boolean)))

export const keyOwnerOf = Effect.fn('approved-command key owner')(function* (paths: ProgramPaths): Effect.fn.Return<KeyOwner, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* present(paths.keyBlob)) && !(yield* present(paths.pinnedMachines))) return { _tag: 'none' }
  const data = yield* recorded(paths)
  if (data === undefined) return { _tag: 'unknown' }
  const real = (folder: string) => fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder))
  if ((yield* real(data)) === (yield* real(paths.data))) return { _tag: 'this' }
  // The installation was moved: its old folder is gone, and this one has the public key. A copy never gets here, because
  // the folder it was copied from is still there.
  if (!(yield* present(data)) && (yield* holdsPublicKey(paths))) return { _tag: 'this' }

  return { _tag: 'other', data }
})

/**
 * Records this installation, before the key is made, so no key exists without its owner. A key without a record is taken
 * over only by an installation that holds its public key.
 */
export const recordKeyOwner = Effect.fn('approved-command record key owner')(function* (paths: ProgramPaths, support: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* present(support))) {
    yield* fs.makeDirectory(support, { recursive: true })
    // The window refuses a folder others can read.
    yield* fs.chmod(support, 0o700)
  }
  yield* fs.writeFileString(paths.owner, `${paths.data}\n`, { mode: 0o600 })
})

/** Why this installation leaves the key alone, and the way on. */
export const notOwnerMessage = (owner: Extract<KeyOwner, { _tag: 'other' | 'unknown' }>, support: string) =>
  owner._tag === 'other'
    ? `The approval window's key on this Mac was made by another installation (its data is in ${owner.data}), so it is removed from there.`
    : `No installation is recorded for the approval window's key on this Mac (${support}). Run \`notre approved-command prepare …\` from the installation that made it: that records it, and then it can be removed from there.`
