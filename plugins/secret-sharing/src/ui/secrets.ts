import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Schema } from 'effect'
import { Grant, SecretMachine, secretsGrantsApprove, secretsGrantsList, secretsGrantsPropose, secretsGrantsRevoke, secretsMachines } from '../contracts.ts'

/**
 * The Secrets page: every alias this installation knows, with a "Shared with" column and a share dialog, after GitHub's
 * organization secrets ("Repository access": the list column and the "Selected repositories" picker) and Vercel's
 * environment variables (one row per name, its targets as chips). A person shares from here, which proposes and approves
 * the grant in one step; a grant an agent or a machine proposed waits in an approval card on top. The machine is picked
 * from the fleet's workers and the federation peers (`secrets.machines`), like GitHub's "Selected repositories" list: a
 * peer carries its key, a worker its fleet id, and Other… keeps a pasted key. Stopping a share
 * previews first (how many running processes stop), then revokes. Values never reach the page: only names and grants.
 */

const SecretRow = Schema.Struct({ alias: Schema.String, state: Schema.Literals(['set', 'missing']), store: Schema.NullOr(Schema.String) })
type SecretRow = typeof SecretRow.Type

/** `secrets.list` is the runtime's built-in; only the fields this page draws are read, decoded once here. */
const SecretsAnswer = Schema.decodeUnknownEffect(Schema.Struct({ secrets: Schema.Array(SecretRow) }))

const Draft = Schema.Struct({ secret: Schema.String, machine: Schema.String, label: Schema.String, scope: Schema.String })
type Draft = typeof Draft.Type

/** The run kinds a person picks from; any other lower-case word is accepted too. */
const scopes = ['bridge', 'fleet', 'agent'] as const

export const SecretsMessage = UiSchema.TaggedEnum({
  Loaded: { secrets: Schema.Array(SecretRow), grants: Schema.Array(Grant) },
  Failed: { message: Schema.String },
  ClickedRetry: {},
  ClickedShare: { secret: Schema.String },
  MachinesLoaded: { machines: Schema.Array(SecretMachine) },
  PickedMachine: { choice: Schema.String },
  TypedSecret: { value: Schema.String },
  TypedMachine: { value: Schema.String },
  TypedLabel: { value: Schema.String },
  TypedScope: { value: Schema.String },
  ClickedCancel: {},
  ClickedSubmit: {},
  Shared: { grant: Grant },
  ClickedApprove: { id: Schema.String },
  Approved: { grant: Grant },
  ClickedStop: { id: Schema.String },
  StopPreviewed: { id: Schema.String, leases: Schema.Int },
  ClickedKeep: {},
  ClickedConfirmStop: { id: Schema.String },
  Stopped: { grant: Grant, leases: Schema.Int },
})

export class LoadSecrets extends Command.Service<LoadSecrets>()('secret-sharing-island/LoadSecrets', {
  args: {},
  success: SecretsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all([Effect.flatMap(client.invokeById('secrets.list', {}), SecretsAnswer), client.invoke(secretsGrantsList, {})], {
          concurrency: 'unbounded',
        }).pipe(
          Effect.match({
            onSuccess: ([listed, granted]) => SecretsMessage.Loaded({ secrets: listed.secrets, grants: granted.grants }),
            onFailure: error => SecretsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The machines to pick from; a source that cannot answer leaves the list empty, and Other… still takes a pasted key. */
export class LoadMachines extends Command.Service<LoadMachines>()('secret-sharing-island/LoadMachines', {
  args: {},
  success: SecretsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(secretsMachines, {}).pipe(
          Effect.orElseSucceed((): ReadonlyArray<SecretMachine> => []),
          Effect.map(machines => SecretsMessage.MachinesLoaded({ machines })),
        )
    }),
  )
}

/** A person shares from the page: the grant is proposed and approved by the same decision. */
export class ShareSecret extends Command.Service<ShareSecret>()('secret-sharing-island/ShareSecret', {
  args: { draft: Draft },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ draft }: { readonly draft: Draft }) => {
        const base = { secret: draft.secret.trim(), machine: draft.machine.trim(), scope: draft.scope.trim() }
        const label = draft.label.trim()
        return client.invoke(secretsGrantsPropose, label === '' ? base : { ...base, machineLabel: label }).pipe(
          Effect.flatMap(proposed => client.invoke(secretsGrantsApprove, { id: proposed.grant.id })),
          Effect.match({
            onSuccess: approved => SecretsMessage.Shared({ grant: approved.grant }),
            onFailure: error => SecretsMessage.Failed({ message: describeError(error) }),
          }),
        )
      }
    }),
  )
}

