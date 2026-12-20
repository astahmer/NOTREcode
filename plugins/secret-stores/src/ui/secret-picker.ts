import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Redacted, Schema } from 'effect'
import {
  aliasPattern,
  entryHead,
  entryStyles,
  formProblem,
  matchesQuery,
  readSecrets,
  SecretEntry,
  SecretForm,
  secretFormView,
  secretIcon,
  statusMark,
  timesLine,
  usesLine,
} from './secret-entries.ts'

/**
 * The control every `secret:ALIAS` field of any plugin's settings draws (Schema format `secret-ref`): Raycast's and
 * Linear's picker. One trigger with the alias and whether it is set, a filterable list under it, arrow keys and Enter,
 * "No secret" to take the reference back out, and "New secret…" last, which stores a value and picks it in one step.
 * The settings form hands the field as `IslandParams`, and a pick is the field's edit (`IslandEvents.SettingChanged`).
 */

const PickerParams = Schema.Struct({ id: Schema.String, setting: Schema.String, label: Schema.String, alias: Schema.String })
type PickerParams = typeof PickerParams.Type

export const SecretPickerMessage = UiSchema.TaggedEnum({
  ParamsRead: { params: PickerParams },
  Loaded: { entries: Schema.Array(SecretEntry), now: Schema.Number },
  Failed: { error: Schema.String },
  Toggled: {},
  PickerClosed: {},
  Filtered: { query: Schema.String },
  Picked: { alias: Schema.String },
  Unset: {},
  Creating: {},
  Named: { alias: Schema.String },
  Typed: { value: Schema.String },
  FormClosed: {},
  Submitted: {},
  Stored: { alias: Schema.String },
  Refused: { error: Schema.String },
})
type SecretPickerMessage = typeof SecretPickerMessage.Type

/** The field's value as the form hands it (JSON text): a reference names its alias; anything else names none. */
const decodeReference = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String.check(Schema.isPattern(/^secret:[A-Za-z0-9_]+$/u))))

const aliasOfValue = (text: string | undefined) =>
  Option.match(decodeReference(text ?? 'null'), { onNone: () => '', onSome: reference => reference.slice('secret:'.length) })

/** The name a new secret starts from: the setting's own last word as a variable (`webPush.vapidKey` → `VAPID_KEY`). */
const suggestedName = (setting: string) =>
  (setting.split('.').pop() ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9_]/gu, '_')
    .toUpperCase()

/** Reads the slot params the form handed this field, once, as the control opens. */
export class LoadPickerParams extends Command.Service<LoadPickerParams>()('secret-picker/LoadPickerParams', {
  args: {},
  success: SecretPickerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = Option.getOrElse(yield* Effect.serviceOption(IslandParams), (): Readonly<Record<string, string>> => ({}))
      const setting = params['setting'] ?? ''

      return () =>
        Effect.succeed(
          SecretPickerMessage.ParamsRead({
            params: { id: params['id'] ?? '', setting, label: params['label'] ?? setting, alias: aliasOfValue(params['value']) },
          }),
        )
    }),
  )
}

export class ReadPickable extends Command.Service<ReadPickable>()('secret-picker/ReadPickable', {
  args: {},
  success: SecretPickerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readSecrets(client.invokeById, '').pipe(
          Effect.match({
            onSuccess: ([report, now]) => SecretPickerMessage.Loaded({ entries: report.secrets, now }),
            onFailure: error => SecretPickerMessage.Failed({ error: describeError(error) }),
          }),
        )
    }),
  )
}

export class StorePicked extends Command.Service<StorePicked>()('secret-picker/StorePicked', {
  args: { alias: Schema.String, value: Schema.String },
  success: SecretPickerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly alias: string; readonly value: string }) =>
        client.invoke(secretsSet, { alias: input.alias, value: Redacted.make(input.value) }).pipe(
          Effect.match({
            onSuccess: () => SecretPickerMessage.Stored({ alias: input.alias }),
            onFailure: error => SecretPickerMessage.Refused({ error: describeError(error) }),
          }),
        )
    }),
  )
}

const SecretPickerModel = Schema.Struct({
  params: Schema.NullOr(PickerParams),
  /** The alias the field holds, `''` when it holds none. */
  alias: Schema.String,
  entries: Schema.NullOr(Schema.Array(SecretEntry)),
  now: Schema.Number,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  query: Schema.String,
  form: Schema.NullOr(SecretForm),
  open: Schema.Boolean,
})
type SecretPickerModel = typeof SecretPickerModel.Type

const noneRow = ':none'
const newRow = ':new'

