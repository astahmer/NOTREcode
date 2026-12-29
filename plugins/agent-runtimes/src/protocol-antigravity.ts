import { Duration, Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { antigravityProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalProtocol, ExternalProtocolArgs } from '@notrecode/agent-runtime-contracts/protocol'
import { LeftoverLine, leftoverTool } from './leftover-work.ts'
import { jsonOf, short } from '@notrecode/agent-runtime-contracts/protocol-lines'
import { cliActivity } from './tool-views.ts'

/**
 * `agy -p --output-format stream-json` (Antigravity CLI 1.5.32, recorded) writes one `{ event, <event>: … }` line per
 * event: `init` names the conversation (and the model, when `--model` chose one), `step_update` reports each step as it
 * goes ACTIVE then DONE or ERROR, and `result` closes the turn with its whole answer, status and usage.
 */
const Init = Schema.Struct({
  event: Schema.Literal('init'),
  conversation_id: Schema.String,
  init: Schema.Struct({ model: Schema.optionalKey(Schema.String) }),
})

const ToolInfo = Schema.Struct({
  name: Schema.String,
  parameters: Schema.optionalKey(Schema.Json),
  output: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})

const Step = Schema.Struct({
  event: Schema.Literal('step_update'),
  step_update: Schema.Struct({
    conversation_id: Schema.String,
    step_index: Schema.Number,
    state: Schema.String,
    step_type: Schema.String,
    tool_info: Schema.optionalKey(ToolInfo),
  }),
})

const Usage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Number),
  output_tokens: Schema.optionalKey(Schema.Number),
  thinking_tokens: Schema.optionalKey(Schema.Number),
  cache_read_tokens: Schema.optionalKey(Schema.Number),
})

const Result = Schema.Struct({
  event: Schema.Literal('result'),
  result: Schema.Struct({
    conversation_id: Schema.String,
    status: Schema.String,
    response: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Schema.String),
    usage: Schema.optionalKey(Usage),
    denied_actions: Schema.optionalKey(Schema.Array(Schema.Struct({ action: Schema.String }))),
  }),
})

const AntigravityLine = Schema.Union([Init, Step, Result, LeftoverLine, Schema.Struct({ event: Schema.String })])
const decodeLine = Schema.decodeUnknownOption(AntigravityLine)

const whole = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.trunc(value)))

/** A step index restarts in no conversation, but two conversations share indexes: the pair names one call. */
const callIdOf = (step: typeof Step.Type.step_update) => `${step.conversation_id}#${step.step_index}`

const stepEvents = (step: typeof Step.Type.step_update): ReadonlyArray<ExternalEvent> => {
  const tool = step.tool_info
  if (step.step_type !== 'tool' || tool === undefined) return []
  if (step.state === 'ACTIVE') return [{ _tag: 'ToolCall', callId: callIdOf(step), tool: tool.name, input: tool.parameters ?? null }]
  if (step.state === 'DONE') return [{ _tag: 'ToolResult', callId: callIdOf(step), output: { output: tool.output ?? null, error: null }, isError: false }]
  if (step.state === 'ERROR')
    return [{ _tag: 'ToolResult', callId: callIdOf(step), output: { output: null, error: tool.error?.message ?? null }, isError: true }]
  return []
}

/**
 * The answer is `result.response`, every text step of the turn joined: the `text_delta` pieces a step streams would each
 * become a message part of their own. Usage counts the whole prompt in `inputTokens` (agy reports cache reads beside
 * its uncached `input_tokens`) and thinking with the output, which `output_tokens` leaves out.
 */
const resultEvents = (result: typeof Result.Type.result): ReadonlyArray<ExternalEvent> => {
  const events: Array<ExternalEvent> = []
  const response = result.response ?? ''
  if (response.trim() !== '') events.push({ _tag: 'Text', text: response })
  const usage = result.usage
  if (usage !== undefined && whole(usage.input_tokens) + whole(usage.output_tokens) > 0)
    events.push({
      _tag: 'Usage',
      provider: antigravityProtocolId,
      model: null,
      inputTokens: whole(usage.input_tokens) + whole(usage.cache_read_tokens),
      outputTokens: whole(usage.output_tokens) + whole(usage.thinking_tokens),
      cachedTokens: whole(usage.cache_read_tokens),
      // A subscription turn names no price: reporting one would invent it.
      costMicros: 0,
    })
  if (result.status === 'ERROR') events.push({ _tag: 'Failure', message: short(result.error ?? 'agy reported an error', 2_000) })
  else if (response.trim() === '' && (result.denied_actions ?? []).length > 0) {
    const denied = (result.denied_actions ?? []).map(action => action.action).join(', ')
    events.push({ _tag: 'Failure', message: `permission denied: headless agy cannot ask before ${denied}` })
  }
  return events
}

