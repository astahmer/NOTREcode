import { redactedArguments } from '@notrecode/threads/contracts'
import { Array, Record, Schema } from 'effect'
import type { FireRow, TriggerRow, WakeWords } from './trigger-reads.ts'

const said = 'a command'
const commandField = 'command'
/** A thread that a call names is no part of what it runs: whoever reads the trigger reads that thread. */
const threadField = /threads?(?:ids?)?$/iu
/** What says which call it is, of one that starts a program. */
const callFields = new Set(['_tag', 'kind', 'operation', 'operationId'])
/** The name `wake.me` gives a trigger it is given no name for: what it watches, cut at a length, so perhaps half a command. */
const armedName = /^(wake \S+ on (?:poll|script)) .*$/su
/** What a fire of a source that runs a command says of itself, also once the trigger watches something else. */
const commandReason = /^(?:would fire on |the )?(?:poll|script)(?:: | source stopped)/u

const isList = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value)
const textsIn = (value: Schema.Json): ReadonlyArray<string> => {
  if (typeof value === 'string') return value === '' ? [] : [value]
  if (value === null || typeof value !== 'object') return []
  return isList(value) ? value.flatMap(textsIn) : Object.entries(value).flatMap(([field, each]) => (threadField.test(field) ? [] : textsIn(each)))
}
/** What names something to run: a command line, or the executable a source starts in place of its own. */
const runFields = new Set([commandField, 'executable', 'gh'])
/**
 * The operations that start a program or a shell, or type into one, whatever field its text is in; and those that set
 * another trigger or a run going, which may do so.
 */
const programs = new Set<Schema.Json>([
  'codemode.run',
  'federation.spread',
  'fleet.run',
  'pools.execute',
  'pools.use',
  'processes.input',
  'processes.restart',
  'processes.start',
  'runs.start',
  'secrets.run',
  'shell.run',
  'terminal.input',
  'terminal.open',
  'terminal.run',
  'triggers.enable',
  'triggers.runNow',
  'workers.remote.run',
])
/** The operations that make the call their input names. */
const callers = new Set<Schema.Json>(['envelopes.invoke', 'peers.ask', 'peers.call', 'tools.call', 'web.serverInvoke'])
const isTemplate = Schema.is(Schema.String.check(Schema.isPattern(/\{\{.*\}\}/su)))
/** An action that names its operation only when it fires may start any of them. A run's kind is named as its operation is. */
const startsProgram = ({ _tag, kind, operation, operationId, input }: { readonly [field: string]: Schema.Json }) =>
  [operation, operationId, ...(_tag === 'StartRun' ? [kind] : [])].some(
    id => id !== undefined && ((callers.has(id) && isTemplate(input)) || programs.has(id) || isTemplate(id)),
  )
/** Whether a field holds what is run: by its own name, or because its call starts a program. */
const holdsRun = (value: { readonly [field: string]: Schema.Json }) => {
  const starts = startsProgram(value)
  return (field: string) => runFields.has(field) || (starts && !callFields.has(field))
}
const runsSomething = (value: Schema.Json): boolean => {
  if (value === null || typeof value !== 'object') return false
  if (isList(value)) return value.some(runsSomething)
  return startsProgram(value) || Object.entries(value).some(([field, each]) => (runFields.has(field) && textsIn(each).length > 0) || runsSomething(each))
}
/** The texts of what a source or an action runs. */
const commandsIn = (value: Schema.Json): ReadonlyArray<string> => {
  if (value === null || typeof value !== 'object') return []
  if (isList(value)) return value.flatMap(commandsIn)
  const isRun = holdsRun(value)
  return Object.entries(value).flatMap(([field, each]) => (isRun(field) ? textsIn(each) : commandsIn(each)))
}
const textsReplaced = (value: Schema.Json, words: (text: string) => string): Schema.Json => {
  if (typeof value === 'string') return words(value)
  if (value === null || typeof value !== 'object') return value
  return isList(value) ? value.map(each => textsReplaced(each, words)) : Record.map(value, each => textsReplaced(each, words))
}
const withoutCommands = (value: Schema.Json): Schema.Json => {
  if (value === null || typeof value !== 'object') return value
  if (isList(value)) return value.map(withoutCommands)
  const isRun = holdsRun(value)
  return Record.map(value, (each, field) => (isRun(field) ? redactedArguments : withoutCommands(each)))
}
const runsIn = ({ source, action }: Pick<TriggerRow, 'source' | 'action'>) => runsSomething(source) || runsSomething(action)
const commandsOf = ({ source, action }: TriggerRow) => [...commandsIn(source), ...commandsIn(action)]
const isArmedName = Schema.is(Schema.String.check(Schema.isPattern(armedName)))