export class ApproveGrant extends Command.Service<ApproveGrant>()('secret-sharing-island/ApproveGrant', {
  args: { id: Schema.String },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(secretsGrantsApprove, { id }).pipe(
          Effect.match({
            onSuccess: approved => SecretsMessage.Approved({ grant: approved.grant }),
            onFailure: error => SecretsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Without `confirm`, revoking answers what it would stop and changes nothing. */
export class PreviewStop extends Command.Service<PreviewStop>()('secret-sharing-island/PreviewStop', {
  args: { id: Schema.String },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(secretsGrantsRevoke, { id }).pipe(
          Effect.match({
            onSuccess: preview => SecretsMessage.StopPreviewed({ id, leases: preview.leases }),
            onFailure: error => SecretsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class StopSharing extends Command.Service<StopSharing>()('secret-sharing-island/StopSharing', {
  args: { id: Schema.String },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(secretsGrantsRevoke, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: revoked => SecretsMessage.Stopped({ grant: revoked.grant, leases: revoked.leases }),
            onFailure: error => SecretsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const SecretsModel = Schema.Struct({
  loaded: Schema.Boolean,
  secrets: Schema.Array(SecretRow),
  grants: Schema.Array(Grant),
  /** The open share form; null when closed. */
  draft: Schema.NullOr(Draft),
  /** The machines the form offers, read when it opens. */
  machines: Schema.Array(SecretMachine),
  /** The picked row: `peer:<did>`, `worker:fleet:<name>`, `other`, or `''` before a pick. */
  choice: Schema.String,
  /** The grant whose stop is being confirmed, with how many running processes it would stop. */
  stopping: Schema.NullOr(Schema.Struct({ id: Schema.String, leases: Schema.Int })),
  busy: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
})
type SecretsModel = typeof SecretsModel.Type

const aliasPattern = /^[A-Za-z_][A-Za-z0-9_]*$/u
const scopePattern = /^[a-z][a-z0-9.-]*$/u
const machineIdPattern = /^(did:key:|fleet:)./u

/** What still keeps the form from sharing, in the person's words; `''` when it can be sent. */
const draftProblem = (draft: Draft): string => {
  if (!aliasPattern.test(draft.secret.trim())) return 'Name the secret by its alias, like DISCORD_TOKEN.'
  if (!machineIdPattern.test(draft.machine.trim())) return 'Paste the machine key: run notre federation id on that machine to print it.'
  if (!scopePattern.test(draft.scope.trim())) return 'Pick the kind of run that may read it (bridge, fleet, agent).'
  return ''
}

/** A machine as a person reads it: its label, else the end of its key. */
const machineName = (grant: Grant): string => grant.machineLabel ?? `…${grant.machine.slice(-8)}`

/** Every alias the page lists: what the installation references, plus any alias a grant names. */
const rowsOf = (model: SecretsModel): ReadonlyArray<{ readonly alias: string; readonly row: SecretRow | undefined }> => {
  const listed = model.secrets.map(row => ({ alias: row.alias, row }))
  const known = new Set(listed.map(each => each.alias))
  const granted = [...new Set(model.grants.map(grant => grant.secret))].filter(alias => !known.has(alias)).map(alias => ({ alias, row: undefined }))
  return [...listed, ...granted].toSorted((left, right) => left.alias.localeCompare(right.alias))
}

/** The machines this installation already shares with: what the machine field offers first. */
const knownMachines = (grants: ReadonlyArray<Grant>) => {
  const byKey = new Map<string, string>()
  for (const grant of grants) if (!byKey.has(grant.machine)) byKey.set(grant.machine, grant.machineLabel ?? '')
  return [...byKey]
}

const choiceOf = (machine: SecretMachine) => `${machine.kind}:${machine.id}`

/** The key and name fields show for Other…, and when there is nothing to pick. */
const asksForKey = (model: SecretsModel) => model.machines.length === 0 || model.choice === 'other'

const styles = {
  row: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 14rem) minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: 2,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) auto', rowGap: 1 },
  }),
  name: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  alias: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'sm', fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
  shared: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, minWidth: 0, phone: { gridColumn: '1 / -1', gridRow: 2 } }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    height: '24px',
    paddingInlineStart: '8px',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    phone: { height: '32px' },
  }),
  chipScope: css.class({ color: 'fg-muted' }),
  stop: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { width: '32px', height: '32px' },
  }),
  confirm: css.class({
    gridColumn: '1 / -1',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    padding: 1.25,
    borderRadius: 'md',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: 'sm',
  }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    phone: { padding: 1.5 },
  }),
  approval: css.class({ borderInlineStartWidth: '3px', borderInlineStartColor: 'warning' }),
  fields: css.class({ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1.5, phone: { gridTemplateColumns: 'minmax(0, 1fr)' } }),
  wide: css.class({ gridColumn: '1 / -1' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  problem: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  key: css.class({ margin: 0, overflowWrap: 'anywhere' }),
  monoInput: css.class({ fontFamily: 'mono', fontSize: 'sm' }),
  picker: css.class({ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, border: 'none', minWidth: 0 }),
  pickerLegend: css.class({ padding: 0, marginBottom: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  machines: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75 }),
  machine: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { borderColor: 'accent', backgroundColor: 'accent-subtle' },
    phone: { height: '44px' },
  }),
  machineKind: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  dot: css.class({
    width: '8px',
    height: '8px',
    flexShrink: 0,
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'fg-muted',
    '&[data-online="true"]': { backgroundColor: 'success', borderColor: 'success' },
    '&[data-online="false"]': { backgroundColor: 'fg-muted' },
  }),
}

export const SecretsEvents = IslandEvents

const SecretsDef = Html.component({ name: 'Secrets', model: SecretsModel, message: SecretsMessage, events: IslandEvents })

const field = SecretsDef.fragment(
  (
    h,
    options: {
      readonly id: string
      readonly label: string
      readonly value: string
      readonly placeholder: string
      readonly list?: string
      readonly mono?: boolean
      readonly wide?: boolean
      readonly onInput: (value: string) => typeof SecretsMessage.Type
    },
  ) =>
    h.label
      .attr('for', options.id)
      .class(classes(panelClasses.field, options.wide === true && styles.wide))
      .children(
        options.label,
        h.input
          .attr('id', options.id)
          .attr('data-secret-field', options.id)
          .attr('type', 'text')
          .attr('autocomplete', 'off')
          .attr('autocapitalize', 'none')
          .attr('spellcheck', 'false')
          .attr('placeholder', options.placeholder)
          .attr('list', options.list)
          .class(classes(panelClasses.input, options.mono === true && styles.monoInput))
          .value(options.value)
          .on('input', ({ value }) => options.onInput(value)),
      ),
)

/** One machine to pick: its online dot (hollow when nobody checked), its name and its kind. */
const machineButton = SecretsDef.fragment((h, model: SecretsModel, options: { readonly choice: string; readonly machine: SecretMachine | undefined }) =>
  h.button
    .key(options.choice)
    .attr('type', 'button')
    .attr('data-share-machine', options.choice)
    .attr('aria-pressed', String(model.choice === options.choice))
    .class(styles.machine)
    .on('click', SecretsMessage.PickedMachine({ choice: options.choice }))
    .children(
      options.machine === undefined
        ? ['Other…']
        : [
            h.span
              .attr('data-online', options.machine.online === null ? 'unknown' : String(options.machine.online))
              .attr('aria-label', options.machine.online === null ? 'reachability unknown' : options.machine.online ? 'online' : 'offline')
              .class(styles.dot),
            h.span.children(options.machine.name),
            h.span.class(styles.machineKind).children(options.machine.kind),
          ],
    ),
)

const machinePicker = SecretsDef.fragment((h, model: SecretsModel) =>
  h.fieldset
    .attr('data-share-machines', '')
    .class(styles.picker)
    .children(
      h.legend.class(styles.pickerLegend).children('Machine'),
      h.div
        .class(styles.machines)
        .children(
          ...model.machines.map(machine => machineButton(h, model, { choice: choiceOf(machine), machine })),
          machineButton(h, model, { choice: 'other', machine: undefined }),
        ),
    ),
)

/** The share dialog, inline above the list: secret, the kind of run, and the machine picked from the list or pasted. */
const shareForm = SecretsDef.fragment((h, model: SecretsModel, draft: Draft) => {
  const problem = draftProblem(draft)
  const pasting = asksForKey(model)
  return h.form
    .attr('id', 'secret-share-form')
    .attr('aria-label', 'Share a secret')
    .class(styles.card)
    .on('submit', () => SecretsMessage.ClickedSubmit(), { preventDefault: true })
    .children(
      h.h2.class(panelClasses.sectionTitle).children('Share a secret'),
      h.div.class(styles.fields).children(
        field(h, {
          id: 'share-secret',
          label: 'Secret',
          value: draft.secret,
          placeholder: 'DISCORD_TOKEN',
          list: 'share-secrets',
          mono: true,
          onInput: value => SecretsMessage.TypedSecret({ value }),
        }),
        field(h, {
          id: 'share-scope',
          label: 'Runs',
          value: draft.scope,
          placeholder: 'bridge',
          list: 'share-scopes',
          onInput: value => SecretsMessage.TypedScope({ value }),
        }),
        model.machines.length === 0 ? [] : machinePicker(h, model),
        pasting
          ? field(h, {
              id: 'share-machine',
              label: 'Machine key',
              value: draft.machine,
              placeholder: 'did:key:z6Mk…',
              list: 'share-machines',
              mono: true,
              wide: true,
              onInput: value => SecretsMessage.TypedMachine({ value }),
            })
          : [],
        pasting
          ? field(h, {
              id: 'share-label',
              label: 'Machine name',
              value: draft.label,
              placeholder: 'my-laptop',
              onInput: value => SecretsMessage.TypedLabel({ value }),
            })
          : [],
      ),
      h.datalist.attr('id', 'share-secrets').children(...rowsOf(model).map(each => h.option.key(each.alias).attr('value', each.alias))),
      h.datalist.attr('id', 'share-scopes').children(...scopes.map(scope => h.option.key(scope).attr('value', scope))),
      h.datalist
        .attr('id', 'share-machines')
        .children(...knownMachines(model.grants).map(([key, label]) => h.option.key(key).attr('value', key).children(label))),
      problem === '' ? [] : h.p.attr('data-share-problem', '').class(styles.problem).children(problem),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'submit', disabled: model.busy || problem !== '' } })
          .attr('data-secret-action', 'submit')
          .class(classes(buttonClasses.primarySm, phoneTargets))
          .children('Share'),
        Button(h, { props: { type: 'button' }, onPress: SecretsMessage.ClickedCancel() })
          .attr('data-secret-action', 'cancel')
          .class(classes(buttonClasses.ghostSm, phoneTargets))
          .children('Cancel'),
      ),
    )
})

