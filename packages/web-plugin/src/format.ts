import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import type { Json } from 'effect/Schema'

const scalar = (value: Json): string => {
  if (typeof value === 'string') return value
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * `line` up to `max - 1` UTF-16 units, ending on a whole grapheme cluster so an astral emoji or a base letter with its
 * combining accent never arrives half cut, then the ellipsis that takes the last unit.
 */
const cutWhole = (line: string, max: number): string => {
  let end = 0
  for (const part of segmenter.segment(line)) {
    const next = end + part.segment.length
    if (next > max - 1) break
    end = next
  }
  return `${line.slice(0, end)}…`
}

const clip = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? cutWhole(line, max) : line
}

/** One line for a tool's arguments: a lone field's value, else `key value` pairs, cut at `max` characters. */
const summarizeInput = (input: Json, max = 80): string => {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return clip(scalar(input), max)
  const entries = Object.entries(input)
  if (entries.length === 1) return clip(scalar(entries[0]?.[1] ?? null), max)
  return clip(entries.map(([key, value]) => `${key} ${scalar(value)}`).join(' · '), max)
}

/** The fields a tool call reads best by: a command, a query, a path, a URL, a title. */
const summaryFields = [
  'command',
  'cmd',
  'query',
  'path',
  'file_path',
  'filePath',
  'url',
  'title',
  'description',
  'prompt',
  'message',
  'text',
  'name',
  'id',
  'subject',
  'objective',
]

const readable = (value: Json): string | undefined => {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value) && value.length > 0 && value.every(each => typeof each === 'string' || typeof each === 'number' || typeof each === 'boolean'))
    return value.join(', ')
  return undefined
}

/**
 * One short human line for a tool's input: its first readable summary field (command, query, path…), else its scalar
 * fields as `key value` pairs. Nested objects and arrays are never dumped as raw JSON (owner 2026-12-21).
 */
const humanSummary = (input: Json, max = 80): string => {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return clip(readable(input) ?? '', max)
  const entries = Object.entries(input)
  for (const key of summaryFields) {
    const found = entries.find(([name]) => name === key)
    const value = found === undefined ? undefined : readable(found[1])
    if (value !== undefined && value.trim() !== '') return clip(value, max)
  }
  const parts = entries.flatMap(([key, value]) => {
    const text = readable(value)
    return text === undefined || text.trim() === '' ? [] : [`${key} ${text}`]
  })
  return clip(parts.join(' · '), max)
}

const prettyJson = (value: Json): string => (typeof value === 'string' ? value : JSON.stringify(value, null, 2))

/** How the UI words kernel values: ages, tool names, argument summaries and JSON. */
export class Format {
  /** A tool nobody describes: `demo.write` reads as `Demo write`, the rule every surface's generic row shares. */
  static readonly toolLabel = (operationId: string): string => ToolViews.label(undefined, operationId)
  static readonly summarizeInput = summarizeInput
  static readonly humanSummary = humanSummary
  static readonly prettyJson = prettyJson
}
