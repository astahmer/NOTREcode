import type { TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import type { Schema } from 'effect'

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
  }
}

/** The footer's words for an approval mode: the look's label, else the mode id; null while the mode is unknown. */
const modeLabel = (look: TuiLook, mode: string | null): string | null => (mode === null ? null : (look.modeLabels?.[mode] ?? mode))

/** A tool input as the argument of `Name(argument)`: its first text field, else its fields as `key=value`. */
const argument = (input: Schema.Json): string => {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const values = Object.values(input)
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
}
