import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { describeError } from '@notrecode/web-plugin/errors'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { css } from '@notrecode/design/css'
import { classes } from '@notrecode/web-plugin/design'
import { dragPreviewRow } from '@notrecode/web-plugin/drag-preview'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { DragRows, RowDrag, RowDrags, rowGrip } from '@notrecode/web-plugin/row-drag'
import { transient } from '@notrecode/web-plugin/transient'
import { SettingRequirement } from '@notrecode/runtime-contracts/settings'
import { Effect, Option, Schema } from 'effect'
import type { KernelClient } from '../kernel-client.ts'
import { PhonePlaces } from '../shell/phone-places.ts'
import { quickActionChoices } from '../shell/quick-action-choices.ts'
import { quickActionMark } from '../shell/quick-action-mark.ts'
import { addQuickAction, boundOf, maxQuickActions, moveQuickAction, QuickAction, quickActionItems, removeQuickAction } from '../shell/quick-actions.ts'
import { loadShellActions } from './palette.ts'

/**
 * The Phone › Quick actions setting as a `SettingControl` (`x-kind: 'command'` on the list's item): the bound actions in
 * their fan order, each with its icon or monogram and its label, Move up/down and Remove; then a searchable Add picker
 * over the built-in actions and every shell action whose input has no required field. A bound command whose plugin is
 * off keeps its row dimmed by its id, with Remove. At most four bound, at least one kept. The shell actions are read
 * client-side (`loadShellActions`), so the control requires no operation.
 */

const hintBase = { fontSize: 'xs', fontVariantNumeric: 'tabular-nums' } as const

const addTriggerBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  boxSizing: 'border-box',
  minHeight: '32px',
  paddingInline: 1.25,
  borderRadius: 'md',
  font: 'inherit',
  fontSize: 'sm',
  cursor: 'pointer',
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  phone: { minHeight: 'tap', fontSize: 'base' },
  touch: { minHeight: 'tap' },
} as const

const styles = {
  wrap: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, width: '100%' }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  row: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 0.5,
    borderRadius: 0,
    // The hairline sits on a square row and starts at the label (4 px padding + 24 px mark slot + 8 px gap), not
    // under the mark, so its ends never feather on a corner.
    '& + &::before': {
      content: '""',
      position: 'absolute',
      top: 0,
      left: '36px',
      right: 0,
      height: '1px',
      backgroundColor: 'border',
    },
    // A handle and its 8 px gap stand before the mark, so the hairline starts where the label still does: 28 px further
    // on a desktop, 40 px on a phone where the handle is wider.
    '&[data-grips="true"] + &[data-grips="true"]::before': { left: '64px', phone: { left: '76px' } },
    // The drop line is 2 px over a row's edge, so the 1 px hairline there would run through it darker: hidden while the
    // line is up, on the row that draws one above itself and on the row that follows one below.
    '&[data-drop-edge="before"]::before': { display: 'none' },
    '&[data-drop-edge="after"] + &::before': { display: 'none' },
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  unresolved: css.class({ color: 'fg-subtle' }),
  label: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'sm' }),
  dimmed: css.class({ color: 'fg-subtle' }),
  actions: css.class({ display: 'inline-flex', alignItems: 'center', flex: 'none', gap: 0 }),
  rowButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    width: '32px',
    height: '32px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _disabled: { opacity: 0.4, cursor: 'not-allowed' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { width: 'tap', height: 'tap' },
    touch: { width: 'tap', height: 'tap' },
  }),
  rowButtonIcon: css.class({ width: '14px', height: '14px' }),
  addRow: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'nowrap', gap: 1 }),
  addTrigger: css.class(addTriggerBase, {
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg',
    color: 'fg',
    _hover: { backgroundColor: 'bg-hover' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
  }),
  // At 4 of 4 Add is still a disabled control (45% ink), quiet enough never to compete with a live Reset.
  addTriggerFull: css.class(addTriggerBase, {
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    _disabled: { opacity: 0.45, cursor: 'not-allowed' },
  }),
  triggerIcon: css.class({ width: '14px', height: '14px' }),
  hint: css.class(hintBase, { color: 'fg-subtle' }),
  hintFull: css.class(hintBase, { marginLeft: 'auto', color: 'fg-muted', textAlign: 'right' }),
  error: css.class({ margin: 0, color: 'danger-ink', fontSize: 'xs' }),
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    width: 'max(280px, var(--anchor-width, 280px))',
    maxWidth: 'min(420px, calc(100vw - 16px))',
    maxHeight: 'min(360px, var(--available-height, 360px))',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    _focusVisible: { borderColor: 'accent' },
    phone: { minHeight: 'tap', fontSize: 'base' },
    touch: { minHeight: 'tap' },
  }),
  // Whole rows only: the kit reveals a hovered row with scrollIntoView on the first frame, so a half-clipped last row
  // (a phone's 6 rows of 44 px, a pointer's 9 of 32) would scroll the first option out under the search field.
  options: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0,
    minHeight: 0,
    maxHeight: '288px',
    overflowY: 'auto',
    phone: { maxHeight: '264px' },
    touch: { maxHeight: '264px' },
  }),
  option: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    borderRadius: 'md',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  optionLabel: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  empty: css.class({ paddingInline: 1, paddingBlock: 1, color: 'fg-subtle', fontSize: 'sm' }),
}

