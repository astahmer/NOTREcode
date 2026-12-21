import type { View } from '@effect/ui'
import { Button as KitButton, Checkbox as KitCheckbox, Input as KitInput, RadioGroup as KitRadioGroup, Switch as KitSwitch } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { choiceMark } from '@notrecode/web-plugin/choice-mark'
import { classes } from '@notrecode/web-plugin/design'
import { Ui } from '@notrecode/web-plugin/parts'
import { switchTrack } from '@notrecode/web-plugin/switch'
import { Coerce } from '../../lang/coerce.ts'
import type { BindingValue, Json, Value } from '../../lang/types.ts'
import type { RenderContext, Renderer, Renderers } from '../render-types.ts'
import { Forms } from './forms.ts'

const { formatNumber, isAction, isBinding, isComponent, isList, isOptions, list, number, text, truthy, unbind } = Coerce

/**
 * The input and choice components, ported from `rune-betterui` `components.js` (MIT): buttons, choices, fields, the
 * form and the wizard. Every press is one message from the context: `act` runs an action (or replies), `bind` writes a
 * `$var` / `@var`, `setUi` keeps an unbound control's draft. A locked card disables every control with the native
 * `disabled` attribute and keeps the picked option marked.
 */

// ---------------------------------------------------------------- styles

const touch = { minHeight: '44px' } as const