/** A grant someone else proposed: the person's one decision, approve or decline. */
const approvalCard = SecretsDef.fragment((h, model: SecretsModel, grant: Grant) =>
  h.li
    .key(grant.id)
    .attr('data-secret-approval', grant.id)
    .class(classes(styles.card, styles.approval))
    .children(
      h.p
        .class(panelClasses.rowTitle)
        .children(
          `${grant.proposedBy} asks to share `,
          h.code.class(styles.alias).children(grant.secret),
          ` with ${machineName(grant)} for ${grant.scope} runs`,
        ),
      grant.note === null ? [] : h.p.class(panelClasses.note).children(grant.note),
      h.p.class(classes(panelClasses.mono, styles.key)).children(grant.machine),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SecretsMessage.ClickedApprove({ id: grant.id }) })
          .attr('data-secret-action', 'approve')
          .class(classes(buttonClasses.primarySm, phoneTargets))
          .children('Approve'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SecretsMessage.ClickedConfirmStop({ id: grant.id }) })
          .attr('data-secret-action', 'decline')
          .class(classes(buttonClasses.ghostSm, phoneTargets))
          .children('Decline'),
      ),
    ),
)

const sharedChip = SecretsDef.fragment((h, model: SecretsModel, grant: Grant) =>
  h.span
    .key(grant.id)
    .attr('data-secret-grant', grant.id)
    .class(styles.chip)
    .children(
      h.span.children(machineName(grant)),
      h.span.class(styles.chipScope).children(`· ${grant.scope}`),
      h.button
        .attr('type', 'button')
        .attr('data-secret-action', 'stop')
        .attr('aria-label', `Stop sharing ${grant.secret} with ${machineName(grant)}`)
        .attr('disabled', model.busy ? '' : undefined)
        .class(styles.stop)
        .on('click', SecretsMessage.ClickedStop({ id: grant.id }))
        .children('×'),
    ),
)

