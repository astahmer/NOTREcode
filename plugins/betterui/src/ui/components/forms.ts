import { Record } from 'effect'
import { formatNumber, isBinding, isComponent, isOptions, isRecord, list, number, text, unbind } from '../../lang/coerce.ts'
import type { BindingValue, ComponentValue, Json, Value } from '../../lang/types.ts'

/**
 * Field rules, validation and the form wiring the input components share, ported from `rune-betterui`
 * `components.js` (`peelOpts`, `valOpts`, `parseStrictNumber`, `validateValue`, the form stack; MIT).
 *
 * Upstream fields register themselves in a mutable form stack while they draw, so a `Submit` can re-check its siblings
 * when pressed. A renderer here is pure, so a `Form` (or a `Wizard` step) rewrites its own subtree as data before
 * drawing it: every field below it gets a {@link FieldMark} as an extra last argument (its scope and its id, so its
 * unbound draft lives under a key the form can read), and every `Submit` gets a {@link SubmitMark} with the validity the
 * form computed from those fields. Nested forms and wizards keep their own scope.
 */

/** The validation options a field takes in its trailing map (`{required: true, type: "email", min: 1}`). */
export interface Rules {
  readonly required: boolean
  readonly type: string | null
  readonly min: Value | undefined
  readonly max: Value | undefined
  readonly minLen: number | undefined
  readonly maxLen: number | undefined
}

const FIELD_MARK = '__betteruiField'
const SUBMIT_MARK = '__betteruiSubmit'

/** What a `Form` or `Wizard` tells a field below it: the scope whose submit attempt shows its error, and its id. */
export interface FieldMark {
  readonly scope: string
  readonly id: string
}

/** What a `Form` tells its `Submit`: whether any field is invalid, whether a required one is, and the form's scope. */
export interface SubmitMark {
  readonly scope: string
  readonly any: boolean
  readonly required: boolean
}

/** The components a form checks: upstream registers these (with rules) in every enclosing form. */
const FIELD_NAMES = new Set(['Input', 'TextField', 'TextArea', 'Select', 'Stepper', 'MultiSelect'])
const SCOPE_NAMES = new Set(['Form', 'Wizard'])

/** A list value, typed as one (`Array.isArray` alone narrows a `Value` to `any[]`). */
const isList = (value: Value | undefined): value is ReadonlyArray<Value> => Array.isArray(value)

/** Arguments with a form's mark split off, when there was one. */
interface Marked<Mark> {
  readonly args: ReadonlyArray<Value>
  readonly mark: Mark | null
}

// ---------------------------------------------------------------- arguments

/** A trailing plain map is the options bag (required/type/min/max/minLen/maxLen, multi, …). */
const peelOpts = (args: ReadonlyArray<Value>): { readonly args: ReadonlyArray<Value>; readonly opts: { readonly [key: string]: Value } | null } => {
  const last = args[args.length - 1]
  return args.length > 0 && isOptions(last) ? { args: args.slice(0, -1), opts: last } : { args, opts: null }
}

/** The mark under `key` when `value` is a map holding only it, else `null`. */
const markOf = (value: Value | undefined, key: string) => {
  if (!isOptions(value) || Object.keys(value).length !== 1) return null
  const raw = value[key]
  return isRecord(raw) ? raw : null
}

/** Splits off the mark a form appended, before a field reads its own options. */
const peelFieldMark = (args: ReadonlyArray<Value>): Marked<FieldMark> => {
  const raw = markOf(args[args.length - 1], FIELD_MARK)
  if (raw === null) return { args, mark: null }
  return { args: args.slice(0, -1), mark: { scope: text(raw['scope']), id: text(raw['id']) } }
}

const peelSubmitMark = (args: ReadonlyArray<Value>): Marked<SubmitMark> => {
  const raw = markOf(args[args.length - 1], SUBMIT_MARK)
  if (raw === null) return { args, mark: null }
  return { args: args.slice(0, -1), mark: { scope: text(raw['scope']), any: raw['any'] === true, required: raw['required'] === true } }
}

