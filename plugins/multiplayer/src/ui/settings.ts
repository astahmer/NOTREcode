/* oxlint-disable antislop/no-export-bag -- an island module: its commands, messages and component are what its tests drive. */
import { Command, Component, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { describeError } from '@notrecode/web-plugin/errors'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { type Person, ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Clock, Effect, Layer, Schema } from 'effect'
import {
  ExposureInventory,
  ExposureKind,
  type ExposureRow,
  MultiplayerStatus,
  multiplayerExposure,
  multiplayerRevoke,
  multiplayerRevokeAll,
  multiplayerStatus,
  RevokeScope,
  type SharingOption,
} from '../contracts.ts'

/**
 * Settings › Multiplayer: the one place a team reads and changes how this installation is shared. On top, the sharing
 * options as one row each (Linear's and VS Code's settings row: the name and its line on the left, the control on the
 * right), each written to the plugin that owns it through `config.set` (`Default` unsets it), and the public pages switch
 * through `plugins.enable`. Below, Active exposure: one row per thing reachable right now (GitHub's deploy keys and
 * Google Drive's "Manage access" list), with a Revoke each and a Revoke all, both asked first, and a public page's Reset
 * (a new link with the Public page expiry, the old one dead). A phone stacks each row
 * into a card. Everything it shows is read from `multiplayer.status` and `multiplayer.exposure`, nothing is kept here.
 */

/** One sharing option the page edits: its words, the plugin that owns it, and its choices (`''` is the owner's default). */
interface OptionChoice {
  readonly key: string
  readonly label: string
  readonly note: string
  readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string; readonly json: string | number }>
  readonly defaultLabel: string
}

export const optionChoices: ReadonlyArray<OptionChoice> = [
  {
    key: 'share-links.publicPages',
    label: 'Public pages',
    note: 'Who may publish a read-only page anyone with its link opens. Owned by share-links.',
    defaultLabel: 'Default',
    choices: [
      { value: 'everyone', label: 'Everyone', json: 'everyone' },
      { value: 'admins', label: 'Admins only', json: 'admins' },
      { value: 'off', label: 'Off', json: 'off' },
    ],
  },
  {
    key: 'share-links.defaultExpiryDays',
    label: 'Public page expiry',
    note: 'How long a new public page stays open. Owned by share-links.',
    defaultLabel: 'Default (7 days)',
    choices: [
      { value: '1', label: '1 day', json: 1 },
      { value: '7', label: '7 days', json: 7 },
      { value: '30', label: '30 days', json: 30 },
      { value: '90', label: '90 days', json: 90 },
    ],
  },
  {
    key: 'invites.ttlSeconds',
    label: 'Invitation lifetime',
    note: 'How long an invitation link can be redeemed. Owned by invites.',
    defaultLabel: 'Default (24 hours)',
    choices: [
      { value: '3600', label: '1 hour', json: 3600 },
      { value: '86400', label: '24 hours', json: 86_400 },
      { value: '604800', label: '7 days', json: 604_800 },
    ],
  },
  {
    key: 'invites.maxUses',
    label: 'Sign-ins per link',
    note: 'How many browsers one "anyone with the link" invitation signs in. Owned by invites.',
    defaultLabel: 'Default (10)',
    choices: [
      { value: '1', label: '1', json: 1 },
      { value: '3', label: '3', json: 3 },
      { value: '5', label: '5', json: 5 },
      { value: '10', label: '10', json: 10 },
    ],
  },
  {
    key: 'members.defaultVisibility',
    label: 'New threads',
    note: 'What a thread nobody shared or unshared is. Owned by members.',
    defaultLabel: 'Default (shared)',
    choices: [
      { value: 'shared', label: 'Shared with its organization', json: 'shared' },
      { value: 'private', label: 'Private', json: 'private' },
    ],
  },
  {
    key: 'members.defaultApprovals',
    label: 'Needs approval',
    note: 'Whose agent changes wait for the owner in a thread nobody chose for. Owned by members.',
    defaultLabel: 'Default (everyone)',
    choices: [
      { value: 'everyone', label: 'Everyone else', json: 'everyone' },
      { value: 'by-role', label: 'By role', json: 'by-role' },
      { value: 'nobody', label: 'Nobody', json: 'nobody' },
    ],
  },
]