const styles = {
  column: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  row: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, minWidth: 0 }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', color: 'fg' }),
  muted: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  option: css.class({ width: '100%', minWidth: 0 }),
  optionLine: css.class({ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }),
  optionTitle: css.class({ flex: '1', minWidth: 0, overflowWrap: 'anywhere' }),
  pickMark: css.class({ flex: 'none', color: 'accent-ink' }),
  chip: css.class({ borderRadius: 'full' }),
  segmentedTrack: css.class({
    display: 'inline-flex',
    flexWrap: 'wrap',
    gap: 0.5,
    padding: 0.5,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    maxWidth: '100%',
  }),
  segment: css.class({
    minHeight: '28px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    transitionProperty: 'background-color, color, border-color',
    transitionDuration: 'fast',
    _hover: { color: 'fg' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-raised', borderColor: 'border-strong', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    phone: touch,
    touch,
  }),
  field: css.class({ width: '100%', boxSizing: 'border-box', phone: { fontSize: 'field' } }),
  tickRow: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    phone: touch,
    touch,
  }),
  tickMark: css.class({ marginTop: 0.25 }),
  tickBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, overflowWrap: 'anywhere' }),
  settingRow: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, width: '100%' }),
  settingBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1', minWidth: 0 }),
  switchRoot: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '32px',
    minWidth: '32px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: '44px', minWidth: '44px' },
    touch: { minHeight: '44px', minWidth: '44px' },
  }),
  stepper: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  stepperValue: css.class({ minWidth: '28px', textAlign: 'center', fontVariantNumeric: 'tabular-nums', fontWeight: 'medium', color: 'fg' }),
  sliderHead: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1 }),
  slider: css.class({ width: '100%', margin: 0, accentColor: 'accent', minHeight: '32px', phone: touch, touch }),
  value: css.class({ fontSize: 'sm', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  checklistHead: css.class({ display: 'flex', alignItems: 'baseline', gap: 1 }),
  grow: css.class({ flex: '1', minWidth: 0 }),
  track: css.class({ height: '4px', width: '100%', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  fill: css.class({ height: '100%', backgroundColor: 'accent' }),
  fillDone: css.class({ height: '100%', backgroundColor: 'success' }),
  steps: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  step: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 'sm', color: 'fg' }),
  stepDone: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 'sm', color: 'fg-muted' }),
  dot: css.class({
    display: 'inline-grid',
    placeContent: 'center',
    width: '22px',
    height: '22px',
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  dotNow: css.class({
    display: 'inline-grid',
    placeContent: 'center',
    width: '22px',
    height: '22px',
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    color: 'accent-ink',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  dotDone: css.class({
    display: 'inline-grid',
    placeContent: 'center',
    width: '22px',
    height: '22px',
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    backgroundColor: 'accent',
    color: 'accent-fg',
    fontSize: 'xs',
  }),
  stepLine: css.class({ width: '18px', height: '1px', backgroundColor: 'border-strong' }),
  nav: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 1 }),
  navStart: css.class({ marginInlineEnd: 'auto' }),
  // Inherits the button's own ink (a primary button is filled), only quieter.
  host: css.class({ marginInlineStart: '6px', opacity: 0.75, fontSize: 'xs' }),
}

// ---------------------------------------------------------------- shared helpers

const domId = (key: string): string => `notreui-${key.replace(/[^A-Za-z0-9_-]/gu, '-')}`

/** Whether an action resets the card (`reset()` or a `seq` holding one): it stays pressable on a locked card. */
const resets = (raw: Value | undefined): boolean => {
  if (!isAction(raw)) return false
  const call = raw.ast
  return call.name === 'reset' || (call.name === 'seq' && call.args.some(arg => arg.k === 'call' && arg.name === 'reset'))
}

/** A press: the action when there is one, otherwise the value's text (or the label) sent as the person's reply. */
const press = <M>(ctx: RenderContext<M>, raw: Value | undefined, label: string): M => {
  if (isAction(raw)) return ctx.act({ action: raw, fallback: label, label })
  const reply = raw === undefined || raw === null ? label : text(raw)
  return ctx.act({ action: null, fallback: reply, label })
}

/** An `open()` link's host (`docs.example.com`), shown beside the label so a press holds no surprise. */
const hostOf = (url: string): string => /^https?:\/\/(?:[^@/?#]*@)?([^/?#:]+)/iu.exec(url.trim())?.[1]?.toLowerCase() ?? ''

/** A button's tip (`Sends: …`, `Opens …`; empty for none) and the host shown beside its label (empty for none). */
interface Foretold {
  readonly tip: string
  readonly host: string
}

/**
 * What a press would do, said before it: the exact text a reply sends (as the button's tip, when it differs from the
 * label) and the host an `open()` goes to (beside the label).
 */
const foretell = <M>(ctx: RenderContext<M>, raw: Value | undefined, label: string): Foretold => {
  if (!isAction(raw)) {
    const reply = raw === undefined || raw === null ? label : text(raw)
    return { tip: reply === label || reply === '' ? '' : `Sends: ${reply}`, host: '' }
  }
  const effects = ctx.effects?.(raw) ?? []
  const reply = effects.find(effect => effect._tag === 'Reply')
  const open = effects.find(effect => effect._tag === 'Open')
  const host = open === undefined ? '' : hostOf(open.url)
  const sends = reply === undefined || reply.text === label ? '' : `Sends: ${reply.text}`
  return { tip: sends !== '' ? sends : open === undefined ? '' : `Opens ${open.url}`, host }
}

/** The label, then the `open()` host in a quieter face. */
const labelled = <M>(ctx: RenderContext<M>, label: string, host: string) =>
  host === '' ? [label] : [label, ctx.h.span.class(styles.host).attr('data-notreui-host', '').children(host)]

const picked = <M>(ctx: RenderContext<M>, label: string): boolean => label !== '' && ctx.answered.includes(label)

const lastAnswer = <M>(ctx: RenderContext<M>): string => ctx.answered[ctx.answered.length - 1] ?? ''

const uiText = <M>(ctx: RenderContext<M>, key: string): string => {
  const value = ctx.ui(key)
  return value === undefined || value === null ? '' : text(value)
}

const strings = (value: Json | Value | undefined): ReadonlyArray<string> => list(value).map(item => text(item))

/** A labelled field: its label, the control and the error under it. */
const field = <M>(ctx: RenderContext<M>, input: { readonly id: string; readonly label: string; readonly error: string; readonly control: View.Content<M> }) => {
  const { h } = ctx
  return h.div
    .class(Ui.fieldBox)
    .children(
      ...(input.label === '' ? [] : [h.label.class(Ui.fieldLabel).attr('for', input.id).children(input.label)]),
      input.control,
      ...(input.error === '' ? [] : [h.p.class(Ui.fieldError).attr('id', `${input.id}-error`).children(input.error)]),
    )
}

/** The variant classes upstream names: `primary` (and `submit`), `danger` (and `destructive`), `ghost`, the rest secondary. */
const variantClass = (variant: string): string => {
  switch (variant) {
    case 'primary':
    case 'submit':
      return buttonClasses.primary
    case 'danger':
    case 'destructive':
      return buttonClasses.danger
    case 'ghost':
      return buttonClasses.ghost
    default:
      return buttonClasses.secondary
  }
}

/** A choice card: its title over its description, the pick mark once chosen. */
const optionCard = <M>(
  ctx: RenderContext<M>,
  input: { readonly label: string; readonly desc: string; readonly pressed: boolean; readonly onPress: M | undefined },
) => {
  const { h } = ctx
  return KitButton(h, { props: { disabled: ctx.locked }, onPress: ctx.locked ? undefined : input.onPress })
    .class(classes(buttonClasses.choice, styles.option))
    .attr('aria-pressed', String(input.pressed))
    .children(
      h.span
        .class(styles.optionLine)
        .children(
          h.span.class(styles.optionTitle).children(input.label),
          ...(input.pressed ? [h.span.class(styles.pickMark).attr('aria-hidden', 'true').children('✓')] : []),
        ),
      ...(input.desc === '' ? [] : [h.span.class(buttonClasses.choiceHint).children(input.desc)]),
    )
}

/** A checkbox row (kit `Checkbox`): the box, then the title over its description. */
const tickRow = <M>(
  ctx: RenderContext<M>,
  input: { readonly key: string; readonly label: string; readonly desc: string; readonly on: boolean; readonly disabled: boolean; readonly onToggle: M },
) => {
  const { h } = ctx
  return KitCheckbox(h, {
    key: input.key,
    props: { checked: input.on, disabled: input.disabled },
    onEmit: { Toggled: () => input.onToggle },
    view: checkbox =>
      checkbox
        .root(h.button.class(styles.tickRow))
        .children(
          checkbox.indicator(h.span.class(classes(choiceMark.box, styles.tickMark))),
          h.span.class(styles.tickBody).children(input.label, ...(input.desc === '' ? [] : [h.span.class(styles.muted).children(input.desc)])),
        ),
  })
}

const heading = <M>(ctx: RenderContext<M>, title: string) => ctx.h.p.class(styles.heading).children(title)

// ---------------------------------------------------------------- buttons

/** `Button(label, action?, variant?, icon?)`: runs its action, or replies its label. */
const Button: Renderer = (ctx, args) => {
  const label = text(args[0])
  const action = args[1]
  const variant = text(args[2]).toLowerCase()
  const keepsWorking = resets(action)
  const disabled = ctx.locked && !keepsWorking
  const chosen = ctx.locked && picked(ctx, label)
  const told: Foretold = disabled ? { tip: '', host: '' } : foretell(ctx, action, label)
  return KitButton(ctx.h, { props: { disabled }, onPress: disabled ? undefined : press(ctx, action, label) })
    .class(chosen ? buttonClasses.primary : variantClass(variant))
    .attr('data-picked', chosen ? '' : undefined)
    .attr('data-tip', told.tip === '' ? undefined : told.tip)
    .children(...labelled(ctx, label, told.host))
}

/**
 * `Submit(label = "Send", action?, icon?)`: in a `Form`, checks the form's fields first. While a required field is bad it
 * reads as disabled but a press still shows every field's error (upstream `keepPress`) and sends nothing.
 */
const Submit: Renderer = (ctx, rawArgs) => {
  const { args, mark } = Forms.peelSubmitMark(rawArgs)
  const label = text(args[0]) || 'Send'
  const action = args[1]
  const chosen = ctx.locked && picked(ctx, label)
  if (mark !== null && mark.required && !ctx.locked)
    return ctx.h.button
      .attr('type', 'button')
      .attr('aria-disabled', 'true')
      .class(buttonClasses.primary)
      .on('click', () => ctx.setUi(Forms.attemptKey(mark.scope), true))
      .children(label)
  const onPress = mark !== null && mark.any ? ctx.setUi(Forms.attemptKey(mark.scope), true) : press(ctx, action, label)
  const told: Foretold = ctx.locked ? { tip: '', host: '' } : foretell(ctx, action, label)
  return KitButton(ctx.h, { props: { disabled: ctx.locked }, onPress: ctx.locked ? undefined : onPress })
    .class(buttonClasses.primary)
    .attr('data-picked', chosen ? '' : undefined)
    .attr('data-tip', told.tip === '' ? undefined : told.tip)
    .children(...labelled(ctx, label, told.host))
}

/** `Actions([…])`: a wrapping row of buttons. */
const Actions: Renderer = (ctx, args) =>
  ctx.h.div
    .class(styles.row)
    .attr('role', 'group')
    .children(...ctx.render(args[0], '0'))

// ---------------------------------------------------------------- choices

/** One-press option cards: a press runs the option's action or replies its title. */
const optionCards = <M>(ctx: RenderContext<M>, items: ReadonlyArray<Value>, title: string) => {
  const { h } = ctx
  const cards = items.map(item => {
    const option = Forms.optionOf(item)
    return optionCard(ctx, { label: option.label, desc: option.desc, pressed: picked(ctx, option.label), onPress: press(ctx, option.action, option.label) })
  })
  return h.div
    .class(styles.column)
    .attr('role', 'group')
    .attr('aria-label', title === '' ? undefined : title)
    .children(...(title === '' ? [] : [heading(ctx, title)]), ...cards)
}

/** `Choice(title?, [options], {multi: true})`: toggle cards, then Send replies the picks joined with `, `. */
const multiChoice = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>) => {
  const { h } = ctx
  let title: string | null = null
  let binding: BindingValue | null = null
  const items: Array<Value> = []
  for (const arg of args) {
    const value = unbind(arg)
    if (isBinding(arg)) binding = arg
    else if (isList(value) && items.length === 0) items.push(...value)
    else if (title === null && typeof value === 'string') title = value
  }
  const options = items.map(Forms.optionOf).filter(option => option.label !== '')
  const selection = binding !== null ? strings(binding.value) : strings(ctx.ui(`${ctx.path}:sel`) ?? [])
  const write = (next: ReadonlyArray<string>) => (binding !== null ? ctx.bind(binding, next) : ctx.setUi(`${ctx.path}:sel`, next))
  const cards = options.map(option => {
    const on = selection.includes(option.label)
    return optionCard(ctx, {
      label: option.label,
      desc: option.desc,
      pressed: on,
      onPress: write(on ? selection.filter(label => label !== option.label) : [...selection, option.label]),
    })
  })
  const message = options
    .map(option => option.label)
    .filter(label => selection.includes(label))
    .join(', ')
  const disabled = ctx.locked || message === ''
  const send = KitButton(h, { props: { disabled }, onPress: disabled ? undefined : ctx.act({ action: null, fallback: message, label: message }) })
    .class(buttonClasses.primary)
    .children('Send')
  return h.div
    .class(styles.column)
    .attr('role', 'group')
    .attr('aria-label', title ?? undefined)
    .children(...(title === null ? [] : [heading(ctx, title)]), ...cards, h.div.class(styles.nav).children(send))
}

const Choice: Renderer = (ctx, rawArgs) => {
  const { args, opts } = Forms.peelOpts(rawArgs)
  const multi = opts?.['multi']
  if (multi === true || multi === 'true' || multi === 1) return multiChoice(ctx, args)
  const hasTitle = typeof unbind(args[0]) === 'string' && args.length > 1
  return optionCards(ctx, list(hasTitle ? args[1] : args[0]), hasTitle ? text(args[0]) : '')
}

const Option: Renderer = (ctx, args) => optionCards(ctx, [{ _tag: 'Component', name: 'Option', args }], '')

/** `Suggestions([texts])`: chips that reply their own text. */
const Suggestions: Renderer = (ctx, args) => {
  const { h } = ctx
  const items = list(args[0])
    .map(item => text(item))
    .filter(item => item !== '')
  return h.div
    .class(styles.row)
    .attr('role', 'group')
    .attr('aria-label', 'Suggestions')
    .children(
      ...items.map(item => {
        const on = picked(ctx, item)
        return KitButton(h, { props: { disabled: ctx.locked }, onPress: ctx.locked ? undefined : ctx.act({ action: null, fallback: item, label: item }) })
          .class(classes(on ? buttonClasses.primarySm : buttonClasses.secondarySm, styles.chip))
          .attr('aria-pressed', String(on))
          .children(item)
      }),
    )
}

/** `Segmented(label?, [options], $bind?)`: unbound, a press replies the option. */
const Segmented: Renderer = (ctx, args) => {
  const { h } = ctx
  const hasLabel = typeof unbind(args[0]) === 'string' && Array.isArray(unbind(args[1]))
  const options = list(hasLabel ? args[1] : args[0]).map(item => text(item))
  const bindArg = hasLabel ? args[2] : args[1]
  const binding = isBinding(bindArg) ? bindArg : null
  const answer = lastAnswer(ctx)
  const value = binding !== null ? text(binding.value) : uiText(ctx, `${ctx.path}:v`) || (options.includes(answer) ? answer : '')
  const label = hasLabel ? text(args[0]) : ''
  const id = domId(ctx.path)
  const track = h.div
    .class(styles.segmentedTrack)
    .attr('role', 'group')
    .attr('aria-labelledby', label === '' ? undefined : id)
    .children(
      ...options.map(option =>
        KitButton(h, {
          props: { disabled: ctx.locked },
          onPress: ctx.locked ? undefined : binding !== null ? ctx.bind(binding, option) : ctx.act({ action: null, fallback: option, label: option }),
        })
          .class(styles.segment)
          .attr('aria-pressed', String(option === value))
          .children(option),
      ),
    )
  return label === '' ? track : h.div.class(Ui.fieldBox).children(h.span.class(Ui.fieldLabel).attr('id', id).children(label), track)
}

// ---------------------------------------------------------------- text fields

/** The native `type` attribute a text field's rule type maps to; any other rule type is plain text. */
const nativeInputType = (type: string): string => {
  switch (type) {
    case 'password':
    case 'search':
    case 'email':
    case 'url':
      return type
    default:
      return 'text'
  }
}

const textField = <M>(ctx: RenderContext<M>, rawArgs: ReadonlyArray<Value>, multiline: boolean) => {
  const { h } = ctx
  const { args, mark } = Forms.peelFieldMark(rawArgs)
  const spec = Forms.inputArgs(args)
  const base = Forms.fieldBase(ctx.path, mark)
  const draft = Forms.draftKey(base, ctx.answered.length)
  const value = spec.binding !== null ? text(spec.binding.value) : uiText(ctx, draft)
  const type = spec.rules?.type ?? ''
  const secret = type === 'password'
  const error = Forms.validateValue(value, spec.rules)
  const shown = error !== '' && Forms.errorShown(ctx.ui, base, mark) ? error : ''
  const id = domId(base)
  const write = (next: string) => (spec.binding !== null ? ctx.bind(spec.binding, next) : ctx.setUi(draft, next))
  /** Unbound, Enter sends the text as the reply (a password is never sent as text) and the field starts over. */
  const submit = (): M | undefined => {
    if (ctx.locked || spec.binding !== null) return undefined
    if (error !== '') return ctx.setUi(Forms.touchedKey(base), true)
    const trimmed = value.trim()
    if (trimmed === '' || secret) return undefined
    return ctx.act({ action: null, fallback: value, label: value })
  }
  const common = {
    'aria-invalid': shown === '' ? undefined : 'true',
    'aria-describedby': shown === '' ? undefined : `${id}-error`,
    'aria-required': spec.rules?.required === true ? 'true' : undefined,
    'aria-label': spec.label === '' ? spec.placeholder || undefined : undefined,
    placeholder: spec.placeholder === '' ? undefined : spec.placeholder,
    id,
  }
  const control = multiline
    ? h.textarea
        .class(classes(Ui.textarea, styles.field))
        .attrs(common)
        .attr('disabled', ctx.locked ? '' : undefined)
        .value(value)
        .on('input', ({ value: next }) => (ctx.locked ? undefined : write(next)))
        .on('keydown', ({ key, ctrl, meta, composing }) => (key === 'Enter' && (ctrl || meta) && !composing ? submit() : undefined))
    : KitInput(h, { props: { value, disabled: ctx.locked }, onUpdate: ({ value: next }) => write(next) })
        .class(classes(Ui.input, styles.field))
        .attrs(common)
        .attr('type', nativeInputType(type))
        .attr('inputmode', type === 'number' ? 'decimal' : undefined)
        .attr('autocomplete', secret ? 'off' : undefined)
        .attr('data-notreui-secret', secret && spec.binding !== null ? spec.binding.name : undefined)
        .on('keydown', ({ key, shift, composing }) => (key === 'Enter' && !shift && !composing ? submit() : undefined))
  return field(ctx, { id, label: spec.label, error: shown, control })
}

const Input: Renderer = (ctx, args) => textField(ctx, args, false)
const TextArea: Renderer = (ctx, args) => textField(ctx, args, true)

/**
 * `Select(label?, [options or [label, value]], $bind?, {rules})`: a native select. Unbound, a pick replies the value; in
 * a `Form` it keeps the pick as the form's draft instead, so the form's Submit sends it.
 */
const Select: Renderer = (ctx, rawArgs) => {
  const { h } = ctx
  const { args, mark } = Forms.peelFieldMark(rawArgs)
  const spec = Forms.selectArgs(args)
  const base = Forms.fieldBase(ctx.path, mark)
  const answer = lastAnswer(ctx)
  const value =
    spec.binding !== null
      ? text(spec.binding.value)
      : uiText(ctx, `${base}:v`) || (mark === null && spec.options.some(option => option.value === answer) ? answer : '')
  const error = Forms.validateValue(value, spec.rules)
  const shown = error !== '' && Forms.errorShown(ctx.ui, base, mark) ? error : ''
  const id = domId(base)
  const control = h.select
    .class(classes(Ui.input, styles.field))
    .attrs({
      id,
      'aria-invalid': shown === '' ? undefined : 'true',
      'aria-describedby': shown === '' ? undefined : `${id}-error`,
      'aria-required': spec.rules?.required === true ? 'true' : undefined,
      'aria-label': spec.label === '' ? 'Choose' : undefined,
    })
    .attr('disabled', ctx.locked ? '' : undefined)
    .on('change', ({ value: next }) => {
      if (ctx.locked) return undefined
      if (spec.binding !== null) return ctx.bind(spec.binding, next)
      if (mark !== null) return ctx.setUi(`${base}:v`, next)
      return ctx.act({ action: null, fallback: next, label: next })
    })
    .children(
      h.option
        .attr('value', '')
        .attr('disabled', '')
        .attr('selected', value === '' ? '' : undefined)
        .children('Choose…'),
      ...spec.options.map(option =>
        h.option
          .attr('value', option.value)
          .attr('selected', option.value === value ? '' : undefined)
          .children(option.label),
      ),
    )
  return field(ctx, { id, label: spec.label, error: shown, control })
}

// ---------------------------------------------------------------- toggles

/** `Toggle(label, $bind | bool, desc?)`: a switch; unbound it keeps its own state, starting at `true` when passed one. */
const Toggle: Renderer = (ctx, args) => {
  const { h } = ctx
  const label = text(args[0])
  const binding = isBinding(args[1]) ? args[1] : null
  const local = ctx.ui(`${ctx.path}:on`)
  const on = binding !== null ? truthy(binding.value) : local !== undefined ? local === true : args[1] === true
  const desc = text(args[2])
  return h.div.class(styles.settingRow).children(
    h.span
      .class(styles.settingBody)
      .children(h.span.attr('id', domId(ctx.path)).children(label), ...(desc === '' ? [] : [h.span.class(styles.muted).children(desc)])),
    KitSwitch(h, {
      props: { checked: on, disabled: ctx.locked },
      onToggle: ({ checked }) => (binding !== null ? ctx.bind(binding, checked) : ctx.setUi(`${ctx.path}:on`, checked)),
      view: parts => parts.root(h.button.class(styles.switchRoot).attr('aria-labelledby', domId(ctx.path))).children(parts.thumb(h.span.class(switchTrack))),
    }),
  )
}

/** `Checkbox(label, $bind, desc?)`. */
const Checkbox: Renderer = (ctx, args) => {
  const binding = isBinding(args[1]) ? args[1] : null
  const on = binding !== null ? truthy(binding.value) : ctx.ui(`${ctx.path}:on`) === true
  return tickRow(ctx, {
    key: ctx.path,
    label: text(args[0]),
    desc: text(args[2]),
    on,
    disabled: ctx.locked,
    onToggle: binding !== null ? ctx.bind(binding, !on) : ctx.setUi(`${ctx.path}:on`, !on),
  })
}

/** `Radio(label?, [options or [label, desc]], $bind?)`: one pick, kit `RadioGroup`. */
const Radio: Renderer = (ctx, args) => {
  const { h } = ctx
  let label: string | null = null
  let binding: BindingValue | null = null
  let raw: ReadonlyArray<Value> = []
  for (const arg of args) {
    const value = unbind(arg)
    if (isBinding(arg)) binding = arg
    else if (isList(value)) raw = value
    else if (label === null) label = text(value)
  }
  const options = raw.map(item => {
    const value = unbind(item)
    const pair = isList(value) ? value : [value]
    return { label: text(pair[0]), desc: text(pair[1]) }
  })
  const current = binding !== null ? text(binding.value) : uiText(ctx, `${ctx.path}:v`)
  const id = domId(ctx.path)
  const group = KitRadioGroup(h, {
    key: ctx.path,
    props: { value: current === '' ? null : current, items: options.map(option => ({ value: option.label })), disabled: ctx.locked },
    onEmit: { Picked: ({ value }) => (binding !== null ? ctx.bind(binding, value) : ctx.setUi(`${ctx.path}:v`, value)) },
    view: radioGroup =>
      radioGroup
        .root(h.div.class(styles.column).attr('aria-labelledby', label === null || label === '' ? undefined : id))
        .children(
          ...options.map(option =>
            radioGroup
              .radio({ element: h.button.class(styles.tickRow), value: option.label })
              .children(
                radioGroup.indicator({ element: h.span.class(classes(choiceMark.radio, styles.tickMark)), value: option.label, keepMounted: true }),
                h.span.class(styles.tickBody).children(option.label, ...(option.desc === '' ? [] : [h.span.class(styles.muted).children(option.desc)])),
              ),
          ),
        ),
  })
  return label === null || label === '' ? group : h.div.class(Ui.fieldBox).children(h.span.class(Ui.fieldLabel).attr('id', id).children(label), group)
}

/** `Checklist(title?, items, $bind?)`: ticks with "{done} of {total}" and a bar. */
const Checklist: Renderer = (ctx, args) => {
  const { h } = ctx
  const hasTitle = typeof unbind(args[0]) === 'string'
  const items = list(hasTitle ? args[1] : args[0])
  const bindArg = hasTitle ? args[2] : args[1]
  const binding = isBinding(bindArg) ? bindArg : null
  const state = binding !== null ? list(binding.value) : list(ctx.ui(`${ctx.path}:c`) ?? [])
  const done = items.filter((_, index) => truthy(state[index])).length
  const total = items.length
  const percent = total === 0 ? 0 : Math.round((done / total) * 100)
  const rows = items.map((item, index) => {
    const value = unbind(item)
    const pair = isList(value) ? value : [value]
    const on = truthy(state[index])
    const next: ReadonlyArray<boolean> = items.map((_, j) => (j === index ? !on : truthy(state[j])))
    return tickRow(ctx, {
      key: `${ctx.path}/${String(index)}`,
      label: text(pair[0]),
      desc: text(pair[1]),
      on,
      disabled: ctx.locked,
      onToggle: binding !== null ? ctx.bind(binding, next) : ctx.setUi(`${ctx.path}:c`, next),
    })
  })
  const summary = `${String(done)} of ${String(total)}`
  return h.div.class(styles.column).children(
    h.div
      .class(styles.checklistHead)
      .children(h.span.class(classes(styles.heading, styles.grow)).children(hasTitle ? text(args[0]) : ''), h.span.class(styles.value).children(summary)),
    h.div
      .class(styles.track)
      .attrs({
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': String(total),
        'aria-valuenow': String(done),
        'aria-label': hasTitle ? text(args[0]) : 'Progress',
      })
      .children(h.div.class(done === total && total > 0 ? styles.fillDone : styles.fill).style({ width: `${String(percent)}%` })),
    h.div.class(styles.column).children(...rows),
  )
}

/** `MultiSelect(label, options, $list, {min, max})`: checkboxes that store the picked values, summed up as chips. */
const MultiSelect: Renderer = (ctx, rawArgs) => {
  const { h } = ctx
  const { args, mark } = Forms.peelFieldMark(rawArgs)
  const spec = Forms.multiSelectArgs(args)
  const base = Forms.fieldBase(ctx.path, mark)
  const selection = spec.binding !== null ? strings(spec.binding.value) : strings(ctx.ui(`${base}:sel`) ?? [])
  const full = spec.max !== undefined && selection.length >= spec.max
  const error = spec.min > 0 && selection.length < spec.min ? Forms.messages.minPick(spec.min) : ''
  const shown = error !== '' && Forms.errorShown(ctx.ui, base, mark) ? error : ''
  const id = domId(base)
  const write = (next: ReadonlyArray<string>) => (spec.binding !== null ? ctx.bind(spec.binding, next) : ctx.setUi(`${base}:sel`, next))
  const rows = spec.options.map((option, index) => {
    const on = selection.includes(option.value)
    return tickRow(ctx, {
      key: `${ctx.path}/${String(index)}`,
      label: option.label,
      desc: option.desc,
      on,
      disabled: ctx.locked || (full && !on),
      onToggle: write(on ? selection.filter(value => value !== option.value) : [...selection, option.value]),
    })
  })
  const chosen = spec.options.filter(option => selection.includes(option.value))
  return h.div
    .class(Ui.fieldBox)
    .attr('role', 'group')
    .attr('aria-labelledby', spec.label === '' ? undefined : id)
    .attr('aria-invalid', shown === '' ? undefined : 'true')
    .attr('aria-describedby', shown === '' ? undefined : `${id}-error`)
    .children(
      ...(spec.label === '' ? [] : [h.span.class(Ui.fieldLabel).attr('id', id).children(spec.label)]),
      ...rows,
      ...(chosen.length === 0 ? [] : [h.div.class(styles.row).children(...chosen.map(option => h.span.class(Ui.badgeTones.neutral).children(option.label)))]),
      ...(shown === '' ? [] : [h.p.class(Ui.fieldError).attr('id', `${id}-error`).children(shown)]),
    )
}

// ---------------------------------------------------------------- numbers

/** `Stepper(label, $n, min?, max?, step?, {rules})`: − and + clamp to the bounds and round to 3 decimals. */
const Stepper: Renderer = (ctx, rawArgs) => {
  const { h } = ctx
  const { args, mark } = Forms.peelFieldMark(rawArgs)
  const spec = Forms.stepperArgs(args)
  const base = Forms.fieldBase(ctx.path, mark)
  const local = ctx.ui(`${base}:n`)
  const current = spec.binding !== null ? number(spec.binding.value) : local !== undefined ? number(local) : number(spec.initial)
  const raw = spec.binding !== null ? spec.binding.value : (local ?? unbind(spec.initial))
  const error = Forms.validateValue(raw, spec.rules)
  const shown = error !== '' && (Forms.errorShown(ctx.ui, base, mark) || (spec.binding === null && local !== undefined)) ? error : ''
  const id = domId(base)
  const set = (next: number) => {
    const n = Math.max(spec.min, Math.min(spec.max, Math.round(next * 1000) / 1000))
    return spec.binding !== null ? ctx.bind(spec.binding, n) : ctx.setUi(`${base}:n`, n)
  }
  const step = (label: string, glyph: string, disabled: boolean, next: number) =>
    KitButton(h, { props: { disabled }, onPress: disabled ? undefined : set(next) })
      .class(buttonClasses.secondary)
      .attr('aria-label', `${label} ${spec.label}`.trim())
      .children(glyph)
  return h.div.class(Ui.fieldBox).children(
    h.div.class(styles.settingRow).children(
      h.span.class(styles.grow).attr('id', id).children(spec.label),
      h.div
        .class(styles.stepper)
        .attr('role', 'group')
        .attr('aria-labelledby', id)
        .attr('aria-invalid', shown === '' ? undefined : 'true')
        .attr('aria-describedby', shown === '' ? undefined : `${id}-error`)
        .children(
          step('Decrease', '−', ctx.locked || current <= spec.min, current - spec.step),
          h.output.class(styles.stepperValue).attr('aria-live', 'polite').children(formatNumber(current)),
          step('Increase', '+', ctx.locked || current >= spec.max, current + spec.step),
        ),
    ),
    ...(shown === '' ? [] : [h.p.class(Ui.fieldError).attr('id', `${id}-error`).children(shown)]),
  )
}

const numberLike = (value: Value): boolean => typeof value === 'number' || (typeof value === 'string' && /^\s*[+-]?[\d.,]+\s*$/u.test(value))

/**
 * `Slider(label, $var, min?, max?, step?, {showValue, min, max, step})`: a native range input. Dragging keeps the value
 * as presentation state; the release writes the binding (unbound, it keeps the value and sends nothing).
 */
const Slider: Renderer = (ctx, rawArgs) => {
  const { h } = ctx
  const { args, opts: rawOpts } = Forms.peelOpts(rawArgs)
  const opts = rawOpts ?? {}
  let label: string | null = null
  let binding: BindingValue | null = null
  const nums: Array<number> = []
  for (const arg of args) {
    if (binding === null && isBinding(arg)) {
      binding = arg
      continue
    }
    const value = unbind(arg)
    if (numberLike(value)) nums.push(number(value))
    else if (label === null && value !== null && text(value) !== '') label = text(value)
  }
  const present = (value: Value | undefined) => value !== undefined && value !== null
  const lo = nums[0] ?? (present(opts['min']) ? number(opts['min']) : 0)
  const hi = nums[1] ?? (present(opts['max']) ? number(opts['max']) : 100)
  const min = Math.min(lo, hi)
  const max = Math.max(lo, hi)
  const rawStep = nums[2] ?? (present(opts['step']) ? number(opts['step']) : 1)
  const step = rawStep > 0 ? rawStep : 1
  const showValue = opts['showValue'] !== false
  const local = ctx.ui(`${ctx.path}:v`)
  const stored = binding !== null ? number(binding.value) : local !== undefined && local !== null ? number(local) : min
  // The drag value is keyed by the stored one, so a value written elsewhere (a reset) is never hidden by an old drag.
  const dragKey = `${ctx.path}:drag:${formatNumber(stored)}`
  const drag = ctx.ui(dragKey)
  const current = Math.max(min, Math.min(max, drag !== undefined && drag !== null ? number(drag) : stored))
  const clamp = (raw: string) => Math.max(min, Math.min(max, number(raw)))
  const id = domId(ctx.path)
  return h.div.class(Ui.fieldBox).children(
    ...(label === null && !showValue
      ? []
      : [
          h.div
            .class(styles.sliderHead)
            .children(
              label === null ? h.span : h.label.class(Ui.fieldLabel).attr('for', id).children(label),
              ...(showValue ? [h.output.class(styles.value).attr('for', id).children(formatNumber(current))] : []),
            ),
        ]),
    h.input
      .class(styles.slider)
      .attrs({ type: 'range', id, min: String(min), max: String(max), step: String(step), 'aria-label': label === null ? 'Value' : undefined })
      .attr('disabled', ctx.locked ? '' : undefined)
      .value(String(current))
      .on('input', ({ value }) => (ctx.locked ? undefined : ctx.setUi(dragKey, clamp(value))))
      .on('change', ({ value }) => {
        if (ctx.locked) return undefined
        const n = clamp(value)
        return binding !== null ? ctx.bind(binding, n) : ctx.setUi(`${ctx.path}:v`, n)
      }),
  )
}

// ---------------------------------------------------------------- forms

/** `Form(title?, subtitle?, …children)`: its Submit checks the fields inside it first. */
const Form: Renderer = (ctx, args) => {
  const { h } = ctx
  let start = 0
  let title: string | null = null
  let subtitle: string | null = null
  if (typeof args[0] === 'string' && args.length > 1) {
    title = args[0]
    start = 1
    if (typeof args[1] === 'string' && args.length > 2) {
      subtitle = args[1]
      start = 2
    }
  }
  const scoped = Forms.scopeFields(args.slice(start), ctx.path, { ui: ctx.ui, answered: ctx.answered.length })
  return h.div
    .class(styles.form)
    .attr('role', 'group')
    .attr('aria-label', title ?? undefined)
    .children(
      ...(title === null ? [] : [heading(ctx, title)]),
      ...(subtitle === null ? [] : [h.p.class(styles.muted).children(subtitle)]),
      ...ctx.render(scoped.value, 'k'),
    )
}

interface WizardStep {
  readonly title: string
  readonly desc: string | null
  readonly children: Value
}

/** `Step(title, desc?|children, children?)`, `[title, …]`, `{title, children}` or a bare title. */
const wizardStep = (raw: Value): WizardStep => {
  const value = unbind(raw)
  let desc: string | null = null
  let children: Value = null
  const take = (candidate: Value | undefined) => {
    if (candidate === undefined || candidate === null) return
    const inner = unbind(candidate)
    if (Array.isArray(inner) || isComponent(inner)) children = candidate
    else if (desc === null) desc = text(inner)
  }
  if (isComponent(value) && value.name === 'Step') {
    take(value.args[1])
    take(value.args[2])
    return { title: text(value.args[0]), desc, children }
  }
  if (isList(value)) {
    take(value[1])
    take(value[2])
    return { title: text(value[0]), desc, children }
  }
  if (isOptions(value)) {
    const body = value['children'] ?? value['kids'] ?? value['body'] ?? null
    const note = value['subtitle'] ?? value['description']
    return { title: text(value['title'] ?? value['label']), desc: note === undefined || note === null ? null : text(note), children: body }
  }
  return { title: text(value), desc: null, children: null }
}

/**
 * `Wizard(title?, [steps], $step?, finalAction)`: only the current step is drawn. Next checks the step's fields first;
 * the last step's Send runs the final action. The step index lives in the binding or the presentation state.
 */
const Wizard: Renderer = (ctx, args) => {
  const { h } = ctx
  let title: string | null = null
  let start = 0
  const second = unbind(args[1])
  if (typeof unbind(args[0]) === 'string' && args.length > 1 && (Array.isArray(second) || isComponent(second))) {
    title = text(args[0])
    start = 1
  }
  const steps = list(args[start]).map(wizardStep)
  if (steps.length === 0) return null
  let binding: BindingValue | null = null
  let finalAction: Value | undefined
  for (const arg of args.slice(start + 1)) {
    if (binding === null && isBinding(arg)) binding = arg
    else finalAction = arg
  }
  const stored = binding !== null ? number(binding.value) : number(ctx.ui(`${ctx.path}:step`) ?? 0)
  const index = Math.max(0, Math.min(steps.length - 1, Number.isFinite(stored) ? Math.floor(stored) : 0))
  const step = steps[index]
  if (step === undefined) return null
  const scope = `${ctx.path}:s${String(index)}`
  const scoped = Forms.scopeFields(step.children, scope, { ui: ctx.ui, answered: ctx.answered.length })
  const last = index === steps.length - 1
  const goTo = (n: number) => (binding !== null ? ctx.bind(binding, n) : ctx.setUi(`${ctx.path}:step`, n))
  /** Next shows the step's errors while one fails, moves on, or on the last step runs the final action. */
  const advance = () => {
    if (scoped.any) return ctx.setUi(Forms.attemptKey(scope), true)
    if (!last) return goTo(index + 1)
    if (finalAction === undefined) return undefined
    return isAction(finalAction) ? ctx.act({ action: finalAction }) : ctx.act({ action: null, fallback: text(finalAction) })
  }
  const next = advance()
  const header = h.ol.class(styles.steps).children(
    ...steps.map((item, at) => {
      const done = at < index
      const now = at === index
      return h.li
        .class(done ? styles.stepDone : styles.step)
        .attr('aria-current', now ? 'step' : undefined)
        .children(
          h.span
            .class(done ? styles.dotDone : now ? styles.dotNow : styles.dot)
            .attr('aria-hidden', 'true')
            .children(done ? '✓' : String(at + 1)),
          item.title,
          ...(at < steps.length - 1 ? [h.span.class(styles.stepLine).attr('aria-hidden', 'true')] : []),
        )
    }),
  )
  const previous =
    index > 0
      ? [
          KitButton(h, { props: { disabled: ctx.locked }, onPress: ctx.locked ? undefined : goTo(index - 1) })
            .class(classes(buttonClasses.ghost, styles.navStart))
            .children('Previous'),
        ]
      : []
  const forward = KitButton(h, { props: { disabled: ctx.locked }, onPress: ctx.locked ? undefined : next })
    .class(buttonClasses.primary)
    .children(last ? 'Send' : 'Next')
  return h.div
    .class(styles.form)
    .attr('role', 'group')
    .attr('aria-label', title ?? undefined)
    .children(
      ...(title === null ? [] : [heading(ctx, title)]),
      header,
      ...(step.desc === null || step.desc === '' ? [] : [h.p.class(styles.muted).children(step.desc)]),
      ...ctx.render(scoped.value, `s${String(index)}`),
      h.div.class(styles.nav).children(...previous, forward),
    )
}

/** A `Step(…)` on its own draws as a one-step `Steps` list, as upstream does. */
const Step: Renderer = (ctx, args) => ctx.render({ _tag: 'Component', name: 'Steps', args: [[{ _tag: 'Component', name: 'Step', args }]] }, 'steps')

export const inputRenderers: Renderers = {
  Choice,
  Option,
  Suggestions,
  Actions,
  Button,
  Submit,
  Form,
  Input,
  TextArea,
  Select,
  MultiSelect,
  Segmented,
  Radio,
  Toggle,
  Checkbox,
  Stepper,
  Slider,
  Checklist,
  Wizard,
  Step,
}
