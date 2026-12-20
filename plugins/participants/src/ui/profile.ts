import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import {
  AvatarColor,
  AvatarInput,
  AvatarMediaType,
  participantsAvatar,
  participantsGet,
  participantsList,
  participantsNickname,
  participantsSet,
  Profile,
  type ProfileKind,
} from '../contracts.ts'
import { PictureUnreadable, ShrinkPicture } from './shrink-picture.ts'

/**
 * Settings › You: how you appear to the people and agents sharing your threads, and what you call them. The top
 * half copies Linear's Settings › Profile (the picture first with Change and Remove, then the name, saved on its own;
 * initials stand in for a missing picture) with the three colors this installation draws presence and cursors in; the
 * People list copies a messenger's private contact name (Telegram, iOS Contacts): a nickname only you see, set and
 * cleared in place, for two agents or two people whose names collide.
 *
 * Every write is one participants operation, and its answer is the profile the section draws next.
 */

export const ProfileMessage = UiSchema.TaggedEnum({
  Loaded: { me: Profile, avatar: Schema.String },
  Failed: { message: Schema.String },
  PeopleLoaded: { people: Schema.Array(Profile) },
  PeopleFailed: { message: Schema.String },
  TypedName: { value: Schema.String },
  ClickedSaveName: {},
  ClickedResetName: {},
  PickedColor: { color: AvatarColor },
  PickedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  PictureRead: { avatar: AvatarInput },
  ClickedRemovePicture: {},
  Saved: { me: Profile, avatar: Schema.String },
  SaveRefused: { message: Schema.String },
  ClickedNickname: { participant: Schema.String },
  TypedNickname: { value: Schema.String },
  ClickedSaveNickname: {},
  ClickedClearNickname: { participant: Schema.String },
  CancelledNickname: {},
  Nicknamed: { profile: Profile },
  NicknameRefused: { message: Schema.String },
})
export type ProfileMessage = typeof ProfileMessage.Type

type Client = KernelClient['Service']

/** The picture of a profile as a `data:` URL, or `''` when it has none (initials stand in). */
const pictureOf = (client: Client, profile: Profile) =>
  profile.avatar === null
    ? Effect.succeed('')
    : client.invoke(participantsAvatar, { hash: profile.avatar.hash }).pipe(
        Effect.map(bytes => `data:${bytes.mediaType};base64,${bytes.base64}`),
        Effect.orElseSucceed(() => ''),
      )

