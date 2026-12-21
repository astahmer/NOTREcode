import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { inlineError, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Context, Effect, Schema, Stream } from 'effect'

/** What the active profile asks of the page; `null` fields ask nothing. */
export const ProfileLook = Schema.Struct({ profile: Schema.NullOr(Schema.String), theme: Schema.NullOr(Schema.String), layout: Schema.NullOr(Schema.String) })
export type ProfileLook = typeof ProfileLook.Type

/**
 * The user profiles (`profiles.*`, plugins/config): which one applies here and why, the others to switch to. Called by
 * id with the fields it reads decoded here, so the page does not carry the profile contracts (they import the runtime's
 * config module). Every tag below is the contract's own, spelled out rather than widened to `string`:
 * `plugins/config/test/profiles-ui-contract.test.ts` fails the typecheck when the contract renames or retypes one.
 */
export const ProfileRow = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  source: Schema.Literals(['builtin', 'home', 'project', 'distribution']),
  active: Schema.Boolean,
  shadowed: Schema.Boolean,
  /** What it is composed from, in one line (`full + web[plugins]`); `null` for one that starts from nothing. */
  composition: Schema.NullOr(Schema.String),
  /** The built-ins it switches on and off. */
  enables: Schema.Array(Schema.String),
  disables: Schema.Array(Schema.String),
})
export type ProfileRow = typeof ProfileRow.Type

const ActiveProfile = Schema.Struct({
  name: Schema.String,
  selectedBy: Schema.Literals(['invocation', 'installation-project', 'installation', 'project']),
  source: Schema.String,
})

export const ProfileList = Schema.Struct({ active: Schema.NullOr(ActiveProfile), chosen: Schema.Boolean, profiles: Schema.Array(ProfileRow) })
export type ProfileList = typeof ProfileList.Type

/**
 * Settings › Profiles, the config plugin's `SettingsSection`: the active profile with where it came from, one row
 * per profile with a switch, the way back to the defaults, and the form that creates a profile. It reads and writes
 * through `profiles.*` only — by operation id, with the fields it reads decoded here, so the page never carries the
 * profile contracts (they import the runtime's config module) — and tells the page what the active profile asks of it
 * (`IslandEvents.LookAsked`), so a switch repaints the theme and applies the layout preset.
 */

const ProfileDocument = Schema.Struct({
  document: Schema.Struct({ layout: Schema.optionalKey(Schema.String), theme: Schema.optionalKey(Schema.String) }),
})
/**
 * One thing `profiles.diff` says a profile changes against another: a plugin switch, its theme or layout, a setting;
 * `value` is the compared profile's, `base` the one it is compared with.
 */
const DiffRow = Schema.Struct({
  kind: Schema.Literals(['setting', 'plugin', 'theme', 'layout']),
  key: Schema.String,
  plugin: Schema.String,
  value: Schema.Json,
  base: Schema.Json,
})
type DiffRow = typeof DiffRow.Type
export const ProfileComparison = Schema.Struct({ against: Schema.NullOr(Schema.String), rows: Schema.Array(DiffRow) })
export type ProfileComparison = typeof ProfileComparison.Type

const UseResult = Schema.Struct({ hint: Schema.String, name: Schema.NullOr(Schema.String) })
const CreateResult = Schema.Struct({ hint: Schema.String, name: Schema.String })
const UpdateResult = Schema.Struct({ hint: Schema.String, name: Schema.String })

/** What a new profile starts from: an empty profile, or the settings this installation and project have now. */
const CreateFrom = Schema.Literals(['defaults', 'current'])
type CreateFrom = typeof CreateFrom.Type

const noLook: ProfileLook = { profile: null, theme: null, layout: null }

/** `sharing.status`, the one field this panel reads: whether the home shares. */
const SharingOn = Schema.Struct({ on: Schema.Boolean })

type Kernel = Context.Service.Shape<typeof KernelClient>

const failed = (error: unknown) => Effect.succeed(ProfilesMessage.Failed({ message: describeError(error) }))

/**
 * `profiles.list`, then the active profile's `theme` and `layout` (`profiles.get`), and whether the home shares
 * (`sharing.status`): minimal is the solo set (M61, D148), so a home that shares and chose no profile is not on it, and
 * its row offers Use as the way back to solo (M64, D155). A build or caller without `sharing.status` reads as solo.
 */
