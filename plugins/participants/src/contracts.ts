import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Participant profiles: a display name, a color, an optional avatar and a kind badge for every identity this
 * installation sees (a person, an agent, a paired device, a peer, a service), plus a local nickname each viewer may
 * override. A profile is plugin data, never a kernel field: `Participant` stays `{id, kind, installation?}`.
 *
 * Rows keyed `(participant, installation)`: `installation` is empty for an identity of this installation and holds the
 * peer's did for a profile another installation announced. Avatars are content-addressed bytes (`sha256:<hex>`) and no
 * URL field exists: nothing is ever fetched from the web, and a client without the avatar renders initials and color.
 */

export const ProfileKind = Schema.Literals(['human', 'agent', 'device', 'peer', 'service'])
export type ProfileKind = typeof ProfileKind.Type

/**
 * The palette the design preset ships a hue token for today (`cobalt`, `green`, `ink`). `amber`, `red` and `violet`
 * are semantic tokens; the palette grows when design adds non-semantic hues (lead decision, 2026-11-26).
 */
export const AvatarColor = Schema.Literals(['cobalt', 'green', 'ink'])
export type AvatarColor = typeof AvatarColor.Type

/** The image types an avatar accepts: sniffed from the bytes, never taken from the declared type or a URL. */
export const AvatarMediaType = Schema.Literals(['image/png', 'image/jpeg', 'image/webp'])
export type AvatarMediaType = typeof AvatarMediaType.Type

/** Where the resolved name came from: a viewer's nickname, the participant's own edit, a peer announcement, or a default. */
export const ProfileSource = Schema.Literals(['nickname', 'custom', 'peer', 'default'])
export type ProfileSource = typeof ProfileSource.Type

const Name = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(60))

const ParticipantId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/**
 * The largest base64 an avatar input may carry: the biggest `maxAvatarBytes` setting allows (256 KiB). The operation
 * checks the configured limit, so a smaller setting still fails with `ParticipantsInputInvalid` and its own hint.
 */
const MaxAvatarBase64 = Math.ceil((262_144 * 4) / 3) + 4

export const AvatarInput = Schema.Struct({
  mediaType: AvatarMediaType,
  base64: Schema.String.check(Schema.isMaxLength(MaxAvatarBase64)),
})
export type AvatarInput = typeof AvatarInput.Type

const ProfileAvatar = Schema.Struct({ hash: Schema.String, mediaType: AvatarMediaType })
type ProfileAvatar = typeof ProfileAvatar.Type

/**
 * Who an agent is on every surface (M33): its identity, unique across installations (`agent:<handle>@<installation
 * did>`, `agent-identity.ts`), the handle its turns act as, and the glyph and tone slot its square face wears (`''`:
 * the name's first letter; `null`: the slot the handle hashes to). Read from the agent directory for this installation's
 * agents; another installation's agent announces only a name, so it wears its letter and its handle's slot.
 */
export const ProfileAgent = Schema.Struct({
  identity: Schema.String,
  handle: Schema.String,
  glyph: Schema.String,
  tone: Schema.NullOr(Schema.Int),
})
export type ProfileAgent = typeof ProfileAgent.Type

/** The resolved view of one participant: what every renderer shows. */
export const Profile = Schema.Struct({
  participant: Schema.String,
  /** The peer installation a profile was announced from; `null` for an identity of this installation. */
  installation: Schema.NullOr(Schema.String),
  kind: ProfileKind,
  /** The name to show: nickname, then the participant's own, then a peer's announcement, then `defaultName`. */
  name: Schema.String,
  defaultName: Schema.String,
  source: ProfileSource,
  /** Only the calling viewer's nickname, never another viewer's. */
  nickname: Schema.NullOr(Schema.String),
  color: AvatarColor,
  avatar: Schema.NullOr(ProfileAvatar),
  initials: Schema.String,
  updatedAt: Schema.NullOr(Schema.Int),
  /**
   * The participant id behind a name that hides it (`Guest 2` for `guest:inv_…:2`), for the owner's tooltip; `null` for
   * any other caller, and when the name already is the id.
   */
  handle: Schema.NullOr(Schema.String),
  /** The agent this profile is (M33); `null` for anyone else. Optional so a profile from an older server still decodes. */
  agent: Schema.optionalKey(Schema.NullOr(ProfileAgent)),
})
export type Profile = typeof Profile.Type