const secretRow = SecretsDef.fragment((h, model: SecretsModel, entry: { readonly alias: string; readonly row: SecretRow | undefined }) => {
  const active = model.grants.filter(grant => grant.secret === entry.alias && grant.state === 'active')
  const stopping = model.stopping === null ? undefined : active.find(grant => grant.id === model.stopping?.id)
  // An alias only a grant names is not in `secrets.list`: whether it is stored is not known here, so nothing is claimed.
  const meta = entry.row === undefined ? '' : entry.row.state === 'set' ? `set${entry.row.store === null ? '' : ` · ${entry.row.store}`}` : 'not set'
  return h.li
    .key(entry.alias)
    .attr('data-secret', entry.alias)
    .class(styles.row)
    .children(
      h.div
        .class(styles.name)
        .children(
          h.p.class(styles.alias).children(entry.alias),
          meta === '' ? [] : h.p.attr('data-secret-state', '').class(panelClasses.rowMeta).children(meta),
        ),
      h.div
        .attr('data-secret-shared', String(active.length))
        .class(styles.shared)
        .children(active.length === 0 ? h.span.class(panelClasses.note).children('Not shared') : active.map(grant => sharedChip(h, model, grant))),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SecretsMessage.ClickedShare({ secret: entry.alias }) })
        .attr('data-secret-action', 'share')
        .attr('aria-label', `Share ${entry.alias}`)
        .class(classes(buttonClasses.secondarySm, phoneTargets))
        .children('Share'),
      stopping === undefined || model.stopping === null
        ? []
        : h.div
            .attr('role', 'alert')
            .attr('data-secret-confirm', stopping.id)
            .class(styles.confirm)
            .children(
              h.span.children(
                `Stop sharing ${stopping.secret} with ${machineName(stopping)}?${
                  model.stopping.leases === 0 ? '' : ` ${model.stopping.leases} running ${model.stopping.leases === 1 ? 'process stops' : 'processes stop'}.`
                }`,
              ),
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SecretsMessage.ClickedConfirmStop({ id: stopping.id }) })
                .attr('data-secret-action', 'confirm-stop')
                .class(classes(buttonClasses.danger, phoneTargets))
                .children('Stop sharing'),
              Button(h, { props: { type: 'button' }, onPress: SecretsMessage.ClickedKeep() })
                .attr('data-secret-action', 'keep')
                .class(classes(buttonClasses.ghostSm, phoneTargets))
                .children('Keep'),
            ),
    )
})