const readProfiles = Effect.fn('profiles read')(function* (client: Kernel) {
  const list = yield* Effect.flatMap(client.invokeById('profiles.list', {}, { readOnly: true }), Schema.decodeUnknownEffect(ProfileList))
  const shares = yield* client.invokeById('sharing.status', {}, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SharingOn)),
    Effect.map(status => status.on),
    Effect.orElseSucceed(() => false),
  )
  const active = list.active
  // No profile applies (or the chosen one is gone): there is no document to read, and the defaults' look is `minimal`'s.
  if (active === null || active.source === 'missing') return { list, look: noLook, shares }
  const detail = yield* Effect.flatMap(client.invokeById('profiles.get', { name: active.name }), Schema.decodeUnknownEffect(ProfileDocument))

  return { list, look: { profile: active.name, theme: detail.document.theme ?? null, layout: detail.document.layout ?? null }, shares }
})

/** Whether the home shares, read with the list (absent: solo, as before M64). */
const Shares = Schema.optionalKey(Schema.Boolean)

export const ProfilesMessage = UiSchema.TaggedEnum({
  Loaded: { list: ProfileList, look: ProfileLook, shares: Shares },
  /** A switch finished: what the profiles are now, and the notice the operation answered with. */
  Used: { notice: Schema.String, list: ProfileList, look: ProfileLook, shares: Shares },
  /** A create finished: the new profile is in the list, and the operation's hint says how to try it. */
  Created: { notice: Schema.String, list: ProfileList, look: ProfileLook, shares: Shares },
  Failed: { message: Schema.String },
  Refresh: {},
  UseAsked: { name: Schema.String },
  ClearAsked: {},
  NameTyped: { value: Schema.String },
  DescriptionTyped: { value: Schema.String },
  FromChosen: { value: CreateFrom },
  CreateAsked: {},
  /** An edit finished: the profiles as they now stand, and the operation's hint. */
  Saved: { notice: Schema.String, list: ProfileList, look: ProfileLook, shares: Shares },
  EditAsked: { name: Schema.String },
  EditCancelled: {},
  EditNameTyped: { value: Schema.String },
  EditDescriptionTyped: { value: Schema.String },
  EditUseChosen: { value: Schema.String },
  /** Drop one plugin switch from the profile: the composition or the installation decides it again. */
  InheritAsked: { id: Schema.String },
  SaveAsked: {},
  /** Compare: open (or close) what switching to this profile changes against the active one. */
  CompareAsked: { name: Schema.String },
  Compared: { name: Schema.String, diff: ProfileComparison },
})

/**
 * What the island tells the page: what the active profile asks of it. A read and a switch both end here, because both
 * leave a look the page applies (a theme to repaint with, a preset to lay out).
 */
export const ProfilesEvents = IslandEvents

const lookAsked = (look: ProfileLook) => ProfilesEvents.LookAsked({ owner: look.profile ?? '', theme: look.theme, layout: look.layout })

type ProfilesMessage = typeof ProfilesMessage.Type

/** `profiles.diff` of one profile against the active one (or the defaults when none applies). */
export class CompareProfile extends Command.Service<CompareProfile>()('profiles-island/CompareProfile', {
  args: { name: Schema.String, against: Schema.NullOr(Schema.String) },
  success: ProfilesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, against }: { readonly name: string; readonly against: string | null }) =>
        client.invokeById('profiles.diff', against === null ? { name } : { name, against }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ProfileComparison)),
          Effect.map(diff => ProfilesMessage.Compared({ name, diff })),
          Effect.catch(error => failed(error)),
        )
    }),
  )
}

/** The profiles and the active one's look: the only read this panel makes. */
export class LoadProfiles extends Command.Service<LoadProfiles>()('profiles-island/LoadProfiles', {
  args: {},
  success: ProfilesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readProfiles(client).pipe(
          Effect.map(({ list, look, shares }) => ProfilesMessage.Loaded({ list, look, shares })),
          Effect.catch(error => failed(error)),
        )
    }),
  )
}

/** One switch (`name`) or the way back to the defaults (`null`), then the profiles as they now stand. */
export class UseProfile extends Command.Service<UseProfile>()('profiles-island/UseProfile', {
  args: { name: Schema.NullOr(Schema.String) },
  success: ProfilesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string | null }) =>
        client.invokeById('profiles.use', name === null ? { clear: true } : { name }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(UseResult)),
          Effect.flatMap(result =>
            readProfiles(client).pipe(Effect.map(({ list, look, shares }) => ProfilesMessage.Used({ notice: result.hint, list, look, shares }))),
          ),
          Effect.catch(error => failed(error)),
        )
    }),
  )
}

