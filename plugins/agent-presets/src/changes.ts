import type { ProposedChange } from '@notrecode/kernel/errors'
import { Struct } from 'effect'
import type { AgentPreset, PresetEntry, ToolPolicy } from './contracts.ts'

type Row = ProposedChange['rows'][number]
type Definition = Omit<AgentPreset, 'id'>

const labels = {
  name: 'Name',
  description: 'Description',
  instructions: 'Role prompt',
  model: 'Model',
  allow: 'Tools it may use',
  deny: 'Tools it may not use',
  rules: 'Calls it refuses',
  approvals: 'Asks before changes',
  steps: 'Model calls per turn',
  memory: 'Notes it reads',
  tags: 'Tags',
  menuIcon: 'Menu icon',
} as const
type Label = keyof typeof labels

const listed = (values: ReadonlyArray<string>, none: string) => (values.length === 0 ? none : values.join(', '))

const toolRows = (tools: ToolPolicy | undefined) => {
  const policy = tools === undefined || tools === 'inherit' ? {} : tools
  return {
    allow: policy.allow === undefined ? "All of the agent's tools" : listed(policy.allow, 'None'),
    deny: listed(policy.deny ?? [], 'None'),
    rules: listed(
      (policy.rules ?? []).map(rule => `${rule.tool}${rule.match === '' ? '' : ` matching ${rule.match}`} (${rule.reason}; to allow it: ${rule.grant})`),
      'None',
    ),
  }
}

/** Everything a preset decides, in words, with what holds where it says nothing. */
const wordsOf = (preset: Definition) =>
  ({
    name: preset.name,
    description: preset.description === '' ? 'None' : preset.description,
    instructions: preset.instructions === '' ? 'None' : preset.instructions,
    model: preset.model ?? "The agent's own",
    ...toolRows(preset.tools),
    approvals: preset.approvals === 'ask' ? 'Before every change' : "The agent's own setting",
    steps: preset.budget?.maxSteps === undefined ? "The agent's own limit" : `At most ${preset.budget.maxSteps}`,
    memory: preset.memory === 'own' ? 'Only its own' : 'All shared notes',
    tags: listed(preset.tags ?? [], 'None'),
    menuIcon: preset.icon ?? 'Robot',
  }) satisfies Record<Label, string>

/** What a thread runs with when no preset applies. */
const noPreset: Definition = { name: 'No preset', description: '', instructions: '' }

const every = Struct.keys(labels)
/** What a thread notices when its preset changes: not the texts and signs a menu shows. */
const working = every.filter(label => label !== 'description' && label !== 'tags' && label !== 'menuIcon')

/** One row for each thing that differs; `null` on a side: there is no such preset there. */
const differences = (options: { readonly now: Definition | null; readonly after: Definition | null; readonly fields?: ReadonlyArray<Label> }) => {
  const now = options.now === null ? null : wordsOf(options.now)
  const after = options.after === null ? null : wordsOf(options.after)

  return (options.fields ?? every).flatMap((field): ReadonlyArray<Row> => {
    const row = { label: labels[field], now: now?.[field] ?? 'Does not exist', after: after?.[field] ?? 'Does not exist' }
    return row.now === row.after ? [] : [row]
  })
}

const threadsNote = (count: number | null) =>
  count === null
    ? 'How many threads this touches could not be counted.'
    : count === 0
      ? 'No open thread uses it now.'
      : `Touches ${count === 1 ? '1 open thread' : `${count} open threads`} now, from the next turn on.`

type NotesNow = NonNullable<ProposedChange['notesNow']>

/** Whom a change reaches as it is read now: threads by count, agents by name. */
export interface Reach {
  /** `null`: the threads could not be read. */
  readonly threads: number | null
  readonly agents: ReadonlyArray<string>
}

const reachNotes = (reach: Reach) => [
  threadsNote(reach.threads),
  ...(reach.agents.length === 0 ? [] : [`Agents set to this preset: ${reach.agents.join(', ')}.`]),
]

const stampOf = (...parts: ReadonlyArray<unknown>) => JSON.stringify(parts)

/** Another preset for one thread, or for every thread that follows the default (`threadId: null`). */
const switched = (options: {
  readonly threadId: string | null
  readonly choice: string
  /** What holds now, as the setting names it. */
  readonly current: string | null
  readonly now: PresetEntry | null
  readonly after: PresetEntry | null
  readonly notes: ReadonlyArray<string>
  readonly notesNow?: NotesNow
}): ProposedChange => {
  const name = options.after?.name ?? noPreset.name
  return {
    title:
      options.threadId === null
        ? options.after === null
          ? 'Run threads with no preset by default'
          : `Make "${name}" the default preset`
        : options.after === null
          ? 'Run this thread with no preset'
          : `Switch this thread to the preset "${name}"`,
    target: options.threadId === null ? 'agent-presets:default' : `agent-presets:thread:${options.threadId}`,
    stamp: stampOf('switch', options.choice, options.current, options.now, options.after),
    rows: [
      ...(options.now?.id === options.after?.id ? [] : [{ label: 'Preset', now: options.now?.name ?? noPreset.name, after: name }]),
      ...differences({ now: options.now ?? noPreset, after: options.after ?? noPreset, fields: working.filter(field => field !== 'name') }),
    ],
    notes: options.notes,
    ...(options.notesNow === undefined ? {} : { notesNow: options.notesNow }),
  }
}

const verbs = { create: 'Create', update: 'Change', remove: 'Remove', disable: 'Hide', enable: 'Show' } as const

/** A preset written, deleted, hidden or shown again. */
const edited = (options: {
  readonly verb: keyof typeof verbs
  readonly id: string
  readonly now: PresetEntry | null
  readonly after: Definition | null
  /** Where the file is written or deleted. */
  readonly place?: string | undefined
  readonly notesNow: NotesNow
}): ProposedChange => {
  const { verb, now, after } = options
  const hides = verb === 'disable' || verb === 'enable'
  return {
    title: `${verbs[verb]} the preset "${(now ?? after)?.name ?? options.id}"${verb === 'enable' ? ' again' : ''}`,
    target: `agent-presets:preset:${options.id}`,
    stamp: stampOf(verb, now, after, options.place ?? null),
    rows: hides
      ? [
          {
            label: 'Can be chosen',
            now: now?.active === 'disabled' ? 'No' : 'Yes',
            after: verb === 'enable' ? 'Yes' : 'No: a thread set to it stops with an error until it is shown again',
          },
        ]
      : differences({ now, after }),
    notes: options.place === undefined ? [] : [`File: ${options.place}`],
    notesNow: options.notesNow,
  }
}

/** What a person reads when an agent asks to change a preset: what holds now beside what would hold after a yes. */
export class PresetChanges {
  static readonly switched = switched
  static readonly edited = edited
  static readonly reachNotes = reachNotes
}
