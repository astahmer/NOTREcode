import type { ActionValue, BindingValue, ComponentValue, Json, Value } from './types.ts'

/**
 * Text and number coercions every component and helper shares, ported from `rune-betterui` `lang.js` (`str`, `num`,
 * `fmtNumber`; MIT). A renderer reads its arguments through these, so `Metric("Orders", "1.284")` and
 * `Metric("Orders", 1284)` draw the same.
 */

const isRecord = (value: unknown): value is { readonly [key: string]: Value } => typeof value === 'object' && value !== null && !Array.isArray(value)

const isComponent = (value: unknown): value is ComponentValue => isRecord(value) && value['_tag'] === 'Component'
const isAction = (value: unknown): value is ActionValue => isRecord(value) && value['_tag'] === 'Action'
const isBinding = (value: unknown): value is BindingValue => isRecord(value) && value['_tag'] === 'Binding'

/** A list from the program: `Array.isArray` alone narrows a `Value` to `any[]`. */
const isList = (value: Value | undefined): value is ReadonlyArray<Value> => Array.isArray(value)

/** A plain map from the program (`{striped: true}`): not a component, action or binding. */
const isOptions = (value: unknown): value is { readonly [key: string]: Value } =>
  isRecord(value) && !isComponent(value) && !isAction(value) && !isBinding(value)

/** A binding's current value; any other value as it is. */
const unbind = (value: Value | undefined): Value => (isBinding(value) ? value.value : (value ?? null))

/** A number as the card prints it: whole numbers as they are, others rounded to two decimals. */
const formatNumber = (n: number): string => {
  if (!Number.isFinite(n)) return '0'
  if (Number.isInteger(n)) return String(n)
  return String(Math.round(n * 100) / 100)
}

/** A value as text: `null` → `''`, numbers formatted, lists joined with `, `, maps and components → `''`. */
const text = (value: Value | undefined): string => {
  const v = unbind(value)
  if (v === null) return ''
  if (typeof v === 'number') return formatNumber(v)
  if (typeof v === 'string') return v
  if (typeof v === 'boolean') return String(v)
  if (isList(v)) return v.map(item => text(item)).join(', ')
  return ''
}

/**
 * A value as a number, reading local formats: with both separators the last one is the decimal (`1.240,50` and
 * `1,240.50` are 1240.5); with only a comma it is decimal (`12,5` → 12.5) unless it groups thousands (`1,240` → 1240).
 * Currency, percent signs and spaces are ignored. Anything unreadable (`"48K"`, `"lots"`, a map) is `null`.
 */
const readNumber = (value: Value | undefined): number | null => {
  let v: unknown = unbind(value)
  if (typeof v === 'string') {
    let s = v.replace(/−/gu, '-').replace(/[$€%\s]/gu, '')
    if (/^[+-]?[\d.,]+$/u.test(s)) {
      let sign = ''
      if (s.startsWith('+') || s.startsWith('-')) {
        sign = s.startsWith('-') ? '-' : ''
        s = s.slice(1)
      }
      if (s.includes(',') && s.includes('.')) {
        const at = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'))
        s = `${sign}${s.slice(0, at).replace(/[^0-9]/gu, '')}.${s.slice(at + 1).replace(/[^0-9]/gu, '')}`
      } else if (s.includes(',')) {
        const parts = s.split(',')
        const head = parts[0] ?? ''
        const grouped = head.length >= 1 && head.length <= 3 && head !== '0' && parts.slice(1).every(part => part.length === 3)
        s = sign + (grouped ? parts.join('') : `${parts.slice(0, -1).join('')}.${parts[parts.length - 1] ?? ''}`)
      } else s = sign + s
    } else s = s.replace(/,/gu, '')
    v = s
  }
  if (typeof v === 'boolean') return v ? 1 : 0
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : Number.NaN
  return Number.isFinite(n) ? n : null
}

/** `readNumber`, with anything unreadable as 0: what a renderer draws. `notreui.check` names the values this hides. */
const number = (value: Value | undefined): number => readNumber(value) ?? 0

/** A value as a list: a list as it is, `null` as `[]`, anything else as a list of one. */
const list = (value: Value | undefined): ReadonlyArray<Value> => {
  const v = unbind(value)
  return isList(v) ? v : v === null ? [] : [v]
}

/** Whether a value counts as true in a condition (JavaScript truthiness, as upstream). */
const truthy = (value: Value | undefined): boolean => Boolean(unbind(value))

/** A value with every component, action and binding stripped to JSON: what state may hold. */
const toJson = (value: Value | undefined): Json => {
  const v = unbind(value)
  if (v === null || typeof v !== 'object') return v
  if (isList(v)) return v.map(item => toJson(item))
  if (isComponent(v) || isAction(v)) return null
  const out: Record<string, Json> = {}
  for (const [key, item] of Object.entries(v)) out[key] = toJson(item)
  return out
}

/** The coercions as one namespace: importers destructure what they read (`const { text, list } = Coerce`). */
export class Coerce {
  static readonly isRecord = isRecord
  static readonly isComponent = isComponent
  static readonly isAction = isAction
  static readonly isBinding = isBinding
  static readonly isList = isList
  static readonly isOptions = isOptions
  static readonly unbind = unbind
  static readonly formatNumber = formatNumber
  static readonly text = text
  static readonly number = number
  static readonly readNumber = readNumber
  static readonly list = list
  static readonly truthy = truthy
  static readonly toJson = toJson
}