/** `valOpts`: the rules in an options map, `null` without one. */
const rulesOf = (raw: { readonly [key: string]: Value } | null): Rules | null => {
  if (raw === null) return null
  const required = raw['required']
  const type = text(raw['type']).toLowerCase()
  const len = (value: Value | undefined): number | undefined => (value === undefined || value === null ? undefined : number(value))
  return {
    required: required === true || required === 'true' || required === 1,
    type: type === '' ? null : type,
    min: raw['min'],
    max: raw['max'],
    minLen: len(raw['minLen']),
    maxLen: len(raw['maxLen']),
  }
}

const present = (value: Value | undefined): boolean => value !== undefined && value !== null

const hasRules = (rules: Rules | null): rules is Rules =>
  rules !== null &&
  (rules.required || rules.type !== null || present(rules.min) || present(rules.max) || rules.minLen !== undefined || rules.maxLen !== undefined)

// ---------------------------------------------------------------- validation

/**
 * A strict number for validation, with the locale rule of `number()`: the last of `.` and `,` is the decimal separator;
 * a lone comma is decimal unless it groups thousands (`1,240` → 1240). `NaN` when the text is not a number.
 */
const parseStrictNumber = (value: Value | undefined): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN
  let s = text(value)
    .trim()
    .replace(/[\s$€£%]/gu, '')
  if (s === '' || !/^[+-]?[\d.,]+$/u.test(s)) return Number.NaN
  const hasDot = s.includes('.')
  const hasComma = s.includes(',')
  if (hasDot && hasComma) s = s.lastIndexOf('.') > s.lastIndexOf(',') ? s.replace(/,/gu, '') : s.replace(/\./gu, '').replace(/,/gu, '.')
  else if (hasComma) s = /^[+-]?\d{1,3}(,\d{3})+$/u.test(s) ? s.replace(/,/gu, '') : s.replace(/,/gu, '.')
  const n = Number(s)
  return Number.isFinite(n) ? n : Number.NaN
}

/** `HH:MM` as minutes since midnight, `NaN` otherwise. */
const hhmmMinutes = (value: Value | undefined): number => {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(text(value).trim())
  return match === null ? Number.NaN : Number(match[1]) * 60 + Number(match[2])
}

const messages = {
  required: 'This field is required.',
  email: 'Enter a valid email.',
  url: 'Enter a valid URL.',
  number: 'Enter a valid number.',
  hhmm: 'Use the HH:MM format.',
  minLen: (n: number) => `At least ${formatNumber(n)} characters.`,
  maxLen: (n: number) => `At most ${formatNumber(n)} characters.`,
  min: (n: string) => `At least ${n}.`,
  max: (n: string) => `At most ${n}.`,
  minPick: (n: number) => (n === 1 ? 'Choose at least 1 option.' : `Choose at least ${String(n)} options.`),
} as const