/**
 * Saving a profile from the form (`profiles.create`), then the profiles as they now stand so the new row is drawn. It
 * names, describes and starts the profile; `profiles.use` stays the person's own click on a row.
 */
export class CreateProfile extends Command.Service<CreateProfile>()('profiles-island/CreateProfile', {
  args: { name: Schema.String, description: Schema.String, fromCurrent: Schema.Boolean },
  success: ProfilesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, description, fromCurrent }: { readonly name: string; readonly description: string; readonly fromCurrent: boolean }) => {
        // A description left empty is one the person did not give: the operation writes the document it is handed.
        const named = description === '' ? { name } : { name, description }
        return client.invokeById('profiles.create', fromCurrent ? { ...named, fromCurrent: true } : named).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(CreateResult)),
          Effect.flatMap(result =>
            readProfiles(client).pipe(Effect.map(({ list, look, shares }) => ProfilesMessage.Created({ notice: result.hint, list, look, shares }))),
          ),
          Effect.catch(error => failed(error)),
        )
      }
    }),
  )
}

/** What `profiles.update` is asked: only the fields the person changed. */
// A type, not an interface: the kernel client takes JSON, which an interface's open shape never proves.
type UpdateRequest = {
  name: string
  description: string
  rename?: string
  use?: Array<string>
  inherit?: Array<string>
}

const updateRequest = (input: {
  readonly name: string
  readonly rename: string | null
  readonly description: string
  readonly use: ReadonlyArray<string> | null
  readonly inherit: ReadonlyArray<string>
}): UpdateRequest => {
  const request: UpdateRequest = { name: input.name, description: input.description }
  if (input.rename !== null) request.rename = input.rename
  if (input.use !== null) request.use = [...input.use]
  if (input.inherit.length > 0) request.inherit = [...input.inherit]
  return request
}

/**
 * Saving an edit of a stored profile (`profiles.update`), then the profiles as they now stand. `rename` and `use` are
 * `null` when the person left them as they were, so only what changed is written.
 */
export class SaveProfile extends Command.Service<SaveProfile>()('profiles-island/SaveProfile', {
  args: {
    name: Schema.String,
    rename: Schema.NullOr(Schema.String),
    description: Schema.String,
    use: Schema.NullOr(Schema.Array(Schema.String)),
    inherit: Schema.Array(Schema.String),
  },
  success: ProfilesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: {
        readonly name: string
        readonly rename: string | null
        readonly description: string
        readonly use: ReadonlyArray<string> | null
        readonly inherit: ReadonlyArray<string>
      }) =>
        client.invokeById('profiles.update', updateRequest(input)).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(UpdateResult)),
          Effect.flatMap(result =>
            readProfiles(client).pipe(Effect.map(({ list, look, shares }) => ProfilesMessage.Saved({ notice: result.hint, list, look, shares }))),
          ),
          Effect.catch(error => failed(error)),
        )
    }),
  )
}

const styles = {
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  diff: css.class({ display: 'flex', flexDirection: 'column', gap: 1, paddingBlock: 1, paddingInline: 1.75, backgroundColor: 'bg-raised' }),
  diffGroup: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  diffTitle: css.class({ fontSize: 'sm', fontWeight: 'semibold' }),
  diffRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1.5, fontSize: 'sm' }),
  diffKey: css.class({ fontFamily: 'mono', fontSize: 'sm', overflowWrap: 'anywhere' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '52px',
    paddingBlock: 1,
    paddingInline: 1.75,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'transparent',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    '&[data-active="true"]': { borderLeftColor: 'accent' },
    phone: { flexWrap: 'wrap' },
  }),
  // The base line belongs to the row above it: indented past the active row's marker, quiet, no actions.
  shadow: css.class({
    display: 'flex',
    alignItems: 'center',
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1.75,
    paddingLeft: 4,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'transparent',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  name: css.class({ fontSize: 'md', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  meta: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  current: css.class({ color: 'accent-ink', fontSize: 'sm', whiteSpace: 'nowrap' }),
  // The edit opens under its row, inside the same box (VS Code's profiles editor, folded into the list).
  editor: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
    gap: 1.5,
    paddingBlock: 1.5,
    paddingInline: 1.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  wide: css.class({ gridColumn: '1 / -1' }),
  switches: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  switchToken: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    minHeight: '24px',
    paddingLeft: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
  }),
  switchRemove: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '24px',
    minHeight: '24px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    phone: { minWidth: '44px', minHeight: '44px' },
  }),
  actions: css.class({ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end', gap: 1 }),
  rowActions: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  head: css.class({ margin: 0, fontSize: 'md' }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  form: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr)) auto',
    gap: 1,
    alignItems: 'end',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, fontSize: 'xs', color: 'fg-muted' }),
  input: css.class(
    {
      boxSizing: 'border-box',
      minHeight: '32px',
      paddingBlock: 0.5,
      paddingInline: 1,
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border',
      borderRadius: 'md',
      backgroundColor: 'bg-raised',
      color: 'fg',
      font: 'inherit',
      fontSize: 'md',
      _focus: { borderColor: 'border-strong' },
      phone: { minHeight: '44px' },
    },
    { width: '100%' },
  ),
}

