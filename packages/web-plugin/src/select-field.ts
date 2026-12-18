import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Select } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { Schema } from 'effect'
import { iconMasks, isMask } from './icons.ts'

/**
 * The page's one select (owner round 3: no native `select`, \"always prefer ours\"): ui-kit's `Select`, which owns the
 * keys, the focus and the placement, drawn as the app draws its controls and holding its own open state, so a view
 * swaps a native select for it in one call: the options, the value, and the one event, `Changed`, a pick sends. Its
 * trigger carries the `id` and `aria-label` the native select carried, and each option its `data-value`.
 */

const Option = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  disabled: Schema.optionalKey(Schema.Boolean),
  /** The tip an option shows on hover, when its label is short for something longer (a folder's path). */
  title: Schema.optionalKey(Schema.String),
})

const SelectFieldProps = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  value: Schema.String,
  options: Schema.Array(Option),
  disabled: Schema.optionalKey(Schema.Boolean),
  /** What the trigger says while the value names no option (\"Pick one\"). */
  placeholder: Schema.optionalKey(Schema.String),
  /** `true`: as wide as its container, like a form field; else as wide as its label. */
  wide: Schema.optionalKey(Schema.Boolean),
  /** An icon mask's name (`iconMasks`) drawn before the value, saying what the select picks (a machine, a folder). */
  icon: Schema.optionalKey(Schema.String),
})

const SelectFieldMessage = UiSchema.TaggedEnum({ Opened: {}, Closed: {}, Picked: { value: Schema.String } })

export const SelectFieldEvents = UiSchema.TaggedEnum({ Changed: { value: Schema.String } })

const styles = {
  trigger: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    boxSizing: 'border-box',
    minWidth: 0,
    maxWidth: '100%',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-popup-open]': { borderColor: 'field-edge' },
    '&[data-disabled]': { opacity: 0.6, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { height: '44px' },
    touch: { height: '44px' },
  }),
  wide: css.class({ width: '100%' }),
  value: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // The thread list's scope select's own chevron, not a text glyph: one chevron across every select of the app.
  chevron: css.class({ flex: 'none', color: 'fg-muted' }),
  lead: css.class({ flex: 'none', color: 'fg-muted' }),
  // Until the kit has placed it (`--anchor-width` written) the list sits at the viewport's corner: hidden and
  // untouchable for that first frame, so it never flashes there or takes a click meant for something else.
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    boxSizing: 'border-box',
    minWidth: 'var(--anchor-width)',
    maxHeight: 'min(320px, var(--available-height))',
    overflowY: 'auto',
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
  item: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1.5,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-selected]': { fontWeight: 'medium' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: '44px' },
  }),
  check: css.class({ flex: 'none', color: 'fg-muted' }),
}

/** The select's trigger, popup and row classes, for a control that draws the same field another way (`combo-field.ts`). */
export const selectFieldClasses = styles

const SelectFieldDef = Html.component({
  name: 'SelectField',
  props: SelectFieldProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: SelectFieldMessage,
  events: SelectFieldEvents,
})

export const SelectField = SelectFieldDef.make({
  init: $ => $.set({ open: false }),
  update: {
    Opened: $ => $.evolve({ open: true }),
    Closed: $ => $.evolve({ open: false }),
    Picked: ($, { value }) => $.evolve({ open: false }).emit(SelectFieldEvents.Changed({ value })),
  },
  view: (h, model) => {
    const props = h.props
    const items = props.options.map(option => ({ value: option.value, label: option.label, disabled: option.disabled === true }))
    return Select(h, {
      key: 'select',
      props: {
        open: model.open,
        id: props.id,
        items,
        value: props.value,
        disabled: props.disabled === true,
        alignItemWithTrigger: false,
        // The kit reads an empty value as nothing picked: an option valued '' ("This machine") names the trigger itself.
        placeholder: props.placeholder ?? props.options.find(option => option.value === '')?.label ?? '',
      },
      onEmit: {
        RequestedOpen: () => SelectFieldMessage.Opened(),
        RequestedClose: () => SelectFieldMessage.Closed(),
        Picked: ({ value }) => SelectFieldMessage.Picked({ value: Array.isArray(value) ? (value[0] ?? '') : String(value) }),
        Settled: () => undefined,
      },
      view: select =>
        h.span.class(props.wide === true ? styles.wide : undefined).children(
          select
            .trigger(h.button)
            .attr('aria-label', props.label)
            .attr('data-select-field', props.id)
            .class(props.wide === true ? `${styles.trigger} ${styles.wide}` : styles.trigger)
            .children(
              ...(props.icon !== undefined && isMask(props.icon)
                ? [h.span.class(`${iconMasks[props.icon]} ${styles.lead}`).attr('aria-hidden', 'true').attr('data-select-icon', props.icon)]
                : []),
              select.value(h.span.class(styles.value)),
              select.icon(h.span.class(`${iconMasks.chevronDown} ${styles.chevron}`).attr('aria-hidden', 'true')),
            ),
          select.positioner(h.div.class(styles.positioner)).children(
            select.popup(h.div.class(styles.popup)).children(
              ...props.options.map(option => {
                const indicator = select.itemIndicator({ element: h.span.class(styles.check), value: option.value })
                return select
                  .item({ element: h.div, value: option.value })
                  .class(styles.item)
                  .attr('data-value', option.value)
                  .attr('data-select-option', props.id)
                  .attr('data-tip', option.title)
                  .children(select.itemText(h.div).children(option.label), ...(indicator === undefined ? [] : [indicator.children('✓')]))
              }),
            ),
          ),
        ),
    })
  },
})
