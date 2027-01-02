import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import type { SettingSource } from '@notrecode/runtime-contracts/settings'
import { gripGlyph } from '../grip.ts'
import { settingControls } from '@notrecode/runtime-contracts/setting-controls'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { pageOperations, pageSlots } from '../page-sources.ts'
import { PanelParts } from '../panel.ts'
import { slotItems } from '../slot-items.ts'
import { SelectField } from '../select-field.ts'
import { switchControl } from '../switch.ts'
import { Option, type Schema } from 'effect'
import { classes } from '../design.ts'
import { settingLabel } from './labels.ts'
import { fieldId, styles } from './styles.ts'
import { type RegionSlotItem, type Shape, type SourceItem, SettingShape } from './shape.ts'
import { styles as regionStyles } from './region-styles.ts'
import { styles as toolPickerStyles } from './tool-picker-styles.ts'

const { defaultFor, display, getIn, isWide, listEntries, parseText, recordEntries, removeAt, setIn, variantIndex } = SettingShape

/**
 * One control per setting value, drawn from its Schema's shape (`shape.ts`), for an Effect UI island: a switch
 * for a boolean, a select for literals and for a union of kinds, a number field with its bounds, a text or `secret:`
 * reference field, a list editor, a record editor, a group of fields for a struct, an on/off switch in front of a value
 * that may be `null`, and JSON only for a shape none of these draws. Every view that edits a setting or an operation's input draws these,
 * so a value looks and behaves the same in each.
 */

/** What a control reports: text typed in a field, the value a switch, select, Add or Remove sent, or a field taken back out. */
export interface FieldEvents<Msg> {
  readonly edited: (path: ReadonlyArray<string>, text: string) => Msg
  readonly committed: (path: ReadonlyArray<string>, text: string) => Msg
  readonly set: (path: ReadonlyArray<string>, value: Schema.Json) => Msg
  readonly unset: (path: ReadonlyArray<string>) => Msg
}

interface FieldContext<Msg> {
  readonly key: string
  /** The whole value the form shows: the last edit until it is read back, else the effective value. */
  readonly root: Schema.Json
  /** A number's unit (`px`), drawn inside its field's end and read with the field. */
  readonly unit?: string | undefined
  readonly invalid: boolean
  readonly h: Html.H<Msg>
  readonly idOf: (path: ReadonlyArray<string>) => string
  readonly draftOf: (path: ReadonlyArray<string>) => string | undefined
  /** What an empty text field shows: the value the field takes when left empty (the palette's operation forms). */
  readonly placeholderOf?: ((path: ReadonlyArray<string>) => string | undefined) | undefined
  /**
   * The slot items the registry holds, by slot, as their plugins declare them (`ui.contributions`): Page regions names
   * its rows from here, and an item nobody declares (a plugin turned off) reads by its id.
   */
  readonly slotItemsOf?: ((slot: string) => ReadonlyArray<RegionSlotItem> | undefined) | undefined
  /** Each plugin's name, by id: the caption beside a region item. */
  readonly pluginNameOf?: ((plugin: string) => string) | undefined
  /** The known ids a declared source listed; `undefined` while unread or when it failed, and the list stays free text. */
  readonly sourceOf?: ((source: SettingSource) => ReadonlyArray<SourceItem> | undefined) | undefined
  /** What an optional choice's way back to its default reads (`Auto`); it then sits in the row as one more choice. */
  readonly unsetLabel?: string | undefined
  /** The layer a value at `path` comes from (`Project`), when the read says; an override names it on its line. */
  readonly layerOf?: ((path: ReadonlyArray<string>) => string | undefined) | undefined
  /**
   * Whether the settings search narrows what this form draws: a long list of known choices then shows them, since the
   * setting is listed for them (closed, a registry of hundreds is one counted line).
   */
  readonly searching?: boolean | undefined
  readonly events: FieldEvents<Msg>
}

// `any` requirements: a contributed control is a plugin's lazy child, whose services the page provides.
type Control<Msg> = View.ElementBuilder<Msg, any, any, any>

const switchView = <Msg>(context: FieldContext<Msg>, path: ReadonlyArray<string>, checked: boolean, label: string, text: string): Control<Msg> => {
  return switchControl(context.h, {
    id: context.idOf(path),
    label,
    checked,
    onToggle: context.events.set(path, !checked),
    showLabel: true,
    labelAfter: true,
    text,
  }).attr('data-setting-switch', context.key)
}

/** The bounds a number field states under it: `1–3`, `≥ 1`, `≤ 3`, or nothing when it has none. */
const boundsText = (shape: Extract<Shape, { readonly kind: 'number' }>) => {
  if (shape.minimum !== undefined && shape.maximum !== undefined) return `${shape.minimum}–${shape.maximum}`
  if (shape.minimum !== undefined) return `≥ ${shape.minimum}`
  if (shape.maximum !== undefined) return `≤ ${shape.maximum}`
  return ''
}

/**
 * A setting's description with its `code` drawn as code (VS Code's settings editor renders the same Markdown): a
 * description names values and keys, and a backtick is markup a person should never read.
 */
