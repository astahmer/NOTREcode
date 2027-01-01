import { Schema } from 'effect'
import type { ToolApproval, ToolView } from '@notrecode/runtime-contracts/ui'

/**
 * Reads a `ToolView`'s templates over one call: `{input.path}`, `exit {output.exitCode}`, `{output.matches.length}
 * matches`. A field that is absent, null or an object leaves its template out, so the first template whose every field
 * is there is the line; none is `''`. Pure, so the web and the TUI read a view the same way.
 */

const field = (value: Schema.Json | undefined, path: ReadonlyArray<string>): string | undefined => {
  let current: unknown = value
  for (const step of path) {
    if (Array.isArray(current) && step === 'length') return String(current.length)
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined
    const own: unknown = Object.getOwnPropertyDescriptor(current, step)?.value
    if (own === undefined) return undefined
    current = own
  }
  if (typeof current === 'string') return current === '' ? undefined : current
  if (typeof current === 'number' || typeof current === 'boolean') return String(current)
  return undefined
}

const fill = (template: string, call: { readonly input: Schema.Json; readonly output?: Schema.Json }): string | undefined => {
  let missing = false
  const line = template.replace(/\{(input|output)((?:\.[A-Za-z0-9_]+)+)\}/gu, (_, root: string, path: string) => {
    const value = field(root === 'input' ? call.input : call.output, path.slice(1).split('.'))
    if (value === undefined) missing = true
    return value ?? ''
  })
  return missing ? undefined : line
}

/** The first template of `templates` that every field fills, or `''`. */
const firstLine = (templates: ReadonlyArray<string> | undefined, call: { readonly input: Schema.Json; readonly output?: Schema.Json }): string => {
  for (const template of templates ?? []) {
    const line = fill(template, call)
    if (line !== undefined) return line
  }
  return ''
}

/** A tool nobody describes, by its operation id: `demo.write` reads as `Demo write`, `fs.read_file` as `Fs read file`. */
const genericLabel = (tool: string): string => {
  const sentence = tool
    .split(/[._-]+/u)
    .join(' ')
    .trim()
  return sentence === '' ? tool : sentence[0]?.toUpperCase() + sentence.slice(1)
}

export interface PreviewLine {
  readonly sign: '+' | '-' | '$' | ' '
  readonly text: string
}

interface ApprovalReading {
  /** The action ("Write", "Run"), or the tool's own title when its view declares no approval reading. */
  readonly verb: string
  readonly noun: string
  /** What it acts on, short: the file relative to the project, the command line, the patched files. */
  readonly target: string
  /** One quiet phrase when the call is more than an edit inside the project; `null` otherwise. */
  readonly risk: string | null
  /** The phrase holds for this call and not for every call of its tool: a command that deletes, a file outside the project. */
  readonly special: boolean
  readonly lines: ReadonlyArray<PreviewLine>
}

const Fields = Schema.Record(Schema.String, Schema.Json)
const decodeFields = Schema.decodeUnknownOption(Fields)
const Edits = Schema.Array(Schema.Struct({ old: Schema.String, new: Schema.String }))
const decodeEdits = Schema.decodeUnknownOption(Edits)

/**
 * A path a person can read at a glance: relative to the project when it is inside it, else its last two folders after
 * an ellipsis when it is longer than that (a temp directory is ninety characters of noise).
 */