/**
 * How a person reads `selectedBy` (the runtime's `ProfileSelectedBy`), keyed by any tag: a value this build does not
 * know shows its own tag.
 */
interface SelectedByWords {
  readonly [selectedBy: string]: string
}

const selectedByText: SelectedByWords = {
  invocation: 'chosen with --profile or NOTRECODE_PROFILE',
  installation: 'the installation default',
  'installation-project': 'the installation default for this project',
  project: 'this project’s choice',
}

const plugins = (count: number) => `${count} plugin${count === 1 ? '' : 's'}`

/** Where it lives, then what it is made of: the composition and how many plugins it switches on and off. */
const sourceText = (row: ProfileRow) =>
  [
    row.source === 'builtin' ? 'Built in' : row.source === 'project' ? 'In this project' : 'In your home',
    row.shadowed ? 'hidden by your home copy' : '',
    row.composition === null ? '' : `from ${row.composition}`,
    row.enables.length === 0 ? '' : `+${plugins(row.enables.length)}`,
    row.disables.length === 0 ? '' : `−${plugins(row.disables.length)}`,
  ]
    .filter(part => part !== '')
    .join(' · ')

/** A profile a person can edit: one stored in the home or the project, never a built-in. */
const editable = (row: ProfileRow) => row.source === 'home' || row.source === 'project'

/** The active profile in one line, and why it is the active one. */
const summaryOf = (model: ProfilesModel, active: ProfileList['active']) => {
  // A refused read is not "no profile applies": the headline only claims the defaults once the list actually said so.
  if (model.list === null) {
    return model.error === '' ? 'Reading profiles…' : 'The active profile could not be read; the profiles are not shown.'
  }
  if (active === null) return model.shares ? 'The defaults, shared: no profile applies here.' : 'The defaults (minimal): no profile applies here.'
  return `${active.name}, ${selectedByText[active.selectedBy] ?? active.selectedBy}${active.source === 'missing' ? ' — that profile is gone; pick another or go back to the defaults' : ''}.`
}

/** What the active profile asks of the page, when it asks anything. */
const lookText = (look: ProfileLook) =>
  [look.theme === null ? '' : `Theme ${look.theme}`, look.layout === null ? '' : `layout ${look.layout}`].filter(part => part !== '').join(' · ') +
  ' from the profile.'

const ProfilesModelSchema = Schema.Struct({
  list: Schema.NullOr(ProfileList),
  look: ProfileLook,
  /** The home shares: it is not on minimal, the solo set, even when no profile applies. */
  shares: Schema.Boolean,
  /** The profile a switch is on its way to, `''` for none. */
  busy: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  /** The Create form's fields, as typed; `from` is what the new profile starts from. */
  draft: Schema.Struct({ name: Schema.String, description: Schema.String, from: CreateFrom }),
  /** A create is on its way to the kernel. */
  creating: Schema.Boolean,
  /** The profile being edited (`''`: none) and the edit as typed; `use` `''` is no composition. */
  editing: Schema.String,
  edit: Schema.Struct({ name: Schema.String, description: Schema.String, use: Schema.String, inherit: Schema.Array(Schema.String) }),
  saving: Schema.Boolean,
  /** The profile Compare is open on (`''`: none) and its diff, once read. */
  comparing: Schema.String,
  comparison: Schema.NullOr(ProfileComparison),
})
type ProfilesModel = typeof ProfilesModelSchema.Type
type H = Html.Tags<ProfilesMessage>

const ProfilesDef = Html.component({
  name: 'Profiles',
  model: ProfilesModelSchema,
  message: ProfilesMessage,
  events: ProfilesEvents,
})