export const descriptionNodes = <Msg>(h: Html.H<Msg>, text: string) =>
  text
    .split(/(`[^`]+`)/u)
    .filter(piece => piece !== '')
    .map(piece => (piece.length > 2 && piece.startsWith('`') && piece.endsWith('`') ? h.code.class(styles.code).children(piece.slice(1, -1)) : piece))

/** An optional value's way back to its default, offered first: picking it takes the value out, so the plugin or the Schema decides again. */
const unsetOption = { value: '', label: 'Default' }

/** What a closed JSON disclosure says about its value: whether it is set, and how much it holds. */
const jsonState = (value: Schema.Json): string => {
  if (value === null) return 'Not set'
  if (Array.isArray(value)) return value.length === 0 ? 'Empty' : `${value.length} ${value.length === 1 ? 'entry' : 'entries'}`
  if (typeof value !== 'object') return 'Set'
  const size = Object.keys(value).length
  return size === 0 ? 'Empty' : `${size} ${size === 1 ? 'field' : 'fields'}`
}

const segmentedLimit = { choices: 4, characters: 20 }

/** A literal as a person reads it: its annotation's title, else the value in words (`full-access` → Full access). */
const optionLabel = (shape: Extract<Shape, { readonly kind: 'enum' }>, option: Schema.Json) =>
  shape.titles?.[display(option)] ?? (typeof option === 'string' ? settingLabel(option) : display(option))

/** The attributes every text-like field carries: its id, its label, its refusal, its text, and the two events of an edit. */
const textField = <Msg>(context: FieldContext<Msg>, path: ReadonlyArray<string>, value: string, label: string) => {
  const h = context.h
  return h.input
    .attr('id', context.idOf(path))
    .attr('aria-label', label)
    .attr('aria-invalid', String(context.invalid))
    .attr('placeholder', context.placeholderOf?.(path))
    .value(context.draftOf(path) ?? value)
    .on('input', ({ value: text }) => context.events.edited(path, text))
    .on('change', ({ value: text }) => context.events.committed(path, text))
}

/**
 * `fallback`: the value the plugin uses while a nested field is unset (its Schema's `default`), drawn as the empty
 * field's placeholder the way VS Code's settings editor shows a default, so an unset field never reads as nothing.
 */
const control = <Msg>(
  context: FieldContext<Msg>,
  shape: Shape,
  path: ReadonlyArray<string>,
  label: string,
  optional = false,
  fallback?: Schema.Json,
): Control<Msg> => {
  const h = context.h
  const value = getIn(context.root, path)
  // A field draws the first control a plugin contributed for one of its kinds, its `x-kind` word then its `format` then its
  // shape (`SettingControl`); a kind nobody draws falls through to the control for the shape below (golden rule 16).
  const contributed = contributedControl(context, shape, path, label, value, optional)
  if (contributed !== undefined) return contributed
  switch (shape.kind) {
    case 'boolean': {
      const on = typeof value === 'boolean' ? value : fallback === true
      return switchView(context, path, on, label, on ? 'On' : 'Off')
    }
    case 'enum': {
      const shown = display(value)
      const chosen = shape.options.some(option => display(option) === shown) ? shown : ''
      const unset = context.unsetLabel === undefined ? unsetOption : { ...unsetOption, label: context.unsetLabel }
      const choices = [...(optional ? [unset] : []), ...shape.options.map(option => ({ value: display(option), label: optionLabel(shape, option) }))]
      const limit = segmentedLimit.choices + (context.unsetLabel === undefined ? 0 : 1)
      const pick = (picked: string) => (picked === '' ? context.events.unset(path) : context.events.committed(path, picked))
      // Linear's and Raycast's settings: a few short choices are all on show as one segmented control; more, or longer
      // ones that would wrap in a group's column or on a phone, open a select.
      const select = (id: string) =>
        SelectField(h, {
          key: id,
          props: { id, label, value: chosen, placeholder: unset.label, wide: true, options: choices },
          onEmit: event => pick(event.value),
        })
      if (choices.length <= limit && choices.reduce((sum, choice) => sum + choice.label.length, 0) <= segmentedLimit.characters)
        return h.span.class(styles.choiceWrap).children(
          h.div
            .class(styles.segmentedChoice)
            .attr('id', context.idOf(path))
            .attr('data-setting-choice', context.key)
            .children(PanelParts.segmented(h, { label, value: chosen, options: choices, onPick: pick, marker: 'data-setting-option' })),
          // `web.settingsControls: switches` (t3code's settings): the same choice as a select, the buttons hidden.
          h.div
            .class(classes(styles.select, styles.selectChoice))
            .attr('data-setting-select', context.key)
            .children(select(`${context.idOf(path)}-select`)),
        )
      return h.div.class(styles.select).children(select(context.idOf(path)))
    }
    case 'number': {
      const range = boundsText(shape)
      const unitId = `${context.idOf(path)}-unit`
      const unit = shape.unit ?? context.unit
      const field = textField(context, path, value === null ? '' : display(value), label)
        .attr('type', 'number')
        .attr('placeholder', fallback === undefined || value !== null ? undefined : display(fallback))
        .class(unit === undefined ? styles.number : styles.numberWithUnit)
        .attr('inputmode', shape.integer ? 'numeric' : 'decimal')
        .attr('min', shape.minimum === undefined ? undefined : String(shape.minimum))
        .attr('max', shape.maximum === undefined ? undefined : String(shape.maximum))
        .attr('step', shape.integer ? '1' : 'any')
        .attr('aria-describedby', unit === undefined ? undefined : unitId)
      return h.div.class(styles.numberRow).children(
        // DSH's UnitInput: the unit a muted suffix inside the field, which a screen reader hears with it.
        unit === undefined
          ? field
          : h.span.class(styles.unitBox).children(field, h.span.attr('id', unitId).class(styles.unit).attr('data-setting-unit', context.key).children(unit)),
        range === '' ? [] : h.span.class(styles.hint).attr('data-setting-bounds', context.key).children(range),
      )
    }
    case 'string':
      // A `secret:ALIAS` reference whose format no plugin draws keeps the box behind its `secret:` prefix; every other
      // text whose kind nobody draws is a plain box. A text that names an id (`x-kind`) was offered to the controls above.
      if (shape.secret) return secretField(context, path, label, value)
      return textField(context, path, typeof value === 'string' ? value : '', label)
        .attr('type', 'text')
        .attr('placeholder', typeof fallback === 'string' && value === null ? fallback : undefined)
        .class(styles.field)
    case 'nullable': {
      const on = value !== null
      return h.div
        .class(styles.nullable)
        .children(switchView(context, [...path, '$on'], on, `${label} on`, on ? 'On' : 'Off'), on ? control(context, shape.inner, path, label, optional) : [])
    }
    case 'object': {
      const known = shape.source === undefined ? undefined : context.sourceOf?.(shape.source)
      return shape.source === undefined || known === undefined
        ? objectView(context, shape, path, label)
        : sourceTable(context, shape, shape.source, known, path, label)
    }
    case 'union': {
      const index = variantIndex(shape, value)
      const chosen = shape.variants[index]
      return h.div
        .class(styles.nullable)
        .attr('data-setting-union', context.key)
        .children(
          SelectField(h, {
            key: context.idOf([...path, '$kind']),
            props: {
              id: context.idOf([...path, '$kind']),
              label: `${label} kind`,
              value: chosen?.label ?? '',
              placeholder: 'Pick one',
              wide: true,
              options: [...(optional && index !== -1 ? [unsetOption] : []), ...shape.variants.map(variant => ({ value: variant.label, label: variant.label }))],
            },
            onEmit: event => {
              if (event.value === '') return context.events.unset(path)
              const variant = shape.variants.find(entry => entry.label === event.value) ?? shape.variants[0]
              return context.events.set(path, variant === undefined ? null : defaultFor(variant.shape))
            },
          }),
          chosen === undefined
            ? []
            : chosen.shape.kind === 'object'
              ? objectView(context, chosen.shape, path, label, shape.tag)
              : control(context, chosen.shape, path, label, optional),
        )
    }
    case 'list': {
      const items = listEntries(value)
      const known = shape.source === undefined ? undefined : context.sourceOf?.(shape.source)
      if (shape.source !== undefined) return sourceList(context, path, label, items, known, shape.source)
      if (shape.item.kind === 'string' && !shape.item.secret) return tokenList(context, path, label, items)
      if (shape.item.kind === 'object' && shape.item.source === undefined) return objectList(context, shape.item, path, label, items)
      const itemLabel = (index: number) => `${label} item ${index + 1}`
      return h.div
        .class(styles.nullable)
        .attr('data-setting-list', context.key)
        .children(
          items.length === 0
            ? h.p.class(styles.empty).children('None')
            : h.ul.class(styles.list).children(
                items.map((_item, index) =>
                  h.li.class(styles.item).children(
                    h.div.class(styles.grow).children(control(context, shape.item, [...path, String(index)], itemLabel(index), false)),
                    h.button
                      .attr('type', 'button')
                      .class(styles.smallButton)
                      .attr('aria-label', `Remove ${itemLabel(index)}`)
                      .on('click', () => context.events.set(path, removeAt(value, String(index))))
                      .children('Remove'),
                  ),
                ),
              ),
          h.button
            .attr('type', 'button')
            .class(styles.smallButton, styles.addButton)
            .attr('data-setting-add', context.key)
            .on('click', () => context.events.set(path, [...items, defaultFor(shape.item)]))
            .children('Add'),
        )
    }
    case 'record':
      // A record whose value names known ids (`web.regions.page`) reads as one card per entry, items by name.
      return shape.regions === undefined ? recordView(context, shape.value, path, label) : regionCards(context, shape, path)
    case 'json':
      // VS Code's "Edit in settings.json": raw JSON is the way out for a shape no control draws, one closed line until
      // asked for; a refused value opens it so the reason sits next to the text being fixed.
      return h.details
        .class(styles.jsonDisclosure)
        .attr('data-json-disclosure', context.key)
        .attr('open', context.invalid ? '' : undefined)
        .children(
          h.summary.class(styles.jsonSummary).children('Edit as JSON', h.span.class(styles.jsonState).children(jsonState(value))),
          h.textarea
            .class(styles.json)
            .attr('rows', '3')
            .attr('id', context.idOf(path))
            .attr('aria-label', `${label} (JSON)`)
            .attr('aria-invalid', String(context.invalid))
            .value(context.draftOf(path) ?? (value === null ? '' : JSON.stringify(value, null, 2)))
            .on('input', ({ value: text }) => context.events.edited(path, text))
            .on('change', ({ value: text }) => context.events.committed(path, text)),
        )
  }
}

/**
 * The kinds a field declares, most specific first: its `x-kind` word (`names`), its JSON Schema `format` (`secret-ref`), then
 * the shape it is (`string`, `list`): the keys a `SettingControl` may be contributed for. A list of strings whose item
 * declares a kind inherits it, so the control edits the whole list (a setting whose values are ids of one kind). An
 * optional value looks into what it wraps, so an optional model is still a model.
 */
const kindsOf = (shape: Shape): ReadonlyArray<string> => {
  const declared = shape.kindWord === undefined ? [] : [shape.kindWord]
  if (shape.kind === 'nullable') return [...new Set([...declared, ...kindsOf(shape.inner)])]
  if (shape.kind === 'list') {
    const item = shape.item.kind === 'nullable' ? shape.item.inner : shape.item
    const inherited = [item.kindWord, item.kind === 'string' ? item.names : undefined, item.format].flatMap(kind => (kind === undefined ? [] : [kind]))
    return [...new Set([...declared, ...inherited, shape.kind])]
  }
  const named = shape.kind === 'string' ? shape.names : undefined
  return [...new Set([...declared, named, shape.format, shape.kind].flatMap(kind => (kind === undefined ? [] : [kind])))]
}

/**
 * The control a field draws: the first kind it declares that has one that can draw, following the fallback a kind declares
 * (or the field's own `x-fallback`) when none of its controls can (its source plugin is off). `undefined`: nobody declared
 * one, and the field keeps the control for its shape.
 */
const controlOf = (shape: Shape): { readonly kind: string; readonly id: string } | undefined => {
  const pending = [...kindsOf(shape)]
  const visited = new Set<string>()
  while (pending.length > 0) {
    const kind = pending.shift()
    if (kind === undefined || visited.has(kind)) continue
    visited.add(kind)
    const declared = pageSlots.declared(settingControls.slot(kind), {})
    const drawable = declared.find(entry => pageOperations.serves(entry.requires))
    if (drawable !== undefined) return { kind, id: drawable.id }
    // Nothing of this kind can draw: the field's own fallback overrides the one the kind's first control declares, and
    // before the other kinds it declares. Its shape's control is the last resort, not a declaration.
    const fallback = shape.fallback ?? declared[0]?.fallback
    if (fallback !== undefined && !visited.has(fallback)) pending.unshift(fallback)
  }
  return undefined
}

/**
 * The control a plugin contributed for one of the field's kinds (`SettingControl`), or `undefined` when nobody draws it and
 * the field keeps the control for its shape. The first control of the chosen kind that can draw is the one drawn: a
 * control that stands in for the shell's default names it with `replace`, or draws first with a lower `rank`; never by load
 * order. A control whose operations a plugin does not serve (`SettingControl.requires`) is skipped for the kind's declared
 * fallback (`SettingControl.fallback`, a field's `x-fallback` first), so a kind whose list is gone draws a declared
 * control, never an empty picker.
 */
const contributedControl = <Msg>(
  context: FieldContext<Msg>,
  shape: Shape,
  path: ReadonlyArray<string>,
  label: string,
  value: Schema.Json,
  optional: boolean,
): Control<Msg> | undefined => {
  const chosen = controlOf(shape)
  if (chosen === undefined) return undefined
  const item = shape.kind === 'nullable' ? shape.inner : shape
  const requires = item.kind === 'string' ? (item.requires ?? []) : item.kind === 'list' && item.item.kind === 'string' ? (item.item.requires ?? []) : []
  return context.h.div
    .class(styles.grow)
    .attr('data-setting-control', [context.key, ...path].join('/'))
    .attr('data-setting-kind', chosen.kind)
    .children(
      slotItems(context.h, {
        // The slot `settingControls.slot` names, written out so the slot catalog's check finds where it is drawn.
        slot: `setting.control:${chosen.kind}`,
        key: context.idOf(path),
        // The one control the field draws: the first of its kind that can, not every other item of the slot.
        only: chosen.id,
        params: {
          id: context.idOf(path),
          setting: [context.key, ...path].join('.'),
          label,
          value: JSON.stringify(value),
          kind: chosen.kind,
          requires: JSON.stringify(requires),
          optional: String(optional),
          invalid: String(context.invalid),
        },
        onEmit: event =>
          event._tag !== 'SettingChanged' ? undefined : event.value === null ? context.events.unset(path) : context.events.set(path, event.value),
      }),
    )
}

/**
 * A list of words as GitHub's topics and Linear's labels edit one: each word a token with its ×, and one field after them
 * where Enter (or leaving it) adds what was typed; an empty or repeated word adds nothing.
 */
const tokenList = <Msg>(context: FieldContext<Msg>, path: ReadonlyArray<string>, label: string, items: ReadonlyArray<Schema.Json>): Control<Msg> => {
  const h = context.h
  const words = items.flatMap(item => (typeof item === 'string' ? [item] : []))
  const entryPath = [...path, '$new']
  return h.div
    .class(styles.tokens)
    .attr('data-setting-list', context.key)
    .children(
      words.map((word, index) =>
        h.span
          .key(`${index}:${word}`)
          .class(styles.token)
          .attr('data-setting-token', word)
          .children(
            word,
            h.button
              .attr('type', 'button')
              .class(styles.tokenRemove)
              .attr('aria-label', `Remove ${word}`)
              .on('click', () =>
                context.events.set(
                  path,
                  words.filter((_, at) => at !== index),
                ),
              )
              .children('×'),
          ),
      ),
      h.input
        .attr('type', 'text')
        .class(styles.tokenEntry)
        .attr('id', context.idOf(entryPath))
        .attr('aria-label', `Add to ${label}`)
        .attr('placeholder', 'Add…')
        .attr('autocomplete', 'off')
        .attr('spellcheck', 'false')
        .value(context.draftOf(entryPath) ?? '')
        .on('input', ({ value: text }) => context.events.edited(entryPath, text))
        .on('change', ({ value: text }) => {
          const word = text.trim()
          return word === '' || words.includes(word) ? context.events.edited(entryPath, '') : context.events.set(path, [...words, word])
        }),
    )
}

/** A value a new entry's field types out (a word, a number); any other kind starts from its default once the key is in. */
const typedValue = (shape: Shape) => shape.kind === 'number' || shape.kind === 'string'

/**
 * A map of names to values as VS Code's object-setting table and dshfiles' RecordInput edit one: one row per entry with
 * its key read as code, its value's control and a ×; then a Key and a Value field and Add, which stays off until the key
 * is new and the value typed, so an empty entry is never sent to be refused. Enter in either field adds it.
 */
const recordView = <Msg>(context: FieldContext<Msg>, valueShape: Shape, path: ReadonlyArray<string>, label: string): Control<Msg> => {
  const h = context.h
  const value = getIn(context.root, path)
  const entries = recordEntries(value)
  // A value that may be null (`cli.aliases`' removal marker) is still edited as its text.
  const shape = valueShape.kind === 'nullable' ? valueShape.inner : valueShape
  const keyPath = [...path, '$new', 'key']
  const valuePath = [...path, '$new', 'value']
  const typedKey = (context.draftOf(keyPath) ?? '').trim()
  const typedText = context.draftOf(valuePath) ?? ''
  const typed = typedValue(shape)
  const next = typed ? (typedText.trim() === '' ? Option.none() : parseText(shape, typedText)) : Option.some(defaultFor(shape))
  const fresh = typedKey !== '' && !entries.some(([name]) => name === typedKey)
  const add = fresh && Option.isSome(next) ? context.events.set(path, setIn(value ?? {}, [typedKey], next.value)) : undefined
  const onEnter = ({ key }: { readonly key: string }) => (key === 'Enter' ? add : undefined)
  const newField = (at: ReadonlyArray<string>, placeholder: string, text: string) =>
    h.input
      .attr('type', 'text')
      .class(at === keyPath ? styles.entryKeyField : styles.field)
      .attr('id', context.idOf(at))
      .attr('aria-label', `New ${label} ${placeholder.toLowerCase()}`)
      .attr('placeholder', placeholder)
      .attr('autocomplete', 'off')
      .attr('spellcheck', 'false')
      .value(text)
      .on('input', ({ value: entered }) => context.events.edited(at, entered))
      .on('keydown', onEnter)
  return h.ul
    .class(styles.entries)
    .attr('data-setting-record', context.key)
    .children(
      entries.map(([name]) =>
        h.li
          .key(name)
          .class(styles.entry)
          .children(
            h.span
              .class(styles.entryKey)
              .attr('data-setting-entry-key', `${context.key}/${[...path, name].join('/')}`)
              .attr('data-tip', name)
              .children(name),
            h.div.class(styles.grow).children(control(context, shape, [...path, name], `${label} ${name}`)),
            h.button
              .attr('type', 'button')
              .class(styles.entryRemove)
              .attr('aria-label', `Remove ${name}`)
              .on('click', () => context.events.set(path, removeAt(value, name)))
              .children('×'),
          ),
      ),
      h.li
        .key('$new')
        .class(styles.entry, styles.entryNew)
        .children(
          newField(keyPath, 'Key', context.draftOf(keyPath) ?? ''),
          typed ? newField(valuePath, 'Value', typedText) : h.span.class(styles.grow),
          h.button
            .attr('type', 'button')
            .class(styles.smallButton)
            .attr('data-setting-add', context.key)
            .attr('disabled', add === undefined ? '' : undefined)
            .on('click', () => add)
            .children('Add'),
        ),
    )
}

/** The items of a slot in the order the page draws them unarranged: by rank, a tie by id (`resolveSlot`). */
const byRank = (items: ReadonlyArray<RegionSlotItem>) => items.toSorted((left, right) => (left.rank ?? 0) - (right.rank ?? 0) || (left.id < right.id ? -1 : 1))

/** One id in a region entry, read from a value's list. */
const idsIn = (value: Schema.Json, field: string): ReadonlyArray<string> => {
  const list = getIn(value, [field])
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
}

/** An item's row inside a region: the grip (a mouse drags it, a keyboard moves it with Alt+↑/↓) and one crossing button. */
const regionRow = <Msg>(
  context: FieldContext<Msg>,
  row: {
    readonly places?: string | undefined
    readonly entry: Schema.Json
    readonly peer?: { readonly slot: string; readonly id: string; readonly offered: boolean } | undefined
    readonly entryPath: ReadonlyArray<string>
    readonly shown: ReadonlyArray<string>
    readonly item: SourceItem
    readonly region: { readonly id: string; readonly title: string }
    /** The item is offered hidden (`hiddenByDefault`): the region's `shown` list adds it, and leaving that list hides it. */
    readonly offered: boolean
    /** The plugin that declared the item, by name; absent for an item nobody declares. */
    readonly plugin?: string | undefined
  },
): Control<Msg> => {
  const h = context.h
  const here = row.shown.includes(row.item.id)
  // The list itself is what `events.set` writes: the entry's other lists are kept by `setIn`, which copies them.
  const set = (ids: ReadonlyArray<string>) => context.events.set([...row.entryPath, 'order'], ids)
  const index = row.shown.indexOf(row.item.id)
  const moved = (step: 1 | -1) => {
    const next = row.shown.filter(id => id !== row.item.id)
    next.splice(Math.min(Math.max(index + step, 0), next.length), 0, row.item.id)
    return set(next)
  }
  // Crossing is the one click. The page draws every item its region does not hide, so Hide names the item in `hidden` (or
  // takes one offered hidden out of `shown`) and Add does the reverse, at the end of the order.
  const cross = () => {
    const without = (field: string) => idsIn(row.entry, field).filter(id => id !== row.item.id)
    const hidden = without('hidden')
    const added = without('shown')
    const remaining = removeAt(getIn(row.entry, ['labels']), row.item.id)
    const update = {
      ...Object.fromEntries(recordEntries(row.entry).filter(([key]) => key === 'destinations' || key === 'views')),
      ...(recordEntries(remaining).length ? { labels: remaining } : {}),
      hidden: here && !row.offered ? [...hidden, row.item.id] : hidden,
      shown: !here && row.offered ? [...added, row.item.id] : added,
      order: here ? without('order') : [...row.shown, row.item.id],
    }
    const peer = row.peer
    if (!peer) return context.events.set(row.entryPath, update)
    const path = row.entryPath.slice(0, -1)
    const layout = setIn(getIn(context.root, path), [row.region.id], update)
    const entry = getIn(layout, [peer.slot])
    const field = peer.offered ? 'shown' : 'hidden'
    const ids = idsIn(entry, field).filter(id => id !== peer.id)
    const labels = removeAt(getIn(entry, ['labels']), peer.id)
    const clean = recordEntries(labels).length ? setIn(entry, ['labels'], labels) : removeAt(entry, 'labels')
    return context.events.set(path, setIn(layout, [peer.slot], setIn(clean, [field], here !== peer.offered ? [...ids, peer.id] : ids)))
  }
  return h.li
    .key(row.item.id)
    .class(regionStyles.row)
    .attr('data-region-item', row.item.id)
    .attr('aria-label', here ? `${row.item.label}, ${index + 1} of ${row.shown.length} in ${row.region.title}` : row.item.label)
    .draggable({ [dragType]: row.item.id }, { effectAllowed: 'move' })
    .dropTarget({ accepts: [dragType], dropEffect: 'move' })
    .on('drop', drop => {
      const id = drop.data[dragType]
      if (id === undefined || id === row.item.id || !row.shown.includes(id)) return undefined
      const after = drop.height > 0 && drop.y / drop.height >= 0.5
      const rest = row.shown.filter(each => each !== id)
      const at = rest.indexOf(row.item.id) + (after ? 1 : 0)
      return set([...rest.slice(0, at), id, ...rest.slice(at)])
    })
    .on(
      'keydown',
      key => {
        if (!key.alt || !here) return undefined
        if (key.key === 'ArrowUp' && index > 0) return moved(-1)
        if (key.key === 'ArrowDown' && index < row.shown.length - 1) return moved(1)
        return undefined
      },
      { preventDefault: false },
    )
    .children(
      // The name its plugin declared; the raw id only when the slot never named the item (a plugin that is not loaded).
      h.span
        .class(regionStyles.name)
        .attr('data-region-item-name', row.item.id)
        .children(
          row.item.label,
          row.places
            ? h.span.class(regionStyles.places).children(row.places)
            : row.plugin === undefined || row.plugin === row.item.label
              ? []
              : h.span.class(regionStyles.plugin).children(row.plugin),
        ),
      h.button
        .attr('type', 'button')
        .class(regionStyles.action)
        .attr('data-region-item-action', `${row.item.id}/${here ? 'hide' : 'add'}`)
        .attr('aria-label', `${here ? 'Hide' : 'Show'} ${row.item.label} ${here ? 'from' : 'in'} ${row.region.title}`)
        .on('click', cross)
        .children(here ? 'Hide' : 'Show'),
    )
}

/**
 * A record of regions (`web.regions`) as the operating systems' quick-settings editor shows one: a card per region, the
 * region's name as its title and its id as a caption, the items its slot fills split into Shown and Available under the
 * names their plugins declared, each with the one button that crosses. Borrowed from iOS Control Center (Included /
 * More Controls) and VS Code's status bar menu. An id the region names that the slot no longer lists keeps its row, so a
 * plugin turned off loses no preference. A region has a card once something is saved for it, or from the start when it
 * declares the shell's own items (`items`), which no plugin's declaration names.
 */
const regionCards = <Msg>(context: FieldContext<Msg>, shape: Extract<Shape, { readonly kind: 'record' }>, path: ReadonlyArray<string>): Control<Msg> => {
  const h = context.h
  const value = getIn(context.root, path)
  const regions: NonNullable<typeof shape.regions> = shape.regions ?? new Map()
  const saved = recordEntries(value).filter(([regionId, entry]) => regions.has(regionId) || idsIn(entry, 'hidden').length > 0)
  const untouched = [...regions].filter(([id, region]) => region.items !== undefined && !saved.some(([regionId]) => regionId === id))
  const entries: ReadonlyArray<readonly [string, Schema.Json]> = [...saved, ...untouched.map(([id]) => [id, {}] as const)]
  // The first placement represents both when the two declarations agree and both are hidden.
  const represented = new Map<string, Set<string>>()
  return h.ul
    .class(regionStyles.cards)
    .attr('data-setting-regions', context.key)
    .children(
      ...entries.map(([regionId, entry]) => {
        const region = regions.get(regionId) ?? { title: regionId, slot: regionId }
        // The items the registry holds for this region's slot, under the names their plugins declare; an item nobody
        // declares (a plugin turned off) reads by its id, the generic fallback.
        const held: ReadonlyArray<RegionSlotItem> = byRank([...(region.items ?? []), ...(context.slotItemsOf?.(region.slot) ?? [])])
        const known: ReadonlyArray<SourceItem> = held.map(item => ({ id: item.id, label: item.title }))
        const pluginOf = new Map(held.flatMap(item => (item.plugin === undefined ? [] : [[item.id, item.plugin] as const])))
        const offered = new Set(held.filter(item => item.hiddenByDefault === true).map(item => item.id))
        const order = idsIn(entry, 'order')
        const hidden = idsIn(entry, 'hidden')
        const added = idsIn(entry, 'shown')
        // What the page draws: every item not hidden, one offered hidden only once `shown` adds it, the ordered ones first.
        const drawn = (id: string) => !hidden.includes(id) && (!offered.has(id) || added.includes(id))
        const shown = [...new Set([...order, ...known.map(item => item.id), ...added])].filter(drawn)
        const named = new Map(known.map(item => [item.id, item] as const))
        const item = (id: string): SourceItem => named.get(id) ?? { id, label: id }
        const all = [...new Set([...shown, ...known.map(known => known.id), ...order, ...hidden])].map(item)
        const entryPath = [...path, regionId]
        const id = { id: regionId, title: region.title }
        const zone = (name: 'available' | 'shown', ids: ReadonlyArray<string>) =>
          h.div
            .class(regionStyles.zone)
            .attr('data-region-zone', name)
            .children(
              h.p.class(regionStyles.zoneLabel).children(name === 'shown' ? `Shown (${ids.length})` : 'Hidden items'),
              ids.length === 0
                ? h.p.class(regionStyles.missing).children(name === 'shown' ? 'Nothing shown' : 'Everything shown')
                : h.ul.class(regionStyles.list).children(
                    ...ids.map(one => {
                      const plugin = pluginOf.get(one)
                      const peer = held.find(part => part.id === one)?.hideable?.peer
                      const other =
                        peer &&
                        [...(regions.get(peer.slot)?.items ?? []), ...(context.slotItemsOf?.(peer.slot) ?? [])].find(
                          part => part.id === peer.id && part.plugin === plugin && part.hideable?.peer?.slot === regionId && part.hideable.peer.id === one,
                        )
                      const paired = peer && other && name === 'available' && idsIn(getIn(value, [peer.slot]), 'hidden').includes(peer.id)
                      if (peer && paired) {
                        const seen = represented.get(peer.slot) ?? new Set<string>()
                        seen.add(peer.id)
                        represented.set(peer.slot, seen)
                      }
                      const saved = getIn(entry, ['labels', one])
                      return regionRow(context, {
                        places: paired && peer ? [region.title, regions.get(peer.slot)?.title ?? peer.slot].join(' · ') : undefined,
                        peer: peer && other ? { ...peer, offered: other.hiddenByDefault === true } : undefined,
                        entry,
                        entryPath,
                        shown,
                        item: name === 'available' && typeof saved === 'string' ? { id: one, label: saved } : item(one),
                        region: id,
                        offered: offered.has(one),
                        plugin: plugin === undefined ? undefined : context.pluginNameOf?.(plugin),
                      })
                    }),
                  ),
            )
        const available = all.map(one => one.id).filter(one => !shown.includes(one) && !represented.get(regionId)?.has(one))
        return h.li
          .key(regionId)
          .class(regionStyles.card)
          .attr('data-region-card', regionId)
          .children(
            // The region's own name only: its setting key is what a person never needs to read (council rounds 1 and 2).
            h.div.class(regionStyles.cardHead).children(h.h4.class(regionStyles.title).attr('data-tip', regionId).children(region.title)),
            zone('shown', shown),
            available.length === 0 && represented.has(regionId) ? [] : zone('available', available),
          )
      }),
    )
}

const objectFieldsOf = (shape: Shape) => (shape.kind === 'object' ? shape.fields : [])

/** What names an item in its row and its Remove: its first filled text (a `secret:` reference without the prefix), else `fallback`. */
const itemTitle = (shape: ObjectShape, value: Schema.Json): { readonly field: string; readonly text: string } | undefined => {
  for (const field of shape.fields) {
    const inner = getIn(value, [field.name])
    if (field.shape.kind === 'string' && typeof inner === 'string' && inner.trim() !== '') return { field: field.name, text: inner.replace(/^secret:/u, '') }
  }
  return undefined
}

/** The rest of an item in one line, nested groups included: `local · Human`. */
const itemSummary = (fields: ReadonlyArray<ObjectField>, value: Schema.Json, skip?: string): ReadonlyArray<string> =>
  fields.flatMap(field => {
    if (field.name === skip) return []
    const inner = getIn(value, [field.name])
    if (inner === null) return []
    if (field.shape.kind === 'object') return itemSummary(objectFieldsOf(field.shape), inner)
    if (field.shape.kind === 'enum') return [optionLabel(field.shape, inner)]
    if (Array.isArray(inner)) return inner.length === 0 ? [] : [inner.map(display).join(', ')]
    const text = typeof inner === 'object' ? '' : display(inner)
    return text === '' ? [] : [text]
  })

/**
 * A list of objects (`server.tokens`) as VS Code's object-setting table, Linear's and GitHub's settings lists show one: a
 * row per item, named by its first text and summed up in one line, opened in place to edit its fields, a nested group's
 * fields drawn under its name without a box of their own. Add appends an item from its defaults, which opens.
 */
const objectList = <Msg>(
  context: FieldContext<Msg>,
  shape: ObjectShape,
  path: ReadonlyArray<string>,
  label: string,
  items: ReadonlyArray<Schema.Json>,
): Control<Msg> => {
  const h = context.h
  const value = getIn(context.root, path)
  return h.div
    .class(styles.nullable)
    .attr('data-setting-list', context.key)
    .children(
      items.length === 0
        ? h.p.class(styles.empty).children('None')
        : h.ul.class(styles.entries).children(
            items.map((item, index) => {
              const at = [...path, String(index)]
              const marker = `${context.key}/${at.join('/')}`
              const title = itemTitle(shape, item)
              const name = title?.text ?? `${settingLabel(context.key.split('.').pop() ?? label)} ${index + 1}`
              const summary = itemSummary(shape.fields, item, title?.field).join(' · ')
              return h.li
                .key(String(index))
                .class(styles.entry, styles.entryItem)
                .children(
                  h.details
                    .class(styles.objectItem)
                    .attr('data-setting-item', marker)
                    .attr('open', (title === undefined && summary === '') || context.invalid ? '' : undefined)
                    .children(
                      h.summary
                        .class(styles.overrideHead)
                        .children(
                          h.span.class(styles.overrideChevron).attr('aria-hidden', 'true'),
                          h.span.class(styles.subName).attr('data-setting-item-title', marker).children(name),
                          h.span.class(styles.overrideSummary).attr('data-setting-item-summary', marker).children(summary),
                        ),
                      h.div.class(styles.overrideBody).children(objectView(context, shape, at, `${label} ${name}`)),
                    ),
                  h.button
                    .attr('type', 'button')
                    .class(styles.entryRemove)
                    .attr('aria-label', `Remove ${name}`)
                    .on('click', () => context.events.set(path, removeAt(value, String(index))))
                    .children('×'),
                )
            }),
          ),
      h.button
        .attr('type', 'button')
        .class(styles.smallButton, styles.addButton)
        .attr('data-setting-add', context.key)
        .on('click', () => context.events.set(path, [...items, defaultFor(shape)]))
        .children('Add'),
    )
}

const dragType = 'application/x-notrecode-setting-pick'

const textsOf = (value: Schema.Json): ReadonlyArray<string> => listEntries(value).flatMap(item => (typeof item === 'string' ? [item] : []))

/** `ids` with `id` moved to `index` (clamped): what a drag, a move button or Alt+arrow asks for. */
const moved = (ids: ReadonlyArray<string>, id: string, index: number): ReadonlyArray<string> => {
  const rest = ids.filter(each => each !== id)
  const at = Math.min(Math.max(index, 0), rest.length)
  return [...rest.slice(0, at), id, ...rest.slice(at)]
}

/**
 * One row of a list of known ids: the grip a mouse drags (Linear's, Notion's), its name with the id beside it when they
 * differ, the row's own toggles, then Move up / Move down for a keyboard (Alt+↑/↓ on the row) and a finger.
 */
const pickRow = <Msg>(
  context: FieldContext<Msg>,
  row: {
    readonly item: SourceItem
    readonly ids: ReadonlyArray<string>
    readonly reorder: (ids: ReadonlyArray<string>) => Msg
    readonly label: string
    readonly flags?: ReadonlyArray<{ readonly name: string; readonly on: boolean; readonly toggle: Msg }>
    readonly remove?: Msg
  },
): Control<Msg> => {
  const h = context.h
  const index = row.ids.indexOf(row.item.id)
  const move = (step: 1 | -1) => row.reorder(moved(row.ids, row.item.id, index + step))
  return h.li
    .key(row.item.id)
    .class(styles.pick)
    .attr('tabindex', '0')
    .attr('data-setting-pick', row.item.id)
    .attr('aria-label', `${row.item.label}, ${index + 1} of ${row.ids.length}`)
    .attr('data-flag-hidden', String(row.flags?.some(flag => flag.name === 'hidden' && flag.on) === true))
    .draggable({ [dragType]: row.item.id }, { effectAllowed: 'move' })
    .dropTarget({ accepts: [dragType], dropEffect: 'move' })
    .on('drop', drop => {
      const id = drop.data[dragType]
      if (id === undefined || id === row.item.id) return undefined
      const after = drop.height > 0 && drop.y / drop.height >= 0.5
      const target = row.ids.filter(each => each !== id).indexOf(row.item.id) + (after ? 1 : 0)
      return row.reorder(moved(row.ids, id, target))
    })
    .on(
      'keydown',
      key => {
        if (!key.alt) return undefined
        if (key.key === 'ArrowUp' && index > 0) return move(-1)
        if (key.key === 'ArrowDown' && index < row.ids.length - 1) return move(1)
        return undefined
      },
      { preventDefault: false },
    )
    .children(
      h.span.class(gripGlyph, styles.pickGrip).attr('aria-hidden', 'true'),
      h.span
        .class(styles.pickName)
        .attr('data-pick-name', row.item.id)
        .children(row.item.label, row.item.label === row.item.id ? [] : h.span.class(styles.pickId).children(row.item.id)),
      (row.flags ?? []).map(flag =>
        h.button
          .key(flag.name)
          .attr('type', 'button')
          .class(styles.pickFlag)
          .attr('aria-pressed', String(flag.on))
          .attr('data-pick-flag', `${row.item.id}/${flag.name}`)
          .attr('aria-label', `${settingLabel(flag.name)} ${row.item.label}`)
          .on('click', () => flag.toggle)
          .children(settingLabel(flag.name)),
      ),
      h.button
        .attr('type', 'button')
        .class(styles.pickMove)
        .attr('aria-label', `Move ${row.item.label} up`)
        .attr('data-pick-up', row.item.id)
        .attr('disabled', index <= 0 ? '' : undefined)
        .on('click', () => move(-1))
        .children('↑'),
      h.button
        .attr('type', 'button')
        .class(styles.pickMove)
        .attr('aria-label', `Move ${row.item.label} down`)
        .attr('data-pick-down', row.item.id)
        .attr('disabled', index >= row.ids.length - 1 ? '' : undefined)
        .on('click', () => move(1))
        .children('↓'),
      row.remove === undefined
        ? []
        : h.button
            .attr('type', 'button')
            .class(styles.tokenRemove)
            .attr('aria-label', `Remove ${row.item.label}`)
            .on('click', () => row.remove)
            .children('×'),
    )
}

/**
 * An object whose `order` and `flags` lists name ids of a declared source (the status bar's chips): every known id as a
 * row, in the person's order then the source's, with a toggle per flag (Pinned, Hidden), dragged or moved into order.
 * Its other fields (Short names) follow as usual. An id the value names that the source no longer lists keeps its row.
 */
const sourceTable = <Msg>(
  context: FieldContext<Msg>,
  shape: Extract<Shape, { readonly kind: 'object' }>,
  source: SettingSource,
  known: ReadonlyArray<SourceItem>,
  path: ReadonlyArray<string>,
  label: string,
): Control<Msg> => {
  const h = context.h
  const value = getIn(context.root, path)
  const orderField = source.order
  const flags = source.flags ?? []
  const ordered = orderField === undefined ? [] : textsOf(getIn(value, [orderField]))
  const named = new Map(known.map(item => [item.id, item] as const))
  const flagged = flags.flatMap(flag => textsOf(getIn(value, [flag])))
  const ids = [...new Set([...ordered, ...known.map(item => item.id), ...flagged])]
  const items = ids.map(id => named.get(id) ?? { id, label: id })
  const rest = shape.fields.filter(field => field.name !== orderField && !flags.includes(field.name))
  return h.div
    .class(styles.nullable)
    .attr('data-setting-source', context.key)
    .children(
      items.length === 0
        ? h.p.class(styles.empty).children('None yet')
        : h.ul
            .class(styles.picks)
            .attr('aria-label', label)
            .children(
              items.map(item =>
                pickRow(context, {
                  item,
                  ids,
                  label,
                  reorder: next => context.events.set(orderField === undefined ? path : [...path, orderField], [...next]),
                  flags: flags.map(flag => {
                    const on = textsOf(getIn(value, [flag])).includes(item.id)
                    const list = textsOf(getIn(value, [flag]))
                    return {
                      name: flag,
                      on,
                      toggle: context.events.set([...path, flag], on ? list.filter(id => id !== item.id) : [...list, item.id]),
                    }
                  }),
                }),
              ),
            ),
      rest.length === 0 ? [] : objectView(context, { kind: 'object', fields: rest }, path, label),
    )
}

/**
 * A list whose source names what it lists (the tool surface's core and flat clients, `budgets.operations`): the chosen
 * words as chips in their order, then every word the installation knows, one click each, under the name its own
 * declaration gives it. A word the list already holds that the source does not list stays a chip. A source that could
 * not be read keeps a plain token list, never a dead picker.
 */
const sourceList = <Msg>(
  context: FieldContext<Msg>,
  path: ReadonlyArray<string>,
  label: string,
  items: ReadonlyArray<Schema.Json>,
  known: ReadonlyArray<SourceItem> | undefined,
  source: SettingSource,
): Control<Msg> => {
  const h = context.h
  const ids = items.flatMap(item => (typeof item === 'string' ? [item] : []))
  if (known === undefined)
    return h.div
      .class(toolPickerStyles.wrap)
      .attr('data-setting-list', context.key)
      .attr('data-setting-unread', context.key)
      .children(
        h.ul.class(toolPickerStyles.chips).children(...ids.map(id => h.li.key(id).class(toolPickerStyles.chip).children(id))),
        h.p
          .class(toolPickerStyles.empty)
          .children(ids.length === 0 ? 'Reading the known values…' : 'Add or remove words with the CLI: the known values could not be read.'),
        h.button
          .attr('type', 'button')
          .attr('data-setting-add', context.key)
          .class(toolPickerStyles.pick)
          .on('click', () => context.events.set(path, []))
          .children('Clear'),
      )
  const named = new Map(known.map(item => [item.id, item] as const))
  const left = known.filter(item => !ids.includes(item.id))
  return h.div
    .class(toolPickerStyles.wrap)
    .attr('data-setting-list', context.key)
    .attr('data-setting-source', context.key)
    .attr('data-setting-source-operation', source.operation)
    .children(
      ids.length === 0
        ? h.p.class(toolPickerStyles.empty).children(`None: every ${label.toLowerCase()} the installation knows is available below.`)
        : h.ul
            .class(toolPickerStyles.chips)
            .attr('aria-label', label)
            .children(
              ...ids.map(id =>
                h.li
                  .key(id)
                  .class(toolPickerStyles.chip)
                  .attr('data-setting-pick', id)
                  .children(
                    // The name the declaration gives it (`threads.list` → its title); the id when nobody named it.
                    // One rule names a tool everywhere: its exposure's title, else its description's first sentence.
                    h.span.class(toolPickerStyles.chipName).children(named.get(id)?.label === undefined ? TextKit.toolName(id) : (named.get(id)?.label ?? id)),
                    named.get(id)?.label === undefined || named.get(id)?.label === id
                      ? []
                      : h.span.class(classes(toolPickerStyles.pattern, toolPickerStyles.current)).children(id),
                    h.button
                      .attr('type', 'button')
                      .class(toolPickerStyles.remove)
                      .attr('aria-label', `Remove ${id}`)
                      .on('click', () =>
                        context.events.set(
                          path,
                          ids.filter(each => each !== id),
                        ),
                      )
                      .children('×'),
                  ),
              ),
            ),
      // The values nobody picked yet, folded to one counted line: a registry of hundreds is no wall to scroll (VS Code
      // puts an array setting's Add button down here, its items already in a list a person opens). Once a search narrows
      // this setting, its rows are the reason it is listed, so the choices open.
      left.length === 0
        ? []
        : h.details
            .class(toolPickerStyles.choices)
            .attr('data-setting-choices', context.key)
            .attr('open', context.searching === true ? '' : undefined)
            .children(
              h.summary.class(toolPickerStyles.choicesSummary).children(`Add… ${left.length} to choose from`),
              h.ul
                .class(toolPickerStyles.rest)
                .attr('aria-label', `Add to ${label}`)
                .children(
                  ...left.map(item =>
                    h.li.key(item.id).children(
                      h.button
                        .attr('type', 'button')
                        .attr('data-setting-offer', item.id)
                        .class(classes(toolPickerStyles.pick, toolPickerStyles.pickStacked))
                        .on('click', () => context.events.set(path, [...ids, item.id]))
                        .children(
                          h.span.children(TextKit.toolName(item.label)),
                          item.label === item.id ? [] : h.span.class(toolPickerStyles.pickId).children(item.id),
                        ),
                    ),
                  ),
                ),
            ),
    )
}

type ObjectShape = Extract<Shape, { readonly kind: 'object' }>
type ObjectField = ObjectShape['fields'][number]

/** A field's name for a person: its declared title, else the settings' own label of its key. */
const fieldTitle = (field: ObjectField) => (field.title === '' ? settingLabel(field.name) : field.title)

/** An optional group of fields (a per-kind override): folded to one line while set, offered by Add override while unset. */
const isOverride = (field: ObjectField): field is ObjectField & { readonly shape: ObjectShape } =>
  !field.required && field.shape.kind === 'object' && field.shape.source === undefined

/** What an override changes, in one line: `Binary /opt/claude · Args --fast --quiet`. */
const overrideSummary = (shape: ObjectShape, value: Schema.Json): string => {
  const parts = shape.fields.flatMap(field => {
    const inner = getIn(value, [field.name])
    if (inner === null) return []
    const name = fieldTitle(field)
    if (Array.isArray(inner)) return inner.length === 0 ? [] : [`${name} ${inner.map(display).join(' ')}`]
    const text = typeof inner === 'object' ? '…' : display(inner)
    return text === '' ? [] : [`${name} ${text}`]
  })
  return parts.length === 0 ? 'Nothing set yet' : parts.join(' · ')
}

/** The accent dot a value that differs from its default carries (VS Code's settings editor marks a modified row). */
const modifiedDot = <Msg>(h: Html.H<Msg>) => h.span.class(styles.modifiedDot).attr('data-modified-dot', '').attr('aria-label', 'Modified')

/**
 * The overrides of an object, folded to one line until opened (VS Code's settings editor lists an object setting's items
 * under its name, Raycast's preferences a row per field): how many kinds are overridden, with a Modified dot while any
 * is. Opened, each kind set is one folded line, its name, what it changes, the layer it comes from and its Reset; opened
 * again, its fields, the unset ones showing their default as a placeholder. A new, empty one opens. The kinds nobody
 * overrides draw no box: one Add override picks among them (VS Code's Add Item). On a phone a kind opens as a sheet.
 */
const overridesView = <Msg>(
  context: FieldContext<Msg>,
  fields: ReadonlyArray<ObjectField & { readonly shape: ObjectShape }>,
  path: ReadonlyArray<string>,
  label: string,
): ReadonlyArray<Control<Msg>> => {
  const h = context.h
  if (fields.length === 0) return []
  const set = fields.filter(field => getIn(context.root, [...path, field.name]) !== null)
  const unset = fields.filter(field => !set.includes(field))
  const marker = `${context.key}${path.length === 0 ? '' : `/${path.join('/')}`}`
  const kinds = set.map(field => {
    const at = [...path, field.name]
    const value = getIn(context.root, at)
    const kind = `${context.key}/${at.join('/')}`
    const empty = overrideSummary(field.shape, value) === 'Nothing set yet'
    const layer = context.layerOf?.(at)
    return h.div
      .key(field.name)
      .class(styles.overrideRow)
      .children(
        h.details
          .class(styles.override)
          .attr('data-setting-override', kind)
          .attr('open', empty || context.invalid ? '' : undefined)
          .children(
            h.summary
              .class(styles.overrideHead)
              .attr('data-tip', field.name)
              .children(
                h.span.class(styles.overrideChevron).attr('aria-hidden', 'true'),
                modifiedDot(h),
                h.span.class(styles.subName).children(fieldTitle(field)),
                h.span.class(styles.overrideSummary).attr('data-setting-override-summary', kind).children(overrideSummary(field.shape, value)),
                layer !== undefined && h.span.class(styles.overrideLayer).attr('data-setting-override-layer', kind).children(layer),
              ),
            h.div.class(styles.overrideBody).children(objectView(context, field.shape, at, `${label} ${field.name}`)),
          ),
        h.button
          .attr('type', 'button')
          .class(styles.smallButton)
          .attr('aria-label', `Reset the ${fieldTitle(field)} override`)
          .on('click', () => context.events.unset(at))
          .children('Reset'),
      )
  })
  return [
    h.details
      .key('$overrides')
      .class(styles.overrides)
      .attr('data-setting-overrides', marker)
      .attr('open', context.invalid ? '' : undefined)
      .children(
        h.summary
          .class(styles.overrideHead)
          .attr('data-setting-overrides-summary', marker)
          .children(
            h.span.class(styles.overrideChevron).attr('aria-hidden', 'true'),
            set.length !== 0 && modifiedDot(h),
            h.span.class(styles.overridesCount).children(`${set.length} of ${fields.length} ${fields.length === 1 ? 'kind' : 'kinds'} overridden`),
          ),
        h.div.class(styles.overridesBody).children(
          ...kinds,
          unset.length !== 0 &&
            h.div.class(styles.pickAdd).children(
              SelectField(h, {
                key: context.idOf([...path, '$add']),
                props: {
                  id: context.idOf([...path, '$add']),
                  label: `Add a ${label} override`,
                  value: '',
                  placeholder: 'Add override…',
                  wide: true,
                  options: unset.map(field => ({ value: field.name, label: fieldTitle(field) })),
                },
                onEmit: event => {
                  const field = unset.find(entry => entry.name === event.value)
                  return field === undefined ? undefined : context.events.set([...path, field.name], defaultFor(field.shape))
                },
              }),
            ),
        ),
      ),
  ]
}

/**
 * A struct's fields, each with its name, its description and its own control; `omit` leaves out the field a union uses as
 * its tag. A group nested in a group (a token's participant) is not boxed again: its fields sit under its name.
 */
const objectView = <Msg>(
  context: FieldContext<Msg>,
  shape: ObjectShape,
  path: ReadonlyArray<string>,
  label: string,
  omit?: string,
  boxed = true,
): Control<Msg> => {
  const h = context.h
  const overrides = shape.fields.filter(isOverride)
  return (boxed ? h.fieldset.class(styles.group) : h.div.class(styles.subgroup)).attr('data-setting-group', context.key).children(
    shape.fields.flatMap(field => {
      if (field.name === omit || isOverride(field)) return []
      return [
        h.div
          .key(field.name)
          .class(styles.subfield)
          .attr('data-wide', String(isWide(field.shape)))
          .children(
            // A person reads the field's name; its key stays in the tooltip, as a whole setting's does.
            h.label
              .class(styles.subLabel)
              .attr('for', context.idOf([...path, field.name]))
              .attr('data-tip', field.name)
              .children(
                h.span.class(styles.subName).children(fieldTitle(field)),
                field.description === ''
                  ? []
                  : h.span
                      .class(styles.subDescription)
                      .attr('data-setting-description', `${context.key}/${[...path, field.name].join('/')}`)
                      .children(...descriptionNodes(h, field.description)),
              ),
            field.shape.kind === 'object' && field.shape.source === undefined
              ? objectView(context, field.shape, [...path, field.name], `${label} ${field.name}`, undefined, false)
              : control(context, field.shape, [...path, field.name], `${label} ${field.name}`, !field.required, field.default),
          ),
      ]
    }),
    overridesView(context, overrides, path, label),
  )
}

/** The control for one value, from its shape; `root` is the whole value the form shows and `path` where that value sits in it. */
export const shapeControl = <Msg>(options: {
  readonly h: Html.H<Msg>
  readonly shape: Shape
  readonly root: Schema.Json
  readonly path?: ReadonlyArray<string>
  readonly key: string
  readonly label: string
  readonly unit?: string | undefined
  readonly invalid: boolean
  readonly optional?: boolean
  readonly idOf: (path: ReadonlyArray<string>) => string
  readonly draftOf: (path: ReadonlyArray<string>) => string | undefined
  readonly placeholderOf?: ((path: ReadonlyArray<string>) => string | undefined) | undefined
  readonly sourceOf?: ((source: SettingSource) => ReadonlyArray<SourceItem> | undefined) | undefined
  readonly slotItemsOf?: ((slot: string) => ReadonlyArray<RegionSlotItem> | undefined) | undefined
  readonly pluginNameOf?: ((plugin: string) => string) | undefined
  readonly unsetLabel?: string | undefined
  readonly layerOf?: ((path: ReadonlyArray<string>) => string | undefined) | undefined
  readonly searching?: boolean | undefined
  readonly events: FieldEvents<Msg>
}): Control<Msg> =>
  control(
    {
      h: options.h,
      key: options.key,
      root: options.root,
      unit: options.unit,
      invalid: options.invalid,
      idOf: options.idOf,
      draftOf: options.draftOf,
      placeholderOf: options.placeholderOf,
      sourceOf: options.sourceOf,
      slotItemsOf: options.slotItemsOf,
      pluginNameOf: options.pluginNameOf,
      unsetLabel: options.unsetLabel,
      layerOf: options.layerOf,
      searching: options.searching,
      events: options.events,
    },
    options.shape,
    options.path ?? [],
    options.label,
    options.optional ?? false,
  )

/**
 * A `secret:ALIAS` reference as a plain box behind its `secret:` prefix, for a field whose format no plugin draws: the
 * alias is typed, and stored as the reference the Schema takes. The secrets plugin's control replaces it when it is on.
 */
const secretField = <Msg>(context: FieldContext<Msg>, path: ReadonlyArray<string>, label: string, value: Schema.Json): Control<Msg> => {
  const h = context.h
  const text = typeof value === 'string' ? value : ''
  return h.div.class(styles.secret).children(
    h.span.class(styles.secretPrefix).attr('aria-hidden', 'true').children('secret:'),
    h.input
      .attr('type', 'text')
      .class(styles.secretInput)
      .attr('placeholder', 'ALIAS')
      .attr('autocomplete', 'off')
      .attr('spellcheck', 'false')
      .attr('id', context.idOf(path))
      .attr('aria-label', `${label} (secret reference)`)
      .attr('aria-invalid', String(context.invalid))
      .value(context.draftOf(path) ?? text.replace(/^secret:/u, ''))
      .on('input', ({ value: alias }) => context.events.edited(path, alias))
      .on('change', ({ value: alias }) => context.events.committed(path, alias.trim() === '' ? '' : `secret:${alias.trim().replace(/^secret:/u, '')}`)),
  )
}

export { fieldId }