export class ParticipantsDenied extends Schema.TaggedError<ParticipantsDenied>()('ParticipantsDenied', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ParticipantsNotFound extends Schema.TaggedError<ParticipantsNotFound>()('ParticipantsNotFound', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ParticipantsInputInvalid extends Schema.TaggedError<ParticipantsInputInvalid>()('ParticipantsInputInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ParticipantsStorageFailure extends Schema.TaggedError<ParticipantsStorageFailure>()('ParticipantsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const ParticipantsError = Schema.Union([ParticipantsDenied, ParticipantsNotFound, ParticipantsInputInvalid, ParticipantsStorageFailure])

/** The fields a profile write may carry: an omitted field is left as it is, `null` clears it back to the default. */
const profileUpdateFields = {
  name: Schema.optionalKey(Schema.NullOr(Name)),
  color: Schema.optionalKey(Schema.NullOr(AvatarColor)),
  avatar: Schema.optionalKey(Schema.NullOr(AvatarInput)),
}

export const participantsGet = defineOperation({
  id: 'participants.get',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'One participant’s profile: display name, kind badge, color, initials and optional avatar, plus where its name came from and the default it falls back to. Omitting `participant` answers the caller’s own profile. Read-only; a client reads the ids it already holds.',
  input: Schema.Struct({
    participant: Schema.optionalKey(
      ParticipantId.annotate({
        description: 'The participant id (an agent also by its identity, `agent:<handle>@<installation did>`); omit for the caller.',
      }),
    ),
  }),
  output: Profile,
  error: ParticipantsError,
})

export const participantsResolve = defineOperation({
  id: 'participants.resolve',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'Profiles for a page of participant ids, in the same order (at most 200): one call names every author of a thread page. An agent answers its identity, unique across installations (`agent:<handle>@<installation did>`), its glyph and its tone, and may be asked by that identity. Read-only.',
  input: Schema.Struct({ ids: Schema.Array(ParticipantId) }),
  output: Schema.Struct({ profiles: Schema.Array(Profile) }),
  error: ParticipantsError,
})

export const participantsSet = defineOperation({
  id: 'participants.set',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Edit the caller’s own profile: display name, color and avatar. The participant is the authenticated caller, never a field; `null` clears a field back to its default. A peer edits its profile at its home installation instead. Runs only when the person asked.',
  input: Schema.Struct(profileUpdateFields),
  output: Profile,
  error: ParticipantsError,
})

export const participantsSetFor = defineOperation({
  id: 'participants.setFor',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Edit a local identity’s profile for it (a token participant, a paired device, an agent), for the owner of the installation. A target that belongs to another installation is refused: it edits its own profile at home. Runs only when the person asked.',
  input: Schema.Struct({ participant: ParticipantId, ...profileUpdateFields }),
  output: Profile,
  error: ParticipantsError,
})

export const participantsNickname = defineOperation({
  id: 'participants.nickname',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Nickname a participant in the caller’s own view: only the caller sees it, and `null` removes it. Useful for two agents or two people whose default names collide. Runs only when the person asked.',
  input: Schema.Struct({ participant: ParticipantId, name: Schema.NullOr(Name) }),
  output: Profile,
  error: ParticipantsError,
})

export const participantsList = defineOperation({
  id: 'participants.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Every participant with a stored profile row, with the caller’s nicknames applied. This is installation-wide data (who exists here, and what other installations announced), so the server exposes it to an `@admin` token only. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ profiles: Schema.Array(Profile) }),
  error: ParticipantsError,
})

export const participantsAvatar = defineOperation({
  id: 'participants.avatar',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'An avatar’s bytes as base64, by the hash a profile carries. Only a hash some stored profile references is served, so the operation is no blob oracle; an unused hash fails as not found. Read-only.',
  input: Schema.Struct({ hash: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100)) }),
  output: Schema.Struct({ mediaType: AvatarMediaType, base64: Schema.String }),
  error: ParticipantsError,
})

export const participantsAnnounce = defineOperation({
  id: 'participants.announce',
  kind: 'mutation',
  description:
    'Another installation announces the signed caller’s own profile after it accepts a capability on a thread here. The caller is the authenticated peer, never a field; a local caller is refused, and so is a peer without the capability the federation allowlist checks. Runs only when that capability is accepted.',
  input: Schema.Struct({
    /** The thread the caller holds a capability on; the federation allowlist checks the capability against it. */
    resource: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
    ...profileUpdateFields,
  }),
  output: Schema.Struct({ participant: Schema.String, stored: Schema.Boolean }),
  error: ParticipantsError,
})

export const participantsWatch = defineOperation({
  id: 'participants.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['default', 'guest'],
  description:
    'Once on subscribing with no ids, then each time the profile of a participant the caller named changes here (its name, color or avatar set, set for it by the owner, announced by its installation, or nicknamed by the caller), with the ids that changed: what a live view follows to read `participants.resolve` again. At most 200 ids; a change written by another process shows at the view’s next read. Read-only.',
  input: Schema.Struct({ ids: Schema.Array(ParticipantId) }),
  output: Schema.Struct({ changed: Schema.Array(Schema.String) }),
  error: ParticipantsError,
})

export const operations = [
  participantsGet,
  participantsResolve,
  participantsSet,
  participantsSetFor,
  participantsNickname,
  participantsList,
  participantsAvatar,
  participantsAnnounce,
  participantsWatch,
]
