import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { ContractManifestSchema } from '@notrecode/transport/contracts'
import { OperationFormEvents, OperationFormProps } from '@notrecode/web-plugin/operation-form'
import { ComboField } from '@notrecode/web-plugin/combo-field'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Effect, Record, Schema } from 'effect'
import { css } from '@notrecode/design/css'
import { describeError } from '../errors.ts'
import { KernelClient } from '../kernel-client.ts'
import { PickMark, PickOption, ToolCatalog } from './palette-tool-catalog.ts'
import { loadedPaletteTools, loadPaletteTools, PaletteTool, ToolForm } from './palette-tools.ts'
import { descriptionNodes, shapeControl } from '@notrecode/web-plugin/settings-form/controls'

/**
 * The palette's operation form for a view outside the palette (`@notrecode/web-plugin/operation-form`): the fields the
 * palette's `>` form derives from the operation's input Schema (`palette-tools-body.ts`), drawn with the Settings
 * controls (`setting-controls.ts`), a picker wherever a field names a list. It runs nothing: after every edit it tells
 * its view the input it stands for, which the view sends where it means to (a policy dry run, a call).
 */

export const OperationFormMessage = UiSchema.TaggedEnum({
  Loaded: { tool: PaletteTool },
  Failed: { message: Schema.String },
  Drafted: { path: Schema.Array(Schema.String), text: Schema.String },
  Set: { path: Schema.Array(Schema.String), value: Schema.Json },
  Unset: { path: Schema.Array(Schema.String) },
  PicksRead: { field: Schema.String, options: Schema.Array(PickOption) },
})

/**
 * The one operation's descriptor: its exposure (`tools.list`) when it has one, for its title and pickers, else its bare
 * contract (`operations.contracts`), so an agent tool no person calls directly (`shell.run`) still gets its form.
 */
