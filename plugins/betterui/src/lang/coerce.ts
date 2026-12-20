import type { ActionValue, BindingValue, ComponentValue, Json, Value } from './types.ts'

/**
 * Text and number coercions every component and helper shares, ported from `rune-betterui` `lang.js` (`str`, `num`,
 * `fmtNumber`; MIT). A renderer reads its arguments through these, so `Metric("Orders", "1.284")` and
 * `Metric("Orders", 1284)` draw the same.
 */

export const isRecord = (value: unknown): value is { readonly [key: string]: Value } => typeof value === 'object' && value !== null && !Array.isArray(value)

export const isComponent = (value: unknown): value is ComponentValue => isRecord(value) && value['_tag'] === 'Component'
export const isAction = (value: unknown): value is ActionValue => isRecord(value) && value['_tag'] === 'Action'
export const isBinding = (value: unknown): value is BindingValue => isRecord(value) && value['_tag'] === 'Binding'

/** A plain map from the program (`{striped: true}`): not a component, action or binding. */
export const isOptions = (value: unknown): value is { readonly [key: string]: Value } =>
  isRecord(value) && !isComponent(value) && !isAction(value) && !isBinding(value)

/** A binding's current value; any other value as it is. */
export const unbind = (value: Value | undefined): Value => (isBinding(value) ? value.value : (value ?? null))

/** A number as the card prints it: whole numbers as they are, others rounded to two decimals. */
export const formatNumber = (n: number): string => {
  if (!Number.isFinite(n)) return '0'
  if (Number.isInteger(n)) return String(n)
  return String(Math.round(n * 100) / 100)
}

/** A value as text: `null` → `''`, numbers formatted, lists joined with `, `, maps and components → `''`. */
export const text = (value: Value | undefined): string => {
  const v = unbind(value)
  if (v === null) return ''
  if (typeof v === 'number') return formatNumber(v)
  if (typeof v === 'string') return v
  if (typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return v.map(item => text(item as Value)).join(', ')
  return ''
}

/**
 * A value as a number, reading local formats: with both separators the last one is the decimal (`1.240,50` and
 * `1,240.50` are 1240.5); with only a comma it is decimal (`12,5` → 12.5) unless it groups thousands (`1,240` → 1240).
 * Currency, percent signs and spaces are ignored. Anything unreadable is 0.
 */
export const number = (value: Value | undefined): number => {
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
  return Number.isFinite(n) ? n : 0
}

/** A value as a list: a list as it is, `null` as `[]`, anything else as a list of one. */
export const list = (value: Value | undefined): ReadonlyArray<Value> => {
  const v = unbind(value)
  return Array.isArray(v) ? (v as ReadonlyArray<Value>) : v === null ? [] : [v]
}

/** Whether a value counts as true in a condition (JavaScript truthiness, as upstream). */
export const truthy = (value: Value | undefined): boolean => Boolean(unbind(value))

/** A value with every component, action and binding stripped to JSON: what state may hold. */
export const toJson = (value: Value | undefined): Json => {
  const v = unbind(value)
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(item => toJson(item as Value))
  if (isComponent(v) || isAction(v)) return null
  const out: Record<string, Json> = {}
  for (const [key, item] of Object.entries(v)) out[key] = toJson(item)
  return out
}