export class LoadMe extends Command.Service<LoadMe>()('profile-settings/LoadMe', { args: {}, success: ProfileMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(participantsGet, {}).pipe(
          Effect.flatMap(me => Effect.map(pictureOf(client, me), avatar => ProfileMessage.Loaded({ me, avatar }))),
          Effect.catch(error => Effect.succeed(ProfileMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

export class LoadPeople extends Command.Service<LoadPeople>()('profile-settings/LoadPeople', { args: {}, success: ProfileMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(participantsList, {}).pipe(
          Effect.match({
            onSuccess: listed => ProfileMessage.PeopleLoaded({ people: listed.profiles }),
            onFailure: error => ProfileMessage.PeopleFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One `participants.set` with the one field a control changed: an omitted field stays, `null` resets it. */
const ProfileChange = Schema.Struct({
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  color: Schema.optionalKey(Schema.NullOr(AvatarColor)),
  avatar: Schema.optionalKey(Schema.NullOr(AvatarInput)),
})

export class SaveProfile extends Command.Service<SaveProfile>()('profile-settings/SaveProfile', { args: { change: ProfileChange }, success: ProfileMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ change }: { readonly change: typeof ProfileChange.Type }) =>
        client.invoke(participantsSet, change).pipe(
          // Every face already drawn on this page (a comment's author, a team member) reads the saved picture now (M37).
          Effect.tap(() => ProfilePictures.changed),
          Effect.flatMap(me => Effect.map(pictureOf(client, me), avatar => ProfileMessage.Saved({ me, avatar }))),
          Effect.catch(error => Effect.succeed(ProfileMessage.SaveRefused({ message: describeError(error) }))),
        )
    }),
  )
}

export class SaveNickname extends Command.Service<SaveNickname>()('profile-settings/SaveNickname', {
  args: { participant: Schema.String, name: Schema.NullOr(Schema.String) },
  success: ProfileMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ participant, name }: { readonly participant: string; readonly name: string | null }) =>
        client.invoke(participantsNickname, { participant, name }).pipe(
          Effect.match({
            onSuccess: profile => ProfileMessage.Nicknamed({ profile }),
            onFailure: error => ProfileMessage.NicknameRefused({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const isMediaType = Schema.is(AvatarMediaType)

/**
 * The picked image as the base64 `participants.set` takes. A photo over the server's limit is shrunk here first (a
 * 256 px square, re-encoded until it fits: `shrink-picture.ts`) instead of being refused; the server sniffs the bytes
 * and checks the size again.
 */
export class ReadPicture extends Command.Service<ReadPicture>()('profile-settings/ReadPicture', {
  args: { file: Schema.instanceOf(File) },
  success: ProfileMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ file }: { readonly file: File }) =>
      ShrinkPicture.of(file).pipe(
        Effect.flatMap(blob =>
          Effect.map(
            Effect.tryPromise({
              try: () => blob.arrayBuffer(),
              catch: cause => new PictureUnreadable({ message: `the image could not be read: ${String(cause)}`, hint: 'Pick it again.' }),
            }),
            buffer => ({
              mediaType: blob.type,
              base64: Base64.encode(new Uint8Array(buffer)),
            }),
          ),
        ),
        Effect.map(({ mediaType, base64 }) =>
          isMediaType(mediaType)
            ? ProfileMessage.PictureRead({ avatar: { mediaType, base64 } })
            : ProfileMessage.SaveRefused({ message: 'Pick a PNG, JPEG or WebP image.' }),
        ),
        Effect.orElseSucceed(() => ProfileMessage.SaveRefused({ message: 'The image could not be read: pick another one.' })),
      ),
    ),
  )
}

const kindWords = { human: 'Person', agent: 'Agent', device: 'Device', peer: 'Installation', service: 'Service' } satisfies Record<ProfileKind, string>
const colorWords = { cobalt: 'Blue', green: 'Green', ink: 'Ink' } satisfies Record<AvatarColor, string>
const colors: ReadonlyArray<AvatarColor> = ['cobalt', 'green', 'ink']

const tone = {
  cobalt: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  green: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
  ink: css.class({ backgroundColor: 'bg-muted', color: 'fg' }),
} satisfies Record<AvatarColor, string>

/** A swatch's dot: the color at full strength, so three choices read apart in both schemes. */
const dotTone = {
  cobalt: css.class({ backgroundColor: 'accent' }),
  green: css.class({ backgroundColor: 'success' }),
  ink: css.class({ backgroundColor: 'fg' }),
} satisfies Record<AvatarColor, string>

const styles = {
  card: css.class({ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0, flexWrap: 'wrap' }),
  avatar: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    borderRadius: 'round',
    overflow: 'hidden',
    fontWeight: 'medium',
    userSelect: 'none',
  }),
  avatarLarge: css.class({ width: '64px', height: '64px', fontSize: 'lg' }),
  avatarSmall: css.class({ width: '28px', height: '28px', fontSize: 'xs' }),
  picture: css.class({ width: '100%', height: '100%', objectFit: 'cover' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, maxWidth: '360px', fontSize: 'sm', color: 'fg-muted' }),
  inline: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }),
  swatches: css.class({ display: 'flex', gap: 1, alignItems: 'center' }),
  swatch: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    minHeight: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-checked="true"]': { borderColor: 'accent' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: '44px' },
  }),
  picker: css.class({ position: 'relative', cursor: 'pointer', '&:focus-within': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' } }),
  fileInput: css.class({ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, cursor: 'pointer' }),
  dot: css.class({ width: '12px', height: '12px', borderRadius: 'round' }),
  person: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0, flex: '1 1 0' }),
}

const Model = Schema.Struct({
  me: Schema.NullOr(Profile),
  avatar: Schema.String,
  error: Schema.String,
  name: Schema.String,
  busy: Schema.Boolean,
  saveError: Schema.String,
  people: Schema.Array(Profile),
  peopleLoaded: Schema.Boolean,
  peopleError: Schema.String,
  editing: Schema.String,
  nickname: Schema.String,
  nicknameError: Schema.String,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'ProfileSettings', model: Model, message: ProfileMessage, events: IslandEvents })

/** The name field starts on the name a person set, empty while the default stands (the default is its placeholder). */
const ownName = (me: Profile) => (me.source === 'custom' ? me.name : '')

const avatarView = Def.fragment((h, profile: Profile, picture: string, small: boolean) =>
  h.span
    .attr('aria-hidden', 'true')
    .class(classes(styles.avatar, small ? styles.avatarSmall : styles.avatarLarge, tone[profile.color]))
    .children(picture === '' ? profile.initials : h.img.attr('src', picture).attr('alt', '').class(styles.picture)),
)

const meView = Def.fragment((h, model: Model, me: Profile) =>
  h.div.class(panelClasses.section).children(
    h.div
      .attr('data-profile-me', me.participant)
      .class(styles.card)
      .children(
        avatarView(h, me, model.avatar, false),
        h.div.class(styles.inline).children(
          // A native file input inside its label: Enter, Space and a click open the picker, and its `change` carries the file.
          h.label
            .attr('data-action', 'change-picture')
            .class(classes(buttonClasses.secondarySm, styles.picker))
            .children(
              me.avatar === null ? 'Upload picture' : 'Change picture',
              h.input
                .attr('id', 'profile-picture')
                .attr('type', 'file')
                .attr('accept', 'image/png,image/jpeg,image/webp')
                .class(styles.fileInput)
                .disabled(model.busy)
                .value('')
                .on('change', ({ files }) => ProfileMessage.PickedFiles({ files: [...files] })),
            ),
          me.avatar === null
            ? []
            : h.button
                .attr('type', 'button')
                .attr('data-action', 'remove-picture')
                .class(buttonClasses.ghostSm)
                .disabled(model.busy)
                .on('click', () => ProfileMessage.ClickedRemovePicture())
                .children('Remove'),
        ),
      ),
    h.label.class(styles.field).children(
      'Display name',
      h.div.class(styles.inline).children(
        h.input
          .attr('id', 'profile-name')
          .attr('type', 'text')
          .attr('maxlength', '60')
          .attr('autocomplete', 'name')
          .attr('placeholder', me.defaultName)
          .class(panelClasses.input)
          .value(model.name)
          .on('input', ({ value }) => ProfileMessage.TypedName({ value }))
          .on('keydown', ({ key }) => (key === 'Enter' ? ProfileMessage.ClickedSaveName() : undefined)),
      ),
    ),
    h.div.class(styles.inline).children(
      h.button
        .attr('type', 'button')
        .attr('data-command', participantsSet.id)
        .class(buttonClasses.primarySm)
        .disabled(model.busy || model.name.trim() === ownName(me))
        .on('click', () => ProfileMessage.ClickedSaveName())
        .children('Save name'),
      me.source === 'custom'
        ? h.button
            .attr('type', 'button')
            .attr('data-action', 'reset-name')
            .class(buttonClasses.ghostSm)
            .disabled(model.busy)
            .on('click', () => ProfileMessage.ClickedResetName())
            .children('Use default name')
        : [],
    ),
    h.div.class(styles.field).children(
      h.span.attr('id', 'profile-color-label').children('Color'),
      h.div
        .attr('role', 'radiogroup')
        .attr('aria-labelledby', 'profile-color-label')
        .class(styles.swatches)
        .children(
          ...colors.map(color =>
            h.button
              .key(color)
              .attr('type', 'button')
              .attr('role', 'radio')
              .attr('aria-checked', String(me.color === color))
              .attr('data-color', color)
              .class(styles.swatch)
              .disabled(model.busy)
              .on('click', () => ProfileMessage.PickedColor({ color }))
              .children(h.span.attr('aria-hidden', 'true').class(classes(styles.dot, dotTone[color])), colorWords[color]),
          ),
        ),
    ),
    model.saveError === '' ? [] : h.p.attr('id', 'profile-error').attr('role', 'alert').class(inlineError).children(model.saveError),
  ),
)

const personView = Def.fragment((h, model: Model, person: Profile) =>
  h.li
    .key(person.participant)
    .attr('data-person', person.participant)
    .class(classes(panelClasses.row, model.editing === person.participant ? panelClasses.rowStack : ''))
    .children(
      h.div
        .class(styles.person)
        .children(
          avatarView(h, person, '', true),
          h.div
            .class(panelClasses.rowMain)
            .children(
              h.span.class(panelClasses.rowTitle).children(person.name),
              h.span
                .class(panelClasses.rowMeta)
                .children(person.nickname === null ? kindWords[person.kind] : `${kindWords[person.kind]} · your nickname for ${person.defaultName}`),
            ),
        ),
      model.editing === person.participant
        ? h.div.class(styles.inline).children(
            h.input
              .attr('id', 'profile-nickname')
              .attr('type', 'text')
              .attr('maxlength', '60')
              .attr('aria-label', `Nickname for ${person.defaultName}`)
              .attr('placeholder', person.defaultName)
              .class(panelClasses.input)
              .value(model.nickname)
              .on('input', ({ value }) => ProfileMessage.TypedNickname({ value }))
              .on('keydown', ({ key }) =>
                key === 'Enter' ? ProfileMessage.ClickedSaveNickname() : key === 'Escape' ? ProfileMessage.CancelledNickname() : undefined,
              ),
            h.button
              .attr('type', 'button')
              .attr('data-command', participantsNickname.id)
              .class(buttonClasses.primarySm)
              .disabled(model.busy || model.nickname.trim() === '')
              .on('click', () => ProfileMessage.ClickedSaveNickname())
              .children('Save'),
            h.button
              .attr('type', 'button')
              .class(buttonClasses.ghostSm)
              .disabled(model.busy)
              .on('click', () => ProfileMessage.CancelledNickname())
              .children('Cancel'),
          )
        : h.div.class(panelClasses.rowActions).children(
            person.nickname === null
              ? []
              : h.button
                  .attr('type', 'button')
                  .attr('data-action', 'clear-nickname')
                  .class(buttonClasses.ghostSm)
                  .disabled(model.busy)
                  .on('click', () => ProfileMessage.ClickedClearNickname({ participant: person.participant }))
                  .children('Clear'),
            h.button
              .attr('type', 'button')
              .attr('data-action', 'nickname')
              .class(buttonClasses.secondarySm)
              .disabled(model.busy)
              .on('click', () => ProfileMessage.ClickedNickname({ participant: person.participant }))
              .children(person.nickname === null ? 'Nickname…' : 'Rename…'),
          ),
    ),
)

/** The People list in its four states: refused, loading, nobody else, or the rows. */
const peopleBody = Def.fragment((h, model: Model) => {
  if (model.peopleError !== '') return h.p.attr('id', 'profile-people-error').class(panelClasses.note).children(model.peopleError)
  if (!model.peopleLoaded) return h.div.attr('aria-label', 'Loading people').class(panelClasses.skeleton).children(h.div.class(panelClasses.skeletonBar))
  if (model.people.length === 0) return h.p.class(panelClasses.note).children('Nobody else yet.')
  return h.ul
    .attr('id', 'profile-people')
    .attr('aria-label', 'People')
    .class(panelClasses.list)
    .children(...model.people.map(person => personView(h, model, person)))
})

const peopleView = Def.fragment((h, model: Model) =>
  h.section
    .attr('aria-labelledby', 'profile-people-title')
    .class(panelClasses.section)
    .children(
      h.div.class(panelClasses.sectionHead).children(h.h2.attr('id', 'profile-people-title').class(panelClasses.sectionTitle).children('People')),
      peopleBody(h, model),
      model.nicknameError === '' ? [] : h.p.attr('id', 'profile-nickname-error').attr('role', 'alert').class(inlineError).children(model.nicknameError),
    ),
)

const others = (people: ReadonlyArray<Profile>, me: Profile | null) => people.filter(person => person.participant !== me?.participant)

export const ProfileSettingsNoDeps = Def.make({
  init: $ =>
    $.set({
      me: null,
      avatar: '',
      error: '',
      name: '',
      busy: false,
      saveError: '',
      people: [],
      peopleLoaded: false,
      peopleError: '',
      editing: '',
      nickname: '',
      nicknameError: '',
    })
      .run(LoadMe.make())
      .run(LoadPeople.make()),
  update: {
    Loaded: ($, { me, avatar }) => $.evolve({ me, avatar, name: ownName(me), error: '', people: others($.model.people, me) }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    PeopleLoaded: ($, { people }) => $.evolve({ people: others(people, $.model.me), peopleLoaded: true, peopleError: '' }),
    PeopleFailed: ($, { message }) => $.evolve({ peopleLoaded: true, peopleError: message }),
    TypedName: ($, { value }) => $.evolve({ name: value }),
    ClickedSaveName: $ => {
      const me = $.model.me
      if (me === null || $.model.busy || $.model.name.trim() === ownName(me)) return $
      const name = $.model.name.trim()
      return $.evolve({ busy: true, saveError: '' }).run(SaveProfile.make({ change: { name: name === '' ? null : name } }))
    },
    ClickedResetName: $ => ($.model.busy ? $ : $.evolve({ busy: true, saveError: '' }).run(SaveProfile.make({ change: { name: null } }))),
    PickedColor: ($, { color }) =>
      $.model.busy || $.model.me?.color === color ? $ : $.evolve({ busy: true, saveError: '' }).run(SaveProfile.make({ change: { color } })),
    PickedFiles: ($, { files }) => {
      const [file] = files
      return file === undefined ? $ : $.evolve({ busy: true, saveError: '' }).run(ReadPicture.make({ file }))
    },
    PictureRead: ($, { avatar }) => $.run(SaveProfile.make({ change: { avatar } })),
    ClickedRemovePicture: $ => ($.model.busy ? $ : $.evolve({ busy: true, saveError: '' }).run(SaveProfile.make({ change: { avatar: null } }))),
    Saved: ($, { me, avatar }) => $.evolve({ me, avatar, name: ownName(me), busy: false, saveError: '' }),
    SaveRefused: ($, { message }) => $.evolve({ busy: false, saveError: message }),
    ClickedNickname: ($, { participant }) =>
      $.evolve({ editing: participant, nickname: $.model.people.find(person => person.participant === participant)?.nickname ?? '', nicknameError: '' }),
    TypedNickname: ($, { value }) => $.evolve({ nickname: value }),
    ClickedSaveNickname: $ =>
      $.model.busy || $.model.editing === '' || $.model.nickname.trim() === ''
        ? $
        : $.evolve({ busy: true, nicknameError: '' }).run(SaveNickname.make({ participant: $.model.editing, name: $.model.nickname.trim() })),
    ClickedClearNickname: ($, { participant }) =>
      $.model.busy ? $ : $.evolve({ busy: true, nicknameError: '' }).run(SaveNickname.make({ participant, name: null })),
    CancelledNickname: $ => $.evolve({ editing: '', nickname: '', nicknameError: '' }),
    Nicknamed: ($, { profile }) =>
      $.evolve({
        busy: false,
        editing: '',
        nickname: '',
        people: $.model.people.map(person => (person.participant === profile.participant ? profile : person)),
      }),
    NicknameRefused: ($, { message }) => $.evolve({ busy: false, nicknameError: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'profile-settings')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.page, phoneTargets))
      .children(
        model.error !== ''
          ? PanelParts.error(h, { message: model.error, id: 'profile-load-error' })
          : model.me === null
            ? h.div
                .attr('aria-label', 'Loading your profile')
                .class(panelClasses.skeleton)
                .children(h.div.class(panelClasses.skeletonBar), h.div.class(panelClasses.skeletonBar))
            : meView(h, model, model.me),
        peopleView(h, model),
      ),
})

export const ProfileSettingsEvents = IslandEvents

export const ProfileSettings = ProfileSettingsNoDeps.pipe(
  Component.provide([LoadMe.layer, LoadPeople.layer, SaveProfile.layer, SaveNickname.layer, ReadPicture.layer]),
)

export default { component: ProfileSettings, events: ProfileSettingsEvents } satisfies IslandModule