const rowView = (h: H, model: ProfilesModel, row: ProfileRow) => {
  // A project copy under a same-named home profile is that profile's base, not a second choice: one quiet line under the
  // active row, with no badge and no actions of its own (owner round 84).
  if (row.shadowed)
    return h.li.key(`${row.name}:base`).class(styles.shadow).attr('data-profile-base', row.name).children('also in this project, hidden by your home copy')
  // No profile applies: the defaults are `minimal`'s, so that row is the current one, unless the home shares: minimal is
  // also the solo set (M61), and its Use is then the way back to solo (M64, D155).
  const current = row.active || (model.list?.active === null && row.name === 'minimal' && !model.shares)
  return h.li
    .key(row.name)
    .class(styles.row)
    .attr('data-profile', row.name)
    .attr('data-active', String(current))
    .children(
      h.div
        .class(styles.text)
        .children(
          h.span.class(styles.name).children(row.name),
          row.description !== '' && h.span.class(styles.meta).children(row.description),
          h.span.class(styles.meta).children(sourceText(row)),
        ),
      h.div.class(styles.rowActions).children(
        current
          ? h.span.class(styles.current).children('Active')
          : Button(h, {
              props: { type: 'button', disabled: model.busy !== '' },
              onPress: ProfilesMessage.UseAsked({ name: row.name }),
            })
              .attr('id', `profile-use-${row.name}`)
              .attr('data-profile-use', row.name)
              .attr('aria-label', `Use the ${row.name} profile`)
              .class(buttonClasses.secondarySm)
              .children(model.busy === row.name ? 'Switching…' : 'Use'),
        !(!editable(row) || model.editing === row.name) &&
          Button(h, { props: { type: 'button' }, onPress: ProfilesMessage.EditAsked({ name: row.name }) })
            .attr('id', `profile-edit-${row.name}`)
            .attr('aria-label', `Edit the ${row.name} profile`)
            .class(buttonClasses.ghostSm)
            .children('Edit'),
        !current &&
          Button(h, { props: { type: 'button' }, onPress: ProfilesMessage.CompareAsked({ name: row.name }) })
            .attr('id', `profile-compare-${row.name}`)
            .attr('aria-label', `Compare ${row.name} with the active profile`)
            .attr('aria-expanded', String(model.comparing === row.name))
            .class(buttonClasses.ghostSm)
            .children('Compare'),
      ),
    )
}

const diffGroups = [
  { kind: 'plugin', title: 'Plugins' },
  { kind: 'theme', title: 'Theme' },
  { kind: 'layout', title: 'Layout' },
  { kind: 'setting', title: 'Settings' },
] as const

/** A value as a person reads it: a switch on or off, nothing chosen as none, text as itself. */
const diffValue = (row: DiffRow, value: Schema.Json): string => {
  if (row.kind === 'plugin' && typeof value === 'boolean') return value ? 'on' : 'off'
  if (value === null) return 'none'
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** What switching to `name` changes, grouped as `notre profiles diff` groups it (GitHub's compare, VS Code's profile contents). */
const diffView = (h: H, model: ProfilesModel, name: string, comparison: ProfileComparison) =>
  h.li
    .key(`${name}-diff`)
    .attr('id', `profile-diff-${name}`)
    .attr('aria-label', `What ${name} changes against ${comparison.against ?? 'the defaults'}`)
    .class(styles.diff)
    .children(
      // Both profiles named first, and the switch under what it changes (council: GitHub's compare names base and head).
      h.p
        .class(styles.diffTitle)
        .attr('id', `profile-diff-${name}-title`)
        .children(`${comparison.against ?? 'The defaults'} → ${name}`),
      comparison.rows.length === 0
        ? h.p.class(styles.meta).children(`Nothing differs from ${comparison.against ?? 'the defaults'}.`)
        : diffGroups.flatMap(group => {
            const rows = comparison.rows.filter(row => row.kind === group.kind)
            return rows.length === 0
              ? []
              : [
                  h.div
                    .key(group.kind)
                    .attr('data-diff-kind', group.kind)
                    .class(styles.diffGroup)
                    .children(
                      h.span.class(styles.diffTitle).children(group.title),
                      ...rows.map(row =>
                        h.div
                          .key(row.key)
                          .class(styles.diffRow)
                          .children(
                            h.span.class(styles.diffKey).children(row.kind === 'plugin' ? row.plugin : row.key),
                            h.span.class(styles.meta).children(`${diffValue(row, row.base)} → ${diffValue(row, row.value)}`),
                          ),
                      ),
                    ),
                ]
          }),
      Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: ProfilesMessage.UseAsked({ name }) })
        .attr('id', `profile-diff-use-${name}`)
        .class(buttonClasses.secondarySm)
        .children(`Use ${name}`),
    )