/** `validateValue`: the first rule the value breaks, as the message under the field; `''` when it passes. */
const validateValue = (raw: Value | undefined, rules: Rules | null): string => {
  if (rules === null) return ''
  const s = raw === undefined || raw === null ? '' : text(raw)
  const trimmed = s.trim()
  if (rules.required && trimmed === '') return messages.required
  if (trimmed === '') return ''
  const type = rules.type ?? ''
  if (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(trimmed)) return messages.email
  if (type === 'url' && (/\s/u.test(trimmed) || !(/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) || /^[\w-]+(\.[\w-]+)+([/?#]\S*)?$/u.test(trimmed))))
    return messages.url
  if (type === 'number' && !Number.isFinite(parseStrictNumber(trimmed))) return messages.number
  if (type === 'hhmm' && !/^([01]?\d|2[0-3]):[0-5]\d$/u.test(trimmed)) return messages.hhmm
  const length = type === 'password' ? s.length : trimmed.length
  if (rules.minLen !== undefined && length < rules.minLen) return messages.minLen(rules.minLen)
  if (rules.maxLen !== undefined && length > rules.maxLen) return messages.maxLen(rules.maxLen)
  const hasMin = present(rules.min)
  const hasMax = present(rules.max)
  if (!hasMin && !hasMax) return ''
  const bounds = (read: (bound: Value | undefined) => number) => ({ lo: hasMin ? read(rules.min) : Number.NaN, hi: hasMax ? read(rules.max) : Number.NaN })
  let numeric: { readonly value: number; readonly lo: number; readonly hi: number } | null = null
  if (type === 'number') numeric = { value: parseStrictNumber(trimmed), ...bounds(parseStrictNumber) }
  else if (type === 'hhmm') numeric = { value: hhmmMinutes(trimmed), ...bounds(bound => (typeof bound === 'number' ? bound : hhmmMinutes(bound))) }
  else if (typeof rules.min === 'number' || typeof rules.max === 'number') numeric = { value: parseStrictNumber(trimmed), ...bounds(parseStrictNumber) }
  if (numeric !== null) {
    if (Number.isFinite(numeric.value) && Number.isFinite(numeric.lo) && numeric.value < numeric.lo) return messages.min(formatNumber(numeric.lo))
    if (Number.isFinite(numeric.value) && Number.isFinite(numeric.hi) && numeric.value > numeric.hi) return messages.max(formatNumber(numeric.hi))
    return ''
  }
  if (hasMin && trimmed < text(rules.min)) return messages.min(text(rules.min))
  if (hasMax && trimmed > text(rules.max)) return messages.max(text(rules.max))
  return ''
}

// ---------------------------------------------------------------- field arguments

/** `inputArgs`: `Input("Label", $var, "Placeholder", {…})` | `Input("Placeholder")` | `Input($var, "Placeholder")`. */
const inputArgs = (args: ReadonlyArray<Value>) => {
  const peeled = peelOpts(args)
  let binding: BindingValue | null = null
  const rest: Array<Value> = []
  for (const arg of peeled.args) {
    if (isBinding(arg) && binding === null) binding = arg
    else rest.push(unbind(arg))
  }
  const label = binding !== null ? (rest[0] !== undefined ? text(rest[0]) : '') : rest.length >= 2 ? text(rest[0]) : ''
  const placeholder = binding !== null ? text(rest[1]) : rest.length >= 2 ? text(rest[1]) : text(rest[0])
  return { label, binding, placeholder, rules: rulesOf(peeled.opts), opts: peeled.opts ?? {} }
}

/** A `Select` / `MultiSelect` option: `"a"`, `["Label", "value"]` or `["Label", "value", "desc"]`, or an `Option(…)`. */
export interface Choice {
  readonly label: string
  readonly value: string
  readonly desc: string
}

/** `optionOf`: a `Choice` / `Radio` / `Checklist` item as its title, description, icon and own action. */
const optionOf = (raw: Value | undefined) => {
  const value = unbind(raw)
  if (isComponent(value)) {
    const args = value.args.map(arg => unbind(arg))
    return { label: text(args[0]), desc: text(args[1]), icon: args[2] ?? null, action: value.args[3] }
  }
  if (isList(value)) return { label: text(value[0]), desc: text(value[1]), icon: value[2] ?? null, action: undefined }
  return { label: text(value), desc: '', icon: null, action: undefined }
}

const selectArgs = (args: ReadonlyArray<Value>) => {
  const peeled = peelOpts(args)
  let label: string | null = null
  let binding: BindingValue | null = null
  let options: ReadonlyArray<Choice> = []
  for (const arg of peeled.args) {
    const value = unbind(arg)
    if (isBinding(arg)) binding = arg
    else if (isList(value))
      options = value.map(item => {
        const option = unbind(item)
        if (isList(option)) return { label: text(option[0]), value: text(option[1] ?? option[0]), desc: text(option[2]) }
        return { label: text(option), value: text(option), desc: '' }
      })
    else if (label === null) label = text(value)
  }
  return { label: label ?? '', binding, options, rules: rulesOf(peeled.opts) }
}

const multiSelectArgs = (args: ReadonlyArray<Value>) => {
  const peeled = peelOpts(args)
  const opts = peeled.opts ?? {}
  let label: string | null = null
  let binding: BindingValue | null = null
  let raw: ReadonlyArray<Value> = []
  for (const arg of peeled.args) {
    const value = unbind(arg)
    if (isBinding(arg)) binding = arg
    else if (isList(value)) raw = value
    else if (label === null) label = text(value)
  }
  const options: ReadonlyArray<Choice> = raw
    .map(item => {
      const pair = unbind(item)
      if (isList(pair)) return { label: text(pair[0]), value: text(pair[1] ?? pair[0]), desc: text(unbind(pair[2])) }
      const option = optionOf(item)
      return { label: option.label, value: option.label, desc: option.desc }
    })
    .filter(option => option.value !== '')
  const min = present(opts['min']) ? Math.max(0, Math.floor(number(opts['min']))) : 0
  const max = present(opts['max']) ? Math.max(0, Math.floor(number(opts['max']))) : undefined
  return { label: label ?? '', binding, options, min, max }
}

const stepperArgs = (args: ReadonlyArray<Value>) => {
  const peeled = peelOpts(args)
  const rest = peeled.args
  const raw = rulesOf(peeled.opts)
  const binding = isBinding(rest[1]) ? rest[1] : null
  const posMin = rest[2] !== undefined ? number(rest[2]) : undefined
  const posMax = rest[3] !== undefined ? number(rest[3]) : undefined
  const min = posMin ?? (raw !== null && present(raw.min) ? number(raw.min) : Number.NEGATIVE_INFINITY)
  const max = posMax ?? (raw !== null && present(raw.max) ? number(raw.max) : Number.POSITIVE_INFINITY)
  const step = rest[4] !== undefined ? number(rest[4]) || 1 : 1
  const rules: Rules | null =
    raw === null ? null : { ...raw, type: raw.type ?? 'number', min: present(raw.min) ? raw.min : posMin, max: present(raw.max) ? raw.max : posMax }
  return { label: text(rest[0]), binding, initial: rest[1], min, max, step, rules }
}

// ---------------------------------------------------------------- presentation keys

/** The key a field's presentation state lives under: its form id when a form tagged it, else its own path. */
const fieldBase = (path: string, mark: FieldMark | null): string => mark?.id ?? path

/**
 * The key an unbound field's draft lives under. A text draft is keyed by how many replies the card has, so the field
 * reads empty again once its own Enter replied (upstream clears the editor in the same press).
 */
const draftKey = (base: string, answered: number): string => `${base}:draft${String(answered)}`

const touchedKey = (base: string): string => `${base}:touched`
const attemptKey = (scope: string): string => `${scope}:submitTry`

/** Whether a field's error shows: once it was touched, or once its form's submit was tried. */
const errorShown = (ui: (key: string) => Json | undefined, base: string, mark: FieldMark | null): boolean =>
  ui(touchedKey(base)) === true || (mark !== null && ui(attemptKey(mark.scope)) === true)

// ---------------------------------------------------------------- the form walk

interface Lookup {
  readonly ui: (key: string) => Json | undefined
  readonly answered: number
}

/** A field's current error (`''` when it passes) and whether it is required. */
interface FieldCheck {
  readonly error: string
  readonly required: boolean
}

/** A field's current error and whether it is required, read the way the field itself reads its value. */
const fieldError = (component: ComponentValue, base: string, lookup: Lookup): FieldCheck => {
  const args = peelFieldMark(component.args).args
  switch (component.name) {
    case 'Input':
    case 'TextField':
    case 'TextArea': {
      const field = inputArgs(args)
      if (!hasRules(field.rules)) return { error: '', required: false }
      const value = field.binding !== null ? field.binding.value : (lookup.ui(draftKey(base, lookup.answered)) ?? '')
      return { error: validateValue(value, field.rules), required: field.rules.required }
    }
    case 'Select': {
      const field = selectArgs(args)
      if (!hasRules(field.rules)) return { error: '', required: false }
      const value = field.binding !== null ? field.binding.value : (lookup.ui(`${base}:v`) ?? '')
      return { error: validateValue(value, field.rules), required: field.rules.required }
    }
    case 'Stepper': {
      const field = stepperArgs(args)
      if (!hasRules(field.rules)) return { error: '', required: false }
      const value = field.binding !== null ? field.binding.value : (lookup.ui(`${base}:n`) ?? unbind(field.initial))
      return { error: validateValue(value, field.rules), required: field.rules.required }
    }
    case 'MultiSelect': {
      const field = multiSelectArgs(args)
      if (field.min <= 0) return { error: '', required: false }
      const picked = field.binding !== null ? list(field.binding.value) : list(lookup.ui(`${base}:sel`) ?? [])
      return { error: picked.length < field.min ? messages.minPick(field.min) : '', required: true }
    }
    default:
      return { error: '', required: false }
  }
}

export interface Scoped {
  /** The subtree with every field and `Submit` marked. */
  readonly value: Value
  /** Whether any field fails, and whether a required one does. */
  readonly any: boolean
  readonly required: boolean
}

/**
 * Marks the fields below `value` with `scope` and works out their validity, then marks every `Submit` with it. Nested
 * `Form` and `Wizard` values are left as they are: they mark their own subtree when they draw.
 */
const scopeFields = (value: Value, scope: string, lookup: Lookup): Scoped => {
  let count = 0
  let any = false
  let required = false
  const fields = (node: Value): Value => {
    if (isList(node)) return node.map(fields)
    if (isComponent(node)) {
      if (SCOPE_NAMES.has(node.name)) return node
      if (FIELD_NAMES.has(node.name)) {
        const id = `${scope}:f${String(count++)}`
        const checked = fieldError(node, id, lookup)
        if (checked.error !== '') {
          any = true
          if (checked.required) required = true
        }
        return { ...node, args: [...node.args, { [FIELD_MARK]: { scope, id } }] }
      }
      return { ...node, args: node.args.map(fields) }
    }
    if (isOptions(node)) return Record.map(node, item => fields(item))
    return node
  }
  const marked = fields(value)
  const submits = (node: Value): Value => {
    if (isList(node)) return node.map(submits)
    if (isComponent(node)) {
      if (SCOPE_NAMES.has(node.name)) return node
      if (node.name === 'Submit') return { ...node, args: [...node.args, { [SUBMIT_MARK]: { scope, any, required } }] }
      return { ...node, args: node.args.map(submits) }
    }
    if (isOptions(node)) return Record.map(node, item => submits(item))
    return node
  }
  return { value: submits(marked), any, required }
}

/** The field rules, validation and form wiring the input components share. */
export class Forms {
  static readonly peelOpts = peelOpts
  static readonly peelFieldMark = peelFieldMark
  static readonly peelSubmitMark = peelSubmitMark
  static readonly rulesOf = rulesOf
  static readonly hasRules = hasRules
  static readonly parseStrictNumber = parseStrictNumber
  static readonly hhmmMinutes = hhmmMinutes
  static readonly messages = messages
  static readonly validateValue = validateValue
  static readonly inputArgs = inputArgs
  static readonly optionOf = optionOf
  static readonly selectArgs = selectArgs
  static readonly multiSelectArgs = multiSelectArgs
  static readonly stepperArgs = stepperArgs
  static readonly fieldBase = fieldBase
  static readonly draftKey = draftKey
  static readonly touchedKey = touchedKey
  static readonly attemptKey = attemptKey
  static readonly errorShown = errorShown
  static readonly fieldError = fieldError
  static readonly scopeFields = scopeFields
}