const pickableOf = (model: SecretPickerModel) => (model.entries ?? []).filter(entry => matchesQuery(entry, model.query))

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, width: '100%', minWidth: 0, color: 'fg' }),
  trigger: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    boxSizing: 'border-box',
    minHeight: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  triggerAlias: css.class({ flex: '1 1 auto', minWidth: 0, fontFamily: 'mono', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  placeholder: css.class({ flex: '1 1 auto', color: 'fg-muted' }),
  panel: css.class({
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  filter: css.class({
    minHeight: '32px',
    paddingInline: 1.25,
    border: 'none',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg',
  }),
  combobox: css.class({ display: 'flex', flexDirection: 'column' }),
  options: css.class({ margin: 0, padding: 0.5, maxHeight: '240px', overflowY: 'auto' }),
  option: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    boxSizing: 'border-box',
    phone: { minHeight: '44px' },
    '&[aria-selected="true"]': { backgroundColor: 'bg-active' },
    '&[data-highlighted]': { outlineWidth: '1px', outlineStyle: 'solid', outlineColor: 'border' },
  }),
  optionBody: css.class({ flex: '1 1 auto' }),
  muted: css.class({ padding: 1, color: 'fg-muted', fontSize: 'sm' }),
  formWrap: css.class({ padding: 1 }),
  panelAlert: css.class({ paddingInline: 1, paddingBottom: 1 }),
}

const SecretPickerDef = Html.component({ name: 'SecretPicker', model: SecretPickerModel, message: SecretPickerMessage, events: IslandEvents })

/** A pick (or the empty row, `''`) is the field's own write: the form saves it, as any control's value. */
const picked = <R, L>($: Component.Step<SecretPickerModel, SecretPickerMessage, IslandEvents, R, L>, alias: string) =>
  $.evolve({ open: false, query: '', alias }).emit(IslandEvents.SettingChanged({ value: alias === '' ? null : `secret:${alias}` }))

const pickerList = SecretPickerDef.fragment((h, model: SecretPickerModel, params: PickerParams) => {
  const shown = pickableOf(model)
  const listId = `secret-options-${params.id === '' ? params.setting : params.id}`
  const form = model.form
  // "No secret" and "New secret…" are rows of the same list: values no alias can take (an alias is upper snake case).
  const items = [
    ...shown.map(entry => ({ value: entry.alias, label: entry.alias })),
    ...(model.alias === '' ? [] : [{ value: noneRow, label: 'No secret' }]),
    { value: newRow, label: 'New secret…' },
  ]
  return h.div
    .attr('data-secret-picker', params.setting)
    .class(styles.panel)
    .children(
      Combobox(h, {
        key: 'secret-options',
        props: {
          open: true,
          inputValue: model.query,
          items,
          value: model.alias === '' ? null : model.alias,
          filter: 'none',
          inline: true,
          autoHighlight: true,
          id: listId,
        },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: ({ reason }) => (reason === 'escape-key' ? SecretPickerMessage.PickerClosed() : undefined),
          Picked: ({ value }) => {
            if (value === noneRow) return SecretPickerMessage.Unset()
            if (value === newRow) return SecretPickerMessage.Creating()
            return typeof value === 'string' ? SecretPickerMessage.Picked({ alias: value }) : undefined
          },
          RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? SecretPickerMessage.Filtered({ query: inputValue }) : undefined),
          Highlighted: () => undefined,
          Settled: () => undefined,
        },
        view: combobox =>
          h.div.class(styles.combobox).children(
            combobox
              .input(h.input)
              .attr('data-secret-filter', '')
              .attr('aria-label', 'Find a secret')
              .attr('placeholder', 'Find a secret')
              .attr('autocomplete', 'off')
              .class(styles.filter),
            combobox
              .list(h.div)
              .attr('aria-label', `Secrets for ${params.label}`)
              .class(styles.options)
              .children(
                ...shown.map(entry =>
                  combobox
                    .item({ element: h.div, value: entry.alias })
                    .attr('data-secret-option', entry.alias)
                    .class(styles.option)
                    .children(
                      h.span
                        .class(classes(entryStyles.stack, styles.optionBody))
                        .children(entryHead(h, entry), usesLine(h, entry, entryStyles.meta), timesLine(h, entry, model.now)),
                    ),
                ),
                model.entries === null || shown.length > 0 ? [] : h.p.class(styles.muted).children('No secret matches.'),
                model.alias === ''
                  ? []
                  : combobox
                      .item({ element: h.div, value: noneRow })
                      .attr('data-secret-option-none', '')
                      .class(styles.option)
                      .children(h.span.class(entryStyles.meta).children('No secret')),
                combobox
                  .item({ element: h.div, value: newRow })
                  .attr('data-secret-new', '')
                  .class(styles.option)
                  .children(secretIcon(h, 'plus'), h.span.children('New secret…')),
              ),
          ),
      }),
      form === null
        ? []
        : h.div.class(styles.formWrap).children(
            secretFormView(h, {
              form,
              saving: model.busy,
              onName: alias => SecretPickerMessage.Named({ alias }),
              onValue: value => SecretPickerMessage.Typed({ value }),
              onSubmit: SecretPickerMessage.Submitted(),
              onCancel: SecretPickerMessage.FormClosed(),
            }),
          ),
      form === null && model.error !== null ? h.p.attr('role', 'alert').class(classes(inlineError, styles.panelAlert)).children(model.error) : [],
    )
})