const leftoverEvents = (leftover: typeof LeftoverLine.Type.leftover): ReadonlyArray<ExternalEvent> =>
  leftover._tag === 'Waiting'
    ? [{ _tag: 'Leftover' }]
    : [
        {
          _tag: 'Failure',
          message: `Antigravity finished its work but did not end: it held its answer back for ${Duration.format(Duration.millis(leftover.waitedMs))} while it waited for a command it had left running, and printed nothing after NOTREcode stopped that command. Send a message to go on in the same thread and ask for the answer again`,
        },
      ]

const antigravityEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  const decoded = decodeLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  if ('init' in value) {
    const model = value.init.model
    return Option.some([{ _tag: 'Session', sessionId: value.conversation_id }, ...(model === undefined ? [] : [{ _tag: 'Model' as const, model }])])
  }
  if ('step_update' in value) return Option.some(stepEvents(value.step_update))
  if ('leftover' in value) return Option.some(leftoverEvents(value.leftover))
  if ('result' in value) return Option.some(resultEvents(value.result))
  return Option.some([])
}

/**
 * `--print` takes the next argument as its value, so a prompt that starts with `-` stays a prompt.
 * A headless turn cannot ask, so agy denies a tool it would ask about; only a full-access thread skips that check.
 */
const effortSuffix = /-(?:none|low|medium|high|xhigh|max)$/

/** agy refuses `--effort` for these: "--effort is not supported for model" (1.6.2). A default effort still reaches them. */
const takesNoEffort = /^gemini-pro-orchestrator(?:-|$)/

/** agy refuses an id that names one effort beside `--effort` naming another, so a chosen effort takes the id's place. */
const modelArgs = (input: ExternalProtocolArgs) => {
  if (input.effort == null || (input.model != null && takesNoEffort.test(input.model))) return input.model == null ? [] : ['--model', input.model]
  return [...(input.model == null ? [] : ['--model', input.model.replace(effortSuffix, '')]), '--effort', input.effort]
}

const antigravityArgs = (input: ExternalProtocolArgs) => [
  ...(input.prompt.startsWith('-') ? [`--print=${input.prompt}`] : ['--print', input.prompt]),
  '--output-format',
  'stream-json',
  ...modelArgs(input),
  ...(input.fullAccess ? ['--dangerously-skip-permissions'] : []),
  ...(input.directories ?? []).flatMap(directory => ['--add-dir', directory]),
  ...(input.sessionId === null ? [] : ['--conversation', input.sessionId]),
]

const antigravityFailureHint =
  'Sign agy in with `agy login` and check its quota with `agy usage`; `agy models` lists the model ids the runtime option { model } takes.'

/** `agy --print <prompt> --output-format stream-json [--model <id>] [--effort <e>] [--dangerously-skip-permissions] [--conversation <id>]`, no stdin. */
export const antigravityProtocol: ExternalProtocol = {
  id: antigravityProtocolId,
  binary: 'agy',
  testedVersions: ['1.5.32'],
  defaultModel: 'antigravity',
  // For a model AI accounts keeps no levels for, or an id that names its own: `--effort` takes these.
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  args: antigravityArgs,
  stdin: () => null,
  parseLine: antigravityEvents,
  failureHint: antigravityFailureHint,
  // agy 1.2.7 to 1.6.1: "root agent idle; waiting for 1 background task(s) to finish" (antigravity-cli#2541).
  leftoverNotice: 'root agent idle; waiting for',
  toolViews: [
    { tool: 'run_command', label: 'Run', summary: ['{input.CommandLine}'], activity: cliActivity.ran },
    { tool: leftoverTool, label: 'A command left running after the answer' },
  ],
  resultLine: line => Option.exists(Option.flatMap(jsonOf(line), decodeLine), decoded => 'result' in decoded),
}