/** What the form hands a control: the slot params, as text, decoded once as the control opens. */
const ControlParams = Schema.Struct({
  /** The field's DOM id (`setting-web-quickActions`). */
  id: Schema.String,
  /** The setting's key, dotted (`web.quickActions`). */
  setting: Schema.String,
  label: Schema.String,
  /** The kind the form looked the control up by: an `x-kind` word, a format, or a shape. */
  kind: Schema.String,
  /** The field's value, already decoded from its JSON text. */
  value: Schema.Json,
  /** The capabilities the named id must have (`x-requires`), e.g. `vision`. */
  requires: Schema.Array(SettingRequirement),
  /** Whether the empty row is offered: only where the setting may be unset. */
  optional: Schema.Boolean,
  invalid: Schema.Boolean,
})
type ControlParams = typeof ControlParams.Type

const ActionChoice = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  icon: Schema.optionalKey(Schema.String),
  monogram: Schema.String,
})

/** The choice rows as the Schema holds them: `icon` left out when the action draws a monogram. */
const choiceRows = (choices: ReadonlyArray<{ readonly id: string; readonly label: string; readonly icon?: string | undefined; readonly monogram: string }>) =>
  choices.map(({ id, label, icon, monogram }) => (icon === undefined ? { id, label, monogram } : { id, label, icon, monogram }))

const CommandRef = Schema.Struct({ name: Schema.String, title: Schema.String })

const ControlModel = Schema.Struct({
  params: Schema.NullOr(ControlParams),
  bound: Schema.Array(QuickAction),
  /** A row being dragged: the action it carries and the place it hovers, in the list without it. */
  drag: transient(Schema.NullOr(Schema.Struct({ id: Schema.String, over: Schema.Int }))),
  choices: Schema.Array(ActionChoice),
  commands: Schema.Array(CommandRef),
  open: Schema.Boolean,
  query: Schema.String,
  loading: Schema.Boolean,
  error: Schema.String,
})
type ControlModel = typeof ControlModel.Type

const SettingControlMessage = UiSchema.TaggedEnum({
  ParamsRead: { params: ControlParams },
  /** The built-in picker rows and the shell actions arrived, or why they could not. */
  OptionsRead: { choices: Schema.Array(ActionChoice), commands: Schema.Array(CommandRef) },
  OptionsFailed: { message: Schema.String },
  RequestedOpen: {},
  RequestedClose: {},
  RequestedInputValue: { value: Schema.String },
  Picked: { value: Schema.String },
  Moved: { id: Schema.String, step: Schema.Number },
  /** The rows' drag: where the carried row would land, that it was dropped there, or that it was cancelled. */
  Dragged: { drag: RowDrag },
  Removed: { id: Schema.String },
  Highlighted: {},
  Settled: {},
})
type SettingControlMessage = typeof SettingControlMessage.Type

/** The JSON a param carries as text (`value`, `requires`); a missing or malformed one reads as `null`. */
const JsonText = Schema.fromJsonString(Schema.Json)
const jsonOf = (text: string | undefined): Schema.Json => Option.getOrElse(Schema.decodeUnknownOption(JsonText)(text ?? ''), () => null)

/** What the form handed, as the control reads it: a param the form cannot have left out reads empty. */
const noParams: ControlParams = { id: '', setting: '', label: '', kind: '', value: null, requires: [], optional: false, invalid: false }

