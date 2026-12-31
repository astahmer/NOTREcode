import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { vibeProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalProtocol, ExternalProtocolArgs, ExternalProtocolReport } from '@notrecode/agent-runtime-contracts/protocol'
import { jsonOf, short } from '@notrecode/agent-runtime-contracts/protocol-lines'

/**
 * The model a Vibe turn asks for unless the runtime sets one: DeepSeek V4.1 Flash, Mistral's own API name for it
 * (`deepseek-v4-1-flash-1017`, its model id and its alias in https://docs.mistral.ai/models/deepseek-v4-flash-1017).
 * Vibe 3.x takes it per turn with `--model <alias>`, which only a new session accepts, and never writes it to the
 * user's config.
 */
export const vibeDefaultModel = 'deepseek-v4-1-flash-1017'

/**
 * Vibe 3.x `--output streaming` writes one JSON line per *completed history entry* (app-server `PublicHistoryEntry`),
 * not per model message: `{ type: 'message' | 'reasoning' | 'effect' | 'callback' | 'checkpoint' | 'notice', id, … }`.
 * The stream names neither the session nor the tokens, so `report` reads them from `--output-dir`'s `export.json`.
 *
 * Vibe 1.0.4 (the C0 recording) streams dumps of its own message class instead (`{ role, content, tool_calls, name,
 * tool_call_id }`) and has neither these entries nor `--output-dir` or `--model`; this protocol serves 3.x only, and a
 * 1.0.4 line decodes as unhandled output.
 */
const VibeContentBlock = Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })

const VibeMessage = Schema.Struct({
  type: Schema.Literal('message'),
  id: Schema.String,
  role: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.Array(VibeContentBlock)),
})

const VibeReasoning = Schema.Struct({
  type: Schema.Literal('reasoning'),
  id: Schema.String,
  text: Schema.String,
})

const VibeEffect = Schema.Struct({
  type: Schema.Literal('effect'),
  id: Schema.String,
  // The model's call id; the entry id is the fallback when a server omits it.
  toolCallId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  detail: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.optionalKey(Schema.String),
      toolName: Schema.optionalKey(Schema.String),
      input: Schema.optionalKey(Schema.Json),
    }),
  ),
  state: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.String),
      output: Schema.optionalKey(Schema.Json),
      outputText: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.NullOr(Schema.Struct({ message: Schema.String }))),
      display: Schema.optionalKey(Schema.Struct({ success: Schema.optionalKey(Schema.Boolean) })),
    }),
  ),
})

/** The entries this runtime maps; a callback, a checkpoint or a notice line is recognized and dropped. */
const VibeLine = Schema.Union([
  VibeMessage,
  VibeReasoning,
  VibeEffect,
  Schema.Struct({ type: Schema.Literal('callback'), id: Schema.String }),
  Schema.Struct({ type: Schema.Literal('checkpoint'), id: Schema.String }),
  Schema.Struct({ type: Schema.Literal('notice'), id: Schema.String }),
])
const decodeLine = Schema.decodeUnknownOption(VibeLine)

const effectEvents = (effect: typeof VibeEffect.Type): ReadonlyArray<ExternalEvent> => {
  const detail = effect.detail
  const state = effect.state
  const callId = effect.toolCallId ?? effect.id
  const tool = detail?.toolName ?? detail?.kind ?? 'tool'
  const display = state?.display
  const isError = state?.status === 'failed' || state?.error != null || display?.success === false
  return [
    { _tag: 'ToolCall', callId, tool, input: detail?.input ?? null },
    {
      _tag: 'ToolResult',
      callId,
      output: { output: state?.output ?? state?.outputText ?? null, error: state?.error?.message ?? null },
      isError,
    },
  ]
}

/** One completed entry: the answer's text, its reasoning, or a finished tool call. A user entry echoes the prompt. */
const vibeEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  const decoded = decodeLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  if (value.type === 'message') {
    if (value.role !== undefined && value.role !== 'assistant') return Option.some([])
    const events: Array<ExternalEvent> = []
    for (const block of value.content ?? []) if (block.type === 'text' && block.text !== undefined) events.push({ _tag: 'Text', text: block.text })
    return Option.some(events)
  }
  if (value.type === 'reasoning') return Option.some([{ _tag: 'Reasoning', text: value.text }])
  if (value.type === 'effect') return Option.some(effectEvents(value))
  return Option.some([])
}

const VibeUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Number),
  output_tokens: Schema.optionalKey(Schema.Number),
  cached_input_tokens: Schema.optionalKey(Schema.Number),
})

/**
 * The provider's own error object, as Vibe's HTTP client receives it when the gateway answers instead of the model: the
 * status it failed with survives only as `raw_status_code` inside that envelope (2026-12-01 dogfood, a gateway 502 that
 * arrived as an HTTP 200 body).
 */
const VibeProviderError = Schema.Struct({ error: Schema.Struct({ raw_status_code: Schema.optionalKey(Schema.NullOr(Schema.Number)) }) })
const decodeProviderError = Schema.decodeUnknownOption(VibeProviderError)

const VibeExport = Schema.Struct({
  session_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  usage: Schema.optionalKey(Schema.NullOr(VibeUsage)),
  cost_usd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /**
   * How the turn ended: `finished` when Vibe ran it to its end, another word when a stop or an abort cut it short. A
   * report read after the fact is the only place that distinction survives, so a lost receipt settles on it.
   */
  outcome: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(
    Schema.NullOr(
      // `Json`, not `Number`, for the status the report itself carries: a value this build cannot read is ignored, never
      // a reason to drop the session the report names.
      Schema.Struct({
        message: Schema.String,
        status_code: Schema.optionalKey(Schema.NullOr(Schema.Json)),
        code: Schema.optionalKey(Schema.NullOr(Schema.Json)),
      }),
    ),
  ),
})
const decodeExport = Schema.decodeUnknownOption(VibeExport)

const whole = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.trunc(value)))

const decodeStatus = Schema.decodeUnknownOption(Schema.Int)

/** An HTTP status a report can name, or null for anything this build cannot read as one. */
const httpStatus = (value: Schema.Json | null | undefined): number | null => {
  if (value === null || value === undefined) return null
  const decoded = decodeStatus(value)
  if (Option.isNone(decoded)) return null
  const status = decoded.value
  return status >= 100 && status <= 599 ? status : null
}

/** The `}` closing the JSON object that opens at `start`, or -1 when the text ends inside it. */
const objectEnd = (text: string, start: number): number => {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return index
    }
  }
  return -1
}

const decodeEmbedded = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** The JSON objects an error text carries: Vibe splices the provider's response body into its own message. */
const embeddedObjects = (text: string): ReadonlyArray<Schema.Json> => {
  const found: Array<Schema.Json> = []
  let start = text.indexOf('{')
  while (start !== -1 && found.length < 8) {
    const end = objectEnd(text, start)
    if (end === -1) break
    const decoded = decodeEmbedded(text.slice(start, end + 1))
    if (Option.isSome(decoded)) found.push(decoded.value)
    start = text.indexOf('{', end + 1)
  }
  return found
}

/**
 * The status a terminal Vibe error failed with: the report's own structured one, else the exact `raw_status_code` the
 * provider's envelope records. A bare number in prose is neither, so it never buys a transient claim.
 */
const providerStatus = (failure: { readonly message: string; readonly status_code?: Schema.Json | null }): number | null => {
  const declared = httpStatus(failure.status_code)
  if (declared !== null) return declared
  for (const value of embeddedObjects(failure.message)) {
    const decoded = decodeProviderError(value)
    if (Option.isNone(decoded)) continue
    const recorded = httpStatus(decoded.value.error.raw_status_code)
    if (recorded !== null) return recorded
  }
  return null
}

/** The body Mistral's gateway answers while it has lost its routes: every address is a 404 then, whatever the model. */
const decodeLostRoute = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.Literal('no Route matched with those values') }))

/**
 * Whether a 404 is the gateway having no routes for a moment (seen for up to two minutes on 2026-12-22, work item g5t9m2xw)
 * rather than an unknown model: that one is answered by the API behind the gateway, in other words.
 */
const lostItsRoutes = (failure: { readonly message: string; readonly status_code?: Schema.Json | null }) => {
  const declared = httpStatus(failure.status_code)

  return (declared === null || declared === 404) && embeddedObjects(failure.message).some(value => Option.isSome(decodeLostRoute(value)))
}

