import type { TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import { Record, type Schema } from 'effect'

/**
 * `tui.look` read with its defaults: what the frame, the transcript and the footer draw. Every reader asks here, so an
 * unset field means the same thing everywhere (the boxed panes look) and no view spells a brand.
 */
const column = (look: TuiLook): boolean => look.frame === 'column'
const marks = (look: TuiLook): boolean => look.speakers === 'marks'
const verbs = (look: TuiLook): boolean => look.toolRows === 'verbs'
const menu = (look: TuiLook): boolean => look.approval === 'menu'
const footer = (look: TuiLook): boolean => look.status === 'footer'
const prompt = (look: TuiLook): string => look.prompt ?? '> '

/** The words one tool is drawn with: its display name, the approval title and the summary's verb and nouns. */
const toolWords = (look: TuiLook, tool: string) => {
  const words = look.tools?.[tool]
  const name = words?.name ?? tool
  return {
    name,
    title: words?.title ?? name,
    verb: words?.verb ?? 'Called',
    noun: words?.noun ?? 'tool',
    nouns: words?.nouns ?? `${words?.noun ?? 'tool'}s`,
    prefix: words?.prefix,
  }
}

/** One answer of the `menu` approval: approve (and maybe remember the tool or switch the mode), or reject. */
export interface MenuAnswer {
  readonly label: string
  readonly reject: boolean
  readonly remember: 'thread' | undefined
  readonly mode: string | undefined
}

/** The `menu` approval's answers in the order its digits press them: `Yes`, the look's `approvalRows`, `No`. */
const menuAnswers = (look: TuiLook, tool: string): ReadonlyArray<MenuAnswer> => [
  { label: 'Yes', reject: false, remember: undefined, mode: undefined },
  ...(look.approvalRows ?? []).map(row => ({ label: row.label.replaceAll('{tool}', tool), reject: false, remember: row.remember, mode: row.mode })),
  { label: 'No', reject: true, remember: undefined, mode: undefined },
]

const isJsonArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value)
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => value !== null && typeof value === 'object' && !isJsonArray(value)

/** A call's own words for what it does: its `description` field, as shell calls carry; empty when it has none. */
const described = (input: Schema.Json): string => {
  if (!isJsonObject(input)) return ''
  const description = input['description']
  return typeof description === 'string' ? description : ''
}

/** The verb a finished turn's line takes: one of the look's `turnVerbs`, the same one for the same turn on every frame. */
const turnVerb = (look: TuiLook, key: string): string => {
  const verbs = look.turnVerbs ?? []
  if (verbs.length === 0) return 'Worked'
  let hash = 0
  for (const char of key) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  return verbs[hash % verbs.length] ?? 'Worked'
}

/** A turn's length as a person says it: `3s`, `2m 5s`, `1h 2m`; under a second reads `1s`. */
const duration = (ms: number): string => {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** The footer's words for an approval mode: the look's label, else the mode id; null while the mode is unknown. */
const modeLabel = (look: TuiLook, mode: string | null): string | null => (mode === null ? null : (look.modeLabels?.[mode] ?? mode))

/** A tool input as the argument of `Name(argument)`: its first text field, else its fields as `key=value`. */
const argument = (input: Schema.Json): string => {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    // `description` says what the call does (drawn on its own row), never what it runs on.
    const values = Object.entries(input).flatMap(([key, value]) => (key === 'description' ? [] : [value]))
    const text = values.find(value => typeof value === 'string')
    if (typeof text === 'string') return text.replace(/\s+/gu, ' ')
    return values
      .filter(value => typeof value === 'number' || typeof value === 'boolean')
      .map(String)
      .join(', ')
  }
  return typeof input === 'string' ? input : ''
}

/**
 * One line for a run of finished calls, in the order each tool first ran: `Ran 2 shell commands, read 1 file`. Only the
 * first verb takes a capital, as a sentence does.
 */
const summary = (look: TuiLook, tools: ReadonlyArray<string>): string => {
  const counts = new Map<string, number>()
  for (const tool of tools) counts.set(tool, (counts.get(tool) ?? 0) + 1)
  // Two tools that share a verb and a noun (two shell tools) read as one count.
  const parts = new Map<string, { verb: string; noun: string; nouns: string; count: number }>()
  for (const [tool, count] of counts) {
    const words = toolWords(look, tool)
    const key = `${words.verb}\u0000${words.noun}`
    const part = parts.get(key)
    parts.set(key, { verb: words.verb, noun: words.noun, nouns: words.nouns, count: (part?.count ?? 0) + count })
  }
  return [...parts.values()]
    .map((part, index) => {
      const verb = index === 0 ? part.verb : part.verb.toLowerCase()
      return `${verb} ${part.count} ${part.count === 1 ? part.noun : part.nouns}`
    })
    .join(', ')
}

/** The glyph of an effort level, filled as it rises, as the effort row and the short model list draw it. */
const effortGlyphs: Record.ReadonlyRecord<string, string> = { low: '○', high: '◕', xhigh: '●', max: '●' }
const effortGlyph = (effort: string | null): string => (effort === null ? undefined : effortGlyphs[effort]) ?? '◐'

/** `"{thread}"` anywhere in a bound key's input becomes the open thread's id; any other value is sent as given. */
const boundInput = (value: Schema.Json, thread: string): Schema.Json => {
  if (value === '{thread}') return thread
  if (isJsonArray(value)) return value.map(each => boundInput(each, thread))
  if (isJsonObject(value)) return Record.map(value, each => boundInput(each, thread))
  return value
}

export class Look {
  static readonly column = column
  static readonly marks = marks
  static readonly verbs = verbs
  static readonly menu = menu
  static readonly footer = footer
  static readonly prompt = prompt
  static readonly toolWords = toolWords
  static readonly modeLabel = modeLabel
  static readonly argument = argument
  static readonly summary = summary
  static readonly described = described
  static readonly menuAnswers = menuAnswers
  static readonly turnVerb = turnVerb
  static readonly duration = duration
  static readonly effortGlyph = effortGlyph
  static readonly boundInput = boundInput
}