/** The `Starts from` choices: nothing, or another profile it is composed from (`full`, `minimal`, a teammate's). */
const useChoices = (model: ProfilesModel, editing: string) => [
  { value: '', label: 'Nothing (the defaults)' },
  ...(model.list?.profiles ?? []).filter(each => each.name !== editing).map(each => ({ value: each.name, label: each.name })),
]

/** One profile opened for editing: its name, description, what it starts from, its plugin switches, Save and Cancel. */
const editorView = ProfilesDef.fragment((h, model: ProfilesModel, row: ProfileRow) => {
  const switches = [...row.enables.map(id => ({ id, on: true })), ...row.disables.map(id => ({ id, on: false }))].filter(
    each => !model.edit.inherit.includes(each.id),
  )
  const field = (id: string, label: string, value: string, typed: (value: string) => ProfilesMessage) =>
    h.label
      .class(styles.field)
      .attr('for', id)
      .children(
        label,
        h.input
          .attr('id', id)
          .class(styles.input)
          .attr('type', 'text')
          .attr('autocomplete', 'off')
          .value(value)
          .on('input', ({ value: next }) => typed(next)),
      )
  return h.li
    .key(`${row.name}:edit`)
    .attr('id', 'profile-editor')
    .class(styles.editor)
    .children(
      field('profile-edit-name', 'Name', model.edit.name, value => ProfilesMessage.EditNameTyped({ value })),
      field('profile-edit-description', 'Description', model.edit.description, value => ProfilesMessage.EditDescriptionTyped({ value })),
      h.label
        .class(styles.field)
        .attr('for', 'profile-edit-use')
        .children(
          'Starts from',
          SelectField(h, {
            key: 'profile-edit-use',
            props: {
              id: 'profile-edit-use',
              label: 'Starts from',
              value: model.edit.use,
              placeholder: 'Nothing (the defaults)',
              options: useChoices(model, row.name),
              wide: true,
            },
            onEmit: { Changed: ({ value }) => ProfilesMessage.EditUseChosen({ value }) },
          }),
        ),
      h.div.class(styles.field).children(
        'Plugin switches',
        switches.length === 0
          ? h.span.class(styles.meta).children('None: the composition and the installation decide.')
          : h.div.class(styles.switches).children(
              ...switches.map(each =>
                h.span
                  .key(each.id)
                  .class(styles.switchToken)
                  .attr('data-profile-switch', each.id)
                  .children(
                    `${each.on ? '+' : '−'} ${each.id}`,
                    h.button
                      .attr('type', 'button')
                      .class(styles.switchRemove)
                      .attr('aria-label', `Drop the ${each.id} switch`)
                      .on('click', () => ProfilesMessage.InheritAsked({ id: each.id }))
                      .children('×'),
                  ),
              ),
            ),
      ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: ProfilesMessage.EditCancelled() })
          .attr('id', 'profile-edit-cancel')
          .class(buttonClasses.ghostSm)
          .children('Cancel'),
        Button(h, { props: { type: 'button', disabled: model.saving || model.edit.name.trim() === '' }, onPress: ProfilesMessage.SaveAsked() })
          .attr('id', 'profile-edit-save')
          .class(buttonClasses.primarySm)
          .children(model.saving ? 'Saving…' : 'Save'),
      ),
    )
})

/** The starting points the form offers, in the words a person reads them in. */
const fromText = {
  defaults: 'the defaults (empty)',
  current: 'the settings here now',
} satisfies Record<CreateFrom, string>

const fromValues: ReadonlyArray<CreateFrom> = ['defaults', 'current']