const emptyDraft = (secret: string): Draft => ({ secret, machine: '', label: '', scope: 'bridge' })

const replace = (grants: ReadonlyArray<Grant>, grant: Grant) =>
  grants.some(each => each.id === grant.id) ? grants.map(each => (each.id === grant.id ? grant : each)) : [grant, ...grants]

export const SecretsNoDeps = SecretsDef.make({
  init: $ =>
    $.set({ loaded: false, secrets: [], grants: [], draft: null, machines: [], choice: '', stopping: null, busy: false, notice: '', error: '' }).run(
      LoadSecrets.make(),
    ),
  update: {
    Loaded: ($, { secrets, grants }) => $.evolve({ loaded: true, secrets: [...secrets], grants: [...grants], busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ClickedRetry: $ => $.evolve({ error: '' }).run(LoadSecrets.make()),
    ClickedShare: ($, { secret }) => $.evolve({ draft: emptyDraft(secret), choice: '', stopping: null, notice: '', error: '' }).run(LoadMachines.make()),
    MachinesLoaded: ($, { machines }) => $.evolve({ machines: [...machines] }),
    PickedMachine: ($, { choice }) => {
      const draft = $.model.draft
      if (draft === null) return $.evolve({})
      const machine = $.model.machines.find(each => choiceOf(each) === choice)
      if (machine === undefined) return $.evolve({ choice, draft: { ...draft, machine: '', label: '' } })
      return $.evolve({ choice, draft: { ...draft, machine: machine.id, label: machine.name } })
    },
    TypedSecret: ($, { value }) => ($.model.draft === null ? $.evolve({}) : $.evolve({ draft: { ...$.model.draft, secret: value } })),
    TypedMachine: ($, { value }) => {
      const draft = $.model.draft
      if (draft === null) return $.evolve({})
      const known = knownMachines($.model.grants).find(([key]) => key === value.trim())
      return $.evolve({ draft: { ...draft, machine: value, label: draft.label === '' && known !== undefined ? known[1] : draft.label } })
    },
    TypedLabel: ($, { value }) => ($.model.draft === null ? $.evolve({}) : $.evolve({ draft: { ...$.model.draft, label: value } })),
    TypedScope: ($, { value }) => ($.model.draft === null ? $.evolve({}) : $.evolve({ draft: { ...$.model.draft, scope: value } })),
    ClickedCancel: $ => $.evolve({ draft: null }),
    ClickedSubmit: $ => {
      const draft = $.model.draft
      if (draft === null || draftProblem(draft) !== '') return $.evolve({})
      return $.evolve({ busy: true, notice: '', error: '' }).run(ShareSecret.make({ draft }))
    },
    Shared: ($, { grant }) =>
      $.evolve({
        busy: false,
        draft: null,
        grants: replace($.model.grants, grant),
        notice: `${grant.secret} is shared with ${machineName(grant)} for ${grant.scope} runs.`,
      }),
    ClickedApprove: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(ApproveGrant.make({ id })),
    Approved: ($, { grant }) =>
      $.evolve({
        busy: false,
        grants: replace($.model.grants, grant),
        notice: `${grant.secret} is shared with ${machineName(grant)} for ${grant.scope} runs.`,
      }),
    ClickedStop: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(PreviewStop.make({ id })),
    StopPreviewed: ($, { id, leases }) => $.evolve({ busy: false, stopping: { id, leases } }),
    ClickedKeep: $ => $.evolve({ stopping: null }),
    ClickedConfirmStop: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(StopSharing.make({ id })),
    Stopped: ($, { grant, leases }) =>
      $.evolve({
        busy: false,
        stopping: null,
        grants: replace($.model.grants, grant),
        notice: `${grant.secret} is no longer shared with ${machineName(grant)}${leases === 0 ? '.' : `; ${leases} running ${leases === 1 ? 'process stops' : 'processes stop'}.`}`,
      }),
  },
  view: (h, model) => {
    const rows = rowsOf(model)
    const proposed = model.grants.filter(grant => grant.state === 'proposed')
    return h.section
      .attr('id', 'secrets-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Secrets',
          count: model.loaded ? rows.length : undefined,
          actions: [
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SecretsMessage.ClickedShare({ secret: rows[0]?.alias ?? '' }) })
              .attr('data-secret-action', 'share-new')
              .class(classes(buttonClasses.primarySm, phoneTargets))
              .children('Share a secret'),
          ],
        }),
        model.error === ''
          ? []
          : model.loaded
            ? // A refused change keeps the list: its own message carries the next step.
              PanelParts.error(h, { id: 'secrets-error', message: model.error })
            : PanelParts.error(h, {
                id: 'secrets-error',
                message: model.error,
                recovery: 'Check that secret sharing is enabled (notre plugins enable secret-sharing), then retry.',
                action: { label: 'Retry', onPress: SecretsMessage.ClickedRetry() },
              }),
        model.notice === '' ? [] : h.p.attr('id', 'secrets-notice').attr('role', 'status').class(panelClasses.note).children(model.notice),
        model.draft === null ? [] : shareForm(h, model, model.draft),
        proposed.length === 0
          ? []
          : h.section.class(panelClasses.section).children(
              h.h2.class(panelClasses.sectionTitle).children('Waiting for you'),
              h.ul
                .attr('data-secret-approvals', '')
                .class(panelClasses.cards)
                .children(...proposed.map(grant => approvalCard(h, model, grant))),
            ),
        !model.loaded
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading secrets', rows: 3 })
            : []
          : rows.length === 0
            ? PanelParts.empty(h, {
                icon: panelIcons.box,
                title: 'No secrets yet',
                text: 'Store one with notre secrets set, then share it with another of your machines here.',
                marker: 'data-secrets-empty',
              })
            : h.ul
                .attr('id', 'secrets-list')
                .class(panelClasses.list)
                .children(...rows.map(entry => secretRow(h, model, entry))),
      )
  },
})

export const Secrets = SecretsNoDeps.pipe(
  Component.provide([LoadSecrets.layer, LoadMachines.layer, ShareSecret.layer, ApproveGrant.layer, PreviewStop.layer, StopSharing.layer]),
)

export default { component: Secrets, events: SecretsEvents } satisfies IslandModule
