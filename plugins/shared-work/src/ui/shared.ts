import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { endsIn } from '@notrecode/workstream/sources'
import { Effect, Option, Redacted, Schema } from 'effect'
import {
  sharedConnect,
  sharedDisconnect,
  sharedHandIn,
  sharedInvite,
  sharedJoin,
  sharedList,
  sharedOpenTasks,
  sharedPreview,
  sharedShare,
  sharedTake,
} from '../contracts.ts'

/**
 * Shared, one step inside Workstreams (`workstream.pages`): the tasks a maintainer shared, who holds which and until
 * when, Take on a free one and Hand in its pull request. Not connected, it asks for the service's address, the workspace
 * and the token's `secret:` reference. Borrowed: Linear's My Issues next to the team's issues (a separate view one step
 * in), Todoist's shared projects (the same rows as your own), GitHub's assignee avatar on a row. Placement council
 * 2026-12-31: unanimous for this page, with the claim's time left on a held row and 44 px targets on a phone.
 */

const Listed = sharedList.output
type Listed = typeof Listed.Type
type Row = Listed['items'][number]

const OpenTasks = sharedOpenTasks.output
type OpenTasks = typeof OpenTasks.Type

/**
 * One contributor invitation as the page shows it: the masked link, and when it ends. The link stays a `Redacted` in the
 * message and in the model, whose encoded side is the marker alone: page state is data a replay, an export or a log may
 * hold, and only the field that draws it reads the value out.
 */
const Invitation = Schema.Struct({
  link: Schema.Redacted(Schema.String).annotate({ description: 'The invitation link: show it once, in a masked field, and send it privately.' }),
  endsAt: Schema.Int,
})
type Invitation = typeof Invitation.Type

/** The reviewed text of the chosen tasks: what Share sends, bound to the exact lines the person read. */
const Reviewed = sharedPreview.output
type Reviewed = typeof Reviewed.Type

/** A claim this page took, so its row offers Hand in: the service names the holder, not who is asking. */
const Taken = Schema.Struct({ item: Schema.String, epoch: Schema.String, number: Schema.Int })

/**
 * Where this island is mounted: the page behind the Workstreams entry, or the entry itself, which adds the free count to
 * its title (`Shared · 3 free`) and nothing else. The page's own drawing never changes with it.
 */
const Place = Schema.Literals(['page', 'entry'])

export const SharedMessage = UiSchema.TaggedEnum({
  /** `place` is where the answer is drawn: the page, or the Workstreams entry beside its title. */
  GotList: { list: Listed, place: Schema.optionalKey(Place) },
  ListFailed: { message: Schema.String, place: Schema.optionalKey(Place) },
  /** Nothing joined or connected yet: the invite field, not a failure. */
  NotJoined: { place: Schema.optionalKey(Place) },
  PressedJoinInstead: {},
  TypedLink: { value: Schema.String },
  PressedJoin: {},
  JoinFailed: { message: Schema.String },
  PressedManual: {},
  TypedAddress: { value: Schema.String },
  TypedWorkspace: { value: Schema.String },
  TypedAlias: { value: Schema.String },
  PressedConnect: {},
  Connected: {},
  ConnectFailed: { message: Schema.String },
  PressedTake: { item: Schema.String },
  TookAnswer: { item: Schema.String, taken: Schema.NullOr(Taken), notice: Schema.String },
  TypedPullRequest: { item: Schema.String, value: Schema.String },
  PressedHandIn: { item: Schema.String },
  HandedIn: { item: Schema.String, notice: Schema.String },
  PressedRefresh: {},
  PressedDisconnect: {},
  Disconnected: {},
  /** The maintainer's chooser: the open tasks of this project, the ones picked, and their reviewed public text. */
  GotChoices: { items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) },
  ChoicesFailed: { message: Schema.String },
  ToggledChoice: { item: Schema.String },
  Reviewed: { review: Reviewed },
  ReviewRefused: { message: Schema.String },
  PressedShareChoices: {},
  SharedChoices: { notice: Schema.String },
  ShareChoicesFailed: { message: Schema.String },
  /** The maintainer's invitation: one login, then the link once in its protected field. */
  TypedInvitee: { value: Schema.String },
  PressedInvite: {},
  Invited: { invitation: Invitation },
  InviteFailed: { message: Schema.String },
  ToggledInvitation: {},
})
type SharedMessage = typeof SharedMessage.Type

