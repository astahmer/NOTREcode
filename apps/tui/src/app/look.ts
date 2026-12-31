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
const lines = (look: TuiLook): boolean => look.status === 'lines'
const bottom = (look: TuiLook): boolean => look.overlay === 'bottom'
const pickerHint = (look: TuiLook): string => look.pickerHint ?? 'enter select · esc back'
const copyHint = (look: TuiLook): string => look.copyHint ?? '↑/↓/j/k select · g/G ends · enter copy · esc close'
const prompt = (look: TuiLook): string => look.prompt ?? '> '
const answerMark = (look: TuiLook): string => look.answerMark ?? '● '
const toolMark = (look: TuiLook): string => look.toolMark ?? '● '
const foldMark = (look: TuiLook): string => look.foldMark ?? ' '

/** The welcome block's words, or null when the look draws none. */
const welcome = (look: TuiLook): { readonly mark: string; readonly title: string; readonly model: boolean } | null => {
  if (look.welcome === undefined || look.welcome === false) return null
  const words = look.welcome === true ? {} : look.welcome
  return { mark: words.mark ?? '✻ ', title: words.title ?? 'NOTREcode', model: words.model ?? true }
}

/** `{name}` in `text` filled from `fields`; an unknown name stays as written. */
const fill = (text: string, fields: { readonly [name: string]: string }): string => text.replace(/\{(\w+)\}/gu, (whole, name: string) => fields[name] ?? whole)

/**
 * The `menu` approval's rows above the answers (`approvalLines`) filled in, or null for the default panel. A row whose
 * fields are all empty (a call with no reason) is left out, so `Reason: {reason}` never draws `Reason: `.
 */
const menuLines = (look: TuiLook, fields: { readonly [name: string]: string }): ReadonlyArray<string> | null => {
  const lines = look.approvalLines
  if (lines === undefined) return null
  return lines.flatMap(line => {
    const names = [...line.matchAll(/\{(\w+)\}/gu)].map(match => match[1] ?? '')
    if (names.length > 0 && names.every(name => (fields[name] ?? '') === '')) return []
    return [fill(line, fields)]
  })
}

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
    running: words?.running,
  }
}

/** One answer of the `menu` approval: approve (and maybe remember the tool or switch the mode), or reject. */
export interface MenuAnswer {
  readonly label: string
  readonly reject: boolean
  readonly remember: 'thread' | 'prefix' | undefined
  readonly mode: string | undefined
  /** The letter that presses it besides its digit (`esc` for Esc), from the look. */
  readonly key: string | undefined
}

const isJsonArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value)
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => value !== null && typeof value === 'object' && !isJsonArray(value)

/**
 * The `menu` approval's answers in the order its digits press them: `Yes` (`approvalYes`), the look's `approvalRows`, `No`
 * (`approvalNo`). `{tool}` in a row's label is the tool's name and `{prefix}` the call's command; a `prefix` row is left out
 * for a call with no one-line command, as the Codex CLI leaves it out (approval_overlay.rs).
 */
const menuAnswers = (look: TuiLook, tool: string, input?: Schema.Json): ReadonlyArray<MenuAnswer> => {
  const command = input !== undefined && isJsonObject(input) && typeof input['command'] === 'string' ? input['command'].trim() : ''
  return [
    { label: look.approvalYes?.label ?? 'Yes', reject: false, remember: undefined, mode: undefined, key: look.approvalYes?.key },
    ...(look.approvalRows ?? []).flatMap(row =>
      row.remember === 'prefix' && (command === '' || /[\r\n]/u.test(command))
        ? []
        : [
            {
              label: row.label.replaceAll('{tool}', tool).replaceAll('{prefix}', command),
              reject: false,
              remember: row.remember,
              mode: row.mode,
              key: row.key,
            },
          ],
    ),
    { label: look.approvalNo?.label ?? 'No', reject: true, remember: undefined, mode: undefined, key: look.approvalNo?.key },
  ]
}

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

/**
 * A turn's length as a person says it (`durations`): `rounded` reads `3s`, `2m 5s`, `1h 2m`, and `1s` under a second;
 * `exact` reads `<1s` under a second and keeps the seconds past an hour (`1h 0m 5s`), as the Codex CLI does.
 */