/** Reads the slot params the form handed this control. */
class LoadControlParams extends Command.Service<LoadControlParams>()('quick-actions-control/LoadControlParams', {
  args: {},
  success: SettingControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = Option.getOrElse(yield* Effect.serviceOption(IslandParams), (): Readonly<Record<string, string>> => ({}))
      const requires = jsonOf(params['requires'])
      const decoded = Option.getOrUndefined(
        Schema.decodeUnknownOption(ControlParams)({
          id: params['id'] ?? '',
          setting: params['setting'] ?? '',
          label: params['label'] ?? '',
          kind: params['kind'] ?? '',
          value: jsonOf(params['value']),
          requires: Array.isArray(requires) ? requires.flatMap(item => (Schema.is(SettingRequirement)(item) ? [item] : [])) : [],
          optional: params['optional'] === 'true',
          invalid: params['invalid'] === 'true',
        }),
      )

      return () => Effect.succeed(SettingControlMessage.ParamsRead({ params: decoded ?? noParams }))
    }),
  )
}

const hasInbox = () => PhonePlaces.inbox(pageRegistry.of().kinds(), true) !== undefined

/** Reads the built-in actions and the shell actions (its lazy chunk, shared with the palette). */
class LoadCommandOptions extends Command.Service<LoadCommandOptions>()('quick-actions-control/LoadCommandOptions', {
  args: {},
  success: SettingControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      loadShellActions.pipe(
        Effect.map(actions => {
          const loaded = actions()
          return SettingControlMessage.OptionsRead({
            choices: choiceRows(quickActionChoices(loaded, hasInbox())),
            commands: loaded.map(action => ({ name: action.name, title: action.title })),
          })
        }),
        Effect.catch(error =>
          Effect.succeed(
            SettingControlMessage.OptionsFailed({
              message: `Palette commands did not load: ${describeError(error)}. Reload the page.`,
            }),
          ),
        ),
      ),
    ),
  )
}

type MaskName = keyof typeof iconMasks

/** One icon button of a bound row: its accessible name says what it does and to which action. */
const rowButton = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly attr: string
    readonly id: string
    readonly icon: MaskName
    readonly label: string
    readonly disabled: boolean
    readonly message: Msg
  },
) =>
  h.button
    .attr('type', 'button')
    .attr('aria-label', options.label)
    .attr(options.attr, options.id)
    .attr('disabled', options.disabled ? '' : undefined)
    .class(styles.rowButton)
    .on('click', () => options.message)
    .children(h.span.class(classes(iconMasks[options.icon], styles.rowButtonIcon)).attr('aria-hidden', 'true'))

/** The rows' handles drag the bound actions into another order (`RowDrags`): a press on one, a move, a drop or an Escape. */
const quickActionsDrag = DragRows({ row: 'data-quick-action-row', grip: 'data-quick-action-grip' })

