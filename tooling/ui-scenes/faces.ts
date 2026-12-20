import type { SceneFixtureEntry } from './contracts.ts'

/**
 * Profile pictures for a gallery scene (multiplayer M37): the people a scene shows, answered by `participants.resolve`
 * with a picture each and the picture itself by `participants.avatar`, so a comment's author, a team member or an inbox
 * row wears a face in the gallery as it does on a running installation. Three plain 32×32 portraits, one per person in
 * order; a scene with more people repeats them.
 */

/** A person a scene shows, as `ProfilePictures` reads them: a participant id and the installation it came from. */
export interface ScenePerson {
  readonly id: string
  /** `null` for a person of this installation, else the did of the peer installation the person came from. */
  readonly installation: string | null
  readonly name: string
}

const portraits = [
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAbElEQVR42mNwyztBU8QwasGoBfS04MOJVXBEZQuQjSbVGgayTSfSjoG2AL/pxNgxagGlFgz9VESPjEaPomK0uMaP5Iwq8CCKLMBvNJHWMFBoNEFrGKhlOi47GKhoOlY76GsB5aZj2jFqAUELAL6OxuSBjk2xAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAbElEQVR42mO4VGFDU8QwasGoBfS04MS0PDiisgXIRpNqDQPZphNpx0BbgN90YuwYtYBSC4Z+KqJHRqNHUTFaXONHeRpyeBBFFuA3mkhrGCg0mqA1DNQyHZcdDFQ0Hasd9LWActMx7Ri1gKAFAEJxkThbeMNSAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAbElEQVR42mOwmZZHU8QwasGoBfS04Nf1nXBEZQuQjSbVGgayTSfSjoG2AL/pxNgxagGlFgz9VESPjEaPomK0uMaPRAJs8CCKLMBvNJHWMFBoNEFrGKhlOi47GKhoOlY76GsB5aZj2jFqAUELANfXEmwhDlsZAAAAAElFTkSuQmCC',
]

/** The `participants.resolve` profile of one person, with the picture `participants.avatar` answers for `hash`. */
const profileOf = (person: ScenePerson, hash: string) => ({
  participant: person.id,
  installation: person.installation,
  kind: 'human',
  name: person.name,
  defaultName: person.name,
  source: 'custom',
  nickname: null,
  color: 'cobalt',
  avatar: { hash, mediaType: 'image/png' },
  initials: person.name.slice(0, 2).toUpperCase(),
  updatedAt: null,
  handle: null,
})

/** The fixtures that give `people` their pictures: one resolve for all of them, one avatar answer per picture. */
export const faceFixtures = (people: ReadonlyArray<ScenePerson>): ReadonlyArray<SceneFixtureEntry> => {
  const hashes = people.map((_, index) => `sha256:scene-face-${String(index % portraits.length)}`)
  return [
    { operation: 'participants.resolve', reply: { ok: true, output: { profiles: people.map((person, index) => profileOf(person, hashes[index] ?? '')) } } },
    ...[...new Set(hashes)].map((hash, index) => ({
      operation: 'participants.avatar',
      input: { hash },
      reply: { ok: true as const, output: { mediaType: 'image/png', base64: portraits[index % portraits.length] ?? '' } },
    })),
  ]
}