/** The Create form: a name, a description, what it starts from, and the one button that saves it. */
const createView = ProfilesDef.fragment((h, model: ProfilesModel) => {
  const name = model.draft.name.trim()
  return h.div.children(
    h.h3.class(styles.heading).children('Create a profile'),
    h.div
      .attr('id', 'profile-create-form')
      .class(styles.form)
      .children(
        h.label
          .class(styles.field)
          .attr('for', 'profile-create-name')
          .children(
            'Name',
            h.input
              .attr('id', 'profile-create-name')
              .class(styles.input)
              .attr('type', 'text')
              .attr('autocomplete', 'off')
              .attr('placeholder', 'your-name')
              .value(model.draft.name)
              .on('input', ({ value }) => ProfilesMessage.NameTyped({ value })),
          ),
        h.label
          .class(styles.field)
          .attr('for', 'profile-create-description')
          .children(
            'Description',
            h.input
              .attr('id', 'profile-create-description')
              .class(styles.input)
              .attr('type', 'text')
              .value(model.draft.description)
              .on('input', ({ value }) => ProfilesMessage.DescriptionTyped({ value })),
          ),
        h.label
          .class(styles.field)
          .attr('for', 'profile-create-from')
          .children(
            'Start from',
            SelectField(h, {
              key: 'profile-create-from',
              props: {
                id: 'profile-create-from',
                label: 'Start from',
                value: model.draft.from,
                options: fromValues.map(from => ({ value: from, label: fromText[from] })),
                wide: true,
              },
              onEmit: { Changed: ({ value }) => ProfilesMessage.FromChosen({ value: value === 'current' ? 'current' : 'defaults' }) },
            }),
          ),
        Button(h, { props: { type: 'button', disabled: model.creating || name === '' }, onPress: ProfilesMessage.CreateAsked() })
          .attr('id', 'profile-create')
          .class(buttonClasses.primarySm)
          .children(model.creating ? 'Creating…' : 'Create'),
      ),
    model.notice !== '' && h.p.attr('id', 'profile-create-notice').attr('role', 'status').class(settingsNote).children(model.notice),
  )
})