/** The control's own component: the form's params come as `IslandParams`, the list's edits go as `SettingChanged`. */
const QuickActionsControl = Html.component({
  name: 'QuickActionsControl',
  model: ControlModel,
  message: SettingControlMessage,
  events: IslandEvents,
})
  .make({
    init: $ =>
      $.set({
        params: null,
        bound: [],
        drag: null,
        choices: [],
        commands: [],
        open: false,
        query: '',
        loading: true,
        error: '',
      }).run(LoadControlParams.make({}), LoadCommandOptions.make({})),
    update: {
      ParamsRead: ($, { params }) => $.evolve({ params, bound: [...boundOf(params.value)], drag: null }),
      OptionsRead: ($, { choices, commands }) => $.evolve({ choices: [...choices], commands: [...commands], loading: false, error: '' }),
      OptionsFailed: ($, { message }) => $.evolve({ loading: false, error: message, choices: choiceRows(quickActionChoices([], hasInbox())), commands: [] }),
      RequestedOpen: $ => ($.model.bound.length >= maxQuickActions ? $ : $.evolve({ open: true, query: '' })),
      RequestedClose: $ => $.evolve({ open: false, query: '' }),
      RequestedInputValue: ($, { value }) => $.evolve({ query: value }),
      Picked: ($, { value }) => {
        if (value === 'inbox' && !hasInbox()) return $.evolve({ open: false, query: '' })
        const next = addQuickAction($.model.bound, value)
        if (next === $.model.bound) return $.evolve({ open: false, query: '' })
        return $.evolve({ bound: [...next], open: false, query: '' }).emit(IslandEvents.SettingChanged({ value: [...next] }))
      },
      Moved: ($, { id, step }) => {
        const next = moveQuickAction($.model.bound, id, step)
        if (next === $.model.bound) return $
        return $.evolve({ bound: [...next] }).emit(IslandEvents.SettingChanged({ value: [...next] }))
      },
      Dragged: ($, { drag }) => {
        if (drag._tag === 'Over') return $.evolve({ drag: { id: drag.id, over: drag.index } })
        if (drag._tag === 'Cancel') return $.evolve({ drag: null })
        const from = $.model.bound.indexOf(drag.id)
        // A row the list no longer holds, or one dropped where it stood, writes nothing at all.
        if (from === -1 || from === drag.index) return $.evolve({ drag: null })
        const next = RowDrags.placed($.model.bound, from, drag.index)
        return $.evolve({ drag: null, bound: [...next] }).emit(IslandEvents.SettingChanged({ value: [...next] }))
      },
      Removed: ($, { id }) => {
        const next = removeQuickAction($.model.bound, id)
        if (next === $.model.bound) return $
        return $.evolve({ bound: [...next], open: false, query: '' }).emit(IslandEvents.SettingChanged({ value: [...next] }))
      },
      Highlighted: $ => $,
      Settled: $ => $,
    },
    view: (h, model: ControlModel) => {
      const params = model.params
      if (params === null || params.id === '') return h.span
      const inbox = hasInbox()
      const items = quickActionItems(model.bound, model.commands, inbox)
      const full = model.bound.length >= maxQuickActions
      const choices = model.choices.filter(choice => !model.bound.includes(choice.id) && (choice.id !== 'inbox' || inbox))
      const choiceById = new Map(choices.map(choice => [choice.id, choice] as const))
      const comboboxItems = choices.map(choice => ({ value: choice.id, label: `${choice.label} ${choice.id}` }))
      const dragging = model.drag
      // One action has no order to change, and no handle.
      const gripping = model.bound.length > 1
      const from = dragging === null ? -1 : items.findIndex(item => item.id === dragging.id)
      const list = h.ul
        .class(styles.list)
        .attr('aria-label', 'Bound quick actions')
        .children(
          ...items.map((item, index) => {
            const moveUp = index > 0
            const moveDown = index < items.length - 1
            const removable = items.length > 1
            const row = item.enabled ? styles.row : classes(styles.row, styles.unresolved)
            const carried = dragging !== null && dragging.id === item.id
            return (
              h.li
                .key(item.id)
                .class(classes(row, dragPreviewRow))
                .attr('data-quick-action-row', item.id)
                .attr('data-unresolved', String(!item.enabled))
                .attr('data-grips', gripping ? 'true' : undefined)
                .attr('data-dragging', carried ? '' : undefined)
                // The line shows only on the row the landing names: the row taken out counts from the list without it.
                .attr('data-drop-edge', from === -1 || dragging === null ? undefined : RowDrags.edge({ from, over: dragging.over, row: index }))
                .children(
                  gripping
                    ? h.span
                        .class(rowGrip)
                        .attr('data-quick-action-grip', item.id)
                        .attr('data-tip', 'Drag to reorder')
                        .attr('aria-hidden', 'true')
                        .children(h.span.class(gripGlyph))
                    : [],
                  quickActionMark(h, item.icon, item.monogram),
                  h.span
                    .class(item.enabled ? styles.label : classes(styles.label, styles.dimmed))
                    .attr('data-tip', item.label)
                    .children(item.label),
                  h.span.class(styles.actions).children(
                    rowButton(h, {
                      attr: 'data-quick-action-up',
                      id: item.id,
                      icon: 'arrowUp',
                      label: `Move ${item.label} up`,
                      disabled: !moveUp,
                      message: SettingControlMessage.Moved({ id: item.id, step: -1 }),
                    }),
                    rowButton(h, {
                      attr: 'data-quick-action-down',
                      id: item.id,
                      icon: 'arrowDown',
                      label: `Move ${item.label} down`,
                      disabled: !moveDown,
                      message: SettingControlMessage.Moved({ id: item.id, step: 1 }),
                    }),
                    rowButton(h, {
                      attr: 'data-quick-action-remove',
                      id: item.id,
                      icon: 'close',
                      label: `Remove ${item.label}`,
                      disabled: !removable,
                      message: SettingControlMessage.Removed({ id: item.id }),
                    }),
                  ),
                )
            )
          }),
        )
      return h.div
        .class(styles.wrap)
        .attr('data-setting-list', params.id)
        .attr('data-quick-actions-control', params.id)
        .attr('data-invalid', String(params.invalid))
        .children(
          // The drag of the rows themselves: a press on a handle, a move, a drop or an Escape.
          gripping ? list.onMount(quickActionsDrag.pipe(Mount.map(drag => SettingControlMessage.Dragged({ drag })))) : list,
          h.div.class(styles.addRow).children(
            Combobox(h, {
              key: 'quick-actions-add',
              props: {
                open: model.open && !full,
                value: null,
                inputValue: model.query,
                items: comboboxItems,
                inputInPopup: true,
                autoHighlight: true,
                disabled: full,
                id: params.id,
                side: 'bottom',
                align: 'start',
                sideOffset: 4,
              },
              onEmit: {
                RequestedOpen: () => SettingControlMessage.RequestedOpen(),
                RequestedClose: ({ reason }) => (reason === 'none' ? undefined : SettingControlMessage.RequestedClose()),
                Picked: ({ value }) => (typeof value === 'string' ? SettingControlMessage.Picked({ value }) : undefined),
                RequestedInputValue: ({ inputValue, reason }) =>
                  reason === 'input-change' ? SettingControlMessage.RequestedInputValue({ value: inputValue }) : undefined,
                Highlighted: () => undefined,
                Settled: () => undefined,
              },
              view: combobox =>
                h.span.children(
                  combobox
                    .trigger(h.button)
                    .attr('type', 'button')
                    .attr('id', params.id)
                    .attr('aria-label', full ? 'Add a quick action (all four bound)' : 'Add a quick action')
                    .attr('aria-disabled', String(full))
                    .attr('disabled', full ? '' : undefined)
                    .attr('data-quick-action-add', params.id)
                    .class(full ? styles.addTriggerFull : styles.addTrigger)
                    .children(h.span.class(classes(iconMasks.plus, styles.triggerIcon)).attr('aria-hidden', 'true'), h.span.children('Add action')),
                  combobox.positioner(h.div.class(styles.positioner)).children(
                    combobox
                      .popup(h.div.class(styles.popup))
                      .attr('data-quick-action-options', params.id)
                      .children(
                        combobox
                          .input(h.input)
                          .attr('id', `${params.id}-search`)
                          .attr('aria-label', 'Search quick actions')
                          .attr('placeholder', 'Search actions…')
                          .attr('autocomplete', 'off')
                          .attr('spellcheck', 'false')
                          .class(styles.search),
                        combobox.list(h.div.class(styles.options)).children(
                          ...combobox.items.map(item => {
                            const choice = choiceById.get(item.value)
                            return h.div.key(item.value).children(
                              combobox
                                .item({ element: h.div, value: item.value })
                                .class(styles.option)
                                .attr('data-quick-action-option', item.value)
                                .children(
                                  choice === undefined ? [] : quickActionMark(h, choice.icon, choice.monogram),
                                  h.span.class(styles.optionLabel).children(choice?.label ?? item.value),
                                ),
                            )
                          }),
                          h.div
                            .key('$none')
                            .children(
                              combobox
                                .empty(h.div.class(styles.empty))
                                .children(
                                  model.loading === true
                                    ? 'Reading palette commands…'
                                    : choices.length === 0
                                      ? 'Every action is bound.'
                                      : 'No matching action.',
                                ),
                            ),
                        ),
                      ),
                  ),
                ),
            }),
            h.span.class(full ? styles.hintFull : styles.hint).children(full ? 'Full: remove one to add' : `${model.bound.length} of ${maxQuickActions} bound`),
          ),
          model.error === '' ? [] : h.p.class(styles.error).attr('role', 'status').children(model.error),
        )
    },
  })
  // The params reader belongs to one drawn field (`local`: per instance, with that field's `IslandParams`); the options
  // read is stateless and reads the page's cached actions chunk.
  .pipe(Component.provide([LoadControlParams.layer, LoadCommandOptions.layer], { local: true }))

/** The module the page registers for the shell's command list control, in the shape every slot item's body has. */
export const quickActionsControl: IslandModule<IslandEvents, KernelClient | IslandParams> = {
  component: QuickActionsControl,
  events: IslandEvents,
}