export class ReadShared extends Command.Service<ReadShared>()('shared-work/ReadShared', { args: {}, success: SharedMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // Read once per mount: the Workstreams entry and the page behind it are two mounts of this one island. A host that
      // hands over no params (a scene, a page outside the panel) draws the page.
      const params = yield* Effect.serviceOption(IslandParams)
      const place: typeof Place.Type = Option.isSome(params) && params.value['place'] === 'entry' ? 'entry' : 'page'

      return () =>
        client.invoke(sharedList, {}).pipe(
          Effect.match({
            onSuccess: list => SharedMessage.GotList({ list, place }),
            onFailure: error =>
              error._tag === 'SharedWorkFailure' && error.notConnected === true
                ? SharedMessage.NotJoined({ place })
                : SharedMessage.ListFailed({ message: describeError(error), place }),
          }),
        )
    }),
  )
}

export class ConnectShared extends Command.Service<ConnectShared>()('shared-work/ConnectShared', {
  args: { address: Schema.String, workspace: Schema.String, alias: Schema.String },
  success: SharedMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        client.invoke(sharedConnect, input).pipe(
          Effect.match({
            onSuccess: () => SharedMessage.Connected(),
            onFailure: error => SharedMessage.ConnectFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class TakeShared extends Command.Service<TakeShared>()('shared-work/TakeShared', {
  args: { item: Schema.String, operation: Schema.String },
  success: SharedMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ item, operation }) =>
        client.invoke(sharedTake, { item, operation }).pipe(
          Effect.match({
            onSuccess: answer =>
              answer._tag === 'Granted'
                ? SharedMessage.TookAnswer({ item, taken: { item, epoch: answer.epoch, number: answer.claim.number }, notice: '' })
                : answer._tag === 'Held'
                  ? SharedMessage.TookAnswer({ item, taken: null, notice: `${answer.claim.holder} took it first. Choose another task.` })
                  : SharedMessage.TookAnswer({ item, taken: null, notice: `The service refused it (${answer.reason}). Refresh and choose another task.` }),
            onFailure: error => SharedMessage.TookAnswer({ item, taken: null, notice: describeError(error) }),
          }),
        )
    }),
  )
}

export class HandInShared extends Command.Service<HandInShared>()('shared-work/HandInShared', {
  args: { item: Schema.String, epoch: Schema.String, number: Schema.Int, pullRequest: Schema.Int },
  success: SharedMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        client.invoke(sharedHandIn, input).pipe(
          Effect.match({
            onSuccess: answer =>
              SharedMessage.HandedIn({
                item: input.item,
                notice: answer._tag === 'Granted' ? '' : `The service refused the hand-in (${answer.reason}). Refresh and check the claim.`,
              }),
            onFailure: error => SharedMessage.HandedIn({ item: input.item, notice: describeError(error) }),
          }),
        )
    }),
  )
}