/** What a trigger and its fires say to who may not know the command it runs: that there is one, and everything else. */
export class WatchedCommands {
  static readonly inTrigger = (row: TriggerRow) => runsIn(row) || isArmedName(row['name'])

  /** Whether whoever sets the trigger up has a command run for them, each time it looks or fires. */
  static readonly runsIn = runsIn

  /** Whether a fire runs one; what the source runs, it runs by itself. */
  static readonly runsInAction = ({ action }: Pick<TriggerRow, 'action'>) => runsSomething(action)

  /** The same words in a text another row says about the trigger: its name, what it watches and the commands themselves. */
  static readonly hideInText = (text: string, row: TriggerRow) => {
    const hidden = WatchedCommands.hideInTrigger(row)
    const named = ['name', 'title', 'summary'].reduce((words, field) => {
      const [before, after] = [row[field], hidden[field]]
      return typeof before === 'string' && before !== '' && typeof after === 'string' ? words.replaceAll(before, after) : words
    }, text)
    return commandsOf(row).reduce((words, command) => words.replaceAll(command, said), named)
  }

  /** What a wake says by itself: what its source printed is left to the trigger's fires, any other event is said without the command. */
  static readonly hideInWake = ({ triggerId, name, event }: WakeWords, trigger: TriggerRow | undefined) => {
    if (trigger !== undefined && !runsSomething(trigger.source))
      return { name: WatchedCommands.hideInText(name, trigger), event: textsReplaced(event, text => WatchedCommands.hideInText(text, trigger)) }
    const summary = `what its command said is in triggers.history (id ${triggerId}), for whoever may approve in its thread`
    return { name: trigger === undefined ? said : WatchedCommands.hideInText(name, trigger), event: { key: null, subject: null, summary, data: {} } }
  }

  static readonly inFire = (fire: FireRow, trigger: TriggerRow | undefined) =>
    (trigger !== undefined && runsIn(trigger)) || isArmedName(fire['triggerName']) || (typeof fire['reason'] === 'string' && commandReason.test(fire['reason']))

  static readonly hideInTrigger = (row: TriggerRow): TriggerRow => {
    const commands = commandsOf(row)
    const words = <Value>(value: Value) =>
      typeof value === 'string' ? commands.reduce<string>((text, command) => text.replaceAll(command, said), value.replace(armedName, `$1 ${said}`)) : value
    return {
      ...Record.map(row, (value, field) => (field === 'name' || field === 'title' || field === 'summary' ? words(value) : value)),
      source: withoutCommands(row.source),
      action: withoutCommands(row.action),
    }
  }

  /** What the command printed is in the event, the reason and what the action made of it. */
  static readonly hideInFire = (fire: FireRow, trigger: TriggerRow | undefined): FireRow => ({
    ...fire,
    triggerName: trigger === undefined ? said : WatchedCommands.hideInTrigger(trigger)['name'],
    reason: 'this trigger runs a command: whoever may approve in its thread sees why',
    dedupKey: null,
    event: { key: null, subject: null, summary: said, data: {} },
    result: null,
  })
}
