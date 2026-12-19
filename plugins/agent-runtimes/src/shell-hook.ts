import { shellGuard } from '@notrecode/tools-core/contracts'
import { Effect, Option, Schema } from 'effect'

/**
 * The fields of a Claude Code or Codex hook's stdin this hook reads. Both CLIs send `hook_event_name`, `tool_name`,
 * `tool_input.command` and `tool_use_id` for their Bash tool; a Codex `command` may arrive as an argument list.
 */
const HookInput = Schema.Struct({
  hook_event_name: Schema.String,
  session_id: Schema.optionalKey(Schema.String),
  tool_use_id: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  tool_input: Schema.optionalKey(Schema.Struct({ command: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])) })),
})

const decodeHookInput = Schema.decodeUnknownOption(Schema.fromJsonString(HookInput))

const releaseEvents = new Set(['PostToolUse', 'PostToolUseFailure'])

const disableHint = 'If the guard itself is broken, turn the hook off for launched sessions: notre config set agent-runtimes.shellHook false.'

/** What the hook does with one stdin: ask the guard for a slot, give one back, or nothing (an event it does not watch). */
type ShellHookStep =
  | { readonly _tag: 'Claim'; readonly command: string; readonly key: string; readonly cwd: string | undefined }
  | { readonly _tag: 'Release'; readonly key: string }
  | { readonly _tag: 'Deny'; readonly reason: string }
  | { readonly _tag: 'Ignore' }

const commandOf = (command: string | ReadonlyArray<string>) => (typeof command === 'string' ? command : command.join(' '))

const shellHookStep = (stdin: string): ShellHookStep => {
  const decoded = decodeHookInput(stdin)
  // A Pre hook that cannot read its input denies: Codex runs the command when its hook fails, so silence would let it past.
  if (Option.isNone(decoded))
    return { _tag: 'Deny', reason: `the NOTREcode shell guard could not read this hook's input, so it refused the command. ${disableHint}` }
  const input = decoded.value
  const command = input.tool_input?.command === undefined ? undefined : commandOf(input.tool_input.command)
  const key = input.tool_use_id ?? `${input.session_id ?? 'session'}:${command ?? ''}`
  if (releaseEvents.has(input.hook_event_name)) return { _tag: 'Release', key }
  if (input.hook_event_name !== 'PreToolUse' || command === undefined) return { _tag: 'Ignore' }

  return { _tag: 'Claim', command, key, cwd: input.cwd }
}

/** The PreToolUse answer both CLIs read on stdout to refuse the call, with the reason the model sees. */
const denyOutput = (reason: string) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

/** A refusal and its way out as two sentences, whether or not the message already ends its own. */
const sentences = (message: string, hint: string) => `${message.replace(/[.\s]+$/u, '')}. ${hint}`

/** The kernel call one step needs, through whatever invokes `shell.guard` (the CLI's caller, a test's kernel). */
export interface ShellGuardCall<E> {
  readonly guard: (input: typeof shellGuard.input.Type) => Effect.Effect<typeof shellGuard.output.Type, E>
  /** The message and the way out of a failed call: a refusal by a guard (the local-main guard) or an unreachable kernel. */
  readonly explain: (error: E) => { readonly message: string; readonly hint: string }
}

/** What one hook invocation answers: the text to print on stdout (a deny), and whether its claim holds a slot to give back. */
export interface ShellHookAnswer {
  readonly printed: string | undefined
  readonly held: boolean
}

const silent: ShellHookAnswer = { printed: undefined, held: false }
const deny = (reason: string): ShellHookAnswer => ({ printed: denyOutput(reason), held: false })

/**
 * Runs one hook invocation. Nothing it does fails: an error on a Pre event denies the command, and an error giving a slot
 * back is dropped (the lease frees it).
 */
export const runShellHook = <E>(stdin: string, call: ShellGuardCall<E>): Effect.Effect<ShellHookAnswer> => {
  const step = shellHookStep(stdin)
  if (step._tag === 'Ignore') return Effect.succeed(silent)
  if (step._tag === 'Deny') return Effect.succeed(deny(step.reason))
  if (step._tag === 'Release') return call.guard({ _tag: 'Release', key: step.key }).pipe(Effect.ignore, Effect.as(silent))

  return call.guard({ _tag: 'Claim', command: step.command, key: step.key, ...(step.cwd === undefined ? {} : { cwd: step.cwd }) }).pipe(
    Effect.map(result => (result._tag === 'Allowed' ? { printed: undefined, held: result.held } : deny(sentences(result.message, result.hint)))),
    Effect.catch(error => {
      const explained = call.explain(error)
      return Effect.succeed(deny(sentences(explained.message, explained.hint)))
    }),
    Effect.catchDefect(defect => Effect.succeed(deny(`the NOTREcode shell guard failed (${String(defect)}), so it refused the command. ${disableHint}`))),
  )
}