const duration = (ms: number, style: TuiLook['durations'] = 'rounded'): string => {
  const exact = style === 'exact'
  const seconds = exact ? Math.floor(ms / 1000) : Math.max(1, Math.round(ms / 1000))
  if (seconds === 0) return '<1s'
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return exact ? `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/**
 * A finished turn's line (`turnLine`): the verb, its length and the local time it ended, as `✻ Worked for 3s · done 11:54`
 * by default or `▸ Worked for 3s • 11:54 AM` for a look that writes the time as a 12-hour clock.
 */
const turnLine = (look: TuiLook, key: string, ms: number, at: number): string => {
  const done = new Date(at)
  const minutes = String(done.getMinutes()).padStart(2, '0')
  const hours = done.getHours()
  const fields = {
    verb: turnVerb(look, key),
    duration: duration(ms, look.durations),
    time: `${String(hours).padStart(2, '0')}:${minutes}`,
    time12: `${hours % 12 === 0 ? 12 : hours % 12}:${minutes} ${hours < 12 ? 'AM' : 'PM'}`,
  }
  return fill(look.turnLine ?? '✻ {verb} for {duration} · done {time}', fields)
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

/** What a person answered an approval with, as the transcript records it (`approvalRecord`). */
export type Decision = 'once' | 'thread' | 'prefix' | 'rejected'

/** One run of a record line: its mark, plain words, words the template set in `**`, or the command. */
interface RecordPart {
  readonly kind: 'mark' | 'text' | 'strong' | 'command'
  readonly text: string
}

/**
 * The line an answered approval leaves above its call (`approvalRecord`), split so the mark takes the answer's colour,
 * `**words**` read bold and the command dim: `✔ You **approved** codex to run {command} **this time**`. Null when the look
 * draws no record.
 */
const record = (look: TuiLook, decision: Decision, tool: string, input: Schema.Json): ReadonlyArray<RecordPart> | null => {
  const template = decision === 'prefix' ? (look.approvalRecord?.prefix ?? look.approvalRecord?.thread) : look.approvalRecord?.[decision]
  if (template === undefined) return null
  const text = template.replaceAll('{tool}', toolWords(look, tool).name)
  const whole = argument(input)
  // The Codex CLI cuts the command at 80 columns (approvals.rs, `truncate_text`).
  const command = whole.length > 80 ? `${whole.slice(0, 79)}…` : whole
  const mark = /^[✔✓✗✘] /u.exec(text)?.[0] ?? ''
  const parts: Array<RecordPart> = mark === '' ? [] : [{ kind: 'mark', text: mark }]
  for (const [index, piece] of text.slice(mark.length).split('**').entries()) {
    const kind = index % 2 === 1 ? 'strong' : 'text'
    for (const [at, run] of piece.split('{command}').entries()) {
      if (at > 0) parts.push({ kind: 'command', text: command })
      if (run !== '') parts.push({ kind, text: run })
    }
  }
  return parts
}

/** A command's length as a terminal says it after its exit mark: `250ms`, `1.25s`, `2m 05s` (the Codex CLI's `format_duration`). */
const commandDuration = (ms: number): string => {
  const whole = Math.max(0, Math.floor(ms))
  if (whole < 1000) return `${whole}ms`
  if (whole < 60_000) return `${(whole / 1000).toFixed(2)}s`
  return `${Math.floor(whole / 60_000)}m ${String(Math.floor((whole % 60_000) / 1000)).padStart(2, '0')}s`
}

/** A call `/raw` draws as a terminal does (`rawCommands`): the command line, what it printed and how it ended. */
interface RawCommand {
  readonly command: string
  readonly output: string
  /** Null while it runs, or when it ended well with no length known: the terminal draws no end line then. */
  readonly end: { readonly ok: boolean; readonly text: string } | null
}

const rawCommand = (look: TuiLook, input: Schema.Json, output: Schema.Json | undefined): RawCommand | null => {
  const words = look.rawCommands
  if (words === undefined || !isJsonObject(input) || typeof input.command !== 'string') return null
  if (output !== undefined && !(isJsonObject(output) && typeof output.stdout === 'string' && typeof output.stderr === 'string')) return null
  const command = `${words.command}${input.command}`
  if (output === undefined) return { command, output: '', end: null }
  const printed = [output.stdout, output.stderr].filter(text => text !== '').join('')
  const code = typeof output.exitCode === 'number' ? output.exitCode : null
  const took = typeof output.durationMs === 'number' ? words.took.replaceAll('{duration}', commandDuration(output.durationMs)) : ''
  const ok = code === 0
  // As the Codex CLI does, a clean exit with no length says nothing; a failure always says its code.
  if (ok && took === '') return { command, output: printed, end: null }
  const head = ok ? words.ok : words.failed.replaceAll('{code}', code === null ? String(output.status ?? '?') : String(code))
  return { command, output: printed, end: { ok, text: `${head}${took}` } }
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
  static readonly lines = lines
  static readonly bottom = bottom
  static readonly pickerHint = pickerHint
  static readonly copyHint = copyHint
  static readonly prompt = prompt
  static readonly answerMark = answerMark
  static readonly toolMark = toolMark
  static readonly foldMark = foldMark
  static readonly welcome = welcome
  static readonly menuLines = menuLines
  static readonly toolWords = toolWords
  static readonly modeLabel = modeLabel
  static readonly argument = argument
  static readonly record = record
  static readonly rawCommand = rawCommand
  static readonly commandDuration = commandDuration
  static readonly summary = summary
  static readonly described = described
  static readonly menuAnswers = menuAnswers
  static readonly turnVerb = turnVerb
  static readonly duration = duration
  static readonly turnLine = turnLine
  static readonly effortGlyph = effortGlyph
  static readonly boundInput = boundInput
}
