import { participantsAvatar, participantsResolve } from '@notrecode/participants/contracts'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Deferred, Effect, Record, Stream } from 'effect'
import { PresenceKey } from '../contracts/heartbeat.ts'
import { Avatar, type Face } from './avatar.ts'

/**
 * Profile pictures in every presence face (M20). Each island already asks `participants.resolve` once per face for its
 * colour; the same answer carries the picture's hash, and the picture itself is fetched with `participants.avatar` once
 * per hash per page load, whatever the number of faces and islands: the header's stack and list, the rows, Here now, the
 * typing line and the reading marks all share this module's cache. A hash is the picture's content, so a changed picture
 * is a new hash and is fetched again; a failed fetch is forgotten, so a face drawn later may try again.
 *
 * The bytes become a `data:` URL, as the participants plugin's own profile settings draw them (`ui/profile.ts`).
 *
 * A face is keyed by presence's id for it, another installation's person `["<installation>","<id>"]` (D186), and is
 * resolved and followed by `PresenceKey.profileIdOf`, their did: their colour and picture are the same person's on every surface.
 */

type Client = KernelClient['Service']

/** What one resolve names per face: its colour, and its picture's hash when it has one. */
export interface Resolved {
  readonly colors: Record.ReadonlyRecord<string, string>
  readonly avatars: Record.ReadonlyRecord<string, string>
}

/** The model fields a face's picture is read from: each face's hash by participant, each picture's URL by hash. */
export interface Pictured {
  readonly avatars: Record.ReadonlyRecord<string, string>
  readonly pictures: Record.ReadonlyRecord<string, string>
}

/** The id a face is resolved and followed by: `PresenceKey.profileIdOf`, or its own key for a person who names nobody here (a colour only). */
const askedAs = (participant: string) => PresenceKey.profileIdOf(participant) ?? participant

/** Separates the ids `people` names: a comma is part of another installation's person's key. */
const separator = '\n'

/** The page's pictures by hash, each one read's answer; a read that failed answers `''` and is dropped. */
const pictures = new Map<string, Deferred.Deferred<string>>()

/** The picture helpers every presence island shares. */
export class AvatarPictures {
  /** One `participants.resolve`: each face's colour and, for a face with a picture, its hash. A refused read names none. */
  static readonly resolve = (client: Client, ids: ReadonlyArray<string>): Effect.Effect<Resolved> =>
    client.invoke(participantsResolve, { ids: [...new Set(ids.map(askedAs))] }).pipe(
      Effect.map(answer => {
        // Each face asked by another id (a peer's key, by its did) reads that id's answer, under its own key only.
        const aliased = ids.filter(id => askedAs(id) !== id)
        const borrowed = new Set(aliased.map(askedAs).filter(id => !ids.includes(id)))
        const byFace = (found: Record.ReadonlyRecord<string, string>) => ({
          ...Record.filter(found, (_, id) => !borrowed.has(id)),
          ...Object.fromEntries(
            aliased.flatMap((id): ReadonlyArray<readonly [string, string]> => {
              const value = found[askedAs(id)]
              return value === undefined ? [] : [[id, value]]
            }),
          ),
        })
        return {
          colors: byFace(Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.color]))),
          avatars: byFace(
            Object.fromEntries(answer.profiles.flatMap(profile => (profile.avatar === null ? [] : [[profile.participant, profile.avatar.hash]]))),
          ),
        }
      }),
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

  /**
   * The hashes an island has not asked for yet, each once, and its pictures with those marked as loading (`''`). `answered`
   * are the faces the resolve named (its colours' keys): their hash is replaced whole, so a picture its person removed
   * goes when they are resolved again (M44); a refused resolve names none and every face keeps what it drew.
   */
  static readonly unloaded = (model: Pictured, avatars: Record.ReadonlyRecord<string, string>, answered: ReadonlyArray<string> = []) => {
    const hashes = [...new Set(Object.values(avatars))].filter(hash => model.pictures[hash] === undefined)
    const kept = Record.filter(model.avatars, (_, participant) => !answered.includes(participant))
    return {
      avatars: { ...kept, ...avatars },
      pictures: { ...model.pictures, ...Object.fromEntries(hashes.map(hash => [hash, ''])) },
      hashes,
    }
  }

  /** The people among `faces`, each once and sorted: the ids a live island follows (an agent keeps its square); `''` for none. */
  static readonly people = (faces: ReadonlyArray<Face>) =>
    [...new Set(faces.filter(face => !Avatar.isAgent(face)).map(face => face.participant))].toSorted().join(separator)

  /** The face ids `people` joined, back as a list. */
  static readonly idsOf = (people: string): ReadonlyArray<string> => (people === '' ? [] : people.split(separator))

  /**
   * When a picture of the people `ids` names (`people`) may have changed (`ProfilePictures.changes`, M44): an island
   * resolves them again, so a face redraws a new picture with no reload. Each is followed by the id it is resolved by.
   */
  static readonly changes = <Msg>(ids: string, message: Msg) =>
    ProfilePictures.changes([...new Set(AvatarPictures.idsOf(ids).map(askedAs))]).pipe(Stream.as(message))

  /** A face's picture URL: `''` for an agent, a face without a picture, one still loading or one that failed. */
  static readonly urlOf = (model: Pictured, face: Face) => {
    if (Avatar.isAgent(face)) return ''
    const hash = model.avatars[face.participant]
    return hash === undefined ? '' : (model.pictures[hash] ?? '')
  }
}