/** The invite link goes over as a redacted value: no trace, log or error prints it, and the page forgets it once sent. */
export class JoinShared extends Command.Service<JoinShared>()('shared-work/JoinShared', { args: { link: Schema.String }, success: SharedMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ link }) =>
        client.invoke(sharedJoin, { link: Redacted.make(link) }).pipe(
          Effect.match({
            onSuccess: () => SharedMessage.Connected(),
            onFailure: error => SharedMessage.JoinFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class DisconnectShared extends Command.Service<DisconnectShared>()('shared-work/DisconnectShared', { args: {}, success: SharedMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(sharedDisconnect, {}).pipe(
          Effect.match({
            onSuccess: () => SharedMessage.Disconnected(),
            onFailure: error => SharedMessage.ListFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The open tasks a maintainer picks from (`sharedWork.openTasks`): read once, when a maintainer's list answers. */
export class ReadChoices extends Command.Service<ReadChoices>()('shared-work/ReadChoices', { args: {}, success: SharedMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(sharedOpenTasks, {}).pipe(
          Effect.match({
            onSuccess: answer => SharedMessage.GotChoices({ items: answer.items }),
            onFailure: error => SharedMessage.ChoicesFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The exact public text of what is picked: every press on a choice reviews the whole selection again. */
export class ReviewChoices extends Command.Service<ReviewChoices>()('shared-work/ReviewChoices', {
  args: { ids: Schema.Array(Schema.String) },
  success: SharedMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        client.invoke(sharedPreview, { ids }).pipe(
          Effect.match({
            onSuccess: review => SharedMessage.Reviewed({ review }),
            onFailure: error => SharedMessage.ReviewRefused({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Publishes the reviewed selection, bound to the exact lines the person read. */
export class ShareChoices extends Command.Service<ShareChoices>()('shared-work/ShareChoices', { args: { review: Reviewed }, success: SharedMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ review }) =>
        client.invoke(sharedShare, review).pipe(
          Effect.match({
            onSuccess: answer =>
              SharedMessage.SharedChoices({ notice: `Shared ${plural(review.publicItems.length, 'task')} · version ${String(answer.version)}` }),
            onFailure: error => SharedMessage.ShareChoicesFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One contributor invitation (`sharedWork.invite`): its link comes back redacted, for the field below and nowhere else. */
export class InviteContributor extends Command.Service<InviteContributor>()('shared-work/InviteContributor', {
  args: { name: Schema.String },
  success: SharedMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }) =>
        client.invoke(sharedInvite, { name }).pipe(
          Effect.match({
            onSuccess: answer => SharedMessage.Invited({ invitation: { link: answer.link, endsAt: answer.endsAt } }),
            onFailure: error => SharedMessage.InviteFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const SharedModel = Schema.Struct({
  /**
   * `reading` until the first answer; `away` with nothing joined (the invite field); `failed` when a kept connection did
   * not answer (the reason and Retry); `listed` once a list came.
   */
  phase: Schema.Literals(['reading', 'away', 'failed', 'listed']),
  /** The Workstreams entry shows the free count alone; the page draws every field and row. */
  place: Place,
  list: Schema.NullOr(Listed),
  address: Schema.String,
  workspace: Schema.String,
  alias: Schema.String,
  /** The invite link typed into the protected field: masked, cleared once Join sends it, never in a URL or a draft. */
  link: Schema.String,
  /** The address, workspace and token form instead of an invite link (the small switch under the field). */
  manual: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
  notice: Schema.String,
  taking: Schema.String,
  /** One key per Take press, kept across a retry of the same press: the service answers it once. */
  intent: Schema.String,
  taken: Schema.Array(Taken),
  pullRequests: Schema.Record(Schema.String, Schema.String),
  /** The maintainer's chooser: the open tasks, the ones picked, and their exact public text once reviewed. */
  candidates: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  candidatesRead: Schema.Boolean,
  choices: Schema.Array(Schema.String),
  review: Schema.NullOr(Reviewed),
  reviewing: Schema.Boolean,
  sharingChoices: Schema.Boolean,
  choicesError: Schema.String,
  choicesNotice: Schema.String,
  /** The maintainer's invitation: the login typed, and the one invitation shown in its masked field. */
  invitee: Schema.String,
  invitation: Schema.NullOr(Invitation),
  inviting: Schema.Boolean,
  inviteError: Schema.String,
  /** The masked invitation link, shown while the person reads it (`Show` switches the field's type, nothing else). */
  revealed: Schema.Boolean,
})
type SharedModel = typeof SharedModel.Type

/** Free, held by someone until a time, handed in with its pull request, or done: the one word a row's status says. */
export const rowState = (row: Row): 'free' | 'taken' | 'handed-in' | 'done' => {
  if (row.done) return 'done'
  if (row.claim === null) return 'free'
  return row.claim.state === 'handed-in' ? 'handed-in' : 'taken'
}

const plural = (count: number, one: string) => `${String(count)} ${one}${count === 1 ? '' : 's'}`

const styles = {
  page: css.class({ display: 'flex', flexDirection: 'column', gap: 2, paddingBlock: 2, paddingInline: 2, minWidth: 0 }),
  summary: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '44px',
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { flexWrap: 'wrap' },
  }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 200px', minWidth: 0 }),
  title: css.class({ color: 'fg', fontSize: 'md', overflowWrap: 'anywhere' }),
  text: css.class({ color: 'fg-muted', fontSize: 'sm', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  holder: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flex: 'none', color: 'fg-muted', fontSize: 'sm' }),
  avatar: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontSize: 'xs',
    fontWeight: 'semibold',
  }),
  done: css.class({ flex: 'none', color: 'success-ink', fontSize: 'sm' }),
  handIn: css.class({ display: 'flex', alignItems: 'center', gap: 1, flex: 'none' }),
  number: css.class({
    boxSizing: 'border-box',
    width: '88px',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
    phone: { minHeight: 'tap', fontSize: 'lg' },
  }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, maxWidth: '420px' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { minHeight: 'tap', fontSize: 'lg' },
  }),
  hint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', lineHeight: 'base' }),
  /** The Workstreams entry's own words, after its title: `· 3 free`, tabular so two reads never shift the arrow. */
  entry: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  command: css.class({ fontFamily: 'mono', fontSize: 'sm' }),
  notice: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  actions: css.class({ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }),
  /** The maintainer's chooser: a heading, a checkbox per open task, the reviewed text, then one Share. */
  choose: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  chooseTitle: css.class({ margin: 0, color: 'fg', fontSize: 'md', fontWeight: 'semibold' }),
  choice: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '44px', color: 'fg', fontSize: 'md', phone: { minHeight: 'tap' } }),
  reviewed: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  /** The invitation: its link in a masked field a person copies and sends privately, never shown again. */
  invite: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
}

/**
 * The maintainer's own verb (`Choose tasks`): the open tasks of this project as checkboxes, the exact text others will
 * see of what is picked, and one Share bound to that text. A contributor never draws it, and a task already on the list
 * is not offered again — its row in the list above says who holds it.
 */
const chooser = (h: Html.H<typeof SharedMessage.Type>, model: SharedModel) =>
  h.section
    .class(styles.choose)
    .attr('data-shared-choose', '')
    .children(
      h.h2.class(styles.chooseTitle).children('Choose tasks'),
      model.candidates.length === 0
        ? h.p
            .class(styles.hint)
            .attr('data-shared-choose-empty', '')
            .children(model.candidatesRead ? 'No open task of this project is left to share.' : 'Reading the open tasks of this project…')
        : h.div.class(styles.list).children(
            ...model.candidates.map(candidate =>
              h.label
                .key(candidate.id)
                .class(styles.choice)
                .attr('data-shared-choice', candidate.id)
                .children(
                  h.input
                    .attr('type', 'checkbox')
                    .checked(model.choices.includes(candidate.id))
                    .on('change', SharedMessage.ToggledChoice({ item: candidate.id })),
                  candidate.title,
                ),
            ),
          ),
      model.review !== null &&
        h.div
          .attr('data-shared-review', '')
          .class(styles.reviewed)
          .children(
            h.p.class(styles.summary).children(model.reviewing ? 'Reading what others will see…' : 'Others will see'),
            ...model.review.publicItems.map(item =>
              h.div
                .key(item.id)
                .class(styles.reviewed)
                .children(h.span.class(styles.title).children(item.title), h.span.class(styles.text).children(item.text)),
            ),
          ),
      model.choicesError !== '' && h.p.attr('role', 'alert').attr('data-shared-choices-error', '').class(inlineError).children(model.choicesError),
      model.choicesNotice !== '' && h.p.attr('role', 'status').attr('data-shared-choices-notice', '').class(styles.notice).children(model.choicesNotice),
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .attr('data-shared-share-choices', '')
          .attr('disabled', model.review === null || model.sharingChoices || model.reviewing ? '' : undefined)
          .class(classes(buttonClasses.primarySm, phoneTargets))
          .on('click', SharedMessage.PressedShareChoices())
          .children(
            model.sharingChoices ? 'Sharing…' : model.review === null ? 'Choose a task to share' : `Share ${plural(model.review.publicItems.length, 'task')}`,
          ),
      ),
    )

/**
 * The maintainer's other verb (`Invite a contributor`): one login, then the invitation link in a masked field, once. It
 * is never in a URL, a setting or a command input, and a refresh forgets it; a contributor's page never draws this.
 */
const invite = (h: Html.H<typeof SharedMessage.Type>, model: SharedModel, now: number) => {
  const invitation = model.invitation
  const field =
    invitation === null
      ? null
      : h.div
          .class(styles.invite)
          .attr('data-shared-invitation', '')
          .children(
            h.label.class(styles.field).children(
              'Send this link privately',
              h.input
                .attr('type', model.revealed ? 'text' : 'password')
                .attr('readonly', '')
                .attr('autocomplete', 'off')
                .attr('spellcheck', 'false')
                .attr('data-shared-invitation-link', '')
                .class(styles.input)
                .value(Redacted.value(invitation.link)),
            ),
            h.p.class(styles.hint).children(`It works once, and it ${endsIn({ now, at: invitation.endsAt })}. It is not shown again.`),
            h.div.class(styles.actions).children(
              h.button
                .attr('type', 'button')
                .attr('data-shared-invite-reveal', '')
                .attr('aria-pressed', model.revealed ? 'true' : 'false')
                .class(classes(buttonClasses.ghostSm, phoneTargets))
                .on('click', SharedMessage.ToggledInvitation())
                .children(model.revealed ? 'Hide' : 'Show'),
            ),
          )

  return h.section
    .class(styles.choose)
    .attr('data-shared-invite-section', '')
    .children(
      h.h2.class(styles.chooseTitle).children('Invite a contributor'),
      h.label.class(styles.field).children(
        'Their username',
        h.input
          .attr('type', 'text')
          .attr('autocomplete', 'off')
          .attr('spellcheck', 'false')
          .attr('data-shared-invitee', '')
          .attr('placeholder', 'their username')
          .class(styles.input)
          .value(model.invitee)
          .on('input', ({ value }) => SharedMessage.TypedInvitee({ value }))
          .on('keydown', ({ key }) => (key === 'Enter' ? SharedMessage.PressedInvite() : undefined)),
      ),
      model.inviteError !== '' && h.p.attr('role', 'alert').attr('data-shared-invite-error', '').class(inlineError).children(model.inviteError),
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .attr('data-shared-invite', '')
          .attr('disabled', model.inviting ? '' : undefined)
          .class(classes(buttonClasses.secondarySm, phoneTargets))
          .on('click', SharedMessage.PressedInvite())
          .children(model.inviting ? 'Inviting…' : 'Invite'),
      ),
      field,
    )
}

const SharedDef = Html.component({ name: 'SharedWork', model: SharedModel, message: SharedMessage, events: IslandEvents })

const takenOf = (model: SharedModel, item: string) => model.taken.find(each => each.item === item)

export const SharedWorkNoDeps = SharedDef.make({
  init: $ =>
    $.set({
      phase: 'reading',
      place: 'page',
      list: null,
      address: '',
      workspace: '',
      alias: '',
      link: '',
      manual: false,
      busy: true,
      error: '',
      notice: '',
      taking: '',
      intent: Intent.fresh(),
      taken: [],
      pullRequests: {},
      candidates: [],
      candidatesRead: false,
      choices: [],
      review: null,
      reviewing: false,
      sharingChoices: false,
      choicesError: '',
      choicesNotice: '',
      invitee: '',
      invitation: null,
      inviting: false,
      inviteError: '',
      revealed: false,
    }).run(ReadShared.make({})),
  update: {
    GotList: ($, { list, place }) => {
      const listed = $.evolve({ phase: 'listed', place: place ?? $.model.place, list, busy: false, error: '' })
      // Only a maintainer picks tasks to share, and only the page asks: the entry beside the title reads the count alone.
      const choosing = (place ?? $.model.place) === 'page' && list.me.role === 'maintainer'

      return choosing && !$.model.candidatesRead ? listed.run(ReadChoices.make({})) : listed
    },
    // The service did not answer: a list on screen stays with the reason above it; with none, the reason and Retry.
    ListFailed: ($, { message, place }) =>
      $.model.list === null
        ? $.evolve({ phase: 'failed', place: place ?? $.model.place, busy: false, error: message })
        : $.evolve({ busy: false, error: message }),
    NotJoined: ($, { place }) => $.evolve({ phase: 'away', place: place ?? $.model.place, list: null, busy: false, error: '' }),
    PressedJoinInstead: $ => $.evolve({ phase: 'away', manual: false, error: '' }),
    TypedLink: ($, { value }) => $.evolve({ link: value, error: '' }),
    PressedJoin: $ => {
      const link = $.model.link.trim()
      if (link === '') return $.evolve({ error: 'Paste the invite link the maintainer sent you.' })
      return $.evolve({ busy: true, error: '', link: '' }).run(JoinShared.make({ link }))
    },
    JoinFailed: ($, { message }) => $.evolve({ busy: false, error: message }),
    PressedManual: $ => $.evolve({ manual: !$.model.manual, error: '' }),
    TypedAddress: ($, { value }) => $.evolve({ address: value }),
    TypedWorkspace: ($, { value }) => $.evolve({ workspace: value }),
    TypedAlias: ($, { value }) => $.evolve({ alias: value }),
    PressedConnect: $ => {
      const address = $.model.address.trim().replace(/\/+$/u, '')
      const workspace = $.model.workspace.trim()
      const alias = $.model.alias.trim()
      if (address === '' || workspace === '' || alias === '') return $.evolve({ error: 'Fill in the address, the workspace and the token reference.' })
      return $.evolve({ busy: true, error: '' }).run(ConnectShared.make({ address, workspace, alias }))
    },
    Connected: $ => $.evolve({ busy: true, error: '' }).run(ReadShared.make({})),
    ConnectFailed: ($, { message }) => $.evolve({ busy: false, error: message }),
    PressedTake: ($, { item }) =>
      $.model.taking !== '' ? $ : $.evolve({ taking: item, notice: '' }).run(TakeShared.make({ item, operation: $.model.intent })),
    TookAnswer: ($, { item, taken, notice }) =>
      $.evolve({
        taking: '',
        notice,
        // A refusal keeps the key for the same press; a granted claim makes a new one for the next.
        intent: taken === null ? $.model.intent : Intent.fresh(),
        taken: taken === null ? $.model.taken : [...$.model.taken.filter(each => each.item !== item), taken],
      }).run(ReadShared.make({})),
    TypedPullRequest: ($, { item, value }) => $.evolve({ pullRequests: { ...$.model.pullRequests, [item]: value } }),
    PressedHandIn: ($, { item }) => {
      const taken = takenOf($.model, item)
      const pullRequest = Number.parseInt($.model.pullRequests[item] ?? '', 10)
      if (taken === undefined) return $
      if (!Number.isInteger(pullRequest) || pullRequest < 1) return $.evolve({ notice: 'Type the pull request number, then Hand in.' })
      return $.evolve({ taking: item, notice: '' }).run(HandInShared.make({ item, epoch: taken.epoch, number: taken.number, pullRequest }))
    },
    HandedIn: ($, { item, notice }) =>
      $.evolve({ taking: '', notice, taken: notice === '' ? $.model.taken.filter(each => each.item !== item) : $.model.taken }).run(ReadShared.make({})),
    GotChoices: ($, { items }) =>
      // A task already on the list is the list's own row, so the chooser leaves it out.
      $.evolve({
        candidatesRead: true,
        candidates: items.filter(item => !($.model.list?.items ?? []).some(row => row.id === item.id)),
        choicesError: '',
      }),
    ChoicesFailed: ($, { message }) => $.evolve({ candidatesRead: true, candidates: [], choicesError: message }),
    ToggledChoice: ($, { item }) => {
      // A press while Share runs would change the selection under the review on its way, so it waits for the answer.
      if ($.model.sharingChoices) return $
      const picked = $.model.choices.includes(item) ? $.model.choices.filter(each => each !== item) : [...$.model.choices, item]
      const toggled = $.evolve({ choices: picked, choicesNotice: '', review: picked.length === 0 ? null : $.model.review })

      return picked.length === 0 ? toggled.evolve({ reviewing: false }) : toggled.evolve({ reviewing: true }).run(ReviewChoices.make({ ids: picked }))
    },
    Reviewed: ($, { review }) => {
      // A review is bound to the exact tasks that were ticked when it began: an answer for another selection (a press
      // that landed while it ran) says nothing about what the person is looking at now, and sharing it would publish a
      // task they unticked. Nothing ticked has no answer, so Share stays off.
      const ticked = [...$.model.choices].sort()
      const answered = review.publicItems.map(item => item.id).sort()
      if (ticked.length === 0 || ticked.length !== answered.length || ticked.some((id, index) => id !== answered[index])) return $

      return $.evolve({ review, reviewing: false, choicesError: '', choicesNotice: '' })
    },
    ReviewRefused: ($, { message }) => $.evolve({ review: null, reviewing: false, choicesError: message }),
    PressedShareChoices: $ => {
      const review = $.model.review
      if (review === null) return $
      return $.evolve({ sharingChoices: true, choicesError: '', choicesNotice: '' }).run(ShareChoices.make({ review }))
    },
    SharedChoices: ($, { notice }) =>
      $.evolve({ sharingChoices: false, choices: [], review: null, candidatesRead: false, candidates: [], choicesNotice: notice }).run(ReadShared.make({})),
    ShareChoicesFailed: ($, { message }) => $.evolve({ sharingChoices: false, choicesError: message }),
    TypedInvitee: ($, { value }) => $.evolve({ invitee: value, inviteError: '' }),
    PressedInvite: $ => {
      // Enter in the field is a press too: one invitation at a time, or a second link replaces the one just made.
      if ($.model.inviting) return $
      const name = $.model.invitee.trim()
      if (name === '') return $.evolve({ inviteError: 'Type the username of the person to invite.' })
      return $.evolve({ inviting: true, inviteError: '', invitation: null, revealed: false }).run(InviteContributor.make({ name }))
    },
    Invited: ($, { invitation }) => $.evolve({ inviting: false, invitation, invitee: '', inviteError: '', revealed: false }),
    InviteFailed: ($, { message }) => $.evolve({ inviting: false, invitation: null, inviteError: message }),
    ToggledInvitation: $ => $.evolve({ revealed: !$.model.revealed }),
    PressedRefresh: $ => $.evolve({ busy: true, notice: '', error: '' }).run(ReadShared.make({})),
    PressedDisconnect: $ => $.evolve({ busy: true }).run(DisconnectShared.make({})),
    // Everything that belonged to the list goes with it: its invitation link and its picks must not show on the next one.
    Disconnected: $ =>
      $.evolve({
        phase: 'away',
        list: null,
        busy: false,
        taken: [],
        error: '',
        notice: '',
        candidates: [],
        candidatesRead: false,
        choices: [],
        review: null,
        reviewing: false,
        choicesError: '',
        choicesNotice: '',
        invitee: '',
        invitation: null,
        inviteError: '',
        revealed: false,
      }),
  },
  view: (h, model) => {
    // The Workstreams entry (`Shared · 3 free`): the count once joined, and nothing at all before that, so the entry
    // keeps its title alone and never offers a number nobody could act on.
    if (model.place === 'entry') {
      if (model.phase !== 'listed' || model.list === null) return h.span
      const free = model.list.items.filter(row => rowState(row) === 'free').length

      return h.span
        .class(styles.entry)
        .attr('data-shared-entry', String(free))
        .children(`· ${String(free)} free`)
    }

    const onEnter = ({ key }: { readonly key: string }) => (key === 'Enter' ? SharedMessage.PressedConnect() : undefined)
    const input = (name: string, value: string) =>
      h.input.attr('type', 'text').attr('autocomplete', 'off').attr('spellcheck', 'false').attr(`data-shared-${name}`, '').class(styles.input).value(value)
    const error = model.error === '' ? null : h.p.attr('role', 'alert').attr('data-shared-error', '').class(inlineError).children(model.error)
    const notice = model.notice === '' ? null : h.p.attr('role', 'status').attr('data-shared-notice', '').class(styles.notice).children(model.notice)

    if (model.phase === 'reading')
      return h.div
        .class(styles.page)
        .attr('data-shared', 'reading')
        .children(PanelParts.loading(h, { label: 'Reading shared work…', rows: 4 }))

    if (model.phase === 'failed')
      return h.div
        .class(styles.page)
        .attr('data-shared', 'failed')
        .children(
          error,
          h.div.class(styles.actions).children(
            h.button
              .attr('type', 'button')
              .attr('data-shared-retry', '')
              .attr('disabled', model.busy ? '' : undefined)
              .class(classes(buttonClasses.secondarySm, phoneTargets))
              .on('click', SharedMessage.PressedRefresh())
              .children(model.busy ? 'Reading…' : 'Retry'),
            h.button
              .attr('type', 'button')
              .attr('data-shared-join-instead', '')
              .class(classes(buttonClasses.ghostSm, phoneTargets))
              .on('click', SharedMessage.PressedJoinInstead())
              .children('Join with a new invite link'),
          ),
        )

    if (model.phase === 'away' || model.list === null) {
      const manualSwitch = h.button
        .attr('type', 'button')
        .attr('data-shared-manual', model.manual ? 'link' : 'address')
        .attr('aria-expanded', model.manual ? 'true' : 'false')
        .class(classes(buttonClasses.ghostSm, phoneTargets))
        .on('click', SharedMessage.PressedManual())
        .children(model.manual ? 'Use an invite link instead' : 'Connect with an address and token instead')
      const byLink = h.div.class(styles.form).children(
        h.label.class(styles.field).children(
          'Invite link',
          // Masked like a password: the link holds the invitation, and nothing on the page shows it again.
          input('link', model.link)
            .attr('type', 'password')
            .attr('placeholder', 'Paste your invite link')
            .on('input', ({ value }) => SharedMessage.TypedLink({ value }))
            .on('keydown', ({ key }) => (key === 'Enter' ? SharedMessage.PressedJoin() : undefined)),
        ),
        h.p.class(styles.hint).children('Joining fills in the address and the workspace, and keeps the token in your secret store.'),
        error,
        h.div.class(styles.actions).children(
          h.button
            .attr('type', 'button')
            .attr('data-shared-join', '')
            .attr('disabled', model.busy ? '' : undefined)
            .class(classes(buttonClasses.primarySm, phoneTargets))
            .on('click', SharedMessage.PressedJoin())
            .children(model.busy ? 'Joining…' : 'Join'),
          manualSwitch,
        ),
      )
      const byAddress = h.div.class(styles.form).children(
        h.label.class(styles.field).children(
          'Address',
          input('address', model.address)
            .attr('type', 'url')
            .attr('placeholder', 'https://work.example.com')
            .on('input', ({ value }) => SharedMessage.TypedAddress({ value }))
            .on('keydown', onEnter),
        ),
        h.label.class(styles.field).children(
          'Workspace',
          input('workspace', model.workspace)
            .attr('placeholder', 'my-project')
            .on('input', ({ value }) => SharedMessage.TypedWorkspace({ value }))
            .on('keydown', onEnter),
        ),
        h.label.class(styles.field).children(
          'Token',
          input('alias', model.alias)
            .attr('placeholder', 'secret:SHARED_WORK')
            .on('input', ({ value }) => SharedMessage.TypedAlias({ value }))
            .on('keydown', onEnter),
        ),
        h.p
          .class(styles.hint)
          .children('Store the token first with ', h.code.class(styles.command).children('notre secrets set SHARED_WORK'), ', then name it here.'),
        error,
        h.div.class(styles.actions).children(
          h.button
            .attr('type', 'button')
            .attr('data-shared-connect', '')
            .attr('disabled', model.busy ? '' : undefined)
            .class(classes(buttonClasses.primarySm, phoneTargets))
            .on('click', SharedMessage.PressedConnect())
            .children(model.busy ? 'Connecting…' : 'Connect'),
          manualSwitch,
        ),
      )

      return h.div
        .class(styles.page)
        .attr('data-shared', 'away')
        .children(
          h.p.class(styles.hint).children('Join the shared task list a maintainer runs to take a task and hand in its pull request.'),
          model.manual ? byAddress : byLink,
        )
    }

    const list = model.list
    const free = list.items.filter(row => rowState(row) === 'free').length
    const rowView = (row: Row) => {
      const state = rowState(row)
      const mine = takenOf(model, row.id)
      const handIn = () =>
        h.span.class(styles.handIn).children(
          h.input
            .attr('type', 'text')
            .attr('inputmode', 'numeric')
            .attr('aria-label', `Pull request number for ${row.title}`)
            .attr('placeholder', 'PR #')
            .attr('data-shared-pull-request', row.id)
            .class(styles.number)
            .value(model.pullRequests[row.id] ?? '')
            .on('input', ({ value }) => SharedMessage.TypedPullRequest({ item: row.id, value })),
          h.button
            .attr('type', 'button')
            .attr('data-shared-hand-in', row.id)
            .attr('disabled', model.taking !== '' ? '' : undefined)
            .class(classes(buttonClasses.secondarySm, phoneTargets))
            .on('click', SharedMessage.PressedHandIn({ item: row.id }))
            .children(model.taking === row.id ? 'Handing in…' : 'Hand in'),
        )
      const take = () =>
        h.button
          .attr('type', 'button')
          .attr('data-shared-take', row.id)
          .attr('disabled', model.taking !== '' ? '' : undefined)
          .class(classes(buttonClasses.secondarySm, phoneTargets))
          .on('click', SharedMessage.PressedTake({ item: row.id }))
          .children(model.taking === row.id ? 'Taking…' : 'Take')
      const trailing = {
        done: () => h.span.class(styles.done).attr('data-shared-state', 'done').children('Done'),
        free: take,
        // Hand in only on a claim this page took: the service names the holder, not who is asking.
        taken: () => (mine === undefined ? null : handIn()),
        'handed-in': () => null,
      }[state]()
      const holder =
        row.claim === null || state === 'done'
          ? null
          : h.span
              .class(styles.holder)
              .attr('data-shared-holder', row.claim.holder)
              .children(
                h.span
                  .class(styles.avatar)
                  .attr('aria-hidden', 'true')
                  .children(row.avatarInitial ?? ''),
                state === 'handed-in'
                  ? `${row.claim.holder} · handed in${row.pullRequest === null ? '' : ` #${String(row.pullRequest)}`}`
                  : `${row.claim.holder} · ${endsIn({ now: list.now, at: row.claim.endsAt })}`,
              )
      return h.li
        .key(row.id)
        .class(styles.row)
        .attr('data-shared-row', row.id)
        .attr('data-shared-row-state', state)
        .children(
          h.span
            .class(styles.main)
            .children(h.span.class(styles.title).children(row.title), row.text !== '' && h.span.class(styles.text).children(row.text.split('\n')[0] ?? '')),
          holder,
          trailing,
        )
    }
    return h.div
      .class(styles.page)
      .attr('data-shared', 'listed')
      .children(
        h.div.class(styles.actions).children(
          h.p
            .class(styles.summary)
            .attr('data-shared-summary', '')
            .children(`${list.workspace} · ${plural(list.items.length, 'task')} · ${String(free)} free`),
          h.button
            .attr('type', 'button')
            .attr('data-shared-refresh', '')
            .attr('disabled', model.busy ? '' : undefined)
            .class(classes(buttonClasses.ghostSm, phoneTargets))
            .on('click', SharedMessage.PressedRefresh())
            .children(model.busy ? 'Reading…' : 'Refresh'),
        ),
        error,
        notice,
        list.items.length === 0
          ? h.p.class(styles.summary).attr('data-shared-empty', '').children('Nothing is shared yet. A maintainer shares tasks from their Workstreams.')
          : h.ul.class(styles.list).children(...list.items.map(rowView)),
        list.me.role === 'maintainer' && chooser(h, model),
        list.me.role === 'maintainer' && invite(h, model, list.now),
        h.div.class(styles.actions).children(
          h.button
            .attr('type', 'button')
            .attr('data-shared-disconnect', '')
            // Its own edge starts where the page's text does: a bare ghost showed only its padding, ten pixels in.
            .class(classes(buttonClasses.secondarySm, phoneTargets))
            .on('click', SharedMessage.PressedDisconnect())
            .children('Disconnect'),
        ),
      )
  },
})

export const SharedWork = SharedWorkNoDeps.pipe(
  Component.provide(
    [
      ReadShared.layer,
      ConnectShared.layer,
      JoinShared.layer,
      TakeShared.layer,
      HandInShared.layer,
      DisconnectShared.layer,
      ReadChoices.layer,
      ReviewChoices.layer,
      ShareChoices.layer,
      InviteContributor.layer,
    ],
    { local: true },
  ),
)

export default { component: SharedWork, events: IslandEvents } satisfies IslandModule