/** The select's value for an option's effective value: `''` while unset, so the select says Default. */
const selectValueOf = (option: SharingOption | undefined) =>
  option === undefined || option.value === null || option.value === undefined ? '' : String(option.value)

/** What a pick writes: `null` unsets the key (back to the owner's default), else the choice's typed value. */
export const writtenValueOf = (key: string, value: string): string | number | null => {
  if (value === '') return null
  const choice = optionChoices.find(option => option.key === key)?.choices.find(each => each.value === value)
  return choice === undefined ? null : choice.json
}

const kindLabel = {
  'public-page': 'Public page',
  invitation: 'Invitation',
  guest: 'Guest',
  grant: 'Person',
  rule: 'Project rule',
  tunnel: 'Public URL',
} satisfies Record<ExposureKind, string>

/** A rule and a guest are removed (one guest leaves, its link may stay live, D86); everything else is revoked. */
const verbOf = (kind: ExposureKind) => (kind === 'rule' || kind === 'guest' ? 'Remove' : 'Revoke')

/** The row a Revoke names. */
const Target = Schema.Struct({
  kind: ExposureKind,
  id: Schema.String,
  thread: Schema.NullOr(Schema.String),
  org: Schema.NullOr(Schema.String),
  label: Schema.String,
})
type Target = typeof Target.Type

export const MultiplayerMessage = UiSchema.TaggedEnum({
  Loaded: { status: MultiplayerStatus, inventory: ExposureInventory, now: Schema.Number },
  Failed: { message: Schema.String },
  Picked: { key: Schema.String, value: Schema.String },
  PublicPagesToggled: {},
  /** A write or revoke landed: the page reads everything again, so it draws what the owning plugins decided. */
  Changed: { notice: Schema.String },
  RevokePressed: { target: Target },
  RevokeConfirmed: { target: Target },
  RevokeAllPressed: {},
  RevokeAllConfirmed: { scope: RevokeScope },
  ResetPressed: { target: Target },
  ResetConfirmed: { target: Target },
  /** Reset's new link, shown once on the page (its token is never readable again), and whether the clipboard took it. */
  Reissued: { label: Schema.String, url: Schema.String, copied: Schema.Boolean },
  Cancelled: {},
  /** The pictures of the people the rows name, by `ProfilePictures.keyOf`: each read's whole answer (M37). */
  Faces: { pictures: Schema.Record(Schema.String, Schema.String) },
})
export type MultiplayerMessage = typeof MultiplayerMessage.Type