const shortPath = (options: { readonly path: string; readonly cwd?: string | null }): string => {
  const { path, cwd } = options
  if (cwd !== undefined && cwd !== null && cwd !== '' && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1)
  if (!path.startsWith('/')) return path
  const parts = path.split('/').filter(part => part !== '')
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join('/')}`
}

/** A file's last newline ends its last line; it is not one more empty line to approve. */
const signed = (text: string, sign: PreviewLine['sign']): ReadonlyArray<PreviewLine> =>
  (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n').map(line => ({ sign, text: line }))

/** A path that leaves the project: absolute outside the working directory, or climbing out of it. */
const outside = (path: string, cwd: string | null) =>
  path.startsWith('../') || path.includes('/../') || (path.startsWith('/') && (cwd === null || !path.startsWith(`${cwd}/`)))

/** Commands that lose work no undo brings back. */
const destructive = /\brm\s+-[a-z]*[rf]|\bgit\s+(push\s+.*--force|reset\s+--hard|clean\s+-[a-z]*f)|\bsudo\b|\bmkfs\b|\bdd\s+if=/u

const scalar = (value: Schema.Json): string => (typeof value === 'string' ? value : JSON.stringify(value))

const commandLines = (command: string): ReadonlyArray<PreviewLine> => {
  const [first = '', ...rest] = command.split('\n')
  return first === '' ? [] : [{ sign: '$', text: first }, ...rest.map(line => ({ sign: ' ' as const, text: line }))]
}

/** A unified diff's lines, signed as they read: `+`/`-` for a change, the headers and context unsigned. */
const diffLines = (diff: string): ReadonlyArray<PreviewLine> =>
  (diff.endsWith('\n') ? diff.slice(0, -1) : diff).split('\n').map((line): PreviewLine => {
    if (line.startsWith('+') && !line.startsWith('+++')) return { sign: '+', text: line.slice(1) }
    if (line.startsWith('-') && !line.startsWith('---')) return { sign: '-', text: line.slice(1) }
    return { sign: ' ', text: line }
  })

/** An `*** Begin Patch` body's lines: `+`/`-` as they read, the file headers unsigned without their stars. */
const patchLines = (patch: string): ReadonlyArray<PreviewLine> =>
  patch
    .split('\n')
    .filter(line => line !== '*** Begin Patch' && line !== '*** End Patch')
    .map((line): PreviewLine => {
      if (line.startsWith('+')) return { sign: '+', text: line.slice(1) }
      if (line.startsWith('-')) return { sign: '-', text: line.slice(1) }
      return { sign: ' ', text: line.replace(/^\*\*\* /u, '') }
    })

const patchFiles = (patch: string) =>
  [...patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gmu)].map(match => ({ kind: match[1], path: match[2]?.trim() ?? '' }))

/**
 * Any undescribed tool's arguments: a `diff` reads as the change it makes, a `command` as the line it runs, the rest as
 * key-values. The names are the arguments' own, whatever tool or CLI sends them (Codex's `file_change` and `shell`).
 */
const genericLines = (fields: Readonly<Record<string, Schema.Json>>): ReadonlyArray<PreviewLine> => {
  const diff = fields['diff']
  if (typeof diff === 'string' && diff !== '') return diffLines(diff)
  const command = fields['command']
  const ran = typeof command === 'string' ? commandLines(command) : []
  return [
    ...ran,
    ...Object.entries(fields)
      .filter(([key]) => ran.length === 0 || key !== 'command')
      .flatMap(([key, value]) => signed(`${key}: ${scalar(value)}`, ' ')),
  ]
}

const stringField = (fields: Readonly<Record<string, Schema.Json>>, field: string | undefined): string | undefined => {
  const value = field === undefined ? undefined : fields[field]
  return typeof value === 'string' ? value : undefined
}

const targetOf = (declared: ToolApproval, fields: Readonly<Record<string, Schema.Json>>, cwd: string | null): string => {
  for (const each of declared.target ?? []) {
    const value = stringField(fields, each.field)
    if (value === undefined) continue
    if (each.read === 'path') return shortPath({ path: value, cwd })
    if (each.read === 'first-line') return value.split('\n')[0] ?? ''
    if (each.read === 'patch-files')
      return patchFiles(value)
        .map(file => shortPath({ path: file.path, cwd }))
        .join(', ')
    return value
  }
  return ''
}

const linesOf = (declared: ToolApproval, fields: Readonly<Record<string, Schema.Json>>): ReadonlyArray<PreviewLine> => {
  const spec = declared.lines
  if (spec === undefined) return []
  if (spec.read === 'edits') {
    const edits = decodeEdits(fields[spec.field])
    return edits._tag === 'None' ? [] : edits.value.flatMap(edit => [...signed(edit.old, '-'), ...signed(edit.new, '+')])
  }
  const value = stringField(fields, spec.field)
  if (value === undefined) return []
  if (spec.read === 'added') return signed(value, '+')
  if (spec.read === 'patch') return patchLines(value)
  return commandLines(value)
}

const riskOf = (declared: ToolApproval, fields: Readonly<Record<string, Schema.Json>>, cwd: string | null): Pick<ApprovalReading, 'risk' | 'special'> => {
  const holds = (risk: NonNullable<ToolApproval['risk']>[number]) => {
    if (risk.when === 'always') return true
    const value = stringField(fields, risk.field)
    if (value === undefined) return false
    if (risk.when === 'outside-project') return outside(value, cwd)
    if (risk.when === 'destructive-command') return destructive.test(value)
    if (risk.when === 'patch-deletes') return patchFiles(value).some(file => file.kind === 'Delete')
    return patchFiles(value).some(file => outside(file.path, cwd))
  }
  const risk = declared.risk?.find(holds)

  return { risk: risk?.text ?? null, special: risk !== undefined && risk.when !== 'always' }
}

/**
 * The approval card's reading of one call: the view's declared `approval` when there is one, else the generic one. A
 * call a person may not approve arrives as the redaction marker (a string, D24); it previews nothing.
 */
const approval = (options: {
  readonly view: ToolView | undefined
  /** The tool's own title ("Fixture journal"), the verb of a call whose view declares no approval reading. */
  readonly label: string
  readonly input: Schema.Json
  readonly cwd: string | null
}): ApprovalReading => {
  const declared = options.view?.approval
  const decoded = typeof options.input === 'string' ? undefined : decodeFields(options.input)
  const fields = decoded?._tag === 'Some' ? decoded.value : {}
  if (declared === undefined) {
    if (decoded === undefined) return { verb: options.label, noun: '', target: '', risk: null, special: false, lines: [] }
    return { verb: options.label, noun: '', target: '', risk: fields['url'] === undefined ? null : 'Network', special: false, lines: genericLines(fields) }
  }
  if (decoded === undefined) return { verb: declared.verb, noun: declared.noun, target: '', risk: null, special: false, lines: [] }
  return {
    verb: declared.verb,
    noun: declared.noun,
    target: targetOf(declared, fields, options.cwd),
    ...riskOf(declared, fields, options.cwd),
    lines: linesOf(declared, fields),
  }
}

/**
 * How many lines a call adds and removes, read from the lines its view's `approval` declares (an edit, a written file,
 * a patch); `undefined` for a call whose view declares no changed lines (a read, a command, an undescribed tool).
 */
const lineCounts = (view: ToolView | undefined, input: Schema.Json): { readonly added: number; readonly removed: number } | undefined => {
  const declared = view?.approval
  if (declared?.lines === undefined || declared.lines.read === 'command' || typeof input === 'string') return undefined
  const decoded = decodeFields(input)
  if (decoded._tag === 'None') return undefined
  const lines = linesOf(declared, decoded.value)
  if (lines.length === 0) return undefined
  return { added: lines.filter(line => line.sign === '+').length, removed: lines.filter(line => line.sign === '-').length }
}

/** What a tool counts as in a group, when its view names nothing: a tool called. */
const calledTools: NonNullable<ToolView['activity']> = { verb: 'Called', one: 'tool', many: 'tools' }

/**
 * A group's line, DSH's ranked summary: "Ran 3 commands, read 2 files, coordinated subagents". Each tool counts under
 * its view's `activity`; the most frequent first, ties in the order they ran.
 */
const groupLabel = (options: { readonly tools: ReadonlyArray<string>; readonly viewOf: (tool: string) => ToolView | undefined }): string => {
  const counts = new Map<string, { readonly activity: NonNullable<ToolView['activity']>; count: number }>()
  for (const tool of options.tools) {
    const activity = options.viewOf(tool)?.activity ?? calledTools
    const key = `${activity.verb}|${activity.one}|${activity.many}`
    const entry = counts.get(key) ?? { activity, count: 0 }
    entry.count += 1
    counts.set(key, entry)
  }
  return [...counts.values()]
    .toSorted((left, right) => right.count - left.count)
    .map((entry, index) => {
      const verb = index === 0 ? entry.activity.verb : entry.activity.verb.toLowerCase()
      if (entry.activity.counted === false) return `${verb} ${entry.activity.many}`
      return `${verb} ${entry.count} ${entry.count === 1 ? entry.activity.one : entry.activity.many}`
    })
    .join(', ')
}

export const ToolViews = {
  /** The row's label: the declared one (`Run`), else the generic one from the tool's id. */
  label: (view: ToolView | undefined, tool: string) => view?.label ?? genericLabel(tool),
  /** The head's one-line summary of the call. */
  summary: (view: ToolView, call: { readonly input: Schema.Json }) => firstLine(view.summary, call),
  /** The line beside the head about the call's answer; `''` before it answered. */
  result: (view: ToolView, call: { readonly input: Schema.Json; readonly output?: Schema.Json }) =>
    call.output === undefined ? '' : firstLine(view.result, call),
  approval,
  lineCounts,
  shortPath,
  groupLabel,
}