export class LoadTool extends Command.Service<LoadTool>()('operation-form/LoadTool', { args: { operation: Schema.String }, success: OperationFormMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const fromContract = (operation: string) =>
        client.invokeById('operations.contracts', { ids: [operation] }, { readOnly: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ContractManifestSchema)),
          Effect.map(manifest =>
            manifest.operations.flatMap((contract): ReadonlyArray<PaletteTool> => [
              {
                operation: contract.id,
                kind: contract.kind === 'query' ? 'query' : 'mutation',
                description: contract.description ?? '',
                readOnly: contract.kind === 'query',
                destructive: false,
                inputSchema: contract.input,
                outputSchema: contract.output,
              },
            ]),
          ),
        )
      return ({ operation }: { readonly operation: string }) =>
        loadPaletteTools.pipe(
          Effect.flatMap(body => body.list(client, [operation])),
          Effect.flatMap(tools => (tools.length === 0 ? fromContract(operation) : Effect.succeed(tools))),
          Effect.map(tools => {
            const tool = tools[0]
            return tool === undefined
              ? OperationFormMessage.Failed({ message: `${operation} is not an operation of this installation: run \`notre ops list\` to see them.` })
              : OperationFormMessage.Loaded({ tool })
          }),
          Effect.catch(error => Effect.succeed(OperationFormMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** A picker's rows, from the list operation its field names. */
export class ReadPicks extends Command.Service<ReadPicks>()('operation-form/ReadPicks', {
  args: {
    field: Schema.String,
    list: Schema.String,
    rows: Schema.optionalKey(Schema.String),
    value: Schema.optionalKey(Schema.String),
    label: Schema.optionalKey(Schema.String),
    mark: Schema.optionalKey(PickMark),
  },
  success: OperationFormMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        field,
        ...source
      }: {
        readonly field: string
        readonly list: string
        readonly rows?: string
        readonly value?: string
        readonly label?: string
        readonly mark?: typeof PickMark.Type
      }) =>
        loadPaletteTools.pipe(
          Effect.flatMap(body => body.readPicks(client, source)),
          Effect.map(options => OperationFormMessage.PicksRead({ field, options })),
          Effect.catch(error => Effect.succeed(OperationFormMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const OperationFormModel = Schema.Struct({
  tool: Schema.NullOr(PaletteTool),
  form: ToolForm,
  picks: Schema.Record(Schema.String, Schema.Array(PickOption)),
  error: Schema.String,
})

const styles = {
  fields: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm' }),
  label: css.class({ color: 'fg', fontWeight: 'medium' }),
  description: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
}

const OperationFormDef = Html.component({
  name: 'OperationForm',
  props: OperationFormProps,
  model: OperationFormModel,
  message: OperationFormMessage,
  events: OperationFormEvents,
})

/** Field ids are the form's own (`<operation>--<path>`): the palette's form may be open on the same page. */
const idOf = (operation: string) => (path: ReadonlyArray<string>) => `operation-form-${[operation, ...path].join('--').replace(/[^A-Za-z0-9_-]/gu, '-')}`

/** What the form tells its view: the input it stands for now, read the palette's way, or why a field cannot be read. */
const changedOf = (tool: PaletteTool, form: ToolForm) => {
  const read = loadedPaletteTools()?.valueOf(tool, form) ?? { value: form.value }
  return 'error' in read ? OperationFormEvents.Changed({ input: form.value, error: read.error }) : OperationFormEvents.Changed({ input: read.value, error: '' })
}

export const OperationForm = OperationFormDef.make({
  init: $ =>
    $.set({ tool: null, form: ToolCatalog.formFor($.props.operation), picks: {}, error: '' }).run(
      ...($.props.operation === '' ? [] : [LoadTool.make({ operation: $.props.operation })]),
    ),
  update: {
    Loaded: ($, { tool }) => {
      const body = loadedPaletteTools()
      const pickers = (body?.formOf(tool).fields ?? []).flatMap(field => (field.picker === undefined ? [] : [{ field: field.name, ...field.picker }]))
      return $.evolve({ tool, error: '' })
        .emit(changedOf(tool, $.model.form))
        .run(...pickers.map(picker => ReadPicks.make(picker)))
    },
    Failed: ($, { message }) => $.evolve({ error: message }),
    PicksRead: ($, { field, options }) => $.evolve({ picks: { ...$.model.picks, [field]: options } }),
    Drafted: ($, { path, text }) => {
      const form = { ...$.model.form, drafts: { ...$.model.form.drafts, [path.join('/')]: text } }
      return $.model.tool === null ? $.evolve({ form }) : $.evolve({ form }).emit(changedOf($.model.tool, form))
    },
    Set: ($, { path, value }) => {
      const tool = $.model.tool
      const body = loadedPaletteTools()
      if (tool === null || body === undefined) return $
      const key = path.join('/')
      const drafts = Record.filter($.model.form.drafts, (_, draft) => draft !== key && draft !== `${key}/$new`)
      const form = { ...$.model.form, value: body.setValue(tool, $.model.form.value, path, value), drafts }
      return $.evolve({ form }).emit(changedOf(tool, form))
    },
    Unset: ($, { path }) => {
      const tool = $.model.tool
      const body = loadedPaletteTools()
      if (tool === null || body === undefined) return $
      const key = path.join('/')
      const drafts = Record.filter($.model.form.drafts, (_, draft) => draft !== key)
      const form = { ...$.model.form, value: body.unsetValue($.model.form.value, path), drafts }
      return $.evolve({ form }).emit(changedOf(tool, form))
    },
  },
  view: (h, model) => {
    if (model.error !== '') return h.p.attr('role', 'alert').class(styles.note).children(model.error)
    const tool = model.tool
    if (tool === null) return h.p.class(styles.note).children('Reading the operation…')
    const ids = idOf(tool.operation)
    const fields = loadedPaletteTools()?.formOf(tool).fields ?? []
    if (fields.length === 0) return h.p.attr('data-operation-form-empty', '').class(styles.note).children('This operation takes no input.')
    const form = model.form
    const controlOf = (field: (typeof fields)[number]) => {
      const path = [field.name]
      const picks = model.picks[field.name]
      if (field.picker !== undefined && picks !== undefined && picks.length > 0) {
        const value = form.value[field.name]
        const picked = typeof value === 'string' ? value : ''
        const placeholder = field.placeholder === '' ? ToolCatalog.pickPrompt(field.label) : field.placeholder
        const changed = ({ value: next }: { readonly value: string }) =>
          next === '' ? OperationFormMessage.Unset({ path }) : OperationFormMessage.Set({ path, value: next })
        // A list whose rows carry a provider (AI accounts) is searched and shows each row's mark.
        if (picks.some(pick => pick.mark !== undefined))
          return ComboField(h, {
            key: ids(path),
            props: {
              id: ids(path),
              label: field.label,
              value: picked,
              placeholder,
              search: `Search ${field.label.toLowerCase()}s…`,
              options: picks,
              ...(field.required ? {} : { emptyLabel: field.placeholder === '' ? 'None' : field.placeholder }),
            },
            onEmit: { Changed: changed },
          })
        return SelectField(h, {
          key: ids(path),
          props: {
            id: ids(path),
            label: field.label,
            value: picked,
            placeholder,
            wide: true,
            options: [...(field.required ? [] : [{ value: '', label: field.placeholder === '' ? 'None' : field.placeholder }]), ...picks],
          },
          onEmit: { Changed: changed },
        })
      }
      return shapeControl({
        h,
        shape: field.shape,
        root: form.value,
        path,
        key: `operation-form-${field.name}`,
        label: field.label,
        invalid: false,
        optional: !field.required,
        idOf: ids,
        draftOf: at => form.drafts[at.join('/')],
        placeholderOf: at => (at.length === 1 && at[0] === field.name ? field.placeholder : undefined),
        events: {
          edited: (at, text) => OperationFormMessage.Drafted({ path: at, text }),
          committed: (at, text) => OperationFormMessage.Drafted({ path: at, text }),
          set: (at, value) => OperationFormMessage.Set({ path: at, value }),
          unset: at => OperationFormMessage.Unset({ path: at }),
        },
      })
    }
    return h.div
      .attr('data-operation-form-fields', tool.operation)
      .class(styles.fields)
      .children(
        ...fields.map(field =>
          h.div
            .key(`field-${field.name}`)
            .class(styles.field)
            .attr('data-tool-field', field.name)
            .children(
              h.label
                .class(styles.label)
                .attr('for', ids([field.name]))
                .children(field.label),
              ...(field.description === '' ? [] : [h.p.class(styles.description).children(...descriptionNodes(h, field.description))]),
              controlOf(field),
            ),
        ),
      )
  },
})

export const OperationFormLive = OperationForm.pipe(Component.provide([LoadTool.layer, ReadPicks.layer]))