export const SecretPickerNoDeps = SecretPickerDef.make({
  init: $ =>
    $.set({ params: null, alias: '', entries: null, now: 0, busy: true, error: null, query: '', form: null, open: false }).run(
      LoadPickerParams.make({}),
      ReadPickable.make({}),
    ),
  update: {
    ParamsRead: ($, { params }) => $.evolve({ params, alias: params.alias }),
    Loaded: ($, { entries, now }) => $.evolve({ entries: [...entries], now, busy: false, error: null }),
    Failed: ($, { error }) => $.evolve({ busy: false, error }),
    Toggled: $ => $.evolve({ open: !$.model.open, query: '', form: null }),
    PickerClosed: $ => $.evolve({ open: false, query: '', form: null, error: null }),
    Filtered: ($, { query }) => $.evolve({ query }),
    Picked: ($, { alias }) => picked($, alias),
    Unset: $ => picked($, ''),
    Creating: $ => {
      const typed = $.model.query.trim().toUpperCase()
      const alias = aliasPattern.test(typed) ? typed : suggestedName($.model.params?.setting ?? '')
      return $.evolve({ form: { alias, value: '', adding: true, replace: false, error: null }, error: null })
    },
    Named: ($, { alias }) => ($.model.form === null ? $.evolve({}) : $.evolve({ form: { ...$.model.form, alias: alias.toUpperCase(), error: null } })),
    Typed: ($, { value }) => ($.model.form === null ? $.evolve({}) : $.evolve({ form: { ...$.model.form, value, error: null } })),
    FormClosed: $ => $.evolve({ form: null }),
    Submitted: $ => {
      const form = $.model.form
      if (form === null || $.model.busy) return $.evolve({})
      const problem = formProblem(form)
      if (problem !== null) return $.evolve({ form: { ...form, error: problem } })
      return $.evolve({ busy: true, error: null }).run(StorePicked.make({ alias: form.alias, value: form.value }))
    },
    Stored: ($, { alias }) => {
      const kept = ($.model.entries ?? []).filter(entry => entry.alias !== alias)
      const added: SecretEntry = {
        alias,
        variable: `NOTRECODE_SECRET_${alias}`,
        state: 'set',
        store: null,
        scopes: ['local'],
        uses: [],
        createdAt: $.model.now,
        updatedAt: $.model.now,
        lastUsedAt: null,
      }
      return picked($.evolve({ busy: false, form: null, entries: [...kept, added] }), alias)
    },
    Refused: ($, { error }) => $.evolve({ busy: false, form: $.model.form === null ? null : { ...$.model.form, error } }),
  },
  view: (h, model) => {
    const params = model.params
    if (params === null) return h.span
    const entry = model.entries?.find(each => each.alias === model.alias)
    const shown = model.alias === '' ? 'none' : (entry?.state ?? 'missing')
    return h.div
      .attr('data-touch-targets', '')
      .class(classes(styles.root, phoneTargets))
      .children(
        h.button
          .attr('type', 'button')
          .attr('id', params.id === '' ? undefined : params.id)
          .attr('data-secret-control', params.setting)
          .attr('data-secret-state', shown)
          .attr('aria-expanded', String(model.open))
          .attr('aria-haspopup', 'listbox')
          .attr('aria-label', `${params.label}: ${model.alias === '' ? 'no secret' : `secret ${model.alias}, ${shown === 'set' ? 'set' : 'missing'}`}`)
          .class(styles.trigger)
          .on('click', SecretPickerMessage.Toggled())
          .children(
            model.alias === '' ? h.span.class(styles.placeholder).children('Choose a secret') : h.span.class(styles.triggerAlias).children(model.alias),
            model.alias === '' ? [] : statusMark(h, shown === 'set' ? 'set' : 'missing'),
            entry === undefined || entry.store === null ? [] : h.span.class(entryStyles.store).children(entry.store),
            secretIcon(h, 'chevronDown'),
          ),
        model.open ? pickerList(h, model, params) : [],
        !model.open && model.error !== null ? h.p.attr('role', 'alert').class(inlineError).children(model.error) : [],
      )
  },
})

/** The params reader belongs to one drawn field (`local`: per instance, with that field's `IslandParams`). */
export const SecretPicker = SecretPickerNoDeps.pipe(
  Component.provide([LoadPickerParams.layer], { local: true }),
  Component.provide([ReadPickable.layer, StorePicked.layer]),
)

export default { component: SecretPicker, events: IslandEvents } satisfies IslandModule