/** The codes Vibe 3.2.7 gives an account with no allowance or credit left (`TurnErrorCode.USAGE_LIMIT`, and the refusals it passes through). */
const spentCodes: ReadonlySet<Schema.Json> = new Set(['usage_limit', 'model_billing_denied', 'completion_billing_denied'])

/**
 * The words a turn reads a spent account from (`refusalOf`), kept in front of Vibe's own: its text for this may name no
 * limit ("You're out of Vibe allowance."), and then the turn would fail where another account could take it.
 */
const vibeSpent = (message: string) => (/usage limit/i.test(message) ? message : `Vibe usage limit reached: ${message}`)

/** A page where a response belonged: the gateway's own body, which says nothing about what the turn already did. */
const looksLikeHtml = (text: string) => /<!doctype\s+html|<html[\s>]/i.test(text)

/**
 * The one failure text a provider that is away earns (a 5xx, or a gateway without routes): bounded (no body, no HTML, no
 * token), stable, and honest about the retry — the report proves the provider failed, not that the turn failed before its effects.
 */
const vibeGatewayFailure = (status: number) =>
  `Vibe provider temporarily unavailable (HTTP ${status}); retry the turn once the provider answers, and check any effects it already ran.`

/** An HTML page with no status to classify: no retry claim, and the one next step is to read the session Vibe preserved. */
const vibeMalformedGateway =
  "Vibe's provider answered with an HTML page, not a model response, so this failure cannot be classified; inspect the preserved session with `vibe --resume <session-id>` in the turn's workspace before retrying."

/**
 * `export.json` carries what the stream cannot: the session to resume, the tokens and cost this run spent, and the
 * failure text of a run that ended before answering. A silent outcome (`terminated`, `aborted`) has no error to add. The
 * session and the usage stand whatever the failure is: they are what a caller resumes from and bills against.
 */
const vibeReport = (json: Schema.Json): ReadonlyArray<ExternalEvent> => {
  const decoded = decodeExport(json)
  if (Option.isNone(decoded)) return []
  const exported = decoded.value
  const events: Array<ExternalEvent> = []
  if (exported.session_id !== undefined && exported.session_id !== null) events.push({ _tag: 'Session', sessionId: exported.session_id })
  const usage = exported.usage ?? null
  if (usage !== null && whole(usage.input_tokens) + whole(usage.output_tokens) > 0) {
    const cost = exported.cost_usd ?? 0
    events.push({
      _tag: 'Usage',
      provider: vibeProtocolId,
      model: null,
      inputTokens: whole(usage.input_tokens),
      outputTokens: whole(usage.output_tokens),
      cachedTokens: whole(usage.cached_input_tokens),
      costMicros: Number.isFinite(cost) ? Math.max(0, Math.round(cost * 1_000_000)) : 0,
    })
  }
  const failure = exported.error ?? null
  if (failure !== null && failure.message !== '') {
    const status = providerStatus(failure)
    if (lostItsRoutes(failure)) events.push({ _tag: 'Failure', message: vibeGatewayFailure(404) })
    else if (spentCodes.has(failure.code ?? null) || status === 402) events.push({ _tag: 'Failure', message: short(vibeSpent(failure.message), 2_000) })
    else if (status !== null && status >= 500) events.push({ _tag: 'Failure', message: vibeGatewayFailure(status) })
    else if (status === null && looksLikeHtml(failure.message)) events.push({ _tag: 'Failure', message: vibeMalformedGateway })
    // Auth, quota and every ordinary failure keep the CLI's own text: none of them is a transient provider.
    else events.push({ _tag: 'Failure', message: short(failure.message, 2_000) })
  }
  return events
}

/**
 * Whether the report says Vibe ran its turn to its end. A report it wrote while a signal stopped it says `terminated`
 * (the stop it prints on stderr), so it proves nothing about an answer; absent from an older report, which proves
 * nothing either.
 */
const vibeFinished = (json: Schema.Json): boolean => Option.exists(decodeExport(json), exported => exported.outcome === 'finished')

const vibeReportFile: ExternalProtocolReport = { flag: '--output-dir', file: 'export.json', read: vibeReport, finished: vibeFinished }