export const ProfilesNoDeps = ProfilesDef.make({
  init: $ =>
    $.set({
      list: null,
      look: noLook,
      shares: false,
      busy: '',
      notice: '',
      error: '',
      draft: { name: '', description: '', from: 'defaults' },
      creating: false,
      editing: '',
      edit: { name: '', description: '', use: '', inherit: [] },
      saving: false,
      comparing: '',
      comparison: null,
    }).run(LoadProfiles.make({})),
  update: {
    Refresh: $ => $.run(LoadProfiles.make({})),
    Loaded: ($, { list, look, shares }) => $.evolve({ list, look, shares: shares ?? false, busy: '', error: '' }).emit(lookAsked(look)),
    Used: ($, { notice, list, look, shares }) => $.evolve({ list, look, shares: shares ?? false, busy: '', notice, error: '' }).emit(lookAsked(look)),
    // A created profile is not the active one: the look the page applies does not change, so nothing is emitted.
    Created: ($, { notice, list, look, shares }) =>
      $.evolve({ list, look, shares: shares ?? false, creating: false, notice, error: '', draft: { ...$.model.draft, name: '', description: '' } }),
    Failed: ($, { message }) => $.evolve({ busy: '', creating: false, saving: false, error: message }),
    CompareAsked: ($, { name }) =>
      $.model.comparing === name
        ? $.evolve({ comparing: '', comparison: null })
        : $.evolve({ comparing: name, comparison: null }).run(
            CompareProfile.make({
              name,
              against: $.model.list?.active === null || $.model.list?.active.source === 'missing' ? null : ($.model.list?.active.name ?? null),
            }),
          ),
    Compared: ($, { name, diff }) => ($.model.comparing === name ? $.evolve({ comparison: diff }) : $),
    Saved: ($, { notice, list, look, shares }) =>
      $.evolve({ list, look, shares: shares ?? false, saving: false, editing: '', notice, error: '' }).emit(lookAsked(look)),
    EditAsked: ($, { name }) => {
      const row = $.model.list?.profiles.find(each => each.name === name)
      if (row === undefined || !editable(row)) return $
      // A composition of one plain profile is a choice the select shows; a richer one stays as written until changed.
      const use = row.composition !== null && /^[a-z0-9][a-z0-9-]*$/u.test(row.composition) ? row.composition : ''
      return $.evolve({ editing: name, edit: { name: row.name, description: row.description, use, inherit: [] }, notice: '', error: '' })
    },
    EditCancelled: $ => $.evolve({ editing: '', error: '' }),
    EditNameTyped: ($, { value }) => $.evolve({ edit: { ...$.model.edit, name: value }, error: '' }),
    EditDescriptionTyped: ($, { value }) => $.evolve({ edit: { ...$.model.edit, description: value } }),
    EditUseChosen: ($, { value }) => $.evolve({ edit: { ...$.model.edit, use: value } }),
    InheritAsked: ($, { id }) => $.evolve({ edit: { ...$.model.edit, inherit: [...$.model.edit.inherit, id] } }),
    // Saving is a person's action from the editor; only what changed is asked for.
    SaveAsked: $ => {
      const row = $.model.list?.profiles.find(each => each.name === $.model.editing)
      const name = $.model.edit.name.trim()
      if (row === undefined || $.model.saving || name === '') return $
      const before = row.composition !== null && /^[a-z0-9][a-z0-9-]*$/u.test(row.composition) ? row.composition : ''
      return $.evolve({ saving: true, notice: '', error: '' }).run(
        SaveProfile.make({
          name: row.name,
          rename: name === row.name ? null : name,
          description: $.model.edit.description.trim(),
          use: $.model.edit.use === before ? null : $.model.edit.use === '' ? [] : [$.model.edit.use],
          inherit: $.model.edit.inherit,
        }),
      )
    },
    UseAsked: ($, { name }) => ($.model.busy === '' ? $.evolve({ busy: name, notice: '', error: '' }).run(UseProfile.make({ name })) : $),
    ClearAsked: $ => ($.model.busy === '' ? $.evolve({ busy: 'defaults', notice: '', error: '' }).run(UseProfile.make({ name: null })) : $),
    NameTyped: ($, { value }) => $.evolve({ draft: { ...$.model.draft, name: value }, error: '' }),
    DescriptionTyped: ($, { value }) => $.evolve({ draft: { ...$.model.draft, description: value }, error: '' }),
    FromChosen: ($, { value }) => $.evolve({ draft: { ...$.model.draft, from: value } }),
    // Creating is a person's action, done from this form: a blank name has nothing to save, and one at a time.
    CreateAsked: $ => {
      const name = $.model.draft.name.trim()
      if ($.model.creating || name === '') return $
      return $.evolve({ creating: true, notice: '', error: '' }).run(
        CreateProfile.make({ name, description: $.model.draft.description.trim(), fromCurrent: $.model.draft.from === 'current' }),
      )
    },
  },
  subscriptions: () => [
    // A switch elsewhere (the CLI, an agent, another page) swaps a generation: read the profiles again, so the badge
    // and the look follow it rather than going stale.
    Subscription.make(
      'profilesRefresh',
      Stream.unwrap(KernelClient.use(client => Effect.succeed(client.generations))).pipe(
        Stream.drop(1),
        Stream.map(() => ProfilesMessage.Refresh()),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ],
  view: (h, model) => {
    const active = model.list?.active ?? null
    return h.section
      .attr('id', 'profiles')
      .class(settingsPanel)
      .children(
        h.p
          .attr('id', 'profile-active')
          .class(styles.head)
          .attr('data-active-profile', active?.name ?? '')
          .children(summaryOf(model, active)),
        !(model.look.theme === null && model.look.layout === null) && h.p.class(settingsNote).children(lookText(model.look)),
        model.list === null
          ? model.error === ''
            ? h.p.attr('aria-busy', 'true').class(settingsNote).children('Reading profiles…')
            : null
          : h.ul
              .class(styles.list)
              .children(
                ...model.list.profiles.flatMap(row => [
                  rowView(h, model, row),
                  model.editing === row.name && !row.shadowed ? editorView(h, model, row) : null,
                  model.comparing === row.name && model.comparison !== null && !row.shadowed ? diffView(h, model, row.name, model.comparison) : null,
                ]),
              ),
        active !== null &&
          Button(h, {
            props: { type: 'button', disabled: model.busy !== '' },
            onPress: ProfilesMessage.ClearAsked(),
          })
            .attr('id', 'profile-clear')
            .class(buttonClasses.ghostSm)
            .children('Back to the defaults'),
        model.notice !== '' && h.p.attr('role', 'status').class(settingsNote).children(model.notice),
        model.error !== '' && h.p.attr('role', 'alert').class(inlineError).children(model.error),
        // Nothing is created out of a list that could not be read: the form would offer a name that may already exist.
        model.list !== null && createView(h, model),
      )
  },
})

/** Profiles on Effect UI: its Commands read and write through the page's connection, provided by the island at mount. */
export const Profiles = ProfilesNoDeps.pipe(
  Component.provide([LoadProfiles.layer, UseProfile.layer, CreateProfile.layer, SaveProfile.layer, CompareProfile.layer]),
)

export default { component: Profiles, events: ProfilesEvents } satisfies IslandModule
