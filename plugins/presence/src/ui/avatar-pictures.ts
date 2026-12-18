import { participantsAvatar, participantsResolve } from '@notrecode/participants/contracts'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect } from 'effect'
import { Avatar, type Face } from './avatar.ts'

/**
 * Profile pictures in every presence face (M20). Each island already asks `participants.resolve` once per face for its
 * colour; the same answer carries the picture's hash, and the picture itself is fetched with `participants.avatar` once
 * per hash per page load, whatever the number of faces and islands: the header's stack and list, the rows, Here now, the
 * typing line and the reading marks all share this module's cache. A hash is the picture's content, so a changed picture
 * is a new hash and is fetched again; a failed fetch is forgotten, so a face drawn later may try again.
 *
 * The bytes become a `data:` URL, as the participants plugin's own profile settings draw them (`ui/profile.ts`).
 */

type Client = KernelClient['Service']

/** What one resolve names per face: its colour, and its picture's hash when it has one. */
export interface Resolved {
  readonly colors: Readonly<Record<string, string>>
  readonly avatars: Readonly<Record<string, string>>
}

/** The model fields a face's picture is read from: each face's hash by participant, each picture's URL by hash. */
export interface Pictured {
  readonly avatars: Readonly<Record<string, string>>
  readonly pictures: Readonly<Record<string, string>>
}

/** The page's pictures by hash, each one read's answer; a read that failed answers `''` and is dropped. */
const pictures = new Map<string, Deferred.Deferred<string>>()

/** The picture helpers every presence island shares. */
export class AvatarPictures {
  /** One `participants.resolve`: each face's colour and, for a face with a picture, its hash. A refused read names none. */
  static readonly resolve = (client: Client, ids: ReadonlyArray<string>): Effect.Effect<Resolved> =>
    client.invoke(participantsResolve, { ids }).pipe(
      Effect.map(answer => ({
        colors: Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.color])),
        avatars: Object.fromEntries(answer.profiles.flatMap(profile => (profile.avatar === null ? [] : [[profile.participant, profile.avatar.hash]]))),
      })),
      Effect.orElseSucceed(() => ({ colors: {}, avatars: {} })),
    )

  /** The picture behind `hash` as a `data:` URL, `''` when it cannot be read: fetched once per page, shared by every island. */
  static readonly load = (client: Client, hash: string): Effect.Effect<string> =>
    Effect.suspend(() => {
      const known = pictures.get(hash)
      if (known !== undefined) return Deferred.await(known)
      // The first face to ask reads it; every other face, in any island, waits for that one answer.
      const answer = Deferred.makeUnsafe<string>()
      pictures.set(hash, answer)
      return client.invoke(participantsAvatar, { hash }).pipe(
        Effect.map(bytes => `data:${bytes.mediaType};base64,${bytes.base64}`),
        Effect.orElseSucceed(() => ''),
        // A read that failed, or an island gone before it answered, is forgotten: a face drawn later asks again.
        Effect.onExit(exit =>
          Effect.sync(() => {
            const url = exit._tag === 'Success' ? exit.value : ''
            if (url === '') pictures.delete(hash)
            Deferred.doneUnsafe(answer, Effect.succeed(url))
          }),
        ),
      )
    })

  /** The hashes an island has not asked for yet, each once, and its pictures with those marked as loading (`''`). */
  static readonly unloaded = (model: Pictured, avatars: Readonly<Record<string, string>>) => {
    const hashes = [...new Set(Object.values(avatars))].filter(hash => model.pictures[hash] === undefined)
    return {
      avatars: { ...model.avatars, ...avatars },
      pictures: { ...model.pictures, ...Object.fromEntries(hashes.map(hash => [hash, ''])) },
      hashes,
    }
  }

  /** A face's picture URL: `''` for an agent, a face without a picture, one still loading or one that failed. */
  static readonly urlOf = (model: Pictured, face: Face) => {
    if (Avatar.isAgent(face)) return ''
    const hash = model.avatars[face.participant]
    return hash === undefined ? '' : (model.pictures[hash] ?? '')
  }
}
