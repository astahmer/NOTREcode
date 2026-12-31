import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import type { ExternalProtocol, ExternalProtocolArgs } from '@notrecode/agent-runtime-contracts/protocol'
import { jsonOf, short } from '@notrecode/agent-runtime-contracts/protocol-lines'

/**
 * Command Code's official CLI (`cmd`, npm `command-code` 1.93.6) in its documented headless mode. Pinned against
 * https://commandcode.ai/docs/headless (NDJSON, `-p`, `--output-format json`, `--model`, `--resume`, exit codes) and
 * https://commandcode.ai/docs/reference/cli/models (`--list-models`, `-m`/`--model`, ids like `deepseek/deepseek-v4.1-flash`
 * and short names like `claude-sonnet-5`). The CLI is not installed on this machine, so no live turn was verified here:
 * see the runtime README for what is claimed and what is not.
 */

/** The agent and protocol id this adapter registers. */
export const commandcodeAgentId = 'commandcode'
export const commandcodeProtocolId = 'commandcode'

/**
 * The model a Command Code turn runs when nothing selected one: the CLI's own documented default. An id of its own catalog,
 * never another provider's, because `-m` accepts only ids `cmd --list-models` prints.
 */
const commandcodeDefaultModel = 'deepseek/deepseek-v4.1-flash'

/**
 * The key variable the CLI reads at startup (docs: "The CLI reads the env var at startup and uses it as the auth token …
 * It overrides any local authentication method", so it also outranks `~/.commandcode/auth.json`). The runtime sets it from
 * the leased account's secret, in the child only.
 */
export const commandcodeKeyVariable = 'COMMAND_CODE_API_KEY'

/** The spelling an earlier DSH port read: cleared so an exported one can never outrank the account's own key. */
export const commandcodeLegacyKeyVariable = 'COMMANDCODE_API_KEY'

/** One `AgentEvent` frame: a shape this adapter recognizes and, because its `event.type` set is open, maps to nothing. */
const CommandCodeFrame = Schema.Struct({
  type: Schema.Literal('event'),
  event: Schema.Struct({ type: Schema.String, error: Schema.optionalKey(Schema.Json) }),
})

/**
 * The one final line every headless run ends with. `sessionId` and `stopReason` are optional in the documented contract (a
 * run that fails before a session is resolved omits them), and `usage` is documented only as an object: its token fields
 * are not named anywhere, so this adapter reports no token counts rather than guessing at them.
 */
const CommandCodeResult = Schema.Struct({
  type: Schema.Literal('result'),
  subtype: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
  stopReason: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(Schema.Json),
  durationMs: Schema.optionalKey(Schema.Number),
  finalText: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Json),
})

const CommandCodeLine = Schema.Union([CommandCodeFrame, CommandCodeResult])
const decodeLine = Schema.decodeUnknownOption(CommandCodeLine)

/** The CLI's own words for a failed run: its `error` field is a string or an object with a message, else the subtype. */
const errorText = (error: Schema.Json | undefined, subtype: string): string => {
  if (typeof error === 'string' && error.trim() !== '') return short(error, 2_000)
  if (typeof error === 'object' && error !== null && !Array.isArray(error) && 'message' in error && typeof error.message === 'string')
    return short(error.message, 2_000)
  return `the Command Code run ended with subtype ${subtype}`
}

/**
 * The event that marks this protocol's terminal line. The result line always carries `usage`, so a `Usage` event is what a
 * completed turn produces whatever its answer was; `runExternalProcess` fails a turn that ends without one (a release
 * printing text, a stream cut before the result) instead of completing with nothing. Token counts stay 0: the field names
 * inside `usage` are not part of the documented contract, so the turn records no usage rather than an invented one.
 */
const commandcodeTerminalEvent: ExternalEvent['_tag'] = 'Usage'

/** The terminal event each protocol of this package requires before its turn counts as answered, by protocol id. */
export const terminalEvents: ReadonlyMap<string, ExternalEvent['_tag']> = new Map([[commandcodeProtocolId, commandcodeTerminalEvent]])

/**
 * One stdout line: the documented event frames carry nothing this adapter maps (their `event.type` set is open and
 * forward-compatible), the final result line carries the answer, the session, the usage marker and a failure if it says so.
 */
const commandcodeEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  const decoded = decodeLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  // The result line of a failed run carries only the CLI's generic wording (`Authentication failed. Please run "cmd
  // login" first.`); the server's own reason (`Your API key has expired.`) is on this frame alone.
  if (value.type === 'event') {
    if (value.event.type !== 'run_error') return Option.some([])
    const message = errorText(value.event.error, value.event.type)
    return Option.some([{ _tag: 'Failure', message, cause: true }])
  }
  const events: Array<ExternalEvent> = []
  if (value.sessionId !== undefined && value.sessionId !== '') events.push({ _tag: 'Session', sessionId: value.sessionId })
  const text = value.finalText ?? ''
  if (text.trim() !== '') events.push({ _tag: 'Text', text })
  // The result line's own marker: emitted for every result, whatever it answered.
  events.push({ _tag: 'Usage', provider: commandcodeProtocolId, model: null, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costMicros: 0 })
  if (value.subtype === 'error') events.push({ _tag: 'Failure', message: errorText(value.error, value.subtype) })
  return Option.some(events)
}

/**
 * `cmd -p <prompt> --output-format json [--model <id>] [--resume <session>]`. No permission flag is ever passed: headless
 * runs block file writes, edits and shell commands by default (docs, Headless Mode › Permissions), which is the read-only
 * policy this runtime runs, and `--yolo` is never added even on a full-access thread. `--resume` is the documented way to
 * continue a specific headless session; a bare `--resume` (no id) errors in print mode, so it is only passed with one.
 */
const commandcodeArgs = (input: ExternalProtocolArgs) => [
  ...(input.prompt.startsWith('-') ? [`--print=${input.prompt}`] : ['-p', input.prompt]),
  '--output-format',
  'json',
  ...(input.model === undefined || input.model === null ? [] : ['--model', input.model]),
  ...(input.sessionId === null ? [] : ['--resume', input.sessionId]),
]

/**
 * The way out of a failed turn, in the person's words: the CLI's own model listing for a rejected id, the account for a
 * refused key, and the exact reason a tool was denied.
 */
const commandcodeFailureHint =
  "Check that the account's key resolves (`notre accounts status <account>`), and that the model id is one `cmd --list-models` prints; a headless turn refuses every write and shell call unless the run was started with `--yolo`, which this runtime never passes."

/** `cmd -p <prompt> --output-format json [--model <id>] [--resume <session>]`, prompt in argv, no stdin. */
export const commandcodeProtocol: ExternalProtocol = {
  id: commandcodeProtocolId,
  binary: 'cmd',
  defaultModel: commandcodeDefaultModel,
  args: commandcodeArgs,
  stdin: () => null,
  parseLine: commandcodeEvents,
  failureHint: commandcodeFailureHint,
}