export class LoadMultiplayer extends Command.Service<LoadMultiplayer>()('multiplayer-settings/Load', {
  args: {},
  success: MultiplayerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all([client.invoke(multiplayerStatus, {}), client.invoke(multiplayerExposure, {}), Clock.currentTimeMillis], { concurrency: 'unbounded' }).pipe(
          Effect.match({
            onSuccess: ([status, inventory, now]) => MultiplayerMessage.Loaded({ status, inventory, now }),
            onFailure: error => MultiplayerMessage.Failed({ message: `Could not read what is shared (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

/** One option written to the plugin that owns it: `config.set`, or `config.unset` for Default. */
export class WriteOption extends Command.Service<WriteOption>()('multiplayer-settings/WriteOption', {
  args: { key: Schema.String, value: Schema.NullOr(Schema.Union([Schema.String, Schema.Number])) },
  success: MultiplayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, value }: { readonly key: string; readonly value: string | number | null }) =>
        (value === null ? client.invokeById('config.unset', { key }) : client.invokeById('config.set', { key, value })).pipe(
          Effect.match({
            onSuccess: () => MultiplayerMessage.Changed({ notice: `Saved ${key}.` }),
            onFailure: error => MultiplayerMessage.Failed({ message: `Could not save ${key} (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

/** Public pages on or off: the share-links plugin itself, enabled or disabled live. */
export class SetPublicPages extends Command.Service<SetPublicPages>()('multiplayer-settings/SetPublicPages', {
  args: { on: Schema.Boolean },
  success: MultiplayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ on }: { readonly on: boolean }) =>
        client.invokeById(on ? 'plugins.enable' : 'plugins.disable', { id: 'share-links' }).pipe(
          Effect.match({
            onSuccess: () => MultiplayerMessage.Changed({ notice: on ? 'Public pages are on.' : 'Public pages are off.' }),
            onFailure: error => MultiplayerMessage.Failed({ message: `Could not ${on ? 'enable' : 'disable'} public pages (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

/** Revoke and Revoke all ask first, in the page dialog: whoever it reached loses access at once. */
export class AskRevoke extends Command.Service<AskRevoke>()('multiplayer-settings/AskRevoke', {
  args: { target: Target },
  success: MultiplayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ target }: { readonly target: Target }) =>
        askPerson<MultiplayerMessage>(dialogs, {
          plugin: 'multiplayer',
          title: target.kind === 'rule' ? `Remove the rule for ${target.label}?` : `${verbOf(target.kind)} ${target.label}?`,
          body:
            target.kind === 'rule'
              ? 'New threads of this project stop being shared with the organization. Threads already shared stay shared.'
              : target.kind === 'guest'
                ? 'This guest loses the thread now and cannot rejoin with the same link from that browser. A link for anyone stays live for everyone else.'
                : 'Whoever it reached loses access now.',
          confirmLabel: verbOf(target.kind),
          tone: 'danger',
          yes: MultiplayerMessage.RevokeConfirmed({ target }),
          no: MultiplayerMessage.Cancelled(),
          busy: message => MultiplayerMessage.Failed({ message }),
        })
    }),
  )
}

export class AskRevokeAll extends Command.Service<AskRevokeAll>()('multiplayer-settings/AskRevokeAll', {
  args: { scope: RevokeScope, count: Schema.Number },
  success: MultiplayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ scope, count }: { readonly scope: RevokeScope; readonly count: number }) =>
        askPerson<MultiplayerMessage>(dialogs, {
          plugin: 'multiplayer',
          title: scope === 'everything' ? `Revoke everything shared (${String(count)})?` : `Revoke everything you shared (${String(count)})?`,
          body: 'Every public page, invitation, guest, person share and public URL listed stops working now. Project rules stay.',
          confirmLabel: 'Revoke all',
          tone: 'danger',
          yes: MultiplayerMessage.RevokeAllConfirmed({ scope }),
          no: MultiplayerMessage.Cancelled(),
          busy: message => MultiplayerMessage.Failed({ message }),
        })
    }),
  )
}

export class RunRevoke extends Command.Service<RunRevoke>()('multiplayer-settings/RunRevoke', { args: { target: Target }, success: MultiplayerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ target }: { readonly target: Target }) =>
        client
          .invoke(multiplayerRevoke, {
            kind: target.kind,
            id: target.id,
            ...(target.thread === null ? {} : { thread: target.thread }),
            ...(target.org === null ? {} : { org: target.org }),
            confirm: true,
          })
          .pipe(
            Effect.match({
              onSuccess: () =>
                MultiplayerMessage.Changed({ notice: `${target.kind === 'rule' || target.kind === 'guest' ? 'Removed' : 'Revoked'} ${target.label}.` }),
              onFailure: error => MultiplayerMessage.Failed({ message: `Could not revoke ${target.label} (${describeError(error)}).` }),
            }),
          )
    }),
  )
}

/** Reset asks first, saying the expiry the new link gets: the page's Public page expiry, as `shareLinks.reset` applies it. */
export class AskReset extends Command.Service<AskReset>()('multiplayer-settings/AskReset', {
  args: { target: Target, expiry: Schema.String },
  success: MultiplayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ target, expiry }: { readonly target: Target; readonly expiry: string }) =>
        askPerson<MultiplayerMessage>(dialogs, {
          plugin: 'multiplayer',
          title: `Reset the link of the ${target.label}?`,
          body: `The current link stops working for everyone now. The page keeps its views and gets a new link that ${expiry === 'never' ? 'never expires' : `expires after ${expiry}`} (Public page expiry).`,
          confirmLabel: 'Reset link',
          tone: 'danger',
          yes: MultiplayerMessage.ResetConfirmed({ target }),
          no: MultiplayerMessage.Cancelled(),
          busy: message => MultiplayerMessage.Failed({ message }),
        })
    }),
  )
}

/** What `shareLinks.reset` answers that this page uses: the new link's path, readable only now. */
const ResetAnswer = Schema.Struct({ path: Schema.String })

/**
 * Reset through share-links itself, whose rights decide (the sharer or the owner). Called by id: this page reads share-links
 * through `multiplayer.*` and does not import it. The link names the public origin when there is one, as the rows say.
 */
export class RunReset extends Command.Service<RunReset>()('multiplayer-settings/RunReset', {
  args: { target: Target, origin: Schema.NullOr(Schema.String) },
  success: MultiplayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ target, origin }: { readonly target: Target; readonly origin: string | null }) =>
        client.invokeById('shareLinks.reset', { id: target.id, confirm: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ResetAnswer)),
          Effect.flatMap(({ path }) => {
            const url = origin === null ? PageAddress.of(path) : `${origin.replace(/\/+$/u, '')}${path}`
            return Effect.map(copyText(url), copied => MultiplayerMessage.Reissued({ label: target.label, url, copied }))
          }),
          Effect.catch(error => Effect.succeed(MultiplayerMessage.Failed({ message: `Could not reset ${target.label} (${describeError(error)}).` }))),
        )
    }),
  )
}

export class RunRevokeAll extends Command.Service<RunRevokeAll>()('multiplayer-settings/RunRevokeAll', {
  args: { scope: RevokeScope },
  success: MultiplayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ scope }: { readonly scope: RevokeScope }) =>
        client.invoke(multiplayerRevokeAll, { scope, confirm: true }).pipe(
          Effect.match({
            onSuccess: result =>
              result.failed.length === 0
                ? MultiplayerMessage.Changed({ notice: `Revoked ${String(result.revoked.length)}.` })
                : MultiplayerMessage.Failed({
                    message: `Revoked ${String(result.revoked.length)}; ${String(result.failed.length)} failed: ${result.failed.map(each => `${each.kind} ${each.id} (${each.message})`).join(', ')}.`,
                  }),
            onFailure: error => MultiplayerMessage.Failed({ message: `Could not revoke everything (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 3 }),
  block: css.class({ display: 'flex', flexDirection: 'column' }),
  headingRow: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, marginBottom: 1 }),
  heading: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  // A settings row keeps its geometry (DESIGN.md, "Panels" rule 7): 44 px, the name left and the control right.
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    minHeight: '44px',
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { flexWrap: 'wrap' },
  }),
  rowText: css.class({ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  label: css.class({ fontSize: 'sm', fontWeight: 'medium' }),
  control: css.class({ flex: 'none', maxWidth: '100%', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1 }),
  // The table's width, not the window's, decides the layout: the Settings dialog is narrower than a desktop window.
  list: css.class({ listStyle: 'none', margin: 0, padding: 0, containerType: 'inline-size' }),
  // Active exposure: one 44 px row per thing, its columns aligned; narrower than the columns (a phone, the Settings
  // dialog), each row stacks into a card with its labels.
  exposureRow: css.class({
    display: 'grid',
    gridTemplateColumns: '7rem minmax(8rem, 1.4fr) minmax(6rem, 1fr) minmax(7rem, 1.2fr) 6rem 4rem 4rem 4rem 5.5rem',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '44px',
    paddingBlock: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    fontSize: 'sm',
    paneTable: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'stretch',
      gap: 0.5,
      padding: 1.5,
      marginBottom: 1,
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border',
      borderRadius: 'md',
      backgroundColor: 'bg-raised',
    },
  }),
  headRow: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium', paneTable: { display: 'none' } }),
  cell: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paneTable: { whiteSpace: 'normal' } }),
  /** A cell naming a person: the face sits before the name with a small gap (M37). */
  personCell: css.class({ '& > [data-part="face"]': { marginInlineEnd: '4px' } }),
  // The column name each value carries on a card, where there is no header row.
  cellLabel: css.class({ display: 'none', color: 'fg-muted', fontSize: 'xs', marginRight: 1, paneTable: { display: 'inline' } }),
  muted: css.class({ color: 'fg-muted' }),
  kind: css.class({ fontWeight: 'medium' }),
  // A public page's Reset sits over its Revoke in the column, and beside it on a card.
  action: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: 0.5,
    paneTable: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-start', alignItems: 'center', marginTop: 0.5 },
  }),
  reissued: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  link: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    boxSizing: 'border-box',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    phone: { height: 'tap' },
  }),
}

const Model = Schema.Struct({
  status: Schema.NullOr(MultiplayerStatus),
  inventory: Schema.NullOr(ExposureInventory),
  now: Schema.Number,
  error: Schema.String,
  notice: Schema.String,
  busy: Schema.Boolean,
  /** The link Reset just made, shown until the page is left: it cannot be read again. */
  reissued: Schema.NullOr(Schema.String),
  /** The rows' people's pictures from the last read, by `ProfilePictures.keyOf`; a name without one stands alone. */
  faces: Schema.Record(Schema.String, Schema.String),
})
export type MultiplayerSettingsModel = typeof Model.Type

/** What a row's Revoke names in its question and its notice. */
const labelOf = (row: ExposureRow) => {
  const thread = row.title ?? row.thread
  if (row.kind === 'rule') return `project ${row.id} (${row.audience})`
  if (row.kind === 'tunnel') return 'the public URL'
  return thread === null ? `${kindLabel[row.kind].toLowerCase()} ${row.id}` : `${kindLabel[row.kind].toLowerCase()} on “${thread}”`
}

/**
 * A person of this installation a row names (multiplayer M37), whose picture it shows: every exposure is this
 * installation's, so a plain participant id is one of its people. A did is a peer's participant, whose installation the
 * row does not say, and an agent or a run keeps its name alone: neither is guessed.
 */
const localPerson = (id: string | null): Person | undefined =>
  id === null || id.startsWith('did:') || id.startsWith('agent:') || id.startsWith('run:') ? undefined : { id, installation: null }

/** Who shared the row, and the person a person share or a guest row reaches; none for a link, a rule or the tunnel. */
const peopleOf = (row: ExposureRow) => ({
  sharedBy: localPerson(row.sharedBy),
  audience: row.kind === 'grant' || row.kind === 'guest' ? localPerson(row.id) : undefined,
})

/** The people every row names, once each, in the rows' order. */
const facePeopleOf = (rows: ReadonlyArray<ExposureRow>): ReadonlyArray<Person> => [
  ...new Map(
    rows.flatMap(row => {
      const people = peopleOf(row)
      return [people.sharedBy, people.audience].flatMap(person => (person === undefined ? [] : [[ProfilePictures.keyOf(person), person] as const]))
    }),
  ).values(),
]

const targetOf = (row: ExposureRow): Target => ({ kind: row.kind, id: row.id, thread: row.thread, org: row.org, label: labelOf(row) })

/** The Public page expiry in words, as Reset's question says it: unset is share-links' own 7 days, 0 is never. */
export const defaultExpiryOf = (options: ReadonlyArray<SharingOption>): string => {
  const value = options.find(option => option.key === 'share-links.defaultExpiryDays')?.value
  const days = typeof value === 'number' ? value : 7
  if (days === 0) return 'never'
  return days === 1 ? '1 day' : `${String(days)} days`
}

/** What Revoke all revokes: everything listed but the project rules, which are team policy. */
const revocable = (rows: ReadonlyArray<ExposureRow>) => rows.filter(row => row.kind !== 'rule')

const age = (at: number | null, now: number) => (at === null ? '—' : `${compactAge(at, now)} ago`.replace('now ago', 'just now'))
const until = (at: number | null, now: number) => {
  if (at === null) return 'never'
  if (at <= now) return 'expired'
  return `in ${compactAge(now, at)}`
}

const Definition = Html.component({ name: 'MultiplayerSettings', model: Model, message: MultiplayerMessage, events: IslandEvents }).make({
  init: $ => $.set({ status: null, inventory: null, now: 0, error: '', notice: '', busy: false, reissued: null, faces: {} }).run(LoadMultiplayer.make()),
  update: {
    Loaded: ($, { status, inventory, now }) => $.evolve({ status, inventory, now, busy: false }),
    Failed: ($, { message }) => $.evolve({ error: message, notice: '', busy: false }),
    Picked: ($, { key, value }) => $.evolve({ busy: true, error: '', notice: '' }).run(WriteOption.make({ key, value: writtenValueOf(key, value) })),
    PublicPagesToggled: $ => $.evolve({ busy: true, error: '', notice: '' }).run(SetPublicPages.make({ on: !($.model.status?.plugins.shareLinks ?? false) })),
    Changed: ($, { notice }) => $.evolve({ notice, error: '' }).run(LoadMultiplayer.make()),
    RevokePressed: ($, { target }) => $.run(AskRevoke.make({ target })),
    RevokeConfirmed: ($, { target }) => $.evolve({ busy: true, error: '', notice: '' }).run(RunRevoke.make({ target })),
    RevokeAllPressed: $ =>
      $.run(
        AskRevokeAll.make({
          scope: $.model.inventory?.admin === true ? 'everything' : 'mine',
          count: revocable($.model.inventory?.rows ?? []).length,
        }),
      ),
    RevokeAllConfirmed: ($, { scope }) => $.evolve({ busy: true, error: '', notice: '' }).run(RunRevokeAll.make({ scope })),
    ResetPressed: ($, { target }) => $.run(AskReset.make({ target, expiry: defaultExpiryOf($.model.status?.options ?? []) })),
    ResetConfirmed: ($, { target }) =>
      $.evolve({ busy: true, error: '', notice: '', reissued: null }).run(RunReset.make({ target, origin: $.model.inventory?.publicOrigin ?? null })),
    Reissued: ($, { label, url, copied }) =>
      $.evolve({
        reissued: url,
        error: '',
        notice: `Reset ${label}: the old link no longer opens. ${copied ? 'The new one is copied.' : 'This browser refused the clipboard: copy the new one below.'}`,
      }).run(LoadMultiplayer.make()),
    Cancelled: $ => $.evolve({}),
    // Each read is the whole answer for the people listed: a picture removed since the last one goes.
    Faces: ($, { pictures }) => $.evolve({ faces: pictures }),
  },
  // The listed people's faces, read again when the rows name other people or a picture may have changed (M37).
  subscriptions: ({ model }) => {
    const people = facePeopleOf(model.inventory?.rows ?? [])
    return [people.length !== 0 && ProfilePictures.watch(people, pictures => MultiplayerMessage.Faces({ pictures }))]
  },
  view: (h, model) => {
    const status = model.status
    const inventory = model.inventory
    const admin = status?.admin === true
    const settingRow = (input: { readonly key: string; readonly label: string; readonly note: string }, control: View.Children<MultiplayerMessage>[number]) =>
      h.div
        .key(input.key)
        .class(styles.row)
        .attr('data-multiplayer-option', input.key)
        .children(
          h.span.class(styles.rowText).children(h.span.class(styles.label).children(input.label), h.span.class(settingsNote).children(input.note)),
          h.span.class(styles.control).children(control),
        )

    const optionRows =
      status === null
        ? []
        : [
            settingRow(
              { key: 'share-links', label: 'Public pages plugin', note: 'Read-only pages of a thread, served to anyone with the link. Owned by share-links.' },
              switchControl(h, {
                id: 'multiplayer-public-pages',
                label: 'Public pages',
                checked: status.plugins.shareLinks,
                onToggle: MultiplayerMessage.PublicPagesToggled(),
                disabled: !admin || model.busy,
                showLabel: true,
                text: status.plugins.shareLinks ? 'On' : 'Off',
              }),
            ),
            ...optionChoices.map(option => {
              const read = status.options.find(each => each.key === option.key)
              const value = selectValueOf(read)
              const known = value === '' || option.choices.some(choice => choice.value === value)
              const available = read?.available === true
              return settingRow(
                { key: option.key, label: option.label, note: available ? option.note : `${option.note} It is off, so this does nothing yet.` },
                SelectField(h, {
                  key: `option-${option.key}`,
                  props: {
                    id: `multiplayer-option-${option.key}`,
                    label: option.label,
                    value,
                    // The kit's Select draws an empty value as its placeholder: the default reads as itself, not a blank box.
                    placeholder: option.defaultLabel,
                    disabled: !admin || !available || model.busy,
                    options: [
                      { value: '', label: option.defaultLabel },
                      ...option.choices.map(choice => ({ value: choice.value, label: choice.label })),
                      ...(known ? [] : [{ value, label: value }]),
                    ],
                  },
                  onEmit: ({ value: picked }) => MultiplayerMessage.Picked({ key: option.key, value: picked }),
                }),
              )
            }),
          ]

    const rows = inventory?.rows ?? []
    const cell = (label: string, text: string, extra?: string) =>
      h.span.class(classes(styles.cell, extra ?? false)).children(h.span.class(styles.cellLabel).children(`${label}:`), text)
    /** A cell naming a person: their picture before the name once read (M37), the name alone otherwise. */
    const personCell = (label: string, text: string, person: Person | undefined, which: string) => {
      const url = person === undefined ? undefined : model.faces[ProfilePictures.keyOf(person)]
      return h.span
        .class(classes(styles.cell, styles.personCell))
        .children(h.span.class(styles.cellLabel).children(`${label}:`), ProfilePictures.face(h, url)?.attr('data-face', which) ?? null, text)
    }
    const exposureRows = rows.map(row =>
      h.li
        .key(`${row.kind}/${row.id}/${row.thread ?? ''}`)
        .class(styles.exposureRow)
        .attr('data-exposure-row', row.kind)
        .attr('data-exposure-id', row.id)
        .children(
          h.span.class(classes(styles.cell, styles.kind)).children(kindLabel[row.kind]),
          // A rule shares no one thread but every new thread of a project (M56): its place is that project.
          row.kind === 'rule' ? cell('Project', row.id) : cell('Thread', row.title ?? row.thread ?? '—'),
          personCell('Shared by', row.sharedByName ?? row.sharedBy ?? '—', peopleOf(row).sharedBy, 'shared-by'),
          personCell('Audience', row.audience, peopleOf(row).audience, 'audience'),
          cell('Role', row.role),
          cell('Created', age(row.createdAt, model.now), styles.muted),
          cell('Expires', until(row.expiresAt, model.now), styles.muted),
          cell('Opened', age(row.lastOpenedAt, model.now), styles.muted),
          h.span.class(styles.action).children(
            // Reset is the neutral bordered button beside the danger Revoke (M64): a ghost read as a lesser Revoke.
            row.kind === 'public-page' &&
              h.button
                .attr('type', 'button')
                .attr('data-exposure-reset', `${row.kind}/${row.id}`)
                .attr('aria-label', `Reset the link of the ${labelOf(row)}`)
                .attr('data-tip', 'A new link with the Public page expiry; the current one stops working')
                .attr('disabled', model.busy ? '' : undefined)
                .class(buttonClasses.secondarySm)
                .on('click', MultiplayerMessage.ResetPressed({ target: targetOf(row) }))
                .children('Reset link'),
            h.button
              .attr('type', 'button')
              .attr('data-exposure-revoke', `${row.kind}/${row.id}`)
              .attr('aria-label', `${verbOf(row.kind)} ${labelOf(row)}`)
              .attr('disabled', model.busy ? '' : undefined)
              .class(buttonClasses.danger)
              .on('click', MultiplayerMessage.RevokePressed({ target: targetOf(row) }))
              .children(verbOf(row.kind)),
          ),
        ),
    )
    const header = h.li
      .key('head')
      .class(classes(styles.exposureRow, styles.headRow))
      .attr('aria-hidden', 'true')
      .children(
        ...['Kind', 'Thread or project', 'Shared by', 'Audience', 'Role', 'Created', 'Expires', 'Opened'].map(name => h.span.class(styles.cell).children(name)),
        h.span.children(''),
      )
    const allCount = revocable(rows).length

    return h.section
      .attr('data-multiplayer-settings', inventory === null ? 'loading' : 'ready')
      .attr('aria-label', 'Multiplayer')
      .class(classes(settingsPanel, styles.section, phoneTargets))
      .children(
        model.error === '' ? [] : h.p.attr('role', 'alert').attr('data-multiplayer-error', '').class(classes(settingsNote, inlineError)).children(model.error),
        model.notice === '' ? [] : h.p.attr('role', 'status').attr('data-multiplayer-notice', '').class(settingsNote).children(model.notice),
        model.reissued === null
          ? []
          : h.div
              .class(styles.reissued)
              .children(
                h.input
                  .class(styles.link)
                  .attr('type', 'text')
                  .attr('readonly', '')
                  .attr('aria-label', 'New public page link')
                  .attr('data-multiplayer-reissued', '')
                  .value(model.reissued),
              ),
        status === null && model.error === ''
          ? h.div.class(settingsNote).children(PanelParts.loading(h, { label: 'Reading what is shared…', rows: 2, marker: 'data-multiplayer-reading' }))
          : [],
        status === null
          ? []
          : h.div
              .class(styles.block)
              .children(
                h.h3.class(styles.heading).children('Sharing options'),
                admin ? [] : h.p.class(settingsNote).attr('data-multiplayer-readonly', '').children('Only the installation owner changes these.'),
                ...optionRows,
              ),
        inventory === null
          ? []
          : h.div.class(styles.block).children(
              h.div.class(styles.headingRow).children(
                h.h3
                  .class(styles.heading)
                  .attr('id', 'multiplayer-exposure-title')
                  .children(inventory.admin ? 'Active exposure' : 'What you shared'),
                h.button
                  .attr('type', 'button')
                  .attr('data-multiplayer-revoke-all', String(allCount))
                  .attr('disabled', allCount === 0 || model.busy ? '' : undefined)
                  .class(buttonClasses.danger)
                  .on('click', MultiplayerMessage.RevokeAllPressed())
                  .children('Revoke all'),
              ),
              inventory.publicOrigin === null
                ? []
                : h.p.class(settingsNote).attr('data-multiplayer-origin', inventory.publicOrigin).children(`Links open on ${inventory.publicOrigin}.`),
              ...inventory.unavailable.map(each =>
                h.p
                  .key(`unavailable-${each.source}`)
                  .class(settingsNote)
                  .attr('data-multiplayer-unavailable', each.source)
                  .children(`Not checked: ${each.source} (${each.reason}).`),
              ),
              rows.length === 0
                ? h.p.class(settingsNote).attr('data-exposure-empty', '').children('Nothing is shared right now.')
                : h.ul
                    .class(styles.list)
                    .attr('aria-labelledby', 'multiplayer-exposure-title')
                    .children(header, ...exposureRows),
            ),
      )
  },
})

/** The page without its calls: what a scene draws and resolves by hand. */
export const MultiplayerSettingsNoDeps = Definition

export const MultiplayerSettings = MultiplayerSettingsNoDeps.pipe(
  Component.provide(
    [
      LoadMultiplayer.layer,
      WriteOption.layer,
      SetPublicPages.layer,
      RunRevoke.layer,
      RunRevokeAll.layer,
      RunReset.layer,
      Layer.mergeAll(AskRevoke.layer, AskRevokeAll.layer, AskReset.layer).pipe(Layer.provide(PageDialog.layer)),
    ],
    { local: true },
  ),
)

export default { component: MultiplayerSettings, events: IslandEvents } satisfies IslandModule
