import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { Schema } from 'effect'
import { iconMasks } from './icons.ts'
import { BrandMarks } from './provider-icon.ts'
import { selectFieldClasses } from './select-field.ts'

/**
 * The select field for a list worth searching (Linear's and Raycast's pickers): the same trigger as `SelectField`, a
 * search box at the top of its popup, and before each row the provider mark its `mark` names (an AI account's kind and
 * provider, `BrandMarks.of`), so a list of accounts reads as Claude, Codex, OpenCode at a glance. It holds its own open
 * state and query; a pick sends `Changed`, as `SelectField` does.
 */

const Mark = Schema.Struct({ kind: Schema.optionalKey(Schema.String), provider: Schema.optionalKey(Schema.String) })
const Option = Schema.Struct({ value: Schema.String, label: Schema.String, mark: Schema.optionalKey(Mark) })
type Option = typeof Option.Type

const ComboFieldProps = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  value: Schema.String,
  options: Schema.Array(Option),
  /** What the trigger says while the value names no option ("Pick an account"). */
  placeholder: Schema.String,
  /** The search box's placeholder ("Search accounts…"). */
  search: Schema.String,
  /** The row that clears the value, for an optional field ("None"); omitted, a value once picked stays picked. */
  emptyLabel: Schema.optionalKey(Schema.String),
})

const ComboFieldMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean }, Typed: { query: Schema.String }, Picked: { value: Schema.String } })

export const ComboFieldEvents = UiSchema.TaggedEnum({ Changed: { value: Schema.String } })

const styles = {
  trigger: css.class({ justifyContent: 'flex-start' }),
  grow: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  placeholder: css.class({ color: 'fg-subtle' }),
  popup: css.class({ width: 'var(--anchor-width, 320px)', minWidth: 'min(280px, calc(100vw - 24px))' }),
  search: css.class({
    boxSizing: 'border-box',
    flex: 'none',
    width: '100%',
    height: '32px',
    marginBottom: 0.5,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
    _focusVisible: { borderColor: 'field-edge' },
    phone: { height: '44px' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, overflowY: 'auto' }),
  row: css.class({ justifyContent: 'flex-start', gap: 1 }),
  id: css.class({
    flex: 'none',
    maxWidth: '45%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-subtle',
  }),
  slot: css.class({ display: 'inline-block', flex: 'none', width: '16px', height: '16px' }),
  empty: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'sm' }),
}

const markOf = <M>(h: Html.H<M>, option: Option | undefined) => {
  const brand = option?.mark === undefined ? null : BrandMarks.of(option.mark)
  return brand === null ? h.span.class(styles.slot).attr('aria-hidden', 'true') : BrandMarks.mark(h, { brand, size: 'md' }).attr('data-maker', brand)
}

const matches = (option: Option, query: string) => {
  const words = query.trim().toLowerCase()
  return words === '' || option.label.toLowerCase().includes(words) || option.value.toLowerCase().includes(words)
}

const ComboFieldDef = Html.component({
  name: 'ComboField',
  props: ComboFieldProps,
  model: Schema.Struct({ open: Schema.Boolean, query: Schema.String }),
  message: ComboFieldMessage,
  events: ComboFieldEvents,
})

export const ComboField = ComboFieldDef.make({
  init: $ => $.set({ open: false, query: '' }),
  update: {
    Toggled: ($, { open }) => $.evolve(open ? { open } : { open, query: '' }),
    Typed: ($, { query }) => $.evolve({ query }),
    Picked: ($, { value }) => $.evolve({ open: false, query: '' }).emit(ComboFieldEvents.Changed({ value })),
  },
  view: (h, model) => {
    const props = h.props
    const marked = props.options.some(option => option.mark !== undefined)
    const empty = props.emptyLabel === undefined ? [] : [{ value: '', label: props.emptyLabel }]
    const shown = [...(model.query.trim() === '' ? empty : []), ...props.options.filter(option => matches(option, model.query))]
    const items = shown.map(option => ({ value: option.value, label: option.label }))
    const picked = props.options.find(option => option.value === props.value)
    return Combobox(h, {
      key: 'combo',
      props: {
        open: model.open,
        inputValue: model.query,
        items,
        filteredItems: items,
        value: props.value === '' ? null : props.value,
        inputInPopup: true,
        autoHighlight: true,
        id: props.id,
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => ComboFieldMessage.Toggled({ open: true }),
        RequestedClose: ({ reason }) => (reason === 'none' ? undefined : ComboFieldMessage.Toggled({ open: false })),
        Picked: ({ value }) => (typeof value === 'string' ? ComboFieldMessage.Picked({ value }) : undefined),
        RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? ComboFieldMessage.Typed({ query: inputValue }) : undefined),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: combobox =>
        h.span.children(
          combobox
            .trigger(h.button)
            .attr('type', 'button')
            .attr('id', props.id)
            .attr('aria-label', picked === undefined ? props.label : `${props.label}: ${picked.label}`)
            .attr('data-combo-field', props.id)
            .attr('data-value', props.value)
            .class(`${selectFieldClasses.trigger} ${selectFieldClasses.wide} ${styles.trigger}`)
            .children(
              marked && picked !== undefined ? markOf(h, picked) : [],
              picked === undefined
                ? h.span.class(`${styles.grow} ${styles.placeholder}`).children(props.value === '' ? props.placeholder : props.value)
                : h.span.class(styles.grow).children(picked.label),
              h.span.class(`${iconMasks.chevronDown} ${selectFieldClasses.chevron}`).attr('aria-hidden', 'true'),
            ),
          combobox.positioner(h.div.class(selectFieldClasses.positioner)).children(
            combobox.popup(h.div.class(`${selectFieldClasses.popup} ${styles.popup}`)).children(
              combobox
                .input(h.input)
                .attr('aria-label', props.search)
                .attr('placeholder', props.search)
                .attr('autocomplete', 'off')
                .attr('spellcheck', 'false')
                .class(styles.search),
              combobox.list(h.div.class(styles.list)).children(
                ...shown.map(option =>
                  combobox
                    .item({ element: h.div, value: option.value })
                    .attr('data-combo-option', option.value)
                    .class(`${selectFieldClasses.item} ${styles.row}`)
                    .children(
                      marked ? markOf(h, option) : [],
                      h.span.class(styles.grow).children(option.label),
                      option.value !== '' && option.value !== option.label ? h.span.class(styles.id).children(option.value) : [],
                    ),
                ),
              ),
              shown.length === 0 && h.p.class(styles.empty).children(`Nothing matches “${model.query.trim()}”.`),
            ),
          ),
        ),
    })
  },
})