const vibeArgs = (input: ExternalProtocolArgs) => [
  ...(input.prompt.startsWith('-') ? [`--prompt=${input.prompt}`] : ['-p', input.prompt]),
  '--output',
  'streaming',
  ...(input.exportDir == null ? [] : [vibeReportFile.flag, input.exportDir]),
  // A remote turn runs in a worker run directory no trust list on that machine names: without `--trust` Vibe ignores
  // the project's AGENTS.md and .agents there. A local turn keeps the person's own trust decision, so this is opt-in.
  ...(input.trustWorkspace === true ? ['--trust'] : []),
  // A headless turn has no user to ask, so an unapproved tool is denied. Only a full-access thread approves every call.
  ...(input.fullAccess ? ['--auto-approve'] : []),
  // `--model` and `--thinking` are a new session's only: a resumed one keeps the model and the level it already ran.
  ...(input.sessionId === null
    ? ['--model', input.model ?? vibeDefaultModel, ...(input.effort == null ? [] : ['--thinking', input.effort])]
    : ['--resume', input.sessionId]),
]

/**
 * A turn Vibe ended itself says so on its last stderr line and exits 3 (`Stopped: terminated` is the stop a signal
 * becomes): it traps the stop instead of dying from it, so its exit code alone reads as a crash (run 0e2208a5, thread
 * 8d5f1805, 2026-12-20: the child had already mailed its result). Anything before that line is a warning it prints anyway.
 */
const vibeStoppedLine = /^Stopped: (?<reason>\S.*)$/

const vibeStoppedBy = (stderr: string): string | null => {
  const last = stderr.split('\n').reduce((kept, line) => (line.trim() === '' ? kept : line.trim()), '')
  return vibeStoppedLine.exec(last)?.groups?.['reason'] ?? null
}

/**
 * `--model` names a model alias the CLI's catalog must know: an unknown one is a usage error (exit 1), so the hint names
 * the way back when the default is not served to this account.
 */
const vibeFailureHint =
  'For the subscription, use Vibe 3.1.5 or newer and run `notre accounts sign-in <account>` (browser sign-in, the default). To pay with API credit once it is spent, add a Mistral API-key account in Settings > Accounts and turn on its Spend API credit switch, off by default (`notre accounts update <account> --spend-credit`); a key the CLI itself holds needs `notre config set agent-runtimes.auth cli`. If Vibe rejected the model, pick another alias with `vibe` /model and set the runtime option { model: "<alias>" }.'

// Vibe's OIDC mode resolves the browser session instead of looking in dotenv or the OS keyring for an API key. An inherited
// mechanism override would send the turn back to a key, so it is cleared with the key itself.
const vibeSubscriptionEnvironment = { VIBE_CLI_OIDC_ENABLED: '1', VIBE_AUTH_MECHANISM: null, MISTRAL_API_KEY: null } as const

/**
 * What a turn's CLI starts with. Under `oidc` a turn bills the subscription whatever key the lease or the shell carries,
 * except on a lease that names the API-key mechanism itself: ai-accounts' answer once the subscription is spent.
 */
export const vibeTurnEnvironment = (leased: Readonly<Record<string, string | null>>, auth: 'oidc' | 'cli' | undefined) =>
  auth === 'oidc' && leased['VIBE_AUTH_MECHANISM'] !== 'api_key' ? { ...leased, ...vibeSubscriptionEnvironment } : leased

/** `vibe -p <prompt> --output streaming --output-dir <dir> [--auto-approve] [--model <alias> [--thinking <level>] | --resume <session>]`. */
export const vibeProtocol: ExternalProtocol = {
  id: vibeProtocolId,
  binary: 'vibe',
  defaultModel: vibeDefaultModel,
  efforts: [],
  // Vibe 3.x merges mcp_servers by name. Keep the turn identity out of the shared profile,
  // pass the executable as one argv element even with spaces, and allow a cold MCP boot as in OpenCode.
  gatewayEnvironment: ({ name, command, args, env }) => ({
    VIBE_MCP_SERVERS: JSON.stringify([{ name, transport: 'stdio', command: [command], args, env, startup_timeout_sec: 60 }]),
  }),
  args: vibeArgs,
  stdin: () => null,
  parseLine: vibeEvents,
  report: vibeReportFile,
  stoppedBy: vibeStoppedBy,
  failureHint: vibeFailureHint,
}
