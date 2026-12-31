import type { StepAction, TriggerAction, TriggerSource } from '@notrecode/runtime-contracts/trigger-spec'
import type { CarriedCall } from '@notrecode/kernel/operation'
import { Option, Schema } from 'effect'
import type { WakeInput } from './contracts.ts'
import type { Json } from './template.ts'

/** `shell.run` (`@notrecode/tools-core`), by id: triggers work without it. */
const shellRun = 'shell.run'
/** Programs that call other operations by id; what they call is only known when they run, so arming one asks as a command does. */
const programs = new Set(['codemode.run'])
/** The one call that forwards to another tool named in its input. */
const forwards = 'tools.call'

/** What a source's own settings may name to run: `poll` and `script` a command, `vcs` and `github.pr` another executable. */
const Runs = Schema.Struct({
  command: Schema.optionalKey(Schema.String),
  executable: Schema.optionalKey(Schema.String),
  gh: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  every: Schema.optionalKey(Schema.String),
})
const decodeRuns = Schema.decodeUnknownOption(Runs)
const Forwarded = Schema.Struct({ operation: Schema.String, input: Schema.optionalKey(Schema.Json) })
const decodeForwarded = Schema.decodeUnknownOption(Forwarded)

/** A call a trigger makes once it is armed. `key` tells whether an edit left it alone. */
export interface ArmedCall extends CarriedCall {
  readonly key: string
  /** The operation a kept approval must be for: a yes to commands is not one to programs. */
  readonly asksAs: string
  /** Made by the action when it fires, as the trigger; a source's command runs while the trigger is on. */
  readonly atFire: boolean
}

/** Never cut: the inbox and `notre runs approve` show this sentence alone, and a yes is for all of it. A line break is a mark, since it ends a command. */
const onOneLine = (text: string) => text.trim().replaceAll(/\s*\n\s*/gu, ' ⏎ ')

/** `shell.run` takes a folder below the root only; another folder is named in the note. */
const insideRoot = (cwd: string) => !cwd.startsWith('/') && !cwd.startsWith('~') && !cwd.split(/[/\\]/u).includes('..')

const ofSource = (source: TriggerSource): ReadonlyArray<ArmedCall> =>
  Option.match(decodeRuns(source.config), {
    onNone: () => [],
    onSome: ({ command, executable, gh, cwd, every }) => {
      const runs = command ?? executable ?? gh
      if (runs === undefined || runs.trim() === '') return []
      const how =
        source.type === 'script' ? 'keeps this command running and acts on every line it prints' : `runs this command again and again, every ${every ?? '1m'}`
      return [
        {
          operation: shellRun,
          input: cwd !== undefined && insideRoot(cwd) ? { command: runs, cwd } : { command: runs },
          note: `this trigger ${how}, without asking again: ${onOneLine(runs)}${cwd === undefined ? '' : ` (in ${cwd})`}`,
          key: JSON.stringify([source.type, runs, cwd ?? null]),
          asksAs: shellRun,
          atFire: false,
        },
      ]
    },
  })

const ofInvoke = (operation: string, input: Json, thread: string | null): ReadonlyArray<ArmedCall> => {
  const forwarded = operation === forwards ? decodeForwarded(input) : Option.none()
  if (Option.isSome(forwarded)) return ofInvoke(forwarded.value.operation, forwarded.value.input ?? {}, thread)
  const text = JSON.stringify(input)
  const own = {
    note: `this trigger runs ${operation} each time the trigger runs, without asking again: ${text}`,
    key: JSON.stringify([operation, input, thread]),
    asksAs: operation,
    atFire: true,
  }
  const program = programs.has(operation) ? [{ ...own, operation: shellRun, input: { command: `${operation} ${text}` } }] : []

  return [{ ...own, operation, input }, ...program]
}

/** The calls a trigger with this source and action makes: its source's command, and each operation its action invokes. */
const ofTrigger = (spec: { readonly source?: TriggerSource | undefined; readonly action?: TriggerAction | undefined }): ReadonlyArray<ArmedCall> => {
  const { source, action } = spec
  const steps: ReadonlyArray<StepAction> = action === undefined ? [] : action._tag === 'Steps' ? action.steps : [action]
  // The first wake names the thread every step runs in.
  const thread = steps.find(step => step._tag === 'Wake')?.threadId ?? null

  return [
    ...(source === undefined ? [] : ofSource(source)),
    ...steps.flatMap(step => (step._tag === 'Invoke' ? ofInvoke(step.operation, step.input, thread) : [])),
  ]
}

/** The command a `wake.me` watches; every other wake runs none. */
const ofWake = (input: WakeInput): ReadonlyArray<ArmedCall> => {
  const command = input.target?.trim() ?? ''
  if (input.on !== 'poll' && input.on !== 'script') return []

  return ofSource({ type: input.on, config: input.every === undefined ? { command } : { command, every: input.every } })
}

/** What a trigger runs once it is armed, read from the trigger alone. */
export class ArmedCalls {
  static readonly ofTrigger = ofTrigger
  static readonly ofWake = ofWake
  static readonly shellRun = shellRun
  /** A call whose input cannot be read before the fire fills its templates in, as a command `shell.run` can judge. */
  static readonly asCommand = (call: ArmedCall): Json => ({ command: `${call.operation} ${JSON.stringify(call.input)}` })
}
